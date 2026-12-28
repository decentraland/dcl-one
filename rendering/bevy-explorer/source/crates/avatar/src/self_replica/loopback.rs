//! The network between a sending client and an observing one, as both the replication rig and the
//! self replica run it: the sender's Pulse inputs, each with the time the sender sampled it on its
//! own clock, cross its hop of the Pulse path to a model of the Pulse server ([`Server`]), which
//! places each state at that time and whose ticks cross the observer's hop to the Pulse decoder;
//! its scene-driven animation packets cross both hops of the LiveKit path; the observer's resync
//! requests go back up its own hop. Each hop is a [`Link`] of the [`Net`]'s conditions. What comes
//! out is what the observer's transports hand on ([`Arrival`]), each with its arrival time.
//!
//! The caller drives the clock: [`Loopback::send`] at each sent frame (and [`Loopback::teleport`]
//! at each teleport), [`Loopback::tick`] at each server tick and [`Loopback::deliver`] at each
//! observer frame, all in time order. Times are milliseconds on the caller's clock;
//! [`Loopback::new`]'s `clock` is the instant that clock reads zero at, from which the decoder's
//! receipts are stamped. The observer's frames are its clock too, the clock its playback reads: a
//! web observer takes a Pulse message in a frame or two after it arrived, and stamps its receipt
//! [`WEB_RECEIPT_LEAD_MS`] past its frame's clock ([`Loopback::deliver`]).

use std::{collections::VecDeque, time::Duration};

use alloy_core::primitives::Address;
use bevy::platform::time::Instant;
use comms::{
    link_sim::{Delivery, Link, LinkSpec, LinkStats, Net, Stall},
    pulse::{
        PulseDecoder, PulseEvent, PulseParcelGrid, PulseReceipt, DATAGRAM_HEADER_SIZE,
        STREAM_HEADER_SIZE,
    },
};
use dcl_component::proto_components::{kernel::comms::rfc4, pulse};
use prost::Message as _;

use super::server::{InputBudget, Server, Tier};

/// What reaches the observer's avatar from the network. The transports have done their own
/// decoding (the Pulse decoder has rebuilt the state from its deltas); nothing of the avatar's
/// receive path has run.
#[derive(Debug, Clone)]
pub enum Arrival {
    /// A movement state of the source, as the Pulse decoder hands it on: `timestamp` is the server
    /// tick in seconds, and `teleport` marks a discontinuity. Its arrival is the receipt's.
    Movement {
        movement: Box<rfc4::Movement>,
        timestamp: f64,
        teleport: bool,
        /// How and when the decoder took the state in: its kind, sequence, clock epoch and the
        /// instant it was read.
        receipt: PulseReceipt,
    },
    /// A scene-driven animation packet of the source, as LiveKit delivers it.
    SceneAnim(rfc4::SceneDrivenAnimation),
    /// The server said the source left the observer's sight: the client shows it no more until it
    /// joins again.
    Left,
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
    pub livekit_up: LinkStats,
    pub livekit_down: LinkStats,
}

