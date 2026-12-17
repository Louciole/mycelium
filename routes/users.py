"""User-account endpoints: identity/profile, friends & blocks, additional
emails, device push tokens, and personal API keys.

All functions take the live ``Mycelium`` instance as ``self`` and rely on
methods that remain on the class (``getUser``, ``getUsersStatus``, ``isAdmin``,
``sendNotification``, ``sendStatusUpdates``, ``saveFile``, ``db``, ``uniauth``).
"""
import json
import re
import secrets
import datetime

from vesta import Server, HTTPError
import webpush
from constants import B62, USER_STORAGE_QUOTA
from message_helpers import _lookupMessagePlace, vocal_chat_place

# Username rule: >=3 chars, letters/digits/underscore/dash/dot only.
REGEX_USERNAME = re.compile(r'^(?=.{3,}$)[a-zA-Z0-9_\-\.]*$')


# ------------------------------- devices -----------------------------------

@Server.expose
def register_device(self, token, platform='android'):
    """
    Register a mobile device push token.
    Called by the Capacitor app when it receives a FCM / APNs token.

    POST body (JSON): { "token": "...", "platform": "ios" | "android" }
    """
    uid = self.getUser()
    token = (token or '').strip()
    platform = (platform or 'android').strip()[:10]

    if not token:
        raise HTTPError(self.response, 400, "Missing token")

    # Upsert: update timestamp if token already exists for this account
    existing = self.db.getFilters("device_token", [
        "account", "=", uid, "AND", "token", "=", token
    ])
    if existing:
        self.db._do(lambda conn: conn.execute(
            "UPDATE device_token SET updated_at = NOW(), platform = %s WHERE account = %s AND token = %s",
            (platform, uid, token)
        ))
    else:
        self.db.insertDict("device_token", {
            "account": uid,
            "token": token,
            "platform": platform,
        })
    # A phone notifies one account: the active one, which registers its token at boot.
    # The device's other accounts (switch_account) stop receiving its pushes.
    self.db._do(lambda conn: conn.execute(
        "DELETE FROM device_token WHERE token = %s AND account <> %s", (token, uid)
    ))

    return json.dumps({"status": "ok"})


@Server.expose
def unregister_device(self, token=''):
    """
    Remove a device token when the user logs out.
    POST body (JSON): { "token": "..." }
    """
    uid = self.getUser()
    token = (token or '').strip()
    if token:
        self.db._do(lambda conn: conn.execute(
            "DELETE FROM device_token WHERE account = %s AND token = %s",
            (uid, token)
        ))
    return json.dumps({"status": "ok"})


MAX_WEB_PUSH_SUBSCRIPTIONS = 10   # an account's browsers; past it, the oldest go


@Server.expose
def register_web_push(self, endpoint='', p256dh='', auth=''):
    """
    Register this browser's Web Push subscription for the active account (static/webpush.mjs,
    at every boot while notifications are on). A browser notifies one account: the endpoint
    moves to whoever registers it last, as register_device does for a phone.

    POST body (JSON): PushSubscription.toJSON() flattened: { endpoint, p256dh, auth }
    """
    uid = self.getUser()
    endpoint = (endpoint or '').strip()
    if not webpush.allowed_endpoint(endpoint):
        raise HTTPError(self.response, 400, "Unknown push service")
    if not webpush.valid_keys(p256dh or '', auth or ''):
        raise HTTPError(self.response, 400, "Invalid subscription keys")
    with self.db.pool.connection() as conn:
        conn.execute(
            "INSERT INTO web_push_subscription (account, endpoint, p256dh, auth) VALUES (%s, %s, %s, %s) "
            "ON CONFLICT (endpoint) DO UPDATE SET account = EXCLUDED.account, p256dh = EXCLUDED.p256dh, "
            "auth = EXCLUDED.auth, updated_at = NOW()",
            (uid, endpoint, p256dh.strip(), auth.strip()))
        conn.execute(
            "DELETE FROM web_push_subscription WHERE account = %s AND id NOT IN ("
            "SELECT id FROM web_push_subscription WHERE account = %s ORDER BY updated_at DESC LIMIT %s)",
            (uid, uid, MAX_WEB_PUSH_SUBSCRIPTIONS))
    return json.dumps({"status": "ok"})


