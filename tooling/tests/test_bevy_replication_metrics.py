"""The replication metrics: one set of definitions for every test layer, read alike from a live trace and a
self-replica recording, pinned on recordings where the layers' former analyzers disagreed."""
import contextlib
import gzip
import importlib.util
import io
import json
import math
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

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


def write_recording(path, frames, band=lambda t: {'farTier': False}, clock=None, delay=0.2):
    """The same trajectory as one self-replica recording, on the frame start clock 1000 s on. `band(t)` is the
    ghost's `interval` or, in older recordings, its `farTier`; `clock`, the header's; `delay`, its `d`, s, none when None."""
    lines = [{'type': 'header', 'format': 'dcl-self-replica/2', 'net': {'profile': 'custom'}, 'clock': clock}]
    for (k, t, (ax, az), g), dt in zip(frames, dts(frames)):
        frame = {'type': 'frame', 'i': k, 't': t + 1000.0, 'dt': dt, 'ghost': None,
                 'player': {'pos': [ax, 0.0, az], 'yaw': 0.0, 'grounded': True}}
        if g:
            frame['ghost'] = {'pos': [g['pos'][0], 0.0, g['pos'][1]],
                              'play': {**({} if delay is None else {'d': delay}), 'extrapolating': g['extrap'], **band(t),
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

    def test_one_late_frame_alone_in_the_last_two_seconds_tilts_no_clock(self):
        # the trace's last frame opens a 2 s of its own and is stamped 60 ms late: a line through it put the
        # observer's frames up to 16 ms early by the end, so the lag measured 184 ms
        frames = trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0))[:12 * FPS + 1]
        write_trace(self.dir / 'trace', frames)
        path = self.dir / 'trace/b.jsonl'
        rows = [json.loads(x) for x in path.read_text(encoding='utf-8').splitlines()]
        rows[-1]['w'] += 60.0
        write_jsonl(path, rows)
        (_, m), = rm.measure(rm.from_trace(self.dir / 'trace'))
        self.assertAlmostEqual(m['lag_ms'], 200, delta=1)
        self.assertLess(m['pos_p95_cm'], 3.1)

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
            'live-clean': {'lag_ms': 260, 'pos_p95_cm': 10.6, 'dv_p99_steady': 0.43, 'jumps04_pm': 50.35,
                           'back_pm': 10.89, 'stop_over_max_cm': 0.0, 'hole300_pm': 0.0, 'extrap_moving': 0.0,
                           'delay_p50_ms': 219, 'stops': 2, 'dv_p50_steady': 0.032, 'dv_p95_steady': 0.33,
                           'dv_after_stop_s': 5.9, 'dv_straight_s': 1.3, 'dv_after_turn_s': 0.0},
            # the reverse scenario's tail lies after its reversals
            'clean__reverse.jsonl.gz': {'lag_ms': 213, 'pos_p95_cm': 5.5, 'dv_p99_steady': 0.37,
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

    def test_separate_straight_back_steps_do_not_add_up_to_1_cm(self):
        # two steps back of 6 mm a second apart in A's jog east, B drawn forwards between them
        dd = 1 / FPS + 0.006 / 4.0
        frames = [(k, t, a, b and {**b, 'pos': player(t - 0.2 - dd * ((t >= 2.8) + (t >= 3.8)))})
                  for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0), wobble=0.0)]
        write_recording(self.dir / 'custom__run.jsonl', frames)
        (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
        self.assertAlmostEqual(m['back_straight_max_cm'], 0.6, delta=0.05)
        self.assertEqual(m['back_straight_pm'], 0.0)

    def test_a_steady_ride_has_its_straight_back_steps_on_either_side_of_the_running_speed(self):
        # A jogs onto a platform and rides it straight on at about 1 m/s, where a player stands a little nearer its
        # middle in one run than in another; B draws A 0.2 s late and steps back 2 cm once in the ride
        def ride(speed):
            def at(t):
                return 4.0 * min(max(t - 1.5, 0.0), 0.5) + speed * min(max(t - 2.0, 0.0), 10.0), 0.0

            late = 1 / FPS + 0.02 / speed
            frames = [(k, k / FPS, at(k / FPS),
                       {'pos': at(k / FPS - 0.2 - (late if k / FPS >= 7.0 else 0.0)), 'extrap': False, 'corr': 0.0}
                       if k / FPS >= 0.25 else None) for k in range(14 * FPS)]
            path = self.dir / f'custom__{speed}.jsonl'
            write_recording(path, frames)
            (_, m), = rm.measure(rm.from_recording(path))
            return m

        slowest, slow, fast = ride(0.6), ride(0.96), ride(1.04)
        for m in (slowest, slow, fast):
            self.assertAlmostEqual(m['back_straight_max_cm'], 2.0, delta=0.1)
            self.assertAlmostEqual(m['back_straight_pm'], 60 / 9.2, delta=0.4)  # one in the ride less 0.4 s each way
        self.assertAlmostEqual(slow['back_straight_pm'], fast['back_straight_pm'], delta=0.1)
        # back steps in all are still those of A running
        self.assertEqual((slow['back_pm'], fast['back_pm'] > 0), (0.0, True))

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

    def test_a_stop_read_past_the_windows_end_at_the_lag_is_cut(self):
        # A stops at 9 s and the recording stands 2.2 s on; drawn 0.7 s late, B's 0.3-0.8 s after the stop would be read
        # past the window's end, so the stop is cut rather than read over what is left
        def x(t):
            return 4.0 * min(max(t - 2.0, 0.0), 7.0)

        write_recording(self.dir / 'custom__run.jsonl', [
            (k, k / FPS, (x(k / FPS), 0.0), {'pos': (x(k / FPS - 0.7), 0.0), 'extrap': False, 'corr': 0.0})
            for k in range(int(11.2 * FPS))], delay=0.7)
        (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
        self.assertAlmostEqual(m['lag_ms'], 700, delta=2)
        self.assertEqual((m['stops'], m['stops_cut']), (0, 1))

    def test_a_stop_the_sender_leaves_within_its_reading_reads_no_restart_drawn_early(self):
        # A runs 8 m/s, stands 0.6 s and runs on; B draws it 0.2 s late until the stop and 20 or 40 ms less late after
        # it, so B starts again that much early: no overshoot of a stop B drew exactly
        def x(t):
            return 8.0 * (min(max(t - 2.0, 0.0), 3.0) + min(max(t - 5.6, 0.0), 3.0))

        for drop in (0.02, 0.04):
            with self.subTest(drop=drop):
                write_recording(self.dir / 'custom__run.jsonl', [
                    (k, k / FPS, (x(k / FPS), 0.0),
                     {'pos': (x(k / FPS - (0.2 if k / FPS < 5.2 else 0.2 - drop)), 0.0), 'extrap': False, 'corr': 0.0})
                    for k in range(12 * FPS)])
                (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
                self.assertGreaterEqual(m['stops'], 1)
                self.assertEqual(m['stop_over_max_cm'], 0.0)

    def test_the_lag_is_fitted_finer_than_a_frame(self):
        # B draws A a fixed delay late: on the 1/60 s grid alone each of these measured 200 or 217 ms
        for delay in (0.2, 0.203, 0.205, 0.2083, 0.211, 0.214):
            with self.subTest(delay=delay):
                frames = [(k, t, a, b and {**b, 'pos': player(t - delay)})
                          for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0), wobble=0.0)]
                write_recording(self.dir / 'custom__run.jsonl', frames)
                (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
                self.assertAlmostEqual(m['lag_ms'], 1000 * delay, delta=1.0)
                # and it draws A on its path but where A starts, stops or turns within a frame: read at the grid
                # step beside the lag, the position was up to 5 cm off at the median
                self.assertLess(m['pos_p50_cm'], 0.7)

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

    def test_a_start_is_measured_apart_from_the_steady_part(self):
        def measured(name, secs, shaky=0.0, late=0.0):
            """The metrics of `secs` s of a jog there and back every 8 s, drawn 0.2 s late; `late` s more over the first
            6 s and with a 3 Hz wobble before `shaky`."""
            def at(t):
                u = max(t, 0.0) % 8.0
                return 6.0 * (u if u < 4.0 else 8.0 - u), 0.0
            rows = []
            for k in range(int(secs * FPS)):
                t = k / FPS
                x, _ = at(t - 0.2 - (late if t < 6.0 else 0.0))
                wobble = 0.15 * math.sin(2 * math.pi * 3 * t) if t < shaky else 0.0
                rows.append((k, t, at(t), {'pos': (x, wobble), 'extrap': False, 'corr': 0.0}))
            write_recording(self.dir / f'{name}.jsonl', rows)
            (_, m), = rm.measure(rm.from_recording(self.dir / f'{name}.jsonl'))
            return m

        smooth = measured('smooth', 58)
        self.assertEqual((smooth['window_s'], smooth['secs']), (56.0, 31.0))
        # what the start alone does shows in its own metrics and in no steady one
        shaky, late = measured('shaky', 58, shaky=25.0), measured('late', 58, late=0.05)
        for name, m in (('shaky', shaky), ('late', late)):
            for field in ('lag_ms', 'pos_p50_cm', 'pos_p95_cm', 'dv_p99_steady', 'jumps04_pm', 'back_pm'):
                self.assertEqual(m[field], smooth[field], (name, field))
        self.assertEqual((smooth['start_jumps04_pm'], smooth['jumps04_pm']), (0.0, 0.0))
        self.assertGreater(shaky['start_jumps04_pm'], 100)
        self.assertGreater(shaky['start_dv_p99_steady'], 1.0)
        self.assertAlmostEqual(late['start_pos_p95_cm'], 30, delta=2)  # 0.05 s at 6 m/s
        # a window from 30 s that has no start leaves out of its position what the case before left: 0.05 s at 6 m/s
        self.assertEqual(measured('settling', 42, late=0.05)['pos_p95_cm'], measured('settled', 42)['pos_p95_cm'])
        self.assertAlmostEqual(measured('brief', 24, late=0.05)['pos_p95_cm'], 30, delta=2)
        # a window too short to spare its start is measured whole, with no start
        short = measured('short', 40, shaky=25.0)
        self.assertEqual((short['secs'], short['window_s']), (38.0, 38.0))
        self.assertGreater(short['jumps04_pm'], 50)
        self.assertTrue(all(math.isnan(short[f'start_{f}']) for f in rm.START))

    def test_a_cell_pools_the_starts_of_the_runs_that_have_one(self):
        def raw(jumps, start):
            zeros = {k: [] for k in rm.LISTS} | dict.fromkeys(rm.MAXES, 0.0)
            keys = ('runs', 'secs', 'window_s', 'whole_s', 'undrawn_s', 'jumps', 'steady_s', 'hitch_s', 'back_n', 'run_s',
                    'back_straight_n', 'straight_s', 'back_stop_n', 'back_turn_n', 'a_run_s', 'ex_n', 'mov_n', 'corr_n',
                    'b_s', 'far_n', 'far_on', 'tier_flips', 'tier_s', 'frames', 'frame_s', 'hitch_frames',
                    'slow20_frames', 'stops_cut')
            return {**zeros, **dict.fromkeys(keys, 0), 'runs': 1, 'secs': 30.0, 'steady_s': 30.0, 'jumps': jumps,
                    'whole_s': 30.0, 'fresh': True, 'start': start}

        c = rm.cell([raw(1, raw(10, None)), raw(3, raw(20, None)), raw(2, None)])
        self.assertEqual((c['jumps04_pm'], c['start_jumps04_pm'], c['start_jumps04_pm_med']), (4.0, 30.0, 30.0))
        self.assertEqual((c['runs_with']['jumps04_pm'], c['runs_with']['start_jumps04_pm'], c['fresh']), (3, 2, 3))

    def test_a_time_undrawn_is_left_out_and_reported(self):
        whole = trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0))
        gone = [(k, t, a, None if 2.5 < t < 3.5 else b) for k, t, a, b in whole]
        seen = []
        for name, frames in (('whole', whole), ('gone', gone)):
            write_trace(self.dir / name, frames)
            write_recording(self.dir / f'{name}.jsonl', frames)
            (_, live), = rm.measure(rm.from_trace(self.dir / name))
            (_, m), = rm.measure(rm.from_recording(self.dir / f'{name}.jsonl'))
            self.assertEqual(live, m)
            seen.append(m)
        self.assertEqual(seen[0]['undrawn_share'], 0.0)
        self.assertAlmostEqual(seen[1]['undrawn_share'] * seen[1]['secs'], 1.0, delta=0.05)
        # A ran straight on through that second and the 0.2 s a velocity change reaches back after it
        self.assertAlmostEqual(seen[0]['steady_s'] - seen[1]['steady_s'], 1.2, delta=0.05)

    def test_tier_changes_count_over_the_time_drawn(self):
        # A's band flips every 0.5 s; the observer draws nothing for 3 s, in which it sees no flip
        def band(t):
            return {'interval': 0.2 if int(2 * t) % 2 else 0.1}

        whole = trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0))
        rates = []
        for name, frames in (('whole', whole), ('gone', [(k, t, a, None if 4.0 < t < 7.0 else b) for k, t, a, b in whole])):
            write_recording(self.dir / f'{name}.jsonl', frames, band=band)
            (_, m), = rm.measure(rm.from_recording(self.dir / f'{name}.jsonl'))
            rates.append(m['tier_pm'])
        self.assertAlmostEqual(rates[0], 120, delta=6)
        self.assertAlmostEqual(rates[1], rates[0], delta=0.1 * rates[0])

    def test_a_player_drawn_late_or_never_again_is_undrawn_until_the_recording_ends(self):
        def share(name, drawn):
            frames = [(k, t, a, b if drawn(t) else None) for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))]
            write_trace(self.dir / name, frames)
            write_recording(self.dir / f'{name}.jsonl', frames)
            write_pair(self.dir / f'{name}-pair', frames)
            shares = []
            for path in (name, f'{name}.jsonl', f'{name}-pair'):
                (_, samples), = rm.load(self.dir / path)
                (_, m), = rm.measure(samples)
                shares.append(m['undrawn_share'] * m['secs'])
            return shares

        # the recording lasts 12.5 s and the window ends 1 s before that; joining may take 5 s, the window 1 s more
        for name, drawn, secs in (('gone', lambda t: t < 7.5, 4.0), ('late', lambda t: t >= 8.0, 2.0),
                                  ('joining', lambda t: t >= 3.0, 0.0)):
            for got in share(name, drawn):
                self.assertAlmostEqual(got, secs, delta=0.05, msg=name)

    def test_a_hole_that_begins_as_the_player_starts_keeps_its_length(self):
        for start in (3.17, 3.2, 3.22):  # A, seen 0.2 s late, starts at 1.5 s and again at 6 s + 0.2 s
            write_recording(self.dir / 'custom__run.jsonl',
                            trajectory(hitch=(0, 0), extrap=(start + 3.0, start + 3.5)))
            (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
            self.assertAlmostEqual(m['hole_max_ms'], 480, delta=50, msg=str(start))

    def test_a_stall_as_the_player_runs_again_after_a_stand_is_a_hole(self):
        # B, past the newest state through A's stand (A stops at 4.5 s, seen at 4.7 s), gets no state as A runs again
        # at 6 s + 0.2 s: the stall reads as long as one that begins mid-run, and from 0.75 s on it is a hold
        def hole(extrap):
            write_recording(self.dir / 'custom__run.jsonl', trajectory(hitch=(0, 0), extrap=extrap))
            (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
            return m

        for stall in (0.4, 0.6, 1.0):
            with self.subTest(stall=stall):
                restart, mid = hole((4.8, 6.2 + stall)), hole((6.5, 6.5 + stall))
                self.assertGreater(restart['hole300_pm'], 0)
                self.assertAlmostEqual(restart['hole_max_ms'], mid['hole_max_ms'], delta=30)
                self.assertEqual((restart['holds'], mid['holds']), (int(stall >= rm.HOLD),) * 2)

    def test_a_stall_through_a_turn_is_one_hole_and_a_stand_ends_one(self):
        def hole(extrap, fresh=None):
            frames = [(k, t, a, b and {**b, 'extrap': extrap[0] <= t < extrap[1] and not (fresh and fresh <= t < fresh + 1 / FPS)})
                      for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))]
            write_recording(self.dir / 'custom__run.jsonl', frames)
            (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
            return m

        # A turns back through standing still at 8 s + 0.2 s: its running on both sides counts, with or without one
        # fresh frame in the stall, and the stall is one hold
        for fresh in (None, 8.3):
            with self.subTest(fresh=fresh):
                m = hole((7.5, 8.6), fresh)
                self.assertEqual((m['holds'], m['hole300_pm'], m['hole_pm']), (1, m['hole300_pm'], m['hole300_pm']))
                self.assertAlmostEqual(m['hole_max_ms'], 1100, delta=100)
        # 0.28 s of running past the newest state on either side of A's stand at 4.5 s + 0.2 s, the flag up throughout:
        # two short holes, not one over 0.3 s
        m = hole((4.5, 6.4))
        self.assertEqual(m['hole300_pm'], 0)
        self.assertLess(m['hole_max_ms'], 300)

    def test_a_trace_without_the_sources_wallet_draws_one_player(self):
        write_trace(self.dir / 'trace', trajectory())
        (self.dir / 'trace/meta.json').write_text('{}', encoding='utf-8')
        self.assertEqual(rm.measure(rm.from_trace(self.dir / 'trace'))[0][1]['lag_ms'], 200)
        rows = [json.loads(x) for x in (self.dir / 'trace/b.jsonl').read_text(encoding='utf-8').splitlines()]
        rows[-1]['r'][OBSERVER] = rows[-1]['r'][WALLET]
        write_jsonl(self.dir / 'trace/b.jsonl', rows)
        with self.assertRaisesRegex(SystemExit, 'several players'):
            rm.from_trace(self.dir / 'trace')

    def test_a_recording_also_kept_gzipped_counts_once(self):
        write_recording(self.dir / 'clean__s0.jsonl', trajectory())
        for name in ('clean__s0', 'clean__s1'):
            with gzip.open(self.dir / f'{name}.jsonl.gz', 'wt', encoding='utf-8') as f:
                f.write((self.dir / 'clean__s0.jsonl').read_text(encoding='utf-8'))
        self.assertEqual([p.name for p in rm.recordings(self.dir)], ['clean__s0.jsonl', 'clean__s1.jsonl.gz'])

    def test_a_hitch_is_no_time_undrawn(self):
        write_recording(self.dir / 'custom__run.jsonl', trajectory(hitch=(3.0, 3.4)))
        (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
        self.assertEqual(m['undrawn_share'], 0.0)
        self.assertGreater(m['b_hitch_frames'], 0)

    def test_a_field_no_frame_records_has_no_value(self):
        frames = [(k, t, a, b and {**b, 'extrap': None, 'corr': None}) for k, t, a, b in trajectory()]
        write_recording(self.dir / 'custom__run.jsonl', frames)
        write_trace(self.dir / 'trace', trajectory())
        rows = [json.loads(line) for line in (self.dir / 'trace/b.jsonl').read_text(encoding='utf-8').splitlines()]
        for row in rows:
            if 'r' in row:
                row['r'][WALLET] = row['r'][WALLET][:5]
        write_jsonl(self.dir / 'trace/b.jsonl', rows)
        for samples in (rm.from_recording(self.dir / 'custom__run.jsonl'), rm.from_trace(self.dir / 'trace')):
            (_, m), = rm.measure(samples)
            for f in ('hole_pm', 'hole300_pm', 'hole_max_ms', 'extrap_moving', 'corr025_pm', 'corr_max_m'):
                self.assertTrue(math.isnan(m[f]), (f, m[f]))
            self.assertEqual(m['lag_ms'], 200)

    def test_a_null_coordinate_costs_its_frame_only(self):
        frames = trajectory(hitch=(0, 0))
        write_recording(self.dir / 'custom__run.jsonl', frames)
        lines = [json.loads(line) for line in (self.dir / 'custom__run.jsonl').read_text(encoding='utf-8').splitlines()]
        lines[200]['ghost']['pos'] = [None, 0, None]
        lines[300]['player']['pos'] = [0, None, 0]
        A, B, segments = rm.from_recording(lines)
        self.assertEqual(len(A['t']), len(frames) - 1)
        self.assertEqual(rm.measure((A, B, segments))[0][1]['lag_ms'], 200)
        write_trace(self.dir / 'trace', frames)
        for name, change in (('a', lambda r: r.update(p=[None, 0, 0])), ('b', lambda r: r['r'].update({WALLET: [None] * 8}))):
            rows = [json.loads(x) for x in (self.dir / f'trace/{name}.jsonl').read_text(encoding='utf-8').splitlines()]
            change(rows[200])
            write_jsonl(self.dir / f'trace/{name}.jsonl', rows)
        self.assertEqual(rm.measure(rm.from_trace(self.dir / 'trace'))[0][1]['lag_ms'], 200)

    def test_a_trace_never_measures_a_bystander(self):
        write_trace(self.dir / 'trace', trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0)))
        whole = [json.loads(x) for x in (self.dir / 'trace/b.jsonl').read_text(encoding='utf-8').splitlines()]

        def measured(undrawn):
            rows = []
            for row in json.loads(json.dumps(whole)):
                r = row.setdefault('r', {})
                if undrawn(row['t']):
                    r.pop(WALLET, None)
                rows.append({**row, 'r': {OBSERVER: [50.0, 0.0, 50.0, 'w', 0, 0, 200.0, 0.0], **r}})
            write_jsonl(self.dir / 'trace/b.jsonl', rows)
            return rm.measure(rm.from_trace(self.dir / 'trace'))[0][1]

        always, gone = measured(lambda t: False), measured(lambda t: 2.5 < t < 3.0)
        self.assertGreater(gone['undrawn_share'], 0)
        self.assertAlmostEqual(gone['dv_p99_steady'], always['dv_p99_steady'], delta=0.05)
        with self.assertRaisesRegex(SystemExit, 'draws the source'):
            measured(lambda t: True)

    def test_a_case_without_its_done_mark_ends_where_the_next_begins(self):
        marks = [{'name': 'k=a', 'w': 1000.0}, {'name': 'k=b', 'w': 9000.0}, {'name': 'k=b:done', 'w': 17000.0},
                 {'name': 'done', 'w': 20000.0}]
        self.assertEqual(rm.trace_segments({'marks': marks}, 0, 30), [('a', 1.0, 9.0), ('b', 9.0, 17.0)])

    def test_the_command_line_writes_a_row_per_window(self):
        out = self.dir / 'm.csv'
        # the fixture dir also holds the rig's dumps; the dir given here holds one recording
        recordings = self.dir / 'recordings'
        recordings.mkdir()
        shutil.copy(FIXTURES / 'clean__reverse.jsonl.gz', recordings)
        code, _ = run_cli([str(FIXTURES / 'live-clean'), str(recordings), '--csv', str(out)])
        self.assertEqual(code, 0)
        lines = out.read_text(encoding='utf-8').splitlines()
        self.assertEqual(lines[0].split(',')[:4], ['input', 'segment', 'secs', 'lag_ms'])
        self.assertEqual(len(lines), 3)  # the trace's segment and the dir's one recording


