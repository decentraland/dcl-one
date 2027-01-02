//! Authenticated `/ws` adapter beside Gatekeeper in the primary `serve` process.
//! Socket admission, assignment delivery, moderation room bookkeeping and bounded
//! ownership-controlled positions stay local. Heartbeats only place the socket's wallet on
//! an island: Pulse alone owns statistics, counting native sessions only, and read-only
//! HTTP views use its complete snapshots on the same bus.
//! Social reads online status from the population view. Gatekeeper alone holds
//! LiveKit credentials and validates room authority at every credential boundary.

pub mod auth;
pub mod ban;
pub mod config;
pub mod control_v4;
pub mod enforcement;
pub mod feed;
pub mod handlers;
pub mod logins;
pub mod metrics;
mod reconciliation;
pub mod registry;
pub mod session;
pub mod state;
pub mod ws;

pub use config::Settings;
pub use state::{AppState, AppStateInner};

use std::sync::Arc;

use anyhow::Result;
use axum::Router;

use crate::jobs::Jobs;

use crate::deny_list::DenyList;
use auth::ChallengeStore;
use ban::BanChecker;
use control_v4::AssignmentAuthority;
use enforcement::Enforcement;
use feed::{FeedCache, Outbox};
use registry::PeersRegistry;

/// keccak256, the EIP-712 dynamic-value hash the v4 socket fingerprints its transcripts with.
pub fn hash_dynamic(bytes: &[u8]) -> [u8; 32] {
    alloy_primitives::keccak256(bytes).0
}

/// Builds a connector primary with login recording for socket tests.
#[cfg(any(test, feature = "test-support"))]
pub async fn build_state(
    settings: Settings,
    gatekeeper: crate::gatekeeper::SharedState,
    logins: Arc<dyn crate::interfaces::LoginRecorder>,
    jobs: &Jobs,
) -> Result<AppState> {
    build_state_for_role(settings, gatekeeper, Some(logins), true, jobs).await
}

/// Wires the connector to the gatekeeper's bus. Every configured replica
/// receives the feed. Connector candidates keep the outbound job across
/// lease terms and run the island subscriber while holding the lease.
///
/// Pass no recorder when Social writes are disabled. Connector candidates
/// (`primary`) use it for successful handshakes while holding the lease.
/// Non-candidates ignore any supplied recorder.
pub async fn build_state_for_role(
    settings: Settings,
    gatekeeper: crate::gatekeeper::SharedState,
    logins: Option<Arc<dyn crate::interfaces::LoginRecorder>>,
    primary: bool,
    jobs: &Jobs,
) -> Result<AppState> {
    let pool = gatekeeper.pool.clone();
    let http = gatekeeper.http.clone();
    let ban_checker = BanChecker::new(gatekeeper.policy.clone(), gatekeeper.bans.clone());
    // One cell for the process: the connector and the gatekeeper read the same
    // `DENY_LIST_URL`, and a cell each fetched the list twice per refresh.
    let deny_list = if gatekeeper
        .deny_list
        .reads(settings.auth.deny_list_url.as_deref())
    {
        Arc::clone(&gatekeeper.deny_list)
    } else {
        DenyList::new(settings.auth.deny_list_url.clone(), http.clone())
    };
    if !deny_list.is_armed() {
        tracing::warn!(
            "DENY_LIST_URL is unset \u{2014} the wallet denylist is DISARMED and only the \
             operator's own entries are blocked. This used to fall back to Decentraland's production \
             denylist; set DENY_LIST_URL to a list this deployment controls to re-arm it."
        );
    }
    let registry = PeersRegistry::new();
    let enforcement = Enforcement::new(
        settings.cluster.clone(),
        Arc::clone(&gatekeeper),
        Arc::clone(&ban_checker),
        Arc::clone(&registry),
    );
    let challenges = ChallengeStore::new(settings.auth.clone());
    let replica_id = uuid::Uuid::new_v4().to_string();
    let control_v4 = if let Some(audience) = &gatekeeper.cluster.control_v4_audience {
        match AssignmentAuthority::pg_with_namespace(pool, audience.clone()).await {
            Ok(authority) => authority,
            Err(error) => {
                tracing::error!(%error, "assignment authority fence table (social.archipelago_v4_*) is unavailable; configured legacy admission will fail closed");
                AssignmentAuthority::unavailable(&replica_id)
            }
        }
    } else {
        tracing::warn!(
            "ARCHIPELAGO_CONTROL_V4_AUDIENCE is unset \u{2014} legacy sockets use the local session registry"
        );
        AssignmentAuthority::unavailable(&replica_id)
    };
    tracing::info!(
        livekit_armed = gatekeeper.connector_livekit_armed(),
        deny_list_armed = deny_list.is_armed(),
        feed_armed = gatekeeper.bus.is_enabled(),
        control_v4_armed = control_v4.is_available(),
        "archipelago wired"
    );

    let statistics = Arc::new(crate::stats::Reader::default());
    let population = statistics.population();
    let statistics_subscription = statistics.subscribe(gatekeeper.bus.as_ref());
    let state = Arc::new(AppStateInner {
        #[cfg(feature = "test-support")]
        ws_ping_gate: Default::default(),
        statistics,
        _statistics_subscription: statistics_subscription,
        diagnostic_subscriptions: Default::default(),
        started_at: std::time::Instant::now(),
        started_unix_secs: crate::casts::unix_secs(),
        started: std::sync::atomic::AtomicBool::new(false),
        sockets: Arc::new(tokio::sync::Semaphore::new(
            settings.server.max_sockets as usize,
        )),
        handlers: Arc::new(tokio::sync::Semaphore::new(
            settings.server.max_sockets as usize,
        )),
        pending_handshakes: state::PendingHandshakes::new(
            settings
                .server
                .max_pending_handshakes
                .clamp(1, settings.server.max_sockets) as usize,
        ),
        restart: state::Restart::new(),
        upgrade_probe: Default::default(),
        pending_handshakes_per_ip: state::IpSlots::new(
            settings.server.max_pending_handshakes_per_ip,
        ),
        sockets_per_ip: state::IpSlots::new(settings.server.max_sockets_per_ip),
        settings,
        enforcement,
        registry,
        feed: Arc::new(FeedCache::new(population)),
        outbox: Outbox::new(Arc::clone(&gatekeeper.bus)),
        gatekeeper,
        challenges,
        control_v4,
        settled_sockets: Default::default(),
        replica_id,
        ban_checker,
        deny_list,
        primary,
        logins: match logins {
            Some(recorder) if primary => logins::LoginCredits::start(recorder),
            _ => logins::LoginCredits::disabled(),
        },
    });
    feed::start(&state, jobs);
    if state.primary {
        ws::legacy_fence::SettledSockets::start(&state, jobs);
    }
    Ok(state)
}

