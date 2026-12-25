//! The job that keeps the manifests of the active entities stored
//! ([`JOB`]). The Registry answered from this node's rows serves an entity
//! only once both its manifests are stored (`registry::local`), and a client
//! that finds its entities there never asks `/ab-cdn` for one it was not told
//! of. So this looks for active entities without them, a scene, wearable or
//! emote of the content catalogue or a world scene the Registry serves, and
//! reads their manifests from the route's own sources, whoever converted
//! them: an entity synced from another node, and a conversion of this one
//! whose publication failed.
//!
//! One lease holder reads one manifest at a time. Every [`RECENT_EVERY`] it
//! takes the newest entities deployed in the last day, and between those
//! passes it walks all of them by id, a walk every [`WALK_EVERY`]. An entity
//! no source has converted costs two small reads each time.

use std::time::Duration;

use anyhow::Context as _;
use sqlx::PgPool;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::{
    Cache, Holding, Kind, STORE_READ_TIMEOUT, Shared, Upstream, fetch_upstream, found_only,
    held_now, manifest_success, refresh_manifest, stored_manifest,
};
use crate::publication::manifests::both_stored_sql;

pub const JOB: &str = "ab-cdn-store-active";
const RECENT_EVERY: Duration = Duration::from_secs(120);
/// The entities one pass over the recent ones takes; the walk takes the rest.
const RECENT_LIMIT: i64 = 200;
const WALK_EVERY: Duration = Duration::from_secs(6 * 3600);
const WALK_PAGE: i64 = 50;
/// The least time between two entities: the files go to the mount every
/// replica's readiness checks.
const GAP: Duration = Duration::from_secs(1);
/// An entity's manifests and files are given up after this until the next pass.
const ENTITY_TIMEOUT: Duration = Duration::from_secs(600);
/// This many entities failing in a row are the sources' or the store's
/// failure, not theirs: the job then waits [`BACKOFF`].
const FAILURES: usize = 3;
const BACKOFF: Duration = Duration::from_secs(300);

/// The active entities `e(entity_id, at)` the Registry can serve that have not
/// both manifests; `$content` and `$worlds` bound each catalogue's rows.
macro_rules! active_sql {
    ($content:literal, $worlds:literal) => {
        concat!(
            "SELECT e.entity_id FROM ( \
               SELECT d.entity_id, d.local_timestamp AS at FROM content.deployments d \
               WHERE d.deleter_deployment IS NULL \
                 AND d.entity_type IN ('scene', 'wearable', 'emote') \
                 AND EXISTS (SELECT 1 FROM content.active_pointers a \
                             WHERE a.entity_id = d.entity_id) AND ",
            $content,
            " UNION ALL \
               SELECT s.entity_id, s.created_at FROM worlds.world_scenes s \
               JOIN worlds.worlds w ON w.name = s.world_name \
               WHERE s.mirror_source IS NULL AND w.mirror_source IS NULL \
                 AND w.blocked_since IS NULL AND ",
            $worlds,
            ") e WHERE NOT ",
            both_stored_sql!("e.entity_id"),
            " AND NOT EXISTS (SELECT 1 FROM content.denylist l WHERE l.id = e.entity_id)"
        )
    };
}

/// The newest entities of the last day without both manifests.
async fn recent(pool: &PgPool) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar(concat!(
        active_sql!(
            "d.local_timestamp > timezone('UTC', now()) - interval '1 day'",
            "s.created_at > timezone('UTC', now()) - interval '1 day'"
        ),
        " ORDER BY e.at DESC, e.entity_id LIMIT $1"
    ))
    .bind(RECENT_LIMIT)
    .fetch_all(pool)
    .await
}

