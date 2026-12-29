#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    reason = "test fixtures use small literal values"
)]

use std::sync::Arc;

use super::super::chain_walk::ChainIndex;
use super::super::collections_index::tests::{
    CREATED, Due, OLDER, Settlement, bind_collections_cursor, curation_fixture, curation_rows,
    fixture_logs_rows, held_clock, legacy_curations, on_replies, settlement_of, tx_rows,
};
use super::super::collections_index::*;
use super::*;

const FINALIZED: u64 = 97_950_000;

async fn repair(pool: &PgPool, rpc_url: &str, graph_url: &str, page: i64) -> Attested {
    repair_pages(pool, rpc_url, graph_url, page, usize::MAX).await
}

async fn repair_pages(
    pool: &PgPool,
    rpc_url: &str,
    graph_url: &str,
    page: i64,
    pages: usize,
) -> Attested {
    repair_within(
        pool,
        rpc_url,
        graph_url,
        page,
        pages,
        std::time::Duration::from_secs(5),
    )
    .await
}

async fn repair_within(
    pool: &PgPool,
    rpc_url: &str,
    graph_url: &str,
    page: i64,
    pages: usize,
    budget: std::time::Duration,
) -> Attested {
    let index = crate::chain_index::ChainIndex::new(
        crate::http::Outbound::for_tests(),
        crate::chain_index::IndexSettings::for_tests(),
    );
    index.allow_loopback_for_tests();
    let http = crate::http::Outbound::for_tests();
    attest_within(
        pool,
        &Rpc::at(&http, rpc_url),
        Some(Graph {
            index: &index,
            url: graph_url,
        }),
        FINALIZED,
        budget,
        page,
        pages,
    )
    .await
    .unwrap()
}

// Compare each page (including its payload and ordering) and all four
// counters to a full replay on the very same database snapshot.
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
    // Position expectations come from the original history rule. Fetch
    // their payloads independently of the repair query's page join.
    let mut expected = Vec::new();
    for &(offset, log_index) in positions {
        let block_number = start + offset;
        let row = sqlx::query(
            "SELECT contract_address, block_time, kind, item_id::text,
                flag, content_hash, metadata FROM shop.collection_event
                WHERE network = 'matic' AND block_number = $1 AND log_index = $2",
        )
        .bind(block_number)
        .bind(log_index)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        expected.push(Candidate {
            block_number,
            log_index,
            collection: row.get("contract_address"),
            block_time: row.get("block_time"),
            kind: row.get("kind"),
            item_id: row.get("item_id"),
            flag: row.get("flag"),
            content_hash: row.get("content_hash"),
            metadata: row.get("metadata"),
        });
    }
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
        let mut pages = Vec::new();
        for limit in [0, 1, i64::MAX] {
            pages.push(
                curations::rowless_candidates(&mut tx, chain, through, limit)
                    .await
                    .unwrap(),
            );
        }
        assert_eq!(pages[0], []);
        assert_eq!(pages[1], expected[..expected.len().min(1)]);
        assert_eq!(pages[2], expected);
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
        for (limit, page) in [0, 1, i64::MAX].into_iter().zip(pages) {
            assert_eq!(
                curations::rowless_candidates(&mut replay, chain, through, limit)
                    .await
                    .unwrap(),
                page
            );
        }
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
    for counts in [true, false, true, false] {
        let mut gate = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.curation_repair_projection IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *gate)
            .await
            .unwrap();
        let holder = pid(&mut gate).await;
        let read = tokio::spawn(async move {
            if counts {
                curations::repair_counts(&mut reader, 137, block)
                    .await
                    .unwrap();
            } else {
                curations::rowless_candidates(&mut reader, 137, block, 10)
                    .await
                    .unwrap();
            }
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
        reader = read.await.unwrap();
        assert_eq!(sources, 2, "counts={counts}");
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
    let rows = curations::rowless_candidates(&mut reader, 137, block, 10)
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (
            rows[0].block_number,
            rows[0].log_index,
            rows[0].collection.as_str()
        ),
        (block, 1, "a")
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

/// Text the subgraph answers is bounded wherever a diagnostic quotes it:
/// a deployment of several kilobytes, answered or pinned, gives a line of
/// a few hundred bytes, in the pin's check and in a negative's height
/// check alike.
#[test]
fn diagnostics_bound_the_subgraphs_text() {
    let tail = "untrusted-tail";
    let long = "x".repeat(8192) + tail;
    let scan = |deployment: &str| Scan {
        id: 1,
        walk: (1, 0),
        deployment: deployment.to_string(),
        block_number: 10,
        block_hash: format!("0x{:064x}", 1),
        last_id: String::new(),
        finished: false,
        negatives_done: false,
    };
    for (answered, pinned) in [(long.as_str(), "known"), ("other", long.as_str())] {
        let scan = scan(pinned);
        let meta = json!({ "hasIndexingErrors": false, "deployment": answered,
                           "block": { "number": 10, "hash": scan.block_hash } });
        for why in [
            check_meta(&meta, &scan).unwrap_err().to_string(),
            meta_hash(&meta, 10, &scan).unwrap_err(),
        ] {
            assert!(
                why.len() < 400 && !why.contains(tail),
                "{} bytes",
                why.len()
            );
        }
    }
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
    /// When its delayed replies are due.
    due: Due,
    /// A barrier every request naming block 97,780,435 waits at: the
    /// reads of two attempts made at once.
    empty_meet: std::sync::Mutex<Option<Arc<tokio::sync::Barrier>>>,
    /// Event 97,780,435/8's metadata set to `'unattested'`, once, as
    /// the next transaction read arrives: a change in the middle of the
    /// attempt's confirmation.
    before_tx: std::sync::Mutex<Option<PgPool>>,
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
    /// Blocks whose `eth_getLogs` answers no log at all, as a backend
    /// that lags or has pruned the block does.
    empty_logs: std::sync::Mutex<BTreeSet<u64>>,
    /// Every request answered 502, as an endpoint that is down.
    down: std::sync::atomic::AtomicBool,
    /// Every array answered 502 (plain requests answered), as an
    /// endpoint briefly overloaded.
    arrays_fail: std::sync::atomic::AtomicBool,
    /// Every answer also carries `"error": null`, as some endpoints do.
    null_error: std::sync::atomic::AtomicBool,
    /// Milliseconds a refused batch takes, as a plain request does.
    refusal_delay: std::sync::atomic::AtomicU64,
    /// Arrival of the first RPC, before any simulated delay.
    first_request: std::sync::OnceLock<std::time::Instant>,
    /// HTTP requests received, batches and plain alike.
    sends: std::sync::atomic::AtomicUsize,
    /// Requests of a batch answered, the first ones (0: all).
    batch_answers: std::sync::atomic::AtomicUsize,
    /// The most blocks one HTTP request named.
    widest: std::sync::atomic::AtomicUsize,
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
                if chain.empty_logs.lock().unwrap().contains(&block) {
                    return json!({ "jsonrpc": "2.0", "id": id, "result": [] });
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
        chain.first_request.get_or_init(std::time::Instant::now);
        if body
            .to_string()
            .contains("eth_getTransactionByBlockNumberAndIndex")
        {
            let pool = chain.before_tx.lock().unwrap().take();
            if let Some(pool) = pool {
                sqlx::query(
                    "UPDATE shop.collection_event SET metadata = 'unattested' \
                         WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
                )
                .execute(&pool)
                .await
                .unwrap();
            }
        }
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
        let blocks: BTreeSet<u64> = requests
            .iter()
            .filter_map(|r| match r["method"].as_str() {
                Some("eth_getLogs") => Some(number(&r["params"][0]["fromBlock"])),
                Some("eth_getTransactionByBlockNumberAndIndex") => Some(number(&r["params"][0])),
                _ => None,
            })
            .collect();
        if blocks.contains(&97_780_435) {
            let meet = chain.empty_meet.lock().unwrap().clone();
            if let Some(meet) = meet {
                meet.wait().await;
            }
        }
        chain.widest.fetch_max(blocks.len(), Ordering::SeqCst);
        if body.is_array() && chain.batch_error.load(Ordering::SeqCst) {
            return Json(json!({ "jsonrpc": "2.0", "id": null,
                                "error": { "code": -32600, "message": "batch requests are not supported" } }))
                .into_response();
        }
        if body.is_array() && chain.batchless.load(Ordering::SeqCst) {
            chain
                .due
                .wait(chain.refusal_delay.load(Ordering::SeqCst))
                .await;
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
        chain.due.wait(chain.delay_ms.load(Ordering::SeqCst)).await;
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

/// The collections subgraph behind the curation repair's tests: its
/// deployment, the block it answers `_meta` at (number, hash), whether it
/// reports indexing errors, its curations (GraphQL shape, by id), the
/// block hashes it names by height, and how it misbehaves.
#[derive(Default)]
struct GraphChain {
    /// When its delayed replies are due.
    due: Due,
    /// A height whose `_meta` it refuses, with GraphQL errors, in any
    /// query naming it (0: none).
    refuse_height: std::sync::atomic::AtomicU64,
    /// Every `_meta` by height refused, as a gateway in an outage does.
    refuse_heights: std::sync::atomic::AtomicBool,
    /// Every `_meta` by height answered with a null hash, as graph-node
    /// has answered.
    null_hashes: std::sync::atomic::AtomicBool,
    /// A successor's arrival right before a pin read is refused, once:
    /// the walk's epoch raised and [`SUCCESSOR`] written.
    before_refusal: std::sync::Mutex<Option<PgPool>>,
    /// Statements run once, as the next read at a hash arrives, before
    /// it is answered or fails: another worker's writes in the middle of
    /// this attempt's read.
    meanwhile: std::sync::Mutex<Option<(PgPool, Vec<String>)>>,
    deployment: String,
    at: (i64, String),
    errors: bool,
    curations: Vec<Value>,
    hashes: HashMap<i64, String>,
    /// The deployment and the indexing errors its `_meta` by height
    /// reports, when not `deployment` and `errors`.
    numbered: Option<(String, bool)>,
    /// How a curations page comes back broken: `"no list"`, `"out of
    /// order"` or `"unidentifiable"` (a curation whose id names no event).
    page_fault: std::sync::Mutex<Option<&'static str>>,
    /// Older blocks (number, hash) it also answers at, as a subgraph
    /// that has indexed past them does.
    also: Vec<(i64, String)>,
    /// Milliseconds each `_meta` by height takes.
    numbered_delay: std::sync::atomic::AtomicU64,
    /// Milliseconds every answer takes.
    read_delay: std::sync::atomic::AtomicU64,
    stall: std::sync::atomic::AtomicBool,
    fail: std::sync::atomic::AtomicBool,
    calls: std::sync::Mutex<usize>,
}

async fn graph_rpc(chain: GraphChain) -> (String, Arc<GraphChain>) {
    use axum::{Json, extract::State, response::IntoResponse, routing::post};
    use std::sync::atomic::Ordering;
    async fn handle(
        State(chain): State<Arc<GraphChain>>,
        Json(body): Json<Value>,
    ) -> axum::response::Response {
        *chain.calls.lock().unwrap() += 1;
        if body["query"]
            .as_str()
            .is_some_and(|q| q.contains("block: { hash: $h }"))
        {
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
        chain
            .due
            .wait(chain.read_delay.load(Ordering::SeqCst))
            .await;
        if chain.stall.load(Ordering::SeqCst) {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }
        if chain.fail.load(Ordering::SeqCst) {
            return axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        let query = body["query"].as_str().unwrap_or_default();
        let refused = chain.refuse_height.load(Ordering::SeqCst);
        if (refused != 0 && query.contains(&format!("b{refused}:")))
            || (chain.refuse_heights.load(Ordering::SeqCst)
                && query.contains("_meta(block: { number:"))
        {
            return Json(json!({ "errors": [{ "message": "historical block unavailable" }] }))
                .into_response();
        }
        let vars = &body["variables"];
        // The block a query is answered at: the one it names by hash,
        // if served, else the newest.
        let at = if query.contains("block: { hash: $h }") {
            let asked = vars["h"].as_str().unwrap_or_default();
            match std::iter::once(&chain.at)
                .chain(&chain.also)
                .find(|(_, hash)| hash == asked)
            {
                Some(at) => at.clone(),
                None => {
                    let successor = chain.before_refusal.lock().unwrap().take();
                    if let Some(pool) = successor {
                        for statement in [RAISE_EPOCH, SUCCESSOR] {
                            sqlx::query(statement).execute(&pool).await.unwrap();
                        }
                    }
                    return Json(json!({ "errors": [{ "message": "block not found" }] }))
                        .into_response();
                }
            }
        } else {
            chain.at.clone()
        };
        let meta = || {
            json!({ "deployment": chain.deployment, "hasIndexingErrors": chain.errors,
                    "block": { "number": at.0, "hash": at.1 } })
        };
        let data = if query.contains("curations(") {
            let last = vars["last"].as_str().unwrap_or_default();
            let n = usize::try_from(vars["n"].as_u64().unwrap_or(1000)).unwrap();
            let mut page: Vec<Value> = chain
                .curations
                .iter()
                .filter(|c| c["id"].as_str().unwrap() > last)
                .take(n)
                .cloned()
                .collect();
            match *chain.page_fault.lock().unwrap() {
                Some("no list") => {
                    return Json(json!({ "data": { "_meta": meta(), "curations": null } }))
                        .into_response();
                }
                Some("out of order") => page.reverse(),
                Some("unidentifiable") => page.push(json!({ "id": "zz-not-a-curation" })),
                _ => {}
            }
            json!({ "_meta": meta(), "curations": page })
        } else if query.contains("block: { hash: $h }") || query.contains("_meta {") {
            json!({ "_meta": meta() })
        } else {
            chain
                .due
                .wait(chain.numbered_delay.load(Ordering::SeqCst))
                .await;
            let mut out = serde_json::Map::new();
            for part in query.split("b").skip(1) {
                let Some(n) = part
                    .split(':')
                    .next()
                    .and_then(|n| n.trim().parse::<i64>().ok())
                else {
                    continue;
                };
                out.insert(
                    format!("b{n}"),
                    match chain.hashes.get(&n) {
                        Some(hash) => {
                            let (deployment, errors) = chain
                                .numbered
                                .clone()
                                .unwrap_or((chain.deployment.clone(), chain.errors));
                            let hash = (!chain.null_hashes.load(Ordering::SeqCst)).then_some(hash);
                            json!({ "deployment": deployment, "hasIndexingErrors": errors,
                                    "block": { "number": n, "hash": hash } })
                        }
                        None => json!({ "block": null }),
                    },
                );
            }
            Value::Object(out)
        };
        Json(json!({ "data": data })).into_response()
    }
    let chain = Arc::new(chain);
    let app = axum::Router::new()
        .route("/", post(handle))
        .with_state(chain.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, chain)
}

/// The pinned checkpoint of the repair's tests: a collections walk
/// window end past every fixture log, at or below the finalized block.
const PIN: (i64, &str) = (
    97_900_000,
    "0x00000000000000000000000000000000000000000000000000000000000ab1e5",
);

/// The fixture's subgraph curations in the subgraph's GraphQL shape,
/// sorted by id as the subgraph pages them.
fn graph_curations(fixture: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = fixture["curations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            json!({ "id": c["id"], "txHash": c["txHash"], "isApproved": c["isApproved"],
                    "timestamp": c["timestamp"], "curator": { "id": c["curator"] },
                    "collection": { "id": c["collection"] } })
        })
        .collect();
    out.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    out
}

/// The real fixture walked before `collection_event_tx` existed: its
/// events without rows, the collections cursor bound and its checkpoint
/// at [`PIN`].
async fn pre_upgrade(pool: &PgPool, fixture: &Value) {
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
    sqlx::query(
        "INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time) \
             VALUES ('collections', 'matic', $1, $2, 0)",
    )
    .bind(PIN.0)
    .bind(PIN.1)
    .execute(pool)
    .await
    .unwrap();
}

fn graph_of(fixture: &Value) -> GraphChain {
    GraphChain {
        deployment: "QmDeployment".into(),
        at: (PIN.0, PIN.1.into()),
        curations: graph_curations(fixture),
        ..Default::default()
    }
}

/// The repair's scan id.
async fn scan_id(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT scan_id FROM shop.curation_attestation")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The reasons recorded for the disagreements, by event.
async fn reasons(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT reason FROM shop.curation_disagreement ORDER BY block_number, log_index",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

/// Another worker's scan, 99, after two failures in a row, backed off a
/// minute, with no search mark.
const SUCCESSOR: &str = "INSERT INTO shop.curation_attestation (network, scan_id, failures, retry_after) \
                             VALUES ('matic', 99, 2, timezone('UTC', now()) + interval '1 minute') \
                             ON CONFLICT (network) DO UPDATE SET scan_id = 99, pin_below = NULL, failures = 2, \
                                 retry_after = EXCLUDED.retry_after";

/// A rewind's mark on the collections walk: its epoch raised.
const RAISE_EPOCH: &str = "INSERT INTO shop.collection_walk (network, epoch) VALUES ('matic', 1) \
         ON CONFLICT (network) DO UPDATE SET epoch = shop.collection_walk.epoch + 1";

async fn counts(pool: &PgPool) -> curations::RepairCounts {
    let mut conn = pool.acquire().await.unwrap();
    curations::repair_counts(&mut conn, 137, 97_895_000)
        .await
        .unwrap()
}

async fn disagreements(pool: &PgPool) -> Vec<(i64, i32)> {
    sqlx::query_as("SELECT block_number, log_index FROM shop.curation_disagreement ORDER BY 1, 2")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// Both stacks agree: each candidate the walk stored before the table
/// gets its row, resolved, with the walk's own hash and the subgraph's
/// curator, page by page; OLDER's curation, whose event is no candidate
/// here, is ignored.
#[tokio::test]
async fn the_repair_writes_what_the_subgraph_and_the_chain_agree_on() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    let walked: Vec<(i64, i32, String)> = sqlx::query_as(
        "SELECT block_number, log_index, tx_hash FROM shop.collection_event_tx ORDER BY 1, 2",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    sqlx::query("DELETE FROM shop.collection_event")
        .execute(&pool)
        .await
        .unwrap();
    pre_upgrade(&pool, &fixture).await;
    assert_eq!(counts(&pool).await.rowless, 3);
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    let done = repair(&pool, &rpc_url, &graph_url, 2).await;
    assert_eq!((done.confirmed, done.disagreed), (3, 0), "{done:?}");
    let repaired: Vec<(i64, i32, String)> = sqlx::query_as(
        "SELECT block_number, log_index, tx_hash FROM shop.collection_event_tx WHERE resolved ORDER BY 1, 2",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let candidates: Vec<(i64, i32, String)> = walked
        .into_iter()
        .filter(|(b, ..)| [97_732_792, 97_780_435].contains(b))
        .collect();
    assert_eq!(repaired, candidates);
    assert_eq!(counts(&pool).await, curations::RepairCounts::default());
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 2).await,
        Default::default()
    );
}

/// Another branch's log at an event's position (the same payload under
/// another transaction), or a curator the chain's transaction does not
/// name: no row, a recorded disagreement, and the collection unknown.
#[tokio::test]
async fn the_repair_writes_nothing_the_stacks_disagree_on() {
    let fixture = curation_fixture();
    for case in ["another transaction", "another curator"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut logs = curation_logs_of(&fixture);
        let mut txs = fixture["transactions"].clone();
        let later = fixture_hash(&fixture, "0x3c860d157e");
        if case == "another transaction" {
            let foreign = format!("0x{:064x}", 12_345);
            for l in &mut logs {
                if hex_field(l, "blockNumber") == Some(97_780_435) {
                    l["transactionHash"] = json!(foreign);
                }
            }
            txs[&foreign] = txs[&later].clone();
        } else {
            txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
            txs[&later]["from"] = json!(format!("0x{:040x}", 0xbad));
        }
        let (rpc_url, _) = curation_rpc(txs, logs).await;
        let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!((done.confirmed, done.disagreed), (2, 1), "{case}: {done:?}");
        assert_eq!(disagreements(&pool).await, [(97_780_435, 8)], "{case}");
        // Both observations, the chain's and the subgraph's.
        let reason = reasons(&pool).await.remove(0);
        let observed = if case == "another transaction" {
            [format!("0x{:064x}", 12_345), later.clone()]
        } else {
            [later.clone(), subgraph_curation(&fixture, "-8").curator]
        };
        for seen in observed {
            assert!(reason.contains(&seen), "{case}: {reason} lacks {seen}");
        }
        assert!(reason.starts_with("contradicts:"), "{case}: {reason}");
        assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None, "{case}");
        assert_eq!(
            latest_at(&pool, CREATED, 97_780_000).await,
            Some(Some(subgraph_curation(&fixture, "-9"))),
            "{case}"
        );
    }
}

/// A curation that names another block time for the event's collection
/// and log index is no match: the event stays without a row, and once
/// the subgraph proves its height, the negatives check reads the chain's
/// curator against no curation, a disagreement. One whose approval
/// contradicts the event is a disagreement.
#[tokio::test]
async fn the_repair_matches_a_curation_to_one_event_only() {
    let fixture = curation_fixture();
    let block_hash = curation_logs_of(&fixture)
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    for case in [
        "another time",
        "another time, its height proven",
        "another approval",
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        for c in &mut graph.curations {
            if c["id"].as_str().unwrap().ends_with("-8") {
                match case {
                    "another approval" => c["isApproved"] = json!(false),
                    _ => c["timestamp"] = json!("1795376124"),
                }
            }
        }
        if case == "another time, its height proven" {
            graph.hashes.insert(97_780_435, block_hash.clone());
        }
        let (graph_url, _) = graph_rpc(graph).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(done.confirmed, 2, "{case}: {done:?}");
        assert_eq!(counts(&pool).await.rowless, 1, "{case}");
        let why = reasons(&pool).await;
        match case {
            "another time" => assert!(why.is_empty(), "{case}: {why:?}"),
            "another time, its height proven" => assert!(
                matches!(why.as_slice(), [r] if r.starts_with("contradicts:")
                    && r.ends_with("has no curation of this event")),
                "{case}: {why:?}"
            ),
            _ => assert_eq!(why.len(), 1, "{case}: {why:?}"),
        }
    }
}

/// A subgraph that answers at another block, from another deployment
/// mid-scan, or with indexing errors, attests nothing: no row, and the
/// repair backs off on its own.
#[tokio::test]
async fn the_repair_trusts_only_the_pinned_view() {
    let fixture = curation_fixture();
    for case in ["another block", "indexing errors"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        match case {
            "another block" => graph.at.0 += 1,
            _ => graph.errors = true,
        }
        let (graph_url, _) = graph_rpc(graph).await;
        assert_eq!(
            repair(&pool, &rpc_url, &graph_url, 1000).await,
            Default::default(),
            "{case}"
        );
        assert_eq!(counts(&pool).await.rowless, 3, "{case}");
        let backed_off: bool = sqlx::query_scalar(
            "SELECT coalesce(bool_and(retry_after > timezone('UTC', now())), false) FROM shop.curation_attestation",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(backed_off || case == "another block", "{case}");
    }
}

/// A candidate whose transaction calls no committee function has no
/// curation in the subgraph: once the scan is done, the subgraph's own
/// block hash at its height must be the chain's, and the event is then
/// resolved with no curator, so its collection reads as known. Another
/// block hash leaves it unknown; a committee transaction the subgraph has
/// no curation for is a disagreement.
#[tokio::test]
async fn the_repair_settles_a_noncommittee_event_against_the_subgraphs_block() {
    let fixture = curation_fixture();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    let block_hash = curation_logs_of(&fixture)
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    for case in ["same block", "another block", "a committee call"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        if case != "a committee call" {
            txs[&later]["input"] = json!("0xa9059cbb");
        }
        let (rpc_url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        graph
            .curations
            .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
        graph.hashes.insert(
            97_780_435,
            if case == "another block" {
                format!("0x{:064x}", 1)
            } else {
                block_hash.clone()
            },
        );
        let (graph_url, _) = graph_rpc(graph).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        let newest = latest_at(&pool, CREATED, 97_895_000).await;
        match case {
            "same block" => {
                assert_eq!((done.confirmed, done.negatives), (2, 1), "{done:?}");
                assert_eq!(newest, Some(Some(subgraph_curation(&fixture, "-9"))));
            }
            "another block" => {
                assert_eq!(
                    (done.confirmed, done.negatives, done.disagreed),
                    (2, 0, 1),
                    "{done:?}"
                );
                assert_eq!(newest, None);
            }
            _ => {
                assert_eq!(
                    (done.confirmed, done.negatives, done.disagreed),
                    (2, 0, 1),
                    "{done:?}"
                );
                assert_eq!(newest, None);
            }
        }
    }
}

/// A rewind (the walk's epoch raised) between the confirmation's reads and
/// its save writes nothing, and the next attempt, on the new epoch,
/// confirms; two events of one transaction are each confirmed on their
/// own log, so one without its log stays without a row.
#[tokio::test]
async fn the_repair_is_fenced_by_the_walk_and_by_each_events_log() {
    let fixture = curation_fixture();
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    *chain.meanwhile.lock().unwrap() = Some((
        pool.clone(),
        vec![
            "INSERT INTO shop.collection_walk (network, epoch) VALUES ('matic', 1) \
                  ON CONFLICT (network) DO UPDATE SET epoch = shop.collection_walk.epoch + 1"
                .into(),
        ],
    ));
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 0);
    assert_eq!(
        counts(&pool).await.rowless,
        3,
        "nothing written under the old epoch"
    );
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 3);

    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let logs: Vec<Value> = curation_logs_of(&fixture)
        .into_iter()
        .filter(|l| {
            !(hex_field(l, "blockNumber") == Some(97_732_792)
                && hex_field(l, "logIndex") == Some(9))
        })
        .collect();
    let (rpc_url, _) = curation_rpc(fixture["transactions"].clone(), logs).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    let done = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!((done.confirmed, done.disagreed), (2, 1), "{done:?}");
    assert_eq!(disagreements(&pool).await, [(97_732_792, 9)]);
}

/// The repair's failures are its own: a subgraph that stalls or fails
/// costs the attempt at most its budget and backs the repair off, while
/// the gate goes on; once due again, a working subgraph completes it.
/// Without a subgraph, the repair does nothing.
#[tokio::test]
async fn the_repair_backs_off_on_its_own_and_resumes() {
    let fixture = curation_fixture();
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    assert_eq!(
        super::super::curation_attestation::attest(
            &pool,
            &Rpc::at(&http, &rpc_url),
            None,
            FINALIZED
        )
        .await
        .unwrap(),
        Default::default()
    );
    let (graph_url, graph) = graph_rpc(graph_of(&fixture)).await;
    graph.stall.store(true, std::sync::atomic::Ordering::SeqCst);
    let started = std::time::Instant::now();
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    assert!(
        started.elapsed() < std::time::Duration::from_secs(4),
        "{:?}",
        started.elapsed()
    );
    let calls = *graph.calls.lock().unwrap();
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    assert_eq!(
        *graph.calls.lock().unwrap(),
        calls,
        "backed off: not asked again"
    );
    graph
        .stall
        .store(false, std::sync::atomic::Ordering::SeqCst);
    graph.fail.store(true, std::sync::atomic::Ordering::SeqCst);
    sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
        .execute(&pool)
        .await
        .ok();
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    graph.fail.store(false, std::sync::atomic::Ordering::SeqCst);
    sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
        .execute(&pool)
        .await
        .ok();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 3);
}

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

/// Two curations attesting one event on different pages of the pinned
/// view: no attestation is visible before the whole view is read, so a
/// reader between the pages, and after a restart, sees the collection
/// unknown; the event is one disagreement, and a scan read again keeps it
/// one.
#[tokio::test]
async fn conflicting_attestations_across_pages_stay_one_disagreement() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let mut graph = graph_of(&fixture);
    let original = graph
        .curations
        .iter()
        .find(|c| c["id"].as_str().unwrap().ends_with("-8"))
        .unwrap()
        .clone();
    let mut twin = original.clone();
    // Its hash sorts after the original's, so "the first one wins"
    // would publish the original.
    let other = format!("0x{}", "f".repeat(64));
    twin["id"] = json!(format!("{CREATED}-{other}-8"));
    twin["txHash"] = json!(other);
    graph.curations.push(twin);
    graph
        .curations
        .sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let (graph_url, _) = graph_rpc(graph).await;
    // One page an attempt: the original on the first, the twin on a
    // later one.
    let first = repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await;
    assert_eq!((first.pages, first.confirmed), (1, 0));
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        None,
        "between pages"
    );
    let second = repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await;
    assert_eq!((second.pages, second.confirmed), (1, 0));
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        None,
        "after a restart"
    );
    let rest = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!((rest.confirmed, rest.disagreed), (2, 1), "{rest:?}");
    assert_eq!(disagreements(&pool).await, [(97_780_435, 8)]);
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
    assert_eq!(
        counts(&pool).await.rowless,
        1,
        "the disputed event stays row-less"
    );
    // The scan read again, at a new pin: still one disagreement.
    sqlx::query(
        "UPDATE shop.curation_attestation SET negatives_at = timezone('UTC', now()) - interval '2 days'",
    )
    .execute(&pool)
    .await
    .unwrap();
    repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!(disagreements(&pool).await, [(97_780_435, 8)]);
    // The subgraph corrected: the next scan stages one curation of the
    // event, nothing of the last scan's, and confirms it.
    sqlx::query(
        "UPDATE shop.curation_attestation SET negatives_at = timezone('UTC', now()) - interval '2 days'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    let done = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!((done.confirmed, done.disagreed), (1, 0), "{done:?}");
    assert!(disagreements(&pool).await.is_empty());
}

/// The startup check: only a node that owns the Polygon catalogue
/// without a collections subgraph warns, and only while row-less
/// candidates remain (unresolved rows the resolver repairs itself),
/// naming both counts.
#[tokio::test]
async fn the_startup_check_names_the_debt_of_an_owner_without_a_subgraph() {
    use super::super::curation_attestation::{source_warning_due, warn_without_source};
    assert!(source_warning_due(true, None));
    assert!(source_warning_due(true, Some("")));
    assert!(!source_warning_due(true, Some("https://subgraph.example")));
    assert!(!source_warning_due(false, None));
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    assert_eq!(warn_without_source(&pool).await, None, "no debt");
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
        .await
        .unwrap();
    drop(conn);
    assert_eq!(
        warn_without_source(&pool).await,
        None,
        "unresolved only: the resolver repairs them over the RPC"
    );
    sqlx::query("DELETE FROM shop.collection_event_tx")
        .execute(&pool)
        .await
        .unwrap();
    let rowless = warn_without_source(&pool).await.unwrap();
    assert_eq!(
        (rowless.rowless, rowless.unresolved),
        (3, 0),
        "row-less only"
    );
}

/// The pre-upgrade window follows the chain the walk is bound to: a
/// block below mainnet's rescue start is debt on 137, and none on Amoy,
/// whose own walk starts below it and wrote the row itself.
#[tokio::test]
async fn the_repair_window_follows_the_walked_chain() {
    use super::super::curation_attestation::warn_without_source;
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    sqlx::query(
        "INSERT INTO shop.collection_event \
                 (network, block_number, log_index, block_time, kind, contract_address, flag) \
             VALUES ('matic', 10000000, 0, 1, 'set_approved', $1, true)",
    )
    .bind(CREATED)
    .execute(&pool)
    .await
    .unwrap();
    let bound_to = |chain: i64| {
        let pool = pool.clone();
        async move {
            sqlx::query(
                "INSERT INTO shop.chain_cursor \
                         (indexer, network, start_block, last_block, full_history, chain_id) \
                     VALUES ('collections', 'matic', 1, 10000000, true, $1) \
                     ON CONFLICT (indexer, network) DO UPDATE SET chain_id = EXCLUDED.chain_id",
            )
            .bind(chain)
            .execute(&pool)
            .await
            .unwrap();
            warn_without_source(&pool).await
        }
    };
    assert_eq!(bound_to(137).await.map(|c| c.rowless), Some(1));
    assert_eq!(
        bound_to(80_002).await,
        None,
        "Amoy's walk starts below that block and wrote its row"
    );
}

/// A curation the repair cannot read is never taken for an absent one.
/// One whose id still names an event disputes that event, so a
/// well-formed curation of it on another page publishes nothing. A page
/// without a curations list, out of id order, or with a curation that
/// names no event is no page: the scan keeps its position and backs off,
/// and goes on once the subgraph answers whole again.
#[tokio::test]
async fn an_unreadable_curation_is_never_taken_for_an_absent_one() {
    let fixture = curation_fixture();
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let mut graph = graph_of(&fixture);
    let mut twin = graph
        .curations
        .iter()
        .find(|c| c["id"].as_str().unwrap().ends_with("-8"))
        .unwrap()
        .clone();
    // Well-formed but for its curator, on a later page than the original.
    let other = format!("0x{}", "f".repeat(64));
    twin["id"] = json!(format!("{CREATED}-{other}-8"));
    twin["txHash"] = json!(other);
    twin["curator"] = Value::Null;
    graph.curations.push(twin);
    graph
        .curations
        .sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let (graph_url, _) = graph_rpc(graph).await;
    repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await;
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
    let rest = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!((rest.confirmed, rest.disagreed), (2, 1), "{rest:?}");
    assert_eq!(disagreements(&pool).await, [(97_780_435, 8)]);
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
    let reason = reasons(&pool).await.remove(0);
    assert!(
        reason.starts_with("malformed:") && reason.contains("no curator"),
        "{reason}"
    );

    for fault in ["no list", "out of order", "unidentifiable"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (graph_url, graph) = graph_rpc(graph_of(&fixture)).await;
        *graph.page_fault.lock().unwrap() = Some(fault);
        assert_eq!(
            repair(&pool, &rpc_url, &graph_url, 1000).await,
            Default::default(),
            "{fault}"
        );
        let (last_id, backed_off): (String, bool) = sqlx::query_as(
            "SELECT last_id, retry_after > timezone('UTC', now()) FROM shop.curation_attestation",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((last_id.as_str(), backed_off), ("", true), "{fault}");
        assert_eq!(counts(&pool).await.rowless, 3, "{fault}");
        *graph.page_fault.lock().unwrap() = None;
        sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed,
            3,
            "{fault}"
        );
    }
}

/// A scan belongs to the walk it was pinned on. Once a rewind raises the
/// walk's epoch, what the scan read is no longer used and a new scan is
/// pinned: here at a checkpoint the subgraph does not serve, so nothing
/// is confirmed from the old view; with the checkpoint served again, the
/// new scan completes. An event replaced at its position with another
/// block time while it was confirmed gets no row.
#[tokio::test]
async fn a_scan_is_bound_to_the_walk_it_was_pinned_on() {
    let fixture = curation_fixture();
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await.pages,
        1
    );
    let checkpoint = "UPDATE shop.chain_checkpoint SET block_hash = $1 \
                          WHERE indexer = 'collections' AND network = 'matic'";
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(checkpoint)
        .bind(format!("0x{:064x}", 7))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(RAISE_EPOCH).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    let done = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!(done.confirmed, 0, "the old pin confirmed: {done:?}");
    assert_eq!(counts(&pool).await.rowless, 3);
    sqlx::query(checkpoint)
        .bind(PIN.1)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1).await.confirmed, 3);

    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    *chain.meanwhile.lock().unwrap() = Some((
        pool.clone(),
        vec![
            "UPDATE shop.collection_event SET block_time = block_time + 1 \
                 WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8"
                .into(),
        ],
    ));
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
    assert_eq!(done.confirmed, 2, "{done:?}");
    let replaced: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM shop.collection_event_tx \
                            WHERE block_number = 97780435 AND log_index = 8)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!replaced, "a row for the replaced event");

    // Another attempt pins meanwhile: this one writes nothing, and the
    // next goes on with the scan now current.
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    // The other pin covers the same candidates, under its own scan id.
    *chain.meanwhile.lock().unwrap() = Some((
        pool.clone(),
        vec![
            "UPDATE shop.curation_attestation SET scan_id = scan_id + 1".into(),
            "UPDATE shop.curation_attestation_covered SET scan_id = scan_id + 1".into(),
        ],
    ));
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 0);
    assert_eq!(counts(&pool).await.rowless, 3);
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 3);

    // An event stored past the pin once the scan began is no candidate of
    // this scan: the curation it shares a key with attests only the
    // event in the view.
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await.pages,
        1
    );
    sqlx::query(
        "INSERT INTO shop.collection_event (network, block_number, log_index, block_time, kind, \
                 contract_address, item_id, account, previous_account, flag, amount, max_supply, rarity, \
                 beneficiary, metadata, content_hash) \
             SELECT network, 97920000, log_index, block_time, kind, contract_address, item_id, account, \
                    previous_account, flag, amount, max_supply, rarity, beneficiary, metadata, '0xfeed' \
             FROM shop.collection_event WHERE block_number = 97732792 AND log_index = 9",
    )
    .execute(&pool)
    .await
    .unwrap();
    let past: Vec<(i64, i32)> = {
        let mut conn = pool.acquire().await.unwrap();
        curations::rowless_candidates(&mut conn, 137, FINALIZED as i64, 10)
            .await
            .unwrap()
            .into_iter()
            .map(|c| (c.block_number, c.log_index))
            .filter(|(b, _)| *b > PIN.0)
            .collect()
    };
    assert_eq!(past, [(97_920_000, 9)], "the copy is a candidate");
    let done = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!((done.confirmed, done.disagreed), (3, 0), "{done:?}");
    assert!(disagreements(&pool).await.is_empty());
}

