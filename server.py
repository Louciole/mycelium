from vesta import Server, HTTPError, HTTPRedirect, job, every, Retry
import json
import os
import datetime
import time
import base64
import hashlib
import mimetypes
import re
from urllib.parse import quote

# Firebase imports for FCM push notifications
import firebase_admin
from firebase_admin import credentials, messaging

# websockets imports
import websockets

from callManager import CallManager
from driveManager import DriveManager
from forumManager import ForumMixin
from message_helpers import _lookupMessagePlace
from default_profile import random_display_name, random_default_pfp
from constants import PATH, USER_STORAGE_QUOTA, SERVER_STORAGE_QUOTA
import mailer
import mail_worker   # noqa: F401 (registers its worker job and periodic round)
import periodic      # noqa: F401 (the worker's housekeeping)
import permissions
import ws_handlers


class _FileStream:
    """A file sent as the response body, block by block (Mycelium.send_download).
    vesta's expose wrapper calls encode() on a non-bytes result and hands what it
    returns to the WSGI server: here an iterator, never the whole file in memory."""
    BLOCK = 256 * 1024

    def __init__(self, path):
        self.path = path

    def __bool__(self):
        return True

    def encode(self):
        return self._blocks()

    def _blocks(self):
        with open(self.path, 'rb') as fh:
            while block := fh.read(self.BLOCK):
                yield block


