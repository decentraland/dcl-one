//! Disconnect reasons and per-transport connection counts, read from a recorder the test owns.

use super::*;
use crate::protocol::pulse::decentraland::pulse::{HandshakeRequest, ParcelRect};
use crate::pulse::metrics::lifecycle::HandshakeOutcome;
use crate::pulse::metrics::register_all_series;
use crate::pulse::transport::multi::testing;
use dcl_metrics::PrometheusHandle;

const IP: &str = "192.0.2.1";

/// A recorder local to this thread for the life of the guard, which a test holds across awaits
/// (the test runtime is single-threaded).
pub(super) fn recorder() -> (PrometheusHandle, impl Drop) {
    // Leaked so the guard can outlive this function; a test process is short-lived.
    let recorder = Box::leak(Box::new(
        crate::metrics::prometheus_builder()
            .unwrap()
            .build_recorder(),
    ));
    let handle = recorder.handle();
    let guard = dcl_metrics::set_default_local_recorder(recorder);
    register_all_series();
    (handle, guard)
}

pub(super) async fn enet_transports(capacity: u32) -> Transports {
    let host = Host::bind(HostConfig {
        bind: "127.0.0.1:0".parse().unwrap(),
        max_peers: 4,
        channel_limit: 8,
    })
    .await
    .unwrap();
    Transports::enet_only(host, capacity)
}

fn disconnects(rendered: &str, reason: DisconnectReason) -> String {
    let series = format!("pulse_disconnects_total{{reason=\"{}\"}}", reason.label());
    rendered
        .lines()
        .find(|line| line.starts_with(&series))
        .unwrap_or_else(|| panic!("{series} missing in `{rendered}`"))
        .to_string()
}

/// Asserts that `reason` counted `expected` and every other reason counted none.
fn assert_only(rendered: &str, reason: DisconnectReason, expected: u32) {
    for other in DisconnectReason::ALL {
        let want = if other == reason { expected } else { 0 };
        let line = disconnects(rendered, other);
        assert!(
            line.ends_with(&format!(" {want}")),
            "{} should read {want}: `{line}`",
            other.label()
        );
    }
}

#[tokio::test]
async fn a_refused_connect_counts_its_reason() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server.ip_limiter_options.enabled = true;
    server.ip_limiter_options.max_concurrency = 1;

    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    server
        .on_connect(&mut transports, 2, Some(IP.into()), None, 0)
        .await
        .unwrap();
    server.flush_metrics(&mut transports);

    assert_only(
        &handle.render(),
        DisconnectReason::IpConnectionLimitExceeded,
        1,
    );
}

#[tokio::test]
async fn a_rate_limit_disconnect_counts_once() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    authed(&mut server, 1, "0xabc");
    server.gameplay_limiter = GameplayRateLimiter::new(1, 1, 1, 1);

    // The bucket refills once per second. Drop the second input each time until the
    // overflow has lasted long enough to disconnect the peer.
    use crate::pulse::hardening::INPUT_SUSTAINED_OVERFLOW_MS;
    let mut drops = 0;
    let action = loop {
        let elapsed = drops * 1000;
        let now = 1000 + elapsed;
        // Vary the position so duplicate suppression cannot account for the drop.
        let x = drops * 2;
        assert_eq!(server.dispatch(1, 0, &input_at(x), 0, now), Action::Applied);
        let overflow = server.dispatch(1, 0, &input_at(x + 1), 0, now);
        if elapsed >= INPUT_SUSTAINED_OVERFLOW_MS {
            break overflow;
        }
        assert_eq!(overflow, Action::Ignore);
        drops += 1;
    };
    assert_eq!(
        action,
        Action::Reject {
            reply: None,
            reason: DisconnectReason::InputRateExceeded
        }
    );
    // The same refusal applied twice, as when a second packet is queued behind the first.
    server
        .apply(&mut transports, 1, action.clone(), 0)
        .await
        .unwrap();
    server.apply(&mut transports, 1, action, 0).await.unwrap();
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    assert_only(&rendered, DisconnectReason::InputRateExceeded, 1);
    assert_eq!(
        reading(
            &rendered,
            r#"pulse_messages_ignored_total{transport="enet",reason="input_rate"}"#,
        ),
        u64::from(drops)
    );
}