OBSERVER = '0x000000000000000000000000000000000000000b'
LATE = 3.25  # the observer's recording starts this long after the source's, s


def write_pair(directory, frames, names=('a', 'b'), marks=None, late=LATE, source=WALLET):
    """The same trajectory as two clients record it: the source's own player on its clock, wall 1000 s at t = 0,
    and the observer's ghost of it on a clock `late` s later, beside the observer's own standing player."""
    head = {'type': 'header', 'format': 'dcl-self-replica/2'}
    a = [{**head, 'wallet': source, 'peer': OBSERVER}]
    b = [{**head, 'wallet': OBSERVER, 'peer': WALLET}]
    for (k, t, (ax, az), g), dt in zip(frames, dts(frames)):
        a.append({'type': 'frame', 'i': k, 't': t, 'dt': dt, 'wz': 1000.0, 'ghost': None,
                  'player': {'pos': [ax, 0.0, az]}})
        ghost = g and {'wallet': WALLET, 'pos': [g['pos'][0], 0.0, g['pos'][1]],
                       'play': {'tSrc': t - 0.16 - late, 'd': 0.2, 'extrapolating': g['extrap'], 'farTier': False,
                                'correction': g['corr']}}
        b.append({'type': 'frame', 'i': k, 't': t - late, 'dt': dt, 'wz': 0.0, 'ghost': ghost or None,
                  'player': {'pos': [20.0, 0.0, 0.0]}})
    a.append({'type': 'footer', 'dropped': 0})
    b.append({'type': 'footer', 'dropped': 0, 'wallAtZero': 1000.0 + late})
    directory.mkdir()
    write_jsonl(directory / f'{names[0]}.jsonl', a)
    write_jsonl(directory / f'{names[1]}.jsonl', b)
    if marks:
        (directory / 'meta.json').write_text(json.dumps({'marks': marks}), encoding='utf-8')


class LivePairTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.frames = trajectory()

    def tearDown(self):
        self.tmp.cleanup()

    def measure(self, path):
        (_, samples), = rm.load(path)
        return rm.measure(samples)

    def test_a_pair_and_a_live_trace_of_one_trajectory_measure_the_same(self):
        write_trace(self.dir / 'trace', self.frames)
        want = self.measure(self.dir / 'trace')
        write_pair(self.dir / 'pair', self.frames,
                   marks=json.loads((self.dir / 'trace/meta.json').read_text(encoding='utf-8'))['marks'])
        self.assertEqual(self.measure(self.dir / 'pair'), want)
        self.assertEqual((want[0][0], want[0][1]['lag_ms']), ('run', 200))

    def test_the_marks_split_a_pair_on_the_wall_clock(self):
        write_pair(self.dir / 'pair', self.frames, marks=[
            {'name': 'k=first', 'w': 1000500.0}, {'name': 'k=first:done', 'w': 1006500.0},
            {'name': 'k=second', 'w': 1006000.0}, {'name': 'k=second:done', 'w': 1012000.0}])
        rows = dict(self.measure(self.dir / 'pair'))
        self.assertEqual(list(rows), ['first', 'second'])
        self.assertAlmostEqual(rows['second']['secs'], 5.5, delta=0.05)

    def test_under_other_names_the_client_that_moves_is_the_source(self):
        write_pair(self.dir / 'pair', self.frames)
        want = self.measure(self.dir / 'pair')
        write_pair(self.dir / 'named', self.frames, names=('sender', 'observer'))
        self.assertEqual(self.measure(self.dir / 'named'), want)

    def test_two_wall_clocks_that_disagree_measure_no_lag(self):
        write_pair(self.dir / 'pair', self.frames)
        b = self.dir / 'pair/b.jsonl'
        b.write_text(b.read_text(encoding='utf-8').replace(f'"wallAtZero": {1000.0 + LATE}', f'"wallAtZero": {999.5 + LATE}'),
                     encoding='utf-8')
        (_, m), = self.measure(self.dir / 'pair')
        self.assertTrue(math.isnan(m['lag_ms']) and math.isnan(m['pos_p50_cm']), m)

    def test_half_a_pair_or_another_peer_is_refused(self):
        write_pair(self.dir / 'pair', self.frames)
        with self.assertRaisesRegex(SystemExit, 'one client of a live pair'):
            rm.load(self.dir / 'pair/b.jsonl')
        with self.assertRaisesRegex(SystemExit, 'one client of a live pair'):  # as the self-replica table passes it
            rm.from_recording(list(rm.read_jsonl(self.dir / 'pair/b.jsonl')))
        write_pair(self.dir / 'other', self.frames, source='0x00000000000000000000000000000000000000ff')
        with self.assertRaisesRegex(SystemExit, 'records the peer'):
            rm.load(self.dir / 'other')


