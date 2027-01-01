//! Transport traffic: payload bytes and packets in and out, packets the transports could not
//! send, and how long the outgoing drain loops take.

use dcl_metrics::{Descriptor, Unit, counter, histogram};

use std::sync::atomic::Ordering;

use super::labels::Transport;
use super::tally::{CumulativeDeltas, Tally};
use crate::protocol::pulse::decentraland::pulse::{client_message, server_message};
use crate::pulse::transport::host::HostTraffic;
use crate::pulse::transport::webtransport::WtMetrics;

const RECEIVED_BYTES: &str = "pulse_transport_received_bytes_total";
const RECEIVED_PACKETS: &str = "pulse_transport_received_packets_total";
const SENT_BYTES: &str = "pulse_transport_sent_bytes_total";
const SENT_PACKETS: &str = "pulse_transport_sent_packets_total";
const SEND_FAILURES: &str = "pulse_transport_send_failures_total";
const BACKLOGGED: &str = "pulse_backlogged_disconnects_total";
const DRAIN_CYCLE: &str = "pulse_outgoing_drain_cycle_seconds";
const MESSAGES_RECEIVED: &str = "pulse_messages_received_total";
const MESSAGES_SENT: &str = "pulse_messages_sent_total";
const DELTAS_SENT: &str = "pulse_deltas_sent_total";
const DELTA_STALENESS: &str = "pulse_delta_staleness_seconds";

/// Upper bounds of the delta-staleness histogram, in seconds.
pub(crate) const DELTA_STALENESS_BUCKETS: [f64; 14] = [
    0.001, 0.002, 0.004, 0.008, 0.016, 0.032, 0.048, 0.064, 0.096, 0.128, 0.192, 0.256, 0.512,
    1.024,
];

/// Defines the closed set of a message's arms: the enum (in arm order, so a variant is its tally
/// slot), `ALL`, the `type` label of each, and `of`, an exhaustive match on the arms, so a new
/// protocol arm cannot compile until it is listed here with its label.
macro_rules! message_types {
    ($(#[$meta:meta])* $name:ident, $module:ident { $($arm:ident => $label:literal),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        #[repr(usize)]
        pub enum $name {
            $($arm),*
        }

        impl $name {
            pub const ALL: [$name; [$($label),*].len()] = [$($name::$arm),*];

            pub fn label(self) -> &'static str {
                match self {
                    $($name::$arm => $label),*
                }
            }

            pub fn of(message: &$module::Message) -> Self {
                match message {
                    $($module::Message::$arm(_) => $name::$arm),*
                }
            }
        }
    };
}

message_types!(
    /// The arm of a client message, the `type` label of `pulse_messages_received_total`.
    ClientMessageType,
    client_message {
        Handshake => "handshake",
        Input => "input",
        Resync => "resync",
        ProfileAnnouncement => "profile_announcement",
        EmoteStart => "emote_start",
        EmoteStop => "emote_stop",
        Teleport => "teleport",
        SceneListenerHandshake => "scene_listener_handshake",
        SceneListenerUpdate => "scene_listener_update",
        ApplicationJoin => "application_join",
        ApplicationLeave => "application_leave",
        ApplicationSend => "application_send",
        SceneContent => "scene_content",
    }
);

message_types!(
    /// The arm of a server message, the `type` label of `pulse_messages_sent_total`.
    ServerMessageType,
    server_message {
        Handshake => "handshake",
        PlayerStateFull => "player_state_full",
        PlayerStateDelta => "player_state_delta",
        PlayerJoined => "player_joined",
        PlayerLeft => "player_left",
        PlayerProfileVersionAnnounced => "player_profile_version_announced",
        EmoteStarted => "emote_started",
        EmoteStopped => "emote_stopped",
        Teleported => "teleported",
        PlayerStateDeltaBatch => "player_state_delta_batch",
        PlayerStateDeltaBatchBaseline => "player_state_delta_batch_baseline",
        ApplicationJoinResult => "application_join_result",
        ApplicationPeerJoined => "application_peer_joined",
        ApplicationPeerLeft => "application_peer_left",
        ApplicationData => "application_data",
        ApplicationSendFailed => "application_send_failed",
        SceneContentKey => "scene_content_key",
    }
);

