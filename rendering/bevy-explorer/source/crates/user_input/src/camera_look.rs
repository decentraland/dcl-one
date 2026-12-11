//! How the player camera turns under look input. Each zoom level runs its yaw and pitch as axes
//! with their own gain, and a speed that eases towards what the input asks for: in over the
//! axis's acceleration time, out over its deceleration time. A pitch that runs towards the end of
//! its range slows into it.

use std::f32::consts::PI;

use bevy::prelude::*;
use common::structs::{CameraSmoothing, CameraZoomLevel};

use crate::camera_zoom::pitch_limit;

/// Degrees per pointer unit that turn the yaw, and the first-person pitch, at the default
/// sensitivity.
const DEGREES_PER_UNIT: f32 = 0.1;
/// Orbit value per pointer unit that moves an orbiting camera's pitch at the default sensitivity.
/// The orbit runs from 0 to 1 across a half turn of pitch.
const ORBIT_PER_UNIT: f32 = 0.001;
/// `PrimaryCamera::sensitivity` at which the gains above apply as they are.
pub const DEFAULT_SENSITIVITY: f32 = 5.0;
/// Radians per unit of `PrimaryCamera::sensitivity` that the gamepad stick and the camera keys
/// turn by, per unit of input.
const OTHER_INPUT_RADIANS: f32 = 1.0 / 1000.0;
/// ln(0.01): an ease time is the time the gap takes to close to 1%.
const LN_RESIDUAL: f32 = -4.605_170_2;
/// The part of a pitch range, at either end, over which a pitch running into that end slows.
const END_SLOWDOWN: f32 = 0.1;
const EPSILON: f32 = 0.0001;

/// One axis's response to input.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AxisResponse {
    /// Radians per pointer unit at the default sensitivity.
    pub gain: f32,
    /// Seconds the speed takes to rise to what the input asks for.
    pub accel: f32,
    /// Seconds the speed takes to fall to what the input asks for.
    pub decel: f32,
}

