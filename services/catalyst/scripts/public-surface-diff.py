#!/usr/bin/env python3
"""Public-surface before/after proof for a change to what the statistics reader feeds.

Builds `catalyst` at a base and a head revision, runs each as `catalyst serve` against a local
NATS server and a throwaway PostgreSQL, feeds both the same fixed Pulse statistics stream (the
bytes a Pulse producer publishes), captures every public surface the stream reaches, normalizes
the volatile fields, and diffs the two captures. Everything stays on this machine: no client,
bot or request leaves it.

    python services/catalyst/scripts/public-surface-diff.py --head <ref-or-sha> [--base <ref-or-sha>]

The procedure, the table it prints and how to read it: services/catalyst/docs/public-surface-diff.md.
Standard library only.
"""
import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
EXE = ".exe" if os.name == "nt" else ""
GENESIS = "main"  # the node's REALM_NAME when unset
SNAPSHOTS_SUBJECT = "archipelago.statistics.snapshots.v1"
FRAME_LIMIT = 64 * 1024
HEADER_BYTES = 44

# ---------------------------------------------------------------------------------------------
# The fixed input: what the Pulse producer publishes. Positions are global metres; a parcel is 16 m.
# ---------------------------------------------------------------------------------------------
def wallet(n):
    return "0x" + f"{n:040x}"


# (wallet, x, y, z) for the legacy statistics peers (what /peers, /parcels and /islands show). They are
# Pulse members below, as on a real node: three Genesis members and two World members, so a revision
# that lists Genesis members only keeps part of each island.
PEERS = [
    (wallet(0xB1), 8.0, 1.0, 8.0),        # parcel 0,0
    (wallet(0xB2), 9.5, 1.0, 9.5),        # parcel 0,0
    (wallet(0xB3), 168.0, 1.0, 168.0),    # parcel 10,10
    (wallet(0xB4), -24.0, 1.0, 40.0),     # parcel -2,2
    (wallet(0xB5), 1608.0, 1.0, -1608.0),  # parcel 100,-101
]
# (id, peers, max_peers, centre, radius)
ISLANDS = [
    ("I-fixture-1", [wallet(0xB1), wallet(0xB2), wallet(0xB4)], 100, (0.0, 0.0, 0.0), 150.0),
    ("I-fixture-2", [wallet(0xB3), wallet(0xB5)], 50, (168.0, 0.0, 168.0), 75.0),
]
# (wallet, realm, position, parcel): Pulse sessions. Genesis, two World realms (one with the
# `.dcl.eth` suffix, one without), a custom realm, a session with no stated realm, and one
# that is not placed.
MEMBERS = [
    (wallet(0xB1), "main", (8.0, 1.0, 8.0), (0, 0)),
    (wallet(0xB2), "main", (9.5, 1.0, 9.5), (0, 0)),
    (wallet(0xB3), "main", (168.0, 1.0, 168.0), (10, 10)),
    (wallet(0xB4), "world-one.dcl.eth", (0.0, 1.0, 0.0), (0, 0)),
    (wallet(0xB5), "world-two", (16.0, 1.0, 16.0), (1, 1)),
    (wallet(0xB6), "custom-realm", (8.0, 1.0, 8.0), (0, 0)),
    (wallet(0xB7), None, (8.0, 1.0, 8.0), (0, 0)),
    (wallet(0xB8), "main", (0.0, 0.0, 0.0), None),
]
# The state the first snapshot holds, which the changes of the first phase bring to the one above: a peer
# elsewhere, two peers not there yet, other islands, a smaller population, members in other realms, one
# that is removed later.
FIRST_PEER = (PEERS[0][0], 200.0, 1.0, 200.0)
FIRST_PEER_COUNT = 3  # the first snapshot holds PEERS[:3]; the changes add the other two
FIRST_ISLANDS = [
    ("I-fixture-1", [wallet(0xB1), wallet(0xB2)], 100, (0.0, 0.0, 0.0), 90.0),
    ("I-fixture-2", [wallet(0xB3), wallet(0xB5)], 50, (168.0, 0.0, 168.0), 75.0),
]
FIRST_MEMBERS = ([MEMBERS[0], (MEMBERS[1][0], "world-two", (16.0, 1.0, 16.0), (1, 1))] + MEMBERS[2:6]
                 + [(wallet(0xB9), "main", (32.0, 1.0, 32.0), (2, 2))])
# The fixed state's count under each rule a revision may use: the legacy peers, every online
# member (the population total) and the Genesis members. None of them occurs in the first phase
# (3 peers, 7 members, 3 Genesis members), so seeing any one means the first phase has been applied.
FINAL_COUNTS = sorted({len(PEERS), len(MEMBERS), sum(1 for m in MEMBERS if m[1] == GENESIS)})
# The second phase, for the legacy peers and for the Genesis members (what the statistics routes list):
# changes sent during a gap move them far away and must not show; the snapshot that ends the gap
# displaces one of each; a change after it moves them back.
SECOND_PEER = (PEERS[3][0], -40.0, 1.0, 40.0)
SECOND_MEMBER = (MEMBERS[2][0], GENESIS, (184.0, 1.0, 168.0), (11, 10))
BOGUS_PEERS = [(PEERS[4][0], 5000.0, 1.0, 5000.0), (PEERS[1][0], -5000.0, 1.0, 5000.0)]
BOGUS_MEMBERS = [(MEMBERS[0][0], GENESIS, (5000.0, 1.0, 5000.0), (312, 312)),
                 (MEMBERS[1][0], GENESIS, (-5000.0, 1.0, 5000.0), (-313, 312))]
STAGES = ("during a gap", "after the snapshot that ends it", "after a change that follows")
STAGE_ROUTES = ("/peers", "/parcels", "/islands", "/core-status")
STAGE_WAIT_SECONDS = 30
SCENES = [  # (entity id, base parcel, parcels, title)
    ("fixture-scene-origin", "0,0", ["0,0"], "Fixture Origin"),
    ("fixture-scene-ten", "10,10", ["10,10"], "Fixture Ten"),
]


def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def field_len(number, payload):
    return varint(number << 3 | 2) + varint(len(payload)) + payload


def field_varint(number, value):
    return varint(number << 3) + varint(value)


def island_status(islands=None):
    data = b""
    for island_id, peers, max_peers, (x, y, z), radius in islands or ISLANDS:
        body = field_len(1, island_id.encode())
        for peer in peers:
            body += field_len(2, peer.encode())
        body += field_varint(3, max_peers)
        body += field_len(4, b"".join(varint(n << 3 | 5) + struct.pack("<f", v)
                                      for n, v in ((1, x), (2, y), (3, z))))
        body += varint(5 << 3 | 1) + struct.pack("<d", radius)
        data += field_len(1, body)
    return data


def discovery(now_ms, user_count):
    status = field_varint(1, now_ms) + field_len(2, b"fixture-pin") + field_varint(3, user_count)
    return field_len(1, b"pulse-fixture") + field_len(2, status)


def bits(position):
    return [struct.unpack("<Q", struct.pack("<d", v))[0] for v in position]


def member_json(wallet_, realm, position, parcel, updated_ms):
    return {"wallet": wallet_, "realm": realm, "position": bits(position),
            "parcel": list(parcel) if parcel else None, "updated_ms": updated_ms}


def peer_json(peer, index=0):
    address, x, y, z = peer
    return {"address": address, "position": bits((x, y, z)), "time": 1_700_000_000_000 + index}


def snapshot_state(now_ms, phase="final"):
    """`first`: the state the first-phase changes start from; `second`: final, with one peer and one
    Genesis member displaced."""
    peers = [FIRST_PEER if phase == "first" and i == 0 else SECOND_PEER if phase == "second" and i == 3 else p
             for i, p in enumerate(PEERS)]
    if phase == "first":
        peers = peers[:FIRST_PEER_COUNT]
    members = (FIRST_MEMBERS if phase == "first" else
               [SECOND_MEMBER if phase == "second" and i == 2 else m for i, m in enumerate(MEMBERS)])
    return {
        "peers": [peer_json(p, i) for i, p in enumerate(peers)],
        "islands": list(island_status(FIRST_ISLANDS if phase == "first" else ISLANDS)),
        "discovery": list(discovery(now_ms, FIRST_PEER_COUNT if phase == "first" else len(PEERS))),
        "members": [member_json(w, r, p, c, now_ms) for w, r, p, c in members],
        "taken_at_ms": now_ms,
    }


