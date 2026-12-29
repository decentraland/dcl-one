"""The self-replica table: the same output for a self-replica matrix, live two-client input, event metrics.

The analyzer needs numpy (`uv run` reads it from the script's header); without numpy these tests are skipped,
except where SELF_REPLICA_REQUIRE_NUMPY is set (the tooling CI job, whose dev shell's Python carries numpy): there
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


def write_perfect(path, at, until, delay=0.2, ghost=None, fps=60, tau_of=None, play=None, playback=None,
                  marks=(), profile='custom'):
    """A recording of `until` s whose ghost plays the player exactly `delay` s behind (a 40 ms uplink).
    `at(t)` gives the player's (x, y, z, yaw, grounded); `ghost(tau, values)`, when given, changes what the
    ghost draws at the playhead `tau`; `tau_of(t)` gives the playhead instead of `t - delay`; `play(tau)` adds
    to the ghost's `play`; `playback` is the header's edges mode and `marks` more lines (`playback` ones)."""
    lines = [{'type': 'header', 'format': 'dcl-self-replica/2',
              'net': {'profile': profile, 'pulse': {'oneWayMs': 40.0, 'jitterMs': 0.0}}}]
    if playback:
        lines[0]['playback'] = {'edges': playback}
    lines += list(marks)
    for i in range(int(until * fps)):
        t = i / fps
        x, y, z, yaw, grounded = at(t)
        frame = {'type': 'frame', 'i': i, 't': t, 'dt': 1 / fps, 'ghost': None, 'io': {},
                 'player': {'pos': [x, y, z], 'yaw': yaw, 'grounded': grounded}}
        tau = tau_of(t) if tau_of else t - delay
        if tau >= 0:
            gx, gy, gz, gyaw, gg = ghost(tau, at(tau)) if ghost else at(tau)
            frame['ghost'] = {'pos': [gx, gy, gz], 'yaw': gyaw, 'grounded': gg,
                              'play': {'d': delay, 'tSrc': tau + 0.04, 'tSent': tau, 'extrapolating': False,
                                       **(play(tau) if play else {})}}
        lines.append(frame)
    lines.append({'type': 'footer', 'frames': int(until * fps), 'dropped': 0})
    write_jsonl(path, lines)


def run_along_x(t, start=0.5, end=7.5, speed=4.0):
    """A player running east at `speed` from `start` to `end`, facing where it runs; standing before and after."""
    return speed * min(max(t - start, 0.0), end - start), 0.0, 0.0, -90.0, True


def wobble(hz, amp, lo, hi):
    """A ghost drawn up to 2 `amp` m ahead along x, `amp` (1 - cos) at `hz` over the playheads lo..hi: its speed
    swings by `amp` 2π `hz` either way, starting and (over whole periods) ending without a step."""
    def ghost(tau, v):
        off = amp * (1 - math.cos(2 * math.pi * hz * (tau - lo))) if lo <= tau < hi else 0.0
        return (v[0] + off, *v[1:])
    return ghost


def run_full(*argv):
    """The analyzer's exit code, stdout and stderr bytes."""
    r = subprocess.run([sys.executable, str(SCRIPT), *map(str, argv)], capture_output=True, timeout=300)
    return r.returncode, r.stdout.replace(b'\r\n', b'\n'), r.stderr.replace(b'\r\n', b'\n')


def run(*argv):
    """The analyzer's exit code and stdout bytes."""
    return run_full(*argv)[:2]


