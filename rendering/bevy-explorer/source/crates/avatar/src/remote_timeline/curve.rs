use bevy::math::{DVec3, Vec3};

use super::{
    buffer::{Point, SampleBuffer, REST_SPEED},
    delay::PlayheadStep,
    wrap_angle,
};

/// A velocity change on one axis larger than this between two samples is an edge (a take-off,
/// a landing, a jump impulse) rather than acceleration the cubic can follow, m/s. Gravity changes
/// the vertical velocity by 2 m/s over a 100 ms pair.
const EDGE_SPEED_CHANGE: f32 = 3.0;
/// A pair across a pause or a loss is drawn from its velocities only while their trapezoid,
/// `Δs·(v0 + v1)/2`, lands within this much of its end, m, plus [`HOLE_MISMATCH_SHARE`] of the
/// longer of the two. Further off, the sender stopped, turned or started again in the silence,
/// and the cubic through the velocities would loop.
const HOLE_MISMATCH: f32 = 0.1;
const HOLE_MISMATCH_SHARE: f32 = 0.25;
/// Past the newest sample the avatar keeps its velocity this long, then slows to a halt over
/// the same time constant: it never goes further than `v·(LINEAR + FADE)`, 200 ms of travel.
const EXTRAPOLATE_LINEAR_SECS: f64 = 0.1;
const EXTRAPOLATE_FADE_SECS: f64 = 0.1;
/// Rate of the critically damped spring a correction offset settles on, 1/s. From rest an offset
/// falls to 53% of itself in 0.1 s and to 5% in 0.3 s, and moves at most 5.8 times its size a
/// second, 63 ms after the correction. Doubled while the path is at rest, and for a height above
/// the ground under an avatar whose path is on the ground: 5% in 0.15 s, at most 11.6 times its
/// size a second.
const OFFSET_RATE: f64 = 15.8;
/// While the path stands on the ground the avatar is drawn at most this far above the ground under
/// it, m: as far as the hips drop by default to plant the feet.
const GROUND_HEIGHT_MAX: f64 = crate::foot_ik::MAX_PELVIS_DROP as f64;
/// A correction larger than this is not smoothed: the avatar snaps.
const OFFSET_SNAP: f64 = 4.0;
/// An offset below this is dropped, m.
const OFFSET_NEGLIGIBLE: f64 = 1e-6;
/// Fritsch–Carlson: a cubic segment is monotone when its end slopes, as multiples of the
/// chord's, lie within this radius.
const MONOTONE_RADIUS_SQ: f64 = 9.0;
/// A chord shorter than this is flat for the monotone clamp, m or radians.
const FLAT_CHORD: f64 = 1e-6;

/// How a segment that crosses an edge is drawn. An edge is a take-off or a landing (the grounded
/// state changes), a jump impulse (the jump count changes), or, per axis, a velocity change
/// larger than [`EDGE_SPEED_CHANGE`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum EdgeMode {
    /// The sender's velocity changed at the segment's end, in the frame of the edge, so on an
    /// edge axis the end slope is the one just before the edge under constant acceleration,
    /// `2·Δp/Δs − v_start`, clamped monotone (Fritsch–Carlson). A take-off does not dip under
    /// the ground, a landing does not sink under it, and a stop does not overshoot and come
    /// back. Only the vertical axis between two airborne samples is left unclamped, so a jump
    /// arc keeps its apex.
    #[default]
    OneSidedHermite,
    /// A straight line across every edge segment, and across a segment with an idle end. No
    /// cubic can dip on such a segment, but it cuts any apex inside it short.
    #[cfg(test)]
    Linear,
    /// The sent velocities as slopes on every segment, edges included: the control the tests
    /// measure the edge modes against.
    #[cfg(test)]
    Plain,
}

/// How the heading moves between samples.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum YawMode {
    /// A Catmull-Rom curve through the samples' headings, clamped monotone, so a turn arriving in
    /// coarse steps neither stairs nor overshoots.
    #[default]
    Smooth,
    /// Each sample's heading from the moment the playhead reaches it until the next one: turns
    /// lag by up to a segment and step once per sample.
    #[cfg(test)]
    Stepped,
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
}

