"""Disposable CLI server and real HTTP/1.1 connections for integration tests."""

import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from dataclasses import dataclass

BINARY = Path(os.environ.get("SANGUINE_BINARY", "./sanguine")).resolve()


@dataclass
class Reply:
    status: int
    headers: http.client.HTTPMessage
    body: bytes

    def json(self):
        return json.loads(self.body.decode("utf-8"))


@dataclass
class Server:
    host: str
    port: int
    db: Path
    log: Path

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection(self.host, self.port, timeout=3)
        try:
            conn.request(method, path, body, headers or {})
            response = conn.getresponse()
            return Reply(response.status, response.headers, response.read())
        finally:
            conn.close()

    def raw(self, data, method="GET"):
        with socket.create_connection((self.host, self.port), timeout=3) as sock:
            sock.sendall(data)
            with http.client.HTTPResponse(sock, method=method) as response:
                response.begin()
                return Reply(response.status, response.headers, response.read())


@contextmanager
def local_server(*, ipv6=False, limit=1048576, upload_limit=10485760, timeout_ms=1000, database=None, media_dir=None, extra_env=None):
    """Supply optional disposable database and media paths to reuse them across restarts."""
    host = "::1" if ipv6 else "127.0.0.1"
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        db = Path(database).resolve() if database else root / "test.sqlite3"
        media = Path(media_dir).resolve() if media_dir else db.parent / "sanguine-media"
        log = root / "stderr"
        with socket.socket(socket.AF_INET6 if ipv6 else socket.AF_INET) as probe:
            probe.bind((host, 0))
            port = probe.getsockname()[1]
        address = f"[{host}]:{port}" if ipv6 else f"{host}:{port}"
        env = dict(os.environ, SANGUINE_LISTEN=address, SANGUINE_DB_PATH=str(db),
                   SANGUINE_MEDIA_DIR=str(media),
                   SANGUINE_MAX_BODY_BYTES=str(limit),
                   SANGUINE_MAX_UPLOAD_BYTES=str(upload_limit),
                   SANGUINE_REQUEST_TIMEOUT_MS=str(timeout_ms))
        if extra_env:
            env.update(extra_env)
        with log.open("wb") as err, subprocess.Popen(
            [BINARY, "serve"], cwd=root, env=env, stdout=subprocess.PIPE, stderr=err
        ) as process:
            try:
                deadline = time.monotonic() + 5
                while f"listening http://{address}\n" not in log.read_text():
                    if process.poll() is not None or time.monotonic() >= deadline:
                        raise RuntimeError("local server failed to start")
                    time.sleep(0.01)
                yield Server(host, port, db, log)
            finally:
                process.terminate()
                try:
                    output, _ = process.communicate(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                    raise
                if output:
                    raise AssertionError("unexpected server stdout")
