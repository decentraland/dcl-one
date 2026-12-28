"""Run as test_ready_nginx.py is run. The user must be able to bind port 53, as any can in Docker."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import socket
from socketserver import TCPServer, UDPServer
import sys
import threading
import time
import unittest
from unittest import mock

import test_ready_nginx


DNS = "127.0.0.53"


class PodNames(UDPServer):
    """A DNS server that answers every A query with the current pod addresses."""

    def __init__(self, *pods):
        super().__init__((DNS, 53), None)
        self.pods = pods
        threading.Thread(target=self.serve_forever, args=(0.05,), daemon=True).start()

    def finish_request(self, request, client):
        query, sock = request
        question = query[12:query.index(b"\0", 12) + 5]
        # Like a cluster's DNS: no IPv6 address for a known name, and no name without pods.
        status = b"\x81\x80" if self.pods else b"\x81\x83"
        pods = self.pods if question[-4:-2] == b"\0\x01" else ()
        header = query[:2] + status + b"\0\x01" + bytes([0, len(pods)]) + bytes(4)
        answers = b"".join(b"\xc0\x0c\0\x01\0\x01\0\0\0\x01\0\x04" + socket.inet_aton(pod) for pod in pods)
        sock.sendto(header + question + answers, client)


class Build(BaseHTTPRequestHandler):
    """A Sites process that has the files of its own build."""

    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.server.asked.append(self.path)
        if self.path.startswith("/fonts/move?"):
            self.send_response(302)
            self.send_header("Location", "/play/" + self.path.partition("?")[2])
            self.send_header("Content-Length", "0")
            return self.end_headers()
        if self.path == "/fonts/oversized":
            self.send_response(200)
            self.send_header("X-Oversized", "x" * 20_000)
            self.send_header("Content-Length", "0")
            return self.end_headers()
        found = self.path == f"/assets/{self.server.name}.js"
        body = self.server.name.encode() if found else b"missing"
        self.send_response(200 if found else 404)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "public, max-age=31536000, immutable" if found else "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = do_GET


class Sites(ThreadingHTTPServer):
    def __init__(self, name, address):
        super().__init__(address, Build)
        self.name = name
        self.asked = []
        threading.Thread(target=self.serve_forever, args=(0.05,), daemon=True).start()

    def server_bind(self):
        # HTTPServer also looks the address up by name, which takes seconds for 127.0.0.2.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address

    def stop(self):
        self.shutdown()
        self.server_close()


@unittest.skipUnless(sys.platform == "linux", "requires the Linux loopback subnet")
class SitesReleaseTest(test_ready_nginx.GatewayFixture):
    """Two builds of Sites behind one headless Service name."""

    def setUp(self):
        self.old = Sites("old", ("127.0.0.2", 0))
        port = self.old.server_port
        self.new = Sites("new", ("127.0.0.3", port))
        self.surge = Sites("surge", ("127.0.0.4", port))
        for process in (self.old, self.new, self.surge):
            self.addCleanup(process.stop)
        self.names = PodNames("127.0.0.2", "127.0.0.3")
        self.addCleanup(self.names.server_close)
        self.addCleanup(self.names.shutdown)
        settings = {"GATEWAY_SITES_UPSTREAMS": f"sites-peers:{port}", "GATEWAY_RESOLVERS": DNS,
                    "GATEWAY_DNS_VALID_SECONDS": "1"}
        start = f"import os\nos.environ.update({settings!r})\n" + test_ready_nginx.START_GATEWAY
        with mock.patch.object(test_ready_nginx, "START_GATEWAY", start):
            super().setUp()
        self.expect_pool("/ping", b"A", b"B")
        self.wait_while("/assets/old.js", 502)

    def wait_while(self, path, status):
        deadline = time.monotonic() + 8
        while self.request(path)[0] == status and time.monotonic() < deadline:
            time.sleep(0.2)

    def assert_settles_on_404(self, path):
        """Six in a row: any order of the processes left answers the same."""
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if all(self.request(path)[0] == 404 for _ in range(6)):
                return
            time.sleep(0.2)
        self.fail(f"{path} still asks a stopped process")

    def test_each_build_gets_its_own_files_from_any_process(self):
        for _ in range(6):
            self.assertEqual(self.request("/assets/old.js"), (200, b"old"))
            self.assertEqual(self.request("/assets/new.js"), (200, b"new"))
            self.assertEqual(self.headers["Cache-Control"], "public, max-age=31536000, immutable")
            self.assertEqual(self.request("/assets/new.js", method="HEAD"), (200, b""))

    def test_a_file_no_process_has_is_a_404_that_is_not_stored(self):
        self.assertEqual(self.request("/assets/gone.js"), (404, b"missing"))
        self.assertEqual(self.headers.get_all("Cache-Control"), ["no-store"])
        self.assertEqual([process.asked.count("/assets/gone.js") for process in (self.old, self.new)], [1, 1])

    def test_only_reads_of_assets_ask_another_process(self):
        for method in ("POST", "PUT", "DELETE", "PATCH"):
            self.assertEqual(self.request("/assets/new.js", b"x", method)[0], 405, method)
        self.assertNotIn("/assets/new.js", self.old.asked + self.new.asked)
        for path in ("/fonts/gone.woff2", "/errors/gone.html"):
            self.assertEqual(self.request(path)[0], 404)
            self.assertEqual((self.old.asked + self.new.asked).count(path), 1)

    def test_a_redirect_that_repeats_a_long_query_passes(self):
        query = "q=" + "a" * 6_000
        self.assertEqual(self.request("/fonts/move?" + query)[0], 302)
        self.assertEqual(self.headers["Location"], "/play/" + query)

    def test_answers_nginx_refuses_withdraw_no_process(self):
        for _ in range(8):
            self.assertEqual(self.request("/fonts/oversized")[0], 502)
        for name in ("old", "new"):
            self.assertEqual(self.request(f"/assets/{name}.js"), (200, name.encode()))
        self.assertEqual(self.request("/fonts/gone.woff2")[0], 404)

    def test_processes_join_and_leave_by_name(self):
        self.assertEqual(self.request("/assets/surge.js")[0], 404)
        self.names.pods = ("127.0.0.2", "127.0.0.3", "127.0.0.4")
        self.expect_pool("/assets/surge.js", b"surge")
        # The process stops before its address leaves the name.
        self.old.stop()
        for _ in range(4):
            self.assertEqual(self.request("/assets/new.js"), (200, b"new"))
            self.assertEqual(self.request("/assets/surge.js"), (200, b"surge"))
        # 502 when the stopped process was the last one asked.
        self.assertIn(self.request("/assets/gone.js")[0], (404, 502))
        self.names.pods = ("127.0.0.3", "127.0.0.4")
        self.assert_settles_on_404("/assets/gone.js")
