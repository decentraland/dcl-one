use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::net::UdpSocket;

use rusty_enet as enet;

use super::application_budget::{ApplicationBudget, ApplicationGlobal, ApplicationPayload};
use super::send_queue::{PeerQueue, Queued};
use crate::pulse::hardening::DisconnectReason;
use crate::pulse::transport::packet::Packet;
use crate::pulse::transport::peer::PeerId;

const SERVICE_POLL: Duration = Duration::from_millis(10);
const NATIVE_RECEIVE_POLICY: enet::ReceivePolicy = enet::ReceivePolicy {
    maximum_packet_size: 8192,
    maximum_queued_bytes: 65536,
    maximum_queued_commands: 256,
};
const ENET_PEER_TIMEOUT_MS: u32 = 5000;
/// More than twice what a player joining the most crowded realm the player limit allows is sent in
/// all (`simulation/tests/join_burst.rs`). ENet keeps a peer that acknowledges anything within
/// five seconds, however much is queued for it.
pub(crate) const MAX_PEER_QUEUED_BYTES: usize = 12 * 1024 * 1024;
/// What ENet and [`Queued`] allocate for a reliable message besides its bytes: the command (96),
/// the packet (48), the boxed payload (40), and what the allocator adds to each.
pub(crate) const PACKET_OVERHEAD: usize = 256;
/// How often the socket warns about the datagrams errors cost it; the metric counts every one.
const SOCKET_ERROR_WARNING_INTERVAL: Duration = Duration::from_secs(10);
/// Receive errors one `receive` call skips before it hands the service loop back.
const RECEIVE_ERRORS_PER_CALL: usize = 64;
/// Winsock codes std maps to no `ErrorKind`.
#[cfg(windows)]
const WSAEMSGSIZE: i32 = 10040;
#[cfg(windows)]
const WSAENETRESET: i32 = 10052;

#[derive(Debug, Clone)]
pub struct HostConfig {
    pub bind: SocketAddr,
    pub max_peers: usize,
    pub channel_limit: u8,
}

#[derive(Debug)]
pub enum Event {
    /// Local native parser outcome. Aggregate limits only refuse the incoming command.
    ReceiveLimitExceeded {
        peer: PeerId,
        channel: u8,
        kind: enet::ReceiveLimitKind,
    },
    Connect {
        peer: PeerId,
        /// Source IP, when the transport knows it at connect time (WebTransport). ENet leaves
        /// this `None`; the server resolves it via [`Host::peer_ip`].
        ip: Option<String>,
        /// Immutable WebTransport connection ID for refusing this connection even after slot reuse.
        webtransport_connection: Option<u64>,
    },
    Receive {
        peer: PeerId,
        channel: u8,
        packet: Packet,
    },
    Disconnect {
        peer: PeerId,
    },
    /// Transport-level malformed input (a stream frame over the cap and up to twice it, whose
    /// payload is skipped, or a datagram too short to hold its header). Only WebTransport emits
    /// this -- ENet frames packets itself. The server charges it against the shared
    /// corrupted-packet budget, exactly like a protobuf decode failure, and disconnects the peer
    /// on exhaustion.
    Corrupt {
        peer: PeerId,
    },
    /// A WebTransport stream frame declared a payload over twice the message cap, and the
    /// stream is not read past it. Like an ENet packet over twice its receive buffer, the server
    /// disconnects the peer at once with `PacketCorrupted`.
    Oversized {
        peer: PeerId,
    },
}

/// What the ENet host sent, and what it could not send, since the last [`Host::take_traffic`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct HostTraffic {
    /// Payload bytes of packets ENet accepted for sending.
    pub sent_bytes: u64,
    /// Packets ENet accepted for sending.
    pub sent_packets: u64,
    /// Packets ENet refused to queue.
    pub rejected: u64,
    /// Datagrams the socket had no room for.
    pub would_block: u64,
    /// Peers disconnected because the reliable packets queued for them passed a limit.
    pub backlogged: u64,
}

/// What the host's own send calls counted; the socket counts [`HostTraffic::would_block`].
#[derive(Debug, Default)]
struct SendCounts {
    sent_bytes: u64,
    sent_packets: u64,
    rejected: u64,
    backlogged: u64,
}

pub struct Host {
    inner: enet::Host<ReadySocket>,
    application_global: ApplicationGlobal,
    application_peers: HashMap<PeerId, ApplicationBudget>,
    sends: SendCounts,
    /// By slot. A slot's queue is empty again before ENet gives the slot to another peer.
    queues: Vec<Arc<PeerQueue>>,
    queued_total: Arc<AtomicUsize>,
}

struct ReadySocket {
    socket: UdpSocket,
    warnings: WarningThrottle,
    /// Datagrams the socket had no room for since the last [`Host::take_traffic`].
    would_block: u64,
    #[cfg(test)]
    faults: SocketFaults,
}

