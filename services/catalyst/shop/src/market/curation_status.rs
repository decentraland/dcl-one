//! The state of the Polygon committee curations for `/v1/indexes`, and the
//! published projection its counts are read from.
//!
//! The collections walk stores each curation event with its transaction, and
//! the collections gate resolves the curator
//! ([`super::collections_index::resolve_curators_until`]). An event with no
//! stored transaction (`rowless`), or one resolved with no curator before the
//! strict rule (`unchecked`), is not resolved again: its collection reads as
//! unknown until an operator rebuilds the `collections` index.

use std::collections::HashMap;
use std::time::Duration;

// Tokio's clock, so a paused test clock drives every deadline here.
use tokio::time::Instant;

use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};

use super::chain_walk::ChainNet;
use crate::chain_index::curations;
use crate::shared::postgres::bound_statement;

/// [`bound_statement`] by a deadline on this module's clock.
async fn bound_by(conn: &mut PgConnection, deadline: Instant) -> sqlx::Result<()> {
    bound_statement(conn, deadline.into_std()).await
}

/// Reuse counts briefly. A missing projection can require a full replay.
const STATUS_FOR: Duration = Duration::from_secs(30);

/// One deadline covers the slot, pool acquisition and all SQL.
const STATUS_WITHIN: Duration = Duration::from_secs(2);

/// First retry delay. Persistent failures back off to [`STATUS_FOR`].
#[cfg(not(test))]
const STATUS_FAILED_FOR: Duration = Duration::from_secs(5);
#[cfg(test)]
const STATUS_FAILED_FOR: Duration = Duration::from_secs(1);

/// Counts and timing for one database and collection walk.
struct Snapshot {
    at: Instant,
    walk: (i64, i64, Option<i64>),
    value: Value,
}

#[derive(Default)]
struct StatusCache {
    last: Option<Snapshot>,
    failure: Option<FailedRecount>,
}

struct FailedRecount {
    retry_at: Instant,
    delay: Duration,
}

impl StatusCache {
    fn record_failure(&mut self) {
        let delay = self.failure.as_ref().map_or(STATUS_FAILED_FOR, |last| {
            last.delay.saturating_mul(2).min(STATUS_FOR)
        });
        self.failure = Some(FailedRecount {
            retry_at: Instant::now() + delay,
            delay,
        });
        self.last = None;
    }
}

type StatusSlot = std::sync::Arc<tokio::sync::RwLock<StatusCache>>;
static STATUS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, StatusSlot>>> =
    std::sync::LazyLock::new(Default::default);

/// Coalesce concurrent status reads per database. Each successful answer
/// checks the current walk in PostgreSQL, including on a cache hit.
pub async fn status(pool: &PgPool) -> Value {
    let deadline = Instant::now() + STATUS_WITHIN;
    let slot = STATUS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entry(status_key(&pool.connect_options()))
        .or_default()
        .clone();
    status_at(pool, deadline, &slot).await
}

async fn status_at(pool: &PgPool, deadline: Instant, slot: &StatusSlot) -> Value {
    loop {
        let observed = match tokio::time::timeout_at(deadline, slot.read()).await {
            Ok(cache) => cache.last.as_ref().map(|last| last.at),
            Err(_) => return unknown_status(),
        };
        if observed.is_some_and(|at| at.elapsed() < STATUS_FOR) {
            let validate = async {
                let mut tx = pool.begin().await?;
                bound_by(&mut tx, deadline).await?;
                let cursor = status_cursor(&mut *tx).await?;
                tx.commit().await?;
                Ok::<_, sqlx::Error>(cursor)
            };
            let Ok(Ok(cursor)) = tokio::time::timeout_at(deadline, validate).await else {
                return unknown_status();
            };
            if let Some((owner, epoch, through, chain, _)) = cursor {
                let Ok(cache) = tokio::time::timeout_at(deadline, slot.read()).await else {
                    return unknown_status();
                };
                if let Some(value) = cached_status(&cache, (owner, epoch, chain), through) {
                    return value;
                }
            }
        }
        let Ok(mut cache) = tokio::time::timeout_at(deadline, slot.write()).await else {
            return unknown_status();
        };
        if cache
            .failure
            .as_ref()
            .is_some_and(|failure| Instant::now() < failure.retry_at)
        {
            return unknown_status();
        }
        // Another caller may have completed a recount while we waited.
        // Validate that snapshot on the concurrent read path. Otherwise
        // each waiting caller starts a transaction under the writer lock.
        if cache.last.as_ref().map(|last| last.at) != observed {
            continue;
        }
        return read_status_or_unknown(pool, deadline, &mut cache).await;
    }
}

