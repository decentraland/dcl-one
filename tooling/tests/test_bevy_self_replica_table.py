"""The self-replica table: the same output for a self-replica matrix, live two-client input, event metrics.

The analyzer needs numpy (`uv run` reads it from the script's header); without numpy these tests are skipped,
except in the dev shell (`nix develop`, which the tooling CI job runs them in), whose Python carries numpy: there
a missing numpy fails them, so they never pass by skipping.
"""
import importlib.util
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).parents[2] / 'rendering/bevy-explorer/source/local-harness/replication/self-replica-table.py'
HAVE_NUMPY = importlib.util.find_spec('numpy') is not None
srt = None
if HAVE_NUMPY:
    SPEC = importlib.util.spec_from_file_location('self_replica_table', SCRIPT)
    srt = importlib.util.module_from_spec(SPEC)
    SPEC.loader.exec_module(srt)


def lcg(seed):
    """Deterministic noise in [-1, 1), the same on every platform."""
    state = seed

    def rnd():
        nonlocal state
        state = (state * 6364136223846793005 + 1442695040888963407) % 2 ** 64
        return (state >> 11) / 2 ** 53 * 2 - 1
    return rnd


def source_path(mirror):
    """The player's path, sampled every 1/600 s: stand, jog east, jog north, stop, walk back west, stand."""
    segments = [(0.0, 0.5, 0.0, 0.0), (0.5, 2.5, 4.0, 0.0), (2.5, 3.5, 0.0, -4.0), (3.5, 4.5, 0.0, 0.0),
                (4.5, 5.5, -1.5, 0.0), (5.5, 8.0, 0.0, 0.0)]
    step, x, z, yaw = 1 / 600, 0.0, 0.0, 0.0
    out = []
    for i in range(int(8.0 / step) + 1):
        t = i * step
        vx = vz = 0.0
        for t0, t1, sx, sz in segments:
            if t0 <= t < t1:
                vx, vz = sx * (-1 if mirror else 1), sz
        if vx or vz:
            target = math.degrees(math.atan2(-vx, -vz))
            turn = (target - yaw + 180) % 360 - 180
            yaw += max(-720 * step, min(720 * step, turn))
        out.append((t, x, z, yaw))
        x += vx * step
        z += vz * step
    return out


def write_fixture(path, profile, mirror, seed, teleport_at=None):
    """A self-replica recording whose ghost plays the player `delay` behind, with noise, extrapolation
    episodes and, for the n2-nr profile, no `tSent` (the uplink fit alone places the playhead)."""
    ow, jit, delay = {'clean': (0.0, 0.0, 0.12), 'n2-nr': (80.0, 23.0, 0.3)}[profile]
    rnd = lcg(seed)
    path_ = source_path(mirror)

    def at(t):
        k = max(0, min(len(path_) - 1, round(t * 600)))
        _, x, z, yaw = path_[k]
        if teleport_at is not None and t >= teleport_at:
            x += 10.0
        return [x, 0.0, z], yaw

    fps = 30
    lines = [{'type': 'header', 'format': 'dcl-self-replica/2', 'clock': 'real seconds since the start',
              'tickMs': 50, 'seed': seed, 'offsetEast': 1.0,
              'net': {'profile': profile, 'pulse': {'oneWayMs': ow, 'jitterMs': jit}}}]
    if teleport_at is not None:
        lines.append({'type': 'teleport', 't': teleport_at, 'pos': [10.0, 0.0, 0.0], 'sent': True})
    extrap_left = 0
    for i in range(int(7.5 * fps)):
        t = i / fps + 0.002 * rnd()
        pos, yaw = at(t)
        frame = {'type': 'frame', 'i': i, 't': round(t, 5), 'dt': round(1 / fps, 5),
                 'player': {'pos': [round(v, 4) for v in pos], 'yaw': round(yaw, 2), 'grounded': True},
                 'ghost': None, 'io': {'sent': 1, 'sentAnims': 0, 'movements': 0, 'teleports': 0, 'anims': 0}}
        tau = t - delay - 0.01 * (1 + rnd())
        if tau >= 0:
            gpos, gyaw = at(tau)
            if extrap_left == 0 and rnd() > 0.9:
                extrap_left = 4
            extrapolating = extrap_left > 0
            if extrapolating:
                extrap_left -= 1
                ahead, _ = at(tau + 0.05)
                gpos = [g + (a - g) * 0.8 for g, a in zip(gpos, ahead)]
            gpos = [gpos[0] + 0.02 * rnd(), gpos[1], gpos[2] + 0.02 * rnd()]
            frame['ghost'] = {'pos': [round(v, 4) for v in gpos], 'yaw': round(gyaw, 2), 'grounded': True,
                              'play': {'d': delay, 'tSrc': round(tau + (ow + jit * (0.5 + 0.5 * rnd())) / 1000, 4),
                                       'tSent': round(tau, 4) if profile == 'clean' else None,
                                       'extrapolating': extrapolating, 'hardReset': False}}
            if teleport_at is not None and teleport_at <= tau < teleport_at + 1 / fps:
                frame['io']['teleports'] = 1
        lines.append(frame)
    lines.append({'type': 'footer', 'frames': int(7.5 * fps), 'dropped': 0})
    with open(path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(json.dumps(line) for line in lines) + '\n')


