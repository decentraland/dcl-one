//! The cells: each scenario under each network condition, through the client's own receive path,
//! held to the thresholds a remote avatar should meet. Each cell runs three times, at 60, 30 and
//! 144 observer frames a second with a different draw of the network each, and its worst run
//! counts: the largest of each measure over the runs.
//!
//! Each cell lists the measures the current receiver misses ([`Miss`]). A cell fails when it
//! misses a measure it does not list by more than [`ON_THE_BAR`], or meets one it lists by more
//! than that, so a regression and a fix both show, and a fix updates the list. A measure within
//! that band of its bar may go either way: a run on another platform can land it on the other
//! side. Run with `--nocapture` for every cell's numbers ("clip … ahead of" or "behind the body"
//! is `anim_offset_ms`).

use super::{
    current::CurrentReceiver,
    metrics::{measure, Metrics},
    rig::{run, Frames, SOURCE_WALLET},
    source::{Scenario, SourceFrame, SOURCE_FRAME},
    Arrival, Net, Receiver, RemotePose,
};

/// What a cell must meet: under clean conditions ([`Net::clean`]) or poor ones.
struct Bar {
    latency_past_network_ms: f64,
    pos_p50_cm: f64,
    pos_p95_cm: f64,
    yaw_p95_deg: f64,
    peak_cm: f64,
    jerks: f64,
    clip_mismatch_pct: f64,
    weights_p50: f64,
    weights_p95: f64,
    anim_offset_ms: f64,
    extra_changes: f64,
}

const CLEAN: Bar = Bar {
    latency_past_network_ms: 150.0,
    pos_p50_cm: 4.0,
    pos_p95_cm: 10.0,
    yaw_p95_deg: 6.0,
    peak_cm: 5.0,
    jerks: 0.0,
    clip_mismatch_pct: 3.0,
    weights_p50: 0.05,
    weights_p95: 0.25,
    anim_offset_ms: 50.0,
    extra_changes: 0.0,
};

const POOR: Bar = Bar {
    latency_past_network_ms: 170.0,
    pos_p50_cm: f64::INFINITY,
    pos_p95_cm: 25.0,
    yaw_p95_deg: 12.0,
    peak_cm: 10.0,
    jerks: 1.0,
    clip_mismatch_pct: 7.0,
    weights_p50: f64::INFINITY,
    weights_p95: 0.35,
    anim_offset_ms: 80.0,
    extra_changes: 1.0,
};

/// A measure a cell misses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Miss {
    Latency,
    PosP50,
    PosP95,
    Yaw,
    Peak,
    Jerks,
    ClipMismatch,
    WeightsP50,
    WeightsP95,
    ClipOffset,
    MissedChanges,
    ExtraChanges,
}

/// The worst of two runs' measures. A measure that is not a number in either run stays one, so
/// [`misses`] still fails it.
fn worst(a: Metrics, b: Metrics) -> Metrics {
    Metrics {
        latency_ms: keep_nan(a.latency_ms, b.latency_ms, f64::max),
        latency_past_network_ms: match (a.latency_past_network_ms, b.latency_past_network_ms) {
            (Some(a), Some(b)) => Some(keep_nan(a, b, f64::max)),
            (a, b) => a.or(b),
        },
        pos_p50_cm: keep_nan(a.pos_p50_cm, b.pos_p50_cm, f32::max),
        pos_p95_cm: keep_nan(a.pos_p95_cm, b.pos_p95_cm, f32::max),
        pos_max_cm: keep_nan(a.pos_max_cm, b.pos_max_cm, f32::max),
        yaw_p95_deg: keep_nan(a.yaw_p95_deg, b.yaw_p95_deg, f32::max),
        peak_cm: keep_nan(a.peak_cm, b.peak_cm, f32::max),
        jerks: a.jerks.max(b.jerks),
        clip_match: keep_nan(a.clip_match, b.clip_match, f32::min),
        weights_p50: keep_nan(a.weights_p50, b.weights_p50, f32::max),
        weights_p95: keep_nan(a.weights_p95, b.weights_p95, f32::max),
        anim_offset_ms: keep_nan(a.anim_offset_ms, b.anim_offset_ms, |a, b| {
            if a.abs() >= b.abs() {
                a
            } else {
                b
            }
        }),
        missed_changes: a.missed_changes.max(b.missed_changes),
        extra_changes: a.extra_changes.max(b.extra_changes),
    }
}