#[tokio::test]
async fn a_disconnect_is_counted_once_per_connection() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();

    // Spend the corruption budget, then keep delivering the events already queued behind the
    // disconnect: more corrupt frames and an oversized one.
    for _ in 0..20 {
        server
            .on_corrupt_frame(&mut transports, 1, 1000)
            .await
            .unwrap();
    }
    server.flush_metrics(&mut transports);
    assert_only(&handle.render(), DisconnectReason::PacketCorrupted, 1);
    server.on_oversized_frame(&mut transports, 1).await.unwrap();
    server
        .on_corrupt_frame(&mut transports, 1, 1000)
        .await
        .unwrap();
    server.flush_metrics(&mut transports);
    assert_only(&handle.render(), DisconnectReason::PacketCorrupted, 1);

    // Once the transport reports the slot free, a new connection on it counts for itself.
    server.on_disconnect(&mut transports, 1).await.unwrap();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    server.on_oversized_frame(&mut transports, 1).await.unwrap();
    assert_only(&handle.render(), DisconnectReason::PacketCorrupted, 2);
}

#[tokio::test]
async fn a_relay_delivery_to_a_client_that_already_left_counts_no_server_disconnect() {
    use crate::protocol::pulse::decentraland::pulse::ApplicationPeerLeft;
    use crate::pulse::application_relay::state::Delivery;

    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    // A WebTransport peer the worker already removed: the send finds no peer to write to.
    let gone = crate::pulse::server::ENET_CAPACITY_U32 + 1;
    server.admitted_connections.insert(gone);
    let notice = Delivery {
        target: gone,
        unreliable: false,
        message: ServerMessage {
            message: Some(server_message::Message::ApplicationPeerLeft(
                ApplicationPeerLeft::default(),
            )),
        },
    };
    let _ = server
        .deliver_application(&mut transports, vec![notice], vec![])
        .await;
    server.flush_metrics(&mut transports);
    assert_only(&handle.render(), DisconnectReason::AuthFailed, 0);
}

#[test]
fn open_and_closed_connections_are_counted_per_transport() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let wt_peer = connected[0].0;
        let mut server = PulseServer::new();

        server
            .on_connect(&mut transports, 0, Some(IP.into()), None, 0)
            .await
            .unwrap();
        server
            .on_connect(&mut transports, wt_peer, None, None, 0)
            .await
            .unwrap();
        server.on_disconnect(&mut transports, 0).await.unwrap();
        server.flush_metrics(&mut transports);

        let rendered = handle.render();
        for (series, want) in [
            ("pulse_connections_opened_total{transport=\"enet\"}", 1),
            (
                "pulse_connections_opened_total{transport=\"webtransport\"}",
                1,
            ),
            ("pulse_connections_closed_total{transport=\"enet\"}", 1),
            (
                "pulse_connections_closed_total{transport=\"webtransport\"}",
                0,
            ),
            ("pulse_connections{transport=\"enet\"}", 0),
            ("pulse_connections{transport=\"webtransport\"}", 1),
        ] {
            assert_eq!(reading(&rendered, series), want, "{series}");
        }
    });
}

#[tokio::test]
async fn a_close_counts_under_the_transport_the_connection_opened_on() {
    let (handle, _guard) = recorder();
    // An ENet-only transport owns no WebTransport slot, so it would name every peer `enet`.
    let transports = &mut enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .connect_pending(1, IP.into(), 0, Transport::WebTransport)
        .unwrap();
    server.on_disconnect(transports, 1).await.unwrap();
    server.flush_metrics(transports);

    let rendered = handle.render();
    for (series, want) in [
        (
            "pulse_connections_opened_total{transport=\"webtransport\"}",
            1,
        ),
        (
            "pulse_connections_closed_total{transport=\"webtransport\"}",
            1,
        ),
        ("pulse_connections_closed_total{transport=\"enet\"}", 0),
        ("pulse_connections{transport=\"webtransport\"}", 0),
    ] {
        assert_eq!(reading(&rendered, series), want, "{series}");
    }
}

