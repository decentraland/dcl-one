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


def surface(body, status=200):
    return ([], f"status {status}\n{body}", {"status": status, "body": body.encode()})


def metrics(text, status=200):
    return ([], text, {"status": status, "body": text.encode()})


def sides(base, head, base2=None):
    return {"base": base, "head": head, "base2": base if base2 is None else base2}


class Comparison(unittest.TestCase):
    def test_equal_surfaces_are_identical(self):
        s = {"GET /a": surface("x")}
        rows, differences, noisy, _ = psd.compare_surfaces(sides(s, dict(s)))
        self.assertEqual((differences, noisy), ([], []))
        self.assertTrue(rows[0][3])

    def test_a_surface_on_one_side_only_is_a_difference_either_way(self):
        both = {"GET /a": surface("x")}
        added = dict(both, **{"presence.new (rows)": surface("[]")})
        for base, head in ((both, added), (added, both)):
            _, differences, _, _ = psd.compare_surfaces(sides(base, head, base))
            self.assertEqual(differences, ["presence.new (rows)"])

    def test_base_unequal_to_itself_is_noise(self):
        _, _, noisy, _ = psd.compare_surfaces(sides({"GET /a": surface("1")}, {"GET /a": surface("1")},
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

    def test_a_scrape_failing_on_both_sides_differs_when_it_is_required(self):
        out = psd.compare_surfaces(sides({psd.METRICS: metrics("", 0)}, {psd.METRICS: metrics("", 0)}), "", True)
        self.assertEqual(out[1], [psd.METRICS])

    def test_a_failed_request_on_both_sides_is_a_difference(self):
        failed = ([], "status error: OSError\n", {"status": "error: OSError", "body": b""})
        self.assertEqual(psd.compare_surfaces(sides({"GET /a": failed}, {"GET /a": failed}))[1], ["GET /a"])

    def test_counter_named_count_keeps_its_value_but_histogram_count_does_not(self):
        text = "# TYPE x_count counter\nx_count 3\n# TYPE h histogram\nh_count 3\nh_sum 1\n"
        out = psd.normalize_metrics(text, set()).splitlines()
        self.assertIn("x_count 3", out)
        self.assertIn("h_count <volatile>", out)

    def test_port_boundary_and_content_length(self):
        used = set()
        capture = {"status": 200, "headers": [("content-length", "10")], "body": b'{"a":"h:4512","b":"h:45123"}'}
        headers, body = psd.normalize(capture, [4512], used)
        self.assertIn("h:<port>", body)
        self.assertIn("h:45123", body)
        self.assertEqual(headers, ["content-length: <body-length-dependent>"])

    def test_declared_families_include_helper_declarations(self):
        text = 'CounterFamily::new(\n "a_total"\n) counter("b_total", "h") histogram(\n"c_seconds"'
        self.assertEqual(set(psd.DECLARATION.findall(text)), {"a_total", "b_total", "c_seconds"})

    def test_every_route_of_the_statistics_router_is_driven(self):
        source = (Path(__file__).resolve().parents[2] / "services/catalyst/comms/src/stats/http.rs").read_text(encoding="utf-8")
        driven = {path for _, _, path, _ in psd.HTTP_SURFACES}
        for literal in re.findall(r'\("(/[a-z/-]+)", Route::\w+\)', source):
            self.assertTrue(any(d == literal or d.endswith(literal) for d in driven), literal)
        for suffix in re.findall(r'\("([a-z-]+)", Route::(?:Parcels|Peers|Islands)\)', source):
            self.assertIn("/" + suffix, driven)

    def test_the_gap_stages_name_routes_that_are_driven(self):
        driven = {path for _, _, path, _ in psd.HTTP_SURFACES}
        self.assertTrue(set(psd.STAGE_ROUTES) <= driven)

    def test_the_phases_differ_so_that_changes_are_observable(self):
        first, final, second = (psd.snapshot_state(1, p) for p in ("first", "final", "second"))
        self.assertNotEqual(first["peers"], final["peers"])
        self.assertNotEqual(first["islands"], final["islands"])
        self.assertNotEqual(first["discovery"], final["discovery"])
        self.assertNotEqual(first["members"], final["members"])
        self.assertNotEqual(second["peers"], final["peers"])


if __name__ == "__main__":
    unittest.main()
