//! Planned withdrawal, crash and loss of one NATS path share a two-process fixture.
use crate::node_readiness::{nats_broker, serve_command};
use catalyst::db::scratch::{OwnedDatabase, Schema};
use reqwest::StatusCode;
use std::time::Duration;

#[derive(Clone, Copy, PartialEq)]
enum Loss {
    #[cfg(unix)]
    Drain,
    Crash,
    Broker,
}

/// Two API replicas share a connector lease without owning fleet jobs. During
/// withdrawal the peer admits sockets while the old listener still serves HTTP.
#[cfg(unix)]
#[tokio::test]
async fn a_draining_connector_hands_admission_to_an_api_peer() {
    takeover(Loss::Drain).await;
}

#[tokio::test]
async fn an_api_candidate_takes_over_after_default_primary_crash() {
    takeover(Loss::Crash).await;
}

#[tokio::test]
async fn a_candidate_yields_on_local_nats_loss_with_postgres_still_available() {
    takeover(Loss::Broker).await;
}

/// Only A dials this path. Closing its streams leaves B and the broker running.
async fn broker_path(url: &str) -> (String, tokio::sync::watch::Sender<bool>) {
    let mut address = reqwest::Url::parse(url).unwrap();
    let upstream = (
        address.host_str().unwrap().to_owned(),
        address.port().unwrap_or(4222),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    address.set_host(Some("127.0.0.1")).unwrap();
    address
        .set_port(Some(listener.local_addr().unwrap().port()))
        .unwrap();
    let (tx, mut active) = tokio::sync::watch::channel(true);
    tokio::spawn(async move {
        let mut links = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                result = active.changed() => {
                    if result.is_err() {
                        return;
                    }
                    links.shutdown().await;
                }
                connection = listener.accept() => {
                    let (mut client, _) = connection.unwrap();
                    if *active.borrow() {
                        let upstream = upstream.clone();
                        links.spawn(async move {
                            let mut server = tokio::net::TcpStream::connect(upstream).await.unwrap();
                            let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
                        });
                    }
                }
                _ = links.join_next(), if !links.is_empty() => {}
            }
        }
    });
    (address.into(), tx)
}

