"""Permanent adversarial security regression suite across HTTP, identity, policy, media, variants, and SQLite."""

from concurrent.futures import ThreadPoolExecutor
import gzip
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from urllib.parse import urlencode
import zlib

from local_http import BINARY, Reply, local_server


def png_chunk(kind: bytes, data: bytes) -> bytes:
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def make_png(width: int = 8, height: int = 8) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    row = b"\x00" + (b"\xb4\x28\x3c" * width)
    idat = zlib.compress(row * height)
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")


def make_bomb_png(width: int, height: int) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\x00\x00\x00")
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")


def make_animated_webp_frame_bomb() -> bytes:
    """16x16 animated WebP canvas whose ANMF frame embeds a 9000x9000 VP8L header."""
    vp8l = b"\x2f" + struct.pack("<I", 8999 | (8999 << 14)) + (b"\x00" * 8)
    anmf = (
        b"\x00\x00\x00\x00\x00\x00"  # x=0, y=0
        + b"\x0f\x00\x00\x0f\x00\x00"  # frame_w=16, frame_h=16
        + b"\x0a\x00\x00\x00"  # duration=10, flags=0
        + b"VP8L" + struct.pack("<I", len(vp8l)) + vp8l
        + (b"\x00" if len(vp8l) % 2 else b"")
    )
    body = (
        b"WEBP"
        + b"VP8X" + struct.pack("<I", 10) + b"\x02\x00\x00\x00\x0f\x00\x00\x0f\x00\x00"
        + b"ANIM" + struct.pack("<I", 6) + b"\x00\x00\x00\x00\x00\x00"
        + b"ANMF" + struct.pack("<I", len(anmf)) + anmf
        + (b"\x00" if len(anmf) % 2 else b"")
    )
    return b"RIFF" + struct.pack("<I", len(body)) + body


def make_progressive_jpeg_scan_bomb(scan_count: int = 70) -> bytes:
    """Valid 8x8 grayscale progressive JPEG with excessive SOS scans."""
    out = bytearray()
    out += b"\xff\xd8"  # SOI
    out += b"\xff\xdb\x00\x43\x00" + (b"\x01" * 64)  # DQT
    out += b"\xff\xc2\x00\x0b\x08\x00\x08\x00\x08\x01\x01\x11\x00"  # SOF2 8x8
    out += b"\xff\xc4\x00\x14\x00\x01" + (b"\x00" * 15) + b"\x00"  # DHT DC
    out += b"\xff\xc4\x00\x14\x10\x01" + (b"\x00" * 15) + b"\x00"  # DHT AC
    out += b"\xff\xda\x00\x08\x01\x01\x00\x00\x00\x00\x00"  # DC scan
    for _ in range(1, scan_count):
        out += b"\xff\xda\x00\x08\x01\x01\x00\x01\x3f\x00\x00"  # AC scan
    out += b"\xff\xd9"  # EOI
    return bytes(out)


