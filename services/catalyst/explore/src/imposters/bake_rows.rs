//! The bake queue of the imposter publications (`IMPOSTERS_DIR`), kept as
//! rows of `ops.imposter_bakes` ([`PgBakeRows`]) so every replica's misses
//! reach the one baker: a row per archive (`version`, `level`, `x`, `y`,
//! `key`), `queued`, `baking` or `resting`. Its `realm` is the address the
//! missing request named (a URL of a realm in the table), which the bake loads
//! and whose scenes the caller checked to give the tile that key (`scenes`).
//! Realms with other scenes at one tile so ask for rows of their own, and
//! realms with the same scenes share one. A realm waits for one key of a tile:
//! a miss of another replaces the row it has queued, in its place. Only rows of
//! the version this build's renderer writes (`BAKE_VERSION`) are claimed, and
//! those of one version hold back no other: while a new version rolls out,
//! each build bakes its own.
//!
//! Any replica queues a missed archive ([`RowBakes::enqueue`]): detached
//! from the request, which never waits on the enqueue. Nothing is queued
//! while a `baking` row of the realm has a tile above it: that bake makes it,
//! and the renderer's own downloads of the tiles below it miss. A row is of
//! one of two classes, decided by the asking replica from the publications
//! and stored in `rebake`: a tile with no published archive in its version,
//! or a rebake of a tile that has one under another key. Tiles never baked come first: a rebake is
//! queued only while fewer than `BVIMPOSTERS_BAKE_QUEUE_DEPTH` rows of the
//! realm in its version are `queued` or `baking`, a never-baked tile while
//! fewer than that many never-baked rows are, so queued rebakes never keep one
//! out (at most twice the depth is open for a realm and version), and each class has its own
//! pause, asked tiles and enqueue slots on a replica. The process holding
//! the `imposters-bake` lease claims the never-baked rows of every realm
//! before the rebakes, oldest first within each ([`BakeRows::claim`], `FOR
//! UPDATE SKIP LOCKED`), which draws the row's `claims` from a sequence and moves
//! `not_before` to the claim's expiry (the bake timeout plus a grace); every
//! later write of that bake names the `claims` it drew, so a late one writes
//! nothing, even on a row deleted and made again. A `baking` row is not
//! claimable; an expired one is its baker's death, counted as a failed bake
//! ([`BakeRows::reclaim`]), and one no baker reclaimed for
//! [`BAKING_RETENTION`] is queued again by the shared sweep.
//!
//! A finished bake leaves the row `resting` until `not_before`: the bake
//! cooldown, or the refusal time once `failures` reaches
//! `BVIMPOSTERS_BAKE_MAX_FAILURES`. A miss queues a resting row again only
//! past that time, with its failures kept; a kept bake resets them. Another
//! key of the tile is another row, which neither holds back. A bake
//! that kept nothing because its archives could not be published, or
//! conflict with healthy ones, rests without counting. A renderer that fails
//! or outlives the timeout has the archives it finished published, with their
//! degraded marks; it counts as a failure unless it timed out having placed
//! an archive that was not there. So has one that ends without the archive it
//! was asked for, which counts unless the publications refused zips of it. A realm that is not
//! ready gives the tile back uncounted, and so does a lost lease or a
//! shutdown while the renderer runs; once the harvest has started it is
//! awaited and its own outcome written.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use tokio_util::sync::CancellationToken;

use dcl_imposter_tiles::BAKE_VERSION;

use crate::imposters::bake::{
    self, BakeConfig, BakeConflict, BakeTarget, Baked, PublishUnavailable, StaleKey, Unfinished,
};
use crate::imposters::key::{ImposterKey, TileKey};
use crate::jobs::{Fence, Jobs, file_maintenance::FileMaintenance};

/// One replica asks for the same archive at most this often.
const SAME_ARCHIVE_PAUSE: Duration = Duration::from_secs(30);
/// A replica asks for nothing this long after an enqueue that found the
/// queue full or failed.
const IDLE_PAUSE: Duration = Duration::from_secs(5);
/// Enqueue statements one replica runs at once for each class of row.
const ENQUEUES_IN_FLIGHT: usize = 2;
const ENQUEUE_TIMEOUT: Duration = Duration::from_secs(10);
/// Class reads (one ledger probe each) one replica runs at once; a miss past
/// them asks nothing, and its next miss asks again.
const CLASS_READS_IN_FLIGHT: usize = 8;
/// How long a class read may take before the miss asks nothing.
const CLASS_READ_TIMEOUT: Duration = Duration::from_secs(2);
/// Tiles one replica remembers as published, so their misses read nothing:
/// nothing removes an archive, so the answer holds.
const MAX_KNOWN_PUBLISHED: usize = 100_000;
const MAX_ASKED: usize = 10_000;
/// How long a tile waits for a realm whose `/about` is not a 200.
const REALM_RETRY: Duration = Duration::from_secs(60);
const SWEEP_INTERVAL: Duration = Duration::from_secs(3600);
const SWEEP_BATCH: i64 = 256;
const SWEEP_MAX_BATCHES: usize = 16;
const SWEEP_PHASE_LIMIT: u64 = SWEEP_BATCH as u64 * SWEEP_MAX_BATCHES as u64;
/// A failed tile's row is kept this long past its `not_before`.
const FAILURE_RETENTION: Duration = Duration::from_secs(7 * 24 * 3600);
/// A queued row with no failures that no baker took is dropped at this
/// age; one with failures is kept [`FAILURE_RETENTION`], so its count holds.
const QUEUED_RETENTION: Duration = Duration::from_secs(3600);
/// A `baking` row no baker reclaimed is queued again this long past its
/// expiry: a live baker reclaims at the expiry itself.
const BAKING_RETENTION: Duration = Duration::from_secs(3600);
const STATUS_TTL: Duration = Duration::from_secs(10);
const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ERROR_CHARS: usize = 500;
/// Outcome writes refused for a reason of their own ([`transient`] false)
/// before the baker writes the outcome once more without its error text.
const SETTLE_ATTEMPTS: u32 = 5;
/// Rows a status read lists at most.
const SNAPSHOT_ROWS: i64 = 200;

/// What an enqueue did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Enqueued {
    Queued,
    /// The realm's depth is taken.
    Full,
    /// The archive is already queued or baking, or a bake of the realm of a
    /// tile above it runs.
    Present,
    /// The archive rests for this long yet.
    Resting(Duration),
    /// Another replica held the realm's enqueue lock.
    Busy,
}

impl Enqueued {
    pub fn queued(self) -> bool {
        self == Self::Queued
    }
}

/// What a sweep did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Swept {
    pub deleted: u64,
    /// `baking` rows without a baker, queued again.
    pub requeued: u64,
}

impl Swept {
    fn progress(self) -> String {
        let mut message = format!(
            "removed {} bake rows, queued {} again",
            self.deleted, self.requeued
        );
        if self.deleted == SWEEP_PHASE_LIMIT || self.requeued == SWEEP_PHASE_LIMIT {
            message.push_str(" (capped)");
        }
        message
    }
}

/// A claimed archive: `claims` fences every later write of this bake.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Claim {
    /// The realm the row was queued for: the address of the realm a missing
    /// request named, which the renderer loads.
    pub realm: String,
    pub archive: ImposterKey,
    pub claims: i64,
    /// The failures the row held when claimed.
    pub failures: u32,
}

/// An archive refused until `until` (Unix seconds) after `failures` failed
/// bakes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refused {
    pub archive: ImposterKey,
    pub until: u64,
    pub failures: u32,
}

