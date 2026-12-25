//! Process-lifetime measurements of the connector state exposed by the diagnostics endpoint.
use super::AppState;
use dcl_metrics::{CounterFamily, Descriptor, GaugeFamily};
use serde::Serialize;

pub(super) const LEGACY_FENCED_SOCKETS: GaugeFamily<0> = GaugeFamily::new(
    "dcl_connector_legacy_fenced_sockets",
    "Legacy registrations eligible for realm ownership checks on this replica.",
    None,
    &[],
);
pub(super) const LEGACY_ASSIGNMENT_READS: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_legacy_assignment_reads_total",
    "Successful legacy ownership SQL reads, including queries returning no matching assignment.",
    None,
    &[],
);
pub(super) const LEGACY_ASSIGNMENT_ATTEMPTS: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_legacy_assignment_attempts_total",
    "Legacy ownership SQL read attempts, including failures and timeouts.",
    None,
    &[],
);
const START_TIME_SECONDS: GaugeFamily<0> = GaugeFamily::new(
    "dcl_connector_start_time_seconds",
    "Unix timestamp when the connector started.",
    Some(dcl_metrics::Unit::Seconds),
    &[],
);
const UPTIME_SECONDS: GaugeFamily<0> = GaugeFamily::new(
    "dcl_connector_uptime_seconds",
    "Connector uptime in seconds.",
    Some(dcl_metrics::Unit::Seconds),
    &[],
);
const ISLANDS: GaugeFamily<0> = GaugeFamily::new(
    "dcl_connector_islands",
    "Public islands in the shared statistics snapshot. Use max across serve replicas in each fleet.",
    None,
    &[],
);
const FEED_CONNECTED: GaugeFamily<0> = GaugeFamily::new(
    "dcl_connector_feed_connected",
    "Whether the feed bus is connected.",
    None,
    &[],
);
const FEED_DELIVERED: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_feed_delivered_total",
    "Assignments delivered to socket mailboxes.",
    None,
    &[],
);
const ISLAND_CHANGED_NO_SESSION_SOCKET: CounterFamily<0> = CounterFamily::new(
    "dcl_ws_connector_island_changed_no_session_socket_total",
    "Session-addressed messages whose wallet is held under a different session.",
    None,
    &[],
);
const ISLAND_CHANGED_DEDUPLICATED: CounterFamily<0> = CounterFamily::new(
    "dcl_ws_connector_island_changed_deduplicated_total",
    "Repeated island notifications suppressed by the socket.",
    None,
    &[],
);
const FEED_UNDECODABLE: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_feed_undecodable_total",
    "Feed messages that failed decoding.",
    None,
    &[],
);
const FEED_PUBLISH_DROPPED: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_feed_publish_dropped_total",
    "Locally dropped feed announcements.",
    None,
    &[],
);
const FEED_ASSIGNMENT_COALESCED: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_feed_assignment_coalesced_total",
    "Assignments coalesced in a socket mailbox.",
    None,
    &[],
);
const FEED_ASSIGNMENT_OVERSIZED: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_feed_assignment_oversized_total",
    "Assignments rejected for exceeding the mailbox size limit.",
    None,
    &[],
);
const SOCKET_WRITE_TIMEOUT: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_socket_write_timeout_total",
    "Socket writes that timed out.",
    None,
    &[],
);
const SOCKET_ASSIGNMENTS_WRITTEN: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_socket_assignments_written_total",
    "Assignments written to the socket.",
    None,
    &[],
);
const FEED_ASSIGNMENT_FULL: CounterFamily<0> = CounterFamily::new(
    "dcl_connector_feed_assignment_full_total",
    "Assignments rejected because the mailbox was full.",
    None,
    &[],
);
const ISLAND_CHANGED_DROPPED_CLOSE: CounterFamily<0> = CounterFamily::new(
    "dcl_ws_connector_island_changed_dropped_close_total",
    "Sockets closed after an island assignment was dropped.",
    None,
    &[],
);

pub const FAMILIES: &[Descriptor] = &[
    LEGACY_FENCED_SOCKETS.descriptor,
    LEGACY_ASSIGNMENT_READS.descriptor,
    LEGACY_ASSIGNMENT_ATTEMPTS.descriptor,
    START_TIME_SECONDS.descriptor,
    UPTIME_SECONDS.descriptor,
    ISLANDS.descriptor,
    FEED_CONNECTED.descriptor,
    FEED_DELIVERED.descriptor,
    ISLAND_CHANGED_NO_SESSION_SOCKET.descriptor,
    ISLAND_CHANGED_DEDUPLICATED.descriptor,
    FEED_UNDECODABLE.descriptor,
    FEED_PUBLISH_DROPPED.descriptor,
    FEED_ASSIGNMENT_COALESCED.descriptor,
    FEED_ASSIGNMENT_OVERSIZED.descriptor,
    SOCKET_WRITE_TIMEOUT.descriptor,
    SOCKET_ASSIGNMENTS_WRITTEN.descriptor,
    FEED_ASSIGNMENT_FULL.descriptor,
    ISLAND_CHANGED_DROPPED_CLOSE.descriptor,
];

