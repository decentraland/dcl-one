//! Cross-service projection regressions. LiveKit rosters are adapter-controlled;
//! Pulse topology, discovery, signed sockets and subscriber admission are real.
use super::*;
use catalyst::comms::pulse::cluster::nats::NatsFeedOptions;
use serde_json::{Value, json};

struct Projection {
    _broker: Broker,
    _livekit: tokio::task::JoinHandle<()>,
    jobs: catalyst::jobs::Jobs,
    state: AppState,
    social: Arc<catalyst::social::rpc::State>,
    world: pulse_tracker::World,
    port: u16,
    db: db::ScratchDb,
    public_port: u16,
    _public: tokio::task::JoinHandle<()>,
    files: std::path::PathBuf,
}

impl Projection {
    async fn new() -> Self {
        let binary =
            gate::require_env("ARCHIPELAGO_NATS_SERVER_BIN").expect("mandatory real NATS fixture");
        let broker = Broker::start(&binary, None);
        gate::required_database_in_ci();
        let db = db::scratch_database()
            .await
            .expect("mandatory disposable PostgreSQL");
        // Existing RoomService HTTP adapter seam, with a complete stable roster.
        let app = axum::Router::new()
            .route("/twirp/livekit.RoomService/ListRooms", axum::routing::post(|| async {
                axum::Json(json!({"rooms":[{"name":"world-foo.dcl.eth","sid":"RM_lobby"},
                    {"name":"scene:main:GenesisScene","sid":"RM_shared"}]}))
            }))
            .route("/twirp/livekit.RoomService/ListParticipants", axum::routing::post(
                |axum::Json(body): axum::Json<Value>| async move {
                    let identity = if body["room"] == "world-foo.dcl.eth" { "0x00000000000000000000000000000000000000aa" }
                        else { "0x00000000000000000000000000000000000000bb" };
                    axum::Json(json!({"participants":[{"identity":identity,"sid":format!("PA_client_{identity}")},
                        {"identity":"authoritative-server","sid":format!("PA_server_{identity}")}]}))
                }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let livekit_url = format!("http://{}", listener.local_addr().unwrap());
        let livekit = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut gatekeeper = archipelago::gatekeeper_with_livekit(
            Some(broker_link(broker.url())),
            archipelago::configured_livekit(&livekit_url),
        );
        let shared = Arc::get_mut(&mut gatekeeper).unwrap();
        shared.pool = db.pool.clone();
        shared.cluster.control_v4_audience = Some("projection-test".into());
        shared.cluster.nats_url = Some(broker.url());
        shared.scenes = Arc::new(catalyst::comms::interfaces::test_support::StubScenes {
            room: Ok(catalyst::comms::rooms::ResolvedRoom {
                realm: catalyst::comms::world_identity::RealmId::World(
                    catalyst::comms::world_identity::WorldName::parse("foo.dcl.eth").unwrap(),
                ),
                scene_id: None,
                deployment: None,
                room: "world-foo.dcl.eth".into(),
            }),
            scene: Ok(None),
        });
        let configured = Arc::try_unwrap(gatekeeper).ok().unwrap();
        let cluster = configured.cluster.clone();
        let gatekeeper = Arc::new(configured.with_cluster_for_test(cluster).unwrap());
        let jobs = catalyst::jobs::Jobs::new();
        let state = catalyst::comms::archipelago::build_state(
            config(),
            gatekeeper,
            std::sync::Arc::new(
                catalyst::comms::interfaces::test_support::RecordedLogins::default(),
            ),
            &jobs,
        )
        .await
        .unwrap();
        assert!(state.control_v4.is_available());
        state.gatekeeper.start_island_feed(&jobs, state.clone());
        let social = Arc::new(catalyst::social::rpc::State::new(
            db.pool.clone(),
            Default::default(),
            None,
            state.gatekeeper.clone(),
        ));
        state
            .gatekeeper
            .presence
            .attach_population(state.statistics.population());
        social.start_topology(&jobs, state.feed.topology.clone());
        let files = std::env::temp_dir().join(format!(
            "catalyst-public-projections-{}",
            uuid::Uuid::new_v4()
        ));
        let storage = Arc::new(
            catalyst::storage::Storage::from_config(&files)
                .await
                .unwrap(),
        );
        let content = Arc::new(catalyst::content::ContentState::new(
            db.pool.clone(),
            catalyst::content::Settings::for_tests(),
            storage,
        ));
        content
            .sync
            .set_state(catalyst::content::SyncState::Syncing);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let public = catalyst::comms::archipelago::mounts(
            state.clone(),
            true,
            Default::default(),
            content.denylist.clone(),
        )
        .stats
        .merge(catalyst::comms::presence::router(
            state.gatekeeper.presence.clone(),
        ));
        tokio::spawn(async move { axum::serve(listener, public).await.unwrap() });
        let about = Arc::new(catalyst::content::about_comms::AboutCommsState::new(
            catalyst::content::about_comms::Settings {
                protocol: "v3".into(),
                fixed_adapter: format!("ws-room:ws://127.0.0.1:{port}/ws"),
                version: None,
                commit_hash: None,
                v4: None,
                max_users: None,
                offline_when_unreachable: false,
            },
        ));
        assert!(about.attach_core(state.statistics.clone()));
        assert!(content.attach_about_comms(about));
        let sources = catalyst::explore::api::Sources {
            lists: String::new(),
            denylist: String::new(),
            feature_flags: String::new(),
            registry: String::new(),
            registry_metadata: None,
            registry_denylist: None,
            ab_cdn: String::new(),
            satellite_maps: String::new(),
        };
        let mut settings = catalyst::explore::api::Settings::for_tests(sources);
        settings.mirrors_enabled = false;
        settings.ab_cdn_enabled = false;
        settings.ab_cdn_cache_dir = files.join("ab-cdn");
        let explore = catalyst::explore::api::State::new(
            settings,
            db.pool.clone(),
            catalyst::http::Outbound::for_tests(),
            content.clone(),
        )
        .await
        .unwrap();
        let public = catalyst::content::build_router(content).nest(
            "/realm-provider-ea",
            catalyst::explore::api::realm_provider::routes().with_state(explore),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let public_port = listener.local_addr().unwrap().port();
        let public_task = tokio::spawn(async move { axum::serve(listener, public).await.unwrap() });
        Self::advertised_at(public_port, false, 0, 0).await;
        let world = pulse_tracker::World::with_options(NatsFeedOptions {
            url: broker.url(),
            capacity: 64,
            discovery_interval_ms: 100,
            server_name: "projection-pulse".into(),
            commit_hash: "fixture-pin".into(),
            statistics_only: false,
        });
        world.enable_control_positions("projection-test");
        eprintln!(
            "projection fixture: v3_adapter=ws://127.0.0.1:{port}/ws native_Pulse_listener=absent backend=real_tracker_feed NATS={} audience=projection-test discovery_ms=100 outbox_capacity=64 max_sockets={} handshake_ms={} dedup_ms={} remote_flags=not_started limiter=not_started probes=/core-status,/stats/health,CommsCore",
            broker.url(),
            state.settings.server.max_sockets,
            state.settings.auth.handshake_timeout_ms,
            state.settings.server.island_changed_dedup_ms
        );
        Self {
            _broker: broker,
            _livekit: livekit,
            jobs,
            state,
            social,
            world,
            port,
            db,
            public_port,
            _public: public_task,
            files,
        }
    }

    async fn get(&self, path: &str) -> Value {
        let response = reqwest::get(format!("http://127.0.0.1:{}{path}", self.port))
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{path}");
        response.json().await.unwrap()
    }

    /// `/live-data` once the population view has an answer: it reads Pulse members only,
    /// never the LiveKit rosters this fixture serves.
    async fn live_data(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                self.world.pass_with_members();
                let response =
                    reqwest::get(format!("http://127.0.0.1:{}/live-data", self.port)).await;
                if let Ok(response) = response
                    && response.status() == 200
                {
                    return response.json::<Value>().await.unwrap();
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("the population view answers")
    }

    async fn advertised(&self, healthy: bool, count: u64, parcels: usize) {
        Self::advertised_at(self.public_port, healthy, count, parcels).await;
    }

    async fn advertised_at(port: u16, healthy: bool, count: u64, parcels: usize) {
        let base = format!("http://127.0.0.1:{port}");
        let response = reqwest::get(format!("{base}/about")).await.unwrap();
        assert_eq!(response.status().as_u16(), if healthy { 200 } else { 503 });
        let doc: Value = response.json().await.unwrap();
        assert_eq!(doc["healthy"], healthy);
        assert_eq!(doc["comms"]["healthy"], healthy);
        assert_eq!(doc["comms"]["usersCount"], count);
        let realms: Value = reqwest::get(format!("{base}/lambdas/explore/realms"))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(realms[0]["usersCount"], count);
        assert_eq!(realms[0]["userParcels"].as_array().unwrap().len(), parcels);
        for alias in ["main/about", "main", "about"] {
            let response = reqwest::get(format!("{base}/realm-provider-ea/{alias}"))
                .await
                .unwrap();
            assert_eq!(
                response.status().as_u16(),
                if healthy { 200 } else { 503 },
                "{alias}"
            );
            let doc: Value = response.json().await.unwrap();
            assert_eq!(doc["healthy"], healthy, "{alias}");
            assert_eq!(doc["acceptingUsers"], healthy, "{alias}");
            assert_eq!(doc["content"]["healthy"], true);
            assert_eq!(doc["comms"]["healthy"], healthy);
            assert_eq!(doc["comms"]["usersCount"], count);
            assert_eq!(doc["bff"]["userCount"], count);
        }
        let realms: Value = reqwest::get(format!("{base}/realm-provider-ea/realms"))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(realms.as_array().unwrap().len(), usize::from(healthy));
        if healthy {
            assert_eq!(realms[0]["usersCount"], count);
        }
    }

    async fn bridge(&mut self, socket: &mut WsStream, wallet: &str) {
        // The wallet's native session; the socket's heartbeats still feed island assignment.
        self.world.list_member(wallet);
        tokio::time::timeout(Duration::from_secs(12), async {
            // Online on the native session alone; the heartbeats go on a little longer so
            // the control position reaches the tracker too, which assigns the island.
            let mut heartbeats = 0;
            while heartbeats < 5 || !self.social.ctx.is_online(wallet) {
                heartbeats += 1;
                socket.send(WsMessage::Binary(packet(client_packet::Message::Heartbeat(
                    catalyst::comms::protocol::archipelago::archipelago::Heartbeat {
                        position: Some(catalyst::comms::protocol::archipelago::decentraland::common::Position {
                            x: 1.0, y: 2.0, z: 3.0 }),
                        desired_room: Some("shared-realm".into()), sample_sequence: None,
                    })))).await.unwrap();
                self.world.pass_with_members();
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }).await.expect("native session -> member pass -> statistics stream -> population -> social");
        self.world.pass_with_members();
    }

    async fn island(&mut self, socket: &mut WsStream) -> IslandChangedMessage {
        let receiving = actual_island(socket, "public projection selected assignment");
        tokio::pin!(receiving);
        let mut tick = tokio::time::interval(Duration::from_millis(100));
        loop {
            tokio::select! {
                island = &mut receiving => return island,
                _ = tick.tick() => self.world.pass_with_members(),
            }
        }
    }

    /// Ends the bridged wallet's native session and waits until social says offline.
    async fn unbridge(&mut self, wallet: &str) {
        self.world.unlist_member(wallet);
        tokio::time::timeout(Duration::from_secs(12), async {
            while self.social.ctx.is_online(wallet) {
                self.world.pass_with_members();
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("a member that left the population goes offline");
    }

    async fn finish(self) {
        self.state.restart.cancel();
        self.jobs.shutdown(Duration::from_secs(5)).await;
        self._livekit.abort();
        self._public.abort();
        let _ = std::fs::remove_dir_all(&self.files);
        drop((self.state, self.social, self.world));
        self.db.teardown().await;
    }
}

#[tokio::test]
async fn baseline_pulse_startup_fallback_preserves_room_flow() {
    use catalyst::content::about_comms::CommsCore;
    let mut fixture = Projection::new().await;
    let wallet = PrivateKeySigner::random();
    let address = format!("{:#x}", wallet.address());
    // No native Pulse transport/registration exists. Only the legacy signed socket
    // supplies positions; the Pulse backend continues to run for fallback clients.
    let (mut socket, session) = assigned_socket(fixture.port, &wallet).await;
    fixture.bridge(&mut socket, &address).await;
    let island = fixture.island(&mut socket).await;
    jwt_payload(&island, &session);
    assert!(
        island.assignment_context.is_none(),
        "ordinary V3 wire remains unchanged"
    );
    assert!(fixture.social.ctx.is_online(&address));
    fixture
        .state
        .gatekeeper
        .presence
        .recover_complete(&fixture.state.gatekeeper)
        .await
        .unwrap();
    assert_eq!(
        fixture.live_data().await["data"]["totalUsers"],
        0,
        "a World lobby roster in LiveKit does not count: only native Pulse members do"
    );
    // A client that only speaks the legacy socket has no native Pulse session, so no
    // statistics route lists it, whatever LiveKit occupancy and its heartbeats say.
    sqlx::query("INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, entity_metadata, entity_timestamp, entity_pointers, local_timestamp, auth_chain) VALUES ('0x0000000000000000000000000000000000000001', 'v3', 'scene', 'projection-genesis', $1, timezone('UTC', now()), ARRAY['0,0'], timezone('UTC', now()), '[]'::json)")
        .bind(json!({"v":{"scene":{"base":"0,0","parcels":["0,0"]},"display":{"title":"Genesis"}}}))
        .execute(&fixture.db.pool).await.unwrap();
    sqlx::query("INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ('0,0', 'projection-genesis', 'scene')")
        .execute(&fixture.db.pool).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let snapshot = fixture.state.statistics.snapshot();
            if snapshot.members.iter().any(|m| *m.wallet == *address)
                && !snapshot.islands.is_empty()
            {
                break;
            }
            fixture.world.pass_with_members();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("complete statistics publication carries the native member and the topology");
    assert_eq!(fixture.get("/hot-scenes").await, json!([]));
    assert_eq!(fixture.get("/peers").await["peers"], json!([]));
    let islands = fixture.get("/islands").await;
    assert!(
        !islands["islands"].as_array().unwrap().iter().any(|i| {
            catalyst::comms::rooms::island_room_name(i["id"].as_str().unwrap()) == island.island_id
        }),
        "an island with no listed member is not public"
    );
    let peer = reqwest::get(format!("http://127.0.0.1:{}/peers/{address}", fixture.port))
        .await
        .unwrap();
    assert_eq!(peer.status(), 404, "a socket-only wallet is not a member");
    wait_for(|| fixture.state.statistics.core_status().0).await;
    assert_eq!(
        fixture.state.statistics.core_status().1,
        1,
        "the total counts the bridged wallet's native session, in any realm (D3)"
    );
    assert_eq!(fixture.get("/core-status").await["healthy"], true);
    // The native session has no Genesis parcel, so it counts without a parcel entry.
    fixture.advertised(true, 1, 0).await;
    // Close drains the configured owner/session rather than manufacturing a board removal.
    // Online status follows the native session, which ends on its own, not the socket.
    socket.close(None).await.unwrap();
    assert!(
        fixture.social.ctx.is_online(&address),
        "closing the legacy socket does not end the native session"
    );
    fixture.unbridge(&address).await;
    let (mut reconnected, next_session) = assigned_socket(fixture.port, &wallet).await;
    assert_ne!(session, next_session);
    fixture.bridge(&mut reconnected, &address).await;
    // No successor credential may be delivered under unsafe configured removal;
    // membership itself is independent of LiveKit takeover policy.
    // Stop sending heartbeats while keeping the authenticated socket open: the native
    // session decides, so the wallet stays online until Pulse stops listing it.
    assert!(fixture.social.ctx.is_online(&address));
    fixture.unbridge(&address).await;
    assert_eq!(fixture.get("/core-status").await["healthy"], true);
    drop((socket, reconnected));
    fixture.finish().await;
}

#[tokio::test]
async fn baseline_livekit_only_client_has_expected_online_projection() {
    let mut fixture = Projection::new().await;
    fixture
        .state
        .gatekeeper
        .presence
        .recover_complete(&fixture.state.gatekeeper)
        .await
        .unwrap();
    let wallet = PrivateKeySigner::random();
    let address = format!("{:#x}", wallet.address());
    let (mut socket, _) = assigned_socket(fixture.port, &wallet).await;
    fixture.bridge(&mut socket, &address).await;
    assert!(
        fixture.social.ctx.is_online(&address),
        "a wallet with a native Pulse session is online"
    );
    assert!(
        !fixture
            .social
            .ctx
            .is_online("0x00000000000000000000000000000000000000aa"),
        "a LiveKit World roster does not make a wallet online: Pulse does not list it"
    );
    assert!(
        !fixture
            .social
            .ctx
            .is_online("0x00000000000000000000000000000000000000bb"),
        "a Genesis scene room alone is not online either"
    );
    assert_eq!(
        fixture
            .state
            .gatekeeper
            .presence
            .livekit_lobby_count("foo.dcl.eth"),
        1
    );
    assert_eq!(
        fixture
            .state
            .gatekeeper
            .presence
            .requested_scene_occupancy(&fixture.state.gatekeeper, "scene:main:GenesisScene")
            .await
            .unwrap(),
        1
    );
    let live = fixture.live_data().await;
    assert_eq!(
        live["data"]["totalUsers"], 0,
        "a LiveKit roster is not a member: only native Pulse sessions count"
    );
    assert_eq!(
        fixture
            .state
            .gatekeeper
            .presence
            .get_peer_world("0x00000000000000000000000000000000000000aa")
            .unwrap(),
        None
    );
    drop(socket);
    fixture.finish().await;
}

#[tokio::test]
async fn baseline_empty_topology_differs_from_feed_loss() {
    let mut fixture = Projection::new().await;
    fixture
        .state
        .gatekeeper
        .presence
        .recover_complete(&fixture.state.gatekeeper)
        .await
        .unwrap();
    let observed = fixture.state.gatekeeper.presence.last_updated();
    let wallet = "0x00000000000000000000000000000000000000cc";
    let session = "0x00000000000000000000000000000000000000dd";
    fixture.world.place(0, wallet, session);
    tokio::time::timeout(Duration::from_secs(8), async {
        while !fixture.social.ctx.is_online(wallet) {
            fixture.world.pass_with_members();
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    fixture.world.remove(0);
    let empty_started = tokio::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(3), async {
        while fixture.social.ctx.is_online(wallet) {
            fixture.world.pass_with_members();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("a produced empty member set clears within the social deadline");
    assert!(empty_started.elapsed() < catalyst::comms::topology::STATUS_DELIVERY_DEADLINE);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !catalyst::comms::stats::render::public_islands(
            &catalyst::comms::stats::render::Roster {
                peers: Vec::new(),
                islands: fixture.state.statistics.snapshot().islands.clone(),
            },
        )
        .is_empty()
        {
            fixture.world.pass_with_members();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("complete statistical topology eventually publishes empty");
    assert_eq!(fixture.get("/islands").await["islands"], json!([]));
    fixture.world.place(0, wallet, session);
    fixture.world.pass_with_members();
    assert!(
        catalyst::shared::test_wait::until(async || fixture.social.ctx.is_online(wallet)).await
    );
    // Hold the real feed alive but stop tracker passes: its independent discovery
    // timer stays healthy while no replacement member set reaches the subscriber.
    // Subscribe after passes stop and flush before choosing a source-time floor:
    // neither the HTTP cache nor queued older discovery can satisfy this proof.
    let observer = async_nats::connect(fixture._broker.url()).await.unwrap();
    let mut discovery = observer
        .subscribe(catalyst::comms::protocol::bus::topology::DISCOVERY_SUBJECT)
        .await
        .unwrap();
    observer.flush().await.unwrap();
    async fn advancing_discovery(sub: &mut async_nats::Subscriber, after: u64) -> u64 {
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(frame) = sub.next().await {
                let message =
                    catalyst::comms::protocol::bus::topology::decode_discovery(&frame.payload)
                        .unwrap();
                let status = message.status.expect("produced discovery status");
                if status.current_time > after {
                    assert_eq!(status.user_count, 1);
                    return status.current_time;
                }
            }
            panic!("owned discovery subscription ended");
        })
        .await
        .expect("discovery source time must advance while tracker passes are stopped")
    }
    let stopped_at = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap();
    let advancing_before_expiry = advancing_discovery(&mut discovery, stopped_at).await;
    // Social holds the last state while the population is silent (five minutes at most),
    // so the wallet stays online here.
    assert!(fixture.social.ctx.is_online(wallet));
    let expired_at = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap();
    let advancing_after_expiry = advancing_discovery(&mut discovery, expired_at).await;
    assert!(advancing_after_expiry > advancing_before_expiry);
    eprintln!(
        "independent discovery source times: stopped_floor={stopped_at} before_expiry={advancing_before_expiry} expired_floor={expired_at} after_expiry={advancing_after_expiry}; social holds the last state"
    );
    assert_eq!(fixture.get("/core-status").await["healthy"], true);
    assert_eq!(
        fixture.get("/core-status").await["userCount"],
        1,
        "the route reports the population's total: the last member pass published this native member"
    );
    assert_eq!(
        fixture
            .state
            .gatekeeper
            .presence
            .livekit_lobby_count("foo.dcl.eth"),
        1
    );
    assert_eq!(
        fixture.state.gatekeeper.presence.last_updated(),
        observed,
        "discovery/topology never renew LiveKit source age"
    );
    let live = fixture.live_data().await;
    assert_eq!(
        live["data"]["totalUsers"], 0,
        "the native member stands in a realm that is no World"
    );
    fixture.finish().await;
}

#[tokio::test]
async fn advertised_counts_follow_produced_native_discovery() {
    use catalyst::content::about_comms::CommsCore;
    let mut fixture = Projection::new().await;
    // Constructor asserted complete unavailable responses before spawning discovery.
    fixture.world.place(
        0,
        "0x00000000000000000000000000000000000000cc",
        "0x00000000000000000000000000000000000000dd",
    );
    tokio::time::timeout(Duration::from_secs(8), async {
        while fixture.state.statistics.core_status() != (true, 1) {
            fixture.world.pass_with_members();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("real native board discovery observed");
    fixture.advertised(true, 1, 0).await;
    fixture.world.remove(0);
    tokio::time::timeout(Duration::from_secs(8), async {
        while fixture.state.statistics.core_status() != (true, 0)
            || !fixture.state.statistics.parcel_counts().is_empty()
        {
            fixture.world.pass_with_members();
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("produced fresh zero discovery and empty positions observed");
    fixture.advertised(true, 0, 0).await;
    fixture.finish().await;
}
