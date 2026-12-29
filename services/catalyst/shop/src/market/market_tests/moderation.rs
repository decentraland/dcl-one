//! Flags on assets over the routes: an open position on a flagged asset is
//! shown by no list, count or price, comes back when the flag is cleared,
//! and stays in its maker's own signed view.

use std::future::Future;

use alloy::signers::local::PrivateKeySigner;

use super::super::moderation;
use super::*;

/// One price for each position of the fixture, which names it in any answer.
mod price {
    pub const MINT: &str = "710000000000000000001";
    pub const ITEM_TRADE: &str = "720000000000000000002";
    pub const RESALE: &str = "730000000000000000003";
    pub const ORDER: &str = "740000000000000000004";
    pub const TRADE_BID: &str = "750000000000000000005";
    pub const LEGACY_BID: &str = "760000000000000000006";
    pub const PARCEL_ORDER: &str = "770000000000000000007";
    pub const PARCEL_TRADE: &str = "780000000000000000008";
    pub const NAME_ORDER: &str = "790000000000000000009";
    pub const ANTIQUE_ORDER: &str = "610000000000000000001";
    pub const RENT: &str = "620000000000000000002";
    /// Another copy of the same item, and another item of the collection.
    pub const OTHER_COPY: &str = "630000000000000000003";
    pub const OTHER_ITEM: &str = "640000000000000000004";
    /// The other item's mint, in dollars: 6500 credits.
    pub const IN_DOLLARS: &str = "650000000000000000000";
    /// The federation log's bids, on item 3 and on the parcel, and its order,
    /// on the Ethereum item.
    pub const LOGGED_BID: &str = "660000000000000000001";
    pub const LOGGED_LAND_BID: &str = "670000000000000000002";
    pub const LOGGED_ORDER: &str = "680000000000000000003";
    pub const ALL: [&str; 17] = [
        MINT,
        ITEM_TRADE,
        RESALE,
        ORDER,
        TRADE_BID,
        LEGACY_BID,
        PARCEL_ORDER,
        PARCEL_TRADE,
        NAME_ORDER,
        ANTIQUE_ORDER,
        RENT,
        OTHER_COPY,
        OTHER_ITEM,
        IN_DOLLARS,
        LOGGED_BID,
        LOGGED_LAND_BID,
        LOGGED_ORDER,
    ];
}

const ANTIQUE: &str = "0x00000000000000000000000000000000000a11c1";
const COLLECTION: &str = "0x00000000000000000000000000000000000a11c2";

fn copy(item: u64, issued: u64) -> String {
    (alloy_primitives::U256::from(item) << 216u32 | alloy_primitives::U256::from(issued))
        .to_string()
}

fn bidder() -> PrivateKeySigner {
    PrivateKeySigner::from_bytes(&alloy_primitives::B256::repeat_byte(7)).unwrap()
}

struct Fx {
    state: SharedState,
    db: super::super::tests::support::OwnDb,
}

