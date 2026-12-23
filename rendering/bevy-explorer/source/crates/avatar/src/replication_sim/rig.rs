//! One run: a scenario played through the sender, the network, the Pulse server and decoder into a
//! [`Receiver`], on one virtual clock. Records the source's avatar at each of its frames and the
//! observer's at each of its own, with the source time the observer's playhead plays.

use alloy_core::primitives::Address;
use bevy::{math::Vec3, platform::time::Instant};
use common::seeded_draws::SeededDraws;
use comms::pulse::PulseParcelGrid;

use super::{
    scene_ticks::SceneTicks,
    sender::Sender,
    source::{Scenario, SOURCE_FRAME},
    Clip, DrawnPair, Net, Receiver,
};
use crate::{
    foreign_dynamics::PlaybackProbe,
    link_sim::SenderFrames,
    self_replica::{
        loopback::Loopback,
        server::{CLOCK_START_MS, TICK_SECS},
    },
};

/// The source player's wallet.
pub const SOURCE_WALLET: Address = Address::repeat_byte(0xaa);
/// The Pulse server's tick for the source's tier as the observer sees it, seconds.
pub(super) const TICK: f64 = TICK_SECS;
/// How long the observer is recorded past the end of the scenario, seconds.
const TAIL: f64 = 1.0;
/// How far a live client's frame clock strays either way from the display's refresh, seconds:
/// its frames take 14 to 20 ms at 60 fps, so the 0.1 s sending pace waits for a seventh frame
/// about as often as the sixth reaches it.
const SENDER_CLOCK_JITTER: f64 = 0.002;
/// The mix of the sender's frame clock stream ([`SeededDraws::mixed`]).
const SENDER_CLOCK_STREAM: u64 = 0xA24B_AED4_963E_E407;

/// The Pulse server's first tick for `seed`, seconds: the ticks fall where they will against the
/// source's frames, one of 50 phases. The seed is scrambled first, so neighbouring seeds land
/// far apart in the tick.
fn first_tick(seed: u64) -> f64 {
    TICK * ((seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 58) % 50) as f64 / 50.0
}

/// When the observer renders its frames.
#[derive(Debug, Clone, Copy)]
pub struct Frames {
    pub fps: f64,
    /// Every this many seconds one frame takes the second number of seconds instead.
    pub hiccup: Option<(f64, f64)>,
}

impl Frames {
    pub const fn at(fps: f64) -> Self {
        Self { fps, hiccup: None }
    }
}

/// One side's avatar at one frame.
#[derive(Debug, Clone)]
pub struct Sample {
    pub t: f64,
    pub pos: Vec3,
    pub yaw: f32,
    /// The clip the avatar plays and the transition it takes into it; `None` while it has none.
    pub selection: Option<(Clip, f32)>,
    /// The observer's: the source's time its playhead plays, seconds on the rig's clock
    /// ([`source_time`]); `None` for the source and for a receiver without a playhead.
    pub t_play: Option<f64>,
    /// The observer's: its playback's account of the frame, from a receiver that gives one.
    pub playback: Option<PlaybackProbe>,
    /// The source's: how far the moving ground under it has moved since the run began; `None` off
    /// one, and for the observer.
    pub ground: Option<Vec3>,
    /// The source's: it stands on the ground.
    pub grounded: bool,
    /// The observer's: the two received states its pose is drawn between, at their source times
    /// on the rig's clock ([`source_time`]); `None` for the source.
    pub pair: Option<DrawnPair>,
}

/// The source's time a server time stands for, seconds on the rig's clock. The server places each
/// state at the time the sender sampled it, read on the server's clock (which starts at
/// [`CLOCK_START_MS`]) through the fastest the sender's inputs have come up its hop: when the
/// source sent the state, which the loopback keeps ([`Loopback::sent_ms_at`]). A sender that sends
/// no sample time ([`run_stamped_on_arrival`]) has each state stamped with its arrival: when the
/// source sent it plus its time up the sender's hop, taken then at the hop's set delay, so the
/// hop's jitter stays in, misplaces the states in time, and a receiver's path shows it.
fn source_time(server_secs: f64, net: &Net, loopback: &Loopback) -> f64 {
    let on_arrival = server_secs - (CLOCK_START_MS + net.sender_hop().delay_ms()) / 1000.0;
    if !loopback.sends_sample_times() {
        return on_arrival;
    }
    loopback
        .sent_ms_at(server_secs)
        .map_or(on_arrival, |sent_ms| sent_ms / 1000.0)
}

