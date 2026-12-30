import json
from pathlib import Path
import time
import unittest
import uuid

from local_http import local_server

CONTRACT = json.loads((Path(__file__).resolve().parents[1] / "docs/openapi.json").read_text())
HEALTH = "/v1/health"
GET = CONTRACT["paths"][HEALTH]["get"]
HEALTHY = GET["responses"]["200"]["content"]["application/json"]["example"]
ERROR = CONTRACT["components"]["schemas"]["Failure"]["properties"]["error"]
STATUS = ERROR["properties"]["code"]["x-http-status"]
JSON = {"Content-Type": "application/json"}
HEAD = b"GET /v1/health HTTP/1.1\r\nHost: localhost\r\n"


class Transport(unittest.TestCase):
    def setUp(self):
        manager = local_server(limit=32, timeout_ms=250)
        self.server = manager.__enter__()
        self.addCleanup(manager.__exit__, None, None, None)
        self.ids = set()

    def check(self, reply, status=200, code=None):
        self.assertEqual(reply.status, status)
        self.assertEqual(reply.headers.get_content_type(), "application/json")
        self.assertEqual(reply.headers["Cache-Control"], "no-store" if reply.status == 200 else "private, no-store")
        self.assertEqual(reply.headers["Connection"], "close")
        self.assertFalse(any(k.lower().startswith("access-control-") for k in reply.headers))
        request_id = reply.headers["X-Request-ID"]
        self.assertEqual(uuid.UUID(request_id).version, 4)
        self.assertNotIn(request_id, self.ids)
        self.ids.add(request_id)
        if code:
            self.assertEqual(STATUS[code], status)
        expected = {"error": {"code": code, "path": ""}} if code else HEALTHY
        self.assertEqual(reply.json(), expected)
        self.assertIn(f"request_id={request_id} status={status}\n", self.server.log.read_text())

    def test_routes(self):
        send = self.server.request
        self.check(send("GET", HEALTH))
        self.check(send("GET", HEALTH + "?probe=1"))
        head = send("HEAD", HEALTH)
        self.assertEqual((head.status, head.body), (200, b""))
        self.assertEqual(int(head.headers["Content-Length"]), len(b'{"status":"ok"}'))
        for method in ["POST", "OPTIONS", "DELETE"]:
            reply = send(method, HEALTH)
            self.check(reply, 405, "method_not_allowed")
            self.assertEqual(reply.headers["Allow"], "GET, HEAD")
        for path in ["/", "/v1/manage", "/v1/delivery", "/v2/health", HEALTH + "/"]:
            self.check(send("GET", path), 404, "not_found")
        self.assertFalse(self.server.db.exists())

    def test_no_cors_or_request_material_in_logs(self):
        send = self.server.request
        for method in ["GET", "OPTIONS"]:
            self.check(send(method, HEALTH, headers={"Origin": "https://example.invalid"}),
                       403, "origin_denied")
        self.check(send("GET", HEALTH + "?key=sensitive", b'{"value":"<html>sensitive"}',
                        {**JSON, "X-Request-ID": "sensitive", "Authorization": "Bearer sensitive"}),
                   400, "unexpected_body")
        self.check(send("GET", "/sensitive"), 404, "not_found")
        lines = self.server.log.read_text().splitlines()
        self.assertEqual(len(lines), 1 + len(self.ids))
        self.assertEqual(lines[0], f"listening http://127.0.0.1:{self.server.port}")
        for line in lines[1:]:
            self.assertRegex(line, r"^request_id=[0-9a-f-]{36} status=[0-9]{3}$")

    def test_payloads(self):
        send = self.server.request
        for body, code in [(b'"\xff"', "invalid_utf8"), (b"{", "malformed_json"),
                           (b"[] true", "malformed_json"), (b" ", "malformed_json"),
                           (b"[" * 32, "malformed_json"), (b"{}", "unexpected_body")]:
            self.check(send("GET", HEALTH, body, JSON), 400, code)
        for headers in [{}, {"Content-Type": "text/plain"}, {"Content-Type": "application/jsonp"},
                        {**JSON, "Content-Encoding": "gzip"}]:
            self.check(send("GET", HEALTH, b"{}", headers), 415, "unsupported_media_type")
        self.check(send("GET", HEALTH, b"x" * 33, JSON), 413, "body_too_large")
        self.check(self.server.raw(HEAD + b"Content-Length: 33\r\n\r\n"), 413, "body_too_large")
        self.check(send("GET", HEALTH))

    def test_chunked_and_framing(self):
        chunks = HEAD + b"Transfer-Encoding: chunked\r\nContent-Type: application/json\r\n"
        self.check(self.server.raw(chunks + b"\r\n0\r\n\r\n"))
        self.check(self.server.raw(chunks + b"\r\n1\r\n{\r\n1\r\n}\r\n0\r\n\r\n"),
                   400, "unexpected_body")
        self.check(self.server.raw(chunks + b"\r\n21\r\n" + b"x" * 33 + b"\r\n0\r\n\r\n"),
                   413, "body_too_large")
        self.check(self.server.raw(chunks + b"Content-Length: 2\r\n\r\n{}"), 400, "bad_request")
        self.check(self.server.raw(HEAD + b"X: " + b"a" * 8192 + b"\r\n\r\n"), 431, "headers_too_large")

    def test_protocol_errors(self):
        for request, status, code in [
            (HEAD + b"Expect: other\r\n\r\n", 417, "expectation_failed"),
            (b"FETCH / HTTP/1.1\r\nHost: localhost\r\n\r\n", 501, "not_implemented"),
            (b"GET / HTTP/3.0\r\nHost: localhost\r\n\r\n", 505, "unsupported_http_version"),
            (b"GET /" + b"a" * 8192 + b" HTTP/1.1\r\n\r\n", 414, "target_too_long"),
        ]:
            self.check(self.server.raw(request), status, code)

    def test_read_deadline_and_recovery(self):
        for data in [HEAD, HEAD + b"Content-Length: 5\r\n\r\n{"]:
            start = time.monotonic()
            self.check(self.server.raw(data), 408, "request_timeout")
            self.assertTrue(0.15 <= time.monotonic() - start < 2)
            self.check(self.server.request("GET", HEALTH))

    def test_ipv6(self):
        with local_server(ipv6=True) as server:
            self.assertEqual(server.request("GET", HEALTH).json(), {"status": "ok"})


if __name__ == "__main__":
    unittest.main()