class SecurityAudit(unittest.TestCase):
    def cli(self, db: Path, media: Path, *args: str, check: bool = True):
        env = dict(os.environ, SANGUINE_DB_PATH=str(db), SANGUINE_MEDIA_DIR=str(media))
        res = subprocess.run([BINARY, *args], env=env, capture_output=True, text=True)
        if check and res.returncode != 0:
            raise AssertionError(f"CLI {args} failed ({res.returncode}): {res.stderr}")
        return res

    def setup_space(self, db: Path, media: Path, admin_name: str = "Admin"):
        space = self.cli(db, media, "identity", "create-space", "--locale", "en").stdout.strip()
        admin = self.cli(db, media, "identity", "provision", "--space", space, "--kind", "user", "--name", admin_name).stdout.strip()
        self.cli(db, media, "identity", "first-admin", "--space", space, "--principal", admin)
        return space, admin

    def issue(self, db: Path, media: Path, space: str, principal: str, scope: str = "manage", ttl: int = 300) -> dict:
        out = self.cli(
            db, media, "identity", "issue", "--space", space, "--principal", principal, "--scope", scope, "--ttl", str(ttl),
        ).stdout
        return json.loads(out)

    def test_http_framing_duplicate_headers_origin_and_method_confusion(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "sec.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")
            space, admin = self.setup_space(db, media)
            cred = self.issue(db, media, space, admin)

            with local_server(database=db, media_dir=media, timeout_ms=2000) as srv:
                auth = {"Authorization": f"Bearer {cred['token']}"}
                folder = srv.request(
                    "POST", "/v1/manage/folders", json.dumps({"name": "F1", "parent_id": None}).encode(),
                    {**auth, "Content-Type": "application/json"},
                )
                self.assertEqual(folder.status, 201)
                fid = folder.json()["id"]

                up = srv.request(
                    "POST", f"/v1/manage/assets?{urlencode({'folder_id': fid, 'filename': 'a.png'})}",
                    make_png(), {**auth, "Content-Type": "image/png"},
                )
                self.assertEqual(up.status, 201)
                aid = up.json()["id"]

                # Duplicate Content-Type rejected on JSON route and streaming upload route (F4).
                dup_json = srv.raw(
                    f"POST /v1/manage/folders HTTP/1.1\r\nHost: localhost\r\n"
                    f"Authorization: Bearer {cred['token']}\r\n"
                    f"Content-Type: application/json\r\nContent-Type: text/html\r\n"
                    f"Content-Length: 2\r\n\r\n{{}}".encode(),
                    method="POST",
                )
                self.assertEqual(dup_json.status, 400)
                self.assertEqual(dup_json.json()["error"]["code"], "bad_request")

                dup_upload = srv.raw(
                    f"POST /v1/manage/assets?folder_id={fid}&filename=b.png HTTP/1.1\r\nHost: localhost\r\n"
                    f"Authorization: Bearer {cred['token']}\r\n"
                    f"Content-Type: image/png\r\nContent-Type: image/svg+xml\r\n"
                    f"Content-Length: 4\r\n\r\ntest".encode(),
                    method="POST",
                )
                self.assertEqual(dup_upload.status, 400)
                self.assertEqual(dup_upload.json()["error"]["code"], "bad_request")

                # Duplicate Authorization header rejected with 401 + WWW-Authenticate even when first is valid.
                dup_auth = srv.raw(
                    f"GET /v1/manage/me HTTP/1.1\r\nHost: localhost\r\n"
                    f"Authorization: Bearer {cred['token']}\r\n"
                    f"Authorization: Bearer {'0' * 64}\r\n\r\n".encode(),
                )
                self.assertEqual(dup_auth.status, 401)
                self.assertEqual(dup_auth.headers.get("WWW-Authenticate"), "Bearer")

                # Origin header rejected on every route family including upload & variants.
                for method, path, body, ctype in [
                    ("GET", "/v1/health", None, None),
                    ("GET", "/v1/manage/me", None, None),
                    ("POST", "/v1/manage/policy/directory", b"{}", "application/json"),
                    ("GET", "/v1/manage/folders", None, None),
                    ("POST", f"/v1/manage/assets?folder_id={fid}&filename=o.png", make_png(), "image/png"),
                    ("GET", f"/v1/manage/assets/{aid}/content", None, None),
                    ("GET", f"/v1/manage/assets/{aid}/variants/thumb", None, None),
                ]:
                    hdrs = {**auth, "Origin": "https://evil.invalid"}
                    if ctype:
                        hdrs["Content-Type"] = ctype
                    r = srv.request(method, path, body, hdrs)
                    self.assertEqual(r.status, 403, f"Origin must be denied on {method} {path}")
                    self.assertEqual(r.json()["error"]["code"], "origin_denied")

                # Content-Encoding rejected on upload too.
                ce = srv.request(
                    "POST", f"/v1/manage/assets?folder_id={fid}&filename=ce.png",
                    make_png(), {**auth, "Content-Type": "image/png", "Content-Encoding": "gzip"},
                )
                self.assertEqual(ce.status, 415)

                # Method confusion: PUT/DELETE/TRACE rejected cleanly.
                for meth in ("PUT", "DELETE"):
                    r = srv.request(meth, f"/v1/manage/assets/{aid}", None, auth)
                    self.assertEqual(r.status, 405)
                tr = srv.raw(b"TRACE /v1/health HTTP/1.1\r\nHost: localhost\r\n\r\n", method="TRACE")
                self.assertIn(tr.status, (405, 501))

                # Abrupt client socket reset before sending bytes does not kill server.
                for _ in range(5):
                    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                    s.connect((srv.host, srv.port))
                    s.close()
                self.assertEqual(srv.request("GET", "/v1/health").status, 200)

    def test_credentials_rate_limit_lifecycle_and_zero_leakage(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "creds.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")
            space, admin = self.setup_space(db, media)
            other = self.cli(db, media, "identity", "provision", "--space", space, "--kind", "user", "--name", "Bob").stdout.strip()
            admin_cred = self.issue(db, media, space, admin)
            revoked_cred = self.issue(db, media, space, admin)
            short_cred = self.issue(db, media, space, admin, ttl=1)
            disabled_cred = self.issue(db, media, space, other)
            bad_tokens = [f"{i:064x}" for i in range(1, 10)]

            with local_server(database=db, media_dir=media, timeout_ms=2000) as srv:
                auth_ok = {"Authorization": f"Bearer {admin_cred['token']}"}
                fid = srv.request(
                    "POST", "/v1/manage/folders", json.dumps({"name": "Docs", "parent_id": None}).encode(),
                    {**auth_ok, "Content-Type": "application/json"},
                ).json()["id"]
                aid = srv.request(
                    "POST", f"/v1/manage/assets?{urlencode({'folder_id': fid, 'filename': 'img.png'})}",
                    make_png(), {**auth_ok, "Content-Type": "image/png"},
                ).json()["id"]

                # Revoke, expire, and disable credentials.
                self.cli(db, media, "identity", "revoke", "--space", space, "--credential", revoked_cred["credential_id"])
                self.cli(db, media, "identity", "disable", "--space", space, "--principal", other)
                time.sleep(1.1)

                # Every inactive credential must be rejected with 401 + WWW-Authenticate on all routes.
                routes = [
                    ("GET", "/v1/manage/me", None, None),
                    ("GET", "/v1/manage/spaces", None, None),
                    ("POST", "/v1/manage/policy/directory", json.dumps({"scope": {"kind": "space", "id": space}, "limit": 10, "offset": 0}).encode(), "application/json"),
                    ("GET", "/v1/manage/folders", None, None),
                    ("GET", f"/v1/manage/assets/{aid}", None, None),
                    ("GET", f"/v1/manage/assets/{aid}/content", None, None),
                    ("GET", f"/v1/manage/assets/{aid}/variants", None, None),
                    ("GET", f"/v1/manage/assets/{aid}/variants/thumb", None, None),
                    ("POST", f"/v1/manage/assets?folder_id={fid}&filename=x.png", make_png(), "image/png"),
                ]

            inactive_tokens = (revoked_cred["token"], short_cred["token"], disabled_cred["token"])
            for batch in (routes[:6], routes[6:]):
                with local_server(database=db, media_dir=media, timeout_ms=2000) as srv_life:
                    for idx, (method, path, body, ctype) in enumerate(batch):
                        tok = inactive_tokens[idx % 3]
                        hdrs = {"Authorization": f"Bearer {tok}"}
                        if ctype:
                            hdrs["Content-Type"] = ctype
                        r = srv_life.request(method, path, body, hdrs)
                        self.assertEqual(r.status, 401, f"Expected 401 on {method} {path}")
                        self.assertEqual(r.headers.get("WWW-Authenticate"), "Bearer")
                        self.assertNotIn(tok, r.body.decode("utf-8", "ignore"))

            # Verify remaining routes + shared rate limiting across distinct bad tokens (JSON + upload).
            with local_server(database=db, media_dir=media, timeout_ms=2000) as srv_rl:
                for i in range(8):
                    if i % 2 == 0:
                        r = srv_rl.request("GET", "/v1/manage/me", headers={"Authorization": f"Bearer {bad_tokens[i]}"})
                    else:
                        r = srv_rl.request(
                            "POST", f"/v1/manage/assets?folder_id={fid}&filename=rl.png",
                            make_png(), {"Authorization": f"Bearer {bad_tokens[i]}", "Content-Type": "image/png"},
                        )
                    self.assertEqual(r.status, 401)
                    self.assertEqual(r.headers.get("WWW-Authenticate"), "Bearer")

                limited = srv_rl.request("GET", "/v1/manage/me", headers={"Authorization": f"Bearer {bad_tokens[8]}"})
                self.assertEqual(limited.status, 429)
                self.assertEqual(limited.headers.get("Retry-After"), "5")
                self.assertEqual(limited.json()["error"]["code"], "rate_limited")

                # Even the streaming upload path obeys the shared failure budget.
                limited_up = srv_rl.request(
                    "POST", f"/v1/manage/assets?folder_id={fid}&filename=rl2.png",
                    make_png(), {"Authorization": f"Bearer {admin_cred['token']}", "Content-Type": "image/png"},
                )
                self.assertEqual(limited_up.status, 429)
                self.assertEqual(limited_up.headers.get("Retry-After"), "5")

                # Zero token leakage in server logs or SQLite tables.
                logs = srv_rl.log.read_text()
                all_tokens = [admin_cred["token"], revoked_cred["token"], short_cred["token"], disabled_cred["token"], *bad_tokens]
                for tok in all_tokens:
                    self.assertNotIn(tok, logs)

            con = sqlite3.connect(db)
            try:
                dump = "\n".join(con.iterdump())
                for tok in all_tokens:
                    self.assertNotIn(tok, dump)
            finally:
                con.close()

    def test_cross_space_isolation_privilege_escalation_last_admin_and_enumeration(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "authz.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")

            space_a, admin_a = self.setup_space(db, media, "AdminA")
            delegate_a = self.cli(db, media, "identity", "provision", "--space", space_a, "--kind", "user", "--name", "DelegateA").stdout.strip()
            peer_a = self.cli(db, media, "identity", "provision", "--space", space_a, "--kind", "user", "--name", "PeerA").stdout.strip()
            disabled_a = self.cli(db, media, "identity", "provision", "--space", space_a, "--kind", "user", "--name", "DisabledA").stdout.strip()
            self.cli(db, media, "identity", "disable", "--space", space_a, "--principal", disabled_a)

            space_b, admin_b = self.setup_space(db, media, "AdminB")

            tok_a = self.issue(db, media, space_a, admin_a)["token"]
            tok_del = self.issue(db, media, space_a, delegate_a)["token"]
            tok_peer = self.issue(db, media, space_a, peer_a)["token"]
            tok_b = self.issue(db, media, space_b, admin_b)["token"]

            with local_server(database=db, media_dir=media, timeout_ms=2000) as srv:
                def call(tok, method, path, body=None, ctype="application/json"):
                    hdrs = {"Authorization": f"Bearer {tok}"}
                    if body is not None and ctype:
                        hdrs["Content-Type"] = ctype
                    data = json.dumps(body).encode() if isinstance(body, (dict, list)) else body
                    return srv.request(method, path, data, hdrs)

                folder_a = call(tok_a, "POST", "/v1/manage/folders", {"name": "VaultA", "parent_id": None}).json()["id"]
                asset_a = call(
                    tok_a, "POST", f"/v1/manage/assets?{urlencode({'folder_id': folder_a, 'filename': 'secret.png'})}",
                    make_png(), "image/png",
                ).json()["id"]

                # 1. Cross-Space ID probing & missing-vs-forbidden enumeration consistency.
                missing_id = "00000000-0000-4000-8000-000000000000"
                for probe_tok in (tok_b, tok_peer):
                    for path_tpl in (
                        "/v1/manage/assets/{id}",
                        "/v1/manage/assets/{id}/content",
                        "/v1/manage/assets/{id}/variants",
                        "/v1/manage/assets/{id}/variants/thumb",
                    ):
                        r_real = call(probe_tok, "GET", path_tpl.format(id=asset_a))
                        r_miss = call(probe_tok, "GET", path_tpl.format(id=missing_id))
                        self.assertEqual((r_real.status, r_real.json()), (404, {"error": {"code": "not_found", "path": ""}}))
                        self.assertEqual((r_miss.status, r_miss.json()), (404, {"error": {"code": "not_found", "path": ""}}))

                    f_real = call(probe_tok, "GET", f"/v1/manage/assets?folder_id={folder_a}")
                    f_miss = call(probe_tok, "GET", f"/v1/manage/assets?folder_id={missing_id}")
                    self.assertEqual((f_real.status, f_real.json()), (404, {"error": {"code": "not_found", "path": ""}}))
                    self.assertEqual((f_miss.status, f_miss.json()), (404, {"error": {"code": "not_found", "path": ""}}))

                # Space B admin probing Space A policy directory gets 403 (never Space A principals/grants).
                cross_dir = call(tok_b, "POST", "/v1/manage/policy/directory", {
                    "scope": {"kind": "space", "id": space_a}, "limit": 20, "offset": 0,
                })
                self.assertEqual(cross_dir.status, 403)
                self.assertNotIn(admin_a, cross_dir.body.decode())

                # 2. Delegation privilege escalation checks on folder_a.
                dir_a = call(tok_a, "POST", "/v1/manage/policy/directory", {
                    "scope": {"kind": "folder", "id": folder_a}, "limit": 20, "offset": 0,
                }).json()
                ver = dir_a["version"]
                # Grant DelegateA ONLY 'admin' (NOT 'media') on folder_a.
                res = call(tok_a, "POST", "/v1/manage/policy/grants", {
                    "scope": {"kind": "folder", "id": folder_a}, "version": ver, "add": True,
                    "value": {"subject": "principal", "id": delegate_a, "action": "admin"},
                })
                self.assertEqual(res.status, 200)
                ver = res.json()["version"]

                # DelegateA cannot escalate by granting 'media' (which it does not hold) to PeerA or self.
                for target_p in (peer_a, delegate_a):
                    esc = call(tok_del, "POST", "/v1/manage/policy/grants", {
                        "scope": {"kind": "folder", "id": folder_a}, "version": ver, "add": True,
                        "value": {"subject": "principal", "id": target_p, "action": "media"},
                    })
                    self.assertEqual(esc.status, 403)

                # DelegateA cannot grant 'admin' to self or add a disabled principal or foreign-Space principal.
                for bad_p, expected_status in [(delegate_a, 403), (disabled_a, 404), (admin_b, 404)]:
                    r = call(tok_del, "POST", "/v1/manage/policy/grants", {
                        "scope": {"kind": "folder", "id": folder_a}, "version": ver, "add": True,
                        "value": {"subject": "principal", "id": bad_p, "action": "admin"},
                    })
                    self.assertEqual(r.status, expected_status)

                # AdminA creates a group with 'media' on folder_a; DelegateA cannot add PeerA or self to it!
                grp = call(tok_a, "POST", "/v1/manage/policy/groups", {
                    "scope": {"kind": "folder", "id": folder_a}, "version": ver, "add": True, "value": "MediaOps",
                }).json()
                ver = grp["version"]
                gid = grp["id"]
                ver = call(tok_a, "POST", "/v1/manage/policy/grants", {
                    "scope": {"kind": "folder", "id": folder_a}, "version": ver, "add": True,
                    "value": {"subject": "group", "id": gid, "action": "media"},
                }).json()["version"]

                for target_p in (peer_a, delegate_a):
                    esc_mem = call(tok_del, "POST", "/v1/manage/policy/members", {
                        "scope": {"kind": "folder", "id": folder_a}, "version": ver, "add": True,
                        "value": {"group_id": gid, "principal_id": target_p},
                    })
                    self.assertEqual(esc_mem.status, 403)

                # 3. Last-admin invariant via HTTP revoke AND CLI disable.
                last_revoke = call(tok_a, "POST", "/v1/manage/policy/grants", {
                    "scope": {"kind": "space", "id": space_a}, "version": ver, "add": False,
                    "value": {"subject": "principal", "id": admin_a, "action": "admin"},
                })
                self.assertEqual(last_revoke.status, 409)
                self.assertEqual(last_revoke.json()["error"]["code"], "last_admin")

                cli_disable = self.cli(db, media, "identity", "disable", "--space", space_a, "--principal", admin_a, check=False)
                self.assertNotEqual(cli_disable.returncode, 0)
                self.assertEqual(call(tok_a, "GET", "/v1/manage/me").status, 200)

    def test_media_sniffing_traversal_mid_upload_revocation_orphan_cleanup_and_image_bombs(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "media_sec.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")
            space, admin = self.setup_space(db, media)
            cred_main = self.issue(db, media, space, admin)
            cred_stream = self.issue(db, media, space, admin)

            with local_server(database=db, media_dir=media, timeout_ms=4000) as srv:
                auth = {"Authorization": f"Bearer {cred_main['token']}"}
                fid = srv.request(
                    "POST", "/v1/manage/folders", json.dumps({"name": "Assets", "parent_id": None}).encode(),
                    {**auth, "Content-Type": "application/json"},
                ).json()["id"]

                # 1. Active content & magic-byte mismatch rejection with zero orphan files.
                for fname, ctype, payload in [
                    ("xss.svg", "image/svg+xml", b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
                    ("xss.html", "text/html", b"<!doctype html><script>alert(1)</script>"),
                    ("spoof.png", "image/png", b"<!doctype html><script>alert(1)</script>"),
                    ("pdf_as_png.png", "image/png", b"%PDF-1.7\n%%EOF\n"),
                    ("png_as_pdf.pdf", "application/pdf", make_png()),
                ]:
                    r = srv.request(
                        "POST", f"/v1/manage/assets?{urlencode({'folder_id': fid, 'filename': fname})}",
                        payload, {**auth, "Content-Type": ctype},
                    )
                    self.assertEqual(r.status, 415, f"Expected 415 for {fname} ({ctype})")

                blobs_dir = media / "blobs"
                tmp_dir = media / ".tmp"
                self.assertEqual(list(blobs_dir.iterdir()) if blobs_dir.exists() else [], [])
                self.assertEqual(list(tmp_dir.iterdir()) if tmp_dir.exists() else [], [])

                # 2. F1 Regression: credential revoked mid-upload MUST return 401 + WWW-Authenticate AND leave zero orphan blobs!
                png_body = make_png(64, 64)
                split = len(png_body) // 2
                head = (
                    f"POST /v1/manage/assets?{urlencode({'folder_id': fid, 'filename': 'orphan.png'})} HTTP/1.1\r\n"
                    f"Host: localhost\r\n"
                    f"Authorization: Bearer {cred_stream['token']}\r\n"
                    f"Content-Type: image/png\r\n"
                    f"Content-Length: {len(png_body)}\r\n\r\n"
                ).encode()
                with socket.create_connection((srv.host, srv.port), timeout=4) as sock:
                    sock.sendall(head + png_body[:split])
                    # Wait briefly until the server opens the temp file in .tmp/.
                    deadline = time.monotonic() + 2.0
                    while time.monotonic() < deadline and (not tmp_dir.exists() or not list(tmp_dir.iterdir())):
                        time.sleep(0.01)
                    # Revoke credential mid-stream before the body finishes!
                    self.cli(db, media, "identity", "revoke", "--space", space, "--credential", cred_stream["credential_id"])
                    sock.sendall(png_body[split:])
                    with http.client.HTTPResponse(sock, method="POST") as resp:
                        resp.begin()
                        status = resp.status
                        www_auth = resp.headers.get("WWW-Authenticate")
                        err_body = json.loads(resp.read().decode())
                self.assertEqual(status, 401)
                self.assertEqual(www_auth, "Bearer")
                self.assertEqual(err_body["error"]["code"], "unauthorized")
                self.assertEqual(list(blobs_dir.iterdir()) if blobs_dir.exists() else [], [], "Orphan blob leaked on mid-upload 401!")
                self.assertEqual(list(tmp_dir.iterdir()) if tmp_dir.exists() else [], [], "Orphan temp file leaked on mid-upload 401!")

                # 3. Filename traversal & Content-Disposition header injection defense.
                trav = srv.request(
                    "POST", f"/v1/manage/assets?{urlencode({'folder_id': fid, 'filename': '../../evil\"name;x.png'})}",
                    make_png(), {**auth, "Content-Type": "image/png"},
                )
                self.assertEqual(trav.status, 201)
                trav_asset = trav.json()
                self.assertNotIn("/", trav_asset["filename"])
                self.assertNotIn("..", trav_asset["filename"])
                self.assertNotIn('"', trav_asset["filename"])
                self.assertNotIn(";", trav_asset["filename"])

                dl = srv.request("GET", f"/v1/manage/assets/{trav_asset['id']}/content", headers=auth)
                self.assertEqual(dl.status, 200)
                self.assertEqual(dl.headers.get("Cache-Control"), "private, no-store")
                self.assertEqual(dl.headers.get("X-Content-Type-Options"), "nosniff")
                self.assertTrue(dl.headers.get("Content-Disposition", "").startswith('attachment; filename="'))

                # 4. F3 Regression: image decompression bombs, animated WebP ANMF frame bomb, and progressive JPEG scan bomb -> 422!
                for label, ctype, payload in [
                    ("png_wide_bomb.png", "image/png", make_bomb_png(9000, 100)),
                    ("png_pixel_bomb.png", "image/png", make_bomb_png(6000, 6000)),
                    ("webp_anmf_bomb.webp", "image/webp", make_animated_webp_frame_bomb()),
                    ("jpeg_scan_bomb.jpg", "image/jpeg", make_progressive_jpeg_scan_bomb(70)),
                ]:
                    up_b = srv.request(
                        "POST", f"/v1/manage/assets?{urlencode({'folder_id': fid, 'filename': label})}",
                        payload, {**auth, "Content-Type": ctype},
                    )
                    self.assertEqual(up_b.status, 201, f"Upload failed for fixture {label}: {up_b.body}")
                    bid = up_b.json()["id"]
                    var_res = srv.request("GET", f"/v1/manage/assets/{bid}/variants/thumb", headers=auth)
                    self.assertEqual(var_res.status, 422, f"Expected 422 for bomb {label}, got {var_res.status}: {var_res.body}")
                    self.assertEqual(var_res.json()["error"]["code"], "unprocessable_entity")

    def test_concurrent_reads_and_writes_zero_sqlite_lock_errors(self):
        """F5 Regression: parallel RO + RW HTTP requests never trigger SQLITE_IOERR_LOCK (HTTP 500)."""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "conc_http.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")
            space, admin = self.setup_space(db, media)
            tok = self.issue(db, media, space, admin)["token"]

            with local_server(database=db, media_dir=media, timeout_ms=4000) as srv:
                auth = {"Authorization": f"Bearer {tok}"}
                fid = srv.request(
                    "POST", "/v1/manage/folders", json.dumps({"name": "Shared", "parent_id": None}).encode(),
                    {**auth, "Content-Type": "application/json"},
                ).json()["id"]
                png = make_png(16, 16)
                aid = srv.request(
                    "POST", f"/v1/manage/assets?{urlencode({'folder_id': fid, 'filename': 'seed.png'})}",
                    png, {**auth, "Content-Type": "image/png"},
                ).json()["id"]

                def worker(idx: int):
                    statuses = []
                    for step in range(4):
                        if idx % 3 == 0:
                            r = srv.request(
                                "POST", "/v1/manage/folders",
                                json.dumps({"name": f"W{idx}-{step}", "parent_id": fid}).encode(),
                                {**auth, "Content-Type": "application/json"},
                            )
                        elif idx % 3 == 1:
                            r = srv.request("GET", f"/v1/manage/assets?folder_id={fid}", headers=auth)
                        else:
                            r = srv.request(
                                "POST", "/v1/manage/policy/directory",
                                json.dumps({"scope": {"kind": "space", "id": space}, "limit": 50, "offset": 0}).encode(),
                                {**auth, "Content-Type": "application/json"},
                            )
                        statuses.append(r.status)
                        # Also interleave binary content reads.
                        dl = srv.request("GET", f"/v1/manage/assets/{aid}/content", headers=auth)
                        statuses.append(dl.status)
                    return statuses

                with ThreadPoolExecutor(max_workers=12) as pool:
                    all_statuses = [s for batch in pool.map(worker, range(12)) for s in batch]

                self.assertTrue(all(s in (200, 201) for s in all_statuses), f"Unexpected statuses under concurrency: {set(all_statuses)}")

    def test_delivery_search_locales_media_and_etag_cross_feature_isolation(self):
        """Cross-feature isolation across delivery, browse/resolve, expand, search, locales, media variants, and ETag/304."""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "delivery_sec.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")

            space_a, admin_a = self.setup_space(db, media, "AdminA")
            svc_del_a = self.cli(db, media, "identity", "provision", "--space", space_a, "--kind", "service", "--name", "del-a").stdout.strip()
            space_b, admin_b = self.setup_space(db, media, "AdminB")
            svc_del_b = self.cli(db, media, "identity", "provision", "--space", space_b, "--kind", "service", "--name", "del-b").stdout.strip()

            tok_admin_a = self.issue(db, media, space_a, admin_a, "manage")["token"]
            cred_del_a = self.issue(db, media, space_a, svc_del_a, "delivery")
            tok_del_a = cred_del_a["token"]
            tok_del_b = self.issue(db, media, space_b, svc_del_b, "delivery")["token"]

            with local_server(database=db, media_dir=media, timeout_ms=4000) as srv:
                def mreq(tok, method, path, body=None, ctype="application/json", extra=None):
                    hdrs = {"Authorization": f"Bearer {tok}"}
                    if body is not None and ctype:
                        hdrs["Content-Type"] = ctype
                    if extra:
                        hdrs.update(extra)
                    data = json.dumps(body).encode() if isinstance(body, (dict, list)) else body
                    return srv.request(method, path, data, hdrs)

                # Enable 'fr' locale in Space A.
                locs = mreq(tok_admin_a, "GET", "/v1/manage/locales").json()
                r_loc = mreq(tok_admin_a, "PUT", "/v1/manage/locales", {
                    "expected_version": locs["version"],
                    "locales": [
                        {"locale_code": "en", "label": "English", "is_default": True, "enabled": True, "fallback_locale_code": None},
                        {"locale_code": "fr", "label": "French", "is_default": False, "enabled": True, "fallback_locale_code": "en"},
                    ],
                })
                self.assertEqual(r_loc.status, 200, r_loc.body)

                # Upload & release two PNG assets: one for live article, one for draft/disabled-locale/private checks.
                folder_a = mreq(tok_admin_a, "POST", "/v1/manage/folders", {"name": "Public", "parent_id": None}).json()["id"]
                def upload_released(name):
                    up = mreq(tok_admin_a, "POST", f"/v1/manage/assets?{urlencode({'folder_id': folder_a, 'filename': name})}",
                              make_png(16, 16), "image/png").json()
                    rel = mreq(tok_admin_a, "PATCH", f"/v1/manage/assets/{up['id']}", {
                        "version": up["version"], "public_release": True,
                    })
                    self.assertEqual(rel.status, 200, rel.body)
                    return rel.json()

                asset_live = upload_released("live.png")
                asset_draft_only = upload_released("draft-only.png")
                asset_fr_only = upload_released("fr-only.png")

                # Create parent branch, child target, linked_article holding ref_card -> child, rich_article with asset, and draft-only entry.
                branch = mreq(tok_admin_a, "POST", "/v1/manage/entries", {
                    "type_key": "index", "slug": "branch", "title": "Branch", "content": {"title": "Branch"},
                }).json()
                branch = mreq(tok_admin_a, "POST", f"/v1/manage/entries/{branch['id']}/publish", {
                    "expected_version": branch["version"], "revision_id": branch["draft_revision_id"],
                }).json()

                child = mreq(tok_admin_a, "POST", "/v1/manage/entries", {
                    "parent_id": branch["id"], "type_key": "article", "slug": "leaf", "title": "Leaf Guide",
                    "content": {
                        "title": "Leaf Guide", "reading_minutes": 3, "featured": False,
                        "category": "guide", "internal_notes": "PRIVATE_NOTE_NEVER_LEAK",
                        "author": {"name": "Ada"},
                    },
                }).json()
                child = mreq(tok_admin_a, "POST", f"/v1/manage/entries/{child['id']}/publish", {
                    "expected_version": child["version"], "revision_id": child["draft_revision_id"],
                }).json()

                holder = mreq(tok_admin_a, "POST", "/v1/manage/entries", {
                    "type_key": "linked_article", "slug": "holder", "title": "Holder",
                    "content": {
                        "title": "Holder",
                        "sections": [{
                            "id": "card1",
                            "kind": "ref_card",
                            "value": {
                                "entry": child["id"],
                                "summary": {"version": 1, "blocks": [{"type": "paragraph", "children": [{"type": "text", "text": "droppedcardsnippettoken"}]}]},
                            },
                        }],
                    },
                }).json()
                holder = mreq(tok_admin_a, "POST", f"/v1/manage/entries/{holder['id']}/publish", {
                    "expected_version": holder["version"], "revision_id": holder["draft_revision_id"],
                }).json()

                rich_live = mreq(tok_admin_a, "POST", "/v1/manage/entries", {
                    "type_key": "rich_article", "slug": "media-story", "title": "Media Story",
                    "content": {"title": "Media Story", "body": {"version": 1, "blocks": [{"type": "image", "asset_id": asset_live["id"]}]}},
                }).json()
                rich_live = mreq(tok_admin_a, "POST", f"/v1/manage/entries/{rich_live['id']}/publish", {
                    "expected_version": rich_live["version"], "revision_id": rich_live["draft_revision_id"],
                }).json()

                # Unpublished draft referencing asset_draft_only.
                draft_entry = mreq(tok_admin_a, "POST", "/v1/manage/entries", {
                    "type_key": "rich_article", "slug": "secret-draft", "title": "Secret Draft",
                    "content": {"title": "Secret Draft", "body": {"version": 1, "blocks": [{"type": "image", "asset_id": asset_draft_only["id"]}]}},
                }).json()

                # French translation referencing asset_fr_only.
                fr_entry = mreq(tok_admin_a, "POST", f"/v1/manage/entries/{rich_live['id']}/translations", {
                    "locale_code": "fr", "expected_version": rich_live["version"],
                }).json()
                fr_entry = mreq(tok_admin_a, "PUT", f"/v1/manage/entries/{fr_entry['id']}/draft", {
                    "expected_version": fr_entry["version"], "title": "Histoire Francaise",
                    "content": {"title": "Histoire Francaise", "body": {"version": 1, "blocks": [{"type": "image", "asset_id": asset_fr_only["id"]}]}},
                }).json()
                fr_entry = mreq(tok_admin_a, "POST", f"/v1/manage/entries/{fr_entry['id']}/publish", {
                    "expected_version": fr_entry["version"], "revision_id": fr_entry["draft_revision_id"],
                }).json()

                # 1. Verify search finds ref_card summary before restriction, and omits it immediately after ancestor restriction & rebuild.
                s_before = mreq(tok_del_a, "GET", "/v1/delivery/search?q=droppedcardsnippettoken")
                self.assertEqual(s_before.status, 200)
                self.assertEqual([i["id"] for i in s_before.json()["items"]], [holder["id"]])

                # Capture valid ETags for holder (?expand=1), rich_live, asset_live, and variant thumb before mutations.
                d_holder = mreq(tok_del_a, "GET", f"/v1/delivery/entries/{holder['id']}?expand=1")
                self.assertEqual(d_holder.status, 200)
                self.assertIn(child["id"], d_holder.json()["included"])
                self.assertNotIn("PRIVATE_NOTE_NEVER_LEAK", d_holder.body.decode())
                etag_holder = d_holder.headers["ETag"]
                self.assertEqual(d_holder.headers.get("Vary"), "Authorization")
                self.assertEqual(d_holder.headers.get("X-Content-Type-Options"), "nosniff")

                d_asset = mreq(tok_del_a, "GET", f"/v1/delivery/assets/{asset_live['id']}")
                self.assertEqual(d_asset.status, 200)
                etag_asset = d_asset.headers["ETag"]
                d_var = mreq(tok_del_a, "GET", f"/v1/delivery/assets/{asset_live['id']}/variants/thumb")
                self.assertEqual(d_var.status, 200)
                etag_var = d_var.headers["ETag"]

                # Valid If-None-Match returns 304 for legitimate Space A delivery token.
                for path, tag in [
                    (f"/v1/delivery/entries/{holder['id']}?expand=1", etag_holder),
                    (f"/v1/delivery/assets/{asset_live['id']}", etag_asset),
                    (f"/v1/delivery/assets/{asset_live['id']}/variants/thumb", etag_var),
                ]:
                    r304 = mreq(tok_del_a, "GET", path, extra={"If-None-Match": tag})
                    self.assertEqual(r304.status, 304, f"Expected 304 for {path}")
                    self.assertEqual(r304.headers.get("Vary"), "Authorization")

                # Cross-Space token sending Space A's valid ETag MUST get 404 (never 304!).
                missing_id = "00000000-0000-4000-8000-000000000000"
                for path, tag in [
                    (f"/v1/delivery/entries/{holder['id']}?expand=1", etag_holder),
                    (f"/v1/delivery/assets/{asset_live['id']}", etag_asset),
                    (f"/v1/delivery/assets/{asset_live['id']}/variants/thumb", etag_var),
                ]:
                    cross = mreq(tok_del_b, "GET", path, extra={"If-None-Match": tag})
                    self.assertEqual((cross.status, cross.json()), (404, {"error": {"code": "not_found", "path": ""}}))
                    self.assertEqual(cross.headers.get("Cache-Control"), "private, no-store")

                # Draft-only entry and draft-only asset return identical 404 as missing IDs.
                for real_p, miss_p in [
                    (f"/v1/delivery/entries/{draft_entry['id']}", f"/v1/delivery/entries/{missing_id}"),
                    (f"/v1/delivery/assets/{asset_draft_only['id']}", f"/v1/delivery/assets/{missing_id}"),
                    (f"/v1/delivery/assets/{asset_draft_only['id']}/variants/thumb", f"/v1/delivery/assets/{missing_id}/variants/thumb"),
                ]:
                    r_real = mreq(tok_del_a, "GET", real_p)
                    r_miss = mreq(tok_del_a, "GET", miss_p)
                    self.assertEqual((r_real.status, r_real.json()), (404, {"error": {"code": "not_found", "path": ""}}))
                    self.assertEqual((r_miss.status, r_miss.json()), (404, {"error": {"code": "not_found", "path": ""}}))

                # Restrict branch ancestor directly in SQLite (or via API) -> child & dropped ref_card disappear from delivery, expand, ETag, AND search!
                con = sqlite3.connect(db)
                try:
                    con.execute("UPDATE entries SET restricted=1 WHERE space_id=? AND id=?", (space_a, branch["id"]))
                    con.commit()
                finally:
                    con.close()
                # Run search rebuild and verify dropped ref_card text is NOT indexed.
                self.cli(db, media, "search", "rebuild", "--space", space_a)
                s_after = mreq(tok_del_a, "GET", "/v1/delivery/search?q=droppedcardsnippettoken")
                self.assertEqual(s_after.status, 200)
                self.assertEqual(s_after.json(), {"items": [], "next_cursor": None})

                # Stale ETag on holder?expand=1 now returns 200 with a NEW ETag and empty included (not 304!).
                d_holder_after = mreq(tok_del_a, "GET", f"/v1/delivery/entries/{holder['id']}?expand=1", extra={"If-None-Match": etag_holder})
                self.assertEqual(d_holder_after.status, 200)
                self.assertNotEqual(d_holder_after.headers["ETag"], etag_holder)
                self.assertEqual(d_holder_after.json()["included"], {})
                self.assertNotIn(child["id"], d_holder_after.body.decode())

                # Restricted child with stale ETag or * returns 404 (never 304!).
                self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/entries/{child['id']}", extra={"If-None-Match": "*"}).status, 404)

                # Disable 'fr' locale -> fr asset, fr variant, and fr search immediately become invisible (404 / omitted)!
                self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/assets/{asset_fr_only['id']}").status, 200)
                locs2 = mreq(tok_admin_a, "GET", "/v1/manage/locales").json()
                self.assertEqual(mreq(tok_admin_a, "PUT", "/v1/manage/locales", {
                    "expected_version": locs2["version"],
                    "locales": [
                        {"locale_code": "en", "label": "English", "is_default": True, "enabled": True, "fallback_locale_code": None},
                        {"locale_code": "fr", "label": "French", "is_default": False, "enabled": False, "fallback_locale_code": "en"},
                    ],
                }).status, 200)
                self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/assets/{asset_fr_only['id']}").status, 404)
                self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/assets/{asset_fr_only['id']}/variants/thumb").status, 404)
                self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/entries/{fr_entry['id']}").status, 404)
                self.assertEqual(mreq(tok_del_a, "GET", "/v1/delivery/search?q=Francaise").json(), {"items": [], "next_cursor": None})

                # Un-releasing asset_live invalidates stale ETag / * -> 404 (never 304!).
                self.assertEqual(mreq(tok_admin_a, "PATCH", f"/v1/manage/assets/{asset_live['id']}", {
                    "version": asset_live["version"], "public_release": False,
                }).status, 200)
                for tag in (etag_asset, f"W/{etag_asset}", "*"):
                    self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/assets/{asset_live['id']}", extra={"If-None-Match": tag}).status, 404)
                    self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/assets/{asset_live['id']}/variants/thumb", extra={"If-None-Match": etag_var}).status, 404)

                # Withdrawing holder invalidates stale ETag -> 404 (never 304!).
                self.assertEqual(mreq(tok_admin_a, "POST", f"/v1/manage/entries/{holder['id']}/withdraw", {
                    "expected_version": holder["version"], "revision_id": holder["published_revision_id"],
                }).status, 200)
                self.assertEqual(mreq(tok_del_a, "GET", f"/v1/delivery/entries/{holder['id']}", extra={"If-None-Match": d_holder_after.headers["ETag"]}).status, 404)

                # Revoking delivery credential rejects stale If-None-Match with 401 + WWW-Authenticate (never 304!).
                self.cli(db, media, "identity", "revoke", "--space", space_a, "--credential", cred_del_a["credential_id"])
                rev_res = mreq(tok_del_a, "GET", f"/v1/delivery/entries/{rich_live['id']}", extra={"If-None-Match": "*"})
                self.assertEqual(rev_res.status, 401)
                self.assertEqual(rev_res.headers.get("WWW-Authenticate"), "Bearer")

    def test_external_boundary_scope_disjointness_origin_and_headers(self):
        """Re-verify 09b/27b transport, Origin, scope separation, and header invariants across all newer routes."""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "boundary_sec.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")

            space, admin = self.setup_space(db, media)
            svc_del = self.cli(db, media, "identity", "provision", "--space", space, "--kind", "service", "--name", "del").stdout.strip()
            svc_prev = self.cli(db, media, "identity", "provision", "--space", space, "--kind", "service", "--name", "prev").stdout.strip()

            tok_manage = self.issue(db, media, space, admin, "manage")["token"]
            tok_ident = self.issue(db, media, space, admin, "identity")["token"]
            tok_del = self.issue(db, media, space, svc_del, "delivery")["token"]
            tok_prev = self.issue(db, media, space, svc_prev, "preview")["token"]

            audiences_env = json.dumps([{
                "space_id": space, "audience": "web", "principal_id": svc_prev,
                "handoff_url": "https://preview.example.com/handoff",
            }])

            with local_server(database=db, media_dir=media, timeout_ms=4000, extra_env={"SANGUINE_PREVIEW_AUDIENCES": audiences_env}) as srv:
                def req(tok, method, path, body=None, ctype=None, extra=None):
                    hdrs = {"Authorization": f"Bearer {tok}"}
                    if ctype:
                        hdrs["Content-Type"] = ctype
                    if extra:
                        hdrs.update(extra)
                    return srv.request(method, path, body, hdrs)

                folder = req(tok_manage, "POST", "/v1/manage/folders", json.dumps({"name": "F", "parent_id": None}).encode(), "application/json").json()["id"]
                asset = req(tok_manage, "POST", f"/v1/manage/assets?{urlencode({'folder_id': folder, 'filename': 'a.png'})}", make_png(), "image/png").json()
                req(tok_manage, "PATCH", f"/v1/manage/assets/{asset['id']}", json.dumps({"version": asset["version"], "public_release": True}).encode(), "application/json")
                entry = req(tok_manage, "POST", "/v1/manage/entries", json.dumps({
                    "type_key": "rich_article", "slug": "p", "title": "P",
                    "content": {"title": "P", "body": {"version": 1, "blocks": [{"type": "image", "asset_id": asset["id"]}]}},
                }).encode(), "application/json").json()
                entry = req(tok_manage, "POST", f"/v1/manage/entries/{entry['id']}/publish", json.dumps({
                    "expected_version": entry["version"], "revision_id": entry["draft_revision_id"],
                }).encode(), "application/json").json()

                delivery_routes = [
                    f"/v1/delivery/entries/{entry['id']}",
                    "/v1/delivery/entries",
                    "/v1/delivery/resolve?path=/p",
                    "/v1/delivery/search?q=P",
                    f"/v1/delivery/assets/{asset['id']}",
                    f"/v1/delivery/assets/{asset['id']}/variants/thumb",
                ]
                manage_new_routes = [
                    ("GET", "/v1/manage/locales", None, None),
                    ("GET", f"/v1/manage/entries/{entry['id']}/translations", None, None),
                    ("GET", f"/v1/manage/entries/{entry['id']}/preview-destinations", None, None),
                    ("POST", f"/v1/manage/entries/{entry['id']}/previews", json.dumps({"revision_id": entry["draft_revision_id"], "audience": "web"}).encode(), "application/json"),
                    ("GET", f"/v1/manage/assets/{asset['id']}/usage", None, None),
                ]

                # 1. Origin header denied across ALL delivery, preview, locale, translation, and asset-usage routes.
                for p in delivery_routes:
                    r = req(tok_del, "GET", p, extra={"Origin": "https://evil.invalid"})
                    self.assertEqual((r.status, r.json()["error"]["code"]), (403, "origin_denied"), p)
                for m, p, b, ct in manage_new_routes:
                    r = req(tok_manage, m, p, b, ct, extra={"Origin": "https://evil.invalid"})
                    self.assertEqual((r.status, r.json()["error"]["code"]), (403, "origin_denied"), p)
                r_prev_orig = req(tok_prev, "POST", "/v1/preview/exchange", b'{"secret":"x"}', "application/json", extra={"Origin": "https://evil.invalid"})
                self.assertEqual((r_prev_orig.status, r_prev_orig.json()["error"]["code"]), (403, "origin_denied"))

                # 2. Scope disjointness matrix:
                # - manage, identity, preview tokens -> 403 on all 6 delivery routes.
                for bad_tok in (tok_manage, tok_ident, tok_prev):
                    for p in delivery_routes:
                        r = req(bad_tok, "GET", p)
                        self.assertEqual(r.status, 403, f"Expected 403 on {p}")
                        self.assertEqual(r.headers.get("Cache-Control"), "private, no-store")
                # - delivery & preview tokens -> 403 on all newer manage routes AND streaming asset upload.
                for bad_tok in (tok_del, tok_prev):
                    for m, p, b, ct in manage_new_routes:
                        r = req(bad_tok, m, p, b, ct)
                        self.assertEqual(r.status, 403, f"Expected 403 on {m} {p}")
                    r_up = req(bad_tok, "POST", f"/v1/manage/assets?{urlencode({'folder_id': folder, 'filename': 'x.png'})}", make_png(), "image/png")
                    self.assertEqual(r_up.status, 403)
                # - manage, identity, delivery tokens -> 403 on /v1/preview/exchange.
                for bad_tok in (tok_manage, tok_ident, tok_del):
                    r = req(bad_tok, "POST", "/v1/preview/exchange", b'{"secret":"0000"}', "application/json")
                    self.assertEqual(r.status, 403)

                # 3. Body on GET rejected (400/415) and defensive headers present on delivery & locale routes.
                for p in delivery_routes:
                    r_body = req(tok_del, "GET", p, b"{}", "application/json")
                    self.assertIn(r_body.status, (400, 415), p)
                    r_ok = req(tok_del, "GET", p)
                    self.assertEqual(r_ok.status, 200, p)
                    self.assertEqual(r_ok.headers.get("Vary"), "Authorization")
                    self.assertEqual(r_ok.headers.get("X-Content-Type-Options"), "nosniff")
                for p, expected_cc in [
                    ("/v1/manage/locales", "private, no-store"),
                    (f"/v1/manage/entries/{entry['id']}/translations", "private, no-store"),
                    (f"/v1/manage/entries/{entry['id']}/preview-destinations", "private, no-store"),
                    (f"/v1/manage/assets/{asset['id']}/usage", "no-store"),
                ]:
                    r_ok = req(tok_manage, "GET", p)
                    self.assertEqual(r_ok.status, 200, p)
                    self.assertEqual(r_ok.headers.get("Cache-Control"), expected_cc, p)
                    self.assertEqual(r_ok.headers.get("X-Content-Type-Options"), "nosniff")

    def test_preview_candidate_race_boundary_archive_and_secret_hygiene(self):
        """Concurrent candidate exchange race, 256 KiB cap, archive denial, allowlist startup rejection, and zero secret exposure."""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "prev_sec.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")

            space, admin = self.setup_space(db, media)
            svc_prev = self.cli(db, media, "identity", "provision", "--space", space, "--kind", "service", "--name", "prev-web").stdout.strip()
            tok_admin = self.issue(db, media, space, admin, "manage")["token"]
            tok_prev = self.issue(db, media, space, svc_prev, "preview")["token"]

            # 1. Startup rejects unsafe SANGUINE_PREVIEW_AUDIENCES handoff URLs.
            for bad_url in [
                "javascript:alert(1)",
                "data:text/html,<script>alert(1)</script>",
                "file:///etc/passwd",
                "https://user:pass@preview.example.com/handoff",
                "https://preview.example.com:0/handoff",
                "https://preview.example.com/handoff?x=1",
                "https://preview.example.com/handoff#frag",
            ]:
                bad_env = dict(os.environ, SANGUINE_DB_PATH=str(db), SANGUINE_MEDIA_DIR=str(media),
                               SANGUINE_LISTEN="127.0.0.1:0",
                               SANGUINE_PREVIEW_AUDIENCES=json.dumps([
                                   {"space_id": space, "audience": "web", "principal_id": svc_prev, "handoff_url": bad_url}
                               ]))
                res = subprocess.run([BINARY, "serve"], env=bad_env, capture_output=True, text=True, timeout=5)
                self.assertNotEqual(res.returncode, 0, f"Expected startup failure for unsafe handoff_url={bad_url}")

            good_aud = json.dumps([{
                "space_id": space, "audience": "web", "principal_id": svc_prev,
                "handoff_url": "https://preview.example.com/handoff",
            }])
            seen_secrets = []
            with local_server(database=db, media_dir=media, timeout_ms=4000, extra_env={"SANGUINE_PREVIEW_AUDIENCES": good_aud}) as srv:
                def call(tok, method, path, body=None):
                    hdrs = {"Authorization": f"Bearer {tok}"}
                    if body is not None:
                        hdrs["Content-Type"] = "application/json"
                    return srv.request(method, path, json.dumps(body).encode() if body is not None else None, hdrs)

                art = call(tok_admin, "POST", "/v1/manage/entries", {
                    "type_key": "article", "slug": "race-art", "title": "Base Title",
                    "content": {"title": "Base Title", "reading_minutes": 4, "featured": False, "category": "guide", "author": {"name": "Ada"}},
                }).json()

                # 2. 256 KiB candidate size cap rejected with 413.
                huge = call(tok_admin, "POST", f"/v1/manage/entries/{art['id']}/previews", {
                    "audience": "web",
                    "candidate": {
                        "base_revision_id": art["draft_revision_id"],
                        "expected_version": art["version"],
                        "title": "Huge",
                        "content": {"title": "Huge", "summary": "x" * 270000, "reading_minutes": 4, "featured": False, "category": "guide", "author": {"name": "Ada"}},
                    },
                })
                self.assertEqual(huge.status, 413)

                # 3. Concurrent 2-thread race on unsaved candidate exchange: strictly one 200 and one 404, snapshot deleted.
                cand_grant = call(tok_admin, "POST", f"/v1/manage/entries/{art['id']}/previews", {
                    "audience": "web",
                    "candidate": {
                        "base_revision_id": art["draft_revision_id"],
                        "expected_version": art["version"],
                        "title": "Race Unsaved",
                        "content": {"title": "Race Unsaved", "reading_minutes": 9, "featured": True, "category": "guide", "author": {"name": "Ada"}},
                    },
                })
                self.assertEqual(cand_grant.status, 201, cand_grant.body)
                secret = cand_grant.json()["secret"]
                seen_secrets.append(secret)

                barrier = threading.Barrier(2)
                def race_worker(_):
                    barrier.wait()
                    return call(tok_prev, "POST", "/v1/preview/exchange", {"secret": secret})

                with ThreadPoolExecutor(max_workers=2) as pool:
                    results = list(pool.map(race_worker, range(2)))
                statuses = sorted(r.status for r in results)
                self.assertEqual(statuses, [200, 404])
                winner = [r for r in results if r.status == 200][0]
                self.assertEqual(winner.json()["title"], "Race Unsaved")
                self.assertEqual(winner.headers.get("Cache-Control"), "private, no-store")

                # 4. Archiving an entry after candidate grant issuance denies exchange (404).
                arch_grant = call(tok_admin, "POST", f"/v1/manage/entries/{art['id']}/previews", {
                    "audience": "web",
                    "candidate": {
                        "base_revision_id": art["draft_revision_id"],
                        "expected_version": art["version"],
                        "title": "Before Archive",
                        "content": {"title": "Before Archive", "reading_minutes": 5, "featured": False, "category": "guide", "author": {"name": "Ada"}},
                    },
                }).json()
                seen_secrets.append(arch_grant["secret"])
                self.assertEqual(call(tok_admin, "POST", f"/v1/manage/entries/{art['id']}/archive", {
                    "expected_version": art["version"],
                }).status, 200)
                r_arch = call(tok_prev, "POST", "/v1/preview/exchange", {"secret": arch_grant["secret"]})
                self.assertEqual(r_arch.status, 404)

                logs = srv.log.read_text()
                for s in seen_secrets:
                    self.assertNotIn(s, logs)

            con = sqlite3.connect(db)
            try:
                dump = "\n".join(con.iterdump())
                for s in seen_secrets:
                    self.assertNotIn(s, dump)
                self.assertEqual(con.execute("SELECT COUNT(*) FROM preview_snapshots WHERE space_id=?", (space,)).fetchone()[0], 1)
            finally:
                con.close()

    def test_webhooks_and_recovery_end_to_end_security(self):
        """Webhook URL validation, oversized response cap, secret redaction, and backup/restore safety invariants."""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            db = root / "wh_rec.sqlite3"
            media = root / "media"
            self.cli(db, media, "migrate")

            space_a, admin_a = self.setup_space(db, media, "AdminA")
            space_b, admin_b = self.setup_space(db, media, "AdminB")
            tok_a = self.issue(db, media, space_a, admin_a, "manage")["token"]
            tok_b = self.issue(db, media, space_b, admin_b, "manage")["token"]
            svc_del_a = self.cli(db, media, "identity", "provision", "--space", space_a, "--kind", "service", "--name", "del-a").stdout.strip()
            tok_del_a = self.issue(db, media, space_a, svc_del_a, "delivery")["token"]

            # 1. CLI webhook destination validation blocks unsafe/private/trailing-dot/empty-port URLs.
            for bad_url, extra in [
                ("https://127.0.0.1./hook", []),
                ("https://169.254.169.254./latest/meta-data/", []),
                ("https://localhost./hook", []),
                ("https://[::ffff:127.0.0.1]/hook", []),
                ("http://127.0.0.1:/hook", ["--allow-loopback"]),
            ]:
                r = self.cli(db, media, "webhooks", "enable", "--space", space_a, "--id", "bad",
                             "--url", bad_url, "--secret-env", "SANGUINE_WEBHOOK_SEC", *extra, check=False)
                self.assertNotEqual(r.returncode, 0, f"Expected CLI rejection for {bad_url}")

            # 2. Local webhook receiver testing oversized (>64 KiB) response body cap + signing_unavailable secret redaction.
            oversized_hits = []
            class OversizedHandler(BaseHTTPRequestHandler):
                def do_POST(self):
                    length = int(self.headers.get("Content-Length", "0"))
                    _ = self.rfile.read(length)
                    oversized_hits.append(self.path)
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain")
                    self.end_headers()
                    try:
                        self.wfile.write(b"A" * (128 * 1024))
                        self.wfile.flush()
                    except BrokenPipeError:
                        pass
                def log_message(self, *_args):
                    pass

            httpd = HTTPServer(("127.0.0.1", 0), OversizedHandler)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                self.cli(db, media, "webhooks", "enable", "--space", space_a, "--id", "big",
                         "--url", f"http://127.0.0.1:{port}/hook", "--secret-env", "SANGUINE_WEBHOOK_SEC", "--allow-loopback")
                with local_server(database=db, media_dir=media, timeout_ms=4000) as srv:
                    # Draft save in Space A & publish in Space B must emit ZERO webhooks for Space A.
                    draft_a = srv.request("POST", "/v1/manage/entries", json.dumps({
                        "type_key": "index", "slug": "draft-a", "title": "Draft A", "content": {"title": "Draft A"},
                    }).encode(), {"Authorization": f"Bearer {tok_a}", "Content-Type": "application/json"}).json()
                    ent_b = srv.request("POST", "/v1/manage/entries", json.dumps({
                        "type_key": "index", "slug": "live-b", "title": "Live B", "content": {"title": "Live B"},
                    }).encode(), {"Authorization": f"Bearer {tok_b}", "Content-Type": "application/json"}).json()
                    srv.request("POST", f"/v1/manage/entries/{ent_b['id']}/publish", json.dumps({
                        "expected_version": ent_b["version"], "revision_id": ent_b["draft_revision_id"],
                    }).encode(), {"Authorization": f"Bearer {tok_b}", "Content-Type": "application/json"})

                    con = sqlite3.connect(db)
                    try:
                        self.assertEqual(con.execute("SELECT COUNT(*) FROM webhook_deliveries WHERE space_id=?", (space_a,)).fetchone()[0], 0)
                    finally:
                        con.close()

                    # Publish in Space A creates one delivery.
                    srv.request("POST", f"/v1/manage/entries/{draft_a['id']}/publish", json.dumps({
                        "expected_version": draft_a["version"], "revision_id": draft_a["draft_revision_id"],
                    }).encode(), {"Authorization": f"Bearer {tok_a}", "Content-Type": "application/json"})

                # Dispatch with valid secret against oversized >64 KiB receiver must abort rapidly (<2s) with transport_error.
                valid_secret = "s" * 48
                env_ok = dict(os.environ, SANGUINE_DB_PATH=str(db), SANGUINE_MEDIA_DIR=str(media), SANGUINE_WEBHOOK_SEC=valid_secret)
                t0 = time.monotonic()
                run_res = subprocess.run([BINARY, "webhooks", "run", "--space", space_a, "--allow-loopback"],
                                         env=env_ok, capture_output=True, text=True)
                elapsed = time.monotonic() - t0
                self.assertEqual(run_res.returncode, 0, run_res.stderr)
                self.assertEqual(len(oversized_hits), 1, "Oversized webhook receiver must have been reached")
                self.assertLess(elapsed, 2.5, f"Oversized webhook response should abort promptly, took {elapsed:.2f}s")
                self.assertNotIn(valid_secret, run_res.stdout + run_res.stderr)

                # Short (<32 byte) secret fails terminally as signing_unavailable with zero secret leak.
                short_secret = "too-short-secret-value"
                env_short = dict(os.environ, SANGUINE_DB_PATH=str(db), SANGUINE_MEDIA_DIR=str(media), SANGUINE_WEBHOOK_SEC=short_secret)
                con = sqlite3.connect(db)
                try:
                    con.execute("UPDATE webhook_deliveries SET next_attempt_at_ms=0 WHERE space_id=?", (space_a,))
                    con.commit()
                finally:
                    con.close()
                short_res = subprocess.run([BINARY, "webhooks", "run", "--space", space_a, "--allow-loopback"],
                                           env=env_short, capture_output=True, text=True)
                self.assertEqual(short_res.returncode, 0, short_res.stderr)
                self.assertNotIn(short_secret, short_res.stdout + short_res.stderr)
                fails = json.loads(self.cli(db, media, "webhooks", "failed", "--space", space_a).stdout)
                self.assertEqual(len(fails), 1)
                self.assertEqual(fails[0]["diagnostic"], "signing_unavailable")
            finally:
                httpd.shutdown()
                httpd.server_close()

            # 3. Backup & restore safety: tar traversal/symlink rejection, -journal refusal, untouched populated target, and full post-restore revocation.
            bkp_tgz = root / "backup.tar.gz"
            self.cli(db, media, "backup", "--out", str(bkp_tgz))
            self.cli(db, media, "verify", "--from", str(bkp_tgz))

            # Build malicious .tar.gz archives (path traversal and symlink) and verify restore refuses and leaves populated target untouched.
            pop_db = root / "existing.sqlite3"
            pop_media = root / "existing-media"
            pop_media.mkdir()
            (pop_media / "keep.txt").write_text("keep")
            pop_db.write_bytes(b"EXISTING_DB_DO_NOT_TOUCH")

            for kind in ("traversal", "symlink"):
                evil_tgz = root / f"evil-{kind}.tar.gz"
                buf = io.BytesIO()
                with tarfile.open(fileobj=buf, mode="w:gz") as tf:
                    if kind == "traversal":
                        info = tarfile.TarInfo(name="../escape.txt")
                        data = b"pwn"
                        info.size = len(data)
                        tf.addfile(info, io.BytesIO(data))
                    else:
                        info = tarfile.TarInfo(name="media/blobs/deadbeef")
                        info.type = tarfile.SYMTYPE
                        info.linkname = "/etc/passwd"
                        tf.addfile(info)
                evil_tgz.write_bytes(buf.getvalue())
                r_bad = self.cli(db, media, "restore", "--from", str(evil_tgz), "--db", str(pop_db), "--media-dir", str(pop_media), check=False)
                self.assertNotEqual(r_bad.returncode, 0)
                self.assertEqual(pop_db.read_bytes(), b"EXISTING_DB_DO_NOT_TOUCH")
                self.assertEqual((pop_media / "keep.txt").read_text(), "keep")

            # -journal sidecar next to absent target blocks restore.
            j_db = root / "journal-target.sqlite3"
            (root / "journal-target.sqlite3-journal").write_bytes(b"journal")
            self.assertNotEqual(
                self.cli(db, media, "restore", "--from", str(bkp_tgz), "--db", str(j_db), "--media-dir", str(root / "jm"), check=False).returncode,
                0,
            )

            # Valid restore revokes both manage AND delivery tokens.
            restored_db = root / "restored.sqlite3"
            restored_media = root / "restored-media"
            self.cli(db, media, "restore", "--from", str(bkp_tgz), "--db", str(restored_db), "--media-dir", str(restored_media))
            with local_server(database=restored_db, media_dir=restored_media, timeout_ms=4000) as rsrv:
                self.assertEqual(rsrv.request("GET", "/v1/manage/me", headers={"Authorization": f"Bearer {tok_a}"}).status, 401)
                self.assertEqual(rsrv.request("GET", "/v1/delivery/entries", headers={"Authorization": f"Bearer {tok_del_a}"}).status, 401)


if __name__ == "__main__":
    unittest.main()
