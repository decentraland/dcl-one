use super::{Drained, drain, drain_all};
use crate::market::{
    catalog, chain_walk::ChainNet, listings, market_tests, owned_items, trade_events,
};
use chrono::{NaiveDateTime, Utc};
use sqlx::{PgConnection, PgPool};
use std::time::Duration;

// Complete expansion from catalog::unified_trades_cte_for_listing on main
// 69b7036e4cdee04bf610cf64dbc718bc5b7f8dc7, mainnet, both listing types.
// Keep the original predicate expansions independent of production helpers.
pub(super) const ORACLE: &str = include_str!("oracle.sql");
const CONTRACT: &str = "0x00000000000000000000000000000000000000c0";
const OWNER: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BUYER: &str = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// One statement, hence one snapshot for both sides. SELECT * and EXCEPT ALL
/// check every projected column and preserve repeated, indistinguishable legs.
async fn compare(pool: &PgPool, now: NaiveDateTime) -> i64 {
    compare_on(&mut pool.acquire().await.unwrap(), now).await
}

async fn compare_on(conn: &mut PgConnection, now: NaiveDateTime) -> i64 {
    let candidate = catalog::unified_trades_cte_for_listing("$1", "$2", None, None, None);
    let query = format!("WITH old_rows AS MATERIALIZED (WITH {ORACLE} SELECT * FROM unified_trades),
        new_rows AS MATERIALIZED (WITH {candidate} SELECT * FROM unified_trades),
        missing AS (TABLE old_rows EXCEPT ALL TABLE new_rows),
        extra AS (TABLE new_rows EXCEPT ALL TABLE old_rows)
        SELECT (SELECT count(*) FROM old_rows), (SELECT count(*) FROM missing), (SELECT count(*) FROM extra),
               (SELECT to_jsonb(m) FROM missing m LIMIT 1), (SELECT to_jsonb(e) FROM extra e LIMIT 1)");
    let (rows, missing, extra, m, e): (
        i64,
        i64,
        i64,
        Option<serde_json::Value>,
        Option<serde_json::Value>,
    ) = sqlx::query_as(sqlx::AssertSqlSafe(query))
        .bind(now)
        .bind(None::<NaiveDateTime>)
        .fetch_one(conn)
        .await
        .unwrap();
    assert_eq!(
        (missing, extra),
        (0, 0),
        "first missing {m:?}, first extra {e:?}, clock {now}"
    );
    rows
}

async fn seed_on(net: ChainNet) -> Option<PgPool> {
    let pool = crate::db::scratch::isolated_pool(8).await?;
    trade_events::tests::publish_cursors(&pool).await;
    owned_items::test_support::publish(&pool, &ChainNet::ALL, false, Duration::ZERO).await;
    market_tests::backed_resale(&pool, net.db_name(), net.chain_id(), CONTRACT, "1").await;
    assert_eq!(compare(&pool, Utc::now().naive_utc()).await, 1);
    Some(pool)
}
async fn seed() -> Option<PgPool> {
    seed_on(ChainNet::Matic).await
}
async fn count(pool: &PgPool, expected: i64) {
    assert_eq!(compare(pool, Utc::now().naive_utc()).await, expected);
}
async fn owner(conn: &mut PgConnection, wallet: &str) {
    sqlx::query(
        "UPDATE shop.nft SET owner=$1 WHERE network='matic' AND contract_address=$2 AND token_id=1",
    )
    .bind(wallet)
    .bind(CONTRACT)
    .execute(conn)
    .await
    .unwrap();
}

/// An open resale of `token` of `contract` on `net` by [`OWNER`]: its trade id.
async fn resale(conn: &mut PgConnection, net: ChainNet, contract: &str, token: &str) -> uuid::Uuid {
    sqlx::query_scalar(
        "WITH t AS (INSERT INTO shop.trades (network, chain_id, signature, hashed_signature, checks, signer, type, \
                                             contract, expires_at, effective_since, created_at) \
                    SELECT upper($1), $2, s, s || '-h', '{\"uses\": 1}', $3, 'public_nft_order', $4, \
                           timezone('UTC', now()) + interval '30 days', timezone('UTC', now()) - interval '1 day', \
                           timezone('UTC', now()) \
                    FROM CAST(gen_random_uuid() AS text) s RETURNING id, hashed_signature), \
              verdict AS (INSERT INTO shop.trade_chain_state (trade_id, network, status, folded_block, digest) \
                          SELECT id, $1, 'open', 0, hashed_signature FROM t), \
              sent AS (INSERT INTO shop.trade_assets (trade_id, direction, asset_type, contract_address) \
                       SELECT id, 'sent', 3, $5 FROM t RETURNING id), \
              token AS (INSERT INTO shop.trade_assets_erc721 (asset_id, token_id) SELECT id, $6 FROM sent), \
              recv AS (INSERT INTO shop.trade_assets (trade_id, direction, asset_type, contract_address) \
                       SELECT id, 'received', 2, $7 FROM t RETURNING id), \
              price AS (INSERT INTO shop.trade_assets_erc20 (asset_id, amount) SELECT id, 5 FROM recv) \
         SELECT id FROM t",
    )
    .bind(net.db_name())
    .bind(net.chain_id())
    .bind(OWNER)
    .bind(listings::offchain_marketplace_v3(net.chain_id()).unwrap().address)
    .bind(contract)
    .bind(token)
    .bind(listings::mana_token(net.chain_id()).unwrap())
    .fetch_one(conn)
    .await
    .unwrap()
}

/// [`OWNER`] holds `token` of `contract` on `net`.
async fn hold(conn: &mut PgConnection, net: ChainNet, contract: &str, token: &str) {
    sqlx::query(
        "INSERT INTO shop.nft (network, contract_address, token_id, owner, minted_block, minted_at, \
             transferred_block, transferred_log, transferred_at) \
         VALUES ($1, $2, $3::text::numeric, $4, 1, 1, 1, 0, 1)",
    )
    .bind(net.db_name())
    .bind(contract)
    .bind(token)
    .bind(OWNER)
    .execute(conn)
    .await
    .unwrap();
}

/// Both networks' legs, drained of what they owe, are those of a rebuild.
async fn as_rebuilt(pool: &PgPool, label: &str) {
    let legs = "SELECT l::text FROM shop.trade_listing_legs l ORDER BY 1";
    drain_all(pool).await.unwrap();
    let kept: Vec<String> = sqlx::query_scalar(legs).fetch_all(pool).await.unwrap();
    sqlx::raw_sql(
        "UPDATE shop.trade_listing_state SET built_at = built_at - interval '10 minutes';
         INSERT INTO shop.trade_listing_dirty (network, kind) VALUES ('ethereum', 'rebuild'), ('matic', 'rebuild')",
    )
    .execute(pool)
    .await
    .unwrap();
    for net in ChainNet::ALL {
        let outcome = drain(pool, net).await.unwrap();
        assert!(matches!(outcome, Drained::Rebuilt { .. }), "{outcome:?}");
    }
    let rebuilt: Vec<String> = sqlx::query_scalar(legs).fetch_all(pool).await.unwrap();
    assert_eq!(kept, rebuilt, "{label}");
}

/// Wait for a PostgreSQL lock edge on the indicated production statement.
/// A timeout fails the test and never authorizes the next transaction.
async fn blocked(pool: &PgPool, blocker: i32, prefix: &str) {
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let yes: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
                AND $1 = ANY(pg_blocking_pids(pid)) AND starts_with(query,$2))",
            )
            .bind(blocker)
            .bind(prefix)
            .fetch_one(pool)
            .await
            .unwrap();
            if yes {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the production drain did not reach its barrier");
}
async fn rebuild_marker(conn: &mut PgConnection) {
    // A bulk source statement emits one rebuild marker instead of per-key
    // entries. Replace this small fixture's own entries with that same batch.
    sqlx::query("DELETE FROM shop.trade_listing_dirty WHERE network='matic'")
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::query("INSERT INTO shop.trade_listing_dirty(network,kind) VALUES ('matic','rebuild')")
        .execute(conn)
        .await
        .unwrap();
}
#[tokio::test]
async fn a_marker_committed_on_either_side_of_consumption_is_never_lost() {
    for before_delete in [true, false] {
        let Some(pool) = seed().await else { return };
        drain_all(&pool).await.unwrap();
        // The first build is older than the rebuild interval, so a marker
        // owed now rebuilds rather than being deferred.
        sqlx::query(
            "UPDATE shop.trade_listing_state SET built_at = built_at - interval '10 minutes'",
        )
        .execute(&pool)
        .await
        .unwrap();
        // An ordinary entry starts an incremental pass even in the control.
        sqlx::query(
            "INSERT INTO shop.trade_listing_dirty(network,kind,trade_id)
            SELECT 'matic','trade',id FROM shop.trades",
        )
        .execute(&pool)
        .await
        .unwrap();
        let mut gate = pool.begin().await.unwrap();
        let pid = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *gate)
            .await
            .unwrap();
        let (lock, query) = if before_delete {
            (
                "LOCK shop.trade_listing_dirty IN SHARE MODE",
                // The drain consumes in one statement led by its batch CTE.
                "WITH gone AS",
            )
        } else {
            (
                "LOCK shop.trade_listing_legs IN SHARE MODE",
                "DELETE FROM shop.trade_listing_legs",
            )
        };
        sqlx::query(lock).execute(&mut *gate).await.unwrap();
        let worker = pool.clone();
        let task = tokio::spawn(async move { drain(&worker, ChainNet::Matic).await });
        blocked(&pool, pid, query).await;
        owner(&mut gate, BUYER).await;
        if before_delete {
            rebuild_marker(&mut gate).await;
        } else {
            // The prior entry is locked by the drain. Append our marker
            // without touching its already consumed batch.
            sqlx::query(
                "INSERT INTO shop.trade_listing_dirty(network,kind) VALUES ('matic','rebuild')",
            )
            .execute(&mut *gate)
            .await
            .unwrap();
        }
        count(&pool, 1).await;
        gate.commit().await.unwrap();
        let outcome = task.await.unwrap().unwrap();
        if before_delete {
            assert!(matches!(outcome, Drained::Rebuilt { .. }), "{outcome:?}");
        } else {
            assert!(matches!(outcome, Drained::Trades { .. }), "{outcome:?}");
            let owed:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM shop.trade_listing_dirty WHERE network='matic' AND kind='rebuild')").fetch_one(&pool).await.unwrap();
            assert!(owed);
            count(&pool, 0).await;
            assert!(matches!(
                drain(&pool, ChainNet::Matic).await.unwrap(),
                Drained::Rebuilt { .. }
            ));
        }
        count(&pool, 0).await;
    }
}

