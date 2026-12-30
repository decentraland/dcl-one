//! A read that names creators and no contracts reads only the open trades that
//! can sell an item of theirs (`ReadScope::Narrow`), and `/v3/catalog/shop`
//! only those of its listing type. The three feed builders against their
//! oracles over every open trade ([`compare_all`]), with a contract that holds
//! items of two creators, a creator of items on both networks, an address that
//! holds another creator's item on each network, resales by a wallet that
//! created neither, a MANA listing and a MANA resale, a store row and a creator
//! stored in mixed case; with the trades read live, from the listing legs, and
//! with journaled trades beside them.

use super::discounted_scope_parity::{compare_all, total};
use super::items_by_keys_parity::seed_ethereum_item;
use super::*;
use crate::market::chain_walk::ChainNet;
use crate::market::{market_tests, owned_items, trade_events, trade_listing};
use sqlx::PgPool;
use std::time::Duration;

/// Items of both creators.
const SHARED: &str = "0x00000000000000000000000000000000000000e1";
/// One item on each network: by [`OTHER`] on Polygon, by [`CREATOR`] on Ethereum.
const THEIRS: &str = "0x00000000000000000000000000000000000000e2";
/// One item, by [`CREATOR`], stored in mixed case.
const MIXED_CASE: &str = "0x00000000000000000000000000000000000000e3";
const CREATOR: &str = "0xcccccccccccccccccccccccccccccccccccccccc";
const OTHER: &str = "0xdddddddddddddddddddddddddddddddddddddddd";
const USD: &str = "5000000000000000000";
/// Token 1 of item 1: the item is the token's high bits.
const TOKEN_OF_ITEM_1: &str = "105312291668557186697918027683670432318895095400549111254310977537";

const QUERIES: [&str; 32] = [
    "creator=0xcccccccccccccccccccccccccccccccccccccccc",
    "creator=0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC&sortBy=name",
    "creator=0xdddddddddddddddddddddddddddddddddddddddd",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc,0xdddddddddddddddddddddddddddddddddddddddd",
    "creator=0x0000000000000000000000000000000000000001",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&listingType=primary",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&listingType=secondary",
    "creator=0xdddddddddddddddddddddddddddddddddddddddd&listingType=primary&sortBy=cheapest",
    "creator=0xdddddddddddddddddddddddddddddddddddddddd&listingType=secondary&sortBy=most_expensive",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&includeLegacySecondary=true",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&includeLegacySecondary=true&listingType=secondary",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&source=native",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&source=native&listingType=secondary",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&source=legacy",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&sortBy=cheapest&first=1&skip=1",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&discounted=true",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&discounted=true&listingType=primary",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&discounted=false",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&contractAddress=0x00000000000000000000000000000000000000e1",
    "creator=0xdddddddddddddddddddddddddddddddddddddddd&contractAddress=0x00000000000000000000000000000000000000e1&listingType=primary",
    "creator=0xdddddddddddddddddddddddddddddddddddddddd&contractAddress=0x00000000000000000000000000000000000000e3&listingType=primary",
    "",
    "listingType=primary",
    "listingType=secondary",
    "contractAddress=0x00000000000000000000000000000000000000e1",
    "contractAddress=0x00000000000000000000000000000000000000e1&listingType=primary",
    "contractAddress=0x00000000000000000000000000000000000000e1&listingType=secondary",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&network=ETHEREUM",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&network=ETHEREUM&listingType=primary",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&network=ETHEREUM&listingType=secondary",
    "creator=0xcccccccccccccccccccccccccccccccccccccccc&network=MATIC",
    "creator=0xdddddddddddddddddddddddddddddddddddddddd&network=ETHEREUM",
];

