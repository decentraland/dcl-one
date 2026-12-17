//! Transport traffic: payload bytes and packets in and out, packets the transports could not
//! send, and how long the outgoing drain loops take.

use dcl_metrics::{Descriptor, Unit, counter, histogram};

use std::sync::atomic::Ordering;

use super::labels::Transport;
use super::tally::Tally;
use crate::protocol::pulse::decentraland::pulse::{client_message, server_message};
use crate::pulse::transport::host::HostTraffic;
use crate::pulse::transport::webtransport::WtMetrics;

const RECEIVED_BYTES: &str = "pulse_transport_received_bytes_total";
const RECEIVED_PACKETS: &str = "pulse_transport_received_packets_total";
const SENT_BYTES: &str = "pulse_transport_sent_bytes_total";
const SENT_PACKETS: &str = "pulse_transport_sent_packets_total";
const SEND_FAILURES: &str = "pulse_transport_send_failures_total";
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

/// The `type` label of each client message arm, in the order of [`client_message_index`].
const CLIENT_MESSAGE_TYPES: [&str; 13] = [
    "handshake",
    "input",
    "resync",
    "profile_announcement",
    "emote_start",
    "emote_stop",
    "teleport",
    "scene_listener_handshake",
    "scene_listener_update",
    "application_join",
    "application_leave",
    "application_send",
    "scene_content",
];

/// The `type` label of each server message arm, in the order of [`server_message_index`].
const SERVER_MESSAGE_TYPES: [&str; 17] = [
    "handshake",
    "player_state_full",
    "player_state_delta",
    "player_joined",
    "player_left",
    "player_profile_version_announced",
    "emote_started",
    "emote_stopped",
    "teleported",
    "player_state_delta_batch",
    "player_state_delta_batch_baseline",
    "application_join_result",
    "application_peer_joined",
    "application_peer_left",
    "application_data",
    "application_send_failed",
    "scene_content_key",
];

/// Area-of-interest tiers a delta is sent for; the `tier` label is the tier number.
pub const DELTA_TIERS: usize = 3;
const DELTA_TIER_LABELS: [&str; DELTA_TIERS] = ["0", "1", "2"];

fn client_message_index(message: &client_message::Message) -> usize {
    match message {
        client_message::Message::Handshake(_) => 0,
        client_message::Message::Input(_) => 1,
        client_message::Message::Resync(_) => 2,
        client_message::Message::ProfileAnnouncement(_) => 3,
        client_message::Message::EmoteStart(_) => 4,
        client_message::Message::EmoteStop(_) => 5,
        client_message::Message::Teleport(_) => 6,
        client_message::Message::SceneListenerHandshake(_) => 7,
        client_message::Message::SceneListenerUpdate(_) => 8,
        client_message::Message::ApplicationJoin(_) => 9,
        client_message::Message::ApplicationLeave(_) => 10,
        client_message::Message::ApplicationSend(_) => 11,
        client_message::Message::SceneContent(_) => 12,
    }
}

fn server_message_index(message: &server_message::Message) -> usize {
    match message {
        server_message::Message::Handshake(_) => 0,
        server_message::Message::PlayerStateFull(_) => 1,
        server_message::Message::PlayerStateDelta(_) => 2,
        server_message::Message::PlayerJoined(_) => 3,
        server_message::Message::PlayerLeft(_) => 4,
        server_message::Message::PlayerProfileVersionAnnounced(_) => 5,
        server_message::Message::EmoteStarted(_) => 6,
        server_message::Message::EmoteStopped(_) => 7,
        server_message::Message::Teleported(_) => 8,
        server_message::Message::PlayerStateDeltaBatch(_) => 9,
        server_message::Message::PlayerStateDeltaBatchBaseline(_) => 10,
        server_message::Message::ApplicationJoinResult(_) => 11,
        server_message::Message::ApplicationPeerJoined(_) => 12,
        server_message::Message::ApplicationPeerLeft(_) => 13,
        server_message::Message::ApplicationData(_) => 14,
        server_message::Message::ApplicationSendFailed(_) => 15,
        server_message::Message::SceneContentKey(_) => 16,
    }
}