impl Fx {
    /// A node whose indexes publish both networks, with a position of every
    /// kind: on copy 1 of item 3 of a Polygon collection, on its copy 2, on
    /// item 4, on a parcel, on a NAME and on a copy of an Ethereum item.
    async fn new() -> Option<Self> {
        let url = serve_empty_graph().await;
        let (state, db) = state_with_the_bid_book(&url).await?;
        let pool = &db.pool;
        let maker = sf::address();
        let bidder = format!("{:#x}", bidder().address());
        for item in ["3", "4"] {
            seed_item_row(pool, COLLECTION, item, CREATOR).await;
        }
        let land = crate::land_authz::LAND_REGISTRY_MAINNET.to_lowercase();
        let estate = crate::land_authz::ESTATE_REGISTRY_MAINNET.to_lowercase();
        let names = super::super::nft_index::DCL_REGISTRAR;
        let markets =
            |net| super::super::nft_index::deployments::Deployments::mainnet(net).markets[0].0;
        let (on_ethereum, on_polygon) = (
            markets(super::super::chain_walk::ChainNet::Ethereum),
            markets(super::super::chain_walk::ChainNet::Matic),
        );
        let (first, second, other) = (copy(3, 1), copy(3, 2), copy(4, 1));
        let far = 4_102_444_800_000_i64;
        let orders = [
            ("matic", on_polygon, COLLECTION, first.as_str(), price::ORDER),
            ("matic", on_polygon, COLLECTION, second.as_str(), price::OTHER_COPY),
            ("matic", on_polygon, COLLECTION, other.as_str(), price::OTHER_ITEM),
            ("ethereum", on_ethereum, land.as_str(), "77", price::PARCEL_ORDER),
            ("ethereum", on_ethereum, names, "9", price::NAME_ORDER),
            ("ethereum", on_ethereum, ANTIQUE, "5", price::ANTIQUE_ORDER),
        ]
        .iter()
        .enumerate()
        .map(|(n, (network, market, contract, token, price))| {
            format!(
                "INSERT INTO shop.legacy_order (network, marketplace_address, order_id, contract_address, token_id, seller, price,
                     expires_at, status, created_block, created_log, created_at, updated_block, updated_log, updated_at)
                 VALUES ('{network}', '{market}', 'order-{n}', '{contract}', {token}, '{maker}', {price}, {far}, 'open', 5, {n}, 1700000000, 5, {n}, 1700000000);
                 INSERT INTO shop.nft_order (network, contract_address, token_id, order_id, marketplace_address, status, seller, price,
                     expires_at, created_at, updated_at, updated_block, updated_log)
                 VALUES ('{network}', '{contract}', {token}, 'order-{n}', '{market}', 'open', '{maker}', {price}, {far}, 1700000000, 1700000000, 5, {n});"
            )
        })
        .collect::<String>();
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
            "UPDATE shop.items SET price = {mint}, search_is_store_minter = true, urn = 'urn:decentraland:matic:collections-v2:' || contract_address || ':' || item_id
              WHERE contract_address = '{COLLECTION}' AND item_id = 3;
             INSERT INTO economy.price_snapshots (mana_usd) VALUES (0.5);
             INSERT INTO shop.mirror_state (mirror, network, source_url, last_complete_pass_at, chain_id)
             VALUES ('collections', 'ethereum', 'test', timezone('UTC', now()), 1);
             INSERT INTO shop.collections (network, contract_address, chain_id, name, creator, owner, urn, is_completed, is_approved,
                 is_editable, created_at, updated_at, reviewed_at, mirrored_at)
             VALUES ('ethereum', '{ANTIQUE}', 1, 'Antique', '{CREATOR}', '{CREATOR}', 'urn:decentraland:ethereum:collections-v1:antique',
                 true, true, false, 1, 1, 1, timezone('UTC', now()));
             INSERT INTO shop.items (network, contract_address, item_id, chain_id, item_type, urn, creator, rarity, total_supply,
                 max_supply, available, price, image, name, category, created_at, updated_at, reviewed_at, mirrored_at)
             VALUES ('ethereum', '{ANTIQUE}', 12, 1, 'wearable_v1', 'urn:decentraland:ethereum:collections-v1:antique:crown', '{CREATOR}',
                 'mythic', 1, 10, 9, 0, '', 'Crown', 'hat', 1, 1, 1, timezone('UTC', now()));
             UPDATE shop.items SET search_is_collection_approved = true;
             INSERT INTO shop.nft (network, contract_address, token_id, owner, item_id, issued_id, wearable_id, ens_subdomain, minted_block,
                 minted_at, transferred_block, transferred_log, transferred_at)
             VALUES ('matic', '{COLLECTION}', {first}, '{maker}', 3, 1, NULL, NULL, 1, 1, 1, 0, 1),
                    ('matic', '{COLLECTION}', {second}, '{maker}', 3, 2, NULL, NULL, 1, 1, 1, 1, 1),
                    ('matic', '{COLLECTION}', {other}, '{maker}', 4, 1, NULL, NULL, 1, 1, 1, 2, 1),
                    ('ethereum', '{names}', 9, '{maker}', NULL, NULL, NULL, 'alpha', 1, 1, 1, 0, 1),
                    ('ethereum', '{ANTIQUE}', 5, '{maker}', NULL, 1, 'crown', NULL, 1, 1, 1, 1, 1);
             INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block, last_block_hash, folded_block, folded_at, full_replay_started)
             VALUES ('ethereum-mainnet', '{land}', '{estate}', 100, '0x' || repeat('0', 64), 100, timezone('UTC', now()), true);
             INSERT INTO land_authz.token_right (token_address, token_id, owner, x, y, updated_block, updated_log)
             VALUES ('{land}', 77, '{maker}', 0, 77, 1, 0);
             INSERT INTO land_authz.authz_event (block_number, log_index, block_time, token_address, kind, token_id, account)
             VALUES (1, 0, 1, '{land}', 'transfer', 77, '{maker}');
             INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, last_block_hash, fold_through, folded_block, folded_at, full_history, chain_id)
             VALUES ('sales', 'matic', 1, 100, '0x' || repeat('0', 64), 100, 100, timezone('UTC', now()), true, 137),
                    ('sales', 'ethereum', 1, 100, '0x' || repeat('0', 64), 100, 100, timezone('UTC', now()), true, 1),
                    ('rentals', 'ethereum', 1, 100, '0x' || repeat('0', 64), 100, 100, timezone('UTC', now()), true, 1);
             INSERT INTO shop.chain_checkpoint (indexer, network, block_number, block_hash, block_time)
             VALUES ('sales', 'matic', 100, '0x' || repeat('0', 64), 0), ('sales', 'ethereum', 100, '0x' || repeat('0', 64), 0);
             INSERT INTO shop.worker_progress (worker, scope, position, ceiling, key_position, key_ceiling)
             VALUES ('ethereum_bid_history', 1, 100, 100, ARRAY[NULL, '0'], ARRAY['100', '0x' || repeat('0', 64)]);
             {orders}
             INSERT INTO shop.nft_bid (network, contract_address, token_id, bidder, bid_id, seller, price, expires_at, status, created_block,
                 created_log_index, created_at, updated_block, updated_log_index, updated_at)
             VALUES ('matic', '{COLLECTION}', {first}, '{bidder}', '0x' || repeat('b', 64), '{maker}', {legacy_bid}, 4102444800, 'open', 5, 9, 5, 5, 9, 5);
             INSERT INTO shop.fed_actions (signature_hash, kind, signer, item_id, price, expires_at, signed_at, message_payload)
             VALUES ('logged-bid', 'bid', '{bidder}', '0x' || upper(substr('{COLLECTION}', 3)) || '-03', {logged_bid}, 4102444800, 1, '{{}}'),
                    ('logged-land-bid', 'bid', '{bidder}', '{land}-77', {logged_land_bid}, 4102444800, 1, '{{}}'),
                    ('logged-order', 'order', '{maker}', '{ANTIQUE}-crown', {logged_order}, 4102444800, 1, '{{}}')",
            mint = price::MINT,
            legacy_bid = price::LEGACY_BID,
            logged_bid = price::LOGGED_BID,
            logged_land_bid = price::LOGGED_LAND_BID,
            logged_order = price::LOGGED_ORDER,
        )))
        .execute(pool)
        .await
        .unwrap();
        let mana = |chain: i64, value: &str| Asset {
            asset_type: 1,
            contract: listings::mana_token(chain).unwrap().into(),
            value: value.into(),
        };
        let nft = |contract: &str, token: &str| Asset {
            asset_type: 3,
            contract: contract.into(),
            value: token.into(),
        };
        let minted = |item: &str| Asset {
            asset_type: 4,
            contract: COLLECTION.into(),
            value: item.into(),
        };
        let mut dollars = mana(137, price::IN_DOLLARS);
        dollars.asset_type = crate::types::ASSET_TYPE_USD_PEGGED_MANA;
        for (network, chain, kind, signer, sent, received) in [
            (
                "MATIC",
                137,
                "public_nft_order",
                maker.as_str(),
                nft(COLLECTION, &first),
                mana(137, price::RESALE),
            ),
            (
                "MATIC",
                137,
                "public_item_order",
                CREATOR,
                minted("3"),
                mana(137, price::ITEM_TRADE),
            ),
            (
                "MATIC",
                137,
                "public_item_order",
                CREATOR,
                minted("4"),
                dollars,
            ),
            (
                "MATIC",
                137,
                "bid",
                bidder.as_str(),
                mana(137, price::TRADE_BID),
                nft(COLLECTION, &first),
            ),
            (
                "ETHEREUM",
                1,
                "public_nft_order",
                maker.as_str(),
                nft(&land, "77"),
                mana(1, price::PARCEL_TRADE),
            ),
        ] {
            insert_trade_on(pool, network, chain, kind, signer, sent, received).await;
        }
        let rental = crate::rentals::index::tests::seed_listing(
            pool,
            &land,
            "77",
            ["0", "0", "0"],
            &format!("0x{}", "1".repeat(130)),
            &maker,
            crate::rentals::signature::rentals_contract(1).unwrap(),
        )
        .await;
        sqlx::query(
            "UPDATE signatures.rental_periods SET price_per_day = $2::numeric WHERE rental_id = $1",
        )
        .bind(rental)
        .bind(price::RENT)
        .execute(pool)
        .await
        .unwrap();
        super::super::trade_events::tests::publish_cursors(pool).await;
        super::super::owned_items::test_support::publish(
            pool,
            &super::super::chain_walk::ChainNet::ALL,
            true,
            Duration::ZERO,
        )
        .await;
        for network in ["matic", "ethereum"] {
            publish_bids(pool, network).await;
        }
        // One sale of each item: the trending feeds rank them.
        let sold = |block, item| {
            let (net, now) = (
                super::super::chain_walk::ChainNet::Matic,
                chrono::Utc::now(),
            );
            signal_sale(
                net,
                block,
                now.timestamp() - 60,
                "store",
                COLLECTION,
                item,
                "1",
            )
        };
        publish_sales(pool, &[sold(6, "3"), sold(7, "4")]).await;
        Some(Self { state, db })
    }

    /// Runs `read` as a node that knows its flags does.
    async fn seeing<T>(&self, read: impl Future<Output = T>) -> T {
        let mut conn = self.db.pool.acquire().await.unwrap();
        let view = moderation::view_on(&mut conn).await.unwrap();
        drop(conn);
        moderation::with_view(view, read).await
    }

    async fn answer(&self, uri: &str) -> (StatusCode, Value) {
        let router = if uri.starts_with("/lambdas") || uri.starts_with("/v1/trades") {
            super::super::router(self.state.clone())
        } else if uri.starts_with("/v1/rental") {
            use crate::rentals::{Settings, State, router};
            let settings = Settings {
                writes_enabled: true,
            };
            router(Arc::new(State::new(
                self.db.pool.clone(),
                None,
                settings,
                None,
            )))
        } else {
            market_router(self.state.clone())
        };
        let (status, body) = self.seeing(get(router, uri)).await;
        (status, body)
    }

    async fn shown(&self, uri: &str) -> Shown {
        let (status, body) = self.answer(uri).await;
        Shown::of(status, &body)
    }

    /// The signed activity of `signer`.
    async fn activity(&self, signer: &PrivateKeySigner) -> (StatusCode, Value) {
        let now = chrono::Utc::now().timestamp_millis().to_string();
        let signed = r#"{"signer":"dcl:marketplace"}"#;
        let headers =
            sf::signed_headers_by(signer, "get", "/v1/activity", signed, true, &now).await;
        let uri = format!("/v1/activity?address={:#x}", signer.address());
        let request = call(
            market_router(self.state.clone()),
            "GET",
            &uri,
            headers,
            None,
        );
        let (status, body) = self.seeing(request).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        (status, body)
    }

    /// The operator's call on `kind` `id` of `contract`.
    async fn flag(&self, method: &str, network: &str, contract: &str, kind: &str, id: &str) {
        let uri = format!("/v1/admin/moderation/assets/{network}/{contract}/{kind}/{id}");
        let (status, body) = call(
            market_router(self.state.clone()),
            method,
            &uri,
            bearer("s3cr3t"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
    }
}

/// What an answer shows: the positions, by price, and its count.
#[derive(Clone, Debug, PartialEq)]
struct Shown {
    status: StatusCode,
    prices: Vec<&'static str>,
    count: Option<i64>,
}

impl Shown {
    fn of(status: StatusCode, body: &Value) -> Self {
        let text = body.to_string();
        let count = [
            &body["total"],
            &body["totalAmount"],
            &body["data"]["count"],
            &body["data"]["total"],
        ]
        .into_iter()
        .find_map(|n| n.as_i64().or_else(|| n.as_str()?.parse().ok()));
        let prices = price::ALL.into_iter().filter(|price| {
            text.contains(price) || *price == price::IN_DOLLARS && text.contains(":6500")
        });
        Self {
            status,
            prices: prices.collect(),
            count,
        }
    }
}

/// The flags of the table below: each name, the asset, and the positions it
/// takes off the market.
fn flags() -> [(&'static str, [String; 4], &'static [&'static str]); 6] {
    let asset = |network: &str, contract: &str, kind: &str, id: &str| {
        [network, contract, kind, id].map(str::to_lowercase)
    };
    [
        (
            "item",
            asset("matic", COLLECTION, "item", "3"),
            &[
                price::MINT,
                price::ITEM_TRADE,
                price::RESALE,
                price::ORDER,
                price::TRADE_BID,
                price::LEGACY_BID,
                price::OTHER_COPY,
                price::LOGGED_BID,
            ],
        ),
        (
            "other",
            asset("matic", COLLECTION, "item", "4"),
            &[price::OTHER_ITEM, price::IN_DOLLARS],
        ),
        (
            "copy",
            asset("matic", COLLECTION, "token", &copy(3, 1)),
            &[
                price::RESALE,
                price::ORDER,
                price::TRADE_BID,
                price::LEGACY_BID,
            ],
        ),
        (
            "parcel",
            asset(
                "ethereum",
                crate::land_authz::LAND_REGISTRY_MAINNET,
                "token",
                "77",
            ),
            &[
                price::PARCEL_ORDER,
                price::PARCEL_TRADE,
                price::RENT,
                price::LOGGED_LAND_BID,
            ],
        ),
        (
            "name",
            asset(
                "ethereum",
                super::super::nft_index::DCL_REGISTRAR,
                "token",
                "9",
            ),
            &[price::NAME_ORDER],
        ),
        (
            "crown",
            asset("ethereum", ANTIQUE, "item", "12"),
            &[price::ANTIQUE_ORDER, price::LOGGED_ORDER],
        ),
    ]
}

/// Every public read of a position, and the flags on what it shows.
fn reads() -> Vec<(String, &'static [&'static str])> {
    let (maker, first) = (sf::address(), copy(3, 1));
    let land = crate::land_authz::LAND_REGISTRY_MAINNET.to_lowercase();
    let of = |path: &str| {
        path.replace("{C}", COLLECTION)
            .replace("{T}", &first)
            .replace("{MAKER}", &maker)
            .replace("{CREATOR}", CREATOR)
            .replace("{LAND}", &land)
            .replace("{ANTIQUE}", ANTIQUE)
    };
    let every: &'static [&'static str] = &["item", "other", "copy", "parcel", "name", "crown"];
    let reads: &[(&str, &'static [&'static str])] = &[
        ("/v1/orders", every),
        ("/v1/orders?network=ETHEREUM", &["parcel", "name", "crown"]),
        ("/v1/orders?contractAddress={C}", &["item", "other", "copy"]),
        (
            "/v1/orders?contractAddress={C}&tokenId={T}",
            &["item", "copy"],
        ),
        ("/v1/orders?contractAddress={C}&itemId=3", &["item", "copy"]),
        ("/v1/orders?owner={MAKER}", every),
        ("/v1/orders/open-by-items?item={C}-3", &["item", "copy"]),
        ("/v1/bids", &["item", "copy"]),
        (
            "/v1/bids?contractAddress={C}&tokenId={T}",
            &["item", "copy"],
        ),
        ("/v1/bids?seller={MAKER}", &["item", "copy"]),
        (
            "/v1/nfts?contractAddress={C}&tokenId={T}",
            &["item", "copy"],
        ),
        (
            "/v1/nfts?contractAddress={C}&isOnSale=true",
            &["item", "other", "copy"],
        ),
        ("/v1/nfts?contractAddress={LAND}&tokenId=77", &["parcel"]),
        ("/v1/nfts?owner={MAKER}", every),
        ("/v1/nfts?owner={MAKER}&isOnSale=true", every),
        (
            "/v1/nfts?category=wearable&isOnSale=true",
            &["item", "other", "copy", "crown"],
        ),
        (
            "/v1/nfts?category=wearable&isOnSale=true&sortBy=cheapest",
            &["item", "other", "copy", "crown"],
        ),
        ("/v1/nfts?category=ens&isOnSale=true", &["name"]),
        ("/v1/nfts?category=parcel", &["parcel"]),
        ("/v1/nfts?category=parcel&isOnSale=true", &["parcel"]),
        ("/v1/nfts?category=parcel&isOnRent=true", &["parcel"]),
        ("/v1/nfts?isOnSale=true", every),
        ("/v1/items?contractAddress={C}&itemId=3", &["item"]),
        ("/v1/items?contractAddress={C}", &["item", "other"]),
        ("/v1/items?isOnSale=true", &["item", "other"]),
        ("/v1/catalog", &["item", "other", "copy", "crown"]),
        (
            "/v1/catalog?isOnSale=true&sortBy=cheapest",
            &["item", "other", "copy", "crown"],
        ),
        (
            "/v1/catalog?contractAddress={C}&itemId=3",
            &["item", "copy"],
        ),
        (
            "/v2/catalog?isOnSale=true",
            &["item", "other", "copy", "crown"],
        ),
        (
            "/v2/catalog?contractAddress={C}&itemId=3",
            &["item", "copy"],
        ),
        ("/v2/catalog?contractAddress={ANTIQUE}", &["crown"]),
        ("/v3/catalog/shop", &["other"]),
        ("/v3/catalog/legacy", &["item"]),
        ("/v3/catalog/unified", &["item", "other"]),
        ("/v3/catalog/unified?groupBy=item", &["item", "other"]),
        ("/v3/catalog/items", &["item", "other"]),
        (
            "/v3/catalog/related?contractAddress={C}&itemId=4",
            &["item"],
        ),
        (
            "/v3/catalog/related?contractAddress={C}&itemId=3",
            &["other"],
        ),
        ("/v3/catalog/trending", &["item", "other"]),
        ("/v3/catalog/suggested", &["item", "other"]),
        ("/v3/catalog/importable?seller={CREATOR}", &["item"]),
        ("/v3/catalog/importable?seller={MAKER}", &["item", "copy"]),
        ("/v1/trendings", &["item", "other"]),
        ("/v1/trades", &["item", "other", "copy", "parcel"]),
        ("/v1/prices?category=wearable", &["item"]),
        ("/v1/prices?category=parcel", &["parcel"]),
        ("/v1/prices?category=ens", &["name"]),
        ("/lambdas/users/{MAKER}/names", &["name"]),
        ("/lambdas/users/{MAKER}/lands", &["parcel"]),
        ("/v1/rentals-listings", &["parcel"]),
        ("/v1/rentals-listings?lessor={MAKER}", &["parcel"]),
        ("/v1/rental-listings/prices", &["parcel"]),
        ("/v1/federation/bids", &["item", "parcel"]),
        ("/v1/federation/orders", &["crown"]),
    ];
    reads
        .iter()
        .map(|(path, flags)| (of(path), *flags))
        .collect()
}

