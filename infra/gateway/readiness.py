"""Optional active membership for the full gateway's Catalyst upstreams."""
from concurrent.futures import ThreadPoolExecutor, as_completed, wait
from enum import Enum
from http.client import HTTPConnection, HTTPException
import ipaddress
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from typing import NamedTuple

INTERVAL = 1
MIN_RELOAD_INTERVAL = 2
RECOVERY_INTERVAL = 10
# Catalyst's required checks may take two seconds. Bound the entire sample,
# including a peer that sends headers too slowly for a socket idle timeout.
SAMPLE_TIMEOUT = 2.5
CONNECTOR_CONFIRM_TIMEOUT = 0.25
READY = "/health/ready"
# Positive confirmation from Catalyst that storage is the only failed
# required check. An ordinary 503 never grants access to any API route.
CORE_ONLY = object()
REPORT = "/health"
CONNECTOR = "/health/connector"
# Reserve one of the 32 destinations for the separate presenter.
MAX_PODS = 31
# Seconds without a DNS answer: every known pod is probed up to the first, only
# those that still serve up to the second.
POD_DNS_GRACE = 10
POD_DNS_LIMIT = 60


class ResolutionError(Enum):
    TEMPORARY = "DNS lookup pending or unavailable"
    MISSING = "no DNS address"
    AMBIGUOUS = "multiple addresses in one family"
    TOO_MANY = "headless service exceeds the pod limit"


def resolve(endpoint, headless=False):
    """Expand only a declared headless service. Other names identify one process."""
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
    if headless:
        # A dual-stack pod must have one vote. DNS order changes between queries.
        family = min(ip.version for ip in addresses)
        pods = sorted(ip for ip in addresses if ip.version == family)
        if len(pods) > MAX_PODS:
            return ResolutionError.TOO_MANY
        return tuple(f"[{ip}]:{port}" if family == 6 else f"{ip}:{port}" for ip in pods)
    if len(addresses) != len({address.version for address in addresses}):
        return ResolutionError.AMBIGUOUS
    # Pin one peer independent of the resolver's A/AAAA ordering.
    address = min(addresses, key=lambda ip: ip.version)
    return f"[{address}]:{port}" if address.version == 6 else f"{address}:{port}"


class Deployment(NamedTuple):
    revision: str
    replicas: int


def probe(peer, path):
    conn = HTTPConnection(peer, timeout=SAMPLE_TIMEOUT)
    try:
        conn.request("GET", path, headers={"Connection": "close"})
        response = conn.getresponse()
        if path == READY and response.status == 503 and response.getheader("X-Catalyst-Core-Ready") == "1":
            return CORE_ONLY
        if path != REPORT or response.status != 200:
            return response.status == 200
        report = json.loads(response.read(65537))
        details = report["details"]
        if (details["postgres"]["status"] != "pass"
                or ("nats" in details and details["nats"]["status"] != "pass")):
            return False
        replicas = report.get("apiProcesses")
        revision = response.getheader("X-Catalyst-Revision", "")
        if type(replicas) is int and isinstance(revision, str) and re.fullmatch("[0-9a-f]{40}", revision):
            return Deployment(revision, replicas)
        return True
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

    def collect(self, keys, check, timeout, *, keep_late=False, partial=False):
        deadline = time.monotonic() + timeout
        pending = self.pending.setdefault(check, {})
        # A focused check must leave late replies for all other roles intact.
        if not partial:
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


def peers(names, addresses):
    unique = {}
    for name in names:
        answer = addresses.get(name, ())
        for peer in (answer,) if isinstance(answer, str) else answer:
            unique[peer] = None
    return list(unique)


