//! The movement state of a remote avatar on its timeline: grounded, the announced jump, air jump
//! or glide, and the take-off of the jump in flight, each from the newest point the playhead has
//! reached. The state changes in the frame the playhead passes a point, the frame the body is
//! drawn there, so the take-off clip starts as the body leaves the ground and the landing ends
//! the jump as the body reaches it.

use super::{buffer::Point, delay::PlayheadStep};

/// Leaving the ground faster than this, m/s up, is a take-off even when the sender announces no
/// jump. A walk off a ledge or down a slope leaves it without rising.
const LIFT_OFF_SPEED: f32 = 1.0;

/// The movement state a sample announces, from the sender's jump count, glider state and jump
/// flags (comms' `remote_move_kind`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Announced {
    #[default]
    None,
    Jump,
    DoubleJump,
    Glide,
}

impl Announced {
    /// An air jump or a glide: a clip of its own over the jump.
    fn air_move(self) -> bool {
        matches!(self, Announced::DoubleJump | Announced::Glide)
    }
}

/// The movement state shown on a remote avatar.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Locomotion {
    pub(crate) grounded: bool,
    pub(crate) announced: Announced,
    /// Local virtual time the jump in flight took off: the moment the playhead reached the point
    /// that started it. `None` on the ground.
    pub(crate) take_off: Option<f64>,
}

impl Default for Locomotion {
    fn default() -> Self {
        Self {
            grounded: true,
            announced: Announced::None,
            take_off: None,
        }
    }
}

impl Locomotion {
    /// The state after the playhead reaches `point` at local time `at`.
    ///
    /// A point that announces a jump, an air jump or a glide, or that leaves the ground rising,
    /// takes off when no jump is in flight: a sender that walked off a ledge counts the fall, and
    /// a glider closed in the air, as a jump, and that jump continues the fall. A grounded point
    /// that announces no jump lands. So the server's merged ticks lose nothing: a count that
    /// goes from 0 to 2 within one tick takes off and plays the air jump, and a glider that
    /// opens or closes between two points still opens or closes.
    fn reach(self, point: &Point, at: f64) -> Self {
        let lifts_off = self.grounded
            && !point.grounded
            && point.velocity.is_some_and(|v| v.y > LIFT_OFF_SPEED);
        let mut take_off = self.take_off;
        if take_off.is_none() && (point.announced != Announced::None || lifts_off) {
            take_off = Some(at);
        }
        if point.grounded && point.announced != Announced::Jump {
            take_off = None;
        }
        Self {
            grounded: point.grounded,
            announced: point.announced,
            take_off,
        }
    }

    /// Whether `next` ends a jump or an air move this state shows.
    fn ended_by(&self, next: &Self) -> bool {
        (self.take_off.is_some() && next.take_off.is_none())
            || (self.announced.air_move() && !next.announced.air_move())
    }

    /// Whether `next` starts a jump or an air move this state does not show.
    fn started_by(&self, next: &Self) -> bool {
        (self.take_off.is_none() && next.take_off.is_some())
            || (!self.announced.air_move() && next.announced.air_move())
    }
}

/// Steps one avatar's movement state along its path as the playhead passes the points.
///
/// The points a frame passes are applied in order, each at the moment the playhead reached it.
/// A long frame, or a hop shorter than one, can pass a take-off and its landing together; the
/// landing then waits for the next frame, so the jump is shown for one frame rather than lost.
/// The same holds for an air jump or a glide passed together with its end.
#[derive(Default)]
pub(crate) struct StateSampler {
    state: Option<Locomotion>,
    /// Server time of the newest point applied; `None` before the first and on a new clock.
    applied: Option<f64>,
}

impl StateSampler {
    /// A new clock: its points are applied from its first, onto the state shown.
    pub(crate) fn restart(&mut self) {
        self.applied = None;
    }

    /// The state for a frame of `dt_real` real seconds ending at local time `now` that moved the
    /// playhead by `step`; `None` while the path is empty.
    pub(crate) fn advance(
        &mut self,
        points: &[Point],
        step: &PlayheadStep,
        dt_real: f64,
        now: f64,
    ) -> Option<Locomotion> {
        let start = self
            .applied
            .map_or(0, |applied| points.partition_point(|p| p.s <= applied));
        let mut end = points.partition_point(|p| p.s <= step.t_play);
        if self.state.is_none() {
            // Before its first point the path holds it, and so does the state.
            end = end.max(1).min(points.len());
        }
        let mut state = self.state.unwrap_or_default();
        let mut started = false;
        for point in points.get(start..end).unwrap_or_default() {
            // When the playhead passed the point. A playhead that jumped passed it now.
            let at = if step.hard_reset {
                now
            } else {
                now - ((step.t_play - point.s) / step.rate).clamp(0.0, dt_real)
            };
            let next = state.reach(point, at);
            if started && state.ended_by(&next) {
                break;
            }
            started |= state.started_by(&next);
            state = next;
            self.state = Some(state);
            self.applied = Some(point.s);
        }
        self.state
    }
}

#[cfg(test)]
mod tests {
    use bevy::math::Vec3;

    use super::*;

    const FRAME: f64 = 1.0 / 60.0;

