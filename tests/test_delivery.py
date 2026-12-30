"""Public JSON over loopback, with credentials and revisions in disposable stores."""

import json
from pathlib import Path
import sqlite3
import unittest

from test_entries_api import EntryApiCase, article_content

DETAIL = "/v1/delivery/entries/"
MISSING = b'{"error":{"code":"not_found","path":""}}'
EXAMPLE = Path(__file__).resolve().parents[1] / "docs" / "delivery-example.json"


class DeliveryCase(EntryApiCase):
    def setUp(self):
        super().setUp()
        self.service = self.provision(self.space, "service", "Frontend")
        self.tokens["delivery"] = self.issue(self.space, self.service, "delivery")

    def create(self, slug, *, kind="article", title=None, content=None, parent=None, who="owner"):
        data = {"type_key": kind, "slug": slug, "title": title or slug,
                "content": article_content(slug, "Byline") if content is None else content}
        if parent:
            data["parent_id"] = parent["id"]
        result = self.req("POST", "/v1/manage/entries", data, who)
        self.assertEqual(result.status, 201, result.body)
        return result.json()

    def change(self, entry, action="publish", who="owner"):
        data = {"expected_version": entry["version"]}
        if action != "archive":
            field = "draft_revision_id" if action == "publish" else "published_revision_id"
            data["revision_id"] = entry[field]
        result = self.req("POST", f"/v1/manage/entries/{entry['id']}/{action}", data, who)
        self.assertEqual(result.status, 200, result.body)
        return result.json()

    def fetch(self, eid):
        reply = self.req("GET", DETAIL + eid, who="delivery")
        head = self.req("HEAD", DETAIL + eid, who="delivery")
        self.assertEqual((head.status, head.body), (reply.status, b""))
        for response in (reply, head):
            self.assertEqual(response.headers["Cache-Control"], "public, no-cache" if response.status == 200 else "private, no-store")
            self.assertEqual(response.headers["Content-Type"], "application/json")
            self.assertEqual(response.headers["Content-Length"], str(len(reply.body)))
        return reply

    def invisible(self, eid):
        reply = self.fetch(eid)
        self.assertEqual((reply.status, reply.body), (404, MISSING))

    def restrict(self, eid, value=True):
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE entries SET restricted=? WHERE space_id=? AND id=?", (value, self.space, eid))


class DeliveryIntegration(DeliveryCase):
    def test_exact_document_across_draft_and_republication(self):
        target = self.change(self.create("atlas"))
        fixture = json.loads(EXAMPLE.read_text().replace('"atlas"', json.dumps(target["id"])))
        guide = self.create(fixture["slug"], title=fixture["title"], kind=fixture["type"],
                            content=fixture["content"])
        self.invisible(guide["id"])
        live = self.change(guide)
        with sqlite3.connect(self.db) as db:
            published, = db.execute("SELECT published_ms FROM entries WHERE space_id=? AND id=?",
                                    (self.space, guide["id"])).fetchone()
        expected = dict(fixture, space_id=self.space, id=guide["id"], published_at_ms=published,
                        revision_id=guide["draft_revision_id"])
        self.assertIsInstance(published, int)
        before = self.fetch(guide["id"])
        self.assertEqual(before.status, 200, before.body)
        self.assertEqual(before.json(), expected)
        edit = self.req("PUT", f"/v1/manage/entries/{guide['id']}/draft", {
            "expected_version": live["version"], "slug": "future", "title": "New edition",
            "content": {"title": "Unpublished text"},
        })
        self.assertEqual(edit.status, 200, edit.body)
        counts = self.table_counts()
        self.assertEqual(self.fetch(guide["id"]).body, before.body)
        self.assertEqual(self.table_counts(), counts)
        self.change(edit.json())
        updated = self.fetch(guide["id"]).json()
        self.assertEqual(updated["revision_id"], edit.json()["draft_revision_id"])
        self.assertEqual(updated["path"], "/future")
        self.assertEqual(updated["content"], {"title": "Unpublished text"})

    def test_identical_absence_and_ancestor_checks(self):
        self.invisible("absent")
        foreign = self.change(self.create("other", who="outsider"), who="outsider")
        self.invisible(foreign["id"])
        parent = self.change(self.create("folder"))
        child = self.change(self.create("child", parent=parent))
        self.assertEqual(self.fetch(child["id"]).json()["path"], "/folder/child")
        for entry in (child, parent):
            self.restrict(entry["id"])
            self.invisible(child["id"])
            self.restrict(entry["id"], False)
        # Simulate a legacy branch below an unpublished non-root parent.
        with sqlite3.connect(self.db) as db:
            db.execute("""UPDATE entries SET published_path=NULL,published_id=NULL,published_ms=NULL,
                          publication_instance_id=NULL WHERE space_id=? AND id=?""", (self.space, parent["id"]))
        self.invisible(child["id"])
        item = self.create("item")
        self.invisible(item["id"])
        off = self.change(self.change(item), "withdraw")
        self.invisible(off["id"])
        self.change(off, "archive")
        self.invisible(off["id"])

    def test_field_policy_and_reference_redaction(self):
        public = article_content("Story", "Reader byline")
        private = dict(public, editorial_status="embargoed", internal_notes="Confidential",
                       author=dict(public["author"], internal_email="private@example.invalid"))
        article = self.change(self.create("story", content=private))
        self.assertEqual(self.fetch(article["id"]).json()["content"], public)
        part = {"id": "tip", "kind": "callout", "value": {"tone": "info", "text": "Map"}}
        heading = {"id": "h", "kind": "heading", "value": {"text": "Start", "level": 2}}
        page = self.change(self.create("visit", kind="page", content={"title": "Visit", "body": [
            heading, dict(part, value=dict(part["value"], review_note="Review", internal_note="Hidden")),
        ]}))
        self.assertEqual(self.fetch(page["id"]).json()["content"], {"title": "Visit", "body": [heading, part]})
        note = self.change(self.create("note", kind="callout",
                                       content={"heading": "Note", "body": "Hello", "tone": "info"}))
        self.assertIsNone(self.fetch(note["id"]).json()["path"])
        links = self.change(self.create("links", kind="linked_article",
                                        content={"title": "Links", "featured": article["id"]}))
        self.restrict(article["id"])
        self.assertEqual(self.fetch(links["id"]).json()["content"], {"title": "Links"})

    def test_isolated_service_scope_and_strict_requests(self):
        item = self.change(self.create("visible"))
        path = DETAIL + item["id"]
        self.cli("identity", "issue", "--space", self.space, "--principal", self.owner,
                 "--scope", "delivery", "--ttl", "60", status=1)
        self.tokens["manage_service"] = self.issue(self.space, self.service)
        for who in ("owner", "manage_service", "identity_only"):
            self.assertEqual(self.req("GET", path, who=who).status, 403)
        for url in ("/v1/manage/me", "/v1/manage/entries/" + item["id"]):
            self.assertEqual(self.req("GET", url, who="delivery").status, 403)
        self.assertEqual(self.req("GET", path, who=None).status, 401)
        self.assertEqual(self.req("GET", path + "?space_id=" + self.other_space, who="delivery").status, 400)
        self.assertEqual(self.req("GET", path, {}, "delivery").status, 400)
        self.assertEqual(self.req("POST", path, who="delivery").status, 405)
        self.cli("identity", "disable", "--space", self.space, "--principal", self.service)
        self.assertEqual(self.fetch(item["id"]).status, 401)
        self.assertNotIn(self.tokens["delivery"], self.server.log.read_text())


if __name__ == "__main__":
    unittest.main()
