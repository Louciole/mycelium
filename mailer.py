"""Outgoing mail through a server's own mailboxes (mail_identity rows, routes/mail.py).

Stdlib, plus `cryptography` for the secrets :
- seal / unseal: the mailbox passwords, encrypted at rest (Fernet) with a key file kept
  out of the database; the unsubscribe links are signed with a key derived from it (HKDF).
- guess_server: the SMTP server of an address — known providers, else the domain's MX.
- connect: an authenticated SMTP session to a public host only (SSRF guard: every
  resolved address must be global, the socket is pinned to the checked address so a
  second DNS answer can't swap it, submission ports only, TLS always verified).
- In DEBUG, hosts under the reserved .test TLD go to an outbox on disk (captured(),
  shared by the web processes and the worker that sends) so the e2e tests can read what
  was sent; the password "wrong" is refused there.
"""
import base64
import email
import email.policy
import hashlib
import hmac
import ipaddress
import os
import re
import secrets
import smtplib
import socket
import ssl
import struct
import tempfile
import time
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

SUBMISSION_PORTS = {465, 587, 2525}
TIMEOUT = 15

ADDRESS_RE = re.compile(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$")
HOST_RE = re.compile(r"^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$")


class MailError(Exception):
    """A failure the settings UI explains: code is one of blocked, connect, tls, auth, send.
    permanent: the server refused this mail for good (5xx) — sending it again won't help."""

    def __init__(self, code, detail="", permanent=False):
        super().__init__(code)
        self.code = code
        self.detail = detail
        self.permanent = permanent


def valid_address(address):
    return isinstance(address, str) and len(address) <= 254 and bool(ADDRESS_RE.fullmatch(address))


# ---------------------------------------------------------------------------
# Secrets at rest
# ---------------------------------------------------------------------------

_FERNET = None       # the mailbox passwords (seal / unseal)
_LINK_KEY = None     # the unsubscribe links' HMAC key, derived from the same key file


def init_key(path):
    """Load (or create, 0600) the key file: one Fernet key (urlsafe base64 text, the
    `cryptography` format). Losing it only means re-typing the mailbox passwords; it must
    never be committed or stored in the database."""
    global _FERNET, _LINK_KEY
    if not os.path.exists(path):
        _create_key(path)
    with open(path, "rb") as f:
        key = f.read().strip()
    try:
        fernet = Fernet(key)
    except (ValueError, TypeError):
        raise RuntimeError(f"{path}: not a Fernet key (cryptography.fernet.Fernet.generate_key())")
    if os.name == "posix" and os.stat(path).st_mode & 0o077:
        print(f"Warning: {path} is readable by other users (a /mnt/c or FAT mount ignores 0600)")
    _FERNET = fernet
    _LINK_KEY = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                     info=b"mycelium mail-unsubscribe").derive(base64.urlsafe_b64decode(key))


def _create_key(path):
    """Written whole to a temp file, then linked into place: a crash never leaves a short
    key, and of two processes starting together the second one reads the first's key."""
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(Fernet.generate_key() + b"\n")
            f.flush()
            os.fsync(f.fileno())
        try:
            os.link(tmp, path)               # atomic, and fails if the key already exists
        except FileExistsError:
            pass
        except OSError:                      # no hard links on this filesystem
            if not os.path.exists(path):
                os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _fernet():
    if _FERNET is None:
        raise RuntimeError("mailer.init_key() was not called")
    return _FERNET


def seal(plaintext):
    """str -> a Fernet token (AES-128-CBC + HMAC-SHA256, from `cryptography`)."""
    return _fernet().encrypt(plaintext.encode()).decode()


def unseal(sealed):
    """The password of a token sealed with this key; ValueError for anything else."""
    try:
        return _fernet().decrypt(str(sealed).encode()).decode()
    except InvalidToken:
        raise ValueError("secret does not authenticate (wrong key, or not a sealed secret)")


# ---------------------------------------------------------------------------
# Which SMTP server for an address
# ---------------------------------------------------------------------------

