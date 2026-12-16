"""Push notifications (FCM for Android, APNs through FCM for iOS), sent by the worker (push_job)."""
import os

import firebase_admin
from firebase_admin import credentials, messaging
from vesta import job, Retry

from constants import PATH


class PushMixin:

    def _initPush(self):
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

    def sendPushNotification(self, uid, data):
        """
        Send a generic push notification to a user's registered devices.
        uid: target user ID
        data: dict with 'title', 'body', and optional 'data' dict
        """
        # Do not send notifications in DEBUG mode
        if self.config.getboolean("server", "DEBUG") or not getattr(self, "push_enabled", False):
            return
        # FCM calls are network round trips (100+ ms): the worker sends them (push_job), in
        # order per account — a place's message push always leaves before its read push
        self.enqueue("push", {"uid": uid, "data": data}, account=uid)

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

    def sendPushBatch(self, payloads):
        """In the worker: one round of pushes (no two for the same account, see vesta/jobs.py),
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