def frames(update, producer, sequence):
    payload = json.dumps(update, separators=(",", ":")).encode()
    size = FRAME_LIMIT - HEADER_BYTES
    count = -(-len(payload) // size)
    for index in range(count):
        yield (b"STS2" + producer.bytes + struct.pack("<QQQ", sequence, index, count)
               + payload[index * size:(index + 1) * size])


class Nats:
    """The few bytes of the NATS text protocol this tool needs: publish, and watch every subject. Every
    connection reads what the server sends, so it answers the server's PINGs and is never dropped as stale."""

    def __init__(self, port):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=10)
        self.file = self.sock.makefile("rb")
        self.file.readline()  # INFO
        self.sock.settimeout(None)  # the reader blocks until the server sends or the socket closes
        self.lock = threading.Lock()
        self.send(b'CONNECT {"verbose":false,"pedantic":false,"protocol":0,"echo":false}\r\n')
        self.seen = {}
        self.seen_lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()

    def send(self, data):
        with self.lock:
            self.sock.sendall(data)

    def publish(self, subject, payload):
        self.send(f"PUB {subject} {len(payload)}\r\n".encode() + payload + b"\r\n")

    def watch(self):
        self.send(b"SUB > 1\r\n")

    def _read(self):
        try:
            while True:
                line = self.file.readline()
                if not line:
                    return
                parts = line.split()
                if parts and parts[0] == b"PING":
                    self.send(b"PONG\r\n")
                elif parts and parts[0] == b"MSG":
                    subject, length = parts[1].decode(), int(parts[-1])
                    self.file.read(length + 2)
                    with self.seen_lock:
                        self.seen[subject] = self.seen.get(subject, 0) + 1
        except OSError:
            return

    def snapshot(self):
        with self.seen_lock:
            return dict(self.seen)

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class Feeder(threading.Thread):
    """Plays the Pulse producer: a snapshot, every kind of change, a gap and the snapshot that ends it.

    First phase: a snapshot of an earlier state, then the changes that bring it to the final state
    (peer, members, islands, discovery); only discovery changes follow, as the keepalive, so every
    surface shows what the changes made. Second phase (`gap_stages`): a change that skips a revision
    opens a gap, which makes the reader ignore changes until a snapshot arrives; the snapshot ends it
    and a change after it must apply again."""

    def __init__(self, nats):
        super().__init__(daemon=True)
        self.nats, self.stop = nats, threading.Event()
        self.producer = uuid.UUID("00000000-0000-4000-8000-0000000000f1")
        self.revision = 0
        self.lock = threading.Lock()
        self.paused = threading.Event()

    def send(self, update, skip=False):
        with self.lock:
            self.revision += 2 if skip else 1
            update = {k: dict(v, revision=self.revision) for k, v in update.items()}
            for frame in frames(update, self.producer, self.revision):
                self.nats.publish(SNAPSHOTS_SUBJECT, frame)

    def snapshot(self, phase):
        self.send({"Snapshot": {"state": snapshot_state(int(time.time() * 1000), phase)}})

    def change(self, change, skip=False):
        self.send({"Change": {"change": change}}, skip)

    def keepalive(self):
        self.change({"Discovery": list(discovery(int(time.time() * 1000), len(PEERS)))})

    def run(self):
        now_ms = int(time.time() * 1000)
        self.snapshot("first")
        self.change({"Peer": peer_json(PEERS[0])})
        for index in range(FIRST_PEER_COUNT, len(PEERS)):
            self.change({"Peer": peer_json(PEERS[index], index)})
        self.change({"Members": {
            "taken_at_ms": now_ms,
            "upserts": [member_json(w, r, p, c, now_ms) for w, r, p, c in (MEMBERS[1], MEMBERS[6], MEMBERS[7])],
            "removes": [FIRST_MEMBERS[-1][0]]}})
        self.change({"Islands": list(island_status(ISLANDS))})
        self.keepalive()
        while not self.stop.wait(1.0):
            if not self.paused.is_set():
                self.keepalive()

    def members(self, *members):
        now_ms = int(time.time() * 1000)
        self.change({"Members": {"taken_at_ms": now_ms, "removes": [],
                                 "upserts": [member_json(w, r, p, c, now_ms) for w, r, p, c in members]}})

    def gap_stages(self, capture):
        """Open a gap, end it with a snapshot, then send one more change. `capture(stage, previous)`
        captures after each; from the second stage on it first waits for `/peers` to change from
        `previous` (what the snapshot and the change after it must show) and returns what it read."""
        self.paused.set()
        with self.lock:
            pass  # a keepalive in flight has been sent
        self.change({"Peer": peer_json(BOGUS_PEERS[0])}, skip=True)
        self.change({"Peer": peer_json(BOGUS_PEERS[1])})
        self.members(*BOGUS_MEMBERS)
        # What a reader must ignore has no state to wait for: give it the time it takes to apply one.
        time.sleep(2)
        previous = capture(STAGES[0], None)
        self.snapshot("second")
        previous = capture(STAGES[1], previous)
        self.change({"Peer": peer_json(PEERS[3], 3)})
        self.members(MEMBERS[2])
        capture(STAGES[2], previous)
        self.paused.clear()


# ---------------------------------------------------------------------------------------------
# Surfaces.
# ---------------------------------------------------------------------------------------------
PEER = PEERS[0][0]
ISLAND = ISLANDS[0][0]
HTTP_SURFACES = []  # (name, method, path, headers)


def add(path, method="GET", headers=None, name=None):
    HTTP_SURFACES.append((name or f"{method} {path}", method, path, headers or {}))


for prefix in ("", "/comms", "/stats", "/archipelago-ea-stats"):
    for suffix in ("/parcels", "/peers", "/islands", f"/peers/{PEER}", f"/islands/{ISLAND}",
                   "/peers/0x000000000000000000000000000000000000dead", "/islands/absent",
                   "/hot-scenes", "/core-status", "/status", "/ping"):
        if prefix in ("/comms", "/stats") and suffix in ("/hot-scenes", "/core-status", "/status", "/ping"):
            continue
        add(prefix + suffix)
for suffix in ("/parcels", "/peers", "/islands"):
    add("/archipelago-ea-stats/comms" + suffix)
add("/stats/health")
for probe in ("live", "ready", "startup"):
    add(f"/health/{probe}")
add("/archipelago-ea-stats/stats/health")
add("/ws", name="GET /ws (no upgrade)")
add("/parcels", "HEAD")
add("/islands", "HEAD")
add("/parcels", "OPTIONS", {"Origin": "https://example.com", "Access-Control-Request-Method": "GET"},
    "OPTIONS /parcels (CORS preflight)")
add("/islands", "GET", {"Origin": "https://example.com"}, "GET /islands (Origin header)")
add("/hot-scenes", "GET", {"Origin": "https://example.com"}, "GET /hot-scenes (Origin header)")
for path in ("/about", "/lambdas/explore/realms", "/realm-provider-ea/about", "/realm-provider-ea/main",
             "/realm-provider-ea/main/about", "/realm-provider-ea/realms", "/live-data",
             "/health", "/presence/current", "/presence/current/scenes", "/presence/current/worlds",
             # The latest collector pass only: how many passes ran before it differs between runs.
             "/presence/worlds/history?world=world-one.dcl.eth&limit=1",
             f"/presence/scenes/history?pointer={SCENES[0][1]}&limit=1"):
    add(path)
# The worlds presence routes, at the root and under the worlds mount: a World member and a Genesis one.
for prefix in ("", "/worlds-content-server"):
    for member in (MEMBERS[3][0], MEMBERS[0][0]):
        add(f"{prefix}/wallet/{member}/connected-world")
add("/worlds-content-server/live-data")

