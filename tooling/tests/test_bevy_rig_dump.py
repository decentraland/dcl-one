"""The replication rig's runs written as self-replica recordings (`REPLICATION_SIM_DUMP`,
crates/avatar/src/replication_sim/dump.rs) carry the frames the rig measured.

The fixture is the rig's cross-check cell (a jog started and stopped twice under N1, 60 fps, seed 1), written
by `replication_sim::dump::tests::write_the_cross_check_fixture`; its footer holds the rig's own measures of
the run, and the rig's definitions (replication_sim/metrics.rs), restated here on the file's frames, give the
footer's numbers.

A second fixture is one run of the rig's spec run (`replication_sim::spec_run`, written by
`replication_sim::spec_run::tests::write_the_spec_run_fixture`): the case `pause-1.0` of the shared case spec,
its `j4p` script with the sender's uplink held 1 s, 60 fps, seed 1.
"""
import bisect
import gzip
import json
import math
from pathlib import Path
import unittest

FIXTURE = Path(__file__).parent / 'fixtures/replication/rig-jog-n1-x2.jsonl.gz'
SPEC_RUN = Path(__file__).parent / 'fixtures/replication/rig-spec-pause-1.0.jsonl.gz'

# replication_sim/metrics.rs
MAX_LATENCY, LATENCY_STEP, MOVING, SETTLE = 1.5, 0.005, 0.5, 0.25
VELOCITY_WINDOW, VELOCITY_SPAN = 0.1, 0.05


def read(path):
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]


