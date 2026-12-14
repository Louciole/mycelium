"""Sends the mail blocks' queue (mail_delivery, filled by routes/mail_blocks.py).

Rounds run in the worker process (vesta jobs): a "mail.round" job when something was queued
or resumed (wake()), every IDLE seconds otherwise, on a connection of its own holding an
advisory lock (two workers during a deploy never send the same queue). Per sending address:
one SMTP session, at most BATCH mails, PACE seconds apart, at most HOURLY_CAP an hour —
mailbox providers throttle (or block) faster senders. A round stops after SLICE seconds and
queues the next one, so the worker's other jobs (push notifications) never wait long.

What happens to a mail:
  sent      → sent_at, and the campaign's "Mail envoyé le" cell of its row gets the date
  5xx       → failed (the address doesn't exist, the mail was refused for good)
  4xx       → retry in RETRY_AFTER, failed after MAX_ATTEMPTS
  no server → back in the queue, CONNECT_RETRY later (it never left)
  bad login → the address' running campaigns pause themselves (error "auth")
  connection lost while sending → retry: it most likely didn't leave
  the process stopped while sending → unknown, never sent again (it may have left)
"""
import datetime
import time

import psycopg
from psycopg.rows import dict_row
from vesta import job, every

import mailer

PACE = 2.0
BATCH = 20
HOURLY_CAP = 200
MAX_ATTEMPTS = 3
RETRY_AFTER = 3600
CONNECT_RETRY = 600
IDLE = 60
SLICE = 8   # seconds a round may send for
LOCK = 0x6D61696C   # pg advisory lock key ("mail")
PUBLIC_URL = "https://mycelium.carbonlab.dev"

def unsubscribe_headers(url):
    """RFC 2369 + RFC 8058: the mail client's own "unsubscribe" button, one click (a POST)."""
    return {"List-Unsubscribe": f"<{url}>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"}


def unsubscribe_url(config, server_id, address):
    base = config.get("server", "PUBLIC_URL", fallback=PUBLIC_URL).rstrip("/")
    return f"{base}/mail_unsubscribe?t={mailer.unsubscribe_token(server_id, address)}"


def wake(server):
    """Something is due now (a send was queued or resumed): a round, in the worker. One queued
    round at most (unique): wakes, the periodic round and a round's follow-up never pile up."""
    server.enqueue("mail.round", unique=True)


def _connect(server):
    """The round's connection, holding the lock — or None when another worker has it."""
    conn = psycopg.connect(**server.db.pool.kwargs)
    if not conn.execute("SELECT pg_try_advisory_lock(%s) AS ok", (LOCK,)).fetchone()["ok"]:
        conn.close()
        return None
    # Nobody else sends: what is still "sending" was cut by a stop of a worker
    conn.execute("UPDATE mail_delivery SET status = 'unknown', error = 'interrupted' WHERE status = 'sending'")
    return conn


@job("mail.round", retries=0)
def _round_job(server, payload=None):
    conn = _connect(server)
    if conn is None:
        return
    try:
        wait = run_round(server, conn, deadline=time.monotonic() + SLICE)
    finally:
        conn.close()
    if wait < IDLE:   # more is due before the periodic round: its own round, then
        server.enqueue("mail.round", delay=max(wait, PACE if wait == 0 else wait), unique=True)


@every(IDLE)
def _periodic_round(server):
    _round_job(server)


def run_round(server, conn, pace=None, deadline=None):
    """Send what is due, per address, until `deadline` (time.monotonic()). Returns the seconds
    until something else is (0: more is due now)."""
    _finish(conn)
    identities = [r["identity"] for r in conn.execute(
        "SELECT DISTINCT c.identity FROM mail_campaign c JOIN mail_delivery d ON d.campaign_id = c.id "
        "WHERE c.status = 'running' AND d.status IN ('queued', 'retry') AND d.next_at <= now()").fetchall()]
    more = False
    for identity in identities:
        more = _send_batch(server, conn, identity, pace, deadline) or more
    _finish(conn)
    if more:
        return 0
    # what is due but wasn't sent (hourly cap) waits IDLE; otherwise the next one later
    due = conn.execute(
        "SELECT extract(epoch FROM min(d.next_at) - now()) AS s FROM mail_delivery d "
        "JOIN mail_campaign c ON c.id = d.campaign_id "
        "WHERE c.status = 'running' AND d.status IN ('queued', 'retry') AND d.next_at > now()"
    ).fetchone()["s"]
    return IDLE if due is None else max(1.0, min(IDLE, float(due)))


def _finish(conn):
    conn.execute(
        "UPDATE mail_campaign c SET status = 'done', finished_at = now() WHERE status = 'running' AND NOT EXISTS "
        "(SELECT 1 FROM mail_delivery d WHERE d.campaign_id = c.id AND d.status IN ('queued', 'retry', 'sending'))")


def _pause(conn, identity, error):
    """Stop the address' running campaigns until someone resumes them (set_mail_campaign)."""
    if identity is None:
        conn.execute("UPDATE mail_campaign SET status = 'paused', error = %s WHERE status = 'running' AND identity IS NULL",
                     (error,))
    else:
        conn.execute("UPDATE mail_campaign SET status = 'paused', error = %s WHERE status = 'running' AND identity = %s",
                     (error, identity))