async fn seed(pool: &PgPool) {
    trade_events::tests::publish_cursors(pool).await;
    owned_items::test_support::publish(pool, &ChainNet::ALL, false, Duration::ZERO).await;
    for (contract, item, creator) in [
        (SHARED, "0", CREATOR),
        (SHARED, "1", OTHER),
        (SHARED, "2", CREATOR),
        (SHARED, "3", CREATOR),
        (THEIRS, "0", OTHER),
        (MIXED_CASE, "0", CREATOR),
    ] {
        market_tests::seed_item_row(pool, contract, item, creator).await;
    }
    seed_ethereum_item(pool, THEIRS, "0").await;
    market_tests::item_listing(pool, "ETHEREUM", 1, THEIRS, "0", USD).await;
    market_tests::backed_ethereum_wearable(pool, THEIRS, "1", "0").await;
    for (contract, item) in [
        (SHARED, "0"),
        (SHARED, "1"),
        (THEIRS, "0"),
        (MIXED_CASE, "0"),
    ] {
        market_tests::item_listing(pool, "MATIC", 137, contract, item, USD).await;
    }
    let mana_order = market_tests::item_listing(pool, "MATIC", 137, SHARED, "2", USD).await;
    for (contract, token) in [
        (SHARED, "1"),
        (SHARED, "2"),
        (SHARED, TOKEN_OF_ITEM_1),
        (THEIRS, "1"),
    ] {
        market_tests::backed_resale(pool, "matic", 137, contract, token).await;
    }
    sqlx::query(
        "UPDATE shop.trade_assets a SET asset_type = 1 WHERE a.direction = 'received' AND (a.trade_id = $1::uuid \
            OR EXISTS (SELECT FROM shop.trade_assets sent JOIN shop.trade_assets_erc721 e ON e.asset_id = sent.id \
                       WHERE sent.trade_id = a.trade_id AND sent.contract_address = $2 AND e.token_id = '2'))",
    )
    .bind(&mana_order)
    .bind(SHARED)
    .execute(pool)
    .await
    .unwrap();
    for update in [
        "UPDATE shop.items SET search_is_collection_approved = true",
        "UPDATE shop.items SET search_is_store_minter = true, price = 2000000000000000000 WHERE item_id = 3",
        "UPDATE shop.items SET creator = '0xCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCc' \
         WHERE contract_address = '0x00000000000000000000000000000000000000e3'",
    ] {
        sqlx::query(update).execute(pool).await.unwrap();
    }
}

#[tokio::test]
async fn a_read_of_creators_reads_the_rows_of_every_open_trade() {
    let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
        return;
    };
    let clock = FeedClock::unbounded();
    seed(&pool).await;
    // The legs are not built yet: every trade is read live.
    let live = compare_all(&pool, clock, &QUERIES).await;
    let of = |feed: &str, query: usize| total(&live, &format!("{feed} | {}", QUERIES[query]));
    // Items 0 (listed, resold), 2 (a MANA listing) and 3 (a store row) of the
    // shared contract, the mixed case one, and the Ethereum one (listed, resold).
    assert_eq!(of("items", 0), 5, "{live:?}");
    assert_eq!(of("listings", 0), 7, "{live:?}");
    assert_eq!(of("shop", 0), 5, "{live:?}");
    assert_eq!(of("shop", 1), 5, "{live:?}");
    assert_eq!(of("shop", 2), 4, "{live:?}");
    assert_eq!(of("shop", 3), 9, "{live:?}");
    assert_eq!(of("items", 4), 0, "{live:?}");
    assert_eq!(of("shop", 5), 3, "{live:?}");
    assert_eq!(of("shop", 6), 2, "{live:?}");
    assert_eq!(of("listings", 9), 8, "the MANA resale: {live:?}");
    for (query, on_network) in [(27, 2), (28, 1), (29, 1), (30, 5), (31, 0)] {
        assert_eq!(of("listings", query), on_network, "{}", QUERIES[query]);
    }
    // The legs, built, read the same rows.
    trade_listing::drain_all(&pool).await.unwrap();
    assert_eq!(compare_all(&pool, clock, &QUERIES).await, live);
    // Trades written since the drain are read live beside the legs.
    market_tests::item_listing(&pool, "MATIC", 137, SHARED, "3", USD).await;
    market_tests::backed_resale(&pool, "matic", 137, MIXED_CASE, "1").await;
    market_tests::backed_ethereum_wearable(&pool, THEIRS, "2", "0").await;
    let beside = compare_all(&pool, clock, &QUERIES).await;
    assert_eq!(
        total(&beside, &format!("shop | {}", QUERIES[0])),
        8,
        "{beside:?}"
    );
}
