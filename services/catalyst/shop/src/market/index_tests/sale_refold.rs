use super::*;
use crate::market::{sale_fold, sale_history};

async fn seed(pool: &PgPool, chain: &FakeChain, first: u64, count: u64) {
    let tip = first + count;
    sqlx::query("INSERT INTO shop.chain_cursor(indexer,network,chain_id,start_block,last_block,last_block_hash,
        full_history,folded_block,folded_at,sale_input_version,sale_verified_through,sale_covered_rewinds)
        SELECT name,'matic',137,1,$1,$2,true,$1,timezone('UTC',now()),1,$1,0
        FROM unnest(ARRAY['nft','sales','trade_events']) name")
        .bind(tip as i64).bind(chain.hash_of(tip)).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.nft_contract(network,contract_address,walked_from_block) VALUES('matic',$1,1)")
        .bind(CARL).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,
         contract_address,token_id,from_address,to_address,amount,tx_hash)
         SELECT 'matic',$1::bigint+i,1,86400*i,'order_successful',$3,$4,i,$5,$6,75,'0x'||lpad(to_hex(i),64,'0')
         FROM generate_series(1::bigint,$2) i")
        .bind(first as i64).bind(count as i64).bind(nft_index::deployments::Deployments::mainnet(ChainNet::Matic).markets[0].0)
        .bind(CARL).bind(DAVE).bind(BOB).execute(pool).await.unwrap();
    for i in 1..=count {
        order_receipt(chain, first + i, i, DAVE);
    }
}

fn order_receipt(chain: &FakeChain, block: u64, token: u64, seller: &str) {
    let hash = format!("0x{token:064x}");
    let venue = nft_index::deployments::Deployments::mainnet(ChainNet::Matic).markets[0].0;
    let transfer = log_at(
        listings::mana_token(137).unwrap(),
        vec![
            nft_index::TOPIC_TRANSFER.into(),
            topic_addr(BOB),
            topic_addr(seller),
        ],
        (U256::from(75),).abi_encode_params(),
        block,
        0,
    );
    let order = log_at(
        venue,
        vec![
            nft_index::TOPIC_ORDER_SUCCESSFUL.into(),
            topic_word(U256::from(token)),
            topic_addr(seller),
            topic_addr(BOB),
        ],
        (
            FixedBytes::<32>::repeat_byte(1),
            Address::from_str(CARL).unwrap(),
            U256::from(75),
        )
            .abi_encode_params(),
        block,
        1,
    );
    let logs = [transfer, order]
        .iter()
        .map(|l| {
            let mut v = log_json(l);
            v["transactionHash"] = json!(hash);
            v["blockHash"] = json!(chain.hash_of(block));
            v
        })
        .collect::<Vec<_>>();
    chain.receipts.lock().insert(
        hash.clone(),
        json!({"status":"0x1","transactionHash":hash,
        "blockNumber":format!("0x{block:x}"),"blockHash":chain.hash_of(block),"logs":logs}),
    );
}

// A row-by-row economic comparison preserves duplicates. Retry timestamps
// vary independently between the two databases.
async fn economic_rows(pool: &PgPool, table: &str) -> Vec<String> {
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT (to_jsonb(r)-'receipt_attempted_at'-'creator_attempted_at')::text
         FROM shop.{table} r WHERE network='matic' ORDER BY 1"
    )))
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn assert_same_accounting(candidate: &PgPool, reference: &PgPool) {
    for table in [
        "sale_execution",
        "sale_asset",
        "sale_payment",
        "sale_payout",
        "sale_analytics_day",
        "sale_item_day",
        "sale_account_day",
        "sale_account_total",
        "sale_first_purchase",
        "nft_last_sale",
        "sale_covered_collection",
    ] {
        assert_eq!(
            economic_rows(candidate, table).await,
            economic_rows(reference, table).await,
            "{table}"
        );
    }
}

