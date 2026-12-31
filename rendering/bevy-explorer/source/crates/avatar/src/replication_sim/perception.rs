//! The perception measures, M1 to M13: what an observer notices of a remote avatar's path, from a
//! [`Recording`](super::rig::Recording) alone, each under a stable key (`m1_smooth_p99`, ...) that
//! the cells print and `rig-table.py` reads. The bars the cells hold follow the thresholds of
//! motion perception: a change of velocity over 0.1 s seen from 0.13 m/s at d′ 0.25 and at about
//! 0.4 m/s at d′ 1 (Reitsma and Pollard 2003), a sudden change of speed noticed at about 12 %
//! (Hick 1950), speed smoothed by the eye over about 40 ms (Werkhoven et al. 1992).
//!
//! Each is taken against the source at the frame's playhead, as the rig's other measures are, and
//! each frame falls in one part of the run:
//! - the start: the avatar's first second, and the second after a gap of more than [`GAP`] in its
//!   frames or a jump of its playhead;
//! - the steady frames, every other: on smooth motion (the source moving, its acceleration under
//!   [`SMOOTH_ACC`] within [`SMOOTH_AROUND`] either way, outside every event's window) or in an
//!   event's window, [`EVENT_AROUND`] either way of a take-off, a landing, a start or a stop of the
//!   source, a turn of its path, an impulse, its ground moving, or a gap in what arrives while it
//!   moves. Each kind of event has its own row.
//!
//! The velocity jump (M1, M2) is the one [`Metrics::velocity_jump_p99`](super::metrics::Metrics)
//! counts, frame by frame. The pairs (M5) are the received states each frame's pose is drawn
//! between, as the receive path classes them ([`DrawnPair`](super::DrawnPair)), counted once each.

use std::collections::BTreeMap;

use bevy::math::Vec3;

use super::{
    metrics::{along, climb, quantile, source_ground, source_pos, take_offs, wrap_deg, MOVING},
    rig::Sample,
    Drawn, DrawnPair,
};

/// The source's path is sampled this often for its events and the measures on a grid, seconds.
const GRID: f64 = 1.0 / 120.0;
/// The start: the avatar's first second, and the second after a gap or a jump of its playhead.
const START: f64 = 1.0;
/// A gap: frames, or arrivals while the source moves, further apart than this, seconds.
const GAP: f64 = 0.3;
/// Smooth motion: the source's acceleration under this, m/s², within [`SMOOTH_AROUND`] seconds
/// either way.
const SMOOTH_ACC: f32 = 1.0;
const SMOOTH_AROUND: f64 = 0.2;
/// An event's window either way, seconds.
const EVENT_AROUND: f64 = 0.15;
/// An impulse: the source's horizontal velocity changes by this over 0.1 s, m/s.
const IMPULSE: f32 = 1.0;
/// The ground carries the source: it moves faster than this, m/s.
const CARRIED: f32 = 0.1;
/// A velocity jump at the strict threshold (d′ 0.25) and at the seen one (d′ about 1), m/s.
const DV_STRICT: f64 = 0.13;
const DV_SEEN: f64 = 0.4;
/// The state rate whose harmonics M3 sums, Hz.
const PULSE_HZ: usize = 10;
/// M3: a window whose speed varies less than this (its standard deviation, m/s) has no share of
/// power to give.
const STILL_SPEED: f64 = 1e-3;
/// M4's low-pass time constant, seconds: the eye smooths speed over about 40 ms (Werkhoven et al.
/// 1992).
const PERCEIVED_TAU: f64 = 0.04;
/// M5: the state interval of the tier the pairs' spans are compared with, seconds.
const STATE_INTERVAL: f64 = 0.1;
/// A stop of the source: from at least [`FAST`] to under [`STAND`], m/s, held [`STAND_HOLD`] s.
const FAST: f32 = 1.0;
const STAND: f32 = 0.05;
const STAND_HOLD: f64 = 0.3;
/// A stop's window on the playhead, before and after it, seconds.
const STOP_BEFORE: f64 = 0.2;
const STOP_AFTER: f64 = 1.0;
/// An avatar this close to the stop point, horizontally, has stopped there, m.
const NEAR: f32 = 0.05;
/// A standing avatar moves faster than this (M8 ghost_move), m/s.
const GHOST_MOVE: f32 = 0.1;
/// A turn: faster than [`TURN_RATE`] °/s for [`TURN_HOLD`] s; it ends once under [`TURN_TAIL`].
const TURN_RATE: f64 = 90.0;
const TURN_HOLD: f64 = 0.05;
const TURN_TAIL: f64 = 10.0;
/// A facing turn's frames start this long before it and end this long after it, seconds.
const TURN_BEFORE: f64 = 0.3;
const TURN_AFTER: f64 = 0.5;
/// The cut of a corner of the path is read this long past its turn, seconds.
const TURN_E_AFTER: f64 = 0.3;
/// A jump's frames end this long past its landing, seconds.
const APEX_AFTER: f64 = 0.2;
/// A take-off's lag and dip are read this close to it, seconds.
const JUMP_NEAR: f64 = 0.15;
/// g_eff: the parabolas leave out this much at each end of the arc, seconds.
const ARC_TRIM: f64 = 0.05;
/// A take-off's arc ends at the next take-off, an air jump, only this soon after it, seconds;
/// later, its landing was not seen.
const AIR_JUMP_WITHIN: f64 = 2.0;
/// A take-off's lag is looked for no later than this after it, seconds.
const LAG_SEARCH: f64 = 0.5;
/// M8 backward: the avatar's velocity along the source's direction under minus this, m/s, two
/// frames running.
const BACKWARD: f32 = 0.2;
/// M8 freeze: the avatar slower than [`FREEZE_OBS`] while the source is at least [`FREEZE_SRC`]
/// fast, m/s, for [`FREEZE_MIN`] s or more.
const FREEZE_OBS: f32 = 0.1;
const FREEZE_SRC: f32 = 1.0;
const FREEZE_MIN: f64 = 0.1;
/// M9 heading: both faster than this, m/s, and apart by more than [`HEADING_OFF`] degrees.
const HEADING_SPEED: f32 = 1.0;
const HEADING_OFF: f64 = 45.0;
/// M10 C3: the playhead's rate over this, seconds: `r(t) = (τ(t + 0.5) − τ(t − 0.5)) / 1 s`, the
/// source time it plays a second, which a lag that eases or grows moves off 1.
const C3_SPAN: f64 = 1.0;
/// M11: a sideways speed above this, m/s.
const SLIP: f64 = 0.2;

/// How a measure's worst of two runs is taken.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Worst {
    Most,
    Least,
}

/// A perception measure: its key, its words and how many decimals it
/// prints with.
#[derive(Clone, Copy, Debug)]
pub struct Row {
    pub key: &'static str,
    pub label: &'static str,
    pub decimals: usize,
    worst: Worst,
}

impl Row {
    /// Whether the measure's least is its worst, so a bar on it is a floor.
    pub fn least_is_worst(&self) -> bool {
        self.worst == Worst::Least
    }
}

const fn most(key: &'static str, label: &'static str, decimals: usize) -> Row {
    Row {
        key,
        label,
        decimals,
        worst: Worst::Most,
    }
}

const fn least(key: &'static str, label: &'static str, decimals: usize) -> Row {
    Row {
        key,
        label,
        decimals,
        worst: Worst::Least,
    }
}

/// Every perception measure, in the order the report prints them.
pub const ROWS: &[Row] = &[
    most("m1_smooth_p95", "M1 Δv smooth P95, m/s", 2),
    most("m1_smooth_p99", "M1 Δv smooth P99, m/s", 2),
    most("m1_smooth_max", "M1 Δv smooth max, m/s", 2),
    most("m1_smooth_share", "M1 Δv smooth > 0.13 m/s, %", 1),
    most("m1_events_p95", "M1 Δv events P95, m/s", 2),
    most("m1_events_p99", "M1 Δv events P99, m/s", 2),
    most("m1_events_max", "M1 Δv events max, m/s", 2),
    most("m1_events_share", "M1 Δv events > 0.13 m/s, %", 1),
    most("m1_start_p95", "M1 Δv start P95, m/s", 2),
    most("m1_start_p99", "M1 Δv start P99, m/s", 2),
    most("m1_start_max", "M1 Δv start max, m/s", 2),
    most("m1_start_share", "M1 Δv start > 0.13 m/s, %", 1),
    most("m1_event_take_off_p99", "M1 Δv take-off P99, m/s", 2),
    most("m1_event_landing_p99", "M1 Δv landing P99, m/s", 2),
    most("m1_event_start_p99", "M1 Δv start of motion P99, m/s", 2),
    most("m1_event_stop_p99", "M1 Δv stop P99, m/s", 2),
    most("m1_event_turn_p99", "M1 Δv turn P99, m/s", 2),
    most("m1_event_impulse_p99", "M1 Δv impulse P99, m/s", 2),
    most("m1_event_platform_p99", "M1 Δv moving ground P99, m/s", 2),
    most("m1_event_gap_p99", "M1 Δv packet gap P99, m/s", 2),
    least("m2_smooth_s", "M2 smooth motion, s", 1),
    most(
        "m2_strict_per_s",
        "M2 Δv > 0.13 m/s episodes per smooth s",
        2,
    ),
    most("m2_seen_per_s", "M2 Δv > 0.4 m/s episodes per smooth s", 2),
    least("m3_windows", "M3 1 s windows", 0),
    most("m3_mod_p50", "M3 speed modulation P50 of 1 s windows, %", 1),
    most("m3_mod_max", "M3 speed modulation max of 1 s windows, %", 1),
    most(
        "m3_pulse_share",
        "M3 speed power at 10 Hz and harmonics, %",
        1,
    ),
    most("m4_rms", "M4 perceived Δv (τ 40 ms) RMS, m/s", 3),
    most("m4_max", "M4 perceived Δv (τ 40 ms) max, m/s", 2),
    most("m5_pairs", "M5 pairs drawn", 0),
    least("m5_smooth_pairs", "M5 pairs on smooth motion", 0),
    most(
        "m5_rejected_pct",
        "M5 pairs on smooth motion not one cubic, %",
        1,
    ),
    most(
        "m5_line_pct",
        "M5 pairs on smooth motion drawn straight, %",
        1,
    ),
    most(
        "m5_step_p95",
        "M5 step |v1 − v0| of stepped pairs on smooth motion P95, m/s",
        2,
    ),
    most(
        "m5_left_p95",
        "M5 |left|/Δs of stepped pairs on smooth motion P95, m/s",
        2,
    ),
    most(
        "m5_clamped_pct",
        "M5 pairs on smooth motion drawn as one cubic with a slope clamped, %",
        1,
    ),
    most(
        "m5_jitter_corr",
        "M5 correlation of not one cubic with |Δs − 100 ms|",
        2,
    ),
    most("m6_stops", "M6 stops", 0),
    most("m6_over_cm", "M6 stop overshoot max, cm", 1),
    most("m6_return_cm", "M6 stop return max, cm", 1),
    most("m6_v_back", "M6 stop v_back max, m/s", 2),
    most("m6_settle_ms", "M6 stop settle max, ms", 0),
    most("m6_unsettled", "M6 stops never settled within a second", 0),
    most("m7_jumps", "M7 jumps", 0),
    most("m7_lag_ms", "M7 take-off lag max size, ms", 0),
    most("m7_lag_frames", "M7 take-off lag max size, frames", 2),
    most("m7_dip_cm", "M7 dip at take-off max, cm", 1),
    least("m7_g_min", "M7 g_eff ratio min", 2),
    most("m7_g_max", "M7 g_eff ratio max", 2),
    most("m7_frame_ms", "M7 frame, ms", 1),
    most("m8_backward", "M8 backward", 0),
    most("m8_freeze", "M8 freeze ≥ 100 ms", 0),
    most("m8_ghost_move", "M8 ghost_move", 0),
    most("m8_rest_drift_cm", "M8 rest_drift max, cm", 2),
    most("m9_heading_pct", "M9 heading > 45°, % of moving frames", 2),
    most("m9_turns", "M9 facing turns", 0),
    most("m9_turn_over", "M9 turn_over yaw max, deg", 1),
    most("m9_turn_lag_ms", "M9 turn lag max size, ms", 0),
    most("m9_e_perp_p95", "M9 E⊥ on path turns P95, cm", 1),
    most("m9_e_perp_max", "M9 E⊥ on path turns max, cm", 1),
    least("m10_c3_p1", "M10 C3 playhead rate over 1 s, P1", 3),
    most("m10_c3_p99", "M10 C3 playhead rate over 1 s, P99", 3),
    most("m11_lat_obs_p95", "M11 sideways speed P95, replica, m/s", 2),
    most("m11_lat_src_p95", "M11 sideways speed P95, source, m/s", 2),
    most("m11_lat_obs_share", "M11 sideways > 0.2 m/s, replica, %", 1),
    most("m11_lat_src_share", "M11 sideways > 0.2 m/s, source, %", 1),
    least("m12_ldlj_src", "M12 LDLJ smooth, source", 2),
    least("m12_ldlj_obs", "M12 LDLJ smooth, replica", 2),
    least("m12_sparc_src", "M12 SPARC smooth, source", 3),
    least("m12_sparc_obs", "M12 SPARC smooth, replica", 3),
    most("m13_h_p50", "M13 E_play horizontal P50, cm", 1),
    most("m13_h_p95", "M13 E_play horizontal P95, cm", 1),
    most("m13_v_p50", "M13 E_play vertical P50, cm", 1),
    most("m13_v_p95", "M13 E_play vertical P95, cm", 1),
    most("m13_start_h_p95", "M13 E_play horizontal start P95, cm", 1),
    most("m13_start_v_p95", "M13 E_play vertical start P95, cm", 1),
];