/// The negatives check proves its own view: a block hash from another
/// deployment, from one with indexing errors, or a malformed one settles
/// nothing. The event stays unknown, with no disagreement, and is tried
/// again on its own backoff.
#[tokio::test]
async fn the_negatives_check_proves_its_own_view() {
    let fixture = curation_fixture();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    let block_hash = curation_logs_of(&fixture)
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    for case in ["another deployment", "indexing errors", "a malformed hash"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        txs[&later]["input"] = json!("0xa9059cbb");
        let (rpc_url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        graph
            .curations
            .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
        graph.hashes.insert(
            97_780_435,
            match case {
                "a malformed hash" => block_hash[..40].to_string(),
                _ => block_hash.clone(),
            },
        );
        graph.numbered = match case {
            "another deployment" => Some(("QmForeign".into(), false)),
            "indexing errors" => Some(("QmDeployment".into(), true)),
            _ => None,
        };
        let (graph_url, _) = graph_rpc(graph).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(
            (done.confirmed, done.negatives, done.disagreed),
            (2, 0, 0),
            "{case}: {done:?}"
        );
        assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None, "{case}");
        assert!(disagreements(&pool).await.is_empty(), "{case}");
        let (checked, deferred): (bool, i64) = sqlx::query_as(
            "SELECT (SELECT negatives_at IS NOT NULL FROM shop.curation_attestation), \
                        (SELECT count(*) FROM shop.curation_attestation_retry \
                         WHERE block_number = 97780435 AND log_index = 8)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((checked, deferred), (false, 1), "{case}");
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        let checked: bool =
            sqlx::query_scalar("SELECT negatives_at IS NOT NULL FROM shop.curation_attestation")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!checked, "{case}: checked with a negative deferred");
        // Never proven, it still lets the next scan come: a day after
        // this one ended.
        sqlx::query(
            "UPDATE shop.curation_attestation \
                 SET finished_at = timezone('UTC', now()) - interval '2 days'",
        )
        .execute(&pool)
        .await
        .unwrap();
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        let scan: i64 = sqlx::query_scalar("SELECT scan_id FROM shop.curation_attestation")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(scan, 2, "{case}: no new scan");
    }
}

/// Evidence missing for some events holds back no other. Positives whose
/// transaction the endpoint cannot give are deferred on their own
/// backoff, one event per round here, while a later positive, or an
/// independent negative, is settled in the same attempt. Not due, they
/// are not asked again; once due, they are read again and confirmed.
#[tokio::test]
async fn missing_evidence_holds_back_no_other_event() {
    let fixture = curation_fixture();
    let earlier = fixture_hash(&fixture, "0xeb17cbedea");
    let later = fixture_hash(&fixture, "0x3c860d157e");
    let block_hash = curation_logs_of(&fixture)
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    for case in ["a later positive", "a negative"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        let mut graph = graph_of(&fixture);
        if case == "a negative" {
            txs[&later]["input"] = json!("0xa9059cbb");
            graph
                .curations
                .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
            graph.hashes.insert(97_780_435, block_hash.clone());
        }
        let whole = txs.clone();
        txs.as_object_mut().unwrap().remove(&earlier);
        let (rpc_url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
        let (graph_url, _) = graph_rpc(graph).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1).await;
        assert_eq!(
            (done.confirmed + done.negatives, done.disagreed),
            (1, 0),
            "{case}: {done:?}"
        );
        let settled: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM shop.collection_event_tx \
                                WHERE block_number = 97780435 AND log_index = 8 AND resolved)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(settled, "{case}: held back");
        let deferred: Vec<(i64, i32, i32)> = sqlx::query_as(
            "SELECT block_number, log_index, attempts FROM shop.curation_attestation_retry \
                 ORDER BY 1, 2",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            deferred,
            [(97_732_792, 9, 1), (97_732_792, 10, 1)],
            "{case}"
        );
        assert!(disagreements(&pool).await.is_empty(), "{case}");
        let asked = chain.asked.lock().unwrap().len();
        assert_eq!(
            repair(&pool, &rpc_url, &graph_url, 1).await,
            Default::default(),
            "{case}: not due"
        );
        assert_eq!(
            chain.asked.lock().unwrap().len(),
            asked,
            "{case}: asked again before due"
        );
        sqlx::query(
            "UPDATE shop.curation_attestation_retry \
                 SET retry_after = timezone('UTC', now()) - interval '1 second'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE shop.curation_attestation SET debt_checked_at = NULL")
            .execute(&pool)
            .await
            .unwrap();
        let (rpc_url, _) = curation_rpc(whole, curation_logs_of(&fixture)).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1).await;
        assert_eq!(done.confirmed, 2, "{case}: {done:?}");
        assert_eq!(counts(&pool).await.rowless, 0, "{case}");
    }

    // The least tried first: an event tried five times waits behind the
    // fresh ones.
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 5).await.pages,
        5
    );
    sqlx::query(
        "INSERT INTO shop.curation_attestation_retry (network, block_number, log_index, attempts, retry_after) \
             VALUES ('matic', 97732792, 9, 5, timezone('UTC', now()) - interval '1 second')",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1).await.confirmed, 3);
    assert_eq!(
        *chain.asked.lock().unwrap(),
        [97_732_792, 97_780_435, 97_732_792]
    );
}

/// A disagreement is not final. The next scan reads the event again:
/// while the stacks still disagree it stays one disagreement, and once
/// they agree its row is written and the disagreement cleared with it.
/// Before the next scan is due, it stands untouched.
#[tokio::test]
async fn a_disagreement_is_read_again_by_the_next_scan() {
    let fixture = curation_fixture();
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (good, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let mut txs = fixture["transactions"].clone();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
    txs[&later]["from"] = json!(OLDER);
    let (bad, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(repair(&pool, &bad, &graph_url, 1000).await.disagreed, 1);
    assert_eq!(
        repair(&pool, &good, &graph_url, 1000).await,
        Default::default(),
        "not due"
    );
    assert_eq!(disagreements(&pool).await, [(97_780_435, 8)]);
    let due = "UPDATE shop.curation_attestation \
                   SET negatives_at = timezone('UTC', now()) - interval '2 days', debt_checked_at = NULL";
    sqlx::query(due).execute(&pool).await.unwrap();
    assert_eq!(repair(&pool, &bad, &graph_url, 1000).await.disagreed, 1);
    assert_eq!(disagreements(&pool).await, [(97_780_435, 8)]);
    sqlx::query(due).execute(&pool).await.unwrap();
    let done = repair(&pool, &good, &graph_url, 1000).await;
    assert_eq!(done.confirmed, 1, "{done:?}");
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
    assert!(disagreements(&pool).await.is_empty());

    // So is a negative the subgraph's block contradicted.
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let block_hash = curation_logs_of(&fixture)
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    let mut txs = fixture["transactions"].clone();
    txs[&later]["input"] = json!("0xa9059cbb");
    let (rpc_url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let negative_at = |hash: String| {
        let mut graph = graph_of(&fixture);
        graph
            .curations
            .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
        graph.hashes.insert(97_780_435, hash);
        graph
    };
    let (wrong, _) = graph_rpc(negative_at(format!("0x{:064x}", 1))).await;
    assert_eq!(repair(&pool, &rpc_url, &wrong, 1000).await.disagreed, 1);
    sqlx::query(due).execute(&pool).await.unwrap();
    let (right, _) = graph_rpc(negative_at(block_hash)).await;
    let done = repair(&pool, &rpc_url, &right, 1000).await;
    assert_eq!((done.negatives, done.disagreed), (1, 0), "{done:?}");
    assert!(disagreements(&pool).await.is_empty());
}

/// The repair's budget bounds its database waits too. With its own state
/// locked by another session, an attempt returns within its budget,
/// holds no lock the walk needs meanwhile (a rewind takes the reads lock
/// and raises the epoch while the repair waits), and leaves no statement
/// waiting behind it. With the transactions table locked against
/// writes, its blocked write gives the reads lock back by the deadline.
#[tokio::test]
async fn a_blocked_database_costs_the_repair_its_budget_only() {
    use std::time::Duration;
    let fixture = curation_fixture();
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    let waiting = || async {
        let mut left = 0;
        for _ in 0..50 {
            left = sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM pg_stat_activity \
                     WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            if left == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        left
    };

    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.curation_attestation IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let held = tokio::time::timeout(
        Duration::from_millis(650),
        repair_within(
            &pool,
            &rpc_url,
            &graph_url,
            1000,
            usize::MAX,
            Duration::from_millis(100),
        ),
    )
    .await;
    assert_eq!(
        held.expect("a 100 ms repair held past 650 ms"),
        Default::default()
    );
    assert_eq!(waiting().await, 0, "the first repair still waits");
    // Observe the repair waiting on our table lock. A nonblocking
    // acquisition tests lock ownership independently of CI scheduling.
    let holder: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock)
        .await
        .unwrap();
    let rewind = async {
        let mut tx = pool.begin().await.unwrap();
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                let blocked: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
                         AND relation = 'shop.curation_attestation'::regclass
                         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                         AND $1 = ANY(pg_blocking_pids(pid)))",
                )
                .bind(holder)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
                if blocked {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("repair never waited on the curation attestation table lock");
        let free: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1, $2)")
            .bind(READS_LOCK)
            .bind(137_i32)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert!(free, "the blocked repair held the rewind lock");
        sqlx::query(RAISE_EPOCH).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
    };
    // The first attempt exercised the repair deadline. This attempt only
    // needs to stay blocked until the rewind commits. Drop it then and
    // release the table lock so PostgreSQL can drain the pending query.
    tokio::select! {
        done = repair_within(
            &pool, &rpc_url, &graph_url, 1000, usize::MAX, Duration::from_secs(10),
        ) => panic!("repair finished before the rewind committed: {done:?}"),
        result = tokio::time::timeout(Duration::from_secs(6), rewind) => {
            result.expect("rewind did not commit while the repair was blocked");
        }
    }
    lock.rollback().await.unwrap();
    assert_eq!(waiting().await, 0, "a repair statement still waits");

    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.collection_event_tx IN EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let done = tokio::time::timeout(
        Duration::from_millis(2000),
        repair_within(
            &pool,
            &rpc_url,
            &graph_url,
            1000,
            usize::MAX,
            Duration::from_millis(800),
        ),
    )
    .await
    .expect("an 800 ms repair held past 2 s");
    assert_eq!(done.confirmed, 0, "{done:?}");
    let mut free = false;
    for _ in 0..25 {
        let mut tx = pool.begin().await.unwrap();
        free = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1, $2)")
            .bind(READS_LOCK)
            .bind(137_i32)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        if free {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(free, "the blocked write still holds the reads lock");
    lock.rollback().await.unwrap();

    // With every connection of the pool taken, too.
    let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let taken = pool.acquire().await.unwrap();
    let held = tokio::time::timeout(
        Duration::from_millis(650),
        repair_within(
            &pool,
            &rpc_url,
            &graph_url,
            1000,
            usize::MAX,
            Duration::from_millis(100),
        ),
    )
    .await;
    drop(taken);
    assert_eq!(
        held.expect("a 100 ms repair held past 650 ms by the pool"),
        Default::default()
    );
}

/// The repair's status is one snapshot, and while the collections walk
/// has no cursor its debt is unknown (null), never zero.
#[tokio::test]
async fn the_repair_status_never_shows_an_unread_debt_as_none() {
    use super::super::curation_attestation::read_status as status;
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
        "disagreed",
        "deferred",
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
            read["disagreed"].clone()
        ),
        (json!(97_895_000), json!(3), json!(0)),
        "{read}"
    );
}

