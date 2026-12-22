//! The shared cache probe compares all manifest fields. A mirror can change
//! metadata without changing the blob. Each reader retains its own deadline.
use std::time::Duration;

use anyhow::Context;
use chrono::NaiveDateTime;

use super::Shared;
use crate::jobs::Jobs;

pub(super) const RELOAD_INTERVAL: Duration = crate::jobs::shared_cache::RECOVERY;
pub(super) const RELOAD_TIMEOUT: Duration = Duration::from_secs(5);

type ManifestHead = (String, i32, i32, i32, NaiveDateTime);

async fn bounded(
    timeout: Duration,
    read: impl Future<Output = anyhow::Result<()>>,
) -> anyhow::Result<()> {
    tokio::time::timeout(timeout, read)
        .await
        .context("Explorer projection reload timed out")?
}

pub(super) fn spawn(state: &Shared, jobs: &Jobs, every: Duration, timeout: Duration) {
    super::map::observe(state, jobs, every);
    let satellite = state.clone();
    jobs.watch_cache(
        &state.pool,
        "explorer-satellite-reload",
        crate::shared::cache::SATELLITE_REVISION,
        every,
        move |revision| {
            let state = satellite.clone();
            bounded(timeout, async move {
                if let Some(revision) = revision
                    && state.satellite.has_revision(revision).await
                {
                    return Ok(());
                }
                state.satellite.load(&state.pool).await
            })
        },
    );
    let denylist = state.clone();
    jobs.watch_cache(
        &state.pool,
        "explorer-denylist-reload",
        crate::shared::cache::EXPLORER_DENYLIST_REVISION,
        every,
        move |revision| {
            let state = denylist.clone();
            bounded(timeout, async move {
                if let Some(revision) = revision
                    && state.denylist.has_revision(revision).await
                {
                    return Ok(());
                }
                state
                    .denylist
                    .reload(&state.pool)
                    .await
                    .context("reloading the denylist")
            })
        },
    );
    let manifest = state.clone();
    jobs.watch_cache(
        &state.pool,
        "explorer-manifest-reload",
        "(SELECT ROW(blob_cid, occupied_count, roads_count, empty_count, fetched_at)
          FROM explore.world_manifest WHERE id = 1)",
        every,
        move |head: Option<Option<ManifestHead>>| {
            let state = manifest.clone();
            bounded(timeout, async move {
                if let Some(head) = head {
                    match (state.world_manifest.snapshot(), head) {
                        (Some(held), Some((cid, occupied, roads, empty, fetched_at)))
                            if held.cid == cid
                                && held.counts.occupied == occupied
                                && held.counts.roads == roads
                                && held.counts.empty == empty
                                && held.fetched_at == fetched_at =>
                        {
                            return Ok(());
                        }
                        (None, None) => return Ok(()),
                        _ => {}
                    }
                }
                state
                    .world_manifest
                    .load(&state.pool, &state.content.storage)
                    .await
            })
        },
    );
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::super::denylist;
    use super::*;
    use crate::api::{
        Settings, Sources,
        tests::{node_with_db_state, scratch_database},
    };
    use std::sync::Arc;

    #[tokio::test]
    async fn four_unchanged_projections_share_one_database_observation() {
        let Some(db) = scratch_database().await else {
            return;
        };
        let checkouts = Arc::new(AtomicUsize::new(0));
        let track = checkouts.clone();
        let pool = sqlx::postgres::PgPoolOptions::new()
            .min_connections(1)
            .max_connections(1)
            .before_acquire(move |_, _| {
                track.fetch_add(1, Ordering::Relaxed);
                Box::pin(async { Ok(true) })
            })
            .connect_with((*db.pool.connect_options()).clone())
            .await
            .unwrap();
        let state =
            node_with_db_state(Settings::for_tests(Sources::defaults()), pool.clone()).await;
        let body = bytes::Bytes::from_static(b"{\"occupied\":[[0,0]],\"roads\":[],\"empty\":[]}");
        let cid = crate::auth::hash::hash_bytes_v1(&body);
        state
            .content
            .storage
            .store(&cid, body.clone())
            .await
            .unwrap();
        sqlx::query("INSERT INTO explore.world_manifest(id, blob_cid, byte_size, occupied_count, roads_count, empty_count, fetched_at, checked_at) VALUES (1,$1,$2,1,0,0,now(),now())")
        .bind(&cid).bind(i64::try_from(body.len()).unwrap()).execute(&pool).await.unwrap();
        state
            .world_manifest
            .load(&pool, &state.content.storage)
            .await
            .unwrap();
        assert_eq!(state.world_manifest.snapshot().unwrap().cid, cid);
        let checked = chrono::Utc::now().naive_utc();
        let stamp = checked.and_utc().timestamp_millis();
        super::super::map::store_guarded(&pool, None, stamp, "grid", 0, &[], checked)
            .await
            .unwrap();
        state.map.set(super::super::map::Grid::from_tiles(
            Default::default(),
            stamp,
            checked,
        ));
        super::super::map::follow(&state).await.unwrap();
        assert_eq!(state.map.checked_at(), stamp);
        let jobs = Jobs::new();
        let before = checkouts.load(Ordering::Relaxed);
        spawn(&state, &jobs, Duration::from_millis(500), RELOAD_TIMEOUT);
        tokio::time::timeout(Duration::from_secs(3), async {
            while jobs.cache_reports().iter().any(|r| r.passes == 0) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(jobs.cache_reports().len(), 4);
        assert_eq!(checkouts.load(Ordering::Relaxed) - before, 1);
        jobs.shutdown(Duration::from_secs(2)).await;
        pool.close().await;
        db.teardown().await;
    }

    #[tokio::test]
    async fn two_api_replicas_follow_a_single_commit_before_the_recovery_tick() {
        let Some(db) = scratch_database().await else {
            return;
        };
        let mut replicas = Vec::new();
        for _ in 0..2 {
            let pool = db.second_pool().await;
            let state =
                node_with_db_state(Settings::for_tests(Sources::defaults()), pool.clone()).await;
            let jobs = Jobs::new().with_fleet_jobs(false).with_wake_pool(pool);
            spawn(&state, &jobs, Duration::from_secs(600), RELOAD_TIMEOUT);
            tokio::time::timeout(Duration::from_secs(5), async {
                while !jobs
                    .report()
                    .iter()
                    .any(|r| r.progress.as_deref() == Some("listening"))
                {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            replicas.push((state, jobs));
        }
        denylist::set_local(&db.pool, "0xupdated", true)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while replicas
                .iter()
                .any(|(s, _)| !s.denylist.contains("0xupdated"))
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        for (state, jobs) in replicas {
            assert_eq!(jobs.report().len(), 1);
            jobs.shutdown(Duration::from_secs(2)).await;
            state.pool.close().await;
        }
        db.teardown().await;
    }

    #[tokio::test]
    async fn a_locked_manifest_keeps_the_denylist_follower_independent() {
        let Some(db) = scratch_database().await else {
            return;
        };
        let pool = db.second_pool().await;
        let state =
            node_with_db_state(Settings::for_tests(Sources::defaults()), pool.clone()).await;
        let mut blocker = db.pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE explore.world_manifest IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *blocker)
            .await
            .unwrap();
        denylist::set_local(&db.pool, "0xblocked", true)
            .await
            .unwrap();
        let jobs = Jobs::new().with_first_pass_now(true);
        spawn(&state, &jobs, RELOAD_INTERVAL, RELOAD_TIMEOUT);
        tokio::time::timeout(Duration::from_secs(4), async {
            while !state.denylist.contains("0xblocked") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        blocker.rollback().await.unwrap();
        jobs.shutdown(Duration::from_secs(2)).await;
        pool.close().await;
        db.teardown().await;
    }
}