# Header names that vary per request, and body fields (any depth, by key) that hold a clock,
# a counter of time or a process-local value. Every entry is printed by the run.
VOLATILE_HEADERS = {"date", "x-request-id", "x-trace-id", "traceparent"}
VOLATILE_KEYS = {"uptime", "uptimeSecs", "uptime_secs", "uptimeSeconds", "timestamp", "lastUpdated",
                 "takenAt", "taken_at", "currentTime", "current_time", "serverTime", "now", "startedAt",
                 "snapshotId", "snapshot_id", "id_ms", "lastPing", "last_ping"}
# Warnings the run prints about the changed files.
NOTES = []
# Part of every container name, so two runs on one Docker daemon never touch each other's containers.
RUN_ID = secrets.token_hex(4)


def free_ports(count):
    """`count` distinct free ports: every probe socket stays bound until all are picked."""
    probes = []
    try:
        for _ in range(count):
            s = socket.socket()
            probes.append(s)
            s.bind(("127.0.0.1", 0))
        return [s.getsockname()[1] for s in probes]
    finally:
        for s in probes:
            s.close()


def request(port, method, path, headers, timeout=30):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        connection.request(method, path, headers=headers)
        response = connection.getresponse()
        body = response.read()
        return {"status": response.status,
                "headers": sorted((k.lower(), v) for k, v in response.getheaders()),
                "body": body}
    except (OSError, http.client.HTTPException) as error:
        return {"status": f"error: {error.__class__.__name__}", "headers": [], "body": b""}
    finally:
        connection.close()


# The archipelago handshake: the client opens with `ClientPacket { challenge_request { address } }`
# (library/protocol/proto/decentraland/kernel/comms/v3/archipelago.proto) and the server answers with
# `ServerPacket { challenge_response { challenge_to_sign, already_connected } }`. The key is fixed, so
# `sec-websocket-accept` is the same on every run.
WS_KEY = base64.b64encode(b"public-surface-d").decode()  # 16 bytes, as RFC 6455 asks
WS_ADDRESS = wallet(0xC1)


def ws_frame(payload, opcode=0x2, mask=b"\x01\x02\x03\x04"):
    """One final client frame (clients mask what they send)."""
    size = len(payload)
    head = bytes([0x80 | opcode])
    if size < 126:
        head += bytes([0x80 | size])
    elif size < 1 << 16:
        head += bytes([0x80 | 126]) + struct.pack(">H", size)
    else:
        head += bytes([0x80 | 127]) + struct.pack(">Q", size)
    return head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))


def ws_layout(data):
    """(header length, payload length, opcode) of the frame at the start of `data`, once its header is complete."""
    if len(data) < 2:
        return None
    size, header = data[1] & 0x7F, 2
    if size == 126:
        if len(data) < 4:
            return None
        size, header = struct.unpack_from(">H", data, 2)[0], 4
    elif size == 127:
        if len(data) < 10:
            return None
        size, header = struct.unpack_from(">Q", data, 2)[0], 10
    if data[1] & 0x80:
        header += 4
    return header, size, data[0] & 0x0F


def protobuf_text(data, depth=0):
    """A protobuf message as `field: value` lines, nested messages indented. A length-delimited field
    is a string when it is printable UTF-8 and a message otherwise."""
    lines, i = [], 0

    def read_varint():
        nonlocal i
        value, shift = 0, 0
        while True:
            if i >= len(data):
                raise ValueError("truncated varint")
            b = data[i]
            i += 1
            value |= (b & 0x7F) << shift
            shift += 7
            if not b & 0x80:
                return value
    while i < len(data):
        key = read_varint()
        number, kind = key >> 3, key & 7
        pad = "  " * depth
        if kind == 0:
            lines.append(f"{pad}{number}: {read_varint()}")
        elif kind in (1, 5):
            width = 8 if kind == 1 else 4
            if i + width > len(data):
                raise ValueError("truncated field")
            lines.append(f"{pad}{number}: 0x{data[i:i + width].hex()}")
            i += width
        elif kind == 2:
            size = read_varint()
            chunk = data[i:i + size]
            i += size
            if len(chunk) < size:
                raise ValueError("truncated field")
            try:
                text = chunk.decode("utf-8")
                printable = text.isprintable()
            except UnicodeDecodeError:
                printable = False
            if printable:
                lines.append(f"{pad}{number}: {json.dumps(text)}")
            else:
                lines.append(f"{pad}{number} {{")
                lines.extend(protobuf_text(chunk, depth + 1))
                lines.append(f"{pad}}}")
        else:
            raise ValueError(f"wire type {kind}")
    return lines


def ws_message_text(opcode, payload):
    if opcode == 0x2:
        try:
            return "binary ServerPacket\n" + "\n".join(protobuf_text(payload))
        except ValueError as error:
            return f"binary, not a protobuf message ({error}): {payload.hex()}"
    if opcode == 0x8:
        code = struct.unpack_from(">H", payload)[0] if len(payload) >= 2 else None
        return f"close {code} {payload[2:].decode('utf-8', 'replace')}"
    return f"opcode {opcode}: {payload.decode('utf-8', 'replace')}"


def websocket_challenge(port):
    """Upgrade `/ws`, send a challenge request for a fixture wallet and capture the upgrade response
    and the server's first message (the challenge, decoded)."""
    request_packet = field_len(1, field_len(1, WS_ADDRESS.encode()))
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=10) as s:
            s.sendall((f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
                       f"Connection: Upgrade\r\nSec-WebSocket-Key: {WS_KEY}\r\n"
                       f"Sec-WebSocket-Version: 13\r\n\r\n").encode())
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = s.recv(4096)
                if not chunk:
                    break
                data += chunk
            head, _, frame = data.partition(b"\r\n\r\n")
            head_lines = head.decode("latin-1").split("\r\n")
            headers = sorted((k.strip().lower(), v.strip())
                             for k, _, v in (line.partition(":") for line in head_lines[1:]))
            if head_lines[0].split(" ")[1:2] != ["101"]:
                return {"status": head_lines[0], "headers": headers, "body": frame}
            s.sendall(ws_frame(request_packet))
            while (shape := ws_layout(frame)) is None or len(frame) < shape[0] + shape[1]:
                chunk = s.recv(4096)
                if not chunk:
                    break
                frame += chunk
            shape = ws_layout(frame)
            if shape is None or len(frame) < shape[0] + shape[1]:
                body = f"no complete message before the socket closed ({len(frame)} bytes)"
            else:
                body = ws_message_text(shape[2], frame[shape[0]:shape[0] + shape[1]])
            return {"status": head_lines[0], "headers": headers, "body": body.encode()}
    except OSError as error:
        return {"status": f"error: {error.__class__.__name__}", "headers": [], "body": b""}


def metrics_series(text):
    """Each exposed series: `name{labels}` -> value text."""
    series = {}
    for line in text.splitlines():
        if line and not line.startswith("#"):
            name, _, value = line.rpartition(" ")
            series[name] = value
    return series


# ---------------------------------------------------------------------------------------------
# Normalization.
# ---------------------------------------------------------------------------------------------
def scrub_text(text, used):
    """Replace the scalar value of each VOLATILE_KEYS key in a JSON body, in place: the rest of the body,
    its field order, spacing and number spelling, stays exactly as the server wrote it."""
    pattern = re.compile(r'("(' + "|".join(re.escape(k) for k in VOLATILE_KEYS) + r')"\s*:\s*)'
                         r'("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)')

    def replace(match):
        value = match.group(3)
        kind = ("string" if value.startswith('"') else "bool" if value in ("true", "false") else
                "null" if value == "null" else "float" if re.search(r"[.eE]", value) else "int")
        used.add(f"body field `{match.group(2)}`")
        return f'{match.group(1)}"<volatile:{kind}>"'
    return pattern.sub(replace, text)


# A listener port after a loopback host name, never a bare number (a JSON count may equal a port).
LOOPBACK = r"(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])"
# The `/ws` challenge to sign: `dcl-` and 32 random bytes in hex.
CHALLENGE = re.compile(r"dcl-[0-9a-f]{64}")


def replace_ports(text, ports, used):
    for port in ports:
        pattern = rf"({LOOPBACK}):{port}(?!\d)"
        if re.search(pattern, text):
            used.add("listener port")
            text = re.sub(pattern, r"\1:<port>", text)
    return text


