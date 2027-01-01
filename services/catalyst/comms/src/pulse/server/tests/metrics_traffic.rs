//! Transport traffic, send failures and drain cycles, read from a recorder the test owns.

use std::sync::atomic::Ordering::Relaxed;

use super::metrics_lifecycle::{reading, recorder};
use super::*;
use crate::protocol::pulse::decentraland::pulse::PlayerLeft;
use crate::pulse::application_relay::state::Delivery;
use crate::pulse::metrics::traffic::SendFailure;
use crate::pulse::transport::host::SocketFaults;
use crate::pulse::transport::multi::testing;

const BYTES: &str = "pulse_transport_received_bytes_total";
const PACKETS: &str = "pulse_transport_received_packets_total";
const SENT_BYTES: &str = "pulse_transport_sent_bytes_total";
const SENT_PACKETS: &str = "pulse_transport_sent_packets_total";
const BACKLOGGED: &str = "pulse_backlogged_disconnects_total";
const DRAIN_COUNT: &str = "pulse_outgoing_drain_cycle_seconds_count";

fn on(family: &str, transport: &str) -> String {
    format!("{family}{{transport=\"{transport}\"}}")
}

fn failures(rendered: &str, transport: &str, kind: SendFailure) -> u64 {
    reading(
        rendered,
        &format!(
            "pulse_transport_send_failures_total{{transport=\"{transport}\",kind=\"{}\"}}",
            kind.label()
        ),
    )
}

fn assert_no_failures(rendered: &str) {
    for transport in ["enet", "webtransport"] {
        for kind in SendFailure::ALL {
            assert_eq!(
                failures(rendered, transport, kind),
                0,
                "{transport} {kind:?}"
            );
        }
    }
}

async fn enet_host(max_peers: usize) -> Host {
    Host::bind(HostConfig {
        bind: "127.0.0.1:0".parse().unwrap(),
        max_peers,
        channel_limit: 3,
    })
    .await
    .unwrap()
}

/// A server host with one ENet client connected to it, and the slot the server gave the client.
async fn connected_enet(
    host: Host,
    capacity: u32,
) -> (Transports, rusty_enet::Host<std::net::UdpSocket>, u32) {
    let address = host.local_addr().unwrap();
    let mut transports = Transports::enet_only(host, capacity);
    let mut client = rusty_enet::Host::new(
        std::net::UdpSocket::bind("127.0.0.1:0").unwrap(),
        rusty_enet::HostSettings {
            peer_limit: 1,
            channel_limit: 3,
            ..Default::default()
        },
    )
    .unwrap();
    client.connect(address, 3, 0).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let mut slot = None;
    let mut client_connected = false;
    while slot.is_none() || !client_connected {
        assert!(
            std::time::Instant::now() < deadline,
            "ENet connect timed out"
        );
        if let Some(Event::Connect { peer, .. }) = transports.service().await.unwrap() {
            slot = Some(peer as u32);
        }
        if let Some(rusty_enet::Event::Connect { .. }) = client.service().unwrap() {
            client_connected = true;
        }
    }
    (transports, client, slot.unwrap())
}

#[test]
fn traffic_series_render_at_zero_before_any_event() {
    let (handle, _guard) = recorder();
    let rendered = handle.render();
    for transport in ["enet", "webtransport"] {
        for family in [BYTES, PACKETS, SENT_BYTES, SENT_PACKETS] {
            assert_eq!(reading(&rendered, &on(family, transport)), 0);
        }
        for kind in SendFailure::ALL {
            assert_eq!(failures(&rendered, transport, kind), 0);
        }
    }
    for drain in ["server", "webtransport"] {
        assert_eq!(
            reading(&rendered, &format!("{DRAIN_COUNT}{{loop=\"{drain}\"}}")),
            0
        );
    }
}

