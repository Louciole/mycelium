"""Unit tests for mailer.py (server mailboxes of the mail blocks).

Pure-Python, no DB, server or network (getaddrinfo and the DNS socket are faked).
Run directly, from the venv (test_code_throttle imports routes/mail.py, hence vesta):

    python tests/backend/test_mailer.py

Covers the invariants that matter: sealed passwords authenticate (a flipped byte or
another key is refused, never decrypted to garbage), the SSRF guard (private hosts,
non-submission ports, a name resolving to any private address, IPv6 forms embedding
an IPv4 one), quit() never raising, the key file (race, truncation), the DNS MX parser
(compression pointers, loops), the DEBUG capture outbox and the code throttle.
"""
import os
import socket
import struct
import sys
import tempfile

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

import mailer


def _with_key():
    path = os.path.join(tempfile.mkdtemp(), "mail_identities.fernet")
    mailer.init_key(path)
    return path


def test_seal_round_trip():
    _with_key()
    for secret in ["", "hunter2", "mot de passe accentué é😀", "x" * 500]:
        sealed = mailer.seal(secret)
        assert secret.encode().hex() not in sealed or not secret, "plaintext must not appear"
        assert mailer.unseal(sealed) == secret
    assert mailer.seal("same") != mailer.seal("same"), "a fresh IV every time"


def test_seal_tamper_and_wrong_key():
    path = _with_key()
    sealed = mailer.seal("hunter2")
    middle = len(sealed) // 2
    flipped = sealed[:middle] + ("A" if sealed[middle] != "A" else "B") + sealed[middle + 1:]
    for bad in [flipped, "garbage", "", sealed[:-4], "v1.00.00.00"]:
        try:
            mailer.unseal(bad)
        except ValueError:
            continue
        raise AssertionError(f"accepted a tampered secret: {bad[:30]}")
    mailer.init_key(path)                          # same file: same key
    assert mailer.unseal(sealed) == "hunter2"
    _with_key()                                    # another key
    try:
        mailer.unseal(sealed)
    except ValueError:
        return
    raise AssertionError("another key must not unseal")


def test_key_file_is_private():
    path = _with_key()
    from cryptography.fernet import Fernet
    Fernet(open(path, "rb").read().strip())        # the standard format: cryptography reads it
    if os.name == "posix":
        assert os.stat(path).st_mode & 0o077 == 0, "key file readable by others"


def test_addresses():
    for ok in ["contact@mon-asso.fr", "a.b+tag@sub.example.org"]:
        assert mailer.valid_address(ok), ok
    for bad in ["", "no-at", "a@b", "a@-b.fr", "a b@c.fr", "a@b.fr\r\nBcc: x@y.fr", "x" * 65 + "@a.fr", None]:
        assert not mailer.valid_address(bad), bad


def test_trailing_newline_and_display_names():
    nl = chr(10)
    assert not mailer.valid_address("x@y.fr" + nl), "$ must not accept a trailing newline"
    try:
        mailer.check_endpoint("smtp.y.fr" + nl, 587)
    except mailer.MailError:
        pass
    else:
        raise AssertionError("host with a trailing newline accepted")
    assert mailer.valid_display_name("Le bureau — Les Jardins")
    for bad in ["a" + nl + "Bcc: x@y.fr", "a" + chr(13), "a" + chr(0), "a" * 101, None]:
        assert not mailer.valid_display_name(bad), repr(bad)


class _NoDNS:
    """getaddrinfo that answers `addresses` (or NXDOMAIN): these tests never resolve for real."""
    def __init__(self, addresses=None):
        self.addresses = addresses

    def __enter__(self):
        self.real = socket.getaddrinfo
        def fake(*a, **k):
            if self.addresses is None:
                raise socket.gaierror("NXDOMAIN")
            return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 587)) for ip in self.addresses]
        socket.getaddrinfo = fake
        return self

    def __exit__(self, *a):
        socket.getaddrinfo = self.real


def _expect_blocked(host, port):
    try:
        mailer.check_endpoint(host, port)
        mailer._public_addresses(host, port)
    except mailer.MailError as e:
        assert e.code in ("blocked", "connect"), e.code
        return e.code
    raise AssertionError(f"{host}:{port} was allowed")


