"""Notes mail blocks (note_mail) and their sends (mail_campaign / mail_delivery).

A mail block says who it goes to (a list of addresses, or a database of the note: its
address column, an optional "column is value" filter, "skip who already got it") and
what it says (subject and body, templates with {{…}} formulas). The formulas only exist
in the browser, so the sender's browser renders every mail; the server checks that each
one goes where the block says — an address of the list, or the address cell of that row
of that database — before queueing it. mail_worker.py sends the queue.

Rights: reading the block = viewing the notes channel; changing it = edit-notes;
sending = send-mail in that channel (server-wide, or a channel overwrite), not timed out.
Every mail gets an unsubscribe link (and RFC 8058 headers, mail_worker.py); addresses
that used it are skipped.
"""
import html
import json
import os
import re

from vesta import Server, HTTPError

import mailer
import mail_worker
from constants import PATH
from params import int_param
from routes.mail import _start, _text
from routes.workspaces import require_note_edit

MAX_RECIPIENTS = 2000
MAX_SUBJECT = 300
MAX_BODY = 20000
MAX_FILTER_VALUE = 200
SENT_COLUMN = "Mail envoyé le"
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
FINAL = ("sent", "failed", "skipped", "unknown", "cancelled")


def _mail_row(self, channel, block_uuid):
    if not isinstance(block_uuid, str) or not _UUID_RE.match(block_uuid):
        raise HTTPError(self.response, 400, "invalid")
    row = self.db.getSomething("note_mail", block_uuid, "block_uuid")
    if not row or int(row["channel"]) != int(channel):
        raise HTTPError(self.response, 404, "not found")
    return row


def _recipients(row):
    value = row["recipients"]
    return json.loads(value) if isinstance(value, str) else (value or {"mode": "list", "list": []})


def _clean_recipients(self, value):
    """The recipients spec as stored, or 400."""
    if not isinstance(value, dict):
        raise HTTPError(self.response, 400, "invalid")
    if value.get("mode") == "list":
        items = value.get("list")
        if not isinstance(items, list) or len(items) > MAX_RECIPIENTS or not all(isinstance(a, str) and 0 < len(a) <= 254 for a in items):
            raise HTTPError(self.response, 400, "invalid")
        return {"mode": "list", "list": [a.strip() for a in items if a.strip()]}
    if value.get("mode") == "database":
        database = value.get("database")
        column = value.get("column")
        filt = value.get("filter")
        if not isinstance(database, str) or not _UUID_RE.match(database):
            raise HTTPError(self.response, 400, "invalid")
        if column is not None and (isinstance(column, bool) or not isinstance(column, int)):
            raise HTTPError(self.response, 400, "invalid")
        if filt is not None:
            if (not isinstance(filt, dict) or isinstance(filt.get("column"), bool) or not isinstance(filt.get("column"), int)
                    or not isinstance(filt.get("value"), str) or len(filt["value"]) > MAX_FILTER_VALUE):
                raise HTTPError(self.response, 400, "invalid")
            filt = {"column": filt["column"], "value": filt["value"]}
        return {"mode": "database", "database": database, "column": column, "filter": filt,
                "skip_sent": value.get("skip_sent") is True}
    raise HTTPError(self.response, 400, "invalid")


def _can(self, uid, channel, right):
    return self.checkChannelAccess(uid, channel, "note", right)


def _campaign_summary(self, campaign, failures=20):
    with self.db.pool.connection() as conn:
        counts = {r["status"]: r["n"] for r in conn.execute(
            "SELECT status, count(*) AS n FROM mail_delivery WHERE campaign_id = %s GROUP BY status",
            (campaign["id"],)).fetchall()}
        problems = conn.execute(
            "SELECT address, status, error, next_at FROM mail_delivery WHERE campaign_id = %s "
            "AND status IN ('failed', 'retry', 'unknown') ORDER BY id LIMIT %s",
            (campaign["id"], failures)).fetchall()
    return {"id": campaign["id"], "status": campaign["status"], "error": campaign["error"],
            "total": campaign["total"], "subject": campaign["subject"], "counts": counts,
            "problems": [dict(p) for p in problems],
            "created_at": campaign["created_at"], "finished_at": campaign["finished_at"]}