#[test]
fn received_payload_is_counted_per_transport() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let wt_peer = connected[0].0;
        let mut server = PulseServer::new();
        // Unknown peers: the packets are dropped after they are counted.
        server
            .on_receive(&mut transports, 1, channel::RELIABLE, &[0; 10], 0, 0)
            .await
            .unwrap();
        server
            .on_receive(&mut transports, wt_peer, channel::RELIABLE, &[0; 20], 0, 0)
            .await
            .unwrap();
        server.flush_metrics(&mut transports);

        let rendered = handle.render();
        assert_eq!(reading(&rendered, &on(BYTES, "enet")), 10);
        assert_eq!(reading(&rendered, &on(BYTES, "webtransport")), 20);
        assert_eq!(reading(&rendered, &on(PACKETS, "enet")), 1);
        assert_eq!(reading(&rendered, &on(PACKETS, "webtransport")), 1);
    });
}

#[tokio::test]
async fn held_packets_are_counted_once_when_released() {
    let (handle, _guard) = recorder();
    let path = JournalPath::new("traffic-held");
    let (handshake, _wallet, timestamp) = signed_handshake_request().await;
    let (mut server, gate) = journaled_server(&path.0, timestamp);
    server.peers.clear();
    let mut transports = Transports::enet_only(enet_host(2).await, 2);
    server
        .connect_pending(1, "127.0.0.1".into(), 0, Transport::Enet)
        .unwrap();
    let profile = client_msg(client_message::Message::ProfileAnnouncement(
        ProfileVersionAnnouncement { version: 7 },
    ));

    let mut sent_bytes = 0;
    for data in [&handshake, &profile, &profile] {
        sent_bytes += data.len() as u64;
        server
            .on_receive(&mut transports, 1, channel::RELIABLE, data, timestamp, 1)
            .await
            .unwrap();
    }
    assert!(!server.is_authenticated(1), "the handshake is still held");
    assert_eq!(server.held_handshakes.front().unwrap().packets.len(), 2);

    gate.send(WriterStep::Write).unwrap();
    tokio::time::timeout(
        crate::shared::test_wait::HANG_GUARD,
        server.replay_policy.journal_progressed(),
    )
    .await
    .unwrap();
    server.release_journaled(&mut transports).await.unwrap();
    assert!(server.is_authenticated(1), "the held packets were replayed");
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    assert_eq!(reading(&rendered, &on(PACKETS, "enet")), 3);
    assert_eq!(reading(&rendered, &on(BYTES, "enet")), sent_bytes);
}

#[tokio::test]
async fn enet_sends_count_payload_and_skip_missing_peers() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, slot) = connected_enet(enet_host(2).await, 2).await;
    let mut server = PulseServer::new();

    transports
        .send(slot, Packet::reliable(channel::RELIABLE, vec![7; 9]))
        .await
        .unwrap();
    // A slot nothing is connected to: not a send, and not a failure.
    transports
        .send(slot + 1, Packet::reliable(channel::RELIABLE, vec![7; 5]))
        .await
        .unwrap();
    transports.flush();
    server.flush_metrics(&mut transports);
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    assert_eq!(reading(&rendered, &on(SENT_PACKETS, "enet")), 1);
    assert_eq!(reading(&rendered, &on(SENT_BYTES, "enet")), 9);
    assert_eq!(reading(&rendered, &on(SENT_PACKETS, "webtransport")), 0);
    assert_no_failures(&rendered);

    // Nothing is acknowledged here, so all of it waits.
    let packet = || Packet::reliable(channel::RELIABLE, vec![7; 64 * 1024]);
    while transports.send(slot, packet()).await.unwrap() {}
    server.flush_metrics(&mut transports);
    let rendered = handle.render();
    assert_eq!(reading(&rendered, &on(BACKLOGGED, "enet")), 1);
    assert_no_failures(&rendered);
}

