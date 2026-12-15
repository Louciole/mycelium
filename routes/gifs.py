"""GIF library: GIFs any member can send, uploaded by members and shared across the whole
instance.

Storage: a GIF is a public file at the root of static/attachments/ (like emojis and avatars),
named by the sha256 of its bytes, so the same GIF uploaded twice is stored once. The uploader
pays its size against their storage quota, once, while the file exists (`size` is 0 once
the file is gone).

A row is in one of three states:
- visible: listed and sendable;
- removed by its uploader (`removed`): hidden; while messages still show it, the file and its
  charge stay, and both go with the last of those messages (release_unused_gif). Uploading the
  same GIF again brings it back;
- moderated (`removed` and `moderated`): hidden by three distinct reports or by an admin. Its
  uploader still sees it in "Mes GIF" and can delete it, which frees the file (when no message
  uses it) but keeps the row as a tombstone: the same bytes can't be uploaded again. Only an
  admin restores it, with its reports cleared.

Locks: sending a GIF reads its row FOR SHARE in the transaction that inserts the message, and
everything that removes a file holds the row FOR UPDATE, so a file never goes while a message
picking it is being written.

Endpoints take the live Mycelium instance as ``self``; shared helpers remain on the class.
"""
import base64
import binascii
import hashlib
import json
import os
import re

from vesta import Server, HTTPError
from message_helpers import insert_message
from constants import USER_STORAGE_QUOTA

MAX_GIF_BYTES = 8 * 1024 * 1024
MAX_NAME = 80
MAX_TAGS = 8
MAX_TAG_LENGTH = 24
REPORTS_TO_HIDE = 3
PAGE = 48
DATA_URL_PREFIX = "data:image/gif;base64,"
GIF_SIGNATURES = (b"GIF87a", b"GIF89a")
TAG_RE = re.compile(r"^[\w-]{1,%d}$" % MAX_TAG_LENGTH)
GIF_COLUMNS = "id, name, tags, file, owner, size, width, height, removed, moderated, created_at"
POPULAR_TAGS = 12


def _clean_name(name):
    return " ".join(str(name or "").split())[:MAX_NAME] or "GIF"


def _clean_tags(tags):
    """Lower-case, unique tags; a malformed one is refused rather than guessed at."""
    if tags in (None, ""):
        return []
    if isinstance(tags, str):
        tags = tags.split(",")
    if not isinstance(tags, list) or len(tags) > MAX_TAGS:
        raise ValueError("invalid tags")
    cleaned = []
    for tag in tags:
        tag = str(tag).strip().lower()
        if not tag:
            continue
        if not TAG_RE.match(tag):
            raise ValueError("invalid tag")
        if tag not in cleaned:
            cleaned.append(tag)
    return cleaned


def _decode_gif(data_url):
    """The bytes of a GIF data URL, checked: type, size, and the GIF signature."""
    if not isinstance(data_url, str) or not data_url.startswith(DATA_URL_PREFIX):
        return None, (400, "Not a GIF")
    payload = data_url[len(DATA_URL_PREFIX):]
    if len(payload) > MAX_GIF_BYTES * 4 // 3 + 4:
        return None, (413, "GIF too large")
    try:
        data = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError):
        return None, (400, "Not a GIF")
    if len(data) > MAX_GIF_BYTES:
        return None, (413, "GIF too large")
    if len(data) < 10 or not data.startswith(GIF_SIGNATURES):
        return None, (400, "Not a GIF")
    return data, None


def _dimensions(data):
    """The GIF's logical screen size (header bytes 6-9, little-endian): the board lays its
    tiles out before the images load."""
    return int.from_bytes(data[6:8], "little"), int.from_bytes(data[8:10], "little")


def _public(row, uid):
    """A GIF as members see it: who uploaded it is not part of it, only whether it is the caller's."""
    gif = {"id": row["id"], "name": row["name"], "tags": list(row["tags"] or []), "file": row["file"],
           "width": row["width"], "height": row["height"], "mine": row["owner"] == uid, "created_at": row["created_at"]}
    if gif["mine"]:
        gif["hidden"] = bool(row["moderated"])   # "Mes GIF" shows what moderation removed
    return gif


