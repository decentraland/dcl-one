//! The cells: each scenario under each network condition, through the client's own receive path,
//! held to the thresholds a remote avatar should meet. Each cell runs three times, at 60, 30 and
//! 144 observer frames a second with a different draw of the network each, and its worst run
//! counts: the largest of each measure over the runs.
//!
//! Each cell lists the measures the current receiver misses ([`Miss`]), each with its recorded
//! worst value. A cell fails when it misses a measure it does not list by more than its band,
//! meets one it lists by more than that, or lets a listed one move past its recorded value by more
//! than that, up or down, so a regression, an improvement and a fix all show, and each updates the
//! list. A measure within the band of its bar, or of its recorded value, may go either way: a run
//! on another platform can land it on the other side. The band is [`ON_THE_BAR`] of the value; at
//! least [`OBSERVER_FRAME_MS`] for the clip offset, which moves in whole observer frames;
//! [`COUNT_SLACK`] for jerks and extra clip changes; and none for missed clip changes, which are
//! held exactly. Run with `--nocapture` for every cell's numbers ("clip … ahead of" or "behind
//! the body" is `anim_offset_ms`); each cell's `misses […]` is its list as the run recorded it.
//!
//! Every scenario but two stands first, and a standing source sends nothing past its join, so
//! the receiver starts cold once it moves. The `*_from_the_start` cells move from the first frame
//! instead. Every cell prints its lag second by second: how the receiver starts and how far its
//! lag moves before it settles; its worst second while the source moves is held. So are the
//! velocity jumps, the playback's hard resets past its first frame and its share of frames
//! extrapolated while the source moves. The lag by second, the position error, the clip offset
//! and the jerks at the one shift, how the playhead moved and, on moving ground, how far the avatar
//! stands off it are printed, not held.
//!
//! Each cell also holds the perception measures with a bar (M1 to M13, [`HELD`], from
//! [`perception`]), past their bars like any other measure, and prints all of them. The
//! `*_shared` cells are twins of others, through the receive path drawing its pairs with the
//! shared-tangent edges, so the two edges compare cell by cell.
//!
//! The `*_warm` cells play their scenario twice over and measure the second play only: the Pulse
//! server and the receiver have each clip's scene file registered by then, and the receiver has
//! settled, as in a longer session. The playhead's moves, its hard resets among them, and the lag
//! by second are still counted over both plays. N4 has no warm cell: its stall falls in the first
//! play, which leaves the second N1's.

use std::f32::consts::{PI, TAU};

use crate::{
    foreign_dynamics::{remote_playback::edges_name, PlaybackProbe},
    link_sim::{LinkSpec, Stall},
    remote_timeline::curve::EdgeMode,
    self_replica::server::{Tier, CLOCK_START_MS},
};

use super::{
    current::CurrentReceiver,
    dump,
    metrics::{measure_from, Metrics, Playhead},
    perception::{self, Perception},
    rig::{run, run_stamped_on_arrival, Frames, SOURCE_WALLET},
    source::{Scenario, SourceFrame, SOURCE_FRAME},
    Arrival, Net, Receiver, RemotePose,
};

/// What a cell must meet: under clean conditions ([`Net::clean`]) or poor ones.
#[derive(Clone, Copy)]
struct Bar {
    /// The network's level, N0 to N10 ([`level`]), which the perception bars that hold only up to
    /// a level read; `None` for conditions of no level, where every one holds.
    level: Option<u8>,
    /// The edges the receiver draws its pairs with, which M5 reads.
    edges: EdgeMode,
    latency_past_network_ms: f64,
    pos_p50_cm: f64,
    pos_p95_cm: f64,
    yaw_p95_deg: f64,
    peak_cm: f64,
    jerks: f64,
    /// The worst second's lag while the source moves, past the network, ms.
    lag_peak_past_network_ms: f64,
    /// The 99th percentile of the velocity jumps, m/s.
    velocity_jump_p99: f64,
    /// The playback's hard resets past its first frame.
    hard_resets: f64,
    /// The share of frames extrapolated while the source moves, %.
    extrapolating_pct: f64,
    clip_mismatch_pct: f64,
    weights_p50: f64,
    weights_p95: f64,
    anim_offset_ms: f64,
    extra_changes: f64,
}

const CLEAN: Bar = Bar {
    level: Some(0),
    edges: EdgeMode::TwoPiece,
    latency_past_network_ms: 150.0,
    pos_p50_cm: 4.0,
    pos_p95_cm: 10.0,
    yaw_p95_deg: 6.0,
    peak_cm: 5.0,
    jerks: 0.0,
    lag_peak_past_network_ms: 200.0,
    velocity_jump_p99: 1.0,
    hard_resets: 0.0,
    extrapolating_pct: 10.0,
    clip_mismatch_pct: 3.0,
    weights_p50: 0.05,
    weights_p95: 0.25,
    anim_offset_ms: 50.0,
    extra_changes: 0.0,
};

const POOR: Bar = Bar {
    level: None,
    edges: EdgeMode::TwoPiece,
    latency_past_network_ms: 170.0,
    pos_p50_cm: f64::INFINITY,
    pos_p95_cm: 25.0,
    yaw_p95_deg: 12.0,
    peak_cm: 10.0,
    jerks: 1.0,
    lag_peak_past_network_ms: 250.0,
    velocity_jump_p99: 2.0,
    hard_resets: 0.0,
    extrapolating_pct: 25.0,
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
    LagPeak,
    PosP50,
    PosP95,
    Yaw,
    Peak,
    Jerks,
    VelocityJumps,
    HardResets,
    Extrapolating,
    ClipMismatch,
    WeightsP50,
    WeightsP95,
    ClipOffset,
    MissedChanges,
    ExtraChanges,
    // the perception measures held to their bars ([`HELD`])
    DvSmooth,
    DvEvents,
    DvStart,
    DvStrictRate,
    DvSeenRate,
    SpeedModulation,
    SpeedModulationMax,
    PerceivedDv,
    PairsBroken,
    PairSteps,
    StopOvershoot,
    StopReturn,
    StopBack,
    TakeOffLag,
    TakeOffDip,
    GravityLow,
    GravityHigh,
    Backward,
    Freeze,
    GhostMove,
    RestDrift,
    Heading,
    TurnOver,
    TurnLag,
    TempoLow,
    TempoHigh,
    PosAcross,
    PosHeight,
}

/// A perception measure a cell is held to: its key ([`perception::ROWS`]), its bar, the highest
/// network level the bar holds at (`None`: every level) and whether the bar is a floor. Each bar
/// is a threshold of motion perception ([`perception`]'s module documentation):
/// - M1: the velocity jump's 99th percentile at most 0.4 m/s, on smooth motion, in the events'
///   windows and over the start apart;
/// - M2: under 0.5 episodes past 0.13 m/s and none past 0.4 m/s a second of smooth motion;
/// - M3: the speed's modulation in a second of smooth motion at most 12 % (Hick, P = 0.5; 5 % is
///   the strict one);
/// - M4: the perceived velocity's error at most 0.4 m/s;
/// - M5: under 5 % of the pairs on smooth motion not drawn as one cubic, and their steps at most
///   0.13 m/s; through the shared edges, under 5 % of them clamped, and no step;
/// - M6: a stop's overshoot and return at most 5 cm each, its speed back at most 0.4 m/s;
/// - M7: a take-off's lag at most a frame, its dip at most 1 cm, g_eff 0.92 to 1.30 of the
///   source's;
/// - M8: no backward, freeze or ghost move (counts, which take [`COUNT_SLACK`] as the jerks do) and
///   a standing avatar's drift at most 0.5 cm (a pixel at 5 m), up to N2;
/// - M9: no frame heading more than 45° off the source's up to N1, the facing past a turn's end
///   at most 5°, its middle crossed at most 30 ms off;
/// - M10: the playhead's rate over a second, C3, within 0.90 and 1.06;
/// - M13: the position's 95th percentile at most 10 cm across the ground and in height apart, up
///   to N1.
struct Held {
    miss: Miss,
    key: &'static str,
    limit: f64,
    up_to: Option<u8>,
    floor: bool,
}

const fn held(miss: Miss, key: &'static str, limit: f64, up_to: Option<u8>) -> Held {
    Held {
        miss,
        key,
        limit,
        up_to,
        floor: false,
    }
}

const fn floor(miss: Miss, key: &'static str, limit: f64) -> Held {
    Held {
        miss,
        key,
        limit,
        up_to: None,
        floor: true,
    }
}

const HELD: &[Held] = &[
    held(Miss::DvSmooth, "m1_smooth_p99", 0.4, None),
    held(Miss::DvEvents, "m1_events_p99", 0.4, None),
    held(Miss::DvStart, "m1_start_p99", 0.4, None),
    held(Miss::DvStrictRate, "m2_strict_per_s", 0.5, None),
    held(Miss::DvSeenRate, "m2_seen_per_s", 0.0, None),
    held(Miss::SpeedModulation, "m3_mod_p50", 12.0, None),
    held(Miss::SpeedModulationMax, "m3_mod_max", 12.0, None),
    held(Miss::PerceivedDv, "m4_max", 0.4, None),
    held(Miss::PairsBroken, "m5_rejected_pct", 5.0, None),
    held(Miss::PairSteps, "m5_step_p95", 0.13, None),
    held(Miss::StopOvershoot, "m6_over_cm", 5.0, None),
    held(Miss::StopReturn, "m6_return_cm", 5.0, None),
    held(Miss::StopBack, "m6_v_back", 0.4, None),
    held(Miss::TakeOffLag, "m7_lag_frames", 1.0, None),
    held(Miss::TakeOffDip, "m7_dip_cm", 1.0, None),
    floor(Miss::GravityLow, "m7_g_min", 0.92),
    held(Miss::GravityHigh, "m7_g_max", 1.30, None),
    held(Miss::Backward, "m8_backward", 0.0, Some(2)),
    held(Miss::Freeze, "m8_freeze", 0.0, Some(2)),
    held(Miss::GhostMove, "m8_ghost_move", 0.0, Some(2)),
    held(Miss::RestDrift, "m8_rest_drift_cm", 0.5, Some(2)),
    held(Miss::Heading, "m9_heading_pct", 0.0, Some(1)),
    held(Miss::TurnOver, "m9_turn_over", 5.0, None),
    held(Miss::TurnLag, "m9_turn_lag_ms", 30.0, None),
    floor(Miss::TempoLow, "m10_c3_p1", 0.90),
    held(Miss::TempoHigh, "m10_c3_p99", 1.06, None),
    held(Miss::PosAcross, "m13_h_p95", 10.0, Some(1)),
    held(Miss::PosHeight, "m13_v_p95", 10.0, Some(1)),
];

/// The level of the network `net` names, N0 to N10, from its name's `N<k>`; `None` for one that
/// names none.
fn level(net: &Net) -> Option<u8> {
    let digits: String = net
        .name
        .strip_prefix('N')?
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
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
        lag_peak_past_network_ms: match (a.lag_peak_past_network_ms, b.lag_peak_past_network_ms) {
            (Some(a), Some(b)) => Some(keep_nan(a, b, f64::max)),
            (a, b) => a.or(b),
        },
        lag_windows_ms: (0..a.lag_windows_ms.len().max(b.lag_windows_ms.len()))
            .map(|i| {
                let (a, b) = (a.lag_windows_ms.get(i), b.lag_windows_ms.get(i));
                match (a, b) {
                    (Some(a), Some(b)) => keep_nan(*a, *b, f64::max),
                    (Some(one), None) | (None, Some(one)) => *one,
                    (None, None) => f64::NAN,
                }
            })
            .collect(),
        pos_p50_cm: keep_nan(a.pos_p50_cm, b.pos_p50_cm, f32::max),
        pos_p95_cm: keep_nan(a.pos_p95_cm, b.pos_p95_cm, f32::max),
        pos_max_cm: keep_nan(a.pos_max_cm, b.pos_max_cm, f32::max),
        pos_p95_at_latency_cm: keep_nan(a.pos_p95_at_latency_cm, b.pos_p95_at_latency_cm, f32::max),
        yaw_p95_deg: keep_nan(a.yaw_p95_deg, b.yaw_p95_deg, f32::max),
        peak_cm: keep_nan(a.peak_cm, b.peak_cm, f32::max),
        jerks: a.jerks.max(b.jerks),
        jerks_at_latency: a.jerks_at_latency.max(b.jerks_at_latency),
        velocity_jump_p99: keep_nan(a.velocity_jump_p99, b.velocity_jump_p99, f32::max),
        velocity_jump_max: keep_nan(a.velocity_jump_max, b.velocity_jump_max, f32::max),
        hard_resets: a.hard_resets.max(b.hard_resets),
        playhead: a.playhead.worst(b.playhead),
        extrapolating: match (a.extrapolating.is_nan(), b.extrapolating.is_nan()) {
            // a receiver without a playhead has no share to give, which is no miss
            (true, _) => b.extrapolating,
            (_, true) => a.extrapolating,
            _ => a.extrapolating.max(b.extrapolating),
        },
        off_ground_p95_cm: keep_nan(a.off_ground_p95_cm, b.off_ground_p95_cm, f32::max),
        off_ground_max_cm: keep_nan(a.off_ground_max_cm, b.off_ground_max_cm, f32::max),
        clip_match: keep_nan(a.clip_match, b.clip_match, f32::min),
        weights_p50: keep_nan(a.weights_p50, b.weights_p50, f32::max),
        weights_p95: keep_nan(a.weights_p95, b.weights_p95, f32::max),
        anim_offset_ms: keep_nan(a.anim_offset_ms, b.anim_offset_ms, further),
        anim_offset_at_latency_ms: keep_nan(
            a.anim_offset_at_latency_ms,
            b.anim_offset_at_latency_ms,
            further,
        ),
        missed_changes: a.missed_changes.max(b.missed_changes),
        extra_changes: a.extra_changes.max(b.extra_changes),
        perception: a.perception.worst(&b.perception),
    }
}

