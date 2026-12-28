use bevy::math::{DVec3, Vec3};

use super::{
    buffer::{Point, SampleBuffer, NOMINAL_INTERVAL_SECS, REST_POSITION, REST_SPEED},
    delay::PlayheadStep,
    wrap_angle,
};

/// A velocity change larger than this between two samples is an edge (a stop, a turn round, a
/// take-off, a landing, a jump impulse) rather than acceleration the cubic can follow, m/s: across
/// the ground of the whole horizontal velocity, so a stop or a turn reads the same in any
/// direction, and in height apart, only off the air ([`EdgeMode::OneSidedHermite`] reads it on
/// each axis, the air's height included). Gravity changes the vertical velocity by 2 m/s over a
/// 100 ms pair and more across a loss, and the cubic through the sent velocities draws its arc.
const EDGE_SPEED_CHANGE: f32 = 3.0;
/// A pair across a pause or a loss is drawn from its velocities only while their trapezoid,
/// `Δs·(v0 + v1)/2`, lands within this much of its end, m, plus [`HOLE_MISMATCH_SHARE`] of the
/// longer of the two. Further off, the sender stopped, turned or started again in the silence,
/// and the cubic through the velocities would loop.
const HOLE_MISMATCH: f32 = 0.1;
const HOLE_MISMATCH_SHARE: f32 = 0.25;
/// Past the newest sample the avatar keeps its velocity for half this, then slows to a halt over
/// the other half as a time constant: it never goes further than `v·0.2 s`, 200 ms of travel.
/// Braking and a rise only shorten that, and so does what the avatar's capsule runs into on the
/// way ([`RunOn`]).
const EXTRAPOLATE_REACH_SECS: f64 = 0.2;
/// Rate of the critically damped spring a correction offset settles on, 1/s. From rest an offset
/// falls to 53% of itself in 0.1 s and to 5% in 0.3 s, and moves at most 5.8 times its size a
/// second, 63 ms after the correction. Doubled while the path is at rest: 5% in 0.15 s, at most
/// 11.6 times its size a second.
const OFFSET_RATE: f64 = 15.8;
/// A body is braking when the newest pair lost more than this much speed, m/s. A
/// smaller loss is a turn's slowdown or a sent speed's rounding.
const BRAKING_SPEED_LOSS: f32 = 0.5;
/// A braking pair's deceleration points back along the course within 30°, as the cosine: a turn
/// also loses speed while the velocity swings round, but keeps moving.
const BRAKING_CONE_COS: f32 = 0.866_025_4;
/// A correction past this, m, snaps when neither the avatar where it is drawn nor where its path
/// is lies in the camera's view: nobody sees it jump, and running there would show it late. Only
/// a correction this large is checked, in the frame it happens.
const OFFSET_UNSEEN_SNAP: f64 = 4.0;
/// A correction past this snaps even in view, m: at a catch-up's pace, running 100 m takes most of
/// a minute or longer, during which the avatar shows somewhere its sender left long ago. A nearer
/// one in view is run over.
const OFFSET_SNAP: f64 = 100.0;
/// An offset closes no faster than this many times the path's speed ([`PathSpeeds`]).
const CLOSING_SHARE: f64 = 0.7;
/// The cap on both the closing speed and the drawn speed for a path that stands, m/s: a multiple of
/// a speed under [`REST_SPEED`] would never reach it. 5 m/s is a jog, a pace a standing avatar
/// plausibly covers ground at.
const CLOSING_FLOOR: f64 = 5.0;
/// The avatar is drawn no faster across the ground than this many times its path's speed there
/// ([`PathSpeeds`]), path and offset together: a walk caught up at that pace still reads as the
/// sender's walk hurried, while a faster one reads as a different motion.
const DRAWN_CATCH_UP: f64 = 1.3;
/// The shortest pair whose chord is read as the path's speed, seconds: longer than one of the
/// server's 50 ms ticks, and shorter than the sender's regular 100 ms even when the sender's frames
/// shift a state. While an uplink queue drains, the server keeps the newest state of each of its
/// ticks, so a pair one tick long can cover several of the sender's.
const CHORD_PAIR_MIN_SECS: f64 = 0.06;
/// An avatar ahead of its path halts only while the velocity its sender sent brings the path to it
/// within this, seconds ([`reach_ahead`]): a paused uplink released at once takes less. An avatar
/// that would wait longer, its legs walking on the spot, is drawn back to its path instead.
const HALT_MAX_SECS: f64 = 0.5;
/// While an offset may close at its cap, its spring is stepped at least this often a second.
const CAPPED_STEPS_PER_SEC: f64 = 480.0;
/// The longest a frame settles the offsets, seconds: a longer one (a hidden tab, a dragged window)
/// settles this long, as its capped steps would otherwise run by the hundred thousand. What is left
/// of an offset closes over the next frames.
const SETTLE_MAX_SECS: f64 = 0.5;
/// An offset below this is dropped, m.
const OFFSET_NEGLIGIBLE: f64 = 1e-6;
/// Fritsch–Carlson: a cubic segment is monotone when its end slopes, as multiples of the
/// chord's, lie within this radius.
const MONOTONE_RADIUS_SQ: f64 = 9.0;
/// Fritsch–Carlson: a cubic segment is also monotone when each end slope, as a multiple of the
/// chord's, lies within `[0, 3]`.
const MONOTONE_SIDE: f64 = 3.0;
/// A chord shorter than this is flat for the monotone clamp, m or radians.
const FLAT_CHORD: f64 = 1e-6;

/// How the pose is drawn from the path and how its corrections close: the shipped values are the
/// constants above, and the remote playback settings change them at run time for every remote
/// avatar at once.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Shaping {
    pub(crate) edge: EdgeMode,
    /// Corrections settle on the springs; without, each one snaps.
    pub(crate) spring: bool,
    /// Past the newest point the path runs on ([`extrapolate`]); without, it holds there.
    pub(crate) extrapolate: bool,
    /// How long past the newest point the path runs on, seconds ([`EXTRAPOLATE_REACH_SECS`]):
    /// the first half at the newest velocity, the second fading it out.
    pub(crate) reach: f64,
    /// A correction past this snaps even in view, m ([`OFFSET_SNAP`]).
    pub(crate) snap: f64,
    /// A correction past [`OFFSET_UNSEEN_SNAP`] snaps while neither the avatar nor its path is in
    /// the camera's view.
    pub(crate) unseen_snap: bool,
    /// An offset closes no faster than this share of the path's speed ([`CLOSING_SHARE`]).
    pub(crate) closing_share: f64,
    /// Caps the closing speed and the drawn speed on a path that stands, m/s ([`CLOSING_FLOOR`]).
    pub(crate) closing_floor: f64,
    /// The avatar is drawn no faster across the ground than this many times its path's speed there
    /// ([`DRAWN_CATCH_UP`]).
    pub(crate) catch_up: f64,
}

impl Default for Shaping {
    fn default() -> Self {
        Self {
            edge: EdgeMode::default(),
            spring: true,
            extrapolate: true,
            reach: EXTRAPOLATE_REACH_SECS,
            snap: OFFSET_SNAP,
            unseen_snap: true,
            closing_share: CLOSING_SHARE,
            closing_floor: CLOSING_FLOOR,
            catch_up: DRAWN_CATCH_UP,
        }
    }
}

impl Shaping {
    /// Whether a path drawn as `other` stands elsewhere than drawn as this: its segments, or what
    /// it draws past the newest point.
    fn draws_otherwise(&self, other: &Shaping) -> bool {
        self.edge != other.edge
            || self.extrapolate != other.extrapolate
            || self.reach != other.reach
    }

    /// `share` times the path's `speed`, m/s, or the closing floor for a path that stands.
    pub(crate) fn share_of(&self, speed: f32, share: f64) -> f64 {
        if speed < REST_SPEED {
            self.closing_floor
        } else {
            share * f64::from(speed)
        }
    }
}

/// How a segment that crosses an edge is drawn. An edge is a take-off or a landing (the grounded
/// state changes), a jump impulse (the jump count changes), or a velocity change larger than
/// [`EDGE_SPEED_CHANGE`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum EdgeMode {
    /// One slope at each point, which both segments meeting there share, so the drawn velocity
    /// does not step at a point: a segment starts on the slope the one before it ended on, unless
    /// a snap, a hole drawn straight, or a step of the sender's own velocity (a take-off, a
    /// landing, a jump impulse, a glide opening or closing) lies between them. A segment ends on
    /// the sent velocity,
    /// except across an edge, where the sender's velocity changed in the frame of the edge and the
    /// end slope is the one just before it under constant acceleration, `2·Δp/Δs − v_start` from
    /// the sent start velocity, and at a point at rest (sent slower than [`REST_SPEED`], and not
    /// carried by the ground it stands on: see [`carried`]), where it is zero. On an edge segment
    /// or one ending at rest only the end slope is clamped monotone
    /// (Fritsch–Carlson's square), and a start slope steeper than that square allows eases out to
    /// its rest along `1 − (1 − u)^α` instead of overshooting: a take-off does not dip under the
    /// ground, a landing does not sink under it, and a stop arrives at rest without passing its
    /// point. Only the vertical axis between two airborne samples is left unclamped, so a jump arc
    /// keeps its apex. The remote playback settings switch to it, to compare against
    /// [`Self::TwoPiece`].
    SharedTangent,
    /// Each segment starts on the sent velocity, and on an axis whose velocity changed by more
    /// than [`EDGE_SPEED_CHANGE`], or across a take-off, landing or jump impulse, ends on
    /// `2·Δp/Δs − v_start`, with both end slopes clamped monotone: the velocity steps at the
    /// points of an edge. The remote playback settings switch to it, to compare against
    /// [`Self::SharedTangent`].
    OneSidedHermite,
    /// A straight line across every segment, edge or not: plain linear interpolation between the
    /// received states, which ignores their velocities. The remote playback settings switch to it,
    /// to compare against the curves.
    Straight,
    /// Each pair is drawn from its own two states alone ([`fitted`]): one cubic through both sent
    /// velocities where quantization alone explains the pair's travel; else the first velocity up
    /// to the moment a step to the second would give that travel, and the second after it; else a
    /// straight line. No flag of the states is read.
    #[default]
    TwoPiece,
}

/// The velocities that are sent as `v` on `axis`, m/s: the wire's quantization cell.
fn velocity_cell(axis: usize, v: f32) -> (f32, f32) {
    use dcl_component::proto_components::pulse::PlayerStateDeltaTier0 as Wire;
    [
        Wire::velocity_x_cell,
        Wire::velocity_y_cell,
        Wire::velocity_z_cell,
    ][axis](v)
}

/// How [`EdgeMode::TwoPiece`] draws a pair.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Fitted {
    /// One cubic through both sent velocities: a velocity that changed evenly from the first to
    /// the second gives the pair's travel, within the quantization of both states.
    Smooth,
    /// The first sent velocity up to `share` of the pair, the second after it: a step from one to
    /// the other at that moment gives the pair's travel.
    Stepped { share: f32 },
    /// A straight line: the pair's travel is not one a step between the two velocities gives, or
    /// a state carries no velocity.
    Line,
}

/// How the pair `a`–`b` is drawn from its own two states. On each axis the mean of the two sent
/// velocities, each anywhere in its quantization cell, carries the pair some distance within an
/// interval, and the sent positions, each anywhere in its box, lie some distance apart within
/// another; where the two intervals meet on every axis the pair is [`Fitted::Smooth`]. Else, where
/// the travel's mean velocity lies between the two sent ones (within half their difference of
/// their mean), a step between them explains it, at the share of the pair that gives the travel.
pub(crate) fn fitted(a: &Point, b: &Point) -> Fitted {
    let (Some(va), Some(vb)) = (a.velocity, b.velocity) else {
        return Fitted::Line;
    };
    let span = (b.s - a.s) as f32;
    let moved = b.observed - a.observed;
    let reach = a.half_step + b.half_step;
    let explained = (0..3).all(|axis| {
        let (low_a, high_a) = velocity_cell(axis, va[axis]);
        let (low_b, high_b) = velocity_cell(axis, vb[axis]);
        let (low, high) = (0.5 * span * (low_a + low_b), 0.5 * span * (high_a + high_b));
        moved[axis] + reach[axis] >= low - 1e-4 && moved[axis] - reach[axis] <= high + 1e-4
    });
    if explained {
        return Fitted::Smooth;
    }
    let mean = (b.position - a.position) / span;
    let change = va - vb;
    if change.length_squared() < 1e-9 || (mean - 0.5 * (va + vb)).length() > 0.5 * change.length() {
        return Fitted::Line;
    }
    let share = ((mean - vb).dot(change) / change.length_squared()).clamp(0.0, 1.0);
    Fitted::Stepped { share }
}

/// Position on the pair `a`–`b` at `u ∈ [0, 1)` and its derivative in `u`, as
/// [`EdgeMode::TwoPiece`] draws it for its `fit`.
fn fitted_segment(a: &Point, b: &Point, fit: Fitted, u: f64) -> (Vec3, Vec3) {
    let span = (b.s - a.s) as f32;
    let chord = b.position - a.position;
    let u = u as f32;
    let (offset, slope) = match (fit, a.velocity, b.velocity) {
        (Fitted::Smooth, Some(va), Some(vb)) => {
            let chord = chord.to_array().map(f64::from);
            let (m0, m1) = (va * span, vb * span);
            let mut offset = [0.0f32; 3];
            let mut slope = [0.0f32; 3];
            for axis in 0..3 {
                let (value, derivative) = hermite(
                    chord[axis],
                    f64::from(m0[axis]),
                    f64::from(m1[axis]),
                    f64::from(u),
                );
                offset[axis] = value as f32;
                slope[axis] = derivative as f32;
            }
            (Vec3::from(offset), Vec3::from(slope))
        }
        (Fitted::Stepped { share }, Some(va), Some(vb)) => {
            // What the two pieces leave of the travel, spread along the pair.
            let left = chord - span * (share * va + (1.0 - share) * vb);
            let offset = span * (u.min(share) * va + (u - share).max(0.0) * vb) + u * left;
            let slope = span * if u < share { va } else { vb } + left;
            (offset, slope)
        }
        _ => (chord * u, chord),
    };
    (a.position + offset, slope)
}

/// The mean speed across the ground, m/s, that was sent for the times `from` to `to` of the pair
/// `a`–`b`, or for the moment when they are one. It changes as the pair is drawn, so a start or a
/// stop without a loss is no catch-up. `fit` is the pair's [`fitted`] where it is known already.
fn sent_over(a: &Point, b: Option<&Point>, fit: Option<Fitted>, from: f64, to: f64) -> f32 {
    let across = |velocity: Vec3| horizontal(velocity).length();
    let Some(va) = a.velocity else {
        return 0.0;
    };
    let Some((b, vb)) = b.filter(|b| !b.snap).and_then(|b| Some((b, b.velocity?))) else {
        return across(va);
    };
    let share = |t: f64| ((t - a.s) / (b.s - a.s)).clamp(0.0, 1.0) as f32;
    let (start, end) = (share(from), share(to));
    match fit.unwrap_or_else(|| fitted(a, b)) {
        // The speed changes evenly, so its mean is the one of its ends.
        Fitted::Smooth => 0.5 * (across(va.lerp(vb, start)) + across(va.lerp(vb, end))),
        // Past a step down the clip of the faster state still plays, and slows with the avatar.
        Fitted::Stepped { share: step } => {
            let after = if end > start {
                ((end - step) / (end - start)).clamp(0.0, 1.0)
            } else {
                f32::from(u8::from(end >= step))
            };
            across(va) + after * (across(vb) - across(va)).max(0.0)
        }
        Fitted::Line => across(va),
    }
}

/// The mean speed across the ground, m/s, that was sent for the path from `from` to `t`, where it
/// was read as `now`; the speed at `t` when no time passed, or when the sender stands there.
fn sent_speed(points: &[Point], now: &CurvePose, from: f64, t: f64) -> f32 {
    let mean = |i: usize, fit, from, to| sent_over(&points[i], points.get(i + 1), fit, from, to);
    let (mut i, mut fit, mut to) = (now.reached, now.fit, t);
    let reached = mean(i, fit, t, t);
    if from >= t || reached < REST_SPEED {
        return reached;
    }
    let mut travel = 0.0;
    loop {
        let start = if i == 0 { from } else { from.max(points[i].s) };
        travel += mean(i, fit, start, to) * (to - start) as f32;
        if start <= from {
            return travel / (t - from) as f32;
        }
        // The frame passed this point: the rest of it is on the pair before.
        (i, fit, to) = (i - 1, None, start);
    }
}

/// The pose of a path at one server time.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct CurvePose {
    pub(crate) position: Vec3,
    /// The path's own derivative, m/s: the speed the body is seen to move at.
    pub(crate) velocity: Vec3,
    /// Radians, in `[−π, π)`.
    pub(crate) yaw: f32,
    /// Past the newest point.
    pub(crate) extrapolating: bool,
    /// The last point reached, the first one before it.
    reached: usize,
    /// How the pair from there is drawn, where [`EdgeMode::TwoPiece`] draws one.
    fit: Option<Fitted>,
}

/// The pose of the path through `points` at server time `t`: before the first point, the first
/// point; between two points, their segment; past the last, a bounded extrapolation. `reach` is
/// how long past the last point the path runs on, seconds.
pub(crate) fn evaluate(points: &[Point], t: f64, edge: EdgeMode, reach: f64) -> Option<CurvePose> {
    let first = points.first()?;
    if t <= first.s {
        return Some(hold(first, 0));
    }
    let i = points.partition_point(|p| p.s <= t) - 1;
    if i + 1 == points.len() {
        return Some(extrapolate(points, t, reach));
    }
    let (a, b) = (&points[i], &points[i + 1]);
    if b.snap {
        return Some(hold(a, i));
    }
    let span = b.s - a.s;
    let u = (t - a.s) / span;
    let fit = (edge == EdgeMode::TwoPiece).then(|| fitted(a, b));
    let (position, velocity) = match fit {
        Some(fit) => fitted_segment(a, b, fit, u),
        None => segment_position(points, i, u, edge),
    };
    // The heading: a Catmull-Rom curve through the samples' headings, clamped monotone, so a turn
    // arriving in coarse steps neither stairs nor overshoots.
    let chord = f64::from(b.yaw - a.yaw);
    let mut m0 = catmull_rom(points, i, i, |p| f64::from(p.yaw));
    let mut m1 = catmull_rom(points, i + 1, i, |p| f64::from(p.yaw));
    monotone(&mut m0, &mut m1, chord);
    let yaw = (f64::from(a.yaw) + hermite(chord, m0, m1, u).0) as f32;
    Some(CurvePose {
        position,
        velocity: velocity / span as f32,
        yaw: wrap_angle(yaw),
        extrapolating: false,
        reached: i,
        fit,
    })
}

/// The pose at rest on `point`, the one at `reached`.
fn hold(point: &Point, reached: usize) -> CurvePose {
    CurvePose {
        position: point.position,
        velocity: Vec3::ZERO,
        yaw: wrap_angle(point.yaw),
        extrapolating: false,
        reached,
        fit: None,
    }
}

/// Position on segment `i` at `u ∈ [0, 1)` and its derivative in `u`, in the modes that draw a pair
/// from more than its fit.
fn segment_position(points: &[Point], i: usize, u: f64, edge: EdgeMode) -> (Vec3, Vec3) {
    let (a, b) = (&points[i], &points[i + 1]);
    let span = b.s - a.s;
    let chord = (b.position - a.position).to_array().map(f64::from);
    if edge == EdgeMode::SharedTangent && !unexplained_hole(a, b) {
        return shared_segment(points, i, u, chord);
    }
    let mut m0 = [0.0; 3];
    let mut m1 = [0.0; 3];
    for axis in 0..3 {
        m0[axis] = tangent(points, i, i, span, axis);
        m1[axis] = tangent(points, i + 1, i, span, axis);
    }
    let edge_pair = edge_pair(a, b);
    if unexplained_hole(a, b) {
        // A straight line: the silence says nothing of how the sender got there.
        m0 = chord;
        m1 = chord;
    } else {
        match edge {
            EdgeMode::OneSidedHermite => {
                let keeps_apex = |axis| axis == 1 && !a.grounded && !b.grounded;
                for axis in 0..3 {
                    let speed_edge = match (a.velocity, b.velocity) {
                        (Some(va), Some(vb)) => (vb[axis] - va[axis]).abs() > EDGE_SPEED_CHANGE,
                        _ => false,
                    };
                    if !(edge_pair || speed_edge) {
                        continue;
                    }
                    m1[axis] = 2.0 * chord[axis] - m0[axis];
                    if !keeps_apex(axis) {
                        monotone(&mut m0[axis], &mut m1[axis], chord[axis]);
                    }
                }
            }
            EdgeMode::Straight => {
                m0 = chord;
                m1 = chord;
            }
            // Drawn by `shared_segment` above and by `fitted_segment`.
            EdgeMode::SharedTangent | EdgeMode::TwoPiece => {}
        }
    }
    if a.synthetic {
        // A start from rest whose length is clamped: the sent speed can ask for more slope than
        // the cubic takes without stepping back first.
        for axis in 0..3 {
            monotone(&mut m0[axis], &mut m1[axis], chord[axis]);
        }
    }
    let mut offset = [0.0f32; 3];
    let mut slope = [0.0f32; 3];
    for axis in 0..3 {
        let (value, derivative) = hermite(chord[axis], m0[axis], m1[axis], u);
        offset[axis] = value as f32;
        slope[axis] = derivative as f32;
    }
    (a.position + Vec3::from(offset), Vec3::from(slope))
}

/// Position on segment `i` at `u ∈ [0, 1)` and its derivative in `u`, drawn as
/// [`EdgeMode::SharedTangent`] draws a pair whose velocities explain it.
fn shared_segment(points: &[Point], i: usize, u: f64, chord: [f64; 3]) -> (Vec3, Vec3) {
    let m0 = start_slope(points, i);
    let (m1, clamped) = end_slope(points, i);
    let mut offset = [0.0f32; 3];
    let mut slope = [0.0f32; 3];
    for axis in 0..3 {
        let (value, derivative) = if clamped[axis] {
            eased(chord[axis], m0[axis], m1[axis], u)
        } else {
            hermite(chord[axis], m0[axis], m1[axis], u)
        };
        offset[axis] = value as f32;
        slope[axis] = derivative as f32;
    }
    (points[i].position + Vec3::from(offset), Vec3::from(slope))
}

/// The slope segment `i` starts on, per unit of its parameter: the one segment `i − 1` ended on
/// ([`end_slope`]), as a velocity, when that segment is a curve up to the shared point (no snap,
/// no hole drawn straight); else the sent velocity, or without one a Catmull-Rom slope. A
/// take-off, a landing, a jump impulse or an announced move (a glide opening or closing) in
/// segment `i − 1` is a step of the sender's own velocity, which the point after it carries: the
/// segment starts on the sent velocity there, and a jump arc keeps its height.
fn start_slope(points: &[Point], i: usize) -> [f64; 3] {
    let span = points[i + 1].s - points[i].s;
    if i > 0
        && !points[i].snap
        && !unexplained_hole(&points[i - 1], &points[i])
        && !stepped(&points[i - 1], &points[i])
    {
        let before = points[i].s - points[i - 1].s;
        return end_slope(points, i - 1).0.map(|m| m / before * span);
    }
    std::array::from_fn(|axis| tangent(points, i, i, span, axis))
}

/// The slope segment `i` ends on, per unit of its parameter, and the axes on which the segment is
/// clamped monotone ([`eased`]): the sent velocity ([`tangent`]); on an edge axis
/// `2·Δp/Δs − v_start` from the sent start velocity, so this stays a function of the pair alone;
/// at rest (sent at rest and not [`carried`]) zero. Its end slope is clamped into
/// Fritsch–Carlson's square on an edge axis, at rest and after a synthetic start, except on the
/// vertical axis between two airborne points.
fn end_slope(points: &[Point], i: usize) -> ([f64; 3], [bool; 3]) {
    let (a, b) = (&points[i], &points[i + 1]);
    let span = b.s - a.s;
    let chord = (b.position - a.position).to_array().map(f64::from);
    // The velocity's change across the ground, in any direction, and in height apart: in the air
    // gravity changes the height's, which the sent velocities follow.
    let (across, height) = match (a.velocity, b.velocity) {
        (Some(va), Some(vb)) => {
            let change = vb - va;
            (horizontal(change).length(), change.y.abs())
        }
        _ => (0.0, 0.0),
    };
    let contact = edge_pair(a, b);
    let rest = b.velocity.is_some_and(|v| v.length() < REST_SPEED) && !carried(points, i + 1);
    let airborne = !a.grounded && !b.grounded;
    let mut m1 = [0.0; 3];
    let mut clamped = [false; 3];
    for axis in 0..3 {
        let change = if axis == 1 { height } else { across };
        let edge = contact || (change > EDGE_SPEED_CHANGE && !(axis == 1 && airborne));
        m1[axis] = if rest {
            0.0
        } else if edge {
            2.0 * chord[axis] - tangent(points, i, i, span, axis)
        } else {
            tangent(points, i + 1, i, span, axis)
        };
        clamped[axis] = a.synthetic || ((edge || rest) && !(axis == 1 && airborne));
        if clamped[axis] {
            m1[axis] = if chord[axis].abs() < FLAT_CHORD {
                0.0
            } else {
                (m1[axis] / chord[axis]).clamp(0.0, MONOTONE_SIDE) * chord[axis]
            };
        }
    }
    (m1, clamped)
}