#[tokio::test]
async fn an_enet_socket_that_would_block_counts_a_send_failure() {
    let (handle, _guard) = recorder();
    let faults = SocketFaults::default();
    let host = Host::bind_with_faults(
        HostConfig {
            bind: "127.0.0.1:0".parse().unwrap(),
            max_peers: 2,
            channel_limit: 3,
        },
        faults.clone(),
    )
    .await
    .unwrap();
    let (mut transports, _client, slot) = connected_enet(host, 2).await;
    let mut server = PulseServer::new();

    faults.fail_next_send(std::io::ErrorKind::WouldBlock.into());
    transports
        .send(slot, Packet::reliable(channel::RELIABLE, vec![1; 4]))
        .await
        .unwrap();
    transports.flush();
    assert_eq!(faults.pending(), 0, "the socket was called");
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    assert_eq!(failures(&rendered, "enet", SendFailure::WouldBlock), 1);
    assert_eq!(failures(&rendered, "enet", SendFailure::Rejected), 0);
}

#[test]
fn webtransport_counters_record_deltas_across_flushes() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let wt_peer = connected[0].0;
        let mut server = PulseServer::new();
        let packets = on(SENT_PACKETS, "webtransport");

        // The host writes reliable frames once the client has opened its stream, which it
        // announces by sending on it.
        let (mut stream, _read) = connected[0].1.open_bi().await.unwrap();
        stream.write_all(&[0]).await.unwrap();

        // A real send on the WebTransport thread.
        transports
            .send(wt_peer, Packet::reliable(channel::RELIABLE, vec![1; 11]))
            .await
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        // The pass that sent it records its duration after the last command: wait for both.
        while transports.wt_metrics().unwrap().sent_packets.load(Relaxed) < 1
            || transports
                .wt_metrics()
                .unwrap()
                .drain_samples
                .lock()
                .is_empty()
        {
            assert!(std::time::Instant::now() < deadline, "the send never ran");
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        server.flush_metrics(&mut transports);
        let rendered = handle.render();
        assert_eq!(reading(&rendered, &packets), 1);
        assert_eq!(reading(&rendered, &on(SENT_BYTES, "webtransport")), 11);
        assert_eq!(
            reading(
                &rendered,
                &format!("{DRAIN_COUNT}{{loop=\"webtransport\"}}")
            ),
            1,
            "the pass that sent it was sampled"
        );

        // Cumulative atomics: each flush records only what is new, and nothing resets them.
        let atomics = transports.wt_metrics().unwrap();
        atomics.sent_packets.fetch_add(4, Relaxed);
        atomics.sent_bytes.fetch_add(40, Relaxed);
        atomics.send_failures_rejected.fetch_add(2, Relaxed);
        atomics.stream_write_failures.fetch_add(1, Relaxed);
        atomics.send_failures_unknown_peer.fetch_add(1, Relaxed);
        atomics.send_failures_host_stopped.fetch_add(3, Relaxed);
        atomics.sessions_backlogged.fetch_add(2, Relaxed);
        server.flush_metrics(&mut transports);
        server.flush_metrics(&mut transports);
        let rendered = handle.render();
        assert_eq!(reading(&rendered, &packets), 5);
        assert_eq!(reading(&rendered, &on(SENT_BYTES, "webtransport")), 51);
        assert_eq!(
            failures(&rendered, "webtransport", SendFailure::Rejected),
            3
        );
        assert_eq!(
            failures(&rendered, "webtransport", SendFailure::UnknownPeer),
            1
        );
        assert_eq!(
            failures(&rendered, "webtransport", SendFailure::HostStopped),
            3
        );
        assert_eq!(reading(&rendered, &on(BACKLOGGED, "webtransport")), 2);
        let atomics = transports.wt_metrics().unwrap();
        assert_eq!(atomics.sent_packets.load(Relaxed), 5);

        // Drain samples are taken once: a full buffer drops, never grows.
        for _ in 0..5000 {
            atomics.record_drain(250);
        }
        server.flush_metrics(&mut transports);
        server.flush_metrics(&mut transports);
        assert_eq!(
            reading(
                &handle.render(),
                &format!("{DRAIN_COUNT}{{loop=\"webtransport\"}}")
            ),
            1 + 4096
        );
    });
}