/// The row of the measure `key`.
pub fn row(key: &str) -> &'static Row {
    ROWS.iter()
        .find(|row| row.key == key)
        .unwrap_or_else(|| panic!("{key} has no row"))
}

/// The perception measures of a run, by key ([`ROWS`]). A measure with nothing to measure, as the
/// stops of a run without one, is not a number.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Perception(BTreeMap<&'static str, f64>);

impl Perception {
    pub fn get(&self, key: &str) -> f64 {
        self.0.get(key).copied().unwrap_or(f64::NAN)
    }

    /// Measures of the values given, the others not a number.
    pub fn from_values(values: &[(&'static str, f64)]) -> Self {
        let mut p = Self::default();
        for &(key, value) in values {
            p.set(key, value);
        }
        p
    }

    fn set(&mut self, key: &'static str, value: f64) {
        debug_assert!(ROWS.iter().any(|row| row.key == key), "{key} has no row");
        self.0.insert(key, value);
    }

    /// The worse of each measure of two runs: a measure one run has nothing of is the other's.
    pub fn worst(&self, other: &Self) -> Self {
        Self(
            ROWS.iter()
                .map(|row| {
                    let (a, b) = (self.get(row.key), other.get(row.key));
                    let worse = match (a.is_nan(), b.is_nan(), row.worst) {
                        (true, _, _) => b,
                        (_, true, _) => a,
                        (_, _, Worst::Most) => a.max(b),
                        (_, _, Worst::Least) => a.min(b),
                    };
                    (row.key, worse)
                })
                .collect(),
        )
    }

    /// Every measure as `key=value`, in the order of [`ROWS`], `-` for one that is not a number.
    pub fn report(&self) -> String {
        let values: Vec<String> = ROWS
            .iter()
            .map(|row| {
                let value = self.get(row.key);
                if value.is_nan() {
                    format!("{}=-", row.key)
                } else {
                    format!("{}={value:.*}", row.key, row.decimals)
                }
            })
            .collect();
        format!("perception [{}]", values.join(" "))
    }
}

fn horizontal(v: Vec3) -> f32 {
    v.x.hypot(v.z)
}

/// The heading of a velocity across the ground, degrees as a yaw counts them: zero facing north
/// (`-z`), counter-clockwise.
fn course_deg(v: Vec3) -> f64 {
    f64::from((-v.x).atan2(-v.z).to_degrees())
}

/// Angles in degrees, each moved by whole turns to within half a turn of the one before.
fn unwrap_deg(values: impl IntoIterator<Item = f64>) -> Vec<f64> {
    let mut out: Vec<f64> = Vec::new();
    for value in values {
        let next = match out.last() {
            Some(last) => last + wrap_deg(value - last),
            None => value,
        };
        out.push(next);
    }
    out
}

/// The runs of `true` in `mask`, as `(start, end)` indices, end exclusive.
fn runs(mask: &[bool]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = None;
    for (i, on) in mask.iter().enumerate() {
        match (*on, start) {
            (true, None) => start = Some(i),
            (false, Some(a)) => {
                out.push((a, i));
                start = None;
            }
            _ => {}
        }
    }
    if let Some(a) = start {
        out.push((a, mask.len()));
    }
    out
}

/// `ys` at `x`, in a straight line between the points at `xs`, held past both ends.
fn interp(xs: &[f64], ys: &[f64], x: f64) -> f64 {
    let i = xs.partition_point(|v| *v <= x);
    match (i.checked_sub(1), xs.get(i)) {
        (Some(a), Some(b)) => ys[a] + (x - xs[a]) / (b - xs[a]) * (ys[i] - ys[a]),
        (Some(a), None) => ys[a],
        (None, Some(_)) => ys[0],
        (None, None) => f64::NAN,
    }
}

/// Where the line through `(x0, y0)` and `(x1, y1)` crosses zero.
fn crossing(x0: f64, x1: f64, y0: f64, y1: f64) -> f64 {
    if y1 == y0 {
        x0
    } else {
        x0 - y0 / (y1 - y0) * (x1 - x0)
    }
}

/// Where `points`, `(x, y)` in order of `x`, first rise past zero: from at or under it to over it,
/// in a straight line between those two; `None` when they never do. Points over zero from the
/// first one on are no rise: an avatar running late is still past the bar from the event before,
/// and falls back first.
fn rise_past(points: &[(f64, f64)]) -> Option<f64> {
    points
        .windows(2)
        .find(|w| w[0].1 <= 0.0 && w[1].1 > 0.0)
        .map(|w| crossing(w[0].0, w[1].0, w[0].1, w[1].1))
}

/// The `p`th percentile of the numbers among `values`, as the rig reads one ([`quantile`]).
fn q(values: &[f64], p: usize) -> f64 {
    let mut finite: Vec<f32> = values
        .iter()
        .filter(|v| v.is_finite())
        .map(|v| *v as f32)
        .collect();
    f64::from(quantile(&mut finite, p))
}

/// The median of the numbers among `values`: the mean of the middle two of an even count.
fn median(values: &[f64]) -> f64 {
    let mut finite: Vec<f64> = values.iter().copied().filter(|v| v.is_finite()).collect();
    finite.sort_by(f64::total_cmp);
    match finite.len() {
        0 => f64::NAN,
        n if n % 2 == 1 => finite[n / 2],
        n => (finite[n / 2 - 1] + finite[n / 2]) / 2.0,
    }
}

/// The largest of the numbers among `values`.
fn largest(values: impl IntoIterator<Item = f64>) -> f64 {
    values
        .into_iter()
        .filter(|v| v.is_finite())
        .reduce(f64::max)
        .unwrap_or(f64::NAN)
}

/// The share of `values` above `bar`, %.
fn share_above(values: &[f64], bar: f64) -> f64 {
    if values.is_empty() {
        f64::NAN
    } else {
        100.0 * values.iter().filter(|v| **v > bar).count() as f64 / values.len() as f64
    }
}

/// The velocity of the path drawn straight between frames at `times`, `pos(j)` at frame `j`, over
/// the frame `t` falls in: the speed the path is seen at.
fn drawn_velocity(times: &[f64], pos: impl Fn(usize) -> Vec3, t: f64) -> Vec3 {
    if times.len() < 2 {
        return Vec3::ZERO;
    }
    let j = times
        .partition_point(|s| *s <= t)
        .saturating_sub(1)
        .min(times.len() - 2);
    (pos(j + 1) - pos(j)) / (times[j + 1] - times[j]) as f32
}

/// Two first-order low-passes of time constant [`PERCEIVED_TAU`] in a row, each starting at the
/// first value, over values `dt` apart.
fn low_pass(values: &[[f64; 2]], dt: f64) -> Vec<[f64; 2]> {
    let a = 1.0 - (-dt / PERCEIVED_TAU).exp();
    let mut out = values.to_vec();
    for _ in 0..2 {
        let mut last = out[0];
        for value in out.iter_mut() {
            for (axis, held) in last.iter_mut().enumerate() {
                *held += a * (value[axis] - *held);
            }
            *value = last;
        }
    }
    out
}

/// The derivative of `values` sampled `dt` apart: central inside, one-sided at the ends.
fn gradient(values: &[f64], dt: f64) -> Vec<f64> {
    let n = values.len();
    (0..n)
        .map(|i| match i {
            0 => (values[1] - values[0]) / dt,
            _ if i == n - 1 => (values[n - 1] - values[n - 2]) / dt,
            _ => (values[i + 1] - values[i - 1]) / (2.0 * dt),
        })
        .collect()
}

/// The log dimensionless jerk of a velocity profile across the ground, `dt` apart (LDLJ-V,
/// Balasubramanian et al. 2015): higher is smoother.
fn ldlj(velocity: &[[f64; 2]], dt: f64) -> f64 {
    if velocity.len() < 3 {
        return f64::NAN;
    }
    let peak = velocity
        .iter()
        .map(|v| v[0].hypot(v[1]))
        .fold(0.0, f64::max);
    let jerk: Vec<Vec<f64>> = (0..2)
        .map(|axis| {
            let along: Vec<f64> = velocity.iter().map(|v| v[axis]).collect();
            gradient(&gradient(&along, dt), dt)
        })
        .collect();
    let total: f64 = jerk[0]
        .iter()
        .zip(&jerk[1])
        .map(|(x, z)| x * x + z * z)
        .sum::<f64>()
        * dt;
    let duration = dt * (velocity.len() - 1) as f64;
    if peak <= 0.0 || total <= 0.0 {
        return f64::NAN;
    }
    -(duration.powi(3) / (peak * peak) * total).ln()
}

/// The spectral arc length of a speed profile sampled at `rate` (SPARC, Balasubramanian et al.
/// 2015): up to 10 Hz, over the spectrum's span above 5 % of its peak, padded four times over;
/// closer to zero is smoother.
fn sparc(speed: &[f64], rate: f64) -> f64 {
    const PAD: u32 = 4;
    const CUT_HZ: f64 = 10.0;
    const FLOOR: f64 = 0.05;
    if speed.len() < 2 {
        return f64::NAN;
    }
    let n = 1usize << ((speed.len() as f64).log2().ceil() as u32 + PAD);
    let bins = (CUT_HZ * n as f64 / rate).floor() as usize;
    let magnitude = |k: usize| {
        let w = -std::f64::consts::TAU * k as f64 / n as f64;
        let (re, im) = speed
            .iter()
            .enumerate()
            .fold((0.0, 0.0), |(re, im), (i, s)| {
                let phase = w * i as f64;
                (re + s * phase.cos(), im + s * phase.sin())
            });
        re.hypot(im)
    };
    // a speed is never negative, so its spectrum peaks at zero frequency
    let peak = magnitude(0);
    if peak <= 0.0 {
        return f64::NAN;
    }
    let spectrum: Vec<(f64, f64)> = (0..=bins)
        .map(|k| (k as f64 * rate / n as f64, magnitude(k) / peak))
        .collect();
    let (Some(first), Some(last)) = (
        spectrum.iter().position(|(_, m)| *m >= FLOOR),
        spectrum.iter().rposition(|(_, m)| *m >= FLOOR),
    ) else {
        return 0.0;
    };
    let span = &spectrum[first..=last];
    if span.len() < 2 {
        return 0.0;
    }
    let width = span[span.len() - 1].0 - span[0].0;
    -span
        .windows(2)
        .map(|w| ((w[1].0 - w[0].0) / width).hypot(w[1].1 - w[0].1))
        .sum::<f64>()
}

/// The power of `values`' spectrum at [`PULSE_HZ`] and its harmonics, as a share of all of it but
/// the mean's, %, for values a second long. Not a number for values that hardly vary.
fn pulse_share(values: &[f64]) -> f64 {
    let n = values.len();
    let mean = values.iter().sum::<f64>() / n as f64;
    let spread = (values.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / n as f64).sqrt();
    if spread < STILL_SPEED {
        return f64::NAN;
    }
    let power = |k: usize| {
        let w = -std::f64::consts::TAU * k as f64 / n as f64;
        let (re, im) = values
            .iter()
            .enumerate()
            .fold((0.0, 0.0), |(re, im), (i, v)| {
                let phase = w * i as f64;
                (re + (v - mean) * phase.cos(), im + (v - mean) * phase.sin())
            });
        re * re + im * im
    };
    let all: f64 = (1..=n / 2).map(power).sum();
    let pulse: f64 = (1..=n / 2).filter(|k| k % PULSE_HZ == 0).map(power).sum();
    100.0 * pulse / all
}

/// The quadratic coefficient of the least-squares parabola through `points`.
fn parabola(points: &[(f64, f64)]) -> f64 {
    let n = points.len() as f64;
    let mean = points.iter().map(|(x, _)| x).sum::<f64>() / n;
    let mut s = [0.0f64; 5];
    let mut t = [0.0f64; 3];
    for (x, y) in points {
        let x = x - mean;
        let mut power = 1.0;
        for (k, sum) in s.iter_mut().enumerate() {
            *sum += power;
            if k < 3 {
                t[k] += power * y;
            }
            power *= x;
        }
    }
    // the normal equations, by Cramer's rule, for the coefficient of x²
    let det3 = |m: [[f64; 3]; 3]| {
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    };
    let matrix = [[s[0], s[1], s[2]], [s[1], s[2], s[3]], [s[2], s[3], s[4]]];
    let with_t = [[s[0], s[1], t[0]], [s[1], s[2], t[1]], [s[2], s[3], t[2]]];
    det3(with_t) / det3(matrix)
}

/// Pearson's correlation of `pairs`; not a number when either side does not vary.
fn correlation(pairs: &[(f64, f64)]) -> f64 {
    let n = pairs.len() as f64;
    if pairs.len() < 2 {
        return f64::NAN;
    }
    let (mx, my) = pairs
        .iter()
        .fold((0.0, 0.0), |(x, y), (a, b)| (x + a / n, y + b / n));
    let (mut sxy, mut sxx, mut syy) = (0.0, 0.0, 0.0);
    for (x, y) in pairs {
        sxy += (x - mx) * (y - my);
        sxx += (x - mx).powi(2);
        syy += (y - my).powi(2);
    }
    if sxx <= 0.0 || syy <= 0.0 {
        f64::NAN
    } else {
        sxy / (sxx * syy).sqrt()
    }
}

/// What sets a stretch of the source apart from smooth motion.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    TakeOff,
    Landing,
    Start,
    Stop,
    Turn,
    Impulse,
    Platform,
    Gap,
}

impl Kind {
    const ALL: [Kind; 8] = [
        Kind::TakeOff,
        Kind::Landing,
        Kind::Start,
        Kind::Stop,
        Kind::Turn,
        Kind::Impulse,
        Kind::Platform,
        Kind::Gap,
    ];

