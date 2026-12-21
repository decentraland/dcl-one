"""The replication metrics: one set of definitions for every test layer, read alike from a live trace and a
self-replica recording, pinned on recordings where the layers' former analyzers disagreed."""
import importlib.util
import json
import math
from pathlib import Path
import shutil
import tempfile
import unittest

SCRIPT = Path(__file__).parents[2] / 'rendering/bevy-explorer/source/local-harness/replication/replication_metrics.py'
SPEC = importlib.util.spec_from_file_location('replication_metrics', SCRIPT)
rm = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rm)
FIXTURES = Path(__file__).parent / 'fixtures/replication'
WALLET = '0x000000000000000000000000000000000000000a'
FPS = 64  # frame times k / 64 s and their wall stamps are exact in binary, so both clocks agree to the bit
LEGS = ((1.5, 0.0, 0.0), (3.0, 4.0, 0.0), (1.5, 0.0, 0.0), (2.0, 0.0, 6.0), (2.0, 0.0, -6.0), (2.5, 0.0, 0.0))


def player(t):
    """A's position: stand, jog east, stop, run north, run back south, stand."""
    x = z = start = 0.0
    for secs, vx, vz in LEGS:
        d = min(max(t - start, 0.0), secs)
        x, z, start = x + vx * d, z + vz * d, start + secs
    return x, z


def trajectory(hitch=(3.0, 3.06), extrap=(4.0, 4.45), corr=(7.0, 7.2), wobble=0.03):
    """Frames (k, t, A, B) of one synthetic trajectory: B draws A 0.2 s late with a 3 Hz wobble along x,
    past the newest state over `extrap`, with a 0.3 m correction over `corr`; frames in `hitch` are not drawn."""
    out = []
    for k in range(int(sum(leg[0] for leg in LEGS) * FPS)):
        t = k / FPS
        if hitch[0] < t < hitch[1]:
            continue
        bx, bz = player(t - 0.2)
        b = {'pos': (bx + wobble * math.sin(2 * math.pi * 3 * t), bz), 'extrap': extrap[0] <= t < extrap[1],
             'corr': 0.3 if corr[0] <= t < corr[1] else 0.0}
        out.append((k, t, player(t), b if t >= 0.25 else None))
    return out


def dts(frames):
    return [1 / FPS if i == 0 else frames[i][1] - frames[i - 1][1] for i in range(len(frames))]


def write_jsonl(path, objs):
    path.write_text(''.join(json.dumps(o) + '\n' for o in objs), encoding='utf-8')


def write_trace(directory, frames, band=lambda t: 0):
    """The live trace of two clients: frame clock k / 64 s, wall stamps 1000 s later plus 0-8 ms of processing.
    `band(t)` is B's band column: A's delta interval (a float) or an older trace's far tier flag (an integer)."""
    def wall(k, t):
        return 1000.0 * (t + 1000.0) + k * 7 % 9

    a, b = [], []
    for (k, t, (ax, az), g), dt in zip(frames, dts(frames)):
        a.append({'t': t, 'w': wall(k, t), 'dt': dt, 'p': [ax, 0.0, az]})
        row = {'t': t, 'w': wall(k + 4, t), 'dt': dt, 'p': [ax + 20.0, 0.0, az]}
        if g:
            row['r'] = {WALLET: [g['pos'][0], 0.0, g['pos'][1], 'w', band(t), int(g['extrap']), 200.0, g['corr']]}
        b.append(row)
    directory.mkdir()
    write_jsonl(directory / 'a.jsonl', a)
    write_jsonl(directory / 'b.jsonl', b)
    end = 1000.0 * (frames[-1][1] + 1000.0) + 10
    (directory / 'meta.json').write_text(json.dumps({
        'marks': [{'name': 'k=run', 'w': 1000.0 * 1000.0}, {'name': 'k=run:done', 'w': end}],
        'replies': {'aWallet': WALLET}}), encoding='utf-8')


