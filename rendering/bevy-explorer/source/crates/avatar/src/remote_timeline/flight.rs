//! The flight past an avatar's newest state: one whose states stop coming while it is in the air
//! goes on as it was seen to move, `p + v·t + a·t²/2`, instead of stopping where the ordinary
//! run-on ends. The velocity is the newest state's and the acceleration the one its own states
//! show ([`Accelerations`]), both as vectors: nothing here knows what pulls the avatar or which
//! way is down, as the scene that moves the player sets both. So a cut jump rises to its apex and
//! comes down, and an avatar flying evenly flies on. The caller moves the capsule along the
//! flight through the scenes' colliders and holds it where one stops it; [`FLIGHT_SECS`] ends the
//! flight that meets nothing.

use bevy::math::Vec3;

use super::{
    buffer::{Point, REST_SPEED},
    curve::{carried, regular_last_pair, velocity_cell},
    legacy_animation::Announced,
};

/// How long past the newest state a flight goes on, seconds. A body let go at rest falls 11 m in
/// it at 10 m/s²; an avatar that flew evenly and stopped unseen is overrun by its speed times
/// this, unless the answer to the silence probe comes first.
const FLIGHT_SECS: f64 = 1.5;
/// The time constant a flight slows to a halt with once [`FLIGHT_SECS`] is over, seconds.
const FLIGHT_FADE_SECS: f64 = 0.1;
/// The share of an acceleration's mean over the pairs that show it that a new pair replaces, at
/// the least: a scene that changes how it moves the player is followed within a jump or two.
const LEAST_WEIGHT: f32 = 0.125;
/// A pair's travel tells its length once it is this many times the rounding of its positions.
const TOLD_BY_TRAVEL: f32 = 5.0;

/// How an avatar flies on past its newest point.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Flight {
    /// `None` when the newest point starts no flight: the ordinary run-on is drawn.
    pub(crate) acceleration: Option<Vec3>,
    /// A collider holds the avatar where it is: it moves no more.
    pub(crate) held: bool,
}

impl Flight {
    /// How far past `last`, the newest point, the avatar has flown `ahead` seconds on, and its
    /// velocity there. `None` when it does not fly.
    pub(crate) fn run(&self, last: &Point, ahead: f64) -> Option<(Vec3, Vec3)> {
        let (acceleration, velocity) = self.acceleration.zip(last.velocity)?;
        let flown = ahead.min(FLIGHT_SECS) as f32;
        let travel = velocity * flown + 0.5 * acceleration * flown * flown;
        let reached = velocity + acceleration * flown;
        let left = (-(ahead - FLIGHT_SECS).max(0.0) / FLIGHT_FADE_SECS).exp() as f32;
        Some((
            travel + reached * (FLIGHT_FADE_SECS as f32 * (1.0 - left)),
            reached * left,
        ))
    }
}

/// The accelerations one avatar showed in the air, for a flight cut off before its own states
/// show one.
///
/// They hold under the scene they were seen in and are dropped with it, as another may move the
/// player by other rules; and each under the move the sender announced (a jump, an air jump, a
/// glide or none), as a glide's says nothing of a jump's. Each is a mean over the pairs that
/// showed it: what the player steered differs from jump to jump and averages out, and what the
/// scene always does stays.
#[derive(Debug, Default)]
pub(crate) struct Accelerations {
    /// The scene they were seen in; `None` where it is not known, and then none are kept.
    scene: Option<String>,
    /// By [`Announced`], the mean and how many pairs it is over.
    seen: [Option<(Vec3, u32)>; 4],
    /// Server time of the newest point taken in.
    newest: Option<f64>,
}

impl Accelerations {
    /// Takes in the path's newest point, in `scene`, and returns the acceleration the avatar
    /// flies on with past it: the newest pair's, or the one remembered for its scene and move.
    /// `None` when it does not fly on: on the ground, at rest, or with nothing measured.
    ///
    /// An avatar that came to rest in the air stays: a sender that hovers sends nothing more, and
    /// the braking that brought it there would send it back.
    pub(crate) fn observe(&mut self, points: &[Point], scene: Option<&str>) -> Option<Vec3> {
        let last = points.last()?;
        let entered = self.scene.as_deref() != scene;
        if entered {
            self.scene = scene.map(str::to_owned);
            self.seen = Default::default();
        }
        let new = self.newest.replace(last.s) != Some(last.s);
        if last.grounded {
            return None;
        }
        let measured = measured(points);
        let seen = &mut self.seen[slot(last.announced)];
        // A pair that ends in another scene than it began in shows neither's.
        if let Some(acceleration) = measured.filter(|_| new && !entered && scene.is_some()) {
            let (mean, pairs) = seen.unwrap_or_default();
            let pairs = pairs.saturating_add(1);
            let weight = (1.0 / pairs as f32).max(LEAST_WEIGHT);
            *seen = Some((mean + (acceleration - mean) * weight, pairs));
        }
        let moving = last.velocity.is_some_and(|v| v.length() >= REST_SPEED);
        if !moving || carried(points, points.len() - 1) {
            return None;
        }
        measured.or(seen.map(|(mean, _)| mean))
    }
}