#[tokio::test]
async fn version_linked_refold_matches_a_full_replay_after_a_sale_moves_days() {
    let Some(candidate) = ScratchDb::create().await else {
        return;
    };
    let reference = ScratchDb::create().await.unwrap();
    let first = nft_index::deployments::Deployments::mainnet(ChainNet::Matic).start + 1000;
    let tip = first + 4;
    let chain = FakeChain::new(tip + 4, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(
        candidate.pool.clone(),
        &url,
        index_settings(100, 100),
        false,
    );
    let rpc = Rpc::at(&st.http, &url);
    for db in [&candidate, &reference] {
        seed(&db.pool, &chain, first, 4).await;
        sale_fold::pass(&db.pool, &rpc, ChainNet::Matic)
            .await
            .unwrap();
        assert_eq!(economic_rows(&db.pool, "sale_payment").await.len(), 4);
    }
    let xmin = |pool: PgPool| async move {
        sqlx::query_scalar::<_, String>(
            "SELECT xmin::text FROM shop.sale_execution ORDER BY block_number LIMIT 1",
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let original = xmin(candidate.pool.clone()).await;
    let old_tip = chain.hash_of(tip);
    let old_predecessor = chain.hash_of(tip - 1);
    chain.fork(tip - 1, 0xee, vec![]);
    order_receipt(&chain, tip - 1, 3, ALICE);
    order_receipt(&chain, tip, 4, DAVE);
    for db in [&candidate, &reference] {
        let mut tx = db.pool.begin().await.unwrap();
        sqlx::query(
            "UPDATE shop.nft_event SET block_time=86400*4,from_address=$1 WHERE block_number=$2",
        )
        .bind(ALICE)
        .bind(tip as i64 - 1)
        .execute(&mut *tx)
        .await
        .unwrap();
        let old: uuid::Uuid = sqlx::query_scalar(
            "SELECT sale_input_epoch FROM shop.chain_cursor WHERE indexer='nft'",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        sqlx::query("UPDATE shop.chain_cursor SET sale_input_epoch=gen_random_uuid(),sale_history_revision=sale_history_revision+1 WHERE indexer='nft'")
            .execute(&mut *tx).await.unwrap();
        sale_history::record_change(
            &mut tx,
            "nft",
            ChainNet::Matic,
            Some(old),
            tip as i64 - 1,
            Some(&old_predecessor),
        )
        .await
        .unwrap();
        // A rewind to an earlier common block supersedes the first boundary.
        crate::market::chain_walk::rewind(
            &mut tx,
            "nft",
            ChainNet::Matic,
            (tip as i64, Some(&old_tip)),
            tip as i64 - 2,
            Some((&chain.hash_of(tip - 2), 86400 * 2)),
        )
        .await
        .unwrap();
        let boundary: (i64, String) = sqlx::query_as(
            "SELECT through_block,through_hash FROM shop.sale_input_change WHERE network='matic' AND indexer='nft'",
        ).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(boundary, (tip as i64 - 2, chain.hash_of(tip - 2)));
        // All three producers finish the replacement branch before accounting resumes.
        sqlx::query(
            "UPDATE shop.chain_cursor SET last_block=$1,last_block_hash=$2,folded_block=$1,
              folded_at=timezone('UTC',now()),sale_verified_through=$1 WHERE network='matic'",
        )
        .bind(tip as i64)
        .bind(chain.hash_of(tip))
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert!(
            sale_fold::snapshot(&db.pool, &[ChainNet::Matic], chrono::Utc::now())
                .await
                .unwrap()
                .is_none()
        );
    }
    sqlx::query("DELETE FROM shop.sale_input_change")
        .execute(&reference.pool)
        .await
        .unwrap();
    for db in [&candidate, &reference] {
        sale_fold::pass(&db.pool, &rpc, ChainNet::Matic)
            .await
            .unwrap();
        assert!(
            sale_fold::snapshot(&db.pool, &[ChainNet::Matic], chrono::Utc::now())
                .await
                .unwrap()
                .is_some()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.sale_input_change")
                .fetch_one(&db.pool)
                .await
                .unwrap(),
            0
        );
    }
    assert_eq!(xmin(candidate.pool.clone()).await, original);
    assert_same_accounting(&candidate.pool, &reference.pool).await;
    let mut replies = Vec::new();
    for db in [&candidate, &reference] {
        assert!(
            !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT FROM shop.sale_analytics_day WHERE day=3*86400)"
            )
            .fetch_one(&db.pool)
            .await
            .unwrap()
        );
        sale_fold::test_support::publish(&db.pool, ChainNet::Ethereum, tip as i64).await;
        sqlx::query("INSERT INTO shop.chain_cursor(indexer,network,chain_id,start_block,last_block,last_block_hash,
             full_history,folded_block,folded_at)
             SELECT name,'matic',137,1,$1,$2,true,$1,timezone('UTC',now())
             FROM unnest(ARRAY['collections','committee']) name")
            .bind(tip as i64).bind(chain.hash_of(tip)).execute(&db.pool).await.unwrap();
        sqlx::query("INSERT INTO shop.mirror_state(mirror,network,source_url,last_complete_pass_at)
            SELECT 'items',net,'fixture',timezone('UTC',now()) FROM unnest(ARRAY['ethereum','matic']) net")
            .execute(&db.pool).await.unwrap();
        let state = state_over(
            db.pool.clone(),
            &url,
            IndexSettings {
                sales_enabled: true,
                collections_enabled: true,
                committee_enabled: true,
                ..index_settings(100, 100)
            },
            false,
        );
        let app = crate::market::market_router(state);
        let mut results = Vec::new();
        for path in [
            "/v1/sales?network=matic".into(),
            format!("/v1/sales/summary?network=matic&seller={ALICE}"),
            format!("/v1/accounts?address={BOB}"),
            "/v1/rankings/collectors/all".into(),
        ] {
            let (status, result) = get_json(&app, &path).await;
            assert_eq!(status, StatusCode::OK, "{path}: {result}");
            results.push(result);
        }
        replies.push(results);
    }
    assert_eq!(replies[0], replies[1]);
    // A linked but noncanonical predecessor must force a full replay.
    let mut tx = candidate.pool.begin().await.unwrap();
    sqlx::query("UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1 WHERE network='matic' AND indexer='nft'").execute(&mut *tx).await.unwrap();
    sale_history::record_change(
        &mut tx,
        "nft",
        ChainNet::Matic,
        None,
        tip as i64 - 1,
        Some(&format!("0x{:064x}", 0xbad)),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    sale_fold::pass(&candidate.pool, &rpc, ChainNet::Matic)
        .await
        .unwrap();
    assert_ne!(xmin(candidate.pool.clone()).await, original);
    assert_same_accounting(&candidate.pool, &reference.pool).await;
    let before_missing = xmin(candidate.pool.clone()).await;
    let mut tx = candidate.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1
        WHERE indexer='nft' AND network='matic'",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    sale_history::record_change(
        &mut tx,
        "nft",
        ChainNet::Matic,
        None,
        first as i64 - 1,
        Some(&chain.hash_of(first - 1)),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let valid_header = json!({"number": format!("0x{:x}", first-1), "hash": chain.hash_of(first-1), "timestamp": "0x1"});
    for (status, id, result) in [
        (StatusCode::SERVICE_UNAVAILABLE, 1, Value::Null),
        (StatusCode::OK, 97, Value::Null),
        (StatusCode::OK, 97, valid_header),
    ] {
        *chain.header_envelope.lock() = Some((first - 1, status, id, result));
        assert!(
            sale_fold::pass(&candidate.pool, &rpc, ChainNet::Matic)
                .await
                .is_err()
        );
        assert_eq!(xmin(candidate.pool.clone()).await, before_missing);
    }
    *chain.header_envelope.lock() = None;
    *chain.unavailable_http_header.lock() = Some(first - 1);
    assert!(
        sale_fold::pass(&candidate.pool, &rpc, ChainNet::Matic)
            .await
            .is_err()
    );
    assert_eq!(xmin(candidate.pool.clone()).await, before_missing);
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT FROM shop.sale_input_change)")
            .fetch_one(&candidate.pool)
            .await
            .unwrap()
    );
    *chain.unavailable_http_header.lock() = None;
    *chain.missing_headers.lock() = vec![first - 1, tip];
    assert!(
        sale_fold::pass(&candidate.pool, &rpc, ChainNet::Matic)
            .await
            .is_err()
    );
    assert_eq!(xmin(candidate.pool.clone()).await, before_missing);
    assert!(
        sale_fold::snapshot(&candidate.pool, &[ChainNet::Matic], chrono::Utc::now())
            .await
            .unwrap()
            .is_none()
    );
    *chain.missing_headers.lock() = vec![first - 1];
    sale_fold::pass(&candidate.pool, &rpc, ChainNet::Matic)
        .await
        .unwrap();
    assert_ne!(xmin(candidate.pool.clone()).await, before_missing);
    assert_same_accounting(&candidate.pool, &reference.pool).await;
    candidate.drop().await;
    reference.drop().await;
}

#[tokio::test]
async fn full_replay_reasons_count_each_committed_restart_once() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let recorder = dcl_metrics::Registry::new(&[sale_history::FAMILIES])
        .unwrap()
        .build_recorder(dcl_metrics::PrometheusBuilder::new())
        .unwrap();
    let handle = recorder.handle();
    let _local = dcl_metrics::set_default_local_recorder(&recorder);
    let net = ChainNet::Matic;
    let first = nft_index::deployments::Deployments::mainnet(net).start + 1000;
    let chain = FakeChain::new(first + 5, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    let rpc = Rpc::at(&st.http, &url);
    seed(&db.pool, &chain, first, 1).await;

    for (change, reason) in [
        (None, "missing_publication"),
        (
            Some("UPDATE shop.sale_publication SET input_version=999"),
            "incompatible_publication",
        ),
        (
            Some(
                "UPDATE shop.chain_cursor SET sale_input_epoch=gen_random_uuid() WHERE indexer='sales'",
            ),
            "epoch_change",
        ),
        (
            Some(
                "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1 WHERE indexer='sales'",
            ),
            "revision_without_boundary",
        ),
        (
            Some("WITH changed AS (UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1,
                 sale_dirty_from=last_block WHERE indexer IN ('sales','nft') RETURNING *) INSERT INTO shop.sale_input_change
                 SELECT network,indexer,sale_input_epoch,sale_history_revision-1,sale_input_epoch,
                 sale_history_revision,last_block-CASE indexer WHEN 'nft' THEN 2 ELSE 1 END,'0x'||lpad(to_hex(last_block-1),64,'0') FROM changed"),
            "boundary_hash_mismatch",
        ),
        (
            Some("WITH changed AS (UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1
                 WHERE indexer='sales' RETURNING *) INSERT INTO shop.sale_input_change
                 SELECT network,indexer,sale_input_epoch,sale_history_revision-1,sale_input_epoch,
                 sale_history_revision,last_block-1,'0x'||lpad(to_hex(last_block-1),64,'0') FROM changed"),
            "boundary_hash_unavailable",
        ),
        (
            Some("UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1,sale_dirty_from=1 WHERE indexer='sales'"),
            "no_surviving_prefix",
        ),
    ] {
        if reason == "boundary_hash_mismatch" {
            // The first sales answer contradicts the stored hash. A repeat
            // would agree, but another input's null must not erase the first.
            chain.first_header_hash.lock().insert(first, format!("0x{:064x}",0xbad));
            chain.missing_headers.lock().push(first-1);
        }
        if reason == "boundary_hash_unavailable" {
            chain.missing_headers.lock().push(first);
        }
        if let Some(change) = change {
            sqlx::query(change).execute(&db.pool).await.unwrap();
        }
        sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
        sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
        let series = format!(
            "catalyst_index_sales_full_replays_total{{network=\"matic\",reason=\"{reason}\"}} 1"
        );
        assert!(
            handle.render().lines().any(|line| line == series),
            "{}",
            handle.render()
        );
    }
    db.drop().await;
}

#[tokio::test]
async fn rewind_then_hashless_repair_keeps_the_prefix_with_a_legacy_writer() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let first = nft_index::deployments::Deployments::mainnet(net).start + 1000;
    let tip = first + 4;
    let through = tip - 2;
    let chain = FakeChain::new(tip + 4, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let settings = index_settings(4, 100);
    let st = state_over(db.pool.clone(), &url, settings.clone(), false);
    let rpc = Rpc::at(&st.http, &url);
    let reference = ScratchDb::create().await.unwrap();
    seed(&reference.pool, &chain, first, 4).await;
    seed(&db.pool, &chain, first, 4).await;
    sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
    let oldest = || {
        sqlx::query_scalar::<_, String>(
            "SELECT xmin::text FROM shop.sale_execution ORDER BY block_number LIMIT 1",
        )
        .fetch_one(&db.pool)
    };
    let original = oldest().await.unwrap();
    let ix = NftIndex::new(net);
    let owner = chain_walk::test_owner(&db.pool, &ix, &settings).await;
    let mut tx = db.pool.begin().await.unwrap();
    chain_walk::rewind(
        &mut tx,
        "nft",
        net,
        (tip as i64, Some(&chain.hash_of(tip))),
        through as i64,
        Some((&chain.hash_of(through), 86400 * 2)),
    )
    .await
    .unwrap();
    sqlx::query(
        "UPDATE shop.chain_cursor SET last_block=$1,last_block_hash=$2,folded_block=$1,
          folded_at=timezone('UTC',now()) WHERE indexer='nft' AND network='matic'",
    )
    .bind(tip as i64)
    .bind(chain.hash_of(tip))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let spent = sale_history::repair(
        &db.pool,
        &chain_walk::RpcSource::new(rpc),
        &ix,
        &owner,
        Some((tip, &chain.hash_of(tip))),
        4,
        &mut 100,
    )
    .await
    .unwrap();
    assert_eq!(spent.requests, 3, "two tip headers and one archive window");
    let proof: (i64,String,bool) = sqlx::query_as("SELECT p.through_block,p.through_hash,
        p.end_revision=c.sale_history_revision FROM shop.sale_input_change p JOIN shop.chain_cursor c USING(network,indexer)
        WHERE p.network='matic' AND p.indexer='nft'").fetch_one(&db.pool).await.unwrap();
    assert_eq!(proof, (through as i64, chain.hash_of(through), true));
    order_receipt(&chain, tip - 1, 3, ALICE);
    for pool in [&db.pool, &reference.pool] {
        sqlx::query(
            "UPDATE shop.nft_event SET from_address=$1,block_time=4*86400 WHERE block_number=$2",
        )
        .bind(ALICE)
        .bind(tip as i64 - 1)
        .execute(pool)
        .await
        .unwrap();
    }
    sale_fold::pass(&reference.pool, &rpc, net).await.unwrap();
    // An older same-epoch writer still accumulates the dirty block and leaves
    // this proof's end revision behind. The independently bounded prefix survives.
    sqlx::query(
        "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1,
         sale_dirty_from=least(sale_dirty_from,$1) WHERE network='matic' AND indexer='nft'",
    )
    .bind(tip as i64)
    .execute(&db.pool)
    .await
    .unwrap();
    sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
    assert_eq!(oldest().await.unwrap(), original);
    assert!(
        sale_fold::snapshot(&db.pool, &[net], chrono::Utc::now())
            .await
            .unwrap()
            .is_some()
    );
    assert_same_accounting(&db.pool, &reference.pool).await;
    // A linked witness can also be pruned while the same-epoch dirty block
    // still independently proves the suffix.
    let mut tx = db.pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1,
        sale_dirty_from=$1 WHERE network='matic' AND indexer='nft'",
    )
    .bind(through as i64 + 1)
    .execute(&mut *tx)
    .await
    .unwrap();
    sale_history::record_change(
        &mut tx,
        "nft",
        net,
        None,
        through as i64,
        Some(&chain.hash_of(through)),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    chain.missing_headers.lock().push(through);
    sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
    assert_eq!(oldest().await.unwrap(), original);
    assert_same_accounting(&db.pool, &reference.pool).await;
    // This window has spare budget but the predecessor is pruned. The
    // ordinary tip brackets and versioned dirty block still cover the repair.
    chain.missing_headers.lock().push(through);
    sqlx::query("UPDATE shop.chain_cursor SET sale_verified_through=$1 WHERE network='matic' AND indexer='nft'")
        .bind(through as i64).execute(&db.pool).await.unwrap();
    *chain.unavailable_http_header.lock() = Some(through);
    assert!(
        sale_history::repair(
            &db.pool,
            &chain_walk::RpcSource::new(rpc),
            &ix,
            &owner,
            Some((tip, &chain.hash_of(tip))),
            10,
            &mut 100
        )
        .await
        .is_err()
    );
    assert_eq!(
        sale_history::pending(&db.pool, &ix).await.unwrap(),
        Some(through as i64 + 1)
    );
    *chain.unavailable_http_header.lock() = None;
    let spent = sale_history::repair(
        &db.pool,
        &chain_walk::RpcSource::new(rpc),
        &ix,
        &owner,
        Some((tip, &chain.hash_of(tip))),
        10,
        &mut 100,
    )
    .await
    .unwrap();
    assert_eq!(spent.requests, 4);
    assert!(
        sale_history::pending(&db.pool, &ix)
            .await
            .unwrap()
            .is_none()
    );
    sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
    assert_eq!(oldest().await.unwrap(), original);
    reference.drop().await;
    db.drop().await;
}

#[tokio::test]
async fn a_disputed_blocks_sales_are_replaced_across_writer_handovers() {
    let Some(reference) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let first = nft_index::deployments::Deployments::mainnet(net).start + 1000;
    let disputed = first + 2;
    let chain = FakeChain::new(first + 8, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let state = state_over(
        reference.pool.clone(),
        &url,
        index_settings(100, 100),
        false,
    );
    let rpc = Rpc::at(&state.http, &url);
    let correct = |pool: PgPool| async move {
        sqlx::query(
            "UPDATE shop.nft_event SET from_address=$1,block_time=3*86400 WHERE block_number=$2",
        )
        .bind(ALICE)
        .bind(disputed as i64)
        .execute(&pool)
        .await
        .unwrap();
    };
    seed(&reference.pool, &chain, first, 4).await;
    correct(reference.pool.clone()).await;
    order_receipt(&chain, disputed, 2, ALICE);
    sale_fold::pass(&reference.pool, &rpc, net).await.unwrap();
    let canonical = chain.hash_of(disputed);
    let other = format!("0x{:064x}", 0xbad);
    for (gap_before_disagreement, later_window, another_new_writer) in [
        (false, false, false),
        (false, false, true),
        (true, false, false),
        (true, true, true),
    ] {
        let db = ScratchDb::create().await.unwrap();
        seed(&db.pool, &chain, first, 4).await;
        sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
        correct(db.pool.clone()).await;
        order_receipt(&chain, disputed, 2, ALICE);
        let mut tx = db.pool.begin().await.unwrap();
        for observation in [Some(canonical.as_str()), None, Some(other.as_str())] {
            if gap_before_disagreement && observation == Some(other.as_str()) {
                sqlx::query(
                    "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1
                     WHERE indexer='nft' AND network='matic'",
                )
                .execute(&mut *tx)
                .await
                .unwrap();
                if later_window {
                    sqlx::query(
                        "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1
                         WHERE indexer='nft' AND network='matic'",
                    )
                    .execute(&mut *tx)
                    .await
                    .unwrap();
                    sale_history::record_change(
                        &mut tx,
                        "nft",
                        net,
                        None,
                        disputed as i64 + 1,
                        Some(&chain.hash_of(disputed + 1)),
                    )
                    .await
                    .unwrap();
                }
            }
            sqlx::query(
                "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1,
                 sale_dirty_from=least(sale_dirty_from,$1) WHERE indexer='nft' AND network='matic'",
            )
            .bind(disputed as i64 + 1)
            .execute(&mut *tx)
            .await
            .unwrap();
            sale_history::record_change(&mut tx, "nft", net, None, disputed as i64, observation)
                .await
                .unwrap();
        }
        // A legacy consumer also sees a full replay boundary.
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT sale_dirty_from FROM shop.chain_cursor
             WHERE indexer='nft' AND network='matic'"
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
            0
        );
        // Model the narrower legacy state from before the disagreement was
        // reflected in sale_dirty_from: it cannot erase the stored dispute.
        sqlx::query(
            "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1,
             sale_dirty_from=$1 WHERE indexer='nft' AND network='matic'",
        )
        .bind(disputed as i64 + 1)
        .execute(&mut *tx)
        .await
        .unwrap();
        if another_new_writer {
            sqlx::query(
                "UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1
                 WHERE indexer='nft' AND network='matic'",
            )
            .execute(&mut *tx)
            .await
            .unwrap();
            sale_history::record_change(
                &mut tx,
                "nft",
                net,
                None,
                disputed as i64 + 1,
                Some(&chain.hash_of(disputed + 1)),
            )
            .await
            .unwrap();
        }
        assert!(
            sqlx::query_scalar::<_, bool>(
                "SELECT through_hash IS NULL FROM shop.sale_input_change
             WHERE indexer='nft' AND network='matic'"
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap()
        );
        tx.commit().await.unwrap();
        sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
        assert_same_accounting(&db.pool, &reference.pool).await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.sale_input_change")
                .fetch_one(&db.pool)
                .await
                .unwrap(),
            0
        );
        db.drop().await;
    }
    reference.drop().await;
}

#[tokio::test]
async fn a_pruned_input_keeps_the_other_epoch_proof_and_a_missing_marker_retries() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let first = nft_index::deployments::Deployments::mainnet(net).start + 1000;
    let tip = first + 4;
    let chain = FakeChain::new(tip + 8, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let state = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    let rpc = Rpc::at(&state.http, &url);
    seed(&db.pool, &chain, first, 4).await;
    sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
    let oldest = || {
        sqlx::query_scalar::<_, String>(
            "SELECT xmin::text FROM shop.sale_execution ORDER BY block_number LIMIT 1",
        )
        .fetch_one(&db.pool)
    };
    let original = oldest().await.unwrap();
    for boundary in [tip - 1, tip + 1] {
        let mut tx = db.pool.begin().await.unwrap();
        let prior=sqlx::query_scalar("SELECT sale_input_epoch FROM shop.chain_cursor WHERE indexer='trade_events' AND network='matic'")
            .fetch_one(&mut *tx).await.unwrap();
        sqlx::query("UPDATE shop.chain_cursor SET sale_input_epoch=gen_random_uuid(),sale_history_revision=sale_history_revision+1
            WHERE indexer='trade_events' AND network='matic'").execute(&mut *tx).await.unwrap();
        sale_history::record_change(
            &mut tx,
            "trade_events",
            net,
            Some(prior),
            boundary as i64,
            Some(&chain.hash_of(boundary)),
        )
        .await
        .unwrap();
        if boundary < tip {
            let through = tip - 2;
            sqlx::query("UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1,sale_dirty_from=$1
                WHERE indexer='nft' AND network='matic'").bind(through as i64+1).execute(&mut *tx).await.unwrap();
            sale_history::record_change(
                &mut tx,
                "nft",
                net,
                None,
                through as i64,
                Some(&chain.hash_of(through)),
            )
            .await
            .unwrap();
            *chain.missing_headers.lock() = vec![through];
        } else {
            // The new deployment lies ahead of the old accounting marker.
            // A lagging provider can temporarily withhold the marker itself.
            sqlx::query("UPDATE shop.chain_cursor SET last_block=$1,last_block_hash=$2,folded_block=$1,sale_verified_through=$1
                WHERE network='matic'").bind(tip as i64+2).bind(chain.hash_of(tip+2)).execute(&mut *tx).await.unwrap();
            *chain.missing_headers.lock() = vec![tip];
        }
        tx.commit().await.unwrap();
        if boundary > tip {
            assert!(sale_fold::pass(&db.pool, &rpc, net).await.is_err());
            assert!(
                sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT FROM shop.sale_input_change WHERE indexer='trade_events')"
                )
                .fetch_one(&db.pool)
                .await
                .unwrap()
            );
            chain.missing_headers.lock().clear();
        }
        sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
        assert_eq!(oldest().await.unwrap(), original);
        assert!(
            sale_fold::snapshot(&db.pool, &[net], chrono::Utc::now())
                .await
                .unwrap()
                .is_some()
        );
    }
    db.drop().await;
}

#[tokio::test]
async fn conflicting_inputs_at_a_pruned_height_and_at_the_tip_match_full_replay() {
    let net = ChainNet::Matic;
    let first = nft_index::deployments::Deployments::mainnet(net).start + 1000;
    let tip = first + 4;
    for (changed, cursor_tip) in [(tip - 1, tip), (tip, tip), (tip, tip + 1)] {
        let Some(candidate) = ScratchDb::create().await else {
            return;
        };
        let reference = ScratchDb::create().await.unwrap();
        let chain = FakeChain::new(tip + 8, vec![], 1000, 100);
        let url = serve(chain.clone()).await;
        let state = state_over(
            candidate.pool.clone(),
            &url,
            index_settings(100, 100),
            false,
        );
        let rpc = Rpc::at(&state.http, &url);
        for db in [&candidate, &reference] {
            seed(&db.pool, &chain, first, 4).await;
        }
        sale_fold::pass(&candidate.pool, &rpc, net).await.unwrap();
        let old_hash = chain.hash_of(changed);
        chain.fork(changed, 0xee, vec![]);
        for height in changed..=tip {
            order_receipt(
                &chain,
                height,
                height - first,
                if height == changed { ALICE } else { DAVE },
            );
        }
        for db in [&candidate, &reference] {
            let mut tx = db.pool.begin().await.unwrap();
            sqlx::query("UPDATE shop.nft_event SET block_time=block_time+86400,from_address=$1 WHERE network='matic' AND block_number=$2")
                .bind(ALICE).bind(changed as i64).execute(&mut *tx).await.unwrap();
            sqlx::query("UPDATE shop.chain_cursor SET last_block_hash=$1,last_block=$2 WHERE network='matic'")
                .bind(chain.hash_of(cursor_tip)).bind(cursor_tip as i64)
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
        sale_fold::pass(&reference.pool, &rpc, net).await.unwrap();
        let mut tx = candidate.pool.begin().await.unwrap();
        let new_hash = chain.hash_of(changed);
        for (indexer, hash) in [("nft", &old_hash), ("sales", &new_hash)] {
            if indexer == "sales" && changed == tip {
                continue;
            }
            sqlx::query("UPDATE shop.chain_cursor SET sale_history_revision=sale_history_revision+1, sale_dirty_from=$1 WHERE network='matic' AND indexer=$2")
                .bind(changed as i64+1).bind(indexer).execute(&mut *tx).await.unwrap();
            sale_history::record_change(&mut tx, indexer, net, None, changed as i64, Some(hash))
                .await
                .unwrap();
        }
        tx.commit().await.unwrap();
        if changed == tip {
            // The provider serves the old fork once at the output block.
            // Also cover an output below every cursor tip, where only
            // the mandatory window read can expose the contradiction.
            chain.first_header_hash.lock().insert(tip, old_hash);
        } else {
            // Two stored predecessors already disagree before the RPC read.
            chain.missing_headers.lock().push(changed);
        }
        // A full replay needs the changed sale's receipt header. Until it
        // is available, both the proof and the closed read gate survive.
        assert!(sale_fold::pass(&candidate.pool, &rpc, net).await.is_err());
        assert!(
            sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT FROM shop.sale_input_change)")
                .fetch_one(&candidate.pool)
                .await
                .unwrap()
        );
        assert!(
            sale_fold::snapshot(&candidate.pool, &[net], chrono::Utc::now())
                .await
                .unwrap()
                .is_none()
        );
        chain.missing_headers.lock().clear();
        sale_fold::pass(&candidate.pool, &rpc, net).await.unwrap();
        assert_same_accounting(&candidate.pool, &reference.pool).await;
        assert!(
            sale_fold::snapshot(&candidate.pool, &[net], chrono::Utc::now())
                .await
                .unwrap()
                .is_some()
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.sale_input_change")
                .fetch_one(&candidate.pool)
                .await
                .unwrap(),
            0
        );
        reference.drop().await;
        candidate.drop().await;
    }
}

/// Hold the first accounting RPC until the listing drain completes another
/// pass. Only those two operations are eligible on this replica.
#[tokio::test]
async fn listings_advance_while_rpc_calls_stall_sales_accounting() {
    use crate::jobs::{Jobs, LeaseSettings};
    use std::time::Duration;
    use tokio::sync::{Notify, Semaphore};

    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let first = Deployments::mainnet(ChainNet::Matic).start + 1000;
    let chain = FakeChain::new(first + 8, vec![], 1000, 100);
    seed(&db.pool, &chain, first, 4).await;
    let waiting = Arc::new(Notify::new());
    let gate = Arc::new(Semaphore::new(0));
    let pause = {
        let waiting = waiting.clone();
        let gate = gate.clone();
        axum::middleware::from_fn(
            move |req: axum::extract::Request, next: axum::middleware::Next| {
                let waiting = waiting.clone();
                let gate = gate.clone();
                async move {
                    waiting.notify_one();
                    drop(gate.acquire().await.unwrap());
                    next.run(req).await
                }
            },
        )
    };
    let app = Router::new()
        .route("/", post(rpc))
        .layer(pause)
        .with_state(chain);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut settings = index_settings(100, 100);
    settings.sales_enabled = true;
    let state = state_over(db.pool.clone(), &url, settings, false);
    let jobs = Jobs::with_leases(db.pool.clone(), LeaseSettings::default())
        .with_fleet_jobs(false)
        .with_standby_jobs(&["trade-listing-legs", "sales-accounting-matic"])
        .with_first_pass_now(true);
    crate::market::chain_jobs::spawn_jobs(&state, &jobs, None);
    let passes = |name: &str| {
        let op = jobs
            .group_reports()
            .into_iter()
            .find(|op| op.name == name)
            .unwrap();
        assert!(op.last_error.is_none(), "{op:?}");
        op.passes
    };
    tokio::time::timeout(Duration::from_secs(15), async {
        waiting.notified().await;
        let before = passes("trade-listing-legs");
        while passes("trade-listing-legs") == before {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(passes("sales-accounting-matic"), 0);
        gate.add_permits(1);
        while passes("sales-accounting-matic") == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(economic_rows(&db.pool, "sale_payment").await.len(), 4);
    assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    server.abort();
    db.drop().await;
}

/// How many windows accounting read to their end: each samples the head once.
fn windows(chain: &FakeChain) -> usize {
    chain.calls.lock().iter().filter(|c| *c == "head").count()
}

/// The published block and whether readers may take the publication.
async fn published(pool: &PgPool) -> (i64, bool) {
    sqlx::query_as("SELECT block_number,published_at IS NOT NULL FROM shop.sale_publication")
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Windows run back to back read what one window a pass reads, and publish
/// without waiting for the scheduler between them.
#[tokio::test]
async fn a_replay_goes_on_to_its_last_window_in_one_scheduled_pass() {
    let net = ChainNet::Matic;
    let first = Deployments::mainnet(net).start + 1000;
    let mut requests = Vec::new();
    for (budget, passes) in [(Some(std::time::Duration::ZERO), 3), (None, 1)] {
        let Some(db) = ScratchDb::create().await else {
            return;
        };
        let chain = FakeChain::new(first + 204, vec![], 1000, 100);
        let url = serve(chain.clone()).await;
        let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
        let rpc = Rpc::at(&st.http, &url);
        seed(&db.pool, &chain, first, 200).await;
        let jobs = crate::jobs::Jobs::new();
        let ctx = crate::market::market_tests::job_ctx(&jobs).await;
        for pass in 1..=passes {
            match budget {
                Some(budget) => sale_fold::pass_within(&db.pool, &rpc, net, &ctx, budget).await,
                None => sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx).await,
            }
            .unwrap();
            let through = if pass == passes { 200 } else { 96 * pass };
            assert_eq!(
                published(&db.pool).await,
                (first as i64 + through, pass == passes)
            );
        }
        assert_eq!(windows(&chain), 3);
        assert_eq!(economic_rows(&db.pool, "sale_payment").await.len(), 200);
        requests.push(chain.requests.load(Ordering::SeqCst));
        db.drop().await;
    }
    assert_eq!(requests, [30, 30]);
}

/// The windows before a provider error are published progress: the pass that
/// made them succeeds, and the next one, which makes none, fails.
#[tokio::test]
async fn a_provider_error_fails_only_a_pass_without_a_finished_window() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let first = Deployments::mainnet(net).start + 1000;
    let chain = FakeChain::new(first + 204, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    let rpc = Rpc::at(&st.http, &url);
    seed(&db.pool, &chain, first, 200).await;
    let jobs = crate::jobs::Jobs::new();
    let ctx = crate::market::market_tests::job_ctx(&jobs).await;
    // The second window's closing header.
    chain.missing_headers.lock().push(first + 192);
    sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx)
        .await
        .unwrap();
    assert_eq!(published(&db.pool).await, (first as i64 + 96, false));
    let error = sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("returned null"), "{error:#}");
    assert_eq!(published(&db.pool).await, (first as i64 + 96, false));
    chain.missing_headers.lock().clear();
    sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx)
        .await
        .unwrap();
    assert_eq!(published(&db.pool).await, (first as i64 + 200, true));
    db.drop().await;
}

/// A database that stalls until the time limit fails the pass, a finished
/// window or not.
#[tokio::test]
async fn a_database_stall_after_a_finished_window_fails_the_pass() {
    use std::sync::atomic::AtomicBool;

    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let first = Deployments::mainnet(net).start + 1000;
    let chain = FakeChain::new(first + 204, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    let rpc = Rpc::at(&st.http, &url);
    seed(&db.pool, &chain, first, 200).await;
    let jobs = crate::jobs::Jobs::new();
    let ctx = crate::market::market_tests::job_ctx(&jobs).await;
    let stall = Arc::new(AtomicBool::new(false));
    let stalled = Arc::new(tokio::sync::Notify::new());
    let pool = {
        let (stall, stalled) = (stall.clone(), stalled.clone());
        sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_secs(1000))
            .before_acquire(move |_, _| {
                let (stall, stalled) = (stall.clone(), stalled.clone());
                Box::pin(async move {
                    if stall.load(Ordering::SeqCst) {
                        stalled.notify_one();
                        std::future::pending::<()>().await;
                    }
                    Ok(true)
                })
            })
            .connect_with(db.pool.connect_options().as_ref().clone())
            .await
            .unwrap()
    };
    // The second window's closing header. The provider answers once the
    // connection for the writes can no longer be had.
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *chain.gate_at.lock() = Some((first + 192, gate.clone()));
    let mut fold = Box::pin(sale_fold::scheduled_pass(&pool, &rpc, net, &ctx));
    let stalling = tokio::time::timeout(std::time::Duration::from_secs(30), async {
        while chain.probes_waiting.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        stall.store(true, Ordering::SeqCst);
        gate.add_permits(1);
        stalled.notified().await;
    });
    tokio::select! {
        result = &mut fold => panic!("the pass ended before the stall: {result:?}"),
        reached = stalling => reached.unwrap(),
    }
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(301)).await;
    tokio::time::resume();
    let error = fold.await.unwrap_err();
    assert!(
        error.to_string().contains("timed out on the database"),
        "{error:#}"
    );
    assert_eq!(published(&db.pool).await, (first as i64 + 96, false));
    db.drop().await;
}

#[tokio::test]
async fn a_replay_ends_with_its_lease() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let first = Deployments::mainnet(net).start + 1000;
    let chain = FakeChain::new(first + 204, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    let rpc = Rpc::at(&st.http, &url);
    seed(&db.pool, &chain, first, 200).await;
    let jobs = crate::jobs::Jobs::new();
    let ctx = crate::market::market_tests::job_ctx(&jobs).await;
    // The lease goes while the second window reads its closing header.
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *chain.gate_at.lock() = Some((first + 192, gate.clone()));
    let mut fold = Box::pin(sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx));
    let waiting = async {
        while chain.probes_waiting.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    };
    tokio::select! {
        result = &mut fold => panic!("the replay ended before its second window: {result:?}"),
        reached = tokio::time::timeout(std::time::Duration::from_secs(30), waiting) => reached.unwrap(),
    }
    ctx.cancel.cancel();
    let error = fold.await.unwrap_err();
    assert_eq!(
        error.downcast_ref::<std::io::Error>().unwrap().kind(),
        std::io::ErrorKind::Interrupted
    );
    gate.add_permits(1);
    assert_eq!(published(&db.pool).await, (first as i64 + 96, false));
    assert_eq!(windows(&chain), 1);
    db.drop().await;
}

/// With nothing owed a scheduled pass neither asks the provider nor writes.
/// Whatever is owed runs the next pass, through the block the inputs reach.
#[tokio::test]
async fn an_accounting_pass_with_nothing_owed_sends_nothing() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let first = Deployments::mainnet(net).start + 1000;
    let chain = FakeChain::new(first + 5, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    let rpc = Rpc::at(&st.http, &url);
    seed(&db.pool, &chain, first, 1).await;
    let jobs = crate::jobs::Jobs::new();
    let ctx = crate::market::market_tests::job_ctx(&jobs).await;
    let run = || async {
        let before = chain.requests.load(Ordering::SeqCst);
        sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx)
            .await
            .unwrap();
        chain.requests.load(Ordering::SeqCst) - before
    };
    let row = || async {
        sqlx::query_as::<_, (i64, String)>(
            "SELECT block_number,xmin::text FROM shop.sale_publication",
        )
        .fetch_one(&db.pool)
        .await
        .unwrap()
    };
    assert!(run().await > 0);
    let before = chain.requests.load(Ordering::SeqCst);
    sale_fold::pass(&db.pool, &rpc, net).await.unwrap();
    assert_eq!(
        chain.requests.load(Ordering::SeqCst) - before,
        4,
        "what a pass run in full sends with nothing owed"
    );

    let mut tip = first + 1;
    // The last: a store line of an unknown issuer, which readers wait for the
    // pass to certify against the factory's walk.
    for owed in [
        "INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,from_address,to_address)
         SELECT 'matic',last_block,1,86400,'transfer',$1,$1,1,$1,$1 FROM shop.chain_cursor WHERE indexer='nft'",
        "UPDATE shop.sale_publication SET published_at=published_at-interval '1 minute' WHERE $1<>''",
        "UPDATE shop.sale_publication SET last_sale_through=1 WHERE $1<>''",
        "UPDATE shop.sale_publication SET last_sale_generation=gen_random_uuid() WHERE $1<>''",
        "UPDATE shop.sale_publication SET input_version=4 WHERE $1<>''",
        "WITH unread AS (DELETE FROM shop.sale_payout) UPDATE shop.sale_execution SET receipt_read=false,receipt_attempted_at=NULL WHERE $1<>''",
        "UPDATE shop.chain_cursor SET sale_dirty_from=last_block WHERE indexer='nft' AND $1<>''",
        "UPDATE shop.chain_cursor SET sale_input_epoch=gen_random_uuid() WHERE indexer='sales' AND $1<>''",
        "INSERT INTO shop.sale_input_change SELECT network,indexer,sale_input_epoch,sale_history_revision,sale_input_epoch,
         sale_history_revision,last_block,last_block_hash FROM shop.chain_cursor WHERE indexer='sales' AND $1<>''",
        "WITH factory AS (INSERT INTO shop.chain_cursor(indexer,network,chain_id,start_block,last_block,last_block_hash,folded_block,folded_at,full_history)
         SELECT 'collections',network,chain_id,1,last_block,last_block_hash,last_block,folded_at,true FROM shop.chain_cursor WHERE indexer='nft'
         RETURNING last_block)
         INSERT INTO shop.store_sale_line(block_number,bought_log,block_time,ordinal,tx_hash,contract_address,item_id,beneficiary,price)
         SELECT last_block-1,1,1,0,'0x'||repeat('7',64),translate($1,'c','e'),1,$1,1 FROM factory",
    ] {
        tip += 1;
        *chain.head.lock() = tip + 4;
        sqlx::query("UPDATE shop.chain_cursor SET last_block=$1,last_block_hash=$2,folded_block=$1,sale_verified_through=$1")
            .bind(tip as i64).bind(chain.hash_of(tip)).execute(&db.pool).await.unwrap();
        let standing = row().await;
        assert_eq!(run().await, 0, "nothing owed before {owed}");
        assert_eq!(row().await, standing);
        assert_eq!(standing.0, tip as i64 - 1);

        sqlx::query(owed).bind(CARL).execute(&db.pool).await.unwrap();
        assert!(run().await > 0, "{owed}");
        assert_eq!(row().await.0, tip as i64, "{owed}");
        assert_eq!(run().await, 0, "settled: {owed}");
    }
    db.drop().await;
}

