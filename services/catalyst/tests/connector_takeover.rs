//! Two API-only replicas must elect exactly one connector, independent of Cast and fleet work.
#[path = "support/nats_broker.rs"]
mod nats_broker;

use crate::node_readiness::serve_command;
use catalyst::db::scratch::{OwnedDatabase, Schema};
use reqwest::{Client, StatusCode};
use std::time::Duration;

async fn await_holder(client: &Client, url: &str) {
    tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let response = client
                .get(format!("{url}/health/connector"))
                .send()
                .await
                .unwrap();
            if response.status() == StatusCode::OK {
                return;
            }
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("connector role was not acquired");
}

#[tokio::test]
async fn api_candidate_takes_over_after_holder_exit() {
    let broker = std::env::var("PULSE_NATS_SERVER_BIN")
        .ok()
        .map(|binary| nats_broker::Broker::start(&binary, None));
    let nats_url = broker
        .as_ref()
        .map(nats_broker::Broker::url)
        .or_else(|| std::env::var("PULSE_NATS_TEST_URL").ok());
    let Some(nats_url) = nats_url else {
        assert_ne!(
            std::env::var("GITHUB_ACTIONS").as_deref(),
            Ok("true"),
            "provide isolated NATS"
        );
        return;
    };
    let Some(db) = OwnedDatabase::new("connector_takeover", Schema::Full, 4).await else {
        assert_ne!(
            std::env::var("GITHUB_ACTIONS").as_deref(),
            Ok("true"),
            "provide test database"
        );
        return;
    };
    let root = std::env::temp_dir().join(format!("connector-takeover-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let client = Client::builder()
        .timeout(Duration::from_secs(4))
        .build()
        .unwrap();
    let session = uuid::Uuid::new_v4().simple().to_string();
    let spawn = async |name: &str| {
        let mut cmd = serve_command(&db, &root);
        cmd.env("SESSION_SECRET", &session)
            .env("FLEET_API_PROCESSES", "2")
            .env("CONNECTOR_ENABLED", "true")
            .env("CONNECTOR_ROLE_LEASED", "true")
            .env("NATS_URL", &nats_url)
            .env("ARCHIPELAGO_CONTROL_V4_AUDIENCE", "connector-takeover")
            .env("JOB_LEASE_NAMESPACE", db.name())
            .env("JOB_LEASE_KEEPALIVE_MS", "3000")
            .env("JOB_LEASE_POLL_MS", "3000");
        crate::serve::start(
            cmd,
            name,
            &root.join(format!("{name}.log")),
            crate::serve::free_port(),
        )
        .await
    };
    let (mut first, a) = spawn("first").await;
    await_holder(&client, &a).await;
    let (mut second, b) = spawn("second").await;
    assert_eq!(
        client
            .get(format!("{b}/health/connector"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    let ws = format!("{}/ws", b.replacen("http", "ws", 1));
    let Err(tokio_tungstenite::tungstenite::Error::Http(response)) =
        tokio_tungstenite::connect_async(&ws).await
    else {
        panic!("non-holder must refuse upgrade")
    };
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    first.kill().await.unwrap();
    await_holder(&client, &b).await;
    let _socket = tokio_tungstenite::connect_async(&ws).await.unwrap();
    second.kill().await.unwrap();
    db.drop().await;
    let _ = std::fs::remove_dir_all(root);
}
