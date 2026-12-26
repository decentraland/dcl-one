use dashmap::DashMap;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver as StdReceiver, Sender as StdSender};
use std::time::Duration;

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

use crate::pulse::transport::webtransport::quic::{
    Event as QuicEvent, Host as QuicHost, HostConfig as QuicConfig,
    IDLE_TIMEOUT as QUIC_IDLE_TIMEOUT, SendOutcome, SessionQueues, StreamCounters,
    StreamQueueLimit,
};

use crate::pulse::hardening::DisconnectReason;
use crate::pulse::metrics::capacity::RTT_SAMPLE_INTERVAL;
use crate::pulse::transport::application_budget::{
    ApplicationBudget, ApplicationGlobal, ApplicationPayload, ApplicationPermit,
};
use crate::pulse::transport::peer::PeerId;
use crate::pulse::transport::send_queue::Charge;
use crate::pulse::transport::webtransport::CHANNEL_SEQUENCED;
use crate::pulse::transport::webtransport::config::WtConfig;
use crate::pulse::transport::webtransport::framing::{
    DatagramDeduper, STREAM_HEADER_SIZE, StreamFrameReader, parse_datagram, stream_frame,
};
use crate::pulse::transport::{Event, Packet};

/// More than twice what a player joining the most crowded realm the player limit allows is sent in
/// all (`simulation/tests/join_burst.rs`): a client gets there by hardly reading for minutes.
pub(crate) const MAX_SESSION_QUEUED_BYTES: usize = 8 * 1024 * 1024;
const STREAM_QUEUE_LIMIT: StreamQueueLimit = StreamQueueLimit {
    bytes: MAX_SESSION_QUEUED_BYTES,
    // A code clients reconnect after: a new session starts from the current states.
    close_code: DisconnectReason::Graceful as u32,
};

/// Cumulative counters of the WebTransport host, never reset: tests and the server each keep
/// their own last reading. The drain samples are the exception, consumed by their one reader.
#[derive(Debug)]
pub struct WtMetrics {
    pub datagrams_dropped_stale: AtomicU64,
    pub datagrams_dropped_oversize: AtomicU64,
    pub messages_dropped_oversize: AtomicU64,
    pub peers_refused_full: AtomicU64,
    /// Sessions closed because the reliable frames queued for them passed a limit.
    pub sessions_backlogged: Arc<AtomicU64>,
    /// Payload bytes of packets handed to a session: datagrams when sent, reliable frames when
    /// their write to the stream completes.
    pub sent_bytes: Arc<AtomicU64>,
    /// Packets handed to a session, counted at the same point as `sent_bytes`.
    pub sent_packets: Arc<AtomicU64>,
    /// Sends a session refused.
    pub send_failures_rejected: AtomicU64,
    /// Sends for a peer that has no session.
    pub send_failures_unknown_peer: AtomicU64,
    /// Sends after the WebTransport thread had stopped.
    pub send_failures_host_stopped: AtomicU64,
    /// Reliable frames queued but never written: a failed write, every frame queued behind it, and
    /// every frame still queued when the session closed, before or during writing. They count as
    /// rejected sends.
    pub stream_write_failures: Arc<AtomicU64>,
    /// Microseconds each pass that drained the command queue took, kept until the server takes
    /// them.
    pub drain_samples: Mutex<Vec<u32>>,
    /// Commands the server has queued for the transport thread that it has not drained yet. Not
    /// cumulative: it rises on every send and falls on every drain.
    pub outbound_depth: AtomicI64,
}

impl Default for WtMetrics {
    fn default() -> Self {
        Self {
            datagrams_dropped_stale: AtomicU64::default(),
            datagrams_dropped_oversize: AtomicU64::default(),
            messages_dropped_oversize: AtomicU64::default(),
            peers_refused_full: AtomicU64::default(),
            sessions_backlogged: Arc::default(),
            sent_bytes: Arc::default(),
            sent_packets: Arc::default(),
            send_failures_rejected: AtomicU64::default(),
            send_failures_unknown_peer: AtomicU64::default(),
            send_failures_host_stopped: AtomicU64::default(),
            stream_write_failures: Arc::default(),
            drain_samples: Mutex::new(Vec::with_capacity(Self::DRAIN_SAMPLES)),
            outbound_depth: AtomicI64::default(),
        }
    }
}

