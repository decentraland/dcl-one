//! Relay policy, refresh and dispatch signals. Labels are bounded code values;
//! wallets, contracts, nonces and provider messages never become metric labels.

use dcl_metrics::{CounterFamily, Descriptor, HistogramFamily, Unit};

const REQUESTS: CounterFamily<1> = CounterFamily::new(
    "catalyst_relay_requests_total",
    "Relay HTTP requests by result.",
    Some(Unit::Count),
    &["result"],
);
const DURATION: HistogramFamily<1> = HistogramFamily::new(
    "catalyst_relay_request_duration_seconds",
    "Relay handler time including validation and dispatch.",
    Some(Unit::Seconds),
    &["result"],
    &[0.01, 0.1, 0.5, 1., 5., 10., 30., 60., 180.],
);
const VALIDATION: CounterFamily<1> = CounterFamily::new(
    "catalyst_relay_validation_total",
    "Relay validation diagnostics, including refusals and audited-domain checks.",
    Some(Unit::Count),
    &["reason"],
);
const REFRESH: CounterFamily<2> = CounterFamily::new(
    "catalyst_relay_refresh_total",
    "Relay address source reads by source and result.",
    Some(Unit::Count),
    &["source", "result"],
);
const DISPATCH: CounterFamily<2> = CounterFamily::new(
    "catalyst_relay_dispatch_total",
    "Relay dispatch attempts by provider and observed outcome, not proof of chain settlement.",
    Some(Unit::Count),
    &["provider", "result"],
);
const RECOVERY_CHECKS: CounterFamily<1> = CounterFamily::new(
    "catalyst_relay_recovery_checks_total",
    "Relay queue probes, claims and sweeps attempted, including calls finding no rows.",
    Some(Unit::Count),
    &["query"],
);
const RECOVERY_AGE: HistogramFamily<1> = HistogramFamily::new(
    "catalyst_relay_recovery_claim_age_seconds",
    "Age of each relay reservation or approval when claimed for recovery, including retries.",
    Some(Unit::Seconds),
    &["queue"],
    &[15., 30., 60., 120., 300., 600., 3600., 86400.],
);

pub const FAMILIES: &[Descriptor] = &[
    REQUESTS.descriptor,
    DURATION.descriptor,
    VALIDATION.descriptor,
    REFRESH.descriptor,
    DISPATCH.descriptor,
    DISPATCH_DURATION.descriptor,
    PROVIDER_EVENTS.descriptor,
    RECOVERY_CHECKS.descriptor,
    RECOVERY_AGE.descriptor,
];

const DISPATCH_DURATION: HistogramFamily<2> = HistogramFamily::new(
    "catalyst_relay_dispatch_duration_seconds",
    "Time waiting for the broadcast provider, excluding validation.",
    Some(Unit::Seconds),
    &["provider", "result"],
    &[0.1, 0.5, 1., 5., 10., 30., 60., 180.],
);
const PROVIDER_EVENTS: CounterFamily<2> = CounterFamily::new(
    "catalyst_relay_provider_events_total",
    "Observed provider terminal statuses and insufficient-funds errors.",
    Some(Unit::Count),
    &["provider", "event"],
);

pub(crate) fn request(result: &'static str, elapsed: std::time::Duration) {
    REQUESTS.handle([result]).increment(1);
    DURATION.handle([result]).record(elapsed.as_secs_f64());
}

pub(crate) fn validation(reason: &'static str) {
    VALIDATION.handle([reason]).increment(1);
}

pub(crate) fn refresh(source: &'static str, success: bool) {
    REFRESH
        .handle([source, if success { "ok" } else { "error" }])
        .increment(1);
}

pub(crate) fn dispatch(provider: &'static str, result: &'static str) {
    DISPATCH.handle([provider, result]).increment(1);
}

pub(crate) fn dispatch_finished(
    provider: &'static str,
    result: &'static str,
    elapsed: std::time::Duration,
) {
    dispatch(provider, result);
    DISPATCH_DURATION
        .handle([provider, result])
        .record(elapsed.as_secs_f64());
}

pub(crate) fn provider_event(provider: &'static str, event: &str) {
    let event = match event {
        "canceled" => "canceled",
        "expired" => "expired",
        "failed" => "failed",
        "no_balance" => "no_balance",
        _ => return,
    };
    PROVIDER_EVENTS.handle([provider, event]).increment(1);
}

pub(crate) fn recovery_check(query: &'static str) {
    RECOVERY_CHECKS.handle([query]).increment(1);
}

pub(crate) fn recovery_claim(queue: &'static str, created_at: chrono::NaiveDateTime) {
    let age = (chrono::Utc::now().naive_utc() - created_at)
        .to_std()
        .unwrap_or_default();
    RECOVERY_AGE.handle([queue]).record(age.as_secs_f64());
}
