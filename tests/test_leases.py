"""Session leases over independent HTTP connections and disposable SQLite stores."""

from concurrent.futures import ThreadPoolExecutor
import sqlite3
import threading
import unittest

from local_http import local_server
from test_entries_api import EntryApiCase, article_content


class LeaseIntegration(EntryApiCase):
    def setUp(self):
        super().setUp()
        self.tokens["second"] = self.issue(self.space, self.owner)
        self.root_id = self.space_root_id()
        self.entry = self.create("story")
        self.base = "/v1/manage/entries/" + self.entry["id"]
        self.path = self.base + "/lease"

    def create(self, slug, parent=None):
        reply = self.req("POST", "/v1/manage/entries", {
            "parent_id": parent, "type_key": "article", "slug": slug,
            "title": slug, "content": article_content(slug),
        })
        self.assertEqual(reply.status, 201, reply.body)
        return reply.json()

    def lease(self, who="owner", method="GET", body=None, status=200, suffix="", server=None):
        reply = self.req(method, self.path + suffix, body, who, server)
        self.assertEqual(reply.status, status, reply.body)
        return reply.json()

    def mutations(self, who, expected):
        before = self.table_counts()
        guard = {"expected_version": 1}
        for method, suffix, body in (
            ("PUT", "/draft", {**guard, "content": article_content("New")}),
            ("POST", "/revisions/" + self.entry["draft_revision_id"] + "/restore", guard),
            ("POST", "/move", {**guard, "position": 0, "destination_parent_id": self.root_id}),
            ("POST", "/archive", guard),
        ):
            reply = self.req(method, self.base + suffix, body, who)
            self.assertEqual(reply.status, expected, (suffix, reply.body))
            if expected == 409:
                self.assertEqual(reply.json(), {"error": {"code": "lease_held", "path": ""}})
        self.assertEqual(self.table_counts(), before)
        self.assertEqual(self.req("GET", self.base).json(), self.entry)

    def test_two_servers_race_same_principal_and_guard_mutations(self):
        other = self.start_server()
        ready = threading.Barrier(2)

        def acquire(who):
            ready.wait(timeout=5)
            return self.req("POST", self.path, {}, who, other if who == "second" else self.server)

        sessions = ["owner", "second"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(acquire, sessions))
        statuses = [reply.status for reply in replies]
        self.assertCountEqual(statuses, [200, 409])
        winner, loser = (sessions[statuses.index(s)] for s in (200, 409))
        acquired, conflict = (replies[statuses.index(s)].json() for s in (200, 409))
        self.assertEqual(conflict["error"]["code"], "lease_held")
        self.assertEqual(conflict["lease"], self.lease(loser))
        self.assertEqual(conflict["lease"]["holder_name"], "Owner")
        self.assertFalse(conflict["lease"]["held_by_me"])
        self.assertIsNone(conflict["lease"]["lease_generation"])
        self.assertEqual(acquired, self.lease(winner))
        self.assertEqual(acquired["expires_at_ms"] - acquired["acquired_at_ms"], 120000)
        generation = {"lease_generation": acquired["lease_generation"]}
        self.lease(winner, "POST", {}, 409)
        self.assertEqual(self.lease(loser, "POST", generation, 409), conflict)
        self.lease(loser, "DELETE", generation, 409)
        self.mutations(loser, 409)
        renewed = self.lease(winner, "POST", generation)
        self.assertEqual(renewed["acquired_at_ms"], acquired["acquired_at_ms"])
        self.assertGreaterEqual(renewed["expires_at_ms"], acquired["expires_at_ms"])
        draft = {"expected_version": 1, "content": article_content("Edited")}
        self.assertEqual(self.req("PUT", self.base + "/draft", draft, winner).status, 200)
        stale = self.req("PUT", self.base + "/draft", draft, winner)
        self.assertEqual(stale.json()["error"]["code"], "version_conflict")
        self.assertFalse(self.lease(winner, "DELETE", generation)["active"])
        draft["expected_version"] = 2
        self.assertEqual(self.req("PUT", self.base + "/draft", draft, loser).status, 200)

    def test_restart_expiry_reacquisition_and_stale_replay(self):
        with local_server(database=self.db) as first:
            held = self.lease("owner", "POST", server=first)
        with local_server(database=self.db) as restarted:
            self.assertEqual(self.lease(server=restarted), held)
            self.lease("second", "POST", {}, 409, server=restarted)
        # Age both endpoints together. Blood's TestControl covers the exact millisecond.
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE entry_leases SET acquired_at_ms=1, expires_at_ms=120001")
        self.assertFalse(self.lease()["active"])
        old = {"lease_generation": held["lease_generation"]}
        self.lease("owner", "POST", old, 409)
        fresh = self.lease("owner", "POST")
        self.assertNotEqual(fresh["lease_generation"], old["lease_generation"])
        for method in ("POST", "DELETE"):
            self.lease("owner", method, old, 409)
            self.assertEqual(self.lease(), fresh)
        self.assertEqual(self.req("POST", self.base + "/archive", {"expected_version": 1}).status, 200)
        self.lease(status=409)
        self.lease("owner", "POST", status=409)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM entry_leases").fetchone()[0], 0)

    def test_lease_on_grandchild_blocks_branch_move(self):
        child = self.create("child", self.entry["id"])
        leaf = self.create("leaf", child["id"])
        destination = self.create("destination")
        self.path = "/v1/manage/entries/" + leaf["id"] + "/lease"
        self.lease("second", "POST")
        move = {"expected_version": 1, "destination_parent_id": destination["id"], "position": 0}
        before = self.table_counts()
        blocked = self.req("POST", self.base + "/move", move)
        self.assertEqual(blocked.status, 409)
        self.assertEqual(blocked.json(), {"error": {"code": "lease_held", "path": ""}})
        self.assertEqual(self.table_counts(), before)
        self.assertEqual(self.req("GET", self.base).json(), self.entry)
        moved = self.req("POST", self.base + "/move", move, "second")
        self.assertEqual(moved.status, 200, moved.body)
        self.assertEqual(moved.json()["parent_id"], destination["id"])

    def test_live_grants_and_administrative_override_rollback(self):
        for action in ("view_draft", "edit_any", "move", "delete"):
            self.grant("entry", self.root_id, self.editor, action)
        held = self.lease("editor", "POST")
        self.lease("editor", "POST", {}, 403, "/override")
        revoked = self.req("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": "entry", "id": self.root_id}, "version": self.policy_version,
            "add": False, "value": {"subject": "principal", "id": self.editor, "action": "edit_any"},
        })
        self.assertEqual(revoked.status, 200, revoked.body)
        self.mutations("editor", 403)
        self.lease("editor", "POST", {"lease_generation": held["lease_generation"]}, 403)
        before = self.table_counts()
        with sqlite3.connect(self.db) as db:
            db.execute("""CREATE TRIGGER reject_override BEFORE INSERT ON outbox
                          BEGIN SELECT RAISE(ABORT, 'fixture'); END""")
        self.lease("owner", "POST", {}, 500, "/override")
        self.assertEqual(self.lease("editor"), held)
        self.assertEqual(self.table_counts(), before)
        with sqlite3.connect(self.db) as db:
            db.execute("DROP TRIGGER reject_override")
        taken = self.lease("owner", "POST", {}, 200, "/override")
        self.assertTrue(taken["held_by_me"])
        self.assertNotEqual(taken["lease_generation"], held["lease_generation"])
        self.assertEqual(self.lease("editor")["holder_name"], "Owner")
        self.assertEqual(self.table_counts()[-1], before[-1] + 1)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("""SELECT space_id, actor_id, target_id FROM audit_events
                WHERE action='entry.lease_override'""").fetchall(), [(self.space, self.owner, self.entry["id"])])

    def test_visibility_scope_input_validation_and_limited_admin(self):
        self.lease("owner", "POST")
        for who, status in ((None, 401), ("identity_only", 403), ("outsider", 404), ("viewer", 404)):
            for method, body, suffix in (("GET", None, ""), ("POST", {}, ""),
                                         ("DELETE", {"lease_generation": "old"}, ""), ("POST", {}, "/override")):
                result = self.lease(who, method, body, status, suffix)
                self.assertEqual(set(result), {"error"})
        self.grant("entry", self.entry["id"], self.viewer, "view_draft")
        self.assertEqual(self.lease("viewer"), self.lease("second"))
        self.lease("viewer", "POST", {}, 403)
        for body in ({"ttl": 999999}, {"lease_generation": None}, {"lease_generation": ""}, [], 1):
            self.lease("owner", "POST", body, 400)
        self.lease("owner", "DELETE", {}, 400)
        self.lease("owner", "GET", {}, 400)
        self.lease("owner", "POST", {}, 400, "?ttl=1")
        self.lease("owner", "POST", {"lease_generation": "x"}, 400, "/override")
        duplicate = b'{"lease_generation":"a","lease_generation":"b"}'
        self.assertEqual(self.server.request("DELETE", self.path, duplicate,
                         self.auth(extra={"Content-Type": "application/json"})).status, 400)
        self.grant("entry", self.entry["id"], self.viewer, "admin")
        self.assertFalse(self.lease("viewer", "POST", {}, 200, "/override")["active"])
        self.lease("viewer", "POST", {}, 403)
        self.lease("owner", "POST", {}, 409, "/override")


if __name__ == "__main__":
    unittest.main()
