//! Required checks govern traffic to this replica. Diagnostics report shared
//! dependency state without withdrawing every replica from service: the
//! database, the blob store's volume and the NATS link are shared by the
//! node's processes, so losing one would fail every replica at once.
//! A guarded storage failure withdraws full readiness. Only a replica that
//! has already passed readiness can advertise file-independent traffic.
//! Socket upgrades do not use blobs, and that replica can still own the
//! connector lease. Keep the connector route available until withdrawal.
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::future::{Future, ready};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::http::{StatusCode, header};
use axum::{Json, Router};
use futures::future::{BoxFuture, join_all};
use serde::Serialize;

use super::routes::Routes;
use crate::shared::{cache::TtlMap, health::database_ready, routing::get};
use crate::{config::Config, land_authz, shop};

const CHECK_TIMEOUT: Duration = Duration::from_secs(2);
const SNAPSHOT_TTL: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Pass,
    Fail,
}

#[derive(Clone, Serialize)]
struct CheckResult {
    status: Status,
    required: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    status: Status,
    details: BTreeMap<&'static str, CheckResult>,
    /// The API process count this process divides its in-memory limits by
    /// (`FLEET_API_PROCESSES`). It differs from the processes that run when
    /// the setting was not changed with the replica count.
    api_processes: u32,
}

type Check = Box<dyn Fn() -> BoxFuture<'static, bool> + Send + Sync>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CheckMode {
    Required,
    ApiRequired,
    Diagnostic,
}

use CheckMode::{ApiRequired, Diagnostic, Required};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Probe {
    Snapshot,
    Api,
    Connector,
}

impl Probe {
    fn includes(self, mode: CheckMode) -> bool {
        match mode {
            Required => true,
            ApiRequired => self != Self::Connector,
            Diagnostic => self == Self::Snapshot,
        }
    }
}

