"""Offline checks of the pure parts of services/catalyst/scripts/public-surface-diff.py."""
import importlib.util
import re
import json
import struct
import unittest
import uuid
from pathlib import Path

spec = importlib.util.spec_from_file_location("psd", Path(__file__).resolve().parents[2] / "services/catalyst/scripts/public-surface-diff.py")
psd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(psd)
ROOT = Path(__file__).resolve().parents[2]


class Wire(unittest.TestCase):
    def test_frame_header_matches_the_statistics_wire(self):
        producer = uuid.UUID("00000000-0000-4000-8000-0000000000f1")
        update = {"Snapshot": {"revision": 7, "state": psd.snapshot_state(1)}}
        frames = list(psd.frames(update, producer, 7))
        self.assertTrue(frames)
        joined = b""
        for index, frame in enumerate(frames):
            self.assertEqual(frame[:4], b"STS2")
            self.assertEqual(frame[4:20], producer.bytes)
            self.assertEqual(struct.unpack_from("<QQQ", frame, 20), (7, index, len(frames)))
            self.assertLessEqual(len(frame), psd.FRAME_LIMIT)
            joined += frame[psd.HEADER_BYTES:]
        self.assertEqual(json.loads(joined), update)

    def test_varint_and_protobuf(self):
        self.assertEqual(psd.varint(300), b"\xac\x02")
        self.assertEqual(psd.field_len(1, b"ab"), b"\x0a\x02ab")
        self.assertTrue(psd.island_status().startswith(b"\x0a"))

    def test_the_fixture_members_are_well_formed(self):
        for member in psd.snapshot_state(1)["members"]:
            self.assertRegex(member["wallet"], r"^0x[0-9a-f]{40}$")

    def test_the_wire_constants_are_the_rust_ones(self):
        source = (ROOT / "services/catalyst/comms/src/protocol/bus/statistics.rs").read_text(encoding="utf-8")
        self.assertIn(f'pub const SNAPSHOTS_SUBJECT: &str = "{psd.SNAPSHOTS_SUBJECT}";', source)
        self.assertEqual(psd.FRAME_LIMIT, eval(re.search(r"const MAX_FRAME_BYTES: usize = ([0-9 *]+);", source)[1]))
        self.assertEqual(psd.HEADER_BYTES, int(re.search(r"const HEADER_BYTES: usize = (\d+);", source)[1]))
        self.assertIn('const MAGIC: &[u8; 4] = b"STS2";', source)

    def test_a_challenge_request_and_its_answer(self):
        frame = psd.ws_frame(b"\x0a\x02ab")
        header, size, opcode = psd.ws_layout(frame)
        self.assertEqual((header, size, opcode), (6, 4, 2))
        mask = frame[2:6]
        self.assertEqual(bytes(b ^ mask[i % 4] for i, b in enumerate(frame[6:])), b"\x0a\x02ab")
        self.assertIsNone(psd.ws_layout(b"\x82\x7e\x01"))  # a 16-bit length not read yet
        nonce = "dcl-" + "ab" * 32
        answer = psd.field_len(1, psd.field_len(1, nonce.encode()) + psd.field_varint(2, 1))
        text = psd.ws_message_text(2, answer)
        self.assertEqual(text, f'binary ServerPacket\n1 {{\n  1: "{nonce}"\n  2: 1\n}}')
        _, body = psd.normalize({"status": 101, "headers": [], "body": text.encode()}, [], used := set())
        self.assertIn('1: "dcl-<nonce>"', body)
        self.assertEqual(used, {"the `/ws` challenge nonce"})
        self.assertTrue(psd.ws_message_text(2, b"\x0a\x05ab").startswith("binary, not a protobuf message"))
        self.assertEqual(psd.ws_message_text(8, b"\x03\xefbad"), "close 1007 bad")


