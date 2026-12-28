//! Rendered and proxied avatars, kept in the ONE blob store: each image's
//! bytes are a blob under their CIDv1 and `social.profile_images` names it
//! per (entity, kind), with an optional TTL and a byte budget swept in the
//! background, replaced profiles first, then oldest first; a replaced profile's
//! rows also go after [`REPLACED_RETENTION`]. Images served straight from the profile
//! entity's own content files never enter it: those already live in the
//! blob store under the entity's own rows.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use bytes::Bytes;
use chrono::NaiveDateTime;
use sqlx::PgPool;

use crate::storage::Storage;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ImageKind {
    Face,
    Body,
}

impl ImageKind {
    pub fn filename(self) -> &'static str {
        match self {
            ImageKind::Face => "face.png",
            ImageKind::Body => "body.png",
        }
    }

    /// The content file a deployed profile entity carries for this image
    /// (the snapshots the client uploads with the profile).
    pub fn content_key(self) -> &'static str {
        match self {
            ImageKind::Face => "face256.png",
            ImageKind::Body => "body.png",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            ImageKind::Face => "face",
            ImageKind::Body => "body",
        }
    }
}

/// Where a cached image came from (`social.profile_images.source`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageSource {
    Render,
    Origin,
}

impl ImageSource {
    fn label(self) -> &'static str {
        match self {
            ImageSource::Render => "render",
            ImageSource::Origin => "origin",
        }
    }
}

/// Bytes written since the last sweep that trigger the next one. A sweep
/// reads the whole index, so it must not run per request; amortising it over
/// this much new data keeps it rare while bounding the overshoot to roughly
/// one interval above the budget.
const SWEEP_AFTER_BYTES: u64 = 64 * 1024 * 1024;

/// Evict down to this fraction of the budget, so a sweep reclaims a useful
/// amount instead of one image per subsequent write.
const LOW_WATER: f64 = 0.9;

/// How long a picture outlives its profile: a client may still hold the
/// replaced entity's address. The history prune deletes the row that dates the
/// replacement, and then only the picture's own age counts.
const REPLACED_RETENTION: Duration = Duration::from_secs(30 * 86_400);

/// How often [`ReplacedSweep`] walks the pictures.
const REPLACED_SWEEP_EVERY: Duration = Duration::from_secs(86_400);

#[derive(Clone)]
pub struct ImageCache {
    pool: PgPool,
    storage: Arc<Storage>,
    ttl: Option<Duration>,
    max_bytes: Option<u64>,
    written_since_sweep: Arc<AtomicU64>,
    sweeping: Arc<AtomicBool>,
}

fn now() -> NaiveDateTime {
    chrono::Utc::now().naive_utc()
}

impl ImageCache {
    pub fn new(
        pool: PgPool,
        storage: Arc<Storage>,
        ttl_seconds: u64,
        max_bytes: Option<u64>,
    ) -> Self {
        Self {
            pool,
            storage,
            ttl: (ttl_seconds > 0).then(|| Duration::from_secs(ttl_seconds)),
            max_bytes,
            written_since_sweep: Arc::new(AtomicU64::new(0)),
            sweeping: Arc::new(AtomicBool::new(false)),
        }
    }

    /// The image stored for (`entity`, `kind`), when the store still holds
    /// its blob. The TTL ages only a copy of the origin's picture, which the
    /// origin may have drawn again since; a picture drawn here is the
    /// picture of an entity that never changes, and stays until the byte
    /// budget or, once its profile is replaced, [`ReplacedSweep`] drops it. A row or blob that cannot be read is a miss: the
    /// image is derived again. One probe on `profile_images_pkey`.
    pub async fn get(&self, entity: &str, kind: ImageKind) -> Option<Bytes> {
        let cid: String = sqlx::query_scalar(
            "SELECT blob_cid FROM social.profile_images \
             WHERE entity_id = $1 AND kind = $2 \
               AND ($3::timestamp IS NULL OR source = 'render' OR stored_at > $3)",
        )
        .bind(entity)
        .bind(kind.label())
        .bind(self.fresh_after())
        .fetch_optional(&self.pool)
        .await
        .inspect_err(|e| tracing::warn!(entity, error = %e, "profile image lookup failed"))
        .ok()??;
        self.storage.retrieve(&cid).await.ok()?
    }