async fn takeover(loss: Loss) {
    use futures::StreamExt;
    use tokio_tungstenite::tungstenite::Error;
    use tokio_tungstenite::tungstenite::{Message, protocol::frame::coding::CloseCode};

    let Some((_broker, nats_url)) = nats_broker::isolated() else {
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

    let drain_delay = match loss {
        #[cfg(unix)]
        Loss::Drain => Duration::from_secs(20),
        Loss::Crash | Loss::Broker => Duration::from_secs(6),
    };
    let path = if loss == Loss::Broker {
        Some(broker_path(&nats_url).await)
    } else {
        None
    };
    let first_url = path.as_ref().map(|(url, _)| url).unwrap_or(&nats_url);
    let session = uuid::Uuid::new_v4().simple().to_string();
    let spawn = async |name: &str| {
        let path = root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        let mut cmd = serve_command(&db, &path);
        if loss == Loss::Crash && name == "first" {
            // A default fleet primary must contend for the same lease.
            cmd.env_remove("FLEET_JOBS_ENABLED");
        } else {
            cmd.env("CONNECTOR_ENABLED", "true")
                .env("CONNECTOR_ROLE_LEASED", "true");
        }
        cmd.env("SESSION_SECRET", &session)
            .env("FLEET_API_PROCESSES", "2")
            .env("SERVE_DRAIN_DELAY_MS", drain_delay.as_millis().to_string())
            .env(
                "NATS_URL",
                if name == "first" {
                    first_url
                } else {
                    &nats_url
                },
            )
            .env("CHALLENGE_REQUEST_TIMEOUT", "60000")
            .env("CLUSTER_BROKER_GRACE_MS", "3000")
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
    let generation = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT generation FROM ops.job_lease_fence
             WHERE namespace=$1 AND name='comms-connector-primary'",
        )
        .bind(db.name())
        .fetch_one(&db.pool)
        .await
        .unwrap()
    };
    let original_generation = generation().await;
    #[cfg(unix)]
    let mut drain_started = None;
    if loss == Loss::Crash {
        a.kill().await.unwrap();
    } else {
        let (mut socket, _) = tokio_tungstenite::connect_async(ws(&first)).await.unwrap();
        if let Some((_, active)) = &path {
            active.send(false).unwrap();
            await_status(
                &client,
                &first,
                "connector",
                StatusCode::SERVICE_UNAVAILABLE,
            )
            .await;
            assert_eq!(status(&client, &first, "ready").await, StatusCode::OK);
            assert!(matches!(tokio_tungstenite::connect_async(ws(&first)).await,
                Err(Error::Http(response)) if response.status() == StatusCode::SERVICE_UNAVAILABLE));
        }
        #[cfg(unix)]
        if loss == Loss::Drain {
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

            // Restore HTTP readiness so the drain must withdraw both routes.
            std::fs::rename(&offline, &contents).unwrap();
            await_status(&client, &first, "ready", StatusCode::OK).await;
            drain_started = Some(std::time::Instant::now());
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
        }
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
    }
    await_status(&client, &second, "connector", StatusCode::OK).await;
    let check_upgrade = || async {
        let (successor, _) = tokio_tungstenite::connect_async(ws(&second)).await.unwrap();
        drop(successor);
    };
    check_upgrade().await;
    #[cfg(unix)]
    if let Some(started) = drain_started {
        // The listener can still be live during final worker shutdown. Prove
        // the peer admitted us before even the HTTP grace period elapsed.
        assert!(
            started.elapsed() < drain_delay,
            "handoff took {:?}",
            started.elapsed()
        );
        assert_eq!(generation().await, original_generation + 1);
        assert_eq!(status(&client, &first, "live").await, StatusCode::OK);
        assert_eq!(
            status(&client, &first, "ready").await,
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            status(&client, &first, "connector").await,
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert!(matches!(tokio_tungstenite::connect_async(ws(&first)).await,
            Err(Error::Http(response)) if response.status() == StatusCode::SERVICE_UNAVAILABLE
                && response.headers().get("retry-after").is_some_and(|value| value == "5")));
        assert!(
            tokio::time::timeout(Duration::from_secs(60), a.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        assert!(started.elapsed() >= drain_delay);
        assert_eq!(status(&client, &second, "connector").await, StatusCode::OK);
        check_upgrade().await;
        assert_eq!(generation().await, original_generation + 1);
    }
    if let Some((_, active)) = path {
        let successor_generation = generation().await;
        assert_eq!(successor_generation, original_generation + 1);
        active.send(true).unwrap();
        // A only reaches this standby message after its broker has recovered
        // and its first SQL attempt has seen B's lease. Waiting on HTTP
        // readiness alone could pass while A was still disconnected.
        let log = root.join("first/serve.log");
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                if std::fs::read_to_string(&log).unwrap().lines().any(|line| {
                    line.contains("comms-connector-primary")
                        && line.contains("standby: another process holds the lease")
                }) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "A failed to rejoin as standby: {}",
                crate::serve::tail(&log)
            )
        });
        assert_eq!(generation().await, successor_generation);
        assert_eq!(status(&client, &first, "ready").await, StatusCode::OK);
        assert_eq!(
            status(&client, &first, "connector").await,
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert!(matches!(tokio_tungstenite::connect_async(ws(&first)).await,
            Err(Error::Http(response)) if response.status() == StatusCode::SERVICE_UNAVAILABLE));
        assert_eq!(status(&client, &second, "connector").await, StatusCode::OK);

        b.kill().await.unwrap();
        await_status(&client, &first, "connector", StatusCode::OK).await;
        assert_eq!(generation().await, successor_generation + 1);
        a.kill().await.unwrap();
    } else {
        b.kill().await.unwrap();
    }
    db.drop().await;
    let _ = std::fs::remove_dir_all(root);
}