def _gif_id(self, gif_id):
    try:
        return int(gif_id)
    except (TypeError, ValueError):
        raise HTTPError(self.response, 404, "GIF not found")


# Quota reads and writes go through the transaction's own connection: a second one taken from
# the pool (POOL_SIZE per process) while this one is held could wait on another request doing the same.
def _adjust(conn, uid, delta):
    if uid is not None and delta:
        conn.execute("UPDATE mycelium_account SET storage_usage = GREATEST(0, storage_usage + %s) WHERE id = %s",
                     (delta, uid))


def _check_quota(self, conn, uid, size):
    """Mycelium._checkUserQuota, on this connection: the same 413 and body."""
    row = conn.execute("SELECT storage_usage FROM mycelium_account WHERE id = %s", (uid,)).fetchone()
    usage = (row["storage_usage"] if row else 0) or 0
    if usage + size > USER_STORAGE_QUOTA:
        raise HTTPError(self.response, 413, json.dumps({
            "error": "storage_quota_exceeded", "current_usage": usage,
            "quota": USER_STORAGE_QUOTA, "target_type": "user"}))


def _drop_file(self, conn, row):
    """Remove a GIF's file and give its size back to its uploader. In the caller's transaction,
    with the row locked FOR UPDATE: a visible row is never passed here. An uploader-removed row
    goes with its file; a moderated one stays, fileless (size 0), so its bytes stay refused."""
    disk = os.path.join(self.path, "static", "attachments", row["file"])
    try:
        os.remove(disk)
    except FileNotFoundError:
        pass
    if row["moderated"]:
        conn.execute("UPDATE gif SET size = 0 WHERE id = %s", (row["id"],))
    else:
        conn.execute("DELETE FROM gif WHERE id = %s", (row["id"],))
    _adjust(conn, row["owner"], -row["size"])


def _unused(conn, row):
    """True when no message or drive file uses this GIF's file. Called with the row locked FOR
    UPDATE: a message being sent with it holds it FOR SHARE until its transaction commits, so it
    is visible to this (read committed) statement. The file name is hex + ".gif": nothing for
    LIKE to read as a wildcard."""
    if conn.execute("SELECT 1 FROM drive_file WHERE filepath = %s LIMIT 1", (row["file"],)).fetchone():
        return False
    return conn.execute("SELECT 1 FROM message WHERE attachments::text LIKE %s LIMIT 1",
                        (f"%{row['file']}%",)).fetchone() is None


@Server.expose
def list_gifs(self, query="", mine=False, before=None):
    """A page of GIFs, newest first. `query`: matches a name or a tag; `mine`: the caller's
    uploads, those moderation removed included (with `hidden`); `before`: the id to page back from."""
    uid = self.getUser()
    clauses, params = [], []
    if mine in (True, "true", "1", 1):
        clauses.append("owner = %s AND (NOT removed OR (moderated AND size > 0))")
        params.append(uid)
    else:
        clauses.append("NOT removed")
    text = str(query or "").strip().lower()[:MAX_NAME]
    if text:
        escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        clauses.append("(lower(name) LIKE %s OR %s = ANY(tags))")
        params += [f"%{escaped}%", text]
    if before not in (None, "", "null", "undefined"):
        try:
            params.append(int(before))
        except (TypeError, ValueError):
            raise HTTPError(self.response, 400, "invalid page")
        clauses.append("id < %s")
    sql = f"SELECT {GIF_COLUMNS} FROM gif WHERE {' AND '.join(clauses)} ORDER BY id DESC LIMIT %s"
    with self.db.pool.connection() as conn:
        rows = conn.execute(sql, (*params, PAGE)).fetchall()
    return json.dumps({"gifs": [_public(r, uid) for r in rows], "more": len(rows) == PAGE}, default=str)