# The output of a matrix of `write_matrix(dir, AFTER)` (`--before`: BEFORE): the other options may add output,
# never change this. The seeds are chosen so that no printed
# number lies within 0.001 of a rounding tie (a median x.5 would print by the last bit of its float), so the
# bytes hold on every platform.
AFTER, BEFORE = 3, 13
TABLE = """\
| Network | Scenarios | E P95, cm | Extrapolating, % of moving frames |
|---|---|---|---|
| clean | 2 | 15.4 | 20.8 |
| n2-nr | 2 | 14.8 | 16.3 |
"""
BEFORE_AND_CELLS = """\
| Network | Scenarios | E P95, cm | Extrapolating, % of moving frames |
|---|---|---|---|
| clean | 2 | 9.1 → 15.4 | 16.0 → 20.8 |
| n2-nr | 2 | 11.2 → 14.8 | 16.8 → 16.3 |

| Network | Scenario | E P95, cm | Extrapolating, % of moving frames |
|---|---|---|---|
| clean | east | 16.0 | 22.0 |
| clean | west | 14.8 | 19.7 |
| n2-nr | east | 17.9 | 16.8 |
| n2-nr | west | 11.6 | 15.7 |
"""
JSON = {
    'rows': {'clean': {'e_p95': 15.411591652639425, 'extrap_pct': 20.841392649903288, 'n': 2},
             'n2-nr': {'e_p95': 14.765703551195978, 'extrap_pct': 16.268176331973102, 'n': 2}},
    'cells': {'clean__east': {'extrap_pct': 21.98581560283688, 'e_p95': 16.04916086352844},
              'clean__west': {'extrap_pct': 19.696969696969695, 'e_p95': 14.774022441750411},
              'n2-nr__east': {'extrap_pct': 16.78832116788321, 'e_p95': 17.949895025299902},
              'n2-nr__west': {'extrap_pct': 15.748031496062993, 'e_p95': 11.581512077092054}},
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
        case.assertTrue(math.isclose(got, want, rel_tol=1e-9, abs_tol=1e-9) or math.isnan(got) and math.isnan(want),
                        f'{where}: {got} != {want}')
    else:
        case.assertEqual(got, want, where)


@unittest.skipUnless(HAVE_NUMPY or os.environ.get('SELF_REPLICA_REQUIRE_NUMPY'), 'the analyzer needs numpy')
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
        self.assertEqual(run(after, '--playhead'), (0, TABLE.encode()))
        out = self.dir / 'out.json'
        self.assertEqual(run(after, '--playhead', '--before', before, '--cells', '--json', out),
                         (0, BEFORE_AND_CELLS.encode()))
        assert_close(self, json.loads(out.read_text(encoding='utf-8')), JSON)
        # the events come after the table and leave it as it was
        code, text = run(after, '--playhead', '--events')
        self.assertEqual(code, 0)
        self.assertTrue(text.startswith(TABLE.encode() + b'\n| Recording | Stops |'), text[:600])

    def test_no_printed_number_of_the_fixture_is_a_rounding_tie(self):
        self.addCleanup(setattr, srt, 'METRICS', srt.METRICS)
        srt.METRICS = srt.PLAYHEAD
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

    def test_the_table_prints_the_reference_metrics_by_default(self):
        write_matrix(self.dir, AFTER)
        code, text = run(self.dir)
        self.assertEqual(code, 0)
        head = '| Network | Scenarios | ' + ' | '.join(label for _, label, _ in srt.REFERENCE) + ' |'
        self.assertEqual(text.decode('utf-8').splitlines()[0], head)
        cells = srt.matrix(str(self.dir))
        for name in ('clean__east', 'n2-nr__west'):
            profile, scenario = name.split('__')
            (_, want), = srt.replication_metrics.measure(
                srt.replication_metrics.from_recording(self.dir / f'{name}.jsonl'))
            for k, _, _ in srt.REFERENCE:
                self.assertTrue(math.isfinite(want[k]), (name, k))
                self.assertEqual(cells[profile][scenario][k], want[k], (name, k))

    def test_a_median_says_when_scenarios_have_no_value(self):
        # two of three scenarios fall 1.2 s behind, past the lag search: their missing lag must not read as no change
        before, after = self.dir / 'before', self.dir / 'after'
        for directory, delays in ((before, (0.3, 0.3, 0.3)), (after, (0.3, 1.2, 1.2))):
            directory.mkdir()
            for i, delay in enumerate(delays):
                write_perfect(directory / f'clean__s{i}.jsonl', run_along_x, 12, delay=delay)
        out = self.dir / 'out.json'
        code, text = run(after, '--before', before, '--json', out)
        self.assertEqual(code, 0)
        # these ghosts play the player exactly, so the whole default row is known
        self.assertEqual(text.decode('utf-8').splitlines()[2],
                         '| clean | 3 | 300 → 300 (1/3) | 0.0 → 0.0 (1/3) | 0.000 → 0.000 (1/3) | 0.00 → 0.00 (1/3) | '
                         '0.00 → 0.00 (1/3) | 0.0 → 0.0 (1/3) | 0.00 → 0.00 |')
        row = json.loads(out.read_text(encoding='utf-8'))['rows']['clean']
        self.assertEqual((row['n'], row['with']['lag_ms']), (3, 1))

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
        code, text = run('--live', a, b, '--playhead', '--events', '--merged-out', merged, '--json', out)
        self.assertEqual(code, 0, text.decode())
        self.assertIn(b'| Network | Recording | E P95, cm | Extrapolating, % of moving frames | '
                      b'Receiver delay P50, ms | Live offset, ms |', text)
        self.assertIn(b'| live | a.jsonl+b.jsonl | ', text)
        live = json.loads(out.read_text(encoding='utf-8'))
        _, m, ev = srt.measure(str(one), with_events=True)
        for k, _, _ in srt.REFERENCE:
            self.assertEqual(live['numbers'][k], m[k], k)
        self.assertEqual(live['numbers']['lag_ms'], 200)
        self.assertAlmostEqual(live['numbers']['e_p95'], m['e_p95'], delta=0.5)
        self.assertEqual(live['numbers']['d_p50'], 200.0)
        for kind in ('stops', 'turns', 'jumps'):
            self.assertEqual(len(live['events'][kind]), len(ev[kind]), kind)
        self.assertAlmostEqual(live['events']['stops'][0]['over_cm'], ev['stops'][0]['over_cm'], delta=0.2)
        self.assertAlmostEqual(live['events']['jumps'][0]['apex_cm'], ev['jumps'][0]['apex_cm'], delta=0.2)
        # the merge, kept, reads as one recording with the same numbers
        code, again = run(merged, '--playhead')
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

    def test_live_observer_without_the_sources_ghost_says_why(self):
        _, a, b = self.split()
        lines = read_jsonl(b)
        drawn = 0
        for d in lines:
            if d.get('type') == 'frame' and d.get('ghost'):
                d['ghost']['wallet'] = OTHER
                drawn += 1
        write_jsonl(b, lines)
        code, _, err = run_full('--live', a, b)
        self.assertNotEqual(code, 0)
        self.assertIn(f'{drawn} ghost frames name another `ghost.wallet` or none, 0 play outside'.encode(), err)

    def test_live_wall_clock_at_zero(self):
        frames = [{'wz': 10.0}, {'wz': 10.2}, {'wz': 10.1}, {'wz': True}, {'wz': 'x'}]
        self.assertEqual(srt.replication_metrics.wall_zero({'footer': {'wallAtZero': 5.0}, 'frames': frames}), 5.0)
        self.assertEqual(srt.replication_metrics.wall_zero({'footer': {'wallAtZero': True}, 'frames': frames}), 10.1)
        self.assertEqual(srt.replication_metrics.wall_zero({'footer': None, 'frames': frames}), 10.1)
        self.assertIsNone(srt.replication_metrics.wall_zero({'footer': {}, 'frames': [{'wz': False}]}))

    def test_a_walk_off_a_ledge_is_no_jump(self):
        def at(t):
            fall = min(max(t - 2.0, 0.0), 0.4)
            return 4.0 * min(t, 3.0), -5.0 * fall ** 2, 0.0, -90.0, not 2.0 < t < 2.4
        path = self.dir / 'custom__ledge.jsonl'
        write_perfect(path, at, 4.0)
        self.assertEqual(srt.measure(str(path), with_events=True)[2]['jumps'], [])

    def test_a_jump_whose_first_frames_are_still_grounded(self):
        # the recorder's `grounded` holds while the feet are within 0.2 m of the ground: one frame into a 1 m jump
        # (g 10 m/s²) the feet are 7 cm up at 60 fps and 3 cm at 144 fps. A stair step of 15 cm at 3 s never
        # leaves the ground
        v0 = math.sqrt(20.0)

        def at(t):
            s = t - 1.0
            y = v0 * s - 5 * s * s if 0 < s < 2 * v0 / 10 else 0.0
            floor = 0.15 if t >= 3.0 else 0.0
            return 0.0, max(y, floor), 0.0, 0.0, max(y, floor) - floor < srt.LANDED
        for fps in (60, 144):
            with self.subTest(fps=fps):
                path = self.dir / f'custom__jump{fps}.jsonl'
                write_perfect(path, at, 5.0, fps=fps)
                (jump,) = srt.measure(str(path), with_events=True)[2]['jumps']
                self.assertAlmostEqual(jump['t'], 1.0, delta=1 / fps)
                self.assertAlmostEqual(jump['height_m'], 1.0, delta=0.01)
                # back within 0.2 m on the way down: (v0 + sqrt(v0² - 4)) / 10 s after the take-off
                self.assertAlmostEqual(jump['air_s'], (v0 + 4.0) / 10, delta=1 / fps + 1e-6)
                self.assertAlmostEqual(jump['apex_cm'], 0.0, delta=0.3)
                self.assertAlmostEqual(jump['g_ratio'], 1.0, delta=0.01)

    def test_g_ratio_of_a_jump_played_slower_is_on_the_observers_clock(self):
        # the ghost plays the arc at rate 0.85: it draws the player's parabola over its playhead, and 0.85² of its
        # gravity over the observer's clock
        def at(t):
            s = t - 1.0
            y = 5 * s - 10 * s * s if 0 < s < 0.5 else 0.0
            return 0.0, y, 0.0, 0.0, y < srt.LANDED

        def tau_of(t):
            base = t - 0.2
            if base < 1.0:
                return base
            slow = 1.0 + 0.85 * (base - 1.0)
            return slow if slow < 1.5 else base - (0.5 / 0.85 - 0.5)
        path = self.dir / 'custom__slow.jsonl'
        write_perfect(path, at, 3.0, tau_of=tau_of)
        (jump,) = srt.measure(str(path), with_events=True)[2]['jumps']
        self.assertAlmostEqual(jump['g_ratio'], 0.85 ** 2, delta=0.01)

    def test_g_ratio_of_an_exact_double_jump_at_any_frame_phase(self):
        # the movement's jump is no parabola: it rises against 40 m/s², falls under 10 m/s² and holds its height for
        # 0.2 s before an air jump. Fitted on the player's own frames and on the ghost's playheads, a part of a frame
        # between the two sets of samples moved the ratio; both sides are now read at the ghost's playheads
        def y_of(t):
            s = t - 1.0
            if s <= 0:
                return 0.0
            if s < 0.2:
                return 8 * s - 20 * s * s
            if s < 0.35:
                return 0.8 - 5 * (s - 0.2) ** 2
            if s < 0.55:
                return 0.6875
            if s < 0.75:
                return 0.6875 + 8 * (s - 0.55) - 20 * (s - 0.55) ** 2
            return max(0.0, 1.4875 - 5 * (s - 0.75) ** 2)

        def at(t):
            y = y_of(t)
            return 0.0, y, 0.0, 0.0, y < srt.LANDED

        def recorded(fps):  # the player's frames, drawn straight between them at the playhead
            def ghost(tau, v):
                k = math.floor(tau * fps + 1e-9)
                a, b = at(k / fps), at((k + 1) / fps)
                return (*v[:1], a[1] + (b[1] - a[1]) * (tau * fps - k), *v[2:])
            return ghost
        for fps in (30, 60, 144):
            for part in (0.1, 0.3, 0.5, 0.7, 0.9):
                with self.subTest(fps=fps, part=part):
                    path = self.dir / 'custom__double.jsonl'
                    write_perfect(path, at, 3.0, fps=fps, delay=0.2 + part / fps, ghost=recorded(fps))
                    jumps = srt.measure(str(path), with_events=True)[2]['jumps']
                    self.assertEqual(len(jumps), 2, jumps)
                    for jump in jumps:
                        self.assertAlmostEqual(jump['g_ratio'], 1.0, delta=0.03)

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

    def test_rest_drift_counts_no_step_across_frames_left_out(self):
        # the standing ghost moves 5 cm more at the playhead 4 s; with the frames around it left out, the step
        # spans the gap and is neither a move nor drift
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        (calm,) = srt.measure(str(path), with_events=True)[2]['stops']
        for gap, more in ((False, (1, 5.0)), (True, (0, 0.0))):
            with self.subTest(gap=gap):
                rec, ctx = srt.Recording(str(path)), {}
                srt.analyze(rec, ctx)
                rec.g_pos[ctx['tau'] >= 4.0, 0] += 0.05
                if gap:
                    ctx['use'] = ctx['use'] & ~((ctx['tau'] >= 3.95) & (ctx['tau'] < 4.05))
                (stop,) = srt.recording_events(rec, ctx)['stops']
                self.assertEqual(stop['ghost_move'], calm['ghost_move'] + more[0])
                self.assertAlmostEqual(stop['rest_drift_cm'], calm['rest_drift_cm'] + more[1], delta=1e-6)

    def test_an_event_is_played_where_the_playhead_first_reaches_it(self):
        # a playhead out of order: bisection would land on the frame of 3.0, after the first to reach 3 s
        tau = [0.0, 1.0, 5.0, 2.0, 3.0, 4.0, 6.0]
        self.assertEqual(srt.first_at(srt.np.array(tau), 3.0), 2)
        self.assertEqual(srt.first_at(srt.np.array(tau), 7.0), 6)

    def test_perception_rows_join_the_g_ratio_by_its_extremes(self):
        cells = [{'-': {'m7_g_min': g_min, 'm7_g_max': g_max, 'm7_frame_ms': 1000 / 60}}
                 for g_min, g_max in ((0.5, 1.0), (1.0, 1.4), (1.0, 1.0))]
        row = srt.perception_rows(cells)['-']
        self.assertEqual((row['m7_g_min'], row['m7_g_max']), (0.5, 1.4))

    def test_a_missing_recording_is_a_usage_error(self):
        code, _, err = run_full(self.dir / 'missing.jsonl')
        self.assertEqual(code, 2)
        self.assertIn(b'missing.jsonl: no such file or dir', err)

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

    def test_event_rows_print_every_number_of_the_event(self):
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        text = srt.event_lists({'one': srt.measure(str(path), with_events=True)[2]})
        for title in ('v_back, m/s | Ghost moves | Rest drift, cm', 'Take-off lag, ms | Dip, cm | g ratio'):
            self.assertIn(f'| {title} |', text)
        self.assertIn('| 0.90 |', text)  # the jump's g ratio, drawn 10 % lower

    def perceive(self, name='custom__p.jsonl', **kw):
        """The perception metrics of a write_perfect recording, by edges mode."""
        path = self.dir / name
        write_perfect(path, **kw)
        return srt.measure(str(path), with_perception=True)[0].perception

    def test_m1_m2_a_5_hz_wobble_of_the_ghost(self):
        # Δv over 0.1 s of a 4 mm, 5 Hz swing: 2 * 4 mm * (cos 0.25π - cos 0.75π) / 0.05 s = 0.226 m/s at most,
        # a little less on the straight lines between frames. The frames sample it every 30°: above 0.13 m/s at
        # the 6 of 12 phases within 30° of a peak, two episodes a period, 10 a second
        got = self.perceive(at=run_along_x, until=8.0, ghost=wobble(5, 0.004, 1.1, 7.3))['-']
        self.assertAlmostEqual(got['m1_smooth_max'], 0.22, delta=0.01)
        self.assertAlmostEqual(got['m1_smooth_p99'], 0.22, delta=0.01)
        self.assertAlmostEqual(got['m1_smooth_share'], 50.0, delta=2)
        self.assertAlmostEqual(got['m2_strict_per_s'], 10.0, delta=0.5)
        self.assertEqual(got['m2_seen_per_s'], 0.0)
        self.assertLess(got['m1_start_p99'], 0.02)
        perfect = self.perceive(at=run_along_x, until=8.0)['-']
        self.assertLess(perfect['m1_smooth_p99'], 0.02)
        self.assertEqual(perfect['m2_strict_per_s'], 0.0)

    def test_m1_splits_the_start_and_the_events(self):
        got = self.perceive(at=run_along_x, until=8.0, ghost=wobble(5, 0.005, 0.0, 0.8))['-']
        self.assertGreater(got['m1_start_p99'], 0.2)
        self.assertLess(got['m1_smooth_p99'], 0.02)
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        ev = srt.measure(str(path), with_perception=True)[0].perception['-']
        self.assertLess(ev['m1_smooth_p99'], 0.02)
        self.assertGreater(ev['m1_events_p99'], 0.4)
        self.assertGreater(ev['m1_by_event_p99']['stop'], 0.4)

    def test_m1_a_5_hz_shudder_of_the_ghost_on_a_curve(self):
        # a run at 8 m/s around a circle: v²/r is above smooth motion's 1 m/s² for any r below 64 m, and the
        # path turns at 8/r rad/s, below a turn's 90°/s, so these frames are neither smooth nor in an event. The
        # ghost runs up to 4 cm ahead along its path at 5 Hz: Δv about 1.1 m/s, which M1's third part bars
        def circle(r):
            def at(t):
                a = 8.0 * min(max(t - 0.5, 0.0), 7.0) / r
                return r * math.sin(a), 0.0, r * (1 - math.cos(a)), -90.0 - math.degrees(a), True
            return at

        def shudder(at):
            def ghost(tau, v):
                off = 0.02 * (1 - math.cos(2 * math.pi * 5 * (tau - 1.1))) if 1.1 <= tau < 7.3 else 0.0
                return at(tau + off / 8.0)
            return ghost
        label = 'M1 Δv other moving P99, m/s'
        for r in (10.0, 30.0, 60.0):
            with self.subTest(r=r):
                got = self.perceive(at=circle(r), until=8.0, ghost=shudder(circle(r)))['-']
                self.assertLess(got['m2_smooth_s'], 0.5)
                self.assertGreater(got['m1_other_p99'], 0.8)
                rows = srt.perception_table([('clean', got, 0)]).splitlines()
                self.assertEqual(['✗' in row for row in rows if label in row], [True])
                perfect = self.perceive(at=circle(r), until=8.0)['-']
                self.assertLess(perfect['m1_other_p99'], 0.02)
                rows = srt.perception_table([('clean', perfect, 0)]).splitlines()
                self.assertEqual(['✗' in row for row in rows if label in row], [False])

    def test_m3_m4_a_10_hz_pulse_of_speed(self):
        # 0.15 m/s of speed at 10 Hz, drawn by 60 frames a second as 60° straight pieces whose speeds reach
        # sin(30°) / (π / 6) = 0.955 of it: 2 * 0.143 / 4 m/s = 7.2 % of the speed, all of it at 10 Hz. Δv over
        # 0.1 s is blind to it; the 40 ms low-pass leaves 0.143 / (1 + (0.8π)^2) = 0.020 m/s once it has set in,
        # 0.014 m/s RMS over the 5 s of 6.6 steady ones that swing (0.012), and more as the swing sets in
        got = self.perceive(at=run_along_x, until=8.0, ghost=wobble(10, 0.15 / (20 * math.pi), 1.5, 6.5))['-']
        self.assertAlmostEqual(got['m3_mod_p50'], 7.2, delta=0.3)
        self.assertGreater(got['m3_pulse_share'], 95)
        self.assertLess(got['m1_smooth_p95'], 0.02)
        self.assertAlmostEqual(got['m4_rms'], 0.012, delta=0.002)
        self.assertGreater(got['m4_max'], 0.018)
        self.assertLess(got['m4_max'], 0.05)
        perfect = self.perceive(at=run_along_x, until=8.0)['-']
        self.assertLess(perfect['m3_mod_p50'], 0.5)
        self.assertLess(perfect['m4_max'], 0.005)

    def test_m6_v_back_of_a_return_from_past_the_stop(self):
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        (stop,) = srt.measure(str(path), with_events=True)[2]['stops']
        self.assertAlmostEqual(stop['v_back'], 0.1 * math.pi / 0.4, delta=0.02)
        got = srt.measure(str(path), with_perception=True)[0].perception['-']
        self.assertAlmostEqual(got['m6_v_back'], stop['v_back'])
        self.assertAlmostEqual(got['m6_over_cm'], 10.0, delta=0.2)

    def test_m7_a_late_take_off_a_dip_and_a_low_gravity(self):
        def at(t):
            s = t - 1.0
            y = 5 * s - 10 * s * s if 0 < s < 0.5 else 0.0
            return 0.0, y, 0.0, 0.0, not 0 < s < 0.5

        def late(tau, v):
            y = at(tau - 0.03)[1] if tau >= 1.0 else (-0.03 if tau >= 0.9 else 0.0)
            return v[0], y, v[2], v[3], v[4]
        got = self.perceive(at=at, until=2.5, ghost=late)['-']
        self.assertEqual(got['m7_jumps'], 1)
        self.assertAlmostEqual(got['m7_lag_ms'], 30.0, delta=3)
        self.assertAlmostEqual(got['m7_dip_cm'], 3.0, delta=0.05)
        self.assertAlmostEqual(got['m7_g_min'], 1.0, delta=0.02)
        path = self.dir / 'custom__events.jsonl'
        srt.synthetic_events(path)
        low = srt.measure(str(path), with_perception=True)[0].perception['-']
        self.assertAlmostEqual(low['m7_g_min'], 0.9, delta=0.01)
        self.assertAlmostEqual(low['m7_peak_cm'], 6.25, delta=0.2)
        self.assertAlmostEqual(low['m7_dip_cm'], 0.0, delta=0.01)
        self.assertLess(low['m7_lag_ms'], 3)

    def test_m8_a_step_back_a_freeze_and_a_standing_ghost_that_moves(self):
        def run(t):
            return run_along_x(t, 0.5, 4.5)

        def ghost(tau, v):
            x, y, z = v[0], v[1], v[2]
            if 1.5 <= tau < 1.55:  # 30 cm back at 6 m/s against 4 m/s forward
                x -= 0.3 * (tau - 1.5) / 0.05
            elif 1.55 <= tau < 2.05:
                x -= 0.3 * (2.05 - tau) / 0.5
            if 2.5 <= tau < 2.65:  # stands still for 150 ms, then catches up
                x = run(2.5)[0]
            elif 2.65 <= tau < 2.95:
                x = run(2.5)[0] + (run(2.95)[0] - run(2.5)[0]) * (tau - 2.65) / 0.3
            if tau >= 5.0:  # 1 cm aside while the player stands
                z += 0.01
            return x, y, z, v[3], v[4]
        got = self.perceive(at=run, until=6.5, ghost=ghost)['-']
        self.assertEqual((got['m8_backward'], got['m8_freeze'], got['m8_ghost_move']), (1, 1, 1))
        self.assertAlmostEqual(got['m8_rest_drift_cm'], 1.0, delta=0.01)
        perfect = self.perceive(at=run, until=6.5)['-']
        self.assertEqual((perfect['m8_backward'], perfect['m8_freeze'], perfect['m8_ghost_move']), (0, 0, 0))
        self.assertAlmostEqual(perfect['m8_rest_drift_cm'], 0.0, delta=1e-6)

    def test_m9_heading_off_the_path_and_the_cut_of_a_corner(self):
        zig = self.perceive(at=run_along_x, until=8.0,
                            ghost=lambda tau, v: (v[0], v[1], v[2] + (0.15 * math.sin(10 * math.pi * tau)
                                                                       if 1.5 <= tau < 3.5 else 0.0), *v[3:]))['-']
        self.assertGreater(zig['m9_heading_pct'], 10)
        self.assertLess(zig['m9_heading_pct'], 30)
        self.assertEqual(self.perceive(at=run_along_x, until=8.0)['-']['m9_heading_pct'], 0.0)

        def corner(t):  # east at 4 m/s, a 90° turn left over 0.25 s at 1.5 s, then north
            r = 4.0 * 0.25 / (math.pi / 2)
            if t < 1.5:
                return 4.0 * t, 0.0, 0.0, -90.0, True
            if t < 1.75:
                a = (t - 1.5) / 0.25 * math.pi / 2
                return 6.0 + r * math.sin(a), 0.0, -r * (1 - math.cos(a)), -90.0 + math.degrees(a), True
            return 6.0 + r, 0.0, -r - 4.0 * (t - 1.75), 0.0, True
        aside = self.perceive(at=corner, until=3.0, ghost=lambda tau, v: (v[0], v[1], v[2] + 0.05, *v[3:]))['-']
        self.assertAlmostEqual(aside['m9_e_perp_max'], 5.0, delta=0.2)
        self.assertLess(self.perceive(at=corner, until=3.0)['-']['m9_e_perp_max'], 0.1)

    def test_m9_e_perp_of_an_instant_corner_at_any_frame_rate(self):
        # key input turns at once: east at 8 m/s, then north. Its heading turns within the two frames of a velocity,
        # shorter than a turn's 50 ms at 60 frames a second and more, so a turn is read from the heading 50 ms each way
        def run(tc):
            def at(t):
                if t < tc:
                    return 8.0 * t, 0.0, 0.0, -90.0, True
                return 8.0 * tc, 0.0, -8.0 * (t - tc), 0.0, True
            return at

        def rounded(at, tc):  # the ghost cuts the corner over 0.3 s, along a quadratic curve through it
            def ghost(tau, v):
                if not tc - 0.15 <= tau < tc + 0.15:
                    return v
                u = (tau - tc + 0.15) / 0.3
                p0, p1, p2 = at(tc - 0.15), at(tc), at(tc + 0.15)
                x, z = ((1 - u) ** 2 * p0[k] + 2 * u * (1 - u) * p1[k] + u ** 2 * p2[k] for k in (0, 2))
                return x, 0.0, z, *v[3:]
            return ghost
        for fps in (30, 60, 144):
            for part in (0.0, 0.5):
                with self.subTest(fps=fps, part=part):
                    tc = 2.0 + part / fps
                    got = self.perceive(at=run(tc), until=3.5, fps=fps, ghost=rounded(run(tc), tc))['-']
                    self.assertGreater(got['m9_e_perp_p95'], 10.0)
                    perfect = self.perceive(at=run(tc), until=3.5, fps=fps)['-']
                    self.assertLess(perfect['m9_e_perp_p95'], 0.1)

    def test_m9_a_turn_the_ghost_does_not_make(self):
        def at(t):
            return 0.0, 0.0, 0.0, 90 * min(max((t - 1.5) / 0.25, 0.0), 1.0), True
        for share, unmade in ((0.0, 1), (40 / 90, 1), (1.0, 0)):
            with self.subTest(share=share):
                got = self.perceive(at=at, until=3.5, ghost=lambda tau, v: (*v[:3], v[3] * share, v[4]))['-']
                self.assertEqual((got['m9_turns'], got['m9_unmade']), (1, unmade))
                rows = srt.perception_table([('-', got, 0)]).splitlines()
                self.assertEqual(['✗' in r for r in rows if 'does not make' in r], [bool(unmade)])

    def test_m4_m9_a_perfect_ghost_of_an_instant_stop_and_reversal(self):
        # the player's recorded path sampled at the playhead, at delays that are no whole number of frames
        def recorded(at, fps):
            def ghost(tau, v):
                k = math.floor(tau * fps + 1e-9)
                a, b = at(k / fps), at((k + 1) / fps)
                return (a[0] + (b[0] - a[0]) * (tau * fps - k), *v[1:])
            return ghost

        def stop(t):
            return run_along_x(t, end=3.0, speed=8.0)

        def reverse(t):
            return 8.0 * (min(t, 3.0) - max(t - 3.0, 0.0)), 0.0, 0.0, -90.0, True
        for at in (stop, reverse):
            for fps in (60, 144):
                for part in (0.1, 0.3, 0.5, 0.7, 0.9):
                    with self.subTest(at=at.__name__, fps=fps, part=part):
                        got = self.perceive(at=at, until=5.0, fps=fps, delay=0.2 + part / fps,
                                            ghost=recorded(at, fps))['-']
                        self.assertLess(got['m4_max'], 0.05)
                        self.assertEqual(got['m9_heading_pct'], 0.0)

    def test_m8_no_backward_of_a_perfect_ghost_drawn_faster_than_the_source_records(self):
        # a live pair: the source records at 60 frames a second, the observer draws its path at 240. The player's
        # velocity centred on the playhead turns half a source frame before the reversal, two observer frames
        # while the ghost still rightly runs the old way; the player's over the ghost's frame (v_p) does not
        def at(t):
            return 1.5 * min(t, 3.0) - 8.0 * max(t - 3.0, 0.0), 0.0, 0.0, -90.0, True

        def recorded(tau, v):
            k = math.floor(tau * 60 + 1e-9)
            a, b = at(k / 60), at((k + 1) / 60)
            return (a[0] + (b[0] - a[0]) * (tau * 60 - k), *v[1:])
        for part in [i / 10 for i in range(10)]:
            with self.subTest(part=part):
                path, a, b = self.dir / 'custom__fast.jsonl', self.dir / 'a.jsonl', self.dir / 'b.jsonl'
                write_perfect(path, at, 5.0, fps=240, delay=0.2 + part / 60, ghost=recorded)
                srt.split_live(str(path), str(a), str(b))
                write_jsonl(a, [d for d in read_jsonl(a) if d['type'] != 'frame' or d['i'] % 4 == 0])
                got = srt.measure(live=(str(a), str(b)), with_perception=True)[0].perception['-']
                self.assertEqual(got['m8_backward'], 0)

    def test_m8_no_backward_of_a_perfect_ghost_of_w_s_w_at_other_frame_rates(self):
        # forward at 6 m/s, back at 2 m/s for 1 s, forward again: a ghost that plays the source's frames exactly,
        # each client at its own frame rate, the keys pressed at points across a source frame
        def wsw(t1):
            def at(t):
                return 6.0 * min(t, t1) - 2.0 * (min(max(t, t1), t1 + 1.0) - t1) + 6.0 * max(t - t1 - 1.0, 0.0), \
                    0.0, 0.0, -90.0, True
            return at

        def recorded(at, fps):
            def ghost(tau, v):
                k = math.floor(tau * fps + 1e-9)
                a, b = at(k / fps), at((k + 1) / fps)
                return (a[0] + (b[0] - a[0]) * (tau * fps - k), *v[1:])
            return ghost
        a, b, unused = self.dir / 'a.jsonl', self.dir / 'b.jsonl', self.dir / 'unused.jsonl'
        for src_fps, obs_fps in ((30, 144), (60, 240), (60, 60), (144, 144)):
            for part in [i / 8 for i in range(8)]:
                with self.subTest(src_fps=src_fps, obs_fps=obs_fps, part=part):
                    at = wsw(2.0 + part / src_fps)
                    write_perfect(self.dir / 'custom__src.jsonl', at, 5.0, fps=src_fps)
                    write_perfect(self.dir / 'custom__obs.jsonl', at, 5.0, fps=obs_fps, ghost=recorded(at, src_fps))
                    srt.split_live(str(self.dir / 'custom__src.jsonl'), str(a), str(unused))
                    srt.split_live(str(self.dir / 'custom__obs.jsonl'), str(unused), str(b))
                    got = srt.measure(live=(str(a), str(b)), with_perception=True)[0].perception['-']
                    self.assertEqual(got['m8_backward'], 0)

    def test_m4_sees_a_playhead_faster_than_the_clock(self):
        # catching up 200 ms at rate 1.1: 0.4 m/s over the player's 4 m/s
        got = self.perceive(at=run_along_x, until=8.0, delay=0.4,
                            tau_of=lambda t: t - 0.4 + 0.1 * min(max(t - 3.0, 0.0), 2.0))['-']
        self.assertAlmostEqual(got['m4_max'], 0.4, delta=0.02)

    def test_turns_after_a_small_facing_movement(self):
        def drift(t):  # back 10° at 20°/s, then 9.4° at 120°/s
            back = -10 * min(max((t - 1.0) / 0.5, 0.0), 1.0)
            return 0.0, 0.0, 0.0, back + 9.4 * min(max((t - 1.5) * 120 / 9.4, 0.0), 1.0), True

        def twitch(t):  # 8° out and back in 0.2 s, then 12° at 120°/s
            out = 8 * max(0.0, 1 - abs(t - 1.35) / 0.1)
            return 0.0, 0.0, 0.0, out + 12 * min(max((t - 1.5) / 0.1, 0.0), 1.0), True
        for at in (drift, twitch):
            with self.subTest(at=at.__name__):
                path = self.dir / 'custom__small.jsonl'
                write_perfect(path, at, 3.0)
                turn = srt.measure(str(path), with_events=True)[2]['turns'][-1]
                self.assertFalse(turn['unmade'])
                self.assertAlmostEqual(turn['lag_ms'], 0.0, delta=2)

    def test_smooth_motion_at_240_frames_a_second(self):
        def at(t):  # 8 m/s, positions rounded to 4 decimals as the recorder writes them
            s = 8.0 * min(max(t - 0.5, 0.0), 4.0)
            return round(s * math.cos(0.7), 4), 0.0, round(s * math.sin(0.7), 4), 0.0, True
        self.assertGreater(self.perceive(at=at, until=5.0, fps=240)['-']['m2_smooth_s'], 2.0)

    def test_before_is_judged_at_its_own_network_level(self):
        late = {'-': {'m13_h_p95': 20.0}}
        text = srt.perception_table(srt.perception_columns(late, 0, late, 4))
        self.assertIn('| ≤ 10 (N0–N1) | 20.0 | 20.0 ✗ |', text)

    def test_m6_a_stop_the_ghost_does_not_settle_at(self):
        def past(tau, v):  # stays 30 cm past the stop point
            return (v[0] + min(max(tau - 2.4, 0.0), 0.1) * 3, *v[1:])
        for ghost, unsettled in ((past, 1), (None, 0)):
            got = self.perceive(at=lambda t: run_along_x(t, end=2.5), until=5.0, ghost=ghost)['-']
            self.assertEqual((got['m6_stops'], got['m6_unsettled']), (1, unsettled))

    def test_m7_no_dip_of_a_take_off_within_a_frame(self):
        def at(t):
            s = t - 1.0 - 0.5 / 60
            y = 5 * s - 10 * s * s if 0 < s < 0.5 else 0.0
            return 0.0, y, 0.0, 0.0, y < srt.LANDED
        got = self.perceive(at=at, until=2.5)['-']
        self.assertEqual(got['m7_jumps'], 1)
        self.assertAlmostEqual(got['m7_dip_cm'], 0.0, delta=0.01)

    def test_m8_no_rest_drift_of_the_players_own_ease_out(self):
        def at(t):
            x = run_along_x(t, end=2.5)[0] + (0.8 * (1 - math.exp(-(t - 2.5) / 0.2)) if t > 2.5 else 0.0)
            return x, 0.0, 0.0, -90.0, True
        got = self.perceive(at=at, until=6.0)['-']
        self.assertEqual(got['m6_stops'], 1)
        self.assertAlmostEqual(got['m8_rest_drift_cm'], 0.0, delta=0.01)

    def test_a_hard_resets_jump_is_no_smooth_or_other_moving_frame(self):
        got = self.perceive(at=run_along_x, until=8.0, tau_of=lambda t: t - (0.2 if t < 4.0 else 0.1),
                            play=lambda tau: {'hardReset': 3.9 <= tau + 1e-9 < 3.9 + 1 / 60})['-']
        self.assertEqual(got['m10_hard_resets'], 1)
        self.assertEqual(got['m2_seen_per_s'], 0.0)
        self.assertLess(got['m1_smooth_max'], 0.02)
        self.assertLess(got['m1_other_max'], 0.02)

    def test_m10_rate_steps_c3_and_hard_resets(self):
        def tau_of(t):  # 200 ms behind, catching up 100 ms at rate 1.1 between 2 and 3 s
            return t - (0.2 if t < 2 else 0.1 if t >= 3 else 0.2 - 0.1 * (t - 2))
        got = self.perceive(at=run_along_x, until=8.0, tau_of=tau_of,
                            play=lambda tau: {'rate': 1.04 if 4.0 <= tau < 4.5 else 1.0,
                                              'hardReset': 6.0 <= tau < 6.0 + 1 / 60})['-']
        self.assertAlmostEqual(got['m10_rate_step'], 0.04, delta=1e-6)
        self.assertEqual(got['m10_hard_resets'], 1)
        self.assertGreater(got['m10_c3_p99'], 1.08)
        self.assertLessEqual(got['m10_c3_p99'], 1.1 + 1e-6)
        self.assertAlmostEqual(got['m10_c3_p1'], 1.0, delta=1e-3)

    def test_m10_c3_leaves_out_a_hard_reset_on_the_frame_its_window_ends_toward(self):
        # 1.2 s jogs at 4 m/s with 0.6 s pauses; the playhead 1 s behind until one flagged hard reset moves it 0.7 s
        # forward. Where the window's end falls between frames (59.94 and 75 frames a second), r(t) reads it toward
        # the reset frame: that window is no clear second, so a ghost played at rate 1 reads 1
        def at(t):
            x, start = 0.0, 0.5
            while start < t:
                x += 4.0 * (min(t, start + 1.2) - start)
                start += 1.8
            return x, 0.0, 0.0, -90.0, True
        for fps in (59.94, 75, 60):
            with self.subTest(fps=fps):
                got = self.perceive(at=at, until=12.0, fps=fps, tau_of=lambda t: t - (1.0 if t < 6.2 else 0.3),
                                    play=lambda tau, fps=fps: {'hardReset': 5.9 <= tau + 1e-9 < 5.9 + 1 / fps})['-']
                self.assertEqual(got['m10_hard_resets'], 1)
                self.assertAlmostEqual(got['m10_c3_p99'], 1.0, delta=1e-3)

    def test_m11_a_ghost_facing_30_degrees_off_its_way(self):
        got = self.perceive(at=run_along_x, until=8.0, ghost=lambda tau, v: (*v[:3], v[3] + 30.0, v[4]))['-']
        self.assertAlmostEqual(got['m11_lat_obs_p95'], 2.0, delta=0.01)
        self.assertAlmostEqual(got['m11_lat_obs_share'], 100.0)
        self.assertAlmostEqual(got['m11_lat_src_p95'], 0.0, delta=1e-6)
        self.assertEqual(got['m11_lat_src_share'], 0.0)

    def test_m11_both_sides_over_the_same_edges_mode(self):
        def at(t):  # facing 30° off its way from 4 s on, where the edges mode changes
            return (*run_along_x(t)[:3], -90.0 + (30.0 if t >= 4.0 else 0.0), True)
        marks = [{'type': 'playback', 't': 4.2, 'playback': {'edges': 'two-piece'}}]
        got = self.perceive(at=at, until=8.0, playback='shared', marks=marks)
        for mode, share in (('shared', 0.0), ('two-piece', 100.0)):
            for side in ('obs', 'src'):
                self.assertAlmostEqual(got[mode][f'm11_lat_{side}_share'], share, delta=1, msg=f'{mode} {side}')

    def test_m12_the_ghosts_pulse_is_less_smooth_than_the_player(self):
        def surge(t):  # 4 m/s with a gentle surge of 0.5 m/s every 5 s: |a| < 1 m/s^2
            s = min(max(t - 0.5, 0.0), 7.0)
            return 4.0 * s - 0.5 / (0.4 * math.pi) * (math.cos(0.4 * math.pi * s) - 1), 0.0, 0.0, -90.0, True
        perfect = self.perceive(at=surge, until=8.0)['-']
        self.assertAlmostEqual(perfect['m12_ldlj_obs'], perfect['m12_ldlj_src'], delta=0.5)
        self.assertAlmostEqual(perfect['m12_sparc_obs'], perfect['m12_sparc_src'], delta=0.05)
        # 0.5 m/s of speed at 2 Hz: within SPARC's 10 Hz and above its 5 % of the spectrum's peak
        pulsed = self.perceive(at=surge, until=8.0, ghost=wobble(2, 0.5 / (4 * math.pi), 1.5, 6.5))['-']
        self.assertLess(pulsed['m12_ldlj_obs'], pulsed['m12_ldlj_src'] - 3)
        self.assertLess(pulsed['m12_sparc_obs'], pulsed['m12_sparc_src'] - 0.3)

    def test_m13_horizontal_and_vertical_apart_and_the_start_apart(self):
        def off(lo, hi):
            return lambda tau, v: (v[0], v[1] + (0.03 if lo <= tau < hi else 0.0),
                                   v[2] + (0.04 if lo <= tau < hi else 0.0), *v[3:])
        late = self.perceive(at=run_along_x, until=8.0, ghost=off(2.0, math.inf))['-']
        self.assertAlmostEqual(late['m13_h_p95'], 4.0, delta=0.01)
        self.assertAlmostEqual(late['m13_v_p95'], 3.0, delta=0.01)
        self.assertAlmostEqual(late['m13_start_h_p95'], 0.0, delta=0.01)
        early = self.perceive(at=run_along_x, until=8.0, ghost=off(0.0, 0.8))['-']
        self.assertAlmostEqual(early['m13_start_h_p95'], 4.0, delta=0.01)
        self.assertAlmostEqual(early['m13_start_v_p95'], 3.0, delta=0.01)
        self.assertAlmostEqual(early['m13_h_p95'], 0.0, delta=0.01)

    def test_perception_by_edges_mode_and_through_a_live_merge(self):
        marks = [{'type': 'playback', 't': 4.0, 'playback': {'edges': 'two-piece'}},
                 {'type': 'playback', 't': 5.0, 'playback': {'delayMs': 300.0}}]
        path = self.dir / 'custom__modes.jsonl'
        write_perfect(path, run_along_x, 8.0, ghost=wobble(5, 0.005, 4.0, 7.0), playback='shared', marks=marks)
        got = srt.measure(str(path), with_perception=True)[0].perception
        self.assertEqual(sorted(got), ['shared', 'two-piece'])
        self.assertLess(got['shared']['m1_smooth_p99'], 0.02)
        self.assertGreater(got['two-piece']['m1_smooth_p99'], 0.2)
        a, b = self.dir / 'a.jsonl', self.dir / 'b.jsonl'
        srt.split_live(str(path), str(a), str(b))
        live = srt.measure(live=(str(a), str(b)), with_perception=True)[0].perception
        self.assertEqual(sorted(live), ['shared', 'two-piece'])
        self.assertGreater(live['two-piece']['m1_smooth_p99'], 0.2)

    def test_perception_table_marks_a_value_past_its_bar_where_the_bar_holds(self):
        vals = {'m13_h_p95': 20.0, 'm7_lag_ms': 20.0, 'm7_frame_ms': 1000 / 60, 'm1_smooth_p99': 0.3}

        def row(text, label):
            return next(line for line in text.splitlines() if line.startswith(f'| {label} |'))
        e_play, lag = 'M13 E_play horizontal P95, cm', 'M7 take-off lag max size, ms'
        on_n1 = srt.perception_table([('two-piece', vals, 1)])
        self.assertEqual(row(on_n1, e_play), f'| {e_play} | ≤ 10 (N0–N1) | 20.0 ✗ |')
        self.assertEqual(row(on_n1, lag), f'| {lag} | ≤ 1 frame | 20 ✗ |')
        self.assertEqual(row(on_n1, 'M1 Δv smooth P99, m/s'), '| M1 Δv smooth P99, m/s | ≤ 0.4 | 0.30 |')
        self.assertIn('| M5 pairs: class, step, false breaks on smooth motion | < 5 %; steps ≤ 0.13 m/s '
                      '| n/a (needs ', on_n1)
        on_n3 = srt.perception_table([('two-piece', vals, 3)])
        self.assertEqual(row(on_n3, e_play), f'| {e_play} | ≤ 10 (N0–N1) | 20.0 |')
        self.assertEqual((srt.level('clean'), srt.level('n2-nr'), srt.level('live')), (0, 2, None))

    def test_a_matrix_marks_a_scenario_past_its_bar_under_a_median_within_it(self):
        # two perfect scenarios and one past the bars: the median stays the perfect ones', the mark names the third
        cells = [{'-': {'m1_smooth_p99': p99, 'm13_h_p95': e, 'm7_frame_ms': 1000 / 60}}
                 for p99, e in ((0.0, 0.0), (0.0, 0.0), (6.56, 27.1))]
        rows = srt.perception_rows(cells)['-']
        self.assertEqual((rows['m1_smooth_p99'], rows['m13_h_p95']), (0.0, 0.0))

        def row(text, label):
            return next(line for line in text.splitlines() if line.startswith(f'| {label} |'))
        dv, e_play = 'M1 Δv smooth P99, m/s', 'M13 E_play horizontal P95, cm'
        on_n0 = srt.perception_table([('clean', rows, 0)])
        self.assertEqual(row(on_n0, dv), f'| {dv} | ≤ 0.4 | 0.00 (1/3 ✗) |')
        self.assertEqual(row(on_n0, e_play), f'| {e_play} | ≤ 10 (N0–N1) | 0.0 (1/3 ✗) |')
        self.assertEqual(row(srt.perception_table([('n3', rows, 3)]), e_play), f'| {e_play} | ≤ 10 (N0–N1) | 0.0 |')
        one = srt.perception_rows(cells[2:])['-']
        self.assertEqual(row(srt.perception_table([('clean', one, 0)]), dv), f'| {dv} | ≤ 0.4 | 6.56 ✗ |')

    def test_m8_a_ghost_step_over_2_m_no_teleport_explains(self):
        def thrown(by):  # the ghost drawn `by` m aside for 0.3 s of every second of the run
            return lambda tau, v: (v[0], v[1], v[2] + (by if 1.0 <= tau < 7.0 and tau % 1.0 < 0.3 else 0.0), *v[3:])
        label = 'M8 ghost steps > 2 m no teleport explains'
        for by, jumps in ((0.0, 0), (2.5, 6), (5.0, 6)):
            with self.subTest(by=by):
                got = self.perceive(at=run_along_x, until=8.0, ghost=thrown(by))['-']
                self.assertEqual(got['m8_ghost_jumps'], 2 * jumps)
                rows = srt.perception_table([('clean', got, 0)]).splitlines()
                self.assertEqual(['✗' in r for r in rows if label in r], [bool(jumps)])

        def teleported(t):  # the player itself steps 5 m aside at 4 s: the ghost that follows it is explained
            x, y, z, yaw, grounded = run_along_x(t)
            return x, y, z + (5.0 if t >= 4.0 else 0.0), yaw, grounded
        self.assertEqual(self.perceive(at=teleported, until=8.0)['-']['m8_ghost_jumps'], 0)

    def test_m8_a_long_frame_is_no_ghost_step(self):
        # a perfect ghost of a run at 11 m/s across one 200 ms frame steps 2.2 m, all of it the player's own motion
        path = self.dir / 'custom__hitch.jsonl'
        write_perfect(path, at=lambda t: run_along_x(t, speed=11.0), until=8.0, delay=0.15)
        lines = [json.loads(x) for x in path.read_text(encoding='utf-8').splitlines()]
        kept = [d for d in lines if d['type'] != 'frame' or not 3.0 + 1e-6 < d['t'] < 3.2 - 1e-6]
        next(d for d in kept if d['type'] == 'frame' and d['t'] > 3.1)['dt'] = 0.2
        write_jsonl(path, kept)
        got = srt.measure(str(path), with_perception=True)[0].perception['-']
        self.assertEqual(got['m8_ghost_jumps'], 0)

    def test_m8_a_playhead_skip_over_2_m_is_a_ghost_step(self):
        # a perfect ghost of a run at 8 m/s whose playhead skips 0.3 s at once: a 2.4 m step on one frame
        def skip(by):
            return lambda t: t - 0.2 + (by if t >= 3.0 else 0.0)
        # at 0.25 s the step drawn is 2.13 m, 2.0 m of it the skip: the player's own frame does not explain it
        for by, jumps in ((0.2, 0), (0.25, 1), (0.3, 1), (-0.4, 1)):
            with self.subTest(by=by):
                got = self.perceive(at=lambda t: run_along_x(t, speed=8.0), until=8.0, tau_of=skip(by))['-']
                self.assertEqual(got['m8_ghost_jumps'], jumps)

    def test_perception_from_the_command_line(self):
        one, before = self.dir / 'custom__one.jsonl', self.dir / 'custom__before.jsonl'
        write_perfect(one, run_along_x, 8.0, ghost=wobble(5, 0.004, 1.1, 7.3), playback='two-piece')
        write_perfect(before, run_along_x, 8.0, playback='shared')
        out = self.dir / 'p.json'
        code, text = run(one, '--before', before, '--perception', '--json', out)
        self.assertEqual(code, 0, text.decode())
        self.assertIn('| Metric | Bar | shared (before) | two-piece (after) |'.encode(), text)
        self.assertIn('| M1 Δv smooth P99, m/s | ≤ 0.4 | 0.00 | 0.22 |'.encode(), text)
        self.assertIn('| M2 Δv > 0.13 m/s episodes per smooth s | < 0.5 | 0.00 | 9.73 ✗ |'.encode(), text)
        got = json.loads(out.read_text(encoding='utf-8'))
        self.assertEqual(sorted(got['perception']), ['two-piece'])
        self.assertEqual(sorted(got['before']['perception']), ['shared'])
        directory = self.dir / 'matrix'
        directory.mkdir()
        write_matrix(directory, AFTER)
        code, text = run(directory, '--playhead', '--perception', '--json', out)
        self.assertEqual(code, 0)
        self.assertTrue(text.startswith(TABLE.encode() + b'\nPerception, clean\n'), text[:400])
        got = json.loads(out.read_text(encoding='utf-8'))['perception']
        self.assertEqual(sorted(got['rows']), ['clean', 'n2-nr'])
        self.assertEqual(sorted(got['cells']), ['clean__east', 'clean__west', 'n2-nr__east', 'n2-nr__west'])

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
        # the observer's wall clock 0.5 s ahead: the offset needed (540 ms) is past the search; the lag takes the skew
        one, a, b = self.split()
        write_jsonl(b, [dict(d, wz=d['wz'] + 0.5) if 'wz' in d else d for d in read_jsonl(b)])
        out = self.dir / 'live.json'
        code, _, err = run_full('--live', a, b, '--json', out)
        self.assertEqual(code, 0, err.decode())
        self.assertIn(b'is at the edge of its search, 0..400 ms', err)
        got = json.loads(out.read_text(encoding='utf-8'))
        self.assertAlmostEqual(got['live']['fitMs'], 400.0, delta=1)
        self.assertTrue(got['live']['fitAtBound'])
        self.assertAlmostEqual(got['numbers']['lag_ms'], srt.measure(str(one))[1]['lag_ms'] + 500, delta=2)

    def test_live_offset_between_frames_and_past_its_search(self):
        # each offset is also one frame back at an offset a frame lower; the whole offset is the one to print
        _, a, b = self.split()
        lines = read_jsonl(b)
        for offset, want, bound in ((62.4, 62.4, False), (74.4, 74.4, False), (405.0, 400.0, True)):
            with self.subTest(offset=offset):
                write_jsonl(b, [dict(d, ghost=dict(d['ghost'], play=dict(
                    d['ghost']['play'], tSrc=d['ghost']['play']['tSrc'] + (offset - 40) / 1000)))
                    if d.get('ghost') else d for d in lines])
                live = srt.measure(live=(str(a), str(b)))[0].live
                self.assertAlmostEqual(live['fitMs'], want, delta=1)
                self.assertEqual(live['fitAtBound'], bound)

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