#[tokio::test]
async fn a_failed_application_send_counts_one_application_failure() {
    let (handle, _guard) = recorder();
    let mut transports = Transports::enet_only(enet_host(2).await, 2);
    let mut server = PulseServer::new();
    let delivery = Delivery {
        target: 1,
        unreliable: false,
        message: ServerMessage {
            message: Some(server_message::Message::PlayerLeft(PlayerLeft {
                subject_id: 2,
            })),
        },
    };

    server
        .deliver_application(&mut transports, vec![delivery], vec![])
        .await
        .unwrap();
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    assert_eq!(failures(&rendered, "enet", SendFailure::Application), 1);
    assert_eq!(failures(&rendered, "enet", SendFailure::Rejected), 0);
    assert_eq!(reading(&rendered, &on(SENT_PACKETS, "enet")), 0);
}

#[tokio::test]
async fn drain_cycles_are_recorded_for_non_empty_flushes_only() {
    let (handle, _guard) = recorder();
    let mut transports = Transports::enet_only(enet_host(2).await, 2);
    let mut server = PulseServer::new();
    let series = format!("{DRAIN_COUNT}{{loop=\"server\"}}");

    server.flush(&mut transports, vec![]).await.unwrap();
    server.flush_metrics(&mut transports);
    assert_eq!(reading(&handle.render(), &series), 0);

    let outbox = vec![OutgoingMessage {
        target: 1,
        message: ServerMessage {
            message: Some(server_message::Message::PlayerLeft(PlayerLeft {
                subject_id: 2,
            })),
        }
        .into(),
        mode: PacketMode::Reliable,
    }];
    server.flush(&mut transports, outbox).await.unwrap();
    server.flush_metrics(&mut transports);
    server.flush_metrics(&mut transports);
    let rendered = handle.render();
    assert_eq!(reading(&rendered, &series), 1);
    // The one recorded drain lands in some bucket, so the last one holds it.
    assert_eq!(
        reading(
            &rendered,
            "pulse_outgoing_drain_cycle_seconds_bucket{loop=\"server\",le=\"+Inf\"}"
        ),
        1
    );
}