impl WtMetrics {
    /// Drain samples held between the server's reads.
    pub const DRAIN_SAMPLES: usize = 4096;

    /// Counts one sent packet of `bytes` payload.
    fn sent(&self, bytes: usize) {
        self.sent_bytes
            .fetch_add(crate::casts::len_u64(bytes), Ordering::Relaxed);
        self.sent_packets.fetch_add(1, Ordering::Relaxed);
    }

    /// Keeps a drain pass's duration for the server to record; a full buffer drops it.
    pub(crate) fn record_drain(&self, micros: u32) {
        let mut samples = self.drain_samples.lock();
        if samples.len() < Self::DRAIN_SAMPLES {
            samples.push(micros);
        }
    }

    /// Moves the samples into `into` (which must be empty) and leaves the buffer empty with its
    /// capacity, so neither side allocates.
    pub(crate) fn take_drain_samples(&self, into: &mut Vec<u32>) {
        std::mem::swap(&mut *self.drain_samples.lock(), into);
    }
}

/// The smoothed round-trip time of each WebTransport peer's connection in microseconds, by slot.
/// The transport thread writes it (when a peer connects, then every
/// [`RTT_SAMPLE_INTERVAL`]) and the server reads it.
#[derive(Debug, Default)]
struct RttBoard(Mutex<HashMap<u32, u64>>);

impl RttBoard {
    fn set(&self, peer: u32, micros: u64) {
        self.0.lock().insert(peer, micros);
    }

    fn remove(&self, peer: u32) {
        self.0.lock().remove(&peer);
    }

    fn get(&self, peer: u32) -> Option<Duration> {
        self.0.lock().get(&peer).copied().map(Duration::from_micros)
    }

    /// Reads every session's round-trip time from `quic`, then takes the lock once to store them,
    /// so the server's reads never wait on QUIC.
    fn refresh(&self, quic: &QuicHost, quic_by_peer: &HashMap<u32, u64>) {
        let readings: Vec<(u32, u64)> = quic_by_peer
            .iter()
            .filter_map(|(&peer, &connection)| Some((peer, quic.rtt_us(connection)?)))
            .collect();
        self.0.lock().extend(readings);
    }
}

enum Outbound {
    Send {
        peer: u32,
        packet: Packet,
        /// The session a reliable packet was sent to, and what counts it there.
        queued: Option<(u64, Charge)>,
    },
    Application {
        peer: u32,
        connection: u64,
        packet: Packet,
        permit: ApplicationPermit,
        queued: Option<Charge>,
    },
    Disconnect {
        peer: u32,
        reason: u32,
    },
    RefuseConnection {
        connection: u64,
        reason: u32,
    },
}

#[derive(Clone)]
struct ApplicationPeer {
    connection: u64,
    budget: ApplicationBudget,
}

struct ApplicationSenders {
    global: ApplicationGlobal,
    peers: DashMap<u32, ApplicationPeer>,
}

pub struct WtHost {
    outbound_tx: StdSender<Outbound>,
    local_addr: SocketAddr,
    metrics: Arc<WtMetrics>,
    rtt: Arc<RttBoard>,
    application: Arc<ApplicationSenders>,
    queues: SessionQueues,
    max_message_bytes: usize,
    max_datagram_bytes: usize,
}

/// A slot as its PeerId.
#[allow(
    clippy::cast_possible_truncation,
    reason = "WtHost::start bounds every slot below 65536"
)]
#[inline]
fn to_peer_id(slot: u32) -> PeerId {
    slot as PeerId
}

#[allow(
    clippy::cast_possible_truncation,
    reason = "WtHost::start bounds slot_base + slot_capacity by 65536"
)]
fn slot_capacity(capacity: usize) -> u32 {
    capacity as u32
}