pub struct Recording {
    /// At the source's frames, `SOURCE_FRAME` apart.
    pub source: Vec<Sample>,
    /// At the observer's frames, from the first the avatar is placed in.
    pub observer: Vec<Sample>,
    /// The mean time the Pulse path takes, seconds.
    pub path_delay: f64,
}

/// What the receiver asked for after silences in a run, and the stops it was not told of.
pub struct Probes {
    /// The deltas that stopped the source and were lost on the observer's hop.
    pub stops_lost: u64,
    /// When the receiver asked for the source's state, on the run's clock, seconds.
    pub at: Vec<f64>,
}

/// Play `scenario` under `net` into `receiver`, with the observer's frames at `frames` and the
/// network's draws from `seed`.
pub fn run(
    scenario: &Scenario,
    net: &Net,
    frames: Frames,
    seed: u64,
    receiver: &mut impl Receiver,
) -> Recording {
    play(scenario, net, frames, seed, receiver, false, true).0
}

/// [`run`], from a sender that sends no sample times, as a client older than them does: the server
/// stamps each state on its arrival, so the jitter of the sender's hop moves the states in time.
pub fn run_stamped_on_arrival(
    scenario: &Scenario,
    net: &Net,
    frames: Frames,
    seed: u64,
    receiver: &mut impl Receiver,
) -> Recording {
    play(scenario, net, frames, seed, receiver, false, false).0
}

/// [`run`], with every delta that stops the source lost on the observer's hop besides the
/// network's own losses: the server sends nothing more while the source stands.
pub fn run_losing_stops(
    scenario: &Scenario,
    net: &Net,
    frames: Frames,
    seed: u64,
    receiver: &mut impl Receiver,
) -> (Recording, Probes) {
    play(scenario, net, frames, seed, receiver, true, true)
}