class Membership:
    def __init__(self, cfg):
        self.apis = cfg["apis"]
        self.primary = cfg["primary"]
        self.primary_ttl = cfg["cast_dns_grace"]
        self.primary_expires = None
        self.connectors = cfg["connector"] or self.primary or self.apis
        self.endpoints = set(self.apis + self.primary + self.connectors)
        self.headless = self.apis[0] if cfg.get("headless") else None
        self.pods_seen = 0
        self.addresses = {}
        self.excluded = {}
        self.admitted = set()
        self.serving = set()
        self.previous = {}
        self.degraded = set()
        self.had_connector = False
        self.failed_confirmations = set()

    def sample(self, samples):
        lookups = [(name, True) if name == self.headless else (name,) for name in self.endpoints]
        answers = samples.collect(lookups, resolve, INTERVAL, keep_late=True)
        addresses = self.addresses
        fresh = False
        listed = True
        for lookup in lookups:
            name = lookup[0]
            answer = answers.get(lookup, ResolutionError.TEMPORARY)
            if answer is ResolutionError.TEMPORARY and name in addresses:
                age = time.monotonic() - self.pods_seen
                if name != self.headless or age < POD_DNS_GRACE:
                    continue
                listed = False
                # Another program can get a stopped pod's address. The pod stops
                # serving first, and from here on only a DNS answer brings its
                # address back. One that qualified again before now stays.
                serving = tuple(peer for peer in addresses[name] if peer in self.serving)
                if serving and age < POD_DNS_LIMIT:
                    addresses[name] = serving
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
                if name == self.headless:
                    self.pods_seen = time.monotonic()
                if name in self.primary:
                    fresh = True
                    self.primary_expires = time.monotonic() + self.primary_ttl
                self.excluded.pop(name, None)
        probes = {(peer, path) for peer in peers(self.apis + self.primary, addresses)
                  for path in (READY, REPORT)}
        connectors = {(peer, CONNECTOR) for peer in peers(self.connectors, addresses)}
        deadline = time.monotonic() + SAMPLE_TIMEOUT
        results = samples.collect(probes | connectors, probe, SAMPLE_TIMEOUT)
        if self.had_connector:
            self.confirm_handoff(samples, connectors, results, deadline)
        # An unrelated process can take over a stale IP and pass /health/ready.
        # Only DNS confirms Cast ownership. The connector has its own lease check.
        if not fresh and self.primary_expires is not None and time.monotonic() >= self.primary_expires:
            self.primary_expires = None
            print("gateway withdrawing Cast primary: DNS answer expired", file=sys.stderr, flush=True)
        return self.select(addresses, results, primary_fresh=self.primary_expires is not None, listed=listed)

    def confirm_handoff(self, samples, connectors, results, deadline):
        # A slow successor may always exceed the short confirmation budget.
        # Keep regular probes after a miss. A refusal ends that attempt
        # and allows prompt confirmation on a later handoff.
        self.failed_confirmations.intersection_update(
            key for key in connectors - self.admitted if results.get(key) is not False)
        # Avoid publishing an empty pool and starting the reload cooldown
        # when a single successor already answers. Keep regular sampling
        # after DNS loss and during the admitted owner's timeout grace.
        passing = [key for key in connectors if results.get(key) is True]
        if len(passing) != 1 or not any(path == CONNECTOR for _, path in self.previous):
            return
        key, = passing
        if key in self.failed_confirmations or self.previous.get(key):
            return
        if any(results.get(old) is not False for old in connectors & self.admitted):
            return
        now = time.monotonic()
        cutoff = min(deadline, now + CONNECTOR_CONFIRM_TIMEOUT)
        if cutoff > now:
            # Advance only this candidate's sample history. A timeout or
            # refusal on the second request breaks the consecutive passes.
            self.previous[key] = results[key]
            results[key] = samples.collect([key], probe, cutoff - now, partial=True).get(key)
            # The supervisor may resume after the wait and find a completed
            # request even though its confirmation window has closed.
            if results[key] is True and time.monotonic() > cutoff:
                results[key] = None
            if results[key] is not True:
                self.failed_confirmations.add(key)

    def select(self, addresses, results, *, primary_fresh=True, listed=True):
        admitted = set()
        # Preserve the two-sample admission rule when a full peer loses
        # storage. A timeout, transport error or drain is never a pass here.
        independent = []
        # Without storage too, one timeout doesn't end an address's service.
        answering = set()
        for peer in peers(self.apis, addresses):
            key = (peer, READY)
            now, before = results.get(key), self.previous.get(key)
            if peer in self.serving and now is not False and (now, before) != (None, None):
                answering.add(peer)
            if ((now is CORE_ONLY and (before in (True, CORE_ONLY) or key in self.admitted))
                    or (now is True and before is CORE_ONLY)):
                independent.append(peer)

        def eligible(names, path):
            selected = []
            for peer in peers(names, addresses):
                key = (peer, path)
                result = results.get(key)
                previous = self.previous.get(key)
                if result is CORE_ONLY:
                    continue
                # An admitted role tolerates one timeout. A refusal always
                # withdraws it, and admission requires two consecutive passes.
                if key in self.admitted:
                    if result is False or (result is None and previous is None):
                        continue
                elif not (result and previous and previous is not CORE_ONLY):
                    continue
                admitted.add(key)
                selected.append(peer)
            return selected

        apis = eligible(self.apis, READY)
        primary = eligible(self.primary, READY) if primary_fresh else []
        connectors = eligible(self.connectors, CONNECTOR)
        if connectors:
            self.had_connector = True
        self.admitted = admitted
        self.serving = {peer for peer, _ in admitted}.union(independent, answering)
        self.degraded.intersection_update(apis + primary)
        for peer in set(apis + primary):
            key = (peer, REPORT)
            if bool(results.get(key)) == bool(self.previous.get(key)):
                if results.get(key):
                    self.degraded.discard(peer)
                else:
                    self.degraded.add(peer)
        members = {"primary": primary, "connector": connectors}
        if not apis and independent:
            members["independent"] = independent
        if self.headless:
            # A single successful /content/status request can hit the first new
            # pod while another is still on the previous release. Require two
            # consecutive matching reports from the full, steady-sized pool. Without
            # DNS a pod can be missing from it while it still runs.
            pods = peers(self.apis, addresses)
            reports = {sample.get((pod, REPORT)) for sample in (self.previous, results) for pod in pods}
            agreed = next(iter(reports)) if len(reports) == 1 else None
            complete = (listed and pods and pods == apis and len(connectors) == 1
                        and isinstance(agreed, Deployment) and agreed.replicas == len(pods))
            members["rollout"] = [agreed.revision] if complete else []
        self.previous = results
        # A diagnostic outage across the whole pool must not turn into
        # a fleet-wide withdrawal. Never restore a refused readiness check.
        preferred = [peer for peer in apis if peer not in self.degraded]
        return {"apis": preferred or apis, **members}