impl ReadySocket {
    fn new(socket: UdpSocket) -> Self {
        Self {
            socket,
            warnings: WarningThrottle::default(),
            would_block: 0,
            #[cfg(test)]
            faults: SocketFaults::default(),
        }
    }

    /// A datagram the socket could not send or receive. ENet carries on without it: it resends
    /// what was reliable and times out a peer that stays unreachable.
    fn lost(&mut self, operation: &'static str, error: &std::io::Error) {
        crate::pulse::metrics::enet_socket_error(operation, error.kind());
        if let Some(held_back) = self.warnings.due(std::time::Instant::now()) {
            tracing::warn!(
                operation,
                %error,
                held_back,
                "ENet socket error cost one datagram; Pulse keeps serving"
            );
        }
    }

    fn try_send_to(&self, buffer: &[u8], address: SocketAddr) -> std::io::Result<usize> {
        #[cfg(test)]
        if let Some(error) = self.faults.take(|queues| &mut queues.send) {
            return Err(error);
        }
        self.socket.try_send_to(buffer, address)
    }

    fn try_recv_from(&self, buffer: &mut [u8]) -> std::io::Result<(usize, SocketAddr)> {
        #[cfg(test)]
        if let Some(error) = self.faults.take(|queues| &mut queues.receive) {
            return Err(error);
        }
        self.socket.try_recv_from(buffer)
    }
}

impl enet::Socket for ReadySocket {
    type Address = SocketAddr;
    type Error = std::io::Error;

    fn init(&mut self, _: enet::SocketOptions) -> std::io::Result<()> {
        self.socket.set_broadcast(true)
    }

    /// Every send error concerns this datagram and its address (no route to it, a route or rule
    /// that refuses it, no buffer for it now), so it costs that datagram. A socket that is gone
    /// fails the next receive as well, which stops the server.
    fn send(&mut self, address: SocketAddr, buffer: &[u8]) -> std::io::Result<usize> {
        match self.try_send_to(buffer, address) {
            Ok(sent) => Ok(sent),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                self.would_block += 1;
                Ok(0)
            }
            Err(error) => {
                self.lost("send", &error);
                Ok(0)
            }
        }
    }

    fn receive(
        &mut self,
        buffer: &mut [u8; enet::MTU_MAX],
    ) -> std::io::Result<Option<(SocketAddr, enet::PacketReceived)>> {
        for _ in 0..RECEIVE_ERRORS_PER_CALL {
            match self.try_recv_from(buffer) {
                Ok((len, address)) => {
                    return Ok(Some((address, enet::PacketReceived::Complete(len))));
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => return Ok(None),
                // Interrupted before it read anything: nothing is lost, so read again.
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) if reports_one_datagram(&error) => self.lost("receive", &error),
                Err(error) => {
                    tracing::error!(%error, "ENet socket failed; Pulse stops");
                    return Err(error);
                }
            }
        }
        // What is still queued waits for the next service call.
        Ok(None)
    }
}

/// A receive error that reports on one datagram, not on the socket: the ICMP answer to an earlier
/// datagram (a peer's closed port or unreachable address: Windows reports it by default, Linux
/// only to a connected socket or one with IP_RECVERR), and on Windows a datagram larger than the
/// buffer (WSAEMSGSIZE; Linux truncates it instead) or an expired TTL (WSAENETRESET).
fn reports_one_datagram(error: &std::io::Error) -> bool {
    use std::io::ErrorKind::{
        ConnectionRefused, ConnectionReset, HostUnreachable, NetworkUnreachable,
    };
    if matches!(
        error.kind(),
        ConnectionReset | ConnectionRefused | HostUnreachable | NetworkUnreachable
    ) {
        return true;
    }
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(WSAEMSGSIZE | WSAENETRESET)) {
        return true;
    }
    false
}

/// One warning per interval about socket errors the server carried on through.
#[derive(Default)]
struct WarningThrottle {
    last: Option<std::time::Instant>,
    held_back: u64,
}

impl WarningThrottle {
    /// Whether a warning is due at `now`, with how many errors went unwarned since the last one.
    fn due(&mut self, now: std::time::Instant) -> Option<u64> {
        match self.last {
            Some(last) if now.saturating_duration_since(last) < SOCKET_ERROR_WARNING_INTERVAL => {
                self.held_back += 1;
                None
            }
            _ => {
                self.last = Some(now);
                Some(std::mem::take(&mut self.held_back))
            }
        }
    }
}

/// Errors the socket returns in place of its next real calls, one per call and in order: how a
/// test produces what the operating system reports without making the network misbehave.
#[cfg(test)]
#[derive(Clone, Default)]
pub(crate) struct SocketFaults(std::sync::Arc<parking_lot::Mutex<FaultQueues>>);

