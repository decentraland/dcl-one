#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    reason = "test fixtures use small literal values"
)]

use std::collections::BTreeSet;
use std::sync::Arc;

use super::super::chain_walk::ChainIndex;
use super::super::collections_index::tests::{
    CREATED, OLDER, Settlement, bind_collections_cursor, curation_fixture, curation_rows,
    held_clock, settlement_of, tx_rows,
};
use super::super::collections_index::*;
use super::*;
use crate::chain_index::rpc::Rpc;

// Compare the published row-less positions and all four counters to a full
// replay on the very same database snapshot.
async fn assert_projection(
    pool: &PgPool,
    chain: i64,
    through: i64,
    counts: [i64; 4],
    positions: &[(i64, i32)],
) {
    let start = curations::rescue_start(chain);
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .unwrap();
    let rowless: Vec<(i64, i32)> = positions
        .iter()
        .map(|&(offset, log_index)| (start + offset, log_index))
        .collect();
    for published in [false, true] {
        if published {
            curations::refresh_repair_debt(
                &mut tx,
                chain,
                (Instant::now() + PROJECTION_WITHIN).into_std(),
            )
            .await
            .unwrap();
            let ready: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                    SELECT FROM shop.curation_repair_projection WHERE rescue_start = $1)
                    AND NOT EXISTS (SELECT FROM shop.curation_repair_dirty)
                    AND NOT EXISTS (SELECT FROM shop.curation_repair_dirty_receipt)",
            )
            .bind(start)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            assert!(ready);
            let published: Vec<(i64, i32)> = sqlx::query_as(
                "SELECT block_number, log_index FROM shop.curation_repair_debt
                 WHERE reason = 'rowless' AND block_number <= $1 ORDER BY 1, 2",
            )
            .bind(through)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
            assert_eq!(published, rowless);
        }
        let actual = curations::repair_counts(&mut tx, chain, through)
            .await
            .unwrap();
        assert_eq!(
            [
                actual.rowless,
                actual.unresolved,
                actual.unchecked,
                actual.unknown_collections
            ],
            counts
        );
        let mut replay = sqlx::Acquire::begin(&mut *tx).await.unwrap();
        sqlx::query("DELETE FROM shop.curation_repair_projection")
            .execute(&mut *replay)
            .await
            .unwrap();
        assert_eq!(
            curations::repair_counts(&mut replay, chain, through)
                .await
                .unwrap(),
            actual
        );
        replay.rollback().await.unwrap();
    }
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn curation_repair_projection_matches_history_through_settlement_and_rewind() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let start = curations::rescue_start(137);
    sqlx::query("INSERT INTO shop.collection_event
            (network, block_number, log_index, block_time, kind, contract_address, item_id, content_hash, metadata)
            SELECT 'matic', $1::bigint + b, l, 10, k, c, i, h, 'metadata' FROM (VALUES
            (-2,1,'set_approved','a',NULL,NULL), (-1,1,'add_item','a',1,'x'),
            (0,1,'rescue_item','b',NULL,NULL), (0,2,'set_approved','c',NULL,NULL),
            (1,1,'rescue_item','a',1,'x'), (1,2,'rescue_item','a',1,'y'),
            (1,3,'rescue_item','a',1,'y'), (2,1,'rescue_item','z',1,'z')) v(b,l,k,c,i,h)")
        .bind(start).execute(&pool).await.unwrap();
    assert_projection(
        &pool,
        137,
        start + 2,
        [3, 0, 0, 2],
        &[(-2, 1), (0, 1), (1, 2)],
    )
    .await;
    assert_projection(&pool, 137, start, [2, 0, 0, 2], &[(-2, 1), (0, 1)]).await;

    // Removing the original AddItem also removes the later candidate.
    sqlx::query("DELETE FROM shop.collection_event WHERE block_number=$1")
        .bind(start - 1)
        .execute(&pool)
        .await
        .unwrap();
    assert_projection(&pool, 137, start + 2, [2, 0, 0, 2], &[(-2, 1), (0, 1)]).await;
    sqlx::query("INSERT INTO shop.collection_event (network,block_number,log_index,block_time,
            kind,contract_address,item_id,content_hash) VALUES ('matic',$1,1,10,'add_item','a',1,'x')")
        .bind(start-1).execute(&pool).await.unwrap();
    assert_projection(
        &pool,
        137,
        start + 2,
        [3, 0, 0, 2],
        &[(-2, 1), (0, 1), (1, 2)],
    )
    .await;

    sqlx::query("INSERT INTO shop.collection_event_tx (network,block_number,log_index,tx_hash,tx_index,resolved)
            SELECT network,block_number,log_index,'0x'||repeat('a',64),0,block_number=$1
            FROM shop.collection_event WHERE (block_number,log_index) IN (($1,1),($1::bigint+1,2))")
        .bind(start).execute(&pool).await.unwrap();
    assert_projection(&pool, 137, start + 2, [1, 1, 1, 2], &[(-2, 1)]).await;
    sqlx::query("UPDATE shop.collection_event_tx SET resolved=true,strict=true")
        .execute(&pool)
        .await
        .unwrap();
    assert_projection(&pool, 137, start + 2, [1, 0, 0, 1], &[(-2, 1)]).await;

    // Rewind both receipts with their events; replay a different branch
    // at the same position. An earlier publication still sees its prefix.
    sqlx::query("DELETE FROM shop.collection_event WHERE block_number >= $1")
        .bind(start)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO shop.collection_event (network,block_number,log_index,block_time,
            kind,contract_address,item_id,content_hash,metadata) VALUES ('matic',$1,1,99,'rescue_item','b',NULL,NULL,'replacement')")
        .bind(start).execute(&pool).await.unwrap();
    assert_projection(&pool, 137, start, [2, 0, 0, 2], &[(-2, 1), (0, 1)]).await;
    assert_projection(&pool, 137, start - 1, [1, 0, 0, 1], &[(-2, 1)]).await;
    assert_projection(&pool, 80002, i64::MAX, [0, 0, 0, 0], &[]).await;
    assert_projection(&pool, 137, start, [2, 0, 0, 2], &[(-2, 1), (0, 1)]).await;

    sqlx::query(
        "INSERT INTO shop.collection_event_tx (network,block_number,log_index,tx_hash)
            VALUES ('matic',$1,1,'0x'||repeat('a',64))",
    )
    .bind(start)
    .execute(&pool)
    .await
    .unwrap();
    assert_projection(&pool, 137, start, [1, 1, 0, 2], &[(-2, 1)]).await;
    sqlx::query("TRUNCATE shop.collection_event_tx")
        .execute(&pool)
        .await
        .unwrap();
    assert_projection(&pool, 137, start, [2, 0, 0, 2], &[(-2, 1), (0, 1)]).await;
}

#[tokio::test]
async fn curation_repair_projection_keeps_a_concurrent_dirty_mark() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let start = curations::rescue_start(137);
    let insert = "INSERT INTO shop.collection_event
            (network,block_number,log_index,block_time,kind,contract_address)
            VALUES ('matic',$1,$2,10,'set_approved','a')";
    sqlx::query(insert)
        .bind(start - 1)
        .bind(1)
        .execute(&pool)
        .await
        .unwrap();
    assert_projection(&pool, 137, start, [1, 0, 0, 1], &[(-1, 1)]).await;
    sqlx::query(insert)
        .bind(start - 1)
        .bind(2)
        .execute(&pool)
        .await
        .unwrap();
    let mut publisher = pool.begin().await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *publisher)
        .await
        .unwrap();
    let marks: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.curation_repair_dirty")
        .fetch_one(&mut *publisher)
        .await
        .unwrap();
    assert_eq!(marks, 1);
    sqlx::query(insert)
        .bind(start - 1)
        .bind(3)
        .execute(&pool)
        .await
        .unwrap();
    curations::refresh_repair_debt(
        &mut publisher,
        137,
        (Instant::now() + PROJECTION_WITHIN).into_std(),
    )
    .await
    .unwrap();
    // Another touch of the same key commits while the publisher still
    // holds its DELETE locks. Both newer marks survive that publication.
    let mut writer = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL lock_timeout='500ms'")
        .execute(&mut *writer)
        .await
        .unwrap();
    sqlx::query(insert)
        .bind(start - 1)
        .bind(4)
        .execute(&mut *writer)
        .await
        .unwrap();
    writer.commit().await.unwrap();
    publisher.commit().await.unwrap();
    let marks: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.curation_repair_dirty")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(marks, 2);
    assert_projection(
        &pool,
        137,
        start,
        [4, 0, 0, 1],
        &[(-1, 1), (-1, 2), (-1, 3), (-1, 4)],
    )
    .await;
}

async fn seed_curation_receipt(pool: &PgPool, block: i64, resolved: bool) {
    sqlx::query(
        "INSERT INTO shop.collection_event
            (network,block_number,log_index,block_time,kind,contract_address)
            VALUES ('matic',$1,1,1,'set_approved','a')",
    )
    .bind(block)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO shop.collection_event_tx
            (network,block_number,log_index,tx_hash,tx_index,resolved,strict)
            VALUES ('matic',$1,1,'0x'||repeat('a',64),1,$2,$2)",
    )
    .bind(block)
    .bind(resolved)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn curation_repair_projection_allows_batched_writes_while_marks_are_consumed() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let block = curations::rescue_start(137) - 1;
    seed_curation_receipt(&pool, block, false).await;
    seed_curation_receipt(&pool, block - 1, false).await;
    sqlx::query("UPDATE shop.collection_event SET contract_address='b' WHERE block_number=$1")
        .bind(block)
        .execute(&pool)
        .await
        .unwrap();
    let mut publisher = old_snapshot(&pool).await;
    curations::refresh_repair_debt(
        &mut publisher,
        137,
        (Instant::now() + PROJECTION_WITHIN).into_std(),
    )
    .await
    .unwrap();

    let mut writer = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL lock_timeout='500ms'")
        .execute(&mut *writer)
        .await
        .unwrap();
    // The resolver can retry both receipts without disturbing their debt.
    sqlx::query("UPDATE shop.collection_event_tx SET attempts=attempts+1")
        .execute(&mut *writer)
        .await
        .unwrap();
    let own_marks =
        "SELECT count(*) FROM shop.curation_repair_dirty_receipt WHERE writer=pg_current_xact_id()";
    assert_eq!(
        sqlx::query_scalar::<_, i64>(own_marks)
            .fetch_one(&mut *writer)
            .await
            .unwrap(),
        0
    );
    // Rewind both positions, including their receipts, then write one
    // collection again while the old marks are still locked.
    sqlx::query("DELETE FROM shop.collection_event")
        .execute(&mut *writer)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO shop.collection_event
            (network,block_number,log_index,block_time,kind,contract_address)
            VALUES ('matic',$1,1,1,'set_approved','a')",
    )
    .bind(block)
    .execute(&mut *writer)
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(own_marks)
            .fetch_one(&mut *writer)
            .await
            .unwrap(),
        2
    );
    writer.commit().await.unwrap();
    publisher.commit().await.unwrap();
    assert_projection(&pool, 137, block, [1, 0, 0, 1], &[(-1, 1)]).await;
}

async fn old_snapshot(pool: &PgPool) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT pg_current_snapshot()")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

async fn wait_for_blocker(conn: &mut PgConnection, waiter: i32, holder: i32) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let blocked: bool = sqlx::query_scalar("SELECT $1 = ANY(pg_blocking_pids($2))")
                .bind(holder)
                .bind(waiter)
                .fetch_one(&mut *conn)
                .await
                .unwrap();
            if blocked {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

async fn pid(conn: &mut PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(conn)
        .await
        .unwrap()
}

#[tokio::test]
async fn curation_repair_projection_refresh_finishes_before_waiting_truncation() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let block = curations::rescue_start(137) - 1;
    seed_curation_receipt(&pool, block, true).await;
    assert_projection(&pool, 137, block, [0, 0, 0, 0], &[]).await;
    sqlx::query("UPDATE shop.collection_event SET flag=true")
        .execute(&pool)
        .await
        .unwrap();

    // Pause the publisher at its first debt write, after its readiness
    // check. Queue the source truncation there before letting it resume.
    let mut pause = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.curation_repair_debt IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *pause)
        .await
        .unwrap();
    let holder = pid(&mut pause).await;
    let mut publishing = old_snapshot(&pool).await;
    let publisher = pid(&mut publishing).await;
    let published = tokio::spawn(async move {
        curations::refresh_repair_debt(
            &mut publishing,
            137,
            (Instant::now() + PROJECTION_WITHIN).into_std(),
        )
        .await
        .unwrap();
        publishing.commit().await.unwrap();
    });
    wait_for_blocker(&mut pause, publisher, holder).await;
    let mut truncating = pool.begin().await.unwrap();
    let truncator = pid(&mut truncating).await;
    let truncated = tokio::spawn(async move {
        sqlx::query("TRUNCATE shop.collection_event_tx")
            .execute(&mut *truncating)
            .await
            .unwrap();
        truncating.commit().await.unwrap();
    });
    wait_for_blocker(&mut pause, truncator, publisher).await;
    let waiting_on_source: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT FROM pg_locks WHERE pid=$1 AND NOT granted AND mode='AccessExclusiveLock'
            AND relation='shop.collection_event_tx'::regclass)",
    )
    .bind(truncator)
    .fetch_one(&mut *pause)
    .await
    .unwrap();
    pause.commit().await.unwrap();
    published.await.unwrap();
    truncated.await.unwrap();
    assert!(waiting_on_source);
    assert_projection(&pool, 137, block, [1, 0, 0, 1], &[(-1, 1)]).await;
}

#[tokio::test]
async fn curation_repair_projection_readers_lock_sources_before_coverage() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let block = curations::rescue_start(137) - 1;
    seed_curation_receipt(&pool, block, true).await;
    assert_projection(&pool, 137, block, [0, 0, 0, 0], &[]).await;
    let mut reader = pool.acquire().await.unwrap();
    sqlx::query("SET plan_cache_mode=force_generic_plan")
        .execute(&mut *reader)
        .await
        .unwrap();
    let reader_pid = pid(&mut reader).await;
    // Repeat on the same connection to cover prepared plans as well as
    // the first parse. Pin coverage and inspect the locks already held.
    for read in 0..2 {
        let mut gate = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.curation_repair_projection IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *gate)
            .await
            .unwrap();
        let holder = pid(&mut gate).await;
        let counted = tokio::spawn(async move {
            curations::repair_counts(&mut reader, 137, block)
                .await
                .unwrap();
            reader
        });
        wait_for_blocker(&mut gate, reader_pid, holder).await;
        let sources: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_locks WHERE pid=$1
                AND granted AND mode='AccessShareLock' AND relation IN
                ('shop.collection_event'::regclass,'shop.collection_event_tx'::regclass)",
        )
        .bind(reader_pid)
        .fetch_one(&mut *gate)
        .await
        .unwrap();
        gate.commit().await.unwrap();
        reader = counted.await.unwrap();
        assert_eq!(sources, 2, "read {read}");
    }
}

#[tokio::test]
async fn curation_repair_projection_truncation_matches_history_across_snapshots() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let block = curations::rescue_start(137) - 1;
    seed_curation_receipt(&pool, block, true).await;

    // A truncating writer's snapshot predates the first publication.
    let mut truncate = old_snapshot(&pool).await;
    assert_projection(&pool, 137, block, [0, 0, 0, 0], &[]).await;
    sqlx::query("TRUNCATE shop.collection_event_tx")
        .execute(&mut *truncate)
        .await
        .unwrap();
    truncate.commit().await.unwrap();
    assert_projection(&pool, 137, block, [1, 0, 0, 1], &[(-1, 1)]).await;

    // A reader's snapshot predates truncation, but it first opens the
    // source relations after truncation commits.
    sqlx::query(
        "INSERT INTO shop.collection_event_tx
            (network,block_number,log_index,tx_hash,tx_index,resolved,strict)
            VALUES ('matic',$1,1,'0x'||repeat('a',64),1,true,true)",
    )
    .bind(block)
    .execute(&pool)
    .await
    .unwrap();
    assert_projection(&pool, 137, block, [0, 0, 0, 0], &[]).await;
    let mut reader = old_snapshot(&pool).await;
    sqlx::query("TRUNCATE shop.collection_event_tx")
        .execute(&pool)
        .await
        .unwrap();
    let counts = curations::repair_counts(&mut reader, 137, block)
        .await
        .unwrap();
    assert_eq!(
        [
            counts.rowless,
            counts.unresolved,
            counts.unchecked,
            counts.unknown_collections
        ],
        [1, 0, 0, 1]
    );
    reader.commit().await.unwrap();
}