#[tokio::test]
async fn a_transfer_committed_during_backfill_survives_publication() {
    let Some(pool) = seed().await else { return };
    let mut gate = pool.begin().await.unwrap();
    sqlx::query("LOCK shop.trade_listing_legs IN SHARE MODE")
        .execute(&mut *gate)
        .await
        .unwrap();
    let pid = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate)
        .await
        .unwrap();
    let worker = pool.clone();
    let task = tokio::spawn(async move { drain(&worker, ChainNet::Matic).await });
    blocked(&pool, pid, "DELETE FROM shop.trade_listing_legs").await;
    let mut writer = pool.begin().await.unwrap();
    owner(&mut writer, BUYER).await;
    count(&pool, 1).await;
    writer.commit().await.unwrap();
    count(&pool, 0).await;
    gate.commit().await.unwrap();
    assert!(matches!(
        task.await.unwrap().unwrap(),
        Drained::Rebuilt { .. }
    ));
    count(&pool, 0).await;
    drain_all(&pool).await.unwrap();
    let mut writer = pool.begin().await.unwrap();
    owner(&mut writer, OWNER).await;
    writer.rollback().await.unwrap();
    count(&pool, 0).await;
    let mut writer = pool.begin().await.unwrap();
    owner(&mut writer, OWNER).await;
    writer.commit().await.unwrap();
    count(&pool, 1).await;
    drain_all(&pool).await.unwrap();
    count(&pool, 1).await;
}