/// The value of one rendered series, `series` being the name with its label set.
pub(super) fn reading(rendered: &str, series: &str) -> u64 {
    let prefix = format!("{series} ");
    rendered
        .lines()
        .find_map(|line| line.strip_prefix(&prefix))
        .unwrap_or_else(|| panic!("{series} missing in `{rendered}`"))
        .trim()
        .parse()
        .unwrap()
}

fn handshake_outcome(rendered: &str, outcome: &str) -> u64 {
    reading(
        rendered,
        &format!("pulse_handshakes_total{{protocol=\"legacy\",outcome=\"{outcome}\"}}"),
    )
}

/// The handshake outcomes that admit or refuse a connection, each recorded once.
const DECISIONS: [HandshakeOutcome; 9] = [
    HandshakeOutcome::PlayerAccepted,
    HandshakeOutcome::ListenerAccepted,
    HandshakeOutcome::VerifyFailed,
    HandshakeOutcome::ReplayForgotten,
    HandshakeOutcome::ReplayFutureDated,
    HandshakeOutcome::AttemptsExceeded,
    HandshakeOutcome::ReplayCapacity,
    HandshakeOutcome::ReplayStorage,
    HandshakeOutcome::ListenerBuildFailed,
];

/// Asserts that each decision outcome reads as listed and every other decision reads 0.
fn assert_outcomes(rendered: &str, expected: &[(&str, u64)]) {
    for outcome in DECISIONS.map(HandshakeOutcome::label) {
        let want = expected
            .iter()
            .find(|(name, _)| *name == outcome)
            .map_or(0, |(_, count)| *count);
        assert_eq!(
            handshake_outcome(rendered, outcome),
            want,
            "outcome {outcome} in `{rendered}`"
        );
    }
}

fn player_handshake(auth_chain: &[u8]) -> Vec<u8> {
    client_msg(client_message::Message::Handshake(HandshakeRequest {
        auth_chain: auth_chain.to_vec(),
        ..Default::default()
    }))
}

fn listener_handshake(base: &[u8]) -> Vec<u8> {
    let auth_chain = match ClientMessage::decode(base).unwrap().message {
        Some(client_message::Message::Handshake(h)) => h.auth_chain,
        _ => panic!("base must be a player handshake"),
    };
    client_msg(client_message::Message::SceneListenerHandshake(
        SceneListenerHandshakeRequest {
            auth_chain,
            aoi: vec![SceneListenerAoi {
                realm: "realm".into(),
                parcel_rects: vec![ParcelRect {
                    min_x: 0,
                    min_z: 0,
                    max_x: 1,
                    max_z: 1,
                }],
            }],
            protocol_features: 0,
            grant: None,
        },
    ))
}

#[tokio::test]
async fn a_bad_signature_counts_verify_failed() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();

    let action = server.dispatch(1, channel::RELIABLE, &player_handshake(b"{}"), 1000, 0);
    assert!(matches!(action, Action::Reply(_)));
    server.apply(&mut transports, 1, action, 0).await.unwrap();
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    assert_outcomes(&rendered, &[("verify_failed", 1)]);
    assert_only(&rendered, DisconnectReason::AuthFailed, 0);
}