@Server.expose
def gif_board_info(self):
    """What the board shows besides the GIFs: the most used tags (quick searches), how many
    GIFs the caller has in "Mes GIF", and their storage (the upload notice)."""
    uid = self.getUser()
    with self.db.pool.connection() as conn:
        tags = conn.execute(
            "SELECT tag, count(*) AS n FROM gif, unnest(tags) AS tag WHERE NOT removed"
            " GROUP BY tag ORDER BY n DESC, tag LIMIT %s", (POPULAR_TAGS,)).fetchall()
        mine = conn.execute(
            "SELECT count(*) AS n FROM gif WHERE owner = %s AND (NOT removed OR (moderated AND size > 0))",
            (uid,)).fetchone()["n"]
        account = conn.execute("SELECT storage_usage FROM mycelium_account WHERE id = %s", (uid,)).fetchone()
    return json.dumps({"tags": [t["tag"] for t in tags], "mine": mine,
                       "storage_usage": (account["storage_usage"] if account else 0) or 0, "quota": USER_STORAGE_QUOTA})


@Server.expose
def upload_gif(self, dataUrl, name="", tags=None):
    """Add a GIF to the library. The same GIF already there: `existing` says so, nobody is
    charged twice; removed by its uploader: whoever uploads it takes it back; moderated: refused."""
    uid = self.getUser()
    data, error = _decode_gif(dataUrl)
    if error:
        raise HTTPError(self.response, error[0], error[1])
    try:
        tags = _clean_tags(tags)
    except ValueError:
        raise HTTPError(self.response, 400, "Invalid tag")
    name = _clean_name(name)
    path = hashlib.sha256(data).hexdigest() + ".gif"   # what saveFile(…, ext="gif") names it

    with self.db.pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT * FROM gif WHERE file = %s FOR UPDATE", (path,)).fetchone()
        if row is not None and not row["removed"]:
            return json.dumps({"gif": _public(row, uid), "existing": True}, default=str)
        if row is not None and row["moderated"]:
            raise HTTPError(self.response, 403, "This GIF was removed")
        if row is not None:
            # Removed by its uploader, still shown by messages: the file is there, its charge
            # moves to whoever takes it back
            if row["owner"] != uid:
                _check_quota(self, conn, uid, row["size"])
            updated = conn.execute(
                "UPDATE gif SET owner = %s, removed = false, name = %s, tags = %s WHERE id = %s RETURNING " + GIF_COLUMNS,
                (uid, name, tags, row["id"])).fetchone()
            if row["owner"] != uid:
                _adjust(conn, row["owner"], -row["size"])
                _adjust(conn, uid, row["size"])
            return json.dumps({"gif": _public(updated, uid), "existing": False}, default=str)

        # A new GIF: the quota is checked before its bytes are written. Written while the
        # transaction is open: a delete of the same bytes holds their row until it commits.
        _check_quota(self, conn, uid, len(data))
        stored = self.saveFile(dataUrl, ext="gif")
        if stored != path:
            raise HTTPError(self.response, 500, "GIF storage")
        width, height = _dimensions(data)
        inserted = conn.execute(
            "INSERT INTO gif (owner, file, name, tags, size, width, height) VALUES (%s, %s, %s, %s, %s, %s, %s)"
            " ON CONFLICT (file) DO NOTHING RETURNING " + GIF_COLUMNS,
            (uid, path, name, tags, len(data), width, height)).fetchone()
        existing = inserted is None
        if existing:    # the same bytes landed in the meantime: that GIF is the one
            inserted = conn.execute("SELECT " + GIF_COLUMNS + " FROM gif WHERE file = %s", (path,)).fetchone()
        else:
            _adjust(conn, uid, len(data))   # charged only for the row this request created
    return json.dumps({"gif": _public(inserted, uid), "existing": existing}, default=str)