    /// Whether (`entity`, `kind`) has a row within the TTL, without reading
    /// its blob (the warm drain's check). A lookup that fails says no.
    pub async fn holds(&self, entity: &str, kind: ImageKind) -> bool {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM social.profile_images \
             WHERE entity_id = $1 AND kind = $2 \
               AND ($3::timestamp IS NULL OR source = 'render' OR stored_at > $3))",
        )
        .bind(entity)
        .bind(kind.label())
        .bind(self.fresh_after())
        .fetch_one(&self.pool)
        .await
        .inspect_err(|e| tracing::warn!(entity, error = %e, "profile image lookup failed"))
        .unwrap_or(false)
    }

    fn fresh_after(&self) -> Option<NaiveDateTime> {
        self.ttl
            .and_then(|ttl| chrono::Duration::from_std(ttl).ok())
            .map(|ttl| now() - ttl)
    }

    /// Store a picture and commit its row under the shared GC lock.
    pub async fn put(
        &self,
        entity: &str,
        kind: ImageKind,
        source: ImageSource,
        data: &Bytes,
    ) -> anyhow::Result<()> {
        let tx = self.begin_put(entity, source, &[(kind, data)]).await?;
        tx.commit().await?;
        self.note_written(data.len() as u64);
        Ok(())
    }

    /// Verify copies before opening the transaction that commits the
    /// images with the worker's job row. The caller commits
    /// and then reports the bytes with [`note_written`](Self::note_written).
    pub(super) async fn begin_put(
        &self,
        entity: &str,
        source: ImageSource,
        images: &[(ImageKind, &Bytes)],
    ) -> anyhow::Result<sqlx::Transaction<'static, sqlx::Postgres>> {
        let keys: Vec<_> = images
            .iter()
            .map(|(_, data)| crate::auth::hash::hash_bytes_v1(data))
            .collect();
        let entries: Vec<_> = keys
            .iter()
            .zip(images)
            .map(|(cid, (_, data))| (cid.as_str(), (*data).clone()))
            .collect();
        let (mut tx, _) =
            crate::storage::gc::begin_for_rows(&self.pool, &self.storage, &entries).await?;
        for (cid, (kind, data)) in keys.iter().zip(images) {
            sqlx::query(
            "INSERT INTO social.profile_images (entity_id, kind, blob_cid, byte_size, source, stored_at) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (entity_id, kind) DO UPDATE SET blob_cid = EXCLUDED.blob_cid, \
                 byte_size = EXCLUDED.byte_size, source = EXCLUDED.source, stored_at = EXCLUDED.stored_at",
        )
        .bind(entity)
        .bind(kind.label())
        .bind(cid)
        .bind(i32::try_from(data.len())?)
        .bind(source.label())
        .bind(now())
        .execute(&mut *tx)
        .await?;
        }
        Ok(tx)
    }

    /// The sweep is detached on purpose: a render already costs seconds, and
    /// making the caller wait on the eviction would add its cost to a request
    /// that has nothing to do with it.
    pub fn note_written(&self, bytes: u64) {
        let Some(max) = self.max_bytes else {
            return;
        };
        let prior = self.written_since_sweep.fetch_add(bytes, Ordering::Relaxed);
        if prior + bytes < SWEEP_AFTER_BYTES {
            return;
        }
        if self
            .sweeping
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        self.written_since_sweep.store(0, Ordering::Relaxed);
        let pool = self.pool.clone();
        let sweeping = self.sweeping.clone();
        crate::shared::task::spawn(async move {
            match sweep_to_budget(&pool, max).await {
                Ok(dropped) if dropped > 0 => {
                    tracing::info!(dropped, budget = max, "profile images evicted")
                }
                Ok(_) => {}
                Err(e) => tracing::warn!(error = %e, "profile image sweep failed"),
            }
            sweeping.store(false, Ordering::Release);
        });
    }
}