/// The queue as `/status` shows it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    /// In claim order: never-baked tiles, then rebakes, oldest first.
    pub queued: Vec<TileKey>,
    /// The ones of `queued` that are rebakes.
    pub rebakes: Vec<TileKey>,
    pub baking: Vec<TileKey>,
    pub refused: Vec<Refused>,
}

/// The waits and bounds of the queue; tests shorten them.
#[derive(Clone, Debug)]
pub struct Policy {
    /// How long a baked archive rests.
    pub cooldown: Duration,
    /// Failed bakes in a row before an archive is refused for `refusal`.
    pub max_failures: u32,
    pub refusal: Duration,
    /// How long a claim lasts: the bake timeout plus a grace.
    pub lease: Duration,
    pub realm_retry: Duration,
    /// How often the baker looks for a queued row and retries a failed write.
    pub poll: Duration,
}

impl Policy {
    pub fn new(max_failures: u32, refusal: Duration, bake_timeout: Duration) -> Self {
        Self {
            cooldown: bake::BAKE_COOLDOWN,
            max_failures,
            refusal,
            lease: bake_timeout + bake::HOLD_GRACE,
            realm_retry: REALM_RETRY,
            poll: bake::POLL,
        }
    }

    /// The failures and rest of a row whose bake failed as its archive's own.
    fn failed(&self, claim: &Claim) -> (u32, Duration) {
        let failures = claim.failures.saturating_add(1);
        let rest = if failures >= self.max_failures {
            self.refusal
        } else {
            self.cooldown
        };
        (failures, rest)
    }
}

/// The stored queue. Every time is the database's own clock.
#[async_trait::async_trait]
pub trait BakeRows: Send + Sync + std::fmt::Debug {
    /// Queues `archive` for a bake that loads `realm`, unless its row is
    /// queued, baking or resting before its time, a `baking` row of `realm`
    /// has a tile above it, or its class is full: for a `rebake`, `depth` rows of
    /// `realm` already queued or baking; for a tile never baked, `depth` such
    /// rows that are no rebakes. The archive's own row is looked at first. A
    /// row `realm` has queued for another key of the tile is replaced, and
    /// `archive` takes its place. Rows of other versions count for nothing.
    async fn enqueue(
        &self,
        realm: &str,
        archive: ImposterKey,
        rebake: bool,
        depth: usize,
    ) -> Result<Enqueued>;
    /// Rests every expired `baking` row of any realm, counting a failed
    /// bake; answers how many.
    async fn reclaim(&self, policy: &Policy) -> Result<u64>;
    /// Claims a due `queued` row of any realm, of [`BAKE_VERSION`], for
    /// `lease`, under a `claims`
    /// no claim had before: the oldest never-baked tile, and the oldest
    /// rebake only when none is due.
    async fn claim(&self, lease: Duration) -> Result<Option<Claim>>;
    /// Rests the claimed row for `rest` with `failures`; `false` when the
    /// claim is no longer the row's.
    async fn rest(
        &self,
        claim: &Claim,
        failures: u32,
        rest: Duration,
        error: Option<&str>,
    ) -> Result<bool>;
    /// Gives the claimed row back to the queue, claimable after `after`,
    /// its failures and its place kept; `false` when the claim is no longer
    /// the row's.
    async fn release(&self, claim: &Claim, after: Duration) -> Result<bool>;
    /// Deletes rested rows without failures, failed rows
    /// [`FAILURE_RETENTION`] past their time, queued rows without failures
    /// older than [`QUEUED_RETENTION`] and queued rows with failures older
    /// than [`FAILURE_RETENTION`], then queues again, as new, the `baking` rows
    /// [`BAKING_RETENTION`] past their expiry. The SQL implementation checks
    /// the supplied generation before each batch commits. Concurrent passes
    /// skip locked rows and revisit them on a later pass.
    async fn sweep(&self, fence: Option<&Fence>) -> Result<Swept>;
    /// The open rows of every realm and the archives refused at `max_failures`.
    async fn snapshot(&self, max_failures: u32) -> Result<Snapshot>;
    /// The archives of `archive`'s version inside its tile (its own and those
    /// below it) recorded as holding a scene that failed.
    async fn degraded_within(&self, archive: &ImposterKey) -> Result<Vec<ImposterKey>>;
    /// Records `archives` as holding a scene that failed; one recorded
    /// before stays as it was.
    async fn record_degraded(&self, archives: &[ImposterKey]) -> Result<()>;
}

/// The production queue: `ops.imposter_bakes`.
#[derive(Clone, Debug)]
pub struct PgBakeRows {
    pool: sqlx::PgPool,
}

impl PgBakeRows {
    pub fn new(pool: sqlx::PgPool) -> Self {
        Self { pool }
    }
}

fn level_of(tile: &TileKey) -> i16 {
    i16::from(tile.level)
}

fn failures_of(failures: u32) -> i32 {
    i32::try_from(failures).unwrap_or(i32::MAX)
}

fn stored_tile(level: i16, x: i32, y: i32) -> Result<TileKey> {
    u8::try_from(level)
        .ok()
        .and_then(|level| TileKey::new(level, x, y))
        .with_context(|| format!("ops.imposter_bakes holds no tile at {level}/{x},{y}"))
}

fn stored_archive(version: i16, tile: TileKey, key: &str) -> Result<ImposterKey> {
    u16::try_from(version)
        .ok()
        .zip(dcl_imposter_tiles::parse_key(key))
        .and_then(|(version, key)| ImposterKey::new(version, tile.level, tile.x, tile.y, key))
        .with_context(|| {
            format!(
                "ops.imposter_bakes asks for no archive at v{version}/{} {key:?}",
                tile.label()
            )
        })
}

fn stored_version(version: u16) -> i16 {
    i16::try_from(version).unwrap_or(i16::MAX)
}

fn version_of(archive: &ImposterKey) -> i16 {
    stored_version(archive.version)
}

