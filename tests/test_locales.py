"""Live locale configuration, independent revisions, delivery and preview."""
import sqlite3
import unittest

from test_preview_exchange import PreviewExchangeCase

LOCALES = "/v1/manage/locales"
ENTRIES = "/v1/manage/entries"
LIVE = "/v1/delivery/entries"
SEARCH = "/v1/delivery/search?q="
EXCHANGE = "/v1/preview/exchange"


def locale(code, default=False, fallback=None, enabled=True):
    return {"locale_code": code, "label": code, "enabled": enabled,
            "is_default": default, "fallback_locale_code": fallback}


CONFIG = [locale("en", True), locale("fr", fallback="EN"), locale("fr-ca", fallback="fr"),
          locale("de", enabled=False)]


class Locales(PreviewExchangeCase):
    def call(self, method, path, body=None, status=200, who="owner"):
        res = self.req(method, path, body, who)
        self.assertEqual(res.status, status, (path, res.body))
        return res.json()

    def configure(self, locales=CONFIG, version=1, status=200):
        return self.call("PUT", LOCALES, {"expected_version": version, "locales": locales}, status)

    def get(self, path, status=200):
        return self.call("GET", path, status=status, who="delivery")

    def create(self, slug="guide"):
        return self.call("POST", ENTRIES, {"slug": slug, "title": "Welcome",
                         "type_key": "index", "content": {}}, 201)

    def action(self, entry, name="publish", status=200):
        return self.call("POST", f"{ENTRIES}/{entry['id']}/{name}", {
            "expected_version": entry["version"], "revision_id": entry["draft_revision_id"]}, status)

    def translate(self, entry, code="fr", status=201):
        return self.call("POST", f"{ENTRIES}/{entry['id']}/translations", {
            "expected_version": entry["version"], "locale_code": code}, status)

    def edit(self, entry, title):
        return self.call("PUT", f"{ENTRIES}/{entry['id']}/draft", {
            "expected_version": entry["version"], "title": title, "content": {}}, 200)

    def test_config(self):
        initial = self.call("GET", LOCALES)
        self.assertEqual(initial, {"version": 1, "locales": [locale("en", True)]})
        self.call("GET", LOCALES, who="previewer", status=403)
        self.call("PUT", LOCALES, {"expected_version": 1, "locales": CONFIG}, who="previewer", status=403)
        for changes in ([], [locale("en")], [locale("en", True, enabled=False)],
                        [locale("en", True), locale("fr", True)], [locale("en", True, "fr"), locale("fr", False, "en")],
                        [locale("en", True, "xx")], [locale("en", True, "de"), locale("de", enabled=False)],
                        [locale("en", True), locale("EN")], [locale("en", True), locale("fr_CA")],
                        [locale("en", True, "en")], [locale("fr", True)]):
            self.configure(changes, status=400)
        self.assertEqual(self.call("GET", LOCALES), initial)
        current = self.configure()
        self.assertEqual(current["version"], 2)
        self.assertEqual([x["locale_code"] for x in current["locales"]], ["en", "de", "fr", "fr-CA"])
        self.configure(status=409)
        self.assertEqual(self.call("GET", LOCALES, who="outsider"), initial)
        for query in ("locale=xx", "locale=de", "locale=", "locale=fr_CA", "locale=en&locale=fr",
                      "fallback=1", "fallback=True", "fallback=true&fallback=false"):
            self.get(LIVE + "?" + query, 400)
        self.call("POST", ENTRIES, {"slug": "bad", "type_key": "index", "title": "Bad",
                  "content": {}, "locale": "zz"}, 400)
        self.assertEqual(self.call("GET", LOCALES), current)

    def test_translation_review_delivery_and_search(self):
        self.configure()
        src = self.action(self.create())
        translations = f"{ENTRIES}/{src['id']}/translations"
        detail = f"{LIVE}/{src['id']}"
        self.call("GET", translations, who="outsider", status=404)
        self.translate(src, "de", 400)
        fr = self.translate(src)
        self.assertEqual(fr["source_revision_id"], src["published_revision_id"])
        self.assertEqual(fr["source_entry_id"], src["id"])
        self.assertIsNone(fr["published_revision_id"])
        self.assertNotEqual(fr["draft_revision_id"], src["draft_revision_id"])
        self.translate(src, "FR", 409)
        self.translate(fr, "en", 409)
        group = self.call("GET", translations)
        self.assertEqual(group["translation_group_id"], fr["translation_group_id"])
        self.assertFalse(group["items"][0]["is_stale_source"])
        self.edit_grant("entry", src["id"], self.previewer, "view_draft")
        self.assertEqual(self.call("GET", translations, who="previewer")["items"], [])
        self.get(f"{LIVE}/{fr['id']}?locale=en", 404)
        self.assertEqual(self.get(detail)["available_locales"], ["en"])
        self.get(detail + "?locale=fr&fallback=false", 404)
        self.assertEqual(self.get(LIVE + "?locale=fr")["items"], [])
        self.assertEqual(self.get(SEARCH + "welcome&locale=fr")["items"], [])
        for path in (detail, "/v1/delivery/resolve?path=/guide", LIVE, SEARCH + "welcome"):
            doc = self.get(path + ("&" if "?" in path else "?") + "locale=FR-ca&fallback=true")
            item = doc["items"][0] if "items" in doc else doc
            self.assertEqual((item["requested_locale"], item["resolved_locale"]), ("fr-CA", "en"))
        fr = self.edit(fr, "Bonjour")
        policy = self.call("POST", "/v1/manage/review-policies", {
            "name": "French", "stages": [{"principal_ids": [self.previewer]}]}, 201)
        self.edit_grant("entry", fr["id"], self.previewer, "review")
        self.call("PUT", "/v1/manage/review-policies/assignments", {
            "scope": {"kind": "entry", "id": fr["id"]}, "policy_id": policy["id"]})
        self.action(fr, status=409)
        review = self.action(fr, "reviews", 201)
        src = self.edit(src, "Hello")
        self.assertTrue(self.call("GET", translations)["items"][0]["is_stale_source"])
        self.translate(dict(src, version=1), "fr-CA", 409)
        self.action(src)
        self.assertTrue(self.call("GET", translations)["items"][0]["is_stale_source"])
        self.call("POST", f"/v1/manage/reviews/{review['id']}/approve", {
            "expected_version": review["version"], "stage_index": review["stage_index"]}, who="previewer")
        self.action(fr)
        self.assertEqual(self.get(detail)["title"], "Hello")
        french = self.get(detail + "?locale=fr")
        self.assertEqual(french["title"], "Bonjour")
        self.assertEqual(french["available_locales"], ["en", "fr"])
        self.assertEqual(self.get("/v1/delivery/resolve?path=/guide&locale=fr"), french)
        self.assertEqual(self.get(LIVE + "?locale=fr&fallback=true")["items"], [french])
        self.assertEqual(self.get(SEARCH + "hello&locale=fr&fallback=true")["items"], [])
        self.assertEqual(self.get(SEARCH + "bonjour")["items"], [])
        self.cli("search", "rebuild", "--space", self.space)
        self.assertEqual(self.get(SEARCH + "bonjour&locale=fr-CA&fallback=true")["items"][0]["id"], fr["id"])
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE entries SET restricted=1 WHERE space_id=? AND id=?", (self.space, fr["id"]))
        self.assertEqual(self.get(detail)["available_locales"], ["en"])
        self.get(detail + "?locale=fr", 404)
        self.assertEqual(self.get(detail + "?locale=fr&fallback=true")["id"], src["id"])
        self.assertEqual(self.get(SEARCH + "bonjour&locale=fr")["items"], [])
        self.configure([locale("en"), locale("fr", True, "en")], 2)
        self.get(detail, 404)
        self.assertEqual(self.get(detail + "?fallback=true")["requested_locale"], "fr")

    def test_cache_cursor_and_preview(self):
        self.configure()
        src = self.action(self.create())
        self.action(self.create("another"))
        fr = self.edit(self.translate(src), "DraftOnly")
        for path in (LIVE + "?limit=1", SEARCH + "welcome&limit=1"):
            cursor = self.get(path)["next_cursor"]
            self.get(path + "&cursor=" + cursor + "&fallback=true", 400)
            self.get(path + "&cursor=" + cursor + "&locale=fr", 400)
        seen = set()
        for suffix in ("locale=en", "locale=en&fallback=true", "locale=fr", "locale=fr-CA"):
            path = SEARCH + "nothing&" + suffix
            res = self.req("GET", path, who="delivery", extra_headers={"If-None-Match": ", ".join(sorted(seen))})
            self.assertEqual(res.status, 200)
            seen.add(res.headers["ETag"])
            self.assertEqual(self.req("GET", path, who="delivery",
                             extra_headers={"If-None-Match": res.headers["ETag"]}).status, 304)
        self.assertEqual(len(seen), 4)
        def grant(entry):
            return {"secret": self.issue_grant(entry["id"], entry["draft_revision_id"])["secret"]}
        body = grant(src)
        for suffix, status in (("?locale=xx", 400), ("?fallback=yes", 400), ("?locale=fr", 404)):
            self.call("POST", EXCHANGE + suffix, body, status, "web_preview")
        public = self.call("POST", EXCHANGE + "?locale=fr&fallback=true", body, who="web_preview")
        self.assertEqual(public["title"], "Welcome")
        self.assertEqual(public["resolved_locale"], "en")
        self.call("POST", EXCHANGE, body, 404, "web_preview")
        draft = self.call("POST", EXCHANGE + "?locale=fr", grant(fr), who="web_preview")
        self.assertEqual(draft["title"], "DraftOnly")
        self.assertEqual(draft["available_locales"], ["en"])
        self.assertEqual(self.call("POST", EXCHANGE, grant(fr), who="web_preview")["title"], "Welcome")


if __name__ == "__main__":
    unittest.main()