/// `pick` of `a` and `b`, or whichever is not a number: `f32::max` and its kin drop a NaN.
fn keep_nan<T: Copy + Into<f64>>(a: T, b: T, pick: impl Fn(T, T) -> T) -> T {
    if a.into().is_nan() {
        a
    } else if b.into().is_nan() {
        b
    } else {
        pick(a, b)
    }
}

/// How far from its bar, as a share of the bar, a measure may land either side of it without
/// failing its cell. Counts (jerks, clip changes) have no such band. They come from float
/// thresholds too, so another platform can still move one, but they are held exact on purpose:
/// a change of a count shows.
const ON_THE_BAR: f64 = 0.15;

/// What `m` misses of `bar` with every limit but the counts' scaled by `scale`, each with its
/// number in words. A measure that is not a number misses.
fn misses(m: &Metrics, bar: &Bar, scale: f64) -> Vec<(Miss, String)> {
    let mut misses = Vec::new();
    let mut over = |miss: Miss, value: f64, limit: f64, words: String| {
        let count = matches!(miss, Miss::Jerks | Miss::MissedChanges | Miss::ExtraChanges);
        let limit = if count { limit } else { limit * scale };
        if value.is_nan() || value > limit {
            misses.push((miss, words));
        }
    };
    if let Some(past) = m.latency_past_network_ms {
        over(
            Miss::Latency,
            past,
            bar.latency_past_network_ms,
            format!("latency {past:.0} ms past the network"),
        );
    }
    let mismatch = (1.0 - f64::from(m.clip_match)) * 100.0;
    let offset = m.anim_offset_ms;
    let side = if offset < 0.0 { "ahead of" } else { "behind" };
    over(
        Miss::PosP50,
        m.pos_p50_cm.into(),
        bar.pos_p50_cm,
        format!("pos p50 {:.1} cm", m.pos_p50_cm),
    );
    over(
        Miss::PosP95,
        m.pos_p95_cm.into(),
        bar.pos_p95_cm,
        format!("pos p95 {:.0} cm", m.pos_p95_cm),
    );
    over(
        Miss::Yaw,
        m.yaw_p95_deg.into(),
        bar.yaw_p95_deg,
        format!("yaw p95 {:.0}°", m.yaw_p95_deg),
    );
    over(
        Miss::Peak,
        m.peak_cm.into(),
        bar.peak_cm,
        format!("jump peak off {:.0} cm", m.peak_cm),
    );
    over(
        Miss::Jerks,
        m.jerks as f64,
        bar.jerks,
        format!("jerks {}", m.jerks),
    );
    over(
        Miss::ClipMismatch,
        mismatch,
        bar.clip_mismatch_pct,
        format!("clip mismatch {mismatch:.0}%"),
    );
    over(
        Miss::WeightsP50,
        m.weights_p50.into(),
        bar.weights_p50,
        format!("weights p50 {:.2}", m.weights_p50),
    );
    over(
        Miss::WeightsP95,
        m.weights_p95.into(),
        bar.weights_p95,
        format!("weights p95 {:.2}", m.weights_p95),
    );
    over(
        Miss::ClipOffset,
        offset.abs(),
        bar.anim_offset_ms,
        format!("clip {:.0} ms {side} the body", offset.abs()),
    );
    over(
        Miss::MissedChanges,
        m.missed_changes as f64,
        0.0,
        format!("clip changes missed {}", m.missed_changes),
    );
    over(
        Miss::ExtraChanges,
        m.extra_changes as f64,
        bar.extra_changes,
        format!("extra clip changes {}", m.extra_changes),
    );
    misses
}

