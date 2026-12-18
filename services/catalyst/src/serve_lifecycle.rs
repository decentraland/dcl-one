//! Root HTTP server lifecycle.
use crate::{comms, jobs};
use anyhow::Context;
use std::{sync::Arc, time::Duration};

/// How long the workers get to stop (flush, persist cursors) before they are aborted.
const JOBS_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) fn register_metrics() {
    comms::gatekeeper::admission::cluster::metrics::register_series();
    crate::worlds::core::metrics::register_series();
    // Every process starts bootstrapping, as the legacy content server reported from its start;
    // the sync leader or the status mirror moves the state on.
    crate::content::sync::metrics::sync_state(&crate::content::SyncState::Bootstrapping);
}

fn warn_retired_metrics_settings() {
    let mut configured = Vec::new();
    for name in [
        "WKC_METRICS_PUBLIC_PATH",
        "WKC_METRICS_BEARER_TOKEN",
        "WKC_METRICS_COLLECT_DEFAULT",
        "WKC_METRICS_RESET_AT_NIGHT",
        "CAMERA_REEL_METRICS_BEARER_TOKEN",
    ] {
        for key in [name.to_owned(), format!("{name}_FILE")] {
            if std::env::var_os(&key).is_some() {
                configured.push(key);
            }
        }
    }
    if !configured.is_empty() {
        tracing::warn!(
            settings = %configured.join(", "),
            "remove these retired metrics settings and scrape /metrics at the address configured by SERVE_METRICS_BIND"
        );
    }
}

#[derive(Default)]
pub(super) struct ServeSamples {
    pub(super) comms: std::sync::OnceLock<comms::metrics::ServeSample>,
    pub(super) social: std::sync::OnceLock<Box<dyn Fn() + Send + Sync>>,
}

pub(super) fn install_metrics(
    raw: &str,
    sync: Arc<crate::content::SyncStatus>,
) -> anyhow::Result<Arc<ServeSamples>> {
    warn_retired_metrics_settings();
    let bind = comms::metrics::serve_metrics_bind(raw)?;
    let registry = registry()?;
    let samples = Arc::new(ServeSamples::default());
    let reader = samples.clone();
    registry.listen_with_scrape_hook(
        dcl_metrics::PrometheusBuilder::new(),
        bind,
        axum::Router::new().route("/health", axum::routing::any(|| async { "OK" })),
        move || {
            let sync = sync.clone();
            let reader = reader.clone();
            async move {
                if let Some(report) = reader.social.get() {
                    report();
                }
                if let Some(sample) = reader.comms.get() {
                    tokio::join!(sync.refresh(), sample.refresh());
                } else {
                    sync.refresh().await;
                }
            }
        },
    )?;
    register_metrics();
    tracing::info!(%bind, "serve /metrics listening");
    Ok(samples)
}

fn registry() -> anyhow::Result<dcl_metrics::Registry> {
    dcl_metrics::Registry::new(&[
        jobs::FAMILIES,
        crate::abgen::FAMILIES,
        crate::presence::collector::FAMILIES,
        crate::shared::fleet_limit::FAMILIES,
        crate::storage::FAMILIES,
        crate::worlds::core::metrics::FAMILIES,
        crate::social::rpc::FAMILIES,
        crate::social::SERVICE_FAMILIES,
        crate::comms::metrics::FAMILIES,
        crate::content::metrics::FAMILIES,
        crate::content::series::FAMILIES,
        crate::content::sync::metrics::FAMILIES,
        comms::archipelago::metrics::FAMILIES,
        crate::chain_index::portal::FAMILIES,
        crate::chain_index::rpc::FAMILIES,
        crate::explore::api::auth_api::FAMILIES,
        crate::explore::api::map::FAMILIES,
        crate::explore::api::map::TILE_FAMILIES,
        crate::explore::api::registry::FAMILIES,
        crate::explore::api::auth_api::SOCKET_FAMILIES,
        crate::shop::market::profiles::FAMILIES,
        crate::shop::market::search::FAMILIES,
        crate::shop::market::lambdas_metrics::FAMILIES,
        crate::shop::market::notice_cursor::FAMILIES,
        crate::shop::credits::metrics::FAMILIES,
        crate::shop::evm::metrics::FAMILIES,
        crate::shop::coupons::sync::FAMILIES,
        crate::shop::market::bids::FAMILIES,
        crate::shop::market::activity::FAMILIES,
        crate::shop::market::orders::FAMILIES,
        crate::shop::market::sale_fold::FAMILIES,
        crate::shop::market::nft_reads::FAMILIES,
        crate::db::read_scope::FAMILIES,
        crate::shop::market::land_listing::FAMILIES,
        crate::shop::market::item_offer::READ_FAMILIES,
        crate::chain_index::graph::FAMILIES,
    ])
}

