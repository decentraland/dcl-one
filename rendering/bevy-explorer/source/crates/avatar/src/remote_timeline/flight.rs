//! The flight past an avatar's newest state: one whose states stop coming while it is in the air
//! goes on as it was seen to move, `p + v·t + a·t²/2`, instead of stopping where the ordinary
//! run-on ends. The velocity is the newest state's and the acceleration the one its own states
//! show ([`Accelerations`]), both as vectors: nothing here knows what pulls the avatar or which
//! way is down, as the scene that moves the player sets both. So a cut jump rises to its apex and
//! comes down, and an avatar flying evenly flies on. The caller moves the capsule along the
//! flight through the scenes' colliders and holds it where one stops it; [`FLIGHT_SECS`] ends the
//! flight that meets nothing.

use bevy::math::Vec3;
use comms::pulse::{EDGE_VELOCITY_CHANGE, REGULAR_SPACING_SECONDS};

use super::{
    buffer::{Point, REST_SPEED},
    curve::{last_unbroken, sent_secs, velocity_cell, CARRY_PAIR_MIN_SECS},
    legacy_animation::{takes_off, Announced},
};

/// How long past the newest state a flight goes on, seconds. A body let go at rest falls 11 m in
/// it at 10 m/s²; an avatar that flew evenly and stopped unseen is overrun by its speed times
/// this, unless the answer to the silence probe comes first.
const FLIGHT_SECS: f64 = 1.5;
/// The time constant a flight slows to a halt with once [`FLIGHT_SECS`] is over, seconds.
const FLIGHT_FADE_SECS: f64 = 0.1;
/// By this long past the newest state a flight has halted, seconds.
pub(crate) const FLIGHT_HALTED_SECS: f64 = FLIGHT_SECS + 5.0 * FLIGHT_FADE_SECS;
/// The largest acceleration taken to last, m/s²: a change of velocity past
/// [`EDGE_VELOCITY_CHANGE`] in the regular spacing of a sender's states is one no ordinary
/// acceleration makes, with a quarter more for the rounding of both velocities.
const SUSTAINED_MOST: f32 = 1.25 * EDGE_VELOCITY_CHANGE / REGULAR_SPACING_SECONDS as f32;
/// Two accelerations are alike when they differ by no more than this share of the larger.
const ALIKE_WITHIN: f32 = 0.5;
/// The share of an acceleration's mean over the pairs that show it that a new pair replaces, at
/// the least: a scene that changes how it moves the player is followed within a jump or two.
const LEAST_WEIGHT: f32 = 0.125;
/// A mean acceleration weaker than this, m/s², tells no way: an even flight wears it down with each
/// pair, until its length is no longer a number to divide by.
const LEAST_PULL: f32 = 0.01;
/// A pair's travel tells its length once it is this many times the rounding of its positions.
const TOLD_BY_TRAVEL: f32 = 5.0;

/// How an avatar flies on past its newest point.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Flight {
    /// `None` when the newest point starts no flight: the ordinary run-on is drawn.
    pub(crate) acceleration: Option<Vec3>,
    /// The acceleration that takes over where the one above has slowed the avatar to a halt and
    /// turns it: a scene may slow a rise at another rate than it speeds the fall up at. `None`
    /// while the avatar showed none: the one above goes on.
    pub(crate) turned: Option<Vec3>,
    /// Which way the scene pulls the avatar, as its states showed on average
    /// ([`Accelerations::pull`]); `None` while they showed none.
    pub(crate) pull: Option<Vec3>,
    /// A collider holds the avatar where it is: it moves no more.
    pub(crate) held: bool,
}

