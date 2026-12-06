//! The LAND on-sale offers (`land_listing`) against today's SQL: every
//! gated page, total and histogram equals the live read on the same
//! snapshot, after each kind of change; each gate clause sends the read
//! live; the journal handoff, the refresh and its staging hold under the
//! schedules the design names.

use std::sync::Arc;

use chrono::NaiveDateTime;
use serde_json::Value;
use sqlx::{PgConnection, PgPool};

use super::*;
use crate::land_authz::{LAND_MAINNET, Settings as LandSettings};
use crate::market::land_listing::{self, AfterStaging, Refreshed};
use crate::market::land_map::{self, LandTrade};
use crate::market::nfts::parse_filters;
use crate::market::tests::support::OwnDb;
use crate::market::trade_listing;

const A: &str = "0x00000000000000000000000000000000000000aa";
const B: &str = "0x00000000000000000000000000000000000000bb";
const C: &str = "0x00000000000000000000000000000000000000cc";
const ELSEWHERE: &str = "0x00000000000000000000000000000000000000dd";
const MANA: &str = "0x0f5d2fb29fb7d3cfee444a200298f468908cc942";
const LEGACY_MARKET: &str = "0x8e5660b4ab70168b5a6feea0e0315cb49c8cd539";
const LAND: &str = LAND_MAINNET.land_registry;
const ESTATE: &str = LAND_MAINNET.estate_registry;
const MINUTE: i64 = 60_000;

/// The LAND on-sale shapes the offers answer, recently listed: the three
/// categories, and the LAND page's with `includeSocialEmotes=false`, which
/// narrows items only.
const SHAPES: [&[(&str, &str)]; 4] = [
    &[
        ("isOnSale", "true"),
        ("isLand", "true"),
        ("minEstateSize", "1"),
        ("sortBy", "recently_listed"),
    ],
    &[
        ("isOnSale", "true"),
        ("category", "parcel"),
        ("sortBy", "recently_listed"),
    ],
    &[
        ("isOnSale", "true"),
        ("category", "estate"),
        ("minEstateSize", "1"),
        ("sortBy", "recently_listed"),
    ],
    &[
        ("isOnSale", "true"),
        ("isLand", "true"),
        ("minEstateSize", "1"),
        ("sortBy", "recently_listed"),
        ("includeSocialEmotes", "false"),
    ],
];

/// Windows inside, across and past the end of the fixture's set.
const WINDOWS: [(i64, i64); 4] = [(24, 0), (2, 1), (3, 4), (24, 100)];

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

fn clock(ms: i64) -> NaiveDateTime {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap()
        .naive_utc()
}

fn trade_id(n: i64) -> String {
    format!("md5('t{n}')::uuid")
}

/// A database with the LAND index folded and published at `now`, past its
/// last event: parcels 1..=`parcels` (odd ones owned by A, even by B),
/// estate 1 (A's, holding parcel 2) and estate 2 (B's, empty); the
/// trade-events cursors published at `now`.
struct Fixture {
    own: OwnDb,
    pool: PgPool,
    now: i64,
    settings: LandSettings,
    last_block: i64,
}