@Server.expose
def get_note_mail(self, channel, block_uuid):
    """The block, the server's verified addresses, what the user may do, its last sends."""
    uid = self.getUser()
    chan = self.require_channel_access(uid, int_param(self, channel), "note", "view")
    row = _mail_row(self, chan["id"], block_uuid)
    identities = [i for i in self.db.getFilters("mail_identity", ["server", "=", chan["server"]]) or []
                  if i["verified_at"] is not None]
    identities.sort(key=lambda i: i["id"])
    campaigns = self.db.getFilters("mail_campaign", ["mail_id", "=", row["id"], "order by id desc limit 5"]) or []
    timed_out = bool(self.activeServerTimeout(uid, chan["server"]))
    return json.dumps({
        "mail": {"identity": row["identity"], "recipients": _recipients(row), "subject": row["subject"],
                 "body": row["body"], "version": row["version"]},
        "identities": [{k: i[k] for k in ("id", "address", "display_name")} for i in identities],
        "can_edit": _can(self, uid, chan["id"], "edit-notes") and not timed_out,
        "can_send": _can(self, uid, chan["id"], "send-mail") and not timed_out,
        "can_manage": self.checkAccessRights(uid, chan["server"], "manage-mail"),
        "campaigns": [_campaign_summary(self, c) for c in campaigns],
    }, default=str)


@Server.expose
def save_note_mail(self, channel, block_uuid, identity=None, recipients=None, subject=None, body=None):
    """Change some fields of the block (the others stay). Answers its new version."""
    uid = self.getUser()
    chan = require_note_edit(self, uid, channel)
    row = _mail_row(self, chan["id"], block_uuid)
    changes = {}
    if identity is not None:
        if identity == 0:
            changes["identity"] = None
        else:
            found = self.db.getSomething("mail_identity", int_param(self, identity))
            if not found or found["server"] != chan["server"]:
                raise HTTPError(self.response, 400, "invalid")
            changes["identity"] = found["id"]
    if recipients is not None:
        changes["recipients"] = json.dumps(_clean_recipients(self, recipients))
    if subject is not None:
        changes["subject"] = _text(self, subject, MAX_SUBJECT)
    if body is not None:
        if not isinstance(body, str) or len(body) > MAX_BODY:
            raise HTTPError(self.response, 400, "invalid")
        changes["body"] = body
    with self.db.pool.connection() as conn:
        sets = ", ".join(f"{key} = %s" for key in changes)
        version = conn.execute(
            f"UPDATE note_mail SET {sets + ', ' if sets else ''}version = version + 1, updated_at = now() "
            "WHERE id = %s RETURNING version", (*changes.values(), row["id"])).fetchone()["version"]
    return json.dumps({"version": version})


def _footers(self, server_id):
    """address -> (unsubscribe url, the footer added under every mail)."""
    server = self.db.getSomething("server", server_id)
    name = server["name"] if server else "Mycelium"

    def footer(address):
        url = mail_worker.unsubscribe_url(self.config, server_id, address)
        return url, f"\n\n-- \nPour ne plus recevoir les mails de {name} : {url}\n"
    return footer


def _clean_mails(self, mails):
    if not isinstance(mails, list) or not mails:
        raise HTTPError(self.response, 400, "invalid")
    clean = []
    for mail in mails:
        if not isinstance(mail, dict):
            raise HTTPError(self.response, 400, "invalid")
        to = _text(self, mail.get("to"), 254)
        subject = _text(self, mail.get("subject"), MAX_SUBJECT * 4)
        body = mail.get("body")
        row_id = mail.get("row_id")
        if not isinstance(body, str) or len(body) > MAX_BODY * 4 or any(ord(c) < 32 for c in subject):
            raise HTTPError(self.response, 400, "invalid")
        if row_id is not None and (isinstance(row_id, bool) or not isinstance(row_id, int)):
            raise HTTPError(self.response, 400, "invalid")
        clean.append({"to": to, "subject": subject, "body": body, "row_id": row_id})
    return clean


def _database_of(self, channel, spec):
    """The recipients' database (same channel) and its address column, or 400."""
    db_info = self.db.getSomething("note_database", spec["database"], "block_uuid")
    if not db_info or int(db_info["channel"]) != int(channel) or db_info.get("source") == "computed":
        raise HTTPError(self.response, 400, "recipients")
    column = self.db.getSomething("note_database_column", spec["column"]) if spec.get("column") else None
    if not column or column["database_id"] != db_info["id"] or column["type"] in ("formula", "relation"):
        raise HTTPError(self.response, 400, "recipients")
    return db_info, column