#[tokio::test]
async fn curation_repair_projection_allows_receipt_settlement_during_a_rewind() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let block = curations::rescue_start(137) - 1;
    seed_curation_receipt(&pool, block, false).await;
    assert_projection(&pool, 137, block, [0, 1, 0, 1], &[]).await;

    let mut resolver = pool.begin().await.unwrap();
    let (version, hash, holder): (String, String, i32) = sqlx::query_as(
        "SELECT xmin::text,tx_hash,pg_backend_pid() FROM shop.collection_event_tx
             WHERE network='matic' AND block_number=$1 AND log_index=1 FOR UPDATE SKIP LOCKED",
    )
    .bind(block)
    .fetch_one(&mut *resolver)
    .await
    .unwrap();
    let mut rewind = pool.begin().await.unwrap();
    let waiter: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *rewind)
        .await
        .unwrap();
    let rewound = tokio::spawn(async move {
        sqlx::query(
            "DELETE FROM shop.collection_event WHERE network='matic' AND block_number >= $1",
        )
        .bind(block)
        .execute(&mut *rewind)
        .await
        .unwrap();
        rewind.commit().await.unwrap();
    });
    wait_for_blocker(&mut pool.acquire().await.unwrap(), waiter, holder).await;
    let update = sqlx::query("UPDATE shop.collection_event_tx SET resolved=true,strict=true
            WHERE network='matic' AND block_number=$1 AND log_index=1 AND tx_hash=$2 AND xmin::text=$3")
        .bind(block).bind(hash).bind(version).execute(&mut *resolver).await.unwrap();
    assert_eq!(update.rows_affected(), 1);
    resolver.commit().await.unwrap();
    rewound.await.unwrap();
    assert_projection(&pool, 137, block, [0, 0, 0, 0], &[]).await;
}

#[tokio::test]
async fn curation_repair_projection_resolves_a_receipt_on_its_moved_parent() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let block = curations::rescue_start(137) - 1;
    seed_curation_receipt(&pool, block, true).await;
    assert_projection(&pool, 137, block, [0, 0, 0, 0], &[]).await;

    let mut receipt = pool.begin().await.unwrap();
    sqlx::query("DELETE FROM shop.collection_event_tx WHERE network='matic' AND block_number=$1")
        .bind(block)
        .execute(&mut *receipt)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE shop.collection_event SET contract_address='b'
            WHERE network='matic' AND block_number=$1",
    )
    .bind(block)
    .execute(&pool)
    .await
    .unwrap();
    // The event writer and its refresh finish before the receipt writer.
    assert_projection(&pool, 137, block, [0, 0, 0, 0], &[]).await;
    receipt.commit().await.unwrap();
    assert_projection(&pool, 137, block, [1, 0, 0, 1], &[(-1, 1)]).await;
}

#[tokio::test]
async fn status_skips_recounts_during_backoff_and_clears_failure_after_recovery() {
    use futures::FutureExt;

    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    sqlx::query(
        "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, full_history, chain_id)
             VALUES ('collections', 'matic', 0, 42, true, 137)
             ON CONFLICT (indexer, network) DO UPDATE SET last_block = 42, chain_id = 137",
    )
    .execute(&pool)
    .await
    .unwrap();
    let slot = StatusSlot::default();
    let mut blocker = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.chain_cursor IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_millis(100);
    assert_eq!(status_at(&pool, deadline, &slot).await, unknown_status());
    assert!(slot.read().await.failure.is_some());

    // A suppressed read completes in one poll even with the table locked.
    // Pause only between database calls so SQLx can still drive real I/O.
    tokio::time::pause();
    let deadline = Instant::now() + STATUS_WITHIN;
    assert_eq!(
        status_at(&pool, deadline, &slot).now_or_never(),
        Some(unknown_status())
    );
    tokio::time::advance(STATUS_FAILED_FOR).await;
    tokio::time::resume();
    blocker.rollback().await.unwrap();

    let live = status_at(&pool, Instant::now() + STATUS_WITHIN, &slot).await;
    assert_eq!(live["through"], 42);
    assert_eq!(live["rowless"], 0);
    assert!(slot.read().await.failure.is_none());
}

#[tokio::test(start_paused = true)]
async fn failed_recounts_back_off_up_to_the_snapshot_lifetime() {
    let mut cache = StatusCache::default();
    let mut delay = STATUS_FAILED_FOR;
    for _ in 0..8 {
        cache.record_failure();
        assert_eq!(
            cache.failure.as_ref().unwrap().retry_at,
            Instant::now() + delay
        );
        tokio::time::advance(delay).await;
        delay = (delay * 2).min(STATUS_FOR);
    }
    assert_eq!(delay, STATUS_FOR);
}

/// A status slot is keyed by the database a pool's connections reach.
/// With none named, PostgreSQL connects to the user's own: two users of
/// one endpoint naming none reach two databases, one slot each, and a
/// user naming none shares the slot of a pool naming that user's
/// database.
#[test]
fn a_status_key_names_the_database_connections_reach() {
    use sqlx::postgres::PgConnectOptions;
    let endpoint = PgConnectOptions::new_without_pgpass()
        .host("db.example")
        .port(5432);
    let alice = endpoint.clone().username("alice");
    let bob = endpoint.clone().username("bob");
    assert_ne!(status_key(&alice), status_key(&bob));
    assert_ne!(
        status_key(&alice.clone().database("same")),
        status_key(&bob.database("same"))
    );
    if endpoint.get_database().is_none() {
        assert_eq!(
            status_key(&alice),
            status_key(&alice.clone().database("alice"))
        );
    }
}

/// The real logs, each with its transaction's index in the block from
/// the curation fixture, where it holds the transaction.
fn curation_logs_of(fixture: &Value) -> Vec<Value> {
    let logs: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/services/catalyst/tests/fixtures/shop/collections-polygon-logs.json"
    )))
    .unwrap();
    logs.into_iter()
        .map(|mut log| {
            let hash = log["transactionHash"]
                .as_str()
                .unwrap()
                .to_ascii_lowercase();
            if let Some(index) = fixture["transactions"][&hash]["transactionIndex"].as_u64() {
                log["transactionIndex"] = json!(format!("0x{index:x}"));
            }
            log
        })
        .collect()
}

/// The chain behind [`curation_rpc`].
#[derive(Default)]
struct CurationChain {
    /// The transactions by hash (`from`, `input`).
    txs: Value,
    logs: Vec<Value>,
    /// Blocks whose `eth_getLogs` fails.
    failing: std::sync::Mutex<BTreeSet<u64>>,
    /// Blocks asked for.
    asked: std::sync::Mutex<Vec<u64>>,
    /// Transactions answered under another hash, as a reorganised or
    /// misplaced position would be.
    impostors: std::sync::Mutex<HashMap<String, String>>,
    /// An endpoint without batches: a batch is answered with none.
    batchless: std::sync::atomic::AtomicBool,
    /// Milliseconds each answer takes.
    delay_ms: std::sync::atomic::AtomicU64,
    /// Statements run while the first `eth_getLogs` is answered: writes
    /// that land between the gate's read and its save.
    meanwhile: std::sync::Mutex<Option<(PgPool, Vec<String>)>>,
    /// Blocks whose `eth_getLogs` fails the whole HTTP request, as a
    /// transport error does.
    poison: std::sync::Mutex<BTreeSet<u64>>,
    /// Blocks whose `eth_getLogs` stalls 5 s, then fails the request.
    stalled: std::sync::Mutex<BTreeSet<u64>>,
    /// With a paused test clock, announce each held request and leave its reply pending.
    held_stall: std::sync::Mutex<Option<tokio::sync::mpsc::UnboundedSender<()>>>,
    /// Blocks whose transaction reads stall 5 s, then fail the request.
    tx_stalled: std::sync::Mutex<BTreeSet<u64>>,
    /// Blocks whose transaction reads answer a JSON-RPC error.
    tx_errors: std::sync::Mutex<BTreeSet<u64>>,
    /// Transaction reads asked for, by block and index.
    tx_asked: std::sync::Mutex<Vec<(u64, u64)>>,
    /// Every request answered 502, as an endpoint that is down.
    down: std::sync::atomic::AtomicBool,
    /// Every array answered 502 (plain requests answered), as an
    /// endpoint briefly overloaded.
    arrays_fail: std::sync::atomic::AtomicBool,
    /// Every answer also carries `"error": null`, as some endpoints do.
    null_error: std::sync::atomic::AtomicBool,
    /// HTTP requests received, batches and plain alike.
    sends: std::sync::atomic::AtomicUsize,
    /// Requests of a batch answered, the first ones (0: all).
    batch_answers: std::sync::atomic::AtomicUsize,
    /// HTTP requests whose body was an array.
    arrays: std::sync::atomic::AtomicUsize,
    /// Arrays answered with one JSON-RPC error, as an endpoint without
    /// batches may answer them.
    batch_error: std::sync::atomic::AtomicBool,
}

/// A Polygon endpoint for the curation steps: `eth_getLogs` of one block,
/// by emitter and first topic, and `eth_getTransactionByBlockNumberAndIndex`
/// through the logs' hashes. `eth_getTransactionByHash` answers `null`, as
/// a pruned node does for an old transaction; so does a position whose
/// hash `txs` lacks.
async fn curation_rpc(txs: Value, logs: Vec<Value>) -> (String, Arc<CurationChain>) {
    use axum::{Json, extract::State, routing::post};
    use std::sync::atomic::Ordering;
    fn number(v: &Value) -> u64 {
        u64::from_str_radix(v.as_str().unwrap().trim_start_matches("0x"), 16).unwrap()
    }
    fn answer(chain: &CurationChain, req: &Value) -> Value {
        let id = req["id"].clone();
        let p = &req["params"];
        let result = match req["method"].as_str().unwrap_or_default() {
            "eth_getTransactionByHash" => Value::Null,
            "eth_getTransactionByBlockNumberAndIndex" => {
                let (block, index) = (number(&p[0]), number(&p[1]));
                chain.tx_asked.lock().unwrap().push((block, index));
                if chain.tx_errors.lock().unwrap().contains(&block) {
                    return json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "unavailable" } });
                }
                chain
                    .logs
                    .iter()
                    .find(|l| {
                        number(&l["blockNumber"]) == block
                            && l.get("transactionIndex")
                                .is_some_and(|i| number(i) == index)
                    })
                    .and_then(|l| {
                        let hash = l["transactionHash"].as_str()?.to_ascii_lowercase();
                        let tx = chain.txs.get(&hash)?;
                        let shown = chain
                            .impostors
                            .lock()
                            .unwrap()
                            .get(&hash)
                            .cloned()
                            .unwrap_or(hash);
                        Some(json!({ "hash": shown, "from": tx["from"], "input": tx["input"] }))
                    })
                    .unwrap_or(Value::Null)
            }
            "eth_getLogs" => {
                let block = number(&p[0]["fromBlock"]);
                chain.asked.lock().unwrap().push(block);
                if chain.failing.lock().unwrap().contains(&block) {
                    return json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "unavailable" } });
                }
                let emitters: Vec<String> = p[0]["address"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|a| a.as_str().unwrap().to_ascii_lowercase())
                    .collect();
                let topics = p[0]["topics"][0].as_array().unwrap();
                Value::Array(
                    chain
                        .logs
                        .iter()
                        .filter(|l| {
                            number(&l["blockNumber"]) == block
                                && emitters
                                    .contains(&l["address"].as_str().unwrap().to_ascii_lowercase())
                                && topics.contains(&l["topics"][0])
                        })
                        .cloned()
                        .collect(),
                )
            }
            _ => {
                return json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "no" } });
            }
        };
        if chain.null_error.load(std::sync::atomic::Ordering::SeqCst) {
            return json!({ "jsonrpc": "2.0", "id": id, "result": result, "error": null });
        }
        json!({ "jsonrpc": "2.0", "id": id, "result": result })
    }
    async fn handle(
        State(chain): State<Arc<CurationChain>>,
        Json(body): Json<Value>,
    ) -> axum::response::Response {
        use axum::response::IntoResponse;
        chain.sends.fetch_add(1, Ordering::SeqCst);
        if body.is_array() {
            chain.arrays.fetch_add(1, Ordering::SeqCst);
        }
        if chain.down.load(Ordering::SeqCst)
            || (body.is_array() && chain.arrays_fail.load(Ordering::SeqCst))
        {
            return axum::http::StatusCode::BAD_GATEWAY.into_response();
        }
        let requests: Vec<Value> = match &body {
            Value::Array(requests) => requests.clone(),
            request => vec![request.clone()],
        };
        if body.is_array() && chain.batch_error.load(Ordering::SeqCst) {
            return Json(json!({ "jsonrpc": "2.0", "id": null,
                                "error": { "code": -32600, "message": "batch requests are not supported" } }))
                .into_response();
        }
        if body.is_array() && chain.batchless.load(Ordering::SeqCst) {
            return Json(json!([])).into_response();
        }
        let poisoned = requests.iter().any(|r| {
            r["method"] == "eth_getLogs"
                && chain
                    .poison
                    .lock()
                    .unwrap()
                    .contains(&number(&r["params"][0]["fromBlock"]))
        });
        let stalled = requests.iter().any(|r| {
            (r["method"] == "eth_getLogs"
                && chain
                    .stalled
                    .lock()
                    .unwrap()
                    .contains(&number(&r["params"][0]["fromBlock"])))
                || (r["method"] == "eth_getTransactionByBlockNumberAndIndex"
                    && chain
                        .tx_stalled
                        .lock()
                        .unwrap()
                        .contains(&number(&r["params"][0])))
        });
        if stalled {
            let held = chain.held_stall.lock().unwrap().clone();
            if let Some(held) = held {
                held.send(()).unwrap();
                return std::future::pending().await;
            }
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }
        if poisoned || stalled {
            return axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        let delay = chain.delay_ms.load(Ordering::SeqCst);
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        if requests.iter().any(|r| r["method"] == "eth_getLogs") {
            let meanwhile = chain.meanwhile.lock().unwrap().take();
            if let Some((pool, statements)) = meanwhile {
                for statement in statements {
                    sqlx::query(sqlx::AssertSqlSafe(statement))
                        .execute(&pool)
                        .await
                        .unwrap();
                }
            }
        }
        let mut answers: Vec<Value> = requests.iter().map(|r| answer(&chain, r)).collect();
        let answered = chain.batch_answers.load(Ordering::SeqCst);
        if body.is_array() && answered > 0 {
            answers.truncate(answered);
        }
        Json(if body.is_array() {
            Value::Array(answers)
        } else {
            answers.into_iter().next().unwrap()
        })
        .into_response()
    }
    let chain = Arc::new(CurationChain {
        txs,
        logs,
        ..Default::default()
    });
    let app = axum::Router::new()
        .route("/{*endpoint}", post(handle))
        .with_state(chain.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    // A path of its own: what this process learns about an endpoint
    // (it refuses arrays) never reaches another test's on a reused port.
    static ENDPOINTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let url = format!(
        "http://{}/endpoint-{}",
        listener.local_addr().unwrap(),
        ENDPOINTS.fetch_add(1, Ordering::SeqCst)
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, chain)
}

/// The logs a chain holds for curation `rows`: one per `SetApproved` or
/// `RescueItem`, each transaction first in its block.
fn logs_of(rows: &[CollectionEvent]) -> Vec<Value> {
    rows.iter()
        .filter_map(|r| {
            Some(json!({
                "blockNumber": format!("0x{:x}", r.block_number),
                "logIndex": format!("0x{:x}", r.log_index),
                "address": r.contract_address,
                "topics": [tx_kind_topic(r.kind)?],
                "data": "0x",
                "transactionHash": r.tx_hash.clone()?,
                "transactionIndex": "0x0",
            }))
        })
        .collect()
}

async fn latest_at(
    pool: &PgPool,
    collection: &str,
    through: i64,
) -> Option<Option<curations::Curation>> {
    bind_collections_cursor(pool, 137).await;
    let mut conn = pool.acquire().await.unwrap();
    let mut by = curations::latest_curations(&mut conn, 137, &[collection.to_string()], through)
        .await
        .unwrap();
    match by.remove(collection).unwrap() {
        curations::Newest::Unknown => None,
        curations::Newest::Uncurated => Some(None),
        curations::Newest::Curated(c) => Some(Some(c)),
    }
}

/// Time passes: every deferred read is due.
async fn retry_now(pool: &PgPool) {
    sqlx::query("UPDATE shop.collection_event_tx SET retry_after = NULL")
        .execute(pool)
        .await
        .unwrap();
}

/// The subgraph's curation `id` as the read answers it.
fn subgraph_curation(fixture: &Value, id_suffix: &str) -> curations::Curation {
    let c = fixture["curations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"].as_str().unwrap().ends_with(id_suffix))
        .unwrap_or_else(|| panic!("no subgraph curation {id_suffix}"));
    curations::Curation {
        id: c["id"].as_str().unwrap().to_string(),
        collection: c["collection"].as_str().unwrap().to_string(),
        curator: c["curator"].as_str().unwrap().to_string(),
        is_approved: c["isApproved"].as_bool().unwrap(),
        timestamp: c["timestamp"].as_str().unwrap().parse().unwrap(),
    }
}