impl Fixture {
    async fn new(name: &str, parcels: i64) -> Option<Self> {
        let own = OwnDb::create(name).await?;
        let pool = own.pool.clone();
        let now = chrono::Utc::now().timestamp_millis();
        crate::market::trade_events::tests::publish_cursors_at(&pool, Some(clock(now))).await;
        let settings = LandSettings::for_tests();
        let last_block = 1000.max(110 + parcels);
        sqlx::query(
            "INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block, full_replay_started, history_timestamps_ready) \
             VALUES ($1, $2, $3, $4, true, true)",
        )
        .bind(&settings.network)
        .bind(LAND)
        .bind(ESTATE)
        .bind(last_block)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) \
             SELECT 100 + g, 0, 1600000000 + g, '{LAND}', 'transfer', g, CASE WHEN g % 2 = 1 THEN '{A}' ELSE '{B}' END \
             FROM generate_series(1, {parcels}) g; \
             INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) VALUES \
               (50, 0, 1599999950, '{ESTATE}', 'transfer', 1, '{A}'), \
               (60, 0, 1599999960, '{ESTATE}', 'transfer', 2, '{B}'); \
             INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, estate_id) VALUES \
               (70, 0, 1599999970, '{ESTATE}', 'add_land', 2, 1);"
        )))
        .execute(&pool)
        .await
        .unwrap();
        let fixture = Self {
            own,
            pool,
            now,
            settings,
            last_block,
        };
        crate::land_authz::indexer::fold(&fixture.pool, &fixture.settings, None)
            .await
            .unwrap();
        fixture.publish(u64::try_from(last_block).unwrap()).await;
        Some(fixture)
    }

    /// Publishes the LAND fold at `block`, at the fixture's clock.
    async fn publish(&self, block: u64) {
        assert!(
            crate::land_authz::indexer::mark_folded(&self.pool, &self.settings, block)
                .await
                .unwrap()
        );
        sqlx::query("UPDATE land_authz.index_cursor SET folded_at = $1")
            .bind(clock(self.now))
            .execute(&self.pool)
            .await
            .unwrap();
    }

    /// A LAND event at the next block, walked: `sql` names it with `{block}`.
    async fn land_event(&mut self, sql: &str) -> i64 {
        self.last_block += 1;
        let block = self.last_block;
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "{}; UPDATE land_authz.index_cursor SET last_block = {block};",
            sql.replace("{block}", &block.to_string())
        )))
        .execute(&self.pool)
        .await
        .unwrap();
        block
    }

    /// Folds from the published block and publishes the walked one.
    async fn fold_and_publish(&self) {
        let since: Option<i64> =
            sqlx::query_scalar("SELECT folded_block FROM land_authz.index_cursor")
                .fetch_one(&self.pool)
                .await
                .unwrap();
        crate::land_authz::indexer::fold(&self.pool, &self.settings, since)
            .await
            .unwrap();
        self.publish(u64::try_from(self.last_block).unwrap()).await;
    }

    /// An open NFT trade `n` on Ethereum: `signer` sells `contract`'s
    /// `token` for each of `legs` (one received MANA leg per amount, in that
    /// order), created `age_ms` before the clock, expiring `expires_ms` after
    /// it, effective `effective_ms` after it (negative: before); its verdict
    /// open at height 5.
    #[allow(clippy::too_many_arguments, reason = "one argument per trade field")]
    async fn trade(
        &self,
        n: i64,
        signer: &str,
        contract: &str,
        token: &str,
        legs: &[i64],
        age_ms: i64,
        expires_ms: i64,
        effective_ms: i64,
    ) {
        let market = crate::market::trade_events::marketplaces(ChainNet::Ethereum)[0].0;
        let mut sql = format!(
            "INSERT INTO shop.trades (id, network, chain_id, signature, hashed_signature, checks, signer, type, expires_at, effective_since, contract, created_at) \
             VALUES ({id}, 'ETHEREUM', 1, 's{n}', 'h{n}', '{{}}', '{signer}', 'public_nft_order', '{expires}', '{effective}', '{market}', '{created}'); \
             INSERT INTO shop.trade_assets (id, trade_id, direction, asset_type, contract_address, extra) \
             VALUES (md5('s{n}')::uuid, {id}, 'sent', 3, '{contract}', '0x'); \
             INSERT INTO shop.trade_assets_erc721 (asset_id, token_id) VALUES (md5('s{n}')::uuid, '{token}'); \
             INSERT INTO shop.trade_chain_state (trade_id, network, status, folded_block) VALUES ({id}, 'ethereum', 'open', 5);",
            id = trade_id(n),
            expires = clock(self.now + expires_ms),
            effective = clock(self.now + effective_ms),
            created = clock(self.now - age_ms),
        );
        for (i, amount) in legs.iter().enumerate() {
            sql.push_str(&format!(" {};", Self::leg_sql(n, i, *amount)));
        }
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&self.pool)
            .await
            .unwrap();
    }

    /// Trade `n`'s received MANA leg `i` for `amount`.
    fn leg_sql(n: i64, i: usize, amount: i64) -> String {
        format!(
            "INSERT INTO shop.trade_assets (id, trade_id, direction, asset_type, contract_address, extra) \
             VALUES (md5('r{n}-{i}')::uuid, {id}, 'received', 1, '{MANA}', '0x'); \
             INSERT INTO shop.trade_assets_erc20 (asset_id, amount) VALUES (md5('r{n}-{i}')::uuid, {amount})",
            id = trade_id(n)
        )
    }

    /// An open legacy order of `contract`'s `token` by `seller` for `price`,
    /// created `age_s` seconds before the clock, expiring `expires_ms` after
    /// it.
    async fn order(
        &self,
        contract: &str,
        token: i64,
        seller: &str,
        price: i64,
        age_s: i64,
        expires_ms: i64,
    ) {
        let created = self.now / 1000 - age_s;
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "INSERT INTO shop.nft_order (network, contract_address, token_id, order_id, marketplace_address, status, seller, price, expires_at, created_at, updated_at, updated_block, updated_log) \
             VALUES ('ethereum', '{contract}', {token}, 'o{token}', '{LEGACY_MARKET}', 'open', '{seller}', {price}, {expires}, {created}, {created}, 1, 0)",
            expires = self.now + expires_ms,
        )))
        .execute(&self.pool)
        .await
        .unwrap();
    }

    async fn sql(&self, sql: &str) {
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_string()))
            .execute(&self.pool)
            .await
            .unwrap();
    }

    /// The Ethereum legs drain, then a refresh at the clock's cutoff.
    async fn settle(&self) -> Refreshed {
        trade_listing::drain(&self.pool, ChainNet::Ethereum)
            .await
            .unwrap();
        self.refresh().await
    }

    async fn refresh(&self) -> Refreshed {
        land_listing::refresh_at(
            &self.pool,
            clock(self.now - 10 * MINUTE),
            AfterStaging::Publish,
        )
        .await
        .unwrap()
    }

    /// The gate's answer on a fresh snapshot at `at`.
    async fn gate_at(&self, at: i64) -> Option<String> {
        let mut conn = self.pool.acquire().await.unwrap();
        land_listing::gate(&mut conn, LAND_MAINNET, land_listing_clock(at))
            .await
            .unwrap()
    }

    async fn gate(&self) -> Option<String> {
        self.gate_at(self.now).await
    }

    /// Every shape and window, gated, against today's SQL at `at` with the
    /// trades floor `since`, on one repeatable-read snapshot per read: the
    /// rows as JSON, the capped total with them, and each shape's price
    /// histogram. Returns the page rows read.
    async fn compare_at(&self, label: &str, at: i64, since: Option<NaiveDateTime>) -> usize {
        let mut rows = 0;
        for shape in SHAPES {
            let f = parse_filters(&pairs(shape)).unwrap();
            for (first, skip) in WINDOWS {
                let mut tx = self.snapshot().await;
                assert_eq!(
                    land_listing::gate(&mut tx, LAND_MAINNET, land_listing_clock(at))
                        .await
                        .unwrap(),
                    None,
                    "{label}: the gate holds"
                );
                let (sql, args) = build_land_listing_page(
                    &f,
                    LAND_MAINNET,
                    first,
                    skip,
                    at,
                    since,
                    LastSale::default(),
                );
                let got = json_rows(&mut tx, &sql, args).await;
                let (sql, args) = build_nfts_on_sale(
                    &f,
                    sources_for(&f),
                    Some(LAND_MAINNET),
                    first,
                    skip,
                    at,
                    since,
                    LastSale::default(),
                    false,
                );
                let want = json_rows(&mut tx, &sql, args).await;
                assert_eq!(got, want, "{label}: {shape:?} first={first} skip={skip}");
                rows += got
                    .iter()
                    .filter(|r| !r["contract_address"].is_null())
                    .count();
            }
            let mut tx = self.snapshot().await;
            let (got, want) = histograms(&mut tx, &f, at, since).await;
            assert_eq!(got, want, "{label}: {shape:?} prices");
        }
        rows
    }

    async fn compare(&self, label: &str) -> usize {
        self.compare_at(label, self.now, None).await
    }

    async fn snapshot(&self) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut tx = self.pool.begin().await.unwrap();
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx
    }

    /// The stored offers, as (kind, token, trade, price) text.
    async fn offers(&self) -> Vec<(String, String, Option<String>, Option<String>)> {
        sqlx::query_as(
            "SELECT kind, token_address || '/' || token_id, trade_id::text, COALESCE(legacy_price, amount)::text \
             FROM shop.land_listing ORDER BY 1, 2, 3, 4",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    /// The state's (generation, base_generation), each row's generation
    /// by (kind, token, received leg), and the removed tokens'.
    async fn generations(&self) -> Generations {
        let state =
            sqlx::query_as("SELECT generation, base_generation FROM shop.land_listing_state")
                .fetch_one(&self.pool)
                .await
                .unwrap();
        let rows = sqlx::query_as(
            "SELECT kind || '/' || token_address || '/' || token_id || '/' || COALESCE(received_asset_id::text, ''), \
                    generation FROM shop.land_listing ORDER BY 1",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap();
        let removed = sqlx::query_as(
            "SELECT token_address || '/' || token_id, generation FROM shop.land_listing_removed ORDER BY 1",
        )
        .fetch_all(&self.pool)
        .await
        .unwrap();
        Generations {
            state,
            rows,
            removed,
        }
    }

    async fn drop(self) {
        self.own.drop().await;
    }
}

#[derive(Debug, PartialEq)]
struct Generations {
    state: (i64, i64),
    rows: Vec<(String, i64)>,
    removed: Vec<(String, i64)>,
}

async fn json_rows(
    conn: &mut PgConnection,
    sql: &str,
    args: sqlx::postgres::PgArguments,
) -> Vec<Value> {
    let rows: Vec<String> = sqlx::query_scalar_with(
        sqlx::AssertSqlSafe(format!(
            "SELECT to_jsonb(listed_row)::text FROM ({sql}) listed_row"
        )),
        args,
    )
    .fetch_all(conn)
    .await
    .unwrap();
    rows.iter()
        .map(|r| serde_json::from_str(r).unwrap())
        .collect()
}

/// The stored offers' price histogram for the on-sale shape `f` at `at`,
/// and today's, both on `conn`'s snapshot.
async fn histograms(
    conn: &mut PgConnection,
    f: &NftFilters,
    at: i64,
    since: Option<NaiveDateTime>,
) -> (Vec<Option<String>>, Vec<Option<String>>) {
    let f = on_sale(f);
    let (sql, args) = build_land_listing_prices(&f, LAND_MAINNET, at, since);
    let got = prices(conn, &sql, args).await;
    let mut b = Builder::new();
    let ctes = build_candidates(&mut b, &f, sources_for(&f), Some(LAND_MAINNET), at, since);
    let mut wheres = Vec::new();
    push_filters(&mut b, &f, &mut wheres);
    b.push(&format!(
        "{ctes} SELECT c.order_price::text AS price FROM listed c WHERE {}",
        wheres.join(" AND ")
    ));
    let want = prices(conn, &b.sql, b.args).await;
    (got, want)
}

async fn prices(
    conn: &mut PgConnection,
    sql: &str,
    args: sqlx::postgres::PgArguments,
) -> Vec<Option<String>> {
    sqlx::query_scalar_with(
        sqlx::AssertSqlSafe(format!("SELECT x.price FROM ({sql}) x ORDER BY 1")),
        args,
    )
    .fetch_all(conn)
    .await
    .unwrap()
}

/// The offers read like today's SQL: from a fresh build and after each
/// kind of change, each change first sending the read live until the
/// refresh that accounts for it.
#[tokio::test]
async fn the_offers_read_like_the_live_read() {
    let Some(mut fx) = Fixture::new("landlisting", 12).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    // Parcel 1: A's latest listing (t1) over an older one (t9), and A's
    // legacy order, which takes the order price. Parcel 3: two payment legs,
    // the dearer first. Parcel 5: a listing by someone who does not own it.
    // Parcel 7: effective in a minute. Parcel 9: expires in 30 s. Estate 1
    // (a member) and estate 2 (empty).
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.trade(9, A, LAND, "1", &[150], 100_000, day, -day).await;
    fx.trade(2, B, LAND, "2", &[200], 20_000, day, -day).await;
    fx.trade(3, A, LAND, "3", &[99, 1], 30_000, day, -day).await;
    fx.trade(5, C, LAND, "5", &[50], 40_000, day, -day).await;
    fx.trade(7, A, LAND, "7", &[70], 50_000, day, MINUTE).await;
    fx.trade(8, A, LAND, "9", &[90], 60_000, 30_000, -day).await;
    fx.trade(4, A, ESTATE, "1", &[500], 70_000, day, -day).await;
    fx.trade(6, B, ESTATE, "2", &[600], 80_000, day, -day).await;
    fx.order(LAND, 1, A, 111, 5, day).await;
    fx.order(LAND, 4, B, 400, 15, 40_000).await;
    fx.order(LAND, 11, C, 1100, 25, day).await;
    assert!(matches!(
        fx.settle().await,
        Refreshed::Built {
            reason: "state",
            ..
        }
    ));
    assert!(fx.compare("fresh").await > 5);
    // The clock alone: a listing expires, a legacy order expires, a listing
    // becomes effective.
    fx.compare_at("v3 expired", fx.now + 31_000, None).await;
    fx.compare_at("legacy expired", fx.now + 41_000, None).await;
    fx.compare_at("effective", fx.now + 61_000, None).await;

    // A new listing: live until drained and refreshed. Its verdict row
    // journals it too, and that journal is checked first.
    fx.trade(10, B, LAND, "6", &[60], 1_000, day, -day).await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.sql("DELETE FROM shop.land_listing_dirty").await;
    assert_eq!(fx.gate().await.as_deref(), Some("legs_journal"));
    fx.sql(&format!(
        "INSERT INTO shop.land_listing_dirty (kind, trade_id) VALUES ('trade', {})",
        trade_id(10)
    ))
    .await;
    assert!(matches!(
        fx.settle().await,
        Refreshed::Built {
            reason: "journal",
            ..
        }
    ));
    fx.compare("new listing").await;

    // An admin cancellation of t1: parcel 1's listing is now t9.
    fx.sql(&format!(
        "INSERT INTO shop.trade_cancellations (target_hashed_signature, kind, signer, signature) VALUES ('h1', 'signer', '{A}', '0xs')"
    ))
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.settle().await;
    fx.compare("cancelled").await;

    // A sold verdict.
    fx.sql(&format!(
        "UPDATE shop.trade_chain_state SET status = 'sold' WHERE trade_id = {}",
        trade_id(2)
    ))
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.settle().await;
    fx.compare("sold").await;

    // A legacy order cancelled, and one created.
    fx.sql(&format!(
        "UPDATE shop.nft_order SET status = 'cancelled' WHERE contract_address = '{LAND}' AND token_id = 1"
    ))
    .await;
    fx.order(LAND, 8, B, 800, 2, day).await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.settle().await;
    fx.compare("legacy orders").await;

    // The cheaper of parcel 3's payment legs removed.
    fx.sql(
        "DELETE FROM shop.trade_assets_erc20 WHERE asset_id = md5('r3-1')::uuid; \
         DELETE FROM shop.trade_assets WHERE id = md5('r3-1')::uuid",
    )
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("legs_journal"));
    fx.settle().await;
    fx.compare("dearer leg").await;

    // Parcel 7 moves to C: the event sends reads live until its fold is
    // published, and the refresh that follows drops A's listing.
    fx.land_event(&format!(
        "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) \
         VALUES ({{block}}, 0, 1600001000, '{LAND}', 'transfer', 7, '{C}')"
    ))
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_events"));
    assert_eq!(
        fx.refresh().await,
        Refreshed::Idle,
        "the event is not published yet"
    );
    fx.fold_and_publish().await;
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built { reason: "land", .. }
    ));
    fx.compare_at("transferred", fx.now + 61_000, None).await;

    // Estate 1 emptied.
    fx.land_event(&format!(
        "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, estate_id) \
         VALUES ({{block}}, 0, 1600001001, '{ESTATE}', 'remove_land', 2, 1)"
    ))
    .await;
    fx.fold_and_publish().await;
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built { reason: "land", .. }
    ));
    fx.compare("estate emptied").await;

    // The trades floor: t10 mirrored an hour ago.
    fx.sql(&format!(
        "UPDATE shop.trades SET mirrored_from = 'https://trades.example', mirrored_at = '{}' WHERE id = {}",
        clock(fx.now - 60 * MINUTE),
        trade_id(10)
    ))
    .await;
    fx.settle().await;
    fx.compare_at("floor before", fx.now, Some(clock(fx.now - 120 * MINUTE)))
        .await;
    fx.compare_at("floor after", fx.now, Some(clock(fx.now)))
        .await;

    // Stale cursors: v3 listings out on both paths, then back.
    fx.sql(&format!(
        "UPDATE shop.chain_cursor SET folded_at = '{}' WHERE indexer = 'trade_events'",
        clock(fx.now - 120 * MINUTE)
    ))
    .await;
    fx.compare("stale trade events").await;
    // A rebuild while a cursor is stale keeps the offers: freshness is the
    // reader's, so they come back with the cursor and no refresh.
    fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
        .await;
    fx.refresh().await;
    fx.compare("rebuilt on stale trade events").await;
    crate::market::trade_events::tests::publish_cursors_at(&fx.pool, Some(clock(fx.now))).await;
    fx.compare("trade events fresh again").await;
    fx.sql(&format!(
        "UPDATE land_authz.index_cursor SET folded_at = '{}'",
        clock(fx.now - 120 * MINUTE)
    ))
    .await;
    fx.compare("stale land").await;
    fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
        .await;
    fx.refresh().await;
    fx.compare("rebuilt on a stale land fold").await;
    fx.sql(&format!(
        "UPDATE land_authz.index_cursor SET folded_at = '{}'",
        clock(fx.now)
    ))
    .await;
    fx.compare("fresh again").await;
    fx.drop().await;
}