#[tokio::test]
async fn a_flag_takes_every_open_position_off_each_answer_until_it_is_cleared() {
    let Some(fx) = Fx::new().await else { return };
    each_answer_follows_the_flags(&fx).await;
    fx.db.drop().await;
}

/// The same where the stored summaries answer: they keep every position, so
/// they are built once. The listing legs answer some reads whatever
/// `TRADE_LISTING_LEGS_READS` says, so both of its settings are read.
#[tokio::test]
async fn a_flag_takes_every_open_position_off_the_stored_summaries() {
    let Some(fx) = Fx::new().await else { return };
    let pool = &fx.db.pool;
    super::super::trade_listing::drain_all(pool).await.unwrap();
    super::super::land_listing::refresh(pool).await.unwrap();
    super::super::item_offer::refresh(pool).await.unwrap();
    let epoch = super::super::account_listing::build(pool).await.unwrap();
    super::super::account_listing::activate(pool, epoch)
        .await
        .unwrap();
    each_answer_follows_the_flags(&fx).await;
    let _live = super::super::trade_listing::test_support::reads_on(false);
    each_answer_follows_the_flags(&fx).await;
    // Each summary answered: without its rows its positions are gone.
    let v2 = "/v2/catalog?isOnSale=true";
    let account = "/v1/nfts?category=wearable&isOnSale=true";
    for (table, uris, of) in [
        (
            "shop.trade_listing_legs",
            &[v2][..],
            &[price::ITEM_TRADE, price::RESALE, price::IN_DOLLARS][..],
        ),
        (
            "shop.item_offer",
            &["/v3/catalog/unified?groupBy=item"],
            &[price::MINT],
        ),
        (
            "shop.land_listing",
            &["/v1/nfts?category=parcel&isOnSale=true"],
            &[price::PARCEL_ORDER],
        ),
        (
            "shop.account_listing_token",
            &[account, v2],
            &[price::ORDER, price::ANTIQUE_ORDER],
        ),
    ] {
        let mut before = Vec::new();
        for uri in uris {
            before.push(fx.shown(uri).await);
        }
        sqlx::query(sqlx::AssertSqlSafe(format!("DELETE FROM {table}")))
            .execute(pool)
            .await
            .unwrap();
        for (uri, before) in uris.iter().zip(before) {
            let after = fx.shown(uri).await;
            assert!(
                before.prices.iter().any(|p| of.contains(p))
                    && !after.prices.iter().any(|p| of.contains(p)),
                "{table} {uri}: {before:?} then {after:?}"
            );
        }
    }
    fx.db.drop().await;
}