impl Flight {
    /// How far past `last`, the newest point, the avatar has flown `ahead` seconds on, and its
    /// velocity there. `None` when it does not fly.
    ///
    /// Along the pull the acceleration slows a rise, and [`Self::turned`] speeds up the fall after
    /// it. Across the pull it is what the player steers, and against it a brake, as an open
    /// glider's: either may end any moment, so there the avatar only ever slows, to a halt and not
    /// back. With no pull known the acceleration's own way stands for it.
    pub(crate) fn run(&self, last: &Point, ahead: f64) -> Option<(Vec3, Vec3)> {
        let (acceleration, velocity) = self.acceleration.zip(last.velocity)?;
        let flown = ahead.min(FLIGHT_SECS) as f32;
        let pull = self.pull.unwrap_or(acceleration).normalize_or_zero();

        let (speed, rate) = (velocity.dot(pull), acceleration.dot(pull));
        let slowing = if speed * rate < 0.0 {
            flown.min(-speed / rate)
        } else {
            flown
        };
        let turned = flown - slowing;
        let turned_rate = if rate > 0.0 {
            let shown = self.turned.map(|turned| turned.dot(pull));
            shown.filter(|shown| *shown > 0.0).unwrap_or(rate)
        } else {
            0.0
        };
        let along =
            speed * slowing + 0.5 * rate * slowing * slowing + 0.5 * turned_rate * turned * turned;
        let speed_along = speed + rate * slowing + turned_rate * turned;

        let across = velocity - pull * speed;
        let (way, speed) = (across.normalize_or_zero(), across.length());
        let braking = (-acceleration.dot(way)).max(0.0);
        let moving = if braking > 0.0 {
            flown.min(speed / braking)
        } else {
            flown
        };

        let travel = pull * along + way * (speed * moving - 0.5 * braking * moving * moving);
        let reached = pull * speed_along + way * (speed - braking * moving).max(0.0);
        let left = (-(ahead - FLIGHT_SECS).max(0.0) / FLIGHT_FADE_SECS).exp() as f32;
        Some((
            travel + reached * (FLIGHT_FADE_SECS as f32 * (1.0 - left)),
            reached * left,
        ))
    }
}

/// A mean over the pairs that showed an acceleration, and how many there were.
#[derive(Clone, Copy, Debug, Default)]
struct Mean {
    acceleration: Vec3,
    pairs: u32,
}

impl Mean {
    fn take_in(&mut self, acceleration: Vec3) {
        self.pairs = self.pairs.saturating_add(1);
        let weight = (1.0 / self.pairs as f32).max(LEAST_WEIGHT);
        self.acceleration += (acceleration - self.acceleration) * weight;
    }

    fn shown(&self) -> Option<Vec3> {
        (self.pairs > 0).then_some(self.acceleration)
    }
}

/// What a pair's acceleration did to the avatar's speed along it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Slowed it, as in a jump's rise.
    Slowing,
    /// Sped it up, as in a fall.
    Gaining,
    /// First the one and then the other: a mix of both accelerations.
    Turning,
}

impl Phase {
    /// The phase of the pair `a`-`b`, which showed `acceleration`, in a scene that pulls along
    /// `pull`. The speed is read along the pull alone: what the player steers across it does not
    /// make a fall look slowed.
    fn of(a: &Point, b: &Point, acceleration: Vec3, pull: Option<Vec3>) -> Option<Self> {
        let pull = pull.unwrap_or(acceleration);
        let against = pull.dot(acceleration) < 0.0;
        let way = if against { -pull } else { pull };
        let (start, end) = (a.velocity?.dot(way), b.velocity?.dot(way));
        Some(if end <= 0.0 {
            Self::Slowing
        } else if start >= 0.0 {
            Self::Gaining
        } else {
            Self::Turning
        })
    }
}

/// The means of the accelerations one announced move showed.
#[derive(Clone, Copy, Debug, Default)]
struct Shown {
    slowing: Mean,
    gaining: Mean,
    /// Over [`Phase::Gaining`] and the even pairs that went the same way: a glide's fall is even
    /// but for its start.
    falling: Mean,
    /// Over every pair, even ones too, from zero: the longer, the more pairs showed the same.
    whole: Vec3,
}