#[tokio::test]
async fn two_payments_and_identical_legs_retain_their_multiplicity() {
    let Some(pool) = seed().await else { return };
    for (direction, amount, expected) in [
        ("received", "17", 2),
        ("received", "17", 3),
        ("sent", "1", 0),
    ] {
        let mut tx = pool.begin().await.unwrap();
        let new_id:uuid::Uuid=sqlx::query_scalar("INSERT INTO shop.trade_assets(trade_id,direction,asset_type,contract_address,beneficiary,extra)
            SELECT trade_id,direction,asset_type,contract_address,beneficiary,extra FROM shop.trade_assets
            WHERE direction::text=$1 ORDER BY created_at,id LIMIT 1 RETURNING id").bind(direction).fetch_one(&mut *tx).await.unwrap();
        if direction == "received" {
            sqlx::query(
                "INSERT INTO shop.trade_assets_erc20(asset_id,amount) VALUES($1,$2::text::numeric)",
            )
            .bind(new_id)
            .bind(amount)
            .execute(&mut *tx)
            .await
            .unwrap();
        } else {
            sqlx::query("INSERT INTO shop.trade_assets_erc721(asset_id,token_id) VALUES($1,$2)")
                .bind(new_id)
                .bind(amount)
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        tx.commit().await.unwrap();
        count(&pool, expected).await;
        drain_all(&pool).await.unwrap();
        count(&pool, expected).await;
    }
    // NFT orders require exactly one sent NFT; item orders can have two sent
    // legs with identical projections. Both physical pairs must survive.
    market_tests::seed_item_row(&pool, CONTRACT, "3", OWNER).await;
    let id = market_tests::item_listing(&pool, "matic", 137, CONTRACT, "3", "30").await;
    let mut tx = pool.begin().await.unwrap();
    let asset:uuid::Uuid=sqlx::query_scalar("INSERT INTO shop.trade_assets(trade_id,direction,asset_type,contract_address,beneficiary,extra)
        SELECT trade_id,direction,asset_type,contract_address,beneficiary,extra FROM shop.trade_assets WHERE trade_id=$1::text::uuid AND direction='sent' RETURNING id")
        .bind(id).fetch_one(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO shop.trade_assets_item(asset_id,item_id) VALUES($1,'3')")
        .bind(asset)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    count(&pool, 2).await;
    drain_all(&pool).await.unwrap();
    count(&pool, 2).await;
}

#[tokio::test]
async fn source_commit_publication_and_same_height_replacement() {
    let Some(pool) = seed().await else { return };
    drain_all(&pool).await.unwrap();
    let mut source = pool.begin().await.unwrap();
    owner(&mut source, BUYER).await;
    source.commit().await.unwrap();
    count(&pool, 0).await;
    drain_all(&pool).await.unwrap();
    // A transfer back to the signer was walked but has not been published.
    let mut source = pool.begin().await.unwrap();
    sqlx::query(
        "UPDATE shop.chain_cursor SET last_block=101 WHERE network='matic' AND indexer='nft'",
    )
    .execute(&mut *source)
    .await
    .unwrap();
    sqlx::query("UPDATE shop.nft SET owner=$1,transferred_block=101 WHERE network='matic' AND contract_address=$2")
        .bind(OWNER).bind(CONTRACT).execute(&mut *source).await.unwrap();
    count(&pool, 0).await;
    source.commit().await.unwrap();
    count(&pool, 0).await;
    drain_all(&pool).await.unwrap();
    count(&pool, 0).await;
    sqlx::query("UPDATE shop.chain_cursor SET folded_block=101,fold_through=101 WHERE network='matic' AND indexer='nft'")
        .execute(&pool).await.unwrap();
    count(&pool, 1).await;
    let mut replace = pool.begin().await.unwrap();
    owner(&mut replace, BUYER).await;
    count(&pool, 1).await;
    replace.commit().await.unwrap();
    count(&pool, 0).await;
    drain_all(&pool).await.unwrap();
    count(&pool, 0).await;
    let mut replace = pool.begin().await.unwrap();
    owner(&mut replace, OWNER).await;
    replace.commit().await.unwrap();
    count(&pool, 1).await;
}

#[tokio::test]
async fn a_trade_insert_and_its_nft_insert_can_commit_in_either_order() {
    for trade_first in [true, false] {
        let Some(pool) = seed().await else { return };
        // Save one complete writer-shaped trade and its token on the two
        // sessions that will reinsert them. The real FK cascades remove it.
        let mut trade = pool.acquire().await.unwrap();
        let mut nft = pool.acquire().await.unwrap();
        let tables = [
            "trades",
            "trade_assets",
            "trade_assets_erc721",
            "trade_assets_erc20",
            "trade_chain_state",
        ];
        for table in tables {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "CREATE TEMP TABLE saved_{table} AS TABLE shop.{table}"
            )))
            .execute(&mut *trade)
            .await
            .unwrap();
        }
        sqlx::query("CREATE TEMP TABLE saved_nft AS TABLE shop.nft")
            .execute(&mut *nft)
            .await
            .unwrap();
        sqlx::raw_sql("DELETE FROM shop.trades; DELETE FROM shop.nft")
            .execute(&pool)
            .await
            .unwrap();
        drain_all(&pool).await.unwrap();
        count(&pool, 0).await;
        use sqlx::Connection;
        let mut t = trade.begin().await.unwrap();
        let mut n = nft.begin().await.unwrap();
        for table in tables {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "INSERT INTO shop.{table} SELECT * FROM saved_{table}"
            )))
            .execute(&mut *t)
            .await
            .unwrap();
        }
        sqlx::query("INSERT INTO shop.nft SELECT * FROM saved_nft")
            .execute(&mut *n)
            .await
            .unwrap();
        count(&pool, 0).await;
        let (first, second) = if trade_first { (t, n) } else { (n, t) };
        first.commit().await.unwrap();
        count(&pool, 0).await;
        drain_all(&pool).await.unwrap();
        count(&pool, 0).await;
        second.commit().await.unwrap();
        count(&pool, 1).await;
        drain_all(&pool).await.unwrap();
        count(&pool, 1).await;
    }
}

