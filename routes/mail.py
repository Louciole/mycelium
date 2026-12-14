"""Sending addresses of a server (mail_identity), for the notes mail blocks.

Managed with "manage-mail" (server settings → Adresses d'envoi). Adding an address
logs into its mailbox, then sends a 6-digit code from that mailbox to itself: the
address can send once the code is typed back (verified_at). Changing the password
keeps the verification; changing the SMTP server or login sends a new code and the
address can't send until it is typed back.

What the code proves: mail for that address reaches someone who typed it back, sent
through the SMTP server the manager chose. A manager running their own relay could
read it in passing — managers are trusted with the server's identity anyway (they
could send as that address from that relay without Mycelium); the code stops typos
and addresses nobody on the server can read.

Logging in and DNS lookups block for seconds: they run off the loop (_start, touching no
database), the result is applied (DB writes) back on the loop, and the client polls
get_mail_job. Endpoints that need the network answer {"job": id}.

Rows never leave the server with their secret or code columns (_public).
Errors the UI explains are 400s whose body ends with a code: invalid, exists, max,
blocked, connect, tls, auth, send, code, expired, tries, wait, limit, busy.
"""
import datetime
import hashlib
import json
import asyncio
import os
import secrets
import time

from psycopg.types.json import Jsonb

from vesta import Server, HTTPError

import mailer

MAX_IDENTITIES = 10
CODE_TTL = datetime.timedelta(hours=1)
CODE_TRIES = 5                    # wrong codes before a new one is needed
RESEND_AFTER = 60                 # seconds between two codes to one address
CODES_PER_DAY = 5                 # codes per address and day: with CODE_TRIES, 25 guesses a day
PUBLIC_FIELDS = ("id", "server", "address", "display_name", "smtp_host", "smtp_port", "smtp_user", "verified_at", "created_at")


def _int(self, value):
    if isinstance(value, bool):
        raise HTTPError(self.response, 400, "invalid")
    try:
        return int(value)
    except (TypeError, ValueError):
        raise HTTPError(self.response, 400, "invalid")


def _text(self, value, limit, default=""):
    """A JSON string field (not a number, list or object), stripped and bounded."""
    if value is None:
        return default
    if not isinstance(value, str) or len(value) > limit:
        raise HTTPError(self.response, 400, "invalid")
    return value.strip()


def _public(row):
    return {k: row[k] for k in PUBLIC_FIELDS} | {"verified": row["verified_at"] is not None}


def _identity(self, uid, identity_id):
    row = self.db.getSomething("mail_identity", _int(self, identity_id))
    if not row:
        raise HTTPError(self.response, 404, "not found")
    self.require_server_perm(uid, row["server"], "manage-mail")
    return row


def _row_json(self, row_id):
    return json.dumps(_public(self.db.getSomething("mail_identity", row_id)), default=str)


# ---------------------------------------------------------------------------
# Background jobs: network work off the HTTP loop
# ---------------------------------------------------------------------------

MAX_JOBS = 32
MAX_JOBS_PER_USER = 3
JOB_KIND = "mail.network"


def _start(self, uid, work, apply):
    """Run work() (network only, no DB) off the loop, then apply(result) (DB writes) on it, in a
    task of this process. Its state is a vesta_job row (status running → done / failed, never
    claimed by the worker): the client polls get_mail_job, which any process can answer."""
    _fail_orphans(self)
    counts = self.db._do(lambda c: c.execute(
        "SELECT count(*) AS total, count(*) FILTER (WHERE account = %s) AS mine FROM vesta_job "
        "WHERE kind = %s AND status = 'running'", (uid, JOB_KIND)).fetchone())
    if counts["total"] >= MAX_JOBS or counts["mine"] >= MAX_JOBS_PER_USER:
        raise HTTPError(self.response, 400, "busy")
    jid = self.db._do(lambda c: c.execute(
        "INSERT INTO vesta_job (kind, account, status, locked_by, locked_at) VALUES (%s, %s, 'running', %s, now()) "
        "RETURNING id", (JOB_KIND, uid, _owner(self))).fetchone()["id"])

    def finish(status, result=None, error=None):
        self.db._do(lambda c: c.execute(
            "UPDATE vesta_job SET status = %s, result = %s, last_error = %s, updated_at = now() WHERE id = %s",
            (status, Jsonb(result) if result is not None else None, error, jid)))

    async def run():
        try:
            result = await asyncio.to_thread(work)   # SMTP login, DNS: seconds, GIL released
        except mailer.MailError as e:
            return finish("failed", error=e.code)
        except Exception as e:  # never leave it running: the client would poll until the sweep
            print(f"mail job failed: {e!r}")
            return finish("failed", error="connect")
        try:
            finish("done", result=apply(result))
        except HTTPError:
            finish("failed", error=str(self.response.content))
        except Exception as e:
            print(f"mail job apply failed: {e!r}")
            finish("failed", error="connect")

    task = asyncio.get_running_loop().create_task(run())
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)
    return json.dumps({"job": str(jid)})


