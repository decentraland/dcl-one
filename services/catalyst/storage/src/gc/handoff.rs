//! Handoff pins: a blob a request hands to a reader that opens it after the response, the
//! gateway following an `X-Accel-Redirect`, stays on disk for that reader.
//!
//! A request that opened a blob may drop its descriptor and answer with the blob's path; nginx
//! opens the path only once it reads the answer. An unlink between the two would turn a blob
//! the request found into a 404. [`HandoffPins::pin`] closes that gap: under the store's shared
//! lock ([`lock_store_shared_within`]) it re-checks that the file is stored and records a row in
//! `ops.blob_handoff_pins` that expires twice [`HANDOFF_WINDOW`] later, by the database clock.
//! Every unlink check under the exclusive lock (the collector, a writer's reclaim of the blobs it
//! staged, the history prune, the eviction of a refused read-through copy, the replacement of a
//! community's federated content and the expiry of a partial upload) reads the live pins of its
//! keys ([`pinned_among`]) and keeps them, so either the pin's re-check finds the file gone or
//! the unlink sees the pin. A pinned file an unlink skipped is left to the collector, which takes
//! it once the pin has expired and no row names it.
//!
//! The promise is bounded: once a pin is taken or found held, its file stays at least
//! [`HANDOFF_WINDOW`]. A reader that opens it later may find it gone, as before pins existed.
//! A pin that is not taken within [`PIN_WAIT`] (no connection, the lock held by an unlink batch,
//! a database fault, a schema without the table) is an error, and the caller serves the
//! descriptor it holds instead of handing the path over. A missing pin table makes every unlink
//! check fail, so nothing is unlinked without the pins being read.
//!
//! Each process remembers the pins it took, so a blob served often is pinned once per window,
//! not once per request. The leased [`SWEEP_JOB`] deletes expired rows ([`sweep`]).

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use sqlx::PgPool;

use super::{GcError, lock_store_shared_within};
use crate::{Namespace, Storage};

/// The least time a file stays stored after [`HandoffPins::pin`] answers `Ok(true)`: the window
/// the gateway has to open it after the response that names it. nginx opens an
/// `X-Accel-Redirect` target as soon as it reads the response headers, so the window covers a
/// stalled gateway or connection, not a slow client: once open, an unlink no longer affects the
/// transfer.
pub const HANDOFF_WINDOW: Duration = Duration::from_secs(60);

/// The whole budget of taking a pin: a pool connection, the shared store lock behind an unlink
/// batch, the existence re-check and the commit.
pub const PIN_WAIT: Duration = Duration::from_secs(1);

/// The leased job that runs [`sweep`]: one process per lease namespace.
pub const SWEEP_JOB: &str = "storage-handoff-pin-sweep";

/// How often [`SWEEP_JOB`] runs.
pub const SWEEP_INTERVAL: Duration = Duration::from_secs(600);

/// Rows one [`sweep`] statement deletes at most.
pub const SWEEP_BATCH: i64 = 5_000;

/// The pins a process remembers at most; past it, the ones that no longer cover a window are
/// forgotten, and if all still do, all of them.
const HELD_ENTRIES: usize = 65_536;

/// The pins this process took, by namespace and key, with the instant until which each covers
/// at least its row's lifetime.
pub struct HandoffPins {
    window: Duration,
    held: Mutex<HashMap<(Namespace, String), Instant>>,
}

impl Default for HandoffPins {
    fn default() -> Self {
        Self::with_window(HANDOFF_WINDOW)
    }
}

impl HandoffPins {
    /// Pins that keep a file at least `window` (a row lives twice as long, so a blob served
    /// often is written once per `window`).
    pub fn with_window(window: Duration) -> Self {
        Self {
            window,
            held: Mutex::new(HashMap::new()),
        }
    }

    pub fn window(&self) -> Duration {
        self.window
    }

    /// Keeps `key` in `storage`'s tree for at least the window from now. `Ok(true)` when the file
    /// is stored and pinned (a pin this process holds that still covers the window answers
    /// without the database); `Ok(false)` when the re-check under the shared lock finds the file
    /// gone. An error, or no answer within [`PIN_WAIT`] ([`GcError::LockTimeout`]), takes no pin.
    pub async fn pin(&self, pool: &PgPool, storage: &Storage, key: &str) -> Result<bool, GcError> {
        let started = Instant::now();
        let entry = (storage.namespace(), key.to_string());
        if self
            .held
            .lock()
            .get(&entry)
            .is_some_and(|until| *until >= started + self.window)
        {
            return Ok(true);
        }
        let lifetime = self.window * 2;
        let taken = tokio::time::timeout(PIN_WAIT, take(pool, storage, key, lifetime))
            .await
            .map_err(|_| GcError::LockTimeout)??;
        if taken {
            // Counted from before the row's clock read, so it ends no later than the row.
            self.remember(entry, started + lifetime);
        }
        Ok(taken)
    }

