#!/usr/bin/env python3
"""Reproducible end-to-end local acceptance runner for the complete Sanguine stack.

Starts from a fresh disposable temporary directory with zero pre-existing state and
verifies:
  - Blood CLI + loopback HTTP server (`./sanguine serve`) + SQLite + Blood workers
  - Production browser admin build (`admin/dist/`) behind a same-origin `/v1/` proxy
  - Mock external preview frontend (`POST /v1/preview/exchange`) + signed webhook receiver
  - MCP stdio JSON-RPC 2.0 server (`mcp/dist/index.js`)
  - Playwright browser authoring, media focal-crop, preview, multi-stage review,
    Part-anchored discussions, revision diff/restore, edit lease handoff, withdrawal,
    and Space-switch teardown across desktop (1366px) and phone (360px) viewports
  - Strict zero-leakage security invariants, clean restart recovery, backup + verify +
    clean offline restore, and zero leaked temp files or orphan processes on exit.

Usage:
  python3 -B tests/acceptance.py
"""

import base64
import hashlib
import hmac
import html
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import zlib


REPO_ROOT = Path(__file__).resolve().parent.parent
BINARY = Path(os.environ.get("SANGUINE_BINARY", str(REPO_ROOT / "sanguine"))).resolve()
ADMIN_DIST = REPO_ROOT / "admin" / "dist"
MCP_ENTRY = REPO_ROOT / "mcp" / "dist" / "index.js"
BROWSER_DRIVER = REPO_ROOT / "tests" / "acceptance_browser.mjs"


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def allocate_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def make_three_band_png(width: int = 600, height: int = 240) -> bytes:
    """Create a valid RGB PNG with three vertical bands: red | green | blue."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    third = width // 3
    row = bytearray([0])
    for x in range(width):
        if x < third:
            row.extend((240, 20, 20))
        elif x < 2 * third:
            row.extend((20, 220, 40))
        else:
            row.extend((20, 40, 250))
    raw = bytes(row) * height
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, level=6))
        + chunk(b"IEND", b"")
    )


def make_solid_png(width: int = 32, height: int = 32, rgb=(180, 60, 120)) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    row = bytes([0]) + bytes(rgb) * width
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(row * height, level=6))
        + chunk(b"IEND", b"")
    )


def http_request(host: str, port: int, method: str, path: str, body=None, headers=None, timeout: float = 10.0):
    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        resp = conn.getresponse()
        return resp.status, resp.headers, resp.read()
    finally:
        conn.close()


def api_json(host: str, port: int, method: str, path: str, token: str | None = None,
             body=None, extra_headers=None, expect: int | tuple[int, ...] = 200):
    headers = {"Accept": "application/json"}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    raw = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        raw = json.dumps(body).encode("utf-8")
    if extra_headers:
        headers.update(extra_headers)
    status, resp_headers, resp_body = http_request(host, port, method, path, body=raw, headers=headers)
    allowed = (expect,) if isinstance(expect, int) else expect
    if status not in allowed:
        raise AssertionError(
            f"{method} {path} returned {status} (expected {allowed}): {resp_body.decode('utf-8', 'replace')[:400]}"
        )
    data = json.loads(resp_body.decode("utf-8")) if resp_body else None
    return status, resp_headers, data


class ManagedProcess:
    """Tracks a subprocess and guarantees termination and reaping."""

    def __init__(self, proc: subprocess.Popen, name: str):
        self.proc = proc
        self.name = name

    def stop(self, timeout: float = 5.0):
        if self.proc.poll() is not None:
            return
        self.proc.terminate()
        try:
            self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=timeout)


class SanguineServer:
    """Manages a disposable `./sanguine serve` process with clean restart support."""

    def __init__(self, workdir: Path, db: Path, media_dir: Path, extra_env: dict[str, str]):
        self.workdir = workdir
        self.db = db
        self.media_dir = media_dir
        self.extra_env = dict(extra_env)
        self.port = allocate_port()
        self.host = "127.0.0.1"
        self.log_path = workdir / f"server-{self.port}.stderr.log"
        self._proc: subprocess.Popen | None = None
        self._log_fh = None
        self.all_logs: list[str] = []

    @property
    def listen(self) -> str:
        return f"{self.host}:{self.port}"

    def start(self):
        if self._proc is not None and self._proc.poll() is None:
            raise RuntimeError("server already running")
        env = dict(
            os.environ,
            SANGUINE_LISTEN=self.listen,
            SANGUINE_DB_PATH=str(self.db),
            SANGUINE_MEDIA_DIR=str(self.media_dir),
            SANGUINE_REQUEST_TIMEOUT_MS="10000",
        )
        env.update(self.extra_env)
        self.log_path.write_bytes(b"")
        self._log_fh = self.log_path.open("wb")
        self._proc = subprocess.Popen(
            [str(BINARY), "serve"],
            cwd=self.workdir,
            env=env,
            stdout=subprocess.PIPE,
            stderr=self._log_fh,
        )
        deadline = time.monotonic() + 8.0
        needle = f"listening http://{self.listen}\n"
        while needle not in self.log_path.read_text("utf-8", "replace"):
            if self._proc.poll() is not None or time.monotonic() >= deadline:
                stderr_text = self.log_path.read_text("utf-8", "replace")
                raise RuntimeError(f"sanguine serve failed to start on {self.listen}:\n{stderr_text}")
            time.sleep(0.02)

    def stop(self):
        if self._proc is None:
            return
        proc = self._proc
        self._proc = None
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    out, _ = proc.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    out, _ = proc.communicate(timeout=5)
                    raise RuntimeError("sanguine serve did not exit cleanly on SIGTERM")
            else:
                out, _ = proc.communicate(timeout=2)
            if out:
                raise AssertionError(f"unexpected stdout from sanguine serve: {out!r}")
        finally:
            if self._log_fh is not None:
                self._log_fh.close()
                self._log_fh = None
            if self.log_path.exists():
                self.all_logs.append(self.log_path.read_text("utf-8", "replace"))

    def restart(self):
        self.stop()
        self.start()

    @property
    def is_running(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def combined_logs(self) -> str:
        chunks = list(self.all_logs)
        if self.log_path.exists():
            chunks.append(self.log_path.read_text("utf-8", "replace"))
        return "\n".join(chunks)


class AdminStaticProxyServer:
    """Serves production `admin/dist/` at `/admin/` and proxies `/v1/` same-origin to Blood."""

    def __init__(self, dist_dir: Path, get_api_addr):
        self.dist_dir = dist_dir.resolve()
        self.get_api_addr = get_api_addr
        self.port = allocate_port()
        self.host = "127.0.0.1"
        proxy_self = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format, *args):
                pass

            def _proxy(self):
                self.close_connection = True
                api_host, api_port = proxy_self.get_api_addr()
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length) if length > 0 else None

                out_headers = {}
                expected_host = f"127.0.0.1:{proxy_self.port}"
                expected_origin = f"http://{expected_host}"
                req_host = self.headers.get("Host")
                req_origin = self.headers.get("Origin")

                for key, value in self.headers.items():
                    low = key.lower()
                    if low in ("host", "connection", "keep-alive", "transfer-encoding"):
                        continue
                    if low == "origin":
                        # Mirror admin/vite.config.ts: strip Origin ONLY for verified same-origin listener.
                        if req_host == expected_host and req_origin == expected_origin:
                            continue
                    out_headers[key] = value
                out_headers["Host"] = f"{api_host}:{api_port}"
                out_headers["Connection"] = "close"

                conn = http.client.HTTPConnection(api_host, api_port, timeout=15)
                try:
                    conn.request(self.command, self.path, body=body, headers=out_headers)
                    resp = conn.getresponse()
                    resp_body = resp.read()
                    self.send_response(resp.status, resp.reason)
                    for k, v in resp.getheaders():
                        if k.lower() in ("transfer-encoding", "connection", "content-length"):
                            continue
                        self.send_header(k, v)
                    self.send_header("Content-Length", str(len(resp_body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    if self.command != "HEAD" and resp_body:
                        self.wfile.write(resp_body)
                finally:
                    conn.close()

            def _serve_static(self):
                self.close_connection = True
                parsed = urllib.parse.urlsplit(self.path)
                req_path = parsed.path
                if req_path == "/admin":
                    self.send_response(302)
                    self.send_header("Location", "/admin/")
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return
                if not req_path.startswith("/admin/"):
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return

                rel = urllib.parse.unquote(req_path[len("/admin/"):])
                candidate = (proxy_self.dist_dir / rel).resolve() if rel else (proxy_self.dist_dir / "index.html")
                if (
                    candidate.is_relative_to(proxy_self.dist_dir)
                    and candidate.is_file()
                ):
                    target = candidate
                else:
                    target = proxy_self.dist_dir / "index.html"

                data = target.read_bytes()
                ctype, _ = mimetypes.guess_type(str(target))
                if target.suffix == ".js" or target.suffix == ".mjs":
                    ctype = "application/javascript; charset=utf-8"
                elif target.suffix == ".css":
                    ctype = "text/css; charset=utf-8"
                elif target.suffix == ".svg":
                    ctype = "image/svg+xml"
                elif target.suffix == ".html":
                    ctype = "text/html; charset=utf-8"
                elif not ctype:
                    ctype = "application/octet-stream"

                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("X-Frame-Options", "DENY")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Referrer-Policy", "no-referrer")
                self.send_header("Connection", "close")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)

            def _dispatch(self):
                if self.path == "/v1" or self.path.startswith("/v1/") or self.path.startswith("/v1?"):
                    self._proxy()
                elif self.command in ("GET", "HEAD"):
                    self._serve_static()
                else:
                    self.send_response(405)
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()

            do_GET = _dispatch
            do_HEAD = _dispatch
            do_POST = _dispatch
            do_PUT = _dispatch
            do_PATCH = _dispatch
            do_DELETE = _dispatch

        self._server = ThreadingHTTPServer((self.host, self.port), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, args=(0.05,), daemon=True)

    @property
    def origin(self) -> str:
        return f"http://{self.host}:{self.port}"

    def start(self):
        self._thread.start()

    def stop(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class MockFrontendAndWebhookServer:
    """Mock external preview frontend (POST /preview/*) + signed webhook receiver (POST /webhooks/*)."""

    def __init__(self, get_api_addr, tracked_user_tokens: list[str]):
        self.get_api_addr = get_api_addr
        self.tracked_user_tokens = tracked_user_tokens
        self.preview_tokens: dict[str, str] = {}
        self.webhook_secrets: dict[str, str] = {}
        self.preview_posts: list[dict] = []
        self.webhook_events: list[dict] = []
        self.lock = threading.Lock()
        self.port = allocate_port()
        self.host = "127.0.0.1"
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format, *args):
                pass

            def do_POST(self):
                self.close_connection = True
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                path = urllib.parse.urlsplit(self.path).path

                if path in owner.preview_tokens:
                    body_text = raw.decode("utf-8", "replace")
                    parsed = urllib.parse.parse_qs(body_text, keep_blank_values=True)
                    secret = (parsed.get("secret") or [""])[0]
                    headers_blob = json.dumps(dict(self.headers.items()))
                    leaked_user_token = any(
                        tok and (tok in headers_blob or tok in body_text)
                        for tok in owner.tracked_user_tokens
                    )
                    clean = (
                        self.headers.get("Authorization") is None
                        and self.headers.get("Referer") is None
                        and not leaked_user_token
                        and self.headers.get("Content-Type", "").startswith("application/x-www-form-urlencoded")
                        and body_text == f"secret={secret}"
                    )
                    api_host, api_port = owner.get_api_addr()
                    ex_status, ex_headers, ex_body = http_request(
                        api_host,
                        api_port,
                        "POST",
                        "/v1/preview/exchange",
                        body=json.dumps({"secret": secret}).encode("utf-8"),
                        headers={
                            "Authorization": f"Bearer {owner.preview_tokens[path]}",
                            "Content-Type": "application/json",
                        },
                    )
                    with owner.lock:
                        owner.preview_posts.append({
                            "path": path,
                            "clean": clean,
                            "status": ex_status,
                            "cache_control": ex_headers.get("Cache-Control"),
                        })
                    if ex_status == 200:
                        doc = json.loads(ex_body.decode("utf-8"))
                        title = html.escape(str(doc.get("title", "")))
                        locale = html.escape(str(doc.get("resolved_locale", doc.get("locale", ""))))
                        page_html = (
                            f"<!doctype html><html><body data-preview-status=\"200\">"
                            f"<h1>{title}</h1><p>locale:{locale}</p></body></html>"
                        ).encode("utf-8")
                    else:
                        page_html = (
                            f"<!doctype html><html><body data-preview-status=\"{ex_status}\">"
                            f"<p>Preview unavailable</p></body></html>"
                        ).encode("utf-8")
                    self.send_response(ex_status)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Cache-Control", "private, no-store")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.send_header("Content-Length", str(len(page_html)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(page_html)
                    return

                if path in owner.webhook_secrets:
                    sig_secret = owner.webhook_secrets[path]
                    expected_sig = "sha256=" + hmac.new(sig_secret.encode("utf-8"), raw, hashlib.sha256).hexdigest()
                    actual_sig = self.headers.get("X-Sanguine-Signature", "")
                    raw_text = raw.decode("utf-8", "replace")
                    hdr_text = json.dumps(dict(self.headers.items()))
                    secret_leaked = (sig_secret in raw_text) or (sig_secret in hdr_text)
                    with owner.lock:
                        owner.webhook_events.append({
                            "path": path,
                            "signature_valid": hmac.compare_digest(actual_sig, expected_sig),
                            "content_type": self.headers.get("Content-Type"),
                            "secret_leaked": secret_leaked,
                            "payload": json.loads(raw_text),
                            "raw": raw,
                        })
                    self.send_response(204)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return

                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()

        self._server = ThreadingHTTPServer((self.host, self.port), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, args=(0.05,), daemon=True)

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def start(self):
        self._thread.start()

    def stop(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class StdioMcpClient:
    """Minimal JSON-RPC 2.0 client over stdio for `node mcp/dist/index.js`."""

    def __init__(self, api_url: str, manage_token: str, delivery_token: str, preview_token: str, secrets_to_watch: list[str]):
        self.secrets_to_watch = list(secrets_to_watch)
        self._next_id = 1
        self.stdout_log: list[str] = []
        self.stderr_chunks: list[bytes] = []
        env = dict(
            os.environ,
            SANGUINE_API_URL=api_url,
            SANGUINE_API_TOKEN=manage_token,
            SANGUINE_DELIVERY_TOKEN=delivery_token,
            SANGUINE_PREVIEW_TOKEN=preview_token,
            SANGUINE_REQUEST_TIMEOUT_MS="10000",
        )
        self.proc = subprocess.Popen(
            ["node", str(MCP_ENTRY)],
            cwd=REPO_ROOT,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()

    def _drain_stderr(self):
        assert self.proc.stderr is not None
        while True:
            chunk = self.proc.stderr.read(4096)
            if not chunk:
                break
            self.stderr_chunks.append(chunk)

    def notify(self, method: str, params=None):
        msg = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        assert self.proc.stdin is not None
        self.proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
        self.proc.stdin.flush()

    def request(self, method: str, params=None):
        req_id = self._next_id
        self._next_id += 1
        msg = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            msg["params"] = params
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self.proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f"MCP server closed stdout unexpectedly; stderr={self.stderr_text}")
        decoded = line.decode("utf-8")
        self.stdout_log.append(decoded)
        resp = json.loads(decoded)
        if resp.get("id") != req_id:
            raise AssertionError(f"unexpected JSON-RPC id {resp.get('id')} != {req_id}")
        return resp

    def call_tool(self, name: str, arguments=None):
        resp = self.request("tools/call", {"name": name, "arguments": arguments or {}})
        if "error" in resp:
            return {"rpc_error": resp["error"]}
        result = resp["result"]
        text = result["content"][0]["text"]
        parsed = json.loads(text) if text.startswith("{") or text.startswith("[") else text
        return {"isError": bool(result.get("isError")), "data": parsed, "raw": text}

    @property
    def stderr_text(self) -> str:
        return b"".join(self.stderr_chunks).decode("utf-8", "replace")

    def close(self):
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()
        try:
            rc = self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)
            raise RuntimeError("MCP stdio server did not exit cleanly on stdin EOF")
        self._stderr_thread.join(timeout=2)
        if rc != 0:
            raise AssertionError(f"MCP stdio server exited with code {rc}; stderr={self.stderr_text}")
        combined = "".join(self.stdout_log) + "\n" + self.stderr_text
        for secret in self.secrets_to_watch:
            if secret and secret in combined:
                raise AssertionError("Secret leaked in MCP stdio stdout or stderr")


class BrowserDriver:
    """Client for the persistent Playwright Node driver (`tests/acceptance_browser.mjs`)."""

    def __init__(self):
        self._next_id = 1
        self._broken = False
        self.stderr_lines: list[str] = []
        self.proc = subprocess.Popen(
            ["node", str(BROWSER_DRIVER)],
            cwd=REPO_ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()

    def _drain_stderr(self):
        assert self.proc.stderr is not None
        for raw_line in self.proc.stderr:
            text = raw_line.decode("utf-8", "replace")
            self.stderr_lines.append(text)
            sys.stderr.write(text)
            sys.stderr.flush()

    def call(self, phase: str, params=None):
        req_id = self._next_id
        self._next_id += 1
        assert self.proc.stdin is not None and self.proc.stdout is not None
        payload = json.dumps({"id": req_id, "phase": phase, "params": params or {}}) + "\n"
        self.proc.stdin.write(payload.encode("utf-8"))
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            self._broken = True
            self._stderr_thread.join(timeout=2)
            raise RuntimeError(f"Playwright driver exited unexpectedly during {phase}:\n{''.join(self.stderr_lines)}")
        resp = json.loads(line.decode("utf-8"))
        if not resp.get("ok"):
            self._broken = True
            raise AssertionError(f"Playwright {phase} failed:\n{resp.get('error')}")
        return resp.get("result")

    def close(self):
        if self.proc.poll() is None:
            try:
                if not self._broken:
                    self.call("shutdown")
            finally:
                if self.proc.stdin and not self.proc.stdin.closed:
                    self.proc.stdin.close()
                try:
                    rc = self.proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=5)
                    raise RuntimeError("Playwright driver did not exit cleanly")
                self._stderr_thread.join(timeout=2)
                if rc != 0 and not self._broken:
                    raise AssertionError(f"Playwright driver exited with code {rc}:\n{''.join(self.stderr_lines)}")


def run_cli(*args: str, db: Path | None = None, media_dir: Path | None = None,
            extra_env: dict[str, str] | None = None, expect: int = 0) -> str:
    env = dict(os.environ)
    if db is not None:
        env["SANGUINE_DB_PATH"] = str(db)
    else:
        env.pop("SANGUINE_DB_PATH", None)
    if media_dir is not None:
        env["SANGUINE_MEDIA_DIR"] = str(media_dir)
    else:
        env.pop("SANGUINE_MEDIA_DIR", None)
    if extra_env:
        env.update(extra_env)
    proc = subprocess.run(
        [str(BINARY), *args],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if proc.returncode != expect:
        raise AssertionError(
            f"CLI {args} exited {proc.returncode} (expected {expect})\nstdout={proc.stdout}\nstderr={proc.stderr}"
        )
    return proc.stdout.strip()


def assert_prerequisites():
    missing = []
    if not BINARY.is_file() or not os.access(BINARY, os.X_OK):
        missing.append(f"Blood CLI binary missing at {BINARY} (run `blood build -o ./sanguine`)")
    if not (ADMIN_DIST / "index.html").is_file():
        missing.append(f"Production admin build missing at {ADMIN_DIST} (run `cd admin && npm run build`)")
    if not MCP_ENTRY.is_file():
        missing.append(f"Compiled MCP server missing at {MCP_ENTRY} (run `cd mcp && npm run build`)")
    if not (REPO_ROOT / "admin" / "node_modules" / "playwright").exists():
        missing.append("Playwright missing under admin/node_modules (run `cd admin && npm ci`)")
    if not BROWSER_DRIVER.is_file():
        missing.append(f"Browser driver missing at {BROWSER_DRIVER}")
    if missing:
        raise SystemExit("Acceptance prerequisites not met:\n  - " + "\n  - ".join(missing))


def run_acceptance():
    t0 = time.monotonic()
    assert_prerequisites()

    tmp_root = Path(tempfile.mkdtemp(prefix="sanguine-acceptance-"))
    tracked_servers: list[SanguineServer] = []
    admin_proxy: AdminStaticProxyServer | None = None
    mock_ext: MockFrontendAndWebhookServer | None = None
    browser: BrowserDriver | None = None
    mcp_client: StdioMcpClient | None = None

    all_secrets: list[str] = []
    user_tokens: list[str] = []

    def step(label: str):
        elapsed = time.monotonic() - t0
        print(f"[{elapsed:6.2f}s] {label}", flush=True)

    try:
        db = tmp_root / "live" / "sanguine.sqlite3"
        media_dir = tmp_root / "live" / "media"
        db.parent.mkdir(parents=True)

        # ------------------------------------------------------------------
        # 0. Clean bootstrap, schema migration & two isolated Spaces (alpha, beta)
        # ------------------------------------------------------------------
        step("0. Bootstrap clean disposable SQLite DB and two isolated Spaces (alpha, beta)")
        cfg_out = run_cli("config", db=db, media_dir=media_dir)
        assert f"SANGUINE_DB_PATH={db}" in cfg_out
        mig1 = run_cli("migrate", db=db, media_dir=media_dir)
        mig2 = run_cli("migrate", db=db, media_dir=media_dir)
        status_out = run_cli("status", db=db, media_dir=media_dir)
        assert "state=current" in status_out and mig1 == mig2 == status_out

        space_alpha = run_cli("identity", "create-space", "--locale", "en", db=db)
        space_beta = run_cli("identity", "create-space", "--locale", "en", db=db)
        assert space_alpha != space_beta

        def provision(space: str, kind: str, name: str) -> str:
            return run_cli("identity", "provision", "--space", space, "--kind", kind, "--name", name, db=db)

        def issue(space: str, principal: str, scope: str, target_db: Path = db) -> str:
            data = json.loads(
                run_cli(
                    "identity", "issue",
                    "--space", space,
                    "--principal", principal,
                    "--scope", scope,
                    "--ttl", "3600",
                    db=target_db,
                )
            )
            tok = data["token"]
            all_secrets.append(tok)
            if scope == "manage":
                user_tokens.append(tok)
            return tok

        # Alpha principals
        alpha_admin = provision(space_alpha, "user", "Alice Admin")
        run_cli("identity", "first-admin", "--space", space_alpha, "--principal", alpha_admin, db=db)
        alpha_author = provision(space_alpha, "user", "Remy Author")
        alpha_reviewer = provision(space_alpha, "user", "Rina Reviewer")
        alpha_publisher = provision(space_alpha, "user", "Pia Publisher")
        alpha_delivery_svc = provision(space_alpha, "service", "alpha-delivery")
        alpha_preview_svc = provision(space_alpha, "service", "alpha-preview")

        # Beta principals
        beta_admin = provision(space_beta, "user", "Bea BetaAdmin")
        run_cli("identity", "first-admin", "--space", space_beta, "--principal", beta_admin, db=db)
        beta_delivery_svc = provision(space_beta, "service", "beta-delivery")
        beta_preview_svc = provision(space_beta, "service", "beta-preview")

        tokens = {
            "alpha_admin": issue(space_alpha, alpha_admin, "manage"),
            "alpha_author": issue(space_alpha, alpha_author, "manage"),
            "alpha_reviewer": issue(space_alpha, alpha_reviewer, "manage"),
            "alpha_publisher": issue(space_alpha, alpha_publisher, "manage"),
            "alpha_delivery": issue(space_alpha, alpha_delivery_svc, "delivery"),
            "alpha_preview": issue(space_alpha, alpha_preview_svc, "preview"),
            "beta_admin": issue(space_beta, beta_admin, "manage"),
            "beta_delivery": issue(space_beta, beta_delivery_svc, "delivery"),
            "beta_preview": issue(space_beta, beta_preview_svc, "preview"),
        }

        # Start mock external frontend + webhook receiver
        current_api = ["127.0.0.1", 0]
        mock_ext = MockFrontendAndWebhookServer(lambda: tuple(current_api), user_tokens)
        mock_ext.preview_tokens["/preview/web"] = tokens["alpha_preview"]
        mock_ext.preview_tokens["/preview/beta"] = tokens["beta_preview"]
        webhook_secret_alpha = secrets.token_hex(32)
        webhook_secret_beta = secrets.token_hex(32)
        all_secrets.extend([webhook_secret_alpha, webhook_secret_beta])
        mock_ext.webhook_secrets["/webhooks/alpha"] = webhook_secret_alpha
        mock_ext.webhook_secrets["/webhooks/beta"] = webhook_secret_beta
        mock_ext.start()

        preview_audiences = [
            {
                "space_id": space_alpha,
                "principal_id": alpha_preview_svc,
                "audience": "web",
                "handoff_url": f"{mock_ext.base_url}/preview/web",
            },
            {
                "space_id": space_beta,
                "principal_id": beta_preview_svc,
                "audience": "beta-web",
                "handoff_url": f"{mock_ext.base_url}/preview/beta",
            },
        ]

        # Start Blood API server + production admin/dist/ proxy server
        primary_server = SanguineServer(
            tmp_root / "live",
            db,
            media_dir,
            {"SANGUINE_PREVIEW_AUDIENCES": json.dumps(preview_audiences)},
        )
        tracked_servers.append(primary_server)
        primary_server.start()
        current_api[1] = primary_server.port

        admin_proxy = AdminStaticProxyServer(ADMIN_DIST, lambda: tuple(current_api))
        admin_proxy.start()

        # Verify health, static headers, and foreign Origin denial through proxy
        _, _, health = api_json(admin_proxy.host, admin_proxy.port, "GET", "/v1/health")
        assert health.get("status") == "ok", f"unexpected health: {health}"
        api_json(
            admin_proxy.host, admin_proxy.port, "GET", "/v1/health",
            extra_headers={"Origin": "https://evil.example"},
            expect=403,
        )

        # Configure Space alpha locales (en default, fr -> en, fr-CA -> fr, de disabled)
        api_json(
            primary_server.host, primary_server.port, "PUT", "/v1/manage/locales",
            tokens["alpha_admin"],
            {
                "expected_version": 1,
                "locales": [
                    {"locale_code": "en", "label": "English", "enabled": True, "is_default": True, "fallback_locale_code": None},
                    {"locale_code": "fr", "label": "French", "enabled": True, "is_default": False, "fallback_locale_code": "en"},
                    {"locale_code": "fr-CA", "label": "French (Canada)", "enabled": True, "is_default": False, "fallback_locale_code": "fr"},
                    {"locale_code": "de", "label": "German", "enabled": False, "is_default": False, "fallback_locale_code": None},
                ],
            },
        )

        # Seed Space beta isolated content & media
        _, _, beta_folder = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/folders",
            tokens["beta_admin"], {"name": "BetaMedia"}, expect=201,
        )
        beta_png = make_solid_png(48, 48, (90, 120, 210))
        st, _, b_rel_raw = http_request(
            primary_server.host, primary_server.port, "POST",
            f"/v1/manage/assets?folder_id={beta_folder['id']}&filename=beta-released.png&alt_text=Beta",
            body=beta_png,
            headers={"Authorization": f"Bearer {tokens['beta_admin']}", "Content-Type": "image/png"},
        )
        assert st == 201
        beta_released_asset = json.loads(b_rel_raw)
        api_json(
            primary_server.host, primary_server.port, "PATCH", f"/v1/manage/assets/{beta_released_asset['id']}",
            tokens["beta_admin"], {"version": beta_released_asset["version"], "public_release": True},
        )
        _, _, beta_callout = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["beta_admin"],
            {
                "slug": "beta-callout",
                "title": "Beta Foreign Callout",
                "type_key": "callout",
                "content": {"tone": "warning", "heading": "Beta Only", "body": "BETA_ONLY_CALLOUT"},
            },
            expect=201,
        )
        _, _, beta_pub = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["beta_admin"],
            {
                "slug": "beta-secret-post",
                "title": "Beta Published Secret",
                "type_key": "rich_article",
                "content": {
                    "title": "Beta Published Secret",
                    "cover": beta_released_asset["id"],
                    "body": {"version": 1, "blocks": [{"type": "paragraph", "children": [{"type": "text", "text": "BETA_ONLY_SENTINEL"}]}]},
                },
            },
            expect=201,
        )
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{beta_pub['id']}/publish",
            tokens["beta_admin"], {"expected_version": beta_pub["version"], "revision_id": beta_pub["draft_revision_id"]},
        )
        _, _, beta_draft = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["beta_admin"],
            {"slug": "beta-draft-post", "title": "Beta Draft Only", "type_key": "index", "content": {"title": "BETA_DRAFT_SENTINEL"}},
            expect=201,
        )

        # Seed Space alpha reusable callout + restricted Entry
        _, _, alpha_callout = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["alpha_admin"],
            {
                "slug": "launch-callout",
                "title": "Launch Callout",
                "type_key": "callout",
                "content": {"tone": "promo", "heading": "Launch Week", "body": "Reusable launch banner copy"},
            },
            expect=201,
        )
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{alpha_callout['id']}/publish",
            tokens["alpha_admin"],
            {"expected_version": alpha_callout["version"], "revision_id": alpha_callout["draft_revision_id"]},
        )
        _, _, alpha_restricted = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["alpha_admin"],
            {"slug": "alpha-restricted", "title": "Restricted Launch Memo", "type_key": "index", "content": {"title": "RESTRICTED_MEMO_SENTINEL"}},
            expect=201,
        )
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{alpha_restricted['id']}/publish",
            tokens["alpha_admin"],
            {"expected_version": alpha_restricted["version"], "revision_id": alpha_restricted["draft_revision_id"]},
        )
        with sqlite3.connect(db) as conn:
            conn.execute(
                "UPDATE entries SET restricted=1 WHERE space_id=? AND id=?",
                (space_alpha, alpha_restricted["id"]),
            )
        run_cli("search", "rebuild", "--space", space_alpha, db=db)

        # Enable signed webhooks in both Spaces
        wh_env = {
            "SANGUINE_WEBHOOK_ALPHA": webhook_secret_alpha,
            "SANGUINE_WEBHOOK_BETA": webhook_secret_beta,
        }
        assert run_cli(
            "webhooks", "enable", "--space", space_alpha, "--id", "alpha-site",
            "--url", f"{mock_ext.base_url}/webhooks/alpha", "--allow-loopback",
            "--secret-env", "SANGUINE_WEBHOOK_ALPHA", db=db, extra_env=wh_env,
        ) == "enabled"
        assert run_cli(
            "webhooks", "enable", "--space", space_beta, "--id", "beta-site",
            "--url", f"{mock_ext.base_url}/webhooks/beta", "--allow-loopback",
            "--secret-env", "SANGUINE_WEBHOOK_BETA", db=db, extra_env=wh_env,
        ) == "enabled"

        # ------------------------------------------------------------------
        # 1–3. Browser Phase 1: Sign-in, delegation, media + focal crop, authoring,
        #      nested Composition (360px phone), reusable picker, saved + unsaved preview
        # ------------------------------------------------------------------
        step("1–3. Playwright Phase 1: access delegation, media focal crop, authoring (desktop + 360px), saved & unsaved preview")
        hero_png_bytes = make_three_band_png(600, 240)
        restricted_png_bytes = make_solid_png(64, 64, (220, 140, 20))

        browser = BrowserDriver()
        p1 = browser.call("phase1", {
            "origin": admin_proxy.origin,
            "mockFrontendBase": mock_ext.base_url,
            "adminToken": tokens["alpha_admin"],
            "authorToken": tokens["alpha_author"],
            "authorId": alpha_author,
            "reviewerId": alpha_reviewer,
            "publisherId": alpha_publisher,
            "heroPngBase64": base64.b64encode(hero_png_bytes).decode("ascii"),
            "restrictedPngBase64": base64.b64encode(restricted_png_bytes).decode("ascii"),
            "secrets": all_secrets,
        })
        hero_asset_id = p1["heroAssetId"]
        restricted_asset_id = p1["restrictedAssetId"]
        launch_story_id = p1["launchStoryId"]
        note_part_id = p1["notePartId"]
        launch_guide_id = p1["launchGuideId"]
        mobile_layout_id = p1["mobileLayoutId"]

        # Verify mock frontend preview handoff assertions & zero draft/preview leakage
        assert len(mock_ext.preview_posts) == 4, f"expected 4 preview POSTs (saved, replay, unsaved, reload), got {mock_ext.preview_posts}"
        assert all(post["clean"] for post in mock_ext.preview_posts), f"unclean preview handoff: {mock_ext.preview_posts}"
        assert [post["status"] for post in mock_ext.preview_posts] == [200, 404, 200, 404]
        assert all(post["cache_control"] == "private, no-store" for post in mock_ext.preview_posts)

        # Drafts and unsaved preview candidate must NOT appear in delivery or search!
        api_json(primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_story_id}", tokens["alpha_delivery"], expect=404)
        _, _, pre_search = api_json(primary_server.host, primary_server.port, "GET", "/v1/delivery/search?q=Launch", tokens["alpha_delivery"])
        pre_search_ids = {item["id"] for item in pre_search["items"]}
        assert launch_story_id not in pre_search_ids, f"draft Launch Story leaked into search: {pre_search}"
        assert launch_guide_id not in pre_search_ids, f"draft Launch Guide leaked into search: {pre_search}"
        assert mobile_layout_id not in pre_search_ids, f"draft Mobile Layout leaked into search: {pre_search}"
        _, _, unsaved_search = api_json(primary_server.host, primary_server.port, "GET", "/v1/delivery/search?q=Unsaved", tokens["alpha_delivery"])
        assert unsaved_search["items"] == [], f"unsaved preview leaked into search: {unsaved_search}"
        # Zero webhooks emitted for drafts or previews!
        assert run_cli("webhooks", "run", "--space", space_alpha, "--allow-loopback", "--now-ms", str(now_ms() + 60_000), db=db, extra_env=wh_env) == "0"
        assert len(mock_ext.webhook_events) == 0

        # ------------------------------------------------------------------
        # 4. Multi-stage review policy, submission, Part-anchored discussion,
        #    request changes, revision update, self-approval denial, 2-stage approval
        # ------------------------------------------------------------------
        step("4. Configure 2-stage review policy and run Playwright Phase 2 (review, Part discussion, request changes, 2-stage approval)")
        _, _, review_policy = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/review-policies",
            tokens["alpha_admin"],
            {
                "name": "Two-Stage Editorial Gate",
                "stages": [
                    {"principal_ids": [alpha_reviewer, alpha_admin]},
                    {"principal_ids": [alpha_publisher]},
                ],
            },
            expect=201,
        )
        api_json(
            primary_server.host, primary_server.port, "PUT", "/v1/manage/review-policies/assignments",
            tokens["alpha_admin"],
            {"scope": {"kind": "space", "id": space_alpha}, "policy_id": review_policy["id"]},
        )

        # Confirm direct publish is blocked while unapproved
        _, _, story_pre = api_json(primary_server.host, primary_server.port, "GET", f"/v1/manage/entries/{launch_story_id}", tokens["alpha_publisher"])
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{launch_story_id}/publish",
            tokens["alpha_publisher"],
            {"expected_version": story_pre["version"], "revision_id": story_pre["draft_revision_id"]},
            expect=409,
        )

        p2 = browser.call("phase2", {
            "origin": admin_proxy.origin,
            "authorToken": tokens["alpha_author"],
            "reviewerToken": tokens["alpha_reviewer"],
            "publisherToken": tokens["alpha_publisher"],
            "launchStoryId": launch_story_id,
            "notePartId": note_part_id,
            "secrets": all_secrets,
        })
        assert p2["approvedRevisionId"]

        # Approve launch_guide and mobile_layout through the 2-stage review workflow too
        def approve_two_stage(entry_id: str):
            _, _, e = api_json(primary_server.host, primary_server.port, "GET", f"/v1/manage/entries/{entry_id}", tokens["alpha_admin"])
            _, _, rev = api_json(
                primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{entry_id}/reviews",
                tokens["alpha_admin"],
                {"expected_version": e["version"], "revision_id": e["draft_revision_id"]},
                expect=201,
            )
            # Non-reviewer author gets uniform 404 anti-enumeration; submitter in stage 0 gets 403 self-approval denial!
            api_json(
                primary_server.host, primary_server.port, "POST", f"/v1/manage/reviews/{rev['id']}/approve",
                tokens["alpha_author"], {"expected_version": rev["version"], "stage_index": 0},
                expect=404,
            )
            api_json(
                primary_server.host, primary_server.port, "POST", f"/v1/manage/reviews/{rev['id']}/approve",
                tokens["alpha_admin"], {"expected_version": rev["version"], "stage_index": 0},
                expect=403,
            )
            _, _, stage1 = api_json(
                primary_server.host, primary_server.port, "POST", f"/v1/manage/reviews/{rev['id']}/approve",
                tokens["alpha_reviewer"], {"expected_version": rev["version"], "stage_index": 0},
            )
            api_json(
                primary_server.host, primary_server.port, "POST", f"/v1/manage/reviews/{rev['id']}/approve",
                tokens["alpha_publisher"], {"expected_version": stage1["version"], "stage_index": 1},
            )

        approve_two_stage(launch_guide_id)
        approve_two_stage(mobile_layout_id)

        # ------------------------------------------------------------------
        # 5. Scheduled publication via Blood worker, signed webhooks, delivery,
        #    reference expansion, search, locale fallback, conditional 304, & MCP stdio
        # ------------------------------------------------------------------
        step("5. Scheduled publication via Blood worker, signed webhooks, delivery, expansion, search, locales, 304, & MCP stdio")
        schedule_ts = now_ms()
        for eid in (launch_story_id, launch_guide_id, mobile_layout_id):
            _, _, e = api_json(primary_server.host, primary_server.port, "GET", f"/v1/manage/entries/{eid}", tokens["alpha_publisher"])
            api_json(
                primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{eid}/schedules",
                tokens["alpha_publisher"],
                {"expected_version": e["version"], "publish_at_ms": schedule_ts},
                expect=201,
            )

        executed_count = int(
            run_cli("jobs", "run-schedules", "--space", space_alpha, db=db)
        )
        assert executed_count == 3, f"expected 3 scheduled publications executed, got {executed_count}"

        # Create, approve, and publish French translation of Launch Story
        _, _, story_live = api_json(primary_server.host, primary_server.port, "GET", f"/v1/manage/entries/{launch_story_id}", tokens["alpha_author"])
        _, _, story_fr = api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{launch_story_id}/translations",
            tokens["alpha_author"], {"expected_version": story_live["version"], "locale_code": "fr"},
            expect=201,
        )
        fr_content = dict(story_fr["content"])
        fr_content["title"] = "Histoire de Lancement"
        fr_content["body"] = {
            "version": 1,
            "blocks": [{"type": "paragraph", "children": [{"type": "text", "text": "Texte francais publie pour le lancement."}]}],
        }
        _, _, story_fr = api_json(
            primary_server.host, primary_server.port, "PUT", f"/v1/manage/entries/{story_fr['id']}/draft",
            tokens["alpha_author"],
            {"expected_version": story_fr["version"], "title": "Histoire de Lancement", "content": fr_content},
        )
        approve_two_stage(story_fr["id"])
        _, _, story_fr = api_json(primary_server.host, primary_server.port, "GET", f"/v1/manage/entries/{story_fr['id']}", tokens["alpha_publisher"])
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{story_fr['id']}/publish",
            tokens["alpha_publisher"],
            {"expected_version": story_fr["version"], "revision_id": story_fr["draft_revision_id"]},
        )

        # Dispatch signed public webhooks via Blood worker
        dispatched = int(
            run_cli(
                "webhooks", "run", "--space", space_alpha, "--allow-loopback",
                "--now-ms", str(now_ms() + 10_000), "--limit", "20",
                db=db, extra_env=wh_env,
            )
        )
        assert dispatched >= 4, f"expected >= 4 published webhook deliveries, got {dispatched}"
        assert len(mock_ext.webhook_events) == dispatched
        for ev in mock_ext.webhook_events:
            assert ev["path"] == "/webhooks/alpha"
            assert ev["signature_valid"], "webhook HMAC-SHA256 signature must be valid"
            assert not ev["secret_leaked"], "webhook signing secret leaked!"
            assert ev["payload"]["space_id"] == space_alpha
            assert ev["payload"]["action"] == "entry.published"
            assert space_beta not in json.dumps(ev["payload"])
            assert alpha_restricted["id"] not in json.dumps(ev["payload"])

        # Public JSON delivery, reference expansion, search, locale fallback, released media & 304 revalidation
        _, story_hdrs, story_pub = api_json(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_story_id}",
            tokens["alpha_delivery"],
        )
        assert story_pub["title"] == "Launch Story Final"
        assert story_pub["available_locales"] == ["en", "fr"]
        assert story_hdrs["Cache-Control"] == "public, no-cache"
        assert story_hdrs["Vary"] == "Authorization"
        story_etag = story_hdrs["ETag"]
        assert story_etag and story_etag.startswith('"')

        # Conditional 304 revalidation on delivery JSON
        st304, h304, b304 = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_story_id}",
            headers={"Authorization": f"Bearer {tokens['alpha_delivery']}", "If-None-Match": story_etag},
        )
        assert st304 == 304 and b304 == b"" and h304["ETag"] == story_etag
        assert h304["Cache-Control"] == "public, no-cache" and h304["Vary"] == "Authorization"

        # Localized delivery & fallback (fr-CA -> fr -> en)
        _, _, story_fr_pub = api_json(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_story_id}?locale=fr",
            tokens["alpha_delivery"],
        )
        assert story_fr_pub["title"] == "Histoire de Lancement"
        assert story_fr_pub["resolved_locale"] == "fr"

        _, _, guide_fallback = api_json(
            primary_server.host, primary_server.port, "GET",
            f"/v1/delivery/entries/{launch_guide_id}?locale=fr-CA&fallback=true&expand=2",
            tokens["alpha_delivery"],
        )
        assert (guide_fallback["requested_locale"], guide_fallback["resolved_locale"]) == ("fr-CA", "en")
        assert alpha_callout["id"] in guide_fallback["included"], "reusable Entry reference must expand"
        assert guide_fallback["included"][alpha_callout["id"]]["path"] is None
        assert guide_fallback["included"][alpha_callout["id"]]["content"]["body"] == "Reusable launch banner copy"

        # Strict fallback=false returns 404 for untranslated locale; disabled locale `de` returns 400
        api_json(
            primary_server.host, primary_server.port, "GET",
            f"/v1/delivery/entries/{launch_guide_id}?locale=fr&fallback=false",
            tokens["alpha_delivery"], expect=404,
        )
        api_json(
            primary_server.host, primary_server.port, "GET",
            f"/v1/delivery/entries/{launch_guide_id}?locale=de",
            tokens["alpha_delivery"], expect=400,
        )

        # Path resolution + reference expansion
        _, _, resolved_guide = api_json(
            primary_server.host, primary_server.port, "GET",
            "/v1/delivery/resolve?path=/launch-guide&expand=2",
            tokens["alpha_delivery"],
        )
        assert resolved_guide["id"] == launch_guide_id
        assert alpha_callout["id"] in resolved_guide["included"]

        # Public search (en + fr) excludes drafts, restricted entries, and beta content
        _, _, search_en = api_json(
            primary_server.host, primary_server.port, "GET", "/v1/delivery/search?q=Launch",
            tokens["alpha_delivery"],
        )
        en_ids = {item["id"] for item in search_en["items"]}
        assert launch_story_id in en_ids and launch_guide_id in en_ids
        assert alpha_restricted["id"] not in en_ids
        assert beta_pub["id"] not in en_ids

        _, _, search_fr = api_json(
            primary_server.host, primary_server.port, "GET", "/v1/delivery/search?q=Lancement&locale=fr",
            tokens["alpha_delivery"],
        )
        assert any(item["id"] == story_fr["id"] for item in search_fr["items"])

        # Released media original + focal-cropped variant + conditional 304; restricted media -> 404
        st_img, h_img, img_bytes = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/assets/{hero_asset_id}",
            headers={"Authorization": f"Bearer {tokens['alpha_delivery']}"},
        )
        assert st_img == 200 and img_bytes == hero_png_bytes
        img_etag = h_img["ETag"]
        st_img304, _, b_img304 = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/assets/{hero_asset_id}",
            headers={"Authorization": f"Bearer {tokens['alpha_delivery']}", "If-None-Match": img_etag},
        )
        assert st_img304 == 304 and b_img304 == b""

        st_var, h_var, var_bytes = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/assets/{hero_asset_id}/variants/thumb",
            headers={"Authorization": f"Bearer {tokens['alpha_delivery']}"},
        )
        assert st_var == 200 and h_var["Content-Type"] == "image/webp" and var_bytes[:4] == b"RIFF" and var_bytes[8:12] == b"WEBP"
        st_var304, _, _ = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/assets/{hero_asset_id}/variants/thumb",
            headers={"Authorization": f"Bearer {tokens['alpha_delivery']}", "If-None-Match": h_var["ETag"]},
        )
        assert st_var304 == 304

        st_rest, h_rest, _ = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/assets/{restricted_asset_id}",
            headers={"Authorization": f"Bearer {tokens['alpha_delivery']}"},
        )
        assert st_rest == 404 and h_rest["Cache-Control"] == "private, no-store"

        # MCP stdio server end-to-end verification (`node mcp/dist/index.js`)
        mcp_client = StdioMcpClient(
            f"http://{primary_server.listen}",
            tokens["alpha_admin"],
            tokens["alpha_delivery"],
            tokens["alpha_preview"],
            all_secrets,
        )
        init_resp = mcp_client.request("initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "sanguine-acceptance", "version": "1.0.0"},
        })
        assert "result" in init_resp
        mcp_client.notify("notifications/initialized")
        assert "result" in mcp_client.request("ping")

        tools_resp = mcp_client.request("tools/list")
        tool_names = {t["name"] for t in tools_resp["result"]["tools"]}
        assert "sanguine_get_published_entry" in tool_names and "sanguine_current_identity" in tool_names

        me_tool = mcp_client.call_tool("sanguine_current_identity")
        assert not me_tool["isError"] and me_tool["data"]["space_id"] == space_alpha

        spaces_tool = mcp_client.call_tool("sanguine_current_spaces")
        assert not spaces_tool["isError"] and spaces_tool["data"] == [space_alpha]

        guide_tool = mcp_client.call_tool("sanguine_get_published_entry", {"id": launch_guide_id, "expand": 2})
        assert not guide_tool["isError"] and alpha_callout["id"] in guide_tool["data"]["included"]

        fr_tool = mcp_client.call_tool("sanguine_resolve_published_entry", {"path": "/launch-story", "locale": "fr"})
        assert not fr_tool["isError"] and fr_tool["data"]["title"] == "Histoire de Lancement"

        asset_tool = mcp_client.call_tool("sanguine_get_published_asset", {"id": hero_asset_id})
        assert not asset_tool["isError"] and base64.b64decode(asset_tool["data"]["content_base64"]) == hero_png_bytes

        # MCP security invariants: cross-Space denied, restricted media denied, path traversal rejected
        cross_mcp = mcp_client.call_tool("sanguine_get_published_entry", {"id": beta_pub["id"]})
        assert cross_mcp["isError"]
        rest_mcp = mcp_client.call_tool("sanguine_get_published_asset", {"id": restricted_asset_id})
        assert rest_mcp["isError"]
        trav_mcp = mcp_client.call_tool("sanguine_get_asset", {"id": ".."})
        assert trav_mcp["isError"] or "rpc_error" in trav_mcp

        res_fr = mcp_client.request("resources/read", {"uri": f"sanguine://delivery/entries/{launch_story_id}?locale=fr"})
        assert "Histoire de Lancement" in res_fr["result"]["contents"][0]["text"]
        mcp_client.close()
        mcp_client = None

        # ------------------------------------------------------------------
        # 6. Revision diff, restore as draft, edit lease handoff, withdrawal,
        #    Space switch teardown, security matrix, clean restart, backup & restore
        # ------------------------------------------------------------------
        step("6a. Playwright Phase 3: revision diff, restore as draft, edit lease handoff (360px takeover), withdrawal, Space switch")
        browser.call("phase3", {
            "origin": admin_proxy.origin,
            "adminToken": tokens["alpha_admin"],
            "authorToken": tokens["alpha_author"],
            "publisherToken": tokens["alpha_publisher"],
            "betaAdminToken": tokens["beta_admin"],
            "alphaSpaceId": space_alpha,
            "betaSpaceId": space_beta,
            "launchStoryId": launch_story_id,
            "notePartId": note_part_id,
            "mobileLayoutId": mobile_layout_id,
            "secrets": all_secrets,
        })
        browser.close()
        browser = None

        step("6b. Verify post-withdrawal delivery/cache/webhook invariants and strict cross-Space security matrix")
        # Withdrawn English Launch Story -> 404 everywhere (even with old ETag or '*')
        for hdr in ({}, {"If-None-Match": story_etag}, {"If-None-Match": "*"}):
            st, hdrs, _ = http_request(
                primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_story_id}",
                headers={"Authorization": f"Bearer {tokens['alpha_delivery']}", **hdr},
            )
            assert st == 404 and hdrs["Cache-Control"] == "private, no-store"

        # Withdrawal webhook delivered and signed
        before_wh_count = len(mock_ext.webhook_events)
        wd_dispatched = int(
            run_cli(
                "webhooks", "run", "--space", space_alpha, "--allow-loopback",
                "--now-ms", str(now_ms() + 20_000), "--limit", "20",
                db=db, extra_env=wh_env,
            )
        )
        assert wd_dispatched >= 1 and len(mock_ext.webhook_events) == before_wh_count + wd_dispatched
        assert mock_ext.webhook_events[-1]["payload"]["action"] == "entry.withdrawn"
        assert mock_ext.webhook_events[-1]["signature_valid"]

        # Cross-Space, scope-disjointness, and media security matrix
        api_json(primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{beta_pub['id']}", tokens["alpha_delivery"], expect=404)
        api_json(primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{beta_draft['id']}", tokens["alpha_delivery"], expect=404)
        api_json(primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{alpha_restricted['id']}", tokens["alpha_delivery"], expect=404)
        api_json(primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_guide_id}", tokens["beta_delivery"], expect=404)
        st_cross_asset, _, _ = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/assets/{beta_released_asset['id']}",
            headers={"Authorization": f"Bearer {tokens['alpha_delivery']}"},
        )
        assert st_cross_asset == 404
        # Cross-Space ETag never yields 304
        st_cross_304, _, _ = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/assets/{hero_asset_id}",
            headers={"Authorization": f"Bearer {tokens['beta_delivery']}", "If-None-Match": img_etag},
        )
        assert st_cross_304 == 404
        # Cross-Space reference rejected
        api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["alpha_admin"],
            {"slug": "bad-cross-ref", "title": "Bad Cross Ref", "type_key": "linked_article", "content": {"title": "Bad", "featured": beta_pub["id"]}},
            expect=(404, 422),
        )
        # Scope disjointness
        api_json(primary_server.host, primary_server.port, "GET", "/v1/manage/me", tokens["alpha_delivery"], expect=403)
        api_json(primary_server.host, primary_server.port, "GET", "/v1/delivery/entries", tokens["alpha_admin"], expect=403)
        api_json(primary_server.host, primary_server.port, "GET", "/v1/delivery/entries", tokens["alpha_preview"], expect=403)
        api_json(primary_server.host, primary_server.port, "POST", "/v1/preview/exchange", tokens["alpha_delivery"], {"secret": "none"}, expect=403)
        # Unauthenticated private asset download -> 401 with WWW-Authenticate
        st_unauth, h_unauth, _ = http_request(
            primary_server.host, primary_server.port, "GET", f"/v1/manage/assets/{restricted_asset_id}/content",
        )
        assert st_unauth == 401 and "Bearer" in h_unauth.get("WWW-Authenticate", "")
        # Zero leftover upload staging temp files
        tmp_media_dir = media_dir / ".tmp"
        assert not tmp_media_dir.exists() or list(tmp_media_dir.iterdir()) == [], f"leaked upload temp files: {list(tmp_media_dir.iterdir())}"

        # ------------------------------------------------------------------
        # 6c. Clean restart recovery
        # ------------------------------------------------------------------
        step("6c. Clean restart recovery on live DB + media dir")
        _, _, pre_restart_guide = api_json(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_guide_id}?expand=2",
            tokens["alpha_delivery"],
        )
        primary_server.restart()
        _, _, post_restart_guide = api_json(
            primary_server.host, primary_server.port, "GET", f"/v1/delivery/entries/{launch_guide_id}?expand=2",
            tokens["alpha_delivery"],
        )
        assert post_restart_guide == pre_restart_guide

        # ------------------------------------------------------------------
        # 6d. Backup + verify + clean offline restore verification
        # ------------------------------------------------------------------
        step("6d. Online backup, offline verify, clean restore, post-restore hardening & resume")
        # Create an active preview grant, edit lease, pending schedule, and pending webhook right before backup
        _, _, restore_entry = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["alpha_admin"],
            {"slug": "restore-scheduled", "title": "Restore Scheduled", "type_key": "index", "content": {"title": "Restore Scheduled"}},
            expect=201,
        )
        approve_two_stage(restore_entry["id"])
        _, _, restore_entry = api_json(primary_server.host, primary_server.port, "GET", f"/v1/manage/entries/{restore_entry['id']}", tokens["alpha_publisher"])
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{restore_entry['id']}/schedules",
            tokens["alpha_publisher"],
            {"expected_version": restore_entry["version"], "publish_at_ms": now_ms()},
            expect=201,
        )
        _, _, pre_backup_grant = api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{launch_guide_id}/previews",
            tokens["alpha_admin"],
            {"revision_id": post_restart_guide["revision_id"], "audience": "web", "ttl_seconds": 300},
            expect=201,
        )
        all_secrets.append(pre_backup_grant["secret"])
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{launch_guide_id}/lease",
            tokens["alpha_admin"], {},
        )
        # Create a pending webhook event (without dispatching it yet)
        _, _, wh_pending_entry = api_json(
            primary_server.host, primary_server.port, "POST", "/v1/manage/entries",
            tokens["alpha_admin"],
            {"slug": "restore-hook", "title": "Restore Hook", "type_key": "index", "content": {"title": "Restore Hook"}},
            expect=201,
        )
        approve_two_stage(wh_pending_entry["id"])
        _, _, wh_pending_entry = api_json(primary_server.host, primary_server.port, "GET", f"/v1/manage/entries/{wh_pending_entry['id']}", tokens["alpha_publisher"])
        api_json(
            primary_server.host, primary_server.port, "POST", f"/v1/manage/entries/{wh_pending_entry['id']}/publish",
            tokens["alpha_publisher"],
            {"expected_version": wh_pending_entry["version"], "revision_id": wh_pending_entry["draft_revision_id"]},
        )

        backup_archive = tmp_root / "backup.tar.gz"
        backup_report = json.loads(run_cli("backup", "--out", str(backup_archive), db=db, media_dir=media_dir))
        assert backup_report["format"] == "tar.gz" and backup_report["media_blob_count"] == 3

        verify_report = json.loads(run_cli("verify", "--from", str(backup_archive)))
        assert verify_report["media_blob_count"] == 3

        restored_db = tmp_root / "restored" / "sanguine.sqlite3"
        restored_media = tmp_root / "restored" / "media"
        restore_report = json.loads(
            run_cli("restore", "--from", str(backup_archive), "--db", str(restored_db), "--media-dir", str(restored_media))
        )
        assert restore_report["revoked_credentials"] >= 9
        assert restore_report["revoked_preview_grants"] >= 1
        assert restore_report["paused_outbox_jobs"] >= 1
        assert restore_report["paused_webhook_deliveries"] >= 1

        restored_server = SanguineServer(
            tmp_root / "restored",
            restored_db,
            restored_media,
            {"SANGUINE_PREVIEW_AUDIENCES": json.dumps(preview_audiences)},
        )
        tracked_servers.append(restored_server)
        restored_server.start()

        # Pre-backup credentials MUST be revoked (401)
        api_json(restored_server.host, restored_server.port, "GET", "/v1/manage/me", tokens["alpha_admin"], expect=401)
        api_json(restored_server.host, restored_server.port, "GET", "/v1/delivery/entries", tokens["alpha_delivery"], expect=401)

        # Re-issue fresh credentials on restored DB
        restored_admin = issue(space_alpha, alpha_admin, "manage", target_db=restored_db)
        restored_delivery = issue(space_alpha, alpha_delivery_svc, "delivery", target_db=restored_db)
        restored_preview = issue(space_alpha, alpha_preview_svc, "preview", target_db=restored_db)

        # Pre-backup preview grant MUST be rejected even with fresh preview token
        api_json(
            restored_server.host, restored_server.port, "POST", "/v1/preview/exchange",
            restored_preview, {"secret": pre_backup_grant["secret"]}, expect=404,
        )
        # Edit lease was cleared by restore
        _, _, lease_after = api_json(
            restored_server.host, restored_server.port, "GET", f"/v1/manage/entries/{launch_guide_id}/lease",
            restored_admin,
        )
        assert lease_after["active"] is False

        # Restored data & media bytes match identically
        _, _, restored_guide = api_json(
            restored_server.host, restored_server.port, "GET", f"/v1/delivery/entries/{launch_guide_id}?expand=2",
            restored_delivery,
        )
        assert restored_guide == post_restart_guide
        st_r_img, _, r_img_bytes = http_request(
            restored_server.host, restored_server.port, "GET", f"/v1/delivery/assets/{hero_asset_id}",
            headers={"Authorization": f"Bearer {restored_delivery}"},
        )
        assert st_r_img == 200 and r_img_bytes == hero_png_bytes
        st_r_var, h_r_var, r_var_bytes = http_request(
            restored_server.host, restored_server.port, "GET", f"/v1/delivery/assets/{hero_asset_id}/variants/thumb",
            headers={"Authorization": f"Bearer {restored_delivery}"},
        )
        assert st_r_var == 200 and h_r_var["Content-Type"] == "image/webp" and r_var_bytes[:4] == b"RIFF" and r_var_bytes[8:12] == b"WEBP"

        # Paused schedules & webhooks stay paused until explicit resume
        assert run_cli("jobs", "run-schedules", "--space", space_alpha, db=restored_db) == "0"
        assert run_cli("webhooks", "run", "--space", space_alpha, "--allow-loopback", "--now-ms", str(now_ms() + 60_000), db=restored_db, extra_env=wh_env) == "0"

        resumed_jobs = json.loads(run_cli("jobs", "resume", "--space", space_alpha, db=restored_db))
        assert resumed_jobs["resumed"] >= 1
        assert int(run_cli("jobs", "run-schedules", "--space", space_alpha, db=restored_db)) == 1
        _, _, rs_after = api_json(restored_server.host, restored_server.port, "GET", f"/v1/manage/entries/{restore_entry['id']}", restored_admin)
        assert rs_after["published_revision_id"] is not None

        resumed_wh = json.loads(run_cli("webhooks", "resume", "--space", space_alpha, db=restored_db))
        assert resumed_wh["resumed"] >= 1
        before_resume_wh = len(mock_ext.webhook_events)
        ran_wh = int(
            run_cli(
                "webhooks", "run", "--space", space_alpha, "--allow-loopback",
                "--now-ms", str(now_ms() + 60_000), "--limit", "20",
                db=restored_db, extra_env=wh_env,
            )
        )
        assert ran_wh >= 1 and len(mock_ext.webhook_events) == before_resume_wh + ran_wh
        assert mock_ext.webhook_events[-1]["signature_valid"]

        # Verify restored media .tmp is empty
        restored_tmp_media = restored_media / ".tmp"
        assert not restored_tmp_media.exists() or list(restored_tmp_media.iterdir()) == []

        step("6e. Teardown all servers/processes and assert zero leaked secrets, temp files, or orphan processes")
    finally:
        errors = []
        for resource_name, closer in [
            ("browser", lambda: browser.close() if browser is not None else None),
            ("mcp_client", lambda: mcp_client.close() if mcp_client is not None else None),
            ("admin_proxy", lambda: admin_proxy.stop() if admin_proxy is not None else None),
            ("mock_ext", lambda: mock_ext.stop() if mock_ext is not None else None),
        ]:
            try:
                closer()
            except Exception as exc:
                errors.append(f"{resource_name} teardown: {exc}")

        for srv in reversed(tracked_servers):
            try:
                srv.stop()
            except Exception as exc:
                errors.append(f"server {srv.listen} teardown: {exc}")

        # Verify zero secrets leaked in any server stderr log
        for srv in tracked_servers:
            logs = srv.combined_logs()
            for secret in all_secrets:
                if secret and secret in logs:
                    errors.append(f"secret leaked in sanguine serve stderr ({srv.listen})")
                    break
            if srv.is_running:
                errors.append(f"orphan sanguine serve process still running ({srv.listen})")

        shutil.rmtree(tmp_root, ignore_errors=False)
        if tmp_root.exists():
            errors.append(f"temporary directory was not removed: {tmp_root}")

        if errors:
            raise AssertionError("Cleanup / hygiene failures:\n  - " + "\n  - ".join(errors))

    total = time.monotonic() - t0
    print(f"ACCEPTANCE PASSED in {total:.2f}s (zero leaked temp files, secrets, or orphan processes).", flush=True)


if __name__ == "__main__":
    run_acceptance()
