//! Compare the production folds against the trace computed by Oracle.lean.
use super::*;
use crate::market::sales_index::tests::{bid_accepted_log, bid_cancelled_log, bid_created_log};

const CONTRACT: &str = "0x00000000000000000000000000000000000000c1";
const START: u64 = sales_index::BID_V2_MATIC_START_BLOCK + 100;

#[tokio::test]
async fn generated_market_history() {
    let Ok(path) = std::env::var("INDEX_PROOF_TRACE") else {
        return;
    };
    let trace = std::fs::read_to_string(path).unwrap();
    assert!(!trace.is_empty());
    let db = ScratchDb::create().await.expect("test database required");
    let pool = &db.pool;
    let net = ChainNet::Matic;
    let nft = NftIndex::new(net);
    let settings = IndexSettings::default();
    let nft_owner = chain_walk::test_owner(pool, &nft, &settings).await;
    let sales_owner = chain_walk::test_owner(pool, &POLYGON_SALES, &settings).await;
    let token = v2_token(0, 1);
    let wallets = [ZERO, BOB, CARL];
    let mut previous = START;
    for (step, line) in trace.lines().enumerate() {
        let fields: Vec<_> = line.split_whitespace().collect();
        let [op, arg, height, expected, bob, carl, _sale] = fields[..] else {
            panic!("malformed oracle row {line}");
        };
        let height = START + height.parse::<u64>().unwrap();
        let arg = arg.parse::<usize>().unwrap();
        let mut tx = pool.begin().await.unwrap();
        let times = HashMap::from([(height as i64, 1_700_000_000)]);
        if op == "rewind" {
            nft.rewind(&mut tx, height as i64).await.unwrap();
            POLYGON_SALES.rewind(&mut tx, height as i64).await.unwrap();
        } else if !matches!(op, "empty" | "sale") {
            let actor = wallets[arg];
            let (ix, log): (&dyn ChainIndex, _) = match op {
                "transfer" | "abort" | "retry" => {
                    (&nft, transfer(CONTRACT, ALICE, actor, token, height, 0))
                }
                "create" => (
                    &POLYGON_SALES,
                    bid_created_log(
                        CONTRACT,
                        token,
                        actor,
                        arg as u8,
                        8,
                        2_000_000_000,
                        height,
                        0,
                    ),
                ),
                "accept" => (
                    &POLYGON_SALES,
                    bid_accepted_log(CONTRACT, token, actor, ALICE, arg as u8, 8, height, 0),
                ),
                "cancel" => (
                    &POLYGON_SALES,
                    bid_cancelled_log(CONTRACT, token, actor, arg as u8, height, 0),
                ),
                _ => panic!("unknown operation {op}"),
            };
            ix.write(&mut tx, std::slice::from_ref(&log), &times)
                .await
                .unwrap();
            if op == "retry" {
                ix.write(&mut tx, &[log], &times).await.unwrap();
            }
        }
        if op == "abort" {
            tx.rollback().await.unwrap();
        } else {
            tx.commit().await.unwrap();
            let since = (op != "rewind").then_some(previous as i64);
            nft_index::fold(pool, net, since, &nft_owner).await.unwrap();
            sales_index::fold(pool, since, &sales_owner).await.unwrap();
            previous = height;
        }
        let owner = owner_of(pool, "matic", CONTRACT, token).await;
        let bids = bids_of(pool).await;
        let status = |who: &str| {
            bids.iter()
                .find(|b| b.1 == who)
                .map_or("absent", |b| b.5.as_str())
        };
        let wanted = match expected {
            "absent" => None,
            "0" => Some(None),
            n => Some(Some(wallets[n.parse::<usize>().unwrap()].to_owned())),
        };
        assert_eq!(
            (owner, status(BOB), status(CARL)),
            (wanted, bob, carl),
            "oracle mismatch at step {step}: {line}"
        );
    }
    db.drop().await;
}