# Address domain -> (provider, host, port)
KNOWN_DOMAINS = {
    "gmail.com": ("Gmail", "smtp.gmail.com", 587),
    "googlemail.com": ("Gmail", "smtp.gmail.com", 587),
    "outlook.com": ("Outlook", "smtp-mail.outlook.com", 587),
    "outlook.fr": ("Outlook", "smtp-mail.outlook.com", 587),
    "hotmail.com": ("Outlook", "smtp-mail.outlook.com", 587),
    "hotmail.fr": ("Outlook", "smtp-mail.outlook.com", 587),
    "live.com": ("Outlook", "smtp-mail.outlook.com", 587),
    "live.fr": ("Outlook", "smtp-mail.outlook.com", 587),
    "yahoo.com": ("Yahoo", "smtp.mail.yahoo.com", 465),
    "yahoo.fr": ("Yahoo", "smtp.mail.yahoo.com", 465),
    "icloud.com": ("iCloud", "smtp.mail.me.com", 587),
    "me.com": ("iCloud", "smtp.mail.me.com", 587),
    "gmx.fr": ("GMX", "mail.gmx.net", 587),
    "gmx.com": ("GMX", "mail.gmx.net", 587),
    "laposte.net": ("La Poste", "smtp.laposte.net", 465),
    "orange.fr": ("Orange", "smtp.orange.fr", 465),
    "wanadoo.fr": ("Orange", "smtp.orange.fr", 465),
    "free.fr": ("Free", "smtp.free.fr", 465),
    "sfr.fr": ("SFR", "smtp.sfr.fr", 465),
    "infomaniak.com": ("Infomaniak", "mail.infomaniak.com", 587),
    "ik.me": ("Infomaniak", "mail.infomaniak.com", 587),
}

# MX host suffix -> (provider, host, port), for custom domains
KNOWN_MX = [
    ("ovh.net", ("OVH", "ssl0.ovh.net", 587)),
    ("google.com", ("Google Workspace", "smtp.gmail.com", 587)),
    ("googlemail.com", ("Google Workspace", "smtp.gmail.com", 587)),
    ("outlook.com", ("Microsoft 365", "smtp.office365.com", 587)),
    ("gandi.net", ("Gandi", "mail.gandi.net", 587)),
    ("infomaniak.ch", ("Infomaniak", "mail.infomaniak.com", 587)),
    ("ionos.fr", ("IONOS", "smtp.ionos.fr", 587)),
    ("ionos.com", ("IONOS", "smtp.ionos.com", 587)),
    ("zoho.eu", ("Zoho", "smtp.zoho.eu", 587)),
    ("zoho.com", ("Zoho", "smtp.zoho.com", 587)),
    ("o2switch.net", ("o2switch", None, 465)),   # the mailbox's own cPanel host: mail.<domain>
]


def guess_server(address):
    """{provider, host, port} for an address; provider is None when it's a guess."""
    domain = address.rsplit("@", 1)[-1].lower()
    if domain in KNOWN_DOMAINS:
        provider, host, port = KNOWN_DOMAINS[domain]
        return {"provider": provider, "host": host, "port": port}
    for mx in mx_hosts(domain):
        for suffix, (provider, host, port) in KNOWN_MX:
            if mx == suffix or mx.endswith("." + suffix):
                return {"provider": provider, "host": host or f"mail.{domain}", "port": port}
    return {"provider": None, "host": f"smtp.{domain}", "port": 587}


def _nameservers():
    servers = []
    try:
        with open("/etc/resolv.conf") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2 and parts[0] == "nameserver":
                    servers.append(parts[1])
    except OSError:
        pass
    return servers


def _read_name(msg, offset):
    labels, jumped, end = [], False, offset
    for _ in range(128):
        length = msg[offset]
        if length == 0:
            offset += 1
            break
        if length & 0xC0 == 0xC0:
            pointer = ((length & 0x3F) << 8) | msg[offset + 1]
            if not jumped:
                end = offset + 2
            jumped, offset = True, pointer
            continue
        labels.append(msg[offset + 1:offset + 1 + length].decode("ascii", "replace"))
        offset += 1 + length
    else:
        raise ValueError("name loop")
    return ".".join(labels).lower(), (end if jumped else offset)