@Server.expose
def unregister_web_push(self, endpoint=''):
    """This browser's notifications turned off, or its account logging out.
    POST body (JSON): { "endpoint": "..." }"""
    uid = self.getUser()
    with self.db.pool.connection() as conn:
        conn.execute("DELETE FROM web_push_subscription WHERE account = %s AND endpoint = %s",
                     (uid, (endpoint or '').strip()))
    return json.dumps({"status": "ok"})


# ----------------------------- device accounts -----------------------------

@Server.expose
def get_device_accounts(self):
    """The accounts this device is logged into (Vesta's keyring), the active one
    first: [{id, active, verified, username, display, pfp}]. Switching and logging
    out one of them are Vesta's /switchAccount and /logoutAccount."""
    accounts = self.deviceAccounts()
    ids = [a["account"] for a in accounts]
    profiles = {p["id"]: p for p in self.db.getFilters("mycelium_account", ["id", "in", ids]) or []}
    logins = {a["id"]: a for a in self.uniauth.getFilters("account", ["id", "in", ids]) or []}
    result = []
    for a in accounts:
        profile = profiles.get(a["account"]) or {}
        login = logins.get(a["account"]) or {}
        result.append({
            "id": a["account"],
            "active": a["active"],
            "verified": bool(login.get("verified")),
            # No profile yet: an account still waiting for its verification code
            "username": profile.get("username") or login.get("email"),
            "display": profile.get("display"),
            "pfp": profile.get("pfp"),
        })
    return json.dumps(result, default=str)


# ----------------------------- identity ------------------------------------

@Server.expose
def get_users_info(self, users):
    uid = self.getUser()
    users = self.db.getFilters("mycelium_account", ["id", "in", json.loads(users)])
    self.getUsersStatus(users)
    return json.dumps(users, default=str)


@Server.expose
def get_user_info(self):
    uid = self.getUser()
    user = self.db.getSomething("mycelium_account", uid)
    self.getUsersStatus([user], detailed=True)
    user["channel_unreads"] = self.db.getAll("channel_unread", uid, "account") or []
    # Split offline notifs: DM notifs become standalone first-column bubbles, while
    # channel mentions only feed the per-server badge (never a separate notif bubble —
    # those are exclusively for DMs).
    all_notifs = self.db.getAll("offline_notifs", uid, "account") or []
    dm_notifs = []
    server_mention_counts = {}
    for notif in all_notifs:
        # A first-column bubble is only valid for a real DM/group conversation.
        if self.db.getSomething("conversation", notif["conversation"]):
            dm_notifs.append(notif)
            continue
        # Otherwise it's a channel mention → feed the per-server badge instead of
        # rendering a broken standalone bubble: a text channel or a vocal channel's
        # chat (its mentions are keyed by the chat's place id). Others just drop here.
        ch, _ = _lookupMessagePlace(self, notif["conversation"])
        if ch:
            sid = str(ch["server"])
            server_mention_counts[sid] = server_mention_counts.get(sid, 0) + notif["number"]
    user["notifs"] = dm_notifs
    user["server_mention_counts"] = server_mention_counts
    # Per-server unread flag: how many channels in each server have unread messages
    # (mention or not) — drives the small white indicator on the server icon.
    server_unread = {}
    for cu in user["channel_unreads"]:
        ch = self.db.getSomething("textual_channel", cu["channel"])
        if ch:
            sid = str(ch["server"])
            server_unread[sid] = server_unread.get(sid, 0) + 1
    user["server_unread"] = server_unread
    prefs = self.db.getAll("notification_pref", uid, "account")
    user["notif_prefs"] = {str(p["server"]): {"level": p["level"], "suppress_everyone": p["suppress_everyone"]} for p in prefs} if prefs else {}
    user["notif_overrides"] = [_override_row(r) for r in self.db.getAll("notification_override", uid, "account") or []]
    # Active server timeouts ({server_id: expires_at}) so the composer lock
    # survives a reload (static/moderation.mjs → updateComposerLock).
    user["server_timeouts"] = {}
    for t in self.db.getAll("server_timeout", uid, "account") or []:
        if self.activeServerTimeout(uid, t["server"]):
            user["server_timeouts"][str(t["server"])] = str(t["expires_at"]) if t["expires_at"] else None
    user["additional_emails"] = self.uniauth.getAll("additional_mail", uid, "account")
    user["isAdmin"] = self.isAdmin(uid)
    user["storage_quota"] = USER_STORAGE_QUOTA
    # Contact & friend-request privacy flags (defaults applied for older NULL rows),
    # read at boot into global.user.privacy for the settings UI.
    user["privacy"] = self.privacy_settings(uid)
    return json.dumps(user, default=str)


