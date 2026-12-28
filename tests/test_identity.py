"""Use only ephemeral credentials. Avoid printing tokens even on test failure."""

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest

from local_http import BINARY, local_server

ME = "/v1/manage/me"


class IdentityFixture(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.db = self.root / "auth.sqlite3"
        self.env = dict(os.environ, SANGUINE_DB_PATH=str(self.db))
        self.secrets = []
        self.diagnostics = []
        self.cli("migrate")
        self.space = self.create_space()
        self.user = self.provision("user", "Alice")
        self.server = self.start_server()

    def start_server(self):
        manager = local_server(database=self.db)
        server = manager.__enter__()
        self.addCleanup(manager.__exit__, None, None, None)
        self.addCleanup(self.check_logs, server)
        return server

    def check_logs(self, server):
        for token in self.secrets:
            self.assertFalse(token.encode() in server.log.read_bytes())
            self.assertFalse(any(token in line for line in self.diagnostics))
            for path in self.root.glob("auth.sqlite3*"):
                data = path.read_bytes()
                self.assertFalse(token.encode() in data or bytes.fromhex(token) in data)

    def cli(self, *args, status=0):
        result = subprocess.run([BINARY, *args], env=self.env, cwd=self.root,
                                capture_output=True, text=True, timeout=5)
        self.diagnostics.append(result.stderr)
        self.assertEqual(result.returncode, status)
        if status:
            self.assertFalse(result.stdout)
            self.assertTrue(result.stderr)
        else:
            self.assertFalse(result.stderr)
        return result.stdout.strip()

    def create_space(self):
        return self.cli("identity", "create-space", "--locale", "en")

    def provision(self, kind, name, **options):
        return self.cli("identity", "provision", "--space", self.space,
                        "--kind", kind, "--name", name, **options)

    def issue(self, principal, scope="manage", ttl=3600, space=None, status=0):
        result = self.cli("identity", "issue", "--space", space or self.space, "--principal",
                          principal, "--scope", scope, "--ttl", str(ttl), status=status)
        if not status:
            return self.issued(result, space)

    def issued(self, result, space=None):
        data = json.loads(result)
        token = data["token"]
        self.secrets.append(token)
        self.assertEqual(set(data), {"token", "credential_id", "expires_ms"})
        self.assertTrue(len(token) == 64 and result.count(token) == 1)
        with sqlite3.connect(self.db) as db:
            row = db.execute("SELECT digest FROM credentials WHERE space_id=? AND id=?",
                             (space or self.space, data["credential_id"])).fetchone()
            self.assertTrue(row[0] == hashlib.sha256(token.encode()).hexdigest())
        return data

    def get(self, token, server=None):
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        return (server or self.server).request("GET", ME, headers=headers)

    def denied(self, reply):
        self.assertEqual(reply.status, 401)
        self.assertEqual(reply.headers["WWW-Authenticate"], "Bearer")
        self.assertEqual(reply.json(), {"error": {"code": "unauthorized", "path": ""}})


class Identity(IdentityFixture):
    def test_only_one_bearer_header_authenticates(self):
        item = self.issue(self.user)
        token = item["token"]
        for value in [None, self.user, item["credential_id"], self.space, "0" * 64,
                      hashlib.sha256(token.encode()).hexdigest()]:
            self.denied(self.get(value))
        self.denied(self.server.request("GET", ME + "?token=" + token,
                    headers={"X-Principal-ID": self.user, "Authorization": "Basic " + token}))
        head = b"GET /v1/manage/me HTTP/1.1\r\nHost: localhost\r\n"
        auth = b"Authorization: Bearer " + token.encode() + b"\r\n"
        self.denied(self.server.raw(head + auth + b"aUtHoRiZaTiOn: invalid\r\n\r\n"))

    def test_current_identity_and_restart(self):
        service = self.provision("service", "Publisher")
        item = self.issue(service, "identity")
        for server in [self.server, self.start_server()]:
            headers = {"Authorization": "bEaReR  " + item["token"], "X-Space-ID": "other",
                       "X-Principal-ID": self.user}
            reply = server.request("GET", ME, headers=headers)
            self.assertEqual(reply.status, 200)
            self.assertEqual(reply.headers["Cache-Control"], "no-store")
            self.assertTrue(reply.json() == {
                "space_id": self.space, "principal_id": service, "kind": "service",
                "name": "Publisher", "credential_id": item["credential_id"],
                "scope": "identity", "expires_ms": item["expires_ms"],
            })
            head = server.request("HEAD", ME, headers=headers)
            self.assertEqual((head.status, head.body), (200, b""))
            self.assertEqual(server.request("HEAD", ME).status, 401)
            self.assertEqual(server.request("POST", ME, headers=headers).status, 405)

    def test_rotate_revoke_and_disable_without_restart(self):
        first = self.issue(self.user)
        second = self.issue(self.user)
        rotate = ["identity", "rotate", "--space", self.space, "--credential",
                  first["credential_id"], "--ttl"]
        self.cli(*rotate, "0", status=2)
        self.assertEqual(self.get(first["token"]).status, 200)
        replacement = self.issued(self.cli(*rotate, "300"))
        self.assertTrue(first["token"] != replacement["token"])
        self.assertNotEqual(first["credential_id"], replacement["credential_id"])
        self.denied(self.get(first["token"]))
        self.cli(*rotate, "300", status=1)
        current = self.get(replacement["token"]).json()
        self.assertEqual((current["scope"], current["principal_id"]), ("manage", self.user))
        self.cli("identity", "revoke", "--space", self.space,
                 "--credential", replacement["credential_id"])
        self.denied(self.get(replacement["token"]))
        self.assertEqual(self.get(second["token"]).status, 200)
        third = self.issue(self.user, "identity")
        self.cli("identity", "disable", "--space", self.space, "--principal", self.user)
        for item in [second, third]:
            self.denied(self.get(item["token"]))
        self.issue(self.user, status=1)
        self.cli("identity", "rotate", "--space", self.space, "--credential",
                 second["credential_id"], "--ttl", "120", status=1)

    def test_space_boundaries_and_validation(self):
        other = self.create_space()
        self.provision("service", "Alice", status=1)
        self.provision("admin", "Bob", status=2)
        self.issue(self.user, "admin", status=2)
        self.issue(self.user, ttl=31536001, status=2)
        self.issue(self.user, space=other, status=1)
        item = self.issue(self.user)
        self.cli("identity", "disable", "--space", other, "--principal", self.user, status=1)
        self.cli("identity", "revoke", "--space", other, "--credential", item["credential_id"], status=1)
        self.cli("identity", "rotate", "--space", other, "--credential", item["credential_id"],
                 "--ttl", "10", status=1)
        self.assertEqual(self.get(item["token"]).json()["space_id"], self.space)

    def test_storage_failure_is_closed_and_does_not_create_a_database(self):
        item = self.issue(self.user)
        self.db.rename(self.root / "backup.sqlite3")
        reply = self.get(item["token"])
        self.assertEqual(reply.status, 500)
        self.assertEqual(reply.json(), {"error": {"code": "internal_error", "path": ""}})
        self.assertFalse(self.db.exists())
        self.assertEqual(self.server.request("GET", "/v1/health").status, 200)

    def test_expiry(self):
        item = self.issue(self.user, ttl=1)
        time.sleep(max(0, item["expires_ms"] / 1000 - time.time()) + 0.02)
        self.denied(self.get(item["token"]))
        self.cli("identity", "rotate", "--space", self.space, "--credential",
                 item["credential_id"], "--ttl", "30", status=1)

    def test_failure_budget(self):
        item = self.issue(self.user)
        for i in range(8):
            self.assertEqual(self.get(item["token"]).status, 200)
            self.denied(self.server.request("GET", ME, headers={"X-Forwarded-For": str(i)}))
        reply = self.get(item["token"])
        self.assertEqual(reply.status, 429)
        self.assertEqual(reply.json()["error"]["code"], "rate_limited")
        self.assertEqual(reply.headers["Retry-After"], "5")
        self.assertEqual(self.server.request("GET", "/v1/health").status, 200)


if __name__ == "__main__":
    unittest.main()