def test_ssrf_guard():
    with _NoDNS(["8.8.8.8"]):
        assert _expect_blocked("smtp.example.org", 25) == "blocked"
        assert _expect_blocked("smtp.example.org", 22) == "blocked"
        assert _expect_blocked("127.0.0.1", 587) == "blocked"       # an IPv4 literal, refused before resolving
        assert _expect_blocked("localhost", 587) == "blocked"       # single label
    for addresses in (["10.0.0.5"], ["192.168.1.1"], ["169.254.169.254"], ["100.64.0.1"], ["::1"], ["8.8.8.8", "127.0.0.1"],
                      ["fd00::1"], ["::ffff:10.0.0.1"], ["64:ff9b::a9fe:a9fe"], ["64:ff9b::808:808"], ["::127.0.0.1"],
                      ["2002:7f00:1::1"], ["2001::1"], ["ff02::1"]):
        with _NoDNS(addresses):
            assert _expect_blocked("smtp.evil.example", 587) == "blocked", addresses
    with _NoDNS(["8.8.8.8", "2001:4860:4860::8888", "8.8.8.8"]):
        assert mailer._public_addresses("smtp.ok.example", 587) == ["8.8.8.8", "2001:4860:4860::8888"]
    with _NoDNS(None):
        assert _expect_blocked("smtp.nowhere.example", 587) == "connect"


def test_close_never_raises():
    import smtplib
    class Dropped:
        closed = False
        def quit(self): raise smtplib.SMTPServerDisconnected("gone")
        def close(self): self.closed = True
    session = Dropped()
    mailer.close(session)
    assert session.closed


def test_key_creation_reuses_and_refuses_short():
    path = os.path.join(tempfile.mkdtemp(), "mail_identities.fernet")
    mailer._create_key(path)
    first = open(path, "rb").read()
    mailer._create_key(path)                     # a second process racing: keeps the first key
    assert open(path, "rb").read() == first and len(first.strip()) == 44
    assert [f for f in os.listdir(os.path.dirname(path)) if f.endswith(".tmp")] == []
    for broken in (b"", first[:20], os.urandom(32)):   # truncated, or the old raw key: an error, never replaced
        with open(path, "wb") as f:
            f.write(broken)
        try:
            mailer.init_key(path)
        except RuntimeError:
            continue
        raise AssertionError(f"broken key accepted: {broken[:10]!r}")


def test_code_throttle():
    """routes/mail.py: a minute between codes, CODES_PER_DAY per address (delete + re-add
    doesn't reset it: it's keyed by server and address, not by row)."""
    try:
        import routes.mail as routes_mail
    except ImportError:                          # vesta not installed: run from the venv
        print("  (skipped test_code_throttle: vesta not importable)")
        return
    clock = [1000.0]
    real = routes_mail.time.monotonic
    routes_mail.time.monotonic = lambda: clock[0]
    try:
        key = (999999, "Throttle@Example.org")
        assert routes_mail._code_wait(*key) is None
        routes_mail._code_fields(*key, "123456")
        assert routes_mail._code_wait(*key) == "wait"
        assert routes_mail._code_wait(key[0], key[1].lower(), spacing=False) is None
        for _ in range(routes_mail.CODES_PER_DAY - 1):
            clock[0] += 61
            assert routes_mail._code_wait(*key) is None
            routes_mail._code_fields(*key, "123456")
        clock[0] += 61
        assert routes_mail._code_wait(*key) == "limit"
        assert routes_mail._code_wait(*key, spacing=False) == "limit"
        clock[0] += 86400
        assert routes_mail._code_wait(*key) is None
    finally:
        routes_mail.time.monotonic = real


def _name(n):
    return b"".join(bytes([len(p)]) + p.encode() for p in n.split(".")) + b"\x00"


def test_mx_parser():
    """A real-shaped answer: question, then two MX records whose names use pointers."""
    qid = 0x1234
    header = struct.pack(">HHHHHH", qid, 0x8180, 1, 2, 0, 0)
    question = _name("mon-asso.fr") + struct.pack(">HH", 15, 1)
    def mx(pref, target):
        rdata = struct.pack(">H", pref) + target
        return b"\xc0\x0c" + struct.pack(">HHIH", 15, 1, 300, len(rdata)) + rdata
    answer = mx(5, b"\x02mx\x03ovh\x03net\x00") + mx(1, b"\x03mx1\xc0\x0c")   # mx1.mon-asso.fr via pointer
    msg = header + question + answer
    offset = 12
    name, offset = mailer._read_name(msg, offset)
    assert name == "mon-asso.fr" and offset == 12 + len(_name("mon-asso.fr"))
    # loop: a pointer to itself
    try:
        mailer._read_name(b"\xc0\x00", 0)
    except ValueError:
        pass
    else:
        raise AssertionError("pointer loop not detected")

    real_ns, real_sock = mailer._nameservers, socket.socket
    class FakeSock:
        def __init__(self, *a): pass
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def settimeout(self, t): pass
        def sendto(self, q, addr): self.q = q
        def recvfrom(self, n): return struct.pack(">H", struct.unpack(">H", self.q[:2])[0]) + msg[2:], None
    try:
        mailer._nameservers = lambda: ["192.0.2.53"]
        socket.socket = FakeSock
        assert mailer.mx_hosts("mon-asso.fr") == ["mx1.mon-asso.fr", "mx.ovh.net"]
        assert mailer.guess_server("bureau@mon-asso.fr") == {"provider": "OVH", "host": "ssl0.ovh.net", "port": 587}
    finally:
        mailer._nameservers, socket.socket = real_ns, real_sock
    assert mailer.guess_server("x@gmail.com")["host"] == "smtp.gmail.com"
    mailer._nameservers = lambda: []
    try:
        assert mailer.guess_server("x@inconnu.example") == {"provider": None, "host": "smtp.inconnu.example", "port": 587}
    finally:
        mailer._nameservers = real_ns


