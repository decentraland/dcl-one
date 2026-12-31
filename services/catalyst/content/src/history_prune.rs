//! The content history prune: a node drops the deployments no
//! pointer is served by any more (superseded by a newer entity over the
//! same pointers, or unpublished), their `content_files` rows and the blobs
//! nothing else names, once they have been out of `active_pointers` for the
//! grace period. `failed_deployments`, `processed_snapshots` and the cursors
//! are never touched, and a scene `local_entities` names (this node's own
//! scene, tombstoned or not) is never pruned, nor is a row such a scene
//! superseded. A wearable or an emote this node accepted itself also has a
//! `local_entities` row; it is pruned as a peer's is once superseded, and its
//! provenance row goes with it in the same transaction, so `local_entities`
//! names scenes and the wearables and emotes that still have a deployment.
//!
//! Peer sync does not need the history rows to stay correct. Its only
//! already-known probe is `sync_deployer::is_entity_deployed` (and its
//! batched form, `deployed_entity_ids`), a read of the same table, so a pruned
//! entity a peer offers again is fetched once more and lands as a superseded row:
//! the pointer succession in `sync_deployer::flush_batch` never moves a
//! pointer back to an older entity it has a newer row for, and the next pass
//! prunes the row again. On a parcel no scene serves, the newest superseded
//! scene stays, since its row is what keeps an older scene off that parcel.
//! A peer's snapshots list only its active entities and the pointer-changes
//! feed resumes from the last durable cursor, so the grace period (hours)
//! covers what a restart can replay (minutes); the cost of a re-offer is a
//! download, never a wrong pointer.
//!
//! Pruning is the operator's choice (`CONTENT_HISTORY_PRUNE_ENABLED`),
//! independent of `CONTENT_WRITES_ENABLED`. Local scenes and the rows they
//! superseded always stay; every other superseded version, local or peer,
//! goes, except the newest scene of an empty parcel. Peers only need the active entity, and only scenes can be unpublished.
//!
//! Superseded at: a row has no such column; it is the later of the row's own
//! `local_timestamp` (a late replay lands already superseded) and its
//! `deleter_deployment`'s (the newer entity landing is what superseded it),
//! falling back to the row's own when the deleter row is gone.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context as _;
use dcl_metrics::counter;
use serde::Serialize;
use sqlx::PgPool;
use tokio_util::sync::CancellationToken;

use crate::config::Config;
use crate::jobs::{PeriodicCfg, PeriodicGroup};
use crate::storage::{Storage, gc};

pub const JOB_NAME: &str = "content-history-prune";

/// Pause between two batches of one pass, so serving traffic and the sync
/// flushes get the pool back in between.
pub const DEFAULT_PAUSE_BETWEEN_BATCHES: Duration = Duration::from_millis(100);

/// Upper bound on the random delay before the first pass after a start.
const FIRST_PASS_JITTER: Duration = Duration::from_secs(600);

/// Ids one candidate select covers. A select bounded to a window walks at most
/// this many rows by primary key, so a table whose rows are all active costs a
/// short statement per window instead of one scan to the end of the table
/// (1.19 M rows took 11 s on the deployed host, past sqlx's 1 s slow-statement line).
const ID_WINDOW: i32 = 50_000;

/// Prometheus series over the `metrics` facade (the `content_` prefix),
/// rendered at 0 when the job starts.
pub const DEPLOYMENTS_PRUNED: &str = "content_history_prune_deployments_total";
pub const CONTENT_FILES_PRUNED: &str = "content_history_prune_content_files_total";
pub const BLOBS_UNLINKED: &str = "content_history_prune_blobs_total";
pub const BLOBS_KEPT: &str = "content_history_prune_blobs_kept_total";
pub const BLOB_FAILURES: &str = "content_history_prune_blob_failures_total";
pub const BYTES_FREED: &str = "content_history_prune_bytes_total";
pub const SERIES: [&str; 6] = [
    DEPLOYMENTS_PRUNED,
    CONTENT_FILES_PRUNED,
    BLOBS_UNLINKED,
    BLOBS_KEPT,
    BLOB_FAILURES,
    BYTES_FREED,
];

#[derive(Debug, Clone)]
pub struct PruneOptions {
    /// `CONTENT_HISTORY_PRUNE_ENABLED`.
    pub enabled: bool,
    /// How long a row stays after it left `active_pointers`
    /// (`CONTENT_HISTORY_PRUNE_GRACE_HOURS`).
    pub grace: Duration,
    /// Deployments deleted per transaction (`CONTENT_HISTORY_PRUNE_BATCH`);
    /// a full batch continues within its id window, a short one moves the
    /// pass to the next window.
    pub batch: usize,
    pub pause_between_batches: Duration,
    /// Pause between two passes (`CONTENT_HISTORY_PRUNE_INTERVAL_HOURS`).
    pub interval: Duration,
    /// `GLOBAL_SCENES_URN`: scenes whose files are never unlinked.
    pub global_scenes_urn: Vec<String>,
    /// How long an unlink batch waits for the exclusive store lock before the
    /// pass defers ([`gc::STORE_LOCK_TIMEOUT`]).
    pub store_lock_wait: Duration,
    /// How long a batch pauses before its next hold ([`gc::HOLD_GAP`]).
    pub hold_gap: Duration,
}

impl PruneOptions {
    pub fn from_config(config: &Config) -> Self {
        Self {
            enabled: config.content.content_history_prune_enabled,
            grace: Duration::from_secs(
                config
                    .content
                    .content_history_prune_grace_hours
                    .saturating_mul(3600),
            ),
            batch: config.content.content_history_prune_batch.max(1),
            pause_between_batches: DEFAULT_PAUSE_BETWEEN_BATCHES,
            interval: Duration::from_secs(
                config
                    .content
                    .content_history_prune_interval_hours
                    .max(1)
                    .saturating_mul(3600),
            ),
            global_scenes_urn: config
                .worlds_content
                .global_scenes_urn
                .as_deref()
                .map(|r| r.split_whitespace().map(str::to_string).collect())
                .unwrap_or_default(),
            store_lock_wait: gc::STORE_LOCK_TIMEOUT,
            hold_gap: gc::HOLD_GAP,
        }
    }