/// The candidates an attempt matches and the scan they are staged under
/// come from one walk. Here the walk moves (an event's block time
/// changed, the epoch raised, the checkpoint replaced) after the
/// candidates are read and before the walk is: that attempt pins
/// nothing, and the next scan, on the new walk, finds the subgraph's
/// curation at the old time no match, so the event stays unknown.
#[tokio::test]
async fn candidates_and_pin_come_from_one_walk() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let mut graph = graph_of(&fixture);
    graph.at.1 = format!("0x{:064x}", 1234);
    let replaced = graph.at.1.clone();
    let (graph_url, served) = graph_rpc(graph).await;
    let mut writer = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.chain_cursor IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *writer)
        .await
        .unwrap();
    let first = {
        let (pool, rpc_url, graph_url) = (pool.clone(), rpc_url.clone(), graph_url.clone());
        tokio::spawn(async move { repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await })
    };
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let waits: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_locks l \
                     WHERE l.relation = 'shop.chain_cursor'::regclass AND l.mode = 'AccessShareLock' \
                       AND NOT l.granted AND pg_backend_pid() = ANY (pg_blocking_pids(l.pid)))",
            )
            .fetch_one(&mut *writer)
            .await
            .unwrap();
            if waits {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the attempt reads the walk after its candidates");
    sqlx::query(
        "UPDATE shop.collection_event SET block_time = block_time + 1 \
             WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
    )
    .execute(&mut *writer)
    .await
    .unwrap();
    sqlx::query(RAISE_EPOCH)
        .execute(&mut *writer)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE shop.chain_checkpoint SET block_hash = $1 \
             WHERE network = 'matic' AND indexer = 'collections'",
    )
    .bind(&replaced)
    .execute(&mut *writer)
    .await
    .unwrap();
    writer.commit().await.unwrap();
    let first = first.await.unwrap();
    assert_eq!(first, Default::default(), "pinned on another walk");
    assert_eq!(
        *served.calls.lock().unwrap(),
        0,
        "a subgraph read spent on a walk that is gone"
    );
    let resumed = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!(resumed.confirmed, 2, "{resumed:?}");
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
}

/// A negatives round asks about no more blocks than the round size, as
/// the positives' rounds do: at one block a round, no request names two.
#[tokio::test]
async fn a_negatives_round_keeps_to_the_round_size() {
    use std::sync::atomic::Ordering;
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let logs = curation_logs_of(&fixture);
    let (earlier, later) = (
        fixture_hash(&fixture, "0xeb17cbedea"),
        fixture_hash(&fixture, "0x3c860d157e"),
    );
    let mut txs = fixture["transactions"].clone();
    let mut graph = graph_of(&fixture);
    // Every owed event a negative, in two blocks.
    for hash in [&earlier, &later] {
        txs[hash]["input"] = json!("0xa9059cbb");
    }
    graph.curations.retain(|c| {
        let tx = c["txHash"].as_str().unwrap().to_ascii_lowercase();
        tx != earlier && tx != later
    });
    for block in [97_732_792, 97_780_435] {
        let hash = logs
            .iter()
            .find(|l| hex_field(l, "blockNumber") == Some(block))
            .unwrap()["blockHash"]
            .as_str()
            .unwrap()
            .to_string();
        graph.hashes.insert(block, hash);
    }
    let (rpc_url, chain) = curation_rpc(txs, logs).await;
    let (graph_url, _) = graph_rpc(graph).await;
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 3);
    // The same negatives to settle again, one block a round.
    for statement in [
        "DELETE FROM shop.collection_event_tx WHERE block_number IN (97732792, 97780435)",
        "UPDATE shop.curation_attestation SET negatives_at = NULL, confirm_chunk = 1",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    chain.widest.store(0, Ordering::SeqCst);
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 3);
    assert_eq!(
        chain.widest.load(Ordering::SeqCst),
        1,
        "a request named more blocks than its round"
    );
}

/// A staged attestation names the event it matched (its block time and
/// approval): an event that no longer is that one is not confirmed on
/// it, and stays unknown, with no disagreement, until a scan attests it.
#[tokio::test]
async fn a_changed_event_is_not_confirmed_on_an_old_attestation() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await.pages,
        1
    );
    sqlx::query(
        "UPDATE shop.collection_event SET block_time = block_time + 1 \
             WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
    )
    .execute(&pool)
    .await
    .unwrap();
    let done = repair(&pool, &rpc_url, &graph_url, 1).await;
    assert_eq!((done.confirmed, done.disagreed), (2, 0), "{done:?}");
    assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None);
}

/// An endpoint that answers every request, slowly and without batches,
/// still gets the confirmation done, of positives and of negatives: the
/// network calls stop short of the deadline so what they read is saved,
/// and a round that settled nothing is halved for the next attempt. Its
/// replies take their time on a paused clock ([`on_replies`]).
#[tokio::test]
async fn a_slow_healthy_endpoint_still_makes_progress() {
    let fixture = curation_fixture();
    let logs = curation_logs_of(&fixture);
    for case in ["positives", "negatives"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        let mut graph = graph_of(&fixture);
        if case == "negatives" {
            for prefix in ["0xeb17cbedea", "0x3c860d157e"] {
                txs[&fixture_hash(&fixture, prefix)]["input"] = json!("0xa9059cbb");
            }
            graph
                .curations
                .retain(|c| !c["id"].as_str().unwrap().starts_with(CREATED));
            for block in [97_732_792, 97_780_435] {
                let hash = logs
                    .iter()
                    .find(|l| hex_field(l, "blockNumber") == Some(block))
                    .unwrap()["blockHash"]
                    .as_str()
                    .unwrap()
                    .to_string();
                graph.hashes.insert(block, hash);
            }
        }
        let (rpc_url, chain) = curation_rpc(txs, logs.clone()).await;
        let (graph_url, _) = graph_rpc(graph).await;
        let pages = graph_curations(&fixture)
            .iter()
            .filter(|c| case == "positives" || !c["id"].as_str().unwrap().starts_with(CREATED))
            .count();
        let staged = repair_pages(&pool, &rpc_url, &graph_url, 1, pages).await;
        assert_eq!((staged.pages, staged.confirmed), (pages, 0), "{case}");
        chain
            .batchless
            .store(true, std::sync::atomic::Ordering::SeqCst);
        chain
            .delay_ms
            .store(128, std::sync::atomic::Ordering::SeqCst);
        let mut passes = Vec::new();
        for _ in 0..5 {
            let done = on_replies(
                &[&chain.due],
                repair_within(
                    &pool,
                    &rpc_url,
                    &graph_url,
                    1000,
                    usize::MAX,
                    std::time::Duration::from_millis(480),
                ),
            )
            .await;
            passes.push(done.confirmed + done.negatives);
        }
        assert_eq!(counts(&pool).await.rowless, 0, "{case}: passes {passes:?}");
    }
}

/// Only a well-formed transaction that calls no committee function
/// proves a negative. A sender or an input that is not well-formed is
/// evidence missing (deferred); a committee call whose curator the rule
/// cannot read is a disagreement, whether the subgraph attests the event
/// or not.
#[tokio::test]
async fn only_a_wellformed_noncommittee_call_proves_a_negative() {
    let fixture = curation_fixture();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    let block_hash = curation_logs_of(&fixture)
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    for case in [
        "a malformed sender",
        "an input not hex",
        "an undecodable committee call",
        "an attested undecodable committee call",
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        match case {
            "a malformed sender" => {
                txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(96)));
                txs[&later]["from"] = json!("0x12");
            }
            "an input not hex" => txs[&later]["input"] = json!("0xzz"),
            _ => txs[&later]["input"] = json!("0x0c53c51c00"),
        }
        let (rpc_url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        if case != "an attested undecodable committee call" {
            graph
                .curations
                .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
        }
        graph.hashes.insert(97_780_435, block_hash.clone());
        let (graph_url, _) = graph_rpc(graph).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!((done.confirmed, done.negatives), (2, 0), "{case}: {done:?}");
        assert_eq!(latest_at(&pool, CREATED, 97_895_000).await, None, "{case}");
        let deferred: i64 =
            sqlx::query_scalar("SELECT count(*) FROM shop.curation_attestation_retry")
                .fetch_one(&pool)
                .await
                .unwrap();
        if case.contains("undecodable") {
            let reason = reasons(&pool).await.remove(0);
            assert!(reason.starts_with("malformed:"), "{case}: {reason}");
            assert_eq!(deferred, 0, "{case}");
        } else {
            assert!(disagreements(&pool).await.is_empty(), "{case}");
            assert_eq!(deferred, 1, "{case}");
        }
    }
}

/// A pin the subgraph no longer serves does not hold an unfinished scan
/// forever: after three failed attempts in a row the scan is pinned
/// again, at the newest checkpoint the subgraph serves, under a new scan
/// id with nothing staged, and completes.
#[tokio::test]
async fn a_pin_the_subgraph_no_longer_serves_is_replaced() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (old, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(repair_pages(&pool, &rpc_url, &old, 1, 1).await.pages, 1);
    let mut graph = graph_of(&fixture);
    graph.at = (PIN.0 + 1, format!("0x{:064x}", 98));
    sqlx::query(
        "INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time) \
             VALUES ('collections', 'matic', $1, $2, 0)",
    )
    .bind(graph.at.0)
    .bind(&graph.at.1)
    .execute(&pool)
    .await
    .unwrap();
    let (new, _) = graph_rpc(graph).await;
    let mut confirmed = Vec::new();
    for _ in 0..4 {
        sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
            .execute(&pool)
            .await
            .unwrap();
        confirmed.push(repair(&pool, &rpc_url, &new, 1000).await.confirmed);
    }
    assert_eq!(confirmed, [0, 0, 0, 3]);
    let (scan, block, failures): (i64, i64, i32) =
        sqlx::query_as("SELECT scan_id, block_number, failures FROM shop.curation_attestation")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((scan, block, failures), (2, PIN.0 + 1, 0));
}

/// A subgraph trailing the walk is pinned where it serves. After one
/// refusal, its indexed block takes the search past every checkpoint it
/// has not reached (five of them would use up an attempt's reads); one
/// it does not serve at that hash (another branch) gives way to the next
/// older covering checkpoint; and a search mark left under every
/// covering checkpoint starts the search again from the newest.
#[tokio::test]
async fn a_trailing_subgraph_is_pinned_where_it_serves() {
    let fixture = curation_fixture();
    for case in [
        "one newer unindexed",
        "five newer unindexed",
        "a newer one on another branch",
        "a search mark below every checkpoint",
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        let newer: Vec<(i64, String)> = match case {
            "one newer unindexed" => vec![(PIN.0 + 1, format!("0x{:064x}", 98))],
            "five newer unindexed" => (1..=5)
                .map(|i| (PIN.0 + i, format!("0x{:064x}", 90 + i)))
                .collect(),
            "a newer one on another branch" => {
                // The subgraph has indexed past the pin, at another
                // hash than the walk's checkpoint there.
                graph.also.push(graph.at.clone());
                graph.at = (PIN.0 + 1, format!("0x{:064x}", 77));
                vec![(PIN.0 + 1, format!("0x{:064x}", 78))]
            }
            _ => {
                // Left by an earlier search: nothing under it covers.
                sqlx::query(
                    "INSERT INTO shop.curation_attestation (network, pin_below) VALUES ('matic', $1)",
                )
                .bind(PIN.0)
                .execute(&pool)
                .await
                .unwrap();
                Vec::new()
            }
        };
        for (number, hash) in &newer {
            sqlx::query(
                "INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time) \
                     VALUES ('collections', 'matic', $1, $2, 0)",
            )
            .bind(number)
            .bind(hash)
            .execute(&pool)
            .await
            .unwrap();
        }
        let (graph_url, _) = graph_rpc(graph).await;
        let mut done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        if case == "a search mark below every checkpoint" {
            // That attempt starts the search again from the newest.
            assert_eq!(done, Default::default(), "{case}");
            sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
                .execute(&pool)
                .await
                .unwrap();
            done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        }
        assert_eq!(done.confirmed, 3, "{case}: {done:?}");
        let pinned: i64 = sqlx::query_scalar("SELECT block_number FROM shop.curation_attestation")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(pinned, PIN.0, "{case}");
    }
}

/// A negative whose three reads (the subgraph's block at its height, the
/// log, the transaction) do not fit one attempt still settles: the
/// height, once the subgraph proves it, is kept for the scan, so the
/// next attempt asks only the RPC.
#[tokio::test]
async fn a_slow_negative_keeps_its_proven_height() {
    use std::{sync::atomic::Ordering, time::Duration};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let logs = curation_logs_of(&fixture);
    let mut graph = graph_of(&fixture);
    graph
        .curations
        .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
    let hash = logs
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    graph.hashes.insert(97_780_435, hash);
    let mut txs = fixture["transactions"].clone();
    txs[&fixture_hash(&fixture, "0x3c860d157e")]["input"] = json!("0xa9059cbb");
    let (rpc_url, chain) = curation_rpc(txs, logs).await;
    let (graph_url, graph) = graph_rpc(graph).await;
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 1);
    // The negative to settle again, nothing of it kept, one block a
    // round, on a slow subgraph and a slow endpoint.
    for statement in [
        "DELETE FROM shop.collection_event_tx WHERE block_number = 97780435 AND log_index = 8",
        "DELETE FROM shop.curation_attestation_height",
        "UPDATE shop.curation_attestation SET negatives_at = NULL, confirm_chunk = 1",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    graph.numbered_delay.store(230, Ordering::SeqCst);
    chain.delay_ms.store(155, Ordering::SeqCst);
    let budget = Duration::from_millis(600);
    let attempt = async || {
        on_replies(
            &[&chain.due, &graph.due],
            repair_within(&pool, &rpc_url, &graph_url, 1000, usize::MAX, budget),
        )
        .await
    };
    attempt().await;
    let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.curation_attestation_height")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(kept, 1, "the proven height is kept");
    for _ in 0..4 {
        sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
            .execute(&pool)
            .await
            .unwrap();
        attempt().await;
    }
    assert_eq!(counts(&pool).await.rowless, 0);
}

/// A slow subgraph still gets pinned: the pin takes one subgraph read
/// when the newest covering checkpoint is served; and when it is not,
/// the search goes on in the next attempt under the refused one, so a
/// subgraph trailing the walk by a checkpoint is pinned too. Either way
/// the scan then completes.
#[tokio::test]
async fn a_slow_subgraph_is_still_pinned() {
    use std::{sync::atomic::Ordering, time::Duration};
    let fixture = curation_fixture();
    for case in ["serves the newest", "trails by one"] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        if case == "trails by one" {
            sqlx::query(
                "INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time) \
                     VALUES ('collections', 'matic', $1, $2, 0)",
            )
            .bind(PIN.0 + 1)
            .bind(format!("0x{:064x}", 98))
            .execute(&pool)
            .await
            .unwrap();
        }
        let (rpc_url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let (graph_url, graph) = graph_rpc(graph_of(&fixture)).await;
        graph.read_delay.store(250, Ordering::SeqCst);
        for _ in 0..5 {
            sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
                .execute(&pool)
                .await
                .unwrap();
            repair_within(
                &pool,
                &rpc_url,
                &graph_url,
                1000,
                usize::MAX,
                Duration::from_millis(600),
            )
            .await;
        }
        let pinned: Option<i64> =
            sqlx::query_scalar("SELECT block_number FROM shop.curation_attestation")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(pinned, Some(PIN.0), "{case}");
        assert_eq!(counts(&pool).await.rowless, 0, "{case}");
    }
}

/// One request goes plain: an endpoint without batches, whose refusal of
/// a batch takes as long as a request, settles a lone negative whose
/// height is already kept, one block a round, in one attempt's window.
/// Its replies take their time on a paused clock ([`on_replies`]).
#[tokio::test]
async fn a_single_request_goes_plain() {
    use std::{sync::atomic::Ordering, time::Duration};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let logs = curation_logs_of(&fixture);
    let mut graph = graph_of(&fixture);
    graph
        .curations
        .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
    let hash = logs
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    graph.hashes.insert(97_780_435, hash);
    let mut txs = fixture["transactions"].clone();
    txs[&fixture_hash(&fixture, "0x3c860d157e")]["input"] = json!("0xa9059cbb");
    let (rpc_url, chain) = curation_rpc(txs, logs).await;
    let (graph_url, _) = graph_rpc(graph).await;
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 1);
    for statement in [
        "DELETE FROM shop.collection_event_tx WHERE block_number = 97780435 AND log_index = 8",
        "UPDATE shop.curation_attestation SET negatives_at = NULL, confirm_chunk = 1",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    chain.batchless.store(true, Ordering::SeqCst);
    chain.refusal_delay.store(135, Ordering::SeqCst);
    chain.delay_ms.store(135, Ordering::SeqCst);
    chain.sends.store(0, Ordering::SeqCst);
    let done = on_replies(
        &[&chain.due],
        repair_within(
            &pool,
            &rpc_url,
            &graph_url,
            1000,
            usize::MAX,
            Duration::from_millis(600),
        ),
    )
    .await;
    assert_eq!(done.negatives, 1, "{done:?}");
    assert_eq!(counts(&pool).await.rowless, 0);
    assert_eq!(
        chain.sends.load(Ordering::SeqCst),
        2,
        "the log and the transaction, one plain request each"
    );
}

/// Every phase finishes with one network call an attempt. Each call (a
/// subgraph read, an RPC request, a refused batch) takes 170 ms on a
/// paused clock ([`on_replies`]), 30 ms under its cap (half the budget),
/// so an attempt's 320 ms window fits exactly one, and none backs the
/// repair off. The
/// pin, the pages, the positives' logs and transactions, and the
/// negative's height, log and transaction then each complete within a
/// bounded number of attempts, because each kept what its call read. On
/// an endpoint with batches, on one without (singletons plain), and
/// with rounds across blocks on one without (a refused batch, then the
/// round halved).
#[tokio::test]
async fn every_phase_finishes_with_one_call_an_attempt() {
    use std::{sync::atomic::Ordering, time::Duration};
    let budget = Duration::from_millis(400);
    let latency = 170;
    let bound = 14;
    let fixture = curation_fixture();
    let logs = curation_logs_of(&fixture);
    let later = fixture_hash(&fixture, "0x3c860d157e");
    let block_hash = logs
        .iter()
        .find(|l| hex_field(l, "blockNumber") == Some(97_780_435))
        .unwrap()["blockHash"]
        .as_str()
        .unwrap()
        .to_string();
    for (endpoint, events) in [
        ("batches", "positives and a negative"),
        ("no batches", "positives and a negative"),
        ("no batches", "positives in two blocks"),
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        let mut graph = graph_of(&fixture);
        if events == "positives and a negative" {
            txs[&later]["input"] = json!("0xa9059cbb");
            graph
                .curations
                .retain(|c| !c["id"].as_str().unwrap().ends_with("-8"));
            graph.hashes.insert(97_780_435, block_hash.clone());
        }
        let (rpc_url, chain) = curation_rpc(txs, logs.clone()).await;
        let (graph_url, graph) = graph_rpc(graph).await;
        graph.read_delay.store(latency, Ordering::SeqCst);
        chain.delay_ms.store(latency, Ordering::SeqCst);
        if endpoint == "no batches" {
            chain.batchless.store(true, Ordering::SeqCst);
            chain.refusal_delay.store(latency, Ordering::SeqCst);
        }
        let mut attempts = 0;
        while counts(&pool).await.rowless > 0 {
            attempts += 1;
            assert!(
                attempts <= bound,
                "{endpoint}, {events}: unfinished after {bound} attempts"
            );
            on_replies(
                &[&chain.due, &graph.due],
                repair_within(&pool, &rpc_url, &graph_url, 1000, usize::MAX, budget),
            )
            .await;
        }
        let disputes: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.curation_disagreement")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(disputes, 0, "{endpoint}, {events}");
        // At most one completed and one cut request an attempt.
        let sends = *graph.calls.lock().unwrap() + chain.sends.load(Ordering::SeqCst);
        assert!(
            sends <= 2 * attempts,
            "{endpoint}, {events}: {sends} requests in {attempts} attempts"
        );
    }
}