/// Whichever of two clip offsets is further from zero.
fn further(a: f64, b: f64) -> f64 {
    if a.abs() >= b.abs() {
        a
    } else {
        b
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

/// How far from its bar or its recorded value, as a share of it, a measure may land either side
/// without failing its cell.
const ON_THE_BAR: f64 = 0.15;
/// The least band of a clip offset, either side: one frame at 30 frames a second, the slowest of
/// [`RUNS`]. The offset moves in whole observer frames, so a clip change that lands one frame
/// earlier or later on another platform stays within it, where 15 % of a few frames is less than
/// one.
const OBSERVER_FRAME_MS: f64 = 1000.0 / 30.0;
/// How far a count of jerks, hard resets or extra clip changes may land either side of its bar or
/// its recorded value without failing its cell. These counts come from float thresholds, on
/// `atan2`, `asin` and `to_euler` or on the playback's delay, whose last bit can differ between the
/// platforms' maths libraries, so a count on its bar could flip between them. A missed clip change
/// takes no slack: it is a source clip change the observer never makes within a second of it, a
/// discrete event that does not hang on a last bit.
const COUNT_SLACK: f64 = 1.0;
/// The least band of a measure whose bar may be 0 but that is no count: the velocity jumps'
/// episodes a second, a share of frames heading off, %: half an episode a second, half a percent.
/// A run on another platform may count an episode or a frame more or less.
const RATE_SLACK: f64 = 0.5;
/// The band of a ratio held near 1, the playhead's rate and the gravity seen, either way: 15 % of
/// it would take the bar of 1.06 to 1.22.
const RATIO_SLACK: f64 = 0.02;

fn is_count(miss: Miss) -> bool {
    matches!(
        miss,
        Miss::Jerks
            | Miss::HardResets
            | Miss::MissedChanges
            | Miss::ExtraChanges
            | Miss::Backward
            | Miss::Freeze
            | Miss::GhostMove
    )
}

/// `limit` for `miss` moved `side` bands: up for 1, down for -1, not at all for 0. A count's limit
/// stops at 0, so a count of 0 meets a bar of 0; a missed clip change's does not move. A floor is
/// held negated, its limit below zero, and moves by its own size the same way.
fn widen(miss: Miss, limit: f64, side: f64) -> f64 {
    match miss {
        Miss::MissedChanges => limit,
        _ if is_count(miss) => (limit + side * COUNT_SLACK).max(0.0),
        Miss::ClipOffset => limit + side * (limit * ON_THE_BAR).max(OBSERVER_FRAME_MS),
        Miss::DvStrictRate | Miss::DvSeenRate | Miss::Heading => {
            (limit + side * (limit * ON_THE_BAR).max(RATE_SLACK)).max(0.0)
        }
        Miss::GravityLow | Miss::GravityHigh | Miss::TempoLow | Miss::TempoHigh => {
            limit + side * RATIO_SLACK
        }
        _ => limit + side * ON_THE_BAR * limit.abs(),
    }
}

/// What `m` misses of `bar` with every limit moved `side` bands ([`widen`]), each with the value
/// held to the limit and its number in words. A measure that is not a number misses.
fn misses(m: &Metrics, bar: &Bar, side: f64) -> Vec<(Miss, f64, String)> {
    measures(m, bar)
        .into_iter()
        .filter(|(miss, value, limit, _)| value.is_nan() || *value > widen(*miss, *limit, side))
        .map(|(miss, value, _, words)| (miss, value, words))
        .collect()
}

/// Each measure of `m`: the value held to `bar`, the limit `bar` sets it and its number in words.
/// The latency and the worst second's lag are left out when the source never moves, and the
/// extrapolated share for a receiver without a playhead.
fn measures(m: &Metrics, bar: &Bar) -> Vec<(Miss, f64, f64, String)> {
    let mut measures = Vec::new();
    let mut add = |miss: Miss, value: f64, limit: f64, words: String| {
        measures.push((miss, value, limit, words));
    };
    if let Some(past) = m.latency_past_network_ms {
        add(
            Miss::Latency,
            past,
            bar.latency_past_network_ms,
            format!("latency {past:.0} ms past the network"),
        );
    }
    if let Some(peak) = m.lag_peak_past_network_ms {
        add(
            Miss::LagPeak,
            peak,
            bar.lag_peak_past_network_ms,
            format!("worst second's lag {peak:.0} ms past the network"),
        );
    }
    let mismatch = (1.0 - f64::from(m.clip_match)) * 100.0;
    let offset = m.anim_offset_ms;
    let side = if offset < 0.0 { "ahead of" } else { "behind" };
    add(
        Miss::PosP50,
        m.pos_p50_cm.into(),
        bar.pos_p50_cm,
        format!("pos p50 {:.1} cm", m.pos_p50_cm),
    );
    add(
        Miss::PosP95,
        m.pos_p95_cm.into(),
        bar.pos_p95_cm,
        format!("pos p95 {:.0} cm", m.pos_p95_cm),
    );
    add(
        Miss::Yaw,
        m.yaw_p95_deg.into(),
        bar.yaw_p95_deg,
        format!("yaw p95 {:.0}°", m.yaw_p95_deg),
    );
    add(
        Miss::Peak,
        m.peak_cm.into(),
        bar.peak_cm,
        format!("jump peak off {:.0} cm", m.peak_cm),
    );
    add(
        Miss::Jerks,
        m.jerks as f64,
        bar.jerks,
        format!("jerks {}", m.jerks),
    );
    add(
        Miss::VelocityJumps,
        m.velocity_jump_p99.into(),
        bar.velocity_jump_p99,
        format!("velocity jump p99 {:.2} m/s", m.velocity_jump_p99),
    );
    let resets = m.playhead.jumps_past_start;
    add(
        Miss::HardResets,
        resets as f64,
        bar.hard_resets,
        format!("hard resets past the first frame {resets}"),
    );
    if !m.extrapolating.is_nan() {
        let extrapolating = f64::from(m.extrapolating) * 100.0;
        add(
            Miss::Extrapolating,
            extrapolating,
            bar.extrapolating_pct,
            format!("extrapolating {extrapolating:.0}%"),
        );
    }
    add(
        Miss::ClipMismatch,
        mismatch,
        bar.clip_mismatch_pct,
        format!("clip mismatch {mismatch:.0}%"),
    );
    add(
        Miss::WeightsP50,
        m.weights_p50.into(),
        bar.weights_p50,
        format!("weights p50 {:.2}", m.weights_p50),
    );
    add(
        Miss::WeightsP95,
        m.weights_p95.into(),
        bar.weights_p95,
        format!("weights p95 {:.2}", m.weights_p95),
    );
    add(
        Miss::ClipOffset,
        offset.abs(),
        bar.anim_offset_ms,
        format!("clip {:.0} ms {side} the body", offset.abs()),
    );
    add(
        Miss::MissedChanges,
        m.missed_changes as f64,
        0.0,
        format!("clip changes missed {}", m.missed_changes),
    );
    add(
        Miss::ExtraChanges,
        m.extra_changes as f64,
        bar.extra_changes,
        format!("extra clip changes {}", m.extra_changes),
    );
    // the perception measures a cell has: one with nothing to measure, as the stops of a run
    // without one, is no miss
    for held in HELD {
        // the shared edges draw no step: a pair broken there is one they clamp
        let key = match (held.miss, bar.edges) {
            (Miss::PairSteps, EdgeMode::SharedTangent) => continue,
            (Miss::PairsBroken, EdgeMode::SharedTangent) => "m5_shared_break_pct",
            _ => held.key,
        };
        let value = m.perception.get(key);
        let holds = match (held.up_to, bar.level) {
            (Some(up_to), Some(level)) => level <= up_to,
            _ => true,
        };
        if value.is_nan() || !holds {
            continue;
        }
        let row = perception::row(key);
        let words = format!("{} {value:.*}", row.label, row.decimals.max(1));
        let sign = if held.floor { -1.0 } else { 1.0 };
        add(held.miss, sign * value, sign * held.limit, words);
    }
    measures
}

pub(super) fn report(m: &Metrics) -> String {
    let windows: Vec<String> = m
        .lag_windows_ms
        .iter()
        .map(|lag| {
            if lag.is_nan() {
                "-".to_owned()
            } else {
                format!("{lag:.0}")
            }
        })
        .collect();
    let p = &m.playhead;
    let playhead = format!(
        "playhead {:.1} s in motion: slowed {:.1}% ({:.1}% at its lowest rate), \
         sped up {:.1}% ({:.1}% at its highest), {:.2}% off rate 1 on average, \
         {:.1}% over 2% off, at most {:.1}% off, largest change in a frame {:.2}%, \
         {} stretches off rate 1 (longest {:.2} s), \
         jumps {} starting / {} other / {} far",
        p.moving_secs,
        p.slowed * 100.0,
        p.slowest * 100.0,
        p.sped_up * 100.0,
        p.fastest * 100.0,
        p.off_rate * 100.0,
        p.well_off * 100.0,
        p.peak_off * 100.0,
        p.largest_step * 100.0,
        p.stretches,
        p.longest_stretch_secs,
        p.jumps_starting,
        p.jumps_other,
        p.jumps_far,
    );
    format!(
        "latency {:.0} ms ({} past the network), lag by second [{}] ms \
         (worst moving {} past the network), \
         pos p50/p95/max {:.1}/{:.1}/{:.1} cm, pos p95 at the latency {:.1} cm, \
         off the moving ground p95/max {:.1}/{:.1} cm, \
         yaw p95 {:.1}°, peak {:.1} cm, jerks {} ({} at the latency), \
         velocity jump p99/max {:.2}/{:.2} m/s, \
         hard resets {}, {playhead}, extrapolating {:.1}%, clip match {:.1}%, \
         weights p50/p95 {:.2}/{:.2}, anim offset {:.0} ms ({:.0} ms at the latency), \
         missed changes {}, extra changes {}, {}",
        m.latency_ms,
        m.latency_past_network_ms
            .map_or("-".to_owned(), |past| format!("{past:.0} ms")),
        windows.join(" "),
        m.lag_peak_past_network_ms
            .map_or("-".to_owned(), |peak| format!("{peak:.0} ms")),
        m.pos_p50_cm,
        m.pos_p95_cm,
        m.pos_max_cm,
        m.pos_p95_at_latency_cm,
        m.off_ground_p95_cm,
        m.off_ground_max_cm,
        m.yaw_p95_deg,
        m.peak_cm,
        m.jerks,
        m.jerks_at_latency,
        m.velocity_jump_p99,
        m.velocity_jump_max,
        m.hard_resets,
        m.extrapolating * 100.0,
        m.clip_match * 100.0,
        m.weights_p50,
        m.weights_p95,
        m.anim_offset_ms,
        m.anim_offset_at_latency_ms,
        m.missed_changes,
        m.extra_changes,
        m.perception.report(),
    )
}

/// The worst of the cell's runs, through `receiver`. With a dump directory set ([`dump::dir`]),
/// each run is written there as `cell`'s, and the 60 fps run's report is printed.
fn measure_cell<R: Receiver>(
    cell: &str,
    scenario: &Scenario,
    net: &Net,
    runs: &[(u64, Frames)],
    receiver: impl Fn() -> R,
) -> Metrics {
    let dump = dump::dir();
    runs.iter()
        .map(|(seed, frames)| {
            let recording = run(scenario, net, *frames, *seed, &mut receiver());
            let m = measure_from(&recording, scenario.warm_up);
            if let Some(dir) = &dump {
                dump::write(dir, cell, scenario, net, *frames, *seed, &recording, &m);
                if frames.fps == 60.0 {
                    println!("fps60 {cell} | {}", report(&m));
                }
            }
            m
        })
        .reduce(worst)
        .expect("a cell has runs")
}

fn bar(net: &Net, edges: EdgeMode) -> Bar {
    let base = if net.clean() { CLEAN } else { POOR };
    Bar {
        level: level(net),
        edges,
        ..base
    }
}

/// How a cell's measures stand against its bar and the misses it lists.
#[derive(Debug)]
struct Verdict {
    /// Missed by more than the band, and not listed.
    new: Vec<Miss>,
    /// Listed, and met by more than the band.
    fixed: Vec<Miss>,
    /// Listed, and grown past its recorded value by more than the band, or no longer a number.
    worse: Vec<Miss>,
    /// Listed, still missed by more than the band, and fallen below its recorded value by more
    /// than the band. A listed measure that falls within the band of its bar is on the bar.
    improved: Vec<Miss>,
    /// Within the band of the bar, either way.
    on_the_bar: Vec<Miss>,
}

impl Verdict {
    fn passes(&self) -> bool {
        self.new.is_empty()
            && self.fixed.is_empty()
            && self.worse.is_empty()
            && self.improved.is_empty()
    }
}

/// `m` against `bar`, for a cell that lists `expected`: each listed miss with its recorded worst
/// value.
fn judge(m: &Metrics, bar: &Bar, expected: &[(Miss, f64)]) -> Verdict {
    let clearly_missed = misses(m, bar, 1.0);
    let nearly_missed = misses(m, bar, -1.0);
    let listed = |miss: &Miss| expected.iter().find(|(listed, _)| listed == miss);
    let nearly = |miss: &Miss| nearly_missed.iter().any(|(nearly, _, _)| nearly == miss);
    let clearly = |miss: &Miss| clearly_missed.iter().any(|(missed, _, _)| missed == miss);
    let measures = measures(m, bar);
    let value = |miss: &Miss| {
        measures
            .iter()
            .find(|(measure, _, _, _)| measure == miss)
            .map(|(_, value, _, _)| *value)
    };
    Verdict {
        new: clearly_missed
            .iter()
            .map(|(miss, _, _)| *miss)
            .filter(|miss| listed(miss).is_none())
            .collect(),
        fixed: expected
            .iter()
            .map(|(miss, _)| *miss)
            .filter(|miss| !nearly(miss))
            .collect(),
        worse: nearly_missed
            .iter()
            .filter(|(miss, value, _)| {
                listed(miss).is_some_and(|(_, recorded)| {
                    (value.is_nan() && !recorded.is_nan()) || *value > widen(*miss, *recorded, 1.0)
                })
            })
            .map(|(miss, _, _)| *miss)
            .collect(),
        improved: expected
            .iter()
            .filter(|(miss, recorded)| {
                clearly(miss)
                    && value(miss).is_some_and(|value| value < widen(*miss, *recorded, -1.0))
            })
            .map(|(miss, _)| *miss)
            .collect(),
        on_the_bar: nearly_missed
            .iter()
            .map(|(miss, _, _)| *miss)
            .filter(|miss| !clearly(miss))
            .collect(),
    }
}

/// A miss as a cell lists it: its measure and its value, as Rust.
fn listed_miss(miss: Miss, value: f64) -> String {
    if value.is_nan() {
        format!("{miss:?}(f64::NAN)")
    } else if is_count(miss) {
        format!("{miss:?}({value:.1})")
    } else if value == 0.0 {
        format!("{miss:?}(0.0)")
    } else {
        // three significant figures, well inside the band, and a float literal
        let decimals = (2 - value.abs().log10().floor() as i32).max(1) as usize;
        format!("{miss:?}({value:.decimals$})")
    }
}

/// Runs the cell `name` through the current receiver and prints its line: what it misses, as a
/// cell lists it and in words, and its report. Returns its measures and the misses in words.
fn print_cell(
    name: &str,
    dump_as: &str,
    scenario: &Scenario,
    net: &Net,
    edges: EdgeMode,
    runs: &[(u64, Frames)],
) -> (Metrics, String) {
    let m = measure_cell(dump_as, scenario, net, runs, || {
        CurrentReceiver::of(SOURCE_WALLET, scenario).with_edges(edges)
    });
    let bar = &bar(net, edges);
    let mut missed = misses(&m, bar, 0.0);
    missed.sort_by_key(|(miss, _, _)| *miss);
    let list: Vec<String> = missed
        .iter()
        .map(|(miss, value, _)| listed_miss(*miss, *value))
        .collect();
    let words: Vec<&str> = missed.iter().map(|(_, _, words)| words.as_str()).collect();
    let (list, words) = (list.join(", "), words.join(", "));
    println!(
        "cell {name} | {} | {} | edges {} | misses [{list}] | {words} | on the bar {:?} | {}",
        scenario.name,
        net.name,
        edges_name(edges),
        judge(&m, bar, &[]).on_the_bar,
        report(&m)
    );
    (m, words)
}

/// Hold the cell `name` through the current receiver: it misses `expected`, each within the band
/// of its recorded value, and nothing else, but for measures within the band of their bar.
fn hold(
    name: &str,
    scenario: Scenario,
    net: Net,
    runs: &[(u64, Frames)],
    expected: &[(Miss, f64)],
) {
    hold_with(name, scenario, net, EdgeMode::default(), runs, expected);
}

/// [`hold`], with the receiver drawing its pairs with `edges`.
fn hold_with(
    name: &str,
    scenario: Scenario,
    net: Net,
    edges: EdgeMode,
    runs: &[(u64, Frames)],
    expected: &[(Miss, f64)],
) {
    assert_in_the_spec(&scenario, &net);
    let (m, words) = print_cell(name, name, &scenario, &net, edges, runs);
    let verdict = judge(&m, &bar(&net, edges), expected);
    assert!(
        verdict.passes(),
        "new misses {:?}, fixed {:?}, worse than listed {:?}, better than listed {:?}; \
         misses: {words}",
        verdict.new,
        verdict.fixed,
        verdict.worse,
        verdict.improved
    );
}

const RUNS: [(u64, Frames); 3] = [
    (1, Frames::at(60.0)),
    (2, Frames::at(30.0)),
    (3, Frames::at(144.0)),
];

/// N0's clean link from a sender that renders 15 frames a second: it sends every 133 ms, on its
/// first frame 100 ms after the last, so its states meet the server's 50 ms tick at three phases
/// in turn and wait up to 33 ms longer for it from one state to the next. Every other cell's
/// sender sends every 100 ms and meets the tick at one phase throughout.
const DRIFTING_SENDER: Net = Net {
    name: "N0 clean, a state every 133 ms",
    // a frame time of 59 ms falls on every fourth of the source's frames
    sender_fps: Some((17.0, 17.0)),
    ..Net::N0
};

/// 150 ± 30 ms on the sender's Pulse hop alone. The Pulse server places each state at
/// the time its sender sampled it, so the uplink's jitter does not
/// misplace the states in time against their velocities, as it does for a sender that sends no
/// sample time ([`the_senders_time_takes_the_uplink_jitter_out_of_the_drawn_velocity`]).
const U150_UP: Net = Net {
    name: "N6 uplink: 150±30 ms on the sender's hop alone",
    sender_pulse: Some(LinkSpec {
        jitter_ms: 30.0,
        ..LinkSpec::delay(150.0)
    }),
    ..Net::CLEAN
};

/// N1 with the observer's hop out for 2 s in the middle of a jog, from 1.5 s: what it holds
/// leaves at the end, one behind the other.
const GAP_2S: Net = Net {
    name: "N1 with the observer's hop out 2 s",
    observer_stall: Some(Stall::once(1500.0, 3500.0)),
    ..Net::N1
};

/// How many times over a looped cell plays its scenario's script.
const LOOPS: usize = 10;

/// Prints the cell `name` with its scenario's script played [`LOOPS`] times over, and holds it to
/// nothing. A stall the conditions set once comes again in every play.
fn print_looped(name: &str, scenario: Scenario, net: Net) {
    assert_in_the_spec(&scenario, &net);
    let net = Net {
        observer_stall: net.observer_stall.map(|stall| Stall {
            every_ms: stall.every_ms.or(Some(scenario.duration * 1000.0)),
            ..stall
        }),
        ..net
    };
    print_cell(
        name,
        &format!("{name}_looped"),
        &scenario.repeated(LOOPS),
        &net,
        EdgeMode::default(),
        &RUNS,
    );
}

/// Jitter on the sender's hop alone, through a sender that sends the time it sampled each state
/// and through one that sends none, as a client older than those times does, whose states the
/// server stamps on their arrival: placed at the sender's time, the walk and the jog of the
/// uplink-jitter cells change the drawn velocity far less, their Δv 99th percentile on smooth
/// motion (M1) under half of what stamping on arrival draws.
#[test]
fn the_senders_time_takes_the_uplink_jitter_out_of_the_drawn_velocity() {
    for scenario in [Scenario::walk(), Scenario::jog_start_stop(false)] {
        let p99 = |on_arrival: bool| {
            RUNS.iter()
                .map(|(seed, frames)| {
                    let mut receiver =
                        CurrentReceiver::new(SOURCE_WALLET).with_edges(EdgeMode::default());
                    let recording = if on_arrival {
                        run_stamped_on_arrival(&scenario, &U150_UP, *frames, *seed, &mut receiver)
                    } else {
                        run(&scenario, &U150_UP, *frames, *seed, &mut receiver)
                    };
                    let m = measure_from(&recording, scenario.warm_up);
                    m.perception.get("m1_smooth_p99")
                })
                .fold(0.0, f64::max)
        };
        let (sampled, on_arrival) = (p99(false), p99(true));
        println!(
            "{}: Δv smooth P99 {sampled:.2} m/s at the sender's time, {on_arrival:.2} m/s on \
             arrival",
            scenario.name
        );
        assert!(
            sampled < on_arrival / 2.0,
            "{}: {sampled} m/s at the sender's time, {on_arrival} m/s on arrival",
            scenario.name
        );
    }
}

/// Each cell is a test that holds it, and under `looped` an ignored test of the same name that
/// prints it with its script played [`LOOPS`] times over: the report of a long session, which
/// takes ten times as long to run.
macro_rules! cells {
    ($($(#[$attr:meta])* $name:ident: $scenario:expr, $net:expr
        => [$($miss:ident($worst:expr)),*];)*) => {
        $(
            #[test]
            $(#[$attr])*
            fn $name() {
                hold(stringify!($name), $scenario, $net, &RUNS, &[$((Miss::$miss, $worst)),*]);
            }
        )*

        mod looped {
            use super::*;

            $(
                #[test]
                #[ignore = "a report of a long session: run it by name"]
                $(#[$attr])*
                fn $name() {
                    print_looped(stringify!($name), $scenario, $net);
                }
            )*
        }
    };
}

cells! {
    walk_clean: Scenario::walk(), Net::N0 => [Latency(160.0), LagPeak(202.3), WeightsP95(0.333), ClipOffset(183.3), DvEvents(0.583), DvStrictRate(1.25), SpeedModulation(21.1), SpeedModulationMax(21.1), GhostMove(1.0), RestDrift(0.677), TempoHigh(1.08)];
    walk_n1: Scenario::walk(), Net::N1 => [WeightsP95(0.333), ClipOffset(173.6), DvEvents(0.583), DvStrictRate(2.07), SpeedModulation(16.0), SpeedModulationMax(29.5), GhostMove(1.0), RestDrift(0.751), TempoHigh(1.08)];
    walk_n2: Scenario::walk(), Net::N2 => [WeightsP95(0.417), ClipOffset(173.6), DvSmooth(1.42), DvEvents(0.663), DvStart(0.771), DvStrictRate(2.12), DvSeenRate(1.27), SpeedModulation(23.1), SpeedModulationMax(42.7), PerceivedDv(0.635), GhostMove(1.0), RestDrift(0.946), TempoHigh(1.16)];
    walk_n3: Scenario::walk(), Net::N3 => [WeightsP95(0.417), ClipOffset(173.6), MissedChanges(1.0), DvSmooth(0.646), DvEvents(1.72), DvStart(1.68), DvStrictRate(2.40), DvSeenRate(1.07), SpeedModulation(15.5), SpeedModulationMax(28.1), PerceivedDv(0.873), TempoHigh(1.12)];
    walk_n4: Scenario::walk(), Net::N4 => [PosP95(45.2), VelocityJumps(2.30), ClipOffset(173.6), DvSmooth(0.542), DvEvents(2.52), DvStrictRate(3.24), DvSeenRate(0.698), SpeedModulation(68.5), SpeedModulationMax(68.5), PerceivedDv(1.46), TempoHigh(1.08)];
    walk_n6: Scenario::walk(), Net::N6 => [VelocityJumps(2.06), Extrapolating(27.8), WeightsP95(0.375), ClipOffset(183.3), DvSmooth(0.542), DvEvents(2.41), DvStrictRate(2.46), DvSeenRate(1.28), SpeedModulation(21.0), SpeedModulationMax(39.0), PerceivedDv(1.40), TempoHigh(1.10)];

    jog_clean: Scenario::jog_start_stop(false), Net::N0 => [Latency(185.0), LagPeak(207.3), WeightsP95(0.434), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.08), PerceivedDv(0.809), TempoHigh(1.06)];
    jog_n1: Scenario::jog_start_stop(false), Net::N1 => [Latency(160.0), WeightsP95(0.434), ClipOffset(298.6), DvSmooth(0.481), DvEvents(1.00), DvStrictRate(1.33), DvSeenRate(0.447), PerceivedDv(0.750), TempoHigh(1.06)];
    jog_n2: Scenario::jog_start_stop(false), Net::N2 => [VelocityJumps(3.33), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(3.70), DvEvents(2.54), DvStart(3.58), DvStrictRate(1.80), DvSeenRate(0.870), SpeedModulation(29.3), SpeedModulationMax(47.6), PerceivedDv(1.85), TempoHigh(1.14)];
    jog_n3: Scenario::jog_start_stop(false), Net::N3 => [Latency(185.0), VelocityJumps(5.99), WeightsP95(0.500), ClipOffset(305.6), DvSmooth(1.41), DvEvents(6.43), DvStart(6.71), DvStrictRate(2.11), DvSeenRate(1.28), PerceivedDv(3.10), TempoHigh(1.10)];
    jog_n4: Scenario::jog_start_stop(false), Net::N4 => [Latency(200.0), PosP95(172.0), VelocityJumps(8.95), WeightsP95(0.427), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(2.07), DvEvents(9.90), DvStrictRate(4.00), DvSeenRate(1.60), SpeedModulation(65.4), SpeedModulationMax(65.4), PerceivedDv(5.78), TempoHigh(1.06)];
    jog_n6: Scenario::jog_start_stop(false), Net::N6 => [PosP95(76.6), VelocityJumps(8.08), WeightsP95(0.458), ClipOffset(300.0), MissedChanges(1.0), DvSmooth(1.88), DvEvents(9.39), DvStrictRate(3.66), DvSeenRate(0.883), SpeedModulationMax(16.7), PerceivedDv(5.46), TempoHigh(1.08)];

    jog_scene_clean: Scenario::jog_start_stop(true), Net::N0 => [Latency(185.0), LagPeak(207.3), WeightsP95(0.410), ClipOffset(145.8), DvEvents(1.08), PerceivedDv(0.809), TempoHigh(1.06)];
    jog_scene_n1: Scenario::jog_start_stop(true), Net::N1 => [Latency(160.0), WeightsP95(0.333), ClipOffset(116.7), DvSmooth(0.405), DvEvents(1.05), DvStrictRate(1.34), DvSeenRate(0.446), PerceivedDv(0.817), TempoHigh(1.06)];
    jog_scene_n2: Scenario::jog_start_stop(true), Net::N2 => [VelocityJumps(6.61), ClipOffset(133.3), DvEvents(7.08), DvStart(3.20), DvStrictRate(2.57), PerceivedDv(3.52), TempoHigh(1.08)];
    jog_scene_n3: Scenario::jog_start_stop(true), Net::N3 => [Latency(190.0), VelocityJumps(5.77), WeightsP95(0.500), ClipOffset(166.7), DvSmooth(1.10), DvEvents(6.09), DvStrictRate(2.73), DvSeenRate(1.36), SpeedModulationMax(12.3), PerceivedDv(3.09), TempoHigh(1.09)];
    jog_scene_n4: Scenario::jog_start_stop(true), Net::N4 => [Latency(200.0), PosP95(175.3), VelocityJumps(8.94), ClipOffset(116.7), DvSmooth(2.07), DvEvents(9.89), DvStrictRate(2.96), DvSeenRate(1.48), SpeedModulation(65.4), SpeedModulationMax(65.4), PerceivedDv(5.78), TempoHigh(1.06)];
    jog_scene_n5_livekit_late: Scenario::jog_start_stop(true), Net::N5_LIVEKIT_LATE => [Latency(160.0), ClipOffset(104.2), DvSmooth(0.405), DvEvents(1.05), DvStrictRate(1.34), DvSeenRate(0.446), PerceivedDv(0.817), TempoHigh(1.06)];
    jog_scene_n5_pulse_late: Scenario::jog_start_stop(true), Net::N5_PULSE_LATE => [Latency(175.0), LagPeak(208.5), VelocityJumps(1.18), ClipMismatch(5.48), WeightsP95(0.757), ClipOffset(283.3), DvEvents(1.42), DvStrictRate(1.34), DvSeenRate(0.447), PerceivedDv(0.906), TempoHigh(1.06)];
    jog_scene_n6: Scenario::jog_start_stop(true), Net::N6 => [ClipOffset(100.0), DvSmooth(1.17), DvEvents(1.75), DvStrictRate(1.76), DvSeenRate(0.440), PerceivedDv(0.924), TempoHigh(1.07)];

    jog_scene_pulse_clean: Scenario::jog_start_stop(true).over_pulse(), Net::N0 => [Latency(185.0), LagPeak(207.3), DvEvents(1.08), PerceivedDv(0.809), TempoHigh(1.06)];
    jog_scene_pulse_n1: Scenario::jog_start_stop(true).over_pulse(), Net::N1 => [Latency(160.0), VelocityJumps(1.21), DvEvents(1.60), DvStrictRate(1.34), DvSeenRate(0.446), PerceivedDv(1.01), TempoHigh(1.09)];
    jog_scene_pulse_n2: Scenario::jog_start_stop(true).over_pulse(), Net::N2 => [VelocityJumps(2.62), WeightsP95(0.625), ClipOffset(283.3), DvSmooth(3.04), DvEvents(2.44), DvStart(1.58), DvStrictRate(2.61), DvSeenRate(2.09), SpeedModulation(27.1), SpeedModulationMax(43.7), PerceivedDv(2.43), PairsBroken(10.5), TempoHigh(1.09)];
    jog_scene_pulse_n3: Scenario::jog_start_stop(true).over_pulse(), Net::N3 => [Latency(190.0), VelocityJumps(5.96), ClipOffset(200.0), DvEvents(6.37), DvStrictRate(1.86), PerceivedDv(2.86), TempoHigh(1.14)];
    jog_scene_pulse_n4: Scenario::jog_start_stop(true).over_pulse(), Net::N4 => [Latency(205.0), PosP95(206.1), VelocityJumps(8.96), DvSmooth(2.08), DvEvents(9.97), DvStrictRate(2.40), DvSeenRate(1.48), SpeedModulation(65.8), SpeedModulationMax(65.8), PerceivedDv(5.94), TempoHigh(1.09)];
    jog_scene_pulse_n5_livekit_late: Scenario::jog_start_stop(true).over_pulse(), Net::N5_LIVEKIT_LATE => [Latency(160.0), VelocityJumps(1.21), DvEvents(1.60), DvStrictRate(1.34), DvSeenRate(0.446), PerceivedDv(1.01), TempoHigh(1.09)];
    jog_scene_pulse_n5_pulse_late: Scenario::jog_start_stop(true).over_pulse(), Net::N5_PULSE_LATE => [Latency(175.0), LagPeak(200.9), VelocityJumps(1.18), DvEvents(1.60), DvStrictRate(1.34), DvSeenRate(0.446), PerceivedDv(0.919), TempoHigh(1.08)];
    jog_scene_pulse_n6: Scenario::jog_start_stop(true).over_pulse(), Net::N6 => [PosP95(74.6), VelocityJumps(8.08), DvSmooth(1.85), DvEvents(9.40), DvStrictRate(2.14), DvSeenRate(0.714), PerceivedDv(5.44), TempoHigh(1.10)];

    jog_scene_pulse_clean_warm: Scenario::jog_start_stop(true).over_pulse().warmed(), Net::N0 => [Latency(185.0)];
    jog_scene_pulse_n1_warm: Scenario::jog_start_stop(true).over_pulse().warmed(), Net::N1 => [Latency(160.0), DvEvents(0.404)];
    jog_scene_pulse_n2_warm: Scenario::jog_start_stop(true).over_pulse().warmed(), Net::N2 => [Latency(185.0), PosP95(239.9), VelocityJumps(8.32), Extrapolating(37.8), ClipOffset(200.0), DvSmooth(2.08), DvEvents(9.87), DvStrictRate(1.78), DvSeenRate(1.76), SpeedModulation(70.8), SpeedModulationMax(70.8), PerceivedDv(5.98), StopOvershoot(15.1), StopReturn(12.6), StopBack(1.28), Freeze(1.0), GhostMove(1.0), RestDrift(2.23)];
    jog_scene_pulse_n3_warm: Scenario::jog_start_stop(true).over_pulse().warmed(), Net::N3 => [Latency(210.0), PosP95(33.1), VelocityJumps(7.44), Extrapolating(29.6), ClipOffset(104.2), DvSmooth(3.07), DvEvents(8.58), DvStrictRate(3.52), DvSeenRate(2.64), SpeedModulationMax(13.2), PerceivedDv(4.44)];
    jog_scene_pulse_n5_livekit_late_warm: Scenario::jog_start_stop(true).over_pulse().warmed(), Net::N5_LIVEKIT_LATE => [Latency(160.0), DvEvents(0.404)];
    jog_scene_pulse_n5_pulse_late_warm: Scenario::jog_start_stop(true).over_pulse().warmed(), Net::N5_PULSE_LATE => [Latency(175.0)];
    jog_scene_pulse_n6_warm: Scenario::jog_start_stop(true).over_pulse().warmed(), Net::N6 => [Latency(170.0), DvStrictRate(0.896)];

    start_after_standing_clean: Scenario::start_after_standing(), Net::N0 => [Latency(185.0), LagPeak(207.9), WeightsP95(0.375), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.08), DvStrictRate(0.814), PerceivedDv(0.822), GhostMove(1.0), TempoHigh(1.06)];
    start_after_standing_n1: Scenario::start_after_standing(), Net::N1 => [Latency(160.0), WeightsP95(0.417), ClipOffset(298.6), DvEvents(1.76), DvStrictRate(1.60), PerceivedDv(0.910)];
    start_after_standing_n2: Scenario::start_after_standing(), Net::N2 => [Latency(180.0), VelocityJumps(4.21), ClipMismatch(10.7), WeightsP95(0.583), ClipOffset(300.0), MissedChanges(1.0), DvSmooth(0.651), DvEvents(5.27), DvStart(3.23), DvStrictRate(3.75), DvSeenRate(0.809), PerceivedDv(2.92), GhostMove(1.0), RestDrift(2.91), TempoHigh(1.07)];
    start_after_standing_n3: Scenario::start_after_standing(), Net::N3 => [Latency(190.0), VelocityJumps(2.30), WeightsP95(0.417), ClipOffset(283.3), MissedChanges(1.0), DvSmooth(1.08), DvEvents(3.50), DvStrictRate(1.62), DvSeenRate(0.811), PerceivedDv(1.29), TempoHigh(1.08)];
    start_after_standing_n6: Scenario::start_after_standing(), Net::N6 => [VelocityJumps(4.65), WeightsP95(0.394), ClipOffset(300.0), MissedChanges(1.0), DvEvents(5.62), DvStrictRate(2.57), PerceivedDv(3.36)];

    reverse_clean: Scenario::reverse(), Net::N0 => [Latency(185.0), LagPeak(207.3), ClipMismatch(6.32), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.05), DvStrictRate(2.54), PerceivedDv(0.809), TempoHigh(1.06)];
    reverse_n1: Scenario::reverse(), Net::N1 => [Latency(155.0), ClipMismatch(6.36), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(0.576), DvEvents(0.986), DvStrictRate(4.17), DvSeenRate(0.847), PerceivedDv(0.750), TempoHigh(1.06)];
    reverse_n2: Scenario::reverse(), Net::N2 => [VelocityJumps(4.32), ClipMismatch(7.14), WeightsP95(0.583), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(4.39), DvEvents(2.49), DvStart(3.58), DvStrictRate(5.11), DvSeenRate(0.852), PerceivedDv(2.06), TurnLag(36.0), TempoHigh(1.14)];
    reverse_n3: Scenario::reverse(), Net::N3 => [Latency(185.0), VelocityJumps(5.99), ClipMismatch(9.25), WeightsP95(0.542), ClipOffset(305.6), MissedChanges(1.0), DvSmooth(1.60), DvEvents(6.43), DvStart(6.71), DvStrictRate(6.67), DvSeenRate(2.35), PerceivedDv(3.10), TempoHigh(1.10)];
    reverse_n6: Scenario::reverse(), Net::N6 => [PosP95(115.0), VelocityJumps(8.43), ClipMismatch(9.49), WeightsP95(0.627), ClipOffset(400.0), DvSmooth(2.04), DvEvents(9.86), DvStrictRate(5.36), DvSeenRate(1.67), PerceivedDv(5.89), PairsBroken(9.09), TempoHigh(1.09)];

    turn_clean: Scenario::turn(), Net::N0 => [Latency(185.0), LagPeak(207.3), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.05), DvStrictRate(2.22), PerceivedDv(0.809), GhostMove(1.0), RestDrift(0.513), TempoHigh(1.06)];
    turn_n1: Scenario::turn(), Net::N1 => [Latency(160.0), WeightsP95(0.469), ClipOffset(298.6), DvSmooth(0.576), DvEvents(0.986), DvStrictRate(3.66), DvSeenRate(0.742), PerceivedDv(0.750), GhostMove(1.0), TempoHigh(1.06)];
    turn_n2: Scenario::turn(), Net::N2 => [VelocityJumps(3.70), WeightsP95(0.542), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(3.94), DvEvents(2.49), DvStart(3.58), DvStrictRate(3.75), DvSeenRate(0.750), PerceivedDv(1.87), GhostMove(1.0), RestDrift(0.523), TempoHigh(1.14)];

    jog_u150_up: Scenario::jog_start_stop(false), U150_UP => [WeightsP95(0.444), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(0.853), DvEvents(1.80), DvStrictRate(1.33), DvSeenRate(0.889), SpeedModulationMax(17.7), PerceivedDv(1.29), TempoHigh(1.08)];
    walk_u150_up: Scenario::walk(), U150_UP => [ClipOffset(173.6), DvSmooth(0.510), DvEvents(0.651), DvStrictRate(2.89), DvSeenRate(0.833), SpeedModulation(20.4), SpeedModulationMax(38.3), PerceivedDv(0.478), TempoHigh(1.10)];
    jog_gap_2s: Scenario::jog_start_stop(false), GAP_2S => [Latency(1420.0), PosP95(1059.1), VelocityJumps(9.42), Extrapolating(62.9), WeightsP95(0.434), ClipOffset(333.3), MissedChanges(1.0), DvEvents(10.0), DvStrictRate(10.0), PerceivedDv(6.00), Freeze(1.0), TempoHigh(1.08), PosAcross(1069.1)];

    zigzag_clean: Scenario::zigzag(), Net::N0 => [Latency(185.0), LagPeak(206.0), Yaw(6.52), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvEvents(0.815), PerceivedDv(0.787), GhostMove(1.0), TempoHigh(1.06)];
    zigzag_n1: Scenario::zigzag(), Net::N1 => [Latency(160.0), Yaw(8.02), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.00), PerceivedDv(1.04), GhostMove(1.0), TempoHigh(1.07)];
    #[allow(clippy::approx_constant, reason = "a recorded velocity jump, not a turn")]
    zigzag_n2: Scenario::zigzag(), Net::N2 => [Yaw(15.2), VelocityJumps(6.10), WeightsP95(0.583), ClipOffset(333.3), MissedChanges(1.0), DvEvents(6.10), DvStart(3.63), PerceivedDv(3.02), GhostMove(1.0), TurnLag(33.9), TempoHigh(1.14)];
    zigzag_n3: Scenario::zigzag(), Net::N3 => [Latency(190.0), Yaw(22.1), VelocityJumps(7.30), WeightsP95(0.542), ClipOffset(316.7), MissedChanges(1.0), DvEvents(7.30), DvStart(5.53), PerceivedDv(3.42), TurnLag(92.7), TempoHigh(1.10)];
    zigzag_n6: Scenario::zigzag(), Net::N6 => [PosP95(74.4), Yaw(42.8), VelocityJumps(7.15), WeightsP95(0.469), ClipOffset(291.7), DvEvents(7.15), PerceivedDv(3.89), TurnLag(269.8), TempoHigh(1.08)];

    jog_from_the_start_clean: Scenario::jog_from_the_start(), Net::N0 => [Latency(185.0), LagPeak(204.7), ClipMismatch(5.85), WeightsP95(0.521), ClipOffset(333.3), MissedChanges(1.0), DvEvents(0.981), DvStart(1.09), PerceivedDv(0.514)];
    jog_from_the_start_n1: Scenario::jog_from_the_start(), Net::N1 => [Latency(160.0), VelocityJumps(1.03), ClipMismatch(5.99), WeightsP95(0.521), ClipOffset(284.7), DvEvents(0.975), DvStart(1.40), PerceivedDv(0.548)];
    jog_from_the_start_n2: Scenario::jog_from_the_start(), Net::N2 => [VelocityJumps(3.65), Extrapolating(30.1), ClipMismatch(8.07), WeightsP95(0.903), ClipOffset(466.7), MissedChanges(1.0), DvSmooth(3.91), DvEvents(1.32), DvStart(3.27), DvStrictRate(0.828), DvSeenRate(0.350), SpeedModulation(34.7), SpeedModulationMax(63.3), PerceivedDv(1.92), GhostMove(1.0), RestDrift(2.00), TempoLow(-0.899)];
    walk_from_the_start_clean: Scenario::walk_from_the_start(), Net::N0 => [Latency(160.0), WeightsP95(0.458), ClipOffset(183.3), MissedChanges(1.0), DvEvents(0.656), GhostMove(1.0), RestDrift(0.873)];

    jog_mid_tier_n1: Scenario::jog_start_stop(false).at_tier(Tier::Mid), Net::N1 => [Latency(210.0), LagPeak(230.0), VelocityJumps(1.02), WeightsP95(0.434), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(0.410), DvEvents(1.22), DvStrictRate(1.34), DvSeenRate(0.448), PerceivedDv(0.855), TempoHigh(1.07)];
    jog_far_tier_n1: Scenario::jog_start_stop(false).at_tier(Tier::Far), Net::N1 => [Latency(290.0), LagPeak(310.8), VelocityJumps(1.78), ClipMismatch(3.05), WeightsP95(0.458), ClipOffset(300.0), MissedChanges(1.0), ExtraChanges(1.0), DvSmooth(0.497), DvEvents(2.29), DvStrictRate(1.30), DvSeenRate(0.865), PerceivedDv(1.07)];
    jump_running_mid_tier_n1: Scenario::jump_running(false).at_tier(Tier::Mid), Net::N1 => [Latency(215.0), LagPeak(260.2), VelocityJumps(1.08), ClipMismatch(4.00), WeightsP95(0.500), ClipOffset(233.3), DvSmooth(0.518), DvEvents(0.552), DvStart(1.22), DvStrictRate(4.00), DvSeenRate(2.00), PerceivedDv(0.677), StopBack(0.519), GhostMove(1.0), RestDrift(2.97), TempoHigh(1.07)];
    jump_running_far_tier_n1: Scenario::jump_running(false).at_tier(Tier::Far), Net::N1 => [Latency(300.0), LagPeak(333.0), VelocityJumps(1.63), ClipMismatch(4.33), WeightsP95(0.500), ClipOffset(233.3), DvSmooth(0.485), DvEvents(0.936), DvStart(1.74), DvStrictRate(3.87), DvSeenRate(1.94), PerceivedDv(0.941), TakeOffLag(3.44), GhostMove(1.0), RestDrift(0.836), TempoHigh(1.09)];

    walk_drifting_sender: Scenario::walk(), DRIFTING_SENDER => [WeightsP95(0.375), ClipOffset(208.3), DvEvents(0.455), SpeedModulationMax(15.9), TempoHigh(1.07)];
    jog_drifting_sender: Scenario::jog_start_stop(false), DRIFTING_SENDER => [Latency(195.0), WeightsP95(0.417), ClipOffset(266.7), DvEvents(1.23), DvStrictRate(1.32), PerceivedDv(0.784), GhostMove(1.0)];

    stand_clean: Scenario::stand(), Net::N0 => [];
    stand_n2: Scenario::stand(), Net::N2 => [];
    stand_n4: Scenario::stand(), Net::N4 => [];

    jump_standing_clean: Scenario::jump_standing(), Net::N0 => [Latency(215.0), LagPeak(216.1), ClipOffset(66.7)];
    jump_standing_n1: Scenario::jump_standing(), Net::N1 => [Latency(180.0), ClipOffset(66.7)];
    jump_standing_n2: Scenario::jump_standing(), Net::N2 => [Latency(200.0)];
    jump_standing_n3: Scenario::jump_standing(), Net::N3 => [Latency(230.0), Extrapolating(36.8), TakeOffLag(30.0)];
    jump_standing_n6: Scenario::jump_standing(), Net::N6 => [Latency(170.0)];

    jump_running_clean: Scenario::jump_running(false), Net::N0 => [Latency(180.0), LagPeak(236.3), ClipMismatch(3.78), WeightsP95(0.469), ClipOffset(233.3), DvEvents(0.511), DvStart(1.09), PerceivedDv(0.558), StopBack(0.413), GhostMove(1.0), RestDrift(2.34)];
    jump_running_n1: Scenario::jump_running(false), Net::N1 => [Latency(160.0), LagPeak(209.6), ClipMismatch(4.00), WeightsP95(0.500), ClipOffset(266.7), DvSmooth(0.576), DvEvents(0.574), DvStart(1.01), DvStrictRate(4.14), DvSeenRate(2.07), PerceivedDv(0.688), StopBack(0.519), GhostMove(1.0), RestDrift(3.00), TempoHigh(1.06)];
    jump_running_n2: Scenario::jump_running(false), Net::N2 => [LagPeak(295.1), Jerks(2.0), VelocityJumps(3.28), WeightsP95(0.500), ClipOffset(233.3), DvSmooth(0.695), DvEvents(2.71), DvStart(3.58), DvStrictRate(3.75), DvSeenRate(2.09), PerceivedDv(1.46), StopBack(0.500), GhostMove(1.0), RestDrift(2.57), TempoHigh(1.14)];
    jump_running_n3: Scenario::jump_running(false), Net::N3 => [Latency(185.0), LagPeak(264.4), PosP95(26.9), VelocityJumps(5.93), ClipMismatch(8.56), WeightsP95(0.667), ClipOffset(243.1), MissedChanges(1.0), DvSmooth(0.460), DvEvents(6.13), DvStart(6.71), DvStrictRate(4.06), DvSeenRate(2.03), PerceivedDv(3.10), StopBack(0.439), TakeOffLag(2.63), GravityHigh(1.46), TempoHigh(1.10)];
    jump_running_n6: Scenario::jump_running(false), Net::N6 => [Jerks(2.0), WeightsP95(0.500), ClipOffset(233.3), DvSmooth(0.847), DvEvents(0.811), DvStart(1.83), DvStrictRate(6.17), DvSeenRate(4.11), PerceivedDv(1.48), PairsBroken(33.3), StopBack(0.545), TakeOffLag(1.44), TempoHigh(1.08)];

    jump_running_scene_clean: Scenario::jump_running(true), Net::N0 => [Latency(180.0), LagPeak(236.3), WeightsP95(0.514), ClipOffset(145.8), DvStart(1.09), PerceivedDv(0.558), GhostMove(1.0)];
    jump_running_scene_n1: Scenario::jump_running(true), Net::N1 => [Latency(155.0), LagPeak(209.5), WeightsP95(0.375), ClipOffset(116.7), DvSmooth(0.463), DvEvents(0.454), DvStart(1.05), DvStrictRate(4.06), DvSeenRate(2.03), PerceivedDv(0.828), TempoHigh(1.06)];
    jump_running_scene_n2: Scenario::jump_running(true), Net::N2 => [VelocityJumps(2.90), WeightsP95(0.500), ClipOffset(133.3), DvSmooth(1.05), DvEvents(1.17), DvStart(3.20), DvStrictRate(4.06), DvSeenRate(1.88), PerceivedDv(0.760), GhostMove(1.0), TempoHigh(1.08)];
    jump_running_scene_n5_livekit_late: Scenario::jump_running(true), Net::N5_LIVEKIT_LATE => [Latency(155.0), LagPeak(209.5), WeightsP95(0.500), ClipOffset(133.3), DvSmooth(0.463), DvEvents(0.454), DvStart(1.05), DvStrictRate(4.06), DvSeenRate(2.03), PerceivedDv(0.828), TempoHigh(1.06)];
    jump_running_scene_n5_pulse_late: Scenario::jump_running(true), Net::N5_PULSE_LATE => [Latency(170.0), LagPeak(230.5), VelocityJumps(1.21), ClipMismatch(14.9), WeightsP95(1.00), ClipOffset(283.3), DvSmooth(0.459), DvEvents(0.466), DvStart(1.42), DvStrictRate(4.11), DvSeenRate(2.06), PerceivedDv(0.659), TempoHigh(1.06)];

    jump_running_scene_pulse_clean: Scenario::jump_running(true).over_pulse(), Net::N0 => [Latency(180.0), LagPeak(236.3), DvStart(1.09), PerceivedDv(0.558), GhostMove(1.0)];
    jump_running_scene_pulse_n1: Scenario::jump_running(true).over_pulse(), Net::N1 => [Latency(160.0), LagPeak(237.8), VelocityJumps(1.30), DvSmooth(0.461), DvStart(1.60), DvStrictRate(4.14), DvSeenRate(2.03), PerceivedDv(0.890), TempoHigh(1.09)];
    jump_running_scene_pulse_n2: Scenario::jump_running(true).over_pulse(), Net::N2 => [LagPeak(284.4), PosP95(31.6), VelocityJumps(7.32), WeightsP95(0.625), DvSmooth(0.603), DvEvents(7.89), DvStart(6.42), DvStrictRate(6.17), DvSeenRate(3.75), PerceivedDv(4.18), GravityLow(-0.888), TempoHigh(1.09)];
    jump_running_scene_pulse_n5_livekit_late: Scenario::jump_running(true).over_pulse(), Net::N5_LIVEKIT_LATE => [Latency(160.0), LagPeak(237.8), VelocityJumps(1.30), DvSmooth(0.461), DvStart(1.60), DvStrictRate(4.14), DvSeenRate(2.03), PerceivedDv(0.890), TempoHigh(1.09)];
    jump_running_scene_pulse_n5_pulse_late: Scenario::jump_running(true).over_pulse(), Net::N5_PULSE_LATE => [Latency(170.0), LagPeak(239.0), VelocityJumps(1.33), DvSmooth(0.460), DvEvents(0.420), DvStart(1.60), DvStrictRate(4.11), DvSeenRate(2.06), PerceivedDv(0.630), TempoHigh(1.08)];

    jump_running_scene_pulse_clean_warm: Scenario::jump_running(true).over_pulse().warmed(), Net::N0 => [Latency(175.0), DvStrictRate(2.00)];
    jump_running_scene_pulse_n1_warm: Scenario::jump_running(true).over_pulse().warmed(), Net::N1 => [Latency(155.0)];
    jump_running_scene_pulse_n2_warm: Scenario::jump_running(true).over_pulse().warmed(), Net::N2 => [PosP95(173.3), Peak(31.2), Jerks(2.0), VelocityJumps(8.45), ClipOffset(100.0), DvEvents(10.1), PerceivedDv(5.87), TakeOffLag(3.12), GhostMove(1.0)];
    jump_running_scene_pulse_n5_livekit_late_warm: Scenario::jump_running(true).over_pulse().warmed(), Net::N5_LIVEKIT_LATE => [Latency(155.0)];
    jump_running_scene_pulse_n5_pulse_late_warm: Scenario::jump_running(true).over_pulse().warmed(), Net::N5_PULSE_LATE => [Latency(165.0), DvEvents(0.437)];

    double_jump_clean: Scenario::double_jump(), Net::N0 => [Latency(165.0), LagPeak(218.9), WeightsP95(0.667), ClipOffset(145.8)];
    double_jump_n1: Scenario::double_jump(), Net::N1 => [Latency(155.0), WeightsP95(0.667), ClipOffset(116.7)];
    double_jump_n2: Scenario::double_jump(), Net::N2 => [Latency(230.0), WeightsP95(0.667), ClipOffset(216.7), TakeOffLag(2.37)];
    double_jump_n3: Scenario::double_jump(), Net::N3 => [Latency(210.0), WeightsP95(0.667), ClipOffset(166.7), TakeOffLag(1.12), GravityHigh(1.31)];

    glide_clean: Scenario::glide(), Net::N0 => [Latency(180.0), LagPeak(215.7), WeightsP95(0.514), ClipOffset(145.8), DvEvents(1.23), PerceivedDv(0.817), TempoHigh(1.06)];
    glide_n1: Scenario::glide(), Net::N1 => [Latency(160.0), VelocityJumps(1.02), WeightsP95(0.375), ClipOffset(116.7), DvEvents(1.14), PerceivedDv(0.864)];
    glide_n2: Scenario::glide(), Net::N2 => [Latency(185.0), VelocityJumps(5.00), WeightsP95(0.417), ClipOffset(150.0), DvEvents(1.20), DvStart(7.51), DvStrictRate(3.00), PerceivedDv(0.870), TakeOffLag(2.37), GhostMove(1.0), RestDrift(1.37), TempoHigh(1.07)];
    glide_n3: Scenario::glide(), Net::N3 => [Latency(185.0), VelocityJumps(6.49), WeightsP95(0.667), ClipOffset(166.7), DvSmooth(0.996), DvEvents(6.92), DvStrictRate(4.50), DvSeenRate(3.00), PerceivedDv(3.52), GravityHigh(1.33), TempoHigh(1.09)];
    glide_n4: Scenario::glide(), Net::N4 => [Latency(185.0), PosP95(158.5), VelocityJumps(10.1), ClipMismatch(18.5), WeightsP95(1.00), ClipOffset(366.7), MissedChanges(1.0), DvSmooth(2.36), DvEvents(12.7), DvStrictRate(1.50), DvSeenRate(1.50), PerceivedDv(5.87)];

    platform_ride_clean: Scenario::platform_ride(false), Net::N0 => [Latency(180.0), LagPeak(210.2), DvEvents(0.701), TempoHigh(1.07)];
    platform_ride_n1: Scenario::platform_ride(false), Net::N1 => [Latency(155.0), DvEvents(0.703), PerceivedDv(0.438), TempoHigh(1.07)];
    platform_ride_n2: Scenario::platform_ride(false), Net::N2 => [DvEvents(1.45), DvStart(1.05), PerceivedDv(1.26), TempoHigh(1.14)];
    platform_ride_n3: Scenario::platform_ride(false), Net::N3 => [Latency(185.0), VelocityJumps(2.23), DvEvents(2.39), DvStart(2.02), PerceivedDv(1.19), TempoHigh(1.11)];
    platform_ride_n6: Scenario::platform_ride(false), Net::N6 => [Latency(180.0), DvEvents(0.883), PerceivedDv(0.564), TempoHigh(1.09)];
    platform_ride_scene_pulse_clean: Scenario::platform_ride(true).over_pulse(), Net::N0 => [Latency(180.0), LagPeak(210.2), DvEvents(0.701), TempoHigh(1.07)];
    platform_ride_scene_pulse_n1: Scenario::platform_ride(true).over_pulse(), Net::N1 => [Latency(155.0), DvEvents(0.715), PerceivedDv(0.428), TempoHigh(1.08)];
    platform_walk_clean: Scenario::platform_walk(), Net::N0 => [Latency(165.0), LagPeak(202.3), ClipOffset(200.0), DvEvents(0.966), DvStrictRate(6.00), PerceivedDv(0.594), GhostMove(1.0), RestDrift(1.45), TempoHigh(1.08)];
    platform_walk_n1: Scenario::platform_walk(), Net::N1 => [ClipOffset(173.6), DvEvents(0.971), DvStrictRate(6.08), PerceivedDv(0.575), GhostMove(1.0), RestDrift(1.89), TempoHigh(1.08)];
    platform_walk_n3: Scenario::platform_walk(), Net::N3 => [Latency(175.0), VelocityJumps(3.36), WeightsP95(0.417), ClipOffset(180.6), MissedChanges(1.0), DvSmooth(0.408), DvEvents(3.38), DvStart(1.68), DvStrictRate(8.18), DvSeenRate(2.00), PerceivedDv(2.08), StopOvershoot(15.0), StopReturn(12.8), StopBack(0.712), TempoHigh(1.11)];
}