    fn key(self) -> &'static str {
        match self {
            Kind::TakeOff => "m1_event_take_off_p99",
            Kind::Landing => "m1_event_landing_p99",
            Kind::Start => "m1_event_start_p99",
            Kind::Stop => "m1_event_stop_p99",
            Kind::Turn => "m1_event_turn_p99",
            Kind::Impulse => "m1_event_impulse_p99",
            Kind::Platform => "m1_event_platform_p99",
            Kind::Gap => "m1_event_gap_p99",
        }
    }
}

/// An event of the source, from one time to another on the source's clock.
#[derive(Clone, Copy, Debug)]
struct Event {
    kind: Kind,
    from: f64,
    to: f64,
}

impl Event {
    fn covers(&self, t: f64) -> bool {
        (self.from - EVENT_AROUND..=self.to + EVENT_AROUND).contains(&t)
    }
}

/// The source's path on a grid of its clock, [`GRID`] apart, and its events.
struct Track<'a> {
    frames: &'a [Sample],
    times: Vec<f64>,
    /// Half the span each velocity is taken over: a frame of the source either way, which is
    /// exact on a parabola.
    h: f64,
    ts: Vec<f64>,
    vel: Vec<Vec3>,
    /// Across the ground.
    speed: Vec<f32>,
    calm: Vec<bool>,
    events: Vec<Event>,
    /// Some event's window covers the grid's time.
    eventful: Vec<bool>,
    /// The source's facing, unwrapped, degrees, at its frames.
    yaw_deg: Vec<f64>,
}

impl<'a> Track<'a> {
    fn new(frames: &'a [Sample], observer: &[Sample]) -> Self {
        let times: Vec<f64> = frames.iter().map(|s| s.t).collect();
        let h = times[1] - times[0];
        let (first, last) = (times[0], times[times.len() - 1]);
        let ts: Vec<f64> = (0..)
            .map(|k: u32| first + f64::from(k) * GRID)
            .take_while(|t| *t < last)
            .collect();
        let vel_at =
            |t: f64| (source_pos(frames, t + h) - source_pos(frames, t - h)) / (2.0 * h) as f32;
        let vel: Vec<Vec3> = ts.iter().map(|t| vel_at(*t)).collect();
        let speed: Vec<f32> = vel.iter().map(|v| horizontal(*v)).collect();
        let acceleration: Vec<f32> = ts
            .iter()
            .map(|t| (vel_at(t + h) - vel_at(t - h)).length() / (2.0 * h) as f32)
            .collect();
        let around = (SMOOTH_AROUND / GRID).round() as usize;
        let calm: Vec<bool> = (0..ts.len())
            .map(|k| {
                let window =
                    &acceleration[k.saturating_sub(around)..(k + around + 1).min(ts.len())];
                window.iter().all(|a| *a < SMOOTH_ACC)
            })
            .collect();
        let yaw_deg = unwrap_deg(frames.iter().map(|s| f64::from(s.yaw.to_degrees())));
        let mut track = Self {
            frames,
            times,
            h,
            ts,
            vel,
            speed,
            calm,
            events: Vec::new(),
            eventful: Vec::new(),
            yaw_deg,
        };
        track.events = track.find_events(observer);
        track.eventful = track
            .ts
            .iter()
            .map(|t| track.events.iter().any(|e| e.covers(*t)))
            .collect();
        track
    }

    fn at(&self, t: f64) -> Vec3 {
        source_pos(self.frames, t)
    }

    fn vel(&self, t: f64) -> Vec3 {
        (self.at(t + self.h) - self.at(t - self.h)) / (2.0 * self.h) as f32
    }

    fn yaw_at(&self, t: f64) -> f64 {
        interp(&self.times, &self.yaw_deg, t)
    }

    /// The grid's index at or before `t`.
    fn index(&self, t: f64) -> Option<usize> {
        let k = ((t - self.ts[0]) / GRID).floor();
        (k >= 0.0 && (k as usize) < self.ts.len()).then_some(k as usize)
    }

    /// The source is calm at `t`: at the grid's times on either side of it.
    fn calm_at(&self, t: f64) -> bool {
        self.index(t)
            .is_some_and(|k| self.calm[k] && self.calm.get(k + 1).copied().unwrap_or(false))
    }

    /// The source moves smoothly over all of `from` to `to`: calm, moving and in no event's
    /// window at every time of the grid in it, of which there is one at least.
    fn smooth_over(&self, from: f64, to: f64) -> bool {
        let first = self.ts.partition_point(|t| *t < from);
        let last = self.ts.partition_point(|t| *t <= to);
        first < last
            && (first..last).all(|k| self.calm[k] && self.speed[k] >= MOVING && !self.eventful[k])
    }

    /// The source's take-offs and landings, as indices of its frames: its take-offs as the apex
    /// error reads them ([`take_offs`]), and the first frames it stands on the ground after the
    /// air, unless it takes off again from there. An air jump holds its height before its launch,
    /// which is no landing.
    fn take_offs_and_landings(&self) -> (Vec<usize>, Vec<usize>) {
        let take_offs = take_offs(self.frames);
        let landings = self
            .frames
            .windows(2)
            .enumerate()
            .filter(|(i, w)| {
                !w[0].grounded && w[1].grounded && take_offs.binary_search(&(i + 1)).is_err()
            })
            .map(|(i, _)| i + 1)
            .collect();
        (take_offs, landings)
    }

    /// The source's path turning: its heading across the ground turning faster than
    /// [`TURN_RATE`] for [`TURN_HOLD`] while it moves, as times on its clock.
    fn path_turns(&self) -> Vec<(f64, f64)> {
        if self.ts.len() < 2 {
            return Vec::new();
        }
        let course = unwrap_deg(self.vel.iter().map(|v| course_deg(*v)));
        let rate = gradient(&course, GRID);
        let turning: Vec<bool> = rate
            .iter()
            .zip(&self.speed)
            .map(|(rate, speed)| rate.abs() > TURN_RATE && *speed >= MOVING)
            .collect();
        runs(&turning)
            .into_iter()
            .filter(|(a, b)| (b - a) as f64 * GRID >= TURN_HOLD)
            .map(|(a, b)| (self.ts[a], self.ts[b - 1]))
            .collect()
    }

    /// The source's events. A gap is read off what the observer received: the newest state it
    /// had moved on by more than [`GAP`] at once, while the source moved.
    fn find_events(&self, observer: &[Sample]) -> Vec<Event> {
        let event = |kind, from, to| Event { kind, from, to };
        let (take_offs, landings) = self.take_offs_and_landings();
        let mut events: Vec<Event> = take_offs
            .iter()
            .map(|i| event(Kind::TakeOff, self.frames[*i].t, self.frames[*i].t))
            .chain(
                landings
                    .iter()
                    .map(|i| event(Kind::Landing, self.frames[*i].t, self.frames[*i].t)),
            )
            .collect();
        for (k, w) in self.speed.windows(2).enumerate() {
            let t = self.ts[k + 1];
            if w[0] < MOVING && w[1] >= MOVING {
                events.push(event(Kind::Start, t, t));
            } else if w[0] >= MOVING && w[1] < MOVING {
                events.push(event(Kind::Stop, t, t));
            }
        }
        events.extend(
            self.path_turns()
                .into_iter()
                .map(|(from, to)| event(Kind::Turn, from, to)),
        );
        let half = 0.05;
        let impulse: Vec<bool> = self
            .ts
            .iter()
            .map(|t| horizontal(self.vel(t + half) - self.vel(t - half)) >= IMPULSE)
            .collect();
        let carried: Vec<bool> = self
            .ts
            .iter()
            .map(|t| {
                let ground = |t: f64| source_ground(self.frames, t).unwrap_or(Vec3::ZERO);
                (ground(t + self.h) - ground(t - self.h)).length() / (2.0 * self.h) as f32
                    >= CARRIED
            })
            .collect();
        for (kind, mask) in [(Kind::Impulse, impulse), (Kind::Platform, carried)] {
            events.extend(
                runs(&mask)
                    .into_iter()
                    .map(|(a, b)| event(kind, self.ts[a], self.ts[b - 1])),
            );
        }
        // the newest state's source time: its server time less the playhead's own offset
        let newest = |o: &Sample| {
            let playback = o.playback?;
            Some(playback.newest_server_secs? - (playback.t_play? - o.t_play?))
        };
        let mut last: Option<f64> = None;
        for now in observer.iter().filter_map(newest) {
            if let Some(before) = last {
                if now - before > GAP && horizontal(self.vel((before + now) / 2.0)) >= MOVING {
                    events.push(event(Kind::Gap, before, now));
                }
            }
            last = Some(now);
        }
        events
    }
}

/// One observer frame, as the perception measures read it.
struct Frame {
    t: f64,
    tau: f64,
    pos: Vec3,
    /// The source's velocity at the playhead, its speed across the ground and its direction there.
    v_s: Vec3,
    sp_s: f32,
    tangent: Vec3,
    start: bool,
    smooth: bool,
    /// The events whose window the playhead is in, by [`Kind::ALL`].
    kinds: [bool; 8],
    jump: Option<f32>,
    /// The avatar's velocity since the frame before.
    vo: Option<Vec3>,
    /// To the next frame, seconds.
    dur: f64,
    hard_reset: bool,
}

impl Frame {
    fn steady(&self) -> bool {
        !self.start
    }

    fn in_event(&self) -> bool {
        self.kinds.iter().any(|k| *k)
    }
}

/// The perception measures of the observer's frames `all[settled..]` against `source`, each
/// frame's source time from `at`, with each of those frames' velocity jump from `jumps` (`None`
/// for a frame too near either end of the run).
pub(super) fn perceive(
    source: &[Sample],
    all: &[Sample],
    settled: usize,
    at: impl Fn(&Sample) -> f64,
    jumps: &[Option<f32>],
) -> Perception {
    let mut p = Perception::default();
    let observer = &all[settled..];
    if source.len() < 3 || observer.len() < 3 {
        return p;
    }
    let track = Track::new(source, all);

    // the start: the avatar's first second, and the second after a gap of its frames or a jump
    // of its playhead
    let mut restart_at = f64::NEG_INFINITY;
    let mut start = Vec::with_capacity(all.len());
    for (i, o) in all.iter().enumerate() {
        let hard = |o: &Sample| o.playback.is_some_and(|p| p.hard_reset);
        let restarts = match i.checked_sub(1).map(|i| &all[i]) {
            None => true,
            Some(before) => o.t - before.t > GAP || (hard(o) && !hard(before)),
        };
        if restarts {
            restart_at = o.t;
        }
        start.push(o.t - restart_at < START);
    }

    let frames: Vec<Frame> = observer
        .iter()
        .enumerate()
        .map(|(i, o)| {
            let tau = at(o);
            let v_s = track.vel(tau);
            let sp_s = horizontal(v_s);
            let tangent = if sp_s > 1e-9 {
                Vec3::new(v_s.x / sp_s, 0.0, v_s.z / sp_s)
            } else {
                Vec3::ZERO
            };
            let mut kinds = [false; 8];
            for event in track.events.iter().filter(|e| e.covers(tau)) {
                kinds[event.kind as usize] = true;
            }
            let start = start[settled + i];
            let smooth =
                !start && track.calm_at(tau) && sp_s >= MOVING && !kinds.iter().any(|k| *k);
            let before = i.checked_sub(1).map(|i| &observer[i]);
            Frame {
                t: o.t,
                tau,
                pos: o.pos,
                v_s,
                sp_s,
                tangent,
                start,
                smooth,
                kinds,
                jump: jumps.get(i).copied().flatten(),
                vo: before.map(|b| (o.pos - b.pos) / (o.t - b.t) as f32),
                dur: observer.get(i + 1).map_or(0.0, |next| next.t - o.t),
                hard_reset: o.playback.is_some_and(|p| p.hard_reset),
            }
        })
        .collect();

    velocity_jumps(&mut p, &frames);
    on_the_grid(&mut p, &track, observer, &frames);
    pairs(&mut p, &track, observer, &frames);
    stops(&mut p, &track, observer, &frames);
    jumps_of(&mut p, &track, observer, &frames);
    direction(&mut p, &track, observer, &frames);
    tempo(&mut p, &frames);
    sideways(&mut p, &track, observer, &frames);
    position(&mut p, &track, &frames);
    p
}

