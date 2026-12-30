//! Historical names stay at their existing values until the complete old
//! prefix is in nft_event. The last window refolds the registry atomically.

use super::*;
use crate::market::archive_repair::Archive;
use chain_walk::{LogSource, Owner};

pub(super) static ARCHIVE: Archive<NftEvent> = Archive {
    worker: "nft_estate_creations",
    indexer: "nft",
    name: "estate repair",
    emitter: ESTATE_REGISTRY_MAINNET,
    // The Estate proxy, transaction 0x0c784545242537b44d24029f9c843973cb7f37256ede544af373de5cb758a1b9.
    deployment: 6_236_547,
    topics: &[TOPIC_CREATE_ESTATE],
    decode: |log, time| match decode_log(log, time) {
        Ok(row) => Ok(row),
        Err(error) => {
            let (block, log_index) = chain_walk::log_position(log);
            tracing::warn!(block, log_index, error = %error, "skipping undecodable estate creation");
            Ok(None)
        }
    },
    on_record: "",
    on_read: "",
};

pub(super) async fn rewind(conn: &mut PgConnection, to: i64) -> anyhow::Result<()> {
    if ARCHIVE.rewind(conn, to).await? {
        replace_registry(conn).await?;
    }
    Ok(())
}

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
    let window = ARCHIVE
        .read(pool, source, owner, &owed, window_blocks, remaining)
        .await?;
    let mut tx = pool.begin().await?;
    ARCHIVE.hold(&mut tx, owner, &owed, &window).await?;
    ARCHIVE.advance(&mut tx, &owed, &window).await?;
    insert_events(&mut tx, ChainNet::Ethereum, &window.rows).await?;
    if window.completes(&owed) {
        // A newer valid Update still wins, including when an old fold had
        // previously overwritten it with a malformed document.
        replace_registry(&mut tx).await?;
    }
    owner.check(&mut tx).await?;
    tx.commit().await?;
    Ok(window.requests)
}

async fn replace_registry(conn: &mut PgConnection) -> anyhow::Result<()> {
    sqlx::query("DELETE FROM shop.land_data WHERE token_address=$1")
        .bind(ESTATE_REGISTRY_MAINNET)
        .execute(&mut *conn)
        .await?;
    fold_registry_data(conn, -1, Some(ESTATE_REGISTRY_MAINNET)).await?;
    // The refold rewrites names in place, which no log position or count has
    // to show: the explorer map's marks (`land_map::marks_sql`) read this.
    sqlx::query(
        "UPDATE shop.chain_cursor SET rebuilds = rebuilds + 1 WHERE indexer='nft' AND network='ethereum'",
    )
    .execute(&mut *conn)
    .await?;
    Ok(())
}