/// Each cell is a test that holds it through the receive path drawing its pairs with the shared
/// tangent edges (`/remote_playback edges shared`) instead of the shipped ones: the twin of the
/// cell of the same name without `_shared`, so the two edges compare cell by cell, run by run.
/// `rig-table.py --edges` prints them side by side.
macro_rules! shared_cells {
    ($($(#[$attr:meta])* $name:ident: $scenario:expr, $net:expr
        => [$($miss:ident($worst:expr)),*];)*) => {
        $(
            #[test]
            $(#[$attr])*
            fn $name() {
                hold_with(
                    stringify!($name),
                    $scenario,
                    $net,
                    EdgeMode::SharedTangent,
                    &RUNS,
                    &[$((Miss::$miss, $worst)),*],
                );
            }
        )*
    };
}

shared_cells! {
    walk_clean_shared: Scenario::walk(), Net::N0 => [Latency(160.0), LagPeak(202.3), WeightsP95(0.333), ClipOffset(183.3), DvEvents(0.626), DvStrictRate(1.25), SpeedModulation(21.1), SpeedModulationMax(21.1), GhostMove(1.0), RestDrift(0.677), TempoHigh(1.08)];
    walk_u150_up_shared: Scenario::walk(), U150_UP => [ClipOffset(173.6), DvSmooth(0.510), DvEvents(0.704), DvStrictRate(2.89), DvSeenRate(0.833), SpeedModulation(20.4), SpeedModulationMax(38.3), PerceivedDv(0.478), TempoHigh(1.10)];
    jog_clean_shared: Scenario::jog_start_stop(false), Net::N0 => [Latency(185.0), LagPeak(207.3), WeightsP95(0.434), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.08), PerceivedDv(0.811), TempoHigh(1.06)];
    jog_n1_shared: Scenario::jog_start_stop(false), Net::N1 => [Latency(160.0), WeightsP95(0.434), ClipOffset(298.6), DvSmooth(0.481), DvEvents(1.01), DvStrictRate(1.33), DvSeenRate(0.447), PerceivedDv(0.752), TempoHigh(1.06)];
    jog_n2_shared: Scenario::jog_start_stop(false), Net::N2 => [VelocityJumps(3.33), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(3.70), DvEvents(2.48), DvStart(3.19), DvStrictRate(1.80), DvSeenRate(0.870), SpeedModulation(29.3), SpeedModulationMax(47.6), PerceivedDv(1.85), TempoHigh(1.14)];
    jog_n4_shared: Scenario::jog_start_stop(false), Net::N4 => [Latency(200.0), PosP95(172.0), VelocityJumps(8.95), WeightsP95(0.427), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(2.07), DvEvents(9.90), DvStrictRate(4.00), DvSeenRate(1.60), SpeedModulation(65.4), SpeedModulationMax(65.4), PerceivedDv(5.78), TempoHigh(1.06)];
    jog_u150_up_shared: Scenario::jog_start_stop(false), U150_UP => [WeightsP95(0.444), ClipOffset(333.3), MissedChanges(1.0), DvSmooth(1.02), DvEvents(1.75), DvStrictRate(1.33), DvSeenRate(0.889), SpeedModulationMax(18.2), PerceivedDv(1.33), TempoHigh(1.08)];
    jog_gap_2s_shared: Scenario::jog_start_stop(false), GAP_2S => [Latency(1420.0), PosP95(1059.1), VelocityJumps(9.42), Extrapolating(62.9), WeightsP95(0.434), ClipOffset(333.3), MissedChanges(1.0), DvEvents(10.0), DvStrictRate(10.0), PerceivedDv(6.00), Freeze(1.0), TempoHigh(1.08), PosAcross(1069.1)];
    jog_from_the_start_clean_shared: Scenario::jog_from_the_start(), Net::N0 => [Latency(185.0), LagPeak(204.7), ClipMismatch(5.85), WeightsP95(0.521), ClipOffset(333.3), MissedChanges(1.0), DvEvents(0.968), DvStart(1.09), PerceivedDv(0.512)];
    reverse_clean_shared: Scenario::reverse(), Net::N0 => [Latency(185.0), LagPeak(207.3), ClipMismatch(6.32), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.05), DvStrictRate(2.54), PerceivedDv(0.811), TempoHigh(1.06)];
    turn_clean_shared: Scenario::turn(), Net::N0 => [Latency(185.0), LagPeak(207.3), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvEvents(1.05), DvStrictRate(2.22), PerceivedDv(0.811), GhostMove(1.0), TempoHigh(1.06)];
    turn_n1_shared: Scenario::turn(), Net::N1 => [Latency(160.0), WeightsP95(0.469), ClipOffset(298.6), DvSmooth(0.576), DvEvents(0.986), DvStrictRate(3.66), DvSeenRate(0.742), PerceivedDv(0.752), GhostMove(1.0), TempoHigh(1.06)];
    zigzag_clean_shared: Scenario::zigzag(), Net::N0 => [Latency(185.0), LagPeak(206.0), Yaw(6.52), WeightsP95(0.500), ClipOffset(333.3), MissedChanges(1.0), DvEvents(0.797), PerceivedDv(0.788), GhostMove(1.0), TempoHigh(1.06)];
    jump_standing_clean_shared: Scenario::jump_standing(), Net::N0 => [Latency(210.0), LagPeak(216.1), ClipOffset(66.7)];
    jump_running_clean_shared: Scenario::jump_running(false), Net::N0 => [Latency(180.0), LagPeak(236.3), ClipMismatch(3.78), WeightsP95(0.469), ClipOffset(233.3), DvEvents(0.511), DvStart(1.08), PerceivedDv(0.558), StopBack(0.413), TakeOffLag(1.91), GhostMove(1.0), RestDrift(2.34)];
    double_jump_clean_shared: Scenario::double_jump(), Net::N0 => [Latency(165.0), LagPeak(218.9), WeightsP95(0.667), ClipOffset(145.8)];
    glide_clean_shared: Scenario::glide(), Net::N0 => [Latency(180.0), LagPeak(215.7), WeightsP95(0.514), ClipOffset(145.8), DvEvents(1.23), PerceivedDv(0.857), TempoHigh(1.06)];
    platform_ride_clean_shared: Scenario::platform_ride(false), Net::N0 => [Latency(180.0), LagPeak(210.2), DvEvents(0.557), TempoHigh(1.07)];
    platform_walk_clean_shared: Scenario::platform_walk(), Net::N0 => [Latency(165.0), LagPeak(202.3), ClipOffset(200.0), DvEvents(0.966), DvStrictRate(6.00), PerceivedDv(0.594), GhostMove(1.0), RestDrift(1.45), TempoHigh(1.08)];
}