/// M1 and M2: the velocity jumps by part of the run, and their episodes per second of smooth
/// motion.
fn velocity_jumps(p: &mut Perception, frames: &[Frame]) {
    let jumps = |keep: &dyn Fn(&Frame) -> bool| -> Vec<f64> {
        frames
            .iter()
            .filter(|f| keep(f))
            .filter_map(|f| f.jump.map(f64::from))
            .collect()
    };
    let mut part = |[p95, p99, max, share]: [&'static str; 4], values: Vec<f64>| {
        p.set(p95, q(&values, 95));
        p.set(p99, q(&values, 99));
        p.set(share, share_above(&values, DV_STRICT));
        p.set(max, largest(values));
    };
    part(
        [
            "m1_smooth_p95",
            "m1_smooth_p99",
            "m1_smooth_max",
            "m1_smooth_share",
        ],
        jumps(&|f: &Frame| f.smooth),
    );
    part(
        [
            "m1_events_p95",
            "m1_events_p99",
            "m1_events_max",
            "m1_events_share",
        ],
        jumps(&|f: &Frame| f.steady() && f.in_event()),
    );
    part(
        [
            "m1_start_p95",
            "m1_start_p99",
            "m1_start_max",
            "m1_start_share",
        ],
        jumps(&|f: &Frame| f.start),
    );
    for (i, kind) in Kind::ALL.into_iter().enumerate() {
        p.set(
            kind.key(),
            q(&jumps(&|f: &Frame| f.steady() && f.kinds[i]), 99),
        );
    }
    let smooth_secs: f64 = frames
        .iter()
        .filter(|f| f.smooth && f.jump.is_some())
        .map(|f| f.dur)
        .sum();
    p.set("m2_smooth_s", smooth_secs);
    for (key, bar) in [("m2_strict_per_s", DV_STRICT), ("m2_seen_per_s", DV_SEEN)] {
        let over: Vec<bool> = frames
            .iter()
            .map(|f| f.smooth && f.jump.is_some_and(|j| f64::from(j) > bar))
            .collect();
        let episodes = runs(&over).len() as f64;
        p.set(
            key,
            if smooth_secs > 0.0 {
                episodes / smooth_secs
            } else {
                f64::NAN
            },
        );
    }
}

/// M3, M4 and M12, on a grid of the observer's clock [`GRID`] apart: the speed's modulation and
/// its pulse, the perceived velocity's error, and the smoothness of each side.
fn on_the_grid(p: &mut Perception, track: &Track, observer: &[Sample], frames: &[Frame]) {
    let times: Vec<f64> = observer.iter().map(|o| o.t).collect();
    let taus: Vec<f64> = frames.iter().map(|f| f.tau).collect();
    let (first, last) = (times[0], times[times.len() - 1]);
    let grid: Vec<f64> = (0..)
        .map(|k: u32| first + f64::from(k) * GRID)
        .take_while(|t| *t < last)
        .collect();
    let g_tau: Vec<f64> = grid.iter().map(|g| interp(&times, &taus, *g)).collect();
    // each side's velocity over the frame the grid's time falls in, as drawn
    let g_vo: Vec<Vec3> = grid
        .iter()
        .map(|g| drawn_velocity(&times, |j| observer[j].pos, *g))
        .collect();
    let g_vs: Vec<Vec3> = g_tau
        .iter()
        .map(|t| drawn_velocity(&track.times, |j| track.frames[j].pos, *t))
        .collect();
    // M4's source: drawn at the observer's own frames, read at the grid time's playhead shift held
    // over them, as the velocity jumps read it, so the frame rate's steps cancel and a playhead's
    // change of rate does not
    let g_vs_seen: Vec<Vec3> = grid
        .iter()
        .zip(&g_tau)
        .map(|(g, tau)| {
            let shift = g - tau;
            drawn_velocity(&times, |j| track.at(times[j] - shift), *g)
        })
        .collect();
    // where both frames around the grid's time are kept by `keep`
    let on_grid = |keep: &dyn Fn(&Frame) -> bool| -> Vec<bool> {
        grid.iter()
            .map(|g| {
                let j = times
                    .partition_point(|s| *s <= *g)
                    .saturating_sub(1)
                    .min(times.len() - 2);
                keep(&frames[j]) && keep(&frames[j + 1])
            })
            .collect()
    };
    let per = (1.0 / GRID).round() as usize;
    let steps: Vec<f64> = times.windows(2).map(|w| w[1] - w[0]).collect();
    let frame = q(&steps, 50);
    let smoother = |t: f64| {
        let pos = |t: f64| along(&times, |j| observer[j].pos, t);
        (pos(t + frame) - pos(t - frame)) / (2.0 * frame) as f32
    };
    let (mut modulation, mut shares) = (Vec::new(), Vec::new());
    let (mut ldlj_s, mut ldlj_o, mut sparc_s, mut sparc_o) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for (a, b) in runs(&on_grid(&|f: &Frame| f.smooth)) {
        let mut w0 = a;
        while w0 + per <= b {
            let so: Vec<f64> = g_vo[w0..w0 + per]
                .iter()
                .map(|v| f64::from(horizontal(*v)))
                .collect();
            let mean_s = g_vs[w0..w0 + per]
                .iter()
                .map(|v| f64::from(horizontal(*v)))
                .sum::<f64>()
                / per as f64;
            if mean_s > 0.0 {
                modulation.push((q(&so, 95) - q(&so, 5)) / mean_s * 100.0);
                shares.push(pulse_share(&so));
            }
            w0 += per;
        }
        if b - a >= per {
            let across = |v: Vec3| [f64::from(v.x), f64::from(v.z)];
            let vs: Vec<[f64; 2]> = g_tau[a..b].iter().map(|t| across(track.vel(*t))).collect();
            let vo: Vec<[f64; 2]> = grid[a..b].iter().map(|g| across(smoother(*g))).collect();
            let speed =
                |v: &[[f64; 2]]| -> Vec<f64> { v.iter().map(|v| v[0].hypot(v[1])).collect() };
            ldlj_s.push(ldlj(&vs, GRID));
            ldlj_o.push(ldlj(&vo, GRID));
            sparc_s.push(sparc(&speed(&vs), 1.0 / GRID));
            sparc_o.push(sparc(&speed(&vo), 1.0 / GRID));
        }
    }
    p.set("m3_windows", modulation.len() as f64);
    p.set("m3_mod_p50", median(&modulation));
    p.set("m3_mod_max", largest(modulation.iter().copied()));
    p.set("m3_pulse_share", median(&shares));
    p.set("m12_ldlj_src", median(&ldlj_s));
    p.set("m12_ldlj_obs", median(&ldlj_o));
    p.set("m12_sparc_src", median(&sparc_s));
    p.set("m12_sparc_obs", median(&sparc_o));

    let mut perceived = Vec::new();
    for (a, b) in runs(&on_grid(&|f: &Frame| f.steady())) {
        if b - a < 2 {
            continue;
        }
        let across = |v: &Vec3| [f64::from(v.x), f64::from(v.z)];
        let o = low_pass(&g_vo[a..b].iter().map(across).collect::<Vec<_>>(), GRID);
        let s = low_pass(
            &g_vs_seen[a..b].iter().map(across).collect::<Vec<_>>(),
            GRID,
        );
        perceived.extend(
            o.iter()
                .zip(&s)
                .map(|(o, s)| (o[0] - s[0]).hypot(o[1] - s[1])),
        );
    }
    let rms = if perceived.is_empty() {
        f64::NAN
    } else {
        (perceived.iter().map(|d| d * d).sum::<f64>() / perceived.len() as f64).sqrt()
    };
    p.set("m4_rms", rms);
    p.set("m4_max", largest(perceived));
}

/// M5: the pairs of received states the steady frames are drawn between, each once, and how
/// the receive path draws those on smooth motion of the source. Pairs it does not class
/// ([`DrawnPair::drawn`]) are left out.
fn pairs(p: &mut Perception, track: &Track, observer: &[Sample], frames: &[Frame]) {
    let mut drawn: BTreeMap<(u64, u64), DrawnPair> = BTreeMap::new();
    for (f, o) in frames.iter().zip(observer) {
        if let (true, Some(pair)) = (f.steady(), o.pair) {
            drawn
                .entry((pair.from.to_bits(), pair.to.to_bits()))
                .or_insert(pair);
        }
    }
    let smooth: Vec<DrawnPair> = drawn
        .values()
        .copied()
        .filter(|pair| pair.drawn.is_some() && track.smooth_over(pair.from, pair.to))
        .collect();
    let share = |count: usize| {
        if smooth.is_empty() {
            f64::NAN
        } else {
            100.0 * count as f64 / smooth.len() as f64
        }
    };
    let is = |pair: &DrawnPair, how: Drawn| pair.drawn == Some(how);
    let rejected = |pair: &DrawnPair| !is(pair, Drawn::Cubic);
    let stepped: Vec<&DrawnPair> = smooth
        .iter()
        .filter(|pair| is(pair, Drawn::Stepped))
        .collect();
    p.set("m5_pairs", drawn.len() as f64);
    p.set("m5_smooth_pairs", smooth.len() as f64);
    p.set(
        "m5_rejected_pct",
        share(smooth.iter().filter(|pair| rejected(pair)).count()),
    );
    p.set(
        "m5_line_pct",
        share(smooth.iter().filter(|pair| is(pair, Drawn::Line)).count()),
    );
    let steps: Vec<f64> = stepped.iter().map(|pair| f64::from(pair.step)).collect();
    let left: Vec<f64> = stepped.iter().map(|pair| f64::from(pair.left)).collect();
    p.set("m5_step_p95", q(&steps, 95));
    p.set("m5_left_p95", q(&left, 95));
    p.set(
        "m5_clamped_pct",
        share(
            smooth
                .iter()
                .filter(|pair| is(pair, Drawn::Clamped))
                .count(),
        ),
    );
    let jitter: Vec<(f64, f64)> = smooth
        .iter()
        .map(|pair| {
            (
                f64::from(u8::from(rejected(pair))),
                ((pair.to - pair.from) - STATE_INTERVAL).abs(),
            )
        })
        .collect();
    p.set("m5_jitter_corr", correlation(&jitter));
}

/// What a stop of the source shows.
struct Stop {
    over_cm: f64,
    return_cm: f64,
    v_back: f64,
    settle_ms: f64,
    ghost_move: f64,
    rest_drift_cm: f64,
}

/// M6, and M8's ghost_move and rest_drift: each stop of the source, the avatar's frames over it.
fn stops(p: &mut Perception, track: &Track, observer: &[Sample], frames: &[Frame]) {
    let standing: Vec<bool> = track.speed.iter().map(|s| *s < STAND).collect();
    let back = (1.0 / GRID).round() as usize;
    let mut found = Vec::new();
    for (a, b) in runs(&standing) {
        if a == 0 || (b - a) as f64 * GRID < STAND_HOLD {
            continue;
        }
        if track.speed[a.saturating_sub(back)..a]
            .iter()
            .copied()
            .fold(0.0, f32::max)
            < FAST
        {
            continue;
        }
        let (t_s, t_end) = (track.ts[a], track.ts[b - 1]);
        let mean_velocity = |span: f64| {
            let from = a.saturating_sub((span / GRID).round() as usize);
            track.vel[from..=a].iter().copied().sum::<Vec3>() / (a - from + 1) as f32
        };
        let mut d = mean_velocity(0.1);
        if horizontal(d) < 1e-6 {
            d = mean_velocity(0.3);
        }
        let n = horizontal(d);
        if n < 1e-6 {
            continue;
        }
        let stop_at = track.at(t_s);
        let idx: Vec<usize> = (0..frames.len())
            .filter(|i| {
                (t_s - STOP_BEFORE..=(t_s + STOP_AFTER).min(t_end)).contains(&frames[*i].tau)
            })
            .collect();
        if idx.len() < 5 {
            continue;
        }
        let Some(reached) = idx.iter().position(|i| frames[*i].tau >= t_s) else {
            continue;
        };
        let rel = |i: usize| observer[i].pos - stop_at;
        let ahead: Vec<f64> = idx
            .iter()
            .map(|i| {
                let r = rel(*i);
                f64::from((r.x * d.x + r.z * d.z) / n)
            })
            .collect();
        let far: Vec<usize> = (0..idx.len())
            .filter(|k| horizontal(rel(idx[*k])) > NEAR)
            .collect();
        let at_k = |k: usize| frames[idx[k]].t;
        let (settle_ms, settled_at) = match far.last() {
            None => (0.0, Some(at_k(reached))),
            Some(last) if *last < reached => (0.0, Some(at_k(reached))),
            Some(last) if *last == idx.len() - 1 => (f64::NAN, None),
            Some(last) => (
                (at_k(last + 1) - at_k(reached)) * 1000.0,
                Some(at_k(last + 1)),
            ),
        };
        let furthest = ahead.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let v_back = idx
            .windows(2)
            .zip(ahead.windows(2))
            .map(|(i, x)| (x[0] - x[1]) / (frames[i[1]].t - frames[i[0]].t))
            .filter(|back| *back > 0.0)
            .fold(0.0, f64::max);
        let (mut ghost_move, mut rest_drift_cm) = (f64::NAN, f64::NAN);
        if let Some(settled_at) = settled_at {
            let rest: Vec<usize> = (0..frames.len())
                .filter(|i| frames[*i].t >= settled_at && (t_s..=t_end).contains(&frames[*i].tau))
                .collect();
            if rest.len() >= 2 {
                let steps: Vec<(f32, bool)> = rest
                    .windows(2)
                    .map(|w| {
                        let step = horizontal(observer[w[1]].pos - observer[w[0]].pos);
                        let speed = step / (frames[w[1]].t - frames[w[0]].t) as f32;
                        (step, speed > GHOST_MOVE && w[1] == w[0] + 1)
                    })
                    .collect();
                let moving: Vec<bool> = steps.iter().map(|(_, moving)| *moving).collect();
                ghost_move = runs(&moving).len() as f64;
                rest_drift_cm = steps.iter().map(|(step, _)| f64::from(*step)).sum::<f64>() * 100.0;
            }
        }
        found.push(Stop {
            over_cm: furthest.max(0.0) * 100.0,
            return_cm: (furthest - ahead[ahead.len() - 1]).max(0.0) * 100.0,
            v_back,
            settle_ms,
            ghost_move,
            rest_drift_cm,
        });
    }
    p.set("m6_stops", found.len() as f64);
    p.set("m6_over_cm", largest(found.iter().map(|s| s.over_cm)));
    p.set("m6_return_cm", largest(found.iter().map(|s| s.return_cm)));
    p.set("m6_v_back", largest(found.iter().map(|s| s.v_back)));
    p.set("m6_settle_ms", largest(found.iter().map(|s| s.settle_ms)));
    p.set(
        "m6_unsettled",
        if found.is_empty() {
            f64::NAN
        } else {
            found.iter().filter(|s| s.settle_ms.is_nan()).count() as f64
        },
    );
    let moves: Vec<f64> = found
        .iter()
        .map(|s| s.ghost_move)
        .filter(|m| m.is_finite())
        .collect();
    // a sum of no stops that settled is not a number, as the drift's largest is
    p.set(
        "m8_ghost_move",
        if moves.is_empty() {
            f64::NAN
        } else {
            moves.iter().sum()
        },
    );
    p.set(
        "m8_rest_drift_cm",
        largest(found.iter().map(|s| s.rest_drift_cm)),
    );
}

