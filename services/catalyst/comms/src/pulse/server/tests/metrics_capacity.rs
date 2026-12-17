//! Peer round-trip time by transport and region, read from a recorder the test owns.

use std::time::Duration;

use super::metrics_lifecycle::{reading, recorder};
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
        let dir =
            std::env::temp_dir().join(format!("catalyst-pulse-rtt-geo-{}", std::process::id()));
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
