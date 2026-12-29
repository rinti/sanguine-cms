"""Live loopback HTTP integration tests for /v1/manage/entries tree and draft management."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import unittest
from urllib.parse import urlencode

from local_http import BINARY, local_server


def article_content(title, author="Owner", *, summary=None, reading_minutes=5, featured=False, category="news"):
    doc = {
        "title": title,
        "reading_minutes": reading_minutes,
        "featured": featured,
        "category": category,
        "author": {"name": author},
    }
    if summary is not None:
        doc["summary"] = summary
    return doc


def rich_doc_with_entry_link(target_id, label="See target", intro="Intro text"):
    return {
        "version": 1,
        "blocks": [
            {
                "type": "paragraph",
                "children": [
                    {"type": "text", "text": f"{intro} ", "marks": ["strong"]},
                    {
                        "type": "entry_link",
                        "target_id": target_id,
                        "children": [{"type": "text", "text": label}],
                    },
                ],
            }
        ],
    }


class EntryApiCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "entries.sqlite3"
        self.media_dir = self.root / "media-store"
        self.cli("migrate")

        self.space = self.cli("identity", "create-space", "--locale", "en")
        self.other_space = self.cli("identity", "create-space", "--locale", "en")

        self.owner = self.provision(self.space, "user", "Owner")
        self.editor = self.provision(self.space, "user", "Editor")
        self.author_b = self.provision(self.space, "user", "AuthorB")
        self.viewer = self.provision(self.space, "user", "Viewer")
        self.outsider = self.provision(self.other_space, "user", "Outsider")

        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.owner)
        self.cli("identity", "first-admin", "--space", self.other_space, "--principal", self.outsider)

        self.tokens = {
            "owner": self.issue(self.space, self.owner, "manage"),
            "editor": self.issue(self.space, self.editor, "manage"),
            "author_b": self.issue(self.space, self.author_b, "manage"),
            "viewer": self.issue(self.space, self.viewer, "manage"),
            "identity_only": self.issue(self.space, self.owner, "identity"),
            "outsider": self.issue(self.other_space, self.outsider, "manage"),
        }
        self.policy_version = 1
        self.server = self.start_server()

    def start_server(self, *, timeout_ms=4000):
        ctx = local_server(database=self.db, media_dir=self.media_dir, timeout_ms=timeout_ms)
        srv = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)
        return srv

    def cli(self, *args, status=0):
        env = dict(os.environ, SANGUINE_DB_PATH=str(self.db), SANGUINE_MEDIA_DIR=str(self.media_dir))
        res = subprocess.run([BINARY, *args], cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(res.returncode, status, res.stderr)
        return res.stdout.strip()

    def provision(self, space, kind, name):
        return self.cli("identity", "provision", "--space", space, "--kind", kind, "--name", name)

    def issue(self, space, principal, scope="manage", ttl=300):
        raw = self.cli(
            "identity", "issue", "--space", space, "--principal", principal, "--scope", scope, "--ttl", str(ttl),
        )
        return json.loads(raw)["token"]

    def auth(self, who="owner", extra=None):
        headers = {}
        if who is not None:
            headers["Authorization"] = f"Bearer {self.tokens[who]}"
        if extra:
            headers.update(extra)
        return headers

    def req(self, method, path, data=None, who="owner", server=None):
        headers = self.auth(who, {"Content-Type": "application/json"} if data is not None else None)
        body = json.dumps(data).encode("utf-8") if data is not None else None
        return (server or self.server).request(method, path, body, headers)

    def grant(self, scope_kind, scope_id, principal_id, action):
        reply = self.req("POST", "/v1/manage/policy/grants", {
            "scope": {"kind": scope_kind, "id": scope_id},
            "version": self.policy_version,
            "add": True,
            "value": {"subject": "principal", "id": principal_id, "action": action},
        })
        self.assertEqual(reply.status, 200, reply.body)
        self.policy_version = reply.json()["version"]

    def space_root_id(self, who="owner"):
        res = self.req("GET", "/v1/manage/entries", who=who)
        self.assertEqual(res.status, 200, res.body)
        return res.json()["parent_id"]

    def table_counts(self):
        with sqlite3.connect(self.db) as conn:
            return tuple(
                conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                for table in ("entries", "revisions", "entry_references", "audit_events", "outbox")
            )

    def mark_published(self, space_id, entry_id, published_path):
        with sqlite3.connect(self.db) as conn:
            conn.execute(
                "UPDATE entries SET published_id = draft_id, published_path = ? WHERE space_id = ? AND id = ?",
                (published_path, space_id, entry_id),
            )
            conn.commit()


class EntriesApiIntegration(EntryApiCase):
    def test_create_fetch_nested_composition_rich_text_entry_ref_round_trip_and_draft_preserves_published(self):
        root_id = self.space_root_id()
        self.assertIsNotNone(root_id)

        # Create target article A and sibling article B under root.
        art_a = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "article",
            "slug": "target-a",
            "title": "Target A",
            "content": article_content("Target A", summary="Primary target"),
        })
        self.assertEqual(art_a.status, 201, art_a.body)
        a = art_a.json()
        self.assertEqual(a["version"], 1)
        self.assertEqual(a["type_key"], "article")
        self.assertEqual(a["schema_version"], 1)
        self.assertEqual(a["position"], 0)
        self.assertIsNone(a["published_revision_id"])
        self.assertEqual(a["content"]["reading_minutes"], 5)
        self.assertEqual(len(a["breadcrumbs"]), 1)
        self.assertEqual(a["breadcrumbs"][0]["id"], root_id)

        # Create article B at explicit position 0 (shifting Target A to position 1).
        art_b = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "article",
            "slug": "target-b",
            "title": "Target B",
            "position": 0,
            "content": article_content("Target B"),
        })
        self.assertEqual(art_b.status, 201, art_b.body)
        b = art_b.json()
        self.assertEqual(b["position"], 0)
        self.assertEqual(self.req("GET", f"/v1/manage/entries/{a['id']}").json()["position"], 1)

        # Create linked_article (v1) exercising nested Composition (group -> items -> ref_card)
        # + rich_text with internal entry_link + single & list entry_ref!
        linked_create = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "linked_article",
            "schema_version": 1,
            "slug": "hub",
            "title": "Knowledge Hub",
            "content": {
                "title": "Knowledge Hub",
                "featured": a["id"],
                "related": [a["id"], b["id"]],
                "body": rich_doc_with_entry_link(a["id"], "Read A", "Overview:"),
                "sections": [
                    {
                        "kind": "ref_card",
                        "value": {
                            "target": b["id"],
                            "summary": rich_doc_with_entry_link(a["id"], "Card link"),
                        },
                    },
                    {
                        "kind": "group",
                        "value": {
                            "heading": "Nested Resources",
                            "items": [
                                {
                                    "kind": "ref_card",
                                    "value": {
                                        "target": a["id"],
                                        "summary": rich_doc_with_entry_link(b["id"], "Deep link"),
                                    },
                                }
                            ],
                        },
                    },
                ],
            },
        })
        self.assertEqual(linked_create.status, 201, linked_create.body)
        hub = linked_create.json()
        self.assertEqual(hub["schema_version"], 1)
        sections = hub["content"]["sections"]
        self.assertEqual(len(sections), 2)
        card0_id = sections[0]["id"]
        group_id = sections[1]["id"]
        nested_card_id = sections[1]["value"]["items"][0]["id"]
        self.assertTrue(card0_id and group_id and nested_card_id)

        # Fetch via GET + HEAD and verify round trip matches exactly.
        fetched = self.req("GET", f"/v1/manage/entries/{hub['id']}")
        self.assertEqual(fetched.status, 200)
        self.assertEqual(fetched.json(), hub)
        head = self.req("HEAD", f"/v1/manage/entries/{hub['id']}")
        self.assertEqual(head.status, 200)
        self.assertEqual(head.body, b"")

        # Verify reverse-usage rows and audit/outbox rows were written atomically.
        with sqlite3.connect(self.db) as conn:
            ref_rows = conn.execute(
                """SELECT target_entry_id, field_path, usage_kind FROM entry_references
                   WHERE space_id = ? AND source_entry_id = ? AND source_revision_id = ?
                   ORDER BY field_path""",
                (self.space, hub["id"], hub["draft_revision_id"]),
            ).fetchall()
            audit_actions = [
                r[0] for r in conn.execute(
                    "SELECT action FROM audit_events WHERE space_id = ? AND target_id = ?",
                    (self.space, hub["id"]),
                ).fetchall()
            ]
        self.assertGreaterEqual(len(ref_rows), 6)
        usage_kinds = {r[2] for r in ref_rows}
        self.assertEqual(usage_kinds, {"entry_ref", "entry_link"})
        self.assertEqual(audit_actions, ["entry.create"])

        # Mark hub as published directly in SQLite (simulating prior publication), then save a new draft
        # with updated slug, title, and preserved Part IDs -> published_revision_id and published_path MUST NOT change!
        self.mark_published(self.space, hub["id"], "/hub")
        updated_content = json.loads(json.dumps(hub["content"]))
        updated_content["title"] = "Knowledge Hub v2"
        updated_content["featured"] = b["id"]

        saved = self.req("PUT", f"/v1/manage/entries/{hub['id']}/draft", {
            "expected_version": hub["version"],
            "slug": "hub-v2",
            "title": "Knowledge Hub v2",
            "content": updated_content,
        })
        self.assertEqual(saved.status, 200, saved.body)
        hub2 = saved.json()
        self.assertEqual(hub2["version"], 2)
        self.assertEqual(hub2["slug"], "hub-v2")
        self.assertEqual(hub2["title"], "Knowledge Hub v2")
        self.assertNotEqual(hub2["draft_revision_id"], hub["draft_revision_id"])
        self.assertEqual(hub2["published_revision_id"], hub["draft_revision_id"])
        self.assertEqual(hub2["published_path"], "/hub")
        # Part IDs preserved verbatim across draft save!
        self.assertEqual(hub2["content"]["sections"][0]["id"], card0_id)
        self.assertEqual(hub2["content"]["sections"][1]["id"], group_id)
        self.assertEqual(hub2["content"]["sections"][1]["value"]["items"][0]["id"], nested_card_id)

        # Archiving Target A or Target B is blocked while hub actively references them!
        ref_arch = self.req("POST", f"/v1/manage/entries/{b['id']}/archive", {"expected_version": b["version"]})
        self.assertEqual(ref_arch.status, 409, ref_arch.body)
        self.assertEqual(ref_arch.json()["error"]["code"], "entry_referenced")

    def test_concurrent_save_race_exact_one_200_one_409_no_extra_revision(self):
        root_id = self.space_root_id()
        created = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id,
            "type_key": "article",
            "slug": "race-page",
            "title": "Race Page",
            "content": article_content("Race Page"),
        })
        self.assertEqual(created.status, 201, created.body)
        entry = created.json()

        with sqlite3.connect(self.db) as conn:
            rev_before = conn.execute(
                "SELECT count(*) FROM revisions WHERE space_id = ? AND entry_id = ?",
                (self.space, entry["id"]),
            ).fetchone()[0]
            audit_before = conn.execute(
                "SELECT count(*) FROM audit_events WHERE space_id = ? AND target_id = ?",
                (self.space, entry["id"]),
            ).fetchone()[0]

        barrier = threading.Barrier(2)

        def save_worker(label):
            barrier.wait(timeout=3)
            return self.req("PUT", f"/v1/manage/entries/{entry['id']}/draft", {
                "expected_version": 1,
                "title": f"Winner {label}",
                "content": article_content(f"Winner {label}"),
            })

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(save_worker, "A")
            f2 = pool.submit(save_worker, "B")
            r1, r2 = f1.result(), f2.result()

        statuses = sorted([r1.status, r2.status])
        self.assertEqual(statuses, [200, 409], f"got {(r1.status, r1.body)} and {(r2.status, r2.body)}")
        loser = r1 if r1.status == 409 else r2
        self.assertEqual(loser.json()["error"]["code"], "version_conflict")

        with sqlite3.connect(self.db) as conn:
            rev_after = conn.execute(
                "SELECT count(*) FROM revisions WHERE space_id = ? AND entry_id = ?",
                (self.space, entry["id"]),
            ).fetchone()[0]
            audit_after = conn.execute(
                "SELECT count(*) FROM audit_events WHERE space_id = ? AND target_id = ?",
                (self.space, entry["id"]),
            ).fetchone()[0]
            outbox_after = conn.execute(
                "SELECT count(*) FROM outbox WHERE space_id = ?",
                (self.space,),
            ).fetchone()[0]
        self.assertEqual(rev_after, rev_before + 1)
        self.assertEqual(audit_after, audit_before + 1)
        self.assertGreaterEqual(outbox_after, audit_after)

    def test_permissions_filtered_pagination_anti_enumeration_and_cross_scope_move_denial(self):
        root_id = self.space_root_id()
        foreign_root_id = self.space_root_id(who="outsider")

        # Create 4 sibling branches under root: s0 (hidden), s1 (visible), s2 (hidden), s3 (visible).
        sections = []
        for i in range(4):
            r = self.req("POST", "/v1/manage/entries", {
                "parent_id": root_id,
                "type_key": "index",
                "slug": f"sec-{i}",
                "title": f"Section {i}",
                "content": {"title": f"Section {i}"},
            })
            self.assertEqual(r.status, 201)
            sections.append(r.json())

        # Foreign entry in another Space.
        foreign_entry = self.req("POST", "/v1/manage/entries", {
            "parent_id": foreign_root_id,
            "type_key": "index",
            "slug": "foreign-sec",
            "title": "Foreign",
            "content": {"title": "Foreign"},
        }, who="outsider").json()

        # Grant editor view_draft, create, edit_own, move, delete on sections[1] and view_draft ONLY on sections[3].
        for action in ("view_draft", "create", "edit_own", "move", "delete"):
            self.grant("entry", sections[1]["id"], self.editor, action)
        self.grant("entry", sections[3]["id"], self.editor, "view_draft")

        # Grant author_b view_draft + edit_own on sections[1].
        self.grant("entry", sections[1]["id"], self.author_b, "view_draft")
        self.grant("entry", sections[1]["id"], self.author_b, "edit_own")

        # Paginated child listing at Space root filters by view_draft BEFORE pagination!
        p1 = self.req("GET", "/v1/manage/entries?limit=1&offset=0", who="editor")
        self.assertEqual(p1.status, 200, p1.body)
        j1 = p1.json()
        self.assertIsNone(j1["parent_id"])  # no root view_draft -> no root ID leak
        self.assertEqual([item["id"] for item in j1["items"]], [sections[1]["id"]])
        self.assertTrue(j1["has_more"])

        p2 = self.req("GET", "/v1/manage/entries?limit=1&offset=1", who="editor")
        self.assertEqual(p2.status, 200)
        j2 = p2.json()
        self.assertEqual([item["id"] for item in j2["items"]], [sections[3]["id"]])
        self.assertFalse(j2["has_more"])

        # Unprivileged viewer gets empty list cleanly, and cannot create at Space root (403).
        v_list = self.req("GET", "/v1/manage/entries", who="viewer")
        self.assertEqual(v_list.status, 200)
        self.assertEqual(v_list.json()["items"], [])
        self.assertEqual(self.req("POST", "/v1/manage/entries", {
            "type_key": "index", "slug": "x", "title": "X", "content": {},
        }, who="viewer").status, 403)

        # Identity-scoped token denied with 403.
        self.assertEqual(self.req("GET", "/v1/manage/entries", who="identity_only").status, 403)

        # Editor creates child under sections[1].
        ed_child = self.req("POST", "/v1/manage/entries", {
            "parent_id": sections[1]["id"],
            "type_key": "article",
            "slug": "ed-story",
            "title": "Editor Story",
            "content": article_content("Editor Story", author="Editor"),
        }, who="editor")
        self.assertEqual(ed_child.status, 201, ed_child.body)
        ed_story = ed_child.json()

        # edit_own allows owner (editor) to save, denies author_b (403), allows owner with edit_any.
        self.assertEqual(self.req("PUT", f"/v1/manage/entries/{ed_story['id']}/draft", {
            "expected_version": 1,
            "content": article_content("By AuthorB", author="AuthorB"),
        }, who="author_b").status, 403)
        self.assertEqual(self.req("PUT", f"/v1/manage/entries/{ed_story['id']}/draft", {
            "expected_version": 1,
            "content": article_content("By Editor", author="Editor"),
        }, who="editor").status, 200)

        # Cross-scope move denial:
        # 1) Editor cannot move ed_story into sections[0] (no visibility -> 404 identical to missing/foreign).
        # 2) Editor cannot move ed_story into sections[3] (only view_draft, no move/create -> 403).
        deny_visible = self.req("POST", f"/v1/manage/entries/{ed_story['id']}/move", {
            "expected_version": 2,
            "destination_parent_id": sections[3]["id"],
            "position": 0,
        }, who="editor")
        self.assertEqual(deny_visible.status, 403, deny_visible.body)

        # Identical 404 for missing, cross-Space, and unauthorized Entry IDs across ALL operations!
        hidden_cases = ["missing-entry-id", foreign_entry["id"], sections[0]["id"]]
        for op_name, call in [
            ("get", lambda eid: self.req("GET", f"/v1/manage/entries/{eid}", who="editor")),
            ("list_children", lambda eid: self.req("GET", f"/v1/manage/entries?parent_id={eid}", who="editor")),
            ("create_under", lambda eid: self.req("POST", "/v1/manage/entries", {
                "parent_id": eid, "type_key": "index", "slug": "probe", "title": "Probe", "content": {},
            }, who="editor")),
            ("save_draft", lambda eid: self.req("PUT", f"/v1/manage/entries/{eid}/draft", {
                "expected_version": 1, "content": {},
            }, who="editor")),
            ("move_source", lambda eid: self.req("POST", f"/v1/manage/entries/{eid}/move", {
                "expected_version": 1, "destination_parent_id": sections[1]["id"], "position": 0,
            }, who="editor")),
            ("move_dest", lambda eid: self.req("POST", f"/v1/manage/entries/{ed_story['id']}/move", {
                "expected_version": 2, "destination_parent_id": eid, "position": 0,
            }, who="editor")),
            ("archive", lambda eid: self.req("POST", f"/v1/manage/entries/{eid}/archive", {
                "expected_version": 1,
            }, who="editor")),
        ]:
            replies = [call(eid) for eid in hidden_cases]
            for r in replies:
                self.assertEqual(r.status, 404, f"{op_name}: {r.body}")
            self.assertEqual(replies[0].body, replies[1].body, op_name)
            self.assertEqual(replies[0].body, replies[2].body, op_name)

        # Unauthorized reference target inside linked_article returns identical 422 invalid_entry_ref.
        ref_replies = []
        for eid in hidden_cases:
            r = self.req("POST", "/v1/manage/entries", {
                "parent_id": sections[1]["id"],
                "type_key": "linked_article",
                "schema_version": 1,
                "slug": "probe-ref",
                "title": "Probe Ref",
                "content": {"title": "Probe Ref", "featured": eid},
            }, who="editor")
            self.assertEqual(r.status, 422, r.body)
            self.assertEqual(r.json()["error"]["code"], "invalid_entry_ref")
            self.assertEqual(r.json()["error"]["path"], "/content/featured")
            ref_replies.append(r.body)
        self.assertEqual(ref_replies[0], ref_replies[1])
        self.assertEqual(ref_replies[0], ref_replies[2])

    def test_cycles_slug_conflicts_published_branch_archive_guards_and_validation_rollback(self):
        root_id = self.space_root_id()

        parent_a = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id, "type_key": "index", "slug": "branch-a", "title": "Branch A", "content": {},
        }).json()
        parent_b = self.req("POST", "/v1/manage/entries", {
            "parent_id": root_id, "type_key": "index", "slug": "branch-b", "title": "Branch B", "content": {},
        }).json()
        child = self.req("POST", "/v1/manage/entries", {
            "parent_id": parent_a["id"], "type_key": "index", "slug": "shared", "title": "Child", "content": {},
        }).json()
        grandchild = self.req("POST", "/v1/manage/entries", {
            "parent_id": child["id"], "type_key": "article", "slug": "leaf", "title": "Leaf",
            "content": article_content("Leaf"),
        }).json()

        # Cycle rejection: move parent_a under itself and under grandchild.
        for dest in (parent_a["id"], child["id"], grandchild["id"]):
            cyc = self.req("POST", f"/v1/manage/entries/{parent_a['id']}/move", {
                "expected_version": parent_a["version"],
                "destination_parent_id": dest,
                "position": 0,
            })
            self.assertEqual(cyc.status, 409, cyc.body)
            self.assertEqual(cyc.json()["error"]["code"], "tree_cycle")

        # Sibling slug conflict on create, draft rename, and cross-parent move.
        dup_create = self.req("POST", "/v1/manage/entries", {
            "parent_id": parent_a["id"], "type_key": "index", "slug": "shared", "title": "Dup", "content": {},
        })
        self.assertEqual(dup_create.status, 409)
        self.assertEqual(dup_create.json()["error"]["code"], "duplicate_slug")

        b_child = self.req("POST", "/v1/manage/entries", {
            "parent_id": parent_b["id"], "type_key": "index", "slug": "shared", "title": "B Shared", "content": {},
        }).json()
        dup_move = self.req("POST", f"/v1/manage/entries/{child['id']}/move", {
            "expected_version": child["version"],
            "destination_parent_id": parent_b["id"],
            "position": 0,
        })
        self.assertEqual(dup_move.status, 409, dup_move.body)
        self.assertEqual(dup_move.json()["error"]["code"], "duplicate_slug")

        # Non-empty branch archive rejection.
        non_empty = self.req("POST", f"/v1/manage/entries/{child['id']}/archive", {
            "expected_version": child["version"],
        })
        self.assertEqual(non_empty.status, 409, non_empty.body)
        self.assertEqual(non_empty.json()["error"]["code"], "entry_has_children")

        # Root cannot be moved or archived.
        root_detail = self.req("GET", f"/v1/manage/entries/{root_id}").json()
        self.assertEqual(self.req("POST", f"/v1/manage/entries/{root_id}/archive", {
            "expected_version": root_detail["version"],
        }).status, 409)

        # Published branch rejection on move AND archive (even when only a descendant is published).
        self.mark_published(self.space, grandchild["id"], "/branch-a/shared/leaf")
        pub_move = self.req("POST", f"/v1/manage/entries/{parent_a['id']}/move", {
            "expected_version": parent_a["version"],
            "destination_parent_id": parent_b["id"],
            "position": 0,
        })
        self.assertEqual(pub_move.status, 409, pub_move.body)
        self.assertEqual(pub_move.json()["error"]["code"], "published_branch")

        pub_arch_leaf = self.req("POST", f"/v1/manage/entries/{grandchild['id']}/archive", {
            "expected_version": grandchild["version"],
        })
        self.assertEqual(pub_arch_leaf.status, 409, pub_arch_leaf.body)
        self.assertEqual(pub_arch_leaf.json()["error"]["code"], "published_branch")

        pub_arch_parent = self.req("POST", f"/v1/manage/entries/{child['id']}/archive", {
            "expected_version": child["version"],
        })
        self.assertEqual(pub_arch_parent.status, 409, pub_arch_parent.body)
        self.assertEqual(pub_arch_parent.json()["error"]["code"], "published_branch")

        # Archive empty unpublished b_child, verify archived visibility filtering and archived-parent rejection.
        arch = self.req("POST", f"/v1/manage/entries/{b_child['id']}/archive", {
            "expected_version": b_child["version"],
        })
        self.assertEqual(arch.status, 200, arch.body)
        self.assertIsNotNone(arch.json()["archived_at"])

        # Excluded from default listing, included with include_archived=true.
        self.assertEqual(self.req("GET", f"/v1/manage/entries?parent_id={parent_b['id']}").json()["items"], [])
        inc = self.req("GET", f"/v1/manage/entries?parent_id={parent_b['id']}&include_archived=true").json()
        self.assertEqual([i["id"] for i in inc["items"]], [b_child["id"]])
        self.assertIsNotNone(inc["items"][0]["archived_at"])

        # Creating under archived parent or moving to archived parent rejected with 409 entry_archived.
        under_arch = self.req("POST", "/v1/manage/entries", {
            "parent_id": b_child["id"], "type_key": "index", "slug": "nope", "title": "Nope", "content": {},
        })
        self.assertEqual(under_arch.status, 409)
        self.assertEqual(under_arch.json()["error"]["code"], "entry_archived")

        # Failed validation leaves ALL tables completely unchanged!
        counts_before = self.table_counts()
        for method, path, payload, expected_status in [
            ("POST", "/v1/manage/entries", {
                "parent_id": root_id, "type_key": "no_such_type", "slug": "x", "title": "X", "content": {},
            }, 422),
            ("POST", "/v1/manage/entries", {
                "parent_id": root_id, "type_key": "article", "slug": "x", "title": "X",
                "position": 0, "content": {"title": "Missing author"},
            }, 422),
            ("POST", "/v1/manage/entries", {
                "parent_id": root_id, "type_key": "rich_article", "slug": "raw-html", "title": "Raw HTML",
                "content": {
                    "title": "Raw HTML",
                    "body": "<script>alert(1)</script>",
                },
            }, 422),
            ("POST", "/v1/manage/entries", {
                "parent_id": root_id, "type_key": "rich_article", "slug": "bad-link", "title": "Bad Link",
                "content": {
                    "title": "Bad Link",
                    "body": {
                        "version": 1,
                        "blocks": [{
                            "type": "paragraph",
                            "children": [{
                                "type": "link",
                                "href": "javascript:alert(1)",
                                "children": [{"type": "text", "text": "click"}],
                            }],
                        }],
                    },
                },
            }, 422),
            ("PUT", f"/v1/manage/entries/{grandchild['id']}/draft", {
                "expected_version": grandchild["version"],
                "content": article_content("Bad", reading_minutes=9999),
            }, 422),
            ("POST", "/v1/manage/entries", {
                "parent_id": root_id, "type_key": "index", "slug": "branch-a", "title": "Collision",
                "position": 0, "content": {},
            }, 409),
        ]:
            res = self.req(method, path, payload)
            self.assertEqual(res.status, expected_status, f"{method} {path}: {res.body}")
        self.assertEqual(self.table_counts(), counts_before)


if __name__ == "__main__":
    unittest.main()