/// M7: each take-off of the source, a jump or an air jump, and the avatar's frames over its arc.
fn jumps_of(p: &mut Perception, track: &Track, observer: &[Sample], frames: &[Frame]) {
    let source = track.frames;
    let (take_offs, landings) = track.take_offs_and_landings();
    let (mut count, mut lags, mut dips, mut ratios) = (0u32, Vec::new(), Vec::new(), Vec::new());
    // where the avatar's climb passed half of the take-off before, on the playhead: the next one,
    // an air jump, is looked for after it, so a late avatar's rise from the ground jump is not
    // taken for the air jump's
    let mut risen_at = f64::NEG_INFINITY;
    for (n, a) in take_offs.iter().copied().enumerate() {
        let next = take_offs.get(n + 1).copied();
        let land = landings
            .iter()
            .copied()
            .find(|l| *l > a && next.is_none_or(|next| *l < next));
        let t_to = source[a].t;
        let mut t_end = next.map_or(f64::INFINITY, |next| source[next].t);
        if let Some(land) = land {
            t_end = t_end.min(source[land].t + APEX_AFTER);
        }
        let over: Vec<usize> = (0..frames.len())
            .filter(|i| (t_to..t_end).contains(&frames[*i].tau))
            .collect();
        let seen_near = frames.iter().any(|f| (f.tau - t_to).abs() <= JUMP_NEAR);
        if over.len() < 5 || !seen_near {
            continue;
        }
        count += 1;
        // the lag: when the avatar's climb, between two of its frames at their playheads' middle,
        // passes half the source's first climb
        let Some(after) = source.get(a + 1) else {
            continue;
        };
        let half = f64::from(climb(&source[a], after)) / 2.0;
        let from = (t_to - JUMP_NEAR).max(risen_at);
        let near: Vec<usize> = (0..frames.len())
            .filter(|i| (from..t_end.min(t_to + LAG_SEARCH)).contains(&frames[*i].tau))
            .collect();
        let rises: Vec<(f64, f64)> = near
            .windows(2)
            .filter(|w| w[1] == w[0] + 1)
            .map(|w| {
                let (i, j) = (w[0], w[1]);
                let rise = f64::from(climb(&observer[i], &observer[j])) - half;
                ((frames[i].tau + frames[j].tau) / 2.0, rise)
            })
            .collect();
        // the first rise past half; an avatar still climbing from the take-off before falls under
        // half before it. One already past half from the first pair, with no rise past half after
        // it, may have risen before the search: walk back to where it passed half, or to the
        // frame after its playhead skipped over the take-off. A climb that goes back to the take-off
        // before is that one's, not this one's. Never past half: the lag is at least the search.
        let risen = rise_past(&rises).or_else(|| {
            let past = rises.first().copied().filter(|(_, rise)| *rise > 0.0)?;
            let first = near.windows(2).find(|w| w[1] == w[0] + 1)?[0];
            risen_before(frames, observer, first, half, risen_at, t_to, past)
        });
        match risen {
            Some(risen) => {
                lags.push((risen - t_to) * 1000.0);
                risen_at = risen;
            }
            None => lags.push(LAG_SEARCH * 1000.0),
        }
        // the dip under a take-off from the ground: the avatar's lowest point near it under the
        // source's height there
        if source[a].grounded {
            let lowest = (0..frames.len())
                .filter(|i| (frames[*i].tau - t_to).abs() <= JUMP_NEAR)
                .map(|i| observer[i].pos.y)
                .reduce(f32::min);
            if let Some(lowest) = lowest {
                dips.push(f64::from(source[a].pos.y - lowest).max(0.0) * 100.0);
            }
        }
        // g_eff: a parabola through each side's height over the arc, short of its ends, both at
        // the avatar's frames, so the frame rate weighs both fits the same. The source's is over
        // the playheads, the avatar's over the observer's clock, on which it is seen: an arc played
        // at a rate r falls under r² of the source's gravity
        let air_jump = next.filter(|next| source[*next].t - t_to <= AIR_JUMP_WITHIN);
        // an air jump that holds the height before its launch ends the arc where it starts to: under
        // gravity no two steps in a row are level
        let holds = air_jump.and_then(|next| {
            (a + 1..next.saturating_sub(1)).find(|i| {
                let y = |i: usize| source[i].pos.y;
                y(*i) == y(i + 1) && y(*i) == y(i + 2)
            })
        });
        let arc_end = land
            .or(holds)
            .or(air_jump)
            .map_or(f64::NAN, |i| source[i].t);
        let (lo, hi) = (t_to + ARC_TRIM, arc_end - ARC_TRIM);
        if hi - lo >= 0.1 {
            let (own, seen): (Vec<(f64, f64)>, Vec<(f64, f64)>) = frames
                .iter()
                .zip(observer)
                .filter(|(f, _)| (lo..=hi).contains(&f.tau))
                .map(|(f, o)| {
                    let own = (f.tau, f64::from(track.at(f.tau).y));
                    (own, (f.t, f64::from(o.pos.y)))
                })
                .unzip();
            if seen.len() >= 6 {
                let (g_src, g_obs) = (-2.0 * parabola(&own), -2.0 * parabola(&seen));
                if g_src > 0.0 {
                    ratios.push(g_obs / g_src);
                }
            }
        }
    }
    let steps: Vec<f64> = frames.windows(2).map(|w| w[1].t - w[0].t).collect();
    let frame_ms = q(&steps, 50) * 1000.0;
    let lag_ms = largest(lags.iter().map(|lag: &f64| lag.abs()));
    p.set("m7_jumps", f64::from(count));
    p.set("m7_lag_ms", lag_ms);
    p.set("m7_lag_frames", lag_ms / frame_ms);
    p.set("m7_dip_cm", largest(dips));
    p.set(
        "m7_g_min",
        ratios.iter().copied().reduce(f64::min).unwrap_or(f64::NAN),
    );
    p.set("m7_g_max", largest(ratios));
    p.set("m7_frame_ms", frame_ms);
}

/// Where the avatar's climb passed `half` before frame `first`, on the playhead, its pair from
/// `first` already past it (`past`: that pair's middle and its climb over half). Walks back while
/// the climb stays past half; at a skip of the playhead, more than twice the frame's own time, the
/// frame after the skip; at the run's start, the earliest pair past half. `None` when it reaches
/// `risen_at`, where the take-off before rose, unless the playhead skipped there over the
/// take-off at `t_to`: the climb is that take-off's, and this one is never shown.
fn risen_before(
    frames: &[Frame],
    observer: &[Sample],
    first: usize,
    half: f64,
    risen_at: f64,
    t_to: f64,
    past: (f64, f64),
) -> Option<f64> {
    let mut later = past;
    for b in (1..=first).rev() {
        let a = b - 1;
        let skipped = frames[b].tau - frames[a].tau > 2.0 * (frames[b].t - frames[a].t);
        if frames[a].tau <= risen_at && !(skipped && frames[b].tau >= t_to) {
            return None;
        }
        if skipped {
            return Some(frames[b].tau);
        }
        let x = (frames[a].tau + frames[b].tau) / 2.0;
        let rise = f64::from(climb(&observer[a], &observer[b])) - half;
        if rise <= 0.0 {
            return Some(crossing(x, later.0, rise, later.1));
        }
        later = (x, rise);
    }
    Some(later.0)
}

/// M8's backward and freeze, and M9: the avatar's direction against the source's, its facing
/// over the source's turns and how far it cuts the path's corners.
fn direction(p: &mut Perception, track: &Track, observer: &[Sample], frames: &[Frame]) {
    let moving = |f: &Frame| f.steady() && f.vo.is_some();
    let back: Vec<bool> = frames
        .iter()
        .map(|f| {
            moving(f)
                && f.sp_s >= MOVING
                && f.vo
                    .is_some_and(|vo| vo.x * f.tangent.x + vo.z * f.tangent.z < -BACKWARD)
        })
        .collect();
    let backward = runs(&back).into_iter().filter(|(a, b)| b - a >= 2).count();
    let still: Vec<bool> = frames
        .iter()
        .map(|f| {
            moving(f) && f.sp_s >= FREEZE_SRC && f.vo.is_some_and(|vo| horizontal(vo) < FREEZE_OBS)
        })
        .collect();
    let freeze = runs(&still)
        .into_iter()
        .filter(|(a, b)| frames[b - 1].t - frames[a.saturating_sub(1)].t >= FREEZE_MIN - 1e-9)
        .count();
    p.set("m8_backward", backward as f64);
    p.set("m8_freeze", freeze as f64);

    let offs: Vec<f64> = frames
        .iter()
        .filter(|f| moving(f) && f.sp_s > HEADING_SPEED)
        .filter_map(|f| {
            let vo = f.vo?;
            (horizontal(vo) > HEADING_SPEED).then(|| wrap_deg(course_deg(vo) - course_deg(f.v_s)))
        })
        .collect();
    p.set(
        "m9_heading_pct",
        share_above(
            &offs.iter().map(|o| o.abs()).collect::<Vec<_>>(),
            HEADING_OFF,
        ),
    );

    let (overs, lags, turns) = facing_turns(track, observer, frames);
    p.set("m9_turns", turns as f64);
    p.set("m9_turn_over", largest(overs));
    p.set(
        "m9_turn_lag_ms",
        largest(lags.iter().map(|lag: &f64| lag.abs())),
    );

    let corners: Vec<f64> = frames
        .iter()
        .filter(|f| {
            f.steady()
                && track.events.iter().any(|e| {
                    e.kind == Kind::Turn && (e.from..=e.to + TURN_E_AFTER).contains(&f.tau)
                })
        })
        .map(|f| {
            let err = f.pos - track.at(f.tau);
            f64::from((err.x * f.tangent.z - err.z * f.tangent.x).abs()) * 100.0
        })
        .collect();
    p.set("m9_e_perp_p95", q(&corners, 95));
    p.set("m9_e_perp_max", largest(corners));
}

