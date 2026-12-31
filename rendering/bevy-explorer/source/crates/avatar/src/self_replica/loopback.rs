//! The network between a sending client and an observing one, as both the replication rig and the
//! self replica run it: the sender's Pulse inputs, its scene-driven animation among them and each
//! with the time the sender sampled it on its own clock, cross its hop to a model of the Pulse server
//! ([`Server`]), which places each state at that time and whose ticks cross the observer's hop to the
//! Pulse decoder; the observer's resync requests go back up its own hop. Each hop is a [`Link`] of the
//! [`Net`]'s conditions. What comes out is what the observer's transport hands on ([`Arrival`]), each
//! with its arrival time.
//!
//! The caller drives the clock: [`Loopback::send`] at each sent frame (and [`Loopback::teleport`]
//! at each teleport), [`Loopback::tick`] at each server tick and [`Loopback::deliver`] at each
//! observer frame, all in time order. Times are milliseconds on the caller's clock;
//! [`Loopback::new`]'s `clock` is the instant that clock reads zero at, from which the decoder's
//! receipts are stamped.

use std::{collections::VecDeque, time::Duration};

use alloy_core::primitives::Address;
use bevy::platform::time::Instant;
use comms::pulse::{PulseDecoder, PulseEvent, PulseParcelGrid, PulseReceipt};
use dcl_component::proto_components::{kernel::comms::rfc4, pulse};
use prost::Message as _;

use super::server::{Server, Tier};
use crate::link_sim::{Delivery, Link, LinkSpec, LinkStats, Net, Stall};

/// What reaches the observer's avatar from the network: a movement state of the source, as the
/// Pulse decoder hands it on, rebuilt from its deltas. Nothing of the avatar's receive path has
/// run.
#[derive(Debug, Clone)]
pub struct Arrival {
    pub movement: Box<rfc4::Movement>,
    /// The server tick, seconds.
    pub timestamp: f64,
    /// A discontinuity.
    pub teleport: bool,
    /// How and when the decoder took the state in: its kind, sequence, clock epoch and the
    /// instant it was read.
    pub receipt: PulseReceipt,
}

/// What each hop did with its sends.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LoopbackStats {
    /// The sender's Pulse inputs, up to the server.
    pub pulse_up: LinkStats,
    /// The server's messages, down to the observer.
    pub pulse_down: LinkStats,
    /// The observer's resync requests, up to the server.
    pub resyncs_up: LinkStats,
}

/// The conditions of each link of a loopback ([`hops`]).
struct Hops {
    inputs: LinkSpec,
    down: LinkSpec,
    resyncs: LinkSpec,
}

/// The conditions of each link of `net`, their stalls placed by the draws of the run's `seed`:
/// the links of the observer's connection stall together, with the observer's stall, and the
/// sender's connection stalls apart from them. Resync requests go up the observer's own uplink
/// when the network sets one ([`Net::observer_up`]), else a hop of the downlink's conditions that
/// stalls with it, and leave the observer's client by the host path the sender's inputs leave the
/// sender's by.
fn hops(net: &Net, seed: u64) -> Hops {
    let placed = |stall: Option<Stall>, hop: u64| {
        stall.map(|stall| Stall {
            // the hops count from 1: a stall seed of 0 draws a first stall at the very start
            seed: stall.seed ^ seed.wrapping_mul(4).wrapping_add(hop),
            ..stall
        })
    };
    let down = LinkSpec {
        stall: placed(net.observer_stall, 2),
        ..net.pulse
    };
    let sender = net.sender_hop();
    let observer_up = net.observer_up.map_or(down, |up| LinkSpec {
        stall: placed(up.stall, 2),
        ..up
    });
    Hops {
        inputs: LinkSpec {
            stall: placed(sender.stall, 1),
            ..sender
        },
        down,
        resyncs: LinkSpec {
            host: sender.host,
            ..observer_up
        },
    }
}

/// What the sender sends up its Pulse connection.
enum Input {
    /// A movement input, unreliable and sequenced, with the time the sender sampled it
    /// (`PlayerStateInput.sample_ms`).
    State(pulse::PlayerState, Option<u32>),
    /// A teleport, reliable.
    Teleport(pulse::TeleportRequest),
    /// A scene file its inputs name by index, reliable.
    Registration(pulse::SceneContentRegistration),
}

impl Input {
    /// The bytes the input takes in its datagram or stream, ahead of the wire's own.
    fn wire_size((_, input): &(f64, Input)) -> usize {
        match input {
            // the sample time is a field of its own beside the state
            Input::State(state, sampled) => {
                state.encoded_len()
                    + sampled.map_or(0, |ms| {
                        1 + prost::encoding::encoded_len_varint(u64::from(ms))
                    })
            }
            Input::Teleport(request) => request.encoded_len(),
            Input::Registration(registration) => registration.encoded_len(),
        }
    }
}

/// How many of the server's newest states [`Loopback::sent_ms_at`] remembers the send time of:
/// tens of seconds of a moving sender's, far more than a playback delay.
const PUBLISHED_KEPT: usize = 1024;

