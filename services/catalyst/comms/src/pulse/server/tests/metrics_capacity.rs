//! Peer round-trip time by transport and region, read from a recorder the test owns.

use std::time::Duration;

use super::metrics_lifecycle::{enet_transports, reading, recorder};
use super::*;
use crate::pulse::geo::{Continent, ContinentResolver};
use crate::pulse::transport::multi::testing;

const RTT: &str = "pulse_peer_rtt_seconds";

fn count(rendered: &str, transport: &str, region: &str) -> u64 {
    reading(
        rendered,
        &format!("{RTT}_count{{transport=\"{transport}\",region=\"{region}\"}}"),
    )
}

/// Every transport and region pair's sample count, in a fixed order.
fn counts(rendered: &str) -> Vec<(&'static str, &'static str, u64)> {
    let mut all = Vec::new();
    for transport in Transport::ALL {
        for region in Continent::ALL {
            all.push((
                transport.label(),
                region.label(),
                count(rendered, transport.label(), region.label()),
            ));
        }
    }
    all
}

/// The pairs that counted anything.
fn sampled(rendered: &str) -> Vec<(&'static str, &'static str, u64)> {
    counts(rendered)
        .into_iter()
        .filter(|&(_, _, n)| n > 0)
        .collect()
}

fn assert_nothing_sampled(rendered: &str) {
    let some = sampled(rendered);
    assert!(some.is_empty(), "{some:?}");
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
async fn connected_enet(capacity: u32) -> (Transports, rusty_enet::Host<std::net::UdpSocket>, u32) {
    let host = enet_host(2).await;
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
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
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

/// Files that resolve 8.8.8.0/24 to North America.
struct RegionData(std::path::PathBuf);

impl RegionData {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "catalyst-pulse-rtt-geo-{}-{id}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("countryInfo.txt"),
            "US\tUSA\t840\tUS\tUnited States\tWashington\t1\t1\tNA\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("geo-whois-asn-country-ipv4-num.csv"),
            "134744064,134744319,US\n",
        )
        .unwrap();
        std::fs::write(dir.join("geo-whois-asn-country-ipv6-num.csv"), "").unwrap();
        Self(dir)
    }
}

impl Drop for RegionData {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn each_region_data_fixture_has_its_own_folder() {
    let (first, second) = (RegionData::new(), RegionData::new());
    assert_ne!(first.0, second.0);
}

#[test]
fn rtt_series_render_at_zero_before_any_sample() {
    let (handle, _guard) = recorder();
    let rendered = handle.render();

    let all = counts(&rendered);
    assert_eq!(all.len(), 14);
    assert!(all.iter().all(|&(_, _, n)| n == 0), "{all:?}");
    assert!(
        rendered.contains(&format!("# TYPE {RTT} histogram")),
        "a family missing from FAMILIES renders as a summary: `{rendered}`"
    );
}

#[tokio::test]
async fn rtt_is_sampled_every_five_seconds_per_connected_peer() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    // Connected but not authenticated: a pending peer is sampled like an admitted one.
    server
        .on_connect(&mut transports, slot, None, None, 0)
        .await
        .unwrap();
    assert!(!server.is_authenticated(slot));
    tokio::time::pause();

    // The first flush starts the schedule.
    server.flush_metrics(&mut transports);
    tokio::time::advance(Duration::from_millis(4_999)).await;
    server.flush_metrics(&mut transports);
    assert_nothing_sampled(&handle.render());

    tokio::time::advance(Duration::from_millis(1)).await;
    server.flush_metrics(&mut transports);
    server.flush_metrics(&mut transports);
    assert_eq!(count(&handle.render(), "enet", "unknown"), 1);
    assert_eq!(sampled(&handle.render()), vec![("enet", "unknown", 1)]);

    tokio::time::advance(Duration::from_secs(5)).await;
    server.flush_metrics(&mut transports);
    assert_eq!(sampled(&handle.render()), vec![("enet", "unknown", 2)]);
}

#[tokio::test]
async fn a_released_connection_is_not_sampled_and_leaves_no_region_behind() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    server
        .on_connect(&mut transports, slot, None, None, 0)
        .await
        .unwrap();
    assert_eq!(server.connections.len(), 1);
    tokio::time::pause();
    server.flush_metrics(&mut transports);

    server.on_disconnect(&mut transports, slot).await.unwrap();
    assert!(server.connections.is_empty());
    tokio::time::advance(Duration::from_secs(5)).await;
    server.flush_metrics(&mut transports);

    assert_nothing_sampled(&handle.render());
}