/// Area-of-interest tiers a delta is sent for; the `tier` label is the tier number.
pub const DELTA_TIERS: usize = 3;
const DELTA_TIER_LABELS: [&str; DELTA_TIERS] = ["0", "1", "2"];

/// The most staleness samples a tier keeps in one base tick.
pub const STALENESS_SAMPLES_PER_TICK: usize = 256;

/// What one simulation tick delivered, for [`record_delivery`]. The simulation keeps two of
/// these and swaps them, so their buffers keep their capacity.
#[derive(Debug)]
pub struct DeliveryMetrics {
    /// Deltas sent, alone or batched, by tier.
    pub deltas: [u64; DELTA_TIERS],
    /// Staleness in milliseconds of the sampled steady-state deltas, by tier: see
    /// [`Self::steady_delta`].
    pub staleness_ms: [Vec<u32>; DELTA_TIERS],
    /// Steady-state deltas of the tick, by tier.
    steady: [u64; DELTA_TIERS],
    /// One steady-state delta in this many is sampled, by tier.
    stride: [u64; DELTA_TIERS],
}

impl Default for DeliveryMetrics {
    fn default() -> Self {
        Self {
            deltas: [0; DELTA_TIERS],
            staleness_ms: Default::default(),
            steady: [0; DELTA_TIERS],
            stride: [1; DELTA_TIERS],
        }
    }
}

impl DeliveryMetrics {
    /// Counts a steady-state delta of `tier` and keeps its staleness as a sample if it falls on
    /// the tier's stride and the tier has fewer than [`STALENESS_SAMPLES_PER_TICK`] samples.
    pub fn steady_delta(&mut self, tier: usize, staleness_ms: u32) {
        let (Some(seen), Some(samples)) =
            (self.steady.get_mut(tier), self.staleness_ms.get_mut(tier))
        else {
            return;
        };
        let position = *seen;
        *seen = seen.saturating_add(1);
        if position % self.stride[tier] == 0 && samples.len() < STALENESS_SAMPLES_PER_TICK {
            samples.push(staleness_ms);
        }
    }

    /// Sets the strides of the tick after `previous`: for each tier, one delta in
    /// ceil(steady deltas / [`STALENESS_SAMPLES_PER_TICK`]) of the last tick that sent the tier
    /// any, so a tick like that one stays under the cap. A tick that sends more than the one before
    /// it (a spike) hits the cap early: its samples then come from the first observers iterated,
    /// not from across the tick. Tiers 1 and 2 are sent every second and fourth base tick, so the ticks between keep the stride.
    pub fn sample_after(&mut self, previous: &DeliveryMetrics) {
        for tier in 0..DELTA_TIERS {
            let steady = previous.steady[tier];
            self.stride[tier] = if steady == 0 {
                previous.stride[tier]
            } else {
                steady
                    .div_ceil(crate::casts::len_u64(STALENESS_SAMPLES_PER_TICK))
                    .max(1)
            };
        }
    }

    /// Empties the metrics and keeps the buffers.
    pub fn clear(&mut self) {
        self.deltas = [0; DELTA_TIERS];
        self.steady = [0; DELTA_TIERS];
        for samples in &mut self.staleness_ms {
            samples.clear();
        }
    }
}

/// Records the deltas and staleness samples of a tick: one counter and one histogram lookup per
/// tier, and at most [`STALENESS_SAMPLES_PER_TICK`] samples per tier, however many deltas there
/// were.
pub fn record_delivery(delivery: &DeliveryMetrics) {
    for (tier, label) in DELTA_TIER_LABELS.into_iter().enumerate() {
        let sent = delivery.deltas[tier];
        if sent > 0 {
            counter!(DELTAS_SENT, "tier" => label).increment(sent);
        }
        let samples = &delivery.staleness_ms[tier];
        if !samples.is_empty() {
            let staleness = histogram!(DELTA_STALENESS, "tier" => label);
            for &ms in samples {
                staleness.record(f64::from(ms) / 1000.0);
            }
        }
    }
}

