"""Live loopback HTTP integration tests for single-use preview grant exchange."""

import hashlib
import html
import http.server
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

from local_http import BINARY, local_server
from test_entries_api import article_content


class PreviewExchangeCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "preview_exchange.sqlite3"
        self.media_dir = self.root / "media-store"
        self.cli("migrate")

        self.space = self.cli("identity", "create-space", "--locale", "en")
        self.other_space = self.cli("identity", "create-space", "--locale", "en")

        self.owner = self.provision(self.space, "user", "Owner")
        self.previewer = self.provision(self.space, "user", "Previewer")
        self.doomed_issuer = self.provision(self.space, "user", "DoomedIssuer")
        self.outsider = self.provision(self.other_space, "user", "Outsider")

        self.web_service = self.provision(self.space, "service", "preview-web")
        self.alt_service = self.provision(self.space, "service", "preview-alt")
        self.other_service = self.provision(self.other_space, "service", "other-web")

        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.owner)
        self.cli("identity", "first-admin", "--space", self.other_space, "--principal", self.outsider)

        # User principals cannot be issued preview-scoped credentials.
        self.cli(
            "identity", "issue", "--space", self.space, "--principal", self.owner,
            "--scope", "preview", "--ttl", "60", status=1,
        )

        self.tokens = {
            "owner": self.issue(self.space, self.owner, "manage"),
            "previewer": self.issue(self.space, self.previewer, "manage"),
            "doomed_issuer": self.issue(self.space, self.doomed_issuer, "manage"),
            "outsider": self.issue(self.other_space, self.outsider, "manage"),
            "identity_only": self.issue(self.space, self.owner, "identity"),
            "delivery": self.issue(self.space, self.web_service, "delivery"),
            "web_preview": self.issue(self.space, self.web_service, "preview"),
            "alt_preview": self.issue(self.space, self.alt_service, "preview"),
            "other_preview": self.issue(self.other_space, self.other_service, "preview"),
        }
        self.policy_version = 1

        self.audiences = [
            {
                "audience": "web",
                "space_id": self.space,
                "principal_id": self.web_service,
                "handoff_url": "https://preview.example.com/handoff",
            },
            {
                "audience": "alt",
                "space_id": self.space,
                "principal_id": self.alt_service,
                "handoff_url": "https://alt.example.com/handoff",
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

    def edit_grant(self, scope_kind, scope_id, principal_id, action, add=True):
        reply = self.req("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": scope_kind, "id": scope_id},
            "version": self.policy_version,
            "add": add,
            "value": {"subject": "principal", "id": principal_id, "action": action},
        })
        self.assertEqual(reply.status, 200, reply.body)
        self.policy_version = reply.json()["version"]

    def issue_grant(self, entry_id, revision_id, audience="web", ttl_seconds=120, who="owner"):
        reply = self.req("POST", f"/v1/manage/entries/{entry_id}/previews", {
            "revision_id": revision_id,
            "audience": audience,
            "ttl_seconds": ttl_seconds,
        }, who=who)
        self.assertEqual(reply.status, 201, reply.body)
        self.assert_no_store(reply)
        return reply.json()

    def assert_no_store(self, reply):
        self.assertEqual(reply.headers.get("Cache-Control"), "private, no-store")
        self.assertEqual(reply.headers.get("X-Content-Type-Options"), "nosniff")