/// Watch connected-wallet bans on the primary.
pub fn spawn_jobs(state: &AppState, jobs: &Jobs) {
    // During state construction, `feed::start` launches the publisher only on connector candidates.
    if state.primary {
        state.enforcement.spawn_jobs(jobs);
    }
}

/// Routes for the shared root, complete Stats host, and distinct connector host.
pub struct Mounts {
    pub root: Router,
    pub stats: Router,
    pub connector: Router,
    pub statistics: crate::stats::http::State,
}
pub fn mounts(
    state: AppState,
    primary: bool,
    settings: crate::stats::http::Settings,
    denylist: Arc<crate::content::Denylist>,
) -> Mounts {
    let statistics = crate::stats::http::State::new(
        state.statistics.clone(),
        Arc::new(crate::stats::content::Content {
            pool: state.gatekeeper.pool.clone(),
            denylist,
        }),
        crate::stats::runtime::Runtime::new(state.clone()),
        settings,
    );
    let sockets = if primary {
        socket_router(state.clone())
    } else {
        Router::new()
    };
    let root = crate::stats::http::merge_root(sockets.clone(), statistics.clone());
    let stats = crate::stats::http::socket_alias(
        crate::stats::http::standalone(statistics.clone()).merge(sockets),
        statistics.clone(),
    );
    let connector = handlers::connector(state, primary);
    Mounts {
        root,
        stats,
        connector,
        statistics,
    }
}
/// Existing `/ws` aliases keep the same authenticated socket adapter.
pub fn socket_router(state: AppState) -> Router {
    ws::routes().with_state(state)
}

/// The connector over a test gatekeeper whose NATS link is a given bus, for the unit tests.
#[cfg(test)]
pub(crate) mod test_support {
    use std::sync::Arc;
    use std::time::Duration;

    use sqlx::PgPool;
    use sqlx::postgres::PgPoolOptions;

    use super::{AppState, Settings, build_state};
    use crate::gatekeeper::admission::cluster::subscriber::{ClusterGateway, GatewayError};
    use crate::gatekeeper::bus::NatsBus;
    use crate::gatekeeper::livekit::Removal;
    use crate::gatekeeper::{CommsState, SharedState};
    use crate::http::Outbound;
    use crate::interfaces::test_support::{StubPolicy, StubScenes};
    use crate::jobs::Jobs;

    /// `settings` over `bus`, with the feed job running on a registry nobody shuts down.
    pub(crate) async fn state_over(settings: Settings, bus: Arc<dyn NatsBus>) -> AppState {
        state_on(settings, bus, &Jobs::new()).await
    }

    /// Build the configured connector role without Social writes.
    pub(super) async fn state_for_role(
        bus: Arc<dyn NatsBus>,
        primary: bool,
        jobs: &Jobs,
    ) -> AppState {
        let gatekeeper = Arc::new(comms_state(lazy_pool()).with_bus(bus));
        super::build_state_for_role(Settings::for_tests(), gatekeeper, None, primary, jobs)
            .await
            .expect("state")
    }

    /// `settings` over `bus`, with the feed job on `jobs`. The pool never connects: an
    /// audience leaves the v4 control authority unavailable within half a second.
    pub(crate) async fn state_on(
        settings: Settings,
        bus: Arc<dyn NatsBus>,
        jobs: &Jobs,
    ) -> AppState {
        let pool = lazy_pool();
        let gatekeeper = Arc::new(comms_state(pool).with_bus(bus).with_ban_status(Arc::new(
            crate::gatekeeper::moderation::test_support::StubBanStatus::default(),
        )));
        build_state(
            settings,
            gatekeeper,
            std::sync::Arc::new(crate::interfaces::test_support::RecordedLogins::default()),
            jobs,
        )
        .await
        .expect("state")
    }

    /// `settings` over `bus` with the gatekeeper's island subscriber running on `jobs` and
    /// attached to the connector's sockets, as `serve` wires them: a session the connector
    /// announces makes the subscriber ask Pulse (`peer.{wallet}.cluster_lookup` on `bus`), and
    /// an answer that names the session's cluster becomes an island in that socket's mailbox.
    /// The subscriber mints through [`OpenGateway`], so no database or LiveKit is reached.
    pub(crate) async fn state_with_island_feed(
        settings: Settings,
        bus: Arc<dyn NatsBus>,
        jobs: &Jobs,
    ) -> AppState {
        let state = state_on(settings, bus, jobs).await;
        state
            .gatekeeper
            .start_island_feed_through(jobs, state.clone(), Arc::new(OpenGateway));
        state
    }

    /// The ban store and LiveKit as a test sees them: no wallet is banned, a token is minted
    /// offline, and no island room holds anyone yet.
    pub(crate) struct OpenGateway;

    #[async_trait::async_trait]
    impl ClusterGateway for OpenGateway {
        async fn is_denied(&self, _wallet: &str) -> Result<bool, GatewayError> {
            Ok(false)
        }

