// Decodes untrusted input: malformed bytes must not panic.
#![deny(clippy::indexing_slicing, clippy::expect_used)]
// from: catalyrst/third_party/web_transport/src/host.rs (decentraland/rust-web-transport c5416501 + web_transport.patch; Apache-2.0, LICENSE in that tree)
//! The WebTransport host: binds a QUIC endpoint, accepts WebTransport sessions, and pumps
//! the reliable bidi stream and unreliable datagrams to/from a synchronously-polled event
//! queue. Mirrors ENet's `enet_host_service` model so the .NET threading model is unchanged.
//!
//! This crate is a *generic* byte pipe: it does no framing or sequencing. Pulse channel
//! semantics (length framing on the stream, datagram sequencing/dedup) live in the C# layer.

use dashmap::DashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::time::Duration;

use bytes::Bytes;
use tokio::runtime::Runtime;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio_util::sync::CancellationToken;
use web_transport_quinn::{Request, Session, quinn};

use super::framing::STREAM_HEADER_SIZE;
use crate::pulse::server::DEFAULT_MAX_PEERS;
use crate::pulse::transport::send_queue::{Charge, PeerQueue, Queued};

/// Buffer size for a single reliable-stream read. Raw chunks are forwarded as-is.
const STREAM_READ_BUF: usize = 16 * 1024;
const STREAM_SEND_WINDOW: u64 = 64 * 1024;

/// Bidirectional streams a client may hold open: the HTTP/3 CONNECT stream that carries the
/// session and the one reliable stream Pulse reads, with headroom for a client that opens
/// another. The host never accepts a second Pulse stream; [`CONNECTION_RECEIVE_WINDOW`] caps
/// what unread ones hold.
const MAX_CONCURRENT_BIDI_STREAMS: u32 = 4;
/// Unidirectional streams a client may hold open: the HTTP/3 control stream and the two QPACK
/// streams (RFC 9114 section 6.2), plus room for reserved stream types a browser may open
/// first, in any order. Pulse itself uses none; [`CONNECTION_RECEIVE_WINDOW`] caps what they
/// hold.
const MAX_CONCURRENT_UNI_STREAMS: u32 = 16;
/// Per-stream receive window: sixteen default-size (4 KiB) Pulse messages in flight. The
/// reliable stream is drained as it arrives, so this bounds what an unread stream can hold.
const STREAM_RECEIVE_WINDOW: u32 = 64 * 1024;
/// Receive window shared by every stream of one connection: the cap on stream data a
/// connection buffers, however many streams it opens.
const CONNECTION_RECEIVE_WINDOW: u32 = 4 * STREAM_RECEIVE_WINDOW;
/// Inbound datagrams buffered before the oldest is dropped: about fifty 1200-byte Pulse
/// datagrams. The maximum datagram frame size it advertises stays at its 65535-byte cap.
const DATAGRAM_RECEIVE_BUFFER: usize = 64 * 1024;
/// Outbound datagrams buffered before the oldest is dropped, which costs a resync: room for every
/// other player to move in one tick (`simulation/tests/join_burst.rs`).
pub(crate) const DATAGRAM_SEND_BUFFER: usize = DEFAULT_MAX_PEERS * 128;
/// What quinn counts for a queued datagram besides its payload, and the session id ahead of it.
pub(crate) const QUEUED_DATAGRAM_OVERHEAD: usize = size_of::<Bytes>() + 1;
/// How long a connection may stay silent before it is closed (the QUIC default, stated
/// explicitly).
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// Settings for constructing a [`Host`].
pub struct HostConfig {
    /// UDP socket address to bind the QUIC endpoint to. Use port `0` to let the OS choose.
    pub bind_addr: SocketAddr,
    /// PEM-encoded certificate chain.
    pub cert_pem: String,
    /// PEM-encoded PKCS#8 / SEC1 private key.
    pub key_pem: String,
    /// How long a connection may stay silent before it is closed; [`IDLE_TIMEOUT`] in
    /// production.
    pub idle_timeout: Duration,
    pub stream_queue: StreamQueueLimit,
    /// Where the reliable-stream writer counts what it wrote and what it could not.
    pub stream_counters: StreamCounters,
}

/// What reliable frames may take in memory while their client has not read enough to let them be
/// written. A session past the limit loses its queue at once and is closed.
#[derive(Debug, Clone, Copy)]
pub struct StreamQueueLimit {
    /// Bytes one session may have queued.
    pub bytes: usize,
    /// The application error code a session past the limit, or one [`SessionQueues::abandon`]
    /// ends, is closed with.
    pub close_code: u32,
}

/// Counters the reliable-stream writer adds to, shared with whoever reads them.
#[derive(Debug, Clone, Default)]
pub struct StreamCounters {
    /// Payload bytes of frames written to the stream.
    pub sent_bytes: Arc<AtomicU64>,
    /// Frames written to the stream.
    pub sent_packets: Arc<AtomicU64>,
    /// Frames that were not written: the one whose write failed, and every frame still queued
    /// when the stream stopped.
    pub failures: Arc<AtomicU64>,
    /// Sessions closed because their queue was abandoned.
    pub backlogged: Arc<AtomicU64>,
}

/// What became of a send handed to [`Host`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    /// The session took the packet (a reliable frame still has to be written).
    Sent,
    /// The peer has no session any more, as when it has just left.
    NoPeer,
    /// The peer's session exists but refused the packet.
    Refused,
}