/// A segment clamped monotone from 0 to `chord` at `u`, its value and its derivative in `u`: the
/// cubic, unless its start slope is steeper than three chords and it ends at rest, which the cubic
/// would only reach by overshooting and coming back. That segment eases out along
/// `chord·(1 − (1 − u)^α)`, `α = m0/chord`: it starts on the same slope, never passes its end and
/// arrives there at rest. A flat chord holds.
fn eased(chord: f64, m0: f64, m1: f64, u: f64) -> (f64, f64) {
    if chord.abs() < FLAT_CHORD {
        return (0.0, 0.0);
    }
    let alpha = m0 / chord;
    if alpha > MONOTONE_SIDE && m1 == 0.0 {
        let left = (1.0 - u).powf(alpha - 1.0);
        return (chord * (1.0 - left * (1.0 - u)), m0 * left);
    }
    hermite(chord, m0, m1, u)
}

/// A take-off, a landing, a jump impulse or an announced move between `a` and `b`: the sender's
/// own velocity steps there.
fn stepped(a: &Point, b: &Point) -> bool {
    edge_pair(a, b) || a.announced != b.announced
}

/// A take-off, a landing or a jump impulse between `a` and `b`. A count changed on the ground is a
/// jump clip ending or a count kept after landing, not an impulse.
fn edge_pair(a: &Point, b: &Point) -> bool {
    a.grounded != b.grounded || (a.jump_count != b.jump_count && !(a.grounded && b.grounded))
}

/// Whether the pair `a`–`b` spans a pause or a loss its velocities do not account for: a
/// velocity is missing, or their trapezoid misses the chord by more than [`HOLE_MISMATCH`].
fn unexplained_hole(a: &Point, b: &Point) -> bool {
    if b.continuous {
        return false;
    }
    let (Some(v0), Some(v1)) = (a.velocity, b.velocity) else {
        return true;
    };
    let chord = b.position - a.position;
    let trapezoid = (v0 + v1) * (0.5 * (b.s - a.s) as f32);
    let tolerance = HOLE_MISMATCH + HOLE_MISMATCH_SHARE * chord.length().max(trapezoid.length());
    (chord - trapezoid).length() > tolerance
}

/// Slope at point `k` of segment `i`, per unit of the segment's parameter, on one axis of the
/// position: the sent velocity, or without one, or at a [`carried`] point, a Catmull-Rom slope.
fn tangent(points: &[Point], k: usize, i: usize, span: f64, axis: usize) -> f64 {
    match points[k].velocity {
        Some(velocity) if !carried(points, k) => f64::from(velocity[axis]) * span,
        _ => catmull_rom(points, k, i, |p| f64::from(p.position[axis])),
    }
}

/// Whether point `k` was carried rather than at rest: it and the two points before it were sent
/// slower than [`REST_SPEED`], while both pairs of the regular stream ending at it moved further
/// than [`REST_POSITION`]. A player on a moving platform, a lift or a vehicle sends the velocity
/// of its own walk, zero while it stands, and the position the ground carries it to. One such
/// pair is no carry yet: a push or a correction of a standing player sends the same. A sender
/// whose velocity is how the body moves ([`Point::full_velocity`]) sends the ground's in it, and
/// is never read as carried.
fn carried(points: &[Point], k: usize) -> bool {
    if k < 2 || points[k].full_velocity {
        return false;
    }
    let still = |p: &Point| p.velocity.is_some_and(|v| v.length() < REST_SPEED);
    let moved = |a: &Point, b: &Point| {
        b.continuous && !b.snap && b.position.distance(a.position) >= REST_POSITION
    };
    let (a, b, c) = (&points[k - 2], &points[k - 1], &points[k]);
    still(a) && still(b) && still(c) && moved(a, b) && moved(b, c)
}

/// Slope at point `k` of segment `i` from its neighbours, `Δs·(x_{k+1} − x_{k−1})/(s_{k+1} −
/// s_{k−1})`, which handles uneven spacing. At the buffer's ends or next to a snap there is no
/// neighbour to look past, and the slope is the segment's chord.
fn catmull_rom(points: &[Point], k: usize, i: usize, value: impl Fn(&Point) -> f64) -> f64 {
    let span = points[i + 1].s - points[i].s;
    let before = k > 0 && !points[k].snap;
    let after = k + 1 < points.len() && !points[k + 1].snap;
    if before && after {
        let (p, n) = (&points[k - 1], &points[k + 1]);
        span * (value(n) - value(p)) / (n.s - p.s)
    } else {
        value(&points[i + 1]) - value(&points[i])
    }
}

/// Fritsch–Carlson: clamps the end slopes of a segment so the cubic stays between its ends.
fn monotone(m0: &mut f64, m1: &mut f64, chord: f64) {
    if chord.abs() < FLAT_CHORD {
        *m0 = 0.0;
        *m1 = 0.0;
        return;
    }
    let alpha = (*m0 / chord).max(0.0);
    let beta = (*m1 / chord).max(0.0);
    let radius_sq = alpha * alpha + beta * beta;
    let scale = if radius_sq > MONOTONE_RADIUS_SQ {
        (MONOTONE_RADIUS_SQ / radius_sq).sqrt()
    } else {
        1.0
    };
    *m0 = alpha * scale * chord;
    *m1 = beta * scale * chord;
}

/// The cubic Hermite segment from 0 to `chord` with end slopes `m0`, `m1`, at `u`: its value and
/// its derivative in `u`.
fn hermite(chord: f64, m0: f64, m1: f64, u: f64) -> (f64, f64) {
    let u2 = u * u;
    let u3 = u2 * u;
    let value = (u3 - 2.0 * u2 + u) * m0 + (3.0 * u2 - 2.0 * u3) * chord + (u3 - u2) * m1;
    let derivative =
        (3.0 * u2 - 4.0 * u + 1.0) * m0 + (6.0 * u - 6.0 * u2) * chord + (3.0 * u2 - 2.0 * u) * m1;
    (value, derivative)
}

/// Past the newest point: its velocity for half the `reach` ([`EXTRAPOLATE_REACH_SECS`] as
/// shipped), then slowing to a halt, so the offset never exceeds `v·reach`. Without a velocity, or at a [`carried`] point, the
/// chord of a regular last pair.
/// A grounded avatar does not extrapolate vertically unless its velocity is how the body moves
/// (a slope or a lift under it: see [`Point::full_velocity`]).
///
/// A player can turn, stop or jump again at any instant, so the path only ever shortens that
/// line, and only where the newest regular pair shows the body braking: it lost more than
/// [`BRAKING_SPEED_LOSS`] of speed to a deceleration straight back along its course. It then
/// keeps slowing at the pair's rate, under the same fade, and halts at zero instead of turning
/// back. The rule is one for every direction: a rise straight up slows to its apex by it, and a
/// jump on the run, which slows across its course, runs on along its velocity.
fn extrapolate(points: &[Point], t: f64, reach: f64) -> CurvePose {
    let n = points.len() - 1;
    let last = &points[n];
    let mut velocity = match last.velocity {
        Some(velocity) if !carried(points, n) => velocity,
        _ if n > 0 && last.continuous && !last.snap => {
            let previous = &points[n - 1];
            (last.position - previous.position) / (last.s - previous.s) as f32
        }
        _ => Vec3::ZERO,
    };
    velocity = run_velocity(last, velocity);
    let ahead = t - last.s;
    let braking = last_regular(points).zip(regular_last_pair(points)).map_or(
        0.0,
        |((a, b), (previous, current, span))| {
            braking_rate(run_velocity(a, previous), run_velocity(b, current), span)
        },
    );
    let (travel, speed) = braked_travel(ahead, braking, reach);
    CurvePose {
        position: last.position + velocity * travel as f32,
        velocity: velocity * speed as f32,
        yaw: wrap_angle(last.yaw),
        extrapolating: true,
        reached: n,
        fit: None,
    }
}

/// The velocities of the [`last_regular`] pair and its length in seconds.
///
/// The length is the longer of the server times' gap and the chord over the mean of the two
/// velocities, exact under a constant acceleration. A sample held up on its way to the server
/// shortens the server's gap and would inflate the acceleration. The buffer resolves a quantized
/// position along the mean velocity over the server gap, within half a grid step of the sent one,
/// so the chord then matches the server gap to within `half_step / |v̄|` and restores a held-up
/// gap only by that much. What inflation remains only shortens the path, as does the longer gap
/// where the chord is too short to tell (a body almost at rest).
fn regular_last_pair(points: &[Point]) -> Option<(Vec3, Vec3, f32)> {
    let (a, b) = last_regular(points)?;
    let (previous, current) = (a.velocity?, b.velocity?);
    let mean = 0.5 * (previous + current);
    let sent = if mean.length_squared() > 0.0 {
        (b.position - a.position).dot(mean) / mean.length_squared()
    } else {
        0.0
    };
    Some((previous, current, ((b.s - a.s) as f32).max(sent)))
}

/// The newest pair, when it is the regular stream (no pause, no snap) with no take-off, landing,
/// jump impulse or announced move (a glide opening or closing) between its points.
fn last_regular(points: &[Point]) -> Option<(&Point, &Point)> {
    last_unbroken(points).filter(|(_, b)| b.continuous)
}

/// The newest pair, across a pause or not, when no snap, take-off, landing, jump impulse or
/// announced move (a glide opening or closing) lies between its points.
fn last_unbroken(points: &[Point]) -> Option<(&Point, &Point)> {
    let [.., a, b] = points else {
        return None;
    };
    let edge = a.grounded != b.grounded
        || (a.jump_count != b.jump_count && !b.grounded)
        || a.announced != b.announced;
    (!edge && !b.snap).then_some((a, b))
}

/// The unit vector the path moves along at the playhead `t`, height included, or `None` while the
/// path stands: the chord of the pair of points around `t`, or past the newest point the direction
/// the run-on starts in. A run-on that has faded out keeps that direction, because it only waits
/// for the sender's next state.
fn path_course(points: &[Point], t: f64, reach: f64) -> Option<DVec3> {
    let passed = points.partition_point(|p| p.s <= t);
    let last = points[..passed].last()?;
    let (way, least) = match points.get(passed) {
        Some(next) => (next.position - last.position, REST_POSITION),
        None => (extrapolate(points, last.s, reach).velocity, REST_SPEED),
    };
    (way.length() >= least).then(|| way.as_dvec3().normalize())
}

/// How far along `course` the path, at `now` at the playhead `t`, gets within [`HALT_MAX_SECS`], m:
/// to the next point, and on from there at the velocity the sender sent with it. It is the sent
/// velocity because just after a released uplink the path still crawls across the pause. Past the
/// newest point the time counts from that point: a run-on that has halted comes no nearer.
fn reach_ahead(points: &[Point], now: Vec3, t: f64, course: DVec3) -> f64 {
    let passed = points.partition_point(|p| p.s <= t);
    let (state, to_state) = match points.get(passed) {
        Some(next) => (next, (next.position - now).as_dvec3().dot(course)),
        None => (&points[passed - 1], 0.0),
    };
    let left = HALT_MAX_SECS - (state.s - t).abs();
    if left <= 0.0 {
        return 0.0;
    }
    let sent = state.velocity.map_or(0.0, |v| v.as_dvec3().dot(course));
    to_state.max(0.0) + sent.max(0.0) * left
}

/// Whether the path is on the ground at the playhead `t`: both points around `t` are, or past the
/// newest point that one is.
fn on_ground(points: &[Point], t: f64) -> bool {
    let passed = points.partition_point(|p| p.s <= t);
    points[passed.saturating_sub(1)..]
        .iter()
        .take(2)
        .all(|p| p.grounded)
}

fn horizontal(velocity: Vec3) -> Vec3 {
    Vec3::new(velocity.x, 0.0, velocity.z)
}

/// The velocity a body at `point` runs on at, of the `velocity` it was sent: across the ground
/// alone while it is on the ground, unless its velocity is how the body moves.
fn run_velocity(point: &Point, velocity: Vec3) -> Vec3 {
    if point.grounded && !point.full_velocity {
        horizontal(velocity)
    } else {
        velocity
    }
}

/// How fast a braking pair slows past its end, as a share of the newest speed per second: the
/// pair's deceleration along the newest course over that speed. Zero unless it is braking.
fn braking_rate(previous: Vec3, current: Vec3, span: f32) -> f64 {
    let speed = current.length();
    if speed == 0.0 || speed >= previous.length() - BRAKING_SPEED_LOSS {
        return 0.0;
    }
    let accel = (current - previous) / span;
    let along = accel.dot(current) / speed;
    if -along < BRAKING_CONE_COS * accel.length() {
        return 0.0;
    }
    f64::from(-along / speed)
}

/// Distance covered past the newest point per unit of its velocity, and the share of that
/// velocity left, `ahead` seconds on: the velocity slowing linearly at `rate` (a share of itself
/// per second) to a halt, under the extrapolation's fade, `1` for half the `reach` and then
/// `e^{−t/FADE}`, `FADE` the other half.
fn braked_travel(ahead: f64, rate: f64, reach: f64) -> (f64, f64) {
    let (linear_secs, fade) = (0.5 * reach, 0.5 * reach);
    let stop = if rate > 0.0 {
        1.0 / rate
    } else {
        f64::INFINITY
    };
    let moving = ahead.min(stop);
    let linear = moving.min(linear_secs);
    let fading = (moving - linear_secs).max(0.0);
    let decay = (-fading / fade).exp();
    // The integrals of the fade and of time times the fade over the time it moves.
    let travel = linear + fade * (1.0 - decay);
    let moment = 0.5 * linear * linear
        + linear_secs * fade * (1.0 - decay)
        + fade * fade * (1.0 - decay * (1.0 + fading / fade));
    let speed = if ahead < stop {
        (1.0 - rate * ahead) * decay
    } else {
        0.0
    };
    (travel - rate * moment, speed)
}

/// A path's run-on past its newest point, for its caller to move the avatar's capsule along
/// through the scenes' colliders: the sampler draws the run-on where the capsule gets to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct RunOn {
    /// The newest point's position, where the run-on starts.
    pub(crate) from: Vec3,
    /// How far from there the path has run at the playhead.
    pub(crate) so_far: Vec3,
    /// How far from there it runs before it halts.
    pub(crate) whole: Vec3,
}

/// What the scenes' colliders make of a [`RunOn`], as its caller's sweep finds it: zero with
/// nothing in its way.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Blocked {
    /// How far off its path the run-on is drawn.
    pub(crate) off: Vec3,
    /// What the colliders take from the run-on's velocity, as a share of its speed: the part that
    /// runs into what the capsule touches.
    pub(crate) taken: Vec3,
}

impl Blocked {
    /// What the colliders leave of the run-on's `velocity`.
    fn left_of(&self, velocity: Vec3) -> Vec3 {
        velocity + self.taken * velocity.length()
    }
}

#[cfg(test)]
impl RunOn {
    /// What a flat ground at `height` makes of the run-on so far: it is drawn on that ground, when
    /// it runs into it from above. For tests without colliders.
    pub(crate) fn over_flat_ground(&self, height: f32) -> Blocked {
        let under = height - self.from.y - self.so_far.y;
        if self.from.y < height || under <= 0.0 {
            return Blocked::default();
        }
        Blocked {
            off: Vec3::Y * under,
            taken: Vec3::Y * -self.whole.normalize().y,
        }
    }
}

/// What one remote avatar shows this frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct RenderedPose {
    /// The path's position plus the correction offset.
    pub(crate) position: Vec3,
    /// The path's own velocity, without the offset's motion.
    pub(crate) velocity: Vec3,
    /// The velocity across the ground this frame's step was drawn at, path and offset together;
    /// the path's own where the pose starts or snaps.
    pub(crate) drawn_velocity: Vec3,
    /// The mean speed across the ground, m/s, that was sent for the stretch of the path this frame
    /// played, the one [`Self::drawn_velocity`] is drawn over; the speed sent for its end where
    /// the pose starts, snaps or its playhead jumps, and where the sender stands there.
    pub(crate) sent_speed: f32,
    /// The path's heading plus [`Self::yaw_offset`], radians in `[−π, π)`.
    pub(crate) yaw: f32,
    pub(crate) offset: Vec3,
    /// The heading's correction offset.
    pub(crate) yaw_offset: f32,
    pub(crate) extrapolating: bool,
}

/// Reads one avatar's path at its playhead, frame by frame, and hides the path's corrections.
///
/// A path changes under the drawn avatar when a sample arrives for a segment already being shown
/// (the end of an extrapolation, a late sample) or when the playhead jumps (a hard reset). The
/// sampler then takes the offset `o` between where the old path and playhead would have drawn
/// the avatar now and where the new ones do, and the difference of their velocities as the
/// offset's velocity, and draws `new + o` while `o` settles on a critically damped spring (see
/// [`Settling`]). The avatar keeps its position through the correction, and its speed but for the
/// part a clamp drops: a velocity away from the path. The heading gets an offset of its own, the
/// short way round, on the same spring; a correction gives it no rate of turn. While the path is at
/// rest the position's offset settles twice as fast: an avatar sliding without steps shows most.
/// The springs are solved in closed form, so how much of a correction is left depends on the time
/// since it, not on the frames drawn in between.
///
/// The position's offset closes no faster than the closing share ([`CLOSING_SHARE`]) of the path's
/// speed ([`PathSpeeds`]): a large correction is run over at that speed, not snapped. A jump the
/// path cannot draw (a snap point that is no teleport) is such a correction once the playhead
/// passes it. A correction snaps instead past [`OFFSET_SNAP`], past [`OFFSET_UNSEEN_SNAP`] while
/// neither the drawn avatar nor its path is in view, and at a teleport passed or arriving behind
/// the playhead. Path and offset together are drawn no faster across the ground than
/// [`DRAWN_CATCH_UP`] times the path's speed there: what a frame would move past it stays behind as
/// an offset. While the offset lasts, both caps read a speed no lower than the path had when most
/// of the offset arose, so a sender that ran on through a pause and stopped is reached at its run's
/// pace.
///
/// Past the newest point the path's run-on is drawn where its caller says the avatar's capsule
/// gets to along it, through the scenes' colliders ([`RunOn`]). When samples come again the
/// path's change is a correction like any other, closed at the cap, not snapped. Its velocity is
/// the difference of what the colliders leave of the two paths' velocities ([`Blocked`]): a fall
/// that a floor stopped does not carry the avatar into the floor.
///
/// An avatar ahead of a path that moves toward it halts until the path reaches it, but only while
/// that wait is short by the velocity the sender sent ([`HALT_MAX_SECS`]). Otherwise the correction
/// draws it back to its path.
pub(crate) struct PoseSampler {
    /// How the path is drawn and its corrections close, from the remote playback settings.
    shaping: Shaping,
    /// How the last frame drew the path: a change of the segments or of what is drawn past the
    /// newest point is a correction like any other.
    drawn_shaping: Shaping,
    /// Corrections snapped rather than settled, since the sampler was made.
    snaps: u64,
    /// The position's offset.
    offset: Settling,
    /// The path's speeds when most of the offset arose; zero without an offset.
    pace: PathSpeeds,
    /// The heading's offset as x, radians in `[−π, π)`.
    heading: Settling,
    /// Playhead and buffer revision of the last frame drawn.
    last: Option<(f64, u64)>,
    /// The points the last frame was drawn from.
    path: Vec<Point>,
    /// Where the last frame drew its run-on, and what was in its way, when something was.
    blocked_at: Option<(Vec3, Blocked)>,
    /// Where the last frame drew the avatar, path and offset.
    drawn: Option<Vec3>,
    /// The path's speeds over the points of the buffer revision they were read for.
    speeds: Option<(u64, PathSpeeds)>,
}

impl PoseSampler {
    pub(crate) fn new(edge: EdgeMode) -> Self {
        let shaping = Shaping {
            edge,
            ..Shaping::default()
        };
        Self {
            shaping,
            drawn_shaping: shaping,
            snaps: 0,
            offset: Settling::default(),
            pace: PathSpeeds::default(),
            heading: Settling::default(),
            last: None,
            path: Vec::new(),
            blocked_at: None,
            drawn: None,
            speeds: None,
        }
    }

    /// `buffer`'s run-on at the playhead `t`: `None` while the playhead is not past the newest
    /// point, or the path does not run on, or runs nowhere.
    pub(crate) fn run_on(&self, buffer: &SampleBuffer, t: f64) -> Option<RunOn> {
        let points = buffer.points();
        let last = points
            .last()
            .filter(|last| self.shaping.extrapolate && t > last.s)?;
        let reach = self.shaping.reach;
        let run = |t| extrapolate(points, t, reach).position - last.position;
        // 100 times its reach on, a run-on has halted.
        let whole = run(last.s + 100.0 * reach);
        (whole != Vec3::ZERO).then(|| RunOn {
            from: last.position,
            so_far: run(t),
            whole,
        })
    }

    /// Draws and corrects the path as `shaping` says from the next frame drawn on. A change of
    /// how the path is drawn (its segments, what it draws past the newest point) moves the path
    /// under the avatar, which that frame takes as a correction: it closes on the springs, or
    /// snaps without them.
    pub(crate) fn tune(&mut self, shaping: Shaping) {
        self.shaping = shaping;
    }

    /// How the path is drawn and its corrections close.
    pub(crate) fn shaping(&self) -> &Shaping {
        &self.shaping
    }

    /// Corrections snapped rather than settled so far: past the snap distance ([`OFFSET_SNAP`]),
    /// past [`OFFSET_UNSEEN_SNAP`] out of view, at a teleport, and every correction once the
    /// springs are off.
    pub(crate) fn snaps(&self) -> u64 {
        self.snaps
    }

    /// The path through `points` at `t`, drawn as `shaping` says: held at the newest point past
    /// it when it does not extrapolate, and `off` its run-on past it, which is how far what the
    /// avatar's capsule ran into moved it ([`Blocked`]).
    fn evaluate(
        &self,
        shaping: &Shaping,
        points: &[Point],
        t: f64,
        off: Vec3,
    ) -> Option<CurvePose> {
        if !shaping.extrapolate {
            if let Some(last) = points.last().filter(|last| t > last.s) {
                return Some(CurvePose {
                    extrapolating: true,
                    ..hold(last, points.len() - 1)
                });
            }
        }
        let mut pose = evaluate(points, t, shaping.edge, shaping.reach)?;
        if pose.extrapolating {
            pose.position += off;
        }
        Some(pose)
    }

    /// [`Self::sample_on`] with nothing in the run-on's way.
    #[cfg(test)]
    pub(crate) fn sample(
        &mut self,
        buffer: &SampleBuffer,
        step: &PlayheadStep,
        dt_real: f64,
        in_view: impl Fn(Vec3) -> bool,
    ) -> Option<RenderedPose> {
        self.sample_on(buffer, step, dt_real, in_view, Blocked::default())
    }