def write_matrix(directory, seed=1):
    for profile in ('clean', 'n2-nr'):
        for scenario, mirror, tp in (('east', False, None), ('west', True, 6.5)):
            write_fixture(os.path.join(directory, f'{profile}__{scenario}.jsonl'), profile, mirror, seed, tp)
            seed += 1


def write_perfect(path, at, until, delay=0.2, ghost=None, fps=60):
    """A recording of `until` s whose ghost plays the player exactly `delay` s behind (a 40 ms uplink).
    `at(t)` gives the player's (x, y, z, yaw, grounded); `ghost(tau, values)`, when given, changes what the
    ghost draws at the playhead `tau`."""
    lines = [{'type': 'header', 'format': 'dcl-self-replica/2',
              'net': {'profile': 'custom', 'pulse': {'oneWayMs': 40.0, 'jitterMs': 0.0}}}]
    for i in range(int(until * fps)):
        t = i / fps
        x, y, z, yaw, grounded = at(t)
        frame = {'type': 'frame', 'i': i, 't': t, 'dt': 1 / fps, 'ghost': None, 'io': {},
                 'player': {'pos': [x, y, z], 'yaw': yaw, 'grounded': grounded}}
        tau = t - delay
        if tau >= 0:
            gx, gy, gz, gyaw, gg = ghost(tau, at(tau)) if ghost else at(tau)
            frame['ghost'] = {'pos': [gx, gy, gz], 'yaw': gyaw, 'grounded': gg,
                              'play': {'d': delay, 'tSrc': tau + 0.04, 'tSent': tau, 'extrapolating': False}}
        lines.append(frame)
    lines.append({'type': 'footer', 'frames': int(until * fps), 'dropped': 0})
    write_jsonl(path, lines)


def run_full(*argv):
    """The analyzer's exit code, stdout and stderr bytes."""
    r = subprocess.run([sys.executable, str(SCRIPT), *map(str, argv)], capture_output=True, timeout=300)
    return r.returncode, r.stdout.replace(b'\r\n', b'\n'), r.stderr.replace(b'\r\n', b'\n')


def run(*argv):
    """The analyzer's exit code and stdout bytes."""
    return run_full(*argv)[:2]