class PreviewExchangeTest(PreviewExchangeCase):
    def test_race_denials_pinned_revision_visibility_expansion_and_zero_leakage(self):
        # Create an article containing non-public fields (editorial_status, internal_notes, author.internal_email).
        v1_content = article_content("Pinned Story v1")
        v1_content["editorial_status"] = "embargoed"
        v1_content["internal_notes"] = "private admin note must never leak"
        v1_content["author"]["internal_email"] = "admin@internal.invalid"

        created = self.req("POST", "/v1/manage/entries", {
            "type_key": "article",
            "slug": "pinned-story",
            "title": "Pinned Story v1",
            "content": v1_content,
        })
        self.assertEqual(created.status, 201, created.body)
        entry = created.json()
        entry_id = entry["id"]
        rev1 = entry["draft_revision_id"]

        # Grant previewer and doomed_issuer view_draft + preview on entry.
        for principal in (self.previewer, self.doomed_issuer):
            self.edit_grant("entry", entry_id, principal, "view_draft", add=True)
            self.edit_grant("entry", entry_id, principal, "preview", add=True)

        all_secrets = []

        # 1. Race two simultaneous exchanges of one grant across multiple rounds: exact one 200 and one 404.
        for round_idx in range(3):
            race_grant = self.issue_grant(entry_id, rev1, audience="web", ttl_seconds=120, who="owner")
            all_secrets.append(race_grant["secret"])
            barrier = threading.Barrier(2)
            results = [None, None]

            def worker(idx, sec=race_grant["secret"]):
                barrier.wait()
                results[idx] = self.req("POST", "/v1/preview/exchange", {"secret": sec}, who="web_preview")

            t0 = threading.Thread(target=worker, args=(0,))
            t1 = threading.Thread(target=worker, args=(1,))
            t0.start()
            t1.start()
            t0.join()
            t1.join()

            statuses = sorted(r.status for r in results)
            self.assertEqual(statuses, [200, 404], f"round {round_idx}: {[r.body for r in results]}")
            for r in results:
                self.assert_no_store(r)
            winner = next(r for r in results if r.status == 200)
            loser = next(r for r in results if r.status == 404)
            self.assertEqual(winner.json()["revision_id"], rev1)
            self.assertEqual(loser.body, b'{"error":{"code":"not_found","path":""}}')

            # Exactly one preview.exchange audit event and consumed_at_ms set.
            with sqlite3.connect(self.db) as db:
                consumed = db.execute(
                    "SELECT consumed_at_ms FROM preview_grants WHERE id = ?", (race_grant["grant_id"],)
                ).fetchone()
                self.assertIsNotNone(consumed[0])
                audit_count = db.execute(
                    "SELECT count(*) FROM audit_events WHERE action = 'preview.exchange' AND target_id = ?",
                    (race_grant["grant_id"],),
                ).fetchone()[0]
                self.assertEqual(audit_count, 1)

        # 2. Pinned revision remains unchanged after a newer draft edit AND publishing that newer draft.
        pinned_grant = self.issue_grant(entry_id, rev1, audience="web", ttl_seconds=120, who="owner")
        all_secrets.append(pinned_grant["secret"])

        saved_v2 = self.req("PUT", f"/v1/manage/entries/{entry_id}/draft", {
            "expected_version": entry["version"],
            "title": "Newer Draft v2",
            "content": article_content("Newer Draft v2"),
        })
        self.assertEqual(saved_v2.status, 200, saved_v2.body)
        v2 = saved_v2.json()
        rev2 = v2["draft_revision_id"]
        self.assertNotEqual(rev2, rev1)

        pub_v2 = self.req("POST", f"/v1/manage/entries/{entry_id}/publish", {
            "expected_version": v2["version"],
            "revision_id": rev2,
        })
        self.assertEqual(pub_v2.status, 200, pub_v2.body)

        # Query-param secret rejection (400, never reflects secret, does NOT consume grant).
        probe_secret = "probe_query_secret_never_leak_9876543210"
        for qs_path in (
            f"/v1/preview/exchange?secret={pinned_grant['secret']}",
            f"/v1/preview/exchange?secret={probe_secret}",
            "/v1/preview/exchange?expand=1",
        ):
            r_qs = self.req("POST", qs_path, {"secret": pinned_grant["secret"]}, who="web_preview")
            self.assertEqual(r_qs.status, 400, (qs_path, r_qs.body))
            self.assert_no_store(r_qs)
            self.assertNotIn(pinned_grant["secret"], r_qs.body.decode("utf-8"))
            self.assertNotIn(probe_secret, r_qs.body.decode("utf-8"))

        # Auth & scope isolation and transport error Cache-Control checks.
        for who, expected_status in (
            (None, 401),
            ("owner", 403),
            ("identity_only", 403),
            ("delivery", 403),
        ):
            r_auth = self.req("POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"]}, who=who)
            self.assertEqual(r_auth.status, expected_status, (who, r_auth.body))
            self.assert_no_store(r_auth)

        # Preview token is forbidden on management and delivery routes.
        self.assertEqual(self.req("GET", "/v1/manage/me", who="web_preview").status, 403)
        self.assertEqual(self.req("GET", f"/v1/delivery/entries/{entry_id}", who="web_preview").status, 403)

        # Early transport errors and bad inputs still return Cache-Control: private, no-store.
        r_origin = self.req(
            "POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"]},
            who="web_preview", extra_headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(r_origin.status, 403)
        self.assert_no_store(r_origin)

        r_method = self.req("GET", "/v1/preview/exchange", who="web_preview")
        self.assertEqual(r_method.status, 405)
        self.assert_no_store(r_method)

        r_media = self.req(
            "POST", "/v1/preview/exchange", b'{"secret":"abc"}',
            who="web_preview", extra_headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(r_media.status, 415)
        self.assert_no_store(r_media)

        for bad_expand in (-1, 4, 1.5, "1", True, None):
            r_exp = self.req("POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"], "expand": bad_expand}, who="web_preview")
            self.assertEqual(r_exp.status, 400, (bad_expand, r_exp.body))
            self.assertEqual(r_exp.json()["error"]["path"], "/expand")
            self.assert_no_store(r_exp)

        r_unk = self.req("POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"], probe_secret: 1}, who="web_preview")
        self.assertEqual(r_unk.status, 400)
        self.assertNotIn(probe_secret, r_unk.body.decode("utf-8"))
        self.assert_no_store(r_unk)

        # Wrong-audience (same Space) and cross-Space services are denied without consuming the grant.
        r_wrong_aud = self.req("POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"]}, who="alt_preview")
        r_wrong_space = self.req("POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"]}, who="other_preview")

        # Now valid exchange succeeds with exact pinned rev1 and private fields stripped!
        r_pinned = self.req("POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"]}, who="web_preview")
        self.assertEqual(r_pinned.status, 200, r_pinned.body)
        self.assert_no_store(r_pinned)
        doc = r_pinned.json()
        self.assertEqual(doc["id"], entry_id)
        self.assertEqual(doc["space_id"], self.space)
        self.assertEqual(doc["type"], "article")
        self.assertEqual(doc["schema_version"], 1)
        self.assertEqual(doc["slug"], "pinned-story")
        self.assertEqual(doc["title"], "Pinned Story v1")
        self.assertEqual(doc["revision_id"], rev1)
        self.assertIsNone(doc["published_at_ms"])
        self.assertEqual(doc["content"]["title"], "Pinned Story v1")
        self.assertNotIn("editorial_status", doc["content"])
        self.assertNotIn("internal_notes", doc["content"])
        self.assertNotIn("internal_email", doc["content"]["author"])
        self.assertNotIn("included", doc)

        # Replay fails identically.
        r_replay = self.req("POST", "/v1/preview/exchange", {"secret": pinned_grant["secret"]}, who="web_preview")

        # 3. Collect all anti-probing denial scenarios and verify byte-for-byte identical 404 responses.
        # Unknown 64-hex secret & non-hex secret:
        r_unknown_hex = self.req(
            "POST", "/v1/preview/exchange",
            {"secret": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"},
            who="web_preview",
        )
        r_unknown_short = self.req("POST", "/v1/preview/exchange", {"secret": "bogus-secret"}, who="web_preview")

        # Revoked grant:
        revoked_grant = self.issue_grant(entry_id, rev1, audience="web", ttl_seconds=120, who="owner")
        all_secrets.append(revoked_grant["secret"])
        del_resp = self.req("DELETE", f"/v1/manage/entries/{entry_id}/previews/{revoked_grant['grant_id']}", who="owner")
        self.assertEqual(del_resp.status, 200, del_resp.body)
        r_revoked = self.req("POST", "/v1/preview/exchange", {"secret": revoked_grant["secret"]}, who="web_preview")

        # Expired grant (TTL=1s, wait until strictly past expires_at_ms):
        exp_grant = self.issue_grant(entry_id, rev1, audience="web", ttl_seconds=1, who="owner")
        all_secrets.append(exp_grant["secret"])
        wait_s = max(0.0, (exp_grant["expires_at_ms"] - (time.time_ns() // 1_000_000)) / 1000.0) + 0.05
        time.sleep(wait_s)
        r_expired = self.req("POST", "/v1/preview/exchange", {"secret": exp_grant["secret"]}, who="web_preview")

        # Issuer permission revoked (preview removed, and view_draft removed):
        perm_preview_grant = self.issue_grant(entry_id, rev1, audience="web", ttl_seconds=120, who="previewer")
        all_secrets.append(perm_preview_grant["secret"])
        self.edit_grant("entry", entry_id, self.previewer, "preview", add=False)
        r_issuer_no_preview = self.req("POST", "/v1/preview/exchange", {"secret": perm_preview_grant["secret"]}, who="web_preview")

        self.edit_grant("entry", entry_id, self.previewer, "preview", add=True)
        perm_view_grant = self.issue_grant(entry_id, rev1, audience="web", ttl_seconds=120, who="previewer")
        all_secrets.append(perm_view_grant["secret"])
        self.edit_grant("entry", entry_id, self.previewer, "view_draft", add=False)
        r_issuer_no_view = self.req("POST", "/v1/preview/exchange", {"secret": perm_view_grant["secret"]}, who="web_preview")

        # Issuer disabled:
        dis_grant = self.issue_grant(entry_id, rev1, audience="web", ttl_seconds=120, who="doomed_issuer")
        all_secrets.append(dis_grant["secret"])
        self.cli("identity", "disable", "--space", self.space, "--principal", self.doomed_issuer)
        r_issuer_disabled = self.req("POST", "/v1/preview/exchange", {"secret": dis_grant["secret"]}, who="web_preview")

        expected_denial_body = b'{"error":{"code":"not_found","path":""}}'
        for label, reply in (
            ("wrong_audience", r_wrong_aud),
            ("wrong_space", r_wrong_space),
            ("replay", r_replay),
            ("unknown_hex", r_unknown_hex),
            ("unknown_short", r_unknown_short),
            ("revoked", r_revoked),
            ("expired", r_expired),
            ("issuer_no_preview", r_issuer_no_preview),
            ("issuer_no_view_draft", r_issuer_no_view),
            ("issuer_disabled", r_issuer_disabled),
        ):
            self.assertEqual(reply.status, 404, (label, reply.status, reply.body))
            self.assertEqual(reply.body, expected_denial_body, (label, reply.body))
            self.assert_no_store(reply)

        # 4. Public-only reference expansion: published target expands; unpublished draft & restricted targets are redacted!
        pub_callout = self.req("POST", "/v1/manage/entries", {
            "type_key": "callout", "slug": "pub-box", "title": "Public Box",
            "content": {"tone": "info", "heading": "Public Heading", "body": "Public Body"},
        }).json()
        self.assertEqual(
            self.req("POST", f"/v1/manage/entries/{pub_callout['id']}/publish", {
                "expected_version": pub_callout["version"], "revision_id": pub_callout["draft_revision_id"],
            }).status, 200,
        )
        draft_callout = self.req("POST", "/v1/manage/entries", {
            "type_key": "callout", "slug": "secret-box", "title": "Secret Draft Box",
            "content": {"tone": "warning", "heading": "Secret Draft Heading", "body": "Must Not Leak"},
        }).json()

        hub = self.req("POST", "/v1/manage/entries", {
            "type_key": "reusable_article", "slug": "preview-hub", "title": "Preview Hub",
            "content": {
                "title": "Preview Hub",
                "body": [
                    {"id": "p1", "kind": "reusable_ref", "value": {"target_id": pub_callout["id"]}},
                    {"id": "p2", "kind": "reusable_ref", "value": {"target_id": draft_callout["id"]}},
                ],
            },
        }).json()

        g_exp0 = self.issue_grant(hub["id"], hub["draft_revision_id"], audience="web", ttl_seconds=120)
        g_exp1 = self.issue_grant(hub["id"], hub["draft_revision_id"], audience="web", ttl_seconds=120)
        all_secrets.extend([g_exp0["secret"], g_exp1["secret"]])

        r_exp0 = self.req("POST", "/v1/preview/exchange", {"secret": g_exp0["secret"], "expand": 0}, who="web_preview")
        self.assertEqual(r_exp0.status, 200, r_exp0.body)
        self.assert_no_store(r_exp0)
        d0 = r_exp0.json()
        self.assertNotIn("included", d0)
        self.assertEqual(len(d0["content"]["body"]), 1)
        self.assertEqual(d0["content"]["body"][0]["value"]["target_id"], pub_callout["id"])
        self.assertNotIn(draft_callout["id"], r_exp0.body.decode("utf-8"))

        r_exp1 = self.req("POST", "/v1/preview/exchange", {"secret": g_exp1["secret"], "expand": 1}, who="web_preview")
        self.assertEqual(r_exp1.status, 200, r_exp1.body)
        self.assert_no_store(r_exp1)
        d1 = r_exp1.json()
        self.assertEqual(set(d1["included"].keys()), {pub_callout["id"]})
        self.assertEqual(d1["included"][pub_callout["id"]]["content"]["heading"], "Public Heading")
        self.assertNotIn(draft_callout["id"], r_exp1.body.decode("utf-8"))
        self.assertNotIn("Secret Draft Heading", r_exp1.body.decode("utf-8"))

        # 5. Zero secret leakage in SQLite, audit_events, outbox, audit HTTP API, and server stderr logs.
        digests = [hashlib.sha256(s.encode("utf-8")).hexdigest() for s in all_secrets]
        with sqlite3.connect(self.db) as db:
            all_grants = " ".join(str(r) for r in db.execute("SELECT * FROM preview_grants").fetchall())
            all_audit = " ".join(str(r) for r in db.execute("SELECT * FROM audit_events").fetchall())
            all_outbox = " ".join(str(r) for r in db.execute("SELECT * FROM outbox").fetchall())
            for raw_secret in all_secrets + [probe_secret]:
                self.assertNotIn(raw_secret, all_grants)
                self.assertNotIn(raw_secret, all_audit)
                self.assertNotIn(raw_secret, all_outbox)
            for digest in digests:
                self.assertNotIn(digest, all_audit)
                self.assertNotIn(digest, all_outbox)
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

        audit_api = self.req("GET", f"/v1/manage/audit?entry_id={entry_id}&action=preview.exchange")
        self.assertEqual(audit_api.status, 200, audit_api.body)
        audit_text = audit_api.body.decode("utf-8")
        self.assertGreaterEqual(len(audit_api.json()["items"]), 4)
        for sensitive in all_secrets + digests + [probe_secret]:
            self.assertNotIn(sensitive, audit_text)

        server_log = self.server.log.read_text(encoding="utf-8")
        for sensitive in all_secrets + digests + [probe_secret] + list(self.tokens.values()):
            self.assertNotIn(sensitive, server_log)

    def test_external_frontend_post_handoff_without_url_secrets(self):
        entry = self.req("POST", "/v1/manage/entries", {
            "type_key": "article",
            "slug": "handoff-demo",
            "title": "External Frontend Preview",
            "content": article_content("External Frontend Preview"),
        }).json()
        grant = self.issue_grant(entry["id"], entry["draft_revision_id"], audience="web", ttl_seconds=120)

        sanguine_url = f"http://{self.server.host}:{self.server.port}/v1/preview/exchange"
        preview_token = self.tokens["web_preview"]
        seen_paths = []

        class MockFrontendHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                seen_paths.append(self.path)
                length = int(self.headers.get("Content-Length", "0"))
                form = urllib.parse.parse_qs(self.rfile.read(length).decode("utf-8"))
                secret = (form.get("secret") or [""])[0]
                exchange_req = urllib.request.Request(
                    sanguine_url,
                    data=json.dumps({"secret": secret}).encode("utf-8"),
                    headers={
                        "Authorization": f"Bearer {preview_token}",
                        "Content-Type": "application/json",
                    },
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(exchange_req, timeout=5) as resp:
                        doc = json.loads(resp.read().decode("utf-8"))
                        rendered = f"<!doctype html><h1>{html.escape(doc['title'])}</h1>"
                        self.send_response(200)
                        self.send_header("Content-Type", "text/html; charset=utf-8")
                        self.send_header("Cache-Control", "private, no-store")
                        self.end_headers()
                        self.wfile.write(rendered.encode("utf-8"))
                except urllib.error.HTTPError as err:
                    self.send_response(err.code)
                    self.send_header("Cache-Control", "private, no-store")
                    self.end_headers()
                    self.wfile.write(b"Preview denied")

        frontend = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockFrontendHandler)
        fe_port = frontend.server_address[1]
        thread = threading.Thread(target=frontend.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(frontend.server_close)
        self.addCleanup(frontend.shutdown)

        handoff_req = urllib.request.Request(
            f"http://127.0.0.1:{fe_port}/handoff",
            data=urllib.parse.urlencode({"secret": grant["secret"]}).encode("utf-8"),
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        with urllib.request.urlopen(handoff_req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("Cache-Control"), "private, no-store")
            self.assertIn("<h1>External Frontend Preview</h1>", resp.read().decode("utf-8"))

        # Second handoff attempt (replay) is denied with 404.
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(handoff_req, timeout=5)
        self.assertEqual(ctx.exception.code, 404)
        self.assertEqual(seen_paths, ["/handoff", "/handoff"])


if __name__ == "__main__":
    unittest.main()