/// The next entities after `after` without both manifests.
async fn page(pool: &PgPool, after: &str, limit: i64) -> sqlx::Result<Vec<String>> {
    sqlx::query_scalar(concat!(
        active_sql!("d.entity_id > $1", "s.entity_id > $1"),
        " ORDER BY e.entity_id LIMIT $2"
    ))
    .bind(after)
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// What the store of one batch did.
#[derive(Debug, Default, PartialEq, Eq)]
struct Stored {
    /// Manifests stored.
    manifests: usize,
    /// The last entity taken.
    last: Option<String>,
    /// [`FAILURES`] entities failed in a row and the rest were left.
    failing: bool,
}

/// Starts the job where the Registry answers from this node's rows, request
/// storing is on and a source is set.
pub(super) fn spawn(state: &Shared, jobs: &crate::jobs::Jobs) {
    let settings = &state.settings;
    let sourced = !settings.sources.ab_cdn.is_empty() || !settings.ab_cdn_results.is_empty();
    let cache = &state.ab_cdn;
    if !cache.store_on_request
        || cache.published.is_none()
        || cache.manifests.is_none()
        || !settings.sources.metadata_source().1.is_empty()
        || !sourced
    {
        return;
    }
    let state = state.clone();
    jobs.spawn_leased(JOB, move |ctx| {
        let state = state.clone();
        async move { run(&state, &ctx).await }
    });
}

async fn run(state: &Shared, ctx: &crate::jobs::JobContext) -> anyhow::Result<()> {
    let (mut recent_at, mut walk_at) = (Instant::now(), Instant::now());
    let mut after = String::new();
    let mut walked = 0;
    while !ctx.cancel.is_cancelled() {
        let now = Instant::now();
        let failing = if now >= recent_at {
            let stored = store(state, &recent(&state.pool).await?, GAP, &ctx.cancel).await;
            recent_at = Instant::now() + RECENT_EVERY;
            if stored.manifests > 0 {
                ctx.progress(format!("stored {} recent manifests", stored.manifests));
            }
            stored.failing
        } else if now >= walk_at {
            let entities = page(&state.pool, &after, WALK_PAGE).await?;
            let stored = store(state, &entities, GAP, &ctx.cancel).await;
            walked += stored.manifests;
            if let Some(last) = stored.last {
                after = last;
            } else {
                ctx.progress(format!(
                    "walked the active entities: {walked} manifests stored"
                ));
                after.clear();
                walked = 0;
                walk_at = Instant::now() + WALK_EVERY;
            }
            stored.failing
        } else {
            tokio::select! {
                _ = tokio::time::sleep_until(recent_at.min(walk_at)) => {}
                _ = ctx.cancel.cancelled() => {}
            }
            false
        };
        if failing {
            ctx.error("the asset-bundle sources or store keep failing");
            tokio::select! {
                _ = tokio::time::sleep(BACKOFF) => {}
                _ = ctx.cancel.cancelled() => {}
            }
        }
    }
    Ok(())
}

/// Stores the missing manifests of `entities`, one after the other, `gap` apart.
async fn store(
    state: &Shared,
    entities: &[String],
    gap: Duration,
    cancel: &CancellationToken,
) -> Stored {
    let mut done = Stored::default();
    let mut failures = 0;
    for entity in entities {
        let took = tokio::select! {
            _ = cancel.cancelled() => return done,
            took = tokio::time::timeout(ENTITY_TIMEOUT, store_entity(state, entity)) => {
                took.unwrap_or_else(|_| Err(anyhow::anyhow!("took too long")))
            }
        };
        done.last = Some(entity.clone());
        match took {
            Ok(stored) => {
                failures = 0;
                done.manifests += stored;
            }
            Err(error) => {
                tracing::warn!(entity, error = %format!("{error:#}"), "storing an active entity's manifests failed");
                failures += 1;
                if failures == FAILURES {
                    done.failing = true;
                    return done;
                }
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => return done,
            _ = tokio::time::sleep(gap) => {}
        }
    }
    done
}

/// Stores the manifests of `entity` a source has; answers how many.
async fn store_entity(state: &Shared, entity: &str) -> anyhow::Result<usize> {
    let mut stored = 0;
    for platform in ["mac", "windows"] {
        let key = format!("manifest/{entity}_{platform}.json");
        let source = state.clone();
        let fetch = move |key: String| {
            let state = source.clone();
            async move { fetch_upstream(&state, &key).await }
        };
        stored += usize::from(state.ab_cdn.store_manifest(&key, fetch).await?);
    }
    Ok(stored)
}

impl Cache {
    /// Reads the manifest at `key` and publishes it with its files as a
    /// request for it does, waiting for the end; answers whether it was
    /// stored. One stored already, of an entity not held, on no source or
    /// with a file no source has is left.
    async fn store_manifest<F, Fut>(&self, key: &str, fetch: F) -> anyhow::Result<bool>
    where
        F: Fn(String) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = anyhow::Result<Upstream>> + Send + 'static,
    {
        let Some((published, manifests, entity)) = self.stored(&Kind::of(key)) else {
            return Ok(false);
        };
        if self.denied(entity) || self.holding(entity).await != Holding::Held {
            return Ok(false);
        }
        // Read before the fetch: a retirement after it refuses the write.
        let read = tokio::time::timeout(STORE_READ_TIMEOUT, manifests.generation(key))
            .await
            .context("the manifest table read timed out")??;
        match stored_manifest(manifests.as_ref(), key).await {
            Ok(None) => {}
            Ok(Some(_)) => return Ok(false),
            Err(_) => anyhow::bail!("the manifest table could not be read"),
        }
        let Upstream::Found(bytes) = fetch(key.to_string()).await? else {
            return Ok(false);
        };
        if manifest_success(key, &bytes).is_err() {
            return Ok(false);
        }
        let holdings = self.holdings.as_ref();
        let refreshed = refresh_manifest(
            published,
            manifests.as_ref(),
            key,
            &bytes,
            read,
            found_only(fetch),
            |entity: &str| self.denied(entity),
            || held_now(holdings, key),
        )
        .await?;
        if let Err(reason) = refreshed {
            tracing::debug!(key, reason, "an active entity's manifest was not stored");
        }
        Ok(refreshed.is_ok())
    }
}

#[cfg(test)]
pub(in crate::api) mod testing {
    use super::*;

    /// One pass over the recent entities, then a walk over all of them by
    /// pages of `limit`; answers the manifests each stored.
    pub(in crate::api) async fn passes(state: &Shared, limit: i64) -> (usize, usize) {
        let cancel = CancellationToken::new();
        let newest = recent(&state.pool).await.unwrap();
        let first = store(state, &newest, Duration::ZERO, &cancel)
            .await
            .manifests;
        let (mut walked, mut after) = (0, String::new());
        loop {
            let entities = page(&state.pool, &after, limit).await.unwrap();
            let done = store(state, &entities, Duration::ZERO, &cancel).await;
            walked += done.manifests;
            match done.last {
                Some(last) => after = last,
                None => return (first, walked),
            }
        }
    }

    /// The entities the next recent pass takes.
    pub(in crate::api) async fn missing(state: &Shared) -> Vec<String> {
        recent(&state.pool).await.unwrap()
    }
}