def mx_hosts(domain, timeout=3):
    """MX hosts of a domain, best preference first ([] when unknown). A minimal DNS
    client over UDP: the stdlib resolver only does A/AAAA."""
    if not HOST_RE.fullmatch(domain):
        return []
    qid = secrets.randbits(16)
    question = b"".join(bytes([len(p)]) + p.encode() for p in domain.split(".")) + b"\x00" + struct.pack(">HH", 15, 1)
    query = struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0) + question
    for ns in _nameservers():
        try:
            family = socket.AF_INET6 if ":" in ns else socket.AF_INET
            with socket.socket(family, socket.SOCK_DGRAM) as s:
                s.settimeout(timeout)
                s.sendto(query, (ns, 53))
                msg, _ = s.recvfrom(4096)
            rid, flags, qd, an = struct.unpack(">HHHH", msg[:8])
            if rid != qid or flags & 0x000F:
                continue
            offset = 12
            for _ in range(qd):
                _, offset = _read_name(msg, offset)
                offset += 4
            found = []
            for _ in range(an):
                _, offset = _read_name(msg, offset)
                rtype, _, _, rdlen = struct.unpack(">HHIH", msg[offset:offset + 10])
                offset += 10
                if rtype == 15:
                    pref = struct.unpack(">H", msg[offset:offset + 2])[0]
                    name, _ = _read_name(msg, offset + 2)
                    found.append((pref, name))
                offset += rdlen
            return [name for _, name in sorted(found)]
        except (OSError, ValueError, struct.error, IndexError):
            continue
    return []




# ---------------------------------------------------------------------------
# SMTP sessions
# ---------------------------------------------------------------------------

CAPTURE_KEEP = 20   # DEBUG .test hosts: the last CAPTURE_KEEP messages of each address
_debug = False
_ehlo_name = "localhost"
_capture_dir = os.path.join(tempfile.gettempdir(), "mycelium-debug-mails")


def configure(debug=False, ehlo_name="localhost", capture_dir=None):
    global _debug, _ehlo_name, _capture_dir
    _debug, _ehlo_name = bool(debug), ehlo_name or "localhost"
    if capture_dir:
        _capture_dir = capture_dir


def _capture_box(address):
    return os.path.join(_capture_dir, hashlib.sha256(address.lower().encode()).hexdigest()[:32])


def _capture(address, message):
    box = _capture_box(address)
    os.makedirs(box, exist_ok=True)
    name = f"{time.time_ns():020d}-{secrets.token_hex(4)}.eml"
    with open(os.path.join(box, name + ".tmp"), "wb") as f:
        f.write(message.as_bytes(policy=email.policy.SMTP))
    os.replace(os.path.join(box, name + ".tmp"), os.path.join(box, name))
    for old in sorted(n for n in os.listdir(box) if n.endswith(".eml"))[:-CAPTURE_KEEP]:
        try:
            os.remove(os.path.join(box, old))
        except FileNotFoundError:
            pass


def captured(address):
    """DEBUG: what `address` received from a .test host, oldest first ([EmailMessage])."""
    box = _capture_box(address)
    try:
        names = sorted(n for n in os.listdir(box) if n.endswith(".eml"))
    except FileNotFoundError:
        return []
    out = []
    for n in names[-CAPTURE_KEEP:]:
        try:
            with open(os.path.join(box, n), "rb") as f:
                out.append(email.message_from_bytes(f.read(), policy=email.policy.default))
        except FileNotFoundError:
            pass
    return out


def captured_host(host):
    """DEBUG only: *.test hosts never leave the box (captured())."""
    return _debug and isinstance(host, str) and host.endswith(".test")


def check_endpoint(host, port):
    """Raise MailError("blocked") for anything but a host name on a submission port."""
    if not isinstance(host, str) or not HOST_RE.fullmatch(host) or port not in SUBMISSION_PORTS:
        raise MailError("blocked")
    if all(part.isdigit() for part in host.split(".")):
        raise MailError("blocked")              # an IPv4 literal: always a name, please


_NAT64 = [ipaddress.ip_network("64:ff9b::/96"), ipaddress.ip_network("64:ff9b:1::/48")]
_V4_COMPAT = ipaddress.ip_network("::/96")


