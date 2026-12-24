//! The `poi` category of derived places, kept equal to the points-of-interest
//! list (`explore_api.lists` with the `lists_local` overlay, served at
//! `POST /pois`).
//!
//! An enabled Genesis place derived from content (`raw.source = "content"`)
//! carries `poi` exactly when one of its parcels is on the list. Mirrored rows
//! take their categories from the upstream on every mirror pass, so they are
//! left alone, as are disabled places and worlds. Scene authors cannot set
//! `poi` themselves (`derive::creator_categories` drops the tag), and a derive
//! pass keeps the category a row already holds; this sync is what adds and
//! removes it. Each derive pass checks additions against the current merged list.
//! Removal checks use previously tagged scene IDs after successful reconciliation.
//! Unrestricted repair runs on lease acquisition, after failure and once a day
//! within the derive loop. The daily pass also takes [`JOB_NAME`] for mixed fleets.

use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::sync::Mutex;

use crate::api::lists::POIS;
use crate::jobs::Leases;

pub(super) const JOB_NAME: &str = "places-poi-category";
pub(super) const BUSY_RETRY: Duration = Duration::from_secs(60);
pub(super) const ERROR_RETRY: Duration = Duration::from_secs(3600);
pub(super) const INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const REPAIR_TIMEOUT: Duration = Duration::from_secs(30);
pub const CATEGORY: &str = "poi";

/// What one sync changed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SyncSummary {
    pub added: u64,
    pub removed: u64,
}

/// The rows the sync owns, in each statement below: enabled, derived,
/// Genesis places. A listed parcel is matched by one probe per value (`$1`,
/// one-element jsonb arrays). ADD finds its rows through
/// `place_positions_path_gin` (a bitmap index scan on `@> ANY($1)`); REMOVE
/// asks which rows match no probe, which no index answers, so it scans the
/// place table in an unrestricted repair. After a derive pass it can use the
/// primary keys of rows observed with the tag instead.
const ADD: &str = "UPDATE explore.place SET categories = array_append(categories, $2)
    WHERE raw->>'source' = 'content' AND disabled IS FALSE AND world IS FALSE
      AND NOT ($2 = ANY(categories)) AND raw->'positions' @> ANY($1::jsonb[])";
const REMOVE: &str = "UPDATE explore.place SET categories = array_remove(categories, $2)
    WHERE raw->>'source' = 'content' AND disabled IS FALSE AND world IS FALSE
      AND $2 = ANY(categories) AND (raw->'positions' @> ANY($1::jsonb[])) IS NOT TRUE";
static REMOVE_DERIVED: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| format!("{REMOVE} AND id = ANY($3::text[])"));

pub(super) async fn sync_after_derive(
    pool: &PgPool,
    tagged: Option<&[String]>,
) -> Result<SyncSummary> {
    sync_categories(pool, tagged, None).await
}

/// Adds `poi` to the owned rows whose parcels are listed and removes it from
/// the owned rows whose parcels are absent, in one transaction. A successful
/// empty read removes the category from owned rows. A failed read aborts the
/// pass before either update.
async fn sync_categories(
    pool: &PgPool,
    tagged: Option<&[String]>,
    statement_timeout: Option<Duration>,
) -> Result<SyncSummary> {
    let mut tx = pool.begin().await?;
    if let Some(limit) = statement_timeout {
        // Dropping the client future cannot stop a statement already running
        // on the server. Scope the limit to this transaction like SET LOCAL.
        sqlx::query("SELECT set_config('statement_timeout', $1, true)")
            .bind(format!("{}ms", limit.as_millis()))
            .execute(&mut *tx)
            .await?;
    }
    let pois = crate::api::lists::values(&mut *tx, POIS).await?;
    let probes: Vec<Value> = pois.iter().map(|p| json!([p])).collect();
    let added = sqlx::query(ADD)
        .bind(&probes)
        .bind(CATEGORY)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let removed = if let Some(ids) = tagged {
        if ids.is_empty() {
            0
        } else {
            sqlx::query(REMOVE_DERIVED.as_str())
                .bind(&probes)
                .bind(CATEGORY)
                .bind(ids)
                .execute(&mut *tx)
                .await?
                .rows_affected()
        }
    } else {
        sqlx::query(REMOVE)
            .bind(&probes)
            .bind(CATEGORY)
            .execute(&mut *tx)
            .await?
            .rows_affected()
    };
    tx.commit().await?;
    Ok(SyncSummary { added, removed })
}

