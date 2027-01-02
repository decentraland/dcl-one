//! At a store mint the public seller is the collection creator. A creator
//! can transfer creatorship multiple times in a block. Read the end state by
//! canonical block hash and undo each later change using its old address.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::LazyLock;

use alloy_primitives::keccak256;
use anyhow::{Context, ensure};
use futures::StreamExt;
use futures::stream::FuturesOrdered;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};

use super::{ChainNet, Rpc, chain_walk};
use crate::chain_index::rpc::{BlockHeader, RpcLog, hex_to_i64};
use crate::market::casts;

static CHANGED: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{:#x}",
        keccak256("CreatorshipTransferred(address,address)")
    )
});

/// Up to 32 store executions in the retained prefix are due for a creator retry.
/// Read their unresolved assets by execution key, including only verified lines.
const PENDING_MINTS: &str = "WITH pending AS (
       SELECT block_number,log_index FROM shop.sale_execution e WHERE network=$1 AND kind='store'
         AND NOT creator_checked AND block_number<=$2 AND (creator_attempted_at IS NULL OR creator_attempted_at<timezone('UTC',now())-interval '5 minutes')
       ORDER BY creator_attempted_at NULLS FIRST,block_number LIMIT 32)
     SELECT a.block_number,a.log_index,a.ordinal,a.contract_address,l.issue_log
     FROM pending p JOIN shop.sale_asset a ON a.network=$1 AND a.block_number=p.block_number AND a.log_index=p.log_index
     JOIN shop.verified_store_sale_line l ON (a.block_number,a.log_index,a.ordinal)=(l.block_number,l.bought_log,l.ordinal)
     WHERE a.seller IS NULL
     ORDER BY a.block_number,a.contract_address,l.issue_log";

/// New assets are unpublished. Match the verified Issue tokens selected by `legs.sql`.
const WINDOW_MINTS: &str =
    "SELECT l.block_number,l.bought_log,l.ordinal,l.contract_address,l.issue_log
             FROM shop.verified_store_sale_line l JOIN shop.sale_event s
               ON s.network=$1 AND s.block_number=l.block_number AND s.log_index=l.issue_log
              AND s.tx_hash=l.tx_hash AND s.kind='mint'
             WHERE l.block_number>$2 AND l.block_number<=$3 AND s.token_id IS NOT NULL
             ORDER BY l.block_number,l.contract_address,l.issue_log";

type Mint = (i64, i32, i32, String, i32);

/// One batch's `creator()` calls and `CreatorshipTransferred` logs, each
/// group's at its block hash, with the answers keyed by request id.
async fn read<'g>(
    rpc: &Rpc<'_>,
    headers: &HashMap<u64, BlockHeader>,
    selector: &str,
    batch: &'g [&'g [Mint]],
) -> anyhow::Result<(&'g [&'g [Mint]], BTreeMap<usize, Value>)> {
    let mut requests = Vec::new();
    for (i, g) in batch.iter().enumerate() {
        let m = &g[0];
        let hash = &headers[&casts::to_u64(m.0)?].hash;
        requests.push(json!({"jsonrpc":"2.0","id":2*i,"method":"eth_call",
            "params":[{"to":m.3,"data":selector},{"blockHash":hash,"requireCanonical":true}]}));
        requests.push(json!({"jsonrpc":"2.0","id":2*i+1,"method":"eth_getLogs",
            "params":[{"blockHash":hash,"address":m.3,"topics":[*CHANGED]}]}));
    }
    let mut answers = BTreeMap::new();
    for a in rpc.batch(&requests).await? {
        let id = casts::to_usize(a["id"].as_u64().context("creator response id")?);
        ensure!(
            id < requests.len() && answers.insert(id, a).is_none(),
            "duplicate or invalid creator response"
        );
    }
    Ok((batch, answers))
}

#[derive(Default)]
pub(super) struct Prepared {
    attempted: Vec<i64>,
    sellers: Vec<(Mint, String)>,
}

