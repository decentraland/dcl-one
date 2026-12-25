use crate::pulse::hardening::DisconnectReason;
use crate::pulse::simulation::JoinBudget;
use crate::pulse::transport::Packet;
use crate::pulse::transport::host::{Event, Host, HostTraffic};
use crate::pulse::transport::silence::RelaySilence;
use crate::pulse::transport::webtransport::quic::SessionQueues;
use crate::pulse::transport::webtransport::{WtHost, WtMetrics};

use crate::pulse::metrics::labels::Transport;

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;

/// Bytes the reliable messages of all peers, on both transports, may take while they wait: a
/// quarter of the memory a Pulse process is given. [`JoinBudget`] keeps joins below it.
const MAX_QUEUED_BYTES: usize = 128 * 1024 * 1024;
/// How long the queue of an ended WebTransport session, which its own thread frees, may keep the
/// total passed before the next peer is ended. It takes milliseconds.
const RELEASE_TIME: Duration = Duration::from_secs(1);
/// How often the queues of all sessions are looked at meanwhile.
const RELEASE_CHECK: Duration = Duration::from_millis(5);

/// Only queues that are being freed keep the total passed: since when, and when all were last
/// looked at.
#[derive(Clone, Copy)]
struct Releasing {
    since: Instant,
    checked: Instant,
}

pub struct Transports {
    enet: Host,
    wt: Option<WtHost>,
    wt_events: Option<UnboundedReceiver<Event>>,
    enet_capacity: u32,
    silence: RelaySilence,
    max_queued_bytes: usize,
    releasing: Option<Releasing>,
}

impl Transports {
    pub fn enet_only(enet: Host, enet_capacity: u32) -> Self {
        Self {
            enet,
            wt: None,
            wt_events: None,
            enet_capacity,
            silence: RelaySilence::default(),
            max_queued_bytes: MAX_QUEUED_BYTES,
            releasing: None,
        }
    }

    pub fn with_webtransport(
        enet: Host,
        enet_capacity: u32,
        wt: WtHost,
        wt_events: UnboundedReceiver<Event>,
    ) -> Self {
        Self {
            enet,
            wt: Some(wt),
            wt_events: Some(wt_events),
            enet_capacity,
            silence: RelaySilence::default(),
            max_queued_bytes: MAX_QUEUED_BYTES,
            releasing: None,
        }
    }

    /// The WebTransport host's cumulative drop counters, when one is configured.
    pub(crate) fn wt_metrics(&self) -> Option<&WtMetrics> {
        self.wt.as_ref().map(WtHost::counters)
    }

    /// The depth of the WebTransport queues: events from the transport thread the server has not
    /// read, and commands for the thread it has not drained. `None` without a WebTransport host.
    pub(crate) fn wt_queue_depths(&self) -> Option<(usize, usize)> {
        let wt = self.wt.as_ref()?;
        let inbound = self.wt_events.as_ref().map_or(0, UnboundedReceiver::len);
        let outbound = wt.counters().outbound_depth.load(Ordering::Relaxed);
        Some((inbound, usize::try_from(outbound).unwrap_or(0)))
    }

    /// Bytes of `transport`'s global data and control send budgets held by queued application
    /// packets. `None` for WebTransport without a host.
    pub(crate) fn application_budget_used(&self, transport: Transport) -> Option<(usize, usize)> {
        match transport {
            Transport::Enet => Some(self.enet.application_budget_used()),
            Transport::WebTransport => self.wt.as_ref().map(WtHost::application_budget_used),
        }
    }

    /// What the ENet host sent and failed to send since the last call.
    pub(crate) fn take_enet_traffic(&mut self) -> HostTraffic {
        self.enet.take_traffic()
    }

    pub(crate) fn owns_wt(&self, peer: u32) -> bool {
        self.wt.is_some() && peer >= self.enet_capacity
    }

