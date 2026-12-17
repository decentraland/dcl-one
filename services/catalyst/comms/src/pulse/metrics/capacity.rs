//! Capacity signals: the round-trip time of each peer's transport connection, the depth of the
//! transport queues and send budgets, the per-address connection limiter, tick overruns, recovery
//! state, refused cluster lookups, interest snapshot evictions and the async runtime.

use std::time::Duration;

use dcl_metrics::{Descriptor, Histogram, Unit, counter, gauge, histogram};

use super::labels::Transport;
use crate::pulse::geo::Continent;

const PEER_RTT: &str = "pulse_peer_rtt_seconds";
const QUEUE_DEPTH: &str = "pulse_transport_queue_depth";
const BUDGET_USED: &str = "pulse_application_budget_used";
const TRACKED_IPS: &str = "pulse_ip_limiter_tracked_ips";
const WHITELIST_BYPASS: &str = "pulse_ip_limiter_whitelist_bypass_total";
const TICK_OVERRUNS: &str = "pulse_simulation_tick_overruns_total";
const RECOVERY_PENDING: &str = "pulse_recovery_pending_operations";
const RECOVERY_BLOCKED: &str = "pulse_recovery_capacity_blocked";
const LOOKUPS_REFUSED: &str = "pulse_cluster_lookups_refused_total";
const INTEREST_EVICTIONS: &str = "pulse_interest_snapshot_evictions_total";
const RUNTIME_WORKERS: &str = "pulse_runtime_workers";
const RUNTIME_ALIVE_TASKS: &str = "pulse_runtime_alive_tasks";
const RUNTIME_QUEUE_DEPTH: &str = "pulse_runtime_global_queue_depth";

/// Which way a transport queue carries work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueDirection {
    /// Events from the transport to the server.
    In,
    /// Commands from the server to the transport.
    Out,
}

impl QueueDirection {
    pub const ALL: [QueueDirection; 2] = [QueueDirection::In, QueueDirection::Out];

    pub fn label(self) -> &'static str {
        match self {
            QueueDirection::In => "in",
            QueueDirection::Out => "out",
        }
    }
}

/// The two send budgets of a transport: ordinary application data and the reserve for control
/// messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetKind {
    Data,
    Control,
}

impl BudgetKind {
    pub const ALL: [BudgetKind; 2] = [BudgetKind::Data, BudgetKind::Control];

    pub fn label(self) -> &'static str {
        match self {
            BudgetKind::Data => "data",
            BudgetKind::Control => "control",
        }
    }
}

/// Which per-address limit a whitelisted address went past.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BypassClass {
    Player,
    SceneListener,
}

impl BypassClass {
    pub const ALL: [BypassClass; 2] = [BypassClass::Player, BypassClass::SceneListener];

    pub fn label(self) -> &'static str {
        match self {
            BypassClass::Player => "player",
            BypassClass::SceneListener => "scene_listener",
        }
    }

    /// Position in [`BypassClass::ALL`], for tallies kept in an array.
    pub fn index(self) -> usize {
        match self {
            BypassClass::Player => 0,
            BypassClass::SceneListener => 1,
        }
    }
}

/// Why the cluster lookup server answered a request with nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LookupRefusal {
    /// The Pulse generation was revoked.
    GenerationLost,
    /// The request named no private reply inbox.
    ReplySubject,
    /// A selection view request for another generation, or none is served.
    ViewMismatch,
    /// No selection view page could be served.
    NoViewPage,
    /// A fenced lookup for another generation, or none is served.
    FencedGeneration,
    /// Nothing is recorded for the wallet and session.
    NotFound,
    /// The request subject or payload did not decode.
    DecodeFailed,
    /// The reply would exceed the reply size limit.
    ReplyTooLarge,
}

impl LookupRefusal {
    pub const ALL: [LookupRefusal; 8] = [
        LookupRefusal::GenerationLost,
        LookupRefusal::ReplySubject,
        LookupRefusal::ViewMismatch,
        LookupRefusal::NoViewPage,
        LookupRefusal::FencedGeneration,
        LookupRefusal::NotFound,
        LookupRefusal::DecodeFailed,
        LookupRefusal::ReplyTooLarge,
    ];