impl WtHost {
    pub fn start(config: WtConfig) -> anyhow::Result<(WtHost, UnboundedReceiver<Event>)> {
        let ceiling = config.slot_base as u64 + config.slot_capacity as u64;
        if ceiling > u16::MAX as u64 + 1 {
            anyhow::bail!(
                "webtransport slot range [{}, {}) exceeds the PeerId (u16) space",
                config.slot_base,
                ceiling
            );
        }

        let metrics = Arc::new(WtMetrics::default());
        let quic = QuicHost::new(QuicConfig {
            bind_addr: config.bind_addr,
            cert_pem: config.cert_pem.clone(),
            key_pem: config.key_pem.clone(),
            idle_timeout: QUIC_IDLE_TIMEOUT,
            stream_queue: STREAM_QUEUE_LIMIT,
            stream_counters: StreamCounters {
                sent_bytes: metrics.sent_bytes.clone(),
                sent_packets: metrics.sent_packets.clone(),
                failures: metrics.stream_write_failures.clone(),
                backlogged: metrics.sessions_backlogged.clone(),
            },
        })
        .map_err(|e| anyhow::anyhow!("webtransport host bind: {e}"))?;
        let local_addr = quic.local_addr();
        let queues = quic.queues();

        let (events_tx, events_rx) = unbounded_channel::<Event>();
        let (outbound_tx, outbound_rx) = std::sync::mpsc::channel::<Outbound>();
        let thread_metrics = metrics.clone();
        let rtt = Arc::new(RttBoard::default());
        let thread_rtt = rtt.clone();
        let application = Arc::new(ApplicationSenders {
            global: ApplicationBudget::global(),
            peers: DashMap::new(),
        });
        let thread_application = application.clone();
        let max_message_bytes = config.max_message_bytes;
        let max_datagram_bytes = config.max_datagram_bytes;

        std::thread::Builder::new()
            .name("pulse-webtransport".into())
            .spawn(move || {
                run_loop(
                    quic,
                    config,
                    events_tx,
                    &outbound_rx,
                    thread_metrics.clone(),
                    thread_rtt,
                    thread_application,
                );
                discard_queued(outbound_rx, &thread_metrics);
            })?;

        Ok((
            WtHost {
                outbound_tx,
                local_addr,
                metrics,
                rtt,
                application,
                queues,
                max_message_bytes,
                max_datagram_bytes,
            },
            events_rx,
        ))
    }

    /// Queues `command` for the transport thread and counts it in the outbound depth until the
    /// thread drains it.
    fn enqueue(&self, command: Outbound) -> Result<(), std::sync::mpsc::SendError<Outbound>> {
        self.metrics.outbound_depth.fetch_add(1, Ordering::Relaxed);
        let sent = self.outbound_tx.send(command);
        if sent.is_err() {
            self.metrics.outbound_depth.fetch_sub(1, Ordering::Relaxed);
        }
        sent
    }

    /// Bytes of the global data and control send budgets held by queued application packets.
    pub(in crate::pulse::transport) fn application_budget_used(&self) -> (usize, usize) {
        self.application.global.used()
    }

    pub(in crate::pulse::transport) fn queues(&self) -> &SessionQueues {
        &self.queues
    }

    /// Bytes of the reliable frames that wait for `peer`; 0 for a slot with no session.
    pub(in crate::pulse::transport) fn queued_for(&self, peer: u32) -> usize {
        let session = self.application.peers.get(&peer).map(|p| p.connection);
        session.map_or(0, |session| self.queues.queued_for(session))
    }

    pub(in crate::pulse::transport) fn link_behind(&self, peer: u32) -> bool {
        let session = self.application.peers.get(&peer).map(|p| p.connection);
        session.is_some_and(|session| self.queues.link_behind(session))
    }

    /// Counts a reliable `packet` for `session` before the WebTransport thread takes it; `None`
    /// when the session has closed.
    fn charge(&self, session: u64, packet: &Packet) -> Option<Charge> {
        let frame = STREAM_HEADER_SIZE + packet.data.len();
        self.queues.charge(session, frame)
    }

    /// Hands `packet` to the WebTransport thread; `false` when the thread had stopped.
    pub fn send(&self, peer: u32, packet: Packet) -> bool {
        let queued = if packet.channel == CHANNEL_RELIABLE {
            let session = self.application.peers.get(&peer).map(|p| p.connection);
            session.and_then(|id| Some((id, self.charge(id, &packet)?)))
        } else {
            None
        };
        let command = Outbound::Send {
            peer,
            packet,
            queued,
        };
        if self.enqueue(command).is_err() {
            self.metrics
                .send_failures_host_stopped
                .fetch_add(1, Ordering::Relaxed);
            return false;
        }
        true
    }

    pub fn send_application(&self, peer: u32, packet: Packet) -> std::io::Result<()> {
        self.queue_application(peer, packet, false)
    }

