//! Planned withdrawal, crash and loss of one NATS path on real serve processes.
use crate::node_readiness::{nats_broker, serve_command};
use catalyst::db::scratch::{OwnedDatabase, Schema};
use reqwest::StatusCode;
use std::time::Duration;

#[derive(Clone, Copy, PartialEq)]
enum Loss {
    #[cfg(unix)]
    Drain,
    #[cfg(unix)]
    Rollout,
    #[cfg(unix)]
    SameCohort,
    #[cfg(unix)]
    ShortDrain,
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

#[cfg(unix)]
#[tokio::test]
async fn a_rollout_hands_off_once_to_the_incoming_connector() {
    takeover(Loss::Rollout).await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_same_cohort_connector_can_take_over_after_a_bounded_wait() {
    takeover(Loss::SameCohort).await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_short_http_drain_does_not_wait_for_the_preference_window() {
    takeover(Loss::ShortDrain).await;
}

#[tokio::test]
async fn an_api_candidate_takes_over_after_default_primary_crash() {
    takeover(Loss::Crash).await;
}

#[tokio::test]
async fn a_candidate_yields_on_local_nats_loss_with_postgres_still_available() {
    takeover(Loss::Broker).await;
}

#[cfg(unix)]
async fn signal(child: &tokio::process::Child, signal: &str) {
    assert!(
        tokio::process::Command::new("kill")
            .args([signal, &child.id().unwrap().to_string()])
            .status()
            .await
            .unwrap()
            .success()
    );
}

// The first SQL miss proves this candidate has passed broker readiness.
async fn await_standby(log: std::path::PathBuf) {
    await_role_log(log, "standby: another process holds the lease").await;
}

async fn await_role_log(log: std::path::PathBuf, message: &str) {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if std::fs::read_to_string(&log)
                .unwrap()
                .lines()
                .any(|line| line.contains("comms-connector-primary") && line.contains(message))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "candidate never logged {message:?}: {}",
            crate::serve::tail(&log)
        )
    });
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

