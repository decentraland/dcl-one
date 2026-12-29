"""Admission policy independent of the nginx process and the host resolver."""
from concurrent.futures import Future, ThreadPoolExecutor
import importlib.util
import io
import json
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import Mock, call, patch


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).parents[1] / (name + ".py"))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


gateway = module("gateway")
health = module("readiness")
A, B = "192.0.2.1:5210", "192.0.2.2:5210"
TABLE = {"sites": [], "internal": [], "node": [], "aliases": [], "deploy": []}


def config(**overrides):
    return gateway.settings({"GATEWAY_RESOLVERS": "127.0.0.1", "GATEWAY_APIS_UPSTREAMS": "a:1,b:1",
                             "GATEWAY_PRIMARY_UPSTREAMS": "a:1", "GATEWAY_ACTIVE_READINESS": "true",
                             **overrides})


def records(*ips):
    return [(None, None, None, None, (ip, 5210)) for ip in ips]


class ReadinessTest(unittest.TestCase):
    def test_reload_rejects_stale_worker_revision(self):
        with patch.object(health, "HTTPConnection") as client, patch.object(socket, "socket"), \
                patch.object(health.time, "monotonic", side_effect=[0, 1, 11]), \
                patch.object(health.subprocess, "Popen") as nginx:
            nginx.return_value.poll.return_value = None
            client.return_value.getresponse.return_value.getheader.return_value = "1"
            with self.assertRaisesRegex(RuntimeError, "did not activate"):
                health.confirm("/gateway/status.sock", 2, nginx.return_value, threading.Event())

    def test_slow_reload_needs_a_matching_reply_even_after_a_scheduling_pause(self):
        with patch.object(health, "HTTPConnection") as client, patch.object(socket, "socket"), \
                patch.object(health.time, "monotonic", side_effect=[0, 6]), \
                patch.object(health.sys, "stderr", new_callable=io.StringIO) as log:
            nginx = Mock()
            nginx.poll.return_value = None
            reply = client.return_value.getresponse.return_value.getheader
            reply.side_effect = ["1", "2"]
            health.confirm("/gateway/status.sock", 2, nginx, threading.Event())
            self.assertEqual(reply.call_count, 2)
            self.assertIn("still waiting for nginx revision 2", log.getvalue())

    def test_quit_during_reload_confirmation_waits_for_draining_workers(self):
        handlers = {}
        with tempfile.TemporaryDirectory() as folder, patch.object(health.subprocess, "Popen") as popen, \
                patch.object(signal, "signal", side_effect=handlers.__setitem__), patch.object(socket, "socket"), \
                patch.object(health.Membership, "sample", return_value={"apis": [A]}), \
                patch.object(health, "worker_ids", side_effect=[{1, 2}, {3, 4}]), \
                patch.object(health, "worker_count", return_value=2), patch.object(health, "HTTPConnection") as client:
            nginx = popen.return_value
            nginx.poll.return_value = None
            def finish(timeout):
                self.assertGreater(timeout, 0)
                nginx.poll.return_value = 0
                return 0

            nginx.wait.side_effect = finish

            def revision(_):
                if not nginx.send_signal.called:
                    return "0"
                if nginx.send_signal.call_count == 1:
                    handlers[signal.SIGQUIT](signal.SIGQUIT, None)
                return str(nginx.send_signal.call_count)

            client.return_value.getresponse.return_value.getheader.side_effect = revision
            self.assertEqual(health.supervise(config(), ["nginx"], Path(folder) / "nginx.conf",
                                              lambda *_: "config"), 0)
            self.assertEqual(nginx.send_signal.call_args_list, [call(signal.SIGHUP), call(signal.SIGHUP),
                                                               call(signal.SIGQUIT)])
            nginx.wait.assert_called_once()
            nginx.terminate.assert_not_called()

    def test_an_unconfirmed_drain_reload_is_retried_without_public_listeners(self):
        handlers, drained = {}, []
        with tempfile.TemporaryDirectory() as folder, patch.object(health.subprocess, "Popen") as popen, \
                patch.object(signal, "signal", side_effect=handlers.__setitem__), \
                patch.object(health.Membership, "sample", return_value={"apis": [A]}), \
                patch.object(health, "worker_ids", side_effect=[{1}, {1}, {2}]), \
                patch.object(health, "worker_count", return_value=1), patch.object(health, "confirm") as confirm:
            popen.return_value.poll.return_value = None
            popen.return_value.wait.return_value = 0

            def confirmed(*_):
                if confirm.call_count == 1:
                    handlers[signal.SIGQUIT](signal.SIGQUIT, None)
                elif confirm.call_count == 2:
                    raise health.Unconfirmed("nginx did not activate the updated readiness configuration")

            confirm.side_effect = confirmed
            self.assertEqual(health.supervise(config(), ["nginx"], Path(folder) / "nginx.conf",
                                              lambda *args: drained.append(args[2]) or "config"), 0)
        self.assertEqual(drained, [True, True])
        self.assertEqual(popen.return_value.send_signal.call_args_list,
                         [call(signal.SIGHUP), call(signal.SIGHUP), call(signal.SIGQUIT)])

    def test_reload_batches_recoveries_and_uses_latest_members_during_cooldown(self):
        stopped, quitting = Mock(wraps=threading.Event()), Mock(spec=threading.Event)
        rounds = [(0, [A, B]), (1, [A]), (2, [B]), (4, [A, B]), (11, [A, B]),
                  (12, [A, B]), (13, []), (14, []), (15, [A]), (16, [A])]
        published = []
        with tempfile.TemporaryDirectory() as folder, patch.object(health.subprocess, "Popen") as popen, \
                patch.object(signal, "signal"), patch.object(health, "confirm"), patch.object(health, "time") as clock, \
                patch.object(health.Membership, "sample") as sample, \
                patch.object(health.threading, "Event", side_effect=[stopped, quitting]), \
                patch.object(health, "worker_count", return_value=None) as children, \
                patch.object(health.sys, "stderr", io.StringIO()) as log:
            popen.return_value.poll.side_effect = [None] * len(rounds) + [0, 0]
            checks = iter(rounds)

            def check(_):
                clock.monotonic.return_value, peers = next(checks)
                return {"apis": peers, "primary": [], "connector": []}

            def render(members, _, draining):
                self.assertFalse(draining)
                published.append((clock.monotonic(), members["apis"]))
                return "config"

            sample.side_effect = check
            clock.monotonic.return_value = 0
            health.supervise(config(), ["nginx"], Path(folder) / "nginx.conf", render)
        children.assert_called_once_with(popen.return_value.pid)
        self.assertEqual(log.getvalue().count("worker monitoring disabled"), 1)
        self.assertEqual(published, [(0, [A, B]), (2, [B]), (12, [A, B]), (14, []), (16, [A])])

    def run_supervisor(self, rounds, cfg=None, confirm=(), folder=None):
        """Run the loop over (time, members) samples. Return the reloads and each round's report."""
        cfg = cfg or config()
        stopped, quitting = Mock(wraps=threading.Event()), Mock(spec=threading.Event)
        reloads, reports = [], []
        with tempfile.TemporaryDirectory() as temp, patch.object(health.subprocess, "Popen") as popen, \
                patch.object(signal, "signal"), patch.object(health, "confirm") as confirmation, \
                patch.object(health, "time") as clock, patch.object(health.Membership, "sample") as sample, \
                patch.object(health.threading, "Event", side_effect=[stopped, quitting]), \
                patch.object(health, "worker_count", return_value=2), \
                patch.object(health.sys, "stderr", io.StringIO()) as log:
            folder = Path(folder or temp)
            results = iter(confirm)
            waiting = list(rounds)
            popen.return_value.poll.side_effect = lambda: None if waiting else 0

            def report():
                files = [folder / "rollout.json", folder / "rollout-status.json"]
                reports.append(tuple(json.loads(file.read_text()) if file.exists() else None for file in files))

            def start(*_):
                report()
                return popen.return_value

            def check(_):
                clock.monotonic.return_value, members = waiting[0]
                return {"primary": [], "connector": [], **members}

            def render(members, *_):
                reloads.append((clock.monotonic(), members["apis"]))
                return "config"

            def confirmed(*_):
                error = next(results, None)
                if error:
                    # A failed attempt goes straight to the next sample.
                    waiting.pop(0)
                    raise error

            popen.side_effect = start
            confirmation.side_effect = confirmed
            sample.side_effect = check
            quitting.wait.side_effect = lambda _: (report(), waiting.pop(0))
            clock.monotonic.return_value = 0
            health.supervise(cfg, ["nginx"], folder / "nginx.conf", render)
            self.log = log.getvalue()
        return reloads, reports

    def test_release_progress_never_reloads_and_completes_only_for_the_applied_pools(self):
        cfg = config(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                     GATEWAY_CONNECTOR_UPSTREAMS="pods:5210")
        old, new = "a" * 40, "b" * 40

        def pools(*peers, rollout=None):
            return {"apis": list(peers), "rollout": [rollout] if rollout else []}

        def pending(replicas):
            return None, {"complete": False, "commitHash": None, "replicas": replicas}

        def complete(commit):
            report = {"commitHash": commit, "replicas": 2}
            return report, {"complete": True, **report}

        rounds = [(0, pools(A, B)), (1, pools(A, B, rollout=old)), (2, pools(A, B)), (3, pools(A, B, rollout=old)),
                  # The replacement qualifies before nginx may add it to the pool.
                  (4, pools(B)), (5, pools(A, B, rollout=new)), (14, pools(A, B, rollout=new))]
        with tempfile.TemporaryDirectory() as folder:
            for name in ("rollout", "rollout-status"):
                (Path(folder) / f"{name}.json").write_text(json.dumps({"complete": True, "commitHash": old}))
            reloads, reports = self.run_supervisor(rounds, cfg, folder=folder)
        self.assertEqual(reloads, [(0, [A, B]), (4, [B]), (14, [A, B])])
        self.assertEqual(reports, [pending(0), pending(2), complete(old), pending(2), complete(old),
                                   pending(1), pending(1), complete(new)])

    def test_a_report_that_cannot_be_written_withdraws_the_previous_completion(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(health.sys, "stderr", io.StringIO()) as log:
            report = health.RolloutReport(Path(folder))
            report.publish("a" * 40, 2)
            self.assertEqual(sorted(path.name for path in Path(folder).iterdir()), ["rollout-status.json", "rollout.json"])
            with patch.object(Path, "write_text", side_effect=OSError("no space")):
                report.publish("b" * 40, 2)
            self.assertEqual(list(Path(folder).iterdir()), [])
            self.assertIn("no space", log.getvalue())
            report.publish("b" * 40, 2)
            self.assertEqual(json.loads((Path(folder) / "rollout.json").read_text()),
                             {"commitHash": "b" * 40, "replicas": 2})

    def test_an_unconfirmed_reload_keeps_serving_and_retries_with_the_latest_members(self):
        failed = health.Unconfirmed("nginx did not activate the updated readiness configuration")
        rounds = [(0, {"apis": [A, B]}), (1, {"apis": [A, B]}), (2, {"apis": [B]}), (3, {"apis": [A, B]}),
                  (4, {"apis": [A, B]})]
        # The pool is back to the last confirmed one, but nginx can still apply the other late.
        reloads, _ = self.run_supervisor(rounds, confirm=[None, None, failed, None])
        self.assertEqual(reloads, [(0, [A, B]), (2, [B]), (3, [A, B])])
        self.assertEqual(self.log.count("retrying once"), 1)

    def test_a_configuration_nginx_keeps_refusing_still_stops_the_gateway(self):
        failed = health.Unconfirmed("nginx did not activate the updated readiness configuration")
        with self.assertRaisesRegex(RuntimeError, "did not activate"):
            self.run_supervisor([(0, {"apis": [A]})] * 3, confirm=[None, failed, failed])
        # The first configuration has nothing to fall back to.
        with self.assertRaisesRegex(RuntimeError, "did not activate"):
            self.run_supervisor([(0, {"apis": [A]})], confirm=[failed])

    def test_quit_without_procfs_honors_the_first_deadline_and_reaps_stalled_workers(self):
        handlers = {}
        stopped, quitting = Mock(wraps=threading.Event()), Mock(wraps=threading.Event())
        with tempfile.TemporaryDirectory() as folder, patch.object(health.subprocess, "Popen") as popen, \
                patch.object(signal, "signal", side_effect=handlers.__setitem__), patch.object(health, "confirm"), \
                patch.object(health.Membership, "sample") as sample, patch.object(health, "time") as clock, \
                patch.object(health, "worker_ids", return_value=None), \
                patch.object(health.threading, "Event", side_effect=[stopped, quitting]):
            nginx = popen.return_value
            nginx.poll.return_value = None
            nginx.wait.side_effect = [subprocess.TimeoutExpired("nginx", 1), 0]
            nginx.terminate.side_effect = lambda: setattr(nginx.poll, "return_value", 0)
            clock.monotonic.return_value = 0

            def advance(seconds):
                clock.monotonic.return_value += seconds

            def quit_again(_):
                self.assertLess(clock.monotonic.return_value, 4)
                handlers[signal.SIGQUIT](signal.SIGQUIT, None)
                return {"apis": [], "primary": [], "connector": []}

            stopped.wait.side_effect = advance
            sample.side_effect = quit_again
            cfg = config(GATEWAY_WORKER_DRAIN_SECONDS="3")
            health.supervise(cfg, ["nginx"], Path(folder) / "nginx.conf", lambda *_: "config")
            self.assertTrue(quitting.is_set())
            self.assertFalse(stopped.is_set())
            quitting.wait.assert_called_once()
            self.assertEqual(stopped.wait.call_count, 3)
            self.assertEqual(clock.monotonic.return_value, 3)
            self.assertEqual(nginx.send_signal.call_args_list, [call(signal.SIGHUP), call(signal.SIGQUIT)])
            self.assertEqual(nginx.wait.call_args_list, [call(timeout=1), call()])
            nginx.terminate.assert_called_once_with()

    def test_invalid_modes_and_ambiguous_cast(self):
        for overrides in [{"GATEWAY_ACTIVE_READINESS": "1"}, {"GATEWAY_MODE": "scene-storage"},
                          {"GATEWAY_PRIMARY_UPSTREAMS": ""},
                          {"GATEWAY_APIS_UPSTREAMS": ",".join(f"node{i}:1" for i in range(33))}]:
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                config(**overrides)

    def test_initial_configuration_cannot_route_to_unchecked_processes(self):
        initial = gateway.render(TABLE, config(), "/mime")
        self.assertNotIn("server a:1", initial)
        self.assertNotIn("server b:1", initial)
        self.assertIn("server sites:5212 resolve", initial)
        self.assertIn("server unix:/tmp/gateway/status.sock;", initial)
        self.assertIn("proxy_hide_header X-Gateway-Revision;", initial)
        self.assertIn("worker_shutdown_timeout 600s;", initial)
        custom = gateway.render(TABLE, config(GATEWAY_WORKER_DRAIN_SECONDS="240"), "/mime")
        self.assertIn("worker_shutdown_timeout 240s;", custom)
        with self.assertRaises(ValueError):
            config(GATEWAY_WORKER_DRAIN_SECONDS="0")
        self.assertEqual(initial.count("location = /_gateway/ready"), 2)
        default = gateway.render(TABLE, config(GATEWAY_ACTIVE_READINESS="false"), "/mime")
        self.assertNotIn("status.sock", default)
        self.assertNotIn("dispatch.sock", default)
        self.assertNotIn("X-Gateway-Revision", default)
        self.assertNotIn("worker_shutdown_timeout", default)
        self.assertNotIn("/_gateway/ready", default)
        self.assertIn("server a:1 resolve", default)

    def test_rollout_status_requires_active_headless_mode_and_starts_pending(self):
        for cfg in (config(), config(GATEWAY_ACTIVE_READINESS="false")):
            self.assertNotIn("/_gateway/rollout", gateway.render(TABLE, cfg, "/mime"))
        cfg = config(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                     GATEWAY_CONNECTOR_UPSTREAMS="pods:5210")
        initial = gateway.render(TABLE, cfg, "/mime")
        self.assertEqual(initial.count("location = /_gateway/rollout-status {"), 2)
        self.assertEqual(initial.count("alias /tmp/gateway/rollout-status.json;"), 2)

    def test_only_buffered_ordinary_api_writes_use_the_dispatch_socket(self):
        text = gateway.render({**TABLE, "deploy": ["/entities"]}, config(), "/mime")
        self.assertIn("upstream buffered_apis { server unix:/tmp/gateway/dispatch.sock; }", text)
        dispatch = text.split("listen unix:/tmp/gateway/dispatch.sock;", 1)[1].split("\n    }", 1)[0]
        self.assertIn("keepalive_timeout 0;", dispatch)
        self.assertIn("proxy_pass http://apis;", dispatch)
        self.assertIn("proxy_next_upstream off;", dispatch)
        self.assertIn("proxy_request_buffering off;", dispatch)
        self.assertIn("proxy_buffer_size 8k;", dispatch)
        self.assertIn("proxy_buffer_size 16k;", text)
        self.assertIn("gateway dispatch $request_method $upstream_addr $status", text)
        for path in ("/entities)", "/videos/*$"):
            route = text.split(path, 1)[1].split("\n}", 1)[0]
            self.assertIn("proxy_pass http://apis;", route)
            self.assertIn("proxy_request_buffering off;", route)
        for name in ("POST", "PUT", "PATCH", "DELETE"):
            self.assertIn(f"{name} buffered_apis;", text)
        self.assertNotIn("GET buffered_apis;", text)
        for path, target in [("/ws", "connector"), ("/auth-api/socket.io", "apis_by_client"),
                             ("/cast-presenter-service", "primary")]:
            self.assertIn(f"location = {path} {{\nproxy_pass http://{target};", text)

    def test_draining_uses_only_the_private_gateway_directory_and_listeners(self):
        rendered = gateway.render(TABLE, config(), "/mime", folder=Path("/run/isolated"), draining=True)
        self.assertNotIn("/tmp/gateway", rendered)
        self.assertNotIn("listen 8080", rendered)
        self.assertIn("listen unix:/run/isolated/dispatch.sock;", rendered)
        self.assertIn("listen unix:/run/isolated/status.sock;", rendered)
        self.assertIn("client_body_temp_path /run/isolated/client;", rendered)
        with self.assertRaises(ValueError):
            gateway.render(TABLE, config(), "/mime", folder=Path("/run/invalid;"))

    def test_refusal_and_recovery_are_independent_of_connector_and_dns(self):
        membership = health.Membership(config())
        addresses = {"a:1": A, "b:1": B}
        results = {(ip, path): True for ip in (A, B) for path in (health.READY, health.REPORT)}
        results[A, health.CONNECTOR] = True

        def sample():
            return membership.select(addresses, results.copy())

        self.assertEqual(sample(), {"apis": [], "primary": [], "connector": []})
        self.assertEqual(sample(), {"apis": [A, B], "primary": [A], "connector": [A]})
        results[A, health.READY] = False
        self.assertEqual(sample(), {"apis": [B], "primary": [], "connector": [A]})
        results[A, health.READY] = True
        self.assertEqual(sample()["apis"], [B])
        self.assertEqual(sample()["apis"], [A, B])
        addresses["a:1"] = "192.0.2.3:5210"
        self.assertEqual(sample(), {"apis": [B], "primary": [], "connector": []})
        del addresses["b:1"]
        self.assertEqual(sample()["apis"], [])

    def test_only_explicit_partial_admission_preserves_core_traffic_during_recovery(self):
        membership = health.Membership(config())
        def sample(a, b=False):
            return membership.select({"a:1": A, "b:1": B},
                                     {(A, health.READY): a, (B, health.READY): b})

        partial = health.CORE_ONLY
        self.assertNotIn("independent", sample(partial))
        self.assertEqual(sample(partial)["independent"], [A])
        self.assertNotIn("independent", sample(None))
        self.assertNotIn("independent", sample(False))
        sample(True, True)
        self.assertEqual(sample(True, True)["apis"], [A, B])
        one = sample(partial, True)
        self.assertEqual(one["apis"], [B])
        self.assertNotIn("independent", one)
        self.assertEqual(one["primary"], [])
        failed = sample(partial, partial)
        self.assertEqual(failed["apis"], [])
        self.assertEqual(failed["independent"], [A, B])
        self.assertEqual(sample(True, partial)["independent"], [A, B])
        healthy = sample(True, partial)
        self.assertEqual(healthy["apis"], [A])
        self.assertNotIn("independent", healthy)
        self.assertEqual(health.reload_interval(failed, healthy), health.MIN_RELOAD_INTERVAL)
        self.assertEqual(health.reload_interval(healthy, failed), health.MIN_RELOAD_INTERVAL)

    def test_the_gateway_is_ready_while_any_process_can_take_api_traffic(self):
        for members, status in [({}, 503), ({"primary": [A], "connector": [A]}, 503), ({"apis": [A]}, 200),
                                ({"independent": [A]}, 200)]:
            with self.subTest(members=members):
                text = gateway.render(TABLE, config(), "/mime", {"apis": [], "primary": [], "connector": [], **members})
                ready = text.split("location = /_gateway/ready {", 1)[1].split("\n}", 1)[0]
                self.assertIn(f"return {status} ", ready)

    def test_two_timeouts_withdraw_one_role_and_recovery_needs_two_passes(self):
        membership = health.Membership(config())

        def check(result):
            samples = {(A, health.CONNECTOR): True, (A, health.REPORT): True}
            if result != "pending":
                samples[A, health.READY] = result
            return membership.select({"a:1": A}, samples)

        check(True)
        ready = {"apis": [A], "primary": [A], "connector": [A]}
        withdrawn = {"apis": [], "primary": [], "connector": [A]}
        self.assertEqual(check(True), ready)
        self.assertEqual(check(None), ready)
        self.assertEqual(check(True), ready)
        self.assertEqual(check("pending"), ready)
        self.assertEqual(check("pending"), withdrawn)
        self.assertEqual(check(True), withdrawn)
        self.assertEqual(check(None), withdrawn)
        self.assertEqual(check(True), withdrawn)
        self.assertEqual(check(True), ready)
        self.assertEqual(check(None), ready)
        self.assertEqual(check(None), withdrawn)

    def test_one_late_http_timeout_does_not_count_again_in_the_next_round(self):
        late = Future()

        def submit(_check, peer, _path):
            if peer == A and not late.done():
                return late
            if peer == B:
                # The first probe times out just after the next round starts.
                late.set_result(None)
            task = Future()
            task.set_result(True)
            return task

        samples = health.Samples(Mock(submit=submit))
        first, second = (A, health.READY), (B, health.READY)
        self.assertEqual(samples.collect([first], health.probe, 0), {})
        self.assertEqual(samples.collect([first, second], health.probe, 1), {first: True, second: True})

    def test_late_explicit_refusal_is_honored(self):
        late = Future()
        executor = Mock()
        executor.submit.return_value = late
        samples = health.Samples(executor)
        role = (A, health.READY)
        self.assertEqual(samples.collect([role], health.probe, 0), {})
        late.set_result(False)
        self.assertEqual(samples.collect([role], health.probe, 1), {role: False})
        executor.submit.assert_called_once()

    def test_cold_start_needs_two_regular_connector_passes_after_initial_failure(self):
        membership = health.Membership(config(GATEWAY_APIS_UPSTREAMS="a:1"))
        with ThreadPoolExecutor(max_workers=4) as executor, patch.object(health, "resolve", return_value=A), \
                patch.object(health, "probe", return_value=False) as probe:
            samples = health.Samples(executor)
            self.assertEqual(membership.sample(samples)["connector"], [])
            probe.return_value = True
            self.assertEqual(membership.sample(samples)["connector"], [])
            self.assertEqual(membership.sample(samples)["connector"], [A])
            self.assertEqual(probe.call_args_list.count(call(A, health.CONNECTOR)), 3)

    def test_handoff_confirms_only_the_successor_in_one_round_even_after_a_gap(self):
        cfg = config(GATEWAY_CONNECTOR_UPSTREAMS="a:1,b:1")
        for gap in (0, 3):
            membership = health.Membership(cfg)
            owner = A
            calls = []

            def check(peer, path):
                calls.append((peer, path))
                return peer == owner if path == health.CONNECTOR else peer == A or owner == B

            with self.subTest(gap=gap), ThreadPoolExecutor(max_workers=8) as executor, \
                    patch.object(health, "resolve", side_effect={"a:1": A, "b:1": B}.__getitem__), \
                    patch.object(health, "probe", side_effect=check):
                samples = health.Samples(executor)
                self.assertEqual(membership.sample(samples)["connector"], [])
                self.assertEqual(membership.sample(samples)["connector"], [A])
                owner = None
                for _ in range(gap):
                    self.assertEqual(membership.sample(samples)["connector"], [])
                owner = B
                calls.clear()
                self.assertEqual(membership.sample(samples), {"apis": [A], "primary": [A], "connector": [B]})
                regular = [(peer, path) for peer in (A, B) for path in (health.READY, health.REPORT, health.CONNECTOR)]
                self.assertCountEqual(calls, [*regular, (B, health.CONNECTOR)])
                calls.clear()
                self.assertEqual(membership.sample(samples)["apis"], [A, B])
                self.assertCountEqual(calls, regular)

    def test_regular_refusal_allows_a_new_handoff_after_missed_confirmation(self):
        old, new = (A, health.CONNECTOR), (B, health.CONNECTOR)
        addresses = {"a:1": A, "b:1": B}
        membership = health.Membership(config(GATEWAY_CONNECTOR_UPSTREAMS="a:1,b:1"))
        for _ in range(2):
            membership.select(addresses, {old: True, new: False})
        samples = Mock()
        samples.collect.side_effect = [{}, {new: True}]

        def sample(result):
            results = {old: False, new: result}
            membership.confirm_handoff(samples, {old, new}, results, health.time.monotonic() + 1)
            return membership.select(addresses, results)["connector"]

        self.assertEqual(sample(True), [])  # Confirmation times out.
        self.assertEqual(sample(None), [])
        self.assertEqual(sample(True), [])  # Still on regular probes.
        samples.collect.assert_called_once()
        self.assertEqual(sample(False), [])
        self.assertEqual(sample(True), [B])
        self.assertEqual(samples.collect.call_count, 2)

    def test_handoff_skips_confirmation_when_owner_refuses_and_two_successors_pass(self):
        membership = health.Membership(config(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                                             GATEWAY_CONNECTOR_UPSTREAMS="pods:5210"))
        pods = (A, B, "192.0.2.3:5210")
        addresses = {"pods:5210": pods}
        old, first, second = ((peer, health.CONNECTOR) for peer in pods)
        for _ in range(2):
            members = membership.select(addresses, {old: True, first: False, second: False})
        self.assertEqual(members["connector"], [A])
        samples = Mock()
        results = {old: False, first: True, second: True}
        membership.confirm_handoff(samples, set(results), results, health.time.monotonic() + 1)
        samples.collect.assert_not_called()
        self.assertEqual(membership.select(addresses, results)["connector"], [])

    def test_handoff_confirmation_respects_deadline_and_owner_timeout(self):
        old, new = (A, health.CONNECTOR), (B, health.CONNECTOR)
        membership = health.Membership(config(GATEWAY_CONNECTOR_UPSTREAMS="a:1,b:1"))
        membership.previous = {old: True, new: False}
        membership.admitted.add(old)
        samples = Mock()
        with patch.object(health.time, "monotonic", return_value=1):
            for first, deadline in ((True, 2), (None, 2), (False, 1)):
                membership.confirm_handoff(samples, {old, new}, {old: first, new: True}, deadline)
            samples.collect.assert_not_called()
            results = {old: False, new: True}
            samples.collect.return_value = {new: False}
            membership.confirm_handoff(samples, {old, new}, results, 1.125)
            samples.collect.assert_called_once_with([new], health.probe, 0.125, partial=True)
            self.assertEqual(results[new], False)
            self.assertEqual(membership.select({"a:1": A, "b:1": B}, results)["connector"], [])

    def test_confirmation_observed_after_either_deadline_needs_two_regular_passes(self):
        old, new = (A, health.CONNECTOR), (B, health.CONNECTOR)
        addresses = {"a:1": A, "b:1": B}
        for deadline, resumed in ((1.125, 1.2), (2, 1.32)):
            with self.subTest(deadline=deadline), patch.object(health.time, "monotonic", return_value=1) as clock:
                membership = health.Membership(config(GATEWAY_CONNECTOR_UPSTREAMS="a:1,b:1"))
                membership.previous = {old: True, new: False}
                membership.admitted.add(old)
                samples = Mock()

                def delayed_reply(*args, **kwargs):
                    clock.return_value = resumed
                    return {new: True}

                samples.collect.side_effect = delayed_reply
                results = {old: False, new: True}
                membership.confirm_handoff(samples, {old, new}, results, deadline)
                self.assertEqual(membership.select(addresses, results)["connector"], [])
                for expected in ([], [B]):
                    results = {old: False, new: True}
                    membership.confirm_handoff(samples, {old, new}, results, resumed + 1)
                    self.assertEqual(membership.select(addresses, results)["connector"], expected)
                samples.collect.assert_called_once()

    def test_late_confirmation_preserves_other_refusals_and_allows_normal_admission(self):
        old, new, api = (A, health.CONNECTOR), (B, health.CONNECTOR), (A, health.READY)
        membership = health.Membership(config(GATEWAY_CONNECTOR_UPSTREAMS="a:1,b:1"))
        membership.previous = {old: True, new: False, api: True}
        membership.admitted = {old, api}
        late, refusal, fresh = Future(), Future(), Future()
        executor = Mock()
        executor.submit.side_effect = [refusal, late, fresh]
        samples = health.Samples(executor)
        self.assertEqual(samples.collect([api], health.probe, 0), {})
        refusal.set_result(False)
        results = {old: False, new: True}
        with patch.object(health, "CONNECTOR_CONFIRM_TIMEOUT", 0.001):
            membership.confirm_handoff(samples, {old, new}, results, health.time.monotonic() + 1)
        self.assertEqual(membership.select({"a:1": A, "b:1": B}, results)["connector"], [])
        late.set_result(True)
        fresh.set_result(True)
        next_round = samples.collect([new, api], health.probe, 1)
        self.assertEqual(next_round, {new: True, api: False})
        # A peer that can meet only the regular deadline must still get
        # two full rounds. Retrying the short check would starve it.
        membership.confirm_handoff(samples, {old, new}, next_round, health.time.monotonic() + 1)
        self.assertEqual(executor.submit.call_args_list, [call(health.probe, *key) for key in (api, new, new)])
        self.assertEqual(membership.select({"a:1": A, "b:1": B}, next_round),
                         {"apis": [], "primary": [], "connector": []})
        self.assertEqual(membership.select({"a:1": A, "b:1": B}, {new: True})["connector"], [B])

    def test_prefer_good_diagnostics_but_never_reinstate_a_refused_replica(self):
        membership = health.Membership(config())
        failed = set()

        def sample(ready=(A, B)):
            return membership.select({"a:1": A, "b:1": B}, {
                **{(ip, health.READY): ip in ready for ip in (A, B)},
                **{(ip, health.REPORT): ip not in failed for ip in (A, B)},
            })["apis"]

        sample()
        failed.add(A)
        self.assertEqual(sample(), [A, B])
        self.assertEqual(sample(), [B])
        failed.clear()
        self.assertEqual(sample(), [B])
        self.assertEqual(sample(), [A, B])
        failed.update([A, B])
        sample()
        self.assertEqual(sample(), [A, B])
        self.assertEqual(sample((A,)), [A])
        self.assertEqual(sample(()), [])

    def test_diagnostics_allow_standalone_and_require_a_connected_configured_bus(self):
        with patch.object(health, "HTTPConnection") as http:
            response = http.return_value.getresponse.return_value
            response.status = 200
            for raw, expected in [
                (b'{"details":{"postgres":{"status":"pass"}}}', True),
                (b'{"details":{"postgres":{"status":"fail"}}}', False),
                (b'{"details":{"postgres":{"status":"pass"},"nats":{"status":"fail"}}}', False),
                (b'{"details":{"postgres":{"status":"pass"},"nats":{"status":"pass"}}}', True),
                (b'{}', False), (b'not a snapshot', False)
            ]:
                response.read.return_value = raw
                self.assertEqual(health.probe(A, health.REPORT), expected)
            response.status = 503
            self.assertIs(health.probe(A, health.READY), False)
            http.return_value.request.side_effect = TimeoutError
            self.assertIsNone(health.probe(A, health.READY))
            http.return_value.request.side_effect = ConnectionRefusedError
            self.assertIs(health.probe(A, health.READY), False)
            http.return_value.close.assert_called()

    def test_dns_pins_one_address_per_process_independently_of_order(self):
        with patch.object(socket, "getaddrinfo") as lookup:
            lookup.return_value = records("2001:db8::1", "2001:db8::1")
            self.assertEqual(health.resolve("api:5210"), "[2001:db8::1]:5210")
            lookup.return_value += records("192.0.2.1")
            self.assertEqual(health.resolve("api:5210"), A)
            lookup.return_value.reverse()
            self.assertEqual(health.resolve("api:5210"), A)
            lookup.return_value += records("2001:db8::2")
            self.assertIs(health.resolve("api:5210"), health.ResolutionError.AMBIGUOUS)

    def test_headless_expansion_requires_one_explicit_pool_and_a_separate_presenter(self):
        settings = dict(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                        GATEWAY_CONNECTOR_UPSTREAMS="pods:5210", GATEWAY_PRIMARY_UPSTREAMS="cast:5210")
        for key, value in (("GATEWAY_ACTIVE_READINESS", "false"),
                           ("GATEWAY_HEADLESS_APIS", "yes"),
                           ("GATEWAY_APIS_UPSTREAMS", "pods:5210,extra:5210"),
                           ("GATEWAY_CONNECTOR_UPSTREAMS", "other:5210"),
                           ("GATEWAY_PRIMARY_UPSTREAMS", "pods:5210")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                config(**{**settings, key: value})
        self.assertTrue(config(**settings)["headless"])

    def test_headless_answers_are_deduplicated_ordered_and_bounded(self):
        with patch.object(socket, "getaddrinfo") as lookup:
            lookup.return_value = records("192.0.2.2", "2001:db8::2", "192.0.2.1", "192.0.2.1")
            for _ in range(2):
                self.assertEqual(health.resolve("pods:5210", True), (A, B))
                lookup.return_value.reverse()
            lookup.return_value = records("2001:db8::2", "2001:db8::1")
            self.assertEqual(health.resolve("pods:5210", True), ("[2001:db8::1]:5210", "[2001:db8::2]:5210"))
            lookup.return_value = records(*(f"192.0.2.{i}" for i in range(health.MAX_PODS + 1)))
            self.assertIs(health.resolve("pods:5210", True), health.ResolutionError.TOO_MANY)

    def test_headless_pool_expires_independently_of_cast_and_rechecks_reused_addresses(self):
        membership = health.Membership(config(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                                             GATEWAY_CONNECTOR_UPSTREAMS="pods:5210"))
        cast = "192.0.2.9:1"
        answer = (A, B)
        with ThreadPoolExecutor(max_workers=8) as executor, \
                patch.object(health, "resolve", side_effect=lambda name, *_: cast if name == "a:1" else answer), \
                patch.object(health, "probe", side_effect=lambda ip, path: path != health.CONNECTOR or ip == A):
            samples = health.Samples(executor)
            membership.sample(samples)
            expected = {"apis": [A, B], "primary": [cast], "connector": [A], "rollout": []}
            self.assertEqual(membership.sample(samples), expected)
            answer = health.ResolutionError.TEMPORARY
            self.assertEqual(membership.sample(samples), expected)
            membership.pods_seen -= health.POD_DNS_LIMIT
            empty = {"apis": [], "primary": [cast], "connector": [], "rollout": []}
            self.assertEqual(membership.sample(samples), empty)
            answer = (A, B)
            self.assertEqual(membership.sample(samples), empty)
            self.assertEqual(membership.sample(samples), expected)
            answer = health.ResolutionError.MISSING
            self.assertEqual(membership.sample(samples), empty)

    def test_pods_outlast_a_dns_outage_only_while_they_serve(self):
        """After ten seconds without DNS an address stays while it has a role, for a minute in all."""
        cfg = config(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                     GATEWAY_CONNECTOR_UPSTREAMS="pods:5210")
        gone, core, slow = (False, False), (health.CORE_ONLY, False), (None, None)
        api, both, owner = (True, False), (True, True), (False, True)

        def play(*rounds):
            """The API pool, the connector and the core-only pool after each (second, DNS answer, A, B)."""
            membership = health.Membership(cfg)
            samples = Mock()
            with patch.object(health, "time") as clock, patch.object(health.sys, "stderr", io.StringIO()) as log:
                for now, pods, *states in rounds:
                    clock.monotonic.return_value = now
                    lookup = {("pods:5210", True): pods, ("a:1",): "192.0.2.9:1"}
                    probes = {(ip, path): ok for ip, state in zip((A, B), states)
                              for path, ok in ((health.READY, state[0]), (health.CONNECTOR, state[1]))}
                    samples.collect.side_effect = [lookup, probes]
                    if membership.had_connector:
                        # A lone successor is asked again at once.
                        samples.collect.side_effect = [lookup, probes, probes]
                    result = membership.sample(samples)
            return result["apis"], result["connector"], result.get("independent"), log.getvalue()

        down = health.ResolutionError.TEMPORARY
        start = [(0, (A, B), both, api), (1, (A, B), both, api)]
        for name, rounds, expected in [
            ("both serve", [(30, down, both, api), (60, down, both, api)], ([A, B], [A], None)),
            ("a minute has passed", [(60, down, both, api), (61, down, both, api)], ([], [], None)),
            ("one stops: another program at its address is not admitted",
             [(12, down, both, gone), (13, down, both, api), (14, down, both, api)], ([A], [A], None)),
            # The last DNS answer came at second 1.
            ("a failed address can qualify again up to ten seconds",
             [(9, down, both, gone), (10, down, both, api), (10.9, down, both, api), (12, down, both, api)],
             ([A, B], [A], None)),
            ("and not from ten seconds on",
             [(10.5, down, both, gone), (11, down, both, api), (11.9, down, both, api), (12.5, down, both, api)],
             ([A], [A], None)),
            ("one timeout changes nothing", [(12, down, both, slow), (13, down, both, api)], ([A, B], [A], None)),
            ("two timeouts drop it",
             [(12, down, both, slow), (13, down, both, slow), (14, down, both, api), (15, down, both, api)],
             ([A], [A], None)),
            ("one stops in the first ten seconds and comes back",
             [(3, down, both, gone), (4, down, both, api), (5, down, both, api)], ([A, B], [A], None)),
            ("the connector moves to a pod that serves",
             [(12, down, gone, both), (13, down, gone, both)], ([B], [B], None)),
            ("a connector owner that isn't ready stays, and is ready again",
             [(12, down, owner, api), (13, down, owner, api), (14, down, both, api), (15, down, both, api)],
             ([A, B], [A], None)),
            ("storage fails on every pod, then recovers",
             [(12, down, core, core), (13, down, core, core)], ([], [], [A, B])),
            ("one timeout without storage",
             [(12, down, core, core), (13, down, core, core), (14, down, slow, slow), (15, down, core, core),
              (16, down, core, core)], ([], [], [A, B])),
            ("two timeouts without storage",
             [(12, down, core, core), (13, down, core, core), (14, down, slow, slow), (15, down, slow, slow),
              (16, down, core, core), (17, down, core, core)], ([], [], None)),
            ("storage is back", [(12, down, core, core), (13, down, core, core), (14, down, api, api),
                                 (15, down, api, api)], ([A, B], [], None)),
            ("DNS is back: a dropped address qualifies again",
             [(12, down, both, gone), (13, down, both, api), (14, (A, B), both, api), (15, (A, B), both, api)],
             ([A, B], [A], None)),
            ("DNS says the name is gone", [(12, health.ResolutionError.MISSING, both, api)], ([], [], None)),
        ]:
            with self.subTest(name):
                self.assertEqual(play(*start, *rounds)[:3], expected)
        self.assertIn("gateway excluding pods:5210: DNS lookup pending", play(*start, (61, down, both, api))[3])

    def test_no_release_is_complete_without_a_recent_dns_answer(self):
        """A pod of the old release that DNS no longer lists can still run."""
        membership = health.Membership(config(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                                              GATEWAY_CONNECTOR_UPSTREAMS="pods:5210"))
        old, new = health.Deployment("a" * 40, 2), health.Deployment("b" * 40, 2)
        c, down = "192.0.2.3:5210", health.ResolutionError.TEMPORARY
        every, samples, reported = (A, B, c), Mock(), {}

        def answers(now, pods, first):
            ready, report = {"slow": (None, None), "old": (True, old)}[first]
            probes = {**{(ip, health.READY): True for ip in (B, c)}, **{(ip, health.REPORT): new for ip in (B, c)},
                      **{(ip, health.CONNECTOR): ip == B for ip in every},
                      (A, health.READY): ready, (A, health.REPORT): report}
            return [{("pods:5210", True): pods}, probes, probes]

        with patch.object(health, "time") as clock, patch.object(health.sys, "stderr", io.StringIO()):
            for now, pods, first in [(0, every, "old"), (1, every, "old"), (9, down, "slow"), (10, down, "slow"),
                                     (11, down, "old"), (12, down, "old"), (13, every, "old"), (14, every, "old"),
                                     (15, (B, c), "old"), (16, (B, c), "old")]:
                clock.monotonic.return_value = now
                samples.collect.side_effect = answers(now, pods, first)
                result = membership.sample(samples)
                reported[now] = (result["apis"], result["rollout"])
        self.assertEqual(reported[12], ([B, c], []))
        self.assertEqual(reported[14], ([A, B, c], []))
        self.assertEqual(reported[16], ([B, c], [new.revision]))

    def test_rollout_needs_one_connector_and_two_matching_reports_from_every_expected_pod(self):
        membership = health.Membership(config(GATEWAY_APIS_UPSTREAMS="pods:5210", GATEWAY_HEADLESS_APIS="true",
                                             GATEWAY_CONNECTOR_UPSTREAMS="pods:5210"))
        old, new = health.Deployment("a" * 40, 2), health.Deployment("b" * 40, 2)

        def sample(a, b, owners=(A,)):
            pods = {pod: report for pod, report in ((A, a), (B, b)) if report is not None}
            return membership.select({"pods:5210": tuple(pods)}, {
                **{(ip, health.READY): True for ip in pods},
                **{(ip, health.REPORT): report for ip, report in pods.items()},
                **{(ip, health.CONNECTOR): ip in owners for ip in pods},
            })["rollout"]

        self.assertEqual(sample(old, old), [])
        self.assertEqual(sample(old, old), [old.revision])
        self.assertEqual(sample(old, new), [])
        self.assertEqual(sample(new, new), [])
        self.assertEqual(sample(new, new), [new.revision])
        self.assertEqual(sample(new, None), [])
        self.assertEqual(sample(new, new, ()), [])
        self.assertEqual(sample(new, new, ()), [])
        self.assertEqual(sample(new, new, (A, B)), [])
        self.assertEqual(sample(new, new, (A, B)), [])
        self.assertEqual(sample(new, False), [])

    def test_temporary_dns_failures_keep_probing_but_missing_or_ambiguous_names_withdraw(self):
        membership = health.Membership(config(GATEWAY_APIS_UPSTREAMS="a:5210", GATEWAY_PRIMARY_UPSTREAMS="a:5210"))
        with ThreadPoolExecutor(max_workers=4) as executor, patch.object(health, "probe", return_value=True) as probe, \
                patch.object(socket, "getaddrinfo") as lookup, patch.object(health.sys, "stderr", io.StringIO()) as log:
            samples = health.Samples(executor)
            lookup.return_value = records("192.0.2.1")
            self.assertEqual(membership.sample(samples)["apis"], [])
            self.assertEqual(membership.sample(samples)["apis"], [A])
            for error in (socket.gaierror(socket.EAI_AGAIN, "retry"), TimeoutError()):
                lookup.side_effect = error
                self.assertEqual(membership.sample(samples)["apis"], [A])
            probe.side_effect = lambda _, path: path != health.READY
            self.assertEqual(membership.sample(samples), {"apis": [], "primary": [], "connector": [A]})
            probe.side_effect = None
            lookup.side_effect = socket.gaierror(socket.EAI_NONAME, "missing")
            self.assertEqual(membership.sample(samples)["connector"], [])
            self.assertIn("a:5210: no DNS address", log.getvalue())
            lookup.side_effect = TimeoutError
            self.assertEqual(membership.sample(samples)["connector"], [])
            self.assertEqual(membership.sample(samples)["connector"], [])
            lookup.side_effect = None
            membership.sample(samples)
            self.assertEqual(membership.sample(samples)["apis"], [A])
            lookup.return_value = records("192.0.2.1", "192.0.2.2")
            self.assertEqual(membership.sample(samples)["apis"], [])
            self.assertIn("a:5210: multiple addresses", log.getvalue())

    def test_cast_grace_survives_a_resolver_restart_independently_of_nginx_dns_cache(self):
        cfg = config(GATEWAY_APIS_UPSTREAMS="a:1", GATEWAY_DNS_VALID_SECONDS="2")
        membership = health.Membership(cfg)
        samples = Mock()
        healthy = {(A, path): True for path in (health.READY, health.REPORT, health.CONNECTOR)}
        lookup = {("a:1",): A}
        with patch.object(health, "time") as clock, patch.object(health.sys, "stderr", io.StringIO()):
            for now, expected in [(0, []), (1, [A]), (16, [A]), (60, [A]), (61, [])]:
                clock.monotonic.return_value = now
                samples.collect.side_effect = [lookup if now < 2 else {}, healthy]
                self.assertEqual(membership.sample(samples)["primary"], expected)
        with self.assertRaisesRegex(ValueError, "GATEWAY_CAST_DNS_GRACE_SECONDS"):
            config(GATEWAY_CAST_DNS_GRACE_SECONDS="0")

    def test_stale_primary_expires_without_losing_api_or_connector(self):
        for primary in ["a:1", ""]:
            cfg = config(GATEWAY_APIS_UPSTREAMS="a:1", GATEWAY_PRIMARY_UPSTREAMS=primary,
                         GATEWAY_CAST_DNS_GRACE_SECONDS="5")
            membership = health.Membership(cfg)
            lookup = {("a:1",): A}
            pending = {}
            failed = {("a:1",): health.ResolutionError.TEMPORARY}
            healthy = {(A, path): True for path in (health.READY, health.REPORT, health.CONNECTOR)}
            samples = Mock()
            with self.subTest(primary=primary), patch.object(health, "time") as clock, \
                    patch.object(health.sys, "stderr", io.StringIO()) as log:
                for now, answer, expected in [(0, lookup, []), (1, lookup, [A]), (5, pending, [A]),
                                              (6, failed, []), (7, pending, []), (8, lookup, [A])]:
                    clock.monotonic.return_value = now
                    samples.collect.side_effect = [answer, healthy]
                    result = membership.sample(samples)
                    self.assertEqual(result["primary"], expected)
                    if now:
                        self.assertEqual(result["apis"], [A])
                        self.assertEqual(result["connector"], [A])
                self.assertEqual(log.getvalue().count("DNS answer expired"), 1)
                stale = {"apis": [A], "primary": [], "connector": [A]}
                rendered = gateway.render(TABLE, cfg, "/mime", stale)
                self.assertIn("upstream primary { zone primary 64k; server unix:/tmp/gateway/status.sock;", rendered)
                self.assertIn("proxy_pass http://primary;", rendered)

    def test_a_file_server_that_cannot_start_is_retried(self):
        dead, live = Mock(pid=1), Mock(pid=2)
        dead.poll.return_value, live.poll.return_value = 1, None
        log = io.StringIO()
        with tempfile.TemporaryDirectory() as folder, patch.object(health.sys, "stderr", log), \
                patch.object(health.os, "killpg") as killpg, patch.object(health.subprocess, "Popen") as popen:
            popen.side_effect = [dead, BlockingIOError("no process left"), BlockingIOError("no process left"), live]
            files = health.FileServer(["nginx"], Path(folder) / "files.sock")
            for _ in range(4):
                files.ensure()
            self.assertIs(files.process, live)
            self.assertEqual(popen.call_count, 4)
            # A process id can be reused, so the dead group is killed once.
            killpg.assert_called_once_with(1, signal.SIGKILL)
        self.assertEqual(log.getvalue().count("exited; restarting it"), 1)
        self.assertEqual(log.getvalue().count("did not start; retrying: no process left"), 1)

    def test_worker_alert_rearms_after_old_workers_exit(self):
        with patch.object(health, "worker_count", side_effect=[2, 10, 15, 16, None, 17, 2, 18]), \
                patch.object(health.sys, "stderr", io.StringIO()) as log:
            watch = health.WorkerWatch(123)
            for _ in range(2):
                watch.sample()
            self.assertEqual(log.getvalue(), "")
            for _ in range(5):
                watch.sample()
            self.assertEqual(log.getvalue().count("nginx worker count high"), 2)
            self.assertIn("workers=16 startup=2", log.getvalue())
            self.assertIn("workers=18 startup=2", log.getvalue())

    def test_worker_count_tolerates_missing_procfs(self):
        with patch("builtins.open", side_effect=FileNotFoundError):
            self.assertIsNone(health.worker_count(123))
        for count, reason in [(None, "procfs unavailable"), (0, "zero workers at startup")]:
            with patch.object(health, "worker_count", return_value=count) as read, \
                    patch.object(health.sys, "stderr", io.StringIO()) as log:
                watch = health.WorkerWatch(123)
                watch.sample()
                watch.sample()
                read.assert_called_once_with(123)
                self.assertEqual(log.getvalue().count("worker monitoring disabled"), 1)
                self.assertIn(reason, log.getvalue())
        with patch("builtins.open", return_value=io.BytesIO(b"101 202 303 ")):
            self.assertEqual(health.worker_count(123), 3)

    def test_pending_lookup_keeps_last_address_and_late_answer_is_consumed_once(self):
        membership = health.Membership(config(GATEWAY_APIS_UPSTREAMS="a:1"))
        late = Future()
        answers = iter([A, A, late, B])
        probed = []

        def submit(check, *args):
            task = Future()
            if check is health.resolve:
                answer = next(answers)
                if answer is late:
                    return late
                task.set_result(answer)
            else:
                if args[1] == health.READY:
                    probed.append(args[0])
                task.set_result(True)
            return task

        samples = health.Samples(Mock(submit=submit))
        with patch.object(health, "INTERVAL", 0):
            self.assertEqual(membership.sample(samples)["apis"], [])
            self.assertEqual(membership.sample(samples)["apis"], [A])
            self.assertEqual(membership.sample(samples)["apis"], [A])
            self.assertEqual(membership.sample(samples)["apis"], [A])
            late.set_result(B)
            self.assertEqual(membership.sample(samples)["apis"], [])
            self.assertEqual(membership.sample(samples)["apis"], [B])
        self.assertEqual(probed, [A, A, A, A, B, B])
