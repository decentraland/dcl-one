//! The `credits-fulfillment-maintenance` job: each tick expires stale credit
//! authorizations (`credits.authorizations`, the expiry bound of
//! `usage::expiry_bound_sql`), queues the alerts that expiry shows
//! (`alerts::expiry_ctes`) and purges expired captcha challenges, in one
//! statement ([`TICK_SQL`]). Every node runs it; one process at a time holds
//! the lease.

use std::time::Duration;

use sqlx::Row;

use super::errors::ApiError;
use super::metrics::{self, Pledge};
use super::store::{Credits, now};
use crate::jobs::{Jobs, PeriodicCfg};

/// The job's lease name.
pub const JOB_NAME: &str = "credits-fulfillment-maintenance";

/// Captcha challenges older than this past their expiry are purged by the
/// tick (consumed and expired rows accumulate one per `GET /captcha`;
/// nothing reads them after expiry).
pub const CAPTCHA_PURGE_AFTER: chrono::Duration = chrono::Duration::days(1);
/// Rows one tick purges at most, so the sweep never holds a long lock.
pub const CAPTCHA_PURGE_BATCH: i64 = 5_000;

/// Expire stale authorizations, enqueue their alerts, and purge expired captchas.
pub(crate) static TICK_SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    format!("WITH {}, purged AS (
        DELETE FROM credits.captcha_challenges WHERE ctid = ANY (ARRAY(
            SELECT ctid FROM credits.captcha_challenges WHERE expires_at < $2 ORDER BY expires_at LIMIT $3)) RETURNING 1)
        SELECT count(*) FILTER (WHERE status='expired') AS expired,
               count(*) FILTER (WHERE status='released') AS released,
               (SELECT count(*) FROM submitted_unconsumed) + (SELECT count(*) FROM repeated_expiry) AS alerted,
               (SELECT count(*) FROM purged) AS captcha_purged FROM expired",
        super::alerts::expiry_ctes("$1", "$4"))
});

/// Starts the job: one fleet-wide pass every `interval` (at least a
/// second); a failing pass is reported through the job trace, never fatal.
pub fn spawn(credits: Credits, jobs: &Jobs, interval: Duration) {
    jobs.spawn_periodic_leased(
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
        .bind(now - CAPTCHA_PURGE_AFTER)
        .bind(CAPTCHA_PURGE_BATCH)
        .bind(credits.usage_chain)
        .fetch_one(&credits.pool)
        .await?;
    let expired: i64 = row.get("expired");
    let released: i64 = row.get("released");
    let alerted: i64 = row.get("alerted");
    let captcha_purged: i64 = row.get("captcha_purged");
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
        tracing::warn!(alerted, "the expiry sweep queued credits alerts");
    }
    if captcha_purged > 0 {
        tracing::info!(captcha_purged, "purged expired captcha challenges");
    }
    Ok(())
}