// Bound pool acquisition and all SQL while holding the shared POI writer.
async fn sync(pool: &PgPool) -> Result<SyncSummary> {
    tokio::time::timeout(
        REPAIR_TIMEOUT,
        sync_categories(pool, None, Some(REPAIR_TIMEOUT)),
    )
    .await?
}

// Keep lease acquisition and release outside the local critical section.
async fn repair_with_writer(pool: &PgPool, writer: &Mutex<()>) -> Result<Option<SyncSummary>> {
    let Ok(_writer) = writer.try_lock() else {
        return Ok(None);
    };
    crate::jobs::measure_pass(JOB_NAME, sync(pool))
        .await
        .map(Some)
}

/// An older process may still be running the independent daily job. Keep
/// its lease key until it drains. A busy lease leaves the repair due.
pub(super) async fn daily_repair(
    pool: &PgPool,
    leases: Option<&Arc<Leases>>,
    writer: &Mutex<()>,
) -> Result<Option<SyncSummary>> {
    let Some(leases) = leases else {
        return repair_with_writer(pool, writer).await;
    };
    let Some(guard) = leases.try_acquire(JOB_NAME).await? else {
        return Ok(None);
    };
    let result = repair_while_owned(pool, writer, guard.lost()).await;
    guard.release().await;
    result
}