/// Each gate clause alone sends the read live; an entry that changes no
/// offer does not.
#[tokio::test]
async fn each_gate_clause_reads_live() {
    let Some(fx) = Fixture::new("landlistinggate", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.settle().await;
    assert_eq!(fx.gate().await, None);
    let cases: [(&str, &str, &str); 10] = [
        (
            "state",
            "UPDATE shop.land_listing_state SET version = version + 1",
            "UPDATE shop.land_listing_state SET version = version - 1",
        ),
        (
            "land_cursor",
            "UPDATE land_authz.index_cursor SET rewrites = rewrites + 1",
            "UPDATE land_authz.index_cursor SET rewrites = rewrites - 1",
        ),
        (
            "land_events",
            "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) \
             VALUES (1001, 0, 1, '0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d', 'transfer', 3, '0x00000000000000000000000000000000000000cc')",
            "DELETE FROM land_authz.authz_event WHERE block_number = 1001",
        ),
        (
            "trade_events",
            "INSERT INTO shop.trade_event (network, block_number, log_index, block_time, marketplace_address, kind, caller, new_index, tx_hash) \
             VALUES ('ethereum', 11, 0, 1, '0x2d6b3508f9aca32d2550f92b2addba932e73c1ff', 'contract_index_increased', '0x00000000000000000000000000000000000000cc', 1, '0x')",
            "DELETE FROM shop.trade_event",
        ),
        (
            "legs_state",
            "UPDATE shop.trade_listing_state SET predicate_version = 1 WHERE network = 'ethereum'",
            "UPDATE shop.trade_listing_state SET predicate_version = 2 WHERE network = 'ethereum'",
        ),
        (
            "land_journal",
            "INSERT INTO shop.land_listing_dirty (kind) VALUES ('order')",
            "DELETE FROM shop.land_listing_dirty",
        ),
        (
            "land_journal",
            "INSERT INTO shop.land_listing_dirty (kind, trade_id) SELECT 'trade', gen_random_uuid() FROM generate_series(1, 257)",
            "DELETE FROM shop.land_listing_dirty",
        ),
        (
            "legs_journal",
            "INSERT INTO shop.trade_listing_dirty (network, kind, trade_id) VALUES ('ethereum', 'trade', md5('t1')::uuid)",
            "DELETE FROM shop.trade_listing_dirty",
        ),
        (
            "legs_journal",
            "INSERT INTO shop.trade_listing_dirty (network, kind) VALUES ('ethereum', 'rebuild')",
            "DELETE FROM shop.trade_listing_dirty",
        ),
        (
            "legs_journal",
            "INSERT INTO shop.trade_listing_dirty (network, kind, trade_id) SELECT 'ethereum', 'trade', gen_random_uuid() FROM generate_series(1, 257)",
            "DELETE FROM shop.trade_listing_dirty",
        ),
    ];
    for (clause, falsify, restore) in cases {
        fx.sql(falsify).await;
        assert_eq!(fx.gate().await.as_deref(), Some(clause), "{falsify}");
        fx.sql(restore).await;
        assert_eq!(fx.gate().await, None, "{restore}");
    }
    // Entries that change no offer: a trade with no stored offer and no
    // LAND leg, a leg of none, a `shop.nft` key, another network's.
    fx.sql(
        "INSERT INTO shop.land_listing_dirty (kind, trade_id) VALUES ('trade', gen_random_uuid()); \
         INSERT INTO shop.land_listing_dirty (kind, asset_id) VALUES ('asset', gen_random_uuid()); \
         INSERT INTO shop.trade_listing_dirty (network, kind, trade_id) VALUES ('ethereum', 'trade', gen_random_uuid()); \
         INSERT INTO shop.trade_listing_dirty (network, kind, contract_address, token_id) VALUES ('ethereum', 'nft', '0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d', 1); \
         INSERT INTO shop.trade_listing_dirty (network, kind) VALUES ('matic', 'rebuild')",
    )
    .await;
    assert_eq!(fx.gate().await, None, "irrelevant entries");
    // Leg ids resolve through the stored offers and the current parents.
    fx.sql(
        "INSERT INTO shop.land_listing_dirty (kind, asset_id) VALUES ('asset', md5('r1-0')::uuid)",
    )
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.sql("DELETE FROM shop.land_listing_dirty").await;
    // A clock before the cutoff.
    assert_eq!(
        fx.gate_at(fx.now - 11 * MINUTE).await.as_deref(),
        Some("clock")
    );
    assert_eq!(
        fx.gate_at(fx.now - 10 * MINUTE).await,
        None,
        "at the cutoff"
    );
    fx.drop().await;
}

/// A verdict folded above the published height is stored with its height
/// and served once the cursor publishes it, with no refresh in between;
/// readiness, chain and a log not caught up are read live.
#[tokio::test]
async fn a_published_verdict_is_read_without_a_refresh() {
    let Some(fx) = Fixture::new("landlistingverdict", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.trade(3, A, LAND, "3", &[300], 20_000, day, -day).await;
    fx.sql(&format!(
        "UPDATE shop.trade_chain_state SET folded_block = 11 WHERE trade_id = {}",
        trade_id(3)
    ))
    .await;
    fx.settle().await;
    let height: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT verdict_block FROM shop.land_listing WHERE trade_id = {}",
        trade_id(3)
    )))
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(height, 11, "stored above the published height");
    fx.compare("unpublished verdict").await;
    // Another connection publishes 11: no drain, no refresh.
    fx.sql(
        "UPDATE shop.chain_cursor SET last_block = 11, fold_through = 11, folded_block = 11 \
         WHERE indexer = 'trade_events' AND network = 'ethereum'",
    )
    .await;
    assert_eq!(fx.gate().await, None);
    fx.compare("published verdict").await;
    // Publication lost (stale) and restored.
    fx.sql(&format!(
        "UPDATE shop.chain_cursor SET folded_at = '{}' WHERE indexer = 'trade_events'",
        clock(fx.now - 120 * MINUTE)
    ))
    .await;
    fx.compare("publication lost").await;
    fx.sql(&format!(
        "UPDATE shop.chain_cursor SET folded_at = '{}' WHERE indexer = 'trade_events'",
        clock(fx.now)
    ))
    .await;
    fx.compare("publication restored").await;
    // Another chain's cursor.
    fx.sql("UPDATE shop.chain_cursor SET chain_id = 5 WHERE indexer = 'trade_events' AND network = 'ethereum'")
        .await;
    fx.compare("wrong chain").await;
    fx.sql("UPDATE shop.chain_cursor SET chain_id = 1 WHERE indexer = 'trade_events' AND network = 'ethereum'")
        .await;
    // No cursor at build time, created later.
    fx.sql("DELETE FROM shop.chain_cursor WHERE indexer = 'trade_events' AND network = 'ethereum'")
        .await;
    fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
        .await;
    fx.refresh().await;
    fx.compare("no cursor").await;
    crate::market::trade_events::tests::publish_cursors_at(&fx.pool, Some(clock(fx.now))).await;
    fx.compare("cursor created").await;
    // A log past its fold.
    fx.sql(
        "INSERT INTO shop.trade_event (network, block_number, log_index, block_time, marketplace_address, kind, caller, new_index, tx_hash) \
         VALUES ('ethereum', 12, 0, 1, '0x2d6b3508f9aca32d2550f92b2addba932e73c1ff', 'contract_index_increased', '0x00000000000000000000000000000000000000cc', 1, '0x')",
    )
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("trade_events"));
    fx.drop().await;
}

