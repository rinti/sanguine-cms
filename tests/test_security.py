"""Permanent adversarial security regression suite across HTTP, identity, policy, media, variants, and SQLite."""

from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import tempfile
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


if __name__ == "__main__":
    unittest.main()