/// Each log a reader takes up to the published block, and each repair a pass
/// makes, is owed on its own network and in its own window only.
#[tokio::test]
async fn accounting_owes_every_log_past_the_publication_and_every_due_repair() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    for net in ChainNet::ALL {
        sale_fold::test_support::publish(&db.pool, net, 100).await;
    }
    let mut tx = db.pool.begin().await.unwrap();
    sqlx::query("INSERT INTO shop.sale_exclusion_coverage(network,block_number,generation) SELECT network,block_number,generation FROM shop.sale_publication")
        .execute(&mut *tx).await.unwrap();
    let hash = format!("0x{:064x}", 7);
    // `None`: owed whatever the window.
    for (network, window, change) in [
        ("matic", Some(105), format!("INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id) VALUES('matic',105,1,1,'transfer','{CARL}','{CARL}',1)")),
        ("ethereum", Some(105), format!("INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id) VALUES('ethereum',105,1,1,'name_registered','{CARL}','{CARL}',1)")),
        ("matic", Some(105), format!("INSERT INTO shop.sale_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,item_id,buyer,tx_hash) VALUES('matic',105,1,1,'mint','{CARL}','{CARL}',1,1,'{BOB}','{hash}')")),
        ("matic", Some(105), format!("INSERT INTO shop.trade_event(network,block_number,log_index,block_time,marketplace_address,kind,caller,hashed_signature,tx_hash) VALUES('matic',105,1,1,'{CARL}','signature_cancelled','{BOB}','0x01','{hash}')")),
        ("matic", Some(105), format!("INSERT INTO shop.collection_event(network,block_number,log_index,block_time,kind,contract_address) VALUES('matic',105,1,1,'complete','{CARL}')")),
        ("matic", Some(105), format!("INSERT INTO shop.store_sale_line(block_number,bought_log,block_time,ordinal,tx_hash,contract_address,item_id,beneficiary,price) VALUES(105,1,1,0,'{hash}','{CARL}',1,'{BOB}',1)")),
        ("ethereum", Some(105), format!("INSERT INTO shop.name_purchase(venue,block_number,log_index,block_time,caller,beneficiary,price,name,tx_hash) VALUES('{CARL}',105,1,1,'{BOB}','{BOB}',1,'name','{hash}')")),
        ("ethereum", Some(105), format!("INSERT INTO land_authz.authz_event(block_number,log_index,block_time,token_address,kind,token_id,account) VALUES(105,1,1,'{CARL}','transfer',1,'{BOB}')")),
        ("matic", None, format!("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time) VALUES('matic',50,1,'{hash}','{CARL}','order',1)")),
        ("matic", None, format!("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time,receipt_read,creator_attempted_at) VALUES('matic',50,1,'{hash}','{CARL}','store',1,true,timezone('UTC',now())-interval '6 minutes')")),
        // One due retry is owed whatever else waits for its own.
        ("matic", None, format!("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time,receipt_attempted_at)
            SELECT 'matic',50+n,1,'{hash}','{CARL}','order',1,timezone('UTC',now())-n*interval '3 minutes' FROM generate_series(0,2) n")),
        ("matic", None, format!("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time,receipt_attempted_at)
            VALUES('matic',50,1,'{hash}','{CARL}','order',1,timezone('UTC',now())),('matic',51,1,'{hash}','{CARL}','order',1,NULL)")),
        ("matic", None, format!("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time,receipt_read,creator_attempted_at)
            VALUES('matic',50,1,'{hash}','{CARL}','store',1,true,timezone('UTC',now())),('matic',51,1,'{hash}','{CARL}','store',1,true,NULL)")),
        ("ethereum", None, "DELETE FROM shop.sale_exclusion_coverage WHERE network='ethereum'".into()),
        ("ethereum", None, "INSERT INTO shop.creator_rail_publication(network,window_start,changes) VALUES('ethereum',1,'{\"0\":\"1\"}')".into()),
    ] {
        sqlx::raw_sql("SAVEPOINT change").execute(&mut *tx).await.unwrap();
        for changed in [false, true] {
            if changed {
                sqlx::raw_sql(sqlx::AssertSqlSafe(change.clone())).execute(&mut *tx).await.unwrap();
            }
            for net in ["ethereum", "matic"] {
                for (from, to) in [(100, 104), (104, 105), (105, 110)] {
                    let owed: bool = sqlx::query_scalar(include_str!("../sale_fold/owed.sql"))
                        .bind(net).bind(from as i64).bind(to as i64)
                        .fetch_one(&mut *tx).await.unwrap();
                    assert_eq!(
                        owed,
                        changed && net == network && window.is_none_or(|w| w > from && w <= to),
                        "{net} {from}..{to} {changed}: {change}"
                    );
                }
            }
        }
        sqlx::raw_sql("ROLLBACK TO SAVEPOINT change").execute(&mut *tx).await.unwrap();
    }
    for settled in [
        format!(
            "INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time,receipt_attempted_at) VALUES('matic',50,1,'{hash}','{CARL}','order',1,timezone('UTC',now())-interval '4 minutes')"
        ),
        // Only a Polygon store sale waits for a creator.
        format!(
            "INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time,receipt_read,creator_attempted_at)
             VALUES('matic',51,1,'{hash}','{CARL}','store',1,true,timezone('UTC',now())-interval '4 minutes'),
                ('matic',52,1,'{hash}','{CARL}','order',1,true,NULL),('ethereum',52,1,'{hash}','{CARL}','store',1,true,NULL)"
        ),
        format!(
            "INSERT INTO land_authz.authz_event(block_number,log_index,block_time,token_address,kind,token_id,account) VALUES(105,1,1,'{CARL}','approval',1,'{BOB}')"
        ),
    ] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(settled.clone()))
            .execute(&mut *tx)
            .await
            .unwrap();
        for net in ["ethereum", "matic"] {
            let owed: bool = sqlx::query_scalar(include_str!("../sale_fold/owed.sql"))
                .bind(net)
                .bind(100_i64)
                .bind(110_i64)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            assert!(!owed, "{net}: {settled}");
        }
    }
    drop(tx);
    db.drop().await;
}

/// Neither retry check reads the ledger to learn that nothing is due, however
/// many rows the planner expects: other kinds of sale never have their
/// creator checked, and a provider can refuse many receipts at once.
#[tokio::test]
async fn the_retry_checks_read_their_pending_indexes_not_the_ledger() {
    use sqlx::Row;
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let mut conn = db.pool.acquire().await.unwrap();
    for net in ChainNet::ALL {
        sale_fold::test_support::publish(&db.pool, net, 100_000).await;
    }
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "INSERT INTO shop.sale_exclusion_coverage(network,block_number,generation) SELECT network,block_number,generation FROM shop.sale_publication;
         INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time,receipt_read,receipt_attempted_at,creator_checked)
             SELECT CASE WHEN n%5=0 THEN 'ethereum' ELSE 'matic' END,n,1,'0x'||lpad(to_hex(n),64,'0'),'{CARL}',CASE WHEN n%4=0 THEN 'order' ELSE 'store' END,n,
                 n%10>0,CASE WHEN n%10=0 THEN timezone('UTC',now()) END,n%4>0
             FROM generate_series(1,20000) n;
         ANALYZE shop.sale_execution;
         PREPARE owed(text,bigint,bigint) AS {}",
        include_str!("../sale_fold/owed.sql")
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    for mode in ["custom", "generic"] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "SET plan_cache_mode=force_{mode}_plan"
        )))
        .execute(&mut *conn)
        .await
        .unwrap();
        for net in ["ethereum", "matic"] {
            let plan: Value = sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
                "EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE owed('{net}',100000,100010)"
            )))
            .fetch_one(&mut *conn)
            .await
            .unwrap()
            .get(0);
            let mut nodes = vec![&plan[0]["Plan"]];
            let mut indexes = Vec::new();
            while let Some(node) = nodes.pop() {
                if node["Relation Name"] == "sale_execution" && node["Actual Loops"] != 0 {
                    let read = node["Actual Rows"].as_f64().unwrap()
                        + node["Rows Removed by Filter"].as_f64().unwrap_or_default();
                    assert!(read <= 1.0, "{net}, {mode}: {plan:#}");
                    indexes.push(node["Index Name"].as_str().unwrap_or("none"));
                }
                nodes.extend(node["Plans"].as_array().into_iter().flatten());
            }
            indexes.sort_unstable();
            let expected = [
                "sale_execution_pending_creator",
                "sale_execution_pending_receipt",
            ];
            assert_eq!(
                indexes,
                &expected[usize::from(net == "ethereum")..],
                "{net}, {mode}: {plan:#}"
            );
        }
    }
    drop(conn);
    db.drop().await;
}