/// The pose of the path through `points` at server time `t`: before the first point, the first
/// point; between two points, their segment; past the last, a bounded extrapolation.
pub(crate) fn evaluate(
    points: &[Point],
    t: f64,
    edge: EdgeMode,
    yaw: YawMode,
) -> Option<CurvePose> {
    let first = points.first()?;
    if t <= first.s {
        return Some(hold(first));
    }
    let i = points.partition_point(|p| p.s <= t) - 1;
    if i + 1 == points.len() {
        return Some(extrapolate(points, t));
    }
    let (a, b) = (&points[i], &points[i + 1]);
    if b.snap {
        return Some(hold(a));
    }
    let span = b.s - a.s;
    let u = (t - a.s) / span;
    let (position, velocity) = segment_position(points, i, u, edge);
    let yaw = match yaw {
        #[cfg(test)]
        YawMode::Stepped => a.yaw,
        YawMode::Smooth => {
            let chord = f64::from(b.yaw - a.yaw);
            let mut m0 = catmull_rom(points, i, i, |p| f64::from(p.yaw));
            let mut m1 = catmull_rom(points, i + 1, i, |p| f64::from(p.yaw));
            monotone(&mut m0, &mut m1, chord);
            (f64::from(a.yaw) + hermite(chord, m0, m1, u).0) as f32
        }
    };
    Some(CurvePose {
        position,
        velocity: velocity / span as f32,
        yaw: wrap_angle(yaw),
        extrapolating: false,
    })
}

fn hold(point: &Point) -> CurvePose {
    CurvePose {
        position: point.position,
        velocity: Vec3::ZERO,
        yaw: wrap_angle(point.yaw),
        extrapolating: false,
    }
}

