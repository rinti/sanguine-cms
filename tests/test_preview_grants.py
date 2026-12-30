"""Live loopback HTTP integration tests for short-lived preview grant issuance and revocation."""

import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import time
import unittest

from local_http import BINARY, local_server
from test_entries_api import article_content

HEX64 = re.compile(r"^[0-9a-f]{64}$")


def now_ms():
    return time.time_ns() // 1_000_000


class PreviewGrantsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "preview.sqlite3"
        self.media_dir = self.root / "media-store"
        self.cli("migrate")

        self.space = self.cli("identity", "create-space", "--locale", "en")
        self.other_space = self.cli("identity", "create-space", "--locale", "en")

        self.owner = self.provision(self.space, "user", "Owner")
        self.viewer = self.provision(self.space, "user", "Viewer")
        self.previewer = self.provision(self.space, "user", "Previewer")
        self.preview_only = self.provision(self.space, "user", "PreviewOnly")
        self.entry_admin = self.provision(self.space, "user", "EntryAdmin")
        self.outsider = self.provision(self.other_space, "user", "Outsider")

        self.web_service = self.provision(self.space, "service", "preview-web")
        self.disabled_service = self.provision(self.space, "service", "preview-disabled")
        self.cli("identity", "disable", "--space", self.space, "--principal", self.disabled_service)
        self.delivery_service = self.provision(self.space, "service", "delivery-svc")
        self.other_service = self.provision(self.other_space, "service", "other-web")

        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.owner)
        self.cli("identity", "first-admin", "--space", self.other_space, "--principal", self.outsider)

        self.tokens = {
            "owner": self.issue(self.space, self.owner, "manage"),
            "viewer": self.issue(self.space, self.viewer, "manage"),
            "previewer": self.issue(self.space, self.previewer, "manage"),
            "preview_only": self.issue(self.space, self.preview_only, "manage"),
            "entry_admin": self.issue(self.space, self.entry_admin, "manage"),
            "outsider": self.issue(self.other_space, self.outsider, "manage"),
            "identity_only": self.issue(self.space, self.owner, "identity"),
            "delivery": self.issue(self.space, self.delivery_service, "delivery"),
        }
        self.policy_version = 2

        self.audiences = [
            {
                "audience": "web",
                "space_id": self.space,
                "principal_id": self.web_service,
                "handoff_url": "https://preview.example.com/handoff",
            },
            {
                "audience": "disabled-svc",
                "space_id": self.space,
                "principal_id": self.disabled_service,
                "handoff_url": "https://disabled.example.com/handoff",
            },
            {
                "audience": "user-bound",
                "space_id": self.space,
                "principal_id": self.viewer,
                "handoff_url": "https://user.example.com/handoff",
            },
            {
                "audience": "other-web",
                "space_id": self.other_space,
                "principal_id": self.other_service,
                "handoff_url": "https://other.example.com/handoff",
            },
        ]
        ctx = local_server(
            database=self.db,
            media_dir=self.media_dir,
            timeout_ms=4000,
            extra_env={"SANGUINE_PREVIEW_AUDIENCES": json.dumps(self.audiences)},
        )
        self.server = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)

    def cli(self, *args, status=0, extra_env=None):
        env = dict(os.environ, SANGUINE_DB_PATH=str(self.db), SANGUINE_MEDIA_DIR=str(self.media_dir))
        if extra_env:
            env.update(extra_env)
        res = subprocess.run([BINARY, *args], cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(res.returncode, status, res.stderr)
        return res.stdout.strip()

    def provision(self, space, kind, name):
        return self.cli("identity", "provision", "--space", space, "--kind", kind, "--name", name)

    def issue(self, space, principal, scope="manage", ttl=600):
        raw = self.cli(
            "identity", "issue", "--space", space, "--principal", principal, "--scope", scope, "--ttl", str(ttl),
        )
        return json.loads(raw)["token"]

    def req(self, method, path, data=None, who="owner", extra_headers=None):
        headers = {}
        if who is not None:
            headers["Authorization"] = f"Bearer {self.tokens[who]}"
        if data is not None:
            headers["Content-Type"] = "application/json"
        if extra_headers:
            headers.update(extra_headers)
        body = json.dumps(data).encode("utf-8") if isinstance(data, (dict, list)) else data
        return self.server.request(method, path, body, headers)

    def grant(self, scope_kind, scope_id, principal_id, action):
        reply = self.req("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": scope_kind, "id": scope_id},
            "version": self.policy_version,
            "add": True,
            "value": {"subject": "principal", "id": principal_id, "action": action},
        })
        self.assertEqual(reply.status, 200, reply.body)
        self.policy_version = reply.json()["version"]

    def create_entry(self, slug, who="owner"):
        reply = self.req("POST", "/v1/manage/entries", {
            "type_key": "article",
            "slug": slug,
            "title": slug.title(),
            "content": article_content(slug.title()),
        }, who=who)
        self.assertEqual(reply.status, 201, reply.body)
        return reply.json()

    def assert_no_store(self, reply):
        self.assertEqual(reply.headers.get("Cache-Control"), "private, no-store")
        self.assertEqual(reply.headers.get("X-Content-Type-Options"), "nosniff")

    def test_discover_only_active_destinations_with_entry_preview_access(self):
        entry = self.create_entry("discover")
        path = f"/v1/manage/entries/{entry['id']}/preview-destinations"
        self.grant("entry", entry["id"], self.viewer, "view_draft")
        self.grant("entry", entry["id"], self.preview_only, "preview")
        for who, status in [(None, 401), ("viewer", 403), ("identity_only", 403),
                            ("preview_only", 404), ("outsider", 404)]:
            response = self.req("GET", path, who=who)
            self.assertEqual(response.status, status)
            self.assert_no_store(response)
        self.grant("entry", entry["id"], self.viewer, "preview")
        response = self.req("GET", path, who="viewer")
        self.assert_no_store(response)
        self.assertEqual(response.status, 200)
        self.assertEqual(response.json(), [{"audience": "web", "handoff_url": "https://preview.example.com/handoff"}])
        self.assertEqual(self.req("GET", path + "?extra=1").status, 400)
        self.assertEqual(self.req("GET", path, {}).status, 400)
        self.cli("identity", "disable", "--space", self.space, "--principal", self.web_service)
        self.assertEqual(self.req("GET", path).json(), [])

    def test_issue_revoke_permissions_validation_and_zero_secret_leakage(self):
        entry_a = self.create_entry("alpha")
        entry_b = self.create_entry("beta")
        foreign = self.create_entry("foreign", who="outsider")

        # Save a second revision on entry_a so we can verify pinning an older saved revision.
        saved_a = self.req("PUT", f"/v1/manage/entries/{entry_a['id']}/draft", {
            "expected_version": entry_a["version"],
            "title": "Alpha v2",
            "content": article_content("Alpha v2"),
        })
        self.assertEqual(saved_a.status, 200, saved_a.body)
        first_rev = entry_a["draft_revision_id"]
        second_rev = saved_a.json()["draft_revision_id"]
        self.assertNotEqual(first_rev, second_rev)

        self.grant("entry", entry_a["id"], self.viewer, "view_draft")
        self.grant("entry", entry_a["id"], self.previewer, "view_draft")
        self.grant("entry", entry_a["id"], self.previewer, "preview")
        self.grant("entry", entry_a["id"], self.preview_only, "preview")
        self.grant("entry", entry_a["id"], self.entry_admin, "admin")

        url_a = f"/v1/manage/entries/{entry_a['id']}/previews"
        url_b = f"/v1/manage/entries/{entry_b['id']}/previews"
        valid_body = {"revision_id": first_rev, "audience": "web", "ttl_seconds": 120}

        # Unauthorized & cross-scope issuance checks (all carry Cache-Control: private, no-store).
        for who, expected_status in (
            (None, 401),
            ("identity_only", 403),
            ("delivery", 403),
            ("viewer", 403),
            ("preview_only", 404),
            ("outsider", 404),
        ):
            reply = self.req("POST", url_a, valid_body, who=who)
            self.assertEqual(reply.status, expected_status, (who, reply.body))
            self.assert_no_store(reply)

        # Previewer scoped only to entry_a cannot issue on entry_b.
        r_cross_entry_role = self.req(
            "POST", url_b, {"revision_id": entry_b["draft_revision_id"], "audience": "web", "ttl_seconds": 60},
            who="previewer",
        )
        self.assertEqual(r_cross_entry_role.status, 404)
        self.assert_no_store(r_cross_entry_role)

        # Cross-Entry, cross-Space, and missing revision mismatches return 404.
        for bad_rev in (entry_b["draft_revision_id"], foreign["draft_revision_id"], "no-such-rev"):
            reply = self.req("POST", url_a, {"revision_id": bad_rev, "audience": "web", "ttl_seconds": 60})
            self.assertEqual(reply.status, 404, (bad_rev, reply.body))
            self.assertEqual(reply.json()["error"]["code"], "not_found")
            self.assert_no_store(reply)

        # Unknown, cross-Space, disabled-service, and user-bound audiences return 400.
        for bad_aud in ("missing", "other-web", "disabled-svc", "user-bound", "bad/name"):
            reply = self.req("POST", url_a, {"revision_id": first_rev, "audience": bad_aud, "ttl_seconds": 60})
            self.assertEqual(reply.status, 400, (bad_aud, reply.body))
            self.assertEqual(reply.json()["error"], {"code": "unknown_audience", "path": "/audience"})
            self.assert_no_store(reply)

        # TTL above 300s and invalid TTL values are rejected with 400.
        for bad_ttl in (301, 600, 0, -1, 12.5, "60", True, None):
            reply = self.req("POST", url_a, {"revision_id": first_rev, "audience": "web", "ttl_seconds": bad_ttl})
            self.assertEqual(reply.status, 400, (bad_ttl, reply.body))
            self.assertEqual(reply.json()["error"]["path"], "/ttl_seconds")
            self.assert_no_store(reply)

        # Unknown JSON keys, query params, and wrong method/media type are rejected without reflecting secrets.
        probe_secret = "probe_raw_secret_never_reflect_1234567890"
        r_unknown = self.req("POST", url_a, {"revision_id": first_rev, "audience": "web", probe_secret: "x"})
        self.assertEqual(r_unknown.status, 400)
        self.assertNotIn(probe_secret, r_unknown.body.decode("utf-8"))
        self.assert_no_store(r_unknown)

        r_query = self.req("POST", f"{url_a}?secret={probe_secret}", valid_body)
        self.assertEqual(r_query.status, 400)
        self.assertNotIn(probe_secret, r_query.body.decode("utf-8"))
        self.assert_no_store(r_query)

        r_method = self.req("GET", url_a)
        self.assertEqual(r_method.status, 405)
        self.assert_no_store(r_method)

        r_media = self.req("POST", url_a, b'{"revision_id":"x"}', extra_headers={"Content-Type": "text/plain"})
        self.assertEqual(r_media.status, 415)
        self.assert_no_store(r_media)

        # Authorized issuance by scoped previewer with TTL=120s and by owner with default/cap TTL=300s.
        before_ms = now_ms()
        r1 = self.req("POST", url_a, {"revision_id": first_rev, "audience": "web", "ttl_seconds": 120}, who="previewer")
        after_ms = now_ms()
        self.assertEqual(r1.status, 201, r1.body)
        self.assert_no_store(r1)
        g1 = r1.json()
        self.assertEqual(set(g1.keys()), {"grant_id", "secret", "audience", "expires_at_ms"})
        self.assertEqual(g1["audience"], "web")
        self.assertRegex(g1["secret"], HEX64)
        self.assertGreaterEqual(g1["expires_at_ms"], before_ms + 120_000)
        self.assertLessEqual(g1["expires_at_ms"], after_ms + 120_000)

        r2 = self.req("POST", url_a, {"revision_id": second_rev, "audience": "web", "ttl_seconds": 300}, who="owner")
        self.assertEqual(r2.status, 201, r2.body)
        self.assert_no_store(r2)
        g2 = r2.json()
        self.assertRegex(g2["secret"], HEX64)
        self.assertNotEqual(g2["secret"], g1["secret"])
        self.assertNotEqual(g2["grant_id"], g1["grant_id"])

        # Omitted ttl_seconds defaults cleanly to 300s.
        before_default = now_ms()
        r3 = self.req("POST", url_b, {"revision_id": entry_b["draft_revision_id"], "audience": "web"}, who="owner")
        after_default = now_ms()
        self.assertEqual(r3.status, 201, r3.body)
        self.assert_no_store(r3)
        g3 = r3.json()
        self.assertGreaterEqual(g3["expires_at_ms"], before_default + 300_000)
        self.assertLessEqual(g3["expires_at_ms"], after_default + 300_000)

        # Cross-scope and unauthorized revocation denials.
        revoke_g1 = f"{url_a}/{g1['grant_id']}"
        for who, expected_status in ((None, 401), ("identity_only", 403), ("delivery", 403), ("viewer", 403), ("outsider", 404)):
            reply = self.req("DELETE", revoke_g1, who=who)
            self.assertEqual(reply.status, expected_status, (who, reply.body))
            self.assert_no_store(reply)

        # Cross-Entry grant revocation (entry_b URL with entry_a's grant_id) returns 404 and leaves g1 unrevoked.
        r_wrong_entry = self.req("DELETE", f"{url_b}/{g1['grant_id']}")
        self.assertEqual(r_wrong_entry.status, 404)
        self.assert_no_store(r_wrong_entry)

        # Previewer scoped to entry_a cannot revoke entry_b's grant.
        r_wrong_scope = self.req("DELETE", f"{url_b}/{g3['grant_id']}", who="previewer")
        self.assertEqual(r_wrong_scope.status, 404)
        self.assert_no_store(r_wrong_scope)

        # Non-empty body or query string on DELETE rejected with 400.
        r_del_body = self.req("DELETE", revoke_g1, {"unexpected": 1})
        self.assertEqual(r_del_body.status, 400)
        self.assert_no_store(r_del_body)

        r_del_query = self.req("DELETE", f"{revoke_g1}?force=1")
        self.assertEqual(r_del_query.status, 400)
        self.assert_no_store(r_del_query)

        # Atomic rollback if audit insert fails during revocation.
        with sqlite3.connect(self.db) as db:
            db.execute("""
                CREATE TRIGGER reject_preview_revoke BEFORE INSERT ON audit_events
                WHEN NEW.action = 'preview.revoke'
                BEGIN SELECT RAISE(ABORT, 'rollback'); END
            """)
            r_fail = self.req("DELETE", revoke_g1, who="entry_admin")
            self.assertEqual(r_fail.status, 500)
            self.assert_no_store(r_fail)
            self.assertIsNone(
                db.execute("SELECT revoked_at_ms FROM preview_grants WHERE id = ?", (g1["grant_id"],)).fetchone()[0]
            )
            db.execute("DROP TRIGGER reject_preview_revoke")

        # Idempotent revocation by entry_admin then repeated by previewer.
        rev1 = self.req("DELETE", revoke_g1, who="entry_admin")
        self.assertEqual(rev1.status, 200, rev1.body)
        self.assert_no_store(rev1)
        rev1_body = rev1.json()
        self.assertEqual(rev1_body["grant_id"], g1["grant_id"])
        self.assertEqual(rev1_body["entry_id"], entry_a["id"])
        self.assertEqual(rev1_body["revision_id"], first_rev)
        self.assertEqual(rev1_body["audience"], "web")
        self.assertIsInstance(rev1_body["revoked_at_ms"], int)
        self.assertNotIn("secret", rev1_body)

        time.sleep(0.02)
        rev2 = self.req("DELETE", revoke_g1, who="previewer")
        self.assertEqual(rev2.status, 200, rev2.body)
        self.assert_no_store(rev2)
        self.assertEqual(rev2.json(), rev1_body)

        # Inspect SQLite rows, audit API, outbox, and server logs for digest integrity and zero raw secrets.
        issued_secrets = [g1["secret"], g2["secret"], g3["secret"]]
        expected_digests = {
            g["grant_id"]: hashlib.sha256(g["secret"].encode("utf-8")).hexdigest()
            for g in (g1, g2, g3)
        }
        with sqlite3.connect(self.db) as db:
            grant_rows = db.execute(
                "SELECT id, space_id, entry_id, revision_id, audience, secret_digest, issued_by, issued_at_ms, expires_at_ms, consumed_at_ms, revoked_at_ms FROM preview_grants"
            ).fetchall()
            self.assertEqual(len(grant_rows), 3)
            for row in grant_rows:
                self.assertEqual(row[5], expected_digests[row[0]])
                row_text = " ".join(str(col) for col in row)
                for raw_secret in issued_secrets:
                    self.assertNotIn(raw_secret, row_text)
                if row[0] == g1["grant_id"]:
                    self.assertEqual(row[10], rev1_body["revoked_at_ms"])
                else:
                    self.assertIsNone(row[10])

            # Exactly 3 preview.issue events and 1 preview.revoke event (idempotency verified).
            self.assertEqual(
                db.execute("SELECT count(*) FROM audit_events WHERE action = 'preview.issue'").fetchone(),
                (3,),
            )
            self.assertEqual(
                db.execute("SELECT count(*) FROM audit_events WHERE action = 'preview.revoke'").fetchone(),
                (1,),
            )
            all_audit = " ".join(str(r) for r in db.execute("SELECT * FROM audit_events").fetchall())
            all_outbox = " ".join(str(r) for r in db.execute("SELECT * FROM outbox").fetchall())
            for raw_secret in issued_secrets + [probe_secret] + list(expected_digests.values()):
                self.assertNotIn(raw_secret, all_audit)
                self.assertNotIn(raw_secret, all_outbox)
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

        # Audit API exposes preview.issue and preview.revoke events for entry_a without secrets.
        audit_reply = self.req("GET", f"/v1/manage/audit?entry_id={entry_a['id']}&action=preview.revoke")
        self.assertEqual(audit_reply.status, 200, audit_reply.body)
        audit_items = audit_reply.json()["items"]
        self.assertEqual(len(audit_items), 1)
        self.assertEqual(audit_items[0]["target_kind"], "preview_grant")
        self.assertEqual(audit_items[0]["target_id"], g1["grant_id"])
        for raw_secret in issued_secrets:
            self.assertNotIn(raw_secret, audit_reply.body.decode("utf-8"))

        # Server stderr log contains zero raw secrets or bearer tokens.
        server_log = self.server.log.read_text(encoding="utf-8")
        for sensitive in issued_secrets + [probe_secret] + list(self.tokens.values()) + list(expected_digests.values()):
            self.assertNotIn(sensitive, server_log)

    def test_invalid_preview_audience_config_rejected_at_startup(self):
        for bad in (
            "not-json",
            "{}",
            json.dumps([{"audience": "web", "space_id": self.space, "principal_id": self.web_service, "handoff_url": "javascript:alert(1)"}]),
            json.dumps([{"audience": "web", "space_id": self.space, "principal_id": self.web_service, "handoff_url": "https://preview.example.com/p?secret=1"}]),
        ):
            self.cli("config", status=2, extra_env={"SANGUINE_PREVIEW_AUDIENCES": bad})


if __name__ == "__main__":
    unittest.main()