# The output of a matrix of `write_matrix(dir, AFTER)` (`--before`: BEFORE): the other options may add output,
# never change this. The seeds are chosen so that no printed
# number lies within 0.001 of a rounding tie (the median of two L values an odd number of ms apart, x.5, would
# print by the last bit of its float), so the bytes hold on every platform.
AFTER, BEFORE = 3, 13
TABLE = """\
| Network | Scenarios | L, ms | E P95, cm | Extrapolating, % of moving frames | Δv P99, m/s |
|---|---|---|---|---|---|
| clean | 2 | 129 | 15.4 | 20.8 | 5.00 |
| n2-nr | 2 | 309 | 14.8 | 16.3 | 4.66 |
"""
BEFORE_AND_CELLS = """\
| Network | Scenarios | L, ms | E P95, cm | Extrapolating, % of moving frames | Δv P99, m/s |
|---|---|---|---|---|---|
| clean | 2 | 131 → 129 | 9.1 → 15.4 | 16.0 → 20.8 | 4.71 → 5.00 |
| n2-nr | 2 | 310 → 309 | 11.2 → 14.8 | 16.8 → 16.3 | 5.00 → 4.66 |

| Network | Scenario | L, ms | E P95, cm | Extrapolating, % of moving frames | Δv P99, m/s |
|---|---|---|---|---|---|
| clean | east | 132 | 16.0 | 22.0 | 5.39 |
| clean | west | 126 | 14.8 | 19.7 | 4.61 |
| n2-nr | east | 308 | 17.9 | 16.8 | 4.49 |
| n2-nr | west | 310 | 11.6 | 15.7 | 4.82 |
"""
JSON = {
    'rows': {'clean': {'L': 129.0, 'e_p95': 15.411591652639425, 'extrap_pct': 20.841392649903288,
                       'dv_p99': 5.001109615513816, 'n': 2},
             'n2-nr': {'L': 309.0, 'e_p95': 14.765703551195978, 'extrap_pct': 16.268176331973102,
                       'dv_p99': 4.656658947014959, 'n': 2}},
    'cells': {'clean__east': {'extrap_pct': 21.98581560283688, 'L': 132.0, 'e_p95': 16.04916086352844,
                              'dv_p99': 5.389481879066698},
              'clean__west': {'extrap_pct': 19.696969696969695, 'L': 126.0, 'e_p95': 14.774022441750411,
                              'dv_p99': 4.612737351960935},
              'n2-nr__east': {'extrap_pct': 16.78832116788321, 'L': 308.0, 'e_p95': 17.949895025299902,
                              'dv_p99': 4.490170343967882},
              'n2-nr__west': {'extrap_pct': 15.748031496062993, 'L': 310.0, 'e_p95': 11.581512077092054,
                              'dv_p99': 4.823147550062037}},
}
SOURCE, OTHER = '0x000000000000000000000000000000000000000a', '0x00000000000000000000000000000000000000ff'


def read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text(encoding='utf-8').splitlines() if line.strip()]


def write_jsonl(path, lines):
    Path(path).write_text(''.join(json.dumps(line) + '\n' for line in lines), encoding='utf-8')


def assert_close(case, got, want, where='json'):
    if isinstance(want, dict):
        case.assertEqual(list(got), list(want), where)
        for k in want:
            assert_close(case, got[k], want[k], f'{where}.{k}')
    elif isinstance(want, float):
        case.assertTrue(math.isclose(got, want, rel_tol=1e-9, abs_tol=1e-9), f'{where}: {got} != {want}')
    else:
        case.assertEqual(got, want, where)


