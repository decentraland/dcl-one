//! Maintain ordered sale category keys without holding a chain cursor or a sale
//! publication row. Base writes and their dirty positions commit together.
use super::{chain_walk::ChainNet, listings, nft_index};
use crate::land_authz::{ESTATE_REGISTRY_MAINNET, LAND_REGISTRY_MAINNET};
use sqlx::{Connection, PgConnection, PgPool};

const BATCH: u16 = 512;
// A worker waiting for its predecessor takes a new classification snapshot
// after the network lock is granted, even on pools defaulting to repeatable read.
const BEGIN_WORK: &str = "BEGIN ISOLATION LEVEL READ COMMITTED";
const FIXED_ETH_CATEGORIES: [&str; 3] = [
    LAND_REGISTRY_MAINNET,
    ESTATE_REGISTRY_MAINNET,
    nft_index::DCL_REGISTRAR,
];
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
    sqlx::query_as(concat!(
        "SELECT pos.* FROM (SELECT $2::text AS network,$3::text AS contract_address,
         $4::text AS scope,$5::text::numeric AS asset_id,$6::bigint AS after_block,
         $7::integer AS after_log,$8::bigint AS height,$9::text AS mana,$10::text[] AS fixed_contracts) s CROSS JOIN LATERAL (",
        include_str!("category_positions.sql"),
        ") pos"
    ))
    .bind(limit)
    .bind(net.db_name())
    .bind(&scan.contract_address)
    .bind(&scan.scope)
    .bind(&scan.asset_id)
    .bind(scan.after_block)
    .bind(scan.after_log)
    .bind(through)
    .bind(listings::mana_token(net.chain_id()))
    .bind(&FIXED_ETH_CATEGORIES[..])
    .fetch_all(c)
    .await
}

// During catch-up a small unpublished tail can be classified from the same
// read snapshot. The bound counts affected published executions.
pub(super) async fn pending(
    c: &mut PgConnection,
    nets: &[ChainNet],
    published_through: &[i64],
) -> Result<Option<Vec<(String, i64, i32)>>, sqlx::Error> {
    const LIMIT: u16 = 128;
    let names: Vec<_> = nets.iter().map(|net| net.db_name()).collect();
    let standing: bool = sqlx::query_scalar(include_str!("category_standing.sql"))
        .bind(&names)
        .bind(published_through)
        .fetch_one(&mut *c)
        .await?;
    if standing {
        return Ok(Some(Vec::new()));
    }
    // Keep metadata invalidations durable across overlapping catalogue and
    // ledger writers. Only distinct executions in this snapshot need overlay.
    let rows: Vec<(String, i64, i32)> = sqlx::query_as(concat!(
        include_str!("category_scan.sql"),
        " CROSS JOIN LATERAL (",
        include_str!("category_positions.sql"),
        ") pos",
        ") candidates LIMIT $1"
    ))
    .bind(i64::from(LIMIT) + 1)
    .bind(names)
    .bind(published_through)
    .bind(
        nets.iter()
            .map(|net| listings::mana_token(net.chain_id()))
            .collect::<Vec<_>>(),
    )
    .bind(&FIXED_ETH_CATEGORIES[..])
    .fetch_all(&mut *c)
    .await?;
    if rows.len() > usize::from(LIMIT) || rows.iter().any(|(_, block, _)| *block < 0) {
        return Ok(None);
    }
    Ok(Some(rows))
}