#[tokio::test]
async fn a_child_payment_commit_after_both_network_drains_updates_the_new_network() {
    let Some(pool) = seed_on(ChainNet::Ethereum).await else {
        return;
    };
    sqlx::query("INSERT INTO shop.nft(network,contract_address,token_id,owner,minted_block,minted_at,transferred_block,transferred_log,transferred_at)
        VALUES ('matic',$1,1,$2,1,1,1,0,1)").bind(CONTRACT).bind(OWNER).execute(&pool).await.unwrap();
    drain_all(&pool).await.unwrap();
    let mut child = pool.begin().await.unwrap();
    sqlx::query("UPDATE shop.trade_assets_erc20 SET amount=20")
        .execute(&mut *child)
        .await
        .unwrap();
    let mut parent = pool.begin().await.unwrap();
    sqlx::query("UPDATE shop.trades SET network='MATIC',chain_id=137,contract=$1")
        .bind(
            crate::market::listings::offchain_marketplace_v3(137)
                .unwrap()
                .address,
        )
        .execute(&mut *parent)
        .await
        .unwrap();
    sqlx::query("UPDATE shop.trade_chain_state SET network='matic'")
        .execute(&mut *parent)
        .await
        .unwrap();
    parent.commit().await.unwrap();
    count(&pool, 1).await;
    drain_all(&pool).await.unwrap();
    count(&pool, 1).await;
    let copied: String = sqlx::query_scalar(
        "SELECT amount_received::text FROM shop.trade_listing_legs WHERE network_key='matic'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_ne!(copied, "20");
    child.commit().await.unwrap();
    count(&pool, 1).await;
    drain_all(&pool).await.unwrap();
    let copied: String = sqlx::query_scalar(
        "SELECT amount_received::text FROM shop.trade_listing_legs WHERE network_key='matic'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(copied, "20");
    count(&pool, 1).await;
}

#[tokio::test]
async fn randomized_commits_and_rollbacks_match_the_frozen_query() {
    for seed_value in [7u64, 10_007, 57_043] {
        let Some(pool) = seed().await else { return };
        let now = Utc::now().naive_utc();
        let mut state = seed_value;
        let mut seen = [false; 6];
        let mut visible = false;
        let mut excluded = false;
        for step in 0..64 {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            let choice = ((state >> 32) % 6) as usize;
            seen[choice] = true;
            let mut tx = pool.begin().await.unwrap();
            match choice {
                0 => owner(&mut tx, OWNER).await,
                1 => owner(&mut tx, BUYER).await,
                2 => {
                    sqlx::query("UPDATE shop.trade_assets_erc20 SET amount=$1")
                        .bind(i64::from(step + 1))
                        .execute(&mut *tx)
                        .await
                        .unwrap();
                }
                3 => {
                    sqlx::query("UPDATE shop.trade_chain_state SET status=CASE status WHEN 'open' THEN 'cancelled' ELSE 'open' END")
                    .execute(&mut *tx).await.unwrap();
                }
                4 => {
                    sqlx::query("UPDATE shop.trades SET effective_since=$1::timestamp + CASE WHEN effective_since>$1 THEN interval '-1 minute' ELSE interval '1 minute' END")
                    .bind(now).execute(&mut *tx).await.unwrap();
                }
                _ => {
                    sqlx::query("UPDATE shop.chain_cursor SET folded_at=$1::timestamp - CASE WHEN folded_at<$1::timestamp-interval '30 minutes' THEN interval '0 minutes' ELSE interval '1 hour' END WHERE indexer='trade_events' AND network='matic'")
                    .bind(now).execute(&mut *tx).await.unwrap();
                }
            }
            if (state >> 48) % 7 == 0 {
                tx.rollback().await.unwrap();
            } else {
                tx.commit().await.unwrap();
            }
            let n = compare(&pool, now).await;
            visible |= n > 0;
            excluded |= n == 0;
            if (state >> 40) % 3 == 0 {
                for net in ChainNet::ALL {
                    drain(&pool, net).await.unwrap();
                    assert_eq!(
                        compare(&pool, now).await,
                        n,
                        "seed {seed_value} step {step} {net:?}"
                    );
                }
            }
        }
        assert!(
            seen.iter().all(|v| *v) && visible && excluded,
            "seed {seed_value}"
        );
    }
}

/// `shop.nft` never decides which legs are projected, whatever it holds: a
/// leg only copies its token's row. `owed_trades_sql` relies on this, so it
/// looks up an owed token among the legs alone.
#[tokio::test]
async fn token_rows_never_decide_which_legs_are_projected() {
    let Some(pool) = seed().await else { return };
    let mut conn = pool.acquire().await.unwrap();
    let land = crate::land_authz::LAND_MAINNET.land_registry;
    for (net, contract) in [
        (ChainNet::Matic, CONTRACT),
        (ChainNet::Ethereum, CONTRACT),
        (ChainNet::Ethereum, land),
    ] {
        for token in ["2", "3"] {
            resale(&mut conn, net, contract, token).await;
            hold(&mut conn, net, contract, token).await;
        }
    }
    let keys = format!(
        "SELECT l.trade_id::text, l.sent_id::text, l.received_id::text FROM ({}) l(trade_id, sent_id, received_id) ORDER BY 1, 2, 3",
        catalog::listing_legs_select_sql("TRUE")
    );
    let mut projected = Vec::new();
    for write in [
        "SELECT 1",
        "UPDATE shop.nft SET transferred_block = 9000000000",
        "UPDATE shop.nft SET owner = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'",
        "UPDATE shop.nft SET owner = NULL",
        "DELETE FROM shop.nft",
    ] {
        sqlx::query(write).execute(&mut *conn).await.unwrap();
        let rows: Vec<(String, String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(keys.clone()))
            .fetch_all(&mut *conn)
            .await
            .unwrap();
        assert_eq!(rows.len(), 7, "{write}");
        projected.push(rows);
    }
    assert!(projected.iter().all(|rows| *rows == projected[0]));
}

/// Owed tokens are looked up among the legs, not among every trade's
/// assets: collections share token ids, so an id alone names many of them.
#[tokio::test]
async fn owed_tokens_read_no_token_details() {
    let Some(pool) = seed().await else { return };
    drain_all(&pool).await.unwrap();
    // Token 1 of 200 contracts, one of which has it on sale.
    sqlx::query(
        "INSERT INTO shop.trade_listing_dirty (network, kind, contract_address, token_id) \
         SELECT 'matic', 'nft', '0x' || lpad(to_hex(g), 40, '0'), 1 FROM generate_series(1, 200) g",
    )
    .execute(&pool)
    .await
    .unwrap();
    let mut tx = pool.begin().await.unwrap();
    let scans = "SELECT (seq_scan + coalesce(idx_scan, 0))::int8 FROM pg_stat_xact_user_tables \
                 WHERE relid = 'shop.trade_assets_erc721'::regclass";
    let before: i64 = sqlx::query_scalar(scans).fetch_one(&mut *tx).await.unwrap();
    let named: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "WITH {} SELECT d.network FROM trade_listing_dirty_ids d",
        super::gate_ctes_sql()
    )))
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    assert_eq!(named, ["matic"]);
    let after: i64 = sqlx::query_scalar(scans).fetch_one(&mut *tx).await.unwrap();
    assert_eq!(after - before, 0);
}

