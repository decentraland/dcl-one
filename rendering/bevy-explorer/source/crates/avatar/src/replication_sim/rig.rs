//! One run: a scenario played through the sender, the network, the Pulse server and decoder into a
//! [`Receiver`], on one virtual clock. Records the source's avatar at each of its frames and the
//! observer's at each of its own, with the source time the observer's playhead plays.

use alloy_core::primitives::Address;
use bevy::{math::Vec3, platform::time::Instant};
use common::seeded_draws::SeededDraws;
use comms::pulse::PulseParcelGrid;

use super::{
    sender::Sender,
    source::{Scenario, SOURCE_FRAME},
    Clip, DrawnPair, Net, Receiver,
};
use crate::{
    foreign_dynamics::PlaybackProbe,
    link_sim::{truncated_gaussian, LinkSpec, LinkStats, SenderFrames},
    self_replica::{
        impair::from_now,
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
/// How a live client's frames fall, measured on both clients of 15 headed sessions on 60 Hz displays.
/// Between slips the display refreshes every 16.667 ms (16.65 to 16.69 from the 5th to the 95th
/// percentile). The sending pace of 0.1 s waits for a seventh frame about as often as the sixth
/// reaches it, and the server ticks every 50.0 ms, so a slip also moves the frames against its ticks.
const LIVE_CLOCK: FrameClock = FrameClock {
    jitter: 0.001,
    late_share: 0.2,
    late_mean: 0.002,
    slip_share: 0.0055,
    slip_least: 0.0025,
    slip_mean: 0.004,
};
/// The shortest time between two frames of a live client, seconds: a late frame leaves the next no
/// sooner.
const SHORTEST_FRAME: f64 = 0.005;
/// The mixes of the two clients' frame clock streams ([`SeededDraws::mixed`]).
const SENDER_CLOCK_STREAM: u64 = 0xA24B_AED4_963E_E407;
const OBSERVER_CLOCK_STREAM: u64 = 0x2C1B_3C6D_4A98_E7F5;
/// The mix of the stream of the two clients' phases.
const REFRESH_STREAM: u64 = 0x51ED_270B_9F3A_6C11;

/// The Pulse server's first tick for `seed`, seconds: the ticks fall where they will against the
/// source's frames, one of 50 phases. The seed is scrambled first, so neighbouring seeds land
/// far apart in the tick.
fn first_tick(seed: u64) -> f64 {
    TICK * ((seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 58) % 50) as f64 / 50.0
}

/// How the frames of a live client stray from its display's refreshes, and the refreshes from their
/// own period. Times are in seconds.
#[derive(Debug, Clone, Copy)]
struct FrameClock {
    /// The standard deviation of a frame's distance from its refresh, a Gaussian cut at
    /// [`crate::link_sim::TRUNCATION_STD`].
    jitter: f64,
    /// The share of frames that come later still, and how much later on average, exponentially.
    late_share: f64,
    late_mean: f64,
    /// The share of refreshes the display slips at: that one and all after it come later, by at
    /// least the second number and on average the third on top, exponentially. Few slips are a whole
    /// refresh, so the frames' phase wanders: a player running at a steady speed does not keep
    /// meeting the position grid at the same few places.
    slip_share: f64,
    slip_least: f64,
    slip_mean: f64,
}

/// An exponential draw of this mean.
fn exponential(mean: f64, draws: &mut SeededDraws) -> f64 {
    -mean * (1.0 - draws.draw()).ln()
}

impl FrameClock {
    /// How much later than its period the next refresh comes.
    fn slip(&self, draws: &mut SeededDraws) -> f64 {
        if draws.draw() < self.slip_share {
            self.slip_least + exponential(self.slip_mean, draws)
        } else {
            0.0
        }
    }

    /// How far a frame falls from its refresh.
    fn stray(&self, draws: &mut SeededDraws) -> f64 {
        let late = if draws.draw() < self.late_share {
            exponential(self.late_mean, draws)
        } else {
            0.0
        };
        self.jitter * truncated_gaussian(draws) + late
    }
}

/// A client's display: every refresh it renders one frame. A live one's refreshes slip and its
/// frames stray around them ([`FrameClock`]); an exact one's do neither.
struct Display {
    /// When the refresh of the next frame falls, seconds.
    refresh: f64,
    /// Seconds between refreshes.
    period: f64,
    /// A live client's; `None` for an exact one.
    clock: Option<FrameClock>,
    /// When the last frame came, seconds.
    last: f64,
    draws: SeededDraws,
}

impl Display {
    /// The time of the frame after this one, `after` seconds from its refresh in place of a
    /// period, if given.
    fn next(&mut self, after: Option<f64>) -> f64 {
        self.refresh += after.unwrap_or(self.period);
        let Some(clock) = self.clock else {
            return self.refresh;
        };
        self.refresh += clock.slip(&mut self.draws);
        let frame = self.refresh + clock.stray(&mut self.draws);
        self.last = frame.max(self.last + SHORTEST_FRAME);
        self.last
    }
}

/// The displays of the source's client and of the observer's in the run of `seed`: `live` ones, or
/// exact ones a frame of `SOURCE_FRAME` and of `fps`. Each live one's first frame falls within its
/// first period, as a live client's frames fall where they will against its keys and the other
/// client's; an exact source's is at zero.
fn displays(live: bool, fps: f64, seed: u64) -> (Display, Display) {
    let mut own = SeededDraws::mixed(seed, REFRESH_STREAM);
    let (source, observer) = (SOURCE_FRAME, 1.0 / fps);
    let phase = if live { own.draw() } else { 1.0 };
    let source_phase = if live { own.draw() } else { 0.0 };
    let display = |refresh, period, stream| Display {
        refresh,
        period,
        clock: live.then_some(LIVE_CLOCK),
        last: refresh,
        draws: SeededDraws::mixed(seed, stream),
    };
    (
        display(source_phase * source, source, SENDER_CLOCK_STREAM),
        display(phase * observer, observer, OBSERVER_CLOCK_STREAM),
    )
}

/// How often a client announces its profile's version, seconds (`comms::profile`).
const PROFILE_EVERY: f64 = 5.0;
/// The fewest frames the sender stands connected on its open uplink before a case narrows it, 9.7 s.
/// In five live sessions of `rate-up` it sent its first state 9.7 to 10.3 s before the case, and the
/// round trip grew by the bottleneck's 62 ms as the case began.
const STAND_FRAMES: usize = 582;
/// How many frames longer it may stand, by the seed: the second between two states of a player at
/// rest, so the last of them falls anywhere before the player sets off, as in those sessions.
const STAND_SPREAD: f64 = 60.0;
/// The mix of the stream that draws it.
const STAND_STREAM: u64 = 0x94D0_49BB_1331_11EB;
/// The mix of the stream that places the first announcement ([`SeededDraws::mixed`]).
const PROFILE_STREAM: u64 = 0xA3EC_6476_5935_9ACD;

/// The times of `display`'s frames from its next one, until one past `end`.
fn frame_times(display: &mut Display, end: f64) -> Vec<f64> {
    let mut times = vec![display.refresh];
    while times.last().is_some_and(|t| *t <= end) {
        times.push(display.next(None));
    }
    times
}

/// A key script as its client plays it in the run of `seed` ([`Scenario::on_clock`]): on the frame
/// clock of that run's source display.
pub(super) fn on_live_clock(scenario: &Scenario, seed: u64) -> Scenario {
    let (mut source, _) = displays(true, 60.0, seed);
    scenario.on_clock(&frame_times(&mut source, scenario.duration + TAIL))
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
    /// The observer's: the speed the clip plays at, as a multiple of its own; 1 for the source.
    pub clip_speed: f32,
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

impl Recording {
    /// The recording from `start` on, seconds on the run's clock, with its times, the server's
    /// among them, counted from there: what came before only brought both clients to the state
    /// they start it in.
    pub fn from(mut self, start: f64) -> Self {
        for side in [&mut self.source, &mut self.observer] {
            // the frames' times are products and sums of the frame's length
            side.retain(|sample| sample.t >= start - 1e-9);
            for sample in side {
                sample.t -= start;
                if let Some(t_play) = &mut sample.t_play {
                    *t_play -= start;
                }
                if let Some(probe) = &mut sample.playback {
                    for server_secs in [&mut probe.t_play, &mut probe.newest_server_secs] {
                        *server_secs = server_secs.map(|secs| secs - start);
                    }
                }
                if let Some(pair) = &mut sample.pair {
                    pair.from -= start;
                    pair.to -= start;
                }
            }
        }
        self
    }
}

/// What the receiver asked for after silences in a run, the stops it was not told of and what the
/// source's hop carried. The counts are of the whole run, a stand before the case
/// ([`STAND_FRAMES`]) included.
pub struct Probes {
    /// The deltas that stopped the source and were lost on the observer's hop.
    pub stops_lost: u64,
    /// When the receiver asked for the source's state, seconds from the case's start, as the
    /// recording's times are.
    pub at: Vec<f64>,
    /// What the source's own hop did with what it sent.
    pub uplink: LinkStats,
    /// What it had done when the stand ended and the uplink narrowed; nothing without one.
    pub stood: LinkStats,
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
    )
    .stepping(seed);
    // a weak sender's client runs its sender only on the frames it renders
    let mut sender_frames = SenderFrames::new(net.sender_fps, seed);
    // on live clients' frame clocks both sides' frames stray around refreshes that slide against
    // the server's ticks, so a run meets many phases between them; on exact frames each run keeps
    // the one phase its seed gives it, and with it one delay, all the way. The sender's
    // pace then spaces the sends six or seven frames apart, where on exact frames every send falls
    // on the sixth, and the player moves by each frame's own length, as a live client's does: with
    // its positions kept on the exact frames the observer jumps twice as often as a live one
    let (mut source_display, mut observer_display) =
        displays(scenario.live_frame_clock, frames.fps, seed);
    // a key script's player moves by each frame of its client's clock, for that frame's length
    let source_times = frame_times(&mut source_display, scenario.duration + TAIL);
    let clocked = scenario
        .live_frame_clock
        .then(|| scenario.on_clock(&source_times));
    let scenario = clocked.as_ref().unwrap_or(scenario);
    // a step on a frame the weak sender does not render sounds on the next one it does
    let mut step = None;
    // the live runner connects before it narrows the uplink and lets the player stand, so the first
    // clip is registered and the round trip and the sender's clock are measured on the open path.
    // The run's clock starts with the stand, whose frames are dropped at the end; the case's own
    // frames and stalls stay where its clock has them
    let stand = if net.sender_hop().bottleneck.is_some() {
        let longer = SeededDraws::mixed(seed, STAND_STREAM).draw() * STAND_SPREAD;
        STAND_FRAMES + longer as usize
    } else {
        0
    };
    let case_t = stand as f64 * SOURCE_FRAME;
    let net = &from_now(net, case_t * 1000.0);
    let mut open = net.sender_hop().bottleneck.map(|_| Net {
        sender_pulse: Some(LinkSpec {
            bottleneck: None,
            ..net.sender_hop()
        }),
        ..*net
    });
    let mut loopback = Loopback::new(
        open.as_ref().unwrap_or(net),
        scenario.tier,
        seed,
        SOURCE_WALLET,
        Instant::now(),
    );
    if !sample_times {
        loopback = loopback.without_sample_times();
    }
    if lose_stops {
        loopback.lose_stops();
    }
    let mut stood = LinkStats::default();
    let mut probes = Vec::new();
    // Told only where the announcements hold up the inputs behind them. Elsewhere they would change
    // nothing but the hop's draws.
    let mut profile_t = net
        .sender_hop()
        .bottleneck
        .map(|_| SeededDraws::mixed(seed, PROFILE_STREAM).draw() * PROFILE_EVERY);

    let mut source = Vec::with_capacity(scenario.frames.len());
    let mut observer = Vec::new();

    let case_times = source_times;
    let source_times: Vec<f64> = (0..stand)
        .map(|frame| case_times[0] + frame as f64 * SOURCE_FRAME)
        .chain(case_times.iter().map(|t| case_t + t))
        .collect();
    let end = case_t + scenario.duration + TAIL;
    let mut source_i = 0usize;
    let mut source_t = source_times[0];
    let mut frame_t = observer_display.refresh;
    loop {
        let now = source_t.min(tick_t).min(frame_t);
        if now > end {
            break;
        }
        let now_ms = now * 1000.0;
        if now == source_t {
            if source_i == stand && open.take().is_some() {
                stood = loopback.stats().pulse_up;
                loopback.set_net(net);
            }
            // the frame's own time in the case: one taken back from the run's clock rounds, and may
            // find the frame before
            let mut rendered = scenario.rendered(case_times[source_i.saturating_sub(stand)]);
            rendered.t = source_t;
            step = rendered.step.or(step);
            if sender_frames.frame(now_ms) {
                if let Some(due) = profile_t.as_mut().filter(|due| **due <= now) {
                    loopback.announce_profile(now_ms);
                    *due += PROFILE_EVERY;
                }
                rendered.step = step.take();
                if let Some(sent) = sender.frame(&rendered) {
                    for registration in sent.registrations {
                        loopback.register(now_ms, registration);
                    }
                    loopback.send(now_ms, sent.state, sent.anim);
                }
            }
            // the path itself, which the frames above all stand on, is recorded at the exact frames,
            // with the clip the client shows on each
            let case_i = source_i.saturating_sub(stand);
            let frame = &scenario.frames[case_i.min(scenario.frames.len() - 1)];
            let shown = scenario.rendered(case_i as f64 * SOURCE_FRAME);
            source.push(Sample {
                t: source_i as f64 * SOURCE_FRAME,
                pos: frame.pos,
                yaw: frame.yaw,
                selection: Some((shown.clip, shown.transition)),
                clip_speed: 1.0,
                t_play: None,
                playback: None,
                ground: frame.ground,
                grounded: frame.grounded,
                pair: None,
            });
            source_i += 1;
            source_t = source_times.get(source_i).copied().unwrap_or(f64::INFINITY);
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
                    clip_speed: pose.clip_speed,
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
                    probes.push(now - case_t);
                }
            }
            let refresh = observer_display.refresh;
            let hiccup = frames.hiccup.and_then(|(every, long)| {
                let hit =
                    ((refresh + 1.0 / frames.fps) / every).floor() > (refresh / every).floor();
                hit.then_some(long)
            });
            frame_t = observer_display.next(hiccup);
        }
    }
    let recording = Recording {
        source,
        observer,
        path_delay: net.pulse_delay(),
    };
    (
        if stand > 0 {
            recording.from(case_t)
        } else {
            recording
        },
        Probes {
            stops_lost: loopback.stops_lost(),
            at: probes,
            uplink: loopback.stats().pulse_up,
            stood,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        link_cases,
        replication_sim::{content_hash, current::CurrentReceiver, source::Held, spec_run},
    };

    /// On `rate-up` the browser sends the first registration of the jog again while the
    /// queue still holds it, and the queue then has no room for the inputs behind the copy: in each
    /// of three live sessions the copy went 3.23 to 3.25 s into the case and two inputs behind it
    /// were dropped. A few seeds' frames fall so that the acknowledgement comes first.
    #[test]
    fn a_browser_repeats_its_first_registration_into_a_narrow_uplink() {
        let case = link_cases::find("rate-up").unwrap();
        let reference = link_cases::reference("local").unwrap();
        let (_, net) = spec_run::scenario(case, None, reference).unwrap();
        // the case's script up to its first jog
        let mut held = spec_run::timeline(&case.script).unwrap().held;
        held.retain(|held| held.to < 8.0);
        let scenario = Scenario::keys("the first jog", held);
        let uplinks: Vec<LinkStats> = (1..=20)
            .map(|seed| {
                let mut receiver = CurrentReceiver::of(SOURCE_WALLET, &scenario);
                let frames = Frames::at(60.0);
                play(&scenario, &net, frames, seed, &mut receiver, false, true)
                    .1
                    .uplink
            })
            .collect();
        let of = |count: fn(&LinkStats) -> u64| uplinks.iter().map(count).collect::<Vec<_>>();
        let (repeats, dropped) = (of(|up| up.repeats), of(|up| up.queue_dropped));
        let repeating = repeats.iter().filter(|n| **n > 0).count();
        let lost = dropped.iter().sum::<u64>() as f64 / dropped.len() as f64;
        assert!(
            repeating >= 15 && (1.5..=2.5).contains(&lost),
            "repeats {repeats:?}, dropped {dropped:?}"
        );
    }

    /// Before `rate-up` narrows the uplink the sender has stood connected for as long as a live one:
    /// it has sent the 10 to 12 states and the profile announcements of that time, one a second and
    /// one every 5 s. The uplink is open all that time: the narrow one holds a state past Chrome's
    /// first probe, the open one draws none. The recording has the case alone, from its start.
    #[test]
    fn the_sender_stands_connected_before_its_uplink_narrows() {
        let narrow = spec_run::scenario(
            link_cases::find("rate-up").unwrap(),
            None,
            link_cases::reference("local").unwrap(),
        )
        .unwrap()
        .1;
        let still = Held {
            from: 0.0,
            to: 2.0,
            keys: Vec::new(),
            walk: false,
        };
        let scenario = Scenario::keys("a stand", vec![still]);
        for seed in 1..=5 {
            let mut receiver = CurrentReceiver::of(SOURCE_WALLET, &scenario);
            let frames = Frames::at(60.0);
            let (recording, probes) =
                play(&scenario, &narrow, frames, seed, &mut receiver, false, true);
            let stood = probes.stood;
            assert!((11..=16).contains(&stood.sent), "seed {seed}: {stood:?}");
            assert_eq!(stood.probes, 0, "seed {seed}: narrow while it stood");
            assert!(probes.uplink.probes > 0, "seed {seed}: never narrow");
            assert!(recording.source[0].t.abs() < 1e-6, "seed {seed}");
            // the observer has the avatar placed when the case begins
            assert!(recording.observer[0].t < 0.02, "seed {seed}");
        }
    }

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
            let frame = scenario.rendered(120.0 * SOURCE_FRAME + late);
            let ahead = exact.z - frame.pos.z;
            assert!((f64::from(ahead) - 8.0 * late).abs() < 1e-3, "{ahead} m");
        }
        // across its way it has not moved at all, on any frame
        for i in 1..=300_usize {
            for late in [-0.002, -0.0013, 0.0007, 0.0015] {
                let frame = scenario.rendered(i as f64 * SOURCE_FRAME + late);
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

    /// A script of one key held from half a second to two.
    fn one_leg(walk: bool) -> Scenario {
        use crate::replication_sim::source::{Held, Key};
        let held = |from: f64, to: f64, keys: Vec<Key>| Held {
            from,
            to,
            keys,
            walk,
        };
        Scenario::keys(
            "a leg",
            vec![
                held(0.0, 0.5, Vec::new()),
                held(0.5, 2.0, vec![Key::Forward]),
                held(2.0, 3.0, Vec::new()),
            ],
        )
    }

    /// Over the length of `s62`, live clients' frames slide against the server's ticks: three in
    /// four by a frame and more. Exact frames keep the phase they start at.
    #[test]
    fn live_displays_slide_against_the_ticks() {
        let frames = 3432_u32;
        let slides = |live: bool| -> Vec<f64> {
            (1..=20)
                .flat_map(|seed| {
                    let (source, observer) = displays(live, 60.0, seed);
                    [source, observer].map(|mut display| {
                        let start = display.refresh;
                        for _ in 0..frames {
                            display.next(None);
                        }
                        let exact = f64::from(frames) * SOURCE_FRAME;
                        (display.refresh - start - exact).abs() / SOURCE_FRAME
                    })
                })
                .collect()
        };
        assert!(slides(false).iter().all(|slid| *slid < 1e-6));
        let live = slides(true);
        let far = live.iter().filter(|slid| **slid >= 1.0).count();
        assert!(
            far * 4 >= live.len() * 3,
            "{far} of {}: {live:?}",
            live.len()
        );
    }

    /// On the live frame clock each foot that lands sounds once, on the frame it is heard on,
    /// through the tail too.
    #[test]
    fn each_step_sounds_once_on_the_live_clock() {
        let held = crate::replication_sim::spec_run::timeline("s62")
            .unwrap()
            .held;
        let scenario = Scenario::keys("s62", held);
        for seed in 1..=20 {
            let scenario = on_live_clock(&scenario, seed);
            let landed: Vec<_> = scenario.clocked.iter().filter_map(|f| f.step).collect();
            let (mut display, _) = displays(true, 60.0, seed);
            let sounded: Vec<_> = frame_times(&mut display, scenario.duration + TAIL)
                .into_iter()
                .filter_map(|t| scenario.rendered(t).step)
                .collect();
            assert!(landed.len() > 50, "seed {seed}: {}", landed.len());
            assert_eq!(sounded, landed, "seed {seed}");
        }
    }

    /// A live client's frames come as those of both clients of 15 headed sessions did: one in a
    /// hundred within 10.0 to 10.8 ms of the one before, one in a hundred 22.9 to 24.0 ms after it
    /// or later, 16.68 to 16.73 ms apart on average over a session. Their phase wanders: over a
    /// second it moves by 4.0 to 6.1 ms (standard deviation), where frames that only stray around
    /// steady refreshes keep it. Frames too even meet the position grid at the same few places while
    /// a player runs, and the observer then jumps more often than a live one.
    #[test]
    fn live_frames_come_as_the_recorded_clients_do() {
        let (mut gaps, mut moved) = (Vec::new(), Vec::new());
        for seed in 1..=40 {
            let (source, observer) = displays(true, 60.0, seed);
            for mut display in [source, observer] {
                let times: Vec<f64> = (0..3600).map(|_| 1000.0 * display.next(None)).collect();
                gaps.extend(times.windows(2).map(|pair| pair[1] - pair[0]));
                let mean = (times[3599] - times[0]) / 3599.0;
                assert!((16.67..16.75).contains(&mean), "seed {seed}: {mean} ms");
                // where the frames stand against a steady 60 Hz, the median of 15 frames
                let phase: Vec<f64> = times
                    .windows(15)
                    .enumerate()
                    .map(|(i, near)| {
                        let mut near: Vec<f64> = near
                            .iter()
                            .enumerate()
                            .map(|(k, t)| t - 1000.0 * SOURCE_FRAME * (i + k) as f64)
                            .collect();
                        near.sort_by(f64::total_cmp);
                        near[7]
                    })
                    .collect();
                moved.extend(phase.windows(61).step_by(5).map(|pair| pair[60] - pair[0]));
            }
        }
        gaps.sort_by(f64::total_cmp);
        let (short, long) = (gaps[gaps.len() / 100], gaps[gaps.len() * 99 / 100]);
        assert!((9.5..=11.2).contains(&short), "{short} ms");
        assert!((22.5..=24.5).contains(&long), "{long} ms");
        let mean = moved.iter().sum::<f64>() / moved.len() as f64;
        let spread =
            (moved.iter().map(|m| (m - mean).powi(2)).sum::<f64>() / moved.len() as f64).sqrt();
        assert!((4.0..=6.1).contains(&spread), "{spread} ms");
    }

    /// A live client's frames meet the keys at other moments in each run, so its runs rest on other
    /// points of the 6.3 cm position grid, all over a step of it, where the scenario's own frames
    /// rest on one.
    #[test]
    fn each_run_rests_at_its_own_point_of_the_grid() {
        let rests: Vec<f32> = (1..=20)
            .map(|seed| {
                run(
                    &one_leg(false),
                    &Net::CLEAN,
                    Frames::at(60.0),
                    seed,
                    &mut crate::replication_sim::current::CurrentReceiver::of(
                        SOURCE_WALLET,
                        &one_leg(false),
                    ),
                )
                .source
                .last()
                .unwrap()
                .pos
                .z
            })
            .collect();
        let step = 16.0 / 255.0;
        let mut quarters = [0; 4];
        for rest in &rests {
            quarters[((rest / step).rem_euclid(1.0) * 4.0) as usize] += 1;
        }
        assert!(quarters.iter().all(|n| *n >= 1), "{quarters:?}: {rests:?}");
    }

    /// A live client steps a leg from standing by whole frames, its first too (the live sessions
    /// set out at 20 m/s² over the whole first frame), so over the runs the leg goes as far as on
    /// the exact frames: its runs rest on either side of the exact frames' rest, less than a
    /// frame's travel off, and a quarter of that at most off it on average. Steps of a part of a
    /// frame would leave every run short of it, half a frame's travel on average.
    #[test]
    fn a_leg_from_standing_goes_as_far_as_on_the_exact_frames() {
        let leg = one_leg(false);
        let start = leg.frames[0].pos.z;
        let exact = leg.frames.last().unwrap().pos.z - start;
        let frame = (f64::from(leg.frames[60].vel.length()) * SOURCE_FRAME) as f32;
        assert!(frame > 0.1, "a jog's frame: {frame} m");
        let off: Vec<f32> = (1..=20)
            .map(|seed| {
                let recording = run(
                    &leg,
                    &Net::CLEAN,
                    Frames::at(60.0),
                    seed,
                    &mut crate::replication_sim::current::CurrentReceiver::of(SOURCE_WALLET, &leg),
                );
                // farther along the leg, which goes north (-z), is positive
                -(recording.source.last().unwrap().pos.z - start - exact)
            })
            .collect();
        let mean = off.iter().sum::<f32>() / off.len() as f32;
        assert!(off.iter().all(|off| off.abs() < frame), "{off:?}");
        assert!(off.iter().any(|off| *off < 0.0), "{off:?}");
        assert!(off.iter().any(|off| *off > 0.0), "{off:?}");
        assert!(mean.abs() < frame / 4.0, "{mean} m on average: {off:?}");
    }

    /// The clip of a stop comes a frame ahead of the velocity, as live clients send them: a walk's
    /// stop sends once at the velocity it had, where it rests, and its rest a pace of 0.1 s later. A
    /// start sends twice, a frame apart, as it sets out and with its walk.
    #[test]
    fn a_clip_is_sent_a_frame_ahead_of_its_velocity() {
        let scenario = one_leg(true);
        let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), true);
        let sent: Vec<(usize, f32, f32)> = (0..scenario.frames.len())
            .filter_map(|i| {
                let state = sender
                    .frame(&scenario.rendered(i as f64 * SOURCE_FRAME))?
                    .state?;
                Some((
                    i,
                    state.velocity_z_dequantized(),
                    state.position_z_dequantized(),
                ))
            })
            .collect();
        let first = sent.iter().position(|(_, v, _)| v.abs() > 0.1).unwrap();
        assert_eq!(sent[first + 1].0 - sent[first].0, 1, "{sent:?}");
        assert!(sent[first + 2].0 - sent[first + 1].0 > 1, "{sent:?}");
        let last = sent.iter().rposition(|(_, v, _)| v.abs() > 0.1).unwrap();
        assert_eq!(sent[last].2, sent[last + 1].2, "{sent:?}");
        assert!(
            (5..=7).contains(&(sent[last + 1].0 - sent[last].0)),
            "{sent:?}"
        );
    }

    /// A start's jog follows its walk as long after as a live client's: 300 ms in the median of
    /// the 120 loads of the headed sessions whose packets tell, 285 to 302 ms from the 10th to the
    /// 90th percentile. The clip goes out at once and starts the sender's pace again, so every
    /// send after it falls as much earlier or later as it does.
    #[test]
    fn a_jog_follows_its_walk_as_a_live_clients_does() {
        let mut after: Vec<f64> = (1..=20)
            .map(|seed| {
                let scenario = on_live_clock(&one_leg(false), seed);
                let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), true);
                let registered: Vec<(f64, String)> = scenario
                    .clocked
                    .iter()
                    .filter_map(|frame| Some((frame.t, sender.frame(&scenario.rendered(frame.t))?)))
                    .flat_map(|(t, sent)| {
                        let files = sent.registrations.into_iter();
                        files.map(move |file| (t, file.content_hash))
                    })
                    .collect();
                // a step may sound between the two
                let at = |clip: &str| {
                    let file = content_hash(clip);
                    let found = registered.iter().find(|(_, hash)| *hash == file);
                    found.expect("the clip is registered").0
                };
                1000.0 * (at("Jog") - at("Walk"))
            })
            .collect();
        after.sort_by(f64::total_cmp);
        assert!((285.0..=302.0).contains(&after[10]), "{after:.0?}");
        assert!(after[0] > 280.0 && after[19] < 305.0, "{after:.0?}");
    }

    /// A jog's stop sends as a live client's does: as the player stands, 33 ms later the walk its
    /// blend falls to (31 to 35 ms from the 10th to the 90th percentile of 80 stops in the packet
    /// logs of the headed sessions), and the rest 174 ms after the walk (164 to 184 ms), with a send
    /// of the pace between them.
    #[test]
    fn a_jogs_stop_sends_as_a_live_clients_does() {
        let (mut walk, mut rest): (Vec<f64>, Vec<f64>) = (1..=20)
            .map(|seed| {
                let scenario = on_live_clock(&one_leg(false), seed);
                let mut sender = Sender::new(SOURCE_WALLET, PulseParcelGrid::default(), true);
                let sent: Vec<f64> = scenario
                    .clocked
                    .iter()
                    .filter_map(|frame| Some((frame.t, sender.frame(&scenario.rendered(frame.t))?)))
                    // the leg ends at 2 s
                    .filter(|(t, sent)| *t >= 2.0 && sent.state.is_some())
                    .map(|(t, _)| 1000.0 * t)
                    .collect();
                (sent[1] - sent[0], sent[3] - sent[1])
            })
            .unzip();
        walk.sort_by(f64::total_cmp);
        rest.sort_by(f64::total_cmp);
        assert!((31.0..=36.0).contains(&walk[10]), "{walk:.0?}");
        assert!((164.0..=184.0).contains(&rest[10]), "{rest:.0?}");
    }

    /// A live client moves its player by each frame of its clock for the whole of that frame's
    /// length, as the movement scene steps it: the first frame of a leg from standing too, and the
    /// one its key flips on.
    #[test]
    fn every_frame_moves_the_player_for_its_whole_length() {
        use crate::replication_sim::source::{Held, Key};
        let legs = [
            (0.5, Vec::new()),
            (1.5, vec![Key::Right]),
            (2.5, vec![Key::Left]),
            (3.0, Vec::new()),
            (4.0, vec![Key::Right]),
            (5.0, Vec::new()),
        ];
        let held = legs
            .iter()
            .scan(0.0, |from, (to, keys)| {
                let held = Held {
                    from: *from,
                    to: *to,
                    keys: keys.clone(),
                    walk: false,
                };
                *from = *to;
                Some(held)
            })
            .collect();
        let scenario = Scenario::keys("a shuttle", held);
        for seed in 1..=20 {
            let clocked = on_live_clock(&scenario, seed).clocked;
            for pair in clocked.windows(2).skip(1) {
                let moved = f64::from((pair[1].pos - pair[0].pos).length());
                let whole = f64::from(pair[1].vel.length()) * (pair[1].t - pair[0].t);
                assert!((moved - whole).abs() < 1e-3, "seed {seed}: {:?}", pair[1]);
            }
        }
    }

    /// The clips that follow a start end with its blend of 0.25 s, as the scene's `StartBlend`
    /// gives them, and a player in the air keeps the clip of its frame up to the landing.
    #[test]
    fn a_start_blends_for_a_quarter_second_and_a_landing_lands_first() {
        let leg = one_leg(false);
        let at = |i: usize| leg.rendered(i as f64 * SOURCE_FRAME);
        let idle = |i: usize| leg.frames[i].scene_clip.is_some_and(|(_, idle)| idle);
        let start = (0..leg.frames.len())
            .find(|i| idle(*i) && !idle(i + 1))
            .unwrap();
        for k in 0..15 {
            let left = 0.25 - k as f32 / 60.0;
            let blend = at(start + k).transition;
            assert!(
                (blend - left.max(0.1)).abs() < 1e-3,
                "{k} frames on: {blend}"
            );
        }
        assert!(at(start + 20).transition < 0.11);

        use crate::replication_sim::source::{Held, Key};
        let held = |from: f64, to: f64, keys: Vec<Key>| Held {
            from,
            to,
            keys,
            walk: false,
        };
        let jump = Scenario::keys(
            "a jump",
            vec![
                held(0.0, 0.5, Vec::new()),
                held(0.5, 0.6, vec![Key::Jump]),
                held(0.6, 2.0, Vec::new()),
            ],
        );
        let aloft: Vec<usize> = (0..jump.frames.len())
            .filter(|i| !jump.frames[*i].grounded)
            .collect();
        assert!(aloft.len() > 20);
        for i in aloft {
            let shown = jump.rendered(i as f64 * SOURCE_FRAME);
            assert_eq!(shown.scene_clip, jump.frames[i].scene_clip, "frame {i}");
        }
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
        for seed in 1..=5 {
            // the stop on this run's own clock
            let stop = on_live_clock(&scenario, seed)
                .clocked
                .iter()
                .find(|f| f.t > 1.0 && f.vel == Vec3::ZERO)
                .unwrap()
                .t;
            let (recording, probes) = run_losing_stops(
                &scenario,
                &Net::CLEAN,
                Frames::at(60.0),
                seed,
                &mut CurrentReceiver::of(SOURCE_WALLET, &scenario),
            );
            assert_eq!(probes.stops_lost, 1, "seed {seed}");
            // the client's frames meet the keys at other moments, so each run rests at a point of
            // its own
            let rest = recording.source.last().unwrap().pos;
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