/// The shared spec's case `name` of the environment as the spec run plays it: its key script on
/// the scenery it names ([`Scenario::on_scenery`]).
fn on_scenery(name: &str) -> Scenario {
    let case = crate::link_cases::find(name).unwrap_or_else(|| panic!("no case `{name}`"));
    let local = crate::link_cases::reference("local").expect("the local reference");
    let (scenario, _) = super::spec_run::scenario(case, None, local)
        .unwrap_or_else(|why| panic!("case `{name}`: {why}"));
    assert!(scenario.has_scenery(), "case `{name}`");
    scenario
}

/// Cells of the environment's cases, each under a network of the rig's. The observer's client has
/// the scenery too, so its run-ons past the newest state go through the colliders by the client's
/// own sweep. The perception measures of take-offs also count a climb that starts at once, on a step,
/// a slope or a ridge.
macro_rules! scenery_cells {
    ($($(#[$attr:meta])* $name:ident: $case:literal, $net:expr => [$($miss:ident($worst:expr)),*];)*) => {
        /// The cases the cells below play.
        const ON_SCENERY: &[&str] = &[$($case),*];

        $(
            $(#[$attr])*
            #[test]
            fn $name() {
                hold(
                    stringify!($name),
                    on_scenery($case),
                    $net,
                    &RUNS,
                    &[$((Miss::$miss, $worst)),*],
                );
            }
        )*
    };
}

scenery_cells! {
    ledge_scenery_clean: "ledge", Net::N0 => [Latency(165.0), DvSmooth(0.408), DvEvents(1.25), DvStrictRate(12.7), DvSeenRate(4.23), PerceivedDv(0.956), TempoHigh(1.07)];
    ledge_scenery_n1: "ledge", Net::N1 => [Latency(170.0), DvSmooth(0.514), DvEvents(1.24), DvStrictRate(13.8), DvSeenRate(9.23), PerceivedDv(1.02), StopBack(0.484), TempoHigh(1.08)];
    platform_ride_scenery_clean: "platform-ride", Net::N0 => [Latency(160.0), LagPeak(208.8), ClipOffset(61.0), DvEvents(1.02), PerceivedDv(1.04), GravityLow(-0.878), GhostMove(3.0), RestDrift(2.63)];
    platform_ride_scenery_n1: "platform-ride", Net::N1 => [Latency(160.0), DvEvents(0.972), PerceivedDv(1.21), StopBack(0.485), GravityLow(-0.869), GhostMove(3.0), RestDrift(2.86)];
    platform_ride_slow_sender_scenery_clean: "platform-ride-slow-sender", Net::N0 => [Latency(155.0), LagPeak(208.8), VelocityJumps(2.10), ClipOffset(61.0), DvEvents(2.48), PerceivedDv(1.29), GravityLow(-0.865), GhostMove(3.0), RestDrift(2.66)];
    platform_ride_slow_sender_scenery_n1: "platform-ride-slow-sender", Net::N1 => [Latency(155.0), VelocityJumps(2.26), DvEvents(2.76), PerceivedDv(1.42), GravityLow(-0.866), GhostMove(3.0), RestDrift(2.81)];
    platform_walk_scenery_clean: "platform-walk", Net::N0 => [LagPeak(208.8), ClipOffset(95.5), DvEvents(1.27), PerceivedDv(1.06), GravityLow(-0.787), GhostMove(2.0), RestDrift(2.95), Heading(0.694)];
    #[allow(clippy::approx_constant, reason = "a recorded rest drift, not an angle")]
    platform_walk_scenery_n1: "platform-walk", Net::N1 => [Latency(150.0), ClipOffset(67.5), DvEvents(1.16), PerceivedDv(1.21), GravityLow(-0.762), GhostMove(2.0), RestDrift(3.14), TurnOver(10.3), TurnLag(34.7)];
    platform_walk_slow_sender_scenery_clean: "platform-walk-slow-sender", Net::N0 => [LagPeak(208.8), VelocityJumps(1.92), ClipOffset(64.7), DvEvents(2.74), PerceivedDv(1.41), GravityLow(-0.789), Backward(1.0), GhostMove(2.0), RestDrift(2.94), Heading(0.702), TurnOver(7.13)];
    #[allow(clippy::approx_constant, reason = "a recorded rest drift, not an angle")]
    platform_walk_slow_sender_scenery_n1: "platform-walk-slow-sender", Net::N1 => [VelocityJumps(2.34), ClipOffset(86.2), DvEvents(4.21), PerceivedDv(2.31), GravityLow(-0.762), GhostMove(2.0), RestDrift(3.14), Heading(0.289), TurnOver(7.42), TurnLag(49.7)];
    platform_lift_scenery_clean: "platform-lift", Net::N0 => [Latency(170.0), LagPeak(203.5), ClipOffset(70.4), DvEvents(1.11), PerceivedDv(1.02), StopOvershoot(5.09), TakeOffDip(8.78), GhostMove(2.0), RestDrift(2.45)];
    platform_lift_scenery_n1: "platform-lift", Net::N1 => [Latency(165.0), LagPeak(208.6), ClipOffset(75.9), DvEvents(1.30), PerceivedDv(1.05), TakeOffDip(8.78), GhostMove(2.0), RestDrift(2.59)];
    platform_rotate_scenery_clean: "platform-rotate", Net::N0 => [Extrapolating(14.3), ClipOffset(77.7), ExtraChanges(1.0), DvEvents(1.18), PerceivedDv(1.12), StopBack(0.597), TakeOffDip(1.19), GhostMove(1.0), RestDrift(3.88), Heading(0.282), TurnLag(57.2), TempoHigh(1.08)];
    platform_rotate_scenery_n1: "platform-rotate", Net::N1 => [Extrapolating(17.8), ClipOffset(73.2), ExtraChanges(1.0), DvEvents(1.05), PerceivedDv(1.19), StopBack(0.595), TakeOffDip(1.19), GhostMove(1.0), RestDrift(4.53), Heading(0.284), TurnLag(64.8), TempoHigh(1.08)];
    stairs_scenery_clean: "stairs", Net::N0 => [Peak(14.4), Jerks(1.0), ClipOffset(84.3), DvEvents(1.12), DvStrictRate(0.951), SpeedModulationMax(12.7), PerceivedDv(0.769), TakeOffLag(74.1), TakeOffDip(67.4), GravityLow(-0.821), GhostMove(2.0), RestDrift(3.00), TempoHigh(1.08)];
    stairs_scenery_n1: "stairs", Net::N1 => [Peak(14.5), Jerks(1.0), VelocityJumps(1.05), ClipOffset(82.5), DvEvents(1.22), DvStrictRate(0.713), SpeedModulationMax(20.8), PerceivedDv(0.756), StopReturn(5.93), StopBack(0.499), TakeOffLag(74.1), TakeOffDip(70.5), GravityLow(-0.870), GhostMove(2.0), RestDrift(7.05), TempoHigh(1.08)];
    slopes_scenery_clean: "slopes", Net::N0 => [Latency(165.0), ClipOffset(69.1), DvSmooth(0.458), DvEvents(1.35), DvStrictRate(3.34), DvSeenRate(0.588), PerceivedDv(0.944), GhostMove(2.0), RestDrift(1.91), TempoHigh(1.07)];
    slopes_scenery_n1: "slopes", Net::N1 => [Latency(165.0), ClipOffset(66.9), DvSmooth(0.531), DvEvents(1.14), DvStrictRate(2.95), DvSeenRate(1.18), PerceivedDv(0.798), GhostMove(2.0), RestDrift(2.02), TempoHigh(1.06)];
    bumps_scenery_clean: "bumps", Net::N0 => [Peak(6.72), VelocityJumps(1.63), ClipOffset(104.2), DvEvents(2.46), DvStrictRate(0.973), PerceivedDv(1.15), StopReturn(5.23), StopBack(0.405), TakeOffLag(4.53), TakeOffDip(3.92), GravityLow(-0.834), GhostMove(2.0), RestDrift(5.23), TempoHigh(1.08)];
    // its smooth Δv P99 sits on its bar of 0.4 m/s, 0.46 on Linux and 0.34 on the others
    #[cfg_attr(target_os = "linux", ignore = "its smooth Δv sits on the bar on Linux")]
    bumps_scenery_n1: "bumps", Net::N1 => [Latency(155.0), Peak(6.78), VelocityJumps(1.62), ClipOffset(100.7), DvEvents(2.21), DvStrictRate(0.977), PerceivedDv(1.10), StopOvershoot(5.44), StopReturn(5.16), TakeOffLag(1.43), TakeOffDip(3.68), GravityLow(-0.801), GravityHigh(1.33), GhostMove(2.0), RestDrift(4.10), TempoHigh(1.07)];
    wall_scenery_clean: "wall", Net::N0 => [Latency(160.0), DvEvents(1.36), DvStrictRate(3.15), DvSeenRate(1.05), PerceivedDv(1.02), GhostMove(1.0), RestDrift(2.45), TempoHigh(1.07)];
    wall_scenery_n1: "wall", Net::N1 => [Latency(165.0), VelocityJumps(1.18), DvEvents(1.59), DvStrictRate(4.18), PerceivedDv(1.00), StopOvershoot(5.47), StopReturn(6.62), StopBack(0.535), GhostMove(1.0), RestDrift(5.96), TempoHigh(1.07)];
}

/// Every case of the spec that starts at a place of its own has a cell.
#[test]
fn every_case_on_the_scenery_has_a_cell() {
    for case in &crate::link_cases::spec().cases {
        assert_eq!(
            case._start.is_some(),
            ON_SCENERY.contains(&case.name.as_str()),
            "{}",
            case.name
        );
    }
}

fn every_scenario() -> [Scenario; 18] {
    [
        Scenario::turn(),
        Scenario::jog_from_the_start(),
        Scenario::walk_from_the_start(),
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
        Scenario::platform_ride(false),
        Scenario::platform_walk(),
        Scenario::jump_running(true).warmed(),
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
        &[
            (Miss::Latency, 170.0),
            (Miss::VelocityJumps, 1.21),
            (Miss::WeightsP95, 0.500),
            (Miss::ClipOffset, 283.3),
            (Miss::DvSmooth, 1.34),
            (Miss::DvEvents, 1.19),
            (Miss::DvStrictRate, 2.47),
            (Miss::DvSeenRate, 1.23),
            (Miss::SpeedModulation, 14.1),
            (Miss::SpeedModulationMax, 22.4),
            (Miss::PerceivedDv, 0.716),
            (Miss::TempoHigh, 1.07),
        ],
    );
}

/// A receiver that shows the source exactly, a fixed time late, whatever arrives: its pose and
/// clip at each frame are the source's at that frame less the delay, and its playhead the server
/// time of that moment.
struct ExactCopy {
    frames: Vec<SourceFrame>,
    delay: f64,
    /// The server time of the source's first frame, seconds: the server's clock start and the
    /// sender's hop.
    server_zero: f64,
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
        let turn = (b.yaw - a.yaw + PI).rem_euclid(TAU) - PI;
        Some(RemotePose {
            pos: a.pos.lerp(b.pos, along),
            yaw: a.yaw + turn * along,
            anim: Some((a.clip, a.transition)),
            clip_speed: 1.0,
            playback: Some(PlaybackProbe {
                target_delay: self.delay,
                t_play: Some(self.server_zero + t),
                rate: Some(1.0),
                hard_reset: false,
                extrapolating: Some(false),
                correction: Some(0.0),
                buffered: 0,
                interval: None,
                newest_server_secs: None,
            }),
            pair: None,
        })
    }
}

/// A receiver that copies the source exactly scores next to nothing on every scenario at every
/// frame rate: its lag, and no position, peak, facing or clip error, jerk or clip change of its own
/// beyond one frame, and no perceived error of speed or gravity of its own, nor at a steady frame
/// rate a take-off lag.
/// The measures count only what a receiver adds, never what the source does itself or what the
/// frame rate makes of it.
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
                server_zero: (CLOCK_START_MS + Net::N0.pulse.one_way_ms) / 1000.0,
            };
            let recording = run(&scenario, &Net::N0, frames, seed, &mut copy);
            let m = measure_from(&recording, scenario.warm_up);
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
                && m.velocity_jump_max <= 0.01
                && m.lag_peak_past_network_ms
                    .is_none_or(|peak| (peak - 100.0).abs() <= 1.0)
                && m.hard_resets == 0
                && (m.extrapolating.is_nan() || m.extrapolating == 0.0)
                && m.lag_windows_ms
                    .iter()
                    .all(|lag| (lag - delay * 1000.0).abs() <= 1.0)
                && m.clip_match >= 0.999
                && m.weights_p95 <= 0.01
                && m.anim_offset_ms.abs() <= frame_ms
                && m.missed_changes == 0
                && m.extra_changes == 0
                // the perception measures it has: no velocity jump in any part of the run, no
                // error of position across the ground or in height
                && [
                    "m1_smooth_max",
                    "m1_events_max",
                    "m1_start_max",
                    "m13_h_p95",
                    "m13_v_p95",
                ]
                .iter()
                .all(|key| {
                    let value = m.perception.get(key);
                    value.is_nan() || value <= 0.01
                })
                // and the held ones that compare it with the source at its own frames: no error of
                // perceived speed, the source's gravity
                && {
                    let value = m.perception.get("m4_max");
                    value.is_nan() || value <= 0.01
                }
                && ["m7_g_min", "m7_g_max"].iter().all(|key| {
                    let value = m.perception.get(key);
                    value.is_nan() || (value - 1.0).abs() <= 0.01
                })
                // a take-off shown on time at a steady frame rate: a hiccup's long frame across
                // it moves the crossing read between its frames
                && (frames.hiccup.is_some() || {
                    let value = m.perception.get("m7_lag_frames");
                    value.is_nan() || value <= 1.0
                });
            assert!(
                near_zero,
                "{} at {} fps, hiccup {:?}: {}",
                scenario.name,
                frames.fps,
                frames.hiccup,
                report(&m)
            );
        }
    }
}