/// A hint from one snapshot. The cursor and journal are still checked
/// under the network lock. A commit after this read is found next pass.
async fn batch(pool: &PgPool, net: ChainNet, deadline: std::time::Instant) -> anyhow::Result<bool> {
    let n = net.db_name();
    let (ready, scan, dirty): (bool, bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT FROM shop.sale_category_scan
                        WHERE network=$1 AND contract_address='' AND scope='contract' AND asset_id=-1),
                EXISTS (SELECT FROM shop.sale_category_scan WHERE network=$1 AND NOT complete)
                OR EXISTS (SELECT FROM shop.sale_category_dirty WHERE network=$1 AND block_number=-1),
                EXISTS (SELECT FROM shop.sale_category_dirty WHERE network=$1 AND block_number>=0)",
    )
    .bind(n)
    .fetch_one(pool)
    .await?;
    if ready && !scan && !dirty {
        return Ok(false);
    }
    let mut connection = pool.acquire().await?;
    // Give a previous scan's durable backlog the first transaction of
    // the next pass, even after a cancellation or a change of owner.
    let classified_first = ready && dirty;
    let first_progress = if classified_first {
        let progressed = classify(&mut connection, n).await?;
        if !scan || std::time::Instant::now() >= deadline {
            return Ok(progressed);
        }
        progressed
    } else {
        false
    };
    let mut tx = connection.begin_with(BEGIN_WORK).await?;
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
    // First-pass catalogue copies often contain whole collections without
    // sales. Retire a bounded group under the same network worker lock.
    let retired = sqlx::query(include_str!("category_retire_empty_items.sql"))
        .bind(n)
        .bind(i64::from(BATCH))
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let scans: Option<Scan> = sqlx::query_as(
        "SELECT contract_address,scope,asset_id::text,after_block,after_log FROM shop.sale_category_scan
        WHERE network=$1 AND NOT complete ORDER BY contract_address LIMIT 1 FOR UPDATE SKIP LOCKED",
    )
    .bind(n)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(scan) = &scans {
        let contract = &scan.contract_address;
        sqlx::query("SET LOCAL plan_cache_mode = force_custom_plan")
            .execute(&mut *tx)
            .await?;
        let rows = positions(&mut tx, net, scan, i64::MAX, i64::from(BATCH)).await?;
        let (blocks, logs): (Vec<_>, Vec<_>) = rows.iter().copied().unzip();
        sqlx::query(include_str!("category_enqueue_positions.sql"))
            .bind(n)
            .bind(blocks)
            .bind(logs)
            .execute(&mut *tx)
            .await?;
        if rows.len() == usize::from(BATCH) {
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
    // Do not start a second transaction after a long first stage. A
    // committed scan leaves any positions in the journal for the next pass.
    if classified_first || std::time::Instant::now() >= deadline {
        return Ok(first_progress || retired != 0 || scans.is_some());
    }
    let classified = classify(&mut connection, n).await?;
    Ok(retired != 0 || scans.is_some() || classified)
}

pub(super) async fn classify(connection: &mut PgConnection, n: &str) -> anyhow::Result<bool> {
    let mut tx = connection.begin_with(BEGIN_WORK).await?;
    sqlx::query(
        "SELECT 1 FROM shop.sale_category_scan WHERE network=$1 AND contract_address='' FOR UPDATE",
    )
    .bind(n)
    .fetch_one(&mut *tx)
    .await?;
    let rows: Vec<Position>=sqlx::query_as("DELETE FROM shop.sale_category_dirty d USING (
        SELECT ctid FROM shop.sale_category_dirty WHERE network=$1 AND block_number>=0 ORDER BY block_number,log_index LIMIT $2 FOR UPDATE
        ) p WHERE d.ctid=p.ctid RETURNING d.block_number,d.log_index")
        .bind(n).bind(i64::from(BATCH)).fetch_all(&mut *tx).await?;
    let classified = !rows.is_empty();
    if classified {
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
            include_str!("category_stamp_items.sql"),
            include_str!("sale_reads/public_sales.sql"), include_str!("sale_reads/v1_resale_items.sql"), include_str!("sale_reads/classified_categories.sql"),
            " INSERT INTO shop.sale_category SELECT network,block_number,log_index,ordinal,public_id,sale_category,block_time,price
               FROM classified_categories WHERE sale_category IS NOT NULL"))
            .bind(&[n][..]).bind(listings::mana_token(1)).bind(listings::mana_token(137))
            .bind(LAND_REGISTRY_MAINNET).bind(ESTATE_REGISTRY_MAINNET).bind(nft_index::DCL_REGISTRAR)
            .bind(blocks).bind(logs).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(classified)
}

/// Lease each network separately, including during upgrades from the
/// dedicated timers. The two transactions resume from committed scan state.
pub(super) fn register(jobs: &crate::jobs::Jobs, pool: PgPool, net: ChainNet) {
    use std::time::Duration;
    jobs.register_expiry(
        format!("sale-categories-{}", net.db_name()),
        crate::jobs::PeriodicCfg::every(Duration::from_secs(2))
            .with_error_backoff(Duration::from_secs(30)),
        move |_| {
            let pool = pool.clone();
            async move { refresh(&pool, net).await }
        },
    );
}

pub(super) async fn refresh(pool: &PgPool, net: ChainNet) -> anyhow::Result<()> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while batch(pool, net, deadline).await? && std::time::Instant::now() < deadline {}
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The empty-contract cursor row's version and lock stamp (`xmin`,
    /// `xmax`, `ctid`): a row lock or an update changes them.
    async fn cursor(pool: &PgPool, n: &str) -> Option<(String, String, String)> {
        sqlx::query_as(
            "SELECT xmin::text, xmax::text, ctid::text FROM shop.sale_category_scan \
             WHERE network=$1 AND contract_address=''",
        )
        .bind(n)
        .fetch_optional(pool)
        .await
        .unwrap()
    }

    /// Whether the worker has nothing left on `n`: its cursor row stands
    /// complete, no scan is pending and no change is queued.
    async fn settled(pool: &PgPool, n: &str) -> bool {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT FROM shop.sale_category_scan WHERE network=$1 AND contract_address='' AND complete)
                AND NOT EXISTS (SELECT FROM shop.sale_category_scan WHERE network=$1 AND NOT complete)
                AND NOT EXISTS (SELECT FROM shop.sale_category_dirty WHERE network=$1)",
        )
        .bind(n)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn interrupted_classification_retries_before_another_scan() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let net = ChainNet::Matic;
        refresh(&pool, net).await.unwrap();
        sqlx::raw_sql("UPDATE shop.sale_category_scan SET complete=false WHERE network='matic';
            INSERT INTO shop.sale_category_dirty(network,block_number,log_index) VALUES ('matic',100,1)")
            .execute(&pool).await.unwrap();
        let mut blocker = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid() FROM shop.sale_category_dirty WHERE network='matic' FOR UPDATE")
            .fetch_one(&mut *blocker).await.unwrap();
        // Drop the worker while it waits in the classification transaction.
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::select! {
                result = refresh(&pool, net) => panic!("unexpected completion {result:?}"),
                () = async {
                    loop {
                        let waiting: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))")
                            .bind(pid).fetch_one(&pool).await.unwrap();
                        if waiting { break; }
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    }
                } => {}
            }
        }).await.unwrap();
        blocker.rollback().await.unwrap();
        // Even a pass whose budget expires in the first transaction can
        // advance classification without retiring the outstanding scan.
        assert!(batch(&pool, net, std::time::Instant::now()).await.unwrap());
        let remaining: (bool, bool) = sqlx::query_as(
            "SELECT
            EXISTS (SELECT FROM shop.sale_category_scan WHERE network='matic' AND NOT complete),
            EXISTS (SELECT FROM shop.sale_category_dirty WHERE network='matic')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(remaining, (true, false));
        refresh(&pool, net).await.unwrap();
        assert!(settled(&pool, "matic").await);
    }

    #[tokio::test]
    async fn blocked_network_does_not_delay_another_network_or_the_fold() {
        use std::time::Duration;
        let Some(pool) = crate::db::scratch::isolated_pool(7).await else {
            return;
        };
        refresh(&pool, ChainNet::Matic).await.unwrap();
        sqlx::query("INSERT INTO shop.sale_category_dirty(network,block_number,log_index) VALUES ('matic',100,1)")
            .execute(&pool).await.unwrap();
        let mut blocker = pool.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid() FROM shop.sale_category_scan WHERE network='matic' AND contract_address='' FOR UPDATE")
            .fetch_one(&mut *blocker).await.unwrap();
        sqlx::query("INSERT INTO shop.trades_count_deltas(mirrored,local) VALUES (2,1),(1,3)")
            .execute(&pool)
            .await
            .unwrap();
        let jobs = crate::jobs::Jobs::new();
        for network in ChainNet::ALL {
            register(&jobs, pool.clone(), network);
        }
        crate::market::trades_count::spawn(&jobs, pool.clone());
        jobs.start_expiry_dispatcher();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let waiting: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))")
                    .bind(pid).fetch_one(&pool).await.unwrap();
                let folded: bool = sqlx::query_scalar("SELECT count(*)=1 FROM shop.trades_count_deltas").fetch_one(&pool).await.unwrap();
                if waiting && folded && settled(&pool, "ethereum").await { break; }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.unwrap();
        assert!(!settled(&pool, "matic").await);
        assert!(jobs.shutdown(Duration::from_secs(3)).await.is_empty());
        blocker.rollback().await.unwrap();
        refresh(&pool, ChainNet::Matic).await.unwrap();
        assert!(settled(&pool, "matic").await);
    }

    /// A pass with nothing to do opens no transaction on the cursor row: it
    /// neither locks nor rewrites it.
    #[tokio::test]
    async fn an_idle_pass_leaves_the_cursor_row_untouched() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let net = ChainNet::Matic;
        let n = net.db_name();
        refresh(&pool, net).await.unwrap();
        assert!(settled(&pool, n).await);
        let before = cursor(&pool, n).await;
        assert!(before.is_some());
        refresh(&pool, net).await.unwrap();
        assert_eq!(cursor(&pool, n).await, before);
        assert!(settled(&pool, n).await);
    }

    /// Every kind of work the worker does is still done from an idle state:
    /// a missing cursor row, a reset marker, a queued change, a pending
    /// contract scan, a pending cursor scan and an unsold item's scan.
    #[tokio::test]
    async fn every_kind_of_work_drains_from_an_idle_state() {
        let cases: [(&str, &str); 6] = [
            (
                "a missing cursor row",
                "DELETE FROM shop.sale_category_scan WHERE network='matic' AND contract_address=''",
            ),
            (
                "a reset marker",
                "INSERT INTO shop.sale_category_dirty(network,block_number,log_index) VALUES ('matic',-1,-1)",
            ),
            (
                "a queued change",
                "INSERT INTO shop.sale_category_dirty(network,block_number,log_index) VALUES ('matic',100,1)",
            ),
            (
                "a pending contract scan",
                "SELECT shop.rescan_sale_categories('matic','0x00000000000000000000000000000000000000c0','contract',-1)",
            ),
            (
                "a pending cursor scan",
                "UPDATE shop.sale_category_scan SET complete=false WHERE network='matic' AND contract_address=''",
            ),
            (
                "an unsold item's scan",
                "INSERT INTO shop.sale_category_scan(network,contract_address,scope,asset_id) \
                 VALUES ('matic','0x00000000000000000000000000000000000000c0','item',1)",
            ),
        ];
        for (case, work) in cases {
            let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
                return;
            };
            let net = ChainNet::Matic;
            let n = net.db_name();
            refresh(&pool, net).await.unwrap();
            assert!(settled(&pool, n).await, "{case}: idle before");
            sqlx::raw_sql(sqlx::AssertSqlSafe(work.to_string()))
                .execute(&pool)
                .await
                .unwrap();
            assert!(!settled(&pool, n).await, "{case}: owed");
            refresh(&pool, net).await.unwrap();
            assert!(settled(&pool, n).await, "{case}: drained");
        }
    }
}
