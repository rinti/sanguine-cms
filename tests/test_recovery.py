"""End-to-end backup, verification, offline restore, operational safety, and failure isolation."""

import gzip
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import stat
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest

from local_http import BINARY, local_server
from test_media import make_pdf, make_png


def now_ms():
    return time.time_ns() // 1_000_000


def file_mode(path: Path) -> int:
    return stat.S_IMODE(os.lstat(path).st_mode)


class RecoveryTest(unittest.TestCase):
    def run_cli(self, *args, db=None, media_dir=None, extra_env=None, expect=0):
        env = dict(os.environ)
        if db is not None:
            env["SANGUINE_DB_PATH"] = str(db)
        else:
            env.pop("SANGUINE_DB_PATH", None)
        if media_dir is not None:
            env["SANGUINE_MEDIA_DIR"] = str(media_dir)
        else:
            env.pop("SANGUINE_MEDIA_DIR", None)
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [str(BINARY), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        if expect is not None:
            self.assertEqual(
                proc.returncode,
                expect,
                f"args={args} rc={proc.returncode}\nstdout={proc.stdout}\nstderr={proc.stderr}",
            )
        return proc

    def auth(self, token, extra=None):
        headers = {"Authorization": f"Bearer {token}"}
        if extra:
            headers.update(extra)
        return headers

    def api_json(self, server, method, path, token, body=None, expect=200):
        headers = self.auth(token, {"Content-Type": "application/json"} if body is not None else None)
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        reply = server.request(method, path, payload, headers)
        self.assertEqual(reply.status, expect, f"{method} {path} -> {reply.status} {reply.body[:300]}")
        return reply.json() if reply.body else None

    def start_webhook_receiver(self):
        received = []
        secret = secrets.token_hex(32)

        class Receiver(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                received.append((self.path, dict(self.headers), raw))
                self.send_response(204)
                self.end_headers()

        srv = HTTPServer(("127.0.0.1", 0), Receiver)
        thread = threading.Thread(target=srv.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(srv.shutdown)
        return f"http://127.0.0.1:{srv.server_port}/hook", secret, received

    def populate_installation(self, db: Path, media_dir: Path, hook_url: str, hook_secret: str):
        self.run_cli("migrate", db=db, media_dir=media_dir)
        # Switch live DB to WAL mode to verify online VACUUM INTO snapshot captures WAL cleanly.
        with sqlite3.connect(db) as conn:
            conn.execute("PRAGMA journal_mode=WAL")

        # Space A + Space B
        space_a = self.run_cli("identity", "create-space", "--locale", "en", db=db, media_dir=media_dir).stdout.strip()
        space_b = self.run_cli("identity", "create-space", "--locale", "en", db=db, media_dir=media_dir).stdout.strip()

        admin_a = self.run_cli("identity", "provision", "--space", space_a, "--kind", "user", "--name", "AdminA", db=db).stdout.strip()
        self.run_cli("identity", "first-admin", "--space", space_a, "--principal", admin_a, db=db)
        editor_a = self.run_cli("identity", "provision", "--space", space_a, "--kind", "user", "--name", "EditorA", db=db).stdout.strip()
        delivery_a = self.run_cli("identity", "provision", "--space", space_a, "--kind", "service", "--name", "DeliveryA", db=db).stdout.strip()
        preview_a = self.run_cli("identity", "provision", "--space", space_a, "--kind", "service", "--name", "PreviewA", db=db).stdout.strip()

        admin_b = self.run_cli("identity", "provision", "--space", space_b, "--kind", "user", "--name", "AdminB", db=db).stdout.strip()
        self.run_cli("identity", "first-admin", "--space", space_b, "--principal", admin_b, db=db)
        delivery_b = self.run_cli("identity", "provision", "--space", space_b, "--kind", "service", "--name", "DeliveryB", db=db).stdout.strip()

        def issue(space, principal, scope):
            raw = self.run_cli(
                "identity", "issue", "--space", space, "--principal", principal, "--scope", scope, "--ttl", "3600", db=db
            ).stdout.strip()
            return json.loads(raw)["token"]

        tokens = {
            "admin_a": issue(space_a, admin_a, "manage"),
            "editor_a": issue(space_a, editor_a, "manage"),
            "delivery_a": issue(space_a, delivery_a, "delivery"),
            "preview_a": issue(space_a, preview_a, "preview"),
            "admin_b": issue(space_b, admin_b, "manage"),
            "delivery_b": issue(space_b, delivery_b, "delivery"),
        }

        audiences = [{
            "space_id": space_a,
            "principal_id": preview_a,
            "audience": "web",
            "handoff_url": "https://preview.example.com/handoff",
        }]
        extra_env = {"SANGUINE_PREVIEW_AUDIENCES": json.dumps(audiences)}

        with local_server(database=db, media_dir=media_dir, timeout_ms=4000, extra_env=extra_env) as srv:
            # Configure locales in Space A (en default, fr fallback en).
            self.api_json(
                srv, "PUT", "/v1/manage/locales", tokens["admin_a"],
                {
                    "expected_version": 1,
                    "locales": [
                        {"locale_code": "en", "label": "English", "is_default": True, "enabled": True, "fallback_locale_code": None},
                        {"locale_code": "fr", "label": "French", "is_default": False, "enabled": True, "fallback_locale_code": "en"},
                    ],
                },
            )

            # Configure roles / policy group / membership / grants in Space A.
            pv = 1
            group = self.api_json(
                srv, "POST", "/v1/manage/policy/groups", tokens["admin_a"],
                {"scope": {"kind": "space", "id": space_a}, "version": pv, "add": True, "value": "EditorialTeam"},
            )
            pv = group["version"]
            group_id = group["id"]
            mem = self.api_json(
                srv, "POST", "/v1/manage/policy/members", tokens["admin_a"],
                {"scope": {"kind": "space", "id": space_a}, "version": pv, "add": True,
                 "value": {"group_id": group_id, "principal_id": editor_a}},
            )
            pv = mem["version"]
            for action in ("view_draft", "edit_any", "preview"):
                gr = self.api_json(
                    srv, "POST", "/v1/manage/policy/grants", tokens["admin_a"],
                    {"scope": {"kind": "space", "id": space_a}, "version": pv, "add": True,
                     "value": {"subject": "group", "id": group_id, "action": action}},
                )
                pv = gr["version"]

            # Upload released PNG + private PDF in Space A, and generate a variant cache entry!
            folder_a = self.api_json(srv, "POST", "/v1/manage/folders", tokens["admin_a"], {"name": "AssetsA"}, expect=201)
            png_bytes = make_png()
            pdf_bytes = make_pdf()
            rel_up = srv.request(
                "POST",
                f"/v1/manage/assets?folder_id={folder_a['id']}&filename=hero.png&alt_text=Hero&attribution=Studio",
                png_bytes,
                self.auth(tokens["admin_a"], {"Content-Type": "image/png"}),
            )
            self.assertEqual(rel_up.status, 201, rel_up.body)
            released_asset = rel_up.json()
            released_asset = self.api_json(
                srv, "PATCH", f"/v1/manage/assets/{released_asset['id']}", tokens["admin_a"],
                {"version": released_asset["version"], "public_release": True},
            )
            # Trigger on-demand variant cache generation so SANGUINE_MEDIA_DIR/variants/ is non-empty.
            var_reply = srv.request(
                "GET", f"/v1/manage/assets/{released_asset['id']}/variants/thumb",
                headers=self.auth(tokens["admin_a"]),
            )
            self.assertEqual(var_reply.status, 200, var_reply.body)
            self.assertTrue((media_dir / "variants").exists(), "expected variant cache directory to exist")

            priv_up = srv.request(
                "POST",
                f"/v1/manage/assets?folder_id={folder_a['id']}&filename=internal.pdf&alt_text=Internal&attribution=Team",
                pdf_bytes,
                self.auth(tokens["admin_a"], {"Content-Type": "application/pdf"}),
            )
            self.assertEqual(priv_up.status, 201, priv_up.body)
            private_asset = priv_up.json()

            # Create guide Entry (rich_article referencing released asset) with multiple immutable revisions and publish it.
            guide_v1_content = {"title": "Guide v1", "body": {"version": 1, "blocks": []}, "cover": released_asset["id"]}
            guide_v2_content = {"title": "Guide v2", "body": {"version": 1, "blocks": []}, "cover": released_asset["id"]}
            guide = self.api_json(
                srv, "POST", "/v1/manage/entries", tokens["admin_a"],
                {"slug": "guide", "title": "Guide v1", "type_key": "rich_article", "content": guide_v1_content},
                expect=201,
            )
            guide = self.api_json(
                srv, "PUT", f"/v1/manage/entries/{guide['id']}/draft", tokens["admin_a"],
                {"expected_version": guide["version"], "title": "Guide v2", "content": guide_v2_content},
            )
            guide = self.api_json(
                srv, "POST", f"/v1/manage/entries/{guide['id']}/publish", tokens["admin_a"],
                {"expected_version": guide["version"], "revision_id": guide["draft_revision_id"]},
            )

            # Create & publish French translation of guide.
            guide_fr = self.api_json(
                srv, "POST", f"/v1/manage/entries/{guide['id']}/translations", tokens["admin_a"],
                {"expected_version": guide["version"], "locale_code": "fr"},
                expect=201,
            )
            guide_fr = self.api_json(
                srv, "PUT", f"/v1/manage/entries/{guide_fr['id']}/draft", tokens["admin_a"],
                {
                    "expected_version": guide_fr["version"],
                    "title": "Guide FR",
                    "content": {"title": "Guide FR", "body": {"version": 1, "blocks": []}, "cover": released_asset["id"]},
                },
            )
            guide_fr = self.api_json(
                srv, "POST", f"/v1/manage/entries/{guide_fr['id']}/publish", tokens["admin_a"],
                {"expected_version": guide_fr["version"], "revision_id": guide_fr["draft_revision_id"]},
            )

            # Issue both a saved-revision preview grant and an unsaved-candidate preview grant.
            saved_grant = self.api_json(
                srv, "POST", f"/v1/manage/entries/{guide['id']}/previews", tokens["admin_a"],
                {"revision_id": guide["draft_revision_id"], "audience": "web", "ttl_seconds": 300},
                expect=201,
            )
            cand_grant = self.api_json(
                srv, "POST", f"/v1/manage/entries/{guide['id']}/previews", tokens["admin_a"],
                {
                    "candidate": {
                        "base_revision_id": guide["draft_revision_id"],
                        "expected_version": guide["version"],
                        "title": "Unsaved Preview Title",
                        "content": {"title": "Unsaved Preview Title", "body": {"version": 1, "blocks": []}, "cover": released_asset["id"]},
                    },
                    "audience": "web",
                    "ttl_seconds": 300,
                },
                expect=201,
            )

            # Create a due scheduled publication job (pending outbox/schedule job).
            sched_entry = self.api_json(
                srv, "POST", "/v1/manage/entries", tokens["admin_a"],
                {"slug": "scheduled", "title": "Scheduled Post", "type_key": "index", "content": {}},
                expect=201,
            )
            self.api_json(
                srv, "POST", f"/v1/manage/entries/{sched_entry['id']}/schedules", tokens["admin_a"],
                {"expected_version": sched_entry["version"], "publish_at_ms": now_ms()},
                expect=201,
            )

            # Enable a webhook destination in Space A and trigger a pending outbound webhook delivery.
            self.run_cli(
                "webhooks", "enable", "--space", space_a, "--id", "site",
                "--url", hook_url, "--secret-env", "SANGUINE_WEBHOOK_TEST", "--allow-loopback",
                db=db, media_dir=media_dir,
            )
            hook_entry = self.api_json(
                srv, "POST", "/v1/manage/entries", tokens["admin_a"],
                {"slug": "news", "title": "News Flash", "type_key": "index", "content": {}},
                expect=201,
            )
            self.api_json(
                srv, "POST", f"/v1/manage/entries/{hook_entry['id']}/publish", tokens["admin_a"],
                {"expected_version": hook_entry["version"], "revision_id": hook_entry["draft_revision_id"]},
            )

            # Populate Space B (second Space with entry + private asset).
            folder_b = self.api_json(srv, "POST", "/v1/manage/folders", tokens["admin_b"], {"name": "AssetsB"}, expect=201)
            priv_b_bytes = make_pdf()
            priv_b_up = srv.request(
                "POST",
                f"/v1/manage/assets?folder_id={folder_b['id']}&filename=space-b.pdf&alt_text=B&attribution=B",
                priv_b_bytes,
                self.auth(tokens["admin_b"], {"Content-Type": "application/pdf"}),
            )
            self.assertEqual(priv_b_up.status, 201, priv_b_up.body)
            asset_b = priv_b_up.json()
            entry_b = self.api_json(
                srv, "POST", "/v1/manage/entries", tokens["admin_b"],
                {"slug": "beta", "title": "Beta Space Entry", "type_key": "index", "content": {}},
                expect=201,
            )
            entry_b = self.api_json(
                srv, "POST", f"/v1/manage/entries/{entry_b['id']}/publish", tokens["admin_b"],
                {"expected_version": entry_b["version"], "revision_id": entry_b["draft_revision_id"]},
            )

            # Capture exact baseline API responses before backup.
            baseline = {
                "space_a": space_a,
                "space_b": space_b,
                "principals": {
                    "admin_a": admin_a,
                    "editor_a": editor_a,
                    "delivery_a": delivery_a,
                    "preview_a": preview_a,
                    "admin_b": admin_b,
                    "delivery_b": delivery_b,
                },
                "old_tokens": tokens,
                "audiences": audiences,
                "guide_id": guide["id"],
                "sched_entry_id": sched_entry["id"],
                "released_asset_id": released_asset["id"],
                "private_asset_id": private_asset["id"],
                "asset_b_id": asset_b["id"],
                "png_bytes": png_bytes,
                "pdf_bytes": pdf_bytes,
                "priv_b_bytes": priv_b_bytes,
                "saved_grant_secret": saved_grant["secret"],
                "cand_grant_secret": cand_grant["secret"],
                "revisions_a": self.api_json(srv, "GET", f"/v1/manage/entries/{guide['id']}/revisions", tokens["admin_a"]),
                "translations_a": self.api_json(srv, "GET", f"/v1/manage/entries/{guide['id']}/translations", tokens["admin_a"]),
                "locales_a": self.api_json(srv, "GET", "/v1/manage/locales", tokens["admin_a"]),
                "editor_caps": self.api_json(
                    srv, "POST", "/v1/manage/policy/capabilities", tokens["editor_a"],
                    {"scope": {"kind": "space", "id": space_a}, "principal_id": editor_a},
                ),
                "policy_dir": self.api_json(
                    srv, "POST", "/v1/manage/policy/directory", tokens["admin_a"],
                    {"scope": {"kind": "space", "id": space_a}, "limit": 100, "offset": 0},
                ),
                "delivery_a_en": self.api_json(srv, "GET", f"/v1/delivery/entries/{guide['id']}?locale=en", tokens["delivery_a"]),
                "delivery_a_fr": self.api_json(srv, "GET", f"/v1/delivery/entries/{guide['id']}?locale=fr", tokens["delivery_a"]),
                "delivery_a_list": self.api_json(srv, "GET", "/v1/delivery/entries", tokens["delivery_a"]),
                "delivery_b_list": self.api_json(srv, "GET", "/v1/delivery/entries", tokens["delivery_b"]),
                "released_delivery_bytes": srv.request(
                    "GET", f"/v1/delivery/assets/{released_asset['id']}", headers=self.auth(tokens["delivery_a"])
                ).body,
                "private_manage_bytes": srv.request(
                    "GET", f"/v1/manage/assets/{private_asset['id']}/content", headers=self.auth(tokens["admin_a"])
                ).body,
            }
            self.assertEqual(baseline["released_delivery_bytes"], png_bytes)
            self.assertEqual(baseline["private_manage_bytes"], pdf_bytes)

            # Take online backups WHILE the HTTP server is running and serving concurrent readers!
            backup_root = db.parent / "backups"
            backup_root.mkdir()
            backup_tgz = backup_root / "install.tar.gz"
            backup_dir = backup_root / "install-dir"

            # Verify live reader still works right alongside backup.
            reader_ok = srv.request("GET", f"/v1/delivery/entries/{guide['id']}", headers=self.auth(tokens["delivery_a"]))
            self.assertEqual(reader_ok.status, 200)

            tgz_out = json.loads(self.run_cli("backup", "--out", str(backup_tgz), db=db, media_dir=media_dir).stdout)
            dir_out = json.loads(self.run_cli("backup", "--out", str(backup_dir), db=db, media_dir=media_dir).stdout)
            self.assertEqual(tgz_out["format"], "tar.gz")
            self.assertEqual(tgz_out["media_blob_count"], 3)
            self.assertEqual(dir_out["format"], "directory")
            self.assertEqual(dir_out["media_blob_count"], 3)

            # Confirm live server was never blocked and still answers cleanly after backup.
            reader_after = srv.request("GET", f"/v1/delivery/entries/{guide['id']}", headers=self.auth(tokens["delivery_a"]))
            self.assertEqual(reader_after.status, 200)

            return baseline, backup_tgz, backup_dir

    def test_full_backup_restore_safety_modes_and_resume(self):
        hook_url, hook_secret, received = self.start_webhook_receiver()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_db = root / "live" / "sanguine.sqlite3"
            src_media = root / "live" / "media"
            src_db.parent.mkdir(parents=True)

            base, backup_tgz, backup_dir = self.populate_installation(src_db, src_media, hook_url, hook_secret)

            # 1. Inspect backup permissions (0700 dirs, 0600 files), manifest, and variant exclusion.
            self.assertEqual(file_mode(backup_tgz), 0o600)
            self.assertEqual(file_mode(backup_dir), 0o700)
            self.assertEqual(file_mode(backup_dir / "manifest.json"), 0o600)
            self.assertEqual(file_mode(backup_dir / "database.sqlite3"), 0o600)
            self.assertEqual(file_mode(backup_dir / "media"), 0o700)
            self.assertEqual(file_mode(backup_dir / "media" / "blobs"), 0o700)
            self.assertFalse((backup_dir / "media" / "variants").exists())
            self.assertFalse((backup_dir / "database.sqlite3-wal").exists())
            self.assertFalse((backup_dir / "database.sqlite3-shm").exists())

            manifest = json.loads((backup_dir / "manifest.json").read_text())
            self.assertEqual(manifest["format_version"], 1)
            self.assertGreaterEqual(manifest["schema_version"], 25)
            self.assertEqual(len(manifest["files"]), 4)
            for item in manifest["files"]:
                p = backup_dir / item["path"]
                self.assertEqual(file_mode(p), 0o600)
                data = p.read_bytes()
                self.assertEqual(len(data), item["byte_size"])
                self.assertEqual(hashlib.sha256(data).hexdigest(), item["sha256"])

            with tarfile.open(backup_tgz, "r:gz") as tf:
                names = tf.getnames()
                self.assertIn("manifest.json", names)
                self.assertIn("database.sqlite3", names)
                self.assertFalse(any("variants" in n for n in names))
                self.assertFalse(any(n.endswith("-wal") or n.endswith("-shm") for n in names))

            # Verify command works cleanly offline without SANGUINE_* env vars.
            v_tgz = json.loads(self.run_cli("verify", "--from", str(backup_tgz)).stdout)
            v_dir = json.loads(self.run_cli("verify", "--from", str(backup_dir)).stdout)
            self.assertEqual(v_tgz["media_blob_count"], 3)
            self.assertEqual(v_dir["media_blob_count"], 3)

            # 2. Restore from .tar.gz into a fresh directory.
            restored_db = root / "restored" / "sanguine.sqlite3"
            restored_media = root / "restored" / "media"
            r_report = json.loads(
                self.run_cli(
                    "restore", "--from", str(backup_tgz),
                    "--db", str(restored_db), "--media-dir", str(restored_media),
                ).stdout
            )
            self.assertEqual(r_report["media_blob_count"], 3)
            self.assertEqual(r_report["revoked_credentials"], 6)
            self.assertEqual(r_report["revoked_preview_grants"], 2)
            self.assertEqual(r_report["purged_preview_snapshots"], 1)
            self.assertGreaterEqual(r_report["paused_outbox_jobs"], 1)
            self.assertGreaterEqual(r_report["paused_webhook_deliveries"], 1)
            self.assertEqual(r_report["audit_events_recorded"], 2)

            # Verify restrictive file modes on restored DB and media tree.
            self.assertEqual(file_mode(restored_db), 0o600)
            self.assertEqual(file_mode(restored_media), 0o700)
            self.assertEqual(file_mode(restored_media / "blobs"), 0o700)
            self.assertEqual(file_mode(restored_media / ".tmp"), 0o700)
            for blob in (restored_media / "blobs").iterdir():
                self.assertEqual(file_mode(blob), 0o600)

            # 3. Boot HTTP server against the restored copy and verify security + data parity.
            extra_env = {"SANGUINE_PREVIEW_AUDIENCES": json.dumps(base["audiences"])}
            with local_server(database=restored_db, media_dir=restored_media, timeout_ms=4000, extra_env=extra_env) as srv:
                # All old bearer credentials MUST fail with 401!
                for name, path in [
                    ("admin_a", "/v1/manage/me"),
                    ("editor_a", "/v1/manage/me"),
                    ("delivery_a", "/v1/delivery/entries"),
                    ("admin_b", "/v1/manage/me"),
                    ("delivery_b", "/v1/delivery/entries"),
                ]:
                    reply = srv.request("GET", path, headers=self.auth(base["old_tokens"][name]))
                    self.assertEqual(reply.status, 401, f"old {name} credential must fail with 401")

                old_prev = srv.request(
                    "POST", "/v1/preview/exchange",
                    json.dumps({"secret": base["saved_grant_secret"]}).encode(),
                    self.auth(base["old_tokens"]["preview_a"], {"Content-Type": "application/json"}),
                )
                self.assertEqual(old_prev.status, 401, "old preview credential must fail with 401")

                # Re-issue fresh credentials for restored Spaces.
                def reissue(space, principal, scope):
                    raw = self.run_cli(
                        "identity", "issue", "--space", space, "--principal", principal,
                        "--scope", scope, "--ttl", "3600", db=restored_db,
                    ).stdout.strip()
                    return json.loads(raw)["token"]

                p = base["principals"]
                new_tokens = {
                    "admin_a": reissue(base["space_a"], p["admin_a"], "manage"),
                    "editor_a": reissue(base["space_a"], p["editor_a"], "manage"),
                    "delivery_a": reissue(base["space_a"], p["delivery_a"], "delivery"),
                    "preview_a": reissue(base["space_a"], p["preview_a"], "preview"),
                    "admin_b": reissue(base["space_b"], p["admin_b"], "manage"),
                    "delivery_b": reissue(base["space_b"], p["delivery_b"], "delivery"),
                }

                # Even with a re-issued preview service credential, old preview grants & snapshots fail!
                for secret in (base["saved_grant_secret"], base["cand_grant_secret"]):
                    ex = srv.request(
                        "POST", "/v1/preview/exchange",
                        json.dumps({"secret": secret}).encode(),
                        self.auth(new_tokens["preview_a"], {"Content-Type": "application/json"}),
                    )
                    self.assertIn(ex.status, (401, 404), f"revoked preview grant must be rejected, got {ex.status}")

                with sqlite3.connect(restored_db) as conn:
                    self.assertEqual(conn.execute("SELECT count(*) FROM preview_snapshots").fetchone()[0], 0)

                # Verify matching revisions, roles, translations, locales, assets, and public delivery JSON!
                self.assertEqual(
                    self.api_json(srv, "GET", f"/v1/manage/entries/{base['guide_id']}/revisions", new_tokens["admin_a"]),
                    base["revisions_a"],
                )
                self.assertEqual(
                    self.api_json(srv, "GET", f"/v1/manage/entries/{base['guide_id']}/translations", new_tokens["admin_a"]),
                    base["translations_a"],
                )
                self.assertEqual(
                    self.api_json(srv, "GET", "/v1/manage/locales", new_tokens["admin_a"]),
                    base["locales_a"],
                )
                self.assertEqual(
                    self.api_json(
                        srv, "POST", "/v1/manage/policy/capabilities", new_tokens["editor_a"],
                        {"scope": {"kind": "space", "id": base["space_a"]}, "principal_id": p["editor_a"]},
                    ),
                    base["editor_caps"],
                )
                self.assertEqual(
                    self.api_json(
                        srv, "POST", "/v1/manage/policy/directory", new_tokens["admin_a"],
                        {"scope": {"kind": "space", "id": base["space_a"]}, "limit": 100, "offset": 0},
                    ),
                    base["policy_dir"],
                )
                self.assertEqual(
                    self.api_json(srv, "GET", f"/v1/delivery/entries/{base['guide_id']}?locale=en", new_tokens["delivery_a"]),
                    base["delivery_a_en"],
                )
                self.assertEqual(
                    self.api_json(srv, "GET", f"/v1/delivery/entries/{base['guide_id']}?locale=fr", new_tokens["delivery_a"]),
                    base["delivery_a_fr"],
                )
                self.assertEqual(
                    self.api_json(srv, "GET", "/v1/delivery/entries", new_tokens["delivery_a"]),
                    base["delivery_a_list"],
                )
                self.assertEqual(
                    self.api_json(srv, "GET", "/v1/delivery/entries", new_tokens["delivery_b"]),
                    base["delivery_b_list"],
                )

                # Verify asset bytes (released public, private manage, Space B private, and variant regeneration).
                rel_bytes = srv.request(
                    "GET", f"/v1/delivery/assets/{base['released_asset_id']}", headers=self.auth(new_tokens["delivery_a"])
                )
                self.assertEqual((rel_bytes.status, rel_bytes.body), (200, base["png_bytes"]))
                priv_public = srv.request(
                    "GET", f"/v1/delivery/assets/{base['private_asset_id']}", headers=self.auth(new_tokens["delivery_a"])
                )
                self.assertEqual(priv_public.status, 404)
                priv_bytes = srv.request(
                    "GET", f"/v1/manage/assets/{base['private_asset_id']}/content", headers=self.auth(new_tokens["admin_a"])
                )
                self.assertEqual((priv_bytes.status, priv_bytes.body), (200, base["pdf_bytes"]))
                priv_b = srv.request(
                    "GET", f"/v1/manage/assets/{base['asset_b_id']}/content", headers=self.auth(new_tokens["admin_b"])
                )
                self.assertEqual((priv_b.status, priv_b.body), (200, base["priv_b_bytes"]))
                regen_var = srv.request(
                    "GET", f"/v1/delivery/assets/{base['released_asset_id']}/variants/thumb",
                    headers=self.auth(new_tokens["delivery_a"]),
                )
                self.assertEqual(regen_var.status, 200)

                # Verify installation.restore audit event is visible via scoped audit API in both Spaces.
                for tok in (new_tokens["admin_a"], new_tokens["admin_b"]):
                    audit = self.api_json(srv, "GET", "/v1/manage/audit?action=installation.restore", tok)
                    self.assertEqual(len(audit["items"]), 1)
                    self.assertEqual(audit["items"][0]["action"], "installation.restore")

                # 4. Outbound jobs MUST remain paused until explicitly resumed!
                self.assertEqual(
                    self.run_cli("jobs", "run-schedules", "--space", base["space_a"], db=restored_db).stdout.strip(),
                    "0",
                )
                sched_before = self.api_json(
                    srv, "GET", f"/v1/manage/entries/{base['sched_entry_id']}", new_tokens["admin_a"]
                )
                self.assertIsNone(sched_before["published_revision_id"])

                wh_env = {"SANGUINE_WEBHOOK_TEST": hook_secret}
                self.assertEqual(
                    self.run_cli(
                        "webhooks", "run", "--space", base["space_a"], "--allow-loopback",
                        db=restored_db, extra_env=wh_env,
                    ).stdout.strip(),
                    "0",
                )
                self.assertEqual(len(received), 0)

                # Resume schedules/outbox -> now scheduled publication runs!
                resumed_jobs = json.loads(
                    self.run_cli("jobs", "resume", "--space", base["space_a"], db=restored_db).stdout
                )
                self.assertGreaterEqual(resumed_jobs["resumed"], 1)
                ran_sched = int(
                    self.run_cli("jobs", "run-schedules", "--space", base["space_a"], db=restored_db).stdout.strip()
                )
                self.assertEqual(ran_sched, 1)
                sched_after = self.api_json(
                    srv, "GET", f"/v1/manage/entries/{base['sched_entry_id']}", new_tokens["admin_a"]
                )
                self.assertIsNotNone(sched_after["published_revision_id"])

                # Resume webhooks -> now signed webhook delivers!
                resumed_wh = json.loads(
                    self.run_cli("webhooks", "resume", "--space", base["space_a"], db=restored_db).stdout
                )
                self.assertGreaterEqual(resumed_wh["resumed"], 1)
                ran_wh = int(
                    self.run_cli(
                        "webhooks", "run", "--space", base["space_a"], "--allow-loopback",
                        db=restored_db, extra_env=wh_env,
                    ).stdout.strip()
                )
                self.assertGreaterEqual(ran_wh, 1)
                self.assertGreaterEqual(len(received), 1)
                _, headers, raw_body = received[0]
                expected_sig = "sha256=" + hmac.new(hook_secret.encode(), raw_body, hashlib.sha256).hexdigest()
                self.assertEqual(headers["X-Sanguine-Signature"], expected_sig)

            # 5. Directory backup also restores cleanly into explicitly empty DB file + empty media dir!
            empty_db = root / "from-dir" / "empty.sqlite3"
            empty_media = root / "from-dir" / "empty-media"
            empty_media.mkdir(parents=True)
            empty_db.write_bytes(b"")
            dir_restore = json.loads(
                self.run_cli(
                    "restore", "--from", str(backup_dir),
                    "--db", str(empty_db), "--media-dir", str(empty_media),
                ).stdout
            )
            self.assertEqual(dir_restore["media_blob_count"], 3)

            # 6. Refusal to overwrite existing non-empty DB, non-empty media dir, or WAL sidecar.
            orig_db_bytes = empty_db.read_bytes()
            empty_media_2 = root / "overwrite-check" / "empty-media"
            empty_media_2.mkdir(parents=True)
            fail_db = self.run_cli(
                "restore", "--from", str(backup_tgz),
                "--db", str(empty_db), "--media-dir", str(empty_media_2),
                expect=1,
            )
            self.assertIn("target_exists", fail_db.stderr)
            self.assertEqual(empty_db.read_bytes(), orig_db_bytes)

            fresh_db = root / "overwrite-check" / "fresh.sqlite3"
            fail_media = self.run_cli(
                "restore", "--from", str(backup_tgz),
                "--db", str(fresh_db), "--media-dir", str(empty_media),
                expect=1,
            )
            self.assertIn("target_exists", fail_media.stderr)
            self.assertFalse(fresh_db.exists())

            # Sidecar WAL blocks restore even if main DB file is absent.
            wal_db = root / "overwrite-check" / "walonly.sqlite3"
            Path(f"{wal_db}-wal").write_bytes(b"stale-wal")
            fail_wal = self.run_cli(
                "restore", "--from", str(backup_tgz),
                "--db", str(wal_db), "--media-dir", str(empty_media_2),
                expect=1,
            )
            self.assertIn("target_exists", fail_wal.stderr)
            self.assertFalse(wal_db.exists())

    def test_corrupt_truncated_traversal_symlink_and_schema_mismatch_fail_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src_db = root / "src" / "sanguine.sqlite3"
            src_media = root / "src" / "media"
            src_db.parent.mkdir()
            self.run_cli("migrate", db=src_db, media_dir=src_media)
            space = self.run_cli("identity", "create-space", "--locale", "en", db=src_db).stdout.strip()
            admin = self.run_cli("identity", "provision", "--space", space, "--kind", "user", "--name", "Admin", db=src_db).stdout.strip()
            self.run_cli("identity", "first-admin", "--space", space, "--principal", admin, db=src_db)
            token = json.loads(
                self.run_cli("identity", "issue", "--space", space, "--principal", admin, "--scope", "manage", "--ttl", "3600", db=src_db).stdout
            )["token"]

            # Seed one real media asset so we can test missing/corrupted blobs too.
            with local_server(database=src_db, media_dir=src_media, timeout_ms=4000) as srv:
                folder = self.api_json(srv, "POST", "/v1/manage/folders", token, {"name": "F"}, expect=201)
                up = srv.request(
                    "POST",
                    f"/v1/manage/assets?folder_id={folder['id']}&filename=doc.pdf",
                    make_pdf(),
                    self.auth(token, {"Content-Type": "application/pdf"}),
                )
                self.assertEqual(up.status, 201, up.body)

            good_tgz = root / "good.tar.gz"
            good_dir = root / "good-dir"
            self.run_cli("backup", "--out", str(good_tgz), db=src_db, media_dir=src_media)
            self.run_cli("backup", "--out", str(good_dir), db=src_db, media_dir=src_media)

            target_parent = root / "untouched-target"
            target_db = target_parent / "app.sqlite3"
            target_media = target_parent / "media"

            def assert_fails_cleanly(bad_source: Path, label: str):
                proc = self.run_cli(
                    "restore", "--from", str(bad_source),
                    "--db", str(target_db), "--media-dir", str(target_media),
                    expect=1,
                )
                self.assertTrue(proc.stderr.strip(), f"{label}: expected stderr diagnostic")
                self.assertFalse(target_parent.exists(), f"{label}: target directory must remain untouched")

            # 1. Truncated .tar.gz archive.
            trunc_tgz = root / "truncated.tar.gz"
            raw_tgz = good_tgz.read_bytes()
            trunc_tgz.write_bytes(raw_tgz[: len(raw_tgz) // 2])
            assert_fails_cleanly(trunc_tgz, "truncated gzip archive")

            # 2. Truncated uncompressed .tar archive.
            trunc_tar = root / "truncated.tar"
            raw_tar = gzip.decompress(raw_tgz)
            trunc_tar.write_bytes(raw_tar[:700])
            assert_fails_cleanly(trunc_tar, "truncated tar archive")

            # 3. Corrupted blob byte inside .tar.gz archive (checksum mismatch).
            corrupt_tgz = root / "corrupt-blob.tar.gz"
            with tarfile.open(good_tgz, "r:gz") as zin, tarfile.open(corrupt_tgz, "w:gz", format=tarfile.USTAR_FORMAT) as zout:
                for member in zin.getmembers():
                    f = zin.extractfile(member)
                    if f is None:
                        zout.addfile(member)
                    else:
                        data = bytearray(f.read())
                        if member.name.startswith("media/blobs/"):
                            data[0] ^= 0xFF
                        info = tarfile.TarInfo(member.name)
                        info.size = len(data)
                        info.mode = 0o600
                        zout.addfile(info, io.BytesIO(bytes(data)))
            assert_fails_cleanly(corrupt_tgz, "corrupted blob checksum")

            # 4. Path traversal entry (`../pwned.txt`) inside .tar.gz archive.
            trav_tgz = root / "traversal.tar.gz"
            with tarfile.open(good_tgz, "r:gz") as zin, tarfile.open(trav_tgz, "w:gz", format=tarfile.USTAR_FORMAT) as zout:
                for member in zin.getmembers():
                    f = zin.extractfile(member)
                    if f is None:
                        zout.addfile(member)
                    else:
                        data = f.read()
                        info = tarfile.TarInfo(member.name)
                        info.size = len(data)
                        info.mode = 0o600
                        zout.addfile(info, io.BytesIO(data))
                evil = tarfile.TarInfo("../pwned.txt")
                evil.size = 4
                evil.mode = 0o600
                zout.addfile(evil, io.BytesIO(b"evil"))
            assert_fails_cleanly(trav_tgz, "path traversal archive")
            self.assertFalse((root / "pwned.txt").exists())

            # 5. Symlink entry inside .tar.gz archive.
            sym_tgz = root / "symlink.tar.gz"
            with tarfile.open(good_tgz, "r:gz") as zin, tarfile.open(sym_tgz, "w:gz", format=tarfile.USTAR_FORMAT) as zout:
                for member in zin.getmembers():
                    f = zin.extractfile(member)
                    if f is None:
                        zout.addfile(member)
                    else:
                        data = f.read()
                        info = tarfile.TarInfo(member.name)
                        info.size = len(data)
                        info.mode = 0o600
                        zout.addfile(info, io.BytesIO(data))
                sinfo = tarfile.TarInfo("media/blobs/deadbeef")
                sinfo.type = tarfile.SYMTYPE
                sinfo.linkname = "/etc/passwd"
                zout.addfile(sinfo)
            assert_fails_cleanly(sym_tgz, "symlink archive")

            # 6. Missing blob referenced by DB (even if removed from manifest too!).
            missing_blob_dir = root / "missing-blob-dir"
            shutil.copytree(good_dir, missing_blob_dir)
            mf = json.loads((missing_blob_dir / "manifest.json").read_text())
            for item in list(mf["files"]):
                if item["path"].startswith("media/blobs/"):
                    (missing_blob_dir / item["path"]).unlink()
            mf["files"] = [x for x in mf["files"] if x["path"] == "database.sqlite3"]
            (missing_blob_dir / "manifest.json").write_text(json.dumps(mf))
            assert_fails_cleanly(missing_blob_dir, "missing blob referenced by DB")

            # 7. Truncated SQLite file (even with recomputed manifest checksum!).
            trunc_sql_dir = root / "trunc-sql-dir"
            shutil.copytree(good_dir, trunc_sql_dir)
            db_file = trunc_sql_dir / "database.sqlite3"
            trunc_bytes = db_file.read_bytes()[:256]
            db_file.write_bytes(trunc_bytes)
            mf = json.loads((trunc_sql_dir / "manifest.json").read_text())
            for item in mf["files"]:
                if item["path"] == "database.sqlite3":
                    item["byte_size"] = len(trunc_bytes)
                    item["sha256"] = hashlib.sha256(trunc_bytes).hexdigest()
            (trunc_sql_dir / "manifest.json").write_text(json.dumps(mf))
            assert_fails_cleanly(trunc_sql_dir, "truncated SQLite file")

            # 8. Schema version mismatch in manifest.json.
            schema_dir = root / "schema-mismatch-dir"
            shutil.copytree(good_dir, schema_dir)
            mf = json.loads((schema_dir / "manifest.json").read_text())
            mf["schema_version"] = 999
            (schema_dir / "manifest.json").write_text(json.dumps(mf))
            assert_fails_cleanly(schema_dir, "schema version mismatch")


if __name__ == "__main__":
    unittest.main()