/// The accelerations one avatar showed in the air, for what its newest states do not show: a
/// flight cut off before a pair of them, and the fall after a cut rise.
///
/// They hold under the scene that moved the avatar and are dropped with it, as another may move
/// the player by other rules; and each under the move the sender announced (a jump, an air jump, a
/// glide or none), as a glide's says nothing of a jump's. What slowed the avatar and what sped it
/// up are kept apart, as a scene may rise and fall at two rates. What the player steered differs
/// from jump to jump, so of what is remembered only the part along the pull is flown on with.
#[derive(Debug, Default)]
pub(crate) struct Accelerations {
    /// The scene that moved the avatar; `None` where it is not known, and then none are kept.
    scene: Option<String>,
    /// By [`Announced`].
    moves: [Shown; 4],
    /// Server time of the newest point taken in.
    newest: Option<f64>,
}

impl Accelerations {
    /// Takes in the path's newest point, of an avatar that `scene` moves, and returns the
    /// acceleration it flies on with past it: the newest pair's when it is [`sustained`], or the
    /// one remembered for its scene, move and [`Phase`]. `None` when it does not fly on: on the
    /// ground, at rest, or with neither known.
    ///
    /// A jump's first state says that the avatar is still on the ground ([`takes_off`]) and already
    /// carries the speed it leaves at. Past it the avatar flies on as it rose before, when that
    /// speed goes against the pull.
    ///
    /// An avatar that came to rest in the air stays: a sender that hovers sends nothing more, and
    /// the braking that brought it there would send it back.
    pub(crate) fn observe(&mut self, points: &[Point], scene: Option<&str>) -> Option<Vec3> {
        let last = points.last()?;
        let entered = self.scene.as_deref() != scene;
        if entered {
            self.scene = scene.map(str::to_owned);
            self.moves = Default::default();
        }
        let new = self.newest.replace(last.s) != Some(last.s);
        let jumps_off = matches!(points, [.., before, last] if takes_off(before, last));
        if last.grounded && !jumps_off {
            return None;
        }
        let sustained = sustained(points);
        // A pair that ends under another scene than it began under shows neither's.
        let kept = sustained.filter(|_| new && !entered && scene.is_some());
        if let Some(acceleration) = kept {
            let whole = &mut self.moves[slot(last.announced)].whole;
            *whole += (acceleration - *whole) * LEAST_WEIGHT;
        }
        let pull = self.pull();
        let phase = match points {
            [.., a, b] => sustained.and_then(|shown| Phase::of(a, b, shown, pull)),
            _ => None,
        };
        let seen = &mut self.moves[slot(last.announced)];
        if let Some(acceleration) = kept {
            let even = acceleration == Vec3::ZERO;
            match phase {
                Some(Phase::Slowing) if !even => seen.slowing.take_in(acceleration),
                Some(Phase::Gaining) => {
                    seen.falling.take_in(acceleration);
                    if !even {
                        seen.gaining.take_in(acceleration);
                    }
                }
                _ => {}
            }
        }
        // the square of a speed no player has can be infinite, and what is read from it then is not
        // a number
        let moves = |v: &Vec3| v.length() >= REST_SPEED && v.length().is_finite();
        let velocity = last.velocity.filter(moves)?;
        // Across the pull the player steered, and against it a brake ends any moment.
        let remembered = |mean: Mean| {
            let way = pull?.normalize();
            Some(way * mean.shown()?.dot(way).max(0.0))
        };
        match sustained {
            // the pair mixes in the rise, and the fall has begun
            Some(mixed) if phase == Some(Phase::Turning) => {
                remembered(seen.gaining).or(Some(mixed))
            }
            Some(newest) => Some(newest),
            None if pull.is_some_and(|pull| velocity.dot(pull) < 0.0) => {
                remembered(seen.slowing).or(remembered(seen.gaining))
            }
            None if last.grounded => None,
            None => remembered(seen.falling).or(remembered(seen.slowing)),
        }
    }