#[tokio::test]
async fn an_accepted_player_and_listener_count_once_each() {
    let (handle, _guard) = recorder();
    let (bytes, _, now_ms) = signed_handshake_request().await;

    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    let action = server.dispatch(1, channel::RELIABLE, &bytes, now_ms, 0);
    assert!(matches!(action, Action::Authenticated { .. }));
    server.apply(&mut transports, 1, action, 0).await.unwrap();
    // The same handshake again is answered from the first admission, not admitted anew.
    let again = server.dispatch(1, channel::RELIABLE, &bytes, now_ms, 0);
    assert!(matches!(again, Action::Reply(_)));
    server.apply(&mut transports, 1, again, 0).await.unwrap();

    let mut other = PulseServer::new();
    other
        .on_connect(&mut transports, 2, Some("192.0.2.2".into()), None, 0)
        .await
        .unwrap();
    let listener = listener_handshake(&bytes);
    let action = other.dispatch(2, channel::RELIABLE, &listener, now_ms, 0);
    assert!(matches!(action, Action::AuthenticatedListener { .. }));
    other.apply(&mut transports, 2, action, 0).await.unwrap();
    let again = other.dispatch(2, channel::RELIABLE, &listener, now_ms, 0);
    assert!(matches!(again, Action::Reply(_)));
    other.apply(&mut transports, 2, again, 0).await.unwrap();

    let rendered = handle.render();
    assert_outcomes(
        &rendered,
        &[("player_accepted", 1), ("listener_accepted", 1)],
    );
}

#[tokio::test]
async fn replay_capacity_and_storage_are_counted_apart() {
    let (handle, _guard) = recorder();
    let (bytes, _, timestamp) = signed_handshake_request().await;

    let mut full = PulseServer::with_config(4, 2, &[50], false);
    full.replay_policy =
        HandshakeReplayPolicy::new(true, crate::pulse::handshake::MAX_TIMESTAMP_SKEW_MS, 1);
    let other = timestamp.to_string();
    assert_eq!(
        full.replay_policy
            .try_admit(timestamp, None, "other-wallet", &other),
        Ok(())
    );
    full.peers
        .insert(1, PeerState::new(PeerConnectionState::PendingAuth, 0));
    assert!(matches!(
        full.dispatch(1, channel::RELIABLE, &bytes, timestamp, 1),
        Action::Reject {
            reason: DisconnectReason::ServerFull,
            ..
        }
    ));
    assert_outcomes(
        &handle.render(),
        &[("replay_capacity", 1), ("replay_storage", 0)],
    );

    let path = JournalPath::new("metrics-storage");
    let (mut failing, gate) = journaled_server(&path.0, timestamp);
    assert!(
        failing
            .dispatch_or_hold(1, channel::RELIABLE, &bytes, timestamp, 1)
            .is_none()
    );
    gate.send(WriterStep::Fail).unwrap();
    journal_settled(&mut failing).await;
    failing
        .peers
        .insert(2, PeerState::new(PeerConnectionState::PendingAuth, 0));
    assert!(matches!(
        failing.dispatch(2, channel::RELIABLE, &bytes, timestamp, 2),
        Action::Reject {
            reason: DisconnectReason::ServerFull,
            ..
        }
    ));
    assert_outcomes(
        &handle.render(),
        &[("replay_capacity", 1), ("replay_storage", 2)],
    );
}

#[tokio::test]
async fn a_failed_journal_shows_admission_closed_until_the_process_ends() {
    let (handle, _guard) = recorder();
    let closed = || reading(&handle.render(), "pulse_admission_closed");
    let mut transports = enet_transports(4).await;
    let path = JournalPath::new("admission-closed");
    let (bytes, _, timestamp) = signed_handshake_request().await;
    let (mut server, gate) = journaled_server(&path.0, timestamp);
    server.flush_metrics(&mut transports);
    assert_eq!(closed(), 0);

    assert!(
        server
            .dispatch_or_hold(1, channel::RELIABLE, &bytes, timestamp, 1)
            .is_none()
    );
    gate.send(WriterStep::Fail).unwrap();
    journal_settled(&mut server).await;
    for _ in 0..2 {
        server.flush_metrics(&mut transports);
        assert_eq!(closed(), 1);
    }
}