def normalize(capture, ports, used):
    """Returns (headers, body text) with only the listed volatile parts replaced; the body is otherwise as served."""
    headers = []
    for key, value in capture["headers"]:
        if key in VOLATILE_HEADERS:
            used.add(f"header `{key}`")
            value = "<volatile>"
        headers.append(f"{key}: {replace_ports(value, ports, used)}")
    text = capture["body"].decode("utf-8", "replace")
    if CHALLENGE.search(text):
        used.add("the `/ws` challenge nonce")
        text = CHALLENGE.sub("dcl-<nonce>", text)
    ported = replace_ports(text, ports, used)
    resized = ported != text  # a rewritten body's length is not compared, whatever the replacement's length
    text = ported
    scrubbed = scrub_text(text, used)
    resized = resized or scrubbed != text
    text = scrubbed
    if resized:
        used.add("header `content-length` (when the body was rewritten)")
        headers = [h if not h.startswith("content-length:") else "content-length: <body-length-dependent>" for h in headers]
    return headers, text


# `XFamily::new("name"`, the helpers `counter("name"`, `gauge("name"` and `histogram("name"`, and the
# macros `counter!("name"`, `gauge!("name"` and `histogram!("name"` (also as `dcl_metrics::counter!`).
DECLARATION = re.compile(
    r'(?:(?:Counter|Gauge|Histogram)Family(?:<\d+>)?::new|\b(?:counter|gauge|histogram)!?)\(\s*"([a-z0-9_]+)"')


def linked_crates(tree):
    """The source folders of `catalyst` and of every path dependency it links (not dev-dependencies),
    followed through each crate's own manifest: the code `serve`'s metrics registry can hold."""
    import tomllib
    start = tree / "services" / "catalyst"
    workspace = tomllib.loads((start / "Cargo.toml").read_text(encoding="utf-8")).get("workspace", {}).get("dependencies", {})
    seen, queue = set(), [start]
    while queue:
        crate = Path(os.path.normpath(queue.pop()))
        if crate in seen or not (crate / "Cargo.toml").exists():
            continue
        seen.add(crate)
        manifest = tomllib.loads((crate / "Cargo.toml").read_text(encoding="utf-8"))
        tables = [manifest.get("dependencies", {})] + [t.get("dependencies", {}) for t in manifest.get("target", {}).values()]
        for deps in tables:
            for name, spec in deps.items():
                if not isinstance(spec, dict):
                    continue
                if spec.get("workspace") and isinstance(workspace.get(name), dict) and "path" in workspace[name]:
                    queue.append(start / workspace[name]["path"])
                elif "path" in spec:
                    queue.append(crate / spec["path"])
    return sorted(seen)


def declared_families(tree):
    """Metric family names declared in the sources of the crates `catalyst` links (see DECLARATION)."""
    names = set()
    for crate in linked_crates(tree):
        for folder, dirs, files in os.walk(crate):
            # Skip build output, test-only code and crates of their own nested in this folder.
            dirs[:] = [d for d in dirs if not (Path(folder) / d / "Cargo.toml").exists() and not (
                Path(folder) == crate and d in ("target", "tests", "benches", "examples")) and d != "node_modules"]
            for file in files:
                if file.endswith(".rs"):
                    text = (Path(folder) / file).read_text(encoding="utf-8", errors="replace")
                    names.update(DECLARATION.findall(text))
    return names


def digest(headers, body):
    return hashlib.sha256((("\n".join(headers)) + "\n\n" + body).encode()).hexdigest()[:8]


# ---------------------------------------------------------------------------------------------
# Processes.
# ---------------------------------------------------------------------------------------------
def run(command, **kwargs):
    return subprocess.run(command, check=True, text=True, **kwargs)


def raise_windows_stack(binary, size=256 << 20):
    """A debug `catalyst serve` overflows the 1 MiB main-thread stack Windows gives an executable.
    Raise the reserve in the copy's PE header (what `editbin /STACK` does); source and build stay as is."""
    with open(binary, "r+b") as f:
        head = f.read(4096)
        pe = struct.unpack_from("<I", head, 0x3C)[0]
        optional = pe + 24
        if head[pe:pe + 4] != b"PE\0\0" or struct.unpack_from("<H", head, optional)[0] != 0x20B:
            raise SetupError(f"{binary}: not a PE32+ executable")
        f.seek(optional + 72)
        f.write(struct.pack("<Q", size))


def toolchain_channel():
    """The Rust pin of the catalyst workspace (`services/catalyst/rust-toolchain.toml`)."""
    import tomllib
    text = (ROOT / "services" / "catalyst" / "rust-toolchain.toml").read_text(encoding="utf-8")
    return tomllib.loads(text)["toolchain"]["channel"]


# What a native build may see of the shell: the tool chain, its caches and the Windows basics. The head's
# build scripts and proc macros run on this machine, so no token, agent socket or database URL reaches them.
BUILD_ENV_NAMES = {"PATH", "PATHEXT", "HOME", "USERPROFILE", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
                   "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
                   "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
                   "COMMONPROGRAMFILES(X86)", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
                   "PROTOC", "PROTOC_INCLUDE", "LIBCLANG_PATH", "PKG_CONFIG_PATH", "CC", "CXX", "AR",
                   "LD_LIBRARY_PATH", "INCLUDE", "LIB", "LIBPATH", "RUSTC", "RUSTC_WRAPPER", "RUSTFLAGS",
                   "RUSTDOCFLAGS", "SCCACHE_DIR"}
BUILD_ENV_PREFIXES = ("CARGO_", "RUSTUP_", "OPENSSL_", "VCPKG_", "VS", "VCTOOLS", "WINDOWSSDK", "UCRT")


def build_env(worktree):
    env = {k: v for k, v in os.environ.items()
           if k.upper() in BUILD_ENV_NAMES or k.upper().startswith(BUILD_ENV_PREFIXES)}
    env["DCL_ONE_ROOT"] = str(worktree)
    return env


def store_binary(built, binary):
    """Copy a built binary into the store under a temporary name first, so an aborted copy is never reused."""
    partial = binary.with_name(binary.name + ".partial")
    shutil.copy2(built, partial)
    os.replace(partial, binary)


def build(worktree, sha, store, args):
    binary = store / f"catalyst-{sha[:12]}{EXE}"
    if binary.exists() and not args.rebuild:
        print(f"  using built {binary.name}")
        if os.name == "nt":
            raise_windows_stack(binary)
        return binary
    print(f"  cargo build -p catalyst --bin catalyst at {sha[:12]} (first build is slow)")
    cargo = ["cargo", "build", "-p", "catalyst", "--bin", "catalyst", "-j", str(args.jobs)]
    run(cargo, cwd=worktree / "services" / "catalyst", env=build_env(worktree))
    target = Path(os.environ.get("CARGO_TARGET_DIR") or worktree / "services" / "catalyst" / "target")
    built = target / "debug" / f"catalyst{EXE}"
    if not built.exists():  # a workspace-level target
        built = worktree / "target" / "debug" / f"catalyst{EXE}"
    store_binary(built, binary)
    if os.name == "nt":
        raise_windows_stack(binary)
    return binary


def build_linux(worktree, sha, store, args):
    """Build the Linux binary in a container: the sources mounted read-only, target and cargo home on the host."""
    binary = store / f"catalyst-{sha[:12]}-linux"
    if binary.exists() and not args.rebuild:
        print(f"  using built {binary.name}")
        return binary
    target, cargo_home = Path(args.linux_target), Path(args.linux_cargo_home)
    target.mkdir(parents=True, exist_ok=True)
    cargo_home.mkdir(parents=True, exist_ok=True)
    print(f"  cargo build in {args.linux_image} at {sha[:12]} (first build is slow)")
    # Each revision is mounted at a path of its own: cargo judges a path package fresh by file times, so two
    # revisions at one path would let the second reuse the first one's build.
    src = f"/src/{sha[:12]}"
    user = ["--user", f"{os.getuid()}:{os.getgid()}"] if os.name != "nt" else []
    name = f"psd-build-{sha[:12]}-{RUN_ID}"
    try:
        # RUSTUP_TOOLCHAIN: the image's own toolchain, so the components and targets that
        # rust-toolchain.toml lists for other builds are not downloaded into each container.
        run(["docker", "run", "--rm", "--name", name, *user, "-v", f"{worktree}:{src}:ro", "-v", f"{target}:/target",
             "-v", f"{cargo_home}:/cargo", "-e", "CARGO_HOME=/cargo", "-e", "CARGO_TARGET_DIR=/target",
             "-e", "CARGO_INCREMENTAL=0", "-e", f"RUSTUP_TOOLCHAIN={toolchain_channel()}",
             "-e", f"DCL_ONE_ROOT={src}", "-w", f"{src}/services/catalyst",
             args.linux_image, "cargo", "build", "-p", "catalyst", "--bin", "catalyst", "-j", str(args.jobs)],
            env=dict(os.environ, MSYS_NO_PATHCONV="1"))
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    store_binary(target / "debug" / "catalyst", binary)
    return binary