    let (drain_delay, cohort, rollout) = match loss {
        #[cfg(unix)]
        Loss::Drain | Loss::SameCohort | Loss::Rollout => (
            Duration::from_secs(20),
            loss != Loss::Drain,
            loss == Loss::Rollout,
        ),
        #[cfg(unix)]
        Loss::ShortDrain => (Duration::from_millis(500), true, false),
        Loss::Crash | Loss::Broker => (Duration::from_secs(6), true, false),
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
        if cohort {
            cmd.env(
                "CONNECTOR_ROLLOUT_COHORT",
                if rollout && name == "second" {
                    "a-incoming"
                } else {
                    "z-outgoing"
                },
            );
        }
        cmd.env("SESSION_SECRET", &session)
            .env("FLEET_API_PROCESSES", if rollout { "3" } else { "2" })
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
    #[cfg(unix)]
    let old_peer = if rollout {
        let peer = spawn("old-peer").await;
        await_standby(root.join("old-peer/serve.log")).await;
        Some(peer)
    } else {
        None
    };
    let (mut b, second) = spawn("second").await;
    await_standby(root.join("second/serve.log")).await;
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
        if matches!(loss, Loss::Drain | Loss::Rollout | Loss::SameCohort) {
            // A local tree outage leaves this process owning the connector
            // lease. The healthy HTTP peer still cannot accept its sockets.
            let contents = root.join("first/content/contents");
            let offline = root.join("offline");
            std::fs::rename(&contents, &offline).unwrap();
            await_status(&client, &first, "ready", StatusCode::SERVICE_UNAVAILABLE).await;
            assert_eq!(status(&client, &first, "live").await, StatusCode::OK);
            assert_eq!(
                status(&client, &first, "connector").await,
                StatusCode::OK,
                "the connector withdrew during a tree outage: {}",
                crate::serve::tail(&root.join("first/serve.log"))
            );
            assert_eq!(status(&client, &second, "ready").await, StatusCode::OK);
            assert_eq!(
                status(&client, &second, "connector").await,
                StatusCode::SERVICE_UNAVAILABLE
            );

            if rollout {
                // Both candidates reached standby. Give the outgoing peer the
                // first poll after release. The fixture uses kill_on_drop even
                // if a failed assertion leaves the incoming process stopped.
                signal(&b, "-STOP").await;
            }
            // Restore HTTP readiness so the drain must withdraw both routes.
            std::fs::rename(&offline, &contents).unwrap();
            await_status(&client, &first, "ready", StatusCode::OK).await;
            drain_started = Some(std::time::Instant::now());
            signal(&a, "-TERM").await;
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
            if !rollout {
                assert_eq!(status(&client, &second, "ready").await, StatusCode::OK);
            }
        }
        #[cfg(unix)]
        if loss == Loss::ShortDrain {
            signal(&a, "-TERM").await;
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
        #[cfg(unix)]
        if rollout {
            await_role_log(
                root.join("old-peer/serve.log"),
                "standby: deferring to another rollout cohort",
            )
            .await;
            assert_eq!(generation().await, original_generation);
            signal(&b, "-CONT").await;
            await_status(&client, &second, "ready", StatusCode::OK).await;
        }
        #[cfg(unix)]
        if loss == Loss::ShortDrain {
            // Check the listener itself. Other process cleanup can continue
            // after the 500 ms drain without extending HTTP availability.
            let addr = first.strip_prefix("http://").unwrap();
            tokio::time::timeout(Duration::from_secs(4), async {
                loop {
                    if let Err(err) = tokio::net::TcpStream::connect(addr).await {
                        // A connection still waiting when the listener closes is reset.
                        use std::io::ErrorKind::{ConnectionRefused, ConnectionReset};
                        assert!(
                            matches!(err.kind(), ConnectionRefused | ConnectionReset),
                            "{err:?}"
                        );
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            })
            .await
            .expect("preference held the listener open");
            assert!(
                tokio::time::timeout(Duration::from_secs(60), a.wait())
                    .await
                    .expect("process did not exit after HTTP shutdown")
                    .unwrap()
                    .success()
            );
        }
    }
    await_status(&client, &second, "connector", StatusCode::OK).await;
    let (mut successor, _) = tokio_tungstenite::connect_async(ws(&second)).await.unwrap();
    assert_eq!(generation().await, original_generation + 1);
    #[cfg(unix)]
    if loss != Loss::ShortDrain {
        assert_eq!(
            std::fs::read_to_string(root.join("second/serve.log"))
                .unwrap()
                .contains("deferring to another rollout cohort"),
            loss == Loss::SameCohort
        );
    }
    #[cfg(unix)]
    if let Some(started) = drain_started {
        // The listener can still be live during final worker shutdown. Prove
        // the peer admitted us before even the HTTP grace period elapsed.
        assert!(
            started.elapsed() < drain_delay,
            "handoff took {:?}",
            started.elapsed()
        );
        if loss == Loss::SameCohort {
            assert!(started.elapsed() >= Duration::from_secs(5));
        }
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
        if let Some((mut peer, url)) = old_peer {
            assert_eq!(
                status(&client, &url, "connector").await,
                StatusCode::SERVICE_UNAVAILABLE
            );
            signal(&peer, "-TERM").await;
            // The first reconnect must survive the rest of the outgoing rollout.
            tokio::select! {
                biased;
                _ = async {
                    while let Some(Ok(message)) = successor.next().await {
                        if message.is_close() {
                            break;
                        }
                    }
                } => panic!("the successor socket closed during the second drain"),
                result = tokio::time::timeout(Duration::from_secs(60), peer.wait()) => {
                    assert!(result.unwrap().unwrap().success());
                }
            }
        }
        assert!(
            tokio::time::timeout(Duration::from_secs(60), a.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        assert!(started.elapsed() >= drain_delay);
        assert_eq!(status(&client, &second, "connector").await, StatusCode::OK);
        drop(tokio_tungstenite::connect_async(ws(&second)).await.unwrap());
        assert_eq!(generation().await, original_generation + 1);
    }
    successor.close(None).await.unwrap();
    if let Some((_, active)) = path {
        let successor_generation = generation().await;
        assert_eq!(successor_generation, original_generation + 1);
        active.send(true).unwrap();
        await_standby(root.join("first/serve.log")).await;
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