/// Upper bounds of the drain-cycle histogram, in seconds.
pub(crate) const DRAIN_CYCLE_BUCKETS: [f64; 11] = [
    0.00005, 0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1,
];

/// Why a packet the server meant to send was not handed to its transport.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendFailure {
    /// The transport refused the packet.
    Rejected,
    /// The ENet socket had no room for a datagram.
    WouldBlock,
    /// The WebTransport host had no session for the peer.
    UnknownPeer,
    /// The WebTransport thread had stopped.
    HostStopped,
    /// An application relay delivery failed to queue.
    Application,
}

impl SendFailure {
    pub const ALL: [SendFailure; 5] = [
        SendFailure::Rejected,
        SendFailure::WouldBlock,
        SendFailure::UnknownPeer,
        SendFailure::HostStopped,
        SendFailure::Application,
    ];

    pub fn label(self) -> &'static str {
        match self {
            SendFailure::Rejected => "rejected",
            SendFailure::WouldBlock => "would_block",
            SendFailure::UnknownPeer => "unknown_peer",
            SendFailure::HostStopped => "host_stopped",
            SendFailure::Application => "application",
        }
    }

    /// Position in [`SendFailure::ALL`].
    fn index(self) -> usize {
        match self {
            SendFailure::Rejected => 0,
            SendFailure::WouldBlock => 1,
            SendFailure::UnknownPeer => 2,
            SendFailure::HostStopped => 3,
            SendFailure::Application => 4,
        }
    }
}

/// A loop that drains outgoing messages to a transport, the `loop` label of the drain histogram.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrainLoop {
    /// The server's outbox flush.
    Server,
    /// One pass over the WebTransport thread's command queue.
    WebTransport,
}

impl DrainLoop {
    pub const ALL: [DrainLoop; 2] = [DrainLoop::Server, DrainLoop::WebTransport];

    pub fn label(self) -> &'static str {
        match self {
            DrainLoop::Server => "server",
            DrainLoop::WebTransport => "webtransport",
        }
    }
}

const FAILURE_KINDS: usize = SendFailure::ALL.len();

/// Events too frequent to record one by one: added per packet, recorded once per base tick.
#[derive(Debug)]
pub struct TrafficTallies {
    received_bytes: Tally<{ Transport::ALL.len() }>,
    received_packets: Tally<{ Transport::ALL.len() }>,
    failures: Tally<{ Transport::ALL.len() * FAILURE_KINDS }>,
    client_messages: Tally<{ ClientMessageType::ALL.len() }>,
    server_messages: Tally<{ ServerMessageType::ALL.len() }>,
    /// Durations of the server's outbox flushes since the last record, in seconds.
    server_drains: Vec<f64>,
    /// Scratch the WebTransport thread's drain samples are swapped into; keeps its capacity.
    wt_drains: Vec<u32>,
    /// The last reading of the WebTransport host's cumulative counters.
    wt_seen: CumulativeDeltas<WT_TOTALS>,
}

impl Default for TrafficTallies {
    fn default() -> Self {
        Self {
            received_bytes: Tally::new(),
            received_packets: Tally::new(),
            failures: Tally::new(),
            client_messages: Tally::new(),
            server_messages: Tally::new(),
            server_drains: Vec::with_capacity(16),
            wt_drains: Vec::with_capacity(WtMetrics::DRAIN_SAMPLES),
            wt_seen: CumulativeDeltas::new(),
        }
    }
}