/// Errors returned by [`Host::new`].
#[derive(Debug)]
pub enum HostError {
    /// The certificate or key PEM could not be parsed.
    Cert(String),
    /// The QUIC endpoint could not be created or bound.
    Endpoint(String),
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HostError::Cert(m) => write!(f, "certificate error: {m}"),
            HostError::Endpoint(m) => write!(f, "endpoint error: {m}"),
        }
    }
}

impl std::error::Error for HostError {}

/// An event drained from the host, mirroring ENet's `enet_host_service` event model.
#[derive(Debug, Clone)]
pub enum Event {
    /// A new WebTransport session was established. `remote_addr` is the peer's `ip:port`.
    Connect { peer_id: u64, remote_addr: String },
    /// A session ended (peer closed, transport error, or local disconnect).
    Disconnect { peer_id: u64, reason: u32 },
    /// Raw bytes arrived on the peer's reliable bidi stream (unframed).
    StreamData { peer_id: u64, data: Bytes },
    /// An unreliable datagram arrived from the peer.
    Datagram { peer_id: u64, data: Bytes },
}

/// Commands sent from the polling thread into a connection's async task.
enum PeerCommand {
    /// Write raw bytes to the peer's reliable bidi stream.
    Stream(Queued<Bytes>),
}

/// What a queued frame takes besides its bytes: its place in the queue and its allocation.
pub(crate) const QUEUED_FRAME_OVERHEAD: usize = size_of::<Queued<Bytes>>() + 16;

/// Per-connection state retained by the host so the polling thread can send to a peer.
struct PeerHandle {
    /// A clone of the session, used for the sync send-datagram / rtt / close paths.
    session: Session,
    /// Its datagram space while nothing waits.
    datagram_space: usize,
    /// Bytes of the other datagrams queued since the last position. QUIC sends, and drops, the
    /// oldest first, so a position waits only while more than these do.
    after_position: AtomicUsize,
    /// Channel into the connection's writer task for the async reliable-stream path.
    cmd_tx: UnboundedSender<PeerCommand>,
    queue: Arc<PeerQueue>,
    /// Makes the writer task drop the queue, without waiting for the connection to close.
    abandoned: CancellationToken,
}

impl PeerHandle {
    fn send_datagram(&self, data: &[u8], position: bool) -> SendOutcome {
        let sent = self.session.send_datagram(Bytes::copy_from_slice(data));
        if sent.is_err() {
            return SendOutcome::Refused;
        }
        if position {
            self.after_position.store(0, Ordering::Relaxed);
        } else {
            let bytes = data.len() + QUEUED_DATAGRAM_OVERHEAD;
            self.after_position.fetch_add(bytes, Ordering::Relaxed);
        }
        SendOutcome::Sent
    }
}

/// The reliable queues of all sessions, for any thread to look at and to end one.
#[derive(Clone)]
pub(crate) struct SessionQueues {
    peers: Arc<DashMap<u64, PeerHandle>>,
    total: Arc<AtomicUsize>,
    close_code: u32,
    backlogged: Arc<AtomicU64>,
    runtime: tokio::runtime::Handle,
}

impl SessionQueues {
    #[cfg(test)]
    pub(super) fn empty() -> Self {
        Self {
            peers: Arc::default(),
            total: Arc::default(),
            close_code: 0,
            backlogged: Arc::default(),
            runtime: tokio::runtime::Handle::current(),
        }
    }

    /// Bytes counted for a session until the returned value is dropped, whatever becomes of it.
    #[cfg(test)]
    pub(crate) fn hold(&self, peer_id: u64, bytes: usize) -> Queued<Bytes> {
        let queue = self.peers.get(&peer_id).unwrap().queue.clone();
        Queued::new(Bytes::from(vec![0; bytes]), queue)
    }

    /// Bytes queued for all sessions, also for one that has ended and not freed its queue yet.
    pub(crate) fn bytes(&self) -> usize {
        self.total.load(Ordering::Relaxed)
    }

    /// Bytes queued for one session; 0 when it has closed.
    pub(crate) fn queued_for(&self, peer_id: u64) -> usize {
        self.peers
            .get(&peer_id)
            .map_or(0, |peer| peer.queue.bytes())
    }

    /// Counts a frame of `bytes` for a session from now on; `None` when it has closed.
    pub(crate) fn charge(&self, peer_id: u64, bytes: usize) -> Option<Charge> {
        let queue = self.peers.get(&peer_id)?.queue.clone();
        Some(queue.charge(bytes))
    }

    /// Whether a position still waits for a session's link. Until no datagram does, the reliable
    /// stream gets only the room they leave in a packet.
    pub(crate) fn link_behind(&self, peer_id: u64) -> bool {
        self.peers.get(&peer_id).is_some_and(|peer| {
            let space = peer.session.datagram_send_buffer_space();
            let waiting = peer.datagram_space.saturating_sub(space);
            waiting > peer.after_position.load(Ordering::Relaxed)
        })
    }

    /// The bytes queued for each session that has not been ended.
    pub(crate) fn live(&self) -> Vec<(u64, usize)> {
        self.peers
            .iter()
            .filter(|peer| !peer.abandoned.is_cancelled())
            .map(|peer| (*peer.key(), peer.queue.bytes()))
            .collect()
    }

    /// Closes a session and frees its queue. Does nothing for one already abandoned, whose queue
    /// is on its way out.
    pub(crate) fn abandon(&self, peer_id: u64) {
        // Exclusive, so that two threads never both find it not yet abandoned.
        let Some(handle) = self.peers.get_mut(&peer_id) else {
            return;
        };
        if handle.abandoned.is_cancelled() {
            return;
        }
        let queued = handle.queue.bytes();
        // The first close wins, and the writer task closes too once it sees the token.
        // `Session::close` must run inside a tokio runtime context.
        let _guard = self.runtime.enter();
        handle.session.close(self.close_code, b"");
        handle.abandoned.cancel();
        self.backlogged.fetch_add(1, Ordering::Relaxed);
        tracing::warn!(
            peer_id,
            queued,
            "webtransport: client reads its stream too slowly -- closing"
        );
    }
}