def _check_targets(self, channel, spec, mails):
    """Each mail goes where the block says: an address of its list, or the address cell of
    that row of its database. Returns (mails deduplicated by address, database or None)."""
    seen, kept = set(), []
    if spec["mode"] == "list":
        allowed = {a.strip().lower() for a in spec["list"] if mailer.valid_address(a.strip())}
        for mail in mails:
            if mail["to"].lower() not in allowed:
                raise HTTPError(self.response, 400, "recipients")
            mail["row_id"] = None
        db_info = None
    else:
        db_info, column = _database_of(self, channel, spec)
        with self.db.pool.connection() as conn:
            cells = {r["id"]: (r["value"] or "") for r in conn.execute(
                "SELECT r.id, c.value FROM note_database_row r LEFT JOIN note_database_cell c "
                "ON c.row_id = r.id AND c.column_id = %s WHERE r.database_id = %s",
                (column["id"], db_info["id"])).fetchall()}
        for mail in mails:
            if mail["row_id"] not in cells or cells[mail["row_id"]].strip().lower() != mail["to"].lower():
                raise HTTPError(self.response, 400, "recipients")
    for mail in mails:
        if not mailer.valid_address(mail["to"]):
            raise HTTPError(self.response, 400, "recipients")
        if mail["to"].lower() in seen:
            continue
        seen.add(mail["to"].lower())
        kept.append(mail)
    return kept, db_info


def _sent_column(self, conn, db_info):
    """The "Mail envoyé le" date column of a database, made on its first send."""
    found = conn.execute("SELECT id FROM note_database_column WHERE database_id = %s AND name = %s",
                         (db_info["id"], SENT_COLUMN)).fetchone()
    if found:
        return found["id"]
    position = conn.execute("SELECT coalesce(max(position), 0) + 1 AS p FROM note_database_column WHERE database_id = %s",
                            (db_info["id"],)).fetchone()["p"]
    return conn.execute("INSERT INTO note_database_column (database_id, name, type, position) VALUES (%s, %s, 'date', %s) "
                        "RETURNING id", (db_info["id"], SENT_COLUMN, position)).fetchone()["id"]


@Server.expose
def send_note_mail(self, channel, block_uuid, version, mails, test=False):
    """Queue the mails the browser rendered (mails: [{to, row_id, subject, body}]), as the
    block's `version` says them. test: the first one, to the sender's own address, now."""
    uid = self.getUser()
    chan = self.require_channel_access(uid, int_param(self, channel), "note", "send-mail")
    self.enforceNotTimedOut(uid, chan["server"])
    row = _mail_row(self, chan["id"], block_uuid)
    if int_param(self, version) != row["version"]:
        raise HTTPError(self.response, 400, "changed")
    identity = self.db.getSomething("mail_identity", row["identity"]) if row["identity"] else None
    if not identity or identity["server"] != chan["server"] or identity["verified_at"] is None:
        raise HTTPError(self.response, 400, "identity")
    mails = _clean_mails(self, mails)

    if test is True:
        account = self.uniauth.getUser(uid)
        own = (account or {}).get("email", "")
        if not mailer.valid_address(own):
            raise HTTPError(self.response, 400, "invalid")
        first = mails[0]
        url, footer = _footers(self, chan["server"])(own)
        message_fields = (identity["address"], identity["display_name"], own, "[Test] " + first["subject"], first["body"] + footer)
        login = {k: identity[k] for k in ("smtp_host", "smtp_port", "smtp_user", "smtp_secret")}

        def work():
            try:
                password = mailer.unseal(login["smtp_secret"])
            except ValueError:
                raise mailer.MailError("auth")
            session = mailer.connect(login["smtp_host"], login["smtp_port"], login["smtp_user"], password)
            try:
                mailer.send(session, mailer.build_message(*message_fields, headers=mail_worker.unsubscribe_headers(url)))
            finally:
                mailer.close(session)
            return own

        return _start(self, uid, work, lambda to: json.dumps({"test": to}))

    if len(mails) > MAX_RECIPIENTS:
        raise HTTPError(self.response, 400, "invalid")
    spec = _recipients(row)
    mails, db_info = _check_targets(self, chan["id"], spec, mails)
    footer = _footers(self, chan["server"])
    with self.db.pool.connection() as conn:
        stopped = {r["address"].lower() for r in conn.execute(
            "SELECT address FROM mail_unsubscribe WHERE server = %s", (chan["server"],)).fetchall()}
        with conn.transaction():
            # the block's row lock: two sends of the same block queue one after the other
            locked = conn.execute("SELECT version FROM note_mail WHERE id = %s FOR UPDATE", (row["id"],)).fetchone()
            if not locked or locked["version"] != row["version"]:
                raise HTTPError(self.response, 400, "changed")
            if conn.execute("SELECT 1 FROM mail_campaign WHERE mail_id = %s AND status IN ('running', 'paused')",
                            (row["id"],)).fetchone():
                raise HTTPError(self.response, 400, "running")
            sent_column = _sent_column(self, conn, db_info) if db_info and spec.get("skip_sent") else None
            campaign = conn.execute(
                "INSERT INTO mail_campaign (mail_id, server, identity, sender, subject, total, sent_column) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING *",
                (row["id"], chan["server"], identity["id"], uid, row["subject"], len(mails), sent_column)).fetchone()
            with conn.cursor() as cur:
                cur.executemany(
                    "INSERT INTO mail_delivery (campaign_id, address, row_id, subject, body, status) VALUES (%s, %s, %s, %s, %s, %s)",
                    [(campaign["id"], m["to"], m["row_id"], m["subject"], m["body"] + footer(m["to"])[1],
                      "skipped" if m["to"].lower() in stopped else "queued") for m in mails])
    mail_worker.wake(self)
    return json.dumps(_campaign_summary(self, campaign), default=str)