def is_public(text):
    """A global unicast address, also once unwrapped from the IPv6 forms that embed an
    IPv4 one (mapped, 6to4, NAT64, IPv4-compatible, Teredo): those could reach a private
    IPv4 through a translator although the IPv6 address itself is "global"."""
    try:
        ip = ipaddress.ip_address(text.split("%")[0])
    except ValueError:
        return False
    if ip.is_multicast:
        return False
    if ip.version == 6:
        if ip.ipv4_mapped:
            return is_public(str(ip.ipv4_mapped))
        if ip.teredo or ip.sixtofour or ip in _V4_COMPAT or any(ip in net for net in _NAT64):
            return False
    return ip.is_global


def _public_addresses(host, port):
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError):
        raise MailError("connect", "unknown host")
    addresses = list(dict.fromkeys(info[4][0] for info in infos))
    if not addresses or not all(is_public(a) for a in addresses):
        raise MailError("blocked")
    return addresses


class _PinnedMixin:
    """Connects to the address checked by _public_addresses whatever the name resolves to
    later; TLS still verifies the certificate against the host name (self._host)."""
    pinned_ip = None

    def _get_socket(self, host, port, timeout):
        sock = socket.create_connection((self.pinned_ip, port), timeout, self.source_address)
        if isinstance(self, smtplib.SMTP_SSL):
            try:
                sock = self.context.wrap_socket(sock, server_hostname=self._host)
            except BaseException:
                sock.close()
                raise
        return sock


class _PinnedSMTP(_PinnedMixin, smtplib.SMTP):
    pass


class _PinnedSMTPSSL(_PinnedMixin, smtplib.SMTP_SSL):
    pass


class _CaptureSession:
    def __init__(self, user):
        self.user = user

    def send_message(self, message):
        """Local parts "bounce…" and "full…" act like a mailbox that doesn't exist (550)
        and a full one (452), so the e2e tests see refusals."""
        for rcpt in message.get_all("To", []):
            address = rcpt.split("<")[-1].rstrip(">").strip().lower()
            if address.startswith("bounce"):
                raise smtplib.SMTPRecipientsRefused({address: (550, b"5.1.1 No such mailbox")})
            if address.startswith("full"):
                raise smtplib.SMTPRecipientsRefused({address: (452, b"4.2.2 Mailbox full")})
            _capture(address, message)
        return {}

    def quit(self):
        pass

    def close(self):
        pass


def close(session):
    """QUIT, and never raise: the server may already have dropped the connection."""
    try:
        session.quit()
    except (OSError, smtplib.SMTPException):
        try:
            session.close()
        except OSError:
            pass


def _open(host, port, ip, context):
    """An encrypted, EHLO'd session to one checked address (closed on any failure)."""
    if port == 465:
        smtp = _PinnedSMTPSSL(timeout=TIMEOUT, context=context, local_hostname=_ehlo_name)
    else:
        smtp = _PinnedSMTP(timeout=TIMEOUT, local_hostname=_ehlo_name)
    # _host: the name TLS checks (SNI + certificate); __init__ only sets it when it connects
    smtp.pinned_ip, smtp._host = ip, host
    try:
        smtp.connect(host, port)
        if port != 465:
            smtp.ehlo()
            if not smtp.has_extn("starttls"):
                raise MailError("tls", "STARTTLS not offered")
            try:
                smtp.starttls(context=context)
            except smtplib.SMTPResponseException as e:
                raise MailError("tls", f"STARTTLS refused: {e.smtp_code}")
            smtp.ehlo()
        return smtp
    except BaseException:
        smtp.close()
        raise


def connect(host, port, user, password):
    """An authenticated session (send_message, then close(session)). Raises MailError.
    Blocking (DNS + TLS + login): call it off the HTTP loop (routes/mail.py jobs)."""
    port = int(port)
    if captured_host(host):
        if password == "wrong":
            raise MailError("auth", "535 Authentication failed")
        return _CaptureSession(user)
    check_endpoint(host, port)
    context = ssl.create_default_context()
    smtp, error = None, None
    for ip in _public_addresses(host, port):
        try:
            smtp = _open(host, port, ip, context)
            break
        except MailError:
            raise
        except ssl.SSLError as e:
            raise MailError("tls", str(e)[:200])
        except (OSError, smtplib.SMTPException) as e:
            error = MailError("connect", str(e)[:200])   # unreachable over this address: next one
    if smtp is None:
        raise error or MailError("connect")
    try:
        _login(smtp, user, password)
    except smtplib.SMTPAuthenticationError as e:
        close(smtp)
        raise MailError("auth", f"{e.smtp_code} {e.smtp_error.decode(errors='replace')[:200]}")
    except (OSError, smtplib.SMTPException) as e:
        close(smtp)
        raise MailError("connect", str(e)[:200])
    return smtp