#[derive(Default)]
struct Checks(BTreeMap<&'static str, (CheckMode, Check)>);

impl Checks {
    fn register<F, Fut>(&mut self, name: &'static str, mode: CheckMode, check: F)
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        let check: Check = Box::new(move || Box::pin(check()));
        assert!(
            self.0.insert(name, (mode, check)).is_none(),
            "duplicate readiness check {name}"
        );
    }

    async fn report(&self, probe: Probe) -> Report {
        let details: BTreeMap<_, _> = join_all(
            self.0
                .iter()
                .filter(|(_, (mode, _))| probe.includes(*mode))
                .map(|(&name, (mode, check))| async move {
                    let passed = tokio::time::timeout(CHECK_TIMEOUT, check())
                        .await
                        .unwrap_or(false);
                    (
                        name,
                        CheckResult {
                            required: *mode != Diagnostic,
                            status: if passed { Status::Pass } else { Status::Fail },
                        },
                    )
                }),
        )
        .await
        .into_iter()
        .collect();
        let status = if details
            .values()
            .all(|result| !result.required || result.status == Status::Pass)
        {
            Status::Pass
        } else {
            Status::Fail
        };
        Report {
            status,
            details,
            api_processes: crate::shared::fleet_share::api_processes(),
        }
    }

    async fn storage_pass(&self) -> bool {
        match self.0.get("storage") {
            Some((_, check)) => tokio::time::timeout(CHECK_TIMEOUT, check())
                .await
                .unwrap_or(false),
            None => false,
        }
    }

    fn router<F: Future<Output = bool> + Send + 'static>(
        self,
        listener: impl Fn() -> bool + Clone + Send + Sync + 'static,
        connector: impl Fn() -> F + Clone + Send + Sync + 'static,
    ) -> Router {
        let checks = Arc::new(self);
        // All callers share the same bounded fetch, including during database outages.
        let snapshots = Arc::new(TtlMap::new(SNAPSHOT_TTL));
        let admitted = Arc::new(AtomicBool::new(false));
        let storage = checks.clone();
        let mut app = Router::new().route(
            "/health/live",
            get(|| async { ([(header::CACHE_CONTROL, "no-store")], "alive") }),
        );
        // The required server check reads listener readiness. Recheck it
        // after asynchronous work so withdrawal takes effect immediately.
        for (path, probe) in [
            ("/health/ready", Probe::Api),
            ("/health/connector", Probe::Connector),
        ] {
            let checks = checks.clone();
            let connector = connector.clone();
            let listener = listener.clone();
            let admitted = admitted.clone();
            app = app.route(
                path,
                get(move || {
                    let checks = checks.clone();
                    let connector = connector.clone();
                    let listener = listener.clone();
                    let admitted = admitted.clone();
                    async move {
                        let report = checks.report(probe).await;
                        let serving = (probe != Probe::Connector
                            || (report.status == Status::Pass && connector().await))
                            && listener();
                        let ok = report.status == Status::Pass && serving;
                        // Keep the HTTP status strict for Kubernetes and older
                        // gateways. No extra poll or inferred grace on a timeout.
                        if probe == Probe::Api && ok {
                            admitted.store(true, Ordering::Release);
                        }
                        let independent = probe == Probe::Api
                            && serving
                            && admitted.load(Ordering::Acquire)
                            && report.details.iter().all(|(&name, check)| {
                                name == "storage" || check.status == Status::Pass
                            });
                        let status = if ok {
                            StatusCode::OK
                        } else {
                            StatusCode::SERVICE_UNAVAILABLE
                        };
                        (
                            status,
                            [
                                (header::CACHE_CONTROL, "no-store"),
                                (
                                    header::HeaderName::from_static("x-catalyst-core-ready"),
                                    if independent { "1" } else { "0" },
                                ),
                            ],
                        )
                    }
                }),
            );
        }
        // The rollout gate and diagnostics share one bounded fetch. A failed
        // dependency stalls a new pod without evicting all serving replicas.
        let snapshot = move || {
            let checks = checks.clone();
            let snapshots = snapshots.clone();
            let listener = listener.clone();
            async move {
                let Ok(mut report) = snapshots
                    .get_or_fetch((), || async {
                        Ok::<_, Infallible>(checks.report(Probe::Snapshot).await)
                    })
                    .await;
                // A diagnostic snapshot may predate a guarded failure. The
                // required storage check reads memory and never starts I/O.
                if let Some(storage) = report.details.get_mut("storage")
                    && storage.required
                    && storage.status == Status::Pass
                    && !checks.storage_pass().await
                {
                    storage.status = Status::Fail;
                    report.status = Status::Fail;
                }
                // A cached pass must never outlive the listener.
                if !listener() {
                    report.status = Status::Fail;
                    report.details.insert(
                        "server",
                        CheckResult {
                            required: true,
                            status: Status::Fail,
                        },
                    );
                }
                report
            }
        };
        let diagnostic = snapshot.clone();
        app = app.route(
            "/health/storage",
            get(move || {
                let checks = storage.clone();
                let snapshot = diagnostic.clone();
                async move {
                    let ok = if matches!(checks.0.get("storage"), Some((Diagnostic, _))) {
                        // Share the bounded listing with /health and concurrent diagnostics.
                        snapshot()
                            .await
                            .details
                            .get("storage")
                            .is_some_and(|s| s.status == Status::Pass)
                    } else {
                        // Guarded storage always reads the current in-memory verdict.
                        checks.storage_pass().await
                    };
                    let status = if ok {
                        StatusCode::OK
                    } else {
                        StatusCode::SERVICE_UNAVAILABLE
                    };
                    (status, [(header::CACHE_CONTROL, "no-store")])
                }
            }),
        );
        let rollout = snapshot.clone();
        app.route(
            "/health/rollout",
            get(move || {
                let report = rollout();
                async move {
                    let report = report.await;
                    let dependencies = report.details.iter().all(|(&name, check)| {
                        !matches!(name, "postgres" | "nats") || check.status == Status::Pass
                    });
                    let code = if dependencies && report.status == Status::Pass {
                        StatusCode::OK
                    } else {
                        StatusCode::SERVICE_UNAVAILABLE
                    };
                    (code, [(header::CACHE_CONTROL, "no-store")])
                }
            }),
        )
        .route(
            "/health",
            get(move || {
                let report = snapshot();
                async move {
                    let report = report.await;
                    let code = match report.status {
                        Status::Pass => StatusCode::OK,
                        Status::Fail => StatusCode::SERVICE_UNAVAILABLE,
                    };
                    (code, [(header::CACHE_CONTROL, "no-store")], Json(report))
                }
            }),
        )
    }
}