/// A trade's final LAND leg moved away, moved back, its payment leg
/// replaced and its LAND leg deleted: each sends the read live before the
/// drain, through the legs' journal, and after it, through the copy, until
/// the refresh; the projection then reads like today's SQL.
#[tokio::test]
async fn a_moved_leg_reaches_the_offers_through_the_journal() {
    let Some(fx) = Fixture::new("landlistingmoves", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.trade(3, A, LAND, "3", &[300], 20_000, day, -day).await;
    fx.settle().await;
    fx.compare("built").await;
    let step = |label: &'static str, sql: String| {
        let fx = &fx;
        async move {
            fx.sql(&sql).await;
            assert_eq!(
                fx.gate().await.as_deref(),
                Some("legs_journal"),
                "{label}: before the drain"
            );
            trade_listing::drain(&fx.pool, ChainNet::Ethereum)
                .await
                .unwrap();
            assert_eq!(
                fx.gate().await.as_deref(),
                Some("land_journal"),
                "{label}: after the drain"
            );
            assert!(
                matches!(
                    fx.refresh().await,
                    Refreshed::Built {
                        reason: "journal",
                        ..
                    }
                ),
                "{label}"
            );
            fx.compare(label).await;
        }
    };
    step(
        "moved away",
        format!("UPDATE shop.trade_assets SET contract_address = '{ELSEWHERE}' WHERE id = md5('s1')::uuid"),
    )
    .await;
    let t1 = uuid_text_of(&fx.pool, 1).await;
    assert!(
        fx.offers()
            .await
            .iter()
            .all(|o| o.2.as_deref() != Some(t1.as_str()))
    );
    step(
        "moved back",
        format!(
            "UPDATE shop.trade_assets SET contract_address = '{LAND}' WHERE id = md5('s1')::uuid"
        ),
    )
    .await;
    step(
        "payment replaced",
        format!(
            "DELETE FROM shop.trade_assets_erc20 WHERE asset_id = md5('r1-0')::uuid; \
             DELETE FROM shop.trade_assets WHERE id = md5('r1-0')::uuid; {}",
            Fixture::leg_sql(1, 1, 77)
        ),
    )
    .await;
    assert!(
        fx.offers()
            .await
            .iter()
            .any(|o| o.3.as_deref() == Some("77"))
    );
    step(
        "payment detail changed",
        "UPDATE shop.trade_assets_erc20 SET amount = 78 WHERE asset_id = md5('r1-1')::uuid"
            .to_string(),
    )
    .await;
    step(
        "LAND leg deleted",
        "DELETE FROM shop.trade_assets_erc721 WHERE asset_id = md5('s3')::uuid; \
         DELETE FROM shop.trade_assets WHERE id = md5('s3')::uuid"
            .to_string(),
    )
    .await;
    fx.drop().await;
}

async fn uuid_text_of(pool: &PgPool, n: i64) -> String {
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT {}::text", trade_id(n))))
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The auditor's schedule: a refresh stages a trade not yet in the offers
/// and is held; the trade's final LAND leg moves away and a drain consumes
/// that, copying the trade; the held refresh publishes the stale offer.
/// The copy is still visible, so reads go live until the next refresh,
/// which removes it.
#[tokio::test]
async fn a_held_refresh_cannot_hide_a_drained_move() {
    let Some(fx) = Fixture::new("landlistingbarrier", 6).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.settle().await;
    // T: a new listing, drained (its identity copied), not yet refreshed.
    fx.trade(5, A, LAND, "5", &[500], 1_000, day, -day).await;
    trade_listing::drain(&fx.pool, ChainNet::Ethereum)
        .await
        .unwrap();
    let staged = Arc::new(tokio::sync::Notify::new());
    let resume = Arc::new(tokio::sync::Notify::new());
    let mut held = tokio::spawn({
        let (pool, staged, resume) = (fx.pool.clone(), staged.clone(), resume.clone());
        let cutoff = clock(fx.now - 10 * MINUTE);
        async move {
            land_listing::refresh_at(&pool, cutoff, AfterStaging::Wait { staged, resume })
                .await
                .unwrap()
        }
    });
    // A refresh that ends before staging fails the test instead of hanging it.
    tokio::select! {
        () = staged.notified() => {}
        ended = &mut held => panic!("the held refresh ended before staging: {:?}", ended.err()),
    }
    // T's final LAND leg moves away; a drain consumes it and copies T.
    fx.sql(&format!(
        "UPDATE shop.trade_assets SET contract_address = '{ELSEWHERE}' WHERE id = md5('s5')::uuid"
    ))
    .await;
    trade_listing::drain(&fx.pool, ChainNet::Ethereum)
        .await
        .unwrap();
    resume.notify_one();
    assert!(matches!(held.await.unwrap(), Refreshed::Built { .. }));
    let t = uuid_text_of(&fx.pool, 5).await;
    assert!(
        fx.offers()
            .await
            .iter()
            .any(|o| o.2.as_deref() == Some(t.as_str())),
        "the held refresh published T"
    );
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "journal",
            ..
        }
    ));
    assert!(
        fx.offers()
            .await
            .iter()
            .all(|o| o.2.as_deref() != Some(t.as_str()))
    );
    let owed: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM shop.land_listing_dirty), \
                (SELECT count(*) FROM shop.trade_listing_dirty WHERE network = 'ethereum')",
    )
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!(owed, (0, 0), "both journals drained");
    fx.compare("after the next refresh").await;
    fx.drop().await;
}

/// Two refreshes never interleave: while one is held between staging and
/// publishing, a second waits on the refresh lock, not on a journal row.
/// It then publishes what arrived meanwhile at a later generation, so
/// generations follow commit order.
#[tokio::test]
async fn a_second_refresh_waits_for_the_held_one() {
    let Some(fx) = Fixture::new("landlistingserial", 6).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.settle().await;
    // A new listing, drained, for the held refresh to consume.
    fx.trade(2, A, LAND, "3", &[200], 1_000, day, -day).await;
    trade_listing::drain(&fx.pool, ChainNet::Ethereum)
        .await
        .unwrap();
    let staged = Arc::new(tokio::sync::Notify::new());
    let resume = Arc::new(tokio::sync::Notify::new());
    let cutoff = clock(fx.now - 10 * MINUTE);
    let mut held = tokio::spawn({
        let (pool, staged, resume) = (fx.pool.clone(), staged.clone(), resume.clone());
        async move {
            land_listing::refresh_at(&pool, cutoff, AfterStaging::Wait { staged, resume })
                .await
                .unwrap()
        }
    });
    tokio::select! {
        () = staged.notified() => {}
        ended = &mut held => panic!("the held refresh ended before staging: {:?}", ended.err()),
    }
    // Another listing, drained after the held refresh consumed the first.
    fx.trade(3, A, LAND, "5", &[300], 2_000, day, -day).await;
    trade_listing::drain(&fx.pool, ChainNet::Ethereum)
        .await
        .unwrap();
    let second = tokio::spawn({
        let pool = fx.pool.clone();
        async move {
            land_listing::refresh_at(&pool, cutoff, AfterStaging::Publish)
                .await
                .unwrap()
        }
    });
    loop {
        assert!(
            !second.is_finished(),
            "the second refresh ran while the first was held"
        );
        let waits: Vec<String> = sqlx::query_scalar(
            "SELECT wait_event FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_all(&fx.pool)
        .await
        .unwrap();
        match waits.as_slice() {
            [] => tokio::time::sleep(std::time::Duration::from_millis(10)).await,
            [only] if only == "advisory" => break,
            other => panic!("the second refresh waited on {other:?}, not the refresh lock"),
        }
    }
    resume.notify_one();
    assert!(matches!(held.await.unwrap(), Refreshed::Built { .. }));
    assert!(matches!(
        second.await.unwrap(),
        Refreshed::Built {
            reason: "journal",
            ..
        }
    ));
    let generations = fx.generations().await;
    let of = |token: &str| {
        let prefix = format!("v3/{LAND}/{token}/");
        let rows: Vec<i64> = generations
            .rows
            .iter()
            .filter(|(row, _)| row.starts_with(&prefix))
            .map(|(_, g)| *g)
            .collect();
        assert_eq!(rows.len(), 1, "one offer of token {token}");
        rows[0]
    };
    let (built, first, second) = (of("1"), of("3"), of("5"));
    assert!(
        built < first && first < second,
        "generations follow commit order: {built}, {first}, {second}"
    );
    assert_eq!(generations.state.0, second);
    assert_eq!(fx.gate().await, None);
    fx.compare("after both refreshes").await;
    fx.drop().await;
}

/// The folded LAND rights reset only offline. An online TRUNCATE is refused,
/// with a reader's snapshot already open, and that reader still reads the
/// offers' prices as today's SQL does. An offline reset unpublishes the LAND
/// cursor: the gate reads live and the refresh clears the offers until the
/// fold has rebuilt the rights and published them, after which the offers
/// match again. Once for a parcel's order (the rights), once for an estate
/// whose only member the reset drops (the memberships).
#[tokio::test]
async fn a_land_rights_reset_is_offline_and_rebuilds_the_offers() {
    let Some(fx) = Fixture::new("landlistingrightsreset", 6).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    // Parcel 3 and estate 1 (whose only member is parcel 2), both A's.
    fx.order(LAND, 3, A, 130, 5, day).await;
    fx.order(ESTATE, 1, A, 900, 6, day).await;
    fx.settle().await;
    let built = fx.offers().await;
    assert_eq!(built.len(), 2, "{built:?}");
    let f = parse_filters(&pairs(SHAPES[0])).unwrap();

    let mut reader = fx.snapshot().await;
    sqlx::query("SELECT 1").execute(&mut *reader).await.unwrap();
    for table in ["land_authz.token_right", "land_authz.estate_land"] {
        let refused = sqlx::query(sqlx::AssertSqlSafe(format!("TRUNCATE {table}")))
            .execute(&fx.pool)
            .await
            .unwrap_err();
        assert!(refused.to_string().contains("offline reset"), "{refused}");
    }
    assert_eq!(
        land_listing::gate(&mut reader, LAND_MAINNET, land_listing_clock(fx.now))
            .await
            .unwrap(),
        None
    );
    let (got, want) = histograms(&mut reader, &f, fx.now, None).await;
    assert_eq!(got, want, "the open reader");
    assert_eq!(got.len(), 2);
    reader.rollback().await.unwrap();

    for (table, label) in [
        ("land_authz.token_right", "rights rebuilt"),
        ("land_authz.estate_land", "memberships rebuilt"),
    ] {
        fx.sql(&format!(
            "BEGIN; SET LOCAL land_authz.offline_reset = on; \
             SET LOCAL shop.account_listing_offline_reset = on; TRUNCATE {table}; COMMIT;"
        ))
        .await;
        assert_eq!(
            fx.gate().await.as_deref(),
            Some("land_cursor"),
            "{table}: the reset unpublished the cursor"
        );
        assert_eq!(fx.refresh().await, Refreshed::Cleared);
        assert!(fx.offers().await.is_empty());
        assert_eq!(fx.gate().await.as_deref(), Some("state"));
        // The fold from the unpublished cursor rebuilds every right.
        fx.fold_and_publish().await;
        assert_eq!(
            fx.refresh().await,
            Refreshed::Built {
                reason: "state",
                offers: 2
            }
        );
        assert_eq!(fx.offers().await, built, "{table}");
        fx.compare(label).await;
    }
    fx.drop().await;
}

/// A refresh of a superseded version stands down under its lock. While a
/// newer legs version drained within `NEWER_STALE_AFTER`, or a newer LAND
/// version's refresh ran within it, the refresh rolls back what it
/// consumed: the successor's journal entry and its state stay. An idle pass
/// records itself, and a successor quiet past the bound is taken over.
#[tokio::test]
async fn a_superseded_refresh_stands_down() {
    let Some(fx) = Fixture::new("landlistingsuperseded", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.settle().await;
    // An idle pass records itself on this version's state.
    fx.sql("UPDATE shop.land_listing_state SET refreshed_at = refreshed_at - interval '1 hour'")
        .await;
    assert_eq!(fx.refresh().await, Refreshed::Idle);
    let quiet: f64 = sqlx::query_scalar(
        "SELECT extract(epoch FROM timezone('UTC', clock_timestamp()) - refreshed_at)::float8          FROM shop.land_listing_state",
    )
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert!(quiet < 60.0, "the idle pass recorded itself: {quiet} s ago");
    let built = fx.generations().await;
    let owed = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.land_listing_dirty")
            .fetch_one(&fx.pool)
            .await
            .unwrap()
    };
    let version = || async {
        sqlx::query_scalar::<_, i32>("SELECT version FROM shop.land_listing_state")
            .fetch_one(&fx.pool)
            .await
            .unwrap()
    };

    // A newer worker took the legs over after this worker's drain, and
    // copied its rebuild into the journal.
    fx.sql(&format!(
        "UPDATE shop.trade_listing_state SET predicate_version = {} WHERE network = 'ethereum'; \
         INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')",
        trade_listing::PREDICATE_VERSION + 1
    ))
    .await;
    assert_eq!(fx.refresh().await, Refreshed::StoodDown);
    assert_eq!(owed().await, 1, "the successor's rebuild stays");
    assert_eq!(fx.generations().await, built);

    // A newer LAND version refreshed recently, on this version's legs.
    fx.sql(&format!(
        "UPDATE shop.trade_listing_state SET predicate_version = {} WHERE network = 'ethereum'; \
         UPDATE shop.land_listing_state SET version = {}",
        trade_listing::PREDICATE_VERSION,
        land_listing::VERSION + 1
    ))
    .await;
    assert_eq!(fx.refresh().await, Refreshed::StoodDown);
    assert_eq!(owed().await, 1);
    assert_eq!(
        version().await,
        land_listing::VERSION + 1,
        "its state stays"
    );

    // Quiet past the bound: taken over.
    fx.sql(
        "UPDATE shop.land_listing_state SET refreshed_at = refreshed_at - interval '11 minutes'",
    )
    .await;
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "state",
            ..
        }
    ));
    assert_eq!(owed().await, 0);
    assert_eq!(version().await, land_listing::VERSION);
    assert_eq!(fx.gate().await, None);
    fx.compare("taken over").await;

    // A newer legs version quiet past the bound does not hold it either.
    fx.sql(&format!(
        "UPDATE shop.trade_listing_state SET predicate_version = {}, \
             drained_at = drained_at - interval '11 minutes' WHERE network = 'ethereum'; \
         INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')",
        trade_listing::PREDICATE_VERSION + 1
    ))
    .await;
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "journal",
            ..
        }
    ));
    assert_eq!(owed().await, 0);
    fx.drop().await;
}

