//! Owner-scoped, time-ordered heads for the default Account on-sale page.
//! Source commits maintain the active generation; the operator can build
//! another from a stable snapshot before selecting it atomically.
use anyhow::{Context, Result, ensure};
use chrono::NaiveDateTime;
use sqlx::{Connection, PgConnection, PgPool};
use std::time::{Duration, Instant};

use super::{Settings, chain_walk::ChainNet, nft_index, trade_events, trades};

pub(super) fn mirror_age(settings: &Settings) -> Option<i64> {
    settings.trades_sync_upstream_url.is_none().then(|| {
        i64::try_from(trades::max_age(settings.trades_sync_interval).as_secs()).unwrap_or(i64::MAX)
    })
}

/// The exact reader remains available throughout initial build and rollback.
pub(super) enum Mode {
    Serving(i64),
    Exact(&'static str),
}

pub(super) async fn mode(conn: &mut PgConnection, age: Option<i64>) -> sqlx::Result<Mode> {
    let row: Option<(Option<i64>, bool, bool)> = sqlx::query_as(
        "SELECT s.active_generation,s.serving,g.mirror_age IS NOT DISTINCT FROM
         ($1::bigint * interval '1 second') FROM shop.account_listing_state s
         LEFT JOIN shop.account_listing_generation g ON g.generation=s.active_generation WHERE s.singleton",
    )
    .bind(age).fetch_optional(conn).await?;
    Ok(match row {
        Some((Some(gen_id), true, true)) => Mode::Serving(gen_id),
        Some((Some(_), false, _)) => Mode::Exact("rollback"),
        Some((Some(_), true, false)) => Mode::Exact("configuration_cutover"),
        _ => Mode::Exact("pre_cutover"),
    })
}

pub(super) struct Fallback(pub &'static str, pub Instant);
impl Drop for Fallback {
    fn drop(&mut self) {
        tracing::info!(
            reason = self.0,
            latency_ms = self.1.elapsed().as_secs_f64() * 1000.0,
            "Account on-sale page used the exact reader"
        );
    }
}

/// Admission masks for each network evaluated separately at the page and
/// order-detail clocks. The original source-readiness calls run before this.
pub(super) async fn variants(
    conn: &mut PgConnection,
    gen_id: i64,
    time: NaiveDateTime,
) -> sqlx::Result<[i16; 2]> {
    let published = crate::chain_index::catalogue::published_sql_on("c", "$2", 1, 137);
    let window = super::chain_walk::READY_WINDOW.num_seconds();
    let skew = super::chain_walk::MAX_CLOCK_SKEW.num_seconds();
    let rows: Vec<i16> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "WITH cursors AS MATERIALIZED (SELECT c.network,c.indexer FROM shop.chain_cursor c
           WHERE c.indexer IN ('trade_events','nft') AND {published}),
         land AS (SELECT FROM land_authz.index_cursor c JOIN shop.account_listing_generation g
           ON g.generation=$1 AND c.land_registry=g.land_registry AND c.estate_registry=g.estate_registry
           WHERE c.network='ethereum-mainnet' AND c.full_replay_started AND c.folded_block IS NOT NULL
           AND c.folded_at BETWEEN $2::timestamp - interval '{window} seconds' AND $2 + interval '{skew} seconds')
         SELECT (CASE WHEN EXISTS (SELECT FROM cursors c WHERE c.network=n.net AND c.indexer='trade_events') THEN
             CASE WHEN EXISTS (SELECT FROM cursors c WHERE c.network=n.net AND c.indexer='nft') THEN 1 ELSE 0 END
             + CASE WHEN n.net='ethereum' AND EXISTS (SELECT FROM land) THEN 2 ELSE 0 END
          ELSE 0 END)::smallint FROM (VALUES (1,'ethereum'),(137,'matic')) n(id,net) ORDER BY n.id"
    ))).bind(gen_id).bind(time).fetch_all(conn).await?;
    Ok([rows[0], rows[1]])
}