pub(super) async fn prepare(
    pool: &PgPool,
    fold: &mut super::FoldReads<'_>,
    net: ChainNet,
    from: i64,
    to: i64,
) -> anyhow::Result<Prepared> {
    if net != ChainNet::Matic {
        return Ok(Prepared::default());
    }
    // Only the retained prefix exists before publication. Never take
    // candidates from an old suffix that the transaction will replace.
    let mut mints: Vec<Mint> = sqlx::query_as(PENDING_MINTS)
        .bind(net.db_name())
        .bind(from)
        .fetch_all(pool)
        .await?;
    if to > from {
        let window: Vec<Mint> = sqlx::query_as(WINDOW_MINTS)
            .bind(net.db_name())
            .bind(from)
            .bind(to)
            .fetch_all(pool)
            .await?;
        mints.extend(window);
    }
    let mut sellers = Vec::new();
    let stored: BTreeSet<i64> = mints.iter().map(|x| x.0).collect();
    let heights = stored
        .iter()
        .map(|&h| casts::to_u64(h))
        .collect::<Result<BTreeSet<u64>, _>>()?;
    let missing = fold.missing_headers(heights).await?;
    fold.headers.extend(missing);
    let headers = &fold.headers;
    let selector = format!("0x{}", hex::encode(&keccak256("creator()")[..4]));
    let groups: Vec<_> = mints.chunk_by(|a, b| a.0 == b.0 && a.3 == b.3).collect();
    // Keep only the seller assignments once each batch has been checked.
    let mut batches = groups.chunks(16);
    let mut reads = FuturesOrdered::new();
    loop {
        while reads.len() < super::RPC_READS_IN_FLIGHT
            && let Some(batch) = batches.next()
        {
            reads.push_back(read(fold.rpc, headers, &selector, batch));
        }
        let Some(answered) = fold.wait.on(reads.next()).await else {
            break;
        };
        let (batch, answers) = answered?;
        'collection: for (i, g) in batch.iter().enumerate() {
            let m = &g[0];
            let hash = &headers[&casts::to_u64(m.0)?].hash;
            let Some(mut creator) = answers
                .get(&(2 * i))
                .and_then(|a| a["result"].as_str())
                .and_then(chain_walk::topic_address)
            else {
                tracing::warn!(block=m.0, collection=%m.3, "sales accounting: unavailable creator call");
                continue;
            };
            let Some(changes) = answers
                .get(&(2 * i + 1))
                .and_then(|a| a["result"].as_array())
            else {
                tracing::warn!(block=m.0, collection=%m.3, "sales accounting: unavailable creatorship logs");
                continue;
            };
            let mut history = Vec::new();
            for value in changes {
                let Ok(l) = serde_json::from_value::<RpcLog>(value.clone()) else {
                    continue 'collection;
                };
                ensure!(
                    l.block_hash
                        .as_deref()
                        .is_some_and(|h| hash.eq_ignore_ascii_case(h)),
                    "creator history on another branch"
                );
                if !l.address.eq_ignore_ascii_case(&m.3)
                    || l.topics.len() != 3
                    || !l.topics[0].eq_ignore_ascii_case(&CHANGED)
                {
                    continue 'collection;
                }
                let (Some(at), Some(prev), Some(next)) = (
                    hex_to_i64(&l.log_index),
                    chain_walk::topic_address(&l.topics[1]),
                    chain_walk::topic_address(&l.topics[2]),
                ) else {
                    continue 'collection;
                };
                history.push((at, prev, next));
            }
            history.sort_by_key(|(at, _, _)| *at);
            // Reject inconsistent optional evidence before assigning any seller.
            if history.last().is_some_and(|(_, _, next)| next != &creator)
                || history
                    .windows(2)
                    .any(|pair| pair[0].0 == pair[1].0 || pair[0].2 != pair[1].1)
            {
                continue;
            }
            for mint in g.iter().rev() {
                let issue = mint.4;
                while let Some((_, prev, _)) = history.pop_if(|(at, _, _)| *at > i64::from(issue)) {
                    creator = prev;
                }
                sellers.push((mint.clone(), creator.clone()));
            }
        }
    }
    Ok(Prepared {
        attempted: stored.into_iter().collect(),
        sellers,
    })
}

