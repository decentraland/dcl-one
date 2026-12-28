//! The statistics oracle reads the members of a realm that no public route lists. It needs a NATS
//! server: set `PULSE_NATS_SERVER_BIN` (the variable the other NATS-backed tests read) to run it, otherwise it passes without checking.

use std::time::{Duration, Instant};

use catalyst_comms::gatekeeper::bus::{BrokerBus, NatsBus};
use catalyst_comms::protocol::archipelago::Position;
use catalyst_comms::protocol::archipelago::archipelago::{IslandData, IslandStatusMessage};
use catalyst_comms::protocol::bus::statistics::{Member, SNAPSHOTS_SUBJECT, Snapshot, frames};
use catalyst_comms_e2e::oracle::{Statistics, of_wallet};
use prost::Message as _;

/// The spawned `nats-server`, killed when the test ends, however it ends.
struct Broker(std::process::Child);
impl Drop for Broker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn members_of_a_run_realm_are_read_from_the_published_stream() {
    let Ok(binary) = std::env::var("PULSE_NATS_SERVER_BIN") else {
        return;
    };
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let _server = Broker(
        std::process::Command::new(binary)
            .args(["-a", "127.0.0.1", "-p", &port.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("the NATS server starts"),
    );
    let url = format!("nats://127.0.0.1:{port}");
    tokio::time::sleep(Duration::from_millis(500)).await;

    let oracle = Statistics::connect(&url);
    assert!(
        oracle.peers().is_err(),
        "nothing has been published yet, which is an error and not an empty list"
    );
    let wallet = format!("0x{:040x}", 7);
    let snapshot = Snapshot {
        members: vec![Member {
            wallet: wallet.as_str().into(),
            realm: Some("e2e-run-1-connect-0-main".into()),
            position: [17.0, 0.0, 33.0],
            parcel: Some((1, 2)),
            updated_ms: 1234,
        }],
        islands: IslandStatusMessage {
            data: vec![IslandData {
                id: "I7".into(),
                peers: vec![wallet.clone()],
                max_peers: 100,
                center: Some(Position {
                    x: 0.0,
                    y: 0.0,
                    z: 0.0,
                }),
                radius: 150.0,
            }],
        }
        .encode_to_vec(),
        ..Default::default()
    };
    let publisher = BrokerBus::new(Some(url), "statistics-oracle-test");
    publisher.connect();
    let deadline = Instant::now() + Duration::from_secs(15);
    let peers = loop {
        for frame in frames(&snapshot, uuid::Uuid::new_v4(), 1, 65536).unwrap() {
            publisher.publish(SNAPSHOTS_SUBJECT, frame).await;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        if let Ok(peers) = oracle.peers()
            && !peers.is_empty()
        {
            break peers;
        }
        assert!(Instant::now() < deadline, "the member never arrived");
    };
    let held = of_wallet(&peers, &wallet);
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].island.as_deref(), Some("I7"));
    assert_eq!(held[0].parcel, [1.0, 2.0]);
}