/// The `type` label of a client message.
pub fn client_message_label(message: &client_message::Message) -> &'static str {
    CLIENT_MESSAGE_TYPES[client_message_index(message)]
}

/// The `type` label of a server message.
pub fn server_message_label(message: &server_message::Message) -> &'static str {
    SERVER_MESSAGE_TYPES[server_message_index(message)]
}

/// What one simulation tick delivered, for [`record_delivery`]. The simulation keeps two of
/// these and swaps them, so their buffers keep their capacity.
#[derive(Debug, Default)]
pub struct DeliveryMetrics {
    /// Deltas sent, alone or batched, by tier.
    pub deltas: [u64; DELTA_TIERS],
    /// Staleness in milliseconds of each steady-state delta, by tier.
    pub staleness_ms: [Vec<u32>; DELTA_TIERS],
}

impl DeliveryMetrics {
    /// Empties the metrics and keeps the buffers.
    pub fn clear(&mut self) {
        self.deltas = [0; DELTA_TIERS];
        for samples in &mut self.staleness_ms {
            samples.clear();
        }
    }
}

/// Records the deltas and staleness samples of a tick: one counter and one histogram lookup per
/// tier, however many deltas there were.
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

/// Cumulative WebTransport counters read for their deltas: see [`wt_totals`].
const WT_TOTALS: usize = 4 + FAILURE_KINDS;

/// Events too frequent to record one by one: added per packet, recorded once per base tick.
#[derive(Debug)]
pub struct TrafficTallies {
    received_bytes: Tally<{ Transport::ALL.len() }>,
    received_packets: Tally<{ Transport::ALL.len() }>,
    failures: Tally<{ Transport::ALL.len() * FAILURE_KINDS }>,
    client_messages: Tally<{ CLIENT_MESSAGE_TYPES.len() }>,
    server_messages: Tally<{ SERVER_MESSAGE_TYPES.len() }>,
    /// Durations of the server's outbox flushes since the last record, in seconds.
    server_drains: Vec<f64>,
    /// Scratch the WebTransport thread's drain samples are swapped into; keeps its capacity.
    wt_drains: Vec<u32>,
    /// The last reading of the WebTransport host's cumulative counters.
    wt_seen: [u64; WT_TOTALS],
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
            wt_seen: [0; WT_TOTALS],
        }
    }
}

/// Positions in `wt_seen`: sent bytes, sent packets, then one per [`SendFailure`] the
/// WebTransport host counts.
const WT_SENT_BYTES: usize = 0;
const WT_SENT_PACKETS: usize = 1;
const WT_REJECTED: usize = 2;
const WT_UNKNOWN_PEER: usize = 3;
const WT_HOST_STOPPED: usize = 4;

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
    totals
}

impl TrafficTallies {
    pub fn received(&mut self, transport: Transport, bytes: usize) {
        self.received_bytes
            .add(transport.index(), crate::casts::usize_u64(bytes));
        self.received_packets.add(transport.index(), 1);
    }

    /// A client message that decoded.
    pub fn message_received(&mut self, message: &client_message::Message) {
        self.client_messages.add(client_message_index(message), 1);
    }