/// No published generation is eligible to become active again after it
/// leaves both state pointers. MVCC keeps its rows for older readers.
async fn remove_retired_generations(pool: &PgPool) -> Result<()> {
    let retired: Vec<i64> = sqlx::query_scalar(
        "SELECT g.generation FROM shop.account_listing_generation g
         JOIN shop.account_listing_state s ON s.singleton
         WHERE g.generation IS DISTINCT FROM s.active_generation
           AND g.generation IS DISTINCT FROM s.building_generation",
    )
    .fetch_all(pool)
    .await?;
    for generation in retired {
        for table in [
            "head",
            "member",
            "winner",
            "height",
            "custody",
            "reference",
            "rank_queue",
            "backfill_delta",
        ] {
            let sql = format!(
                "DELETE FROM shop.account_listing_{table} t USING (
                SELECT ctid FROM shop.account_listing_{table} WHERE generation=$1 LIMIT 512
                ) d WHERE t.ctid=d.ctid"
            );
            loop {
                let deleted = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(generation)
                    .execute(pool)
                    .await?
                    .rows_affected();
                if deleted < 512 {
                    break;
                }
            }
        }
        sqlx::query("DELETE FROM shop.account_listing_generation WHERE generation=$1")
            .bind(generation)
            .execute(pool)
            .await?;
    }
    Ok(())
}