fn fixture_hash(fixture: &Value, prefix: &str) -> String {
    fixture["transactions"]
        .as_object()
        .unwrap()
        .keys()
        .find(|h| h.starts_with(prefix))
        .unwrap()
        .clone()
}

/// On the real logs and transactions, the newest curation of `CREATED`
/// is the subgraph's at every height: two rescues of new content in one
/// transaction (the subgraph's id order picks log 9 over log 10), a
/// `SetApproved` past the rescue start that is no curation, then a later
/// rescue. Until the gate reads the transactions, nothing is answered.
/// `OLDER`'s rescue needs its `AddItem`, which these logs do not hold, so
/// it is no curation here. Every transaction is read by its position:
/// the endpoint answers no hash lookup.
#[tokio::test]
async fn the_newest_curation_is_the_subgraphs_on_real_polygon_logs() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        None,
        "unresolved"
    );

    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let resolved = resolve_curators(&pool, &Rpc::at(&http, &url))
        .await
        .unwrap();
    assert_eq!(resolved, 5, "every curation kind's transaction");
    let placed: Vec<(String, i32)> = sqlx::query_as(
        "SELECT DISTINCT tx_hash, tx_index FROM shop.collection_event_tx ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let mut expected: Vec<(String, i32)> = fixture["transactions"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(hash, tx)| {
            (
                hash.clone(),
                i32::try_from(tx["transactionIndex"].as_i64().unwrap()).unwrap(),
            )
        })
        .collect();
    expected.sort();
    assert_eq!(placed, expected, "each read by its position in the block");

    for (through, newest) in [
        (97_732_791, None),
        (97_732_792, Some("-9")),
        (97_732_808, Some("-9")),
        (97_895_000, Some("-8")),
    ] {
        assert_eq!(
            latest_at(&pool, CREATED, through).await,
            Some(newest.map(|suffix| subgraph_curation(&fixture, suffix))),
            "through {through}"
        );
    }
    assert_eq!(latest_at(&pool, OLDER, 97_895_000).await, Some(None));
}

/// An event stored before the table, or kept when a walk met it again,
/// has no row: nothing reads the chain for it, and its collection's
/// curations stay unknown. A rebuild walks it again, with its own log's
/// hash, and the gate then resolves it.
#[tokio::test]
async fn an_event_stored_before_the_table_waits_for_a_rebuild() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let rows = curation_rows(&fixture);
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &rows)
        .await
        .unwrap();
    sqlx::query("DELETE FROM shop.collection_event_tx")
        .execute(&mut *conn)
        .await
        .unwrap();
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        None,
        "an event without a row holds the read"
    );
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 0);
    assert!(chain.asked.lock().unwrap().is_empty(), "nothing read");

    // A walk that meets the stored events again keeps them, and its
    // logs give them no row: they are another write's.
    assert_eq!(
        insert_events(&mut conn, ChainNet::Matic, &rows)
            .await
            .unwrap(),
        0
    );
    assert!(tx_rows(&pool).await.is_empty());

    // A rebuild: the walk rewinds past them and walks them again.
    CollectionsIndex::default()
        .rewind(&mut conn, 97_000_000)
        .await
        .unwrap();
    insert_events(&mut conn, ChainNet::Matic, &rows)
        .await
        .unwrap();
    drop(conn);
    assert_eq!(tx_rows(&pool).await.len(), 5);
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 5);
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
}

/// What a process that walks the Polygon collections logs of its curations as
/// it starts, through the jobs it registers.
async fn startup_lines(pool: &PgPool) -> String {
    use crate::jobs::{JobState, Jobs};
    let logs = super::super::tests::support::Logs::capture();
    let jobs = Jobs::new().with_fleet_jobs(false);
    super::super::chain_jobs::spawn_jobs(&walking(pool, true), &jobs, None);
    tokio::time::timeout(Duration::from_secs(20), async {
        while !jobs
            .report()
            .iter()
            .any(|j| j.name == "curation-rebuild-check" && j.state == JobState::Finished)
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    let text = logs.take();
    let lines: Vec<&str> = text.lines().filter(|l| l.contains("curations")).collect();
    lines.join("\n")
}

/// A node on Polygon mainnet with the collections index on or off.
fn walking(pool: &PgPool, collections: bool) -> Arc<super::super::MarketplaceState> {
    use super::super::chain_walk::IndexSettings;
    use super::super::listings::RpcEndpoints;
    use super::super::{MarketSettings, MarketplaceState, Settings};
    let market = MarketSettings {
        trade_rpc_urls: RpcEndpoints::from_env(Some("137=https://rpc.example/")),
        ..MarketSettings::default()
    }
    .with_indexes(IndexSettings {
        collections_enabled: collections,
        ..IndexSettings::default()
    });
    Arc::new(MarketplaceState::new(
        pool.clone(),
        crate::http::Outbound::for_tests(),
        Settings::for_tests().with_market(market),
    ))
}

/// A process that walks the Polygon collections logs one error as it starts
/// while events are left that only a rebuild settles, and names the rebuild:
/// one without its transaction, or one resolved with no curator before the
/// strict rule. An unresolved event is the gate's, so it gives no line. The
/// events counted are the walked chain's.
#[tokio::test]
async fn a_start_names_the_rebuild_while_only_it_settles_an_event() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let run = async |sql: &'static str| {
        sqlx::raw_sql(sql).execute(&pool).await.unwrap();
    };
    assert_eq!(startup_lines(&pool).await, "", "no cursor");
    without_transactions(&pool, &curation_fixture()).await;
    run("DELETE FROM shop.collection_event; \
         UPDATE shop.chain_cursor SET last_block = 97895000")
    .await;
    assert_eq!(startup_lines(&pool).await, "", "no event");
    insert_events(
        &mut pool.acquire().await.unwrap(),
        ChainNet::Matic,
        &curation_rows(&curation_fixture()),
    )
    .await
    .unwrap();
    assert_eq!(startup_lines(&pool).await, "", "unresolved only");

    let owed = |lines: &str, counts: &str| {
        assert_eq!(lines.lines().count(), 1, "{lines}");
        for part in ["ERROR", counts, "rebuilds the `collections` index"] {
            assert!(lines.contains(part), "no {part}: {lines}");
        }
    };
    run(
        "UPDATE shop.collection_event_tx SET resolved = true, tx_index = 0, strict = false \
         WHERE (block_number, log_index) = (97780435, 8)",
    )
    .await;
    owed(&startup_lines(&pool).await, "rowless=0 unchecked=1");
    run("DELETE FROM shop.collection_event_tx \
         WHERE (block_number, log_index) = (97780435, 8)")
    .await;
    owed(&startup_lines(&pool).await, "rowless=1 unchecked=0");

    run("DELETE FROM shop.collection_event; \
         INSERT INTO shop.collection_event \
             (network, block_number, log_index, block_time, kind, contract_address, flag) \
         VALUES ('matic', 10000000, 0, 1, 'set_approved', \
                 '0x00000000000000000000000000000000000000c0', true)")
    .await;
    owed(&startup_lines(&pool).await, "rowless=1 unchecked=0");
    run("UPDATE shop.chain_cursor SET chain_id = 80002").await;
    assert_eq!(startup_lines(&pool).await, "", "no curation on Amoy");

    let jobs = crate::jobs::Jobs::new().with_fleet_jobs(false);
    super::super::chain_jobs::spawn_jobs(&walking(&pool, false), &jobs, None);
    assert!(
        jobs.report()
            .iter()
            .all(|j| j.name != "curation-rebuild-check")
    );
}

/// Another branch's log at an event's position, with the same payload
/// but another block, transaction and committee sender, is not the
/// event's: a hashless event takes no transaction from it (it has no
/// row), and an event walked with its hash keeps waiting for its own.
/// Either way only that collection's read waits.
#[tokio::test]
async fn another_branchs_log_at_the_position_is_not_taken() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut logs = curation_logs_of(&fixture);
    let mut txs = fixture["transactions"].clone();
    let foreign = format!("0x{:064x}", 12_345);
    for l in &mut logs {
        if hex_field(l, "blockNumber") == Some(97_780_435) && hex_field(l, "logIndex") == Some(8) {
            l["blockHash"] = json!(format!("0x{:064x}", 88_888));
            l["transactionHash"] = json!(foreign);
        }
    }
    txs[&foreign] = json!({
        "from": format!("0x{:040x}", 67_890),
        "input": format!("0x81c9308e{}", "00".repeat(32)),
    });
    let (url, _) = curation_rpc(txs, logs).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);

    let hashless: Vec<CollectionEvent> = curation_rows(&fixture)
        .into_iter()
        .map(|r| CollectionEvent { tx_hash: None, ..r })
        .collect();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &hashless)
        .await
        .unwrap();
    assert!(tx_rows(&pool).await.is_empty(), "no hash, no row");
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 0);
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);

    CollectionsIndex::default()
        .rewind(&mut conn, 97_000_000)
        .await
        .unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 4);
    let left: Vec<(i64, bool, i32)> = tx_rows(&pool)
        .await
        .into_iter()
        .filter(|r| !r.3)
        .map(|(b, _, _, r, a)| (b, r, a))
        .collect();
    assert_eq!(left, [(97_780_435, false, 1)]);
    assert_eq!(
        latest_at(&pool, CREATED, 97_780_000).await,
        Some(Some(subgraph_curation(&fixture, "-9")))
    );
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
    assert_eq!(latest_at(&pool, OLDER, 97_895_000).await, Some(None));
}

/// A row written again between the gate's read and its save (its event
/// removed and walked anew, with the same fields and hash) is another
/// row: that save leaves it as it was, undeferred, and the next attempt
/// reads it.
#[tokio::test]
async fn a_row_written_again_during_the_read_is_read_again() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    *chain.meanwhile.lock().unwrap() = Some((
        pool.clone(),
        vec![
            "CREATE TABLE replaced AS SELECT * FROM shop.collection_event WHERE block_number = 97163148".into(),
            "CREATE TABLE replaced_tx AS SELECT * FROM shop.collection_event_tx WHERE block_number = 97163148".into(),
            "DELETE FROM shop.collection_event WHERE block_number = 97163148".into(),
            "INSERT INTO shop.collection_event SELECT * FROM replaced".into(),
            "INSERT INTO shop.collection_event_tx SELECT * FROM replaced_tx".into(),
        ],
    ));
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 4);
    let left: Vec<(i64, i32)> = tx_rows(&pool)
        .await
        .into_iter()
        .filter(|r| !r.3)
        .map(|(b, _, _, _, a)| (b, a))
        .collect();
    assert_eq!(
        left,
        [(97_163_148, 0)],
        "the row read is gone; the new one is left as it was"
    );
    retry_now(&pool).await;
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 1);
}

/// At the gate's own page and chunk sizes, a block whose `eth_getLogs`
/// keeps failing the whole HTTP request leaves only its own event
/// unread: the events read with it in the same chunk resolve, and the
/// other collection's read is answered.
#[tokio::test]
async fn a_failing_block_leaves_its_chunk_mates_readable() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.poison.lock().unwrap().insert(97_163_148);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let mut passes = Vec::new();
    for _ in 0..3 {
        passes.push(resolve_curators(&pool, &rpc).await.unwrap());
    }
    assert_eq!(passes, [4, 0, 0], "the failed one waits for its retry");
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
    let left: Vec<(i64, i32)> = tx_rows(&pool)
        .await
        .into_iter()
        .filter(|r| !r.3)
        .map(|(b, _, _, _, a)| (b, a))
        .collect();
    assert_eq!(left, [(97_163_148, 1)]);
    retry_now(&pool).await;
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 0);
    chain.poison.lock().unwrap().clear();
    retry_now(&pool).await;
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 1);
}

/// A chunk whose save fails is deferred like an unread one, and the
/// attempt goes on instead of failing; once the save can be made, the
/// events resolve.
#[tokio::test]
async fn a_failed_save_defers_its_chunk() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    // Install the failure before the attempt. DDL inside the RPC
    // handler competes with the save for connections and its deadline.
    // A sequence records a save attempt even when the constraint rolls it back.
    sqlx::raw_sql(
        "CREATE SEQUENCE shop.save_attempt;
             ALTER TABLE shop.collection_event_tx ADD CONSTRAINT refuse
             CHECK (NOT resolved OR nextval('shop.save_attempt') < 0) NOT VALID",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 0);
    assert!(!chain.tx_asked.lock().unwrap().is_empty());
    let attempted: bool = sqlx::query_scalar("SELECT is_called FROM shop.save_attempt")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(attempted, "the resolved rows reached the failing save");
    let deferred = tx_rows(&pool).await;
    assert_eq!(deferred.len(), 5);
    assert!(
        deferred.iter().all(|r| !r.3 && r.4 == 1),
        "deferred: {deferred:?}"
    );
    sqlx::query("ALTER TABLE shop.collection_event_tx DROP CONSTRAINT refuse")
        .execute(&pool)
        .await
        .unwrap();
    retry_now(&pool).await;
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 5);
}

/// A position answered with another transaction's hash (a block
/// reorganised past it, or a wrong position) is not taken.
#[tokio::test]
async fn a_position_answered_with_another_hash_is_not_taken() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let hash = fixture_hash(&fixture, "0x3c860d157e");
    chain
        .impostors
        .lock()
        .unwrap()
        .insert(hash.clone(), format!("0x{:064x}", 7));
    let http = crate::http::Outbound::for_tests();
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        4
    );
    let left: Vec<(Option<String>, i32)> = tx_rows(&pool)
        .await
        .into_iter()
        .filter(|r| !r.3)
        .map(|(_, _, h, _, a)| (h, a))
        .collect();
    assert_eq!(left, [(Some(hash), 1)]);
}