/// Installs the shutdown signal handlers now and returns the wait for one of
/// them. Call it before logging that the process is ready, so a signal sent
/// in reply to that line finds its handler.
pub(crate) fn shutdown_signal() -> impl std::future::Future<Output = ()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut interrupt = signal(SignalKind::interrupt()).expect("installing the SIGINT handler");
        let mut term = signal(SignalKind::terminate()).expect("installing the SIGTERM handler");
        async move {
            tokio::select! {
                _ = interrupt.recv() => tracing::info!("SIGINT received"),
                _ = term.recv() => tracing::info!("SIGTERM received"),
            }
        }
    }
    #[cfg(not(unix))]
    async {
        let _ = tokio::signal::ctrl_c().await;
        tracing::info!("shutdown signal received");
    }
}

// Axum polls this alongside the listener. A slow catalog cannot delay readiness or shutdown.
async fn wait_for_shutdown(
    shutdown: impl Future<Output = ()>,
    check: impl Future<Output = Result<Vec<String>, sqlx::Error>>,
) {
    tokio::pin!(shutdown);
    tokio::select! {
        biased;
        _ = &mut shutdown => return,
        result = tokio::time::timeout(Duration::from_secs(5), check) => match result {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => tracing::warn!(%error, "badge catalog check failed"),
            Err(_) => tracing::warn!("badge catalog check timed out"),
        }
    }
    shutdown.await;
}

fn drain_delay(raw: Option<&str>) -> anyhow::Result<Duration> {
    let millis = raw
        .unwrap_or("0")
        .parse::<u64>()
        .context("SERVE_DRAIN_DELAY_MS must be an integer number of milliseconds")?;
    anyhow::ensure!(
        millis <= 300_000,
        "SERVE_DRAIN_DELAY_MS exceeds five minutes"
    );
    Ok(Duration::from_millis(millis))
}