        async fn mint_connection_string(
            &self,
            _admission: &crate::gatekeeper::admission::cluster::fence::PulseAdmissionStamp,
            _wallet: &str,
            _session: Option<&str>,
            room: &str,
            _ttl_seconds: u64,
            _not_before_unix: Option<u64>,
        ) -> Result<String, GatewayError> {
            Ok(format!(
                "livekit:wss://sfu.invalid?access_token=token-for-{room}"
            ))
        }

        async fn remove_participant(
            &self,
            _room: &str,
            _identity: &str,
            _revoke_tokens_minted_before: Option<i64>,
        ) -> Result<Removal, GatewayError> {
            Ok(Removal::Absent)
        }

        async fn holds_participant(
            &self,
            _room: &str,
            _identity: &str,
        ) -> Result<bool, GatewayError> {
            Ok(false)
        }
    }

    /// The gatekeeper alone, with the disabled NATS link and comms' test LiveKit, whose
    /// `devkey`/`devsecret` placeholders evict nobody. A test without a runtime can hold it: its
    /// pool starts no maintenance task.
    pub(crate) fn gatekeeper() -> SharedState {
        Arc::new(comms_state(lazy_pool()))
    }

    pub(crate) fn lazy_pool() -> PgPool {
        PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_millis(500))
            .idle_timeout(None)
            .max_lifetime(None)
            .connect_lazy("postgres://lazy@127.0.0.1:1/catalyst")
            .expect("lazy pool")
    }

    pub(super) fn comms_state(pool: PgPool) -> CommsState {
        CommsState::new(
            pool,
            Outbound::for_tests(),
            crate::gatekeeper::Settings::for_tests(),
            None,
            None,
            Arc::new(StubPolicy::default()),
            Arc::new(StubScenes::default()),
            Arc::new(crate::presence::Presence::new()),
            Arc::new(crate::interfaces::test_support::StubDirectory::default()),
        )
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::Router;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use tower::ServiceExt;

    use super::{AppState, Settings, mounts};
    use crate::gatekeeper::bus::InProcessBus;

    #[tokio::test]
    async fn connector_jobs_follow_socket_ownership_and_social_writes() {
        use super::test_support::{comms_state, lazy_pool};
        use crate::interfaces::{LoginRecorder, test_support::RecordedLogins};

        for (primary, writes) in [(false, false), (false, true), (true, false), (true, true)] {
            let jobs = crate::jobs::Jobs::new();
            let mut gatekeeper = comms_state(lazy_pool()).with_bus(Arc::new(InProcessBus::new()));
            gatekeeper.cluster.control_v4_audience = Some("realm-a".into());
            let recorder = Arc::new(RecordedLogins::default());
            let state = super::build_state_for_role(
                Settings::for_tests(),
                Arc::new(gatekeeper),
                writes.then(|| recorder.clone() as Arc<dyn LoginRecorder>),
                primary,
                &jobs,
            )
            .await
            .unwrap();
            super::spawn_jobs(&state, &jobs);
            let report = jobs.report();
            let registered = |name: &str| report.iter().any(|job| job.name == name);
            assert_eq!(
                report
                    .iter()
                    .filter(|job| job.name == "archipelago-feed")
                    .count(),
                usize::from(primary)
            );
            assert_eq!(registered("archipelago-settled-sockets"), primary);
            assert!(!registered("archipelago-metrics"));
            assert!(!registered("archipelago-ban-sweep"));
            assert_eq!(
                jobs.cache_reports()
                    .iter()
                    .any(|r| r.name == crate::interfaces::CONNECTED_BANS),
                primary
            );
            assert!(!registered("archipelago-login-credits"));

            state.logins.credit("wallet", "challenge");
            let deadline = std::time::Duration::from_secs(2);
            if primary && writes {
                tokio::time::timeout(deadline, async {
                    while recorder.0.lock().unwrap().is_empty() {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("login was not credited");
            }
            tokio::time::timeout(deadline, state.logins.shutdown())
                .await
                .unwrap();
            state.logins.credit("wallet", "after-drain");
            assert!(jobs.shutdown(deadline).await.is_empty());
            assert_eq!(
                recorder.0.lock().unwrap().len(),
                usize::from(primary && writes)
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn primary_checks_connected_wallets_across_terms_with_social_writes_off() {
        use super::test_support::{comms_state, lazy_pool};
        use crate::gatekeeper::moderation::test_support::StubBanStatus;
        use std::time::Duration;

        let jobs = crate::jobs::Jobs::new();
        let bans = StubBanStatus(Ok(Some(crate::access::Ban::Platform)));
        let gatekeeper = Arc::new(comms_state(lazy_pool()).with_ban_status(Arc::new(bans)));
        let mut settings = Settings::for_tests();
        settings.cluster.ban_sweep_interval_ms = 1000;
        let state = super::build_state_for_role(settings, gatekeeper, None, true, &jobs)
            .await
            .unwrap();
        // A leased connector starts with admission closed. Its jobs start once.
        state.restart.close_term();
        super::spawn_jobs(&state, &jobs);
        let wallet = "0x0000000000000000000000000000000000000001";
        for session in ["first", "reacquired"] {
            super::begin_term(&state).await;
            assert!(!state.restart.is_cancelled());
            let (link, _events, _) = state.registry.on_peer_connected(wallet, session);
            assert!(!link.was_kicked());
            tokio::time::timeout(Duration::from_secs(2), link.cancelled())
                .await
                .expect("ban check left the banned socket open");
            assert!(link.was_kicked());
            state
                .registry
                .on_peer_disconnected(wallet, session, link.id);
            super::end_term(&state).await;
            assert!(state.restart.is_cancelled());
        }
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
    }

    #[tokio::test]
    async fn mounted_hot_scenes_share_local_content_policy_for_get_and_head() {
        use crate::protocol::bus::statistics::{Member, SNAPSHOTS_SUBJECT, Snapshot, frames};
        let pool = crate::db::scratch::pool(2)
            .await
            .expect("test database required");
        let tag = uuid::Uuid::new_v4();
        let coordinate = 1_800_000 + (tag.as_u128() % 100_000) as i32;
        let ids = [format!("allowed-{tag}"), format!("denied-{tag}")];
        // Synthetic binder rows isolate selected-source policy and metadata rendering.
        for (i, id) in ids.iter().enumerate() {
            let pointer = format!("{},0", coordinate + i32::try_from(i).unwrap());
            let metadata = format!(
                r#"{{"v":{{"scene":{{"base":"{pointer}","parcels":["{pointer}"]}},"display":{{"title":{{"z":1,"a":2}}}}}}}}"#
            );
            sqlx::query("INSERT INTO content.deployments (deployer_address,version,entity_type,entity_id,entity_metadata,entity_timestamp,entity_pointers,local_timestamp,auth_chain) VALUES ('0x0000000000000000000000000000000000000001','v3','scene',$1,$2::json,to_timestamp(1),$3,to_timestamp(1),'[]'::json)").bind(id).bind(metadata).bind(vec![pointer.clone()]).execute(&pool).await.unwrap();
            sqlx::query("INSERT INTO content.active_pointers (pointer,entity_id,entity_type) VALUES ($1,$2,'scene')").bind(pointer).bind(id).execute(&pool).await.unwrap();
        }
        let bus = Arc::new(InProcessBus::new());
        let jobs = crate::jobs::Jobs::new();
        let gatekeeper =
            Arc::new(super::test_support::comms_state(pool.clone()).with_bus(bus.clone()));
        let state = super::build_state(
            Settings::for_tests(),
            gatekeeper,
            std::sync::Arc::new(crate::interfaces::test_support::RecordedLogins::default()),
            &jobs,
        )
        .await
        .unwrap();
        let snapshot = Snapshot {
            members: (0..2)
                .map(|i| Member {
                    wallet: format!("0x{i:040x}").into(),
                    realm: Some("main".into()),
                    position: [f64::from(coordinate + i) * 16., 0., 0.],
                    parcel: Some((coordinate + i, 0)),
                    updated_ms: 1,
                })
                .collect(),
            ..Default::default()
        };
        for frame in frames(&snapshot, uuid::Uuid::nil(), 1, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let denylist = Arc::new(crate::content::Denylist::default());
        denylist.set_operator([ids[1].clone()]);
        let mounted = mounts(state, false, Default::default(), denylist.clone());
        async fn request(app: Router, method: &str) -> (StatusCode, axum::http::HeaderMap, String) {
            let response = app
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri("/hot-scenes")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let headers = response.headers().clone();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, headers, String::from_utf8(body.to_vec()).unwrap())
        }
        let app = mounted.stats.clone();
        for app in [mounted.root, mounted.stats] {
            let (status, headers, body) = request(app.clone(), "GET").await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(
                body,
                format!(
                    r#"[{{"id":"{}","name":{{"z":1,"a":2}},"baseCoords":[{coordinate},0],"usersTotalCount":1,"parcels":[[{coordinate},0]]}}]"#,
                    ids[0]
                )
            );
            assert_eq!(headers["content-length"], body.len().to_string());
            let (status, _, body) = request(app.clone(), "HEAD").await;
            assert_eq!(status, StatusCode::OK);
            assert!(body.is_empty());
            denylist.set_operator(ids.clone());
            let (status, _, body) = request(app.clone(), "GET").await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(body, "[]");
            assert_eq!(request(app, "HEAD").await.0, StatusCode::OK);
            denylist.set_operator([ids[1].clone()]);
        }
        pool.close().await;
        for method in ["GET", "HEAD"] {
            assert_eq!(
                request(app.clone(), method).await.0,
                StatusCode::INTERNAL_SERVER_ERROR
            );
        }
        for frame in frames(&Snapshot::default(), uuid::Uuid::nil(), 2, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let (status, _, body) = request(app.clone(), "GET").await;
        assert_eq!(
            status,
            StatusCode::OK,
            "empty population skips the closed SQL source"
        );
        assert_eq!(body, "[]");
        assert_eq!(request(app, "HEAD").await.0, StatusCode::OK);
        assert!(
            jobs.shutdown(std::time::Duration::from_secs(1))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn a_rollout_candidate_waits_for_the_listener_before_claiming_a_generation() {
        use crate::jobs::{Jobs, LeaseSettings};
        use std::time::Duration;

        let Some(pool) = crate::db::scratch::pool(4).await else {
            return;
        };
        let settings =
            LeaseSettings::from_millis(uuid::Uuid::new_v4().to_string(), 3000, 3000).unwrap();
        let jobs = Jobs::with_leases(pool.clone(), settings);
        let gatekeeper = Arc::new(
            super::test_support::comms_state(pool).with_bus(Arc::new(InProcessBus::new())),
        );
        let state = super::build_state_for_role(
            Settings::for_tests(),
            gatekeeper.clone(),
            None,
            true,
            &jobs,
        )
        .await
        .unwrap();
        state.restart.close_term();
        let job = gatekeeper.start_island_feed_leased(
            &jobs,
            state.clone(),
            super::CONNECTOR_ROLE_JOB,
            Some("new".into()),
            state.clone(),
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while !jobs.report().iter().any(|job| {
                job.name == super::CONNECTOR_ROLE_JOB
                    && job.progress.as_deref() == Some("standby: waiting for local readiness")
            }) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            !jobs
                .leases()
                .unwrap()
                .held()
                .iter()
                .any(|name| name == super::CONNECTOR_ROLE_JOB)
        );
        state
            .started
            .store(true, std::sync::atomic::Ordering::Release);
        tokio::time::timeout(Duration::from_secs(10), async {
            while !state.connector_ready().await {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        job.cancel();
        assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    }

    #[tokio::test]
    async fn cancellation_while_waiting_for_sockets_keeps_the_lease_fence_unpublished() {
        use crate::gatekeeper::admission::cluster::ConnectorTerm;
        use crate::jobs::{Jobs, LeaseSettings, Leases};
        use tokio_util::sync::CancellationToken;

        let Some(pool) = crate::db::scratch::pool(4).await else {
            return;
        };
        let settings =
            LeaseSettings::from_millis(uuid::Uuid::new_v4().to_string(), 3000, 3000).unwrap();
        let leases = Arc::new(Leases::new(pool.clone(), settings));
        let lease = leases
            .try_acquire(super::CONNECTOR_ROLE_JOB)
            .await
            .unwrap()
            .unwrap();
        let jobs = Jobs::new();
        let gatekeeper = Arc::new(
            super::test_support::comms_state(pool).with_bus(Arc::new(InProcessBus::new())),
        );
        let state =
            super::build_state_for_role(Settings::for_tests(), gatekeeper, None, true, &jobs)
                .await
                .unwrap();
        let role = state
            .gatekeeper
            .connector_term
            .get_or_init(Default::default);
        state.restart.close_term();

        // Check the job token and permanent shutdown independently. Resume
        // the pending open even though the job normally drops it on cancel.
        for shutdown in [false, true] {
            let cancel = CancellationToken::new();
            let socket = state.sockets.clone().acquire_owned().await.unwrap();
            let mut opening = state.clone().open(lease.fence().clone(), &cancel);
            assert!(futures::poll!(&mut opening).is_pending());
            if shutdown {
                state.restart.cancel();
            } else {
                cancel.cancel();
            }
            drop(socket);
            assert!(!opening.await);
            assert!(role.lock().is_none());
            assert!(state.restart.is_cancelled());
            assert!(!state.can_upgrade().await);
            assert!(matches!(
                state.lock_registration().await,
                Err(super::state::RegistrationError::TermClosed)
            ));
            if !shutdown {
                let fresh = CancellationToken::new();
                assert!(state.clone().open(lease.fence().clone(), &fresh).await);
                assert!(state.can_upgrade().await);
                state.clone().close().await;
                assert!(role.lock().is_none());
            }
        }
        lease.release().await;
        jobs.shutdown(std::time::Duration::from_secs(1)).await;
    }

    #[tokio::test]
    async fn registration_rejects_the_previous_generation_before_local_cancellation() {
        use crate::gatekeeper::admission::cluster::ConnectorTerm;
        use crate::jobs::{Jobs, LeaseSettings, Leases};
        use crate::protocol::archipelago::archipelago::{
            ChallengeRequestMessage, ClientPacket, ServerPacket, SignedChallengeMessage,
            client_packet, server_packet,
        };
        use alloy::signers::{SignerSync, local::PrivateKeySigner};
        use futures::{SinkExt, StreamExt};
        use prost::Message as _;
        use std::time::Duration;
        use tokio_tungstenite::tungstenite::{Message, protocol::frame::coding::CloseCode};
        let Some(pool) = crate::db::scratch::pool(4).await else {
            return;
        };
        let settings =
            LeaseSettings::from_millis(uuid::Uuid::new_v4().to_string(), 3000, 3000).unwrap();
        let leases = Arc::new(Leases::new(pool.clone(), settings));
        let jobs = Jobs::new();
        let gatekeeper = Arc::new(
            super::test_support::comms_state(pool)
                .with_bus(Arc::new(InProcessBus::new()))
                .with_ban_status(Arc::new(
                    crate::gatekeeper::moderation::test_support::StubBanStatus::default(),
                )),
        );
        let state = super::build_state(
            Settings::for_tests(),
            gatekeeper,
            Arc::new(crate::interfaces::test_support::RecordedLogins::default()),
            &jobs,
        )
        .await
        .unwrap();
        assert!(state.lock_registration().await.unwrap().is_none());
        let role = state
            .gatekeeper
            .connector_term
            .get_or_init(Default::default);
        assert!(matches!(
            state.lock_registration().await,
            Err(super::state::RegistrationError::TermClosed)
        ));
        state
            .started
            .store(true, std::sync::atomic::Ordering::Release);
        assert!(!state.connector_ready().await);
        let old = leases
            .try_acquire(super::CONNECTOR_ROLE_JOB)
            .await
            .unwrap()
            .unwrap();
        state.restart.close_term();
        let cancel = jobs.root_token();
        assert!(state.clone().open(old.fence().clone(), &cancel).await);
        assert!(state.lock_registration().await.unwrap().is_some());
        assert!(state.connector_ready().await);
        // Begin the real handshake on the owner. Move ownership after the
        // challenge is issued but before submitting its valid signature.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let app = super::ws::routes().with_state(state.clone());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (mut ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        let signer = PrivateKeySigner::random();
        let address = format!("{:#x}", signer.address());
        let packet = |message| {
            Message::Binary(
                ClientPacket {
                    message: Some(message),
                    ..Default::default()
                }
                .encode_to_vec()
                .into(),
            )
        };
        ws.send(packet(client_packet::Message::ChallengeRequest(
            ChallengeRequestMessage {
                address: address.clone(),
            },
        )))
        .await
        .unwrap();
        let frame = ws.next().await.unwrap().unwrap().into_data();
        let Some(server_packet::Message::ChallengeResponse(response)) =
            ServerPacket::decode(frame).unwrap().message
        else {
            panic!("expected challenge")
        };
        old.release().await;
        let current = leases
            .try_acquire(super::CONNECTOR_ROLE_JOB)
            .await
            .unwrap()
            .unwrap();
        assert!(!state.restart.is_cancelled());
        assert!(matches!(
            state.lock_registration().await,
            Err(super::state::RegistrationError::StaleGeneration)
        ));
        let challenge = response.challenge_to_sign;
        let chain = serde_json::json!([
            {"type":"SIGNER","payload":address,"signature":""},
            {"type":"ECDSA_SIGNED_ENTITY","payload":challenge,
             "signature":signer.sign_message_sync(challenge.as_bytes()).unwrap().to_string()}
        ]);
        ws.send(packet(client_packet::Message::SignedChallenge(
            SignedChallengeMessage {
                auth_chain_json: chain.to_string(),
            },
        )))
        .await
        .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(reply, Message::Close(Some(frame)) if frame.code == CloseCode::Restart));
        assert!(!state.registry.has_any_peer(&address));
        task.abort();
        tokio::time::timeout(Duration::from_secs(5), async {
            while state.can_upgrade().await {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("probe must detect the superseded generation");
        assert!(!state.connector_ready().await);
        assert!(state.listener_ready());
        state.clone().close().await;
        assert!(role.lock().is_none());
        assert!(state.clone().open(current.fence().clone(), &cancel).await);
        // A fresh term ignores the stale generation even when no idle connection
        // is available. Neither probes nor pre-auth upgrades queue for a slot.
        let mut held = Vec::new();
        for _ in 0..4 {
            held.push(state.gatekeeper.pool.acquire().await.unwrap());
        }
        assert!(state.connector_ready().await);
        assert!(state.can_upgrade().await);
        drop(held);
        assert!(state.lock_registration().await.unwrap().is_some());
        state.clone().close().await;
        assert!(role.lock().is_none());
        current.release().await;
        jobs.shutdown(std::time::Duration::from_secs(1)).await;
    }

    /// A term's sockets hear its end, the next term waits for them, and the listener stays
    /// ready throughout: only a shutdown ends it.
    #[tokio::test]
    async fn a_term_ends_its_sockets_and_the_next_waits_for_them() {
        let bus = Arc::new(InProcessBus::new());
        let jobs = crate::jobs::Jobs::new();
        let state = super::test_support::state_on(Settings::for_tests(), bus, &jobs).await;
        state
            .started
            .store(true, std::sync::atomic::Ordering::Release);
        let socket = state.sockets.clone().acquire_owned().await.unwrap();
        let first_term = state.restart.cancelled();
        assert!(!state.restart.is_cancelled());

        let ending = state.clone();
        let ended = tokio::spawn(async move { super::end_term(&ending).await });
        first_term.await;
        assert!(state.restart.is_cancelled());
        assert!(state.listener_ready());
        let beginning = state.clone();
        let begun = tokio::spawn(async move { super::begin_term(&beginning).await });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(
            !ended.is_finished() && !begun.is_finished() && state.restart.is_cancelled(),
            "no term opens while a socket of the last one is left"
        );

        drop(socket);
        ended.await.unwrap();
        begun.await.unwrap();
        assert!(!state.restart.is_cancelled());
        let second_term = state.restart.cancelled();

        super::shutdown(&state).await;
        second_term.await;
        assert!(!state.listener_ready());
        super::begin_term(&state).await;
        assert!(state.restart.is_cancelled(), "no term opens after shutdown");
    }

    /// Shutdown cancels the term at once, then waits for every running handler and then every
    /// socket writer before it returns.
    #[tokio::test]
    async fn shutdown_waits_for_a_running_handler() {
        let bus = Arc::new(InProcessBus::new());
        let jobs = crate::jobs::Jobs::new();
        let state = super::test_support::state_on(Settings::for_tests(), bus.clone(), &jobs).await;
        let handler = state.handlers.clone().acquire_owned().await.unwrap();
        let writer = state.sockets.clone().acquire_owned().await.unwrap();
        let shutdown = super::shutdown(&state);
        tokio::pin!(shutdown);
        assert!(futures::poll!(&mut shutdown).is_pending());
        assert!(state.restart.is_cancelled());
        drop(handler);
        assert!(
            futures::poll!(&mut shutdown).is_pending(),
            "a socket writer is still running"
        );
        drop(writer);
        assert!(futures::poll!(&mut shutdown).is_ready());
        assert!(
            jobs.shutdown(std::time::Duration::from_secs(1))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn every_replica_serves_remote_pulse_statistics_without_local_sockets() {
        use crate::protocol::bus::statistics::{Member, SNAPSHOTS_SUBJECT, Snapshot, frames};
        let bus = Arc::new(InProcessBus::new());
        let jobs = crate::jobs::Jobs::new();
        let state = super::test_support::state_for_role(bus.clone(), false, &jobs).await;
        let mounts = mounts(
            state,
            false,
            Default::default(),
            Arc::new(crate::content::Denylist::default()),
        );
        for router in [&mounts.root, &mounts.stats, &mounts.connector] {
            let upgrade = Request::get("/ws")
                .header("upgrade", "websocket")
                .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
                .body(Body::empty())
                .unwrap();
            assert_eq!(
                router.clone().oneshot(upgrade).await.unwrap().status(),
                StatusCode::NOT_FOUND
            );
        }
        assert_eq!(
            status(&mounts.root, Method::GET, "/peers").await,
            StatusCode::SERVICE_UNAVAILABLE
        );
        let snapshot = Snapshot {
            members: vec![Member {
                wallet: "0x00000000000000000000000000000000000000cc".into(),
                realm: Some("main".into()),
                position: [17., 0., -1.],
                parcel: Some((1, -1)),
                updated_ms: 123,
            }],
            ..Default::default()
        };
        for frame in frames(&snapshot, uuid::Uuid::new_v4(), 1, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let response = mounts
            .root
            .oneshot(
                Request::builder()
                    .uri("/peers")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::OK,
            "statistics must be available on replicas"
        );
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            value["peers"][0]["address"],
            "0x00000000000000000000000000000000000000cc"
        );
        assert_eq!(value["peers"][0]["lastPing"], 123);
    }

    #[tokio::test]
    async fn connector_status_counts_authenticated_registrations_and_keeps_its_own_fallback() {
        use crate::protocol::bus::statistics::{SNAPSHOTS_SUBJECT, Snapshot, frames};
        let bus = Arc::new(InProcessBus::new());
        let state = super::test_support::state_over(Settings::for_tests(), bus.clone()).await;
        // The statistics routes answer 503 until the population view has a snapshot.
        for frame in frames(&Snapshot::default(), uuid::Uuid::nil(), 1, 200).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        let (old, _events, _) = state.registry.on_peer_connected("wallet", "session");
        let (_second, _events, _) = state.registry.on_peer_connected("wallet", "other");
        let (_replacement, _events, _) = state.registry.on_peer_connected("wallet", "session");
        state
            .registry
            .on_peer_disconnected("wallet", "session", old.id);
        let mounts = mounts(
            state,
            true,
            Default::default(),
            Arc::new(crate::content::Denylist::default()),
        );
        let response = mounts
            .connector
            .clone()
            .oneshot(Request::get("/status").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.headers()["access-control-allow-origin"], "*");
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["userCount"], 2);
        for path in ["/peers", "/health/ready", "/health/startup"] {
            let response = mounts
                .connector
                .clone()
                .oneshot(Request::get(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert_eq!(
                &axum::body::to_bytes(response.into_body(), 4096)
                    .await
                    .unwrap()[..],
                br#"{"error":"Not Found"}"#
            );
        }
        assert_eq!(
            status(&mounts.connector, Method::OPTIONS, "/health/live").await,
            StatusCode::OK
        );
        assert_eq!(
            status(&mounts.connector, Method::HEAD, "/status").await,
            StatusCode::NOT_FOUND
        );
        let response = mounts
            .stats
            .oneshot(Request::get("/status").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert!(value.get("userCount").is_none());
    }

    #[tokio::test]
    async fn running_outer_router_isolates_stats_and_connector_from_shared_normalization() {
        let state =
            super::test_support::state_over(Settings::for_tests(), Arc::new(InProcessBus::new()))
                .await;
        let mounts = mounts(
            state.clone(),
            true,
            Default::default(),
            Arc::new(crate::content::Denylist::default()),
        );
        let shared = Router::new()
            .route("/status", axum::routing::get(|| async { "shared-status" }))
            .route("/other", axum::routing::get(|| async { "shared-other" }));
        let app = crate::stats::http::mount_services(
            shared,
            mounts.statistics,
            mounts.stats,
            mounts.connector,
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        state
            .started
            .store(true, std::sync::atomic::Ordering::Release);
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        assert_eq!(
            client
                .get(format!("{base}/status"))
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "shared-status"
        );
        assert_eq!(
            client
                .get(format!("{base}/other///"))
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "shared-other"
        );
        let response = client
            .get(format!("{base}/archipelago-ea-stats/peers//"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);
        assert_eq!(response.text().await.unwrap(), "Not found");
        let response = client
            .get(format!("{base}/archipelago-ea-ws-connector/status/"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::NOT_FOUND);
        assert_eq!(response.text().await.unwrap(), r#"{"error":"Not Found"}"#);
        let response = client
            .request(
                reqwest::Method::OPTIONS,
                format!("{base}/archipelago-ea-stats/peers"),
            )
            .header("Origin", "https://example.invalid")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.headers()["access-control-allow-origin"],
            "https://example.invalid"
        );
        let response = client
            .get(format!("{base}/archipelago-ea-stats/health/ready"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.text().await.unwrap(),
            r#"{"details":{"server":{"status":"pass"}},"status":"pass"}"#
        );
        task.abort();
    }

    const PEER: &str = "0x000000000000000000000000000000000000000a";
    const ISLAND: &str = "I1";
    /// The island-token routes and the heartbeat write the connector used to serve over HTTP.
    const RETIRED_POSTS: [&str; 3] = ["/auth/challenge", "/auth/livekit-token", "/heartbeat"];

    /// The connector over an in-process link that knows one peer and one island, so a route
    /// that looks either up answers it instead of its own 404.
    async fn known_peer_and_island() -> AppState {
        use crate::protocol::bus::statistics::{Member, SNAPSHOTS_SUBJECT, Snapshot, frames};
        use prost::Message;
        let bus = Arc::new(InProcessBus::new());
        let state = super::test_support::state_over(Settings::for_tests(), bus.clone()).await;
        let snapshot = Snapshot {
            members: vec![Member {
                wallet: PEER.into(),
                realm: Some("main".into()),
                position: [0.; 3],
                parcel: Some((0, 0)),
                updated_ms: 123,
            }],
            islands: crate::protocol::archipelago::archipelago::IslandStatusMessage {
                data: vec![crate::protocol::archipelago::archipelago::IslandData {
                    id: ISLAND.into(),
                    peers: vec![PEER.into()],
                    max_peers: 0,
                    center: Some(crate::protocol::archipelago::Position {
                        x: 0.,
                        y: 0.,
                        z: 0.,
                    }),
                    radius: 1.,
                }],
            }
            .encode_to_vec(),
            ..Default::default()
        };
        for frame in frames(&snapshot, uuid::Uuid::new_v4(), 1, 65536).unwrap() {
            bus.inject(SNAPSHOTS_SUBJECT, &frame);
        }
        state
    }

    /// Every GET route that reads this process's sockets, at each of its prefixes.
    fn socket_gets() -> Vec<String> {
        let mut paths = vec!["/ws".to_owned()];
        for prefix in ["", "/comms", "/stats"] {
            for route in [
                "/parcels".to_owned(),
                "/peers".to_owned(),
                format!("/peers/{PEER}"),
                "/islands".to_owned(),
                format!("/islands/{ISLAND}"),
            ] {
                paths.push(format!("{prefix}{route}"));
            }
        }
        paths.push("/hot-scenes".to_owned());
        paths.push("/stats/health".to_owned());
        paths
    }

    async fn status(router: &Router, method: Method, path: &str) -> StatusCode {
        router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
    }

    /// The primary serves the connector's routes at both mounts: every route at the stats mount,
    /// and all but `/status` and `/ping` (the content server's at the root) at the root. `/ws`
    /// without upgrade headers uses the standalone Stats fallback at that mount.
    #[tokio::test]
    async fn the_primary_serves_every_connector_route() {
        let mounts = mounts(
            known_peer_and_island().await,
            true,
            Default::default(),
            Arc::new(crate::content::Denylist::default()),
        );
        for (mount, router) in [("root", &mounts.root), ("stats", &mounts.stats)] {
            assert_eq!(
                status(router, Method::GET, "/ws/v4").await,
                StatusCode::NOT_FOUND
            );
            let mut gets = socket_gets();
            gets.push("/core-status".to_owned());
            for path in &gets {
                let answer = status(router, Method::GET, path).await;
                if mount == "stats" && (path.starts_with("/stats/") || path == "/ws") {
                    assert_eq!(answer, StatusCode::NOT_FOUND, "{mount}: GET {path}");
                } else {
                    assert_ne!(answer, StatusCode::NOT_FOUND, "{mount}: GET {path}");
                }
            }
        }
        for path in ["/status", "/ping"] {
            assert_eq!(
                status(&mounts.stats, Method::GET, path).await,
                StatusCode::OK,
                "stats: GET {path}"
            );
            assert_eq!(
                status(&mounts.root, Method::GET, path).await,
                StatusCode::NOT_FOUND,
                "root: GET {path}"
            );
        }
    }

    /// The primary answers none of the retired POST routes, at either mount: no route matches,
    /// so the method does not matter and a GET is not found either.
    #[tokio::test]
    async fn the_retired_routes_are_gone() {
        let mounts = mounts(
            known_peer_and_island().await,
            true,
            Default::default(),
            Arc::new(crate::content::Denylist::default()),
        );
        for (mount, router) in [("root", &mounts.root), ("stats", &mounts.stats)] {
            for path in RETIRED_POSTS {
                for method in [Method::POST, Method::GET] {
                    assert_eq!(
                        status(router, method.clone(), path).await,
                        StatusCode::NOT_FOUND,
                        "{mount}: {method} {path}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn replicas_serve_statistics_but_never_sockets() {
        let mounts = mounts(
            known_peer_and_island().await,
            false,
            Default::default(),
            Arc::new(crate::content::Denylist::default()),
        );
        assert_eq!(
            status(&mounts.root, Method::GET, "/stats/health").await,
            StatusCode::OK
        );
        assert_eq!(
            status(&mounts.stats, Method::GET, "/stats/health").await,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            status(&mounts.stats, Method::GET, "/ws").await,
            StatusCode::NOT_FOUND
        );
        for path in ["/status", "/ping", "/core-status", "/peers", "/islands"] {
            assert_eq!(
                status(&mounts.stats, Method::GET, path).await,
                StatusCode::OK,
                "{path}"
            );
        }
    }
}

/// The lease of the connector role (`CONNECTOR_ROLE_LEASED`): its holder admits the connector
/// sockets and runs the island subscriber.
pub use crate::gatekeeper::CONNECTOR_ROLE_JOB;

/// How long a closing term or a shutdown waits for its sockets.
const SOCKET_DRAIN: std::time::Duration = std::time::Duration::from_secs(18);

/// Resolves once no socket handler or writer of an ended term is left.
async fn sockets_gone(state: &AppState) {
    let cap = state.settings.server.max_sockets;
    let _handlers = state.handlers.clone().acquire_many_owned(cap).await;
    let _writers = state.sockets.clone().acquire_many_owned(cap).await;
}

/// Starts a connector term: once the previous term's sockets are gone, upgrades are admitted.
/// Dropped before it resolves, it opens nothing.
pub async fn begin_term(state: &AppState) {
    sockets_gone(state).await;
    state.restart.open_term();
}

/// Ends the connector term: refuses upgrades, closes every socket with 1012 and waits for them,
/// up to the shutdown budget.
pub async fn end_term(state: &AppState) {
    state.restart.close_term();
    if tokio::time::timeout(SOCKET_DRAIN, sockets_gone(state))
        .await
        .is_err()
    {
        let remaining =
            state.settings.server.max_sockets as usize - state.handlers.available_permits();
        tracing::warn!(
            remaining,
            "sockets outlasted the end of the connector term; the next term waits for them"
        );
    }
}

#[async_trait::async_trait]
impl crate::gatekeeper::admission::cluster::ConnectorTerm for AppStateInner {
    fn listener_ready(&self) -> bool {
        AppStateInner::listener_ready(self)
    }

    async fn open(
        self: Arc<Self>,
        fence: crate::jobs::Fence,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> bool {
        sockets_gone(&self).await;
        let mut role = self
            .gatekeeper
            .connector_term
            .get()
            .expect("leased subscriber")
            .lock();
        self.restart.try_open_term(|| {
            if cancel.is_cancelled() {
                return false;
            }
            *role = Some(fence);
            true
        })
    }

    async fn close(self: Arc<Self>) {
        *self
            .gatekeeper
            .connector_term
            .get()
            .expect("leased subscriber")
            .lock() = None;
        end_term(&self).await;
    }
}

/// Stop admission and drain handlers, then writers.
/// Jobs and the shared broker must stay alive until this completes.
pub async fn shutdown(state: &AppState) {
    state.restart.cancel();
    let cap = state.settings.server.max_sockets;
    let drain = tokio::time::timeout(SOCKET_DRAIN, async {
        let _handlers = state.handlers.clone().acquire_many_owned(cap).await;
        let _writers = state.sockets.clone().acquire_many_owned(cap).await;
    });
    if drain.await.is_err() {
        let remaining = cap as usize - state.handlers.available_permits();
        tracing::warn!(remaining, "socket teardown exceeded shutdown budget");
    }
    // Non-candidates release diagnostics after socket drain. Candidates keep them
    // until job shutdown cancels `archipelago-feed`.
    state.diagnostic_subscriptions.lock().clear();
}