/// Positions in `wt_seen`: sent bytes, sent packets, one per [`SendFailure`] the WebTransport host
/// counts, and the sessions it closed for their queue.
const WT_SENT_BYTES: usize = 0;
const WT_SENT_PACKETS: usize = 1;
const WT_REJECTED: usize = 2;
const WT_UNKNOWN_PEER: usize = 3;
const WT_HOST_STOPPED: usize = 4;
const WT_BACKLOGGED: usize = 5;
/// Cumulative WebTransport counters read for their deltas: see [`wt_totals`].
const WT_TOTALS: usize = WT_BACKLOGGED + 1;

fn wt_totals(host: &WtMetrics) -> [u64; WT_TOTALS] {
    let mut totals = [0; WT_TOTALS];
    totals[WT_SENT_BYTES] = host.sent_bytes.load(Ordering::Relaxed);
    totals[WT_SENT_PACKETS] = host.sent_packets.load(Ordering::Relaxed);
    totals[WT_REJECTED] = host
        .send_failures_rejected
        .load(Ordering::Relaxed)
        .saturating_add(host.stream_write_failures.load(Ordering::Relaxed));
    totals[WT_UNKNOWN_PEER] = host.send_failures_unknown_peer.load(Ordering::Relaxed);
    totals[WT_HOST_STOPPED] = host.send_failures_host_stopped.load(Ordering::Relaxed);
    totals[WT_BACKLOGGED] = host.sessions_backlogged.load(Ordering::Relaxed);
    totals
}

impl TrafficTallies {
    pub fn received(&mut self, transport: Transport, bytes: usize) {
        self.received_bytes
            .add(transport.index(), crate::casts::len_u64(bytes));
        self.received_packets.add(transport.index(), 1);
    }

    /// A client message that decoded.
    pub fn message_received(&mut self, message: &client_message::Message) {
        self.client_messages
            .add(ClientMessageType::of(message) as usize, 1);
    }

    /// A server message its transport took.
    pub fn message_sent(&mut self, message: &server_message::Message) {
        self.server_messages
            .add(ServerMessageType::of(message) as usize, 1);
    }

    pub fn send_failed(&mut self, transport: Transport, kind: SendFailure) {
        self.failures
            .add(transport.index() * FAILURE_KINDS + kind.index(), 1);
    }

    /// A flush of the server's outbox that took `seconds`.
    pub fn server_drain(&mut self, seconds: f64) {
        self.server_drains.push(seconds);
    }

    /// Records what was tallied since the last call, the ENet host's traffic, and the
    /// WebTransport host's traffic since the last call. The WebTransport counters are cumulative
    /// and read by others, so they are only read; the last reading is kept here and each call
    /// records the difference.
    pub fn flush(&mut self, enet: HostTraffic, wt: Option<&WtMetrics>) {
        let received_bytes = self.received_bytes.take();
        let received_packets = self.received_packets.take();
        let failures = self.failures.take();
        for (kind, n) in ClientMessageType::ALL
            .into_iter()
            .zip(self.client_messages.take())
        {
            if n > 0 {
                counter!(MESSAGES_RECEIVED, "type" => kind.label()).increment(n);
            }
        }
        for (kind, n) in ServerMessageType::ALL
            .into_iter()
            .zip(self.server_messages.take())
        {
            if n > 0 {
                counter!(MESSAGES_SENT, "type" => kind.label()).increment(n);
            }
        }
        for transport in Transport::ALL {
            let i = transport.index();
            add(RECEIVED_BYTES, transport, received_bytes[i]);
            add(RECEIVED_PACKETS, transport, received_packets[i]);
            for kind in SendFailure::ALL {
                let n = failures[i * FAILURE_KINDS + kind.index()];
                add_failure(transport, kind, n);
            }
        }
        add(SENT_BYTES, Transport::Enet, enet.sent_bytes);
        add(SENT_PACKETS, Transport::Enet, enet.sent_packets);
        add_failure(Transport::Enet, SendFailure::Rejected, enet.rejected);
        add_failure(Transport::Enet, SendFailure::WouldBlock, enet.would_block);
        add(BACKLOGGED, Transport::Enet, enet.backlogged);

        if !self.server_drains.is_empty() {
            let cycle = histogram!(DRAIN_CYCLE, "loop" => DrainLoop::Server.label());
            for seconds in self.server_drains.drain(..) {
                cycle.record(seconds);
            }
        }

        let Some(wt) = wt else {
            return;
        };
        let deltas = self.wt_seen.advance(wt_totals(wt));
        let web = Transport::WebTransport;
        add(SENT_BYTES, web, deltas[WT_SENT_BYTES]);
        add(SENT_PACKETS, web, deltas[WT_SENT_PACKETS]);
        add_failure(web, SendFailure::Rejected, deltas[WT_REJECTED]);
        add_failure(web, SendFailure::UnknownPeer, deltas[WT_UNKNOWN_PEER]);
        add_failure(web, SendFailure::HostStopped, deltas[WT_HOST_STOPPED]);
        add(BACKLOGGED, web, deltas[WT_BACKLOGGED]);

        wt.take_drain_samples(&mut self.wt_drains);
        if !self.wt_drains.is_empty() {
            let cycle = histogram!(DRAIN_CYCLE, "loop" => DrainLoop::WebTransport.label());
            for micros in self.wt_drains.drain(..) {
                cycle.record(f64::from(micros) / 1_000_000.0);
            }
        }
    }
}

