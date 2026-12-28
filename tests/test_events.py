"""Exercise the audit boundary through real CLI writes and loopback requests."""

from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3
import unittest

from test_identity import IdentityFixture


class Events(IdentityFixture):
    def test_identity_records_one_event_per_command_without_credentials(self):
        first = self.issue(self.user)
        rotate = ("identity", "rotate", "--space", self.space, "--credential",
                  first["credential_id"], "--ttl")
        self.cli(*rotate, "0", status=2)
        second = self.issued(self.cli(*rotate, "60"))
        self.cli("identity", "revoke", "--space", self.space, "--credential", second["credential_id"])
        self.cli("identity", "disable", "--space", self.space, "--principal", self.user)
        with sqlite3.connect(self.db) as db:
            rows = db.execute("""SELECT action,actor_id,target_id,request_id,revision_id FROM audit_events
                                 WHERE space_id=?""", (self.space,)).fetchall()
            self.assertCountEqual([row[0] for row in rows], [
                "space.create", "principal.provision", "credential.issue", "credential.rotate",
                "credential.revoke", "principal.disable",
            ])
            self.assertEqual(len({row[3] for row in rows if row[3]}), len(rows))
            for action, actor, target, _, revision in rows:
                self.assertEqual(actor, "local")
                if action != "space.create":
                    self.assertEqual(target, self.user)
                    self.assertIsNone(revision)
            joined = db.execute("SELECT * FROM audit_events JOIN outbox USING(space_id,event_id)").fetchall()
            self.assertEqual(len(joined), len(rows))
            for identifier, digest in db.execute("SELECT id,digest FROM credentials"):
                self.assertFalse(any(value in repr(joined) for value in [identifier, digest, *self.secrets]))
            self.assertNotIn("Alice", repr(joined))

    def test_policy_events_use_server_request_id_and_rollback_on_queue_error(self):
        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.user)
        editor = self.provision("user", "Writer")
        token = self.issue(self.user)["token"]
        version = 1

        def edit(path, add, value, expected=200):
            nonlocal version
            body = {"scope": {"kind": "space", "id": self.space}, "version": version,
                    "add": add, "value": value}
            reply = self.server.request("POST", "/v1/manage/policy/" + path, json.dumps(body).encode(),
                                        {"Content-Type": "application/json", "Authorization": "Bearer " + token,
                                         "X-Request-ID": "untrusted"})
            self.assertEqual(reply.status, expected)
            request_id = reply.headers["X-Request-ID"]
            self.assertNotEqual(request_id, "untrusted")
            with sqlite3.connect(self.db) as db:
                rows = db.execute("""SELECT actor_id,action,target_kind,target_id,member_id,permission
                                     FROM audit_events JOIN outbox USING(space_id,event_id)
                                     WHERE space_id=? AND scope_kind='space' AND scope_id=? AND request_id=?""",
                                  (self.space, self.space, request_id)).fetchall()
                if expected != 200:
                    self.assertFalse(rows)
                    self.assertEqual(db.execute("SELECT policy_version FROM spaces WHERE id=?",
                                                (self.space,)).fetchone(), (version,))
                    return
            version += 1
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0][0], self.user)
            self.assertEqual(rows[0][3], reply.json()["id"])
            return rows[0][1:]

        with sqlite3.connect(self.db) as db:
            db.execute("""CREATE TRIGGER reject_job BEFORE INSERT ON outbox
                          BEGIN SELECT RAISE(ABORT,'fixture'); END""")
        edit("groups", True, "Private name", 500)
        with sqlite3.connect(self.db) as db:
            db.execute("DROP TRIGGER reject_job")
        created = edit("groups", True, "Private name")
        group = created[2]
        self.assertEqual(created, ("group.create", "group", group, None, None))
        member = {"group_id": group, "principal_id": editor}
        grant = {"subject": "group", "id": group, "action": "review"}
        self.assertEqual(edit("members", True, member), ("membership.add", "group", group, editor, None))
        self.assertEqual(edit("grants", True, grant), ("grant.add", "group", group, None, "review"))
        edit("grants", True, grant, 409)
        self.assertEqual(edit("grants", False, grant), ("grant.remove", "group", group, None, "review"))
        self.assertEqual(edit("members", False, member), ("membership.remove", "group", group, editor, None))
        self.assertEqual(edit("groups", False, group), ("group.delete", "group", group, None, None))
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("""SELECT actor_id,target_id FROM audit_events
                                         WHERE action='grant.add' AND permission='admin'""").fetchall(),
                             [("local", self.user)])
            self.assertNotIn("Private name", repr(db.execute("SELECT * FROM audit_events").fetchall()))

    def test_competing_cli_workers_can_only_lease_the_event_once(self):
        def claim(worker):
            return json.loads(self.cli("jobs", "claim", "--space", self.space, "--action",
                                       "principal.provision", "--worker", worker))

        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = list(pool.map(claim, ["one", "two"]))
        self.assertEqual(jobs.count(None), 1)
        job = next(item for item in jobs if item)
        self.assertEqual(job["target_id"], self.user)
        receipt = job["receipt"]
        finish = ("jobs", "finish", "--space", self.space, "--event", receipt["event_id"],
                  "--worker", receipt["worker"], "--attempt", "1", "--outcome")
        self.cli(*finish, "invalid", status=2)
        self.cli(*finish, "failure")
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("""SELECT state,attempts,worker_id,failure FROM outbox
                                          WHERE space_id=? AND event_id=?""",
                                        (self.space, receipt["event_id"])).fetchone(),
                             ("ready", 1, None, "handler_failed"))

    def test_cli_inspects_only_terminal_failures_in_one_space(self):
        other = self.create_space()
        claim = ("jobs", "claim", "--space", self.space, "--action", "space.create", "--worker", "w")
        job = json.loads(self.cli(*claim))
        key = job["receipt"]["event_id"]
        self.assertEqual(job["receipt"], {"space_id": self.space, "worker": "w", "event_id": key, "attempt": 1})
        self.assertEqual(self.cli(*claim), "null")
        finish = ("jobs", "finish", "--space", self.space, "--event", key, "--attempt", "1",
                  "--outcome", "success", "--worker")
        self.cli(*finish, "other", status=1)
        self.cli(*finish, "w")
        self.cli(*finish, "w", status=1)
        self.assertEqual(self.cli(*claim), "null")
        with sqlite3.connect(self.db) as db:
            db.execute("""UPDATE outbox SET state='failed',attempts=3,due_ms=123,failure='handler_failed'
                          WHERE space_id=? AND state='ready'""", (self.space,))
            failed, = db.execute("SELECT event_id FROM outbox WHERE state='failed'").fetchone()
        self.assertEqual(json.loads(self.cli("jobs", "failed", "--space", self.space)),
                         [{"event_id": failed, "action": "principal.provision", "attempts": 3,
                           "failed_ms": 123, "reason": "handler_failed"}])
        self.assertEqual(self.cli("jobs", "failed", "--space", self.space, "--offset", "1"), "[]")
        self.assertEqual(self.cli("jobs", "failed", "--space", other), "[]")


if __name__ == "__main__":
    unittest.main()
