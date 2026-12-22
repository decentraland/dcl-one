//! How often a large correction turns the avatar to face its course
//! ([`course_turn`](crate::foreign_dynamics::PlaybackProbe::course_turn)), and how far the avatar
//! is drawn moving sideways of its own body with and without that turn. The turn moves nothing but
//! the heading, so one run gives both: the heading as drawn, and the same less the turn.

use bevy::math::Vec3;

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

/// What the turn to the course did over some runs.
#[derive(Debug, Clone, Copy, Default)]
struct Turns {
    /// How long the runs were watched, seconds.
    secs: f64,
    /// Stretches turned further than [`COUNTED_TURN`].
    count: u32,
    /// Time with any turn at all, seconds.
    turned_secs: f64,
    /// Over that time, how far the avatar moved across its facing without the turn and with it,
    /// metres.
    without_m: f32,
    with_m: f32,
}

impl Turns {
    fn of(recording: &Recording) -> Self {
        let mut turns = Self::default();
        let mut counted = false;
        for pair in recording.observer.windows(2) {
            let dt = pair[1].t - pair[0].t;
            turns.secs += dt;
            let turn = pair[1]
                .playback
                .and_then(|playback| playback.course_turn)
                .unwrap_or_default();
            let far = turn.abs() > COUNTED_TURN;
            turns.count += u32::from(far && !counted);
            counted = far;
            if turn != 0.0 {
                let step = pair[1].pos - pair[0].pos;
                turns.turned_secs += dt;
                turns.without_m += sideways(step, pair[1].yaw - turn);
                turns.with_m += sideways(step, pair[1].yaw);
            }
        }
        turns
    }

    fn add(self, other: Self) -> Self {
        Self {
            secs: self.secs + other.secs,
            count: self.count + other.count,
            turned_secs: self.turned_secs + other.turned_secs,
            without_m: self.without_m + other.without_m,
            with_m: self.with_m + other.with_m,
        }
    }

    fn words(&self) -> String {
        let speed = |metres: f32| f64::from(metres) / self.turned_secs.max(f64::EPSILON);
        format!(
            "{} turns in {:.0} s ({:.1} a minute), turned {:.1} s, sideways meanwhile \
             {:.1} m without and {:.1} m with ({:.2} and {:.2} m/s)",
            self.count,
            self.secs,
            f64::from(self.count) * 60.0 / self.secs,
            self.turned_secs,
            self.without_m,
            self.with_m,
            speed(self.without_m),
            speed(self.with_m),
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
    assert!(turns.with_m < 0.6 * turns.without_m, "{}", turns.words());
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