pub struct Loopback {
    /// The sender's inputs, each with the time it was sent.
    inputs: Link<(f64, Input)>,
    /// The server's messages on the observer's connection, whose channels share its losses, each
    /// with whether it goes reliably.
    down: Link<(pulse::ServerMessage, bool)>,
    /// The observer's resync requests, back up that same connection.
    resyncs: Link<pulse::ResyncRequest>,
    /// The run's seed, which places the stalls of the conditions ([`hops`]).
    seed: u64,
    server: Server,
    /// The subject's wallet.
    wallet: Address,
    decoder: PulseDecoder,
    clock: Instant,
    /// The time the server placed each state it took at (seconds on its clock) and when the
    /// sender sent it (milliseconds, whole as its sample time reads them), oldest first.
    published: VecDeque<(f64, f64)>,
    /// Whether the sender sends the time it sampled each input, as every client does; an older
    /// one sends none, and the server stamps its states on their arrival.
    sample_times: bool,
    /// Whether the delta that stops the subject is lost on the observer's hop, whatever the
    /// link's own losses ([`Self::lose_stops`]).
    #[cfg(test)]
    lose_stops: bool,
    /// The deltas lost so.
    #[cfg(test)]
    stops_lost: u64,
    /// The probes sent up the observer's hop ([`Self::probe`]).
    probes_sent: u64,
    /// The observer is the live rig's web client, its Pulse connection WebTransport
    /// ([`Net::with_hosts`]): the requests it makes on a frame leave on its next
    /// ([`Self::deliver`]).
    requests_wait_a_frame: bool,
    /// The requests made on the observer's last frame, each with the arrival that made it,
    /// milliseconds, when they wait a frame.
    held_requests: Vec<(f64, pulse::ResyncRequest)>,
    /// How long after the arrival that made it each request left, milliseconds.
    #[cfg(test)]
    request_lags: Vec<f64>,
    /// How long each request waited at the server for the tick that answers it, milliseconds.
    #[cfg(test)]
    request_waits: Vec<f64>,
}

impl Loopback {
    /// The network of `net` between the sender of wallet `wallet` and the observer, with its
    /// draws from `seed`, and the server sending the observer the sender at `tier`. The server's
    /// count of ticks starts at `seed`, so runs of different seeds meet a further tier's steps at
    /// different ticks.
    pub fn new(net: &Net, tier: Tier, seed: u64, wallet: Address, clock: Instant) -> Self {
        let draws = seed.wrapping_mul(16);
        let hops = hops(net, seed);
        Self {
            inputs: Link::new(hops.inputs, draws + 1).sized(Input::wire_size),
            down: Link::new(hops.down, draws + 2).sized(|(message, _)| message.encoded_len()),
            resyncs: Link::new(hops.resyncs, draws + 4).sized(pulse::ResyncRequest::encoded_len),
            seed,
            server: Server::new(wallet).at_tier(tier, seed as u32),
            wallet,
            decoder: PulseDecoder::new(PulseParcelGrid::default()),
            clock,
            published: VecDeque::new(),
            sample_times: true,
            #[cfg(test)]
            lose_stops: false,
            #[cfg(test)]
            stops_lost: 0,
            probes_sent: 0,
            requests_wait_a_frame: net.pulse.webtransport,
            held_requests: Vec::new(),
            #[cfg(test)]
            request_lags: Vec::new(),
            #[cfg(test)]
            request_waits: Vec::new(),
        }
    }

    /// This network, its sender sending no sample times, as a client older than them: the server
    /// stamps each state on its arrival, and the jitter of the sender's hop moves the states in
    /// time.
    #[cfg(test)]
    pub fn without_sample_times(self) -> Self {
        Self {
            sample_times: false,
            ..self
        }
    }

    /// Whether the sender sends the time it sampled each input ([`Self::without_sample_times`]).
    #[cfg(test)]
    pub fn sends_sample_times(&self) -> bool {
        self.sample_times
    }

    /// From now on, lose every delta that stops the subject on its way down to the observer, as
    /// an unreliable send the path lost: the server sends nothing after it while the subject
    /// stands.
    #[cfg(test)]
    pub fn lose_stops(&mut self) {
        self.lose_stops = true;
    }

    /// The deltas that stopped the subject and were lost ([`Self::lose_stops`]).
    #[cfg(test)]
    pub fn stops_lost(&self) -> u64 {
        self.stops_lost
    }

    /// The probes sent so far ([`Self::probe`]).
    pub fn probes_sent(&self) -> u64 {
        self.probes_sent
    }

    /// The observer's playback finds the subject silent in motion at `now_ms`, its newest state
    /// at `seq`: one resync request up its hop when the decoder lets the probe go
    /// ([`PulseDecoder::probe_at`]). Whether one went.
    pub fn probe(&mut self, now_ms: f64, seq: u32) -> bool {
        let now = self.instant(now_ms);
        let Some(request) = self.decoder.probe_at(self.wallet, seq, now) else {
            return false;
        };
        self.decoder.probe_sent(request.subject_id, now);
        self.probes_sent += 1;
        self.request(now_ms, now_ms, request);
        true
    }

    /// A request the observer makes on its frame at `now_ms`, from what arrived at `arrival_ms`:
    /// up its hop at once, or on its next frame when its client is the live rig's web client. That
    /// client runs on one thread: the frame that reads a delta makes the request, and the send
    /// goes only once the frame hands the thread back. On the live rig a request leaves 20 to
    /// 25 ms after the delta that made it at the median, and the next frame here is that late.
    fn request(&mut self, now_ms: f64, arrival_ms: f64, request: pulse::ResyncRequest) {
        if self.requests_wait_a_frame {
            self.held_requests.push((arrival_ms, request));
        } else {
            self.send_request(now_ms, arrival_ms, request);
        }
    }