/// Transactions the endpoint cannot answer, whose block's logs it fails,
/// or whose whole request fails (a transport error), go behind the
/// others instead of holding them, wait before their next read, and keep
/// only their own collection's curations unknown, even in a read that
/// asks for several. A rescue that is no curation (`OLDER`'s, without
/// its `AddItem`) never holds a read, nor does a `SetApproved` past the
/// start.
#[tokio::test]
async fn an_unreadable_transaction_goes_behind_the_others() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let mut txs = fixture["transactions"].clone();
    txs.as_object_mut()
        .unwrap()
        .retain(|hash, _| !hash.starts_with("0x08a1d330"));
    let (url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    chain.failing.lock().unwrap().insert(97_780_435);
    chain.poison.lock().unwrap().insert(97_732_808);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let long = std::time::Duration::from_secs(60);
    let mut passes = Vec::new();
    for _ in 0..5 {
        passes.push(
            resolve_curators_within(&pool, &rpc, 1, 10, long)
                .await
                .unwrap(),
        );
    }
    assert_eq!(
        passes,
        [0, 2, 0, 0, 0],
        "the oldest fails, the rest still go, and the failed ones wait"
    );
    let tried = || async {
        tx_rows(&pool)
            .await
            .into_iter()
            .map(|(b, _, _, r, a)| (b, r, a))
            .collect::<Vec<(i64, bool, i32)>>()
    };
    assert_eq!(
        tried().await,
        [
            (97_163_148, false, 1),
            (97_732_792, true, 0),
            (97_732_792, true, 0),
            (97_732_808, false, 1),
            (97_780_435, false, 1),
        ]
    );
    // Once their retries are due, the failures take turns.
    retry_now(&pool).await;
    assert_eq!(
        resolve_curators_within(&pool, &rpc, 1, 10, long)
            .await
            .unwrap(),
        0
    );
    assert_eq!(tried().await[0], (97_163_148, false, 2));
    assert_eq!(
        latest_at(&pool, CREATED, 97_780_000).await,
        Some(Some(subgraph_curation(&fixture, "-9")))
    );
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
    assert_eq!(latest_at(&pool, OLDER, 97_895_000).await, Some(None));
    // Asked together, each collection is answered on its own.
    let mut conn = pool.acquire().await.unwrap();
    let both = curations::latest_curations(
        &mut conn,
        137,
        &[CREATED.to_string(), OLDER.to_string()],
        97_895_000,
    )
    .await
    .unwrap();
    drop(conn);
    assert_eq!(both[CREATED], curations::Newest::Unknown);
    assert_eq!(both[OLDER], curations::Newest::Uncurated);
    chain.failing.lock().unwrap().clear();
    chain.poison.lock().unwrap().clear();
    retry_now(&pool).await;
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 2);
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
}

/// On a slow endpoint without batches, an attempt starts no chunk past
/// its budget and keeps what it read; the next attempts go on from
/// there.
#[tokio::test]
async fn a_slow_endpoint_resolves_within_the_budget_over_several_attempts() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let c = "0x00000000000000000000000000000000000000c1";
    let rows: Vec<CollectionEvent> = (1..=12u8)
        .map(|n| CollectionEvent {
            block_number: 1_000 + i64::from(n),
            log_index: 0,
            block_time: 1_000 + i64::from(n),
            kind: KIND_SET_APPROVED,
            contract_address: c.into(),
            flag: Some(true),
            tx_hash: Some(format!("0x{n:064x}")),
            ..Default::default()
        })
        .collect();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &rows)
        .await
        .unwrap();
    drop(conn);
    let committee = format!("0x81c9308e{}", "00".repeat(32));
    let mut txs = serde_json::Map::new();
    for r in &rows {
        txs.insert(
            r.tx_hash.clone().unwrap(),
            json!({ "from": format!("0x{:040x}", 0xc0), "input": committee }),
        );
    }
    let (url, chain) = curation_rpc(Value::Object(txs), logs_of(&rows)).await;
    chain
        .batchless
        .store(true, std::sync::atomic::Ordering::SeqCst);
    chain
        .delay_ms
        .store(200, std::sync::atomic::Ordering::SeqCst);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    // Two events a chunk: two logs and two transactions, one request
    // each, 800 ms at least. The reads stop at 2.7 s, so the six chunks'
    // 4.8 s of reads never fit one attempt (nor the bound on its time
    // below), while the first chunk leaves about 1.9 s for the
    // selection, the saves and a slow runner; each request may wait 1 s,
    // and a chunk the deadline cuts has 300 ms to save. A chunk cut short
    // then waits for its retry (made due between attempts here).
    let budget = std::time::Duration::from_secs(3);
    let mut passes = Vec::new();
    while passes.iter().sum::<usize>() < 12 && passes.len() < 12 {
        let started = std::time::Instant::now();
        passes.push(
            resolve_curators_within(&pool, &rpc, 200, 2, budget)
                .await
                .unwrap(),
        );
        // The resolver stops its reads at the deadline itself; this bound
        // only catches work that overruns it afterwards, such as a save.
        assert!(
            started.elapsed() < budget + budget / 2,
            "an attempt took {:?}",
            started.elapsed()
        );
        retry_now(&pool).await;
    }
    assert_eq!(passes.iter().sum::<usize>(), 12, "{passes:?}");
    assert!((2..12).contains(&passes[0]), "{passes:?}");
}

/// Advance only when the mock has received an RPC that will never reply.
async fn resolve_with_held_requests(pool: &PgPool, rpc: &Rpc<'_>, chain: &CurationChain) -> usize {
    use tokio::time::{Duration, Instant};

    let (held, mut requests) = tokio::sync::mpsc::unbounded_channel();
    *chain.held_stall.lock().unwrap() = Some(held);
    let budget = CURATION_BUDGET;
    let tick = Duration::from_millis(1);
    let (resolved, elapsed) = held_clock(
        &mut requests,
        |paused, ()| {
            // Leave the last tenth of the gate for saving the observed
            // outcomes. The gate runs from the paused instant, as the
            // resolver's deadline does: an end taken off the running
            // clock before the pause falls short of the resolver's by
            // however long the runner took to pause it, and a held
            // request waiting for the resolver's end is never released.
            let reads_end = paused + budget - budget / 10 + tick;
            let step = (budget / 3 + tick).min(reads_end.saturating_duration_since(Instant::now()));
            assert!(!step.is_zero(), "another RPC started after the read budget");
            step
        },
        resolve_curators_within(pool, rpc, TXS_PER_GATE, TXS_PER_CHUNK, budget),
    )
    .await;
    assert!(
        elapsed > Duration::ZERO && elapsed <= budget,
        "held the gate for {elapsed:?}"
    );
    resolved.unwrap()
}

/// An endpoint that stalls (each answer longer than the whole budget)
/// holds the gate for the budget only: the reads that timed out are
/// deferred, the others are left as they were, and nothing resolves.
#[tokio::test]
async fn a_stalling_endpoint_holds_the_gate_for_the_budget_only() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let events = curation_rows(&fixture);
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &events)
        .await
        .unwrap();
    drop(conn);
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.stalled.lock().unwrap().extend(
        events
            .iter()
            .map(|event| u64::try_from(event.block_number).unwrap()),
    );
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    assert_eq!(resolve_with_held_requests(&pool, &rpc, &chain).await, 0);
    let rows = tx_rows(&pool).await;
    assert!(
        rows.iter().all(|r| !r.3 && r.4 <= 1)
            && rows.iter().any(|r| r.4 == 1)
            && rows.iter().any(|r| r.4 == 0),
        "the stalled reads deferred, nothing resolved: {rows:?}"
    );
}

/// A read names the chain the collections index walks on `matic`: any
/// other, or none, is refused rather than read with another chain's
/// rescue start. A collection is matched whatever its case, and
/// answered under the caller's spelling.
#[tokio::test]
async fn a_read_checks_its_chain_and_takes_any_case() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    let asked = [CREATED.to_string()];
    match curations::latest_curations(&mut conn, 137, &asked, 97_895_000).await {
        Err(curations::CurationsError::Chain {
            asked: 137,
            walked: None,
        }) => {}
        other => panic!("no cursor: {other:?}"),
    }
    bind_collections_cursor(&pool, 80_002).await;
    match curations::latest_curations(&mut conn, 137, &asked, 97_895_000).await {
        Err(curations::CurationsError::Chain {
            asked: 137,
            walked: Some(80_002),
        }) => {}
        other => panic!("another chain: {other:?}"),
    }
    bind_collections_cursor(&pool, 137).await;
    drop(conn);
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        5
    );
    let checksummed = "0x5F255679f7192BAe8440746311757C4a5F752107".to_string();
    assert_eq!(checksummed.to_ascii_lowercase(), CREATED);
    let mut conn = pool.acquire().await.unwrap();
    let read = curations::latest_curations(
        &mut conn,
        137,
        &[checksummed.clone(), CREATED.to_string()],
        97_895_000,
    )
    .await
    .unwrap();
    let newest = curations::Newest::Curated(subgraph_curation(&fixture, "-8"));
    assert_eq!(read[&checksummed], newest);
    assert_eq!(read[CREATED], newest);
}

/// At the gate's page and chunk sizes, a block whose `eth_getLogs`
/// stalls past its request cap fails only its own
/// event: the events read with it in the same chunk resolve within the
/// budget, so the other collection's read is answered.
#[tokio::test]
async fn a_stalled_block_does_not_withhold_its_chunk_mates() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.stalled.lock().unwrap().insert(97_163_148);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let mut passes = Vec::new();
    for _ in 0..3 {
        passes.push(resolve_with_held_requests(&pool, &rpc, &chain).await);
        retry_now(&pool).await;
    }
    assert_eq!(passes, [4, 0, 0]);
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
    let left: Vec<(i64, i32)> = tx_rows(&pool)
        .await
        .into_iter()
        .filter(|r| !r.3)
        .map(|(b, _, _, _, a)| (b, a))
        .collect();
    assert_eq!(left, [(97_163_148, 3)]);
}

/// On a healthy endpoint without batches, a chunk whose reads take
/// longer than the budget saves what it read before the deadline and
/// keeps each transaction's position it found, so every attempt makes
/// progress.
#[tokio::test]
async fn a_slow_healthy_endpoint_makes_progress_within_the_budget() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain
        .batchless
        .store(true, std::sync::atomic::Ordering::SeqCst);
    chain
        .delay_ms
        .store(600, std::sync::atomic::Ordering::SeqCst);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    // Four blocks' logs and four transactions, one 600 ms request each,
    // 4.8 s, take longer than the reads' 4.14 s window (the
    // budget's last tenth is kept for the save), so the first attempt is
    // always cut short; its logs and first transaction leave about 1.1 s
    // of that window for the selection and a slow runner. Each request
    // may wait a third of the budget, about 1.5 s, so a slow answer is
    // not a failed one.
    let budget = std::time::Duration::from_millis(4_600);
    let mut passes = Vec::new();
    while passes.iter().sum::<usize>() < 5 && passes.len() < 4 {
        passes.push(
            resolve_curators_within(&pool, &rpc, TXS_PER_GATE, TXS_PER_CHUNK, budget)
                .await
                .unwrap(),
        );
        retry_now(&pool).await;
    }
    assert_eq!(passes.iter().sum::<usize>(), 5, "{passes:?}");
    assert!(passes[0] > 0 && passes.len() > 1, "{passes:?}");
    let mut asked = chain.asked.lock().unwrap().clone();
    asked.sort_unstable();
    asked.dedup();
    assert_eq!(
        chain.asked.lock().unwrap().len(),
        asked.len(),
        "a found position is kept: each block's logs read once"
    );
    assert!(
        tx_rows(&pool).await.iter().all(|r| r.4 == 0),
        "a read the deadline cut short defers nothing"
    );
}

/// Two `SetApproved` events in block 100 (CREATED's at log 8, hash 11;
/// OLDER's at log 7, hash 22), whose transactions an endpoint first
/// placed wrong: CREATED's at index 0. An attempt against an endpoint
/// that knows neither transaction keeps that index on CREATED's row.
/// Then the endpoint recovers: CREATED's transaction at index 1, OLDER's
/// at 0, each a committee call by its collection. With `second`, OLDER's
/// event is walked too; with `vacated`, the chain holds no transaction at
/// index 0 at all.
async fn misplaced_position(second: bool, vacated: bool) -> Option<(PgPool, String)> {
    let pool = crate::db::scratch::isolated_pool(2).await?;
    let rows =
        [(8, CREATED, 11u64), (7, OLDER, 22u64)].map(|(log, collection, hash)| CollectionEvent {
            block_number: 100,
            log_index: log,
            block_time: 100,
            kind: KIND_SET_APPROVED,
            contract_address: collection.into(),
            flag: Some(true),
            tx_hash: Some(format!("0x{hash:064x}")),
            ..Default::default()
        });
    let http = crate::http::Outbound::for_tests();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &rows[..1])
        .await
        .unwrap();
    drop(conn);
    let (unknowing, _) = curation_rpc(json!({}), logs_of(&rows[..1])).await;
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &unknowing))
            .await
            .unwrap(),
        0
    );
    let kept: Option<i32> =
        sqlx::query_scalar("SELECT tx_index FROM shop.collection_event_tx WHERE log_index = 8")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(kept, Some(0), "the index found, kept");
    if second {
        let mut conn = pool.acquire().await.unwrap();
        insert_events(&mut conn, ChainNet::Matic, &rows[1..])
            .await
            .unwrap();
    }
    let mut logs = logs_of(if vacated { &rows[..1] } else { &rows[..] });
    logs[0]["transactionIndex"] = json!("0x1");
    let mut txs = json!({});
    for row in &rows {
        txs[row.tx_hash.as_deref().unwrap()] = json!({
            "from": row.contract_address,
            "input": format!("0x81c9308e{}", "00".repeat(96)),
        });
    }
    retry_now(&pool).await;
    Some((pool, curation_rpc(txs, logs).await.0))
}

/// A kept index that now gives another transaction, or none, is
/// forgotten, and the next attempt finds the event in the logs again and
/// resolves it.
#[tokio::test]
async fn a_kept_position_that_moved_is_found_again() {
    for vacated in [false, true] {
        let Some((pool, url)) = misplaced_position(false, vacated).await else {
            return;
        };
        assert_found_again(&pool, &url).await;
    }
}

async fn assert_found_again(pool: &PgPool, url: &str) {
    let pool = pool.clone();
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, url);
    let mut passes = Vec::new();
    for _ in 0..3 {
        passes.push(resolve_curators(&pool, &rpc).await.unwrap());
        retry_now(&pool).await;
    }
    assert_eq!(passes, [0, 1, 0]);
    assert_eq!(
        latest_at(&pool, CREATED, 100)
            .await
            .flatten()
            .map(|c| c.curator),
        Some(CREATED.to_string())
    );
}

/// Events at one position share its read, but each takes it only for its
/// own transaction: OLDER's resolves, and CREATED's, whose kept index now
/// gives OLDER's transaction, never takes OLDER's curator.
#[tokio::test]
async fn events_at_one_position_each_take_only_their_own_transaction() {
    let Some((pool, url)) = misplaced_position(true, false).await else {
        return;
    };
    let http = crate::http::Outbound::for_tests();
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        1
    );
    assert_eq!(latest_at(&pool, CREATED, 100).await, None);
    assert_eq!(
        latest_at(&pool, OLDER, 100)
            .await
            .flatten()
            .map(|c| c.curator),
        Some(OLDER.to_string())
    );
    retry_now(&pool).await;
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        latest_at(&pool, CREATED, 100)
            .await
            .flatten()
            .map(|c| c.curator),
        Some(CREATED.to_string())
    );
}

/// The real fixture's events with no stored transactions, and the
/// collections cursor bound.
async fn without_transactions(pool: &PgPool, fixture: &Value) {
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(fixture))
        .await
        .unwrap();
    drop(conn);
    sqlx::query("DELETE FROM shop.collection_event_tx")
        .execute(pool)
        .await
        .unwrap();
    bind_collections_cursor(pool, 137).await;
}

/// A rewind's mark on the collections walk: its epoch raised.
const RAISE_EPOCH: &str = "INSERT INTO shop.collection_walk (network, epoch) VALUES ('matic', 1) \
         ON CONFLICT (network) DO UPDATE SET epoch = shop.collection_walk.epoch + 1";