pub async fn build(pool: &PgPool, age: Option<Duration>) -> Result<i64> {
    // Detach the lock-owning connection so cancellation/return drops its
    // session lock before another invocation can start.
    let mut exporter = pool.acquire().await?.detach();
    let locked: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_lock(hashtextextended('shop.account_listing_build',0))",
    )
    .fetch_one(&mut exporter)
    .await?;
    ensure!(locked, "another Account build is already running");
    let land = crate::land_authz::LAND_MAINNET;
    let age = age.map(|d| i64::try_from(d.as_secs())).transpose()?;
    let mut init = exporter.begin().await?;
    let gen_id: i64 = sqlx::query_scalar(
        "SELECT shop.account_listing_begin($1,$2,$3,$4,$5::bigint * interval '1 second')",
    )
    .bind(nft_index::DCL_REGISTRAR)
    .bind(land.land_registry)
    .bind(land.estate_registry)
    .bind(crate::rentals::index::RENTALS_MAINNET)
    .bind(age)
    .fetch_one(&mut *init)
    .await?;
    for net in ChainNet::ALL {
        for &(venue, _, digest) in trade_events::marketplaces(net) {
            sqlx::query("INSERT INTO shop.account_listing_venue VALUES($1,$2,$3,$4)")
                .bind(gen_id)
                .bind(net.chain_id())
                .bind(venue)
                .bind(digest)
                .execute(&mut *init)
                .await?;
        }
    }
    init.commit().await?;
    remove_retired_generations(pool).await?;
    let mut snapshot = exporter
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await?;
    sqlx::query("SET LOCAL idle_in_transaction_session_timeout=0")
        .execute(&mut *snapshot)
        .await?;
    let snapshot_id: String = sqlx::query_scalar("SELECT pg_export_snapshot()")
        .fetch_one(&mut *snapshot)
        .await?;
    ensure!(
        !snapshot_id.is_empty()
            && snapshot_id
                .bytes()
                .all(|c| c.is_ascii_hexdigit() || c == b'-'),
        "unexpected PostgreSQL snapshot identifier"
    );
    sqlx::query("DECLARE account_keys NO SCROLL CURSOR FOR
        SELECT k.network,k.contract_address,k.token_id::text FROM (VALUES('ethereum'),('matic')) n(net)
        CROSS JOIN LATERAL shop.account_listing_keys($1,n.net) k")
        .bind(gen_id).execute(&mut *snapshot).await?;
    loop {
        let keys: Vec<(String, String, String)> =
            sqlx::query_as("FETCH FORWARD 256 FROM account_keys")
                .fetch_all(&mut *snapshot)
                .await?;
        if keys.is_empty() {
            break;
        }
        let mut batch = pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ")
            .await?;
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "SET TRANSACTION SNAPSHOT '{snapshot_id}'"
        )))
        .execute(&mut *batch)
        .await?;
        sqlx::query("SELECT shop.account_listing_worktable()")
            .execute(&mut *batch)
            .await?;
        let mut nets = Vec::new();
        let mut addrs = Vec::new();
        let mut tokens = Vec::new();
        for (net, addr, tok) in keys {
            nets.push(net);
            addrs.push(addr);
            tokens.push(tok);
        }
        sqlx::query(
            "INSERT INTO pg_temp.account_listing_dirty_tokens
            SELECT n,a,t::numeric FROM unnest($1::text[],$2::text[],$3::text[]) k(n,a,t)",
        )
        .bind(&nets)
        .bind(addrs)
        .bind(tokens)
        .execute(&mut *batch)
        .await?;
        sqlx::query("SELECT shop.account_listing_apply_keys($1,true)")
            .bind(gen_id)
            .execute(&mut *batch)
            .await?;
        batch.commit().await?;
        sqlx::query("UPDATE shop.account_listing_generation SET copied_tokens=copied_tokens+$2 WHERE generation=$1")
            .bind(gen_id).bind(i64::try_from(nets.len())?).execute(pool).await?;
    }
    snapshot.commit().await?;
    let mut ranks = exporter.begin_with("BEGIN READ ONLY").await?;
    sqlx::query(
        "DECLARE account_ranks NO SCROLL CURSOR FOR
        SELECT DISTINCT seller,chain_id,source_kind,variant,shard FROM shop.account_listing_member
        WHERE generation=$1 ORDER BY 1,2,3,4,5",
    )
    .bind(gen_id)
    .execute(&mut *ranks)
    .await?;
    loop {
        let partitions: Vec<(String, i64, String, i16, i16)> =
            sqlx::query_as("FETCH FORWARD 128 FROM account_ranks")
                .fetch_all(&mut *ranks)
                .await?;
        if partitions.is_empty() {
            break;
        }
        for (seller, chain, kind, variant, shard) in partitions {
            sqlx::query("SELECT shop.account_listing_rank($1,$2,$3,$4,$5,$6)")
                .bind(gen_id)
                .bind(seller)
                .bind(chain)
                .bind(kind)
                .bind(variant)
                .bind(shard)
                .execute(pool)
                .await?;
        }
    }
    ranks.commit().await?;
    sqlx::query(
        "UPDATE shop.account_listing_generation SET baseline_complete=true WHERE generation=$1",
    )
    .bind(gen_id)
    .execute(pool)
    .await
    .context("finishing the staged Account baseline")?;
    Ok(gen_id)
}

/// Catch up in separate transactions so ordinary sources can commit between batches.
pub async fn activate(pool: &PgPool, generation: i64) -> Result<()> {
    while !sqlx::query_scalar::<_, bool>("SELECT shop.account_listing_activate($1)")
        .bind(generation)
        .fetch_one(pool)
        .await?
    {}
    Ok(())
}

#[derive(serde::Deserialize)]
pub(super) struct Key {
    pub chain_id: i64,
    pub source: String,
    pub contract: String,
    pub token_id: String,
    pub minted_at: i64,
    pub legacy_sold_at: Option<i64>,
}