    fn send_request(&mut self, now_ms: f64, _arrival_ms: f64, request: pulse::ResyncRequest) {
        #[cfg(test)]
        self.request_lags.push(now_ms - _arrival_ms);
        self.resyncs
            .send(now_ms, Delivery::ReliableOrdered, request);
    }

    /// Change the network from the next transmission on; sends on their way keep their arrival.
    pub fn set_net(&mut self, net: &Net) {
        let hops = hops(net, self.seed);
        self.requests_wait_a_frame = net.pulse.webtransport;
        self.inputs.set_spec(hops.inputs);
        self.down.set_spec(hops.down);
        self.resyncs.set_spec(hops.resyncs);
    }

    /// The Pulse input the sender sends at `now_ms`, sampled then.
    pub fn send(&mut self, now_ms: f64, state: pulse::PlayerState) {
        let sample_ms = self.sample_times.then(|| sample_ms(now_ms));
        self.inputs.send(
            now_ms,
            Delivery::UnreliableSequenced,
            (now_ms, Input::State(state, sample_ms)),
        );
    }

    /// A scene file the sender registers at `now_ms`, reliable on its Pulse connection, for the
    /// inputs it sends from then on to name by index.
    pub fn register(&mut self, now_ms: f64, registration: pulse::SceneContentRegistration) {
        self.inputs.send(
            now_ms,
            Delivery::ReliableOrdered,
            (now_ms, Input::Registration(registration)),
        );
    }

    /// A Pulse input the sender sends at `now_ms`, lost on its own hop whatever that hop's
    /// conditions: it goes unreliable, so the observer sees an ordinary loss. A teleport, which goes
    /// reliable, is never lost so.
    pub fn lose(&mut self, now_ms: f64) {
        self.inputs.send_lost(now_ms);
    }

    /// A teleport the sender sends at `now_ms`, reliable on its Pulse connection, as the client
    /// sends one when its player is moved at once.
    pub fn teleport(&mut self, now_ms: f64, request: pulse::TeleportRequest) {
        self.inputs.send(
            now_ms,
            Delivery::ReliableOrdered,
            (now_ms, Input::Teleport(request)),
        );
    }

    /// One server tick at `now_ms`: the server takes the inputs and resync requests that arrived,
    /// and sends the observer what changed.
    pub fn tick(&mut self, now_ms: f64) {
        for (at, (sent_ms, input)) in self.inputs.deliver(now_ms) {
            let (published, sent_ms) = match input {
                Input::State(state, sample_ms) => {
                    (self.server.input(at, state, sample_ms), sent_ms)
                }
                Input::Teleport(request) => (self.server.teleport(at, request), sent_ms),
                // publishes the newest state again, which the sender sent when it sent that one
                Input::Registration(registration) => (
                    self.server.register(at, registration),
                    self.published.back().map_or(sent_ms, |(_, sent)| *sent),
                ),
            };
            if let Some(server_secs) = published {
                if self.published.len() == PUBLISHED_KEPT {
                    self.published.pop_front();
                }
                // the whole millisecond its sample time reads, which the server places from
                self.published.push_back((server_secs, sent_ms.round()));
            }
        }
        for (_at, request) in self.resyncs.deliver(now_ms) {
            #[cfg(test)]
            self.request_waits.push(now_ms - _at);
            self.server.resync(request);
        }
        #[cfg(test)]
        let stop = self.lose_stops && self.server.stops();
        for (message, reliable) in self.server.tick() {
            #[cfg(test)]
            if stop && !reliable {
                self.stops_lost += 1;
                continue;
            }
            let delivery = if reliable {
                Delivery::ReliableOrdered
            } else {
                Delivery::UnreliableSequenced
            };
            self.down.send(now_ms, delivery, (message, reliable));
        }
    }

    /// Everything that has reached the observer by `now_ms`, in arrival order, each with its
    /// arrival in milliseconds. The Pulse decoder reads each message at its arrival; the resync
    /// requests it makes go back up at `now_ms`, the observer's frame, or at its next frame's
    /// ([`Self::request`]). Call it once a frame.
    pub fn deliver(&mut self, now_ms: f64) -> Vec<(f64, Arrival)> {
        for (arrival_ms, request) in std::mem::take(&mut self.held_requests) {
            self.send_request(now_ms, arrival_ms, request);
        }
        let mut arrivals = Vec::new();
        for (at_ms, (message, reliable)) in self.down.deliver(now_ms) {
            let at = self.instant(at_ms);
            for event in self.decoder.handle_received(message, at, at, reliable) {
                match event {
                    PulseEvent::Movement {
                        movement,
                        timestamp,
                        teleport,
                        receipt,
                        ..
                    } => arrivals.push((
                        at_ms,
                        Arrival {
                            movement,
                            timestamp,
                            teleport,
                            receipt,
                        },
                    )),
                    // the observer sends what it handles this frame, in time order with the
                    // retries below
                    PulseEvent::Resync(request) => self.request(now_ms, at_ms, request),
                    // the player leaves only when the server disconnects it for 5 s of inputs past
                    // the budget, which this client's sender never makes
                    _ => {}
                }
            }
        }
        for event in self.decoder.retry_resyncs(self.instant(now_ms)) {
            if let PulseEvent::Resync(request) = event {
                self.request(now_ms, now_ms, request);
            }
        }
        arrivals
    }