/// The conditions of each link of a loopback ([`hops`]).
struct Hops {
    inputs: LinkSpec,
    down: LinkSpec,
    resyncs: LinkSpec,
    livekit_up: LinkSpec,
    livekit_down: LinkSpec,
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
    let observer = |spec: LinkSpec| LinkSpec {
        stall: placed(net.observer_stall, 2),
        ..spec
    };
    let sender = net.sender_hop();
    let observer_up = net.observer_up.map_or_else(
        || observer(net.pulse),
        |up| LinkSpec {
            stall: placed(up.stall, 2),
            ..up
        },
    );
    Hops {
        inputs: LinkSpec {
            stall: placed(sender.stall, 1),
            ..sender
        },
        down: observer(net.pulse),
        resyncs: LinkSpec {
            host: sender.host,
            ..observer_up
        },
        livekit_up: net.livekit,
        livekit_down: observer(net.livekit),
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

/// The bytes by which QUIC's frame of a stream, which names its offset and its length, outgrows
/// the frame of a datagram that [`comms::link_sim::WIRE_OVERHEAD_BYTES`] counts.
const STREAM_FRAME_EXTRA: usize = 4;

impl Input {
    /// The bytes the input takes in its datagram or stream, ahead of the wire's own: the whole
    /// `ClientMessage` a client encodes and the header it goes behind.
    fn wire_size((_, input): &(f64, Input)) -> usize {
        use pulse::client_message::Message;
        let (header, message) = match input {
            Input::State(state, sample_ms) => (
                DATAGRAM_HEADER_SIZE,
                Message::Input(pulse::PlayerStateInput {
                    state: Some(state.clone()),
                    sample_ms: *sample_ms,
                }),
            ),
            Input::Teleport(request) => (
                STREAM_HEADER_SIZE + STREAM_FRAME_EXTRA,
                Message::Teleport(request.clone()),
            ),
            Input::Registration(registration) => (
                STREAM_HEADER_SIZE + STREAM_FRAME_EXTRA,
                Message::SceneContent(registration.clone()),
            ),
        };
        let message = pulse::ClientMessage {
            message: Some(message),
        };
        header + message.encoded_len()
    }
}

/// How many of the server's newest states [`Loopback::sent_ms_at`] remembers the send time of:
/// tens of seconds of a moving sender's, far more than a playback delay.
const PUBLISHED_KEPT: usize = 1024;

/// How far past its frame's clock a web observer stamps the receipts it reads on that frame,
/// milliseconds, at most the frame's length. The playback reads the engine's real clock, which
/// on the web client is the instant the previous frame finished rendering; the transport stamps
/// each datagram with the instant it reads it, after the wait for the next frame. On the live
/// rig's headless web client at 60 frames a second the receipt of a state led the playback's
/// clock by 10.0, 11.9 and 17.3 ms at the 10th, 50th and 90th percentiles on the frame that first
/// showed it (1916 states of five unimpaired sessions; the same under Wi-Fi stalls).
const WEB_RECEIPT_LEAD_MS: f64 = 12.0;

/// What reaches the observer on one of its connections.
enum Delivered {
    /// A Pulse message, whether it went reliably and when it arrived, milliseconds.
    Pulse(pulse::ServerMessage, bool, f64),
    LiveKit(rfc4::SceneDrivenAnimation),
}

pub struct Loopback {
    /// The sender's inputs, each with the time it was sent.
    inputs: Link<(f64, Input)>,
    /// The server's messages on the observer's connection, whose channels share its losses, each
    /// with whether it goes reliably.
    down: Link<(pulse::ServerMessage, bool)>,
    /// The observer's resync requests, back up that same connection.
    resyncs: Link<pulse::ResyncRequest>,
    livekit_up: Link<rfc4::SceneDrivenAnimation>,
    livekit_down: Link<rfc4::SceneDrivenAnimation>,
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
    /// How far east of the sender's first state the observer stands, until the server places it
    /// there ([`Self::observe_east`]).
    observer_east: Option<f32>,
    /// The observer is the live rig's web client, its Pulse connection WebTransport
    /// ([`Net::with_hosts`]): it takes a Pulse message in a frame or two after it arrived, and the
    /// requests its playback makes on a frame leave on its next ([`Self::deliver`]).
    web_observer: bool,
    /// The Pulse messages that reached the observer and it has not taken in, in arrival order,
    /// each with whether it went reliably and its arrival, milliseconds.
    unread: Vec<(pulse::ServerMessage, bool, f64)>,
    /// The observer's last frame, milliseconds.
    last_frame_ms: Option<f64>,
    /// The latest instant a web observer read its Pulse messages at, milliseconds: a short frame
    /// after a long one reads no earlier.
    last_read_ms: f64,
    /// The latest send up the observer's hop, milliseconds: sends go in time order.
    requests_sent_ms: f64,
    /// The requests made on the observer's last frame, each with the arrival that made it,
    /// milliseconds, when they wait a frame.
    held_requests: Vec<(f64, pulse::ResyncRequest)>,
    /// How long after the arrival that made it each request left, milliseconds.
    #[cfg(test)]
    request_lags: Vec<f64>,
    /// How long after its arrival the decoder stamped each Pulse message's receipt, milliseconds.
    #[cfg(test)]
    receipt_lags: Vec<f64>,
    /// How far past the frame that read it the decoder stamped each Pulse message's receipt,
    /// milliseconds.
    #[cfg(test)]
    receipt_leads: Vec<f64>,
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
            livekit_up: Link::new(hops.livekit_up, draws + 5)
                .sized(rfc4::SceneDrivenAnimation::encoded_len),
            livekit_down: Link::new(hops.livekit_down, (draws + 5) ^ 0x5555)
                .sized(rfc4::SceneDrivenAnimation::encoded_len),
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
            observer_east: None,
            web_observer: net.pulse.webtransport,
            unread: Vec::new(),
            last_frame_ms: None,
            last_read_ms: f64::NEG_INFINITY,
            requests_sent_ms: f64::NEG_INFINITY,
            held_requests: Vec::new(),
            #[cfg(test)]
            request_lags: Vec::new(),
            #[cfg(test)]
            receipt_lags: Vec::new(),
            #[cfg(test)]
            receipt_leads: Vec::new(),
            #[cfg(test)]
            request_waits: Vec::new(),
        }
    }