@Server.expose
def delete_gif(self, gif_id):
    """The uploader removes their GIF. Unused, its file goes and its size is given back; still
    shown by messages, it is only hidden (see release_unused_gif). A moderated GIF keeps its row."""
    uid = self.getUser()
    gid = _gif_id(self, gif_id)
    with self.db.pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT * FROM gif WHERE id = %s FOR UPDATE", (gid,)).fetchone()
        if row is None or row["owner"] != uid or (row["moderated"] and row["size"] == 0):
            raise HTTPError(self.response, 404, "GIF not found")
        if not row["removed"]:
            conn.execute("UPDATE gif SET removed = true WHERE id = %s", (gid,))
            row = {**row, "removed": True}
        freed = _unused(conn, row)
        if freed:
            _drop_file(self, conn, row)
    return json.dumps({"status": "ok", "deleted": freed})


def release_unused_gif(self, filepath):
    """After a message is deleted: an uploader-removed GIF it showed goes, file and charge, once
    no message shows it any more. Visible and moderated GIFs are left as they are."""
    with self.db.pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT * FROM gif WHERE file = %s FOR UPDATE", (filepath,)).fetchone()
        if row is None or not row["removed"] or row["moderated"]:
            return
        if _unused(conn, row):
            _drop_file(self, conn, row)


@Server.expose
def report_gif(self, gif_id):
    """Flag a GIF as inappropriate; enough distinct reports hide it until an admin decides
    (moderated: its uploader can't bring it back)."""
    uid = self.getUser()
    gid = _gif_id(self, gif_id)
    with self.db.pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT id, removed FROM gif WHERE id = %s FOR UPDATE", (gid,)).fetchone()
        if row is None or row["removed"]:
            raise HTTPError(self.response, 404, "GIF not found")
        conn.execute("INSERT INTO gif_report (gif, reporter) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                     (gid, uid))
        count = conn.execute("SELECT count(*) AS n FROM gif_report WHERE gif = %s", (gid,)).fetchone()["n"]
        if count >= REPORTS_TO_HIDE:
            conn.execute("UPDATE gif SET removed = true, moderated = true WHERE id = %s", (gid,))
    return json.dumps({"status": "ok"})


@Server.expose
def moderate_gif(self, gif_id, hidden):
    """Platform admins hide a GIF (hidden=true) or restore one moderation hid (hidden=false):
    a restore clears its reports, so the next ones start from zero. A GIF its uploader removed,
    or whose file is gone, can't be restored."""
    uid = self.getUser()
    if not self.isAdmin(uid):
        raise HTTPError(self.response, 403, "forbidden")
    hide = hidden in (True, "true", "1", 1)
    gid = _gif_id(self, gif_id)
    with self.db.pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT * FROM gif WHERE id = %s FOR UPDATE", (gid,)).fetchone()
        if row is None:
            raise HTTPError(self.response, 404, "GIF not found")
        if hide:
            if row["removed"] and not row["moderated"]:
                raise HTTPError(self.response, 409, "Removed by its uploader")
            row = conn.execute("UPDATE gif SET removed = true, moderated = true WHERE id = %s RETURNING " + GIF_COLUMNS,
                               (gid,)).fetchone()
        else:
            if not row["moderated"] or row["size"] == 0:
                raise HTTPError(self.response, 409, "Nothing to restore")
            conn.execute("DELETE FROM gif_report WHERE gif = %s", (gid,))
            row = conn.execute("UPDATE gif SET removed = false, moderated = false WHERE id = %s RETURNING " + GIF_COLUMNS,
                               (gid,)).fetchone()
    return json.dumps(_public(row, uid), default=str)


def post_gif_message(self, uid, place_id, gif_id, reply=None):
    """Post a message showing a library GIF (its public file: no folder, nothing stored). The
    row is read FOR SHARE in the message's own transaction: its file can't go meanwhile."""
    gid = _gif_id(self, gif_id)
    with self.db.pool.connection() as conn, conn.transaction():
        row = conn.execute("SELECT * FROM gif WHERE id = %s FOR SHARE", (gid,)).fetchone()
        if row is None or row["removed"]:
            raise HTTPError(self.response, 404, "GIF not found")
        attachment = {"mime": "image/gif", "filename": row["name"] + ".gif", "filepath": row["file"]}
        return insert_message(self, uid, place_id, attachments=json.dumps([attachment]), reply=reply, conn=conn)