/// A kept index survives a failed transaction read (only another
/// transaction, or none, forgets it); an answer carrying
/// `"error": null` is no error; and a row written again while its failed
/// read was in flight takes no deferral for it.
#[tokio::test]
async fn a_failed_read_keeps_the_index_and_defers_only_its_own_row() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let mut txs = fixture["transactions"].clone();
    txs.as_object_mut()
        .unwrap()
        .retain(|hash, _| !hash.starts_with("0x08a1d330"));
    let (url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    chain
        .null_error
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    assert_eq!(
        resolve_curators(&pool, &rpc).await.unwrap(),
        4,
        "null errors read"
    );
    let kept = || async {
        sqlx::query_scalar::<_, Option<i32>>(
            "SELECT tx_index FROM shop.collection_event_tx WHERE block_number = 97163148",
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    assert_eq!(kept().await, Some(33), "found in the logs, kept");
    chain.tx_errors.lock().unwrap().insert(97_163_148);
    retry_now(&pool).await;
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 0);
    assert_eq!(kept().await, Some(33), "a failed read keeps it");
    // A row written again while its failed read is in flight (an
    // `eth_getLogs` is needed to run the statement, so its index is
    // forgotten first).
    sqlx::query("UPDATE shop.collection_event_tx SET tx_index = NULL, attempts = 5 WHERE block_number = 97163148")
        .execute(&pool)
        .await
        .unwrap();
    retry_now(&pool).await;
    *chain.meanwhile.lock().unwrap() = Some((
        pool.clone(),
        vec![
            "UPDATE shop.collection_event_tx SET attempts = 0 WHERE block_number = 97163148".into(),
        ],
    ));
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 0);
    let attempts: i32 = sqlx::query_scalar(
        "SELECT attempts FROM shop.collection_event_tx WHERE block_number = 97163148",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(attempts, 0, "the row written meanwhile is not deferred");
}

/// The status is one snapshot, and while the collections walk
/// has no cursor its debt is unknown (null), never zero.
#[tokio::test]
async fn the_status_never_shows_an_unread_debt_as_none() {
    use super::read_status as status;
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    sqlx::query("DELETE FROM shop.collection_event_tx")
        .execute(&pool)
        .await
        .unwrap();
    let unread = status(&pool).await;
    for field in [
        "through",
        "rowless",
        "unresolved",
        "unknownCollections",
        "reasons",
    ] {
        assert_eq!(unread[field], Value::Null, "{field}: {unread}");
    }
    bind_collections_cursor(&pool, 137).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&pool)
        .await
        .unwrap();
    let read = status(&pool).await;
    assert_eq!(
        (
            read["through"].clone(),
            read["rowless"].clone(),
            read["reasons"].clone()
        ),
        (
            json!(97_895_000),
            json!(3),
            json!({ "undecodable": 0, "malformed": 0, "other_tx": 0, "no_tx": 0, "rpc": 0 })
        ),
        "{read}"
    );
}

/// The subgraph's rules around the rescue start, on synthetic events of
/// one collection: a `SetApproved` before it is a curation, approved or
/// rejected; one after it is not. A `RescueItem` at the start block always
/// is; past it, only one that changes the item's content, of an item
/// that exists. A transaction that calls no committee function is no
/// curation. Within one block time, the id decides, byte by byte. Two
/// rescues of an item never added make none: a rescue creates no item.
/// An event that can be no curation never holds the read, row or not,
/// and another collection's unknown curation never holds this one's.
#[tokio::test]
async fn the_rules_follow_the_subgraph_around_the_rescue_start() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let start = curations::rescue_start(137);
    let c = "0x00000000000000000000000000000000000000c0";
    let d = "0x00000000000000000000000000000000000000d0";
    let tx = |n: u8| format!("0x{:064x}", n);
    let ev = |block: i64, log: i32, kind: &'static str, n: u8| CollectionEvent {
        block_number: block,
        log_index: log,
        block_time: block,
        kind,
        contract_address: c.into(),
        tx_hash: Some(tx(n)),
        ..Default::default()
    };
    let item =
        |block: i64, log: i32, kind: &'static str, item: &str, hash: &str, n: u8| CollectionEvent {
            item_id: Some(item.into()),
            content_hash: Some(hash.into()),
            ..ev(block, log, kind, n)
        };
    let approved = |block: i64, log: i32, flag: bool, n: u8| CollectionEvent {
        flag: Some(flag),
        ..ev(block, log, KIND_SET_APPROVED, n)
    };
    let rows = vec![
        item(start - 10, 0, KIND_ADD_ITEM, "0", "a", 1),
        approved(start - 9, 0, true, 2),
        approved(start - 8, 0, false, 3),
        item(start - 7, 0, KIND_RESCUE_ITEM, "0", "b", 4),
        item(start, 0, KIND_RESCUE_ITEM, "0", "b", 5),
        approved(start + 1, 0, true, 6),
        item(start + 2, 0, KIND_RESCUE_ITEM, "0", "b", 7),
        item(start + 3, 0, KIND_RESCUE_ITEM, "0", "c", 8),
        item(start + 4, 0, KIND_RESCUE_ITEM, "1", "x", 9),
        item(start + 5, 0, KIND_RESCUE_ITEM, "0", "d", 10),
        item(start + 6, 9, KIND_RESCUE_ITEM, "0", "e", 11),
        item(start + 6, 10, KIND_RESCUE_ITEM, "0", "f", 11),
        item(start + 7, 0, KIND_RESCUE_ITEM, "2", "x", 12),
        item(start + 8, 0, KIND_RESCUE_ITEM, "2", "y", 13),
        // Another collection's curation, whose transaction no read
        // answers: it stays unknown.
        CollectionEvent {
            contract_address: d.into(),
            ..approved(start - 5, 0, true, 14)
        },
    ];
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &rows)
        .await
        .unwrap();
    drop(conn);
    let committee = format!("0x81c9308e{}", "00".repeat(32));
    let sender = |n: u8| format!("0x{:040x}", u32::from(n) + 0xc000);
    let mut txs = serde_json::Map::new();
    for n in 1..=13u8 {
        let input = if n == 10 {
            "0xa9059cbb".to_string()
        } else {
            committee.clone()
        };
        txs.insert(tx(n), json!({ "from": sender(n), "input": input }));
    }
    let (url, _) = curation_rpc(Value::Object(txs), logs_of(&rows)).await;
    let http = crate::http::Outbound::for_tests();
    resolve_curators(&pool, &Rpc::at(&http, &url))
        .await
        .unwrap();
    let curation = |block: i64, log: i32, n: u8, approved: bool| curations::Curation {
        id: format!("{c}-{}-{log}", tx(n)),
        collection: c.into(),
        curator: sender(n),
        is_approved: approved,
        timestamp: block,
    };
    for (through, newest) in [
        (start - 10, None),
        (start - 9, Some(curation(start - 9, 0, 2, true))),
        (start - 8, Some(curation(start - 8, 0, 3, false))),
        (start - 7, Some(curation(start - 8, 0, 3, false))),
        (start, Some(curation(start, 0, 5, true))),
        (start + 1, Some(curation(start, 0, 5, true))),
        (start + 2, Some(curation(start, 0, 5, true))),
        (start + 3, Some(curation(start + 3, 0, 8, true))),
        (start + 4, Some(curation(start + 3, 0, 8, true))),
        (start + 5, Some(curation(start + 3, 0, 8, true))),
        (start + 6, Some(curation(start + 6, 9, 11, true))),
        (start + 7, Some(curation(start + 6, 9, 11, true))),
        (start + 8, Some(curation(start + 6, 9, 11, true))),
    ] {
        assert_eq!(
            latest_at(&pool, c, through).await,
            Some(newest),
            "through {through}"
        );
    }
    // A post-start `SetApproved` and a pre-start rescue, without rows.
    sqlx::query("DELETE FROM shop.collection_event_tx WHERE block_number = ANY($1)")
        .bind(vec![start + 1, start - 7])
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        latest_at(&pool, c, start + 2).await,
        Some(Some(curation(start, 0, 5, true)))
    );
    // Asked together, each collection is answered on its own.
    let mut conn = pool.acquire().await.unwrap();
    let both = curations::latest_curations(&mut conn, 137, &[c.into(), d.into()], start + 8)
        .await
        .unwrap();
    assert_eq!(
        both[c],
        curations::Newest::Curated(curation(start + 6, 9, 11, true))
    );
    assert_eq!(both[d], curations::Newest::Unknown);
}

/// A rewind locks `collection_event` first and the repair's tables by their
/// foreign keys at its end. The release takes them in the same order: it waits
/// for the rewind and holds nothing the rewind needs.
#[tokio::test]
async fn the_repair_tables_release_waits_for_a_rewind_without_a_deadlock() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    sqlx::raw_sql(include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/services/catalyst/tests/fixtures/schema/curation-repair.sql"
    )))
    .execute(&pool)
    .await
    .unwrap();
    insert_events(
        &mut pool.acquire().await.unwrap(),
        ChainNet::Matic,
        &[CollectionEvent {
            block_number: 1,
            block_time: 1,
            kind: KIND_ADD_ITEM,
            contract_address: CREATED.into(),
            item_id: Some("0".into()),
            content_hash: Some("a".into()),
            ..Default::default()
        }],
    )
    .await
    .unwrap();
    let mut rewind = pool.begin().await.unwrap();
    sqlx::raw_sql("LOCK TABLE shop.collection_event IN ROW EXCLUSIVE MODE")
        .execute(&mut *rewind)
        .await
        .unwrap();
    let release = tokio::spawn({
        let pool = pool.clone();
        async move {
            let sql = include_str!(concat!(
                env!("DCL_ONE_ROOT"),
                "/schemas/releases/curation-repair-retired.sql"
            ))
            .replace("\\set ON_ERROR_STOP on\n", "");
            sqlx::raw_sql(sqlx::AssertSqlSafe(sql)).execute(&pool).await
        }
    });
    while !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() \
         AND wait_event_type = 'Lock')",
    )
    .fetch_one(&pool)
    .await
    .unwrap()
    {
        assert!(!release.is_finished(), "{:?}", release.await);
    }
    sqlx::raw_sql("DELETE FROM shop.collection_event")
        .execute(&mut *rewind)
        .await
        .expect("the rewind");
    rewind.commit().await.unwrap();
    release.await.unwrap().expect("the release");
}

/// The resolver waits for `collection_event` before it locks its own table, in
/// the order of a rewind and of the release.
#[tokio::test]
async fn the_resolver_takes_the_events_before_their_transactions() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    seed_curation_receipt(&pool, 1, false).await;
    let mut release = pool.begin().await.unwrap();
    sqlx::raw_sql("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *release)
        .await
        .unwrap();
    let resolver = tokio::spawn({
        let pool = pool.clone();
        async move {
            let http = crate::http::Outbound::for_tests();
            resolve_curators(&pool, &Rpc::at(&http, "http://127.0.0.1:9/")).await
        }
    });
    while !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() \
         AND wait_event_type = 'Lock')",
    )
    .fetch_one(&pool)
    .await
    .unwrap()
    {
        assert!(!resolver.is_finished(), "the resolver did not wait");
    }
    sqlx::raw_sql(
        "SET LOCAL lock_timeout = '500ms'; \
         LOCK TABLE shop.collection_event_tx IN ACCESS EXCLUSIVE MODE",
    )
    .execute(&mut *release)
    .await
    .expect("the waiting resolver holds no lock on collection_event_tx");
    release.rollback().await.unwrap();
    resolver.abort();
}

/// The release that drops the retired repair's tables, on a database that still
/// has them. It refuses before `schema migrate` recorded the retirement, and
/// exactly while the counts hold an event only a rebuild settles: one without
/// its transaction, or one resolved with no curator before the strict rule. It
/// locks three tables that stay and changes none of their rows. A layout with
/// the repair does not start after it, until that layout's own migration.
#[tokio::test]
async fn the_repair_tables_release_refuses_while_an_event_needs_a_rebuild() {
    use crate::db::{MIGRATIONS_SQL, SCHEMA_SQL, schema_migrate};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    const STEP: &str = "0154_shop_curation_repair_retired";
    const RETIRED: [&str; 10] = [
        "curation_attestation",
        "curation_attestation_staged",
        "curation_attestation_height",
        "curation_attestation_log",
        "curation_attestation_covered",
        "curation_attestation_retry",
        "curation_attestation_absent",
        "curation_disagreement",
        "curation_recheck",
        "curation_status",
    ];
    const RETIRED_INDEXES: [&str; 2] = [
        "collection_event_tx_unchecked_idx",
        "curation_repair_rowless_position_idx",
    ];
    let repair = include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/services/catalyst/tests/fixtures/schema/curation-repair.sql"
    ));
    let release = include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/schemas/releases/curation-repair-retired.sql"
    ))
    .replace("\\set ON_ERROR_STOP on\n", "");
    assert_eq!(release.matches("COMMIT;").count(), 1);
    let rehearsal = release.replace("COMMIT;", "ROLLBACK;");
    let chain = 80_002;
    let start = curations::rescue_start(chain);
    bind_collections_cursor(&pool, chain).await;
    let mut conn = pool.acquire().await.unwrap();
    sqlx::raw_sql(repair).execute(&mut *conn).await.unwrap();
    sqlx::query("DELETE FROM meta.schema_steps WHERE step = $1")
        .bind(STEP)
        .execute(&mut *conn)
        .await
        .unwrap();
    let early = sqlx::raw_sql(sqlx::AssertSqlSafe(release.clone()))
        .execute(&mut *conn)
        .await
        .unwrap_err();
    assert!(early.to_string().contains("schema migrate"), "{early}");
    sqlx::raw_sql("ROLLBACK").execute(&mut *conn).await.unwrap();
    // This binary starts beside the old tables, before the step is recorded.
    crate::db::bootstrap(&pool).await.unwrap();
    let migrated = schema_migrate::migrate(&pool, SCHEMA_SQL, MIGRATIONS_SQL)
        .await
        .unwrap();
    assert_eq!(migrated.steps, [STEP]);
    let ev = |offset: i64, kind: &'static str, hash: Option<&str>| CollectionEvent {
        block_number: start + offset,
        block_time: start + offset,
        kind,
        contract_address: CREATED.into(),
        item_id: hash.map(|_| "0".into()),
        content_hash: hash.map(Into::into),
        flag: hash.is_none().then_some(true),
        tx_hash: Some(format!("0x{:064x}", offset + 100)),
        ..Default::default()
    };
    let rows = [
        ev(-3, KIND_ADD_ITEM, Some("a")),
        ev(-2, KIND_SET_APPROVED, None),
        ev(-1, KIND_RESCUE_ITEM, Some("b")),
        ev(0, KIND_RESCUE_ITEM, Some("b")),
        ev(1, KIND_SET_APPROVED, None),
        ev(2, KIND_RESCUE_ITEM, Some("b")),
        ev(3, KIND_RESCUE_ITEM, Some("c")),
    ];
    insert_events(&mut conn, ChainNet::Matic, &rows)
        .await
        .unwrap();
    let settle = "UPDATE shop.collection_event_tx SET resolved = true, strict = true, tx_index = 0";
    sqlx::raw_sql(settle).execute(&mut *conn).await.unwrap();
    let mut refused = Vec::new();
    for (offset, log) in rows.iter().map(|r| (r.block_number - start, r.log_index)) {
        for change in [
            "DELETE FROM shop.collection_event_tx",
            "UPDATE shop.collection_event_tx SET strict = false",
        ] {
            let mut tx = sqlx::Acquire::begin(&mut *conn).await.unwrap();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "{change} WHERE block_number = $1 AND log_index = $2"
            )))
            .bind(start + offset)
            .bind(log)
            .execute(&mut *tx)
            .await
            .unwrap();
            let counts = curations::repair_counts(&mut tx, chain, start + 100)
                .await
                .unwrap();
            tx.commit().await.unwrap();
            let ran = sqlx::raw_sql(sqlx::AssertSqlSafe(rehearsal.clone()))
                .execute(&mut *conn)
                .await;
            if let Err(error) = &ran {
                assert!(error.to_string().contains("rebuild"), "{error}");
                sqlx::raw_sql("ROLLBACK").execute(&mut *conn).await.unwrap();
                refused.push(offset);
            }
            assert_eq!(
                ran.is_err(),
                counts.rowless + counts.unchecked > 0,
                "{change} at {offset}: {counts:?}"
            );
            sqlx::raw_sql("DELETE FROM shop.collection_event_tx")
                .execute(&mut *conn)
                .await
                .unwrap();
            for row in &rows {
                if curations::TX_KINDS.contains(&row.kind) {
                    sqlx::query(
                        "INSERT INTO shop.collection_event_tx \
                         (network, block_number, log_index, tx_hash, tx_index, resolved, strict) \
                         VALUES ('matic', $1, $2, $3, 0, true, true)",
                    )
                    .bind(row.block_number)
                    .bind(row.log_index)
                    .bind(&row.tx_hash)
                    .execute(&mut *conn)
                    .await
                    .unwrap();
                }
            }
        }
    }
    assert_eq!(refused, [-2, -2, 0, 0, 3, 3]);
    sqlx::raw_sql(
        "INSERT INTO shop.curation_attestation (network) VALUES ('matic'); \
         INSERT INTO shop.curation_attestation_retry \
             SELECT network, block_number, log_index, 1, now() FROM shop.collection_event",
    )
    .execute(&mut *conn)
    .await
    .unwrap();
    let kept = "SELECT (SELECT string_agg(e::text, ';' ORDER BY e) FROM shop.collection_event e) || '/' || \
                (SELECT string_agg(x::text, ';' ORDER BY x) FROM shop.collection_event_tx x)";
    let before: String = sqlx::query_scalar(kept)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(release.replace("COMMIT;", "")))
        .execute(&mut *conn)
        .await
        .unwrap();
    let locked: Vec<String> = sqlx::query_scalar(
        "SELECT c.oid::regclass::text FROM pg_locks l JOIN pg_class c ON c.oid = l.relation \
         WHERE l.pid = pg_backend_pid() AND l.mode = 'AccessExclusiveLock' AND c.relkind = 'r' \
         ORDER BY 1",
    )
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    assert_eq!(
        locked,
        [
            "shop.collection_event",
            "shop.collection_event_tx",
            "shop.curation_repair_debt"
        ]
    );
    sqlx::raw_sql("ROLLBACK").execute(&mut *conn).await.unwrap();
    // The second run finds nothing left to drop.
    for _ in 0..2 {
        sqlx::raw_sql(sqlx::AssertSqlSafe(release.clone()))
            .execute(&mut *conn)
            .await
            .unwrap();
        for relation in RETIRED.into_iter().chain(RETIRED_INDEXES) {
            let left: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
                .bind(format!("shop.{relation}"))
                .fetch_one(&mut *conn)
                .await
                .unwrap();
            assert!(!left, "{relation}");
        }
    }
    let after: String = sqlx::query_scalar(kept)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    assert_eq!(after, before);
    let counts = curations::repair_counts(&mut conn, chain, start + 100)
        .await
        .unwrap();
    assert_eq!(counts, curations::RepairCounts::default());

    // `bootstrap` refuses a layout on these fatal gaps, and only warns of indexes.
    let sorted = |mut names: Vec<String>| {
        names.sort();
        names
    };
    let named = |kind: &str, names: &[&str]| {
        sorted(names.iter().map(|n| format!("{kind} shop.{n}")).collect())
    };
    let current = schema_migrate::gaps(&pool, SCHEMA_SQL).await.unwrap();
    assert!(current.fatal().is_empty() && current.indexes().is_empty());
    let older = format!("{SCHEMA_SQL}\n{repair}");
    let gaps = schema_migrate::gaps(&pool, &older).await.unwrap();
    assert_eq!(sorted(gaps.fatal()), named("relation", &RETIRED));
    assert_eq!(sorted(gaps.indexes()), named("index", &RETIRED_INDEXES));
    let older_steps: String = MIGRATIONS_SQL
        .split_inclusive('\n')
        .scan(false, |retired, line| {
            if line.starts_with("-- ════ step ") {
                *retired = line.contains(STEP);
            }
            Some(if *retired { "" } else { line })
        })
        .collect();
    assert!(!older_steps.contains(STEP) && older_steps.contains("0152_"));
    schema_migrate::migrate(&pool, &older, &older_steps)
        .await
        .unwrap();
    let gaps = schema_migrate::gaps(&pool, &older).await.unwrap();
    assert!(
        gaps.fatal().is_empty() && gaps.indexes().is_empty(),
        "{gaps:?}"
    );
    sqlx::raw_sql(sqlx::AssertSqlSafe(release))
        .execute(&mut *conn)
        .await
        .unwrap();
    let gaps = schema_migrate::gaps(&pool, &older).await.unwrap();
    assert_eq!(sorted(gaps.fatal()), named("relation", &RETIRED));
}

