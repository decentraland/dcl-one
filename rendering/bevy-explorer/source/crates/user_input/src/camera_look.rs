//! How the player camera turns under look input. Each zoom level runs its yaw and pitch as axes
//! whose speed eases towards what the input asks for: in over the axis's acceleration time, out
//! over its deceleration time. A pitch that runs towards the end of its range slows into it.

use bevy::prelude::*;
use common::structs::{CameraSmoothing, CameraZoomLevel, LOOK_RADIANS_PER_UNIT};

use crate::camera_zoom::pitch_limit;

/// ln(0.01): an ease time is the time the gap takes to close to 1%.
const LN_RESIDUAL: f32 = -4.605_170_2;
/// The part of a pitch range, at either end, over which a pitch running into that end slows.
const END_SLOWDOWN: f32 = 0.1;
const EPSILON: f32 = 0.0001;

/// One axis's easing.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AxisResponse {
    /// Seconds the speed takes to rise to what the input asks for.
    pub accel: f32,
    /// Seconds the speed takes to fall to what the input asks for.
    pub decel: f32,
}

/// The yaw and pitch easing of a level; `None` is a scene's camera that lets the player turn it.
pub fn level_response(level: Option<CameraZoomLevel>) -> [AxisResponse; 2] {
    let response = |accel, decel| AxisResponse { accel, decel };
    match level {
        Some(CameraZoomLevel::FirstPerson) | None => [response(0.1, 0.03), response(0.1, 0.03)],
        Some(CameraZoomLevel::ThirdPerson) => [response(0.1, 0.15), response(0.0, 0.066)],
        Some(CameraZoomLevel::Drone) => [response(0.1, 0.2), response(0.1, 0.1)],
    }
}

/// The part of `gap` an ease over `time` seconds closes in `dt`.
fn damp(gap: f32, time: f32, dt: f32) -> f32 {
    if time < EPSILON || gap.abs() < EPSILON {
        return gap;
    }
    if dt < EPSILON {
        return 0.0;
    }
    gap * (1.0 - (LN_RESIDUAL / time * dt).exp())
}

/// The yaw and pitch speeds the player camera turns at, kept from frame to frame beside
/// `PrimaryCamera`.
#[derive(Component, Clone, Copy, Debug, Default)]
pub struct LookAxes {
    /// Radians per second: yaw, then pitch, positive left and up.
    speed: [f32; 2],
    /// The level the speeds belong to; a change of level starts them from rest.
    level: Option<Option<CameraZoomLevel>>,
    /// The filtered input of the heavy smoothing setting.
    filtered: Vec2,
}

impl LookAxes {
    /// The yaw and pitch, in radians, the camera turns by this frame. `input` is this frame's look
    /// input after the sensitivity settings, right and down positive; `pitch` is the camera's
    /// pitch now, which the pitch slows towards the end of the level's range by.
    pub fn turn(
        &mut self,
        level: Option<CameraZoomLevel>,
        input: Vec2,
        pitch: f32,
        smoothing: CameraSmoothing,
        dt: f32,
    ) -> Vec2 {
        if self.level != Some(level) {
            self.level = Some(level);
            self.speed = [0.0; 2];
        }
        // radians each axis is asked to turn this frame, left and up positive
        let asked = -input * LOOK_RADIANS_PER_UNIT;

        match smoothing {
            CameraSmoothing::Raw => {
                self.speed = [0.0; 2];
                asked
            }
            CameraSmoothing::Drunk => {
                self.speed = [0.0; 2];
                smoothing.smooth(asked, &mut self.filtered, dt)
            }
            CameraSmoothing::Smoothed => {
                if dt < EPSILON {
                    return Vec2::ZERO;
                }
                let response = level_response(level);
                let range = level.map(|level| {
                    let limit = pitch_limit(level);
                    (-limit, limit)
                });
                let yaw = step(&mut self.speed[0], asked.x / dt, response[0], None, dt);
                let pitch = step(
                    &mut self.speed[1],
                    asked.y / dt,
                    response[1],
                    range.map(|range| (pitch, range)),
                    dt,
                );
                Vec2::new(yaw, pitch)
            }
        }
    }
}