#[cfg(test)]
pub(super) async fn benchmark_two_replicas(pool: &PgPool) {
    let second = sqlx::postgres::PgPoolOptions::new()
        .max_connections(3)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let (a, b) = (StatusSlot::default(), StatusSlot::default());
    for cold in [true, false] {
        let mut samples = vec![];
        for _ in 0..20 {
            if cold {
                *a.write().await = StatusCache::default();
                *b.write().await = StatusCache::default();
            }
            let start = Instant::now();
            let deadline = start + STATUS_WITHIN;
            let (left, right) = tokio::join!(
                status_at(pool, deadline, &a),
                status_at(&second, deadline, &b)
            );
            samples.push(start.elapsed());
            for value in [left, right] {
                assert_eq!(value["rowless"], 50000, "{value}");
            }
        }
        samples.sort();
        eprintln!(
            "curation pair cold={cold} p50 {:?} p95 {:?}",
            samples[9], samples[18]
        );
    }
}

/// The database a pool's connections reach, as a status slot's key: the
/// endpoint (host, port, socket directory), role and database name. With no
/// name given, the driver sends none and PostgreSQL connects to the
/// database named after the user, so that is the name.
fn status_key(options: &sqlx::postgres::PgConnectOptions) -> String {
    format!(
        "{:?}@{}:{}{}/{}",
        options.get_username(),
        options.get_host(),
        options.get_port(),
        options
            .get_socket()
            .map(|socket| format!(" {}", socket.display()))
            .unwrap_or_default(),
        options
            .get_database()
            .unwrap_or_else(|| options.get_username())
    )
}

#[cfg(test)]
pub(super) async fn read_status(pool: &PgPool) -> Value {
    read_status_or_unknown(
        pool,
        Instant::now() + STATUS_WITHIN,
        &mut StatusCache::default(),
    )
    .await
}

async fn read_status_or_unknown(
    pool: &PgPool,
    deadline: Instant,
    cache: &mut StatusCache,
) -> Value {
    match tokio::time::timeout_at(deadline, status_snapshot(pool, deadline, cache)).await {
        Ok(Ok(value)) => {
            cache.failure = None;
            return value;
        }
        Ok(Err(e)) => tracing::warn!(error = %e, "curation status unavailable"),
        Err(_) => tracing::warn!("curation status timed out"),
    }
    cache.record_failure();
    unknown_status()
}

/// The status with every count unknown, and so `stale`: every answer
/// carries `stale`, `computedAt` and `ageSeconds`, whichever path gave it.
fn unknown_status() -> Value {
    json!({
        "through": null, "rowless": null, "unresolved": null, "unchecked": null,
        "unknownCollections": null, "reasons": null,
        "computedAt": null, "ageSeconds": null, "stale": true,
    })
}

// The walk token alone cannot validate a same-epoch rewind. Read height,
// chain identity and both token fields in a single statement.
async fn status_cursor<'e>(
    executor: impl sqlx::PgExecutor<'e>,
) -> sqlx::Result<Option<(i64, i64, Option<i64>, Option<i64>, String)>> {
    sqlx::query_as::<_, (i64, i64, Option<i64>, Option<i64>, String)>(
        r#"SELECT c.owner_generation, COALESCE(w.epoch, 0), c.last_block, c.chain_id,
             to_char(timezone('UTC', now()), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
           FROM shop.chain_cursor c LEFT JOIN shop.collection_walk w ON w.network=c.network
           WHERE c.indexer=$1 AND c.network=$2"#,
    )
    .bind(super::chain_walk::INDEXER_COLLECTIONS)
    .bind(ChainNet::Matic.db_name())
    .fetch_optional(executor)
    .await
}

fn cached_status(
    cache: &StatusCache,
    walk: (i64, i64, Option<i64>),
    through: Option<i64>,
) -> Option<Value> {
    if let Some(last) = &cache.last
        && last.walk == walk
        && last.at.elapsed() < STATUS_FOR
        && through.is_some_and(|height| last.value["through"].as_i64().is_some_and(|n| n <= height))
    {
        let mut value = last.value.clone();
        value["ageSeconds"] = json!(last.at.elapsed().as_secs());
        return Some(value);
    }
    None
}

async fn status_snapshot(
    pool: &PgPool,
    deadline: Instant,
    cache: &mut StatusCache,
) -> anyhow::Result<Value> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    bound_by(&mut tx, deadline).await?;
    let at = Instant::now();
    let Some((owner, epoch, through, chain, computed)) = status_cursor(&mut *tx).await? else {
        cache.last = None;
        tx.commit().await?;
        return Ok(unknown_status());
    };
    let walk = (owner, epoch, chain);
    if let Some(value) = cached_status(cache, walk, through) {
        tx.commit().await?;
        return Ok(value);
    }
    cache.last = None;
    let chain = chain.unwrap_or_else(|| ChainNet::Matic.chain_id());
    let mut value = count(&mut tx, deadline, through, chain).await?.json();
    tx.commit().await?;
    if through.is_some() {
        value["computedAt"] = json!(computed);
        value["ageSeconds"] = json!(at.elapsed().as_secs());
        cache.last = Some(Snapshot {
            at,
            walk,
            value: value.clone(),
        });
    }
    Ok(value)
}