/// A kept position that no longer holds its transaction (none there now,
/// or another one) is forgotten, with no disagreement: the event is
/// deferred, and once due its log is read again and it is confirmed. A
/// new pin starts with no kept evidence.
#[tokio::test]
async fn a_kept_position_that_moved_is_read_again() {
    let fixture = curation_fixture();
    let earlier = fixture_hash(&fixture, "0xeb17cbedea");
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    keep_evidence(&pool, 97_732_792, 9, &earlier, 7).await;
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed,
        3,
        "evidence from before the pin used"
    );

    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 5).await.pages,
        5
    );
    keep_evidence(&pool, 97_732_792, 9, &earlier, 7).await;
    let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
    assert_eq!(done.confirmed, 2, "{done:?}");
    let (kept, deferred): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM shop.curation_attestation_log), \
                    (SELECT count(*) FROM shop.curation_attestation_retry \
                     WHERE block_number = 97732792 AND log_index = 9)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((kept, deferred), (0, 1));
    assert!(disagreements(&pool).await.is_empty());
    sqlx::query(
        "UPDATE shop.curation_attestation_retry \
             SET retry_after = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 1);
    assert_eq!(counts(&pool).await.rowless, 0);

    // Another transaction at the kept position now: forgotten as well,
    // with no disagreement, and read again once due.
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 5).await.pages,
        5
    );
    for log_index in [9, 10] {
        keep_evidence(&pool, 97_732_792, log_index, &earlier, 3).await;
    }
    chain
        .impostors
        .lock()
        .unwrap()
        .insert(earlier.clone(), format!("0x{:064x}", 5));
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 1);
    let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.curation_attestation_log")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(kept, 0);
    assert!(disagreements(&pool).await.is_empty());
    chain.impostors.lock().unwrap().clear();
    sqlx::query(
        "UPDATE shop.curation_attestation_retry \
             SET retry_after = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 2);
}

/// A scan whose deployment the subgraph no longer answers from (a
/// redeployment) fails its pages, and after three failed attempts is
/// pinned again under the new deployment, revalidated, and completes.
#[tokio::test]
async fn a_changed_deployment_is_pinned_again() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (old, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(repair_pages(&pool, &rpc_url, &old, 1, 1).await.pages, 1);
    let mut graph = graph_of(&fixture);
    graph.deployment = "QmRedeployed".into();
    let (new, _) = graph_rpc(graph).await;
    let mut confirmed = Vec::new();
    for _ in 0..4 {
        sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
            .execute(&pool)
            .await
            .unwrap();
        confirmed.push(repair(&pool, &rpc_url, &new, 1000).await.confirmed);
    }
    assert_eq!(confirmed, [0, 0, 0, 3]);
    let (scan, deployment): (i64, String) =
        sqlx::query_as("SELECT scan_id, deployment FROM shop.curation_attestation")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((scan, deployment.as_str()), (2, "QmRedeployed"));
}

/// The RPC transport, counted in HTTP requests: a full batch is one
/// request per round of logs and one per round of transactions; a batch
/// answered in part keeps what it answered and sends only the rest, one
/// plain request each.
#[tokio::test]
async fn a_partly_answered_batch_resends_only_the_rest() {
    use std::sync::atomic::Ordering;
    let fixture = curation_fixture();
    for (case, sends) in [("full", 2), ("in part", 4)] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, chain) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        if case == "in part" {
            chain.batch_answers.store(1, Ordering::SeqCst);
        }
        let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(done.confirmed, 3, "{case}: {done:?}");
        assert_eq!(chain.sends.load(Ordering::SeqCst), sends, "{case}");
    }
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

/// Kept log evidence written as a confirmation writes it: the
/// transaction (hash, index) at the stored event's position, for the
/// checked identity of that event as stored now.
async fn keep_evidence(pool: &PgPool, block: i64, log_index: i32, tx_hash: &str, tx_index: i32) {
    use sqlx::Row;
    let row = sqlx::query(
        "SELECT contract_address, block_time, kind, item_id::text AS item_id, flag, content_hash, metadata \
             FROM shop.collection_event WHERE network = 'matic' AND block_number = $1 AND log_index = $2",
    )
    .bind(block)
    .bind(log_index)
    .fetch_one(pool)
    .await
    .unwrap();
    let candidate = crate::chain_index::curations::Candidate {
        block_number: block,
        log_index,
        collection: row.get("contract_address"),
        block_time: row.get("block_time"),
        kind: row.get("kind"),
        item_id: row.get("item_id"),
        flag: row.get("flag"),
        content_hash: row.get("content_hash"),
        metadata: row.get("metadata"),
    };
    sqlx::query(
        "INSERT INTO shop.curation_attestation_log (network, block_number, log_index, tx_hash, tx_index, event_digest) \
             VALUES ('matic', $1, $2, $3, $4, $5)",
    )
    .bind(block)
    .bind(log_index)
    .bind(tx_hash)
    .bind(tx_index)
    .bind(super::super::curation_attestation::checked_identity(&candidate))
    .execute(pool)
    .await
    .unwrap();
}

/// A scan pinned again after three failed attempts keeps that pin while
/// its pages are read, even when every attempt is cut by its budget
/// (170 ms subgraph reads in a 320 ms window, one page an attempt, on a
/// paused clock: [`on_replies`]): the
/// new pin starts from no failures, so it is not pinned again on the
/// next attempt, and the scan completes under one scan id.
#[tokio::test]
async fn a_new_pin_keeps_its_scan_while_its_pages_are_read() {
    use std::{sync::atomic::Ordering, time::Duration};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (old, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(repair_pages(&pool, &rpc_url, &old, 1, 1).await.pages, 1);
    let mut graph = graph_of(&fixture);
    graph.at = (PIN.0 + 1, format!("0x{:064x}", 98));
    sqlx::query(
        "INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time) \
             VALUES ('collections', 'matic', $1, $2, 0)",
    )
    .bind(graph.at.0)
    .bind(&graph.at.1)
    .execute(&pool)
    .await
    .unwrap();
    let (new, served) = graph_rpc(graph).await;
    served.read_delay.store(170, Ordering::SeqCst);
    sqlx::query("UPDATE shop.curation_attestation SET failures = 3, retry_after = NULL")
        .execute(&pool)
        .await
        .unwrap();
    let (mut attempts, mut confirmed) = (0, 0);
    while confirmed < 3 {
        attempts += 1;
        assert!(attempts <= 14, "unfinished after 14 attempts");
        confirmed += on_replies(
            &[&served.due],
            repair_within(
                &pool,
                &rpc_url,
                &new,
                1,
                usize::MAX,
                Duration::from_millis(400),
            ),
        )
        .await
        .confirmed;
    }
    let scan: i64 = sqlx::query_scalar("SELECT scan_id FROM shop.curation_attestation")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(scan, 2, "pinned again while its pages were read");
}

/// The status counts an event once: disputed by one scan and deferred by
/// the next, which reads it again and fails to read its transaction, it
/// is disputed, not deferred, until that scan settles it.
#[tokio::test]
async fn an_event_disputed_and_deferred_counts_once() {
    use super::super::curation_attestation::read_status;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&pool)
        .await
        .unwrap();
    let mut txs = fixture["transactions"].clone();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
    txs[&later]["from"] = json!(OLDER);
    let (rpc_url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.disagreed, 1);
    // The next scan reads it again, and its transaction read fails.
    sqlx::query(
        "UPDATE shop.curation_attestation \
             SET negatives_at = timezone('UTC', now()) - interval '2 days', debt_checked_at = NULL",
    )
    .execute(&pool)
    .await
    .unwrap();
    chain.tx_errors.lock().unwrap().insert(97_780_435);
    repair(&pool, &rpc_url, &graph_url, 1000).await;
    let (scan, retries): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT scan_id FROM shop.curation_attestation), \
                    (SELECT count(*) FROM shop.curation_attestation_retry WHERE block_number = 97780435)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((scan, retries), (2, 1), "deferred by the next scan");
    assert_eq!(disagreements(&pool).await, [(97_780_435, 8)]);
    let status = read_status(&pool).await;
    assert_eq!(
        (status["disagreed"].clone(), status["deferred"].clone()),
        (json!(1), json!(0)),
        "{status}"
    );
}

#[tokio::test]
#[ignore = "manual PostgreSQL timing with synthetic history"]
async fn benchmark_curation_status() {
    use super::super::curation_attestation::{publish_debt, read_status, status};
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
    super::super::curation_attestation::benchmark_two_replicas(&pool).await;
}

#[tokio::test]
async fn curation_status_ignores_legacy_rows_and_invalidates_on_rewind() {
    use super::super::curation_attestation::status;
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    pre_upgrade(&pool, &curation_fixture()).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&pool)
        .await
        .unwrap();
    let seeded = sqlx::query(
        "INSERT INTO shop.curation_status(network, walk_owner, walk_epoch, computed_at, through, rowless)
             SELECT c.network, c.owner_generation, COALESCE(w.epoch, 0), timezone('UTC', now()), c.last_block, 999
             FROM shop.chain_cursor c LEFT JOIN shop.collection_walk w ON w.network = c.network
             WHERE c.indexer = 'collections' AND c.network = 'matic'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(seeded.rows_affected(), 1);
    // More cold readers than connections must converge on one snapshot.
    let answers = futures::future::join_all((0..24).map(|_| status(&pool))).await;
    for answer in &answers {
        assert_eq!(answer["computedAt"], answers[0]["computedAt"]);
        assert_eq!(answer["rowless"], json!(3));
    }
    sqlx::query("DROP TABLE shop.curation_status")
        .execute(&pool)
        .await
        .unwrap();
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
    use super::super::curation_attestation::publish_debt;
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    pre_upgrade(&pool, &curation_fixture()).await;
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
    use super::super::curation_attestation::publish_debt;
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    pre_upgrade(&pool, &curation_fixture()).await;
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
    use super::super::curation_attestation::status;
    use std::time::{Duration, Instant};
    let Some(first) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    pre_upgrade(&first, &curation_fixture()).await;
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

/// `/v1/indexes` reads the repair's status at most once every thirty
/// seconds (the calls in between get that read), and a read that can't
/// finish within two seconds (here, the events table locked) answers
/// null counts in about that time, not after the pool's timeout.
#[tokio::test]
async fn the_repair_status_is_shared_and_bounded() {
    use super::super::curation_attestation::{read_status, status};
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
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

/// An attempt with nothing to do reads no candidate: within a minute of
/// an attempt that found nothing to do (nothing owed, or a finished scan
/// with only a dispute left), it answers at once with the events table
/// locked against it. A minute later on a moved walk, or with the
/// negatives unchecked, it reads the candidates again, and so waits on
/// the lock until its budget ends.
#[tokio::test]
async fn an_attempt_with_nothing_to_do_reads_no_candidate() {
    use std::time::{Duration, Instant};
    let fixture = curation_fixture();
    for (case, idle) in [
        ("nothing owed", true),
        ("a dispute left", true),
        ("the walk moved", false),
        ("negatives unchecked", false),
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        if matches!(case, "a dispute left" | "negatives unchecked") {
            let later = fixture_hash(&fixture, "0x3c860d157e");
            txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
            txs[&later]["from"] = json!(format!("0x{:040x}", 0xbad));
        }
        let (rpc_url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
        let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(
            done.confirmed,
            if matches!(case, "a dispute left" | "negatives unchecked") {
                2
            } else {
                3
            },
            "{case}: {done:?}"
        );
        // The attempt that finds nothing owed records it.
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        match case {
            "the walk moved" => {
                // A minute past the last debt check, on another walk.
                for statement in [
                    RAISE_EPOCH,
                    "UPDATE shop.curation_attestation \
                         SET debt_checked_at = debt_checked_at - interval '61 seconds'",
                ] {
                    sqlx::query(statement).execute(&pool).await.unwrap();
                }
            }
            "negatives unchecked" => {
                sqlx::query(
                    "UPDATE shop.curation_attestation SET negatives_at = NULL, \
                         debt_checked_at = debt_checked_at - interval '61 seconds'",
                )
                .execute(&pool)
                .await
                .unwrap();
            }
            _ => {}
        }
        let mut lock = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *lock)
            .await
            .unwrap();
        let started = Instant::now();
        repair_within(
            &pool,
            &rpc_url,
            &graph_url,
            1000,
            usize::MAX,
            Duration::from_secs(1),
        )
        .await;
        let took = started.elapsed();
        lock.rollback().await.unwrap();
        if idle {
            assert!(took < Duration::from_millis(500), "{case}: {took:?}");
        } else {
            assert!(took >= Duration::from_millis(800), "{case}: {took:?}");
        }
    }
}

/// A block whose `eth_getLogs` answers no log at all (a backend that
/// lags, or has pruned it) is evidence missing, not a contradiction: its
/// event is deferred with no disagreement, and confirmed once the logs
/// are served and it is due.
#[tokio::test]
async fn an_empty_log_answer_is_no_disagreement() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    chain.empty_logs.lock().unwrap().insert(97_780_435);
    let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
    assert_eq!((done.confirmed, done.disagreed), (2, 0), "{done:?}");
    let deferred: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.curation_attestation_retry WHERE block_number = 97780435",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(deferred, 1);
    chain.empty_logs.lock().unwrap().clear();
    sqlx::query(
        "UPDATE shop.curation_attestation_retry \
             SET retry_after = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 1);
    assert!(disagreements(&pool).await.is_empty());
}

/// An event whose block the chain answers with no log at all, read after
/// read, is evidence missing until its tenth such read in a row
/// (`ABSENT_AFTER`), which records a `missing:` disagreement: an event
/// that is not on the chain as stored, or a backend that lacks the block,
/// shows in the counts instead of being deferred for good. Only empty
/// answers count, apart from the deferral's attempts: missing evidence
/// of another kind before them (log reads failing, the subgraph refusing
/// the negative's height) counts for nothing, and one between them ends
/// the run. A failed transaction read is not among them: it keeps the
/// log's evidence, so the log is not asked again. The scan's work is then
/// done and the gate goes quiet; once the chain answers, the next scan
/// settles the event. As a positive (its curation attested) and as a
/// negative (none).
#[tokio::test]
async fn an_event_the_chain_never_answers_is_disputed_after_ten_reads() {
    use super::super::curation_attestation::idle_now;
    use std::sync::atomic::Ordering;
    let fixture = curation_fixture();
    let due = "UPDATE shop.curation_attestation_retry \
                   SET retry_after = timezone('UTC', now()) - interval '1 second'";
    let ten = ["empty"; 10];
    // Nine log reads failing (HTTP errors), five empty answers, one more
    // failure, then ten empty answers: disputed on the last alone.
    let broken: Vec<&str> = ["failed"; 9]
        .into_iter()
        .chain(["empty"; 5])
        .chain(["failed"])
        .chain(ten)
        .collect();
    let refused_first: Vec<&str> = ["refused"; 9].into_iter().chain(ten).collect();
    for (case, script) in [
        ("attested", ten.to_vec()),
        ("a negative", ten.to_vec()),
        (
            "attested, after failed log reads and with its run broken",
            broken.clone(),
        ),
        (
            "a negative, after failed log reads and with its run broken",
            broken,
        ),
        ("a negative, after nine refused heights", refused_first),
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let (rpc_url, chain, graph_url, graph) = if case.starts_with("attested") {
            pre_upgrade(&pool, &fixture).await;
            let (rpc_url, chain) =
                curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
            let (graph_url, graph) = graph_rpc(graph_of(&fixture)).await;
            (rpc_url, chain, graph_url, graph)
        } else {
            all_negatives(&pool, false).await
        };
        for (read, outcome) in script.iter().enumerate() {
            chain.empty_logs.lock().unwrap().clear();
            chain.poison.lock().unwrap().clear();
            graph.refuse_height.store(0, Ordering::SeqCst);
            match *outcome {
                "empty" => {
                    chain.empty_logs.lock().unwrap().insert(97_780_435);
                }
                "failed" => {
                    chain.poison.lock().unwrap().insert(97_780_435);
                }
                "refused" => graph.refuse_height.store(97_780_435, Ordering::SeqCst),
                other => unreachable!("no script word {other}"),
            }
            sqlx::query(due).execute(&pool).await.unwrap();
            repair(&pool, &rpc_url, &graph_url, 1000).await;
            let disputed = !disagreements(&pool).await.is_empty();
            assert_eq!(
                disputed,
                read + 1 == script.len(),
                "{case}: disputed after read {} ({outcome})",
                read + 1
            );
        }
        assert_eq!(disagreements(&pool).await, [(97_780_435, 8)], "{case}");
        assert!(
            reasons(&pool).await[0].starts_with(
                "missing: the chain answered no log for block 97780435's collections in 10 reads in a row"
            ),
            "{case}: {:?}",
            reasons(&pool).await
        );
        // The scan's work is done: the next attempt records nothing to do.
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert!(idle_now(&pool).await, "{case}: quiet");
        // Once the chain answers, the next scan settles it.
        chain.empty_logs.lock().unwrap().clear();
        sqlx::query(
            "UPDATE shop.curation_attestation \
                 SET negatives_at = negatives_at - interval '25 hours', debt_checked_at = NULL",
        )
        .execute(&pool)
        .await
        .unwrap();
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(counts(&pool).await.rowless, 0, "{case}");
        assert!(disagreements(&pool).await.is_empty(), "{case}");
    }
}

/// Two attempts on the same scan that read the event's ninth and tenth
/// empty answers together (both having read eight before) dispute it:
/// the run is extended, and the threshold decided, from the count each
/// save writes under the scan's lock, so the second sees the first's.
/// Here both reads meet at the RPC, and both saves are held until each
/// is waiting on the other's, so neither can decide before the other
/// has read.
#[tokio::test]
async fn two_attempts_reading_the_tenth_empty_answer_together_dispute_it() {
    use std::time::Duration;
    let Some(pool) = crate::db::scratch::isolated_pool(8).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    chain.empty_logs.lock().unwrap().insert(97_780_435);
    let due = "UPDATE shop.curation_attestation_retry \
                   SET retry_after = timezone('UTC', now()) - interval '1 second'";
    for _ in 0..8 {
        sqlx::query(due).execute(&pool).await.unwrap();
        repair(&pool, &rpc_url, &graph_url, 1000).await;
    }
    let run = "SELECT reads FROM shop.curation_attestation_absent \
                   WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8";
    assert_eq!(
        sqlx::query_scalar::<_, i32>(run)
            .fetch_one(&pool)
            .await
            .unwrap(),
        8
    );
    sqlx::query(due).execute(&pool).await.unwrap();
    *chain.empty_meet.lock().unwrap() = Some(Arc::new(tokio::sync::Barrier::new(2)));
    let mut holder = pool.begin().await.unwrap();
    let held: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("LOCK TABLE shop.curation_attestation_absent IN SHARE MODE")
        .execute(&mut *holder)
        .await
        .unwrap();
    let attempt = || {
        let (pool, rpc_url, graph_url) = (pool.clone(), rpc_url.clone(), graph_url.clone());
        tokio::spawn(async move {
            repair_within(
                &pool,
                &rpc_url,
                &graph_url,
                1000,
                usize::MAX,
                Duration::from_secs(12),
            )
            .await
        })
    };
    let (first, second) = (attempt(), attempt());
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let queued: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity t \
                                    JOIN pg_stat_activity s ON t.pid = ANY (pg_blocking_pids(s.pid)) \
                                    WHERE s.datname = current_database() AND $1 = ANY (pg_blocking_pids(t.pid)))",
            )
            .bind(held)
            .fetch_one(&pool)
            .await
            .unwrap();
            if queued {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both attempts at their saves, one waiting on the other's");
    holder.rollback().await.unwrap();
    first.await.unwrap();
    second.await.unwrap();
    let left: Option<i32> = sqlx::query_scalar(run).fetch_optional(&pool).await.unwrap();
    let deferred: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.curation_attestation_retry \
             WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        (disagreements(&pool).await, left, deferred),
        (vec![(97_780_435, 8)], None, 0),
        "disputed on the tenth, its run ended, no deferral left"
    );
}

/// An answer still in flight once the event is disputed leaves it
/// settled: after nine empty answers, two attempts read the tenth and
/// the eleventh together; the first save disputes it, and the second,
/// waiting on the scan's lock, writes neither a new run nor a deferral
/// for it, so no count reads it as deferred.
#[tokio::test]
async fn an_answer_in_flight_after_the_tenth_leaves_the_dispute_settled() {
    use std::time::Duration;
    let Some(pool) = crate::db::scratch::isolated_pool(8).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    chain.empty_logs.lock().unwrap().insert(97_780_435);
    let due = "UPDATE shop.curation_attestation_retry \
                   SET retry_after = timezone('UTC', now()) - interval '1 second'";
    for _ in 0..9 {
        sqlx::query(due).execute(&pool).await.unwrap();
        repair(&pool, &rpc_url, &graph_url, 1000).await;
    }
    let run = "SELECT reads FROM shop.curation_attestation_absent \
                   WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8";
    assert_eq!(
        sqlx::query_scalar::<_, i32>(run)
            .fetch_one(&pool)
            .await
            .unwrap(),
        9
    );
    sqlx::query(due).execute(&pool).await.unwrap();
    *chain.empty_meet.lock().unwrap() = Some(Arc::new(tokio::sync::Barrier::new(2)));
    let mut holder = pool.begin().await.unwrap();
    let held: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("LOCK TABLE shop.curation_attestation_absent IN SHARE MODE")
        .execute(&mut *holder)
        .await
        .unwrap();
    let attempt = || {
        let (pool, rpc_url, graph_url) = (pool.clone(), rpc_url.clone(), graph_url.clone());
        tokio::spawn(async move {
            repair_within(
                &pool,
                &rpc_url,
                &graph_url,
                1000,
                usize::MAX,
                Duration::from_secs(12),
            )
            .await
        })
    };
    let (first, second) = (attempt(), attempt());
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let queued: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity t \
                                    JOIN pg_stat_activity s ON t.pid = ANY (pg_blocking_pids(s.pid)) \
                                    WHERE s.datname = current_database() AND $1 = ANY (pg_blocking_pids(t.pid)))",
            )
            .bind(held)
            .fetch_one(&pool)
            .await
            .unwrap();
            if queued {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both attempts at their saves, one waiting on the other's");
    holder.rollback().await.unwrap();
    first.await.unwrap();
    second.await.unwrap();
    let left: Option<i32> = sqlx::query_scalar(run).fetch_optional(&pool).await.unwrap();
    let deferred: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.curation_attestation_retry \
             WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        (disagreements(&pool).await, left, deferred),
        (vec![(97_780_435, 8)], None, 0),
        "one dispute, no run, no deferral"
    );
}

