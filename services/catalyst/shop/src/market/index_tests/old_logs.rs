//! Endpoints that dropped their old logs, or take long to answer them: what
//! the walks refuse to delete or to call complete over them.

use super::*;

const COLLECTION: &str = "0x00000000000000000000000000000000000000c1";

/// A published Polygon NFT walk over one mint, 10 blocks after its start.
async fn one_mint(db: &ScratchDb) -> (Arc<FakeChain>, String, SharedState, NftIndex, U256) {
    let s = Deployments::mainnet(ChainNet::Matic).start;
    let urn = "urn:decentraland:matic:collections-v2:0xc1";
    seed_collection(&db.pool, "matic", COLLECTION, s + 10, urn, "Pirates").await;
    let token = v2_token(0, 1);
    let mint = transfer(COLLECTION, ZERO, ALICE, token, s + 10, 0);
    let chain = FakeChain::new(s + 2_000, vec![mint], 1_000_000, 100);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(50, 100_000), false);
    (chain, url, st, NftIndex::new(ChainNet::Matic), token)
}

/// What the walk stored: its events, the mint's owner and its cursor.
async fn stored(pool: &PgPool, token: U256) -> (i64, Option<Option<String>>, i64, bool) {
    let (events, block, rebuild) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM shop.nft_event), last_block, rebuild_requested_at IS NOT NULL
         FROM shop.chain_cursor WHERE indexer = 'nft' AND network = 'matic'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let owner = owner_of(pool, "matic", COLLECTION, token).await;
    (events, owner, block, rebuild)
}

fn names_the_missing_logs(pass: anyhow::Result<PassOutcome>, from: u64) {
    let error = format!("{:#}", pass.expect_err("the pass is refused"));
    let wanted = format!("needs an endpoint that serves the logs from block {from}");
    assert!(error.contains(&wanted), "{error}");
}

/// The history a rebuild deletes could not be read again. It stays, and so
/// does the request, which runs once the endpoint has the logs.
#[tokio::test]
async fn a_rebuild_waits_for_an_endpoint_with_the_old_logs() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let s = Deployments::mainnet(ChainNet::Matic).start;
    let (chain, url, st, ix, token) = one_mint(&db).await;
    assert!(publish_nft(&st, &url, &ix).await.published);
    chain.pruned_below.store(s + 1_000, Ordering::SeqCst);
    sqlx::query("UPDATE shop.chain_cursor SET rebuild_requested_at = timezone('UTC', now()), folded_block = NULL, folded_at = NULL, owner_generation = owner_generation + 1 WHERE indexer = 'nft' AND network = 'matic'")
        .execute(&db.pool)
        .await
        .unwrap();
    let before = stored(&db.pool, token).await;
    assert_eq!((before.0, before.3), (1, true));
    for _ in 0..2 {
        names_the_missing_logs(try_pass(&st, &url, &ix).await, s);
        assert_eq!(stored(&db.pool, token).await, before);
    }
    chain.pruned_below.store(0, Ordering::SeqCst);
    assert!(try_pass(&st, &url, &ix).await.unwrap().rebuilt);
    assert!(publish_nft(&st, &url, &ix).await.published);
    let after = stored(&db.pool, token).await;
    assert_eq!((after.0, after.1, after.3), (1, before.1, false));
    db.drop().await;
}

/// A reorg below every recovery point goes back to the start block, as a
/// rebuild does.
#[tokio::test]
async fn a_recovery_from_the_start_waits_for_an_endpoint_with_the_old_logs() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let s = Deployments::mainnet(ChainNet::Matic).start;
    let (chain, url, st, ix, token) = one_mint(&db).await;
    assert!(publish_nft(&st, &url, &ix).await.published);
    let before = stored(&db.pool, token).await;
    let mint = transfer(COLLECTION, ZERO, BOB, token, s + 12, 0);
    chain.fork(s, 0xb1, vec![mint]);
    chain.pruned_below.store(s + 1_000, Ordering::SeqCst);
    for _ in 0..2 {
        names_the_missing_logs(try_pass(&st, &url, &ix).await, s);
        assert_eq!(stored(&db.pool, token).await, before);
    }
    chain.pruned_below.store(0, Ordering::SeqCst);
    let recovered = try_pass(&st, &url, &ix).await.unwrap();
    assert_eq!(recovered.reorg_rewound_to, Some(s as i64 - 1));
    assert!(publish_nft(&st, &url, &ix).await.published);
    assert_eq!(
        owner_of(&db.pool, "matic", COLLECTION, token).await,
        Some(Some(BOB.to_string()))
    );
    db.drop().await;
}

