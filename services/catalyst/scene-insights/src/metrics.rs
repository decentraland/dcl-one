//! Process metrics on the probe listener. Labels name fixed operations and outcomes.
//! Never include the request path, scene, account, SQL or error text.

use std::time::Duration;

use axum::{
    Router,
    extract::{MatchedPath, Request},
    middleware::Next,
    response::Response,
    routing::get,
};
use dcl_metrics::legacy_http;
use dcl_metrics::{
    CounterFamily, GaugeFamily, HistogramFamily, PrometheusBuilder, PrometheusHandle, Registry,
    Unit,
};
use tracing_subscriber::Layer;

pub(crate) const QUERY: HistogramFamily<2> = HistogramFamily::new(
    "insights_clickhouse_query_duration_seconds",
    "Time spent running a store query.",
    Some(Unit::Seconds),
    &["query", "outcome"],
    dcl_metrics::PROM_CLIENT_DEFAULT_BUCKETS,
);
pub(crate) const READ_ROWS: CounterFamily<1> = CounterFamily::new(
    "insights_clickhouse_read_rows_total",
    "Rows read by the store.",
    None,
    &["query"],
);
pub(crate) const READ_BYTES: CounterFamily<1> = CounterFamily::new(
    "insights_clickhouse_read_bytes_total",
    "Uncompressed bytes read by the store.",
    Some(Unit::Bytes),
    &["query"],
);
pub(crate) const RESULT_ROWS: CounterFamily<1> = CounterFamily::new(
    "insights_clickhouse_result_rows_total",
    "Rows returned by store queries.",
    None,
    &["query"],
);
pub(crate) const QUERY_REJECTED: CounterFamily<1> = CounterFamily::new(
    "insights_clickhouse_queries_rejected_total",
    "Queries refused by a local slot limit.",
    None,
    &["reason"],
);
const RPC: HistogramFamily<2> = HistogramFamily::new(
    "insights_signature_rpc_duration_seconds",
    "Time spent on contract signature RPC calls.",
    Some(Unit::Seconds),
    &["method", "outcome"],
    &[0.01, 0.05, 0.1, 0.5, 1., 2.5, 5., 15.],
);
pub(crate) const REJECTED: CounterFamily<1> = CounterFamily::new(
    "insights_requests_rejected_total",
    "API requests refused by local capacity or rate limits.",
    None,
    &["reason"],
);
pub(crate) const CONTENT: HistogramFamily<2> = HistogramFamily::new(
    "insights_content_server_request_duration_seconds",
    "Time spent reading scene and access data.",
    Some(Unit::Seconds),
    &["endpoint", "outcome"],
    &[0.025, 0.05, 0.1, 0.25, 0.5, 1., 2.5, 5., 10.],
);
pub(crate) const CONTENT_ERRORS: CounterFamily<2> = CounterFamily::new(
    "insights_content_server_errors_total",
    "Failed requests for scene and access data.",
    None,
    &["endpoint", "outcome"],
);
pub(crate) const ACCESS: CounterFamily<1> = CounterFamily::new(
    "insights_scene_access_total",
    "Scene access decisions.",
    None,
    &["outcome"],
);
pub(crate) const CACHE: CounterFamily<2> = CounterFamily::new(
    "insights_scene_access_cache_total",
    "Scene access cache lookups.",
    None,
    &["cache", "result"],
);
pub(crate) const ACTIVE: GaugeFamily<0> = GaugeFamily::new(
    "insights_tail_active_streams",
    "Live tail streams currently open.",
    None,
    &[],
);
pub(crate) const STREAM_REJECTED: CounterFamily<1> = CounterFamily::new(
    "insights_tail_streams_rejected_total",
    "Live tails refused by a concurrency cap.",
    None,
    &["cap"],
);
pub(crate) const EVENTS: CounterFamily<0> = CounterFamily::new(
    "insights_tail_events_total",
    "Log events sent to live tail streams.",
    None,
    &[],
);
pub(crate) const BYTES: CounterFamily<0> = CounterFamily::new(
    "insights_tail_bytes_total",
    "Bytes in live tail log frames.",
    Some(Unit::Bytes),
    &[],
);
pub(crate) const FRESHNESS: HistogramFamily<0> = HistogramFamily::new(
    "insights_tail_freshness_seconds",
    "Delay from insertion to live delivery, excluding replay.",
    Some(Unit::Seconds),
    &[],
    &[0.25, 0.5, 1., 2., 3., 5., 10., 30., 60., 300.],
);
pub(crate) const PAUSES: CounterFamily<1> = CounterFamily::new(
    "insights_tail_backpressure_pauses_total",
    "Live tails waiting for capacity.",
    None,
    &["reason"],
);
pub(crate) const CLOSED: CounterFamily<1> = CounterFamily::new(
    "insights_tail_closed_total",
    "Closed live tails.",
    None,
    &["reason"],
);
const LOGS: CounterFamily<2> = CounterFamily::new(
    "wkc_logger_logs_total",
    "Log events emitted by the service.",
    None,
    &["logger", "level"],
);