/// A read whose event another attempt settles meanwhile (disputes it
/// under this scan, or gives it its row) writes no run of empty answers
/// and no deferral for it: an empty answer and a failed transaction
/// read alike, each landing after the other attempt's write (here, as
/// the attempt's log read is answered).
#[tokio::test]
async fn a_read_for_an_event_settled_meanwhile_leaves_it_settled() {
    let fixture = curation_fixture();
    let later = fixture_hash(&fixture, "0x3c860d157e").to_ascii_lowercase();
    let disputed = "INSERT INTO shop.curation_disagreement (network, block_number, log_index, reason, scan_id) \
                        SELECT 'matic', 97780435, 8, 'contradicts: another attempt', scan_id \
                        FROM shop.curation_attestation"
        .to_string();
    let resolved = format!(
        "INSERT INTO shop.collection_event_tx (network, block_number, log_index, tx_hash, tx_index, resolved) \
             VALUES ('matic', 97780435, 8, '{later}', 0, true)"
    );
    for (case, settle) in [
        ("an empty answer, disputed meanwhile", &disputed),
        ("a failed transaction read, disputed meanwhile", &disputed),
        ("an empty answer, given its row meanwhile", &resolved),
        (
            "a failed transaction read, given its row meanwhile",
            &resolved,
        ),
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, chain) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
        if case.starts_with("an empty answer") {
            chain.empty_logs.lock().unwrap().insert(97_780_435);
        } else {
            chain.tx_errors.lock().unwrap().insert(97_780_435);
        }
        *chain.meanwhile.lock().unwrap() = Some((pool.clone(), vec![settle.clone()]));
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert!(chain.meanwhile.lock().unwrap().is_none(), "{case}: settled");
        let left: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM shop.curation_attestation_absent \
                         WHERE block_number = 97780435 AND log_index = 8), \
                        (SELECT count(*) FROM shop.curation_attestation_retry \
                         WHERE block_number = 97780435 AND log_index = 8)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(left, (0, 0), "{case}: (run, deferral) written for it");
        // And the other attempt's settlement stands.
        let stands: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM shop.curation_disagreement d JOIN shop.curation_attestation a \
                           ON a.network = d.network AND a.scan_id = d.scan_id \
                         WHERE d.block_number = 97780435 AND d.log_index = 8), \
                        (SELECT count(*) FROM shop.collection_event_tx \
                         WHERE block_number = 97780435 AND log_index = 8 AND resolved)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let expected = if case.ends_with("disputed meanwhile") {
            (1, 0)
        } else {
            (0, 1)
        };
        assert_eq!(stands, expected, "{case}: (this scan's dispute, row)");
    }
}

/// The scan's negatives are checked in the attempt that settles the
/// last of them, though an empty answer for another event came back
/// meanwhile settled by another attempt: only an absent event still
/// deferred (its run written short of the threshold) keeps the
/// negatives open.
#[tokio::test]
async fn an_absent_event_settled_meanwhile_holds_back_no_negatives_check() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let (rpc_url, chain, graph_url, _) = all_negatives(&pool, false).await;
    chain.empty_logs.lock().unwrap().insert(97_780_435);
    *chain.meanwhile.lock().unwrap() = Some((
        pool.clone(),
        vec![
            "INSERT INTO shop.curation_disagreement (network, block_number, log_index, reason, scan_id) \
                 SELECT 'matic', 97780435, 8, 'contradicts: another attempt', scan_id \
                 FROM shop.curation_attestation"
                .into(),
        ],
    ));
    let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
    assert!(
        chain.meanwhile.lock().unwrap().is_none(),
        "settled meanwhile"
    );
    assert_eq!(done.negatives, 2, "{done:?}");
    let checked: bool =
        sqlx::query_scalar("SELECT negatives_at IS NOT NULL FROM shop.curation_attestation")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(checked, "the negatives are checked in this attempt");
}

/// A settlement in flight does not undo another attempt's of the same
/// scan: a confirmation landing after a dispute of this scan publishes
/// nothing and leaves the dispute standing (until a later scan confirms
/// the event, which clears it), and a contradiction landing after the
/// event got its row disputes nothing. Each other write lands as this
/// attempt's log read is answered.
#[tokio::test]
async fn a_settlement_in_flight_does_not_undo_another() {
    let fixture = curation_fixture();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    for case in [
        "a confirmation after a dispute",
        "a contradiction after a row",
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        let meanwhile = if case == "a confirmation after a dispute" {
            "INSERT INTO shop.curation_disagreement (network, block_number, log_index, reason, scan_id) \
                 SELECT 'matic', 97780435, 8, 'missing: another attempt', scan_id FROM shop.curation_attestation"
                .to_string()
        } else {
            txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
            txs[&later]["from"] = json!(OLDER);
            format!(
                "INSERT INTO shop.collection_event_tx (network, block_number, log_index, tx_hash, tx_index, resolved) \
                     VALUES ('matic', 97780435, 8, '{}', 0, true)",
                later.to_ascii_lowercase()
            )
        };
        let (rpc_url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
        let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
        *chain.meanwhile.lock().unwrap() = Some((pool.clone(), vec![meanwhile]));
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert!(chain.meanwhile.lock().unwrap().is_none(), "{case}: landed");
        let state = || async {
            sqlx::query_as::<_, (i64, i64)>(
                "SELECT (SELECT count(*) FROM shop.collection_event_tx \
                             WHERE block_number = 97780435 AND log_index = 8 AND resolved), \
                            (SELECT count(*) FROM shop.curation_disagreement \
                             WHERE block_number = 97780435 AND log_index = 8)",
            )
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        if case == "a confirmation after a dispute" {
            assert_eq!(state().await, (0, 1), "{case}: (row, dispute)");
            // The next scan confirms it, and clears the dispute.
            sqlx::query(
                "UPDATE shop.curation_attestation \
                     SET negatives_at = timezone('UTC', now()) - interval '2 days', debt_checked_at = NULL",
            )
            .execute(&pool)
            .await
            .unwrap();
            assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 1);
            assert_eq!(state().await, (1, 0), "{case}: recovered by the next scan");
            assert_eq!(scan_id(&pool).await, 2);
        } else {
            assert_eq!(state().await, (1, 0), "{case}: (row, dispute)");
        }
    }
}

/// A read that finds the event's log ends its run of empty answers,
/// though the attempt's time runs out before the log's transaction is
/// read: the log's evidence is kept, and the run is gone.
#[tokio::test]
async fn a_found_log_ends_the_empty_run_though_its_transaction_is_not_read() {
    use std::sync::atomic::Ordering;
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    chain.empty_logs.lock().unwrap().insert(97_780_435);
    repair(&pool, &rpc_url, &graph_url, 1000).await;
    let run = "SELECT reads FROM shop.curation_attestation_absent \
                   WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8";
    assert_eq!(
        sqlx::query_scalar::<_, i32>(run)
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
    sqlx::query(
        "UPDATE shop.curation_attestation_retry \
             SET retry_after = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    chain.empty_logs.lock().unwrap().clear();
    // 650 ms an answer in a 1.5 s attempt: the log is read, its
    // transaction not.
    chain.delay_ms.store(650, Ordering::SeqCst);
    repair_within(
        &pool,
        &rpc_url,
        &graph_url,
        1000,
        usize::MAX,
        std::time::Duration::from_millis(1500),
    )
    .await;
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.curation_attestation_log \
             WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(kept, 1, "the log was read, and its evidence kept");
    let left: Option<i32> = sqlx::query_scalar(run).fetch_optional(&pool).await.unwrap();
    assert_eq!(left, None, "the read that found the log ended the run");
}

/// Heights refused alone are no outage once the subgraph has proven a
/// height of this scan before: only their events wait their own backoff,
/// and the repair does not back off. Here, after a height proven in an
/// earlier attempt (for an event settled since), the subgraph refuses
/// both of the scan's remaining heights, each asked alone.
#[tokio::test]
async fn heights_refused_after_others_were_proven_are_no_outage() {
    use std::sync::atomic::Ordering;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let (rpc_url, _, graph_url, graph) = all_negatives(&pool, false).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1000, 0).await,
        Default::default(),
        "pinned"
    );
    sqlx::query(
        "INSERT INTO shop.curation_attestation_height (network, block_number, block_hash) \
             VALUES ('matic', 97700000, $1)",
    )
    .bind(format!("0x{:064x}", 0x5eed))
    .execute(&pool)
    .await
    .unwrap();
    graph.refuse_heights.store(true, Ordering::SeqCst);
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 0);
    let state: (i32, bool, i64, i64) = sqlx::query_as(
        "SELECT (SELECT failures FROM shop.curation_attestation), \
                    (SELECT retry_after IS NOT NULL FROM shop.curation_attestation), \
                    (SELECT count(*) FROM shop.curation_attestation_retry), \
                    (SELECT count(*) FROM shop.curation_disagreement)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (0, false, 3, 0), "deferred, not backed off");
}

/// Debt above the finished scan's pin (an event stored at a block the
/// pinned view does not reach) gets a new scan at a checkpoint covering
/// it. While the walk has retained none, the pin fails and the repair
/// backs off, the old scan and its rows untouched; once one is retained
/// and served, the new scan is pinned there.
#[tokio::test]
async fn debt_above_the_pin_waits_for_a_checkpoint_covering_it() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let newer = (
        97_940_000_i64,
        "0x00000000000000000000000000000000000000000000000000000000000ab1e6",
    );
    let mut graph = graph_of(&fixture);
    graph.at = (newer.0, newer.1.into());
    graph.also = vec![(PIN.0, PIN.1.into())];
    let (graph_url, _) = graph_rpc(graph).await;
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 3);
    let scan = scan_id(&pool).await;
    sqlx::query(
        "INSERT INTO shop.collection_event (network, block_number, log_index, block_time, kind, \
                 contract_address, item_id, account, previous_account, flag, amount, max_supply, rarity, \
                 beneficiary, metadata, content_hash) \
             SELECT network, 97920000, log_index, block_time, kind, contract_address, item_id, account, \
                    previous_account, flag, amount, max_supply, rarity, beneficiary, metadata, '0xfeed' \
             FROM shop.collection_event WHERE block_number = 97732792 AND log_index = 9",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    let state: (i64, i32, bool, i64, i64) = sqlx::query_as(
        "SELECT scan_id, failures, retry_after IS NOT NULL, \
                    (SELECT count(*) FROM shop.collection_event_tx WHERE resolved), \
                    (SELECT count(*) FROM shop.curation_disagreement) \
             FROM shop.curation_attestation",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (scan, 1, true, 3, 0), "no checkpoint covers it yet");
    sqlx::query(
        "INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time) \
             VALUES ('collections', 'matic', $1, $2, 0)",
    )
    .bind(newer.0)
    .bind(newer.1)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE shop.curation_attestation SET retry_after = NULL")
        .execute(&pool)
        .await
        .unwrap();
    repair(&pool, &rpc_url, &graph_url, 1000).await;
    let pinned: (i64, i64) =
        sqlx::query_as("SELECT scan_id, block_number FROM shop.curation_attestation")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(pinned, (scan + 1, newer.0), "a new scan covers it");
    assert!(disagreements(&pool).await.is_empty());
}

/// A finished scan whose only work left is a staged curation deferred
/// (its transaction read failed) and not yet due has nothing to do: the
/// next attempt records that and the gate goes quiet, on the same scan.
/// Once due, the staged events are confirmed by that scan.
#[tokio::test]
async fn a_finished_scan_waiting_on_a_deferral_is_quiet() {
    use super::super::curation_attestation::idle_now;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    chain.tx_errors.lock().unwrap().insert(97_732_792);
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 1);
    let scan = scan_id(&pool).await;
    let (finished, checked): (bool, bool) = sqlx::query_as(
        "SELECT finished_at IS NOT NULL, negatives_at IS NOT NULL FROM shop.curation_attestation",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((finished, checked), (true, true));
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    assert!(idle_now(&pool).await, "quiet while the deferral runs");
    assert_eq!(scan_id(&pool).await, scan, "no new scan");
    chain.tx_errors.lock().unwrap().clear();
    for statement in [
        "UPDATE shop.curation_attestation_retry SET retry_after = timezone('UTC', now()) - interval '1 second'",
        "UPDATE shop.curation_attestation SET debt_checked_at = debt_checked_at - interval '61 seconds'",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 2);
    assert_eq!(scan_id(&pool).await, scan);
}

/// The subgraph's text is checked before it is staged, and bounded
/// wherever it is quoted: a curation whose curator is not an address is
/// unreadable, so it disputes the event it names; one with an id of
/// several kilobytes disputes it too, quoted in a reason a few hundred
/// bytes long.
#[tokio::test]
async fn the_subgraphs_text_is_checked_and_bounded() {
    let fixture = curation_fixture();
    for case in ["a curator not an address", "an id of several kilobytes"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        for c in &mut graph.curations {
            let id = c["id"].as_str().unwrap().to_string();
            if id.ends_with("-8") {
                match case {
                    "a curator not an address" => c["curator"]["id"] = json!("<b>curator</b>"),
                    _ => {
                        let parts: Vec<&str> = id.split('-').collect();
                        // Its own hash, so it keeps its place in id order.
                        c["id"] = json!(format!(
                            "{}-{}{}-{}",
                            parts[0],
                            parts[1],
                            "f".repeat(5_000),
                            parts[2]
                        ));
                    }
                }
            }
        }
        let (graph_url, _) = graph_rpc(graph).await;
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!((done.confirmed, done.disagreed), (2, 1), "{case}: {done:?}");
        let why = reasons(&pool).await;
        assert!(
            matches!(why.as_slice(), [r] if r.starts_with("malformed:") && r.len() < 600),
            "{case}: {why:?}"
        );
    }
}

/// A curation whose collection is no address names no event, so its
/// page cannot be read whole: the scan keeps its position and backs off,
/// with nothing staged, confirmed or disputed.
#[tokio::test]
async fn a_curation_naming_no_address_makes_its_page_unreadable() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let mut graph = graph_of(&fixture);
    for c in &mut graph.curations {
        let id = c["id"].as_str().unwrap().to_string();
        if id.ends_with("-8") {
            // The same collection with its last digit no hex digit.
            let collection = c["collection"]["id"].as_str().unwrap();
            let bad = format!("{}g", &collection[..collection.len() - 1]);
            c["id"] = json!(id.replacen(collection, &bad, 1));
            c["collection"]["id"] = json!(bad);
        }
    }
    graph
        .curations
        .sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let (graph_url, _) = graph_rpc(graph).await;
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    let (failures, staged, disputes): (i32, i64, i64) = sqlx::query_as(
        "SELECT (SELECT failures FROM shop.curation_attestation), \
                    (SELECT count(*) FROM shop.curation_attestation_staged), \
                    (SELECT count(*) FROM shop.curation_disagreement)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((failures, staged, disputes), (1, 0, 0));
}

/// Debt stored after a scan finished (an event the walk stored without
/// its row, whose curation the subgraph has but the scan never read) is
/// read by a new scan within a minute of the last debt check: the
/// finished scan does not account for it, so it is pinned anew, its pages
/// read again, and the event confirmed. Until then the gate stays idle.
#[tokio::test]
async fn debt_stored_after_a_finished_scan_is_read_by_a_new_scan_within_a_minute() {
    use super::super::curation_attestation::idle_now;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    sqlx::query("DELETE FROM shop.collection_event")
        .execute(&pool)
        .await
        .unwrap();
    repair(&pool, &rpc_url, &graph_url, 1000).await;
    let rows: Vec<_> = curation_rows(&fixture)
        .into_iter()
        .map(|r| CollectionEvent { tx_hash: None, ..r })
        .collect();
    let first: Vec<_> = rows
        .iter()
        .filter(|r| !(r.block_number == 97_732_792 && r.log_index == 9))
        .cloned()
        .collect();
    let a_minute_later = "UPDATE shop.curation_attestation \
                              SET debt_checked_at = debt_checked_at - interval '61 seconds'";
    insert_events(&mut pool.acquire().await.unwrap(), ChainNet::Matic, &first)
        .await
        .unwrap();
    sqlx::query(a_minute_later).execute(&pool).await.unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 2);
    // The next attempt finds nothing to do, and records it.
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    assert!(idle_now(&pool).await);
    let scan: i64 = sqlx::query_scalar("SELECT scan_id FROM shop.curation_attestation")
        .fetch_one(&pool)
        .await
        .unwrap();
    insert_events(&mut pool.acquire().await.unwrap(), ChainNet::Matic, &rows)
        .await
        .unwrap();
    assert_eq!(counts(&pool).await.rowless, 1);
    assert!(idle_now(&pool).await, "within the minute");
    sqlx::query(a_minute_later).execute(&pool).await.unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 1);
    let rescanned: i64 = sqlx::query_scalar("SELECT scan_id FROM shop.curation_attestation")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rescanned, scan + 1, "a new scan read it");
    assert!(disagreements(&pool).await.is_empty());
}

/// A scan settles only the candidates it covers: those owed, as they
/// are, when it was pinned. An event the walk stores during a scan
/// (without its row), whether before its curation's page is read, after
/// it, or after the last page but before the negatives are checked,
/// might have its curation on a page read before it was owed, so that
/// scan neither stages, confirms nor disputes it. Once the scan is done,
/// the next one, pinned for it, confirms it, with the subgraph's and the
/// chain's evidence the same throughout.
#[tokio::test]
async fn an_event_stored_during_a_scan_is_settled_by_the_next() {
    use std::sync::atomic::Ordering;
    let fixture = curation_fixture();
    let a_minute_later = "UPDATE shop.curation_attestation \
                              SET debt_checked_at = debt_checked_at - interval '61 seconds'";
    for case in [
        "before its page",
        "after its page",
        "after the pages, before the negatives",
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        // At one curation a page, by id: block 97,780,435's on page 1,
        // block 97,732,792's (log indexes 10, then 9) on pages 2 and 3.
        let late = match case {
            "before its page" => (97_732_792, 9),
            _ => (97_780_435, 8),
        };
        let logs = curation_logs_of(&fixture);
        let mut txs = fixture["transactions"].clone();
        let mut graph = graph_of(&fixture);
        for log in &logs {
            graph.hashes.insert(
                hex_field(log, "blockNumber").unwrap(),
                log["blockHash"].as_str().unwrap().to_string(),
            );
        }
        if case == "after the pages, before the negatives" {
            // Block 97,732,792's two events are negatives (their
            // transaction calls no committee function, and no curation
            // names it) whose height the subgraph refuses for now.
            let hash = logs
                .iter()
                .find(|l| hex_field(l, "blockNumber") == Some(97_732_792))
                .unwrap()["transactionHash"]
                .as_str()
                .unwrap()
                .to_string();
            txs[&hash]["input"] = json!("0xa9059cbb");
            let named = hash.to_ascii_lowercase();
            graph.curations.retain(|c| {
                !c["id"]
                    .as_str()
                    .unwrap()
                    .to_ascii_lowercase()
                    .contains(&named)
            });
        }
        let (rpc_url, _) = curation_rpc(txs, logs).await;
        let (graph_url, graph) = graph_rpc(graph).await;
        sqlx::query("DELETE FROM shop.collection_event WHERE block_number = $1 AND log_index = $2")
            .bind(late.0)
            .bind(late.1)
            .execute(&pool)
            .await
            .unwrap();
        if case == "after the pages, before the negatives" {
            graph.refuse_height.store(97_732_792, Ordering::SeqCst);
            repair(&pool, &rpc_url, &graph_url, 1000).await;
            let (finished, checked): (bool, bool) = sqlx::query_as(
                "SELECT finished_at IS NOT NULL, negatives_at IS NOT NULL FROM shop.curation_attestation",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!((finished, checked), (true, false), "{case}");
        } else {
            assert_eq!(
                repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await.pages,
                1,
                "{case}"
            );
        }
        let scan = scan_id(&pool).await;
        let rows: Vec<_> = curation_rows(&fixture)
            .into_iter()
            .filter(|r| (r.block_number, r.log_index) == late)
            .map(|r| CollectionEvent { tx_hash: None, ..r })
            .collect();
        assert_eq!(rows.len(), 1, "{case}");
        insert_events(&mut pool.acquire().await.unwrap(), ChainNet::Matic, &rows)
            .await
            .unwrap();
        graph.refuse_height.store(0, Ordering::SeqCst);
        sqlx::query(
            "UPDATE shop.curation_attestation_retry \
                 SET retry_after = timezone('UTC', now()) - interval '1 second'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let mut attempts = 0;
        while counts(&pool).await.rowless > 0 {
            attempts += 1;
            assert!(attempts <= 4, "{case}: unsettled after 4 attempts");
            sqlx::query(a_minute_later).execute(&pool).await.unwrap();
            repair(&pool, &rpc_url, &graph_url, 1000).await;
            assert_eq!(reasons(&pool).await, Vec::<String>::new(), "{case}");
        }
        let curator: Option<String> = sqlx::query_scalar(
            "SELECT curator FROM shop.collection_event_tx \
                 WHERE resolved AND block_number = $1 AND log_index = $2",
        )
        .bind(late.0)
        .bind(late.1)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(curator.is_some(), "{case}: confirmed on its curation");
        assert_eq!(scan_id(&pool).await, scan + 1, "{case}: by the next scan");
    }
}

/// A scan pinned above the finalized height an attempt is given (read
/// behind the one it was pinned at) waits: the attempt reads no page, so
/// none is matched against candidates missing from it. At the height
/// again, the scan goes on.
#[tokio::test]
async fn a_scan_above_the_finalized_height_waits() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await.pages,
        1
    );
    let scan = scan_id(&pool).await;
    let index = crate::chain_index::ChainIndex::new(
        crate::http::Outbound::for_tests(),
        crate::chain_index::IndexSettings::for_tests(),
    );
    index.allow_loopback_for_tests();
    let http = crate::http::Outbound::for_tests();
    let behind = super::super::curation_attestation::attest_within(
        &pool,
        &Rpc::at(&http, &rpc_url),
        Some(super::super::curation_attestation::Graph {
            index: &index,
            url: &graph_url,
        }),
        u64::try_from(PIN.0).unwrap() - 1,
        std::time::Duration::from_secs(5),
        1,
        usize::MAX,
    )
    .await
    .unwrap();
    assert_eq!(behind, Default::default());
    assert_eq!(counts(&pool).await.rowless, 3);
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1).await.confirmed, 3);
    assert_eq!(scan_id(&pool).await, scan, "the same scan went on");
}

