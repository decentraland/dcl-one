"""Optional active membership for the full gateway's Catalyst upstreams."""
from concurrent.futures import ThreadPoolExecutor, as_completed, wait
from enum import Enum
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
MIN_RELOAD_INTERVAL = 2
RECOVERY_INTERVAL = 10
# Catalyst's required checks may take two seconds. Bound the entire sample,
# including a peer that sends headers too slowly for a socket idle timeout.
SAMPLE_TIMEOUT = 2.5
READY = "/health/ready"
REPORT = "/health"
CONNECTOR = "/health/connector"


class ResolutionError(Enum):
    TEMPORARY = "DNS lookup pending or unavailable"
    MISSING = "no DNS address"
    AMBIGUOUS = "multiple addresses in one family"


def resolve(endpoint):
    """One configured address identifies one stable process, never a pool VIP."""
    host, port = endpoint.rsplit(":", 1)
    try:
        addresses = {ipaddress.ip_address(item[4][0]) for item in
                     socket.getaddrinfo(host.strip("[]"), port, type=socket.SOCK_STREAM)}
    except socket.gaierror as error:
        if error.errno in (socket.EAI_NONAME, getattr(socket, "EAI_NODATA", socket.EAI_NONAME)):
            return ResolutionError.MISSING
        return ResolutionError.TEMPORARY
    except OSError:
        return ResolutionError.TEMPORARY
    except ValueError:
        return ResolutionError.MISSING
    if not addresses:
        return ResolutionError.MISSING
    if len(addresses) != len({address.version for address in addresses}):
        return ResolutionError.AMBIGUOUS
    # Pin one peer independent of the resolver's A/AAAA ordering.
    address = min(addresses, key=lambda ip: ip.version)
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
    except TimeoutError:
        return None
    except (OSError, HTTPException, ValueError, KeyError, TypeError, RecursionError):
        return False
    finally:
        conn.close()


class Samples:
    """Do not queue repeated work behind a stuck DNS lookup or HTTP request."""

    def __init__(self, executor):
        self.executor = executor
        self.pending = {}

    def collect(self, keys, check, timeout, *, keep_late=False):
        deadline = time.monotonic() + timeout
        pending = self.pending.setdefault(check, {})
        for key, task in list(pending.items()):
            if key not in keys and task.done():
                del pending[key]
        current, stale = {}, {}
        for key in keys:
            if key in pending and not keep_late:
                stale[pending[key]] = key
            else:
                current[key] = pending.get(key) or self.executor.submit(check, *key)
        # DNS answers remain useful across rounds. An overdue HTTP probe
        # already counted as a timeout. Honor a late refusal, but require
        # a fresh probe before recording another timeout or a pass.
        if stale:
            try:
                for task in as_completed(stale, timeout=max(0, deadline - time.monotonic())):
                    key = stale[task]
                    current[key] = task if task.result() is False else self.executor.submit(check, *key)
            except TimeoutError:
                pass
        done, _ = wait(current.values(), timeout=max(0, deadline - time.monotonic()))
        pending.update(current)
        return {key: pending.pop(key).result() for key, task in current.items() if task in done}


class Membership:
    def __init__(self, cfg):
        self.apis = cfg["apis"]
        self.primary = cfg["primary"]
        self.primary_ttl = cfg["cast_dns_grace"]
        self.primary_expires = None
        self.connectors = cfg["connector"] or self.primary or self.apis
        self.endpoints = set(self.apis + self.primary + self.connectors)
        self.addresses = {}
        self.excluded = {}
        self.admitted = set()
        self.previous = {}
        self.degraded = set()

    def sample(self, samples):
        answers = samples.collect([(name,) for name in self.endpoints], resolve, INTERVAL, keep_late=True)
        addresses = self.addresses
        fresh = False
        for name in self.endpoints:
            answer = answers.get((name,), ResolutionError.TEMPORARY)
            if answer is ResolutionError.TEMPORARY and name in addresses:
                continue
            if isinstance(answer, ResolutionError):
                addresses.pop(name, None)
                if name in self.primary:
                    self.primary_expires = None
                if self.excluded.get(name) != answer:
                    print(f"gateway excluding {name}: {answer.value}", file=sys.stderr, flush=True)
                    self.excluded[name] = answer
            else:
                addresses[name] = answer
                if name in self.primary:
                    fresh = True
                    self.primary_expires = time.monotonic() + self.primary_ttl
                self.excluded.pop(name, None)
        probes = {(addresses[name], path) for name in self.apis + self.primary
                  if name in addresses for path in (READY, REPORT)}
        probes.update((addresses[name], CONNECTOR) for name in self.connectors if name in addresses)
        results = samples.collect(probes, probe, SAMPLE_TIMEOUT)
        # An unrelated process can take over a stale IP and pass /health/ready.
        # Only DNS confirms Cast ownership. The connector has its own lease check.
        if not fresh and self.primary_expires is not None and time.monotonic() >= self.primary_expires:
            self.primary_expires = None
            print("gateway withdrawing Cast primary: DNS answer expired", file=sys.stderr, flush=True)
        return self.select(addresses, results, primary_fresh=self.primary_expires is not None)

    def select(self, addresses, results, *, primary_fresh=True):
        admitted = set()

        def eligible(names, path):
            peers = []
            for peer in dict.fromkeys(addresses[name] for name in names if name in addresses):
                key = (peer, path)
                result = results.get(key)
                previous = self.previous.get(key)
                # An admitted role tolerates one timeout. A refusal always
                # withdraws it, and admission requires two consecutive passes.
                if key in self.admitted:
                    if result is False or (result is None and previous is None):
                        continue
                elif not (result and previous):
                    continue
                admitted.add(key)
                peers.append(peer)
            return peers

        apis = eligible(self.apis, READY)
        primary = eligible(self.primary, READY) if primary_fresh else []
        connectors = eligible(self.connectors, CONNECTOR)
        self.admitted = admitted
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