fn slot(announced: Announced) -> usize {
    match announced {
        Announced::None => 0,
        Announced::Jump => 1,
        Announced::DoubleJump => 2,
        Announced::Glide => 3,
    }
}

/// The acceleration of the newest pair, when it is a regular one with both ends in the air. On an
/// axis where the two velocities' quantization cells touch, their rounding alone may be the
/// change, and it counts as none.
///
/// The pair's length is [`regular_last_pair`]'s, which reads a held-up state from how far the
/// pair went, while it went far enough for its positions' rounding not to tell; else the server's.
fn measured(points: &[Point]) -> Option<Vec3> {
    let [.., a, b] = points else {
        return None;
    };
    if a.grounded || b.grounded || a.synthetic {
        return None;
    }
    let (previous, current, longest) = regular_last_pair(points)?;
    let gap = (b.s - a.s) as f32;
    let went = 0.5 * (previous + current).length() * gap;
    let span = if went >= TOLD_BY_TRAVEL * a.half_step.max(b.half_step).max_element() {
        longest
    } else {
        gap
    };
    let change = Vec3::from_array(std::array::from_fn(|axis| {
        let (low_a, high_a) = velocity_cell(axis, previous[axis]);
        let (low_b, high_b) = velocity_cell(axis, current[axis]);
        let apart = (low_b - high_a).max(low_a - high_b);
        if apart > 1e-4 {
            current[axis] - previous[axis]
        } else {
            0.0
        }
    }));
    Some(change / span)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_timeline::{
        buffer::{
            tests::{moving, sample},
            SampleBuffer,
        },
        curve::{EdgeMode, PoseSampler, RenderedPose},
        delay::PlayheadStep,
        Pose, SampleKind,
    };

    const PULL: Vec3 = Vec3::new(0.0, -20.0, 0.0);
    const SCENE: Option<&str> = Some("a scene");

    fn jumping(position: Vec3, velocity: Vec3) -> Pose {
        Pose {
            jump_count: 1,
            announced: Announced::Jump,
            ..moving(position, velocity, false)
        }
    }

    /// States every 100 ms from server time `from` in the air under `pull`, `count` of them, the
    /// first at the origin at `velocity`.
    fn flown(from: f64, velocity: Vec3, pull: Vec3, count: usize) -> Vec<(f64, Pose)> {
        (0..count)
            .map(|k| {
                let t = 0.1 * k as f32;
                let at = velocity * t + 0.5 * pull * t * t;
                (from + 0.1 * k as f64, jumping(at, velocity + pull * t))
            })
            .collect()
    }

    /// `states` taken in in order in `scene`, and the acceleration to fly on with past the last.
    fn take_in(
        seen: &mut Accelerations,
        buffer: &mut SampleBuffer,
        states: impl IntoIterator<Item = (f64, Pose)>,
        scene: Option<&str>,
    ) -> Option<Vec3> {
        let mut acceleration = None;
        for (s, pose) in states {
            buffer.insert(sample(s, SampleKind::Delta, pose));
            acceleration = seen.observe(buffer.points(), scene);
        }
        acceleration
    }

    fn assert_near(acceleration: Option<Vec3>, expected: Vec3) {
        let acceleration = acceleration.expect("it flies on");
        assert!(
            acceleration.distance(expected) < 0.1,
            "{acceleration} against {expected}"
        );
    }

    /// The acceleration is the newest pair's as a vector, whichever way it points, and with none
    /// the avatar flies evenly.
    #[test]
    fn the_newest_pair_in_the_air_shows_the_acceleration() {
        for pull in [PULL, -PULL, Vec3::new(6.0, 0.0, -9.0), Vec3::ZERO] {
            let states = flown(0.0, Vec3::new(4.0, 3.0, 1.0), pull, 2);
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            assert_near(take_in(&mut seen, &mut buffer, states, None), pull);
        }
    }

    /// A velocity sent one quantization step away may not have changed at all.
    #[test]
    fn a_change_the_rounding_explains_is_no_acceleration() {
        let cell = velocity_cell(0, 8.0);
        let beside = cell.1 + 0.5 * (cell.1 - cell.0);
        let states = [
            (0.0, jumping(Vec3::ZERO, Vec3::X * 8.0)),
            (0.1, jumping(Vec3::X * 0.8, Vec3::X * beside)),
        ];
        let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
        let acceleration = take_in(&mut seen, &mut buffer, states, None);
        assert_eq!(acceleration, Some(Vec3::ZERO));
    }

    /// On the ground, at rest in the air, or with nothing measured, the avatar does not fly on.
    #[test]
    fn without_a_flight_there_is_no_acceleration() {
        let up = Vec3::Y * 8.0;
        let ground = (0.0, moving(Vec3::ZERO, Vec3::ZERO, true));
        for states in [
            // a jump cut at its take-off
            vec![ground, (0.1, jumping(Vec3::Y * 0.5, up))],
            // landed
            vec![
                (0.0, jumping(Vec3::Y, -up)),
                (0.1, moving(Vec3::ZERO, -up, true)),
            ],
            // braked to a hover
            vec![
                (0.0, jumping(Vec3::ZERO, up)),
                (0.1, jumping(Vec3::Y * 0.4, Vec3::ZERO)),
            ],
        ] {
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            assert_eq!(take_in(&mut seen, &mut buffer, states, SCENE), None);
        }
    }

    /// A jump cut at its take-off flies on with what this avatar's earlier jump showed in the
    /// same scene: not in another, not back in the first one after it, not where the scene is
    /// unknown, and not under another announced move.
    #[test]
    fn a_remembered_acceleration_holds_in_its_scene_and_for_its_move_alone() {
        let up = Vec3::Y * 8.0;
        let after = |scenes: &[Option<&str>], announced: Announced| {
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            take_in(&mut seen, &mut buffer, flown(0.0, up, PULL, 5), scenes[0]);
            let mut s = 1.0;
            let mut acceleration = None;
            for scene in &scenes[1..] {
                let take_off = Pose {
                    announced,
                    jump_count: 2,
                    ..jumping(Vec3::Y * 0.5, up)
                };
                let states = [(s, moving(Vec3::ZERO, Vec3::X, true)), (s + 0.1, take_off)];
                acceleration = take_in(&mut seen, &mut buffer, states, *scene);
                s += 1.0;
            }
            acceleration
        };
        assert_near(after(&[SCENE, SCENE], Announced::Jump), PULL);
        let other = Some("another scene");
        assert_eq!(after(&[SCENE, other], Announced::Jump), None);
        assert_eq!(after(&[SCENE, other, SCENE], Announced::Jump), None);
        assert_eq!(after(&[SCENE, None], Announced::Jump), None);
        assert_eq!(after(&[None, None], Announced::Jump), None);
        assert_eq!(after(&[SCENE, SCENE], Announced::Glide), None);
    }

    /// Plays past the last of `states` from the moment the playhead reaches it, at 60 fps for
    /// `secs`; each of `resumed` arrives as the playhead reaches its time.
    fn play(states: Vec<(f64, Pose)>, resumed: Vec<(f64, Pose)>, secs: f64) -> Vec<RenderedPose> {
        let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
        let mut sampler = PoseSampler::new(EdgeMode::default());
        let from = states.last().unwrap().0;
        sampler.fly(take_in(&mut seen, &mut buffer, states, None));
        let mut resumed = resumed.into_iter().peekable();
        let dt = 1.0 / 60.0;
        (0..(secs / dt) as u32)
            .map(|k| {
                let t = from + dt * f64::from(k);
                while let Some(state) = resumed.next_if(|(s, _)| *s <= t) {
                    sampler.fly(take_in(&mut seen, &mut buffer, [state], None));
                }
                let step = PlayheadStep {
                    t_play: t,
                    rate: 1.0,
                    hard_reset: false,
                };
                sampler.sample(&buffer, &step, dt, |_| true).unwrap()
            })
            .collect()
    }

    /// A jump cut while it rises comes back down through where it was cut, and halts once the
    /// flight's time is over; an even flight goes on straight and halts the same.
    #[test]
    fn a_flight_follows_its_states_and_ends_in_time() {
        let up = Vec3::Y * 8.0;
        let cut = flown(0.0, up, PULL, 3);
        let (start, speed) = (cut[2].1.position, cut[2].1.velocity.unwrap());
        let frames = play(cut, Vec::new(), 3.0);
        for (k, pose) in frames.iter().enumerate().take(80) {
            let t = k as f32 / 60.0;
            let truth = start + speed * t + 0.5 * PULL * t * t;
            assert!(pose.position.distance(truth) < 0.05, "{t}: {pose:?}");
        }
        assert!(frames[60].position.y < start.y);
        let end = frames.last().unwrap();
        assert!(end.velocity.length() < 1e-3, "{end:?}");

        let even = Vec3::new(5.0, 0.0, 3.0);
        let frames = play(flown(0.0, even, Vec3::ZERO, 3), Vec::new(), 3.0);
        let flown = frames.last().unwrap().position - frames[0].position;
        let whole = even * (FLIGHT_SECS + FLIGHT_FADE_SECS) as f32;
        assert!(flown.distance(whole) < 0.05, "{flown} against {whole}");
    }

    /// States that come again somewhere else move the avatar to them at the pace a correction
    /// closes at, not in a frame.
    #[test]
    fn states_that_come_again_do_not_snap_a_flight() {
        let even = Vec3::X * 5.0;
        let stopped = Vec3::new(1.0, 0.0, 2.0);
        let resumed = (0..10)
            .map(|k| {
                let s = 1.0 + 0.1 * f64::from(k);
                (s, moving(stopped, Vec3::ZERO, true))
            })
            .collect();
        let frames = play(flown(0.0, even, Vec3::ZERO, 3), resumed, 4.0);
        for pair in frames.windows(2) {
            let step = pair[1].position.distance(pair[0].position);
            assert!(step < 1.75 * 5.0 / 60.0, "a step of {step} m");
        }
        let end = frames.last().unwrap().position;
        assert!(end.distance(stopped) < 0.01, "{end}");
    }
}