/// The familiar HTTP series alongside the host's dcl_http_* measurements.
/// Unknown verbs and unmatched paths each share one label.
pub(crate) async fn http(request: Request, next: Next) -> Response {
    let handler = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("", MatchedPath::as_str)
        .to_owned();
    let method = match request.method().as_str() {
        m @ ("GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "CONNECT" | "OPTIONS"
        | "TRACE") => m,
        _ => "other",
    }
    .to_owned();
    let bytes = request
        .headers()
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|size| size.to_str().ok()?.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.)
        .unwrap_or_default();
    let start = std::time::Instant::now();
    let response = next.run(request).await;
    let labels = [
        ("method", method),
        ("handler", handler),
        ("code", response.status().as_u16().to_string()),
    ];
    dcl_metrics::histogram!(legacy_http::HTTP_REQUEST_DURATION_SECONDS.name, &labels)
        .record(start.elapsed().as_secs_f64());
    dcl_metrics::histogram!(legacy_http::HTTP_REQUEST_SIZE_BYTES.name, &labels).record(bytes);
    dcl_metrics::counter!(legacy_http::HTTP_REQUESTS_TOTAL.name, &labels).increment(1);
    response
}

pub struct LogMetrics;
impl<S: tracing::Subscriber> Layer<S> for LogMetrics {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        LOGS.handle(["scene-insights", event.metadata().level().as_str()])
            .increment(1);
    }
}

pub(crate) fn rpc(method: &'static str, outcome: &'static str, elapsed: Duration) {
    RPC.handle([method, outcome]).record(elapsed.as_secs_f64());
}

pub fn registry() -> anyhow::Result<Registry> {
    Registry::new(&[
        legacy_http::FAMILIES,
        &[
            QUERY.descriptor,
            READ_ROWS.descriptor,
            READ_BYTES.descriptor,
            RESULT_ROWS.descriptor,
            QUERY_REJECTED.descriptor,
            RPC.descriptor,
            REJECTED.descriptor,
            CONTENT.descriptor,
            CONTENT_ERRORS.descriptor,
            ACCESS.descriptor,
            CACHE.descriptor,
            ACTIVE.descriptor,
            STREAM_REJECTED.descriptor,
            EVENTS.descriptor,
            BYTES.descriptor,
            FRESHNESS.descriptor,
            PAUSES.descriptor,
            CLOSED.descriptor,
            LOGS.descriptor,
        ],
    ])
}

pub fn install() -> anyhow::Result<PrometheusHandle> {
    let handle = registry()?.install(PrometheusBuilder::new())?;
    ACTIVE.handle([]).set(0.);
    for reason in ["store_failed", "reauth_failed"] {
        CLOSED.handle([reason]).increment(0);
    }
    for pool in ["global", "tail"] {
        QUERY_REJECTED.handle([pool]).increment(0);
    }
    Ok(handle)
}

pub fn router(handle: PrometheusHandle) -> Router {
    Router::new().route("/metrics", get(move || dcl_metrics::render(handle.clone())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_rpc_records_histogram_with_method_and_outcome() {
        let recorder = Registry::new(&[&[RPC.descriptor]])
            .expect("descriptor")
            .build_recorder(PrometheusBuilder::new())
            .expect("recorder");
        dcl_metrics::with_local_recorder(&recorder, || {
            rpc("eth_call", "timeout", Duration::from_millis(80));
        });
        let text = recorder.handle().render();
        assert!(text.contains("insights_signature_rpc_duration_seconds_count{"));
        assert!(text.contains("method=\"eth_call\""));
        assert!(text.contains("outcome=\"timeout\""));
    }
}