/// The legs drain never waits on the LAND refresh: while a refresh is held
/// after staging, with its lock, a drain pass consumes both networks'
/// entries without a lock wait, and copies Ethereum's into the offers'
/// journal, which the next refresh consumes.
#[tokio::test]
async fn a_held_refresh_does_not_hold_the_legs_drain() {
    let Some(fx) = Fixture::new("landlistingapart", 6).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.settle().await;
    fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
        .await;
    let staged = Arc::new(tokio::sync::Notify::new());
    let resume = Arc::new(tokio::sync::Notify::new());
    let cutoff = clock(fx.now - 10 * MINUTE);
    let mut held = tokio::spawn({
        let (pool, staged, resume) = (fx.pool.clone(), staged.clone(), resume.clone());
        async move {
            land_listing::refresh_at(&pool, cutoff, AfterStaging::Wait { staged, resume })
                .await
                .unwrap()
        }
    });
    tokio::select! {
        () = staged.notified() => {}
        ended = &mut held => panic!("the held refresh ended before staging: {:?}", ended.err()),
    }
    // Both networks owe: a new Ethereum listing, and a Polygon rebuild.
    fx.trade(3, A, LAND, "3", &[300], 1_000, day, -day).await;
    fx.sql("INSERT INTO shop.trade_listing_dirty (network, kind) VALUES ('matic', 'rebuild')")
        .await;
    let drain = tokio::spawn({
        let pool = fx.pool.clone();
        async move { trade_listing::drain_all(&pool).await }
    });
    while !drain.is_finished() {
        let waits: Vec<String> = sqlx::query_scalar(
            "SELECT wait_event FROM pg_stat_activity \
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_all(&fx.pool)
        .await
        .unwrap();
        assert!(waits.is_empty(), "the drain waited on {waits:?}");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    drain.await.unwrap().unwrap();
    let owed: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM shop.trade_listing_dirty WHERE network = 'ethereum'), \
                (SELECT count(*) FROM shop.trade_listing_dirty WHERE network = 'matic'), \
                (SELECT count(*) FROM shop.land_listing_dirty WHERE kind = 'trade')",
    )
    .fetch_one(&fx.pool)
    .await
    .unwrap();
    assert_eq!((owed.0, owed.1), (0, 0), "both networks drained");
    assert!(owed.2 > 0, "the Ethereum drain copied its trades");
    assert!(!held.is_finished(), "the refresh is still held");
    resume.notify_one();
    assert!(matches!(held.await.unwrap(), Refreshed::Built { .. }));
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "journal",
            ..
        }
    ));
    let t = uuid_text_of(&fx.pool, 3).await;
    assert!(
        fx.offers()
            .await
            .iter()
            .any(|o| o.2.as_deref() == Some(t.as_str()))
    );
    fx.compare("after the drain and both refreshes").await;
    fx.drop().await;
}

/// An empty build publishes its state; a refresh that prunes the last offer
/// publishes its own cutoff, so a request between the two cutoffs reads live
/// and one at the new cutoff reads zero, as today's SQL does.
#[tokio::test]
async fn an_empty_refresh_publishes_its_cutoff() {
    let Some(fx) = Fixture::new("landlistingempty", 4).await else {
        return;
    };
    assert!(matches!(
        fx.settle().await,
        Refreshed::Built {
            reason: "state",
            offers: 0
        }
    ));
    assert_eq!(fx.gate().await, None, "an empty first build serves");
    assert_eq!(fx.compare("empty").await, 0);
    // The only offer expires at now + 20 min.
    fx.order(LAND, 1, A, 111, 5, 20 * MINUTE).await;
    fx.settle().await;
    assert_eq!(fx.offers().await.len(), 1);
    fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
        .await;
    let later = clock(fx.now + 25 * MINUTE);
    assert!(matches!(
        land_listing::refresh_at(&fx.pool, later, AfterStaging::Publish)
            .await
            .unwrap(),
        Refreshed::Built { offers: 0, .. }
    ));
    let cutoff: NaiveDateTime = sqlx::query_scalar("SELECT cutoff FROM shop.land_listing_state")
        .fetch_one(&fx.pool)
        .await
        .unwrap();
    assert_eq!(cutoff, later, "the new cutoff is published");
    assert_eq!(
        fx.gate_at(fx.now + 15 * MINUTE).await.as_deref(),
        Some("clock"),
        "a request between the cutoffs reads live"
    );
    assert_eq!(
        fx.compare_at("at the new cutoff", fx.now + 25 * MINUTE, None)
            .await,
        0
    );
    fx.drop().await;
}

/// A TRUNCATE of a source the offers read is refused online; an offline
/// reset leaves a rebuild marker, and reads go live until the refresh.
#[tokio::test]
async fn truncating_a_source_is_an_offline_reset() {
    let Some(fx) = Fixture::new("landlistingtruncate", 4).await else {
        return;
    };
    fx.order(LAND, 1, A, 111, 5, 24 * 60 * MINUTE).await;
    fx.settle().await;
    let mut reader = fx.snapshot().await;
    assert_eq!(
        land_listing::gate(&mut reader, LAND_MAINNET, land_listing_clock(fx.now))
            .await
            .unwrap(),
        None
    );
    for table in [
        "shop.nft_order",
        "shop.trade_chain_state",
        "shop.trade_cancellations",
    ] {
        let refused = sqlx::query(sqlx::AssertSqlSafe(format!("TRUNCATE {table}")))
            .execute(&fx.pool)
            .await
            .unwrap_err()
            .to_string();
        assert!(refused.contains("offline reset"), "{table}: {refused}");
    }
    // The reader's snapshot still serves the offers its sources match.
    let (sql, args) = build_land_listing_page(
        &parse_filters(&pairs(SHAPES[0])).unwrap(),
        LAND_MAINNET,
        24,
        0,
        fx.now,
        None,
        LastSale::default(),
    );
    assert_eq!(json_rows(&mut reader, &sql, args).await.len(), 1);
    drop(reader);
    let mut reset = fx.pool.begin().await.unwrap();
    sqlx::raw_sql(
        "SET LOCAL shop.trade_listing_offline_reset = 'on'; \
         SET LOCAL shop.account_listing_offline_reset = 'on'",
    )
    .execute(&mut *reset)
    .await
    .unwrap();
    sqlx::query("TRUNCATE shop.nft_order")
        .execute(&mut *reset)
        .await
        .unwrap();
    reset.commit().await.unwrap();
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.refresh().await;
    assert_eq!(fx.offers().await.len(), 0);
    fx.compare("after the reset").await;
    fx.drop().await;
}