/// A history read from the start over such an endpoint would be published
/// without its old events.
#[tokio::test]
async fn a_first_walk_waits_for_an_endpoint_with_the_old_logs() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let s = Deployments::mainnet(ChainNet::Matic).start;
    let (chain, url, st, ix, token) = one_mint(&db).await;
    chain.pruned_below.store(s + 1_000, Ordering::SeqCst);
    for _ in 0..2 {
        names_the_missing_logs(try_pass(&st, &url, &ix).await, s);
        assert_eq!(
            stored(&db.pool, token).await,
            (0, None, s as i64 - 1, false)
        );
    }
    // A rebuild can leave it the hash of the block before its start. It still
    // walks alone, as a shared walk does not ask for the old logs.
    sqlx::query("UPDATE shop.chain_cursor SET last_block_hash = $1, last_block_time = $2 WHERE indexer = 'nft' AND network = 'matic'")
        .bind(chain.hash_of(s - 1))
        .bind(time_of(s - 1))
        .execute(&db.pool)
        .await
        .unwrap();
    let cursor = chain_walk::cursor(&db.pool, chain_walk::INDEXER_NFT, ChainNet::Matic)
        .await
        .unwrap()
        .unwrap();
    assert!(cursor.last_block_hash.is_some());
    assert_eq!(super::super::chain_group::Checkpoint::of(&cursor), None);
    names_the_missing_logs(try_pass(&st, &url, &ix).await, s);
    chain.pruned_below.store(0, Ordering::SeqCst);
    assert!(publish_nft(&st, &url, &ix).await.published);
    assert_eq!(stored(&db.pool, token).await.0, 1);
    db.drop().await;
}

/// Sales read before their proof existed are checked again from the start.
/// An endpoint that dropped them must not prove that there were none.
#[tokio::test]
async fn a_sales_history_is_not_verified_without_the_old_logs() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Matic;
    let ix = NftIndex::new(net);
    let s = ix.start_block();
    let last = s + 300;
    let data = (
        FixedBytes::<32>::repeat_byte(5),
        Address::from_str(CARL).unwrap(),
        U256::from(400),
    );
    let order = log_at(
        Deployments::mainnet(net).markets[0].0,
        vec![
            nft_index::TOPIC_ORDER_SUCCESSFUL.into(),
            topic_word(U256::from(7)),
            topic_addr(ALICE),
            topic_addr(BOB),
        ],
        data.abi_encode_params(),
        s + 10,
        0,
    );
    let chain = FakeChain::new(last + 64, vec![order], 1_000, 100);
    let url = serve(chain.clone()).await;
    sqlx::query("INSERT INTO shop.chain_cursor(indexer,network,chain_id,start_block,last_block,last_block_hash,full_history,folded_block,folded_at)
        VALUES('nft','matic',137,$1,$2,$3,true,$2,timezone('UTC',now()))")
        .bind(s as i64).bind(last as i64).bind(chain.hash_of(last)).execute(&db.pool).await.unwrap();
    let settings = IndexSettings {
        sales_enabled: true,
        ..index_settings(100, 100)
    };
    let st = state_over(db.pool.clone(), &url, settings, false);
    let verified = || {
        sqlx::query_as::<_, (Option<i64>, i64)>(
            "SELECT sale_verified_through, (SELECT count(*) FROM shop.nft_event WHERE kind = 'order_successful')
             FROM shop.chain_cursor WHERE indexer = 'nft'",
        )
        .fetch_one(&db.pool)
    };
    chain.pruned_below.store(s + 200, Ordering::SeqCst);
    // The repair waits alone: the walk goes on.
    assert!(pass(&st, &url, &ix).await.published);
    assert_eq!(verified().await.unwrap(), (None, 0));
    chain.pruned_below.store(0, Ordering::SeqCst);
    assert!(pass(&st, &url, &ix).await.published);
    assert_eq!(verified().await.unwrap(), (Some(last as i64), 1));
    db.drop().await;
}

/// The estate creations stay owed: a repair without them would leave the
/// estates unnamed and never look again.
#[tokio::test]
async fn an_estate_repair_waits_for_an_endpoint_with_the_old_logs() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let net = ChainNet::Ethereum;
    let first = 6_236_547;
    let last = first + 5;
    let created = estate_document(first + 1, 0, 1, true, r#"0,"Original","Desc""#);
    let chain = FakeChain::new(last + net.confirmations(), vec![created], 2_000_000, 100);
    chain.chain_id.store(1, Ordering::SeqCst);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 2_000_000), false);
    let ix = NftIndex::new(net);
    assert!(publish_nft(&st, &url, &ix).await.published);
    for statement in [
        "DELETE FROM shop.worker_progress WHERE worker = 'nft_estate_creations'",
        "DELETE FROM shop.nft_event WHERE network = 'ethereum'",
        "UPDATE shop.land_data SET name = NULL",
    ] {
        sqlx::query(statement).execute(&db.pool).await.unwrap();
    }
    let repair = || {
        sqlx::query_as::<_, (i64, Option<String>)>(
            "SELECT position, (SELECT name FROM shop.land_data WHERE token_id = 1)
             FROM shop.worker_progress WHERE worker = 'nft_estate_creations' AND scope = 1",
        )
        .fetch_one(&db.pool)
    };
    chain.pruned_below.store(last + 1, Ordering::SeqCst);
    for _ in 0..3 {
        assert!(pass(&st, &url, &ix).await.published);
        assert_eq!(repair().await.unwrap(), (first as i64 - 1, None));
    }
    chain.pruned_below.store(0, Ordering::SeqCst);
    assert!(pass(&st, &url, &ix).await.published);
    let named = Some("Original".to_string());
    assert_eq!(repair().await.unwrap(), (last as i64, named));
    db.drop().await;
}