    /// When the sender sent what the server places at `server_secs`, whole milliseconds at each
    /// state the server took and in proportion between two; before the first or past the last it
    /// remembers, at that one's offset. `None` before the server took any.
    pub fn sent_ms_at(&self, server_secs: f64) -> Option<f64> {
        let after = self
            .published
            .partition_point(|(secs, _)| *secs <= server_secs);
        let at_offset = |(secs, sent_ms): (f64, f64)| sent_ms + (server_secs - secs) * 1000.0;
        match (
            after.checked_sub(1).map(|i| self.published[i]),
            self.published.get(after).copied(),
        ) {
            (Some((secs_a, sent_a)), Some((secs_b, sent_b))) => {
                let share = (server_secs - secs_a) / (secs_b - secs_a);
                Some(sent_a + share * (sent_b - sent_a))
            }
            (Some(one), None) | (None, Some(one)) => Some(at_offset(one)),
            (None, None) => None,
        }
    }

    pub fn stats(&self) -> LoopbackStats {
        LoopbackStats {
            pulse_up: self.inputs.stats(),
            pulse_down: self.down.stats(),
            resyncs_up: self.resyncs.stats(),
        }
    }

    fn instant(&self, ms: f64) -> Instant {
        self.clock + Duration::try_from_secs_f64(ms / 1000.0).unwrap_or_default()
    }
}

/// The sender's clock at `now_ms`, as `PlayerStateInput.sample_ms` carries it: whole
/// milliseconds, modulo 2^16. Rounded as the server's model rounds an arrival ([`Server`]), so a
/// hop of a whole delay takes the same time for every send, as on a real clock.
fn sample_ms(now_ms: f64) -> u32 {
    (now_ms.max(0.0).round() as u64 % (1 << 16)) as u32
}

#[cfg(test)]
mod tests {
    use comms::pulse::PulseSampleKind;

    use super::*;
    use crate::link_cases::net;

    const WALLET: Address = Address::repeat_byte(0xbb);

    /// A Pulse input at `x` metres east of the grid's origin parcel, moving east.
    fn state(x: f32) -> pulse::PlayerState {
        let movement = rfc4::Movement {
            position_x: x,
            position_y: 0.0,
            position_z: 8.0,
            velocity_x: 2.0,
            is_grounded: true,
            ..Default::default()
        };
        comms::pulse::from_movement(&movement, &PulseParcelGrid::default())
            .expect("on the Pulse grid")
    }

    /// Run the loopback for `secs`, sending an input every 100 ms, ticking every 50 ms and
    /// delivering every 10 ms.
    fn run(net: &Net, secs: f64) -> (Loopback, Vec<(f64, Arrival)>) {
        run_on(
            Loopback::new(net, Tier::Near, 1, WALLET, Instant::now()),
            secs,
        )
    }

    /// [`run`] on `loopback`.
    fn run_on(mut loopback: Loopback, secs: f64) -> (Loopback, Vec<(f64, Arrival)>) {
        let mut arrivals = Vec::new();
        let mut t = 0.0;
        while t <= secs * 1000.0 {
            if t % 50.0 == 0.0 {
                loopback.tick(t);
            }
            arrivals.extend(loopback.deliver(t));
            if t % 100.0 == 0.0 {
                loopback.send(t, state((t / 100.0) as f32 * 0.2));
            }
            t += 10.0;
        }
        (loopback, arrivals)
    }

    /// A clip the sender names in its Pulse inputs, by a file it registered, reaches the observer
    /// with its movements: its key first, so the join that names it resolves, and a clip changed
    /// between two ticks as a state of its own, stamped when the sender sampled the change.
    #[test]
    fn a_clip_in_the_pulse_inputs_reaches_the_observer_with_its_movements() {
        let mut loopback = Loopback::new(&net("n0"), Tier::Near, 1, WALLET, Instant::now());
        let playing = |x: f32, clip: u32| pulse::PlayerState {
            scene_animation: Some(pulse::SceneAnimation {
                clip: Some(clip),
                ..Default::default()
            }),
            ..state(x)
        };
        for (index, clip) in [(1, "Walk"), (2, "Run")] {
            loopback.register(
                0.0,
                pulse::SceneContentRegistration {
                    index,
                    scene_hash: "scene".into(),
                    content_hash: clip.into(),
                },
            );
        }
        loopback.send(0.0, playing(0.0, 1));
        loopback.tick(50.0);
        // between two ticks: the clip changes, then the player moves on with it
        loopback.send(60.0, playing(0.2, 2));
        loopback.send(80.0, playing(0.4, 2));
        loopback.tick(100.0);

        let states: Vec<(PulseSampleKind, f64, Option<String>)> = loopback
            .deliver(200.0)
            .into_iter()
            .map(|(_, arrival)| {
                (
                    arrival.receipt.kind,
                    // the state's time on the server's clock, from its start, milliseconds
                    (arrival.timestamp * 1000.0).round() - super::super::server::CLOCK_START_MS,
                    arrival
                        .movement
                        .scene_driven_animation
                        .and_then(|animation| animation.content_hash),
                )
            })
            .collect();
        assert_eq!(
            states,
            [
                (PulseSampleKind::Join, 5.0, Some("Walk".to_owned())),
                (PulseSampleKind::Change, 65.0, Some("Run".to_owned())),
                (PulseSampleKind::Delta, 85.0, None),
            ]
        );
    }