/// Position on segment `i` at `u ∈ [0, 1)` and its derivative in `u`.
fn segment_position(points: &[Point], i: usize, u: f64, edge: EdgeMode) -> (Vec3, Vec3) {
    let (a, b) = (&points[i], &points[i + 1]);
    let span = b.s - a.s;
    let chord = (b.position - a.position).to_array().map(f64::from);
    let mut m0 = [0.0; 3];
    let mut m1 = [0.0; 3];
    for axis in 0..3 {
        m0[axis] = tangent(points, i, i, span, axis);
        m1[axis] = tangent(points, i + 1, i, span, axis);
    }
    let contact = a.grounded != b.grounded;
    // A count changed on the ground is a jump clip ending or a count kept after landing, not an
    // impulse.
    let edge_pair = contact || (a.jump_count != b.jump_count && !(a.grounded && b.grounded));
    if unexplained_hole(a, b) {
        // A straight line: the silence says nothing of how the sender got there.
        m0 = chord;
        m1 = chord;
    } else {
        match edge {
            #[cfg(test)]
            EdgeMode::Linear => {
                let idle = |p: &Point| p.velocity.is_some_and(|v| v.length() < REST_SPEED);
                if edge_pair || idle(a) || idle(b) {
                    m0 = chord;
                    m1 = chord;
                }
            }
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
            #[cfg(test)]
            EdgeMode::Plain => {}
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
/// position: the sent velocity, or without one a Catmull-Rom slope.
fn tangent(points: &[Point], k: usize, i: usize, span: f64, axis: usize) -> f64 {
    match points[k].velocity {
        Some(velocity) => f64::from(velocity[axis]) * span,
        None => catmull_rom(points, k, i, |p| f64::from(p.position[axis])),
    }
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

/// Past the newest point: its velocity for [`EXTRAPOLATE_LINEAR_SECS`], then slowing to a halt,
/// so the offset never exceeds `v·0.2 s`. Without a velocity, the chord of a regular last pair.
/// A grounded avatar does not extrapolate vertically, and a falling one stops at the height it
/// last stood at, unless it is already below that (off a ledge).
fn extrapolate(points: &[Point], t: f64) -> CurvePose {
    let n = points.len() - 1;
    let last = &points[n];
    let mut velocity = match last.velocity {
        Some(velocity) => velocity,
        None if n > 0 && last.continuous && !last.snap => {
            let previous = &points[n - 1];
            (last.position - previous.position) / (last.s - previous.s) as f32
        }
        None => Vec3::ZERO,
    };
    if last.grounded {
        velocity.y = 0.0;
    }
    let ahead = t - last.s;
    let fading = (ahead - EXTRAPOLATE_LINEAR_SECS).max(0.0);
    let decay = (-fading / EXTRAPOLATE_FADE_SECS).exp();
    let travel = ahead.min(EXTRAPOLATE_LINEAR_SECS) + EXTRAPOLATE_FADE_SECS * (1.0 - decay);
    let mut position = last.position + velocity * travel as f32;
    let mut velocity = velocity * decay as f32;
    if !last.grounded && velocity.y < 0.0 {
        if let Some(floor) = last_floor(points).filter(|&floor| last.position.y >= floor) {
            if position.y <= floor {
                position.y = floor;
                velocity.y = 0.0;
            }
        }
    }
    CurvePose {
        position,
        velocity,
        yaw: wrap_angle(last.yaw),
        extrapolating: true,
    }
}

/// Height of the newest grounded point after the newest snap.
fn last_floor(points: &[Point]) -> Option<f32> {
    for point in points.iter().rev() {
        if point.grounded {
            return Some(point.position.y);
        }
        if point.snap {
            return None;
        }
    }
    None
}

/// What one remote avatar shows this frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct RenderedPose {
    /// The path's position plus the correction offset.
    pub(crate) position: Vec3,
    /// The path's own velocity, without the offset's motion: the gait does not react to a
    /// correction.
    pub(crate) velocity: Vec3,
    /// The path's heading plus the heading's correction offset, radians in `[−π, π)`.
    pub(crate) yaw: f32,
    pub(crate) offset: Vec3,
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
/// part a clamp drops: a velocity away from the path. The offset across the ground and its height
/// settle apart, so the ground can hold the height. The heading gets an offset of its own, the
/// short way round, on the same spring; a correction gives it no rate of turn. While the path is
/// at rest the position's offset settles twice as fast: an avatar sliding without steps shows
/// most.
///
/// While the path stands on the ground the avatar is kept between the ground under it and
/// [`GROUND_HEIGHT_MAX`] above it, and a height above it settles twice as fast. On level ground the
/// ground under it is the path's height. On a slope an avatar drawn ahead of the path or behind it
/// may also stand on the line the path's velocity climbs, so it follows the slope instead of
/// rising off it. A correction over 4 m, passing a snap point of the path and a snap point arriving
/// behind the playhead snap instead. The springs are solved in closed form, so how much of a
/// correction is left depends on the time since it, not on the frames drawn in between.
pub(crate) struct PoseSampler {
    edge: EdgeMode,
    yaw: YawMode,
    /// The position's offset across the ground, x and z.
    across: Settling,
    /// The position's offset in height, y.
    height: Settling,
    /// The heading's offset as x, radians in `[−π, π)`.
    heading: Settling,
    /// Playhead and buffer revision of the last frame drawn.
    last: Option<(f64, u64)>,
    /// The points the last frame was drawn from.
    path: Vec<Point>,
}

impl PoseSampler {
    pub(crate) fn new(edge: EdgeMode, yaw: YawMode) -> Self {
        Self {
            edge,
            yaw,
            across: Settling::default(),
            height: Settling::default(),
            heading: Settling::default(),
            last: None,
            path: Vec::new(),
        }
    }

    /// The pose to draw for a frame of `dt_real` real seconds that moved the playhead by `step`;
    /// `None` while the buffer is empty.
    pub(crate) fn sample(
        &mut self,
        buffer: &SampleBuffer,
        step: &PlayheadStep,
        dt_real: f64,
    ) -> Option<RenderedPose> {
        let points = buffer.points();
        let now = evaluate(points, step.t_play, self.edge, self.yaw)?;
        let revision = buffer.revision();
        let grounded = grounded_at(points, step.t_play);
        match self.last {
            None => self.clear(),
            Some((t_last, seen)) => {
                self.settle(now.velocity, grounded, dt_real);
                if seen != revision || step.hard_reset {
                    // Where the old path would have been drawn this frame.
                    let t_old = if step.hard_reset {
                        t_last + dt_real
                    } else {
                        step.t_play
                    };
                    if let Some(old) = evaluate(&self.path, t_old, self.edge, self.yaw) {
                        let jump = (old.position - now.position).as_dvec3();
                        let change = (old.velocity - now.velocity).as_dvec3();
                        let level = DVec3::new(1.0, 0.0, 1.0);
                        self.across.correct(jump * level, change * level);
                        self.height.correct(jump * DVec3::Y, change * DVec3::Y);
                        let turn = f64::from(wrap_angle(old.yaw - now.yaw));
                        let heading = self.heading.offset.x;
                        let turn = wrap_angle_f64(heading + turn) - heading;
                        self.heading.correct(DVec3::X * turn, DVec3::ZERO);
                    }
                }
                if (self.across.offset + self.height.offset).length() > OFFSET_SNAP
                    || crosses_snap(points, t_last, step.t_play)
                    || (seen != revision && snap_arrived_behind(&self.path, points, step.t_play))
                {
                    self.clear();
                }
                if grounded {
                    let (low, high) = ground_under(now.velocity, self.across.offset);
                    let height = &mut self.height;
                    if height.offset.y < low {
                        *height = Settling {
                            offset: DVec3::Y * low,
                            ..Settling::default()
                        };
                    } else if height.offset.y > high + GROUND_HEIGHT_MAX {
                        height.offset.y = high + GROUND_HEIGHT_MAX;
                    }
                }
            }
        }
        if self.last.map(|(_, seen)| seen) != Some(revision) {
            self.path.clear();
            self.path.extend_from_slice(points);
        }
        self.last = Some((step.t_play, revision));
        let offset = (self.across.offset + self.height.offset).as_vec3();
        let yaw_offset = self.heading.offset.x as f32;
        Some(RenderedPose {
            position: now.position + offset,
            velocity: now.velocity,
            yaw: wrap_angle(now.yaw + yaw_offset),
            offset,
            yaw_offset,
            extrapolating: now.extrapolating,
        })
    }

    fn clear(&mut self) {
        self.across = Settling::default();
        self.height = Settling::default();
        self.heading = Settling::default();
    }

    /// Moves the offsets `dt` seconds along their springs, for a path moving at `path_velocity`
    /// that stands on the ground or not.
    fn settle(&mut self, path_velocity: Vec3, grounded: bool, dt: f64) {
        let rate = if path_velocity.length() < REST_SPEED {
            2.0 * OFFSET_RATE
        } else {
            OFFSET_RATE
        };
        let above_ground = grounded && {
            let (_, high) = ground_under(path_velocity, self.across.offset);
            self.height.offset.y > high + OFFSET_NEGLIGIBLE
        };
        self.across.settle(rate, dt);
        let height_rate = if above_ground {
            2.0 * OFFSET_RATE
        } else {
            rate
        };
        self.height.settle(height_rate, dt);
        self.heading.settle(OFFSET_RATE, dt);
    }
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
    /// floor to the speed the offset closes at.
    fn settle(&mut self, rate: f64, dt: f64) {
        let length_sq = self.offset.length_squared();
        if length_sq < OFFSET_NEGLIGIBLE * OFFSET_NEGLIGIBLE {
            *self = Self::default();
            return;
        }
        self.floor = self.floor.max(-self.velocity.dot(self.offset) / length_sq);
        let rate = rate.max(self.floor);
        let j = self.velocity + self.offset * rate;
        let dt = dt.max(0.0);
        let decay = (-rate * dt).exp();
        self.offset = (self.offset + j * dt) * decay;
        self.velocity = (self.velocity - j * (rate * dt)) * decay;
    }
}

/// Where the ground under an avatar drawn `across` off a path on the ground, moving at `velocity`,
/// lies relative to the path's height: between that height and the line the path climbs along,
/// `velocity.y / |velocity across|` times the part of `across` along the path, as the low and the
/// high of the two. A path that barely moves across the ground climbs along no line.
fn ground_under(velocity: Vec3, across: DVec3) -> (f64, f64) {
    let velocity = velocity.as_dvec3();
    let level = DVec3::new(velocity.x, 0.0, velocity.z);
    if level.length() < f64::from(REST_SPEED) {
        return (0.0, 0.0);
    }
    let slope = velocity.y * across.dot(level) / level.length_squared();
    (slope.min(0.0), slope.max(0.0))
}

/// Whether the path stands on the ground at `t`: the point at or before it is grounded, and so
/// is the next one if there is one. A take-off segment is in the air from its start, a landing
/// segment until its end.
fn grounded_at(points: &[Point], t: f64) -> bool {
    let i = points.partition_point(|p| p.s <= t).saturating_sub(1);
    points.get(i).is_some_and(|p| p.grounded) && points.get(i + 1).is_none_or(|p| p.grounded)
}

/// Whether the playhead passed a snap point moving from `from` to `to`, in either direction.
fn crosses_snap(points: &[Point], from: f64, to: f64) -> bool {
    let (low, high) = if from <= to { (from, to) } else { (to, from) };
    points.iter().any(|p| p.snap && p.s > low && p.s <= high)
}

/// Whether `points` holds a snap point at or before `t` that `old` did not: a teleport that
/// arrived after the playhead passed it.
fn snap_arrived_behind(old: &[Point], points: &[Point], t: f64) -> bool {
    points
        .iter()
        .take_while(|p| p.s <= t)
        .any(|p| p.snap && !old.iter().any(|q| q.snap && q.s == p.s))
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
        delay::Tier,
        Pose, SampleKind,
    };

    const GRAVITY: f32 = -20.0;
    const JUMP_SPEED: f32 = 8.9;
    const MODES: [EdgeMode; 2] = [EdgeMode::OneSidedHermite, EdgeMode::Linear];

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
        let mut buffer = SampleBuffer::new(Tier::Near);
        for (s, pose) in samples {
            buffer.insert(sample(s, SampleKind::Delta, pose));
        }
        buffer
    }

    fn pose_at(buffer: &SampleBuffer, t: f64, edge: EdgeMode) -> CurvePose {
        evaluate(buffer.points(), t, edge, YawMode::Smooth).unwrap()
    }

    /// Times from `from` to `to` in 1 ms steps.
    fn millis(from: f64, to: f64) -> impl Iterator<Item = f64> {
        let steps = ((to - from) * 1000.0).round() as usize;
        (0..=steps).map(move |k| from + k as f64 * 0.001)
    }

    #[test]
    fn a_jump_arc_between_airborne_samples_is_exact() {
        let launch = Vec3::new(3.0, JUMP_SPEED, -1.0);
        for edge in MODES {
            for quantized in [false, true] {
                let mut buffer = SampleBuffer::new(Tier::Near);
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
                let plain = lowest(&buffer, 0.0, 0.3, EdgeMode::Plain);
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
        let plain = lowest(&buffer, 0.0, 0.2, EdgeMode::Plain);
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
    fn linear_edges_cut_the_apex_that_one_sided_hermite_keeps() {
        let (buffer, apex) = double_jump();
        let peak = |edge| {
            millis(0.4, 0.48)
                .map(|t| pose_at(&buffer, t, edge).position.y)
                .fold(f32::MIN, f32::max)
        };
        let one_sided = peak(EdgeMode::OneSidedHermite);
        let linear = peak(EdgeMode::Linear);
        assert!((one_sided - apex).abs() <= 1e-3, "{one_sided} vs {apex}");
        assert!(
            apex - linear >= 0.01,
            "linear peaks at {linear}, apex {apex}"
        );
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
    }

    #[test]
    fn a_late_landing_does_not_extrapolate_under_the_ground() {
        // A jump from a floor at 2 m whose landing is late: the last sample is 0.7 m up, falling
        // at 7 m/s, and 200 ms of travel would take it 0.7 m under.
        let floor = Vec3::new(0.0, 2.0, 0.0);
        let launch = Vec3::new(4.0, JUMP_SPEED, 0.0);
        let mut samples = vec![(0.0, moving(floor, Vec3::X * 4.0, true))];
        for k in 1..=8 {
            let s = 0.1 * k as f64;
            let (position, velocity) = ballistic(s, floor, launch);
            samples.push((s, airborne(position, velocity, 1)));
        }
        let buffer = buffer_of(samples);
        let lowest = lowest(&buffer, 0.8, 3.0, EdgeMode::default());
        assert!(lowest >= floor.y - 1e-6, "{lowest} m");
        assert!(
            lowest <= floor.y + 1e-3,
            "it still falls to the floor: {lowest} m"
        );

        // Off a ledge, already below where it stood: the fall goes on.
        let samples = [
            (0.0, moving(floor, Vec3::X * 4.0, true)),
            (
                0.1,
                airborne(
                    floor + Vec3::new(0.4, -0.1, 0.0),
                    Vec3::new(4.0, -2.0, 0.0),
                    0,
                ),
            ),
        ];
        let buffer = buffer_of(samples);
        assert!(pose_at(&buffer, 0.3, EdgeMode::default()).position.y < floor.y - 0.4);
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
            let edge = EdgeMode::OneSidedHermite;
            assert_eq!(pose_at(&ended, t, edge), pose_at(&kept, t, edge), "{t}");
        }
    }

    #[test]
    fn stepped_yaw_lags_and_jumps_where_smooth_yaw_follows() {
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
        let yaw = |t: f64, mode| {
            evaluate(buffer.points(), t, EdgeMode::default(), mode)
                .unwrap()
                .yaw
        };
        let worst_error = |mode| {
            millis(0.0, 1.0)
                .map(|t| (yaw(t, mode) - rate * t as f32).abs())
                .fold(0.0f32, f32::max)
                .to_degrees()
        };
        let worst_jump = |mode| {
            (1..10)
                .map(|k| {
                    let s = 0.1 * k as f64;
                    (yaw(s + 1e-4, mode) - yaw(s - 1e-4, mode)).abs()
                })
                .fold(0.0f32, f32::max)
                .to_degrees()
        };
        assert!(worst_error(YawMode::Smooth) < 0.1);
        assert!(worst_jump(YawMode::Smooth) < 0.1);
        assert!(worst_error(YawMode::Stepped) > 8.0);
        assert!(worst_jump(YawMode::Stepped) > 8.0);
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
        let mut buffer = SampleBuffer::new(Tier::Far);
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
        let mut buffer = SampleBuffer::new(Tier::Near);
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
    /// hard reset), returning the frame times and poses.
    fn play(fps: u32, arrivals: &[Arrival], until: f64) -> Vec<(f64, RenderedPose)> {
        let mut buffer = SampleBuffer::new(Tier::Near);
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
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
            if let Some(pose) = sampler.sample(&buffer, &step, dt) {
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
            for ((now, a), (_, b)) in reference.iter().zip(&other) {
                assert!((*a - *b).length() < 1e-5, "{fps} fps at {now}: {a} vs {b}");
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
        let settled = frames
            .iter()
            .find(|(now, _)| *now >= 10.0 / 6.0 + 0.8)
            .unwrap()
            .1;
        assert!(settled.offset.length() < 1e-3, "{}", settled.offset);
    }

    /// A spring holding a correction of `offset` moving at `velocity`.
    fn settling(offset: DVec3, velocity: DVec3) -> Settling {
        let mut spring = Settling::default();
        spring.correct(offset, velocity);
        spring
    }

    #[test]
    fn the_spring_settles_in_0_3_s_and_splits_exactly() {
        // From rest: 53% left after 0.1 s, 5% after 0.3 s, and at its fastest, 63 ms in, it moves
        // 5.8 times its size a second.
        let after = |t: f64| {
            let mut spring = settling(DVec3::X, DVec3::ZERO);
            spring.settle(OFFSET_RATE, t);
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
                whole.settle(OFFSET_RATE, 0.3);
                let mut parts = settling(x, v);
                parts.settle(OFFSET_RATE, split);
                parts.settle(OFFSET_RATE, 0.3 - split);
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
                spring.settle(OFFSET_RATE, 1.0 / 120.0);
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
            spring.settle(rate, 1.0 / 120.0);
            assert!(spring.offset.x >= 0.0, "{frame}: {}", spring.offset);
        }
        // Closing fast keeps its speed at the start.
        let mut spring = settling(DVec3::X * 0.1, DVec3::X * -8.0);
        spring.settle(OFFSET_RATE, 1e-6);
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
            plain.settle(OFFSET_RATE, 1.0 / 60.0);
            turned.settle(OFFSET_RATE, 1.0 / 60.0);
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
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
        let dt = 1.0 / 60.0;
        let mut t = 0.3;
        let mut drawn = Vec::new();
        for k in 0..30 {
            let reset = k == 10;
            if reset {
                t -= 0.1;
            }
            let pose = sampler.sample(&buffer, &step(t, reset), dt).unwrap();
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

    /// A jump from a floor at 0 that lands at 0.8 s on `landing` and runs on there, sampled at
    /// 10 Hz and received 20 ms later, except that from the landing on the samples are held up
    /// and arrive at `held_until`.
    fn jump_onto(landing: f32, held_until: f64) -> Vec<Arrival> {
        let launch = Vec3::new(4.0, JUMP_SPEED, 0.0);
        (0..=14)
            .map(|k| {
                let s = 0.1 * k as f64;
                let pose = match k {
                    0 => moving(Vec3::ZERO, Vec3::X * 4.0, true),
                    1..=7 => {
                        let (position, velocity) = ballistic(s, Vec3::ZERO, launch);
                        airborne(position, velocity, 1)
                    }
                    _ => Pose {
                        jump_count: 1,
                        ..moving(Vec3::new(4.0 * s as f32, landing, 0.0), Vec3::X * 4.0, true)
                    },
                };
                Arrival {
                    r: if k >= 8 { held_until } else { s + 0.02 },
                    sample: sample(s, SampleKind::Delta, pose),
                }
            })
            .collect()
    }

    #[test]
    fn a_late_landing_on_a_ledge_is_not_drawn_inside_it() {
        // Landing a metre up, the landing 350 ms late: the fall extrapolates down to the floor it
        // left, 60 cm inside the ledge, by the time the landing arrives.
        let held_until = 1.15;
        let frames = play(60, &jump_onto(1.0, held_until), 1.6);
        let arrival = frames
            .iter()
            .position(|(now, _)| *now >= held_until - 1e-9)
            .unwrap();
        assert!(frames[arrival - 1].1.position.y < 0.5);
        for (now, pose) in &frames[arrival..] {
            assert!(
                pose.offset.y >= 0.0,
                "{now}: {} m below the path",
                -pose.offset.y
            );
            assert!(
                pose.position.y >= 1.0 - 1e-4,
                "{now}: at {} m",
                pose.position.y
            );
        }
    }

    #[test]
    fn a_late_landing_is_drawn_within_the_feet_reach_of_the_ground() {
        // Jumping a metre down off a ledge, the landing 400 ms late: the fall extrapolates only
        // down to the ledge and hangs there, and the landing arrives with the path on the floor.
        // The avatar comes down to 40 cm above the floor and settles from there.
        let ledge = Vec3::Y;
        let arrivals: Vec<Arrival> = jump_onto(-1.0, 1.3)
            .into_iter()
            .map(|a| {
                let mut sample = a.sample;
                sample.pose.position += ledge;
                Arrival { r: a.r, sample }
            })
            .collect();
        let frames = play(60, &arrivals, 1.6);
        let arrival = frames
            .iter()
            .position(|(now, _)| *now >= 1.3 - 1e-9)
            .unwrap();
        assert!(frames[arrival - 1].1.position.y > 1.0);
        let landed = frames[arrival].1;
        assert!(
            (landed.position.y - 0.4).abs() < 1e-4,
            "{}",
            landed.position
        );
        for w in frames[arrival..].windows(2) {
            let (now, height) = (w[1].0, w[1].1.offset.y);
            assert!((0.0..=w[0].1.offset.y).contains(&height), "{now}: {height}");
        }
    }

    /// Offsets on `buffer` from a hard reset of `back` seconds at `t`, for `frames` frames at
    /// 60 fps after it.
    fn after_reset(buffer: &SampleBuffer, t: f64, back: f64, frames: usize) -> Vec<Vec3> {
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
        let dt = 1.0 / 60.0;
        sampler.sample(buffer, &step(t, false), dt);
        let mut t = t + dt - back;
        let mut offsets = Vec::new();
        for k in 0..=frames {
            offsets.push(sampler.sample(buffer, &step(t, k == 0), dt).unwrap().offset);
            t += dt;
        }
        offsets
    }

    /// What a spring left of an offset `x0` that started at rest, after `t` seconds.
    fn settled(x0: f32, rate: f64, t: f64) -> f32 {
        x0 * ((-rate * t).exp() * (1.0 + rate * t)) as f32
    }

    /// A run at 4 m/s along x on a floor at `y`, sampled at 10 Hz for a second.
    fn run_on(y: f32) -> impl Iterator<Item = (f64, Pose)> {
        (0..=10).map(move |k| {
            let s = 0.1 * k as f64;
            let position = Vec3::new(4.0 * s as f32, y, 0.0);
            (s, moving(position, Vec3::X * 4.0, true))
        })
    }

    #[test]
    fn height_above_the_ground_settles_twice_as_fast() {
        // A run on a floor 10 cm up turns out, with the playhead at 0.5 s, to be on the floor at
        // 0: the avatar is 10 cm above the ground and comes down twice as fast as the spring.
        let mut buffer = buffer_of(run_on(0.1));
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
        let dt = 1.0 / 60.0;
        sampler.sample(&buffer, &step(0.5, false), dt);
        for (s, pose) in run_on(0.0) {
            assert_eq!(
                buffer.insert(sample(s, SampleKind::Delta, pose)),
                Inserted::Duplicate
            );
        }
        for k in 0..=12 {
            let offset = sampler
                .sample(&buffer, &step(0.5 + dt * f64::from(k + 1), false), dt)
                .unwrap()
                .offset;
            let up = settled(0.1, 2.0 * OFFSET_RATE, dt * f64::from(k));
            assert!(offset.x.abs() < 1e-6, "{k}: {offset}");
            assert!((offset.y - up).abs() < 1e-5, "{k}: {offset} vs {up}");
        }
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
        // Standing still; the sample of 1.0 s, 30 cm aside, arrives with the playhead at 1.2 s.
        let mut buffer =
            buffer_of((0..10).map(|k| (0.1 * k as f64, moving(Vec3::ZERO, Vec3::ZERO, true))));
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
        let dt = 1.0 / 60.0;
        sampler.sample(&buffer, &step(1.2, false), dt);
        buffer.insert(sample(
            1.0,
            SampleKind::Delta,
            moving(Vec3::X * 0.3, Vec3::ZERO, true),
        ));
        for k in 0..=12 {
            let offset = sampler
                .sample(&buffer, &step(1.2 + dt * f64::from(k + 1), false), dt)
                .unwrap()
                .offset;
            let left = settled(-0.3, 2.0 * OFFSET_RATE, dt * f64::from(k));
            assert!((offset.x - left).abs() < 1e-5, "{k}: {offset} vs {left}");
        }
    }

    #[test]
    fn a_late_step_up_on_the_ground_is_not_drawn_inside_it() {
        // Running onto a step 30 cm up at 0.8 s, the samples from there on held up until 1.15 s:
        // the run extrapolates along the floor, under the step, and the path stays on the ground
        // throughout.
        let arrivals: Vec<Arrival> = (0..=14)
            .map(|k| {
                let s = 0.1 * k as f64;
                let up = if k >= 8 { 0.3 } else { 0.0 };
                let position = Vec3::new(4.0 * s as f32, up, 0.0);
                Arrival {
                    r: if k >= 8 { 1.15 } else { s + 0.02 },
                    sample: sample(s, SampleKind::Delta, moving(position, Vec3::X * 4.0, true)),
                }
            })
            .collect();
        let frames = play(60, &arrivals, 1.6);
        let arrival = frames
            .iter()
            .position(|(now, _)| *now >= 1.15 - 1e-9)
            .unwrap();
        assert!(frames[arrival - 1].1.position.y < 0.1);
        for (now, pose) in &frames[arrival..] {
            assert!(pose.offset.y >= 0.0, "{now}: {}", pose.offset);
            assert!(pose.position.y >= 0.3 - 1e-4, "{now}: {}", pose.position);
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
    fn a_hard_reset_is_smoothed_unless_it_is_large() {
        for (speed, smoothed) in [(1.5, true), (30.0, false)] {
            let buffer = run_at(speed);
            let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
            let dt = 1.0 / 60.0;
            sampler.sample(&buffer, &step(0.5, true), dt);
            // The playhead jumps 200 ms back: 0.3 m at a walk, 6 m at 30 m/s.
            let pose = sampler
                .sample(&buffer, &step(0.5 + dt - 0.2, true), dt)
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

    #[test]
    fn passing_a_teleport_clears_the_offset() {
        let speed = 4.0;
        let mut buffer = run_at(speed);
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
        let dt = 1.0 / 60.0;
        // Extrapolating past the run's end at 1.0 s.
        let mut t = 1.0;
        while t < 1.1 {
            sampler.sample(&buffer, &step(t, false), dt);
            t += dt;
        }
        let target = Vec3::new(10.0, 0.0, 2.0);
        buffer.insert(sample(
            1.2,
            SampleKind::Teleport,
            moving(target, Vec3::ZERO, true),
        ));
        let pose = sampler.sample(&buffer, &step(t, false), dt).unwrap();
        assert!(pose.offset.length() > 0.1, "{}", pose.offset);
        while t < 1.2 {
            t += dt;
            let pose = sampler.sample(&buffer, &step(t, false), dt).unwrap();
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
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
        let dt = 1.0 / 60.0;
        let mut t = 0.5;
        while t < 0.65 {
            sampler.sample(&buffer, &step(t, false), dt);
            t += dt;
        }
        // Two metres aside, at a time the playhead has already passed.
        let target = Vec3::new(2.4, 0.0, 2.0);
        buffer.insert(sample(
            0.6,
            SampleKind::Teleport,
            moving(target, Vec3::ZERO, true),
        ));
        let pose = sampler.sample(&buffer, &step(t, false), dt).unwrap();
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
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
        let dt = 1.0 / 60.0;
        sampler.sample(&buffer, &step(0.3, true), dt);
        // The playhead jumps 200 ms back, 36° of the turn: from 207° to 171°.
        let pose = sampler
            .sample(&buffer, &step(0.3 + dt - 0.2, true), dt)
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
            sampler.sample(&buffer, &step(t, false), dt);
        }
        let settled = sampler.sample(&buffer, &step(t + dt, false), dt).unwrap();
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
        let mut buffer = SampleBuffer::new(Tier::Near);
        let mut sampler = PoseSampler::new(EdgeMode::default(), YawMode::default());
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
            let Some(pose) = sampler.sample(&buffer, &step(now - 0.08, false), dt) else {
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
}