#[tokio::test]
async fn a_peer_is_sampled_under_the_region_of_its_address() {
    let (handle, _guard) = recorder();
    let data = RegionData::new();
    let (mut transports, _client, slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    server.set_continent_resolver(ContinentResolver::load(&data.0).unwrap());
    // The transport reports a loopback address for the test client; the connection is opened
    // as if it came from 8.8.8.8.
    server
        .connect_pending(slot, "8.8.8.8".into(), 0, Transport::Enet)
        .unwrap();
    tokio::time::pause();
    server.flush_metrics(&mut transports);
    tokio::time::advance(Duration::from_secs(5)).await;
    server.flush_metrics(&mut transports);

    assert_eq!(sampled(&handle.render()), vec![("enet", "na", 1)]);
}

#[test]
fn a_webtransport_peer_is_sampled_from_the_transports_board() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let wt_peer = connected[0].0;
        let mut server = PulseServer::new();
        server
            .on_connect(&mut transports, wt_peer, Some("127.0.0.1".into()), None, 0)
            .await
            .unwrap();
        tokio::time::pause();
        server.flush_metrics(&mut transports);
        tokio::time::advance(Duration::from_secs(5)).await;
        server.flush_metrics(&mut transports);

        assert_eq!(
            sampled(&handle.render()),
            vec![("webtransport", "unknown", 1)]
        );
    });
}

fn gauge(rendered: &str, name: &str) -> u64 {
    reading(rendered, name)
}

fn queue(rendered: &str, direction: &str) -> u64 {
    gauge(
        rendered,
        &format!(
            "pulse_transport_queue_depth{{transport=\"webtransport\",direction=\"{direction}\"}}"
        ),
    )
}

fn budget(rendered: &str, transport: &str, kind: &str) -> u64 {
    gauge(
        rendered,
        &format!(
            "pulse_application_budget_used_bytes{{transport=\"{transport}\",kind=\"{kind}\"}}"
        ),
    )
}

#[tokio::test]
async fn runtime_gauges_are_set_on_flush() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, _slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    // A task that never finishes, run once so it waits instead of sitting in a queue.
    let parked = tokio::spawn(std::future::pending::<()>());
    tokio::task::yield_now().await;

    server.flush_metrics(&mut transports);
    let rendered = handle.render();

    assert_eq!(gauge(&rendered, "pulse_runtime_workers"), 1);
    // The test's runtime may hold tasks of its own besides the parked one.
    assert!(gauge(&rendered, "pulse_runtime_alive_tasks") >= 1);
    assert_eq!(gauge(&rendered, "pulse_runtime_global_queue_depth"), 0);
    parked.abort();
}

#[test]
fn flush_outside_a_runtime_leaves_the_runtime_gauges_alone() {
    let (handle, _guard) = recorder();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut transports = runtime.block_on(async { connected_enet(2).await.0 });
    let mut server = PulseServer::new();

    server.flush_metrics(&mut transports);

    assert_eq!(gauge(&handle.render(), "pulse_runtime_workers"), 0);
}

#[tokio::test]
async fn the_limiter_gauge_and_bypass_counter_are_recorded_once_per_event() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, _slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    server.ip_limiter_options = crate::pulse::ip_limiter::IpLimiterOptions {
        enabled: true,
        max_concurrency: 1,
        whitelist: crate::pulse::hardening::IpWhitelist::parse("192.0.2.1").unwrap(),
        ..Default::default()
    };
    let options = server.ip_limiter_options.clone();
    assert!(server.ip_limiter.acquire(1, "192.0.2.1", &options));
    assert!(server.ip_limiter.acquire(2, "192.0.2.1", &options));
    server.ip_limiter.admitted(2);
    assert!(server.ip_limiter.acquire(3, "192.0.2.2", &options));

    server.flush_metrics(&mut transports);
    server.flush_metrics(&mut transports);
    let rendered = handle.render();

    assert_eq!(gauge(&rendered, "pulse_ip_limiter_tracked_ips"), 2);
    assert_eq!(
        gauge(
            &rendered,
            "pulse_ip_limiter_whitelist_bypass_total{class=\"player\"}"
        ),
        1
    );
    assert_eq!(
        gauge(
            &rendered,
            "pulse_ip_limiter_whitelist_bypass_total{class=\"scene_listener\"}"
        ),
        0
    );
}