def ensure_worktree(sha, work):
    path = work / sha[:12]
    if (path / ".git").exists():
        return path
    # A registration whose folder is gone would refuse the add; a folder left without `.git` is replaced.
    run(["git", "-C", str(ROOT), "worktree", "prune"])
    if path.exists():
        shutil.rmtree(path)
    run(["git", "-C", str(ROOT), "-c", "core.longpaths=true", "worktree", "add", "--force", "--quiet", "--detach", str(path), sha],
        stdout=subprocess.DEVNULL)
    return path


class Services:
    """A NATS server and a PostgreSQL server for the whole run; each side gets its own database."""

    def __init__(self, args):
        self.args = args
        self.procs = []
        self.container = None

    def start(self):
        nats_bin = self.args.nats_bin or os.environ.get("ARCHIPELAGO_NATS_SERVER_BIN") or shutil.which("nats-server")
        if not nats_bin and not self.args.linux_container:
            raise SetupError("a NATS server binary is needed: --nats-bin or ARCHIPELAGO_NATS_SERVER_BIN")
        self.nats_bin = nats_bin
        if self.args.linux_container:  # one PostgreSQL per side, in that side's network namespace
            self.admin_url = "postgres://postgres@127.0.0.1:5432/postgres"
            return
        self.container = f"psd-pg-{RUN_ID}"
        [self.pg_port] = free_ports(1)
        run(["docker", "run", "-d", "--name", self.container, "--tmpfs", "/var/lib/postgresql",
             "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-p", f"127.0.0.1:{self.pg_port}:5432",
             self.args.pg_image, "-c", "fsync=off", "-c", "max_connections=300"],
            stdout=subprocess.DEVNULL, env=dict(os.environ, MSYS_NO_PATHCONV="1"))
        wait_pg(self.container)
        self.admin_url = f"postgres://postgres@127.0.0.1:{self.pg_port}/postgres"

    def psql(self, database, sql):
        out = subprocess.run(["docker", "exec", "-i", self.container, "psql", "-U", "postgres", "-d", database,
                              "-At", "-v", "ON_ERROR_STOP=1"], input=sql, capture_output=True, text=True)
        if out.returncode:
            raise RuntimeError(out.stderr)
        return out.stdout

    def stop(self):
        if self.container:
            subprocess.run(["docker", "rm", "-f", self.container], capture_output=True)


def wait_pg(container):
    """PostgreSQL answers twice in a row (the init server restarts once); fails after two minutes."""
    streak = 0
    for _ in range(120):
        ready = subprocess.run(["docker", "exec", container, "psql", "-U", "postgres", "-c", "select 1"],
                               capture_output=True).returncode == 0
        streak = streak + 1 if ready else 0
        if streak >= 2:
            return
        time.sleep(1)
    raise RuntimeError(f"PostgreSQL in {container} did not become ready")


def wait_for(check, seconds, what):
    end = time.time() + seconds
    while time.time() < end:
        try:
            if check():
                return
        except OSError:
            pass
        time.sleep(0.25)
    raise RuntimeError(f"timed out waiting for {what}")