/// A running WebTransport server. Construct with [`Host::new`], then drive it by repeatedly
/// calling [`Host::service`] from a single dedicated thread (the ENet model). The other
/// methods may be called from that same thread between `service` calls.
pub struct Host {
    runtime: Option<Runtime>,
    events_rx: Receiver<Event>,
    peers: Arc<DashMap<u64, PeerHandle>>,
    local_addr: SocketAddr,
    queues: SessionQueues,
    queue_limit: usize,
}

impl Host {
    /// Bind the QUIC endpoint, start the tokio runtime, and begin accepting sessions.
    pub fn new(config: HostConfig) -> Result<Host, HostError> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .map_err(|e| HostError::Endpoint(e.to_string()))?;

        let (certs, key) = parse_pem(&config.cert_pem, &config.key_pem)?;
        let bind_addr = config.bind_addr;

        let server_config = server_config(certs, key, config.idle_timeout)?;
        let endpoint_config = quinn::EndpointConfig::default();
        let socket =
            std::net::UdpSocket::bind(bind_addr).map_err(|e| HostError::Endpoint(e.to_string()))?;
        // Binding a quinn endpoint needs a runtime context.
        let endpoint = runtime
            .block_on(async move {
                let runtime = quinn::default_runtime()
                    .ok_or_else(|| std::io::Error::other("no async runtime found"))?;
                quinn::Endpoint::new(endpoint_config, Some(server_config), socket, runtime)
            })
            .map_err(|e| HostError::Endpoint(e.to_string()))?;
        let server = web_transport_quinn::Server::new(endpoint);

        let local_addr = server
            .local_addr()
            .map_err(|e| HostError::Endpoint(e.to_string()))?;

        let (events_tx, events_rx) = std::sync::mpsc::channel::<Event>();
        let peers = Arc::new(DashMap::new());
        let accept_peers = peers.clone();
        let queues = SessionQueues {
            peers: peers.clone(),
            total: Arc::default(),
            close_code: config.stream_queue.close_code,
            backlogged: config.stream_counters.backlogged.clone(),
            runtime: runtime.handle().clone(),
        };
        let accept_total = queues.total.clone();
        let counters = config.stream_counters;

        // Accept loop: assign sequential peer ids and serve each session on its own task.
        crate::shared::task::spawn_on(runtime.handle(), async move {
            let mut server = server;
            let mut next_id: u64 = 1;
            while let Some(request) = server.accept().await {
                let peer_id = next_id;
                next_id += 1;
                crate::shared::task::spawn(serve_connection(
                    request,
                    peer_id,
                    events_tx.clone(),
                    accept_peers.clone(),
                    PeerQueue::new(accept_total.clone(), QUEUED_FRAME_OVERHEAD),
                    counters.clone(),
                ));
            }
        });

        Ok(Host {
            runtime: Some(runtime),
            events_rx,
            peers,
            local_addr,
            queues,
            queue_limit: config.stream_queue.bytes,
        })
    }

    pub(crate) fn queues(&self) -> SessionQueues {
        self.queues.clone()
    }

    /// The address the endpoint is bound to, with the OS-assigned port resolved.
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Block up to `timeout` for the next event, mirroring `enet_host_service`.
    /// Returns `None` if no event arrived within `timeout`.
    pub fn service(&mut self, timeout: Duration) -> Option<Event> {
        self.events_rx.recv_timeout(timeout).ok()
    }

    /// Queues raw bytes, counted by [`SessionQueues::charge`], for the peer's reliable bidi stream.
    /// Retains the byte owner's allocation and queue permits until the stream write completes.
    /// Closes a session whose queue is past the [`StreamQueueLimit`].
    pub(crate) fn send_stream_bytes(
        &self,
        peer_id: u64,
        data: impl Into<Bytes>,
        charge: Charge,
    ) -> SendOutcome {
        {
            let Some(handle) = self.peers.get(&peer_id) else {
                return SendOutcome::NoPeer;
            };
            if handle.abandoned.is_cancelled() {
                return SendOutcome::Refused;
            }
            // `charge` is in these bytes. A frame past the limit is not queued, or the writer
            // would count it as failed too.
            if handle.queue.bytes() <= self.queue_limit {
                let frame = Queued::charged(data.into(), charge);
                return match handle.cmd_tx.send(PeerCommand::Stream(frame)) {
                    Ok(()) => SendOutcome::Sent,
                    Err(_) => SendOutcome::Refused,
                };
            }
        }
        // `abandon` locks the entry for writing, so `handle` is gone by now.
        self.queues.abandon(peer_id);
        SendOutcome::Refused
    }

    /// Send an unreliable datagram to the peer, a `position` or another. `Refused` covers a session
    /// that rejects it (closed, too large).
    pub fn send_datagram(&self, peer_id: u64, data: &[u8], position: bool) -> SendOutcome {
        match self.peers.get(&peer_id) {
            Some(handle) => handle.send_datagram(data, position),
            None => SendOutcome::NoPeer,
        }
    }

    /// Close the peer's session with an application error code. Returns `false` if gone.
    pub fn disconnect(&self, peer_id: u64, reason: u32) -> bool {
        match self.peers.get(&peer_id) {
            Some(handle) => {
                // `Session::close` must run inside the tokio runtime context.
                if let Some(runtime) = self.runtime.as_ref() {
                    let _guard = runtime.enter();
                    handle.session.close(reason, b"");
                }
                true
            }
            None => false,
        }
    }

    /// Current smoothed RTT to the peer in microseconds, if still connected.
    pub fn rtt_us(&self, peer_id: u64) -> Option<u64> {
        self.peers
            .get(&peer_id)
            .map(|handle| crate::casts::micros(handle.session.rtt()))
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            // Don't block teardown indefinitely on in-flight connection tasks.
            runtime.shutdown_timeout(Duration::from_millis(200));
        }
    }
}