    /// The pose to draw for a frame of `dt_real` real seconds that moved the playhead by `step`;
    /// `None` while the buffer is empty. `in_view` tells whether a position is in the camera's
    /// view; it is asked only in a frame with a correction over [`OFFSET_UNSEEN_SNAP`]. `blocked`
    /// is what the colliders make of this frame's run-on ([`Self::run_on`]).
    pub(crate) fn sample_on(
        &mut self,
        buffer: &SampleBuffer,
        step: &PlayheadStep,
        dt_real: f64,
        in_view: impl Fn(Vec3) -> bool,
        blocked: Blocked,
    ) -> Option<RenderedPose> {
        let points = buffer.points();
        let old_blocked_at = self.blocked_at.take();
        let shaping = self.shaping;
        let drawn_shaping = std::mem::replace(&mut self.drawn_shaping, shaping);
        let now = self.evaluate(&shaping, points, step.t_play, blocked.off)?;
        if blocked.off != Vec3::ZERO {
            self.blocked_at = Some((now.position, blocked));
        }
        let revision = buffer.revision();
        let speeds = match self.speeds {
            Some((seen, speeds)) if seen == revision => speeds,
            _ => {
                let speeds = PathSpeeds::of(points);
                self.speeds = Some((revision, speeds));
                speeds
            }
        };
        // The pose starts here this frame, its step from the last frame not held to the cap.
        let mut snapped = self.last.is_none();
        match self.last {
            None => self.clear(),
            Some((t_last, seen)) => {
                self.settle(speeds, now.velocity, dt_real);
                // The largest correction this frame, m.
                let mut corrected = 0.0f64;
                if seen != revision || step.hard_reset || drawn_shaping.draws_otherwise(&shaping) {
                    // Where the old path would have been drawn this frame.
                    let t_old = if step.hard_reset {
                        t_last + dt_real
                    } else {
                        step.t_play
                    };
                    if let Some(mut old) =
                        self.evaluate(&drawn_shaping, &self.path, t_old, Vec3::ZERO)
                    {
                        // A run-on with something in its way stays where the last frame drew
                        // it: what was in its way a frame ago is not known for this frame.
                        if let Some((at, blocked)) = old_blocked_at.filter(|_| old.extrapolating) {
                            old.position = at;
                            old.velocity = blocked.left_of(old.velocity);
                        }
                        let jump = (old.position - now.position).as_dvec3();
                        self.correct(
                            jump,
                            (old.velocity - blocked.left_of(now.velocity)).as_dvec3(),
                            old.yaw - now.yaw,
                            speeds,
                        );
                        corrected = corrected.max(jump.length());
                    }
                }
                if !step.hard_reset {
                    // A jump the path cannot draw, passed by the playhead, becomes an offset. A
                    // hard reset's correction holds it already, as does one for a jump the old
                    // path lacked.
                    for (a, b) in jumps_crossed(points, t_last, step.t_play) {
                        if seen == revision || self.path.iter().any(|q| q.snap && q.s == b.s) {
                            let jump = (a.position - b.position).as_dvec3();
                            self.correct(jump, DVec3::ZERO, a.yaw - b.yaw, speeds);
                            corrected = corrected.max(jump.length());
                        }
                    }
                }
                let offset = self.offset.offset;
                let unsprung = !shaping.spring
                    && (offset.length() > OFFSET_NEGLIGIBLE
                        || self.heading.offset.x.abs() > OFFSET_NEGLIGIBLE);
                let unseen = shaping.unseen_snap
                    && corrected > OFFSET_UNSEEN_SNAP
                    && offset.length() > OFFSET_UNSEEN_SNAP
                    && !in_view(now.position + offset.as_vec3())
                    && !in_view(now.position);
                if offset.length() > shaping.snap
                    || unseen
                    || crosses_teleport(points, t_last, step.t_play)
                    || (seen != revision
                        && teleport_arrived_behind(&self.path, points, step.t_play))
                    || unsprung
                {
                    self.snaps += 1;
                    self.clear();
                    snapped = true;
                }
            }
        }
        if self.last.map(|(_, seen)| seen) != Some(revision) {
            self.path.clear();
            self.path.extend_from_slice(points);
        }
        let played_from = self
            .last
            .replace((step.t_play, revision))
            .filter(|_| !snapped && !step.hard_reset)
            .map_or(step.t_play, |(t_last, _)| t_last);
        if let Some(drawn) = self.drawn.filter(|_| shaping.spring && !snapped) {
            // The path itself may run faster than the cap: a playhead closing on its goal, a start
            // after a gap, two states stamped close. What the frame would move across the ground
            // past the cap stays behind as an offset, back along the slope of the ground, so that an
            // avatar on a ramp stays on it. The slope counts up to 45°: a lift is steeper than what
            // the avatar walks on. In the air the cap leaves the height alone: a jump keeps its
            // arc, and a fall is faster than the walk it interrupts.
            //
            // An avatar ahead of its path (a run-on past the next state, a playhead set back) halts
            // while the path is to reach it shortly (`reach_ahead`), and the offset's velocity is
            // held to no more than the path's own, so that it does not pull the avatar back. An
            // avatar further ahead is drawn back by its correction. While the path stands, forward
            // is toward it. A run-on with something in its way has no such direction, because the
            // sweep may stop it or turn it along a wall or up a ramp.
            let whole = (now.position + self.offset.offset.as_vec3() - drawn).as_dvec3();
            let course = if blocked.off == Vec3::ZERO {
                path_course(points, step.t_play, shaping.reach)
                    .unwrap_or_else(|| (-self.offset.offset).normalize_or_zero())
            } else {
                DVec3::ZERO
            };
            let path = now.velocity.as_dvec3().dot(course) * step.rate;
            let mut kept = whole;
            let ahead = self.offset.offset.dot(course);
            if whole.dot(course) < 0.0
                && ahead <= reach_ahead(points, now.position, step.t_play, course)
            {
                // The path's own travel over the frame. After a turn within the frame it runs
                // against the new course, and the avatar goes with it.
                let t_before = step.t_play - step.rate * dt_real;
                let went = self
                    .evaluate(&shaping, points, t_before, Vec3::ZERO)
                    .map_or(DVec3::ZERO, |before| {
                        (now.position - before.position).as_dvec3()
                    });
                let back = whole.dot(course) - went.dot(course).min(0.0);
                if back < 0.0 {
                    kept -= course * back;
                    let along = self.offset.velocity.dot(course);
                    self.offset.velocity += course * (-path.max(0.0) - along).max(0.0);
                }
            }
            let cap = self.cap(speeds.ground, self.pace.ground, shaping.catch_up);
            let level = DVec3::new(1.0, 0.0, 1.0);
            let ground = kept * level;
            let held = ground - ground.clamp_length_max(cap * dt_real);
            let along = course * level;
            let slope = if on_ground(points, step.t_play) {
                (course.y / along.length().max(f64::EPSILON)).clamp(-1.0, 1.0)
            } else {
                0.0
            };
            kept -= held + DVec3::Y * held.dot(along.normalize_or_zero()) * slope;
            self.offset.offset -= whole - kept;
        }
        let offset = self.offset.offset.as_vec3();
        let drawn_velocity = self
            .drawn
            .replace(now.position + offset)
            .filter(|_| !snapped && dt_real > 0.0)
            .map_or(horizontal(now.velocity), |drawn| {
                horizontal(now.position + offset - drawn) / dt_real as f32
            });
        let yaw_offset = wrap_angle(self.heading.offset.x as f32);
        Some(RenderedPose {
            position: now.position + offset,
            velocity: now.velocity,
            drawn_velocity,
            sent_speed: sent_speed(points, &now, played_from, step.t_play),
            yaw: wrap_angle(now.yaw + yaw_offset),
            offset,
            yaw_offset,
            extrapolating: now.extrapolating,
        })
    }

    /// `share` of the path's `speed` ([`Shaping::share_of`]), m/s, and no less than that share of
    /// `pace`, the same speed when the offset arose.
    fn cap(&self, speed: f32, pace: f32, share: f64) -> f64 {
        self.shaping
            .share_of(speed, share)
            .max(share * f64::from(pace))
    }

    /// Adds a correction: the old path drawn `jump` away from the new one, moving `change` faster,
    /// turned `turn` radians from it, on a path that goes at `speeds`.
    fn correct(&mut self, jump: DVec3, change: DVec3, turn: f32, speeds: PathSpeeds) {
        if jump.length() >= self.offset.offset.length() {
            self.pace = speeds;
        }
        self.offset.correct(jump, change);
        let turn = f64::from(wrap_angle(turn));
        let heading = self.heading.offset.x;
        let turn = wrap_angle_f64(heading + turn) - heading;
        self.heading.correct(DVec3::X * turn, DVec3::ZERO);
    }

    fn clear(&mut self) {
        self.offset = Settling::default();
        self.pace = PathSpeeds::default();
        self.heading = Settling::default();
    }

    /// Moves the offsets `dt` seconds along their springs, for a path that goes at `speeds` and
    /// moves at `path_velocity` now.
    fn settle(&mut self, speeds: PathSpeeds, path_velocity: Vec3, dt: f64) {
        let dt = dt.min(SETTLE_MAX_SECS);
        if self.offset.offset.length() < OFFSET_NEGLIGIBLE {
            self.offset = Settling::default();
        } else {
            let share = self.shaping.closing_share;
            let rise = f64::from(speeds.rise.max(self.pace.rise));
            let cap = self
                .cap(speeds.closing, self.pace.closing, share)
                .max(share * rise);
            let rate = if path_velocity.length() < REST_SPEED {
                2.0 * OFFSET_RATE
            } else {
                OFFSET_RATE
            };
            let steps = settle_steps(dt);
            let h = dt / f64::from(steps);
            for _ in 0..steps {
                let before = self.offset.offset;
                self.offset.settle(rate, cap, h);
                let moved = self.offset.offset - before;
                self.offset.offset = before + moved.clamp_length_max(cap * h);
                self.offset.velocity = self.offset.velocity.clamp_length_max(cap);
            }
        }
        if self.offset.offset == DVec3::ZERO {
            self.pace = PathSpeeds::default();
        }
        self.heading.settle(OFFSET_RATE, f64::INFINITY, dt);
    }
}

/// The steps a settle of `dt` seconds takes, of at most 1/[`CAPPED_STEPS_PER_SEC`], so that a frame
/// of any length enters and leaves the capped run at nearly the same time. `dt` past
/// [`SETTLE_MAX_SECS`] counts as that.
fn settle_steps(dt: f64) -> u32 {
    (dt.min(SETTLE_MAX_SECS) * CAPPED_STEPS_PER_SEC)
        .ceil()
        .max(1.0) as u32
}

/// An offset settling onto its path on a critically damped spring (Holden, "Spring-It-On"), with
/// its velocity. Its law is the same in every direction, so it does not depend on how the world's
/// axes lie.
#[derive(Clone, Copy, Debug, Default)]
struct Settling {
    offset: DVec3,
    velocity: DVec3,
    /// The lowest rate the spring runs at until the next correction, 1/s: high enough to keep the
    /// speed the offset closes on the path at.
    floor: f64,
}

impl Settling {
    /// Adds a correction of `offset` moving at `velocity`. Two clamps (Bollo, "Inertialization",
    /// GDC 2018) on the velocity's part along the offset keep the avatar from passing its path: a
    /// part away from the path is dropped, and a part toward it faster than the spring returns
    /// raises the rate to `closing speed / |o|`, an exponential that keeps that speed and never
    /// reaches the path. The part across the offset is kept: it carries the avatar beside the
    /// path, not through it.
    fn correct(&mut self, offset: DVec3, velocity: DVec3) {
        self.offset += offset;
        self.velocity += velocity;
        self.floor = 0.0;
        let length_sq = self.offset.length_squared();
        if length_sq < OFFSET_NEGLIGIBLE * OFFSET_NEGLIGIBLE {
            *self = Self::default();
            return;
        }
        let away = self.velocity.dot(self.offset);
        if away > 0.0 {
            self.velocity -= self.offset * (away / length_sq);
        }
        self.floor = -self.velocity.dot(self.offset) / length_sq;
    }

    /// Moves the offset `dt` seconds along a spring of `rate`, or of the floor if that is higher:
    /// `o(t) = e^(−r·t)·(o + (v + r·o)·t)`. At a constant rate the offset never closes faster
    /// than the spring returns it, so the floor stays and a frame of `a + b` seconds moves it
    /// exactly as a frame of `a` and one of `b`. A rate lower than the last frame's raises the
    /// floor to the speed the offset closes at, but no higher than closes it at `cap`, m/s: the
    /// caller holds the offset's speed to that cap.
    fn settle(&mut self, rate: f64, cap: f64, dt: f64) {
        let length_sq = self.offset.length_squared();
        if length_sq < OFFSET_NEGLIGIBLE * OFFSET_NEGLIGIBLE {
            *self = Self::default();
            return;
        }
        self.floor = self
            .floor
            .max(-self.velocity.dot(self.offset) / length_sq)
            .min(cap / length_sq.sqrt());
        let rate = rate.max(self.floor);
        let j = self.velocity + self.offset * rate;
        let dt = dt.max(0.0);
        let decay = (-rate * dt).exp();
        self.offset = (self.offset + j * dt) * decay;
        self.velocity = (self.velocity - j * (rate * dt)) * decay;
    }
}

/// How fast a path goes by its points, m/s, as the caps read it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct PathSpeeds {
    /// In three dimensions.
    closing: f32,
    /// The fastest change of height a pair shows, a gap's too: lost states can hide a whole fall,
    /// and the avatar must not sink from it at a walk's pace. It is apart from `closing` because a
    /// path that stands may still have it, and must not lose [`CLOSING_FLOOR`] to it.
    rise: f32,
    /// Across the ground alone, so that a fall does not let the avatar dash there.
    ground: f32,
}

impl PathSpeeds {
    fn of(points: &[Point]) -> Self {
        let rise = points
            .windows(2)
            .filter(|w| !w[1].teleport && !(w[1].snap && w[1].continuous))
            .map(|w| (w[1].position.y - w[0].position.y).abs() / pair_secs(&w[0], &w[1]))
            .fold(0.0, f32::max);
        Self {
            closing: path_speed(points, |v| v),
            rise,
            ground: path_speed(points, horizontal),
        }
    }
}

/// The length of the pair from `a` to `b`, seconds. A pair shorter than the sender's regular
/// spacing counts as that long, because an uplink queue longer than the server undoes still packs
/// the stamps of several pairs in a row.
fn pair_secs(a: &Point, b: &Point) -> f32 {
    (b.s - a.s).max(NOMINAL_INTERVAL_SECS) as f32
}

/// How fast the path through `points` goes, m/s, reading `part` of each velocity and chord: the
/// fastest velocity sent, and no less than the chords show, because a platform or a lift carries
/// the sender further than the velocity it sends. A chord's speed is the middle one of three pairs
/// in a row, so that a single pair that jumps or is stamped close does not raise it: after a pause
/// of the sender's uplink, one pair can cover the whole pause. Three pairs with one under
/// [`CHORD_PAIR_MIN_SECS`] show no speed. A pair that is a snap moves nobody. A sender whose
/// velocity is how the body moves ([`Point::full_velocity`]) already includes the ground in it, so
/// its chords are not read.
fn path_speed(points: &[Point], part: impl Fn(Vec3) -> Vec3) -> f32 {
    let sent = points
        .iter()
        .filter_map(|p| p.velocity)
        .map(|v| part(v).length())
        .fold(0.0, f32::max);
    if points.iter().any(|p| p.full_velocity) {
        return sent;
    }
    let chord = |a: &Point, b: &Point| {
        if b.snap {
            0.0
        } else {
            part(b.position - a.position).length() / pair_secs(a, b)
        }
    };
    points
        .windows(4)
        .filter(|w| w.windows(2).all(|p| p[1].s - p[0].s >= CHORD_PAIR_MIN_SECS))
        .map(|w| {
            let (a, b, c) = (
                chord(&w[0], &w[1]),
                chord(&w[1], &w[2]),
                chord(&w[2], &w[3]),
            );
            a.min(b).max(a.max(b).min(c))
        })
        .fold(sent, f32::max)
}

/// How fast the sender moved at point `i` of `points` by its packets, m/s: the larger of its sent
/// velocity and, at the end of a gap (a pair longer than the regular stream's interval: samples
/// lost, or a pause), the gap's chord over its length: the sender covered that ground in that
/// time, so running it over no faster than that keeps it its own pace. Without a velocity, or at a
/// [`carried`] point, a regular pair's chord stands for it. A regular pair that is a snap moves
/// nobody, nor does a teleport.
pub(super) fn sender_speed(points: &[Point], i: usize) -> f32 {
    let p = &points[i];
    let sent = p.velocity.map_or(0.0, Vec3::length);
    let chord = match i.checked_sub(1) {
        Some(j)
            if !p.teleport
                && p.s > points[j].s
                && (!p.continuous || ((p.velocity.is_none() || carried(points, i)) && !p.snap)) =>
        {
            (p.position - points[j].position).length() / (p.s - points[j].s) as f32
        }
        _ => 0.0,
    };
    sent.max(chord)
}

/// The pairs `(a, b)` the playhead passed moving from `from` to `to` whose end `b` is a snap but
/// no teleport: the path held `a` and jumps to `b`. Passed backwards, `(b, a)`.
fn jumps_crossed(
    points: &[Point],
    from: f64,
    to: f64,
) -> impl Iterator<Item = (Point, Point)> + '_ {
    let (low, high) = if from <= to { (from, to) } else { (to, from) };
    points.windows(2).filter_map(move |pair| {
        let (a, b) = (pair[0], pair[1]);
        (b.snap && !b.teleport && b.s > low && b.s <= high).then_some(if from <= to {
            (a, b)
        } else {
            (b, a)
        })
    })
}

/// Whether the playhead passed a teleport moving from `from` to `to`, in either direction. The
/// first point is passed by no one: the path holds it before it, so the pose stands there already
/// (an avatar placed by a teleport that arrived before any state after it).
fn crosses_teleport(points: &[Point], from: f64, to: f64) -> bool {
    let (low, high) = if from <= to { (from, to) } else { (to, from) };
    points
        .iter()
        .skip(1)
        .any(|p| p.teleport && p.s > low && p.s <= high)
}

/// Whether `points` draws a teleport at `t` that `old` did not: one at or before `t`, or the first
/// point, which the path holds before it, that arrived after the playhead passed it or found the
/// pose elsewhere.
fn teleport_arrived_behind(old: &[Point], points: &[Point], t: f64) -> bool {
    let drawn = |path: &[Point], i: usize| i == 0 || path[i].s <= t;
    (0..points.len()).any(|i| {
        let p = &points[i];
        p.teleport
            && drawn(points, i)
            && !(0..old.len()).any(|j| old[j].teleport && old[j].s == p.s && drawn(old, j))
    })
}

/// `angle` brought into `[−π, π)`, radians.
fn wrap_angle_f64(angle: f64) -> f64 {
    (angle + std::f64::consts::PI).rem_euclid(std::f64::consts::TAU) - std::f64::consts::PI
}

#[cfg(test)]
mod tests {
    use std::f32::consts::FRAC_PI_2;

    use super::*;
    use crate::remote_timeline::{
        buffer::{
            tests::{moving, quantize, sample, HALF_STEP},
            Inserted,
        },
        legacy_animation::Announced,
        Pose, SampleKind,
    };

    const GRAVITY: f32 = -20.0;

    /// A camera that sees everything.
    fn in_view(_: Vec3) -> bool {
        true
    }
    const JUMP_SPEED: f32 = 8.9;
    /// The edge modes that draw curves; [`EdgeMode::Straight`] draws none.
    const MODES: [EdgeMode; 3] = [
        EdgeMode::TwoPiece,
        EdgeMode::SharedTangent,
        EdgeMode::OneSidedHermite,
    ];

    /// Position and velocity `t` seconds into a free flight from `p0` at `v0`.
    fn ballistic(t: f64, p0: Vec3, v0: Vec3) -> (Vec3, Vec3) {
        let t = t as f32;
        let gravity = Vec3::new(0.0, GRAVITY, 0.0);
        (p0 + v0 * t + 0.5 * gravity * t * t, v0 + gravity * t)
    }

    fn airborne(position: Vec3, velocity: Vec3, jump_count: u32) -> Pose {
        Pose {
            jump_count,
            ..moving(position, velocity, false)
        }
    }

    fn buffer_of(samples: impl IntoIterator<Item = (f64, Pose)>) -> SampleBuffer {
        let mut buffer = SampleBuffer::new();
        for (s, pose) in samples {
            buffer.insert(sample(s, SampleKind::Delta, pose));
        }
        buffer
    }

    fn pose_at(buffer: &SampleBuffer, t: f64, edge: EdgeMode) -> CurvePose {
        evaluate(buffer.points(), t, edge, EXTRAPOLATE_REACH_SECS).unwrap()
    }

    /// Times from `from` to `to` in 1 ms steps.
    fn millis(from: f64, to: f64) -> impl Iterator<Item = f64> {
        let steps = ((to - from) * 1000.0).round() as usize;
        (0..=steps).map(move |k| from + k as f64 * 0.001)
    }

    #[test]
    fn the_two_piece_mode_draws_each_pair_from_its_own_two_states() {
        let run = Vec3::X * 6.0;
        let pair = |end: Pose| buffer_of([(0.0, moving(Vec3::ZERO, run, true)), (0.1, end)]);
        let fit = |buffer: &SampleBuffer| fitted(&buffer.points()[0], &buffer.points()[1]);

        // a steady run: its velocities give its travel
        let steady = pair(moving(run * 0.1, run, true));
        assert_eq!(fit(&steady), Fitted::Smooth);

        // a stop 30 ms into the pair: the run up to there, then standing
        let stopped = pair(moving(run * 0.03, Vec3::ZERO, true));
        let Fitted::Stepped { share } = fit(&stopped) else {
            panic!("{:?}", fit(&stopped));
        };
        assert!((share - 0.3).abs() < 0.01, "{share}");
        let at = |t| pose_at(&stopped, t, EdgeMode::TwoPiece).position;
        assert!((at(0.015) - run * 0.015).length() < 1e-3, "{}", at(0.015));
        assert!((at(0.06) - run * 0.03).length() < 1e-3, "{}", at(0.06));

        // moved further than either velocity carries it: no step explains it
        let carried = pair(moving(run * 0.2, run, true));
        assert_eq!(fit(&carried), Fitted::Line);
        let midway = pose_at(&carried, 0.05, EdgeMode::TwoPiece).position;
        assert!((midway - run * 0.1).length() < 1e-3, "{midway}");
    }

    #[test]
    fn a_jump_arc_between_airborne_samples_is_exact() {
        let launch = Vec3::new(3.0, JUMP_SPEED, -1.0);
        for edge in MODES {
            for quantized in [false, true] {
                let mut buffer = SampleBuffer::new();
                for k in 1..=8 {
                    let s = 0.1 * k as f64;
                    let (position, velocity) = ballistic(s, Vec3::ZERO, launch);
                    let (kind, pose) = if quantized && k > 1 {
                        let pose = Pose {
                            half_step: HALF_STEP,
                            ..airborne(quantize(position), velocity, 1)
                        };
                        (SampleKind::Delta, pose)
                    } else {
                        (SampleKind::Full, airborne(position, velocity, 1))
                    };
                    buffer.insert(sample(s, kind, pose));
                }
                let worst = millis(0.1, 0.8)
                    .map(|t| {
                        let truth = ballistic(t, Vec3::ZERO, launch).0;
                        (pose_at(&buffer, t, edge).position - truth).length()
                    })
                    .fold(0.0f32, f32::max);
                assert!(worst <= 1e-3, "{edge:?} quantized {quantized}: {worst} m");
            }
        }
    }

    /// The lowest height of the path over `[from, to]`.
    fn lowest(buffer: &SampleBuffer, from: f64, to: f64, edge: EdgeMode) -> f32 {
        millis(from, to)
            .map(|t| pose_at(buffer, t, edge).position.y)
            .fold(f32::MAX, f32::min)
    }

    /// The lowest height over `[from, to]` of the cubics with the sent velocities as their slopes,
    /// edges included: the control the edge modes are measured against.
    fn lowest_through_velocities(buffer: &SampleBuffer, from: f64, to: f64) -> f32 {
        let points = buffer.points();
        millis(from, to)
            .map(|t| {
                let i = points
                    .partition_point(|p| p.s <= t)
                    .clamp(1, points.len() - 1)
                    - 1;
                let (a, b) = (&points[i], &points[i + 1]);
                let span = b.s - a.s;
                let slope = |p: &Point| f64::from(p.velocity.unwrap().y) * span;
                let chord = f64::from(b.position.y - a.position.y);
                let u = ((t - a.s) / span).clamp(0.0, 1.0);
                a.position.y + hermite(chord, slope(a), slope(b), u).0 as f32
            })
            .fold(f32::MAX, f32::min)
    }

    #[test]
    fn a_take_off_does_not_dip_under_the_ground() {
        let run = Vec3::new(4.0, 0.0, 0.0);
        // The take-off sample sent in the frame of the jump, and one frame after it.
        for late in [0.0, 1.0 / 60.0] {
            let take_off = Vec3::new(0.4 - 4.0 * late as f32, 0.0, 0.0);
            let launch = run + Vec3::Y * JUMP_SPEED;
            let mut samples = vec![(0.0, moving(Vec3::ZERO, run, true))];
            for k in 1..=3 {
                let s = 0.1 * k as f64;
                let (position, velocity) = ballistic(s - 0.1 + late, take_off, launch);
                samples.push((s, airborne(position, velocity, 1)));
            }
            let buffer = buffer_of(samples);
            for edge in MODES {
                let lowest = lowest(&buffer, 0.0, 0.3, edge);
                assert!(lowest >= -1e-3, "{edge:?} late {late}: {lowest} m");
            }
            if late == 0.0 {
                // Through the sent velocities alone the same take-off goes 13 cm under.
                let plain = lowest_through_velocities(&buffer, 0.0, 0.3);
                assert!(plain < -0.12, "{plain}");
            }
        }
    }

    #[test]
    fn a_landing_does_not_sink_under_the_ground() {
        // Five centimetres up, falling at 9 m/s: it lands early in the pair.
        let fall = Vec3::new(4.0, -9.0, 0.0);
        let samples = [
            (0.0, airborne(Vec3::new(0.0, 0.05, 0.0), fall, 1)),
            (0.1, moving(Vec3::new(0.4, 0.0, 0.0), Vec3::X * 4.0, true)),
            (0.2, moving(Vec3::new(0.8, 0.0, 0.0), Vec3::X * 4.0, true)),
        ];
        let buffer = buffer_of(samples);
        for edge in MODES {
            let lowest = lowest(&buffer, 0.0, 0.2, edge);
            assert!(lowest >= -1e-3, "{edge:?}: {lowest} m");
        }
        // Through the sent velocities alone it sinks 10 cm under.
        let plain = lowest_through_velocities(&buffer, 0.0, 0.2);
        assert!(plain < -0.09, "{plain}");
    }

    #[test]
    fn a_stop_does_not_overshoot_and_come_back() {
        // Running at 6 m/s into a wall a quarter of the way into the pair.
        let stop = Vec3::new(6.0 * 0.025, 0.0, 0.0);
        let samples = [
            (0.0, moving(Vec3::ZERO, Vec3::X * 6.0, true)),
            (0.1, moving(stop, Vec3::ZERO, true)),
            (0.2, moving(stop, Vec3::ZERO, true)),
        ];
        let buffer = buffer_of(samples);
        for edge in MODES {
            let furthest = millis(0.0, 0.2)
                .map(|t| pose_at(&buffer, t, edge).position.x)
                .fold(f32::MIN, f32::max);
            assert!(furthest <= stop.x + 1e-6, "{edge:?}: {furthest} m");
        }
    }

    /// How much the drawn velocity steps at server time `s`, m/s.
    fn velocity_step(buffer: &SampleBuffer, s: f64) -> f32 {
        let before = pose_at(buffer, s - 1e-6, EdgeMode::default()).velocity;
        let at = pose_at(buffer, s, EdgeMode::default()).velocity;
        (at - before).length()
    }

