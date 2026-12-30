"""Real policy API requests against isolated, migrated SQLite databases."""

import json
import sqlite3
import unittest

from test_identity import IdentityFixture


def scope(kind, identifier):
    return {"kind": kind, "id": identifier}


class Policy(IdentityFixture):
    def setUp(self):
        super().setUp()
        self.editor = self.provision("user", "Editor")
        self.reader = self.provision("user", "Reader")
        self.service = self.provision("service", "Automation")
        self.other = self.create_space()
        self.foreign = self.cli("identity", "provision", "--space", self.other,
                                "--kind", "user", "--name", "Alice")
        self.tokens = {p: self.issue(p)["token"]
                       for p in (self.user, self.editor, self.reader, self.service)}
        self.whole = scope("space", self.space)
        self.section = scope("entry", "b")
        self.leaf = scope("entry", "d")
        with sqlite3.connect(self.db) as db:
            db.execute("PRAGMA foreign_keys=ON")
            for space in (self.space, self.other):
                root, = db.execute("SELECT root_id FROM spaces WHERE id=?", (space,)).fetchone()
                for key, parent, pos in [("a", root, 0), ("b", root, 1), ("c", root, 2), ("d", "b", 0)]:
                    db.execute("""INSERT INTO entries(space_id,id,parent_id,position,slug,locale,type_key,version,draft_id)
                                  VALUES (?,?,?,?,?,'en','article',1,?)""", (space, key, parent, pos, key, key))
                    db.execute("""INSERT INTO revisions (space_id,id,entry_id,type_key,slug,author_id,created_ms,schema_version,content)
                                  VALUES (?,?,?,'article',?,?,0,1,'{}')""",
                               (space, key, key, key, self.editor if space == self.space else self.foreign))
                for key, parent in [("f", None), ("g", "f"), ("h", None)]:
                    db.execute("INSERT INTO asset_folders VALUES (?,?,?)", (space, key, parent))
        self.bootstrap(self.user)
        self.version = 1

    def bootstrap(self, user, status=0, space=None):
        self.cli("identity", "first-admin", "--space", space or self.space,
                 "--principal", user, status=status)

    def call(self, endpoint, data, actor=None, status=200, server=None):
        headers = {"Content-Type": "application/json"}
        if actor != "anonymous":
            headers["Authorization"] = "Bearer " + self.tokens[actor or self.user]
        reply = (server or self.server).request("POST", "/v1/manage/policy/" + endpoint,
                                                json.dumps(data).encode(), headers)
        body = reply.json()
        self.assertEqual(reply.status, status, body)
        self.assertEqual(reply.headers["Cache-Control"], "no-store" if reply.status == 200 else "private, no-store")
        return body

    def edit(self, route, target, value, add=True, version=None, **options):
        body = self.call(route, {"scope": target, "version": self.version if version is None else version,
                                 "add": add, "value": value}, **options)
        if "error" in body:
            return body["error"]["code"]
        self.version += 1
        self.assertEqual(body["version"], self.version)
        return body["id"]

    def grant(self, target, identifier, action, subject="principal", **options):
        return self.edit("grants", target, {"subject": subject, "id": identifier, "action": action}, **options)

    def member(self, target, group, user, **options):
        return self.edit("members", target, {"group_id": group, "principal_id": user}, **options)

    def caps(self, target, principal, **options):
        options.setdefault("actor", principal)
        return self.call("capabilities", {"scope": target, "principal_id": principal}, **options)

    def directory(self, target, **options):
        return self.call("directory", {"scope": target, "limit": 100, "offset": 0}, **options)

    def test_inheritance_restart_and_live_revocation(self):
        group = self.edit("groups", self.section, "Writers")
        self.member(self.section, group, self.editor)
        self.grant(self.section, group, "edit_own", "group")
        self.grant(self.whole, self.editor, "preview")
        self.grant(self.leaf, self.editor, "review")
        self.assertEqual(self.caps(self.leaf, self.editor, server=self.start_server()),
                         {"actions": ["edit_own", "preview", "review"],
                          "inherited": ["edit_own", "preview"], "can_edit": True})
        listing = self.directory(self.section)
        self.assertEqual(listing["groups"], [{"id": group, "name": "Writers"}])
        self.assertEqual(listing["members"], [{"group_id": group, "principal_id": self.editor}])
        self.assertEqual(listing["grants"], [{"subject": "group", "id": group, "action": "edit_own"}])
        self.assertNotIn(self.foreign, [p["id"] for p in listing["principals"]])
        self.edit("groups", self.section, group, add=False, status=409)
        self.member(self.section, group, self.editor, add=False)
        self.assertFalse(self.caps(self.leaf, self.editor)["can_edit"])
        self.grant(self.section, group, "edit_own", "group", add=False)
        self.edit("groups", self.section, group, add=False)
        self.grant(self.whole, self.editor, "preview", add=False)
        self.assertEqual(self.caps(self.leaf, self.editor)["actions"], ["review"])

    def test_no_escalation_or_out_of_scope_delegation(self):
        self.grant(self.section, self.editor, "admin")
        self.grant(self.section, self.editor, "review")
        delegate = {"actor": self.editor}
        deny = dict(delegate, status=403)
        self.directory(self.whole, **deny)
        self.directory(scope("entry", "c"), **deny)
        self.grant(self.section, self.editor, "review", **deny)
        self.grant(self.section, self.reader, "publish", **deny)
        self.grant(self.whole, self.reader, "review", **deny)
        self.grant(self.leaf, self.reader, "review", **delegate)
        self.assertEqual(self.caps(self.leaf, self.reader, **delegate)["actions"], ["review"])
        group = self.edit("groups", self.section, "Team", **delegate)
        self.member(self.section, group, self.editor, **deny)
        self.grant(self.section, group, "publish", "group", **deny)
        self.grant(self.section, group, "publish", "group")
        self.member(self.section, group, self.reader, **deny)
        self.member(self.leaf, group, self.reader, actor=self.editor, status=404)
        self.member(self.section, group, self.editor)
        self.grant(self.section, group, "review", "group", **deny)
        self.grant(self.section, self.editor, "admin", add=False)
        self.directory(self.leaf, **deny)
        self.grant(self.leaf, self.reader, "review", add=False, **deny)

    def test_last_human_admin_and_bootstrap(self):
        self.bootstrap(self.editor, 1)
        bot = self.cli("identity", "provision", "--space", self.other,
                       "--kind", "service", "--name", "Bot")
        self.bootstrap(bot, 1, self.other)
        self.bootstrap(self.foreign, space=self.other)
        self.grant(self.whole, self.service, "admin")
        self.assertEqual(self.grant(self.whole, self.user, "admin", add=False, status=409), "last_admin")
        self.cli("identity", "disable", "--space", self.space, "--principal", self.user, status=1)
        group = self.edit("groups", self.whole, "Administrators")
        self.grant(self.whole, group, "admin", "group")
        self.member(self.whole, group, self.editor)
        self.grant(self.whole, self.user, "admin", add=False)
        self.directory(self.whole, status=403)
        for op in [lambda: self.member(self.whole, group, self.editor, add=False, actor=self.editor, status=409),
                   lambda: self.grant(self.whole, group, "admin", "group", add=False, actor=self.editor, status=409)]:
            self.assertEqual(op(), "last_admin")
        self.cli("identity", "disable", "--space", self.space, "--principal", self.editor, status=1)
        self.assertEqual(self.directory(self.whole, actor=self.editor)["version"], self.version)

    def test_folder_group_delegation_and_reused_ids_in_another_space(self):
        folder = scope("folder", "f")
        self.grant(folder, self.editor, "admin")
        self.grant(folder, self.editor, "media")
        group = self.edit("groups", folder, "Photos", actor=self.editor)
        self.grant(folder, group, "media", "group", actor=self.editor)
        self.member(folder, group, self.reader, actor=self.editor)
        self.assertEqual(self.caps(scope("folder", "g"), self.reader)["actions"], ["media"])
        self.grant(scope("folder", "h"), self.reader, "media", actor=self.editor, status=403)
        self.member(folder, group, self.foreign, actor=self.editor, status=404)
        with sqlite3.connect(self.db) as db:
            db.execute("INSERT INTO principals(space_id,id,kind,name) VALUES (?,?,'user','Twin')",
                       (self.other, self.reader))
        issued = json.loads(self.cli("identity", "issue", "--space", self.other, "--principal",
                                     self.reader, "--scope", "manage", "--ttl", "300"))
        self.tokens["twin"] = issued["token"]
        self.secrets.append(issued["token"])
        self.assertEqual(self.caps(scope("folder", "g"), self.reader, actor="twin")["actions"], [])
        self.assertEqual(self.call("targets", {"action": "media", "kind": "folder",
                                               "limit": 10, "offset": 0}, "twin"), [])

    def test_placement_needs_rights_on_both_ends(self):
        placement = {"source_id": "d", "destination_id": "c"}
        self.grant(scope("entry", "c"), self.editor, "create")
        self.grant(scope("entry", "c"), self.editor, "move")
        self.assertIs(self.call("can-move", placement, self.editor), False)
        self.grant(self.section, self.editor, "move")
        self.assertIs(self.call("can-move", placement, self.editor), True)
        self.grant(scope("entry", "c"), self.editor, "move", add=False)
        self.assertIs(self.call("can-move", placement, self.editor), False)

    def test_filtered_pages_and_folders(self):
        self.grant(self.section, self.editor, "view_draft")
        self.grant(self.leaf, self.editor, "view_draft")
        self.grant(scope("folder", "f"), self.editor, "media")
        for offset, expected in enumerate([["b"], ["d"], []]):
            page = {"action": "view_draft", "kind": "entry", "limit": 1, "offset": offset}
            self.assertEqual(self.call("targets", page, self.editor), expected)
        self.assertEqual(self.call("targets", {"action": "media", "kind": "folder",
                                               "limit": 10, "offset": 0}, self.editor), ["f", "g"])
        self.assertEqual(self.caps(scope("folder", "g"), self.editor)["inherited"], ["media"])
        self.assertEqual(self.caps(scope("folder", "h"), self.editor)["actions"], [])
        self.grant(scope("folder", "g"), self.reader, "review", status=400)
        self.grant(self.section, self.reader, "media", status=400)
        self.call("targets", {"action": "admin", "kind": "entry", "limit": 101, "offset": 0}, status=400)

    def test_authorization_validation_and_stale_changes(self):
        self.tokens["limited"] = self.issue(self.user, "identity")["token"]
        for route in ["directory", "capabilities", "targets", "can-move", "members", "groups", "grants"]:
            self.call(route, {}, "anonymous", 401)
            self.call(route, {}, "limited", 403)
            self.call(route, {}, status=400)
        self.caps(self.section, self.user, actor=self.reader, status=403)
        self.directory(scope("space", self.other), status=403)
        self.grant(self.whole, self.foreign, "admin", status=404)
        self.grant(self.section, self.editor, "unknown", status=400)
        self.edit("groups", self.section, " bad", status=400)
        self.grant(self.section, self.reader, "review")
        self.grant(self.section, self.reader, "publish", version=1, status=409)
        self.grant(self.section, self.reader, "review", status=409)
        self.assertEqual(self.directory(self.section)["version"], self.version)
        self.assertEqual(self.caps(self.section, self.reader)["actions"], ["review"])

    def test_space_list_is_bound_to_the_active_credential(self):
        def spaces(token):
            return self.server.request("GET", "/v1/manage/spaces",
                                       headers={"Authorization": "Bearer " + token})

        other = self.issue(self.foreign, space=self.other)
        for token, space in [(self.tokens[self.user], self.space), (other["token"], self.other)]:
            reply = spaces(token)
            self.assertEqual(reply.status, 200)
            self.assertEqual(reply.headers["Cache-Control"], "no-store")
            self.assertEqual(reply.json(), [space])
        self.assertEqual(spaces(self.issue(self.user, "identity")["token"]).status, 403)
        self.cli("identity", "revoke", "--space", self.other, "--credential", other["credential_id"])
        self.denied(spaces(other["token"]))


if __name__ == "__main__":
    unittest.main()
