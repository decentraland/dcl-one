"""Admission policy independent of the nginx process and the host resolver."""
import importlib.util
from pathlib import Path
import socket
import unittest
from unittest.mock import patch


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


class ReadinessTest(unittest.TestCase):
    def test_reload_rejects_stale_worker_revision(self):
        with patch.object(health, "HTTPConnection") as client, patch.object(socket, "socket"), \
                patch.object(health.time, "monotonic", side_effect=[0, 1, 6]), \
                patch.object(health.time, "sleep"), patch.object(health.subprocess, "Popen") as nginx:
            nginx.return_value.poll.return_value = None
            client.return_value.getresponse.return_value.getheader.return_value = "1"
            with self.assertRaisesRegex(RuntimeError, "did not activate"):
                health.confirm("/gateway/status.sock", 2, nginx.return_value)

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
        self.assertIn("worker_shutdown_timeout 600s;", initial)
        custom = gateway.render(TABLE, config(GATEWAY_WORKER_DRAIN_SECONDS="240"), "/mime")
        self.assertIn("worker_shutdown_timeout 240s;", custom)
        with self.assertRaises(ValueError):
            config(GATEWAY_WORKER_DRAIN_SECONDS="0")
        self.assertEqual(initial.count("location = /_gateway/ready"), 2)
        default = gateway.render(TABLE, config(GATEWAY_ACTIVE_READINESS="false"), "/mime")
        self.assertNotIn("status.sock", default)
        self.assertNotIn("worker_shutdown_timeout", default)
        self.assertNotIn("/_gateway/ready", default)
        self.assertIn("server a:1 resolve", default)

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
            http.return_value.request.side_effect = TimeoutError
            self.assertFalse(health.probe(A, health.READY))
            http.return_value.close.assert_called()

    def test_deduplicate_identical_answers_and_fail_closed_for_multiple_addresses(self):
        with patch.object(socket, "getaddrinfo") as lookup:
            lookup.return_value = [(None, None, None, None, ("2001:db8::1", 80))] * 2
            self.assertEqual(health.resolve("api:80"), "[2001:db8::1]:80")
            lookup.return_value.append((None, None, None, None, ("192.0.2.2", 80)))
            self.assertIsNone(health.resolve("api:80"))
            lookup.side_effect = socket.gaierror()
            self.assertIsNone(health.resolve("api:80"))
