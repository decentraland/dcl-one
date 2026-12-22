"""Run with GATEWAY_TEST_NGINX=nginx (or its path) and optionally GATEWAY_TEST_MIME."""
from http.client import HTTPConnection, HTTPResponse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest


GATEWAY = Path(__file__).resolve().parents[1]
LOOPBACK = "127.0.0.1"
TABLE = {
    "sites": [], "internal": ["/metrics"], "node": [], "deploy": ["/entities"],
    "aliases": [{"key": "^~ /camera-reel/", "rewrite": "^/camera-reel/(.*)$ /camera-reel-service/$1"}],
}

# Keep the gateway's files and both nginx listeners private to this run.
START_GATEWAY = """
import gateway, sys
from pathlib import Path
folder, port = Path(sys.argv.pop(1)), sys.argv.pop(1)
if (folder / "pods").exists():
    import socket
    original = socket.getaddrinfo
    def addresses(host, port, *args, **kwargs):
        if host == "api-peers":
            return [item for ip in (folder / "pods").read_text().split()
                    for item in original(ip, port, *args, **kwargs)]
        return original(host, port, *args, **kwargs)
    socket.getaddrinfo = addresses
render = gateway.render
def isolated(*args, **kwargs):
    return (render(*args, **kwargs)
            .replace("listen 8080", "listen 127.0.0.1:" + port)
            .replace("worker_processes auto", "worker_processes 2"))
gateway.render = isolated
if hasattr(gateway, "render_files"):
    render_files = gateway.render_files
    gateway.render_files = lambda *args, **kwargs: (
        render_files(*args, **kwargs).replace("worker_processes auto", "worker_processes 2"))
    gateway.render = lambda *args, **kwargs: (
        isolated(*args, **kwargs).replace("proxy_read_timeout 30s", "proxy_read_timeout 2s"))
sys.exit(gateway.main(folder=folder))
"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, body=b""):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        if self.path == "/health":
            self.send_header("X-Catalyst-Revision", self.server.revision)
        if self.path == "/health/ready" and getattr(self.server, "core_only", False):
            self.send_header("X-Catalyst-Core-Ready", "1")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        peer = self.server
        if self.path == "/health/ready":
            self.reply(200 if peer.ready else 503)
        elif self.path == "/health/connector":
            self.reply(200 if peer.connector else 503)
        elif self.path == "/health":
            report = {"apiProcesses": 2, "details": {"postgres": {"status": peer.postgres, "required": False}}}
            self.reply(200 if peer.ready else 503, json.dumps(report).encode())
        elif self.path.startswith("/contents/"):
            self.send_response(200)
            filename = self.path.removeprefix("/contents/")
            self.send_header("X-Accel-Redirect", "/__protected_storage/" + filename.removeprefix("legacy-"))
            negotiated = self.headers.get("X-Storage-Cache-Handoff") == "1" and not filename.startswith("legacy-")
            cache = "X-Storage-Cache-Control" if negotiated else "Cache-Control"
            self.send_header(cache, "public, max-age=31536000, immutable")
            for name, value in {"Content-Type": "image/png", "ETag": '"tag"', "Content-Length": "0",
                                "Content-Security-Policy": "sandbox",
                                "Access-Control-Expose-Headers": "ETag"}.items():
                self.send_header(name, value)
            self.end_headers()
        elif self.path == "/ws" and self.headers.get("Upgrade") == "websocket":
            self.protocol_version = "HTTP/1.1"
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
            self.send_header("X-Replica", peer.name.decode())
            self.end_headers()
            # A masked empty ping sent after the gateway changes connector.
            if self.rfile.read(6) == b"\x89\x80abcd":
                self.wfile.write(b"\x8a\x00")
        else:
            # A withdrawn peer still answers ordinary traffic, exposing stale routing.
            self.reply(200, peer.name)

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.paths.append(self.path)
        self.server.last_headers = self.headers
        self.server.writes.append(body)
        if self.path == "/world-storage/values/disconnect":
            self.server.dispatched.set()
            self.server.release.wait(4)
            self.close_connection = True
            return
        if self.path == "/large-header":
            self.send_response(200)
            self.send_header("X-Acknowledgment", "a" * 7900)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path.startswith("/contents/"):
            # Send the same redirect through the buffered write path.
            return self.do_GET()
        self.reply(503 if body == b"reject" else 200, self.server.name)

    def do_PUT(self):
        if self.path.startswith("/world-storage/"):
            return self.do_POST()
        # Apply the write and disconnect before sending a status.
        self.server.writes.append(self.rfile.read(int(self.headers["Content-Length"])))
        self.close_connection = True


@unittest.skipUnless(os.getenv("GATEWAY_TEST_NGINX"), "set GATEWAY_TEST_NGINX to run real nginx")
class GatewayFixture(unittest.TestCase):
    headless = False

    def replica(self, name, address=(LOOPBACK, 0)):
        peer = ThreadingHTTPServer(address, Handler)
        self.addCleanup(peer.server_close)
        peer.name = name
        peer.revision = "a" * 40
        peer.ready = True
        peer.connector = name == b"A"
        peer.postgres = "pass"
        peer.writes = []
        peer.paths = []
        threading.Thread(target=peer.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(peer.shutdown)
        return peer

    def setUp(self):
        nginx = shutil.which(os.environ["GATEWAY_TEST_NGINX"])
        self.assertIsNotNone(nginx, "GATEWAY_TEST_NGINX must name an executable")
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        folder = Path(temp.name)
        content = folder / "content"
        content.mkdir()
        (content / "available").write_bytes(b"blob")
        self.blob = content / "large"
        with self.blob.open("wb") as blob:
            blob.truncate(64 * 1024 * 1024)
        table = folder / "routes.json"
        table.write_text(json.dumps(TABLE))
        mime = folder / "mime.types"
        mime.touch()
        env = {k: v for k, v in os.environ.items() if not k.startswith("GATEWAY_")}
        self.a = self.replica(b"A")
        primary = f"{LOOPBACK}:{self.a.server_port}"
        if self.headless:
            self.b = self.replica(b"B", ("127.0.0.2", self.a.server_port))
            self.c = self.replica(b"C", ("127.0.0.3", self.a.server_port))
            self.c.revision = "b" * 40
            self.pods = folder / "pods"
            self.pods.write_text("127.0.0.2 127.0.0.1")
            env["GATEWAY_HEADLESS_APIS"] = "true"
            peers = f"api-peers:{self.a.server_port}"
            primary = f"{LOOPBACK}:{self.replica(b'Cast').server_port}"
        else:
            self.b = self.replica(b"B")
            peers = f"{primary},{LOOPBACK}:{self.b.server_port}"
        env.update(GATEWAY_RESOLVERS=LOOPBACK, GATEWAY_ACTIVE_READINESS="true",
                   GATEWAY_APIS_UPSTREAMS=peers, GATEWAY_CONNECTOR_UPSTREAMS=peers,
                   GATEWAY_PRIMARY_UPSTREAMS=primary, GATEWAY_SITES_UPSTREAMS=primary,
                   GATEWAY_CONTENT_DIR=str(content))
        with socket.socket() as listener:
            listener.bind((LOOPBACK, 0))
            self.address = listener.getsockname()
        self.log = folder / "gateway.log"
        self.access = folder / "access.log"
        self.command = [sys.executable, "-B", "-c", START_GATEWAY, folder, str(self.address[1]),
                        "--table", table, "--nginx", Path(nginx).resolve(),
                        "--mime", Path(os.getenv("GATEWAY_TEST_MIME", mime)).resolve()]
        self.env = env
        self.start_gateway()
        self.addCleanup(self.stop_gateway)

    def start_gateway(self):
        with self.log.open("ab") as log, self.access.open("ab") as access:
            self.gateway = subprocess.Popen(self.command, cwd=GATEWAY, env=self.env, start_new_session=True,
                                            stdout=access, stderr=log)

    def stop_gateway(self):
        self.gateway.terminate()
        try:
            self.gateway.wait(timeout=5)
        finally:
            try:
                os.killpg(self.gateway.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def request(self, path, body=None, method=None, host="localhost"):
        conn = HTTPConnection(*self.address, timeout=2)
        try:
            conn.request(method or ("GET" if body is None else "POST"), path, body, {"Host": host})
            response = conn.getresponse()
            self.headers = response.headers
            return response.status, response.read()
        finally:
            conn.close()

    def expect_pool(self, path, *names):
        expected = {(200, name) for name in names} or {(503, b"")}
        deadline = time.monotonic() + 12
        observed = None
        # A graceful reload briefly overlaps workers with different pools.
        matched = False
        while time.monotonic() < deadline and self.gateway.poll() is None:
            try:
                replies = [self.request(path) for _ in range(4)]
                observed = {(status, body if status == 200 else b"") for status, body in replies}
            except ConnectionError as error:
                observed = error
            if matched and observed == expected:
                if not names:
                    self.assertNotIn("X-Gateway-Revision", self.headers)
                return
            matched = observed == expected
            time.sleep(0.1)
        self.fail(f"{path} expected {expected}, got {observed}\n{self.log.read_text()[-3000:]}")

    def open_socket(self):
        sock = socket.create_connection(self.address, timeout=3)
        self.addCleanup(sock.close)
        sock.sendall(b"GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n"
                     b"Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
                     b"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
        with HTTPResponse(sock) as response:
            response.begin()
            self.assertEqual(response.status, 101)
            self.assertEqual(response.getheader("X-Replica"), "A")
        return sock

    def begin_upload(self, path, body, host="localhost", method="POST"):
        conn = HTTPConnection(*self.address, timeout=8)
        self.addCleanup(conn.close)
        conn.putrequest(method, path, skip_host=True)
        conn.putheader("Host", host)
        conn.putheader("Content-Length", str(len(body)))
        conn.putheader("Expect", "100-continue")
        conn.putheader("X-Real-IP", "192.0.2.1")
        conn.putheader("X-Forwarded-For", "192.0.2.1")
        conn.putheader("X-Catalyst-Admin-Gate", "admitted")
        conn.putheader("X-Original-Path", "/spoof")
        conn.putheader("Authorization", "Bearer sample")
        conn.endheaders()
        # Getting 100 proves this request reached a worker in the old pool.
        with conn.sock.makefile("rb") as stream:
            self.assertEqual(stream.readline(), b"HTTP/1.1 100 Continue\r\n")
            self.assertEqual(stream.readline(), b"\r\n")
        conn.send(body[:-1])

        def finish():
            conn.send(body[-1:])
            with conn.getresponse() as response:
                self.assertNotIn("X-Gateway-Revision", response.headers)
                self.assertEqual(response.headers.get_all("X-Content-Type-Options"), ["nosniff"])
                return response.status, response.read()
        return finish


@unittest.skipUnless(sys.platform == "linux", "requires the Linux loopback subnet")
class RollingDeploymentTest(GatewayFixture):
    headless = True

    def expect_rollout(self, replicas, commit=None):
        expected = {"complete": commit is not None, "commitHash": commit, "replicas": replicas}
        self.expect_pool("/_gateway/rollout-status", json.dumps(expected).encode())
        self.assertEqual(self.headers.get_all("Cache-Control"), ["no-store"])
        self.assertEqual(self.headers.get_content_type(), "application/json")
        status, body = self.request("/_gateway/rollout")
        self.assertEqual(self.headers.get_all("Cache-Control"), ["no-store"])
        self.assertEqual(status, 200 if commit else 503)
        if commit:
            self.assertEqual(json.loads(body), {"replicas": replicas, "commitHash": commit})

    def test_surge_and_replacement_keep_http_available_during_connector_handoff(self):
        self.expect_pool("/ping", b"A", b"B")
        self.expect_pool("/ws", b"A")
        self.expect_pool("/cast-presenter-service", b"Cast")
        self.expect_rollout(2, "a" * 40)
        self.assertEqual(self.request("/_gateway/rollout-status", host="unknown.invalid")[0], 200)
        self.assertEqual(self.request("/_gateway/rollout-status/", host="unknown.invalid")[0], 404)
        finish = self.begin_upload("/worlds-content-server/entities", b"in-flight")
        pending = self.pods.with_suffix(".next")
        pending.write_text("127.0.0.3 127.0.0.1 127.0.0.2")
        pending.replace(self.pods)
        writes = []
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            self.assertEqual(self.request("/ping")[0], 200)
            writes.append(str(len(writes)).encode())
            status, peer = self.request("/write", writes[-1])
            self.assertEqual(status, 200)
            if peer == b"C":
                break
            time.sleep(0.15)
        else:
            self.fail("surge pod never received a write")
        self.expect_rollout(3)
        self.a.ready = False
        self.expect_pool("/ping", b"B", b"C")
        self.expect_pool("/ws", b"A")
        self.expect_rollout(2)
        self.a.connector = False
        self.c.connector = True
        pending.write_text("127.0.0.2 127.0.0.3")
        pending.replace(self.pods)
        self.expect_pool("/ws", b"C")
        self.expect_pool("/cast-presenter-service", b"Cast")
        self.expect_rollout(2)
        self.assertIn(finish(), [(200, b"B"), (200, b"C")])
        self.assertCountEqual(self.a.writes + self.b.writes + self.c.writes, writes + [b"in-flight"])
        self.b.revision = self.c.revision
        self.expect_rollout(2, "b" * 40)


class ReadyNginxTest(GatewayFixture):
    def test_idle_handoff_reloads_directly_to_the_new_connector(self):
        self.expect_pool("/ws", b"A")
        # Let the startup reload cooldown elapse so an empty pool would
        # immediately reach nginx if the successor needed another round.
        time.sleep(2)
        self.b.connector = True
        self.a.connector = False
        self.expect_pool("/ws", b"B")
        self.assertNotIn("connector=0", self.log.read_text())

    def test_quit_keeps_memory_and_disk_uploads_dispatchable(self):
        self.expect_pool("/ping", b"A", b"B")
        bodies = [b"small", b"d" * 131072]
        uploads = [self.begin_upload("/worlds-content-server/entities", body) for body in bodies]
        self.gateway.send_signal(signal.SIGQUIT)
        deadline = time.monotonic() + 8
        while self.gateway.poll() is None and time.monotonic() < deadline:
            try:
                self.request("/ping")
            except ConnectionError:
                break
            time.sleep(0.1)
        else:
            self.fail(f"public listener did not retire\n{self.log.read_text()[-2000:]}")
        for finish in uploads:
            self.assertEqual(finish()[0], 200)
        self.assertCountEqual(self.a.writes + self.b.writes, bodies)
        self.assertEqual(self.gateway.wait(timeout=8), 0)

    def test_dispatch_accepts_large_response_headers_and_absolute_requests_without_host(self):
        self.expect_pool("/ping", b"A", b"B")
        self.assertEqual(self.request("/large-header", b"ok")[0], 200)
        self.assertEqual(self.headers["X-Acknowledgment"], "a" * 7900)
        with socket.create_connection(self.address, timeout=4) as conn:
            conn.sendall(b"POST http://localhost/write HTTP/1.0\r\nContent-Length: 4\r\n\r\nbody")
            with HTTPResponse(conn) as response:
                response.begin()
                self.assertEqual(response.status, 200)
                peer = self.a if response.read() == b"A" else self.b
                self.assertEqual(peer.last_headers["Host"], "localhost")

    def test_client_disconnect_after_dispatch_does_not_replay_the_write(self):
        self.expect_pool("/ping", b"A", b"B")
        dispatched = self.a.dispatched = self.b.dispatched = threading.Event()
        release = self.a.release = self.b.release = threading.Event()
        conn = HTTPConnection(*self.address, timeout=4)
        try:
            conn.request("PUT", "/world-storage/values/disconnect", b"once", {"Host": "localhost"})
            self.assertTrue(dispatched.wait(4))
        finally:
            conn.close()
            release.set()
        self.expect_pool("/ping", b"A", b"B")
        self.assertEqual(self.a.writes + self.b.writes, [b"once"])

    def test_dispatch_logs_match_the_public_request_and_strip_the_private_header(self):
        self.expect_pool("/ping", b"A", b"B")
        forged = "f" * 32
        for path in ("/world-storage/values/unique-path?private-query", "/auth-api/socket.io"):
            conn = HTTPConnection(*self.address, timeout=4)
            try:
                conn.request("POST", path, b"write", {"Host": "localhost", "X-Gateway-Dispatch-Id": forged})
                with conn.getresponse() as response:
                    self.assertEqual(response.status, 200)
                    peer = self.a if response.read() == b"A" else self.b
                    self.assertNotIn("X-Gateway-Dispatch-Id", peer.last_headers)
            finally:
                conn.close()
        lines = self.access.read_text().splitlines()
        public, = [line for line in lines if "unique-path" in line]
        dispatch, = [line for line in lines if line.startswith("gateway dispatch ")]
        self.assertNotIn("private-query", dispatch)
        self.assertNotIn("unique-path", dispatch)
        self.assertNotIn(forged, dispatch)
        request_id = re.search(r"request_id=[0-9a-f]{32}$", public)
        self.assertIsNotNone(request_id)
        self.assertTrue(dispatch.endswith(request_id.group()), dispatch)

    def test_buffered_writes_select_the_current_pool_after_a_reload(self):
        # A alone could have been chosen when each request started.
        self.b.ready = False
        self.expect_pool("/ping", b"A")
        photo = b"p" * 131072  # Larger than the nginx in-memory request buffer.
        writes = [
            self.begin_upload("/worlds-content-server/entities", b"world"),
            self.begin_upload("/camera-reel/api/images?q=raw", photo),
            self.begin_upload("/content", b"non-apex", "peer.localhost"),
            self.begin_upload("/values/key%2Fpart?x=a%3Fb", b"storage", "storage.localhost", method="PUT"),
        ]
        self.a.ready, self.b.ready = False, True
        self.expect_pool("/ping", b"B")
        self.a.shutdown()
        self.a.server_close()
        for finish in writes:
            self.assertEqual(finish(), (200, b"B"))
        self.assertEqual(self.a.writes, [])
        self.assertEqual(self.b.writes, [b"world", photo, b"non-apex", b"storage"])
        self.assertEqual(self.b.paths, ["/worlds-content-server/entities",
                                        "/camera-reel-service/api/images?q=raw",
                                        "/content",
                                        "/world-storage/values/key%2Fpart?x=a%3Fb"])
        self.assertEqual(self.b.last_headers["Host"], "storage.localhost")
        self.assertEqual(self.b.last_headers["Authorization"], "Bearer sample")
        self.assertEqual(self.b.last_headers["X-Original-Path"], "/values/key%2Fpart?x=a%3Fb")
        self.assertEqual(self.b.last_headers["X-Real-IP"], LOOPBACK)
        self.assertEqual(self.b.last_headers["X-Forwarded-For"], LOOPBACK)
        self.assertNotIn("X-Catalyst-Admin-Gate", self.b.last_headers)
        blocked = b"x" * (1024 * 1024)
        finish = self.begin_upload("/world/demo/settings", blocked)
        self.b.ready = False
        self.expect_pool("/ping")
        self.assertEqual(finish()[0], 503)
        self.assertNotIn(blocked, self.b.writes)

    def test_missing_handoff_is_retryable(self):
        self.expect_pool("/ping", b"A", b"B")
        policy = "public, max-age=31536000, immutable"
        for name in ("available", "legacy-available"):
            for body in (None, b"write"):
                self.assertEqual(self.request("/contents/" + name, body), (200, b"blob"))
                self.assertEqual(self.headers.get_all("Cache-Control"), [policy])
                self.assertNotIn("X-Storage-Cache-Control", self.headers)
                self.assertNotIn("X-Accel-Redirect", self.headers)
                self.assertNotIn("X-Gateway-Revision", self.headers)
        for body in (None, b"write"):
            self.assertEqual(self.request("/contents/missing", body)[0], 503)
            self.assertTrue(self.headers["Retry-After"])
            self.assertEqual(self.headers.get_all("Cache-Control"), ["no-store"])
        self.assertEqual(self.request("/contents/legacy-missing")[0], 503)
        self.assertEqual(self.headers.get_all("Cache-Control"), [policy, "no-store"])
        self.assertEqual(self.request("/__protected_storage/missing")[0], 404)

    def test_storage_outage_preserves_only_reviewed_routes_through_both_hops(self):
        self.expect_pool("/ping", b"A", b"B")
        self.a.core_only = self.b.core_only = True
        self.a.ready = self.b.ready = False
        self.expect_pool("/ping")
        self.assertEqual(self.request("/_gateway/ready")[0], 503)
        for path in ["/places/api/places?limit=1", "/content/deployments?limit=1", "/content/status",
                     "/auth-api/socket.io", "/ws"]:
            self.assertEqual(self.request(path)[0], 200, path)
        for path in ["/auth-api/requests", "/auth-api/v2/requests/123-456/resume"]:
            self.assertEqual(self.request(path, b"auth")[0], 200, path)
        self.assertEqual((self.a.writes + self.b.writes).count(b"auth"), 2)
        for path in ["/camera-reel-service/api/images", "/content/entities", "/gc",
                     "/places/api/places/asset", "/private", "/content/status"]:
            self.assertEqual(self.request(path, b"blocked")[0], 503, path)
        self.assertNotIn(b"blocked", self.a.writes + self.b.writes)
        self.assertEqual(self.request("/contents/file")[0], 503)
        self.a.core_only = self.b.core_only = False
        self.expect_pool("/content/status")
        self.a.ready = True
        self.expect_pool("/ping", b"A")
        self.assertEqual(self.request("/write", b"restored"), (200, b"A"))

    def test_routing_across_readiness_changes(self):
        a, b = self.a, self.b
        self.expect_pool("/ping", b"A", b"B")
        self.assertEqual(self.request("/_gateway/ready")[0], 200)
        self.expect_pool("/ws", b"A")
        held = self.open_socket()
        self.assertEqual(self.request("/write", b"reject")[0], 503)
        self.assertEqual(a.writes + b.writes, [b"reject"])
        self.assertEqual(self.request("/report-user/api/reports/id/evidence/shot", b"applied", "PUT")[0], 502)
        self.assertEqual((a.writes + b.writes).count(b"applied"), 1)

        uploads = {body: self.begin_upload("/worlds-content-server/entities", body)
                   for body in (b"one", b"two", b"three", b"four")}
        a.postgres = "fail"
        self.expect_pool("/ping", b"B")
        for body, finish in uploads.items():
            self.assertEqual(finish(), (200, b"B"))
            self.assertEqual(b.writes.count(body), 1)
            self.assertNotIn(body, a.writes)
        self.expect_pool("/cast-presenter-service", b"A")
        self.assertEqual(self.request("/write", b"once"), (200, b"B"))
        self.assertEqual((a.writes + b.writes).count(b"once"), 1)
        b.postgres = "fail"
        self.expect_pool("/ping", b"A", b"B")
        self.assertEqual(self.request("/_gateway/ready")[0], 200)
        a.postgres = b.postgres = "pass"

        a.ready = False
        self.expect_pool("/ping", b"B")
        self.expect_pool("/auth-api/socket.io", b"B")
        self.expect_pool("/cast-presenter-service")
        self.expect_pool("/ws", b"A")
        a.connector = False
        self.expect_pool("/ws")
        b.connector = True
        self.expect_pool("/ws", b"B")
        held.sendall(b"\x89\x80abcd")
        self.assertEqual(held.recv(2, socket.MSG_WAITALL), b"\x8a\x00")
        held.close()

        b.ready = False
        self.expect_pool("/ping")
        self.assertEqual(self.request("/_gateway/healthz")[0], 200)
        self.assertEqual(self.request("/_gateway/ready")[0], 503)
        self.assertEqual(self.request("/write", b"blocked")[0], 503)
        self.assertNotIn("X-Gateway-Revision", self.headers)
        self.assertNotIn(b"blocked", a.writes + b.writes)
        self.expect_pool("/ws", b"B")
        a.ready = True
        self.expect_pool("/ping", b"A")
        a.shutdown()
        a.server_close()
        self.expect_pool("/ping")
        b.ready = True
        self.expect_pool("/ping", b"B")
        self.assertEqual(self.request("/_gateway/ready")[0], 200)


class FileServerTest(GatewayFixture):
    def file_readers(self):
        """The processes that have the large blob open."""
        readers = set()
        for link in Path("/proc").glob("[0-9]*/fd/*"):
            try:
                if link.readlink() == self.blob:
                    readers.add(int(link.parts[2]))
            except OSError:
                pass
        return readers

    def hang_file_reads(self):
        """Stop each process a download makes read the blob, as a hung mount does."""
        for _ in range(4):
            conn = HTTPConnection(*self.address, timeout=1)
            self.addCleanup(conn.close)
            conn.request("GET", "/contents/large", headers={"Host": "localhost"})
            try:
                conn.getresponse()
            except TimeoutError:
                return
            for pid in self.file_readers():
                os.kill(pid, signal.SIGSTOP)
                self.addCleanup(self.resume, pid)
        self.fail("downloads still reach a process that can read the blob")

    @staticmethod
    def resume(pid):
        try:
            os.kill(pid, signal.SIGCONT)
        except ProcessLookupError:
            pass

    @unittest.skipUnless(sys.platform == "linux", "requires procfs")
    def test_a_hung_content_mount_fails_only_file_downloads(self):
        self.expect_pool("/ping", b"A", b"B")
        self.hang_file_reads()
        for path in ("/_gateway/healthz", "/", "/ping", "/_gateway/ready"):
            for _ in range(4):
                self.assertEqual(self.request(path)[0], 200, path)
        self.assertEqual(self.request("/write", b"body")[0], 200)
        conn = HTTPConnection(*self.address, timeout=6)
        self.addCleanup(conn.close)
        conn.request("GET", "/contents/available", headers={"Host": "localhost"})
        with conn.getresponse() as response:
            self.assertEqual(response.status, 503)
            self.assertEqual(response.headers["Retry-After"], "5")
            self.assertEqual(response.headers.get_all("Cache-Control"), ["no-store"])
        # A pool change and a planned stop must not wait for the mount.
        self.b.ready = False
        self.expect_pool("/ping", b"A")
        self.gateway.send_signal(signal.SIGTERM)
        self.assertEqual(self.gateway.wait(timeout=4), 0)
        self.assertEqual(self.file_readers(), set())

    @unittest.skipUnless(sys.platform == "linux", "requires procfs")
    def test_file_downloads_return_after_the_file_server_dies(self):
        self.expect_pool("/contents/available", b"blob")
        self.hang_file_reads()
        os.kill(int((self.log.parent / "files.pid").read_text()), signal.SIGKILL)
        self.expect_pool("/contents/available", b"blob")
        self.assertIn("file server exited; restarting it", self.log.read_text())
        self.assertEqual(self.request("/ping")[0], 200)

    @unittest.skipUnless(sys.platform == "linux", "needs a second loopback address")
    def test_one_address_cannot_take_every_download(self):
        self.expect_pool("/ping", b"A", b"B")

        def download(path, address=LOOPBACK):
            conn = HTTPConnection(*self.address, timeout=4, source_address=(address, 0))
            self.addCleanup(conn.close)
            conn.request("GET", path, headers={"Host": "localhost"})
            return conn.getresponse()

        slow = [download("/contents/large") for _ in range(128)]
        self.assertEqual({response.status for response in slow}, {200})
        refused = download("/contents/available")
        self.assertEqual((refused.status, refused.headers["Retry-After"], refused.headers.get_all("Cache-Control")),
                         (503, "5", ["no-store"]))
        self.assertEqual(self.request("/ping")[0], 200)
        self.assertEqual(download("/contents/available", "127.0.0.9").status, 200)

    def test_a_killed_gateway_starts_again_in_the_same_directory(self):
        self.expect_pool("/contents/available", b"blob")
        groups = {self.gateway.pid}
        if (self.log.parent / "files.pid").exists():
            groups.add(int((self.log.parent / "files.pid").read_text()))
        for group in groups:
            os.killpg(group, signal.SIGKILL)
        self.gateway.wait()
        self.assertTrue((self.log.parent / "status.sock").exists())
        self.start_gateway()
        self.expect_pool("/contents/available", b"blob")
        self.assertEqual(self.request("/write", b"body")[0], 200)

    def test_a_handoff_keeps_the_apis_headers(self):
        self.expect_pool("/ping", b"A", b"B")
        self.assertEqual(self.request("/contents/available"), (200, b"blob"))
        for name, value in {"Content-Type": "image/png", "ETag": '"tag"', "Content-Security-Policy": "sandbox",
                            "Access-Control-Expose-Headers": "ETag", "Content-Length": "4"}.items():
            self.assertEqual(self.headers.get_all(name), [value], name)
        modified = self.headers["Last-Modified"]
        for headers, expected in (({"Range": "bytes=0-1"}, (200, b"blob")),
                                  ({"If-Modified-Since": modified}, (304, b"")),
                                  # The API answers 304 to its own tag. The pointer moved to a file of the same second.
                                  ({"If-Modified-Since": modified, "If-None-Match": '"old"'}, (200, b"blob")),
                                  ({"If-None-Match": '"old"'}, (200, b"blob")),
                                  ({"X-Accel-Redirect": "/__protected_storage/large"}, (200, b"blob"))):
            conn = HTTPConnection(*self.address, timeout=4)
            self.addCleanup(conn.close)
            conn.request("GET", "/contents/available", headers={"Host": "localhost", **headers})
            with conn.getresponse() as response:
                self.assertEqual((response.status, response.read()), expected, headers)
        self.assertEqual(self.request("/__protected_storage/available")[0], 404)