/// Establish one session, publish its lifecycle/data as [`Event`]s, and pump it until close.
async fn serve_connection(
    request: Request,
    peer_id: u64,
    events_tx: Sender<Event>,
    peers: Arc<DashMap<u64, PeerHandle>>,
    queue: Arc<PeerQueue>,
    counters: StreamCounters,
) {
    let session = match request.ok().await {
        Ok(session) => session,
        Err(_) => return,
    };
    session.set_send_window(STREAM_SEND_WINDOW);
    let remote_addr = session.remote_address().to_string();

    let (cmd_tx, cmd_rx) = unbounded_channel::<PeerCommand>();
    let abandoned = CancellationToken::new();
    peers.insert(
        peer_id,
        PeerHandle {
            datagram_space: session.datagram_send_buffer_space(),
            after_position: AtomicUsize::new(0),
            session: session.clone(),
            cmd_tx,
            queue,
            abandoned: abandoned.clone(),
        },
    );
    let _ = events_tx.send(Event::Connect {
        peer_id,
        remote_addr,
    });

    // Unreliable datagrams in.
    crate::shared::task::spawn(datagram_loop(session.clone(), peer_id, events_tx.clone()));
    // Reliable bidi stream: the peer opens it; we forward raw chunks and write queued bytes.
    crate::shared::task::spawn(stream_loop(
        session.clone(),
        peer_id,
        events_tx.clone(),
        cmd_rx,
        abandoned,
        counters,
    ));

    // This task is the disconnect monitor.
    let _ = session.closed().await;
    let _ = events_tx.send(Event::Disconnect { peer_id, reason: 0 });
    peers.remove(&peer_id);
}

/// Forward inbound datagrams as [`Event::Datagram`] until the session closes.
async fn datagram_loop(session: Session, peer_id: u64, events_tx: Sender<Event>) {
    while let Ok(data) = session.read_datagram().await {
        if events_tx.send(Event::Datagram { peer_id, data }).is_err() {
            break;
        }
    }
}

/// Accept the peer's reliable bidi stream, forward inbound chunks as [`Event::StreamData`],
/// and write outbound [`PeerCommand::Stream`] bytes.
async fn stream_loop(
    session: Session,
    peer_id: u64,
    events_tx: Sender<Event>,
    mut cmd_rx: UnboundedReceiver<PeerCommand>,
    abandoned: CancellationToken,
    counters: StreamCounters,
) {
    let accepted = tokio::select! {
        stream = session.accept_bi() => stream.ok(),
        () = ended(&session, &abandoned) => None,
    };
    let Some((send, mut recv)) = accepted else {
        // No stream will ever carry what is queued: count it as failed.
        fail_queued(&mut cmd_rx, &counters);
        return;
    };

    let reader = crate::shared::task::spawn(async move {
        let mut buf = vec![0u8; STREAM_READ_BUF];
        while let Ok(Some(n)) = recv.read(&mut buf).await {
            let Some(read) = buf.get(..n) else {
                break;
            };
            let data = Bytes::copy_from_slice(read);
            if events_tx.send(Event::StreamData { peer_id, data }).is_err() {
                break;
            }
        }
    });

    let mut writer = StreamWriter {
        send,
        session: &session,
        abandoned: &abandoned,
    };
    let ended = ended(&session, &abandoned);
    if !write_commands(cmd_rx, ended, &mut writer, &counters).await {
        session.close(0, b"stream write failed");
    }

    reader.abort();
}

/// Resolves once `session` has closed or its queue is abandoned.
async fn ended(session: &Session, abandoned: &CancellationToken) {
    tokio::select! {
        _ = session.closed() => {}
        () = abandoned.cancelled() => {}
    }
}

/// Where [`write_commands`] writes a frame; `false` means the write failed.
trait FrameWriter {
    async fn write(&mut self, bytes: &[u8]) -> bool;
}

/// The peer's reliable stream, written until the session closes.
struct StreamWriter<'a> {
    send: web_transport_quinn::SendStream,
    session: &'a Session,
    abandoned: &'a CancellationToken,
}

impl FrameWriter for StreamWriter<'_> {
    async fn write(&mut self, bytes: &[u8]) -> bool {
        tokio::select! {
            result = self.send.write_all(bytes) => result.is_ok(),
            () = ended(self.session, self.abandoned) => false,
        }
    }
}

/// Writes queued reliable frames in order until the channel closes, `closed` resolves or a write
/// fails. A frame counts as sent once its write completes. Whatever stops the loop, each frame
/// still queued is dropped and counted as a failure, as is the frame whose write failed. Returns
/// `false` when a write failed.
async fn write_commands<C, W: FrameWriter>(
    mut cmd_rx: UnboundedReceiver<PeerCommand>,
    closed: impl std::future::Future<Output = C>,
    writer: &mut W,
    counters: &StreamCounters,
) -> bool {
    tokio::pin!(closed);
    let mut healthy = true;
    loop {
        let command = tokio::select! {
            command = cmd_rx.recv() => command,
            _ = &mut closed => break,
        };
        let Some(PeerCommand::Stream(frame)) = command else {
            break;
        };
        let payload =
            crate::casts::len_u64(frame.as_ref().len().saturating_sub(STREAM_HEADER_SIZE));
        if writer.write(frame.as_ref()).await {
            counters.sent_bytes.fetch_add(payload, Ordering::Relaxed);
            counters.sent_packets.fetch_add(1, Ordering::Relaxed);
        } else {
            counters.failures.fetch_add(1, Ordering::Relaxed);
            healthy = false;
            break;
        }
    }
    fail_queued(&mut cmd_rx, counters);
    healthy
}