/// Moves `speed` (radians per second) towards `target` and returns the turn it makes in `dt`.
/// `bounded` is the axis's value and range when it does not wrap: a speed running into an end of
/// the range from within its last tenth is slowed into it.
fn step(
    speed: &mut f32,
    target: f32,
    response: AxisResponse,
    bounded: Option<(f32, (f32, f32))>,
    dt: f32,
) -> f32 {
    let time = if target.abs() < speed.abs() {
        response.decel
    } else {
        response.accel
    };
    *speed += damp(target - *speed, time, dt);

    if let Some((value, (min, max))) = bounded {
        let range = max - min;
        if response.decel > EPSILON && range > EPSILON && speed.abs() > EPSILON {
            let from = value.clamp(min, max);
            let to = (from + *speed * dt).clamp(min, max);
            let left = if *speed > 0.0 { max - to } else { to - min };
            if left < END_SLOWDOWN * range {
                *speed = damp(to - from, response.decel, dt) / dt;
            }
        }
    }
    *speed * dt
}

#[cfg(test)]
mod tests {
    use super::*;

    const FRAME: f32 = 1.0 / 60.0;

    fn run(
        axes: &mut LookAxes,
        level: Option<CameraZoomLevel>,
        frames: usize,
        input: Vec2,
        pitch: &mut f32,
        dt: f32,
    ) -> Vec2 {
        let mut total = Vec2::ZERO;
        for _ in 0..frames {
            let turn = axes.turn(level, input, *pitch, CameraSmoothing::Smoothed, dt);
            *pitch += turn.y;
            total += turn;
        }
        total
    }

    /// Held motion turns every level at the look speed once the speed has caught up.
    #[test]
    fn a_held_motion_settles_at_the_look_speed() {
        for level in [
            CameraZoomLevel::FirstPerson,
            CameraZoomLevel::ThirdPerson,
            CameraZoomLevel::Drone,
        ] {
            let mut axes = LookAxes::default();
            let mut pitch = 0.0;
            run(
                &mut axes,
                Some(level),
                30,
                Vec2::new(10.0, 0.0),
                &mut pitch,
                FRAME,
            );
            let turn = run(
                &mut axes,
                Some(level),
                1,
                Vec2::new(10.0, 1.0),
                &mut pitch,
                FRAME,
            );
            assert!(
                (turn.x + 10.0 * LOOK_RADIANS_PER_UNIT).abs() < 1e-5,
                "{level:?} yaw {turn}"
            );
            // the pitch had been at rest: an ease of zero reaches its speed at once
            if level == CameraZoomLevel::ThirdPerson {
                assert!(
                    (turn.y + LOOK_RADIANS_PER_UNIT).abs() < 1e-6,
                    "{level:?} pitch {turn}"
                );
            } else {
                assert!(
                    turn.y < 0.0 && turn.y > -LOOK_RADIANS_PER_UNIT,
                    "{level:?} {turn}"
                );
            }
        }
    }

    /// The first frame of motion turns a part of what was asked, and after the motion stops the
    /// camera runs on for a moment.
    #[test]
    fn a_turn_eases_in_and_out() {
        let mut axes = LookAxes::default();
        let mut pitch = 0.0;
        let level = Some(CameraZoomLevel::ThirdPerson);
        let first = run(&mut axes, level, 1, Vec2::new(10.0, 0.0), &mut pitch, FRAME);
        let asked = -10.0 * LOOK_RADIANS_PER_UNIT;
        // 0.1 s to close the gap to 1%: one frame closes 1 - exp(-4.6 / 6)
        let expected = asked * (1.0 - (-4.605_17f32 / 6.0).exp());
        assert!((first.x - expected).abs() < 1e-6, "{first}");

        run(
            &mut axes,
            level,
            30,
            Vec2::new(10.0, 0.0),
            &mut pitch,
            FRAME,
        );
        let after = run(&mut axes, level, 1, Vec2::ZERO, &mut pitch, FRAME);
        assert!(after.x < 0.0, "runs on after the motion stops: {after}");
        let rest = run(&mut axes, level, 60, Vec2::ZERO, &mut pitch, FRAME);
        // a frame's turn, kept at 0.6 of itself each frame over a 0.15 s ease: q / (1 - q) turns
        // more, about one and a half
        let q = (-4.605_17f32 / (60.0 * 0.15)).exp();
        let coast = (after + rest).x;
        assert!((coast - asked * q / (1.0 - q)).abs() < 1e-5, "{coast}");
        let still = run(&mut axes, level, 1, Vec2::ZERO, &mut pitch, FRAME);
        assert!(still.x.abs() < 1e-6, "comes to rest: {still}");
    }