fn report(m: &Metrics) -> String {
    format!(
        "latency {:.0} ms ({} past the network), pos p50/p95/max {:.1}/{:.1}/{:.1} cm, \
         yaw p95 {:.1}°, peak {:.1} cm, jerks {}, clip match {:.1}%, \
         weights p50/p95 {:.2}/{:.2}, anim offset {:.0} ms, missed changes {}, extra changes {}",
        m.latency_ms,
        m.latency_past_network_ms
            .map_or("-".to_owned(), |past| format!("{past:.0} ms")),
        m.pos_p50_cm,
        m.pos_p95_cm,
        m.pos_max_cm,
        m.yaw_p95_deg,
        m.peak_cm,
        m.jerks,
        m.clip_match * 100.0,
        m.weights_p50,
        m.weights_p95,
        m.anim_offset_ms,
        m.missed_changes,
        m.extra_changes,
    )
}

/// The worst of the cell's runs, through `receiver`.
fn measure_cell<R: Receiver>(
    scenario: &Scenario,
    net: &Net,
    runs: &[(u64, Frames)],
    receiver: impl Fn() -> R,
) -> Metrics {
    runs.iter()
        .map(|(seed, frames)| measure(&run(scenario, net, *frames, *seed, &mut receiver())))
        .reduce(worst)
        .expect("a cell has runs")
}

fn bar(net: &Net) -> &'static Bar {
    if net.clean() {
        &CLEAN
    } else {
        &POOR
    }
}

/// Hold the cell `name` through the current receiver: it misses `expected` and nothing else, but
/// for measures on the bar.
fn hold(name: &str, scenario: Scenario, net: Net, runs: &[(u64, Frames)], expected: &[Miss]) {
    let m = measure_cell(&scenario, &net, runs, || {
        CurrentReceiver::new(SOURCE_WALLET)
    });
    let bar = bar(&net);
    let (mut missed, words): (Vec<Miss>, Vec<String>) = misses(&m, bar, 1.0).into_iter().unzip();
    missed.sort();
    let words = words.join(", ");
    let clearly_missed: Vec<Miss> = misses(&m, bar, 1.0 + ON_THE_BAR)
        .into_iter()
        .map(|(miss, _)| miss)
        .collect();
    let nearly_missed: Vec<Miss> = misses(&m, bar, 1.0 - ON_THE_BAR)
        .into_iter()
        .map(|(miss, _)| miss)
        .collect();
    let on_the_bar: Vec<Miss> = nearly_missed
        .iter()
        .filter(|miss| !clearly_missed.contains(miss))
        .copied()
        .collect();
    println!(
        "cell {name} | {} | {} | misses {missed:?} | {words} | on the bar {on_the_bar:?} | {}",
        scenario.name,
        net.name,
        report(&m)
    );
    let new: Vec<&Miss> = clearly_missed
        .iter()
        .filter(|miss| !expected.contains(miss))
        .collect();
    let fixed: Vec<&Miss> = expected
        .iter()
        .filter(|miss| !nearly_missed.contains(miss))
        .collect();
    assert!(
        new.is_empty() && fixed.is_empty(),
        "new misses {new:?}, fixed {fixed:?}; misses: {words}"
    );
}

const RUNS: [(u64, Frames); 3] = [
    (1, Frames::at(60.0)),
    (2, Frames::at(30.0)),
    (3, Frames::at(144.0)),
];

