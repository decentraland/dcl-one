//! The cells: each scenario under each network condition, through the client's own receive path,
//! held to the thresholds a remote avatar should meet. Each cell runs three times, at 60, 30 and
//! 144 observer frames a second with a different draw of the network each, and its worst run
//! counts: the largest of each measure over the runs. A cell the current receiver misses is ignored
//! with the gap as the reason: each measure past its threshold (see [`Metrics`]; "clip … ahead of"
//! or "behind the body" is `anim_offset_ms`). Run the ignored cells with
//! `--include-ignored --nocapture` for all their numbers.

use super::{
    current::CurrentReceiver,
    metrics::{measure, Metrics},
    rig::{run, Frames, SOURCE_WALLET},
    source::Scenario,
    Net,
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

/// What `m` misses of `bar`, one entry each, in the words of the ignore reasons.
fn misses(m: &Metrics, bar: &Bar) -> Vec<String> {
    let mut misses = Vec::new();
    let mut over = |value: f64, limit: f64, words: String| {
        if value > limit {
            misses.push(words);
        }
    };
    if let Some(past) = m.latency_past_network_ms {
        over(
            past,
            bar.latency_past_network_ms,
            format!("latency {past:.0} ms past the network"),
        );
    }
    let mismatch = (1.0 - f64::from(m.clip_match)) * 100.0;
    let offset = m.anim_offset_ms;
    let side = if offset < 0.0 { "ahead of" } else { "behind" };
    over(
        m.pos_p50_cm.into(),
        bar.pos_p50_cm,
        format!("pos p50 {:.1} cm", m.pos_p50_cm),
    );
    over(
        m.pos_p95_cm.into(),
        bar.pos_p95_cm,
        format!("pos p95 {:.0} cm", m.pos_p95_cm),
    );
    over(
        m.yaw_p95_deg.into(),
        bar.yaw_p95_deg,
        format!("yaw p95 {:.0}°", m.yaw_p95_deg),
    );
    over(
        m.peak_cm.into(),
        bar.peak_cm,
        format!("jump peak off {:.0} cm", m.peak_cm),
    );
    over(m.jerks as f64, bar.jerks, format!("jerks {}", m.jerks));
    over(
        mismatch,
        bar.clip_mismatch_pct,
        format!("clip mismatch {mismatch:.0}%"),
    );
    over(
        m.weights_p50.into(),
        bar.weights_p50,
        format!("weights p50 {:.2}", m.weights_p50),
    );
    over(
        m.weights_p95.into(),
        bar.weights_p95,
        format!("weights p95 {:.2}", m.weights_p95),
    );
    over(
        offset.abs(),
        bar.anim_offset_ms,
        format!("clip {:.0} ms {side} the body", offset.abs()),
    );
    over(
        m.missed_changes as f64,
        0.0,
        format!("clip changes missed {}", m.missed_changes),
    );
    over(
        m.extra_changes as f64,
        bar.extra_changes,
        format!("extra clip changes {}", m.extra_changes),
    );
    misses
}

fn report(m: &Metrics) -> String {
    format!(
        "latency {:.0} ms ({} past the network), pos p50/p95/max {:.1}/{:.1}/{:.1} cm,          yaw p95 {:.1}°, peak {:.1} cm, jerks {}, clip match {:.1}%, weights p50/p95 {:.2}/{:.2},          anim offset {:.0} ms, missed changes {}, extra changes {}",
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

/// The worst of the cell's runs, through the current receiver.
fn measure_cell(scenario: &Scenario, net: &Net, runs: &[(u64, Frames)]) -> Metrics {
    runs.iter()
        .map(|(seed, frames)| {
            let mut receiver = CurrentReceiver::new(SOURCE_WALLET);
            measure(&run(scenario, net, *frames, *seed, &mut receiver))
        })
        .reduce(worst)
        .expect("a cell has runs")
}

fn hold(scenario: Scenario, net: Net, runs: &[(u64, Frames)]) {
    let m = measure_cell(&scenario, &net, runs);
    let bar = if net.clean() { &CLEAN } else { &POOR };
    println!("{} | {} | {}", scenario.name, net.name, report(&m));
    let misses = misses(&m, bar);
    assert!(misses.is_empty(), "misses: {}", misses.join(", "));
}

const RUNS: [(u64, Frames); 3] = [
    (1, Frames::at(60.0)),
    (2, Frames::at(30.0)),
    (3, Frames::at(144.0)),
];

fn cell(scenario: Scenario, net: Net) {
    hold(scenario, net, &RUNS);
}

macro_rules! cells {
    ($($(#[$attr:meta])* $name:ident: $scenario:expr, $net:expr;)*) => {
        $(
            #[test]
            $(#[$attr])*
            fn $name() {
                cell($scenario, $net);
            }
        )*
    };
}

cells! {
    #[ignore = "clip 87 ms ahead of the body"]
    walk_clean: Scenario::walk(), Net::N0;
    #[ignore = "clip 85 ms ahead of the body"]
    walk_n1: Scenario::walk(), Net::N1;
    #[ignore = "clip 102 ms behind the body"]
    walk_n2: Scenario::walk(), Net::N2;
    #[ignore = "clip 98 ms behind the body"]
    walk_n3: Scenario::walk(), Net::N3;
    #[ignore = "jerks 4, clip 90 ms ahead of the body"]
    walk_n4: Scenario::walk(), Net::N4;
    #[ignore = "clip 100 ms ahead of the body"]
    walk_n6: Scenario::walk(), Net::N6;

    #[ignore = "pos p50 4.4 cm, pos p95 17 cm, jerks 8, extra clip changes 1"]
    jog_clean: Scenario::jog_start_stop(false), Net::N0;
    #[ignore = "pos p50 4.4 cm, pos p95 20 cm, jerks 12, clip 54 ms ahead of the body, extra clip changes 1"]
    jog_n1: Scenario::jog_start_stop(false), Net::N1;
    #[ignore = "pos p95 37 cm, jerks 15, clip 88 ms ahead of the body"]
    jog_n2: Scenario::jog_start_stop(false), Net::N2;
    #[ignore = "jerks 8, clip 113 ms ahead of the body, clip changes missed 1"]
    jog_n3: Scenario::jog_start_stop(false), Net::N3;
    #[ignore = "pos p95 38 cm, jerks 17"]
    jog_n4: Scenario::jog_start_stop(false), Net::N4;
    #[ignore = "pos p95 36 cm, jerks 9"]
    jog_n6: Scenario::jog_start_stop(false), Net::N6;

    #[ignore = "pos p50 4.4 cm, pos p95 17 cm, jerks 8, clip 78 ms ahead of the body"]
    jog_scene_clean: Scenario::jog_start_stop(true), Net::N0;
    #[ignore = "pos p50 4.4 cm, pos p95 17 cm, jerks 8, clip 63 ms ahead of the body"]
    jog_scene_n1: Scenario::jog_start_stop(true), Net::N1;
    #[ignore = "pos p95 38 cm, jerks 13"]
    jog_scene_n2: Scenario::jog_start_stop(true), Net::N2;
    #[ignore = "jerks 8, clip 112 ms behind the body"]
    jog_scene_n3: Scenario::jog_start_stop(true), Net::N3;
    #[ignore = "pos p95 33 cm, jerks 18, clip 83 ms ahead of the body"]
    jog_scene_n4: Scenario::jog_start_stop(true), Net::N4;
    #[ignore = "pos p50 4.4 cm, pos p95 17 cm, jerks 8, weights p95 0.42, clip 164 ms behind the body"]
    jog_scene_n5_livekit_late: Scenario::jog_start_stop(true), Net::N5_LIVEKIT_LATE;
    #[ignore = "pos p50 4.4 cm, pos p95 23 cm, jerks 8, weights p95 0.58, clip 218 ms ahead of the body"]
    jog_scene_n5_pulse_late: Scenario::jog_start_stop(true), Net::N5_PULSE_LATE;
    #[ignore = "pos p95 33 cm, jerks 16, clip 92 ms ahead of the body"]
    jog_scene_n6: Scenario::jog_start_stop(true), Net::N6;

    #[ignore = "latency 195 ms past the network, pos p95 81 cm, weights p95 0.27, clip 219 ms behind the body, extra clip changes 1"]
    start_after_standing_clean: Scenario::start_after_standing(), Net::N0;
    #[ignore = "latency 175 ms past the network, pos p95 81 cm, weights p95 0.27, clip 218 ms behind the body, extra clip changes 1"]
    start_after_standing_n1: Scenario::start_after_standing(), Net::N1;
    #[ignore = "latency 190 ms past the network, pos p95 96 cm, jerks 7, clip 223 ms behind the body"]
    start_after_standing_n2: Scenario::start_after_standing(), Net::N2;
    #[ignore = "latency 215 ms past the network, pos p95 161 cm, clip mismatch 17%, weights p95 1.00, clip 392 ms behind the body, clip changes missed 1"]
    start_after_standing_n3: Scenario::start_after_standing(), Net::N3;
    #[ignore = "latency 185 ms past the network, pos p95 89 cm, clip 225 ms behind the body"]
    start_after_standing_n6: Scenario::start_after_standing(), Net::N6;

    #[ignore = "pos p95 18 cm, yaw p95 9°, jerks 11, clip 60 ms ahead of the body, clip changes missed 2, extra clip changes 1"]
    reverse_clean: Scenario::reverse(), Net::N0;
    #[ignore = "pos p95 22 cm, yaw p95 9°, jerks 14, clip 58 ms ahead of the body, extra clip changes 1"]
    reverse_n1: Scenario::reverse(), Net::N1;
    #[ignore = "pos p95 41 cm, jerks 13, weights p95 0.40, clip 302 ms behind the body"]
    reverse_n2: Scenario::reverse(), Net::N2;
    #[ignore = "jerks 6, weights p95 0.35, clip 131 ms behind the body, clip changes missed 3"]
    reverse_n3: Scenario::reverse(), Net::N3;
    #[ignore = "pos p95 44 cm, yaw p95 18°, jerks 13, clip mismatch 10%, weights p95 0.65, clip 450 ms behind the body, clip changes missed 2"]
    reverse_n6: Scenario::reverse(), Net::N6;

    #[ignore = "pos p50 6.8 cm, pos p95 17 cm, yaw p95 11°, jerks 10, clip 52 ms behind the body, extra clip changes 1"]
    zigzag_clean: Scenario::zigzag(), Net::N0;
    #[ignore = "pos p50 6.8 cm, pos p95 19 cm, yaw p95 15°, jerks 13, clip 54 ms ahead of the body, extra clip changes 1"]
    zigzag_n1: Scenario::zigzag(), Net::N1;
    #[ignore = "pos p95 38 cm, yaw p95 49°, jerks 18, clip 100 ms behind the body"]
    zigzag_n2: Scenario::zigzag(), Net::N2;
    #[ignore = "pos p95 43 cm, yaw p95 61°, jerks 11, weights p95 0.53, clip 195 ms ahead of the body, clip changes missed 1"]
    zigzag_n3: Scenario::zigzag(), Net::N3;
    #[ignore = "pos p95 33 cm, yaw p95 49°, jerks 12"]
    zigzag_n6: Scenario::zigzag(), Net::N6;

    stand_clean: Scenario::stand(), Net::N0;
    stand_n2: Scenario::stand(), Net::N2;
    stand_n4: Scenario::stand(), Net::N4;

    #[ignore = "jump peak off 6 cm, jerks 2"]
    jump_standing_clean: Scenario::jump_standing(), Net::N0;
    #[ignore = "jump peak off 10 cm, jerks 1, clip 56 ms ahead of the body"]
    jump_standing_n1: Scenario::jump_standing(), Net::N1;
    #[ignore = "latency 245 ms past the network, jump peak off 94 cm, jerks 2, clip 122 ms ahead of the body"]
    jump_standing_n2: Scenario::jump_standing(), Net::N2;
    #[ignore = "pos p95 244 cm, jump peak off 49 cm, jerks 2, clip mismatch 70%, weights p95 1.00, clip 142 ms behind the body, clip changes missed 1"]
    jump_standing_n3: Scenario::jump_standing(), Net::N3;
    #[ignore = "pos p95 27 cm, jump peak off 41 cm, jerks 4, clip 112 ms ahead of the body"]
    jump_standing_n6: Scenario::jump_standing(), Net::N6;

    #[ignore = "pos p95 30 cm, jump peak off 8 cm, jerks 2, clip 73 ms behind the body, extra clip changes 1"]
    jump_running_clean: Scenario::jump_running(false), Net::N0;
    #[ignore = "pos p95 31 cm, jerks 2, clip 82 ms behind the body, extra clip changes 1"]
    jump_running_n1: Scenario::jump_running(false), Net::N1;
    #[ignore = "pos p95 46 cm, jump peak off 23 cm, jerks 13, clip 137 ms behind the body"]
    jump_running_n2: Scenario::jump_running(false), Net::N2;
    #[ignore = "pos p95 73 cm, jump peak off 10 cm, jerks 6, clip mismatch 35%, weights p95 1.00, clip 118 ms behind the body, clip changes missed 1"]
    jump_running_n3: Scenario::jump_running(false), Net::N3;
    #[ignore = "pos p95 31 cm, jerks 10"]
    jump_running_n6: Scenario::jump_running(false), Net::N6;

    #[ignore = "pos p95 29 cm, jump peak off 8 cm, jerks 2"]
    jump_running_scene_clean: Scenario::jump_running(true), Net::N0;
    #[ignore = "pos p95 31 cm, jump peak off 24 cm, jerks 2"]
    jump_running_scene_n1: Scenario::jump_running(true), Net::N1;
    #[ignore = "pos p95 48 cm, jump peak off 34 cm, jerks 11, weights p95 0.42, clip 118 ms ahead of the body"]
    jump_running_scene_n2: Scenario::jump_running(true), Net::N2;
    #[ignore = "pos p95 31 cm, jump peak off 24 cm, jerks 2, clip mismatch 4%, weights p95 0.71, clip 161 ms behind the body"]
    jump_running_scene_n5_livekit_late: Scenario::jump_running(true), Net::N5_LIVEKIT_LATE;
    #[ignore = "pos p95 35 cm, jump peak off 24 cm, jerks 10, clip mismatch 11%, weights p95 0.92, clip 210 ms ahead of the body"]
    jump_running_scene_n5_pulse_late: Scenario::jump_running(true), Net::N5_PULSE_LATE;

    #[ignore = "pos p95 17 cm, jump peak off 7 cm, jerks 4, weights p95 0.33, clip 67 ms ahead of the body"]
    double_jump_clean: Scenario::double_jump(), Net::N0;
    #[ignore = "pos p95 28 cm, jump peak off 7 cm, jerks 7, weights p95 0.50, clip 56 ms ahead of the body"]
    double_jump_n1: Scenario::double_jump(), Net::N1;
    #[ignore = "pos p95 32 cm, jump peak off 32 cm, jerks 7, weights p95 0.50, clip 120 ms behind the body"]
    double_jump_n2: Scenario::double_jump(), Net::N2;
    #[ignore = "pos p95 41 cm, jump peak off 81 cm, jerks 5, weights p95 0.67, clip 97 ms behind the body"]
    double_jump_n3: Scenario::double_jump(), Net::N3;

    #[ignore = "pos p50 5.7 cm, pos p95 23 cm, jump peak off 7 cm, jerks 15, weights p95 0.33, clip 82 ms ahead of the body, extra clip changes 1"]
    glide_clean: Scenario::glide(), Net::N0;
    #[ignore = "pos p50 5.7 cm, pos p95 44 cm, jump peak off 7 cm, jerks 19, weights p95 0.50, clip 78 ms ahead of the body, extra clip changes 1"]
    glide_n1: Scenario::glide(), Net::N1;
    #[ignore = "pos p95 51 cm, jump peak off 32 cm, jerks 20, clip mismatch 8%, weights p95 0.83, clip 143 ms behind the body, clip changes missed 1"]
    glide_n2: Scenario::glide(), Net::N2;
    #[ignore = "pos p95 32 cm, jump peak off 81 cm, jerks 12, clip mismatch 8%, weights p95 0.92, clip 122 ms behind the body, clip changes missed 1"]
    glide_n3: Scenario::glide(), Net::N3;
    #[ignore = "pos p95 53 cm, jerks 23, weights p95 0.50, clip 93 ms ahead of the body"]
    glide_n4: Scenario::glide(), Net::N4;
}

/// Every scenario plays through once on a clean path and measures finite numbers, whatever the
/// thresholds: the rig and the metrics still run end to end when the cells above are ignored.
#[test]
fn every_scenario_runs_through_the_rig() {
    let scenarios = [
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
    ];
    for scenario in &scenarios {
        let m = measure_cell(scenario, &Net::N0, &[(1, Frames::at(60.0))]);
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

/// A jog seen at 60 frames a second with a 200 ms frame every second.
#[test]
#[ignore = "pos p50 4.4 cm, pos p95 21 cm, jerks 4, clip mismatch 5%, weights p95 0.33, clip 58 ms behind the body, extra clip changes 1"]
fn jog_n1_with_frame_hiccups() {
    let frames = Frames {
        fps: 60.0,
        hiccup: Some((1.0, 0.2)),
    };
    hold(
        Scenario::jog_start_stop(false),
        Net::N1,
        &[(4, frames), (5, frames)],
    );
}
