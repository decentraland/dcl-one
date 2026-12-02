//! Maintain ordered sale category keys without holding a chain cursor or a sale
//! publication row. Base writes and their dirty positions commit together.
use super::{chain_walk::ChainNet, listings, nft_index};
use crate::land_authz::{ESTATE_REGISTRY_MAINNET, LAND_REGISTRY_MAINNET};
use sqlx::{PgConnection, PgPool};

const BATCH: i64 = 512;
type Position = (i64, i32);

#[derive(sqlx::FromRow)]
struct Scan {
    contract_address: String,
    scope: String,
    asset_id: String,
    after_block: i64,
    after_log: i32,
}

async fn positions(
    c: &mut PgConnection,
    net: ChainNet,
    scan: &Scan,
    through: i64,
    limit: i64,
) -> Result<Vec<Position>, sqlx::Error> {
    sqlx::query_as(include_str!("category_positions.sql"))
        .bind(net.db_name())
        .bind(&scan.contract_address)
        .bind(scan.after_block)
        .bind(scan.after_log)
        .bind(limit)
        .bind(through)
        .bind(&scan.scope)
        .bind(&scan.asset_id)
        .fetch_all(c)
        .await
}

// During catch-up a small unpublished tail can be classified from the same
// read snapshot. Bound both the number of source scans and the sale positions.
pub(super) async fn pending(
    c: &mut PgConnection,
    nets: &[ChainNet],
    published_through: &[i64],
) -> Result<Option<Vec<(String, i64, i32)>>, sqlx::Error> {
    const LIMIT: i64 = 128;
    let names: Vec<_> = nets.iter().map(|net| net.db_name()).collect();
    let standing:bool=sqlx::query_scalar("SELECT NOT EXISTS (SELECT FROM unnest($1::text[],$2::bigint[]) AS p(net,height)
        WHERE NOT EXISTS (SELECT FROM shop.sale_category_scan s WHERE s.network=p.net AND s.contract_address='' AND s.complete)
           OR EXISTS (SELECT FROM shop.sale_category_scan s WHERE s.network=p.net AND NOT s.complete AND s.after_block<=p.height)
           OR EXISTS (SELECT FROM shop.sale_category_dirty d WHERE d.network=p.net AND d.block_number<=p.height))")
        .bind(names).bind(published_through).fetch_one(&mut *c).await?;
    if standing {
        return Ok(Some(Vec::new()));
    }
    let mut keys = std::collections::BTreeSet::new();
    for (&net, &through) in nets.iter().zip(published_through) {
        let scans: Vec<Scan> = sqlx::query_as(include_str!("category_scan.sql"))
            .bind(net.db_name())
            .bind(17_i64)
            .bind(through)
            .fetch_all(&mut *c)
            .await?;
        if scans.len() > 16 {
            return Ok(None);
        }
        let mut rows: Vec<Position> = sqlx::query_as("SELECT DISTINCT block_number,log_index FROM shop.sale_category_dirty WHERE network=$1 AND block_number<=$3 ORDER BY block_number,log_index LIMIT $2")
            .bind(net.db_name()).bind(LIMIT+1).bind(through).fetch_all(&mut *c).await?;
        if rows.first() == Some(&(-1, -1)) {
            return Ok(None);
        }
        for scan in scans {
            rows.extend(positions(c, net, &scan, through, LIMIT + 1).await?);
        }
        keys.extend(
            rows.into_iter()
                .map(|(b, l)| (net.db_name().to_owned(), b, l)),
        );
        if keys.len() > 128 {
            return Ok(None);
        }
    }
    Ok(Some(keys.into_iter().collect()))
}