/// Each public answer shows the positions on an asset before its flag, none
/// of them with it but still the others, and the same again once the flag is
/// cleared.
async fn each_answer_follows_the_flags(fx: &Fx) {
    let mut before = Vec::new();
    for (uri, _) in reads() {
        before.push(fx.shown(&uri).await);
    }
    let mut wrong = Vec::new();
    for price in price::ALL {
        if !before.iter().any(|shown| shown.prices.contains(&price)) {
            wrong.push(format!("no answer shows {price}"));
        }
    }
    for (name, [network, contract, kind, id], gone) in flags() {
        fx.flag("PUT", &network, &contract, &kind, &id).await;
        for ((uri, hidden_by), before) in reads().iter().zip(&before) {
            if !hidden_by.contains(&name) {
                if before.prices.iter().any(|p| gone.contains(p)) {
                    wrong.push(format!("{name} {uri}: {before:?} is not in the list"));
                }
                continue;
            }
            let with = fx.shown(uri).await;
            let mut kept = before.prices.iter().filter(|p| !gone.contains(p));
            let ok = with.status == StatusCode::OK
                && with != *before
                && !with.prices.iter().any(|p| gone.contains(p))
                && kept.all(|p| with.prices.contains(p));
            if !ok {
                wrong.push(format!("{name} {uri}: {before:?} then {with:?}"));
            }
        }
        fx.flag("DELETE", &network, &contract, &kind, &id).await;
    }
    for ((uri, _), before) in reads().iter().zip(&before) {
        let after = fx.shown(uri).await;
        if after != *before {
            wrong.push(format!("cleared {uri}: {before:?} then {after:?}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// A node that reads LAND and NAMEs from the marketplace subgraph: a flagged
/// token stays on every list, without its order, until the flag is cleared.
#[tokio::test]
async fn a_token_of_the_subgraph_stays_listed_without_its_order_while_flagged() {
    let Some(mut fx) = Fx::new().await else {
        return;
    };
    let maker = sf::address();
    let land = crate::land_authz::LAND_REGISTRY_MAINNET.to_lowercase();
    let names = super::super::nft_index::DCL_REGISTRAR;
    let token = |category: &str, contract: &str, id: &str, price: &str| {
        json!({
            "id": format!("{contract}-{id}"), "tokenId": id, "contractAddress": contract, "category": category,
            "image": "", "createdAt": "1", "updatedAt": "1", "soldAt": "0", "transferredAt": "1", "name": format!("token {id}"),
            "owner": { "address": maker }, "ens": { "subdomain": format!("name{id}") },
            "parcel": { "x": "0", "y": id, "data": null, "estate": null },
            "activeOrder": {
                "id": format!("order-{id}"), "marketplaceAddress": "0xm", "category": category, "nftAddress": contract,
                "tokenId": id, "owner": maker, "buyer": null, "price": price, "status": "open", "blockNumber": "1",
                "expiresAt": "4102444800000", "createdAt": "1700000000", "updatedAt": "1700000000",
            },
        })
    };
    let graph = FakeGraph::new();
    graph.set(
        "nfts",
        vec![
            token("parcel", &land, "77", price::PARCEL_ORDER),
            token("parcel", &land, "78", price::OTHER_COPY),
            token("ens", names, "9", price::NAME_ORDER),
            token("ens", names, "10", price::OTHER_ITEM),
        ],
    );
    let mut settings = fx.state.settings.clone();
    settings.market.indexes.nft_enabled = false;
    settings.marketplace_subgraph_url = Some(serve_graph(graph).await);
    fx.state = Arc::new(super::super::MarketplaceState::new(
        fx.db.pool.clone(),
        crate::http::Outbound::for_tests(),
        settings,
    ));
    fx.state.test_allow_loopback.store(true, Ordering::Relaxed);
    // Without its cursor the LAND index is not published.
    sqlx::query("DELETE FROM land_authz.index_cursor")
        .execute(&fx.db.pool)
        .await
        .unwrap();
    let parcels = [
        "/v1/nfts?category=parcel".to_owned(),
        format!("/v1/nfts?contractAddress={land}&tokenId=77"),
        format!("/v1/nfts?owner={maker}&category=parcel"),
        format!("/lambdas/users/{maker}/lands"),
    ];
    let names = [
        "/v1/nfts?category=ens".to_owned(),
        format!("/v1/nfts?owner={maker}&category=ens"),
        format!("/v1/users/{maker}/names"),
        format!("/lambdas/users/{maker}/names"),
    ];
    let mut wrong = Vec::new();
    for (name, [network, contract, kind, id], gone) in flags() {
        let uris = match name {
            "parcel" => &parcels,
            "name" => &names,
            _ => continue,
        };
        for uri in uris {
            let before = fx.shown(uri).await;
            fx.flag("PUT", &network, &contract, &kind, &id).await;
            let (status, body) = fx.answer(uri).await;
            let with = Shown::of(status, &body);
            fx.flag("DELETE", &network, &contract, &kind, &id).await;
            let mut kept = before.clone();
            kept.prices.retain(|price| !gone.contains(price));
            let listed = body.to_string().contains(&format!("\"tokenId\":\"{id}\""));
            if kept == before || with != kept || !listed || fx.shown(uri).await != before {
                wrong.push(format!("{uri}: {before:?} then {body}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    fx.db.drop().await;
}

/// A collection the subgraph alone knows. Its item 3 is flagged in the tests.
const PAGED: &str = "0x00000000000000000000000000000000000a11c3";

/// Row `n` of the subgraph's list, the newest and cheapest first, a copy of
/// `item`. One with `expired` ran out since the subgraph's filter began.
fn listed(n: usize, item: u64, expired: bool) -> Value {
    let mut row = json!({
        "id": format!("row-{n:04}"), "nftAddress": PAGED, "tokenId": copy(item, n as u64), "price": (1_000 + n).to_string(),
        "status": "open", "expiresAt": "4102444800000", "createdAt": (1_700_000_000 - n).to_string(),
        "updatedAt": "1700000000", "marketplaceAddress": "0xm", "bidAddress": "0xb", "blockchainId": "1",
        "owner": sf::address(), "seller": sf::address(), "bidder": format!("{:#x}", bidder().address()),
    });
    if expired {
        row["expiresAtAfterFilter"] = json!("1700000000000");
    }
    row
}

impl Fx {
    /// A node that reads its orders and bids from the Polygon subgraph, with
    /// nothing memoized.
    async fn on_subgraph(&mut self, graph: &Arc<FakeGraph>) {
        let mut settings = self.state.settings.clone();
        settings.market.indexes.nft_enabled = false;
        settings.matic_collections_subgraph_url = Some(serve_graph(graph.clone()).await);
        self.state = Arc::new(super::super::MarketplaceState::new(
            self.db.pool.clone(),
            crate::http::Outbound::for_tests(),
            settings,
        ));
        self.state
            .test_allow_loopback
            .store(true, Ordering::Relaxed);
        graph.requests.lock().unwrap().clear();
    }
}

fn row_ids(rows: &Value) -> Vec<String> {
    let id = |row: &Value| row["id"].as_str().unwrap().to_owned();
    rows.as_array().unwrap().iter().map(id).collect()
}

/// The pages of a subgraph's orders and bids follow each other without a gap
/// whatever they leave out, and one that leaves nothing out asks the subgraph
/// for its rows and its count alone, an expired row on it included.
#[tokio::test]
async fn the_pages_of_a_subgraph_skip_no_row_over_a_flag() {
    let Some(mut fx) = Fx::new().await else {
        return;
    };
    let (graph, pool) = (FakeGraph::new(), fx.db.pool.clone());
    let rows = |flagged: &[usize], count: usize| -> Vec<Value> {
        let item = |n| if flagged.contains(&n) { 3 } else { 4 };
        (0..count).map(|n| listed(n, item(n), n == 4)).collect()
    };
    let flagged = [1, 2, 13, 24];
    let mut read = async |entity: &'static str, offset: usize| {
        fx.on_subgraph(&graph).await;
        let (page, at) = match entity {
            "orders" => ("first=10&skip", "/data"),
            _ => ("limit=10&offset", "/data/results"),
        };
        let uri = format!("/v1/{entity}?contractAddress={PAGED}&network=MATIC&{page}={offset}");
        let (status, body) = fx.answer(&uri).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        let total = ["/total", "/data/total"]
            .iter()
            .find_map(|at| body.pointer(at))
            .map(|n| n.to_string().replace('"', ""));
        let asked = graph.requests.lock().unwrap().len();
        (row_ids(body.pointer(at).unwrap()), total.unwrap(), asked)
    };
    for entity in ["orders", "bids"] {
        graph.set(entity, rows(&flagged, 25));
        let (ids, total, asked) = read(entity, 0).await;
        assert_eq!(total, "25", "{entity}: count before flagging");
        assert_eq!((ids.len(), asked), (9, 2), "{entity}: {ids:?}");

        super::super::moderation::tests::flag(&pool, "matic", PAGED, "item", "3").await;
        // Row 4 expired: the pages leave it out as they do with no flag.
        let shown: Vec<_> = (0..25)
            .filter(|n| *n != 4 && !flagged.contains(n))
            .map(|n| format!("row-{n:04}"))
            .collect();
        let mut pages = Vec::new();
        for offset in [0, 10, 20] {
            let (ids, total, asked) = read(entity, offset).await;
            assert!(asked <= 3, "{entity} {offset}: {asked} requests");
            if offset == 20 {
                assert_eq!(total, "21", "{entity}: the count of the last page");
            }
            pages.push(ids);
        }
        assert_eq!(pages.concat(), shown, "{entity}");

        // Past a run of flagged rows longer than a page of the subgraph.
        let run: Vec<_> = (0..3_000).collect();
        graph.set(entity, rows(&run, 3_005));
        let (ids, _, asked) = read(entity, 0).await;
        let after: Vec<_> = (3_000..3_005).map(|n| format!("row-{n:04}")).collect();
        assert_eq!(ids, after, "{entity}");
        // The first page, four of 1000, and the count's four.
        assert_eq!(asked, 9, "{entity}");
        super::super::moderation::tests::clear(&pool, PAGED).await;
    }
    fx.db.drop().await;
}

/// The cheapest open orders of a contract leave a flagged one out before the
/// window is cut, not after.
#[tokio::test]
async fn a_flagged_order_takes_no_place_among_the_cheapest() {
    let Some(mut fx) = Fx::new().await else {
        return;
    };
    let graph = FakeGraph::new();
    let row = |n| listed(n, if n < 2 { 3 } else { 4 }, false);
    graph.set("orders", (0..4).map(row).collect());
    let uri = format!("/v1/orders/open-by-items?item={PAGED}-4&perContract=2");
    super::super::moderation::tests::flag(&fx.db.pool, "matic", PAGED, "item", "3").await;
    fx.on_subgraph(&graph).await;
    let (status, body) = fx.answer(&uri).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(row_ids(&body["data"]), ["row-0002", "row-0003"]);
    fx.db.drop().await;
}

/// A seller's activity reads on past a page with flagged bids in it.
#[tokio::test]
async fn the_bids_a_seller_received_do_not_end_at_a_flag() {
    let Some(mut fx) = Fx::new().await else {
        return;
    };
    let graph = FakeGraph::new();
    let row = |n| listed(n, if n % 10 == 7 { 3 } else { 4 }, false);
    graph.set("bids", (0..130).map(row).collect());
    super::super::moderation::tests::flag(&fx.db.pool, "matic", PAGED, "item", "3").await;
    fx.on_subgraph(&graph).await;
    let (_, body) = fx.activity(&sf::wallet()).await;
    let received: Vec<_> = row_ids(&body["data"])
        .into_iter()
        .filter_map(|id| Some(id.strip_prefix("bid_received:row-")?.to_owned()))
        .collect();
    let shown: Vec<_> = (0..130)
        .filter(|n| n % 10 != 7)
        .map(|n| format!("{n:04}"))
        .collect();
    assert_eq!(received, shown);
    fx.db.drop().await;
}

/// A collection is on sale while the store sells an item of it: the field and
/// the filter follow the flags, but not the one of a copy, nor where nothing
/// was in stock.
#[tokio::test]
async fn a_collection_is_on_sale_while_an_item_of_it_is() {
    let Some(fx) = Fx::new().await else { return };
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "UPDATE shop.items SET search_is_store_minter = true WHERE contract_address = '{COLLECTION}';
         UPDATE shop.collections SET search_is_store_minter = true WHERE contract_address = '{COLLECTION}'"
    )))
    .execute(&fx.db.pool)
    .await
    .unwrap();
    let on_sale = async || {
        let uri = format!("/v1/collections?contractAddress={COLLECTION}");
        let (status, body) = fx.answer(&uri).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let field = body["data"][0]["isOnSale"].as_bool().unwrap();
        let (_, filtered) = fx.answer(&format!("{uri}&isOnSale=true")).await;
        let listed = filtered["data"].as_array().unwrap().len();
        assert_eq!(filtered["total"], json!(listed), "{filtered}");
        assert_eq!(listed == 1, field, "the filter and the field agree");
        field
    };
    assert!(on_sale().await);
    fx.flag("PUT", "matic", COLLECTION, "token", &copy(3, 1))
        .await;
    fx.flag("PUT", "matic", COLLECTION, "item", "3").await;
    assert!(on_sale().await, "item 4 is left");
    let stock = async |item: &str, available: i32| {
        sqlx::query("UPDATE shop.items SET available = $3 WHERE contract_address = $1 AND item_id = $2::text::numeric")
            .bind(COLLECTION)
            .bind(item)
            .bind(available)
            .execute(&fx.db.pool)
            .await
            .unwrap();
    };
    stock("4", 0).await;
    assert!(!on_sale().await, "the only item in stock is flagged");
    stock("3", 0).await;
    assert!(on_sale().await, "a sold-out collection reads as before");
    stock("3", 1).await;
    fx.flag("DELETE", "matic", COLLECTION, "item", "3").await;
    assert!(on_sale().await);
    fx.db.drop().await;
}

/// A bid of the federation log on a flagged item is not accepted, and nothing
/// is logged; the feeds for peers keep the bid.
#[tokio::test]
async fn a_logged_bid_on_a_flagged_item_is_not_accepted() {
    use crate::fed::test_support::sign;
    let Some(fx) = Fx::new().await else { return };
    let owner = sf::wallet();
    let accept = async |bid: &str| {
        let now = chrono::Utc::now();
        let message = super::super::federation::BidAccept {
            bid_signature_hash: bid.to_owned(),
            signed_at: now.timestamp(),
        };
        let signed = sign(
            &owner,
            crate::fed::domains::market(),
            message,
            now.timestamp(),
        );
        let path = "/v1/federation/bid/accept";
        let at = now.timestamp_millis().to_string();
        let headers = sf::signed_headers_by(&owner, "post", path, "{}", true, &at).await;
        let body = serde_json::to_value(&signed).unwrap();
        call(
            market_router(fx.state.clone()),
            "POST",
            path,
            headers,
            Some(body),
        )
        .await
    };
    let accepted = async || {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.fed_actions WHERE kind = 'accept'")
            .fetch_one(&fx.db.pool)
            .await
            .unwrap()
    };
    fx.flag("PUT", "matic", COLLECTION, "item", "3").await;
    let refused = json!({ "ok": false, "message": "This item is not available for purchase." });
    assert_eq!(accept("logged-bid").await, (StatusCode::FORBIDDEN, refused));
    assert_eq!(accepted().await, 0);
    let (_, feed) = fx.answer("/federation/market/changes").await;
    assert!(feed.to_string().contains(price::LOGGED_BID), "{feed}");

    fx.flag("DELETE", "matic", COLLECTION, "item", "3").await;
    let (status, body) = accept("logged-bid").await;
    assert_eq!((status, accepted().await), (StatusCode::OK, 1), "{body}");
    fx.db.drop().await;
}

/// A flag on a parcel and one on the Estate that holds it are two flags.
#[tokio::test]
async fn a_parcel_and_its_estate_are_flagged_apart() {
    use super::super::moderation::{refuse_on_pool, tests::flag};
    use crate::types::{AssetId, ChainId, EvmAddress};
    let Some(fx) = Fx::new().await else { return };
    let (land, estate) = (
        crate::land_authz::LAND_REGISTRY_MAINNET.to_lowercase(),
        crate::land_authz::ESTATE_REGISTRY_MAINNET.to_lowercase(),
    );
    sqlx::query(
        "INSERT INTO land_authz.estate_land (land_token_id, estate_token_id, updated_block, updated_log) VALUES (77, 5, 5, 0)",
    )
    .execute(&fx.db.pool)
    .await
    .unwrap();
    let refused = async |contract: &str, id: u64| {
        let contract = EvmAddress::parse(contract).unwrap();
        let asset = AssetId::token(ChainId(1), contract, alloy_primitives::U256::from(id));
        refuse_on_pool(&fx.db.pool, [asset]).await.is_err()
    };
    let both = async || (refused(&land, 77).await, refused(&estate, 5).await);
    flag(&fx.db.pool, "ethereum", &land, "token", "77").await;
    assert_eq!(both().await, (true, false));
    super::super::moderation::tests::clear(&fx.db.pool, &land).await;
    flag(&fx.db.pool, "ethereum", &estate, "token", "5").await;
    assert_eq!(both().await, (false, true));
    fx.db.drop().await;
}

/// A kept page of the catalogue is not answered past a flag another process
/// wrote.
#[tokio::test]
async fn a_kept_catalogue_page_follows_the_flags() {
    let Some(mut fx) = Fx::new().await else {
        return;
    };
    let mut settings = fx.state.settings.clone();
    settings.market.catalog_cache_ttl = Duration::from_secs(60);
    fx.state = Arc::new(super::super::MarketplaceState::new(
        fx.db.pool.clone(),
        crate::http::Outbound::for_tests(),
        settings,
    ));
    // A page is kept only where the collections index holds the catalogue.
    sqlx::raw_sql(
        "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, last_block_hash, full_history, chain_id, folded_block, folded_at)
         VALUES ('collections', 'matic', 1, 100, '0x' || repeat('0', 64), true, 137, 100, timezone('UTC', now()));
         INSERT INTO shop.collection_projection (network, owned_at, projected_through, pending, generation)
         VALUES ('matic', timezone('UTC', now()), 100, 0, 1)",
    )
    .execute(&fx.db.pool)
    .await
    .unwrap();
    let uri = "/v1/catalog?network=MATIC";
    let before = fx.shown(uri).await;
    let [(_, _, gone), ..] = flags();
    assert!(before.prices.iter().any(|p| gone.contains(p)), "{before:?}");
    sqlx::query("UPDATE shop.items SET name = 'Renamed'")
        .execute(&fx.db.pool)
        .await
        .unwrap();
    let kept = fx.answer(uri).await.1.to_string();
    assert!(!kept.contains("Renamed"), "the page is kept: {kept}");

    super::super::moderation::tests::flag(&fx.db.pool, "matic", COLLECTION, "item", "3").await;
    let with = fx.shown(uri).await.prices;
    assert!(!with.iter().any(|p| gone.contains(p)), "{with:?}");
    assert!(with.contains(&price::OTHER_ITEM), "{with:?}");
    super::super::moderation::tests::clear(&fx.db.pool, COLLECTION).await;
    assert_eq!(fx.shown(uri).await, before);
    fx.db.drop().await;
}

/// A signed trade answers by its id, flagged or not.
#[tokio::test]
async fn a_trade_on_a_flagged_asset_answers_by_its_id() {
    let Some(fx) = Fx::new().await else { return };
    super::super::moderation::tests::flag(&fx.db.pool, "matic", COLLECTION, "item", "3").await;
    let id: String = sqlx::query_scalar("SELECT id::text FROM shop.trades WHERE type = 'public_item_order' ORDER BY created_at LIMIT 1")
        .fetch_one(&fx.db.pool)
        .await
        .unwrap();
    let (status, trade) = fx.answer(&format!("/v1/trades/{id}")).await;
    assert_eq!(status, StatusCode::OK, "{trade}");
    assert_eq!(trade["data"]["id"], json!(id));
    fx.db.drop().await;
}

/// The map's marks move with a flag, and a build that continues the last one
/// reads the orders whole then, since the flagged order's row did not change.
#[tokio::test]
async fn the_map_follows_a_flag_on_a_parcel() {
    use super::super::land_map::{LandMarketGeneration, land_market_marks, land_market_since};
    let Some(fx) = Fx::new().await else { return };
    let land = crate::land_authz::LAND_REGISTRY_MAINNET.to_lowercase();
    let estate = crate::land_authz::ESTATE_REGISTRY_MAINNET.to_lowercase();
    let now = chrono::Utc::now();
    let build = async |held: Option<LandMarketGeneration>| {
        let mut tx = fx
            .db
            .pool
            .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .await
            .unwrap();
        let marks = land_market_marks(&fx.state, &mut tx, 1, &land, &estate, now, None)
            .await
            .unwrap()
            .marks;
        let read = land_market_since(&fx.state, &mut tx, 1, &land, &estate, now, held.as_ref())
            .await
            .unwrap();
        let rows = &read.rows;
        let count = (rows.orders.len(), rows.trades.len(), rows.rentals.len());
        (marks, read.complete, count, read.generation)
    };
    // A second parcel with an order alone: only the flags tell of its change.
    sqlx::raw_sql(
        "INSERT INTO shop.nft_order (network, contract_address, token_id, order_id, marketplace_address, status, seller, price,
             expires_at, created_at, updated_at, updated_block, updated_log)
         SELECT network, contract_address, 78, 'order-78', marketplace_address, status, seller, price,
             expires_at, created_at, updated_at, updated_block, updated_log
         FROM shop.nft_order WHERE network = 'ethereum' AND token_id = 77",
    )
    .execute(&fx.db.pool)
    .await
    .unwrap();
    let (marks, _, count, generation) = build(None).await;
    assert_eq!(count, (2, 1, 1));
    let (same, complete, count, _) = build(Some(generation)).await;
    assert_eq!((same == marks, complete, count), (true, false, (0, 1, 1)));
    super::super::moderation::tests::flag(&fx.db.pool, "ethereum", &land, "token", "78").await;
    let (one, complete, count, generation) = build(Some(generation)).await;
    assert_eq!((complete, count), (true, (1, 1, 1)));
    assert_ne!(one, marks);

    fx.flag("PUT", "ethereum", &land, "token", "77").await;
    let (flagged, complete, count, held) = build(Some(generation)).await;
    assert_eq!((complete, count), (true, (0, 0, 0)));
    assert_ne!(flagged, one);

    fx.flag("DELETE", "ethereum", &land, "token", "77").await;
    let (cleared, complete, count, _) = build(Some(held)).await;
    assert_eq!((complete, count), (true, (1, 1, 1)));
    assert_ne!(cleared, flagged);
    fx.db.drop().await;
}

/// The operator's calls: the bearer and the data switch gate them as every
/// other one, an asset the node does not hold is no target, a repeated flag
/// keeps the last reason, and each change is recorded.
#[tokio::test]
async fn an_operator_flags_lists_and_clears_an_asset() {
    let Some(fx) = Fx::new().await else { return };
    let land = crate::land_authz::LAND_REGISTRY_MAINNET;
    let admin = async |method: &str, path: &str, token: HeaderMap, body: Option<Value>| {
        let uri = format!("/v1/admin/moderation/assets{path}");
        call(market_router(fx.state.clone()), method, &uri, token, body).await
    };
    let item = format!("/matic/{COLLECTION}/item/3");
    for (method, path) in [
        ("GET", ""),
        ("PUT", item.as_str()),
        ("DELETE", item.as_str()),
    ] {
        for token in [HeaderMap::new(), bearer("nope")] {
            let (status, body) = admin(method, path, token, None).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {body}");
        }
    }
    for (path, code) in [
        (
            format!("/polygon/{COLLECTION}/item/3"),
            StatusCode::BAD_REQUEST,
        ),
        (
            format!("/matic/{COLLECTION}/order/3"),
            StatusCode::BAD_REQUEST,
        ),
        ("/matic/0x12/item/3".into(), StatusCode::BAD_REQUEST),
        (
            format!("/matic/{COLLECTION}/item/0x3"),
            StatusCode::BAD_REQUEST,
        ),
        (
            format!("/matic/{COLLECTION}/item/99"),
            StatusCode::NOT_FOUND,
        ),
        (
            format!("/matic/{COLLECTION}/token/3"),
            StatusCode::NOT_FOUND,
        ),
        (format!("/matic/{land}/token/77"), StatusCode::NOT_FOUND),
    ] {
        let (status, body) = admin("PUT", &path, bearer("s3cr3t"), None).await;
        assert_eq!(status, code, "{path}: {body}");
    }

    for reason in ["first", "second"] {
        let typed = format!(
            "/matic/{}/item/3",
            COLLECTION.to_uppercase().replace("0X", "0x")
        );
        let (status, body) = admin(
            "PUT",
            &typed,
            bearer("s3cr3t"),
            Some(json!({ "reason": reason })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body,
            json!({ "ok": true, "network": "matic", "contract_address": COLLECTION, "kind": "item", "asset_id": "3" })
        );
    }
    for path in [
        format!("/ethereum/{land}/token/77"),
        format!("/ethereum/{ANTIQUE}/item/12"),
    ] {
        let (status, body) = admin("PUT", &path, bearer("s3cr3t"), None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
    }
    let (_, body) = admin("GET", "", bearer("s3cr3t"), None).await;
    assert_eq!(body["data"].as_array().unwrap().len(), 3, "{body}");
    let (_, body) = admin(
        "GET",
        &format!("?contract={COLLECTION}"),
        bearer("s3cr3t"),
        None,
    )
    .await;
    let flags = body["data"].as_array().unwrap();
    assert_eq!(flags.len(), 1, "{body}");
    assert_eq!(
        (
            &flags[0]["asset_id"],
            &flags[0]["reason"],
            &flags[0]["flagged_by"]
        ),
        (&json!("3"), &json!("second"), &json!("admin-token"))
    );
    let crown: Option<String> = sqlx::query_scalar(
        "SELECT wearable_id FROM shop.moderated_assets WHERE contract_address = $1",
    )
    .bind(ANTIQUE)
    .fetch_one(&fx.db.pool)
    .await
    .unwrap();
    assert_eq!(crown.as_deref(), Some("crown"));

    for removed in [true, false] {
        let (status, body) = admin("DELETE", &item, bearer("s3cr3t"), None).await;
        assert_eq!(
            (status, &body["removed"]),
            (StatusCode::OK, &json!(removed)),
            "{body}"
        );
    }
    let recorded: Vec<(String, String, Value)> = sqlx::query_as(
        "SELECT action, target_hash, detail FROM shop.admin_audit \
         WHERE action LIKE 'asset_flag.%' AND target_kind = 'item' AND target_hash LIKE 'matic:%' ORDER BY id",
    )
    .fetch_all(&fx.db.pool)
    .await
    .unwrap();
    let target = format!("matic:{COLLECTION}:3");
    assert_eq!(
        recorded,
        [
            (
                "asset_flag.set".into(),
                target.clone(),
                json!({ "reason": "first" })
            ),
            (
                "asset_flag.set".into(),
                target.clone(),
                json!({ "reason": "second" })
            ),
            ("asset_flag.clear".into(), target, json!({})),
        ]
    );

    let mut settings = fx.state.settings.clone();
    settings.data_writes_enabled = false;
    let off = Arc::new(super::super::MarketplaceState::new(
        fx.db.pool.clone(),
        crate::http::Outbound::for_tests(),
        settings,
    ));
    let uri = format!("/v1/admin/moderation/assets{item}");
    for method in ["PUT", "DELETE"] {
        let (status, body) = call(
            market_router(off.clone()),
            method,
            &uri,
            bearer("s3cr3t"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{method}: {body}");
    }
    fx.db.drop().await;
}

/// Without the nft index nothing tells the copies of an Ethereum item, nor
/// whether a token exists: such a flag is refused and nothing is written. The
/// other assets are flagged as before, and a flag can always be cleared.
#[tokio::test]
async fn a_flag_that_needs_the_nft_index_waits_for_it() {
    let Some(fx) = Fx::new().await else { return };
    fx.flag("PUT", "ethereum", ANTIQUE, "item", "12").await;
    sqlx::query("DELETE FROM shop.chain_cursor WHERE indexer = 'nft' AND network = 'ethereum'")
        .execute(&fx.db.pool)
        .await
        .unwrap();
    fx.flag("DELETE", "ethereum", ANTIQUE, "item", "12").await;
    let land = crate::land_authz::LAND_REGISTRY_MAINNET;
    for (network, contract, kind, id, code) in [
        (
            "ethereum",
            ANTIQUE,
            "item",
            "12",
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        (
            "ethereum",
            ANTIQUE,
            "token",
            "6",
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        ("matic", COLLECTION, "token", "6", StatusCode::NOT_FOUND),
        ("matic", COLLECTION, "item", "3", StatusCode::OK),
        ("ethereum", ANTIQUE, "token", "5", StatusCode::OK),
        ("ethereum", land, "token", "77", StatusCode::OK),
    ] {
        let uri = format!("/v1/admin/moderation/assets/{network}/{contract}/{kind}/{id}");
        let router = market_router(fx.state.clone());
        let (status, body) = call(router, "PUT", &uri, bearer("s3cr3t"), None).await;
        assert_eq!(status, code, "{uri}: {body}");
        if code == StatusCode::SERVICE_UNAVAILABLE {
            assert_eq!(body["source"], "nft-index", "{body}");
        }
        let written: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM shop.moderated_assets WHERE contract_address = lower($1) AND kind = $2",
        )
        .bind(contract)
        .bind(kind)
        .fetch_one(&fx.db.pool)
        .await
        .unwrap();
        assert_eq!(written, i64::from(code == StatusCode::OK), "{uri}");
    }
    fx.db.drop().await;
}

/// A maker still finds their hidden positions in their own signed activity,
/// from where they cancel them: a seller their listings, a bidder their bids,
/// a lessor the rental listing the lists leave out. A bid the seller received
/// is hidden from them as from everybody.
#[tokio::test]
async fn a_maker_keeps_their_hidden_positions_in_their_signed_activity() {
    let Some(fx) = Fx::new().await else { return };
    let activity = async |signer: &PrivateKeySigner| {
        let (status, body) = fx.activity(signer).await;
        Shown::of(status, &body).prices
    };
    let (seller, bidder) = (sf::wallet(), bidder());
    let listed = [
        price::RESALE,
        price::ORDER,
        price::PARCEL_ORDER,
        price::PARCEL_TRADE,
        price::OTHER_COPY,
    ];
    let bids = [price::TRADE_BID, price::LEGACY_BID];
    let has = |shown: &[&str], wanted: &[&str]| wanted.iter().all(|p| shown.contains(p));
    let sellers = activity(&seller).await;
    let bidders = activity(&bidder).await;
    assert!(
        has(&sellers, &listed) && has(&sellers, &bids),
        "{sellers:?}"
    );
    assert!(has(&bidders, &bids), "{bidders:?}");
    assert!(!has(&sellers, &[price::RENT]), "{sellers:?}");

    fx.flag("PUT", "matic", COLLECTION, "item", "3").await;
    let land = crate::land_authz::LAND_REGISTRY_MAINNET;
    fx.flag("PUT", "ethereum", land, "token", "77").await;
    assert_eq!(activity(&bidder).await, bidders);
    let with = activity(&seller).await;
    assert!(has(&with, &listed), "{with:?}");
    assert!(has(&with, &[price::RENT]), "{with:?}");
    assert!(!with.iter().any(|p| bids.contains(p)), "{with:?}");
    fx.db.drop().await;
}
