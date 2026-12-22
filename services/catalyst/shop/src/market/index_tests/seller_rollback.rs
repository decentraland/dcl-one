//! Only the NFT transfer changes across the fork. The old writer must
//! correct the open bid even if Sales receives no further events.
use super::*;
use crate::market::sales_index::tests::{bid_accepted_log, bid_created_log};

const SELLER_PHASE: &str = "market::index_tests::replay::versions::seller_rollback::run_phase";
const CONTRACT: &str = "0x00000000000000000000000000000000000000c1";
const NEXT_OWNER: &str = "0xeeee000000000000000000000000000000000005";
const NET: ChainNet = ChainNet::Matic;
const BID: u64 = sales_index::BID_V2_MATIC_START_BLOCK + 500;
const TIP: u64 = BID + 600;

fn history(replacement: bool) -> Arc<FakeChain> {
    let start = Deployments::mainnet(NET).start;
    let (one, two) = (v2_token(0, 1), v2_token(0, 2));
    let chain = FakeChain::new(
        TIP,
        vec![
            transfer(CONTRACT, ZERO, BOB, one, start + 100, 0),
            transfer(CONTRACT, ZERO, BOB, two, start + 100, 1),
        ],
        10_000_000,
        100,
    );
    // Log builders in different revisions can use different clocks.
    // Have both binaries resolve every event time from the same headers.
    chain.strip_timestamps.store(true, Ordering::SeqCst);
    let seller = if replacement { CARL } else { ALICE };
    // A transfer after bid creation separates the current owner from
    // the historical seller. The accepted bid names its seller explicitly.
    let owner = if replacement { NEXT_OWNER } else { BOB };
    let logs = vec![
        transfer(CONTRACT, BOB, seller, one, BID - 100, 0),
        bid_created_log(CONTRACT, one, DAVE, 0x22, 8, 4_000_000_000, BID, 0),
        bid_created_log(CONTRACT, two, DAVE, 0x23, 8, 4_000_000_000, BID + 10, 0),
        bid_accepted_log(CONTRACT, two, DAVE, ALICE, 0x23, 8, BID + 20, 0),
        transfer(CONTRACT, seller, owner, one, BID + 30, 0),
    ];
    if replacement {
        chain.fork(BID - 200, 0xee, logs);
    } else {
        chain.logs.lock().extend(logs.iter().map(log_json));
    }
    chain
}