/// The yaw and pitch responses of a level; `None` is a scene's camera that lets the player turn it.
pub fn level_response(level: Option<CameraZoomLevel>) -> [AxisResponse; 2] {
    let degrees = DEGREES_PER_UNIT.to_radians();
    let orbit = ORBIT_PER_UNIT * PI;
    let response = |gain, accel, decel| AxisResponse { gain, accel, decel };
    match level {
        Some(CameraZoomLevel::FirstPerson) | None => {
            [response(degrees, 0.1, 0.03), response(degrees, 0.1, 0.03)]
        }
        Some(CameraZoomLevel::ThirdPerson) => {
            [response(degrees, 0.1, 0.15), response(orbit, 0.0, 0.066)]
        }
        Some(CameraZoomLevel::Drone) => [response(degrees, 0.1, 0.2), response(orbit, 0.1, 0.1)],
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

/// The look input of one frame.
#[derive(Clone, Copy, Debug, Default)]
pub struct LookInput {
    /// Pointer motion while the camera holds the cursor, in pointer units, after the pointer
    /// sensitivity setting. Right and down are positive.
    pub pointer: Vec2,
    /// Gamepad stick and camera keys, in the engine's input units. Right and down are positive.
    pub other: Vec2,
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
    /// The yaw and pitch, in radians, the camera turns by this frame. `pitch` is the camera's
    /// pitch now, which the pitch slows towards the end of the level's range by; `sensitivity`
    /// is `PrimaryCamera::sensitivity`.
    pub fn turn(
        &mut self,
        level: Option<CameraZoomLevel>,
        input: LookInput,
        pitch: f32,
        sensitivity: f32,
        smoothing: CameraSmoothing,
        dt: f32,
    ) -> Vec2 {
        if self.level != Some(level) {
            self.level = Some(level);
            self.speed = [0.0; 2];
        }
        let scale = sensitivity / DEFAULT_SENSITIVITY;
        let response = level_response(level);
        // radians each axis is asked to turn this frame, left and up positive
        let asked = [0, 1].map(|axis| {
            -(input.pointer[axis] * response[axis].gain
                + input.other[axis] * DEFAULT_SENSITIVITY * OTHER_INPUT_RADIANS)
                * scale
        });

        match smoothing {
            CameraSmoothing::Raw => {
                self.speed = [0.0; 2];
                Vec2::from(asked)
            }
            CameraSmoothing::Drunk => {
                self.speed = [0.0; 2];
                smoothing.smooth(Vec2::from(asked), &mut self.filtered, dt)
            }
            CameraSmoothing::Smoothed => {
                if dt < EPSILON {
                    return Vec2::ZERO;
                }
                let range = level.map(|level| {
                    let limit = pitch_limit(level);
                    (-limit, limit)
                });
                let yaw = step(&mut self.speed[0], asked[0] / dt, response[0], None, dt);
                let pitch = step(
                    &mut self.speed[1],
                    asked[1] / dt,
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
        pointer: Vec2,
        pitch: &mut f32,
        dt: f32,
    ) -> Vec2 {
        let mut total = Vec2::ZERO;
        for _ in 0..frames {
            let turn = axes.turn(
                level,
                LookInput {
                    pointer,
                    other: Vec2::ZERO,
                },
                *pitch,
                DEFAULT_SENSITIVITY,
                CameraSmoothing::Smoothed,
                dt,
            );
            *pitch += turn.y;
            total += turn;
        }
        total
    }

    /// Held motion turns each level a tenth of a degree per pointer unit across, and an orbit a
    /// thousandth of its half turn per unit up or down, once the speed has caught up.
    #[test]
    fn a_held_motion_settles_at_the_levels_gain() {
        for (level, pitch_per_unit) in [
            (CameraZoomLevel::FirstPerson, 0.1f32.to_radians()),
            (CameraZoomLevel::ThirdPerson, 0.001 * PI),
            (CameraZoomLevel::Drone, 0.001 * PI),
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
                (turn.x + 1.0f32.to_radians()).abs() < 1e-4,
                "{level:?} yaw {turn}"
            );
            // the pitch had been at rest: an ease of zero reaches its speed at once
            if level == CameraZoomLevel::ThirdPerson {
                assert!(
                    (turn.y + pitch_per_unit).abs() < 1e-5,
                    "{level:?} pitch {turn}"
                );
            } else {
                assert!(turn.y < 0.0 && turn.y > -pitch_per_unit, "{level:?} {turn}");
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
        let asked = -1.0f32.to_radians();
        // 0.1 s to close the gap to 1%: one frame closes 1 - exp(-4.6 / 6)
        let expected = asked * (1.0 - (-4.605_17f32 / 6.0).exp());
        assert!((first.x - expected).abs() < 1e-5, "{first}");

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
        // a degree a frame, kept at 0.6 of itself each frame over a 0.15 s ease: q / (1 - q)
        // degrees more, about one and a half
        let q = (-4.605_17f32 / (60.0 * 0.15)).exp();
        let coast = (after + rest).x;
        assert!(
            (coast + (q / (1.0 - q)).to_radians()).abs() < 1e-4,
            "{coast}"
        );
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
        assert!(
            slow.x < -60f32.to_radians() && slow.x > -63f32.to_radians(),
            "{slow}"
        );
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

        let near_end = std::f32::consts::FRAC_PI_2 - 0.05 * PI;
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

    /// The raw setting turns by the gains with no easing; the stick and keys keep the engine's
    /// speed whatever the level.
    #[test]
    fn raw_input_turns_at_once_and_other_input_keeps_its_speed() {
        let mut axes = LookAxes::default();
        let turn = axes.turn(
            Some(CameraZoomLevel::ThirdPerson),
            LookInput {
                pointer: Vec2::new(10.0, 0.0),
                other: Vec2::new(0.0, 10.0),
            },
            0.0,
            DEFAULT_SENSITIVITY,
            CameraSmoothing::Raw,
            FRAME,
        );
        assert!((turn.x + 1.0f32.to_radians()).abs() < 1e-6, "{turn}");
        assert!((turn.y + 0.05).abs() < 1e-6, "{turn}");

        let doubled = LookAxes::default().turn(
            Some(CameraZoomLevel::Drone),
            LookInput {
                pointer: Vec2::new(10.0, 0.0),
                other: Vec2::ZERO,
            },
            0.0,
            2.0 * DEFAULT_SENSITIVITY,
            CameraSmoothing::Raw,
            FRAME,
        );
        assert!((doubled.x + 2.0f32.to_radians()).abs() < 1e-6, "{doubled}");
    }
}