    pub(in crate::pulse::transport) fn queue_application(
        &self,
        peer: u32,
        packet: Packet,
        control: bool,
    ) -> std::io::Result<()> {
        let cap = if packet.channel == CHANNEL_RELIABLE {
            self.max_message_bytes
        } else {
            self.max_datagram_bytes
        };
        if packet.data.len() > cap {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "application packet exceeds transport limit",
            ));
        }
        let destination = self
            .application
            .peers
            .get(&peer)
            .map(|entry| entry.value().clone())
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::NotConnected,
                    "application peer unavailable",
                )
            })?;
        let permit = destination.budget.reserve(packet.data.len() + 4, control)?;
        let queued = if packet.channel == CHANNEL_RELIABLE {
            self.charge(destination.connection, &packet)
        } else {
            None
        };
        self.enqueue(Outbound::Application {
            peer,
            connection: destination.connection,
            packet,
            permit,
            queued,
        })
        .map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "application transport closed",
            )
        })
    }

    pub fn disconnect(&self, peer: u32, reason: u32) {
        let _ = self.enqueue(Outbound::Disconnect { peer, reason });
    }

    pub(in crate::pulse::transport) fn refuse_connection(&self, connection: u64, reason: u32) {
        let _ = self.enqueue(Outbound::RefuseConnection { connection, reason });
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// The smoothed round-trip time of `peer`'s connection as the transport thread last read it;
    /// `None` for a slot with no session.
    pub(in crate::pulse::transport) fn peer_rtt(&self, peer: u32) -> Option<Duration> {
        self.rtt.get(peer)
    }

    pub fn metrics(&self) -> Arc<WtMetrics> {
        self.metrics.clone()
    }

    pub(in crate::pulse::transport) fn counters(&self) -> &WtMetrics {
        &self.metrics
    }
}

struct WtSession {
    our_peer: u32,
    reader: StreamFrameReader,
    deduper: DatagramDeduper,
}

/// Takes the commands left in the queue off the outbound depth and closes the queue, so the gauge
/// does not keep reporting commands that will never run. A send after the close fails and
/// `enqueue` rolls its count back. This narrows the race rather than removing it: a send that lands
/// between the count and the close is discarded without being subtracted, so the gauge can stay
/// high by the number of such sends after the thread stops.
fn discard_queued(outbound_rx: StdReceiver<Outbound>, metrics: &WtMetrics) {
    let left = outbound_rx.try_iter().count();
    drop(outbound_rx);
    metrics
        .outbound_depth
        .fetch_sub(i64::try_from(left).unwrap_or(i64::MAX), Ordering::Relaxed);
}