/// Two identical refreshes publish the same offers; a refresh that fails
/// after staging leaves the offers and the journal as they were, and the
/// retry publishes.
#[tokio::test]
async fn refreshes_publish_all_or_nothing() {
    let Some(fx) = Fixture::new("landlistingrefresh", 6).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100, 7], 10_000, day, -day)
        .await;
    fx.order(LAND, 3, A, 300, 5, day).await;
    fx.settle().await;
    let built = fx.offers().await;
    assert_eq!(built.len(), 3);
    for _ in 0..2 {
        fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
            .await;
        assert!(matches!(
            fx.refresh().await,
            Refreshed::Built {
                reason: "journal",
                ..
            }
        ));
        assert_eq!(fx.offers().await, built);
    }
    fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
        .await;
    fx.sql("DELETE FROM shop.nft_order").await;
    let failed =
        land_listing::refresh_at(&fx.pool, clock(fx.now - 10 * MINUTE), AfterStaging::Fail).await;
    assert!(failed.is_err());
    assert_eq!(
        fx.offers().await,
        built,
        "the failed refresh changed nothing"
    );
    assert_eq!(
        fx.gate().await.as_deref(),
        Some("land_journal"),
        "its entries are back"
    );
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "journal",
            ..
        }
    ));
    assert_eq!(fx.offers().await.len(), 2);
    fx.compare("retried").await;
    fx.drop().await;
}

/// A publication moves the generation only when a row changes: a row staged
/// unchanged keeps its generation, a changed or new row takes the new one,
/// and a token that lost a row is noted at it. A state built afresh sets
/// `base_generation`, so a consumer that read before it reads everything.
#[tokio::test]
async fn a_publication_moves_the_generation_of_changed_offers_only() {
    let Some(fx) = Fixture::new("landlistinggeneration", 6).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    let token3 = format!("{LAND}/3");
    fx.trade(1, A, LAND, "1", &[100, 7], 10_000, day, -day)
        .await;
    fx.order(LAND, 3, A, 300, 5, day).await;
    fx.settle().await;
    let first = fx.generations().await;
    let (g1, base) = first.state;
    assert_eq!(base, g1, "a new state starts at its own generation");
    assert_eq!(first.rows.len(), 3);
    assert!(first.rows.iter().all(|(_, g)| *g == g1));
    assert!(first.removed.is_empty());

    fx.sql("INSERT INTO shop.land_listing_dirty (kind) VALUES ('rebuild')")
        .await;
    assert_eq!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "journal",
            offers: 3
        }
    );
    assert_eq!(
        fx.generations().await,
        first,
        "nothing changed, nothing moves"
    );

    fx.sql(&format!(
        "UPDATE shop.nft_order SET price = 301 WHERE contract_address = '{LAND}' AND token_id = 3"
    ))
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.settle().await;
    let second = fx.generations().await;
    let g2 = second.state.0;
    assert!(g2 > g1, "a repriced order moves the generation");
    assert_eq!(second.state.1, base);
    for (row, g) in &second.rows {
        let expected = if row.starts_with("legacy/") { g2 } else { g1 };
        assert_eq!(*g, expected, "{row}");
    }
    assert_eq!(second.removed, vec![(token3.clone(), g2)]);
    fx.compare("a repriced order").await;

    fx.sql("DELETE FROM shop.nft_order").await;
    fx.settle().await;
    let third = fx.generations().await;
    let g3 = third.state.0;
    assert!(g3 > g2);
    assert_eq!(third.rows.len(), 2);
    assert!(
        third.rows.iter().all(|(_, g)| *g == g1),
        "the trade's rows kept theirs"
    );
    assert_eq!(third.removed, vec![(token3.clone(), g3)]);
    // What a consumer that read at g2 reads: no row past it, one removed token.
    assert!(third.rows.iter().all(|(_, g)| *g <= g2));
    fx.compare("an order removed").await;

    // The state and the rows gone by hand: the next build starts a new
    // base past every generation a consumer could hold.
    fx.sql("DELETE FROM shop.land_listing; DELETE FROM shop.land_listing_state")
        .await;
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "state",
            offers: 2
        }
    ));
    let fourth = fx.generations().await;
    assert!(fourth.state.0 > g3);
    assert_eq!(fourth.state.1, fourth.state.0);
    assert!(fourth.rows.iter().all(|(_, g)| *g == fourth.state.0));
    fx.compare("rebuilt by hand").await;
    fx.drop().await;
}

/// A legacy order moved out of the LAND registry, and a drain rebuild for a
/// takeover, reach the offers.
#[tokio::test]
async fn an_order_moved_out_and_a_takeover_reach_the_offers() {
    let Some(fx) = Fixture::new("landlistingorder", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.order(LAND, 1, A, 111, 5, day).await;
    fx.trade(3, A, LAND, "3", &[300], 20_000, day, -day).await;
    fx.settle().await;
    fx.sql(&format!(
        "UPDATE shop.nft_order SET contract_address = '{ELSEWHERE}' WHERE contract_address = '{LAND}'"
    ))
    .await;
    assert_eq!(fx.gate().await.as_deref(), Some("land_journal"));
    fx.settle().await;
    fx.compare("order moved out").await;
    // An older drain took the network over and rebuilt as version 1: reads
    // go live; this version's drain rebuilds, copies the rebuild, and the
    // refresh serves again.
    fx.sql("UPDATE shop.trade_listing_state SET predicate_version = 1, drained_at = drained_at - interval '1 hour' WHERE network = 'ethereum'")
        .await;
    assert_eq!(fx.gate().await.as_deref(), Some("legs_state"));
    trade_listing::drain(&fx.pool, ChainNet::Ethereum)
        .await
        .unwrap();
    let copied: i64 =
        sqlx::query_scalar("SELECT count(*) FROM shop.land_listing_dirty WHERE kind = 'rebuild'")
            .fetch_one(&fx.pool)
            .await
            .unwrap();
    assert_eq!(copied, 1, "the takeover's rebuild is copied");
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "journal",
            ..
        }
    ));
    fx.compare("after the takeover").await;
    fx.drop().await;
}

/// The bound: on 1,000 listed parcels (500 by trade, 500 by legacy order),
/// the gate, a first page and a page at 500 of 24, and the histogram touch
/// a bounded number of buffers; the refresh's staging is reported.
#[tokio::test]
async fn the_offers_read_a_bounded_number_of_buffers() {
    let Some(fx) = Fixture::new("landlistingio", 1000).await else {
        return;
    };
    let market = crate::market::trade_events::marketplaces(ChainNet::Ethereum)[0].0;
    fx.sql(&format!(
        "INSERT INTO shop.trades (id, network, chain_id, signature, hashed_signature, checks, signer, type, expires_at, effective_since, contract, created_at) \
         SELECT md5('t' || g)::uuid, 'ETHEREUM', 1, 's' || g, 'h' || g, '{{}}', CASE WHEN g % 2 = 1 THEN '{A}' ELSE '{B}' END, \
                'public_nft_order', '{expires}', '{effective}', '{market}', '{created}'::timestamp - make_interval(secs => g) \
         FROM generate_series(1, 1000, 2) g; \
         INSERT INTO shop.trade_assets (id, trade_id, direction, asset_type, contract_address, extra) \
         SELECT md5('s' || g)::uuid, md5('t' || g)::uuid, 'sent', 3, '{LAND}', '0x' FROM generate_series(1, 1000, 2) g; \
         INSERT INTO shop.trade_assets_erc721 (asset_id, token_id) SELECT md5('s' || g)::uuid, g::text FROM generate_series(1, 1000, 2) g; \
         INSERT INTO shop.trade_assets (id, trade_id, direction, asset_type, contract_address, extra) \
         SELECT md5('r' || g)::uuid, md5('t' || g)::uuid, 'received', 1, '{MANA}', '0x' FROM generate_series(1, 1000, 2) g; \
         INSERT INTO shop.trade_assets_erc20 (asset_id, amount) SELECT md5('r' || g)::uuid, 1000 + g FROM generate_series(1, 1000, 2) g; \
         INSERT INTO shop.trade_chain_state (trade_id, network, status, folded_block) SELECT md5('t' || g)::uuid, 'ethereum', 'open', 5 FROM generate_series(1, 1000, 2) g; \
         INSERT INTO shop.nft_order (network, contract_address, token_id, order_id, marketplace_address, status, seller, price, expires_at, created_at, updated_at, updated_block, updated_log) \
         SELECT 'ethereum', '{LAND}', g, 'o' || g, '{LEGACY_MARKET}', 'open', CASE WHEN g % 2 = 1 THEN '{A}' ELSE '{B}' END, 2000 + g, {order_expires}, {order_created} - g, {order_created} - g, 1, 0 \
         FROM generate_series(2, 1000, 2) g;",
        expires = clock(fx.now + 24 * 60 * MINUTE),
        effective = clock(fx.now - 24 * 60 * MINUTE),
        created = clock(fx.now),
        order_expires = fx.now + 24 * 60 * MINUTE,
        order_created = fx.now / 1000,
    ))
    .await;
    fx.settle().await;
    let kinds: Vec<(String, i64)> =
        sqlx::query_as("SELECT kind, count(*) FROM shop.land_listing GROUP BY 1 ORDER BY 1")
            .fetch_all(&fx.pool)
            .await
            .unwrap();
    assert_eq!(
        kinds,
        [("legacy".to_string(), 500), ("v3".to_string(), 500)]
    );
    fx.sql("VACUUM ANALYZE shop.land_listing, shop.land_listing_state, land_authz.token_right")
        .await;
    let buffers = |plan: &Value| -> u64 {
        let root = &plan[0]["Plan"];
        root["Shared Hit Blocks"].as_u64().unwrap() + root["Shared Read Blocks"].as_u64().unwrap()
    };
    let explain = |sql: String, args: sqlx::postgres::PgArguments| {
        let pool = fx.pool.clone();
        async move {
            let plan: Value = sqlx::query_scalar_with(
                sqlx::AssertSqlSafe(format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {sql}")),
                args,
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            plan
        }
    };
    let f = parse_filters(&pairs(SHAPES[0])).unwrap();
    let mut pages = Vec::new();
    for skip in [0, 500] {
        let (sql, args) = build_land_listing_page(
            &f,
            LAND_MAINNET,
            24,
            skip,
            fx.now,
            None,
            LastSale::default(),
        );
        pages.push(buffers(&explain(sql, args).await));
    }
    let (sql, args) = build_land_listing_prices(&on_sale(&f), LAND_MAINNET, fx.now, None);
    let histogram = buffers(&explain(sql, args).await);
    let mut args = sqlx::postgres::PgArguments::default();
    {
        use sqlx::Arguments;
        let (eth, _) = super::super::catalog::served_chains();
        args.add(LAND_MAINNET.network).unwrap();
        args.add(LAND_MAINNET.land_registry).unwrap();
        args.add(LAND_MAINNET.estate_registry).unwrap();
        args.add(eth).unwrap();
        args.add(clock(fx.now)).unwrap();
    }
    let gate_args = args.clone();
    let built = buffers(&explain(land_listing::gate_sql_for_tests(), args).await);
    // The journals' consumed entries, as autovacuum leaves them.
    fx.sql("VACUUM shop.trade_listing_dirty, shop.land_listing_dirty")
        .await;
    let gate_plan = explain(land_listing::gate_sql_for_tests(), gate_args).await;
    let gate = buffers(&gate_plan);
    eprintln!(
        "land listing gate: {built} buffers right after consuming 1,000 trades' entries, {gate} vacuumed"
    );
    if std::env::var("LAND_LISTING_PLANS").is_ok() {
        eprintln!("gate plan: {gate_plan}");
    }
    let (sql, args) = build_nfts_on_sale(
        &f,
        sources_for(&f),
        Some(LAND_MAINNET),
        24,
        0,
        fx.now,
        None,
        LastSale::default(),
        false,
    );
    let live = buffers(&explain(sql, args).await);
    let staging = {
        let mut tx = fx.pool.begin().await.unwrap();
        let cutoff = clock(fx.now - 10 * MINUTE);
        let plan: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {}",
            land_listing::staging_sql_for_tests()
        )))
        .bind(cutoff)
        .bind(cutoff.and_utc().timestamp_millis())
        .bind(vec![LAND.to_string(), ESTATE.to_string()])
        .bind(MANA)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.rollback().await.unwrap();
        buffers(&plan)
    };
    eprintln!(
        "land listing buffers: gate {gate}, page {} (skip 500: {}), histogram {histogram}; live page {live}; refresh staging {staging}",
        pages[0], pages[1]
    );
    assert!(gate <= 40, "the gate touches {gate} buffers");
    assert!(
        pages[0] <= 900,
        "the first page touches {} buffers",
        pages[0]
    );
    assert!(
        pages[1] <= 900,
        "a page at 500 touches {} buffers",
        pages[1]
    );
    assert!(
        histogram <= 120,
        "the histogram touches {histogram} buffers"
    );
    fx.compare("1,000 offers").await;
    fx.drop().await;
}