/// The source's facing turns (faster than [`TURN_RATE`] °/s for [`TURN_HOLD`] s): how far the
/// avatar's facing runs past each turn's end, beyond the source's own, and how late it crosses
/// the turn's middle, ms; and how many turns there are.
fn facing_turns(
    track: &Track,
    observer: &[Sample],
    frames: &[Frame],
) -> (Vec<f64>, Vec<f64>, usize) {
    let rate: Vec<f64> = track
        .ts
        .iter()
        .map(|t| (track.yaw_at(t + track.h) - track.yaw_at(t - track.h)) / (2.0 * track.h))
        .collect();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (a, b) in runs(&rate.iter().map(|r| r.abs() > TURN_RATE).collect::<Vec<_>>()) {
        let joins = merged.last().is_some_and(|last: &(usize, usize)| {
            (a - last.1) as f64 * GRID < TURN_HOLD && (rate[a] > 0.0) == (rate[last.0] > 0.0)
        });
        match merged.last_mut() {
            Some(last) if joins => last.1 = b,
            _ => merged.push((a, b)),
        }
    }
    let mut spans: Vec<(f64, f64)> = Vec::new();
    for (mut a, mut b) in merged {
        if (b - a) as f64 * GRID < TURN_HOLD {
            continue;
        }
        let sign = rate[a].signum();
        while a > 0 && sign * rate[a - 1] > TURN_TAIL {
            a -= 1;
        }
        while b < rate.len() && sign * rate[b] > TURN_TAIL {
            b += 1;
        }
        if spans.last().is_some_and(|last| track.ts[a] <= last.1) {
            continue;
        }
        spans.push((track.ts[a], track.ts[b - 1]));
    }
    let seen = unwrap_deg(observer.iter().map(|o| f64::from(o.yaw.to_degrees())));
    let (mut overs, mut lags, mut turns) = (Vec::new(), Vec::new(), 0);
    for (k, (ta, tb)) in spans.iter().copied().enumerate() {
        let next = spans.get(k + 1).map_or(f64::INFINITY, |s| s.0);
        let prev = k.checked_sub(1).map_or(f64::NEG_INFINITY, |k| spans[k].1);
        let (ys, ye) = (track.yaw_at(ta), track.yaw_at(tb));
        if (ye - ys).abs() < 1e-6 {
            continue;
        }
        let sign = (ye - ys).signum();
        let idx: Vec<usize> = (0..frames.len())
            .filter(|i| {
                ((ta - TURN_BEFORE).max(prev)..=(tb + TURN_AFTER).min(next))
                    .contains(&frames[*i].tau)
            })
            .collect();
        if idx.len() < 5 {
            continue;
        }
        turns += 1;
        let Some(k0) = idx.iter().copied().min_by(|a, b| {
            (frames[*a].tau - ta)
                .abs()
                .total_cmp(&(frames[*b].tau - ta).abs())
        }) else {
            continue;
        };
        let offset = 360.0 * ((track.yaw_at(frames[k0].tau) - seen[k0]) / 360.0).round();
        let po: Vec<f64> = idx.iter().map(|i| seen[*i] + offset).collect();
        let over = idx
            .iter()
            .zip(&po)
            .filter(|(i, _)| frames[**i].tau >= tb)
            .map(|(i, po)| {
                let own = (sign * (track.yaw_at(frames[*i].tau) - ye)).max(0.0);
                sign * (po - ye) - own
            })
            .reduce(f64::max);
        if let Some(over) = over {
            overs.push(over.max(0.0));
        }
        let mid = (ys + ye) / 2.0;
        let grid: Vec<f64> = track
            .ts
            .iter()
            .copied()
            .filter(|t| (ta..=tb).contains(t))
            .collect();
        let cs: Vec<f64> = grid
            .iter()
            .map(|t| sign * (track.yaw_at(*t) - mid))
            .collect();
        let co: Vec<f64> = po.iter().map(|po| sign * (po - mid)).collect();
        let crossed = cs
            .iter()
            .position(|c| *c >= 0.0)
            .filter(|i| *i > 0)
            .map(|i| crossing(grid[i - 1], grid[i], cs[i - 1], cs[i]));
        if let Some(crossed) = crossed {
            match co.iter().position(|c| *c >= 0.0) {
                Some(j) if j > 0 => {
                    let seen_crossed =
                        crossing(frames[idx[j - 1]].tau, frames[idx[j]].tau, co[j - 1], co[j]);
                    lags.push((seen_crossed - crossed) * 1000.0);
                }
                // past the middle from the first frame looked at
                Some(_) => {}
                // never past the middle within the turn's frames: the lag is at least their end
                None => lags.push(((tb + TURN_AFTER).min(next) - crossed) * 1000.0),
            }
        }
    }
    (overs, lags, turns)
}

/// M10: C3 r(t) over [`C3_SPAN`] where the source moves throughout with no hard reset. The
/// playhead's largest step and the hard resets are the cell's own measures (`metrics.rs`).
fn tempo(p: &mut Perception, frames: &[Frame]) {
    let times: Vec<f64> = frames.iter().map(|f| f.t).collect();
    let taus: Vec<f64> = frames.iter().map(|f| f.tau).collect();
    let bad: Vec<f64> = frames
        .iter()
        .filter(|f| f.sp_s < MOVING || f.hard_reset)
        .map(|f| f.t)
        .collect();
    let half = C3_SPAN / 2.0;
    let (first, last_t) = (times[0], times[times.len() - 1]);
    let rates: Vec<f64> = frames
        .iter()
        .filter(|f| {
            f.steady()
                && f.t - half >= first
                && f.t + half <= last_t
                && !bad.iter().any(|b| (f.t - half..=f.t + half).contains(b))
        })
        .map(|f| (interp(&times, &taus, f.t + half) - interp(&times, &taus, f.t - half)) / C3_SPAN)
        .collect();
    p.set("m10_c3_p1", q(&rates, 1));
    p.set("m10_c3_p99", q(&rates, 99));
}

/// M11: the sideways part of each side's speed, `|v| |sin(yaw − course)|`.
fn sideways(p: &mut Perception, track: &Track, observer: &[Sample], frames: &[Frame]) {
    let lateral = |v: Vec3, yaw: f32| {
        f64::from(horizontal(v))
            * (f64::from(yaw.to_degrees()) - course_deg(v))
                .to_radians()
                .sin()
                .abs()
    };
    let seen: Vec<f64> = frames
        .iter()
        .zip(observer)
        .filter(|(f, _)| f.steady())
        .filter_map(|(f, o)| {
            let vo = f.vo?;
            (horizontal(vo) >= MOVING).then(|| lateral(vo, o.yaw))
        })
        .collect();
    let own: Vec<f64> = track
        .frames
        .windows(2)
        .filter_map(|w| {
            let v = (w[1].pos - w[0].pos) / (w[1].t - w[0].t) as f32;
            (horizontal(v) >= MOVING).then(|| lateral(v, w[1].yaw))
        })
        .collect();
    p.set("m11_lat_obs_p95", q(&seen, 95));
    p.set("m11_lat_src_p95", q(&own, 95));
    p.set("m11_lat_obs_share", share_above(&seen, SLIP));
    p.set("m11_lat_src_share", share_above(&own, SLIP));
}

/// M13: the position's error at the playhead, across the ground and in height apart.
fn position(p: &mut Perception, track: &Track, frames: &[Frame]) {
    let error = |keep: &dyn Fn(&Frame) -> bool| -> (Vec<f64>, Vec<f64>) {
        frames
            .iter()
            .filter(|f| keep(f))
            .map(|f| {
                let err = f.pos - track.at(f.tau);
                (
                    f64::from(horizontal(err)) * 100.0,
                    f64::from(err.y.abs()) * 100.0,
                )
            })
            .unzip()
    };
    let (h, v) = error(&|f| f.steady());
    p.set("m13_h_p50", q(&h, 50));
    p.set("m13_h_p95", q(&h, 95));
    p.set("m13_v_p50", q(&v, 50));
    p.set("m13_v_p95", q(&v, 95));
    let (h, v) = error(&|f| f.start);
    p.set("m13_start_h_p95", q(&h, 95));
    p.set("m13_start_v_p95", q(&v, 95));
}

#[cfg(test)]
mod tests {
    use std::f64::consts::{PI, TAU};

    use super::*;
    use crate::{
        foreign_dynamics::PlaybackProbe,
        replication_sim::{
            metrics::{measure, measure_from},
            rig::Recording,
            Clip,
        },
    };

    /// The observer's lag behind the source in every test, seconds.
    const LAG: f64 = 0.1;

    fn sample(t: f64, pos: Vec3, yaw: f32) -> Sample {
        Sample {
            t,
            pos,
            yaw,
            selection: Some((Clip::Run, 0.0)),
            clip_speed: 1.0,
            t_play: None,
            playback: None,
            ground: None,
            grounded: pos.y <= 0.0,
            pair: None,
        }
    }

    /// Frames `fps` a second from `from` to `until`, each `at` its time.
    fn frames(fps: f64, from: f64, until: f64, at: impl Fn(f64) -> Sample) -> Vec<Sample> {
        (0..)
            .map(|i: u32| from + f64::from(i) / fps)
            .take_while(|t| *t <= until)
            .map(at)
            .collect()
    }

    /// A jog north at 6 m/s from 1 s to 4.5 s, standing before and after.
    fn jog(t: f64) -> Vec3 {
        Vec3::new(0.0, 0.0, -6.0 * (t.clamp(1.0, 4.5) - 1.0) as f32)
    }

    /// A walk north at 1.5 m/s from 1 s to 4.5 s.
    fn walk(t: f64) -> Vec3 {
        Vec3::new(0.0, 0.0, -1.5 * (t.clamp(1.0, 4.5) - 1.0) as f32)
    }

    /// A run north at 6 m/s from the first frame on.
    fn run(t: f64) -> Vec3 {
        Vec3::new(0.0, 0.0, -6.0 * t as f32)
    }

    /// A jump from standing at 1 s, 4 m/s up, landing at 1.8 s.
    fn jump(t: f64) -> Vec3 {
        let up = (t - 1.0).max(0.0);
        Vec3::new(0.0, (4.0 * up - 5.0 * up * up).max(0.0) as f32, 0.0)
    }

    /// The perception measures of an observer at 60 frames a second that shows `path` at each
    /// frame's playhead, `LAG` behind, moved by `off` of the playhead, against the source on
    /// `path` until `until`.
    fn perceived(path: fn(f64) -> Vec3, until: f64, off: impl Fn(f64) -> Vec3) -> Perception {
        perceived_with(path, until, |t| {
            let played = t - LAG;
            Sample {
                t_play: Some(played),
                ..sample(t, path(played) + off(played), 0.0)
            }
        })
    }

    /// [`perceived`], each observer frame from `seen` of its time.
    fn perceived_with(
        path: fn(f64) -> Vec3,
        until: f64,
        seen: impl Fn(f64) -> Sample,
    ) -> Perception {
        measure(&Recording {
            source: frames(60.0, 0.0, until, |t| sample(t, path(t), 0.0)),
            observer: frames(60.0, 0.2, until, seen),
            path_delay: 0.0,
        })
        .perception
    }

    fn exact(path: fn(f64) -> Vec3, until: f64) -> Perception {
        perceived(path, until, |_| Vec3::ZERO)
    }

    fn within(value: f64, low: f64, high: f64) -> bool {
        (low..=high).contains(&value)
    }

    /// M1, M2: a copy whose speed swings at 5 Hz shows velocity jumps on smooth motion, an episode
    /// past 0.4 m/s every swing; an exact copy shows none
    #[test]
    fn a_speed_that_swings_jumps_on_smooth_motion() {
        let swinging = perceived(jog, 5.5, |t| {
            Vec3::new(0.0, 0.0, -0.01 * (TAU * 5.0 * t).sin() as f32)
        });
        let p99 = swinging.get("m1_smooth_p99");
        assert!(within(p99, 0.45, 0.75), "{swinging:?}");
        assert!(swinging.get("m2_seen_per_s") > 5.0, "{swinging:?}");
        assert!(swinging.get("m1_smooth_share") > 50.0, "{swinging:?}");
        let copy = exact(jog, 5.5);
        assert!(copy.get("m1_smooth_p99") < 0.01, "{copy:?}");
        assert_eq!(copy.get("m2_strict_per_s"), 0.0, "{copy:?}");
        assert!(copy.get("m2_smooth_s") > 2.5, "{copy:?}");
    }

    /// M1: a pop in the avatar's first second counts in the start, one at the source's stop in
    /// the stop's window, and neither on smooth motion
    #[test]
    fn a_jump_counts_in_its_part_of_the_run() {
        let popped = perceived(jog, 5.5, |t| {
            let pops = f32::from(u8::from(t >= 0.7)) + f32::from(u8::from(t >= 4.5));
            Vec3::X * 0.3 * pops
        });
        assert!(popped.get("m1_start_max") > 1.0, "{popped:?}");
        assert!(popped.get("m1_event_stop_p99") > 1.0, "{popped:?}");
        assert!(popped.get("m1_events_max") > 1.0, "{popped:?}");
        assert!(popped.get("m1_smooth_max") < 0.01, "{popped:?}");
    }

    /// M1: what arrives stalls for 0.6 s while the source moves, and the pop when it resumes
    /// counts in the gap's window, not on smooth motion
    #[test]
    fn a_gap_in_what_arrives_is_an_event() {
        let p = perceived_with(jog, 5.5, |t| {
            let played = t - LAG;
            let newest = if (1.9..2.5).contains(&played) {
                1.9
            } else {
                (played / 0.1).floor() * 0.1
            };
            let pop = if played >= 2.5 {
                Vec3::X * 0.3
            } else {
                Vec3::ZERO
            };
            Sample {
                t_play: Some(played),
                playback: Some(PlaybackProbe {
                    target_delay: LAG,
                    t_play: Some(100.0 + played),
                    rate: Some(1.0),
                    hard_reset: false,
                    extrapolating: Some(false),
                    correction: Some(0.0),
                    buffered: 0,
                    interval: None,
                    newest_server_secs: Some(100.0 + newest),
                }),
                ..sample(t, jog(played) + pop, 0.0)
            }
        });
        assert!(p.get("m1_event_gap_p99") > 1.0, "{p:?}");
        assert!(p.get("m1_smooth_max") < 0.01, "{p:?}");
    }

