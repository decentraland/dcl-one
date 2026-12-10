//! The cells: each scenario under each network condition, through the client's own receive path,
//! held to the thresholds a remote avatar should meet. Each cell runs three times, at 60, 30 and
//! 144 observer frames a second with a different draw of the network each, and its worst run
//! counts: the largest of each measure over the runs.
//!
//! Each cell lists the measures the current receiver misses ([`Miss`]), with their numbers in its
//! doc line ("clip … ahead of" or "behind the body" is `anim_offset_ms`). A cell fails when it
//! misses a measure it does not list, or meets one it lists, so a regression and a fix both show,
//! and a fix updates the list. Run with `--nocapture` for every cell's numbers.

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

/// The worst of two runs' measures.
fn worst(a: Metrics, b: Metrics) -> Metrics {
    Metrics {
        latency_ms: a.latency_ms.max(b.latency_ms),
        latency_past_network_ms: match (a.latency_past_network_ms, b.latency_past_network_ms) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        },
        pos_p50_cm: a.pos_p50_cm.max(b.pos_p50_cm),
        pos_p95_cm: a.pos_p95_cm.max(b.pos_p95_cm),
        pos_max_cm: a.pos_max_cm.max(b.pos_max_cm),
        yaw_p95_deg: a.yaw_p95_deg.max(b.yaw_p95_deg),
        peak_cm: a.peak_cm.max(b.peak_cm),
        jerks: a.jerks.max(b.jerks),
        clip_match: a.clip_match.min(b.clip_match),
        weights_p50: a.weights_p50.max(b.weights_p50),
        weights_p95: a.weights_p95.max(b.weights_p95),
        anim_offset_ms: if a.anim_offset_ms.abs() >= b.anim_offset_ms.abs() {
            a.anim_offset_ms
        } else {
            b.anim_offset_ms
        },
        missed_changes: a.missed_changes.max(b.missed_changes),
        extra_changes: a.extra_changes.max(b.extra_changes),
    }
}