@unittest.skipUnless(HAVE_NUMPY or os.environ.get('IN_NIX_SHELL'), 'the analyzer needs numpy')
class SelfReplicaTableTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_self_replica_matrix_output_is_unchanged(self):
        after, before = self.dir / 'after', self.dir / 'before'
        after.mkdir()
        before.mkdir()
        write_matrix(after, AFTER)
        write_matrix(before, BEFORE)
        self.assertEqual(run(after), (0, TABLE.encode()))
        out = self.dir / 'out.json'
        self.assertEqual(run(after, '--before', before, '--cells', '--json', out), (0, BEFORE_AND_CELLS.encode()))
        assert_close(self, json.loads(out.read_text(encoding='utf-8')), JSON)
        # the events come after the table and leave it as it was
        code, text = run(after, '--events')
        self.assertEqual(code, 0)
        self.assertTrue(text.startswith(TABLE.encode() + b'\n| Recording | Stops |'), text[:600])

    def test_no_printed_number_of_the_fixture_is_a_rounding_tie(self):
        for seed in (AFTER, BEFORE):
            directory = self.dir / str(seed)
            directory.mkdir()
            write_matrix(directory, seed)
            cells = srt.matrix(str(directory))
            values = [(r[k], dec) for r in srt.rows(cells).values() for k, _, dec in srt.METRICS]
            values += [(m[k], dec) for by in cells.values() for m in by.values() for k, _, dec in srt.METRICS]
            for v, dec in values:
                x = v * 10 ** dec
                self.assertGreater(abs(x - math.floor(x) - 0.5), 1e-3, (seed, v))

    def test_cells_are_for_a_matrix_only(self):
        one, a, b = self.split()
        for argv in ((one, '--cells'), ('--live', a, b, '--cells')):
            with self.subTest(argv=argv):
                code, _, err = run_full(*argv)
                self.assertEqual(code, 2)
                self.assertIn(b'--cells is for a matrix dir', err)

    def test_selftest(self):
        code, text = run('--selftest')
        self.assertEqual(code, 0, text.decode())
        self.assertNotIn(b'FAIL', text)

    def test_events_measure_the_injected_errors(self):
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        _, m, ev = srt.measure(str(path), with_events=True)
        self.assertAlmostEqual(m['d_p50'], 200.0, places=3)
        (stop,), (turn,), (jump,) = ev['stops'], ev['turns'], ev['jumps']
        self.assertAlmostEqual(stop['t'], 2.5, delta=0.02)
        self.assertAlmostEqual(stop['over_cm'], 10.0, delta=0.2)
        self.assertAlmostEqual(stop['return_cm'], 10.0, delta=0.2)
        self.assertAlmostEqual(stop['over_ms'], 267, delta=1000 / 60 + 1)
        self.assertAlmostEqual(stop['settle_ms'], 333, delta=1000 / 60 + 1)
        self.assertFalse(stop['unsettled'])
        self.assertAlmostEqual(turn['angle'], 90.0, delta=0.5)
        self.assertAlmostEqual(turn['yaw_over'], 5.0, delta=0.2)
        self.assertAlmostEqual(turn['lag_ms'], 0.0, delta=2)
        self.assertAlmostEqual(jump['height_m'], 0.625, delta=0.01)
        self.assertAlmostEqual(jump['apex_cm'], -6.25, delta=0.2)
        self.assertAlmostEqual(jump['apex_ms'], 0.0, delta=2)

    def test_yaw_lag_of_a_late_facing(self):
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path, yaw_lag=0.03)
        (turn,) = srt.measure(str(path), with_events=True)[2]['turns']
        self.assertAlmostEqual(turn['lag_ms'], 30.0, delta=2)
        self.assertAlmostEqual(turn['yaw_over'], 5.0, delta=0.2)

    def test_a_turn_the_other_way(self):
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path, turn=-90.0)
        (turn,) = srt.measure(str(path), with_events=True)[2]['turns']
        self.assertAlmostEqual(turn['angle'], -90.0, delta=0.5)
        self.assertAlmostEqual(turn['yaw_over'], 5.0, delta=0.2)
        self.assertAlmostEqual(turn['lag_ms'], 0.0, delta=2)

    def test_stops_along_other_directions(self):
        for run_ in ((-4.0, 0.0), (0.0, 4.0), (0.0, -4.0)):
            with self.subTest(run=run_):
                path = self.dir / 'custom__events.jsonl'
                srt.synthetic_events(path, run=run_)
                (stop,) = srt.measure(str(path), with_events=True)[2]['stops']
                self.assertAlmostEqual(stop['over_cm'], 10.0, delta=0.2)
                self.assertAlmostEqual(stop['return_cm'], 10.0, delta=0.2)
                self.assertAlmostEqual(stop['settle_ms'], 333, delta=1000 / 60 + 1)

    def test_the_summary_apex_time_is_the_largest_apex_errors(self):
        jumps = [{'apex_cm': -3.0, 'apex_ms': 50.0}, {'apex_cm': 2.0, 'apex_ms': -90.0}]
        summary = srt.event_summary({'stops': [], 'turns': [], 'jumps': jumps})
        self.assertEqual((summary['apex_cm'], summary['apex_ms']), (-3.0, 50.0))

    def test_lines_that_are_not_objects_are_skipped(self):
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        _, want, _ = srt.measure(str(path))
        lines = read_jsonl(path)
        junk = [[1, 2], 'frame', 3, None, {'type': 'frame', 't': 9.0, 'player': 5, 'ghost': 'x', 'io': []},
                {'type': 'frame', 't': True, 'player': {'pos': [0, 0, 0]}},
                {'type': 'frame', 't': 9.1, 'ghost': {'pos': [0, 0, 0], 'play': [1]}}]
        write_jsonl(path, [lines[0], *junk, *lines[1:]])
        _, got, _ = srt.measure(str(path))
        assert_close(self, got, want)

    def test_live_pair_reads_as_the_recording_it_was_split_from(self):
        one = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(one)
        a, b, merged, out = (self.dir / n for n in ('a.jsonl', 'b.jsonl', 'merged.jsonl', 'live.json'))
        srt.split_live(str(one), str(a), str(b))
        code, text = run('--live', a, b, '--events', '--merged-out', merged, '--json', out)
        self.assertEqual(code, 0, text.decode())
        self.assertIn('| Network | Recording | L, ms | E P95, cm | Extrapolating, % of moving frames | '
                      'Δv P99, m/s | Receiver delay P50, ms |'.encode(), text)
        self.assertIn(b'| live | a.jsonl+b.jsonl | 200 |', text)
        live = json.loads(out.read_text(encoding='utf-8'))
        _, m, ev = srt.measure(str(one), with_events=True)
        self.assertAlmostEqual(live['numbers']['L'], m['L'], delta=2)
        self.assertAlmostEqual(live['numbers']['e_p95'], m['e_p95'], delta=0.5)
        self.assertEqual(live['numbers']['d_p50'], 200.0)
        for kind in ('stops', 'turns', 'jumps'):
            self.assertEqual(len(live['events'][kind]), len(ev[kind]), kind)
        self.assertAlmostEqual(live['events']['stops'][0]['over_cm'], ev['stops'][0]['over_cm'], delta=0.2)
        self.assertAlmostEqual(live['events']['jumps'][0]['apex_cm'], ev['jumps'][0]['apex_cm'], delta=0.2)
        # the merge, kept, reads as one recording with the same numbers
        code, again = run(merged)
        self.assertEqual(code, 0)
        self.assertEqual(again.splitlines()[2].replace(b'merged.jsonl', b'a.jsonl+b.jsonl'), text.splitlines()[2])

    def test_live_pair_of_another_peer_is_refused(self):
        one = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(one)
        a, b = self.dir / 'a.jsonl', self.dir / 'b.jsonl'
        srt.split_live(str(one), str(a), str(b))
        lines = b.read_text(encoding='utf-8').splitlines()
        head = json.loads(lines[0])
        head['peer'] = '0x00000000000000000000000000000000000000ff'
        b.write_text('\n'.join([json.dumps(head), *lines[1:]]) + '\n', encoding='utf-8')
        code, _, err = run_full('--live', a, b)
        self.assertNotEqual(code, 0)
        self.assertIn(f'records the peer {OTHER}, not the source {SOURCE}'.encode(), err)

    def split(self, **kw):
        one = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(one, **kw)
        a, b = self.dir / 'a.jsonl', self.dir / 'b.jsonl'
        srt.split_live(str(one), str(a), str(b))
        return one, a, b

    def test_live_source_without_a_wallet_is_refused(self):
        _, a, b = self.split()
        lines = read_jsonl(a)
        del lines[0]['wallet']
        write_jsonl(a, lines)
        code, _, err = run_full('--live', a, b)
        self.assertNotEqual(code, 0)
        self.assertIn(b'the header names no `wallet`', err)

    def test_live_ghosts_of_another_wallet_are_dropped(self):
        _, a, b = self.split()
        _, want, _ = srt.measure(live=(str(a), str(b)))
        lines = read_jsonl(b)
        extra = []
        for d in lines:
            if d.get('type') == 'frame' and d.get('ghost'):
                g = d['ghost']
                extra.append(dict(d, ghost=dict(g, wallet=OTHER, pos=[g['pos'][0] + 7.0, 0.0, 3.0])))
                extra.append(dict(d, ghost={k: v for k, v in g.items() if k != 'wallet'}))
        write_jsonl(b, lines[:-1] + extra + lines[-1:])
        rec, got, _ = srt.measure(live=(str(a), str(b)))
        assert_close(self, got, want)
        self.assertEqual(rec.live['otherPeerFrames'], len(extra))

    def test_live_wall_clock_at_zero(self):
        frames = [{'wz': 10.0}, {'wz': 10.2}, {'wz': 10.1}, {'wz': True}, {'wz': 'x'}]
        self.assertEqual(srt.wall_zero({'footer': {'wallAtZero': 5.0}, 'frames': frames}), 5.0)
        self.assertEqual(srt.wall_zero({'footer': {'wallAtZero': True}, 'frames': frames}), 10.1)
        self.assertEqual(srt.wall_zero({'footer': None, 'frames': frames}), 10.1)
        self.assertIsNone(srt.wall_zero({'footer': {}, 'frames': [{'wz': False}]}))

    def test_a_walk_off_a_ledge_is_no_jump(self):
        def at(t):
            fall = min(max(t - 2.0, 0.0), 0.4)
            return 4.0 * min(t, 3.0), -5.0 * fall ** 2, 0.0, -90.0, not 2.0 < t < 2.4
        path = self.dir / 'custom__ledge.jsonl'
        write_perfect(path, at, 4.0)
        self.assertEqual(srt.measure(str(path), with_events=True)[2]['jumps'], [])

    def test_an_air_jumps_first_apex_counts(self):
        def y_of(t):
            s = t - 1.0
            if s <= 0:
                return 0.0
            if s < 0.5:
                return 4 * s - 5 * s * s
            return max(0.0, 0.75 + 4 * (s - 0.5) - 5 * (s - 0.5) ** 2)

        def at(t):
            y = y_of(t)
            return 0.0, y, 0.0, 0.0, y <= 0.0 and not 1.0 < t < 2.0

        def lower_first(tau, v):  # the first rise drawn 10 % lower
            return (v[0], v[1] * (0.9 if 1.0 <= tau < 1.5 else 1.0), *v[2:])
        path = self.dir / 'custom__air.jsonl'
        write_perfect(path, at, 3.0, ghost=lower_first)
        jumps = srt.measure(str(path), with_events=True)[2]['jumps']
        self.assertEqual(len(jumps), 2, jumps)
        self.assertAlmostEqual(jumps[0]['apex_cm'], -8.0, delta=0.3)
        self.assertAlmostEqual(jumps[0]['height_m'], 0.8, delta=0.01)
        self.assertAlmostEqual(jumps[1]['apex_cm'], 0.0, delta=0.3)
        self.assertAlmostEqual(jumps[1]['height_m'], 0.8, delta=0.01)

    def test_a_quick_reversal_of_the_facing_keeps_its_yaw_lag(self):
        def at(t):
            yaw = 90 * min(max((t - 1.0) / 0.25, 0.0), 1.0) - 90 * min(max((t - 1.4) / 0.25, 0.0), 1.0)
            return 0.0, 0.0, 0.0, yaw, True
        path = self.dir / 'custom__reverse.jsonl'
        write_perfect(path, at, 3.0)
        turns = srt.measure(str(path), with_events=True)[2]['turns']
        self.assertEqual([round(t['angle']) for t in turns], [90, -90])
        for turn in turns:
            self.assertAlmostEqual(turn['lag_ms'], 0.0, delta=2)

    def test_the_players_own_ease_out_is_no_yaw_overshoot(self):
        def at(t):
            if t < 1.25:
                yaw = 85 * max(t - 1.0, 0.0) / 0.25
            else:
                yaw = 90 - 5 * math.exp(-(t - 1.25) / 0.1)
            return 0.0, 0.0, 0.0, yaw, True
        path = self.dir / 'custom__ease.jsonl'
        write_perfect(path, at, 3.0)
        (turn,) = srt.measure(str(path), with_events=True)[2]['turns']
        self.assertLess(turn['yaw_over'], 0.05)

    def test_overrun_time_counts_no_frame_left_out(self):
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        rec, ctx = srt.Recording(str(path)), {}
        srt.analyze(rec, ctx)
        ctx['use'] = ctx['use'] & ~((ctx['tau'] >= 2.65) & (ctx['tau'] < 2.75))
        (stop,) = srt.recording_events(rec, ctx)['stops']
        self.assertAlmostEqual(stop['over_ms'], 167, delta=1000 / 60 + 1)

    def test_matrix_events_before_reach_the_json(self):
        after, before = self.dir / 'after', self.dir / 'before'
        after.mkdir()
        before.mkdir()
        write_matrix(after, AFTER)
        write_matrix(before, BEFORE)
        out = self.dir / 'out.json'
        code, _ = run(after, '--before', before, '--events', '--json', out)
        self.assertEqual(code, 0)
        got = json.loads(out.read_text(encoding='utf-8'))
        self.assertEqual(sorted(got['before']['events']), sorted(got['events']))

    def test_live_offset_is_printed(self):
        _, a, b = self.split()
        out = self.dir / 'live.json'
        code, text, err = run_full('--live', a, b, '--json', out)
        self.assertEqual(code, 0, err.decode())
        self.assertEqual(err, b'')
        self.assertIn(b'| Receiver delay P50, ms | Live offset, ms |', text)
        live = json.loads(out.read_text(encoding='utf-8'))['live']
        self.assertAlmostEqual(live['fitMs'], 40.0, delta=1)
        self.assertFalse(live['fitFallback'])
        self.assertFalse(live['fitAtBound'])

    def test_live_offset_at_the_edge_of_its_search_warns(self):
        # the observer's wall clock 0.5 s ahead: the offset needed (540 ms) is past the search; L takes the skew
        one, a, b = self.split()
        write_jsonl(b, [dict(d, wz=d['wz'] + 0.5) if 'wz' in d else d for d in read_jsonl(b)])
        out = self.dir / 'live.json'
        code, _, err = run_full('--live', a, b, '--json', out)
        self.assertEqual(code, 0, err.decode())
        self.assertIn(b'is at the edge of its search, 0..400 ms', err)
        got = json.loads(out.read_text(encoding='utf-8'))
        self.assertAlmostEqual(got['live']['fitMs'], 400.0, delta=1)
        self.assertTrue(got['live']['fitAtBound'])
        self.assertAlmostEqual(got['numbers']['L'], srt.measure(str(one))[1]['L'] + 500, delta=2)

    def test_live_offset_without_moving_frames_warns(self):
        one = self.dir / 'custom__stand.jsonl'
        srt.synthetic(str(one), 0.15)
        lines = read_jsonl(one)
        for d in lines:
            for who in ('player', 'ghost'):
                if d.get(who):
                    d[who]['pos'] = [0.0, 0.0, 0.0]
        write_jsonl(one, lines)
        a, b, out = self.dir / 'a.jsonl', self.dir / 'b.jsonl', self.dir / 'live.json'
        srt.split_live(str(one), str(a), str(b))
        code, _, err = run_full('--live', a, b, '--json', out)
        self.assertEqual(code, 0, err.decode())
        self.assertIn(b'fewer than 10 moving frames to fit the live playhead offset', err)
        live = json.loads(out.read_text(encoding='utf-8'))['live']
        self.assertEqual((live['fitMs'], live['fitFallback']), (200.0, True))


if __name__ == '__main__':
    unittest.main()