    /// The acceleration remembered for the time after a turn, under the announced move.
    pub(crate) fn turned(&self, announced: Announced) -> Option<Vec3> {
        self.moves[slot(announced)].gaining.shown()
    }

    /// Which way the scene pulls the avatar in the air, as its states showed on average: under
    /// the move that showed it the most. A glide, which goes evenly but for what the player
    /// steers, so does not turn what the jumps showed.
    pub(crate) fn pull(&self) -> Option<Vec3> {
        let shown = self.moves.iter().map(|seen| seen.whole);
        shown
            .filter(|whole| whole.length() >= LEAST_PULL)
            .max_by(|a, b| a.length().total_cmp(&b.length()))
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

/// The newest pair's acceleration, when the avatar may be taken to keep it.
///
/// One pair also reads as an acceleration when an impulse or a drag changed the velocity within
/// it: a launch in the air, a glider that opens. Flown on with, those throw the avatar far off.
/// So an acceleration larger than any a sender's regular states show ([`SUSTAINED_MOST`]) is
/// none, and the pair before it is asked:
/// - within one move, the two are alike, or the avatar turned from the one that slowed it to a
///   weaker one the same way, as at the top of a jump, in the newest pair or in the one before;
/// - across a launch in the air or a glide's edge, they point the same way;
/// - one that speeds the avatar up is always borne out by the pair before it. One that slows it
///   down is the rise of a jump, whose first pair has none before it.
fn sustained(points: &[Point]) -> Option<Vec3> {
    let [.., a, b] = points else {
        return None;
    };
    last_unbroken(points)?;
    let newest = shown(a, b)?;
    if newest == Vec3::ZERO {
        return Some(newest);
    }
    if newest.length() > SUSTAINED_MOST {
        return None;
    }
    let earlier = &points[..points.len() - 1];
    let before = match earlier {
        [.., z, a] => shown(z, a),
        _ => None,
    };
    let borne_out = match before {
        Some(before) if last_unbroken(earlier).is_some() => {
            let alike =
                newest.distance(before) <= ALIKE_WITHIN * newest.length().max(before.length());
            let turned_in = |start: &Point, end: &Point| {
                let along = |point: &Point| point.velocity.map(|v| v.dot(before));
                along(start) < Some(0.0) && along(end) > Some(0.0)
            };
            let turned = matches!(earlier, [.., z, a] if turned_in(a, b) || turned_in(z, a))
                && newest.dot(before) > 0.0
                && newest.length() < before.length();
            alike || turned
        }
        before => {
            newest.dot(b.velocity?) < 0.0 && before.is_none_or(|before| newest.dot(before) > 0.0)
        }
    };
    borne_out.then_some(newest)
}

/// The acceleration the regular pair `a`–`b` in the air shows. On an axis where the two
/// velocities' quantization cells touch, their rounding alone may be the change, and it counts as
/// none.
///
/// The pair's length is the server's, or longer when it went further than that at its velocities
/// ([`sent_secs`]): a state held up on its way shortens the server's. How far it went tells once
/// it is well over its positions' rounding. A pair still shorter than the regular stream packs
/// one ([`CARRY_PAIR_MIN_SECS`]) shows nothing.
fn shown(a: &Point, b: &Point) -> Option<Vec3> {
    if a.grounded || b.grounded || a.synthetic || b.snap || !b.continuous {
        return None;
    }
    let (previous, current) = (a.velocity?, b.velocity?);
    let rounding = a.half_step.max(b.half_step).max_element();
    let gap = (b.s - a.s) as f32;
    let span = if a.position.distance(b.position) >= TOLD_BY_TRAVEL * rounding {
        gap.max(sent_secs(a, b, 0.5 * (previous + current)))
    } else {
        gap
    };
    if f64::from(span) < CARRY_PAIR_MIN_SECS {
        return None;
    }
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

    /// States every 100 ms from server time `from` in the air under the move `announced`, at
    /// `velocities`.
    fn steps(from: f64, velocities: &[Vec3], announced: Announced) -> Vec<(f64, Pose)> {
        let mut at = Vec3::ZERO;
        let mut before = velocities[0];
        (velocities.iter().enumerate())
            .map(|(k, velocity)| {
                if k > 0 {
                    at += 0.05 * (before + *velocity);
                }
                before = *velocity;
                let pose = Pose {
                    announced,
                    ..jumping(at, *velocity)
                };
                (from + 0.1 * k as f64, pose)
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

    /// A player that lets go of the key in the air is not flown back: across the pull it comes to
    /// a halt, and along it falls.
    #[test]
    fn braking_across_the_pull_ends_at_a_halt() {
        let last = flown(0.0, Vec3::new(1.9, -0.7, 0.0), Vec3::ZERO, 1);
        let mut buffer = SampleBuffer::new();
        buffer.insert(sample(0.0, SampleKind::Delta, last[0].1));
        let flight = Flight {
            acceleration: Some(Vec3::new(-20.0, -6.0, 0.0)),
            pull: Some(PULL),
            ..Default::default()
        };
        let mut before = Vec3::ZERO;
        for k in 1..=100 {
            let ahead = 0.02 * f64::from(k);
            let (travel, _) = flight.run(&buffer.points()[0], ahead).unwrap();
            assert!(travel.x >= before.x - 1e-5, "{ahead}: back to {travel}");
            assert!(travel.y <= before.y, "{ahead}: {travel}");
            before = travel;
        }
        assert!((before.x - 1.9 * 1.9 / 40.0).abs() < 1e-3, "{before}");
        assert!(before.y < -6.0, "{before}");
    }

    /// A rise slowed at 40 m/s² turns into a fall at 10, and a fall that a glider brakes slows to
    /// a halt and does not rise.
    #[test]
    fn a_flight_changes_its_acceleration_where_it_turns() {
        let run = |velocity: f32, acceleration: f32, ahead: f64| {
            let mut buffer = SampleBuffer::new();
            let pose = jumping(Vec3::ZERO, Vec3::Y * velocity);
            buffer.insert(sample(0.0, SampleKind::Delta, pose));
            let flight = Flight {
                acceleration: Some(Vec3::Y * acceleration),
                turned: Some(Vec3::NEG_Y * 10.0),
                pull: Some(PULL),
                held: false,
            };
            let (travel, velocity) = flight.run(&buffer.points()[0], ahead).unwrap();
            (travel.y, velocity.y)
        };
        let near = |(y, speed): (f32, f32), expected: (f32, f32)| {
            assert!(
                (y - expected.0).abs() < 1e-3 && (speed - expected.1).abs() < 1e-3,
                "{y} m at {speed} m/s against {expected:?}"
            );
        };
        near(run(4.0, -40.0, 0.05), (0.15, 2.0));
        near(run(4.0, -40.0, 0.1), (0.2, 0.0));
        near(run(4.0, -40.0, 0.5), (0.2 - 0.8, -4.0));
        near(run(-4.0, -10.0, 0.5), (-3.25, -9.0));
        near(run(-2.0, 10.0, 1.0), (-0.2, 0.0));
    }

    /// States of a jump that rises at one rate and falls at another, some of it steered: what is
    /// flown on with is each phase's own, and the pair over the top enters neither.
    #[test]
    fn a_rise_and_a_fall_are_remembered_apart() {
        for steered in [0.0, -15.0] {
            let (rise, fall) = (Vec3::NEG_Y * 40.0, Vec3::new(steered, -10.0, 0.0));
            let velocities = [
                Vec3::new(8.0, 9.0, 0.0),
                Vec3::new(8.0, 5.0, 0.0),
                Vec3::new(8.0, 1.0, 0.0),
                Vec3::new(8.0, -0.75, 0.0),
                Vec3::new(8.0, -1.75, 0.0) + Vec3::X * 0.1 * steered,
                Vec3::new(8.0, -2.75, 0.0) + Vec3::X * 0.2 * steered,
            ];
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            let states = steps(0.0, &velocities, Announced::Jump);
            take_in(&mut seen, &mut buffer, states, SCENE);
            assert_near(seen.moves[1].slowing.shown(), rise);
            assert_near(seen.turned(Announced::Jump), fall);
        }
    }

    /// An even glide is remembered whichever way the pull leans: a later one, cut in its first
    /// state, goes on.
    #[test]
    fn an_even_glide_is_remembered_under_a_leaning_pull() {
        for lean in [Vec3::ZERO, Vec3::new(-0.5, 0.0, -0.5), Vec3::splat(0.5)] {
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            let jump = flown(0.0, Vec3::Y * 8.0, PULL + lean, 8);
            take_in(&mut seen, &mut buffer, jump, SCENE);
            let ground = |s| [(s, moving(Vec3::ZERO, Vec3::ZERO, true))];
            take_in(&mut seen, &mut buffer, ground(1.0), SCENE);
            let glide = steps(1.1, &[Vec3::NEG_Y; 4], Announced::Glide);
            take_in(&mut seen, &mut buffer, glide, SCENE);
            take_in(&mut seen, &mut buffer, ground(2.0), SCENE);
            let first = steps(2.1, &[Vec3::NEG_Y], Announced::Glide);
            assert_near(take_in(&mut seen, &mut buffer, first, SCENE), Vec3::ZERO);
        }
    }

    /// A glide sinks evenly but for what the player steers. Cut where a key is let go, or in the
    /// first state of a later one, it goes on sinking evenly, and is not flown down or on by what
    /// was steered before.
    #[test]
    fn a_steered_glide_is_not_remembered_as_a_pull() {
        let glide = |across: &[f32]| -> Vec<Vec3> {
            across.iter().map(|x| Vec3::new(*x, -1.0, 0.0)).collect()
        };
        let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
        let jump = flown(0.0, Vec3::Y * 8.0, PULL, 8);
        take_in(&mut seen, &mut buffer, jump, SCENE);
        let ground = |s| [(s, moving(Vec3::ZERO, Vec3::ZERO, true))];
        take_in(&mut seen, &mut buffer, ground(1.0), SCENE);

        let steered = glide(&[0.0, 0.0, 0.0, 1.76, 3.52, 5.28, 6.0, 6.0, 4.0]);
        let steered = steps(1.1, &steered, Announced::Glide);
        let released = take_in(&mut seen, &mut buffer, steered, SCENE);
        let flown_on = |seen: &Accelerations, buffer: &SampleBuffer, acceleration| {
            let flight = Flight {
                acceleration,
                turned: seen.turned(Announced::Glide),
                pull: seen.pull(),
                held: false,
            };
            let last = buffer.points().last().unwrap();
            flight.run(last, 1.5).expect("it flies on").0
        };
        let flown = flown_on(&seen, &buffer, released);
        assert!(
            (flown - Vec3::new(6.0, -1.5, 0.0)).length() < 0.1,
            "{flown}"
        );
        take_in(&mut seen, &mut buffer, ground(2.5), SCENE);
        let first = steps(2.6, &glide(&[6.0]), Announced::Glide);
        let later = take_in(&mut seen, &mut buffer, first, SCENE);
        let flown = flown_on(&seen, &buffer, later);
        assert!(
            (flown - Vec3::new(9.0, -1.5, 0.0)).length() < 0.1,
            "{flown}"
        );
    }

    /// The acceleration is the newest pair's as a vector, whichever way it points, and with none
    /// the avatar flies evenly.
    #[test]
    fn the_newest_pair_in_the_air_shows_the_acceleration() {
        for pull in [PULL, -PULL, Vec3::new(6.0, 0.0, -9.0), Vec3::ZERO] {
            let states = flown(0.0, Vec3::new(4.0, 3.0, 1.0), pull, 3);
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

    /// A jump's first state still says that the avatar is on the ground: past it the avatar flies
    /// on as it rose before. No flight starts at a state on the ground that starts no jump or does
    /// not rise.
    #[test]
    fn a_jump_s_first_state_on_the_ground_flies_on() {
        let after = |before: Announced, last: Pose, scene| {
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            take_in(
                &mut seen,
                &mut buffer,
                flown(0.0, Vec3::Y * 8.0, PULL, 8),
                scene,
            );
            let count = u32::from(before == Announced::Jump);
            let ground = Pose {
                announced: before,
                jump_count: count,
                ..moving(Vec3::ZERO, Vec3::X * 8.0, true)
            };
            let states = [(1.0, ground), (1.1, last)];
            take_in(&mut seen, &mut buffer, states, scene)
        };
        let on_the_ground = |velocity| Pose {
            grounded: true,
            ..jumping(Vec3::new(0.8, 0.14, 0.0), velocity)
        };
        let up = Vec3::new(8.0, 8.6, 0.0);
        assert_near(after(Announced::None, on_the_ground(up), SCENE), PULL);
        assert_eq!(after(Announced::None, on_the_ground(up), None), None);
        // uphill, with the count of an earlier jump kept
        assert_eq!(after(Announced::Jump, on_the_ground(up), SCENE), None);
        let uphill = moving(Vec3::ZERO, up, true);
        assert_eq!(after(Announced::None, uphill, SCENE), None);
        let level = on_the_ground(Vec3::X * 8.0);
        assert_eq!(after(Announced::None, level, SCENE), None);
        let down = on_the_ground(Vec3::new(8.0, -2.0, 0.0));
        assert_eq!(after(Announced::None, down, SCENE), None);
    }

    /// Whenever the states of a jump that rises at 40 m/s² and falls at 10 fall in it, one that ends
    /// past its top flies on, with no scene named, and falls at 10 from its first whole pair of the
    /// fall on.
    #[test]
    fn a_jump_cut_past_its_top_falls_wherever_its_states_lie() {
        for k in 1..20 {
            // how long before the top the last state of the rise is
            let left = 0.005 * k as f32;
            let speed = |t: f32| {
                if t < left {
                    40.0 * (left - t)
                } else {
                    10.0 * (left - t)
                }
            };
            let velocities: Vec<Vec3> = (-1..4).map(|n| Vec3::Y * speed(0.1 * n as f32)).collect();
            for count in 4..=5 {
                let states = steps(0.0, &velocities[..count], Announced::Jump);
                let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
                let fall = take_in(&mut seen, &mut buffer, states, None);
                assert_near(fall, Vec3::NEG_Y * 10.0);
            }
        }
    }

    /// However long an even flight wears down what the avatar showed before it, what it flies on
    /// with at its next change of speed is a number or nothing.
    #[test]
    fn a_long_even_flight_leaves_no_acceleration_that_is_no_number() {
        for even in [5, 100, 400, 450, 500, 1000] {
            let speeds = [5.0, 7.0, 9.0, 11.0, 13.0].into_iter();
            let speeds = speeds.chain(std::iter::repeat_n(13.0, even)).chain([15.0]);
            let velocities: Vec<Vec3> = speeds.map(|speed| Vec3::X * speed).collect();
            let states = steps(0.0, &velocities, Announced::None);
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            let acceleration = take_in(&mut seen, &mut buffer, states, SCENE);
            assert!(
                acceleration.is_none_or(Vec3::is_finite),
                "after {even} even pairs: {acceleration:?}"
            );
        }
    }

    /// A speed whose square is no number starts no flight.
    #[test]
    fn a_speed_past_any_player_s_starts_no_flight() {
        let states = steps(0.0, &[Vec3::X * 1e30; 3], Announced::None);
        let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
        assert_eq!(take_in(&mut seen, &mut buffer, states, SCENE), None);
    }

    /// `states` after each other, and whether the avatar flies on past the last.
    fn flies_on(states: &[(f64, Pose)]) -> bool {
        let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
        take_in(&mut seen, &mut buffer, states.iter().copied(), SCENE).is_some()
    }

    /// A launch in the air, after a hover seen in one state or in two, and a glider that opens in
    /// a fall change the velocity at once: neither is flown on with, nor kept. A jump's rise is.
    #[test]
    fn an_impulse_is_no_acceleration() {
        let in_move = |announced, jump_count, y: f32, velocity: f32| Pose {
            announced,
            jump_count,
            ..jumping(Vec3::Y * y, Vec3::Y * velocity)
        };
        let air = |y, velocity| in_move(Announced::DoubleJump, 2, y, velocity);
        let jump = |y, velocity| in_move(Announced::Jump, 1, y, velocity);
        let launch = [
            (0.0, jump(2.2, -2.0)),
            (0.1, jump(1.95, -3.0)),
            (0.2, air(1.9, 0.0)),
            (0.3, air(1.9, 0.0)),
            (0.4, air(2.5, 12.65)),
        ];
        assert!(!flies_on(&launch));
        let hovered_once = [launch[0], launch[1], launch[2], (0.3, launch[4].1)];
        assert!(!flies_on(&hovered_once));

        let glide = |y, velocity| in_move(Announced::Glide, 2, y, velocity);
        let opening = [
            (0.0, jump(5.0, -4.0)),
            (0.1, jump(4.55, -5.0)),
            (0.2, glide(4.05, -5.0)),
            (0.3, glide(3.7, -2.5)),
        ];
        assert!(!flies_on(&opening));
        let dragged = [(0.4, glide(3.5, -1.5))];
        assert!(!flies_on(&[&opening[..], &dragged[..]].concat()));

        assert!(flies_on(&[(0.0, jump(0.4, 8.0)), (0.1, jump(1.0, 4.0))]));
    }

    /// States a queue packed 10 ms apart are read by how far they went, and ones that did not go
    /// far enough to tell show nothing.
    #[test]
    fn a_packed_pair_does_not_inflate_the_acceleration() {
        let half_step = Vec3::splat(0.03);
        let packed = |across: f32| {
            let launch = Vec3::new(across, 1.5, 0.0);
            let mut states = flown(0.0, launch, PULL, 3);
            states[1].0 = 0.09;
            states[2].0 = 0.1;
            for (_, pose) in &mut states {
                pose.half_step = half_step;
            }
            let (mut seen, mut buffer) = (Accelerations::default(), SampleBuffer::new());
            take_in(&mut seen, &mut buffer, states, None)
        };
        let read = packed(8.0).expect("it flies on");
        assert!(read.distance(PULL) < 0.25 * PULL.length(), "{read}");
        let slow = packed(0.0);
        assert!(
            slow.is_none_or(|a| a.length() < 1.5 * PULL.length()),
            "{slow:?}"
        );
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
        let fly = |acceleration| Flight {
            acceleration,
            ..Default::default()
        };
        sampler.fly(fly(take_in(&mut seen, &mut buffer, states, None)));
        let mut resumed = resumed.into_iter().peekable();
        let dt = 1.0 / 60.0;
        (0..(secs / dt) as u32)
            .map(|k| {
                let t = from + dt * f64::from(k);
                while let Some(state) = resumed.next_if(|(s, _)| *s <= t) {
                    sampler.fly(fly(take_in(&mut seen, &mut buffer, [state], None)));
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