#[tokio::test]
async fn takeover_rolls_back_the_stale_fold_and_its_publication_trigger() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let pool = &db.pool;
    let old = seed_guarded_nft_fold(pool).await;
    let net = ChainNet::Ethereum;
    let ix = NftIndex::new(net);
    nft_index::fold(pool, net, None, &old).await.unwrap();
    sqlx::query("UPDATE shop.chain_cursor SET last_block_hash = $1, fold_through = NULL WHERE indexer = 'nft'")
        .bind(format!("0x{:064x}", 1)).execute(pool).await.unwrap();
    let current = chain_walk::test_owner(pool, &ix, &IndexSettings::default()).await;
    assert_ne!(old.generation, current.generation);
    let before = chain_walk::cursor(pool, INDEXER_NFT, net)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(before.fold_through, None);
    assert!(fenced(
        &chain_walk::record_fold(pool, &old, 200).await.unwrap_err()
    ));
    assert_eq!(
        chain_walk::cursor(pool, INDEXER_NFT, net).await.unwrap(),
        Some(before)
    );
    chain_walk::record_fold(pool, &current, 200).await.unwrap();
    let mut reader = pool.begin().await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *reader)
        .await
        .unwrap();
    let visible = async |conn: &mut sqlx::PgConnection| {
        chain_walk::rows_published_on(conn, INDEXER_NFT, net, &["nft"], Some("nft"))
            .await
            .unwrap()
    };
    assert!(!visible(&mut reader).await);
    assert!(fenced(
        &chain_walk::mark_folded(pool, &ix, &old, 200)
            .await
            .unwrap_err()
    ));
    assert!(nft_projections_pending(pool).await.0);
    assert!(
        chain_walk::mark_folded(pool, &ix, &current, 200)
            .await
            .unwrap()
    );
    assert!(!visible(&mut reader).await);
    reader.commit().await.unwrap();
    let mut fresh = pool.acquire().await.unwrap();
    assert!(visible(&mut fresh).await);
    drop(fresh);
    db.drop().await;
}

#[tokio::test]
async fn materialized_readers_agree_with_lean() {
    let Some(db) = ScratchDb::create().await else {
        assert!(
            std::env::var_os("INDEX_PROOF_REQUIRED").is_none(),
            "test database required"
        );
        return;
    };
    let cases = include_str!("reader_cases.txt");
    assert_eq!(cases.lines().count(), 162);
    for case in cases.lines() {
        let fields: Vec<_> = case.split_whitespace().collect();
        let [cursor, nft, orders, include_orders, required, answer] = fields[..] else {
            panic!("malformed reader case {case}");
        };
        let mut tx = db.pool.begin().await.unwrap();
        if cursor != "missing" {
            sqlx::query(
                "INSERT INTO shop.chain_cursor
                 (indexer,network,start_block,last_block,folded_block,folded_at,full_history,chain_id)
                 VALUES ('nft','ethereum',0,200,$1,CASE WHEN $1::bigint IS NOT NULL THEN timezone('UTC',now()) END,true,1)",
            )
            .bind((cursor == "published").then_some(200_i64))
            .execute(&mut *tx).await.unwrap();
        }
        // The publication trigger certifies even an empty order book.
        // Check its output before installing the modeled snapshot.
        let initial: Option<bool> = sqlx::query_scalar(
            "DELETE FROM shop.projection_write WHERE indexer='nft' AND network='ethereum'
             AND projection='nft_order' RETURNING pending",
        )
        .fetch_optional(&mut *tx)
        .await
        .unwrap();
        assert_eq!(initial, (cursor == "published").then_some(false), "{case}");
        // Other cursor keys must neither block a read nor supply a missing acknowledgement.
        sqlx::query(
            "INSERT INTO shop.projection_write VALUES
             ('nft','matic','nft',false,200), ('sales','ethereum','nft',false,200),
             ('nft','matic','nft_order',true,200), ('sales','ethereum','nft_order',true,200)",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        for (projection, marker) in [("nft", nft), ("nft_order", orders)] {
            if marker != "missing" {
                sqlx::query(
                    "INSERT INTO shop.projection_write VALUES ('nft','ethereum',$1,$2,200)",
                )
                .bind(projection)
                .bind(marker == "pending")
                .execute(&mut *tx)
                .await
                .unwrap();
            }
        }
        let projections: &[&str] = if include_orders == "true" {
            &["nft", "nft_order"]
        } else {
            &["nft"]
        };
        let required = (required != "none").then_some(required);
        let expected = answer.parse::<bool>().unwrap();
        let net = ChainNet::Ethereum;
        let actual =
            chain_walk::rows_published_on(&mut tx, INDEXER_NFT, net, projections, required)
                .await
                .unwrap();
        assert_eq!(actual, expected, "{case}");
        if required.is_none() {
            let combined =
                chain_walk::cursor_with_rows_publication(&mut tx, INDEXER_NFT, net, projections)
                    .await
                    .unwrap();
            assert_eq!(
                combined.map(|(_, ok)| ok),
                (cursor != "missing").then_some(expected),
                "{case}"
            );
        }
        tx.rollback().await.unwrap();
    }
    db.drop().await;
}

