import hashlib
import json
import mimetypes
import os
import re
import secrets
import shutil
import time

from vesta import HTTPError, job, every
from vesta.http.response import Response
from constants import PHOTON_ORIGIN, USER_STORAGE_QUOTA


MAX_NAME_LENGTH = 255         # drive_file.filename / drive_folder.foldername are varchar(255)
MAX_LINKS = 50                # drive_links: refs resolved per call

# Chunked uploads (DriveManager.upload_start…): a chunk stays well under
# Cloudflare's 100 MB body limit; the client sends 8 MB ones.
UPLOAD_CHUNK_MAX = 16 * 1024 * 1024
UPLOAD_TTL = 24 * 3600        # an upload idle this long is dropped
UPLOAD_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
UPLOAD_OPEN_MAX = 20                  # unfinished uploads per user
UPLOAD_OPEN_BYTES = USER_STORAGE_QUOTA  # their declared sizes, together, per user
# token -> (sha256 so far, bytes it covers): spares finish re-reading the file.
# Lost on restart, or skipped by an out-of-order write: finish hashes the file then.
_upload_hashes = {}
# token -> {"done", "error"}: finishes placing their blob in a thread (upload_finish)
FINALIZE_JOB = "drive.finalize"
INLINE_HASH_MAX = 8 * 1024 * 1024   # a finish hashes up to one chunk itself; past that, the worker does

# The statuses these endpoints answer with that vesta doesn't list.
Response.CODES.setdefault(409, "409 Conflict")
Response.CODES.setdefault(410, "410 Gone")
Response.CODES.setdefault(429, "429 Too Many Requests")

# A blob's extension on disk (what nginx types it by): the name's final one,
# lowercased, when it is a plain token; else none. Shared by every drive write.
_EXT_RE = re.compile(r"[a-z0-9_+~-]{1,32}")


def _disk_ext(filename):
    ext = filename.rsplit('.', 1)[1].lower() if '.' in filename else ''
    return ext if _EXT_RE.fullmatch(ext) else ''

# "<#drive:12>" mentions a drive (its ids may collide with other channel
# types', hence the prefix); it can point inside it: "drive:12/d:45" (folder)
# or "drive:12/f:301" (file). See static/drive-links.mjs.
LINK_RE = re.compile(r"^drive:(\d+)(?:/([df]):(\d+))?$")

# Ancestor chain of a folder, root first (the folder itself last).
_PATH_SQL = """
WITH RECURSIVE anc AS (
    SELECT id, foldername, parent_folder, 0 AS depth FROM drive_folder WHERE id = %(id)s
  UNION ALL
    SELECT f.id, f.foldername, f.parent_folder, anc.depth + 1
    FROM drive_folder f JOIN anc ON f.id = anc.parent_folder
)
SELECT id, foldername AS name FROM anc ORDER BY depth DESC
"""

# One folder's content, with the author's names (one query per kind, not per row).
_FOLDERS_SQL = """
SELECT fo.*, a.display AS creator_name, a.username AS creator_username
FROM drive_folder fo LEFT JOIN mycelium_account a ON a.id = fo.creator
WHERE fo.drive_channel = %(drive)s AND fo.parent_folder IS NOT DISTINCT FROM %(parent)s::integer
ORDER BY lower(fo.foldername)
"""
_FILES_SQL = """
SELECT fi.*, a.display AS uploader_name, a.username AS uploader_username
FROM drive_file fi LEFT JOIN mycelium_account a ON a.id = fi.uploader
WHERE fi.drive_channel = %(drive)s AND fi.parent_folder IS NOT DISTINCT FROM %(parent)s::integer
ORDER BY lower(fi.filename)
"""

# Members of a server with at least one connected client (websocket open).
_ONLINE_MEMBERS_SQL = """
SELECT DISTINCT ac.userid FROM active_client ac
JOIN accessserver a ON a.account = ac.userid
WHERE a.server = %(server)s
"""