    /// How far a held motion turns does not depend on the frame rate.
    #[test]
    fn a_held_motion_turns_alike_at_any_frame_rate() {
        let level = Some(CameraZoomLevel::Drone);
        let at = |fps: f32| {
            let mut axes = LookAxes::default();
            let mut pitch = 0.0;
            let frames = fps as usize;
            // the same motion per second, split over the frames
            let per_frame = Vec2::new(600.0, 0.0) / fps;
            let held = run(&mut axes, level, frames, per_frame, &mut pitch, 1.0 / fps);
            let coast = run(&mut axes, level, frames, Vec2::ZERO, &mut pitch, 1.0 / fps);
            held + coast
        };
        let (slow, fast) = (at(30.0), at(144.0));
        assert!(
            (slow.x - fast.x).abs() < 0.02 * slow.x.abs(),
            "{slow} {fast}"
        );
        // a slower ease out than in carries the camera a little past what was asked
        let asked = 600.0 * LOOK_RADIANS_PER_UNIT;
        assert!(slow.x < -asked && slow.x > -1.05 * asked, "{slow}");
    }

    /// A pitch driven at an end of its range slows over the last tenth of the range, and moving
    /// away from the end is not slowed.
    #[test]
    fn the_pitch_slows_into_the_end_of_its_range() {
        let level = Some(CameraZoomLevel::ThirdPerson);
        let up = Vec2::new(0.0, -5.0);
        let mut axes = LookAxes::default();
        let mut pitch = 0.0;
        let free = run(&mut axes, level, 1, up, &mut pitch, FRAME);

        let near_end = std::f32::consts::FRAC_PI_2 - 0.05 * std::f32::consts::PI;
        let mut axes = LookAxes::default();
        let mut pitch = near_end;
        let slowed = run(&mut axes, level, 1, up, &mut pitch, FRAME);
        assert!(slowed.y > 0.0 && slowed.y < 0.9 * free.y, "{free} {slowed}");

        let mut axes = LookAxes::default();
        let mut pitch = near_end;
        let away = run(&mut axes, level, 1, -up, &mut pitch, FRAME);
        assert!((away.y + free.y).abs() < 1e-6, "{free} {away}");
    }

    /// A change of level starts both axes from rest.
    #[test]
    fn a_new_level_starts_at_rest() {
        let mut axes = LookAxes::default();
        let mut pitch = 0.0;
        run(
            &mut axes,
            Some(CameraZoomLevel::ThirdPerson),
            30,
            Vec2::new(10.0, 0.0),
            &mut pitch,
            FRAME,
        );
        let turn = run(
            &mut axes,
            Some(CameraZoomLevel::FirstPerson),
            1,
            Vec2::ZERO,
            &mut pitch,
            FRAME,
        );
        assert_eq!(turn, Vec2::ZERO);
    }

    /// The raw setting turns at the look speed at once, with no easing.
    #[test]
    fn raw_input_turns_at_once() {
        let turn = LookAxes::default().turn(
            Some(CameraZoomLevel::ThirdPerson),
            Vec2::new(10.0, 10.0),
            0.0,
            CameraSmoothing::Raw,
            FRAME,
        );
        assert!(
            (turn + Vec2::splat(10.0 * LOOK_RADIANS_PER_UNIT)).length() < 1e-6,
            "{turn}"
        );
    }
}