@Server.expose
def set_server_notif_pref(self, server_id, level=None, suppress_everyone=None):
    uid = self.getUser()
    if level is not None:
        level = int(level)
        if level not in (0, 1, 2):
            raise HTTPError(self.response, 400, "invalid level")
    existing = self.db.getFilters("notification_pref", ["account", "=", uid, "and", "server", "=", int(server_id)])
    if existing:
        row_id = existing[0]["id"]
        if level is not None:
            self.db.edit("notification_pref", row_id, "level", level)
        if suppress_everyone is not None:
            self.db.edit("notification_pref", row_id, "suppress_everyone", suppress_everyone == "true")
    else:
        row = {"account": uid, "server": int(server_id)}
        if level is not None:
            row["level"] = level
        if suppress_everyone is not None:
            row["suppress_everyone"] = suppress_everyone == "true"
        self.db.insertDict("notification_pref", row)
    return json.dumps({"ok": True})


def _override_row(row):
    """A notification_override row as the client keeps it (global.user.notif_overrides)."""
    return {"target": row["target"], "category": row["is_category"], "muted": row["muted"],
            "muted_until": str(row["muted_until"]) if row["muted_until"] else None, "level": row["level"]}


def _override_target(self, uid, target_id, target_type):
    """(target, is_category) of a category or a channel the member can see. A channel is
    keyed by its message place, the id notifyChannelMesage reads: text and forum channels
    are their own place, a vocal channel has its chat's; notes and drives have none."""
    if target_type == "category":
        cat = self.db.getSomething("server_cat", target_id)
        if not cat:
            raise HTTPError(self.response, 404, "category not found")
        self.require_member(uid, cat["server"])
        return cat["id"], True
    if target_type not in ("textual", "forum", "vocal"):
        raise HTTPError(self.response, 400, "this channel has no notifications")
    chan = self.require_channel_access(uid, target_id, target_type, "view")
    return (vocal_chat_place(self, chan["id"]) if target_type == "vocal" else chan["id"]), False


@Server.expose
def set_notification_override(self, target_id, target_type, muted=None, minutes=None, level=None):
    """A member's settings for a channel or a category: muted ("true" for `minutes`, or
    until unmuted / "false") and its notification level ("inherit", 0 all messages,
    1 mentions only, 2 nothing). A row back to "not muted, inherit" is deleted."""
    uid = self.getUser()
    target, is_category = _override_target(self, uid, target_id, target_type)
    key = {"account": uid, "target": target, "is_category": is_category}
    with self.db.pool.connection() as conn:
        row = conn.execute("SELECT * FROM notification_override WHERE account = %(account)s "
                           "AND target = %(target)s AND is_category = %(is_category)s", key).fetchone()
    values = {"muted": row["muted"], "muted_until": row["muted_until"], "level": row["level"]} if row         else {"muted": False, "muted_until": None, "level": None}
    if muted is not None:
        values["muted"] = muted == "true"
        values["muted_until"] = None
        if values["muted"] and minutes:
            if not str(minutes).isdigit() or int(minutes) <= 0:
                raise HTTPError(self.response, 400, "invalid duration")
            values["muted_until"] = datetime.datetime.now() + datetime.timedelta(minutes=int(minutes))
    if level is not None:
        if level not in ("inherit", "0", "1", "2"):
            raise HTTPError(self.response, 400, "invalid level")
        values["level"] = None if level == "inherit" else int(level)

    with self.db.pool.connection() as conn:
        if not values["muted"] and values["level"] is None:
            conn.execute("DELETE FROM notification_override WHERE account = %(account)s "
                         "AND target = %(target)s AND is_category = %(is_category)s", key)
            return json.dumps(_override_row({**key, **values}))
        row = conn.execute(
            "INSERT INTO notification_override (account, target, is_category, muted, muted_until, level) "
            "VALUES (%(account)s, %(target)s, %(is_category)s, %(muted)s, %(muted_until)s, %(level)s) "
            "ON CONFLICT (account, target, is_category) DO UPDATE SET muted = EXCLUDED.muted, "
            "muted_until = EXCLUDED.muted_until, level = EXCLUDED.level RETURNING *", {**key, **values}).fetchone()
    return json.dumps(_override_row(row))


