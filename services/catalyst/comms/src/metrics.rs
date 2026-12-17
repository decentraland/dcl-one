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
            let ok = match tokio::time::timeout(
                Duration::from_millis(500),
                crate::gatekeeper::webhook::durable::sample_budget(&pool),
            )
            .await
            {
                Ok(Ok(())) => true,
                Ok(Err(error)) => {
                    tracing::warn!(%error, "webhook budget sample failed");
                    false
                }
                Err(_) => {
                    tracing::warn!("webhook budget sample timed out");
                    false
                }
            };
            declarations::WEBHOOK_BUDGET_SAMPLE_OK
                .handle([])
                .set(if ok { 1.0 } else { 0.0 });
        };
        // Only the first scrape needs to wait for an initial observation.
        let task = crate::shared::task::spawn(refresh);
        if cold && let Err(error) = task.await {
            tracing::warn!(%error, "webhook budget sampling task failed");
        }
    }
}

pub fn prometheus_builder() -> anyhow::Result<PrometheusBuilder> {
    Registry::new(&[
        crate::pulse::metrics::FAMILIES,
        dcl_metrics::legacy_http::FAMILIES,
    ])?
    .builder(PrometheusBuilder::new())
}

/// Install Pulse's global exporter with its compatibility histogram buckets.
pub fn install_prometheus_exporter(bind: SocketAddr) -> anyhow::Result<PrometheusHandle> {
    dcl_metrics::Registry::new(&[crate::pulse::metrics::FAMILIES])?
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