def held(secs=2.0, extrap=True, speed=12.0, corr=False, end=12):
    """Frames of A jogging 4 m/s east from 2 to 6 s while the link holds everything A sends for `secs` from 3 s on.
    B draws A 0.2 s late, runs 0.2 s past the last state, stands, and after the release follows A's path at
    `speed` m/s until it is 0.2 s behind again, with one 0.3 m correction at the release when `corr`. The
    recording ends at `end` s."""
    def x(t):
        return 4.0 * min(max(t - 2.0, 0.0), 4.0)

    out, bx = [], 0.0
    for k in range(int(end * FPS)):
        t = k / FPS
        on = 3.2 <= t < 3.2 + secs
        bx = min(x(t - 0.2), x(3.2)) if t < 3.2 + secs else min(x(t - 0.2), bx + speed / FPS)
        c = 0.3 if corr and 0.0 <= t - 3.2 - secs < 0.2 else 0.0
        out.append((k, t, (x(t), 0.0), {'pos': (bx, 0.0), 'extrap': on and extrap, 'corr': c}))
    return out


class HoldTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def measure(self, frames):
        write_recording(self.dir / 'custom__run.jsonl', frames)
        (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
        return m

    def test_the_lag_of_a_held_link_is_the_lag_outside_the_hold(self):
        # over all of the motion the best shift lies past the search, at its edge of 883 ms
        m = self.measure(held())
        self.assertEqual(m['holds'], 1)
        self.assertAlmostEqual(m['lag_ms'], 200, delta=2)
        self.assertGreater(m['pos_p95_cm'], 500)  # what is read at the lag still covers the hold

    def test_a_hold_is_measured_from_the_freeze_to_the_arrival(self):
        # B stands at 4.8 m from 3.4 to 5.2 s (its speed, taken over 0.1 s, falls below 0.5 m/s 0.1 s into that) and has
        # 11.2 m to go at 12 m/s: it is 0.25 m short of A's 16 m at 6.11 s, A having stopped at 6 s
        m = self.measure(held())
        self.assertAlmostEqual(m['freeze_s'], 1.7, delta=0.05)
        self.assertAlmostEqual(m['rel_peak'], 12.0, delta=0.1)
        self.assertAlmostEqual(m['rel_fast_s'], 0.95, delta=0.1)
        self.assertAlmostEqual(m['rel_late_s'], 0.1, delta=0.1)
        self.assertGreater(m['rel_dv_max'], 10.0)
        self.assertEqual((m['rel_back_cm'], m['rel_over_cm']), (0.0, 0.0))

    def test_a_lag_at_the_edge_of_the_search_is_not_measured(self):
        # the same hold with no record of B's extrapolation, and a plain delay longer than the search
        late = [(k, t, a, b and {**b, 'pos': player(t - 1.2)})
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), corr=(0, 0))]
        for name, frames in (('unseen hold', held(secs=2.5, extrap=False)), ('long delay', late)):
            with self.subTest(name=name):
                m = self.measure(frames)
                self.assertEqual(m['holds'], 0)
                for f in ('lag_ms', 'pos_p50_cm', 'pos_p95_cm', 'dv_p99_steady', 'jumps04_pm', 'steady_s', 'back_pm',
                          'back_max_cm', 'back_stop_n', 'stops', 'stop_over_max_cm', 'extrap_moving'):
                    self.assertTrue(math.isnan(m[f]), (f, m[f]))
                self.assertEqual((m['delay_p50_ms'], m['hole300_pm']), (200, 0.0))  # these read no lag

    def test_a_holds_corrections_count_per_hold_whatever_the_recordings_length(self):
        short, long = self.measure(held(corr=True, end=9)), self.measure(held(corr=True, end=18))
        self.assertGreater(short['corr025_pm'], 2 * long['corr025_pm'])  # one correction over each one's minutes
        for m in (short, long):
            self.assertEqual((m['holds'], m['corr025_per_hold']), (1, 1.0))

    def test_a_freeze_that_never_ends_has_no_length(self):
        stuck = [(k, t, a, {**b, 'pos': (min(b['pos'][0], 4.8), 0.0)}) for k, t, a, b in held()]
        m = self.measure(stuck)
        self.assertEqual(m['holds'], 1)
        self.assertTrue(math.isnan(m['freeze_s']), m['freeze_s'])

    def test_a_run_back_and_a_run_past_after_a_hold(self):
        # caught up and standing at A's 16 m, B goes 0.2 m past it, then 0.5 m back from there
        def pos(t, x):
            return x + (0.2 if 7.0 <= t < 7.2 else -0.3 if 7.2 <= t < 7.4 else 0.0)

        m = self.measure([(k, t, a, {**b, 'pos': (pos(t, b['pos'][0]), 0.0)}) for k, t, a, b in held()])
        self.assertAlmostEqual(m['rel_over_cm'], 20, delta=1)
        self.assertAlmostEqual(m['rel_back_cm'], 50, delta=1)

    def test_each_hold_of_one_run_counts(self):
        # A runs 4 m/s from 2 to 17 s and the link holds for 2 s from 4.2 and from 10.2 s; B catches up at 8 m/s in
        # between and never stands there. The second hold's catch-up entered the lag fit when only the first counted
        def x(t):
            return 4.0 * min(max(t - 2.0, 0.0), 15.0)

        frames, bx = [], 0.0
        for k in range(20 * FPS):
            t = k / FPS
            hold = next((s for s in (4.2, 10.2) if s <= t < s + 2.0), None)
            bx = min(x(t - 0.2), x(hold) if hold else bx + 8.0 / FPS)
            c = 0.3 if any(0.0 <= t - s - 2.0 < 0.2 for s in (4.2, 10.2)) else 0.0
            frames.append((k, t, (x(t), 0.0), {'pos': (bx, 0.0), 'extrap': hold is not None, 'corr': c}))
        m = self.measure(frames)
        self.assertEqual((m['holds'], m['corr025_per_hold']), (2, 1.0))
        self.assertAlmostEqual(m['lag_ms'], 200, delta=2)
        self.assertAlmostEqual(m['freeze_s'], 1.7, delta=0.05)

    def test_a_hold_with_time_undrawn_has_no_numbers_of_its_own(self):
        # a line drawn across the 1.2 s undrawn would read as the observer moving out of its freeze
        m = self.measure([(k, t, a, None if 4.1 < t < 5.3 else b) for k, t, a, b in held()])
        self.assertEqual(m['holds'], 1)
        for f in rm.PAUSE:
            self.assertTrue(math.isnan(m[f]), (f, m[f]))

    def test_holds_are_found_alike_with_and_without_the_observers_delay(self):
        # A stops 0.6 s into the hold: drawn 0.2 s late, it runs for 0.8 s of it, a hold; read at no lag, 0.6 s
        def x(t):
            return 4.0 * min(max(t - 2.0, 0.0), 1.8)

        frames = []
        for k in range(12 * FPS):
            t = k / FPS
            bx = min(x(t - 0.2), x(3.2)) if t < 5.2 else min(x(t - 0.2), x(3.2) + 12.0 * (t - 5.2))
            frames.append((k, t, (x(t), 0.0), {'pos': (bx, 0.0), 'extrap': 3.2 <= t < 5.2, 'corr': 0.0}))
        seen = []
        for delay in (0.2, None):
            write_recording(self.dir / 'custom__run.jsonl', frames, delay=delay)
            (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
            seen.append((m['holds'], m['freeze_s']))
        self.assertEqual(seen[0], seen[1])
        self.assertEqual(seen[0][0], 1)

    def test_one_fresh_frame_in_a_stall_splits_no_hold(self):
        # one frame not past the newest state, the drawing unchanged: B never moved, so one hold, as long as unsplit,
        # also where neither piece alone reaches 0.75 s
        for secs, at in ((1.0, 0.5), (1.3, 0.5), (1.3, 0.7), (2.0, 0.5), (2.0, 0.7), (2.0, 1.0)):
            with self.subTest(secs=secs, at=at):
                whole = self.measure(held(secs=secs, corr=True, end=15))
                m = self.measure([(k, t, a, {**b, 'extrap': b['extrap'] and k != int((3.2 + at) * FPS)})
                                  for k, t, a, b in held(secs=secs, corr=True, end=15)])
                self.assertEqual((m['holds'], m['corr025_per_hold']), (1, 1.0))
                self.assertAlmostEqual(m['freeze_s'], whole['freeze_s'], delta=0.02)

    def test_a_fresh_frame_while_the_observer_runs_on_splits_no_hold_and_no_hole(self):
        # B runs on 0.2 s past the last state, so it still moves when the fresh frame comes; the hole metrics see one
        # hole too
        for secs in (1.0, 2.0):
            whole = self.measure(held(secs=secs, corr=True, end=15))
            for at in (0.1, 0.2, 0.3, 0.4):
                with self.subTest(secs=secs, at=at):
                    m = self.measure([(k, t, a, {**b, 'extrap': b['extrap'] and k != int((3.2 + at) * FPS)})
                                      for k, t, a, b in held(secs=secs, corr=True, end=15)])
                    self.assertEqual(m['holds'], 1)
                    for f in ('freeze_s', 'hole300_pm', 'hole_max_ms', 'corr025_per_hold'):
                        self.assertAlmostEqual(m[f], whole[f], delta=0.02 if f == 'freeze_s' else 20, msg=f)

    def test_a_fresh_frame_in_a_stall_seen_below_40_fps_splits_no_hole(self):
        # at 32 fps one fresh frame lasts 31 ms, past the 25 ms that join holes at 60 fps
        def slow(frames):
            return [f for f in frames if f[0] % 2 == 0]

        whole = self.measure(slow(held(secs=1.0, corr=True, end=15)))
        m = self.measure(slow([(k, t, a, {**b, 'extrap': b['extrap'] and k != int((3.2 + 0.4) * FPS)})
                               for k, t, a, b in held(secs=1.0, corr=True, end=15)]))
        self.assertEqual((m['holds'], m['hole300_pm'], m['hole_max_ms']),
                         (whole['holds'], whole['hole300_pm'], whole['hole_max_ms']))

    def test_states_drawn_one_fresh_frame_each_make_no_hold(self):
        # 10 states a second, B's playback just behind the newest: of every 0.1 s, one frame draws a fresh state and the
        # rest run past it, while B draws A's jog exactly 70 ms late. Chained into one hole, that read as a hold
        def x(t):
            return 4.0 * min(max(t - 2.0, 0.0), 8.0)

        frames = [(k, k / FPS, (x(k / FPS), 0.0), {'pos': (x(k / FPS - 0.07), 0.0), 'extrap': k % 6 != 0, 'corr': 0.0})
                  for k in range(14 * FPS)]
        write_recording(self.dir / 'custom__run.jsonl', frames, delay=0.07)
        (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
        self.assertEqual((m['holds'], m['lag_ms'], m['pos_p95_cm'], m['hole300_pm'], m['dv_p99_steady']),
                         (0, 70, 0.0, 0.0, 0.0))

    def test_a_short_hole_just_before_a_stall_leaves_the_stall_one_hole(self):
        # states drawn one fresh frame each, then a 1.03 s stall right after one of those short holes, with and without a
        # fresh frame inside it
        def x(t):
            return 4.0 * min(max(t - 2.0, 0.0), 8.0)

        stall = (int(5.0 * FPS), int(6.03 * FPS))

        def measured(fresh):
            frames = [(k, k / FPS, (x(k / FPS), 0.0),
                       {'pos': (x(k / FPS - 0.07), 0.0), 'corr': 0.0,
                        'extrap': (stall[0] <= k < stall[1] and k != fresh) or (k < stall[0] and k % 6 != 0)})
                      for k in range(14 * FPS)]
            write_recording(self.dir / 'custom__run.jsonl', frames, delay=0.07)
            (_, m), = rm.measure(rm.from_recording(self.dir / 'custom__run.jsonl'))
            return m['holds'], m['hole300_pm'], m['hole_max_ms']

        whole, split = measured(None), measured(stall[0] + int(0.5 * FPS))
        self.assertEqual(whole[0], 1)
        self.assertEqual(split[:2], whole[:2])
        self.assertGreaterEqual(split[2], 1000)  # the stall's own; unsplit, the short hole before it joins it

    def test_a_row_of_stalls_split_by_fresh_frames_is_no_one_hole(self):
        # eight 0.4 s holes with one fresh frame between each two, while A jogs on: a joined hole joins no third, so they
        # count as four holes of 0.3 s or more, where one 3.2 s stall counts one
        def x(t):
            return 4.0 * min(max(t - 2.0, 0.0), 8.0)

        def holes(fresh):
            return self.measure([(k, k / FPS, (x(k / FPS), 0.0),
                                  {'pos': (x(k / FPS - 0.2), 0.0), 'extrap': 3.2 <= k / FPS < 6.4 and k not in fresh,
                                   'corr': 0.0}) for k in range(14 * FPS)])['hole300_pm']

        whole = holes(set())
        self.assertGreater(whole, 0)
        self.assertAlmostEqual(holes({int((3.2 + 0.4 * i) * FPS) for i in range(1, 8)}), 4 * whole, delta=0.01)

    def test_a_short_hole_is_no_hold(self):
        m = self.measure(held(secs=0.7))
        self.assertEqual(m['holds'], 0)
        self.assertTrue(math.isnan(m['freeze_s']))


class ReferenceTest(unittest.TestCase):
    """The reference file and the command line that writes it and tests a layer against it."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.ref = self.dir / 'reference.json'
        self.headed = self.layer('headed')
        code, _ = run_cli([str(self.headed), '--write-reference', str(self.ref), '--sha', 'client=abc', '--sha',
                           'server=def'])
        self.assertEqual(code, 0)

    def tearDown(self):
        self.tmp.cleanup()

    def layer(self, name, runs=rm.MIN_RUNS, case='clean', change=lambda b, t: b, **kw):
        directory = self.dir / name
        directory.mkdir()
        for seed in range(runs):
            frames = [(k, t, a, b and change(b, t))
                      for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), wobble=0.01 + 0.001 * seed, **kw)]
            write_recording(directory / f'{case}__60fps_s{seed}.jsonl', frames)
        return directory

    def check(self, *inputs, options=()):
        code, text = run_cli([*map(str, inputs), '--reference', str(self.ref), *options])
        return code, {(r['case'], r['metric']): r for r in map(json.loads, text.splitlines())}

    def test_the_file_holds_each_cases_values_spread_runs_and_builds(self):
        ref = json.loads(self.ref.read_text(encoding='utf-8'), parse_constant=self.fail)  # strict: no NaN
        self.assertEqual((ref['format'], ref['sha']), (rm.REFERENCE_FORMAT, {'client': 'abc', 'server': 'def'}))
        self.assertEqual(list(ref['cases']), ['clean'])
        c = ref['cases']['clean']
        self.assertEqual((c['n'], len(c['runs'])), (rm.MIN_RUNS, rm.MIN_RUNS))
        self.assertEqual(c['runs'][0]['input'], 'clean__60fps_s0')
        self.assertNotIn(self.dir.name, self.ref.read_text(encoding='utf-8'))
        own = [r['pos_p95_cm'] for r in c['runs']]
        self.assertEqual(c['spread']['pos_p95_cm'], [min(own), max(own)])
        self.assertLess(min(own), max(own))
        self.assertEqual(c['values']['pos_p95_cm_med'], sorted(own)[2])
        self.assertIsNone(c['values']['freeze_s'])
        # the spread position is held to comes from the runs' own values
        mean = sum(own) / len(own)
        sd = math.sqrt(sum((x - mean) ** 2 for x in own) / (len(own) - 1))
        self.assertAlmostEqual(rm.read_reference(self.ref)['clean']['sd']['pos_p95_cm'], sd)
        self.assertNotIn('sd', c['values'])

    def test_the_file_has_a_line_per_case_and_per_run_and_reads_as_one_with_every_null(self):
        text = self.ref.read_text(encoding='utf-8')
        ref = json.loads(text)
        self.assertEqual(len(text.splitlines()), 1 + sum(1 + len(c['runs']) for c in ref['cases'].values()))
        c = ref['cases']['clean']  # its short runs have no start and no hold
        for run in c['runs']:
            self.assertNotIn(None, run.values())
            self.assertNotIn('start_lag_ms', run)
        self.assertEqual((c['values']['start_lag_ms'], c['spread']['start_lag_ms']), (None, None))
        c['runs'] = [{'repeats': None, **dict.fromkeys(rm.FIELDS), **run} for run in c['runs']]
        whole = self.dir / 'whole.json'
        whole.write_text(json.dumps(ref, indent=1), encoding='utf-8')  # a value a line, with every null
        self.assertEqual(repr(rm.read_reference(self.ref)), repr(rm.read_reference(whole)))  # a NaN equals no NaN

    def test_a_layer_like_the_reference_agrees(self):
        code, rows = self.check(self.layer('same'))
        self.assertEqual(code, 0, rows)
        self.assertTrue(rows['clean', 'lag_ms_med']['ok'])
        self.assertTrue(rows['clean', 'jumps04_pm']['ok'])

    def test_a_layer_that_jumps_disagrees(self):
        def jumpy(b, t):
            return {**b, 'pos': (b['pos'][0] + 0.10 * math.sin(2 * math.pi * 3 * t), b['pos'][1])}

        code, rows = self.check(self.layer('jumpy', change=jumpy))
        self.assertEqual(code, 1)
        self.assertIs(rows['clean', 'jumps04_pm']['ok'], False)

    def test_a_failure_short_only_of_runs_is_no_agreement(self):
        # on n3 the jumps decide only with ten runs a side: five runs with a 3 cm step every 2 s would fail, which is no
        # agreement, though every other metric agrees
        def jumpy(b, t):
            return {**b, 'pos': (b['pos'][0] + (0.03 if t % 2.0 < 0.05 else 0.0), b['pos'][1])}

        run_cli([str(self.layer('headed-n3', case='n3')), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        code, rows = self.check(self.layer('jumpy-n3', case='n3', change=jumpy))
        self.assertEqual((code, rows['n3', 'jumps04_pm']['why']), (3, 'n<10: would fail'), rows)

    def test_a_metric_only_the_layer_lacks_disagrees(self):
        # every state 1.2 s late: the lag is past the search, so the layer has no lag to compare
        directory = self.dir / 'late'
        directory.mkdir()
        for seed in range(rm.MIN_RUNS):
            write_recording(directory / f'clean__60fps_s{seed}.jsonl', [
                (k, t, a, b and {**b, 'pos': player(t - 1.2)})
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))])
        code, rows = self.check(directory)
        self.assertEqual(code, 1)
        lag = rows['clean', 'lag_ms_med']
        self.assertEqual((lag['ok'], lag['layer'], lag['why']), (False, None, 'missing in the layer'))
        # what neither side has decides nothing
        self.assertEqual((rows['clean', 'resyncs']['ok'], rows['clean', 'resyncs']['why']), (None, 'missing'))

    def test_a_layer_whose_runs_partly_lack_a_metric_disagrees(self):
        # one run as the reference's and four 1.2 s late, past the lag search: the one must not speak for all
        directory = self.layer('mixed', runs=1)
        for seed in range(1, rm.MIN_RUNS):
            write_recording(directory / f'clean__60fps_s{seed}.jsonl', [
                (k, t, a, b and {**b, 'pos': player(t - 1.2)})
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))])
        code, rows = self.check(directory)
        self.assertEqual(code, 1)
        for metric in ('lag_ms_med', 'pos_p95_cm', 'dv_p99_steady', 'jumps04_pm'):
            r = rows['clean', metric]
            self.assertEqual((r['ok'], r['why']), (False, "missing in 80% of the layer's repeats or holds, 0% of the reference's"),
                             metric)
        # too few runs decide nothing, a missing value neither
        code, rows = self.check(directory / 'clean__60fps_s1.jsonl')
        self.assertEqual((code, rows['clean', 'lag_ms_med']['ok'], rows['clean', 'lag_ms_med']['why']),
                         (3, None, f'n<{rm.MIN_RUNS}: would fail'))

    def test_a_player_left_undrawn_disagrees(self):
        directory = self.dir / 'undrawn'
        directory.mkdir()
        for seed in range(rm.MIN_RUNS):
            write_recording(directory / f'clean__60fps_s{seed}.jsonl', [
                (k, t, a, None if seed == 0 and 2.5 < t < 3.5 else b)
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), wobble=0.01)])
        code, rows = self.check(directory)
        self.assertEqual((code, rows['clean', 'undrawn_share']['ok']), (1, False))

    def test_a_reference_without_values_the_layer_has_is_no_agreement(self):
        ref = json.loads(self.ref.read_text(encoding='utf-8'))
        case = ref['cases']['clean']
        layer = self.layer('same')
        # one of the reference's five runs has a lag, then none
        for runs in (case['runs'][1:], case['runs']):
            for r in runs:
                r['lag_ms'] = None
            if runs is case['runs']:
                case['values']['lag_ms_med'] = None
            self.ref.write_text(json.dumps(ref), encoding='utf-8')
            code, rows = self.check(layer)
            self.assertEqual((code, rows['clean', 'lag_ms_med']['ok']), (3, None))
        self.assertEqual(rows['clean', 'lag_ms_med']['why'], 'missing in the reference')
        late = self.dir / 'late__s0.jsonl'
        write_recording(late, [(k, t, a, b and {**b, 'pos': player(t - 1.2)})
                               for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))])
        with self.assertRaisesRegex(SystemExit, 'no run has a lag'):
            run_cli([str(late), '--write-reference', str(self.dir / 'x.json'), '--sha', 'client=abc'])

    def test_a_reference_of_another_start_is_refused(self):
        ref = json.loads(self.ref.read_text(encoding='utf-8'))
        self.assertEqual(ref['warmup_s'], rm.WARMUP)
        for warmup, window in ((8.0, rm.START_WINDOW), (None, None), (rm.WARMUP, 40.0)):
            ref.update(warmup_s=warmup, start_window_s=window)
            self.ref.write_text(json.dumps(ref), encoding='utf-8')
            self.assertEqual(run_cli([str(self.headed), '--reference', str(self.ref)], entry=rm.cli)[0], 2)

    def test_an_unreadable_input_has_its_own_exit_code(self):
        write_trace(self.dir / 'trace', trajectory())
        (self.dir / 'trace/meta.json').write_text('{"marks": null}', encoding='utf-8')
        good = self.headed / 'clean__60fps_s0.jsonl'
        whole = gzip.compress(good.read_bytes())
        (self.dir / 'cut.jsonl.gz').write_bytes(whole[:len(whole) // 2])
        (self.dir / 'corrupt.jsonl.gz').write_bytes(whole[:200] + bytes(200) + whole[400:])
        (self.dir / 'text.json').write_text('no json', encoding='utf-8')
        (self.dir / 'bare.json').write_text(json.dumps({'format': rm.REFERENCE_FORMAT}), encoding='utf-8')
        other = json.loads(self.ref.read_text(encoding='utf-8')) | {'format': 'dcl-replication-reference/5'}
        (self.dir / 'other.json').write_text(json.dumps(other), encoding='utf-8')  # whole but for its format
        for path, ref in (('trace', self.ref), ('nowhere', self.ref), ('cut.jsonl.gz', self.ref),
                          ('corrupt.jsonl.gz', self.ref), (good, 'nowhere.json'), (good, 'text.json'),
                          (good, 'bare.json'), (good, 'other.json')):
            with self.subTest(path=path, ref=ref):
                self.assertEqual(run_cli([str(self.dir / path), '--reference', str(self.dir / ref)], rm.cli)[0], 2)

    def test_a_frame_time_that_is_no_number_is_none(self):
        lines = [json.loads(x) for x in (self.headed / 'clean__60fps_s0.jsonl').read_text(encoding='utf-8').splitlines()]
        lines[200]['dt'] = '0.016'
        self.assertEqual(rm.measure(rm.from_recording(lines))[0][1]['lag_ms'], 200)

    def test_a_recording_that_stopped_early_is_no_agreement(self):
        def shuttle(name, secs, shaky=False):
            """MIN_RUNS runs, `secs` s each, of a jog there and back every 8 s, drawn 0.2 s late; `shaky` from 18 s on."""
            def at(t):
                u = max(t, 0.0) % 8.0
                return 4.0 * (u if u < 4.0 else 8.0 - u), 0.0

            directory = self.dir / name
            directory.mkdir()
            for seed, end in enumerate(secs):
                rows = []
                for t in (k / FPS for k in range(end * FPS)):
                    off = 0.15 * math.sin(2 * math.pi * 3 * t) if shaky and t > 18 else 0.0
                    rows.append((round(t * FPS), t, at(t), {'pos': (at(t - 0.2)[0], off), 'extrap': False, 'corr': 0.0}))
                write_recording(directory / f'clean__60fps_s{seed}.jsonl', rows)
            return directory

        full, short = 26, 17  # whole legs in both, so that nothing but the length differs
        run_cli([str(shuttle('long', [full] * 5)), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        self.assertEqual(self.check(shuttle('same', [full] * 5))[0], 0)
        self.assertEqual(self.check(shuttle('shaky', [full] * 5, shaky=True))[0], 1)
        for name, secs in (('cut', [short] * 5), ('one cut', [full] * 4 + [short])):
            code, rows = self.check(shuttle(name, secs, shaky=name == 'cut'))
            self.assertEqual((code, rows['clean', None]['input'], rows['clean', None]['why']),
                             (3, 'clean__60fps_s4', 'stopped early: 15.0 s of 24.0 s'), name)
            self.assertNotIn(False, [r['ok'] for r in rows.values()])

    def test_windows_on_both_sides_of_the_settling_cut_leave_position_undecided(self):
        # position leaves out a window's first SETTLE s only in windows of SETTLE_WINDOW s or more: a layer whose
        # windows fall just under it reads the drawing those seconds leave out of the reference's
        def at(t):
            u = max(t, 0.0) % 8.0
            return 4.0 * (u if u < 4.0 else 8.0 - u), 0.0

        def runs(name, secs, late):
            directory = self.dir / name
            directory.mkdir()
            for seed in range(rm.MIN_RUNS):
                rows = []
                for t in (k / FPS for k in range(secs * FPS)):
                    lag = 0.26 if t < late else 0.2
                    rows.append((round(t * FPS), t, at(t), {'pos': (at(t - lag)[0], 0.001 * seed), 'extrap': False,
                                                            'corr': 0.0}))
                write_recording(directory / f'clean__60fps_s{seed}.jsonl', rows)
            return directory

        run_cli([str(runs('long', 34, late=8.0)), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        self.assertGreaterEqual(min(r['window_s'] for r in json.loads(self.ref.read_text(encoding='utf-8'))
                                    ['cases']['clean']['runs']), rm.SETTLE_WINDOW)
        self.assertEqual(self.check(runs('same', 34, late=8.0))[0], 0)
        code, rows = self.check(runs('shorter', 31, late=8.0))
        self.assertEqual(code, 3, rows)
        self.assertNotIn(False, [r['ok'] for r in rows.values()])
        for metric in ('pos_p50_cm', 'pos_p95_cm'):
            self.assertIsNone(rows['clean', metric]['ok'], metric)
        self.assertIn('both sides', rows['clean', None]['why'])
        self.assertTrue(rows['clean', 'lag_ms_med']['ok'])

    def test_a_lost_run_or_an_untested_case_is_no_agreement(self):
        both = [str(self.headed), str(self.layer('headed-n3', case='n3'))]
        run_cli([*both, '--write-reference', str(self.ref), '--sha', 'client=abc'])
        clean = self.layer('clean-only')
        code, rows = self.check(clean)
        self.assertEqual((code, rows['n3', None]['why']), (3, 'no input of this case'))
        self.assertEqual(self.check(clean, options=('--subset',))[0], 0)
        # a recording too short for a window is named, beside five good runs or on its own
        short = self.dir / 'n3__60fps_s9.jsonl'
        write_recording(short, [f for f in trajectory() if f[1] < 6.5])
        for inputs in ((clean, short), (*both, short)):
            code, rows = self.check(*inputs, options=('--subset',))
            self.assertEqual((code, rows['n3', None]['why'], rows['n3', None]['input']),
                             (3, rm.NO_WINDOW, 'n3__60fps_s9'))
        code, rows = self.check(clean, options=('--subset', '--min-fps', str(FPS + 1)))
        self.assertEqual((code, rows['clean', None]['why']), (3, f'dropped: {float(FPS)} fps'))
        (self.dir / 'empty').mkdir()
        for path, why in (('nowhere', 'no such input'), ('empty', 'holds no recording')):
            with self.assertRaisesRegex(SystemExit, why):
                self.check(self.dir / path)

    def test_a_case_that_cannot_be_judged_is_no_agreement(self):
        code, rows = self.check(self.layer('few', runs=rm.MIN_RUNS - 1))
        self.assertEqual(code, 3)
        self.assertEqual(rows['clean', 'jumps04_pm']['why'], f'n<{rm.MIN_RUNS}: would pass')
        code, rows = self.check(self.layer('other', case='n3'))
        self.assertEqual((code, rows['n3', None]['why']), (3, 'not in the reference'))
        self.assertEqual(self.check(self.dir / 'other', options=('--alias', 'n3=clean'))[0], 0)
        with self.assertRaises(SystemExit) as e:
            self.check(self.dir / 'other', options=('--layer', 'headles'))
        self.assertEqual(e.exception.code, 2)

    def pauses(self, name, case='pause-2.0', **kw):
        directory = self.dir / name
        directory.mkdir()
        for seed in range(rm.MIN_RUNS):
            write_recording(directory / f'{case}__60fps_s{seed}.jsonl', held(**{'corr': True, 'end': 15, **kw}))
        return directory

    def test_a_stop_too_near_the_recordings_end_is_undecided(self):
        # A stops at 6 s; 2.0 s of standing after it leave its overshoot unread, which says so instead of failing
        headed = self.pauses('headed-long')
        run_cli([str(headed), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        code, rows = self.check(self.pauses('short-stand', end=8.0), options=('--subset',))
        self.assertEqual(code, 3, rows)
        for metric in ('stop_over_max_cm_med', 'stop_over_share20'):
            self.assertIsNone(rows['pause-2.0', metric]['ok'])
            self.assertRegex(rows['pause-2.0', metric]['why'], "^5 of the layer's and 0 of the reference's stops too near the recording's end")
        m = rm.measure(rm.from_recording(self.dir / 'short-stand/pause-2.0__60fps_s0.jsonl'))[0][1]
        self.assertEqual((m['stops'], m['stops_cut']), (0, 1))
        # with 1.5 s of standing or less, under the 0.4 s a stop's stand is read over, it counts as cut all the same
        for end in (7.5, 7.4):
            with self.subTest(end=end):
                code, rows = self.check(self.pauses(f'shorter-stand-{end}', end=end), options=('--subset',))
                self.assertEqual(code, 3, rows)
                self.assertIsNone(rows['pause-2.0', 'stop_over_max_cm_med']['ok'])
                m = rm.measure(rm.from_recording(self.dir / f'shorter-stand-{end}/pause-2.0__60fps_s0.jsonl'))[0][1]
                self.assertEqual((m['stops'], m['stops_cut']), (0, 1))

    def stops(self, name, ends, over=0.0, legs=((2.0, 3.0), (7.0, 2.0)), first=0.0):
        """A run per end (s): A jogs 4 m/s over `legs` ((start, secs)) and stops for good at 9 s, B drawing it 0.2 s
        late, `over` m (or a list of one per run) past its last stop for 0.3 s and `first` m past a stop at 5 s."""
        def x(t):
            return sum(4.0 * min(max(t - start, 0.0), secs) for start, secs in legs)

        def bump(t, at, m):
            return m * math.sin(math.pi * (t - at) / 0.3) if at <= t < at + 0.3 else 0.0

        directory = self.dir / name
        directory.mkdir()
        for seed, end in enumerate(ends):
            o = over[seed] if isinstance(over, list) else over
            write_recording(directory / f'clean__60fps_s{seed}.jsonl', [
                (k, k / FPS, (x(k / FPS), 0.0),
                 {'pos': (x(k / FPS - 0.2) + bump(k / FPS, 9.2, o) + bump(k / FPS, 5.2, first), 0.0), 'extrap': False,
                  'corr': 0.0}) for k in range(int(end * FPS))])
        return directory

    def test_a_stop_cut_off_on_either_side_leaves_an_agreement_undecided(self):
        # A stops twice; the layer overshoots the last stop by 40 cm, which it reads with 2.3 s of standing after it, as
        # the reference does, but not with 2.1 or 2.0 s, while the first stop still gives a value
        run_cli([str(self.stops('ref', [11.3] * 5)), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        for stand, want in ((2.3, 1), (2.1, 3), (2.0, 3)):
            with self.subTest(stand=stand):
                code, rows = self.check(self.stops(f'over-{stand}', [9.0 + stand] * 5, over=0.4))
                self.assertEqual(code, want, rows)
                for metric in ('stop_over_max_cm_med', 'stop_over_share20'):
                    r = rows['clean', metric]
                    if want == 1:
                        self.assertIs(r['ok'], False, metric)
                    else:
                        self.assertIsNone(r['ok'], metric)
                        self.assertRegex(r['why'], "^5 of the layer's and 0 of the reference's stops too near", metric)
        # one stop, cut off on both sides: neither has a value, and the case is not judged on it
        run_cli([str(self.stops('ref-one', [11.0] * 5, legs=((2.0, 7.0),))), '--write-reference', str(self.ref),
                 '--sha', 'client=abc'])
        code, rows = self.check(self.stops('over-one', [11.0] * 5, over=0.4, legs=((2.0, 7.0),)))
        self.assertEqual(code, 3, rows)
        self.assertRegex(rows['clean', 'stop_over_max_cm_med']['why'], "^5 of the layer's and 5 of the reference's")
        # a failure stays one only where the cut stops could not undo it: four runs overshoot by 1 m and the fifth's
        # last stop is cut, which no reading of it can bring back within 4 cm of none
        run_cli([str(self.stops('ref-again', [11.3] * 5)), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        code, rows = self.check(self.stops('over-four', [11.3] * 4 + [11.0], over=1.0))
        self.assertEqual(code, 1, rows)
        self.assertIs(rows['clean', 'stop_over_max_cm_med']['ok'], False)
        # two runs 40 cm past their one stop and three clean ones cut: judged on the two alone it read as a failure
        run_cli([str(self.stops('ref-one-read', [11.3] * 5, legs=((2.0, 7.0),))), '--write-reference', str(self.ref),
                 '--sha', 'client=abc'])
        code, rows = self.check(self.stops('two-over', [11.3] * 2 + [11.0] * 3, over=[0.4, 0.4, 0, 0, 0],
                                           legs=((2.0, 7.0),)))
        self.assertEqual(code, 3, rows)
        self.assertIsNone(rows['clean', 'stop_over_max_cm_med']['ok'])

    def test_a_layer_drawn_alike_with_a_stop_cut_on_one_side_is_no_disagreement(self):
        # both sides draw 4 cm past the first stop and 12 cm past the last; only one side stands long enough after the
        # last to read it, so its median is 12 and the other's 4
        for ref_end, layer_end in ((11.5, 11.0), (11.0, 11.5)):
            with self.subTest(ref_end=ref_end, layer_end=layer_end):
                run_cli([str(self.stops(f'ref-{ref_end}', [ref_end] * 5, over=0.12, first=0.04)), '--write-reference',
                         str(self.ref), '--sha', 'client=abc'])
                code, rows = self.check(self.stops(f'layer-{ref_end}', [layer_end] * 5, over=0.12, first=0.04))
                self.assertEqual(code, 3, rows)
                for metric in ('stop_over_max_cm_med', 'stop_over_share20'):
                    self.assertIsNone(rows['clean', metric]['ok'], metric)
                self.assertRegex(rows['clean', 'stop_over_max_cm_med']['why'], 'too near the recording')

    def test_writing_a_reference_names_its_cases_with_a_stop_cut(self):
        err = io.StringIO()
        argv = ['replication_metrics.py', str(self.stops('cut-ref', [11.0] * 5)), '--write-reference',
                str(self.dir / 'cut.json'), '--sha', 'client=abc']
        with mock.patch.object(sys, 'argv', argv), contextlib.redirect_stdout(io.StringIO()), \
                contextlib.redirect_stderr(err):
            self.assertEqual(rm.main(), 0)
        self.assertRegex(err.getvalue(), "^clean: 5 stops too near the recording's end")

    def test_a_pause_is_judged_by_how_the_observer_freezes_and_catches_up(self):
        def verdicts(name, **kw):
            code, rows = self.check(self.pauses(name, **kw), options=('--subset',))
            return code, {metric: r['ok'] for (_, metric), r in rows.items()}

        headed = [str(self.pauses('headed-pause')), str(self.pauses('headed-stall', case='sender-stall-2s'))]
        run_cli([*headed, '--write-reference', str(self.ref), '--sha', 'client=abc'])
        own = ('freeze_s_med', 'rel_peak_med', 'rel_dv_max_med', 'rel_fast_s_med', 'rel_late_s_med', 'rel_back_cm_med',
               'rel_over_cm_med', 'corr025_per_hold', 'tier_per_hold')
        code, rows = verdicts('same')
        self.assertEqual((code, {rows[m] for m in own}), (0, {True}))
        # one correction a hold in a recording half as long: twice as many a minute, as many a hold
        code, rows = verdicts('short', end=8.5)
        self.assertEqual((code, rows['corr025_per_hold'], rows['corr025_pm']), (0, True, None))
        self.assertIs(verdicts('uncorrected', corr=False)[1]['corr025_per_hold'], False)
        code, rows = verdicts('slow', speed=7.0)
        self.assertEqual((code, rows['freeze_s_med'], rows['rel_peak_med'], rows['rel_late_s_med']),
                         (1, True, False, False))
        self.assertIs(verdicts('longer', secs=2.3)[1]['freeze_s_med'], False)
        # a layer whose link never held has no freeze to compare
        code, rows = verdicts('unheld', secs=0.2)
        self.assertEqual((code, rows['freeze_s_med']), (1, False))
        # another case's holds are not a pause's
        self.assertFalse(set(own) & set(verdicts('stall', case='sender-stall-2s')[1]))

    def repeats(self, name, case, *repeats, first=1):
        """MIN_RUNS live traces, each with these repeats of `case` (lists of frames) one after the other."""
        return self.plays(name, *((f'{case}#{i}', repeat) for i, repeat in enumerate(repeats, first)))  # `#0` left out

    def plays(self, name, *segments):
        """MIN_RUNS live traces, each playing these (label, frames) one after the other."""
        directory = self.dir / name
        directory.mkdir()
        frames, marks = [], []
        for label, repeat in segments:
            k0 = len(frames)
            frames += [(k0 + n, (k0 + n) / FPS, a, b) for n, (_, _, a, b) in enumerate(repeat)]
            marks += [{'name': f'k={label}', 'w': 1000.0 * (1000.0 + k0 / FPS)},
                      {'name': f'k={label}:done', 'w': 1000.0 * (1000.0 + (len(frames) - 1) / FPS)}]
        for run in range(rm.MIN_RUNS):
            write_trace(directory / f'r{run}', frames)
            meta = json.loads((directory / f'r{run}/meta.json').read_text(encoding='utf-8'))
            (directory / f'r{run}/meta.json').write_text(json.dumps({**meta, 'marks': marks}), encoding='utf-8')
        return [directory / f'r{run}' for run in range(rm.MIN_RUNS)]

    def test_repeats_without_a_value_disagree_though_every_run_has_one(self):
        good = trajectory(hitch=(0, 0), extrap=(0, 0))
        late = [(k, t, a, b and {**b, 'pos': player(t - 1.2)}) for k, t, a, b in good]
        hold = held()
        frozen = [(k, t, a, {**b, 'pos': hold[int(3.5 * FPS)][3]['pos']} if t > 3.5 else b) for k, t, a, b in hold]
        short = [(k, t, a, {**b, 'pos': (min(b['pos'][0], 13.0), 0.0)}) for k, t, a, b in hold]
        for case, whole, repeats, metrics in (
                ('clean', good, (good, late, late), ('lag_ms_med', 'pos_p95_cm', 'dv_p99_steady', 'jumps04_pm')),
                ('pause-2.0', hold, (hold, hold, frozen), ('freeze_s_med', 'rel_late_s_med')),
                ('pause-2.0', hold, (hold, hold, short), ('rel_late_s_med',))):
            with self.subTest(case=case, metrics=metrics):
                name = f'{case}-{len(metrics)}'
                headed = self.repeats(f'{name}-headed', case, whole, whole, whole)
                run_cli([*map(str, headed), '--write-reference', str(self.ref), '--sha', 'client=abc'])
                code, rows = self.check(*self.repeats(f'{name}-same', case, whole, whole, whole))
                self.assertEqual(code, 0, rows)
                code, rows = self.check(*self.repeats(f'{name}-broken', case, *repeats))
                self.assertEqual(code, 1, rows)
                for metric in metrics:
                    r = rows[case, metric]
                    self.assertIsNotNone(r['layer'], metric)
                    self.assertIs(r['ok'], False, metric)
                    self.assertRegex(r['why'], r"missing in (33|67)% of the layer's repeats or holds, 0% of", metric)

    def test_a_reference_whose_repeats_lack_a_value_as_often_agrees(self):
        good = trajectory(hitch=(0, 0), extrap=(0, 0))
        late = [(k, t, a, b and {**b, 'pos': player(t - 1.2)}) for k, t, a, b in good]
        headed = self.repeats('headed-partly', 'clean', good, good, late)
        run_cli([*map(str, headed), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        rows = self.check(*self.repeats('partly', 'clean', late, good, good))[1]
        self.assertIs(rows['clean', 'lag_ms_med']['ok'], True, rows)

    def test_a_run_that_ended_between_repeats_stopped_early(self):
        # a client that dies after its first repeat leaves one whole window and no later marks: nothing looks short
        good = [(k, t, a, b or {'pos': player(t - 0.2), 'extrap': False, 'corr': 0.0})  # drawn from each repeat's start
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))]
        headed = self.repeats('headed-three', 'clean', good, good, good)
        run_cli([*map(str, headed), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        whole = self.repeats('whole', 'clean', good, good, good)
        self.assertEqual(self.check(*whole)[0], 0)
        for name, inputs in (('one', self.repeats('one', 'clean', good)),
                             ('mixed', [*whole, *self.repeats('one-more', 'clean', good)])):
            with self.subTest(name):
                code, text = run_cli([*map(str, inputs), '--reference', str(self.ref)])
                early = [r for r in map(json.loads, text.splitlines()) if r['metric'] is None]
                self.assertEqual(code, 3, text)
                self.assertEqual({r['why'] for r in early}, {'stopped early: 1 of 3 repeats'})
                self.assertEqual(len(early), rm.MIN_RUNS)
        ref = json.loads(self.ref.read_text(encoding='utf-8'))
        self.assertEqual({r['repeats'] for r in ref['cases']['clean']['runs']}, {3})
        # a recording on its own plays its case once, as the rig does: no repeats to count
        self.assertNotIn('repeats', str(self.check(self.headed)[1].get(('clean', None))))

    def test_repeats_are_held_to_the_reference_run_with_the_most_in_each_case(self):
        good = [(k, t, a, b or {'pos': player(t - 0.2), 'extrap': False, 'corr': 0.0})
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))]

        def early(*inputs):
            code, text = run_cli([*map(str, inputs), '--reference', str(self.ref)])
            return code, sorted({(r['case'], r['why']) for r in map(json.loads, text.splitlines()) if r['metric'] is None})

        # one reference run of two repeats beside four of three: a layer of two stopped early, one of four did not
        headed = [*self.repeats('three', 'clean', good, good, good)[:4], self.repeats('two', 'clean', good, good)[0]]
        run_cli([*map(str, headed), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        self.assertEqual(early(*self.repeats('layer-two', 'clean', good, good)),
                         (3, [('clean', 'stopped early: 2 of 3 repeats')]))
        self.assertEqual(early(*self.repeats('layer-four', 'clean', good, good, good, good)), (0, []))
        # a run of two cases whose second one ended after its first repeat: that case alone stopped early
        both = [(f'{case}#{i}', good) for case in ('clean', 'n3') for i in (1, 2, 3)]
        run_cli([*map(str, self.plays('both', *both)), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        self.assertEqual(early(*self.plays('second-cut', *both[:4])), (3, [('n3', 'stopped early: 1 of 3 repeats')]))

    @unittest.skipUnless((SCRIPT.parent / 'cases.json').exists(), 'the shared case spec is not in this tree')
    def test_every_case_that_holds_a_hop_past_the_threshold_is_a_pause(self):
        cases = json.loads((SCRIPT.parent / 'cases.json').read_text(encoding='utf-8'))['cases']
        long = {c['name'] for c in cases if 'hold' in c and c['hold']['ms'] >= 1000 * rm.HOLD}
        self.assertEqual(long, set(rm.PAUSE_CASES))

    def offsets(self, name, *cms, case='clean'):
        """A run per offset, B drawn that many cm sideways of A throughout."""
        directory = self.dir / name
        directory.mkdir()
        for seed, cm in enumerate(cms):
            write_recording(directory / f'{case}__60fps_s{seed}.jsonl', [
                (k, t, a, b and {**b, 'pos': (b['pos'][0], b['pos'][1] + cm / 100)})
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0), wobble=0.002 * (seed + 1))])
        return directory

    def test_one_outlying_reference_run_widens_no_tolerance_it_decides(self):
        # four reference runs drawn 5 cm aside and one 40 cm: its spread alone would let a layer at 13 cm pass
        run_cli([str(self.offsets('outlier', 5, 5, 5, 5, 40)), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        code, rows = self.check(self.offsets('far', 13, 13, 13, 13, 13))
        self.assertEqual(code, 3, rows)
        for metric in ('pos_p50_cm', 'pos_p95_cm'):
            r = rows['clean', metric]
            self.assertIsNone(r['ok'], metric)
            self.assertRegex(r['why'], r'^one reference run, clean__60fps_s4, holds most of its spread', metric)
        # a layer like the four runs passes on P50 either way; on P95 it fails against the 40 cm the fifth run makes the
        # pooled value and passes without that run, so that is left to more runs too
        code, rows = self.check(self.offsets('near', 5, 5, 5, 5, 5))
        self.assertEqual((rows['clean', 'pos_p50_cm']['ok'], rows['clean', 'pos_p95_cm']['ok']), (True, None))
        self.assertRegex(rows['clean', 'pos_p95_cm']['why'], r'^one reference run, clean__60fps_s4')

    def test_a_case_played_otherwise_than_the_reference_is_no_agreement(self):
        # the other play is drawn 300 ms later, so its metrics would disagree if they were compared
        for name, play, late in (('ref', 'reverse', 0.2), ('layer', 'zigzag', 0.5), ('same', 'reverse', 0.2)):
            directory = self.dir / name
            directory.mkdir()
            for seed in range(rm.MIN_RUNS):
                write_recording(directory / f'clean__{play}_s{seed}.jsonl', [
                    (k, t, a, b and {**b, 'pos': player(t - late)})
                    for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))])
        run_cli([str(self.dir / 'ref'), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        code, rows = self.check(self.dir / 'layer')
        self.assertEqual((code, rows['clean', None]['why']), (3, 'the layer plays zigzag, the reference reverse'))
        self.assertEqual([metric for case, metric in rows if case == 'clean'], [None])
        self.assertEqual(self.check(self.dir / 'same')[0], 0)

    def test_runs_named_by_their_seed_alone_are_repeats(self):
        directory = self.dir / 'seeds'
        directory.mkdir()
        for seed in range(rm.MIN_RUNS):
            write_recording(directory / f'clean__s{seed}.jsonl', trajectory(hitch=(0, 0), extrap=(0, 0)))
        self.assertEqual(run_cli([str(directory), '--write-reference', str(self.dir / 's.json'), '--sha', 'client=abc'])[0], 0)

    def test_a_matrixs_scenarios_are_no_repeats_of_one_case(self):
        # six scenarios of one condition, one of them drawn 300 ms later: as repeats of `clean` they passed
        directory = self.dir / 'matrix'
        directory.mkdir()
        for i, scenario in enumerate(('startstop', 'reverse', 'turn90', 'zigzag', 'turn-stop', 'cold-start')):
            write_recording(directory / f'clean__{scenario}.jsonl', [
                (k, t, a, b and {**b, 'pos': player(t - (0.5 if i == 1 else 0.2))})
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))])
        for options in (('--reference', str(self.ref)), ('--write-reference', str(self.dir / 'm.json'), '--sha', 'client=abc')):
            with self.subTest(option=options[0]):
                with self.assertRaisesRegex(SystemExit, 'clean: its recordings play 6 different things'):
                    run_cli([str(directory), *options])
                self.assertEqual(run_cli([str(directory), *options], rm.cli)[0], 2)

    def test_a_constant_lag_shift_is_given_or_fitted(self):
        directory = self.dir / 'shifted'
        directory.mkdir()
        for seed in range(rm.MIN_RUNS):
            write_recording(directory / f'clean__60fps_s{seed}.jsonl', [
                (k, t, a, b and {**b, 'pos': player(t - 0.25)})
                for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))])
        self.assertIs(self.check(directory)[1]['clean', 'lag_ms_med']['ok'], False)
        for shift in ('50', 'fit'):
            lag = self.check(directory, options=('--lag-shift', shift))[1]['clean', 'lag_ms_med']
            self.assertIs(lag['ok'], True)
            self.assertAlmostEqual(lag['shift'], 50, delta=2)

    def test_a_fitted_lag_shift_reads_only_the_cases_that_are_compared(self):
        # `n3` played otherwise, or with one run only, is not judged, so its 100 ms more lag moves no shift
        def write(directory, case, play, late, runs):
            directory.mkdir(exist_ok=True)
            for seed in range(runs):
                write_recording(directory / f'{case}__{play}_s{seed}.jsonl', [
                    (k, t, a, b and {**b, 'pos': player(t - late)})
                    for k, t, a, b in trajectory(hitch=(0, 0), extrap=(0, 0))])
        ref = self.dir / 'two.json'
        write(self.dir / 'ref', 'clean', 'reverse', 0.2, rm.MIN_RUNS)
        write(self.dir / 'ref', 'n3', 'reverse', 0.2, rm.MIN_RUNS)
        run_cli([str(self.dir / 'ref'), '--write-reference', str(ref), '--sha', 'client=abc'])
        for name, play, runs in (('other', 'zigzag', rm.MIN_RUNS), ('one', 'reverse', 1)):
            with self.subTest(n3=name):
                write(self.dir / name, 'clean', 'reverse', 0.2, rm.MIN_RUNS)
                write(self.dir / name, 'n3', play, 0.3, runs)
                code, text = run_cli([str(self.dir / name), '--reference', str(ref), '--lag-shift', 'fit'])
                rows = {(r['case'], r['metric']): r for r in map(json.loads, text.splitlines())}
                self.assertEqual((code, rows['clean', 'lag_ms_med']['ok']), (3, True))

    def test_repeats_in_one_input_are_one_run_and_slow_observers_are_left_out(self):
        (_, raw), = rm.measure_raw(rm.from_recording(self.headed / 'clean__60fps_s0.jsonl'))
        windows = [('x/r1', 'pause#0', raw), ('x/r1', 'pause#1', raw), ('x/r2', 'pause#0', raw)]
        runs, dropped = rm.case_runs(windows)
        self.assertEqual([(name, r['runs']) for name, r in runs['pause']], [('r1', 1), ('r2', 1)])
        runs, dropped = rm.case_runs(windows, min_fps=FPS + 1)
        self.assertEqual((runs['pause'], [d['input'] for d in dropped['pause']]), ([], ['r1', 'r2']))

    def test_a_short_repeat_right_after_another_case_is_left_out_when_others_follow(self):
        # the observer still draws the first repeat on the clock and the delay of the case before: after one with a
        # shorter path the median position error of a pause was three times that of the repeats that follow it
        (_, raw), = rm.measure_raw(rm.from_recording(self.headed / 'clean__60fps_s0.jsonl'))
        after, own = {**raw, 'errs': [0.29] * 9}, {**raw, 'errs': [0.08] * 9}

        def kept(*windows, lost=()):
            runs, dropped = rm.case_runs([('r1', f'pause-1.0#{i}', w) for i, w in windows],
                                         lost=[('r1', f'pause-1.0#{i}') for i in lost])
            self.assertEqual(len(dropped['pause-1.0']), len(lost))
            return [r['errs'] for _, r in runs['pause-1.0']]

        self.assertEqual(kept((0, after), (1, own), (2, own)), [[0.08] * 18])
        self.assertEqual(kept((0, after)), [[0.29] * 9])  # the only one played
        self.assertEqual(kept((0, after), lost=(1, 2)), [])  # those that follow gave no window: nothing to measure
        self.assertEqual(kept((1, own), lost=(0,)), [[0.08] * 9])  # a lost one is listed all the same
        long = {**after, 'window_s': rm.SETTLE_WINDOW}  # leaves out its own first seconds
        self.assertEqual(kept((0, long), (1, own)), [[0.29] * 9 + [0.08] * 9])
        # another case of the same input played once keeps its own
        runs, _ = rm.case_runs([('r1', 'pause-1.0#0', after), ('r1', 'pause-1.0#1', own), ('r1', 'pause-2.0#0', after)])
        self.assertEqual([r['errs'] for _, r in runs['pause-2.0']], [[0.29] * 9])

    def test_a_player_undrawn_in_a_first_repeat_left_out_disagrees(self):
        hold = held()
        aside = [(k, t, a, {**b, 'pos': (b['pos'][0], b['pos'][1] + 0.29)}) for k, t, a, b in hold]
        gone = [(k, t, a, None if 2.0 < t < 4.0 else b) for k, t, a, b in hold]
        never = [(k, t, a, None) for k, t, a, _ in hold]
        headed = self.repeats('first-headed', 'pause-2.0', hold, hold, hold, first=0)
        run_cli([*map(str, headed), '--write-reference', str(self.ref), '--sha', 'client=abc'])
        for name, first, code in (('same', hold, 0), ('aside', aside, 0), ('gone', gone, 1), ('never', never, 3)):
            with self.subTest(name):
                got, rows = self.check(*self.repeats(f'first-{name}', 'pause-2.0', first, hold, hold, first=0))
                self.assertEqual(got, code, rows)
                self.assertIs(rows['pause-2.0', 'undrawn_share']['ok'], name != 'gone')

    def test_a_reference_names_the_builds_it_was_recorded_on(self):
        with self.assertRaises(SystemExit) as e:
            run_cli([str(self.headed), '--write-reference', str(self.dir / 'x.json')])
        self.assertEqual(e.exception.code, 2)


class StartTest(unittest.TestCase):
    """A layer's starts against a reference's, on runs of `s62`'s length."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = Path(cls.tmp.name)
        cls.ref, cls.old_ref = cls.dir / 'new.json', cls.dir / 'old.json'
        cls.headed = cls.runs('headed')
        for ref, options in ((cls.ref, ['--new-session']), (cls.old_ref, [])):
            run_cli([str(cls.headed), '--write-reference', str(ref), '--sha', 'client=abc', *options])

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    @staticmethod
    def drawn(t, x):
        """The ghost of a player at `x`."""
        return {'pos': (x, 0.0), 'extrap': False, 'corr': 0.0}

    @staticmethod
    def shaky(t, x):
        """A 3 Hz wobble across the way over the first 24 s."""
        return {'pos': (x, 0.15 * math.sin(6 * math.pi * t) if t < 24 else 0.0), 'extrap': False, 'corr': 0.0}

    @classmethod
    def runs(cls, name, secs=(58,) * rm.MIN_RUNS, ghost=None, clock=None, still_from=math.inf, band=None, at=None):
        """A run of each of `secs` of a jog out, a stand and a jog back, 3, 1 and 3 s and 1 s more (or the player at
        `at(t)`), drawn 0.2 s late; the player stands from `still_from`."""
        def shuttle(t):
            t = min(max(t, 0.0), still_from)
            u = t % 8.0
            return 6.0 * (min(u, 3.0) - min(max(u - 4.0, 0.0), 3.0))

        at = at or shuttle

        directory = cls.dir / name
        directory.mkdir()
        for seed, end in enumerate(secs):
            write_recording(directory / f'clean__60fps_s{seed}.jsonl',
                            [(k, k / FPS, (at(k / FPS), 0.0), (ghost or cls.drawn)(k / FPS, at(k / FPS - 0.2)))
                             for k in range(end * FPS)], clock=clock, **({'band': band} if band else {}))
        return directory

    def check(self, layer, *options, ref=None):
        code, text = run_cli([str(layer), '--reference', str(ref or self.ref), *options])
        return code, {r['metric']: r for r in map(json.loads, text.splitlines())}

    def test_a_start_decides_only_between_runs_on_a_new_session(self):
        shaky = self.runs('shaky', ghost=self.shaky)
        code, rows = self.check(shaky, '--new-session')
        self.assertEqual((code, rows['start_jumps04_pm']['ok'], rows['jumps04_pm']['ok']), (1, False, True))
        for options, ref in (([], self.ref), (['--new-session'], self.old_ref)):
            code, rows = self.check(shaky, *options, ref=ref)
            self.assertEqual((code, rows['start_jumps04_pm']['ok'], rows['jumps04_pm']['ok']), (0, None, True))
        # each run of the rig connects anew
        self.assertEqual(self.check(self.runs('rig', ghost=self.shaky, clock='rig'))[0], 1)

    def test_a_live_run_tells_that_its_case_began_on_a_new_session(self):
        flows = {'cases': [{'label': 'clean', 'flows': {'a': 1, 'b': 1}}]}
        reply = {'replies': {'clean.reconnect': {'authenticated': 1.0}}}
        self.assertEqual(rm.reconnected({**flows, **reply}), ('clean', 'clean'))
        old = ({}, {'cases': [{'label': 'clean', 'flows': {'a': 0, 'b': 1}}]}, {'cases': [{'label': 'n3', 'flows': {'a': 1}}]},
               {'replies': {'clean.reconnect': 'reconnect failed: timeout'}})
        frames = [(k, k / FPS, (6.0 * abs((k / FPS + 4) % 8 - 4), 0.0),
                   self.shaky(k / FPS, 6.0 * abs((k / FPS + 3.8) % 8 - 4))) for k in range(58 * FPS)]
        for write in (write_trace, write_pair):
            path = self.dir / write.__name__
            write(path, frames)
            meta = {'marks': [{'name': 'k=clean', 'w': 1000.0 * 1000}, {'name': 'done', 'w': 1000.0 * 1058}]}
            for told, fresh in ((flows, 1), (reply, 1), *((m, 0) for m in old)):
                with self.subTest(write=write.__name__, told=told):
                    (path / 'meta.json').write_text(json.dumps(
                        {**meta, **told, 'replies': {'aWallet': WALLET, **told.get('replies', {})}}), encoding='utf-8')
                    ref = self.dir / 'live.json'
                    run_cli([str(path), '--write-reference', str(ref), '--sha', 'client=abc'])
                    values = json.loads(ref.read_text(encoding='utf-8'))['cases']['clean']['values']
                    self.assertEqual((values['fresh'], values['start_jumps04_pm'] is not None), (fresh, bool(fresh)))

    def test_a_run_that_opens_in_the_band_of_the_case_before_gives_no_start(self):
        # the band for the case's first 6 s, as the observer's delay glides from the case before, then the case's own
        for name, first, own, fresh in (('near', 0.1, 0.1, True), ('new', -1.0, 0.1, True), ('far', 0.2, 0.2, True),
                                        ('from-far', 0.2, 0.1, False), ('from-near', 0.1, 0.2, False)):
            for clock in ('rig', None):
                with self.subTest(name=name, clock=clock):
                    path = self.dir / f'{name}-{clock}.jsonl'
                    write_recording(path, [(k, k / FPS, (6.0 * abs((k / FPS + 4) % 8 - 4), 0.0),
                                            self.drawn(k / FPS, 6.0 * abs((k / FPS + 3.8) % 8 - 4)))
                                           for k in range(58 * FPS)],
                                    band=lambda t: {'interval': first if t < 6 else own}, clock=clock)
                    code, text = run_cli([str(path), '--new-session', '--write-reference', str(self.dir / 'one.json'),
                                          '--sha', 'client=abc'])
                    values = json.loads((self.dir / 'one.json').read_text(encoding='utf-8'))['cases'][f'{name}-{clock}']
                    # the rig's observer has no case before
                    self.assertEqual(values['values']['fresh'], int(fresh or clock == 'rig'))

    def test_a_rough_start_on_the_rig_decides_in_whatever_band_it_opens(self):
        for name, until in (('own', 0.0), ('first-frames', 1.3), ('first-seconds', 6.0)):
            with self.subTest(name=name):
                rig = self.runs(f'rig-{name}', ghost=self.shaky, clock='rig',
                                band=lambda t, until=until: {'interval': 0.2 if t < until else 0.1})
                code, rows = self.check(rig)
                self.assertEqual((code, rows['start_jumps04_pm']['ok']), (1, False))

    def test_a_cell_takes_no_start_of_an_older_session(self):
        def raws(fresh):
            raw = rm.measure_raw(rm.from_recording(next(self.headed.iterdir())))[0][1]
            return [{**raw, 'fresh': f, 'start': {**raw['start'], 'jumps': 90}} for f in fresh]

        old, new = rm.cell(raws([False] * 5)), rm.cell(raws([True] * 5))
        self.assertTrue(math.isnan(old['start_jumps04_pm']))
        self.assertGreater(new['start_jumps04_pm'], 0)
        for layer, headed, why in ((old, old, 'too little live data'), (old, new, 'only 0 runs on a new session'),
                                   (new, old, 'too little live data')):
            r = rm.agree(layer, headed, 'clean')['start_jumps04_pm']
            self.assertEqual((r['ok'], r['why']), (None, why))
        self.assertIs(rm.agree(new, new, 'clean')['start_jumps04_pm']['ok'], True)
        # an older repeat beside a new one leaves the run no start
        runs, _ = rm.case_runs([('x', 'clean#0', raws([True])[0]), ('x', 'clean#1', raws([False])[0])])
        self.assertEqual(rm.cell([raw for _, raw in runs['clean']])['fresh'], 0)

    def test_a_start_with_too_little_live_data_says_so_and_neither_passes_nor_fails(self):
        live = self.runs('four live', secs=(58,) * (rm.MIN_RUNS - 1))
        ref = self.dir / 'four live.json'
        run_cli([str(live), '--new-session', '--write-reference', str(ref), '--sha', 'client=abc'])
        for name, ghost in (('like it', None), ('rough', self.shaky)):
            with self.subTest(layer=name):
                code, rows = self.check(self.runs(f'{name} beside four', ghost=ghost), '--new-session', ref=ref)
                for metric in (m for m in rows if m and m.startswith('start_')):
                    r = rows[metric]
                    self.assertEqual((r['ok'], r['why'], r.get('live_runs')), (None, 'too little live data', 4), metric)
                self.assertAlmostEqual(rows['start_lag_ms_med']['headed'], 200, delta=5)  # the case and its start are kept
                # the steady part keeps its rule: four runs decide nothing there either, and no start fails the case
                self.assertEqual((code, rows['jumps04_pm']['why']), (3, f'n<{rm.MIN_RUNS}: would pass'))

        def raws(fresh):
            raw = rm.measure_raw(rm.from_recording(next(self.headed.iterdir())))[0][1]
            return [{**raw, 'fresh': f, 'start': {**raw['start'], 'jumps': 90}} for f in fresh]

        # four of six live runs on a new session, against a layer with five
        layer, headed = rm.cell(raws([True] * 5)), rm.cell(raws([True] * 4 + [False] * 2))
        r = rm.agree(layer, headed, 'j30-both')['start_jumps04_pm']
        self.assertEqual((r['ok'], r['why'], r.get('live_runs')), (None, 'too little live data', 4))
        # five live ones judge it, and too few of the layer's are not the live data's
        self.assertIs(rm.agree(layer, layer, 'j30-both')['start_jumps04_pm']['ok'], True)
        r = rm.agree(headed, layer, 'j30-both')['start_jumps04_pm']
        self.assertEqual((r['ok'], r['why']), (None, 'only 4 runs on a new session'))

    def test_a_player_lost_in_the_start_disagrees_on_any_session(self):
        def lost(since, until):
            return lambda t, x: None if since < t < until else self.drawn(t, x)

        for name, ghost, share in (('gone', lost(20, 99), 0.66), ('back', lost(3, 23), 0.357)):
            with self.subTest(name=name):
                code, rows = self.check(self.runs(name, ghost=ghost))
                self.assertEqual((code, rows['undrawn_share']['ok']), (1, False))
                self.assertAlmostEqual(rows['undrawn_share']['layer'], share, delta=0.01)
                self.assertNotIn(None, rows)  # no run is left out

    def test_a_player_lost_in_a_case_passes_no_check_with_slow_observers_left_out(self):
        def trace(name, until=58):
            """`clean`, then `n1`, 58 s each; B draws A in `n1` for `until` s, and where it loses A, with one frame of
            0.5 s before, so that its rate over the frames that draw A is under 58."""
            def x(t):
                return 6.0 * (min(max(t, 0.0) % 8.0, 3.0) - min(max(max(t, 0.0) % 8.0 - 4.0, 0.0), 3.0))

            path = self.dir / name
            write_trace(path, [(k, k / FPS, (x(k / FPS), 0.0),
                                None if k >= (58 + until) * FPS else self.drawn(k / FPS, x(k / FPS - 0.2)))
                               for k in range(116 * FPS) if until == 58 or not 57.4 + until < k / FPS < 57.9 + until])
            meta = json.loads((path / 'meta.json').read_text(encoding='utf-8'))
            meta['marks'] = [{'name': f'k={case}{end}', 'w': 1000.0 * (1000.0 + t)} for case, end, t in (
                ('clean', '', 0), ('clean', ':done', 58), ('n1', '', 58), ('n1', ':done', 116))]
            (path / 'meta.json').write_text(json.dumps(meta), encoding='utf-8')
            return str(path)

        good, ref, fast = [trace(f'drawn-{i}') for i in range(rm.MIN_RUNS)], self.dir / 'n1.json', ('--min-fps', '58')
        # a run with no rate, or a full one, is judged; the long frame puts the last one under 58
        for until, fast_code in ((0, 1), (6, 1), (28, 3)):
            lost = trace(f'lost-{until}', until)
            run_cli([*good, lost, *fast, '--write-reference', str(ref), '--sha', 'client=abc'])
            n1 = json.loads(ref.read_text(encoding='utf-8'))['cases']['n1']
            with self.subTest(until=until):
                self.assertEqual((n1['n'], n1['dropped']),
                                 (rm.MIN_RUNS, [{'input': f'lost-{until}', 'why': 'loses the player'}]))
            for options, expected in (((), 1), (fast, fast_code)):
                with self.subTest(until=until, options=options):
                    code, text = run_cli([*good, lost, *options, '--reference', str(ref)])
                    rows = {(r['case'], r['metric']): r for r in map(json.loads, text.splitlines())}
                    self.assertEqual((code, rows['n1', 'undrawn_share']['ok']), (expected, expected == 3))
                    self.assertTrue(rows['clean', 'undrawn_share']['ok'])

    def test_a_slow_observer_that_loses_the_player_is_listed_and_passes_no_check(self):
        def x(t):
            return 6.0 * abs((t + 4.0) % 8.0 - 4.0)

        def traces(name, runs, repeats=1, secs=58):
            """A live trace of each (`keep(k)`, seconds without A from 40 s on), `clean` played `repeats` times."""
            paths = [self.dir / f'{name} {i}' for i in range(len(runs))]
            for path, (keep, lost) in zip(paths, runs):
                write_trace(path, [(k, k / FPS, (x(k / FPS), 0.0),
                                    None if 0 < k / FPS - 40 < lost else self.drawn(k / FPS, x(k / FPS - 0.2)))
                                   for k in range(repeats * secs * FPS) if keep(k)])
                meta = json.loads((path / 'meta.json').read_text(encoding='utf-8'))
                meta['marks'] = [{'name': f'k=clean#{n}{end}', 'w': 1000.0 * (1000.0 + (n + bool(end)) * secs)}
                                 for n in range(repeats) for end in ('', ':done')]
                (path / 'meta.json').write_text(json.dumps(meta), encoding='utf-8')
            return [str(path) for path in paths]

        good = [(lambda k: True, 0)] * rm.MIN_RUNS

        def near(k):  # 57.6 frames a second
            return k % 10

        def half(k):
            return k % 2 == 0

        for name, layer, lost, played in (
                ('each slow run', good + [(half, 1.0)] * 5, 5, {}),
                ('one near the limit', good + [(near, 1.0)], 1, {}),
                ('one beside slow runs', good + [(near, 1.0)] + [(half, 0)] * 5, 1, {}),
                ('one of three repeats', good[1:] + [(half, 0.33)], 1, {'repeats': 3, 'secs': 16}),
                ('one for a moment', good[1:] + [(half, 0.2)], 1, {})):
            with self.subTest(name=name):
                ref = self.dir / f'{name}.json'
                headed = traces(f'{name}, headed', good, **played)
                run_cli([*headed, '--write-reference', str(ref), '--sha', 'client=abc'])
                code, text = run_cli([*traces(name, layer, **played), '--reference', str(ref), '--min-fps', '58'])
                self.assertEqual((code, text.count('"why": "loses the player"')), (3, lost))

    def test_a_run_without_frame_times_passes_no_check_with_slow_observers_left_out(self):
        layer = self.runs('no dt')
        for path in layer.iterdir():
            rows = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]
            write_jsonl(path, [{k: v for k, v in r.items() if k != 'dt'} for r in rows])
        code, text = run_cli([str(layer), '--reference', str(self.ref), '--min-fps', '58'])
        self.assertEqual((code, text.count('"why": "records no frame time"')), (3, rm.MIN_RUNS))

    def test_a_case_is_measured_as_most_of_its_runs(self):
        ref = self.dir / 'short.json'
        run_cli([str(self.runs('most short', secs=(48, 48, 58))), '--write-reference', str(ref), '--sha', 'client=abc'])
        case = json.loads(ref.read_text(encoding='utf-8'))['cases']['clean']
        self.assertEqual((case['n'], case['values']['split'], [d['input'] for d in case['dropped']]),
                         (2, False, ['clean__60fps_s2']))

    def test_a_start_metric_that_the_reference_lacks_makes_no_exit_code(self):
        ref = json.loads(self.ref.read_text(encoding='utf-8'))
        case = ref['cases']['clean']
        case['values']['start_stop_over_max_cm_med'] = None
        for run in case['runs']:
            run['start_stop_over_max_cm'] = None
        path = self.dir / 'no stop.json'
        path.write_text(json.dumps(ref), encoding='utf-8')
        self.assertEqual(self.check(self.headed, '--new-session', ref=path)[0], 0)

    def test_events_of_the_start_alone_disagree(self):
        def overshoot(t, x):
            # past the stop at 18 m, over the second that the player stands there
            u = (t - 0.2) % 8.0
            return self.drawn(t, x + (0.6 * math.sin(math.pi * (u - 3.0)) if t < 24 and 3.0 < u < 4.0 else 0.0))

        def corrected(t, x):
            return {**self.drawn(t, x), 'corr': 0.5 if t < 24 and t % 1.0 < 0.3 else 0.0}

        def extrapolated(t, x):
            return {**self.drawn(t, x), 'extrap': t < 24 and t % 2.0 < 0.4}

        for ghost, metric in ((overshoot, 'stop_over_max_cm_med'), (corrected, 'corr025_pm'), (extrapolated, 'hole300_pm')):
            with self.subTest(metric=metric):
                code, rows = self.check(self.runs(metric, ghost=ghost), '--new-session')
                self.assertEqual((code, rows[f'start_{metric}']['ok'], rows[metric]['ok']), (1, False, True))

    @classmethod
    def near_cut(cls, name, last, first_over=0.04, last_over=0.12):
        """Runs that jog 6 m/s from 10 to 14 s and from 21 s to a stop at `last` s, beside the start's end at 26 s, then
        shuttle from 30 s on; drawn 0.2 s late, `first_over` and `last_over` m past those two stops."""
        def at(t):
            u = (t - 30.0) % 8.0 if t >= 30.0 else 0.0
            return (6.0 * (min(max(t - 10.0, 0.0), 4.0) + min(max(t - 21.0, 0.0), last - 21.0)) +
                    (6.0 * (min(u, 3.0) - min(max(u - 4.0, 0.0), 3.0)) if t >= 30.0 else 0.0))

        def bump(t, stop, m):
            return m * math.sin(math.pi * (t - stop - 0.2) / 0.3) if 0.2 <= t - stop < 0.5 else 0.0

        return cls.runs(name, ghost=lambda t, x: cls.drawn(t, x + bump(t, 14.0, first_over) + bump(t, last, last_over)),
                        at=at)

    def test_a_stop_beside_the_starts_end_cut_on_one_side_is_no_disagreement(self):
        # alike on both sides: 4 cm past the first stop, 12 cm past the second, which only the side stopping at 24.8 s
        # reads before the start ends; with 60 cm past the first stop the layer fails whatever the second would read
        for ref_last, layer_last, first in ((24.8, 25.0, 0.04), (25.0, 24.8, 0.04), (24.8, 25.0, 0.6)):
            with self.subTest(ref_last=ref_last, layer_last=layer_last, first=first):
                tag = f'{ref_last}-{layer_last}-{first}'
                ref = self.dir / f'near-cut-{tag}.json'
                run_cli([str(self.near_cut(f'near-ref-{tag}', ref_last)), '--new-session', '--write-reference', str(ref),
                         '--sha', 'client=abc'])
                code, rows = self.check(self.near_cut(f'near-layer-{tag}', layer_last, first_over=first),
                                        '--new-session', ref=ref)
                r = rows['start_stop_over_max_cm_med']
                if first == 0.04:
                    self.assertEqual((code, r['ok']), (0, None), rows)
                    self.assertRegex(r['why'], "stops too near the start's end, 25 s in")
                else:
                    self.assertEqual((code, r['ok']), (1, False), rows)

    def test_a_run_too_short_for_a_start_stays_out_of_a_case_that_has_one(self):
        # 46 s are over 80 % of the reference's 56 s, but the start would count in the steady part
        mixed = self.runs('mixed', secs=(58,) * 5 + (48,), ghost=self.shaky)
        code, rows = self.check(mixed)
        self.assertEqual((code, rows[None]['input'], rows[None]['why']),
                         (3, 'clean__60fps_s5', 'stopped early: 46.0 s, too short to measure its start apart'))
        self.assertEqual((rows['jumps04_pm']['ok'], rows['jumps04_pm']['layer']), (True, 0.0))
        ref = self.dir / 'mixed.json'
        run_cli([str(mixed), '--write-reference', str(ref), '--sha', 'client=abc'])
        case = json.loads(ref.read_text(encoding='utf-8'))['cases']['clean']
        self.assertEqual((case['n'], case['values']['jumps04_pm'], [d['input'] for d in case['dropped']]),
                         (5, 0.0, ['clean__60fps_s5']))

    def test_a_player_that_stands_after_its_start_is_measured_whole(self):
        still = self.runs('still', secs=(58,), still_from=23.0)
        (_, m), = rm.measure(rm.from_recording(next(still.iterdir())))
        self.assertEqual((m['secs'], m['lag_ms']), (56.0, 200))
        self.assertTrue(math.isnan(m['start_lag_ms']))
        code, rows = self.check(self.dir / 'still')
        self.assertEqual((code, rows[None]['why']), (3, 'nothing to measure after its start'))

    def test_the_fewest_frames_a_second_may_fall_in_the_start(self):
        path = self.runs('slow', secs=(58,)) / 'clean__60fps_s0.jsonl'
        rows = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]
        kept = [r for r in rows if r['type'] != 'frame' or r['t'] >= 1020.0 or r['i'] % 4 == 0]
        for r, after in zip(kept[1:], kept[2:]):
            after['dt'] = after['t'] - r['t']
        write_jsonl(path, kept)
        code, text = run_cli([str(path), '--reference', str(self.ref), '--min-fps', '58'])
        self.assertIn('dropped: ', text)