async fn repair_while_owned(
    pool: &PgPool,
    writer: &Mutex<()>,
    lost: &tokio_util::sync::CancellationToken,
) -> Result<Option<SyncSummary>> {
    tokio::select! {
        biased;
        _ = lost.cancelled() => Ok(None),
        result = repair_with_writer(pool, writer) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn place(pool: &PgPool, id: &str, positions: &[&str], raw_extra: Value) {
        let mut raw = json!({
            "id": id,
            "positions": positions,
            "base_position": positions[0],
            "source": "content",
            "world": false,
        });
        for (k, v) in raw_extra.as_object().unwrap() {
            raw[k] = v.clone();
        }
        sqlx::query(
            "INSERT INTO explore.place (id, base_position, categories, raw, origin)
             VALUES ($1, $2, ARRAY['art'], $3, 'local')",
        )
        .bind(id)
        .bind(positions[0])
        .bind(raw)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn categories(pool: &PgPool, id: &str) -> Vec<String> {
        sqlx::query_scalar("SELECT categories FROM explore.place WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    async fn store_base(pool: &PgPool, values: &[&str]) {
        let values: Vec<String> = values.iter().map(|v| v.to_string()).collect();
        crate::api::lists::replace(pool, POIS, &values)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn lease_acquisition_leaves_the_post_derive_writer_free() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let jobs =
            crate::jobs::Jobs::with_leases(pool.clone(), crate::jobs::LeaseSettings::default());
        let writer = Mutex::new(());
        // The lease session needs a connection. Poll once while the pool is
        // exhausted, then simulate a derive pass finishing first.
        let connection = pool.acquire().await.unwrap();
        let pending = daily_repair(&pool, jobs.leases(), &writer);
        tokio::pin!(pending);
        tokio::select! {
            biased;
            result = &mut pending => panic!("expected lease acquisition to wait, got {result:?}"),
            _ = std::future::ready(()) => {}
        }
        let _derive = writer
            .try_lock()
            .expect("lease acquisition blocked derivation");
        drop(connection);
        assert!(pending.await.unwrap().is_none());
        assert!(jobs.leases().unwrap().observations().is_empty());
    }

    async fn seed_addition_and_removal(pool: &PgPool) {
        store_base(pool, &["11,11"]).await;
        place(pool, "added", &["11,11"], json!({})).await;
        place(pool, "stale", &["12,12"], json!({})).await;
        sqlx::query("UPDATE explore.place SET categories = ARRAY['poi'] WHERE id = 'stale'")
            .execute(pool)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn losing_the_lease_mid_removal_rolls_back_before_the_connection_is_reused() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        seed_addition_and_removal(&pool).await;
        // Keep this connection checked out after unlocking the row so the
        // next pool query must use the connection that ran the repair.
        let mut connection = pool.acquire().await.unwrap();
        let mut blocker = sqlx::Connection::begin(&mut *connection).await.unwrap();
        sqlx::query("SELECT id FROM explore.place WHERE id = 'stale' FOR UPDATE")
            .fetch_one(&mut *blocker)
            .await
            .unwrap();
        let backend = || sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()").fetch_one(&pool);
        let worker = backend().await.unwrap();
        let lost = tokio_util::sync::CancellationToken::new();
        let writer = Mutex::new(());
        let revoke = async {
            // The first UPDATE has already added the tag when the second
            // UPDATE reaches the locked row. Cancel only at that point.
            while !sqlx::query_scalar::<_, bool>(
                "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1))",
            )
            .bind(worker)
            .fetch_one(&mut *blocker)
            .await
            .unwrap()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            lost.cancel();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(repair_while_owned(&pool, &writer, &lost), revoke)
        })
        .await
        .expect("the repair should stand down while its removal is blocked");
        assert!(result.unwrap().is_none());
        assert!(writer.try_lock().is_ok());
        blocker.rollback().await.unwrap();

        // Reusing the worker could flush a pending rollback. First check
        // from the other session that the initial UPDATE released its lock
        // without another query on the worker connection.
        let tags = tokio::time::timeout(
            Duration::from_secs(5),
            sqlx::query_scalar::<_, Vec<String>>(
                "SELECT categories FROM explore.place WHERE id = 'added' FOR UPDATE",
            )
            .fetch_one(&mut *connection),
        )
        .await
        .expect("the idle repair connection retained the row lock")
        .unwrap();
        assert_eq!(tags, ["art"]);
        assert_eq!(backend().await.unwrap(), worker);
        assert_eq!(categories(&pool, "added").await, ["art"]);
        assert_eq!(categories(&pool, "stale").await, ["poi"]);
    }

    #[tokio::test]
    async fn a_blocked_removal_times_out_on_the_server_and_rolls_back_additions() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        seed_addition_and_removal(&pool).await;
        let mut blocker = pool.begin().await.unwrap();
        sqlx::query("SELECT id FROM explore.place WHERE id = 'stale' FOR UPDATE")
            .fetch_one(&mut *blocker)
            .await
            .unwrap();
        let setting = || sqlx::query_scalar::<_, String>("SHOW statement_timeout").fetch_one(&pool);
        let previous = setting().await.unwrap();
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            sync_categories(&pool, None, Some(Duration::from_millis(250))),
        )
        .await
        .expect("PostgreSQL should cancel the blocked statement")
        .unwrap_err();
        let database = error
            .downcast_ref::<sqlx::Error>()
            .and_then(sqlx::Error::as_database_error)
            .unwrap();
        assert_eq!(database.code().as_deref(), Some("57014"));
        assert_eq!(setting().await.unwrap(), previous);
        blocker.rollback().await.unwrap();

        assert_eq!(categories(&pool, "added").await, ["art"]);
        assert_eq!(categories(&pool, "stale").await, ["poi"]);
        assert_eq!(
            sync_after_derive(&pool, None).await.unwrap(),
            SyncSummary {
                added: 1,
                removed: 1
            }
        );
    }

    #[tokio::test]
    async fn a_lost_repair_stands_down_and_an_unleased_server_still_repairs() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        store_base(&pool, &["11,11"]).await;
        place(&pool, "derived", &["11,11"], json!({})).await;
        let lost = tokio_util::sync::CancellationToken::new();
        lost.cancel();
        let writer = Mutex::new(());
        assert!(
            repair_while_owned(&pool, &writer, &lost)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(categories(&pool, "derived").await, ["art"]);
        let recorder = dcl_metrics::PrometheusBuilder::new().build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        assert_eq!(
            daily_repair(&pool, None, &writer)
                .await
                .unwrap()
                .unwrap()
                .added,
            1
        );
        assert_eq!(categories(&pool, "derived").await, ["art", "poi"]);
        assert!(
            handle.render().contains(
                r#"dcl_job_runs_total{worker="places-poi-category",outcome="success"} 1"#
            )
        );
    }

    #[tokio::test]
    async fn the_poi_category_follows_the_list() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        place(&pool, "derived", &["10,10", "10,11"], json!({})).await;
        place(&pool, "other", &["20,20"], json!({})).await;
        place(&pool, "mirrored", &["30,30"], json!({ "source": null })).await;
        place(&pool, "off", &["40,40"], json!({})).await;
        sqlx::query("UPDATE explore.place SET disabled = true WHERE id = 'off'")
            .execute(&pool)
            .await
            .unwrap();
        place(
            &pool,
            "world",
            &["50,50"],
            json!({ "world": true, "world_name": "poi.dcl.eth" }),
        )
        .await;

        // Operator-owned POIs work on a fresh stack with no base rows.
        crate::api::lists::set_local(&pool, POIS, "10,11", true)
            .await
            .unwrap();
        assert_eq!(sync(&pool).await.unwrap().added, 1);
        assert_eq!(categories(&pool, "derived").await, ["art", "poi"]);
        crate::api::lists::set_local(&pool, POIS, "10,11", false)
            .await
            .unwrap();
        assert_eq!(sync(&pool).await.unwrap().removed, 1);
        assert_eq!(categories(&pool, "derived").await, ["art"]);
        crate::api::lists::clear_local(&pool, POIS, "10,11")
            .await
            .unwrap();

        // A listed parcel adds the category once, after the existing ones;
        // mirrored, disabled and world rows stay as they are.
        store_base(&pool, &["10,11", "30,30", "40,40", "50,50"]).await;
        assert_eq!(
            sync(&pool).await.unwrap(),
            SyncSummary {
                added: 1,
                removed: 0
            }
        );
        assert_eq!(categories(&pool, "derived").await, ["art", "poi"]);
        for id in ["other", "mirrored", "off", "world"] {
            assert_eq!(categories(&pool, id).await, ["art"], "{id}");
        }
        assert_eq!(sync(&pool).await.unwrap(), SyncSummary::default());
        assert_eq!(categories(&pool, "derived").await, ["art", "poi"]);

        // Dropping the value from the base list removes the category.
        // Rows outside the sync's scope keep their tags.
        for id in ["mirrored", "off", "world"] {
            sqlx::query("UPDATE explore.place SET categories = ARRAY['poi'] WHERE id = $1")
                .bind(id)
                .execute(&pool)
                .await
                .unwrap();
        }
        store_base(&pool, &["99,99"]).await;
        assert_eq!(
            sync(&pool).await.unwrap(),
            SyncSummary {
                added: 0,
                removed: 1
            }
        );
        assert_eq!(categories(&pool, "derived").await, ["art"]);
        for id in ["mirrored", "off", "world"] {
            assert_eq!(categories(&pool, id).await, ["poi"], "{id}");
        }

        // The operator overlay adds a parcel and hides one from the base list.
        crate::api::lists::set_local(&pool, POIS, "10,10", true)
            .await
            .unwrap();
        sync(&pool).await.unwrap();
        assert_eq!(categories(&pool, "derived").await, ["art", "poi"]);
        store_base(&pool, &["99,99", "20,20"]).await;
        crate::api::lists::set_local(&pool, POIS, "10,10", false)
            .await
            .unwrap();
        assert_eq!(
            sync(&pool).await.unwrap(),
            SyncSummary {
                added: 1,
                removed: 1
            }
        );
        assert_eq!(categories(&pool, "derived").await, ["art"]);
        assert_eq!(categories(&pool, "other").await, ["art", "poi"]);

        // A complete empty read clears a stale derived tag.
        crate::api::lists::clear_local(&pool, POIS, "10,10")
            .await
            .unwrap();
        sqlx::query("DELETE FROM explore_api.lists")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(sync(&pool).await.unwrap().removed, 1);
        assert_eq!(categories(&pool, "other").await, ["art"]);
    }

    #[tokio::test]
    async fn targeted_poi_removal_uses_place_ids_and_daily_repair_covers_other_rows() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        store_base(&pool, &["11,11"]).await;
        for (id, pos) in [("visited", "11,11"), ("outside", "12,12")] {
            place(&pool, id, &[pos], json!({})).await;
        }
        sqlx::query("UPDATE explore.place SET categories=ARRAY['poi']")
            .execute(&pool)
            .await
            .unwrap();
        let ids = vec!["visited".to_string()];
        assert_eq!(
            sync_after_derive(&pool, Some(&ids)).await.unwrap(),
            SyncSummary::default()
        );
        assert_eq!(categories(&pool, "visited").await, ["poi"]);

        // Hiding the only stored parcel leaves an empty effective list.
        crate::api::lists::set_local(&pool, POIS, "11,11", false)
            .await
            .unwrap();
        assert_eq!(
            sync_after_derive(&pool, Some(&ids)).await.unwrap().removed,
            1
        );
        assert!(categories(&pool, "visited").await.is_empty());
        assert_eq!(categories(&pool, "outside").await, ["poi"]);
        let registry =
            || crate::jobs::Jobs::with_leases(pool.clone(), crate::jobs::LeaseSettings::default());
        let old = registry();
        let new = registry();
        let writer = Mutex::new(());
        let held = old
            .leases()
            .unwrap()
            .try_acquire(JOB_NAME)
            .await
            .unwrap()
            .unwrap();
        assert!(
            daily_repair(&pool, new.leases(), &writer)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(categories(&pool, "outside").await, ["poi"]);
        held.release().await;
        assert_eq!(
            daily_repair(&pool, new.leases(), &writer)
                .await
                .unwrap()
                .unwrap()
                .removed,
            1
        );
        assert!(categories(&pool, "outside").await.is_empty());

        // The plan as on a node that derives every scene, where the targeted
        // removal matters: nearly every row is the node's own, and the
        // statistics say so (`place_source_fetched_idx` keeps them). Where
        // derived rows are few, the planner may read them through that index
        // instead, which is as bounded. Inserted 100 a statement: the removal
        // capture takes an advisory lock per row.
        for batch in 0..4 {
            sqlx::query(
                "INSERT INTO explore.place (id, base_position, raw, origin)
                 SELECT 'bulk-' || g, g || ',0', jsonb_build_object('source', 'content', 'positions', jsonb_build_array(g || ',0')), 'local'
                 FROM generate_series($1 * 100 + 1, $1 * 100 + 100) g",
            )
            .bind(batch)
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query("ANALYZE explore.place")
            .execute(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SET LOCAL enable_seqscan=off")
            .execute(&mut *tx)
            .await
            .unwrap();
        let sql = format!("EXPLAIN {}", REMOVE_DERIVED.as_str());
        let plan: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(vec![json!(["99,99"])])
            .bind(CATEGORY)
            .bind(&ids)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        assert!(
            plan.iter()
                .any(|line| line.contains("Index Cond:") && line.contains("(id = ANY")),
            "{plan:?}"
        );
    }

    #[tokio::test]
    async fn the_overlay_alone_adds_and_removes() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        place(&pool, "held", &["20,20"], json!({})).await;
        place(&pool, "added", &["10,10"], json!({})).await;
        sqlx::query("UPDATE explore.place SET categories = ARRAY['poi'] WHERE id = 'held'")
            .execute(&pool)
            .await
            .unwrap();

        // With no base rows, the overlay adds one tag and removes a stale tag.
        crate::api::lists::set_local(&pool, POIS, "10,10", true)
            .await
            .unwrap();
        assert_eq!(
            sync(&pool).await.unwrap(),
            SyncSummary {
                added: 1,
                removed: 1
            }
        );
        assert!(categories(&pool, "held").await.is_empty());
        assert_eq!(categories(&pool, "added").await, ["art", "poi"]);

        // Restoring a base row brings its tag back alongside the overlay.
        store_base(&pool, &["20,20"]).await;
        assert_eq!(
            sync(&pool).await.unwrap(),
            SyncSummary {
                added: 1,
                removed: 0
            }
        );
        assert_eq!(categories(&pool, "held").await, ["poi"]);
        assert_eq!(categories(&pool, "added").await, ["art", "poi"]);
    }

    #[tokio::test]
    async fn a_derive_pass_keeps_the_poi_the_sync_added() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let meta = json!({ "v": {
            "scene": { "base": "60,60", "parcels": ["60,60", "60,61"] },
            "tags": ["game", "poi"]
        }});
        let derived = || {
            super::super::derive::derive(
                "0xauthor",
                &["60,60".to_string(), "60,61".to_string()],
                None,
                &meta,
                None,
                "/content",
                true,
            )
            .unwrap()
        };
        let id = derived().id;
        super::super::derive::upsert_page(&pool, vec![derived()], None)
            .await
            .unwrap();
        assert_eq!(categories(&pool, &id).await, ["game"]);
        store_base(&pool, &["60,61"]).await;
        sync(&pool).await.unwrap();
        assert_eq!(categories(&pool, &id).await, ["game", "poi"]);
        super::super::derive::upsert_page(&pool, vec![derived()], None)
            .await
            .unwrap();
        assert_eq!(categories(&pool, &id).await, ["game", "poi"]);
        assert_eq!(sync(&pool).await.unwrap(), SyncSummary::default());
    }
}
