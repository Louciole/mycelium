"""webpush.py: the payload encryption against RFC 8291's test vector (Appendix A), the VAPID
JWT, and which endpoints the server agrees to POST to. Pure unit tests, no server:
    python -m unittest tests/backend/test_webpush.py
"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

import webpush
from webpush import b64u, unb64u

# RFC 8291, Appendix A
PLAINTEXT = b"When I grow up, I want to be a watermelon"
AS_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
UA_PRIVATE = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"
UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
AUTH = "BTBZMqHH6r4Tts7J_aSIgg"
SALT = "DGv6ra1nlYgDCS1FRnbzlw"
BODY = ("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzA"
        "C8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")


def private_key(b64):
    return ec.derive_private_key(int.from_bytes(unb64u(b64), "big"), ec.SECP256R1())


def decrypt(body, ua_key, auth):
    """The browser's side (RFC 8291 §3.4 / RFC 8188), to read back what encrypt() wrote."""
    salt, rs, idlen = body[:16], int.from_bytes(body[16:20], "big"), body[20]
    as_public = body[21:21 + idlen]
    ua_public = ua_key.public_key().public_bytes(serialization.Encoding.X962,
                                                 serialization.PublicFormat.UncompressedPoint)
    shared = ua_key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_public))
    ikm = HKDF(hashes.SHA256(), 32, salt=unb64u(auth), info=b"WebPush: info\x00" + ua_public + as_public).derive(shared)
    cek = HKDF(hashes.SHA256(), 16, salt=salt, info=b"Content-Encoding: aes128gcm\x00").derive(ikm)
    nonce = HKDF(hashes.SHA256(), 12, salt=salt, info=b"Content-Encoding: nonce\x00").derive(ikm)
    record = AESGCM(cek).decrypt(nonce, body[21 + idlen:], None)
    assert rs == webpush.RECORD_SIZE and record.endswith(b"\x02")
    return record[:-1]


class Encryption(unittest.TestCase):
    def test_rfc8291_vector(self):
        body = webpush.encrypt(PLAINTEXT, UA_PUBLIC, AUTH, server_key=private_key(AS_PRIVATE), salt=unb64u(SALT))
        self.assertEqual(b64u(body), BODY)

    def test_round_trip_fresh_keys(self):
        ua = ec.generate_private_key(ec.SECP256R1())
        ua_public = b64u(ua.public_key().public_bytes(serialization.Encoding.X962,
                                                      serialization.PublicFormat.UncompressedPoint))
        auth = b64u(os.urandom(16))
        message = {"title": "Lou", "body": "é" * 5000, "data": {"type": "message", "convId": "4"}}
        body = webpush.encrypt(webpush.payload_bytes(message), ua_public, auth)
        self.assertLessEqual(len(body), 4096)   # what push services accept
        read = json.loads(decrypt(body, ua, auth))
        self.assertEqual(read["title"], "Lou")
        self.assertTrue(read["body"].endswith("…"))


class Vapid(unittest.TestCase):
    def test_key_created_once_and_jwt_verifies(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "vapid.pem")
            key = webpush.load_vapid_key(path)
            self.assertEqual(webpush.public_key(webpush.load_vapid_key(path)), webpush.public_key(key))
            self.assertEqual(len(unb64u(webpush.public_key(key))), 65)

        header = webpush.vapid_authorization(key, "https://fcm.googleapis.com/fcm/send/abc", "mailto:a@b.c", now=1000)
        t, k = header[len("vapid "):].split(", ")
        self.assertEqual(k, "k=" + webpush.public_key(key))
        head, claims, signature = t[2:].split(".")
        self.assertEqual(json.loads(unb64u(claims)), {"aud": "https://fcm.googleapis.com", "exp": 1000 + 12 * 3600,
                                                      "sub": "mailto:a@b.c"})
        raw = unb64u(signature)
        key.public_key().verify(encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")),
                                f"{head}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))


class Endpoints(unittest.TestCase):
    def test_allowed(self):
        for url in ("https://fcm.googleapis.com/fcm/send/x", "https://updates.push.services.mozilla.com/wpush/v2/x",
                    "https://wns2-par02p.notify.windows.com/w/?token=x", "https://web.push.apple.com/x"):
            self.assertTrue(webpush.allowed_endpoint(url), url)

    def test_refused(self):
        for url in ("http://fcm.googleapis.com/x", "https://localhost/x", "https://127.0.0.1/x",
                    "https://evilgoogleapis.com/x", "https://fcm.googleapis.com.evil.net/x",
                    "https://fcm.googleapis.com:8443/x", "https://fcm.googleapis.com/" + "a" * 1100, "not a url",
                    "https://script.google.com/macros/s/x/exec", "https://storage.googleapis.com/x",
                    "https://notify.windows.com.evil.net/x", "https://evilnotify.windows.com/x"):
            self.assertFalse(webpush.allowed_endpoint(url), url)

    def test_keys(self):
        self.assertTrue(webpush.valid_keys(UA_PUBLIC, AUTH))
        self.assertFalse(webpush.valid_keys(UA_PUBLIC[:-4], AUTH))
        self.assertFalse(webpush.valid_keys(UA_PUBLIC, AUTH + "AA"))
        self.assertFalse(webpush.valid_keys("", ""))


if __name__ == "__main__":
    unittest.main()
