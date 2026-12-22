//! How often a large correction turns the avatar to face its course
//! ([`course_turn`](crate::foreign_dynamics::PlaybackProbe::course_turn)), and how far the avatar
//! is drawn moving sideways of its own body with and without that turn. The turn moves nothing but
//! the heading, so one run gives both: the heading as drawn, and the same less the turn.

use bevy::math::{Vec3, Vec3Swizzles};

use super::{
    cells::{every_scenario, stalled_every_play, RUNS},
    current::CurrentReceiver,
    rig::{run, Recording, SOURCE_WALLET},
    source::Scenario,
    Net,
};

/// A turn further than this off the heading is counted, radians: 10 degrees. A catch-up straight
/// ahead turns the avatar less.
const COUNTED_TURN: f32 = 0.175;
/// How many times over the report plays each scenario's script.
const PLAYS: usize = 4;

/// The start of a catch-up, over which its sideways motion is also given alone: its first seconds
/// and its first metres.
const OPENING_SECS: f64 = 0.3;
const OPENING_M: f32 = 2.0;

/// How far the avatar moved across the ground, and how much of that sideways of its facing without
/// the turn and with it, metres.
#[derive(Debug, Clone, Copy, Default)]
struct Moved {
    all: f32,
    without: f32,
    with: f32,
}

impl Moved {
    fn add(self, other: Self) -> Self {
        Self {
            all: self.all + other.all,
            without: self.without + other.without,
            with: self.with + other.with,
        }
    }

    fn words(&self) -> String {
        format!(
            "{:.1} m, sideways {:.1} m without and {:.1} m with",
            self.all, self.without, self.with
        )
    }
}

/// What the turn to the course did over some runs.
#[derive(Debug, Clone, Copy, Default)]
struct Turns {
    /// How long the runs were watched, seconds.
    secs: f64,
    /// Turns that went further than [`COUNTED_TURN`], each from its start to its end back at the
    /// heading.
    count: u32,
    /// Time with any turn at all, seconds.
    turned_secs: f64,
    /// Over that time.
    moved: Moved,
    /// Over the first [`OPENING_SECS`] of each turn counted.
    first_secs: Moved,
    /// Over the first [`OPENING_M`] of each turn counted.
    first_metres: Moved,
}

impl Turns {
    fn of(recording: &Recording) -> Self {
        let mut turns = Self::default();
        // The turn under way.
        let mut turning = Self::default();
        for pair in recording.observer.windows(2) {
            let dt = pair[1].t - pair[0].t;
            turns.secs += dt;
            let turn = pair[1]
                .playback
                .and_then(|playback| playback.course_turn)
                .unwrap_or_default();
            if turn == 0.0 {
                turns = turns.add(std::mem::take(&mut turning).ended());
                continue;
            }
            let step = pair[1].pos - pair[0].pos;
            let moved = Moved {
                all: step.xz().length(),
                without: sideways(step, pair[1].yaw - turn),
                with: sideways(step, pair[1].yaw),
            };
            if turning.turned_secs < OPENING_SECS {
                turning.first_secs = turning.first_secs.add(moved);
            }
            if turning.moved.all < OPENING_M {
                turning.first_metres = turning.first_metres.add(moved);
            }
            turning.turned_secs += dt;
            turning.moved = turning.moved.add(moved);
            if turn.abs() > COUNTED_TURN {
                turning.count = 1;
            }
        }
        turns.add(turning.ended())
    }

    /// One turn, its opening kept only if it is counted.
    fn ended(self) -> Self {
        if self.count > 0 {
            return self;
        }
        Self {
            first_secs: Moved::default(),
            first_metres: Moved::default(),
            ..self
        }
    }

    fn add(self, other: Self) -> Self {
        Self {
            secs: self.secs + other.secs,
            count: self.count + other.count,
            turned_secs: self.turned_secs + other.turned_secs,
            moved: self.moved.add(other.moved),
            first_secs: self.first_secs.add(other.first_secs),
            first_metres: self.first_metres.add(other.first_metres),
        }
    }

    fn words(&self) -> String {
        format!(
            "{} turns in {:.0} s ({:.1} a minute), turned {:.1} s: {}; first {OPENING_SECS} s: {}; \
             first {OPENING_M} m: {}",
            self.count,
            self.secs,
            f64::from(self.count) * 60.0 / self.secs,
            self.turned_secs,
            self.moved.words(),
            self.first_secs.words(),
            self.first_metres.words(),
        )
    }
}

/// How far `step` goes across the ground sideways of a body at `yaw`, metres.
fn sideways(step: Vec3, yaw: f32) -> f32 {
    (step.x * yaw.cos() - step.z * yaw.sin()).abs()
}

/// `scenario` under `net`, summed over the cells' runs.
fn turns(scenario: &Scenario, net: &Net) -> Turns {
    RUNS.iter()
        .map(|(seed, frames)| {
            let mut receiver = CurrentReceiver::new(SOURCE_WALLET);
            Turns::of(&run(scenario, net, *frames, *seed, &mut receiver))
        })
        .fold(Turns::default(), Turns::add)
}

/// On a clean link no movement turns the avatar off the heading its sender sent, a strafe and a
/// walk backwards included.
#[test]
fn a_clean_link_never_turns_the_avatar_to_its_course() {
    for net in [Net::N0, Net::N1] {
        for scenario in every_scenario() {
            let turns = turns(&scenario, &net);
            assert_eq!(
                turns.turned_secs,
                0.0,
                "{} | {}: {}",
                scenario.name,
                net.name,
                turns.words()
            );
        }
    }
}

/// Where losses leave large corrections, the turn takes most of the sideways motion out of them.
#[test]
fn on_a_bad_network_the_turn_takes_out_sideways_motion() {
    let turns = turns(&Scenario::strafe(), &Net::N9);
    println!("course N9 strafe | {}", turns.words());
    assert!(turns.count > 0, "{}", turns.words());
    for moved in [turns.moved, turns.first_metres] {
        assert!(moved.with < 0.6 * moved.without, "{}", turns.words());
    }
}

/// Prints the turns of every scenario on every network, and each network's sum.
#[test]
#[ignore = "a report over every scenario and network: run it by name"]
fn every_network_s_turns() {
    for net in [
        Net::N0,
        Net::N1,
        Net::N2,
        Net::N3,
        Net::N4,
        Net::N5_LIVEKIT_LATE,
        Net::N5_PULSE_LATE,
        Net::N6,
        Net::WEAK_SENDER,
        Net::N7,
        Net::N8,
        Net::N9,
        Net::N10,
    ] {
        let mut sum = Turns::default();
        for scenario in every_scenario() {
            let net = stalled_every_play(net, &scenario);
            let turns = turns(&scenario.repeated(PLAYS), &net);
            println!(
                "course {} | {} | {}",
                net.name,
                scenario.name,
                turns.words()
            );
            sum = sum.add(turns);
        }
        println!("course {} | all | {}", net.name, sum.words());
    }
}