/// A daily walk over the primary key that drops the rows of profiles replaced,
/// or not held here, for [`REPLACED_RETENTION`]. The byte budget counts blobs,
/// so rows that share a current profile's picture would otherwise stay for good.
/// The position is this process's own: one that starts again walks from the
/// beginning.
#[derive(Default)]
pub struct ReplacedSweep {
    after: String,
    rests_until: Option<tokio::time::Instant>,
}

impl ReplacedSweep {
    /// Reads up to `limit` rows on; answers the rows dropped and whether more
    /// are left to read. Each old row costs one probe of
    /// `deployments_entity_id_key` and, for a replaced profile, one of
    /// `deployments_pkey`.
    pub async fn step(
        &mut self,
        pool: &PgPool,
        now: NaiveDateTime,
        limit: i64,
    ) -> Result<(u64, bool), sqlx::Error> {
        let clock = tokio::time::Instant::now();
        if self.rests_until.is_some_and(|until| clock < until) {
            return Ok((0, false));
        }
        let (rows, last): (i64, Option<String>) = sqlx::query_as(
            "SELECT count(*), max(entity_id) FROM ( \
                 SELECT entity_id FROM social.profile_images \
                 WHERE entity_id > $1 ORDER BY entity_id LIMIT $2) page",
        )
        .bind(&self.after)
        .bind(limit)
        .fetch_one(pool)
        .await?;
        let mut dropped = 0;
        if let Some(last) = &last {
            // A scalar subquery, never a join: it runs for the old rows only.
            dropped = sqlx::query(
                "DELETE FROM social.profile_images i \
                 WHERE i.entity_id > $1 AND i.entity_id <= $2 \
                   AND i.stored_at < $3 - make_interval(secs => $4) \
                   AND COALESCE(( \
                       SELECT d.deleter_deployment IS NOT NULL \
                          AND COALESCE(r.local_timestamp < $3 - make_interval(secs => $4), true) \
                       FROM content.deployments d \
                       LEFT JOIN content.deployments r ON r.id = d.deleter_deployment \
                       WHERE d.entity_id = i.entity_id), true)",
            )
            .bind(&self.after)
            .bind(last)
            .bind(now)
            .bind(REPLACED_RETENTION.as_secs_f64())
            .execute(pool)
            .await?
            .rows_affected();
        }
        match last {
            Some(last) if rows == limit => {
                self.after = last;
                Ok((dropped, true))
            }
            _ => {
                self.after.clear();
                self.rests_until = Some(clock + REPLACED_SWEEP_EVERY);
                Ok((dropped, false))
            }
        }
    }
}

/// Drops pictures until the rest fit `LOW_WATER * max`: first those that no
/// current profile here has (replaced, or an origin's copy of one this node
/// never held), oldest first, then the current profiles' oldest, which come
/// back only from the origin while `serve` queues no readers' jobs. Profiles
/// with the same avatar share a blob: it counts once and its rows go together.
/// The next `storage::gc` run removes the blob unless another row or domain
/// names it. One pass every [`SWEEP_AFTER_BYTES`] written, which reads
/// `content.deployments` only over the budget.
pub async fn sweep_to_budget(pool: &PgPool, max: u64) -> Result<u64, sqlx::Error> {
    let target = crate::casts::f64_to_i64(crate::casts::approx_u64_f64(max) * LOW_WATER);
    let done = sqlx::query(
        "DELETE FROM social.profile_images p \
         USING (SELECT i.blob_cid, \
                       sum(max(i.byte_size)) OVER (ORDER BY bool_and(d.entity_id IS NULL), max(i.stored_at) DESC, i.blob_cid) AS kept \
                FROM social.profile_images i \
                LEFT JOIN content.deployments d \
                  ON d.entity_id = i.entity_id AND d.deleter_deployment IS NULL \
                GROUP BY i.blob_cid) r \
         WHERE p.blob_cid = r.blob_cid AND r.kept > $1 \
           AND (SELECT sum(byte_size) FROM (SELECT DISTINCT blob_cid, byte_size FROM social.profile_images) b) > $2",
    )
    .bind(target)
    .bind(i64::try_from(max).unwrap_or(i64::MAX))
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}
