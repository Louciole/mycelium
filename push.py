"""Push notifications, sent by the worker: FCM for Android, APNs through FCM for iOS (push_job),
Web Push for browsers (webpush_job, webpush.py: the installed PWA's, any desktop browser's).
Two jobs, so a failure on one side never holds back nor repeats the other's."""
import os
from concurrent.futures import ThreadPoolExecutor

import firebase_admin
from firebase_admin import credentials, messaging
from vesta import job, Retry

import webpush
from constants import PATH

# Web Push: how long a push service keeps a message for a browser that is off, by type
# (an incoming call is stale in a minute)
WEB_PUSH_TTL = {"call": 60}
WEB_PUSH_DEFAULT_TTL = 4 * 3600


class PushMixin:

    def _initPush(self):
        self._initWebPush()
        self.push_enabled = False   # FCM/APNs pushes go out (sendPushNotification); /config tells the app
        if self.config.getboolean("server", "DEBUG"):
            print("Running in DEBUG mode: Firebase Admin SDK initialization skipped.")
            return
        cred_path = os.path.join(PATH, "serviceAccountKey.json")
        if not os.path.exists(cred_path):
            print(f"Warning: {cred_path} not found. Push notifications will not work.")
            return
        try:
            firebase_admin.initialize_app(credentials.Certificate(cred_path))
            self.push_enabled = True
            print("Firebase Admin SDK initialized successfully")
        except Exception as e:
            print(f"Failed to initialize Firebase Admin SDK: {e}")

    def _initWebPush(self):
        """The VAPID key browsers subscribe with (created at first start, never committed).
        In DEBUG too: a developer's browser gets its notifications from the dev server."""
        self.web_push_key = None
        self.web_push_public = None
        # Deployed: a path in [DEPLOY] SHARED, so every release reads the same key (a new key = every
        # browser's subscription refused until it opens the app again)
        path = self.config.get("PUSH", "VAPID_KEY_PATH", fallback="vapid_private.pem")
        try:
            self.web_push_key = webpush.load_vapid_key(os.path.join(PATH, path))
            self.web_push_public = webpush.public_key(self.web_push_key)
        except Exception as e:
            print(f"WARNING: Web Push disabled, no VAPID key at {path}: {e!r}")
        # A contact for the push services (RFC 8292): who to tell if this server misbehaves
        mail = self.config.get("MAILING", "MAILING_ADDRESS", fallback="")
        self.web_push_subject = self.config.get("PUSH", "VAPID_SUBJECT", fallback=f"mailto:{mail}" if mail else "https://mycelium.carbonlab.dev")
        self._webPushPool = None

    def sendPushNotification(self, uid, data):
        """
        Send a generic push notification to a user's registered devices.
        uid: target user ID
        data: dict with 'title', 'body', and optional 'data' dict
        """
        # Network round trips (100+ ms): the worker sends them. FCM (push_job): not in DEBUG
        # (push_enabled is False then), in order per account — a place's message push always
        # leaves before its read push. Web Push (webpush_job): whenever there is a key.
        if getattr(self, "push_enabled", False) and not self.config.getboolean("server", "DEBUG"):
            self.enqueue("push", {"uid": uid, "data": data}, account=uid)
        if getattr(self, "web_push_key", None):
            self.enqueue("webpush", {"uid": uid, "data": data}, account=uid)

    def _pushMessages(self, uid, data, tokens):
        """The FCM messages of one push to one account's devices: [(message, token)]."""
        title = data.get("title", "Mycelium")
        body = data.get("body", "New activity")

        # DATA-ONLY message on Android: no top-level `notification` block, so
        # FCM delivers to MyceliumMessagingService.onMessageReceived() in ALL
        # app states (foreground/background/killed). The native service builds
        # the notification and attaches the inline "Reply" action — which is
        # impossible with an OS-rendered notification payload. title/body are
        # carried in `data` for the service to render.
        data_payload = {k: str(v) for k, v in data.get("data", {}).items()}
        data_payload["title"] = title
        data_payload["body"] = body
        # The account it's for: a phone shows only its active account's pushes
        # (several accounts on one device, Vesta's switchAccount). One still in
        # the tray after a switch must neither open nor answer as the new account.
        data_payload["account"] = str(uid)

        # iOS: show a visible alert. For DMs, attach the "MESSAGE_ACTION"
        # category so the OS renders the inline reply field — that category
        # is registered client-side via LocalNotifications.registerActionTypes
        # and applies to remote push too. The reply text comes back through
        # the Capacitor plugin's pushNotificationActionPerformed (inputValue).
        aps = messaging.Aps(
            alert=messaging.ApsAlert(title=title, body=body),
            sound="default",
            badge=1,
            category="MESSAGE_ACTION" if data_payload.get("type") == "message" else None,
        )
        return [(messaging.Message(data=data_payload, android=messaging.AndroidConfig(priority="high"),
                                   apns=messaging.APNSConfig(payload=messaging.APNSPayload(aps=aps)), token=t), t)
                for t in tokens]

    def _readPushMessages(self, uid, read, tokens):
        data = {"type": "read", "convId": str(read["conv_id"]), "account": str(uid)}
        if read.get("server_id") is not None:
            data["serverId"] = str(read["server_id"])
        return [(messaging.Message(
            data=data,
            android=messaging.AndroidConfig(priority="high"),
            apns=messaging.APNSConfig(
                headers={"apns-priority": "5", "apns-push-type": "background"},
                payload=messaging.APNSPayload(aps=messaging.Aps(content_available=True))),
            token=t), t) for t in tokens]

    def sendWebPushBatch(self, messages):
        """In the worker: message pushes to the browsers' subscriptions, on a few threads (each
        is an HTTPS round trip). No read pushes: a browser must show a notification for each push
        (userVisibleOnly), the page closes the ones of a place read instead (webpush.mjs).
        Not in "do not disturb" (status mode 2): no desktop notifications, as its menu says.
        Not retried (webpush_job): the push services keep messages for an offline browser
        themselves, and a retry would show the ones already delivered twice. Subscriptions they
        refuse for good are forgotten: gone (404, 410), or made with another VAPID key (401, 403;
        the browser subscribes again with the current one when the app opens, webpush.mjs)."""
        rows = self.db._do(lambda c: c.execute(
            "SELECT w.account, w.endpoint, w.p256dh, w.auth FROM web_push_subscription w "
            "LEFT JOIN status s ON s.id = w.account "
            "WHERE w.account = ANY(%s) AND COALESCE(s.mode, 0) <> 2",
            (list({p["uid"] for p in messages}),)).fetchall())
        subscriptions = {}
        for r in rows:
            subscriptions.setdefault(r["account"], []).append(r)
        sends = []
        for p in messages:
            data = p["data"]
            extra = {k: str(v) for k, v in (data.get("data") or {}).items()}
            kind = extra.get("type", "message")
            message = {"title": data.get("title", "Mycelium"), "body": data.get("body", ""),
                       "data": extra, "account": str(p["uid"])}
            # Topic: a place's message still waiting at the push service is replaced by its next one
            topic = f"conv{extra['convId']}" if kind == "message" and extra.get("convId", "").isdigit() else None
            for sub in subscriptions.get(p["uid"], []):
                sends.append((sub, message, WEB_PUSH_TTL.get(kind, WEB_PUSH_DEFAULT_TTL), topic))
        if not sends:
            return
        if self._webPushPool is None:
            self._webPushPool = ThreadPoolExecutor(8, thread_name_prefix="webpush")

        def one(item):
            sub, message, ttl, topic = item
            try:
                return sub, webpush.send(self.web_push_key, self.web_push_subject, sub, message, ttl, "high", topic)
            except Exception as e:   # one browser's failure is not the others'
                print(f"[webpush] uid={sub['account']} failed: {e!r}")
                return sub, 0

        gone = []
        for sub, status in self._webPushPool.map(one, sends):
            if status in (401, 403, 404, 410):
                gone.append(sub["endpoint"])
            elif status not in (200, 201, 202):
                print(f"[webpush] uid={sub['account']} status={status} host={sub['endpoint'][:40]}")
        if gone:
            try:
                self.db._do(lambda c: c.execute("DELETE FROM web_push_subscription WHERE endpoint = ANY(%s)", (gone,)))
            except Exception as e:   # forgotten next time
                print("[webpush] forgetting subscriptions failed:", repr(e))

    def sendPushBatch(self, payloads):
        """In the worker: one round of FCM pushes (no two for the same account, see vesta/jobs.py),
        sent with send_each in groups of 500 messages; tokens FCM says are gone are forgotten."""
        uids = list({p["uid"] for p in payloads})
        rows = self.db._do(lambda c: c.execute(
            "SELECT account, token FROM device_token WHERE account = ANY(%s)", (uids,)).fetchall())
        tokens = {}
        for r in rows:
            tokens.setdefault(r["account"], []).append(r["token"])
        out = []   # (message, token, index of its payload)
        for i, p in enumerate(payloads):
            mine = tokens.get(p["uid"])
            if not mine:
                continue
            if p.get("read"):
                messages = self._readPushMessages(p["uid"], p["read"], mine)
            else:
                print(f"[push] uid={p['uid']} type={p['data'].get('data', {}).get('type')} tokens={len(mine)}")
                messages = self._pushMessages(p["uid"], p["data"], mine)
            out += [(m, token, i) for m, token in messages]
        # A group that fails (FCM unreachable…) is retried alone: the groups already sent aren't again
        failed, error = set(), None
        for start in range(0, len(out), 500):
            group = out[start:start + 500]
            try:
                response = messaging.send_each([m for m, _, _ in group])
            except Exception as e:
                failed |= {i for _, _, i in group}
                error = e
                continue
            if response.failure_count:
                print(f"Failed to send {response.failure_count} push notifications")
            for (_, token, _), resp in zip(group, response.responses):
                if not resp.success and (isinstance(resp.exception, messaging.UnregisteredError)
                                         or getattr(resp.exception, "code", None) == 'messaging/registration-token-not-registered'):
                    try:
                        self.db.deleteSomething("device_token", token, "token")
                    except Exception as e:   # pruned next time: never a reason to send again
                        print("[push] forgetting a token failed:", repr(e))
        if failed:
            raise Retry(failed, error)

    def sendReadPush(self, uid, conv_id, server_id=None):
        """A place was read on one of uid's devices: data-only push so every phone of
        uid's drops its notification for it (MyceliumMessagingService, type "read").
        No alert and no sound: an iOS background push (priority 5, push-type background,
        as APNs requires for content-available only), read by capacitor-bridge.mjs."""
        if self.config.getboolean("server", "DEBUG") or not getattr(self, "push_enabled", False):
            return
        self.enqueue("push", {"uid": uid, "read": {"conv_id": conv_id, "server_id": server_id}}, account=uid)


@job("push", batch=500, retries=2)
def push_job(server, payloads):
    server.sendPushBatch(payloads)


@job("webpush", batch=500, retries=0)
def webpush_job(server, payloads):
    server.sendWebPushBatch(payloads)
