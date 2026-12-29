"""Editorial review over loopback HTTP and isolated SQLite stores."""

from concurrent.futures import ThreadPoolExecutor
import sqlite3
import threading
import unittest

from test_entries_api import EntryApiCase

POLICIES = "/v1/manage/review-policies"
ASSIGN = POLICIES + "/assignments"
ENTRIES = "/v1/manage/entries"
QUEUE = "/v1/manage/reviews"


class Reviews(EntryApiCase):
    def setUp(self):
        super().setUp()
        self.scope = {"kind": "space", "id": self.space}
        self.stages = [{"principal_ids": [self.editor]}, {"principal_ids": [self.viewer]}]
        for reviewer in (self.editor, self.viewer):
            self.grant("space", self.space, reviewer, "review")

    def call(self, method, path, body=None, who="owner", status=200):
        response = self.req(method, path, body, who)
        self.assertEqual(response.status, status, (path, response.body))
        return response.json()

    def create(self, slug, parent=None):
        return self.call("POST", ENTRIES, {
            "type_key": "index", "title": slug, "slug": slug, "content": {}, "parent_id": parent,
        }, status=201)

    def policy(self, stages=None):
        return self.call("POST", POLICIES, {
            "name": "Editorial", "stages": self.stages if stages is None else stages,
        }, status=201)

    def assign(self, policy, entry=None, who="owner", status=200):
        scope = {"kind": "entry", "id": entry["id"]} if entry else self.scope
        return self.call("PUT", ASSIGN, {"scope": scope, "policy_id": policy["id"]}, who, status)

    def remove(self, assignment, status=200):
        return self.call("DELETE", ASSIGN, {
            "scope": assignment["scope"], "policy_id": assignment["policy_id"], "assignment_id": assignment["id"],
        }, status=status)

    def head(self, entry, action, who="owner", status=200):
        return self.call("POST", f"{ENTRIES}/{entry['id']}/{action}", {
            "expected_version": entry["version"], "revision_id": entry["draft_revision_id"],
        }, who, status)

    def submit(self, entry, who="owner", status=201):
        return self.head(entry, "reviews", who, status)

    def blocked(self, entry):
        self.assertEqual(self.head(entry, "publish", status=409)["error"]["code"], "review_incomplete")

    def decide(self, review, who="editor", action="approve", status=200, **extra):
        return self.call("POST", f"{QUEUE}/{review['id']}/{action}", {
            "expected_version": review["version"], "stage_index": review["stage_index"], **extra,
        }, who, status)

    def save(self, entry):
        return self.call("PUT", f"{ENTRIES}/{entry['id']}/draft", {
            "expected_version": entry["version"], "content": {"title": "Changed"},
        })

    def membership(self, route, value, add=True):
        result = self.call("POST", "/v1/manage/policy/" + route, {
            "scope": self.scope, "version": self.policy_version, "add": add, "value": value,
        })
        self.policy_version = result["version"]
        return result["id"]

    def test_editorial_actions_and_draft_gate(self):
        actions = "/v1/manage/policy/editorial-actions"
        entry = self.create("status")
        path = f"{ENTRIES}/{entry['id']}/reviews"
        for url in (path, actions):
            self.call("GET", url, who="identity_only", status=403)
            self.call("GET", url + "?extra=1", status=400)
            self.assertEqual(self.req("HEAD", url, None, "owner").status, 200)
        self.call("GET", path, who="outsider", status=404)
        self.call("GET", path, who="viewer", status=404)
        self.assertEqual(self.call("GET", actions, who="author_b"), [])
        self.grant("entry", entry["id"], self.author_b, "audit")
        self.assertEqual(self.call("GET", actions, who="author_b"), ["audit"])
        self.assertEqual(self.call("GET", path)["status"], "not_required")
        self.assign(self.policy())
        self.assertEqual(self.call("GET", path)["status"], "unsubmitted")
        review = self.submit(entry)
        second = self.decide(review)
        self.assertEqual(self.call("GET", path), {
            "status": "pending", "stage_index": 1, "stage_count": 2, "stale_approval": False,
            "revision_id": entry["draft_revision_id"], "change_reason": None,
        })
        self.decide(second, "viewer", "request-changes", reason="Revise copy")
        self.grant("entry", entry["id"], self.viewer, "view_draft")
        self.assertIsNone(self.call("GET", path, who="viewer")["change_reason"])
        self.assertEqual(self.call("GET", path)["change_reason"], "Revise copy")
        updated = self.save(entry)
        self.assertTrue(self.call("GET", path)["stale_approval"])
        self.decide(self.decide(self.submit(updated)), "viewer")
        self.assertEqual(self.call("GET", path)["status"], "approved")
        self.assertFalse(self.call("GET", path)["stale_approval"])

    def test_exact_revision_separate_publish_and_audit(self):
        entry = self.create("story")
        self.submit(entry, status=409)
        self.assign(self.policy())
        self.blocked(entry)
        self.submit(entry, "viewer", 404)
        first = self.submit(entry)
        self.submit(entry, status=409)
        self.assertEqual(self.call("GET", QUEUE, who="editor"), [first])
        self.assertEqual(self.call("GET", QUEUE, who="viewer"), [])
        self.decide(first, "viewer", status=403)
        self.decide(first, "outsider", status=404)
        self.decide(first, stage_index=1, status=409)
        self.decide(first, extra=True, status=400)
        self.decide(first, reason=None, status=400)
        second = self.decide(first, reason="Checked copy")
        self.assertEqual((second["version"], second["stage_index"], second["status"]), (2, 1, "pending"))
        self.blocked(entry)
        self.assertEqual(self.call("GET", QUEUE, who="viewer"), [second])
        self.assertEqual(self.decide(second, "viewer")["status"], "approved")
        self.decide(second, "viewer", status=409)
        self.assertIsNone(self.call("GET", f"{ENTRIES}/{entry['id']}")["published_revision_id"])
        self.assertEqual(self.head(entry, "publish")["published_revision_id"], entry["draft_revision_id"])
        with sqlite3.connect(self.db) as db:
            events = db.execute("""
                SELECT action,actor_id,stage_index,review_reason,revision_id FROM audit_events
                JOIN outbox USING(space_id,event_id) WHERE space_id=? AND target_id=? ORDER BY action,stage_index
            """, (self.space, first["id"])).fetchall()
            self.assertEqual(events, [
                ("review.approve", self.editor, 0, "Checked copy", entry["draft_revision_id"]),
                ("review.approve", self.viewer, 1, None, entry["draft_revision_id"]),
                ("review.submit", self.owner, 0, None, entry["draft_revision_id"]),
            ])
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_restoring_approved_content_requires_fresh_review_and_keeps_live_revision(self):
        self.assign(self.policy())
        original = self.create("restored")
        self.decide(self.decide(self.submit(original)), "viewer")
        live = self.head(original, "publish")
        changed = self.save(live)
        pending = self.decide(self.submit(changed))

        path = f"{ENTRIES}/{original['id']}"
        source = original["draft_revision_id"]
        restored = self.call("POST", f"{path}/revisions/{source}/restore",
                             {"expected_version": changed["version"]})
        self.assertEqual(restored["content"], original["content"])
        self.assertNotIn(restored["draft_revision_id"], (source, changed["draft_revision_id"]))
        self.assertEqual(restored["published_revision_id"], source)
        self.assertEqual(self.call("GET", path + "/reviews")["status"], "unsubmitted")
        self.assertEqual(self.call("GET", QUEUE, who="viewer"), [])
        self.decide(pending, "viewer", status=409)
        self.blocked(restored)

        fresh = self.submit(restored)
        self.assertEqual((fresh["revision_id"], fresh["stage_index"]), (restored["draft_revision_id"], 0))
        second = self.decide(fresh)
        self.blocked(restored)
        self.decide(second, "viewer")
        self.assertEqual(self.call("GET", path)["published_revision_id"], source)
        self.assertEqual(self.head(restored, "publish")["published_revision_id"], restored["draft_revision_id"])

    def test_author_and_distinct_submitter_denied_changes_then_new_draft(self):
        for permission in ("edit_any", "view_draft"):
            self.grant("space", self.space, self.editor, permission)
        self.assign(self.policy([{"principal_ids": [self.owner, self.editor, self.viewer]}]))
        entry = self.create("copy")
        review = self.submit(entry, "editor")
        self.decide(review, "owner", status=403)
        self.decide(review, "editor", status=403)
        self.decide(review, "viewer", reason="a" * 1001, status=400)
        self.assertEqual(self.decide(review, "viewer", "request-changes", reason="Rework")["status"], "changes_requested")
        self.submit(entry, status=409)
        self.blocked(entry)
        revised = self.save(entry)
        self.submit(entry, status=409)
        fresh = self.submit(revised)
        self.assertNotEqual(review["revision_id"], fresh["revision_id"])
        self.assertEqual(self.decide(fresh, action="cancel")["status"], "cancelled")
        self.blocked(revised)
        self.decide(self.submit(revised))
        self.head(revised, "publish")

    def test_membership_revocation_permission_and_filtered_pagination(self):
        group = self.membership("groups", "Copy desk")
        member = {"group_id": group, "principal_id": self.editor}
        self.membership("members", member)
        self.assign(self.policy([{"principal_ids": [self.viewer]}]))
        hidden = self.submit(self.create("hidden"))
        folder = self.create("desk")
        self.assign(self.policy([{"group_ids": [group]}]), folder)
        first = self.submit(self.create("first", folder["id"]))
        second = self.submit(self.create("second", folder["id"]))
        self.assertEqual(self.call("GET", QUEUE + "?limit=1", who="editor"), [first])
        self.assertEqual(self.call("GET", QUEUE + "?limit=1&offset=1", who="editor"), [second])
        self.assertEqual(self.call("GET", QUEUE, who="viewer"), [hidden])
        self.membership("members", member, False)
        self.assertEqual(self.call("GET", QUEUE, who="editor"), [])
        for action in ("approve", "cancel", "request-changes"):
            self.decide(first, action=action, status=403)
        self.membership("members", member)
        self.membership("grants", {"subject": "principal", "id": self.editor, "action": "review"}, False)
        self.assertEqual(self.call("GET", QUEUE, who="editor"), [])
        self.decide(second, status=404)
        self.grant("entry", first["entry_id"], self.editor, "review")
        self.assertEqual(self.call("GET", QUEUE, who="editor"), [first])
        self.decide(first)

    def test_two_servers_race_and_failed_outbox_rolls_back(self):
        self.assign(self.policy([{"principal_ids": [self.editor]}] * 2))
        r = self.submit(self.create("race"))
        path = f"{QUEUE}/{r['id']}/approve"
        barrier = threading.Barrier(2)

        def approve(server):
            barrier.wait(timeout=5)
            return self.req("POST", path, {"expected_version": 1, "stage_index": 0}, "editor", server)

        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(approve, [self.server, self.start_server()]))
        self.assertCountEqual([reply.status for reply in replies], [200, 409])
        current = self.call("GET", QUEUE, who="editor")[0]
        self.assertEqual(current["stage_index"], 1)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM review_decisions").fetchone()[0], 1)
            db.execute("CREATE TRIGGER reject_job BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'rollback'); END")
        self.decide(current, status=500)
        self.assertEqual(self.call("GET", QUEUE, who="editor"), [current])
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM review_decisions").fetchone()[0], 1)

    def test_edit_move_and_version_change_do_not_revive_approval(self):
        left, right = self.create("left"), self.create("right")
        self.head(left, "publish")
        self.head(right, "publish")
        branch = self.create("branch", left["id"])
        entry = self.create("story", branch["id"])
        policy = self.policy([{"principal_ids": [self.editor]}])
        self.assign(policy, left)
        right_anchor = self.assign(self.policy(), right)
        pending = self.submit(entry)
        entry = self.save(entry)
        self.decide(pending, status=409)
        self.decide(self.submit(entry))
        entry = self.save(entry)
        self.blocked(entry)
        self.decide(self.submit(entry))
        for parent in (right, left):
            branch = self.call("POST", f"{ENTRIES}/{branch['id']}/move", {
                "destination_parent_id": parent["id"], "position": 0, "expected_version": branch["version"],
            })
            self.blocked(entry)
            if parent == right:
                r = self.submit(entry)
                self.assertEqual(r["policy_id"], right_anchor["policy_id"])
                self.decide(r)
        self.assertEqual(self.call("GET", QUEUE, who="viewer"), [])
        self.decide(self.submit(entry))
        update = {"expected_version": 1, "stages": self.stages, "name": "Changed"}
        path = POLICIES + "/" + policy["id"]
        self.assertEqual(self.call("PUT", path, update)["version"], 2)
        self.call("PUT", path, update, status=409)
        self.blocked(entry)
        new = self.submit(entry)
        self.assertEqual(new["policy_version"], 2)
        self.call("PUT", path, dict(update, expected_version=2))
        self.decide(new, status=409)
        self.assertEqual(self.call("GET", QUEUE, who="editor"), [])

    def test_policy_admin_validation_assignment_precedence_and_no_policy(self):
        self.call("GET", POLICIES, who="identity_only", status=403)
        self.call("GET", QUEUE, who=None, status=401)
        self.call("GET", QUEUE + "?limit=0", status=400)
        self.call("GET", QUEUE + "?offset=1&offset=2", status=400)
        self.call("GET", POLICIES, who="editor", status=403)
        self.call("POST", POLICIES, {"name": "bad", "stages": self.stages}, "editor", 403)
        group = self.membership("groups", "Desk")
        self.call("POST", POLICIES, {"name": "bad", "stages": self.stages, "extra": True}, status=400)
        for stages in ([], [{}], [{"principal_ids": [self.editor], "group_id": group}], [{"group_ids": [group, group]}], [{"group_ids": ["unknown"]}],
                       [{"principal_ids": [self.outsider]}], [{"principal_ids": [self.editor, self.editor]}]):
            self.call("POST", POLICIES, {"name": "bad", "stages": stages}, status=400)
        policy = self.policy()
        entry = self.create("open")
        self.assign(policy, entry, "editor", 403)
        self.grant("entry", entry["id"], self.editor, "admin")
        self.assign(policy, who="editor", status=403)
        self.assign({"id": "missing"}, status=404)
        space = self.assign(policy)
        self.assign(policy, status=409)
        current = self.submit(entry)
        anchor = self.assign(policy, entry, "editor")
        self.decide(current, status=409)
        self.assertEqual(len(self.call("GET", POLICIES)["assignments"]), 2)
        self.remove(space)
        self.blocked(entry)
        self.remove(anchor)
        self.remove(anchor, 409)
        self.assertEqual(self.head(entry, "publish")["published_path"], "/open")


if __name__ == "__main__":
    unittest.main()