#[tokio::test]
#[ignore = "manual PostgreSQL timing with synthetic history"]
async fn benchmark_curation_status() {
    let pool = crate::db::scratch::isolated_pool(3).await.unwrap();
    bind_collections_cursor(&pool, 137).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block=97895000 WHERE indexer='collections'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,contract_address)
            SELECT 'matic',10000000+n,1,10,'set_approved',md5((n%5000)::text)
            FROM generate_series(1,50000) n").execute(&pool).await.unwrap();
    sqlx::query("ANALYZE shop.collection_event")
        .execute(&pool)
        .await
        .unwrap();
    for mode in ["full replay", "published", "cached"] {
        if mode == "published" {
            publish_debt(&pool).await.unwrap();
        }
        if mode == "cached" {
            status(&pool).await;
        }
        let mut samples = vec![];
        for _ in 0..20 {
            let start = std::time::Instant::now();
            let value = if mode == "cached" {
                status(&pool).await
            } else {
                read_status(&pool).await
            };
            samples.push(start.elapsed());
            assert_eq!(value["rowless"], json!(50000), "{value}");
        }
        samples.sort();
        eprintln!("curation {mode} p50 {:?} p95 {:?}", samples[9], samples[18]);
    }
    benchmark_two_replicas(&pool).await;
}

#[tokio::test]
async fn curation_status_is_shared_and_invalidated_on_rewind() {
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    without_transactions(&pool, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&pool)
        .await
        .unwrap();
    // More cold readers than connections must converge on one snapshot.
    let answers = futures::future::join_all((0..24).map(|_| status(&pool))).await;
    for answer in &answers {
        assert_eq!(answer["computedAt"], answers[0]["computedAt"]);
        assert_eq!(answer["rowless"], json!(3));
    }
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 1 WHERE indexer='collections'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(status(&pool).await["through"], json!(1));
    sqlx::query("UPDATE shop.chain_cursor SET last_block=2 WHERE indexer='collections'")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(RAISE_EPOCH).execute(&pool).await.unwrap();
    assert_eq!(status(&pool).await["through"], json!(2));
    sqlx::query("UPDATE shop.chain_cursor SET last_block=97895000, owner_generation=owner_generation+1 WHERE indexer='collections'").execute(&pool).await.unwrap();
    assert_eq!(status(&pool).await["through"], json!(97895000));
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let started = Instant::now();
    let served = status(&pool).await;
    let took = started.elapsed();
    lock.rollback().await.unwrap();
    assert!(took < Duration::from_millis(500), "{took:?}");
    assert_eq!(
        (
            served["rowless"].clone(),
            served["through"].clone(),
            served["stale"].clone()
        ),
        (json!(3), json!(97_895_000), json!(false)),
        "{served}"
    );
    assert!(served["computedAt"].is_string(), "{served}");
    assert!(
        served["ageSeconds"]
            .as_i64()
            .is_some_and(|age| (0..5).contains(&age)),
        "{served}"
    );
}

/// The refresh, its debt table held five seconds and then the history
/// locked, gives up within its ten seconds.
#[tokio::test]
async fn refresh_uses_one_ten_second_gate_budget() {
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    without_transactions(&pool, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block=97895000 WHERE indexer='collections'")
        .execute(&pool)
        .await
        .unwrap();
    let mut a = pool.begin().await.unwrap();
    let mut b = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.curation_repair_debt IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *a)
        .await
        .unwrap();
    sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *b)
        .await
        .unwrap();
    let start = Instant::now();
    let (_, result) = tokio::join!(
        async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            a.rollback().await.unwrap();
        },
        publish_debt(&pool)
    );
    let elapsed = start.elapsed();
    b.rollback().await.unwrap();
    assert!(result.is_err());
    assert!(
        elapsed < Duration::from_secs(12),
        "refresh held the gate {elapsed:?}"
    );
}

/// Runs only on a cluster that names a synchronous standby
/// (`synchronous_standby_names = audit_standby`, the default commit
/// `local`) which never connects; elsewhere it returns at once. The
/// refresh's commit must not wait for that standby past its deadline.
#[tokio::test]
async fn refresh_commit_shares_the_writes_remaining_budget() {
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    without_transactions(&pool, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block=97895000 WHERE indexer='collections'")
        .execute(&pool)
        .await
        .unwrap();
    let other = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_with(pool.connect_options().as_ref().clone())
        .await
        .unwrap();
    // The private test cluster's default is local. Only this one session waits for an acknowledgement.
    let standby: String = sqlx::query_scalar("SHOW synchronous_standby_names")
        .fetch_one(&pool)
        .await
        .unwrap();
    if standby != "audit_standby" {
        return;
    }
    sqlx::query("SET synchronous_commit='on'")
        .execute(&pool)
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&pool)
        .await
        .unwrap();
    let mut lock = other.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.curation_repair_debt IN SHARE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let start = Instant::now();
    let (_, got) = tokio::join!(
        async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            lock.rollback().await.unwrap();
        },
        publish_debt(&pool)
    );
    eprintln!(
        "refresh returned at {:?}, result {:?}",
        start.elapsed(),
        got
    );
    let waiting: Option<String> =
        sqlx::query_scalar("SELECT wait_event FROM pg_stat_activity WHERE pid=$1")
            .bind(pid)
            .fetch_one(&other)
            .await
            .unwrap();
    let next = tokio::time::timeout(
        Duration::from_millis(1200),
        sqlx::query("SELECT 1").execute(&pool),
    )
    .await;
    assert!(
        matches!(next, Ok(Ok(_))),
        "after the refresh deadline, backend was {waiting:?} and still unavailable: {next:?}"
    );
}

/// Queueing behind another request shares the same two-second deadline.
#[tokio::test]
async fn a_call_waiting_on_a_read_in_flight_answers_by_its_own_deadline() {
    use std::time::{Duration, Instant};
    let Some(first) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    without_transactions(&first, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&first)
        .await
        .unwrap();
    let second = sqlx::postgres::PgPoolOptions::new()
        .max_connections(3)
        .connect_with(first.connect_options().as_ref().clone())
        .await
        .unwrap();
    let mut events = second.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *events)
        .await
        .unwrap();
    let held = first.acquire().await.unwrap();
    let started = Instant::now();
    let early = async {
        let served = status(&first).await;
        (served, started.elapsed())
    };
    let late = async {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let late = tokio::spawn({
            let second = second.clone();
            async move { status(&second).await }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(held);
        late.await.unwrap()
    };
    let ((served, took), late) = tokio::join!(early, late);
    events.rollback().await.unwrap();
    assert_eq!(late["rowless"], Value::Null, "{late}");
    assert_eq!(served["rowless"], Value::Null, "{served}");
    assert!(took < Duration::from_millis(3000), "{took:?}");
}

/// `/v1/indexes` reads this status at most once every thirty
/// seconds (the calls in between get that read), and a read that can't
/// finish within two seconds (here, the events table locked) answers
/// null counts in about that time, not after the pool's timeout.
#[tokio::test]
async fn the_status_is_shared_and_bounded() {
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    without_transactions(&pool, &fixture).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(status(&pool).await["rowless"], json!(3));
    sqlx::query(
        "INSERT INTO shop.collection_event_tx (network, block_number, log_index, tx_hash, tx_index, resolved) \
             VALUES ('matic', 97780435, 8, $1, 3, false)",
    )
    .bind(fixture_hash(&fixture, "0x3c860d157e"))
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        status(&pool).await["rowless"],
        json!(3),
        "read again within the window"
    );
    assert_eq!(read_status(&pool).await["rowless"], json!(2));
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let started = Instant::now();
    let blocked = read_status(&pool).await;
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(blocked["rowless"], Value::Null);
    lock.rollback().await.unwrap();
}

/// [`requests_for`] the real fixture's five events: the logs of four blocks,
/// then their four transactions.
async fn requests_of(configure: impl Fn(&CurationChain)) -> Option<(usize, usize, usize)> {
    requests_for(&curation_rows(&curation_fixture()), configure).await
}

/// The curations `rows` resolve in one attempt, with the arrays and the HTTP
/// requests the fixture's endpoint, set by `configure`, received.
async fn requests_for(
    rows: &[CollectionEvent],
    configure: impl Fn(&CurationChain),
) -> Option<(usize, usize, usize)> {
    use std::sync::atomic::Ordering;
    let pool = crate::db::scratch::isolated_pool(2).await?;
    let fixture = curation_fixture();
    insert_events(&mut pool.acquire().await.unwrap(), ChainNet::Matic, rows)
        .await
        .unwrap();
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    configure(&chain);
    let http = crate::http::Outbound::for_tests();
    let resolved = resolve_curators(&pool, &Rpc::at(&http, &url))
        .await
        .unwrap();
    Some((
        resolved,
        chain.arrays.load(Ordering::SeqCst),
        chain.sends.load(Ordering::SeqCst),
    ))
}

/// A full batch is one request for the logs and one for the transactions. One
/// answered in part keeps what it answered and sends only the rest, a plain
/// request each, and the endpoint still gets arrays.
#[tokio::test]
async fn a_partly_answered_batch_resends_only_the_rest() {
    use std::sync::atomic::Ordering;
    for (answers, sends) in [(0, 2), (1, 2 + 3 + 3)] {
        let Some(requests) =
            requests_of(|chain| chain.batch_answers.store(answers, Ordering::SeqCst)).await
        else {
            return;
        };
        assert_eq!(requests, (5, 2, sends), "{answers} answered");
    }
}

/// One due transaction is two single requests, its block's logs and then the
/// transaction. Both go plain: an array of one would cost an endpoint without
/// batches a second round trip.
#[tokio::test]
async fn a_single_request_goes_plain() {
    let mut rows = curation_rows(&curation_fixture());
    rows.retain(|r| curations::TX_KINDS.contains(&r.kind));
    rows.truncate(1);
    let Some(requests) = requests_for(&rows, |_| {}).await else {
        return;
    };
    assert_eq!(requests, (1, 0, 2));
}

/// An endpoint that answers none of an array, with nothing or with one
/// JSON-RPC error, and then answers a plain request refuses arrays: only the
/// logs' array is sent, and every later request goes plain at once.
#[tokio::test]
async fn an_endpoint_that_refuses_an_array_gets_plain_requests() {
    use std::sync::atomic::Ordering;
    for error in [false, true] {
        let Some(requests) = requests_of(|chain| {
            let refusal = if error {
                &chain.batch_error
            } else {
                &chain.batchless
            };
            refusal.store(true, Ordering::SeqCst);
        })
        .await
        else {
            return;
        };
        assert_eq!(requests, (5, 1, 1 + 4 + 4), "error {error}");
    }
}