/// A latest-sales table to refill takes its windows back to back.
#[tokio::test]
async fn the_latest_sales_refill_in_one_scheduled_pass() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    // Past one refill window of 5,000,000 blocks.
    let first = Deployments::mainnet(net).start + 6_000_000;
    let chain = FakeChain::new(first + 54, vec![], 1000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 100), false);
    let rpc = Rpc::at(&st.http, &url);
    seed(&db.pool, &chain, first, 50).await;
    let jobs = crate::jobs::Jobs::new();
    let ctx = crate::market::market_tests::job_ctx(&jobs).await;
    let tip = first as i64 + 50;
    // About 25 windows of 250,000 blocks: more than one pass on a slow machine.
    for _ in 0..10 {
        sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx)
            .await
            .unwrap();
        if published(&db.pool).await == (tip, true) {
            break;
        }
    }
    assert_eq!(published(&db.pool).await, (tip, true));
    let sold = economic_rows(&db.pool, "nft_last_sale").await;
    assert_eq!(sold.len(), 50);
    for clear in [
        "UPDATE shop.sale_publication SET last_sale_through = NULL",
        "DELETE FROM shop.nft_last_sale",
    ] {
        sqlx::query(clear).execute(&db.pool).await.unwrap();
    }
    sale_fold::scheduled_pass(&db.pool, &rpc, net, &ctx)
        .await
        .unwrap();
    let through: Option<i64> =
        sqlx::query_scalar("SELECT last_sale_through FROM shop.sale_publication")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(through, Some(tip));
    assert_eq!(economic_rows(&db.pool, "nft_last_sale").await, sold);
    db.drop().await;
}