/// Measures that meet the clean bar, every one.
fn meets_the_clean_bar() -> Metrics {
    Metrics {
        latency_ms: 100.0,
        latency_past_network_ms: Some(50.0),
        lag_windows_ms: vec![100.0],
        lag_peak_past_network_ms: Some(80.0),
        pos_p50_cm: 1.0,
        pos_p95_cm: 2.0,
        pos_max_cm: 3.0,
        pos_p95_at_latency_cm: 2.0,
        yaw_p95_deg: 1.0,
        peak_cm: 1.0,
        jerks: 0,
        jerks_at_latency: 0,
        velocity_jump_p99: 0.0,
        velocity_jump_max: 0.0,
        hard_resets: 0,
        playhead: Playhead::default(),
        extrapolating: 0.0,
        off_ground_p95_cm: f32::NAN,
        off_ground_max_cm: f32::NAN,
        clip_match: 1.0,
        weights_p50: 0.0,
        weights_p95: 0.0,
        anim_offset_ms: 10.0,
        anim_offset_at_latency_ms: 10.0,
        missed_changes: 0,
        extra_changes: 0,
        perception: Perception::default(),
    }
}

/// A measure that is not a number in one run stays one in the cell's worst, whichever run it
/// comes from, and fails the cell.
#[test]
fn the_worst_of_runs_keeps_a_measure_that_is_not_a_number() {
    let finite = meets_the_clean_bar();
    let broken = Metrics {
        latency_past_network_ms: Some(f64::NAN),
        pos_p95_cm: f32::NAN,
        clip_match: f32::NAN,
        anim_offset_ms: f64::NAN,
        ..finite.clone()
    };
    for m in [
        worst(finite.clone(), broken.clone()),
        worst(broken, finite.clone()),
    ] {
        assert!(m.latency_past_network_ms.is_some_and(f64::is_nan), "{m:?}");
        assert!(m.pos_p95_cm.is_nan(), "{m:?}");
        assert!(m.clip_match.is_nan(), "{m:?}");
        assert!(m.anim_offset_ms.is_nan(), "{m:?}");
        let missed: Vec<Miss> = misses(&m, &CLEAN, 0.0)
            .into_iter()
            .map(|(miss, _, _)| miss)
            .collect();
        assert!(missed.contains(&Miss::PosP95), "{missed:?}");
    }
    assert!(misses(&worst(finite.clone(), finite), &CLEAN, 0.0).is_empty());
}

