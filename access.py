"""Who may do what: platform admins, server membership and rights (roles), channel permissions
(overwrites, categories), moderation state (bans, timeouts, suspensions) and its logs."""
import datetime
import json

from vesta import HTTPError

import permissions


class AccessMixin:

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

    def require_member(self, uid, server_id):
        """Require that uid is a member of server_id. Returns the accessserver row."""
        access = self.db.getFilters("accessserver", ["account", "=", uid, "and", "server", "=", server_id])
        if not access:
            raise HTTPError(self.response, 403, "forbidden")
        return access[0]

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
