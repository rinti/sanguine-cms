"""Private revision discussions on a disposable loopback service."""

from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3
import unittest

from test_entries_api import EntryApiCase
from test_revisions import history, part

ENTRIES = "/v1/manage/entries"
MISSING = {"error": {"code": "not_found", "path": ""}}
NOTE = "<script>private feedback</script>\n**literal** 🐝"
HEADING = part("h", "heading", text="Hello", level=2)
CALLOUT = part("c", "callout", text="Text", tone="info", internal_note="Private")


def path(entry):
    return f"{ENTRIES}/{entry['id']}/discussions"


class Discussions(EntryApiCase):
    def call(self, method, url, body=None, who="owner", status=200):
        reply = self.req(method, url, body, who)
        self.assertEqual(reply.status, status, (url, reply.body))
        return reply.json()

    def create(self, slug="story", who="owner"):
        return self.call("POST", ENTRIES, {
            "slug": slug, "title": slug, "type_key": "page",
            "content": {"title": slug, "body": [HEADING, CALLOUT]},
        }, who, 201)

    def save(self, entry, parts):
        return self.call("PUT", f"{ENTRIES}/{entry['id']}/draft", {
            "expected_version": entry["version"], "content": {"title": "Changed", "body": parts},
        })

    def start(self, entry, who="owner", **fields):
        return self.call("POST", path(entry), {
            "revision_id": entry["draft_revision_id"], "body": NOTE, **fields,
        }, who, 201)

    def snapshot(self, *tables):
        with sqlite3.connect(self.db) as db:
            return [db.execute(f"SELECT * FROM {table}").fetchall() for table in tables]

    def test_follow_stable_part_and_validate_historical_fields(self):
        entry = self.create()
        url = path(entry)
        whole = self.start(entry)
        title = self.start(entry, field_path="/content/title")
        anchor = dict(part_id="h", field_path="/parts/h/value/text")
        thread = self.start(entry, **anchor)
        self.assertEqual(thread["anchor_state"], "current")
        self.assertEqual(thread["comments"][0]["body"], NOTE)
        second = self.save(entry, [CALLOUT, HEADING])
        old = self.start(entry, **anchor)
        self.assertEqual(old["anchor_state"], "moved")

        def states():
            return {t["id"]: t["anchor_state"] for t in self.call("GET", url)}

        self.assertEqual(states(), {thread["id"]: "moved", old["id"]: "moved",
                                    whole["id"]: "outdated", title["id"]: "current"})
        self.save(second, [CALLOUT, {**HEADING, "id": "replacement"}])
        self.assertEqual(states()[thread["id"]], "outdated")
        self.assertEqual(self.start(entry, part_id="h")["anchor_state"], "outdated")
        self.assertEqual(self.call("GET", history(entry) + "/" + entry["draft_revision_id"])["content"],
                         entry["content"])

    def test_nested_part_moves_between_containers(self):
        def columns(left, right):
            return [part("layout", "columns", left=left, right=right)]

        para = part("nested", "paragraph", text="Hello")
        sibling = part("sibling", "paragraph", text="Other")
        entry = self.call("POST", ENTRIES, {
            "slug": "layout", "title": "Layout", "type_key": "layout_page",
            "content": {"title": "Layout", "body": columns([para], [sibling])},
        }, status=201)
        self.start(entry, part_id="nested", field_path="/parts/nested/value/text")
        changed = self.save(entry, columns([sibling], [para]))
        self.assertEqual(self.call("GET", path(entry))[0]["anchor_state"], "moved")
        self.save(changed, columns([sibling], [part("nested", "section", heading="New", items=[{**para, "id": "p"}])]))
        self.assertEqual(self.call("GET", path(entry))[0]["anchor_state"], "outdated")

    def test_approval_race_and_atomic_body_free_events(self):
        entry = self.create()
        policies = "/v1/manage/review-policies"
        for action in ("review", "view_draft"):
            self.grant("entry", entry["id"], self.editor, action)
        self.grant("entry", entry["id"], self.viewer, "view_draft")
        policy = self.call("POST", policies, {
            "name": "Desk", "stages": [{"principal_ids": [self.editor]}],
        }, status=201)
        self.call("PUT", policies + "/assignments", {
            "scope": {"kind": "space", "id": self.space}, "policy_id": policy["id"],
        })
        guard = {"expected_version": entry["version"], "revision_id": entry["draft_revision_id"]}
        pending = self.call("POST", f"{ENTRIES}/{entry['id']}/reviews", guard, status=201)
        self.call("POST", f"/v1/manage/reviews/{pending['id']}/approve",
                  {"expected_version": 1, "stage_index": 0}, "editor")
        tables = ("entries", "revisions", "review_requests", "review_decisions")
        before = self.snapshot(*tables)
        revisions = self.call("GET", history(entry))
        thread = self.start(entry, "viewer", part_id="h")
        url = f"{path(entry)}/{thread['id']}"
        reply = self.call("POST", url + "/replies", {"body": "second private note"}, "editor", 201)
        self.assertEqual([x["author_id"] for x in reply["comments"]], [self.viewer, self.editor])
        self.assertEqual(reply["version"], 2)
        self.call("POST", url + "/resolve", {"expected_version": 1}, "viewer", 409)
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda who: self.req("POST", url + "/resolve",
                                                           {"expected_version": 2}, who), ["editor", "viewer"]))
        self.assertEqual(sorted(r.status for r in responses), [200, 409])
        self.assertEqual(self.call("GET", path(entry) + "?status=open"), [])
        closed, = self.call("GET", path(entry) + "?status=resolved")
        self.assertEqual(closed["version"], 3)
        self.call("POST", url + "/resolve", {"expected_version": 3}, status=409)
        self.call("POST", url + "/replies", {"body": NOTE}, status=409)
        reopened = self.call("POST", url + "/reopen", {"expected_version": 3}, "editor")
        self.assertEqual((reopened["status"], reopened["version"]), ("open", 4))
        self.assertEqual(before, self.snapshot(*tables))
        self.assertEqual(self.call("GET", history(entry)), revisions)
        audit = self.call("GET", f"/v1/manage/audit?entry_id={entry['id']}")
        events = [ev for ev in audit["items"] if ev["target_id"] == thread["id"]]
        self.assertCountEqual([ev["action"] for ev in events],
                              ["discussion.open", "discussion.reply", "discussion.resolve", "discussion.reopen"])
        self.assertTrue(all(ev["revision_id"] == guard["revision_id"] for ev in events))
        ledger, outbox = self.snapshot("audit_events", "outbox")
        self.assertTrue({ev["event_id"] for ev in events} <= {row[1] for row in outbox})
        live = self.call("POST", f"{ENTRIES}/{entry['id']}/publish", guard)
        for data in (audit, ledger, outbox, live):
            self.assertNotIn("private feedback", json.dumps(data))
            self.assertNotIn("second private note", json.dumps(data))

    def test_audit_only_reader_gets_event_ids_without_draft_or_comment_text(self):
        entry = self.create()
        self.grant("entry", entry["id"], self.viewer, "audit")
        copy = "Unpublished heading copy"
        note = "Internal callout annotation"
        feedback = "Discussion about the callout"
        parts = [part("h", "heading", text=copy, level=2),
                 part("c", "callout", text="Tip", tone="info", internal_note=note)]
        saved = self.save(entry, parts)
        self.assertEqual(saved["content"]["body"], parts)
        thread = self.start(saved, part_id="c", body=feedback)
        self.assertEqual(thread["comments"][0]["body"], feedback)
        self.assertEqual(self.call("GET", path(saved), who="viewer", status=404), MISSING)
        self.assertEqual(self.call("GET", history(saved), who="viewer", status=404), MISSING)
        audit = self.call("GET", f"/v1/manage/audit?entry_id={entry['id']}", who="viewer")
        events = [item for item in audit["items"] if item["revision_id"] == saved["draft_revision_id"]]
        self.assertCountEqual([(e["action"], e["target_id"]) for e in events],
                              [("entry.save", entry["id"]), ("discussion.open", thread["id"])])
        ledger, jobs = self.snapshot("audit_events", "outbox")
        for rows in (ledger, jobs):
            ids = {(row[0], row[1]) for row in rows}
            for event in events:
                self.assertIn((self.space, event["event_id"]), ids)
        for data in (audit, ledger, jobs):
            encoded = json.dumps(data)
            for text in (copy, note, feedback):
                self.assertNotIn(text, encoded)

    def test_visibility_ownership_and_revocation(self):
        entry = self.create()
        other = self.create("other")
        foreign = self.create(who="outsider")
        url = path(entry)
        rid = entry["draft_revision_id"]
        for wrong in (other["draft_revision_id"], foreign["draft_revision_id"], "absent"):
            self.assertEqual(self.call("POST", url, {"revision_id": wrong, "body": NOTE}, status=404), MISSING)
        for principal in (self.viewer, self.editor):
            self.grant("entry", entry["id"], principal, "view_draft")
        self.grant("entry", other["id"], self.editor, "review")
        thread = self.start(entry, "viewer")
        suffix = "/" + thread["id"]
        for target in (path(other) + suffix, url + "/absent"):
            self.assertEqual(self.call("POST", target + "/replies", {"body": NOTE}, status=404), MISSING)
        self.call("POST", url + suffix + "/resolve", {"expected_version": 1}, "editor", 403)
        self.call("POST", url + suffix + "/resolve", {"expected_version": 1}, "viewer")
        self.call("POST", url + suffix + "/reopen", {"expected_version": 2}, "editor", 403)
        restricted = {"part_id": "c", "field_path": "/parts/c/value/internal_note"}
        self.call("POST", url, {"revision_id": rid, "body": NOTE, **restricted}, "editor", 400)
        private_field = self.start(entry, **restricted)
        self.assertEqual(private_field["anchor_state"], "current")
        self.assertEqual(self.call("GET", url + "?status=open", who="editor")[0]["anchor_state"], "outdated")
        self.grant("entry", entry["id"], self.editor, "admin")
        self.assertEqual(self.call("GET", url + "?status=open", who="editor")[0]["anchor_state"], "current")
        self.call("POST", url + suffix + "/reopen", {"expected_version": 2}, "editor")
        self.call("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": "entry", "id": entry["id"]}, "add": False, "version": self.policy_version,
            "value": {"subject": "principal", "id": self.viewer, "action": "view_draft"},
        })
        for who in ("viewer", "outsider", "author_b"):
            for tail, data in [("", None), ("", {"revision_id": rid, "body": NOTE}),
                               (suffix + "/replies", {"body": NOTE}), (suffix + "/resolve", {"expected_version": 3}),
                               (suffix + "/reopen", {"expected_version": 3})]:
                self.assertEqual(self.call("POST" if data else "GET", url + tail, data, who, 404), MISSING)
        self.call("GET", url, who=None, status=401)
        self.call("GET", url, who="identity_only", status=403)

    def test_strict_input_paging_and_outbox_rollback(self):
        entry = self.create()
        url = path(entry)
        data = {"body": NOTE, "revision_id": entry["draft_revision_id"]}
        for fields in ({"body": ""}, {"body": " \n\t "}, {"body": "\u00a0\u2003\u3000"},
                       {"body": "é" * 2001}, {"body": "\x00"}, {"revision_id": "r" * 129},
                       {"part_id": "p" * 65}, {"field_path": "/" + "f" * 1024},
                       {"body": {}}, {"extra": 1}, {"part_id": None}, {"part_id": "missing"},
                       {"part_id": "h", "field_path": "/parts/c/value/text"}, {"field_path": ""},
                       {"field_path": "/content/body/0/value/text"}, {"revision_id": ""}):
            self.call("POST", url, {**data, **fields}, status=400)
        for query in ("status=all", "status=open&status=open", "limit=101", "limit=0",
                      "offset=-1", "comment_offset=-1", "unknown=0"):
            self.call("GET", url + "?" + query, status=400)
        self.call("GET", url, {}, status=400)
        self.assertEqual(self.req("HEAD", url).status, 200)
        self.assertEqual(self.req("PUT", url).status, 405)
        self.assertEqual(self.call("GET", url), [])
        first = self.start(entry, body="é" * 2000)
        self.start(entry)
        items = self.call("GET", url)
        self.assertEqual(self.call("GET", url + "?limit=1&offset=1"), items[1:])
        replies = url + "/" + first["id"] + "/replies"
        for invalid in ("  ", "\u2003", "é" * 2001):
            self.call("POST", replies, {"body": invalid}, status=400)
        for i in range(10):
            latest = self.call("POST", replies, {"body": str(i)}, status=201)
        self.assertTrue(latest["has_more_comments"])
        self.assertEqual([c["body"] for c in latest["comments"]], list(map(str, range(10))))
        earlier = self.call("GET", url + "?comment_offset=10")
        self.assertEqual(next(t for t in earlier if t["id"] == first["id"]), {**latest,
                         "comments": first["comments"], "has_more_comments": False})
        tables = ("discussion_threads", "discussion_comments", "audit_events", "outbox")
        before = self.snapshot(*tables)
        with sqlite3.connect(self.db) as db:
            db.execute("CREATE TRIGGER stop BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'stop'); END")
        self.call("POST", replies, {"body": NOTE}, status=500)
        self.call("POST", url, data, status=500)
        self.assertEqual(self.snapshot(*tables), before)


if __name__ == "__main__":
    unittest.main()