    pub fn label(self) -> &'static str {
        match self {
            LookupRefusal::GenerationLost => "generation_lost",
            LookupRefusal::ReplySubject => "reply_subject",
            LookupRefusal::ViewMismatch => "view_mismatch",
            LookupRefusal::NoViewPage => "no_view_page",
            LookupRefusal::FencedGeneration => "fenced_generation",
            LookupRefusal::NotFound => "not_found",
            LookupRefusal::DecodeFailed => "decode_failed",
            LookupRefusal::ReplyTooLarge => "reply_too_large",
        }
    }
}

/// How often each connected peer's round-trip time is sampled.
pub const RTT_SAMPLE_INTERVAL: Duration = Duration::from_secs(5);

/// Upper bounds of the peer round-trip histogram, in seconds.
pub(crate) const PEER_RTT_BUCKETS: [f64; 10] =
    [0.015, 0.03, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 1.0];

pub const FAMILIES: &[Descriptor] = &[
    Descriptor::histogram(
        PEER_RTT,
        "Round-trip time of a connected peer's transport connection, by transport and the region \
         (continent) of its address. One sample per connected peer every 5 seconds, pending and \
         admitted peers alike: ENet's smoothed round-trip time, or the WebTransport connection's \
         smoothed round-trip time as last refreshed. The region reads unknown when no region data \
         is configured.",
        Some(Unit::Seconds),
        &["transport", "region"],
        &PEER_RTT_BUCKETS,
    ),
    Descriptor::gauge(
        QUEUE_DEPTH,
        "Items waiting in a transport queue as of the last base tick. Only WebTransport has \
         queues the server can see: `in` is the events the transport thread has produced and the \
         server has not read, `out` the commands the server has issued and the transport thread \
         has not drained. ENet is serviced inside the server loop and has no series.",
        None,
        &["transport", "direction"],
    ),
    Descriptor::gauge(
        BUDGET_USED,
        "Bytes of a transport's global send budget held by application packets queued and not \
         yet sent, by transport and kind: `data` for ordinary packets, `control` for the reserve \
         that lets control messages through when data is full.",
        Some(Unit::Bytes),
        &["transport", "kind"],
    ),
    Descriptor::gauge(
        TRACKED_IPS,
        "Source addresses currently holding at least one connection slot in the per-address \
         limiter. Counted whether or not the limit is enforced, except for unidentified \
         connections while it is not.",
        None,
        &[],
    ),
    Descriptor::counter(
        WHITELIST_BYPASS,
        "Connections a whitelisted address was allowed past the per-address limit, by class \
         (`player` or `scene_listener`). Counted only while the limit is enforced and the \
         address is at its cap.",
        Some(Unit::Count),
        &["class"],
    ),
    Descriptor::counter(
        TICK_OVERRUNS,
        "Base ticks whose work took longer than the tick period.",
        Some(Unit::Count),
        &[],
    ),
    Descriptor::gauge(
        RECOVERY_PENDING,
        "Takeover operations awaiting completion across all retained recovery records, as of the \
         last cluster pass.",
        None,
        &[],
    ),
    Descriptor::gauge(
        RECOVERY_BLOCKED,
        "1 while recovery capacity blocks credential eligibility, as of the last cluster pass: \
         a wallet was refused because the recovery ledger is full, or a record is blocked behind \
         its pending takeovers. 0 otherwise. Retained recovery history is never evicted to admit \
         new wallets.",
        None,
        &[],
    ),
    Descriptor::counter(
        LOOKUPS_REFUSED,
        "Cluster lookup requests the server received and answered with nothing, by reason.",
        Some(Unit::Count),
        &["reason"],
    ),
    Descriptor::counter(
        INTEREST_EVICTIONS,
        "Interest targets whose approved snapshot sequence had left the subject's ring when the \
         observer resolved it. The server resolves each target from the board it holds for the \
         whole tick, so no target is resolved after its snapshot could be overwritten.",
        Some(Unit::Count),
        &[],
    ),
    Descriptor::gauge(
        RUNTIME_WORKERS,
        "Worker threads of the async runtime that runs the server.",
        None,
        &[],
    ),
    Descriptor::gauge(
        RUNTIME_ALIVE_TASKS,
        "Tasks currently alive on the async runtime that runs the server.",
        None,
        &[],
    ),
    Descriptor::gauge(
        RUNTIME_QUEUE_DEPTH,
        "Tasks waiting in the async runtime's global queue.",
        None,
        &[],
    ),
];