/// A covered event the scan does not owe as it was pinned while its
/// curation's page is read is matched against that page by no attempt,
/// so the scan drops its coverage before reading it, and never judges
/// it again, even once it is owed as it was. Two cases with the target
/// (block 97,732,792, log 9: page 3 at one curation a page) unchanged
/// in the end: out of the candidates rule for a while (an earlier
/// rescue of its item with the same content hash, then one with
/// another), and changed in place and back. Never disputed, it is
/// confirmed by the next scan, with the subgraph's and the chain's
/// evidence the same throughout.
#[tokio::test]
async fn a_covered_event_missing_while_its_page_is_read_is_left_to_the_next_scan() {
    let fixture = curation_fixture();
    let a_minute_later = "UPDATE shop.curation_attestation \
                              SET debt_checked_at = debt_checked_at - interval '61 seconds'";
    for case in ["out of the candidates rule", "changed in place"] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let logs = curation_logs_of(&fixture);
        let mut graph = graph_of(&fixture);
        for log in &logs {
            graph.hashes.insert(
                hex_field(log, "blockNumber").unwrap(),
                log["blockHash"].as_str().unwrap().to_string(),
            );
        }
        let (rpc_url, _) = curation_rpc(fixture["transactions"].clone(), logs).await;
        let (graph_url, _) = graph_rpc(graph).await;
        let target = curation_rows(&fixture)
            .into_iter()
            .find(|r| r.block_number == 97_732_792 && r.log_index == 9)
            .unwrap();
        let original: Option<String> = sqlx::query_scalar(
            "SELECT metadata FROM shop.collection_event WHERE block_number = 97732792 AND log_index = 9",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await.pages,
            1,
            "{case}"
        );
        let scan = scan_id(&pool).await;
        // Missing while pages 2 and 3 are read.
        match case {
            "out of the candidates rule" => {
                let same = CollectionEvent {
                    block_number: target.block_number - 2,
                    tx_hash: Some(format!("0x{:064x}", 6001)),
                    ..target.clone()
                };
                insert_events(&mut pool.acquire().await.unwrap(), ChainNet::Matic, &[same])
                    .await
                    .unwrap();
            }
            _ => {
                sqlx::query(
                    "UPDATE shop.collection_event SET metadata = 'interim' \
                         WHERE block_number = 97732792 AND log_index = 9",
                )
                .execute(&pool)
                .await
                .unwrap();
            }
        }
        assert_eq!(
            repair_pages(&pool, &rpc_url, &graph_url, 1, 2).await.pages,
            2,
            "{case}"
        );
        // Owed as it was pinned again.
        match case {
            "out of the candidates rule" => {
                let other = CollectionEvent {
                    block_number: target.block_number - 1,
                    content_hash: Some("another content hash".into()),
                    tx_hash: Some(format!("0x{:064x}", 6002)),
                    ..target.clone()
                };
                insert_events(
                    &mut pool.acquire().await.unwrap(),
                    ChainNet::Matic,
                    &[other],
                )
                .await
                .unwrap();
            }
            _ => {
                sqlx::query(
                    "UPDATE shop.collection_event SET metadata = $1 \
                         WHERE block_number = 97732792 AND log_index = 9",
                )
                .bind(&original)
                .execute(&pool)
                .await
                .unwrap();
            }
        }
        assert_eq!(counts(&pool).await.rowless, 3, "{case}: owed again");
        let mut attempts = 0;
        while counts(&pool).await.rowless > 0 {
            attempts += 1;
            assert!(attempts <= 4, "{case}: unsettled after 4 attempts");
            sqlx::query(a_minute_later).execute(&pool).await.unwrap();
            repair(&pool, &rpc_url, &graph_url, 1000).await;
            assert_eq!(reasons(&pool).await, Vec::<String>::new(), "{case}");
        }
        let curator: Option<String> = sqlx::query_scalar(
            "SELECT curator FROM shop.collection_event_tx \
                 WHERE resolved AND block_number = 97732792 AND log_index = 9",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(curator.is_some(), "{case}: confirmed on its curation");
        assert_eq!(scan_id(&pool).await, scan + 1, "{case}: by the next scan");
    }
}

/// A staged curation of an event the scan no longer covers holds nothing
/// back. Block 97,732,792's two events are staged, their transaction
/// reads failing at first; log 9 then leaves the candidates rule (an
/// earlier rescue of its item with the same content hash), so the next
/// attempt drops its coverage and confirms log 10 alone. With only a
/// dispute left (block 97,780,435's curator contradicted), the scan has
/// nothing to do: the attempt after records it, and the gate is idle,
/// though log 9's staged curation is still there.
#[tokio::test]
async fn a_staged_curation_the_scan_no_longer_covers_holds_nothing_back() {
    use super::super::curation_attestation::idle_now;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let mut txs = fixture["transactions"].clone();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
    txs[&later]["from"] = json!(OLDER);
    let (rpc_url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    chain.tx_errors.lock().unwrap().insert(97_732_792);
    let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
    assert_eq!((done.confirmed, done.disagreed), (0, 1), "{done:?}");
    let target = curation_rows(&fixture)
        .into_iter()
        .find(|r| r.block_number == 97_732_792 && r.log_index == 9)
        .unwrap();
    let same = CollectionEvent {
        block_number: target.block_number - 2,
        tx_hash: Some(format!("0x{:064x}", 6001)),
        ..target
    };
    insert_events(&mut pool.acquire().await.unwrap(), ChainNet::Matic, &[same])
        .await
        .unwrap();
    chain.tx_errors.lock().unwrap().clear();
    let due = "UPDATE shop.curation_attestation_retry \
                   SET retry_after = timezone('UTC', now()) - interval '1 second'";
    sqlx::query(due).execute(&pool).await.unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed, 1);
    let staged: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.curation_attestation_staged \
             WHERE block_number = 97732792 AND log_index = 9",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(staged, 1, "log 9's staged curation is still there");
    assert!(!idle_now(&pool).await);
    sqlx::query(due).execute(&pool).await.unwrap();
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    assert!(idle_now(&pool).await, "nothing to do was recorded");
    assert_eq!(disagreements(&pool).await, [(97_780_435, 8)]);
}

/// The old scan writes nothing for an event that loses its coverage
/// while the scan reads for it: replaced (deleted and stored again, the
/// same fields; its coverage goes with the old event), or its coverage
/// dropped by another attempt that did not owe it. Every write the scan
/// makes for an event (its row, a dispute, a deferral, its staging, kept
/// log evidence) requires the scan to cover it as it was judged.
/// Replaced during the RPC read of a confirmation, of a confirmation the
/// chain contradicts, or of one whose transaction read fails, or during
/// the read of its curation's page, plain or contradicting it, and with
/// its coverage dropped during its page read or its confirmation, it gets
/// no row, no dispute, no deferral and no staging from that scan. The
/// next scan settles it.
#[tokio::test]
async fn an_event_losing_its_coverage_during_a_read_gets_nothing_from_the_old_scan() {
    const REPLACE: &str = "WITH old AS (DELETE FROM shop.collection_event \
                                            WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8 RETURNING *) \
                               INSERT INTO shop.collection_event SELECT * FROM old";
    const DROP: &str = "DELETE FROM shop.curation_attestation_covered \
                            WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8";
    let fixture = curation_fixture();
    let a_minute_later = "UPDATE shop.curation_attestation \
                              SET debt_checked_at = debt_checked_at - interval '61 seconds'";
    for case in [
        "confirmed",
        "disputed",
        "deferred",
        "staged",
        "disputed by its page",
        "dropped during its page read",
        "dropped during its confirmation",
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let mut txs = fixture["transactions"].clone();
        if case == "disputed" {
            let later = fixture_hash(&fixture, "0x3c860d157e");
            txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
            txs[&later]["from"] = json!(OLDER);
        }
        let mut graph = graph_of(&fixture);
        if case == "disputed by its page" {
            for c in &mut graph.curations {
                if c["id"].as_str().unwrap().ends_with("-8") {
                    c["isApproved"] = json!(false);
                }
            }
        }
        let (rpc_url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
        let (graph_url, graph) = graph_rpc(graph).await;
        let statement = if case.starts_with("dropped") {
            DROP
        } else {
            REPLACE
        };
        let disputed = case.starts_with("disputed");
        let first = if matches!(
            case,
            "staged" | "disputed by its page" | "dropped during its page read"
        ) {
            // Pinned, with no page read yet; the replacement or the drop
            // comes with the first page, which holds its curation.
            assert_eq!(
                repair_pages(&pool, &rpc_url, &graph_url, 1, 0).await,
                Default::default()
            );
            *graph.meanwhile.lock().unwrap() = Some((pool.clone(), vec![statement.into()]));
            repair_pages(&pool, &rpc_url, &graph_url, 1, 1).await
        } else {
            if case == "deferred" {
                chain.tx_errors.lock().unwrap().insert(97_780_435);
            }
            *chain.meanwhile.lock().unwrap() = Some((pool.clone(), vec![statement.into()]));
            let first = repair(&pool, &rpc_url, &graph_url, 1000).await;
            assert!(
                chain.meanwhile.lock().unwrap().is_none(),
                "{case}: replaced"
            );
            first
        };
        // Nothing counted for it either.
        assert_eq!(first.disagreed, 0, "{case}: {first:?}");
        let scan = scan_id(&pool).await;
        let attached: (bool, bool, bool, bool, bool, bool) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM shop.collection_event_tx WHERE block_number = 97780435 AND log_index = 8), \
                        EXISTS (SELECT 1 FROM shop.curation_disagreement WHERE block_number = 97780435 AND log_index = 8), \
                        EXISTS (SELECT 1 FROM shop.curation_attestation_retry WHERE block_number = 97780435 AND log_index = 8), \
                        EXISTS (SELECT 1 FROM shop.curation_attestation_staged WHERE block_number = 97780435 AND log_index = 8), \
                        EXISTS (SELECT 1 FROM shop.curation_attestation_log WHERE block_number = 97780435 AND log_index = 8), \
                        EXISTS (SELECT 1 FROM shop.curation_attestation_covered WHERE block_number = 97780435 AND log_index = 8)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        // Staged while still covered, before the confirmation's read: a
        // drop, unlike a replacement, leaves that row, which nothing
        // reads without the coverage.
        let staged_before = case == "dropped during its confirmation";
        assert_eq!(
            attached,
            (false, false, false, staged_before, false, false),
            "{case}: (row, dispute, deferral, staging, kept log, coverage) of the event"
        );
        chain.tx_errors.lock().unwrap().clear();
        let mut attempts = 0;
        loop {
            let settled = if disputed {
                disagreements(&pool).await == [(97_780_435, 8)]
            } else {
                counts(&pool).await.rowless == 0
            };
            if settled {
                break;
            }
            attempts += 1;
            assert!(attempts <= 5, "{case}: unsettled after 5 attempts");
            sqlx::query(a_minute_later).execute(&pool).await.unwrap();
            sqlx::query(
                "UPDATE shop.curation_attestation_retry \
                     SET retry_after = timezone('UTC', now()) - interval '1 second'",
            )
            .execute(&pool)
            .await
            .unwrap();
            repair(&pool, &rpc_url, &graph_url, 1000).await;
        }
        assert_eq!(scan_id(&pool).await, scan + 1, "{case}: by the next scan");
        if disputed {
            let by: i64 = sqlx::query_scalar(
                "SELECT scan_id FROM shop.curation_disagreement WHERE block_number = 97780435",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(by, scan + 1, "{case}: disputed by the next scan");
        } else {
            assert!(disagreements(&pool).await.is_empty(), "{case}");
        }
    }
}

/// Within the minute after an attempt found nothing to do, an attempt
/// reads the repair's row alone: with the staging locked against it, it
/// still answers at once.
#[tokio::test]
async fn a_recent_debt_check_reads_nothing_else() {
    use super::super::curation_attestation::idle_now;
    use std::time::Duration;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    sqlx::query("DELETE FROM shop.collection_event")
        .execute(&pool)
        .await
        .unwrap();
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    repair(&pool, &rpc_url, &graph_url, 1000).await;
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.curation_attestation_staged IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let idle = tokio::time::timeout(Duration::from_millis(500), idle_now(&pool)).await;
    lock.rollback().await.unwrap();
    assert!(matches!(idle, Ok(true)), "{idle:?}");
}

/// The pin keeps only a deployment id the subgraph could name (a CID's
/// letters and digits): one answering an absurd deployment is not
/// pinned, and the repair backs off.
#[tokio::test]
async fn an_absurd_deployment_is_never_pinned() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let mut graph = graph_of(&fixture);
    graph.deployment = format!("Qm/{}", "z".repeat(8192));
    let (graph_url, _) = graph_rpc(graph).await;
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    let (pinned, failures): (bool, i32) =
        sqlx::query_as("SELECT deployment IS NOT NULL, failures FROM shop.curation_attestation")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((pinned, failures), (false, 1));
}

/// A height whose `_meta` answers a null hash (graph-node has) is not
/// proven: its events are deferred, unknown, with no row and no dispute,
/// and the negatives are not marked checked; once the hash is answered,
/// they settle.
#[tokio::test]
async fn a_null_height_hash_proves_nothing() {
    use std::sync::atomic::Ordering;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let (rpc_url, _, graph_url, graph) = all_negatives(&pool, false).await;
    graph.null_hashes.store(true, Ordering::SeqCst);
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 0);
    let state: (bool, i64, i64) = sqlx::query_as(
        "SELECT (SELECT negatives_at IS NULL FROM shop.curation_attestation), \
                    (SELECT count(*) FROM shop.curation_attestation_retry), \
                    (SELECT count(*) FROM shop.curation_disagreement)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (true, 3, 0));
    graph.null_hashes.store(false, Ordering::SeqCst);
    sqlx::query(
        "UPDATE shop.curation_attestation_retry \
             SET retry_after = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 3);
}

/// A subgraph that refuses every height it is asked alone is down (a
/// gateway outage answers GraphQL errors too), so the repair backs off:
/// the heights' events wait their own backoff, no dispute is recorded,
/// and once the subgraph serves them again they settle.
#[tokio::test]
async fn a_subgraph_refusing_every_height_backs_the_repair_off() {
    use std::sync::atomic::Ordering;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let (rpc_url, _, graph_url, graph) = all_negatives(&pool, false).await;
    graph.refuse_heights.store(true, Ordering::SeqCst);
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 0);
    let state: (i32, bool, i64, i64) = sqlx::query_as(
        "SELECT (SELECT failures FROM shop.curation_attestation), \
                    (SELECT retry_after IS NOT NULL FROM shop.curation_attestation), \
                    (SELECT count(*) FROM shop.curation_attestation_retry), \
                    (SELECT count(*) FROM shop.curation_disagreement)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (1, true, 3, 0));
    graph.refuse_heights.store(false, Ordering::SeqCst);
    for statement in [
        "UPDATE shop.curation_attestation SET retry_after = NULL",
        "UPDATE shop.curation_attestation_retry SET retry_after = timezone('UTC', now()) - interval '1 second'",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 3);
}

/// An attempt that fails on its own first reads, before it sees the
/// walk or the scan, backs the repair off all the same (without counting
/// a failure toward a new pin), so a persistent error is not retried on
/// every gate attempt.
#[tokio::test]
async fn a_failure_before_anything_is_seen_backs_off() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    sqlx::query("ALTER TABLE shop.collection_event_tx RENAME TO event_tx_away")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    sqlx::query("ALTER TABLE shop.event_tx_away RENAME TO collection_event_tx")
        .execute(&pool)
        .await
        .unwrap();
    let (backed_off, failures): (bool, i32) = sqlx::query_as(
        "SELECT retry_after > timezone('UTC', now()), failures FROM shop.curation_attestation",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((backed_off, failures), (true, 0));
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
}

/// The fixture's three events as negatives: the subgraph has no
/// curation and proves both heights, and every transaction calls no
/// committee function. With `distinct`, the second event of block
/// 97,732,792 sits in a transaction of its own, at index 4.
async fn all_negatives(
    pool: &PgPool,
    distinct: bool,
) -> (String, Arc<CurationChain>, String, Arc<GraphChain>) {
    let fixture = curation_fixture();
    pre_upgrade(pool, &fixture).await;
    let mut logs = curation_logs_of(&fixture);
    let mut txs = fixture["transactions"].clone();
    let mut graph = graph_of(&fixture);
    graph.curations.clear();
    for log in &mut logs {
        let block = hex_field(log, "blockNumber").unwrap();
        if ![97_732_792, 97_780_435].contains(&block) {
            continue;
        }
        graph
            .hashes
            .insert(block, log["blockHash"].as_str().unwrap().to_string());
        let hash = log["transactionHash"].as_str().unwrap().to_string();
        txs[&hash]["input"] = json!("0xa9059cbb");
        if distinct && block == 97_732_792 && hex_field(log, "logIndex") == Some(10) {
            let other = format!("0x{:064x}", 991);
            txs[&other] = txs[&hash].clone();
            log["transactionHash"] = json!(other);
            log["transactionIndex"] = json!("0x4");
        }
    }
    let (rpc_url, chain) = curation_rpc(txs, logs).await;
    let (graph_url, graph) = graph_rpc(graph).await;
    (rpc_url, chain, graph_url, graph)
}

/// Two negatives of one block in two transactions, on an endpoint
/// without batches whose refused array takes as long as a request
/// (170 ms against a 200 ms cap, a 320 ms window): a send is no wider
/// than the round, so at one block a round each request goes plain and
/// alone, every attempt completes one, and all three negatives settle.
#[tokio::test]
async fn one_blocks_negative_transactions_go_one_by_one() {
    use std::{sync::atomic::Ordering, time::Duration};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let (rpc_url, chain, graph_url, _) = all_negatives(&pool, true).await;
    chain.batchless.store(true, Ordering::SeqCst);
    chain.refusal_delay.store(170, Ordering::SeqCst);
    chain.delay_ms.store(170, Ordering::SeqCst);
    let (mut attempts, mut negatives) = (0, 0);
    while counts(&pool).await.rowless > 0 {
        attempts += 1;
        assert!(attempts <= 14, "unfinished after 14 attempts");
        negatives += on_replies(
            &[&chain.due],
            repair_within(
                &pool,
                &rpc_url,
                &graph_url,
                1000,
                usize::MAX,
                Duration::from_millis(400),
            ),
        )
        .await
        .negatives;
    }
    assert_eq!(negatives, 3);
    let sends = chain.sends.load(Ordering::SeqCst);
    assert!(sends <= 2 * attempts, "{sends} RPCs in {attempts} attempts");
}

/// A subgraph that refuses one negative's height (GraphQL errors for
/// any query naming it) proves no height of that query: the round is
/// halved until the refused height is asked alone, and only its events
/// wait their own backoff, unproven and undisputed, while the other
/// height's negative settles and the repair itself never backs off.
/// Once the height is served and its events due, they settle too.
#[tokio::test]
async fn a_refused_height_holds_back_no_other_negative() {
    use std::sync::atomic::Ordering;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let (rpc_url, _, graph_url, graph) = all_negatives(&pool, false).await;
    graph.refuse_height.store(97_732_792, Ordering::SeqCst);
    for _ in 0..3 {
        repair(&pool, &rpc_url, &graph_url, 1000).await;
    }
    let state: (i64, i64, i64, i32, bool) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM shop.collection_event_tx WHERE block_number = 97780435 AND resolved), \
                    (SELECT count(*) FROM shop.curation_attestation_retry WHERE block_number = 97732792), \
                    (SELECT count(*) FROM shop.curation_disagreement), \
                    (SELECT failures FROM shop.curation_attestation), \
                    (SELECT retry_after IS NULL FROM shop.curation_attestation)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (1, 2, 0, 0, true));
    assert_eq!(counts(&pool).await.rowless, 2);
    graph.refuse_height.store(0, Ordering::SeqCst);
    sqlx::query(
        "UPDATE shop.curation_attestation_retry \
             SET retry_after = timezone('UTC', now()) - interval '1 second'",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 2);
    assert_eq!(counts(&pool).await.rowless, 0);
}

/// A repair budget at which an attempt completes exactly one call that
/// takes [`ONE_CALL`]: its calls stop at four fifths of the budget,
/// 1.6 s, which two calls (1.64 s) always overrun, and each call may
/// wait half of it, 1 s. A slow runner thus has 180 ms per call before
/// the call counts as stalled (a late subgraph read backs the whole
/// repair off, a late request defers its events), and about 780 ms for
/// the attempt's own statements before its call no longer fits. Fourteen
/// attempts take 28 s at most, short of the 30 s an event a failed read
/// deferred waits, so no deferred event comes due within one test.
const ONE_CALL_BUDGET: std::time::Duration = std::time::Duration::from_millis(2_000);

const ONE_CALL: std::time::Duration = std::time::Duration::from_millis(820);

/// The same refusal at one call an attempt ([`ONE_CALL`] per subgraph
/// read and per request, at [`ONE_CALL_BUDGET`]): the halved round is
/// kept with the refusal, so the next attempt asks fewer heights, and
/// the healthy negative settles within a bounded number of attempts.
#[tokio::test]
async fn a_refused_height_is_set_aside_at_one_call_an_attempt() {
    use std::sync::atomic::Ordering;
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let (rpc_url, chain, graph_url, graph) = all_negatives(&pool, false).await;
    let call = u64::try_from(ONE_CALL.as_millis()).unwrap();
    graph.refuse_height.store(97_732_792, Ordering::SeqCst);
    graph.read_delay.store(call, Ordering::SeqCst);
    chain.delay_ms.store(call, Ordering::SeqCst);
    let (mut attempts, mut negatives) = (0, 0);
    while negatives == 0 {
        attempts += 1;
        assert!(
            attempts <= 14,
            "the healthy negative unsettled after 14 attempts"
        );
        negatives += repair_within(
            &pool,
            &rpc_url,
            &graph_url,
            1000,
            usize::MAX,
            ONE_CALL_BUDGET,
        )
        .await
        .negatives;
    }
    assert_eq!(negatives, 1);
    assert!(disagreements(&pool).await.is_empty());
}

/// Kept log evidence holds for the version of its event it was checked
/// against only. An event replaced (another payload) while its log is
/// read, with its transaction failing, keeps nothing; one changed in
/// place after its evidence was kept is no longer the version the scan
/// covers, so the scan settles nothing on it, and the next scan, pinned
/// for it, starts with no evidence kept (here, with its log unreadable
/// at first). Either way the next scan reads the log again, which
/// contradicts the new payload: a disagreement, and no row.
#[tokio::test]
async fn kept_log_evidence_holds_for_its_event_version_only() {
    const REPLACE: &str = "WITH old AS (DELETE FROM shop.collection_event \
                                            WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8 RETURNING *) \
                               INSERT INTO shop.collection_event \
                               SELECT (jsonb_populate_record(NULL::shop.collection_event, \
                                       to_jsonb(old) || jsonb_build_object('metadata', 'replacement payload'))).* FROM old";
    const CHANGE: &str = "UPDATE shop.collection_event SET metadata = 'replacement payload' \
                              WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8";
    const DUE: &str = "UPDATE shop.curation_attestation_retry \
                           SET retry_after = timezone('UTC', now()) - interval '1 second'";
    for case in [
        "replaced while its log is read",
        "changed after its log was kept",
    ] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        let (rpc_url, chain, graph_url, _) = all_negatives(&pool, false).await;
        assert_eq!(repair(&pool, &rpc_url, &graph_url, 1000).await.negatives, 3);
        for statement in [
            "DELETE FROM shop.collection_event_tx WHERE block_number = 97780435 AND log_index = 8",
            "UPDATE shop.curation_attestation SET negatives_at = NULL",
        ] {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }
        if case == "replaced while its log is read" {
            *chain.meanwhile.lock().unwrap() = Some((pool.clone(), vec![REPLACE.into()]));
        }
        chain.tx_errors.lock().unwrap().insert(97_780_435);
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        let kept: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.curation_attestation_log WHERE block_number = 97780435",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            kept,
            i64::from(case == "changed after its log was kept"),
            "{case}"
        );
        chain.tx_errors.lock().unwrap().clear();
        if case == "changed after its log was kept" {
            sqlx::query(CHANGE).execute(&pool).await.unwrap();
            chain.poison.lock().unwrap().insert(97_780_435);
        }
        let scan = scan_id(&pool).await;
        sqlx::query(DUE).execute(&pool).await.unwrap();
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(
            (done.confirmed, done.negatives, done.disagreed),
            (0, 0, 0),
            "{case}: settled on the scan that did not cover it: {done:?}"
        );
        if case == "changed after its log was kept" {
            let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
            assert_eq!(
                (done.confirmed, done.negatives, done.disagreed),
                (0, 0, 0),
                "{case}: {done:?}"
            );
            assert_eq!(scan_id(&pool).await, scan + 1, "{case}");
            let kept: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM shop.curation_attestation_log WHERE block_number = 97780435",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(kept, 0, "{case}: stale evidence kept");
            chain.poison.lock().unwrap().clear();
            sqlx::query(DUE).execute(&pool).await.unwrap();
        }
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!((done.negatives, done.disagreed), (0, 1), "{case}: {done:?}");
        assert_eq!(disagreements(&pool).await, vec![(97_780_435, 8)], "{case}");
        assert!(
            reasons(&pool).await[0].starts_with("contradicts: the chain's log"),
            "{case}"
        );
        assert_eq!(counts(&pool).await.rowless, 1, "{case}");
        assert_eq!(scan_id(&pool).await, scan + 1, "{case}");
    }
}

