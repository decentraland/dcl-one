use super::chain_walk::{self, ChainNet, INDEXER_SALES};
use super::ethereum_bid_history;
use super::tests::support::OwnDb;
use crate::chain_index::rpc::BlockHeader;

/// Hash 0 of the table stands for none.
fn hash(salt: &str) -> Option<String> {
    (salt != "0").then(|| format!("0x{salt:0>64}"))
}

fn fields(cell: &str) -> Vec<&str> {
    cell.split(':').collect()
}

/// The lines of `tooling/index-proof/MarkerCases.lean`,
/// against the bid history's marker beside the sales cursor. The walk moves
/// the cursor in the same transaction, as here.
#[tokio::test]
async fn an_archive_marker_moves_as_the_proof_moves_it() {
    let db = OwnDb::create("archive_marker_cases").await;
    if std::env::var_os("INDEX_PROOF_REQUIRED").is_some() {
        assert!(db.is_some(), "test database required");
    }
    let Some(db) = db else {
        return;
    };
    let cases: Vec<Vec<&str>> = include_str!("archive_marker_cases.txt")
        .lines()
        .map(|line| line.split(' ').collect())
        .collect();
    assert_eq!(cases.len(), 137);
    for case in cases {
        let [step, marker, cursor, to, expected, complete] = case[..] else {
            panic!("{case:?}");
        };
        let mut tx = db.pool.begin().await.unwrap();
        let [block, salt, rewinds] = fields(cursor)[..] else {
            panic!("{case:?}");
        };
        let (block, rewinds): (i64, i32) = (block.parse().unwrap(), rewinds.parse().unwrap());
        let at = hash(salt);
        sqlx::query(
            "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, last_block_hash, full_history, reorg_rewinds, chain_id)
             VALUES ($1, 'ethereum', 0, $2, $3, true, $4, 1)",
        )
        .bind(INDEXER_SALES)
        .bind(block)
        .bind(&at)
        .bind(rewinds)
        .execute(&mut *tx)
        .await
        .unwrap();
        if marker != "none" {
            let [position, ceiling, prior, under, seen, seen_salt] = fields(marker)[..] else {
                panic!("{case:?}");
            };
            sqlx::query(
                "INSERT INTO shop.worker_progress (worker, scope, position, ceiling, key_position, key_ceiling)
                 VALUES ('ethereum_bid_history', 1, $1, $2, ARRAY[$3, $4], ARRAY[$5, $6])",
            )
            .bind(position.parse::<i64>().unwrap())
            .bind(ceiling.parse::<i64>().unwrap())
            .bind(hash(prior))
            .bind(under)
            .bind(seen)
            .bind(hash(seen_salt).unwrap_or_default())
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        let [next, salt] = fields(to)[..] else {
            panic!("{case:?}");
        };
        let (next, kept) = (next.parse::<i64>().unwrap(), hash(salt));
        if step == "record" {
            ethereum_bid_history::record(&mut tx, (block, at.as_deref()), (next, kept.as_deref()))
                .await
                .unwrap();
            if next > block {
                let header = BlockHeader {
                    number: next.try_into().unwrap(),
                    hash: kept.unwrap(),
                    timestamp: 1,
                };
                chain_walk::advance(
                    &mut tx,
                    INDEXER_SALES,
                    ChainNet::Ethereum,
                    (block, at.as_deref()),
                    &header,
                    false,
                )
                .await
                .unwrap();
            }
        } else {
            if let Some(kept) = &kept {
                sqlx::query(
                    "INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time)
                     VALUES ($1, 'ethereum', $2, $3, 1)",
                )
                .bind(INDEXER_SALES)
                .bind(next)
                .bind(kept)
                .execute(&mut *tx)
                .await
                .unwrap();
            }
            ethereum_bid_history::rewind(&mut tx, next).await.unwrap();
            chain_walk::rewind(
                &mut tx,
                INDEXER_SALES,
                ChainNet::Ethereum,
                (block, at.as_deref()),
                next,
                kept.as_deref().map(|hash| (hash, 1)),
            )
            .await
            .unwrap();
        }
        let after: (i64, i64, Option<String>, String, String, String) = sqlx::query_as(
            "SELECT position, ceiling, key_position[1], key_position[2], key_ceiling[1], key_ceiling[2]
             FROM shop.worker_progress WHERE worker = 'ethereum_bid_history' AND scope = 1",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        let [position, ceiling, prior, under, seen, seen_salt] = fields(expected)[..] else {
            panic!("{case:?}");
        };
        let wanted = (
            position.parse().unwrap(),
            ceiling.parse().unwrap(),
            hash(prior),
            under.to_owned(),
            seen.to_owned(),
            hash(seen_salt).unwrap_or_default(),
        );
        assert_eq!(after, wanted, "{case:?}");
        assert_eq!(
            ethereum_bid_history::complete_on(&mut tx).await.unwrap(),
            complete == "true",
            "{case:?}"
        );
        tx.rollback().await.unwrap();
    }
    db.drop().await;
}