    fn remember(&self, entry: (Namespace, String), until: Instant) {
        let mut held = self.held.lock();
        if held.len() >= HELD_ENTRIES && !held.contains_key(&entry) {
            let useful = Instant::now() + self.window;
            held.retain(|_, until| *until >= useful);
            if held.len() >= HELD_ENTRIES {
                held.clear();
            }
        }
        held.insert(entry, until);
    }
}

/// One pin: the shared lock, the re-check and the row, in one transaction. A file found gone
/// rolls it back.
async fn take(
    pool: &PgPool,
    storage: &Storage,
    key: &str,
    lifetime: Duration,
) -> Result<bool, GcError> {
    let mut tx = pool.begin().await?;
    lock_store_shared_within(&mut tx, PIN_WAIT).await?;
    if !storage.exist(key).await? {
        return Ok(false);
    }
    sqlx::query(
        "INSERT INTO ops.blob_handoff_pins (namespace, cid, expires_at) \
         VALUES ($1, $2, timezone('UTC', clock_timestamp()) + make_interval(secs => $3)) \
         ON CONFLICT (namespace, cid) DO UPDATE \
         SET expires_at = GREATEST(ops.blob_handoff_pins.expires_at, EXCLUDED.expires_at)",
    )
    .bind(storage.namespace().name())
    .bind(key)
    .bind(lifetime.as_secs_f64())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// The keys among `keys` a live pin holds in one of `namespaces`. Read under the exclusive store
/// lock, it sees every pin committed before the lock was granted. `now()` is the transaction's
/// start, never later than the unlink, so a pin counts as live at least until it expires.
pub async fn pinned_among(
    conn: &mut sqlx::PgConnection,
    namespaces: &[Namespace],
    keys: &[String],
) -> Result<HashSet<String>, GcError> {
    if keys.is_empty() {
        return Ok(HashSet::new());
    }
    let names: Vec<&str> = namespaces.iter().map(|n| n.name()).collect();
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT cid FROM ops.blob_handoff_pins \
         WHERE namespace = ANY($1) AND cid = ANY($2) AND expires_at > timezone('UTC', now())",
    )
    .bind(&names)
    .bind(keys)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Deletes up to [`SWEEP_BATCH`] expired pins and answers how many. A pin pushed later
/// meanwhile is kept: the outer predicate is re-read on the locked row.
pub async fn sweep(pool: &PgPool) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(
        "DELETE FROM ops.blob_handoff_pins \
         WHERE (namespace, cid) IN ( \
             SELECT namespace, cid FROM ops.blob_handoff_pins \
             WHERE expires_at <= timezone('UTC', clock_timestamp()) \
             ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED) \
           AND expires_at <= timezone('UTC', clock_timestamp())",
    )
    .bind(SWEEP_BATCH)
    .execute(pool)
    .await?
    .rows_affected())
}

#[cfg(test)]
mod tests {
    use super::super::{
        GcOptions, Pins, collect, lock_store_exclusive, lock_store_exclusive_within,
        published_among, referenced_among, referenced_rows_among_in, referenced_rows_among_on,
        scan_scenes, unlink_orphans_on,
    };
    use super::*;
    use bytes::Bytes;

    const COLLECT_NOW: GcOptions = GcOptions {
        dry_run: false,
        min_age: Duration::ZERO,
        allow_empty_reference_set: true,
    };

    /// A store over a database of its own holding one unreferenced blob.
    async fn rig() -> Option<(PgPool, Storage, String, std::path::PathBuf)> {
        let pool = crate::db::scratch::isolated_pool(4).await?;
        let dir = std::env::temp_dir().join(format!("handoff-{}", uuid::Uuid::new_v4().simple()));
        let storage = Storage::from_config(&dir).await.unwrap();
        let body = Bytes::from(format!("handoff {}", uuid::Uuid::new_v4()));
        let key = dcl_auth::hash_bytes_v1(&body);
        storage.store(&key, body).await.unwrap();
        Some((pool, storage, key, dir))
    }

