"""Optional active membership for the full gateway's Catalyst upstreams."""
from concurrent.futures import ThreadPoolExecutor, wait
from http.client import HTTPConnection, HTTPException
import ipaddress
import json
import signal
import socket
import subprocess
import sys
import threading
import time

INTERVAL = 1
# Catalyst's required checks may take two seconds. Bound the entire sample,
# including a peer that sends headers too slowly for a socket idle timeout.
SAMPLE_TIMEOUT = 2.5
READY = "/health/ready"
REPORT = "/health"
CONNECTOR = "/health/connector"


def resolve(endpoint):
    """One configured address identifies one stable process, never a pool VIP."""
    host, port = endpoint.rsplit(":", 1)
    try:
        addresses = {ipaddress.ip_address(item[4][0]) for item in
                     socket.getaddrinfo(host.strip("[]"), port, type=socket.SOCK_STREAM)}
    except (OSError, ValueError, UnicodeError):
        return None
    if len(addresses) != 1:
        return None
    address = addresses.pop()
    return f"[{address}]:{port}" if address.version == 6 else f"{address}:{port}"


def probe(peer, path):
    conn = HTTPConnection(peer, timeout=SAMPLE_TIMEOUT)
    try:
        conn.request("GET", path, headers={"Connection": "close"})
        response = conn.getresponse()
        if path != REPORT or response.status != 200:
            return response.status == 200
        details = json.loads(response.read(65537))["details"]
        return (details["postgres"]["status"] == "pass"
                and ("nats" not in details or details["nats"]["status"] == "pass"))
    except (OSError, HTTPException, ValueError, KeyError, TypeError, RecursionError):
        return False
    finally:
        conn.close()


class Samples:
    """Do not queue repeated work behind a stuck DNS lookup or HTTP request."""

    def __init__(self, executor):
        self.executor = executor
        self.pending = {}

    def collect(self, keys, check, timeout):
        self.pending = {k: task for k, task in self.pending.items() if not task.done()}
        current = {}
        for key in keys:
            if key not in self.pending:
                current[key] = self.executor.submit(check, *key)
        done, _ = wait(current.values(), timeout=timeout)
        self.pending.update(current)
        return {key: task.result() for key, task in current.items() if task in done}


class Membership:
    def __init__(self, cfg):
        self.apis = cfg["apis"]
        self.primary = cfg["primary"]
        self.connectors = cfg["connector"] or self.primary or self.apis
        self.endpoints = set(self.apis + self.primary + self.connectors)
        self.previous = {}
        self.degraded = set()

    def sample(self, samples):
        answers = samples.collect([(name,) for name in self.endpoints], resolve, INTERVAL)
        addresses = {name: ip for (name,), ip in answers.items() if ip}
        probes = {(addresses[name], path) for name in self.apis + self.primary
                  if name in addresses for path in (READY, REPORT)}
        probes.update((addresses[name], CONNECTOR) for name in self.connectors if name in addresses)
        return self.select(addresses, samples.collect(probes, probe, SAMPLE_TIMEOUT))

    def select(self, addresses, results):
        # Withdraw explicit refusals and lost endpoints in the current round.
        # Two successful samples admit a new or recovering address.
        def eligible(names, path):
            return list(dict.fromkeys(addresses[name] for name in names if name in addresses
                                      and results.get((addresses[name], path))
                                      and self.previous.get((addresses[name], path))))

        apis = eligible(self.apis, READY)
        primary = eligible(self.primary, READY)
        connectors = eligible(self.connectors, CONNECTOR)
        self.degraded.intersection_update(apis + primary)
        for peer in set(apis + primary):
            key = (peer, REPORT)
            if bool(results.get(key)) == bool(self.previous.get(key)):
                if results.get(key):
                    self.degraded.discard(peer)
                else:
                    self.degraded.add(peer)
        self.previous = results
        # A diagnostic outage across the whole pool must not turn into
        # a fleet-wide withdrawal. Never restore a refused readiness check.
        preferred = [peer for peer in apis if peer not in self.degraded]
        return {"apis": preferred or apis, "primary": primary, "connector": connectors}


def confirm(sock_path, revision, nginx):
    """A successful HUP signal alone does not mean nginx accepted the config."""
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and nginx.poll() is None:
        conn = HTTPConnection("localhost")
        try:
            conn.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            conn.sock.settimeout(0.5)
            conn.sock.connect(str(sock_path))
            conn.request("GET", "/")
            if conn.getresponse().getheader("X-Gateway-Revision") == str(revision):
                return
        except (OSError, HTTPException):
            pass
        finally:
            conn.close()
        time.sleep(0.05)
    raise RuntimeError("nginx did not activate the updated readiness configuration")


def supervise(cfg, command, conf, render):
    membership = Membership(cfg)
    # Each destination can have three simultaneous probes. Keep a fixed
    # ceiling even if an address changes while a previous round is stuck.
    executor = ThreadPoolExecutor(max_workers=3 * len(membership.endpoints))
    samples = Samples(executor)
    stopped = threading.Event()
    nginx = subprocess.Popen([*command, "-g", "daemon off;"])

    def stop(signum, _frame):
        stopped.set()
        nginx.send_signal(signum)

    for sig in (signal.SIGTERM, signal.SIGQUIT, signal.SIGINT):
        signal.signal(sig, stop)

    try:
        revision = 0
        current = {"apis": [], "primary": [], "connector": []}
        sock = conf.parent / "status.sock"
        confirm(sock, revision, nginx)
        while not stopped.is_set() and nginx.poll() is None:
            started = time.monotonic()
            members = membership.sample(samples)
            if members != current and not stopped.is_set():
                revision += 1
                candidate = conf.with_suffix(".next")
                candidate.write_text(render(members, revision))
                candidate.replace(conf)
                nginx.send_signal(signal.SIGHUP)
                confirm(sock, revision, nginx)
                current = members
                print(f"gateway revision {revision}: " +
                      ", ".join(f"{name}={len(peers)}" for name, peers in members.items()),
                      file=sys.stderr, flush=True)
            stopped.wait(max(0, INTERVAL - (time.monotonic() - started)))
        return nginx.wait()
    finally:
        executor.shutdown(wait=False, cancel_futures=True)
        if nginx.poll() is None and not stopped.is_set():
            nginx.terminate()
            nginx.wait()