# --------------------------- friends & blocks ------------------------------

PRIVACY_FIELDS = (
    "dm_from_server_members", "dm_message_requests",
    "friend_req_everyone", "friend_req_fof", "friend_req_server",
    "friend_req_show_messages",
)


@Server.expose
def block_user(self, user_id):
    uid = self.getUser()
    try:
        user_id = int(user_id)
    except (TypeError, ValueError):
        raise HTTPError(self.response, 400, "invalid user")
    if user_id == uid:
        raise HTTPError(self.response, 400, "you can't block yourself")
    if not self.db.getSomething("mycelium_account", user_id):
        raise HTTPError(self.response, 404, "user not found")
    if self.db.getFilters("blockship", ["blocker", "=", uid, "and", "blocked", "=", user_id]):
        return json.dumps({"status": "already_blocked"})
    block_id = self.db.insertDict("blockship", {"blocker": uid, "blocked": user_id}, getId=True)
    # The friendship goes too, and pending requests either way: none can be accepted
    # across a block (Discord semantics). Unblocking doesn't bring the friendship back.
    for pair in ((uid, user_id), (user_id, uid)):
        for r in self.db.getFilters("boatakopin", ["kopinprincipal", "=", pair[0], "and", "kopinsecondaire", "=", pair[1]]) or []:
            self.db.deleteSomething("boatakopin", r["id"])
    return json.dumps({"status": "ok", "id": block_id})


@Server.expose
def unblock_user(self, user_id):
    """Remove the caller's block on user_id. Fail-closed: 404 if no such block."""
    uid = self.getUser()
    try:
        user_id = int(user_id)
    except (TypeError, ValueError):
        raise HTTPError(self.response, 400, "invalid user")
    rows = self.db.getFilters("blockship", ["blocker", "=", uid, "and", "blocked", "=", user_id])
    if not rows:
        raise HTTPError(self.response, 404, "not blocked")
    for r in rows:
        self.db.deleteSomething("blockship", r["id"])
    return json.dumps({"status": "ok", "id": rows[0]["id"]})


@Server.expose
def change_privacy(self, key, value):
    """Update one contact/friend-request privacy flag for the caller. Toggles save
    instantly (no save bar); the client handles the 4xx on an invalid key."""
    uid = self.getUser()
    if key not in PRIVACY_FIELDS:
        raise HTTPError(self.response, 400, "invalid setting")
    val = value == "true"
    self.db.edit("mycelium_account", uid, key, val)
    return json.dumps({"status": "ok", "key": key, "value": val})


@Server.expose
def add_friend(self, username):
    uid = self.getUser()
    friend = self.db.getSomething("mycelium_account", username, "username")
    if not friend:
        return json.dumps({"error": "user not found"})
    if friend['id'] == uid:
        return json.dumps({"error": "You can't add yourself as a friend"})

    # Fail-closed: a block either way hides the user (don't leak that you're blocked).
    if self.is_blocked(uid, friend['id']):
        return json.dumps({"error": "user not found"})

    friendship = self.db.getFilters("boatakopin",
                                    ["kopinprincipal", "=", uid, "and", "kopinsecondaire", "=", friend['id'],
                                     ") or (", "kopinprincipal", "=", friend['id'], "and", "kopinsecondaire",
                                     "=", uid, ')'], "(")
    if friendship:
        return json.dumps({"error": "already friends or invitation already sent"})

    # Enforce the TARGET's friend-request privacy (everyone / friends-of-friends /
    # shared-server), fail-closed.
    if not self.can_friend_request(uid, friend['id']):
        return json.dumps({"error": "this user doesn't accept friend requests"})

    request = {"kopinprincipal": uid, "kopinsecondaire": friend['id'], "accepted": False}
    request["id"] = self.db.insertDict("boatakopin", request, True)
    self.sendNotification(friend['id'], {"type": "friend_request", "content": request})
    return json.dumps({"status": "ok"})


