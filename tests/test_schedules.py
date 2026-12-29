"""Real HTTP and CLI workers sharing isolated SQLite stores."""

from concurrent.futures import ThreadPoolExecutor
import sqlite3
import time
import unittest

from test_entries_api import EntryApiCase
import test_reviews as reviews


def now_ms():
    return time.time_ns() // 1_000_000


def path(entry):
    return f"{reviews.ENTRIES}/{entry['id']}/schedules"


class Schedules(EntryApiCase):
    call = reviews.Reviews.call
    create = reviews.Reviews.create
    save = reviews.Reviews.save
    head = reviews.Reviews.head

    def schedule(self, entry, who="owner", status=201, **args):
        return self.call("POST", path(entry), {"expected_version": entry["version"], **args}, who, status)

    def history(self, entry, who="owner"):
        return self.call("GET", path(entry), who=who)

    def detail(self, entry):
        return self.call("GET", f"{reviews.ENTRIES}/{entry['id']}")

    def worker(self, limit=10, space=None):
        return int(self.cli("jobs", "run-schedules", "--space", space or self.space, "--limit", str(limit)))

    def test_scoped_permissions_strict_inputs_conflicts_and_atomic_cancel(self):
        story = self.create("private")
        other = self.create("other")
        self.grant("entry", story["id"], self.viewer, "view_draft")
        self.grant("entry", story["id"], self.editor, "publish")
        future = now_ms() + 60_000
        for who, status in ((None, 401), ("outsider", 404), ("identity_only", 403), ("editor", 404)):
            self.call("GET", path(story), who=who, status=status)
            self.schedule(story, who, status, publish_at_ms=future)
        self.schedule(story, "viewer", 403, publish_at_ms=future)
        for args in ({}, {"publish_at_ms": True}, {"expire_at_ms": None}, {"unexpected": 3},
                     {"publish_at_ms": now_ms() - 5000}, {"expire_at_ms": 9223372036855},
                     {"publish_at_ms": future, "expire_at_ms": future},
                     {"publish_at_ms": future, "expire_at_ms": future - 1}):
            self.schedule(story, status=400, **args)
        self.schedule(story, status=409, expected_version=2, publish_at_ms=future)
        self.schedule(story, status=409, expire_at_ms=future)
        self.assertEqual(self.history(story), [])
        pub, = self.schedule(story, publish_at_ms=future)
        self.schedule(story, status=409, publish_at_ms=future + 5)
        self.schedule(story, status=400, expire_at_ms=future)
        exp, = self.schedule(story, expire_at_ms=future + 1)
        self.assertEqual(exp["publication_instance_id"], pub["publication_instance_id"])
        self.schedule(story, status=409, expire_at_ms=future + 5)
        self.assertEqual(self.history(story, "viewer"), [pub, exp])
        self.assertEqual(self.call("GET", path(story) + "?limit=1&offset=1"), [exp])
        self.call("GET", path(story) + "?limit=101", status=400)
        self.assertEqual(self.req("HEAD", path(story)).status, 200)
        self.assertEqual(self.worker(), 0)
        self.assertIsNone(self.detail(story)["published_revision_id"])
        url = f"{path(story)}/{pub['id']}"
        self.call("DELETE", url, who="viewer", status=403)
        self.call("DELETE", url, who="outsider", status=404)
        self.call("DELETE", f"{path(other)}/{pub['id']}", status=404)
        with sqlite3.connect(self.db) as db:
            db.execute("""CREATE TRIGGER reject_cancel BEFORE INSERT ON audit_events WHEN NEW.action='schedule.cancelled'
                          BEGIN SELECT RAISE(ABORT,'rollback'); END""")
            self.call("DELETE", url, status=500)
            self.assertEqual(self.history(story), [pub, exp])
            db.execute("DROP TRIGGER reject_cancel")
        cancelled = self.call("DELETE", url)
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(self.call("DELETE", url), cancelled)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT state FROM outbox WHERE event_id=?", (pub["id"],)).fetchone(), ("done",))
            self.assertEqual(db.execute("SELECT count(*) FROM audit_events WHERE action='schedule.cancelled'").fetchone(), (1,))
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_worker_limit_restart_and_racing_processes(self):
        a, b = self.create("a"), self.create("b")
        first, = self.schedule(a, publish_at_ms=now_ms())
        self.schedule(b, publish_at_ms=now_ms())
        for limit in ("0", "101"):
            self.cli("jobs", "run-schedules", "--space", self.space, "--limit", limit, status=2)
        self.cli("jobs", "claim", "--space", self.space, "--action", "schedule.create", "--worker", "x", status=2)
        self.assertEqual(self.worker(space=self.other_space), 0)
        # Simulate a process that committed a lease but stopped before the transition.
        with sqlite3.connect(self.db) as db:
            db.execute("""UPDATE outbox SET state='leased',attempts=1,worker_id='gone',lease_until_ms=?
                          WHERE event_id=?""", (now_ms() + 60_000, first["id"]))
        self.assertEqual(self.worker(limit=1), 1)
        self.assertEqual(self.worker(), 0)
        self.assertIsNone(self.detail(a)["published_revision_id"])
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE outbox SET lease_until_ms=? WHERE event_id=?", (now_ms(), first["id"]))
        with ThreadPoolExecutor(max_workers=4) as pool:
            self.assertEqual(sorted(pool.map(lambda _: self.worker(), range(4))), [0, 0, 0, 1])
        self.assertEqual(self.worker(), 0)
        for item in (a, b):
            self.assertEqual(self.detail(item)["published_revision_id"], item["draft_revision_id"])
            self.assertEqual(self.history(item)[0]["status"], "executed")
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT state,attempts FROM outbox WHERE event_id=?", (first["id"],)).fetchone(),
                             ("done", 2))
            self.assertEqual(db.execute("""SELECT action,count(*) FROM audit_events JOIN outbox USING(space_id,event_id)
                                         WHERE action IN ('entry.publish','schedule.executed') GROUP BY action""").fetchall(),
                             [("entry.publish", 2), ("schedule.executed", 2)])

    def test_current_permission_review_and_exact_draft(self):
        a, b, c = self.create("revoked"), self.create("changed"), self.create("review")
        for action in ("view_draft", "publish"):
            self.grant("entry", a["id"], self.editor, action)
        self.schedule(a, "editor", publish_at_ms=now_ms())
        self.call("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": "entry", "id": a["id"]}, "add": False, "version": self.policy_version,
            "value": {"subject": "principal", "id": self.editor, "action": "publish"},
        })
        self.schedule(b, publish_at_ms=now_ms())
        self.save(b)
        self.schedule(c, publish_at_ms=now_ms())
        policy = self.call("POST", reviews.POLICIES, {
            "name": "Gate", "stages": [{"principal_ids": [self.editor]}],
        }, status=201)
        self.call("PUT", reviews.ASSIGN, {"scope": {"kind": "entry", "id": c["id"]}, "policy_id": policy["id"]})
        self.assertEqual(self.worker(), 3)
        for item, reason in ((a, "permission_revoked"), (b, "superseded_draft"), (c, "review_incomplete")):
            row, = self.history(item)
            self.assertEqual((row["status"], row["reason"]), ("skipped", reason))
            self.assertIsNone(self.detail(item)["published_revision_id"])

    def test_expiry_tracks_the_instance_even_when_revision_is_reused(self):
        stories = []
        for slug in ("withdrawn", "republished", "newdraft"):
            live = self.head(self.create(slug), "publish")
            with sqlite3.connect(self.db) as db:
                published, = db.execute("SELECT published_ms FROM entries WHERE id=?", (live["id"],)).fetchone()
            self.schedule(live, status=400, expire_at_ms=published)
            expiry = max(now_ms(), published + 1)
            self.schedule(live, expire_at_ms=expiry)
            if slug == "newdraft":
                stories.append(self.save(live))
            else:
                off = self.head(live, "withdraw")
                stories.append(self.head(off, "publish") if slug == "republished" else off)
        self.assertEqual(self.worker(), 3)
        self.assertEqual([self.history(s)[0]["reason"] for s in stories],
                         ["already_withdrawn", "republished_instance", None])
        self.assertEqual(self.detail(stories[1])["published_revision_id"], stories[1]["draft_revision_id"])
        self.assertEqual(self.detail(stories[2])["draft_revision_id"], stories[2]["draft_revision_id"])
        self.assertIsNone(self.detail(stories[2])["published_revision_id"])

    def test_missed_window_never_publishes_and_cancelled_job_stays_done(self):
        story = self.create("late")
        now = now_ms()
        self.schedule(story, publish_at_ms=now - 1, expire_at_ms=now)
        other = self.create("cancel")
        pub, = self.schedule(other, publish_at_ms=now_ms())
        self.call("DELETE", f"{path(other)}/{pub['id']}")
        self.assertEqual(self.worker(), 2)
        self.assertEqual([s["reason"] for s in self.history(story)], ["window_elapsed", "already_withdrawn"])
        with sqlite3.connect(self.db) as db:
            self.assertFalse(db.execute("SELECT 1 FROM audit_events WHERE action='entry.publish'").fetchall())


if __name__ == "__main__":
    unittest.main()