class DriveManager:
    """
    Handles all drive-channel logic.

    Instantiated with the server as `srv` so it can access
    srv.db, srv.response, srv.getUser(), srv.saveFile(), etc.
    """

    def __init__(self, srv):
        self.srv = srv


    def _photon_origin(self):
        """Allowed origin for cross-origin Photon requests (config override)."""
        try:
            return self.srv.config.get("integrations", "PHOTON_ORIGIN")
        except Exception:
            return PHOTON_ORIGIN

    def _add_cors_headers(self):
        """Allow the Photon editor (separate origin) to read credentialed
        responses. A specific origin + Allow-Credentials is required; "*" is
        illegal once cookies are involved."""
        self.srv.response.headers.append(
            ('Access-Control-Allow-Origin', self._photon_origin()))
        self.srv.response.headers.append(
            ('Access-Control-Allow-Credentials', 'true'))
        self.srv.response.headers.append(('Vary', 'Origin'))

    def _get_drive_access(self, drive_id, uid):
        """Return the drive row, or raise 404/403 (view-channels in this drive:
        private drives and view overwrites — membership alone isn't enough)."""
        return self.srv.require_channel_access(uid, drive_id, "drive", "view")

    def _resolve_folder(self, drive_id, folder_id, status=404):
        """``folder_id`` as an int (None = root of the drive), or raise when the
        folder doesn't exist or lives in another drive — access is checked on the
        drive, so a folder from elsewhere must never be accepted."""
        if folder_id in (None, "", "null"):
            return None
        try:
            folder_id = int(folder_id)
        except (TypeError, ValueError):
            raise HTTPError(self.srv.response, 400, "invalid folder")
        folder = self.srv.db.getSomething("drive_folder", folder_id)
        if not folder or int(folder["drive_channel"]) != int(drive_id):
            raise HTTPError(self.srv.response, status, "Folder not found in this drive")
        return folder_id

    def _clean_name(self, name):
        """A file/folder name: trimmed, 1..255 chars, no "/" (the separator of
        drive paths in links and in the # autocomplete)."""
        name = (name or "").strip()
        if not name or len(name) > MAX_NAME_LENGTH or "/" in name:
            raise HTTPError(self.srv.response, 400, "invalid name")
        return name

    def _path(self, folder_id):
        """[{id, name}] from the root of the drive down to ``folder_id`` (included)."""
        if folder_id is None:
            return []
        with self.srv.db.pool.connection() as conn:
            return [dict(r) for r in conn.execute(_PATH_SQL, {"id": folder_id}).fetchall()]

    def _listing(self, drive_id, parent_folder):
        params = {"drive": int(drive_id), "parent": parent_folder}
        with self.srv.db.pool.connection() as conn:
            folders = [dict(r) for r in conn.execute(_FOLDERS_SQL, params).fetchall()]
            files = [dict(r) for r in conn.execute(_FILES_SQL, params).fetchall()]
        return folders, files

    def _can_manage(self, drive, owner_uid, uid):
        """Replace/rename/delete someone's item: its author, the server owner, or
        manage-files in this drive."""
        if owner_uid == uid:
            return True
        server_info = self.srv.db.getSomething("server", drive["server"])
        if server_info and server_info["owner"] == uid:
            return True
        return self.srv.checkChannelAccess(uid, drive["id"], "drive", "manage-files")

    def notify_changed(self, drive_id):
        """Live updates for the connected members who can see the drive: an open
        drive reloads, drive links shown elsewhere are resolved again
        (static/servers/drive.mjs onDriveChanged). The author included — their
        other tabs must follow too. Offline members are skipped before any
        rights are computed."""
        drive = self.srv.db.getSomething("drive_channel", drive_id)
        if not drive:
            return
        with self.srv.db.pool.connection() as conn:
            online = {r["userid"] for r in conn.execute(_ONLINE_MEMBERS_SQL, {"server": drive["server"]}).fetchall()}
        if not online:
            return
        notif = {"type": "drive_changed", "content": {"drive_id": int(drive_id), "server_id": drive["server"]}}
        for account, rights in self.srv.channelMembersRights(drive, "drive").items():
            if account in online and "view-channels" in rights:
                self.srv.sendNotification(account, notif)

    def upload(self, user_id, drive_id, file, parent_folder=None):
        """Save a file to disk and create a drive_file record. Returns the new file id."""
        filename, content = file

        # Add dataURI prefix if not present
        if not content.startswith("data:"):
            mime_type, _ = mimetypes.guess_type(filename)
            if not mime_type:
                mime_type = "application/octet-stream"
            content = f"data:{mime_type};base64,{content}"

        # True final extension (a filename may hold several dots) — this is what
        # lands on disk and drives the content-type nginx serves. Any type is
        # allowed: active ones (HTML, SVG, JS…) are made inert where they're
        # served — /static/attachments/ is sandboxed (misc/nginx_*).
        ext = _disk_ext(filename)

        # Approximate file size from base64 length
        content_data = content.split(",")[1] if "," in content else content
        file_size = int(len(content_data) * 3 / 4)

        # Check storage quota before saving to disk
        drive = self.srv.db.getSomething("drive_channel", drive_id)
        if drive:
            self.srv._checkQuota(drive["server"], file_size)

        # Store content-addressed: name omitted -> saveFile uses sha256(content),
        # so the on-disk path can't be guessed/enumerated via /static/attachments/
        # (private drive files must not be reachable by their original name). The
        # human-readable name lives only in drive_file.filename.
        filepath = self.srv.saveFile(content, ext=ext, category=f"drive_{drive_id}")

        file_id = self.srv.db.insertDict("drive_file", {
            "drive_channel": drive_id,
            "filename": filename,
            "filepath": filepath,
            "size": file_size,
            "uploader": user_id,
            "parent_folder": parent_folder
        }, getId=True)

        if drive:
            self.srv._adjustStorage(drive["server"], file_size)

        return file_id

    def upload_on_behalf(self, API_KEY, email, filename, file):
        key = self.srv.db.getSomething("api_key", API_KEY, "key")
        if not key:
            raise HTTPError(self.srv.response, 403, "forbidden")

        key_user = self.srv.db.getSomething("mycelium_account", key["owner"])
        if not key_user or not self.srv.isAdmin(key_user["id"]):
            raise HTTPError(self.srv.response, 403, "forbidden")

        user = self.srv.uniauth.getUserCredentials(email)
        if not user:
            user = self.srv.uniauth.getSomething("additional_mail", email, "email")
            if not user:
                raise HTTPError(self.srv.response, 403, "forbidden")
            uid = user["account"]
        else:
            uid = user["id"]

        print("Uploading file on behalf of user", uid, filename)
        personal_server = self.srv.db.getSomething("personal_server", uid, "owner")
        if not personal_server:
            raise HTTPError(self.srv.response, 403, "no personal server found")

        first_drive = self.srv.db.getFilters(
            "drive_channel",
            ["server", "=", personal_server["server"], "order by place asc limit 1"]
        )
        if not first_drive:
            raise HTTPError(self.srv.response, 403, "no drive channel found")

        self.upload(uid, first_drive[0]["id"], (filename, file))
        self.notify_changed(first_drive[0]["id"])

    def _require_drive_write(self, drive, drive_id, uid):
        """Raise 403 unless ``uid`` may add/replace files in this drive."""
        if not self.srv.checkChannelAccess(uid, drive_id, "drive", "send-messages"):
            raise HTTPError(self.srv.response, 403, "No permission for this drive channel")

    def _get_drive_write_access(self, drive_id, uid):
        """Drive row for a write (new folder, moves): view + send-messages, like uploads."""
        drive = self._get_drive_access(drive_id, uid)
        self._require_drive_write(drive, drive_id, uid)
        return drive

    def upload_file(self, drive_id, filename, file, parent_folder=None):
        uid = self.srv.getUser()
        drive = self._get_drive_access(drive_id, uid)

        self._require_drive_write(drive, drive_id, uid)
        parent_folder = self._resolve_folder(drive_id, parent_folder)

        file_id = self.upload(uid, drive_id, (filename, file), parent_folder)
        self.notify_changed(drive_id)
        return json.dumps({"file_id": file_id, "filename": filename})

    # ── Resumable chunked uploads ─────────────────────────────────────────────
    # start → chunk… (in order, retried/resumed with status) → finish. The bytes
    # go to <app>/uploads_tmp/<token>.part (outside static/: never served), then
    # finish moves them to the content-addressed path saveFile would give them.
    # static/servers/drive-upload.mjs uploadSingleDriveFile is the client.
    #
    # An open upload (file_id NULL) reserves its declared size: against its
    # server's quota, and against UPLOAD_OPEN_BYTES per uploader (a user is in
    # many servers) — disk can't be filled with uploads never finished. A
    # finished row keeps file_id so a repeated finish answers the same file.

    def _upload_tmp_dir(self):
        return os.path.join(self.srv.path, "uploads_tmp")

    def _upload_tmp_path(self, token):
        # token is a row id (secrets.token_urlsafe: [A-Za-z0-9_-]) checked by
        # _own_upload, never the filename: no value can leave the folder.
        assert UPLOAD_TOKEN_RE.match(token)
        return os.path.join(self._upload_tmp_dir(), token + ".part")

    def _attachments_dir(self):
        return os.path.realpath(os.path.join(self.srv.path, "static", "attachments"))

    def _forget_upload(self, token):
        _upload_hashes.pop(token, None)

    def _drop_unlinked_blob(self, filepath, file_id):
        """The blob an unfinished upload had already placed (see _place_blob): no
        drive_file points at it, so unless something else shares its content it is
        an orphan nobody would ever delete."""
        if filepath and file_id is None and self.srv._isFilepathOrphaned(filepath):
            self._remove_blob(filepath)

    def _remove_upload(self, token):
        self._forget_upload(token)
        with self.srv.db.pool.connection() as conn:
            gone = conn.execute("DELETE FROM drive_upload WHERE id = %s RETURNING filepath, file_id",
                                (token,)).fetchone()
        if gone:
            self._drop_unlinked_blob(gone["filepath"], gone["file_id"])
        try:
            os.remove(self._upload_tmp_path(token))
        except FileNotFoundError:
            pass

    def sweep_uploads(self):
        """Drop uploads idle for UPLOAD_TTL (row + temp file; finished rows too,
        their file is in the drive), and stray .part files no row knows about."""
        now = time.time()
        with self.srv.db.pool.connection() as conn:
            dropped = conn.execute(
                "DELETE FROM drive_upload WHERE updated_at < now() - make_interval(secs => %s) "
                "RETURNING id, filepath, file_id", (UPLOAD_TTL,)).fetchall()
            live = {r["id"] for r in conn.execute("SELECT id FROM drive_upload").fetchall()}
        stale = [r["id"] for r in dropped]
        for row in dropped:
            self._forget_upload(row["id"])
            self._drop_unlinked_blob(row["filepath"], row["file_id"])
        folder = self._upload_tmp_dir()
        try:
            names = os.listdir(folder)
        except FileNotFoundError:
            return
        for name in names:
            token = name[:-5] if name.endswith(".part") else None
            path = os.path.join(folder, name)
            try:
                if token in live:
                    continue
                if token in stale or now - os.path.getmtime(path) > UPLOAD_TTL:
                    os.remove(path)
            except OSError:
                pass

    def _own_upload(self, upload_id):
        """The caller's upload row, or 404 (also for someone else's token: its
        existence isn't revealed)."""
        uid = self.srv.getUser()
        row = None
        if isinstance(upload_id, str) and UPLOAD_TOKEN_RE.match(upload_id):
            with self.srv.db.pool.connection() as conn:
                row = conn.execute("SELECT * FROM drive_upload WHERE id = %s", (upload_id,)).fetchone()
        if not row or int(row["uploader"]) != int(uid):
            raise HTTPError(self.srv.response, 404, "Upload not found")
        return uid, dict(row)

    def _upload_write_access(self, drive_id, uid):
        """Drive row; raise unless ``uid`` may still upload there (checked on
        every chunk: a member removed meanwhile can't keep writing)."""
        drive = self._get_drive_access(drive_id, uid)
        self._require_drive_write(drive, drive_id, uid)
        return drive

    def upload_start(self, drive_id, filename, size, parent_folder=None):
        uid = self.srv.getUser()
        drive = self._upload_write_access(drive_id, uid)
        parent_folder = self._resolve_folder(drive_id, parent_folder)
        filename = self._clean_name(filename)
        try:
            size = int(size)
        except (TypeError, ValueError):
            raise HTTPError(self.srv.response, 400, "invalid size")
        if size < 0:
            raise HTTPError(self.srv.response, 400, "invalid size")

        with self.srv.db.pool.connection() as conn:
            mine = conn.execute(
                "SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes FROM drive_upload "
                "WHERE uploader = %s AND file_id IS NULL", (uid,)).fetchone()
            reserved = conn.execute(
                "SELECT coalesce(sum(u.size), 0) AS bytes FROM drive_upload u "
                "JOIN drive_channel d ON d.id = u.drive_channel "
                "WHERE d.server = %s AND u.file_id IS NULL", (drive["server"],)).fetchone()["bytes"]
        if mine["n"] >= UPLOAD_OPEN_MAX or int(mine["bytes"]) + size > UPLOAD_OPEN_BYTES:
            raise HTTPError(self.srv.response, 429, "too many uploads in progress")
        self.srv._checkQuota(drive["server"], int(reserved) + size)

        token = secrets.token_urlsafe(24)
        os.makedirs(self._upload_tmp_dir(), exist_ok=True)
        open(self._upload_tmp_path(token), "wb").close()
        with self.srv.db.pool.connection() as conn:
            conn.execute(
                "INSERT INTO drive_upload (id, drive_channel, uploader, filename, parent_folder, size) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
                (token, int(drive_id), uid, filename, parent_folder, size))
        _upload_hashes[token] = (hashlib.sha256(), 0)
        return json.dumps({"upload_id": token, "chunk_size": UPLOAD_CHUNK_MAX})

    def upload_chunk(self, upload_id, offset, length, chunk):
        """Append ``chunk`` at ``offset`` (must be the bytes received so far; a
        re-sent chunk already stored is acknowledged without writing). The chunk
        is a multipart part sent with "charset=latin1" (vesta decodes parts as
        text): encoding it back gives the bytes, and ``length`` (its byte size,
        from the client) catches a part decoded with another charset."""
        uid, row = self._own_upload(upload_id)
        try:
            offset, length = int(offset), int(length)
        except (TypeError, ValueError):
            raise HTTPError(self.srv.response, 400, "invalid offset")
        if length > UPLOAD_CHUNK_MAX:
            raise HTTPError(self.srv.response, 400, "chunk too large")
        if isinstance(chunk, str):
            try:
                data = chunk.encode("latin1")
            except UnicodeEncodeError:
                raise HTTPError(self.srv.response, 400, "chunk must be sent as latin1")
        elif isinstance(chunk, (bytes, bytearray)):
            data = bytes(chunk)
        else:
            raise HTTPError(self.srv.response, 400, "missing chunk")
        if len(data) != length:
            raise HTTPError(self.srv.response, 400, "chunk length mismatch")

        received, size = int(row["received"]), int(row["size"])
        if offset < 0 or offset + length > size:
            raise HTTPError(self.srv.response, 400, "chunk out of range")
        if offset + length <= received:
            return json.dumps({"received": received})   # a retry of a stored chunk
        if offset != received:
            raise HTTPError(self.srv.response, 409, json.dumps({"received": received}))
        self._upload_write_access(row["drive_channel"], uid)

        path = self._upload_tmp_path(upload_id)
        try:
            with open(path, "r+b") as fh:
                fh.seek(offset)
                fh.write(data)
                fh.truncate()   # drop the tail of a write cut short before
        except FileNotFoundError:
            self._remove_upload(upload_id)
            raise HTTPError(self.srv.response, 410, "Upload lost, start again")
        received = offset + length
        with self.srv.db.pool.connection() as conn:
            conn.execute("UPDATE drive_upload SET received = %s, updated_at = now() WHERE id = %s",
                         (received, upload_id))
        hasher = _upload_hashes.get(upload_id)
        if hasher and hasher[1] == offset:
            hasher[0].update(data)
            _upload_hashes[upload_id] = (hasher[0], received)
        else:
            _upload_hashes.pop(upload_id, None)   # finish hashes the file instead
        return json.dumps({"received": received})

    def upload_status(self, upload_id):
        _uid, row = self._own_upload(upload_id)
        return json.dumps({"received": int(row["received"]), "size": int(row["size"])})

    def upload_cancel(self, upload_id):
        """The client gave up: free the reservation now rather than in 24 h."""
        _uid, row = self._own_upload(upload_id)
        if row["file_id"] is None and self._finalize_state(upload_id) not in ("queued", "running"):
            self._remove_upload(upload_id)
        return json.dumps({"status": "ok"})

    def _blob_path(self, drive_id, digest, filename):
        """Relative path saveFile(content, ext, category="drive_<id>") would give,
        and its absolute path (checked to stay inside static/attachments)."""
        ext = _disk_ext(filename)
        rel = f"drive_{int(drive_id)}/{digest}" + (f".{ext}" if ext else "")
        base = self._attachments_dir()
        dest = os.path.realpath(os.path.join(base, rel))
        if not dest.startswith(base + os.sep):
            raise ValueError("invalid attachment path")
        return rel, dest

    def _place_blob(self, token, tmp, drive_id, filename, digest=None):
        """Hash ``tmp`` (unless ``digest`` is known) and move it to its blob path;
        record the path on the row. A copy across filesystems lands under a
        temporary name first, so a crash never leaves a truncated blob."""
        if digest is None:
            h = hashlib.sha256()
            with open(tmp, "rb") as fh:
                for block in iter(lambda: fh.read(1024 * 1024), b""):
                    h.update(block)
            digest = h.hexdigest()
        rel, dest = self._blob_path(drive_id, digest, filename)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        try:
            os.replace(tmp, dest)
        except OSError:
            partial = os.path.join(os.path.dirname(dest), f".{token}.copy")
            shutil.copyfile(tmp, partial)
            os.replace(partial, dest)
            os.remove(tmp)
        with self.srv.db.pool.connection() as conn:
            conn.execute("UPDATE drive_upload SET filepath = %s, updated_at = now() WHERE id = %s", (rel, token))
        return rel

    def _finalize_state(self, token):
        """Status of the worker's job placing this upload's blob ("queued", "running", "done",
        "failed"), or None if there is none."""
        row = self.srv.db._do(lambda c: c.execute(
            # the kind written out: the partial index idx_vesta_job_drive_token matches it
            "SELECT status FROM vesta_job WHERE kind = 'drive.finalize' AND payload->>'token' = %s "
            "ORDER BY id DESC LIMIT 1", (token,)).fetchone())
        return row["status"] if row else None

    def finalize_job(self, payload):
        """In the worker: hash the upload's temp file and move it to its blob path."""
        token = payload["token"]
        tmp = self._upload_tmp_path(token)
        if os.path.isfile(tmp):
            self._place_blob(token, tmp, payload["drive_id"], payload["filename"])

    def upload_finish(self, upload_id):
        """Turn a complete upload into a drive file: {file_id, filename}, again on a
        repeated call. A big file whose hash isn't known yet (server restarted) or
        that must be copied across filesystems is placed by the worker, not on this
        request — the answer is then {"pending": true}: call again."""
        uid, row = self._own_upload(upload_id)
        if row["file_id"] is not None:
            return json.dumps({"file_id": int(row["file_id"]), "filename": row["filename"]})
        drive_id = int(row["drive_channel"])
        size = int(row["size"])
        if int(row["received"]) != size:
            raise HTTPError(self.srv.response, 409, json.dumps({"received": int(row["received"]), "size": size}))
        # Rights may have changed since start: same checks as a one-shot upload.
        drive = self._upload_write_access(drive_id, uid)
        parent_folder = self._resolve_folder(drive_id, row["parent_folder"])
        # Its own reservation turns into usage here: only its size is checked.
        self.srv._checkQuota(drive["server"], size)

        rel = row["filepath"]
        if rel is None:
            state = self._finalize_state(upload_id)
            if state in ("queued", "running"):
                return json.dumps({"pending": True})
            if state == "failed":
                self._remove_upload(upload_id)
                raise HTTPError(self.srv.response, 410, "Upload lost, start again")
            tmp = self._upload_tmp_path(upload_id)
            if not os.path.isfile(tmp) or os.path.getsize(tmp) != size:
                self._remove_upload(upload_id)
                raise HTTPError(self.srv.response, 410, "Upload lost, start again")
            hasher = _upload_hashes.get(upload_id)
            same_fs = os.stat(tmp).st_dev == os.stat(self._attachments_dir()).st_dev
            if hasher and hasher[1] == size and same_fs:
                rel = self._place_blob(upload_id, tmp, drive_id, row["filename"], hasher[0].hexdigest())
            elif size <= INLINE_HASH_MAX and same_fs:
                # Its chunks went to several processes (no running hash here): a small file is
                # hashed on the spot (milliseconds), only a big one waits for the worker
                rel = self._place_blob(upload_id, tmp, drive_id, row["filename"])
            else:
                self.srv.enqueue(FINALIZE_JOB, {"token": upload_id, "drive_id": drive_id, "filename": row["filename"]},
                                 account=uid)
                return json.dumps({"pending": True})
        elif not os.path.isfile(os.path.join(self._attachments_dir(), rel)):
            self._remove_upload(upload_id)
            raise HTTPError(self.srv.response, 410, "Upload lost, start again")

        # The file and the row's file_id in one transaction, the row locked first: two
        # finishes at once (the client retries one that timed out while it still runs)
        # or one retried after a crash never create the drive file twice.
        created = False
        with self.srv.db.pool.connection() as conn:
            locked = conn.execute("SELECT file_id FROM drive_upload WHERE id = %s FOR UPDATE",
                                  (upload_id,)).fetchone()
            if not locked:   # swept or cancelled meanwhile
                file_id = None
            elif locked["file_id"] is not None:   # the other finish won
                file_id = int(locked["file_id"])
            else:
                file_id = conn.execute(
                    "INSERT INTO drive_file (drive_channel, filename, filepath, size, uploader, parent_folder) "
                    "VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                    (drive_id, row["filename"], rel, size, uid, parent_folder)).fetchone()["id"]
                conn.execute("UPDATE drive_upload SET file_id = %s, updated_at = now() WHERE id = %s",
                             (file_id, upload_id))
                created = True
        if file_id is None:
            raise HTTPError(self.srv.response, 410, "Upload lost, start again")
        if created:
            self.srv._adjustStorage(drive["server"], size)
            self._forget_upload(upload_id)
            self.notify_changed(drive_id)
        return json.dumps({"file_id": file_id, "filename": row["filename"]})

    def list_drive(self, drive_id, folder_id=None):
        """One folder of a drive (None = root): its subfolders, its files and the
        path from the root, so the client can open any folder from a link."""
        uid = self.srv.getUser()
        drive = self._get_drive_access(drive_id, uid)
        folder_id = self._resolve_folder(drive_id, folder_id)
        folders, files = self._listing(drive_id, folder_id)
        folder = self.srv.db.getSomething("drive_folder", folder_id) if folder_id else None
        return json.dumps({
            "drive_id": int(drive_id),
            "server_id": drive["server"],
            "folder_id": folder_id,
            "folder_creator": folder["creator"] if folder else None,
            "path": self._path(folder_id),
            "folders": folders,
            "files": files,
        }, default=str)

    def get_files(self, drive_id, parent_folder=None):
        """Kept for older clients (the mobile bundle); list_drive replaces it."""
        uid = self.srv.getUser()
        self._get_drive_access(drive_id, uid)
        parent_folder = self._resolve_folder(drive_id, parent_folder)
        return json.dumps(self._listing(drive_id, parent_folder)[1], default=str)

    def get_folders(self, drive_id, parent_folder=None):
        """Kept for older clients (the mobile bundle); list_drive replaces it."""
        uid = self.srv.getUser()
        self._get_drive_access(drive_id, uid)
        parent_folder = self._resolve_folder(drive_id, parent_folder)
        return json.dumps(self._listing(drive_id, parent_folder)[0], default=str)

    def preview_file(self, file_id, max_bytes=2000):
        uid = self.srv.getUser()

        file_info = self.srv.db.getSomething("drive_file", file_id)
        if not file_info:
            raise HTTPError(self.srv.response, 404, "File not found")

        self._get_drive_access(file_info["drive_channel"], uid)

        filepath = self.srv.path + "/static/attachments/" + file_info["filepath"]
        if not os.path.exists(filepath):
            raise HTTPError(self.srv.response, 404, "File not found on disk")

        max_bytes = min(int(max_bytes), 5000)
        try:
            with open(filepath, 'r', encoding='utf-8', errors='replace') as fh:
                content = fh.read(max_bytes)
        except Exception:
            raise HTTPError(self.srv.response, 400, "Cannot read file as text")

        self.srv.response.headers.append(('Content-Type', 'text/plain; charset=utf-8'))
        return content

    def download_file(self, file_id):
        uid = self.srv.getUser()

        file_info = self.srv.db.getSomething("drive_file", file_id)
        if not file_info:
            raise HTTPError(self.srv.response, 404, "File not found")

        self._get_drive_access(file_info["drive_channel"], uid)
        self._add_cors_headers()
        return self.srv.send_download(file_info["filepath"], file_info["filename"])

    def _files_in_folder(self, drive_id, parent_folder):
        """List drive_file rows directly under ``parent_folder`` (None = root)."""
        if parent_folder:
            return self.srv.db.getAll("drive_file", parent_folder, "parent_folder") or []
        return self.srv.db.getFilters("drive_file", [
            "drive_channel", "=", drive_id, "and", "parent_folder", "is", None
        ]) or []

    def _unique_filename(self, drive_id, parent_folder, filename):
        """Return ``filename`` made unique within its folder by appending
        " (n)" before the extension, so "save as new" never silently shadows an
        existing same-named file."""
        names = {f["filename"] for f in self._files_in_folder(drive_id, parent_folder)}
        if filename not in names:
            return filename
        dot = filename.rfind('.')
        base = filename if dot == -1 else filename[:dot]
        ext = '' if dot == -1 else filename[dot:]
        n = 1
        while f"{base} ({n}){ext}" in names:
            n += 1
        return f"{base} ({n}){ext}"

    def save_file(self, file_id, file, mode="overwrite", filename=None):
        """Save edits coming back from the Photon editor.

        ``file`` is a base64 (data-URI or raw) string, matching ``upload``'s
        contract. ``mode``:
          - ``"overwrite"`` → replace the existing file in place (same id).
                              Restricted to the uploader or a server admin, to
                              match ``delete_file``'s authority over a file.
          - ``"new"``       → create a sibling in the same folder (non-destructive,
                              e.g. opened logo.psd, saved as logo.pto). ``filename``
                              is required and supplies the new name/extension.
        The originating drive/folder is derived from ``file_id`` so the caller can
        never target an arbitrary drive. The blob is stored content-addressed
        (sha256), so distinct files never collide on disk.
        """
        uid = self.srv.getUser()

        file_info = self.srv.db.getSomething("drive_file", file_id)
        if not file_info:
            raise HTTPError(self.srv.response, 404, "File not found")

        drive_id = file_info["drive_channel"]
        drive = self._get_drive_access(drive_id, uid)
        self._require_drive_write(drive, drive_id, uid)

        self._add_cors_headers()

        if mode not in ("overwrite", "new"):
            raise HTTPError(self.srv.response, 400, "Invalid save mode")

        new_name = filename or file_info["filename"]

        # Normalise to a data-URI and approximate the decoded size.
        content = file
        if not content.startswith("data:"):
            mime_type, _ = mimetypes.guess_type(new_name)
            content = f"data:{mime_type or 'application/octet-stream'};base64,{content}"
        content_data = content.split(",")[1] if "," in content else content
        new_size = int(len(content_data) * 3 / 4)

        ext = _disk_ext(new_name)

        if mode == "new":
            new_name = self._unique_filename(drive_id, file_info.get("parent_folder"), new_name)
            self.srv._checkQuota(drive["server"], new_size)
            # name="" → content-addressed path (no collision with the original).
            filepath = self.srv.saveFile(content, ext=ext, category=f"drive_{drive_id}")
            new_id = self.srv.db.insertDict("drive_file", {
                "drive_channel": drive_id,
                "filename": new_name,
                "filepath": filepath,
                "size": new_size,
                "uploader": uid,
                "parent_folder": file_info.get("parent_folder"),
            }, getId=True)
            self.srv._adjustStorage(drive["server"], new_size)
            self.notify_changed(drive_id)
            return json.dumps({"file_id": new_id, "filename": new_name, "mode": "new"})

        # ── Overwrite in place — uploader or admin only ───────────────────────
        if not self._can_manage(drive, file_info["uploader"], uid):
            raise HTTPError(self.srv.response, 403,
                            "Only the uploader or a server admin can overwrite this file")

        old_size = file_info.get("size", 0)
        # Only the *delta* counts against the quota for an in-place replace.
        self.srv._checkQuota(drive["server"], new_size - old_size)

        new_filepath = self.srv.saveFile(content, ext=ext, category=f"drive_{drive_id}")

        old_filepath = file_info["filepath"]
        self.srv.db.edit("drive_file", file_id, "filepath", new_filepath)
        self.srv.db.edit("drive_file", file_id, "size", new_size)
        if new_name != file_info["filename"]:
            self.srv.db.edit("drive_file", file_id, "filename", new_name)

        # Drop the previous blob if nothing else references it (content-addressed
        # saveFile means the path changed unless the bytes were identical).
        if old_filepath != new_filepath and self.srv._isFilepathOrphaned(old_filepath, exclude_drive_file_id=file_id):
            self._remove_blob(old_filepath)

        self.srv._adjustStorage(drive["server"], new_size - old_size)
        self.notify_changed(drive_id)
        return json.dumps({"file_id": file_id, "filename": new_name, "mode": "overwrite"})

    def _remove_blob(self, filepath):
        disk = self.srv.path + "/static/attachments/" + filepath
        try:
            if os.path.exists(disk):
                os.remove(disk)
        except Exception as e:
            print(f"Error deleting file {disk}: {e}")

    def delete_file(self, file_id):
        uid = self.srv.getUser()

        file_info = self.srv.db.getSomething("drive_file", file_id)
        if not file_info:
            raise HTTPError(self.srv.response, 404, "File not found")

        drive = self._get_drive_access(file_info["drive_channel"], uid)
        if not self._can_manage(drive, file_info["uploader"], uid):
            raise HTTPError(self.srv.response, 403, "Only uploader or server admins can delete files")

        if self.srv._isFilepathOrphaned(file_info["filepath"], exclude_drive_file_id=file_id):
            self._remove_blob(file_info["filepath"])

        self.srv.db.deleteSomething("drive_file", file_id)
        self.srv._adjustStorage(drive["server"], -file_info.get("size", 0))
        self.notify_changed(drive["id"])
        return json.dumps({"status": "ok", "message": "File deleted successfully"})

    def create_folder(self, drive_id, foldername, parent_folder=None):
        uid = self.srv.getUser()
        self._get_drive_write_access(drive_id, uid)
        foldername = self._clean_name(foldername)
        parent_folder = self._resolve_folder(drive_id, parent_folder)

        folder_id = self.srv.db.insertDict("drive_folder", {
            "drive_channel": drive_id,
            "foldername": foldername,
            "parent_folder": parent_folder,
            "creator": uid
        }, getId=True)

        self.notify_changed(drive_id)
        return json.dumps({"folder_id": folder_id, "foldername": foldername})

    def rename_item(self, item_type, item_id, name):
        """Rename a file or folder: same authority as deleting it."""
        uid = self.srv.getUser()
        name = self._clean_name(name)
        if item_type == "file":
            table, column, author = "drive_file", "filename", "uploader"
        elif item_type == "folder":
            table, column, author = "drive_folder", "foldername", "creator"
        else:
            raise HTTPError(self.srv.response, 400, "invalid type")

        item = self.srv.db.getSomething(table, item_id)
        if not item:
            raise HTTPError(self.srv.response, 404, "Not found")
        drive = self._get_drive_access(item["drive_channel"], uid)
        if not self._can_manage(drive, item[author], uid):
            raise HTTPError(self.srv.response, 403, "Only the author or a server admin can rename this")

        self.srv.db.edit(table, item["id"], column, name)
        self.notify_changed(drive["id"])
        return json.dumps({"status": "ok", "name": name})

    def delete_folder(self, folder_id):
        uid = self.srv.getUser()

        folder_info = self.srv.db.getSomething("drive_folder", folder_id)
        if not folder_info:
            raise HTTPError(self.srv.response, 404, "Folder not found")

        drive = self._get_drive_access(folder_info["drive_channel"], uid)
        if not self._can_manage(drive, folder_info["creator"], uid):
            raise HTTPError(self.srv.response, 403, "Only creator or server admins can delete folders")

        total_size = 0
        filepaths = set()

        def collect(fid):
            nonlocal total_size
            for f in (self.srv.db.getAll("drive_file", fid, "parent_folder") or []):
                total_size += f.get("size", 0) or 0
                filepaths.add(f["filepath"])
            for sf in (self.srv.db.getAll("drive_folder", fid, "parent_folder") or []):
                collect(sf["id"])

        collect(folder_id)
        # Rows first (the cascade drops the whole subtree), then the blobs nothing
        # references anymore: blobs are content-addressed, so another file (or a
        # message attachment) may share one.
        self.srv.db.deleteSomething("drive_folder", folder_id)
        for filepath in filepaths:
            if self.srv._isFilepathOrphaned(filepath):
                self._remove_blob(filepath)
        if total_size > 0:
            self.srv._adjustStorage(drive["server"], -total_size)

        self.notify_changed(drive["id"])
        return json.dumps({"status": "ok", "message": "Folder deleted successfully"})

    def _is_inside(self, folder_id, target_folder):
        """True if ``target_folder`` is ``folder_id`` or one of its descendants."""
        current = target_folder
        while current is not None:
            if int(current) == int(folder_id):
                return True
            parent = self.srv.db.getSomething("drive_folder", current)
            current = parent["parent_folder"] if parent else None
        return False

    def move_file(self, file_id, target_folder=None):
        uid = self.srv.getUser()

        file_info = self.srv.db.getSomething("drive_file", file_id)
        if not file_info:
            raise HTTPError(self.srv.response, 404, "File not found")

        self._get_drive_write_access(file_info["drive_channel"], uid)
        target_folder = self._resolve_folder(file_info["drive_channel"], target_folder, status=400)

        self.srv.db.edit("drive_file", file_id, "parent_folder", target_folder)
        self.notify_changed(file_info["drive_channel"])
        return json.dumps({"status": "ok"})

    def move_folder(self, folder_id, target_folder=None):
        uid = self.srv.getUser()

        folder_info = self.srv.db.getSomething("drive_folder", folder_id)
        if not folder_info:
            raise HTTPError(self.srv.response, 404, "Folder not found")

        self._get_drive_write_access(folder_info["drive_channel"], uid)
        target_folder = self._resolve_folder(folder_info["drive_channel"], target_folder, status=400)
        if target_folder is not None and self._is_inside(folder_id, target_folder):
            raise HTTPError(self.srv.response, 400, "Cannot move a folder into itself or one of its descendants")

        self.srv.db.edit("drive_folder", folder_id, "parent_folder", target_folder)
        self.notify_changed(folder_info["drive_channel"])
        return json.dumps({"status": "ok"})

    def move_items(self, items, target_folder=None):
        uid = self.srv.getUser()
        items = json.loads(items) if isinstance(items, str) else items

        if not items or not isinstance(items, list):
            raise HTTPError(self.srv.response, 400, "Invalid items list")

        resolved_target = None
        target_info = None
        if target_folder and target_folder != "null":
            resolved_target = int(target_folder)
            target_info = self.srv.db.getSomething("drive_folder", resolved_target)
            if not target_info:
                raise HTTPError(self.srv.response, 400, "Target folder not found")

        moved_files = 0
        moved_folders = 0
        errors = []
        touched = set()

        for item in items:
            item_type = item.get("type")
            item_id = item.get("id")
            if not item_type or not item_id:
                errors.append(f"Invalid item: {item}")
                continue

            try:
                table = {"file": "drive_file", "folder": "drive_folder"}.get(item_type)
                if not table:
                    errors.append(f"Invalid item: {item}")
                    continue
                info = self.srv.db.getSomething(table, item_id)
                if not info:
                    errors.append(f"{item_type} {item_id} not found")
                    continue
                drive_id = int(info["drive_channel"])
                # Not via HTTPError: vesta's HTTPError sends the response when built
                if not self.srv.checkChannelAccess(uid, drive_id, "drive", "send-messages"):
                    errors.append(f"No access to {item_type} {item_id}")
                    continue
                if resolved_target is not None and int(target_info["drive_channel"]) != drive_id:
                    errors.append(f"Target folder invalid for {item_type} {item_id}")
                    continue
                if item_type == "folder" and resolved_target is not None and self._is_inside(item_id, resolved_target):
                    errors.append(f"Cannot move folder {item_id} into itself or its descendant")
                    continue

                self.srv.db.edit(table, item_id, "parent_folder", resolved_target)
                touched.add(drive_id)
                if item_type == "file":
                    moved_files += 1
                else:
                    moved_folders += 1

            except Exception as e:
                errors.append(f"Error moving {item_type} {item_id}: {str(e)}")

        for drive_id in touched:
            self.notify_changed(drive_id)

        return json.dumps({
            "status": "ok",
            "moved_files": moved_files,
            "moved_folders": moved_folders,
            "errors": errors
        })

    def links(self, refs):
        """Resolve drive links ("drive:12", "drive:12/d:45", "drive:12/f:301") for display:
        {ref: {ok, kind, server, drive, drive_name, id, name, path, ...}}.
        A ref the caller can't see (private drive, deleted item, unknown) is
        {"ok": False} — never its name."""
        uid = self.srv.getUser()
        refs = json.loads(refs) if isinstance(refs, str) else refs
        if not isinstance(refs, list) or len(refs) > MAX_LINKS:
            raise HTTPError(self.srv.response, 400, "invalid refs")

        visible = {}

        def drive_for(drive_id):
            if drive_id not in visible:
                drive = self.srv.db.getSomething("drive_channel", drive_id)
                ok = drive and self.srv.checkChannelAccess(uid, drive_id, "drive", "view")
                visible[drive_id] = drive if ok else None
            return visible[drive_id]

        result = {}
        for ref in refs:
            match = LINK_RE.match(str(ref))
            if not match:
                continue
            drive = drive_for(int(match.group(1)))
            if not drive:
                result[ref] = {"ok": False}
                continue
            info = {"ok": True, "kind": "drive", "server": drive["server"],
                    "drive": drive["id"], "drive_name": drive["name"], "name": drive["name"]}
            kind, item_id = match.group(2), match.group(3)
            if kind:
                table = "drive_folder" if kind == "d" else "drive_file"
                item = self.srv.db.getSomething(table, int(item_id))
                if not item or int(item["drive_channel"]) != int(drive["id"]):
                    result[ref] = {"ok": False}
                    continue
                info["id"] = item["id"]
                if kind == "d":
                    info.update(kind="folder", name=item["foldername"], path=self._path(item["parent_folder"]))
                else:
                    info.update(kind="file", name=item["filename"], size=item["size"],
                                filepath=item["filepath"], folder=item["parent_folder"],
                                path=self._path(item["parent_folder"]))
            result[ref] = info
        return json.dumps(result, default=str)


@job(FINALIZE_JOB, retries=1)
def _finalize_upload(server, payload):
    server.drive.finalize_job(payload)


@every(3600)
def _sweep_uploads(server):
    """Drop uploads idle for UPLOAD_TTL."""
    server.drive.sweep_uploads()