/// `error` as a row stores it: at most [`MAX_ERROR_CHARS`], each control
/// character (a NUL, which a `text` value refuses, included) a space.
fn capped(error: &str) -> String {
    error
        .chars()
        .take(MAX_ERROR_CHARS)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// Whether a failed outcome write may succeed when repeated unchanged: the
/// connection, the pool, a cancelled or timed-out statement, a server that
/// is shutting down or out of resources, a deadlock. Any other error, one
/// this does not know included, is the write's own.
fn transient(error: &anyhow::Error) -> bool {
    error
        .chain()
        .filter_map(|cause| cause.downcast_ref::<sqlx::Error>())
        .any(|e| match e {
            sqlx::Error::Io(_)
            | sqlx::Error::Tls(_)
            | sqlx::Error::PoolTimedOut
            | sqlx::Error::PoolClosed
            | sqlx::Error::WorkerCrashed => true,
            sqlx::Error::Database(db) => db.code().is_some_and(|code| {
                ["08", "40", "53", "57"]
                    .iter()
                    .any(|class| code.starts_with(class))
                    || code == "55P03"
            }),
            _ => false,
        })
}

impl PgBakeRows {
    /// The enqueue under the realm's lock, which `tx` holds.
    async fn enqueue_locked(
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        realm: &str,
        archive: ImposterKey,
        rebake: bool,
        depth: usize,
    ) -> Result<Enqueued> {
        let tile = archive.tile;
        let held: Option<(String, f64)> = sqlx::query_as(
            "SELECT status, \
                    extract(epoch FROM not_before - timezone('UTC', now()))::float8 \
               FROM ops.imposter_bakes \
              WHERE version = $1 AND level = $2 AND x = $3 AND y = $4 AND key = $5",
        )
        .bind(version_of(&archive))
        .bind(level_of(&tile))
        .bind(tile.x)
        .bind(tile.y)
        .bind(archive.hex())
        .fetch_optional(&mut **tx)
        .await
        .with_context(|| format!("reading the bake row of {}", archive.rel()))?;
        match held {
            Some((status, _)) if status != "resting" => return Ok(Enqueued::Present),
            Some((_, rest)) if rest > 0.0 => {
                let rest = Duration::try_from_secs_f64(rest).unwrap_or(Duration::MAX);
                return Ok(Enqueued::Resting(rest));
            }
            _ => {}
        }
        // The realm's scenes changed since it asked for another key of the
        // tile: that bake would end as stale.
        let replaced: Option<chrono::NaiveDateTime> = sqlx::query_scalar(
            "WITH replaced AS (\
               DELETE FROM ops.imposter_bakes \
                WHERE status = 'queued' AND realm = $1 AND level = $2 AND x = $3 AND y = $4 \
                  AND version = $5 \
               RETURNING queued_at) \
             SELECT min(queued_at) FROM replaced",
        )
        .bind(realm)
        .bind(level_of(&tile))
        .bind(tile.x)
        .bind(tile.y)
        .bind(version_of(&archive))
        .fetch_one(&mut **tx)
        .await
        .with_context(|| format!("asking for {} instead", archive.rel()))?;
        // A bake of a tile above makes this one too.
        let covered: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM ops.imposter_bakes \
              WHERE status = 'baking' AND realm = $1 AND level > $2 \
                AND $3::bigint >= x AND $3::bigint < x::bigint + (1::bigint << level) \
                AND $4::bigint >= y AND $4::bigint < y::bigint + (1::bigint << level) \
                AND version = $5)",
        )
        .bind(realm)
        .bind(level_of(&tile))
        .bind(tile.x)
        .bind(tile.y)
        .bind(version_of(&archive))
        .fetch_one(&mut **tx)
        .await
        .context("looking for a bake that covers the tile")?;
        if covered {
            return Ok(Enqueued::Present);
        }
        // A rebake counts every open row; a tile never baked, no rebake.
        let open: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM ops.imposter_bakes \
              WHERE status IN ('queued', 'baking') AND realm = $1 \
                AND ($2 OR NOT rebake) AND version = $3",
        )
        .bind(realm)
        .bind(rebake)
        .bind(version_of(&archive))
        .fetch_one(&mut **tx)
        .await
        .context("counting the open bakes")?;
        if open >= i64::try_from(depth).unwrap_or(i64::MAX) {
            return Ok(Enqueued::Full);
        }
        // A claim or an outcome takes no lock: the row is written only as read.
        let queued = sqlx::query(
            "INSERT INTO ops.imposter_bakes (version, level, x, y, key, realm, rebake, queued_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, coalesce($8, timezone('UTC', now()))) \
             ON CONFLICT (version, level, x, y, key) DO UPDATE \
               SET status = 'queued', realm = EXCLUDED.realm, rebake = EXCLUDED.rebake, \
                   queued_at = EXCLUDED.queued_at, \
                   not_before = timezone('UTC', now()), updated_at = timezone('UTC', now()) \
               WHERE imposter_bakes.status = 'resting' \
                 AND imposter_bakes.not_before <= timezone('UTC', now())",
        )
        .bind(version_of(&archive))
        .bind(level_of(&tile))
        .bind(tile.x)
        .bind(tile.y)
        .bind(archive.hex())
        .bind(realm)
        .bind(rebake)
        .bind(replaced)
        .execute(&mut **tx)
        .await
        .with_context(|| format!("queueing the bake of {}", archive.rel()))?
        .rows_affected();
        Ok(if queued > 0 {
            Enqueued::Queued
        } else {
            Enqueued::Present
        })
    }
}

#[async_trait::async_trait]
impl BakeRows for PgBakeRows {
    async fn enqueue(
        &self,
        realm: &str,
        archive: ImposterKey,
        rebake: bool,
        depth: usize,
    ) -> Result<Enqueued> {
        let mut tx = self
            .pool
            .begin()
            .await
            .context("opening the bake enqueue")?;
        // The count and the insert of two replicas must not interleave, or
        // both pass the realm's depth.
        let alone: bool = sqlx::query_scalar(
            "SELECT pg_try_advisory_xact_lock(\
               hashtextextended('ops.imposter_bakes:enqueue:' || $1, 0))",
        )
        .bind(realm)
        .fetch_one(&mut *tx)
        .await
        .context("locking the bake enqueue")?;
        if !alone {
            return Ok(Enqueued::Busy);
        }
        let asked = Self::enqueue_locked(&mut tx, realm, archive, rebake, depth).await;
        // The lock ends here, not at a rollback run after the answer, or the
        // next ask is told `Busy` by an enqueue already answered. One that
        // answers `Present` may have dropped the realm's older ask.
        if matches!(asked, Ok(Enqueued::Queued | Enqueued::Present)) {
            tx.commit().await.context("committing the bake enqueue")?;
        } else if let Err(error) = tx.rollback().await {
            tracing::debug!(%error, "ending a bake enqueue that queued nothing");
        }
        asked
    }

    async fn reclaim(&self, policy: &Policy) -> Result<u64> {
        let reclaimed = sqlx::query(
            "UPDATE ops.imposter_bakes \
                SET status = 'resting', failures = failures + 1, \
                    not_before = timezone('UTC', now()) + make_interval(secs => \
                      CASE WHEN failures + 1 >= $1 THEN $2 ELSE $3 END), \
                    last_error = 'its baker died during the bake', \
                    updated_at = timezone('UTC', now()) \
              WHERE status = 'baking' AND not_before <= timezone('UTC', now())",
        )
        .bind(failures_of(policy.max_failures))
        .bind(policy.refusal.as_secs_f64())
        .bind(policy.cooldown.as_secs_f64())
        .execute(&self.pool)
        .await
        .context("reclaiming expired bakes")?
        .rows_affected();
        Ok(reclaimed)
    }

    async fn claim(&self, lease: Duration) -> Result<Option<Claim>> {
        let claimed: Option<(String, i16, i32, i32, i64, i32, i16, String)> = sqlx::query_as(
            "UPDATE ops.imposter_bakes b \
                SET status = 'baking', \
                    claims = nextval('ops.imposter_bake_claims'), \
                    not_before = timezone('UTC', now()) + make_interval(secs => $1), \
                    updated_at = timezone('UTC', now()) \
               FROM (SELECT version, level, x, y, key FROM ops.imposter_bakes \
                      WHERE status = 'queued' AND version = $2 \
                        AND not_before <= timezone('UTC', now()) \
                      ORDER BY rebake, queued_at, level, x, y \
                      LIMIT 1 FOR UPDATE SKIP LOCKED) next \
              WHERE b.version = next.version AND b.level = next.level \
                AND b.x = next.x AND b.y = next.y AND b.key = next.key \
             RETURNING b.realm, b.level, b.x, b.y, b.claims, b.failures, b.version, b.key",
        )
        .bind(lease.as_secs_f64())
        .bind(stored_version(BAKE_VERSION))
        .fetch_optional(&self.pool)
        .await
        .context("claiming a bake")?;
        claimed
            .map(|(realm, level, x, y, claims, failures, version, key)| {
                let tile = stored_tile(level, x, y)?;
                Ok(Claim {
                    realm,
                    archive: stored_archive(version, tile, &key)?,
                    claims,
                    failures: u32::try_from(failures).unwrap_or(0),
                })
            })
            .transpose()
    }

