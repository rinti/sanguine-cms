"""Live loopback integration tests for private media folders and assets."""

import hashlib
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

from local_http import BINARY, local_server


def make_png(width=4, height=3):
    """Generate a real valid RGB PNG image with exact width and height."""
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw_rows = b"".join(b"\x00" + (b"\xaa\x11\x22" * width) for _ in range(height))
    idat = zlib.compress(raw_rows)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def make_jpeg(width=12, height=9):
    """Minimal valid JPEG header containing APP0 + SOF0 dimensions + EOI."""
    app0 = b"\xff\xe0\x00\x06JFIF"
    sof0 = b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, height, width, 1) + b"\x01\x11\x00"
    return b"\xff\xd8" + app0 + sof0 + b"\xff\xd9"


def make_webp_vp8l(width=16, height=10):
    """Minimal valid lossless WebP VP8L header with exact width and height."""
    bits = ((width - 1) & 0x3FFF) | (((height - 1) & 0x3FFF) << 14)
    payload = b"\x2f" + struct.pack("<I", bits)
    chunk = b"VP8L" + struct.pack("<I", len(payload)) + payload
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


def make_pdf():
    """Small valid PDF 1.7 fixture."""
    return (
        b"%PDF-1.7\n"
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n"
        b"2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\n"
        b"trailer << /Root 1 0 R >>\n"
        b"%%EOF\n"
    )