async fn batch(pool: &PgPool, net: ChainNet) -> anyhow::Result<bool> {
    let n = net.db_name();
    let mut tx = pool.begin().await?;
    // The scan cursor also serializes successor workers across a lease handover.
    sqlx::query("INSERT INTO shop.sale_category_scan(network,contract_address) VALUES($1,'') ON CONFLICT DO NOTHING")
        .bind(n).execute(&mut *tx).await?;
    sqlx::query(
        "SELECT 1 FROM shop.sale_category_scan WHERE network=$1 AND contract_address='' FOR UPDATE",
    )
    .bind(n)
    .fetch_one(&mut *tx)
    .await?;
    if sqlx::query("DELETE FROM shop.sale_category_dirty WHERE network=$1 AND block_number=-1")
        .bind(n)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        > 0
    {
        sqlx::query("SELECT shop.rescan_sale_categories($1,'','contract',-1)")
            .bind(n)
            .execute(&mut *tx)
            .await?;
    }
    let scans: Option<Scan> = sqlx::query_as(
        "SELECT contract_address,scope,asset_id::text,after_block,after_log FROM shop.sale_category_scan
        WHERE network=$1 AND NOT complete ORDER BY contract_address LIMIT 1 FOR UPDATE",
    )
    .bind(n)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(scan) = &scans {
        let contract = &scan.contract_address;
        let rows = positions(&mut tx, net, scan, i64::MAX, BATCH).await?;
        let (blocks, logs): (Vec<_>, Vec<_>) = rows.iter().copied().unzip();
        sqlx::query("INSERT INTO shop.sale_category_dirty SELECT $1,b,l FROM unnest($2::bigint[],$3::integer[]) AS p(b,l)
            ORDER BY b,l ON CONFLICT DO NOTHING").bind(n).bind(blocks).bind(logs).execute(&mut *tx).await?;
        if rows.len() == 512 {
            let (block, log) = rows[rows.len() - 1];
            sqlx::query("UPDATE shop.sale_category_scan SET after_block=$3,after_log=$4 WHERE network=$1 AND contract_address=$2 AND scope=$5 AND asset_id=$6::text::numeric")
                .bind(n).bind(contract).bind(block).bind(log).bind(&scan.scope).bind(&scan.asset_id).execute(&mut *tx).await?;
        } else if contract.is_empty() {
            sqlx::query("UPDATE shop.sale_category_scan SET complete=true WHERE network=$1 AND contract_address=''").bind(n).execute(&mut *tx).await?;
        } else {
            sqlx::query(
                "DELETE FROM shop.sale_category_scan WHERE network=$1 AND contract_address=$2 AND scope=$3 AND asset_id=$4::text::numeric",
            )
            .bind(n)
            .bind(contract)
            .bind(&scan.scope)
            .bind(&scan.asset_id)
            .execute(&mut *tx)
            .await?;
        }
    }
    // Release the catalogue rescan row before classifying a batch. Catalogue
    // writers only contend with the position lookup and its checkpoint.
    tx.commit().await?;
    let mut tx = pool.begin().await?;
    sqlx::query(
        "SELECT 1 FROM shop.sale_category_scan WHERE network=$1 AND contract_address='' FOR UPDATE",
    )
    .bind(n)
    .fetch_one(&mut *tx)
    .await?;
    let rows: Vec<Position>=sqlx::query_as("DELETE FROM shop.sale_category_dirty d USING (
        SELECT ctid FROM shop.sale_category_dirty WHERE network=$1 AND block_number>=0 ORDER BY block_number,log_index LIMIT $2 FOR UPDATE
        ) p WHERE d.ctid=p.ctid RETURNING d.block_number,d.log_index")
        .bind(n).bind(BATCH).fetch_all(&mut *tx).await?;
    let more = scans.is_some() || !rows.is_empty();
    if !rows.is_empty() {
        let (blocks, logs): (Vec<_>, Vec<_>) = rows
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .unzip();
        sqlx::query(
            "DELETE FROM shop.sale_category k USING unnest($2::bigint[],$3::integer[]) AS p(b,l)
            WHERE k.network=$1 AND (k.block_number,k.log_index)=(p.b,p.l)",
        )
        .bind(n)
        .bind(&blocks)
        .bind(&logs)
        .execute(&mut *tx)
        .await?;
        sqlx::query(concat!("WITH scoped_assets AS NOT MATERIALIZED (SELECT a.* FROM unnest($7::bigint[],$8::integer[]) AS p(b,l)
            JOIN shop.sale_asset a ON (a.network,a.block_number,a.log_index)=(($1::text[])[1],p.b,p.l))",
            include_str!("sale_reads/public_sales.sql"), include_str!("sale_reads/v1_resale_items.sql"), include_str!("sale_reads/classified_categories.sql"),
            " INSERT INTO shop.sale_category SELECT network,block_number,log_index,ordinal,public_id,sale_category,block_time,price
               FROM classified_categories WHERE sale_category IS NOT NULL"))
            .bind(&[n][..]).bind(listings::mana_token(1)).bind(listings::mana_token(137))
            .bind(LAND_REGISTRY_MAINNET).bind(ESTATE_REGISTRY_MAINNET).bind(nft_index::DCL_REGISTRAR)
            .bind(blocks).bind(logs).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(more)
}

pub(super) async fn refresh(pool: &PgPool, net: ChainNet) -> anyhow::Result<()> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while batch(pool, net).await? && std::time::Instant::now() < deadline {}
    Ok(())
}