class Normalization(unittest.TestCase):
    def test_only_listed_fields_are_replaced_and_the_rest_is_byte_exact(self):
        used = set()
        text = '{"uptime": 5,"peers":[{"timestamp":1.5e3,"address":"0xa","n":1e+21}],"x":true}'
        out = psd.scrub_text(text, used)
        self.assertEqual(out, '{"uptime": "<volatile:int>","peers":[{"timestamp":"<volatile:float>","address":"0xa","n":1e+21}],"x":true}')
        self.assertEqual(used, {"body field `uptime`", "body field `timestamp`"})

    def test_field_order_and_number_spelling_survive_normalization(self):
        for body in (b'{"b":1,"a":2}', b'{"a":2,"b":1}', b'{"n":1e+21}', b'{"n":1e21}'):
            _, text = psd.normalize({"status": 200, "headers": [], "body": body}, [], set())
            self.assertEqual(text, body.decode())

    def test_ports_and_headers(self):
        used = set()
        capture = {"status": 200, "headers": [("date", "x"), ("content-type", "t")],
                   "body": b'{"url":"http://127.0.0.1:4242/x"}'}
        headers, body = psd.normalize(capture, [4242], used)
        self.assertEqual(headers, ["date: <volatile>", "content-type: t"])
        self.assertIn("127.0.0.1:<port>", body)

    def test_metrics_series_keeps_values(self):
        text = "# HELP a b\na_total 3\nb{x=\"1\"} 2.5\n"
        self.assertEqual(psd.metrics_series(text), {"a_total": "3", 'b{x="1"}': "2.5"})

    def test_metric_values_are_replaced_only_by_rule(self):
        used = set()
        text = "# TYPE a counter\n# TYPE h_seconds histogram\na_total 3\nprocess_cpu_seconds_total 9\nh_seconds_sum 1.5\nh_seconds_bucket{le=\"1\"} 2\n"
        out = psd.normalize_metrics(text, used).splitlines()
        self.assertIn("a_total 3", out)
        self.assertIn("process_cpu_seconds_total <volatile>", out)
        self.assertIn("h_seconds_sum <volatile>", out)
        self.assertIn('h_seconds_bucket{le="1"} <volatile>', out)
        self.assertIn("# TYPE a counter", out)
        self.assertEqual(len(used), 2)

    def test_polled_503_request_series_are_dropped(self):
        used = set()
        text = ("# TYPE dcl_http_requests_total counter\n"
                'dcl_http_requests_total{route="/core-status",status_code="503"} 1\n'
                'dcl_http_request_duration_seconds_count{route="/core-status",status_code="503"} 1\n'
                'dcl_http_requests_total{route="/core-status",status_code="200"} 4\n')
        out = psd.normalize_metrics(text, used).splitlines()
        self.assertEqual(out, ["# TYPE dcl_http_requests_total counter",
                               'dcl_http_requests_total{route="/core-status",status_code="200"} <volatile>'])
        self.assertIn("metric series: HTTP request series of 503 answers (seen while polling, in some runs only)", used)

    def test_timing_family_series_are_dropped_and_their_help_stays(self):
        used = set()
        text = '# HELP dcl_job_runs_total r\ndcl_job_runs_total{job="a"} 1\nother_total 2\n'
        out = psd.normalize_metrics(text, used).splitlines()
        self.assertEqual(out, ["# HELP dcl_job_runs_total r", "other_total 2"])
        self.assertEqual(len(used), 1)


def surface(body, status=200):
    return ([], f"status {status}\n{body}", {"status": status, "body": body.encode()})


def metrics(text, status=200):
    return ([], text, {"status": status, "body": text.encode()})


def sides(base, head, base2=None):
    return {"base": base, "head": head, "base2": base if base2 is None else base2}