def a_cell(**values):
    """A synthetic cell: MIN_RUNS runs on each side unless `n` says otherwise."""
    return {'n': rm.MIN_RUNS, **values}


class AgreeTest(unittest.TestCase):
    """The threshold table, each metric at its tolerance and just past it: (metric, case, headed value, the
    tolerance the reference's run-to-run spread allows there)."""
    TABLE = [
        ('dv_p99_steady', None, 1.0, 1.4), ('dv_p99_steady', None, 6.0, 1.8),
        ('jumps04_pm', None, 20.0, 8.0), ('jumps04_pm', None, 100.0, 20.0),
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
        ('corr025_per_hold', 'pause-1.0', 1.0, 0.5), ('corr025_per_hold', 'pause-3.0', 2.0, 0.6),
        ('tier_per_hold', 'pause-1.0', 0.0, 0.5), ('tier_per_hold', 'pause-1.0', 3.0, 0.9),
        ('dv_p99_steady', 'wifi-spike', 1.0, 1.4), ('dv_p99_steady', 'dl-burst', 1.0, 1.4),
        ('corr025_pm', 'n3', 2.0, 2.5), ('rel_peak_med', 'pause-1.0', 5.0, 1.0), ('rel_dv_max_med', 'pause-1.0', 5.0, 1.5),
        ('rel_back_cm_med', 'pause-3.0', 2.0, 5.0), ('rel_back_cm_med', 'pause-1.0', 20.0, 10.0),
        ('rel_over_cm_med', 'pause-1.0', 20.0, 10.0),
        ('freeze_s_med', 'pause-1.0', 0.43, 0.10), ('freeze_s_med', 'pause-3.0', 2.45, 0.1225),
        ('rel_peak_med', 'pause-1.0', 13.7, 1.37), ('rel_dv_max_med', 'pause-1.0', 12.9, 1.935),
        ('rel_fast_s_med', 'pause-3.0', 0.0, 0.10), ('rel_fast_s_med', 'pause-2.0', 1.2, 0.12),
        ('rel_late_s_med', 'pause-1.0', 0.18, 0.10), ('rel_late_s_med', 'pause-3.0', 4.7, 0.47),
        ('rel_back_cm_med', 'pause-1.0', 0.0, 5.0), ('rel_back_cm_med', 'pause-3.0', 57.5, 46.0),
        ('rel_over_cm_med', 'pause-1.0', 2.6, 4.0),
        ('start_jumps04_pm', None, 20.0, 16.0), ('start_jumps04_pm', None, 60.0, 33.0),
        ('start_dv_p99_steady', None, 0.5, 1.5), ('start_dv_p99_steady', None, 10.0, 4.5),
        ('start_back_pm', None, 2.0, 7.0), ('start_back_pm', None, 20.0, 10.0),
        ('start_stop_over_max_cm_med', None, 2.0, 4.0), ('start_stop_over_max_cm_med', None, 20.0, 10.0),
        ('start_hole300_pm', None, 0.0, 3.5), ('start_hole300_pm', None, 10.0, 8.0),
        ('start_corr025_pm', None, 0.0, 4.0), ('start_corr025_pm', None, 10.0, 7.0),
        ('start_tier_pm', None, 0.0, 5.0), ('start_tier_pm', None, 20.0, 7.0),
        ('start_undrawn_share', None, 0.0, 0.002),
        ('undrawn_share', None, 0.0, 0.002), ('resyncs', None, 1.0, 2.0), ('resyncs', None, 30.0, 9.0),
    ]
    NEEDS = {r.metric: r.needs for r in rm.AGREE}

    def check(self, metric, case, headed, layer, ok, shift=0.0, n=None, layer_name=None):
        n = n or self.NEEDS[metric](case)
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
                past = tol * 0.01 + min(0.001, tol)
                self.assertLess(self.check(metric, case, headed, headed + tol + past, False)['margin'], 0)
                self.check(metric, case, headed, headed - tol - past, False)

    def test_the_table_reaches_the_floor_and_the_fraction_of_every_rule(self):
        for rule in rm.AGREE:
            for case in {None, *rule.cases}:
                if isinstance(case, tuple):  # one layer's own, below
                    continue
                kind, floor, frac = rule.at(case)
                if kind not in ('tol', 'zero'):
                    continue
                rows = [(headed, tol) for metric, c, headed, tol in self.TABLE if metric == rule.metric
                        and (c == case if case else c not in rule.cases)]
                if floor:
                    self.assertTrue(any(tol == floor > frac * h for h, tol in rows), (rule.metric, case, 'floor'))
                if frac:
                    self.assertTrue(any(tol > floor for _, tol in rows), (rule.metric, case, 'fraction'))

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

    def test_the_cases_of_loss_episodes_need_ten_runs(self):
        for metric in ('jumps04_pm', 'dv_p99_steady'):
            for case, runs in (('n3', 10), ('dl-burst', 10), ('mobile-4g-both', 10), ('j30-both', 5)):
                with self.subTest(metric=metric, case=case):
                    self.check(metric, case, 10.0, 90.0, False, n=runs)
                    self.assertEqual(self.check(metric, case, 10.0, 90.0, None, n=runs - 1)['why'],
                                     f'n<{runs}: would fail')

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

    def test_position_is_held_to_the_spread_of_the_references_own_runs(self):
        # one rule on every case, as wide as its runs spread: z s sqrt(1/m + 1/n), at least the floor
        for case in ('clean', 'n3', 'mobile-4g-both', 'pause-2.0'):
            for metric, floor, z in (('pos_p50_cm', 0.3, 2.5), ('pos_p95_cm', 1.4, 3.0), ('start_pos_p95_cm', 2.3, 3.0)):
                for s, m, n in ((2.0, 5, 5), (2.0, 20, 26), (40.0, 5, 8), (0.01, 5, 5)):
                    with self.subTest(case=case, metric=metric, s=s, m=m, n=n):
                        tol = max(floor, z * s * math.sqrt(1 / m + 1 / n))
                        headed = {'n': n, metric: 10.0, 'sd': {metric: s}}
                        r = rm.agree({'n': m, metric: 10.0 + tol}, headed, case)[metric]
                        self.assertEqual((r['ok'], round(r['tol'], 9)), (True, round(tol, 9)))
                        self.assertIs(rm.agree({'n': m, metric: 10.0 - tol * 1.01 - 0.001}, headed, case)[metric]['ok'], False)
        # a lossy link's 40 cm spread allows what a clean link's 2 cm does not
        self.assertIs(rm.agree({'n': 20, 'pos_p95_cm': 60.0}, {'n': 8, 'pos_p95_cm': 30.0, 'sd': {'pos_p95_cm': 40.0}},
                               'n3')['pos_p95_cm']['ok'], True)
        self.assertIs(rm.agree({'n': 20, 'pos_p95_cm': 16.0}, {'n': 26, 'pos_p95_cm': 12.0, 'sd': {'pos_p95_cm': 2.0}},
                               'clean')['pos_p95_cm']['ok'], False)
        r = rm.agree(a_cell(pos_p50_cm=4.0), a_cell(pos_p50_cm=4.0))['pos_p50_cm']
        self.assertEqual((r['ok'], r['why']), (None, 'no spread in the reference'))

    def test_diagnostics_few_runs_and_missing_values_never_decide(self):
        r = self.check('back_max_cm_med', None, 30.0, 300.0, None)
        self.assertEqual(r['why'], 'diagnostic')
        self.assertLess(r['margin'], 0)
        for metric, case in (('stop_over_max_cm_med', 'n3'), ('stop_over_max_cm_med', 'mobile-4g-both')):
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


def run_cli(argv, entry=rm.main):
    """The script's exit code and what it prints."""
    out = io.StringIO()
    with mock.patch.object(sys, 'argv', ['replication_metrics.py', *argv]), contextlib.redirect_stdout(out), \
            contextlib.redirect_stderr(io.StringIO()):
        code = entry()
    return code, out.getvalue()


if __name__ == '__main__':
    unittest.main()