    /// M3: a speed that pulses 5 % either way at 10 Hz is a modulation of about 9.5 % with its
    /// power at 10 Hz, which the velocity jump over a tenth of a second, one period, misses
    #[test]
    fn a_pulse_at_ten_hertz_is_a_modulation_of_speed() {
        let amplitude = 0.3 / (TAU * 10.0);
        let pulsing = perceived(jog, 5.5, |t| {
            Vec3::new(0.0, 0.0, -(amplitude * (TAU * 10.0 * t).sin()) as f32)
        });
        assert!(pulsing.get("m3_windows") >= 2.0, "{pulsing:?}");
        assert!(within(pulsing.get("m3_mod_p50"), 8.0, 11.0), "{pulsing:?}");
        assert!(pulsing.get("m3_pulse_share") > 80.0, "{pulsing:?}");
        assert!(pulsing.get("m1_smooth_p99") < 0.05, "{pulsing:?}");
        let copy = exact(jog, 5.5);
        assert!(copy.get("m3_mod_max") < 0.5, "{copy:?}");
    }

    /// M4: a step of speed of 0.5 m/s is a perceived error of 0.5 m/s once the eye's low-pass
    /// settles
    #[test]
    fn a_step_of_speed_is_perceived_whole() {
        let stepped = perceived(run, 4.0, |t| {
            Vec3::new(0.0, 0.0, -0.5 * (t - 2.5).max(0.0) as f32)
        });
        assert!(within(stepped.get("m4_max"), 0.45, 0.55), "{stepped:?}");
        assert!(stepped.get("m4_rms") > 0.1, "{stepped:?}");
        let copy = exact(run, 4.0);
        assert!(copy.get("m4_max") < 0.02, "{copy:?}");
    }

    /// M4: an exact copy perceives no error of speed at any frame rate, its frames off the
    /// source's by any phase: at 30 frames a second, a frame across the jog's stop moves at half
    /// the jog, as the source drawn at the same frames does
    #[test]
    fn an_exact_copy_perceives_no_error_of_speed_at_any_frame_rate() {
        for (fps, phase) in [(30.0, 0.5), (30.0, 0.25), (144.0, 0.5)] {
            let copy = exact_at(jog, 5.5, fps, phase);
            assert!(
                copy.get("m4_max") < 0.01,
                "{fps} fps, phase {phase}: {copy:?}"
            );
        }
    }

    /// The perception measures of an observer `fps` frames a second, its first frame `phase` of a
    /// frame past 0.2 s, that shows the source on `path` exactly, `LAG` behind: between the
    /// source's frames as the rig's receivers draw them.
    fn exact_at(path: fn(f64) -> Vec3, until: f64, fps: f64, phase: f64) -> Perception {
        let source = frames(60.0, 0.0, until, |t| sample(t, path(t), 0.0));
        let observer = frames(fps, 0.2 + phase / fps, until, |t| Sample {
            t_play: Some(t - LAG),
            ..sample(t, source_pos(&source, t - LAG), 0.0)
        });
        measure(&Recording {
            source,
            observer,
            path_delay: 0.0,
        })
        .perception
    }

    /// M5: pairs drawn on smooth motion, every other one stepped 0.3 m/s and 50 ms longer than
    /// the state interval: half of them broken, their steps 0.3 m/s, the breaks all on the longer
    /// pairs
    #[test]
    fn the_pairs_on_smooth_motion_are_counted() {
        let mut bounds = vec![0.0];
        while bounds[bounds.len() - 1] < 5.0 {
            let k = bounds.len();
            let last = bounds[k - 1];
            bounds.push(last + if k % 2 == 0 { 0.15 } else { 0.1 });
        }
        let pair_at = |played: f64| {
            let i = bounds.partition_point(|b| *b <= played).saturating_sub(1);
            let stepped = i % 2 == 1;
            DrawnPair {
                from: bounds[i],
                to: bounds[i + 1],
                drawn: Some(if stepped {
                    Drawn::Stepped
                } else {
                    Drawn::Cubic
                }),
                step: if stepped { 0.3 } else { 0.0 },
                left: if stepped { 0.05 } else { 0.0 },
            }
        };
        let p = perceived_with(run, 4.0, |t| {
            let played = t - LAG;
            Sample {
                t_play: Some(played),
                pair: Some(pair_at(played)),
                ..sample(t, run(played), 0.0)
            }
        });
        assert!(p.get("m5_smooth_pairs") >= 10.0, "{p:?}");
        assert!(within(p.get("m5_rejected_pct"), 40.0, 60.0), "{p:?}");
        assert_eq!(p.get("m5_line_pct"), 0.0, "{p:?}");
        assert!((p.get("m5_step_p95") - 0.3).abs() < 1e-3, "{p:?}");
        assert!((p.get("m5_left_p95") - 0.05).abs() < 1e-3, "{p:?}");
        assert_eq!(p.get("m5_clamped_pct"), 0.0, "{p:?}");
        assert!(p.get("m5_jitter_corr") > 0.99, "{p:?}");
    }

    /// M6: a copy that runs 10 cm past the stop and comes back over 0.2 s overshoots and returns
    /// 10 cm at 0.5 m/s; an exact copy does neither
    #[test]
    fn a_stop_overshot_and_returned_shows() {
        let overshot = perceived(jog, 6.0, |t| {
            let past = if (4.5..4.6).contains(&t) {
                t - 4.5
            } else if (4.6..4.8).contains(&t) {
                0.1 - 0.5 * (t - 4.6)
            } else {
                0.0
            };
            Vec3::new(0.0, 0.0, -past as f32)
        });
        assert_eq!(overshot.get("m6_stops"), 1.0, "{overshot:?}");
        assert!(
            within(overshot.get("m6_over_cm"), 9.0, 11.0),
            "{overshot:?}"
        );
        assert!(
            within(overshot.get("m6_return_cm"), 9.0, 11.0),
            "{overshot:?}"
        );
        assert!(
            within(overshot.get("m6_v_back"), 0.45, 0.55),
            "{overshot:?}"
        );
        assert!(overshot.get("m6_settle_ms").is_finite(), "{overshot:?}");
        assert_eq!(overshot.get("m6_unsettled"), 0.0, "{overshot:?}");
        let copy = exact(jog, 6.0);
        assert!(copy.get("m6_over_cm") < 0.5, "{copy:?}");
        assert!(copy.get("m6_return_cm") < 0.5, "{copy:?}");
        assert!(copy.get("m6_v_back") < 0.05, "{copy:?}");
    }

    /// M7: a take-off shown 50 ms late lags by 50 ms; one that sinks 5 cm first dips 5 cm; one
    /// under half the source's gravity has a g_eff ratio of 0.5. An exact copy lags less than a
    /// frame, dips nothing and falls as the source does.
    #[test]
    fn a_take_off_shows_its_lag_dip_and_gravity() {
        let copy = exact(jump, 3.0);
        assert_eq!(copy.get("m7_jumps"), 1.0, "{copy:?}");
        assert!(copy.get("m7_lag_frames") <= 1.0, "{copy:?}");
        assert!(copy.get("m7_dip_cm") < 0.1, "{copy:?}");
        assert!(within(copy.get("m7_g_min"), 0.98, 1.02), "{copy:?}");
        assert!(within(copy.get("m7_g_max"), 0.98, 1.02), "{copy:?}");
        let late = perceived(jump, 3.0, |t| jump(t - 0.05) - jump(t));
        let lag = late.get("m7_lag_ms") - copy.get("m7_lag_ms");
        assert!(within(lag, 40.0, 60.0), "{late:?}");
        assert!(late.get("m7_lag_frames") > 2.0, "{late:?}");
        let dipped = perceived(jump, 3.0, |t| {
            if (0.95..1.0).contains(&t) {
                Vec3::NEG_Y * 0.05
            } else {
                Vec3::ZERO
            }
        });
        assert!(within(dipped.get("m7_dip_cm"), 4.5, 5.5), "{dipped:?}");
        let moon = perceived(jump, 3.0, |t| {
            let up = (t - 1.0).max(0.0);
            Vec3::Y * (4.0 * up - 2.5 * up * up).max(0.0) as f32 - jump(t)
        });
        assert!(within(moon.get("m7_g_min"), 0.45, 0.55), "{moon:?}");
        // a take-off the avatar never shows lags by the whole search, not by nothing
        let grounded = perceived(jump, 3.0, jump_reversed);
        assert_eq!(grounded.get("m7_jumps"), 1.0, "{grounded:?}");
        assert!(
            grounded.get("m7_lag_ms") >= LAG_SEARCH * 1000.0,
            "{grounded:?}"
        );
    }

    /// [`jump`] with an air jump on its way down at 1.6 s, 0.6 m up: it holds the height for 0.2 s,
    /// then launches at 5 m/s, landing at 2.91 s.
    fn hovering_jump(t: f64) -> Vec3 {
        let up = t - 1.8;
        let y = if t < 1.6 {
            return jump(t);
        } else if up < 0.0 {
            0.6
        } else {
            (0.6 + 5.0 * up - 5.0 * up * up).max(0.0)
        };
        Vec3::Y * y as f32
    }

    /// M7: an air jump that holds the height before it launches is no landing and no take-off from
    /// the ground: only the ground's take-off has a dip, the first jump's arc ends where the hold
    /// starts, and the one landing is the last
    #[test]
    fn an_air_jump_that_holds_its_height_lands_once() {
        let source = frames(60.0, 0.0, 4.0, |t| sample(t, hovering_jump(t), 0.0));
        let track = Track::new(&source, &[]);
        let (take_offs, landings) = track.take_offs_and_landings();
        let near = |at: &[usize], want: &[f64]| {
            assert_eq!(at.len(), want.len(), "{at:?}");
            for (i, want) in at.iter().zip(want) {
                assert!((source[*i].t - want).abs() < 0.02, "{}", source[*i].t);
            }
        };
        near(&take_offs, &[1.0, 1.8]);
        near(&landings, &[2.91]);

        let copy = exact(hovering_jump, 4.0);
        assert_eq!(copy.get("m7_jumps"), 2.0, "{copy:?}");
        assert!(within(copy.get("m7_g_min"), 0.98, 1.02), "{copy:?}");
        assert!(within(copy.get("m7_g_max"), 0.98, 1.02), "{copy:?}");
        let sunk = |from: f64, to: f64| {
            perceived(hovering_jump, 4.0, move |t| {
                if (from..to).contains(&t) {
                    Vec3::NEG_Y * 0.05
                } else {
                    Vec3::ZERO
                }
            })
            .get("m7_dip_cm")
        };
        assert!(sunk(1.7, 1.8) < 0.1, "under the air jump");
        assert!(within(sunk(0.95, 1.0), 4.5, 5.5), "under the jump");
    }

    /// What holds [`jump`] on the ground.
    fn jump_reversed(t: f64) -> Vec3 {
        -jump(t)
    }

    /// A jump from standing that lands 1 ms past a frame of the source, so its last step down
    /// before the ground is 4 mm.
    fn late_landing(t: f64) -> Vec3 {
        jump(t - 0.001)
    }

    /// M7: a landing whose last step down is short still ends the arc, so an exact copy's g_eff
    /// is the source's; and the measured frames see only a take-off near them
    #[test]
    fn a_landing_after_a_short_step_ends_the_arc() {
        let copy = exact(late_landing, 3.0);
        assert!(within(copy.get("m7_g_min"), 0.95, 1.05), "{copy:?}");
        let later = measure_from(
            &Recording {
                source: frames(60.0, 0.0, 6.0, |t| sample(t, late_landing(t), 0.0)),
                observer: frames(60.0, 0.2, 6.0, |t| Sample {
                    t_play: Some(t - LAG),
                    ..sample(t, late_landing(t - LAG), 0.0)
                }),
                path_delay: 0.0,
            },
            3.0,
        )
        .perception;
        assert_eq!(later.get("m7_jumps"), 0.0, "{later:?}");
        assert!(later.get("m7_lag_ms").is_nan(), "{later:?}");
    }

    /// A jump from standing at 1 s that rises at 8 m/s against 40 m/s² to 0.8 m at 1.2 s and
    /// falls from there under 10 m/s², landing at 1.6 s: no one parabola.
    fn steep_jump(t: f64) -> Vec3 {
        let up = (t - 1.0).max(0.0);
        let y = if up < 0.2 {
            8.0 * up - 20.0 * up * up
        } else {
            0.8 - 5.0 * (up - 0.2) * (up - 0.2)
        };
        Vec3::Y * y.max(0.0) as f32
    }

    /// M7: an exact copy's g_eff is the source's however its frames fall over the arc: here 144
    /// a second over the rise and 30 over the fall, which weigh one parabola through the arc
    /// towards the rise
    #[test]
    fn an_exact_copy_falls_as_the_source_at_any_frame_rate() {
        let source = frames(60.0, 0.0, 3.0, |t| sample(t, steep_jump(t), 0.0));
        let copy = |t: f64| Sample {
            t_play: Some(t - LAG),
            ..sample(t, source_pos(&source, t - LAG), 0.0)
        };
        let observer: Vec<Sample> = frames(144.0, 0.2, 1.3, copy)
            .into_iter()
            .chain(frames(30.0, 1.3 + 1.0 / 30.0, 3.0, copy))
            .collect();
        let p = measure(&Recording {
            source,
            observer,
            path_delay: 0.0,
        })
        .perception;
        assert_eq!(p.get("m7_jumps"), 1.0, "{p:?}");
        assert!(within(p.get("m7_g_min"), 0.99, 1.01), "{p:?}");
        assert!(within(p.get("m7_g_max"), 0.99, 1.01), "{p:?}");
    }