class MediaIntegration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "media.sqlite3"
        self.media_dir = self.root / "media-store"
        self.cli("migrate")

        self.space = self.cli("identity", "create-space", "--locale", "en")
        self.other_space = self.cli("identity", "create-space", "--locale", "en")

        self.owner = self.provision(self.space, "user", "Owner")
        self.editor = self.provision(self.space, "user", "Editor")
        self.viewer = self.provision(self.space, "user", "Viewer")
        self.outsider = self.provision(self.other_space, "user", "Outsider")

        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.owner)
        self.cli("identity", "first-admin", "--space", self.other_space, "--principal", self.outsider)

        self.tokens = {
            "owner": self.issue(self.space, self.owner, "manage"),
            "editor": self.issue(self.space, self.editor, "manage"),
            "viewer": self.issue(self.space, self.viewer, "manage"),
            "identity_only": self.issue(self.space, self.owner, "identity"),
            "outsider": self.issue(self.other_space, self.outsider, "manage"),
        }
        self.server = self.start_server(upload_limit=65536)

    def start_server(self, *, upload_limit=65536, timeout_ms=2000):
        ctx = local_server(database=self.db, media_dir=self.media_dir,
                           upload_limit=upload_limit, timeout_ms=timeout_ms)
        srv = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)
        return srv

    def cli(self, *args, status=0):
        env = dict(os.environ, SANGUINE_DB_PATH=str(self.db), SANGUINE_MEDIA_DIR=str(self.media_dir))
        res = subprocess.run([BINARY, *args], cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(res.returncode, status, res.stderr)
        return res.stdout.strip()

    def provision(self, space, kind, name):
        return self.cli("identity", "provision", "--space", space, "--kind", kind, "--name", name)

    def issue(self, space, principal, scope="manage", ttl=300):
        raw = self.cli("identity", "issue", "--space", space, "--principal", principal,
                       "--scope", scope, "--ttl", str(ttl))
        return json.loads(raw)["token"]

    def auth(self, who="owner", extra=None):
        headers = {}
        if who is not None:
            headers["Authorization"] = f"Bearer {self.tokens[who]}"
        if extra:
            headers.update(extra)
        return headers

    def json_req(self, method, path, data=None, who="owner", server=None):
        headers = self.auth(who, {"Content-Type": "application/json"} if data is not None else None)
        body = json.dumps(data).encode("utf-8") if data is not None else None
        return (server or self.server).request(method, path, body, headers)

    def grant_media(self, folder_id, principal_id, policy_version):
        reply = self.json_req("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": "folder", "id": folder_id},
            "version": policy_version,
            "add": True,
            "value": {"subject": "principal", "id": principal_id, "action": "media"},
        })
        self.assertEqual(reply.status, 200, reply.body)
        return reply.json()["version"]

    def upload(self, folder_id, filename, content_type, data, *, who="owner", alt_text=None,
               attribution=None, server=None, chunked=False):
        params = {"folder_id": folder_id, "filename": filename}
        if alt_text is not None:
            params["alt_text"] = alt_text
        if attribution is not None:
            params["attribution"] = attribution
        path = "/v1/manage/assets?" + urlencode(params)
        srv = server or self.server
        if not chunked:
            return srv.request("POST", path, data, self.auth(who, {"Content-Type": content_type}))
        # Stream with Transfer-Encoding: chunked in small pieces
        chunks = []
        step = 32
        for i in range(0, len(data), step):
            part = data[i:i + step]
            chunks.append(f"{len(part):x}\r\n".encode("ascii") + part + b"\r\n")
        chunks.append(b"0\r\n\r\n")
        headers = self.auth(who, {
            "Host": f"{srv.host}:{srv.port}",
            "Content-Type": content_type,
            "Transfer-Encoding": "chunked",
        })
        head = f"POST {path} HTTP/1.1\r\n" + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + "\r\n"
        return srv.raw(head.encode("ascii") + b"".join(chunks), method="POST")

    def blob_files(self):
        blobs = self.media_dir / "blobs"
        return sorted(p.name for p in blobs.iterdir()) if blobs.exists() else []

    def tmp_files(self):
        tmp = self.media_dir / ".tmp"
        return sorted(p.name for p in tmp.iterdir()) if tmp.exists() else []

    def asset_row_count(self):
        with sqlite3.connect(self.db) as conn:
            return conn.execute("SELECT count(*) FROM assets").fetchone()[0]

    def test_upload_metadata_update_conflict_download_archive_and_restart_persistence(self):
        # Create root and nested folders
        f_root = self.json_req("POST", "/v1/manage/folders", {"name": "Library"})
        self.assertEqual(f_root.status, 201, f_root.body)
        root_id = f_root.json()["id"]

        f_sub = self.json_req("POST", "/v1/manage/folders", {"name": "Press", "parent_id": root_id})
        self.assertEqual(f_sub.status, 201, f_sub.body)
        sub_id = f_sub.json()["id"]
        self.assertEqual(f_sub.json()["parent_id"], root_id)

        # Duplicate sibling folder name rejected with 409
        dup = self.json_req("POST", "/v1/manage/folders", {"name": "Library"})
        self.assertEqual(dup.status, 409)

        # List folders
        listed_folders = self.json_req("GET", "/v1/manage/folders?limit=50&offset=0")
        self.assertEqual(listed_folders.status, 200)
        self.assertEqual(len(listed_folders.json()["items"]), 2)

        # Upload real PNG (fixed length) and real PDF (chunked) + JPEG + WebP
        png_bytes = make_png(7, 5)
        pdf_bytes = make_pdf()
        jpg_bytes = make_jpeg(12, 9)
        webp_bytes = make_webp_vp8l(16, 10)

        up_png = self.upload(root_id, "hero.png", "image/png", png_bytes,
                             alt_text="Hero image", attribution="Studio A")
        self.assertEqual(up_png.status, 201, up_png.body)
        png = up_png.json()
        self.assertEqual(png["width"], 7)
        self.assertEqual(png["height"], 5)
        self.assertEqual(png["byte_size"], len(png_bytes))
        self.assertEqual(png["sha256"], hashlib.sha256(png_bytes).hexdigest())
        self.assertEqual(png["version"], 1)
        self.assertIsNone(png["archived_at"])

        up_pdf = self.upload(sub_id, "brief.pdf", "application/pdf", pdf_bytes, chunked=True)
        self.assertEqual(up_pdf.status, 201, up_pdf.body)
        pdf = up_pdf.json()
        self.assertIsNone(pdf["width"])
        self.assertIsNone(pdf["height"])
        self.assertEqual(pdf["sha256"], hashlib.sha256(pdf_bytes).hexdigest())

        up_jpg = self.upload(root_id, "photo.jpg", "image/jpeg", jpg_bytes)
        self.assertEqual(up_jpg.status, 201, up_jpg.body)
        self.assertEqual((up_jpg.json()["width"], up_jpg.json()["height"]), (12, 9))

        up_webp = self.upload(root_id, "sticker.webp", "image/webp", webp_bytes)
        self.assertEqual(up_webp.status, 201, up_webp.body)
        self.assertEqual((up_webp.json()["width"], up_webp.json()["height"]), (16, 10))

        # Update metadata + move PNG to sub_id
        patched = self.json_req("PATCH", f"/v1/manage/assets/{png['id']}", {
            "version": 1,
            "alt_text": "Updated hero",
            "attribution": "Studio B",
            "filename": "banner.png",
            "folder_id": sub_id,
        })
        self.assertEqual(patched.status, 200, patched.body)
        updated = patched.json()
        self.assertEqual(updated["version"], 2)
        self.assertEqual(updated["alt_text"], "Updated hero")
        self.assertEqual(updated["attribution"], "Studio B")
        self.assertEqual(updated["filename"], "banner.png")
        self.assertEqual(updated["folder_id"], sub_id)

        # Stale version returns 409 conflict
        stale = self.json_req("PATCH", f"/v1/manage/assets/{png['id']}", {
            "version": 1,
            "alt_text": "Stale edit",
        })
        self.assertEqual(stale.status, 409)
        self.assertEqual(stale.json()["error"]["code"], "conflict")

        # Authorized download verifies bytes and security headers
        dl = self.server.request("GET", f"/v1/manage/assets/{png['id']}/content", headers=self.auth("owner"))
        self.assertEqual(dl.status, 200)
        self.assertEqual(dl.body, png_bytes)
        self.assertEqual(dl.headers["Content-Type"], "image/png")
        self.assertEqual(dl.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(dl.headers["Content-Disposition"], 'attachment; filename="banner.png"')
        self.assertEqual(dl.headers["Cache-Control"], "private, no-store")

        # Unauthenticated download fails 401 with no blob bytes
        unauth_dl = self.server.request("GET", f"/v1/manage/assets/{png['id']}/content")
        self.assertEqual(unauth_dl.status, 401)
        self.assertNotIn(b"\x89PNG", unauth_dl.body)

        # Archive guarded by expected version
        stale_arch = self.json_req("POST", f"/v1/manage/assets/{png['id']}/archive", {"version": 1})
        self.assertEqual(stale_arch.status, 409)
        arch = self.json_req("POST", f"/v1/manage/assets/{png['id']}/archive", {"version": 2})
        self.assertEqual(arch.status, 200, arch.body)
        self.assertEqual(arch.json()["version"], 3)
        self.assertIsNotNone(arch.json()["archived_at"])

        # Archived asset excluded by default, returned when include_archived=true
        active_list = self.json_req("GET", f"/v1/manage/assets?folder_id={sub_id}")
        self.assertEqual([item["id"] for item in active_list.json()["items"]], [pdf["id"]])
        all_list = self.json_req("GET", f"/v1/manage/assets?folder_id={sub_id}&include_archived=true")
        self.assertEqual(len(all_list.json()["items"]), 2)

        # Verify audit + outbox events recorded atomically
        with sqlite3.connect(self.db) as conn:
            actions = [r[0] for r in conn.execute(
                "SELECT action FROM audit_events WHERE space_id=? AND target_kind IN ('folder','asset')",
                (self.space,),
            ).fetchall()]
            outbox_count = conn.execute("SELECT count(*) FROM outbox WHERE space_id=?", (self.space,)).fetchone()[0]
        self.assertIn("folder.create", actions)
        self.assertIn("asset.create", actions)
        self.assertIn("asset.move", actions)
        self.assertIn("asset.archive", actions)
        self.assertGreaterEqual(outbox_count, len(actions))

        # Persistence across server restart
        restarted = self.start_server()
        after_folders = self.json_req("GET", "/v1/manage/folders", server=restarted)
        self.assertEqual(after_folders.status, 200)
        self.assertEqual(len(after_folders.json()["items"]), 2)
        after_asset = self.json_req("GET", f"/v1/manage/assets/{png['id']}", server=restarted)
        self.assertEqual(after_asset.status, 200)
        self.assertEqual(after_asset.json()["alt_text"], "Updated hero")
        self.assertIsNotNone(after_asset.json()["archived_at"])
        after_pdf_dl = restarted.request("GET", f"/v1/manage/assets/{pdf['id']}/content", headers=self.auth("owner"))
        self.assertEqual(after_pdf_dl.status, 200)
        self.assertEqual(after_pdf_dl.body, pdf_bytes)
        self.assertEqual(self.tmp_files(), [])

    def test_sniffing_rejections_path_traversal_size_limits_and_interrupted_cleanup(self):
        folder_id = self.json_req("POST", "/v1/manage/folders", {"name": "Uploads"}).json()["id"]
        png_bytes = make_png(3, 2)
        pdf_bytes = make_pdf()

        # Mismatched MIME vs bytes -> 415
        for ct, body in [
            ("image/png", pdf_bytes),
            ("application/pdf", png_bytes),
            ("image/jpeg", png_bytes),
            ("image/webp", png_bytes),
        ]:
            res = self.upload(folder_id, "spoof.bin", ct, body)
            self.assertEqual(res.status, 415, f"{ct}: {res.body}")
            self.assertEqual(res.json()["error"]["code"], "unsupported_media_type")

        # SVG, HTML, scripts, executables -> 415 regardless of declared header
        svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
        html = b"<!DOCTYPE html><html><body><script>alert(1)</script></body></html>"
        script = b"#!/bin/sh\necho pwned\n"
        elf = b"\x7fELF\x02\x01\x01\x00" + b"\x00" * 24
        for ct, body in [
            ("image/svg+xml", svg),
            ("image/png", svg),
            ("text/html", html),
            ("application/pdf", html),
            ("application/javascript", b"alert(1);"),
            ("text/plain", script),
            ("image/png", script),
            ("application/octet-stream", elf),
            ("image/png", elf),
        ]:
            res = self.upload(folder_id, "bad.file", ct, body)
            self.assertEqual(res.status, 415, f"{ct}: {res.body}")

        # Zero blobs, zero temp files, zero DB rows after all rejections
        self.assertEqual(self.blob_files(), [])
        self.assertEqual(self.tmp_files(), [])
        self.assertEqual(self.asset_row_count(), 0)

        # Path-traversal filenames sanitized; opaque storage_key used on disk
        trav = self.upload(folder_id, "../../etc/passwd", "image/png", png_bytes)
        self.assertEqual(trav.status, 201, trav.body)
        asset = trav.json()
        self.assertEqual(asset["filename"], "passwd")
        self.assertNotIn("/", asset["filename"])
        self.assertNotIn("..", asset["filename"])
        with sqlite3.connect(self.db) as conn:
            storage_key, = conn.execute("SELECT storage_key FROM assets WHERE id=?", (asset["id"],)).fetchone()
        self.assertNotIn("passwd", storage_key)
        self.assertNotIn("/", storage_key)
        self.assertEqual(self.blob_files(), [storage_key])
        dl = self.server.request("GET", f"/v1/manage/assets/{asset['id']}/content", headers=self.auth("owner"))
        self.assertEqual(dl.headers["Content-Disposition"], 'attachment; filename="passwd"')

        # Oversized uploads (both fixed Content-Length and chunked) -> 413 with zero orphan files
        small_srv = self.start_server(upload_limit=256)
        big_payload = png_bytes + (b"\x00" * 512)
        res_fixed = self.upload(folder_id, "big.png", "image/png", big_payload, server=small_srv)
        self.assertEqual(res_fixed.status, 413, res_fixed.body)
        self.assertEqual(res_fixed.json()["error"]["code"], "body_too_large")

        res_chunked = self.upload(folder_id, "big.png", "image/png", big_payload, server=small_srv, chunked=True)
        self.assertEqual(res_chunked.status, 413, res_chunked.body)
        self.assertEqual(res_chunked.json()["error"]["code"], "body_too_large")

        # Interrupted upload: send Content-Length 4096, send partial bytes, disconnect abruptly
        blobs_before = self.blob_files()
        rows_before = self.asset_row_count()
        qs = urlencode({"folder_id": folder_id, "filename": "partial.png"})
        partial_req = (
            f"POST /v1/manage/assets?{qs} HTTP/1.1\r\n"
            f"Host: {self.server.host}:{self.server.port}\r\n"
            f"Authorization: Bearer {self.tokens['owner']}\r\n"
            f"Content-Type: image/png\r\n"
            f"Content-Length: 4096\r\n\r\n"
        ).encode("ascii") + png_bytes
        with socket.create_connection((self.server.host, self.server.port), timeout=3) as sock:
            sock.sendall(partial_req)
            sock.shutdown(socket.SHUT_RDWR)

        # Probe health to ensure the server finished processing the aborted connection
        self.assertEqual(self.server.request("GET", "/v1/health").status, 200)
        self.assertEqual(self.tmp_files(), [])
        self.assertEqual(self.blob_files(), blobs_before)
        self.assertEqual(self.asset_row_count(), rows_before)

    def test_permissions_and_identical_404_anti_enumeration(self):
        # Create two folders in home space and one in other_space
        shared = self.json_req("POST", "/v1/manage/folders", {"name": "Shared"}).json()["id"]
        private = self.json_req("POST", "/v1/manage/folders", {"name": "Private"}).json()["id"]
        child = self.json_req("POST", "/v1/manage/folders", {"name": "Child", "parent_id": shared}).json()["id"]
        foreign = self.json_req("POST", "/v1/manage/folders", {"name": "Foreign"}, who="outsider").json()["id"]

        # Grant editor `media` ONLY on `shared` (inherited by `child`)
        self.grant_media(shared, self.editor, policy_version=1)

        png_bytes = make_png(2, 2)
        shared_asset = self.upload(shared, "ok.png", "image/png", png_bytes).json()["id"]
        private_asset = self.upload(private, "secret.png", "image/png", png_bytes).json()["id"]
        foreign_asset = self.upload(foreign, "foreign.png", "image/png", png_bytes, who="outsider").json()["id"]

        # Editor cannot create root folder (403)
        self.assertEqual(self.json_req("POST", "/v1/manage/folders", {"name": "RootDeny"}, who="editor").status, 403)

        # Identity-scoped credential rejected with 403
        self.assertEqual(self.json_req("GET", "/v1/manage/folders", who="identity_only").status, 403)

        # Editor sees only authorized folders and authorized assets before pagination
        ed_folders = self.json_req("GET", "/v1/manage/folders", who="editor").json()
        self.assertEqual(sorted(f["id"] for f in ed_folders["items"]), sorted([shared, child]))
        ed_assets = self.json_req("GET", "/v1/manage/assets", who="editor").json()
        self.assertEqual([a["id"] for a in ed_assets["items"]], [shared_asset])

        # Identical 404 for missing, cross-Space, and unauthorized folder IDs
        folder_cases = ["missing-folder-id", foreign, private]
        for op_name, call in [
            ("create_child", lambda fid: self.json_req("POST", "/v1/manage/folders", {"name": "X", "parent_id": fid}, who="editor")),
            ("list_by_folder", lambda fid: self.json_req("GET", f"/v1/manage/assets?folder_id={fid}", who="editor")),
            ("upload_into", lambda fid: self.upload(fid, "a.png", "image/png", png_bytes, who="editor")),
            ("move_into", lambda fid: self.json_req("PATCH", f"/v1/manage/assets/{shared_asset}", {"version": 1, "folder_id": fid}, who="editor")),
        ]:
            replies = [call(fid) for fid in folder_cases]
            for r in replies:
                self.assertEqual(r.status, 404, f"{op_name}: {r.body}")
            self.assertEqual(replies[0].body, replies[1].body, op_name)
            self.assertEqual(replies[0].body, replies[2].body, op_name)

        # Identical 404 for missing, cross-Space, and unauthorized asset IDs
        asset_cases = ["missing-asset-id", foreign_asset, private_asset]
        for op_name, call in [
            ("get", lambda aid: self.json_req("GET", f"/v1/manage/assets/{aid}", who="editor")),
            ("patch", lambda aid: self.json_req("PATCH", f"/v1/manage/assets/{aid}", {"version": 1, "alt_text": "x"}, who="editor")),
            ("archive", lambda aid: self.json_req("POST", f"/v1/manage/assets/{aid}/archive", {"version": 1}, who="editor")),
            ("content", lambda aid: self.server.request("GET", f"/v1/manage/assets/{aid}/content", headers=self.auth("editor"))),
        ]:
            replies = [call(aid) for aid in asset_cases]
            for r in replies:
                self.assertEqual(r.status, 404, f"{op_name}: {r.body}")
                self.assertNotIn(b"\x89PNG", r.body)
            self.assertEqual(replies[0].body, replies[1].body, op_name)
            self.assertEqual(replies[0].body, replies[2].body, op_name)

        # Viewer with no folder permissions gets empty listings cleanly
        self.assertEqual(self.json_req("GET", "/v1/manage/folders", who="viewer").json()["items"], [])
        self.assertEqual(self.json_req("GET", "/v1/manage/assets", who="viewer").json()["items"], [])


if __name__ == "__main__":
    unittest.main()
