"""The replication rig's table reads the `cell` lines of the cargo test output it documents."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).parents[2] / 'rendering/bevy-explorer/source/local-harness/replication/rig-table.py'
SPEC = importlib.util.spec_from_file_location('rig_table', SCRIPT)
rig_table = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rig_table)

# With --test-threads=1, libtest prints `test <name> ... ` and the test's first output on one line.
OUTPUT = '''running 3 tests
test replication_sim::cells::glide_n2 ... cell glide_n2 | S12 glide | N2 80±40 ms | misses [] | on the bar [] | latency 305 ms (145 ms past the network), pos p50/p95/max 8.1/20.3/55.6 cm, pos p95 at the latency 40.1 cm, peak 7.1 cm, jerks 3
ok
test replication_sim::cells::jog_n4 ... cell jog_n4 | S2/S5 jog | N4 500 ms stall | misses [] | on the bar [] | latency 230 ms (150 ms past the network), pos p50/p95/max 4.4/175.0/230.9 cm, pos p95 at the latency 167.6 cm, peak 0.0 cm, jerks 1
ok
test replication_sim::bad_network::jog_n7 ... bad network cell jog_n7 | S2/S5 jog | N7 bufferbloat | frame jump 0.00 m
ok
cell stand_clean | S21 stand 10 s | N0 clean | misses [] | on the bar [] | latency 10 ms (- past the network), pos p50/p95/max 0.0/0.0/0.0 cm, peak 0.0 cm, jerks 0
test result: ok. 3 passed; 0 failed
'''

# A cell and its `_shared` twin, as the rig prints them with their edges and perception measures.
EDGES_OUTPUT = '''test replication_sim::cells::jog_clean ... cell jog_clean | S2/S5 jog | N0 clean | edges two-piece | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.21 m8_backward=1 m6_over_cm=- m13_h_p95=12.0]
ok
test replication_sim::cells::jog_clean_shared ... cell jog_clean_shared | S2/S5 jog | N0 clean | edges shared | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.52 m8_backward=0 m6_over_cm=3.0 m13_h_p95=4.0]
ok
cell jog_n3 | S2/S5 jog | N3 30 ms, 10% loss | edges two-piece | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.30 m8_backward=2 m13_h_p95=20.0]
cell jog_n3_shared | S2/S5 jog | N3 30 ms, 10% loss | edges shared | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.40 m8_backward=1 m13_h_p95=30.0]
'''

# A cell whose shipped edges reject a third of the pairs and its shared twin, which draws them all
# as cubics but clamps some.
M5_OUTPUT = '''cell jog_n1 | S2/S5 jog | N1 40±10 ms | edges two-piece | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m5_rejected_pct=32.0 m5_step_p95=0.50 m5_shared_break_pct=0.0]
cell jog_n1_shared | S2/S5 jog | N1 40±10 ms | edges shared | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m5_rejected_pct=32.0 m5_step_p95=0.50 m5_shared_break_pct=8.0]
'''

FIELDS = ('past', 'pos', 'peak', 'jerks')


class RigTableTest(unittest.TestCase):
    def parse(self, text):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'rig-after.txt'
            path.write_text(text, encoding='utf-8')
            return rig_table.parse(path)

    def test_reads_cell_lines_after_the_libtest_prefix(self):
        cells = self.parse(OUTPUT)
        self.assertEqual(sorted(cells), ['glide_n2', 'jog_n4', 'stand_clean'])
        self.assertEqual({k: cells['glide_n2'][k] for k in FIELDS},
                         {'past': 145.0, 'pos': 40.1, 'peak': 7.1, 'jerks': 3.0})
        self.assertEqual({k: cells['jog_n4'][k] for k in FIELDS},
                         {'past': 150.0, 'pos': 167.6, 'peak': 0.0, 'jerks': 1.0})
        self.assertEqual(cells['stand_clean']['pos'], 0.0)
        self.assertEqual(cells['jog_n4']['level'], 4)
        self.assertEqual(cells['jog_n4']['perception'], {})

    def test_reads_the_edges_and_the_perception_measures(self):
        cells = self.parse(EDGES_OUTPUT)
        self.assertEqual(cells['jog_clean']['edges'], 'two-piece')
        self.assertEqual(cells['jog_clean_shared']['edges'], 'shared')
        self.assertEqual(cells['jog_clean']['level'], 0)
        p = cells['jog_clean']['perception']
        self.assertEqual(p['m1_smooth_p99'], 0.21)
        self.assertEqual(p['m8_backward'], 1.0)
        self.assertNotEqual(p['m6_over_cm'], p['m6_over_cm'])

    def test_sets_each_cell_beside_its_shared_twin_and_marks_values_past_their_bars(self):
        lines = rig_table.edges_report(self.parse(EDGES_OUTPUT)).splitlines()
        self.assertIn('2 cells (jog_clean, jog_n3)', lines[0])
        self.assertEqual(lines[2], '| Metric | Bar | shared | two-piece |')
        # over the cells: the median of the P99s; the backward steps summed over the cells up to N2,
        # where their bar holds
        self.assertIn('| M1 Δv smooth P99, m/s | ≤ 0.4 | 0.46 ✗ | 0.26 |', lines)
        self.assertIn('| M8 backward | 0 (N0–N2) | 0 | 1 ✗ |', lines[:lines.index('jog_clean')])
        # per cell: N0 holds the backward step's bar, N3 does not
        clean, n3 = lines.index('jog_clean'), lines.index('jog_n3')
        self.assertIn('| M8 backward | 0 (N0–N2) | 0 | 1 ✗ |', lines[clean:n3])
        self.assertIn('| M8 backward | 0 (N0–N2) | 1 | 2 |', lines[n3:])
        self.assertIn('| M13 E_play horizontal P95, cm | ≤ 10 (N0–N1) | 4.0 | 12.0 ✗ |', lines[clean:n3])

    def test_holds_each_column_to_its_own_edges_m5_bars(self):
        lines = rig_table.edges_report(self.parse(M5_OUTPUT)).splitlines()
        cell = lines[lines.index('jog_n1'):]
        # the shared edges draw no step: the two-piece test's rejections and steps hold only the
        # shipped column, the pairs the shared edges clamp only theirs
        self.assertIn('| M5 pairs on smooth motion not one cubic, % | < 5 (two-piece) | 32.0 | 32.0 ✗ |', cell)
        self.assertIn('| M5 step of stepped pairs on smooth motion P95, m/s | ≤ 0.13 (two-piece) | 0.50 | 0.50 ✗ |',
                      cell)
        self.assertIn('| M5 pairs on smooth motion the shared edges clamp, % | < 5 (shared) | 8.0 ✗ | 0.0 |', cell)

    def run_script(self, text, *options):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'rig-after.txt'
            path.write_text(text, encoding='utf-8')
            return subprocess.run([sys.executable, '-I', str(SCRIPT), str(path), *options],
                                  capture_output=True, encoding='utf-8')

    def test_leaves_the_shared_twins_out_of_the_summary(self):
        done = self.run_script(EDGES_OUTPUT)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(done.stdout.startswith('| 2 cells (2 with movement), worst of 3 runs |'), done.stdout)

    def test_refuses_options_that_would_go_unread(self):
        for options, word in ((('--edges', '--before', 'before.txt'), '--before'), (('--cells', 'jog_n1'), '--cells')):
            done = self.run_script(EDGES_OUTPUT, *options)
            self.assertEqual(done.returncode, 2, options)
            self.assertIn(word, done.stderr)

    def test_edges_takes_only_the_cells_asked_for_and_stops_without_twins(self):
        done = self.run_script(EDGES_OUTPUT, '--edges', '--cells', 'jog_n3')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn('1 cells (jog_n3)', done.stdout)
        self.assertNotIn('jog_clean', done.stdout)
        done = self.run_script(OUTPUT, '--edges')
        self.assertNotEqual(done.returncode, 0)
        self.assertIn('no cell has a `<name>_shared` twin', done.stderr)

    def test_refuses_cells_it_cannot_set_beside_a_twin(self):
        done = self.run_script(EDGES_OUTPUT, '--edges', '--cells', 'jog_clean,jog_typo')
        self.assertNotEqual(done.returncode, 0)
        self.assertIn('named jog_typo', done.stderr)
        self.assertNotIn('jog_clean', done.stderr)
        only_twins = ''.join(line + '\n' for line in EDGES_OUTPUT.splitlines() if '_shared |' in line)
        done = self.run_script(only_twins)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn('no cell to summarise', done.stderr)


if __name__ == '__main__':
    unittest.main()