/// Closes the queue and counts every frame still in it as a failed send.
fn fail_queued(cmd_rx: &mut UnboundedReceiver<PeerCommand>, counters: &StreamCounters) {
    cmd_rx.close();
    while cmd_rx.try_recv().is_ok() {
        counters.failures.fetch_add(1, Ordering::Relaxed);
    }
}

/// The QUIC server configuration: TLS 1.3 with the HTTP/3 ALPN, as `web-transport-quinn`'s
/// builder sets it up, plus [`transport_config`]'s stream and buffer limits.
fn server_config(
    certs: Vec<rustls_pki_types::CertificateDer<'static>>,
    key: rustls_pki_types::PrivateKeyDer<'static>,
    idle_timeout: Duration,
) -> Result<quinn::ServerConfig, HostError> {
    let mut tls = rustls::ServerConfig::builder_with_provider(super::tls_provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| HostError::Cert(e.to_string()))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| HostError::Cert(e.to_string()))?;
    tls.alpn_protocols = vec![web_transport_quinn::ALPN.as_bytes().to_vec()];
    let tls = web_transport_quinn::crypto::QuicServerConfig::try_from(tls)
        .map_err(|e| HostError::Cert(e.to_string()))?;
    let mut config = quinn::ServerConfig::with_crypto(Arc::new(tls));
    config.transport_config(Arc::new(transport_config(idle_timeout)?));
    Ok(config)
}

/// Stream counts, flow-control windows and buffers sized to what one Pulse session uses, so
/// quinn buffers at most [`CONNECTION_RECEIVE_WINDOW`] of stream data and
/// [`DATAGRAM_RECEIVE_BUFFER`] of datagrams per connection. These caps stop at quinn: the
/// stream and datagram loops forward what they read into the host's unbounded events channel,
/// which grows if [`Host::service`] falls behind.
///
/// A connection silent for a third of the idle timeout is pinged, as ENet pings its peers: a
/// live client that sends nothing stays connected until Pulse ends its session with a reason
/// (the authentication timeout equals the idle timeout), while one that stops answering still
/// times out.
fn transport_config(idle_timeout: Duration) -> Result<quinn::TransportConfig, HostError> {
    let max_idle = idle_timeout.try_into().map_err(|_| {
        HostError::Endpoint(format!(
            "idle timeout {idle_timeout:?} exceeds a QUIC varint"
        ))
    })?;
    let mut transport = quinn::TransportConfig::default();
    transport
        .max_concurrent_bidi_streams(MAX_CONCURRENT_BIDI_STREAMS.into())
        .max_concurrent_uni_streams(MAX_CONCURRENT_UNI_STREAMS.into())
        .stream_receive_window(STREAM_RECEIVE_WINDOW.into())
        .receive_window(CONNECTION_RECEIVE_WINDOW.into())
        .datagram_receive_buffer_size(Some(DATAGRAM_RECEIVE_BUFFER))
        .datagram_send_buffer_size(DATAGRAM_SEND_BUFFER)
        .max_idle_timeout(Some(max_idle))
        .keep_alive_interval(Some(idle_timeout / 3));
    Ok(transport)
}

/// Refuses a PEM certificate chain and private key that [`Host::new`] would refuse.
pub(crate) fn check_pem(cert_pem: &str, key_pem: &str) -> Result<(), HostError> {
    let (certs, key) = parse_pem(cert_pem, key_pem)?;
    server_config(certs, key, Duration::from_secs(1)).map(drop)
}

/// Parse a PEM certificate chain and private key into the rustls types
/// `web-transport-quinn` expects.
fn parse_pem(
    cert_pem: &str,
    key_pem: &str,
) -> Result<
    (
        Vec<rustls_pki_types::CertificateDer<'static>>,
        rustls_pki_types::PrivateKeyDer<'static>,
    ),
    HostError,
> {
    let mut cert_rd = std::io::BufReader::new(cert_pem.as_bytes());
    let certs = rustls_pemfile::certs(&mut cert_rd)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| HostError::Cert(e.to_string()))?;
    if certs.is_empty() {
        return Err(HostError::Cert("no certificates found in PEM".into()));
    }

    let mut key_rd = std::io::BufReader::new(key_pem.as_bytes());
    let key = rustls_pemfile::private_key(&mut key_rd)
        .map_err(|e| HostError::Cert(e.to_string()))?
        .ok_or_else(|| HostError::Cert("no private key found in PEM".into()))?;

    Ok((certs, key))
}