/// An endpoint that refused an array and answers a plain request in a
/// later call (the plain request after the refusal cut by the deadline)
/// refuses arrays all the same: the next group goes plain. An array
/// answered in between, or a plain request that fails (the endpoint down,
/// not refusing), clears the pending refusal, and a plain answer after it
/// has expired (two seconds in tests) promotes nothing. An array that
/// fails (a 502) is no refusal at all, whatever plain answers follow.
///
/// Every reply comes at once on a paused clock, which moves only when the
/// first call's plain request is held: no runner is slow enough to turn a
/// refusal or an answer into a cut. The window is shorter than the cap, so
/// the held request is cut by the deadline, as an attempt's last call is.
/// A refusal stays pending on the same clock, so the late case moves it
/// past those two seconds and no bound is left in real time.
#[tokio::test]
async fn a_refused_array_is_remembered_across_attempts() {
    use std::sync::atomic::Ordering;
    use tokio::time::{Duration, Instant};
    type Watchdog = tokio::task::JoinHandle<Result<(), std::sync::mpsc::RecvTimeoutError>>;
    /// `call`, moving the clock a tick past `window` whenever the endpoint
    /// holds a request, so that the call's deadline cuts it. Timers fire on
    /// whole milliseconds, rounded up: the extra tick reaches the deadline.
    async fn advanced_past_held<T>(
        held: &mut tokio::sync::mpsc::UnboundedReceiver<()>,
        watchdog: &mut Watchdog,
        window: Duration,
        call: impl std::future::Future<Output = T>,
    ) -> T {
        tokio::pin!(call);
        loop {
            tokio::select! {
                out = &mut call => return out,
                Some(()) = held.recv() => {
                    tokio::time::advance(window + Duration::from_millis(1)).await;
                }
                _ = &mut *watchdog => panic!("a held request was never cut"),
            }
        }
    }
    let fixture = curation_fixture();
    let requests = [
        (
            "eth_getTransactionByBlockNumberAndIndex",
            json!(["0x5d348b8", "0x3"]),
        ),
        (
            "eth_getTransactionByBlockNumberAndIndex",
            json!(["0x5d402d3", "0x0"]),
        ),
    ];
    // The two requests' blocks, 0x5d348b8 and 0x5d402d3.
    let blocks = [97_732_792, 97_780_435];
    let (cap, window) = (Duration::from_millis(400), Duration::from_millis(320));
    let deadline = || (Instant::now() + window).into_std();
    // A blocking task in flight keeps Tokio from moving the paused clock
    // while a loopback request does real I/O: only a held request moves it.
    let (release, guard) = std::sync::mpsc::channel::<()>();
    let mut watchdog: Watchdog =
        tokio::task::spawn_blocking(move || guard.recv_timeout(std::time::Duration::from_secs(60)));
    tokio::time::pause();
    for case in [
        "refused, then answered plainly",
        "refused, then an array answered",
        "refused, then a plain request failed",
        "refused, then answered plainly too late",
        "an array failed, then answered plainly",
    ] {
        let (url, chain) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let (announce, mut held) = tokio::sync::mpsc::unbounded_channel();
        *chain.held_stall.lock().unwrap() = Some(announce);
        if case == "an array failed, then answered plainly" {
            chain.arrays_fail.store(true, Ordering::SeqCst);
        } else {
            chain.batchless.store(true, Ordering::SeqCst);
        }
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        chain.tx_stalled.lock().unwrap().extend(blocks);
        let first = advanced_past_held(
            &mut held,
            &mut watchdog,
            window,
            curation_envelopes(&rpc, &requests, deadline(), cap),
        )
        .await;
        chain.tx_stalled.lock().unwrap().clear();
        if case == "an array failed, then answered plainly" {
            chain.arrays_fail.store(false, Ordering::SeqCst);
        } else {
            assert!(first.iter().all(|r| matches!(r, Reply::Untried)), "{case}");
        }
        if case == "refused, then answered plainly too late" {
            tokio::time::advance(REFUSAL_PENDING_FOR + Duration::from_millis(100)).await;
            chain.batchless.store(false, Ordering::SeqCst);
        }
        if case == "refused, then an array answered" {
            chain.batchless.store(false, Ordering::SeqCst);
            let answered = curation_envelopes(&rpc, &requests, deadline(), cap).await;
            assert!(
                answered.iter().all(|r| matches!(r, Reply::Answer(_))),
                "{case}"
            );
        }
        if case == "refused, then a plain request failed" {
            chain.down.store(true, Ordering::SeqCst);
            let failed = curation_envelopes(&rpc, &requests[..1], deadline(), cap).await;
            assert!(matches!(failed[0], Reply::Failed), "{case}");
            chain.down.store(false, Ordering::SeqCst);
            chain.batchless.store(false, Ordering::SeqCst);
        }
        let single = curation_envelopes(&rpc, &requests[..1], deadline(), cap).await;
        assert!(matches!(single[0], Reply::Answer(_)), "{case}");
        let arrays = chain.arrays.load(Ordering::SeqCst);
        curation_envelopes(&rpc, &requests, deadline(), cap).await;
        let sent = chain.arrays.load(Ordering::SeqCst) - arrays;
        assert_eq!(
            sent,
            usize::from(case != "refused, then answered plainly"),
            "{case}"
        );
    }
    tokio::time::resume();
    drop(release);
    assert!(matches!(
        watchdog.await.unwrap(),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
    ));
}

/// The status cache is per database server and name, and a read is
/// bounded in wall time, the wait for a connection included: a pool for
/// the same database name on another server gets its own (unknown)
/// counts, and while one database's read waits on a pool with no free
/// connection, another database's cached status answers at once and the
/// waiting read answers null counts within its two seconds.
#[tokio::test]
async fn status_reads_are_per_database_and_bounded_in_wall_time() {
    use std::time::Duration;
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    without_transactions(&pool, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(status(&pool).await["rowless"], json!(3));
    let elsewhere = sqlx::postgres::PgPoolOptions::new().connect_lazy_with(
        pool.connect_options()
            .as_ref()
            .clone()
            .host("127.0.0.1")
            .port(1),
    );
    elsewhere.close().await;
    assert!(read_status(&elsewhere).await["rowless"].is_null());
    assert!(
        status(&elsewhere).await["rowless"].is_null(),
        "another server's database of the same name got the first one's counts"
    );
    let socket = sqlx::postgres::PgPoolOptions::new().connect_lazy_with(
        pool.connect_options()
            .as_ref()
            .clone()
            .socket("/tmp/another-postgresql-server"),
    );
    socket.close().await;
    assert!(
        status(&socket).await["rowless"].is_null(),
        "another socket's database of the same name got the first one's counts"
    );

    let Some(blocked) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    let Some(healthy) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    let warm = status(&healthy).await;
    let held = blocked.acquire().await.unwrap();
    let mut waiting = Box::pin(status(&blocked));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    let hit = tokio::time::timeout(Duration::from_millis(400), status(&healthy)).await;
    let bounded = tokio::time::timeout(Duration::from_secs(3), &mut waiting).await;
    drop(held);
    assert_eq!(hit.ok(), Some(warm), "another database's cached status");
    assert!(
        bounded.is_ok_and(|status| status["rowless"].is_null()),
        "the waiting read answers null counts within its two seconds"
    );

    // A failed read of the history (here,
    // its events table locked past the two seconds) serves briefly (a
    // second in tests), not for the whole thirty seconds.
    let Some(stalled) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    without_transactions(&stalled, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&stalled)
        .await
        .unwrap();
    let mut held = stalled.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *held)
        .await
        .unwrap();
    assert!(status(&stalled).await["rowless"].is_null());
    held.rollback().await.unwrap();
    assert!(
        status(&stalled).await["rowless"].is_null(),
        "served as read"
    );
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    assert_eq!(status(&stalled).await["rowless"], json!(3));
}

fn unsettled(reason: &str, attempts: i32) -> Settlement {
    (false, None, false, Some(reason.to_string()), attempts)
}

fn sql_deadline() -> std::time::Instant {
    std::time::Instant::now() + std::time::Duration::from_secs(5)
}

async fn repair_counts_now(pool: &PgPool) -> curations::RepairCounts {
    let mut conn = pool.acquire().await.unwrap();
    curations::repair_counts(&mut conn, 137, 97_895_000)
        .await
        .unwrap()
}

/// An answer that is not well-formed (a sender that is no address) is a
/// failed read: the event stays unresolved, its collection unknown, and
/// it is deferred with its reason. A later well-formed answer resolves it.
#[tokio::test]
async fn a_malformed_answer_is_a_failed_read() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let mut txs = fixture["transactions"].clone();
    txs[&later]["from"] = json!("0xnot-an-address");
    let (url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        4
    );
    assert_eq!(
        settlement_of(&pool, 97_780_435, 8).await,
        unsettled("malformed", 1)
    );
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);

    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    retry_now(&pool).await;
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        1
    );
    let (resolved, curator, strict, reason, _) = settlement_of(&pool, 97_780_435, 8).await;
    assert!(resolved && curator.is_some() && strict && reason.is_none());
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
}

/// A committee call the rule names no curator for leaves its event, and
/// the transaction's other event read in another chunk, unresolved and
/// counted: no curator is ever read as none. It waits on its backoff,
/// not read again before it.
#[tokio::test]
async fn an_undecodable_committee_call_leaves_its_events_unresolved() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let shared = fixture_hash(&fixture, "0xeb17cbedea");
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let mut txs = fixture["transactions"].clone();
    txs[&shared]["input"] = json!("0x0c53c51c00");
    let (url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    // One event per chunk: the other event of the transaction is outside
    // the chunk that reads it.
    assert_eq!(
        resolve_curators_within(&pool, &rpc, TXS_PER_GATE, 1, CURATION_BUDGET)
            .await
            .unwrap(),
        3
    );
    for log in [9, 10] {
        assert_eq!(
            settlement_of(&pool, 97_732_792, log).await,
            unsettled("undecodable", 1),
            "log {log}"
        );
    }
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
    assert_eq!(
        resolve_curators_within(&pool, &rpc, TXS_PER_GATE, 1, CURATION_BUDGET)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        settlement_of(&pool, 97_732_792, 9).await.4,
        1,
        "not read again yet"
    );
    let mut conn = pool.acquire().await.unwrap();
    let reasons = unsettled_reasons(&mut conn, sql_deadline()).await.unwrap();
    assert_eq!(reasons["undecodable"], 2, "{reasons}");
    assert_eq!(reasons["rpc"], 0, "{reasons}");
}

/// The control: a well-formed transaction that calls no committee
/// function resolves its events with no curator, the one outside the
/// chunk too, all marked strict, as a curator's are.
#[tokio::test]
async fn a_call_of_no_committee_function_resolves_with_no_curator() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let shared = fixture_hash(&fixture, "0xeb17cbedea");
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let mut txs = fixture["transactions"].clone();
    txs[&shared]["input"] = json!(format!("0xa9059cbb{}", "00".repeat(64)));
    let (url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    assert_eq!(
        resolve_curators_within(&pool, &rpc, TXS_PER_GATE, 1, CURATION_BUDGET)
            .await
            .unwrap(),
        5
    );
    for log in [9, 10] {
        assert_eq!(
            settlement_of(&pool, 97_732_792, log).await,
            (true, None, true, None, 0),
            "log {log}"
        );
    }
    let (resolved, curator, strict, reason, _) = settlement_of(&pool, 97_780_435, 8).await;
    assert!(resolved && curator.is_some() && strict && reason.is_none());
    assert_eq!(
        repair_counts_now(&pool).await,
        curations::RepairCounts::default()
    );
}

/// The read: a NULL curator resolved before the strict rule leaves its
/// collection unknown; the same row marked strict is a proven call of no
/// committee function, and the collection's newest curation is the one
/// before it.
#[tokio::test]
async fn only_a_strict_null_curator_is_read_as_no_curation() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        5
    );
    let set = |strict: bool| {
        let pool = pool.clone();
        async move {
            sqlx::query(
                "UPDATE shop.collection_event_tx SET curator = NULL, strict = $1 \
                     WHERE block_number = 97780435 AND log_index = 8",
            )
            .bind(strict)
            .execute(&pool)
            .await
            .unwrap();
        }
    };
    set(false).await;
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
    assert_eq!(repair_counts_now(&pool).await.unchecked, 1);
    set(true).await;
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-9")))
    );
    // A reason an older binary left on a row it then settled is not counted.
    sqlx::query(
        "UPDATE shop.collection_event_tx SET reason = 'undecodable' \
             WHERE block_number = 97732792 AND log_index = 9",
    )
    .execute(&pool)
    .await
    .unwrap();
    let mut conn = pool.acquire().await.unwrap();
    let reasons = unsettled_reasons(&mut conn, sql_deadline()).await.unwrap();
    assert_eq!(reasons["undecodable"], 0, "{reasons}");
}

/// The resolver writes each row only as the selection took it, the
/// transaction's other events included: an event of a transaction
/// replaced (the same fields, a new version) while the attempt reads gets
/// nothing, and the next attempt reads it.
#[tokio::test]
async fn a_replaced_event_of_a_transaction_is_left_for_its_own_read() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    *chain.meanwhile.lock().unwrap() = Some((
        pool.clone(),
        vec![
            "CREATE TABLE replaced_event AS SELECT * FROM shop.collection_event_tx \
                 WHERE block_number = 97732792 AND log_index = 10"
                .into(),
            "DELETE FROM shop.collection_event_tx WHERE block_number = 97732792 AND log_index = 10"
                .into(),
            "INSERT INTO shop.collection_event_tx SELECT * FROM replaced_event".into(),
        ],
    ));
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    // One transaction per chunk: the first one's logs are answered while
    // the other transaction's event 10 is replaced.
    assert_eq!(
        resolve_curators_within(&pool, &rpc, TXS_PER_GATE, 1, CURATION_BUDGET)
            .await
            .unwrap(),
        4
    );
    assert_eq!(
        settlement_of(&pool, 97_732_792, 10).await,
        (false, None, false, None, 0),
        "written nothing"
    );
    let (resolved, curator, strict, _, _) = settlement_of(&pool, 97_732_792, 9).await;
    assert!(resolved && curator.is_some() && strict);
    assert_eq!(resolve_curators(&pool, &rpc).await.unwrap(), 1);
    let (resolved, curator, strict, _, _) = settlement_of(&pool, 97_732_792, 10).await;
    assert!(resolved && curator.is_some() && strict, "read again");
}

#[tokio::test]
async fn a_failed_transaction_cannot_block_on_a_sleeping_sibling() {
    use std::time::Duration;
    let pool = crate::db::scratch::isolated_pool(4).await.unwrap();
    let fixture = curation_fixture();
    let mut write = pool.acquire().await.unwrap();
    insert_events(&mut write, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(write);
    // The resolver has already deferred log 10; its sibling is due.
    sqlx::query("UPDATE shop.collection_event_tx SET retry_after = now() + interval '6 hours' WHERE block_number = 97732792 AND log_index = 10").execute(&pool).await.unwrap();
    let mut writer = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM shop.collection_event_tx WHERE block_number = 97732792 AND log_index = 10 FOR UPDATE").execute(&mut *writer).await.unwrap();
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.tx_errors.lock().unwrap().insert(97_732_792);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    // Drive the normal gate entry; allow twice its configured budget.
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        resolve_curators_within(
            &pool,
            &rpc,
            TXS_PER_GATE,
            TXS_PER_CHUNK,
            Duration::from_millis(1500),
        ),
    )
    .await;
    writer.rollback().await.unwrap();
    let new = result
        .expect("one failing transaction waited for a non-due sibling past the whole gate budget");
    assert_eq!(new.unwrap(), 3);
}

/// A row another writer holds is skipped, never waited on: it is left as
/// it is for a later attempt, and every other event resolves in the same
/// attempt, its transaction's other event included, while the lock is
/// held.
#[tokio::test]
async fn a_held_event_is_skipped_and_the_rest_resolve() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let mut writer = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM shop.collection_event_tx \
             WHERE block_number = 97732792 AND log_index = 10 FOR UPDATE",
    )
    .execute(&mut *writer)
    .await
    .unwrap();
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let resolved = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        resolve_curators_within(
            &pool,
            &rpc,
            TXS_PER_GATE,
            TXS_PER_CHUNK,
            std::time::Duration::from_secs(3),
        ),
    )
    .await
    .expect("the gate keeps to its budget");
    assert_eq!(resolved.unwrap(), 4, "every other event, under the lock");
    writer.rollback().await.unwrap();
    assert_eq!(
        settlement_of(&pool, 97_732_792, 10).await,
        (false, None, false, None, 0),
        "the held event left for a later attempt"
    );
    let (resolved, curator, strict, _, _) = settlement_of(&pool, 97_732_792, 9).await;
    assert!(resolved && curator.is_some() && strict);
}