class RolloutReport:
    """Release progress in files nginx serves, so reporting it never needs a reload."""

    def __init__(self, folder):
        self.gate = folder / "rollout.json"
        self.status = folder / "rollout-status.json"
        self.published = None

    def publish(self, commit, replicas):
        if self.published == (commit, replicas):
            return
        rollout = {"commitHash": commit, "replicas": replicas}
        # The strict gate exists only while the rollout is complete.
        if commit is None:
            self.gate.unlink(missing_ok=True)
        try:
            self.replace(self.status, {"complete": commit is not None, **rollout})
            if commit is not None:
                self.replace(self.gate, rollout)
        except OSError as error:
            # A missing file answers 503. Never leave an outdated completion behind.
            self.gate.unlink(missing_ok=True)
            self.status.unlink(missing_ok=True)
            self.published = None
            print(f"warning: rollout report not written: {error}", file=sys.stderr, flush=True)
            return
        self.published = (commit, replicas)

    @staticmethod
    def replace(path, report):
        candidate = path.with_suffix(".next")
        candidate.write_text(json.dumps(report))
        candidate.replace(path)


class Unconfirmed(RuntimeError):
    """No new worker answered with the expected revision in time."""


def confirm(sock_path, revision, nginx, stopped):
    """A successful HUP signal alone does not mean nginx accepted the config."""
    slow = time.monotonic() + 5
    deadline = slow + 5
    warned = False
    while not stopped.is_set() and nginx.poll() is None:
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
        # Check the revision before enforcing the deadline. A scheduling
        # pause can outlast the retry interval even when the new workers
        # are already serving. Never count an old worker's reply as success.
        now = time.monotonic()
        if now >= deadline:
            break
        if now >= slow and not warned:
            print(f"warning: still waiting for nginx revision {revision}", file=sys.stderr, flush=True)
            warned = True
        stopped.wait(0.05)
    if not stopped.is_set():
        raise Unconfirmed("nginx did not activate the updated readiness configuration")


def reload_interval(current, members):
    # Keep sampling during the cooldown. Restore an empty pool and withdraw
    # failed peers promptly, but batch additions when traffic can still flow.
    for role, peers in current.items():
        if (not peers and members.get(role)) or set(peers).difference(members.get(role, ())):
            return MIN_RELOAD_INTERVAL
    if members.get("independent") and not current.get("independent"):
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