_TASKS = set()   # the loop keeps only weak references to tasks


def _owner(self):
    """locked_by of this process's mail jobs: its vesta_instance id and pid (a restarted instance
    gets the same id, not the same pid)."""
    return f"{self.instance}:{os.getpid()}"


def _fail_orphans(self):
    """Running mail jobs whose process is gone (a deploy, a crash: the task died with it) end
    now, as a connection failure, instead of polling "pending" until the jobs' sweep."""
    self.db._do(lambda c: c.execute(
        "UPDATE vesta_job j SET status = 'failed', last_error = 'connect', updated_at = now() "
        "WHERE kind = %s AND status = 'running' AND NOT EXISTS (SELECT 1 FROM vesta_instance i "
        "WHERE i.id || ':' || i.pid = j.locked_by)", (JOB_KIND,)))


@Server.expose
def get_mail_job(self, job):
    """{"pending": true} until the job ends, then its result (or its 400 error code)."""
    uid = self.getUser()
    try:
        jid = int(job)
    except (TypeError, ValueError):
        raise HTTPError(self.response, 404, "not found")
    row = self.db._do(lambda c: c.execute(
        "SELECT status, result, last_error FROM vesta_job WHERE id = %s AND kind = %s AND account = %s",
        (jid, JOB_KIND, uid)).fetchone())
    if row is None:
        raise HTTPError(self.response, 404, "not found")
    if row["status"] == "running":
        _fail_orphans(self)
        row = self.db._do(lambda c: c.execute(
            "SELECT status, result, last_error FROM vesta_job WHERE id = %s", (jid,)).fetchone())
    if row["status"] in ("running", "queued"):
        return json.dumps({"pending": True})
    self.db._do(lambda c: c.execute("DELETE FROM vesta_job WHERE id = %s", (jid,)))
    if row["status"] != "done":
        raise HTTPError(self.response, 400, row["last_error"] or "connect")
    return row["result"]


# ---------------------------------------------------------------------------
# Verification codes
# ---------------------------------------------------------------------------

class _MemoryCodes:
    """The codes sent, (server, address) -> times, in this process (the unit tests)."""
    def __init__(self):
        self.sent = {}

    def ages(self, server_id, address):
        now = time.monotonic()
        key = (server_id, address.lower())
        self.sent[key] = [t for t in self.sent.get(key, []) if now - t < 86400]
        return [now - t for t in self.sent[key]]

    def add(self, server_id, address):
        self.sent.setdefault((server_id, address.lower()), []).append(time.monotonic())


class _DBCodes:
    """The codes sent, in mail_code_sent: every process counts them (a request may land on any).
    Keyed by server and address, not by row: a delete then re-add is not a new allowance."""
    def __init__(self, db):
        self.db = db

    def ages(self, server_id, address):
        rows = self.db._do(lambda c: c.execute(
            "SELECT extract(epoch FROM now() - sent_at) AS age FROM mail_code_sent WHERE server_id = %s "
            "AND address = %s AND sent_at > now() - interval '1 day' ORDER BY sent_at", (server_id, address.lower())).fetchall())
        return [float(r["age"]) for r in rows]

    def add(self, server_id, address):
        def run(c):
            c.execute("DELETE FROM mail_code_sent WHERE sent_at < now() - interval '1 day'")
            c.execute("INSERT INTO mail_code_sent (server_id, address) VALUES (%s, %s)", (server_id, address.lower()))
        self.db._do(run)