pub(crate) fn record_diagnostics(state: &AppState) {
    state.statistics.population().publish_metrics();
    let snapshot = counters(state);
    START_TIME_SECONDS
        .handle([])
        .set(crate::casts::u64_f64(state.started_unix_secs));
    UPTIME_SECONDS
        .handle([])
        .set(crate::casts::i64_f64(uptime_secs(state)));
    ISLANDS.handle([]).set(crate::casts::usize_f64(
        state.statistics.public_island_count(),
    ));
    FEED_CONNECTED
        .handle([])
        .set(u8::from(snapshot.feed_connected) as f64);
    FEED_DELIVERED.handle([]).absolute(snapshot.feed_delivered);
    ISLAND_CHANGED_NO_SESSION_SOCKET
        .handle([])
        .absolute(snapshot.feed_no_session_socket);
    ISLAND_CHANGED_DEDUPLICATED
        .handle([])
        .absolute(snapshot.feed_deduplicated);
    FEED_UNDECODABLE
        .handle([])
        .absolute(snapshot.feed_undecodable);
    FEED_PUBLISH_DROPPED
        .handle([])
        .absolute(snapshot.feed_publish_dropped);
    FEED_ASSIGNMENT_COALESCED
        .handle([])
        .absolute(snapshot.feed_assignment_coalesced);
    FEED_ASSIGNMENT_OVERSIZED
        .handle([])
        .absolute(snapshot.feed_assignment_oversized);
    SOCKET_WRITE_TIMEOUT
        .handle([])
        .absolute(snapshot.socket_write_timeout);
    SOCKET_ASSIGNMENTS_WRITTEN
        .handle([])
        .absolute(snapshot.socket_assignments_written);
    FEED_ASSIGNMENT_FULL
        .handle([])
        .absolute(snapshot.feed_assignment_full);
    ISLAND_CHANGED_DROPPED_CLOSE
        .handle([])
        .absolute(state.feed.dropped_close_count());
}
/// The feed counters are appended, never reordered: the byte-exact shape assertions upstream
/// parity keeps are written against the first four fields.
#[derive(Serialize)]
struct HealthResp {
    healthy: bool,
    uptime_secs: i64,
    peers_total: Option<usize>,
    islands_total: usize,
    #[serde(flatten)]
    counters: ConnectorCounters,
}

/// Both the scrape and HTTP diagnostics reuse the existing feed and socket counters.
#[derive(Serialize)]
struct ConnectorCounters {
    feed_connected: bool,
    feed_delivered: u64,
    feed_no_session_socket: u64,
    feed_deduplicated: u64,
    feed_undecodable: u64,
    feed_publish_dropped: u64,
    feed_assignment_coalesced: u64,
    feed_assignment_oversized: u64,
    socket_write_timeout: u64,
    socket_assignments_written: u64,
    feed_assignment_full: u64,
}

/// `peers_total` counts the peers `/comms/peers` lists (the Genesis members of the population
/// view), `null` while the view is unavailable: unknown, not zero. `islands_total` counts every
/// island in Pulse's topology.
fn health(s: &AppState) -> HealthResp {
    let population = s.statistics.population().read();
    HealthResp {
        healthy: true,
        uptime_secs: uptime_secs(s),
        // The placed Genesis members, one per wallet: what `/comms/peers` lists.
        peers_total: (population.state() != crate::population::State::Unavailable).then(|| {
            population
                .parcel_counts(&crate::population::Realm::Genesis)
                .iter()
                .map(|(_, count)| count)
                .sum()
        }),
        islands_total: s.statistics.public_island_count(),
        counters: counters(s),
    }
}

fn uptime_secs(s: &AppState) -> i64 {
    i64::try_from(s.started_at.elapsed().as_secs()).unwrap_or(i64::MAX)
}

fn counters(s: &AppState) -> ConnectorCounters {
    ConnectorCounters {
        feed_connected: s.outbox.is_linked(),
        feed_delivered: s.feed.delivered_count(),
        feed_no_session_socket: s.feed.no_session_socket_count(),
        feed_deduplicated: s.feed.deduplicated_count(),
        feed_undecodable: s.feed.undecodable_count(),
        feed_publish_dropped: s.outbox.dropped(),
        feed_assignment_coalesced: s.feed.coalesced_count(),
        feed_assignment_oversized: s.feed.assignment_oversized_count(),
        socket_write_timeout: s.feed.socket_write_timeout_count(),
        socket_assignments_written: s.feed.socket_assignments_written_count(),
        feed_assignment_full: s.feed.assignment_full_count(),
    }
}

pub(super) fn diagnostics(s: &AppState) -> String {
    crate::stats::render::json(&health(s))
}
