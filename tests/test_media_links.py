"""Media release, typed references and reverse usage on a disposable service."""
import json
import sqlite3
import unittest

from local_http import local_server
from test_delivery import DeliveryCase, MISSING
from test_media import make_png, make_pdf

ASSETS = "/v1/manage/assets/"
PUBLIC = "/v1/delivery/assets/"


def content(asset, **extra):
    return {"title": "Atlas", "body": {"version": 1, "blocks": []}, "cover": asset, **extra}


class MediaLinks(DeliveryCase):
    def start_server(self):
        web = self.provision(self.space, "service", "Web")
        self.tokens["preview"] = self.issue(self.space, web, "preview")
        audiences = [{"space_id": self.space, "principal_id": web, "audience": "web",
                      "handoff_url": "https://preview.example.com/handoff"}]
        ctx = local_server(database=self.db, media_dir=self.media_dir, timeout_ms=4000,
                           extra_env={"SANGUINE_PREVIEW_AUDIENCES": json.dumps(audiences)})
        server = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)
        return server

    def upload(self, name, alt="Map", who="owner", pdf=False):
        folder = self.req("POST", "/v1/manage/folders", {"name": name}, who).json()["id"]
        mime, data = ("application/pdf", make_pdf()) if pdf else ("image/png", make_png())
        path = f"/v1/manage/assets?folder_id={folder}&filename=private&alt_text={alt}&attribution=Art"
        reply = self.server.request("POST", path, data, self.auth(who, {"Content-Type": mime}))
        self.assertEqual(reply.status, 201, reply.body)
        self.assertFalse(reply.json()["public_release"])
        return reply.json()

    def patch(self, asset, **values):
        r = self.req("PATCH", ASSETS + asset["id"], dict(version=asset["version"], **values))
        self.assertEqual(r.status, 200, r.body)
        return r.json()

    def archive(self, asset, status):
        r = self.req("POST", ASSETS + asset["id"] + "/archive", {"version": asset["version"]})
        self.assertEqual(r.status, status, r.body)

    def usage(self, asset, query="", who="owner"):
        r = self.req("GET", ASSETS + asset["id"] + "/usage" + query, who=who)
        self.assertEqual(r.status, 200, r.body)
        return r.json()

    def hidden(self, asset):
        for suffix in ("", "/variants/thumb"):
            path = PUBLIC + asset["id"] + suffix
            r = self.server.request("GET", path, headers=self.auth("delivery", {"If-None-Match": "*"}))
            self.assertEqual((r.status, r.body), (404, MISSING))
            self.assertEqual(self.req("HEAD", path, who="delivery").status, 404)

    def visible(self, asset):
        tags = []
        for suffix, mime in (("", "image/png"), ("/variants/thumb", "image/webp")):
            path = PUBLIC + asset["id"] + suffix
            r = self.req("GET", path, who="delivery")
            self.assertEqual(r.status, 200, r.body[:100])
            self.assertEqual(r.headers["Content-Type"], mime)
            self.assertEqual(r.headers["X-Content-Type-Options"], "nosniff")
            self.assertEqual(r.headers["Cache-Control"], "public, no-cache")
            self.assertEqual(r.headers["Vary"], "Authorization")
            if suffix:
                self.assertEqual(r.body[8:12], b"WEBP")
            else:
                self.assertEqual(r.body, make_png())
            tag = r.headers["ETag"]
            self.assertRegex(tag, '^"[0-9a-f]{64}"$')
            tags.append(tag)
            head = self.req("HEAD", path, who="delivery")
            self.assertEqual((head.status, head.body, head.headers["ETag"]), (200, b"", tag))
            for method in ("HEAD", "GET"):
                cached = self.server.request(method, path, headers=self.auth("delivery", {"If-None-Match": tag}))
                self.assertEqual((cached.status, cached.body), (304, b""))
        self.assertNotEqual(*tags)
        return tags

    def test_replace_publish_withdraw_shared_and_history(self):
        a, b = [self.patch(self.upload(name), public_release=True) for name in ("old", "new")]
        entry = self.create("atlas", kind="rich_article", content=content(a["id"]))
        self.hidden(a)
        self.archive(a, 409)
        live = self.change(entry)
        tags = self.visible(a)
        a = self.patch(a, focal_x=0.25)
        self.assertNotEqual(tags[1], self.visible(a)[1])
        draft = self.req("PUT", f"/v1/manage/entries/{live['id']}/draft", {
            "expected_version": live["version"], "content": content(b["id"])})
        self.assertEqual(draft.status, 200, draft.body)
        self.visible(a)
        self.hidden(b)
        for asset in (a, b):
            self.archive(asset, 409)
        self.assertTrue(self.usage(a)["items"][0]["in_published"])
        self.assertFalse(self.usage(a)["items"][0]["in_draft"])
        self.assertEqual(self.fetch(live["id"]).json()["content"]["cover"]["asset_id"], a["id"])
        live = self.change(draft.json())
        self.hidden(a)
        self.visible(b)
        self.assertEqual(self.usage(a)["items"], [])
        self.assertFalse(self.usage(a, "?scope=historical")["items"][0]["active"])
        self.archive(a, 200)
        other = self.change(self.create("shared", kind="rich_article", content=content(b["id"])))
        self.grant("folder", b["folder_id"], self.viewer, "media")
        self.assertEqual(self.usage(b, who="viewer")["items"], [])
        self.grant("entry", other["id"], self.viewer, "view_draft")
        page = self.usage(b, "?limit=1&scope=all", "viewer")
        self.assertEqual([x["source_entry_id"] for x in page["items"]], [other["id"]])
        self.assertFalse(page["has_more"])
        self.assertEqual(self.req("GET", ASSETS + b["id"] + "/usage", who="editor").status, 404)
        self.change(live, "withdraw")
        self.visible(b)
        self.change(other, "withdraw")
        self.hidden(b)
        self.archive(b, 409)

    def test_schema_projection_preview_and_release(self):
        schemas = self.req("GET", "/v1/manage/schemas").json()["schemas"]
        fields = {f["key"]: f for s in schemas if s["type_key"] == "rich_article" for f in s["fields"]}
        self.assertEqual(fields["cover"]["kind"], "asset")
        self.assertTrue(fields["cover"]["constraints"]["required_alt"])
        self.assertIn("image", fields["body"]["constraints"]["blocks"])
        a = self.upload("art")
        image = {"type": "image", "asset_id": a["id"], "alt_override": "Detail", "preset": "thumb"}
        doc = content(a["id"], body={"version": 1, "blocks": [image]},
                      sections=[{"kind": "image", "value": {"image": a["id"]}}])
        entry = self.create("atlas", kind="rich_article", content=doc)
        self.assertEqual({i["field_path"] for i in self.usage(a)["items"]},
                         {"/cover", "/body/blocks/0/asset_id", "/sections/0/value/image"})
        path = f"/v1/manage/entries/{entry['id']}/previews"
        candidate = dict(base_revision_id=entry["draft_revision_id"], expected_version=1,
                         title="Candidate", content=doc)
        before = self.table_counts()
        for selector in ({"candidate": candidate}, {"revision_id": entry["draft_revision_id"]}):
            grant = self.req("POST", path, dict(audience="web", **selector))
            self.assertEqual(grant.status, 201, grant.status)
            preview = self.req("POST", "/v1/preview/exchange", {"secret": grant.json()["secret"]}, "preview")
            cover = preview.json()["content"]["cover"]
            self.assertEqual(cover["asset_id"], a["id"])
            self.assertTrue(cover["variants"][0]["url"].startswith(ASSETS))
        self.assertEqual(before[:3], self.table_counts()[:3])
        self.assertEqual(len(self.usage(a)["items"]), 3)
        live = self.change(entry)
        self.hidden(a)
        private = self.fetch(live["id"])
        self.assertNotIn(a["id"].encode(), private.body)
        self.assertNotIn(b"Detail", private.body)
        self.assertEqual(private.json()["content"]["sections"], [])
        a = self.patch(a, public_release=True)
        self.visible(a)
        public = self.fetch(live["id"])
        self.assertNotEqual(private.headers["ETag"], public.headers["ETag"])
        data = public.json()["content"]
        self.assertEqual(set(data["cover"]), {"asset_id", "mime_type", "width", "height",
                                             "alt_text", "attribution", "source_version", "variants"})
        self.assertEqual(data["body"]["blocks"][0]["alt_text"], "Detail")
        self.assertEqual(data["sections"][0]["value"]["image"]["asset_id"], a["id"])
        self.assertEqual(self.req("GET", "/v1/delivery/resolve?path=atlas", who="delivery").body, public.body)
        self.assertEqual(self.req("GET", "/v1/delivery/entries", who="delivery").json()["items"][0]["content"], data)
        self.restrict(live["id"])
        self.hidden(a)
        self.restrict(live["id"], False)
        self.patch(a, public_release=False)
        self.hidden(a)
        self.assertEqual(self.fetch(live["id"]).body, private.body)

    def test_ancestor_and_expansion_visibility_and_pdf(self):
        parent = self.change(self.create("parent"))
        img = self.patch(self.upload("photo"), public_release=True)
        target = self.change(self.create("child", parent=parent, kind="linked_article", content={
            "title": "Child", "body": {"version": 1, "blocks": [{"type": "image", "asset_id": img["id"]}]},
        }))
        root = self.change(self.create("guide", kind="linked_article", content={
            "title": "Guide", "featured": target["id"],
        }))
        path = "/v1/delivery/entries/" + root["id"] + "?expand=1"
        expanded = self.req("GET", path, who="delivery").json()["included"][target["id"]]
        self.assertEqual(expanded["content"]["body"]["blocks"][0]["asset_id"], img["id"])
        self.visible(img)
        self.restrict(parent["id"])
        self.hidden(img)
        self.assertEqual(self.req("GET", path, who="delivery").json()["included"], {})
        self.restrict(parent["id"], False)
        self.visible(img)
        service = self.provision(self.other_space, "service", "Foreign")
        self.tokens["foreign"] = self.issue(self.other_space, service, "delivery")
        foreign = self.req("GET", PUBLIC + img["id"], who="foreign")
        self.assertEqual((foreign.status, foreign.body), (404, MISSING))
        pdf = self.patch(self.upload("doc", pdf=True), public_release=True)
        item = self.change(self.create("doc", kind="rich_article", content={
            "title": "Paper", "body": {"version": 1, "blocks": []}, "attachment": pdf["id"],
        }))
        metadata = self.fetch(item["id"]).json()["content"]["attachment"]
        self.assertEqual((metadata["width"], metadata["height"], metadata["variants"]), (None, None, []))
        self.assertEqual(self.req("GET", PUBLIC + pdf["id"], who="delivery").body, make_pdf())
        self.assertEqual(self.req("GET", PUBLIC + pdf["id"] + "/variants/thumb", who="delivery").status, 404)

    def test_preview_rechecks_folder_permission_and_candidate_does_not_create_usage(self):
        a = self.upload("preview")
        entry = self.create("guide", kind="rich_article", content=content(a["id"]))
        for action in ("view_draft", "preview", "edit_any"):
            self.grant("entry", entry["id"], self.editor, action)
        path = f"/v1/manage/entries/{entry['id']}/previews"
        candidate = dict(base_revision_id=entry["draft_revision_id"], expected_version=1,
                         title="Candidate", content=content(a["id"]))
        denied = self.req("POST", path, {"audience": "web", "candidate": candidate}, "editor")
        self.assertEqual((denied.status, denied.json()["error"]["code"]), (400, "invalid_asset_ref"))
        self.grant("folder", a["folder_id"], self.editor, "media")
        grant = self.req("POST", path, {"audience": "web", "candidate": candidate}, "editor")
        self.assertEqual(grant.status, 201)
        dest = self.req("POST", "/v1/manage/folders", {"name": "Restricted"}).json()["id"]
        self.patch(a, folder_id=dest)
        exchange = self.req("POST", "/v1/preview/exchange", {"secret": grant.json()["secret"]}, "preview")
        self.assertEqual(exchange.status, 200)
        self.assertNotIn("cover", exchange.json()["content"])
        self.assertEqual(len(self.usage(a, "?scope=all")["items"]), 1)
        self.hidden(a)

    def test_permissions_validation_and_atomic_failure(self):
        a = self.upload("art", alt="")
        foreign = self.upload("foreign", who="outsider")
        old = self.upload("archived")
        self.archive(old, 200)
        pdf = self.upload("paper", pdf=True)
        for action in ("create", "view_draft", "edit_any"):
            self.grant("space", self.space, self.editor, action)
        def invalid(asset, who="owner", code="invalid_asset_ref"):
            before = self.table_counts()
            r = self.req("POST", "/v1/manage/entries", dict(type_key="rich_article", title="A",
                         slug="map", content=content(asset)), who)
            self.assertEqual((r.status, r.json()["error"]["code"]), (422, code))
            self.assertEqual(before, self.table_counts())
            return r.body
        missing = invalid("missing")
        for asset in (foreign, old):
            self.assertEqual(invalid(asset["id"]), missing)
        self.assertEqual(invalid(a["id"], "editor"), missing)
        invalid(pdf["id"], code="disallowed_mime_type")
        invalid(a["id"], code="required_alt")
        invalid({"asset_id": a["id"], "preset": "thumb"}, code="invalid_preset")
        self.grant("folder", a["folder_id"], self.editor, "media")
        path = ASSETS + a["id"]
        for who, version, flag, status in (("editor", 1, True, 403), ("owner", 2, True, 409),
                                           ("owner", 1, 1, 400), ("owner", 1, "false", 400)):
            self.assertEqual(self.req("PATCH", path, dict(version=version, public_release=flag), who).status, status)
        self.assertEqual(self.req("GET", PUBLIC + a["id"]).status, 403)
        self.assertEqual(self.req("GET", path + "/usage?scope=bad").status, 400)
        with sqlite3.connect(self.db) as db:
            db.execute("CREATE TRIGGER reject_edge BEFORE INSERT ON asset_references BEGIN SELECT RAISE(ABORT,'rollback'); END")
        before = self.table_counts()
        r = self.req("POST", "/v1/manage/entries", dict(type_key="rich_article", title="A", slug="map",
                     content=content({"asset_id": a["id"], "alt_override": "Map"})))
        self.assertGreaterEqual(r.status, 400)
        self.assertEqual(before, self.table_counts())


if __name__ == "__main__":
    unittest.main()