#[tokio::test]
async fn same_height_repair_preserves_reader_snapshots_until_acknowledged() {
    let Some(db) = ScratchDb::create().await else {
        assert!(std::env::var_os("INDEX_PROOF_REQUIRED").is_none());
        return;
    };
    let pool = &db.pool;
    let net = ChainNet::Ethereum;
    let owner = seed_guarded_nft_fold(pool).await;
    let ix = NftIndex::new(net);
    nft_index::fold(pool, net, None, &owner).await.unwrap();
    sqlx::query("UPDATE shop.chain_cursor SET last_block_hash=$1 WHERE indexer='nft'")
        .bind(format!("0x{:064x}", 1))
        .execute(pool)
        .await
        .unwrap();
    chain_walk::record_fold(pool, &owner, 200).await.unwrap();
    assert!(
        chain_walk::mark_folded(pool, &ix, &owner, 200)
            .await
            .unwrap()
    );

    let observe = async |conn: &mut sqlx::PgConnection| {
        let visible = chain_walk::rows_published_on(
            conn,
            INDEXER_NFT,
            net,
            &["nft", "nft_order"],
            Some("nft_order"),
        )
        .await
        .unwrap();
        let rows: Vec<(String,String,Option<String>)> = sqlx::query_as(
            "SELECT contract_address,token_id::text,owner FROM shop.nft WHERE network='ethereum' ORDER BY 1,2")
            .fetch_all(conn).await.unwrap();
        (visible, rows)
    };
    let snapshot = async || {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx
    };
    let mut old = snapshot().await;
    let before = observe(&mut old).await;
    assert!(before.0 && !before.1.is_empty());
    for rollback in [true, false] {
        let mut writer = pool.begin().await.unwrap();
        sqlx::query(
            "SELECT 1 FROM shop.chain_cursor WHERE indexer='nft' AND network='ethereum' FOR UPDATE",
        )
        .execute(&mut *writer)
        .await
        .unwrap();
        let changed = sqlx::query(
            "UPDATE shop.nft SET owner=$1 WHERE network='ethereum' AND owner IS DISTINCT FROM $1",
        )
        .bind(CARL)
        .execute(&mut *writer)
        .await
        .unwrap();
        assert!(changed.rows_affected() > 0);
        assert!(!observe(&mut writer).await.0);
        let mut concurrent = snapshot().await;
        assert_eq!(observe(&mut concurrent).await, before);
        if rollback {
            writer.rollback().await.unwrap();
        } else {
            writer.commit().await.unwrap();
        }
        assert_eq!(observe(&mut concurrent).await, before);
        concurrent.commit().await.unwrap();
        if rollback {
            let mut reader = snapshot().await;
            assert_eq!(observe(&mut reader).await, before);
            reader.commit().await.unwrap();
        }
    }
    let mut pending = snapshot().await;
    let repaired = observe(&mut pending).await;
    assert!(!repaired.0);
    assert_ne!(repaired.1, before.1);
    assert!(
        chain_walk::mark_folded(pool, &ix, &owner, 200)
            .await
            .unwrap()
    );
    assert_eq!(observe(&mut old).await, before);
    assert_eq!(observe(&mut pending).await, repaired);
    let mut latest = snapshot().await;
    assert_eq!(observe(&mut latest).await, (true, repaired.1));
    latest.commit().await.unwrap();
    old.commit().await.unwrap();
    pending.commit().await.unwrap();
    db.drop().await;
}
