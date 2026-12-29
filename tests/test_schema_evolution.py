"""Exercise local CLI schema-version upgrades against disposable SQLite stores."""

import json
import os
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
import uuid

from local_http import BINARY


def collect_part_ids(obj):
    ids = []
    if isinstance(obj, list):
        for item in obj:
            if isinstance(item, dict):
                if isinstance(item.get("id"), str) and "kind" in item and "value" in item:
                    ids.append(item["id"])
                    ids.extend(collect_part_ids(item["value"]))
                else:
                    ids.extend(collect_part_ids(item))
    elif isinstance(obj, dict):
        for v in obj.values():
            if isinstance(v, (dict, list)):
                ids.extend(collect_part_ids(v))
    return ids


class SchemaEvolutionCLI(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.db = os.path.join(self.directory.name, "evolution.sqlite3")
        self.env = dict(os.environ, SANGUINE_DB_PATH=self.db)
        self.cli("migrate")
        self.space = self.cli("identity", "create-space", "--locale", "en").stdout.strip()
        with sqlite3.connect(self.db) as conn:
            self.root_id = conn.execute(
                "SELECT root_id FROM spaces WHERE id = ?", (self.space,)
            ).fetchone()[0]
            # Publish the Space root so child Entries can hold published pointers.
            conn.execute(
                "UPDATE entries SET published_id = draft_id, published_path = '/' WHERE space_id = ? AND id = ?",
                (self.space, self.root_id),
            )

    def cli(self, *args, status=0):
        proc = subprocess.run(
            [BINARY, *args],
            env=self.env,
            capture_output=True,
            text=True,
            check=False,
        )
        if status is not None:
            self.assertEqual(
                proc.returncode,
                status,
                f"args={args!r} rc={proc.returncode} stdout={proc.stdout!r} stderr={proc.stderr!r}",
            )
        return proc

    def seed_entry(
        self,
        space_id,
        parent_id,
        slug,
        type_key,
        schema_version,
        content_obj,
        *,
        publish_path=None,
        archived_at=None,
        refs=(),
    ):
        entry_id = uuid.uuid4().hex
        rev_id = uuid.uuid4().hex
        content_json = json.dumps(content_obj, separators=(",", ":"))
        with sqlite3.connect(self.db) as conn:
            conn.execute("PRAGMA foreign_keys = ON")
            pos = conn.execute(
                "SELECT count(*) FROM entries WHERE space_id = ? AND parent_id = ?",
                (space_id, parent_id),
            ).fetchone()[0]
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                """
                INSERT INTO entries (
                    space_id, id, parent_id, position, slug, locale, type_key,
                    version, draft_id, published_id, published_path, archived_at
                ) VALUES (?, ?, ?, ?, ?, 'en', ?, 1, ?, NULL, NULL, ?)
                """,
                (space_id, entry_id, parent_id, pos, slug, type_key, rev_id, archived_at),
            )
            conn.execute(
                """
                INSERT INTO revisions (
                    space_id, entry_id, id, type_key, slug, author_id, created_ms, schema_version, content
                ) VALUES (?, ?, ?, ?, ?, 'seed', 1000, ?, ?)
                """,
                (space_id, entry_id, rev_id, type_key, slug, schema_version, content_json),
            )
            if publish_path is not None:
                conn.execute(
                    "UPDATE entries SET published_id = ?, published_path = ? WHERE space_id = ? AND id = ?",
                    (rev_id, publish_path, space_id, entry_id),
                )
            for target_id, field_path, usage_kind in refs:
                conn.execute(
                    """
                    INSERT INTO entry_references (
                        space_id, source_entry_id, source_revision_id, target_entry_id, field_path, usage_kind
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (space_id, entry_id, rev_id, target_id, field_path, usage_kind),
                )
            conn.commit()
        return entry_id, rev_id

    def snapshot_tables(self):
        with sqlite3.connect(self.db) as conn:
            return {
                table: conn.execute(f"SELECT * FROM {table}").fetchall()
                for table in ("entries", "revisions", "entry_references", "audit_events", "outbox")
            }

    def test_nested_part_rename_v1_to_v2_to_v3_dry_run_apply_and_idempotency(self):
        v1_doc = {
            "title": "Launch Page",
            "body": [
                {
                    "id": "cols_1",
                    "kind": "columns",
                    "value": {
                        "left": [
                            {
                                "id": "sec_1",
                                "kind": "section",
                                "value": {
                                    "title": "Featured Photos",
                                    "items": [
                                        {
                                            "id": "gal_1",
                                            "kind": "gallery",
                                            "value": {
                                                "title": "Alps",
                                                "photos": [
                                                    {
                                                        "id": "img_1",
                                                        "kind": "image",
                                                        "value": {
                                                            "caption": "Dawn peak",
                                                            "url": "https://cdn.example.org/dawn.jpg",
                                                        },
                                                    },
                                                    {
                                                        "id": "img_2",
                                                        "kind": "image",
                                                        "value": {
                                                            "caption": "Glacier ridge",
                                                            "url": "https://cdn.example.org/ridge.jpg",
                                                        },
                                                    },
                                                ],
                                            },
                                        }
                                    ],
                                },
                            }
                        ],
                        "right": [
                            {
                                "id": "par_1",
                                "kind": "paragraph",
                                "value": {"text": "Sidebar text."},
                            }
                        ],
                    },
                }
            ],
        }
        entry_id, v1_rev_id = self.seed_entry(
            self.space, self.root_id, "launch", "layout_page", 1, v1_doc, publish_path="/launch"
        )
        # Seed an unrelated Space and an archived Entry to verify isolation and filtering
        other_space = self.cli("identity", "create-space", "--locale", "en").stdout.strip()
        with sqlite3.connect(self.db) as conn:
            other_root = conn.execute(
                "SELECT root_id FROM spaces WHERE id = ?", (other_space,)
            ).fetchone()[0]
        other_entry_id, other_rev_id = self.seed_entry(
            other_space, other_root, "other-launch", "layout_page", 1, v1_doc
        )
        arch_entry_id, arch_rev_id = self.seed_entry(
            self.space, self.root_id, "old-launch", "layout_page", 1, v1_doc, archived_at=500
        )

        before = self.snapshot_tables()

        # 1. Dry-run defaults to no writes and leaves SQLite completely unchanged
        dry = json.loads(
            self.cli("schema", "upgrade", "--space", self.space, "--type", "layout_page").stdout
        )
        self.assertEqual(dry["mode"], "dry_run")
        self.assertEqual(dry["target_version"], 3)
        self.assertEqual(dry["scanned"], 1)
        self.assertEqual(dry["upgraded"], 1)
        self.assertEqual(dry["already_current"], 0)
        self.assertEqual(dry["skipped_conflict"], 0)
        self.assertEqual(dry["failed"], 0)
        self.assertEqual(self.snapshot_tables(), before)

        # 2. Apply single step --to 2 first, then --to 3 (multi-step partial progress)
        step2 = json.loads(
            self.cli(
                "schema", "upgrade", "--space", self.space, "--type", "layout_page", "--to", "2", "--apply"
            ).stdout
        )
        self.assertEqual(step2["mode"], "apply")
        self.assertEqual(step2["target_version"], 2)
        self.assertEqual(step2["upgraded"], 1)

        with sqlite3.connect(self.db) as conn:
            row = conn.execute(
                "SELECT draft_id, published_id, published_path, version FROM entries WHERE space_id = ? AND id = ?",
                (self.space, entry_id),
            ).fetchone()
            v2_rev_id, pub_id, pub_path, ver = row
            self.assertNotEqual(v2_rev_id, v1_rev_id)
            self.assertEqual(pub_id, v1_rev_id)
            self.assertEqual(pub_path, "/launch")
            self.assertEqual(ver, 2)
            v2_ver, v2_raw = conn.execute(
                "SELECT schema_version, content FROM revisions WHERE space_id = ? AND entry_id = ? AND id = ?",
                (self.space, entry_id, v2_rev_id),
            ).fetchone()
            self.assertEqual(v2_ver, 2)
            v2_doc = json.loads(v2_raw)
            self.assertEqual(collect_part_ids(v2_doc), ["cols_1", "sec_1", "gal_1", "img_1", "img_2", "par_1"])
            img1 = v2_doc["body"][0]["value"]["left"][0]["value"]["items"][0]["value"]["photos"][0]["value"]
            self.assertEqual(img1, {"alt_text": "Dawn peak", "url": "https://cdn.example.org/dawn.jpg"})

        # 3. Apply default latest (v3)
        step3 = json.loads(
            self.cli(
                "schema", "upgrade", "--space", self.space, "--type", "layout_page", "--apply"
            ).stdout
        )
        self.assertEqual(step3["target_version"], 3)
        self.assertEqual(step3["upgraded"], 1)

        with sqlite3.connect(self.db) as conn:
            v3_rev_id, pub_id, pub_path, ver = conn.execute(
                "SELECT draft_id, published_id, published_path, version FROM entries WHERE space_id = ? AND id = ?",
                (self.space, entry_id),
            ).fetchone()
            self.assertNotEqual(v3_rev_id, v2_rev_id)
            self.assertEqual(pub_id, v1_rev_id)
            self.assertEqual(pub_path, "/launch")
            self.assertEqual(ver, 3)

            # Verify v3 content and preserved Part IDs
            v3_ver, v3_raw = conn.execute(
                "SELECT schema_version, content FROM revisions WHERE space_id = ? AND entry_id = ? AND id = ?",
                (self.space, entry_id, v3_rev_id),
            ).fetchone()
            self.assertEqual(v3_ver, 3)
            v3_doc = json.loads(v3_raw)
            self.assertEqual(collect_part_ids(v3_doc), ["cols_1", "sec_1", "gal_1", "img_1", "img_2", "par_1"])
            sec = v3_doc["body"][0]["value"]["left"][0]["value"]
            self.assertEqual(sec["heading"], "Featured Photos")
            self.assertNotIn("title", sec)
            img1_v3 = sec["items"][0]["value"]["photos"][0]["value"]
            self.assertEqual(img1_v3, {"alt_text": "Dawn peak", "source_url": "https://cdn.example.org/dawn.jpg"})

            # Verify historical v1 revision is untouched and still readable under v1
            v1_ver, v1_raw = conn.execute(
                "SELECT schema_version, content FROM revisions WHERE space_id = ? AND entry_id = ? AND id = ?",
                (self.space, entry_id, v1_rev_id),
            ).fetchone()
            self.assertEqual(v1_ver, 1)
            self.assertEqual(json.loads(v1_raw), v1_doc)

            # Verify other Space and archived Entry were untouched
            self.assertEqual(
                conn.execute("SELECT draft_id FROM entries WHERE space_id = ? AND id = ?", (other_space, other_entry_id)).fetchone()[0],
                other_rev_id,
            )
            self.assertEqual(
                conn.execute("SELECT draft_id FROM entries WHERE space_id = ? AND id = ?", (self.space, arch_entry_id)).fetchone()[0],
                arch_rev_id,
            )

        # 4. Outbox event is recorded and claimable via local jobs CLI
        job = json.loads(
            self.cli("jobs", "claim", "--space", self.space, "--action", "entry.schema_upgrade", "--worker", "w1").stdout
        )
        self.assertIsNotNone(job)
        self.assertEqual(job["target_id"], entry_id)

        # 5. Re-running apply creates zero duplicate revisions
        rev_count = self.snapshot_tables()["revisions"]
        rerun = json.loads(
            self.cli("schema", "upgrade", "--space", self.space, "--type", "layout_page", "--apply").stdout
        )
        self.assertEqual(rerun["scanned"], 1)
        self.assertEqual(rerun["upgraded"], 0)
        self.assertEqual(rerun["already_current"], 1)
        self.assertEqual(rerun["skipped_conflict"], 0)
        self.assertEqual(rerun["failed"], 0)
        self.assertEqual(len(self.snapshot_tables()["revisions"]), len(rev_count))

    def test_invalid_output_leaves_entry_untouched_without_printing_private_content(self):
        secret_body = "CONFIDENTIAL_CLI_CONTENT_847291"
        bad_doc = {
            "title": secret_body,
            "body": [
                {
                    "id": "gal_bad",
                    "kind": "gallery",
                    "value": {
                        "photos": [
                            {
                                "id": "img_bad",
                                "kind": "image",
                                "value": {
                                    "caption": secret_body,
                                    "url": "javascript:alert(1)",
                                },
                            }
                        ]
                    },
                }
            ],
        }
        good_doc = {
            "title": "Healthy Page",
            "body": [
                {
                    "id": "gal_ok",
                    "kind": "gallery",
                    "value": {
                        "photos": [
                            {
                                "id": "img_ok",
                                "kind": "image",
                                "value": {
                                    "caption": "Valid caption",
                                    "url": "https://cdn.example.org/ok.png",
                                },
                            }
                        ]
                    },
                }
            ],
        }
        bad_id, bad_rev = self.seed_entry(self.space, self.root_id, "bad", "layout_page", 1, bad_doc)
        good_id, good_rev = self.seed_entry(self.space, self.root_id, "good", "layout_page", 1, good_doc)

        proc = self.cli(
            "schema", "upgrade", "--space", self.space, "--type", "layout_page", "--apply", status=1
        )
        self.assertNotIn(secret_body, proc.stdout)
        self.assertNotIn(secret_body, proc.stderr)
        self.assertNotIn("javascript:alert", proc.stdout)
        summary = json.loads(proc.stdout)
        self.assertEqual(summary["scanned"], 2)
        self.assertEqual(summary["upgraded"], 1)
        self.assertEqual(summary["failed"], 1)
        self.assertEqual(len(summary["failures"]), 1)
        failure = summary["failures"][0]
        self.assertEqual(failure["entry_id"], bad_id)
        self.assertEqual(failure["code"], "invalid_format")
        self.assertEqual(failure["path"], "/body/0/value/photos/0/value/url")

        with sqlite3.connect(self.db) as conn:
            self.assertEqual(
                conn.execute("SELECT draft_id FROM entries WHERE space_id = ? AND id = ?", (self.space, bad_id)).fetchone()[0],
                bad_rev,
            )
            self.assertNotEqual(
                conn.execute("SELECT draft_id FROM entries WHERE space_id = ? AND id = ?", (self.space, good_id)).fetchone()[0],
                good_rev,
            )

    def test_linked_article_rebuilds_active_reverse_usage_rows(self):
        art_doc = {
            "title": "Target",
            "reading_minutes": 4,
            "featured": False,
            "category": "guide",
            "author": {"name": "Ada"},
        }
        target_id, _ = self.seed_entry(self.space, self.root_id, "target", "article", 1, art_doc)
        linked_doc = {
            "title": "Linked",
            "sections": [
                {
                    "id": "rc_1",
                    "kind": "ref_card",
                    "value": {
                        "target": target_id,
                    },
                }
            ],
        }
        linked_id, v1_rev = self.seed_entry(
            self.space,
            self.root_id,
            "linked",
            "linked_article",
            1,
            linked_doc,
            publish_path="/linked",
            refs=[(target_id, "/sections/0/value/target", "entry_ref")],
        )

        summary = json.loads(
            self.cli("schema", "upgrade", "--space", self.space, "--type", "linked_article", "--apply").stdout
        )
        self.assertEqual(summary["upgraded"], 1)
        self.assertEqual(summary["target_version"], 2)

        with sqlite3.connect(self.db) as conn:
            v2_rev, pub_id = conn.execute(
                "SELECT draft_id, published_id FROM entries WHERE space_id = ? AND id = ?",
                (self.space, linked_id),
            ).fetchone()
            self.assertEqual(pub_id, v1_rev)
            self.assertNotEqual(v2_rev, v1_rev)
            new_paths = conn.execute(
                "SELECT field_path, target_entry_id FROM entry_references WHERE space_id = ? AND source_revision_id = ?",
                (self.space, v2_rev),
            ).fetchall()
            self.assertEqual(new_paths, [("/sections/0/value/entry", target_id)])
            old_paths = conn.execute(
                "SELECT field_path, target_entry_id FROM entry_references WHERE space_id = ? AND source_revision_id = ?",
                (self.space, v1_rev),
            ).fetchall()
            self.assertEqual(old_paths, [("/sections/0/value/target", target_id)])

    def test_real_concurrent_edit_reports_skipped_conflict_and_retries_cleanly(self):
        v1_doc = {
            "title": "Page",
            "body": [
                {
                    "id": "g1",
                    "kind": "gallery",
                    "value": {
                        "photos": [
                            {
                                "id": "i1",
                                "kind": "image",
                                "value": {
                                    "caption": "Original",
                                    "url": "https://cdn.example.org/orig.png",
                                },
                            }
                        ]
                    },
                }
            ],
        }
        id_a, _ = self.seed_entry(self.space, self.root_id, "page-a", "layout_page", 1, v1_doc)
        id_b, _ = self.seed_entry(self.space, self.root_id, "page-b", "layout_page", 1, v1_doc)
        # Ensure we target the lexicographically first entry so the CLI hits it first while writer lock is held
        first_id, second_id = sorted([id_a, id_b])
        concurrent_doc = {
            "title": "Concurrent Page",
            "body": [
                {
                    "id": "g1",
                    "kind": "gallery",
                    "value": {
                        "photos": [
                            {
                                "id": "i1",
                                "kind": "image",
                                "value": {
                                    "caption": "Edited Concurrently",
                                    "url": "https://cdn.example.org/concurrent.png",
                                },
                            }
                        ]
                    },
                }
            ],
        }

        # Open a second WAL writer, take BEGIN IMMEDIATE, stage an edit on first_id,
        # launch `./sanguine schema upgrade --apply` (which reads the pre-commit snapshot in WAL mode
        # and then waits on BEGIN IMMEDIATE inside its 250ms busy_timeout), then commit!
        writer = sqlite3.connect(self.db, isolation_level=None)
        self.addCleanup(writer.close)
        writer.execute("PRAGMA foreign_keys = ON")
        writer.execute("BEGIN IMMEDIATE")
        new_rev_id = uuid.uuid4().hex
        first_slug = writer.execute(
            "SELECT slug FROM entries WHERE space_id = ? AND id = ?", (self.space, first_id)
        ).fetchone()[0]
        writer.execute(
            """
            INSERT INTO revisions (
                space_id, entry_id, id, type_key, slug, author_id, created_ms, schema_version, content
            ) VALUES (?, ?, ?, 'layout_page', ?, 'concurrent', 2000, 1, ?)
            """,
            (self.space, first_id, new_rev_id, first_slug, json.dumps(concurrent_doc, separators=(",", ":"))),
        )
        writer.execute(
            "UPDATE entries SET draft_id = ?, version = version + 1 WHERE space_id = ? AND id = ?",
            (new_rev_id, self.space, first_id),
        )

        result_holder = {}

        def run_cli():
            result_holder["proc"] = self.cli(
                "schema", "upgrade", "--space", self.space, "--type", "layout_page", "--apply", status=None
            )

        t = threading.Thread(target=run_cli)
        t.start()
        time.sleep(0.08)
        writer.execute("COMMIT")
        t.join(timeout=10)

        proc = result_holder["proc"]
        self.assertEqual(proc.returncode, 3, f"stdout={proc.stdout!r} stderr={proc.stderr!r}")
        summary = json.loads(proc.stdout)
        self.assertEqual(summary["scanned"], 2)
        self.assertEqual(summary["upgraded"], 1)
        self.assertEqual(summary["skipped_conflict"], 1)
        self.assertEqual(summary["failed"], 0)
        self.assertEqual(summary["skipped_conflicts"], [first_id])

        # Verify concurrent edit on first_id was preserved, and second_id upgraded to v3
        with sqlite3.connect(self.db) as conn:
            d1, v1 = conn.execute(
                "SELECT draft_id, version FROM entries WHERE space_id = ? AND id = ?", (self.space, first_id)
            ).fetchone()
            self.assertEqual(d1, new_rev_id)
            self.assertEqual(v1, 2)
            second_revs_before = conn.execute(
                "SELECT count(*) FROM revisions WHERE space_id = ? AND entry_id = ?", (self.space, second_id)
            ).fetchone()[0]
            self.assertEqual(second_revs_before, 2)

        # Retry after partial progress upgrades first_id from its concurrent edit and skips second_id
        retry = json.loads(
            self.cli("schema", "upgrade", "--space", self.space, "--type", "layout_page", "--apply", status=0).stdout
        )
        self.assertEqual(retry["scanned"], 2)
        self.assertEqual(retry["upgraded"], 1)
        self.assertEqual(retry["already_current"], 1)
        self.assertEqual(retry["skipped_conflict"], 0)
        self.assertEqual(retry["failed"], 0)

        with sqlite3.connect(self.db) as conn:
            d1_after = conn.execute(
                "SELECT draft_id FROM entries WHERE space_id = ? AND id = ?", (self.space, first_id)
            ).fetchone()[0]
            ver, raw = conn.execute(
                "SELECT schema_version, content FROM revisions WHERE space_id = ? AND entry_id = ? AND id = ?",
                (self.space, first_id, d1_after),
            ).fetchone()
            self.assertEqual(ver, 3)
            self.assertIn("Edited Concurrently", raw)
            second_revs_after = conn.execute(
                "SELECT count(*) FROM revisions WHERE space_id = ? AND entry_id = ?", (self.space, second_id)
            ).fetchone()[0]
            self.assertEqual(second_revs_after, second_revs_before)

    def test_usage_and_plan_errors_return_exit_2(self):
        self.cli("schema", "upgrade", "--space", "missing-space", "--type", "layout_page", status=2)
        self.cli("schema", "upgrade", "--space", self.space, "--type", "unknown_type", status=2)
        self.cli("schema", "upgrade", "--space", self.space, "--type", "layout_page", "--to", "99", status=2)
        self.cli("schema", "upgrade", "--space", self.space, "--type", "layout_page", "--to", "0", status=2)


if __name__ == "__main__":
    unittest.main()