    /// A clip the sender's inputs name before its file's registration reaches the server, with a
    /// sound registered after it, plays once the last of those registrations arrives, as a change
    /// made when the first of those inputs arrived and where the player was then.
    #[test]
    fn a_clip_named_before_its_registration_arrives_keeps_the_time_it_was_named() {
        let mut loopback = Loopback::new(&net("n0"), Tier::Near, 1, WALLET, Instant::now());
        let playing = |x: f32, clip: u32| pulse::PlayerState {
            scene_animation: Some(pulse::SceneAnimation {
                clip: Some(clip),
                ..Default::default()
            }),
            ..state(x)
        };
        let registration = |index, clip: &str| pulse::SceneContentRegistration {
            index,
            scene_hash: "scene".into(),
            content_hash: clip.into(),
        };
        loopback.register(0.0, registration(1, "Walk"));
        loopback.send(0.0, playing(0.0, 1));
        loopback.tick(50.0);
        // the inputs that name the new clip reach the server ahead of its registration, the
        // first with the clip's sound
        let mut with_sound = playing(0.2, 2);
        with_sound.scene_animation.as_mut().unwrap().sounds = vec![3];
        loopback.send(60.0, with_sound);
        loopback.send(80.0, playing(0.4, 2));
        loopback.register(90.0, registration(2, "Run"));
        loopback.register(90.0, registration(3, "Splash"));
        loopback.tick(100.0);

        let states: Vec<(PulseSampleKind, f64, f32, Option<(String, Vec<String>)>)> = loopback
            .deliver(200.0)
            .into_iter()
            .map(|(_, arrival)| {
                (
                    arrival.receipt.kind,
                    (arrival.timestamp * 1000.0).round() - super::super::server::CLOCK_START_MS,
                    (arrival.movement.position_x * 10.0).round() / 10.0,
                    arrival
                        .movement
                        .scene_driven_animation
                        .and_then(|animation| {
                            Some((animation.content_hash?, animation.sound_content_hashes))
                        }),
                )
            })
            .collect();
        assert_eq!(
            states,
            [
                (
                    PulseSampleKind::Join,
                    5.0,
                    0.0,
                    Some(("Walk".to_owned(), Vec::new()))
                ),
                (
                    PulseSampleKind::Change,
                    65.0,
                    0.2,
                    Some(("Run".to_owned(), vec!["Splash".to_owned()]))
                ),
                (PulseSampleKind::Delta, 95.0, 0.4, None),
            ]
        );
    }

    /// A registration that arrives after later inputs publishes the newest of them again: the
    /// state keeps the time that input was sent, so the send times never run backwards.
    #[test]
    fn a_late_registration_keeps_the_send_time_of_the_state_it_publishes_again() {
        let mut loopback = Loopback::new(&net("n0"), Tier::Near, 1, WALLET, Instant::now());
        let playing = |x: f32, clip: u32| pulse::PlayerState {
            scene_animation: Some(pulse::SceneAnimation {
                clip: Some(clip),
                ..Default::default()
            }),
            ..state(x)
        };
        loopback.send(0.0, playing(0.0, 1));
        // the registration is held up its hop past the inputs sent after it
        loopback.set_net(&Net::both("held", LinkSpec::delay(320.0)));
        loopback.register(
            50.0,
            pulse::SceneContentRegistration {
                index: 1,
                scene_hash: "scene".into(),
                content_hash: "Walk".into(),
            },
        );
        loopback.set_net(&net("n0"));
        for sent in 1..=5 {
            let t = f64::from(sent) * 100.0;
            loopback.send(t, playing(sent as f32 * 0.2, 1));
        }
        for tick in 1..=11 {
            loopback.tick(f64::from(tick) * 50.0);
        }
        let sent: Vec<f64> = loopback.published.iter().map(|(_, sent)| *sent).collect();
        assert_eq!(sent, [0.0, 100.0, 200.0, 300.0, 300.0, 400.0, 500.0]);
        let first = loopback.published[0].0;
        let read: Vec<f64> = (0..=500)
            .filter_map(|ms| loopback.sent_ms_at(first + f64::from(ms) / 1000.0))
            .collect();
        assert!(read.windows(2).all(|w| w[0] <= w[1]), "{read:?}");
    }

    /// what the player sends comes back as another player's movement, the first state as a join, the
    /// rest as deltas, after both hops and the wait for the server's tick
    #[test]
    fn what_the_sender_sends_reaches_the_observer_as_a_remote_players() {
        let (loopback, arrivals) = run(&net("n0"), 1.0);
        let movements: Vec<(f64, &PulseReceipt, f32)> = arrivals
            .iter()
            .map(|(at, arrival)| (*at, &arrival.receipt, arrival.movement.position_x))
            .collect();
        assert!(movements.len() >= 8, "{} movements", movements.len());
        assert_eq!(movements[0].1.kind, PulseSampleKind::Join);
        assert!(movements[1..]
            .iter()
            .all(|(_, receipt, _)| receipt.kind == PulseSampleKind::Delta));
        // positions come back in order, quantized to the grid
        assert!(movements.windows(2).all(|w| w[0].2 < w[1].2));
        // the first input, sent at 0, reaches the server at 5 ms, waits for the tick at 50 ms and
        // takes 5 ms more down
        assert_eq!(movements[0].0, 55.0);
        let stats = loopback.stats();
        assert_eq!(stats.pulse_up.sent, 11);
        assert_eq!(stats.resyncs_up.sent, 0);
    }