    /// M7: a jump the playhead plays at a rate of 0.85 is seen to fall under 0.85² of the source's
    /// gravity, at any frame rate, though each frame shows the source exactly at its playhead
    #[test]
    fn a_jump_played_slower_falls_slower() {
        for fps in [30.0, 60.0, 144.0] {
            let source = frames(60.0, 0.0, 3.0, |t| sample(t, jump(t), 0.0));
            let observer = frames(fps, 0.2, 3.0, |t| {
                let played = 0.85 * t;
                Sample {
                    t_play: Some(played),
                    ..sample(t, source_pos(&source, played), 0.0)
                }
            });
            let p = measure(&Recording {
                source,
                observer,
                path_delay: 0.0,
            })
            .perception;
            assert_eq!(p.get("m7_jumps"), 1.0, "{fps} fps: {p:?}");
            for key in ["m7_g_min", "m7_g_max"] {
                assert!(within(p.get(key), 0.71, 0.735), "{fps} fps: {p:?}");
            }
        }
    }

    /// A jump from standing at 1 s, 4 m/s up under 10 m/s², and an air jump `late` past 1.25 s
    /// that climbs at 4 m/s again from where the first one has got to.
    fn air_jump_late(t: f64, late: f64) -> Vec3 {
        let first = |t: f64| {
            let up = (t - 1.0).max(0.0);
            4.0 * up - 5.0 * up * up
        };
        let at = 1.25 + late;
        let y = if t < at {
            first(t)
        } else {
            let up = t - at;
            first(at) + 4.0 * up - 5.0 * up * up
        };
        Vec3::Y * y.max(0.0) as f32
    }

    fn air_jump(t: f64) -> Vec3 {
        air_jump_late(t, 0.0)
    }

    /// M7: an air jump shown 80 ms late lags by about 80 ms, though the avatar is still climbing
    /// past half the air jump's climb from its jump when the search starts; an exact copy lags by
    /// less than a frame at both take-offs
    #[test]
    fn a_late_air_jump_lags() {
        let copy = exact(air_jump, 3.0);
        assert_eq!(copy.get("m7_jumps"), 2.0, "{copy:?}");
        assert!(copy.get("m7_lag_frames") <= 1.0, "{copy:?}");
        let late = perceived(air_jump, 3.0, |t| air_jump_late(t, 0.08) - air_jump(t));
        assert_eq!(late.get("m7_jumps"), 2.0, "{late:?}");
        assert!(within(late.get("m7_lag_ms"), 70.0, 90.0), "{late:?}");
    }

    /// M7: an air jump the avatar never shows lags by the whole search, though the avatar, its
    /// jump shown 100 ms late, is still climbing past half the air jump's climb when the search
    /// starts: that rise is the jump's, not the air jump's
    #[test]
    fn an_air_jump_never_shown_lags_by_the_search() {
        let jump_only = perceived(air_jump, 3.0, |t| jump(t - 0.1) - air_jump(t));
        assert_eq!(jump_only.get("m7_jumps"), 2.0, "{jump_only:?}");
        assert!(
            jump_only.get("m7_lag_ms") >= LAG_SEARCH * 1000.0,
            "{jump_only:?}"
        );
    }

    /// M7: a take-off the avatar shows before the search starts still lags by how early it is,
    /// and one its playhead skips over lags to the frame after the skip, not by the whole search
    #[test]
    fn a_take_off_already_risen_lags_by_when_it_rose() {
        let early = perceived(jump, 3.0, |t| jump(t + 0.16) - jump(t));
        assert_eq!(early.get("m7_jumps"), 1.0, "{early:?}");
        assert!(within(early.get("m7_lag_ms"), 150.0, 175.0), "{early:?}");
        // the playhead held at 0.8 s and back on time at 1.05 s, past the take-off at 1 s
        let skipped = perceived_with(jump, 3.0, |t| {
            let on_time = t - LAG;
            let played = if (0.8..1.05).contains(&on_time) {
                0.8
            } else {
                on_time
            };
            Sample {
                t_play: Some(played),
                ..sample(t, jump(played), 0.0)
            }
        });
        assert_eq!(skipped.get("m7_jumps"), 1.0, "{skipped:?}");
        assert!(within(skipped.get("m7_lag_ms"), 40.0, 70.0), "{skipped:?}");
    }

    /// M8: a walk that steps back 10 cm over 50 ms goes backward once; a jog held still for
    /// 150 ms freezes once; a stopped avatar that slides 4 cm aside at 0.2 m/s moves as a ghost
    /// and drifts 4 cm. An exact copy does none of these.
    #[test]
    fn backward_steps_freezes_and_ghost_moves_count() {
        let stepped_back = perceived(walk, 5.5, |t| {
            Vec3::Z * (2.0 * (t.clamp(2.0, 2.05) - 2.0)) as f32
        });
        assert_eq!(stepped_back.get("m8_backward"), 1.0, "{stepped_back:?}");
        assert_eq!(exact(walk, 5.5).get("m8_backward"), 0.0);
        let frozen = perceived(jog, 5.5, |t| {
            if (2.0..2.15).contains(&t) {
                jog(2.0) - jog(t)
            } else {
                Vec3::ZERO
            }
        });
        assert_eq!(frozen.get("m8_freeze"), 1.0, "{frozen:?}");
        assert_eq!(frozen.get("m8_backward"), 0.0, "{frozen:?}");
        let slid = perceived(jog, 6.0, |t| {
            Vec3::X * (0.2 * (t.clamp(4.8, 5.0) - 4.8)) as f32
        });
        assert_eq!(slid.get("m8_ghost_move"), 1.0, "{slid:?}");
        assert!(within(slid.get("m8_rest_drift_cm"), 3.9, 4.1), "{slid:?}");
        let copy = exact(jog, 6.0);
        assert_eq!(copy.get("m8_freeze"), 0.0, "{copy:?}");
        assert_eq!(copy.get("m8_ghost_move"), 0.0, "{copy:?}");
        assert!(copy.get("m8_rest_drift_cm") < 0.01, "{copy:?}");
    }

    /// M9: a copy that runs 60° off the source's course heads off on every moving frame
    #[test]
    fn a_copy_off_course_heads_off() {
        let (sin, cos) = 60f32.to_radians().sin_cos();
        let off_course = perceived(jog, 5.5, |t| {
            let d = jog(t);
            Vec3::new(d.z * sin, 0.0, d.z * cos) - d
        });
        assert!(off_course.get("m9_heading_pct") > 95.0, "{off_course:?}");
        assert_eq!(exact(jog, 5.5).get("m9_heading_pct"), 0.0);
    }

    /// The source standing, turning a quarter turn at 10 rad/s from 2 s.
    fn quarter_turn(t: f64) -> f32 {
        ((t - 2.0).clamp(0.0, PI / 20.0) * 10.0) as f32
    }

    /// M9: a copy whose facing runs 10° past a turn's end and back runs over by 10°; an exact copy
    /// does not
    #[test]
    fn a_facing_that_runs_past_a_turn_shows() {
        let turned = |over: f64| {
            let end = 2.0 + PI / 20.0;
            measure(&Recording {
                source: frames(60.0, 0.0, 4.0, |t| sample(t, Vec3::ZERO, quarter_turn(t))),
                observer: frames(60.0, 0.2, 4.0, |t| {
                    let played = t - LAG;
                    let after = played - end;
                    let bump = if (0.0..0.05).contains(&after) {
                        after / 0.05
                    } else if (0.05..0.2).contains(&after) {
                        1.0 - (after - 0.05) / 0.15
                    } else {
                        0.0
                    };
                    let yaw = quarter_turn(played) + (over * bump).to_radians() as f32;
                    Sample {
                        t_play: Some(played),
                        ..sample(t, Vec3::ZERO, yaw)
                    }
                }),
                path_delay: 0.0,
            })
            .perception
        };
        let over = turned(10.0);
        assert_eq!(over.get("m9_turns"), 1.0, "{over:?}");
        assert!(within(over.get("m9_turn_over"), 8.0, 10.5), "{over:?}");
        let copy = turned(0.0);
        assert!(copy.get("m9_turn_over") < 0.5, "{copy:?}");
        assert!(copy.get("m9_turn_lag_ms").abs() < 20.0, "{copy:?}");
        // a turn the avatar never shows lags by at least the turn's frames, not by nothing
        let unturned = measure(&Recording {
            source: frames(60.0, 0.0, 4.0, |t| sample(t, Vec3::ZERO, quarter_turn(t))),
            observer: frames(60.0, 0.2, 4.0, |t| Sample {
                t_play: Some(t - LAG),
                ..sample(t, Vec3::ZERO, 0.0)
            }),
            path_delay: 0.0,
        })
        .perception;
        assert_eq!(unturned.get("m9_turns"), 1.0, "{unturned:?}");
        assert!(
            unturned.get("m9_turn_lag_ms") >= TURN_AFTER * 1000.0,
            "{unturned:?}"
        );
    }

    /// M10: a playhead that plays at rate 1.1 has C3 r(t) of 1.1; one that keeps its lag, 1
    #[test]
    fn a_playhead_faster_than_the_source_shows_in_c3() {
        let p = perceived_with(jog, 5.5, |t| {
            let played = t - 0.5 + 0.1 * (t - 1.5).clamp(0.0, 3.0);
            Sample {
                t_play: Some(played),
                ..sample(t, jog(played), 0.0)
            }
        });
        assert!(within(p.get("m10_c3_p99"), 1.08, 1.12), "{p:?}");
        let copy = exact(jog, 5.5);
        assert!(within(copy.get("m10_c3_p1"), 0.99, 1.01), "{copy:?}");
        assert!(within(copy.get("m10_c3_p99"), 0.99, 1.01), "{copy:?}");
    }

    /// M11: a copy facing 30° off its course moves sideways at half its speed
    #[test]
    fn a_copy_facing_off_its_course_moves_sideways() {
        let p = perceived_with(jog, 5.5, |t| {
            let played = t - LAG;
            Sample {
                t_play: Some(played),
                ..sample(t, jog(played), 30f32.to_radians())
            }
        });
        assert!(within(p.get("m11_lat_obs_p95"), 2.9, 3.1), "{p:?}");
        assert!(p.get("m11_lat_src_p95") < 0.01, "{p:?}");
        assert!(p.get("m11_lat_obs_share") > 90.0, "{p:?}");
    }

    /// A run north whose speed swings gently, 6 ± 0.25 m/s every 2 s: smooth motion throughout.
    fn swaying(t: f64) -> Vec3 {
        Vec3::new(
            0.0,
            0.0,
            -(6.0 * t + 0.25 / PI * (1.0 - (PI * t).cos())) as f32,
        )
    }

    /// M12: a copy shaken a centimetre from frame to frame is less smooth than the source
    #[test]
    fn a_shaken_copy_is_less_smooth() {
        let shaken = perceived(swaying, 4.0, |t| {
            let noise = ((t * 1000.0).round() * 12.9898).sin() * 43758.5453;
            Vec3::Z * (0.01 * (noise - noise.floor() - 0.5)) as f32
        });
        let (src, obs) = (shaken.get("m12_ldlj_src"), shaken.get("m12_ldlj_obs"));
        assert!(obs < src - 2.0, "{shaken:?}");
        assert!(shaken.get("m12_sparc_obs").is_finite(), "{shaken:?}");
        let copy = exact(swaying, 4.0);
        assert!(
            copy.get("m12_ldlj_obs") > copy.get("m12_ldlj_src") - 1.0,
            "{copy:?}"
        );
    }

    /// M13: a copy 3 cm aside and 5 cm up is off by 3 cm across the ground and 5 cm in height
    #[test]
    fn the_position_error_is_split_across_and_up() {
        let p = perceived(jog, 5.5, |_| Vec3::new(0.03, 0.05, 0.0));
        assert!(within(p.get("m13_h_p95"), 2.9, 3.1), "{p:?}");
        assert!(within(p.get("m13_v_p95"), 4.9, 5.1), "{p:?}");
        let copy = exact(jog, 5.5);
        assert!(
            copy.get("m13_h_p95") < 0.01 && copy.get("m13_v_p95") < 0.01,
            "{copy:?}"
        );
    }

    /// The worst of two runs takes each measure's worse, and a measure one run has nothing of
    /// from the other
    #[test]
    fn the_worst_of_two_runs_keeps_each_worse_measure() {
        let a = Perception::from_values(&[("m1_smooth_p99", 0.2), ("m7_g_min", 0.9)]);
        let b = Perception::from_values(&[
            ("m1_smooth_p99", 0.3),
            ("m7_g_min", 1.0),
            ("m6_over_cm", 4.0),
        ]);
        let w = a.worst(&b);
        assert_eq!(w.get("m1_smooth_p99"), 0.3);
        assert_eq!(w.get("m7_g_min"), 0.9);
        assert_eq!(w.get("m6_over_cm"), 4.0);
        assert!(w.get("m4_max").is_nan());
        assert!(w.report().contains("m1_smooth_p99=0.30 "), "{}", w.report());
    }
}