fn add(family: &'static str, transport: Transport, n: u64) {
    if n > 0 {
        counter!(family, "transport" => transport.label()).increment(n);
    }
}

fn add_failure(transport: Transport, kind: SendFailure, n: u64) {
    if n > 0 {
        counter!(SEND_FAILURES, "transport" => transport.label(), "kind" => kind.label())
            .increment(n);
    }
}

pub const FAMILIES: &[Descriptor] = &[
    Descriptor::counter(
        RECEIVED_BYTES,
        "Payload bytes of packets received, by transport. Counted when the packet arrives, not \
         when a held packet is replayed.",
        Some(Unit::Bytes),
        &["transport"],
    ),
    Descriptor::counter(
        RECEIVED_PACKETS,
        "Packets received, by transport. Counted when the packet arrives, not when a held packet \
         is replayed.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::counter(
        SENT_BYTES,
        "Payload bytes of packets handed to a transport, by transport: ENet when it accepts the \
         packet into a peer's queue, WebTransport when a datagram is sent or a reliable frame is \
         written to the stream. Packets that failed to send are counted as failures only.",
        Some(Unit::Bytes),
        &["transport"],
    ),
    Descriptor::counter(
        SENT_PACKETS,
        "Packets handed to a transport, by transport, counted at the same point as the sent bytes. \
         Packets that failed to send are counted as failures only.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::counter(
        SEND_FAILURES,
        "Packets a transport could not send, by transport and kind; for kind would_block, ENet \
         datagrams the socket refused, which ENet may still retry and deliver.",
        Some(Unit::Count),
        &["transport", "kind"],
    ),
    Descriptor::counter(
        BACKLOGGED,
        "Peers disconnected because the reliable packets waiting for them passed a limit, by \
         transport.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::histogram(
        DRAIN_CYCLE,
        "Time to drain outgoing messages to a transport, by loop: the server's outbox flush or \
         one pass over the WebTransport thread's queue. Empty passes are not recorded.",
        Some(Unit::Seconds),
        &["loop"],
        &DRAIN_CYCLE_BUCKETS,
    ),
    Descriptor::counter(
        MESSAGES_RECEIVED,
        "Client messages received, by message type. Counted once when a packet is decoded, before \
         any check on the sender; a packet held behind a pending handshake is counted when it is \
         replayed, and one that is dropped while held is not counted.",
        Some(Unit::Count),
        &["type"],
    ),
    Descriptor::counter(
        MESSAGES_SENT,
        "Server messages a transport took, by message type: ENet queued it to a connected peer \
         and did not refuse it, or the WebTransport thread accepted it. A message to a peer that \
         is gone, or that ENet refused, is not counted. A batch is one message; the deltas \
         inside it are counted by pulse_deltas_sent_total.",
        Some(Unit::Count),
        &["type"],
    ),
    Descriptor::counter(
        DELTAS_SENT,
        "Player state deltas sent, by area-of-interest tier, whether alone or inside a batch. \
         Resync deltas are included.",
        Some(Unit::Count),
        &["tier"],
    ),
    Descriptor::histogram(
        DELTA_STALENESS,
        "Time from a snapshot being published to its steady-state delta being queued for an \
         observer, by area-of-interest tier. Deltas answering a resync are not recorded.",
        Some(Unit::Seconds),
        &["tier"],
        &DELTA_STALENESS_BUCKETS,
    ),
];

