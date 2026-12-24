//! Whether the clip an avatar shows agrees with the speed it is drawn at, frame by frame, on each
//! network. A clip that disagrees slides (idle on an avatar that moves) or steps in place (a walk
//! or a run that plays on one that stands). A walk or a run slowed to a stop is a held stride, not
//! steps. The avatar's own clip lags its speed by the velocity's damping, so a clean network shows
//! a few such frames at each start and stop too.

use bevy::math::Vec3Swizzles;

use super::{
    current::CurrentReceiver,
    rig::{run, Frames, Recording, Sample, SOURCE_WALLET},
    source::Scenario,
    Clip, Net,
};

/// The drawn speed is read over this long, seconds.
const WINDOW: f64 = 0.1;
/// An avatar in idle drawn faster than this slides, m/s.
const SLIDES: f32 = 1.0;
/// An avatar in a walk or a run drawn slower than this steps in place, m/s.
const STANDS: f32 = 0.2;
/// A walk or a run played slower than this share of its own pace is held in its stride.
const HELD: f32 = 0.1;
/// The runs of a scenario: the network's draw and the observer's frame rate.
const RUNS: [(u64, f64); 3] = [(1, 60.0), (2, 30.0), (3, 144.0)];

/// How long the clip disagreed with the drawn speed, seconds.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Disagreement {
    slides: f64,
    steps_in_place: f64,
    /// Frames of either kind, and frames in idle, a walk or a run.
    frames: usize,
    of: usize,
}

impl Disagreement {
    fn plus(self, other: Self) -> Self {
        Self {
            slides: self.slides + other.slides,
            steps_in_place: self.steps_in_place + other.steps_in_place,
            frames: self.frames + other.frames,
            of: self.of + other.of,
        }
    }
}

fn disagreement(observer: &[Sample]) -> Disagreement {
    let mut found = Disagreement::default();
    let mut from = 0;
    for i in 1..observer.len() {
        let now = &observer[i];
        while from + 1 < i && observer[from + 1].t <= now.t - WINDOW {
            from += 1;
        }
        let before = &observer[from];
        let speed = (now.pos - before.pos).xz().length() / (now.t - before.t) as f32;
        let frame = now.t - observer[i - 1].t;
        match now.selection {
            Some((Clip::Idle, _)) => {
                found.of += 1;
                if speed > SLIDES {
                    found.frames += 1;
                    found.slides += frame;
                }
            }
            Some((Clip::Walk | Clip::Run, _)) => {
                found.of += 1;
                if speed < STANDS && now.clip_speed.abs() >= HELD {
                    found.frames += 1;
                    found.steps_in_place += frame;
                }
            }
            _ => {}
        }
    }
    found
}

/// The scenarios on the ground, played over for a minute each when `long`.
fn on_the_ground(long: bool) -> Vec<Scenario> {
    [
        Scenario::walk(),
        Scenario::jog_start_stop(false),
        Scenario::jog_start_stop(true).over_pulse(),
        Scenario::reverse(),
        Scenario::zigzag(),
    ]
    .into_iter()
    .map(|scenario| {
        if long {
            scenario.repeated((60.0 / scenario.duration).ceil() as usize)
        } else {
            scenario
        }
    })
    .collect()
}

fn record(scenario: &Scenario, net: &Net, seed: u64, fps: f64) -> Recording {
    let receiver = CurrentReceiver::new(SOURCE_WALLET);
    let mut receiver = if scenario.clips_over_pulse {
        receiver.with_pulse_clips()
    } else {
        receiver
    };
    run(scenario, net, Frames::at(fps), seed, &mut receiver)
}

fn over(scenarios: &[Scenario], net: &Net) -> Disagreement {
    let mut total = Disagreement::default();
    for scenario in scenarios {
        for (seed, fps) in RUNS {
            total = total.plus(disagreement(&record(scenario, net, seed, fps).observer));
        }
    }
    total
}

/// Through a two-second outage no walk or run steps in place where the run-on halted: over the 15
/// runs, no more than the lag of the clips behind their starts and stops.
#[test]
fn an_outage_leaves_no_clip_stepping_in_place() {
    let found = over(&on_the_ground(false), &Net::N9);
    println!("clip against drawn speed | {} | {found:?}", Net::N9.name);
    assert!(found.steps_in_place / 15.0 < 0.3, "{found:?}");
}

/// The table of every network, a minute of each scenario on the ground at each run.
#[test]
#[ignore = "a table to read, a few minutes long"]
fn every_network_s_disagreement() {
    let scenarios = on_the_ground(true);
    for net in [
        Net::N0,
        Net::N1,
        Net::N2,
        Net::N3,
        Net::N4,
        Net::N6,
        Net::N7,
        Net::N8,
        Net::N9,
        Net::N10,
        Net::WEAK_SENDER,
    ] {
        let found = over(&scenarios, &net);
        println!(
            "gait table | {} | {} of {} frames ({:.2} %) | slides {:.1} s | steps in place {:.1} s",
            net.name,
            found.frames,
            found.of,
            100.0 * found.frames as f64 / found.of as f64,
            found.slides,
            found.steps_in_place,
        );
    }
}