#[cfg(test)]
#[derive(Default)]
struct FaultQueues {
    send: std::collections::VecDeque<std::io::Error>,
    receive: std::collections::VecDeque<std::io::Error>,
}

#[cfg(test)]
impl SocketFaults {
    pub(crate) fn fail_next_send(&self, error: std::io::Error) {
        self.0.lock().send.push_back(error);
    }

    pub(crate) fn fail_next_receive(&self, error: std::io::Error) {
        self.0.lock().receive.push_back(error);
    }

    /// Faults no socket call has returned yet.
    pub(crate) fn pending(&self) -> usize {
        let queues = self.0.lock();
        queues.send.len() + queues.receive.len()
    }

    fn take(
        &self,
        queue: impl FnOnce(&mut FaultQueues) -> &mut std::collections::VecDeque<std::io::Error>,
    ) -> Option<std::io::Error> {
        queue(&mut self.0.lock()).pop_front()
    }
}

#[cfg(test)]
thread_local! {
    pub static HOST_FLUSH_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// An ENet clock that moves only when a test advances it, so round trips and timeouts are
/// measured in the test's steps rather than in how fast the machine delivers loopback datagrams.
#[cfg(test)]
#[derive(Clone)]
pub(crate) struct ManualClock(std::sync::Arc<std::sync::atomic::AtomicU64>);

#[cfg(test)]
impl ManualClock {
    /// Starts well past zero: ENet reads a zero timestamp as "unset".
    pub(crate) fn new() -> Self {
        Self(std::sync::Arc::new(std::sync::atomic::AtomicU64::new(
            1_000_000,
        )))
    }

    pub(crate) fn now(&self) -> Duration {
        Duration::from_millis(self.0.load(std::sync::atomic::Ordering::SeqCst))
    }

    pub(crate) fn advance(&self, by: Duration) {
        self.0.fetch_add(
            crate::casts::millis(by),
            std::sync::atomic::Ordering::SeqCst,
        );
    }
}

#[allow(
    clippy::cast_possible_truncation,
    reason = "ENet ids index the host's peer_limit slots; the server builds it with ENET_CAPACITY (4095)"
)]
#[inline]
fn from_enet_peer(id: enet::PeerID) -> PeerId {
    id.0 as PeerId
}

fn to_enet_peer(id: PeerId) -> enet::PeerID {
    enet::PeerID(id as usize)
}

fn packet_kind(packet: &Packet) -> enet::PacketKind {
    if packet.flags.is_reliable() {
        enet::PacketKind::Reliable
    } else if packet.flags.is_unsequenced() {
        enet::PacketKind::Unreliable { sequenced: false }
    } else {
        enet::PacketKind::Unreliable { sequenced: true }
    }
}

impl Host {
    pub async fn bind(config: HostConfig) -> std::io::Result<Self> {
        let socket = Self::bound(&config).await?;
        Self::over(socket, &config, None)
    }

    /// [`Host::bind`] with ENet's timestamps read from `clock`.
    #[cfg(test)]
    pub(crate) async fn bind_with_clock(
        config: HostConfig,
        clock: ManualClock,
    ) -> std::io::Result<Self> {
        let socket = Self::bound(&config).await?;
        Self::over(socket, &config, Some(Box::new(move || clock.now())))
    }

    /// [`Host::bind`] whose socket returns `faults` in place of its next real calls.
    #[cfg(test)]
    pub(crate) async fn bind_with_faults(
        config: HostConfig,
        faults: SocketFaults,
    ) -> std::io::Result<Self> {
        let mut host = Self::bind(config).await?;
        host.inner.socket_mut().faults = faults;
        Ok(host)
    }

    async fn bound(config: &HostConfig) -> std::io::Result<UdpSocket> {
        let socket = UdpSocket::bind(config.bind).await?;
        socket.writable().await?;
        Ok(socket)
    }

    fn over(
        socket: UdpSocket,
        config: &HostConfig,
        time: Option<Box<dyn Fn() -> Duration>>,
    ) -> std::io::Result<Self> {
        let mut settings = enet::HostSettings {
            receive_policy: Some(NATIVE_RECEIVE_POLICY),
            peer_limit: config.max_peers,
            channel_limit: config.channel_limit as usize,
            ..Default::default()
        };
        if let Some(time) = time {
            settings.time = time;
        }
        let inner = enet::Host::new(ReadySocket::new(socket), settings)
            .map_err(|e| std::io::Error::other(format!("enet host: {e:?}")))?;
        let queued_total = Arc::new(AtomicUsize::new(0));
        Ok(Self {
            inner,
            application_global: ApplicationBudget::global(),
            application_peers: HashMap::new(),
            sends: SendCounts::default(),
            queues: (0..config.max_peers)
                .map(|_| PeerQueue::new(queued_total.clone(), PACKET_OVERHEAD))
                .collect(),
            queued_total,
        })
    }