    async fn rest(
        &self,
        claim: &Claim,
        failures: u32,
        rest: Duration,
        error: Option<&str>,
    ) -> Result<bool> {
        let rested = sqlx::query(
            "UPDATE ops.imposter_bakes \
                SET status = 'resting', failures = $7, \
                    not_before = timezone('UTC', now()) + make_interval(secs => $8), \
                    last_error = $9, updated_at = timezone('UTC', now()) \
              WHERE version = $1 AND level = $2 AND x = $3 AND y = $4 AND key = $5 \
                AND status = 'baking' AND claims = $6",
        )
        .bind(version_of(&claim.archive))
        .bind(level_of(&claim.archive.tile))
        .bind(claim.archive.tile.x)
        .bind(claim.archive.tile.y)
        .bind(claim.archive.hex())
        .bind(claim.claims)
        .bind(failures_of(failures))
        .bind(rest.as_secs_f64())
        .bind(error.map(capped))
        .execute(&self.pool)
        .await
        .with_context(|| format!("recording the bake of {}", claim.archive.rel()))?
        .rows_affected();
        Ok(rested > 0)
    }

    async fn release(&self, claim: &Claim, after: Duration) -> Result<bool> {
        let released = sqlx::query(
            "UPDATE ops.imposter_bakes \
                SET status = 'queued', \
                    not_before = timezone('UTC', now()) + make_interval(secs => $7), \
                    updated_at = timezone('UTC', now()) \
              WHERE version = $1 AND level = $2 AND x = $3 AND y = $4 AND key = $5 \
                AND status = 'baking' AND claims = $6",
        )
        .bind(version_of(&claim.archive))
        .bind(level_of(&claim.archive.tile))
        .bind(claim.archive.tile.x)
        .bind(claim.archive.tile.y)
        .bind(claim.archive.hex())
        .bind(claim.claims)
        .bind(after.as_secs_f64())
        .execute(&self.pool)
        .await
        .with_context(|| format!("giving back the bake of {}", claim.archive.rel()))?
        .rows_affected();
        Ok(released > 0)
    }

    async fn sweep(&self, fence: Option<&Fence>) -> Result<Swept> {
        // Bound both phases independently so a backlog cannot starve reclamation.
        let mut deleted = 0;
        for _ in 0..SWEEP_MAX_BATCHES {
            let mut tx = self.pool.begin().await?;
            let count = sqlx::query(
                "WITH victims AS (
                    SELECT version, level, x, y, key FROM ops.imposter_bakes
                    WHERE (status = 'resting' AND failures = 0
                     AND not_before <= timezone('UTC', now()))
                 OR (status = 'resting' AND failures > 0
                     AND not_before <= timezone('UTC', now()) - make_interval(secs => $1))
                 OR (status = 'queued' AND failures = 0
                     AND queued_at <= timezone('UTC', now()) - make_interval(secs => $2))
                 OR (status = 'queued' AND failures > 0
                     AND queued_at <= timezone('UTC', now()) - make_interval(secs => $1))
                    ORDER BY version, level, x, y, key LIMIT $3 FOR UPDATE SKIP LOCKED
                 )
                 DELETE FROM ops.imposter_bakes b USING victims v
                 WHERE (b.version,b.level,b.x,b.y,b.key) = (v.version,v.level,v.x,v.y,v.key)",
            )
            .bind(FAILURE_RETENTION.as_secs_f64())
            .bind(QUEUED_RETENTION.as_secs_f64())
            .bind(SWEEP_BATCH)
            .execute(&mut *tx)
            .await
            .context("sweeping the bake rows")?
            .rows_affected();
            crate::jobs::check_fence(fence, &mut tx).await?;
            tx.commit().await?;
            deleted += count;
            if count < SWEEP_BATCH as u64 {
                break;
            }
        }
        let mut requeued = 0;
        for _ in 0..SWEEP_MAX_BATCHES {
            let mut tx = self.pool.begin().await?;
            let count = sqlx::query(
                "WITH abandoned AS (
                    SELECT version, level, x, y, key FROM ops.imposter_bakes
                    WHERE status = 'baking'
                      AND not_before <= timezone('UTC', now()) - make_interval(secs => $1)
                    ORDER BY version, level, x, y, key LIMIT $2 FOR UPDATE SKIP LOCKED
                 )
                 UPDATE ops.imposter_bakes b
                 SET status = 'queued', queued_at = timezone('UTC', now()),
                     not_before = timezone('UTC', now()), updated_at = timezone('UTC', now())
                 FROM abandoned a
                 WHERE (b.version,b.level,b.x,b.y,b.key) = (a.version,a.level,a.x,a.y,a.key)",
            )
            .bind(BAKING_RETENTION.as_secs_f64())
            .bind(SWEEP_BATCH)
            .execute(&mut *tx)
            .await
            .context("queueing the bakes without a baker again")?
            .rows_affected();
            crate::jobs::check_fence(fence, &mut tx).await?;
            tx.commit().await?;
            requeued += count;
            if count < SWEEP_BATCH as u64 {
                break;
            }
        }
        Ok(Swept { deleted, requeued })
    }

    async fn snapshot(&self, max_failures: u32) -> Result<Snapshot> {
        let rows: Vec<(String, i16, i16, i32, i32, String, i32, i64, bool)> = sqlx::query_as(
            "SELECT status, version, level, x, y, key, failures, \
                    floor(extract(epoch FROM not_before))::bigint, rebake \
               FROM ops.imposter_bakes \
              WHERE status IN ('queued', 'baking') \
                 OR (failures >= $1 AND not_before > timezone('UTC', now())) \
              ORDER BY rebake, queued_at, level, x, y \
              LIMIT $2",
        )
        .bind(failures_of(max_failures))
        .bind(SNAPSHOT_ROWS)
        .fetch_all(&self.pool)
        .await
        .context("reading the bake rows")?;
        let mut snapshot = Snapshot::default();
        for (status, version, level, x, y, key, failures, until, rebake) in rows {
            let Ok(tile) = stored_tile(level, x, y) else {
                continue;
            };
            match status.as_str() {
                "queued" => {
                    snapshot.queued.push(tile);
                    if rebake {
                        snapshot.rebakes.push(tile);
                    }
                }
                "baking" => snapshot.baking.push(tile),
                _ => {
                    let Ok(archive) = stored_archive(version, tile, &key) else {
                        continue;
                    };
                    snapshot.refused.push(Refused {
                        archive,
                        until: u64::try_from(until).unwrap_or(0),
                        failures: u32::try_from(failures).unwrap_or(0),
                    });
                }
            }
        }
        Ok(snapshot)
    }

    async fn degraded_within(&self, archive: &ImposterKey) -> Result<Vec<ImposterKey>> {
        let tile = archive.tile;
        let extent = 1i32 << tile.level;
        let rows: Vec<(i16, i32, i32, String)> = sqlx::query_as(
            "SELECT level, x, y, key FROM ops.imposter_degraded \
              WHERE version = $1 AND level <= $2 \
                AND x >= $3 AND x < $4 AND y >= $5 AND y < $6",
        )
        .bind(version_of(archive))
        .bind(level_of(&tile))
        .bind(tile.x)
        .bind(tile.x.saturating_add(extent))
        .bind(tile.y)
        .bind(tile.y.saturating_add(extent))
        .fetch_all(&self.pool)
        .await
        .context("reading the degraded imposter archives")?;
        Ok(rows
            .into_iter()
            .filter_map(|(level, x, y, key)| {
                let tile = stored_tile(level, x, y).ok()?;
                stored_archive(version_of(archive), tile, &key).ok()
            })
            .collect())
    }

    async fn record_degraded(&self, archives: &[ImposterKey]) -> Result<()> {
        if archives.is_empty() {
            return Ok(());
        }
        let versions: Vec<i16> = archives.iter().map(version_of).collect();
        let levels: Vec<i16> = archives.iter().map(|a| level_of(&a.tile)).collect();
        let xs: Vec<i32> = archives.iter().map(|a| a.tile.x).collect();
        let ys: Vec<i32> = archives.iter().map(|a| a.tile.y).collect();
        let keys: Vec<String> = archives.iter().map(ImposterKey::hex).collect();
        sqlx::query(
            "INSERT INTO ops.imposter_degraded (version, level, x, y, key) \
             SELECT * FROM unnest($1::smallint[], $2::smallint[], $3::integer[], \
                                  $4::integer[], $5::text[]) \
             ON CONFLICT DO NOTHING",
        )
        .bind(versions)
        .bind(levels)
        .bind(xs)
        .bind(ys)
        .bind(keys)
        .execute(&self.pool)
        .await
        .context("recording the degraded imposter archives")?;
        Ok(())
    }
}

