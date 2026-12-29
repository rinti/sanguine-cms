"""Scoped immutable audit summaries on a disposable loopback service."""

import json
import sqlite3
import time
import unittest
from urllib.parse import urlencode

from test_entries_api import EntryApiCase, article_content
from test_media import make_png

AUDIT = "/v1/manage/audit"
ENTRIES = "/v1/manage/entries"


class AuditHistory(EntryApiCase):
    def page(self, who="owner", status=200, **filters):
        path = AUDIT + ("?" + urlencode(filters) if filters else "")
        reply = self.req("GET", path, who=who)
        self.assertEqual(reply.status, status, reply.body)
        data = reply.json()
        if status == 200:
            self.assertIn("no-store", reply.headers["Cache-Control"])
            self.assertEqual(set(data), {"items", "limit", "next_cursor"})
            self.assertEqual(data["limit"], filters.get("limit", 50))
            for event in data["items"]:
                self.assertEqual(set(event), {
                    "event_id", "created_at_ms", "correlation_id", "action", "outcome",
                    "target_kind", "target_id", "secondary_target_id", "revision_id", "actor",
                })
                self.assertEqual(set(event["actor"]), {"principal_id", "kind", "name"})
        return data

    def write(self, path, body, method="POST", who="owner"):
        reply = self.req(method, path, body, who)
        self.assertIn(reply.status, (200, 201), reply.body)
        return reply.json()

    def create(self, slug, parent=None):
        return self.write(ENTRIES, {
            "parent_id": parent, "type_key": "article", "slug": slug,
            "title": slug, "content": article_content("unpublished-body"),
        })["id"]

    def seed(self, entry, number, action="entry.save", source=None, dest=None):
        # A controlled time and ID exercise both sides of the compound boundary.
        with sqlite3.connect(self.db) as db:
            db.execute("""
                INSERT INTO audit_events(space_id,event_id,occurred_ms,actor_id,action,request_id,
                    target_kind,target_id,scope_kind,scope_id,source_parent_id,destination_parent_id)
                VALUES(?,?,123,?,?,?,'entry',?,'entry',?,?,?)
            """, (self.space, f"{number:032x}", self.owner, action, f"fixture-{number}",
                  entry, entry, source, dest))

    def test_scoped_keyset_ties_intervening_inserts_filters_and_revocation(self):
        branch = self.create("branch")
        visible = self.create("child", branch)
        hidden = self.create("hidden")
        self.grant("entry", branch, self.viewer, "audit")
        self.grant("entry", hidden, self.viewer, "view_draft")
        for i in range(1, 16):
            self.seed(visible if i % 2 else hidden, i)
        filters = {"actor_id": self.owner, "action": "entry.save", "from_ms": 123, "to_ms": 123}
        first = self.page("viewer", limit=3, **filters)
        self.assertEqual(len(first["items"]), 3)
        cursor = first["next_cursor"]
        self.assertTrue(cursor)
        for key, value in (("actor_id", self.viewer), ("entry_id", visible), ("action", "entry.move"),
                           ("from_ms", 122), ("to_ms", 124)):
            self.page("viewer", status=400, cursor=cursor, **{**filters, key: value})
        self.page("owner", status=400, cursor=cursor, **filters)
        self.page("outsider", status=400, cursor=cursor, **filters)
        self.page("viewer", status=400, cursor=cursor + "x", **filters)
        self.seed(visible, 17)
        seen = first["items"]
        for size in (2, 2, 2):
            page = self.page("viewer", limit=size, cursor=cursor, **filters)
            self.assertNotIn(hidden, json.dumps(page))
            seen.extend(page["items"])
            cursor = page["next_cursor"]
        self.assertIsNone(cursor)
        self.assertEqual([x["event_id"] for x in seen], [f"{i:032x}" for i in range(15, 0, -2)])
        self.assertEqual(self.page("viewer", entry_id=hidden, **filters),
                         {"items": [], "limit": 50, "next_cursor": None})
        self.assertEqual(self.page("viewer", to_ms=122)["items"], [])
        self.assertEqual(self.page("viewer", from_ms=124, action="entry.save")["items"], [])
        self.grant("entry", hidden, self.viewer, "audit")
        self.write("/v1/manage/policy/grants", {
            "scope": {"kind": "entry", "id": branch}, "version": self.policy_version, "add": False,
            "value": {"subject": "principal", "id": self.viewer, "action": "audit"},
        })
        after = self.page("viewer", cursor=first["next_cursor"], **filters)
        self.assertEqual([e["target_id"] for e in after["items"]], [hidden] * 5)

    def test_moves_require_both_parents_and_current_target_even_after_archive(self):
        left, right, third = (self.create(slug) for slug in ("left", "right", "third"))
        entry = self.create("traveller", left)
        path = f"{ENTRIES}/{entry}"
        self.grant("entry", right, self.viewer, "audit")
        self.grant("entry", left, self.editor, "audit")
        self.grant("entry", entry, self.editor, "audit")
        self.write(path + "/move", {"expected_version": 1, "destination_parent_id": right, "position": 0})
        filters = {"entry_id": entry, "action": "entry.move"}
        for who in ("viewer", "editor", "outsider"):
            self.assertEqual(self.page(who, **filters)["items"], [])
        self.grant("entry", left, self.viewer, "audit")
        move, = self.page("viewer", **filters)["items"]
        self.assertEqual((move["target_id"], move["secondary_target_id"]), (entry, right))
        self.seed(entry, 20, "entry.move", None, right)
        self.seed(entry, 21, "entry.move", left, "missing")
        self.assertEqual(self.page(**filters)["items"], [move])
        self.write(path + "/move", {"expected_version": 2, "destination_parent_id": third, "position": 0})
        self.write(path + "/archive", {"expected_version": 3})
        self.assertNotIn(entry, json.dumps(self.page("viewer")))
        self.assertEqual(self.page("viewer", entry_id=entry)["items"], [])
        archived, = self.page("editor", entry_id=entry, action="entry.archive")["items"]
        self.assertEqual(archived["target_id"], entry)
        self.assertEqual(self.page("editor", **filters)["items"], [])

    def test_ledger_projection_across_workflows_and_rollback(self):
        entry = self.create("workflow")
        path = f"{ENTRIES}/{entry}"
        self.grant("space", self.space, self.viewer, "audit")
        self.grant("space", self.space, self.editor, "review")
        self.tokens["second"] = self.issue(self.space, self.owner)
        lease = self.write(path + "/lease", {}, who="second")
        self.write(path + "/lease/override", {})
        initial, = self.page(entry_id=entry, action="entry.create")["items"]
        self.assertEqual(initial["actor"], {"principal_id": self.owner, "kind": "user", "name": "Owner"})
        self.write(path + "/draft", {"expected_version": 1, "content": article_content("other-draft")}, "PUT")
        restored = self.write(path + "/revisions/" + initial["revision_id"] + "/restore", {"expected_version": 2})
        guard = {"expected_version": 3, "revision_id": restored["draft_revision_id"]}
        policies = "/v1/manage/review-policies"
        policy = self.write(policies, {"name": "Approval", "stages": [{"principal_ids": [self.editor]}]})
        self.write(policies + "/assignments", {
            "scope": {"kind": "entry", "id": entry}, "policy_id": policy["id"],
        }, "PUT")
        review = self.write(path + "/reviews", guard)
        self.write("/v1/manage/reviews/" + review["id"] + "/approve", {
            "expected_version": 1, "stage_index": 0, "reason": "private-review-message",
        }, who="editor")
        schedule, = self.write(path + "/schedules", {
            "expected_version": 3, "publish_at_ms": int(time.time() * 1000) + 60000,
        })
        self.write(path + "/schedules/" + schedule["id"], None, "DELETE")
        published = self.write(path + "/publish", guard)
        self.write(path + "/withdraw", {**guard, "expected_version": published["version"]})
        actions = ["entry.create", "entry.lease_override", "entry.save", "entry.restore",
                   "review_policy.assign", "review.submit", "review.approve", "schedule.create",
                   "schedule.cancelled", "entry.publish", "entry.withdraw"]
        items = self.page("viewer", entry_id=entry)["items"]
        self.assertCountEqual([e["action"] for e in items], actions)
        self.assertTrue(all(e["outcome"] == "success" for e in items))
        with sqlite3.connect(self.db) as db:
            secrets = [s for row in db.execute("SELECT id,digest FROM credentials") for s in row]
            db.execute("""CREATE TRIGGER reject_job BEFORE INSERT ON outbox
                          BEGIN SELECT RAISE(ABORT,'rollback'); END""")
        failure = self.req("PUT", path + "/draft", {"expected_version": 5, "content": article_content("reject")})
        self.assertEqual(failure.status, 500)
        self.assertEqual(self.page("viewer", entry_id=entry)["items"], items)
        full = json.dumps(self.page("viewer"))
        for value in [*secrets, *self.tokens.values(), lease["lease_generation"], failure.headers["X-Request-ID"],
                      "unpublished-body", "other-draft", "private-review-message", "review_reason"]:
            self.assertNotIn(value, full)
        self.assertIn("grant.add", full)
        self.assertIn("review_policy.create", full)

    def test_media_and_local_actions_require_space_audit(self):
        self.grant("entry", self.space_root_id(), self.viewer, "audit")
        one, two = (self.write("/v1/manage/folders", {"name": name})["id"] for name in ("One", "Two"))
        upload = self.server.request("POST", f"/v1/manage/assets?folder_id={one}&filename=test.png",
                                     make_png(), self.auth(extra={"Content-Type": "image/png"}))
        self.assertEqual(upload.status, 201, upload.body)
        asset = upload.json()["id"]
        path = f"/v1/manage/assets/{asset}"
        self.write(path, {"version": 1, "alt_text": "private-alt"}, "PATCH")
        self.write(path, {"version": 2, "folder_id": two}, "PATCH")
        self.write(path + "/archive", {"version": 3})
        for action in ("asset.create", "asset.update", "asset.move", "asset.archive", "folder.create", "credential.issue"):
            self.assertEqual(self.page("viewer", action=action)["items"], [])
            self.assertTrue(self.page(action=action)["items"])
        move, = self.page(action="asset.move")["items"]
        self.assertEqual((move["target_id"], move["secondary_target_id"]), (asset, two))
        created, = self.page(action="asset.create")["items"]
        self.assertEqual(created["correlation_id"], upload.headers["X-Request-ID"])
        self.assertIsNone(created["secondary_target_id"])
        self.assertNotIn("private-alt", json.dumps(self.page()))
        self.assertEqual(self.page(actor_id="local")["items"][0]["actor"]["kind"], "system")

    def test_group_scope_and_skipped_schedule_outcome(self):
        entry = self.create("scheduled")
        scope = {"kind": "entry", "id": entry}

        def policy(route, value, add=True):
            result = self.write("/v1/manage/policy/" + route, {
                "scope": scope, "version": self.policy_version, "add": add, "value": value,
            })
            self.policy_version = result["version"]
            return result["id"]

        group = policy("groups", "Audit team")
        member = {"group_id": group, "principal_id": self.viewer}
        policy("members", member)
        policy("grants", {"subject": "group", "id": group, "action": "audit"})
        path = f"{ENTRIES}/{entry}"
        schedule, = self.write(path + "/schedules", {
            "expected_version": 1, "publish_at_ms": time.time_ns() // 1_000_000,
        })
        self.write(path + "/draft", {"expected_version": 1, "content": article_content("superseded")}, "PUT")
        self.assertEqual(self.cli("jobs", "run-schedules", "--space", self.space, "--limit", "1"), "1")
        skipped, = self.page("viewer", entry_id=entry, action="schedule.skipped")["items"]
        self.assertEqual(skipped["outcome"], "skipped")
        self.assertEqual(skipped["correlation_id"], schedule["id"])
        self.assertEqual(self.page("viewer", action="entry.publish")["items"], [])
        policy("members", member, False)
        self.page("viewer", status=403)

    def test_read_only_methods_permissions_and_invalid_input(self):
        before = self.table_counts()
        for who, status in ((None, 401), ("identity_only", 403), ("editor", 403)):
            self.page(who, status)
        self.page(limit=100)
        reply = self.req("HEAD", AUDIT)
        self.assertEqual((reply.status, reply.body), (200, b""))
        for method in ("POST", "PUT", "DELETE", "PATCH", "OPTIONS"):
            self.assertEqual(self.req(method, AUDIT).status, 405)
        self.assertEqual(self.req("GET", AUDIT, {}).status, 400)
        for query in ("limit=0", "limit=101", "limit=2&limit=2", "limit=1.5", "from_ms=-1",
                      "from_ms=3&to_ms=2", "to_ms=9223372036854775808", "from_ms=%2B1",
                      "entry_id=", "actor_id=%20", "actor_id=a&actor_id=b", "action=bad!",
                      "action=", "offset=0", "cursor=", "cursor=bad", "cursor=__8.x", "cursor=" + "a"*513):
            self.assertEqual(self.req("GET", AUDIT + "?" + query).status, 400, query)
        self.assertEqual(self.table_counts(), before)


if __name__ == "__main__":
    unittest.main()