pub(super) async fn page_keys(
    conn: &mut PgConnection,
    gen_id: i64,
    seller: &str,
    sources: super::nft_reads::Sources,
    custody: bool,
    instant: chrono::DateTime<chrono::Utc>,
) -> sqlx::Result<(Vec<Key>, i64)> {
    let ms =
        chrono::DateTime::from_timestamp_millis(instant.timestamp_millis()).unwrap_or_default();
    let [eth, polygon] = variants(conn, gen_id, ms.naive_utc()).await?;
    let (keys,total): (sqlx::types::Json<Vec<Key>>,i64) = sqlx::query_as(
        "WITH heads AS MATERIALIZED (
           SELECT s.chain,s.kind,h.members,h.first_keys
           FROM (VALUES (1::bigint,'collection',$3::smallint,$5::bool),
                        (137,'collection',$4::smallint,$5),(1,'name',($3::smallint & 1)::smallint,$6::bool),(1,'land',$7::smallint,$8::bool))
                        s(chain,kind,variant,enabled)
           CROSS JOIN generate_series(0,3) shard(id)
           CROSS JOIN LATERAL (SELECT h.members,h.first_keys FROM shop.account_listing_head h
             WHERE (h.generation,h.seller,h.chain_id,h.source_kind,h.variant,h.shard)=($1,$2,s.chain,s.kind,s.variant,shard.id)
             AND h.starts_at<=$9 ORDER BY h.starts_at DESC LIMIT 1) h WHERE s.enabled),
         page AS (SELECT h.chain,h.kind,k->>1 AS addr,(k->>2)::numeric AS token,(k->>0)::bigint AS minted,(k->>3)::bigint AS legacy_sold_at
             FROM heads h CROSS JOIN LATERAL jsonb_array_elements(h.first_keys) k
             ORDER BY minted DESC,addr,token,h.chain,h.kind COLLATE \"C\" LIMIT 24)
         SELECT coalesce(jsonb_agg(jsonb_build_array(chain,kind,addr,token::text,minted,legacy_sold_at)
                ORDER BY minted DESC,addr,token,chain,kind COLLATE \"C\"),'[]'),
                (SELECT least(coalesce(sum(members),0),100000)::bigint FROM heads) FROM page"
    ).bind(gen_id).bind(seller).bind(eth).bind(polygon).bind(sources.collections).bind(sources.names)
    .bind((eth & 2) | if custody {4} else {0}).bind(sources.land).bind(instant.naive_utc()).fetch_one(conn).await?;
    Ok((keys.0, total))
}

pub(super) async fn trade_orders(
    conn: &mut PgConnection,
    gen_id: i64,
    instant: NaiveDateTime,
    wanted: &[(String, String, String, String)],
) -> sqlx::Result<std::collections::HashMap<(String, String, String), super::orders::Order>> {
    use sqlx::Row as _;
    let [eth, polygon] = variants(conn, gen_id, instant).await?;
    let (mut nets, mut addrs, mut tokens, mut owners) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for (net, addr, tok, owner) in wanted {
        nets.push(net.as_str());
        addrs.push(addr.as_str());
        tokens.push(tok.as_str());
        owners.push(owner.as_str());
    }
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "WITH wanted AS (SELECT DISTINCT * FROM unnest($3::text[],$4::text[],$5::text[],$6::text[]) k(net,addr,tok,owner))
         SELECT DISTINCT ON(k.net,k.addr,k.tok) k.net,k.addr,k.tok,
          w.trade_id::text AS id,w.marketplace_address,k.addr AS nft_address,k.tok AS token_id,w.price::text AS price,
          w.signer AS owner,w.payee,(extract(epoch FROM w.created_at)*1000)::bigint AS created_at,
          (extract(epoch FROM w.expires_at)*1000)::bigint AS expires_at,upper(k.net) AS network,
          CASE k.net WHEN 'ethereum' THEN 1 ELSE 137 END::bigint AS chain_id,mod(k.tok::numeric,{shift}::numeric)::text AS issued_id
         FROM wanted k JOIN shop.account_listing_generation g ON g.generation=$1
         CROSS JOIN LATERAL (SELECT * FROM shop.account_listing_winner w WHERE
           (w.generation,w.network,w.contract_address,w.token_id,w.signer)=(g.generation,k.net,k.addr,k.tok::numeric,k.owner)
           AND w.starts_at<=$2 ORDER BY w.starts_at DESC LIMIT 1) w
         WHERE w.ends_at>$2 AND (CASE WHEN k.net='ethereum' THEN $7::smallint ELSE $8::smallint END
             & CASE WHEN k.net='ethereum' AND k.addr IN (g.land_registry,g.estate_registry) THEN 2 ELSE 1 END)<>0
         ORDER BY k.net,k.addr,k.tok,w.created_at DESC,w.trade_id::text,w.price,w.payee",
        shift=super::catalog::ITEM_ID_SHIFT
    ))).bind(gen_id).bind(instant).bind(nets).bind(addrs).bind(tokens).bind(owners).bind(eth).bind(polygon)
       .fetch_all(conn).await?;
    Ok(rows
        .iter()
        .map(|r| {
            (
                (r.get("net"), r.get("addr"), r.get("tok")),
                super::orders::trade_row_order(r),
            )
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::market::tests::support::OwnDb;

    #[tokio::test]
    async fn writer_token_references_match_the_guarded_numeric_lookup() {
        let Some(db) = OwnDb::create("account_token_text").await else {
            return;
        };
        let max_id = "9".repeat(78);
        let oversized = "9".repeat(79);
        let tokens = [
            "0", "00", "7", "007", "+7", "-7", "0x7", "7.0", "7.5", " 7", &max_id, &oversized,
        ];
        let mut tx = db.pool.begin().await.unwrap();
        sqlx::query("WITH tokens AS (SELECT unnest($1::text[]) AS token), trades AS (
              INSERT INTO shop.trades(id,network,chain_id,signature,hashed_signature,checks,signer,type,expires_at,effective_since)
              SELECT md5('trade/'||token)::uuid,'MATIC',137,'sig/'||token,'hash/'||token,'{}','seller',
                     'public_nft_order','2100-01-01','2000-01-01' FROM tokens RETURNING id
            ), assets AS (
              INSERT INTO shop.trade_assets(id,trade_id,direction,asset_type,contract_address,extra)
              SELECT md5('asset/'||token)::uuid,t.id,'sent',3,'collection','0x' FROM tokens
              JOIN trades t ON t.id=md5('trade/'||token)::uuid RETURNING id
            ) INSERT INTO shop.trade_assets_erc721(asset_id,token_id)
              SELECT a.id,token FROM tokens JOIN assets a ON a.id=md5('asset/'||token)::uuid")
            .bind(tokens.as_slice()).execute(&mut *tx).await.unwrap();
        for (lookup, expected) in [
            ("0", Some("0")),
            ("7.0", Some("7")),
            (&max_id, Some(max_id.as_str())),
            ("-7", None),
            ("7.5", None),
            (&oversized, None),
        ] {
            let numeric: Vec<String> = sqlx::query_scalar(
                "SELECT t.signature FROM shop.account_listing_trade_token k JOIN shop.trades t ON t.id=k.trade_id
                 WHERE (k.network,k.contract_address,k.token_id)=('matic','collection',$1::text::numeric) ORDER BY 1",
            ).bind(lookup).fetch_all(&mut *tx).await.unwrap();
            assert_eq!(
                numeric,
                expected
                    .map(|token| format!("sig/{token}"))
                    .into_iter()
                    .collect::<Vec<_>>(),
                "{lookup}"
            );
            sqlx::query("SELECT shop.account_listing_refresh_references(1,'matic','collection',$1::text::numeric)")
                .bind(lookup).execute(&mut *tx).await.unwrap();
            let recorded: Vec<String> = sqlx::query_scalar(
                "SELECT t.signature FROM shop.account_listing_reference r JOIN shop.trades t ON to_jsonb(t.id)=r.dependency
                 WHERE r.generation=1 AND r.kind='trade' AND r.token_id=$1::text::numeric ORDER BY 1",
            ).bind(lookup).fetch_all(&mut *tx).await.unwrap();
            assert_eq!(recorded, numeric, "{lookup}");
        }
        tx.rollback().await.unwrap();
        db.drop().await;
    }

    #[tokio::test]
    async fn an_exact_reader_keeps_late_hydration_across_the_first_publication() {
        let Some(db) = OwnDb::create("account_initial_reset").await else {
            return;
        };
        sqlx::query("INSERT INTO shop.land_data(token_address,token_id,name,updated_block,updated_log) VALUES ('parcel',1,'before',1,0)")
            .execute(&db.pool).await.unwrap();
        let mut reader = db.pool.begin().await.unwrap();
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *reader)
            .await
            .unwrap();
        assert!(matches!(
            mode(&mut reader, None).await.unwrap(),
            Mode::Exact(_)
        ));
        let reset = sqlx::query("TRUNCATE shop.land_data")
            .execute(&db.pool)
            .await
            .unwrap_err();
        assert_eq!(
            reset.as_database_error().unwrap().code().as_deref(),
            Some("55000")
        );
        let generation = build(&db.pool, None).await.unwrap();
        activate(&db.pool, generation).await.unwrap();
        sqlx::query("DELETE FROM shop.land_data")
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, String>("SELECT name FROM shop.land_data")
                .fetch_one(&mut *reader)
                .await
                .unwrap(),
            "before"
        );
        reader.commit().await.unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.land_data")
                .fetch_one(&db.pool)
                .await
                .unwrap(),
            0
        );
        db.drop().await;
    }

    #[tokio::test]
    async fn staged_and_late_source_commits_publish_without_losing_an_open_reader() {
        let Some(db) = OwnDb::create("account_publish").await else {
            return;
        };
        let pool = &db.pool;
        let registrar = nft_index::DCL_REGISTRAR;
        let seller = "0x00000000000000000000000000000000000000a1";
        sqlx::query(
            "INSERT INTO shop.nft(network,contract_address,token_id,owner,minted_block,
                minted_at,transferred_block,transferred_log,transferred_at)
            SELECT 'ethereum',$1,i,$2,1,1,1,0,1 FROM generate_series(1,3) i",
        )
        .bind(registrar)
        .bind(seller)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO shop.nft_order(network,contract_address,token_id,order_id,
                marketplace_address,status,seller,price,expires_at,created_at,updated_at,updated_block,updated_log)
            SELECT network,contract_address,token_id,token_id::text,$1,'open',owner,1,4102444800000,1,1,1,0
            FROM shop.nft").bind(registrar).execute(pool).await.unwrap();
        let generation = build(pool, None).await.unwrap();
        let close = "DELETE FROM shop.nft_order WHERE token_id=$1::integer";
        sqlx::query(close).bind(1).execute(pool).await.unwrap();

        // This older writer has already issued its DML before cutover.
        let mut writer = pool.begin().await.unwrap();
        sqlx::query(close)
            .bind(2)
            .execute(&mut *writer)
            .await
            .unwrap();
        sqlx::query("SELECT shop.account_listing_activate($1)")
            .bind(generation)
            .execute(pool)
            .await
            .unwrap();

        let mut reader = pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .await
            .unwrap();
        let sources = crate::market::nft_reads::Sources {
            names: true,
            collections: false,
            land: false,
        };
        let instant = chrono::Utc::now();
        let read = async |conn: &mut PgConnection| {
            page_keys(conn, generation, seller, sources, false, instant).await
        };
        // Establish the reader's snapshot before either late commit or reset.
        assert_eq!(read(&mut reader).await.unwrap().1, 2);
        writer.commit().await.unwrap();
        let mut fresh = pool.acquire().await.unwrap();
        assert_eq!(read(&mut fresh).await.unwrap().1, 1);
        let reset = sqlx::query("TRUNCATE shop.nft_last_sale")
            .execute(&mut *fresh)
            .await
            .unwrap_err();
        assert_eq!(
            reset.as_database_error().unwrap().code().as_deref(),
            Some("55000")
        );
        assert_eq!(read(&mut reader).await.unwrap().1, 2);
        reader.commit().await.unwrap();

        let mut rollback = pool.begin().await.unwrap();
        sqlx::query("SET CONSTRAINTS ALL IMMEDIATE")
            .execute(&mut *rollback)
            .await
            .unwrap();
        sqlx::query(close)
            .bind(3)
            .execute(&mut *rollback)
            .await
            .unwrap();
        assert_eq!(read(&mut rollback).await.unwrap().1, 0);
        rollback.rollback().await.unwrap();
        assert_eq!(read(&mut fresh).await.unwrap().1, 1);
        drop(fresh);
        db.drop().await;
    }
    #[tokio::test]
    async fn a_removed_item_reexpands_after_its_new_child_is_published() {
        let Some(db) = OwnDb::create("account_parent_move").await else {
            return;
        };
        let pool = &db.pool;
        let seller = "0x00000000000000000000000000000000000000a1";
        let contract = "0x00000000000000000000000000000000000000b1";
        sqlx::query("INSERT INTO shop.collections (network,contract_address,chain_id,name,creator,owner,
                urn,is_completed,is_approved,is_editable,created_at,updated_at,reviewed_at,mirrored_at)
            VALUES ('matic',$1,137,'collection',$2,$2,'test:collection',true,true,false,1,1,1,now())")
            .bind(contract).bind(seller).execute(pool).await.unwrap();
        sqlx::query(
            "INSERT INTO shop.items (network,contract_address,item_id,chain_id,item_type,urn,
                creator,rarity,total_supply,max_supply,available,price,name,category,
                search_is_collection_approved,created_at,updated_at,reviewed_at,mirrored_at)
            VALUES ('matic',$1,0,137,'wearable_v2','test:collection:0',$2,'rare',1,99,1,1,
                'hat','hat',true,1,1,1,now())",
        )
        .bind(contract)
        .bind(seller)
        .execute(pool)
        .await
        .unwrap();
        let generation = build(pool, None).await.unwrap();
        activate(pool, generation).await.unwrap();
        let mut parent = pool.begin().await.unwrap();
        sqlx::query("DELETE FROM shop.items WHERE contract_address=$1")
            .bind(contract)
            .execute(&mut *parent)
            .await
            .unwrap();

        let mut child = pool.begin().await.unwrap();
        sqlx::query(
            "INSERT INTO shop.nft(network,contract_address,token_id,owner,item_id,issued_id,
                minted_block,minted_at,transferred_block,transferred_log,transferred_at)
            VALUES ('matic',$1,1,$2,0,1,1,100,1,0,100)",
        )
        .bind(contract)
        .bind(seller)
        .execute(&mut *child)
        .await
        .unwrap();
        sqlx::query("INSERT INTO shop.nft_order(network,contract_address,token_id,order_id,marketplace_address,
                    status,seller,price,expires_at,created_at,updated_at,updated_block,updated_log)
            VALUES ('matic',$1,1,'order',$1,'open',$2,5,4102444800000,1,1,1,0)").bind(contract).bind(seller)
            .execute(&mut *child).await.unwrap();
        child.commit().await.unwrap();
        let sources = super::super::nft_reads::Sources {
            collections: true,
            ..Default::default()
        };
        let mut conn = pool.acquire().await.unwrap();
        let read = async |c: &mut PgConnection| {
            page_keys(c, generation, seller, sources, false, chrono::Utc::now())
                .await
                .unwrap()
                .1
        };
        assert_eq!(read(&mut conn).await, 1);

        // A stricter writer that saw the old version must abort as a unit.
        let mut stale = pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ")
            .await
            .unwrap();
        assert_eq!(read(&mut stale).await, 1);
        parent.commit().await.unwrap();
        assert_eq!(read(&mut conn).await, 0);
        sqlx::query("UPDATE shop.nft SET minted_at=200 WHERE contract_address=$1")
            .bind(contract)
            .execute(&mut *stale)
            .await
            .unwrap();
        let err = stale.commit().await.unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().code().as_deref(),
            Some("40001")
        );
        let minted: i64 =
            sqlx::query_scalar("SELECT minted_at FROM shop.nft WHERE contract_address=$1")
                .bind(contract)
                .fetch_one(&mut *conn)
                .await
                .unwrap();
        assert_eq!(minted, 100);
        drop(conn);
        db.drop().await;
    }
}