    /// Why a pass would not run; `None` when it runs.
    pub fn skip_reason(&self) -> Option<&'static str> {
        (!self.enabled).then_some("CONTENT_HISTORY_PRUNE_ENABLED=false")
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneReport {
    /// Why the pass did not run; `None` when it ran.
    pub skipped: Option<String>,
    /// Transactions that deleted at least one row.
    pub batches: u64,
    pub deployments: u64,
    pub content_files: u64,
    /// Distinct blobs unlinked from the store (content files and the
    /// pruned entities' own files).
    pub blobs: u64,
    /// Blobs of pruned rows kept because a row of some domain still names them.
    pub blobs_kept: u64,
    /// Unlink failures, logged; the collector (`storage::gc`) sees the file again.
    pub blob_failures: u64,
    /// Bytes the unlinked blobs held (0 for a blob whose size could not be read).
    pub bytes: u64,
    pub elapsed_ms: u64,
}

/// The candidates of one batch: not the active entity of any pointer, not
/// this node's own scene nor superseded by one, not a superseded scene with an empty parcel
/// its deleter leaves uncovered (a deleter with none of its own covers nothing: it can go
/// first), and out of `active_pointers` for longer than the grace;
/// keyset-paged on id inside one `ID_WINDOW`, rows a concurrent flush holds
/// are left for the next pass. `$1` last id seen, `$2` grace in seconds,
/// `$3` batch, `$4` the window's last id.
const SELECT_CANDIDATES_SQL: &str = "SELECT d.id, d.entity_id \
     FROM content.deployments d \
     LEFT JOIN content.deployments newer ON newer.id = d.deleter_deployment \
     WHERE d.id > $1 AND d.id <= $4 \
       AND NOT EXISTS (SELECT 1 FROM content.active_pointers ap WHERE ap.entity_id = d.entity_id) \
       AND (d.entity_type <> 'scene' \
            OR (NOT EXISTS (SELECT 1 FROM content.local_entities le WHERE le.entity_id = d.entity_id) \
                AND NOT EXISTS (SELECT 1 FROM content.local_entities le WHERE le.entity_id = newer.entity_id) \
                AND (d.deleter_deployment IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(d.entity_pointers) p \
                    WHERE NOT EXISTS (SELECT 1 FROM content.active_pointers ap WHERE ap.pointer = p) \
                      AND (newer.deleter_deployment IS NOT NULL AND p = ANY(newer.entity_pointers)) IS NOT TRUE)))) \
       AND GREATEST(d.local_timestamp, COALESCE(newer.local_timestamp, d.local_timestamp)) \
           < timezone('UTC', now()) - ($2::bigint * interval '1 second') \
     ORDER BY d.id \
     LIMIT $3 \
     FOR UPDATE OF d SKIP LOCKED";

struct Batch {
    /// The largest id the select returned (the next batch starts after it).
    last_id: Option<i32>,
    found: usize,
    deployments: u64,
    content_files: u64,
    /// The pruned rows' content hashes and entity ids, distinct.
    keys: Vec<String>,
}

/// One transaction: the batch's `content_files` rows go (their hashes
/// collected), then the deployment rows and the provenance rows of the same
/// entities. A candidate with a provenance row is never a scene
/// ([`SELECT_CANDIDATES_SQL`]), so no scene's row, tombstone included, is deleted.
async fn prune_batch(
    pool: &PgPool,
    after_id: i32,
    until_id: i32,
    grace_secs: i64,
    batch: usize,
) -> anyhow::Result<Batch> {
    let mut tx = pool.begin().await?;
    let rows: Vec<(i32, String)> = sqlx::query_as(SELECT_CANDIDATES_SQL)
        .bind(after_id)
        .bind(grace_secs)
        .bind(i64::try_from(batch).unwrap_or(i64::MAX))
        .bind(until_id)
        .fetch_all(&mut *tx)
        .await?;
    if rows.is_empty() {
        tx.commit().await?;
        return Ok(Batch {
            last_id: None,
            found: 0,
            deployments: 0,
            content_files: 0,
            keys: Vec::new(),
        });
    }
    let ids: Vec<i32> = rows.iter().map(|(id, _)| *id).collect();
    let hashes: Vec<String> = sqlx::query_scalar(
        "DELETE FROM content.content_files WHERE deployment = ANY($1) RETURNING content_hash",
    )
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?;
    let deleted = sqlx::query("DELETE FROM content.deployments WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let entity_ids: Vec<&str> = rows
        .iter()
        .map(|(_, entity_id)| entity_id.as_str())
        .collect();
    sqlx::query("DELETE FROM content.local_entities WHERE entity_id = ANY($1)")
        .bind(&entity_ids)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let content_files = hashes.len() as u64;
    let mut keys: Vec<String> = hashes;
    keys.extend(rows.iter().map(|(_, entity_id)| entity_id.clone()));
    keys.sort();
    keys.dedup();
    Ok(Batch {
        last_id: ids.iter().copied().max(),
        found: rows.len(),
        deployments: deleted,
        content_files,
        keys,
    })
}

/// Unlinks `key`, answering the bytes it held (0 when the size could not be
/// read; a missing file is not an error).
async fn unlink(
    batch: &gc::UnlinkBatch<'_>,
    conn: &mut sqlx::PgConnection,
    key: &str,
) -> Result<u64, crate::storage::StorageError> {
    let size = batch
        .storage()
        .file_info_on(conn, key)
        .await?
        .map(|info| info.size)
        .unwrap_or(0);
    batch.delete(key).await?;
    Ok(size)
}

/// The keys of a pruned batch that no domain names any more are unlinked;
/// the reference check runs right before the unlink, after the rows are gone,
/// under the exclusive store lock, in holds bounded as the collector's
/// ([`gc::hold_spent`]). Every content writer that commits a
/// deployment (local deploys, the peer-sync and read-through flush) takes its
/// shared side and checks there that the files it names are stored, so a
/// blob such a writer reuses is either named by its committed rows here or
/// found gone by that writer, which then does not commit it. Shutdown ends the batch at a pause:
/// the collector takes the files left.
async fn unlink_unreferenced(
    pool: &PgPool,
    storage: &Storage,
    opts: &PruneOptions,
    cancel: Option<&CancellationToken>,
    keys: &[String],
    report: &mut PruneReport,
) -> anyhow::Result<()> {
    if keys.is_empty() {
        return Ok(());
    }
    // Holds as the collector's: each ends once spent and takes at most twice what the last settled.
    let (mut rest, mut size) = (keys, gc::UNLINK_BATCH);
    let pins = gc::Pins::new(storage, &opts.global_scenes_urn);
    while !rest.is_empty() {
        let batch = pins.admit_unlink().await.context(StorageUnavailable)?;
        let mut lock = gc::lock_store_exclusive_within(pool, opts.store_lock_wait).await?;
        let started = std::time::Instant::now();
        let held = &rest[..rest.len().min(size)];
        let referenced: HashSet<String> = gc::referenced_among_on(&mut lock, pins, held).await?;
        let mut settled = 0;
        for key in held {
            if gc::hold_spent(started, settled) {
                break;
            }
            settled += 1;
            if referenced.contains(key) {
                report.blobs_kept += 1;
                continue;
            }
            match unlink(&batch, &mut lock, key).await {
                Err(crate::storage::StorageError::Authority(error)) => return Err(error.into()),
                Ok(bytes) => {
                    report.blobs += 1;
                    report.bytes += bytes;
                }
                Err(e) => {
                    report.blob_failures += 1;
                    tracing::warn!(key = %key, error = %e, "content history prune: could not unlink a blob");
                }
            }
        }
        lock.commit().await?;
        rest = &rest[settled..];
        size = (settled * 2).min(gc::UNLINK_BATCH);
        if !rest.is_empty() {
            let pause = tokio::time::sleep(opts.hold_gap);
            let stopped = match cancel {
                Some(cancel) => cancel.run_until_cancelled(pause).await.is_none(),
                None => {
                    pause.await;
                    false
                }
            };
            if stopped {
                break;
            }
        }
    }
    Ok(())
}

/// One pass: id windows of `ID_WINDOW` from 0 to the table's largest id at
/// the start, each select bounded to its window; a full batch continues
/// inside the window, a short one moves on. The token fires and the report
/// covers what ran. `Ok` with `skipped` set when the options refuse the run.
/// A pass that ran counts as a collection run (`dcl_content_garbage_collection_*`).
async fn run(
    pool: &PgPool,
    storage: &Storage,
    opts: &PruneOptions,
    cancel: Option<&CancellationToken>,
) -> anyhow::Result<PruneReport> {
    let started = Instant::now();
    let result = pass(pool, storage, opts, cancel, started).await;
    let cancelled = cancel.is_some_and(CancellationToken::is_cancelled);
    if let Some(outcome) = run_outcome(&result, cancelled) {
        crate::series::gc_run(outcome);
    }
    result
}

/// Distinguish failed availability checks from reference and authority errors.
#[derive(Debug, thiserror::Error)]
#[error("storage unavailable for history pruning")]
struct StorageUnavailable;

/// How a pass counts: `success`, `deferred` for unavailable storage or a busy lock, `error`
/// on any other failure; a pass the options refused or that stopped for shutdown, not at all.
fn run_outcome(result: &anyhow::Result<PruneReport>, cancelled: bool) -> Option<&'static str> {
    match result {
        Ok(report) if report.skipped.is_some() || cancelled => None,
        Ok(_) => Some("success"),
        Err(e) if e.is::<StorageUnavailable>() => Some("deferred"),
        Err(e) if matches!(e.downcast_ref(), Some(gc::GcError::LockTimeout)) => Some("deferred"),
        Err(_) => Some("error"),
    }
}

async fn pass(
    pool: &PgPool,
    storage: &Storage,
    opts: &PruneOptions,
    cancel: Option<&CancellationToken>,
    started: Instant,
) -> anyhow::Result<PruneReport> {
    let mut report = PruneReport::default();
    if let Some(reason) = opts.skip_reason() {
        report.skipped = Some(reason.to_string());
        return Ok(report);
    }
    let batch = opts.batch.max(1);
    let grace_secs = i64::try_from(opts.grace.as_secs()).unwrap_or(i64::MAX);
    let max_id: i32 = sqlx::query_scalar("SELECT COALESCE(max(id), 0) FROM content.deployments")
        .fetch_one(pool)
        .await?;
    let mut after_id = 0i32;
    while after_id < max_id {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            tracing::info!(
                after_id,
                "content history prune: pass interrupted by shutdown"
            );
            break;
        }
        let until_id = after_id.saturating_add(ID_WINDOW).min(max_id);
        // Check before committing deletions as well as before each unlink hold.
        storage
            .require_available()
            .await
            .context(StorageUnavailable)?;
        let pruned = prune_batch(pool, after_id, until_id, grace_secs, batch).await?;
        if pruned.found == 0 {
            after_id = until_id;
            tokio::task::yield_now().await;
            continue;
        }
        let before = report.clone();
        report.batches += 1;
        report.deployments += pruned.deployments;
        report.content_files += pruned.content_files;
        // The rows are gone even if a subsequent hold must defer.
        counter!(DEPLOYMENTS_PRUNED).increment(pruned.deployments);
        counter!(CONTENT_FILES_PRUNED).increment(pruned.content_files);
        let result =
            unlink_unreferenced(pool, storage, opts, cancel, &pruned.keys, &mut report).await;
        // A later hold can fail after some files have already been removed.
        counter!(BLOBS_UNLINKED).increment(report.blobs - before.blobs);
        counter!(BLOBS_KEPT).increment(report.blobs_kept - before.blobs_kept);
        counter!(BLOB_FAILURES).increment(report.blob_failures - before.blob_failures);
        counter!(BYTES_FREED).increment(report.bytes - before.bytes);
        result?;
        tracing::debug!(
            after_id,
            found = pruned.found,
            deployments = pruned.deployments,
            content_files = pruned.content_files,
            blobs = report.blobs - before.blobs,
            "content history prune: batch"
        );
        // A full batch may leave more in the window: continue after its last id.
        after_id = if pruned.found < batch {
            until_id
        } else {
            pruned.last_id.unwrap_or(until_id)
        };
        tokio::task::yield_now().await;
        if !opts.pause_between_batches.is_zero() {
            tokio::time::sleep(opts.pause_between_batches).await;
        }
    }
    report.elapsed_ms = crate::shared::casts::millis(started.elapsed());
    tracing::info!(
        deployments = report.deployments,
        content_files = report.content_files,
        blobs = report.blobs,
        blobs_kept = report.blobs_kept,
        blob_failures = report.blob_failures,
        bytes = report.bytes,
        batches = report.batches,
        elapsed_ms = report.elapsed_ms,
        grace_hours = opts.grace.as_secs() / 3600,
        "content history prune: pass finished"
    );
    Ok(report)
}

