"""Run as test_ready_nginx.py is run, with the gateway image's nginx: the first two tests need its patch."""
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest import mock

import test_ready_nginx


class SilentConnector(test_ready_nginx.Handler):
    """Accepts a socket and then never reads it, while its kernel stays up."""

    def do_GET(self):
        if self.path != "/ws":
            return super().do_GET()
        self.protocol_version = "HTTP/1.1"
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("X-Replica", self.server.name.decode())
        self.end_headers()
        self.wfile.flush()
        self.server.released.wait()


@unittest.skipUnless(sys.platform == "linux", "requires Linux socket options")
class ConnectorSocketTest(test_ready_nginx.GatewayFixture):
    def setUp(self):
        with mock.patch.object(test_ready_nginx, "Handler", SilentConnector):
            super().setUp()
        self.a.released = threading.Event()
        self.addCleanup(self.a.released.set)
        self.expect_pool("/ping", b"A", b"B")
        self.sock = self.open_socket()

    def test_an_idle_connector_is_probed(self):
        port = f":{self.a.server_port:04X}"
        rows = [line.split() for line in Path("/proc/net/tcp").read_text().splitlines()[1:]]
        # Timer 02 is keepalive, with the hundredths of a second left.
        timers = [row[5].split(":") for row in rows if row[2].endswith(port) and row[3] == "01"]
        due = [int(left, 16) for kind, left in timers if kind == "02"]
        self.assertEqual(len(due), 1, timers)
        self.assertLessEqual(due[0], 1500)

    def test_a_connector_that_takes_no_data_loses_the_socket(self):
        self.sock.settimeout(1)
        with self.assertRaises(TimeoutError):
            while True:
                self.sock.send(bytes(65536))
        self.sock.settimeout(45)
        try:
            self.assertEqual(self.sock.recv(1), b"")
        except ConnectionResetError:
            pass

    def test_a_withdrawn_connector_keeps_its_socket(self):
        self.a.connector, self.b.connector = False, True
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            self.sock.sendall(b"\x82\x80abcd")
            self.sock.settimeout(1)
            with self.assertRaises(TimeoutError):
                self.sock.recv(1)