    fn point(s: f64, grounded: bool, announced: Announced, velocity_y: f32) -> Point {
        Point {
            s,
            position: Vec3::ZERO,
            velocity: Some(Vec3::new(1.0, velocity_y, 0.0)),
            yaw: 0.0,
            grounded,
            jump_count: 0,
            announced,
            snap: false,
            continuous: true,
            synthetic: false,
        }
    }

    fn step(t_play: f64) -> PlayheadStep {
        PlayheadStep {
            t_play,
            rate: 1.0,
            hard_reset: false,
        }
    }

    /// The take-off is the moment the playhead reached the point that started it, not the end
    /// of the frame that drew it.
    #[test]
    fn the_take_off_is_when_the_playhead_reached_it() {
        let points = [
            point(1.0, true, Announced::None, 0.0),
            point(1.1, false, Announced::Jump, 8.9),
        ];
        let mut states = StateSampler::default();
        let shown = states.advance(&points, &step(1.09), FRAME, 10.0).unwrap();
        assert!(shown.grounded && shown.take_off.is_none());
        let shown = states
            .advance(&points, &step(1.105), FRAME, 10.0 + FRAME)
            .unwrap();
        assert!(!shown.grounded);
        let take_off = shown.take_off.unwrap();
        assert!(
            (take_off - (10.0 + FRAME - 0.005)).abs() < 1e-9,
            "{take_off}"
        );
    }

    /// A count from 0 to 2 within one tick is the take-off and the air jump at once.
    #[test]
    fn a_count_from_none_to_two_in_one_tick_takes_off_into_the_air_jump() {
        let points = [
            point(1.0, true, Announced::None, 0.0),
            point(1.1, false, Announced::DoubleJump, 6.0),
        ];
        let mut states = StateSampler::default();
        states.advance(&points, &step(1.05), FRAME, 5.0);
        let shown = states
            .advance(&points, &step(1.11), FRAME, 5.0 + FRAME)
            .unwrap();
        assert_eq!(shown.announced, Announced::DoubleJump);
        assert!(shown.take_off.is_some());
    }

    /// A frame that passes a take-off and its landing shows the jump; the landing follows in the
    /// next frame. An air jump passed together with its end is shown the same way.
    #[test]
    fn a_landing_passed_with_its_take_off_waits_a_frame() {
        let hop = [
            point(1.0, true, Announced::None, 0.0),
            point(1.1, false, Announced::Jump, 5.0),
            point(1.15, true, Announced::None, 0.0),
            point(1.2, true, Announced::None, 0.0),
        ];
        let mut states = StateSampler::default();
        states.advance(&hop, &step(1.05), FRAME, 3.0);
        let shown = states.advance(&hop, &step(1.17), 0.15, 3.15).unwrap();
        assert!(!shown.grounded);
        assert!((shown.take_off.unwrap() - 3.08).abs() < 1e-9);
        let shown = states
            .advance(&hop, &step(1.18), FRAME, 3.15 + FRAME)
            .unwrap();
        assert!(shown.grounded && shown.take_off.is_none());

        let air_jump = [
            point(1.0, false, Announced::Jump, -1.0),
            point(1.1, false, Announced::DoubleJump, 6.0),
            point(1.15, false, Announced::Jump, 2.0),
        ];
        let mut states = StateSampler::default();
        let take_off = states.advance(&air_jump, &step(1.05), FRAME, 3.0).unwrap();
        let shown = states.advance(&air_jump, &step(1.17), 0.15, 3.15).unwrap();
        assert_eq!(shown.announced, Announced::DoubleJump);
        assert_eq!(shown.take_off, take_off.take_off);
        let shown = states.advance(&air_jump, &step(1.18), FRAME, 3.15 + FRAME);
        assert_eq!(shown.unwrap().announced, Announced::Jump);
    }

    /// Leaving the ground rising takes off without an announced jump; walking off a ledge does
    /// not.
    #[test]
    fn leaving_the_ground_rising_takes_off_and_walking_off_does_not() {
        for (velocity_y, takes_off) in [(6.0, true), (-0.5, false)] {
            let points = [
                point(1.0, true, Announced::None, 0.0),
                point(1.1, false, Announced::None, velocity_y),
            ];
            let mut states = StateSampler::default();
            states.advance(&points, &step(1.05), FRAME, 2.0);
            let shown = states.advance(&points, &step(1.11), FRAME, 2.0 + FRAME);
            assert_eq!(shown.unwrap().take_off.is_some(), takes_off, "{velocity_y}");
        }
    }

    /// A new clock's points are applied onto the state shown, from its first point.
    #[test]
    fn a_new_clock_carries_the_state_over() {
        let mut states = StateSampler::default();
        let old = [point(500.0, false, Announced::Jump, 3.0)];
        let take_off = states
            .advance(&old, &step(500.0), FRAME, 1.0)
            .unwrap()
            .take_off;
        assert!(take_off.is_some());
        states.restart();
        let new = [
            point(7.0, false, Announced::Jump, 1.0),
            point(7.1, true, Announced::None, 0.0),
        ];
        let shown = states
            .advance(&new, &step(7.05), FRAME, 1.0 + FRAME)
            .unwrap();
        assert_eq!(
            shown.take_off, take_off,
            "the jump in flight took off again"
        );
        let shown = states
            .advance(&new, &step(7.1), FRAME, 1.0 + 2.0 * FRAME)
            .unwrap();
        assert!(shown.grounded && shown.take_off.is_none());
    }
}