def _login(smtp, user, password):
    """One AUTH, one mechanism. smtplib's login() tries the next mechanism after a refusal,
    and Gmail hangs up after the first: a wrong password then looked like "can't connect"."""
    smtp.ehlo_or_helo_if_needed()
    advertised = smtp.esmtp_features.get("auth", "").upper().split()
    for mechanism in ("PLAIN", "LOGIN", "CRAM-MD5"):
        if mechanism in advertised:
            smtp.user, smtp.password = user, password
            smtp.auth(mechanism, getattr(smtp, "auth_" + mechanism.lower().replace("-", "_")))
            return
    raise smtplib.SMTPException("no AUTH mechanism this client supports")


def valid_display_name(name):
    """No control characters: they would break (or inject) the From header."""
    return isinstance(name, str) and len(name) <= 100 and not any(ord(ch) < 32 or ord(ch) == 127 for ch in name)


def build_message(address, display_name, to, subject, body, headers=None):
    message = EmailMessage()
    message["From"] = formataddr((display_name, address)) if display_name else address
    message["To"] = to
    message["Subject"] = subject
    message["Date"] = formatdate(localtime=True)
    message["Message-ID"] = make_msgid(domain=address.rsplit("@", 1)[-1])
    for name, value in (headers or {}).items():
        message[name] = value
    message.set_content(body)
    return message


def _refusal(code, text):
    """A refused recipient: 5xx is for good, 4xx (full mailbox, greylisting) is for later."""
    if isinstance(text, bytes):
        text = text.decode(errors="replace")
    return MailError("send", f"{code} {text}"[:300], permanent=500 <= int(code) < 600)


def send(session, message):
    """Raises MailError("send", permanent=…) when the mail is refused, MailError("connect")
    when the connection broke (the mail may not have left: try again later)."""
    try:
        refused = session.send_message(message)
    except smtplib.SMTPRecipientsRefused as e:
        code, text = next(iter(e.recipients.values()), (550, "refused"))
        raise _refusal(code, text)
    except (smtplib.SMTPDataError, smtplib.SMTPSenderRefused) as e:
        raise _refusal(e.smtp_code, e.smtp_error)
    except smtplib.SMTPServerDisconnected as e:
        raise MailError("connect", str(e)[:200])
    except (OSError, smtplib.SMTPException) as e:
        raise MailError("connect", str(e)[:200])
    if refused:
        code, text = next(iter(refused.values()))
        raise _refusal(code, text)


# ---------------------------------------------------------------------------
# Unsubscribe links (RFC 8058 one-click)
# ---------------------------------------------------------------------------

def _unsubscribe_mac(server_id, address):
    if _LINK_KEY is None:
        raise RuntimeError("mailer.init_key() was not called")
    return hmac.new(_LINK_KEY, f"{int(server_id)}:{address.lower()}".encode(), hashlib.sha256).hexdigest()[:32]


def unsubscribe_token(server_id, address):
    """Opaque, unforgeable: "<base64url server:address>.<mac>"."""
    payload = base64.urlsafe_b64encode(f"{int(server_id)}:{address.lower()}".encode()).decode().rstrip("=")
    return payload + "." + _unsubscribe_mac(server_id, address)


def read_unsubscribe_token(token):
    """(server_id, address) of a token this server made, else None."""
    try:
        payload, mac = str(token).split(".")
        server_id, address = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode().split(":", 1)
        server_id = int(server_id)
    except (ValueError, UnicodeError):
        return None
    if not valid_address(address) or not hmac.compare_digest(mac, _unsubscribe_mac(server_id, address)):
        return None
    return server_id, address.lower()