// The explorer map's trades on the offers (`land_map`): on a snapshot the
// gate passes they are the live read's rows, and the trades' marks name the
// rows the map reads (equal marks, equal rows) on either path.

/// A map trade row: (id, contract, token, signer, price, created ms).
type MapRow = (String, String, String, String, String, i64);

fn map_rows(trades: Vec<LandTrade>) -> Vec<MapRow> {
    let mut rows: Vec<MapRow> = trades
        .into_iter()
        .map(|t| {
            (
                t.id,
                t.contract_address,
                t.token_id,
                t.signer,
                t.price,
                t.created_at_ms,
            )
        })
        .collect();
    rows.sort();
    rows
}

fn utc(ms: i64) -> chrono::DateTime<chrono::Utc> {
    chrono::DateTime::from_timestamp_millis(ms).unwrap()
}

/// One observation of the map's trades on a fresh snapshot: the path read
/// (`None`: the offers), the rows read, today's live rows, and the marks.
#[derive(Debug)]
struct MapSeen {
    path: Option<String>,
    rows: Vec<MapRow>,
    live: Vec<MapRow>,
    marks: String,
}

/// Every observation's rows by its marks: a marks value seen twice names
/// equal rows, whatever happened between.
#[derive(Default)]
struct MarksBook {
    rows: std::collections::HashMap<String, Vec<MapRow>>,
    offers: usize,
    live: usize,
}

impl MarksBook {
    fn check(&mut self, label: &str, seen: &MapSeen) {
        assert_eq!(
            seen.rows, seen.live,
            "{label}: the map reads the live read's rows (path {:?})",
            seen.path
        );
        assert_eq!(
            seen.marks.starts_with("L."),
            seen.path.is_none(),
            "{label}: the marks name the path ({})",
            seen.marks
        );
        if seen.path.is_none() {
            self.offers += 1;
        } else {
            self.live += 1;
        }
        match self.rows.get(&seen.marks) {
            Some(rows) => assert_eq!(
                rows, &seen.rows,
                "{label}: marks {} named other rows before",
                seen.marks
            ),
            None => {
                self.rows.insert(seen.marks.clone(), seen.rows.clone());
            }
        }
    }
}

impl Fixture {
    async fn map_seen(&self, at: i64, since: Option<NaiveDateTime>) -> MapSeen {
        let mut tx = self.snapshot().await;
        let (path, rows) = land_map::for_tests::trades(&mut tx, utc(at), since).await;
        let live = land_map::for_tests::live_trades(&mut tx, utc(at), since).await;
        let marks = land_map::for_tests::trade_marks(&mut tx, utc(at), since).await;
        MapSeen {
            path,
            rows: map_rows(rows),
            live: map_rows(live),
            marks,
        }
    }

    /// Moves the Ethereum trade-events cursor's published block to `block`.
    async fn trade_cursor(&self, block: i64) {
        self.sql(&format!(
            "UPDATE shop.chain_cursor SET folded_block = {block}, fold_through = greatest(fold_through, {block}), \
                 last_block = greatest(last_block, {block}) \
             WHERE indexer = 'trade_events' AND network = 'ethereum'"
        ))
        .await;
    }
}

/// A xorshift walk, seeded, so a failure replays.
struct Walk(u64);

impl Walk {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, n: u64) -> i64 {
        i64::try_from(self.next() % n).unwrap()
    }
}

/// Random writes to the LAND trades and their sources, each refreshed or
/// not: new listings (tied creation times, two legs, a stranger's,
/// expiring or effective within the observed window), a received leg moved
/// between MANA and another token or USD-pegged MANA, sales and
/// cancellations, mirrored copies under a floor, verdicts past the
/// trade-events cursor and the cursor moved back and forth, and LAND
/// transfers. After each, at three clocks and floors: the map's rows equal
/// the live read's, on the offers whenever the gate passes, and equal marks
/// always named equal rows.
#[tokio::test]
async fn the_map_reads_the_offers_as_the_live_read_through_random_writes() {
    let Some(mut fx) = Fixture::new("landlistingmapwalk", 8).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    let mut walk = Walk(0x5eed_3a7c_91d2_4e6f);
    let mut book = MarksBook::default();
    let mut legs: Vec<(i64, usize)> = Vec::new();
    let mut next = 1;
    let accounts = [A, B, C];
    for step in 0..120 {
        let label = format!("step {step}");
        match walk.below(10) {
            0..=3 => {
                let n = next;
                next += 1;
                let (contract, token) = if walk.below(4) == 0 {
                    (ESTATE, (1 + walk.below(2)).to_string())
                } else {
                    (LAND, (1 + walk.below(8)).to_string())
                };
                let signer = accounts[usize::try_from(walk.below(3)).unwrap()];
                let amounts: Vec<i64> = (0..=walk.below(2)).map(|_| 1 + walk.below(200)).collect();
                let age = [10_000, 20_000, 30_000][usize::try_from(walk.below(3)).unwrap()];
                let expires = if walk.below(3) == 0 {
                    (1 + walk.below(25)) * MINUTE
                } else {
                    day
                };
                let effective = if walk.below(4) == 0 {
                    (1 + walk.below(25)) * MINUTE
                } else {
                    -day
                };
                fx.trade(
                    n, signer, contract, &token, &amounts, age, expires, effective,
                )
                .await;
                for i in 0..amounts.len() {
                    legs.push((n, i));
                }
            }
            4 | 5 if !legs.is_empty() => {
                let (n, i) = legs[usize::try_from(walk.below(legs.len() as u64)).unwrap()];
                let set = if walk.below(2) == 0 {
                    format!(
                        "contract_address = CASE WHEN contract_address = '{MANA}' THEN '{ELSEWHERE}' ELSE '{MANA}' END"
                    )
                } else {
                    "asset_type = 3 - asset_type".to_string()
                };
                fx.sql(&format!(
                    "UPDATE shop.trade_assets SET {set} WHERE id = md5('r{n}-{i}')::uuid"
                ))
                .await;
            }
            6 if next > 1 => {
                let n = 1 + walk.below(u64::try_from(next - 1).unwrap());
                let status = ["sold", "cancelled", "open"][usize::try_from(walk.below(3)).unwrap()];
                fx.sql(&format!(
                    "UPDATE shop.trade_chain_state SET status = '{status}' WHERE trade_id = {}",
                    trade_id(n)
                ))
                .await;
            }
            7 if next > 1 => {
                let n = 1 + walk.below(u64::try_from(next - 1).unwrap());
                fx.sql(&format!(
                    "UPDATE shop.trades SET mirrored_from = 'upstream', mirrored_at = '{}' WHERE id = {}",
                    clock(fx.now - walk.below(30) * MINUTE),
                    trade_id(n)
                ))
                .await;
            }
            8 => {
                if next > 1 && walk.below(2) == 0 {
                    let n = 1 + walk.below(u64::try_from(next - 1).unwrap());
                    fx.sql(&format!(
                        "UPDATE shop.trade_chain_state SET folded_block = {} WHERE trade_id = {}",
                        [5, 12][usize::try_from(walk.below(2)).unwrap()],
                        trade_id(n)
                    ))
                    .await;
                } else {
                    fx.trade_cursor([4, 10, 12][usize::try_from(walk.below(3)).unwrap()])
                        .await;
                }
            }
            _ => {
                let token = 1 + walk.below(8);
                let to = accounts[usize::try_from(walk.below(3)).unwrap()];
                fx.land_event(&format!(
                    "INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account) \
                     VALUES ({{block}}, 0, 1600001000 + {{block}}, '{LAND}', 'transfer', {token}, '{to}')"
                ))
                .await;
                fx.fold_and_publish().await;
            }
        }
        match walk.below(10) {
            0..=6 => {
                fx.settle().await;
            }
            7 => {
                trade_listing::drain(&fx.pool, ChainNet::Ethereum)
                    .await
                    .unwrap();
            }
            _ => {}
        }
        let later = fx.now + walk.below(25) * MINUTE + walk.below(60_000);
        let floor = Some(clock(fx.now - walk.below(30) * MINUTE));
        for (at, since) in [(fx.now, None), (later, None), (later, floor)] {
            let seen = fx.map_seen(at, since).await;
            book.check(&format!("{label} at {at} since {since:?}"), &seen);
        }
    }
    assert!(
        book.offers > 150 && book.live > 30,
        "both paths walked: {} on the offers, {} live",
        book.offers,
        book.live
    );
    fx.drop().await;
}

