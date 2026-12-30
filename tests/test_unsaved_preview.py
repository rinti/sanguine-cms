"""Live loopback HTTP integration tests for unsaved candidate preview snapshots."""

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest

from local_http import BINARY, local_server
from test_entries_api import article_content


def layout_page_content(title="Layout Draft", source_url="https://example.org/banner.png"):
    return {
        "title": title,
        "body": [
            {
                "id": "sec1",
                "kind": "section",
                "value": {
                    "heading": "Nested Section",
                    "items": [
                        {
                            "id": "gal1",
                            "kind": "gallery",
                            "value": {
                                "photos": [
                                    {
                                        "id": "img1",
                                        "kind": "image",
                                        "value": {
                                            "alt_text": "Banner",
                                            "source_url": source_url,
                                        },
                                    }
                                ]
                            },
                        }
                    ],
                },
            }
        ],
    }


def rich_article_content(title="Rich Draft", href="https://example.org/docs"):
    return {
        "title": title,
        "body": {
            "version": 1,
            "blocks": [
                {
                    "type": "paragraph",
                    "children": [
                        {
                            "type": "link",
                            "href": href,
                            "children": [{"type": "text", "text": "Read more"}],
                        }
                    ],
                }
            ],
        },
    }


class UnsavedPreviewTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "unsaved_preview.sqlite3"
        self.media_dir = self.root / "media-store"
        self.cli("migrate")

        self.space = self.cli("identity", "create-space", "--locale", "en")
        self.other_space = self.cli("identity", "create-space", "--locale", "en")

        self.owner = self.provision(self.space, "user", "Owner")
        self.editor = self.provision(self.space, "user", "Editor")
        self.own_editor = self.provision(self.space, "user", "OwnEditor")
        self.preview_only = self.provision(self.space, "user", "PreviewOnly")
        self.edit_only = self.provision(self.space, "user", "EditOnly")
        self.outsider = self.provision(self.other_space, "user", "Outsider")

        self.web_service = self.provision(self.space, "service", "preview-web")
        self.delivery_service = self.provision(self.space, "service", "delivery-web")

        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.owner)
        self.cli("identity", "first-admin", "--space", self.other_space, "--principal", self.outsider)

        self.tokens = {
            "owner": self.issue(self.space, self.owner, "manage"),
            "editor": self.issue(self.space, self.editor, "manage"),
            "own_editor": self.issue(self.space, self.own_editor, "manage"),
            "preview_only": self.issue(self.space, self.preview_only, "manage"),
            "edit_only": self.issue(self.space, self.edit_only, "manage"),
            "outsider": self.issue(self.other_space, self.outsider, "manage"),
            "web_preview": self.issue(self.space, self.web_service, "preview"),
            "delivery": self.issue(self.space, self.delivery_service, "delivery"),
        }
        self.policy_version = 1
        self.audiences = [
            {
                "audience": "web",
                "space_id": self.space,
                "principal_id": self.web_service,
                "handoff_url": "https://preview.example.com/handoff",
            },
        ]
        self.server_ctx = None
        self.server = None
        self.start_server()

    def start_server(self):
        self.stop_server()
        self.server_ctx = local_server(
            database=self.db,
            media_dir=self.media_dir,
            timeout_ms=4000,
            extra_env={"SANGUINE_PREVIEW_AUDIENCES": json.dumps(self.audiences)},
        )
        self.server = self.server_ctx.__enter__()
        self.addCleanup(self.stop_server)

    def stop_server(self):
        if self.server_ctx is not None:
            ctx = self.server_ctx
            self.server_ctx = None
            self.server = None
            ctx.__exit__(None, None, None)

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

    def grant_action(self, principal_id, action, kind="space", target=None, allow=True):
        r = self.req(
            "POST",
            "/v1/manage/policy/grants",
            {
                "scope": {"kind": kind, "id": target or self.space},
                "version": self.policy_version,
                "add": allow,
                "value": {"subject": "principal", "id": principal_id, "action": action},
            },
            who="owner",
        )
        self.assertEqual(r.status, 200, r.body)
        self.policy_version = r.json()["version"]

    def create_entry(self, type_key, slug, title, content, who="owner"):
        r = self.req(
            "POST",
            "/v1/manage/entries",
            {"type_key": type_key, "slug": slug, "title": title, "content": content},
            who=who,
        )
        self.assertEqual(r.status, 201, r.body)
        return r.json()

    def db_query(self, sql, params=()):
        with sqlite3.connect(self.db) as conn:
            return conn.execute(sql, params).fetchall()

    def db_exec(self, sql, params=()):
        with sqlite3.connect(self.db) as conn:
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute(sql, params)
            conn.commit()

    def test_unsaved_candidate_validation_permissions_concurrency_isolation_and_erasure(self):
        # Grant scoped roles: editor (view_draft+edit_any+preview), own_editor (view_draft+create+edit_own+preview),
        # preview_only (view_draft+preview), edit_only (view_draft+edit_any).
        for action in ("view_draft", "edit_any", "preview"):
            self.grant_action(self.editor, action)
        for action in ("view_draft", "create", "edit_own", "preview"):
            self.grant_action(self.own_editor, action)
        for action in ("view_draft", "preview"):
            self.grant_action(self.preview_only, action)
        for action in ("view_draft", "edit_any"):
            self.grant_action(self.edit_only, action)

        # Create & publish an article with protected public (`author.verified: true`) and private fields.
        saved_content = {
            **article_content("Published Article v1"),
            "editorial_status": "embargoed",
            "internal_notes": "admin-only note",
            "author": {"name": "Owner", "verified": True, "internal_email": "owner@private.local"},
        }
        article = self.create_entry("article", "unsaved-story", "Published Article v1", saved_content)
        pub = self.req(
            "POST",
            f"/v1/manage/entries/{article['id']}/publish",
            {"expected_version": article["version"], "revision_id": article["draft_revision_id"]},
        )
        self.assertEqual(pub.status, 200, pub.body)
        article = pub.json()

        # Submit a review policy & review on a separate check, plus confirm existing search & delivery baselines.
        policy_resp = self.req(
            "POST",
            "/v1/manage/review-policies",
            {"name": "Default Review", "stages": [{"principal_ids": [self.owner]}]},
        )
        self.assertEqual(policy_resp.status, 201, policy_resp.body)
        assign = self.req(
            "PUT",
            "/v1/manage/review-policies/assignments",
            {"scope": {"kind": "entry", "id": article["id"]}, "policy_id": policy_resp.json()["id"]},
        )
        self.assertEqual(assign.status, 200, assign.body)
        sub_rev = self.req(
            "POST",
            f"/v1/manage/entries/{article['id']}/reviews",
            {"expected_version": article["version"], "revision_id": article["draft_revision_id"]},
            who="editor",
        )
        self.assertEqual(sub_rev.status, 201, sub_rev.body)

        # Snapshot baseline table counts before candidate preview operations.
        revs_before = self.db_query("SELECT COUNT(*) FROM revisions WHERE space_id=? AND entry_id=?", (self.space, article["id"]))[0][0]
        search_before = self.db_query("SELECT * FROM public_search_docs WHERE space_id=? ORDER BY entry_id", (self.space,))
        reviews_before = self.db_query("SELECT id, status, version FROM review_requests WHERE space_id=? ORDER BY id", (self.space,))

        previews_url = f"/v1/manage/entries/{article['id']}/previews"
        valid_cand = {
            "base_revision_id": article["draft_revision_id"],
            "expected_version": article["version"],
            "title": "CANDIDATE_SECRET_TITLE_ALPHA",
            "content": {
                "title": "CANDIDATE_SECRET_TITLE_ALPHA",
                "reading_minutes": 11,
                "featured": True,
                "category": "release",
                "author": {"name": "Editor Alpha"},
            },
        }

        # 1. Mixed and missing selectors -> 400 with Cache-Control: private, no-store.
        for bad_body in (
            {"audience": "web"},
            {"revision_id": article["draft_revision_id"], "candidate": valid_cand, "audience": "web"},
            {"candidate": "not-an-object", "audience": "web"},
            {"candidate": {**valid_cand, "unexpected_key": 1}, "audience": "web"},
            {"candidate": {k: v for k, v in valid_cand.items() if k != "title"}, "audience": "web"},
            {"candidate": {**valid_cand, "title": "   "}, "audience": "web"},
        ):
            r = self.req("POST", previews_url, bad_body, who="editor")
            self.assertEqual(r.status, 400, f"{bad_body} -> {r.status} {r.body}")
            self.assertEqual(r.headers.get("cache-control"), "private, no-store")
            self.assertNotIn("unexpected_key", r.body.decode("utf-8"))

        # 2. Permission checks: requires BOTH edit_own/edit_any AND preview.
        for denied_who in ("preview_only", "edit_only", "own_editor"):
            r = self.req("POST", previews_url, {"candidate": valid_cand, "audience": "web"}, who=denied_who)
            self.assertEqual(r.status, 403, f"{denied_who} -> {r.status} {r.body}")
            self.assertEqual(r.headers.get("cache-control"), "private, no-store")

        # Outsider gets identical 404.
        r_out = self.req("POST", previews_url, {"candidate": valid_cand, "audience": "web"}, who="outsider")
        self.assertEqual(r_out.status, 404, r_out.body)

        # OwnEditor CAN preview unsaved candidate on their own Entry.
        own_entry = self.create_entry("article", "own-draft", "Own Saved", article_content("Own Saved"), who="own_editor")
        r_own = self.req(
            "POST",
            f"/v1/manage/entries/{own_entry['id']}/previews",
            {
                "candidate": {
                    "base_revision_id": own_entry["draft_revision_id"],
                    "expected_version": own_entry["version"],
                    "title": "Own Unsaved Edit",
                    "content": article_content("Own Unsaved Edit"),
                },
                "audience": "web",
                "ttl_seconds": 60,
            },
            who="own_editor",
        )
        self.assertEqual(r_own.status, 201, r_own.body)
        own_ex = self.req("POST", "/v1/preview/exchange", {"secret": r_own.json()["secret"]}, who="web_preview")
        self.assertEqual(own_ex.status, 200, own_ex.body)
        self.assertEqual(own_ex.json()["title"], "Own Unsaved Edit")

        # 3. Stale base -> 409 version_conflict (wrong expected_version OR wrong base_revision_id).
        for stale_cand in (
            {**valid_cand, "expected_version": article["version"] + 1},
            {**valid_cand, "base_revision_id": own_entry["draft_revision_id"]},
        ):
            r = self.req("POST", previews_url, {"candidate": stale_cand, "audience": "web"}, who="editor")
            self.assertEqual(r.status, 409, r.body)
            self.assertEqual(r.json()["error"]["code"], "version_conflict")
            self.assertEqual(r.headers.get("cache-control"), "private, no-store")

        # 4. Invalid candidate schema, Composition, nested Part, rich_text, and Entry references -> 400.
        r_bad_schema = self.req(
            "POST",
            previews_url,
            {
                "candidate": {
                    **valid_cand,
                    "content": {**valid_cand["content"], "reading_minutes": 999},
                },
                "audience": "web",
            },
            who="editor",
        )
        self.assertEqual(r_bad_schema.status, 400, r_bad_schema.body)
        self.assertEqual(r_bad_schema.json()["error"]["path"], "/candidate/content/reading_minutes")

        # Composition & nested Part validation (layout_page v3).
        layout = self.create_entry("layout_page", "layout-cand", "Layout Saved", layout_page_content("Layout Saved"))
        r_bad_part = self.req(
            "POST",
            f"/v1/manage/entries/{layout['id']}/previews",
            {
                "candidate": {
                    "base_revision_id": layout["draft_revision_id"],
                    "expected_version": layout["version"],
                    "title": "Bad Nested Part",
                    "content": layout_page_content("Bad Nested Part", source_url="not-a-valid-url"),
                },
                "audience": "web",
            },
            who="editor",
        )
        self.assertEqual(r_bad_part.status, 400, r_bad_part.body)
        self.assertTrue(r_bad_part.json()["error"]["path"].startswith("/candidate/content/body/"))

        # Rich text validation (rich_article rejects unsafe javascript: href).
        rich = self.create_entry("rich_article", "rich-cand", "Rich Saved", rich_article_content("Rich Saved"))
        r_bad_rt = self.req(
            "POST",
            f"/v1/manage/entries/{rich['id']}/previews",
            {
                "candidate": {
                    "base_revision_id": rich["draft_revision_id"],
                    "expected_version": rich["version"],
                    "title": "Bad Rich Text",
                    "content": rich_article_content("Bad Rich Text", href="javascript:alert(1)"),
                },
                "audience": "web",
            },
            who="editor",
        )
        self.assertEqual(r_bad_rt.status, 400, r_bad_rt.body)
        self.assertTrue(r_bad_rt.json()["error"]["path"].startswith("/candidate/content/body"))

        # Entry reference validation (linked_article rejects nonexistent or cross-Space target).
        linked = self.create_entry(
            "linked_article",
            "linked-cand",
            "Linked Saved",
            {"title": "Linked Saved", "featured": article["id"]},
        )
        refs_after_setup = self.db_query("SELECT COUNT(*) FROM entry_references WHERE space_id=?", (self.space,))[0][0]
        pub_events_after_setup = self.db_query(
            "SELECT COUNT(*) FROM audit_events WHERE space_id=? AND action IN ('entry.save','entry.publish','entry.withdraw','entry.create')",
            (self.space,),
        )[0][0]
        r_bad_ref = self.req(
            "POST",
            f"/v1/manage/entries/{linked['id']}/previews",
            {
                "candidate": {
                    "base_revision_id": linked["draft_revision_id"],
                    "expected_version": linked["version"],
                    "title": "Bad Ref",
                    "content": {"title": "Bad Ref", "featured": "nonexistent-target-id"},
                },
                "audience": "web",
            },
            who="editor",
        )
        self.assertEqual(r_bad_ref.status, 400, r_bad_ref.body)
        self.assertEqual(r_bad_ref.json()["error"]["code"], "invalid_entry_ref")
        self.assertEqual(r_bad_ref.json()["error"]["path"], "/candidate/content/featured")

        # 5. Protected-field write denial -> 403 field_forbidden.
        for bad_content, expected_ptr in (
            ({**valid_cand["content"], "editorial_status": "approved"}, "/candidate/content/editorial_status"),
            ({**valid_cand["content"], "internal_notes": "tamper"}, "/candidate/content/internal_notes"),
            (
                {**valid_cand["content"], "author": {"name": "Editor", "verified": False}},
                "/candidate/content/author/verified",
            ),
            (
                {**valid_cand["content"], "author": {"name": "Editor", "internal_email": "x@y.local"}},
                "/candidate/content/author/internal_email",
            ),
        ):
            r = self.req(
                "POST",
                previews_url,
                {"candidate": {**valid_cand, "content": bad_content}, "audience": "web"},
                who="editor",
            )
            self.assertEqual(r.status, 403, r.body)
            self.assertEqual(r.json()["error"]["code"], "field_forbidden")
            self.assertEqual(r.json()["error"]["path"], expected_ptr)
            self.assertEqual(r.headers.get("cache-control"), "private, no-store")

        # 6. Oversized candidate (> 256 KiB) -> 413 candidate_too_large with private, no-store.
        oversized_cand = {
            **valid_cand,
            "content": {**valid_cand["content"], "title": "x" * 270000},
        }
        r_big = self.req("POST", previews_url, {"candidate": oversized_cand, "audience": "web"}, who="editor")
        self.assertEqual(r_big.status, 413, r_big.body)
        self.assertEqual(r_big.json()["error"]["code"], "candidate_too_large")
        self.assertEqual(r_big.json()["error"]["path"], "/candidate")
        self.assertEqual(r_big.headers.get("cache-control"), "private, no-store")

        # 7. Two simultaneous independent candidate grants on the same Entry.
        cand_b = {
            "base_revision_id": article["draft_revision_id"],
            "expected_version": article["version"],
            "title": "CANDIDATE_SECRET_TITLE_BETA",
            "content": {
                "title": "CANDIDATE_SECRET_TITLE_BETA",
                "reading_minutes": 22,
                "featured": False,
                "category": "news",
                "author": {"name": "Editor Beta"},
            },
        }
        r_ga = self.req("POST", previews_url, {"candidate": valid_cand, "audience": "web", "ttl_seconds": 120}, who="editor")
        r_gb = self.req("POST", previews_url, {"candidate": cand_b, "audience": "web", "ttl_seconds": 120}, who="editor")
        self.assertEqual(r_ga.status, 201, r_ga.body)
        self.assertEqual(r_gb.status, 201, r_gb.body)
        ga, gb = r_ga.json(), r_gb.json()
        self.assertNotEqual(ga["grant_id"], gb["grant_id"])
        self.assertNotEqual(ga["secret"], gb["secret"])
        self.assertEqual(
            self.db_query("SELECT COUNT(*) FROM preview_snapshots WHERE space_id=? AND entry_id=?", (self.space, article["id"]))[0][0],
            2,
        )

        # Exchange grant A: exact unsaved JSON, preserved protected public `author.verified: True`,
        # private fields stripped, published_at_ms null, snapshot A erased while snapshot B remains!
        ex_a = self.req("POST", "/v1/preview/exchange", {"secret": ga["secret"]}, who="web_preview")
        self.assertEqual(ex_a.status, 200, ex_a.body)
        self.assertEqual(ex_a.headers.get("cache-control"), "private, no-store")
        doc_a = ex_a.json()
        self.assertEqual(doc_a["id"], article["id"])
        self.assertEqual(doc_a["revision_id"], article["draft_revision_id"])
        self.assertEqual(doc_a["title"], "CANDIDATE_SECRET_TITLE_ALPHA")
        self.assertIsNone(doc_a["published_at_ms"])
        self.assertEqual(doc_a["content"]["title"], "CANDIDATE_SECRET_TITLE_ALPHA")
        self.assertEqual(doc_a["content"]["reading_minutes"], 11)
        self.assertEqual(doc_a["content"]["featured"], True)
        self.assertEqual(doc_a["content"]["category"], "release")
        self.assertEqual(doc_a["content"]["author"], {"name": "Editor Alpha", "verified": True})
        self.assertNotIn("editorial_status", doc_a["content"])
        self.assertNotIn("internal_notes", doc_a["content"])
        self.assertNotIn("internal_email", doc_a["content"]["author"])

        self.assertEqual(
            self.db_query("SELECT grant_id FROM preview_snapshots WHERE space_id=? AND grant_id=?", (self.space, ga["grant_id"])),
            [],
        )
        self.assertEqual(
            len(self.db_query("SELECT grant_id FROM preview_snapshots WHERE space_id=? AND grant_id=?", (self.space, gb["grant_id"]))),
            1,
        )

        # Exchange grant B independently: exact B JSON and immediate snapshot B erasure.
        ex_b = self.req("POST", "/v1/preview/exchange", {"secret": gb["secret"]}, who="web_preview")
        self.assertEqual(ex_b.status, 200, ex_b.body)
        doc_b = ex_b.json()
        self.assertEqual(doc_b["title"], "CANDIDATE_SECRET_TITLE_BETA")
        self.assertEqual(doc_b["content"]["reading_minutes"], 22)
        self.assertEqual(doc_b["content"]["author"], {"name": "Editor Beta", "verified": True})
        self.assertEqual(
            self.db_query("SELECT grant_id FROM preview_snapshots WHERE space_id=? AND grant_id=?", (self.space, gb["grant_id"])),
            [],
        )

        # Replay of consumed candidate grants fails with uniform 404.
        self.assertEqual(self.req("POST", "/v1/preview/exchange", {"secret": ga["secret"]}, who="web_preview").status, 404)
        self.assertEqual(self.req("POST", "/v1/preview/exchange", {"secret": gb["secret"]}, who="web_preview").status, 404)

        # 8. Immediate snapshot erasure on revocation.
        r_grev = self.req("POST", previews_url, {"candidate": valid_cand, "audience": "web", "ttl_seconds": 120}, who="editor")
        self.assertEqual(r_grev.status, 201, r_grev.body)
        grev = r_grev.json()
        self.assertEqual(
            len(self.db_query("SELECT grant_id FROM preview_snapshots WHERE space_id=? AND grant_id=?", (self.space, grev["grant_id"]))),
            1,
        )
        rev_resp = self.req("DELETE", f"{previews_url}/{grev['grant_id']}", who="editor")
        self.assertEqual(rev_resp.status, 200, rev_resp.body)
        self.assertEqual(
            self.db_query("SELECT grant_id FROM preview_snapshots WHERE space_id=? AND grant_id=?", (self.space, grev["grant_id"])),
            [],
        )
        self.assertEqual(self.req("POST", "/v1/preview/exchange", {"secret": grev["secret"]}, who="web_preview").status, 404)

        # 9. Valid candidate preview of a linked_article with expand=1 expands only public references without updating entry_references.
        r_glink = self.req(
            "POST",
            f"/v1/manage/entries/{linked['id']}/previews",
            {
                "candidate": {
                    "base_revision_id": linked["draft_revision_id"],
                    "expected_version": linked["version"],
                    "title": "Linked Unsaved",
                    "content": {"title": "Linked Unsaved", "featured": article["id"], "related": [article["id"], own_entry["id"]]},
                },
                "audience": "web",
                "ttl_seconds": 60,
            },
            who="editor",
        )
        self.assertEqual(r_glink.status, 201, r_glink.body)
        ex_link = self.req("POST", "/v1/preview/exchange", {"secret": r_glink.json()["secret"], "expand": 1}, who="web_preview")
        self.assertEqual(ex_link.status, 200, ex_link.body)
        self.assertEqual(ex_link.json()["title"], "Linked Unsaved")
        self.assertIn(article["id"], ex_link.json()["included"])
        self.assertNotIn(own_entry["id"], ex_link.json()["included"])
        self.assertEqual(ex_link.json()["included"][article["id"]]["title"], "Published Article v1")

        # 10. Revoking issuer's edit_any permission invalidates an existing candidate grant on exchange!
        r_gperm = self.req("POST", previews_url, {"candidate": valid_cand, "audience": "web", "ttl_seconds": 120}, who="editor")
        self.assertEqual(r_gperm.status, 201, r_gperm.body)
        gperm = r_gperm.json()
        self.grant_action(self.editor, "edit_any", allow=False)
        self.assertEqual(self.req("POST", "/v1/preview/exchange", {"secret": gperm["secret"]}, who="web_preview").status, 404)
        self.grant_action(self.editor, "edit_any", allow=True)
        # Clean up gperm via revocation.
        self.assertEqual(self.req("DELETE", f"{previews_url}/{gperm['grant_id']}", who="owner").status, 200)

        # 11. Zero changes to revision history, reverse usage, workflow, search, delivery, publication events,
        # and zero candidate content in audit_events or server logs!
        self.assertEqual(
            self.db_query("SELECT COUNT(*) FROM revisions WHERE space_id=? AND entry_id=?", (self.space, article["id"]))[0][0],
            revs_before,
        )
        self.assertEqual(
            self.db_query("SELECT COUNT(*) FROM entry_references WHERE space_id=?", (self.space,))[0][0],
            refs_after_setup,
        )
        self.assertEqual(
            self.db_query("SELECT * FROM public_search_docs WHERE space_id=? ORDER BY entry_id", (self.space,)),
            search_before,
        )
        self.assertEqual(
            self.db_query("SELECT id, status, version FROM review_requests WHERE space_id=? ORDER BY id", (self.space,)),
            reviews_before,
        )
        self.assertEqual(
            self.db_query(
                "SELECT COUNT(*) FROM audit_events WHERE space_id=? AND action IN ('entry.save','entry.publish','entry.withdraw','entry.create')",
                (self.space,),
            )[0][0],
            pub_events_after_setup,
        )
        # Delivery endpoint and public search still serve only the published title, never candidate text.
        deliv = self.req("GET", f"/v1/delivery/entries/{article['id']}", who="delivery")
        self.assertEqual(deliv.status, 200, deliv.body)
        self.assertEqual(deliv.json()["title"], "Published Article v1")
        search = self.req("GET", "/v1/delivery/search?q=CANDIDATE_SECRET_TITLE_ALPHA", who="delivery")
        self.assertEqual(search.status, 200, search.body)
        self.assertEqual(search.json()["items"], [])

        # Audit table and server logs contain zero candidate text or secrets.
        audit_dump = json.dumps(self.db_query("SELECT * FROM audit_events WHERE space_id=?", (self.space,)))
        server_logs = self.server.log.read_text()
        for sensitive in ("CANDIDATE_SECRET_TITLE_ALPHA", "CANDIDATE_SECRET_TITLE_BETA", ga["secret"], gb["secret"], grev["secret"]):
            self.assertNotIn(sensitive, audit_dump)
            self.assertNotIn(sensitive, server_logs)

    def test_expiry_cleanup_survives_server_restart_via_cli_and_opportunistic_triggers(self):
        article = self.create_entry("article", "restart-story", "Restart Saved", article_content("Restart Saved"))
        previews_url = f"/v1/manage/entries/{article['id']}/previews"
        cand = {
            "base_revision_id": article["draft_revision_id"],
            "expected_version": article["version"],
            "title": "Restart Unsaved",
            "content": article_content("Restart Unsaved"),
        }

        # Issue three short-lived candidate grants and one longer-lived grant before restarting the server.
        g_cli = self.req("POST", previews_url, {"candidate": cand, "audience": "web", "ttl_seconds": 1}).json()
        g_ex = self.req("POST", previews_url, {"candidate": cand, "audience": "web", "ttl_seconds": 1}).json()
        g_iss = self.req("POST", previews_url, {"candidate": cand, "audience": "web", "ttl_seconds": 1}).json()
        g_live = self.req("POST", previews_url, {"candidate": cand, "audience": "web", "ttl_seconds": 120}).json()
        self.assertEqual(
            self.db_query("SELECT COUNT(*) FROM preview_snapshots WHERE space_id=?", (self.space,))[0][0],
            4,
        )

        # Simulate server shutdown & restart while waiting past the 1-second TTL.
        self.stop_server()
        time.sleep(1.15)
        self.start_server()

        # Expired snapshot rows survived the restart in SQLite before cleanup runs.
        self.assertEqual(
            self.db_query("SELECT COUNT(*) FROM preview_snapshots WHERE space_id=?", (self.space,))[0][0],
            4,
        )

        # 1. Local CLI cleanup (`sanguine jobs clean-previews`) deterministically purges the 3 expired snapshots,
        # preserving the 1 unexpired snapshot across the restart!
        cleaned = json.loads(self.cli("jobs", "clean-previews", "--space", self.space))
        self.assertEqual(cleaned, {"purged_snapshots": 3})
        remaining = self.db_query("SELECT grant_id FROM preview_snapshots WHERE space_id=?", (self.space,))
        self.assertEqual(remaining, [(g_live["grant_id"],)])

        # 2. Opportunistic cleanup on expired exchange: backdate g_live's expiry in SQLite and restart,
        # then verify attempting to exchange it returns 404 AND deletes the expired snapshot row.
        past_ms = int(time.time() * 1000) - 5000
        self.stop_server()
        self.db_exec(
            "UPDATE preview_grants SET issued_at_ms=?, expires_at_ms=? WHERE space_id=? AND id=?",
            (past_ms - 1000, past_ms, self.space, g_live["grant_id"]),
        )
        self.db_exec(
            "UPDATE preview_snapshots SET expires_at_ms=? WHERE space_id=? AND grant_id=?",
            (past_ms, self.space, g_live["grant_id"]),
        )
        self.start_server()

        r_exp_ex = self.req("POST", "/v1/preview/exchange", {"secret": g_live["secret"]}, who="web_preview")
        self.assertEqual(r_exp_ex.status, 404, r_exp_ex.body)
        self.assertEqual(
            self.db_query("SELECT COUNT(*) FROM preview_snapshots WHERE space_id=?", (self.space,))[0][0],
            0,
        )

        # 3. Opportunistic cleanup on issuance: issue a 1s grant, restart after expiry, then issue a new grant
        # and confirm only the new grant's snapshot remains.
        g_stale = self.req("POST", previews_url, {"candidate": cand, "audience": "web", "ttl_seconds": 1}).json()
        self.stop_server()
        time.sleep(1.15)
        self.start_server()
        g_fresh = self.req("POST", previews_url, {"candidate": cand, "audience": "web", "ttl_seconds": 60}).json()
        rows = self.db_query("SELECT grant_id FROM preview_snapshots WHERE space_id=?", (self.space,))
        self.assertEqual(rows, [(g_fresh["grant_id"],)])
        self.assertNotEqual(g_stale["grant_id"], g_fresh["grant_id"])

        # Expired grants issued before restart still return uniform 404 on exchange.
        for dead in (g_cli, g_ex, g_iss, g_stale):
            self.assertEqual(self.req("POST", "/v1/preview/exchange", {"secret": dead["secret"]}, who="web_preview").status, 404)


if __name__ == "__main__":
    unittest.main()