@Server.expose
def accept_friend(self, invitation_id):
    uid = self.getUser()
    friendship = self.db.getFilters("boatakopin", ["id", "=", invitation_id, "and", "kopinsecondaire", "=", uid])
    # Fail-closed: a request sent before a block (either way) can't be accepted —
    # answered like an unknown request (a block is never told)
    if friendship and self.is_blocked(uid, friendship[0]["kopinprincipal"]):
        raise HTTPError(self.response, 403, "forbidden")
    if friendship:
        self.db.edit("boatakopin", invitation_id, "accepted", True)
        conv_id = self.db.insertDict('conversation', {'name': ""}, getId=True)
        self.db.insertDict('accessconversation', {'account': uid, 'conversation': conv_id})
        self.db.insertDict('accessconversation',
                           {'account': friendship[0]["kopinprincipal"], 'conversation': conv_id})
        self.db.edit("boatakopin", invitation_id, "conv", conv_id)

        friendship[0]["conv"] = conv_id
        self.sendNotification(friendship[0]["kopinprincipal"], {"type": "accepted_request", "content": friendship[0]})

        conv = {"id": conv_id, "name": "", "members": [uid, friendship[0]["kopinprincipal"]], "private": True}
        self.sendNotification(uid, {"type": "added_conv", "content": conv})
        self.sendNotification(friendship[0]["kopinprincipal"], {"type": "added_conv", "content": conv})
        return json.dumps({"status": "ok", "conv": conv_id})
    raise HTTPError(self.response, 403, "forbidden")


@Server.expose
def get_friends(self):
    uid = self.getUser()
    friends = self.db.getFilters("boatakopin",
                                 ["accepted", "=", True, "and (", "kopinprincipal", "=", uid, "or",
                                  "kopinsecondaire", "=", uid, ")"])
    return json.dumps(friends)


@Server.expose
def get_blocked(self):
    uid = self.getUser()
    enemies = self.db.getAll("blockship", uid, "blocker")
    return json.dumps(enemies)


@Server.expose
def get_friend_invitations(self):
    uid = self.getUser()
    invitations = self.db.getFilters("boatakopin",
                                     ["accepted", "=", False, "and (", "kopinprincipal", "=", uid, "or",
                                      "kopinsecondaire", "=", uid, ")"])
    return json.dumps(invitations)


@Server.expose
def remove_friend(self, friendship_id):
    uid = self.getUser()
    friendship = self.db.getSomething("boatakopin", friendship_id)
    if friendship and friendship["accepted"] and (friendship["kopinprincipal"] == uid or friendship["kopinsecondaire"] == uid):
        self.db.deleteSomething("boatakopin", friendship_id)
        return json.dumps({"status": "ok"})
    raise HTTPError(self.response, 403, "forbidden")


# ------------------------------- profile -----------------------------------

@Server.expose
def change_username(self, value):
    uid = self.getUser()
    if re.fullmatch(REGEX_USERNAME, value):
        if not self.db.getSomething("mycelium_account", value, "username"):
            self.db.edit("mycelium_account", uid, "username", value)
            return json.dumps({"status": "ok"})
        else:
            return json.dumps({"error": "this username already exists"})
    return json.dumps({"error": "invalid username"})


@Server.expose
def change_status(self, value):
    uid = self.getUser()
    status = json.loads(value)
    self.db.edit("status", uid, "mode", status["mode"])
    self.db.edit("status", uid, "text", status["text"])
    self.db.edit("status", uid, "emoji", status["emoji"])
    if status["expiration"]:
        self.db.edit("status", uid, "expiration", status["expiration"])
    else:
        self.db.edit("status", uid, "expiration", None)
    self.sendStatusUpdates(uid)
    return json.dumps({"status": "ok"})


@Server.expose
def change_pfp(self, value):
    uid = self.getUser()
    filename = self.saveFile(value)
    self.db.edit("mycelium_account", uid, "pfp", filename)
    return json.dumps({"pfp": filename}, default=str)