    async fn rows(pool: &PgPool, key: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM ops.blob_handoff_pins WHERE cid = $1")
            .bind(key)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    async fn expire(pool: &PgPool, key: &str) {
        sqlx::query(
            "UPDATE ops.blob_handoff_pins \
             SET expires_at = timezone('UTC', now()) - interval '1 second' WHERE cid = $1",
        )
        .bind(key)
        .execute(pool)
        .await
        .unwrap();
    }

    /// Every unlink check keeps a pinned key; the charge for published content does not count
    /// it; once the pin expires the collector takes the file and the sweep the row.
    #[tokio::test]
    async fn a_live_pin_keeps_a_blob_from_every_unlink_check() {
        let Some((pool, storage, key, dir)) = rig().await else {
            return;
        };
        let pins = HandoffPins::default();
        assert!(pins.pin(&pool, &storage, &key).await.unwrap());
        let keys = vec![key.clone()];
        let tree = Pins::new(&storage, &[]);
        assert!(
            referenced_among(&pool, tree, &keys)
                .await
                .unwrap()
                .contains(&key)
        );
        let mut conn = pool.acquire().await.unwrap();
        assert!(
            referenced_rows_among_on(&mut conn, &keys)
                .await
                .unwrap()
                .contains(&key)
        );
        let content = referenced_rows_among_in(&mut conn, Namespace::Content, &keys).await;
        assert!(content.unwrap().contains(&key));
        let private = referenced_rows_among_in(&mut conn, Namespace::ItemFiles, &keys).await;
        assert!(private.unwrap().is_empty(), "a pin holds its own tree only");
        drop(conn);
        assert!(
            published_among(&pool, tree, &keys)
                .await
                .unwrap()
                .is_empty()
        );

        let report = collect(&pool, &storage, &[], COLLECT_NOW).await.unwrap();
        assert_eq!((report.candidates, report.removed), (1, 0), "{report:?}");
        let scan = scan_scenes(&pool, &keys).await.unwrap();
        let mut lock = lock_store_exclusive(&pool).await.unwrap();
        let failed = unlink_orphans_on(&mut lock, tree, &keys, &scan)
            .await
            .unwrap();
        lock.commit().await.unwrap();
        assert!(failed.is_empty());
        assert!(
            storage.exist(&key).await.unwrap(),
            "a staged-blob reclaim keeps it"
        );

        expire(&pool, &key).await;
        assert_eq!(sweep(&pool).await.unwrap(), 1);
        assert_eq!(rows(&pool, &key).await, 0);
        let report = collect(&pool, &storage, &[], COLLECT_NOW).await.unwrap();
        assert_eq!(report.removed, 1, "{report:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The paused handoff: the gateway opens the file a while after the response, while the
    /// collector runs; within the window it finds the file, past it the promise ends.
    #[tokio::test]
    async fn a_delayed_reader_finds_the_file_within_the_window_only() {
        let Some((pool, storage, key, dir)) = rig().await else {
            return;
        };
        let pins = HandoffPins::with_window(Duration::from_millis(400));
        assert!(pins.pin(&pool, &storage, &key).await.unwrap());
        tokio::time::sleep(Duration::from_millis(200)).await;
        let report = collect(&pool, &storage, &[], COLLECT_NOW).await.unwrap();
        assert_eq!(report.removed, 0, "{report:?}");
        assert!(
            storage.open(&key).await.unwrap().is_some(),
            "the gateway opens it"
        );

        // Past twice the window the row has expired by the database clock.
        tokio::time::sleep(Duration::from_millis(700)).await;
        let report = collect(&pool, &storage, &[], COLLECT_NOW).await.unwrap();
        assert_eq!(report.removed, 1, "{report:?}");
        assert!(storage.open(&key).await.unwrap().is_none());
        assert!(
            !pins.pin(&pool, &storage, &key).await.unwrap(),
            "nothing to pin"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A pin waits for an unlink batch holding the exclusive lock and then finds the file gone,
    /// so it takes no pin; a pin committed first is seen by the batch that follows.
    #[tokio::test]
    async fn a_pin_and_an_unlink_batch_are_ordered_by_the_store_lock() {
        let Some((pool, storage, key, dir)) = rig().await else {
            return;
        };
        let storage = std::sync::Arc::new(storage);
        let mut batch = lock_store_exclusive(&pool).await.unwrap();
        let pinning = tokio::spawn({
            let (pool, storage, key) = (pool.clone(), storage.clone(), key.clone());
            async move { HandoffPins::default().pin(&pool, &storage, &key).await }
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!pinning.is_finished(), "the pin waits for the batch");
        let keys = vec![key.clone()];
        let referenced = referenced_rows_among_in(&mut batch, Namespace::Content, &keys).await;
        assert!(referenced.unwrap().is_empty());
        storage.delete_strict(&key).await.unwrap();
        batch.commit().await.unwrap();
        assert!(
            !pinning.await.unwrap().unwrap(),
            "the re-check finds it gone"
        );
        assert_eq!(rows(&pool, &key).await, 0);

        let body = Bytes::from(format!("again {}", uuid::Uuid::new_v4()));
        let other = dcl_auth::hash_bytes_v1(&body);
        storage.store(&other, body).await.unwrap();
        assert!(
            HandoffPins::default()
                .pin(&pool, &storage, &other)
                .await
                .unwrap()
        );
        let mut batch = lock_store_exclusive(&pool).await.unwrap();
        let others = vec![other.clone()];
        let referenced = referenced_rows_among_in(&mut batch, Namespace::Content, &others).await;
        assert!(referenced.unwrap().contains(&other));
        batch.rollback().await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A batch that holds the lock past the budget makes the pin fail within it, leaving the
    /// caller to serve its descriptor; a held pin answers without the database.
    #[tokio::test]
    async fn a_pin_gives_up_after_its_budget_and_a_held_pin_skips_the_database() {
        let Some((pool, storage, key, dir)) = rig().await else {
            return;
        };
        let pins = HandoffPins::default();
        let batch = lock_store_exclusive_within(&pool, Duration::from_secs(5))
            .await
            .unwrap();
        let started = Instant::now();
        let refused = pins.pin(&pool, &storage, &key).await;
        assert!(matches!(refused, Err(GcError::LockTimeout)), "{refused:?}");
        assert!(started.elapsed() < PIN_WAIT + Duration::from_millis(500));
        batch.rollback().await.unwrap();

        assert!(pins.pin(&pool, &storage, &key).await.unwrap());
        sqlx::query("DELETE FROM ops.blob_handoff_pins")
            .execute(&pool)
            .await
            .unwrap();
        assert!(pins.pin(&pool, &storage, &key).await.unwrap());
        assert_eq!(
            rows(&pool, &key).await,
            0,
            "the held pin answered from memory"
        );
        // Another process holds no pin of its own and writes the row.
        assert!(
            HandoffPins::default()
                .pin(&pool, &storage, &key)
                .await
                .unwrap()
        );
        assert_eq!(rows(&pool, &key).await, 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Without the pin table nothing is unlinked: every check fails, and so does a pin.
    #[tokio::test]
    async fn unlinks_fail_closed_without_the_pin_table() {
        let Some((pool, storage, key, dir)) = rig().await else {
            return;
        };
        sqlx::query("DROP TABLE ops.blob_handoff_pins")
            .execute(&pool)
            .await
            .unwrap();
        assert!(collect(&pool, &storage, &[], COLLECT_NOW).await.is_err());
        assert!(storage.exist(&key).await.unwrap());
        let keys = vec![key.clone()];
        let mut conn = pool.acquire().await.unwrap();
        assert!(referenced_rows_among_on(&mut conn, &keys).await.is_err());
        drop(conn);
        assert!(
            HandoffPins::default()
                .pin(&pool, &storage, &key)
                .await
                .is_err()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The sweep deletes expired rows only, in bounded batches, and a pin pushed later survives.
    #[tokio::test]
    async fn the_sweep_deletes_expired_pins_only() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        sqlx::query(
            "INSERT INTO ops.blob_handoff_pins (namespace, cid, expires_at) \
             SELECT 'content', 'expired-' || n, timezone('UTC', now()) - interval '1 minute' \
             FROM generate_series(1, $1) n \
             UNION ALL SELECT 'content', 'live', timezone('UTC', now()) + interval '1 minute'",
        )
        .bind(i32::try_from(SWEEP_BATCH).unwrap() + 3)
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(sweep(&pool).await.unwrap(), SWEEP_BATCH.unsigned_abs());
        assert_eq!(sweep(&pool).await.unwrap(), 3);
        assert_eq!(sweep(&pool).await.unwrap(), 0);
        let left: Vec<String> = sqlx::query_scalar("SELECT cid FROM ops.blob_handoff_pins")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(left, ["live"]);
    }
}