    pub async fn service(&mut self) -> std::io::Result<Option<Event>> {
        let Self {
            enet, wt_events, ..
        } = self;
        let event = match wt_events.as_mut() {
            Some(rx) => {
                tokio::select! {
                    enet_event = enet.service() => enet_event,
                    wt_event = rx.recv() => Ok(wt_event),
                }
            }
            None => enet.service().await,
        }?;
        match &event {
            Some(Event::Receive { peer, .. }) => self.silence.heard(*peer as u32, Instant::now()),
            Some(Event::Disconnect { peer }) => self.silence.forget(*peer as u32),
            _ => {}
        }
        Ok(event)
    }

    pub fn peer_ip(&mut self, peer: u32) -> Option<String> {
        if self.owns_wt(peer) {
            None
        } else {
            self.enet.peer_ip(enet_peer(peer))
        }
    }

    /// The smoothed round-trip time to `peer`: ENet's own, or for WebTransport the latest the
    /// transport thread refreshed. `None` when the peer has no connection to measure.
    pub(crate) fn peer_rtt(&mut self, peer: u32) -> Option<Duration> {
        if self.owns_wt(peer) {
            self.wt.as_ref()?.peer_rtt(peer)
        } else {
            self.enet.peer_rtt(enet_peer(peer))
        }
    }

    /// Queues `packet` for `peer`; the result is whether the transport took it (see
    /// [`Host::send`] for ENet; for WebTransport, whether its thread accepted it).
    pub async fn send(&mut self, peer: u32, packet: Packet) -> std::io::Result<bool> {
        let taken = if self.owns_wt(peer) {
            self.wt.as_ref().is_some_and(|wt| wt.send(peer, packet))
        } else {
            self.enet.send(enet_peer(peer), packet).await?
        };
        self.end_longest_queue_past_the_total();
        Ok(taken)
    }

    /// Bytes of the reliable messages that wait for all peers.
    pub(crate) fn queued_bytes(&self) -> usize {
        let sessions = self.wt.as_ref().map(WtHost::queues);
        self.enet.queued_bytes() + sessions.map_or(0, SessionQueues::bytes)
    }

    /// Bytes of the reliable messages that wait for `peer`.
    pub(crate) fn queued_for(&self, peer: u32) -> usize {
        if self.owns_wt(peer) {
            self.wt.as_ref().map_or(0, |wt| wt.queued_for(peer))
        } else {
            self.enet.queued_for(enet_peer(peer))
        }
    }

    /// Whether positions of earlier ticks still wait for `peer`'s link. ENet sends or drops them
    /// at once.
    pub(crate) fn link_behind(&self, peer: u32) -> bool {
        self.owns_wt(peer) && self.wt.as_ref().is_some_and(|wt| wt.link_behind(peer))
    }

    /// What the next tick may queue to bring players into view.
    pub(crate) fn join_budget(&self) -> JoinBudget {
        JoinBudget::new(self.max_queued_bytes, self.queued_bytes())
    }

    #[cfg(test)]
    pub(crate) fn set_max_queued_bytes(&mut self, bytes: usize) {
        self.max_queued_bytes = bytes;
    }

    /// Past [`MAX_QUEUED_BYTES`], ends the peer with the longest queue of both transports: that
    /// frees the most, and a peer that keeps up has a short one.
    fn end_longest_queue_past_the_total(&mut self) {
        if self.queued_bytes() <= self.max_queued_bytes {
            self.releasing = None;
            return;
        }
        if let Some(releasing) = self.releasing
            && releasing.checked.elapsed() < RELEASE_CHECK
        {
            return;
        }
        let sessions = self.wt.as_ref().map(WtHost::queues);
        let enet = self.enet.queued_bytes();
        let live = sessions.map_or_else(Vec::new, SessionQueues::live);
        let live_bytes: usize = live.iter().map(|(_, bytes)| bytes).sum();
        if enet + live_bytes <= self.max_queued_bytes {
            let checked = Instant::now();
            let since = self.releasing.map_or(checked, |releasing| releasing.since);
            if checked.duration_since(since) < RELEASE_TIME {
                self.releasing = Some(Releasing { since, checked });
                return;
            }
        }
        self.releasing = None;
        let longest = live.into_iter().max_by_key(|&(_, bytes)| bytes);
        let peer = self.enet.longest_queue();
        match (sessions, longest) {
            (Some(queues), Some((id, bytes))) if bytes > peer.map_or(0, |(_, most)| most) => {
                queues.abandon(id);
            }
            _ => {
                if let Some((peer, _)) = peer {
                    self.enet.abandon(peer);
                }
            }
        }
    }