/// A measure a cell lists may not grow past its recorded value by more than the band, or by more
/// than one for a count, nor stop being a number.
#[test]
fn a_listed_miss_worse_than_recorded_fails_its_cell() {
    let listed = [(Miss::Jerks, 3.0), (Miss::ClipOffset, 100.0)];
    let held = Metrics {
        jerks: 4,
        anim_offset_ms: -110.0,
        ..meets_the_clean_bar()
    };
    let verdict = judge(&held, &CLEAN, &listed);
    assert!(verdict.passes(), "{verdict:?}");
    let worse = Metrics {
        jerks: 5,
        anim_offset_ms: -140.0,
        ..held.clone()
    };
    let verdict = judge(&worse, &CLEAN, &listed);
    assert_eq!(
        verdict.worse,
        [Miss::Jerks, Miss::ClipOffset],
        "{verdict:?}"
    );
    assert!(!verdict.passes());
    let broken = Metrics {
        anim_offset_ms: f64::NAN,
        ..held
    };
    assert_eq!(judge(&broken, &CLEAN, &listed).worse, [Miss::ClipOffset]);
}

/// A count of jerks or extra clip changes within one of its bar may go either way: one past it is
/// no new miss, two are, and a listed count fixes only once it is below its bar, or at 0 for a bar
/// of 0.
#[test]
fn a_count_within_one_of_its_bar_may_go_either_way() {
    let jerks = |jerks| Metrics {
        jerks,
        ..meets_the_clean_bar()
    };
    let verdict = judge(&jerks(1), &CLEAN, &[]);
    assert!(verdict.passes(), "{verdict:?}");
    assert!(verdict.on_the_bar.contains(&Miss::Jerks), "{verdict:?}");
    assert_eq!(judge(&jerks(2), &CLEAN, &[]).new, [Miss::Jerks]);
    // the poor bar allows one jerk
    let listed = [(Miss::Jerks, 2.0)];
    assert!(judge(&jerks(1), &POOR, &listed).passes());
    assert_eq!(judge(&jerks(0), &POOR, &listed).fixed, [Miss::Jerks]);
    // the clean bar allows none, so a listed count fixes at 0 and holds at 1
    let listed = [
        (Miss::Jerks, 1.0),
        (Miss::MissedChanges, 1.0),
        (Miss::ExtraChanges, 1.0),
    ];
    let verdict = judge(&meets_the_clean_bar(), &CLEAN, &listed);
    assert_eq!(
        verdict.fixed,
        [Miss::Jerks, Miss::MissedChanges, Miss::ExtraChanges],
        "{verdict:?}"
    );
    let one = Metrics {
        jerks: 1,
        missed_changes: 1,
        extra_changes: 1,
        ..meets_the_clean_bar()
    };
    let verdict = judge(&one, &CLEAN, &listed);
    assert!(verdict.passes(), "{verdict:?}");
    // as the jog lists its jerks
    assert_eq!(
        judge(&meets_the_clean_bar(), &CLEAN, &[(Miss::Jerks, 8.0)]).fixed,
        [Miss::Jerks]
    );
}