fn play(
    scenario: &Scenario,
    net: &Net,
    frames: Frames,
    seed: u64,
    receiver: &mut impl Receiver,
    lose_stops: bool,
    sample_times: bool,
) -> (Recording, Probes) {
    let mut tick_t = first_tick(seed);
    let mut sender = Sender::new(
        SOURCE_WALLET,
        PulseParcelGrid::default(),
        scenario.clips_over_pulse,
    );
    // a weak sender's client runs its sender only on the frames it renders
    let mut sender_frames = SenderFrames::new(net.sender_fps, seed);
    // on a live client's frame clock the source's frames stray around the display's refresh. The
    // pace then spaces the sends six or seven frames apart, where on exact frames every send falls
    // on the sixth, and the player moves by each frame's own length, as a live client's does: with
    // its positions kept on the exact frames the observer jumps twice as often as a live one
    let jitter = if scenario.live_frame_clock {
        SENDER_CLOCK_JITTER
    } else {
        0.0
    };
    let mut sender_clock = SeededDraws::mixed(seed, SENDER_CLOCK_STREAM);
    // a platform of a scene carries the source at the velocity its client reads from the scene's
    // ticks, not at the platform's own
    let mut scene_ticks = scenario
        .has_scenery()
        .then(|| SceneTicks::new(seed, scenario.late_replies));
    let mut loopback = Loopback::new(net, scenario.tier, seed, SOURCE_WALLET, Instant::now());
    if !sample_times {
        loopback = loopback.without_sample_times();
    }
    if lose_stops {
        loopback.lose_stops();
    }
    let mut probes = Vec::new();

    let mut source = Vec::with_capacity(scenario.frames.len());
    let mut observer = Vec::new();

    let end = scenario.duration + TAIL;
    let mut source_i = 0usize;
    let mut source_t: f64 = 0.0;
    let mut frame_t = 1.0 / frames.fps;
    loop {
        let now = source_t.min(tick_t).min(frame_t);
        if now > end {
            break;
        }
        let now_ms = now * 1000.0;
        if now == source_t {
            if sender_frames.frame(now_ms) {
                let mut frame = scenario.rendered(source_i, source_t);
                if let Some(ticks) = &mut scene_ticks {
                    let on_platform = frame.ground.is_some() || frame.carry != Vec3::ZERO;
                    frame.carry = ticks.frame(source_t, on_platform.then_some(frame.carry));
                }
                if let Some(sent) = sender.frame(&frame) {
                    for registration in sent.registrations {
                        loopback.register(now_ms, registration);
                    }
                    loopback.send(now_ms, sent.state, sent.anim);
                }
            }
            // the path itself, which the frames above all stand on, is recorded at the exact frames
            let frame = &scenario.frames[source_i.min(scenario.frames.len() - 1)];
            source.push(Sample {
                t: source_i as f64 * SOURCE_FRAME,
                pos: frame.pos,
                yaw: frame.yaw,
                selection: Some((frame.clip, frame.transition)),
                t_play: None,
                playback: None,
                ground: frame.ground,
                grounded: frame.grounded,
                pair: None,
            });
            source_i += 1;
            source_t = source_i as f64 * SOURCE_FRAME + jitter * (2.0 * sender_clock.draw() - 1.0);
        } else if now == tick_t {
            loopback.tick(now_ms);
            tick_t += TICK;
        } else {
            for (at_ms, arrival) in loopback.deliver(now_ms) {
                receiver.receive(at_ms / 1000.0, arrival);
            }

            if let Some(pose) = receiver.frame(now) {
                observer.push(Sample {
                    t: now,
                    pos: pose.pos,
                    yaw: pose.yaw,
                    selection: pose.anim,
                    t_play: pose
                        .playback
                        .and_then(|playback| playback.t_play)
                        .map(|server_secs| source_time(server_secs, net, &loopback)),
                    playback: pose.playback,
                    ground: None,
                    grounded: false,
                    pair: pose.pair.map(|pair| DrawnPair {
                        from: source_time(pair.from, net, &loopback),
                        to: source_time(pair.to, net, &loopback),
                        ..pair
                    }),
                });
            }
            for probe in receiver.probes() {
                if probe.address == SOURCE_WALLET && loopback.probe(now_ms, probe.seq) {
                    probes.push(now);
                }
            }
            frame_t = match frames.hiccup {
                Some((every, long))
                    if ((frame_t + 1.0 / frames.fps) / every).floor()
                        > (frame_t / every).floor() =>
                {
                    frame_t + long
                }
                _ => frame_t + 1.0 / frames.fps,
            };
        }
    }
    (
        Recording {
            source,
            observer,
            path_delay: net.pulse_delay(),
        },
        Probes {
            stops_lost: loopback.stops_lost(),
            at: probes,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The three runs of a cell, seeds 1, 2 and 3, meet the server's ticks at phases at least a
    /// fifth of a tick apart.
    #[test]
    fn neighbouring_seeds_meet_the_ticks_at_spread_phases() {
        let phases = [1, 2, 3].map(first_tick);
        for (i, a) in phases.iter().enumerate() {
            assert!((0.0..TICK).contains(a), "{phases:?}");
            for b in &phases[i + 1..] {
                assert!((a - b).abs() >= TICK / 5.0, "{phases:?}");
            }
        }
    }

    /// A live client's player moves by each frame's own length, so a state it sends holds where the
    /// player stood when that frame was rendered. The rig's key scripts do so too: their client
    /// renders at times off the exact frames, on its path at each, and samples what it sends then.
    #[test]
    fn a_live_clients_player_stands_where_its_frame_finds_it() {
        use crate::replication_sim::{
            current::CurrentReceiver,
            source::{Held, Key},
        };
        let scenario = Scenario::keys(
            "a jog",
            vec![Held {
                from: 0.0,
                to: 6.0,
                keys: vec![Key::Forward],
                walk: false,
            }],
        );
        let exact = scenario.frames[120].pos;
        for late in [-0.002_f64, 0.0015] {
            let frame = scenario.rendered(120, 120.0 * SOURCE_FRAME + late);
            let ahead = exact.z - frame.pos.z;
            assert!((f64::from(ahead) - 8.0 * late).abs() < 1e-3, "{ahead} m");
        }
        // across its way it has not moved at all, on any frame
        for i in 1..=300_usize {
            for late in [-0.002, -0.0013, 0.0007, 0.0015] {
                let frame = scenario.rendered(i, i as f64 * SOURCE_FRAME + late);
                assert_eq!(frame.pos.x, exact.x, "frame {i}, {late} s off");
            }
        }
        let recording = run(
            &scenario,
            &Net::CLEAN,
            Frames::at(60.0),
            1,
            &mut CurrentReceiver::of(SOURCE_WALLET, &scenario),
        );
        let mut sent: Vec<f64> = recording
            .observer
            .iter()
            .filter_map(|sample| sample.pair.map(|pair| pair.to))
            .filter(|t| (1.0..6.0).contains(t))
            .collect();
        sent.dedup();
        // a sample time is a whole millisecond: one off an exact frame by more than its rounding
        let off = sent
            .iter()
            .filter(|t| {
                let frames = **t / SOURCE_FRAME;
                (frames - frames.round()).abs() * SOURCE_FRAME > 0.000_6
            })
            .count();
        assert!(sent.len() > 30, "{sent:?}");
        assert!(off * 2 > sent.len(), "{off} of {}: {sent:?}", sent.len());
    }

    /// A key script's player keeps changing its state after it stops, as the movement scene's
    /// clip and its speed follow the falling movement blend: when the delta that stops it is lost
    /// on the observer's hop, the next delta shows the gap, the decoder asks for the full state
    /// and the observer is back on the stop within 0.4 s, as the live clients find a lost stop.
    /// It waits for no second of silence to probe.
    #[test]
    fn a_lost_stop_is_found_by_the_next_delta() {
        use crate::replication_sim::{
            current::CurrentReceiver,
            source::{Held, Key},
        };
        let held = |from: f64, to: f64, keys: Vec<Key>| Held {
            from,
            to,
            keys,
            walk: false,
        };
        let scenario = Scenario::keys(
            "a jog and a stop",
            vec![
                held(0.0, 2.0, vec![Key::Forward]),
                held(2.0, 4.0, Vec::new()),
            ],
        );
        let stop = scenario
            .frames
            .iter()
            .find(|f| f.t > 1.0 && f.vel == Vec3::ZERO)
            .unwrap()
            .t;
        let rest = scenario.frames.last().unwrap().pos;
        for seed in 1..=5 {
            let (recording, probes) = run_losing_stops(
                &scenario,
                &Net::CLEAN,
                Frames::at(60.0),
                seed,
                &mut CurrentReceiver::of(SOURCE_WALLET, &scenario),
            );
            assert_eq!(probes.stops_lost, 1, "seed {seed}");
            // the last frame the observer is off the stop
            let off = recording
                .observer
                .iter()
                .rfind(|sample| sample.t > stop && (sample.pos - rest).length() > 0.05)
                .map_or(stop, |sample| sample.t);
            assert!(
                off - stop <= 0.4,
                "seed {seed}: back on the stop {} s after it",
                off - stop
            );
            assert!(probes.at.is_empty(), "seed {seed}: {:?}", probes.at);
        }
    }

    /// a player standing still keeps sending its unchanged state, and the server sends the
    /// observer nothing of it past the join
    #[test]
    fn a_standing_source_sends_nothing_after_the_join() {
        use crate::self_replica::server::Server;
        use dcl_component::proto_components::pulse;

        let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), false);
        let mut server = Server::new(SOURCE_WALLET);
        let frames_a_tick = (TICK / SOURCE_FRAME).round() as usize;
        let (mut inputs, mut messages) = (0, Vec::new());
        for (i, frame) in Scenario::stand().frames.iter().enumerate() {
            if let Some(sent) = sender.frame(frame) {
                inputs += 1;
                server.input(frame.t * 1000.0, sent.state.expect("on the grid"), None);
            }
            if i % frames_a_tick == 0 {
                messages.extend(server.tick());
            }
        }
        assert!(inputs > 2, "the sender's keepalives: {inputs} inputs");
        assert_eq!(messages.len(), 1, "{messages:?}");
        assert!(matches!(
            messages[0].0.message,
            Some(pulse::server_message::Message::PlayerJoined(_))
        ));
    }
}