    #[test]
    fn a_turn_round_keeps_the_velocity_continuous_at_every_point() {
        // Running at 6 m/s along x, turned round between two samples 10 cm apart.
        let run = Vec3::X * 6.0;
        let buffer = buffer_of([
            (0.0, moving(Vec3::ZERO, run, true)),
            (0.1, moving(Vec3::X * 0.6, run, true)),
            (0.2, moving(Vec3::X * 0.7, -run, true)),
            (0.3, moving(Vec3::X * 0.1, -run, true)),
            (0.4, moving(Vec3::X * -0.5, -run, true)),
        ]);
        for s in [0.1, 0.2, 0.3] {
            let step = velocity_step(&buffer, s);
            assert!(step <= 0.01, "at {s}: {step} m/s");
        }
    }

    #[test]
    fn a_stop_comes_to_rest_on_its_point_without_passing_it() {
        // A walk at 2.5 m/s, under an edge's change, and a run at 6 m/s, each stopped early in
        // the pair: the sent speed is four and five times the stop's chord.
        for (speed, stop) in [(2.5f32, 0.3f32), (6.0, 0.75)] {
            let moving_at = |x: f32| moving(Vec3::X * x, Vec3::X * speed, true);
            let at_rest = moving(Vec3::X * stop, Vec3::ZERO, true);
            let buffer = buffer_of([
                (0.0, moving_at(0.0)),
                (0.1, moving_at(0.1 * speed)),
                (0.2, at_rest),
                (0.3, at_rest),
            ]);
            let furthest = millis(0.0, 0.3)
                .map(|t| pose_at(&buffer, t, EdgeMode::default()).position.x)
                .fold(f32::MIN, f32::max);
            assert!(
                furthest <= stop + 1e-6,
                "{speed} m/s: {furthest} m past {stop}"
            );
            // The last frame at 60 Hz before the point.
            let last = pose_at(&buffer, 0.2 - 1.0 / 60.0, EdgeMode::default());
            let arriving = last.velocity.length();
            assert!(
                arriving <= REST_SPEED,
                "{speed} m/s: arrives at {arriving} m/s"
            );
            let step = velocity_step(&buffer, 0.1);
            assert!(step <= 0.01, "{speed} m/s: {step} m/s step into the stop");
        }
    }

    #[test]
    fn a_stop_draws_the_same_speeds_along_an_axis_and_across_one() {
        // A jog at 4 m/s stopped 10 cm into a pair: an edge along x, and per axis under one
        // across the diagonal.
        let speeds = |direction: Vec3| {
            let buffer = buffer_of([
                (0.0, moving(Vec3::ZERO, direction * 4.0, true)),
                (0.1, moving(direction * 0.4, direction * 4.0, true)),
                (0.2, moving(direction * 0.5, Vec3::ZERO, true)),
                (0.3, moving(direction * 0.5, Vec3::ZERO, true)),
            ]);
            millis(0.0, 0.3)
                .map(|t| pose_at(&buffer, t, EdgeMode::default()).velocity.length())
                .collect::<Vec<_>>()
        };
        let along = speeds(Vec3::X);
        let across = speeds(Vec3::new(1.0, 0.0, 1.0).normalize());
        let worst = along
            .iter()
            .zip(&across)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(worst <= 1e-3, "{worst} m/s apart");
    }

    #[test]
    fn a_hole_the_velocities_do_not_explain_is_crossed_without_a_loop() {
        // The stop and the restart were lost: five seconds, 4 m/s at both ends, 2 m apart.
        let end = Vec3::new(2.0, 0.0, 0.0);
        let samples = [
            (0.0, moving(Vec3::ZERO, Vec3::X * 4.0, true)),
            (5.0, moving(end, Vec3::X * 4.0, true)),
        ];
        let buffer = buffer_of(samples);
        for edge in MODES {
            let mut previous = 0.0f32;
            for t in millis(0.0, 5.0) {
                let x = pose_at(&buffer, t, edge).position.x;
                assert!(
                    x >= previous - 1e-6 && x <= end.x + 1e-6,
                    "{edge:?} t {t}: {x}"
                );
                previous = x;
            }
        }
    }

    #[test]
    fn a_hole_the_velocities_explain_stays_exact() {
        // 400 ms lost from a steady walk and from a jump arc: the trapezoid of the velocities
        // lands on the far sample, so the cubic through them is the true path.
        let walk = Vec3::new(3.0, 0.0, -1.0);
        let launch = Vec3::new(3.0, JUMP_SPEED, -1.0);
        let truths: [(Box<dyn Fn(f64) -> (Vec3, Vec3)>, bool); 2] = [
            (Box::new(move |t| (walk * t as f32, walk)), true),
            (Box::new(move |t| ballistic(t, Vec3::ZERO, launch)), false),
        ];
        for (truth, grounded) in truths {
            let samples = [0.0, 0.4].map(|s| {
                let (position, velocity) = truth(s);
                let pose = Pose {
                    jump_count: u32::from(!grounded),
                    ..moving(position, velocity, grounded)
                };
                (s, pose)
            });
            let buffer = buffer_of(samples);
            for edge in MODES {
                let worst = millis(0.0, 0.4)
                    .map(|t| (pose_at(&buffer, t, edge).position - truth(t).0).length())
                    .fold(0.0f32, f32::max);
                assert!(worst <= 1e-4, "{edge:?} grounded {grounded}: {worst} m");
            }
        }
    }

    /// A double jump just past the apex of the first: the apex lies inside the edge segment.
    fn double_jump() -> (SampleBuffer, f32) {
        let launch = Vec3::new(2.0, JUMP_SPEED, 0.0);
        let second_at = 0.48;
        let (second, _) = ballistic(second_at, Vec3::ZERO, launch);
        let mut samples = Vec::new();
        for s in [0.3, 0.4] {
            let (position, velocity) = ballistic(s, Vec3::ZERO, launch);
            samples.push((s, airborne(position, velocity, 1)));
        }
        samples.push((second_at, airborne(second, launch, 2)));
        let (position, velocity) = ballistic(0.1, second, launch);
        samples.push((second_at + 0.1, airborne(position, velocity, 2)));
        let apex = JUMP_SPEED * JUMP_SPEED / (2.0 * -GRAVITY);
        (buffer_of(samples), apex)
    }

    #[test]
    fn straight_segments_cut_the_apex_that_the_curves_keep() {
        let (buffer, apex) = double_jump();
        let peak = |edge| {
            millis(0.4, 0.48)
                .map(|t| pose_at(&buffer, t, edge).position.y)
                .fold(f32::MIN, f32::max)
        };
        for edge in [EdgeMode::SharedTangent, EdgeMode::OneSidedHermite] {
            let one_sided = peak(edge);
            assert!(
                (one_sided - apex).abs() <= 1e-3,
                "{edge:?}: {one_sided} vs {apex}"
            );
        }
        // The two-piece mode draws this pair straight too: the rise slows to the apex and the
        // second jump's impulse comes at the pair's end, which no step between the two sent
        // velocities gives.
        for edge in [EdgeMode::TwoPiece, EdgeMode::Straight] {
            let cut = apex - peak(edge);
            assert!((0.01..0.02).contains(&cut), "{edge:?} cuts {cut} m");
        }
    }

    #[test]
    fn extrapolation_stops_after_200_ms_of_travel() {
        let velocity = Vec3::new(4.0, 1.0, 3.0);
        let samples = (0..3).map(|k| {
            (
                0.1 * k as f64,
                airborne(velocity * 0.1 * k as f32, velocity, 1),
            )
        });
        let buffer = buffer_of(samples);
        let last = buffer.points().last().unwrap().position;
        let limit = velocity.length() * 0.2;
        for t in millis(0.2, 3.0) {
            let pose = pose_at(&buffer, t, EdgeMode::default());
            assert!(pose.extrapolating);
            assert!((pose.position - last).length() <= limit + 1e-4, "t {t}");
        }
        let settled = pose_at(&buffer, 1.2, EdgeMode::default());
        assert!((settled.position - last).length() >= 0.99 * limit);
        assert!(settled.velocity.length() < 0.01 * velocity.length());

        // A grounded avatar does not extrapolate off its floor.
        let walking = Vec3::new(2.0, 0.5, 0.0);
        let buffer = buffer_of([(0.0, moving(Vec3::ZERO, walking, true))]);
        assert_eq!(pose_at(&buffer, 0.5, EdgeMode::default()).position.y, 0.0);

        // Unless its velocity is how the body moves: on a lift it rides on past its newest state.
        let riding = Pose {
            full_velocity: true,
            ..moving(Vec3::ZERO, Vec3::Y * 5.0, true)
        };
        let buffer = buffer_of([(0.0, riding)]);
        let height = pose_at(&buffer, 0.05, EdgeMode::default()).position.y;
        assert!((height - 0.25).abs() < 1e-4, "{height} m");
    }

    /// Seconds of travel at the newest velocity `ahead` seconds past it with no acceleration
    /// carried on: 100 ms, then the fade.
    fn first_order_travel(ahead: f64) -> f32 {
        let fading = (ahead - 0.1).max(0.0);
        (ahead.min(0.1) + 0.1 * (1.0 - (-fading / 0.1).exp())) as f32
    }

    /// A jog braking at 20 m/s² from 6 m/s, `x = 6t − 10t²`, sampled at 0, 0.1 and 0.2 s.
    fn braking_jog() -> SampleBuffer {
        buffer_of((0..3).map(|k| {
            let s = 0.1 * k as f64;
            let t = s as f32;
            let position = Vec3::X * (6.0 * t - 10.0 * t * t);
            (s, moving(position, Vec3::X * (6.0 - 20.0 * t), true))
        }))
    }

    #[test]
    fn a_braking_jog_whose_stop_is_lost_halts_at_the_stop() {
        // The sample at 0.3 s, standing 0.9 m on, is lost: the last one is 2 m/s at 0.8 m.
        let buffer = braking_jog();
        let stop = 0.9;
        let furthest = millis(0.2, 3.0)
            .map(|t| pose_at(&buffer, t, EdgeMode::default()).position.x)
            .fold(f32::MIN, f32::max);
        assert!(furthest <= stop + 0.02, "{furthest} m, stop at {stop} m");
        let settled = pose_at(&buffer, 0.4, EdgeMode::default());
        assert!(
            (settled.position.x - stop).abs() <= 0.02 && settled.velocity.length() < 1e-6,
            "{settled:?}"
        );
    }

    #[test]
    fn a_reversal_right_after_the_newest_sample_is_no_further_off_than_without_braking() {
        // The braking jog turns back at 20 m/s² once the samples stop, and a steady jog turns
        // back at once.
        let braking = (
            braking_jog(),
            Box::new(|t: f64| {
                let t = t as f32;
                Vec3::X * (6.0 * t - 10.0 * t * t)
            }) as Box<dyn Fn(f64) -> Vec3>,
        );
        let steady = (
            buffer_of((0..3).map(|k| {
                let s = 0.1 * k as f64;
                (s, moving(Vec3::X * 6.0 * s as f32, Vec3::X * 6.0, true))
            })),
            Box::new(|t: f64| Vec3::X * 6.0 * (0.4 - t as f32)) as Box<dyn Fn(f64) -> Vec3>,
        );
        for (name, (buffer, truth)) in [("braking", braking), ("steady", steady)] {
            let last = *buffer.points().last().unwrap();
            let sent = last.velocity.unwrap();
            for t in millis(0.2, 1.0) {
                let without = last.position + sent * first_order_travel(t - 0.2);
                let error = (pose_at(&buffer, t, EdgeMode::default()).position - truth(t)).length();
                let before = (without - truth(t)).length();
                assert!(
                    error <= before + 1e-4,
                    "{name} t {t}: {error} m vs {before} m"
                );
            }
        }
    }

    const LAUNCH: Vec3 = Vec3::new(4.0, JUMP_SPEED, 0.0);

    /// A jump from the floor at 0 sampled every 100 ms up to `last`·0.1 s.
    fn jump(last: usize) -> SampleBuffer {
        jump_at(LAUNCH, last)
    }

    /// The same jump made on the spot.
    const STRAIGHT_UP: Vec3 = Vec3::new(0.0, JUMP_SPEED, 0.0);

    /// [`jump`] taking off at `launch`.
    fn jump_at(launch: Vec3, last: usize) -> SampleBuffer {
        let mut samples = vec![(0.0, moving(Vec3::ZERO, Vec3::X * launch.x, true))];
        for k in 1..=last {
            let s = 0.1 * k as f64;
            let (position, velocity) = ballistic(s, Vec3::ZERO, launch);
            samples.push((s, airborne(position, velocity, 1)));
        }
        buffer_of(samples)
    }

    /// Height at `t` with no acceleration carried on past the newest point: its vertical
    /// velocity for 100 ms, then the fade, not under `floor`.
    fn first_order_height(buffer: &SampleBuffer, t: f64, floor: f32) -> f32 {
        let last = buffer.points().last().unwrap();
        let rise = last.velocity.unwrap().y * first_order_travel(t - last.s);
        (last.position.y + rise).max(floor)
    }

    #[test]
    fn a_stalled_rise_straight_up_slows_to_its_apex_and_holds_it() {
        // A jump on the spot whose rise stalled after the sample at 0.3 s, rising at 2.9 m/s,
        // 145 ms under its apex: it slows straight back along its course, so it is braking.
        let buffer = jump_at(STRAIGHT_UP, 3);
        let apex = JUMP_SPEED * JUMP_SPEED / (2.0 * -GRAVITY);
        let truth = |t: f64| ballistic(t, Vec3::ZERO, STRAIGHT_UP).0.y;
        let mut previous = f32::MIN;
        for t in millis(0.3, 1.5) {
            let y = pose_at(&buffer, t, EdgeMode::default()).position.y;
            assert!(y <= apex + 1e-4, "t {t}: {y} m over the apex at {apex} m");
            assert!(y >= previous, "t {t}: sinks from {previous} m to {y} m");
            assert!(y <= first_order_height(&buffer, t, 0.0) + 1e-5, "t {t}");
            if t <= 0.4 {
                assert!((y - truth(t)).abs() <= 1e-3, "t {t}: {y} m vs {}", truth(t));
            }
            previous = y;
        }

        // Early in a slower rise, 8 then 7 m/s up, 3.2 m under its apex: the fade still holds it
        // under the velocity alone.
        let buffer = buffer_of([
            (0.0, airborne(Vec3::ZERO, Vec3::Y * 8.0, 1)),
            (0.1, airborne(Vec3::Y * 0.75, Vec3::Y * 7.0, 1)),
        ]);
        let mut previous = f32::MIN;
        for t in millis(0.1, 1.5) {
            let y = pose_at(&buffer, t, EdgeMode::default()).position.y;
            assert!(
                y <= first_order_height(&buffer, t, 0.0) + 1e-5,
                "t {t}: {y} m"
            );
            assert!(y >= previous, "t {t}: sinks from {previous} m to {y} m");
            previous = y;
        }
    }

    /// A jump on the run slows across its course, not back along it: its stalled rise runs on
    /// along its velocity like any other run-on, over its apex.
    #[test]
    fn a_stalled_rise_on_the_run_runs_on_along_its_velocity() {
        let buffer = jump(3);
        let last = *buffer.points().last().unwrap();
        for t in millis(0.3, 1.5) {
            let pose = pose_at(&buffer, t, EdgeMode::default());
            let travel = first_order_travel(t - last.s);
            let straight = last.position + last.velocity.unwrap() * travel;
            assert!((pose.position - straight).length() < 1e-4, "t {t}");
        }
    }

    #[test]
    fn a_double_jump_at_the_apex_of_a_stalled_rise_is_not_drawn_under_the_newest_sample() {
        // The rise of `a_stalled_rise_straight_up_slows_to_its_apex_and_holds_it`, whose player
        // jumps again at the apex.
        let buffer = jump_at(STRAIGHT_UP, 3);
        let last = *buffer.points().last().unwrap();
        let at_apex = 0.3 + f64::from(last.velocity.unwrap().y / -GRAVITY);
        let (apex, _) = ballistic(at_apex, Vec3::ZERO, STRAIGHT_UP);
        let truth = |t: f64| {
            if t < at_apex {
                ballistic(t, Vec3::ZERO, STRAIGHT_UP).0.y
            } else {
                ballistic(t - at_apex, apex, STRAIGHT_UP).0.y
            }
        };
        for t in millis(0.3, 1.0) {
            let y = pose_at(&buffer, t, EdgeMode::default()).position.y;
            let without = first_order_height(&buffer, t, 0.0);
            // Between the newest sample and the velocity alone, so no further off the new jump
            // than the hold at the apex.
            assert!(last.position.y <= y && y <= without + 1e-5, "t {t}: {y} m");
            if t <= at_apex {
                assert!((y - truth(t)).abs() <= 0.01, "t {t}: {y} m vs {}", truth(t));
            }
        }
    }

    #[test]
    fn a_sample_held_up_on_its_way_does_not_inflate_the_pair_s_acceleration() {
        // The braking jog, its positions on the position grid, whose middle sample reaches the
        // server 50 ms late, halving the newest pair's server gap. The buffer resolves the
        // positions along that gap within half a grid step, so the chord restores only part of
        // it: the jog halts within half a grid step of its stop, 10 cm on, not 5 cm short.
        let buffer = buffer_of((0..3).map(|k| {
            let s = 0.1 * k as f64;
            let t = s as f32;
            let position = quantize(Vec3::X * (6.0 * t - 10.0 * t * t));
            let stamp = if k == 1 { s + 0.05 } else { s };
            let pose = Pose {
                half_step: HALF_STEP,
                ..moving(position, Vec3::X * (6.0 - 20.0 * t), true)
            };
            (stamp, pose)
        }));
        let last = buffer.points().last().unwrap().position.x;
        let halt = pose_at(&buffer, 0.6, EdgeMode::default()).position.x - last;
        assert!(
            (0.1 - HALF_STEP.x..=0.1).contains(&halt),
            "{halt} m on, the stop 0.1 m on"
        );
    }

    #[test]
    fn a_turn_or_a_rounding_is_not_carried_on_as_braking() {
        // Losing 1.1 m/s while swinging 31° round, and losing 0.4 m/s straight back, a sent
        // speed's rounding: the velocity alone, then the fade.
        for (name, previous, current) in [
            ("turn", Vec3::new(4.0, 0.0, 0.0), Vec3::new(2.5, 0.0, 1.5)),
            (
                "rounding",
                Vec3::new(6.0, 0.0, 0.0),
                Vec3::new(5.6, 0.0, 0.0),
            ),
        ] {
            let end = (previous + current) * 0.05;
            let buffer = buffer_of([
                (0.0, moving(Vec3::ZERO, previous, true)),
                (0.1, moving(end, current, true)),
            ]);
            for t in millis(0.1, 1.0) {
                let position = pose_at(&buffer, t, EdgeMode::default()).position;
                let without = end + current * first_order_travel(t - 0.1);
                assert!(
                    (position - without).length() <= 1e-5,
                    "{name} t {t}: {position} vs {without}"
                );
            }
        }
    }

    /// The newest pair of a velocity `previous` then `current` 100 ms apart, on the ground or
    /// in the air, its chord under a constant acceleration.
    fn pair(previous: Vec3, current: Vec3, grounded: bool) -> SampleBuffer {
        let pose = |position, velocity| {
            if grounded {
                moving(position, velocity, true)
            } else {
                airborne(position, velocity, 1)
            }
        };
        buffer_of([
            (0.0, pose(Vec3::ZERO, previous)),
            (0.1, pose((previous + current) * 0.05, current)),
        ])
    }

    #[test]
    fn a_hard_brake_or_a_sharply_slowing_rise_halts_at_its_stop() {
        // A run braking at 90 m/s², 12 then 3 m/s, whose stop 5 cm on is lost, and a jump whose
        // rise slows at 60 m/s², 9 then 3 m/s up, stalled 7.5 cm under its apex: neither goes on
        // at the sent speed for 0.2 s.
        for (name, previous, current, grounded, stop) in [
            ("run", Vec3::X * 12.0, Vec3::X * 3.0, true, 0.05),
            ("rise", Vec3::Y * 9.0, Vec3::Y * 3.0, false, 0.075),
        ] {
            let buffer = pair(previous, current, grounded);
            let last = buffer.points().last().unwrap().position;
            let course = current.normalize();
            for t in millis(0.1, 1.0) {
                let on = (pose_at(&buffer, t, EdgeMode::default()).position - last).dot(course);
                assert!(
                    on <= stop + 1e-4,
                    "{name} t {t}: {on} m on, stop {stop} m on"
                );
            }
            let settled = (pose_at(&buffer, 0.5, EdgeMode::default()).position - last).dot(course);
            assert!((settled - stop).abs() <= 1e-4, "{name}: {settled} m on");
        }
    }

    #[test]
    fn a_speed_set_outright_goes_no_further_than_the_line_and_lags_it_by_at_most_v_0_2() {
        // A run set from 6 to 1 m/s and a rise set from 9 to 2 m/s up in 100 ms, each of which
        // then keeps its new speed: the pair reads as braking, so the body halts early instead,
        // between the newest point and the line, behind it by no more than the line's 0.2 s.
        for (name, previous, current, grounded) in [
            ("run", Vec3::X * 6.0, Vec3::X, true),
            ("rise", Vec3::Y * 9.0, Vec3::Y * 2.0, false),
        ] {
            let buffer = pair(previous, current, grounded);
            let last = buffer.points().last().unwrap().position;
            let course = current.normalize();
            for t in millis(0.1, 1.0) {
                let on = (pose_at(&buffer, t, EdgeMode::default()).position - last).dot(course);
                let line = current.length() * first_order_travel(t - 0.1);
                assert!(
                    (-1e-6..=line + 1e-5).contains(&on),
                    "{name} t {t}: {on} m vs {line} m"
                );
                assert!(line - on <= current.length() * 0.2 + 1e-5, "{name} t {t}");
            }
        }
    }

    #[test]
    fn a_pair_across_a_landing_a_jump_a_glide_a_pause_or_a_teleport_is_not_carried_on() {
        // Each newest pair travels its trapezoid and loses 3 m/s straight back, which a regular
        // pair carries on as braking. A pair across a pause that does not travel its trapezoid
        // drops its velocity instead (see the stop sent late below).
        let pose = |x: f32, velocity: Vec3, grounded: bool, jump_count: u32, announced| Pose {
            jump_count,
            announced,
            ..moving(Vec3::new(x, 1.0, 0.0), velocity, grounded)
        };
        let (falling, running, slow) = (Vec3::new(6.0, -3.0, 0.0), Vec3::X * 6.0, Vec3::X * 3.0);
        let (air, glide) = (Announced::Jump, Announced::Glide);
        let none = Announced::None;
        let delta = SampleKind::Delta;
        let cases = [
            ("landing", falling, false, air, true, 1, none, 0.1, delta),
            ("jump", falling, false, air, false, 2, air, 0.1, delta),
            (
                "glide opening",
                falling,
                false,
                air,
                false,
                1,
                glide,
                0.1,
                delta,
            ),
            (
                "glide closing",
                falling,
                false,
                glide,
                false,
                1,
                air,
                0.1,
                delta,
            ),
            ("pause", running, true, none, true, 0, none, 0.5, delta),
            (
                "teleport",
                running,
                true,
                none,
                true,
                0,
                none,
                0.1,
                SampleKind::Teleport,
            ),
        ];
        for (
            name,
            first,
            first_grounded,
            first_announced,
            grounded,
            jump_count,
            announced,
            s,
            kind,
        ) in cases
        {
            let mut buffer = SampleBuffer::new();
            let travel = 0.5 * (first.x + slow.x) * s as f32;
            let first = pose(0.0, first, first_grounded, 1, first_announced);
            buffer.insert(sample(0.0, SampleKind::Delta, first));
            let newest = pose(travel, slow, grounded, jump_count, announced);
            buffer.insert(sample(s, kind, newest));
            let last = *buffer.points().last().unwrap();
            for t in millis(s, s + 1.0) {
                let x = pose_at(&buffer, t, EdgeMode::default()).position.x;
                let without = last.position.x + slow.x * first_order_travel(t - s);
                assert!(
                    (x - without).abs() <= 1e-5,
                    "{name} t {t}: {x} m vs {without} m"
                );
            }
        }
    }

    #[test]
    fn a_steady_run_across_lost_samples_is_carried_on() {
        // A run at 7 m/s along −z sampled every 0.1 s, then 0.4 s of lost samples: the pair spans
        // a pause, travels its trapezoid and goes on at the newest velocity, then the fade.
        let run = Vec3::Z * -7.0;
        let buffer =
            buffer_of([0.0, 0.1, 0.2, 0.6].map(|s| (s, moving(run * s as f32, run, true))));
        let last = *buffer.points().last().unwrap();
        assert!(!last.continuous);
        for t in millis(0.6, 1.6) {
            let position = pose_at(&buffer, t, EdgeMode::default()).position;
            let without = last.position + run * first_order_travel(t - 0.6);
            assert!(
                (position - without).length() <= 1e-5,
                "t {t}: {position} vs {without}"
            );
        }
    }