    /// A server message its transport took.
    pub fn message_sent(&mut self, message: &server_message::Message) {
        self.server_messages.add(server_message_index(message), 1);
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
        for (label, n) in CLIENT_MESSAGE_TYPES
            .into_iter()
            .zip(self.client_messages.take())
        {
            if n > 0 {
                counter!(MESSAGES_RECEIVED, "type" => label).increment(n);
            }
        }
        for (label, n) in SERVER_MESSAGE_TYPES
            .into_iter()
            .zip(self.server_messages.take())
        {
            if n > 0 {
                counter!(MESSAGES_SENT, "type" => label).increment(n);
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

        for seconds in self.server_drains.drain(..) {
            histogram!(DRAIN_CYCLE, "loop" => DrainLoop::Server.label()).record(seconds);
        }

        let Some(wt) = wt else {
            return;
        };
        let totals = wt_totals(wt);
        let mut deltas = [0; WT_TOTALS];
        for ((delta, seen), total) in deltas.iter_mut().zip(&mut self.wt_seen).zip(totals) {
            *delta = total.saturating_sub(*seen);
            *seen = total;
        }
        let web = Transport::WebTransport;
        add(SENT_BYTES, web, deltas[WT_SENT_BYTES]);
        add(SENT_PACKETS, web, deltas[WT_SENT_PACKETS]);
        add_failure(web, SendFailure::Rejected, deltas[WT_REJECTED]);
        add_failure(web, SendFailure::UnknownPeer, deltas[WT_UNKNOWN_PEER]);
        add_failure(web, SendFailure::HostStopped, deltas[WT_HOST_STOPPED]);

        wt.take_drain_samples(&mut self.wt_drains);
        for micros in self.wt_drains.drain(..) {
            histogram!(DRAIN_CYCLE, "loop" => DrainLoop::WebTransport.label())
                .record(f64::from(micros) / 1_000_000.0);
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
        for family in [RECEIVED_BYTES, RECEIVED_PACKETS, SENT_BYTES, SENT_PACKETS] {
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
    for label in CLIENT_MESSAGE_TYPES {
        let _ = counter!(MESSAGES_RECEIVED, "type" => label);
    }
    for label in SERVER_MESSAGE_TYPES {
        let _ = counter!(MESSAGES_SENT, "type" => label);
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
        let labels = SendFailure::ALL.map(SendFailure::label);
        assert_eq!(
            labels,
            [
                "rejected",
                "would_block",
                "unknown_peer",
                "host_stopped",
                "application"
            ]
        );
        for (position, kind) in SendFailure::ALL.into_iter().enumerate() {
            assert_eq!(kind.index(), position);
        }
        assert_eq!(
            DrainLoop::ALL.map(DrainLoop::label),
            ["server", "webtransport"]
        );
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

    fn distinct(labels: &[&'static str], expected: &[&str]) {
        assert_eq!(labels, expected);
        let unique: std::collections::HashSet<_> = labels.iter().collect();
        assert_eq!(unique.len(), labels.len(), "labels repeat: {labels:?}");
    }

    #[test]
    fn every_client_arm_has_a_distinct_label() {
        use client_message::Message as M;
        let arms = [
            M::Handshake(Default::default()),
            M::Input(Default::default()),
            M::Resync(Default::default()),
            M::ProfileAnnouncement(Default::default()),
            M::EmoteStart(Default::default()),
            M::EmoteStop(Default::default()),
            M::Teleport(Default::default()),
            M::SceneListenerHandshake(Default::default()),
            M::SceneListenerUpdate(Default::default()),
            M::ApplicationJoin(Default::default()),
            M::ApplicationLeave(Default::default()),
            M::ApplicationSend(Default::default()),
            M::SceneContent(Default::default()),
        ];
        let labels: Vec<_> = arms.iter().map(client_message_label).collect();
        distinct(&labels, &CLIENT_MESSAGE_TYPES);
        for (position, arm) in arms.iter().enumerate() {
            assert_eq!(client_message_index(arm), position);
        }
    }

    #[test]
    fn every_server_arm_has_a_distinct_label() {
        use server_message::Message as M;
        let arms = [
            M::Handshake(Default::default()),
            M::PlayerStateFull(Default::default()),
            M::PlayerStateDelta(Default::default()),
            M::PlayerJoined(Default::default()),
            M::PlayerLeft(Default::default()),
            M::PlayerProfileVersionAnnounced(Default::default()),
            M::EmoteStarted(Default::default()),
            M::EmoteStopped(Default::default()),
            M::Teleported(Default::default()),
            M::PlayerStateDeltaBatch(Default::default()),
            M::PlayerStateDeltaBatchBaseline(Default::default()),
            M::ApplicationJoinResult(Default::default()),
            M::ApplicationPeerJoined(Default::default()),
            M::ApplicationPeerLeft(Default::default()),
            M::ApplicationData(Default::default()),
            M::ApplicationSendFailed(Default::default()),
            M::SceneContentKey(Default::default()),
        ];
        let labels: Vec<_> = arms.iter().map(server_message_label).collect();
        distinct(&labels, &SERVER_MESSAGE_TYPES);
        for (position, arm) in arms.iter().enumerate() {
            assert_eq!(server_message_index(arm), position);
        }
    }
}
