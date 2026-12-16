"""Storage: quotas (per server and per user) and the user content site where uploads are served from."""
import base64
import hashlib
import json
import mimetypes
import os
import re
import time
from urllib.parse import quote

from vesta import HTTPError

from constants import USER_STORAGE_QUOTA, SERVER_STORAGE_QUOTA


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


class StorageMixin:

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