class FileServer:
    """The nginx that reads the content tree. A hung mount ignores every signal but SIGKILL."""

    def __init__(self, command, sock):
        self.command, self.sock = command, sock
        self.process = None
        self.failed = False
        self.start()

    def start(self):
        self.sock.unlink(missing_ok=True)
        self.process = subprocess.Popen([*self.command, "-g", "daemon off;"], start_new_session=True)

    def stop(self):
        if self.process is None:
            return
        try:
            os.killpg(self.process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        self.process.wait()
        self.process = None

    def ensure(self):
        if self.process is not None:
            if self.process.poll() is None:
                return
            print("warning: the gateway file server exited; restarting it", file=sys.stderr, flush=True)
            self.stop()
        try:
            self.start()
        except OSError as error:
            # Such as the container's process limit. Every other route still works, so retry on the next pass.
            if not self.failed:
                print(f"warning: the gateway file server did not start; retrying: {error}", file=sys.stderr, flush=True)
            self.failed = True
        else:
            self.failed = False


def supervise(cfg, command, conf, render, files=None):
    membership = Membership(cfg)
    # A killed nginx leaves its sockets behind, and the next one can't bind to them.
    for name in ("status.sock", "dispatch.sock"):
        (conf.parent / name).unlink(missing_ok=True)
    files = FileServer(files, conf.parent / "files.sock") if files else None
    # Allow three HTTP probes per destination even while DNS is pending.
    destinations = MAX_PODS + 1 if membership.headless else len(membership.endpoints)
    executor = ThreadPoolExecutor(max_workers=4 * destinations)
    samples = Samples(executor)
    stopped = threading.Event()
    quitting = threading.Event()
    deadline = None
    report = RolloutReport(conf.parent) if membership.headless else None
    if report:
        # The directory can outlive a container restart.
        report.publish(None, 0)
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
        unconfirmed = False
        unwritten = False
        public_workers = None
        while not stopped.is_set() and nginx.poll() is None:
            started = time.monotonic()
            if files:
                files.ensure()
            if draining:
                # Includes every previous generation, even requests that fit
                # entirely in memory. Without procfs use the full drain budget.
                live = worker_ids(nginx.pid)
                if started >= deadline or (public_workers and live and public_workers.isdisjoint(live)):
                    break
            begin_drain = deadline is not None and not draining
            # Remove the public listener first. Continue refreshing API
            # membership while the old workers finish receiving requests.
            sampled = current if begin_drain else membership.sample(samples)
            commit, = sampled.get("rollout") or [None]
            members = {role: peers for role, peers in sampled.items() if role != "rollout"}
            # The first worker can answer confirm() while nginx is still
            # forking the rest. Sample the baseline after the first probe round.
            if workers is None:
                workers = WorkerWatch(nginx.pid)
            else:
                workers.sample()
            if report and not begin_drain:
                # A release is complete only once nginx routes to the sampled pools.
                applied = members == current and not unconfirmed
                report.publish(commit if applied else None, len(current["apis"]))
            changed = unwritten or unconfirmed or members != current and (
                last_reload is None or time.monotonic() - last_reload >= reload_interval(current, members))
            if (begin_drain or changed) and not stopped.is_set():
                if begin_drain:
                    public_workers = worker_ids(nginx.pid)
                    draining = True
                revision += 1
                candidate = conf.with_suffix(".next")
                config = render(members, revision, draining)
                try:
                    candidate.write_text(config)
                    candidate.replace(conf)
                except OSError as error:
                    # A full disk, for example. Exiting would not free it, and nginx still serves.
                    if not unwritten:
                        print(f"warning: can't write the new configuration: {error}; retrying",
                              file=sys.stderr, flush=True)
                    unwritten = True
                    stopped.wait(INTERVAL)
                    continue
                unwritten = False
                if stopped.is_set():
                    break
                nginx.send_signal(signal.SIGHUP)
                last_reload = time.monotonic()
                try:
                    confirm(sock, revision, nginx, stopped)
                except Unconfirmed as error:
                    # The old workers still serve. Reload once more with the
                    # latest members. A config nginx keeps refusing must exit.
                    if unconfirmed:
                        raise
                    unconfirmed = True
                    print(f"warning: {error} (revision {revision}); retrying once", file=sys.stderr, flush=True)
                    continue
                if stopped.is_set():
                    break
                unconfirmed = False
                current = members
                print(f"gateway revision {revision}: " +
                      ", ".join(f"{name}={len(peers)}" for name, peers in members.items()),
                      file=sys.stderr, flush=True)
                if report:
                    report.publish(commit, len(current["apis"]))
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
        if files:
            files.stop()