class Mycelium(ForumMixin, Server):
    features = {"websockets": True, "errors": {404: "/static/404.html"}}

    def __init__(self, *args, **kwargs):
        super().__init__(path=PATH, configFile="/server.ini", noStart=True)
        self.callManager = CallManager(self.db)
        self.drive = DriveManager(self)

        self.push_enabled = False   # FCM/APNs pushes go out (sendPushNotification); /config tells the app
        if not self.config.getboolean("server", "DEBUG"):
            cred_path = os.path.join(PATH, "serviceAccountKey.json")
            if os.path.exists(cred_path):
                try:
                    cred = credentials.Certificate(cred_path)
                    firebase_admin.initialize_app(cred)
                    self.push_enabled = True
                    print("Firebase Admin SDK initialized successfully")
                except Exception as e:
                    print(f"Failed to initialize Firebase Admin SDK: {e}")
            else:
                print(f"Warning: {cred_path} not found. Push notifications will not work.")
        else:
            print("Running in DEBUG mode: Firebase Admin SDK initialization skipped.")

        # Server mailboxes (routes/mail.py): their passwords are sealed with this key
        mailer.init_key(os.path.join(PATH, self.config.get("MAILING", "IDENTITY_KEY_PATH", fallback="mailing/mail_identities.fernet")))
        sender = self.config.get("MAILING", "MAILING_ADDRESS", fallback="")
        mailer.configure(self.config.getboolean("server", "DEBUG"), sender.rsplit("@", 1)[-1] if "@" in sender else "localhost")
        # Mail blocks' sends (routes/mail_blocks.py) are queued in the DB and sent by the worker
        # (mail_worker.py), like the push notifications below

        self.start()

    def onServe(self):
        routes.notes_sync.attach(self)   # the notes' NOTIFY channels, on the process's bus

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

    @Server.expose
    def index(self):
        return self.file(PATH + "/static/home/home.html")

    @Server.expose
    def privacy(self):
        return self.file(PATH + "/static/home/privacy.html")

    @Server.expose
    def TOS(self):
        return self.file(PATH + "/static/home/tos.html")

    @Server.expose
    def legal(self):
        return self.file(PATH + "/static/home/legal.html")

    @Server.expose
    def config(self):
        """Replaces Vesta's /config (same WEBSOCKETS export) to also give the client
        the content site's origin (static/attachment-url.mjs). The client imports it
        as a namespace: a /config cached by the service worker from before this
        export still loads."""
        self.response.type = "application/javascript"
        self.response.headers = [('Content-Type', 'application/javascript')]
        return self._configJs()

    def _configJs(self):
        ws_url = self.config.get("NOTIFICATION", "DEBUG_URL" if self.config.getboolean("server", "DEBUG") else "URL")
        # PUSH: this server sends FCM/APNs pushes (not in DEBUG): without them the app shows
        # its own local notifications in the background (capacitor-bridge.mjs pushActive)
        push = bool(getattr(self, "push_enabled", False))
        return (f"const WEBSOCKETS = {json.dumps(ws_url)};\n"
                f"const CONTENT_ORIGIN = {json.dumps(self.content_origin())};\n"
                f"const PUSH = {json.dumps(push)};\n"
                # RELEASE: the code this page runs (framework/release.mjs pins its requests to it)
                f"const RELEASE = {json.dumps(self.release)};\n"
                "export {WEBSOCKETS, CONTENT_ORIGIN, PUSH, RELEASE}")

    # What the service worker precaches: the app's CODE (static/sw.js reads it as PRECACHE). Fonts, images
    # and sounds are cached as they are used (the 25 MB emoji font has no place in an install); uploads
    # and the templates (one asset: /templates) aren't files to precache one by one.
    SW_PRECACHE_EXT = ('.mjs', '.js', '.css', '.html', '.svg', '.json', '.webmanifest')
    SW_SKIP_DIRS = {'attachments', 'templates', 'node_modules'}
    SW_DEBUG_TTL = 2   # seconds a DEBUG manifest is reused: edits show up, a test suite doesn't pay its reads
    _swManifest = None
    _swBuiltAt = 0.0

    def sw_manifest(self):
        """[[url, revision], …] sorted, revision = content hash: the service worker's bytes change with any
        precached file, so a deploy updates it by itself (no VERSION to bump by hand), and an update
        downloads only the files whose revision changed. A release's files don't change: built once."""
        debug = self.config.getboolean("server", "DEBUG", fallback=False)
        now = time.monotonic()
        if self._swManifest is not None and not (debug and now - self._swBuiltAt > self.SW_DEBUG_TTL):
            return self._swManifest
        static = os.path.join(PATH, "static")

        def digest(data):
            return hashlib.sha256(data).hexdigest()[:16]

        def file_digest(path):
            with open(path, "rb") as f:
                return digest(f.read())

        entries = []
        for folder, dirs, files in os.walk(static):
            if folder == static:
                dirs[:] = [d for d in dirs if d not in self.SW_SKIP_DIRS]
            for name in files:
                if name == "sw.js" or not name.endswith(self.SW_PRECACHE_EXT):
                    continue
                path = os.path.join(folder, name)
                url = "/static/" + os.path.relpath(path, static).replace(os.sep, "/")
                entries.append([url, file_digest(path)])
        templates = os.path.join(static, "templates")
        names = sorted(n for n in os.listdir(templates) if n.endswith(".html")) if os.path.isdir(templates) else []
        entries.append(["/templates", digest("".join(n + file_digest(os.path.join(templates, n)) for n in names).encode())])
        entries.append(["/channels", file_digest(os.path.join(static, "main.html"))])   # the app's entry: main.html
        entries.append(["/config", digest(self._configJs().encode())])
        self._swManifest = sorted(entries)
        self._swBuiltAt = now
        return self._swManifest

    @Server.expose
    def sw(self):
        # Service worker served at root so its scope covers '/channels' (the app
        # entry), not just '/static'. no-cache: the browser compares its bytes on
        # every update check, and they change with any precached file (PRECACHE).
        manifest = self.sw_manifest()
        version = hashlib.sha256(json.dumps(manifest).encode()).hexdigest()[:16]
        content = (f"const VERSION = {json.dumps(version)};\n"
                   f"const RELEASE = {json.dumps(self.release)};\n"
                   f"const PRECACHE = {json.dumps(manifest)};\n"
                   + self.file(PATH + "/static/sw.js", responseFile=False))
        self.response.type = "application/javascript"
        self.response.headers = [
            ('Content-Type', 'application/javascript'),
            ('Service-Worker-Allowed', '/'),
            ('Cache-Control', 'no-cache'),
        ]
        return content


    @Server.expose
    def channels(self, uid="me"):
        info = Server.checkJwt(self)  # base check: a suspended account gets its screen, not a 403
        if self.activeSuspension(info["username"]):
            raise HTTPRedirect(self.response, "/static/suspended.html")
        self.response.headers.append(('Permissions-Policy', 'microphone=(self), camera=(self), geolocation=()'))
        return self.file(PATH + "/static/main.html")

    @Server.expose
    def default(self, target, **kwargs):
        target = target.strip('/')
        res = self.db.getSomething("invitation",target,"link")
        if res and res != []:
            if res["expiration"] < datetime.datetime.now():
                return self.file(PATH + "/static/expired_invitation.html")
            else:
                return self.file(PATH + "/static/invitation.html")
        else:
            raise HTTPError(self.response,404,"Not Found")

    def onLogin(self, uid):
        if not self.db.getSomething("mycelium_account", uid):
            self.db.insertDict("mycelium_account", {"id": uid, "username": '#' + str(uid),
                                                    "display": random_display_name(),
                                                    "pfp": random_default_pfp()})
        if not self.db.getSomething("status", uid):
            self.db.insertDict("status", {"id": uid})

    def getUserConnection(self, id):
        return self.db.getSomething("active_client", id, "userid")

    def newConv(self, name, members, private=True):
        account_id = self.getUser()
        # Fail-closed: you can't start a conversation with — or be pulled into one with —
        # someone in a block relationship with you. Defence in depth behind the entry
        # points (create_conv, send_message) which also gate DM privacy.
        for m in members:
            if int(m) != int(account_id) and self.is_blocked(account_id, m):
                raise HTTPError(self.response, 403, "this user doesn't accept direct messages")
        conv_id = self.db.insertDict('conversation', {'name': name, 'private':private}, getId=True)
        # The creator is always a member; callers may or may not list them in `members`.
        for account in {int(account_id), *(int(m) for m in members)}:  # this could be batched !
            self.db.insertDict('accessconversation', {'account': account, 'conversation': conv_id})
        return conv_id

    def clean(self):
        """Shutdown: the subscriptions of this instance's clients (vesta deletes their rows after)."""
        self.db._do(lambda c: c.execute(
            "DELETE FROM subscription WHERE client IN (SELECT id FROM active_client WHERE server = %s)",
            (self.instance,)))

    def onClientsGone(self, client_ids):
        """Clients whose instance is gone (crash, shutdown): their presence subscriptions too."""
        self.db._do(lambda c: c.execute("DELETE FROM subscription WHERE client = ANY(%s)", (client_ids,)))

    # --------------------------------WEBSOCKETS--------------------------------

    async def handle_message(self, websocket):
        """The messages of an authenticated socket (vesta: websocket.vesta_client / vesta_uid)."""
        async for message in websocket:
            try:
                data = json.loads(message)
            except (json.JSONDecodeError, TypeError):
                print("WS ignoring malformed message:", message)
                continue
            if data.get("type") != "note_presence":   # sent while a caret moves
                print("WS message received :", message)
            handler = ws_handlers.HANDLERS.get(data.get("type"))
            if handler:
                await handler(self, websocket, data)
            else:
                print("unknown message received", message)

    async def onWSClose(self, websocket, uid):
        """A socket closed (vesta already forgot it: no pool entry, no active_client row)."""
        await routes.notes_sync.on_socket_closed(self, websocket)   # out of its notes' rooms
        self.db.deleteSomething("subscription", websocket.vesta_client, selector="client")
        # 1000 / 1001: the tab or browser was closed. Anything else (1006: no
        # close frame at all, 1012: this instance restarts) is a network drop, a laptop
        # going to sleep, an app sent to the background… the client reconnects on its own.
        clean = getattr(websocket, "close_code", None) in (1000, 1001)
        await self._cleanup_user_calls(uid, websocket.vesta_client, clean)
        await self.sendStatusUpdatesAsync(uid)

    async def _cleanup_user_calls(self, user_id, client_id=None, clean=True):
        """A WS dropped without an explicit hang-up — remove the user from any
        active call so the session is properly ended instead of lingering as a
        zombie (active=true forever). Mirrors the notifications of call_leave.
        Only the calls this client was in: closing another tab of the user's
        must not hang up the call running in the first one.
        After an unclean drop the user gets CALL_GRACE_S to come back on a new
        socket (callRebind) before the liveness sweep (the worker) takes them out."""
        for call_id in self.callManager.get_active_call_ids_for_user(user_id):
            call = self.callManager.get(call_id)
            bound = call.clients.get(user_id) if call else None
            if call is None or (client_id is not None and bound is not None and bound != client_id):
                continue
            if clean:
                await self._remove_from_call(call_id, user_id)
            else:
                print(f"[calls] {user_id} dropped from call {call_id}: {self.CALL_GRACE_S} s to come back")
                self.callManager.update(call_id, lambda c, now=self.dbNow(): c.missing_since.setdefault(user_id, now))

    async def _remove_from_call(self, call_id, user_id, kicked=False):
        """Take user_id out of a call and tell everyone concerned, like a hang-up.
        kicked: the user didn't leave themselves (still connected, see
        _evaluate_stuck): their own client is told to drop the call too."""
        import ws_handlers as _wsh
        result = self.callManager.leave_call(call_id, user_id)
        if not result:
            return
        call = result["call"]
        if kicked:
            await self.sendNotificationAsync(user_id, {
                "type": "call_kicked",
                "content": {"call_id": call_id, "vocal_channel_id": call.vocal_channel_id,
                            "reason": "unreachable"}
            })

        if call.vocal_channel_id:
            # Vocal channel call — notify remaining participants + server members
            if not result.get("ended"):
                for participant_id in call.participants:
                    await self.sendNotificationAsync(participant_id, {
                        "type": "call_participant_left",
                        "content": {
                            "call": call.to_dict(),
                            "user_id": user_id,
                            "mode_changed": False
                        }
                    })
            await _wsh._broadcast_vocal_leave(self, call, user_id)
            return

        if result.get("ended"):
            members = self.db.getAll("accessconversation", call.conversation_id, "conversation")
            for member in members:
                await self.sendNotificationAsync(member["account"], {
                    "type": "call_ended",
                    "content": {"call_id": call_id, "conversation_id": call.conversation_id}
                })
        else:
            for participant_id in call.participants:
                await self.sendNotificationAsync(participant_id, {
                    "type": "call_participant_left",
                    "content": {
                        "call": call.to_dict(),
                        "user_id": user_id,
                        "mode_changed": result.get("mode_changed", False)
                    }
                })

    # ----------------------------- CALL LIVENESS ------------------------------
    # A participant can stay in a call without anybody on the other end: a socket
    # that died without its cleanup, an instance that crashed, or a client whose
    # media can't reach anyone. Nobody must stay "Connecting…" for good.

    CALL_GRACE_S = 30   # time to reconnect (WS) / to get media flowing (WebRTC)

    def _participant_alive(self, call, user_id):
        """The participant still has the client they're in the call from (or, when
        unknown, any client at all), on any instance."""
        bound = call.clients.get(user_id)
        if bound is not None:
            return bool(self.db.getSomething("active_client", bound))
        return bool(self.db.getFilters("active_client", ["userid", "=", user_id]))

    def dbNow(self):
        """Epoch seconds by the database's clock: the one clock every process and host shares
        (call liveness times are stored, see callManager)."""
        return float(self.db._do(lambda c: c.execute("SELECT extract(epoch FROM clock_timestamp()) AS t").fetchone())["t"])

    async def sweep_calls_once(self):
        """Remove participants who have had no live client for CALL_GRACE_S (the worker, @every).
        Times are the database's epoch seconds (dbNow): they live in the database, read by other
        processes and hosts and after a reboot, where a process's monotonic clock means nothing."""
        now = self.dbNow()
        for call in self.callManager.all_active():
            if not call.participants:   # a leftover row nobody is in
                self.callManager.end_call(call.id)
                continue
            for user_id in list(call.participants):
                if self._participant_alive(call, user_id):
                    if user_id in call.missing_since:
                        self.callManager.update(call.id, lambda c, u=user_id: c.missing_since.pop(u, None))
                    continue
                since = self.callManager.update(call.id, lambda c, u=user_id: c.missing_since.setdefault(u, now))
                if since is not None and now - since >= self.CALL_GRACE_S:
                    print(f"[calls] removing {user_id} from call {call.id}: no live client")
                    await self._remove_from_call(call.id, user_id)

    async def report_stuck_peer(self, call_id, reporter, target):
        """reporter has been stuck "Connecting…" to target for CALL_GRACE_S (no
        media). Someone is kicked once EVERY other participant reports them and
        they're either gone or stuck themselves (they report someone): a cut-off
        client. One participant alone can't kick a healthy one — its media flows,
        so it reports nobody. Two people who can't reach each other report each
        other: the one who joined last goes (usually the one with the bad link)."""
        now = self.dbNow()

        def report(c):
            c.stuck_reports.setdefault(target, {})[reporter] = now
            return c
        call = self.callManager.update(call_id, report)
        if call is None:
            return
        fresh = {t: {r for r, at in reports.items() if now - at < 2 * self.CALL_GRACE_S}
                 for t, reports in call.stuck_reports.items()}
        reporting = {r for reporters in fresh.values() for r in reporters}

        def cut_off(user_id):
            others = set(call.participants) - {user_id}
            return (bool(others) and others <= fresh.get(user_id, set())
                    and (user_id in reporting or not self._participant_alive(call, user_id)))

        candidates = [u for u in call.participants if cut_off(u)]   # participants: join order
        if not candidates:
            return
        print(f"[calls] kicking {candidates[-1]} from call {call.id}: unreachable by everyone "
              f"(participants {call.participants}, cut off: {candidates})")
        await self._remove_from_call(call.id, candidates[-1], kicked=True)

    # -----------------------------------API-------------------------------------


    @Server.expose
    def test(self):
        if not self.config.getboolean("server", "DEBUG"):
            raise HTTPError(self.response, 404)
        return self.file(PATH + "/.idea/test.html")


    @Server.expose
    def get_debug_otp(self, email):
        """
        Endpoint pour récupérer l'OTP en mode DEBUG uniquement
        Utilisé pour les tests automatisés
        """
        if not self.config.getboolean("server", "DEBUG"):
            raise HTTPError(self.response, 403, "This endpoint is only available in DEBUG mode")

        # Récupérer l'OTP depuis la base de données verif_code
        account = self.uniauth.getUserCredentials(email)
        if not account:
            raise HTTPError(self.response, 404, "User not found")

        verif_code = self.uniauth.getSomething("verif_code", account["id"])
        if not verif_code:
            raise HTTPError(self.response, 404, "No verification code found for this user")

        # Vérifier que le code n'est pas expiré
        if verif_code["expiration"] < datetime.datetime.now():
            raise HTTPError(self.response, 410, "Verification code has expired")

        return json.dumps({
            "code": verif_code["code"],
            "expiration": verif_code["expiration"]
        }, default=str)


    def uploadDrive(self, user_id, drive_id, file, parent_folder=None):
        return self.drive.upload(user_id, drive_id, file, parent_folder)

    def isAdmin(self, uid):
        """Platform admin: a mycelium-admin right in an op server. Read each time: a per-process
        cache would outlive a change made on another instance."""
        return self._hasAdminRight(uid)

    def _hasAdminRight(self, uid):
        """Check if user has mycelium_admin right"""
        with self.db.pool.connection() as conn:
            users_op_servs = conn.execute(
                "SELECT * FROM op_servs, accessServer WHERE op_servs.server = accessServer.server AND accessServer.account = %s",
                (uid,)
            ).fetchall()

        for user_op_serv in users_op_servs:
            server_id = user_op_serv["server"]
            # "mycelium-admin" is the key the role editor writes (static/access.mjs);
            if self.checkAccessRights(uid, server_id, "mycelium-admin"):
                return True

        return False

    # --------------------------------STORAGE QUOTA--------------------------------

    def _estimateBase64Size(self, data):
        """Estimate the actual file size from base64-encoded data."""
        if "," in data:
            data = data.split(",")[1]
        return int(len(data) * 3 / 4)

    def _adjustStorage(self, server_id, delta):
        """Add delta bytes (negative to decrement) to the right target for a server."""
        if delta == 0:
            return
        personal = self.db.getFilters("personal_server", ["server", "=", server_id])
        if personal:
            with self.db.pool.connection() as conn:
                conn.execute(
                    "UPDATE mycelium_account SET storage_usage = GREATEST(0, storage_usage + %s) WHERE id = %s",
                    (delta, personal[0]["owner"])
                )
        else:
            with self.db.pool.connection() as conn:
                conn.execute(
                    "UPDATE server SET storage_usage = GREATEST(0, storage_usage + %s) WHERE id = %s",
                    (delta, server_id)
                )

    def _adjustUserStorage(self, uid, delta):
        """Add delta bytes (negative to decrement) directly to a user's storage_usage."""
        if delta == 0:
            return
        with self.db.pool.connection() as conn:
            conn.execute(
                "UPDATE mycelium_account SET storage_usage = GREATEST(0, storage_usage + %s) WHERE id = %s",
                (delta, uid)
            )

    def _checkQuota(self, server_id, size):
        """Raise HTTPError 413 if adding size bytes would exceed the server's quota."""
        personal = self.db.getFilters("personal_server", ["server", "=", server_id])
        if personal:
            target = self.db.getSomething("mycelium_account", personal[0]["owner"])
            quota, target_type = USER_STORAGE_QUOTA, "user"
        else:
            target = self.db.getSomething("server", server_id)
            quota, target_type = SERVER_STORAGE_QUOTA, "server"
        usage = target.get("storage_usage", 0) if target else 0
        if usage + size > quota:
            raise HTTPError(self.response, 413, json.dumps({
                "error": "storage_quota_exceeded",
                "current_usage": usage,
                "quota": quota,
                "target_type": target_type
            }))

    def _checkUserQuota(self, uid, size):
        """Raise HTTPError 413 if adding size bytes would exceed the user's personal quota."""
        user = self.db.getSomething("mycelium_account", uid)
        usage = user.get("storage_usage", 0) if user else 0
        if usage + size > USER_STORAGE_QUOTA:
            raise HTTPError(self.response, 413, json.dumps({
                "error": "storage_quota_exceeded",
                "current_usage": usage,
                "quota": USER_STORAGE_QUOTA,
                "target_type": "user"
            }))

    # --------------------------------USER CONTENT--------------------------------
    # Uploads are served from a separate, cookieless site ([CONTENT] ORIGIN, e.g.
    # https://mycelium.kip.yt), never from the app's origin: an uploaded HTML/SVG
    # opened there can't reach the session. Public files (avatars, banners, server
    # icons, emojis) sit at the root and are linked directly; private ones are the
    # files in a folder (routes/attachments.py, PRIVATE_FOLDERS: one per drive /
    # notes channel / message place), only through /attachment, which checks
    # access and redirects to a URL signed for nginx's secure_link.

    def content_origin(self):
        """The content site's origin, or "" when not configured: then uploads are
        served from /static/attachments/ on the app's origin, as before."""
        return self.config.get("CONTENT", "ORIGIN", fallback="").strip().rstrip("/")

    def content_url(self, path, signed=False):
        """URL of an upload (a saveFile path). `signed`: valid CONTENT_TTL to 2×CONTENT_TTL
        seconds; the expiry is rounded so one file keeps the same URL for a while (the
        browser cache keeps working). Signature = nginx secure_link_md5
        "$secure_link_expires$uri $secret", base64url without padding."""
        origin = self.content_origin()
        if not origin:
            return "/static/attachments/" + quote(path)
        url = f"{origin}/{quote(path)}"
        if signed:
            ttl = self.content_ttl()
            expires = (int(time.time()) // ttl + 2) * ttl
            raw = f"{expires}/{path} {self.config.get('CONTENT', 'SECRET')}"
            sig = base64.urlsafe_b64encode(hashlib.md5(raw.encode()).digest()).decode().rstrip("=")
            url += f"?e={expires}&s={sig}"
        return url

    def content_ttl(self):
        return self.config.getint("CONTENT", "TTL", fallback=3600)

    def send_download(self, rel_path, filename):
        """An upload's bytes as a download named `filename`, from the app's origin (so
        <a download> and the mobile blob download work). Callers check access first."""
        disk_path = os.path.join(self.path, "static", "attachments", rel_path)
        if not os.path.isfile(disk_path):
            raise HTTPError(self.response, 404, "File not found on disk")
        mime_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        size = os.path.getsize(disk_path)
        # ASCII fallback + RFC 5987 UTF-8 name: quotes, newlines or accents in a
        # filename must not break (or inject into) the header.
        fallback = re.sub(r'[^A-Za-z0-9._ -]', '_', filename) or "download"
        disposition = f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename, safe='')}"
        self.response.headers.append(('Content-Type', mime_type))
        # attachment: downloaded, never rendered here. X-Content-Type-Options: nosniff
        # is applied globally by vesta (http/response.py), so the bytes aren't sniffed
        # into an active type either; the sandbox CSP is the backstop if a browser
        # renders it anyway (an opaque origin, no scripts).
        self.response.headers.append(('Content-Disposition', disposition))
        self.response.headers.append(('Content-Security-Policy', "sandbox; default-src 'none'"))
        self.response.headers.append(('Content-Length', str(size)))
        # Streamed: drive files can be many GB. fastpysgi pulls the iterator one
        # block at a time as the socket drains (vesta's expose returns encode()).
        return _FileStream(disk_path)

    def _isFilepathOrphaned(self, filepath, exclude_message_id=None, exclude_drive_file_id=None):
        """
        Return True if no other message attachment, drive_file or GIF of the library still references this filepath.
        Pass the IDs being deleted so they are excluded from the check.
        Shared by message deletion (routes/messaging) and DriveManager.delete_file.
        """
        # Check drive_file table
        with self.db.pool.connection() as conn:
            if exclude_drive_file_id:
                drive_refs = conn.execute(
                    "SELECT id FROM drive_file WHERE filepath = %s AND id != %s",
                    (filepath, exclude_drive_file_id)
                ).fetchall()
            else:
                drive_refs = conn.execute(
                    "SELECT id FROM drive_file WHERE filepath = %s",
                    (filepath,)
                ).fetchall()
        if drive_refs:
            return False

        # The GIF library owns its files (routes/gifs.py releases them): a message deleted here
        # never takes a library GIF's file away, nor refunds its sender for it
        with self.db.pool.connection() as conn:
            gif_refs = conn.execute("SELECT id FROM gif WHERE file = %s", (filepath,)).fetchall()
        if gif_refs:
            return False

        # Check message.attachments JSON column for any remaining reference
        with self.db.pool.connection() as conn:
            if exclude_message_id:
                msg_refs = conn.execute(
                    "SELECT id FROM message WHERE attachments::text LIKE %s AND id != %s",
                    (f'%{filepath}%', exclude_message_id)
                ).fetchall()
            else:
                msg_refs = conn.execute(
                    "SELECT id FROM message WHERE attachments::text LIKE %s",
                    (f'%{filepath}%',)
                ).fetchall()
        return not msg_refs


    def onWSAuth(self,uid):
        self.sendStatusUpdates(uid)


    def require_member(self, uid, server_id):
        """Require that uid is a member of server_id. Returns the accessserver row."""
        access = self.db.getFilters("accessserver", ["account", "=", uid, "and", "server", "=", server_id])
        if not access:
            raise HTTPError(self.response, 403, "forbidden")
        return access[0]

    # ---------------------- social: blocks, friends, privacy ----------------
    # Shared, fail-closed helpers used by routes/users.py, conversations.py,
    # messaging.py and newConv to enforce the contact-privacy model.

    def is_blocked(self, a, b):
        """True if a blocked b OR b blocked a. Blocks are treated as mutual for
        DMs and friend requests (Discord semantics): once either side blocks, neither
        can DM nor friend-request the other until unblock."""
        a, b = int(a), int(b)
        if self.db.getFilters("blockship", ["blocker", "=", a, "and", "blocked", "=", b]):
            return True
        if self.db.getFilters("blockship", ["blocker", "=", b, "and", "blocked", "=", a]):
            return True
        return False

    def blockers_of(self, uid):
        """Accounts that blocked uid: they get no notification, unread marker or push
        for uid's messages and calls (their client hides the messages too)."""
        return {r["blocker"] for r in self.db.getFilters("blockship", ["blocked", "=", int(uid)]) or []}

    def dm_peer(self, conv_id, uid):
        """The other member of a 2-person conversation (a DM), else None (a group)."""
        others = [m["account"] for m in self.db.getAll("accessconversation", int(conv_id), "conversation") or []
                  if m["account"] != uid]
        return others[0] if len(others) == 1 else None

    def are_friends(self, a, b):
        """True if a and b have an accepted friendship (either direction)."""
        a, b = int(a), int(b)
        if self.db.getFilters("boatakopin", ["accepted", "=", True, "and", "kopinprincipal", "=", a, "and", "kopinsecondaire", "=", b]):
            return True
        if self.db.getFilters("boatakopin", ["accepted", "=", True, "and", "kopinprincipal", "=", b, "and", "kopinsecondaire", "=", a]):
            return True
        return False

    def friend_ids(self, uid):
        """Set of account ids with an accepted friendship with uid."""
        uid = int(uid)
        ids = set()
        for r in self.db.getFilters("boatakopin", ["accepted", "=", True, "and", "kopinprincipal", "=", uid]) or []:
            ids.add(r["kopinsecondaire"])
        for r in self.db.getFilters("boatakopin", ["accepted", "=", True, "and", "kopinsecondaire", "=", uid]) or []:
            ids.add(r["kopinprincipal"])
        return ids

    def friends_of_friends(self, a, b):
        """True if a and b share at least one accepted mutual friend."""
        return bool(self.friend_ids(a) & self.friend_ids(b))

    def shares_server(self, a, b):
        """True if a and b are both members of at least one common server."""
        a_servers = {r["server"] for r in self.db.getAll("accessserver", int(a), "account") or []}
        if not a_servers:
            return False
        b_servers = {r["server"] for r in self.db.getAll("accessserver", int(b), "account") or []}
        return bool(a_servers & b_servers)

    def privacy_settings(self, uid):
        """A user's contact-privacy flags, defaulting to today's permissive behaviour
        when a column is NULL (older rows)."""
        acc = self.db.getSomething("mycelium_account", int(uid)) or {}
        def flag(name, default):
            v = acc.get(name)
            return default if v is None else bool(v)
        return {
            "dm_from_server_members": flag("dm_from_server_members", True),
            "dm_message_requests": flag("dm_message_requests", False),
            "friend_req_everyone": flag("friend_req_everyone", True),
            "friend_req_fof": flag("friend_req_fof", True),
            "friend_req_server": flag("friend_req_server", True),
            "friend_req_show_messages": flag("friend_req_show_messages", True),
        }

    def can_friend_request(self, requester, target):
        """Whether `requester` may send `target` a friend request, reading the TARGET's
        privacy (fail-closed). Blocks are checked separately by the caller."""
        requester, target = int(requester), int(target)
        if self.are_friends(requester, target):
            return False  # already friends — add_friend rejects that on its own
        p = self.privacy_settings(target)
        if p["friend_req_everyone"]:
            return True
        if p["friend_req_fof"] and self.friends_of_friends(requester, target):
            return True
        # Server-members requests only count when the target also accepts their DMs
        # (mirrors Discord's coupling shown on the settings screen).
        if p["friend_req_server"] and p["dm_from_server_members"] and self.shares_server(requester, target):
            return True
        return False

    def dm_permission(self, initiator, target):
        """How a DM from `initiator` to `target` is treated, reading the TARGET's privacy:
        "ok" (deliver) or "deny". Friends and self always pass.
        dm_message_requests isn't read yet: until the request inbox exists, holding a DM
        would lose it (its toggle is hidden in privacy-settings.html meanwhile)."""
        initiator, target = int(initiator), int(target)
        if initiator == target or self.are_friends(initiator, target):
            return "ok"
        p = self.privacy_settings(target)
        if not p["dm_from_server_members"]:
            return "deny"
        return "ok"

    def require_server_perm(self, uid, server_id, action):
        """Require that uid has the `action` permission on server_id (owner always passes)."""
        if not self.checkAccessRights(uid, server_id, action):
            raise HTTPError(self.response, 403, "forbidden")

    def require_channel_access(self, uid, channel_id, channel_type, action="view"):
        """Require that uid can perform `action` on a channel. Returns the channel row.

        Raises 400 for an unknown channel type, 404 if the channel doesn't exist,
        403 if the user lacks access (membership for public channels, role
        permissions for private ones)."""
        table = self._getChannelTable(channel_type)
        if not table:
            raise HTTPError(self.response, 400, "invalid channel type")
        chan = self.db.getSomething(table, channel_id)
        if not chan:
            raise HTTPError(self.response, 404, "channel not found")
        if not self.checkChannelAccess(uid, channel_id, channel_type, action):
            raise HTTPError(self.response, 403, "forbidden")
        return chan

    # --------------------------------MODERATION--------------------------------
    # Enforcement + logging helpers shared by routes/moderation.py and the
    # endpoints moderation touches (joins, send_message, reactions, vocal, delete).

    def hasServerPerm(self, uid, server_id, perm):
        """True if uid holds `perm` on server_id. server-admin (and the owner)
        imply every moderation right — see checkAccessRights."""
        return self.checkAccessRights(uid, server_id, perm)

    def require_mod_perm(self, uid, server_id, perm):
        """403 unless uid holds the moderation right `perm` (or server-admin) on server_id."""
        if not self.hasServerPerm(uid, server_id, perm):
            raise HTTPError(self.response, 403, "forbidden")

    def isBannedFromServer(self, uid, server_id):
        return bool(self.db.getFilters("server_ban", ["server", "=", server_id, "and", "account", "=", uid]))

    def activeServerTimeout(self, uid, server_id):
        """The unexpired server_timeout row for (server, uid), or None. Expired rows
        are lazily deleted (same treatment as channel_mute.muted_until)."""
        rows = self.db.getFilters("server_timeout", ["server", "=", server_id, "and", "account", "=", uid])
        if not rows:
            return None
        row = rows[0]
        if row["expires_at"] is not None and row["expires_at"] <= datetime.datetime.now():
            self.db.deleteSomething("server_timeout", row["id"])
            return None
        return row

    def enforceNotTimedOut(self, uid, server_id):
        row = self.activeServerTimeout(uid, server_id)
        if row:
            raise HTTPError(self.response, 403, json.dumps({
                "error": "timed_out",
                "server_id": server_id,
                "expires_at": str(row["expires_at"]) if row["expires_at"] else None,
            }))

    def logModeration(self, server_id, moderator, action, target_account=None, reason=None, metadata=None):
        self.db.insertDict("moderation_log", {
            "server": server_id, "moderator": moderator, "target_account": target_account,
            "action": action, "reason": reason or None, "metadata": json.dumps(metadata or {}),
        })

    def logPlatform(self, moderator, action, target_account=None, target_server=None, reason=None, metadata=None):
        self.db.insertDict("platform_action_log", {
            "moderator": moderator, "action": action, "target_account": target_account,
            "target_server": target_server, "reason": reason or None, "metadata": json.dumps(metadata or {}),
        })

    def activeSuspension(self, uid):
        """The unexpired account_suspension row for uid, or None (expired rows lazily deleted).
        Checked on every request (checkJwt): one lookup on a UNIQUE column, and no
        in-process cache, which the other server processes couldn't invalidate."""
        rows = self.db.getFilters("account_suspension", ["account", "=", uid])
        if not rows:
            return None
        row = rows[0]
        if row["expires_at"] is not None and row["expires_at"] <= datetime.datetime.now():
            self.db.deleteSomething("account_suspension", row["id"])
            return None
        return row

    def checkJwt(self, verif=False):
        """Vesta's JWT check + the platform suspension gate: a suspended account is
        cut off on its next request, not only at its next login. (my_suspension
        calls the base Server.checkJwt to read its own status.)"""
        info = super().checkJwt(verif)
        row = self.activeSuspension(info["username"])
        if row:
            raise HTTPError(self.response, 403, json.dumps({
                "error": "account_suspended",
                "reason": row["reason"],
                "expires_at": str(row["expires_at"]) if row["expires_at"] else None,
            }))
        return info

    def forceDisconnectUser(self, uid, notif):
        """Tell the user's live clients why, then close them, on every instance (vesta's
        disconnectAccount, through the bus). Re-auth is refused by the suspension gate."""
        self.disconnectAccount(uid, notif)

    def notifyOwnDevices(self, uid, notif, client_id):
        """Echo a notif about uid's own action (message sent, edit, reaction, vote…) to
        uid's other tabs/devices, which the place broadcasts skip. The tab that made the
        request applied the change itself, and some handlers aren't idempotent (a poll
        option is appended, a sent message is still under its tmp_ id): it passes its
        socket's client_id (global.state.clientID) and is left out. Without the param
        (API clients, a tab from before this): no echo, it can't be told apart. An empty
        or unknown one (a tab whose socket is down, a notification quick reply): every
        socket of uid's gets it. Same check as routes/workspaces.py _announce_sheet."""
        if client_id is None:
            return None
        client_id = str(client_id)
        # Only uid's sockets get it: another account's client id excludes nothing
        origin = int(client_id) if client_id.isascii() and client_id.isdigit() and len(client_id) < 19 else None
        self.sendNotification(uid, notif, exclude=origin)

    def deleteMessageWithCleanup(self, message):
        """Delete a message row, removing its now-orphaned attachment files and
        refunding their size to the server/user quota. Callers handle authz + WS."""
        attachments = message.get("attachments")
        if isinstance(attachments, str):
            try:
                attachments = json.loads(attachments)
            except ValueError:
                attachments = []
        total_size = 0
        for attach in attachments or []:
            rel_path = attach.get("filepath", "") if isinstance(attach, dict) else ""
            if not rel_path:
                continue
            full_path = self.path + "/static/attachments/" + rel_path
            if os.path.exists(full_path) and self._isFilepathOrphaned(rel_path, exclude_message_id=message["id"]):
                total_size += os.path.getsize(full_path)
                try:
                    os.remove(full_path)
                except Exception as e:
                    print(f"Error deleting attachment {full_path}: {e}")

        if total_size > 0:
            # Refund whoever send_message charged: the server for a channel/forum post
            channel, _ = _lookupMessagePlace(self, message["place"])
            if channel:
                self._adjustStorage(channel["server"], -total_size)
            else:
                self._adjustUserStorage(message["sender"], -total_size)

        self.db.deleteSomething("message", message["id"])

        # A library GIF its uploader removed goes with the last message showing it (file + charge)
        for attach in attachments or []:
            rel_path = attach.get("filepath", "") if isinstance(attach, dict) else ""
            if rel_path.endswith(".gif") and "/" not in rel_path:
                routes.gifs.release_unused_gif(self, rel_path)

    # noinspection PyPackageRequirements
    def checkAccessRights(self, uid, server, action):
        if not self.db.getFilters("accessserver", ["account", "=", uid, "and", "server", "=", server]):
            return False

        serverInfos = self.db.getSomething("server", server)
        if serverInfos["owner"] == uid:
            return True

        # server-admin implies every server permission (never the op ones)
        return permissions.implies(self.getRights(server, uid), action)

    def getMemberRoles(self, serverId, uid):
        """Role rows held by uid on serverId, highest first (lowest position)."""
        serverRoles = {role["id"]: role for role in self.db.getAll("role", serverId, "server")}
        attributions = self.db.getFilters("role_attribution", ["account", "=", uid, "and", "server", "=", serverId])
        # .get: an attribution can outlive its role on a DB created before the FK (db/schema.sql)
        roles = [serverRoles[a["role"]] for a in attributions if a["role"] in serverRoles]
        return sorted(roles, key=lambda r: (r["position"], r["id"]))

    def getRights(self, serverId, uid):
        """Rights granted to uid on serverId: its roles' + the @everyone defaults."""
        server = self.db.getSomething("server", serverId)
        userRights = {right: right for right in (server or {}).get("default_permissions") or {}}
        for role in self.getMemberRoles(serverId, uid):
            for right in role["permissions"] or {}:
                userRights[right] = right
        return userRights

    def memberTopPosition(self, serverId, uid):
        """Position of uid's highest role (0 = top), or None if they hold none."""
        roles = self.getMemberRoles(serverId, uid)
        return roles[0]["position"] if roles else None

    def outranks(self, serverId, uid, position):
        """True if uid sits strictly above a role at `position` (None = @everyone,
        the very bottom). The owner outranks everything."""
        server = self.db.getSomething("server", serverId)
        if server and server["owner"] == uid:
            return True
        mine = self.memberTopPosition(serverId, uid)
        if mine is None:
            return False
        return position is None or mine < position

    def _getChannelTable(self, channelType):
        """Map channel type string to table name."""
        tables = {
            "textual": "textual_channel",
            "conv": "textual_channel",
            "vocal": "vocal_channel",
            "drive": "drive_channel",
            "note": "notes_channel",
            "forum": "forum_channel",
            "category": "server_cat",
        }
        return tables.get(channelType)

    def channelContext(self, uid, serverId):
        """What it takes to evaluate uid's rights in any channel of serverId, loaded
        once (a listing reuses it for every channel). None if uid isn't a member."""
        if not self.db.getFilters("accessserver", ["account", "=", uid, "and", "server", "=", serverId]):
            return None
        return self.channelContexts(serverId, [uid]).get(uid)

    def channelContexts(self, serverId, uids):
        """channelContext of several members at once ({uid: ctx}): the server-wide
        rows are read once, not once per member (a broadcast to a whole server).
        Membership is the caller's to check."""
        server = self.db.getSomething("server", serverId)
        if not server:
            return {}
        wanted = set(uids)
        server_roles = {role["id"]: role for role in self.db.getAll("role", serverId, "server") or []}
        held = {}
        # .get: an attribution can outlive its role on a DB created before the FK (db/schema.sql)
        for a in self.db.getAll("role_attribution", serverId, "server") or []:
            if a["account"] in wanted and a["role"] in server_roles:
                held.setdefault(a["account"], []).append(server_roles[a["role"]])
        overwrites = {}
        for row in self.db.getAll("channel_permission", serverId, "server") or []:
            overwrites.setdefault((row["channel"], row["channel_type"]), []).append(row)
        categories = {c["id"]: c for c in self.db.getAll("server_cat", serverId, "server") or []}
        default_rights = set(server.get("default_permissions") or {})
        contexts = {}
        for uid in wanted:
            roles = sorted(held.get(uid, []), key=lambda r: (r["position"], r["id"]))
            rights = set(default_rights)
            for role in roles:
                rights |= set(role["permissions"] or {})
            contexts[uid] = {"uid": uid, "is_owner": server["owner"] == uid, "rights": rights,
                             "role_ids": {r["id"] for r in roles}, "overwrites": overwrites, "categories": categories}
        return contexts

    @staticmethod
    def permissionLayers(chan, channelType, overwrites, categories):
        """[(is_private, overwrites)] of a channel: its category's, then its own.
        `overwrites` maps (id, type) -> rows, `categories` id -> server_cat row."""
        layers = []
        cat = categories.get(chan.get("category")) if channelType != "category" else None
        if cat:
            layers.append((cat.get("is_private"), overwrites.get((cat["id"], "category"), [])))
        layers.append((chan.get("is_private"), overwrites.get((chan["id"], channelType), [])))
        return layers

    def channelRights(self, ctx, chan, channelType):
        """Effective rights (set) of ctx's member in a channel (or category) row —
        permissions.channel_rights over the category layer then the channel's."""
        channelType = "textual" if channelType == "conv" else channelType
        layers = self.permissionLayers(chan, channelType, ctx["overwrites"], ctx["categories"])
        return permissions.channel_rights(
            channelType, ctx["rights"], ctx["is_owner"], layers, ctx["role_ids"], ctx["uid"])

    def channelMembersRights(self, chan, channelType):
        """{account: effective rights} for every member of chan's server, batched
        (one query per table) — for fan-out (message/typing broadcasts, mentions)."""
        serverId = chan["server"]
        server = self.db.getSomething("server", serverId)
        roles = {r["id"]: r for r in self.db.getAll("role", serverId, "server") or []}
        held = {}
        for a in self.db.getAll("role_attribution", serverId, "server") or []:
            if a["role"] in roles:
                held.setdefault(a["account"], set()).add(a["role"])
        channelType = "textual" if channelType == "conv" else channelType
        overwrites = {}
        for row in self.db.getAll("channel_permission", serverId, "server") or []:
            overwrites.setdefault((row["channel"], row["channel_type"]), []).append(row)
        categories = {c["id"]: c for c in self.db.getAll("server_cat", serverId, "server") or []}
        layers = self.permissionLayers(chan, channelType, overwrites, categories)
        base = set(server.get("default_permissions") or {})
        result = {}
        for member in self.db.getAll("accessserver", serverId, "server") or []:
            account = member["account"]
            role_ids = held.get(account, set())
            rights = set(base)
            for rid in role_ids:
                rights |= set(roles[rid]["permissions"] or {})
            result[account] = permissions.channel_rights(
                channelType, rights, server["owner"] == account, layers, role_ids, account)
        return result

    def checkChannelAccess(self, uid, channelId, channelType, action="view", ctx=None):
        """True if uid holds `action` in the channel: server rights (roles + @everyone)
        adjusted by the channel's overwrites, private channels denying view to @everyone.
        Owner and server-admin pass. Pass `ctx` (channelContext) when checking many channels."""
        table = self._getChannelTable(channelType)
        if not table:
            return False
        chan = self.db.getSomething(table, channelId)
        if not chan:
            return False
        ctx = ctx or self.channelContext(uid, chan["server"])
        if not ctx:
            return False
        action = permissions.CHANNEL_ALIASES.get(action, action)
        return action in self.channelRights(ctx, chan, channelType)

    def _getChannelType(self, channelId):
        """Detect channel type from its ID by checking all channel tables."""
        for ctype, table in [("textual", "textual_channel"), ("drive", "drive_channel"), ("vocal", "vocal_channel"), ("note", "notes_channel"), ("forum", "forum_channel")]:
            chan = self.db.getSomething(table, channelId)
            if chan:
                return ctype, chan
        return None, None


    def _get_sheet_col_widths(self, spreadsheet_id):
        rows = self.db.getFilters("note_spreadsheet_col", ["spreadsheet_id", "=", spreadsheet_id]) or []
        return {str(r["col_idx"]): int(r["width_px"]) for r in rows}


    def _sheet_ref(self, col_idx, row_num):
        col = int(col_idx)
        letters = ""
        while col >= 0:
            letters = chr(65 + (col % 26)) + letters
            col = (col // 26) - 1
        return f"{letters}{int(row_num)}"


    # Clients to notify when `uid`'s status changes: clients subscribed to uid,
    # plus uid's own clients (which get the detailed status).
    STATUS_RECIPIENTS_QUERY = (
        "select ac.id, ac.userid, ac.server, ac.idle from active_client ac"
        " join subscription s on ac.id = s.client where s.account = %s"
        " union"
        " select id, userid, server, idle from active_client where userid = %s;"
    )

    def sendStatusUpdates(self, uid):
        query = self.STATUS_RECIPIENTS_QUERY
        with self.db.pool.connection() as conn:
            r = conn.execute(query, (uid, uid)).fetchall()
        for client in r:
            status = {"id":uid}
            if client["userid"] == uid:
                self.getUsersStatus([status],detailed=True)
            else :
                self.getUsersStatus([status])

            if status["status"].get("mode"):
                status["status"]["mode"] = int(status["status"]["mode"])

            self.sendNotification(client["userid"], {"type": "update_status" ,"content": status})

    async def sendStatusUpdatesAsync(self, uid):
        query = self.STATUS_RECIPIENTS_QUERY
        with self.db.pool.connection() as conn:
            r = conn.execute(query, (uid, uid)).fetchall()
        for client in r:
            status = {"id":uid}
            if client["userid"] == uid:
                self.getUsersStatus([status],detailed=True)
            else :
                self.getUsersStatus([status])

            await self.sendNotificationAsync(client["userid"], {"type": "update_status" ,"content": status})

    def getUsersStatus(self, users,detailed=False):
        #these requests could be batched
        for user in users:
            params = self.db.getSomething('status', user['id'])

            if not params:
                self.db.insertDict("status", {"id": user['id']})
                params = {"mode": 0}

            if params.get('mode') is not None:
                params['mode'] = int(params['mode'])
            if params.get('expiration') is not None:
                params['expiration'] = str(params['expiration'])

            clients = self.db.getAll('active_client', user['id'], "userid")
            if not len(clients):
                if not detailed:
                    user['status'] = {'icon': 'spymode', 'text': "Offline"}
                    continue

            if params['mode'] == 0:
                idle = True
                for client in clients:
                    if not client['idle']:
                        idle = False
                if idle:
                    if detailed:
                        if not params['text']:
                            params['text'] = "Online"
                        user['status'] = {'icon': 'green', 'text': params['text'], 'emoji': params['emoji'], 'expiration': params['expiration'], 'mode': params['mode']}
                    else:
                        if not params['text']:
                            params['text'] = "Idle"
                        user['status'] = {'icon': 'orange', 'text': params['text'], 'emoji': params['emoji']}
                else:
                    if not params['text']:
                        params['text'] = "Online"
                    if detailed:
                        user['status'] = {'icon': 'green', 'text': params['text'], 'emoji': params['emoji'], 'expiration': params['expiration'], 'mode': params['mode']}
                    else:
                        user['status'] = {'icon': 'green', 'text': params['text'], 'emoji': params['emoji']}
            elif params['mode'] == 3:
                if detailed:
                    if not params['text']:
                        params['text'] = "Offline"
                    user['status'] = {'icon': 'spymode', 'text': params['text'], 'expiration': params['expiration'], 'mode': params['mode']}
                else:
                    user['status'] = {'icon': 'spymode', 'text': "Offline"}
            elif params['mode'] == 2:
                if not params['text']:
                    params['text'] = 'Do not Disturb'
                if detailed:
                    user['status'] = {'icon': 'RED', 'text': params['text'], 'emoji': params['emoji'], 'expiration': params['expiration'], 'mode': params['mode']}
                else:
                    user['status'] = {'icon': 'RED', 'text': params['text'], 'emoji': params['emoji']}
            elif params['mode'] == 1:
                if not params['text']:
                    params['text'] = 'Idle'
                if detailed:
                    user['status'] = {'icon': 'orange', 'text': params['text'], 'emoji': params['emoji'], 'expiration': params['expiration'], 'mode': params['mode']}
                else:
                    user['status'] = {'icon': 'orange', 'text': params['text'], 'emoji': params['emoji']}

import routes.transport      # noqa: E402,F401
import routes.users          # noqa: E402,F401
import routes.servers        # noqa: E402,F401
import routes.discovery      # noqa: E402,F401
import routes.conversations  # noqa: E402,F401
import routes.messaging      # noqa: E402,F401
import routes.conv_blocks    # noqa: E402,F401
import routes.calls          # noqa: E402,F401
import routes.workspaces     # noqa: E402,F401
import routes.drive          # noqa: E402,F401
import routes.attachments    # noqa: E402,F401
import routes.search         # noqa: E402,F401
import routes.moderation     # noqa: E402,F401
import routes.roles          # noqa: E402,F401
import routes.notes_sync     # noqa: E402,F401
import routes.mail           # noqa: E402,F401
import routes.mail_blocks    # noqa: E402,F401
import routes.gifs           # noqa: E402,F401
import routes.server_folders # noqa: E402,F401
ws_handlers.HANDLERS.update(routes.notes_sync.WS_HANDLERS)



# ── the worker's work (python server.py --worker, vesta/jobs.py) ──

@job("push", batch=500, retries=2)
def push_job(server, payloads):#push notifications
    server.sendPushBatch(payloads)


@every(10)
async def sweep_calls(server):
    await server.sweep_calls_once()


server = Mycelium(path=PATH, configFile="/server.ini")

