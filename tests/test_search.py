"""Full-text public content search over loopback HTTP and local rebuild CLI."""

import json
import sqlite3
import time
import unittest
from urllib.parse import urlencode

from test_delivery import DeliveryCase
from test_entries_api import article_content

SEARCH = "/v1/delivery/search"
EMPTY = {"items": [], "next_cursor": None}


class DeliverySearch(DeliveryCase):
    def get_search(self, url, status=200, who="delivery"):
        reply = self.req("GET", url, who=who)
        self.assertEqual(reply.status, status, reply.body)
        self.assertEqual(reply.headers["Cache-Control"], "public, no-cache" if reply.status == 200 else "private, no-store")
        if status == 400:
            self.assertEqual(reply.json(), {"error": {"code": "bad_request", "path": ""}})
        return reply.json()

    def search(self, *, status=200, who="delivery", **params):
        qs = urlencode(params)
        url = f"{SEARCH}?{qs}" if qs else SEARCH
        return self.get_search(url, status=status, who=who)

    def assert_valid_snippets_and_highlights(self, items, expected_tokens=None):
        for item in items:
            snippet = item["snippet"]
            self.assertIsInstance(snippet, str)
            self.assertNotIn("<mark>", snippet)
            self.assertNotIn("</mark>", snippet)
            self.assertNotIn("<b>", snippet)
            self.assertNotIn("<em>", snippet)
            highlights = item["highlights"]
            self.assertIsInstance(highlights, list)
            self.assertGreaterEqual(len(highlights), 1, f"expected highlights in {item}")
            prev_end = 0
            found = []
            for span in highlights:
                self.assertEqual(set(span), {"start", "end"})
                start, end = span["start"], span["end"]
                self.assertGreaterEqual(start, prev_end)
                self.assertLess(start, end)
                self.assertLessEqual(end, len(snippet))
                found.append(snippet[start:end].lower())
                prev_end = end
            if expected_tokens:
                self.assertTrue(any(tok in found for tok in expected_tokens),
                                f"expected one of {expected_tokens} in {found} for {snippet!r}")

    def test_ranking_stability_tie_breaking_and_keyset_pagination(self):
        self.assertEqual(self.search(q="nonexistent"), EMPTY)

        # 1. Highest score: matches in title AND body.
        top = self.change(self.create(
            "top-beacon", title="Beacon Handbook",
            content=dict(article_content("Beacon Handbook"), summary="Essential beacon handbook."),
        ))
        # 2. Second score: matches in title only (title_hits=1, body_hits=0).
        title_only = self.change(self.create(
            "title-beacon", title="Beacon Index", kind="index", content={},
        ))
        # 3. Third score: frequent matches in body (body_hits=4).
        freq = self.change(self.create(
            "freq-beacon", title="Signal Log",
            content=dict(article_content("Signal Log"), summary="beacon beacon beacon beacon"),
        ))
        # 4. Tied lowest score: single match in body across 4 entries -> tie-break by entry_id ASC.
        ties = []
        for i in range(4):
            e = self.change(self.create(
                f"tie-{i}", title=f"Entry {i}",
                content=dict(article_content(f"Entry {i}"), summary="Contains one beacon mention."),
            ))
            ties.append(e["id"])

        expected_all = [top["id"], title_only["id"], freq["id"], *sorted(ties)]
        expected_articles = [top["id"], freq["id"], *sorted(ties)]

        # Full page and paginated traversals match identically.
        full = self.search(q="beacon", limit=50)
        self.assertEqual([h["id"] for h in full["items"]], expected_all)
        self.assertIsNone(full["next_cursor"])
        self.assert_valid_snippets_and_highlights(full["items"], ["beacon"])
        scores = [h["relevance"] for h in full["items"]]
        self.assertGreater(scores[0], scores[1])
        self.assertGreater(scores[1], scores[2])
        self.assertGreater(scores[2], scores[3])
        self.assertEqual(len(set(scores[3:])), 1)

        # Paginate with limit=2 across ties and verify exact continuity.
        paged_items = []
        cursors = []
        cursor = None
        for expected_size in (2, 2, 2, 1):
            params = {"q": "beacon", "limit": 2}
            if cursor is not None:
                params["cursor"] = cursor
            page = self.search(**params)
            self.assertEqual(len(page["items"]), expected_size)
            paged_items.extend(page["items"])
            cursor = page["next_cursor"]
            cursors.append(cursor)
        self.assertTrue(all(cursors[:-1]))
        self.assertIsNone(cursors[-1])
        self.assertEqual(paged_items, full["items"])

        # Changing limit across pages is permitted.
        rest = self.search(q="beacon", limit=50, cursor=cursors[0])
        self.assertEqual(rest["items"], full["items"][2:])
        self.assertIsNone(rest["next_cursor"])

        # Filter by type.
        art_only = self.search(q="beacon", type="article", limit=50)
        self.assertEqual([h["id"] for h in art_only["items"]], expected_articles)
        self.assertEqual(self.search(q="beacon", type="page"), EMPTY)

        # Cursor is bound to Space, q, and type.
        first_cursor = cursors[0]
        for bad_params in (
            {"q": "other", "cursor": first_cursor},
            {"q": "beacon", "type": "article", "cursor": first_cursor},
            {"q": "beacon", "cursor": first_cursor + "x"},
            {"q": "beacon", "cursor": ("A" if first_cursor[0] != "A" else "B") + first_cursor[1:]},
        ):
            self.search(status=400, **bad_params)

        other_svc = self.provision(self.other_space, "service", "OtherSearch")
        self.tokens["foreign_delivery"] = self.issue(self.other_space, other_svc, "delivery")
        self.search(q="beacon", cursor=first_cursor, status=400, who="foreign_delivery")

    def test_unicode_text_nested_composition_and_rich_text_projections(self):
        # Accented Latin, Greek, Cyrillic, CJK, and literal angle brackets in rich_text.
        rich_body = {
            "version": 1,
            "blocks": [
                {"type": "heading", "level": 2, "children": [{"type": "text", "text": "Café Résumé & Αθήνα"}]},
                {"type": "paragraph", "children": [
                    {"type": "text", "text": "Привет мир from 東京タワー and literal "},
                    {"type": "text", "text": "<script>alert(1)</script>", "marks": ["strong"]},
                ]},
                {"type": "bullet_list", "children": [
                    {"type": "list_item", "children": [
                        {"type": "paragraph", "children": [
                            {"type": "link", "href": "https://example.org/guide", "children": [
                                {"type": "text", "text": "Über naïve linklabel"},
                            ]},
                        ]},
                    ]},
                ]},
            ],
        }
        rich_entry = self.change(self.create(
            "polyglot", kind="rich_article", title="Polyglot Guide",
            content={"title": "Polyglot Guide", "body": rich_body},
        ))

        layout_entry = self.change(self.create(
            "nested-layout", kind="layout_page", title="Architecture",
            content={
                "title": "Architecture",
                "body": [
                    {
                        "id": "sec1", "kind": "section",
                        "value": {
                            "heading": "Deep Nested Section",
                            "items": [
                                {
                                    "id": "gal1", "kind": "gallery",
                                    "value": {
                                        "photos": [
                                            {
                                                "id": "img1", "kind": "image",
                                                "value": {
                                                    "alt_text": "Fjord panorama fjordtoken",
                                                    "source_url": "https://example.org/unindexedurltoken.png",
                                                },
                                            },
                                        ],
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
        ))

        for query in ("café", "CAFÉ", "résumé", "αθήνα", "ΑΘΉΝΑ", "привет", "ПРИВЕТ", "東京", "東京タワー", "über", "linklabel"):
            res = self.search(q=query)
            self.assertEqual([h["id"] for h in res["items"]], [rich_entry["id"]], f"failed for {query!r}")
            self.assert_valid_snippets_and_highlights(res["items"])

        # Nested Composition Part text is indexed; URL format fields are not.
        nested = self.search(q="fjordtoken")
        self.assertEqual([h["id"] for h in nested["items"]], [layout_entry["id"]])
        self.assert_valid_snippets_and_highlights(nested["items"], ["fjordtoken"])
        self.assertEqual(self.search(q="unindexedurltoken"), EMPTY)

    def test_fts_metacharacters_and_boolean_operators_treated_strictly_as_literal_text(self):
        guidebook = self.change(self.create(
            "guidebook", title="Guidebook",
            content=dict(article_content("Guidebook"), summary="Only contains guidebook."),
        ))
        alpha_only = self.change(self.create(
            "alpha", title="Alpha",
            content=dict(article_content("Alpha"), summary="Contains alpha alone."),
        ))
        beta_only = self.change(self.create(
            "beta", title="Beta",
            content=dict(article_content("Beta"), summary="Contains beta alone."),
        ))
        literal_ops = self.change(self.create(
            "literal-ops", title="Grammar Notes",
            content=dict(article_content("Grammar Notes"),
                         summary='Compare alpha OR beta, NOT alpha, alpha NEAR beta, and "quoted" word.'),
        ))

        # '*' is NOT a prefix wildcard: "guide*" must NOT match "guidebook".
        self.assertEqual(self.search(q="guide*"), EMPTY)

        # Pure punctuation/metacharacter queries never error and never match all documents.
        for punct in ("*", "***", "^", ":", "-", '"', '""', "* : ^ - \""):
            self.assertEqual(self.search(q=punct), EMPTY, f"unexpected match for {punct!r}")

        # 'OR' is literal token "or" (not boolean disjunction).
        or_hits = self.search(q="alpha OR beta")
        self.assertEqual([h["id"] for h in or_hits["items"]], [literal_ops["id"]])

        # 'NOT' is literal token "not" (not boolean negation).
        not_hits = self.search(q="NOT alpha")
        self.assertEqual([h["id"] for h in not_hits["items"]], [literal_ops["id"]])

        # 'NEAR' is literal token "near" (not proximity operator).
        near_hits = self.search(q="alpha NEAR beta")
        self.assertEqual([h["id"] for h in near_hits["items"]], [literal_ops["id"]])

        # ':' is NOT an FTS column filter (never raises no-such-column error or filters by column).
        self.assertEqual(self.search(q="title:guidebook"), EMPTY)
        self.assertEqual(self.search(q="nonexistent_col:alpha"), EMPTY)

        # '-' is NOT a negation operator: "-alpha" matches docs containing "alpha", not beta_only.
        minus_ids = {h["id"] for h in self.search(q="-alpha")["items"]}
        self.assertEqual(minus_ids, {alpha_only["id"], literal_ops["id"]})
        self.assertNotIn(beta_only["id"], minus_ids)

        # '^' is NOT a start-of-column anchor; '"' (even unclosed) never errors.
        self.assertEqual([h["id"] for h in self.search(q="^quoted")["items"]], [literal_ops["id"]])
        self.assertEqual([h["id"] for h in self.search(q='"quoted')["items"]], [literal_ops["id"]])
        self.assertEqual([h["id"] for h in self.search(q="guidebook")["items"]], [guidebook["id"]])

    def test_excludes_private_fields_drafts_discussions_and_foreign_space(self):
        art = self.change(self.create(
            "classified-article", title="Public Story",
            content=dict(
                article_content("Public Story"),
                summary="Visible summary",
                editorial_status="embargoed",
                internal_notes="secret_internal_notes_token",
                author={"name": "Public Author", "internal_email": "secret_email_token@example.invalid"},
            ),
        ))
        page = self.change(self.create(
            "classified-page", kind="page", title="Public Page",
            content={
                "title": "Public Page",
                "body": [
                    {"id": "h1", "kind": "heading", "value": {"level": 2, "text": "Visible Heading"}},
                    {"id": "c1", "kind": "callout", "value": {
                        "tone": "info", "text": "Visible Callout",
                        "review_note": "secret_review_note_token",
                        "internal_note": "secret_internal_note_token",
                    }},
                ],
            },
        ))
        # Private revision discussion must never be indexed.
        disc = self.req("POST", f"/v1/manage/entries/{art['id']}/discussions", {
            "revision_id": art["draft_revision_id"],
            "body": "secret_discussion_comment_token",
        })
        self.assertEqual(disc.status, 201, disc.body)

        # Draft-only Entry and draft-only edit on a published Entry must never be indexed.
        self.create("unpublished-draft", title="Draft Only",
                    content=dict(article_content("Draft Only"), summary="secret_draft_only_token"))
        edit = self.req("PUT", f"/v1/manage/entries/{art['id']}/draft", {
            "expected_version": art["version"],
            "title": "Updated Draft Title",
            "content": dict(article_content("Updated Draft Title"), summary="secret_unpublished_edit_token"),
        })
        self.assertEqual(edit.status, 200, edit.body)

        # Published Entry in another Space must never leak into this Space's search.
        self.change(self.create(
            "foreign-entry", title="Foreign Entry",
            content=dict(article_content("Foreign Entry"), summary="secret_foreign_space_token"),
            who="outsider",
        ), who="outsider")

        for forbidden in (
            "secret_internal_notes_token",
            "secret_email_token",
            "secret_review_note_token",
            "secret_internal_note_token",
            "secret_discussion_comment_token",
            "secret_draft_only_token",
            "secret_unpublished_edit_token",
            "secret_foreign_space_token",
            "embargoed",
        ):
            self.assertEqual(self.search(q=forbidden), EMPTY, f"leaked {forbidden}")

        # Public tokens on the same entries ARE indexed and clean.
        self.assertEqual([h["id"] for h in self.search(q="Visible Callout")["items"]], [page["id"]])
        art_hit = self.search(q="Public Story")
        self.assertEqual([h["id"] for h in art_hit["items"]], [art["id"]])
        self.assertEqual(art_hit["items"][0]["revision_id"], art["draft_revision_id"])

    def test_atomic_republication_withdrawal_restriction_archive_and_schedules(self):
        parent = self.change(self.create("section", kind="index", title="Section", content={}))
        child = self.create(
            "story", parent=parent, title="Initial Phoenix",
            content=dict(article_content("Initial Phoenix"), summary="Original phoenixcopy"),
        )
        self.assertEqual(self.search(q="phoenixcopy"), EMPTY)

        live = self.change(child)
        first = self.search(q="phoenixcopy")
        self.assertEqual([h["id"] for h in first["items"]], [child["id"]])
        self.assertEqual(first["items"][0]["revision_id"], live["published_revision_id"])

        # Draft edit leaves search pointing at published revision.
        v2 = self.req("PUT", f"/v1/manage/entries/{child['id']}/draft", {
            "expected_version": live["version"],
            "title": "Reborn Griffin",
            "content": dict(article_content("Reborn Griffin"), summary="Updated griffincopy"),
        }).json()
        self.assertEqual([h["id"] for h in self.search(q="phoenixcopy")["items"]], [child["id"]])
        self.assertEqual(self.search(q="griffincopy"), EMPTY)

        # Republication updates search immediately in the same transaction.
        live2 = self.change(v2)
        self.assertEqual(self.search(q="phoenixcopy"), EMPTY)
        repub = self.search(q="griffincopy")
        self.assertEqual([h["id"] for h in repub["items"]], [child["id"]])
        self.assertEqual(repub["items"][0]["revision_id"], live2["published_revision_id"])
        self.assertEqual(repub["items"][0]["title"], "Reborn Griffin")

        # Restriction on child or parent removes from search immediately.
        self.restrict(child["id"], True)
        self.assertEqual(self.search(q="griffincopy"), EMPTY)
        self.restrict(child["id"], False)
        self.cli("search", "rebuild", "--space", self.space)
        self.assertEqual([h["id"] for h in self.search(q="griffincopy")["items"]], [child["id"]])

        self.restrict(parent["id"], True)
        self.assertEqual(self.search(q="griffincopy"), EMPTY)
        self.restrict(parent["id"], False)
        self.cli("search", "rebuild", "--space", self.space)
        self.assertEqual([h["id"] for h in self.search(q="griffincopy")["items"]], [child["id"]])

        # Withdrawal and archive remove immediately.
        off = self.change(live2, "withdraw")
        self.assertEqual(self.search(q="griffincopy"), EMPTY)
        self.change(off, "archive")
        self.assertEqual(self.search(q="griffincopy"), EMPTY)

        # Scheduled publication and scheduled expiry maintain the search index atomically.
        timed = self.create(
            "timed", title="Timed Release",
            content=dict(article_content("Timed Release"), summary="Unique timedtoken"),
        )
        now_ms = int(time.time() * 1000)
        sched = self.req("POST", f"/v1/manage/entries/{timed['id']}/schedules", {
            "expected_version": timed["version"],
            "publish_at_ms": now_ms - 10,
            "expire_at_ms": now_ms + 60000,
        })
        self.assertEqual(sched.status, 201, sched.body)
        self.assertEqual(self.search(q="timedtoken"), EMPTY)
        self.cli("jobs", "run-schedules", "--space", self.space)
        self.assertEqual([h["id"] for h in self.search(q="timedtoken")["items"]], [timed["id"]])

        # Fast-forward expiry due time and execute expiry schedule.
        expire_id = [s["id"] for s in sched.json() if s["action"] == "expire"][0]
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE entry_schedules SET run_at_ms=? WHERE space_id=? AND id=?",
                       (now_ms - 5, self.space, expire_id))
            db.execute("UPDATE outbox SET due_ms=? WHERE space_id=? AND event_id=?",
                       (now_ms - 5, self.space, expire_id))
        self.cli("jobs", "run-schedules", "--space", self.space)
        self.assertEqual(self.search(q="timedtoken"), EMPTY)

    def test_consecutive_rebuilds_produce_identical_results_and_preserve_other_spaces(self):
        self.change(self.create(
            "foreign-keep", title="Foreign Keep",
            content=dict(article_content("Foreign Keep"), summary="sharedtoken"),
            who="outsider",
        ), who="outsider")
        a = self.change(self.create(
            "rebuild-a", title="Rebuild Alpha",
            content=dict(article_content("Rebuild Alpha"), summary="sharedtoken Café 東京"),
        ))
        b = self.change(self.create(
            "rebuild-b", title="Rebuild Beta",
            content=dict(article_content("Rebuild Beta"), summary="sharedtoken once"),
        ))
        c = self.change(self.create(
            "rebuild-c", kind="callout", title="Reusable Note",
            content={"tone": "info", "heading": "Reusable", "body": "sharedtoken reusable"},
        ))
        self.create("rebuild-draft", title="Draft",
                    content=dict(article_content("Draft"), summary="sharedtoken"))
        restricted = self.change(self.create(
            "rebuild-hidden", title="Hidden",
            content=dict(article_content("Hidden"), summary="sharedtoken"),
        ))
        self.restrict(restricted["id"], True)

        baseline = self.search(q="sharedtoken", limit=50)
        self.assertEqual(len(baseline["items"]), 3)
        self.assertEqual({h["id"] for h in baseline["items"]}, {a["id"], b["id"], c["id"]})

        # Simulate complete index loss in this Space and recover with two consecutive rebuilds.
        with sqlite3.connect(self.db) as db:
            db.execute("DELETE FROM public_search_docs WHERE space_id=?", (self.space,))
        self.assertEqual(self.search(q="sharedtoken"), EMPTY)

        def snapshot_tables():
            with sqlite3.connect(self.db) as db:
                docs = db.execute(
                    "SELECT * FROM public_search_docs ORDER BY space_id, entry_id"
                ).fetchall()
                toks = db.execute(
                    "SELECT * FROM public_search_tokens ORDER BY space_id, token, entry_id"
                ).fetchall()
                return docs, toks

        out1 = json.loads(self.cli("search", "rebuild", "--space", self.space))
        snap1 = snapshot_tables()
        res1 = self.search(q="sharedtoken", limit=50)

        out2 = json.loads(self.cli("search", "rebuild", "--space", self.space))
        snap2 = snapshot_tables()
        res2 = self.search(q="sharedtoken", limit=50)

        self.assertEqual(out1, {"space_id": self.space, "indexed": 3, "skipped": 0})
        self.assertEqual(out1, out2)
        self.assertEqual(snap1, snap2)
        self.assertEqual(res1, baseline)
        self.assertEqual(res2, baseline)

        # Foreign Space's search index rows were untouched.
        other_svc = self.provision(self.other_space, "service", "ForeignReader")
        self.tokens["foreign_delivery"] = self.issue(self.other_space, other_svc, "delivery")
        foreign_res = self.search(q="sharedtoken", who="foreign_delivery")
        self.assertEqual(len(foreign_res["items"]), 1)

        # Unknown Space exits 2.
        self.cli("search", "rebuild", "--space", "nonexistent-space", status=2)

    def test_strict_query_validation_and_credentials(self):
        self.change(self.create("live", title="Live", content=article_content("Live")))
        for bad_qs in (
            "",
            "q=",
            "q=%20%20%20",
            "q=%C2%A0",
            "q=" + "a" * 257,
            "q=a%00b",
            "q=a%0Ab",
            "q=a&q=b",
            "q=live&type=",
            "q=live&type=BadType",
            "q=live&type=article&type=index",
            "q=live&limit=0",
            "q=live&limit=51",
            "q=live&limit=-1",
            "q=live&limit=%2B1",
            "q=live&limit=1.5",
            "q=live&limit=1&limit=1",
            "q=live&cursor=",
            "q=live&cursor=bad",
            "q=live&cursor=" + "a" * 513,
            "q=live&unknown=x",
            "q=live&space_id=" + self.other_space,
            "q=%FF",
        ):
            url = f"{SEARCH}?{bad_qs}" if bad_qs else SEARCH
            self.get_search(url, status=400)

        # Exactly 256 bytes is accepted.
        self.assertEqual(self.search(q="a" * 256), EMPTY)

        route = f"{SEARCH}?q=live"
        self.get_search(route, status=401, who=None)
        self.get_search(route, status=403, who="owner")
        self.assertEqual(self.req("GET", route, {}, "delivery").status, 400)
        self.assertEqual(self.req("POST", route, who="delivery").status, 405)
        head = self.req("HEAD", route, who="delivery")
        self.assertEqual((head.status, head.body), (200, b""))
        self.assertEqual(head.headers["Cache-Control"], "public, no-cache")


if __name__ == "__main__":
    unittest.main()
