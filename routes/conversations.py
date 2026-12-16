"""Conversation (DM/group) CRUD and content.

Endpoints take the live Mycelium instance as ``self``; shared helpers remain on
the class (see server.py).
"""
import json

from vesta import Server, HTTPError
from params import int_param, json_param, is_int
from message_helpers import (_enrichMessagesWithPolls, _enrichMessagesWithReactions,
                             _enrichMessagesWithConvBlocks)


@Server.expose
def create_conv(self, name, members, private=False):
    uid = self.getUser()
    members = json.loads(members)
    others = [int(m) for m in members if int(m) != uid]
    # Fail-closed: can't open a conversation with anyone you're in a block relationship
    # with (also re-checked in newConv), nor pull someone into one — a DM or a group,
    # whatever the `private` flag — against their contact privacy. One answer for
    # both: a block is never told (same as add_friend).
    for m in others:
        if self.is_blocked(uid, m) or self.dm_permission(uid, m) == "deny":
            raise HTTPError(self.response, 403, "this user doesn't accept direct messages")
    conv_id = self.newConv(name, members, private)
    conv = self.db.getSomething("conversation", conv_id)
    all_members = self.db.getFilters("accessconversation", ["conversation", "=", conv_id])
    member_ids = [m["account"] for m in all_members]
    conv["members"] = member_ids
    creator_id = self.getUser()
    for member_id in member_ids:
        if member_id != creator_id:
            self.sendNotification(member_id, {"type": "added_conv", "content": conv})
    return json.dumps({"id": conv_id})


@Server.expose
def change_conv_pfp(self, conv_id, value):
    uid = self.getUser()
    conv_id = int(conv_id)
    members = self.db.getFilters("accessconversation", ["conversation", "=", conv_id])
    if not any(m["account"] == uid for m in members):
        raise HTTPError(self.response, 403, "forbidden")
    filename = self.saveFile(value)
    self.db.edit("conversation", conv_id, "pfp", filename)
    for m in members:
        self.sendNotification(m["account"], {"type": "edit_conv", "item": "pfp", "id": conv_id, "content": filename})
    return json.dumps({"pfp": filename})


@Server.expose
def edit_conv(self, element, value, conv_id):
    uid = self.getUser()
    conv_id = int(conv_id)
    if element not in ("name",):
        raise HTTPError(self.response, 400, "Invalid element")

    members = self.db.getAll("accessconversation", conv_id, "conversation")
    for j in range(0, len(members)):
        if members[j]["account"] == uid:
            self.db.edit("conversation", conv_id, element, value)

            for user in members:
                self.sendNotification(user["account"], {"type": "edit_conv", "item":element,"id":conv_id ,"content": value})

            return json.dumps({"status": "ok"})
    raise HTTPError(self.response, 403, "forbidden")


@Server.expose
def get_user_convs(self):
    uid = self.getUser()
    convs = self.db.getSomethingProxied("conversation", "accessconversation", "account", uid)
    for j in range(0, len(convs)):
        # TODO refactor, this is slow for no reason
        convs[j]["members"] = self.db.getFilters("accessconversation", ["conversation", "=", convs[j]["id"]])
        for i in range(0, len(convs[j]["members"])):
            convs[j]["members"][i] = convs[j]["members"][i]["account"]
    return json.dumps(convs, default=str)


@Server.expose
def get_conv_content(self, conv_id):
    uid = self.getUser()
    conv_id = int(conv_id)
    conv = self.db.getFilters("accessconversation", ["conversation", "=", conv_id, "and", "account", "=", uid])
    if conv:
        content = {}
        content["messages"] = self.db.getFilters("message", ["place", "=", conv_id, "order by timestamp"])
        _enrichMessagesWithPolls(self, content["messages"], uid)
        _enrichMessagesWithReactions(self, content["messages"])
        _enrichMessagesWithConvBlocks(self, content["messages"])
        return json.dumps(content, default=str)


@Server.expose
def subscribe(self, client_id, cat, items):
    uid = self.getUser()
    client_id = int_param(self, client_id, "client_id")
    client_infos = self.db.getSomething("active_client",client_id)
    if not client_infos or client_infos.get("userid") != uid:
        raise HTTPError(self.response,403, "forbidden")

    if cat=="user":
        # Called again for the users loaded later (crud.mjs loadUsers): already followed ones are skipped
        ids = json_param(self, items, list, "items")
        if not all(is_int(i) for i in ids):
            raise HTTPError(self.response, 400, "invalid items")
        with self.db.pool.connection() as conn:
            conn.execute("insert into subscription (client, account)"
                         " select %s, id from mycelium_account where id = any(%s)"
                         " on conflict do nothing", (client_id, ids))
