"""Public reference expansion and redaction in disposable loopback Spaces."""

import json
import sqlite3
import unittest

from test_delivery import DeliveryCase, DETAIL
from test_delivery_browse import LIST, RESOLVE
from test_entries_api import article_content, rich_doc_with_entry_link


def embed(i, target):
    return {"id": f"part{i}", "kind": "reusable_ref", "value": {"target_id": target}}


def card(target, link):
    return {"id": "map", "kind": "ref_card",
            "value": {"entry": target, "summary": rich_doc_with_entry_link(link)}}


class DeliveryLinks(DeliveryCase):
    def get(self, url, status=200):
        reply = self.req("GET", url, who="delivery")
        self.assertEqual(reply.status, status, reply.body[:200])
        self.assertEqual(reply.headers["Cache-Control"], "public, no-cache" if reply.status == 200 else "private, no-store")
        return reply.json()

    def linked(self, slug, **fields):
        return self.change(self.create(slug, kind="linked_article", content=dict(title=slug, **fields)))

    def edit(self, entry, content):
        reply = self.req("PUT", f"/v1/manage/entries/{entry['id']}/draft",
                         {"expected_version": entry["version"], "content": content})
        self.assertEqual(reply.status, 200, reply.body[:200])
        return reply.json()

    def test_strict_depth_and_empty_results(self):
        item = self.linked("start")
        for path, sep in [(DETAIL + item["id"], "?"), (LIST, "?"), (RESOLVE + "?path=start", "&")]:
            base = self.get(path)
            self.assertEqual(self.get(path + sep + "expand=0"), base)
            for value in ("1", "2", "3"):
                url = path + sep + "expand=" + value
                self.assertEqual(self.get(url), dict(base, included={}))
                head = self.req("HEAD", url, who="delivery")
                self.assertEqual((head.status, head.body), (200, b""))
            for value in ("", "-1", "4", "1.5", "1e0", "%2B1", "%201", "999999999999999999999", "0&expand=0"):
                self.assertEqual(self.get(path + sep + "expand=" + value, 400),
                                 {"error": {"code": "bad_request", "path": ""}})
        self.assertEqual(self.get(LIST + "?type=unknown&expand=1"), {"items": [], "next_cursor": None, "included": {}})

    def test_cycles_shared_targets_nested_parts_and_rich_text(self):
        leaf = self.change(self.create("leaf", content=dict(article_content("Map"), internal_notes="private")))
        a = self.linked("start")
        c = self.linked("end", featured=leaf["id"])
        b = self.linked("middle", related=[a["id"], c["id"]])
        rich = self.change(self.create("rich-only"))
        group = {"kind": "group", "id": "nested", "value": {"heading": "Maps",
                 "items": [card(b["id"], rich["id"])]}}
        a = self.change(self.edit(a, {"title": "start", "featured": a["id"], "sections": [group]}))
        self.edit(leaf, article_content("unpublished"))
        expected = {}
        root = self.get(DETAIL + a["id"])
        for depth, targets in enumerate([[], [b, rich], [c], [leaf]]):
            for target in targets:
                expected[target["id"]] = self.get(DETAIL + target["id"])
            result = dict(root, included=expected) if depth else root
            self.assertEqual(self.get(DETAIL + a["id"] + f"?expand={depth}"), result)
            self.assertEqual(self.get(RESOLVE + f"?expand={depth}&path=start"), result)
        page = self.get(LIST + "?type=linked_article&expand=3")
        self.assertEqual(len(page["items"]), 3)
        self.assertEqual(page["included"], {t["id"]: expected[t["id"]] for t in (leaf, rich)})
        self.assertNotIn("private", json.dumps(page))
        self.assertNotIn("unpublished", json.dumps(page))
        self.restrict(c["id"])
        result = self.get(DETAIL + a["id"] + "?expand=1")
        self.assertEqual(result["included"][b["id"]]["content"]["related"], [a["id"]])
        self.assertNotIn(c["id"], json.dumps(result))

    def test_hidden_ids_and_dropped_parts_at_every_depth(self):
        hidden = self.change(self.create("hidden"))
        draft = self.create("draft")
        off = self.change(self.change(self.create("off")), "withdraw")
        archived = self.change(self.create("old"), "archive")
        foreign = self.change(self.create("foreign", who="outsider"), who="outsider")
        parent = self.change(self.create("branch"))
        child = self.change(self.create("child", parent=parent))
        visible = self.change(self.create("only-inside-dropped-card"))
        self.restrict(parent["id"])
        self.restrict(hidden["id"])
        source = self.linked("source")
        ids = [e["id"] for e in (draft, off, archived, foreign, child)]
        content = {"title": "source", "featured": hidden["id"], "related": ids,
                   "body": rich_doc_with_entry_link(foreign["id"]),
                   "sections": [card(hidden["id"], visible["id"])]}
        # Simulate an older imported publication. Management prevents new
        # cross-Space links and archiving actively referenced targets.
        with sqlite3.connect(self.db) as db:
            db.execute("""INSERT INTO revisions(space_id,entry_id,id,type_key,slug,title,author_id,
                       created_ms,schema_version,content)
                       SELECT space_id,entry_id,'legacy',type_key,slug,title,author_id,created_ms,schema_version,?
                       FROM revisions WHERE space_id=? AND entry_id=? AND id=?""",
                       (json.dumps(content), self.space, source["id"], source["draft_revision_id"]))
            db.execute("UPDATE entries SET published_id='legacy' WHERE space_id=? AND id=?", (self.space, source["id"]))
        wrapper = self.linked("wrapper", featured=source["id"])
        for depth in (0, 2):
            for url in (DETAIL + source["id"] + "?", LIST + "?type=linked_article&", RESOLVE + "?path=source&"):
                result = self.get(url + f"expand={depth}")
                for target in [*ids, hidden["id"], visible["id"]]:
                    self.assertNotIn(target, json.dumps(result))
                if depth:
                    self.assertEqual(result["included"], {})
            direct = self.get(DETAIL + source["id"] + f"?expand={depth}")["content"]
            self.assertEqual(set(direct), {"title", "related", "body", "sections"})
            self.assertEqual((direct["sections"], direct["related"]), ([], []))
            self.assertEqual(direct["body"]["blocks"][0]["children"][-1], {"type": "text", "text": "See target"})
        included = self.get(DETAIL + wrapper["id"] + "?expand=2")["included"]
        self.assertEqual(set(included), {source["id"]})
        self.assertEqual(included[source["id"]]["content"], direct)

    def test_reusable_targets_page_budget_and_visibility(self):
        ids = [self.change(self.create(f"tip-{i}", kind="callout",
               content={"heading": "Note", "body": "Hello", "tone": "info"}))["id"] for i in range(51)]
        source = self.change(self.create("guide", kind="reusable_article", content={
            "title": "Guide", "body": [embed(i, target) for i, target in enumerate(ids[:50])],
            "featured_callout": ids[0]}))
        detail = DETAIL + source["id"]
        page = LIST + "?type=reusable_article&expand=2"
        exact = self.get(detail + "?expand=1")["included"]
        self.assertEqual(set(exact), set(ids[:50]))
        self.assertTrue(all(target["path"] is None for target in exact.values()))
        self.assertEqual(self.get(page)["included"], exact)
        self.change(self.create("more", kind="reusable_article", content={
            "title": "More", "body": [embed(0, ids[0]), embed(1, ids[50])]}))
        error = {"error": {"code": "expansion_limit", "path": "/expand"}}
        self.assertEqual(self.get(page, 413), error)
        self.assertEqual(len(self.get(page + "&limit=1")["included"]), 2)
        source = self.change(self.edit(source, {"title": "Guide", "featured_callout": ids[50],
                             "body": [embed(i, target) for i, target in enumerate(ids[:50])]}))
        self.assertEqual(self.get(detail + "?expand=2", 413), error)
        self.assertEqual(len(self.get(detail)["content"]["body"]), 50)
        self.restrict(ids[0])
        for depth in (0, 2):
            result = self.get(detail + f"?expand={depth}")
            self.assertNotIn(ids[0], json.dumps(result))
            self.assertEqual(len(result["content"]["body"]), 49)
        self.assertEqual(set(self.get(page)["included"]), set(ids[1:]))

    def test_serialized_byte_boundary_including_map_keys_and_envelope(self):
        def rich(text):
            return {"version": 1, "blocks": [{"type": "paragraph", "children": [{"type": "text", "text": text}]}]}

        ids = [self.linked(f"long-{i}", body=rich("🌍" * 43000))["id"] for i in range(6)]
        fields = {"title": "hub", "featured": ids[0], "related": ids[1:]}
        hub = self.linked("hub", featured=ids[0], related=ids[1:], body=rich("x"))
        url = DETAIL + hub["id"] + "?expand=1"
        first = self.req("GET", url, who="delivery")
        self.assertEqual(first.status, 200, first.body[:200])
        length = 1048576 - len(first.body) + 1
        self.assertTrue(1 < length < 50000)
        hub = self.change(self.edit(hub, dict(fields, body=rich("x" * length))))
        exact = self.req("GET", url, who="delivery")
        self.assertEqual((exact.status, len(exact.body)), (200, 1048576))
        hub = self.change(self.edit(hub, dict(fields, body=rich("x" * (length + 1)))))
        for path in (url, RESOLVE + "?path=hub&expand=1", LIST + "?limit=1&expand=1"):
            self.assertEqual(self.get(path, 413), {"error": {"code": "response_too_large", "path": ""}})
        self.assertEqual(self.req("HEAD", url, who="delivery").status, 413)
        self.assertNotIn("included", self.get(DETAIL + hub["id"]))
        self.assertEqual(self.req("GET", LIST, who="delivery").status, 200)
        self.change(self.edit(hub, dict(fields, body=rich("x" * (length + 300)))))
        for path in (LIST, LIST + "?expand=2"):
            self.assertEqual(self.get(path, 413), {"error": {"code": "response_too_large", "path": ""}})


if __name__ == "__main__":
    unittest.main()