def capture_side(label, binary, services, args, out):
    """One serve process fed the fixed stream; returns the raw capture of every surface."""
    work = Path(tempfile.mkdtemp(prefix=f"psd-{label}-", dir=args.scratch))
    nats_port, api, metrics = free_ports(3)
    database = f"psd_{label}".replace("-", "_")
    linux = args.linux_container
    suffix = f"{label}-{RUN_ID}"
    containers, procs = [], []
    log = watcher = publisher = feeder = None
    try:
        if linux:
            # NODE_POSTURE=journey reaches no host but loopback, so NATS, PostgreSQL and serve of one side
            # share the network namespace of the NATS container, which publishes the API and bus ports.
            nats_name = f"psd-nats-{suffix}"
            containers.append(nats_name)
            run(["docker", "run", "-d", "--name", nats_name, "-p", f"127.0.0.1:{nats_port}:4222",
                 "-p", f"127.0.0.1:{api}:{api}", args.nats_image], stdout=subprocess.DEVNULL)
            pg_name = f"psd-pg-{suffix}"
            containers.append(pg_name)
            run(["docker", "run", "-d", "--name", pg_name, "--network", f"container:{nats_name}",
                 "--tmpfs", "/var/lib/postgresql", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", args.pg_image,
                 "-c", "fsync=off", "-c", "max_connections=300"], stdout=subprocess.DEVNULL)
            wait_pg(pg_name)
            services.container = pg_name
        else:
            services.psql("postgres", f"CREATE DATABASE {database};")
            nats = subprocess.Popen([services.nats_bin, "-a", "127.0.0.1", "-p", str(nats_port)],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            procs.append(nats)
        if linux:
            services.psql("postgres", f"CREATE DATABASE {database};")
        url = services.admin_url.rsplit("/", 1)[0] + "/" + database
        log = (out / f"{label}-serve.log").open("wb")
        wait_for(lambda: socket.create_connection(("127.0.0.1", nats_port), timeout=1).close() or True, 20, "NATS")
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "HOME") if k in os.environ}
        if linux:
            env = {}
            url = f"postgres://postgres@127.0.0.1:5432/{database}"
        env.update({
            "NODE_POSTURE": "journey", "ARCHIPELAGO_CONTROL_V4_AUDIENCE": "psd-fixture",
            "NATS_URL": "nats://127.0.0.1:4222" if linux else f"nats://127.0.0.1:{nats_port}", "DATABASE_URL": url,
            "PG_POOL_SIZE": "8", "HTTP_SERVER_HOST": "0.0.0.0" if linux else "127.0.0.1", "HTTP_SERVER_PORT": str(api),
            "SERVE_METRICS_BIND": f"127.0.0.1:{metrics}", "PUBLIC_URL": f"http://127.0.0.1:{api}",
            "STORAGE_ROOT_FOLDER": str(work / "content"), "AB_CDN_CACHE_DIR": str(work / "ab-cdn"),
            "PROFILE_IMAGES_CACHE_DIR": str(work / "profile-images"),
            "BVIMPOSTERS_STORE_ROOT": str(work / "imposters"),
            "SESSION_SECRET": "a" * 64, "ENCRYPTION_KEY": "b" * 64, "RUST_LOG": "warn",
            "PRESENCE_COLLECTOR_ENABLED": "true", "PRESENCE_SNAPSHOT_INTERVAL_SECS": "2",
        })
        if linux:
            serve_name = f"psd-serve-{suffix}"
            containers.append(serve_name)
            flags = [x for k, v in env.items() for x in ("-e", f"{k}={v}")]
            mount = ["-v", f"{binary.parent}:/bin-store:ro"]
            containers.append(f"psd-schema-{suffix}")
            schema = subprocess.run(["docker", "run", "--rm", "--name", f"psd-schema-{suffix}",
                                     "--network", f"container:{nats_name}", *mount, *flags,
                                     args.linux_image, f"/bin-store/{binary.name}", "schema", "apply"],
                                    capture_output=True, text=True, env=dict(os.environ, MSYS_NO_PATHCONV="1"))
        else:
            schema = subprocess.run([str(binary), "schema", "apply"], env=env, capture_output=True, text=True)
        if schema.returncode:
            raise RuntimeError(f"{label}: schema apply failed: {schema.stderr[-800:]}")
        if linux:
            run(["docker", "run", "-d", "--name", serve_name, "--network", f"container:{nats_name}", *mount, *flags, args.linux_image, f"/bin-store/{binary.name}", "serve"],
                stdout=subprocess.DEVNULL, env=dict(os.environ, MSYS_NO_PATHCONV="1"))
            serve = None
        else:
            serve = subprocess.Popen([str(binary), "serve"], env=env, stdout=log, stderr=log)
            procs.append(serve)

        def healthy():
            if linux:
                running = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", serve_name],
                                         capture_output=True, text=True).stdout.strip()
                if running != "true":
                    raise RuntimeError(f"{label} serve exited early: {subprocess.run(['docker', 'logs', '--tail', '20', serve_name], capture_output=True, text=True)}")
            elif serve.poll() is not None:
                raise RuntimeError(f"{label} serve exited early; see {out / (label + '-serve.log')}")
            return request(api, "GET", "/health", {})["status"] == 200
        wait_for(healthy, 120, f"{label} serve /health")
        seed = "".join(
            "INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, entity_metadata, "
            "entity_timestamp, entity_pointers, local_timestamp, auth_chain) VALUES "
            f"('{wallet(1)}', 'v3', 'scene', '{eid}', "
            f"'{json.dumps({'v': {'scene': {'base': base, 'parcels': parcels}, 'display': {'title': title}}})}'::jsonb, "
            f"'2026-01-01', ARRAY['{base}'], '2026-01-01', '[]'::json);"
            f"INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ('{base}', '{eid}', 'scene');"
            for eid, base, parcels, title in SCENES)
        services.psql(database, seed)
        watcher = Nats(nats_port)
        watcher.watch()
        publisher = Nats(nats_port)
        feeder = Feeder(publisher)
        feeder.start()
        # The first phase has been applied once `/core-status` shows one of the final counts (the members or
        # the discovery change) and `/islands` the final radius of the first island (the islands change).
        radius = b'"radius":%d' % ISLANDS[0][4]
        wait_for(lambda: any(b'"userCount":%d' % n in request(api, "GET", "/core-status", {})["body"].replace(b" ", b"") for n in FINAL_COUNTS)
                 and radius in request(api, "GET", "/islands", {})["body"].replace(b" ", b"").replace(b".0,", b","),
                 60, "the fixed stream (is the head's bus wire the one this script sends?)")
        time.sleep(1.5)
        raw = {}
        for name, method, path, headers in HTTP_SURFACES:
            if not path.startswith("/presence"):  # asked once the first pass has run, below
                raw[name] = request(api, method, path, headers)
        raw["WebSocket /ws: upgrade, then the answer to a challenge request"] = websocket_challenge(api)

        def capture_stage(stage, previous):
            # A stage that must change `/peers` is read once it has (the base must get there; a head
            # that never does is captured as it is and differs). Never on a fixed delay alone.
            if previous is not None:
                end = time.time() + STAGE_WAIT_SECONDS
                while request(api, "GET", "/peers", {})["body"] == previous and time.time() < end:
                    time.sleep(0.25)
                if request(api, "GET", "/peers", {})["body"] == previous and label != "head":
                    raise RuntimeError(f"{label}: /peers did not change {STAGE_WAIT_SECONDS} s into the stage "
                                       f"'{stage}', so the stage would prove nothing")
            for route in STAGE_ROUTES:
                raw[f"GET {route} ({stage})"] = request(api, "GET", route, {})
            return raw[f"GET /peers ({stage})"]["body"]
        feeder.gap_stages(capture_stage)
        marker = services.psql(database, "SELECT (now() at time zone 'utc')::text;").strip()
        # The presence archive: wait for the collector's pass, then read the routes and the tables.
        # Wait in the database, so no request to the presence routes comes before the first pass.
        wait_for(lambda: services.psql(database, f"SELECT count(*) FROM presence.snapshots WHERE peers_count IN ({', '.join(map(str, FINAL_COUNTS))}) AND taken_at > '{marker}';").strip() not in ("", "0"),
                 90, "a presence snapshot")
        for name, method, path, headers in HTTP_SURFACES:
            if path.startswith("/presence"):
                raw[name] = request(api, method, path, headers)
        def scrape_once():
            if linux:  # the metrics listener is loopback only: read it from inside the container
                got = subprocess.run(["docker", "exec", serve_name, "curl", "-s", "-m", "20", "-w", "\n%{http_code}",
                                      f"http://127.0.0.1:{metrics}/metrics"], capture_output=True)
                body, _, code = got.stdout.rpartition(b"\n")
                return {"status": int(code or 0), "headers": [], "body": body}
            return request(metrics, "GET", "/metrics", {}, timeout=8)
        # The connector gauges are refreshed on a tick: scrape once they show the fed stream.
        end = time.time() + 60
        scrape = scrape_once()
        while scrape["status"] == 200 and f"dcl_connector_peers {len(PEERS)}\n".encode() not in scrape["body"] \
                and time.time() < end:
            time.sleep(2)
            scrape = scrape_once()
        raw["GET /metrics (series)"] = {"status": scrape["status"], "headers": [], "body": scrape["body"]}
        tables = services.psql(database, "SELECT table_name FROM information_schema.tables "
                                         "WHERE table_schema='presence' ORDER BY 1;").split()
        latest = f"(SELECT max(id) FROM presence.snapshots WHERE peers_count IN ({', '.join(map(str, FINAL_COUNTS))}) AND taken_at > '{marker}')"
        for table in tables:
            # Only the latest complete pass: how many passes ran before it differs between runs.
            where = {"snapshots": f"WHERE t.id = {latest}"}.get(table, "")
            if not where and services.psql(database, "SELECT 1 FROM information_schema.columns WHERE table_schema='presence' "
                                           f"AND table_name='{table}' AND column_name='snapshot_id';").strip():
                where = f"WHERE t.snapshot_id = {latest}"
            rows = services.psql(database, (
                "SELECT coalesce(jsonb_agg(r ORDER BY r::text),'[]') FROM (SELECT to_jsonb(t) - "
                # `date`: daily_stats is the day before the collector's pass (UTC), so a run across midnight changes it.
                f"ARRAY['id','snapshot_id','taken_at','created_at','updated_at','last_ping','date'] AS r FROM presence.{table} t {where}) q;"))
            raw[f"presence.{table} (rows)"] = {"status": 200, "headers": [], "body": rows.strip().encode()}
        feeder.stop.set()
        subjects = {re.sub(r"^_INBOX\..*", "_INBOX.<id>", s): n for s, n in watcher.snapshot().items()
                    if s != SNAPSHOTS_SUBJECT}
        raw["NATS subjects serve published"] = {"status": 200, "headers": [], "body": json.dumps(sorted(subjects)).encode()}
        # A serve that died during the capture answered errors that are not a verdict.
        healthy()
        watcher.close()
        publisher.close()
        return raw, [api, metrics, nats_port]
    finally:
        if feeder:
            feeder.stop.set()
        for client in (watcher, publisher):
            if client:
                client.close()
        for name in containers:
            if name.startswith("psd-serve-"):
                with open(out / f"{label}-serve.log", "wb") as f:
                    logs = subprocess.run(["docker", "logs", name], capture_output=True)
                    f.write(logs.stdout + logs.stderr)
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
        for proc in reversed(procs):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(10)
                except subprocess.TimeoutExpired:
                    proc.kill()
        if log:
            log.close()
        shutil.rmtree(work, ignore_errors=True)


# Series whose value depends on timing or on the process, not on the input: the value is replaced,
# the series name, labels, HELP and TYPE lines stay exact. Each rule that fires is printed.
VOLATILE_METRICS = [
    ("process and runtime gauges", re.compile(r"^(process_|tokio_|jemalloc_|allocator_)")),
    ("histogram sums, counts and buckets", re.compile(r"_(sum|count|bucket)$")),
    ("request counters (the driver polls until a server answers)", re.compile(r"^dcl_http_requests_total$")),
    ("recovery pass counters (a periodic pass)", re.compile(r"^comms_presence_recovery_passes_total$")),
    ("ages, uptimes and timestamps", re.compile(r"(_age_seconds|uptime|_timestamp|_last_success|_last_seen|_since)")),
]


