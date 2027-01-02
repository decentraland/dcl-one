//! The Ethereum ERC721Bid lifecycle below the sales walk's first window
//! that read it. The Ethereum sales walk read only `BidAccepted` (sales
//! accounting) before it also read `BidCreated` and `BidCancelled`, so a
//! cursor past the bid contract's deployment lacks the earlier creations and
//! cancellations. This repair fills them in bounded windows after each
//! publication, with the walk's spare request budget, and refolds Ethereum
//! bids in separately committed key pages. The Ethereum bid book
//! is read only while the repair is complete and explains the cursor
//! ([`complete_on`]); sales accounting never waits on it.

use sqlx::{PgConnection, PgPool};

use super::archive_repair::Archive;
use super::chain_walk::{self, ChainNet, LogSource, Owner};
use super::{ethereum_sales, sales_index};

/// ERC721Bid's mainnet deployment block: marketplace-squid-core
/// 85c6832e96e5459b37f0f315b8e384693684e12d, src/eth/data/contracts/start-blocks.ts.
pub const DEPLOYMENT: i64 = 7_270_906;

static ARCHIVE: Archive<sales_index::SaleEvent> = Archive {
    worker: "ethereum_bid_history",
    indexer: "sales",
    name: "bid history repair",
    emitter: ethereum_sales::ERC721_BID,
    deployment: DEPLOYMENT,
    topics: &[
        sales_index::TOPIC_BID_CREATED,
        sales_index::TOPIC_BID_CANCELLED,
    ],
    // An event it cannot decode fails the window, rather than leave its bid
    // out of a history the repair would then call complete.
    decode: |log, time| {
        sales_index::decode_log(log, time).map_err(|error| {
            let (block, log_index) = chain_walk::log_position(log);
            anyhow::anyhow!("an undecodable bid event at {block}:{log_index}: {error}")
        })
    },
    // A discontinuous forward marker starts another archive. Its private
    // checkpoint cannot certify coverage on that branch.
    on_record: "WITH discard AS (
           DELETE FROM shop.ethereum_bid_refold r WHERE NOT EXISTS (
             SELECT 1 FROM shop.worker_progress p JOIN shop.chain_cursor c
               ON c.indexer='sales' AND c.network='ethereum'
             WHERE p.worker=r.worker AND p.scope=r.scope AND p.key_ceiling=$4
               AND p.key_position[2]=c.reorg_rewinds::text)
         ) ",
    // A preceding binary can finish its atomic refold during takeover.
    // Retire that completed checkpoint on the first new-owner pass. No owner
    // check: it deletes only a checkpoint whose marker reached its ceiling,
    // which is the same delete for any process, a superseded one included.
    on_read: "WITH retired AS (
           DELETE FROM shop.ethereum_bid_refold r USING shop.worker_progress m
           WHERE m.worker=r.worker AND m.scope=r.scope AND m.position=m.ceiling
         ) ",
};

pub(super) async fn record(
    conn: &mut PgConnection,
    previous: (i64, Option<&str>),
    next: (i64, Option<&str>),
) -> sqlx::Result<()> {
    ARCHIVE.record(conn, previous, next).await
}

/// A repair the rewind completes needs no refold here: the rewind clears the
/// fold marker, so the next fold rebuilds every bid before the book publishes
/// again.
pub(super) async fn rewind(conn: &mut PgConnection, to: i64) -> anyhow::Result<()> {
    sqlx::query("DELETE FROM shop.ethereum_bid_refold")
        .execute(&mut *conn)
        .await?;
    ARCHIVE.rewind(conn, to).await?;
    Ok(())
}

/// Whether the Ethereum bid lifecycle is whole below the sales cursor, read
/// on `conn` (a reader's snapshot): the repair reached its ceiling and its
/// marker explains the cursor (block, hash, rewinds).
pub async fn complete_on(conn: &mut PgConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM shop.worker_progress p JOIN shop.chain_cursor c
           ON p.key_ceiling = ARRAY[c.last_block::text, coalesce(c.last_block_hash, '')]
          AND p.key_position[2] = c.reorg_rewinds::text
          WHERE p.worker = $1 AND p.scope = 1 AND p.position >= p.ceiling
            AND c.indexer = 'sales' AND c.network = 'ethereum')",
    )
    .bind(ARCHIVE.worker)
    .fetch_one(conn)
    .await
}

/// One repair window after a publication of the Ethereum sales walk: the
/// requests it sent. The last window stages the completing refold. Its marker
/// stays below the ceiling until the last key page commits.
pub(super) async fn step(
    pool: &PgPool,
    source: &dyn LogSource,
    owner: &Owner,
    window_blocks: u64,
    remaining: usize,
) -> anyhow::Result<usize> {
    let Some(owed) = ARCHIVE.owed(pool, owner).await? else {
        return Ok(0);
    };
    let staged: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM shop.ethereum_bid_refold r JOIN shop.chain_cursor c
           ON c.indexer='sales' AND c.network='ethereum' AND c.rebuilds=r.rebuilds
           WHERE r.archive_position=$1 AND r.archive_ceiling=$2 AND r.rewinds=$3)",
    )
    .bind(owed.position)
    .bind(owed.ceiling)
    .bind(owed.rewinds)
    .fetch_one(pool)
    .await?;
    if staged {
        super::ethereum_bid_refold::run(pool, owner).await?;
        return Ok(0);
    }
    let window = ARCHIVE
        .read(pool, source, owner, &owed, window_blocks, remaining)
        .await?;
    let mut tx = pool.begin().await?;
    ARCHIVE.hold(&mut tx, owner, &owed, &window).await?;
    // Two archive reads may finish against the same published header.
    // Once fenced, only the reader that still owns this window may stage it.
    let current: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM shop.worker_progress p
         WHERE worker=$1 AND scope=1 AND position=$2 AND ceiling=$3
           AND p.key_position[2]=$4::integer::text
           AND NOT EXISTS (SELECT 1 FROM shop.ethereum_bid_refold r
             JOIN shop.chain_cursor c ON c.indexer='sales' AND c.network='ethereum'
             WHERE r.archive_position=p.position AND r.archive_ceiling=p.ceiling
               AND r.rewinds=c.reorg_rewinds AND r.rebuilds=c.rebuilds))",
    )
    .bind(ARCHIVE.worker)
    .bind(owed.position)
    .bind(owed.ceiling)
    .bind(owed.rewinds)
    .fetch_one(&mut *tx)
    .await?;
    if !current {
        return Ok(window.requests);
    }
    sales_index::insert_events(&mut tx, ChainNet::Ethereum, &window.rows).await?;
    let staged = window.completes(&owed)
        && super::ethereum_bid_refold::stage(
            &mut tx,
            owed.position,
            owed.ceiling,
            &window.end.hash,
        )
        .await?;
    if !staged {
        ARCHIVE.advance(&mut tx, &owed, &window).await?;
    }
    owner.check(&mut tx).await?;
    tx.commit().await?;
    if staged && let Err(error) = super::ethereum_bid_refold::run(pool, owner).await {
        if error.is::<super::chain_walk::Fenced>() {
            return Err(error);
        }
        tracing::warn!(%error, "committed bid archive window, key refold will retry");
    }
    Ok(window.requests)
}