const RECEIVED_TYPES: [&str; 13] = [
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

const SENT_TYPES: [&str; 17] = [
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

fn received_type(rendered: &str, label: &str) -> u64 {
    reading(
        rendered,
        &format!("pulse_messages_received_total{{type=\"{label}\"}}"),
    )
}

fn sent_type(rendered: &str, label: &str) -> u64 {
    reading(
        rendered,
        &format!("pulse_messages_sent_total{{type=\"{label}\"}}"),
    )
}

/// Asserts that each received type reads as listed and every other reads 0.
fn assert_received(rendered: &str, expected: &[(&str, u64)]) {
    for label in RECEIVED_TYPES {
        let want = expected
            .iter()
            .find_map(|(name, n)| (*name == label).then_some(*n))
            .unwrap_or(0);
        assert_eq!(received_type(rendered, label), want, "received {label}");
    }
}

#[test]
fn message_series_render_at_zero_before_any_event() {
    let (handle, _guard) = recorder();
    let rendered = handle.render();
    assert_received(&rendered, &[]);
    for label in SENT_TYPES {
        assert_eq!(sent_type(&rendered, label), 0, "sent {label}");
    }
    for tier in ["0", "1", "2"] {
        assert_eq!(
            reading(
                &rendered,
                &format!("pulse_deltas_sent_total{{tier=\"{tier}\"}}")
            ),
            0
        );
        assert_eq!(
            reading(
                &rendered,
                &format!("pulse_delta_staleness_seconds_count{{tier=\"{tier}\"}}")
            ),
            0
        );
    }
}

#[tokio::test]
async fn received_messages_are_counted_by_type() {
    let (handle, _guard) = recorder();
    let mut transports = Transports::enet_only(enet_host(2).await, 2);
    let mut server = PulseServer::new();
    let input = client_msg(client_message::Message::Input(Default::default()));
    let resync = client_msg(client_message::Message::Resync(Default::default()));
    // Unknown peer: dropped after it is decoded, which is where it is counted.
    for data in [&input, &resync] {
        server
            .on_receive(&mut transports, 1, channel::RELIABLE, data, 0, 0)
            .await
            .unwrap();
    }
    server.flush_metrics(&mut transports);
    server.flush_metrics(&mut transports);

    assert_received(&handle.render(), &[("input", 1), ("resync", 1)]);
}

#[tokio::test]
async fn held_messages_are_counted_once_by_type() {
    let (handle, _guard) = recorder();
    let path = JournalPath::new("traffic-held-types");
    let (handshake, _wallet, timestamp) = signed_handshake_request().await;
    let (mut server, gate) = journaled_server(&path.0, timestamp);
    server.peers.clear();
    let mut transports = Transports::enet_only(enet_host(2).await, 2);
    server
        .connect_pending(1, "127.0.0.1".into(), 0, Transport::Enet)
        .unwrap();
    let profile = client_msg(client_message::Message::ProfileAnnouncement(
        ProfileVersionAnnouncement { version: 7 },
    ));

    for data in [&handshake, &profile, &profile] {
        server
            .on_receive(&mut transports, 1, channel::RELIABLE, data, timestamp, 1)
            .await
            .unwrap();
    }
    server.flush_metrics(&mut transports);
    // The two profile announcements are held: not decoded yet, so not counted yet.
    assert_received(&handle.render(), &[("handshake", 1)]);

    gate.send(WriterStep::Write).unwrap();
    tokio::time::timeout(
        crate::shared::test_wait::HANG_GUARD,
        server.replay_policy.journal_progressed(),
    )
    .await
    .unwrap();
    server.release_journaled(&mut transports).await.unwrap();
    assert!(server.is_authenticated(1), "the held packets were replayed");
    server.flush_metrics(&mut transports);
    server.flush_metrics(&mut transports);

    assert_received(
        &handle.render(),
        &[("handshake", 1), ("profile_announcement", 2)],
    );
}

#[tokio::test]
async fn sent_messages_are_counted_by_type_on_both_send_paths() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, slot) = connected_enet(enet_host(2).await, 2).await;
    let mut server = PulseServer::new();
    let message = |subject_id| ServerMessage {
        message: Some(server_message::Message::PlayerLeft(PlayerLeft {
            subject_id,
        })),
    };

    server
        .flush(
            &mut transports,
            vec![OutgoingMessage {
                target: slot,
                message: message(2).into(),
                mode: PacketMode::Reliable,
            }],
        )
        .await
        .unwrap();
    server
        .deliver_application(
            &mut transports,
            vec![Delivery {
                target: slot,
                unreliable: false,
                message: message(3),
            }],
            vec![],
        )
        .await
        .unwrap();
    server.flush_metrics(&mut transports);
    server.flush_metrics(&mut transports);

    let rendered = handle.render();
    for label in SENT_TYPES {
        let want = if label == "player_left" { 2 } else { 0 };
        assert_eq!(sent_type(&rendered, label), want, "sent {label}");
    }
}

#[tokio::test]
async fn a_message_is_counted_by_type_only_when_its_transport_takes_it() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, slot) = connected_enet(enet_host(2).await, 2).await;
    let mut server = PulseServer::new();
    let left = |target| OutgoingMessage {
        target,
        message: ServerMessage {
            message: Some(server_message::Message::PlayerLeft(PlayerLeft {
                subject_id: 2,
            })),
        }
        .into(),
        mode: PacketMode::Reliable,
    };

    // A slot nothing is connected to: the transport takes nothing.
    server
        .flush(&mut transports, vec![left(slot + 1)])
        .await
        .unwrap();
    server.flush_metrics(&mut transports);
    assert_eq!(sent_type(&handle.render(), "player_left"), 0);

    server
        .flush(&mut transports, vec![left(slot)])
        .await
        .unwrap();
    server.flush_metrics(&mut transports);
    let rendered = handle.render();
    assert_eq!(sent_type(&rendered, "player_left"), 1);
    assert_eq!(reading(&rendered, &on(SENT_PACKETS, "enet")), 1);
}