    /// The traffic counted since the last call.
    pub fn take_traffic(&mut self) -> HostTraffic {
        let sends = std::mem::take(&mut self.sends);
        HostTraffic {
            sent_bytes: sends.sent_bytes,
            sent_packets: sends.sent_packets,
            rejected: sends.rejected,
            would_block: std::mem::take(&mut self.inner.socket_mut().would_block),
            backlogged: sends.backlogged,
        }
    }

    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.inner.socket().socket.local_addr()
    }

    pub fn peer_ip(&mut self, peer: PeerId) -> Option<String> {
        self.inner
            .get_peer_mut(to_enet_peer(peer))
            .and_then(|p| p.address())
            .map(|addr| addr.ip().to_string())
    }

    /// ENet's smoothed round-trip time to `peer`; `None` for a slot with no connected peer.
    pub fn peer_rtt(&mut self, peer: PeerId) -> Option<Duration> {
        self.inner
            .get_peer_mut(to_enet_peer(peer))
            .filter(|peer| peer.state() == enet::PeerState::Connected)
            .map(|peer| peer.round_trip_time())
    }

    pub fn connect(&mut self, addr: SocketAddr, channels: u8) -> std::io::Result<PeerId> {
        let peer = self
            .inner
            .connect(addr, channels as usize, 0)
            .map_err(|e| std::io::Error::other(format!("{e:?}")))?;
        Ok(from_enet_peer(peer.id()))
    }

    /// An error is the socket's own: what is left once [`ReadySocket`] has carried on through the
    /// errors that cost one datagram. It means the socket is gone.
    pub async fn service(&mut self) -> std::io::Result<Option<Event>> {
        let event = self.inner.service()?.map(|e| e.no_ref());
        match event {
            Some(enet::EventNoRef::ReceiveLimitExceeded {
                peer,
                channel_id,
                kind,
            }) => Ok(Some(Event::ReceiveLimitExceeded {
                peer: from_enet_peer(peer),
                channel: channel_id,
                kind,
            })),
            Some(enet::EventNoRef::Connect { peer, .. }) => {
                // Apply both bounds on every connect, including when ENet recycles the slot.
                self.inner.peer_mut(peer).set_timeout(
                    0,
                    ENET_PEER_TIMEOUT_MS,
                    ENET_PEER_TIMEOUT_MS,
                );
                self.application_peers.remove(&(from_enet_peer(peer)));
                Ok(Some(Event::Connect {
                    peer: from_enet_peer(peer),
                    ip: None,
                    webtransport_connection: None,
                }))
            }
            Some(enet::EventNoRef::Disconnect { peer, .. }) => {
                self.application_peers.remove(&(from_enet_peer(peer)));
                Ok(Some(Event::Disconnect {
                    peer: from_enet_peer(peer),
                }))
            }
            Some(enet::EventNoRef::Receive {
                peer,
                channel_id,
                packet,
            }) => {
                let packet = Packet::from_enet(channel_id, &packet);
                Ok(Some(Event::Receive {
                    peer: from_enet_peer(peer),
                    channel: channel_id,
                    packet,
                }))
            }
            None => {
                tokio::select! {
                    ready = self.inner.socket().socket.readable() => { ready?; }
                    _ = tokio::time::sleep(SERVICE_POLL) => {}
                }
                Ok(None)
            }
        }
    }

    pub async fn disconnect(&mut self, peer: PeerId, reason: u32) -> std::io::Result<()> {
        if let Some(p) = self.inner.get_peer_mut(to_enet_peer(peer)) {
            p.disconnect(reason);
            self.inner.flush();
        }
        Ok(())
    }

    pub async fn disconnect_now(&mut self, peer: PeerId, reason: u32) -> std::io::Result<()> {
        self.application_peers.remove(&peer);
        if let Some(p) = self.inner.get_peer_mut(to_enet_peer(peer)) {
            p.disconnect_now(reason);
            self.inner.flush();
        }
        Ok(())
    }

    pub(super) fn disconnect_connected(&mut self, reason: u32) {
        for peer in self.inner.connected_peers_mut() {
            // ENet sends this notice immediately, so closing the socket doesn't strand it.
            peer.disconnect_now(reason);
        }
    }

    /// Bytes of the reliable packets no peer has acknowledged yet, for all peers.
    pub(super) fn queued_bytes(&self) -> usize {
        self.queued_total.load(Ordering::Relaxed)
    }

    /// The same for `peer` alone; 0 for a slot this host does not have.
    pub(super) fn queued_for(&self, peer: PeerId) -> usize {
        let queue = self.queues.get(usize::from(peer));
        queue.map_or(0, |queue| queue.bytes())
    }

    /// The peer with the most of those bytes, and how many. `None` when there are none.
    pub(super) fn longest_queue(&self) -> Option<(PeerId, usize)> {
        let (slot, queue) = (self.queues.iter().enumerate()).max_by_key(|(_, q)| q.bytes())?;
        let bytes = queue.bytes();
        (bytes > 0).then_some((PeerId::try_from(slot).ok()?, bytes))
    }

    /// Disconnects `peer` with a code clients reconnect after, to the current states. ENet frees
    /// everything queued for it here, before it sends the notice. The notice goes out at once: the
    /// caller may reset the slot next.
    pub(super) fn abandon(&mut self, peer: PeerId) {
        let queued = self.queues[usize::from(peer)].bytes();
        let Some(p) = self.inner.get_peer_mut(to_enet_peer(peer)) else {
            return;
        };
        p.disconnect(DisconnectReason::Graceful.code());
        self.inner.flush();
        self.sends.backlogged += 1;
        tracing::warn!(
            peer,
            queued,
            "enet: peer acknowledges too slowly -- disconnecting"
        );
    }

    /// Disconnects `peer` if its queue is past the limit; returns whether it was.
    fn over_limit(&mut self, peer: PeerId) -> bool {
        let over = self.queues[usize::from(peer)].bytes() > MAX_PEER_QUEUED_BYTES;
        if over {
            self.abandon(peer);
        }
        over
    }

    /// Queues `packet` for `peer`. Returns whether ENet took it: `false` for a slot with no
    /// connected peer, a packet ENet refused, which is counted as a rejection, or a peer whose
    /// queue passed [`MAX_PEER_QUEUED_BYTES`], which is disconnected.
    pub async fn send(&mut self, peer: PeerId, packet: Packet) -> std::io::Result<bool> {
        let kind = packet_kind(&packet);
        let sent_bytes = packet.data.len();
        let Some(p) = self.inner.get_peer_mut(to_enet_peer(peer)) else {
            return Ok(false);
        };
        if p.state() != enet::PeerState::Connected {
            return Ok(false);
        }
        let raw = if packet.flags.is_reliable() {
            let queue = self.queues[usize::from(peer)].clone();
            enet::Packet::new(Box::new(Queued::new(packet.data, queue)), kind)
        } else if packet.flags.is_unthrottled() {
            enet::Packet::new_unthrottled(packet.data.as_ref(), kind)
        } else {
            enet::Packet::new(packet.data.as_ref(), kind)
        };
        match p.send(packet.channel, &raw) {
            Ok(()) => {
                self.count_sent(sent_bytes);
                Ok(!self.over_limit(peer))
            }
            Err(_) => {
                self.sends.rejected += 1;
                Ok(false)
            }
        }
    }

    pub async fn send_application(&mut self, peer: PeerId, packet: Packet) -> std::io::Result<()> {
        self.queue_application(peer, packet, false).await
    }

    /// Bytes of the global data and control send budgets held by queued application packets.
    pub(super) fn application_budget_used(&self) -> (usize, usize) {
        self.application_global.used()
    }

    pub(super) async fn queue_application(
        &mut self,
        peer: PeerId,
        packet: Packet,
        control: bool,
    ) -> std::io::Result<()> {
        let kind = packet_kind(&packet);
        let sent_bytes = packet.data.len();
        let p = self
            .inner
            .get_peer_mut(to_enet_peer(peer))
            .filter(|peer| peer.state() == enet::PeerState::Connected)
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::NotConnected,
                    "application peer unavailable",
                )
            })?;
        let budget = self
            .application_peers
            .entry(peer)
            .or_insert_with(|| ApplicationBudget::new(self.application_global.clone()));
        let permit = budget.reserve(packet.data.len(), control)?;
        let payload = ApplicationPayload {
            bytes: packet.data,
            _permit: permit,
        };
        let raw = if packet.flags.is_reliable() {
            let queue = self.queues[usize::from(peer)].clone();
            enet::Packet::new(Box::new(Queued::new(payload, queue)), kind)
        } else if packet.flags.is_unthrottled() {
            enet::Packet::new_unthrottled(Box::new(payload), kind)
        } else {
            enet::Packet::new(Box::new(payload), kind)
        };
        // A failure is the caller's to count: it is the relay's delivery that failed.
        p.send(packet.channel, &raw)
            .map_err(|error| std::io::Error::other(format!("application send: {error:?}")))?;
        self.count_sent(sent_bytes);
        if self.over_limit(peer) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "application peer acknowledges too slowly",
            ));
        }
        Ok(())
    }

    fn count_sent(&mut self, bytes: usize) {
        self.sends.sent_bytes = self
            .sends
            .sent_bytes
            .saturating_add(crate::casts::len_u64(bytes));
        self.sends.sent_packets += 1;
    }

    #[cfg(test)]
    pub(crate) fn peer_timeout(&mut self, peer: PeerId) -> Option<(u32, u32)> {
        let debug = format!("{:?}", self.inner.get_peer_mut(to_enet_peer(peer))?);
        let field = |name: &str| {
            let (_, rest) = debug.split_once(name)?;
            let digits = rest.trim_start_matches([':', ' ']);
            let end = digits.find(|c: char| !c.is_ascii_digit())?;
            digits[..end].parse::<u32>().ok()
        };
        Some((field("timeoutMinimum")?, field("timeoutMaximum")?))
    }

    /// One `enet_host_flush` for the whole tick's outbox; `send` only queues.
    pub fn flush(&mut self) {
        #[cfg(test)]
        HOST_FLUSH_CALLS.with(|c| c.set(c.get() + 1));
        self.inner.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::transport::packet::Packet;

    fn loopback() -> SocketAddr {
        "127.0.0.1:0".parse().unwrap()
    }

    #[tokio::test]
    async fn enet_timeout_retires_a_silent_peer_on_each_use_of_a_slot() {
        let config = HostConfig {
            bind: loopback(),
            max_peers: 1,
            channel_limit: 3,
        };
        let clock = ManualClock::new();
        let mut server = Host::bind_with_clock(config.clone(), clock.clone())
            .await
            .unwrap();
        let address = server.local_addr().unwrap();

        for _ in 0..2 {
            let mut client = Host::bind(config.clone()).await.unwrap();
            client.connect(address, 3).unwrap();
            let peer = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Some(Event::Connect { peer, .. }) = server.service().await.unwrap() {
                        break peer;
                    }
                    if let Some(Event::Connect { .. }) = client.service().await.unwrap() {
                        // A nonzero RTT keeps the default retransmission-count timeout from
                        // triggering at five seconds and masking a missing flat deadline.
                        clock.advance(Duration::from_millis(120));
                    }
                }
            })
            .await
            .expect("ENet handshake did not complete");
            assert_eq!(peer, 0);
            drop(client);

            // Keep a reliable packet unacknowledged. Native ENet checks the deadline on retransmit.
            let silent_since = clock.now();
            server
                .send(peer, Packet::reliable(0, vec![1]))
                .await
                .unwrap();
            server.flush();
            loop {
                clock.advance(Duration::from_millis(50));
                let elapsed = clock.now() - silent_since;
                assert!(
                    elapsed <= Duration::from_secs(8),
                    "silent ENet peer kept past {elapsed:?}"
                );
                if let Some(Event::Disconnect { peer: disconnected }) =
                    server.service().await.unwrap()
                {
                    assert_eq!(disconnected, peer);
                    assert!(
                        elapsed >= Duration::from_secs(5),
                        "peer timed out after {elapsed:?}"
                    );
                    break;
                }
            }
        }
    }

    type Client = enet::Host<std::net::UdpSocket>;

    /// A server and `clients` connected to it, by slot, all on one clock.
    async fn connected(clients: usize) -> (Host, ManualClock, Vec<Client>) {
        let clock = ManualClock::new();
        let config = HostConfig {
            bind: loopback(),
            max_peers: clients,
            channel_limit: 3,
        };
        let mut server = Host::bind_with_clock(config, clock.clone()).await.unwrap();
        let mut connected = vec![];
        for slot in 0..clients {
            let time = clock.clone();
            let mut client = enet::Host::new(
                std::net::UdpSocket::bind(loopback()).unwrap(),
                enet::HostSettings {
                    peer_limit: 1,
                    channel_limit: 3,
                    time: Box::new(move || time.now()),
                    ..Default::default()
                },
            )
            .unwrap();
            client.connect(server.local_addr().unwrap(), 3, 0).unwrap();
            let (mut here, mut there) = (false, false);
            tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, async {
                while !(here && there) {
                    there |= matches!(client.service().unwrap(), Some(enet::Event::Connect { .. }));
                    if let Some(Event::Connect { peer, .. }) = server.service().await.unwrap() {
                        assert_eq!(usize::from(peer), slot);
                        here = true;
                    }
                    clock.advance(Duration::from_millis(20));
                }
            })
            .await
            .expect("ENet handshake did not complete");
            connected.push(client);
        }
        (server, clock, connected)
    }

    #[tokio::test]
    async fn a_peer_that_acknowledges_slowly_is_disconnected_with_a_code_it_retries() {
        const FRAME: usize = 4000;
        let (mut server, clock, mut clients) = connected(2).await;
        let (slow, other) = (0, 1);
        let mut sent = 0;
        let mut longest = 0;
        let code = 'closed: loop {
            // Under the five seconds after which ENet gives a silent peer up.
            for _ in 0..40 {
                for _ in 0..200 {
                    let packet = Packet::reliable(0, vec![7; FRAME]);
                    if server.send(slow, packet).await.unwrap() {
                        longest = longest.max(server.queues[0].bytes());
                    } else {
                        assert_eq!(server.queues[0].bytes(), 0, "its queue is freed at once");
                    }
                    sent += FRAME;
                }
                server
                    .send(other, Packet::reliable(0, vec![7]))
                    .await
                    .unwrap();
                clock.advance(Duration::from_millis(100));
                let event = server.service().await.unwrap();
                assert!(event.is_none(), "{event:?}");
                while clients[1].service().unwrap().is_some() {}
            }
            while let Some(event) = clients[0].service().unwrap() {
                if let enet::Event::Disconnect { data, .. } = event {
                    break 'closed data;
                }
            }
            assert!(
                sent < 64 * 1024 * 1024,
                "{sent} bytes queued for a peer that acknowledges slowly"
            );
        };
        assert_eq!(code, DisconnectReason::Graceful.code());
        let one_more = FRAME + PACKET_OVERHEAD;
        assert!(longest <= MAX_PEER_QUEUED_BYTES && longest + one_more > MAX_PEER_QUEUED_BYTES);
        assert_eq!(server.take_traffic().backlogged, 1);

        let gone = tokio::time::timeout(crate::shared::test_wait::HANG_GUARD, async {
            loop {
                if let Some(Event::Disconnect { peer }) = server.service().await.unwrap() {
                    break peer;
                }
            }
        });
        assert_eq!(gone.await.expect("no disconnect event"), slow);
        assert!(server.peer_rtt(other).is_some(), "the other peer stays");
    }

    #[tokio::test]
    async fn relay_packets_count_in_the_queue_of_their_peer() {
        let (mut server, clock, mut clients) = connected(1).await;
        server
            .send_application(0, Packet::reliable(0, vec![7; 100]))
            .await
            .unwrap();
        assert_eq!(server.queued_bytes(), 100 + PACKET_OVERHEAD);
        let give_up = clock.now() + Duration::from_secs(5);
        while server.queued_bytes() > 0 {
            assert!(clock.now() < give_up, "never acknowledged");
            clock.advance(Duration::from_millis(50));
            assert!(server.service().await.unwrap().is_none());
            while clients[0].service().unwrap().is_some() {}
        }

        while server.queued_bytes() + PACKET_OVERHEAD < MAX_PEER_QUEUED_BYTES {
            let room = MAX_PEER_QUEUED_BYTES - server.queued_bytes() - PACKET_OVERHEAD;
            let packet = Packet::reliable(0, vec![7; room.min(1000)]);
            assert!(server.send(0, packet).await.unwrap());
        }
        let refused = server
            .send_application(0, Packet::reliable(0, vec![7; 300]))
            .await;
        assert_eq!(
            refused.unwrap_err().kind(),
            std::io::ErrorKind::NotConnected
        );
        assert_eq!(server.queued_bytes(), 0);
        assert_eq!(server.application_budget_used(), (0, 0));
    }

    #[tokio::test]
    async fn a_peer_a_relay_message_ends_is_told_before_its_slot_is_reset() {
        let (mut server, _clock, mut clients) = connected(1).await;
        let packet = || Packet::reliable(0, vec![7; 4000]);
        while server.queued_bytes() + 4000 + PACKET_OVERHEAD <= MAX_PEER_QUEUED_BYTES {
            assert!(server.send(0, packet()).await.unwrap());
        }
        let refused = server.send_application(0, packet()).await;
        assert_eq!(
            refused.unwrap_err().kind(),
            std::io::ErrorKind::NotConnected
        );
        // What the server does with every peer a relay message could not reach.
        server
            .disconnect_now(0, DisconnectReason::AuthFailed.code())
            .await
            .unwrap();

        let give_up = std::time::Instant::now() + crate::shared::test_wait::HANG_GUARD;
        let code = loop {
            assert!(std::time::Instant::now() < give_up, "the peer was not told");
            if let Some(enet::Event::Disconnect { data, .. }) = clients[0].service().unwrap() {
                break data;
            }
        };
        assert_eq!(code, DisconnectReason::Graceful.code());
    }

    #[tokio::test]
    async fn a_peer_with_a_slow_link_gets_all_of_the_largest_join_in_order() {
        // As `joining_the_largest_crowd_takes_less_than_half_a_queue` measures it.
        const MESSAGES: u32 = 12_282;
        const SIZES: [usize; 3] = [128, 161, 238];
        let (mut server, clock, mut clients) = connected(1).await;
        for number in 0..MESSAGES {
            let mut data = number.to_le_bytes().to_vec();
            data.resize(SIZES[number as usize % SIZES.len()], 7);
            assert!(server.send(0, Packet::reliable(0, data)).await.unwrap());
        }

        let give_up = clock.now() + Duration::from_secs(600);
        let mut next = 0;
        while next < MESSAGES {
            assert!(clock.now() < give_up, "{next} of {MESSAGES} arrived");
            clock.advance(Duration::from_millis(250));
            assert!(server.service().await.unwrap().is_none());
            while let Some(event) = clients[0].service().unwrap() {
                let enet::Event::Receive { packet, .. } = event else {
                    panic!("{event:?} after {next} messages");
                };
                assert_eq!(packet.data()[..4], next.to_le_bytes());
                next += 1;
            }
        }
    }

    #[tokio::test]
    async fn flush_called_once_per_tick() {
        let mut server = Host::bind(HostConfig {
            bind: loopback(),
            max_peers: 8,
            channel_limit: 8,
        })
        .await
        .unwrap();
        let server_addr = server.local_addr().unwrap();

        let mut client = Host::bind(HostConfig {
            bind: loopback(),
            max_peers: 8,
            channel_limit: 8,
        })
        .await
        .unwrap();
        client.connect(server_addr, 8).unwrap();

        let mut server_peer: Option<PeerId> = None;
        for _ in 0..200 {
            if let Some(Event::Connect { peer, .. }) = server.service().await.unwrap() {
                server_peer = Some(peer);
                break;
            }
            let _ = client.service().await.unwrap();
        }
        let peer = server_peer.expect("enet loopback handshake did not complete");

        HOST_FLUSH_CALLS.with(|c| c.set(0));
        const M: usize = 20;
        for _ in 0..M {
            server
                .send(peer, Packet::reliable(0, vec![1u8, 2, 3]))
                .await
                .unwrap();
        }
        server.flush();

        assert_eq!(
            HOST_FLUSH_CALLS.with(|c| c.get()),
            1,
            "expected a single coalesced flush for the whole tick, not one per message"
        );
    }

    #[tokio::test]
    async fn a_packet_enet_refuses_counts_as_rejected_not_sent() {
        let config = HostConfig {
            bind: loopback(),
            max_peers: 8,
            channel_limit: 3,
        };
        let mut server = Host::bind(config.clone()).await.unwrap();
        let mut client = Host::bind(config).await.unwrap();
        client.connect(server.local_addr().unwrap(), 3).unwrap();
        let mut server_peer = None;
        for _ in 0..200 {
            if let Some(Event::Connect { peer, .. }) = server.service().await.unwrap() {
                server_peer = Some(peer);
                break;
            }
            let _ = client.service().await.unwrap();
        }
        let peer = server_peer.expect("enet loopback handshake did not complete");
        let _ = server.take_traffic();

        // ENet refuses a channel past the three the connection opened.
        let taken = server
            .send(peer, Packet::reliable(3, vec![1u8, 2, 3]))
            .await
            .unwrap();
        assert!(!taken);
        assert!(
            server
                .send(peer, Packet::reliable(0, vec![1u8, 2, 3]))
                .await
                .unwrap()
        );

        assert_eq!(
            server.take_traffic(),
            HostTraffic {
                sent_bytes: 3,
                sent_packets: 1,
                rejected: 1,
                would_block: 0,
                backlogged: 0,
            }
        );
    }

    #[tokio::test]
    async fn a_socket_that_keeps_failing_hands_the_service_loop_back() {
        let faults = SocketFaults::default();
        let queued = 1000;
        for _ in 0..queued {
            faults.fail_next_receive(std::io::ErrorKind::ConnectionReset.into());
        }
        let mut host = Host::bind_with_faults(
            HostConfig {
                bind: loopback(),
                max_peers: 8,
                channel_limit: 8,
            },
            faults.clone(),
        )
        .await
        .unwrap();

        assert!(host.service().await.unwrap().is_none());
        assert!(
            faults.pending() > 0,
            "one service call went through all {queued} errors before returning"
        );
    }

    #[test]
    fn socket_error_warnings_come_once_per_interval_and_count_the_ones_held_back() {
        let start = std::time::Instant::now();
        let mut throttle = WarningThrottle::default();
        let just_before = SOCKET_ERROR_WARNING_INTERVAL - Duration::from_millis(1);

        assert_eq!(throttle.due(start), Some(0));
        assert_eq!(throttle.due(start + Duration::from_millis(1)), None);
        assert_eq!(throttle.due(start + just_before), None);
        assert_eq!(throttle.due(start + SOCKET_ERROR_WARNING_INTERVAL), Some(2));
        assert_eq!(
            throttle.due(start + SOCKET_ERROR_WARNING_INTERVAL + Duration::from_millis(1)),
            None
        );
    }
}