_CODES_SENT = _MemoryCodes()


def _code_wait(server_id, address, spacing=True, codes=None):
    """None if a code may be sent now, else the error code. spacing=False skips the
    minute between two codes (a manager who just logged in elsewhere): the daily cap,
    which bounds the guesses, always applies."""
    sent = (codes or _CODES_SENT).ages(server_id, address)   # oldest first
    if spacing and sent and sent[-1] < RESEND_AFTER:
        return "wait"
    if len(sent) >= CODES_PER_DAY:
        return "limit"
    return None


def _check_code_wait(self, server_id, address, spacing=True):
    error = _code_wait(server_id, address, spacing, _DBCodes(self.db))
    if error:
        raise HTTPError(self.response, 400, error)


def _code_hash(server_id, address, code):
    return hashlib.sha256(f"{server_id}:{address.lower()}:{code}".encode()).hexdigest()


def _mail_code(fields, password):
    """Thread side: log in and send a fresh code from the mailbox to itself; returns the
    code. Raises MailError only."""
    code = f"{secrets.randbelow(10**6):06d}"
    session = mailer.connect(fields["smtp_host"], fields["smtp_port"], fields["smtp_user"], password)
    try:
        mailer.send(session, mailer.build_message(
            fields["address"], fields["display_name"], fields["address"],
            f"Mycelium : code de vérification {code}",
            f"Code de vérification de cette adresse d'envoi : {code}\n\n"
            f"Il est valable une heure. Si tu n'as pas ajouté cette adresse dans Mycelium, ignore ce message."))
    finally:
        mailer.close(session)
    return code


def _code_fields(server_id, address, code, codes=None):
    """Columns of a code just sent (and counted against the daily allowance)."""
    (codes or _CODES_SENT).add(server_id, address)
    return {"code_hash": _code_hash(server_id, address, code),
            "code_expires": datetime.datetime.now() + CODE_TTL, "code_tries": 0}


def _login_only(fields, password):
    mailer.close(mailer.connect(fields["smtp_host"], fields["smtp_port"], fields["smtp_user"], password))


def _endpoint(self, smtp_host, smtp_port):
    """(host, port) typed by the user, checked before any thread starts."""
    host = _text(self, smtp_host, 253).lower()
    port = _int(self, 587 if smtp_port is None else smtp_port)
    if not mailer.captured_host(host):
        try:
            mailer.check_endpoint(host, port)
        except mailer.MailError as e:
            raise HTTPError(self.response, 400, e.code)
    return host, port


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@Server.expose
def get_mail_identities(self, server_id, channel_id=None):
    """The server's addresses. With channel_id (a notes channel where the user holds
    send-mail): only the verified ones, for the mail block. Without: manage-mail."""
    uid = self.getUser()
    server_id = _int(self, server_id)
    if channel_id is not None:
        chan = self.require_channel_access(uid, _int(self, channel_id), "note", "send-mail")
        if chan["server"] != server_id:
            raise HTTPError(self.response, 403, "forbidden")
    else:
        self.require_server_perm(uid, server_id, "manage-mail")
    rows = self.db.getFilters("mail_identity", ["server", "=", server_id]) or []
    rows.sort(key=lambda r: r["id"])
    if channel_id is not None:
        rows = [r for r in rows if r["verified_at"] is not None]
    return json.dumps([_public(r) for r in rows], default=str)


@Server.expose
def detect_mail_server(self, server_id, address):
    """Job: the SMTP server the add form proposes for an address (may query DNS)."""
    uid = self.getUser()
    self.require_server_perm(uid, _int(self, server_id), "manage-mail")
    address = _text(self, address, 254)
    if not mailer.valid_address(address):
        raise HTTPError(self.response, 400, "invalid")
    return _start(self, uid, lambda: mailer.guess_server(address), json.dumps)


