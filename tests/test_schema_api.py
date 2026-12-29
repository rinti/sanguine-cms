"""Live loopback HTTP integration tests for /v1/manage/schemas and per-field policy enforcement."""

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

from local_http import BINARY, local_server


def find_field(fields, key):
    for f in fields:
        if f["key"] == key:
            return f
    return None


class SchemaApiIntegration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "schemas.sqlite3"
        self.media_dir = self.root / "media-store"
        self.cli("migrate")

        self.space = self.cli("identity", "create-space", "--locale", "en")
        self.other_space = self.cli("identity", "create-space", "--locale", "en")

        self.admin = self.provision(self.space, "user", "Admin")
        self.author = self.provision(self.space, "user", "Author")
        self.viewer = self.provision(self.space, "user", "Viewer")
        self.unprivileged = self.provision(self.space, "user", "Unprivileged")
        self.outsider = self.provision(self.other_space, "user", "Outsider")

        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.admin)
        self.cli("identity", "first-admin", "--space", self.other_space, "--principal", self.outsider)

        self.tokens = {
            "admin": self.issue(self.space, self.admin, "manage"),
            "author": self.issue(self.space, self.author, "manage"),
            "viewer": self.issue(self.space, self.viewer, "manage"),
            "unprivileged": self.issue(self.space, self.unprivileged, "manage"),
            "identity_only": self.issue(self.space, self.admin, "identity"),
            "outsider": self.issue(self.other_space, self.outsider, "manage"),
        }
        self.policy_version = 1
        self.server = self.start_server()

    def start_server(self):
        ctx = local_server(database=self.db, media_dir=self.media_dir, timeout_ms=4000)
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
        raw = self.cli(
            "identity", "issue", "--space", space, "--principal", principal, "--scope", scope, "--ttl", str(ttl),
        )
        return json.loads(raw)["token"]

    def req(self, method, path, data=None, who="admin", extra_headers=None):
        headers = {}
        if who is not None:
            headers["Authorization"] = f"Bearer {self.tokens[who]}"
        if data is not None:
            headers["Content-Type"] = "application/json"
        if extra_headers:
            headers.update(extra_headers)
        body = json.dumps(data).encode("utf-8") if data is not None else None
        return self.server.request(method, path, body, headers)

    def grant(self, scope_kind, scope_id, principal_id, action, *, add=True):
        reply = self.req("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": scope_kind, "id": scope_id},
            "version": self.policy_version,
            "add": add,
            "value": {"subject": "principal", "id": principal_id, "action": action},
        })
        self.assertEqual(reply.status, 200, reply.body)
        self.policy_version = reply.json()["version"]

    def space_root_id(self, who="admin"):
        res = self.req("GET", "/v1/manage/entries", who=who)
        self.assertEqual(res.status, 200, res.body)
        return res.json()["parent_id"]

    def table_counts(self):
        with sqlite3.connect(self.db) as conn:
            return tuple(
                conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                for table in ("entries", "revisions", "entry_references", "audit_events", "outbox")
            )

    def test_author_vs_admin_schema_discovery_and_conditional_get_invalidation_on_policy_change(self):
        # Grant author view_draft, create, edit_any on space; viewer view_draft only.
        for action in ("view_draft", "create", "edit_any"):
            self.grant("space", self.space, self.author, action)
        self.grant("space", self.space, self.viewer, "view_draft")

        # 1. Compare admin vs author vs viewer vs unprivileged on GET /v1/manage/schemas
        admin_list = self.req("GET", "/v1/manage/schemas", who="admin")
        self.assertEqual(admin_list.status, 200, admin_list.body)
        self.assertIn("etag", admin_list.headers)
        self.assertEqual(admin_list.headers.get("cache-control"), "private, no-cache")
        self.assertEqual(admin_list.headers.get("vary"), "Authorization")

        author_list = self.req("GET", "/v1/manage/schemas", who="author")
        self.assertEqual(author_list.status, 200, author_list.body)
        self.assertNotEqual(admin_list.headers["etag"], author_list.headers["etag"])

        admin_article = next(s for s in admin_list.json()["schemas"] if s["type_key"] == "article" and s["version"] == 1)
        author_article = next(s for s in author_list.json()["schemas"] if s["type_key"] == "article" and s["version"] == 1)

        # Admin sees hidden fields (internal_notes, author.internal_email) and editable read-only fields.
        self.assertTrue(find_field(admin_article["fields"], "internal_notes")["editable"])
        self.assertFalse(find_field(admin_article["fields"], "internal_notes")["public"])
        self.assertTrue(find_field(admin_article["fields"], "editorial_status")["editable"])
        admin_author_rec = find_field(admin_article["fields"], "author")["constraints"]["fields"]
        self.assertTrue(find_field(admin_author_rec, "verified")["editable"])
        self.assertTrue(find_field(admin_author_rec, "internal_email")["editable"])

        # Author does NOT see hidden fields, sees read-only fields with editable=False, and sees normal fields editable=True.
        self.assertIsNone(find_field(author_article["fields"], "internal_notes"))
        self.assertFalse(find_field(author_article["fields"], "editorial_status")["editable"])
        self.assertTrue(find_field(author_article["fields"], "title")["editable"])
        self.assertTrue(find_field(author_article["fields"], "title")["public"])
        author_rec = find_field(author_article["fields"], "author")["constraints"]["fields"]
        self.assertFalse(find_field(author_rec, "verified")["editable"])
        self.assertIsNone(find_field(author_rec, "internal_email"))

        # Composition Part fields on `page` are also filtered & annotated per caller!
        admin_page = next(s for s in admin_list.json()["schemas"] if s["type_key"] == "page" and s["version"] == 1)
        author_page = next(s for s in author_list.json()["schemas"] if s["type_key"] == "page" and s["version"] == 1)
        admin_callout = next(p for p in find_field(admin_page["fields"], "body")["constraints"]["parts"] if p["kind"] == "callout")
        author_callout = next(p for p in find_field(author_page["fields"], "body")["constraints"]["parts"] if p["kind"] == "callout")
        self.assertTrue(find_field(admin_callout["fields"], "review_note")["editable"])
        self.assertTrue(find_field(admin_callout["fields"], "internal_note")["editable"])
        self.assertFalse(find_field(author_callout["fields"], "review_note")["editable"])
        self.assertIsNone(find_field(author_callout["fields"], "internal_note"))

        # Viewer sees all readable fields with editable=False.
        viewer_article = self.req("GET", "/v1/manage/schemas/article", who="viewer")
        self.assertEqual(viewer_article.status, 200, viewer_article.body)
        for f in viewer_article.json()["fields"]:
            self.assertFalse(f["editable"], f"viewer should not be able to edit {f['key']}")
        self.assertIsNone(find_field(viewer_article.json()["fields"], "internal_notes"))

        # Unprivileged principal receives empty list and 404 on single schema (anti-enumeration).
        unpriv_list = self.req("GET", "/v1/manage/schemas", who="unprivileged")
        self.assertEqual(unpriv_list.status, 200, unpriv_list.body)
        self.assertEqual(unpriv_list.json()["schemas"], [])
        self.assertEqual(self.req("GET", "/v1/manage/schemas/article", who="unprivileged").status, 404)

        # Identity-scoped token denied with 403; unknown type/version -> 404; bad query -> 400.
        self.assertEqual(self.req("GET", "/v1/manage/schemas", who="identity_only").status, 403)
        self.assertEqual(self.req("GET", "/v1/manage/schemas/does_not_exist", who="admin").status, 404)
        self.assertEqual(self.req("GET", "/v1/manage/schemas/layout_page?version=99", who="admin").status, 404)
        self.assertEqual(self.req("GET", "/v1/manage/schemas/layout_page?version=0", who="admin").status, 400)
        self.assertEqual(self.req("GET", "/v1/manage/schemas/layout_page?version=abc", who="admin").status, 400)
        self.assertEqual(self.req("GET", "/v1/manage/schemas?unknown=1", who="admin").status, 400)

        # Multi-version fetch: default latest (v3) vs explicit ?version=1.
        lp_latest = self.req("GET", "/v1/manage/schemas/layout_page", who="author")
        self.assertEqual(lp_latest.status, 200)
        self.assertEqual(lp_latest.json()["version"], 3)
        self.assertEqual(lp_latest.json()["available_versions"], [1, 2, 3])
        lp_v1 = self.req("GET", "/v1/manage/schemas/layout_page?version=1", who="author")
        self.assertEqual(lp_v1.status, 200)
        self.assertEqual(lp_v1.json()["version"], 1)

        # 2. Conditional GET (ETag + If-None-Match -> 304) BEFORE policy change on both list and detail endpoints.
        list_etag = author_list.headers["etag"]
        list_304 = self.req("GET", "/v1/manage/schemas", who="author", extra_headers={"If-None-Match": list_etag})
        self.assertEqual(list_304.status, 304, list_304.body)
        self.assertEqual(list_304.body, b"")
        self.assertEqual(list_304.headers["etag"], list_etag)

        # Weak ETag and comma-separated If-None-Match also match per RFC 9110.
        art_get = self.req("GET", "/v1/manage/schemas/article", who="author")
        self.assertEqual(art_get.status, 200)
        art_etag = art_get.headers["etag"]
        art_304_weak = self.req(
            "GET", "/v1/manage/schemas/article", who="author",
            extra_headers={"If-None-Match": f'"stale-tag", W/{art_etag}'},
        )
        self.assertEqual(art_304_weak.status, 304)
        self.assertEqual(art_304_weak.body, b"")

        # HEAD with matching If-None-Match returns 304; without returns 200 with ETag and empty body.
        head_200 = self.req("HEAD", "/v1/manage/schemas/article", who="author")
        self.assertEqual(head_200.status, 200)
        self.assertEqual(head_200.body, b"")
        self.assertEqual(head_200.headers["etag"], art_etag)
        head_304 = self.req(
            "HEAD", "/v1/manage/schemas/article", who="author",
            extra_headers={"If-None-Match": art_etag},
        )
        self.assertEqual(head_304.status, 304)
        self.assertEqual(head_304.body, b"")

        # 3. Policy change: grant `review` to author -> MUST IMMEDIATELY invalidate ETag and return fresh 200!
        self.grant("space", self.space, self.author, "review")

        list_after = self.req("GET", "/v1/manage/schemas", who="author", extra_headers={"If-None-Match": list_etag})
        self.assertEqual(list_after.status, 200, list_after.body)
        self.assertNotEqual(list_after.headers["etag"], list_etag)

        art_after = self.req("GET", "/v1/manage/schemas/article", who="author", extra_headers={"If-None-Match": art_etag})
        self.assertEqual(art_after.status, 200, art_after.body)
        new_art_etag = art_after.headers["etag"]
        self.assertNotEqual(new_art_etag, art_etag)
        self.assertEqual(art_after.json()["policy_version"], self.policy_version)
        self.assertTrue(find_field(art_after.json()["fields"], "editorial_status")["editable"])
        # Admin-only fields still hidden/read-only.
        self.assertIsNone(find_field(art_after.json()["fields"], "internal_notes"))
        self.assertFalse(find_field(find_field(art_after.json()["fields"], "author")["constraints"]["fields"], "verified")["editable"])

        # Revalidating with the new ETag returns 304 again.
        self.assertEqual(
            self.req("GET", "/v1/manage/schemas/article", who="author", extra_headers={"If-None-Match": new_art_etag}).status,
            304,
        )

        # Revoking `review` immediately invalidates the new ETag and flips editorial_status back to editable=False.
        self.grant("space", self.space, self.author, "review", add=False)
        art_revoked = self.req("GET", "/v1/manage/schemas/article", who="author", extra_headers={"If-None-Match": new_art_etag})
        self.assertEqual(art_revoked.status, 200, art_revoked.body)
        self.assertNotEqual(art_revoked.headers["etag"], new_art_etag)
        self.assertFalse(find_field(art_revoked.json()["fields"], "editorial_status")["editable"])

    def test_entry_redaction_protected_field_preservation_and_403_json_pointer_rejections(self):
        root_id = self.space_root_id("admin")
        foreign_root_id = self.space_root_id("outsider")
        for action in ("view_draft", "create", "edit_any"):
            self.grant("entry", root_id, self.author, action)

        # 1. Admin creates an `article` with protected top-level and nested record fields populated.
        art_created = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "article",
            "slug": "policy-article",
            "title": "Policy Article",
            "content": {
                "title": "Policy Article",
                "reading_minutes": 6,
                "featured": False,
                "category": "guide",
                "editorial_status": "approved",
                "internal_notes": "Top secret launch memo",
                "author": {
                    "name": "Ada Lovelace",
                    "verified": True,
                    "internal_email": "ada@internal.example",
                },
            },
        }, who="admin")
        self.assertEqual(art_created.status, 201, art_created.body)
        art = art_created.json()

        # Entry-scoped schema query: accessible entry_id works, foreign/missing entry_id -> 404.
        scoped = self.req("GET", f"/v1/manage/schemas/article?entry_id={art['id']}", who="author")
        self.assertEqual(scoped.status, 200, scoped.body)
        self.assertTrue(find_field(scoped.json()["fields"], "title")["editable"])
        self.assertFalse(find_field(scoped.json()["fields"], "editorial_status")["editable"])
        self.assertEqual(self.req("GET", f"/v1/manage/schemas/article?entry_id={foreign_root_id}", who="author").status, 404)

        # 2. Compare Admin vs Author GET /v1/manage/entries/{id}: hidden fields redacted for Author.
        admin_get = self.req("GET", f"/v1/manage/entries/{art['id']}", who="admin").json()
        author_get = self.req("GET", f"/v1/manage/entries/{art['id']}", who="author").json()
        self.assertEqual(admin_get["content"]["internal_notes"], "Top secret launch memo")
        self.assertEqual(admin_get["content"]["author"]["internal_email"], "ada@internal.example")
        self.assertNotIn("internal_notes", author_get["content"])
        self.assertNotIn("internal_email", author_get["content"]["author"])
        self.assertEqual(author_get["content"]["editorial_status"], "approved")
        self.assertEqual(author_get["content"]["author"]["verified"], True)

        # 3. Direct and nested writes to read-only/hidden fields fail with 403 and exact JSON Pointer paths
        #    and leave ALL SQLite tables completely unchanged!
        counts_before = self.table_counts()
        forbidden_cases = [
            (
                "direct read-only modification",
                {
                    "title": "Policy Article",
                    "reading_minutes": 6,
                    "featured": False,
                    "category": "guide",
                    "editorial_status": "draft",
                    "author": {"name": "Ada Lovelace"},
                },
                "/content/editorial_status",
            ),
            (
                "direct hidden write (even matching server value)",
                {
                    "title": "Policy Article",
                    "reading_minutes": 6,
                    "featured": False,
                    "category": "guide",
                    "internal_notes": "Top secret launch memo",
                    "author": {"name": "Ada Lovelace"},
                },
                "/content/internal_notes",
            ),
            (
                "nested record read-only modification",
                {
                    "title": "Policy Article",
                    "reading_minutes": 6,
                    "featured": False,
                    "category": "guide",
                    "author": {"name": "Ada Lovelace", "verified": False},
                },
                "/content/author/verified",
            ),
            (
                "nested record hidden write",
                {
                    "title": "Policy Article",
                    "reading_minutes": 6,
                    "featured": False,
                    "category": "guide",
                    "author": {"name": "Ada Lovelace", "internal_email": "spoof@evil.test"},
                },
                "/content/author/internal_email",
            ),
        ]
        for label, bad_content, expected_pointer in forbidden_cases:
            res = self.req("PUT", f"/v1/manage/entries/{art['id']}/draft", {
                "expected_version": art["version"],
                "content": bad_content,
            }, who="author")
            self.assertEqual(res.status, 403, f"{label}: got {res.status} {res.body}")
            err = res.json()["error"]
            self.assertEqual(err["code"], "field_forbidden", label)
            self.assertEqual(err["path"], expected_pointer, label)

        # POST create also rejects direct and nested writes to read-only/hidden fields with 403 + exact pointer.
        post_ro = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "article",
            "slug": "author-bad-ro",
            "title": "Bad RO",
            "content": {
                "title": "Bad RO",
                "reading_minutes": 3,
                "featured": False,
                "category": "news",
                "editorial_status": "approved",
                "author": {"name": "Author"},
            },
        }, who="author")
        self.assertEqual(post_ro.status, 403, post_ro.body)
        self.assertEqual(post_ro.json()["error"], {"code": "field_forbidden", "path": "/content/editorial_status"})

        post_hidden = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "article",
            "slug": "author-bad-hidden",
            "title": "Bad Hidden",
            "content": {
                "title": "Bad Hidden",
                "reading_minutes": 3,
                "featured": False,
                "category": "news",
                "author": {"name": "Author", "internal_email": "secret@corp.test"},
            },
        }, who="author")
        self.assertEqual(post_hidden.status, 403, post_hidden.body)
        self.assertEqual(post_hidden.json()["error"], {"code": "field_forbidden", "path": "/content/author/internal_email"})

        # All rejected writes rolled back cleanly with zero database mutations.
        self.assertEqual(self.table_counts(), counts_before)

        # 4. Permitted Author edit (omitting protected fields) succeeds and preserves server values untouched!
        saved1 = self.req("PUT", f"/v1/manage/entries/{art['id']}/draft", {
            "expected_version": art["version"],
            "title": "Policy Article Edited",
            "content": {
                "title": "Policy Article Edited",
                "summary": "Edited by author",
                "reading_minutes": 7,
                "featured": True,
                "category": "guide",
                "author": {"name": "Ada L."},
            },
        }, who="author")
        self.assertEqual(saved1.status, 200, saved1.body)
        s1 = saved1.json()
        self.assertEqual(s1["version"], 2)
        self.assertNotIn("internal_notes", s1["content"])
        self.assertNotIn("internal_email", s1["content"]["author"])
        self.assertEqual(s1["content"]["editorial_status"], "approved")
        self.assertEqual(s1["content"]["author"]["verified"], True)

        # Permitted Author edit echoing unchanged read-only fields from GET also succeeds!
        saved2 = self.req("PUT", f"/v1/manage/entries/{art['id']}/draft", {
            "expected_version": s1["version"],
            "content": {
                "title": "Policy Article Edited Again",
                "summary": "Round-trip echo",
                "reading_minutes": 8,
                "featured": True,
                "category": "guide",
                "editorial_status": "approved",
                "author": {"name": "Ada L.", "verified": True},
            },
        }, who="author")
        self.assertEqual(saved2.status, 200, saved2.body)

        # Admin confirms every protected field survived both Author edits untouched!
        admin_after = self.req("GET", f"/v1/manage/entries/{art['id']}", who="admin").json()
        self.assertEqual(admin_after["version"], 3)
        self.assertEqual(admin_after["content"]["title"], "Policy Article Edited Again")
        self.assertEqual(admin_after["content"]["editorial_status"], "approved")
        self.assertEqual(admin_after["content"]["internal_notes"], "Top secret launch memo")
        self.assertEqual(admin_after["content"]["author"]["name"], "Ada L.")
        self.assertEqual(admin_after["content"]["author"]["verified"], True)
        self.assertEqual(admin_after["content"]["author"]["internal_email"], "ada@internal.example")

        # 5. Composition Part protected fields on `page`: redaction, preservation, and 403 exact nested pointer!
        page_created = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "page",
            "slug": "policy-page",
            "title": "Policy Page",
            "content": {
                "title": "Policy Page",
                "body": [
                    {"kind": "heading", "value": {"level": 2, "text": "Intro"}},
                    {
                        "kind": "callout",
                        "value": {
                            "tone": "info",
                            "text": "Reader callout",
                            "review_note": "Legal approved",
                            "internal_note": "Do not disclose",
                        },
                    },
                ],
            },
        }, who="admin")
        self.assertEqual(page_created.status, 201, page_created.body)
        page = page_created.json()
        heading_id = page["content"]["body"][0]["id"]
        callout_id = page["content"]["body"][1]["id"]

        # Author sees review_note (read-only) and does NOT see internal_note (hidden).
        author_page = self.req("GET", f"/v1/manage/entries/{page['id']}", who="author").json()
        author_callout_val = author_page["content"]["body"][1]["value"]
        self.assertEqual(author_callout_val["review_note"], "Legal approved")
        self.assertNotIn("internal_note", author_callout_val)

        # Author attempts to modify read-only and hidden fields inside the Composition Part -> 403 + exact pointer!
        page_counts = self.table_counts()
        bad_part_ro = self.req("PUT", f"/v1/manage/entries/{page['id']}/draft", {
            "expected_version": page["version"],
            "content": {
                "title": "Policy Page",
                "body": [
                    {"id": heading_id, "kind": "heading", "value": {"level": 2, "text": "Intro"}},
                    {
                        "id": callout_id,
                        "kind": "callout",
                        "value": {"tone": "info", "text": "Reader callout", "review_note": "Self approved"},
                    },
                ],
            },
        }, who="author")
        self.assertEqual(bad_part_ro.status, 403, bad_part_ro.body)
        self.assertEqual(bad_part_ro.json()["error"], {"code": "field_forbidden", "path": "/content/body/1/value/review_note"})

        bad_part_hidden = self.req("PUT", f"/v1/manage/entries/{page['id']}/draft", {
            "expected_version": page["version"],
            "content": {
                "title": "Policy Page",
                "body": [
                    {"id": heading_id, "kind": "heading", "value": {"level": 2, "text": "Intro"}},
                    {
                        "id": callout_id,
                        "kind": "callout",
                        "value": {"tone": "info", "text": "Reader callout", "internal_note": "Injected"},
                    },
                ],
            },
        }, who="author")
        self.assertEqual(bad_part_hidden.status, 403, bad_part_hidden.body)
        self.assertEqual(bad_part_hidden.json()["error"], {"code": "field_forbidden", "path": "/content/body/1/value/internal_note"})
        self.assertEqual(self.table_counts(), page_counts)

        # Author edits permitted callout fields -> review_note and internal_note survive untouched with preserved Part IDs!
        page_saved = self.req("PUT", f"/v1/manage/entries/{page['id']}/draft", {
            "expected_version": page["version"],
            "content": {
                "title": "Policy Page Updated",
                "body": [
                    {"id": heading_id, "kind": "heading", "value": {"level": 2, "text": "Intro Updated"}},
                    {
                        "id": callout_id,
                        "kind": "callout",
                        "value": {"tone": "warning", "text": "Updated reader callout"},
                    },
                ],
            },
        }, who="author")
        self.assertEqual(page_saved.status, 200, page_saved.body)
        self.assertNotIn("internal_note", page_saved.json()["content"]["body"][1]["value"])
        self.assertEqual(page_saved.json()["content"]["body"][1]["value"]["review_note"], "Legal approved")

        admin_page_after = self.req("GET", f"/v1/manage/entries/{page['id']}", who="admin").json()
        self.assertEqual(admin_page_after["content"]["body"][1]["id"], callout_id)
        self.assertEqual(admin_page_after["content"]["body"][1]["value"]["text"], "Updated reader callout")
        self.assertEqual(admin_page_after["content"]["body"][1]["value"]["review_note"], "Legal approved")
        self.assertEqual(admin_page_after["content"]["body"][1]["value"]["internal_note"], "Do not disclose")


if __name__ == "__main__":
    unittest.main()