async fn seed(pool: &PgPool) {
    seed_collection(
        pool,
        "matic",
        CONTRACT,
        Deployments::mainnet(NET).start + 10,
        "urn:decentraland:matic:collections-v2:0xc1",
        "Pirates",
    )
    .await;
    sqlx::query("INSERT INTO shop.mirror_state (mirror, network, source_url, last_complete_pass_at, chain_id)
        VALUES ('collections', 'matic', 'test', timezone('UTC', now()), 137)")
        .execute(pool).await.unwrap();
    trade_events::tests::publish_cursors(pool).await;
}

async fn cursor_for(pool: &PgPool, index: &str) -> chain_walk::Cursor {
    chain_walk::cursor(pool, index, NET)
        .await
        .unwrap()
        .expect("missing cursor")
}

async fn rechecks(pool: &PgPool) -> Vec<i64> {
    sqlx::query_scalar(
        "SELECT from_block FROM shop.bid_seller_recheck WHERE network='matic' ORDER BY id",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn sale_events(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT to_jsonb(e)::text FROM shop.sale_event e WHERE network='matic' ORDER BY block_number, log_index")
        .fetch_all(pool).await.unwrap()
}

async fn check_reader(state: &SharedState, seller: Option<&str>) {
    let app = crate::market::market_router(state.clone());
    for (id, expected) in [(1, seller), (2, Some(ALICE))] {
        let path = format!("/v1/bids?network=MATIC&contractAddress={CONTRACT}&tokenId={id}");
        let (code, body) = get_json(&app, &path).await;
        if seller.is_none() {
            assert_eq!(
                code,
                StatusCode::SERVICE_UNAVAILABLE,
                "withdrawn NFT publication: {body}"
            );
            assert_eq!(body["source"], "nft-index", "{body}");
        } else {
            assert_eq!(code, StatusCode::OK, "{body}");
            let data = &body["data"];
            assert_eq!(data["total"], 1, "{body}");
            let row = &data["results"][0];
            assert_eq!(row["tokenId"], id.to_string(), "{body}");
            assert_eq!(row["seller"].as_str(), expected, "{body}");
        }
    }
}

async fn check_pending(state: &SharedState, chain: &FakeChain) {
    let c = cursor_for(&state.pool, INDEXER_NFT).await;
    let kept = Deployments::mainnet(NET).start + 6_999_999;
    assert_eq!(c.last_block, kept as i64);
    assert_eq!(c.last_block_hash, Some(chain.hash_of(kept)));
    assert_eq!(
        rechecks(&state.pool).await,
        [kept as i64],
        "pending seller correction"
    );
    assert_eq!(bids_of(&state.pool).await[0].3.as_deref(), Some(ALICE));
    check_reader(state, None).await;
    assert_eq!(c.folded_block, None);
}

async fn snapshot(state: &SharedState, chain: &FakeChain, seller: &str) -> Value {
    let pool = &state.pool;
    let nft = cursor_for(pool, INDEXER_NFT).await;
    let sales = cursor_for(pool, INDEXER_SALES).await;
    assert_eq!(nft.last_block, sales.last_block);
    assert_eq!(nft.last_block, (TIP - NET.confirmations()) as i64);
    for c in [&nft, &sales] {
        assert!(chain_walk::is_ready_on(c, 137, chrono::Utc::now()), "{c:?}");
        assert_eq!(c.last_block_hash, Some(chain.hash_of(c.last_block as u64)));
    }
    assert!(
        rechecks(pool).await.is_empty(),
        "undrained seller correction"
    );
    let bids = bids_of(pool).await;
    assert_eq!(bids.len(), 2);
    assert_eq!(bids[0].5, "open");
    assert_eq!(bids[1].5, "accepted");
    assert_eq!(bids[0].2, bid_id(0x22));
    assert_eq!(
        bids[0].3.as_deref(),
        Some(seller),
        "persisted historical seller"
    );
    assert_eq!(bids[1].2, bid_id(0x23));
    assert_eq!(bids[1].3.as_deref(), Some(ALICE), "explicit acceptance");
    check_reader(state, Some(seller)).await;
    let owner = if seller == CARL { NEXT_OWNER } else { BOB };
    for (id, expected) in [(1, owner), (2, BOB)] {
        assert_eq!(
            owner_of(pool, "matic", CONTRACT, v2_token(0, id)).await,
            Some(Some(expected.into()))
        );
    }
    let recipients: Vec<String> = sqlx::query_scalar(
        "SELECT to_address FROM shop.nft_event WHERE network='matic' AND contract_address=$1 \
         AND token_id=1 AND kind='transfer' ORDER BY block_number, log_index",
    )
    .bind(CONTRACT)
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(
        recipients,
        [BOB, seller, owner],
        "unexpected or orphaned transfer"
    );
    let transfers: Vec<String> = sqlx::query_scalar(
        "SELECT to_jsonb(e)::text FROM shop.nft_event e
        WHERE network='matic' ORDER BY block_number, log_index",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(transfers.len(), 4);
    let sales_log = sale_events(pool).await;
    assert_eq!(sales_log.len(), 3);
    json!({"block": nft.last_block, "hash": nft.last_block_hash, "bids": bids, "nft": transfers, "sales": sales_log})
}

#[tokio::test]
#[ignore = "child process of the Polygon seller handoff"]
async fn run_phase() {
    let phase = std::env::var("INDEX_TEST_PHASE").unwrap();
    let pool = phase_pool().await;
    let replacement = matches!(phase.as_str(), "rewind" | "resume" | "clean");
    let chain = history(replacement);
    let url = serve(chain.clone()).await;
    let state = |width| {
        state_over(
            pool.clone(),
            &url,
            IndexSettings {
                sales_enabled: true,
                ..fixture_settings(137, 100, width)
            },
            // The disposable database is the local authority for trades.
            true,
        )
    };
    let nft = NftIndex::new(NET);
    let items = state(1_000_000);
    let sales = state(1_500_000);
    assert!(crate::market::bids::book_here(&sales));
    let result = match phase.as_str() {
        "start" | "clean" => {
            seed(&pool).await;
            assert!(publish_nft(&items, &url, &nft).await.published);
            assert!(publish(&sales, &url, &POLYGON_SALES).await.published);
            snapshot(&sales, &chain, if replacement { CARL } else { ALICE }).await
        }
        "rewind" => {
            let previous = cursor_for(&pool, INDEXER_NFT).await;
            assert_eq!(
                previous.last_block_hash,
                Some(history(false).hash_of(previous.last_block as u64))
            );
            assert!(
                pass(&sales, &url, &POLYGON_SALES)
                    .await
                    .reorg_rewound_to
                    .is_some()
            );
            assert!(publish(&sales, &url, &POLYGON_SALES).await.published);
            assert!(pass(&items, &url, &nft).await.reorg_rewound_to.is_some());
            check_pending(&sales, &chain).await;
            let rewound = cursor_for(&pool, INDEXER_NFT).await;
            assert!(rewound.owner_generation > previous.owner_generation);
            json!(rewound.last_block)
        }
        "resume" | "unchanged" => {
            let previous = cursor_for(&pool, INDEXER_NFT).await;
            if replacement {
                check_pending(&sales, &chain).await;
            }
            let sales_before = cursor_for(&pool, INDEXER_SALES).await;
            let before = sale_events(&pool).await;
            let resumed = pass(&items, &url, &nft).await;
            assert_eq!(resumed.from_block, previous.last_block + 1);
            assert!(!resumed.rebuilt);
            if !resumed.published {
                assert!(publish_nft(&items, &url, &nft).await.published);
            }
            let restored = cursor_for(&pool, INDEXER_NFT).await;
            assert!(restored.owner_generation > previous.owner_generation);
            let seller = if replacement { CARL } else { ALICE };
            if replacement {
                assert_eq!(bids_of(&pool).await[0].3.as_deref(), Some(ALICE));
                assert_eq!(rechecks(&pool).await, [previous.last_block]);
            }
            check_reader(&sales, Some(seller)).await;
            assert!(publish(&sales, &url, &POLYGON_SALES).await.published);
            assert!(
                cursor_for(&pool, INDEXER_SALES).await.owner_generation
                    > sales_before.owner_generation
            );
            assert_eq!(sale_events(&pool).await, before);
            let repaired = snapshot(&sales, &chain, seller).await;
            assert!(publish_nft(&items, &url, &nft).await.published);
            assert!(publish(&sales, &url, &POLYGON_SALES).await.published);
            assert_eq!(snapshot(&sales, &chain, seller).await, repaired);
            repaired
        }
        _ => panic!("unexpected phase {phase}"),
    };
    println!("\nINDEX_REPLAY_V1 {result}");
    pool.close().await;
}

#[tokio::test]
#[ignore = "requires two independently built Shop test executables"]
async fn compare_seller_rollback() {
    let (a, b) = binaries();
    let (a, b) = (a.as_path(), b.as_path());
    let clean = scenario(137, SELLER_PHASE, [("clean", b)]).await;
    let stable = scenario(
        137,
        SELLER_PHASE,
        [("start", a), ("unchanged", b), ("unchanged", a)],
    )
    .await;
    assert_eq!(stable[0], stable[1]);
    assert_eq!(stable[0], stable[2]);
    for (first, second, last) in [(a, a, a), (b, b, b), (a, b, a)] {
        let outcomes = scenario(
            137,
            SELLER_PHASE,
            [("start", first), ("rewind", second), ("resume", last)],
        )
        .await;
        assert_eq!(outcomes[0], stable[0]);
        assert_eq!(outcomes[2], clean[0], "recovery differs from clean replay");
    }
}
