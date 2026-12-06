use sqlx::PgPool;

async fn assert_slots(pool: &PgPool) {
    let mismatches: i64 = sqlx::query_scalar(
        "WITH ranked AS (
            SELECT network, account AS factory,
                   row_number() OVER (PARTITION BY network, account ORDER BY block_number, log_index)-1 AS slot,
                   contract_address AS address, block_number, log_index
            FROM shop.collection_event WHERE kind='proxy_created' AND account IS NOT NULL),
         expected AS (
             SELECT network, factory, slot, address, block_number,
                    CASE WHEN slot%32=0 THEN log_index END FROM ranked),
         actual AS (
             SELECT network, factory, slot_group*32 + i-1 AS slot, addresses[i], blocks[i], CASE WHEN i=1 THEN first_log END
             FROM shop.collection_factory_slots CROSS JOIN LATERAL generate_subscripts(addresses,1) i),
         differences AS (
             (TABLE expected EXCEPT ALL TABLE actual)
             UNION ALL (TABLE actual EXCEPT ALL TABLE expected))
         SELECT count(*) FROM differences",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(mismatches, 0);
}

#[tokio::test]
async fn factory_slots_seed_once_and_follow_changes_to_chain_positions() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    sqlx::raw_sql(
        "DROP FUNCTION shop.refresh_collection_factory_slots() CASCADE;
         DROP INDEX shop.collection_event_factory_position_idx, shop.collection_hint_pending_proof_idx;
         DROP FUNCTION shop.collection_hint_proof_height(text, bigint);
         DROP TABLE shop.collection_factory_slots, shop.collection_factory_revision;
         INSERT INTO shop.collection_event(network, block_number, log_index, block_time, kind, account, contract_address)
         VALUES ('matic',8,2,1,'proxy_created','factory','same'),
                ('matic',8,3,1,'proxy_created','factory','same'),
                ('matic',9,0,1,'proxy_created','factory','last'),
                ('matic',2,1,1,'proxy_created','other','first'),
                ('ethereum',2,1,1,'proxy_created','factory','first'),
                ('matic',5,0,1,'proxy_created',NULL,'unknown'),
                ('matic',5,1,1,'add_item','factory','unrelated');
         INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
         SELECT 'matic',100,i*2,1,'proxy_created','batch','batch-'||i FROM generate_series(1,63) i",
    )
    .execute(&pool)
    .await
    .unwrap();
    for _ in 0..2 {
        crate::db::schema_migrate::migrate(&pool, crate::db::SCHEMA_SQL, crate::db::MIGRATIONS_SQL)
            .await
            .unwrap();
        assert_slots(&pool).await;
    }
    for change in [
        "INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
         VALUES ('matic',8,1,1,'proxy_created','factory','earlier'),('matic',10,1,1,'proxy_created','other','later')",
        "UPDATE shop.collection_event SET account='other',block_number=7,contract_address='moved'
         WHERE network='matic' AND block_number=8 AND log_index=2",
        "UPDATE shop.collection_event SET kind='proxy_created' WHERE contract_address='unrelated'",
        "UPDATE shop.collection_event SET account='factory' WHERE contract_address='unknown'",
        "UPDATE shop.collection_event SET kind='add_item' WHERE contract_address='earlier'",
        "DELETE FROM shop.collection_event WHERE network='matic' AND block_number>=8",
        "INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
         VALUES ('matic',8,1,1,'proxy_created','factory','replacement')",
        "INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
         SELECT 'matic',100,i*2,1,'proxy_created','batch','fresh-'||i FROM generate_series(1,63) i",
        "INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
         VALUES ('matic',100,65,1,'proxy_created','batch','crosses-boundary')",
        "DELETE FROM shop.collection_event WHERE block_number=100 AND log_index IN (2,65,64,96)",
        "UPDATE shop.collection_event SET log_index=1 WHERE block_number=100 AND log_index=90",
        "TRUNCATE shop.collection_event CASCADE",
    ] {
        sqlx::query(change).execute(&pool).await.unwrap();
        assert_slots(&pool).await;
    }
}

#[tokio::test]
async fn a_stale_factory_writer_retries_against_the_committed_prefix() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let append = "INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
                  VALUES ('matic',$1,1,1,'proxy_created','factory','same')";
    let mut stale = pool.begin().await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *stale)
        .await
        .unwrap();
    sqlx::query("SELECT count(*) FROM shop.collection_factory_slots")
        .execute(&mut *stale)
        .await
        .unwrap();
    sqlx::query(append)
        .bind(10_i64)
        .execute(&pool)
        .await
        .unwrap();
    let err = sqlx::query(append)
        .bind(20_i64)
        .execute(&mut *stale)
        .await
        .unwrap_err();
    assert_eq!(
        err.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("40001")
    );
    stale.rollback().await.unwrap();
    sqlx::query(append)
        .bind(20_i64)
        .execute(&pool)
        .await
        .unwrap();
    assert_slots(&pool).await;
    sqlx::query("UPDATE shop.collection_event SET block_time=123 WHERE kind='proxy_created'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT revision FROM shop.collection_factory_revision WHERE network='matic' AND factory='factory'")
            .fetch_one(&pool).await.unwrap(),
        2
    );
}

#[tokio::test]
async fn overlapping_factory_writes_number_the_committed_events() {
    let Some(pool) = crate::db::scratch::isolated_pool(3).await else {
        return;
    };
    let insert = "INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,account,contract_address)
                  VALUES ('matic',$1,1,1,'proxy_created','factory','same')";
    let mut first = pool.begin().await.unwrap();
    sqlx::query(insert)
        .bind(10_i64)
        .execute(&mut *first)
        .await
        .unwrap();
    let mut second = pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *second)
        .await
        .unwrap();
    let writer = tokio::spawn(async move {
        sqlx::query(insert)
            .bind(20_i64)
            .execute(&mut *second)
            .await
            .unwrap();
        second.commit().await.unwrap();
    });
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while !sqlx::query_scalar::<_, bool>("SELECT cardinality(pg_blocking_pids($1)) > 0")
            .bind(pid)
            .fetch_one(&pool)
            .await
            .unwrap()
        {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the second factory writer reaches the fence");
    first.commit().await.unwrap();
    writer.await.unwrap();
    assert_slots(&pool).await;
}