/// A trade inserted for a consumed token, a trade moved to one, and a token
/// written again, each committed between two statements of a drain: the reads
/// match the frozen query, and the next drain leaves the legs of a rebuild.
#[tokio::test]
async fn commits_between_a_drains_statements_reach_the_next_drain() {
    let Some(pool) = seed().await else { return };
    let mut conn = pool.acquire().await.unwrap();
    hold(&mut conn, ChainNet::Matic, CONTRACT, "2").await;
    drain_all(&pool).await.unwrap();
    for (lock, statement) in [
        (
            "LOCK shop.trade_listing_legs IN ACCESS EXCLUSIVE MODE",
            "WITH owed AS",
        ),
        (
            "LOCK shop.trade_listing_legs IN SHARE MODE",
            "DELETE FROM shop.trade_listing_legs",
        ),
        (
            "LOCK shop.trades IN ACCESS EXCLUSIVE MODE",
            "INSERT INTO shop.trade_listing_legs",
        ),
    ] {
        for write in ["insert", "move", "token"] {
            // Both tokens are owed, so the drain consumes them.
            sqlx::query("UPDATE shop.nft SET transferred_block = transferred_block + 1")
                .execute(&mut *conn)
                .await
                .unwrap();
            let mut gate = pool.begin().await.unwrap();
            let pid = sqlx::query_scalar("SELECT pg_backend_pid()")
                .fetch_one(&mut *gate)
                .await
                .unwrap();
            sqlx::query(lock).execute(&mut *gate).await.unwrap();
            let worker = pool.clone();
            let task = tokio::spawn(async move { drain(&worker, ChainNet::Matic).await });
            blocked(&pool, pid, statement).await;
            match write {
                "insert" => {
                    resale(&mut gate, ChainNet::Matic, CONTRACT, "2").await;
                }
                "move" => {
                    sqlx::query("UPDATE shop.trade_assets_erc721 SET token_id = CASE token_id WHEN '1' THEN '2' ELSE '1' END")
                        .execute(&mut *gate)
                        .await
                        .unwrap();
                }
                _ => {
                    sqlx::query("UPDATE shop.nft SET owner = CASE owner WHEN $1 THEN $2 ELSE $1 END WHERE token_id = 2")
                        .bind(OWNER)
                        .bind(BUYER)
                        .execute(&mut *gate)
                        .await
                        .unwrap();
                }
            }
            gate.commit().await.unwrap();
            let outcome = task.await.unwrap().unwrap();
            let label = format!("{statement}, {write}");
            assert!(
                matches!(outcome, Drained::Trades { .. }),
                "{label}: {outcome:?}"
            );
            compare(&pool, Utc::now().naive_utc()).await;
            as_rebuilt(&pool, &label).await;
            compare(&pool, Utc::now().naive_utc()).await;
        }
    }
}

