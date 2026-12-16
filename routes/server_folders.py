"""Server rail (left column): per-account order and folders.

Same model as the channel sidebar (routes/servers.py): `place` floats, one list per
container — the top level (folders + servers outside a folder) and each folder. A drag
writes the dragged item only (static/rail-drag.mjs). A folder holds 2 servers or more:
the DB dissolves a smaller one (trigger rail_dissolve_small_folder, db/schema.sql), so
leaving, a kick or a ban need nothing here. New servers go first (rail_place_on_join).

Every change is echoed to the account's other tabs (`server_rail`, with the rail itself).
"""
import json
import re

from vesta import Server, HTTPError
from routes.servers import _parse_place
from message_helpers import member_channel_level

MAX_FOLDER_NAME = 44
COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


def _query(self, sql, params, fetch=None):
    with self.db.pool.connection() as conn:
        cur = conn.execute(sql, params)
        if fetch == "one":
            return cur.fetchone()
        if fetch == "all":
            return cur.fetchall()
        return cur.rowcount


def _int(self, value, name):
    try:
        return int(value)
    except (TypeError, ValueError):
        raise HTTPError(self.response, 400, f"{name} must be an integer")


def _folder(self, uid, folder_id):
    """uid's folder `folder_id`, or 404 (someone else's folder is not told apart)."""
    row = _query(self, "SELECT * FROM server_folder WHERE id = %s AND account = %s",
                 (_int(self, folder_id, "folder_id"), uid), "one")
    if not row:
        raise HTTPError(self.response, 404, "Not Found")
    return row


def _rail(self, uid):
    """uid's folders and where each of its servers is: what the rail shows (rail.mjs applyRail)."""
    return {
        "folders": _query(self, "SELECT id, name, color, place, open FROM server_folder WHERE account = %s",
                          (uid,), "all") or [],
        "servers": _query(self, "SELECT server AS id, place, folder FROM accessServer WHERE account = %s",
                          (uid,), "all") or [],
    }


def _announce(self, uid, client_id):
    """The account's other tabs get the new rail (the requesting one is left out)."""
    if client_id is not None:
        self.notifyOwnDevices(uid, {"type": "server_rail", "content": _rail(self, uid)}, client_id)


def rail_servers(self, uid):
    """uid's servers, each with its rail place and folder (rail_place, rail_folder)."""
    return _query(self, "SELECT s.*, a.place AS rail_place, a.folder AS rail_folder "
                        "FROM server s JOIN accessServer a ON a.server = s.id WHERE a.account = %s",
                  (uid,), "all") or []


@Server.expose
def get_server_rail(self):
    return json.dumps(_rail(self, self.getUser()), default=str)


@Server.expose
def move_server(self, server_id, place, folder=None, client_id=None):
    """Put one of uid's servers at `place` in `folder` (empty: the top level). One UPDATE;
    leaving a folder of two dissolves it (trigger)."""
    uid = self.getUser()
    server_id = _int(self, server_id, "server_id")
    self.require_member(uid, server_id)
    place = _parse_place(self, place)
    folder_id = _folder(self, uid, folder)["id"] if folder not in (None, "", "null") else None
    _query(self, "UPDATE accessServer SET place = %s, folder = %s WHERE account = %s AND server = %s",
           (place, folder_id, uid, server_id))
    _announce(self, uid, client_id)
    return json.dumps({"ok": True})


@Server.expose
def create_server_folder(self, target_id, server_id, client_id=None):
    """Drop server `server_id` on server `target_id` (top level): a folder takes the
    target's place, the target first in it, the dragged server second. One transaction."""
    uid = self.getUser()
    target_id, server_id = _int(self, target_id, "target_id"), _int(self, server_id, "server_id")
    if target_id == server_id:
        raise HTTPError(self.response, 400, "a folder needs two servers")
    target = self.require_member(uid, target_id)
    self.require_member(uid, server_id)
    if target.get("folder") is not None:
        raise HTTPError(self.response, 400, "the target is already in a folder")
    with self.db.pool.connection() as conn:
        folder = conn.execute(
            "INSERT INTO server_folder (account, place) SELECT account, place FROM accessServer WHERE id = %s "
            "RETURNING id, name, color, place, open", (target["id"],)).fetchone()
        conn.execute(
            "UPDATE accessServer SET folder = %(f)s, place = CASE WHEN server = %(t)s THEN 1 ELSE 2 END "
            "WHERE account = %(uid)s AND server IN (%(t)s, %(s)s)",
            {"f": folder["id"], "t": target_id, "s": server_id, "uid": uid})
    _announce(self, uid, client_id)
    return json.dumps(folder, default=str)


@Server.expose
def edit_server_folder(self, folder_id, field, value=None, client_id=None):
    uid = self.getUser()
    folder = _folder(self, uid, folder_id)
    if field == "name":
        value = (value or "").strip() or None
        if value and len(value) > MAX_FOLDER_NAME:
            raise HTTPError(self.response, 400, f"Folder name must be at most {MAX_FOLDER_NAME} characters")
    elif field == "color":
        value = value or None
        if value and not COLOR.match(value):
            raise HTTPError(self.response, 400, "color must be #rrggbb")
    elif field == "open":
        value = str(value).lower() in ("true", "1")
    elif field == "place":
        value = _parse_place(self, value)
    else:
        raise HTTPError(self.response, 400, "unknown field")
    # `field` is one of the four above, never the request's own string
    column = {"name": "name", "color": "color", "open": "open", "place": "place"}[field]
    _query(self, f"UPDATE server_folder SET {column} = %s WHERE id = %s", (value, folder["id"]))
    _announce(self, uid, client_id)
    return json.dumps({"ok": True})


@Server.expose
def mark_server_folder_read(self, folder_id):
    """« Marquer le dossier comme lu »: the unread channels and pending mentions of the
    folder's servers are read, as mark_channel_read does for each (same read pushes).
    Returns the channels whose unread marker went."""
    uid = self.getUser()
    folder = _folder(self, uid, folder_id)
    params = {"uid": uid, "f": folder["id"]}
    servers = "SELECT server FROM accessServer WHERE account = %(uid)s AND folder = %(f)s"
    with self.db.pool.connection() as conn:
        unread = conn.execute(
            "DELETE FROM channel_unread cu USING textual_channel tc WHERE cu.account = %(uid)s "
            f"AND tc.id = cu.channel AND tc.server IN ({servers}) RETURNING tc.*", params).fetchall()
        # Mentions are keyed by their message place: a text channel, a vocal chat, a forum post
        mentions = conn.execute(
            "DELETE FROM offline_notifs n USING ("
            f"SELECT id, server FROM textual_channel WHERE server IN ({servers}) "
            f"UNION ALL SELECT vc.id, v.server FROM vocal_chat vc JOIN vocal_channel v ON v.id = vc.vocal WHERE v.server IN ({servers}) "
            f"UNION ALL SELECT id, server FROM forum_post WHERE server IN ({servers})"
            ") p WHERE n.account = %(uid)s AND n.conversation = p.id RETURNING p.id, p.server", params).fetchall()
    # Off the phones' trays where a push went out: a mention, or every message at "All messages"
    pushed = {(m["id"], m["server"]) for m in mentions}
    pushed |= {(ch["id"], ch["server"]) for ch in unread if member_channel_level(self, uid, ch, ch["id"]) == (False, 0)}
    for place, server in pushed:
        self.sendReadPush(uid, place, server)
    return json.dumps({"ok": True, "channels": [ch["id"] for ch in unread]})