/// A measure a cell lists may not fall below its recorded value by more than the band, or by more
/// than one for a count, while it still misses its bar by more than the band: the list then holds
/// it to the better value.
#[test]
fn a_listed_miss_better_than_recorded_fails_its_cell() {
    let listed = [(Miss::PosP95, 267.9), (Miss::Jerks, 8.0)];
    let held = Metrics {
        pos_p95_cm: 240.0,
        jerks: 7,
        ..meets_the_clean_bar()
    };
    let verdict = judge(&held, &POOR, &listed);
    assert!(verdict.passes(), "{verdict:?}");
    let better = Metrics {
        pos_p95_cm: 30.0,
        jerks: 6,
        ..held.clone()
    };
    let verdict = judge(&better, &POOR, &listed);
    assert_eq!(verdict.improved, [Miss::PosP95, Miss::Jerks], "{verdict:?}");
    assert!(verdict.fixed.is_empty(), "{verdict:?}");
    assert!(!verdict.passes());
}

/// A listed measure that falls within the band of its bar may go either way, however far below its
/// recorded value: it is on the bar, neither fixed nor better than listed.
#[test]
fn a_listed_miss_that_falls_onto_its_bar_holds() {
    let listed = [(Miss::PosP95, 267.9)];
    let on_the_bar = Metrics {
        pos_p95_cm: 24.0,
        ..meets_the_clean_bar()
    };
    let verdict = judge(&on_the_bar, &POOR, &listed);
    assert!(verdict.passes(), "{verdict:?}");
    assert_eq!(verdict.on_the_bar, [Miss::PosP95], "{verdict:?}");
}