/// Makes every series of this module render at zero from process start.
pub fn register_series() {
    drop(RttHandles::new());
    for direction in QueueDirection::ALL {
        queue_depth(direction, 0);
    }
    for transport in Transport::ALL {
        for kind in BudgetKind::ALL {
            budget_used(transport, kind, 0);
        }
    }
    tracked_ips(0);
    for class in BypassClass::ALL {
        let _ = counter!(WHITELIST_BYPASS, "class" => class.label());
    }
    let _ = counter!(TICK_OVERRUNS);
    recovery_state(0, false);
    for reason in LookupRefusal::ALL {
        let _ = counter!(LOOKUPS_REFUSED, "reason" => reason.label());
    }
    let _ = counter!(INTEREST_EVICTIONS);
    runtime(0, 0, 0);
}

/// WebTransport's queue depth in `direction`; `ENet` has no queue to report.
pub fn queue_depth(direction: QueueDirection, depth: usize) {
    gauge!(
        QUEUE_DEPTH,
        "transport" => Transport::WebTransport.label(),
        "direction" => direction.label()
    )
    .set(crate::casts::usize_f64(depth));
}

/// Bytes of `transport`'s `kind` budget held by queued application packets.
pub fn budget_used(transport: Transport, kind: BudgetKind, bytes: usize) {
    gauge!(BUDGET_USED, "transport" => transport.label(), "kind" => kind.label())
        .set(crate::casts::usize_f64(bytes));
}

pub fn tracked_ips(count: usize) {
    gauge!(TRACKED_IPS).set(crate::casts::usize_f64(count));
}

/// Adds the bypasses counted since the last flush.
pub fn whitelist_bypass(class: BypassClass, count: u64) {
    if count > 0 {
        counter!(WHITELIST_BYPASS, "class" => class.label()).increment(count);
    }
}

/// Counts an overrun when a base tick's work took strictly longer than its period.
pub fn tick_finished(duration: Duration, period: Duration) {
    if duration > period {
        counter!(TICK_OVERRUNS).increment(1);
    }
}

/// The recovery ledger's pending takeovers and whether capacity blocks credential eligibility.
pub fn recovery_state(pending_operations: usize, capacity_blocked: bool) {
    gauge!(RECOVERY_PENDING).set(crate::casts::usize_f64(pending_operations));
    gauge!(RECOVERY_BLOCKED).set(if capacity_blocked { 1.0 } else { 0.0 });
}

/// A lookup request answered with nothing. Rare, so the label lookup per call is fine.
pub fn lookup_refused(reason: LookupRefusal) {
    counter!(LOOKUPS_REFUSED, "reason" => reason.label()).increment(1);
}

pub fn runtime(workers: usize, alive_tasks: usize, global_queue_depth: usize) {
    gauge!(RUNTIME_WORKERS).set(crate::casts::usize_f64(workers));
    gauge!(RUNTIME_ALIVE_TASKS).set(crate::casts::usize_f64(alive_tasks));
    gauge!(RUNTIME_QUEUE_DEPTH).set(crate::casts::usize_f64(global_queue_depth));
}

/// Reads the current runtime's gauges, when called inside one.
pub fn record_runtime() {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let metrics = handle.metrics();
        runtime(
            metrics.num_workers(),
            metrics.num_alive_tasks(),
            metrics.global_queue_depth(),
        );
    }
}

/// The round-trip histogram of every transport and region pair, looked up once per sampling pass
/// so recording a sample is a call on a handle.
pub struct RttHandles {
    histograms: [[Histogram; Continent::ALL.len()]; Transport::ALL.len()],
}

impl RttHandles {
    pub fn new() -> Self {
        Self {
            histograms: Transport::ALL.map(|transport| {
                Continent::ALL.map(|region| {
                    histogram!(
                        PEER_RTT,
                        "transport" => transport.label(),
                        "region" => region.label()
                    )
                })
            }),
        }
    }