/// Everything the status counts, read on one snapshot: the collections
/// cursor (`through`), the [`curations::RepairCounts`] at or below it, and
/// why the unresolved rows' last reads settled nothing. Each statement is
/// bounded server side by the time left until `deadline`.
struct Counted {
    through: Option<i64>,
    counts: Option<curations::RepairCounts>,
    reasons: Value,
}

async fn count(
    tx: &mut PgConnection,
    deadline: Instant,
    through: Option<i64>,
    chain: i64,
) -> anyhow::Result<Counted> {
    let counts = match through {
        Some(through) => {
            bound_by(&mut *tx, deadline).await?;
            Some(curations::repair_counts(&mut *tx, chain, through).await?)
        }
        None => None,
    };
    let reasons =
        super::collections_index::unsettled_reasons(&mut *tx, deadline.into_std()).await?;
    Ok(Counted {
        through,
        counts,
        reasons,
    })
}

impl Counted {
    /// The snapshot adds timing only when a cursor supports the counts.
    fn json(&self) -> Value {
        let (through, counts) = (self.through, self.counts);
        json!({
            "through": through,
            "rowless": counts.map(|c| c.rowless),
            "unresolved": counts.map(|c| c.unresolved),
            "unchecked": counts.map(|c| c.unchecked),
            "unknownCollections": counts.map(|c| c.unknown_collections),
            "reasons": through.map(|_| self.reasons.clone()),
            "computedAt": null,
            "ageSeconds": null,
            "stale": counts.is_none(),
        })
    }
}

const PROJECTION_WITHIN: Duration = Duration::from_secs(10);

/// Keep the independent live repair projection current even when nobody
/// requests diagnostics. Readers replay dirty collections on any failure.
pub(super) async fn publish_debt(pool: &PgPool) -> anyhow::Result<()> {
    let deadline = Instant::now() + PROJECTION_WITHIN;
    let result = tokio::time::timeout_at(deadline, async {
        let mut tx = pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SET LOCAL synchronous_commit = local")
            .execute(&mut *tx)
            .await?;
        curations::refresh_repair_debt(&mut tx, ChainNet::Matic.chain_id(), deadline.into_std())
            .await?;
        tx.commit().await
    })
    .await?;
    match result {
        Err(error)
            if matches!(
                error.as_database_error().and_then(|e| e.code()).as_deref(),
                Some("40001" | "40P01")
            ) =>
        {
            tracing::debug!(%error, "curation repair publication conflicted with another writer");
            Ok(())
        }
        other => Ok(other?),
    }
}

/// At startup of a process that walks the Polygon collections: one error while
/// events are left that only a rebuild of the index settles. The gate reads the
/// unresolved ones again, so they are not counted.
pub(super) async fn report_rebuild_owed(pool: &PgPool) {
    let deadline = Instant::now() + PROJECTION_WITHIN;
    let read = tokio::time::timeout_at(deadline, async {
        let mut tx = pool.begin().await?;
        bound_by(&mut tx, deadline).await?;
        let Some((_, _, Some(through), chain, _)) = status_cursor(&mut *tx).await? else {
            return Ok(curations::RepairCounts::default());
        };
        let chain = chain.unwrap_or_else(|| ChainNet::Matic.chain_id());
        bound_by(&mut tx, deadline).await?;
        curations::repair_counts(&mut tx, chain, through).await
    });
    match read.await {
        Ok(Ok(counts)) if counts.rowless + counts.unchecked > 0 => tracing::error!(
            rowless = counts.rowless,
            unchecked = counts.unchecked,
            "collections matic: some curations stay unknown until an operator rebuilds the \
             `collections` index (DATABASE.md, \"What only a rebuild settles\")"
        ),
        Ok(Ok(_)) => {}
        Ok(Err(error)) => {
            tracing::warn!(%error, "collections matic: the startup count of unsettled curations failed")
        }
        Err(_) => {
            tracing::warn!("collections matic: the startup count of unsettled curations timed out")
        }
    }
}

#[cfg(test)]
mod tests;