def _campaign_of(self, uid, campaign_id, right):
    campaign = self.db.getSomething("mail_campaign", int_param(self, campaign_id))
    mail = self.db.getSomething("note_mail", campaign["mail_id"]) if campaign else None
    if not mail:
        raise HTTPError(self.response, 404, "not found")
    self.require_channel_access(uid, mail["channel"], "note", right)
    return campaign


@Server.expose
def get_mail_campaign(self, campaign_id):
    uid = self.getUser()
    campaign = _campaign_of(self, uid, campaign_id, "view")
    return json.dumps(_campaign_summary(self, campaign, failures=200), default=str)


@Server.expose
def set_mail_campaign(self, campaign_id, action):
    """pause / resume / cancel a send (cancel: what isn't sent yet never will be)."""
    uid = self.getUser()
    campaign = _campaign_of(self, uid, campaign_id, "send-mail")
    moves = {"pause": (("running",), "paused"), "resume": (("paused",), "running"), "cancel": (("running", "paused"), "cancelled")}
    if action not in moves:
        raise HTTPError(self.response, 400, "invalid")
    before, after = moves[action]
    with self.db.pool.connection() as conn, conn.transaction():
        changed = conn.execute(
            "UPDATE mail_campaign SET status = %s, error = NULL, finished_at = CASE WHEN %s = 'cancelled' THEN now() END "
            "WHERE id = %s AND status = ANY(%s) RETURNING id", (after, after, campaign["id"], list(before))).fetchone()
        if changed and after == "cancelled":
            conn.execute("UPDATE mail_delivery SET status = 'cancelled' WHERE campaign_id = %s AND status IN ('queued', 'retry')",
                         (campaign["id"],))
    if not changed:
        raise HTTPError(self.response, 400, "invalid")
    if after == "running":
        mail_worker.wake(self)
    return json.dumps(_campaign_summary(self, self.db.getSomething("mail_campaign", campaign["id"])), default=str)


def _unsubscribe_page(title, text, action=None):
    with open(os.path.join(PATH, "mailing", "unsubscribe.html"), encoding="utf-8") as f:
        page = f.read()
    form = (f'<form method="post" action="{html.escape(action)}"><button type="submit">Ne plus recevoir ces mails</button></form>'
            if action else "")
    return page.replace("{{title}}", html.escape(title)).replace("{{text}}", html.escape(text)).replace("{{form}}", form)


@Server.expose
def mail_unsubscribe(self, t="", **ignored):
    """Public: the link at the bottom of every mail. GET asks (a link scanner opening it
    must not unsubscribe anyone); POST — the page's button, or a mail client's one-click
    (RFC 8058, List-Unsubscribe-Post) — records it."""
    found = mailer.read_unsubscribe_token(t)
    if not found:
        return _unsubscribe_page("Lien invalide", "Ce lien de désinscription n'est pas valable.")
    server_id, address = found
    server = self.db.getSomething("server", server_id)
    name = server["name"] if server else "ce serveur"
    if self.request is None or self.request.method != "POST":
        return _unsubscribe_page(f"Mails de {name}", f"Ne plus envoyer à {address} les mails de {name} ?",
                                 action=f"mail_unsubscribe?t={t}")
    if server:
        with self.db.pool.connection() as conn:
            conn.execute("INSERT INTO mail_unsubscribe (server, address) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                         (server_id, address.lower()))
    return _unsubscribe_page("C'est fait", f"{address} ne recevra plus les mails de {name}.")