def percentile(values, p):
    """`common::perf::percentile` over the sorted values."""
    s = sorted(values)
    return s[min(len(s) * p // 100, len(s) - 1)] if s else math.nan


class Path3:
    """A path known at its frames, straight between them (metrics.rs `source_pos` and `along`)."""

    def __init__(self, t, pos):
        self.t, self.pos = t, pos

    def at(self, q):
        i = bisect.bisect_right(self.t, q)
        if i == 0:
            return self.pos[0]
        if i == len(self.t):
            return self.pos[-1]
        a, b = self.pos[i - 1], self.pos[i]
        f = (q - self.t[i - 1]) / (self.t[i] - self.t[i - 1])
        return tuple(a[k] + f * (b[k] - a[k]) for k in range(3))


def along(times, at, q):
    """The path whose frames `times` stand at `at(time)`, straight between them (metrics.rs `along`)."""
    i = bisect.bisect_right(times, q)
    if i == 0 or i == len(times):
        return at(times[min(i, len(times) - 1)])
    a, b = at(times[i - 1]), at(times[i])
    f = (q - times[i - 1]) / (times[i] - times[i - 1])
    return tuple(a[k] + f * (b[k] - a[k]) for k in range(3))


def dist(a, b):
    return math.sqrt(sum((a[k] - b[k]) ** 2 for k in range(3)))


def rig_measures(lines):
    """metrics.rs `measure_from` (warm-up 0) for the latency, the position errors, the velocity jumps and the
    share extrapolated, on the frames of a dump."""
    frames = [d for d in lines if d.get('type') == 'frame']
    source = Path3([d['t'] for d in frames], [tuple(d['player']['pos']) for d in frames])
    obs = [d for d in frames if d.get('ghost')]
    placed = obs[0]['t']
    obs = [d for d in obs if d['t'] >= placed + SETTLE - 1e-7]  # the file's times keep six decimals
    ot = [d['t'] for d in obs]
    op = [tuple(d['ghost']['pos']) for d in obs]

    def speed(q):
        return dist(source.at(q + 1 / 60), source.at(q)) * 60

    best = None
    for step in range(int(MAX_LATENCY / LATENCY_STEP) + 1):
        shift = step * LATENCY_STEP
        gaps = [dist(p, source.at(t - shift)) for t, p in zip(ot, op) if speed(t - shift) >= MOVING]
        if len(gaps) >= 10:
            median = percentile(gaps, 50)
            if best is None or median < best[1]:
                best = (shift, median)
    latency = best[0]
    at = [d['ghost']['play']['tSent'] if d['ghost']['play'].get('tSent') is not None else d['t'] - latency
          for d in obs]
    pos = [100 * dist(p, source.at(a)) for p, a in zip(op, at)]
    pos_lat = [100 * dist(p, source.at(t - latency)) for t, p in zip(ot, op)]

    observer = Path3(ot, op)

    def change(path_at, t):
        def velocity(q):
            a, b = path_at(q + VELOCITY_SPAN / 2), path_at(q - VELOCITY_SPAN / 2)
            return ((a[0] - b[0]) / VELOCITY_SPAN, (a[2] - b[2]) / VELOCITY_SPAN)
        v1, v0 = velocity(t + VELOCITY_WINDOW / 2), velocity(t - VELOCITY_WINDOW / 2)
        return (v1[0] - v0[0], v1[1] - v0[1])

    reach = (VELOCITY_WINDOW + VELOCITY_SPAN) / 2
    jumps = []
    for t, a in zip(ot, at):
        if t - reach < ot[0] or t + reach > ot[-1]:
            continue
        shift = t - a
        o, s = change(observer.at, t), change(lambda q: along(ot, lambda x: source.at(x - shift), q), t)
        jumps.append(math.hypot(o[0] - s[0], o[1] - s[1]))

    moving = [d['ghost']['play'].get('extrapolating') for d, a in zip(obs, at)
              if d['ghost']['play'].get('tSent') is not None and speed(a) >= MOVING
              and d['ghost']['play'].get('extrapolating') is not None]
    return {
        'latencyMs': 1000 * latency,
        'posP50Cm': percentile(pos, 50),
        'posP95Cm': percentile(pos, 95),
        'posP95AtLatencyCm': percentile(pos_lat, 95),
        'velocityJumpP99': percentile(jumps, 99),
        'extrapolating': sum(1 for e in moving if e) / len(moving) if moving else math.nan,
    }


class RigDumpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.lines = read(FIXTURE)
        cls.rig = cls.lines[-1]['rig']

    def test_the_dump_is_a_self_replica_recording_of_both_clients(self):
        header, footer = self.lines[0], self.lines[-1]
        self.assertEqual((header['type'], header['format'], header['clock']), ('header', 'dcl-self-replica/2', 'rig'))
        self.assertEqual(header['rig']['fps'], 60.0)
        self.assertEqual(header['overPulse'], False)
        # the self replica's names: the observer's hop, then the sender's
        for hop in ('pulse', 'senderPulse'):
            self.assertEqual(header['net'][hop], {'oneWayMs': 40.0, 'pathMs': 0.0, 'jitterMs': 10.0})
        self.assertEqual(footer['type'], 'footer')
        frames = self.lines[1:-1]
        self.assertEqual(footer['frames'], len(frames))
        ts = [d['t'] for d in frames]
        self.assertEqual(ts, sorted(set(ts)))
        self.assertTrue(all(d['player'] for d in frames))
        self.assertGreater(sum(1 for d in frames if d['ghost']), 0.9 * len(frames))

    def test_the_rigs_definitions_on_the_file_give_the_rigs_numbers(self):
        mine = rig_measures(self.lines)
        self.assertAlmostEqual(mine['latencyMs'], self.rig['latencyMs'], delta=1e-6)
        for key in ('posP50Cm', 'posP95Cm', 'posP95AtLatencyCm', 'velocityJumpP99'):
            self.assertAlmostEqual(mine[key], self.rig[key], delta=0.01 * self.rig[key] + 1e-3, msg=key)
        self.assertAlmostEqual(mine['extrapolating'], self.rig['extrapolating'], delta=1e-3)


class SpecRunDumpTest(unittest.TestCase):
    """A spec run's recording names its case and script and carries the frames the rig measured."""

    @classmethod
    def setUpClass(cls):
        cls.lines = read(SPEC_RUN)
        cls.rig = cls.lines[-1]['rig']

    def test_the_header_names_the_case_and_its_script(self):
        header = self.lines[0]
        self.assertEqual((header['format'], header['clock'], header['tier']), ('dcl-self-replica/2', 'rig', 'near'))
        self.assertEqual(header['net']['name'], 'pause-1.0')
        self.assertEqual((header['rig']['cell'], header['rig']['scenario'], header['rig']['fps']), ('pause-1.0', 'j4p', 60.0))
        self.assertEqual(header['overPulse'], True)
        for hop in ('pulse', 'senderPulse'):
            self.assertEqual(header['net'][hop]['oneWayMs'], 40.0)
        self.assertEqual(self.lines[-1]['frames'], len(self.lines) - 2)

    def test_the_rigs_definitions_on_the_file_give_the_rigs_numbers(self):
        mine = rig_measures(self.lines)
        self.assertAlmostEqual(mine['latencyMs'], self.rig['latencyMs'], delta=1e-6)
        for key in ('posP50Cm', 'posP95Cm', 'posP95AtLatencyCm', 'velocityJumpP99'):
            self.assertAlmostEqual(mine[key], self.rig[key], delta=0.01 * self.rig[key] + 1e-3, msg=key)


if __name__ == '__main__':
    unittest.main()