/// A read that fails for a transaction settles nothing of its events
/// taken while their retry is ahead: their retry state is left as it was,
/// in the resolution and in the check alike; the due event is deferred.
#[tokio::test]
async fn a_failed_read_leaves_a_waiting_events_retry_alone() {
    let fixture = curation_fixture();
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let later: chrono::NaiveDateTime = sqlx::query_scalar(
        "UPDATE shop.collection_event_tx SET attempts = 2, \
                 retry_after = timezone('UTC', now()) + interval '6 hours' \
             WHERE block_number = 97732792 AND log_index = 10 RETURNING retry_after",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.tx_errors.lock().unwrap().insert(97_732_792);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    resolve_curators(&pool, &rpc).await.unwrap();
    let rows: Vec<(i32, i32, Option<String>, Option<chrono::NaiveDateTime>)> = sqlx::query_as(
        "SELECT log_index, attempts, reason, retry_after FROM shop.collection_event_tx \
             WHERE block_number = 97732792 ORDER BY log_index",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        (rows[0].1, rows[0].2.as_deref()),
        (1, Some("rpc")),
        "the due event deferred"
    );
    assert_eq!(
        (rows[1].1, rows[1].2.as_deref(), rows[1].3),
        (2, None, Some(later)),
        "the waiting event left as it was"
    );
}

#[tokio::test]
async fn a_large_failing_transaction_does_not_hide_due_events() {
    let pool = unresolved_curations().await.unwrap();
    let fixture = curation_fixture();
    let cap = rows_per_attempt(TXS_PER_GATE);
    for table in ["collection_event", "collection_event_tx"] {
        let sql = format!(
            "INSERT INTO shop.{table} SELECT (jsonb_populate_record(NULL::shop.{table}, to_jsonb(e) || jsonb_build_object('log_index', g))).* FROM shop.{table} e CROSS JOIN generate_series(1000, 1000+$1::int-1) g WHERE e.network='matic' AND block_number=97163148 AND log_index=(SELECT min(log_index) FROM shop.{table} WHERE network='matic' AND block_number=97163148)"
        );
        assert_eq!(
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(cap as i32)
                .execute(&pool)
                .await
                .unwrap()
                .rows_affected(),
            cap as u64
        );
    }
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.tx_errors.lock().unwrap().insert(97_163_148);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    for _ in 0..3 {
        resolve_curators(&pool, &rpc).await.unwrap();
    }
    let (waiting, untried, healthy): (i64,i64,i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE block_number=97163148 AND attempts>0), count(*) FILTER (WHERE block_number=97163148 AND attempts=0), count(*) FILTER (WHERE block_number<>97163148 AND (attempts>0 OR strict)) FROM shop.collection_event_tx"
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(
        (waiting, untried, healthy),
        (cap + 1, 0, 4),
        "(deferred siblings, never-tried siblings, healthy events processed)"
    );
}

#[tokio::test]
async fn one_locked_event_cannot_hide_a_healthy_group_that_fits_the_cap() {
    let pool = unresolved_curations().await.unwrap();
    let fixture = curation_fixture();
    let cap = rows_per_attempt(TXS_PER_GATE);
    // The second transaction already has two events. Make it exactly one cap.
    for table in ["collection_event", "collection_event_tx"] {
        let sql = format!(
            "INSERT INTO shop.{table} SELECT (jsonb_populate_record(NULL::shop.{table}, to_jsonb(e) || jsonb_build_object('log_index', g))).* FROM shop.{table} e CROSS JOIN generate_series(1000, 1000+$1::int-3) g WHERE e.network='matic' AND block_number=97732792 AND log_index=9"
        );
        assert_eq!(
            sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(cap as i32)
                .execute(&pool)
                .await
                .unwrap()
                .rows_affected(),
            (cap - 2) as u64
        );
    }
    let mut writer = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM shop.collection_event_tx WHERE block_number=97163148 FOR UPDATE")
        .execute(&mut *writer)
        .await
        .unwrap();
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let mut counts = Vec::new();
    for _ in 0..3 {
        counts.push(resolve_curators(&pool, &rpc).await.unwrap());
    }
    writer.rollback().await.unwrap();
    let first = resolve_curators(&pool, &rpc).await.unwrap();
    let next = resolve_curators(&pool, &rpc).await.unwrap();
    assert!(
        counts.iter().sum::<usize>() > 0,
        "resolved while lock stood: {counts:?}; after release: {first}, {next}"
    );
}

/// The fixture's events, unresolved, each with its transaction's index
/// already found; `None` without a scratch database.
async fn unresolved_curations() -> Option<PgPool> {
    let pool = crate::db::scratch::isolated_pool(4).await?;
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    for (hash, tx) in fixture["transactions"].as_object().unwrap() {
        sqlx::query("UPDATE shop.collection_event_tx SET tx_index = $2 WHERE tx_hash = $1")
            .bind(hash)
            .bind(tx["transactionIndex"].as_i64().unwrap() as i32)
            .execute(&mut *conn)
            .await
            .unwrap();
    }
    drop(conn);
    Some(pool)
}

/// `copies` more events of `block`'s transaction, copied from its event
/// at `log_index`, at log indexes `first..`.
async fn copy_event(pool: &PgPool, block: i64, log_index: i32, first: i32, copies: i64) {
    for table in ["collection_event", "collection_event_tx"] {
        let sql = format!(
            "INSERT INTO shop.{table} SELECT (jsonb_populate_record(NULL::shop.{table}, \
                     to_jsonb(e) || jsonb_build_object('log_index', g))).* \
                 FROM shop.{table} e CROSS JOIN generate_series($3::int, $3::int + $4::int - 1) g \
                 WHERE e.network = 'matic' AND e.block_number = $1 AND e.log_index = $2"
        );
        let added = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(block)
            .bind(log_index)
            .bind(first)
            .bind(copies)
            .execute(pool)
            .await
            .unwrap()
            .rows_affected();
        assert_eq!(added, copies as u64);
    }
}

/// One pass of the resolution, of `page` transactions.
async fn one_pass(pool: &PgPool, rpc: &Rpc<'_>, page: i64) {
    one_pass_by(pool, rpc, page, TXS_PER_CHUNK).await;
}

/// [`one_pass`], `chunk` transactions read at a time.
async fn one_pass_by(pool: &PgPool, rpc: &Rpc<'_>, page: i64, chunk: usize) {
    let budget = std::time::Duration::from_secs(3);
    let deadline = std::time::Instant::now() + budget;
    resolve_curators_until(pool, rpc, page, chunk, deadline, budget / 3)
        .await
        .unwrap();
}

/// The rows of `block` (all but it, `other`) a pass has read: `strict`
/// once read, `attempts` once deferred; and those it has not.
async fn progress_at(pool: &PgPool, block: i64, other: bool) -> (i64, i64) {
    sqlx::query_as(
        "SELECT count(*) FILTER (WHERE strict OR attempts > 0), \
                    count(*) FILTER (WHERE NOT strict AND attempts = 0) \
             FROM shop.collection_event_tx \
             WHERE network = 'matic' AND (block_number = $1) <> $2",
    )
    .bind(block)
    .bind(other)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A transaction first in line with one due event and more events
/// waiting their retry than a pass takes rows: its waiting events never
/// push the due work behind it out. In one pass its due event is read
/// (and deferred, its read failing) and every other due event is read
/// too; the waiting events keep their retry.
#[tokio::test]
async fn waiting_events_ahead_never_push_the_due_ones_out() {
    let fixture = curation_fixture();
    let Some(pool) = unresolved_curations().await else {
        return;
    };
    let waiting = rows_per_attempt(TXS_PER_GATE) + 50;
    copy_event(&pool, 97_163_148, 413, 1000, waiting).await;
    sqlx::query(
        "UPDATE shop.collection_event_tx SET attempts = 1, \
                 retry_after = timezone('UTC', now()) + interval '6 hours' \
             WHERE block_number = 97163148 AND log_index >= 1000",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.tx_errors.lock().unwrap().insert(97_163_148);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let page = TXS_PER_GATE;
    one_pass(&pool, &rpc, page).await;
    assert_eq!(
        progress_at(&pool, 97_163_148, true).await,
        (4, 0),
        "the due events behind it"
    );
    let (_, _, strict, reason, attempts) = settlement_of(&pool, 97_163_148, 413).await;
    assert_eq!(
        (strict, reason.as_deref(), attempts),
        (false, Some("rpc"), 1),
        "its due event deferred"
    );
    let untouched: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.collection_event_tx \
             WHERE block_number = 97163148 AND log_index >= 1000 \
               AND attempts = 1 AND reason IS NULL AND NOT strict \
               AND retry_after > timezone('UTC', now())",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(untouched, waiting, "the waiting events' retry");
}

/// A row another writer holds, first in line, in a transaction whose
/// other events are due, ahead of a transaction of exactly a pass's
/// rows: the large transaction is read in the first pass and done by the
/// next, and the held row is read once it is free.
#[tokio::test]
async fn a_held_row_ahead_never_holds_a_large_transaction_back() {
    let fixture = curation_fixture();
    let Some(pool) = unresolved_curations().await else {
        return;
    };
    let rows = rows_per_attempt(TXS_PER_GATE);
    copy_event(&pool, 97_732_792, 9, 1000, rows - 2).await;
    copy_event(&pool, 97_163_148, 413, 2000, 2).await;
    let mut writer = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM shop.collection_event_tx \
             WHERE block_number = 97163148 AND log_index = 413 FOR UPDATE",
    )
    .execute(&mut *writer)
    .await
    .unwrap();
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let page = TXS_PER_GATE;
    one_pass(&pool, &rpc, page).await;
    let (read, _) = progress_at(&pool, 97_732_792, false).await;
    assert!(read > 0, "the large transaction read in the first pass");
    one_pass(&pool, &rpc, page).await;
    assert_eq!(
        progress_at(&pool, 97_732_792, false).await,
        (rows, 0),
        "the large transaction done by the next pass"
    );
    assert_eq!(
        progress_at(&pool, 97_163_148, false).await,
        (2, 1),
        "its free events read, the held one left as it was"
    );
    writer.rollback().await.unwrap();
    one_pass(&pool, &rpc, page).await;
    assert_eq!(
        progress_at(&pool, 97_163_148, false).await,
        (3, 0),
        "the held row read once free"
    );
}

/// A transaction whose only due row another writer holds never takes a
/// pass's slot while it is held, however few transactions a pass reads,
/// and a pass's slots count transactions, not rows: passes of one
/// transaction each read the three behind it, one per pass.
#[tokio::test]
async fn a_held_row_never_takes_the_head_slot_pass_after_pass() {
    let fixture = curation_fixture();
    let Some(pool) = unresolved_curations().await else {
        return;
    };
    let mut writer = pool.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM shop.collection_event_tx \
             WHERE block_number = 97163148 AND log_index = 413 FOR UPDATE",
    )
    .execute(&mut *writer)
    .await
    .unwrap();
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    // 97,732,792 (two events), then 97,732,808, then 97,780,435.
    for read in [2, 3, 4] {
        one_pass(&pool, &rpc, 1).await;
        assert_eq!(
            progress_at(&pool, 97_163_148, true).await,
            (read, 4 - read),
            "one transaction behind it per pass"
        );
    }
    assert_eq!(
        progress_at(&pool, 97_163_148, false).await,
        (0, 1),
        "the held row left as it was"
    );
    writer.rollback().await.unwrap();
}

/// A transaction is one read a pass, its events waiting their retry
/// included: they come with its due event, and take the verdict of the
/// same read, even a transaction at a time.
#[tokio::test]
async fn a_transaction_is_read_once_a_pass_with_its_waiting_events() {
    let fixture = curation_fixture();
    let Some(pool) = unresolved_curations().await else {
        return;
    };
    copy_event(&pool, 97_163_148, 413, 1000, 5).await;
    sqlx::query(
        "UPDATE shop.collection_event_tx SET attempts = 1, \
                 retry_after = timezone('UTC', now()) + interval '6 hours' \
             WHERE block_number = 97163148 AND log_index >= 1000",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    one_pass_by(&pool, &rpc, TXS_PER_GATE, 1).await;
    let reads = chain
        .tx_asked
        .lock()
        .unwrap()
        .iter()
        .filter(|(block, _)| *block == 97_163_148)
        .count();
    assert_eq!(reads, 1, "one read of the transaction");
    let settled: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.collection_event_tx \
             WHERE block_number = 97163148 \
               AND resolved AND strict",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(settled, 6, "every event of it took the read");
}

/// A transaction with more due events than a pass holds rows is taken
/// alone, up to them: the rest of it, and the transactions behind it,
/// come in the next pass.
#[tokio::test]
async fn a_transaction_larger_than_a_pass_is_taken_alone_up_to_its_rows() {
    let fixture = curation_fixture();
    let Some(pool) = unresolved_curations().await else {
        return;
    };
    let rows = rows_per_attempt(TXS_PER_GATE);
    copy_event(&pool, 97_163_148, 413, 1000, rows + 10).await;
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    one_pass(&pool, &rpc, TXS_PER_GATE).await;
    assert_eq!(
        progress_at(&pool, 97_163_148, false).await,
        (rows, 11),
        "the pass's rows of it"
    );
    assert_eq!(
        progress_at(&pool, 97_163_148, true).await,
        (0, 4),
        "taken alone"
    );
    one_pass(&pool, &rpc, TXS_PER_GATE).await;
    assert_eq!(
        progress_at(&pool, 97_163_148, false).await,
        (rows + 11, 0),
        "the rest of it"
    );
    assert_eq!(
        progress_at(&pool, 97_163_148, true).await,
        (4, 0),
        "the transactions behind it"
    );
}

/// An answer at a kept position that is not a transaction answer (a hash
/// that is no transaction hash) says nothing of the position: the row
/// keeps its index and is deferred (`malformed`), as for an envelope
/// without a result.
#[tokio::test]
async fn an_unreadable_answer_keeps_the_index() {
    let fixture = curation_fixture();
    let Some(pool) = unresolved_curations().await else {
        return;
    };
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.impostors.lock().unwrap().insert(
        "0xeb17cbedea04c273524809e94afc37737800b9f340c6820b15b5c846c688da66".into(),
        "not-a-hash".into(),
    );
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    one_pass(&pool, &rpc, TXS_PER_GATE).await;
    let rows: Vec<(bool, Option<i32>, Option<String>)> = sqlx::query_as(
        "SELECT resolved, tx_index, reason FROM shop.collection_event_tx \
             WHERE block_number = 97732792 ORDER BY log_index",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        rows,
        vec![(false, Some(3), Some("malformed".to_string())); 2],
    );
}

#[tokio::test]
async fn locked_siblings_cannot_displace_selected_rows() {
    let pool = unresolved_curations().await.unwrap();
    let fixture = curation_fixture();
    let page = TXS_PER_GATE;
    let bound = rows_per_attempt(page);
    // Keep one free tail event in the same transaction as a locked prefix.
    copy_event(&pool, 97_163_148, 413, 1000, bound).await;
    let mut writer = pool.begin().await.unwrap();
    let locked: Vec<i32> = sqlx::query_scalar(
        "SELECT log_index FROM shop.collection_event_tx WHERE network='matic' AND block_number=97163148 ORDER BY log_index LIMIT $1 FOR UPDATE"
    ).bind(bound).fetch_all(&mut *writer).await.unwrap();
    assert_eq!(locked.len() as i64, bound);
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    for _ in 0..3 {
        one_pass(&pool, &rpc, page).await;
    }
    let oldest = progress_at(&pool, 97_163_148, false).await;
    let later = progress_at(&pool, 97_163_148, true).await;
    writer.rollback().await.unwrap();
    for _ in 0..2 {
        one_pass(&pool, &rpc, page).await;
    }
    assert_eq!(
        progress_at(&pool, 97_163_148, false).await,
        (bound + 1, 0),
        "release control"
    );
    assert_eq!(
        progress_at(&pool, 97_163_148, true).await,
        (4, 0),
        "release control"
    );
    assert_eq!(
        (oldest, later),
        ((1, bound), (4, 0)),
        "progress while the writer held the prefix"
    );
}

/// Cold-start path: some of the budget is spent reading the cursor.
#[tokio::test]
async fn status_uses_one_deadline_for_cursor_and_live_count() {
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    without_transactions(&pool, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer='collections'")
        .execute(&pool)
        .await
        .unwrap();
    let mut a = pool.begin().await.unwrap();
    let mut b = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.chain_cursor IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *a)
        .await
        .unwrap();
    sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *b)
        .await
        .unwrap();
    let start = Instant::now();
    let (_, status) = tokio::join!(
        async move {
            tokio::time::sleep(Duration::from_millis(1400)).await;
            a.rollback().await.unwrap();
        },
        status(&pool)
    );
    let elapsed = start.elapsed();
    b.rollback().await.unwrap();
    assert!(status["rowless"].is_null());
    assert!(
        elapsed < Duration::from_millis(3000),
        "cold status took {elapsed:?}"
    );
}

/// Hold the real table from a different pool, then keep it held after
/// the status returned.
#[tokio::test]
async fn a_timed_out_cursor_read_releases_the_db_connection() {
    use std::time::Duration;
    let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    let other = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with(pool.connect_options().as_ref().clone())
        .await
        .unwrap();
    let mut lock = other.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.chain_cursor IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let result = status(&pool).await;
    assert!(result["rowless"].is_null());
    let next = tokio::time::timeout(
        Duration::from_millis(1200),
        sqlx::query("SELECT 1").execute(&pool),
    )
    .await;
    lock.rollback().await.unwrap();
    assert!(
        matches!(next, Ok(Ok(_))),
        "sole connection still waiting in PostgreSQL after status returned: {next:?}"
    );
}

/// With no collections cursor, a live read has every count unknown, and
/// so `stale`.
#[tokio::test]
async fn stale_when_every_count_is_unknown() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let live = status(&pool).await;
    assert!(live["rowless"].is_null());
    assert_eq!(live["stale"], serde_json::json!(true), "live={live}");
}