pub(super) async fn run_http(
    addr: String,
    app: axum::Router,
    connector_lifecycle: comms::archipelago::AppState,
    jobs: &Arc<jobs::Jobs>,
    catalog: crate::social::badges::SharedState,
) -> anyhow::Result<()> {
    let delay = drain_delay(
        std::env::var_os("SERVE_DRAIN_DELAY_MS")
            .as_deref()
            .map(|value| value.to_str().context("SERVE_DRAIN_DELAY_MS must be UTF-8"))
            .transpose()?,
    )?;
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .with_context(|| format!("binding {addr} (HTTP_SERVER_HOST + HTTP_SERVER_PORT)"))?;
    connector_lifecycle
        .started
        .store(true, std::sync::atomic::Ordering::Release);
    let shutdown = shutdown_signal();
    tracing::info!(%addr, "catalyst listening");
    let shutdown_jobs = jobs.clone();
    let app = app.layer(axum::middleware::from_fn(
        comms::archipelago::ws::raw_transport::connection_info,
    ));
    axum::serve(
        comms::archipelago::ws::raw_transport::Listener(listener),
        axum::ServiceExt::<axum::extract::Request>::into_make_service_with_connect_info::<
            comms::archipelago::ws::raw_transport::Connection,
        >(app),
    )
    .with_graceful_shutdown(async move {
        wait_for_shutdown(shutdown, catalog.badges.warn_ahead_of_code()).await;
        // Withdraw from discovery while continuing to serve requests from
        // gateways whose membership has not converged yet.
        connector_lifecycle
            .started
            .store(false, std::sync::atomic::Ordering::Release);
        if !delay.is_zero() {
            tracing::info!(?delay, "readiness withdrawn; waiting for traffic to move");
            tokio::time::sleep(delay).await;
        }
        comms::archipelago::shutdown(&connector_lifecycle).await;
        let (aborted, credits) = tokio::join!(
            shutdown_jobs.shutdown(JOBS_SHUTDOWN_TIMEOUT),
            tokio::time::timeout(JOBS_SHUTDOWN_TIMEOUT, connector_lifecycle.logins.shutdown()),
        );
        if credits.is_err() {
            tracing::warn!("login credits exceeded the shutdown budget");
        }
        if !aborted.is_empty() {
            tracing::warn!(?aborted, "jobs aborted at shutdown");
        }
        tracing::info!("workers stopped; closing the listener");
    })
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[tokio::test(start_paused = true)]
    async fn catalog_timeout_cancels_the_read_and_keeps_serving() {
        let (signal, stopped) = tokio::sync::oneshot::channel();
        let (guard, dropped) = tokio::sync::oneshot::channel::<()>();
        let wait = tokio::spawn(super::wait_for_shutdown(
            async { stopped.await.unwrap() },
            async move {
                let _guard = guard;
                std::future::pending().await
            },
        ));
        assert!(dropped.await.is_err());
        assert!(!wait.is_finished());
        signal.send(()).unwrap();
        wait.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_preempts_the_catalog_read() {
        let start = tokio::time::Instant::now();
        super::wait_for_shutdown(async {}, std::future::pending()).await;
        assert_eq!(start.elapsed(), std::time::Duration::ZERO);
    }

    #[tokio::test]
    async fn catalog_result_never_triggers_shutdown() {
        for result in [Ok(vec!["unknown".to_owned()]), Err(sqlx::Error::PoolClosed)] {
            let (signal, stopped) = tokio::sync::oneshot::channel();
            let (done, checked) = tokio::sync::oneshot::channel();
            let wait = tokio::spawn(super::wait_for_shutdown(
                async { stopped.await.unwrap() },
                async move {
                    done.send(()).unwrap();
                    result
                },
            ));
            checked.await.unwrap();
            assert!(!wait.is_finished());
            signal.send(()).unwrap();
            wait.await.unwrap();
        }
    }

    #[test]
    fn withdrawal_is_opt_in_and_bounded() {
        use super::{Duration, drain_delay};
        assert_eq!(drain_delay(None).unwrap(), Duration::ZERO);
        assert_eq!(drain_delay(Some("15000")).unwrap(), Duration::from_secs(15));
        for invalid in ["300001", "-1", "10s", ""] {
            assert!(drain_delay(Some(invalid)).is_err());
        }
    }

    #[test]
    fn all_serve_metric_declarations_can_share_one_recorder() {
        super::registry().unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_serve_registry_renders_the_subgraph_series() {
        crate::index::tests::assert_registry_renders_subgraph_series(super::registry().unwrap())
            .await;
    }

    /// The serve registry exports the content histograms with their declared buckets.
    #[test]
    fn serve_renders_the_content_histograms_with_their_buckets() {
        let recorder = super::registry()
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        dcl_metrics::with_local_recorder(&recorder, || {
            dcl_metrics::histogram!("dcl_partial_upload_stage_duration_seconds", "stage" => "hash")
                .record(1.0);
            dcl_metrics::histogram!(
                "dcl_content_server_snapshot_generation_time",
                "result" => "success",
                "interval_size" => "day",
                "reason" => "cover_time_range"
            )
            .record(1.0);
        });
        let rendered = handle.render();
        for (name, buckets) in [
            (
                "dcl_partial_upload_stage_duration_seconds",
                &[
                    0.005, 0.025, 0.1, 0.25, 0.5, 1., 2.5, 5., 10., 30., 60., 120.,
                ][..],
            ),
            (
                "dcl_content_server_snapshot_generation_time",
                &[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1., 2.5, 5., 10.][..],
            ),
        ] {
            assert!(
                rendered.contains(&format!("# TYPE {name} histogram")),
                "{name}: {rendered}"
            );
            let le: Vec<&str> = rendered
                .lines()
                .filter(|line| line.starts_with(&format!("{name}_bucket{{")))
                .filter_map(|line| line.split("le=\"").nth(1)?.split('"').next())
                .collect();
            let mut expected: Vec<String> = buckets.iter().map(f64::to_string).collect();
            expected.push("+Inf".to_string());
            assert_eq!(le, expected, "{name}");
        }
    }

    /// The skipped-pass counter of the presence collector is declared on the serve registry.
    #[test]
    fn serve_declares_the_presence_skipped_pass_counter() {
        let recorder = super::registry()
            .unwrap()
            .build_recorder(dcl_metrics::PrometheusBuilder::new())
            .unwrap();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        crate::presence::collector::SKIPPED_PASSES
            .handle(["view_unavailable"])
            .increment(1);
        let rendered = recorder.handle().render();
        assert!(
            rendered.contains(
                "# HELP presence_passes_skipped_total Presence collector passes that recorded nothing, by reason."
            ) && rendered.contains("presence_passes_skipped_total{reason=\"view_unavailable\"} 1"),
            "{rendered}"
        );
    }

    /// The serve registry exports every sync histogram with its declared buckets, and each sync
    /// family's HELP and TYPE once.
    #[test]
    fn serve_renders_the_sync_families_once_with_their_buckets() {
        use crate::content::sync::metrics as sync;
        let recorder = super::registry()
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        dcl_metrics::with_local_recorder(&recorder, || {
            let peer = "https://peer.example/content";
            sync::download_finished("https://peer.example", std::time::Duration::ZERO, Some(1));
            sync::download_hash_error("https://peer.example");
            sync::pointer_changes_page(peer, std::time::Duration::ZERO);
            sync::download_job_started(1);
            sync::download_job_succeeded(1);
            sync::entity_deployed("scene", std::time::Duration::ZERO, true);
            sync::server_phases(0, 0, 0);
        });
        let rendered = handle.render();
        let histograms = sync::FAMILIES
            .iter()
            .filter(|family| rendered.contains(&format!("# TYPE {} histogram", family.name)))
            .count();
        assert_eq!(histograms, 5, "{rendered}");
        for family in sync::FAMILIES {
            for kind in ["HELP", "TYPE"] {
                let line = format!("# {kind} {} ", family.name);
                assert!(
                    rendered.matches(&line).count() <= 1,
                    "{line} repeated:\n{rendered}"
                );
            }
        }
        for (name, buckets) in [
            (
                "dcl_content_download_duration_seconds",
                &[
                    0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1., 2.5, 5., 10., 30., 60.,
                ][..],
            ),
            (
                "dcl_catalysts_pointer_changes_response_time_seconds",
                &[
                    0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1., 2.5, 5., 10., 30., 60.,
                ][..],
            ),
            (
                "dcl_content_download_job_succeed_retries",
                &[1., 2., 3., 4., 5., 6., 7., 8., 9., 10., 15., 20., 30.][..],
            ),
            (
                "dcl_available_servers_histogram",
                &[
                    1., 2., 3., 4., 5., 6., 7., 8., 9., 10., 11., 12., 13., 14., 15.,
                ][..],
            ),
            (
                "dcl_deployment_time",
                &[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1., 2.5, 5., 10.][..],
            ),
        ] {
            let le: Vec<&str> = rendered
                .lines()
                .filter(|line| line.starts_with(&format!("{name}_bucket{{")))
                .filter_map(|line| line.split("le=\"").nth(1)?.split('"').next())
                .collect();
            let mut expected: Vec<String> = buckets.iter().map(f64::to_string).collect();
            expected.push("+Inf".to_string());
            assert_eq!(le, expected, "{name}");
        }
    }
}