@Server.expose
def add_mail_identity(self, server_id, address, password, display_name="", smtp_host=None, smtp_port=None, smtp_user=None):
    """Job: log into the mailbox and send it its verification code. Retrying an address
    that isn't verified yet replaces its settings (once the login worked)."""
    uid = self.getUser()
    server_id = _int(self, server_id)
    self.require_server_perm(uid, server_id, "manage-mail")
    address = _text(self, address, 254)
    display_name = _text(self, display_name, 100)
    if not isinstance(password, str) or not password or len(password) > 500:
        raise HTTPError(self.response, 400, "invalid")
    user = _text(self, smtp_user, 254) or address
    if not mailer.valid_address(address) or not mailer.valid_display_name(display_name):
        raise HTTPError(self.response, 400, "invalid")

    def existing_row():
        rows = self.db.getFilters("mail_identity", ["server", "=", server_id]) or []
        existing = next((r for r in rows if r["address"].lower() == address.lower()), None)
        if existing and existing["verified_at"] is not None:
            raise HTTPError(self.response, 400, "exists")
        if not existing and len(rows) >= MAX_IDENTITIES:
            raise HTTPError(self.response, 400, "max")
        return existing

    existing_row()
    _check_code_wait(self, server_id, address)
    if smtp_host:
        host, port = _endpoint(self, smtp_host, smtp_port)
        guessed = None
    else:
        host = port = None
        guessed = True
    fields = {"address": address, "display_name": display_name, "smtp_host": host, "smtp_port": port, "smtp_user": user}

    def work():
        if guessed:
            guess = mailer.guess_server(address)
            fields["smtp_host"], fields["smtp_port"] = guess["host"], guess["port"]
        return _mail_code(fields, password)

    def apply(code):
        # Back on the HTTP loop: the table may have changed while the code was being sent
        existing = existing_row()
        row = fields | {"smtp_secret": mailer.seal(password)} | _code_fields(server_id, address, code, _DBCodes(self.db))
        if existing:
            for key, value in row.items():
                self.db.edit("mail_identity", existing["id"], key, value)
            return _row_json(self, existing["id"])
        return _row_json(self, self.db.insertDict("mail_identity", row | {"server": server_id, "created_by": uid}, getId=True))

    return _start(self, uid, work, apply)


@Server.expose
def verify_mail_identity(self, identity_id, code):
    uid = self.getUser()
    row = _identity(self, uid, identity_id)
    if row["verified_at"] is not None:
        return json.dumps(_public(row), default=str)
    if not row["code_hash"] or not row["code_expires"] or row["code_expires"] < datetime.datetime.now():
        raise HTTPError(self.response, 400, "expired")
    if row["code_tries"] >= CODE_TRIES:
        raise HTTPError(self.response, 400, "tries")
    # Counted before comparing; requests run one at a time on the HTTP loop
    self.db.edit("mail_identity", row["id"], "code_tries", row["code_tries"] + 1)
    code = "".join(ch for ch in str(code if isinstance(code, (str, int)) else "") if ch.isdigit())
    if not secrets.compare_digest(_code_hash(row["server"], row["address"], code), row["code_hash"]):
        raise HTTPError(self.response, 400, "code")
    self.db.edit("mail_identity", row["id"], "verified_at", datetime.datetime.now())
    self.db.edit("mail_identity", row["id"], "code_hash", None)
    self.db.edit("mail_identity", row["id"], "code_expires", None)
    return _row_json(self, row["id"])


@Server.expose
def resend_mail_identity_code(self, identity_id):
    """Job: a new code for an address that isn't verified yet."""
    uid = self.getUser()
    row = _identity(self, uid, identity_id)
    if row["verified_at"] is not None:
        raise HTTPError(self.response, 400, "invalid")
    _check_code_wait(self, row["server"], row["address"])
    fields = {k: row[k] for k in ("address", "display_name", "smtp_host", "smtp_port", "smtp_user")}
    sealed = row["smtp_secret"]

    def work():
        try:
            password = mailer.unseal(sealed)
        except ValueError:
            raise mailer.MailError("auth", "stored password unreadable (key changed?)")
        return _mail_code(fields, password)

    def apply(code):
        current = self.db.getSomething("mail_identity", row["id"])
        if not current or current["verified_at"] is not None:
            raise HTTPError(self.response, 400, "invalid")
        for key, value in _code_fields(row["server"], row["address"], code, _DBCodes(self.db)).items():
            self.db.edit("mail_identity", row["id"], key, value)
        return _row_json(self, row["id"])

    return _start(self, uid, work, apply)