/// A write that hangs reports no error, so only the time its records wait shows it.
#[tokio::test]
async fn a_hung_journal_write_shows_how_long_its_records_wait() {
    for (step, closed) in [(WriterStep::Write, 0), (WriterStep::Fail, 1)] {
        let (handle, _guard) = recorder();
        let readings = || {
            let rendered = handle.render();
            (
                reading(&rendered, "pulse_replay_journal_wait_seconds"),
                reading(&rendered, "pulse_admission_closed"),
            )
        };
        let mut transports = enet_transports(4).await;
        let path = JournalPath::new("journal-wait");
        let (bytes, _, timestamp) = signed_handshake_request().await;
        let (mut server, gate) = journaled_server(&path.0, timestamp);
        assert!(
            server
                .dispatch_or_hold(1, channel::RELIABLE, &bytes, timestamp, 1)
                .is_none()
        );

        tokio::time::pause();
        for waited in [0, 30, 60] {
            server.flush_metrics(&mut transports);
            assert_eq!(readings(), (waited, 0));
            tokio::time::advance(std::time::Duration::from_secs(30)).await;
        }
        // The writer is an OS thread, so waiting for it needs the real clock.
        tokio::time::resume();
        gate.send(step).unwrap();
        journal_settled(&mut server).await;
        server.flush_metrics(&mut transports);
        assert_eq!(readings(), (0, closed));
    }
}

#[tokio::test]
async fn unauthenticated_input_counts_ignored_unauthenticated() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    let input = client_msg(client_message::Message::Input(PlayerStateInput {
        state: Some(PlayerState::default()),
        sample_ms: None,
    }));
    for _ in 0..2 {
        assert_eq!(
            server.dispatch(1, channel::UNRELIABLE_SEQUENCED, &input, 0, 0),
            Action::Ignore
        );
    }
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    for transport in ["enet", "webtransport"] {
        for reason in ["unauthenticated", "pending_disconnect", "empty_message"] {
            let want = u64::from(transport == "enet" && reason == "unauthenticated") * 2;
            let series = format!(
                "pulse_messages_ignored_total{{transport=\"{transport}\",reason=\"{reason}\"}}"
            );
            assert_eq!(reading(&rendered, &series), want, "{series}");
        }
    }
    // A second flush adds nothing: the tally was taken.
    server.flush_metrics(&mut transports);
    assert_eq!(
        reading(
            &handle.render(),
            "pulse_messages_ignored_total{transport=\"enet\",reason=\"unauthenticated\"}"
        ),
        2
    );
}

#[tokio::test]
async fn corrupt_packets_are_counted_before_the_budget_disconnects() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    for _ in 0..3 {
        assert_eq!(
            server.dispatch(1, channel::RELIABLE, &[0x0A, 0xFF], 1000, 1000),
            Action::Ignore
        );
    }
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    assert_eq!(
        reading(
            &rendered,
            "pulse_corrupted_packets_total{transport=\"enet\"}"
        ),
        3
    );
    assert_eq!(
        reading(
            &rendered,
            "pulse_corrupted_packets_total{transport=\"webtransport\"}"
        ),
        0
    );
    assert_only(&rendered, DisconnectReason::PacketCorrupted, 0);
}

#[test]
fn webtransport_drops_record_deltas_across_flushes() {
    use std::sync::atomic::Ordering::Relaxed;

    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async move {
        let (mut transports, _connected) = testing::connect(listening, 1).await;
        let mut server = PulseServer::new();
        let stale = "pulse_webtransport_drops_total{kind=\"datagram_stale\"}";

        let atomics = transports.wt_metrics().expect("a WebTransport host");
        atomics.datagrams_dropped_stale.fetch_add(3, Relaxed);
        server.flush_metrics(&mut transports);
        assert_eq!(reading(&handle.render(), stale), 3);
        let atomics = transports.wt_metrics().expect("a WebTransport host");
        atomics.datagrams_dropped_stale.fetch_add(2, Relaxed);
        server.flush_metrics(&mut transports);
        server.flush_metrics(&mut transports);
        assert_eq!(reading(&handle.render(), stale), 5);
        // The atomics stay cumulative: other readers still see every drop.
        let atomics = transports.wt_metrics().expect("a WebTransport host");
        assert_eq!(atomics.datagrams_dropped_stale.load(Relaxed), 5);

        atomics.peers_refused_full.fetch_add(1, Relaxed);
        server.flush_metrics(&mut transports);
        let rendered = handle.render();
        assert_eq!(
            reading(
                &rendered,
                "pulse_webtransport_drops_total{kind=\"refused_full\"}"
            ),
            1
        );
        assert_eq!(
            reading(&rendered, "pulse_disconnects_total{reason=\"server_full\"}"),
            1
        );
    });
}