    /// This network, its server holding the sender's inputs to `budget`.
    pub fn with_input_budget(self, budget: InputBudget) -> Self {
        Self {
            server: self.server.with_input_budget(budget),
            ..self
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

    /// Place the observer `east` metres east of the sender's first state, on the server's ground,
    /// once the server has that state: from then on the server picks the tier by their distance
    /// ([`Server::observe_from`]). `None` keeps the tier the network was made with.
    pub fn observe_east(&mut self, east: Option<f32>) {
        self.observer_east = east;
    }

    /// The tier the server sends the observer the sender at now, `None` while it is out of the
    /// observer's sight ([`Server::tier_now`]).
    pub fn tier_now(&self) -> Option<Tier> {
        self.server.tier_now()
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

    /// A request the observer's playback or the decoder's retries make on its frame at `now_ms`,
    /// from what arrived at `arrival_ms`: up its hop at once, or on its next frame when its client
    /// is the live rig's web client. That client runs on one thread, so the send goes only once
    /// the frame hands the thread back.
    fn request(&mut self, now_ms: f64, arrival_ms: f64, request: pulse::ResyncRequest) {
        if self.web_observer {
            self.held_requests.push((arrival_ms, request));
        } else {
            self.send_request(now_ms, arrival_ms, request);
        }
    }

    /// A request up the observer's hop at `now_ms`, or after the one before it when that left
    /// later: a web observer's decoder sends past its frame's clock ([`Self::deliver`]).
    fn send_request(&mut self, now_ms: f64, _arrival_ms: f64, request: pulse::ResyncRequest) {
        let now_ms = now_ms.max(self.requests_sent_ms);
        self.requests_sent_ms = now_ms;
        #[cfg(test)]
        self.request_lags.push(now_ms - _arrival_ms);
        self.resyncs
            .send(now_ms, Delivery::ReliableOrdered, request);
    }

    /// Take the loss shares of `net`, the network in force with other losses, from the next
    /// transmission on. The queues and the order of the links carry over.
    pub fn set_loss(&mut self, net: &Net) {
        let hops = hops(net, self.seed);
        self.inputs.set_loss(hops.inputs.loss);
        self.down.set_loss(hops.down.loss);
        self.resyncs.set_loss(hops.resyncs.loss);
        self.livekit_up.set_loss(hops.livekit_up.loss);
        self.livekit_down.set_loss(hops.livekit_down.loss);
    }

    /// Change the network from the next transmission on; sends on their way keep their arrival.
    pub fn set_net(&mut self, net: &Net) {
        let hops = hops(net, self.seed);
        self.web_observer = net.pulse.webtransport;
        self.inputs.set_spec(hops.inputs);
        self.down.set_spec(hops.down);
        self.resyncs.set_spec(hops.resyncs);
        self.livekit_up.set_spec(hops.livekit_up);
        self.livekit_down.set_spec(hops.livekit_down);
    }

    /// What the sender sends at `now_ms`: its Pulse input (`None` off the Pulse grid, where the
    /// sender drops it), sampled then, and its scene-driven animation packet, if any.
    pub fn send(
        &mut self,
        now_ms: f64,
        state: Option<pulse::PlayerState>,
        anim: Option<rfc4::SceneDrivenAnimation>,
    ) {
        if let Some(state) = state {
            let sample_ms = self.sample_times.then(|| sample_ms(now_ms));
            self.inputs.send(
                now_ms,
                Delivery::UnreliableSequenced,
                (now_ms, Input::State(state, sample_ms)),
            );
        }
        if let Some(anim) = anim {
            self.livekit_up.send(now_ms, Delivery::Unreliable, anim);
        }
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

    /// What the sender sends at `now_ms`, lost on the sender's own hop whatever that hop's
    /// conditions: its Pulse input when it has one (`state`) and its scene-driven animation packet
    /// when it has one (`anim`). Both go unreliable, so the observer sees an ordinary loss; a
    /// teleport, which goes reliable, is never lost so.
    pub fn lose(&mut self, now_ms: f64, state: bool, anim: bool) {
        if state {
            self.inputs.send_lost(now_ms);
        }
        if anim {
            self.livekit_up.send_lost(now_ms);
        }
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
        if let Some(east) = self.observer_east {
            if let Some(first) = self.server.subject_ground() {
                self.server
                    .observe_from(Some(first + bevy::math::Vec2::X * east));
                self.observer_east = None;
            }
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

    /// Everything the observer takes in on its frame at `now_ms`, in the order it does, each with
    /// its arrival in milliseconds: a Pulse movement's is its receipt. Call it once a frame.
    ///
    /// A native observer's transport stamps each Pulse message as it reads it off the socket, so
    /// the decoder reads each at its arrival. A web observer ([`Net::with_hosts`]) reads on this
    /// frame, [`WEB_RECEIPT_LEAD_MS`] past its clock (at most a frame), what arrived by its last
    /// frame's read, and stamps it then: its engine runs its frames back to back on one thread,
    /// whose event loop reads the browser's datagrams about once a frame. On the live rig its
    /// receipts come 19, 26 and 35 ms after the relay released the datagram at the 10th, 50th and
    /// 90th percentiles, and never sooner than 17.7 ms (2016 states of five unimpaired sessions at
    /// 60 frames a second; 19, 27 and 39 ms under Wi-Fi stalls): 1 to 2 frames, 1.5 at the
    /// median, as here. A resync request the decoder makes of what it reads goes up at once, 1 to
    /// 2 frames after the delta that made it arrived, as the live rig's leave 20 to 25 ms after it
    /// at the median; one the playback makes, or a retry, goes on the next frame
    /// ([`Self::request`]).
    pub fn deliver(&mut self, now_ms: f64) -> Vec<(f64, Arrival)> {
        let web = self.web_observer;
        // when the observer reads this frame, and the arrivals it reads
        let (read_ms, read_by_ms) = if !web {
            (now_ms, f64::INFINITY)
        } else if let Some(last_ms) = self.last_frame_ms {
            let lead_ms = WEB_RECEIPT_LEAD_MS.min(now_ms - last_ms);
            self.last_read_ms = self.last_read_ms.max(now_ms + lead_ms);
            (self.last_read_ms, last_ms + lead_ms)
        } else {
            (now_ms, f64::NEG_INFINITY)
        };
        self.last_frame_ms = Some(now_ms);
        for (arrival_ms, request) in std::mem::take(&mut self.held_requests) {
            self.send_request(now_ms, arrival_ms, request);
        }
        // the relay forwards each send as it arrives
        for (at, anim) in self.livekit_up.deliver(now_ms) {
            self.livekit_down.send(at, Delivery::Unreliable, anim);
        }
        self.unread.extend(
            self.down
                .deliver(now_ms)
                .into_iter()
                .map(|(at, (message, reliable))| (message, reliable, at)),
        );
        let read = self.unread.partition_point(|(_, _, at)| *at <= read_by_ms);
        let mut arrived: Vec<(f64, Delivered)> = self
            .unread
            .drain(..read)
            .map(|(message, reliable, at)| {
                let stamp_ms = if web { read_ms } else { at };
                (stamp_ms, Delivered::Pulse(message, reliable, at))
            })
            .collect();
        arrived.extend(
            self.livekit_down
                .deliver(now_ms)
                .into_iter()
                .map(|(at, anim)| (at, Delivered::LiveKit(anim))),
        );
        // stable: what a web observer takes in at once keeps its order of arrival
        arrived.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut arrivals = Vec::with_capacity(arrived.len());
        for (at_ms, delivered) in arrived {
            let (message, reliable, arrived_ms) = match delivered {
                Delivered::LiveKit(anim) => {
                    arrivals.push((at_ms, Arrival::SceneAnim(anim)));
                    continue;
                }
                Delivered::Pulse(message, reliable, arrived_ms) => (message, reliable, arrived_ms),
            };
            #[cfg(test)]
            self.receipt_lags.push(at_ms - arrived_ms);
            #[cfg(test)]
            self.receipt_leads.push(at_ms - now_ms);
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
                        Arrival::Movement {
                            movement,
                            timestamp,
                            teleport,
                            receipt,
                        },
                    )),
                    // the observer sends what it handles this frame at once, as it reads it, in
                    // time order with the retries below
                    PulseEvent::Resync(request) => self.send_request(read_ms, arrived_ms, request),
                    PulseEvent::Left { .. } => arrivals.push((at_ms, Arrival::Left)),
                    _ => {}
                }
            }
        }
        for event in self.decoder.retry_resyncs(self.instant(read_ms)) {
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
            livekit_up: self.livekit_up.stats(),
            livekit_down: self.livekit_down.stats(),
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
    use comms::{link_sim::WIRE_OVERHEAD_BYTES, pulse::PulseSampleKind};

    use super::*;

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

    fn anim(sequence: u32) -> rfc4::SceneDrivenAnimation {
        rfc4::SceneDrivenAnimation {
            scene_hash: Some("scene".into()),
            content_hash: Some("Walk".into()),
            speed: Some(1.0),
            origin_address: Some(format!("{WALLET:#x}")),
            sequence: Some(sequence),
            ..Default::default()
        }
    }

    /// An input weighs what a client puts into its packet: the whole message with its wrappers,
    /// four bytes over a state and its sample time and two over a registration, behind the header
    /// of its datagram or of its stream.
    #[test]
    fn an_input_weighs_its_whole_message_and_header() {
        let state = state(1.0);
        let sample_ms = 40_000;
        let sampled = 1 + prost::encoding::encoded_len_varint(u64::from(sample_ms));
        let bare = state.encoded_len() + sampled;
        let input = Input::State(state, Some(sample_ms));
        assert_eq!(
            Input::wire_size(&(0.0, input)),
            bare + 4 + DATAGRAM_HEADER_SIZE
        );
        let registration = pulse::SceneContentRegistration {
            index: 1,
            scene_hash: "s".repeat(59),
            content_hash: "c".repeat(59),
        };
        let bare = registration.encoded_len();
        assert_eq!(bare, 124, "as long as a live client's");
        let input = Input::Registration(registration);
        let weight = Input::wire_size(&(0.0, input));
        assert_eq!(weight, bare + 2 + STREAM_HEADER_SIZE + 4);
        // the UDP datagrams of the headed sessions' registrations, in every packet log
        assert_eq!(weight + WIRE_OVERHEAD_BYTES - 28, 160);
    }

    /// Run the loopback for `secs`, sending an input every 100 ms and an animation packet with the
    /// first one, ticking every 50 ms and delivering every 10 ms.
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
                let sent = t / 100.0;
                loopback.send(
                    t,
                    Some(state(sent as f32 * 0.2)),
                    (sent == 0.0).then(|| anim(1)),
                );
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
        let mut loopback = Loopback::new(&Net::N0, Tier::Near, 1, WALLET, Instant::now());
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
        loopback.send(0.0, Some(playing(0.0, 1)), None);
        loopback.tick(50.0);
        // between two ticks: the clip changes, then the player moves on with it
        loopback.send(60.0, Some(playing(0.2, 2)), None);
        loopback.send(80.0, Some(playing(0.4, 2)), None);
        loopback.tick(100.0);

        let states: Vec<(PulseSampleKind, f64, Option<String>)> = loopback
            .deliver(200.0)
            .into_iter()
            .filter_map(|(_, arrival)| match arrival {
                Arrival::Movement {
                    movement,
                    timestamp,
                    receipt,
                    ..
                } => Some((
                    receipt.kind,
                    // the state's time on the server's clock, from its start, milliseconds
                    (timestamp * 1000.0).round() - super::super::server::CLOCK_START_MS,
                    movement
                        .scene_driven_animation
                        .and_then(|animation| animation.content_hash),
                )),
                Arrival::SceneAnim(_) | Arrival::Left => None,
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
        let mut loopback = Loopback::new(&Net::N0, Tier::Near, 1, WALLET, Instant::now());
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
        loopback.send(0.0, Some(playing(0.0, 1)), None);
        loopback.tick(50.0);
        // the inputs that name the new clip reach the server ahead of its registration, the
        // first with the clip's sound
        let mut with_sound = playing(0.2, 2);
        with_sound.scene_animation.as_mut().unwrap().sounds = vec![3];
        loopback.send(60.0, Some(with_sound), None);
        loopback.send(80.0, Some(playing(0.4, 2)), None);
        loopback.register(90.0, registration(2, "Run"));
        loopback.register(90.0, registration(3, "Splash"));
        loopback.tick(100.0);

        let states: Vec<(PulseSampleKind, f64, f32, Option<(String, Vec<String>)>)> = loopback
            .deliver(200.0)
            .into_iter()
            .filter_map(|(_, arrival)| match arrival {
                Arrival::Movement {
                    movement,
                    timestamp,
                    receipt,
                    ..
                } => Some((
                    receipt.kind,
                    (timestamp * 1000.0).round() - super::super::server::CLOCK_START_MS,
                    (movement.position_x * 10.0).round() / 10.0,
                    movement.scene_driven_animation.and_then(|animation| {
                        Some((animation.content_hash?, animation.sound_content_hashes))
                    }),
                )),
                Arrival::SceneAnim(_) | Arrival::Left => None,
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
        let mut loopback = Loopback::new(&Net::N0, Tier::Near, 1, WALLET, Instant::now());
        let playing = |x: f32, clip: u32| pulse::PlayerState {
            scene_animation: Some(pulse::SceneAnimation {
                clip: Some(clip),
                ..Default::default()
            }),
            ..state(x)
        };
        loopback.send(0.0, Some(playing(0.0, 1)), None);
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
        loopback.set_net(&Net::N0);
        for sent in 1..=5 {
            let t = f64::from(sent) * 100.0;
            loopback.send(t, Some(playing(sent as f32 * 0.2, 1)), None);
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

    /// what the player sends comes back as another player's movement and animation, the first
    /// state as a join, the rest as deltas, after both hops and the wait for the server's tick
    #[test]
    fn what_the_sender_sends_reaches_the_observer_as_a_remote_players() {
        let (loopback, arrivals) = run(&Net::N0, 1.0);
        let movements: Vec<(f64, &PulseReceipt, f32)> = arrivals
            .iter()
            .filter_map(|(at, arrival)| match arrival {
                Arrival::Movement {
                    receipt, movement, ..
                } => Some((*at, receipt, movement.position_x)),
                _ => None,
            })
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
        let anims: Vec<f64> = arrivals
            .iter()
            .filter_map(|(at, arrival)| matches!(arrival, Arrival::SceneAnim(_)).then_some(*at))
            .collect();
        assert_eq!(anims, vec![10.0]);
        let stats = loopback.stats();
        assert_eq!(stats.pulse_up.sent, 11);
        assert_eq!(stats.livekit_down.delivered, 1);
        assert_eq!(stats.resyncs_up.sent, 0);
    }

    /// an impaired path delays what comes back by its delay, and a later change of conditions
    /// applies from the next send on
    #[test]
    fn a_new_net_applies_from_the_next_send() {
        let mut loopback = Loopback::new(&Net::CLEAN, Tier::Near, 1, WALLET, Instant::now());
        loopback.send(0.0, None, Some(anim(1)));
        loopback.set_net(&Net::both("slow", LinkSpec::delay(100.0)));
        loopback.send(1.0, None, Some(anim(2)));
        let at: Vec<f64> = loopback
            .deliver(10_000.0)
            .into_iter()
            .map(|(at, _)| at)
            .collect();
        // the first packet crossed the sender's hop before the change and the observer's after it;
        // the second crossed both slow hops
        assert_eq!(at, vec![100.0, 201.0]);
    }

    /// each link runs under the conditions of its own hop: as the loopback starts, after a change
    /// of network, and after a change of its losses
    #[test]
    fn each_link_takes_the_conditions_of_its_hop() {
        let net = |ms: f64, loss: f64| {
            let hop = |ms: f64| LinkSpec {
                loss,
                ..LinkSpec::delay(ms)
            };
            Net {
                sender_pulse: Some(hop(ms + 1.0)),
                observer_up: Some(hop(ms + 2.0)),
                livekit: hop(ms + 3.0),
                observer_stall: Some(Stall::once(ms, 2.0 * ms)),
                ..Net::both("apart", hop(ms))
            }
        };
        let check = |loopback: &Loopback, net: &Net| {
            let hops = hops(net, 7);
            assert_eq!(*loopback.inputs.spec(), hops.inputs);
            assert_eq!(*loopback.down.spec(), hops.down);
            assert_eq!(*loopback.resyncs.spec(), hops.resyncs);
            assert_eq!(*loopback.livekit_up.spec(), hops.livekit_up);
            assert_eq!(*loopback.livekit_down.spec(), hops.livekit_down);
        };
        let first = net(10.0, 0.1);
        let mut loopback = Loopback::new(&first, Tier::Near, 7, WALLET, Instant::now());
        check(&loopback, &first);
        loopback.set_net(&net(50.0, 0.2));
        check(&loopback, &net(50.0, 0.2));
        loopback.set_loss(&net(50.0, 0.0));
        check(&loopback, &net(50.0, 0.0));
    }

    /// Run the loopback for `secs` with seed `seed`, as [`run`] does, and give what reached the
    /// observer as one line a delivery: its arrival, then the movement's sequence, kind, server
    /// tick, position and teleport flag, or the animation packet's sequence.
    fn deliveries(net: &Net, seed: u64, secs: f64) -> Vec<String> {
        let mut loopback = Loopback::new(net, Tier::Near, seed, WALLET, Instant::now());
        let mut lines = Vec::new();
        let mut t = 0.0;
        while t <= secs * 1000.0 {
            if t % 50.0 == 0.0 {
                loopback.tick(t);
            }
            for (at, arrival) in loopback.deliver(t) {
                lines.push(match arrival {
                    Arrival::Movement {
                        movement,
                        timestamp,
                        teleport,
                        receipt,
                    } => format!(
                        "{at} m {} {:?} {timestamp} {} {teleport}",
                        receipt.seq, receipt.kind, movement.position_x
                    ),
                    Arrival::SceneAnim(anim) => format!("{at} a {}", anim.sequence()),
                    Arrival::Left => format!("{at} l"),
                });
            }
            if t % 100.0 == 0.0 {
                let sent = t / 100.0;
                loopback.send(
                    t,
                    Some(state((sent as f32 * 0.2) % 15.0)),
                    Some(anim(sent as u32 + 1)),
                );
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
        let recorded: [(&Net, u64, usize, u64); 4] = [
            (&Net::N1, 1, 200, 11749385240553297327),
            (&Net::N2, 7, 181, 13730228156752899575),
            (&Net::N3, 2, 153, 15908799120732407616),
            (&Net::N4, 3, 197, 8075757470464379001),
        ];
        let mut got = Vec::new();
        for (net, seed, _, _) in recorded {
            let lines = deliveries(net, seed, 10.0);
            got.push((net.name, seed, lines.len(), digest(&lines)));
        }
        let expected: Vec<_> = recorded
            .iter()
            .map(|(net, seed, len, digest)| (net.name, *seed, *len, *digest))
            .collect();
        assert_eq!(got, expected);
    }

    /// a teleport goes up reliable and comes back as the server's teleport, standing at the
    /// new place, and the movements after it as deltas from there; the send time of what the
    /// server took is remembered by its server time
    #[test]
    fn a_teleport_comes_back_as_one() {
        let mut loopback = Loopback::new(&Net::N0, Tier::Near, 1, WALLET, Instant::now());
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
                loopback.send(t, Some(state(x)), None);
            }
            t += 10.0;
        }
        let movements: Vec<(f64, bool, PulseSampleKind, f32)> = arrivals
            .iter()
            .filter_map(|(at, arrival)| match arrival {
                Arrival::Movement {
                    movement,
                    teleport,
                    receipt,
                    ..
                } => Some((*at, *teleport, receipt.kind, movement.position_x)),
                _ => None,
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
        let net = Net::N4;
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
        let net = Net::N9;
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

    /// The stalls of a hop of `spec` in its first minute, as (start, end): when a path with
    /// nothing else on it holds a send made each millisecond.
    fn stalls_in_a_minute(spec: LinkSpec) -> Vec<(f64, f64)> {
        let mut link = Link::new(
            LinkSpec {
                stall: spec.stall,
                ..LinkSpec::delay(0.0)
            },
            0,
        );
        for sent in (0..60_000).map(f64::from) {
            link.send(sent, Delivery::Unreliable, sent);
        }
        let mut stalls: Vec<(f64, f64)> = link
            .deliver(f64::INFINITY)
            .into_iter()
            .filter(|(arrival, sent)| arrival > sent)
            .map(|(end, start)| (start, end))
            .collect();
        stalls.dedup_by_key(|(_, end)| *end);
        stalls
    }

    /// A stall of random times holds the links down to the observer at the same times, placed by
    /// the run's seed, and the sender's connection at times of its own. The live tools' relay
    /// stalls only the way down, so the observer's resync requests go up unstalled
    #[test]
    fn the_links_of_a_connection_stall_together_where_the_run_places_them() {
        let wifi = crate::link_cases::find("wifi-spike")
            .unwrap()
            .net()
            .unwrap();
        let outage = crate::link_cases::find("sender-stall-2s")
            .unwrap()
            .net()
            .unwrap();
        let stalls = |net: &Net, seed| {
            let hops = hops(net, seed);
            [hops.down, hops.resyncs, hops.livekit_down, hops.inputs].map(stalls_in_a_minute)
        };
        let [down, resyncs, livekit, inputs] = stalls(&wifi, 3);
        assert!(down.len() >= 4, "{down:?}");
        assert!(resyncs.is_empty(), "{resyncs:?}");
        assert_eq!(down, livekit);
        assert!(inputs.is_empty());
        assert_eq!(stalls(&wifi, 3)[0], down);
        assert_ne!(stalls(&wifi, 4)[0], down);
        let [down, _, _, inputs] = stalls(&outage, 3);
        assert!(down.is_empty());
        assert!(!inputs.is_empty());
        assert_ne!(inputs, stalls(&wifi, 3)[0]);
        // a run of seed 0 places its first stall like any other, not at the very start
        for (net, link) in [(&wifi, 0), (&outage, 3)] {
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
        use comms::link_sim::HostPath;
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
        let bare = late(&Net::CLEAN, false);
        assert!(bare.len() > 250, "{}", bare.len());
        // the server's clock counts whole milliseconds
        assert!(bare.iter().all(|late| late.abs() <= 0.5 + 1e-6), "{bare:?}");
        let hosts = Net::CLEAN.with_hosts(true);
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

    /// Run the loopback for `secs` with the observer's frames `frame_ms` apart, the sender's
    /// inputs every 60 ms (within the server's budget) and the server's ticks every 50 ms.
    fn run_frames(net: &Net, secs: f64, frame_ms: f64) -> Loopback {
        run_frame_times(net, secs, std::iter::repeat(frame_ms))
    }

    /// [`run_frames`], each frame as long after the one before as `frames` says.
    fn run_frame_times(net: &Net, secs: f64, mut frames: impl Iterator<Item = f64>) -> Loopback {
        let mut loopback = Loopback::new(net, Tier::Near, 1, WALLET, Instant::now());
        let (mut tick, mut send): (f64, f64) = (0.0, 10.0);
        let mut frame = frames.next().unwrap();
        while frame < secs * 1000.0 {
            let now = tick.min(send).min(frame);
            if now == send {
                loopback.send(now, Some(state((now / 1000.0) as f32 * 2.0)), None);
                send += 60.0;
            } else if now == tick {
                loopback.tick(now);
                tick += 50.0;
            } else {
                loopback.deliver(now);
                frame += frames.next().unwrap();
            }
        }
        loopback
    }

    /// An observer frame at 60 frames a second, milliseconds.
    const FRAME: f64 = 1000.0 / 60.0;

    /// An observer frame at 59 frames a second, milliseconds: three frames take 50.8 ms, so a
    /// frame's phase against the ticks goes round every 1.2 s, as the live client's frames drift
    /// against the server's ticks.
    const DRIFTING: f64 = 1000.0 / 59.0;

    fn median(values: &mut [f64]) -> f64 {
        values.sort_by(f64::total_cmp);
        values[values.len() / 2]
    }

    /// With the hosts on, the observer is the live rig's web client: it takes a Pulse message in
    /// a frame or two after it arrived, and stamps its receipt then. Its receipts come 1 to 2
    /// frames after their arrival, 1.5 at the median, as the live rig's come 17.7 ms or more
    /// after the relay released the datagram and 26 ms at the median. The frames here drift
    /// against the server's ticks, as the live client's do, so the arrivals fall anywhere in a
    /// frame. Without the hosts the decoder stamps each at its arrival.
    #[test]
    fn a_web_observer_stamps_its_receipts_a_frame_or_two_after_their_arrival() {
        let mut lags = run_frames(&Net::N3.with_hosts(true), 30.0, DRIFTING).receipt_lags;
        assert!(lags.len() > 300, "{}", lags.len());
        let median = median(&mut lags);
        assert!(
            lags.iter()
                .all(|lag| (DRIFTING - 1e-6..2.0 * DRIFTING).contains(lag)),
            "{lags:?}"
        );
        assert!((22.0..29.0).contains(&median), "{median} ms");
        let native = run_frames(&Net::N3, 30.0, DRIFTING).receipt_lags;
        assert!(native.len() > 300, "{}", native.len());
        assert!(native.iter().all(|lag| *lag == 0.0), "{native:?}");
    }

    /// A web observer stamps the receipts it reads on a frame 12 ms past that frame's clock, the
    /// clock its playback reads, as the live rig's web client's lead its real clock by 11.9 ms at
    /// the median; on frames shorter than that, a frame past it. A native observer stamps each
    /// at its arrival, by the frame that reads it.
    #[test]
    fn a_web_observers_receipts_lead_its_frame_clock() {
        for (frame_ms, lead_ms) in [
            (FRAME, WEB_RECEIPT_LEAD_MS),
            (1000.0 / 144.0, 1000.0 / 144.0),
        ] {
            let leads = run_frames(&Net::N3.with_hosts(true), 30.0, frame_ms).receipt_leads;
            assert!(leads.len() > 300, "{}", leads.len());
            assert!(
                leads.iter().all(|lead| (lead - lead_ms).abs() < 1e-6),
                "{frame_ms} ms frames: {leads:?}"
            );
        }
        let native = run_frames(&Net::N3, 30.0, FRAME).receipt_leads;
        assert!(native.len() > 300, "{}", native.len());
        assert!(native.iter().all(|lead| *lead <= 0.0), "{native:?}");
    }

    /// A web observer's reads never go back in time: a 3 ms frame after a 30 ms one reads at the
    /// instant the long one read at, 9 ms past its own clock, not 3 ms past it.
    #[test]
    fn a_short_frame_reads_no_earlier_than_the_long_one_before_it() {
        let frames = [30.0, 3.0].into_iter().cycle();
        let leads = run_frame_times(&Net::N3.with_hosts(true), 30.0, frames).receipt_leads;
        let near = |lead: f64, ms: f64| (lead - ms).abs() < 1e-6;
        assert!(leads.iter().any(|lead| near(*lead, 9.0)), "{leads:?}");
        assert!(
            leads
                .iter()
                .all(|lead| near(*lead, 9.0) || near(*lead, WEB_RECEIPT_LEAD_MS)),
            "{leads:?}"
        );
    }

    /// With the hosts on, the observer is the live rig's web client, whose requests leave as the
    /// frame that takes in the delta that made them reads it, a frame or two after it arrived:
    /// under N3 a frame or more after that delta arrived at the median (the live rig's, 20 to
    /// 25 ms). Each reaches the server past the tick after the one that sent that delta and waits
    /// for the next: 35 to 50 ms at the median (the live server's, 43 to 44 ms). The frames drift
    /// against the ticks, as the live client's do: at 60 frames a second three frames make a
    /// tick, the deltas reach the observer at one phase of its frame and the wait shows that
    /// phase. Without the hosts a request leaves on the frame that read the delta.
    #[test]
    fn the_web_clients_requests_leave_as_its_frame_reads_the_delta() {
        let requests = |net: &Net| {
            let mut loopback = run_frames(net, 60.0, DRIFTING);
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
        let (lag, wait) = requests(&Net::N3.with_hosts(true));
        assert!(lag >= DRIFTING, "{lag} ms");
        assert!((35.0..50.0).contains(&wait), "{wait} ms");
        let (lag, _) = requests(&Net::N3);
        assert!(lag < DRIFTING, "{lag} ms");
    }

    /// The live tools' relay impairs only the way down to the observer: under a case they play,
    /// each resync request reaches the server the delay of the path to it after the observer sends
    /// it, past the downlink's own delay, burst losses and stalls. Under the rig's own
    /// conditions it still crosses a hop of the downlink's.
    #[test]
    fn a_resync_request_crosses_the_observers_uplink_not_its_downlink() {
        let production = crate::link_cases::reference("production").unwrap();
        let case = |name| {
            crate::link_cases::find(name)
                .unwrap()
                .net_live(production)
                .unwrap()
                .with_hosts(false)
        };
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
        let mut burst = Loopback::new(&case("dl-burst"), Tier::Near, 1, WALLET, Instant::now());
        let arrived: Vec<f64> = requests(&mut burst, &sent)
            .into_iter()
            .map(|(at, _)| at)
            .collect();
        let path = production.path_ms;
        assert_eq!(path, 64.0);
        assert_eq!(arrived, sent.iter().map(|at| at + path).collect::<Vec<_>>());
        assert_eq!(burst.stats().resyncs_up.retransmits, 0);
        // a request inside one of the observer's stalls goes up at once, over the path alone
        let mut wifi = Loopback::new(&case("wifi-spike"), Tier::Near, 3, WALLET, Instant::now());
        let (start, end) = stalls_in_a_minute(hops(&case("wifi-spike"), 3).down)[0];
        let inside = (start + end) / 2.0;
        assert_eq!(requests(&mut wifi, &[inside])[0].0, inside + path);
        // the rig's own burst conditions delay and lose them as they do the deltas
        let mut n2 = Loopback::new(&Net::N2, Tier::Near, 1, WALLET, Instant::now());
        let arrived = requests(&mut n2, &sent);
        assert!(arrived.iter().zip(&sent).all(|((at, _), sent)| *at > *sent));
        assert!(n2.stats().resyncs_up.retransmits > 0);
        // one of the rig's own cases played under the live rig's hosts, as a live session plays
        // it: past the downlink's delay and losses too, only the observer's browser between
        let mut n3 = Loopback::new(&Net::N3, Tier::Near, 1, WALLET, Instant::now());
        requests(&mut n3, &sent);
        assert!(n3.stats().resyncs_up.retransmits > 0);
        let live = Net::N3.with_hosts(true);
        let mut n3 = Loopback::new(&live, Tier::Near, 1, WALLET, Instant::now());
        let mut late: Vec<f64> = requests(&mut n3, &sent)
            .iter()
            .zip(&sent)
            .map(|((at, _), sent)| at - sent)
            .collect();
        late.sort_by(f64::total_cmp);
        assert_eq!(n3.stats().resyncs_up.retransmits, 0);
        assert!(late[late.len() / 2] < Net::N3.pulse.one_way_ms, "{late:?}");
    }
}
