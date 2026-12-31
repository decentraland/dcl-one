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
test replication_sim::cells::glide_n2 ... cell glide_n2 | S12 glide | n2 | level 2 | misses [] | on the bar [] | latency 305 ms (145 ms past the network), pos p50/p95/max 8.1/20.3/55.6 cm, pos p95 at the latency 40.1 cm, peak 7.1 cm, jerks 3
ok
test replication_sim::cells::jog_n4 ... cell jog_n4 | S2/S5 jog | n4 | level 4 | misses [] | on the bar [] | latency 230 ms (150 ms past the network), pos p50/p95/max 4.4/175.0/230.9 cm, pos p95 at the latency 167.6 cm, peak 0.0 cm, jerks 1
ok
test replication_sim::bad_network::jog_n7 ... bad network cell jog_n7 | S2/S5 jog | N7 bufferbloat | frame jump 0.00 m
ok
cell stand_clean | S21 stand 10 s | n0 | level 0 | misses [] | on the bar [] | latency 10 ms (- past the network), pos p50/p95/max 0.0/0.0/0.0 cm, peak 0.0 cm, jerks 0
test result: ok. 3 passed; 0 failed
'''

# Two runs of the same cells, the shipped edges' and one with `RIG_EDGES=shared`, as the rig prints
# them with their edges and perception measures.
SHIPPED_OUTPUT = '''test replication_sim::cells::jog_clean ... cell jog_clean | S2/S5 jog | n0 | level 0 | edges two-piece | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.21 m8_backward=1 m6_over_cm=- m13_h_p95=12.0]
ok
cell jog_n3 | S2/S5 jog | n3 | level 3 | edges two-piece | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.30 m8_backward=2 m13_h_p95=20.0]
cell jog_n4 | S2/S5 jog | n4 | level 4 | edges two-piece | misses [] | | on the bar [] | latency 230 ms (150 ms past the network), pos p50/p95/max 4.4/175.0/230.9 cm, peak 0.0 cm, jerks 1, perception [m1_smooth_p99=2.5]
'''
SHARED_OUTPUT = '''test replication_sim::cells::jog_clean ... cell jog_clean | S2/S5 jog | n0 | level 0 | edges shared | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.52 m8_backward=0 m6_over_cm=3.0 m13_h_p95=4.0]
ok
cell jog_n3 | S2/S5 jog | n3 | level 3 | edges shared | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m1_smooth_p99=0.40 m8_backward=1 m13_h_p95=30.0]
'''

# One cell under jitter in two runs, each classing the pairs as its own edges draw them: the
# two-piece edges step a third of them, the shared edges clamp some and step none.
M5_SHIPPED = '''cell jog_n1 | S2/S5 jog | n1 | level 1 | edges two-piece | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m5_rejected_pct=32.0 m5_step_p95=0.50 m5_clamped_pct=0.0]
'''
M5_SHARED = '''cell jog_n1 | S2/S5 jog | n1 | level 1 | edges shared | misses [] | | on the bar [] | latency 190 ms (180 ms past the network), pos p50/p95/max 1.0/2.0/3.0 cm, peak 0.0 cm, jerks 0, perception [m5_rejected_pct=8.0 m5_step_p95=- m5_clamped_pct=8.0]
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
        cells = self.parse(SHIPPED_OUTPUT)
        self.assertEqual(cells['jog_clean']['edges'], 'two-piece')
        self.assertEqual(self.parse(SHARED_OUTPUT)['jog_clean']['edges'], 'shared')
        self.assertEqual(cells['jog_clean']['level'], 0)
        p = cells['jog_clean']['perception']
        self.assertEqual(p['m1_smooth_p99'], 0.21)
        self.assertEqual(p['m8_backward'], 1.0)
        self.assertNotEqual(p['m6_over_cm'], p['m6_over_cm'])

    def test_takes_a_cells_level_from_its_line_not_from_its_networks_name(self):
        cells = self.parse(SHIPPED_OUTPUT.replace('| n3 | level 3 |', '| u150-up | level 0 |'))
        self.assertEqual(cells['jog_n3']['level'], 0)

    def test_sets_each_cell_beside_the_same_cell_of_the_other_run_and_marks_values_past_their_bars(self):
        report = rig_table.edges_report(self.parse(SHIPPED_OUTPUT), self.parse(SHARED_OUTPUT))
        lines = report.splitlines()
        # the cells both runs have
        self.assertIn('2 cells (jog_clean, jog_n3)', lines[0])
        self.assertEqual(lines[2], '| Metric | Bar | two-piece | shared |')
        # over the cells: the median of the P99s; the backward steps summed over the cells up to N2,
        # where their bar holds
        self.assertIn('| M1 Δv smooth P99, m/s | ≤ 0.4 | 0.26 | 0.46 ✗ |', lines)
        self.assertIn('| M8 backward | 0 (N0–N2) | 1 ✗ | 0 |', lines[:lines.index('jog_clean')])
        # per cell: N0 holds the backward step's bar, N3 does not
        clean, n3 = lines.index('jog_clean'), lines.index('jog_n3')
        self.assertIn('| M8 backward | 0 (N0–N2) | 1 ✗ | 0 |', lines[clean:n3])
        self.assertIn('| M8 backward | 0 (N0–N2) | 2 | 1 |', lines[n3:])
        self.assertIn('| M13 E_play horizontal P95, cm | ≤ 10 (N0–N1) | 12.0 ✗ | 4.0 |', lines[clean:n3])
        self.assertNotIn('jog_n4', report)

    def test_holds_every_column_to_the_same_bars_on_the_pairs_its_edges_drew(self):
        lines = rig_table.edges_report(self.parse(M5_SHIPPED), self.parse(M5_SHARED)).splitlines()
        cell = lines[lines.index('jog_n1'):]
        self.assertIn('| M5 pairs on smooth motion not one cubic, % | < 5 | 32.0 ✗ | 8.0 ✗ |', cell)
        self.assertIn('| M5 step of stepped pairs on smooth motion P95, m/s | ≤ 0.13 | 0.50 ✗ | - |', cell)
        self.assertIn('| M5 pairs on smooth motion drawn as one cubic with a slope clamped, % |  | 0.0 | 8.0 |', cell)
        # a label's own bars are escaped, so each row keeps its columns
        self.assertTrue(all(line.replace('\\|', '').count('|') == 5 for line in cell if line.startswith('| M5')),
                        cell)

    def test_shows_how_many_events_a_measure_rests_on(self):
        counts = 'perception [m5_pairs=40 m6_stops=1 m6_unsettled=1 m7_jumps=2 m9_turns=3]'
        run = self.parse(SHIPPED_OUTPUT.replace('perception [m1_smooth_p99=0.21', counts[:-1] + ' m1_smooth_p99=0.21')
                         .replace('perception [m1_smooth_p99=0.30', counts[:-1] + ' m1_smooth_p99=0.30'))
        lines = rig_table.edges_report(run, run).splitlines()
        over = lines[:lines.index('jog_clean')]
        for row in ('| M5 pairs drawn |  | 80 | 80 |', '| M6 stops |  | 2 | 2 |', '| M7 jumps |  | 4 | 4 |',
                    '| M9 facing turns |  | 6 | 6 |',
                    # held up to N2, as the cells hold it: the N3 cell's is not in the sum
                    '| M6 stops never settled within a second | 0 (N0–N2) | 1 ✗ | 1 ✗ |',
                    ):
            self.assertIn(row, over)

    def test_takes_a_level_one_run_lacks_from_the_other(self):
        old = self.parse(SHIPPED_OUTPUT.replace(' | level 0 |', ' |').replace(' | level 3 |', ' |'))
        self.assertIsNone(old['jog_n3']['level'])
        for runs in ((old, self.parse(SHARED_OUTPUT)), (self.parse(SHARED_OUTPUT), old)):
            lines = rig_table.edges_report(*runs).splitlines()
            backward = {'| M8 backward | 0 (N0–N2) | 1 ✗ | 0 |', '| M8 backward | 0 (N0–N2) | 0 | 1 ✗ |'}
            self.assertTrue(backward & set(lines[:lines.index('jog_clean')]), lines)
            self.assertFalse(any('✗' in line for line in lines[lines.index('jog_n3'):] if 'M8' in line), lines)

    def test_labels_two_runs_of_the_same_edges_by_their_files(self):
        shipped = self.parse(SHIPPED_OUTPUT)
        lines = rig_table.edges_report(shipped, shipped, ('main', 'head')).splitlines()
        self.assertEqual(lines[2], '| Metric | Bar | main | head |')
        self.assertEqual(rig_table.column_names('main/rig.txt', 'head/rig.txt'), ('main/rig.txt', 'head/rig.txt'))
        self.assertEqual(rig_table.column_names('main.txt', 'head.txt'), ('main', 'head'))

    def run_script(self, text, *options, other=None):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'rig-after.txt'
            path.write_text(text, encoding='utf-8')
            if other is not None:
                other_path = Path(tmp) / 'rig-shared.txt'
                other_path.write_text(other, encoding='utf-8')
                options = ('--edges', str(other_path), *options)
            return subprocess.run([sys.executable, '-I', str(SCRIPT), str(path), *options],
                                  capture_output=True, encoding='utf-8')

    def test_summarises_every_cell_of_a_run(self):
        done = self.run_script(SHIPPED_OUTPUT)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertTrue(done.stdout.startswith('| 3 cells (3 with movement), worst of 3 runs |'), done.stdout)

    def test_refuses_options_that_would_go_unread(self):
        for options, word in ((('--edges', 'shared.txt', '--before', 'before.txt'), '--before'),
                              (('--cells', 'jog_n1'), '--cells')):
            done = self.run_script(SHIPPED_OUTPUT, *options)
            self.assertEqual(done.returncode, 2, options)
            self.assertIn(word, done.stderr)

    def test_edges_takes_only_the_cells_asked_for(self):
        done = self.run_script(SHIPPED_OUTPUT, '--cells', 'jog_n3', other=SHARED_OUTPUT)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn('1 cells (jog_n3)', done.stdout)
        self.assertIn('| Metric | Bar | two-piece | shared |', done.stdout)
        self.assertNotIn('jog_clean', done.stdout)

    def test_takes_a_list_of_cells_with_spaces_and_a_trailing_comma(self):
        for named, count in (('jog_n3, jog_clean', 2), ('jog_n3,', 1), (' jog_n3 ', 1)):
            done = self.run_script(SHIPPED_OUTPUT, '--cells', named, other=SHARED_OUTPUT)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn(f'{count} cells (', done.stdout)
        done = self.run_script(SHIPPED_OUTPUT, '--cells', ' ,', other=SHARED_OUTPUT)
        self.assertEqual(done.returncode, 2)
        self.assertIn('name a cell', done.stderr)

    def test_refuses_cells_the_two_runs_do_not_share(self):
        done = self.run_script(SHIPPED_OUTPUT, '--cells', 'jog_clean,jog_n4', other=SHARED_OUTPUT)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn('not a cell of both runs: jog_n4', done.stderr)
        done = self.run_script(OUTPUT, other=SHARED_OUTPUT)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn('no cell in common', done.stderr)


if __name__ == '__main__':
    unittest.main()
