//! The ticks of the scene whose platforms carry the source, as its live client runs them, and the
//! velocity that client reads for the platform under it ([`GroundCarry`]).
//!
//! The engine sends a scene its next tick on the first frame that starts with none in flight, and
//! tells it the time since it sent the one before. A tick is complete on the frame its reply comes
//! in (`scene_runner`'s `update_scene_priority`, `send_scene_updates` and
//! `receive_scene_updates`), and the platforms move every frame. A reply within the frame of its
//! tick gives the platform's own velocity, whatever the frame's length. One that comes a frame
//! late is divided by the wrong time twice: the platform's move over two frames by one frame's
//! length, then its move over one frame by the length of two. The sender then sends about twice
//! the platform's velocity, and about half of it on the frame after.

use bevy::math::Vec3;
use common::{seeded_draws::SeededDraws, structs::GroundCarry};

/// The share of a live scene's ticks whose reply comes in a frame late. Fitted to one ride of
/// `platform-ride` between two headed web clients at 59 fps, over its two straight legs: with 0.22
/// to 0.25 the rig's observer draws the platform's own velocity on about as many frames as the live
/// one (0.45 of them), and under 1.5 m/s and over 2.5 m/s on about as many (0.08 each). The share is that
/// session's: another may answer more or fewer of its ticks late.
const LATE_REPLIES: f64 = 0.23;
/// The mix of the late replies' stream ([`SeededDraws::mixed`]).
const LATE_REPLIES_STREAM: u64 = 0x9FB2_1C65_1E98_DF25;

pub(super) struct SceneTicks {
    late: SeededDraws,
    /// The frame before, seconds.
    frame: Option<f64>,
    /// When the last completed tick was sent, seconds.
    sent: Option<f64>,
    /// When the tick in flight was sent, seconds.
    in_flight: Option<f64>,
    carry: GroundCarry,
}

impl SceneTicks {
    pub fn new(seed: u64) -> Self {
        Self {
            late: SeededDraws::mixed(seed, LATE_REPLIES_STREAM),
            frame: None,
            sent: None,
            in_flight: None,
            carry: GroundCarry::default(),
        }
    }

    /// The velocity the client reads for the ground on its frame at `now`, seconds, where the
    /// ground moves at `velocity`; `None` for a player on no moving ground.
    pub fn frame(&mut self, now: f64, velocity: Option<Vec3>) -> Vec3 {
        let late = self.in_flight.is_none() && self.late.draw() < LATE_REPLIES;
        self.step(now, velocity, late)
    }

    /// [`Self::frame`], where a tick sent on this frame has its reply come in on the next if `late`.
    fn step(&mut self, now: f64, velocity: Option<Vec3>, late: bool) -> Vec3 {
        let secs = self.frame.replace(now).map_or(0.0, |before| now - before);
        match velocity {
            Some(velocity) => self.carry.moved_since_tick += velocity * secs as f32,
            None => self.carry = GroundCarry::default(),
        }
        let completed = match self.in_flight.take() {
            Some(sent) => Some(sent),
            None if late => {
                self.in_flight = Some(now);
                None
            }
            None => Some(now),
        };
        if let Some(sent) = completed {
            let tick = self.sent.replace(sent).map_or(0.0, |before| sent - before);
            self.carry.complete_tick(tick);
        }
        self.carry.velocity
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLATFORM: Vec3 = Vec3::new(0.0, 0.0, -2.0);

    /// The speeds read on frames of `lengths` seconds after a first one, the tick of each frame
    /// in `late` answered a frame late.
    fn read(lengths: &[f64], late: &[usize]) -> Vec<f32> {
        let mut ticks = SceneTicks::new(1);
        let mut now = 5.0;
        ticks.step(now, Some(PLATFORM), false);
        lengths
            .iter()
            .enumerate()
            .map(|(i, secs)| {
                now += secs;
                ticks.step(now, Some(PLATFORM), late.contains(&i)).length()
            })
            .collect()
    }

    /// Uneven frames alone leave the platform's velocity as it is; a late reply reads the move of
    /// two frames over one frame's length, and the next tick the move of one over that of two.
    #[test]
    fn a_late_reply_reads_too_fast_and_then_too_slow() {
        let lengths = [0.014, 0.020, 0.016, 0.014, 0.018, 0.016];
        for speed in read(&lengths, &[]) {
            assert!((speed - 2.0).abs() < 1e-3, "{speed} m/s");
        }
        let speeds = read(&lengths, &[2]);
        // the reply to the third frame's tick comes on the fourth, and the fifth sends the next
        let expected = [
            2.0,
            2.0,
            2.0,
            2.0 * (0.016 + 0.014) / 0.016,
            2.0 * 0.018 / (0.014 + 0.018),
            2.0,
        ];
        for (speed, expected) in speeds.iter().zip(expected) {
            assert!((speed - expected).abs() < 1e-3, "{speeds:?}");
        }
    }

    /// A player that steps off its platform keeps none of its velocity.
    #[test]
    fn off_the_platform_nothing_carries() {
        let mut ticks = SceneTicks::new(1);
        for i in 0..5 {
            ticks.step(f64::from(i) / 60.0, Some(PLATFORM), false);
        }
        assert_eq!(ticks.step(0.1, None, true), Vec3::ZERO);
        assert_eq!(ticks.step(0.12, None, false), Vec3::ZERO);
    }
}