/// One class's guards on a replica: a flood of rebake asks spends none of
/// what a never-baked tile needs.
#[derive(Default)]
struct Guards {
    /// When this replica asks for each archive again: [`SAME_ARCHIVE_PAUSE`]
    /// after an ask, or the end of the rest the ask found.
    ask_after: HashMap<ImposterKey, Instant>,
    paused_until: Option<Instant>,
}

/// The last status read, failed or not.
#[derive(Default)]
struct Status {
    read_at: Option<Instant>,
    snapshot: Snapshot,
    /// A caller is reading the rows; the others answer `snapshot`.
    reading: bool,
}

/// Clears [`Status::reading`] however its read ends.
struct Reading<'a>(&'a parking_lot::Mutex<Status>);

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        self.0.lock().reading = false;
    }
}

/// How long an enqueue that found the lock taken waits before its one
/// retry: 50 to 250 ms, spread by the clock.
fn busy_wait() -> Duration {
    let spread = std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map_or(0, |since| since.subsec_nanos() % 200);
    Duration::from_millis(50 + u64::from(spread))
}

/// How a claimed bake ends.
enum End {
    Rest {
        failures: u32,
        rest: Duration,
        error: Option<String>,
    },
    Release(Duration),
}

/// One replica's side of the queue: it asks for missed tiles and, with a
/// renderer, bakes the claimed ones while it holds the lease.
pub struct RowBakes {
    rows: Arc<dyn BakeRows>,
    depth: usize,
    policy: Policy,
    /// The renderer and where its archives go; `None` on a replica that
    /// only asks.
    baker: Option<(BakeConfig, BakeTarget)>,
    http: reqwest::Client,
    /// By class: tiles never baked, then rebakes.
    guards: [parking_lot::Mutex<Guards>; 2],
    slots: [Arc<tokio::sync::Semaphore>; 2],
    /// [`CLASS_READS_IN_FLIGHT`] permits.
    class_reads: Arc<tokio::sync::Semaphore>,
    /// Archives whose tile's class read is running.
    reading: parking_lot::Mutex<HashSet<ImposterKey>>,
    /// Tiles read as published in a version, at most [`MAX_KNOWN_PUBLISHED`].
    published: parking_lot::Mutex<HashSet<(u16, TileKey)>>,
    status: parking_lot::Mutex<Status>,
}

impl RowBakes {
    pub fn new(
        rows: Arc<dyn BakeRows>,
        depth: usize,
        policy: Policy,
        baker: Option<(BakeConfig, BakeTarget)>,
    ) -> Arc<Self> {
        Arc::new(Self {
            rows,
            depth,
            policy,
            baker,
            http: bake::realm_client(),
            guards: Default::default(),
            slots: std::array::from_fn(|_| {
                Arc::new(tokio::sync::Semaphore::new(ENQUEUES_IN_FLIGHT))
            }),
            class_reads: Arc::new(tokio::sync::Semaphore::new(CLASS_READS_IN_FLIGHT)),
            reading: Default::default(),
            published: Default::default(),
            status: parking_lot::Mutex::new(Status::default()),
        })
    }

    pub fn bakes(&self) -> bool {
        self.baker.is_some()
    }

