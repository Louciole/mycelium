"""Who may reach whom: blocks, friendships, shared servers and contact privacy (fail-closed helpers used by
routes/users.py, conversations.py, messaging.py and newConv)."""


class RelationsMixin:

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
