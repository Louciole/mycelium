from vesta import Server, HTTPError, HTTPRedirect, every
import json
import os
import datetime
import time
import hashlib

from callManager import CallManager
from driveManager import DriveManager
from forumManager import ForumMixin
from push import PushMixin
from storage import StorageMixin
from relations import RelationsMixin
from access import AccessMixin
from message_helpers import _lookupMessagePlace
from default_profile import random_display_name, random_default_pfp
from constants import PATH
import mailer
import mail_worker   # noqa: F401 (registers its worker job and periodic round)
import periodic      # noqa: F401 (the worker's housekeeping)
import ws_handlers


class Mycelium(AccessMixin, RelationsMixin, StorageMixin, PushMixin, ForumMixin, Server):
    features = {"websockets": True, "errors": {404: "/static/404.html"}}

    def __init__(self, *args, **kwargs):
        super().__init__(path=PATH, configFile="/server.ini", noStart=True)
        self.callManager = CallManager(self.db)
        self.drive = DriveManager(self)

        self._initPush()

        # Server mailboxes (routes/mail.py): their passwords are sealed with this key
        mailer.init_key(os.path.join(PATH, self.config.get("MAILING", "IDENTITY_KEY_PATH", fallback="mailing/mail_identities.fernet")))
        sender = self.config.get("MAILING", "MAILING_ADDRESS", fallback="")
        mailer.configure(self.config.getboolean("server", "DEBUG"), sender.rsplit("@", 1)[-1] if "@" in sender else "localhost")
        # Mail blocks' sends (routes/mail_blocks.py) are queued in the DB and sent by the worker
        # (mail_worker.py), like the push notifications below

        self.start()

    def onServe(self):
        routes.notes_sync.attach(self)   # the notes' NOTIFY channels, on the process's bus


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
                # VAPID_PUBLIC_KEY: browsers subscribe to Web Push with it (webpush.mjs), null: no Web Push
                f"const VAPID_PUBLIC_KEY = {json.dumps(getattr(self, 'web_push_public', None))};\n"
                # RELEASE: the code this page runs (framework/release.mjs pins its requests to it)
                f"const RELEASE = {json.dumps(self.release)};\n"
                "export {WEBSOCKETS, CONTENT_ORIGIN, PUSH, VAPID_PUBLIC_KEY, RELEASE}")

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


    # --------------------------------STORAGE QUOTA--------------------------------


    # --------------------------------USER CONTENT--------------------------------
    # Uploads are served from a separate, cookieless site ([CONTENT] ORIGIN, e.g.
    # https://mycelium.kip.yt), never from the app's origin: an uploaded HTML/SVG
    # opened there can't reach the session. Public files (avatars, banners, server
    # icons, emojis) sit at the root and are linked directly; private ones are the
    # files in a folder (routes/attachments.py, PRIVATE_FOLDERS: one per drive /
    # notes channel / message place), only through /attachment, which checks
    # access and redirects to a URL signed for nginx's secure_link.


    def onWSAuth(self,uid):
        self.sendStatusUpdates(uid)


    # ---------------------- social: blocks, friends, privacy ----------------
    # Shared, fail-closed helpers used by routes/users.py, conversations.py,
    # messaging.py and newConv to enforce the contact-privacy model.


    # --------------------------------MODERATION--------------------------------
    # Enforcement + logging helpers shared by routes/moderation.py and the
    # endpoints moderation touches (joins, send_message, reactions, vocal, delete).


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
        socket of uid's gets it. Same check as routes/spreadsheets.py _announce_sheet."""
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
import routes.spreadsheets   # noqa: E402,F401
import routes.note_images    # noqa: E402,F401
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

@every(10)
async def sweep_calls(server):
    await server.sweep_calls_once()


server = Mycelium(path=PATH, configFile="/server.ini")