    /// Asks for a bake of `archive` whose class `published` reads (whether
    /// an archive of the tile is published in its version under any key),
    /// without waiting:
    /// the read and the enqueue run detached. A tile this replica read as
    /// published is a rebake without a read. Nothing is asked when this
    /// replica would not ask for the archive in either class
    /// ([`Self::wants`]), its read is running,
    /// [`CLASS_READS_IN_FLIGHT`] reads are, or the read fails or outlasts
    /// [`CLASS_READ_TIMEOUT`].
    pub fn enqueue_classified<F>(
        self: &Arc<Self>,
        realm: String,
        archive: ImposterKey,
        published: F,
    ) where
        F: std::future::Future<Output = Result<bool>> + Send + 'static,
    {
        let tile = archive.tile;
        if !self.wants(&archive) {
            return;
        }
        if self.published.lock().contains(&(archive.version, tile)) {
            self.enqueue(realm, archive, true);
            return;
        }
        let Ok(permit) = self.class_reads.clone().try_acquire_owned() else {
            return;
        };
        if !self.reading.lock().insert(archive) {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let read = tokio::time::timeout(CLASS_READ_TIMEOUT, published).await;
            this.reading.lock().remove(&archive);
            match read {
                Ok(Ok(rebake)) => {
                    if rebake {
                        let mut known = this.published.lock();
                        if known.len() < MAX_KNOWN_PUBLISHED {
                            known.insert((archive.version, tile));
                        }
                    }
                    this.enqueue(realm, archive, rebake);
                }
                Ok(Err(e)) => {
                    tracing::debug!(tile = %tile.label(), error = %format!("{e:#}"), "bake not enqueued, its tile's publications unread");
                }
                Err(_) => {
                    tracing::debug!(tile = %tile.label(), "bake not enqueued, its tile's publications not read in time");
                }
            }
        });
    }

    /// Whether this replica would ask for `archive` now in either class: not
    /// when it asked for it within [`SAME_ARCHIVE_PAUSE`] or found it resting
    /// and its rest is not over. Asked before its tile's class is read.
    pub(super) fn wants(&self, archive: &ImposterKey) -> bool {
        let now = Instant::now();
        self.guards.iter().all(|guards| {
            guards
                .lock()
                .ask_after
                .get(archive)
                .is_none_or(|at| *at <= now)
        })
    }

    /// Asks for a bake of `archive` without waiting: the transaction runs
    /// detached. `rebake` is the tile's class, read from the publications by
    /// the caller: whether an archive of it is published. Dropped when this
    /// replica asked for the archive within [`SAME_ARCHIVE_PAUSE`] or found it
    /// resting and its rest is not over, an enqueue of its class found the
    /// queue full or failed within [`IDLE_PAUSE`], or [`ENQUEUES_IN_FLIGHT`]
    /// transactions of its class are running. An archive already queued,
    /// baking or resting pauses no other, and a rebake none never baked.
    pub fn enqueue(self: &Arc<Self>, realm: String, archive: ImposterKey, rebake: bool) {
        let now = Instant::now();
        let class = usize::from(rebake);
        let permit = {
            let mut guards = self.guards[class].lock();
            if guards.paused_until.is_some_and(|until| until > now) {
                return;
            }
            if guards.ask_after.get(&archive).is_some_and(|at| *at > now) {
                return;
            }
            if guards.ask_after.len() >= MAX_ASKED {
                guards.ask_after.retain(|_, at| *at > now);
                if guards.ask_after.len() >= MAX_ASKED {
                    return;
                }
            }
            let Ok(permit) = self.slots[class].clone().try_acquire_owned() else {
                return;
            };
            guards.ask_after.insert(archive, now + SAME_ARCHIVE_PAUSE);
            permit
        };
        let this = self.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let mut asked = this.ask(&realm, archive, rebake).await;
            if matches!(asked, Ok(Enqueued::Busy)) {
                tokio::time::sleep(busy_wait()).await;
                asked = this.ask(&realm, archive, rebake).await;
            }
            let mut guards = this.guards[class].lock();
            match asked {
                Ok(Enqueued::Queued) => {
                    tracing::info!(archive = %archive.rel(), rebake, "bake enqueued");
                }
                Ok(Enqueued::Present) => {}
                Ok(Enqueued::Resting(rest)) => {
                    // Replaces this ask's own entry, so the map stays bounded.
                    if let Some(at) = guards.ask_after.get_mut(&archive) {
                        let now = Instant::now();
                        let rest = rest.clamp(SAME_ARCHIVE_PAUSE, FAILURE_RETENTION);
                        *at = now + rest;
                    }
                }
                // Nothing is known of the archive: the next miss asks again.
                Ok(Enqueued::Busy) => {
                    guards.ask_after.remove(&archive);
                }
                Ok(Enqueued::Full) => {
                    guards.ask_after.remove(&archive);
                    guards.paused_until = Some(Instant::now() + IDLE_PAUSE);
                }
                Err(e) => {
                    tracing::warn!(archive = %archive.rel(), error = %format!("{e:#}"), "bake not enqueued");
                    guards.paused_until = Some(Instant::now() + IDLE_PAUSE);
                }
            }
        });
    }

    async fn ask(&self, realm: &str, archive: ImposterKey, rebake: bool) -> Result<Enqueued> {
        tokio::time::timeout(
            ENQUEUE_TIMEOUT,
            self.rows.enqueue(realm, archive, rebake, self.depth),
        )
        .await
        .context("the bake enqueue timed out")?
    }

    /// The queue for `/status`, read at most every [`STATUS_TTL`], failed
    /// reads included, by one caller at a time: the others, and a read that
    /// fails, answer the last one read.
    pub async fn snapshot(&self) -> Snapshot {
        {
            let mut status = self.status.lock();
            let fresh = status.read_at.is_some_and(|at| at.elapsed() < STATUS_TTL);
            if fresh || status.reading {
                return status.snapshot.clone();
            }
            status.reading = true;
        }
        let reading = Reading(&self.status);
        let read =
            tokio::time::timeout(STATUS_TIMEOUT, self.rows.snapshot(self.policy.max_failures))
                .await;
        drop(reading);
        let mut status = self.status.lock();
        status.read_at = Some(Instant::now());
        match read {
            Ok(Ok(snapshot)) => status.snapshot = snapshot,
            Ok(Err(e)) => tracing::warn!(error = %format!("{e:#}"), "bake rows unreadable"),
            Err(_) => tracing::warn!("bake rows not read in time"),
        }
        status.snapshot.clone()
    }

    /// Only a configured renderer can run the baker.
    pub fn spawn_jobs(self: &Arc<Self>, jobs: &Jobs) {
        if self.baker.is_some() {
            let this = self.clone();
            jobs.spawn_leased("imposters-bake", move |ctx| {
                let this = this.clone();
                async move {
                    this.worker(ctx.cancel).await;
                    Ok(())
                }
            });
        }
    }

    /// All realms share one cleanup pass. No renderer or filesystem access is needed.
    pub fn register_sweep(&self, files: &mut FileMaintenance) {
        let rows = self.rows.clone();
        files.register_shared_on_any_replica("imposters-bake-sweep", SWEEP_INTERVAL, move |ctx| {
            let rows = rows.clone();
            async move {
                let swept = rows.sweep(ctx.fence()).await?;
                if swept.requeued > 0 {
                    tracing::warn!(
                        rows = swept.requeued,
                        "bakes no baker reclaimed were queued again"
                    );
                }
                Ok(swept.progress())
            }
        });
    }

    /// The stored queue, read once this replica's detached enqueues ended.
    #[cfg(test)]
    pub(crate) async fn settled(&self) -> Snapshot {
        let reads = u32::try_from(CLASS_READS_IN_FLIGHT).unwrap();
        drop(self.class_reads.acquire_many(reads).await.unwrap());
        let permits = u32::try_from(ENQUEUES_IN_FLIGHT).unwrap();
        for slots in &self.slots {
            drop(slots.acquire_many(permits).await.unwrap());
        }
        self.rows.snapshot(self.policy.max_failures).await.unwrap()
    }

    pub(crate) async fn worker(self: Arc<Self>, cancel: CancellationToken) {
        let Some((cfg, target)) = &self.baker else {
            return;
        };
        loop {
            if let Err(e) = self.rows.reclaim(&self.policy).await {
                tracing::warn!(error = %format!("{e:#}"), "expired bakes not reclaimed");
            }
            let claim = match self.rows.claim(self.policy.lease).await {
                Ok(Some(claim)) => claim,
                Ok(None) => {
                    tokio::select! {
                        _ = tokio::time::sleep(self.policy.poll) => {}
                        _ = cancel.cancelled() => return,
                    }
                    continue;
                }
                Err(e) => {
                    tracing::warn!(error = %format!("{e:#}"), "bake claim failed");
                    tokio::select! {
                        _ = tokio::time::sleep(self.policy.poll) => {}
                        _ = cancel.cancelled() => return,
                    }
                    continue;
                }
            };
            let archive = claim.archive;
            let tile = archive.tile;
            let degraded = self.rows.degraded_within(&archive).await;
            let end = if target.holds(&archive).await {
                // Baked meanwhile, under a tile above or by an earlier claim.
                tracing::info!(archive = %archive.rel(), "bake not run, archive already published");
                End::Rest {
                    failures: claim.failures,
                    rest: Duration::ZERO,
                    error: None,
                }
            } else if let Err(e) = &degraded {
                tracing::warn!(tile = %tile.label(), error = %format!("{e:#}"), "bake deferred, degraded archives unread");
                End::Release(self.policy.poll)
            } else if let Err(reason) = bake::realm_ready(&self.http, &claim.realm).await {
                tracing::info!(tile = %tile.label(), %reason, "bake deferred, realm not ready");
                End::Release(self.policy.realm_retry)
            } else {
                let seed = degraded.as_deref().unwrap_or_default();
                match bake::run_bake(cfg, target, &claim.realm, archive, seed, &cancel).await {
                    Ok(baked) => {
                        tracing::info!(archive = %archive.rel(), count = baked.kept, degraded = baked.degraded.len(), "bake harvested");
                        let error = self.record_degraded(&archive, &baked).await;
                        End::Rest {
                            failures: 0,
                            rest: self.policy.cooldown,
                            error,
                        }
                    }
                    Err(e) if e.is::<bake::Cancelled>() => End::Release(Duration::ZERO),
                    // Not the tile's failure: the key was the realm's when it
                    // was queued, so a scene was deployed since. No rest: the
                    // next miss has the new key, and one of the old is refused.
                    Err(e) if e.is::<StaleKey>() => {
                        tracing::info!(archive = %archive.rel(), "bake not run, the realm's scenes give the tile another key");
                        End::Rest {
                            failures: claim.failures,
                            rest: Duration::ZERO,
                            error: Some(format!("{e:#}")),
                        }
                    }
                    // Not the tile's failure, but baking again before the
                    // cooldown would only repeat the GPU work.
                    Err(e) if e.is::<PublishUnavailable>() || e.is::<BakeConflict>() => {
                        let error = format!("{e:#}");
                        if e.is::<BakeConflict>() {
                            tracing::warn!(tile = %tile.label(), %error, "bake not kept, its archives conflict with their publications");
                        } else {
                            tracing::warn!(tile = %tile.label(), %error, "bake not kept, publications unavailable");
                        }
                        End::Rest {
                            failures: claim.failures,
                            rest: self.policy.cooldown,
                            error: Some(error),
                        }
                    }
                    Err(e) => {
                        let mut error = format!("{e:#}");
                        tracing::warn!(tile = %tile.label(), %error, "bake failed");
                        let unfinished = e.downcast_ref::<Unfinished>();
                        if let Some(unfinished) = unfinished
                            && let Some(unrecorded) =
                                self.record_degraded(&archive, &unfinished.baked).await
                        {
                            error = format!("{error}; {unrecorded}");
                        }
                        // The next bake of a tile that only needs more time
                        // goes on from what this one published.
                        let (failures, rest) = if unfinished.is_some_and(Unfinished::uncounted) {
                            (claim.failures, self.policy.cooldown)
                        } else {
                            self.policy.failed(&claim)
                        };
                        End::Rest {
                            failures,
                            rest,
                            error: Some(error),
                        }
                    }
                }
            };
            self.settle(&claim, &end, &cancel).await;
            if cancel.is_cancelled() {
                return;
            }
        }
    }

    /// Records the degraded archives a bake published, and answers why it
    /// could not: they are published either way, only their mark is lost.
    async fn record_degraded(&self, archive: &ImposterKey, baked: &Baked) -> Option<String> {
        let error = format!(
            "{:#}",
            self.rows.record_degraded(&baked.degraded).await.err()?
        );
        tracing::warn!(archive = %archive.rel(), %error, "the bake's degraded archives were not recorded");
        Some(error)
    }

    /// Writes how the claimed bake ended, again every poll while the write
    /// fails, until it is written or the baker stops (one more try then):
    /// the write is fenced by the claim, so it is as good past the claim's
    /// expiry, and only this baker reclaims while it holds the lease. No
    /// other tile is claimed meanwhile. A write that fails for a reason of
    /// its own ([`transient`] false) is not repeated for ever: after
    /// [`SETTLE_ATTEMPTS`] of them the outcome is written once more without
    /// its error text, and when that is refused too the row is left as it
    /// is, for [`BakeRows::reclaim`] to rest at the claim's expiry.
    async fn settle(&self, claim: &Claim, end: &End, cancel: &CancellationToken) {
        let mut refused = 0;
        // Set once the error text is dropped from the write.
        let mut bare = false;
        loop {
            let written = match end {
                End::Rest {
                    failures,
                    rest,
                    error,
                } => {
                    let error = error.as_deref().filter(|_| !bare);
                    self.rows.rest(claim, *failures, *rest, error).await
                }
                End::Release(after) => self.rows.release(claim, *after).await,
            };
            match written {
                Ok(true) => return,
                Ok(false) => {
                    tracing::warn!(archive = %claim.archive.rel(), "bake claim was taken over, its outcome not recorded");
                    return;
                }
                Err(e) => {
                    let error = format!("{e:#}");
                    if !transient(&e) {
                        if bare {
                            tracing::error!(archive = %claim.archive.rel(), %error, "bake outcome cannot be recorded; its row is left to the reclaim at its claim's expiry");
                            return;
                        }
                        refused += 1;
                        bare = refused >= SETTLE_ATTEMPTS;
                    }
                    tracing::warn!(archive = %claim.archive.rel(), %error, "bake outcome not recorded");
                    if cancel.is_cancelled() {
                        return;
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(self.policy.poll) => {}
                        _ = cancel.cancelled() => {}
                    }
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) use memory::MemoryBakeRows;

#[cfg(test)]
mod memory {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::SystemTime;

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    enum Status {
        Queued,
        Baking,
        Resting,
    }

    #[derive(Clone, Debug)]
    struct Row {
        status: Status,
        realm: String,
        failures: u32,
        claims: i64,
        rebake: bool,
        not_before: Instant,
        queued_at: Instant,
        /// Breaks ties of `queued_at`.
        order: u64,
    }

    /// The rows by archive, and the last `order` and `claims` given.
    type Stored = (HashMap<ImposterKey, Row>, u64, i64);

    /// The queue in memory, with the statements' rules; `down` fails every
    /// call as an unreachable database does.
    #[derive(Debug, Default)]
    pub(crate) struct MemoryBakeRows {
        rows: parking_lot::Mutex<Stored>,
        pub(crate) down: AtomicBool,
        /// Fails only the writes of a claimed bake's outcome.
        pub(crate) unwritable: AtomicBool,
        /// How many enqueues yet find the lock taken.
        pub(crate) busy: AtomicUsize,
        /// Holds each status read for a moment.
        pub(crate) slow_reads: AtomicBool,
        /// Status reads asked for.
        pub(crate) reads: AtomicUsize,
        /// How far this table's clock runs ahead of the process's.
        ahead: parking_lot::Mutex<Duration>,
        /// `ops.imposter_degraded`.
        pub(crate) degraded: parking_lot::Mutex<std::collections::HashSet<ImposterKey>>,
    }

    impl MemoryBakeRows {
        pub(crate) fn shared() -> Arc<Self> {
            Arc::new(Self::default())
        }

        /// The table's clock: the process's, moved on by [`Self::advance`].
        fn now(&self) -> Instant {
            Instant::now() + *self.ahead.lock()
        }

        /// Moves the table's clock `by` into the future, as waiting would,
        /// however long the process has run.
        pub(crate) fn advance(&self, by: Duration) {
            *self.ahead.lock() += by;
        }

        /// An outage, as the pool reports one.
        fn up(&self) -> Result<()> {
            if self.down.load(Ordering::Relaxed) {
                return Err(
                    anyhow::Error::new(sqlx::Error::PoolTimedOut).context("the database is down")
                );
            }
            Ok(())
        }

        fn writable(&self) -> Result<()> {
            self.up()?;
            if self.unwritable.load(Ordering::Relaxed) {
                return Err(anyhow::Error::new(sqlx::Error::PoolTimedOut)
                    .context("the outcome cannot be written"));
            }
            Ok(())
        }

        /// Moves every row's times `by` into the past, as waiting would.
        pub(crate) fn age(&self, by: Duration) {
            for row in self.rows.lock().0.values_mut() {
                row.not_before = row.not_before.checked_sub(by).unwrap();
                row.queued_at = row.queued_at.checked_sub(by).unwrap();
            }
        }

        /// (failures, claims) of a row, whatever its status.
        pub(crate) fn row(&self, archive: &ImposterKey) -> Option<(u32, i64)> {
            self.rows
                .lock()
                .0
                .get(archive)
                .map(|row| (row.failures, row.claims))
        }
    }

    #[async_trait::async_trait]
    impl BakeRows for MemoryBakeRows {
        async fn enqueue(
            &self,
            realm: &str,
            archive: ImposterKey,
            rebake: bool,
            depth: usize,
        ) -> Result<Enqueued> {
            self.up()?;
            let taken = |busy: usize| busy.checked_sub(1);
            if self
                .busy
                .try_update(Ordering::Relaxed, Ordering::Relaxed, taken)
                .is_ok()
            {
                return Ok(Enqueued::Busy);
            }
            let now = self.now();
            let mut guard = self.rows.lock();
            let (rows, order, _) = &mut *guard;
            match rows.get(&archive) {
                Some(row) if row.status != Status::Resting => return Ok(Enqueued::Present),
                Some(row) if row.not_before > now => {
                    return Ok(Enqueued::Resting(row.not_before - now));
                }
                _ => {}
            }
            // As its transaction does, a full queue keeps the older ask.
            let older = rows
                .iter()
                .find(|(held, row)| {
                    row.status == Status::Queued
                        && row.realm == realm
                        && held.tile == archive.tile
                        && held.version == archive.version
                })
                .map(|(held, _)| *held);
            let replaced = older.and_then(|held| Some((held, rows.remove(&held)?)));
            if rows.iter().any(|(held, row)| {
                row.realm == realm
                    && held.version == archive.version
                    && row.status == Status::Baking
                    && held.tile != archive.tile
                    && held.tile.covers(&archive.tile)
            }) {
                return Ok(Enqueued::Present);
            }
            let open = rows
                .iter()
                .filter(|(held, row)| {
                    row.realm == realm
                        && held.version == archive.version
                        && row.status != Status::Resting
                        && (rebake || !row.rebake)
                })
                .count();
            if open >= depth {
                rows.extend(replaced);
                return Ok(Enqueued::Full);
            }
            *order += 1;
            let place = replaced.map_or((now, *order), |(_, row)| (row.queued_at, row.order));
            let failures = rows.get(&archive).map_or(0, |row| row.failures);
            let claims = rows.get(&archive).map_or(0, |row| row.claims);
            rows.insert(
                archive,
                Row {
                    status: Status::Queued,
                    realm: realm.to_string(),
                    failures,
                    claims,
                    rebake,
                    not_before: now,
                    queued_at: place.0,
                    order: place.1,
                },
            );
            Ok(Enqueued::Queued)
        }

        async fn reclaim(&self, policy: &Policy) -> Result<u64> {
            self.up()?;
            let now = self.now();
            let mut reclaimed = 0;
            for row in self.rows.lock().0.values_mut() {
                if row.status == Status::Baking && row.not_before <= now {
                    row.status = Status::Resting;
                    row.failures += 1;
                    row.not_before = now
                        + if row.failures >= policy.max_failures {
                            policy.refusal
                        } else {
                            policy.cooldown
                        };
                    reclaimed += 1;
                }
            }
            Ok(reclaimed)
        }

        async fn claim(&self, lease: Duration) -> Result<Option<Claim>> {
            self.up()?;
            let now = self.now();
            let mut guard = self.rows.lock();
            let (rows, _, fence) = &mut *guard;
            let next = rows
                .iter_mut()
                .filter(|(held, row)| {
                    held.version == BAKE_VERSION
                        && row.status == Status::Queued
                        && row.not_before <= now
                })
                .min_by_key(|(_, row)| (row.rebake, row.queued_at, row.order));
            Ok(next.map(|(archive, row)| {
                row.status = Status::Baking;
                *fence += 1;
                row.claims = *fence;
                row.not_before = now + lease;
                Claim {
                    realm: row.realm.clone(),
                    archive: *archive,
                    claims: row.claims,
                    failures: row.failures,
                }
            }))
        }

        async fn rest(
            &self,
            claim: &Claim,
            failures: u32,
            rest: Duration,
            _error: Option<&str>,
        ) -> Result<bool> {
            self.writable()?;
            let mut guard = self.rows.lock();
            match guard.0.get_mut(&claim.archive) {
                Some(row) if row.status == Status::Baking && row.claims == claim.claims => {
                    row.status = Status::Resting;
                    row.failures = failures;
                    row.not_before = self.now() + rest;
                    Ok(true)
                }
                _ => Ok(false),
            }
        }

        async fn release(&self, claim: &Claim, after: Duration) -> Result<bool> {
            self.writable()?;
            let mut guard = self.rows.lock();
            match guard.0.get_mut(&claim.archive) {
                Some(row) if row.status == Status::Baking && row.claims == claim.claims => {
                    row.status = Status::Queued;
                    row.not_before = self.now() + after;
                    Ok(true)
                }
                _ => Ok(false),
            }
        }

        async fn sweep(&self, _fence: Option<&Fence>) -> Result<Swept> {
            self.up()?;
            let now = self.now();
            let mut guard = self.rows.lock();
            let (rows, order, _) = &mut *guard;
            let before = rows.len();
            rows.retain(|_, row| match row.status {
                Status::Resting if row.failures == 0 => row.not_before > now,
                Status::Resting => row.not_before + FAILURE_RETENTION > now,
                Status::Queued if row.failures == 0 => row.queued_at + QUEUED_RETENTION > now,
                Status::Queued => row.queued_at + FAILURE_RETENTION > now,
                Status::Baking => true,
            });
            let deleted = u64::try_from(before - rows.len()).unwrap_or(u64::MAX);
            let mut requeued = 0;
            for row in rows.values_mut() {
                if row.status == Status::Baking && row.not_before + BAKING_RETENTION <= now {
                    *order += 1;
                    row.status = Status::Queued;
                    row.queued_at = now;
                    row.not_before = now;
                    row.order = *order;
                    requeued += 1;
                }
            }
            Ok(Swept { deleted, requeued })
        }

        async fn snapshot(&self, max_failures: u32) -> Result<Snapshot> {
            self.reads.fetch_add(1, Ordering::Relaxed);
            self.up()?;
            if self.slow_reads.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            let now = self.now();
            let guard = self.rows.lock();
            let mut rows: Vec<_> = guard.0.iter().collect();
            rows.sort_by_key(|(_, row)| (row.rebake, row.queued_at, row.order));
            let mut snapshot = Snapshot::default();
            for (archive, row) in rows {
                let tile = archive.tile;
                match row.status {
                    Status::Queued => {
                        snapshot.queued.push(tile);
                        if row.rebake {
                            snapshot.rebakes.push(tile);
                        }
                    }
                    Status::Baking => snapshot.baking.push(tile),
                    Status::Resting if row.failures >= max_failures && row.not_before > now => {
                        let until = SystemTime::now() + (row.not_before - now);
                        snapshot.refused.push(Refused {
                            archive: *archive,
                            until: until
                                .duration_since(SystemTime::UNIX_EPOCH)
                                .unwrap_or_default()
                                .as_secs(),
                            failures: row.failures,
                        });
                    }
                    Status::Resting => {}
                }
            }
            Ok(snapshot)
        }

        async fn degraded_within(&self, archive: &ImposterKey) -> Result<Vec<ImposterKey>> {
            self.up()?;
            Ok(self
                .degraded
                .lock()
                .iter()
                .filter(|d| d.version == archive.version && archive.tile.covers(&d.tile))
                .copied()
                .collect())
        }

        async fn record_degraded(&self, archives: &[ImposterKey]) -> Result<()> {
            self.up()?;
            self.degraded.lock().extend(archives.iter().copied());
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests;