/// A received leg moved from MANA to another ERC-20 with the same id and
/// amount, then both journals drained and the refresh published before the
/// next poll: the offer's `map_mana` changes, so the generation moves and the
/// marks with it; and back. The same for USD-pegged MANA.
#[tokio::test]
async fn an_eligibility_flip_moves_the_map_marks_with_no_poll_between() {
    let Some(fx) = Fixture::new("landlistingmapflip", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.trade(2, A, LAND, "3", &[300], 20_000, day, -day).await;
    fx.settle().await;
    let mut book = MarksBook::default();
    let first = fx.map_seen(fx.now, None).await;
    assert_eq!(first.path, None);
    assert_eq!(first.rows.len(), 2);
    book.check("first", &first);
    let mut marks = vec![first.marks.clone()];
    for (edit, undo) in [
        (
            format!("contract_address = '{ELSEWHERE}'"),
            format!("contract_address = '{MANA}'"),
        ),
        ("asset_type = 2".to_string(), "asset_type = 1".to_string()),
    ] {
        for (set, rows) in [(edit, 1), (undo, 2)] {
            fx.sql(&format!(
                "UPDATE shop.trade_assets SET {set} WHERE id = md5('r1-0')::uuid"
            ))
            .await;
            assert!(
                matches!(fx.settle().await, Refreshed::Built { .. }),
                "{set}: published"
            );
            let seen = fx.map_seen(fx.now, None).await;
            assert_eq!(seen.path, None, "{set}");
            assert_eq!(seen.rows.len(), rows, "{set}");
            assert!(!marks.contains(&seen.marks), "{set}: the marks moved");
            book.check(&set, &seen);
            marks.push(seen.marks);
        }
    }
    fx.drop().await;
}

/// An older version publishing during a rollout (rows without `map_mana`,
/// its version on the state) sends the map live; this version's refresh
/// rebuilds and the map returns to the offers at a new generation; the
/// older one publishing again sends it live again.
#[tokio::test]
async fn an_older_writer_sends_the_map_live_until_this_version_publishes() {
    let Some(fx) = Fixture::new("landlistingmapolder", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.trade(2, A, ESTATE, "1", &[500], 20_000, day, -day).await;
    fx.settle().await;
    let mut book = MarksBook::default();
    let mut marks = Vec::new();
    for round in 0..2 {
        let ours = fx.map_seen(fx.now, None).await;
        assert_eq!(ours.path, None, "round {round}: on the offers");
        assert!(
            !marks.contains(&ours.marks),
            "round {round}: a new generation"
        );
        book.check(&format!("round {round}: ours"), &ours);
        marks.push(ours.marks);
        fx.sql(&format!(
            "UPDATE shop.land_listing SET map_mana = NULL; \
             UPDATE shop.land_listing_state SET version = {}, generation = nextval('shop.land_listing_generation')",
            land_listing::VERSION - 1
        ))
        .await;
        let older = fx.map_seen(fx.now, None).await;
        assert_eq!(older.path.as_deref(), Some("state"), "round {round}: live");
        book.check(&format!("round {round}: older"), &older);
        assert!(matches!(
            fx.refresh().await,
            Refreshed::Built {
                reason: "state",
                ..
            }
        ));
    }
    let last = fx.map_seen(fx.now, None).await;
    assert_eq!(last.path, None);
    assert!(!marks.contains(&last.marks));
    book.check("last", &last);
    fx.drop().await;
}

/// The clock and the floor change the map's rows only by crossing an
/// expiry, an effective time or a mirrored copy's time, and the marks move
/// at that very instant: not before, not after.
#[tokio::test]
async fn the_map_marks_move_at_the_instant_the_clock_or_floor_changes_the_rows() {
    let Some(fx) = Fixture::new("landlistingmapclock", 6).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, 5 * MINUTE, -day)
        .await;
    fx.trade(2, A, LAND, "3", &[300], 20_000, day, 3 * MINUTE)
        .await;
    fx.trade(3, A, LAND, "5", &[500], 30_000, day, -day).await;
    let mirrored = fx.now - 7 * MINUTE;
    fx.sql(&format!(
        "UPDATE shop.trades SET mirrored_from = 'upstream', mirrored_at = '{}' WHERE id = {}",
        clock(mirrored),
        trade_id(3)
    ))
    .await;
    fx.settle().await;
    let mut book = MarksBook::default();
    let expiry = fx.now + 5 * MINUTE;
    let effective = fx.now + 3 * MINUTE;
    let floor = |ms: i64| Some(clock(ms));
    for (what, points) in [
        (
            "expiry",
            vec![
                (expiry - 2, None),
                (expiry - 1, None),
                (expiry, None),
                (expiry + 1, None),
            ],
        ),
        (
            "effective",
            vec![
                (effective - 2, None),
                (effective - 1, None),
                (effective, None),
                (effective + 1, None),
            ],
        ),
        (
            "floor",
            vec![
                (fx.now, floor(mirrored - 1)),
                (fx.now, floor(mirrored)),
                (fx.now, floor(mirrored + 1)),
                (fx.now, floor(mirrored + 2)),
            ],
        ),
    ] {
        let mut seen = Vec::new();
        for (at, since) in points {
            let s = fx.map_seen(at, since).await;
            assert_eq!(s.path, None, "{what}");
            book.check(what, &s);
            seen.push(s);
        }
        for pair in seen.windows(2) {
            assert_eq!(
                pair[0].rows == pair[1].rows,
                pair[0].marks == pair[1].marks,
                "{what}: the marks move exactly when the rows do"
            );
        }
        assert!(
            seen.windows(2).any(|p| p[0].rows != p[1].rows),
            "{what}: the rows changed somewhere"
        );
    }
    fx.drop().await;
}

/// The trade-events cursor moved back past an offer's verdict hides it, and
/// forward past a later verdict shows it: the marks move each time.
#[tokio::test]
async fn the_trade_events_cursor_moves_the_map_marks_both_ways() {
    let Some(fx) = Fixture::new("landlistingmapcursor", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.trade(2, A, LAND, "3", &[300], 20_000, day, -day).await;
    fx.sql(&format!(
        "UPDATE shop.trade_chain_state SET folded_block = 12 WHERE trade_id = {}",
        trade_id(2)
    ))
    .await;
    fx.settle().await;
    let mut book = MarksBook::default();
    let mut previous: Option<MapSeen> = None;
    for (block, rows) in [(10, 1), (4, 0), (12, 2), (10, 1)] {
        fx.trade_cursor(block).await;
        let seen = fx.map_seen(fx.now, None).await;
        assert_eq!(seen.path, None, "cursor at {block}");
        assert_eq!(seen.rows.len(), rows, "cursor at {block}");
        if let Some(p) = &previous {
            assert_ne!(p.marks, seen.marks, "cursor at {block}");
        }
        book.check(&format!("cursor at {block}"), &seen);
        previous = Some(seen);
    }
    fx.drop().await;
}

/// The offers and their state removed and rebuilt (a new state row, a new
/// base generation) move the marks; meanwhile the map reads live.
#[tokio::test]
async fn a_rebuilt_state_moves_the_map_marks() {
    let Some(fx) = Fixture::new("landlistingmaprebuild", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.settle().await;
    let mut book = MarksBook::default();
    let before = fx.map_seen(fx.now, None).await;
    assert_eq!(before.path, None);
    book.check("before", &before);
    fx.sql("DELETE FROM shop.land_listing; DELETE FROM shop.land_listing_state")
        .await;
    let gone = fx.map_seen(fx.now, None).await;
    assert_eq!(gone.path.as_deref(), Some("state"));
    book.check("removed", &gone);
    assert!(matches!(
        fx.refresh().await,
        Refreshed::Built {
            reason: "state",
            ..
        }
    ));
    let after = fx.map_seen(fx.now, None).await;
    assert_eq!(after.path, None);
    assert_eq!(after.rows, before.rows);
    assert_ne!(after.marks, before.marks, "a new base generation");
    book.check("rebuilt", &after);
    fx.drop().await;
}

/// The map's offers read and each of its marks' probes use the partial
/// indexes of the eligible offers, so neither examines an ineligible offer.
#[tokio::test]
async fn the_map_reads_and_marks_by_the_eligible_offers_indexes() {
    let Some(fx) = Fixture::new("landlistingmapplans", 4).await else {
        return;
    };
    let day = 24 * 60 * MINUTE;
    fx.trade(1, A, LAND, "1", &[100], 10_000, day, -day).await;
    fx.settle().await;
    let mut tx = fx.snapshot().await;
    sqlx::query("SET LOCAL enable_seqscan = off")
        .execute(&mut *tx)
        .await
        .unwrap();
    let (read, marks) =
        land_map::for_tests::plans(&mut tx, utc(fx.now), Some(clock(fx.now - day))).await;
    assert!(read.contains("land_listing_map_"), "{read}");
    for index in [
        "land_listing_map_expires_idx",
        "land_listing_map_effective_idx",
        "land_listing_map_mirrored_idx",
        "land_listing_map_verdict_idx",
    ] {
        assert!(marks.contains(index), "{index}: {marks}");
    }
    drop(tx);
    fx.drop().await;
}