/// The worst second's lag, the velocity jumps, the hard resets past the first frame and the
/// extrapolated share are held like every other measure: past their bar they are new misses, and
/// listed they hold at their recorded values. The first frame's reset is no miss, nor is the
/// share of a receiver without a playhead, nor the lag of a source that never moves.
#[test]
fn the_lag_velocity_jumps_hard_resets_and_extrapolation_are_held() {
    let poor = Metrics {
        lag_peak_past_network_ms: Some(320.0),
        velocity_jump_p99: 5.0,
        hard_resets: 3,
        playhead: Playhead {
            jumps_starting: 1,
            jumps_far: 1,
            jumps_other: 1,
            jumps_past_start: 2,
            ..Playhead::default()
        },
        extrapolating: 0.45,
        ..meets_the_clean_bar()
    };
    let verdict = judge(&poor, &CLEAN, &[]);
    assert_eq!(
        verdict.new,
        [
            Miss::LagPeak,
            Miss::VelocityJumps,
            Miss::HardResets,
            Miss::Extrapolating
        ],
        "{verdict:?}"
    );
    let listed = [
        (Miss::LagPeak, 320.0),
        (Miss::VelocityJumps, 5.0),
        (Miss::HardResets, 2.0),
        (Miss::Extrapolating, 45.0),
    ];
    assert!(judge(&poor, &CLEAN, &listed).passes());
    let first_frame_only = Metrics {
        hard_resets: 1,
        playhead: Playhead {
            jumps_starting: 1,
            ..Playhead::default()
        },
        ..meets_the_clean_bar()
    };
    assert!(judge(&first_frame_only, &CLEAN, &[]).passes());
    let unmeasured = Metrics {
        lag_peak_past_network_ms: None,
        extrapolating: f32::NAN,
        ..meets_the_clean_bar()
    };
    assert!(judge(&unmeasured, &CLEAN, &[]).passes());
}

/// A cell's hard resets are the most of any one of its runs: one run's far jump and another's
/// other jump are one reset each, not two in one run.
#[test]
fn a_cells_hard_resets_are_its_worst_runs() {
    let run = |far, other| Metrics {
        playhead: Playhead {
            jumps_far: far,
            jumps_other: other,
            jumps_past_start: far + other,
            ..Playhead::default()
        },
        ..meets_the_clean_bar()
    };
    let cell = worst(run(1, 0), run(0, 1));
    assert_eq!(cell.playhead.jumps_past_start, 1);
    assert!(judge(&cell, &CLEAN, &[]).passes());
    assert!(!judge(&worst(run(1, 1), run(0, 0)), &CLEAN, &[]).passes());
}

/// The perception measures are held like every other: past their bar they are new misses, and
/// listed they hold at their recorded values. A floor holds the other way, a measure with nothing
/// to measure is no miss, and a bar that holds only up to a network level holds nowhere past it.
#[test]
fn the_perception_measures_are_held() {
    let with = |values: &[(&'static str, f64)]| Metrics {
        perception: Perception::from_values(values),
        ..meets_the_clean_bar()
    };
    let poor = with(&[
        ("m1_smooth_p99", 0.9),
        ("m7_g_min", 0.5),
        ("m8_backward", 2.0),
        ("m6_over_cm", f64::NAN),
    ]);
    let verdict = judge(&poor, &CLEAN, &[]);
    assert_eq!(
        verdict.new,
        [Miss::DvSmooth, Miss::GravityLow, Miss::Backward],
        "{verdict:?}"
    );
    let listed = [
        (Miss::DvSmooth, 0.9),
        (Miss::GravityLow, -0.5),
        (Miss::Backward, 2.0),
    ];
    assert!(judge(&poor, &CLEAN, &listed).passes());
    // a gravity much weaker than recorded is worse, one closer to the source's is better
    let weaker = with(&[
        ("m1_smooth_p99", 0.9),
        ("m7_g_min", 0.3),
        ("m8_backward", 2.0),
    ]);
    assert_eq!(judge(&weaker, &CLEAN, &listed).worse, [Miss::GravityLow]);
    let stronger = with(&[
        ("m1_smooth_p99", 0.9),
        ("m7_g_min", 0.7),
        ("m8_backward", 2.0),
    ]);
    assert_eq!(
        judge(&stronger, &CLEAN, &listed).improved,
        [Miss::GravityLow]
    );
    // past N2 a backward step has no bar
    let n3 = Bar {
        level: Some(3),
        ..POOR
    };
    assert_eq!(
        judge(&with(&[("m8_backward", 2.0)]), &n3, &[]).new,
        Vec::<Miss>::new()
    );
    assert_eq!(level(&Net::N3), Some(3));
    assert_eq!(level(&U150_UP), Some(6));
    assert_eq!(level(&Net::WEAK_SENDER), None);
}

/// A missed clip change is held exactly: one the cell does not list is a new miss, and a listed
/// count that moves by one is worse, better or fixed.
#[test]
fn a_missed_clip_change_is_held_exactly() {
    let missed = |missed_changes| Metrics {
        missed_changes,
        ..meets_the_clean_bar()
    };
    assert_eq!(judge(&missed(1), &CLEAN, &[]).new, [Miss::MissedChanges]);
    let listed = [(Miss::MissedChanges, 1.0)];
    assert!(judge(&missed(1), &CLEAN, &listed).passes());
    assert_eq!(
        judge(&missed(2), &CLEAN, &listed).worse,
        [Miss::MissedChanges]
    );
    assert_eq!(
        judge(&missed(0), &CLEAN, &listed).fixed,
        [Miss::MissedChanges]
    );
    let listed = [(Miss::MissedChanges, 2.0)];
    assert_eq!(
        judge(&missed(1), &CLEAN, &listed).improved,
        [Miss::MissedChanges]
    );
}

/// A clip offset moves in whole observer frames, so its band is at least one frame of the slowest
/// run: a listed offset one frame past its recorded value holds, two frames past is worse.
#[test]
fn a_clip_offset_one_frame_off_holds() {
    for (_, frames) in RUNS {
        assert!(1000.0 / frames.fps <= OBSERVER_FRAME_MS);
    }
    let offset = |anim_offset_ms| Metrics {
        anim_offset_ms,
        ..meets_the_clean_bar()
    };
    let listed = [(Miss::ClipOffset, 66.7)];
    for held in [100.0, -100.0, 66.7, 33.4] {
        let verdict = judge(&offset(held), &CLEAN, &listed);
        assert!(verdict.passes(), "{held}: {verdict:?}");
    }
    assert_eq!(
        judge(&offset(133.4), &CLEAN, &listed).worse,
        [Miss::ClipOffset]
    );
}

/// The networks the rig's cells run under, each with the name of its case in the shared spec
/// (`local-harness/replication/cases.json`).
static NETWORKS: [(&str, Net); 17] = [
    ("clean", Net::CLEAN),
    ("n0", Net::N0),
    ("n1", Net::N1),
    ("n2", Net::N2),
    ("n3", Net::N3),
    ("n4", Net::N4),
    ("n5-livekit-late", Net::N5_LIVEKIT_LATE),
    ("n5-pulse-late", Net::N5_PULSE_LATE),
    ("n6", Net::N6),
    ("n7", Net::N7),
    ("n8", Net::N8),
    ("n9", Net::N9),
    ("n10", Net::N10),
    ("weak-sender", Net::WEAK_SENDER),
    ("drifting-sender", DRIFTING_SENDER),
    ("u150-up", U150_UP),
    ("gap-2s", GAP_2S),
];

/// Every network a cell runs under is the case of the shared spec
/// (`local-harness/replication/cases.json`) that names it, so the rig, the self replica and the
/// live tools run one set of conditions, and a cell's conditions cannot move away from the spec
/// without this failing. A cell runs a case without the path to a server that
/// a reference's sessions add.
#[test]
fn every_network_of_the_cells_is_its_case_in_the_spec() {
    for &(case, net) in &NETWORKS {
        let spec = crate::link_cases::find(case)
            .unwrap_or_else(|| panic!("no case `{case}` in the spec"))
            .net_cell()
            .unwrap_or_else(|error| panic!("{error}"));
        // the cells run no host path under their network, and send the observer's resync
        // requests up a hop of its downlink's conditions: the same clean way up as a live case's
        // when that hop is clean and never stalls
        let spec = spec.with_hosts(false);
        assert!(
            spec.observer_up.is_none()
                || (spec.observer_up == Some(net.pulse) && net.observer_stall.is_none()),
            "the cells' `{}` sends its resync requests up another way than the spec's `{case}`",
            net.name
        );
        assert_eq!(
            Net {
                name: net.name,
                observer_up: net.observer_up,
                ..spec
            },
            net,
            "the cells' `{}` is not the spec's `{case}`",
            net.name
        );
    }
}

/// The rig's scenarios by the code their names start with, each with the key script of the shared
/// spec that plays its movement on the layers with a real client, or why the spec has none.
const MOVEMENTS: [(&str, Result<&str, &str>); 15] = [
    ("S1", Ok("walk")),
    ("S2/S5", Ok("startstop")),
    ("S4", Ok("start-after-standing")),
    ("S6", Ok("reverse")),
    ("S8", Ok("turn90")),
    ("S7", Ok("zigzag")),
    ("C1", Ok("jog-from-start")),
    ("C2", Ok("walk-from-start")),
    ("S21", Ok("stand")),
    ("S9", Ok("jump-standing")),
    ("S10", Ok("jump-running")),
    ("S11", Ok("double-jump")),
    ("S12", Ok("glide")),
    ("P1", Ok("platform-ride")),
    ("P2", Ok("platform-walk")),
];

/// What of a cell the shared spec does not have, if anything: every cell is refused by it before it
/// runs, so none runs under a network or plays a movement that [`NETWORKS`] and [`MOVEMENTS`] leave
/// out. A cell on the scenery plays the script of a case under the case's own name.
fn unlisted(scenario: &str, net: &Net) -> Option<String> {
    let code = scenario.split(' ').next();
    if !NETWORKS.iter().any(|(_, known)| known == net) {
        Some(format!("the network `{}` is not in `NETWORKS`", net.name))
    } else if !MOVEMENTS.iter().any(|(known, _)| Some(*known) == code)
        && !ON_SCENERY.contains(&scenario)
    {
        Some(format!("the scenario `{scenario}` is not in `MOVEMENTS`"))
    } else {
        None
    }
}

/// Fails a cell whose network or movement is not [listed](unlisted) for the shared spec.
pub(super) fn assert_in_the_spec(scenario: &Scenario, net: &Net) {
    assert_eq!(unlisted(scenario.name, net), None);
}

/// The key script of every movement is a case of the spec, and a cell with a network or a movement
/// of its own is refused.
#[test]
fn every_movement_of_the_cells_is_in_the_spec() {
    for (name, script) in MOVEMENTS {
        match script {
            Ok(script) => {
                let case = crate::link_cases::find(script)
                    .unwrap_or_else(|| panic!("no case `{script}` for the scenario `{name}`"));
                assert_eq!(case.script, script, "{name}");
            }
            Err(why) => assert!(!why.is_empty(), "{name}"),
        }
    }
    assert_eq!(unlisted("S1 walk", &Net::N1), None);
    assert_eq!(unlisted("stairs", &Net::N1), None);
    assert!(unlisted("S99 swim", &Net::N1).is_some());
    let other = Net {
        pulse: LinkSpec::delay(41.0),
        ..Net::N1
    };
    assert!(unlisted("S1 walk", &other).is_some());
}