def test_capture_outbox():
    import tempfile
    mailer.configure(debug=True, capture_dir=tempfile.mkdtemp())
    try:
        try:
            mailer.connect("smtp.mon-asso.test", 587, "u", "wrong")
        except mailer.MailError as e:
            assert e.code == "auth"
        else:
            raise AssertionError("wrong password accepted")
        session = mailer.connect("smtp.mon-asso.test", 587, "u", "right")
        mailer.send(session, mailer.build_message("bureau@mon-asso.test", "Le bureau", "Ami <ami@mon-asso.test>", "Sujet", "Corps"))
        got = mailer.captured("ami@mon-asso.test")[-1]
        assert got["From"] == "Le bureau <bureau@mon-asso.test>" and got.get_content().strip() == "Corps"
        for i in range(mailer.CAPTURE_KEEP + 5):
            mailer.send(session, mailer.build_message("bureau@mon-asso.test", "", "ami@mon-asso.test", f"n{i}", "x"))
        box = mailer.captured("ami@mon-asso.test")
        assert len(box) == mailer.CAPTURE_KEEP and box[-1]["Subject"] == f"n{mailer.CAPTURE_KEEP + 4}"
    finally:
        mailer.configure(debug=False)
    try:
        with _NoDNS(None):                                       # not DEBUG: a .test host is resolved like any other
            mailer.connect("smtp.mon-asso.test", 587, "u", "right")
    except mailer.MailError:
        return
    raise AssertionError(".test hosts must only be captured in DEBUG")


def test_unsubscribe_tokens():
    _with_key()
    token = mailer.unsubscribe_token(7, "Ami@Mon-Asso.fr")
    assert mailer.read_unsubscribe_token(token) == (7, "ami@mon-asso.fr")
    payload, mac = token.split(".")
    forged = mailer.base64.urlsafe_b64encode(b"8:ami@mon-asso.fr").decode().rstrip("=")
    for bad in ("", "x", token + "x", forged + "." + mac, payload + "." + "0" * len(mac), token + ".z",
                mailer.base64.urlsafe_b64encode(b"7:pas une adresse").decode() + "." + mac):
        assert mailer.read_unsubscribe_token(bad) is None, bad
    _with_key()                                               # another key: old links stop working
    assert mailer.read_unsubscribe_token(token) is None


def test_refusals():
    mailer.configure(debug=True)
    try:
        session = mailer.connect("smtp.mon-asso.test", 587, "u", "right")
        for to, permanent in (("bounce@mon-asso.test", True), ("full@mon-asso.test", False)):
            try:
                mailer.send(session, mailer.build_message("bureau@mon-asso.test", "", to, "s", "b"))
            except mailer.MailError as e:
                assert e.code == "send" and e.permanent is permanent, (to, e.detail)
            else:
                raise AssertionError(f"{to} accepted")
    finally:
        mailer.configure(debug=False)
    assert mailer._refusal(550, b"no").permanent and not mailer._refusal(421, "later").permanent


def run():
    results = []
    for name, t in list(globals().items()):
        if name.startswith("test_") and callable(t):
            try:
                t()
                results.append((name, True))
            except Exception as e:
                results.append((f"{name} — {type(e).__name__}: {e}", False))
    return results


if __name__ == "__main__":
    results = run()
    for label, ok in results:
        print(f"  {'ok  ' if ok else 'FAIL'} {label}")
    passed = sum(ok for _, ok in results)
    print(f"\n{passed}/{len(results)} passed")
    sys.exit(0 if passed == len(results) else 1)
