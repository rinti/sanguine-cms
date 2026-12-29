"""Immutable history, structural comparison and guarded draft restoration over loopback."""

from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3
import unittest

from test_entries_api import EntryApiCase, article_content


def part(pid, kind, **value):
    return {"id": pid, "kind": kind, "value": value}


def history(entry):
    return f"/v1/manage/entries/{entry['id']}/revisions"


class RevisionIntegration(EntryApiCase):
    def create(self, slug="story", kind="article", content=None, who="owner", **fields):
        result = self.req("POST", "/v1/manage/entries", {
            "type_key": kind, "slug": slug, "title": slug,
            "content": content or article_content(slug), **fields,
        }, who)
        self.assertEqual(result.status, 201, result.body)
        return result.json()

    def save(self, entry, content, **fields):
        result = self.req("PUT", f"/v1/manage/entries/{entry['id']}/draft", {
            "expected_version": entry["version"], "content": content, **fields,
        })
        self.assertEqual(result.status, 200, result.body)
        return result.json()

    def read(self, entry, suffix="", who="owner", status=200):
        result = self.req("GET", history(entry) + suffix, who=who)
        self.assertEqual(result.status, status, result.body)
        return result.json()

    def restore(self, entry, rid, who="owner", status=200):
        result = self.req("POST", f"{history(entry)}/{rid}/restore",
                          {"expected_version": entry["version"]}, who)
        self.assertEqual(result.status, status, result.body)
        return result.json()

    def snapshot(self):
        with sqlite3.connect(self.db) as db:
            return [db.execute(f"SELECT * FROM {table}").fetchall() for table in
                    ("entries", "revisions", "entry_references", "audit_events", "outbox")]

    def test_pagination_across_new_save_and_guards(self):
        a = self.create()
        b = self.save(a, article_content("B"))
        c = self.save(b, article_content("C"))
        first = self.read(c, "?limit=2")
        self.assertEqual([x["revision_id"] for x in first["items"]],
                         [c["draft_revision_id"], b["draft_revision_id"]])
        self.assertTrue(first["items"][0]["is_draft"])
        self.assertEqual(first["items"][0]["created_at"], c["created_ms"])
        self.assertEqual(first["items"][0]["created_by"], self.owner)
        self.save(c, article_content("D"))
        last = self.read(c, f"?limit=2&cursor={first['next_cursor']}")
        self.assertIsNone(last["next_cursor"])
        self.assertEqual([x["revision_id"] for x in last["items"]], [a["draft_revision_id"]])
        self.assertEqual(self.read(c)["limit"], 50)
        self.assertEqual(self.read(c, "/" + a["draft_revision_id"])["content"], a["content"])
        for suffix in ("?limit=0", "?limit=101", "?limit=1&limit=2", "?offset=5", "?cursor=",
                       "?cursor=" + "a" * 129, "/diff", "/diff?from=a", "/diff?from=a&to=b&from=c"):
            self.read(c, suffix, status=400)
        for suffix in ("", "/" + a["draft_revision_id"], "/diff?from=a&to=b"):
            self.assertEqual(self.req("GET", history(c) + suffix, {}).status, 400)
        path = history(c) + "/" + a["draft_revision_id"] + "/restore"
        for bad in ({}, {"expected_version": False}, {"expected_version": 0},
                    {"expected_version": 4, "content": {}}):
            self.assertEqual(self.req("POST", path, bad).status, 400)
        duplicate = b'{"expected_version":4,"expected_version":4}'
        self.assertEqual(self.server.request("POST", path, duplicate,
                         self.auth(extra={"Content-Type": "application/json"})).status, 400)

    def test_cross_entry_and_space_and_live_permissions(self):
        a = self.create()
        rid = a["draft_revision_id"]
        other = self.create("other")
        foreign = self.create(who="outsider")
        self.grant("entry", a["id"], self.viewer, "view_draft")
        self.grant("entry", a["id"], self.viewer, "edit_own")
        self.grant("entry", a["id"], self.editor, "edit_any")
        before = self.snapshot()
        missing = {"error": {"code": "not_found", "path": ""}}
        for wrong in (other["draft_revision_id"], foreign["draft_revision_id"], "absent"):
            for suffix in ("/" + wrong, f"/diff?from={wrong}&to={rid}", f"/diff?from={rid}&to={wrong}",
                           "?cursor=" + wrong):
                self.assertEqual(self.read(a, suffix, status=404), missing)
            self.assertEqual(self.restore(a, wrong, status=404), missing)
        for who, status in (("editor", 404), ("outsider", 404), ("identity_only", 403), (None, 401)):
            for suffix in ("", "/" + rid, f"/diff?from={rid}&to={rid}"):
                self.read(a, suffix, who, status)
            self.restore(a, rid, who, status)
        self.restore(a, rid, "viewer", 403)
        self.assertEqual(self.snapshot(), before)
        root = self.space_root_id()
        for action in ("create", "view_draft", "edit_own"):
            self.grant("entry", root, self.author_b, action)
        own = self.create("own", who="author_b")
        self.assertEqual(self.restore(own, own["draft_revision_id"], "author_b")["version"], 2)

    def test_diff_tracks_ids_across_containers_without_descendant_noise(self):
        def paragraph(pid, text):
            return part(pid, "paragraph", text=text)

        section = part("s", "section", heading="Stable", items=[paragraph("inner", "Nested")])
        col = part("cols", "columns", left=[section, paragraph("p", "Before")],
                   right=[paragraph("gone", "Delete")])
        a = self.create(kind="layout_page", content={"title": "Page", "body": [col, paragraph("end", "End")]})
        col2 = part("cols", "columns", left=[paragraph("new", "Insert")],
                    right=[paragraph("p", "After"), section])
        b = self.save(a, {"title": "Page", "body": [paragraph("end", "End"), col2]})
        diff = self.read(a, f"/diff?from={a['draft_revision_id']}&to={b['draft_revision_id']}")
        self.assertEqual([x["part_id"] for x in diff["added"]], ["new"])
        self.assertEqual([x["part_id"] for x in diff["removed"]], ["gone"])
        moves = {x["part_id"]: x for x in diff["moved"]}
        self.assertEqual(set(moves), {"cols", "end", "s", "p"})
        self.assertEqual(moves["p"], {"part_id": "p", "old_container": "/parts/cols/value/left",
                        "new_container": "/parts/cols/value/right", "old_index": 1, "new_index": 0})
        self.assertEqual(diff["modified"], [{"part_id": "p", "path": "/parts/p/value/text",
                                             "before": "Before", "after": "After"}])

    def test_redact_both_sides_and_preserve_current_fields(self):
        def content(note, status):
            obj = article_content("Same")
            obj["internal_notes"] = note
            obj["editorial_status"] = status
            obj["author"]["internal_email"] = note
            return obj

        a = self.create(content=content("past", "draft"))
        b = self.save(a, content("current", "draft"))
        for action in ("view_draft", "edit_any"):
            self.grant("entry", a["id"], self.editor, action)
        suffix = f"/diff?from={a['draft_revision_id']}&to={b['draft_revision_id']}"
        self.assertEqual(len(self.read(a, suffix)["modified"]), 2)
        restricted = self.read(a, suffix, "editor")
        for group in ("added", "removed", "moved", "modified"):
            self.assertEqual(restricted[group], [])
        self.assertNotIn("internal", json.dumps(self.read(a, "/" + a["draft_revision_id"], "editor")))
        c = self.save(b, content("latest", "approved"))
        new = self.restore(c, a["draft_revision_id"], "editor")
        self.assertNotIn("internal", json.dumps(new))
        self.assertEqual(new["content"]["editorial_status"], "approved")
        stored = self.read(c, "/" + new["draft_revision_id"])
        self.assertEqual(stored["content"], c["content"])
        self.assertEqual(stored["created_by"], self.editor)
        heading = part("h", "heading", text="Header", level=2)
        page = self.create("page", "page", {"title": "Page", "body": [heading]})
        for action in ("view_draft", "edit_any"):
            self.grant("entry", page["id"], self.editor, action)
        note = part("note", "callout", text="Public", tone="info", internal_note="Private")
        updated = self.save(page, {"title": "Page", "body": [heading, note]})
        before = self.snapshot()
        self.restore(updated, page["draft_revision_id"], "editor", 403)
        self.assertEqual(self.snapshot(), before)

    def test_upgrade_restore_race_and_published_pointer(self):
        target = self.create("target")
        card = part("c", "ref_card", target=target["id"])
        a = self.create("original", "linked_article", {"title": "A", "sections": [card]}, schema_version=1)
        b = self.save(a, {"title": "B"}, title="New", slug="new", schema_version=2)
        live = self.req("POST", f"/v1/manage/entries/{a['id']}/publish",
                        {"expected_version": 2, "revision_id": b["draft_revision_id"]}).json()
        source = a["draft_revision_id"]
        path = f"{history(a)}/{source}/restore"
        before = self.snapshot()
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(lambda _: self.req("POST", path, {"expected_version": 3}), range(2)))
        self.assertEqual(sorted(r.status for r in replies), [200, 409])
        restored = next(r.json() for r in replies if r.status == 200)
        after = self.snapshot()
        self.assertEqual([len(x)-len(y) for x, y in zip(after, before)], [0, 1, 1, 1, 1])
        self.assertEqual(restored["schema_version"], 2)
        self.assertEqual(restored["version"], 4)
        self.assertEqual(restored["slug"], "original")
        self.assertEqual(restored["title"], "original")
        self.assertEqual(restored["content"]["sections"], [part("c", "ref_card", entry=target["id"])])
        self.assertEqual(restored["published_revision_id"], live["published_revision_id"])
        self.assertEqual(restored["published_path"], "/new")
        new_id = restored["draft_revision_id"]
        self.assertNotIn(new_id, [source, b["draft_revision_id"]])
        self.assertEqual(self.read(a, "/" + source)["content"], a["content"])
        self.assertEqual(self.read(a, "/" + new_id)["restored_from_revision_id"], source)
        items = self.read(a)["items"]
        self.assertEqual(items[0]["restored_from_revision_id"], source)
        self.assertTrue(items[0]["is_draft"] and items[1]["is_published"])
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("""SELECT revision_id FROM audit_events JOIN outbox USING(space_id,event_id)
                WHERE action='entry.restore' AND target_id=?""", (a["id"],)).fetchall(), [(new_id,)])
            self.assertEqual(db.execute("""SELECT target_entry_id,field_path FROM entry_references
                WHERE source_revision_id=?""", (new_id,)).fetchall(), [(target["id"], "/sections/0/value/entry")])
        self.assertEqual(self.restore(live, source, status=409)["error"]["code"], "version_conflict")
        self.assertEqual(self.snapshot(), after)

    def test_revalidate_historical_target_before_restoring_usage(self):
        target = self.create("target")
        a = self.create("source", "linked_article", {"title": "A", "featured": target["id"]})
        b = self.save(a, {"title": "B"})
        result = self.req("POST", f"/v1/manage/entries/{target['id']}/archive", {"expected_version": 1})
        self.assertEqual(result.status, 200, result.body)
        before = self.snapshot()
        error = self.restore(b, a["draft_revision_id"], status=422)
        self.assertEqual(error["error"]["code"], "invalid_entry_ref")
        self.assertEqual(self.snapshot(), before)

    def test_invalid_archive_and_event_failure_do_not_mutate(self):
        a = self.create()
        with sqlite3.connect(self.db) as db:
            db.execute("""INSERT INTO revisions(space_id,entry_id,id,type_key,slug,title,author_id,
                created_ms,schema_version,content) VALUES (?,?,'broken','article','old','Old',?,1,1,'{}')""",
                       (self.space, a["id"], self.owner))
        before = self.snapshot()
        self.restore(a, "broken", status=422)
        self.assertEqual(self.snapshot(), before)
        for table in ("audit_events", "outbox"):
            with sqlite3.connect(self.db) as db:
                db.execute(f"""CREATE TRIGGER reject_event BEFORE INSERT ON {table}
                               BEGIN SELECT RAISE(ABORT,'test failure'); END""")
                self.restore(a, a["draft_revision_id"], status=500)
                self.assertEqual(self.snapshot(), before)
                db.execute("DROP TRIGGER reject_event")
        archived = self.req("POST", f"/v1/manage/entries/{a['id']}/archive", {"expected_version": 1}).json()
        self.assertEqual(self.restore(archived, a["draft_revision_id"], status=409)["error"]["code"],
                         "entry_archived")


if __name__ == "__main__":
    unittest.main()