    #[test]
    fn a_steady_run_or_a_speed_set_outright_from_rest_is_carried_on() {
        // A steady run, and a start from a sample at rest whose 6 m/s is set at once and covers
        // 5 cm of the pair's 30 cm trapezoid: both go on at the newest velocity, then the fade.
        let run = Vec3::new(4.0, 0.0, -5.0);
        let steady = buffer_of((0..3).map(|k| {
            let s = 0.1 * k as f64;
            (s, moving(run * s as f32, run, true))
        }));
        let start = buffer_of([
            (0.0, moving(Vec3::ZERO, Vec3::ZERO, true)),
            (0.1, moving(Vec3::X * 0.05, Vec3::X * 6.0, true)),
        ]);
        for (name, buffer) in [("steady", steady), ("start", start)] {
            let last = *buffer.points().last().unwrap();
            let sent = last.velocity.unwrap();
            for t in millis(last.s, last.s + 1.0) {
                let position = pose_at(&buffer, t, EdgeMode::default()).position;
                let without = last.position + sent * first_order_travel(t - last.s);
                assert!(
                    (position - without).length() <= 1e-5,
                    "{name} t {t}: {position} vs {without}"
                );
            }
        }
    }

    #[test]
    fn a_pair_across_an_apex_that_falls_faster_than_its_trapezoid_keeps_falling() {
        // 200 ms across the apex, 4.24 m/s up then 1.24 m/s down, rising 5 cm where a constant
        // acceleration would rise 30 cm, standing and jogging at 3 m/s: the fall and the jog go
        // on.
        for jog in [0.0, 3.0] {
            let buffer = buffer_of([
                (0.0, airborne(Vec3::Y * 0.745, Vec3::new(jog, 4.24, 0.0), 1)),
                (
                    0.2,
                    airborne(
                        Vec3::new(jog * 0.2, 0.795, 0.0),
                        Vec3::new(jog, -1.24, 0.0),
                        1,
                    ),
                ),
            ]);
            let last = *buffer.points().last().unwrap();
            for t in millis(0.2, 1.0) {
                let position = pose_at(&buffer, t, EdgeMode::default()).position;
                let without = last.position + last.velocity.unwrap() * first_order_travel(t - 0.2);
                assert!(
                    (position - without).length() <= 1e-5,
                    "jog {jog} t {t}: {position} vs {without}"
                );
            }
        }
    }

