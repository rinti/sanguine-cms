"""Exact-revision publication through the real loopback management API."""

from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3
import unittest

from test_entries_api import EntryApiCase, article_content


class PublicationIntegration(EntryApiCase):
    def create(self, slug, *, parent=None, kind="article", content=None, who="owner"):
        data = {"slug": slug, "title": slug, "type_key": kind,
                "content": article_content(slug) if content is None else content}
        if parent:
            data["parent_id"] = parent["id"]
        result = self.req("POST", "/v1/manage/entries", data, who)
        self.assertEqual(result.status, 201, result.body)
        return result.json()

    def save(self, entry, slug, content=None):
        result = self.req("PUT", f"/v1/manage/entries/{entry['id']}/draft", {
            "expected_version": entry["version"], "slug": slug, "title": slug,
            "content": article_content(slug) if content is None else content,
        })
        self.assertEqual(result.status, 200, result.body)
        return result.json()

    def change(self, entry, action="publish", *, status=200, code=None, who="owner", **overrides):
        field = "draft_revision_id" if action == "publish" else "published_revision_id"
        data = {"revision_id": entry[field], "expected_version": entry["version"], **overrides}
        result = self.req("POST", f"/v1/manage/entries/{entry['id']}/{action}", data, who)
        self.assertEqual(result.status, status, result.body)
        if code:
            self.assertEqual(result.json()["error"]["code"], code)
        return result.json()

    def snapshot(self):
        with sqlite3.connect(self.db) as db:
            return [db.execute(f"SELECT * FROM {table}").fetchall() for table in
                    ("entries", "revisions", "entry_references", "audit_events", "outbox")]

    def test_exact_head_repeat_race_and_withdraw_with_newer_draft(self):
        a = self.create("first")
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda _: self.req("POST", f"/v1/manage/entries/{a['id']}/publish", {
                "revision_id": a["draft_revision_id"], "expected_version": 1,
            }), range(2)))
        self.assertEqual(sorted(r.status for r in responses), [200, 409])
        live = next(r.json() for r in responses if r.status == 200)
        self.assertEqual(live["published_path"], "/first")
        self.assertEqual(live["version"], 2)
        before = self.snapshot()
        self.assertEqual(self.change(live), live)
        self.assertEqual(self.snapshot(), before)
        b = self.save(live, "second")
        self.assertEqual(b["published_revision_id"], a["draft_revision_id"])
        self.assertEqual(b["published_path"], "/first")
        self.assertNotEqual(b["draft_revision_id"], b["published_revision_id"])
        self.change(b, status=409, revision_id=a["draft_revision_id"])
        self.change(b, "withdraw", status=409, revision_id=b["draft_revision_id"])
        self.change(b, "withdraw", status=409, expected_version=2)
        off = self.change(b, "withdraw")
        self.assertEqual(off["version"], 4)
        self.assertIsNone(off["published_path"])
        self.assertIsNone(off["published_revision_id"])
        self.assertEqual(off["content"], b["content"])
        self.assertEqual(off["draft_revision_id"], b["draft_revision_id"])
        with sqlite3.connect(self.db) as db:
            events = db.execute("""
                SELECT action, revision_id FROM audit_events JOIN outbox USING(space_id,event_id)
                WHERE space_id=? AND target_id=? AND action IN ('entry.publish','entry.withdraw')
                ORDER BY action
            """, (self.space, a["id"])).fetchall()
            self.assertEqual(events, [(f"entry.{op}", a["draft_revision_id"]) for op in ("publish", "withdraw")])
            self.assertEqual(db.execute("SELECT count(*) FROM revisions WHERE space_id=? AND entry_id=?",
                                        (self.space, a["id"])).fetchone()[0], 2)

    def test_visibility_version_foreign_revision_and_strict_body(self):
        item = self.create("item")
        other = self.create("other")
        foreign = self.create("item", who="outsider")
        self.grant("entry", item["id"], self.viewer, "view_draft")
        self.grant("entry", item["id"], self.editor, "publish")
        for action in ("publish", "withdraw"):
            path = f"/v1/manage/entries/{item['id']}/{action}"
            body = {"expected_version": 1, "revision_id": item["draft_revision_id"]}
            missing = self.req("POST", f"/v1/manage/entries/absent/{action}", body)
            self.assertEqual(missing.status, 404)
            for who in ("outsider", "editor", "author_b"):
                denied = self.req("POST", path, body, who)
                self.assertEqual((denied.status, denied.body), (404, missing.body))
            for who in ("viewer", "identity_only"):
                self.assertEqual(self.req("POST", path, body, who).status, 403)
            self.assertEqual(self.req("POST", path, body, None).status, 401)
            for malformed in ({}, {"expected_version": 1}, {"revision_id": "id"},
                              {**body, "extra": 1}, {**body, "revision_id": ""},
                              {**body, "revision_id": 1}, {**body, "expected_version": False},
                              {**body, "expected_version": 0}):
                self.assertEqual(self.req("POST", path, malformed).status, 400)
            duplicate = json.dumps(body)[:-1] + ', "revision_id":"again"}'
            headers = self.auth(extra={"Content-Type": "application/json"})
            self.assertEqual(self.server.request("POST", path, duplicate.encode(), headers).status, 400)
            before = self.snapshot()
            for mismatch in (foreign, other):
                self.change(item, action, revision_id=mismatch["draft_revision_id"], status=409)
            self.assertEqual(self.snapshot(), before)
            item = self.change(item, action)

    def test_ancestor_path_reservation_replacement_and_descendants(self):
        parent = self.create("guides")
        child = self.create("child", parent=parent)
        self.change(child, status=409, code="unpublished_parent")
        live = self.change(parent)
        renamed = self.save(live, "library")
        duplicate = self.create("guides")
        self.change(duplicate, status=409, code="path_taken")
        sub = self.change(child)
        self.assertEqual(sub["published_path"], "/guides/child")
        self.change(renamed, status=409, code="published_branch")
        self.change(renamed, "withdraw", status=409, code="published_branch")
        self.change(sub, "withdraw")
        self.assertEqual(self.change(renamed)["published_path"], "/library")
        self.assertEqual(self.change(duplicate)["published_path"], "/guides")

    def test_only_required_live_targets_block_withdrawal(self):
        target = self.create("target")
        card = {"kind": "ref_card", "value": {"entry": target["id"]}}
        group = {"kind": "group", "value": {"heading": "Links", "items": [card]}}
        source = self.create("source", kind="linked_article", content={"title": "Source", "sections": [group]})
        invalid = self.change(source, status=422, code="invalid_entry_ref")
        self.assertEqual(invalid["error"]["path"], "/content/sections/0/value/items/0/value/entry")
        live = self.change(target)
        source = self.change(source)
        draft = self.save(source, "source", {"title": "Optional", "featured": target["id"]})
        self.change(live, "withdraw", status=409, code="entry_referenced")
        optional = self.change(draft)
        self.save(optional, "source", {"title": "Draft only", "sections": [group]})
        self.change(live, "withdraw")
        callout = self.create("note", kind="callout", content={"heading": "Note", "body": "Hello", "tone": "info"})
        pinned = self.change(callout)
        self.assertIsNone(pinned["published_path"])
        self.assertEqual(pinned["published_revision_id"], callout["draft_revision_id"])

    def test_audit_and_outbox_failure_roll_back_both_actions(self):
        target = self.change(self.create("target"))
        card = {"kind": "ref_card", "value": {"entry": target["id"]}}
        item = self.create("item", kind="linked_article", content={"title": "Link", "sections": [card]})
        for action in ("publish", "withdraw"):
            for table in ("audit_events", "outbox"):
                with self.subTest(action=action, table=table), sqlite3.connect(self.db) as db:
                    db.execute(f"""CREATE TRIGGER reject_event BEFORE INSERT ON {table}
                                   BEGIN SELECT RAISE(ABORT,'test failure'); END""")
                    before = self.snapshot()
                    self.change(item, action, status=500)
                    self.assertEqual(self.snapshot(), before)
                    db.execute("DROP TRIGGER reject_event")
            item = self.change(item, action)


if __name__ == "__main__":
    unittest.main()