/// One pass now (the console, the tests); the job calls the same with its token.
pub async fn run_once(
    pool: &PgPool,
    storage: &Storage,
    opts: &PruneOptions,
) -> anyhow::Result<PruneReport> {
    run(pool, storage, opts, None).await
}

/// Register the periodic prune when the operator has enabled it.
pub(super) fn register(
    group: &mut PeriodicGroup<'_>,
    pool: PgPool,
    storage: Arc<Storage>,
    opts: PruneOptions,
) {
    if let Some(reason) = opts.skip_reason() {
        tracing::info!(reason, "content history prune: not running");
        return;
    }
    for name in SERIES {
        counter!(name).increment(0);
    }
    tracing::info!(
        grace_hours = opts.grace.as_secs() / 3600,
        interval_hours = opts.interval.as_secs() / 3600,
        batch = opts.batch,
        "content history prune: enabled; superseded deployments and their blobs are dropped after the grace"
    );
    let cfg = PeriodicCfg::every(opts.interval).with_jitter(FIRST_PASS_JITTER);
    group.register(JOB_NAME, cfg, move |ctx| {
        let (pool, storage, opts) = (pool.clone(), storage.clone(), opts.clone());
        async move {
            let report = run(&pool, &storage, &opts, Some(&ctx.cancel)).await?;
            ctx.progress(format!(
                "pruned {} deployments, {} content files, {} blobs ({} bytes) in {} ms",
                report.deployments,
                report.content_files,
                report.blobs,
                report.bytes,
                report.elapsed_ms
            ));
            Ok(())
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

    #[test]
    fn a_pass_counts_by_how_it_ended() {
        let ran = || Ok(PruneReport::default());
        assert_eq!(run_outcome(&ran(), false), Some("success"));
        assert_eq!(run_outcome(&ran(), true), None, "stopped for shutdown");
        let refused = Ok(PruneReport {
            skipped: Some("off".into()),
            ..PruneReport::default()
        });
        assert_eq!(run_outcome(&refused, false), None);
        let busy = Err(anyhow::Error::from(gc::GcError::LockTimeout));
        assert_eq!(run_outcome(&busy, false), Some("deferred"));
        let failed = Err(anyhow::anyhow!("database gone"));
        assert_eq!(run_outcome(&failed, true), Some("error"));

        let recorder = crate::series::test_support::recorder();
        dcl_metrics::with_local_recorder(&recorder, || crate::series::gc_run("deferred"));
        assert_eq!(
            crate::series::test_support::sample(
                &recorder.handle().render(),
                crate::series::GC_RUNS.descriptor.name,
                &[("outcome", "deferred")]
            ),
            Some(1.0)
        );
    }

    /// A pass prunes the whole table, so the per-process scratch database the
    /// other lib tests share is off limits: a database of its own on the
    /// `CATALYST_TEST_DATABASE_URL` cluster, as the collector test does.
    /// `None` (skip) without the variable.
    async fn own_database() -> Option<(PgPool, PgPool, String)> {
        let base_url = std::env::var("CATALYST_TEST_DATABASE_URL").ok()?;
        let opts: PgConnectOptions = base_url.parse().unwrap();
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(opts.database("postgres"))
            .await
            .unwrap();
        let pool = crate::db::scratch::isolated_pool(2).await?;
        let name = pool.connect_options().get_database().unwrap().to_string();
        Some((pool, admin, name))
    }

    fn options(grace: Duration, batch: usize) -> PruneOptions {
        PruneOptions {
            enabled: true,
            grace,
            batch,
            pause_between_batches: Duration::ZERO,
            interval: Duration::from_secs(3600),
            global_scenes_urn: Vec::new(),
            store_lock_wait: gc::STORE_LOCK_TIMEOUT,
            hold_gap: gc::HOLD_GAP,
        }
    }

    /// A stored blob, keyed by its own CID.
    async fn put(storage: &Storage, bytes: &[u8]) -> String {
        let key = crate::auth::hash::hash_bytes_v1(bytes);
        storage
            .store(&key, Bytes::from(bytes.to_vec()))
            .await
            .unwrap();
        key
    }

    /// A deployment row landed `age_secs` ago (entity and local timestamps).
    async fn deployment(
        pool: &PgPool,
        entity_id: &str,
        pointer: &str,
        age_secs: i64,
        deleter: Option<i32>,
    ) -> i32 {
        sqlx::query_scalar(
            "INSERT INTO content.deployments (deployer_address, version, entity_type, entity_id, entity_metadata, \
                 entity_timestamp, entity_pointers, local_timestamp, auth_chain, deleter_deployment) \
             VALUES ('0xAbC', 'v3', 'scene', $1, '{}'::json, \
                 timezone('UTC', now()) - ($3::bigint * interval '1 second'), ARRAY[$2::text], \
                 timezone('UTC', now()) - ($3::bigint * interval '1 second'), '[]', $4) \
             RETURNING id",
        )
        .bind(entity_id)
        .bind(pointer)
        .bind(age_secs)
        .bind(deleter)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn content_file(pool: &PgPool, deployment: i32, hash: &str, key: &str) {
        sqlx::query(
            "INSERT INTO content.content_files (deployment, content_hash, key) VALUES ($1, $2, $3)",
        )
        .bind(deployment)
        .bind(hash)
        .bind(key)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn activate(pool: &PgPool, pointer: &str, entity_id: &str) {
        sqlx::query("INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ($1, $2, 'scene')")
            .bind(pointer)
            .bind(entity_id)
            .execute(pool)
            .await
            .unwrap();
    }

    async fn entity_exists(pool: &PgPool, entity_id: &str) -> bool {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM content.deployments WHERE entity_id = $1)")
            .bind(entity_id)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    async fn files_of(pool: &PgPool, deployment: i32) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM content.content_files WHERE deployment = $1")
            .bind(deployment)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    /// One pointer with a superseded row and its active successor, an
    /// unrelated active row sharing a blob with the superseded one, this
    /// node's own superseded row, a row superseded too recently, a row whose
    /// superseder is too recent, and an orphan no pointer names: the pass
    /// drops the superseded and the orphan with their `content_files` and
    /// exclusive blobs (their entity files too), keeps the shared blob, the
    /// active rows, the local row and the young ones; the flag refuses a
    /// pass; a second pass finds nothing.
    #[tokio::test]
    async fn superseded_rows_go_with_their_exclusive_blobs_and_everything_active_local_or_young_stays()
     {
        let Some((pool, admin, name)) = own_database().await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "catalyst-history-prune-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Storage::from_config(&dir).await.unwrap();
        let tag = uuid::Uuid::new_v4().simple().to_string();
        let (p, q) = (format!("{tag}:0,0"), format!("{tag}:1,0"));
        let (two_days, one_hour) = (172_800, 3_600);

        let shared = put(&storage, format!("shared {tag}").as_bytes()).await;
        let exclusive = put(&storage, format!("exclusive {tag}").as_bytes()).await;
        let active_file = put(&storage, format!("active {tag}").as_bytes()).await;
        let local_file = put(&storage, format!("local {tag}").as_bytes()).await;
        let young_file = put(&storage, format!("young {tag}").as_bytes()).await;
        let late_file = put(&storage, format!("late {tag}").as_bytes()).await;
        let orphan_file = put(&storage, format!("orphan {tag}").as_bytes()).await;
        let active_entity = put(&storage, format!("entity active {tag}").as_bytes()).await;
        let superseded_entity = put(&storage, format!("entity superseded {tag}").as_bytes()).await;
        let orphan_entity = put(&storage, format!("entity orphan {tag}").as_bytes()).await;
        let unrelated_entity =
            crate::auth::hash::hash_bytes_v1(format!("entity unrelated {tag}").as_bytes());
        let local_entity =
            crate::auth::hash::hash_bytes_v1(format!("entity local {tag}").as_bytes());
        let young_entity =
            crate::auth::hash::hash_bytes_v1(format!("entity young {tag}").as_bytes());
        let late_entity = crate::auth::hash::hash_bytes_v1(format!("entity late {tag}").as_bytes());

        let active = deployment(&pool, &active_entity, &p, two_days, None).await;
        activate(&pool, &p, &active_entity).await;
        content_file(&pool, active, &active_file, "a.glb").await;
        let superseded = deployment(&pool, &superseded_entity, &p, two_days, Some(active)).await;
        content_file(&pool, superseded, &shared, "shared.glb").await;
        content_file(&pool, superseded, &exclusive, "exclusive.glb").await;
        let unrelated = deployment(&pool, &unrelated_entity, &q, two_days, None).await;
        activate(&pool, &q, &unrelated_entity).await;
        content_file(&pool, unrelated, &shared, "shared.glb").await;
        let local = deployment(&pool, &local_entity, &p, two_days, Some(active)).await;
        content_file(&pool, local, &local_file, "l.glb").await;
        sqlx::query("INSERT INTO content.local_entities (entity_id, signer, tombstoned_at) VALUES ($1, '0xAbC', timezone('UTC', now()))")
            .bind(&local_entity)
            .execute(&pool)
            .await
            .unwrap();
        let young = deployment(&pool, &young_entity, &p, one_hour, Some(active)).await;
        content_file(&pool, young, &young_file, "y.glb").await;
        // Landed two days ago, superseded an hour ago (by `young`): its
        // superseded-at is the deleter's landing.
        let late = deployment(&pool, &late_entity, &p, two_days, Some(young)).await;
        content_file(&pool, late, &late_file, "late.glb").await;
        let orphan = deployment(&pool, &orphan_entity, &q, two_days, None).await;
        content_file(&pool, orphan, &orphan_file, "o.glb").await;
        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM content.deployments")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(rows, 7);

        let grace = Duration::from_secs(86_400);
        let recorder = crate::series::test_support::recorder();
        let metrics_guard = dcl_metrics::set_default_local_recorder(&recorder);
        let off = run_once(
            &pool,
            &storage,
            &PruneOptions {
                enabled: false,
                ..options(grace, 1)
            },
        )
        .await
        .unwrap();
        assert_eq!(
            off.skipped.as_deref(),
            Some("CONTENT_HISTORY_PRUNE_ENABLED=false")
        );
        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM content.deployments")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(rows, 7, "a refused pass deletes nothing");

        // Batches of one: the keyset walks past the first pruned row to the second.
        let report = run_once(&pool, &storage, &options(grace, 1)).await.unwrap();
        assert_eq!(report.skipped, None);
        assert_eq!(
            (report.batches, report.deployments, report.content_files),
            (2, 2, 3),
            "{report:?}"
        );
        assert_eq!(
            (report.blobs, report.blobs_kept, report.blob_failures),
            (4, 1, 0),
            "{report:?}"
        );
        drop(metrics_guard);
        {
            use crate::series::{GC_RUNS, test_support::sample};
            let rendered = recorder.handle().render();
            assert_eq!(
                sample(&rendered, BLOBS_UNLINKED, &[]),
                Some(4.0),
                "{rendered}"
            );
            assert_eq!(
                sample(
                    &rendered,
                    GC_RUNS.descriptor.name,
                    &[("outcome", "success")]
                ),
                Some(1.0),
                "the refused pass is not a run"
            );
        }
        let freed = [&exclusive, &orphan_file, &superseded_entity, &orphan_entity];
        let expected_bytes: u64 = [
            format!("exclusive {tag}").len(),
            format!("orphan {tag}").len(),
            format!("entity superseded {tag}").len(),
            format!("entity orphan {tag}").len(),
        ]
        .iter()
        .map(|n| *n as u64)
        .sum();
        assert_eq!(report.bytes, expected_bytes);

        assert!(
            !entity_exists(&pool, &superseded_entity).await,
            "the superseded row is gone"
        );
        assert!(
            !entity_exists(&pool, &orphan_entity).await,
            "the orphan row is gone"
        );
        assert_eq!(
            (
                files_of(&pool, superseded).await,
                files_of(&pool, orphan).await
            ),
            (0, 0),
            "their content_files rows are gone"
        );
        for (entity_id, id, why) in [
            (&active_entity, active, "the active entity stays"),
            (
                &unrelated_entity,
                unrelated,
                "the unrelated active entity stays",
            ),
            (
                &local_entity,
                local,
                "this node's own deployment is never pruned",
            ),
            (
                &young_entity,
                young,
                "a row superseded within the grace stays",
            ),
            (
                &late_entity,
                late,
                "a row whose superseder landed within the grace stays",
            ),
        ] {
            assert!(entity_exists(&pool, entity_id).await, "{why}");
            assert_eq!(
                files_of(&pool, id).await,
                1,
                "{why}: its content_files row stays"
            );
        }
        for key in freed {
            assert!(!storage.exist(key).await.unwrap(), "{key} was unlinked");
        }
        for key in [
            &shared,
            &active_file,
            &local_file,
            &young_file,
            &late_file,
            &active_entity,
        ] {
            assert!(storage.exist(key).await.unwrap(), "{key} stays");
        }
        let pointers: i64 = sqlx::query_scalar("SELECT count(*) FROM content.active_pointers")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(pointers, 2, "active_pointers is not touched");

        let again = run_once(&pool, &storage, &options(grace, 1)).await.unwrap();
        assert_eq!(
            (
                again.batches,
                again.deployments,
                again.content_files,
                again.blobs
            ),
            (0, 0, 0, 0),
            "{again:?}"
        );

        pool.close().await;
        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{name}\" WITH (FORCE)"
        )))
        .execute(&admin)
        .await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Scenes land as sync lands them, over a database of their own.
    struct Scenes {
        pool: PgPool,
        admin: PgPool,
        name: String,
        dir: std::path::PathBuf,
        storage: Storage,
        deployer: crate::sync_deployer::LiveSyncDeployer,
    }

    impl Scenes {
        async fn new() -> Option<Self> {
            use crate::sync_deployer::{LiveSyncDeployer, SyncValidation};

            let (pool, admin, name) = own_database().await?;
            let dir = std::env::temp_dir().join(format!(
                "catalyst-history-prune-{}",
                uuid::Uuid::new_v4().simple()
            ));
            Some(Self {
                storage: Storage::from_config(&dir).await.unwrap(),
                deployer: LiveSyncDeployer::without_store(
                    pool.clone(),
                    1,
                    SyncValidation::AuthChainOnly,
                ),
                pool,
                admin,
                name,
                dir,
            })
        }

        async fn deploy(&self, id: &str, pointers: &[&str], timestamp: i64) {
            let raw = serde_json::json!({
                "type": "scene", "pointers": pointers, "timestamp": timestamp, "metadata": {}
            });
            let chain = crate::sync_test_support::signed_chain(id).await;
            let context = crate::sync_types::DeploymentContext::Synced;
            self.deployer
                .deploy_entity(raw.to_string().as_bytes(), id, &chain, context, None, None)
                .await
                .unwrap();
            self.deployer.flush().await.unwrap();
        }

        /// The active scenes, as `pointer=id`.
        async fn serving(&self) -> Vec<String> {
            sqlx::query_scalar(
                "SELECT pointer || '=' || entity_id FROM content.active_pointers ORDER BY pointer",
            )
            .fetch_all(&self.pool)
            .await
            .unwrap()
        }

        /// One pass without a grace period; the ids still stored after it.
        async fn prune(&self) -> Vec<String> {
            run_once(&self.pool, &self.storage, &options(Duration::ZERO, 10))
                .await
                .unwrap();
            sqlx::query_scalar("SELECT entity_id FROM content.deployments ORDER BY entity_id")
                .fetch_all(&self.pool)
                .await
                .unwrap()
        }

        async fn drop_database(self) {
            self.pool.close().await;
            let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
                "DROP DATABASE \"{}\" WITH (FORCE)",
                self.name
            )))
            .execute(&self.admin)
            .await;
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// A scene replaced by one that leaves some of its parcels stays while one of them is empty:
    /// it keeps an older scene, offered later, from taking that parcel, also once the row
    /// of the scene that replaced it is pruned.
    #[tokio::test]
    async fn a_replaced_scene_stays_until_another_serves_each_of_its_parcels() {
        let Some(node) = Scenes::new().await else {
            return;
        };
        node.deploy("wide", &["0,0", "1,0"], 2).await;
        node.deploy("narrow", &["1,0"], 3).await;
        let kept = node.prune().await;
        node.deploy("older", &["0,0"], 1).await;
        assert_eq!(node.serving().await, ["1,0=narrow"]);
        assert_eq!(kept, ["narrow", "wide"]);

        node.deploy("later", &["1,0"], 4).await;
        assert_eq!(node.prune().await, ["later", "wide"]);
        node.deploy("oldest", &["0,0"], 0).await;
        assert_eq!(node.serving().await, ["1,0=later"]);

        node.deploy("next", &["0,0"], 5).await;
        assert_eq!(node.prune().await, ["later", "next"]);
        assert_eq!(node.serving().await, ["0,0=next", "1,0=later"]);
        node.drop_database().await;
    }

    /// Of the versions of a scene that left a parcel, the newest is enough to keep it empty.
    #[tokio::test]
    async fn only_the_newest_replaced_scene_of_an_empty_parcel_stays() {
        let Some(node) = Scenes::new().await else {
            return;
        };
        for (id, timestamp) in [("first", 1), ("second", 2), ("third", 3)] {
            node.deploy(id, &["0,0", "1,0"], timestamp).await;
        }
        node.deploy("moved", &["1,0"], 4).await;
        assert_eq!(node.prune().await, ["moved", "third"]);
        node.deploy("older", &["0,0"], 0).await;
        assert_eq!(node.serving().await, ["1,0=moved"]);
        node.drop_database().await;
    }

    /// A row without a deleter goes once no pointer names it, so it does not stand in for the
    /// one it replaced.
    #[tokio::test]
    async fn a_scene_replaced_by_one_no_pointer_names_stays() {
        let Some(node) = Scenes::new().await else {
            return;
        };
        node.deploy("first", &["0,0"], 1).await;
        node.deploy("second", &["0,0"], 2).await;
        sqlx::query("DELETE FROM content.active_pointers")
            .execute(&node.pool)
            .await
            .unwrap();
        assert_eq!(node.prune().await, ["first"]);
        node.deploy("older", &["0,0"], 0).await;
        assert_eq!(node.serving().await, Vec::<String>::new());
        assert_eq!(node.prune().await, ["first"]);
        node.drop_database().await;
    }

    /// A local profile carries no provenance: a local profile superseded by a
    /// newer local profile is pruned like a peer row, and the active one stays.
    #[tokio::test]
    async fn a_superseded_local_profile_is_pruned_and_the_active_one_stays() {
        use crate::write_deployer::WriteDeployer;
        use catalyst_shared::test_keys::{ENTITY_KEY, address_of, signed_chain};

        let Some((pool, admin, name)) = own_database().await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "catalyst-history-prune-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Arc::new(Storage::from_config(&dir).await.unwrap());
        let signer = address_of(ENTITY_KEY);
        let now_ms = chrono::Utc::now().timestamp_millis();

        let mut ids = Vec::new();
        for (timestamp, version) in [(now_ms - 1_000, 1), (now_ms, 2)] {
            let entity = serde_json::json!({
                "version": "v3",
                "type": "profile",
                "pointers": [signer],
                "timestamp": timestamp,
                "content": [],
                "metadata": {"avatars": [], "version": version}
            });
            let bytes = Bytes::from(serde_json::to_vec(&entity).unwrap());
            let id = crate::auth::hash::hash_bytes_v1(&bytes);
            let chain = serde_json::to_value(signed_chain(ENTITY_KEY, &id).await).unwrap();
            // A fresh deployer per deploy, each with its rate limit to itself.
            WriteDeployer::with_partial_validation_for_tests(pool.clone(), storage.clone(), None)
                .with_own_rate_limits_only()
                .deploy_entity(vec![bytes], &id, chain, "LOCAL")
                .await
                .unwrap();
            ids.push(id);
        }
        let (old, new) = (&ids[0], &ids[1]);
        let provenance: i64 = sqlx::query_scalar("SELECT count(*) FROM content.local_entities")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(provenance, 0, "a local profile records no provenance");

        let report = run_once(&pool, &storage, &options(Duration::ZERO, 10))
            .await
            .unwrap();
        assert_eq!(report.deployments, 1, "{report:?}");
        assert!(
            !entity_exists(&pool, old).await,
            "the superseded version goes"
        );
        assert!(!storage.exist(old).await.unwrap(), "with its entity file");
        assert!(entity_exists(&pool, new).await, "the active version stays");
        assert!(storage.exist(new).await.unwrap());

        pool.close().await;
        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{name}\" WITH (FORCE)"
        )))
        .execute(&admin)
        .await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A pass keeps the scene a local scene superseded, however old; the
    /// local scene's unpublish leaves it superseded.
    #[tokio::test]
    async fn the_predecessor_of_a_local_deployment_is_kept() {
        let Some((pool, admin, name)) = own_database().await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "catalyst-history-prune-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Storage::from_config(&dir).await.unwrap();
        let tag = uuid::Uuid::new_v4().simple().to_string();
        let p = format!("{tag}:0,0");
        let (local_entity, peer_entity) = (format!("bafylocal{tag}"), format!("bafypeer{tag}"));
        let local = deployment(&pool, &local_entity, &p, 172_800, None).await;
        activate(&pool, &p, &local_entity).await;
        sqlx::query("INSERT INTO content.local_entities (entity_id, signer) VALUES ($1, '0xabc')")
            .bind(&local_entity)
            .execute(&pool)
            .await
            .unwrap();
        deployment(&pool, &peer_entity, &p, 172_900, Some(local)).await;

        let report = run_once(&pool, &storage, &options(Duration::from_secs(86_400), 10))
            .await
            .unwrap();
        assert_eq!(
            (report.skipped.as_deref(), report.deployments),
            (None, 0),
            "{report:?}"
        );
        assert!(entity_exists(&pool, &peer_entity).await);
        let out = crate::land_publish::unpublish_local_scene(&pool, &p, &local_entity)
            .await
            .unwrap();
        assert_eq!(out.parcels, vec![p.clone()]);
        let active: Option<String> =
            sqlx::query_scalar("SELECT entity_id FROM content.active_pointers WHERE pointer = $1")
                .bind(&p)
                .fetch_optional(&pool)
                .await
                .unwrap();
        assert_eq!(active, None, "the predecessor is not restored");

        pool.close().await;
        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{name}\" WITH (FORCE)"
        )))
        .execute(&admin)
        .await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A wearable this node accepted has a provenance row and is pruned once superseded, as a
    /// peer's is: its deployment, its provenance row and its entity file go, and so does the
    /// older wearable it superseded. The active one keeps its row, and so does a superseded
    /// local scene the same pass keeps as history.
    #[tokio::test]
    async fn a_superseded_local_wearable_is_pruned_with_its_provenance_row() {
        let Some((pool, admin, name)) = own_database().await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "catalyst-history-prune-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Storage::from_config(&dir).await.unwrap();
        let tag = uuid::Uuid::new_v4().simple().to_string();
        let p = format!("urn:decentraland:test:{tag}");
        let active_entity = format!("bafyactive{tag}");
        let local_entity = put(&storage, format!("entity local wearable {tag}").as_bytes()).await;
        let older_entity = format!("bafyolder{tag}");
        let active = deployment(&pool, &active_entity, &p, 172_800, None).await;
        activate(&pool, &p, &active_entity).await;
        let local = deployment(&pool, &local_entity, &p, 172_800, Some(active)).await;
        deployment(&pool, &older_entity, &p, 172_800, Some(local)).await;
        sqlx::query("UPDATE content.deployments SET entity_type = 'wearable'")
            .execute(&pool)
            .await
            .unwrap();
        let scene_p = format!("{tag},0");
        let active_scene = format!("bafyactivescene{tag}");
        let local_scene = format!("bafylocalscene{tag}");
        let newer_scene = deployment(&pool, &active_scene, &scene_p, 172_800, None).await;
        activate(&pool, &scene_p, &active_scene).await;
        deployment(&pool, &local_scene, &scene_p, 172_800, Some(newer_scene)).await;
        let provenance =
            "INSERT INTO content.local_entities (entity_id, signer) VALUES ($1, '0xabc')";
        for entity in [&active_entity, &local_entity, &local_scene] {
            sqlx::query(provenance)
                .bind(entity)
                .execute(&pool)
                .await
                .unwrap();
        }

        let report = run_once(&pool, &storage, &options(Duration::from_secs(86_400), 10))
            .await
            .unwrap();
        assert_eq!(
            (report.skipped.as_deref(), report.deployments),
            (None, 2),
            "{report:?}"
        );
        assert!(entity_exists(&pool, &active_entity).await);
        assert!(!entity_exists(&pool, &local_entity).await);
        assert!(!entity_exists(&pool, &older_entity).await);
        assert!(entity_exists(&pool, &local_scene).await);
        let provenance: Vec<String> =
            sqlx::query_scalar("SELECT entity_id FROM content.local_entities ORDER BY entity_id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(provenance, vec![active_entity, local_scene]);
        assert!(
            !storage.exist(&local_entity).await.unwrap(),
            "no provenance row keeps the pruned wearable's entity file"
        );

        pool.close().await;
        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{name}\" WITH (FORCE)"
        )))
        .execute(&admin)
        .await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_unavailable_tree_stops_pruning_before_the_store_lock() {
        let dir = std::env::temp_dir().join(format!("prune-guard-{}", uuid::Uuid::new_v4()));
        let layout = crate::storage::StorageLayout::legacy(&dir);
        std::fs::create_dir_all(&layout.content().dir).unwrap();
        std::fs::create_dir_all(&layout.item_files().dir).unwrap();
        let storage = Storage::open_layout(layout, true).await.unwrap();
        std::fs::remove_dir(&storage.layout().item_files().dir).unwrap();
        // Any attempt to acquire the exclusive lock would return PoolClosed.
        let pool = PgPool::connect_lazy("postgres:///unused").unwrap();
        pool.close().await;
        let error = unlink_unreferenced(
            &pool,
            &storage,
            &options(Duration::ZERO, 1),
            None,
            &["key".into()],
            &mut PruneReport::default(),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(error.downcast_ref(), Some(gc::GcError::Store(_))),
            "{error:?}"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn unavailable_storage_defers_history_pruning_before_committing_rows() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("prune-outage-{}", uuid::Uuid::new_v4()));
        let storage = Storage::from_config(&dir).await.unwrap();
        let blob = put(&storage, b"prune after recovery").await;
        let entity = crate::auth::hash::hash_bytes_v1(b"outage");
        let orphan = deployment(&pool, &entity, "0,0", 172_800, None).await;
        content_file(&pool, orphan, &blob, "outage.glb").await;
        let guarded = Storage::open_layout(storage.layout().clone(), true)
            .await
            .unwrap();
        std::fs::remove_dir(&guarded.layout().item_files().dir).unwrap();
        let opts = options(Duration::from_secs(86_400), 1);
        let result = run_once(&pool, &guarded, &opts).await;
        assert_eq!(run_outcome(&result, false), Some("deferred"));
        assert!(entity_exists(&pool, &entity).await);
        assert_eq!(files_of(&pool, orphan).await, 1);
        assert!(storage.exist(&blob).await.unwrap());
        std::fs::create_dir(&guarded.layout().item_files().dir).unwrap();
        let recovered = Storage::open_layout(storage.layout().clone(), true)
            .await
            .unwrap();
        let report = run_once(&pool, &recovered, &opts).await.unwrap();
        assert_eq!((report.deployments, report.content_files), (1, 1));
        assert!(!storage.exist(&blob).await.unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The exclusive store lock is free while a batch pauses between two holds, and shutdown ends
    /// the pause.
    #[tokio::test]
    async fn a_batch_leaves_the_store_lock_free_between_its_holds() {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("prune-gap-{}", uuid::Uuid::new_v4()));
        let storage = Storage::from_config(&dir).await.unwrap();
        let mut keys = Vec::new();
        for n in 0..=gc::UNLINK_BATCH {
            keys.push(put(&storage, &n.to_le_bytes()).await);
        }
        let left = async || {
            let mut left = 0;
            for key in &keys {
                left += usize::from(storage.exist(key).await.unwrap());
            }
            left
        };
        let cancel = CancellationToken::new();
        let taker = async {
            while storage.exist(&keys[0]).await.unwrap() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let lock = gc::lock_store_exclusive_uncounted(&pool, Duration::from_secs(5)).await;
            lock.unwrap().rollback().await.unwrap();
            let kept = left().await;
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(left().await, kept, "a hold began during the pause");
            cancel.cancel();
            kept
        };
        let opts = PruneOptions {
            hold_gap: Duration::from_secs(3600),
            ..options(Duration::ZERO, 1)
        };
        let mut report = PruneReport::default();
        let batch = unlink_unreferenced(&pool, &storage, &opts, Some(&cancel), &keys, &mut report);
        let both = async { tokio::join!(batch, taker) };
        let (done, kept) = tokio::time::timeout(Duration::from_secs(60), both)
            .await
            .expect("shutdown ends the pause");
        done.unwrap();
        assert!(kept > 0, "no pause between the holds");
        assert_eq!(left().await, kept);

        let (opts, mut rest) = (options(Duration::ZERO, 1), PruneReport::default());
        unlink_unreferenced(&pool, &storage, &opts, None, &keys, &mut rest)
            .await
            .unwrap();
        assert_eq!(left().await, 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_deferred_second_batch_preserves_the_first_unlink_in_the_metrics() {
        use crate::series::test_support::{recorder, sample};
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("prune-partial-{}", uuid::Uuid::new_v4()));
        let storage = Storage::from_config(&dir).await.unwrap();
        let first = put(&storage, b"first").await;
        let second = put(&storage, b"second").await;
        deployment(&pool, &first, "0,0", 172_800, None).await;
        let id = deployment(&pool, &second, "1,0", 172_800, None).await;
        content_file(&pool, id, &second, "second.glb").await;

        // Hold the second batch at its row deletion until a writer has the
        // shared store lock. Only the first batch can finish unlinking.
        let mut row = pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM content.content_files WHERE deployment = $1 FOR UPDATE")
            .bind(id)
            .execute(&mut *row)
            .await
            .unwrap();
        let mut writer = pool.begin().await.unwrap();
        let recorder = recorder();
        let metrics = dcl_metrics::set_default_local_recorder(&recorder);
        let opts = PruneOptions {
            store_lock_wait: Duration::from_millis(100),
            ..options(Duration::from_secs(86_400), 1)
        };
        let (result, ()) = tokio::join!(run_once(&pool, &storage, &opts), async {
            assert!(
                crate::shared::test_wait::until(async || !storage.exist(&first).await.unwrap())
                    .await
            );
            gc::lock_store_shared(&mut writer).await.unwrap();
            row.rollback().await.unwrap();
        });
        drop(metrics);
        writer.rollback().await.unwrap();
        assert_eq!(run_outcome(&result, false), Some("deferred"));
        assert!(storage.exist(&second).await.unwrap());
        let rendered = recorder.handle().render();
        assert_eq!(sample(&rendered, DEPLOYMENTS_PRUNED, &[]), Some(2.0));
        assert_eq!(sample(&rendered, BLOBS_UNLINKED, &[]), Some(1.0));
        assert_eq!(sample(&rendered, BYTES_FREED, &[]), Some(5.0));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A pass whose unlink batch finds the exclusive store lock held past its wait (a
    /// deployment holds the shared side) fails with `LockTimeout` and counts as `deferred`.
    #[tokio::test]
    async fn a_pass_behind_a_held_store_lock_counts_as_deferred() {
        let Some((pool, admin, name)) = own_database().await else {
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "catalyst-history-prune-deferred-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Storage::from_config(&dir).await.unwrap();
        let tag = uuid::Uuid::new_v4().simple().to_string();
        let blob = put(&storage, format!("deferred {tag}").as_bytes()).await;
        let entity = crate::auth::hash::hash_bytes_v1(format!("entity deferred {tag}").as_bytes());
        let orphan = deployment(&pool, &entity, &format!("{tag}:0,0"), 172_800, None).await;
        content_file(&pool, orphan, &blob, "d.glb").await;

        let mut deploying = pool.begin().await.unwrap();
        gc::lock_store_shared(&mut deploying).await.unwrap();
        let recorder = crate::series::test_support::recorder();
        let metrics_guard = dcl_metrics::set_default_local_recorder(&recorder);
        let result = run_once(
            &pool,
            &storage,
            &PruneOptions {
                store_lock_wait: Duration::from_millis(100),
                ..options(Duration::from_secs(86_400), 10)
            },
        )
        .await;
        drop(metrics_guard);
        deploying.rollback().await.unwrap();
        let err = result.expect_err("the unlink batch cannot take the store lock");
        assert!(
            matches!(err.downcast_ref(), Some(gc::GcError::LockTimeout)),
            "{err:?}"
        );
        assert!(storage.exist(&blob).await.unwrap(), "nothing is unlinked");
        {
            use crate::series::{GC_RUNS, test_support::sample};
            let rendered = recorder.handle().render();
            for name in [DEPLOYMENTS_PRUNED, CONTENT_FILES_PRUNED] {
                assert_eq!(sample(&rendered, name, &[]), Some(1.0), "{rendered}");
            }
            assert_eq!(
                sample(
                    &rendered,
                    GC_RUNS.descriptor.name,
                    &[("outcome", "deferred")]
                ),
                Some(1.0),
                "{rendered}"
            );
            for outcome in ["success", "error"] {
                assert_eq!(
                    sample(&rendered, GC_RUNS.descriptor.name, &[("outcome", outcome)]),
                    None,
                    "{rendered}"
                );
            }
        }

        pool.close().await;
        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{name}\" WITH (FORCE)"
        )))
        .execute(&admin)
        .await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