/// Random writes to tokens and trades on both networks, over ids that two
/// collections share, one of 78 digits, and trades that have no leg (an id
/// with leading zeros or no number, a second sent asset): the reads match the
/// frozen query before and after each drain, and the legs those of a rebuild.
#[tokio::test]
async fn random_token_and_trade_writes_match_the_frozen_query() {
    const OTHER: &str = "0x00000000000000000000000000000000000000c1";
    let long = "9".repeat(78);
    let tokens = ["1", "2", "007", "7", long.as_str(), "x"];
    // Trade ids are random, so one seed alone may owe no token whose trade has no leg.
    let (mut listed, mut legless) = (0, 0);
    for seed_value in [11u64, 4_099, 90_001] {
        let Some(pool) = seed().await else { return };
        let mut conn = pool.acquire().await.unwrap();
        for net in ChainNet::ALL {
            for contract in [CONTRACT, OTHER] {
                for token in tokens {
                    resale(&mut conn, net, contract, token).await;
                }
                for token in ["2", "7", long.as_str()] {
                    hold(&mut conn, net, contract, token).await;
                }
            }
        }
        drain_all(&pool).await.unwrap();
        let mut state = seed_value;
        let mut pick = |n: usize| {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            usize::try_from((state >> 33) % u64::try_from(n).unwrap()).unwrap()
        };
        for step in 0..60 {
            let net = ChainNet::ALL[pick(2)];
            let contract = [CONTRACT, OTHER][pick(2)];
            let token = tokens[pick(tokens.len())];
            let some_trades = format!("abs(hashtextextended(id::text, {})) % 7 = 0", pick(1 << 20));
            let write = match pick(9) {
                0 | 1 => format!(
                    "UPDATE shop.nft SET owner = CASE owner WHEN '{OWNER}' THEN '{BUYER}' ELSE '{OWNER}' END \
                     WHERE network = '{}' AND token_id IN (1, 7)",
                    net.db_name()
                ),
                2 => format!(
                    "DELETE FROM shop.nft WHERE contract_address = '{contract}' AND token_id IN (2, 7)"
                ),
                3 => format!(
                    "INSERT INTO shop.nft (network, contract_address, token_id, owner, minted_block, minted_at, \
                         transferred_block, transferred_log, transferred_at) \
                     SELECT '{}', '{contract}', t, '{OWNER}', 1, 1, 1, 0, 1 FROM unnest(ARRAY[1, 2, 7]) t ON CONFLICT DO NOTHING",
                    net.db_name()
                ),
                4 => format!(
                    "UPDATE shop.trade_assets_erc721 SET token_id = '{token}' WHERE asset_id IN (SELECT id FROM shop.trade_assets WHERE {some_trades})"
                ),
                5 => format!(
                    "UPDATE shop.trade_assets SET contract_address = '{contract}' WHERE direction = 'sent' AND {some_trades}"
                ),
                6 => format!(
                    "UPDATE shop.trades SET network = upper('{}'), chain_id = {} WHERE {some_trades}",
                    net.db_name(),
                    net.chain_id()
                ),
                // A second sent asset: the trade has no leg while it lasts.
                7 => format!(
                    "WITH gone AS (DELETE FROM shop.trade_assets WHERE extra = 'second' RETURNING id) \
                     INSERT INTO shop.trade_assets (trade_id, direction, asset_type, contract_address, extra) \
                     SELECT id, 'sent', 3, '{contract}', 'second' FROM shop.trades WHERE {some_trades} AND (SELECT count(*) FROM gone) >= 0"
                ),
                _ => format!("DELETE FROM shop.trades WHERE {some_trades}"),
            };
            let label = format!("seed {seed_value} step {step}: {write}");
            sqlx::query(sqlx::AssertSqlSafe(write))
                .execute(&mut *conn)
                .await
                .expect(&label);
            if pick(4) == 0 {
                resale(&mut conn, net, contract, token).await;
            }
            let now = Utc::now().naive_utc();
            listed += compare(&pool, now).await;
            for net in ChainNet::ALL {
                if pick(3) == 0 {
                    drain(&pool, net).await.unwrap();
                    compare(&pool, now).await;
                }
            }
            legless += sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM shop.trade_listing_dirty d WHERE d.kind = 'nft' AND EXISTS ( \
                     SELECT FROM shop.trade_assets a JOIN shop.trade_assets_erc721 e ON e.asset_id = a.id \
                     WHERE a.direction = 'sent' AND a.contract_address = d.contract_address AND e.token_id = d.token_id::text \
                       AND NOT EXISTS (SELECT FROM shop.trade_listing_legs l WHERE l.trade_id = a.trade_id))",
            )
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            if pick(6) == 0 {
                as_rebuilt(&pool, &label).await;
            }
        }
        as_rebuilt(&pool, "the end").await;
    }
    assert!(listed > 0 && legless > 0, "{listed}, {legless}");
}