    /// an impaired path delays what comes back by its delay, and a later change of conditions
    /// applies from the next send on
    #[test]
    fn a_new_net_applies_from_the_next_send() {
        let mut loopback = Loopback::new(&net("clean"), Tier::Near, 1, WALLET, Instant::now());
        loopback.send(0.0, state(0.0));
        loopback.set_net(&Net::both("slow", LinkSpec::delay(100.0)));
        loopback.send(1.0, state(0.2));
        loopback.tick(50.0);
        loopback.tick(150.0);
        let at: Vec<f64> = loopback
            .deliver(10_000.0)
            .into_iter()
            .map(|(at, _)| at)
            .collect();
        // the first input crossed the sender's hop before the change, for the tick at 50 ms, and the
        // observer's after it; the second reached the server at 101 ms, for the tick at 150 ms
        assert_eq!(at, vec![150.0, 250.0]);
    }

    /// Run the loopback for `secs` with seed `seed`, as [`run`] does, and give what reached the
    /// observer as one line a delivery: its arrival, then the movement's sequence, kind, server
    /// tick, position and teleport flag.
    fn deliveries(net: &Net, seed: u64, secs: f64) -> Vec<String> {
        let mut loopback = Loopback::new(net, Tier::Near, seed, WALLET, Instant::now());
        let mut lines = Vec::new();
        let mut t = 0.0;
        while t <= secs * 1000.0 {
            if t % 50.0 == 0.0 {
                loopback.tick(t);
            }
            for (at, arrival) in loopback.deliver(t) {
                lines.push(format!(
                    "{at} m {} {:?} {} {} {}",
                    arrival.receipt.seq,
                    arrival.receipt.kind,
                    arrival.timestamp,
                    arrival.movement.position_x,
                    arrival.teleport
                ));
            }
            if t % 100.0 == 0.0 {
                loopback.send(t, state(((t / 100.0) as f32 * 0.2) % 15.0));
            }
            t += 10.0;
        }
        lines
    }