    #[test]
    fn the_extrapolation_never_goes_further_than_the_velocity_alone() {
        // Every pair of velocities on a grid, on the ground and in the air, the newest sample on
        // time or held up 50 ms on its predecessor: on each axis the body stays between the
        // newest point and where the velocity alone takes it, its path is no longer, and its
        // velocity is its path's slope. Pairs such as 4 then 3 or 3 then 2 m/s halt after the
        // first 100 ms, under the fade.
        let values = [-8.0, -3.0, 0.0, 2.0, 3.0, 4.0, 6.0];
        let mut grid = Vec::new();
        for x in values {
            for y in values {
                for z in [0.0, 2.5] {
                    grid.push(Vec3::new(x, y, z));
                }
            }
        }
        let pose = |position: Vec3, velocity: Vec3, grounded: bool| {
            if grounded {
                moving(position, velocity, true)
            } else {
                airborne(position, velocity, 1)
            }
        };
        let start = Vec3::Y * 5.0;
        for &previous in &grid {
            for &current in &grid {
                for grounded in [true, false] {
                    for s in [0.1, 0.05] {
                        let end = start + (previous + current) * 0.05;
                        let buffer = buffer_of([
                            (0.0, pose(start, previous, grounded)),
                            (s, pose(end, current, grounded)),
                        ]);
                        let last = *buffer.points().last().unwrap();
                        let mut sent = current;
                        if grounded {
                            sent.y = 0.0;
                        }
                        let (mut walked, mut from) = (0.0, last.position);
                        let mut was = sent;
                        let case = format!("{previous} to {current}, grounded {grounded}, s {s}");
                        for t in millis(s, s + 1.0) {
                            let CurvePose {
                                position, velocity, ..
                            } = pose_at(&buffer, t, EdgeMode::default());
                            let off = position - last.position;
                            let without = sent * first_order_travel(t - s);
                            let slope = (position - from) / 0.001;
                            if t > s {
                                assert!(
                                    (slope - 0.5 * (was + velocity)).length() <= 0.1,
                                    "{case}, t {t}: slope {slope}, velocity {velocity}"
                                );
                                was = velocity;
                            }
                            for axis in 0..3 {
                                assert!(
                                    off[axis] * without[axis] >= -1e-6
                                        && off[axis].abs() <= without[axis].abs() + 1e-5,
                                    "{case}, t {t}: {off} vs {without}"
                                );
                            }
                            walked += (position - from).length();
                            from = position;
                            assert!(walked <= without.length() + 1e-4, "{case}, t {t}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_start_after_rest_does_not_step_back_first() {
        // The first moving sample 5 mm from the rest spot at a 2 m/s walk, too slow a change to
        // be an edge: the start's length is clamped to a frame, longer than the 5 ms the sent
        // speed asks for.
        let first = Vec3::new(0.005, 0.0, 0.0);
        let samples = [
            (0.0, moving(Vec3::ZERO, Vec3::ZERO, true)),
            (5.0, moving(first, Vec3::X * 2.0, true)),
            (5.1, moving(first + Vec3::X * 0.2, Vec3::X * 2.0, true)),
        ];
        let buffer = buffer_of(samples);
        let mut previous = 0.0f32;
        for k in 0..=2000 {
            let t = 4.98 + 1e-5 * f64::from(k);
            let x = pose_at(&buffer, t, EdgeMode::default()).position.x;
            assert!(x >= previous - 1e-7, "t {t}: {x} after {previous}");
            previous = x;
        }
    }

    #[test]
    fn a_start_after_rest_does_not_crawl() {
        let speed = 3.0;
        // The first moving sample 50 ms after the sender started.
        let first = Vec3::new(speed * 0.05, 0.0, 0.0);
        let mut samples = vec![(0.0, moving(Vec3::ZERO, Vec3::ZERO, true))];
        for k in 0..6 {
            let position = first + Vec3::X * speed * 0.1 * k as f32;
            samples.push((
                5.0 + 0.1 * k as f64,
                moving(position, Vec3::X * speed, true),
            ));
        }
        let buffer = buffer_of(samples);
        for edge in MODES {
            let at = |t| pose_at(&buffer, t, edge).position.x;
            assert_eq!(at(4.8), 0.0, "{edge:?} stands until the start");
            let start = millis(0.0, 5.0).find(|&t| at(t) > 0.01).unwrap();
            assert!(start > 4.85, "{edge:?} left at {start}");
            let mean = (at(start + 0.3) - at(start)) / 0.3;
            assert!((mean - speed).abs() <= 0.2 * speed, "{edge:?} {mean} m/s");
        }
    }

    /// The first moving state after a rest, on the position grid: the sender started 7 mm along
    /// -z at 0.4 m/s, and the grid puts it half a step off on both axes. The start is not read
    /// from the grid's error: the avatar leaves the spot it stood on no earlier than the sender
    /// did and does not slide across its course.
    #[test]
    fn a_start_after_rest_on_the_grid_does_not_start_early_or_sideways() {
        let rest = quantize(Vec3::new(14.9, 0.0, -25.13));
        let observed = rest + Vec3::new(HALF_STEP.x, 0.0, -HALF_STEP.z);
        let on_grid = |position, velocity| Pose {
            half_step: HALF_STEP,
            ..moving(position, velocity, true)
        };
        let s_b = 1.0;
        let buffer = buffer_of([
            (0.0, on_grid(rest, Vec3::ZERO)),
            (s_b, on_grid(observed, Vec3::new(0.0, 0.0, -0.4))),
        ]);
        for edge in MODES {
            let at = |t| pose_at(&buffer, t, edge).position;
            let moved = at(s_b - 0.034).distance(rest);
            assert!(moved < 0.005, "{edge:?} left {moved} m early");
            for t in millis(s_b - 0.1, s_b) {
                let sideways = (at(t).x - rest.x).abs();
                assert!(sideways < 0.005, "{edge:?} at {t}: {sideways} m across");
            }
        }
    }

    /// The fastest the path moves over `[from, to]`, m/s.
    fn fastest(buffer: &SampleBuffer, from: f64, to: f64) -> f32 {
        millis(from, to)
            .map(|t| pose_at(buffer, t, EdgeMode::default()).velocity.length())
            .fold(0.0f32, f32::max)
    }

    #[test]
    fn a_start_after_a_gap_runs_the_hidden_path_at_most_1_7_times_the_sender_s_speed() {
        // A jog at 5 m/s along x, its stop sent at 0.4 s, and nothing more until a state 8 m on
        // at 2.4 s, jogging again: the start the buffer adds runs those 8 m at most 1.7 × 5 m/s,
        // not in 0.1 s, and starts after the stop.
        let jog = Vec3::X * 5.0;
        let stop = Vec3::X * 1.75;
        let buffer = buffer_of(
            (0..4)
                .map(|k| {
                    let s = 0.1 * k as f64;
                    (s, moving(jog * s as f32, jog, true))
                })
                .chain([
                    (0.4, moving(stop, Vec3::ZERO, true)),
                    (2.4, moving(stop + Vec3::X * 8.0, jog, true)),
                ]),
        );
        let start = buffer.points().iter().find(|p| p.synthetic).unwrap().s;
        assert!(start >= 0.4, "starts at {start}, before the stop");
        let drawn = fastest(&buffer, 0.4, 2.4);
        assert!(drawn <= 1.7 * 5.0 + 0.01, "drawn at {drawn} m/s");

        // Standing, then a state 8 m on 2 s later sent at 1 m/s: the gap's chord, 4 m/s, is the
        // sender's speed, and a start from rest within 1.7 times it would begin before the gap
        // did, so the pair is drawn across the whole gap.
        let buffer = buffer_of([
            (0.0, moving(Vec3::ZERO, Vec3::ZERO, true)),
            (2.0, moving(Vec3::X * 8.0, Vec3::X, true)),
        ]);
        assert!(buffer.points().iter().all(|p| !p.synthetic && p.s >= 0.0));
        let drawn = fastest(&buffer, 0.0, 2.0);
        assert!(drawn <= 1.7 * 4.0 + 0.01, "drawn at {drawn} m/s");
    }

    /// A jump count that changes between two grounded samples (a sender's jump clip ending) is
    /// no edge: the walk is drawn as it is without the change.
    #[test]
    fn a_count_changed_on_the_ground_is_no_edge() {
        // Slowing from 2 to 1 m/s over a pair whose chord is shorter than the speeds say: an
        // edge would end the segment on the slope `2·chord − v0`, not the sent one.
        let walk = |counts: [u32; 2]| {
            buffer_of([
                (
                    0.0,
                    Pose {
                        jump_count: counts[0],
                        ..moving(Vec3::ZERO, Vec3::X * 2.0, true)
                    },
                ),
                (
                    0.1,
                    Pose {
                        jump_count: counts[1],
                        ..moving(Vec3::X * 0.1, Vec3::X, true)
                    },
                ),
            ])
        };
        let (kept, ended) = (walk([2, 2]), walk([2, 0]));
        for t in millis(0.0, 0.099) {
            for edge in MODES {
                assert_eq!(pose_at(&ended, t, edge), pose_at(&kept, t, edge), "{t}");
            }
        }
    }

    #[test]
    fn the_heading_follows_a_steady_turn_without_steps() {
        // A steady turn at 90°/s, sampled at 10 Hz.
        let rate = FRAC_PI_2;
        let samples = (0..=10).map(|k| {
            let s = 0.1 * k as f64;
            let pose = Pose {
                yaw: rate * s as f32,
                ..moving(Vec3::X * s as f32, Vec3::X, true)
            };
            (s, pose)
        });
        let buffer = buffer_of(samples);
        let yaw = |t: f64| {
            evaluate(
                buffer.points(),
                t,
                EdgeMode::default(),
                EXTRAPOLATE_REACH_SECS,
            )
            .unwrap()
            .yaw
        };
        let worst_error = millis(0.0, 1.0)
            .map(|t| (yaw(t) - rate * t as f32).abs())
            .fold(0.0f32, f32::max)
            .to_degrees();
        let worst_jump = (1..10)
            .map(|k| {
                let s = 0.1 * k as f64;
                (yaw(s + 1e-4) - yaw(s - 1e-4)).abs()
            })
            .fold(0.0f32, f32::max)
            .to_degrees();
        assert!(worst_error < 0.1, "{worst_error}°");
        assert!(worst_jump < 0.1, "{worst_jump}°");
    }

    #[test]
    fn smooth_yaw_does_not_overshoot_a_stepped_turn() {
        let step = 2.83f32.to_radians();
        let yaws = [0.0, step, 2.0 * step, 2.0 * step, 2.0 * step];
        let samples = yaws.iter().enumerate().map(|(k, &yaw)| {
            let pose = Pose {
                yaw,
                ..moving(Vec3::ZERO, Vec3::ZERO, true)
            };
            (0.1 * k as f64, pose)
        });
        let buffer = buffer_of(samples);
        for t in millis(0.0, 0.4) {
            let yaw = pose_at(&buffer, t, EdgeMode::default()).yaw;
            let k = ((t / 0.1) as usize).min(3);
            let (low, high) = (yaws[k].min(yaws[k + 1]), yaws[k].max(yaws[k + 1]));
            assert!(yaw >= low - 1e-6 && yaw <= high + 1e-6, "t {t}: {yaw}");
        }
    }

    #[test]
    fn smooth_yaw_turns_the_short_way_across_the_back() {
        let samples = [170.0f32, -170.0]
            .into_iter()
            .enumerate()
            .map(|(k, degrees)| {
                let pose = Pose {
                    yaw: degrees.to_radians(),
                    ..moving(Vec3::ZERO, Vec3::ZERO, true)
                };
                (0.1 * k as f64, pose)
            });
        let buffer = buffer_of(samples);
        let midway = pose_at(&buffer, 0.05, EdgeMode::default()).yaw;
        assert!(
            midway.abs() > 179f32.to_radians(),
            "{}",
            midway.to_degrees()
        );
    }

    #[test]
    fn without_velocities_the_path_runs_through_the_samples() {
        let velocity = Vec3::new(2.0, 0.0, 1.0);
        let samples = (0..5).map(|k| {
            let pose = Pose {
                position: velocity * 0.2 * k as f32,
                ..Pose::default()
            };
            (0.2 * k as f64, pose)
        });
        let mut buffer = SampleBuffer::new();
        for (s, pose) in samples {
            buffer.insert(sample(s, SampleKind::Delta, pose));
        }
        for t in millis(0.0, 0.8) {
            let pose = pose_at(&buffer, t, EdgeMode::default());
            assert!(
                (pose.position - velocity * t as f32).length() < 1e-4,
                "t {t}"
            );
        }
        // Past the end it goes on at the last chord.
        let ahead = pose_at(&buffer, 0.85, EdgeMode::default());
        assert!((ahead.velocity - velocity).length() < 1e-4);
    }

    #[test]
    fn a_discontinuity_holds_and_then_snaps() {
        let mut buffer = SampleBuffer::new();
        let here = Vec3::new(1.0, 0.0, 1.0);
        let there = Vec3::new(41.0, 0.0, 1.0);
        let nearby = Vec3::new(43.0, 0.0, 1.0);
        buffer.insert(sample(
            0.0,
            SampleKind::Delta,
            moving(here, Vec3::ZERO, true),
        ));
        buffer.insert(sample(
            0.1,
            SampleKind::Delta,
            moving(there, Vec3::ZERO, true),
        ));
        buffer.insert(sample(
            0.2,
            SampleKind::Teleport,
            moving(nearby, Vec3::ZERO, true),
        ));
        let at = |t| pose_at(&buffer, t, EdgeMode::default()).position;
        assert_eq!(at(0.099), here);
        assert_eq!(at(0.1), there);
        assert_eq!(at(0.199), there);
        assert_eq!(at(0.2), nearby);
    }

    // The visual offset.

    struct Arrival {
        r: f64,
        sample: crate::remote_timeline::Sample,
    }

    /// A walker on a curve, `x = 4·s`, `z = sin(2·s)`, sent at 10 Hz and received 20 ms later,
    /// except that the samples of `[1.0, 1.6]` are held up and all arrive at `5/3` s.
    fn walker() -> Vec<Arrival> {
        (0..=35)
            .map(|k| {
                let s = 0.1 * k as f64;
                let position = Vec3::new(4.0 * s as f32, 0.0, (2.0 * s).sin() as f32);
                let velocity = Vec3::new(4.0, 0.0, 2.0 * (2.0 * s).cos() as f32);
                let held = (1.0 - 1e-9..=1.6 + 1e-9).contains(&s);
                let r = if held { 10.0 / 6.0 } else { s + 0.02 };
                Arrival {
                    r,
                    sample: sample(s, SampleKind::Delta, moving(position, velocity, true)),
                }
            })
            .collect()
    }

    /// Plays `arrivals` at `fps` with a fixed delay of 150 ms that becomes 350 ms at `2.5` s (a
    /// hard reset), returning the frame times and poses. Nothing is in a run-on's way.
    fn play(fps: u32, arrivals: &[Arrival], until: f64) -> Vec<(f64, RenderedPose)> {
        play_over(fps, arrivals, until, None)
    }

    /// [`play`] over a flat `ground`, which stops a run-on from above it.
    fn play_over(
        fps: u32,
        arrivals: &[Arrival],
        until: f64,
        ground: Option<f32>,
    ) -> Vec<(f64, RenderedPose)> {
        let mut buffer = SampleBuffer::new();
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let mut pending = arrivals.iter().peekable();
        let dt = 1.0 / f64::from(fps);
        let mut delay = 0.15;
        let mut frames = Vec::new();
        for k in 0..=(until * f64::from(fps)).round() as u32 {
            let now = f64::from(k) / f64::from(fps);
            while let Some(arrival) = pending.next_if(|a| a.r <= now + 1e-9) {
                buffer.insert(arrival.sample);
            }
            let reset = now >= 2.5 - 1e-9 && delay < 0.3;
            if reset {
                delay = 0.35;
            }
            let step = PlayheadStep {
                t_play: now - delay,
                rate: 1.0,
                hard_reset: reset,
            };
            let blocked = sampler
                .run_on(&buffer, step.t_play)
                .zip(ground)
                .map_or(Blocked::default(), |(run_on, ground)| {
                    run_on.over_flat_ground(ground)
                });
            if let Some(pose) = sampler.sample_on(&buffer, &step, dt, in_view, blocked) {
                frames.push((now, pose));
            }
        }
        frames
    }

    #[test]
    fn the_offset_moves_the_same_at_30_60_and_144_fps() {
        let arrivals = walker();
        let runs: Vec<_> = [30, 60, 144]
            .into_iter()
            .map(|fps| (fps, play(fps, &arrivals, 3.5)))
            .collect();
        let largest = runs[1]
            .1
            .iter()
            .map(|(_, pose)| pose.offset.length())
            .fold(0.0f32, f32::max);
        assert!(
            largest > 0.5,
            "the stall and the reset move the path: {largest} m"
        );
        // Times every run draws a frame at.
        let common = |frames: &[(f64, RenderedPose)]| -> Vec<(f64, Vec3)> {
            frames
                .iter()
                .filter(|(now, _)| ((now * 6.0).round() - now * 6.0).abs() < 1e-9)
                .map(|&(now, pose)| (now, pose.position))
                .collect()
        };
        let reference = common(runs[0].1.as_slice());
        assert!(reference.len() > 15);
        for (fps, frames) in &runs[1..] {
            let other = common(frames.as_slice());
            assert_eq!(other.len(), reference.len());
            // Exact but where an offset closes at its cap, which is stepped at 480 Hz, or the
            // drawn speed's cap holds a frame's step: there within two millimetres.
            for ((now, a), (_, b)) in reference.iter().zip(&other) {
                assert!((*a - *b).length() < 2e-3, "{fps} fps at {now}: {a} vs {b}");
            }
        }
    }

    #[test]
    fn leaving_an_extrapolation_does_not_jump_and_converges() {
        let arrivals = walker();
        let frames = play(60, &arrivals, 2.49);
        let burst = frames
            .iter()
            .position(|(now, _)| *now >= 10.0 / 6.0 - 1e-9)
            .unwrap();
        let (before, after) = (frames[burst - 1].1, frames[burst].1);
        assert!(before.extrapolating && !after.extrapolating);
        let walk = 4.5 / 60.0;
        assert!(
            (after.position - before.position).length() <= walk + 1e-3,
            "jumped {} m",
            (after.position - before.position).length()
        );
        assert!(after.offset.length() > 0.5);
        // The gait follows the path, not the correction.
        let truth = Vec3::new(4.0, 0.0, 2.0 * (2.0 * (10.0 / 6.0 - 0.15f64)).cos() as f32);
        assert!(
            (after.velocity - truth).length() < 0.05,
            "{}",
            after.velocity
        );
        assert!(after.yaw.is_finite());
        // The drawn speed's cap leaves the offset 0.3 times the walker's speed to close at. By the
        // last frame before the hard reset, 0.82 s on, less than 40 % of it is left.
        let settled = frames.last().unwrap().1;
        assert!(
            settled.offset.length() < 0.4 * after.offset.length(),
            "{} of {}",
            settled.offset,
            after.offset
        );
    }

    /// Switching how the path is drawn mid-segment moves the path under the avatar: the frame of
    /// the switch draws the avatar where the old segments would have, the difference becomes a
    /// correction, and the avatar settles onto the new segments on the spring.
    #[test]
    fn switching_the_segments_mid_path_settles_instead_of_popping() {
        let arrivals: Vec<Arrival> = walker()
            .into_iter()
            .map(|a| Arrival {
                r: a.sample.server_secs + 0.02,
                ..a
            })
            .collect();
        let mut buffer = SampleBuffer::new();
        let mut kept = PoseSampler::new(EdgeMode::default());
        let mut switched = PoseSampler::new(EdgeMode::default());
        let mut pending = arrivals.iter().peekable();
        let dt = 1.0 / 60.0;
        let switch_at = 60;
        for k in 0..=120 {
            let now = f64::from(k) * dt;
            while let Some(arrival) = pending.next_if(|a| a.r <= now + 1e-9) {
                buffer.insert(arrival.sample);
            }
            if k == switch_at {
                switched.tune(Shaping {
                    edge: EdgeMode::Straight,
                    ..Shaping::default()
                });
            }
            let step = PlayheadStep {
                t_play: now - 0.15,
                rate: 1.0,
                hard_reset: false,
            };
            let (Some(a), Some(b)) = (
                kept.sample(&buffer, &step, dt, in_view),
                switched.sample(&buffer, &step, dt, in_view),
            ) else {
                continue;
            };
            let straight = pose_at(&buffer, step.t_play, EdgeMode::Straight).position;
            if k == switch_at {
                // the segments differ here by more than a pop would hide
                assert!((a.position - straight).length() > 2e-3, "{k}");
                assert!(
                    (a.position - b.position).length() < 1e-5,
                    "the switch moved the avatar {} m at once",
                    (a.position - b.position).length()
                );
                assert!(b.offset.length() > 2e-3, "{}", b.offset);
            }
            if k == 120 {
                // 1 s on the spring has settled it onto the straight segments
                assert!((b.position - straight).length() < 1e-3, "{}", b.offset);
                assert_eq!(switched.snaps(), 0);
            }
        }
    }

    /// A spring holding a correction of `offset` moving at `velocity`.
    fn settling(offset: DVec3, velocity: DVec3) -> Settling {
        let mut spring = Settling::default();
        spring.correct(offset, velocity);
        spring
    }

    /// A frame of 300 s (a hidden tab) settles an offset as a frame of half a second does, in a
    /// half second's capped steps rather than 144 000 of them; the rest closes over the next
    /// frames.
    #[test]
    fn a_long_frame_settles_as_half_a_second() {
        let settled = |dt: f64| {
            let mut sampler = PoseSampler::new(EdgeMode::default());
            sampler.correct(DVec3::X * 20.0, DVec3::ZERO, 0.0, PathSpeeds::default());
            sampler.settle(PathSpeeds::default(), Vec3::ZERO, dt);
            sampler.offset.offset
        };
        assert_eq!(settled(300.0), settled(SETTLE_MAX_SECS));
        // still closing at its cap
        assert!(settled(300.0).x > 10.0, "{}", settled(300.0));
        assert_eq!(settle_steps(300.0), 240);
    }

    #[test]
    fn the_spring_settles_in_0_3_s_and_splits_exactly() {
        // From rest: 53% left after 0.1 s, 5% after 0.3 s, and at its fastest, 63 ms in, it moves
        // 5.8 times its size a second.
        let after = |t: f64| {
            let mut spring = settling(DVec3::X, DVec3::ZERO);
            spring.settle(OFFSET_RATE, f64::INFINITY, t);
            spring
        };
        assert!((after(0.1).offset.x - 0.531).abs() < 1e-3);
        assert!((after(0.3).offset.x - 0.050).abs() < 1e-3);
        assert!((after(1.0 / OFFSET_RATE).velocity.x + 5.81).abs() < 0.01);
        // At rest, toward the path, closing faster than the spring returns, away from it, across
        // it, and closing fast with a fast drift across it.
        for (x, v) in [
            (DVec3::X * 0.3, DVec3::ZERO),
            (DVec3::X, DVec3::X * -2.0),
            (DVec3::X * 0.1, DVec3::X * -8.0),
            (DVec3::X * -0.5, DVec3::X * -3.0),
            (DVec3::X * 0.5, DVec3::Z * 3.0),
            (DVec3::X * 0.3, DVec3::new(-6.0, 0.0, 4.0)),
        ] {
            for split in [0.001, 0.01, 0.05, 0.083, 0.2] {
                let mut whole = settling(x, v);
                whole.settle(OFFSET_RATE, f64::INFINITY, 0.3);
                let mut parts = settling(x, v);
                parts.settle(OFFSET_RATE, f64::INFINITY, split);
                parts.settle(OFFSET_RATE, f64::INFINITY, 0.3 - split);
                assert!(
                    (whole.offset - parts.offset).length() < 1e-9
                        && (whole.velocity - parts.velocity).length() < 1e-9,
                    "{x} at {v} split {split}: {whole:?} vs {parts:?}"
                );
            }
        }
    }

    #[test]
    fn the_offset_does_not_pass_the_path() {
        // Closing faster than the spring returns, drifting away from the path, closing slowly,
        // and closing with a drift across the path.
        for (x0, v0) in [
            (DVec3::X * 0.1, DVec3::X * -8.0),
            (DVec3::X * 0.1, DVec3::X * 3.0),
            (DVec3::X * -0.5, DVec3::X * 0.2),
            (DVec3::X * 0.3, DVec3::new(-6.0, 0.0, 4.0)),
            (DVec3::new(0.2, 0.0, -0.2), DVec3::new(-9.0, 0.0, -1.0)),
        ] {
            let mut spring = settling(x0, v0);
            for _ in 0..120 {
                let previous = spring.offset;
                spring.settle(OFFSET_RATE, f64::INFINITY, 1.0 / 120.0);
                assert!(
                    spring.offset.dot(x0) >= 0.0,
                    "{x0} at {v0}: {previous} to {}",
                    spring.offset
                );
                if v0.cross(x0) == DVec3::ZERO {
                    assert!(spring.offset.length() <= previous.length());
                }
            }
        }
        // Started at twice the rate, as on a path at rest, and going on at the rate once the path
        // moves: the offset now closes faster than the slower spring returns.
        let mut spring = settling(DVec3::X, DVec3::ZERO);
        for frame in 0..120 {
            let rate = if frame < 6 { 2.0 } else { 1.0 } * OFFSET_RATE;
            spring.settle(rate, f64::INFINITY, 1.0 / 120.0);
            assert!(spring.offset.x >= 0.0, "{frame}: {}", spring.offset);
        }
        // Closing fast keeps its speed at the start.
        let mut spring = settling(DVec3::X * 0.1, DVec3::X * -8.0);
        spring.settle(OFFSET_RATE, f64::INFINITY, 1e-6);
        assert!(
            (spring.velocity.x + 8.0).abs() < 1e-3,
            "{}",
            spring.velocity
        );
    }

    #[test]
    fn the_spring_does_not_depend_on_how_the_axes_lie() {
        // An offset along x moving along z keeps the motion across it, and the same correction
        // turned about the vertical moves the same way, turned.
        let (x, v) = (DVec3::X * 0.5, DVec3::new(-2.0, 0.0, 3.0));
        let mut plain = settling(x, v);
        assert_eq!(plain.velocity, v);
        let turn = bevy::math::DQuat::from_rotation_y(0.7);
        let mut turned = settling(turn * x, turn * v);
        for frame in 0..30 {
            plain.settle(OFFSET_RATE, f64::INFINITY, 1.0 / 60.0);
            turned.settle(OFFSET_RATE, f64::INFINITY, 1.0 / 60.0);
            assert!(
                (turn * plain.offset - turned.offset).length() < 1e-12,
                "{frame}: {} vs {}",
                turn * plain.offset,
                turned.offset
            );
        }
    }

    #[test]
    fn the_offset_starts_without_a_jump_in_speed() {
        // A 4 m/s run whose playhead jumps 100 ms back: a 0.4 m offset over a path of the same
        // speed. The avatar goes on at the run's speed and slows down over several frames.
        let buffer = run_at(4.0);
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        let mut t = 0.3;
        let mut drawn = Vec::new();
        for k in 0..30 {
            let reset = k == 10;
            if reset {
                t -= 0.1;
            }
            let pose = sampler
                .sample(&buffer, &step(t, reset), dt, in_view)
                .unwrap();
            if reset {
                assert!((pose.offset.x - 0.4).abs() < 1e-4, "{}", pose.offset);
            }
            drawn.push(pose.position.x);
            t += dt;
        }
        let speeds: Vec<f32> = drawn
            .windows(2)
            .map(|w| (w[1] - w[0]) / dt as f32)
            .collect();
        let worst = speeds
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0f32, f32::max);
        assert!(
            worst < 1.5,
            "{worst} m/s from one frame to the next: {speeds:?}"
        );
    }

    /// A fall cut off 0.3 m above a floor runs on down to the floor and stays on it, as its
    /// caller finds the floor in its way; the landing, when it arrives, moves the avatar nowhere.
    #[test]
    fn a_run_on_stopped_by_the_floor_lands_without_a_correction() {
        let fall = Vec3::Y * -6.0;
        let mut buffer = buffer_of([
            (0.0, airborne(Vec3::Y * 0.9, fall, 1)),
            (0.1, airborne(Vec3::Y * 0.3, fall, 1)),
        ]);
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt: f64 = 1.0 / 60.0;
        for k in 0..=30 {
            let t = 0.05 + dt * f64::from(k);
            let landed = k >= 20;
            if k == 20 {
                let standing = moving(Vec3::ZERO, Vec3::ZERO, true);
                buffer.insert(sample(0.2, SampleKind::Delta, standing));
            }
            let blocked = sampler
                .run_on(&buffer, t)
                .map_or(Blocked::default(), |run_on| run_on.over_flat_ground(0.0));
            let pose = sampler
                .sample_on(&buffer, &step(t, false), dt, in_view, blocked)
                .unwrap();
            assert!(pose.position.y >= -1e-4, "{t}: {} m", pose.position.y);
            if t > 0.16 {
                assert!(pose.position.y < 1e-4, "{t}: {} m", pose.position.y);
            }
            if landed {
                assert!(pose.offset.length() < 1e-4, "{t}: {pose:?}");
            }
        }
    }

    /// A state sent on the ground with its fall's speed, as a body in the last of its fall is,
    /// runs on downward past it: its caller moves that run-on through the colliders. A sender
    /// whose velocity leaves the ground's out does not move down on the ground, and runs nowhere.
    #[test]
    fn a_state_sent_grounded_and_falling_runs_on_down() {
        let fall = Vec3::Y * -6.0;
        let ending = |full_velocity| {
            let landing = Pose {
                full_velocity,
                ..moving(Vec3::Y * 0.1, fall, true)
            };
            buffer_of([(0.0, airborne(Vec3::Y * 0.7, fall, 1)), (0.1, landing)])
        };
        let sampler = PoseSampler::new(EdgeMode::default());
        let buffer = ending(true);
        assert_eq!(sampler.run_on(&buffer, 0.1), None);
        let run_on = sampler.run_on(&buffer, 0.16).unwrap();
        assert_eq!(run_on.from, Vec3::Y * 0.1);
        assert!((run_on.so_far.y + 0.36).abs() < 1e-3, "{run_on:?}");
        assert!(
            run_on.whole.y < -1.0 && run_on.whole.y > -1.21,
            "{run_on:?}"
        );
        assert_eq!(
            run_on.over_flat_ground(0.0).off,
            Vec3::Y * -(0.1 + run_on.so_far.y)
        );

        assert_eq!(sampler.run_on(&ending(false), 0.16), None);
    }

    /// A jump straight up from the ground at the origin whose samples stop 0.4 s in, 1.96 m up
    /// and still rising at 0.9 m/s, each received 20 ms after it was sent; then the sender
    /// standing where it landed, sent from `resume` s on for 0.2 s and all received at
    /// `resume + 0.4` s.
    fn jump_cut_off(resume: f64) -> Vec<Arrival> {
        let launch = Vec3::Y * JUMP_SPEED;
        let flight = (0..=4).map(|k| {
            let s = 0.1 * f64::from(k);
            let pose = if k == 0 {
                moving(Vec3::ZERO, Vec3::ZERO, true)
            } else {
                let (position, velocity) = ballistic(s, Vec3::ZERO, launch);
                airborne(position, velocity, 1)
            };
            Arrival {
                r: s + 0.02,
                sample: sample(s, SampleKind::Delta, pose),
            }
        });
        let standing = (0..=2).map(|k| {
            let s = resume + 0.1 * f64::from(k);
            let pose = Pose {
                jump_count: 1,
                ..moving(Vec3::ZERO, Vec3::ZERO, true)
            };
            Arrival {
                r: resume + 0.4,
                sample: sample(s, SampleKind::Delta, pose),
            }
        });
        flight.chain(standing).collect()
    }

    #[test]
    fn an_avatar_left_in_the_air_stays_where_it_hangs() {
        // The same jump, its buffer pruned as the receiver prunes
        // it, 0.6 s behind the playhead: the avatar rises on to its apex and holds its height
        // there, whatever becomes of the points it stood on.
        let mut buffer = SampleBuffer::new();
        for arrival in jump_cut_off(10.0) {
            if arrival.r < 1.0 {
                buffer.insert(arrival.sample);
            }
        }
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt: f64 = 1.0 / 60.0;
        let mut previous: Option<RenderedPose> = None;
        for k in 0..=(2.0 / dt).round() as u32 {
            let t = 0.3 + dt * f64::from(k);
            let pose = sampler
                .sample(&buffer, &step(t, false), dt, in_view)
                .unwrap();
            if let Some(previous) = previous.filter(|_| t > 0.4 + EXTRAPOLATE_REACH_SECS) {
                assert!(
                    pose.position.y >= previous.position.y - 1e-5,
                    "{t}: came down from {} to {} m",
                    previous.position.y,
                    pose.position.y
                );
            }
            previous = Some(pose);
            buffer.prune(t - 0.6);
        }
        assert!(
            buffer.points().iter().all(|p| !p.grounded),
            "the point it stood on is pruned"
        );
        let last = previous.unwrap();
        assert!((1.9..2.1).contains(&last.position.y), "{last:?}");
    }

    /// Offsets on `buffer` from a hard reset of `back` seconds at `t`, for `frames` frames at
    /// 60 fps after it.
    fn after_reset(buffer: &SampleBuffer, t: f64, back: f64, frames: usize) -> Vec<Vec3> {
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        sampler.sample(buffer, &step(t, false), dt, in_view);
        let mut t = t + dt - back;
        let mut offsets = Vec::new();
        for k in 0..=frames {
            offsets.push(
                sampler
                    .sample(buffer, &step(t, k == 0), dt, in_view)
                    .unwrap()
                    .offset,
            );
            t += dt;
        }
        offsets
    }

    /// What a spring left of an offset `x0` that started at rest, after `t` seconds.
    fn settled(x0: f32, rate: f64, t: f64) -> f32 {
        x0 * ((-rate * t).exp() * (1.0 + rate * t)) as f32
    }

    #[test]
    fn a_hard_reset_on_a_slope_keeps_the_avatar_on_it() {
        // Running up and down a 1:3 slope at 6 m/s along and 2 m/s up or down, the playhead
        // jumping 300 ms back: the avatar, 1.8 m along the path from it, stays on the slope.
        for climb in [2.0f32, -2.0] {
            let velocity = Vec3::new(6.0, climb, 0.0);
            let buffer = buffer_of((0..=10).map(|k| {
                let s = 0.1 * k as f64;
                (s, moving(velocity * s as f32, velocity, true))
            }));
            let offsets = after_reset(&buffer, 0.6, 0.3, 30);
            assert!(offsets[0].x > 1.7, "{}", offsets[0]);
            for (k, offset) in offsets.iter().enumerate() {
                let above_slope = offset.y - offset.x * climb / 6.0;
                assert!(
                    above_slope.abs() < 0.05,
                    "{climb} m/s up, frame {k}: {above_slope} m off the slope"
                );
            }
        }
    }

    #[test]
    fn an_offset_at_rest_settles_twice_as_fast() {
        // Standing still; the sample of 1.0 s, 30 cm aside, arrives with the playhead at 1.2 s. The
        // offset is too small for the floor speed to cap it.
        let mut buffer =
            buffer_of((0..10).map(|k| (0.1 * k as f64, moving(Vec3::ZERO, Vec3::ZERO, true))));
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        sampler.sample(&buffer, &step(1.2, false), dt, in_view);
        buffer.insert(sample(
            1.0,
            SampleKind::Delta,
            moving(Vec3::X * 0.3, Vec3::ZERO, true),
        ));
        for k in 0..=12 {
            let offset = sampler
                .sample(
                    &buffer,
                    &step(1.2 + dt * f64::from(k + 1), false),
                    dt,
                    in_view,
                )
                .unwrap()
                .offset;
            let left = settled(-0.3, 2.0 * OFFSET_RATE, dt * f64::from(k));
            assert!((offset.x - left).abs() < 1e-5, "{k}: {offset} vs {left}");
        }
    }

    #[test]
    fn a_late_take_off_rises_from_where_the_avatar_is_drawn() {
        // A run that jumps at 0.8 s, its flight held up until 1 s: the run extrapolates along the
        // floor, and the flight arrives with the playhead 50 ms into the take-off. The path there
        // is in the air, so the avatar rises from the floor instead of jumping up to the path.
        let launch = Vec3::new(4.0, JUMP_SPEED, 0.0);
        let arrivals: Vec<Arrival> = (0..=14)
            .map(|k| {
                let s = 0.1 * k as f64;
                let pose = if k <= 8 {
                    moving(Vec3::X * 4.0 * s as f32, Vec3::X * 4.0, true)
                } else {
                    let (position, velocity) = ballistic(s - 0.8, Vec3::X * 3.2, launch);
                    airborne(position, velocity, 1)
                };
                Arrival {
                    r: if k >= 9 { 1.0 } else { s + 0.02 },
                    sample: sample(s, SampleKind::Delta, pose),
                }
            })
            .collect();
        let frames = play(60, &arrivals, 1.3);
        let arrival = frames
            .iter()
            .position(|(now, _)| *now >= 1.0 - 1e-9)
            .unwrap();
        assert!(frames[arrival - 1].1.position.y.abs() < 1e-4);
        let pose = frames[arrival].1;
        assert!(pose.position.y - pose.offset.y > 0.1, "{pose:?}");
        assert!(pose.position.y.abs() < 1e-3, "{}", pose.position);
    }

    /// A buffer of a straight run at `speed` along x for a second, sampled at 10 Hz.
    fn run_at(speed: f32) -> SampleBuffer {
        buffer_of((0..=10).map(|k| {
            let s = 0.1 * k as f64;
            (s, moving(Vec3::X * speed * s as f32, Vec3::X * speed, true))
        }))
    }

    fn step(t_play: f64, hard_reset: bool) -> PlayheadStep {
        PlayheadStep {
            t_play,
            rate: 1.0,
            hard_reset,
        }
    }

    #[test]
    fn a_hard_reset_is_smoothed_unless_it_is_large_and_out_of_view() {
        // The playhead jumps 200 ms back: 0.3 m at a walk, smoothed in view or not; 6 m at
        // 30 m/s, smoothed in view and snapped out of it.
        for (speed, seen, smoothed) in [
            (1.5, true, true),
            (1.5, false, true),
            (30.0, true, true),
            (30.0, false, false),
        ] {
            let buffer = run_at(speed);
            let mut sampler = PoseSampler::new(EdgeMode::default());
            let dt = 1.0 / 60.0;
            let camera = |_: Vec3| seen;
            sampler.sample(&buffer, &step(0.5, true), dt, camera);
            let pose = sampler
                .sample(&buffer, &step(0.5 + dt - 0.2, true), dt, camera)
                .unwrap();
            let path = speed * (0.5 + dt - 0.2) as f32;
            if smoothed {
                assert!((pose.position.x - (0.5 + dt) as f32 * speed).abs() < 1e-4);
                assert!((pose.offset.x - 0.2 * speed).abs() < 1e-4);
            } else {
                assert_eq!(pose.offset, Vec3::ZERO);
                assert!((pose.position.x - path).abs() < 1e-4);
            }
        }
    }

    /// A run at `speed` along x, sampled at 10 Hz for 10 s, that is `jump` further on from 1.0 s
    /// than its velocities carry it: a jump the path cannot draw, and no teleport.
    fn run_with_jump(speed: f32, jump: f32) -> Vec<(f64, Pose)> {
        (0..=100)
            .map(|k| {
                let s = 0.1 * k as f64;
                let x = speed * s as f32 + if k >= 10 { jump } else { 0.0 };
                (s, moving(Vec3::X * x, Vec3::X * speed, true))
            })
            .collect()
    }

    /// Plays `samples` at 60 fps from 0.5 s to 9.9 s, each received 150 ms ahead of the playhead,
    /// seen by `camera`. Returns the frames, the sampler and how often the camera was asked.
    fn play_jump(
        samples: &[(f64, Pose)],
        camera: impl Fn(Vec3) -> bool,
    ) -> (Vec<(f64, RenderedPose)>, PoseSampler, usize) {
        let mut buffer = SampleBuffer::new();
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let mut pending = samples.iter().peekable();
        let asked = std::cell::Cell::new(0);
        let dt: f64 = 1.0 / 60.0;
        let mut frames = Vec::new();
        for k in 0..=(9.4 / dt).round() as u32 {
            let t = 0.5 + dt * f64::from(k);
            while let Some((s, pose)) = pending.next_if(|(s, _)| *s <= t + 0.15 + 1e-9) {
                buffer.insert(sample(*s, SampleKind::Delta, *pose));
            }
            let looked = |position| {
                asked.set(asked.get() + 1);
                camera(position)
            };
            let pose = sampler
                .sample(&buffer, &step(t, false), dt, looked)
                .unwrap();
            frames.push((t, pose));
        }
        (frames, sampler, asked.get())
    }

    #[test]
    fn a_jump_in_view_is_run_over_no_faster_than_the_catch_up_times_the_sender_s_speed() {
        // 15 m in one pair at 8 m/s: the avatar is drawn at most at 1.3 × 8 = 10.4 m/s, and the
        // offset closes at most at 0.7 × 8 = 5.6 m/s. A pair that jumps does not raise the path's
        // speed.
        let speed = 8.0;
        let samples = run_with_jump(speed, 15.0);
        let read = PathSpeeds::of(buffer_of(samples.iter().take(20).copied()).points()).closing;
        assert!((read - speed).abs() < 1e-3, "{read}");
        let cap = Shaping::default().share_of(read, CLOSING_SHARE);
        let (frames, sampler, asked) = play_jump(&samples, in_view);
        assert_eq!(sampler.snaps(), 0);
        let largest = frames
            .iter()
            .map(|(_, pose)| pose.offset.length())
            .fold(0.0f32, f32::max);
        assert!(
            largest > 15.0,
            "the jump is drawn as an offset: {largest} m"
        );
        let dt = 1.0 / 60.0;
        for w in frames.windows(2) {
            let ((_, a), (now, b)) = (w[0], w[1]);
            let drawn = (b.position - a.position).length() / dt as f32;
            assert!(
                drawn <= DRAWN_CATCH_UP as f32 * speed + 0.01,
                "{now}: drawn at {drawn} m/s"
            );
            // The frame of the correction moves the offset onto the jump, not the avatar.
            if b.offset.length() > a.offset.length() {
                continue;
            }
            let closing = (b.offset - a.offset).length() / dt as f32;
            assert!(
                closing <= cap as f32 + 0.01,
                "{now}: closing at {closing} m/s"
            );
        }
        let (now, last) = frames.last().unwrap();
        assert!(last.offset.length() < 1e-3, "{now}: {}", last.offset);
        // The camera is asked in the frame of the correction only.
        assert_eq!(asked, 1);
    }

    /// The fastest `frames` draw the avatar, m/s, and its offset in the last frame, m.
    fn fastest_and_left(frames: &[(f64, RenderedPose)]) -> (f32, f32) {
        let dt = 1.0 / 60.0;
        let fastest = frames
            .windows(2)
            .map(|w| (w[1].1.position - w[0].1.position).length() / dt)
            .fold(0.0f32, f32::max);
        (fastest, frames.last().unwrap().1.offset.length())
    }

    #[test]
    fn a_walk_s_correction_is_run_over_no_faster_than_the_catch_up_times_the_walk() {
        // A walk at 2 m/s that jumps 5 m in view: path and offset together are drawn no faster
        // than 1.3 × 2 = 2.6 m/s, with no floor raising it, and the avatar reaches the path.
        let (frames, sampler, _) = play_jump(&run_with_jump(2.0, 5.0), in_view);
        assert_eq!(sampler.snaps(), 0);
        let (fastest, left) = fastest_and_left(&frames);
        assert!(
            fastest <= DRAWN_CATCH_UP as f32 * 2.0 + 0.01,
            "drawn at {fastest} m/s"
        );
        assert!(left < 1e-3, "{left} m left");
    }

    #[test]
    fn a_standing_target_is_run_to_at_the_floor_speed() {
        // A sender standing still whose position jumps 5 m in view is run to at the floor speed,
        // 5 m/s.
        let (frames, sampler, _) = play_jump(&run_with_jump(0.0, 5.0), in_view);
        assert_eq!(sampler.snaps(), 0);
        let (fastest, left) = fastest_and_left(&frames);
        assert!(fastest <= 5.01, "drawn at {fastest} m/s");
        assert!(fastest > 4.5, "drawn at {fastest} m/s");
        assert!(left < 1e-3, "{left} m left");
    }

    /// A player standing on a platform that carries it along x at `speed`, sampled at 10 Hz for
    /// 2 s: the sent velocity leaves the ground's motion out, so every state is sent at rest.
    fn carried_at(speed: f32) -> SampleBuffer {
        buffer_of((0..=20).map(|k| {
            let s = 0.1 * k as f64;
            (s, moving(Vec3::X * speed * s as f32, Vec3::ZERO, true))
        }))
    }

    #[test]
    fn a_carried_player_does_not_stop_at_each_state() {
        // Carried at 3 m/s: from the third state on the path keeps the platform's speed through
        // every state and past the newest, instead of coming to rest at each one.
        let buffer = carried_at(3.0);
        for t in millis(0.2, 2.1) {
            let velocity = pose_at(&buffer, t, EdgeMode::default()).velocity;
            let speed = horizontal(velocity).length();
            assert!((speed - 3.0).abs() < 0.01, "at {t}: {speed} m/s");
        }
    }

    #[test]
    fn a_sender_of_its_whole_velocity_is_never_read_as_carried() {
        // The same states from a sender whose velocity is how the body moves: at rest by a
        // velocity that would hold the ground's, so no platform is guessed under it.
        let buffer = buffer_of((0..=20).map(|k| {
            let s = 0.1 * k as f64;
            let pose = Pose {
                full_velocity: true,
                ..moving(Vec3::X * 3.0 * s as f32, Vec3::ZERO, true)
            };
            (s, pose)
        }));
        let points = buffer.points();
        let last = points.len() - 1;
        assert!(carried(carried_at(3.0).points(), last));
        assert!(!carried(points, last));
    }

    #[test]
    fn a_carried_player_faster_than_the_floor_speed_is_not_left_behind() {
        // Carried at 8 m/s, past the floor speed: the cap reads the platform's speed from the
        // states' chords, so no offset builds up.
        let speed = 8.0;
        let buffer = carried_at(speed);
        let read = PathSpeeds::of(buffer.points()).ground;
        assert!((read - speed).abs() < 1e-3, "{read}");
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt: f64 = 1.0 / 60.0;
        for k in 0..=(1.6 / dt).round() as u32 {
            let t = 0.3 + dt * f64::from(k);
            let pose = sampler
                .sample(&buffer, &step(t, false), dt, in_view)
                .unwrap();
            assert!(pose.offset.length() < 1e-3, "{t}: {pose:?}");
        }
        assert_eq!(sampler.snaps(), 0);
    }

    /// A player walking along x at `walk` by the velocity it sends, on a platform that carries it
    /// along x at `carrier`, m/s, sampled at 10 Hz for 30 s.
    fn walk_on_carrier(walk: f32, carrier: f32) -> Vec<(f64, Pose)> {
        (0..=300)
            .map(|k| {
                let s = 0.1 * k as f64;
                let position = Vec3::X * (walk + carrier) * s as f32;
                (s, moving(position, Vec3::X * walk, true))
            })
            .collect()
    }

    #[test]
    fn a_walk_on_a_moving_platform_keeps_up_with_its_path() {
        // The sent velocity leaves the platform out, and at 1.3 times the walk the avatar would
        // trail its path further every second. The cap reads the platform from the chords.
        for (walk, carrier) in [(2.0, 3.0), (2.0, 10.0), (1.5, 0.6)] {
            let (frames, snaps) = play_pruned(&walk_on_carrier(walk, carrier));
            assert_eq!(snaps, 0, "{carrier} m/s");
            let largest = frames
                .iter()
                .map(|(_, pose)| pose.offset.length())
                .fold(0.0f32, f32::max);
            assert!(largest < 0.01, "{carrier} m/s: {largest} m behind");
        }
        // Slow platforms on the wire's 6 cm grid, where a single pair can run whole grid steps
        // short of its path.
        for (walk, carrier) in [(1.5, 0.5), (1.5, 0.6), (1.5, 0.8), (1.0, 0.35), (0.0, 0.2)] {
            let samples: Vec<_> = walk_on_carrier(walk, carrier)
                .into_iter()
                .map(|(s, pose)| {
                    let position = quantize(pose.position);
                    let half_step = HALF_STEP;
                    (
                        s,
                        Pose {
                            position,
                            half_step,
                            ..pose
                        },
                    )
                })
                .collect();
            let (frames, snaps) = play_pruned(&samples);
            assert_eq!(snaps, 0, "{carrier} m/s");
            let largest = frames
                .iter()
                .map(|(_, pose)| pose.offset.length())
                .fold(0.0f32, f32::max);
            assert!(largest < 0.1, "{walk} on {carrier} m/s: {largest} m behind");
        }
    }

    /// A player walking along x at 2 m/s by the velocity it sends, on a platform that has carried
    /// it `carried(s)` m along x by `s`, sampled at 10 Hz for 10 s.
    fn walk_on_platform(carried: impl Fn(f64) -> f32) -> Vec<(f64, Pose)> {
        (0..=100)
            .map(|k| {
                let s = 0.1 * k as f64;
                let position = Vec3::X * (2.0 * s as f32 + carried(s));
                (s, moving(position, Vec3::X * 2.0, true))
            })
            .collect()
    }

    /// Plays `samples` at 60 fps from 0.5 s to 0.1 s before the last, each received 150 ms ahead of
    /// the playhead, the buffer pruned 0.6 s behind it as the playback prunes it. Returns the
    /// frames and the snaps.
    fn play_pruned(samples: &[(f64, Pose)]) -> (Vec<(f64, RenderedPose)>, u64) {
        let mut buffer = SampleBuffer::new();
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let mut pending = samples.iter().peekable();
        let dt: f64 = 1.0 / 60.0;
        let played = samples.last().unwrap().0 - 0.6;
        let mut frames = Vec::new();
        for k in 0..=(played / dt).round() as u32 {
            let t = 0.5 + dt * f64::from(k);
            while let Some((s, pose)) = pending.next_if(|(s, _)| *s <= t + 0.15 + 1e-9) {
                buffer.insert(sample(*s, SampleKind::Delta, *pose));
            }
            let pose = sampler.sample(&buffer, &step(t, false), dt, in_view);
            frames.push((t, pose.unwrap()));
            buffer.prune(t - 0.6);
        }
        (frames, sampler.snaps())
    }

    #[test]
    fn a_walk_on_a_platform_that_starts_or_turns_round_catches_up_at_once() {
        // A 2 m/s walk on a platform that starts at 10 m/s at 3 s; on one that runs at 10 m/s,
        // stops at 3 s and runs back from 4 s; and on one that turns round at 5 s without
        // stopping. The cap reads the new carry once two pairs show it.
        let starts = |s: f64| 10.0 * (s - 3.0).max(0.0) as f32;
        let returns = |s: f64| 10.0 * (s.min(3.0) - (s - 4.0).max(0.0)) as f32;
        let turns = |s: f64| 10.0 * (s.min(5.0) - (s - 5.0).max(0.0)) as f32;
        // Per platform: the snaps, the largest offset, and the largest from a second on, m.
        let lags: Vec<_> = [
            (walk_on_platform(starts), 3.0),
            (walk_on_platform(returns), 4.0),
            (walk_on_platform(turns), 5.0),
        ]
        .into_iter()
        .map(|(samples, at)| {
            let (frames, snaps) = play_pruned(&samples);
            let behind = |from: f64| {
                frames
                    .iter()
                    .filter(|(t, _)| *t >= from)
                    .map(|(_, pose)| pose.offset.length())
                    .fold(0.0f32, f32::max)
            };
            (snaps, behind(0.0), behind(at + 1.0))
        })
        .collect();
        for (snaps, largest, after) in &lags {
            assert!(*snaps == 0 && *largest < 1.0 && *after < 0.05, "{lags:?}");
        }
    }

    #[test]
    fn the_path_s_speed_is_the_sent_one_or_the_middle_of_three_chords() {
        let speed_of = |xy: &[(f64, f32, f32)]| {
            PathSpeeds::of(
                buffer_of(
                    xy.iter()
                        .map(|&(s, x, y)| (s, moving(Vec3::new(x, y, 0.0), Vec3::X, true))),
                )
                .points(),
            )
            .closing
        };
        for (what, states, speed) in [
            (
                "a climb, in three dimensions",
                vec![
                    (0.0, 0.0, 0.0),
                    (0.1, 0.3, 0.4),
                    (0.2, 0.6, 0.8),
                    (0.3, 0.9, 1.2),
                ],
                5.0,
            ),
            (
                "a turn round",
                vec![
                    (0.0, 0.0, 0.0),
                    (0.1, 0.4, 0.0),
                    (0.2, 0.0, 0.0),
                    (0.3, 0.4, 0.0),
                ],
                4.0,
            ),
            (
                "one pair that jumps",
                vec![
                    (0.0, 0.0, 0.0),
                    (0.1, 0.1, 0.0),
                    (0.2, 5.1, 0.0),
                    (0.3, 5.2, 0.0),
                ],
                1.0,
            ),
            (
                "pairs stamped close",
                vec![
                    (0.0, 0.0, 0.0),
                    (0.1, 0.1, 0.0),
                    (0.11, 0.2, 0.0),
                    (0.12, 0.3, 0.0),
                ],
                1.0,
            ),
            (
                "a new avatar whose third state is far off",
                vec![(0.0, 0.0, 0.0), (0.1, 0.1, 0.0), (0.2, 9.0, 0.0)],
                1.0,
            ),
            ("one state", vec![(0.0, 0.0, 0.0)], 1.0),
        ] {
            let read = speed_of(&states);
            assert!((read - speed).abs() < 1e-3, "{what}: {read} m/s");
        }
    }

    #[test]
    fn a_start_from_rest_is_caught_up_at_the_run_s_pace() {
        // A sender that stands and then runs at 8 m/s from 1.0 s, its second moving state lost, on
        // the near tier and on the far one. The cap reads the run from the velocity of the first
        // moving state.
        for (period, behind) in [(0.1, 0.2), (0.2, 0.3)] {
            let arrivals: Vec<Arrival> = (0..=20)
                .map(|k| period * f64::from(k))
                .filter(|s| (s - (1.0 + 2.0 * period)).abs() > 1e-9)
                .map(|s| {
                    let speed = if s > 1.0 + 1e-9 { 8.0 } else { 0.0 };
                    let position = Vec3::X * 8.0 * (s - 1.0).max(0.0) as f32;
                    Arrival {
                        r: s + 0.02,
                        sample: sample(
                            s,
                            SampleKind::Delta,
                            moving(position, Vec3::X * speed, true),
                        ),
                    }
                })
                .collect();
            let frames = play_behind(Shaping::default(), &arrivals, 20.0 * period, behind);
            let largest = frames
                .iter()
                .map(|(_, pose)| pose.offset.length())
                .fold(0.0, f32::max);
            assert!(largest < 0.2, "every {period} s: {largest} m behind");
        }
    }

    #[test]
    fn a_run_an_outage_hid_is_not_crawled_over() {
        // A sender that stands runs 8 m in a second while its states from 1.1 to 2.1 s are lost,
        // and stands again. Every state received is at rest, so the avatar runs there at the floor
        // speed.
        let arrivals: Vec<Arrival> = (0..=60)
            .filter(|k| !(11..=21).contains(k))
            .map(|k| {
                let s = 0.1 * f64::from(k);
                let position = Vec3::X * 8.0 * (s - 1.1).clamp(0.0, 1.0) as f32;
                Arrival {
                    r: s + 0.02,
                    sample: sample(s, SampleKind::Delta, moving(position, Vec3::ZERO, true)),
                }
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 5.9, 0.2);
        let off = frames
            .iter()
            .filter(|(_, pose)| pose.offset.length() > 0.5)
            .count() as f32
            / 60.0;
        assert!(off < 2.5, "over 0.5 m off its path for {off} s");
    }

    #[test]
    fn a_run_an_outage_hid_that_ends_higher_is_reached_at_the_floor_speed() {
        // A sender that stands runs 8 m, up 0.3 m, while its states from 1.1 to 2.1 s are lost, and
        // stands again. The server repeats no state of a sender that stands, so the gap's pair
        // stays the newest one.
        let arrivals: Vec<Arrival> = (0..=10)
            .chain([22])
            .map(|k| {
                let s = 0.1 * f64::from(k);
                let position = if k > 10 {
                    Vec3::new(8.0, 0.3, 0.0)
                } else {
                    Vec3::ZERO
                };
                Arrival {
                    r: s + 0.02,
                    sample: sample(s, SampleKind::Delta, moving(position, Vec3::ZERO, true)),
                }
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 5.9, 0.2);
        let (_, pose) = frames.iter().find(|(now, _)| *now >= 4.5).unwrap();
        assert!(pose.offset.length() < 0.5, "still {} off", pose.offset);
    }

    #[test]
    fn a_walk_that_stopped_after_a_pause_is_reached_at_the_floor_speed() {
        // A walk at 1.5 m/s whose uplink pauses from 1.0 to 3.0 s and lets everything through at
        // once; the sender stops at 3.3 s and still sends its states. The path stands three metres
        // on, and the avatar runs there at the floor speed, not at a share of the walk's.
        let walk = |s: f64| {
            let v = if s < 3.29 { 1.5 } else { 0.0 };
            moving(Vec3::X * 1.5 * s.min(3.3) as f32, Vec3::X * v, true)
        };
        let arrivals: Vec<Arrival> = (0..=11)
            .chain(31..=80)
            .map(|k| 0.1 * f64::from(k))
            .map(|s| {
                let stamp = if (1.05..1.15).contains(&s) { 3.0 } else { s };
                Arrival {
                    r: stamp + 0.02,
                    sample: sample(stamp, SampleKind::Delta, walk(s)),
                }
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 7.5, 0.2);
        let (_, pose) = frames.iter().find(|(now, _)| *now >= 5.0).unwrap();
        assert!(pose.offset.length() < 0.05, "still {} off", pose.offset);
    }

    #[test]
    fn a_queue_drained_at_twice_the_pace_is_drawn_no_faster_than_the_catch_up_times_the_run() {
        // A run at 4 m/s along x whose states, sent 100 ms apart, the uplink's queue lets go 50 ms
        // apart for 0.4 s. The path runs at 8 m/s there, and the avatar no faster than 1.3 times
        // the run.
        let speed = 4.0;
        let samples: Vec<_> = (0..=110)
            .map(|k| {
                let s = match k {
                    0..=20 => 0.1 * k as f64,
                    21..=28 => 2.0 + 0.05 * (k - 20) as f64,
                    _ => 2.4 + 0.1 * (k - 28) as f64,
                };
                let x = speed * 0.1 * k as f32;
                (s, moving(Vec3::X * x, Vec3::X * speed, true))
            })
            .collect();
        let (frames, sampler, _) = play_jump(&samples, in_view);
        assert_eq!(sampler.snaps(), 0);
        let (fastest, left) = fastest_and_left(&frames);
        assert!(
            fastest <= DRAWN_CATCH_UP as f32 * speed + 0.01,
            "drawn at {fastest} m/s"
        );
        assert!(left < 1e-3, "{left} m left");
    }

    #[test]
    fn the_path_s_speed_kept_for_a_revision_matches_its_points() {
        // A walk on a platform that starts at 3 s, its states arriving 150 ms ahead of the playhead
        // and pruned behind it: every frame draws with the speed of the buffer as it stands, and
        // the carry shows in it.
        let samples = walk_on_platform(|s| 10.0 * (s - 3.0).max(0.0) as f32);
        let mut buffer = SampleBuffer::new();
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let mut pending = samples.iter().peekable();
        let dt: f64 = 1.0 / 60.0;
        let mut carried = false;
        for k in 0..=(5.0 / dt).round() as u32 {
            let t = 0.5 + dt * f64::from(k);
            while let Some((s, pose)) = pending.next_if(|(s, _)| *s <= t + 0.15 + 1e-9) {
                buffer.insert(sample(*s, SampleKind::Delta, *pose));
            }
            sampler.sample(&buffer, &step(t, false), dt, in_view);
            let fresh = PathSpeeds::of(buffer.points());
            assert_eq!(sampler.speeds, Some((buffer.revision(), fresh)), "{t}");
            carried |= fresh.ground > 10.0;
            buffer.prune(t - 0.6);
        }
        assert!(carried, "the carry never showed");
    }

    #[test]
    fn without_a_correction_the_avatar_keeps_the_sender_s_heading() {
        // A run north at 6 m/s, a sender standing facing east, and a run turning at 90°/s on a
        // circle at 4 m/s: no correction to run over, so the drawn heading is the sender's.
        let rate = std::f32::consts::FRAC_PI_2;
        let circle = |s: f64| {
            let yaw = rate * s as f32;
            let position = Vec3::new(yaw.cos() - 1.0, 0.0, -yaw.sin()) * (4.0 / rate);
            let velocity = Vec3::new(-yaw.sin(), 0.0, -yaw.cos()) * 4.0;
            Pose {
                yaw: wrap_angle(yaw),
                ..moving(position, velocity, true)
            }
        };
        let east = -FRAC_PI_2;
        let runs: [(Box<dyn Fn(f64) -> Pose>, Box<dyn Fn(f64) -> f32>); 3] = [
            (
                Box::new(|s| moving(Vec3::NEG_Z * 6.0 * s as f32, Vec3::NEG_Z * 6.0, true)),
                Box::new(|_| 0.0),
            ),
            (
                Box::new(move |_| Pose {
                    yaw: east,
                    ..moving(Vec3::ZERO, Vec3::ZERO, true)
                }),
                Box::new(move |_| east),
            ),
            (Box::new(circle), Box::new(move |t| rate * t as f32)),
        ];
        for (k, (pose, heading)) in runs.iter().enumerate() {
            let samples: Vec<_> = (0..=100)
                .map(|i| (0.1 * i as f64, pose(0.1 * i as f64)))
                .collect();
            let (frames, sampler, _) = play_jump(&samples, in_view);
            assert_eq!(sampler.snaps(), 0);
            for (t, frame) in &frames {
                let off = wrap_angle(frame.yaw - heading(*t)).to_degrees();
                assert!(
                    off.abs() < 0.01,
                    "run {k} at {t}: {off}° off the sender's heading"
                );
            }
        }
    }

    #[test]
    fn a_jump_out_of_view_snaps_in_its_frame() {
        let (frames, sampler, _) = play_jump(&run_with_jump(8.0, 30.0), |_| false);
        assert_eq!(sampler.snaps(), 1);
        let crossing = frames.iter().position(|(t, _)| *t >= 1.0).unwrap();
        let (t, pose) = frames[crossing];
        assert_eq!(pose.offset, Vec3::ZERO);
        assert!(
            (pose.position.x - (8.0 * t as f32 + 30.0)).abs() < 1e-3,
            "{t}: {pose:?}"
        );
        assert!(frames.iter().all(|(_, pose)| pose.offset == Vec3::ZERO));
    }

    #[test]
    fn a_jump_past_100_m_snaps_in_view() {
        let (frames, sampler, _) = play_jump(&run_with_jump(8.0, 120.0), in_view);
        assert_eq!(sampler.snaps(), 1);
        let crossing = frames.iter().position(|(t, _)| *t >= 1.0).unwrap();
        let (t, pose) = frames[crossing];
        assert_eq!(pose.offset, Vec3::ZERO);
        assert!(
            (pose.position.x - (8.0 * t as f32 + 120.0)).abs() < 1e-3,
            "{t}: {pose:?}"
        );
    }

    #[test]
    fn passing_a_teleport_clears_the_offset() {
        let speed = 4.0;
        let mut buffer = run_at(speed);
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        // Extrapolating past the run's end at 1.0 s.
        let mut t = 1.0;
        while t < 1.1 {
            sampler.sample(&buffer, &step(t, false), dt, in_view);
            t += dt;
        }
        let target = Vec3::new(10.0, 0.0, 2.0);
        buffer.insert(sample(
            1.2,
            SampleKind::Teleport,
            moving(target, Vec3::ZERO, true),
        ));
        let pose = sampler
            .sample(&buffer, &step(t, false), dt, in_view)
            .unwrap();
        assert!(pose.offset.length() > 0.1, "{}", pose.offset);
        while t < 1.2 {
            t += dt;
            let pose = sampler
                .sample(&buffer, &step(t, false), dt, in_view)
                .unwrap();
            if t >= 1.2 {
                assert_eq!(pose.offset, Vec3::ZERO);
                assert_eq!(pose.position, target);
            }
        }
    }

    #[test]
    fn a_teleport_arriving_behind_the_playhead_snaps() {
        let speed = 4.0;
        let mut buffer = buffer_of((0..=5).map(|k| {
            let s = 0.1 * k as f64;
            (s, moving(Vec3::X * speed * s as f32, Vec3::X * speed, true))
        }));
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        let mut t = 0.5;
        while t < 0.65 {
            sampler.sample(&buffer, &step(t, false), dt, in_view);
            t += dt;
        }
        // Two metres aside, at a time the playhead has already passed.
        let target = Vec3::new(2.4, 0.0, 2.0);
        buffer.insert(sample(
            0.6,
            SampleKind::Teleport,
            moving(target, Vec3::ZERO, true),
        ));
        let pose = sampler
            .sample(&buffer, &step(t, false), dt, in_view)
            .unwrap();
        assert_eq!(pose.offset, Vec3::ZERO);
        assert_eq!(pose.position, target);
    }

    #[test]
    fn a_hard_reset_turns_the_heading_smoothly_the_short_way() {
        // A turn at 180°/s through the back, ±180°.
        let rate = std::f32::consts::PI;
        let start = 150f32.to_radians();
        let buffer = buffer_of((0..=10).map(|k| {
            let s = 0.1 * k as f64;
            let pose = Pose {
                yaw: wrap_angle(start + rate * s as f32),
                ..moving(Vec3::X * s as f32, Vec3::X, true)
            };
            (s, pose)
        }));
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        sampler.sample(&buffer, &step(0.3, true), dt, in_view);
        // The playhead jumps 200 ms back, 36° of the turn: from 207° to 171°.
        let pose = sampler
            .sample(&buffer, &step(0.3 + dt - 0.2, true), dt, in_view)
            .unwrap();
        let shown = start + rate * (0.3 + dt) as f32;
        assert!(
            wrap_angle(pose.yaw - shown).abs() < 0.1f32.to_radians(),
            "{}° vs {}°",
            pose.yaw.to_degrees(),
            wrap_angle(shown).to_degrees()
        );
        assert!(
            (pose.yaw_offset.to_degrees() - 36.0).abs() < 0.1,
            "{}",
            pose.yaw_offset
        );
        // It settles onto the path within a second.
        let mut t = 0.3 + dt - 0.2;
        for _ in 0..60 {
            t += dt;
            sampler.sample(&buffer, &step(t, false), dt, in_view);
        }
        let settled = sampler
            .sample(&buffer, &step(t + dt, false), dt, in_view)
            .unwrap();
        assert!(settled.yaw_offset.abs() < 1e-3, "{}", settled.yaw_offset);
    }

    #[test]
    fn a_reordered_sample_moves_the_path_under_a_continuous_avatar() {
        // A straight walk at 4 m/s whose sample at 1.0 s stepped 30 cm aside and arrives after
        // the one at 1.1 s, while the playhead is between the two.
        let mut arrivals: Vec<Arrival> = (0..=20)
            .map(|k| {
                let s = 0.1 * k as f64;
                let aside = if k == 10 { 0.3 } else { 0.0 };
                let position = Vec3::new(4.0 * s as f32, 0.0, aside);
                let r = if k == 10 { 1.13 } else { s + 0.02 };
                Arrival {
                    r,
                    sample: sample(s, SampleKind::Delta, moving(position, Vec3::X * 4.0, true)),
                }
            })
            .collect();
        arrivals.sort_by(|a, b| a.r.total_cmp(&b.r));
        let mut buffer = SampleBuffer::new();
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 120.0;
        let mut pending = arrivals.iter().peekable();
        let mut previous: Option<RenderedPose> = None;
        let mut reordered = None;
        for k in 0..=240 {
            let now = f64::from(k) * dt;
            while let Some(arrival) = pending.next_if(|a| a.r <= now + 1e-9) {
                if buffer.insert(arrival.sample) == Inserted::Reordered {
                    reordered = Some(now);
                }
            }
            let Some(pose) = sampler.sample(&buffer, &step(now - 0.08, false), dt, in_view) else {
                continue;
            };
            if let Some(previous) = previous {
                let moved = (pose.position - previous.position).length();
                if reordered == Some(now) {
                    // The frame of the change goes on along the old path, the new one 15 cm
                    // aside; the millimetres are the previous frame's correction (the end of
                    // an extrapolation) decaying.
                    assert!(
                        moved <= 4.0 * dt as f32 + 5e-3,
                        "{now}: {moved} m in a frame"
                    );
                    assert!(pose.offset.length() > 0.1, "{}", pose.offset);
                } else {
                    assert!(moved <= 8.0 * dt as f32, "{now}: {moved} m in a frame");
                }
            }
            previous = Some(pose);
        }
        assert!(reordered.is_some());
    }

    #[test]
    fn a_pair_the_receive_stamps_packed_close_is_drawn_no_faster_than_the_catch_up() {
        // A jog at 6 m/s along x from a sender that tells no time of its own, each state stamped as
        // the server received it: the uplink's queue held the one sent at 0.5 s for 89 ms and let
        // it go 11 ms before the next. The path covers that pair's 0.6 m in 11 ms; the avatar is
        // drawn no faster than 1.3 times 6 m/s, and reaches the path again.
        let speed = 6.0;
        let buffer = buffer_of((0..=20).map(|k| {
            let s = 0.1 * f64::from(k);
            let stamped = if k == 5 { s + 0.089 } else { s };
            (
                stamped,
                moving(Vec3::X * speed * s as f32, Vec3::X * speed, true),
            )
        }));
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt: f64 = 1.0 / 60.0;
        let mut previous: Option<RenderedPose> = None;
        for k in 0..=(1.2 / dt).round() as u32 {
            let t = 0.2 + dt * f64::from(k);
            let pose = sampler
                .sample(&buffer, &step(t, false), dt, in_view)
                .unwrap();
            if let Some(previous) = previous {
                let drawn = (pose.position - previous.position).length() / dt as f32;
                assert!(
                    drawn <= DRAWN_CATCH_UP as f32 * speed + 1e-3,
                    "{t}: drawn at {drawn} m/s"
                );
            }
            previous = Some(pose);
        }
        assert!(previous.unwrap().offset.length() < 1e-3);
    }

    #[test]
    fn a_hard_reset_past_the_teleport_an_avatar_stands_at_runs_over_rather_than_snaps() {
        // The first state is a teleport, which the avatar is placed at; the next, 3 s on, is
        // 12 m further at a jog. The playhead jumps past the teleport onto that path: the pose
        // stood at the teleport already, so the way to the path is a correction run over, not
        // a snap.
        let mut buffer = SampleBuffer::new();
        buffer.insert(sample(
            0.0,
            SampleKind::Teleport,
            moving(Vec3::ZERO, Vec3::ZERO, true),
        ));
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 30.0;
        sampler.sample(&buffer, &step(-0.1, false), dt, in_view);
        let jog = Vec3::X * 6.0;
        buffer.insert(sample(
            3.0,
            SampleKind::Full,
            moving(Vec3::X * 12.0, jog, true),
        ));
        let pose = sampler
            .sample(&buffer, &step(2.8, true), dt, in_view)
            .unwrap();
        assert_eq!(sampler.snaps(), 0);
        assert!(pose.position.x <= 11.0 * dt as f32 + 1e-4, "{pose:?}");

        // A teleport that arrives ahead of the playhead older than every kept point is the first
        // one, which the path holds before it: the pose snaps to it as it arrives.
        let mut buffer = SampleBuffer::new();
        buffer.insert(sample(
            1.0,
            SampleKind::Delta,
            moving(Vec3::ZERO, Vec3::ZERO, true),
        ));
        let mut sampler = PoseSampler::new(EdgeMode::default());
        sampler.sample(&buffer, &step(0.5, false), dt, in_view);
        let far = Vec3::X * 50.0;
        buffer.insert(sample(
            0.8,
            SampleKind::Teleport,
            moving(far, Vec3::ZERO, true),
        ));
        let pose = sampler
            .sample(&buffer, &step(0.5 + dt, false), dt, in_view)
            .unwrap();
        assert_eq!(sampler.snaps(), 1);
        assert!((pose.position - far).length() < 1e-4, "{pose:?}");
    }

    /// A run along x at `speed`, sent every 100 ms to 4 s and received 20 ms later, but for the
    /// states strictly between `lost.0` and `lost.1` s, which never arrive; from `lost.0` on the
    /// sender runs at `after`.
    fn run_with_gap(speed: f32, after: f32, lost: (f64, f64)) -> Vec<Arrival> {
        (0..=40)
            .map(|k| 0.1 * f64::from(k))
            .filter(|s| *s <= lost.0 + 1e-9 || *s >= lost.1 - 1e-9)
            .map(|s| {
                let (x, v) = if s <= lost.0 + 1e-9 {
                    (speed * s as f32, speed)
                } else {
                    (speed * lost.0 as f32 + after * (s - lost.0) as f32, after)
                };
                Arrival {
                    r: s + 0.02,
                    sample: sample(s, SampleKind::Delta, moving(Vec3::X * x, Vec3::X * v, true)),
                }
            })
            .collect()
    }

    /// Plays `arrivals` as `shaping` says at 60 fps, `behind` seconds behind, from 0.4 s, the run
    /// under way, to `until` s, the buffer pruned 0.6 s behind the playhead as the playback does.
    fn play_behind(
        shaping: Shaping,
        arrivals: &[Arrival],
        until: f64,
        behind: f64,
    ) -> Vec<(f64, RenderedPose)> {
        let mut buffer = SampleBuffer::new();
        let mut sampler = PoseSampler::new(EdgeMode::default());
        sampler.tune(shaping);
        let mut pending = arrivals.iter().peekable();
        let dt = 1.0 / 60.0;
        let mut frames = Vec::new();
        for k in 0..=(until / dt).round() as u32 {
            let now = f64::from(k) * dt;
            while let Some(arrival) = pending.next_if(|a| a.r <= now + 1e-9) {
                buffer.insert(arrival.sample);
            }
            if now < 0.4 {
                continue;
            }
            if let Some(pose) = sampler.sample(&buffer, &step(now - behind, false), dt, in_view) {
                frames.push((now, pose));
            }
            buffer.prune(now - behind - 0.6);
        }
        assert_eq!(sampler.snaps(), 0);
        frames
    }

    /// The drawn velocity across the ground between each two frames, m/s, with the path's own.
    fn drawn_velocities(frames: &[(f64, RenderedPose)]) -> Vec<(Vec3, Vec3)> {
        let dt = 1.0 / 60.0;
        frames
            .windows(2)
            .map(|w| {
                let drawn = horizontal(w[1].1.position - w[0].1.position) / dt;
                (drawn, w[1].1.velocity)
            })
            .collect()
    }

    #[test]
    fn an_avatar_its_path_reaches_late_does_not_wait_on_the_spot() {
        // A run at 8 m/s that slows to a crawl or a walk, or turns back at a walk, while its states
        // are lost for a second or two: the run-on carries the avatar ahead of where the states
        // coming again put the path. The avatar stands while its path moves for about half a second
        // at most: further ahead, it is drawn back.
        for (after, back_at) in [(0.2, 2.0), (1.0, 2.0), (-1.5, 2.0), (-1.5, 3.0)] {
            let arrivals = run_with_gap(8.0, after, (1.0, back_at));
            let frames = play_behind(Shaping::default(), &arrivals, 4.1, 0.15);
            let waited = drawn_velocities(&frames)
                .iter()
                .zip(&frames)
                .filter(|((drawn, path), (now, _))| {
                    *now > back_at && path.length() > 0.1 && drawn.length() < 0.5 * path.length()
                })
                .count() as f64
                / 60.0;
            assert!(
                waited <= HALT_MAX_SECS + 0.1,
                "{after} m/s after {back_at} s: stood for {waited} s"
            );
            let (now, last) = frames.last().unwrap();
            assert!(
                last.offset.length() < 0.05,
                "{after} m/s after {back_at} s, {now}: {} m off",
                last.offset
            );
        }
    }

    #[test]
    fn an_avatar_ahead_of_a_run_on_that_halted_is_drawn_back_to_it() {
        // The first state of a released uplink burst, with none after it: the avatar, 0.8 m ahead,
        // waits for a run-on that halts before the sender's next state.
        let arrivals: Vec<Arrival> = released_uplink(2.0, 0.0)
            .into_iter()
            .filter(|arrival| arrival.sample.server_secs < 2.05)
            .map(|mut arrival| {
                if arrival.sample.server_secs > 1.95 {
                    // the sender braked during the pause, so its run-on ends short of the avatar
                    arrival.sample.pose.velocity = Some(Vec3::X * 3.0);
                }
                arrival
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 4.0, 0.2);
        let (_, last) = frames.last().unwrap();
        assert!(last.offset.length() < 0.01, "still {} m ahead", last.offset);
    }

    #[test]
    fn a_landing_hidden_by_lost_states_does_not_sink_into_a_raised_floor() {
        // A jump on an 8 m/s run on a floor 3 m up, received 20 ms after each state is sent, whose
        // two states from the landing on are lost, at every phase of the landing against the states.
        // The floor stops the run-on, and the sender walks on from there at half the speed, so the
        // correction also has a part across the ground.
        let floor = 3.0;
        for phase in 0..10 {
            let launch = Vec3::new(0.0, floor, 0.0);
            let from = 0.01 * f64::from(phase);
            let lands = from + f64::from(2.0 * 6.0 / -GRAVITY);
            let first_lost = (lands * 10.0).ceil() / 10.0;
            let arrivals: Vec<Arrival> = (-5..=20)
                .map(|k| 0.1 * f64::from(k))
                .filter(|s| *s < first_lost - 0.01 || *s > first_lost + 0.11)
                .map(|s| {
                    let pose = if s <= from {
                        moving(
                            launch + Vec3::X * 8.0 * (s - from) as f32,
                            Vec3::X * 8.0,
                            true,
                        )
                    } else if s < lands {
                        let (position, velocity) =
                            ballistic(s - from, launch, Vec3::new(8.0, 6.0, 0.0));
                        airborne(position, velocity, 1)
                    } else {
                        let x = 8.0 * (lands - from) + 4.0 * (s - lands);
                        Pose {
                            jump_count: 1,
                            ..moving(launch + Vec3::X * x as f32, Vec3::X * 4.0, true)
                        }
                    };
                    Arrival {
                        r: s + 0.52,
                        sample: sample(s + 0.5, SampleKind::Delta, pose),
                    }
                })
                .collect();
            let lowest = play_over(60, &arrivals, 2.4, Some(floor))
                .iter()
                .map(|(_, pose)| pose.position.y)
                .fold(f32::MAX, f32::min);
            assert!(
                lowest > floor - 1e-2,
                "phase {phase}: {} m into the floor",
                floor - lowest
            );
        }
    }

    #[test]
    fn a_long_frame_over_a_reversal_stays_on_the_path() {
        // A run at 8 m/s along x that turns round at 1.0 s, on a clean link, with one 200 ms frame
        // from 0.85 s over the turn: the path ends the frame ahead of where it began, on its way
        // back, and the avatar goes with it.
        let buffer = buffer_of((0..=20).map(|k| {
            let s = 0.1 * f64::from(k);
            let (x, v) = if k < 10 {
                (8.0 * s, 8.0)
            } else {
                (16.0 - 8.0 * s, -8.0)
            };
            (s, moving(Vec3::X * x as f32, Vec3::X * v, true))
        }));
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let mut t = 0.75;
        for dt in [0.05, 0.05, 0.2, 0.05, 0.05] {
            t += dt;
            let pose = sampler
                .sample(&buffer, &step(t, false), dt, in_view)
                .unwrap();
            assert!(pose.offset.length() < 1e-3, "{t}: {} off", pose.offset);
        }
    }

    /// A run along x at 8 m/s, sent every 100 ms and received 20 ms later, that stops dead at 4 s,
    /// at 32 m. The sender's uplink pauses from 1.0 s to `release` s and then lets everything
    /// through at once. The burst's first state, sent at 1.1 s, is stamped `early` seconds before
    /// `release`: at most 0.25, the furthest back the server places a state, and zero for a sender
    /// that sends no time of its own. The states after it, 100 ms apart to 5 s, show where the
    /// sender is by then.
    fn released_uplink(release: f64, early: f64) -> Vec<Arrival> {
        let truth = |s: f64| {
            let s = s.min(4.0) as f32;
            let v = if s < 4.0 { 8.0 } else { 0.0 };
            moving(Vec3::X * 8.0 * s, Vec3::X * v, true)
        };
        let before = (0..=10).map(|k| 0.1 * f64::from(k)).map(|s| (s, truth(s)));
        let first = std::iter::once((release - early, truth(1.1)));
        let after = (1..)
            .map(|k| release + 0.1 * f64::from(k))
            .take_while(|s| *s < 5.0)
            .map(|s| (s, truth(s)));
        before
            .chain(first)
            .chain(after)
            .map(|(s, pose)| Arrival {
                r: s + 0.02,
                sample: sample(s, SampleKind::Delta, pose),
            })
            .collect()
    }

    #[test]
    fn a_released_uplink_burst_never_draws_the_sender_back() {
        // The run-on carries the avatar 1.6 m past the newest state, and the burst's first state,
        // only 0.8 m past that one, puts the path behind the avatar.
        for release in [1.5, 2.0, 3.0, 4.0] {
            let frames = play_behind(
                Shaping::default(),
                &released_uplink(release, 0.0),
                10.0,
                0.2,
            );
            let mut furthest = f32::MIN;
            let mut back = 0.0f32;
            for (_, pose) in &frames {
                furthest = furthest.max(pose.position.x);
                back = back.max(furthest - pose.position.x);
            }
            assert!(back < 1e-3, "release at {release} s: drawn {back} m back");
            let (_, last) = frames.last().unwrap();
            assert!(
                (last.position.x - 32.0).abs() < 1e-2,
                "release at {release} s: ends at {}",
                last.position
            );
        }
    }

    #[test]
    fn a_released_uplink_burst_is_run_over_no_faster_than_the_catch_up_times_the_run() {
        // The burst's first state is stamped 250 ms before the release, so the pair after it covers
        // the whole pause in 350 ms, faster than the 8 m/s run.
        for release in [1.5, 2.0, 3.0] {
            let arrivals = released_uplink(release, 0.25);
            let fastest = drawn_velocities(&play_behind(Shaping::default(), &arrivals, 10.0, 0.2))
                .iter()
                .map(|(drawn, _)| drawn.length())
                .fold(0.0, f32::max);
            assert!(
                fastest <= DRAWN_CATCH_UP as f32 * 8.0 + 1e-2,
                "release at {release} s: drawn at {fastest} m/s"
            );
        }
    }

    #[test]
    fn a_draining_uplink_queue_does_not_let_the_avatar_dash() {
        // A run at 8 m/s, sent every 100 ms, whose uplink holds the states from 1.0 s on for a
        // stall and drains them at several times real time. The server takes the newest state in on
        // each of its ticks and stamps it at most 250 ms before its arrival. On the slower tiers a
        // chord still reads the queue, so there the sender's velocity is how the body moves.
        let cases = [(0.05, false), (0.05, true), (0.1, true), (0.2, true)]
            .into_iter()
            .flat_map(|tier| [(0.8, 4.0), (1.5, 4.0), (1.5, 8.0)].map(|queue| (tier, queue)))
            .flat_map(|(tier, queue)| [0.2, 0.7].map(|phase| (tier, queue, phase)));
        for ((tick, full_velocity), (stall, rate), phase) in cases {
            let reached = |s: f64| {
                if s > 1.01 {
                    s.max(1.0 + stall + (s - 1.0) / rate)
                } else {
                    s
                }
            };
            let sent: Vec<f64> = (0..=60).map(|k| 0.1 * f64::from(k)).collect();
            let mut arrivals: Vec<Arrival> = Vec::new();
            let mut taken = 0;
            for k in 0..=(6.0 / tick) as u32 {
                let now = tick * (f64::from(k) + phase);
                let newest = sent.partition_point(|s| reached(*s) <= now);
                if newest == taken {
                    continue;
                }
                taken = newest;
                let s = sent[newest - 1];
                let stamp = s.max(reached(s) - 0.25);
                let pose = Pose {
                    full_velocity,
                    ..moving(Vec3::X * 8.0 * s as f32, Vec3::X * 8.0, true)
                };
                arrivals.push(Arrival {
                    r: now + 0.02,
                    sample: sample(stamp, SampleKind::Delta, pose),
                });
            }
            let frames = play_behind(Shaping::default(), &arrivals, 5.9, 0.25 + tick);
            let fastest = drawn_velocities(&frames)
                .iter()
                .map(|(drawn, _)| drawn.length())
                .fold(0.0, f32::max);
            assert!(
                fastest <= DRAWN_CATCH_UP as f32 * 8.0 + 1e-2,
                "a {tick} s tick at {phase}, {stall} s at {rate} times: drawn at {fastest} m/s"
            );
        }
    }

    #[test]
    fn a_jump_during_a_catch_up_keeps_its_height() {
        // A run at 8 m/s on flat ground whose states from 1.1 to 1.9 s are lost. It jumps at 2.3 s,
        // while the avatar still catches up.
        let arrivals: Vec<Arrival> = (0..=50)
            .map(|k| 0.1 * f64::from(k))
            .filter(|s| *s < 1.05 || *s > 1.95)
            .map(|s| {
                let run = Vec3::X * 8.0;
                let (position, velocity) = ballistic(s - 2.3, run * 2.3, Vec3::new(8.0, 6.0, 0.0));
                let pose = if s > 2.35 && position.y > 0.01 {
                    airborne(position, velocity, 1)
                } else {
                    Pose {
                        jump_count: u32::from(s > 2.35),
                        ..moving(run * s as f32, run, true)
                    }
                };
                Arrival {
                    r: s + 0.02,
                    sample: sample(s, SampleKind::Delta, pose),
                }
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 4.9, 0.2);
        let behind = frames.iter().find(|(now, _)| *now >= 2.6).unwrap().1;
        assert!(behind.offset.x < -0.5, "caught up already: {behind:?}");
        let off = frames
            .iter()
            .filter(|(now, _)| *now >= 2.4)
            .map(|(_, pose)| pose.offset.y.abs())
            .fold(0.0, f32::max);
        assert!(off < 0.05, "{off} m off its arc");
    }

    #[test]
    fn an_avatar_ahead_of_a_path_that_stands_returns_to_it() {
        // A sender that runs at 8 m/s, then stops advancing at 1.05 s, against a belt, while it
        // still sends 8 m/s; its states from 1.1 to 1.4 s are lost. The run-on carries the avatar
        // over a metre past where the path stands, and it comes back rather than waiting there.
        let arrivals: Vec<Arrival> = (0..=40)
            .map(|k| 0.1 * f64::from(k))
            .filter(|s| *s <= 1.0 + 1e-9 || *s >= 1.5 - 1e-9)
            .map(|s| {
                let position = Vec3::X * 8.0 * s.min(1.05) as f32;
                Arrival {
                    r: s + 0.02,
                    sample: sample(s, SampleKind::Delta, moving(position, Vec3::X * 8.0, true)),
                }
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 3.5, 0.15);
        let furthest = frames
            .iter()
            .map(|(_, pose)| pose.position.x)
            .fold(f32::MIN, f32::max);
        assert!(furthest > 9.4, "{furthest} m");
        let (_, last) = frames.last().unwrap();
        assert!((last.position.x - 8.4).abs() < 1e-2, "{last:?}");
    }

    #[test]
    fn a_step_held_back_on_a_slope_keeps_the_avatar_on_it() {
        // A run at 8 m/s up and down a 30° ramp, by a velocity that is how the body moves, whose
        // states from 1.1 to 1.5 s are lost: coming again at 8 m/s, they leave the avatar behind
        // its path, closing under the drawn speed's cap; at 1 m/s, ahead of it, waiting.
        for grade in [0.577f32, -0.577] {
            for after in [8.0, 1.0] {
                let mut arrivals = run_with_gap(8.0, after, (1.0, 1.6));
                for arrival in &mut arrivals {
                    let pose = &mut arrival.sample.pose;
                    pose.full_velocity = true;
                    pose.position.y = grade * pose.position.x;
                    let velocity = pose.velocity.unwrap();
                    pose.velocity = Some(velocity + Vec3::Y * grade * velocity.x);
                }
                let frames = play_behind(Shaping::default(), &arrivals, 3.9, 0.15);
                let largest = frames
                    .iter()
                    .map(|(_, pose)| pose.offset.length())
                    .fold(0.0, f32::max);
                assert!(
                    largest > 0.5,
                    "{grade}, {after} m/s: {largest} m off the path"
                );
                for (now, pose) in &frames {
                    let off = pose.position.y - grade * pose.position.x;
                    assert!(
                        off.abs() < 0.02,
                        "{grade}, {after} m/s, {now}: {off} m off the ramp"
                    );
                }
            }
        }
    }

    #[test]
    fn an_avatar_waiting_for_its_path_on_a_lift_rides_it() {
        // A run at 8 m/s across a lift, rising or falling, that slows to 1 m/s while its states
        // from 1.1 to 1.5 s are lost: the avatar is ahead of its path for a while, and the lift
        // carries it meanwhile.
        for lift in [1.0f32, 3.0, -3.0] {
            let mut arrivals = run_with_gap(8.0, 1.0, (1.0, 1.6));
            for arrival in &mut arrivals {
                let height = lift * arrival.sample.server_secs as f32;
                let pose = &mut arrival.sample.pose;
                pose.full_velocity = true;
                pose.position.y = height;
                pose.velocity = pose.velocity.map(|velocity| velocity + Vec3::Y * lift);
            }
            let frames = play_behind(Shaping::default(), &arrivals, 3.9, 0.15);
            let off = frames
                .iter()
                .map(|(_, pose)| pose.offset.y.abs())
                .fold(0.0, f32::max);
            assert!(off < 1.0, "lift at {lift} m/s: {off} m off it");
        }
    }

    #[test]
    fn a_slow_walk_after_a_long_pause_is_not_drawn_back() {
        // A walk at 1.5 m/s whose uplink pauses for 3.2 s: the burst's first state is only 15 cm
        // on, so the path crosses the pause slower than [`REST_SPEED`]. The avatar, which the
        // run-on carried 30 cm ahead, waits for it.
        let walk = |s: f64| moving(Vec3::X * 1.5 * s as f32, Vec3::X * 1.5, true);
        let release = 4.2;
        let arrivals: Vec<Arrival> = (0..=11)
            .chain(43..=60)
            .map(|k| 0.1 * f64::from(k))
            .map(|s| {
                let stamp = if (1.05..1.15).contains(&s) {
                    release
                } else {
                    s
                };
                Arrival {
                    r: stamp + 0.02,
                    sample: sample(stamp, SampleKind::Delta, walk(s)),
                }
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 6.0, 0.2);
        let back = frames
            .windows(2)
            .map(|w| w[0].1.position.x - w[1].1.position.x)
            .fold(0.0, f32::max);
        assert!(back < 1e-3, "a frame draws it {back} m back");
    }

    #[test]
    fn a_run_on_turned_upwards_keeps_the_avatar_s_speed() {
        // A run at 8 m/s corrected to 1 cm behind where it is drawn, whose run-on past its newest
        // state at 1.0 s the capsule's sweep turns up a ramp: the path still moves across the
        // ground, so the avatar moves on with it.
        let run = |buffer: &mut SampleBuffer, from: usize, to: usize, back: f32| {
            for k in from..=to {
                let s = 0.1 * k as f64;
                let position = Vec3::X * (8.0 * s as f32 - back);
                buffer.insert(sample(
                    s,
                    SampleKind::Delta,
                    moving(position, Vec3::X * 8.0, true),
                ));
            }
        };
        let mut buffer = SampleBuffer::new();
        run(&mut buffer, 0, 9, 0.0);
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        let mut previous: Option<RenderedPose> = None;
        for k in 0..=11 {
            let t = 0.9 + f64::from(k) * dt;
            if k == 6 {
                // The state at 1.0 s comes as the playhead passes it.
                run(&mut buffer, 10, 10, 0.01);
            }
            let blocked = sampler.run_on(&buffer, t).filter(|_| k >= 6).map_or(
                Blocked::default(),
                |run_on| Blocked {
                    off: Vec3::Y * 0.3 * run_on.so_far.x,
                    taken: Vec3::Y * 0.3,
                },
            );
            let pose = sampler
                .sample_on(&buffer, &step(t, false), dt, in_view, blocked)
                .unwrap();
            if let Some(previous) = previous {
                let speed = (pose.position.x - previous.position.x) * 60.0;
                assert!((7.0..=10.5).contains(&speed), "{t}: drawn at {speed} m/s");
            }
            previous = Some(pose);
        }
    }

    #[test]
    fn an_avatar_waiting_for_its_path_comes_down_from_a_lost_landing() {
        // A jump on an 8 m/s run whose states from 1.1 to 1.5 s are lost, its landing among them,
        // the sender walking on at 1 m/s from there. The run-on leaves the avatar in the air ahead
        // of a path on the ground: it waits ahead for the path, but comes down at once.
        let arrivals: Vec<Arrival> = (0..=40)
            .map(|k| 0.1 * f64::from(k))
            .filter(|s| *s <= 1.0 + 1e-9 || *s >= 1.6 - 1e-9)
            .map(|s| {
                let pose = if s < 0.75 {
                    moving(Vec3::X * 8.0 * s as f32, Vec3::X * 8.0, true)
                } else if s < 1.05 {
                    let (position, velocity) =
                        ballistic(s - 0.7, Vec3::X * 5.6, Vec3::new(8.0, 6.0, 0.0));
                    airborne(position, velocity, 1)
                } else {
                    let walked = Vec3::X * (8.0 + (s - 1.0) as f32);
                    Pose {
                        jump_count: 1,
                        ..moving(walked, Vec3::X, true)
                    }
                };
                Arrival {
                    r: s + 0.02,
                    sample: sample(s, SampleKind::Delta, pose),
                }
            })
            .collect();
        let frames = play_behind(Shaping::default(), &arrivals, 3.9, 0.15);
        let (_, down) = frames.iter().find(|(now, _)| *now >= 2.2).unwrap();
        assert!(down.offset.x > 0.05, "already back: {down:?}");
        assert!(down.position.y < 0.05, "still in the air: {down:?}");
    }

    /// A walk at 1.5 m/s that steps off a 5 m ledge at 1.0 s, lands 0.7 s later and walks on, sent
    /// every 100 ms to 6 s and received 20 ms later, without the states between `lost.0` and
    /// `lost.1` s.
    fn walk_off_a_ledge(lost: (f64, f64)) -> Vec<Arrival> {
        (0..=60)
            .map(|k| 0.1 * f64::from(k))
            .filter(|s| *s < lost.0 || *s > lost.1)
            .map(|s| {
                let walked = Vec3::X * 1.5 * s as f32;
                let (fallen, velocity) = ballistic(s - 1.0, Vec3::X * 1.5, Vec3::X * 1.5);
                let pose = if s < 1.01 {
                    moving(walked, Vec3::X * 1.5, true)
                } else if fallen.y > -5.0 {
                    airborne(fallen, velocity, 0)
                } else {
                    moving(walked - Vec3::Y * 5.0, Vec3::X * 1.5, true)
                };
                Arrival {
                    r: s + 0.02,
                    sample: sample(s, SampleKind::Delta, pose),
                }
            })
            .collect()
    }

    #[test]
    fn a_fall_does_not_let_the_avatar_dash_across_the_ground() {
        // The states around the landing are lost for a second. The fall's 8 m/s stays in the buffer
        // while the avatar catches up with the walk.
        let arrivals = walk_off_a_ledge((1.45, 2.35));
        let fastest = drawn_velocities(&play_behind(Shaping::default(), &arrivals, 5.9, 0.2))
            .iter()
            .map(|(drawn, _)| drawn.length())
            .fold(0.0, f32::max);
        assert!(
            fastest <= DRAWN_CATCH_UP as f32 * 1.5 + 1e-2,
            "drawn at {fastest} m/s"
        );
    }

    #[test]
    fn a_fall_hidden_by_lost_states_does_not_sink_at_the_walk_s_pace() {
        // Every state in the air is lost, so only the gap's change of height tells of the fall.
        let arrivals = walk_off_a_ledge((1.05, 1.95));
        let frames = play_behind(Shaping::default(), &arrivals, 5.9, 0.2);
        let (_, down) = frames.iter().find(|(now, _)| *now >= 4.0).unwrap();
        assert!(down.offset.y.abs() < 0.2, "still {} off", down.offset);
    }

    #[test]
    fn a_run_on_a_collider_stops_late_is_drawn_back_to_it() {
        // A run at 4 m/s whose newest state is at 1.0 s, against a wall there that the capsule's
        // sweep finds only after 50 ms of run-on, the avatar already past it. The run-on's
        // velocity still points into the wall, but the avatar closes back on the wall rather than
        // waiting past it for a path that comes no further.
        let buffer = run_at(4.0);
        let wall = buffer.points().last().unwrap().position.x;
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let dt = 1.0 / 60.0;
        let mut furthest = f32::MIN;
        let mut last = f32::MIN;
        for k in 0..=60 {
            let t = 0.8 + f64::from(k) * dt;
            let blocked = sampler.run_on(&buffer, t).filter(|_| t > 1.06).map_or(
                Blocked::default(),
                |run_on| Blocked {
                    off: -run_on.so_far,
                    taken: Vec3::NEG_X,
                },
            );
            let pose = sampler
                .sample_on(&buffer, &step(t, false), dt, in_view, blocked)
                .unwrap();
            last = pose.position.x;
            furthest = furthest.max(last);
        }
        assert!(furthest > wall + 0.1, "{furthest} m, the wall at {wall} m");
        assert!((last - wall).abs() < 1e-2, "{last} m, the wall at {wall} m");
    }

    #[test]
    fn the_catch_up_caps_the_drawn_speed() {
        // The rejoin after the lost states catches the avatar up at the catch-up times the
        // run's speed and no faster, as shipped and as the setting moves it.
        let arrivals = run_with_gap(6.0, 6.0, (1.0, 1.6));
        for catch_up in [DRAWN_CATCH_UP, 1.5] {
            let shaping = Shaping {
                catch_up,
                ..Shaping::default()
            };
            let fastest = drawn_velocities(&play_behind(shaping, &arrivals, 4.0, 0.15))
                .iter()
                .map(|(drawn, _)| drawn.length())
                .fold(0.0, f32::max);
            let cap = catch_up as f32 * 6.0;
            assert!(
                (cap - 0.3..=cap + 1e-2).contains(&fastest),
                "{catch_up}: drawn at {fastest} m/s"
            );
        }
    }
}
