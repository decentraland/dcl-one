//! Pulse recorder setup and Prometheus builder for compatibility tests.
pub use dcl_metrics::PrometheusHandle;
use dcl_metrics::{PrometheusBuilder, Registry};
use std::net::SocketAddr;

pub(crate) mod declarations;
pub use declarations::FAMILIES;

/// The exporter starts before the connector. A scrape must never keep
/// the connector alive or wait behind another scrape for a pool slot.
pub struct ServeSample {
    connector: std::sync::Weak<crate::archipelago::AppStateInner>,
    pool: sqlx::PgPool,
    last: std::sync::Arc<tokio::sync::Mutex<Option<tokio::time::Instant>>>,
}

impl ServeSample {
    pub fn new(
        connector: std::sync::Weak<crate::archipelago::AppStateInner>,
        pool: sqlx::PgPool,
    ) -> Self {
        Self {
            connector,
            pool,
            last: Default::default(),
        }
    }

    pub async fn refresh(&self) {
        use std::time::Duration;
        let Ok(mut last) = self.last.clone().try_lock_owned() else {
            return;
        };
        if last.is_some_and(|at| at.elapsed() < Duration::from_secs(5)) {
            return;
        }
        let cold = last.is_none();
        *last = Some(tokio::time::Instant::now());
        if let Some(state) = self.connector.upgrade() {
            crate::archipelago::metrics::record_diagnostics(&state);
        }
        let pool = self.pool.clone();
        let refresh = async move {
            // Hold the slot until the query finishes, including on warm scrapes.
            let _guard = last;
            record_budget_sample(crate::gatekeeper::webhook::durable::sample_budget(&pool)).await;
            record_sample(
                &declarations::ISLAND_CLEANUP_SAMPLE_OK,
                "island cleanup",
                crate::gatekeeper::admission::cluster::safety::sample_held(&pool),
            )
            .await;
        };
        // Only the first scrape needs to wait for an initial observation.
        let task = crate::shared::task::spawn(refresh);
        if cold && let Err(error) = task.await {
            tracing::warn!(%error, "database sampling task failed");
        }
    }
}

async fn record_budget_sample(query: impl Future<Output = Result<(), sqlx::Error>>) {
    record_sample(
        &declarations::WEBHOOK_BUDGET_SAMPLE_OK,
        "webhook budget",
        query,
    )
    .await;
}

/// Record failures inside the task because warm scrapes do not await the handle.
async fn record_sample(
    sample_ok: &dcl_metrics::GaugeFamily<0>,
    sample: &str,
    query: impl Future<Output = Result<(), sqlx::Error>>,
) {
    use futures::FutureExt;
    let result = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        std::panic::AssertUnwindSafe(query).catch_unwind(),
    )
    .await;
    let ok = match result {
        Ok(Ok(Ok(()))) => true,
        Ok(Ok(Err(error))) => {
            tracing::warn!(sample, %error, "database sample failed");
            false
        }
        Ok(Err(_)) => {
            tracing::warn!(sample, "database sample panicked");
            false
        }
        Err(_) => {
            tracing::warn!(sample, "database sample timed out");
            false
        }
    };
    sample_ok.handle([]).set(if ok { 1.0 } else { 0.0 });
}

pub fn prometheus_builder() -> anyhow::Result<PrometheusBuilder> {
    let mut sets = crate::pulse::metrics::FAMILY_SETS.to_vec();
    sets.push(dcl_metrics::legacy_http::FAMILIES);
    Registry::new(&sets)?.builder(PrometheusBuilder::new())
}

/// Install Pulse's global exporter with its compatibility histogram buckets.
pub fn install_prometheus_exporter(bind: SocketAddr) -> anyhow::Result<PrometheusHandle> {
    dcl_metrics::Registry::new(crate::pulse::metrics::FAMILY_SETS)?
        .listen(PrometheusBuilder::new(), bind)
}

pub fn serve_metrics_bind(raw: &str) -> anyhow::Result<SocketAddr> {
    dcl_metrics::loopback_bind("SERVE_METRICS_BIND", raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn concurrent_scrapes_skip_inflight_and_recent_budget_samples() {
        let sample = ServeSample {
            connector: Default::default(),
            pool: crate::archipelago::test_support::lazy_pool(),
            last: Default::default(),
        };
        let guard = sample.last.lock().await;
        sample.refresh().await;
        assert!(guard.is_none());
        drop(guard);
        sample.refresh().await;
        let first = *sample.last.lock().await;
        assert!(first.is_some());
        sample.refresh().await;
        assert_eq!(*sample.last.lock().await, first);
    }

    #[tokio::test]
    async fn a_panicking_budget_sample_clears_the_previous_success() {
        let recorder = PrometheusBuilder::new().build_recorder();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        record_budget_sample(async { Ok(()) }).await;
        assert!(
            recorder
                .handle()
                .render()
                .contains("comms_webhook_budget_sample_ok 1")
        );
        record_budget_sample(async { panic!("budget query panic") }).await;
        assert!(
            recorder
                .handle()
                .render()
                .contains("comms_webhook_budget_sample_ok 0")
        );
    }

    #[tokio::test]
    async fn scrape_records_diagnostics_from_the_live_connector() {
        use crate::archipelago::{Settings, test_support};
        use crate::gatekeeper::bus::InProcessBus;
        use std::sync::Arc;

        let jobs = crate::jobs::Jobs::new();
        let state =
            test_support::state_on(Settings::for_tests(), Arc::new(InProcessBus::new()), &jobs)
                .await;
        let sample = ServeSample::new(Arc::downgrade(&state), test_support::lazy_pool());
        let recorder = PrometheusBuilder::new().build_recorder();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        sample.refresh().await;
        let rendered = recorder.handle().render();
        assert!(rendered.contains("dcl_connector_islands 0"), "{rendered}");
        assert!(rendered.contains("comms_population_known 0"), "{rendered}");
        assert!(
            rendered.lines().any(|line| line
                .strip_prefix("dcl_connector_start_time_seconds ")
                .is_some_and(|value| value.parse::<f64>().is_ok_and(|v| v > 0.0))),
            "{rendered}"
        );
        assert!(
            rendered.contains("dcl_connector_uptime_seconds "),
            "{rendered}"
        );
        crate::archipelago::shutdown(&state).await;
        assert!(
            jobs.shutdown(std::time::Duration::from_secs(5))
                .await
                .is_empty()
        );
    }

    #[test]
    fn serve_bind_accepts_only_loopback_sockets() {
        for raw in ["127.0.0.1:5006", "[::1]:5006"] {
            assert!(serve_metrics_bind(raw).is_ok());
        }
        for raw in ["0.0.0.0:5006", "[::]:5006", "192.0.2.1:5006", "invalid"] {
            assert!(serve_metrics_bind(raw).is_err(), "{raw}");
        }
    }

    #[tokio::test]
    async fn occupied_exporter_port_is_a_startup_error() {
        let occupied = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        assert!(install_prometheus_exporter(occupied.local_addr().unwrap()).is_err());
    }
}