/// Whether every tree of the blob store is a directory this process can list now. A volume
/// that is no longer mounted leaves no such directory, and one that stopped answering never
/// returns: the check's deadline then fails it, and no further probe starts while that one
/// still holds its thread.
async fn store_ready(trees: Arc<[PathBuf]>, probing: Arc<AtomicBool>) -> bool {
    if probing.swap(true, Ordering::AcqRel) {
        return false;
    }
    tokio::task::spawn_blocking(move || {
        let listed = trees.iter().all(|tree| std::fs::read_dir(tree).is_ok());
        probing.store(false, Ordering::Release);
        listed
    })
    .await
    .unwrap_or(false)
}

/// The trees the storage check lists: the content tree, and the item-files and report-evidence
/// trees when this process binds them.
fn store_trees(storage: &crate::storage::Storage) -> Arc<[PathBuf]> {
    std::iter::once(storage.root())
        .chain(storage.item_files().map(|items| items.root()))
        .chain(storage.report_evidence().map(|evidence| evidence.root()))
        .map(PathBuf::from)
        .collect()
}

fn map_is_configured(land: &land_authz::Settings, market: &shop::market::Settings) -> bool {
    land.network == land_authz::NETWORK_MAINNET
        && land.is_configured()
        && market.market.indexes.nft_enabled
        && (market.data_writes_enabled || market.trades_sync_upstream_url.is_some())
}

async fn content_ready(sync: Arc<crate::content::SyncStatus>) -> bool {
    sync.refresh().await;
    sync.is_ready()
}