#[test]
fn input_queued_behind_an_ended_peer_counts_pending_disconnect_on_its_transport() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let wt_peer = connected[0].0;
        let mut server = PulseServer::new();
        server
            .on_connect(&mut transports, 0, Some(IP.into()), None, 0)
            .await
            .unwrap();
        server
            .on_connect(&mut transports, wt_peer, None, None, 0)
            .await
            .unwrap();
        // The same wallet logs in on the enet peer: the WebTransport incumbent is ended and its
        // state removed while the transport still holds events queued for it.
        let login = Action::Authenticated {
            wallet: "0xabc".into(),
            session: "session".into(),
            duplicate_of: Some(wt_peer),
            initial_state: None,
            features: 0,
        };
        server.apply(&mut transports, 0, login, 0).await.unwrap();
        assert!(!server.peers.contains_key(&wt_peer));

        let input = client_msg(client_message::Message::Input(PlayerStateInput {
            state: Some(PlayerState::default()),
            sample_ms: None,
        }));
        assert_eq!(
            server.dispatch(wt_peer, channel::UNRELIABLE_SEQUENCED, &input, 0, 0),
            Action::Ignore
        );
        assert_eq!(
            server.dispatch(wt_peer, channel::RELIABLE, &[0x0A, 0xFF], 0, 0),
            Action::Ignore
        );
        server.flush_metrics(&mut transports);

        let rendered = handle.render();
        for (series, want) in [
            ("pulse_disconnects_total{reason=\"duplicate_session\"}", 1),
            (
                "pulse_messages_ignored_total{transport=\"webtransport\",reason=\"pending_disconnect\"}",
                1,
            ),
            (
                "pulse_messages_ignored_total{transport=\"webtransport\",reason=\"unauthenticated\"}",
                0,
            ),
            (
                "pulse_messages_ignored_total{transport=\"enet\",reason=\"unauthenticated\"}",
                0,
            ),
            (
                "pulse_corrupted_packets_total{transport=\"webtransport\"}",
                1,
            ),
            ("pulse_corrupted_packets_total{transport=\"enet\"}", 0),
        ] {
            assert_eq!(reading(&rendered, series), want, "{series}");
        }
    });
}

/// Starts a server with peer 1 connected on ENet, then lets `setup` shape its state.
async fn server_with_peer(setup: impl FnOnce(&mut PulseServer)) -> (PulseServer, Transports) {
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();
    setup(&mut server);
    (server, transports)
}

fn authenticated(server: &mut PulseServer, features: u32) {
    let mut state = PeerState::new(PeerConnectionState::Authenticated, 0);
    state.wallet_id = Some("0xabc".into());
    state.features = features;
    server.peers.insert(1, state);
    server.identity.set(1, "0xabc".into());
    server.board.set_active(1);
}

fn pending_disconnect(server: &mut PulseServer) {
    server.peers.get_mut(&1).unwrap().connection_state = PeerConnectionState::PendingDisconnect;
}

struct NobodyAdmitted;

#[async_trait::async_trait]
impl AvatarAuthority for NobodyAdmitted {
    async fn admit(&self, _: &str, _: &str, _: &str) -> AvatarAdmissionVerdict {
        AvatarAdmissionVerdict::Denied
    }
}

#[tokio::test]
async fn input_from_a_never_admitted_webtransport_peer_counts_under_webtransport() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    // A WebTransport session refused in `on_connect` never enters `connections`, but
    // frames already in flight from it still arrive: its slot id starts at the ENet capacity.
    let peer = crate::pulse::server::ENET_CAPACITY_U32;
    let input = client_msg(client_message::Message::Input(PlayerStateInput {
        state: Some(PlayerState::default()),
        sample_ms: None,
    }));
    assert_eq!(
        server.dispatch(peer, channel::UNRELIABLE_SEQUENCED, &input, 0, 0),
        Action::Ignore
    );
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    for (transport, want) in [("webtransport", 1), ("enet", 0)] {
        let series = format!(
            "pulse_messages_ignored_total{{transport=\"{transport}\",reason=\"unauthenticated\"}}"
        );
        assert_eq!(reading(&rendered, &series), want, "{series}");
    }
}