fn run_loop(
    mut quic: QuicHost,
    config: WtConfig,
    events_tx: UnboundedSender<Event>,
    outbound_rx: &StdReceiver<Outbound>,
    metrics: Arc<WtMetrics>,
    rtt: Arc<RttBoard>,
    application: Arc<ApplicationSenders>,
) {
    let mut sessions = Sessions {
        by_quic: HashMap::new(),
        quic_by_peer: HashMap::new(),
        free_slots: (config.slot_base..config.slot_base + slot_capacity(config.slot_capacity))
            .rev()
            .collect(),
        application,
        rtt,
    };

    let timeout = Duration::from_millis(config.service_timeout_ms);
    let mut next_rtt_refresh = std::time::Instant::now() + RTT_SAMPLE_INTERVAL;

    loop {
        let now = std::time::Instant::now();
        if now >= next_rtt_refresh {
            sessions.rtt.refresh(&quic, &sessions.quic_by_peer);
            next_rtt_refresh = now + RTT_SAMPLE_INTERVAL;
        }
        let mut drain_started = None;
        while let Ok(cmd) = outbound_rx.try_recv() {
            metrics.outbound_depth.fetch_sub(1, Ordering::Relaxed);
            drain_started.get_or_insert_with(std::time::Instant::now);
            match cmd {
                Outbound::Application {
                    peer,
                    connection,
                    packet,
                    permit,
                    queued,
                } => {
                    if sessions.quic_by_peer.get(&peer) != Some(&connection) {
                        metrics
                            .send_failures_unknown_peer
                            .fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                    if packet.channel == CHANNEL_RELIABLE {
                        let frame = bytes::Bytes::from_owner(ApplicationPayload {
                            bytes: stream_frame(&packet.data).into(),
                            _permit: permit,
                        });
                        // Counted as sent by the stream writer once the write completes.
                        let outcome = queued.map_or(SendOutcome::NoPeer, |charge| {
                            quic.send_stream_bytes(connection, frame, charge)
                        });
                        if outcome == SendOutcome::Refused {
                            quic.disconnect(connection, DisconnectReason::Graceful.code());
                        }
                        count_queued(&metrics, outcome);
                    } else {
                        let position = false;
                        let outcome = quic.send_datagram(connection, &packet.data, position);
                        count_send(&metrics, outcome, packet.data.len());
                    }
                }
                Outbound::Disconnect { peer, reason } => {
                    if let Some(&qid) = sessions.quic_by_peer.get(&peer) {
                        quic.disconnect(qid, reason);
                    }
                }
                Outbound::RefuseConnection { connection, reason } => {
                    quic.disconnect(connection, reason);
                }
                Outbound::Send {
                    peer,
                    packet,
                    queued,
                } => {
                    let Some(&qid) = sessions.quic_by_peer.get(&peer) else {
                        metrics
                            .send_failures_unknown_peer
                            .fetch_add(1, Ordering::Relaxed);
                        continue;
                    };
                    if packet.channel == CHANNEL_RELIABLE {
                        if packet.data.len() > config.max_message_bytes {
                            metrics
                                .messages_dropped_oversize
                                .fetch_add(1, Ordering::Relaxed);
                            tracing::error!(
                                peer,
                                size = packet.data.len(),
                                cap = config.max_message_bytes,
                                "webtransport: reliable message exceeds max_message_bytes -- dropped"
                            );
                        } else {
                            // Counted as sent by the stream writer once the write completes.
                            let outcome = queued.map_or(SendOutcome::NoPeer, |(id, charge)| {
                                quic.send_stream_bytes(id, stream_frame(&packet.data), charge)
                            });
                            count_queued(&metrics, outcome);
                        }
                    } else if packet.data.len() > config.max_datagram_bytes {
                        metrics
                            .datagrams_dropped_oversize
                            .fetch_add(1, Ordering::Relaxed);
                        tracing::error!(
                            peer,
                            size = packet.data.len(),
                            cap = config.max_datagram_bytes,
                            "webtransport: unreliable message exceeds datagram cap -- dropped"
                        );
                    } else {
                        // Only the relay sends other unreliable messages.
                        let position = true;
                        let outcome = quic.send_datagram(qid, &packet.data, position);
                        count_send(&metrics, outcome, packet.data.len());
                    }
                }
            }
        }
        if let Some(started) = drain_started {
            metrics.record_drain(crate::casts::micros_u32(started.elapsed()));
        }

        let Some(event) = quic.service(timeout) else {
            if events_tx.is_closed() {
                shutdown_graceful(&quic, &sessions.by_quic);
                return;
            }
            continue;
        };

        let forwarded = match event {
            QuicEvent::Connect {
                peer_id,
                remote_addr,
            } => handle_connect(
                &mut quic,
                &config,
                &metrics,
                &mut sessions,
                &events_tx,
                peer_id,
                remote_addr,
            ),
            QuicEvent::StreamData { peer_id, data } => {
                handle_stream(&mut sessions.by_quic, &events_tx, peer_id, &data)
            }
            QuicEvent::Datagram { peer_id, data } => {
                handle_datagram(&metrics, &mut sessions.by_quic, &events_tx, peer_id, &data)
            }
            QuicEvent::Disconnect { peer_id, .. } => {
                handle_disconnect(&mut sessions, &events_tx, peer_id)
            }
        };

        if forwarded.is_err() {
            shutdown_graceful(&quic, &sessions.by_quic);
            return;
        }
    }
}

/// Counts a datagram handed to a session, or the failure of one. A peer with no session is
/// `unknown_peer`, as when the thread has already released it; a session that refuses is
/// `rejected`.
fn count_send(metrics: &WtMetrics, outcome: SendOutcome, payload_bytes: usize) {
    if outcome == SendOutcome::Sent {
        metrics.sent(payload_bytes);
    } else {
        count_queued(metrics, outcome);
    }
}

/// Counts the failure of a send, if any. A reliable frame that was queued is counted as sent by
/// the stream writer once its write completes, so `Sent` counts nothing here.
fn count_queued(metrics: &WtMetrics, outcome: SendOutcome) {
    match outcome {
        SendOutcome::Sent => {}
        SendOutcome::NoPeer => {
            metrics
                .send_failures_unknown_peer
                .fetch_add(1, Ordering::Relaxed);
        }
        SendOutcome::Refused => {
            metrics
                .send_failures_rejected
                .fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn shutdown_graceful(quic: &QuicHost, by_quic: &HashMap<u64, WtSession>) {
    for &qid in by_quic.keys() {
        quic.disconnect(qid, DisconnectReason::Graceful.code());
    }
}

const CHANNEL_RELIABLE: u8 = 0;
const CHANNEL_UNSEQUENCED: u8 = 2;

type Forward = Result<(), ()>;

struct Sessions {
    by_quic: HashMap<u64, WtSession>,
    quic_by_peer: HashMap<u32, u64>,
    free_slots: Vec<u32>,
    application: Arc<ApplicationSenders>,
    rtt: Arc<RttBoard>,
}

fn send_event(events_tx: &UnboundedSender<Event>, event: Event) -> Forward {
    events_tx.send(event).map_err(|_| ())
}

fn handle_connect(
    quic: &mut QuicHost,
    config: &WtConfig,
    metrics: &WtMetrics,
    sessions: &mut Sessions,
    events_tx: &UnboundedSender<Event>,
    peer_id: u64,
    remote_addr: String,
) -> Forward {
    let Sessions {
        by_quic,
        quic_by_peer,
        free_slots,
        application,
        rtt,
    } = sessions;
    let Some(slot) = free_slots.pop() else {
        metrics.peers_refused_full.fetch_add(1, Ordering::Relaxed);
        tracing::warn!(%remote_addr, "webtransport: peer pool exhausted -- refusing");
        quic.disconnect(peer_id, config.server_full_reason);
        return Ok(());
    };
    by_quic.insert(
        peer_id,
        WtSession {
            our_peer: slot,
            reader: StreamFrameReader::new(config.max_message_bytes),
            deduper: DatagramDeduper::default(),
        },
    );
    quic_by_peer.insert(slot, peer_id);
    if let Some(micros) = quic.rtt_us(peer_id) {
        rtt.set(slot, micros);
    }
    application.peers.insert(
        slot,
        ApplicationPeer {
            connection: peer_id,
            budget: ApplicationBudget::new(application.global.clone()),
        },
    );
    tracing::debug!(peer = slot, %remote_addr, "webtransport peer connected");
    send_event(
        events_tx,
        Event::Connect {
            peer: to_peer_id(slot),
            ip: Some(parse_ip(&remote_addr)),
            webtransport_connection: Some(peer_id),
        },
    )
}

fn handle_stream(
    by_quic: &mut HashMap<u64, WtSession>,
    events_tx: &UnboundedSender<Event>,
    peer_id: u64,
    data: &[u8],
) -> Forward {
    let Some(session) = by_quic.get_mut(&peer_id) else {
        return Ok(());
    };
    let peer = session.our_peer;
    session.reader.append(data);
    loop {
        match session.reader.try_read() {
            Ok(Some(msg)) => {
                send_event(
                    events_tx,
                    Event::Receive {
                        peer: to_peer_id(peer),
                        channel: CHANNEL_RELIABLE,
                        packet: Packet::reliable(CHANNEL_RELIABLE, msg),
                    },
                )?;
            }
            Ok(None) => return Ok(()),
            Err(overrun) if overrun.ends_session() => {
                return send_event(
                    events_tx,
                    Event::Oversized {
                        peer: to_peer_id(peer),
                    },
                );
            }
            // The reader skips the payload; the frames after it are still read.
            Err(_overrun) => send_event(
                events_tx,
                Event::Corrupt {
                    peer: to_peer_id(peer),
                },
            )?,
        }
    }
}

fn handle_datagram(
    metrics: &WtMetrics,
    by_quic: &mut HashMap<u64, WtSession>,
    events_tx: &UnboundedSender<Event>,
    peer_id: u64,
    data: &[u8],
) -> Forward {
    let Some(session) = by_quic.get_mut(&peer_id) else {
        return Ok(());
    };
    let peer = session.our_peer;
    let Some((channel_id, seq, payload)) = parse_datagram(data) else {
        return send_event(
            events_tx,
            Event::Corrupt {
                peer: to_peer_id(peer),
            },
        );
    };
    if channel_id == CHANNEL_SEQUENCED && !session.deduper.should_accept(channel_id, seq) {
        metrics
            .datagrams_dropped_stale
            .fetch_add(1, Ordering::Relaxed);
        return Ok(());
    }
    let packet = if channel_id == CHANNEL_UNSEQUENCED {
        Packet::unsequenced(channel_id, payload.to_vec())
    } else {
        Packet::unreliable(channel_id, payload.to_vec())
    };
    send_event(
        events_tx,
        Event::Receive {
            peer: to_peer_id(peer),
            channel: channel_id,
            packet,
        },
    )
}

fn handle_disconnect(
    sessions: &mut Sessions,
    events_tx: &UnboundedSender<Event>,
    peer_id: u64,
) -> Forward {
    let Sessions {
        by_quic,
        quic_by_peer,
        free_slots,
        application,
        rtt,
    } = sessions;
    let Some(session) = by_quic.remove(&peer_id) else {
        return Ok(());
    };
    quic_by_peer.remove(&session.our_peer);
    rtt.remove(session.our_peer);
    application.peers.remove(&session.our_peer);
    free_slots.push(session.our_peer);
    tracing::debug!(peer = session.our_peer, "webtransport peer disconnected");
    send_event(
        events_tx,
        Event::Disconnect {
            peer: to_peer_id(session.our_peer),
        },
    )
}

fn parse_ip(remote_addr: &str) -> String {
    remote_addr
        .parse::<SocketAddr>()
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|_| remote_addr.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::transport::packet::PacketFlags;
    use crate::pulse::transport::send_queue::PeerQueue;

    /// A host whose command queue nobody drains.
    fn undrained() -> (WtHost, StdReceiver<Outbound>) {
        let (outbound_tx, outbound_rx) = std::sync::mpsc::channel();
        let host = WtHost {
            outbound_tx,
            local_addr: "127.0.0.1:0".parse().unwrap(),
            metrics: Arc::new(WtMetrics::default()),
            rtt: Arc::new(RttBoard::default()),
            application: Arc::new(ApplicationSenders {
                global: ApplicationBudget::global(),
                peers: DashMap::new(),
            }),
            queues: SessionQueues::empty(),
            max_message_bytes: 4096,
            max_datagram_bytes: 1200,
        };
        (host, outbound_rx)
    }

    fn depth(host: &WtHost) -> i64 {
        host.counters().outbound_depth.load(Ordering::Relaxed)
    }

    #[tokio::test]
    async fn queued_application_packets_keep_their_connection_across_slot_reuse() {
        let (host, commands) = undrained();
        let connect = |connection| {
            host.application.peers.insert(
                1,
                ApplicationPeer {
                    connection,
                    budget: ApplicationBudget::new(host.application.global.clone()),
                },
            );
        };
        let send = || {
            host.send_application(
                1,
                Packet {
                    channel: CHANNEL_RELIABLE,
                    flags: PacketFlags(0),
                    data: bytes::Bytes::from_static(b"x"),
                },
            )
        };
        connect(10);
        send().unwrap();
        host.application.peers.remove(&1);
        assert_eq!(send().unwrap_err().kind(), std::io::ErrorKind::NotConnected);
        connect(11);
        send().unwrap();

        for expected in [10, 11] {
            assert!(matches!(
                commands.try_recv(),
                Ok(Outbound::Application { peer: 1, connection, .. }) if connection == expected
            ));
        }
    }

    #[tokio::test]
    async fn webtransport_queue_depth_reports_undrained_commands() {
        let (host, commands) = undrained();
        assert_eq!(depth(&host), 0);

        host.disconnect(1, 0);
        host.refuse_connection(7, 0);
        let packet = Packet {
            channel: 0,
            flags: PacketFlags(0),
            data: bytes::Bytes::from_static(b"x"),
        };
        assert!(host.send(2, packet));
        assert_eq!(depth(&host), 3);

        // A command the stopped thread cannot take is not queued, so it does not count.
        drop(commands);
        host.disconnect(3, 0);
        assert_eq!(depth(&host), 3);
    }

    #[tokio::test]
    async fn commands_left_when_the_thread_stops_leave_the_depth() {
        let (host, commands) = undrained();
        host.disconnect(1, 0);
        host.refuse_connection(7, 0);
        assert_eq!(depth(&host), 2);

        discard_queued(commands, host.counters());
        assert_eq!(depth(&host), 0);

        // The queue is closed by then: a later send fails and leaves no count behind.
        host.disconnect(3, 0);
        assert!(!host.send(
            4,
            Packet {
                channel: 0,
                flags: PacketFlags(0),
                data: bytes::Bytes::from_static(b"x"),
            }
        ));
        assert_eq!(depth(&host), 0);
    }

    #[test]
    fn a_send_to_a_peer_with_no_session_is_counted_as_unknown_peer() {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let quic = QuicHost::new(QuicConfig {
            bind_addr: "127.0.0.1:0".parse().unwrap(),
            cert_pem: cert.cert.pem(),
            key_pem: cert.signing_key.serialize_pem(),
            idle_timeout: QUIC_IDLE_TIMEOUT,
            stream_queue: STREAM_QUEUE_LIMIT,
            stream_counters: StreamCounters::default(),
        })
        .unwrap();
        let metrics = WtMetrics::default();

        count_send(&metrics, quic.send_datagram(5, b"datagram", true), 8);
        let charge = PeerQueue::new(Arc::default(), 0).charge(5);
        count_queued(&metrics, quic.send_stream_bytes(5, &b"frame"[..], charge));

        assert_eq!(
            metrics.send_failures_unknown_peer.load(Ordering::Relaxed),
            2
        );
        assert_eq!(metrics.send_failures_rejected.load(Ordering::Relaxed), 0);
        assert_eq!(metrics.sent_packets.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn a_missing_peer_is_unknown_and_a_refusal_is_rejected() {
        let metrics = WtMetrics::default();

        count_send(&metrics, SendOutcome::Sent, 10);
        assert_eq!(metrics.sent_packets.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.sent_bytes.load(Ordering::Relaxed), 10);
        count_queued(&metrics, SendOutcome::Sent);
        assert_eq!(
            metrics.send_failures_unknown_peer.load(Ordering::Relaxed),
            0
        );
        assert_eq!(metrics.send_failures_rejected.load(Ordering::Relaxed), 0);

        count_send(&metrics, SendOutcome::NoPeer, 10);
        count_queued(&metrics, SendOutcome::NoPeer);
        assert_eq!(
            metrics.send_failures_unknown_peer.load(Ordering::Relaxed),
            2
        );
        assert_eq!(metrics.send_failures_rejected.load(Ordering::Relaxed), 0);

        count_send(&metrics, SendOutcome::Refused, 10);
        count_queued(&metrics, SendOutcome::Refused);
        assert_eq!(metrics.send_failures_rejected.load(Ordering::Relaxed), 2);
        assert_eq!(
            metrics.send_failures_unknown_peer.load(Ordering::Relaxed),
            2
        );
        assert_eq!(metrics.sent_packets.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn a_send_after_the_thread_stopped_returns_false_and_counts_host_stopped() {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let (host, events) = WtHost::start(WtConfig {
            bind_addr: "127.0.0.1:0".parse().unwrap(),
            cert_pem: cert.cert.pem(),
            key_pem: cert.signing_key.serialize_pem(),
            slot_base: 100,
            slot_capacity: 1,
            max_message_bytes: 4096,
            max_datagram_bytes: 1200,
            service_timeout_ms: 1,
            server_full_reason: 6,
        })
        .unwrap();
        let packet = || Packet::reliable(CHANNEL_RELIABLE, vec![1; 4]);
        assert!(host.send(100, packet()), "the thread is running");
        assert_eq!(
            host.metrics
                .send_failures_host_stopped
                .load(Ordering::Relaxed),
            0
        );

        // The thread stops once nobody listens to its events.
        drop(events);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while host.send(100, packet()) {
            assert!(
                std::time::Instant::now() < deadline,
                "the thread never stopped"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!host.send(100, packet()));
        assert!(!host.send(100, packet()));
        assert_eq!(
            host.metrics
                .send_failures_host_stopped
                .load(Ordering::Relaxed),
            3,
            "each refused send counts once"
        );
    }
}