    /// FNV-1a over the lines, so a snapshot of thousands of deliveries fits in a test.
    fn digest(lines: &[String]) -> u64 {
        lines
            .iter()
            .flat_map(|line| line.bytes().chain(*b"\n"))
            .fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            })
    }

    /// The same seed under the same conditions delivers the same, as recorded: the replication
    /// rig's cells replay through this loopback, so a change to what it draws or delivers would
    /// change every cell's recorded values. A change that means to must record these again.
    #[test]
    fn the_deliveries_of_a_seed_are_as_recorded() {
        let recorded: [(&str, u64, usize, u64); 4] = [
            ("n1", 1, 100, 4822479321643545355),
            ("n2", 7, 82, 14996888661317946014),
            ("n3", 2, 76, 10501710479517279198),
            ("n4", 3, 97, 6677521526431854585),
        ];
        let got = recorded.map(|(case, seed, _, _)| {
            let lines = deliveries(&net(case), seed, 10.0);
            (case, seed, lines.len(), digest(&lines))
        });
        assert_eq!(got, recorded);
    }

    /// a teleport goes up reliable and comes back as the server's teleport, standing at the
    /// new place, and the movements after it as deltas from there; the send time of what the
    /// server took is remembered by its server time
    #[test]
    fn a_teleport_comes_back_as_one() {
        let mut loopback = Loopback::new(&net("n0"), Tier::Near, 1, WALLET, Instant::now());
        let mut arrivals = Vec::new();
        let mut t = 0.0;
        while t <= 1000.0 {
            if t % 50.0 == 0.0 {
                loopback.tick(t);
            }
            arrivals.extend(loopback.deliver(t));
            if t % 100.0 == 0.0 {
                let x = if t < 500.0 { t as f32 / 500.0 } else { 9.0 };
                if t == 500.0 {
                    let parcel = PulseParcelGrid::default()
                        .encode_to_parcel(bevy::math::Vec3::new(9.0, 0.0, 8.0))
                        .unwrap();
                    loopback.teleport(
                        t,
                        pulse::TeleportRequest {
                            parcel_index: parcel.0,
                            position_x: pulse::TeleportRequest::position_x_quantized(parcel.1.x),
                            position_y: pulse::TeleportRequest::position_y_quantized(parcel.1.y),
                            position_z: pulse::TeleportRequest::position_z_quantized(parcel.1.z),
                            realm: String::new(),
                        },
                    );
                }
                loopback.send(t, state(x));
            }
            t += 10.0;
        }
        let movements: Vec<(f64, bool, PulseSampleKind, f32)> = arrivals
            .iter()
            .map(|(at, arrival)| {
                (
                    *at,
                    arrival.teleport,
                    arrival.receipt.kind,
                    arrival.movement.position_x,
                )
            })
            .collect();
        let teleports: Vec<_> = movements[1..].iter().filter(|m| m.1).collect();
        assert_eq!(teleports.len(), 1, "{movements:?}");
        let (at, _, kind, x) = *teleports[0];
        // sent at 500, 5 ms up, the tick at 550 and 5 ms down
        assert_eq!(at, 555.0);
        assert_eq!(kind, PulseSampleKind::Teleport);
        assert!((x - 9.0).abs() < 0.1, "{x}");
        assert!(movements
            .iter()
            .filter(|m| m.0 > at)
            .all(|m| m.2 == PulseSampleKind::Delta));
        // the teleport reached the server at 505 ms, sent at 500
        let server_secs = (super::super::server::CLOCK_START_MS + 505.0) / 1000.0;
        assert_eq!(loopback.sent_ms_at(server_secs), Some(500.0));
    }

    /// A resync request crosses the observer's connection, so the observer's stall holds it.
    #[test]
    fn the_observers_stall_holds_its_resync_requests() {
        let net = net("n4");
        let stall = net.observer_stall.expect("N4 stalls");
        let (stall_start, stall_end) = (stall.at_ms, stall.at_ms + stall.ms);
        let mut loopback = Loopback::new(&net, Tier::Near, 0, WALLET, Instant::now());
        loopback.resyncs.send(
            stall_start + 100.0,
            Delivery::ReliableOrdered,
            pulse::ResyncRequest::default(),
        );
        assert!(loopback.resyncs.deliver(stall_end - 1.0).is_empty());
        let delivered = loopback.resyncs.deliver(f64::INFINITY);
        assert_eq!(delivered.len(), 1);
        assert!(delivered[0].0 >= stall_end, "{}", delivered[0].0);
    }

    /// N9's observer hop is out for 2 s every 10 s: nothing reaches the observer inside an
    /// outage, and the subject's state comes again within a resync of its end. The hop's jitter
    /// reorders the deltas the outage released together, the sequenced channel drops the ones
    /// overtaken, and the decoder asks for the full state across the gap
    #[test]
    fn a_handover_holds_the_observer_every_ten_seconds() {
        let net = net("n9");
        let (_, arrivals) = run(&net, 15.0);
        let at: Vec<f64> = arrivals.iter().map(|(at, _)| *at).collect();
        let hop = net.pulse.one_way_ms + net.pulse.jitter_ms;
        // the release, the request up at the next delivery, the server's next tick, the reply
        // down
        let resync = hop + 10.0 + hop + 50.0 + hop;
        for (start, end) in [(2000.0, 4000.0), (12_000.0, 14_000.0)] {
            assert!(!at.iter().any(|t| (start..end).contains(t)), "{at:?}");
            assert!(at.iter().any(|t| (end..end + resync).contains(t)), "{at:?}");
        }
        assert!(at.iter().any(|t| (5000.0..11_000.0).contains(t)));
    }

    /// A stall of random times holds the way down to the observer where the run's seed places it, and
    /// the sender's connection at times of its own. The live tools' relay
    /// stalls only the way down, so the observer's resync requests go up unstalled
    #[test]
    fn a_connection_stalls_where_the_run_places_it() {
        let [wifi, outage] = ["wifi-spike", "sender-stall-2s"].map(net);
        let stalls = |net: &Net, seed| {
            let mut loopback = Loopback::new(net, Tier::Near, seed, WALLET, Instant::now());
            [
                loopback.down.stalls_before(60_000.0),
                loopback.resyncs.stalls_before(60_000.0),
                loopback.inputs.stalls_before(60_000.0),
            ]
        };
        let [down, resyncs, inputs] = stalls(&wifi, 3);
        assert!(down.len() >= 4, "{down:?}");
        assert!(resyncs.is_empty(), "{resyncs:?}");
        assert!(inputs.is_empty());
        assert_eq!(stalls(&wifi, 3)[0], down);
        assert_ne!(stalls(&wifi, 4)[0], down);
        let [down, _, inputs] = stalls(&outage, 3);
        assert!(down.is_empty());
        assert!(!inputs.is_empty());
        assert_ne!(inputs, stalls(&wifi, 3)[0]);
        // a run of seed 0 places its first stall like any other, not at the very start
        for (net, link) in [(&wifi, 0), (&outage, 2)] {
            assert!(stalls(net, 0)[link][0].0 > 100.0, "{}", net.name);
        }
    }

    /// The self replica's sender stamps each send with its frame's start, the clock the live
    /// trace stamps the sender's frames with, and the loopback adds no send path of its own:
    /// without the hosts every state takes the server time it was sent at. The live rig's browser
    /// send path ([`HostPath::BROWSER`], measured as its arrival less that same frame stamp) is
    /// then the only spread of the sends, not one counted on top of another. It shows where the
    /// server stamps the states on their arrival, for a sender without sample times; one with
    /// them has the server place each state at its sample time, which takes most of it off.
    #[test]
    fn the_browsers_send_path_is_the_only_spread_of_the_sends() {
        use crate::link_sim::HostPath;
        let late = |net: &Net, sample_times: bool| {
            let loopback = Loopback::new(net, Tier::Near, 1, WALLET, Instant::now());
            let loopback = if sample_times {
                loopback
            } else {
                loopback.without_sample_times()
            };
            let (loopback, _) = run_on(loopback, 30.0);
            let mut late: Vec<f64> = loopback
                .published
                .iter()
                .map(|(secs, sent)| secs * 1000.0 - super::super::server::CLOCK_START_MS - sent)
                .collect();
            late.sort_by(f64::total_cmp);
            late
        };
        let at = |late: &[f64], p: f64| late[((late.len() - 1) as f64 * p).round() as usize];
        let bare = late(&net("clean"), false);
        assert!(bare.len() > 250, "{}", bare.len());
        // the server's clock counts whole milliseconds
        assert!(bare.iter().all(|late| late.abs() <= 0.5 + 1e-6), "{bare:?}");
        let hosts = net("clean").with_hosts(true);
        assert_eq!(hosts.sender_hop().host, Some(HostPath::BROWSER));
        let browser = late(&hosts, false);
        let median = at(&browser, 0.5);
        assert!(browser[0] >= -0.5, "{browser:?}");
        assert!(
            (-4.0..-1.5).contains(&(at(&browser, 0.05) - median)),
            "{browser:?}"
        );
        assert!(
            (3.0..7.0).contains(&(at(&browser, 0.95) - median)),
            "{browser:?}"
        );
        let placed = late(&hosts, true);
        assert!(at(&placed, 0.95) - at(&placed, 0.5) < 2.0, "{placed:?}");
    }

    /// With the hosts on, the observer is the live rig's web client, whose requests leave on the
    /// frame after the one that read the delta that made them: under N3 a frame or more after
    /// that delta arrived at the median (the live rig's, 20 to 25 ms). Each reaches the server
    /// past the tick after the one that sent that delta and waits for the next: 35 to 50 ms at
    /// the median (the live server's, 43 to 44 ms). Without the hosts a request leaves on the
    /// frame that read the delta.
    #[test]
    fn the_web_clients_requests_leave_on_its_next_frame() {
        const FRAME: f64 = 1000.0 / 60.0;
        let median = |values: &mut Vec<f64>| {
            values.sort_by(f64::total_cmp);
            values[values.len() / 2]
        };
        let requests = |net: &Net| {
            let mut loopback = Loopback::new(net, Tier::Near, 1, WALLET, Instant::now());
            // the sender's inputs every 60 ms, within the server's budget
            let (mut tick, mut send, mut frame): (f64, f64, f64) = (0.0, 10.0, FRAME);
            while frame < 60_000.0 {
                let now = tick.min(send).min(frame);
                if now == send {
                    loopback.send(now, state((now / 1000.0) as f32 * 2.0));
                    send += 60.0;
                } else if now == tick {
                    loopback.tick(now);
                    tick += 50.0;
                } else {
                    loopback.deliver(now);
                    frame += FRAME;
                }
            }
            assert!(
                loopback.request_lags.len() > 40,
                "{}",
                loopback.request_lags.len()
            );
            (
                median(&mut loopback.request_lags),
                median(&mut loopback.request_waits),
            )
        };
        let (lag, wait) = requests(&net("n3").with_hosts(true));
        assert!(lag >= FRAME, "{lag} ms");
        assert!((35.0..50.0).contains(&wait), "{wait} ms");
        let (lag, _) = requests(&net("n3"));
        assert!(lag < FRAME, "{lag} ms");
    }

    /// The live tools' relay impairs only the way down to the observer: under a case they play,
    /// each resync request reaches the server when the observer sends it, past the downlink's
    /// delay, burst losses and stalls. Under the rig's own conditions it still crosses a hop of
    /// the downlink's.
    #[test]
    fn a_resync_request_crosses_the_observers_uplink_not_its_downlink() {
        let requests = |loopback: &mut Loopback, at: &[f64]| {
            for at in at {
                loopback.resyncs.send(
                    *at,
                    Delivery::ReliableOrdered,
                    pulse::ResyncRequest::default(),
                );
            }
            loopback.resyncs.deliver(f64::INFINITY)
        };
        let sent: Vec<f64> = (0..2000).map(|i| i as f64 * 50.0).collect();
        let mut burst = Loopback::new(&net("dl-burst"), Tier::Near, 1, WALLET, Instant::now());
        let arrived: Vec<f64> = requests(&mut burst, &sent)
            .into_iter()
            .map(|(at, _)| at)
            .collect();
        assert_eq!(arrived, sent);
        assert_eq!(burst.stats().resyncs_up.retransmits, 0);
        // a request inside one of the observer's stalls goes up at once
        let mut wifi = Loopback::new(&net("wifi-spike"), Tier::Near, 3, WALLET, Instant::now());
        let (start, end) = wifi.down.stalls_before(60_000.0)[0];
        let inside = (start + end) / 2.0;
        assert_eq!(requests(&mut wifi, &[inside])[0].0, inside);
        // the rig's own burst conditions delay and lose them as they do the deltas
        let mut n2 = Loopback::new(&net("n2"), Tier::Near, 1, WALLET, Instant::now());
        let arrived = requests(&mut n2, &sent);
        assert!(arrived.iter().zip(&sent).all(|((at, _), sent)| *at > *sent));
        assert!(n2.stats().resyncs_up.retransmits > 0);
        // one of the rig's own cases played under the live rig's hosts, as a live session plays
        // it: past the downlink's delay and losses too, only the observer's browser between
        let mut n3 = Loopback::new(&net("n3"), Tier::Near, 1, WALLET, Instant::now());
        requests(&mut n3, &sent);
        assert!(n3.stats().resyncs_up.retransmits > 0);
        let live = net("n3").with_hosts(true);
        let mut n3 = Loopback::new(&live, Tier::Near, 1, WALLET, Instant::now());
        let mut late: Vec<f64> = requests(&mut n3, &sent)
            .iter()
            .zip(&sent)
            .map(|((at, _), sent)| at - sent)
            .collect();
        late.sort_by(f64::total_cmp);
        assert_eq!(n3.stats().resyncs_up.retransmits, 0);
        assert!(
            late[late.len() / 2] < net("n3").pulse.one_way_ms,
            "{late:?}"
        );
    }
}