#[allow(clippy::indexing_slicing, clippy::expect_used, reason = "test support")]
#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    /// How long a stream open or write may wait before the test treats it as held back.
    const HELD_BACK: Duration = Duration::from_millis(500);

    fn frame(payload: usize) -> Bytes {
        Bytes::from(vec![0u8; STREAM_HEADER_SIZE + payload])
    }

    fn command(payload: usize) -> PeerCommand {
        let queue = PeerQueue::new(Arc::default(), QUEUED_FRAME_OVERHEAD);
        PeerCommand::Stream(Queued::new(frame(payload), queue))
    }

    /// A writer that fails on its `fail_at`th call (counting from 1) and records what the
    /// counters read when each write ran.
    #[tokio::test]
    async fn a_reliable_frame_counts_as_sent_after_its_write_and_a_failure_counts_the_backlog() {
        let counters = StreamCounters::default();
        let (tx, rx) = unbounded_channel();
        // The failing frame is third; two more are queued behind it.
        for payload in [10, 20, 30, 40, 50] {
            tx.send(command(payload)).unwrap();
        }
        struct Scripted<'a> {
            counters: &'a StreamCounters,
            calls: usize,
            seen: Vec<u64>,
        }
        impl FrameWriter for Scripted<'_> {
            async fn write(&mut self, _: &[u8]) -> bool {
                self.calls += 1;
                self.seen
                    .push(self.counters.sent_packets.load(Ordering::Relaxed));
                self.calls != 3
            }
        }
        let mut writer = Scripted {
            counters: &counters,
            calls: 0,
            seen: Vec::new(),
        };

        let healthy =
            write_commands(rx, std::future::pending::<()>(), &mut writer, &counters).await;

        assert!(!healthy);
        // Before each write, only the frames written earlier were counted.
        assert_eq!(writer.seen, [0, 1, 2]);
        assert_eq!(counters.sent_packets.load(Ordering::Relaxed), 2);
        assert_eq!(counters.sent_bytes.load(Ordering::Relaxed), 30);
        // The failed frame once and each of the two queued behind it once.
        assert_eq!(counters.failures.load(Ordering::Relaxed), 3);
    }

    #[test]
    fn frames_queued_when_no_stream_opens_count_as_failures() {
        let counters = StreamCounters::default();
        let (tx, mut rx) = unbounded_channel();
        for payload in [1, 2, 3] {
            tx.send(command(payload)).unwrap();
        }

        fail_queued(&mut rx, &counters);

        assert_eq!(counters.failures.load(Ordering::Relaxed), 3);
        assert_eq!(counters.sent_packets.load(Ordering::Relaxed), 0);
        // The queue is closed: a later send is refused.
        assert!(tx.send(command(4)).is_err());
    }

    #[test]
    fn frames_queued_for_a_session_that_never_opens_a_stream_fail_when_it_closes() {
        let counters = StreamCounters::default();
        let (mut host, hash) = listen_counting(IDLE_TIMEOUT, counters.clone());
        let address = host.local_addr();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let session = runtime.block_on(connect(address, hash));

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let peer_id = loop {
            assert!(std::time::Instant::now() < deadline, "no connect event");
            if let Some(Event::Connect { peer_id, .. }) = host.service(Duration::from_millis(50)) {
                break peer_id;
            }
        };
        // The client never opens the reliable stream, so these wait in the queue.
        for payload in [1, 2, 3] {
            let frame = frame(payload);
            let charge = host.queues().charge(peer_id, frame.len()).unwrap();
            assert_eq!(
                host.send_stream_bytes(peer_id, frame, charge),
                SendOutcome::Sent
            );
        }
        session.close(0, b"");

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while counters.failures.load(Ordering::Relaxed) < 3 {
            assert!(
                std::time::Instant::now() < deadline,
                "queued frames were not counted: {}",
                counters.failures.load(Ordering::Relaxed)
            );
            host.service(Duration::from_millis(50));
        }
        assert_eq!(counters.failures.load(Ordering::Relaxed), 3);
        assert_eq!(counters.sent_packets.load(Ordering::Relaxed), 0);
    }

    /// The writer counts the frames that waited; the one past the limit is only refused.
    #[test]
    fn a_frame_past_the_limit_is_refused_and_not_counted_by_the_writer() {
        let counters = StreamCounters::default();
        let (mut host, hash) = listen_counting(IDLE_TIMEOUT, counters.clone());
        let address = host.local_addr();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let _session = runtime.block_on(connect(address, hash));
        let mut peer = None;
        until("connect event", || {
            if let Some(Event::Connect { peer_id, .. }) = host.service(Duration::from_millis(50)) {
                peer = Some(peer_id);
            }
            peer.is_some()
        });
        let peer_id = peer.unwrap();
        let mut send = |payload| {
            let frame = frame(payload);
            let charge = host.queues().charge(peer_id, frame.len()).unwrap();
            // Room for the frames before this one.
            host.queue_limit = host.queues().queued_for(peer_id) - usize::from(payload == 4);
            host.send_stream_bytes(peer_id, frame, charge)
        };

        // The client never opens the reliable stream, so the frames wait in the queue.
        assert_eq!([1, 2, 3].map(&mut send), [SendOutcome::Sent; 3]);
        assert_eq!(send(4), SendOutcome::Refused);
        assert_eq!(counters.backlogged.load(Ordering::Relaxed), 1);
        until("the queue freed", || host.queues().bytes() == 0);
        assert_eq!(counters.failures.load(Ordering::Relaxed), 3);
        assert_eq!(counters.sent_packets.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn a_send_to_a_peer_with_no_session_has_no_peer_as_its_outcome() {
        let (host, _hash) = listen();
        assert!(host.queues().charge(99, 5).is_none());
        let charge = PeerQueue::new(Arc::default(), 0).charge(5);
        assert_eq!(
            host.send_stream_bytes(99, &b"frame"[..], charge),
            SendOutcome::NoPeer
        );
        assert_eq!(
            host.send_datagram(99, b"datagram", true),
            SendOutcome::NoPeer
        );
    }

    #[test]
    fn the_transport_config_carries_every_pulse_limit() {
        // quinn exposes no getters, so read the values back from its field-by-field Debug.
        let config = format!("{:?}", transport_config(IDLE_TIMEOUT).unwrap());
        for field in [
            "max_concurrent_bidi_streams: 4,",
            "max_concurrent_uni_streams: 16,",
            "max_idle_timeout: Some(30000),",
            "stream_receive_window: 65536,",
            "receive_window: 262144,",
            "datagram_receive_buffer_size: Some(65536),",
            "datagram_send_buffer_size: 524160,",
        ] {
            assert!(config.contains(field), "missing `{field}` in {config}");
        }
    }

    /// One session, which is peer 1. It is not served: its datagrams leave only while the test
    /// waits for something.
    async fn one_session() -> (SessionQueues, Session, Session) {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let hash = Sha256::digest(cert.cert.der()).to_vec();
        let (certs, key) = parse_pem(&cert.cert.pem(), &cert.signing_key.serialize_pem()).unwrap();
        let config = server_config(certs, key, IDLE_TIMEOUT).unwrap();
        let endpoint = quinn::Endpoint::server(config, "127.0.0.1:0".parse().unwrap()).unwrap();
        let address = endpoint.local_addr().unwrap();
        let mut server = web_transport_quinn::Server::new(endpoint);
        let (session, client) = tokio::join!(
            async { server.accept().await.unwrap().ok().await.unwrap() },
            connect(address, hash)
        );
        let queues = SessionQueues::empty();
        let peer = PeerHandle {
            datagram_space: session.datagram_send_buffer_space(),
            after_position: AtomicUsize::new(0),
            session: session.clone(),
            cmd_tx: unbounded_channel().0,
            queue: PeerQueue::new(Arc::default(), QUEUED_FRAME_OVERHEAD),
            abandoned: CancellationToken::new(),
        };
        queues.peers.insert(1, peer);
        (queues, session, client)
    }

    fn queue_datagram(queues: &SessionQueues, bytes: usize, position: bool) {
        let peer = queues.peers.get(&1).unwrap();
        let sent = peer.send_datagram(&vec![7; bytes], position);
        assert_eq!(sent, SendOutcome::Sent);
    }

    async fn caught_up(queues: &SessionQueues) {
        let caught_up = async {
            while queues.link_behind(1) {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, caught_up)
            .await
            .expect("the link never took them");
    }

    #[tokio::test]
    async fn a_position_of_every_player_waits_for_the_link_and_marks_it_behind() {
        let (queues, session, _client) = one_session().await;
        assert!(!queues.link_behind(1));

        let others = DEFAULT_MAX_PEERS - 1;
        let free = session.datagram_send_buffer_space();
        for _ in 0..others {
            queue_datagram(&queues, 128 - QUEUED_DATAGRAM_OVERHEAD, true);
            assert!(queues.link_behind(1), "from the first one on");
        }
        let waiting = free - session.datagram_send_buffer_space();
        assert_eq!(waiting, others * 128, "some were dropped");
        caught_up(&queues).await;
    }

    #[tokio::test]
    async fn a_datagram_that_is_no_position_does_not_mark_the_link_behind() {
        let (queues, session, _client) = one_session().await;
        let free = session.datagram_send_buffer_space();
        queue_datagram(&queues, 1000, false);
        assert!(!queues.link_behind(1), "no position waits");

        queue_datagram(&queues, 10, true);
        for _ in 0..100 {
            queue_datagram(&queues, 1000, false);
            assert!(queues.link_behind(1), "the position is ahead of them");
        }
        // Enough to drop the oldest, the position among them.
        for _ in 0..DATAGRAM_SEND_BUFFER / 1000 {
            queue_datagram(&queues, 1000, false);
        }
        assert!(session.datagram_send_buffer_space() < free / 2);
        assert!(!queues.link_behind(1), "the position is gone");

        queue_datagram(&queues, 10, true);
        assert!(queues.link_behind(1));
        caught_up(&queues).await;
    }

    fn until(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + crate::shared::test_wait::HANG_GUARD;
        while !done() {
            assert!(std::time::Instant::now() < deadline, "never: {what}");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn listen() -> (Host, Vec<u8>) {
        listen_with_idle_timeout(IDLE_TIMEOUT)
    }

    fn listen_with_idle_timeout(idle_timeout: Duration) -> (Host, Vec<u8>) {
        listen_counting(idle_timeout, StreamCounters::default())
    }

    fn listen_counting(idle_timeout: Duration, stream_counters: StreamCounters) -> (Host, Vec<u8>) {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let hash = Sha256::digest(cert.cert.der()).to_vec();
        let host = Host::new(HostConfig {
            bind_addr: "127.0.0.1:0".parse().unwrap(),
            cert_pem: cert.cert.pem(),
            key_pem: cert.signing_key.serialize_pem(),
            idle_timeout,
            stream_queue: StreamQueueLimit {
                bytes: usize::MAX,
                close_code: 1,
            },
            stream_counters,
        })
        .unwrap();
        (host, hash)
    }

    async fn connect(address: SocketAddr, hash: Vec<u8>) -> Session {
        web_transport_quinn::ClientBuilder::new()
            .with_server_certificate_hashes(vec![hash])
            .unwrap()
            .connect(url::Url::parse(&format!("https://{address}/")).unwrap())
            .await
            .unwrap()
    }

    /// Writes until the peer's flow control holds the stream back; returns the bytes accepted.
    async fn fill(send: &mut web_transport_quinn::SendStream) -> usize {
        let chunk = vec![0u8; 16 * 1024];
        let mut accepted = 0;
        while accepted < 4 * 1024 * 1024 {
            match tokio::time::timeout(HELD_BACK, send.write(&chunk)).await {
                Ok(Ok(n)) => accepted += n,
                _ => break,
            }
        }
        accepted
    }

    #[cfg(feature = "test-support")]
    #[tokio::test]
    async fn client_reports_a_refusal_while_opening_its_reliable_stream() {
        check_client_refusal(false).await;
    }

    #[cfg(feature = "test-support")]
    #[tokio::test]
    async fn client_reports_a_refusal_before_the_connect_response() {
        check_client_refusal(true).await;
    }

    #[cfg(feature = "test-support")]
    async fn check_client_refusal(close_before_response: bool) {
        use super::super::client::{Client, ClientConfig, ClientError};
        use crate::pulse::hardening::DisconnectReason;

        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let hash = Sha256::digest(cert.cert.der()).to_vec();
        let (certs, key) = parse_pem(&cert.cert.pem(), &cert.signing_key.serialize_pem()).unwrap();
        let mut config = server_config(certs, key, IDLE_TIMEOUT).unwrap();
        // CONNECT uses the only bidirectional stream, so client setup has to wait for credit.
        Arc::get_mut(&mut config.transport)
            .unwrap()
            .max_concurrent_bidi_streams(1_u8.into());
        let endpoint = quinn::Endpoint::server(config, "127.0.0.1:0".parse().unwrap()).unwrap();
        let address = endpoint.local_addr().unwrap();
        let mut server = web_transport_quinn::Server::new(endpoint);
        let timeout = Duration::from_secs(2);
        let dialing = tokio::task::spawn_blocking(move || {
            Client::connect_within(
                ClientConfig {
                    url: format!("https://{address}/"),
                    server_cert_hash: Some(hash),
                },
                Some(timeout),
            )
            .err()
        });

        let request = tokio::time::timeout(timeout, server.accept())
            .await
            .expect("client should send CONNECT")
            .unwrap();
        let refusal = DisconnectReason::PreAuthIpLimitExhausted.code();
        let _session = if close_before_response {
            let code = web_transport_quinn::proto::error_to_http3(refusal);
            request.conn().close(code.try_into().unwrap(), b"refused");
            None
        } else {
            let session = request.ok().await.unwrap();
            session.close(refusal, b"");
            Some(session)
        };
        match dialing.await.unwrap() {
            Some(ClientError::Closed { code, reason }) => {
                assert_eq!(code, refusal);
                assert_eq!(reason, if close_before_response { "refused" } else { "" });
            }
            Some(error) => panic!("expected the server refusal, got {error}"),
            None => panic!("client opened a stream despite the server refusal"),
        }
    }

    #[test]
    fn a_live_session_that_sends_nothing_outlives_the_idle_timeout() {
        // Pulse ends a session that never authenticates after 30 s, the idle timeout too: the
        // session must stay open for Pulse to close it with its reason.
        let idle_timeout = Duration::from_secs(1);
        let (mut host, hash) = listen_with_idle_timeout(idle_timeout);
        let address = host.local_addr();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let session = runtime.block_on(connect(address, hash));

        let deadline = std::time::Instant::now() + 3 * idle_timeout;
        while std::time::Instant::now() < deadline {
            if let Some(Event::Disconnect { .. }) = host.service(Duration::from_millis(50)) {
                panic!("the idle timeout closed a live session that sends nothing");
            }
        }
        drop(session);
    }

    #[test]
    fn a_session_gets_its_reliable_stream_and_no_more_than_the_stream_limit() {
        let (mut host, hash) = listen();
        let address = host.local_addr();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let (_session, _send) = runtime.block_on(async move {
            let session = connect(address, hash).await;
            let (mut send, _recv) = session.open_bi().await.unwrap();
            send.write_all(b"pulse").await.unwrap();
            // The CONNECT stream and the Pulse stream hold two of the limit.
            let mut extra = vec![];
            for _ in 2..MAX_CONCURRENT_BIDI_STREAMS {
                extra.push(session.open_bi().await.unwrap());
            }
            assert!(
                tokio::time::timeout(HELD_BACK, session.open_bi())
                    .await
                    .is_err(),
                "a bidirectional stream past the limit must wait for stream credit"
            );
            (session, (send, extra))
        });

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            assert!(
                std::time::Instant::now() < deadline,
                "reliable stream data not delivered"
            );
            if let Some(Event::StreamData { data, .. }) = host.service(Duration::from_millis(50)) {
                assert_eq!(&data[..], b"pulse");
                break;
            }
        }
    }

    #[test]
    fn unread_unidirectional_streams_buffer_at_most_the_connection_window() {
        let (host, hash) = listen();
        let address = host.local_addr();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let session = connect(address, hash).await;
            // The client's HTTP/3 control stream already holds one of the limit.
            let mut streams = vec![];
            for _ in 1..MAX_CONCURRENT_UNI_STREAMS {
                streams.push(session.open_uni().await.unwrap());
            }
            assert!(
                tokio::time::timeout(HELD_BACK, session.open_uni())
                    .await
                    .is_err(),
                "a unidirectional stream past the limit must wait for stream credit"
            );
            // Enough streams that their windows together exceed the connection window.
            let filled = (CONNECTION_RECEIVE_WINDOW / STREAM_RECEIVE_WINDOW + 1) as usize;
            let mut total = 0;
            for send in &mut streams[..filled] {
                let accepted = fill(send).await;
                assert!(
                    accepted <= STREAM_RECEIVE_WINDOW as usize,
                    "an unread stream accepted {accepted} bytes"
                );
                total += accepted;
            }
            assert!(total <= CONNECTION_RECEIVE_WINDOW as usize);
        });
    }
}