class Comparison(unittest.TestCase):
    def test_equal_surfaces_are_identical(self):
        s = {"GET /a": surface("x")}
        rows, differences, noisy, _, _ = psd.compare_surfaces(sides(s, dict(s)))
        self.assertEqual((differences, noisy), ([], []))
        self.assertTrue(rows[0][3])

    def test_a_surface_on_one_side_only_is_a_difference_either_way(self):
        both = {"GET /a": surface("x")}
        added = dict(both, **{"presence.new (rows)": surface("[]")})
        for base, head in ((both, added), (added, both)):
            _, differences, _, _, _ = psd.compare_surfaces(sides(base, head, base))
            self.assertEqual(differences, ["presence.new (rows)"])

    def test_base_unequal_to_itself_is_noise(self):
        _, _, noisy, _, _ = psd.compare_surfaces(sides({"GET /a": surface("1")}, {"GET /a": surface("1")},
                                                    {"GET /a": surface("2")}))
        self.assertEqual(noisy, ["GET /a"])

    BASE = '# TYPE a gauge\na{x="1"} 1\na{x="2"} 1\n'

    def row(self, head, expect="", base=None, base_status=200, head_status=200):
        out = psd.compare_surfaces(sides({psd.METRICS: metrics(base or self.BASE, base_status)},
                                         {psd.METRICS: metrics(head, head_status)}), expect)
        return out[0][0][3], out[1]

    def test_identical_scrape(self):
        self.assertEqual(self.row(self.BASE), (True, []))

    def test_a_removed_label_set_is_a_difference_even_with_expected_metrics(self):
        self.assertEqual(self.row('# TYPE a gauge\na{x="1"} 1\n', expect="^new_")[0], False)

    def test_a_new_label_set_of_an_old_family_is_a_difference(self):
        self.assertEqual(self.row(self.BASE + 'a{x="3"} 1\n', expect="^new_")[0], False)

    def test_expected_new_family_passes_including_its_histogram_parts(self):
        head = self.BASE + '# HELP new_h h\n# TYPE new_h histogram\nnew_h_bucket{le="1"} 0\nnew_h_sum 0\nnew_h_count 0\n'
        self.assertEqual(self.row(head, expect="^new_h$")[0], True)
        self.assertEqual(self.row(head, expect="^other")[0], False)
        self.assertEqual(self.row(head)[0], False)

    def test_a_changed_value_is_a_difference(self):
        self.assertEqual(self.row(self.BASE.replace('x="1"} 1', 'x="1"} 2'))[0], False)

    def test_a_scrape_failing_on_the_head_only_is_a_difference(self):
        self.assertEqual(self.row("", head_status=500)[0], False)

    def test_no_scrape_on_either_side_is_not_captured(self):
        self.assertEqual(self.row("", base_status=0, head_status=0, base="")[0], "n/a")

    def test_a_scrape_failing_on_both_sides_is_no_verdict_when_it_is_required(self):
        out = psd.compare_surfaces(sides({psd.METRICS: metrics("", 0)}, {psd.METRICS: metrics("", 0)}), "", True)
        self.assertEqual((out[1], out[4]), ([], [psd.METRICS]))

    FAILED = ([], "status error: OSError\n", {"status": "error: OSError", "body": b""})

    def test_a_failed_request_on_both_sides_is_no_verdict(self):
        out = psd.compare_surfaces(sides({"GET /a": self.FAILED}, {"GET /a": self.FAILED}))
        self.assertEqual((out[1], out[4]), ([], ["GET /a"]))

    def test_a_failed_request_on_one_side_is_a_difference(self):
        out = psd.compare_surfaces(sides({"GET /a": surface("x")}, {"GET /a": self.FAILED}))
        self.assertEqual((out[1], out[4]), (["GET /a"], []))

    def test_counter_named_count_keeps_its_value_but_histogram_count_does_not(self):
        text = "# TYPE x_count counter\nx_count 3\n# TYPE h histogram\nh_count 3\nh_sum 1\n"
        out = psd.normalize_metrics(text, set()).splitlines()
        self.assertIn("x_count 3", out)
        self.assertIn("h_count <volatile>", out)

    def test_port_boundary_and_content_length(self):
        used = set()
        capture = {"status": 200, "headers": [("content-length", "10")],
                   "body": b'{"a":"127.0.0.1:4512","b":"127.0.0.1:45123","count":4512,"c":"x:4512"}'}
        headers, body = psd.normalize(capture, [4512], used)
        self.assertIn('"127.0.0.1:<port>"', body)
        self.assertIn("127.0.0.1:45123", body)
        self.assertIn('"count":4512', body)  # a number that equals a port is a value
        self.assertIn('"x:4512"', body)
        self.assertEqual(headers, ["content-length: <body-length-dependent>"])

    def test_declared_families_include_helper_declarations(self):
        text = ('CounterFamily::new(\n "a_total"\n) counter("b_total", "h") histogram(\n"c_seconds"'
                ' dcl_metrics::gauge!("d_lag", "h") counter!(\n "e_total")')
        self.assertEqual(set(psd.DECLARATION.findall(text)), {"a_total", "b_total", "c_seconds", "d_lag", "e_total"})

    def test_the_source_scan_reads_the_linked_crates_only(self):
        crates = {c.relative_to(ROOT).as_posix() for c in psd.linked_crates(ROOT)}
        self.assertIn("services/catalyst", crates)
        self.assertIn("services/catalyst/comms", crates)
        self.assertIn("library/dcl-metrics", crates)
        self.assertNotIn("services/catalyst/comms-e2e", crates)
        self.assertGreater(len(psd.declared_families(ROOT)), 50)

    def test_every_route_of_the_statistics_router_is_driven(self):
        source = (ROOT / "services/catalyst/comms/src/stats/http.rs").read_text(encoding="utf-8")
        driven = {path for _, _, path, _ in psd.HTTP_SURFACES}
        literals = re.findall(r'\("(/[a-z/-]+)", Route::\w+\)', source)
        suffixes = re.findall(r'\("([a-z-]+)", Route::(?:Parcels|Peers|Islands)\)', source)
        self.assertGreaterEqual(len(literals), 8)  # the patterns still match the router's source
        self.assertEqual(sorted(suffixes), ["islands", "parcels", "peers"])
        for literal in literals:
            self.assertTrue(any(d == literal or d.endswith(literal) for d in driven), literal)
        for prefix in ("", "/comms", "/stats", "/archipelago-ea-stats", "/archipelago-ea-stats/comms"):
            for suffix in suffixes:
                self.assertIn(f"{prefix}/{suffix}", driven)

    def test_realm_provider_has_probes_and_both_hot_scenes_requests(self):
        requests = [(path, headers.get("Origin")) for _, method, path, headers in psd.HTTP_SURFACES
                    if method == "GET"]
        for probe in ("live", "ready", "startup"):
            self.assertIn((f"/realm-provider-ea/health/{probe}", None), requests)
        for origin in (None, "https://example.com"):
            self.assertIn(("/realm-provider-ea/hot-scenes", origin), requests)

    def test_every_route_of_the_presence_routers_is_driven(self):
        driven = {path.split("?")[0] for _, _, path, _ in psd.HTTP_SURFACES}
        for router, mounts in (("services/catalyst/src/presence/mod.rs", ("/presence",)),
                               ("services/catalyst/comms/src/presence/mod.rs", ("", "/worlds-content-server"))):
            routes = re.findall(r'\.route\("(/[^"]+)"', (ROOT / router).read_text(encoding="utf-8"))
            self.assertTrue(routes, router)
            for route in routes:
                pattern = re.compile("^" + re.sub(r"\\\{[a-z_]+\\\}", "[^/]+", re.escape(route)) + "$")
                for mount in mounts:
                    self.assertTrue(any(pattern.match(d[len(mount):]) for d in driven if d.startswith(mount)),
                                    mount + route)

    def test_the_gap_stages_name_routes_that_are_driven(self):
        driven = {path for _, _, path, _ in psd.HTTP_SURFACES}
        self.assertTrue(set(psd.STAGE_ROUTES) <= driven)

    def test_the_phases_differ_so_that_changes_are_observable(self):
        first, final, second = (psd.snapshot_state(1, p) for p in ("first", "final", "second"))
        self.assertNotEqual(first["islands"], final["islands"])
        self.assertNotEqual(first["discovery"], final["discovery"])
        self.assertNotEqual(first["members"], final["members"])
        self.assertNotEqual(second["members"], final["members"])

    def test_every_snapshot_carries_an_empty_peer_list_for_the_base(self):
        for phase in ("first", "final", "second"):
            self.assertEqual(psd.snapshot_state(1, phase)["peers"], [])

    def test_the_first_phase_holds_none_of_the_final_counts(self):
        first = psd.snapshot_state(1, "first")
        genesis = [m for m in first["members"] if m["realm"] == psd.GENESIS]
        for count in (len(first["members"]), len(genesis)):
            self.assertNotIn(count, psd.FINAL_COUNTS)
        # The `/metrics` wait reads the Genesis gauge: the first phase cannot satisfy it.
        self.assertFalse(psd.FINAL_GENESIS_GAUGE.endswith(f" {len(genesis)}\n"))

    def test_every_gap_stage_moves_a_listed_genesis_member(self):
        # What the statistics routes list: Genesis members with a parcel.
        listed = lambda members: {(w, tuple(c)) for w, r, _, c in members if r == psd.GENESIS and c}
        final = listed(psd.MEMBERS)
        second = listed([(m["wallet"], m["realm"], None, m["parcel"]) for m in psd.snapshot_state(1, "second")["members"]])
        self.assertNotEqual(second, final)  # the snapshot that ends the gap shows
        self.assertTrue(listed(psd.BOGUS_MEMBERS) - final)  # what the gap must hide would show
        # The change after the snapshot (an upsert of MEMBERS[2]) brings the listed members back to the final state.
        restored = {m[0]: m for m in [(m["wallet"], m["realm"], None, m["parcel"])
                                      for m in psd.snapshot_state(1, "second")["members"]]}
        restored[psd.MEMBERS[2][0]] = psd.MEMBERS[2]
        self.assertEqual(listed(restored.values()), final)


if __name__ == "__main__":
    unittest.main()