/// Makes every series of this module render at zero from process start.
pub fn register_series() {
    for transport in Transport::ALL {
        for family in [
            RECEIVED_BYTES,
            RECEIVED_PACKETS,
            SENT_BYTES,
            SENT_PACKETS,
            BACKLOGGED,
        ] {
            let _ = counter!(family, "transport" => transport.label());
        }
        for kind in SendFailure::ALL {
            let _ =
                counter!(SEND_FAILURES, "transport" => transport.label(), "kind" => kind.label());
        }
    }
    for drain in DrainLoop::ALL {
        let _ = histogram!(DRAIN_CYCLE, "loop" => drain.label());
    }
    for kind in ClientMessageType::ALL {
        let _ = counter!(MESSAGES_RECEIVED, "type" => kind.label());
    }
    for kind in ServerMessageType::ALL {
        let _ = counter!(MESSAGES_SENT, "type" => kind.label());
    }
    for label in DELTA_TIER_LABELS {
        let _ = counter!(DELTAS_SENT, "tier" => label);
        let _ = histogram!(DELTA_STALENESS, "tier" => label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::metrics::render_recorded;

    #[test]
    fn labels_are_unique_snake_case() {
        unique_snake_case(&SendFailure::ALL.map(SendFailure::label));
        unique_snake_case(&DrainLoop::ALL.map(DrainLoop::label));
        for (position, kind) in SendFailure::ALL.into_iter().enumerate() {
            assert_eq!(kind.index(), position);
        }
    }

    #[test]
    fn a_flush_records_each_tally_once() {
        let rendered = render_recorded(|| {
            let mut tallies = TrafficTallies::default();
            tallies.received(Transport::Enet, 10);
            tallies.received(Transport::Enet, 5);
            tallies.send_failed(Transport::WebTransport, SendFailure::Application);
            tallies.flush(HostTraffic::default(), None);
            tallies.flush(HostTraffic::default(), None);
        });
        assert!(rendered.contains("pulse_transport_received_bytes_total{transport=\"enet\"} 15"));
        assert!(rendered.contains("pulse_transport_received_packets_total{transport=\"enet\"} 2"));
        assert!(rendered.contains(
            "pulse_transport_send_failures_total{transport=\"webtransport\",kind=\"application\"} 1"
        ));
    }

    /// Asserts that `labels` are unique snake case.
    fn unique_snake_case(labels: &[&'static str]) {
        assert!(
            labels
                .iter()
                .all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')),
            "{labels:?}"
        );
        let unique: std::collections::HashSet<_> = labels.iter().collect();
        assert_eq!(unique.len(), labels.len(), "labels repeat: {labels:?}");
    }

    #[test]
    fn a_tier_that_sent_nothing_keeps_its_sampling_stride() {
        let mut busy = DeliveryMetrics::default();
        for ms in 0..1000 {
            busy.steady_delta(2, ms);
        }
        assert_eq!(busy.staleness_ms[2], (0..256).collect::<Vec<u32>>());
        // Tier 2 runs every fourth base tick: the ticks between send it nothing.
        let mut idle = DeliveryMetrics::default();
        idle.sample_after(&busy);
        let mut next = DeliveryMetrics::default();
        next.sample_after(&idle);
        for ms in 0..1000 {
            next.steady_delta(2, ms);
        }
        assert_eq!(
            next.staleness_ms[2],
            (0..1000).step_by(4).collect::<Vec<u32>>(),
            "every ceil(1000 / 256) = 4th delta of the last tick that sent tier 2 any"
        );
        assert_eq!(
            next.deltas, [0; DELTA_TIERS],
            "sampling does not count deltas"
        );
    }

    #[test]
    fn message_type_variants_are_their_positions_in_all() {
        for (position, kind) in ClientMessageType::ALL.into_iter().enumerate() {
            assert_eq!(kind as usize, position, "{kind:?}");
        }
        for (position, kind) in ServerMessageType::ALL.into_iter().enumerate() {
            assert_eq!(kind as usize, position, "{kind:?}");
        }
        unique_snake_case(&ClientMessageType::ALL.map(ClientMessageType::label));
        unique_snake_case(&ServerMessageType::ALL.map(ServerMessageType::label));
    }

    #[test]
    fn every_client_arm_has_its_label() {
        use client_message::Message as M;
        let arms = [
            (M::Handshake(Default::default()), "handshake"),
            (M::Input(Default::default()), "input"),
            (M::Resync(Default::default()), "resync"),
            (
                M::ProfileAnnouncement(Default::default()),
                "profile_announcement",
            ),
            (M::EmoteStart(Default::default()), "emote_start"),
            (M::EmoteStop(Default::default()), "emote_stop"),
            (M::Teleport(Default::default()), "teleport"),
            (
                M::SceneListenerHandshake(Default::default()),
                "scene_listener_handshake",
            ),
            (
                M::SceneListenerUpdate(Default::default()),
                "scene_listener_update",
            ),
            (M::ApplicationJoin(Default::default()), "application_join"),
            (M::ApplicationLeave(Default::default()), "application_leave"),
            (M::ApplicationSend(Default::default()), "application_send"),
            (M::SceneContent(Default::default()), "scene_content"),
        ];
        assert_eq!(arms.len(), ClientMessageType::ALL.len());
        for (arm, label) in &arms {
            assert_eq!(ClientMessageType::of(arm).label(), *label);
        }
    }

    #[test]
    fn every_server_arm_has_its_label() {
        use server_message::Message as M;
        let arms = [
            (M::Handshake(Default::default()), "handshake"),
            (M::PlayerStateFull(Default::default()), "player_state_full"),
            (
                M::PlayerStateDelta(Default::default()),
                "player_state_delta",
            ),
            (M::PlayerJoined(Default::default()), "player_joined"),
            (M::PlayerLeft(Default::default()), "player_left"),
            (
                M::PlayerProfileVersionAnnounced(Default::default()),
                "player_profile_version_announced",
            ),
            (M::EmoteStarted(Default::default()), "emote_started"),
            (M::EmoteStopped(Default::default()), "emote_stopped"),
            (M::Teleported(Default::default()), "teleported"),
            (
                M::PlayerStateDeltaBatch(Default::default()),
                "player_state_delta_batch",
            ),
            (
                M::PlayerStateDeltaBatchBaseline(Default::default()),
                "player_state_delta_batch_baseline",
            ),
            (
                M::ApplicationJoinResult(Default::default()),
                "application_join_result",
            ),
            (
                M::ApplicationPeerJoined(Default::default()),
                "application_peer_joined",
            ),
            (
                M::ApplicationPeerLeft(Default::default()),
                "application_peer_left",
            ),
            (M::ApplicationData(Default::default()), "application_data"),
            (
                M::ApplicationSendFailed(Default::default()),
                "application_send_failed",
            ),
            (M::SceneContentKey(Default::default()), "scene_content_key"),
        ];
        assert_eq!(arms.len(), ServerMessageType::ALL.len());
        for (arm, label) in &arms {
            assert_eq!(ServerMessageType::of(arm).label(), *label);
        }
    }
}