#[tokio::test]
async fn every_ignored_reason_is_counted_where_the_server_ignores() {
    use crate::protocol::pulse::decentraland::pulse::{ApplicationJoin, SceneContentRegistration};

    let input = client_msg(client_message::Message::Input(PlayerStateInput {
        state: Some(PlayerState::default()),
        sample_ms: None,
    }));
    let join = client_msg(client_message::Message::ApplicationJoin(
        ApplicationJoin::default(),
    ));
    let handshake = player_handshake(&[]);
    let scene_content = client_msg(client_message::Message::SceneContent(
        SceneContentRegistration::default(),
    ));
    let resync = resync_msg(1, 0);
    let empty = ClientMessage { message: None }.encode_to_vec();

    type Setup = Box<dyn FnOnce(&mut PulseServer)>;
    let cases: Vec<(IgnoredReason, Setup, u8, &[u8])> = vec![
        (
            IgnoredReason::Unauthenticated,
            Box::new(|_| {}),
            channel::UNRELIABLE_SEQUENCED,
            &input,
        ),
        (
            IgnoredReason::PendingDisconnect,
            Box::new(pending_disconnect),
            channel::UNRELIABLE_SEQUENCED,
            &input,
        ),
        (
            IgnoredReason::RelayNotEnabled,
            Box::new(|server| authenticated(server, 0)),
            channel::RELIABLE,
            &join,
        ),
        (
            IgnoredReason::NotPendingAuth,
            Box::new(|server| {
                server.peers.get_mut(&1).unwrap().connection_state =
                    PeerConnectionState::Disconnecting;
            }),
            channel::RELIABLE,
            &handshake,
        ),
        (
            IgnoredReason::AlreadyAuthenticated,
            Box::new(|server| authenticated(server, 0)),
            channel::RELIABLE,
            &handshake,
        ),
        (
            IgnoredReason::WrongChannel,
            Box::new(|server| authenticated(server, FEATURE_APPLICATION_RELAY)),
            channel::UNRELIABLE_SEQUENCED,
            &join,
        ),
        (
            IgnoredReason::InputRate,
            Box::new(|server| {
                authenticated(server, 0);
                server.gameplay_limiter = GameplayRateLimiter::new(1, 1, 1, 1);
                assert_eq!(
                    server.gameplay_limiter.admit_input(1, 1000),
                    InputVerdict::Accept
                );
            }),
            channel::UNRELIABLE_SEQUENCED,
            &input,
        ),
        (
            IgnoredReason::SceneContentRate,
            Box::new(|server| {
                authenticated(server, 0);
                while server.gameplay_limiter.try_accept_registration(1, 1000) {}
            }),
            channel::RELIABLE,
            &scene_content,
        ),
        (
            IgnoredReason::ResyncRate,
            Box::new(|server| {
                authenticated(server, 0);
                while server.gameplay_limiter.try_accept_resync(1, 1000) {}
            }),
            channel::RELIABLE,
            &resync,
        ),
        (
            IgnoredReason::AvatarNotAdmitted,
            Box::new(|server| {
                authenticated(server, 0);
                server.avatar_admissions = Some(AvatarAdmissions::new(Arc::new(NobodyAdmitted)));
            }),
            channel::UNRELIABLE_SEQUENCED,
            &input,
        ),
        (
            IgnoredReason::EmptyMessage,
            Box::new(|_| {}),
            channel::RELIABLE,
            &empty,
        ),
    ];
    assert_eq!(cases.len(), IgnoredReason::ALL.len());

    for (reason, setup, channel, data) in cases {
        let (handle, _guard) = recorder();
        let (mut server, mut transports) = server_with_peer(setup).await;
        assert_eq!(
            server.dispatch(1, channel, data, 1000, 1000),
            Action::Ignore,
            "{reason:?}"
        );
        server.flush_metrics(&mut transports);

        let rendered = handle.render();
        for other in IgnoredReason::ALL {
            let series = format!(
                "pulse_messages_ignored_total{{transport=\"enet\",reason=\"{}\"}}",
                other.label()
            );
            let want = u64::from(other == reason);
            assert_eq!(reading(&rendered, &series), want, "{reason:?}: {series}");
        }
    }
}

