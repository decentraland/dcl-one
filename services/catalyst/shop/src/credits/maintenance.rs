//! The `credits-fulfillment-maintenance` job: each tick expires stale credit
//! authorizations (`credits.authorizations`, the expiry bound of
//! `usage::expiry_bound_sql`), queues the alerts that expiry shows
//! (`alerts::expiry_ctes`) and purges expired notification records and NAME
//! routes (`credits.name_routes`), in one statement ([`TICK_SQL`]). A route is
//! purged a day past its expiry and only once the CreditUsed index of its chain
//! and manager has folded past that expiry (`usage::fold_bound_sql`, the
//! credits' own bound), so an execution is never indexed after its route is
//! gone: with no index, or one of another manager, no route is purged. Every
//! node runs it; one process at a time holds the lease.

use std::time::Duration;

use sqlx::Row;

use super::errors::ApiError;
use super::metrics::{self, Pledge};
use super::store::{Credits, now};
use crate::jobs::{Jobs, PeriodicCfg};

/// The job's lease name.
pub const JOB_NAME: &str = "credits-fulfillment-maintenance";

/// Keep expired NAME routes for at least one day.
pub const ROUTE_PURGE_AFTER: chrono::Duration = chrono::Duration::days(1);
/// Rows one tick purges at most, so the sweep never holds a long lock.
pub const PURGE_BATCH: i64 = 5_000;

/// Expire stale authorizations, enqueue their alerts, and purge expired records.
pub(crate) static TICK_SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!("WITH {}, notices_purged AS (
        DELETE FROM credits.iap_notifications WHERE ctid = ANY (ARRAY(
            SELECT ctid FROM credits.iap_notifications WHERE signed_at < $5 ORDER BY signed_at LIMIT $3)) RETURNING 1),
        routes_purged AS (
        DELETE FROM credits.name_routes WHERE ctid = ANY (ARRAY(
            SELECT ctid FROM credits.name_routes
            WHERE chain_id = $4::bigint AND expires_at < LEAST($2, {})
            ORDER BY expires_at LIMIT $3)) RETURNING 1)
        SELECT count(*) FILTER (WHERE status='expired') AS expired,
               count(*) FILTER (WHERE status='released') AS released,
               (SELECT count(*) FROM submitted_unconsumed) + (SELECT count(*) FROM repeated_expiry) AS alerted,
               (SELECT count(*) FROM routes_purged) AS routes_purged FROM expired",
        super::alerts::expiry_ctes("$1", "$4"),
        super::usage::fold_bound_sql("$1", "$4", "credits.name_routes.manager"))
});

/// Registers the expiry handler: one fleet-wide pass every `interval` (at least a
/// second); a failing pass is reported through the job trace, never fatal.
pub fn spawn(credits: Credits, jobs: &Jobs, interval: Duration) {
    jobs.register_expiry(
        JOB_NAME,
        PeriodicCfg::every(interval.max(Duration::from_secs(1))),
        move |_| {
            let credits = credits.clone();
            async move {
                run_once(&credits).await?;
                Ok(())
            }
        },
    );
}

/// One tick.
pub async fn run_once(credits: &Credits) -> Result<(), ApiError> {
    let now = now();
    let row = sqlx::query(TICK_SQL.as_str())
        .bind(now)
        .bind(now - ROUTE_PURGE_AFTER)
        .bind(PURGE_BATCH)
        .bind(credits.usage_chain)
        .bind(now - chrono::Duration::seconds(super::apple::NOTIFICATION_RECORD_SECS))
        .fetch_one(&credits.pool)
        .await?;
    let expired: i64 = row.get("expired");
    let released: i64 = row.get("released");
    let alerted: i64 = row.get("alerted");
    let routes_purged: i64 = row.get("routes_purged");
    metrics::pledges(Pledge::Expired, u64::try_from(expired).unwrap_or(0));
    metrics::pledges(Pledge::Released, u64::try_from(released).unwrap_or(0));
    if expired > 0 || released > 0 {
        tracing::info!(
            expired,
            released,
            "swept stale credit authorizations to 'expired' and 'released'"
        );
    }
    if alerted > 0 {
        crate::jobs::notify(&credits.pool, super::alerts::WAKE).await;
        tracing::warn!(alerted, "the expiry sweep queued credits alerts");
    }
    if routes_purged > 0 {
        tracing::info!(routes_purged, "purged expired NAME routes");
    }
    Ok(())
}