@Server.expose
def edit_mail_identity(self, identity_id, display_name=None, password=None, smtp_host=None, smtp_port=None, smtp_user=None):
    """Rename (immediate), or change how to log in (a job that logs in first). A new
    SMTP server or login also sends a code: the address is unverified until typed back.
    The address itself can't change — add another one.
    A new server or login needs the password again: the stored one only ever goes to the
    server it was typed for (else a manager could point the address at a server of their
    own and receive the mailbox password, that nobody can read back)."""
    uid = self.getUser()
    row = _identity(self, uid, identity_id)
    changes = {}
    if display_name is not None:
        display_name = _text(self, display_name, 100)
        if not mailer.valid_display_name(display_name):
            raise HTTPError(self.response, 400, "invalid")
        changes["display_name"] = display_name
    if password is None and smtp_host is None and smtp_port is None and smtp_user is None:
        for key, value in changes.items():
            self.db.edit("mail_identity", row["id"], key, value)
        return _row_json(self, row["id"])

    host, port = _endpoint(self, row["smtp_host"] if smtp_host is None else smtp_host,
                           row["smtp_port"] if smtp_port is None else smtp_port)
    user = _text(self, smtp_user, 254, row["smtp_user"]) or row["address"]
    if password is not None and (not isinstance(password, str) or not password or len(password) > 500):
        raise HTTPError(self.response, 400, "invalid")
    reverify = (host, port, user) != (row["smtp_host"], row["smtp_port"], row["smtp_user"])
    if reverify and password is None:
        raise HTTPError(self.response, 400, "password")
    if reverify:
        _check_code_wait(self, row["server"], row["address"], spacing=False)
    fields = {"address": row["address"], "display_name": changes.get("display_name", row["display_name"]),
              "smtp_host": host, "smtp_port": port, "smtp_user": user}
    sealed = row["smtp_secret"]
    secret = {}

    def work():
        if password is not None:
            secret["value"] = password
        else:
            try:
                secret["value"] = mailer.unseal(sealed)
            except ValueError:
                raise mailer.MailError("auth", "stored password unreadable (key changed?)")
        if reverify:
            return _mail_code(fields, secret["value"])
        _login_only(fields, secret["value"])
        return None

    def apply(code):
        if not self.db.getSomething("mail_identity", row["id"]):
            raise HTTPError(self.response, 404, "not found")
        update = fields | {"smtp_secret": mailer.seal(secret["value"])}
        if reverify:
            update |= {"verified_at": None} | _code_fields(row["server"], row["address"], code, _DBCodes(self.db))
        for key, value in update.items():
            self.db.edit("mail_identity", row["id"], key, value)
        return _row_json(self, row["id"])

    return _start(self, uid, work, apply)


@Server.expose
def delete_mail_identity(self, identity_id):
    uid = self.getUser()
    row = _identity(self, uid, identity_id)
    self.db.deleteSomething("mail_identity", row["id"])
    return json.dumps({"status": "ok"})


@Server.expose
def get_debug_mails(self, address):
    """DEBUG only: what a mailbox received from a .test host (e2e tests read the codes and
    the mail blocks' mails here): one of the user's own server addresses (manage-mail), a
    recipient of one of their sends, or their own address (a mail block's test)."""
    if not self.config.getboolean("server", "DEBUG"):
        raise HTTPError(self.response, 404)
    uid = self.getUser()
    address = _text(self, address, 254).lower()
    rows = [r for r in self.db.getFilters("mail_identity", ["address", "=", address]) or []]
    with self.db.pool.connection() as conn:
        sent_to = conn.execute(
            "SELECT 1 FROM mail_delivery d JOIN mail_campaign c ON c.id = d.campaign_id "
            "WHERE lower(d.address) = %s AND c.sender = %s LIMIT 1", (address, uid)).fetchone()
    own = (self.uniauth.getUser(uid) or {}).get("email", "").lower() == address
    if not (own or sent_to or any(self.checkAccessRights(uid, r["server"], "manage-mail") for r in rows)):
        raise HTTPError(self.response, 403, "forbidden")
    messages = mailer.captured(address)
    return json.dumps([{"from": m["From"], "to": m["To"], "subject": m["Subject"],
                        "body": m.get_content(), "headers": dict(m.items())} for m in messages])