    /// Records one peer's round-trip time.
    pub fn record(&self, transport: Transport, region: Continent, rtt: Duration) {
        self.histograms[transport.index()][region.index()].record(rtt.as_secs_f64());
    }
}

impl Default for RttHandles {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::metrics::render_recorded;

    #[test]
    fn a_sample_lands_in_the_buckets_of_its_pair() {
        let rendered = render_recorded(|| {
            RttHandles::new().record(
                Transport::WebTransport,
                Continent::Eu,
                Duration::from_millis(40),
            );
        });

        let line = |suffix: &str, extra: &str, value: u32| {
            format!(
                "{PEER_RTT}_{suffix}{{transport=\"webtransport\",region=\"eu\"{extra}}} {value}"
            )
        };
        let has = |expected: String| rendered.lines().any(|line| line == expected);
        assert!(has(line("count", "", 1)), "{rendered}");
        assert!(has(line("bucket", ",le=\"0.05\"", 1)), "{rendered}");
        assert!(has(line("bucket", ",le=\"0.03\"", 0)), "{rendered}");
    }

    fn has(rendered: &str, expected: &str) -> bool {
        rendered.lines().any(|line| line == expected)
    }

    #[test]
    fn capacity_series_render_at_zero_before_any_event() {
        let rendered = render_recorded(register_series);

        let mut expected = vec![
            "pulse_ip_limiter_tracked_ips 0".to_string(),
            "pulse_simulation_tick_overruns_total 0".to_string(),
            "pulse_recovery_pending_operations 0".to_string(),
            "pulse_recovery_capacity_blocked 0".to_string(),
            "pulse_interest_snapshot_evictions_total 0".to_string(),
            "pulse_runtime_workers 0".to_string(),
            "pulse_runtime_alive_tasks 0".to_string(),
            "pulse_runtime_global_queue_depth 0".to_string(),
        ];
        for direction in QueueDirection::ALL {
            expected.push(format!(
                "pulse_transport_queue_depth{{transport=\"webtransport\",direction=\"{}\"}} 0",
                direction.label()
            ));
        }
        for transport in Transport::ALL {
            for kind in BudgetKind::ALL {
                expected.push(format!(
                    "pulse_application_budget_used{{transport=\"{}\",kind=\"{}\"}} 0",
                    transport.label(),
                    kind.label()
                ));
            }
        }
        for class in BypassClass::ALL {
            expected.push(format!(
                "pulse_ip_limiter_whitelist_bypass_total{{class=\"{}\"}} 0",
                class.label()
            ));
        }
        for reason in LookupRefusal::ALL {
            expected.push(format!(
                "pulse_cluster_lookups_refused_total{{reason=\"{}\"}} 0",
                reason.label()
            ));
        }
        for line in &expected {
            assert!(has(&rendered, line), "`{line}` missing in `{rendered}`");
        }
        assert_eq!(expected.len(), 8 + 2 + 4 + 2 + 8);
        for family in [QUEUE_DEPTH, BUDGET_USED, TRACKED_IPS, RUNTIME_WORKERS] {
            assert!(
                has(&rendered, &format!("# TYPE {family} gauge")),
                "{family}: {rendered}"
            );
        }
    }

    #[test]
    fn a_tick_longer_than_the_period_counts_one_overrun() {
        let period = Duration::from_millis(50);
        let rendered = render_recorded(|| {
            tick_finished(Duration::from_millis(49), period);
            tick_finished(period, period);
            tick_finished(Duration::from_millis(51), period);
        });

        assert!(
            has(&rendered, "pulse_simulation_tick_overruns_total 1"),
            "{rendered}"
        );
    }

    #[test]
    fn recovery_state_sets_both_gauges() {
        let rendered = render_recorded(|| {
            recovery_state(3, true);
            recovery_state(2, false);
            recovery_state(5, true);
        });

        assert!(has(&rendered, "pulse_recovery_pending_operations 5"));
        assert!(has(&rendered, "pulse_recovery_capacity_blocked 1"));
    }
}