#[tokio::test]
async fn a_whitelisted_connection_refused_as_server_full_is_not_a_bypass() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, _slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    server.ip_limiter_options = crate::pulse::ip_limiter::IpLimiterOptions {
        enabled: true,
        max_concurrency: 1,
        whitelist: crate::pulse::hardening::IpWhitelist::parse("192.0.2.1").unwrap(),
        ..Default::default()
    };
    let bypasses = |server: &mut PulseServer, transports: &mut Transports| {
        server.flush_metrics(transports);
        gauge(
            &handle.render(),
            "pulse_ip_limiter_whitelist_bypass_total{class=\"player\"}",
        )
    };
    server
        .connect_pending(1, "192.0.2.1".into(), 0, Transport::Enet)
        .unwrap();

    // The address is at its cap and the server is full: the connection is refused, so no bypass.
    server.max_admitted_connections = 1;
    assert_eq!(
        server.connect_pending(2, "192.0.2.1".into(), 0, Transport::Enet),
        Err(DisconnectReason::ServerFull)
    );
    assert_eq!(bypasses(&mut server, &mut transports), 0);

    // With room, the same connection is admitted past the cap and counts.
    server.max_admitted_connections = 2;
    server
        .connect_pending(2, "192.0.2.1".into(), 0, Transport::Enet)
        .unwrap();
    assert_eq!(bypasses(&mut server, &mut transports), 1);
}

#[tokio::test]
async fn a_held_listener_handshake_refused_after_the_bypass_decision_counts_no_bypass() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, _slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    server.ip_limiter_options = crate::pulse::ip_limiter::IpLimiterOptions {
        enabled: true,
        scene_listener_max_concurrency: 1,
        whitelist: crate::pulse::hardening::IpWhitelist::parse("192.0.2.1").unwrap(),
        ..Default::default()
    };
    let (base, _, now_ms) = signed_handshake_request().await;
    let bytes = super::scene_listener::one_realm_msg(
        &base,
        "realm",
        vec![super::scene_listener::rect(0, 0, 0, 0)],
        0,
    );
    let options = server.ip_limiter_options.clone();
    // Peer 1 already holds the only listener slot, so peer 2's move goes past the cap.
    for peer in [1, 2] {
        assert!(server.ip_limiter.acquire(peer, "192.0.2.1", &options));
        let mut state = PeerState::new(PeerConnectionState::PendingAuth, 0);
        state.ip = Some("192.0.2.1".into());
        server.peers.insert(peer, state);
    }
    assert!(server.ip_limiter.reclassify_listener(1, &options));

    let action = server.dispatch(2, channel::RELIABLE, &bytes, now_ms, 0);
    assert!(matches!(action, Action::AuthenticatedListener { .. }));
    // A held handshake can still be refused (journal failure, ban): the connection is released.
    server.ip_limiter.release(2);
    server.flush_metrics(&mut transports);
    assert_eq!(
        gauge(
            &handle.render(),
            "pulse_ip_limiter_whitelist_bypass_total{class=\"scene_listener\"}"
        ),
        0,
        "a refused listener counts no bypass"
    );
}