def confirm(sock_path, revision, nginx, stopped):
    """A successful HUP signal alone does not mean nginx accepted the config."""
    deadline = time.monotonic() + 5
    while not stopped.is_set() and time.monotonic() < deadline and nginx.poll() is None:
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
        stopped.wait(0.05)
    if not stopped.is_set():
        raise RuntimeError("nginx did not activate the updated readiness configuration")


def reload_interval(current, members):
    # Keep sampling during the cooldown. Restore an empty pool and withdraw
    # failed peers promptly, but batch additions when traffic can still flow.
    for role, peers in current.items():
        if (not peers and members[role]) or set(peers).difference(members[role]):
            return MIN_RELOAD_INTERVAL
    return RECOVERY_INTERVAL


def worker_ids(pid):
    """The nginx master owns its serving and draining workers on Linux."""
    try:
        with open(f"/proc/{pid}/task/{pid}/children", "rb") as children:
            return set(children.read().split())
    except OSError:
        return None


def worker_count(pid):
    workers = worker_ids(pid)
    return None if workers is None else len(workers)


class WorkerWatch:
    def __init__(self, pid):
        self.pid = pid
        self.baseline = worker_count(pid)
        self.high = False
        if not self.baseline:
            reason = "procfs unavailable" if self.baseline is None else "zero workers at startup"
            print(f"warning: gateway nginx worker monitoring disabled: {reason}", file=sys.stderr, flush=True)

    def sample(self):
        if not self.baseline:
            return
        count = worker_count(self.pid)
        if count is None:
            return
        high = count >= 8 * self.baseline
        if high and not self.high:
            print(f"warning: gateway nginx worker count high: workers={count} startup={self.baseline}",
                  file=sys.stderr, flush=True)
        self.high = high


def supervise(cfg, command, conf, render):
    membership = Membership(cfg)
    # Allow three HTTP probes per destination even while DNS is pending.
    executor = ThreadPoolExecutor(max_workers=4 * len(membership.endpoints))
    samples = Samples(executor)
    stopped = threading.Event()
    quitting = threading.Event()
    deadline = None
    nginx = subprocess.Popen([*command, "-g", "daemon off;"])

    def stop(signum, _frame):
        nonlocal deadline
        if signum == signal.SIGQUIT:
            if deadline is None:
                deadline = time.monotonic() + cfg["worker_drain"]
        else:
            stopped.set()
            nginx.send_signal(signum)
        quitting.set()

    for sig in (signal.SIGTERM, signal.SIGQUIT, signal.SIGINT):
        signal.signal(sig, stop)

    try:
        revision = 0
        last_reload = None
        current = {"apis": [], "primary": [], "connector": []}
        sock = conf.parent / "status.sock"
        confirm(sock, revision, nginx, stopped)
        workers = None
        draining = False
        public_workers = None
        while not stopped.is_set() and nginx.poll() is None:
            started = time.monotonic()
            if draining:
                # Includes every previous generation, even requests that fit
                # entirely in memory. Without procfs use the full drain budget.
                live = worker_ids(nginx.pid)
                if started >= deadline or (public_workers and live and public_workers.isdisjoint(live)):
                    break
            begin_drain = deadline is not None and not draining
            # Remove the public listener first. Continue refreshing API
            # membership while the old workers finish receiving requests.
            members = current if begin_drain else membership.sample(samples)
            # The first worker can answer confirm() while nginx is still
            # forking the rest. Sample the baseline after the first probe round.
            if workers is None:
                workers = WorkerWatch(nginx.pid)
            else:
                workers.sample()
            changed = members != current and (
                last_reload is None or time.monotonic() - last_reload >= reload_interval(current, members))
            if (begin_drain or changed) and not stopped.is_set():
                if begin_drain:
                    public_workers = worker_ids(nginx.pid)
                    draining = True
                revision += 1
                candidate = conf.with_suffix(".next")
                candidate.write_text(render(members, revision, draining))
                candidate.replace(conf)
                if stopped.is_set():
                    break
                nginx.send_signal(signal.SIGHUP)
                last_reload = time.monotonic()
                confirm(sock, revision, nginx, stopped)
                if stopped.is_set():
                    break
                current = members
                print(f"gateway revision {revision}: " +
                      ", ".join(f"{name}={len(peers)}" for name, peers in members.items()),
                      file=sys.stderr, flush=True)
            delay = started + INTERVAL - time.monotonic()
            if draining:
                stopped.wait(max(0, min(delay, deadline - time.monotonic())))
            else:
                quitting.wait(max(0, delay))
        if draining and not stopped.is_set() and nginx.poll() is None:
            nginx.send_signal(signal.SIGQUIT)
            # Give the master time to reap workers without starting a second
            # full drain window if a client never completes its upload.
            try:
                return nginx.wait(timeout=max(0, deadline - time.monotonic()) + 1)
            except subprocess.TimeoutExpired:
                nginx.terminate()
        return nginx.wait()
    finally:
        executor.shutdown(wait=False, cancel_futures=True)
        if nginx.poll() is None and not stopped.is_set():
            nginx.terminate()
            nginx.wait()