    pub async fn send_application(&mut self, peer: u32, packet: Packet) -> std::io::Result<()> {
        self.queue_application(peer, packet, false).await
    }

    pub async fn send_control(&mut self, peer: u32, packet: Packet) -> std::io::Result<()> {
        self.queue_application(peer, packet, true).await
    }

    async fn queue_application(
        &mut self,
        peer: u32,
        packet: Packet,
        control: bool,
    ) -> std::io::Result<()> {
        let queued = if self.owns_wt(peer) {
            self.wt
                .as_ref()
                .expect("owns WebTransport peer")
                .queue_application(peer, packet, control)
        } else if peer < self.enet_capacity {
            self.enet
                .queue_application(enet_peer(peer), packet, control)
                .await
        } else {
            Err(std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "application peer unavailable",
            ))
        };
        self.end_longest_queue_past_the_total();
        queued
    }

    pub fn watch_relay_silence(&mut self, peer: u32, watched: bool) {
        if self.owns_wt(peer) {
            self.silence.watch(peer, watched, Instant::now());
        }
    }

    pub fn silent_relay_peers(&self, now: Instant) -> Vec<u32> {
        self.silence.silent(now)
    }

    #[cfg(test)]
    pub(crate) fn enet_timeout(&mut self, peer: u32) -> Option<(u32, u32)> {
        self.enet.peer_timeout(enet_peer(peer))
    }

    /// WebTransport sends dispatch immediately over their mpsc channel; only ENet batches.
    pub fn flush(&mut self) {
        self.enet.flush();
    }

    pub(crate) fn shutdown_enet(&mut self, reason: u32) {
        self.enet.disconnect_connected(reason);
    }

    pub async fn disconnect(&mut self, peer: u32, reason: DisconnectReason) -> std::io::Result<()> {
        self.silence.forget(peer);
        if self.owns_wt(peer) {
            if let Some(wt) = &self.wt {
                wt.disconnect(peer, reason.code());
            }
            Ok(())
        } else {
            self.enet.disconnect(enet_peer(peer), reason.code()).await
        }
    }

    pub(crate) fn refuse_webtransport_connection(&self, connection: u64, reason: DisconnectReason) {
        if let Some(wt) = &self.wt {
            wt.refuse_connection(connection, reason.code());
        }
    }

    pub async fn disconnect_now(
        &mut self,
        peer: u32,
        reason: DisconnectReason,
    ) -> std::io::Result<()> {
        self.silence.forget(peer);
        if self.owns_wt(peer) {
            if let Some(wt) = &self.wt {
                wt.disconnect(peer, reason.code());
            }
            Ok(())
        } else {
            self.enet
                .disconnect_now(enet_peer(peer), reason.code())
                .await
        }
    }
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use crate::pulse::transport::HostConfig;
    use crate::pulse::transport::webtransport::WtConfig;
    use sha2::{Digest, Sha256};
    use std::time::Duration;

    pub(crate) const SLOT_BASE: u32 = 100;

    pub(crate) struct Listening {
        wt: WtHost,
        events: UnboundedReceiver<Event>,
        hash: Vec<u8>,
    }

    pub(crate) fn listen(slot_capacity: usize) -> Listening {
        listen_polling(slot_capacity, 1)
    }

    /// The WebTransport thread takes what is sent when a client does something, or after
    /// `service_timeout_ms`.
    pub(crate) fn listen_polling(slot_capacity: usize, service_timeout_ms: u64) -> Listening {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
        let hash = Sha256::digest(cert.cert.der()).to_vec();
        let (wt, events) = WtHost::start(WtConfig {
            bind_addr: "127.0.0.1:0".parse().unwrap(),
            cert_pem: cert.cert.pem(),
            key_pem: cert.signing_key.serialize_pem(),
            slot_base: SLOT_BASE,
            slot_capacity,
            max_message_bytes: 4096,
            max_datagram_bytes: 1200,
            service_timeout_ms,
            server_full_reason: 6,
        })
        .unwrap();
        Listening { wt, events, hash }
    }

    pub(crate) async fn connect(
        listening: Listening,
        clients: usize,
    ) -> (Transports, Vec<(u32, web_transport_quinn::Session)>) {
        let address = listening.wt.local_addr();
        let enet = Host::bind(HostConfig {
            bind: "127.0.0.1:0".parse().unwrap(),
            max_peers: 1,
            channel_limit: 3,
        })
        .await
        .unwrap();
        let mut transports =
            Transports::with_webtransport(enet, SLOT_BASE, listening.wt, listening.events);
        let mut connected = vec![];
        for _ in 0..clients {
            let client = web_transport_quinn::ClientBuilder::new()
                .with_server_certificate_hashes(vec![listening.hash.clone()])
                .unwrap();
            let session = client
                .connect(url::Url::parse(&format!("https://{address}/")).unwrap())
                .await
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            let peer = loop {
                assert!(Instant::now() < deadline, "WebTransport connect timed out");
                if let Some(Event::Connect { peer, .. }) = transports.service().await.unwrap() {
                    break peer as u32;
                }
            };
            connected.push((peer, session));
        }
        (transports, connected)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::transport::host::PACKET_OVERHEAD;
    use crate::pulse::transport::silence::RELAY_SILENCE;
    use crate::pulse::transport::webtransport::framing::STREAM_HEADER_SIZE;
    use crate::pulse::transport::webtransport::framing::stream_frame;
    use crate::pulse::transport::webtransport::quic::QUEUED_FRAME_OVERHEAD;
    use std::io::ErrorKind;
    use std::time::Duration;

    #[test]
    fn a_webtransport_relay_member_is_silent_five_seconds_after_its_last_message() {
        let listening = testing::listen(2);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 2).await;
            let (quiet, talking) = (connected[0].0, connected[1].0);
            transports.watch_relay_silence(quiet, true);
            transports.watch_relay_silence(talking, true);
            transports.watch_relay_silence(0, true);
            let (mut send, _recv) = connected[1].1.open_bi().await.unwrap();
            let before = Instant::now();
            send.write_all(&stream_frame(b"input")).await.unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                assert!(Instant::now() < deadline, "WebTransport receive timed out");
                if let Some(Event::Receive { peer, .. }) = transports.service().await.unwrap() {
                    assert_eq!(peer as u32, talking);
                    break;
                }
            }
            let heard = Instant::now();
            let short = RELAY_SILENCE - Duration::from_nanos(1);
            assert_eq!(transports.silent_relay_peers(before + short), vec![quiet]);
            assert_eq!(
                transports.silent_relay_peers(heard + RELAY_SILENCE),
                vec![quiet, talking]
            );
            transports.watch_relay_silence(quiet, false);
            assert_eq!(
                transports.silent_relay_peers(heard + RELAY_SILENCE),
                vec![talking]
            );
            transports
                .disconnect_now(talking, DisconnectReason::AuthFailed)
                .await
                .unwrap();
            assert_eq!(
                transports.silent_relay_peers(heard + RELAY_SILENCE),
                Vec::<u32>::new()
            );
        });
    }

    #[test]
    fn a_control_notice_reaches_a_webtransport_peer_whose_data_budget_is_full() {
        let listening = testing::listen(1);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 1).await;
            let peer = connected[0].0;
            let payload = || Packet::reliable(0, vec![7; 1024]);
            let notice = || Packet::reliable(0, vec![7; 18]);
            while transports.send_application(peer, payload()).await.is_ok() {}
            let refused = transports.send_application(peer, notice()).await;
            assert_eq!(refused.unwrap_err().kind(), ErrorKind::WouldBlock);
            for _ in 0..16 {
                transports.send_control(peer, notice()).await.unwrap();
            }
            let refused = transports.send_application(peer, notice()).await;
            assert_eq!(refused.unwrap_err().kind(), ErrorKind::WouldBlock);
            let exhausted = loop {
                if let Err(error) = transports.send_control(peer, payload()).await {
                    break error;
                }
            };
            assert_eq!(exhausted.kind(), ErrorKind::WouldBlock);
        });
    }

    /// Reads the transport's events for a moment and returns whether `peer` left.
    async fn left(transports: &mut Transports, peer: u32) -> bool {
        let wait = Duration::from_millis(5);
        matches!(
            tokio::time::timeout(wait, transports.service()).await,
            Ok(Ok(Some(Event::Disconnect { peer: left }))) if left as u32 == peer
        )
    }

    #[test]
    fn a_webtransport_client_that_stops_reading_is_disconnected_with_a_code_it_retries() {
        const FRAME: usize = 4000;
        let listening = testing::listen(2);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 2).await;
            let (stopped, reading) = (connected[0].0, connected[1].0);
            // Opens the reliable stream and never reads it. QUIC still answers for the client.
            let (mut send, _unread) = connected[0].1.open_bi().await.unwrap();
            send.write_all(&stream_frame(b"input")).await.unwrap();

            let mut sent = 0;
            while !left(&mut transports, stopped).await {
                assert!(
                    sent < 64 * 1024 * 1024,
                    "{sent} bytes queued for a client that reads nothing"
                );
                for _ in 0..64 {
                    transports
                        .send(stopped, Packet::reliable(0, vec![7; FRAME]))
                        .await
                        .unwrap();
                    sent += FRAME;
                }
            }

            let closed = connected[0].1.closed().await;
            assert!(
                matches!(
                    &closed,
                    web_transport_quinn::SessionError::WebTransportError(
                        web_transport_quinn::WebTransportError::Closed(code, _)
                    ) if *code == DisconnectReason::Graceful.code()
                ),
                "{closed:?}"
            );
            let backlogged = &transports.wt_metrics().unwrap().sessions_backlogged;
            assert_eq!(backlogged.load(Ordering::Relaxed), 1);
            assert!(connected[1].1.close_reason().is_none());
            assert!(!left(&mut transports, reading).await);
        });
    }

    /// Neither client reads: one is on ENet, and the two on WebTransport never open their stream.
    #[test]
    fn past_the_total_only_the_longest_queue_of_both_transports_is_ended() {
        const FRAME: usize = 1000;
        let listening = testing::listen(2);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 2).await;
            let _native = connect_native(&mut transports).await;
            let (long, short) = (connected[0].0, connected[1].0);
            let web = FRAME + STREAM_HEADER_SIZE + QUEUED_FRAME_OVERHEAD;
            let enet = FRAME + PACKET_OVERHEAD;

            // Fills the total: 60 frames for ENet, then 50 and 10 for the two sessions.
            transports.max_queued_bytes = 60 * enet + 60 * web;
            queue(&mut transports, 0, 60, 60 * enet).await;
            queue(&mut transports, long, 50, 60 * enet + 50 * web).await;
            queue(&mut transports, short, 10, 60 * enet + 60 * web).await;
            assert_eq!(ended(&mut transports), (0, 0));
            let queued = [0, long, short].map(|peer| transports.queued_for(peer));
            assert_eq!(queued, [60 * enet, 50 * web, 10 * web]);

            // The frame that passes the total is for a short queue, which keeps it.
            queue(&mut transports, short, 1, 61 * web).await;
            assert_eq!(transports.enet.queued_bytes(), 0);
            assert_eq!(ended(&mut transports), (1, 0));

            transports.max_queued_bytes = 61 * web;
            queue(&mut transports, short, 1, 12 * web).await;
            assert_eq!(ended(&mut transports), (0, 1));
            assert!(connected[1].1.close_reason().is_none());
            assert!(!left(&mut transports, short).await);
        });
    }

    /// Connects a client on ENet, which gets slot 0 and acknowledges nothing after that.
    async fn connect_native(transports: &mut Transports) -> rusty_enet::Host<std::net::UdpSocket> {
        let mut native = rusty_enet::Host::new(
            std::net::UdpSocket::bind("127.0.0.1:0").unwrap(),
            rusty_enet::HostSettings::default(),
        )
        .unwrap();
        let address = transports.enet.local_addr().unwrap();
        native.connect(address, 3, 0).unwrap();
        let deadline = Instant::now() + crate::shared::test_wait::HANG_GUARD;
        while transports.peer_rtt(0).is_none() {
            assert!(Instant::now() < deadline, "ENet connect timed out");
            native.service().unwrap();
            transports.service().await.unwrap();
        }
        native
    }

    #[test]
    fn past_the_total_the_only_queue_is_ended_once() {
        ends_one_session(1, false);
    }

    #[test]
    fn past_the_total_one_of_four_equal_queues_is_ended() {
        ends_one_session(4, false);
    }

    #[test]
    fn past_the_total_one_of_the_equal_queues_of_both_transports_is_ended() {
        ends_one_session(3, true);
    }

    /// Fills equal queues, for `sessions` and with `native` for a peer on ENet, that pass the total
    /// by half of one. A session gives its queue back a moment after it is ended, and until then
    /// nobody else is ended for the same bytes.
    fn ends_one_session(sessions: usize, native: bool) {
        const FRAME: usize = 32;
        const WEB: usize = FRAME + STREAM_HEADER_SIZE + QUEUED_FRAME_OVERHEAD;
        const QUEUE: usize = 20_000 * WEB;
        let listening = testing::listen(sessions);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, sessions).await;
            let mut queues: Vec<_> = connected.iter().map(|(id, _)| (*id, WEB)).collect();
            let mut _client = None;
            if native {
                _client = Some(connect_native(&mut transports).await);
                queues.push((0, FRAME + PACKET_OVERHEAD));
            }
            let mut total = 0;
            for (peer, cost) in queues {
                for _ in 0..QUEUE / cost {
                    let packet = Packet::reliable(0, vec![7; FRAME]);
                    assert!(transports.send(peer, packet).await.unwrap());
                    total += cost;
                }
            }
            assert_eq!(transports.queued_bytes(), total);

            transports.max_queued_bytes = total - QUEUE / 2;
            let deadline = Instant::now() + crate::shared::test_wait::HANG_GUARD;
            while transports.queued_bytes() > total - QUEUE {
                assert!(Instant::now() < deadline, "the queue was never freed");
                transports.end_longest_queue_past_the_total();
            }
            assert_eq!(ended(&mut transports), (0, 1));
        });
    }

    #[test]
    fn a_session_that_never_gives_its_queue_back_does_not_lift_the_total() {
        const HELD: usize = 1_000_000;
        let listening = testing::listen(2);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 2).await;
            let web = 1000 + STREAM_HEADER_SIZE + QUEUED_FRAME_OVERHEAD;
            queue(&mut transports, connected[0].0, 1, web).await;
            let sessions = transports.wt.as_ref().unwrap().queues();
            let _held = sessions.hold(longest(sessions), HELD);
            transports.max_queued_bytes = usize::MAX;
            for _ in 0..10 {
                let packet = Packet::reliable(0, vec![7; 1000]);
                assert!(transports.send(connected[1].0, packet).await.unwrap());
            }

            transports.max_queued_bytes = HELD;
            let started = Instant::now();
            let mut web_ended = 0;
            while web_ended < 2 {
                assert!(
                    started.elapsed() < crate::shared::test_wait::HANG_GUARD,
                    "{web_ended} ended, and the total is still passed"
                );
                tokio::time::sleep(Duration::from_millis(1)).await;
                transports.end_longest_queue_past_the_total();
                web_ended = ended(&mut transports).1;
            }
            assert!(
                started.elapsed() >= RELEASE_TIME,
                "it had no time to free it"
            );
        });
    }

    /// Keeps [`RELEASE_TIME`] from running out for the session that is freeing its queue.
    fn allow_more_time(transports: &mut Transports) {
        if let Some(releasing) = &mut transports.releasing {
            releasing.since = Instant::now();
        }
    }

    #[test]
    fn while_a_session_frees_its_queue_the_others_are_looked_at_now_and_then() {
        const HELD: usize = 1_000_000;
        const SENDS: usize = 2_000;
        let listening = testing::listen(3);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 3).await;
            let [held, growing, other] = [0, 1, 2].map(|at| connected[at].0);
            let message = || Packet::reliable(0, vec![7; 1000]);
            let short = || Packet::reliable(0, vec![7]);
            assert!(transports.send(held, message()).await.unwrap());
            let sessions = transports.wt.as_ref().unwrap().queues();
            let _held = sessions.hold(longest(sessions), HELD);
            transports.max_queued_bytes = HELD;

            assert!(transports.send(other, message()).await.unwrap());
            assert_eq!(ended(&mut transports), (0, 1), "ended by the first send");
            let started = Instant::now();
            let mut looks = std::collections::HashSet::new();
            for _ in 0..SENDS {
                assert!(transports.send(other, short()).await.unwrap());
                looks.extend(transports.releasing.map(|releasing| releasing.checked));
                allow_more_time(&mut transports);
            }
            let most = started.elapsed().as_millis() / RELEASE_CHECK.as_millis() + 2;
            assert!(
                looks.len() as u128 <= most,
                "{} looks, {most} at most",
                looks.len()
            );

            // The queues still open pass the total by themselves.
            for _ in 0..HELD / 1000 {
                allow_more_time(&mut transports);
                assert!(transports.send(growing, message()).await.unwrap());
            }
            let deadline = Instant::now() + crate::shared::test_wait::HANG_GUARD;
            while ended(&mut transports).1 < 2 {
                assert!(Instant::now() < deadline, "the total stays passed");
                tokio::time::sleep(Duration::from_millis(1)).await;
                allow_more_time(&mut transports);
                assert!(transports.send(other, short()).await.unwrap());
            }
            connected[1].1.closed().await;
            assert!(connected[2].1.close_reason().is_none());
        });
    }

    /// Bytes a reliable message of `payload` bytes counts for a WebTransport session.
    fn counted(payload: usize) -> usize {
        payload + STREAM_HEADER_SIZE + QUEUED_FRAME_OVERHEAD
    }

    async fn freed(transports: &Transports) {
        let deadline = Instant::now() + crate::shared::test_wait::HANG_GUARD;
        while transports.queued_bytes() > 0 {
            let left = transports.queued_bytes();
            assert!(Instant::now() < deadline, "{left} bytes never freed");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    #[test]
    fn a_reliable_message_counts_once_from_when_it_is_sent_until_it_is_written_or_dropped() {
        let hang_ms = crate::casts::millis(crate::shared::test_wait::HANG_GUARD);
        let listening = testing::listen_polling(1, hang_ms);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 1).await;
            let (peer, session) = &connected[0];
            let message = |payload| Packet::reliable(0, vec![7; payload]);

            // The WebTransport thread sleeps: the client does nothing.
            for sent in 1..=3 {
                assert!(transports.send(*peer, message(1000)).await.unwrap());
                assert_eq!(transports.queued_for(*peer), sent * counted(1000));
                assert_eq!(transports.queued_bytes(), sent * counted(1000));
            }
            transports
                .send_application(*peer, message(1000))
                .await
                .unwrap();
            assert_eq!(transports.queued_for(*peer), 4 * counted(1000));

            // Written, once the client opens its stream.
            let (mut send, _recv) = session.open_bi().await.unwrap();
            send.write_all(&stream_frame(b"input")).await.unwrap();
            freed(&transports).await;

            // Dropped: one is over `max_message_bytes`, and the session closes before the other.
            assert!(transports.send(*peer, message(5000)).await.unwrap());
            assert!(transports.send(*peer, message(1000)).await.unwrap());
            let both = counted(5000) + counted(1000);
            assert_eq!(transports.queued_for(*peer), both);
            session.close(0, b"");
            freed(&transports).await;
        });
    }

    #[test]
    fn messages_for_a_stopped_webtransport_thread_do_not_stay_counted() {
        let listening = testing::listen(1);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 1).await;
            let peer = connected[0].0;
            // It stops once nobody listens to its events.
            transports.wt_events = None;
            let deadline = Instant::now() + crate::shared::test_wait::HANG_GUARD;
            let message = || Packet::reliable(0, vec![7; 1000]);
            while transports.send(peer, message()).await.unwrap() {
                assert!(Instant::now() < deadline, "the thread never stopped");
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            freed(&transports).await;
            assert!(!transports.send(peer, message()).await.unwrap());
            assert_eq!(transports.queued_bytes(), 0);
        });
    }

    fn longest(sessions: &SessionQueues) -> u64 {
        let live = sessions.live();
        live.into_iter().max_by_key(|&(_, bytes)| bytes).unwrap().0
    }

    /// Sends `frames` to `peer` and waits until `total` bytes are queued for all peers: a
    /// WebTransport session frees its queue on its own time.
    async fn queue(transports: &mut Transports, peer: u32, frames: usize, total: usize) {
        for _ in 0..frames {
            let packet = Packet::reliable(0, vec![7; 1000]);
            assert!(transports.send(peer, packet).await.unwrap());
        }
        let deadline = Instant::now() + crate::shared::test_wait::HANG_GUARD;
        loop {
            transports.end_longest_queue_past_the_total();
            let queued = transports.queued_bytes();
            if queued == total {
                break;
            }
            assert!(Instant::now() < deadline, "{queued} of {total} queued");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    /// Peers ended for their queue since the last call on ENet, and ever on WebTransport.
    fn ended(transports: &mut Transports) -> (u64, u64) {
        let web = &transports.wt_metrics().unwrap().sessions_backlogged;
        let web = web.load(Ordering::Relaxed);
        (transports.take_enet_traffic().backlogged, web)
    }

    #[test]
    fn a_webtransport_client_that_reads_late_gets_all_of_the_largest_join_in_order() {
        // More than `joining_the_largest_crowd_takes_less_than_half_a_queue` measures.
        const FRAMES: u32 = 1000;
        const FRAME: usize = 4000;
        let listening = testing::listen(1);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async move {
            let (mut transports, connected) = testing::connect(listening, 1).await;
            let peer = connected[0].0;
            let (mut send, mut recv) = connected[0].1.open_bi().await.unwrap();
            send.write_all(&stream_frame(b"input")).await.unwrap();
            for number in 0..FRAMES {
                let mut data = number.to_le_bytes().to_vec();
                data.resize(FRAME, 7);
                transports
                    .send(peer, Packet::reliable(0, data))
                    .await
                    .unwrap();
            }
            for _ in 0..100 {
                assert!(!left(&mut transports, peer).await);
            }

            let mut frame = vec![0; stream_frame(&[7; FRAME]).len()];
            for number in 0..FRAMES {
                recv.read_exact(&mut frame).await.unwrap();
                let payload = &frame[frame.len() - FRAME..];
                assert_eq!(payload[..4], number.to_le_bytes());
            }
        });
    }
}

/// An ENet peer's id; ENet owns the slots below `enet_capacity`.
#[allow(
    clippy::cast_possible_truncation,
    reason = "ENet owns the slots below enet_capacity, ENET_CAPACITY (4095) in the server"
)]
#[inline]
fn enet_peer(peer: u32) -> u16 {
    peer as u16
}