/// Kept evidence names the transaction its log gave; for an attested
/// event it is used only while that is the attested one. Evidence of
/// another hash is ignored, the log read again, and the event confirmed
/// in the same attempt.
#[tokio::test]
async fn kept_evidence_of_another_hash_is_not_used() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    assert_eq!(
        repair_pages(&pool, &rpc_url, &graph_url, 1, 5).await.pages,
        5
    );
    keep_evidence(
        &pool,
        97_732_792,
        9,
        &fixture_hash(&fixture, "0x3c860d157e"),
        3,
    )
    .await;
    let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
    assert_eq!(done.confirmed, 3, "{done:?}");
    assert!(disagreements(&pool).await.is_empty());
}

/// An endpoint that answers none of an array and then answers a plain
/// request refuses arrays: the rest of the process sends it plain
/// requests only, so the refusal costs one round trip. Here the logs'
/// array is refused once (an empty answer, or a JSON-RPC error), and the
/// transactions go plain at once. An endpoint that answers part of an
/// array is not taken for one.
#[tokio::test]
async fn an_endpoint_that_refuses_an_array_gets_plain_requests() {
    use std::sync::atomic::Ordering;
    let fixture = curation_fixture();
    for case in ["refused", "refused with an error", "answered in part"] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, chain) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
        match case {
            "refused" => chain.batchless.store(true, Ordering::SeqCst),
            "refused with an error" => chain.batch_error.store(true, Ordering::SeqCst),
            _ => chain.batch_answers.store(1, Ordering::SeqCst),
        }
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(done.confirmed, 3, "{case}: {done:?}");
        assert_eq!(
            chain.arrays.load(Ordering::SeqCst),
            if case == "answered in part" { 2 } else { 1 },
            "{case}"
        );
    }
}

/// An attempt another worker superseded leaves its successor's
/// scheduling state alone: refused at a pin read after a rewind and a
/// successor's scan (its search mark, failures and backoff untouched);
/// failing at a pin read after a successor's scan on the same walk (no
/// failure counted); answered at a pin read after a successor pinned on
/// the same walk (no new pin over it); and refused after a rewind alone
/// (no search mark for a walk that is gone).
#[tokio::test]
async fn a_superseded_attempt_leaves_its_successors_schedule_alone() {
    use std::sync::atomic::Ordering;
    let fixture = curation_fixture();
    let unserved = format!("0x{:064x}", 999);
    let pinned = format!(
        "INSERT INTO shop.curation_attestation \
                 (network, scan_id, walk_owner, walk_epoch, deployment, block_number, block_hash, failures, retry_after) \
             SELECT 'matic', 99, c.owner_generation, coalesce(w.epoch, 0), 'QmSuccessor', {}, '{}', 2, \
                    timezone('UTC', now()) + interval '1 minute' \
             FROM shop.chain_cursor c LEFT JOIN shop.collection_walk w ON w.network = c.network \
             WHERE c.indexer = 'collections' AND c.network = 'matic'",
        PIN.0, PIN.1
    );
    // The repair's row: scan id, deployment, search mark, failures, backed off.
    type Schedule = (i64, Option<String>, Option<i64>, i32, bool);
    for case in ["refused", "failed", "pinned", "rewound"] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let mut graph = graph_of(&fixture);
        if matches!(case, "refused" | "rewound") {
            graph.at = (PIN.0, unserved.clone());
        }
        let (graph_url, graph) = graph_rpc(graph).await;
        match case {
            "refused" => *graph.before_refusal.lock().unwrap() = Some(pool.clone()),
            "failed" => {
                graph.fail.store(true, Ordering::SeqCst);
                *graph.meanwhile.lock().unwrap() = Some((pool.clone(), vec![SUCCESSOR.into()]));
            }
            "pinned" => {
                *graph.meanwhile.lock().unwrap() = Some((pool.clone(), vec![pinned.clone()]));
            }
            _ => *graph.meanwhile.lock().unwrap() = Some((pool.clone(), vec![RAISE_EPOCH.into()])),
        }
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(done, Default::default(), "{case}");
        let row: Option<Schedule> = sqlx::query_as(
            "SELECT scan_id, deployment, pin_below, failures, retry_after IS NOT NULL \
                 FROM shop.curation_attestation WHERE network = 'matic'",
        )
        .fetch_optional(&pool)
        .await
        .unwrap();
        let successor = match case {
            "pinned" => Some((99, Some("QmSuccessor".to_string()), None, 2, true)),
            "rewound" => None,
            _ => Some((99, None, None, 2, true)),
        };
        assert_eq!(row, successor, "{case}");
    }
}

/// Kept log evidence serves only the candidate it was checked against.
/// Here its event changes to a payload no log attests before the
/// attempt reads it, is restored while the attempt waits on the walk
/// (so the stored event matches the evidence again when it is read),
/// and changes again before the transaction is answered: the candidate
/// the attempt consumes is the changed one, so the evidence does not
/// serve it, the log is read again, and nothing is published for the
/// unattested payload. For an attested event and for a negative alike.
#[tokio::test]
async fn kept_evidence_serves_only_the_candidate_it_was_checked_against() {
    use std::time::Duration;
    const UNATTESTED: &str = "UPDATE shop.collection_event SET metadata = 'unattested' \
                                  WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8";
    for case in ["attested", "negative"] {
        let Some(pool) = crate::db::scratch::isolated_pool(5).await else {
            return;
        };
        let (rpc_url, chain, graph_url) = if case == "attested" {
            let fixture = curation_fixture();
            pre_upgrade(&pool, &fixture).await;
            let (rpc_url, chain) =
                curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
            let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
            (rpc_url, chain, graph_url)
        } else {
            let (rpc_url, chain, graph_url, _) = all_negatives(&pool, false).await;
            (rpc_url, chain, graph_url)
        };
        let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
        assert_eq!(done.confirmed + done.negatives, 3, "{case}: {done:?}");
        for statement in [
            "DELETE FROM shop.collection_event_tx WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
            "UPDATE shop.curation_attestation SET negatives_at = NULL",
        ] {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }
        chain.tx_errors.lock().unwrap().insert(97_780_435);
        repair(&pool, &rpc_url, &graph_url, 1000).await;
        let kept: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.curation_attestation_log WHERE block_number = 97780435 AND log_index = 8",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(kept, 1, "{case}");
        chain.tx_errors.lock().unwrap().clear();
        sqlx::query(
            "UPDATE shop.curation_attestation_retry SET retry_after = timezone('UTC', now())",
        )
        .execute(&pool)
        .await
        .unwrap();
        let checked: Option<String> = sqlx::query_scalar(
            "SELECT metadata FROM shop.collection_event \
                 WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        sqlx::query(UNATTESTED).execute(&pool).await.unwrap();
        let mut barrier = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.collection_walk IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *barrier)
            .await
            .unwrap();
        let holder: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *barrier)
            .await
            .unwrap();
        let worker = {
            let (pool, rpc_url, graph_url) = (pool.clone(), rpc_url.clone(), graph_url.clone());
            tokio::spawn(async move { repair(&pool, &rpc_url, &graph_url, 1000).await })
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let waits: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_locks \
                         WHERE relation = 'shop.collection_walk'::regclass AND NOT granted \
                           AND $1 = ANY (pg_blocking_pids(pid)))",
                )
                .bind(holder)
                .fetch_one(&pool)
                .await
                .unwrap();
                if waits {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the attempt reads its candidates, then waits on the walk");
        sqlx::query(
            "UPDATE shop.collection_event SET metadata = $1 \
                 WHERE network = 'matic' AND block_number = 97780435 AND log_index = 8",
        )
        .bind(&checked)
        .execute(&mut *barrier)
        .await
        .unwrap();
        *chain.before_tx.lock().unwrap() = Some(pool.clone());
        barrier.commit().await.unwrap();
        worker.await.unwrap();
        let published: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM shop.collection_event_tx x \
                                JOIN shop.collection_event e USING (network, block_number, log_index) \
                                WHERE x.resolved AND e.block_number = 97780435 AND e.log_index = 8 \
                                  AND e.metadata = 'unattested')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(!published, "{case}: published for the unattested payload");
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

/// An attempt that finds nothing owed skips the debt check for a minute,
/// then checks it again up to the finalized height of that moment. Debt
/// that finality newly covers, and events the walk stored without their
/// rows (a log without a usable hash), wait at most that minute: the next
/// attempt repairs all three.
#[tokio::test]
async fn nothing_owed_is_checked_again_within_a_minute() {
    use super::super::curation_attestation::idle_now;
    use std::time::Duration;
    let fixture = curation_fixture();
    for case in ["finality reaches it", "stored without rows"] {
        let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
            return;
        };
        pre_upgrade(&pool, &fixture).await;
        let (rpc_url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
        let finalized: u64 = match case {
            "finality reaches it" => 97_000_000,
            _ => {
                sqlx::query("DELETE FROM shop.collection_event")
                    .execute(&pool)
                    .await
                    .unwrap();
                FINALIZED
            }
        };
        let index = crate::chain_index::ChainIndex::new(
            crate::http::Outbound::for_tests(),
            crate::chain_index::IndexSettings::for_tests(),
        );
        index.allow_loopback_for_tests();
        let http = crate::http::Outbound::for_tests();
        super::super::curation_attestation::attest_within(
            &pool,
            &Rpc::at(&http, &rpc_url),
            Some(super::super::curation_attestation::Graph {
                index: &index,
                url: &graph_url,
            }),
            finalized,
            Duration::from_secs(5),
            1000,
            usize::MAX,
        )
        .await
        .unwrap();
        if case == "stored without rows" {
            let hashless: Vec<_> = curation_rows(&fixture)
                .into_iter()
                .map(|r| CollectionEvent { tx_hash: None, ..r })
                .collect();
            let mut conn = pool.acquire().await.unwrap();
            insert_events(&mut conn, ChainNet::Matic, &hashless)
                .await
                .unwrap();
        }
        assert_eq!(counts(&pool).await.rowless, 3, "{case}");
        assert!(idle_now(&pool).await, "{case}: within the minute");
        sqlx::query(
            "UPDATE shop.curation_attestation \
                 SET debt_checked_at = debt_checked_at - interval '61 seconds'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(!idle_now(&pool).await, "{case}: a minute later");
        assert_eq!(
            repair(&pool, &rpc_url, &graph_url, 1000).await.confirmed,
            3,
            "{case}"
        );
    }
}

/// After a handover (the epoch raised) and a minute past the last
/// "nothing owed", the new walk's own scan settles what was owed. The
/// next attempt finds only a dispute left on the walk as it stands and
/// records it, so the one after answers at once with the events table
/// locked.
#[tokio::test]
async fn a_quiet_scan_after_a_handover_is_idle() {
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    sqlx::query("DELETE FROM shop.collection_event")
        .execute(&pool)
        .await
        .unwrap();
    let mut txs = fixture["transactions"].clone();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    txs[&later]["input"] = json!(format!("0x81c9308e{}", "00".repeat(32)));
    txs[&later]["from"] = json!(format!("0x{:040x}", 0xbad));
    let (rpc_url, _) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    repair(&pool, &rpc_url, &graph_url, 1000).await;
    sqlx::query(RAISE_EPOCH).execute(&pool).await.unwrap();
    let hashless: Vec<_> = curation_rows(&fixture)
        .into_iter()
        .map(|r| CollectionEvent { tx_hash: None, ..r })
        .collect();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(&mut conn, ChainNet::Matic, &hashless)
        .await
        .unwrap();
    drop(conn);
    sqlx::query(
        "UPDATE shop.curation_attestation SET debt_checked_at = debt_checked_at - interval '61 seconds'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let done = repair(&pool, &rpc_url, &graph_url, 1000).await;
    assert_eq!((done.confirmed, done.disagreed), (2, 1), "{done:?}");
    // The next attempt finds only the dispute left, and records it.
    assert_eq!(
        repair(&pool, &rpc_url, &graph_url, 1000).await,
        Default::default()
    );
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.collection_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let started = Instant::now();
    repair_within(
        &pool,
        &rpc_url,
        &graph_url,
        1000,
        usize::MAX,
        Duration::from_secs(1),
    )
    .await;
    let took = started.elapsed();
    lock.rollback().await.unwrap();
    assert!(took < Duration::from_millis(500), "{took:?}");
}

/// The status cache is per database server and name, and a read is
/// bounded in wall time, the wait for a connection included: a pool for
/// the same database name on another server gets its own (unknown)
/// counts, and while one database's read waits on a pool with no free
/// connection, another database's cached status answers at once and the
/// waiting read answers null counts within its two seconds.
#[tokio::test]
async fn status_reads_are_per_database_and_bounded_in_wall_time() {
    use super::super::curation_attestation::{read_status, status};
    use std::time::Duration;
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    pre_upgrade(&pool, &curation_fixture()).await;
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
    pre_upgrade(&stalled, &curation_fixture()).await;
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

/// An attempt whose first reads fail backs off only the scan it began
/// on. Here it read no scan, waited on its first candidates read, and
/// meanwhile another worker raised the epoch and installed scan 99: its
/// failure then leaves scan 99 with no failure and no backoff.
#[tokio::test]
async fn an_early_failure_spares_a_successors_scan() {
    use std::time::Duration;
    let Some(pool) = crate::db::scratch::isolated_pool(5).await else {
        return;
    };
    let fixture = curation_fixture();
    pre_upgrade(&pool, &fixture).await;
    let (rpc_url, _) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let (graph_url, _) = graph_rpc(graph_of(&fixture)).await;
    // The events' reads wait on a lock, then fail.
    for statement in [
        "ALTER TABLE shop.collection_event RENAME TO events_behind",
        "CREATE FUNCTION shop.events_fault() RETURNS boolean VOLATILE LANGUAGE plpgsql AS $$ \
             BEGIN PERFORM pg_advisory_xact_lock(901414); RAISE EXCEPTION 'injected read error'; END $$",
        "CREATE VIEW shop.collection_event AS SELECT * FROM shop.events_behind WHERE shop.events_fault()",
    ] {
        sqlx::query(sqlx::AssertSqlSafe(statement))
            .execute(&pool)
            .await
            .unwrap();
    }
    let mut successor = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(901414)")
        .execute(&mut *successor)
        .await
        .unwrap();
    let holder: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *successor)
        .await
        .unwrap();
    let worker = {
        let (pool, rpc_url, graph_url) = (pool.clone(), rpc_url.clone(), graph_url.clone());
        tokio::spawn(async move { repair(&pool, &rpc_url, &graph_url, 1000).await })
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let waits: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted \
                                    AND $1 = ANY (pg_blocking_pids(pid)))",
            )
            .bind(holder)
            .fetch_one(&pool)
            .await
            .unwrap();
            if waits {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the attempt waits on its first candidates read");
    sqlx::query(RAISE_EPOCH)
        .execute(&mut *successor)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO shop.curation_attestation \
                 (network, scan_id, walk_owner, walk_epoch, deployment, block_number, block_hash) \
             SELECT 'matic', 99, c.owner_generation, w.epoch, 'QmSuccessor', $1, $2 \
             FROM shop.chain_cursor c JOIN shop.collection_walk w ON w.network = c.network \
             WHERE c.indexer = 'collections' AND c.network = 'matic'",
    )
    .bind(PIN.0)
    .bind(PIN.1)
    .execute(&mut *successor)
    .await
    .unwrap();
    successor.commit().await.unwrap();
    worker.await.unwrap();
    let state: (i64, i32, bool) = sqlx::query_as(
        "SELECT scan_id, failures, retry_after IS NOT NULL FROM shop.curation_attestation",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (99, 0, false));
}

fn unsettled(reason: &str, attempts: i32) -> Settlement {
    (false, None, false, Some(reason.to_string()), attempts)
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
    let status = curation_settlement(&mut conn, None).await.unwrap();
    assert_eq!(status["reasons"]["undecodable"], 2, "{status}");
    assert_eq!(status["reasons"]["rpc"], 0, "{status}");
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
    assert!(repair_counts_now(&pool).await.complete());
}

/// Rows resolved with a NULL curator before the strict rule read as
/// unknown until checked again by their stored position: one that calls
/// no committee function is kept and marked; a committee call (with a
/// curator or without one) or another transaction at the position goes
/// back to unresolved, and the resolver then reads it. The counts are
/// kept, and a second run reads nothing and changes none.
#[tokio::test]
async fn rows_resolved_before_the_strict_rule_are_checked_again() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    let counts = repair_counts_now(&pool).await;
    // Three of the five are candidates: the `SetApproved` past the rescue
    // start and `OLDER`'s rescue are no curation.
    assert_eq!(
        (counts.unchecked, counts.complete()),
        (3, false),
        "{counts:?}"
    );
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        None,
        "unknown until checked"
    );

    let mut txs = fixture["transactions"].clone();
    txs[&fixture_hash(&fixture, "0x08a1d33095")]["input"] =
        json!(format!("0xa9059cbb{}", "00".repeat(64)));
    txs[&fixture_hash(&fixture, "0xa920b411d3")]["input"] = json!("0x0c53c51c00");
    // Tried three times already: a flip keeps that.
    sqlx::query("UPDATE shop.collection_event_tx SET attempts = 3 WHERE block_number = 97732808")
        .execute(&pool)
        .await
        .unwrap();
    let later = fixture_hash(&fixture, "0x3c860d157e");
    let (url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    chain
        .impostors
        .lock()
        .unwrap()
        .insert(later.clone(), format!("0x{:064x}", 7));
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let done = recheck_curators(&pool, &rpc).await.unwrap();
    assert_eq!(
        done,
        Rechecked {
            checked: 5,
            kept: 1,
            flipped: 4,
            unclassifiable: 1,
            deferred: 0
        }
    );
    assert_eq!(
        settlement_of(&pool, 97_163_148, 413).await,
        (true, None, true, None, 0)
    );
    for log in [9, 10] {
        assert_eq!(
            settlement_of(&pool, 97_732_792, log).await,
            (false, None, false, None, 1),
            "a curator: read again by the resolver"
        );
    }
    assert_eq!(
        settlement_of(&pool, 97_732_808, 165).await,
        unsettled("undecodable", 3)
    );
    // An undecodable call waits its backoff; a curator is read at once.
    let waits: Vec<(i64, i32, bool)> = sqlx::query_as(
        "SELECT block_number, log_index, retry_after > timezone('UTC', now()) \
             FROM shop.collection_event_tx WHERE NOT resolved AND block_number IN (97732792, 97732808) \
             ORDER BY 1, 2",
    )
    .fetch_all(&pool)
    .await
    .unwrap()
    .into_iter()
    .map(|(b, l, w): (i64, i32, Option<bool>)| (b, l, w.unwrap_or(false)))
    .collect();
    assert_eq!(
        waits,
        [
            (97_732_792, 9, false),
            (97_732_792, 10, false),
            (97_732_808, 165, true)
        ]
    );
    assert_eq!(
        settlement_of(&pool, 97_780_435, 8).await,
        unsettled("other_tx", 1)
    );
    let forgotten: Option<i32> = sqlx::query_scalar(
        "SELECT tx_index FROM shop.collection_event_tx WHERE block_number = 97780435",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        forgotten, None,
        "another transaction's position is forgotten"
    );
    let mut conn = pool.acquire().await.unwrap();
    let status = curation_settlement(&mut conn, None).await.unwrap();
    drop(conn);
    assert_eq!(
        status["recheck"],
        json!({ "checked": 5, "kept": 1, "flipped": 4, "unclassifiable": 1 })
    );
    assert_eq!(status["reasons"]["other_tx"], 1, "{status}");
    assert_eq!(repair_counts_now(&pool).await.unchecked, 0);

    assert_eq!(
        recheck_curators(&pool, &rpc).await.unwrap(),
        Rechecked::default()
    );
    let mut conn = pool.acquire().await.unwrap();
    assert_eq!(
        curation_settlement(&mut conn, None).await.unwrap()["recheck"],
        status["recheck"]
    );
    drop(conn);

    // The resolver reads the returned rows under the strict rule.
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    retry_now(&pool).await;
    assert_eq!(
        resolve_curators(&pool, &Rpc::at(&http, &url))
            .await
            .unwrap(),
        4
    );
    assert!(repair_counts_now(&pool).await.complete());
    assert_eq!(
        latest_at(&pool, CREATED, 97_895_000).await,
        Some(Some(subgraph_curation(&fixture, "-8")))
    );
}

