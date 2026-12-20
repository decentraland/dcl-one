//! Planned withdrawal and abrupt loss share the same two-process fixture.
use crate::node_readiness::{nats_broker, serve_command};
use catalyst::db::scratch::{OwnedDatabase, Schema};
use reqwest::StatusCode;
use std::time::Duration;

/// Two API replicas share a connector lease without owning fleet jobs. During
/// withdrawal the old listener stays live before closing sockets with 1012.
#[cfg(unix)]
#[tokio::test]
async fn a_draining_connector_hands_admission_to_an_api_peer() {
    takeover(true).await;
}

#[tokio::test]
async fn an_api_candidate_takes_over_after_default_primary_crash() {
    takeover(false).await;
}

async fn takeover(graceful: bool) {
    use tokio_tungstenite::tungstenite::Error;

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
            "provide an isolated NATS broker"
        );
        return;
    };
    let Some(db) = OwnedDatabase::new("connector_roll", Schema::Full, 4).await else {
        assert_ne!(
            std::env::var("GITHUB_ACTIONS").as_deref(),
            Ok("true"),
            "set CATALYST_TEST_DATABASE_URL"
        );
        return;
    };
    let root = std::env::temp_dir().join(format!("connector-role-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();

    let session = uuid::Uuid::new_v4().simple().to_string();
    let spawn = async |name: &str| {
        let path = root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        let mut cmd = serve_command(&db, &path);
        if !graceful && name == "first" {
            // A default fleet primary must contend for the same lease.
            cmd.env_remove("FLEET_JOBS_ENABLED");
        } else {
            cmd.env("CONNECTOR_ENABLED", "true")
                .env("CONNECTOR_ROLE_LEASED", "true");
        }
        cmd.env("SESSION_SECRET", &session)
            .env("FLEET_API_PROCESSES", "2")
            .env("SERVE_DRAIN_DELAY_MS", "6000")
            .env("NATS_URL", &nats_url)
            .env("ARCHIPELAGO_CONTROL_V4_AUDIENCE", db.name())
            .env("JOB_LEASE_NAMESPACE", db.name())
            .env("JOB_LEASE_KEEPALIVE_MS", "3000")
            .env("JOB_LEASE_POLL_MS", "3000");
        crate::serve::start(
            cmd,
            name,
            &path.join("serve.log"),
            crate::serve::free_port(),
        )
        .await
    };
    async fn status(client: &reqwest::Client, url: &str, probe: &str) -> StatusCode {
        client
            .get(format!("{url}/health/{probe}"))
            .send()
            .await
            .unwrap()
            .status()
    }
    async fn await_status(client: &reqwest::Client, url: &str, probe: &str, expected: StatusCode) {
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                let code = status(client, url, probe).await;
                if code == expected {
                    break;
                }
                assert!(matches!(
                    code,
                    StatusCode::OK | StatusCode::SERVICE_UNAVAILABLE
                ));
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("probe failed to converge");
    }
    let (mut a, first) = spawn("first").await;
    await_status(&client, &first, "connector", StatusCode::OK).await;
    let (mut b, second) = spawn("second").await;
    assert_eq!(status(&client, &second, "ready").await, StatusCode::OK);
    assert_eq!(
        status(&client, &second, "connector").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    let ws = |url: &str| format!("{}/ws", url.replacen("http", "ws", 1));
    assert!(
        matches!(tokio_tungstenite::connect_async(ws(&second)).await,
        Err(Error::Http(response)) if response.status() == StatusCode::SERVICE_UNAVAILABLE)
    );
    if graceful {
        #[cfg(unix)]
        {
            use futures::StreamExt;
            use tokio_tungstenite::tungstenite::{Message, protocol::frame::coding::CloseCode};
            // A local tree outage leaves this process owning the connector
            // lease. The healthy HTTP peer still cannot accept its sockets.
            let contents = root.join("first/content/contents");
            let offline = root.join("offline");
            std::fs::rename(&contents, &offline).unwrap();
            await_status(&client, &first, "ready", StatusCode::SERVICE_UNAVAILABLE).await;
            assert_eq!(status(&client, &first, "live").await, StatusCode::OK);
            assert_eq!(status(&client, &first, "connector").await, StatusCode::OK);
            assert_eq!(status(&client, &second, "ready").await, StatusCode::OK);
            assert_eq!(
                status(&client, &second, "connector").await,
                StatusCode::SERVICE_UNAVAILABLE
            );
            let (mut socket, _) = tokio_tungstenite::connect_async(ws(&first)).await.unwrap();

            // Restore HTTP readiness so the drain must withdraw both routes.
            std::fs::rename(&offline, &contents).unwrap();
            await_status(&client, &first, "ready", StatusCode::OK).await;
            assert!(
                tokio::process::Command::new("kill")
                    .args(["-TERM", &a.id().unwrap().to_string()])
                    .status()
                    .await
                    .unwrap()
                    .success()
            );
            let ((), live) = tokio::join!(
                await_status(
                    &client,
                    &first,
                    "connector",
                    StatusCode::SERVICE_UNAVAILABLE
                ),
                async {
                    await_status(&client, &first, "ready", StatusCode::SERVICE_UNAVAILABLE).await;
                    status(&client, &first, "live").await
                }
            );
            assert_eq!(live, StatusCode::OK);
            assert_eq!(status(&client, &second, "ready").await, StatusCode::OK);
            tokio::time::timeout(Duration::from_secs(30), async {
                loop {
                    match socket.next().await {
                        Some(Ok(Message::Close(Some(frame)))) => {
                            assert_eq!(frame.code, CloseCode::Restart);
                            break;
                        }
                        Some(Ok(Message::Close(None))) => panic!("missing restart code"),
                        Some(Ok(_)) => {}
                        other => panic!("socket ended before restart: {other:?}"),
                    }
                }
            })
            .await
            .expect("old connector failed to drain");
            drop(socket);
            assert!(
                tokio::time::timeout(Duration::from_secs(60), a.wait())
                    .await
                    .unwrap()
                    .unwrap()
                    .success()
            );
        }
    } else {
        a.kill().await.unwrap();
    }
    await_status(&client, &second, "connector", StatusCode::OK).await;
    let (successor, _) = tokio_tungstenite::connect_async(ws(&second)).await.unwrap();
    drop(successor);
    b.kill().await.unwrap();
    db.drop().await;
    let _ = std::fs::remove_dir_all(root);
}