def write_recording(path, frames, band=lambda t: {'farTier': False}):
    """The same trajectory as one self-replica recording, on the frame start clock 1000 s on. `band(t)` is the
    ghost's `interval` or, in older recordings, its `farTier`."""
    lines = [{'type': 'header', 'format': 'dcl-self-replica/2', 'net': {'profile': 'custom'}}]
    for (k, t, (ax, az), g), dt in zip(frames, dts(frames)):
        frame = {'type': 'frame', 'i': k, 't': t + 1000.0, 'dt': dt, 'ghost': None,
                 'player': {'pos': [ax, 0.0, az], 'yaw': 0.0, 'grounded': True}}
        if g:
            frame['ghost'] = {'pos': [g['pos'][0], 0.0, g['pos'][1]],
                              'play': {'d': 0.2, 'extrapolating': g['extrap'], **band(t),
                                       'correction': g['corr']}}
        lines.append(frame)
    write_jsonl(path, lines)


class ReplicationMetricsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_a_live_trace_and_a_recording_of_one_trajectory_measure_the_same(self):
        frames = trajectory()
        write_trace(self.dir / 'trace', frames)
        write_recording(self.dir / 'custom__run.jsonl', frames)
        (_, live), = rm.measure(rm.from_trace(self.dir / 'trace'))
        (_, rec), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
        self.assertEqual(live, rec)
        self.assertEqual(live['lag_ms'], 200)
        self.assertEqual(live['delay_p50_ms'], 200)
        self.assertLess(live['pos_p95_cm'], 3.1)
        self.assertTrue(0.3 < live['dv_p99_steady'] < 1.5, live)
        self.assertAlmostEqual(live['hole_max_ms'], 450, delta=20)
        self.assertGreater(live['hole300_pm'], 0)
        self.assertGreater(live['corr025_pm'], 0)
        self.assertGreater(live['b_hitch_frames'], 0)
        self.assertGreater(live['hitch_share'], 0)
        self.assertEqual(live['stops'], 2)

    def test_the_frame_clock_takes_off_the_stamps_processing_time(self):
        # the trace stamps each frame at its end, 0-8 ms after its start: read on the stamp, A's own drawing
        # would jump; on the frame clock it measures as the recording does (above)
        frames = trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0))
        write_trace(self.dir / 'trace', frames)
        A, B, segments = rm.from_trace(self.dir / 'trace')
        self.assertEqual(A['t'], [t + 1000.0 for _, t, _, _ in frames])

    def test_an_observer_below_40_fps_keeps_its_steady_motion(self):
        frames = [f for f in trajectory(hitch=(0, 0)) if f[0] % 2 == 0]  # 32 fps: every frame over 25 ms
        write_recording(self.dir / 'custom__run.jsonl', frames)
        (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
        self.assertGreater(m['steady_s'], 2.0)
        self.assertEqual(m['b_hitch_frames'], 0.0)

    def test_percentile_indexes_the_sorted_values_as_the_rig(self):
        values = list(range(20, 0, -1))
        self.assertEqual([rm.percentile(values, p) for p in (0, 50, 95, 99, 100)], [1, 11, 20, 20, 20])
        self.assertTrue(math.isnan(rm.percentile([], 50)))

    def test_recordings_where_the_former_analyzers_disagreed(self):
        # The same clean near case in two layers. On the self replica (night recording, trimmed) the
        # self-replica table measured E P95 3.5 cm at the playhead and Δv P99 0.86 m/s over every frame; the
        # live analysis of a headless pair 15.6 cm at one lag and 0.43 m/s on steady motion. One definition (the
        # lag fitted finer than the 1/60 s grid, where it read 267 and 217 ms):
        want = {
            'live-clean': {'lag_ms': 260, 'pos_p95_cm': 15.6, 'dv_p99_steady': 0.43, 'jumps04_pm': 50.35,
                           'back_pm': 10.89, 'stop_over_max_cm': 0.0, 'hole300_pm': 0.0, 'extrap_moving': 0.0,
                           'delay_p50_ms': 219, 'stops': 2, 'dv_p50_steady': 0.032, 'dv_p95_steady': 0.33,
                           'dv_after_stop_s': 5.9, 'dv_straight_s': 1.3, 'dv_after_turn_s': 0.0},
            # the reverse scenario's tail lies after its reversals
            'clean__reverse.jsonl.gz': {'lag_ms': 213, 'pos_p95_cm': 7.0, 'dv_p99_steady': 0.37,
                                        'jumps04_pm': 0.0, 'back_pm': 25.27, 'stop_over_max_cm': 2.6,
                                        'hole300_pm': 0.0, 'extrap_moving': 0.016, 'delay_p50_ms': 214,
                                        'stops': 2, 'dv_p50_steady': 0.027, 'dv_p95_steady': 0.27,
                                        'dv_p99_after_turn': 0.38, 'dv_p99_after_stop': 0.17,
                                        'dv_after_turn_s': 2.9, 'dv_after_stop_s': 1.1, 'dv_straight_s': 0.0},
        }
        for name, numbers in want.items():
            with self.subTest(name=name):
                (_, samples), = rm.load(FIXTURES / name)
                (_, m), = rm.measure(samples)
                self.assertEqual({k: m[k] for k in numbers}, numbers)

    def test_a_straight_back_step_counts_from_1_cm(self):
        # B steps back once in the middle of A's straight jog east (4 m/s): its delay grows there by a frame
        # and `size` / 4 m/s. The self replica draws such runs of 0.1-0.5 cm where no headed observer does
        for size, counted in ((0.005, False), (0.009, False), (0.011, True), (0.05, True)):
            with self.subTest(size=size):
                dd = 1 / FPS + size / 4.0
                frames = []
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0), wobble=0.0):
                    if b and t >= 3.0:
                        b = {**b, 'pos': player(t - 0.2 - dd)}
                    frames.append((k, t, a, b))
                write_recording(self.dir / 'custom__run.jsonl', frames)
                (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
                self.assertGreater(m['back_pm'], 0)
                self.assertAlmostEqual(m['back_straight_max_cm'], 100 * size, delta=0.05)
                self.assertEqual(m['back_straight_pm'] > 0, counted, m)

    def test_a_stop_overshoot_counts_from_as_farthest_point(self):
        # after its jog east A stops at 4.5 s and slides back 6 cm over 0.32 s (down a slope, under 0.2 m/s), and B
        # draws A 0.2 s late: B's drawing of A's own slide is no overshoot. A B that runs 10 cm past A's
        # farthest point overshoots by those 10 cm, not by 16 from where A comes to rest
        def slide(t):
            x, z = player(t)
            return x - 0.06 * min(max(t - 4.5, 0.0) / 0.32, 1.0), z

        def bump(t):
            return 0.10 * math.sin(math.pi * (t - 4.5) / 0.3) if 4.5 <= t < 4.8 else 0.0

        for name, past, want in (('replica', lambda t: slide(t), 0.0),
                                 ('overshoot', lambda t: (player(t)[0] + bump(t), player(t)[1]), 10.0)):
            with self.subTest(name=name):
                frames = [(k, t, slide(t), b and {**b, 'pos': past(t - 0.2)})
                          for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0), wobble=0.0)]
                write_recording(self.dir / 'custom__run.jsonl', frames)
                (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
                self.assertEqual(m['stops'], 2)
                self.assertAlmostEqual(m['stop_over_max_cm'], want, delta=0.3)

    def test_the_lag_is_fitted_finer_than_a_frame(self):
        # B draws A a fixed delay late: on the 1/60 s grid alone each of these measured 200 or 217 ms
        for delay in (0.2, 0.203, 0.205, 0.2083, 0.211, 0.214):
            with self.subTest(delay=delay):
                frames = [(k, t, a, b and {**b, 'pos': player(t - delay)})
                          for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0), wobble=0.0)]
                write_recording(self.dir / 'custom__run.jsonl', frames)
                (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
                self.assertAlmostEqual(m['lag_ms'], 1000 * delay, delta=1.0)

    def test_velocity_change_p50_and_p95_stand_beside_p99(self):
        write_recording(self.dir / 'custom__run.jsonl', trajectory(hitch=(0, 0)))
        (_, raw), = rm.measure_raw(rm.from_recording(self.dir / 'custom__run.jsonl'))
        m = rm.summarize(raw)
        self.assertEqual((m['dv_p50_steady'], m['dv_p95_steady'], m['dv_p99_steady']),
                         (round(rm.percentile(raw['dvs'], 50), 3), round(rm.percentile(raw['dvs'], 95), 2),
                          round(rm.percentile(raw['dvs'], 99), 2)))
        self.assertLess(m['dv_p50_steady'], m['dv_p95_steady'])
        self.assertLessEqual(m['dv_p95_steady'], m['dv_p99_steady'])
        fields = rm.FIELDS
        self.assertEqual(fields[fields.index('dv_p50_steady'):fields.index('dv_p99_steady') + 1],
                         ['dv_p50_steady', 'dv_p95_steady', 'dv_p99_steady'])
        c = rm.cell([raw, raw])
        self.assertEqual(c['dv_p95_steady'], m['dv_p95_steady'])
        self.assertEqual(c['dv_p95_steady_med'], m['dv_p95_steady'])

    def test_velocity_changes_split_by_what_the_sender_did_last(self):
        # A stands 2 s, runs east at 6 m/s for 6 s, reverses (below 0.5 m/s for under a frame), runs west for
        # 6 s and stands. B draws A 0.2 s late, wobbling 3 cm sideways over 1 s of A's motion: 1-2 s after its
        # start (after a stop), 4-5 s after it (straight, 3 s past the start) or 1-2 s after the reversal
        # (after a turn). Each wobble shows in its own part only
        legs = ((2.0, 0.0, 0.0), (6.0, 6.0, 0.0), (6.0, -6.0, 0.0), (2.0, 0.0, 0.0))

        def shuttle(t):
            x = z = start = 0.0
            for secs, vx, vz in legs:
                d = min(max(t - start, 0.0), secs)
                x, z, start = x + vx * d, z + vz * d, start + secs
            return x, z

        for part, lo in (('after_stop', 3.0), ('straight', 6.0), ('after_turn', 9.0)):
            with self.subTest(part=part):
                frames = []
                for k in range(int(16.0 * FPS)):
                    t = k / FPS
                    tau = t - 0.2
                    bx, bz = shuttle(tau)
                    if lo <= tau < lo + 1.0:
                        bz += 0.03 * math.sin(2 * math.pi * 3 * (tau - lo))
                    b = {'pos': (bx, bz), 'extrap': False, 'corr': 0.0} if t >= 0.25 else None
                    frames.append((k, t, shuttle(t), b))
                write_recording(self.dir / 'custom__run.jsonl', frames)
                (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
                for other in rm.PARTS:
                    self.assertGreater(m[f'dv_{other}_s'], 1.0, (other, m))
                    if other == part:
                        self.assertGreater(m[f'dv_p99_{other}'], 0.5, (other, m))
                    else:
                        self.assertLess(m[f'dv_p99_{other}'], 0.05, (other, m))
                self.assertGreater(m['dv_p99_steady'], 0.5)
                # every point of steady motion falls in one part here: the window sees A stand first
                self.assertAlmostEqual(sum(m[f'dv_{p}_s'] for p in rm.PARTS), m['steady_s'], delta=0.15)

    def test_a_cell_pools_the_runs_values_and_seconds(self):
        # two quiet runs and one wobbling 10 cm: each run's own percentile and rate is the quiet runs', the
        # median of the runs' too, but over all the runs' points and minutes the wobbling run shows
        raws = []
        for i, wobble in enumerate((0.01, 0.01, 0.10)):
            write_recording(self.dir / f'custom__{i}.jsonl', trajectory(hitch=(0, 0), wobble=wobble))
            (_, raw), = rm.measure_raw(rm.from_recording(self.dir / f'custom__{i}.jsonl'))
            raws.append(raw)
        runs = [rm.summarize(r) for r in raws]
        c = rm.cell(raws)
        self.assertEqual(c['n'], 3)
        self.assertEqual(runs[0]['jumps04_pm'], 0.0)
        self.assertGreater(runs[2]['jumps04_pm'], 30)
        self.assertEqual(c['jumps04_pm_med'], 0.0)
        steady = sum(r['steady_s'] for r in raws)
        self.assertEqual(c['jumps04_pm'], round(sum(r['jumps'] for r in raws) / (steady / 60), 2))
        self.assertGreater(c['jumps04_pm'], 10)
        self.assertEqual(c['pos_p95_cm_med'], runs[1]['pos_p95_cm'])
        every = [e for r in raws for e in r['errs']]
        self.assertEqual(c['pos_p95_cm'], round(100 * rm.percentile(every, 95), 1))
        self.assertGreater(c['pos_p95_cm'], 2 * c['pos_p95_cm_med'])
        self.assertEqual(c['dv_p99_steady'], round(rm.percentile([d for r in raws for d in r['dvs']], 99), 2))
        self.assertEqual(c['dv_p99_after_stop'],
                         round(rm.percentile([d for r in raws for d in r['dvs_after_stop']], 99), 2))
        self.assertGreater(c['dv_p99_steady'], c['dv_p99_steady_med'])
        self.assertEqual(c['lag_ms'], 200)
        self.assertEqual(c['stop_over_share20'], 0.0)
        self.assertEqual(rm.summarize(rm.pool(raws[:1])), runs[0])

    def test_a_cell_records_each_runs_share_of_frames_over_20_ms(self):
        # one run at 64 fps, one with five frames of 21.5 ms: the hitch rule (25 ms) keeps them all, and the
        # covariate counts the five
        raws = []
        for i, slow in enumerate(((), (130, 260, 390, 520, 650))):
            frames = [(k, t + (0.0215 - 1 / FPS if k in slow else 0.0), a, b)
                      for k, t, a, b in trajectory(hitch=(0, 0))]
            write_recording(self.dir / f'custom__{i}.jsonl', frames)
            (_, raw), = rm.measure_raw(rm.from_recording(self.dir / f'custom__{i}.jsonl'))
            raws.append(raw)
        runs = [rm.summarize(r) for r in raws]
        self.assertEqual([r['b_hitch_frames'] for r in runs], [0.0, 0.0])
        self.assertEqual(runs[0]['b_frames20'], 0.0)
        self.assertEqual(runs[1]['b_frames20'], round(5 / raws[1]['frames'], 3))
        c = rm.cell(raws)
        self.assertEqual(c['b_frames20_runs'], [r['b_frames20'] for r in runs])
        self.assertEqual(c['b_frames20'], round(5 / (raws[0]['frames'] + raws[1]['frames']), 3))

    def test_the_far_band_reads_the_delta_interval_and_the_older_far_tier_flag_alike(self):
        # A enters the far band at 5 s and leaves it at 8 s. A newer build records the measured delta interval,
        # unmeasured for its first second; an older one its far tier flag. Each format gives the same band.
        frames = trajectory()

        def far(t):
            return 5.0 <= t < 8.0

        def interval(t):
            return None if t < 1.0 else 0.2 if far(t) else 0.1

        write_recording(self.dir / 'interval.jsonl', frames, lambda t: {'interval': interval(t)})
        write_recording(self.dir / 'far-tier.jsonl', frames, lambda t: {'farTier': None if t < 1.0 else far(t)})
        write_trace(self.dir / 'trace-interval', frames, lambda t: -1.0 if t < 1.0 else interval(t))
        write_trace(self.dir / 'trace-far-tier', frames, lambda t: -1 if t < 1.0 else int(far(t)))
        rows = [rm.measure(rm.from_recording(self.dir / 'interval.jsonl'))[0][1],
                rm.measure(rm.from_recording(self.dir / 'far-tier.jsonl'))[0][1],
                rm.measure(rm.from_trace(self.dir / 'trace-interval'))[0][1],
                rm.measure(rm.from_trace(self.dir / 'trace-far-tier'))[0][1]]
        for row in rows[1:]:
            self.assertEqual(row, rows[0])
        self.assertGreater(rows[0]['far_share'], 0.2)
        self.assertLess(rows[0]['far_share'], 0.5)
        self.assertGreater(rows[0]['tier_pm'], 0)

    def test_a_delta_interval_above_170_ms_is_the_far_band(self):
        self.assertEqual([rm.far_band(v) for v in (None, -1.0, 0.1, 0.15, 0.17, 0.171, 0.2, 0.4)],
                         [-1, -1, 0, 0, 0, 1, 1, 1])
        self.assertEqual([rm.band_flag(v) for v in (-1, 0, 1, True, False, -1.0, 0.1, 0.2, None, 'x')],
                         [-1, 0, 1, 1, 0, -1, 0, 1, -1, -1])

    def test_the_command_line_writes_a_row_per_window(self):
        out = self.dir / 'm.csv'
        # the fixture dir also holds the rig's dumps; the dir given here holds one recording
        recordings = self.dir / 'recordings'
        recordings.mkdir()
        shutil.copy(FIXTURES / 'clean__reverse.jsonl.gz', recordings)
        code = run_main([str(FIXTURES / 'live-clean'), str(recordings), '--csv', str(out)])
        self.assertEqual(code, 0)
        lines = out.read_text(encoding='utf-8').splitlines()
        self.assertEqual(lines[0].split(',')[:4], ['input', 'segment', 'secs', 'lag_ms'])
        self.assertEqual(len(lines), 3)  # the trace's segment and the dir's one recording


def a_cell(**values):
    """A synthetic cell: MIN_RUNS runs on each side unless `n` says otherwise."""
    return {'n': rm.MIN_RUNS, **values}


class AgreeTest(unittest.TestCase):
    """The threshold table, each metric at its tolerance and just past it: (metric, case, headed value, the
    tolerance the reference's run-to-run spread allows there)."""
    TABLE = [
        ('dv_p99_steady', None, 1.0, 1.4), ('dv_p99_steady', None, 6.0, 1.8),
        ('jumps04_pm', None, 20.0, 8.0), ('jumps04_pm', None, 100.0, 20.0),
        ('pos_p95_cm', None, 8.0, 4.0), ('pos_p95_cm', None, 18.0, 6.3),
        ('pos_p50_cm', None, 2.0, 0.6), ('pos_p50_cm', None, 10.0, 2.0),
        ('hole300_pm', None, 2.0, 2.5), ('hole300_pm', None, 10.0, 4.5),
        ('hole300_pm', 'n3', 4.0, 4.0), ('hole300_pm', 'n3', 10.0, 7.0),
        ('hole_max_ms_med', None, 100.0, 80.0), ('hole_max_ms_med', None, 400.0, 180.0),
        ('stop_over_max_cm_med', None, 3.0, 4.0), ('stop_over_max_cm_med', None, 10.0, 5.0),
        ('stop_over_share20', None, 0.25, 0.50), ('stop_over_share20', None, 0.0, 0.50),
        ('back_pm', None, 6.0, 5.0), ('back_pm', None, 20.0, 10.0),
        ('back_straight_pm', None, 0.0, 1.0), ('back_straight_pm', 'j30-up-far', 2.6, 1.3),
        ('dv_p99_steady', 'wifi-spike', 6.0, 2.7), ('dv_p99_steady', 'dl-burst', 6.0, 2.7),
        ('dv_p99_steady', 'n3', 6.0, 1.8), ('dv_p99_steady', 'mobile-4g-both', 6.0, 1.8),
        ('corr025_pm', None, 2.0, 2.5), ('corr025_pm', None, 10.0, 3.0), ('corr025_pm', 'n3', 10.0, 5.0),
        ('tier_pm', 'j30-up-far', 10.0, 4.0), ('tier_pm', 'j30-up-far', 20.0, 7.0),
        ('resyncs', None, 1.0, 2.0), ('resyncs', None, 30.0, 9.0),
    ]
    RUNS = {r.metric: r.runs for r in rm.AGREE}

    def check(self, metric, case, headed, layer, ok, shift=0.0, n=None, layer_name=None):
        n = n or self.RUNS[metric]
        r = rm.agree(a_cell(n=n, **{metric: layer}), a_cell(n=n, **{metric: headed}), case, shift,
                     layer_name=layer_name)[metric]
        self.assertEqual(r['ok'], ok, (metric, case, headed, layer, r))
        return r

    def test_each_metric_passes_at_its_threshold_and_fails_just_past_it(self):
        for metric, case, headed, tol in self.TABLE:
            with self.subTest(metric=metric, case=case, headed=headed):
                r = self.check(metric, case, headed, headed + tol, True)
                self.assertAlmostEqual(r['tol'], tol)
                self.assertAlmostEqual(r['margin'], 0.0)
                past = tol * 0.01 + 0.001
                self.assertLess(self.check(metric, case, headed, headed + tol + past, False)['margin'], 0)
                self.check(metric, case, headed, headed - tol - past, False)

    def test_headless_jumps_on_n3_and_dl_burst_allow_35_percent(self):
        # headless observers draw fewer slow frames, so their jumps run lower on lossy links with little jitter
        past = 0.36
        for case in ('n3', 'dl-burst'):
            with self.subTest(case=case):
                r = self.check('jumps04_pm', case, 100.0, 135.0, True, layer_name='headless')
                self.assertAlmostEqual(r['margin'], 0.0)
                self.check('jumps04_pm', case, 100.0, 65.0, True, layer_name='headless')
                self.check('jumps04_pm', case, 100.0, 65.0 - past, False, layer_name='headless')
                self.check('jumps04_pm', case, 100.0, 135.0 + past, False, layer_name='headless')
                self.check('jumps04_pm', case, 20.0, 28.0, True, layer_name='headless')
                self.check('jumps04_pm', case, 20.0, 28.0 + past, False, layer_name='headless')
                # a model layer keeps 20 % there
                self.check('jumps04_pm', case, 100.0, 120.0, True, layer_name='rig')
                self.check('jumps04_pm', case, 100.0, 120.0 + past, False, layer_name='rig')
                self.check('jumps04_pm', case, 100.0, 120.0 + past, False)
        for case in ('clean', 'j30-both', 'mobile-4g-both'):
            with self.subTest(case=case):
                self.check('jumps04_pm', case, 100.0, 120.0 + past, False, layer_name='headless')

    def test_a_headed_zero_asks_for_zero(self):
        self.check('hole300_pm', None, 0.0, 0.0, True)
        self.check('hole300_pm', None, 0.0, 0.01, False)

    def test_straight_back_steps_and_lossy_velocity_changes_on_measured_cells(self):
        # (metric, case, headed, layer, agrees): cells of the production reference against headed, self-replica
        # and rig layers. A cell holds 0-3 straight back-step runs, so a headed 0 or 0.69 a minute agrees with a
        # layer's 0.46 or 0; the self replica's 1.73 over 3.5 minutes stays out. On wifi-spike and dl-burst the
        # pooled P99 of a few loss episodes spreads by up to half of itself; on n3 and mobile-4g-both it does not
        for metric, case, headed, layer, ok in (
                ('back_straight_pm', 'n3', 0.0, 0.46, True), ('back_straight_pm', 'dl-burst', 0.0, 0.92, True),
                ('back_straight_pm', 'wifi-spike', 0.69, 0.0, True), ('back_straight_pm', 'n3', 0.0, 1.73, False),
                ('dv_p99_steady', 'wifi-spike', 4.95, 2.93, True), ('dv_p99_steady', 'wifi-spike', 4.95, 2.58, False),
                ('dv_p99_steady', 'dl-burst', 7.80, 5.39, True), ('dv_p99_steady', 'n3', 9.40, 6.68, True),
                ('dv_p99_steady', 'mobile-4g-both', 7.21, 9.91, False), ('dv_p99_steady', 'clean', 4.95, 2.93, False)):
            with self.subTest(metric=metric, case=case, layer=layer):
                self.check(metric, case, headed, layer, ok)

    def test_one_run_overshooting_a_stop_agrees_with_a_headed_none(self):
        # five runs' share moves in steps of 0.2: one run in ten past 20 cm against none in five is noise
        self.check('stop_over_share20', None, 0.0, 0.1, True)
        self.check('stop_over_share20', 'dl-burst', 0.0, 0.4, True)
        self.check('stop_over_share20', None, 0.0, 0.6, False)

    def test_the_lag_agrees_after_the_layers_constant_shift(self):
        self.check('lag_ms_med', None, 217.0, 217.0 + 50 + 17, True, shift=50.0)
        self.check('lag_ms_med', None, 217.0, 217.0 + 50 + 18, False, shift=50.0)
        self.check('lag_ms_med', None, 217.0, 217.0 + 50 - 18, False, shift=50.0)
        self.check('lag_ms_med', None, 217.0, 267.0, False)
        pairs = [(a_cell(lag_ms_med=h + d), a_cell(lag_ms_med=h)) for h, d in ((217, 50), (283, 33), (317, 50))]
        self.assertEqual(rm.lag_shift(pairs), 50)

    def test_a_binary_outcome_agrees_only_exactly(self):
        self.check('disconnect_share', None, 1.0, 1.0, True)
        self.check('disconnect_share', None, 1.0, 0.8, False)

    def test_diagnostics_few_runs_and_missing_values_never_decide(self):
        r = self.check('pos_p95_cm', 'mobile-4g-both', 50.0, 200.0, None)
        self.assertEqual(r['why'], 'diagnostic')
        self.assertLess(r['margin'], 0)
        self.assertEqual(self.check('back_max_cm_med', None, 30.0, 300.0, None)['why'], 'diagnostic')
        for metric, case in (('pos_p95_cm', 'dl-burst'), ('pos_p95_cm', 'n3'), ('pos_p95_cm', 'j30-up-far'),
                             ('stop_over_max_cm_med', 'n3'), ('stop_over_max_cm_med', 'mobile-4g-both')):
            with self.subTest(metric=metric, case=case):
                self.assertEqual(self.check(metric, case, 10.0, 100.0, None)['why'], 'diagnostic')
        r = self.check('hole_max_ms_med', None, 300.0, 607.0, None, n=rm.MIN_RUNS)
        self.assertEqual(r['why'], 'n<10: would fail')
        self.check('hole_max_ms_med', None, 300.0, 607.0, False, n=10)
        r = rm.agree({'n': rm.MIN_RUNS - 1, 'jumps04_pm': 100.0}, a_cell(jumps04_pm=20.0))['jumps04_pm']
        self.assertIsNone(r['ok'])
        self.assertEqual(r['why'], f'n<{rm.MIN_RUNS}: would fail')
        r = rm.agree(a_cell(), a_cell(jumps04_pm=20.0))['jumps04_pm']
        self.assertEqual((r['ok'], r['why']), (None, 'missing'))


def run_main(argv):
    import contextlib
    import io
    import sys
    saved = sys.argv
    sys.argv = ['replication_metrics.py', *argv]
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            return rm.main()
    finally:
        sys.argv = saved


if __name__ == '__main__':
    unittest.main()