/// The check's other outcomes: no transaction at the position and an
/// answer not well-formed go back to unresolved, unclassifiable; a failed
/// request leaves its rows unchecked (unknown, counted against
/// `complete`), deferred, until a later attempt reads them.
#[tokio::test]
async fn a_failed_check_leaves_the_row_unchecked() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    sqlx::query("UPDATE shop.collection_event_tx SET tx_index = 999 WHERE block_number = 97163148")
        .execute(&pool)
        .await
        .unwrap();
    let mut txs = fixture["transactions"].clone();
    txs[&fixture_hash(&fixture, "0x3c860d157e")]["from"] = json!("0xnot-an-address");
    let (url, chain) = curation_rpc(txs, curation_logs_of(&fixture)).await;
    chain.tx_errors.lock().unwrap().insert(97_732_792);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let done = recheck_curators(&pool, &rpc).await.unwrap();
    assert_eq!(
        done,
        Rechecked {
            checked: 3,
            kept: 0,
            flipped: 3,
            unclassifiable: 2,
            deferred: 2
        }
    );
    assert_eq!(
        settlement_of(&pool, 97_163_148, 413).await,
        unsettled("no_tx", 1)
    );
    assert_eq!(
        settlement_of(&pool, 97_780_435, 8).await,
        unsettled("malformed", 1)
    );
    for log in [9, 10] {
        assert_eq!(
            settlement_of(&pool, 97_732_792, log).await,
            (true, None, false, Some("rpc".to_string()), 1),
            "unchecked, deferred"
        );
    }
    let counts = repair_counts_now(&pool).await;
    assert_eq!((counts.unchecked, counts.complete()), (2, false));
    // `/v1/indexes`, with the walk's cursor past the events.
    bind_collections_cursor(&pool, 137).await;
    sqlx::query("UPDATE shop.chain_cursor SET last_block = 97895000 WHERE indexer = 'collections'")
        .execute(&pool)
        .await
        .unwrap();
    let status = super::super::curation_attestation::read_status(&pool).await;
    assert_eq!(status["unchecked"], 2, "{status}");
    assert_eq!(
        status["reasons"],
        json!({ "undecodable": 0, "malformed": 1, "other_tx": 0, "no_tx": 1, "rpc": 2 })
    );
    assert_eq!(
        status["recheck"],
        json!({ "checked": 3, "kept": 0, "flipped": 3, "unclassifiable": 2 })
    );
    assert_eq!(
        recheck_curators(&pool, &rpc).await.unwrap(),
        Rechecked::default()
    );

    chain.tx_errors.lock().unwrap().clear();
    retry_now(&pool).await;
    let done = recheck_curators(&pool, &rpc).await.unwrap();
    assert_eq!((done.checked, done.flipped, done.deferred), (2, 2, 0));
    assert_eq!(repair_counts_now(&pool).await.unchecked, 0);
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
    let status = curation_settlement(&mut conn, None).await.unwrap();
    assert_eq!(status["reasons"]["undecodable"], 0, "{status}");
}

/// Many legacy rows never starve the resolver of new events: with the
/// check's reads stalled past its share, the gate's curation step still
/// resolves the new events in the same attempt, and once the endpoint
/// answers, the check makes progress too (half the resolver's page at
/// most per attempt).
#[tokio::test]
async fn legacy_rows_never_starve_new_events() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let fixture = curation_fixture();
    let mut conn = pool.acquire().await.unwrap();
    insert_events(
        &mut conn,
        ChainNet::Matic,
        &fixture_logs_rows(&fixture["block_times"]),
    )
    .await
    .unwrap();
    let legacy: Vec<i64> = sqlx::query_scalar(
        "WITH picked AS ( \
                 SELECT e.block_number, e.log_index FROM shop.collection_event e \
                 WHERE e.network = 'matic' AND e.block_number NOT IN \
                       (SELECT block_number FROM shop.collection_event_tx) \
                 ORDER BY 1, 2 LIMIT 40) \
             INSERT INTO shop.collection_event_tx (network, block_number, log_index, tx_hash, tx_index, resolved) \
             SELECT 'matic', block_number, log_index, \
                    '0x' || lpad(block_number::text || lpad(log_index::text, 6, '0'), 64, '0'), 0, true \
             FROM picked RETURNING block_number",
    )
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    drop(conn);
    let page = 10_i64;
    assert!(legacy.len() as i64 > page, "{} legacy rows", legacy.len());
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain
        .tx_stalled
        .lock()
        .unwrap()
        .extend(legacy.iter().map(|b| *b as u64));
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);

    // The check's share is a third of the budget, 2 s, short of the 5 s
    // stall, and each of its requests may wait a quarter of it: the batch
    // and the first stalled request take 1 s of its 1.5 s of reads, which
    // leaves 500 ms for its selection and a slow runner, and its save has
    // the share's last 500 ms.
    let budget = std::time::Duration::from_secs(6);
    let (rechecked, resolved) = curate_within(&pool, &rpc, page, 5, budget).await;
    assert_eq!(
        resolved.unwrap(),
        5,
        "every new event, read past the stalled check"
    );
    let rechecked = rechecked.unwrap();
    assert_eq!(rechecked.checked, 0);
    assert!(rechecked.deferred > 0, "{rechecked:?}");
    let (deferred, due): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE reason = 'rpc' AND attempts = 1 \
                                     AND retry_after > timezone('UTC', now())), \
                    count(*) FILTER (WHERE retry_after IS NULL OR retry_after <= timezone('UTC', now())) \
             FROM shop.collection_event_tx WHERE resolved AND curator IS NULL AND NOT strict",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        deferred, rechecked.deferred,
        "each stalled row reached is backed off"
    );
    assert_eq!(
        due + deferred,
        legacy.len() as i64,
        "the rest untouched, due"
    );
    assert_eq!(repair_counts_now(&pool).await.unresolved, 0);

    chain.tx_stalled.lock().unwrap().clear();
    retry_now(&pool).await;
    let (rechecked, _) = curate_within(&pool, &rpc, page, 5, budget).await;
    let rechecked = rechecked.unwrap();
    assert_eq!(rechecked.checked, page / 2, "{rechecked:?}");
    assert_eq!(
        rechecked.unclassifiable,
        page / 2,
        "no transaction at those positions"
    );
}

/// A stalled position never holds the healthy legacy rows: its batch and
/// its own request each cost a quarter of the check's share, the other
/// positions are read in the same attempt, and the stalled row is
/// backed off (`rpc`), so later attempts read past it. It stays unchecked
/// (unknown) while it stalls.
#[tokio::test]
async fn a_stalled_position_never_holds_the_healthy_legacy_rows() {
    let pool = crate::db::scratch::isolated_pool(4).await.unwrap();
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    chain.tx_stalled.lock().unwrap().insert(97_163_148);
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    // As in `legacy_rows_never_starve_new_events`: the check's share is a
    // third of the budget, 2 s, short of the 5 s stall, and each of its
    // requests may wait a quarter of it, so the batch and the stalled
    // request take 1 s of its 1.5 s of reads, leaving 500 ms for its
    // selection and a slow runner, and its save has the share's last
    // 500 ms. The row's backoff (30 s after its first attempt) outlasts
    // the two later attempts, 6 s each at most.
    let budget = std::time::Duration::from_secs(6);
    let (rechecked, resolved) =
        curate_within(&pool, &rpc, TXS_PER_GATE, TXS_PER_CHUNK, budget).await;
    let rechecked = rechecked.unwrap();
    assert_eq!(
        (rechecked.checked, rechecked.deferred),
        (4, 1),
        "{rechecked:?}"
    );
    assert_eq!(
        resolved.unwrap(),
        4,
        "the returned rows read in the same attempt"
    );
    let unchecked = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM shop.collection_event_tx WHERE block_number <> 97163148 \
                 AND resolved AND curator IS NULL AND NOT strict",
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    assert_eq!(unchecked().await, 0);
    assert_eq!(
        settlement_of(&pool, 97_163_148, 413).await,
        (true, None, false, Some("rpc".to_string()), 1),
        "unchecked, backed off"
    );
    for _ in 0..2 {
        let (rechecked, resolved) =
            curate_within(&pool, &rpc, TXS_PER_GATE, TXS_PER_CHUNK, budget).await;
        resolved.expect("resolver must finish while the stalled row backs off");
        assert_eq!(
            rechecked.unwrap(),
            Rechecked::default(),
            "the stalled row waits its backoff"
        );
    }
    assert_eq!(
        unchecked().await,
        0,
        "healthy rows stay checked across retries"
    );
}

/// The check skips a locked legacy row. The resolver starts reading new
/// events within the check's third of the budget while the lock is held.
#[tokio::test]
async fn a_locked_legacy_row_never_spends_the_resolvers_share() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    sqlx::query(
        "UPDATE shop.collection_event_tx SET resolved = false WHERE block_number <> 97163148",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (url, chain) =
        curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let mut writer = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM shop.collection_event_tx WHERE block_number = 97163148 FOR UPDATE")
        .execute(&mut *writer)
        .await
        .unwrap();
    let budget = std::time::Duration::from_secs(6);
    let started = std::time::Instant::now();
    let (rechecked, resolved) = tokio::time::timeout(
        std::time::Duration::from_secs(9),
        curate_within(&pool, &rpc, TXS_PER_GATE, TXS_PER_CHUNK, budget),
    )
    .await
    .expect("the curation step keeps to its budget");
    assert_eq!(resolved.unwrap(), 4, "the new events keep their share");
    assert_eq!(rechecked.unwrap().checked, 0, "the locked row is skipped");
    // The only legacy row is locked, so the first RPC belongs to the
    // resolver. Its arrival bounds the check independently of later I/O.
    let first = chain.first_request.get().unwrap().duration_since(started);
    assert!(
        first <= budget / 3,
        "the resolver's first RPC took {first:?}"
    );
    writer.rollback().await.unwrap();
    assert_eq!(
        settlement_of(&pool, 97_163_148, 413).await,
        (true, None, false, None, 0),
        "the locked row is left unchecked"
    );
}

#[tokio::test]
async fn a_locked_legacy_row_cannot_spend_the_new_rows_share() {
    let pool = crate::db::scratch::isolated_pool(4).await.unwrap();
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    sqlx::query("UPDATE shop.collection_event_tx SET resolved=false WHERE block_number<>97163148")
        .execute(&pool)
        .await
        .unwrap();
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let mut writer = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM shop.collection_event_tx WHERE block_number=97163148 FOR UPDATE")
        .execute(&mut *writer)
        .await
        .unwrap();
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        curate_within(
            &pool,
            &rpc,
            TXS_PER_GATE,
            TXS_PER_CHUNK,
            std::time::Duration::from_millis(1500),
        ),
    )
    .await;
    writer.rollback().await.unwrap();
    let (_, new) = result
        .expect("the legacy row lock exhausted the whole 1.5 s gate budget and the 3 s test guard");
    assert_eq!(new.unwrap(), 4, "new events must keep their share");
}

/// A row's transaction's other legacy rows at its position are read with
/// it, each written through its own fenced write: here the other event
/// of the transaction is beyond the page and not due yet, and both are
/// checked by the one read.
#[tokio::test]
async fn a_rows_siblings_are_read_with_it() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    sqlx::query("UPDATE shop.collection_event_tx SET attempts = 5 WHERE block_number <> 97732792")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE shop.collection_event_tx SET attempts = 1, \
                 retry_after = timezone('UTC', now()) + interval '1 hour' \
             WHERE block_number = 97732792 AND log_index = 10",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (url, _) = curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
    let http = crate::http::Outbound::for_tests();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let done = recheck_until(&pool, &Rpc::at(&http, &url), 1, TXS_PER_CHUNK, deadline)
        .await
        .unwrap();
    assert_eq!((done.checked, done.flipped), (2, 2), "{done:?}");
    for log in [9, 10] {
        assert_eq!(
            settlement_of(&pool, 97_732_792, log).await,
            (false, None, false, None, 1),
            "a curator: both events read again by the resolver"
        );
    }
    assert_eq!(
        repair_counts_now(&pool).await.unchecked,
        1,
        "the others wait their turn"
    );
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
        curate_within(
            &pool,
            &rpc,
            TXS_PER_GATE,
            TXS_PER_CHUNK,
            Duration::from_millis(1500),
        ),
    )
    .await;
    writer.rollback().await.unwrap();
    let (_, new) = result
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
    let (_, resolved) = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        curate_within(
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
    for legacy in [false, true] {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        if legacy {
            legacy_curations(&pool, &fixture).await;
        } else {
            let mut conn = pool.acquire().await.unwrap();
            insert_events(&mut conn, ChainNet::Matic, &curation_rows(&fixture))
                .await
                .unwrap();
        }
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
        if legacy {
            assert_eq!(recheck_curators(&pool, &rpc).await.unwrap().deferred, 1);
        } else {
            resolve_curators(&pool, &rpc).await.unwrap();
        }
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
            "the due event deferred, legacy {legacy}"
        );
        assert_eq!(
            (rows[1].1, rows[1].2.as_deref(), rows[1].3),
            (2, None, Some(later)),
            "the waiting event left as it was, legacy {legacy}"
        );
    }
}

async fn run_oversized_failure(legacy: bool) {
    let pool = crate::db::scratch::isolated_pool(3).await.unwrap();
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    if !legacy {
        sqlx::query("UPDATE shop.collection_event_tx SET resolved = false")
            .execute(&pool)
            .await
            .unwrap();
    }
    let cap = rows_per_attempt(if legacy {
        recheck_page(TXS_PER_GATE)
    } else {
        TXS_PER_GATE
    });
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
        if legacy {
            recheck_curators(&pool, &rpc).await.unwrap();
        } else {
            resolve_curators(&pool, &rpc).await.unwrap();
        }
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
async fn large_failing_resolver_transaction_does_not_hide_due_events() {
    run_oversized_failure(false).await;
}

#[tokio::test]
async fn large_failing_legacy_position_does_not_hide_due_events() {
    run_oversized_failure(true).await;
}

#[tokio::test]
async fn one_locked_event_cannot_hide_a_healthy_group_that_fits_the_cap() {
    let pool = crate::db::scratch::isolated_pool(4).await.unwrap();
    let fixture = curation_fixture();
    legacy_curations(&pool, &fixture).await;
    sqlx::query("UPDATE shop.collection_event_tx SET resolved=false")
        .execute(&pool)
        .await
        .unwrap();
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

/// The rows a pass of the resolution, or of the check (`legacy`), takes
/// at most.
fn pass_rows(legacy: bool) -> i64 {
    rows_per_attempt(page_of(legacy))
}

/// The fixture's events, unresolved (`legacy` false) or as rows resolved
/// before the strict rule (`legacy` true); `None` without a scratch
/// database.
async fn curations_of(legacy: bool) -> Option<PgPool> {
    let pool = crate::db::scratch::isolated_pool(4).await?;
    legacy_curations(&pool, &curation_fixture()).await;
    if !legacy {
        sqlx::query("UPDATE shop.collection_event_tx SET resolved = false")
            .execute(&pool)
            .await
            .unwrap();
    }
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

/// One pass of the resolution, or of the check (`legacy`), of `page`
/// transactions (positions).
async fn one_pass(pool: &PgPool, rpc: &Rpc<'_>, legacy: bool, page: i64) {
    one_pass_by(pool, rpc, legacy, page, TXS_PER_CHUNK).await;
}

/// [`one_pass`], `chunk` transactions (positions) read at a time.
async fn one_pass_by(pool: &PgPool, rpc: &Rpc<'_>, legacy: bool, page: i64, chunk: usize) {
    let budget = std::time::Duration::from_secs(3);
    let deadline = std::time::Instant::now() + budget;
    if legacy {
        recheck_until(pool, rpc, page, chunk, deadline)
            .await
            .unwrap();
    } else {
        resolve_curators_until(pool, rpc, page, chunk, deadline, budget / 3)
            .await
            .unwrap();
    }
}

/// The page of a pass of the resolution, or of the check (`legacy`).
fn page_of(legacy: bool) -> i64 {
    if legacy {
        recheck_page(TXS_PER_GATE)
    } else {
        TXS_PER_GATE
    }
}

/// The rows of `block` (all but it, `other`) a pass has read: `strict`
/// once read, `attempts` once deferred or flipped; and those it has not.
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
/// too; the waiting events keep their retry, in the resolution and in
/// the check alike.
#[tokio::test]
async fn waiting_events_ahead_never_push_the_due_ones_out() {
    let fixture = curation_fixture();
    for legacy in [false, true] {
        let Some(pool) = curations_of(legacy).await else {
            return;
        };
        let waiting = pass_rows(legacy) + 50;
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
        let page = page_of(legacy);
        one_pass(&pool, &rpc, legacy, page).await;
        assert_eq!(
            progress_at(&pool, 97_163_148, true).await,
            (4, 0),
            "the due events behind it, legacy {legacy}"
        );
        let (_, _, strict, reason, attempts) = settlement_of(&pool, 97_163_148, 413).await;
        assert_eq!(
            (strict, reason.as_deref(), attempts),
            (false, Some("rpc"), 1),
            "its due event deferred, legacy {legacy}"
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
        assert_eq!(
            untouched, waiting,
            "the waiting events' retry, legacy {legacy}"
        );
    }
}

/// A row another writer holds, first in line, in a transaction whose
/// other events are due, ahead of a transaction of exactly a pass's
/// rows: the large transaction is read in the first pass and done by the
/// next, and the held row is read once it is free, in the resolution and
/// in the check alike.
#[tokio::test]
async fn a_held_row_ahead_never_holds_a_large_transaction_back() {
    let fixture = curation_fixture();
    for legacy in [false, true] {
        let Some(pool) = curations_of(legacy).await else {
            return;
        };
        let rows = pass_rows(legacy);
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
        let (url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        let page = page_of(legacy);
        one_pass(&pool, &rpc, legacy, page).await;
        let (read, _) = progress_at(&pool, 97_732_792, false).await;
        assert!(
            read > 0,
            "the large transaction read in the first pass, legacy {legacy}"
        );
        one_pass(&pool, &rpc, legacy, page).await;
        assert_eq!(
            progress_at(&pool, 97_732_792, false).await,
            (rows, 0),
            "the large transaction done by the next pass, legacy {legacy}"
        );
        assert_eq!(
            progress_at(&pool, 97_163_148, false).await,
            (2, 1),
            "its free events read, the held one left as it was, legacy {legacy}"
        );
        writer.rollback().await.unwrap();
        one_pass(&pool, &rpc, legacy, page).await;
        assert_eq!(
            progress_at(&pool, 97_163_148, false).await,
            (3, 0),
            "the held row read once free, legacy {legacy}"
        );
    }
}

/// A transaction whose only due row another writer holds never takes a
/// pass's slot while it is held, however few transactions a pass reads,
/// and a pass's slots count transactions, not rows: passes of one
/// transaction each read the three behind it, one per pass, in the
/// resolution and in the check alike.
#[tokio::test]
async fn a_held_row_never_takes_the_head_slot_pass_after_pass() {
    let fixture = curation_fixture();
    for legacy in [false, true] {
        let Some(pool) = curations_of(legacy).await else {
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
        let (url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        // 97,732,792 (two events), then 97,732,808, then 97,780,435.
        for read in [2, 3, 4] {
            one_pass(&pool, &rpc, legacy, 1).await;
            assert_eq!(
                progress_at(&pool, 97_163_148, true).await,
                (read, 4 - read),
                "one transaction behind it per pass, legacy {legacy}"
            );
        }
        assert_eq!(
            progress_at(&pool, 97_163_148, false).await,
            (0, 1),
            "the held row left as it was, legacy {legacy}"
        );
        writer.rollback().await.unwrap();
    }
}

/// A transaction is one read a pass, its events waiting their retry
/// included: they come with its due event, and take the verdict of the
/// same read, even a transaction at a time, in the resolution and in the
/// check alike.
#[tokio::test]
async fn a_transaction_is_read_once_a_pass_with_its_waiting_events() {
    let fixture = curation_fixture();
    for legacy in [false, true] {
        let Some(pool) = curations_of(legacy).await else {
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
        one_pass_by(&pool, &rpc, legacy, page_of(legacy), 1).await;
        let reads = chain
            .tx_asked
            .lock()
            .unwrap()
            .iter()
            .filter(|(block, _)| *block == 97_163_148)
            .count();
        assert_eq!(reads, 1, "one read of the transaction, legacy {legacy}");
        // Resolved under the strict rule, or kept (strict) or returned
        // (unresolved) by the check.
        let settled: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.collection_event_tx \
                 WHERE block_number = 97163148 \
                   AND CASE WHEN $1 THEN strict OR NOT resolved ELSE resolved AND strict END",
        )
        .bind(legacy)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            settled, 6,
            "every event of it took the read, legacy {legacy}"
        );
    }
}

/// A transaction with more due events than a pass holds rows is taken
/// alone, up to them: the rest of it, and the transactions behind it,
/// come in the next pass, in the resolution and in the check alike.
#[tokio::test]
async fn a_transaction_larger_than_a_pass_is_taken_alone_up_to_its_rows() {
    let fixture = curation_fixture();
    for legacy in [false, true] {
        let Some(pool) = curations_of(legacy).await else {
            return;
        };
        let rows = pass_rows(legacy);
        copy_event(&pool, 97_163_148, 413, 1000, rows + 10).await;
        let (url, _) =
            curation_rpc(fixture["transactions"].clone(), curation_logs_of(&fixture)).await;
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, &url);
        one_pass(&pool, &rpc, legacy, page_of(legacy)).await;
        assert_eq!(
            progress_at(&pool, 97_163_148, false).await,
            (rows, 11),
            "the pass's rows of it, legacy {legacy}"
        );
        assert_eq!(
            progress_at(&pool, 97_163_148, true).await,
            (0, 4),
            "taken alone, legacy {legacy}"
        );
        one_pass(&pool, &rpc, legacy, page_of(legacy)).await;
        assert_eq!(
            progress_at(&pool, 97_163_148, false).await,
            (rows + 11, 0),
            "the rest of it, legacy {legacy}"
        );
        assert_eq!(
            progress_at(&pool, 97_163_148, true).await,
            (4, 0),
            "the transactions behind it, legacy {legacy}"
        );
    }
}

/// An answer at a kept position that is not a transaction answer (a hash
/// that is no transaction hash) says nothing of the position: the row
/// keeps its index and is deferred (`malformed`), as for an envelope
/// without a result, in the resolution and in the check alike.
#[tokio::test]
async fn an_unreadable_answer_keeps_the_index() {
    let fixture = curation_fixture();
    for legacy in [false, true] {
        let Some(pool) = curations_of(legacy).await else {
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
        one_pass(&pool, &rpc, legacy, page_of(legacy)).await;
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
            "legacy {legacy}"
        );
    }
}

async fn locked_siblings_cannot_displace_selected_rows(legacy: bool) {
    let pool = curations_of(legacy).await.unwrap();
    let fixture = curation_fixture();
    let page = page_of(legacy);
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
        one_pass(&pool, &rpc, legacy, page).await;
    }
    let oldest = progress_at(&pool, 97_163_148, false).await;
    let later = progress_at(&pool, 97_163_148, true).await;
    writer.rollback().await.unwrap();
    for _ in 0..2 {
        one_pass(&pool, &rpc, legacy, page).await;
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

#[tokio::test]
async fn resolver_keeps_the_rows_its_selection_admitted() {
    locked_siblings_cannot_displace_selected_rows(false).await;
}

#[tokio::test]
async fn legacy_recheck_keeps_the_rows_its_selection_admitted() {
    locked_siblings_cannot_displace_selected_rows(true).await;
}

/// Cold-start path: some of the budget is spent reading the cursor.
#[tokio::test]
async fn status_uses_one_deadline_for_cursor_and_live_count() {
    use super::super::curation_attestation::status;
    use std::time::{Duration, Instant};
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    pre_upgrade(&pool, &curation_fixture()).await;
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
    use super::super::curation_attestation::status;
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
    use super::super::curation_attestation::status;
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    sqlx::query(
        "INSERT INTO shop.curation_attestation
             (network, scan_id, walk_owner, walk_epoch, deployment, block_number, block_hash)
             VALUES ('matic', 99, 1, 0, 'QmScan', 1, '0x' || repeat('a', 64))",
    )
    .execute(&pool)
    .await
    .unwrap();
    let live = status(&pool).await;
    assert_eq!(live["scan"]["id"], 99);
    assert!(live["rowless"].is_null());
    assert_eq!(live["stale"], serde_json::json!(true), "live={live}");
}