#[tokio::test]
async fn an_applied_listener_admission_past_the_cap_counts_one_bypass() {
    let (handle, _guard) = recorder();
    let mut transports = enet_transports(4).await;
    let mut server = PulseServer::new();
    server.ip_limiter_options = crate::pulse::ip_limiter::IpLimiterOptions {
        enabled: true,
        scene_listener_max_concurrency: 1,
        whitelist: crate::pulse::hardening::IpWhitelist::parse("192.0.2.1").unwrap(),
        ..Default::default()
    };
    let (base, _, now_ms) = signed_handshake_request().await;
    let bytes = super::scene_listener::one_realm_msg(
        &base,
        "realm",
        vec![super::scene_listener::rect(0, 0, 0, 0)],
        0,
    );
    for peer in [1, 2] {
        server
            .on_connect(&mut transports, peer, Some("192.0.2.1".into()), None, 0)
            .await
            .unwrap();
    }
    // Peer 1 already holds the only listener slot, so peer 2's move goes past the cap.
    let options = server.ip_limiter_options.clone();
    assert!(server.ip_limiter.reclassify_listener(1, &options));

    let action = server.dispatch(2, channel::RELIABLE, &bytes, now_ms, 0);
    assert!(matches!(action, Action::AuthenticatedListener { .. }));
    server.apply(&mut transports, 2, action, 0).await.unwrap();
    server.flush_metrics(&mut transports);
    assert_eq!(
        gauge(
            &handle.render(),
            "pulse_ip_limiter_whitelist_bypass_total{class=\"scene_listener\"}"
        ),
        1,
        "an admitted listener past the cap counts its bypass"
    );
}

#[tokio::test]
async fn queued_application_bytes_show_in_the_enet_budget() {
    let (handle, _guard) = recorder();
    let (mut transports, _client, slot) = connected_enet(2).await;
    let mut server = PulseServer::new();
    let packet = |len: usize| Packet {
        channel: 0,
        flags: crate::pulse::transport::packet::PacketFlags(
            crate::pulse::transport::packet::PacketFlags::RELIABLE,
        ),
        data: bytes::Bytes::from(vec![0u8; len]),
    };
    transports
        .send_application(slot, packet(100))
        .await
        .unwrap();

    server.flush_metrics(&mut transports);
    let rendered = handle.render();

    // The packet's size plus the fixed cost each queued packet is charged.
    assert_eq!(budget(&rendered, "enet", "data"), 164);
    assert_eq!(budget(&rendered, "enet", "control"), 0);
    assert_eq!(budget(&rendered, "webtransport", "data"), 0);
}

#[test]
fn webtransport_queue_depth_reports_undrained_commands() {
    let (handle, _guard) = recorder();
    let listening = testing::listen(1);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async move {
        let (mut transports, connected) = testing::connect(listening, 1).await;
        let (peer, session) = (connected[0].0, &connected[0].1);
        let mut server = PulseServer::new();

        // The transport thread drains what the server queues, so the depth settles at zero.
        for _ in 0..3 {
            let sent = transports
                .send(
                    peer,
                    Packet {
                        channel: 0,
                        flags: crate::pulse::transport::packet::PacketFlags(0),
                        data: bytes::Bytes::from_static(b"x"),
                    },
                )
                .await
                .unwrap();
            assert!(sent);
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while transports.wt_queue_depths().unwrap().1 != 0 {
            assert!(
                std::time::Instant::now() < deadline,
                "commands never drained"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        server.flush_metrics(&mut transports);
        assert_eq!(queue(&handle.render(), "out"), 0);

        // Commands the thread has not taken are counted: the host's depth is what the gauge reads.
        // Added and taken back rather than stored, so a change the live thread makes is kept.
        let ordering = std::sync::atomic::Ordering::Relaxed;
        transports
            .wt_metrics()
            .unwrap()
            .outbound_depth
            .fetch_add(4, ordering);
        server.flush_metrics(&mut transports);
        assert_eq!(queue(&handle.render(), "out"), 4);
        transports
            .wt_metrics()
            .unwrap()
            .outbound_depth
            .fetch_sub(4, ordering);

        // An event the transport produced and the server has not read is an inbound item.
        let (mut write, _read) = session.open_bi().await.unwrap();
        write
            .write_all(&crate::pulse::transport::webtransport::framing::stream_frame(b"hello"))
            .await
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while transports.wt_queue_depths().unwrap().0 == 0 {
            assert!(std::time::Instant::now() < deadline, "event never arrived");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        server.flush_metrics(&mut transports);
        let rendered = handle.render();
        // The server reads no event here, so the depth only grows: the session may have produced
        // more than one event by the flush, and no more than are waiting after it.
        let waiting = crate::casts::len_u64(transports.wt_queue_depths().unwrap().0);
        let inbound = queue(&rendered, "in");
        assert!(
            (1..=waiting).contains(&inbound),
            "{inbound} inbound items, {waiting} waiting after the flush"
        );
        assert_eq!(queue(&rendered, "out"), 0);
    });
}