@Server.expose
def change_banner(self, value):
    uid = self.getUser()
    filename = self.saveFile(value)
    self.db.edit("mycelium_account", uid, "banner", filename)
    return json.dumps({"banner": filename}, default=str)


@Server.expose
def change_profile(self, element, value):
    uid = self.getUser()
    allowed = ("display", "pronouns", "description", "faction", "pfp", "banner")
    if element not in allowed:
        return json.dumps({"error": "forbidden"})
    self.db.edit("mycelium_account", uid, element, value)
    return json.dumps({"status": "ok"})


# ----------------------------- emails --------------------------------------

@Server.expose
def add_email(self, email):
    uid = self.getUser()

    # Basic email validation
    email = email.strip().lower()
    if not re.match(r'^[^\s@]+@[^\s@]+\.[^\s@]+$', email):
        return json.dumps({"error": "Invalid email address"})

    # Check if email already exists in main accounts
    existing_user = self.uniauth.getUserCredentials(email)
    if existing_user:
        return json.dumps({"error": "This email is already registered to an account"})

    # Check if email already exists in additional emails
    existing_additional = self.uniauth.getSomething("additional_mail", email, "email")
    if existing_additional:
        return json.dumps({"error": "This email is already added to an account"})

    # Insert the new email
    email_id = self.uniauth.insertDict("additional_mail", {
        "account": uid,
        "email": email
    }, getId=True)

    return json.dumps({"id": email_id, "email": email, "account": uid})


@Server.expose
def remove_email(self, email_id):
    uid = self.getUser()

    # Check if the email belongs to the current user
    email_entry = self.uniauth.getSomething("additional_mail", email_id)
    if not email_entry or email_entry["account"] != uid:
        return json.dumps({"error": "Email not found or access denied"})

    # Delete the email
    self.uniauth.deleteSomething("additional_mail", email_id)

    return json.dumps({"success": True})


# ----------------------------- API keys ------------------------------------

@Server.expose
def create_api_key(self, name="", permissions="[]"):
    """Create a new API key for the authenticated user."""
    uid = self.getUser()
    try:
        if isinstance(permissions, str):
            permissions_parsed = json.loads(permissions)
        else:
            permissions_parsed = permissions
    except Exception:
        permissions_parsed = []

    new_key = ''.join(secrets.choice(B62) for _ in range(40))
    while self.db.getSomething("api_key", new_key, "key"):
        new_key = ''.join(secrets.choice(B62) for _ in range(40))

    key_id = self.db.insertDict("api_key", {"key": new_key, "owner": uid, "name": name}, getId=True)
    created = datetime.datetime.now()

    resp = {"id": key_id, "name": name, "key": new_key, "created": str(created), "permissions": permissions_parsed}
    return json.dumps(resp)


@Server.expose
def revoke_api_key(self, key_id):
    """Revoke (delete) an API key by its id. Only the owner can revoke their key."""
    uid = self.getUser()
    keyrow = self.db.getSomething("api_key", key_id)
    if not keyrow:
        raise HTTPError(self.response, 404, "Not Found")
    if keyrow.get("owner") != uid:
        raise HTTPError(self.response, 403, "forbidden")

    self.db.deleteSomething("api_key", key_id)
    return json.dumps({"status": "ok"})


@Server.expose
def regenerate_api_key(self, key_id):
    """Generate a new key value for an existing API key entry. Only the owner may regenerate."""
    uid = self.getUser()
    keyrow = self.db.getSomething("api_key", key_id)
    if not keyrow:
        raise HTTPError(self.response, 404, "Not Found")
    if keyrow.get("owner") != uid:
        raise HTTPError(self.response, 403, "forbidden")

    new_key = ''.join(secrets.choice(B62) for _ in range(40))
    while self.db.getSomething("api_key", new_key, "key"):
        new_key = ''.join(secrets.choice(B62) for _ in range(40))

    self.db.edit("api_key", key_id, "key", new_key)
    return json.dumps({"key": new_key})


@Server.expose
def get_user_api_keys(self):
    """Return the API keys for the authenticated user."""
    uid = self.getUser()
    keys = self.db.getAll("api_key", uid, "owner")
    for k in keys:
        if 'key' in k:
            k.pop('key')
    return json.dumps(keys, default=str)