#[tokio::test]
async fn a_handshake_from_a_peer_whose_state_was_removed_counts_pending_disconnect() {
    let (handle, _guard) = recorder();
    let (bytes, _, now_ms) = signed_handshake_request().await;
    let (mut server, mut transports) = server_with_peer(|server| {
        // The server ended the peer and removed its state; the transport has not released it.
        server.peers.remove(&1);
    })
    .await;
    for data in [player_handshake(&[]), listener_handshake(&bytes)] {
        assert_eq!(
            server.dispatch(1, channel::RELIABLE, &data, now_ms, 0),
            Action::Ignore
        );
    }
    server.flush_metrics(&mut transports);

    assert_eq!(
        reading(
            &handle.render(),
            "pulse_messages_ignored_total{transport=\"enet\",reason=\"pending_disconnect\"}"
        ),
        2
    );
}

#[tokio::test]
async fn a_handshake_from_a_peer_being_ended_counts_pending_disconnect() {
    let (handle, _guard) = recorder();
    let (bytes, _, now_ms) = signed_handshake_request().await;
    let (mut server, mut transports) = server_with_peer(pending_disconnect).await;
    for data in [player_handshake(&[]), listener_handshake(&bytes)] {
        assert_eq!(
            server.dispatch(1, channel::RELIABLE, &data, now_ms, 0),
            Action::Ignore
        );
    }
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    for (reason, want) in [("pending_disconnect", 2), ("not_pending_auth", 0)] {
        let series =
            format!("pulse_messages_ignored_total{{transport=\"enet\",reason=\"{reason}\"}}");
        assert_eq!(reading(&rendered, &series), want, "{series}");
    }
}

#[test]
fn an_oversized_webtransport_message_with_an_application_relay_field_counts_as_corrupt() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let wt_peer = connected[0].0;
        let mut server = PulseServer::new();
        server
            .on_connect(&mut transports, wt_peer, None, None, 0)
            .await
            .unwrap();

        // Field 12, length-delimited, with 4100 bytes of payload: over the 4096-byte cap.
        let mut data = vec![0x62, 0x84, 0x20];
        data.resize(data.len() + 4100, 0);
        assert!(matches!(
            server.dispatch(wt_peer, channel::RELIABLE, &data, 0, 0),
            Action::Reject {
                reason: DisconnectReason::PacketCorrupted,
                ..
            }
        ));
        server.flush_metrics(&mut transports);

        let rendered = handle.render();
        assert_eq!(
            reading(
                &rendered,
                "pulse_corrupted_packets_total{transport=\"webtransport\"}"
            ),
            1
        );
        assert_eq!(
            reading(
                &rendered,
                "pulse_corrupted_packets_total{transport=\"enet\"}"
            ),
            0
        );
    });
}

#[tokio::test]
async fn a_banned_wallet_counts_one_banned_disconnect() {
    let (handle, _guard) = recorder();
    let (bytes, wallet, now_ms) = signed_handshake_request().await;
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server.ban_list.replace([wallet]);
    server
        .on_connect(&mut transports, 1, Some(IP.into()), None, 0)
        .await
        .unwrap();

    let action = server.dispatch(1, channel::RELIABLE, &bytes, now_ms, 0);
    assert!(matches!(
        action,
        Action::Reject {
            reason: DisconnectReason::Banned,
            ..
        }
    ));
    server.apply(&mut transports, 1, action, 0).await.unwrap();
    server.flush_metrics(&mut transports);

    assert_only(&handle.render(), DisconnectReason::Banned, 1);
}
