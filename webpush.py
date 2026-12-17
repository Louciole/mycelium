"""Web Push to browsers (the installed PWA, any desktop browser): RFC 8030 delivery, VAPID
(RFC 8292) to identify this server, the payload encrypted for the browser (aes128gcm,
RFC 8291 over RFC 8188). The cryptography is the `cryptography` library's (ECDH P-256,
HKDF-SHA256, AES-128-GCM, ECDSA); this module only lays out the bytes the RFCs specify,
checked against RFC 8291's test vector (tests/backend/test_webpush.py).

A browser's subscription = an endpoint URL on its vendor's push service + its public key
(p256dh) + an auth secret. The server POSTs the encrypted payload to the endpoint; the push
service wakes the browser's service worker (static/sw.js, "push"), which shows it.
"""
import base64
import json
import os
import secrets
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

# The push services browsers subscribe to: the server POSTs to the endpoint a client hands it,
# so only these hosts, never one inside our network nor any other site of their vendors (SSRF).
PUSH_HOSTS = ("fcm.googleapis.com",                  # Chrome, Edge (Chromium), Opera
              "updates.push.services.mozilla.com",   # Firefox
              "web.push.apple.com")                  # Safari
PUSH_HOST_SUFFIXES = (".notify.windows.com",)        # WNS (wns2-<region>.notify.windows.com)
MAX_PAYLOAD = 3800   # push services accept 4096 bytes of ciphertext: 86 of header, 17 of record overhead
RECORD_SIZE = 4096


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None   # a 3xx is returned as is: never followed to another host


_opener = urllib.request.build_opener(_NoRedirect)


def b64u(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64u(text):
    text = text.strip()
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def allowed_endpoint(endpoint):
    """An https URL on a known push service."""
    try:
        url = urllib.parse.urlsplit(endpoint)
    except ValueError:
        return False
    host = (url.hostname or "").lower()
    return (url.scheme == "https" and len(endpoint) <= 1024 and url.port in (None, 443)
            and (host in PUSH_HOSTS or host.endswith(PUSH_HOST_SUFFIXES)))


def valid_keys(p256dh, auth):
    """The browser's key (an uncompressed P-256 point) and its 16-byte auth secret."""
    try:
        point, secret = unb64u(p256dh), unb64u(auth)
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), point)
    except Exception:
        return False
    return len(point) == 65 and len(secret) == 16


# ----------------------------------------------------------------- VAPID

def load_vapid_key(path):
    """This server's VAPID key (a P-256 private key, PKCS#8 PEM), created (0600) if missing.
    Browsers subscribed with its public key: replacing it means every browser subscribes
    again (webpush.mjs does it when /config's key differs from its subscription's)."""
    if not os.path.exists(path):
        _create_key(path)
    with open(path, "rb") as f:
        key = serialization.load_pem_private_key(f.read(), password=None)
    if not isinstance(key, ec.EllipticCurvePrivateKey) or key.curve.name != "secp256r1":
        raise RuntimeError(f"{path}: not a P-256 private key")
    return key


def _create_key(path):
    """Written whole to a temp file, then linked into place (as mailer._create_key)."""
    pem = ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(pem)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.link(tmp, path)
        except FileExistsError:
            pass
        except OSError:
            if not os.path.exists(path):
                os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def public_key(key):
    """The applicationServerKey browsers subscribe with: the uncompressed point, base64url."""
    return b64u(key.public_key().public_bytes(serialization.Encoding.X962,
                                              serialization.PublicFormat.UncompressedPoint))


def vapid_authorization(key, endpoint, subject, now=None):
    """Authorization header (RFC 8292 §3): a JWT signed ES256 for the endpoint's origin."""
    url = urllib.parse.urlsplit(endpoint)
    claims = {"aud": f"{url.scheme}://{url.netloc}", "exp": int(now or time.time()) + 12 * 3600, "sub": subject}
    signing_input = (b64u(json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode())
                     + "." + b64u(json.dumps(claims, separators=(",", ":")).encode()))
    r, s = decode_dss_signature(key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256())))
    jwt = signing_input + "." + b64u(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return f"vapid t={jwt}, k={public_key(key)}"


# ------------------------------------------------------------ encryption

def encrypt(payload, p256dh, auth, server_key=None, salt=None):
    """The aes128gcm body for one subscription (RFC 8291 §3.4): one record, no padding.
    server_key / salt: fresh for every message; given only by the RFC's test vector."""
    ua_public = unb64u(p256dh)
    auth_secret = unb64u(auth)
    server_key = server_key or ec.generate_private_key(ec.SECP256R1())
    as_public = server_key.public_key().public_bytes(serialization.Encoding.X962,
                                                     serialization.PublicFormat.UncompressedPoint)
    shared = server_key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public))
    ikm = HKDF(hashes.SHA256(), 32, salt=auth_secret,
               info=b"WebPush: info\x00" + ua_public + as_public).derive(shared)
    salt = salt or os.urandom(16)
    cek = HKDF(hashes.SHA256(), 16, salt=salt, info=b"Content-Encoding: aes128gcm\x00").derive(ikm)
    nonce = HKDF(hashes.SHA256(), 12, salt=salt, info=b"Content-Encoding: nonce\x00").derive(ikm)
    ciphertext = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)   # \x02: the last record
    return salt + struct.pack("!IB", RECORD_SIZE, len(as_public)) + as_public + ciphertext


def payload_bytes(message):
    """The JSON the service worker reads, its body cut to fit in one push."""
    data = json.dumps(message, separators=(",", ":"), ensure_ascii=False).encode()
    if len(data) > MAX_PAYLOAD and message.get("body"):
        body = message["body"]
        cut = max(0, len(body) - (len(data) - MAX_PAYLOAD) - 8)
        data = json.dumps({**message, "body": body[:cut] + "…"}, separators=(",", ":"), ensure_ascii=False).encode()
    return data


# --------------------------------------------------------------- sending

def send(key, subject, subscription, message, ttl, urgency="normal", topic=None, timeout=10):
    """POSTs one message to one subscription ({endpoint, p256dh, auth}). Returns the push
    service's HTTP status (201 = accepted; 404/410 = the subscription is gone), 0 when it
    can't be reached."""
    endpoint = subscription["endpoint"]
    if not allowed_endpoint(endpoint):   # checked at registration too: never POST anywhere else
        return 400
    headers = {
        "Authorization": vapid_authorization(key, endpoint, subject),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": str(int(ttl)),
        "Urgency": urgency,
    }
    if topic:
        headers["Topic"] = topic
    body = encrypt(payload_bytes(message), subscription["p256dh"], subscription["auth"])
    request = urllib.request.Request(endpoint, data=body, headers=headers, method="POST")
    try:
        with _opener.open(request, timeout=timeout) as response:
            return response.status
    except urllib.error.HTTPError as e:
        return e.code
    except (urllib.error.URLError, OSError):
        return 0