#[tokio::test]
#[ignore = "benchmark clone with the listing schema installed"]
async fn build_and_compare_catalogue_fixture() {
    assert!(super::reads_enabled());
    let url = std::env::var("CATALOGUE_FIXTURE_URL").unwrap();
    let pool = PgPool::connect(&url).await.unwrap();
    let db: String = sqlx::query_scalar("SELECT current_database()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(db, std::env::var("CATALOGUE_SCRATCH_DATABASE").unwrap());
    assert!(
        db.starts_with("listing_verification"),
        "expected a private verification clone"
    );
    let clock = chrono::DateTime::from_timestamp_millis(1_795_795_200_000)
        .unwrap()
        .naive_utc();
    let prior = compare(&pool, clock).await;
    assert!(prior > 0);
    drain_all(&pool).await.unwrap();
    assert_eq!(compare(&pool, clock).await, prior);
    let stale = compare(&pool, clock + chrono::Duration::minutes(31)).await;
    let legs: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.trade_listing_legs")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(legs > 0);
    // Overlay one repeated payment and one different payment on an existing
    // visible fixture trade. Roll back so the route benchmark uses the dump.
    let mut tx = pool.begin().await.unwrap();
    let choose_payment = format!(
        "WITH {ORACLE} SELECT a.id FROM unified_trades u
        JOIN shop.trade_assets a ON a.trade_id=u.id AND a.direction='received'
        JOIN shop.trade_assets_erc20 e ON e.asset_id=a.id
        WHERE u.type='public_nft_order' ORDER BY u.id,a.id LIMIT 1"
    );
    let payment: uuid::Uuid = sqlx::query_scalar(sqlx::AssertSqlSafe(choose_payment))
        .bind(clock)
        .bind(None::<NaiveDateTime>)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    for increment in [0_i32, 1] {
        sqlx::query("WITH new_asset AS (
            INSERT INTO shop.trade_assets(trade_id,direction,asset_type,contract_address,beneficiary,extra)
            SELECT trade_id,direction,asset_type,contract_address,beneficiary,extra FROM shop.trade_assets WHERE id=$1
            RETURNING id)
            INSERT INTO shop.trade_assets_erc20(asset_id,amount)
            SELECT n.id,e.amount+$2 FROM new_asset n, shop.trade_assets_erc20 e WHERE e.asset_id=$1")
            .bind(payment).bind(increment).execute(&mut *tx).await.unwrap();
    }
    assert_eq!(compare_on(&mut tx, clock).await, prior + 2);
    tx.rollback().await.unwrap();
    println!("reference_rows={prior} later_rows={stale} physical_legs={legs}");
}

#[tokio::test]
async fn expiry_activation_and_publication_age_follow_the_read_clock_without_a_write() {
    let Some(pool) = seed().await else { return };
    market_tests::backed_resale(&pool, "matic", 137, CONTRACT, "2").await;
    // Source timestamps have millisecond precision. Use an exact second at the boundary.
    let now = chrono::DateTime::from_timestamp(Utc::now().timestamp(), 0)
        .unwrap()
        .naive_utc();
    sqlx::query("UPDATE shop.trades t SET expires_at=$1::timestamp+interval '1 minute' FROM shop.trade_assets a JOIN shop.trade_assets_erc721 e ON e.asset_id=a.id WHERE a.trade_id=t.id AND e.token_id='1'")
        .bind(now).execute(&pool).await.unwrap();
    sqlx::query("UPDATE shop.trades t SET effective_since=$1::timestamp+interval '2 minutes' FROM shop.trade_assets a JOIN shop.trade_assets_erc721 e ON e.asset_id=a.id WHERE a.trade_id=t.id AND e.token_id='2'")
        .bind(now).execute(&pool).await.unwrap();
    drain_all(&pool).await.unwrap();
    for (minutes, rows) in [(0, 1), (1, 0), (2, 1), (31, 0)] {
        assert_eq!(
            compare(&pool, now + chrono::Duration::minutes(minutes)).await,
            rows,
            "minute {minutes}"
        );
    }
}

#[tokio::test]
async fn failed_drain_preserves_the_previous_legs_and_the_pending_work() {
    let Some(pool) = seed().await else { return };
    drain_all(&pool).await.unwrap();
    sqlx::query("UPDATE shop.trade_assets_erc20 SET amount=42")
        .execute(&pool)
        .await
        .unwrap();
    let pending = "SELECT count(*) FROM shop.trade_listing_dirty WHERE network='matic'";
    let price =
        "SELECT amount_received::text FROM shop.trade_listing_legs WHERE network_key='matic'";
    let queued: i64 = sqlx::query_scalar(pending).fetch_one(&pool).await.unwrap();
    let old: String = sqlx::query_scalar(price).fetch_one(&pool).await.unwrap();
    assert!(queued > 0);
    assert_ne!(old, "42");
    sqlx::raw_sql("CREATE FUNCTION shop.fail_listing_test_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected listing write failure'; END $$;
        CREATE TRIGGER fail_listing_test_insert BEFORE INSERT ON shop.trade_listing_legs FOR EACH ROW EXECUTE FUNCTION shop.fail_listing_test_insert()")
        .execute(&pool).await.unwrap();
    let error = drain(&pool, ChainNet::Matic).await.unwrap_err();
    assert!(
        format!("{error:#}").contains("injected listing write failure"),
        "{error:#}"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(pending)
            .fetch_one(&pool)
            .await
            .unwrap(),
        queued
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>(price)
            .fetch_one(&pool)
            .await
            .unwrap(),
        old
    );
    count(&pool, 1).await;
    sqlx::query("DROP TRIGGER fail_listing_test_insert ON shop.trade_listing_legs")
        .execute(&pool)
        .await
        .unwrap();
    drain(&pool, ChainNet::Matic).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>(price)
            .fetch_one(&pool)
            .await
            .unwrap(),
        "42"
    );
    count(&pool, 1).await;
}