# Families whose set of series depends on which periodic job has run yet: the series lines are
# dropped (their HELP and TYPE lines stay). Every `dcl_job_*` family gains a worker's series when
# that worker first runs or takes a lease, so a job added on `main` shows up in one capture only.
TIMING_FAMILIES = re.compile(r"^(dcl_job_|dcl_content_server_snapshot_generation_time)")

# Request series of answers the driver may or may not see: it polls until a server is ready, and a
# gap case can be read before or after the answer turns 503, so a 503 series exists in some runs
# only. Each route's status is compared in its own capture, so these lines are dropped.
POLLED_STATUS_SERIES = re.compile(r'^dcl_http_request[a-z_]*\{.*status_code="503"')


def normalize_metrics(text, used):
    lines = []
    histograms = {m.group(1) for m in re.finditer(r"^# TYPE (\S+) histogram$", text, re.M)}
    for line in text.splitlines():
        if line and not line.startswith("#"):
            name, _, value = line.rpartition(" ")
            bare = re.sub(r"\{.*", "", name)
            if TIMING_FAMILIES.search(bare):
                used.add("metric series: periodic-job run and snapshot-generation families (which jobs have run yet)")
                continue
            if POLLED_STATUS_SERIES.search(name):
                used.add("metric series: HTTP request series of 503 answers (seen while polling, in some runs only)")
                continue
            histogram_part = re.sub(r"_(sum|count|bucket)$", "", bare) in histograms and bare not in histograms
            for rule, pattern in VOLATILE_METRICS:
                if rule.startswith("histogram") and not histogram_part:
                    continue
                if pattern.search(bare):
                    used.add(f"metric values: {rule}")
                    line = f"{name} <volatile>"
                    break
        lines.append(line)
    return "\n".join(sorted(lines))


def normalized(raw, ports):
    used = set()
    result = {}
    for name, capture in raw.items():
        if name == "GET /metrics (series)":
            result[name] = ([], normalize_metrics(capture["body"].decode("utf-8", "replace"), used), capture)
            continue
        headers, body = normalize(capture, ports, used)
        result[name] = (headers, f"status {capture['status']}\n{body}", capture)
    return result, used


def summary(headers, body, capture):
    status = str(capture["status"])
    text = body.split("\n", 1)[1] if body.startswith("status ") else body
    flat = " ".join(text.split())
    return f"{status} · {len(capture['body'])} B · {digest(headers, body)} · `{flat[:48].replace('|', '/')}`".replace("``", "")


ABSENT = ([], "<absent>", {"status": "absent", "body": b""})
METRICS = "GET /metrics (series)"


def metrics_row(b, h, expect, require=False):
    """(before, after, same, note, added series) for the scrape of the base and of the head."""
    ok_b, ok_h = b[2]["status"] == 200, h[2]["status"] == 200
    if not ok_b and not ok_h and require:
        return (f"{b[2]['status']}", f"{h[2]['status']}", "failed", "the scrape failed on both sides", [])
    if not ok_b and not ok_h:
        return ("not captured", "not captured", "n/a",
                f"scrape not captured ({b[2]['status']}/{h[2]['status']}); see the declared families row", [])
    if ok_b != ok_h:
        return (f"{b[2]['status']}", f"{h[2]['status']}", False, "the scrape failed on one side only", [])
    before, after = metrics_series(b[1]), metrics_series(h[1])
    family = lambda k: re.sub(r"\{.*", "", k)
    base_name = lambda n: re.sub(r"_(bucket|count|sum)$", "", n)
    added = sorted({family(k) for k in after} - {family(k) for k in before})
    removed_families = sorted({family(k) for k in before} - {family(k) for k in after})
    new = set(added) | {base_name(n) for n in added}
    series_added = sorted(set(after) - set(before))
    series_removed = sorted(set(before) - set(after))
    stray_added = [k for k in series_added if family(k) not in added]  # a new label set of an old family
    changed = sorted(k for k in before if k in after and before[k] != after[k])
    meta = lambda t: {line for line in t.splitlines() if line.startswith("# ")}
    meta_changed = sorted(line for line in meta(b[1]) ^ meta(h[1]) if not any(f" {n} " in line + " " for n in new))
    unexpected = [n for n in added if not (expect and (re.search(expect, n) or re.search(expect, base_name(n))))]
    same = not (series_removed or stray_added or changed or meta_changed or unexpected)
    note = (f"added families: {', '.join(added) or 'none'}; removed families: {', '.join(removed_families) or 'none'}; "
            f"removed series: {len(series_removed)}; new label sets of existing families: {len(stray_added)}; "
            f"changed values: {', '.join(changed) or 'none'}; changed HELP/TYPE: {', '.join(meta_changed) or 'none'}")
    if unexpected:
        note += f" (unexpected additions: {', '.join(unexpected)})"
    return f"{len(before)} series", f"{len(after)} series", same, note, series_added


def compare_surfaces(norm, expect_metrics="", require_metrics=False):
    """Rows (surface, before, after, same, note), the differing surfaces, those where the base is not
    equal to itself, the added metric series and the surfaces no side captured (a request or a required
    scrape that failed on both sides: no verdict), over the union of surfaces any side captured: one
    captured by a side only differs."""
    names = list(dict.fromkeys(n for label in ("base", "head", "base2") for n in norm.get(label, {})))
    rows, differences, noisy, metrics_added, failed = [], [], [], [], []
    errored = lambda x: str(x[2]["status"]).startswith("error")
    for name in names:
        b, h = norm["base"].get(name, ABSENT), norm["head"].get(name, ABSENT)
        if "base2" in norm and (b[0], b[1]) != (norm["base2"].get(name, ABSENT)[0], norm["base2"].get(name, ABSENT)[1]):
            noisy.append(name)
        same, note = (b[0], b[1]) == (h[0], h[1]), ""
        if name == METRICS and b is not ABSENT and h is not ABSENT:
            before, after, same, note, metrics_added = metrics_row(b, h, expect_metrics, require_metrics)
            rows.append((name, before, after, same, note))
        else:
            if b is ABSENT or h is ABSENT:
                note = "captured on one side only"
            elif errored(b) and errored(h):
                same, note = "failed", "the request failed on both sides"
            elif errored(b) or errored(h):
                same, note = False, "the request failed on one side"
            rows.append((name, summary(*b), summary(*h), same, note))
        if same == "failed":
            failed.append(name)
        elif same is not True and same != "n/a":
            differences.append(name)
    return rows, differences, noisy, metrics_added, failed