pub(super) async fn write(
    c: &mut PgConnection,
    prepared: Prepared,
    net: ChainNet,
    from: i64,
    to: i64,
) -> anyhow::Result<(Vec<i64>, bool)> {
    if net != ChainNet::Matic {
        return Ok((Vec::new(), false));
    }
    let Prepared { attempted, sellers } = prepared;
    sqlx::query(
        "UPDATE shop.sale_execution SET creator_attempted_at=timezone('UTC',now())
        WHERE network=$1 AND kind='store' AND block_number=ANY($2)",
    )
    .bind(net.db_name())
    .bind(&attempted)
    .execute(&mut *c)
    .await?;
    let mut days = BTreeSet::new();
    for ((block, index, ordinal, contract, issue), creator) in sellers {
        let updated = sqlx::query(
            "UPDATE shop.sale_asset a SET seller=$5
             FROM shop.verified_store_sale_line l
             WHERE (a.network,a.block_number,a.log_index,a.ordinal)=($1,$2,$3,$4)
               AND a.seller IS NULL AND a.contract_address=$6
               AND (l.block_number,l.bought_log,l.ordinal,l.contract_address,l.issue_log)=($2,$3,$4,$6,$7)",
        )
        .bind(net.db_name()).bind(block).bind(index).bind(ordinal)
        .bind(creator).bind(contract).bind(issue)
        .execute(&mut *c).await?;
        ensure!(updated.rows_affected() == 1, "sales creator input changed");
        days.insert(block);
    }
    sqlx::query("UPDATE shop.sale_execution e SET creator_checked=true WHERE network=$1 AND kind='store'
           AND NOT creator_checked AND (block_number=ANY($2) OR (block_number>$3 AND block_number<=$4))
           AND NOT EXISTS (SELECT FROM shop.sale_asset a WHERE (a.network,a.block_number,a.log_index)=
               (e.network,e.block_number,e.log_index) AND a.seller IS NULL)")
        .bind(net.db_name()).bind(attempted)
        .bind(from).bind(to).execute(&mut *c).await?;
    let corrected_prefix = days.first().is_some_and(|block| *block <= from);
    let days = sqlx::query_scalar("SELECT DISTINCT block_time/86400*86400 FROM shop.sale_execution WHERE network=$1 AND block_number=ANY($2)")
        .bind(net.db_name()).bind(days.into_iter().collect::<Vec<_>>()).fetch_all(&mut *c).await?;
    Ok((days, corrected_prefix))
}

#[cfg(test)]
mod tests {
    use super::{PENDING_MINTS, WINDOW_MINTS};
    use crate::market::tests::support::OwnDb;

    /// Reference scan over materialized assets. A new mint needs an Issue log.
    /// The retained prefix uses the same capped retries as the staged read.
    const SCANNED_MINTS: &str = "WITH pending AS (
           SELECT block_number,log_index FROM shop.sale_execution e WHERE network=$1 AND kind='store'
             AND NOT creator_checked AND block_number<=$2 AND (creator_attempted_at IS NULL OR creator_attempted_at<timezone('UTC',now())-interval '5 minutes')
           ORDER BY creator_attempted_at NULLS FIRST,block_number LIMIT 32)
         SELECT a.block_number,a.log_index,a.ordinal,a.contract_address,l.issue_log
         FROM shop.sale_asset a JOIN shop.verified_store_sale_line l ON (a.block_number,a.log_index,a.ordinal)=(l.block_number,l.bought_log,l.ordinal)
         JOIN shop.sale_execution e ON (e.network,e.block_number,e.log_index)=(a.network,a.block_number,a.log_index)
         WHERE a.network=$1 AND e.kind='store' AND a.seller IS NULL AND
           ((a.block_number>$2 AND a.block_number<=$3 AND l.issue_log IS NOT NULL) OR (a.block_number,a.log_index) IN (SELECT * FROM pending))
         ORDER BY a.block_number,a.contract_address,l.issue_log";

    /// A verified collection, one created after every sale, and one never mirrored.
    const VERIFIED: &str = "0x00000000000000000000000000000000000000c1";
    const LATE: &str = "0x00000000000000000000000000000000000000c2";
    const UNKNOWN: &str = "0x00000000000000000000000000000000000000c3";
    const LAST_BLOCK: i64 = 80;

    type Row = (i64, i32, i32, String, Option<i32>);

    async fn mints(
        pool: &sqlx::PgPool,
        sql: &'static str,
        net: &str,
        from: i64,
        to: i64,
    ) -> Vec<Row> {
        sqlx::query_as(sql)
            .bind(net)
            .bind(from)
            .bind(to)
            .fetch_all(pool)
            .await
            .unwrap()
    }

    /// Every block holds one store execution whose creator check may be pending (log 10) and,
    /// on even blocks, one already checked (log 20). They vary by block:
    /// - checked or not;
    /// - a retry due, not yet due, or never attempted;
    /// - a store mint or another kind.
    ///
    /// Their assets vary by ordinal: seller known or not; collection verified, created later or
    /// unknown; with a sale line or without; an issue log or none. Both networks hold the same
    /// rows. The sale lines carry no network, so each line joins either network's asset.
    async fn seed(pool: &sqlx::PgPool) {
        for (contract, created_at) in [(VERIFIED, 0_i64), (LATE, 1_000_000_000_000)] {
            sqlx::query(
                "INSERT INTO shop.collections (network, contract_address, chain_id, name, creator, owner, urn, is_completed, \
                     is_approved, is_editable, created_at, updated_at, reviewed_at, mirrored_at) \
                 VALUES ('matic', $1, 137, 'C', '0xa1', '0xa1', 'urn:decentraland:matic:collections-v2:' || $1, true, true, false, \
                     $2, $2, $2, timezone('UTC', now()))",
            )
            .bind(contract)
            .bind(created_at)
            .execute(pool)
            .await
            .unwrap();
        }
        for net in ["matic", "ethereum"] {
            for b in 1..=LAST_BLOCK {
                let mut executions = vec![(10_i32, b % 7 == 0)];
                if b % 2 == 0 {
                    executions.push((20, true));
                }
                for (log, checked) in executions {
                    let kind = if log == 10 && b % 11 == 0 {
                        "order"
                    } else {
                        "store"
                    };
                    let attempted = match b % 3 {
                        0 => None,
                        1 => Some(1),
                        _ => Some(10 + b),
                    };
                    sqlx::query(
                        "INSERT INTO shop.sale_execution (network, block_number, log_index, tx_hash, venue, kind, \
                             creator_checked, creator_attempted_at, block_time) \
                         VALUES ($1, $2, $3, '0x' || lpad(to_hex($2 * 100 + $3), 64, '0'), '0xee', $4, $5, \
                             timezone('UTC', now()) - make_interval(mins => $6::int), $2 * 10)",
                    )
                    .bind(net)
                    .bind(b)
                    .bind(log)
                    .bind(kind)
                    .bind(checked)
                    .bind(attempted)
                    .execute(pool)
                    .await
                    .unwrap();
                    for ordinal in 0..=i32::try_from(b % 3).unwrap() {
                        let k = b + i64::from(ordinal);
                        let contract = if k % 13 == 0 {
                            LATE
                        } else if k % 17 == 0 {
                            UNKNOWN
                        } else {
                            VERIFIED
                        };
                        sqlx::query(
                            "INSERT INTO shop.sale_asset (network, block_number, log_index, ordinal, public_id, beneficiary, \
                                 kind, contract_address, item_id, seller, buyer, price, currency) \
                             VALUES ($1, $2, $3, $4, $1 || '-' || $2 || '-' || $3 || '-' || $4, '0xb0', 'mint', $5, 1, $6, \
                                 '0xb0', 5, 'mana')",
                        )
                        .bind(net)
                        .bind(b)
                        .bind(log)
                        .bind(ordinal)
                        .bind(contract)
                        .bind((k % 5 == 0).then_some("0xa1"))
                        .execute(pool)
                        .await
                        .unwrap();
                        if net == "ethereum" || k % 19 == 0 {
                            continue;
                        }
                        sqlx::query(
                            "INSERT INTO shop.store_sale_line (block_number, bought_log, block_time, ordinal, tx_hash, \
                                 contract_address, item_id, beneficiary, price, issue_log) \
                             VALUES ($1, $2, $1 * 10, $3, '0x' || lpad(to_hex($1 * 100 + $2), 64, '0'), $4, 1, '0xb0', 5, $5)",
                        )
                        .bind(b)
                        .bind(log)
                        .bind(ordinal)
                        .bind(contract)
                        .bind((k % 23 != 0).then_some(log - 1 - ordinal))
                        .execute(pool)
                        .await
                        .unwrap();
                    }
                }
            }
        }
        // Model the raw mints behind this fixture's unresolved store assets.
        // The staged window query must recover them without using sale_asset.
        sqlx::query(
            "INSERT INTO shop.sale_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,item_id,buyer,tx_hash)
             SELECT a.network,a.block_number,l.issue_log,l.block_time,'mint',a.contract_address,a.contract_address,
                    a.ordinal,a.item_id,a.buyer,l.tx_hash
             FROM shop.sale_asset a JOIN shop.sale_execution e USING(network,block_number,log_index)
             JOIN shop.store_sale_line l ON (a.block_number,a.log_index,a.ordinal)=(l.block_number,l.bought_log,l.ordinal)
             WHERE e.kind='store' AND a.seller IS NULL AND l.issue_log IS NOT NULL",
        ).execute(pool).await.unwrap();
    }

    /// The staged reads match the ordered scan for windows on both sides of
    /// every boundary: an empty window, the window's own edges, pending retries due or not, more
    /// than 32 pending, and either network.
    #[tokio::test]
    async fn staged_mints_match_the_scan_of_materialized_assets() {
        let Some(db) = OwnDb::create("sale_creator_mints").await else {
            return;
        };
        let pool = &db.pool;
        seed(pool).await;
        let (mut pending_rows, mut window_rows) = (0, 0);
        for net in ["matic", "ethereum"] {
            for from in [0, 1, 9, 10, 23, 40, 41, 59, 60, 79, 80, 100] {
                for to in [from, from + 1, from + 3, LAST_BLOCK, 200] {
                    if to < from {
                        continue;
                    }
                    let scanned = mints(pool, SCANNED_MINTS, net, from, to).await;
                    let mut split: Vec<Row> = sqlx::query_as(PENDING_MINTS)
                        .bind(net)
                        .bind(from)
                        .fetch_all(pool)
                        .await
                        .unwrap();
                    split.extend(mints(pool, WINDOW_MINTS, net, from, to).await);
                    let key = |r: &Row| (r.0, r.3.clone(), r.4.is_none(), r.4);
                    assert!(
                        split.windows(2).all(|w| key(&w[0]) <= key(&w[1])),
                        "{net} ({from}, {to}] is in block, contract, issue order: {split:?}"
                    );
                    let (mut a, mut b) = (scanned.clone(), split.clone());
                    a.sort();
                    b.sort();
                    assert_eq!(b, a, "{net} ({from}, {to}]");
                    pending_rows += split.iter().filter(|r| r.0 <= from).count();
                    window_rows += split.iter().filter(|r| r.0 > from).count();
                }
            }
        }
        assert!(
            pending_rows > 0 && window_rows > 0,
            "both sets contribute: {pending_rows} pending, {window_rows} in a window"
        );
        // The 32-row cap applies: more than 32 earlier mints are pending at block 80.
        let due: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.sale_execution WHERE network = 'matic' AND kind = 'store' AND NOT creator_checked \
             AND block_number <= 80 AND (creator_attempted_at IS NULL \
                 OR creator_attempted_at < timezone('UTC', now()) - interval '5 minutes')",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        assert!(due > 32, "{due} due");
        db.drop().await;
    }
}