def _claim(conn, identity):
    """The next due mail of the address' running campaigns, now "sending" (or None)."""
    return conn.execute(
        "UPDATE mail_delivery SET status = 'sending', attempts = attempts + 1 WHERE id = ("
        "  SELECT d.id FROM mail_delivery d JOIN mail_campaign c ON c.id = d.campaign_id"
        "  WHERE c.identity = %s AND c.status = 'running' AND d.status IN ('queued', 'retry') AND d.next_at <= now()"
        "  ORDER BY d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED"
        ") RETURNING *", (identity,)).fetchone()


def _set(conn, delivery, status, error=None, later=None, undo_attempt=False):
    conn.execute(
        "UPDATE mail_delivery SET status = %s, error = %s, attempts = attempts - %s, "
        "next_at = CASE WHEN %s::int IS NULL THEN next_at ELSE now() + make_interval(secs => %s::int) END, "
        "sent_at = CASE WHEN %s = 'sent' THEN now() ELSE sent_at END WHERE id = %s",
        (status, error[:300] if error else None, 1 if undo_attempt else 0, later, later, status, delivery["id"]))


def _stamp(conn, delivery):
    """The campaign's "Mail envoyé le" cell of the mail's row: today."""
    column = conn.execute("SELECT sent_column FROM mail_campaign WHERE id = %s", (delivery["campaign_id"],)).fetchone()
    if not column or not column["sent_column"] or not delivery["row_id"]:
        return
    conn.execute(
        "INSERT INTO note_database_cell (row_id, column_id, value) "
        "SELECT r.id, %s, %s FROM note_database_row r JOIN note_database_column col ON col.id = %s "
        "WHERE r.id = %s AND r.database_id = col.database_id "
        "ON CONFLICT (row_id, column_id) DO UPDATE SET value = excluded.value",
        (column["sent_column"], datetime.date.today().isoformat(), column["sent_column"], delivery["row_id"]))


def _send_batch(server, conn, identity_id, pace, deadline=None):
    """Up to BATCH mails from one address. True when it stopped with more already due."""
    if identity_id is None:
        _pause(conn, None, "identity")
        return False
    identity = conn.execute("SELECT * FROM mail_identity WHERE id = %s", (identity_id,)).fetchone()
    if not identity or identity["verified_at"] is None:
        _pause(conn, identity_id, "identity")
        return False
    sent_lately = conn.execute(
        "SELECT count(*) AS n FROM mail_delivery d JOIN mail_campaign c ON c.id = d.campaign_id "
        "WHERE c.identity = %s AND d.sent_at > now() - interval '1 hour'", (identity_id,)).fetchone()["n"]
    budget = min(BATCH, HOURLY_CAP - sent_lately)
    if budget <= 0:
        return False
    try:
        password = mailer.unseal(identity["smtp_secret"])
    except ValueError:
        _pause(conn, identity_id, "auth")
        return False
    if pace is None:
        pace = 0 if mailer.captured_host(identity["smtp_host"]) else PACE

    session, sent = None, 0
    try:
        while sent < budget:
            if deadline is not None and time.monotonic() > deadline:
                return True
            delivery = _claim(conn, identity_id)
            if delivery is None:
                return False
            campaign = conn.execute("SELECT server FROM mail_campaign WHERE id = %s", (delivery["campaign_id"],)).fetchone()
            if conn.execute("SELECT 1 FROM mail_unsubscribe WHERE server = %s AND address = %s",
                            (campaign["server"], delivery["address"].lower())).fetchone():
                _set(conn, delivery, "skipped", "unsubscribed", undo_attempt=True)
                continue
            if session is None:
                try:
                    session = mailer.connect(identity["smtp_host"], identity["smtp_port"], identity["smtp_user"], password)
                except mailer.MailError as e:
                    _set(conn, delivery, "queued", f"{e.code} {e.detail}".strip(), later=CONNECT_RETRY, undo_attempt=True)
                    if e.code == "auth":
                        _pause(conn, identity_id, "auth")
                    return False
            if sent:
                time.sleep(pace)
            url = unsubscribe_url(server.config, campaign["server"], delivery["address"])
            message = mailer.build_message(identity["address"], identity["display_name"], delivery["address"],
                                           delivery["subject"], delivery["body"], headers=unsubscribe_headers(url))
            try:
                mailer.send(session, message)
            except mailer.MailError as e:
                error = f"{e.code} {e.detail}".strip()
                if e.code == "connect":
                    # the connection broke: start a new one next round
                    mailer.close(session)
                    session = None
                    _set(conn, delivery, "retry" if delivery["attempts"] < MAX_ATTEMPTS else "failed", error, later=CONNECT_RETRY)
                    return False
                if e.permanent or delivery["attempts"] >= MAX_ATTEMPTS:
                    _set(conn, delivery, "failed", e.detail or error)
                else:
                    _set(conn, delivery, "retry", e.detail or error, later=RETRY_AFTER)
            except Exception as e:
                _set(conn, delivery, "unknown", str(e))
                raise
            else:
                _set(conn, delivery, "sent")
                _stamp(conn, delivery)
            sent += 1
        return True
    finally:
        if session is not None:
            mailer.close(session)