/// What `m` misses of `bar`, each with its number in words. A measure that is not a number misses.
fn misses(m: &Metrics, bar: &Bar) -> Vec<(Miss, String)> {
    let mut misses = Vec::new();
    let mut over = |miss: Miss, value: f64, limit: f64, words: String| {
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

/// Hold the cell `name` through the current receiver: it misses `expected` and nothing else.
fn hold(name: &str, scenario: Scenario, net: Net, runs: &[(u64, Frames)], expected: &[Miss]) {
    let m = measure_cell(&scenario, &net, runs, || {
        CurrentReceiver::new(SOURCE_WALLET)
    });
    let (mut missed, words): (Vec<Miss>, Vec<String>) = misses(&m, bar(&net)).into_iter().unzip();
    let words = words.join(", ");
    println!(
        "cell {name} | {} | {} | misses {missed:?} | {words} | {}",
        scenario.name,
        net.name,
        report(&m)
    );
    missed.sort();
    let mut expected = expected.to_vec();
    expected.sort();
    assert_eq!(missed, expected, "misses: {words}");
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
    /// clip 100 ms ahead of the body
    walk_clean: Scenario::walk(), Net::N0 => [ClipOffset];
    /// clip 67 ms ahead of the body
    walk_n1: Scenario::walk(), Net::N1 => [ClipOffset];
    /// clip 100 ms ahead of the body
    walk_n2: Scenario::walk(), Net::N2 => [ClipOffset];
    /// clip 100 ms ahead of the body
    walk_n3: Scenario::walk(), Net::N3 => [ClipOffset];
    /// clip 100 ms ahead of the body
    walk_n4: Scenario::walk(), Net::N4 => [ClipOffset];
    walk_n6: Scenario::walk(), Net::N6 => [];

    /// pos p50 4.4 cm, pos p95 17 cm, jerks 8, clip 67 ms ahead of the body, extra clip changes 1
    jog_clean: Scenario::jog_start_stop(false), Net::N0 => [PosP50, PosP95, Jerks, ClipOffset, ExtraChanges];
    /// pos p50 4.4 cm, pos p95 17 cm, jerks 8, clip 67 ms ahead of the body, extra clip changes 1
    jog_n1: Scenario::jog_start_stop(false), Net::N1 => [PosP50, PosP95, Jerks, ClipOffset, ExtraChanges];
    /// pos p95 48 cm, jerks 18, clip 100 ms ahead of the body
    jog_n2: Scenario::jog_start_stop(false), Net::N2 => [PosP95, Jerks, ClipOffset];
    /// jerks 6, clip 100 ms behind the body
    jog_n3: Scenario::jog_start_stop(false), Net::N3 => [Jerks, ClipOffset];
    /// pos p95 33 cm, jerks 12, clip 100 ms ahead of the body
    jog_n4: Scenario::jog_start_stop(false), Net::N4 => [PosP95, Jerks, ClipOffset];
    /// pos p95 48 cm, jerks 13, clip changes missed 1
    jog_n6: Scenario::jog_start_stop(false), Net::N6 => [PosP95, Jerks, MissedChanges];

    /// pos p50 4.4 cm, pos p95 17 cm, jerks 8, clip 104 ms ahead of the body
    jog_scene_clean: Scenario::jog_start_stop(true), Net::N0 => [PosP50, PosP95, Jerks, ClipOffset];
    /// pos p50 4.4 cm, pos p95 17 cm, jerks 8, clip 62 ms ahead of the body
    jog_scene_n1: Scenario::jog_start_stop(true), Net::N1 => [PosP50, PosP95, Jerks, ClipOffset];
    /// pos p95 52 cm, jerks 22, clip 83 ms ahead of the body
    jog_scene_n2: Scenario::jog_start_stop(true), Net::N2 => [PosP95, Jerks, ClipOffset];
    /// jerks 4, clip 117 ms behind the body
    jog_scene_n3: Scenario::jog_start_stop(true), Net::N3 => [Jerks, ClipOffset];
    /// pos p95 33 cm, jerks 12, clip 97 ms ahead of the body
    jog_scene_n4: Scenario::jog_start_stop(true), Net::N4 => [PosP95, Jerks, ClipOffset];
    /// pos p50 4.4 cm, pos p95 17 cm, jerks 8, weights p95 0.50, clip 181 ms behind the body
    jog_scene_n5_livekit_late: Scenario::jog_start_stop(true), Net::N5_LIVEKIT_LATE => [PosP50, PosP95, Jerks, WeightsP95, ClipOffset];
    /// pos p50 4.4 cm, pos p95 18 cm, jerks 9, clip mismatch 4%, weights p95 0.67, clip 257 ms ahead of the body
    jog_scene_n5_pulse_late: Scenario::jog_start_stop(true), Net::N5_PULSE_LATE => [PosP50, PosP95, Jerks, ClipMismatch, WeightsP95, ClipOffset];
    /// pos p95 39 cm, jerks 17, clip 111 ms ahead of the body
    jog_scene_n6: Scenario::jog_start_stop(true), Net::N6 => [PosP95, Jerks, ClipOffset];

    /// latency 195 ms past the network, pos p95 83 cm, weights p95 0.25, clip 215 ms behind the body, extra clip changes 1
    start_after_standing_clean: Scenario::start_after_standing(), Net::N0 => [Latency, PosP95, WeightsP95, ClipOffset, ExtraChanges];
    /// latency 160 ms past the network, pos p95 86 cm, weights p95 0.25, clip 229 ms behind the body, extra clip changes 1
    start_after_standing_n1: Scenario::start_after_standing(), Net::N1 => [Latency, PosP95, WeightsP95, ClipOffset, ExtraChanges];
    /// latency 240 ms past the network, pos p95 88 cm, jerks 14, weights p95 0.42, clip 215 ms behind the body
    start_after_standing_n2: Scenario::start_after_standing(), Net::N2 => [Latency, PosP95, Jerks, WeightsP95, ClipOffset];
    /// latency 200 ms past the network, pos p95 162 cm, clip mismatch 12%, weights p95 0.99, clip 383 ms behind the body, clip changes missed 1
    start_after_standing_n3: Scenario::start_after_standing(), Net::N3 => [Latency, PosP95, ClipMismatch, WeightsP95, ClipOffset, MissedChanges];
    /// latency 195 ms past the network, pos p95 83 cm, jerks 2, clip 217 ms behind the body
    start_after_standing_n6: Scenario::start_after_standing(), Net::N6 => [Latency, PosP95, Jerks, ClipOffset];

    /// pos p95 18 cm, yaw p95 9°, jerks 8, clip 67 ms ahead of the body, clip changes missed 2, extra clip changes 1
    reverse_clean: Scenario::reverse(), Net::N0 => [PosP95, Yaw, Jerks, ClipOffset, MissedChanges, ExtraChanges];
    /// pos p95 23 cm, yaw p95 9°, jerks 8, clip 67 ms ahead of the body, clip changes missed 2, extra clip changes 1
    reverse_n1: Scenario::reverse(), Net::N1 => [PosP95, Yaw, Jerks, ClipOffset, MissedChanges, ExtraChanges];
    /// pos p95 53 cm, jerks 18, clip 167 ms behind the body
    reverse_n2: Scenario::reverse(), Net::N2 => [PosP95, Jerks, ClipOffset];
    /// jerks 7, clip 125 ms behind the body
    reverse_n3: Scenario::reverse(), Net::N3 => [Jerks, ClipOffset];
    /// pos p95 43 cm, yaw p95 20°, jerks 13, clip 146 ms behind the body, clip changes missed 2
    reverse_n6: Scenario::reverse(), Net::N6 => [PosP95, Yaw, Jerks, ClipOffset, MissedChanges];

    /// pos p50 6.8 cm, pos p95 14 cm, yaw p95 11°, jerks 7, clip 67 ms ahead of the body, extra clip changes 1
    zigzag_clean: Scenario::zigzag(), Net::N0 => [PosP50, PosP95, Yaw, Jerks, ClipOffset, ExtraChanges];
    /// pos p50 6.8 cm, pos p95 17 cm, yaw p95 20°, jerks 7, clip mismatch 3%, clip 67 ms ahead of the body, extra clip changes 1
    zigzag_n1: Scenario::zigzag(), Net::N1 => [PosP50, PosP95, Yaw, Jerks, ClipMismatch, ClipOffset, ExtraChanges];
    /// pos p95 45 cm, yaw p95 34°, jerks 14, clip 100 ms ahead of the body
    zigzag_n2: Scenario::zigzag(), Net::N2 => [PosP95, Yaw, Jerks, ClipOffset];
    /// pos p95 26 cm, yaw p95 22°, jerks 10, clip 100 ms behind the body
    zigzag_n3: Scenario::zigzag(), Net::N3 => [PosP95, Yaw, Jerks, ClipOffset];
    /// pos p95 31 cm, yaw p95 28°, jerks 14, clip 100 ms ahead of the body
    zigzag_n6: Scenario::zigzag(), Net::N6 => [PosP95, Yaw, Jerks, ClipOffset];

    stand_clean: Scenario::stand(), Net::N0 => [];
    stand_n2: Scenario::stand(), Net::N2 => [];
    stand_n4: Scenario::stand(), Net::N4 => [];

    /// jump peak off 9 cm, jerks 2, clip 67 ms ahead of the body
    jump_standing_clean: Scenario::jump_standing(), Net::N0 => [Peak, Jerks, ClipOffset];
    /// jump peak off 10 cm, jerks 1, clip 67 ms ahead of the body
    jump_standing_n1: Scenario::jump_standing(), Net::N1 => [Peak, Jerks, ClipOffset];
    /// latency 225 ms past the network, pos p95 47 cm, jump peak off 53 cm, jerks 4, clip 100 ms ahead of the body
    jump_standing_n2: Scenario::jump_standing(), Net::N2 => [Latency, PosP95, Peak, Jerks, ClipOffset];
    /// jump peak off 49 cm, jerks 4
    jump_standing_n3: Scenario::jump_standing(), Net::N3 => [Peak, Jerks];
    /// jump peak off 33 cm, jerks 3
    jump_standing_n6: Scenario::jump_standing(), Net::N6 => [Peak, Jerks];

    /// jump peak off 11 cm, jerks 1, clip 67 ms ahead of the body, extra clip changes 1
    jump_running_clean: Scenario::jump_running(false), Net::N0 => [Peak, Jerks, ClipOffset, ExtraChanges];
    /// pos p95 40 cm, jump peak off 13 cm, jerks 4, clip 76 ms behind the body, extra clip changes 1
    jump_running_n1: Scenario::jump_running(false), Net::N1 => [PosP95, Peak, Jerks, ClipOffset, ExtraChanges];
    /// pos p95 55 cm, jerks 12, clip 83 ms ahead of the body
    jump_running_n2: Scenario::jump_running(false), Net::N2 => [PosP95, Jerks, ClipOffset];
    /// pos p95 76 cm, jerks 6, clip mismatch 35%, weights p95 1.00, clip 167 ms behind the body, clip changes missed 1
    jump_running_n3: Scenario::jump_running(false), Net::N3 => [PosP95, Jerks, ClipMismatch, WeightsP95, ClipOffset, MissedChanges];
    /// pos p95 49 cm, jump peak off 19 cm, jerks 10, clip 83 ms ahead of the body, clip changes missed 1
    jump_running_n6: Scenario::jump_running(false), Net::N6 => [PosP95, Peak, Jerks, ClipOffset, MissedChanges];

    /// jump peak off 11 cm, jerks 1, weights p95 0.33, clip 67 ms ahead of the body
    jump_running_scene_clean: Scenario::jump_running(true), Net::N0 => [Peak, Jerks, WeightsP95, ClipOffset];
    /// pos p95 41 cm, jump peak off 13 cm, jerks 6
    jump_running_scene_n1: Scenario::jump_running(true), Net::N1 => [PosP95, Peak, Jerks];
    /// pos p95 44 cm, jump peak off 37 cm, jerks 18
    jump_running_scene_n2: Scenario::jump_running(true), Net::N2 => [PosP95, Peak, Jerks];
    /// pos p95 41 cm, jump peak off 13 cm, jerks 6, clip mismatch 4%, weights p95 0.69, clip 200 ms behind the body
    jump_running_scene_n5_livekit_late: Scenario::jump_running(true), Net::N5_LIVEKIT_LATE => [PosP95, Peak, Jerks, ClipMismatch, WeightsP95, ClipOffset];
    /// pos p95 16 cm, jump peak off 13 cm, jerks 2, clip mismatch 11%, weights p95 0.92, clip 222 ms ahead of the body
    jump_running_scene_n5_pulse_late: Scenario::jump_running(true), Net::N5_PULSE_LATE => [PosP95, Peak, Jerks, ClipMismatch, WeightsP95, ClipOffset];

    /// pos p95 12 cm, jump peak off 10 cm, jerks 3, weights p95 0.33, clip 67 ms ahead of the body
    double_jump_clean: Scenario::double_jump(), Net::N0 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    /// pos p95 17 cm, jump peak off 17 cm, jerks 4, weights p95 0.44, clip 83 ms ahead of the body
    double_jump_n1: Scenario::double_jump(), Net::N1 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    /// pos p95 44 cm, jump peak off 20 cm, jerks 7, clip mismatch 9%, weights p95 1.00, clip 100 ms ahead of the body, clip changes missed 1
    double_jump_n2: Scenario::double_jump(), Net::N2 => [PosP95, Peak, Jerks, ClipMismatch, WeightsP95, ClipOffset, MissedChanges];
    /// jump peak off 97 cm, jerks 6, weights p95 0.42, clip 83 ms ahead of the body
    double_jump_n3: Scenario::double_jump(), Net::N3 => [Peak, Jerks, WeightsP95, ClipOffset];

    /// pos p50 5.7 cm, pos p95 19 cm, jump peak off 10 cm, jerks 15, clip 69 ms ahead of the body
    glide_clean: Scenario::glide(), Net::N0 => [PosP50, PosP95, Peak, Jerks, ClipOffset];
    /// pos p50 5.7 cm, pos p95 24 cm, jump peak off 17 cm, jerks 15, weights p95 0.38, clip 97 ms ahead of the body
    glide_n1: Scenario::glide(), Net::N1 => [PosP50, PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    /// pos p95 270 cm, jump peak off 20 cm, jerks 29, weights p95 1.00, clip 100 ms ahead of the body
    glide_n2: Scenario::glide(), Net::N2 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    /// pos p95 89 cm, jump peak off 97 cm, jerks 7, weights p95 0.38, clip 104 ms ahead of the body
    glide_n3: Scenario::glide(), Net::N3 => [PosP95, Peak, Jerks, WeightsP95, ClipOffset];
    /// pos p95 47 cm, jump peak off 17 cm, jerks 13, weights p95 0.44, clip 118 ms ahead of the body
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

/// pos p50 4.4 cm, pos p95 15 cm
#[test]
fn jog_n1_with_frame_hiccups() {
    hold(
        "jog_n1_with_frame_hiccups",
        Scenario::jog_start_stop(false),
        Net::N1,
        &[(4, HICCUPS), (5, HICCUPS)],
        &[Miss::PosP50, Miss::PosP95],
    );
}

/// Every scenario plays through once on a clean path and measures finite numbers, whatever the
/// thresholds: the rig and the metrics run end to end.
#[test]
fn every_scenario_runs_through_the_rig() {
    for scenario in &every_scenario() {
        let m = measure_cell(scenario, &Net::N0, &[(1, Frames::at(60.0))], || {
            CurrentReceiver::new(SOURCE_WALLET)
        });
        let finite = [
            m.latency_ms,
            m.latency_past_network_ms.unwrap_or(0.0),
            m.pos_p50_cm.into(),
            m.pos_p95_cm.into(),
            m.pos_max_cm.into(),
            m.yaw_p95_deg.into(),
            m.peak_cm.into(),
            m.clip_match.into(),
            m.weights_p50.into(),
            m.weights_p95.into(),
            m.anim_offset_ms,
        ]
        .iter()
        .all(|v| v.is_finite());
        assert!(finite, "{}: {}", scenario.name, report(&m));
    }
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

/// A receiver that copies the source exactly meets every clean bar at every frame rate: the
/// measures count only what a receiver adds, never what the source does itself.
#[test]
fn an_exact_copy_meets_every_clean_bar() {
    let runs = [
        (1, Frames::at(60.0)),
        (2, Frames::at(30.0)),
        (3, Frames::at(144.0)),
        (4, HICCUPS),
    ];
    for scenario in every_scenario() {
        let m = measure_cell(&scenario, &Net::N0, &runs, || ExactCopy {
            frames: scenario.frames.clone(),
            delay: Net::N0.pulse_delay() + 0.1,
        });
        let words: Vec<String> = misses(&m, &CLEAN).into_iter().map(|(_, w)| w).collect();
        assert!(words.is_empty(), "{}: {}", scenario.name, words.join(", "));
    }
}
