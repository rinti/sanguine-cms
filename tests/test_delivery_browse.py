"""Browse and resolve published JSON against an isolated loopback service."""

import sqlite3
import unittest
from urllib.parse import urlencode

from test_delivery import DeliveryCase, MISSING
from test_entries_api import article_content

LIST = "/v1/delivery/entries"
RESOLVE = "/v1/delivery/resolve"
EMPTY = {"items": [], "next_cursor": None}


class DeliveryBrowse(DeliveryCase):
    def get(self, url, status=200, who="delivery"):
        reply = self.req("GET", url, who=who)
        self.assertEqual(reply.status, status, reply.body)
        self.assertEqual(reply.headers["Cache-Control"], "public, no-cache" if reply.status == 200 else "private, no-store")
        if status == 404:
            self.assertEqual(reply.body, MISSING)
        if status == 400:
            self.assertEqual(reply.json(), {"error": {"code": "bad_request", "path": ""}})
        return reply.json()

    def browse(self, **params):
        return self.get(LIST + ("?" + urlencode(params) if params else ""))

    def resolve(self, path, status=200):
        return self.get(RESOLVE + "?" + urlencode({"path": path}), status)

    def test_three_pages_exact_projections_and_boundaries(self):
        self.assertEqual(self.browse(), EMPTY)
        root = self.space_root_id()
        parent = self.change(self.create("folder", kind="index", content={}))
        hidden = self.change(self.create("hidden", kind="index", content={}))
        self.change(self.create("foreign", who="outsider"), who="outsider")
        self.change(self.create("outside"))
        self.change(self.create("other-type", parent=parent, kind="index", content={}))
        visible = []
        for i in range(6):
            content = dict(article_content(str(i)), internal_notes="embargoed")
            live = self.change(self.create(f"live-{i}", content=content, parent=parent))
            visible.append(live["id"])
            self.create(f"draft-{i}", parent=parent)
            self.change(self.change(self.create(f"off-{i}", parent=parent)), "withdraw")
            private = self.change(self.create(f"private-{i}", parent=parent))
            self.restrict(private["id"])
            self.change(self.create(f"descendant-{i}", parent=hidden))
        self.restrict(hidden["id"])
        # Force ties, including across page boundaries.
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE entries SET published_ms=42 WHERE space_id=? AND published_id IS NOT NULL",
                       (self.space,))
            db.execute("UPDATE entries SET published_ms=43 WHERE space_id=? AND id=?", (self.space, visible[0]))
        expected = [self.fetch(eid).json() for eid in [visible[0], *sorted(visible[1:])]]
        self.assertTrue(all("internal_notes" not in item["content"] for item in expected))
        filters = {"parent_id": parent["id"], "type": "article"}
        for args in (filters, {"type": "article"}):
            pages, cursors = [], []
            params = dict(args, limit=2 if args == filters else 3)
            for size in ([2, 2, 2] if args == filters else [3, 3, 1]):
                page = self.browse(**params)
                self.assertEqual(set(page), {"items", "next_cursor"})
                self.assertEqual(len(page["items"]), size)
                pages.extend(page["items"])
                cursors.append(page["next_cursor"])
                params["cursor"] = page["next_cursor"]
            self.assertTrue(cursors[0] and cursors[1])
            self.assertIsNone(cursors[2])
            if args == filters:
                self.assertEqual(pages, expected)
                cursor = cursors[0]
            else:
                self.assertEqual(len({p["id"] for p in pages}), 7)
                self.assertEqual([p for p in pages if p["id"] in visible], expected)
        self.assertEqual(self.browse(cursor=cursor, limit=100, **filters),
                         {"items": expected[2:], "next_cursor": None})
        self.assertEqual(self.browse(parent_id=hidden["id"]), EMPTY)
        self.assertEqual(self.browse(parent_id="missing"), EMPTY)
        self.assertEqual(self.browse(type="unknown"), EMPTY)
        self.assertEqual(len(self.browse(parent_id=root)["items"]), 2)
        for changes in ({"type": "index"}, {"parent_id": root}, {"cursor": cursor + "x"},
                        {"cursor": ("A" if cursor[0] != "A" else "B") + cursor[1:]}):
            self.get(LIST + "?" + urlencode({**filters, "cursor": cursor, **changes}), 400)
        self.get(LIST + "?cursor=" + cursor, 400)
        other = self.provision(self.other_space, "service", "Other")
        self.tokens["foreign"] = self.issue(self.other_space, other, "delivery")
        self.get(LIST + "?" + urlencode(dict(filters, cursor=cursor)), 400, "foreign")

    def test_hidden_batch_and_default_page_size(self):
        def index(slug, parent=None):
            return self.change(self.create(slug, kind="index", content={}, parent=parent))

        last = index("last")
        folder = index("hidden")
        for i in range(102):
            index(f"inside-{i}", folder)
        self.restrict(folder["id"])
        for i in range(20):
            index(f"outside-{i}")
        page = self.browse()
        self.assertEqual(len(page["items"]), 20)
        self.assertTrue(all(item["slug"].startswith("outside-") for item in page["items"]))
        self.assertIsNotNone(page["next_cursor"])
        self.assertEqual(self.browse(cursor=page["next_cursor"]),
                         {"items": [self.fetch(last["id"]).json()], "next_cursor": None})
        self.restrict(last["id"])
        self.assertEqual(self.browse(), dict(page, next_cursor=None))
        self.assertEqual(self.browse(cursor=page["next_cursor"]), EMPTY)

    def test_root_locale_and_utf8_paths(self):
        config = self.req("GET", "/v1/manage/locales").json()
        config["locales"].append({"locale_code": "fr", "label": "French", "enabled": True, "is_default": False})
        self.assertEqual(self.req("PUT", "/v1/manage/locales", {
            "expected_version": config["version"], "locales": config["locales"],
        }).status, 200)
        slug = "café + tea"
        entry = self.change(self.create(slug, kind="index", content={}))
        other = self.req("POST", "/v1/manage/entries", {
            "type_key": "index", "locale": "fr", "slug": slug, "title": "Other", "content": {},
        })
        self.assertEqual(other.status, 201, other.body)
        self.change(other.json())
        self.assertEqual(self.resolve(slug), self.fetch(entry["id"]).json())
        self.restrict(entry["id"])
        self.resolve(slug, 404)

    def test_reservations_follow_publication_and_move(self):
        parent = self.change(self.create("folder"))
        child = self.create("guide", parent=parent)
        self.resolve("/folder/guide", 404)
        live = self.change(child)
        expected = self.fetch(child["id"]).json()
        for path in ("folder/guide", "/folder/guide", "///folder///guide//"):
            self.assertEqual(self.resolve(path), expected)
        self.resolve("/Folder/guide", 404)
        self.resolve("///", 404)
        draft = self.req("PUT", f"/v1/manage/entries/{child['id']}/draft", {
            "expected_version": live["version"], "slug": "atlas", "title": "New",
            "content": article_content("New"),
        }).json()
        self.assertEqual(self.resolve("/folder/guide"), expected)
        self.assertEqual(self.browse(parent_id=parent["id"])["items"], [expected])
        self.resolve("/folder/atlas", 404)
        updated = self.change(draft)
        self.resolve("/folder/guide", 404)
        self.assertEqual(self.resolve("folder//atlas/"), self.fetch(child["id"]).json())
        off = self.change(updated, "withdraw")
        self.resolve("/folder/atlas", 404)
        moved = self.req("POST", f"/v1/manage/entries/{child['id']}/move", {
            "destination_parent_id": self.space_root_id(), "position": 0, "expected_version": off["version"],
        })
        self.assertEqual(moved.status, 200, moved.body)
        self.resolve("/atlas", 404)
        self.change(moved.json())
        self.resolve("/folder/atlas", 404)
        self.assertEqual(self.resolve("/atlas"), self.fetch(child["id"]).json())

    def test_invisible_branches_and_space_scope(self):
        self.change(self.create("foreign", who="outsider"), who="outsider")
        self.resolve("/foreign", 404)
        parent = self.change(self.create("folder"))
        child = self.change(self.create("story", parent=parent))
        for entry in (child, parent):
            self.restrict(entry["id"])
            self.resolve("/folder/story", 404)
            self.assertEqual(self.browse(parent_id=parent["id"]), EMPTY)
            self.restrict(entry["id"], False)
        # Simulate legacy data with a published child under a withdrawn parent.
        with sqlite3.connect(self.db) as db:
            db.execute("""UPDATE entries SET published_path=NULL,published_id=NULL,published_ms=NULL,
                          publication_instance_id=NULL WHERE space_id=? AND id=?""", (self.space, parent["id"]))
        self.resolve("/folder/story", 404)
        self.assertEqual(self.browse(), EMPTY)
        note = self.change(self.create("tip", kind="callout", content={"heading": "H", "tone": "info", "body": "B"}))
        self.resolve("/tip", 404)
        self.assertEqual(self.browse(), {"items": [self.fetch(note["id"]).json()], "next_cursor": None})

    def test_strict_queries_and_credentials(self):
        for query in ("limit=0", "limit=101", "limit=-1", "limit=%2B1", "limit=1.5", "limit=1&limit=1",
                      "limit=999999999999999999999", "type=", "type=Bad", "type=x&type=y", "parent_id=%20",
                      "unknown=x", "space_id=x", "cursor=", "cursor=bad", "cursor=.", "cursor=" + "a"*513):
            self.get(LIST + "?" + query, 400)
        for suffix in ("", "?path=", "?path=x&path=x", "?unknown=x", "?path=x&extra=y", "?path=%FF", "?path=%"):
            self.get(RESOLVE + suffix, 400)
        for path in ("..", "/a/..//b", ".", "/a/./b", "\x00", "a\tb", "\x7f", "\x85", "a\\b",
                     "a#b", "a?b", "%2e%2e", " ", "/" + "x"*2048, "ä"*1025):
            self.resolve(path, 400)
        self.resolve("/" + "x"*2047, 404)
        self.assertEqual(len(self.browse(limit=100)["items"]), 0)
        self.change(self.create("live"))
        for route in (LIST, RESOLVE + "?path=/live"):
            self.get(route, 401, None)
            self.get(route, 403, "owner")
            self.assertEqual(self.req("GET", route, {}, "delivery").status, 400)
            self.assertEqual(self.req("POST", route, who="delivery").status, 405)
            head = self.req("HEAD", route, who="delivery")
            self.assertEqual((head.status, head.body), (200, b""))


if __name__ == "__main__":
    unittest.main()
