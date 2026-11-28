"""Access to uploaded files (saveFile paths, under static/attachments/).

Files are served by the content site ([CONTENT] ORIGIN in server.ini), not by the
app: see server.py, content_url. Public files are linked there directly; a
private file's folder names what it belongs to, and /attachment checks the
viewer's access to that before redirecting to a signed URL.

Endpoints take the live Mycelium instance as ``self``; shared helpers remain on
the class (see server.py).
"""
import json
import re

from vesta import Server, HTTPError, HTTPRedirect

# Folder of a private file -> the channel type whose "view" right reads it.
# conv = a DM/group: membership. The ONLY list of them: everywhere else the rule
# is structural — public files sit at the root (saveFile without category), every
# file in a folder is private: static/attachment-url.mjs sends it through
# /attachment, the content site (misc/nginx_*, tests/e2e/frontServer.mjs) wants a
# signature for it. A folder missing here is refused, not served as public.
PRIVATE_FOLDERS = {"drive": "drive", "note": "note", "text": "textual",
                   "forum": "forum", "vocal": "vocal", "conv": None}
# IGNORECASE: "Drive_5/…" is the same folder on a case-insensitive disk
PRIVATE_ATTACHMENT = re.compile(r"(%s)_(\d+)/" % "|".join(PRIVATE_FOLDERS), re.IGNORECASE)
# Message place type (_resolveMessagePlace) -> folder of its attachments
MESSAGE_FOLDERS = {"textual": "text", "forum": "forum", "vocal": "vocal"}


def message_folder(channel_type, channel, place_id):
    """saveFile category for a message's attachments: who can read the message can
    read them. channel_type/channel as _resolveMessagePlace returns them (None for
    a conversation); a forum post's files go with its forum, a vocal chat's with
    its vocal channel."""
    if channel_type is None:
        return f"conv_{int(place_id)}"
    return f"{MESSAGE_FOLDERS[channel_type]}_{int(channel['id'])}"


def _require_access(self, uid, folder, item_id):
    channel_type = PRIVATE_FOLDERS[folder.lower()]
    if channel_type:
        self.require_channel_access(uid, item_id, channel_type, "view")
    elif not self.db.getFilters("accessconversation", ["conversation", "=", item_id, "and", "account", "=", uid]):
        raise HTTPError(self.response, 403, "forbidden")


def _download_name(self, path):
    """The name a message attachment was uploaded with (attachments JSON of its
    message), else 404: a download's name never comes from the URL, or a link on
    the app's origin could serve any upload as "setup.exe"."""
    with self.db.pool.connection() as conn:
        rows = conn.execute("SELECT attachments FROM message WHERE attachments::jsonb @> %s::jsonb LIMIT 1",
                            (json.dumps([{"filepath": path}]),)).fetchall()
    for row in rows:
        attachments = row["attachments"]
        if isinstance(attachments, str):
            attachments = json.loads(attachments)
        for a in attachments or []:
            if a.get("filepath") == path:
                return str(a.get("filename") or "download")
    raise HTTPError(self.response, 404, "not an attachment")


@Server.expose
def attachment(self, path, download=None):
    """Redirect to an upload on the content site — signed if it is private (after
    checking access to what it belongs to). What the app links its files to, and
    where nginx sends the old /static/attachments/ URLs.
    `download`: a message attachment itself instead, as a download named as it was
    uploaded, from the app's origin — <a download> ignores another origin's files,
    and message attachments are stored without their extension."""
    path = str(path).lstrip("/")
    # Every segment a real name: "./drive_5/x" or "a//b" would dodge the private-folder
    # match below and still open the file on disk.
    segments = path.split("/")
    if not path or any(s in ("", ".", "..") for s in segments) or "\\" in path or "\0" in path:
        raise HTTPError(self.response, 400, "invalid path")

    match = PRIVATE_ATTACHMENT.match(path)
    if not match and len(segments) > 1:
        # In a folder, so private, but not one of PRIVATE_FOLDERS: nobody's access
        # to check. Refused (the content site wouldn't serve it unsigned either).
        raise HTTPError(self.response, 404, "unknown folder")
    if match:
        uid = self.getUser()
        _require_access(self, uid, match.group(1), int(match.group(2)))
    if download:
        if not match:
            self.getUser()   # downloads are for the app's users (public files: the content site)
        return self.send_download(path, _download_name(self, path))

    if not self.content_origin():
        # Uploads are served from /static/attachments/ itself: nothing to redirect to
        # (and redirecting there would loop where nginx sends it back here).
        raise HTTPError(self.response, 404, "no content site configured")
    if match:
        url = self.content_url(path, signed=True)
        # The signed URL stays valid at least CONTENT_TTL: the redirect can be reused
        # for half of it (one app request per file and half hour, not per <img>).
        self.response.headers.append(("Cache-Control", f"private, max-age={self.content_ttl() // 2}"))
    else:
        url = self.content_url(path)
        self.response.headers.append(("Cache-Control", "public, max-age=86400"))
    raise HTTPRedirect(self.response, url)
