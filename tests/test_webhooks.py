"""Public cache validators and signed outbox deliveries, with no external network."""
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import secrets
import sqlite3
import subprocess
import threading
import unittest

from local_http import BINARY
from test_delivery import DeliveryCase, DETAIL
from test_delivery_links import embed


class Webhooks(DeliveryCase):
    def setUp(self):
        super().setUp()
        self.secret = secrets.token_hex(32)
        self.received = []
        self.status = 204
        case = self

        class Receiver(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                case.received.append((self.path, self.headers, raw))
                self.send_response(case.status)
                self.send_header("Location", "/never-follow")
                self.end_headers()
                if case.status != 204:
                    self.wfile.write(case.secret.encode())

        srv = HTTPServer(("127.0.0.1", 0), Receiver)
        self.url = f"http://127.0.0.1:{srv.server_port}/purge"
        thread = threading.Thread(target=srv.serve_forever, args=(0.02,))
        thread.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(srv.shutdown)

    def hooks(self, action, *args, status=0, space=None):
        env = dict(os.environ, SANGUINE_DB_PATH=str(self.db), SANGUINE_WEBHOOK_TEST=self.secret)
        result = subprocess.run([BINARY, "webhooks", action, "--space", space or self.space, *args],
                                env=env, capture_output=True, text=True, timeout=10)
        self.assertNotIn(self.secret, result.stderr + result.stdout)
        self.assertEqual(result.returncode, status, result.stderr)
        return result.stdout.strip()

    def enable(self, name="site"):
        self.assertEqual(self.hooks("enable", "--id", name, "--url", self.url, "--allow-loopback",
                                    "--secret-env", "SANGUINE_WEBHOOK_TEST"), "enabled")

    def run_due(self, now, limit=1):
        return int(self.hooks("run", "--allow-loopback", "--now-ms", str(now), "--limit", str(limit)))

    def check_payload(self, n, action, expected):
        path, headers, raw = self.received[n]
        self.assertEqual(path, "/purge")
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertNotIn(self.secret, str(headers) + raw.decode())
        self.assertNotIn(self.secret, self.server.log.read_text())
        self.assertEqual(headers["X-Sanguine-Signature"],
                         "sha256=" + hmac.new(self.secret.encode(), raw, hashlib.sha256).hexdigest())
        obj = json.loads(raw)
        self.assertEqual(set(obj), {"space_id", "event_id", "occurred_at_ms", "action", "entries"})
        self.assertEqual((obj["action"], obj["space_id"]), (action, self.space))
        self.assertCountEqual(obj["entries"], [{"id": i, "path": p} for i, p in expected])
        with sqlite3.connect(self.db) as db:
            row = db.execute("""SELECT occurred_ms FROM audit_events JOIN outbox USING(space_id,event_id)
                                WHERE space_id=? AND event_id=?""", (self.space, obj["event_id"])).fetchone()
            self.assertEqual(row, (obj["occurred_at_ms"],))
            self.assertNotIn(self.secret, "".join(db.iterdump()))
        return obj["event_id"]

    def conditional(self, url, tag, status=304, method="GET", who="delivery"):
        reply = self.server.request(method, url, headers=self.auth(who, {"If-None-Match": tag}))
        self.assertEqual(reply.status, status, reply.body[:100])
        if status in (200, 304):
            self.assertEqual(reply.headers["Cache-Control"], "public, no-cache")
            self.assertEqual(reply.headers["Vary"], "Authorization")
            self.assertRegex(reply.headers["ETag"], '^"[0-9a-f]{64}"$')
            if status == 304:
                self.assertEqual(reply.body, b"")
        else:
            self.assertIsNone(reply.headers["ETag"])
            self.assertEqual(reply.headers["Cache-Control"], "private, no-store")
        return reply

    def test_public_dependencies_and_cache(self):
        tip = self.change(self.create("tip", kind="callout", content={
            "heading": "Note", "body": "Hello", "tone": "info"}))
        middle = self.change(self.create("middle", kind="callout", content={
            "heading": "Note", "body": "Hello", "tone": "info", "related_callouts": [embed(0, tip["id"])]}))
        parent = self.change(self.create("guide", kind="reusable_article", content={
            "title": "Guide", "body": [embed(0, middle["id"])]}))
        self.enable()
        url = DETAIL + parent["id"] + "?expand=2"
        tags = {}
        for route in [url, "/v1/delivery/entries?expand=2", "/v1/delivery/resolve?path=guide&expand=2",
                      "/v1/delivery/search?q=guide"]:
            tags[route] = self.conditional(route, '"old"', 200).headers["ETag"]
            self.assertEqual(self.conditional(route, tags[route]).headers["ETag"], tags[route])
            self.conditional(route, '"old", W/' + tags[route], method="HEAD")
            self.conditional(route, "*")
        self.conditional(url, tags[url], 401, who=None)
        self.conditional(url, tags[url], 403, who="owner")
        draft = self.req("PUT", "/v1/manage/entries/" + tip["id"] + "/draft", {
            "expected_version": tip["version"], "content": {"heading": "Note", "body": "Changed", "tone": "info"}})
        self.assertEqual(draft.status, 200)
        self.conditional(url, tags[url])
        now = 4000000000000
        self.assertEqual(self.run_due(now), 0)
        self.change(draft.json())
        updated = self.conditional(url, tags[url], 200)
        self.assertNotEqual(updated.headers["ETag"], tags[url])
        self.assertEqual(updated.json()["included"][tip["id"]]["content"]["body"], "Changed")
        self.assertEqual(self.run_due(now), 1)
        self.check_payload(0, "entry.published", [(tip["id"], None), (parent["id"], "/guide"),
                                                   (middle["id"], None)])
        self.grant("space", self.space, self.viewer, "view_draft")
        changed = self.conditional(url, updated.headers["ETag"], 200)
        self.assertEqual(updated.body, changed.body)
        self.change(parent, "withdraw")
        self.conditional(url, changed.headers["ETag"], 404)
        self.conditional("/v1/delivery/resolve?path=guide", "*", 404)
        self.assertEqual(self.run_due(now), 1)
        self.check_payload(1, "entry.withdrawn", [(parent["id"], "/guide")])

    def test_rename_uses_live_paths_and_excludes_hidden_or_draft_links(self):
        target = self.change(self.create("old", kind="linked_article", content={"title": "Original"}))
        for slug in ["hidden", "draft", "visible"]:
            source = self.create(slug, kind="linked_article", content={"title": slug, "featured": target["id"]})
            if slug != "draft":
                self.change(source)
            if slug == "hidden":
                self.restrict(source["id"])
        self.enable()
        draft = self.req("PUT", f"/v1/manage/entries/{target['id']}/draft", {
            "expected_version": target["version"], "slug": "new", "content": {"title": "Updated"}}).json()
        live = self.change(draft)
        self.change(live)  # A repeated publish is a no-op.
        self.assertEqual(self.run_due(4000000000000, 10), 1)
        self.check_payload(0, "entry.published", [
            (target["id"], "/old"), (target["id"], "/new"), (source["id"], "/visible")])

    def test_rollback_draft_and_scope(self):
        self.enable()
        self.change(self.create("elsewhere", who="outsider"), who="outsider")
        draft = self.create("rollback")
        with sqlite3.connect(self.db) as db:
            db.execute("""CREATE TRIGGER reject_hook BEFORE INSERT ON webhook_deliveries
                          BEGIN SELECT RAISE(ABORT,'reject'); END""")
        result = self.req("POST", f"/v1/manage/entries/{draft['id']}/publish", {
            "expected_version": draft["version"], "revision_id": draft["draft_revision_id"]})
        self.assertGreaterEqual(result.status, 400)
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM webhook_events").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM audit_events WHERE action='entry.publish' AND space_id=?",
                                        (self.space,)).fetchone()[0], 0)
            db.execute("DROP TRIGGER reject_hook")
        self.conditional(DETAIL + draft["id"], "*", 404)
        self.assertEqual(self.run_due(4000000000000), 0)
        self.assertEqual(self.received, [])

    def test_retry_inspection_and_replay(self):
        self.enable()
        item = self.change(self.create("atlas"))
        self.status = 503
        now = 4000000000000
        for delta, count in [(0, 1), (4999, 0), (5000, 1), (14999, 0), (15000, 1), (99999, 0)]:
            self.assertEqual(self.run_due(now + delta), count)
        self.assertEqual(len(self.received), 3)
        event = self.check_payload(0, "entry.published", [(item["id"], "/atlas")])
        self.assertEqual(json.loads(self.hooks("failed")), [{
            "event_id": event, "destination_id": "site", "attempts": 3,
            "http_status": 503, "failed_at_ms": now + 15000, "diagnostic": "http_error"}])
        self.assertEqual(self.hooks("failed", space=self.other_space), "[]")
        replay = ("replay", "--id", "site", "--event", event)
        self.assertEqual(self.hooks(*replay, space=self.other_space), "false")
        self.assertEqual(self.hooks(*replay), "true")
        self.assertEqual(self.hooks(*replay), "false")
        self.status = 204
        self.assertEqual(self.run_due(now), 1)
        self.assertEqual(self.hooks(*replay), "false")
        self.assertEqual(self.hooks("failed"), "[]")
        self.assertEqual([r[2] for r in self.received], [self.received[0][2]] * 4)

    def test_transport_and_destinations(self):
        for url in [self.url, "http://example.invalid/", "https://127.0.0.1/", "https://10.0.0.1/",
                    "https://169.254.169.254/", "https://[::1]/", "https://user@example.invalid/"]:
            self.hooks("enable", "--id", "bad", "--url", url, "--secret-env", "SANGUINE_WEBHOOK_TEST", status=2)
        self.hooks("run", "--remote", "--now-ms", "5", status=2)
        self.hooks("run", "--allow-loopback", "--limit", "101", status=2)
        self.enable()
        self.enable("two")
        self.change(self.create("guide"))
        self.hooks("disable", "--id", "two")
        self.status = 307
        self.assertEqual(self.run_due(4000000000000, 10), 1)
        self.assertEqual(len(self.received), 1)
        failure, = json.loads(self.hooks("failed"))
        self.assertEqual((failure["http_status"], failure["diagnostic"]), (307, "redirect_rejected"))
        self.assertEqual(self.run_due(4000001000000), 0)
        self.enable("two")
        self.status = 200
        self.assertEqual(self.run_due(4000001000000), 1)
        self.assertEqual(self.received[0][2], self.received[1][2])


if __name__ == "__main__":
    unittest.main()