def main():
    class Parser(argparse.ArgumentParser):
        def error(self, message):  # usage errors are not a verdict either
            self.print_usage(sys.stderr)
            print(f"error: {message}", file=sys.stderr)
            sys.exit(3)
    parser = Parser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--head", required=True, help="revision to prove (PR head SHA or ref)")
    parser.add_argument("--base", help="revision to compare with; default: merge base of origin/main and head")
    parser.add_argument("--base-ref", default="origin/main", help="the PR's base ref, for the default base")
    parser.add_argument("--out", default=str(ROOT / ".agent-work" / "public-surface-diff"), help="raw captures go here")
    parser.add_argument("--work", help="where the detached worktrees live (short path on Windows)")
    parser.add_argument("--scratch", default=tempfile.gettempdir(), help="temporary serve data")
    parser.add_argument("--nats-bin", help="nats-server binary (or ARCHIPELAGO_NATS_SERVER_BIN)")
    parser.add_argument("--jobs", type=int, default=6)
    parser.add_argument("--linux-container", action="store_true",
                        help="build and run catalyst in Linux containers (a real /metrics scrape, also on Windows)")
    parser.add_argument("--linux-image", help="image that builds and runs the binary "
                                              "(default rust:<channel of services/catalyst/rust-toolchain.toml>)")
    parser.add_argument("--nats-image", default="nats:2.10-alpine")
    parser.add_argument("--pg-image", default="postgres:18")
    parser.add_argument("--linux-target", help="host dir for the container's cargo target (default <work>/cargo-target-linux)")
    parser.add_argument("--linux-cargo-home", help="host dir for the container's cargo home (default <work>/cargo-home-linux)")
    parser.add_argument("--rebuild", action="store_true", help="build again even when a binary for the SHA exists")
    parser.add_argument("--no-noise-check", action="store_true", help="skip the second base run")
    parser.add_argument("--expect-metrics", default="", help="regex of series names the head is expected to add")
    args = parser.parse_args()
    try:
        re.compile(args.expect_metrics)
    except re.error as error:
        parser.error(f"--expect-metrics is not a valid regex: {error}")
    args.linux_image = args.linux_image or f"rust:{toolchain_channel()}"

    def rev(ref):
        return subprocess.run(["git", "-C", str(ROOT), "rev-parse", "--verify", ref + "^{commit}"],
                              capture_output=True, text=True, check=True).stdout.strip()
    head = rev(args.head)
    base = rev(args.base) if args.base else subprocess.run(
        ["git", "-C", str(ROOT), "merge-base", args.base_ref, head], capture_output=True, text=True, check=True).stdout.strip()
    out = Path(args.out) / f"{base[:12]}..{head[:12]}"
    out.mkdir(parents=True, exist_ok=True)
    # Nothing of an earlier run of the same pair (captures, tables, result) survives to be read as this run's.
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    work = Path(args.work or ROOT / ".agent-work" / "public-surface-diff" / "work")
    work.mkdir(parents=True, exist_ok=True)
    args.linux_target = args.linux_target or str(work / "cargo-target-linux")
    args.linux_cargo_home = args.linux_cargo_home or str(work / "cargo-home-linux")
    store = work / "bin"
    store.mkdir(exist_ok=True)
    print(f"base {base}\nhead {head}")
    changed = subprocess.run(["git", "-C", str(ROOT), "diff", "--name-only", base, head], capture_output=True,
                             text=True, check=True).stdout.split()
    (out / "changed-files.txt").write_text("\n".join(changed) + "\n", encoding="utf-8")
    catalyst = "services/catalyst/"
    for marker, reason in (("comms/src/pulse/", "Pulse server and client protocol (not run here)"),
                           ("comms/src/archipelago/ws", "the /ws message protocol beyond its challenge"),
                           ("comms/src/gatekeeper/", "gatekeeper routes (not driven here)"),
                           ("social/", "social RPC streams (not driven here)"),
                           ("comms/src/protocol/bus/", "bus payload types: the feeder sends the wire this script encodes, not the head's; a changed wire stops the run at the fixed-stream wait")):
        # Path prefixes; the gatekeeper's bus subjects are driven (the subjects row).
        hit = [f for f in changed if f.startswith(catalyst + marker) and f != catalyst + "comms/src/gatekeeper/bus.rs"]
        if hit:
            NOTES.append(f"changed files touch {reason}: {hit[0]}{' and others' if len(hit) > 1 else ''}; add proof for it")

    started = time.time()
    services = Services(args)
    try:
        print("build")
        trees = {sha: ensure_worktree(sha, work) for sha in {base, head}}
        builder = build_linux if args.linux_container else build
        binaries = {sha: builder(trees[sha], sha, store, args) for sha in (base, head)}
        print("services")
        services.start()
        runs = [("base", base), ("head", head)] + ([] if args.no_noise_check else [("base2", base)])
        raws = {}
        ports = []
        for label, sha in runs:
            print(f"capture {label} ({sha[:12]})")
            raws[label], used_ports = capture_side(label, binaries[sha], services, args, out)
            ports += used_ports
    finally:
        services.stop()
    for label, raw in raws.items():
        for name, capture in raw.items():
            safe = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("_")
            (out / label).mkdir(exist_ok=True)
            (out / label / f"{safe}.txt").write_bytes(
                f"{capture['status']}\n".encode() + "\n".join(f"{k}: {v}" for k, v in capture["headers"]).encode()
                + b"\n\n" + capture["body"])

    norm, used = {}, set()
    for label, raw in raws.items():
        norm[label], u = normalized(raw, ports)
        used |= u
    # Only a Windows build has no metrics listener: anywhere else a scrape that fails on both sides is no verdict.
    rows, differences, noisy, metrics_added, failed = compare_surfaces(
        norm, args.expect_metrics, args.linux_container or os.name != "nt")
    (out / "metrics-added.txt").write_text("\n".join(metrics_added) + "\n", encoding="utf-8")
    scraped = any(r[0] == "GET /metrics (series)" and r[3] != "n/a" for r in rows)
    before_f, after_f = declared_families(trees[base]), declared_families(trees[head])
    added_f, removed_f = sorted(after_f - before_f), sorted(before_f - after_f)
    note = f"added: {', '.join(added_f) or 'none'}; removed: {', '.join(removed_f) or 'none'}"
    ok = not removed_f and all(re.search(args.expect_metrics, n) for n in added_f) if args.expect_metrics else not (added_f or removed_f)
    if not scraped:
        rows.append(("Declared metric families (source scan)", f"{len(before_f)} families", f"{len(after_f)} families",
                     ok, note))
        if not ok:
            differences.append("Declared metric families (source scan)")
    table = ["| Surface | Before (%s) | After (%s) | Same? | Notes |" % (base[:10], head[:10]), "|---|---|---|---|---|"]
    def verdict(same, note):
        same = str(same)
        return {"n/a": "n/a", "failed": "FAILED", "False": "NO"}.get(same, "identical" if not note else "yes")
    for name, before, after, same, note in rows:
        table.append(f"| `{name}` | {before} | {after} | {verdict(same, note)} | {note} |")
    (out / "table.md").write_text("\n".join(table) + "\n", encoding="utf-8")
    # The same table with the rows that hold equal digests (route aliases) joined into one.
    grouped = {}
    for name, before, after, same, note in rows:
        grouped.setdefault((before, after, str(same), note), []).append(name)
    compact = [table[0], table[1]]
    for (before, after, same, note), members in grouped.items():
        compact.append(f"| {'<br>'.join('`' + m + '`' for m in members)} | {before} | {after} | {verdict(same, note)} | {note} |")
    (out / "table-compact.md").write_text("\n".join(compact) + "\n", encoding="utf-8")
    import difflib
    with (out / "diff.txt").open("w", encoding="utf-8") as f:
        for name in differences:
            b, h = norm["base"].get(name, ABSENT), norm["head"].get(name, ABSENT)
            f.write(f"=== {name}\n")
            f.write("\n".join(difflib.unified_diff(b[0] + b[1].split("\n"), h[0] + h[1].split("\n"),
                                                    "base", "head", lineterm="")) + "\n")
    (out / "normalized-fields.txt").write_text("\n".join(sorted(used)) + "\n", encoding="utf-8")
    meta = {"base": base, "head": head, "surfaces": len(rows), "different": differences, "noisy": noisy,
            "failed": failed, "normalized": sorted(used), "notes": NOTES, "seconds": round(time.time() - started)}
    (out / "result.json").write_text(json.dumps(meta, indent=1) + "\n", encoding="utf-8")
    print("\n".join(compact))
    print(f"\nnormalized: {', '.join(sorted(used)) or 'nothing'}")
    for note in NOTES:
        print("note:", note)
    if noisy:
        print("NOISE: base differs from itself on", noisy, "- extend the volatile lists, the comparison is not trustworthy")
    if failed:
        print("FAILED: no side captured", failed, "- the run did not complete, there is no verdict")
    print(f"captures: {out}\nelapsed {meta['seconds']} s; different surfaces: {len(differences)}")
    # 3: a surface no side captured (no verdict); 1: the base differs from itself (the comparison is
    # not trustworthy); 2: base and head differ
    return 3 if failed else (1 if noisy else (2 if differences else 0))


class SetupError(Exception):
    """The run could not be set up: reported with exit status 3, never as a verdict."""


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(3))  # run the cleanup in `finally`
    try:
        sys.exit(main())
    except KeyboardInterrupt:  # the cleanup in `finally` has run
        print("interrupted: no verdict", file=sys.stderr)
        sys.exit(3)
    except Exception:  # a crash is not "the base differs from itself"
        import traceback
        traceback.print_exc()
        sys.exit(3)