pub(super) fn router(config: &Config, routes: &Routes<'_>) -> Router {
    let mut checks = Checks::default();
    let pool = routes.content.pool.clone();
    checks.register("postgres", Diagnostic, move || {
        let pool = pool.clone();
        async move { database_ready(&pool).await }
    });
    if config.node.storage.requires_availability(config.node.fleet) {
        let storage = routes.content.storage.clone();
        storage.monitor_availability();
        checks.register("storage", ApiRequired, move || {
            ready(storage.storage_ready())
        });
    } else {
        let trees = store_trees(&routes.content.storage);
        let probing = Arc::new(AtomicBool::new(false));
        checks.register("storage", Diagnostic, move || {
            store_ready(trees.clone(), probing.clone())
        });
    }
    // Without a broker (`SERVE_STANDALONE`) there is no link to report.
    let bus = routes.gatekeeper.bus.clone();
    if bus.is_enabled() {
        checks.register("nats", Diagnostic, move || ready(bus.is_connected()));
    }
    let listener = routes.archipelago_state.clone();
    checks.register("server", Required, move || ready(listener.listener_ready()));
    let rpc = routes.social.rpc.clone();
    checks.register("social-rpc", Required, move || {
        ready(rpc.initial_fanout_ready())
    });
    if !config.node.serve_unsynced {
        // Sync state can describe another replica, including during a lease handoff.
        let sync = routes.content.sync.clone();
        checks.register("content", Diagnostic, move || content_ready(sync.clone()));
    }
    if let Some(about_comms) = routes.content.about_comms().cloned() {
        checks.register("comms", Diagnostic, move || {
            ready(about_comms.probe().healthy)
        });
    }
    if map_is_configured(&routes.land.settings, &routes.market.settings) {
        let api = routes.explorer_api.clone();
        checks.register("map", Required, move || ready(api.map.is_ready()));
    }
    let listener = routes.archipelago_state.clone();
    let connector = listener.clone();
    let candidate = config.node.connector_primary();
    let router = checks.router(
        move || listener.listener_ready(),
        move || {
            let connector = connector.clone();
            async move { candidate && connector.connector_ready().await }
        },
    );
    // Reuse the revision published by /content/status without another poll per pod.
    let Some(revision) = config
        .commit_hash()
        .filter(|hash| hash.len() == 40 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        return router;
    };
    let revision = axum::http::HeaderValue::from_str(&revision).expect("hex is a header value");
    router.layer(axum::middleware::map_response(
        move |mut response: axum::response::Response| {
            response
                .headers_mut()
                .insert("x-catalyst-revision", revision.clone());
            std::future::ready(response)
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use serde_json::{Value, json};
    use std::sync::atomic::AtomicUsize;
    use tower::ServiceExt;

    #[tokio::test]
    async fn the_content_diagnostic_reads_the_leader_on_a_cold_replica() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let leader = crate::content::SyncStatus::default();
        leader.set_state(crate::content::SyncState::Syncing);
        crate::content::sync::status_mirror::publish(&pool, &leader, "leader")
            .await
            .unwrap();
        let replica = Arc::new(crate::content::SyncStatus::default());
        replica.attach_fleet(pool);
        assert!(!replica.is_ready());
        assert!(content_ready(replica).await);
    }

    #[test]
    fn node_readiness_requires_a_map_only_with_all_its_sources() {
        let mut land =
            land_authz::Settings::for_network("MAINNET", Some("https://rpc.example".into()))
                .unwrap();
        let mut market = shop::market::Settings::for_tests();
        land.index_enabled = true;
        market.market.indexes.nft_enabled = true;
        market.data_writes_enabled = false;
        market.trades_sync_upstream_url = None;
        assert!(!map_is_configured(&land, &market));
        market.data_writes_enabled = true;
        assert!(map_is_configured(&land, &market));
        market.data_writes_enabled = false;
        market.trades_sync_upstream_url = Some("https://market.example".into());
        assert!(map_is_configured(&land, &market));
        land.network = land_authz::NETWORK_SEPOLIA.into();
        assert!(!map_is_configured(&land, &market));
    }

    async fn status(app: &Router, path: &str) -> StatusCode {
        let response = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        response.status()
    }

    #[tokio::test]
    async fn overlapping_storage_diagnostics_share_the_health_listing() {
        let calls = Arc::new(AtomicUsize::new(0));
        let mut checks = Checks::default();
        checks.register("storage", Diagnostic, {
            let calls = calls.clone();
            move || {
                let first = calls.fetch_add(1, Ordering::SeqCst) == 0;
                async move {
                    tokio::task::yield_now().await;
                    first
                }
            }
        });
        let app = checks.router(|| true, || ready(false));
        let codes = tokio::join!(
            status(&app, "/health"),
            status(&app, "/health/storage"),
            status(&app, "/health/storage")
        );
        assert_eq!(codes, (StatusCode::OK, StatusCode::OK, StatusCode::OK));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn only_a_storage_outage_after_admission_permits_independent_requests() {
        let healthy = Arc::new(AtomicBool::new(false));
        let listener = Arc::new(AtomicBool::new(true));
        let rpc = Arc::new(AtomicBool::new(true));
        let mut checks = Checks::default();
        for (name, mode, signal) in [
            ("storage", ApiRequired, healthy.clone()),
            ("social-rpc", Required, rpc.clone()),
        ] {
            checks.register(name, mode, move || ready(signal.load(Ordering::Acquire)));
        }
        let app = checks.router(
            {
                let listener = listener.clone();
                move || listener.load(Ordering::Acquire)
            },
            || ready(true),
        );
        let probe = || {
            app.clone()
                .oneshot(Request::get("/health/ready").body(Body::empty()).unwrap())
        };
        let cold = probe().await.unwrap();
        assert_eq!(cold.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(cold.headers()["x-catalyst-core-ready"], "0");
        healthy.store(true, Ordering::Release);
        assert_eq!(probe().await.unwrap().status(), StatusCode::OK);
        assert_eq!(status(&app, "/health/storage").await, StatusCode::OK);
        assert_eq!(status(&app, "/health/rollout").await, StatusCode::OK);
        healthy.store(false, Ordering::Release);
        let degraded = probe().await.unwrap();
        assert_eq!(degraded.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(degraded.headers()["x-catalyst-core-ready"], "1");
        for path in ["/health/rollout", "/health/storage"] {
            assert_eq!(status(&app, path).await, StatusCode::SERVICE_UNAVAILABLE);
        }
        assert_eq!(status(&app, "/health/connector").await, StatusCode::OK);
        rpc.store(false, Ordering::Release);
        assert_eq!(
            probe().await.unwrap().headers()["x-catalyst-core-ready"],
            "0"
        );
        rpc.store(true, Ordering::Release);
        listener.store(false, Ordering::Release);
        assert_eq!(
            probe().await.unwrap().headers()["x-catalyst-core-ready"],
            "0"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn rollover_probes_bypass_stale_snapshots_and_shared_diagnostics() {
        let started = Arc::new(AtomicBool::new(true));
        let term = Arc::new(AtomicBool::new(false));
        let mut checks = Checks::default();
        checks.register("server", Required, || ready(true));
        checks.register("nats", Diagnostic, std::future::pending);
        let app = checks.router(
            {
                let started = started.clone();
                move || started.load(Ordering::Acquire)
            },
            {
                let term = term.clone();
                move || ready(term.load(Ordering::Acquire))
            },
        );
        let before = tokio::time::Instant::now();
        assert_eq!(status(&app, "/health/ready").await, StatusCode::OK);
        assert_eq!(
            status(&app, "/health/connector").await,
            StatusCode::SERVICE_UNAVAILABLE
        );
        term.store(true, Ordering::Release);
        assert_eq!(status(&app, "/health/connector").await, StatusCode::OK);
        assert_eq!(before.elapsed(), Duration::ZERO);

        assert_eq!(probe(&app).await.0, StatusCode::OK);
        started.store(false, Ordering::Release);
        let (code, body) = probe(&app).await;
        assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["details"]["server"]["status"], "fail");
        for path in ["/health/ready", "/health/connector"] {
            assert_eq!(status(&app, path).await, StatusCode::SERVICE_UNAVAILABLE);
        }
        assert_eq!(status(&app, "/health/live").await, StatusCode::OK);
    }

    #[tokio::test(start_paused = true)]
    async fn rollout_requires_dependencies_but_neither_sync_nor_connector_ownership() {
        for dependency in ["postgres", "nats"] {
            let mut checks = Checks::default();
            let healthy = Arc::new(AtomicBool::new(false));
            let connected = healthy.clone();
            checks.register(dependency, Diagnostic, move || {
                ready(connected.load(Ordering::Acquire))
            });
            checks.register("content", Diagnostic, || ready(false));
            let started = Arc::new(AtomicBool::new(true));
            let listening = started.clone();
            let app = checks.router(move || listening.load(Ordering::Acquire), || ready(false));
            assert_eq!(status(&app, "/health/ready").await, StatusCode::OK);
            assert_eq!(status(&app, "/health").await, StatusCode::OK);
            assert_eq!(
                status(&app, "/health/rollout").await,
                StatusCode::SERVICE_UNAVAILABLE
            );
            healthy.store(true, Ordering::Release);
            tokio::time::advance(SNAPSHOT_TTL + Duration::from_millis(1)).await;
            assert_eq!(status(&app, "/health/rollout").await, StatusCode::OK);
            started.store(false, Ordering::Release);
            assert_eq!(
                status(&app, "/health/rollout").await,
                StatusCode::SERVICE_UNAVAILABLE
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn connector_skips_a_blocked_api_check_without_waiting_for_its_timeout() {
        let mut checks = Checks::default();
        checks.register("server", Required, || ready(true));
        checks.register("storage", ApiRequired, std::future::pending);
        let app = checks.router(|| true, || ready(true));
        let before = tokio::time::Instant::now();
        assert_eq!(status(&app, "/health/connector").await, StatusCode::OK);
        assert_eq!(before.elapsed(), Duration::ZERO);
        assert_eq!(
            status(&app, "/health/ready").await,
            StatusCode::SERVICE_UNAVAILABLE
        );
        let (code, body) = probe(&app).await;
        assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            body["details"]["storage"],
            json!({"status": "fail", "required": true})
        );
    }

    #[tokio::test]
    async fn both_traffic_probes_require_initial_fanout() {
        let mut checks = Checks::default();
        checks.register("social-rpc", Required, || ready(false));
        let app = checks.router(|| true, || ready(true));
        for path in ["/health/ready", "/health/connector"] {
            assert_eq!(status(&app, path).await, StatusCode::SERVICE_UNAVAILABLE);
        }
    }

    async fn probe(app: &Router) -> (StatusCode, Value) {
        let response = app
            .clone()
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let status = response.status();
        let body = to_bytes(response.into_body(), 4096).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    #[tokio::test(start_paused = true)]
    async fn node_readiness_aggregates_checks_and_recovers_after_a_shared_snapshot() {
        let calls = Arc::new(AtomicUsize::new(0));
        let available = Arc::new(AtomicBool::new(false));
        let mut checks = Checks::default();
        checks.register("server", Required, || ready(true));
        checks.register("reader", Required, {
            let calls = calls.clone();
            let available = available.clone();
            move || {
                calls.fetch_add(1, Ordering::SeqCst);
                let ready = available.load(Ordering::SeqCst);
                async move {
                    tokio::task::yield_now().await;
                    ready
                }
            }
        });
        let app = checks.router(|| true, || ready(false));
        let (first, second) = tokio::join!(probe(&app), probe(&app));
        assert_eq!(first, second);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            first,
            (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({
                    "status": "fail",
                    "apiProcesses": 1,
                    "details": {
                        "reader": {"required": true, "status": "fail"},
                        "server": {"required": true, "status": "pass"}
                    }
                })
            )
        );
        available.store(true, Ordering::SeqCst);
        tokio::time::advance(SNAPSHOT_TTL).await;
        assert_eq!(
            probe(&app).await,
            (
                StatusCode::OK,
                json!({
                    "status": "pass",
                    "apiProcesses": 1,
                    "details": {
                        "reader": {"required": true, "status": "pass"},
                        "server": {"required": true, "status": "pass"}
                    }
                })
            )
        );
    }

    /// A bound report-evidence tree is listed with the others, and its loss fails the check.
    #[tokio::test]
    async fn the_store_check_lists_the_report_evidence_tree_when_bound() {
        let root = std::env::temp_dir().join(format!("catalyst-health-{}", uuid::Uuid::new_v4()));
        let evidence = root.join("evidence");
        let layout = crate::storage::StorageLayout::legacy(&root.join("node"))
            .with_report_evidence(Some(crate::storage::TreeBinding::any(evidence.clone())));
        let storage = crate::storage::Storage::from_layout(layout).await.unwrap();
        let trees = store_trees(&storage);
        assert!(
            trees.iter().any(|tree| tree.starts_with(&evidence)),
            "{trees:?}"
        );
        let probing = Arc::new(AtomicBool::new(false));
        assert!(store_ready(trees.clone(), probing.clone()).await);
        std::fs::remove_dir_all(&evidence).unwrap();
        assert!(!store_ready(trees, probing).await);

        let unbound = crate::storage::Storage::from_layout(crate::storage::StorageLayout::legacy(
            &root.join("other"),
        ))
        .await
        .unwrap();
        assert_eq!(store_trees(&unbound).len(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn the_store_check_fails_when_a_tree_is_gone_or_a_probe_is_still_out() {
        let root = std::env::temp_dir().join(format!("catalyst-health-{}", uuid::Uuid::new_v4()));
        let trees: Arc<[PathBuf]> = [root.join("contents"), root.join("item-files")].into();
        for tree in trees.iter() {
            std::fs::create_dir_all(tree).unwrap();
        }
        let probing = Arc::new(AtomicBool::new(false));
        assert!(store_ready(trees.clone(), probing.clone()).await);
        assert!(
            !probing.load(Ordering::Acquire),
            "a finished probe frees its slot"
        );

        // A probe that has not returned (a volume that stopped answering) holds the slot.
        probing.store(true, Ordering::Release);
        assert!(!store_ready(trees.clone(), probing.clone()).await);
        probing.store(false, Ordering::Release);

        std::fs::remove_dir_all(root.join("item-files")).unwrap();
        assert!(!store_ready(trees.clone(), probing.clone()).await);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn node_readiness_stays_ready_when_diagnostics_time_out_together() {
        let mut checks = Checks::default();
        checks.register("first", Diagnostic, std::future::pending);
        checks.register("second", Diagnostic, std::future::pending);
        checks.register("server", Required, || ready(true));
        let started = tokio::time::Instant::now();
        let (status, body) = probe(&checks.router(|| true, || ready(false))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["status"], "pass");
        assert_eq!(
            body["details"],
            json!({
                "first": {"required": false, "status": "fail"},
                "second": {"required": false, "status": "fail"},
                "server": {"required": true, "status": "pass"}
            })
        );
        assert_eq!(started.elapsed(), CHECK_TIMEOUT);
    }
}