/// A window that takes longer than its time limit is asked again narrower,
/// and wider again after four that fit.
#[tokio::test]
async fn a_slow_archive_window_is_narrower_the_next_time() {
    use crate::market::ethereum_bid_history::{self, DEPLOYMENT};
    use crate::market::ethereum_sales::EthereumSalesIndex;
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let last = DEPLOYMENT as u64 + 8;
    let chain = FakeChain::new(last + 12, vec![], 2_000_000, 100);
    chain.chain_id.store(1, Ordering::SeqCst);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 2_000_000), false);
    let ix = EthereumSalesIndex;
    assert!(publish(&st, &url, &ix).await.published);
    sqlx::query("DELETE FROM shop.worker_progress WHERE worker = 'ethereum_bid_history'")
        .execute(&db.pool)
        .await
        .unwrap();
    let source = chain_walk::RpcSource::new(Rpc::at(&st.http, &url));
    let owner = chain_walk::test_owner(&db.pool, &ix, &st.settings.market.indexes).await;
    let step = || ethereum_bid_history::step(&db.pool, &source, &owner, 2, 20);
    let position = || {
        sqlx::query_scalar::<_, i64>(
            "SELECT position FROM shop.worker_progress WHERE worker = 'ethereum_bid_history' AND scope = 1",
        )
        .fetch_one(&db.pool)
    };
    // Two blocks take too long, one does not.
    chain.slow_from.store(2, Ordering::SeqCst);
    let error = step().await.unwrap_err().to_string();
    assert!(error.contains("timed out at 2 blocks"), "{error}");
    for read in 0..4 {
        step().await.unwrap();
        assert_eq!(position().await.unwrap(), DEPLOYMENT + read);
    }
    chain.slow_from.store(u64::MAX, Ordering::SeqCst);
    step().await.unwrap();
    assert_eq!(position().await.unwrap(), DEPLOYMENT + 5);
    db.drop().await;
}

/// The next window starts from the hash of a shortened window's end. One node
/// on another branch must not leave a hash there that never matches again.
#[tokio::test]
async fn a_stray_hash_at_the_end_of_a_short_archive_window_is_not_stored() {
    use crate::market::ethereum_bid_history::{self, DEPLOYMENT};
    use crate::market::ethereum_sales::EthereumSalesIndex;
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let last = DEPLOYMENT as u64 + 8;
    let chain = FakeChain::new(last + 12, vec![], 2_000_000, 100);
    chain.chain_id.store(1, Ordering::SeqCst);
    let url = serve(chain.clone()).await;
    let st = state_over(db.pool.clone(), &url, index_settings(100, 2_000_000), false);
    let ix = EthereumSalesIndex;
    assert!(publish(&st, &url, &ix).await.published);
    sqlx::query("DELETE FROM shop.worker_progress WHERE worker = 'ethereum_bid_history'")
        .execute(&db.pool)
        .await
        .unwrap();
    // The same chain behind an endpoint that answers four blocks at a time.
    let chain = FakeChain::new(last + 12, vec![], 4, 100);
    chain.chain_id.store(1, Ordering::SeqCst);
    let url = serve(chain.clone()).await;
    let source = chain_walk::RpcSource::new(Rpc::at(&st.http, &url));
    let owner = chain_walk::test_owner(&db.pool, &ix, &st.settings.market.indexes).await;
    let step = || ethereum_bid_history::step(&db.pool, &source, &owner, 8, 20);
    let position = || {
        sqlx::query_scalar::<_, i64>(
            "SELECT position FROM shop.worker_progress WHERE worker = 'ethereum_bid_history' AND scope = 1",
        )
        .fetch_one(&db.pool)
    };
    let start = DEPLOYMENT - 1;
    *chain.stray_after_logs.lock() = Some((start as u64 + 4, format!("0x{}", "ba".repeat(32))));
    let error = step().await.unwrap_err().to_string();
    assert!(error.contains("answered two hashes"), "{error}");
    assert_eq!(position().await.unwrap(), start);
    for end in [start + 4, start + 8, last as i64] {
        step().await.unwrap();
        assert_eq!(position().await.unwrap(), end);
    }
    db.drop().await;
}