macro_rules! cells {
    ($($(#[$attr:meta])* $name:ident: $scenario:expr, $net:expr => [$($miss:ident),*];)*) => {
        $(
            #[test]
            $(#[$attr])*
            fn $name() {
                hold(stringify!($name), $scenario, $net, &RUNS, &[$(Miss::$miss),*]);
            }
        )*
    };
}

cells! {
    walk_clean: Scenario::walk(), Net::N0 => [ClipOffset];
    walk_n1: Scenario::walk(), Net::N1 => [ClipOffset];
    walk_n2: Scenario::walk(), Net::N2 => [ClipOffset];
    walk_n3: Scenario::walk(), Net::N3 => [ClipOffset];
    walk_n4: Scenario::walk(), Net::N4 => [ClipOffset, ExtraChanges];
    walk_n6: Scenario::walk(), Net::N6 => [];

    jog_clean: Scenario::jog_start_stop(false), Net::N0 => [PosP50, PosP95, Jerks, ClipOffset, ExtraChanges];
    jog_n1: Scenario::jog_start_stop(false), Net::N1 => [PosP50, PosP95, Jerks, ClipOffset, ExtraChanges];
    jog_n2: Scenario::jog_start_stop(false), Net::N2 => [PosP95, Jerks, ClipOffset];
    jog_n3: Scenario::jog_start_stop(false), Net::N3 => [Jerks, ClipOffset];
    jog_n4: Scenario::jog_start_stop(false), Net::N4 => [PosP95, Jerks];
    jog_n6: Scenario::jog_start_stop(false), Net::N6 => [PosP95, Jerks, ClipOffset];

    jog_scene_clean: Scenario::jog_start_stop(true), Net::N0 => [PosP50, PosP95, Jerks, ClipOffset];
    jog_scene_n1: Scenario::jog_start_stop(true), Net::N1 => [PosP50, PosP95, Jerks, ClipOffset];
    jog_scene_n2: Scenario::jog_start_stop(true), Net::N2 => [PosP95, Jerks, ClipOffset];
    jog_scene_n3: Scenario::jog_start_stop(true), Net::N3 => [Jerks, ClipOffset];
    jog_scene_n4: Scenario::jog_start_stop(true), Net::N4 => [PosP95, Jerks, ClipOffset];
    jog_scene_n5_livekit_late: Scenario::jog_start_stop(true), Net::N5_LIVEKIT_LATE => [PosP50, PosP95, Jerks, WeightsP95, ClipOffset];
    jog_scene_n5_pulse_late: Scenario::jog_start_stop(true), Net::N5_PULSE_LATE => [PosP50, PosP95, Jerks, ClipMismatch, WeightsP95, ClipOffset];
    jog_scene_n6: Scenario::jog_start_stop(true), Net::N6 => [PosP95, Jerks, ClipOffset];

    start_after_standing_clean: Scenario::start_after_standing(), Net::N0 => [Latency, PosP95, WeightsP95, ClipOffset, ExtraChanges];
    start_after_standing_n1: Scenario::start_after_standing(), Net::N1 => [Latency, PosP95, ClipOffset, ExtraChanges];
    start_after_standing_n2: Scenario::start_after_standing(), Net::N2 => [PosP95, Jerks, ClipOffset];
    start_after_standing_n3: Scenario::start_after_standing(), Net::N3 => [Latency, PosP95, ClipMismatch, WeightsP95, ClipOffset, MissedChanges];
    start_after_standing_n6: Scenario::start_after_standing(), Net::N6 => [Latency, PosP95, ClipOffset];

    reverse_clean: Scenario::reverse(), Net::N0 => [PosP95, Yaw, Jerks, ClipOffset, MissedChanges, ExtraChanges];
    reverse_n1: Scenario::reverse(), Net::N1 => [PosP95, Yaw, Jerks, ClipOffset, MissedChanges, ExtraChanges];
    reverse_n2: Scenario::reverse(), Net::N2 => [PosP95, Yaw, Jerks, ClipOffset];
    reverse_n3: Scenario::reverse(), Net::N3 => [Jerks, ClipOffset];
    reverse_n6: Scenario::reverse(), Net::N6 => [PosP95, Yaw, Jerks, ClipMismatch, WeightsP95, ClipOffset, MissedChanges];

    zigzag_clean: Scenario::zigzag(), Net::N0 => [PosP50, PosP95, Yaw, Jerks, ClipOffset, ExtraChanges];
    zigzag_n1: Scenario::zigzag(), Net::N1 => [PosP50, PosP95, Yaw, Jerks, ClipOffset, ExtraChanges];
    zigzag_n2: Scenario::zigzag(), Net::N2 => [PosP95, Yaw, Jerks, ClipOffset];
    zigzag_n3: Scenario::zigzag(), Net::N3 => [PosP95, Yaw, Jerks, ClipOffset];
    zigzag_n6: Scenario::zigzag(), Net::N6 => [PosP95, Yaw, Jerks];

    stand_clean: Scenario::stand(), Net::N0 => [];
    stand_n2: Scenario::stand(), Net::N2 => [];
    stand_n4: Scenario::stand(), Net::N4 => [];

    jump_standing_clean: Scenario::jump_standing(), Net::N0 => [Peak, Jerks, ClipOffset];
    jump_standing_n1: Scenario::jump_standing(), Net::N1 => [Peak, Jerks, ClipOffset];
    jump_standing_n2: Scenario::jump_standing(), Net::N2 => [Latency, PosP95, Peak, Jerks, ClipOffset];
    jump_standing_n3: Scenario::jump_standing(), Net::N3 => [Peak, Jerks];
    jump_standing_n6: Scenario::jump_standing(), Net::N6 => [Peak, Jerks];

    jump_running_clean: Scenario::jump_running(false), Net::N0 => [PosP95, Peak, Jerks, ExtraChanges];
    jump_running_n1: Scenario::jump_running(false), Net::N1 => [PosP95, Peak, Jerks, ClipOffset, ExtraChanges];
    jump_running_n2: Scenario::jump_running(false), Net::N2 => [PosP95, Peak, Jerks, ClipOffset];
    jump_running_n3: Scenario::jump_running(false), Net::N3 => [PosP95, Jerks, ClipMismatch, WeightsP95, ClipOffset, MissedChanges];
    jump_running_n6: Scenario::jump_running(false), Net::N6 => [PosP95, Peak, Jerks, ClipOffset];

    jump_running_scene_clean: Scenario::jump_running(true), Net::N0 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    jump_running_scene_n1: Scenario::jump_running(true), Net::N1 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    jump_running_scene_n2: Scenario::jump_running(true), Net::N2 => [PosP95, Peak, Jerks, ClipOffset];
    jump_running_scene_n5_livekit_late: Scenario::jump_running(true), Net::N5_LIVEKIT_LATE => [PosP95, Peak, Jerks, ClipMismatch, WeightsP95, ClipOffset];
    jump_running_scene_n5_pulse_late: Scenario::jump_running(true), Net::N5_PULSE_LATE => [PosP95, Peak, Jerks, ClipMismatch, WeightsP95, ClipOffset];

    double_jump_clean: Scenario::double_jump(), Net::N0 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    double_jump_n1: Scenario::double_jump(), Net::N1 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    double_jump_n2: Scenario::double_jump(), Net::N2 => [PosP95, Peak, Jerks, ClipMismatch, WeightsP95, ClipOffset, MissedChanges];
    double_jump_n3: Scenario::double_jump(), Net::N3 => [Peak, Jerks, WeightsP95, ClipOffset];

    glide_clean: Scenario::glide(), Net::N0 => [PosP50, PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    glide_n1: Scenario::glide(), Net::N1 => [PosP50, PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    glide_n2: Scenario::glide(), Net::N2 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    glide_n3: Scenario::glide(), Net::N3 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    glide_n4: Scenario::glide(), Net::N4 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
}

fn every_scenario() -> [Scenario; 12] {
    [
        Scenario::walk(),
        Scenario::jog_start_stop(false),
        Scenario::jog_start_stop(true),
        Scenario::start_after_standing(),
        Scenario::reverse(),
        Scenario::zigzag(),
        Scenario::stand(),
        Scenario::jump_standing(),
        Scenario::jump_running(false),
        Scenario::jump_running(true),
        Scenario::double_jump(),
        Scenario::glide(),
    ]
}

/// A jog seen at 60 frames a second with a 200 ms frame every second.
const HICCUPS: Frames = Frames {
    fps: 60.0,
    hiccup: Some((1.0, 0.2)),
};

/// The N1 jog, seen through frame hiccups.
#[test]
fn jog_n1_with_frame_hiccups() {
    hold(
        "jog_n1_with_frame_hiccups",
        Scenario::jog_start_stop(false),
        Net::N1,
        &[(4, HICCUPS), (5, HICCUPS)],
        &[Miss::PosP50, Miss::PosP95, Miss::Jerks],
    );
}

/// A receiver that shows the source exactly, a fixed time late, whatever arrives: its pose and
/// clip at each frame are the source's at that frame less the delay.
struct ExactCopy {
    frames: Vec<SourceFrame>,
    delay: f64,
}

impl Receiver for ExactCopy {
    fn receive(&mut self, _at: f64, _arrival: Arrival) {}

    fn frame(&mut self, now: f64) -> Option<RemotePose> {
        let t = now - self.delay;
        if t < 0.0 {
            return None;
        }
        // the source's frames are where the rig puts them, and it stands as it ended past them
        let at = |i: usize| i as f64 * SOURCE_FRAME;
        let last = self.frames.len() - 1;
        let i = (0..=last).take_while(|i| at(*i) <= t).last().unwrap_or(0);
        let (a, b) = (&self.frames[i], &self.frames[(i + 1).min(last)]);
        let along = if i == last {
            0.0
        } else {
            ((t - at(i)) / SOURCE_FRAME) as f32
        };
        Some(RemotePose {
            pos: a.pos.lerp(b.pos, along),
            yaw: a.yaw,
            anim: Some((a.clip, a.transition)),
        })
    }
}

/// A receiver that copies the source exactly scores next to nothing on every scenario at every
/// frame rate: its lag, and no position, peak, facing or clip error, jerk or clip change of its own
/// beyond one frame. The measures count only what a receiver adds, never what the source does
/// itself or what the frame rate makes of it.
#[test]
fn an_exact_copy_scores_next_to_nothing() {
    let delay = Net::N0.pulse_delay() + 0.1;
    let runs = [
        (1, Frames::at(60.0)),
        (2, Frames::at(30.0)),
        (3, Frames::at(144.0)),
        (4, HICCUPS),
    ];
    for scenario in every_scenario() {
        for (seed, frames) in runs {
            let mut copy = ExactCopy {
                frames: scenario.frames.clone(),
                delay,
            };
            let m = measure(&run(&scenario, &Net::N0, frames, seed, &mut copy));
            let frame_ms = 1000.0 / frames.fps;
            // a source that never moves has no lag to find
            let lag_found =
                m.latency_past_network_ms.is_none() || (m.latency_ms - delay * 1000.0).abs() <= 1.0;
            let near_zero = lag_found
                && m.pos_p95_cm <= 0.1
                && m.pos_max_cm <= 0.1
                && m.peak_cm <= 0.1
                && m.yaw_p95_deg <= 0.1
                && m.jerks == 0
                && m.clip_match >= 0.999
                && m.weights_p95 <= 0.01
                && m.anim_offset_ms.abs() <= frame_ms
                && m.missed_changes == 0
                && m.extra_changes == 0;
            assert!(
                near_zero,
                "{} at {} fps: {}",
                scenario.name,
                frames.fps,
                report(&m)
            );
        }
    }
}

/// A measure that is not a number in one run stays one in the cell's worst, whichever run it
/// comes from, and fails the cell.
#[test]
fn the_worst_of_runs_keeps_a_measure_that_is_not_a_number() {
    let finite = Metrics {
        latency_ms: 100.0,
        latency_past_network_ms: Some(50.0),
        pos_p50_cm: 1.0,
        pos_p95_cm: 2.0,
        pos_max_cm: 3.0,
        yaw_p95_deg: 1.0,
        peak_cm: 1.0,
        jerks: 0,
        clip_match: 1.0,
        weights_p50: 0.0,
        weights_p95: 0.0,
        anim_offset_ms: 10.0,
        missed_changes: 0,
        extra_changes: 0,
    };
    let broken = Metrics {
        latency_past_network_ms: Some(f64::NAN),
        pos_p95_cm: f32::NAN,
        clip_match: f32::NAN,
        anim_offset_ms: f64::NAN,
        ..finite
    };
    for m in [worst(finite, broken), worst(broken, finite)] {
        assert!(m.latency_past_network_ms.is_some_and(f64::is_nan), "{m:?}");
        assert!(m.pos_p95_cm.is_nan(), "{m:?}");
        assert!(m.clip_match.is_nan(), "{m:?}");
        assert!(m.anim_offset_ms.is_nan(), "{m:?}");
        let missed: Vec<Miss> = misses(&m, &CLEAN, 1.0)
            .into_iter()
            .map(|(miss, _)| miss)
            .collect();
        assert!(missed.contains(&Miss::PosP95), "{missed:?}");
    }
    assert!(misses(&worst(finite, finite), &CLEAN, 1.0).is_empty());
}
