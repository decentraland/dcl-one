//! The chain reads of one quote request, counted at a stub endpoint.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::routing::post;
use tower::ServiceExt;

use super::*;
use crate::outfits::testkit::{Wallet, scratch_wallet, signed_headers_with};

const COLLECTION: &str = "0x000000000000000000000000000000000000c0de";
const CREATOR: &str = "0x00000000000000000000000000000000000000c1";

/// A JSON-RPC endpoint of one chain that keeps the method of every request.
#[derive(Default)]
struct Endpoint {
    /// The chain it says it serves.
    chain_id: AtomicU64,
    asked: parking_lot::Mutex<Vec<String>>,
    /// Never answers `eth_chainId`.
    unnamed: AtomicBool,
    /// Never answers anything else.
    silent: AtomicBool,
    /// How many of the next requests of each method end in HTTP 500, or of
    /// every method for "".
    failing: parking_lot::Mutex<HashMap<String, usize>>,
    /// Takes a second to fail.
    slow: AtomicBool,
    /// The wallet holds none of the chain's own money.
    no_gas_money: AtomicBool,
    name_taken: AtomicBool,
    /// Who owns every token on Sepolia, once a test sells one.
    seller: parking_lot::Mutex<Option<alloy_primitives::Address>>,
}

impl Endpoint {
    /// How often `method` was asked, or every read but `eth_chainId` for "".
    fn count(&self, method: &str) -> usize {
        self.asked
            .lock()
            .iter()
            .filter(|m| match method {
                "" => *m != "eth_chainId",
                _ => *m == method,
            })
            .count()
    }

    /// Whether this request of `method` ends in HTTP 500.
    fn fails(&self, method: &str) -> bool {
        let mut failing = self.failing.lock();
        ["", method].into_iter().any(|m| {
            failing.get_mut(m).is_some_and(|left| {
                let fails = *left > 0;
                *left = left.saturating_sub(1);
                fails
            })
        })
    }
}

async fn answer(State(node): State<Arc<Endpoint>>, Json(request): Json<Value>) -> Response {
    let method = request["method"].as_str().unwrap().to_string();
    node.asked.lock().push(method.clone());
    if node.fails(&method) {
        if node.slow.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let quiet = if method == "eth_chainId" {
        &node.unnamed
    } else {
        &node.silent
    };
    if quiet.load(Ordering::SeqCst) {
        std::future::pending::<()>().await;
    }
    let result = match method.as_str() {
        "eth_chainId" => format!("{:#x}", node.chain_id.load(Ordering::SeqCst)),
        "eth_gasPrice" => "0x3b9aca00".into(),
        "eth_estimateGas" => "0x30d40".into(),
        "eth_getBalance" if node.no_gas_money.load(Ordering::SeqCst) => "0x0".into(),
        "eth_getBalance" => "0xde0b6b3a7640000".into(),
        "eth_call" if node.chain_id.load(Ordering::SeqCst) == crate::types::ChainId::SEPOLIA.0 => {
            let call = &request["params"][0];
            let pins: Value = serde_json::from_str(include_str!("../evm/addresses.json")).unwrap();
            let contracts = &pins["sepolia"];
            let target = call["to"].as_str().unwrap();
            let is = |key: &str| target.eq_ignore_ascii_case(contracts[key].as_str().unwrap());
            let data = call["data"].as_str().unwrap();
            if data.starts_with("0x6352211e")
                && let Some(seller) = *node.seller.lock()
            {
                let owner = json!(format!("0x{:0>64}", hex::encode(seller)));
                return Json(json!({ "jsonrpc": "2.0", "id": request["id"], "result": owner }))
                    .into_response();
            }
            let value = if is("DCLRegistrar") {
                assert!(data.starts_with("0x6352211e")); // ownerOf(uint256)
                u128::from(node.name_taken.load(Ordering::SeqCst))
            } else if is("DCLControllerV2") {
                assert_eq!(
                    data,
                    format!(
                        "0x{}",
                        hex::encode(&alloy_primitives::keccak256("PRICE()")[..4])
                    )
                );
                100_000_000_000_000_000_000
            } else {
                assert!(is("MANAToken"));
                200_000_000_000_000_000_000
            };
            format!("0x{value:064x}")
        }
        "eth_call" => format!("0x{:064x}", 5_000_000_000_000_000_000u64),
        other => panic!("unexpected {other}"),
    };
    Json(json!({ "jsonrpc": "2.0", "id": request["id"], "result": result })).into_response()
}

/// A node with ten store mints of 1 MANA at 0.5 USD, reading `chain_id`
/// through its own stub endpoint.
async fn node(chain_id: u64) -> Option<(SharedState, Arc<Endpoint>)> {
    let pool = crate::db::scratch::isolated_pool(4).await?;
    for sql in [
        "INSERT INTO economy.price_snapshots (mana_usd) VALUES (0.5)".to_string(),
        "INSERT INTO shop.mirror_state (mirror, network, source_url, last_complete_pass_at) VALUES ('items','matic','fixture',timezone('UTC',now())), ('collections','matic','fixture',timezone('UTC',now()))".into(),
        format!("INSERT INTO shop.collections (network,contract_address,chain_id,name,creator,owner,urn,is_completed,is_approved,is_editable,created_at,updated_at,reviewed_at,mirrored_at) VALUES ('matic','{COLLECTION}',137,'Quoted','{CREATOR}','{CREATOR}','urn:quoted',true,true,false,0,0,0,now())"),
        format!("INSERT INTO shop.items (network,contract_address,item_id,chain_id,item_type,urn,creator,rarity,total_supply,max_supply,available,price,name,category,search_is_store_minter,search_is_collection_approved,created_at,updated_at,reviewed_at,mirrored_at) SELECT 'matic','{COLLECTION}',n,137,'wearable_v2','urn:quoted:'||n,'{CREATOR}','common',0,10,10,1000000000000000000,'Hat','hat',true,true,0,0,0,now() FROM generate_series(0,9) n"),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(sql)).execute(&pool).await.unwrap();
    }
    let endpoint = Arc::new(Endpoint {
        chain_id: chain_id.into(),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let stub = Router::new()
        .route("/", post(answer))
        .with_state(endpoint.clone());
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let http = crate::http::Outbound::for_tests().allowing_private_hosts();
    let market = Arc::new(crate::market::MarketplaceState::new(
        pool.clone(),
        http.clone(),
        crate::market::Settings::for_tests(),
    ));
    let rentals = Arc::new(crate::rentals::State::new(
        pool.clone(),
        None,
        crate::rentals::Settings {
            writes_enabled: false,
        },
        None,
    ));
    let state = Arc::new(super::super::State::with_venues(
        pool,
        http,
        market,
        rentals,
        super::super::Settings {
            writes_enabled: true,
            ..Default::default()
        },
        if chain_id == crate::types::ChainId::SEPOLIA.0 {
            super::super::venues::Book::testnet(|id| (id == chain_id).then(|| url.clone()))
        } else {
            super::super::venues::Book::production(|id| (id == chain_id).then(|| url.clone()))
        },
    ));
    Some((state, endpoint))
}

#[tokio::test]
async fn sepolia_only_quotes_registration_in_mana_and_distinguishes_taken_names() {
    use crate::types::{ChainId, NameLabel};
    let Some((state, endpoint)) = node(ChainId::SEPOLIA.0).await else {
        return;
    };
    let pins: Value = serde_json::from_str(include_str!("../evm/addresses.json")).unwrap();
    let contracts = &pins["sepolia"];
    let label = NameLabel::parse("PixelGolf").unwrap();
    let line = json!({
        "asset": { "chainId": ChainId::SEPOLIA, "contract": contracts["DCLRegistrar"],
            "token": { "kind": "token", "tokenId": label.token_id().to_string() } },
        "listing": { "name": label.as_str() }
    });
    let free = offers(&state, vec![line.clone()]).await.remove(0);
    assert_eq!(free["eligibility"]["allowed"], json!(["mana"]), "{free}");
    assert_eq!(free["quotes"].as_array().unwrap().len(), 1);
    let mana = &free["mana"];
    assert_eq!(mana["chainId"], ChainId::SEPOLIA.0);
    assert_eq!(mana["amount"], "100000000000000000000");
    assert_eq!(mana["executable"], true, "{free}");
    assert_eq!(mana["nativeGasRequired"], true);
    for (field, key) in [
        (&mana["call"]["to"], "DCLControllerV2"),
        (&mana["allowance"]["spender"], "DCLControllerV2"),
        (&mana["allowance"]["token"], "MANAToken"),
    ] {
        assert_eq!(field, &contracts[key].as_str().unwrap().to_lowercase());
    }
    assert_eq!(mana["allowance"]["amount"], mana["amount"]);
    endpoint.name_taken.store(true, Ordering::SeqCst);
    let taken = offers(&state, vec![line]).await.remove(0);
    assert_eq!(taken["refusal"]["code"], "nameTaken", "{taken}");
}

/// Whether this process is the test's own child, serving Sepolia and Amoy. The served pair is
/// process-wide, so the test runs again in a process of its own and mainnet's tests keep theirs.
fn on_a_testnet_node(test: &str) -> bool {
    const CHILD: &str = "CATALYST_SEPOLIA_QUOTE_TEST_CHILD";
    if std::env::var_os(CHILD).is_some() {
        crate::market::catalog::install_served_chains(&crate::market::chain_walk::IndexSettings {
            chain_id_ethereum: crate::market::listings::ETHEREUM_SEPOLIA,
            chain_id_matic: crate::market::listings::MATIC_AMOY,
            ..Default::default()
        });
        return true;
    }
    let path = format!("{}::{test}", module_path!());
    let path = path.trim_start_matches(concat!(env!("CARGO_CRATE_NAME"), "::"));
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", path, "--nocapture"])
        .env(CHILD, "1")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&result.stdout);
    assert!(
        result.status.success() && stdout.contains("1 passed"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&result.stderr)
    );
    false
}

#[tokio::test]
async fn sepolia_quotes_a_wearable_and_a_used_name_in_its_own_mana_only() {
    use crate::market::listings::{self, ETHEREUM_SEPOLIA, test_support};
    use crate::types::ChainId;
    if !on_a_testnet_node("sepolia_quotes_a_wearable_and_a_used_name_in_its_own_mana_only") {
        return;
    }
    let Some((state, endpoint)) = node(ChainId::SEPOLIA.0).await else {
        return;
    };
    let pins: Value = serde_json::from_str(include_str!("../evm/addresses.json")).unwrap();
    let contracts = &pins["sepolia"];
    *endpoint.seller.lock() = Some(test_support::signer().address());
    let v3 = listings::offchain_marketplace_v3(ETHEREUM_SEPOLIA).unwrap();
    for contract in [
        &contracts["ExclusiveMasksCollection"],
        &contracts["DCLRegistrar"],
    ] {
        let mut trade = test_support::signed_trade_on(ETHEREUM_SEPOLIA, &v3);
        trade.sent[0].contract_address = contract.as_str().unwrap().to_lowercase();
        test_support::sign(&mut trade, &v3);
        let id = listings::insert_trade(&state.pool, &trade, "ETHEREUM", v3.address)
            .await
            .unwrap();
        let line = json!({
            "asset": { "chainId": ChainId::SEPOLIA, "contract": contract,
                "token": { "kind": "token", "tokenId": "42" } },
            "listing": { "tradeId": id }
        });
        let offer = offers(&state, vec![line]).await.remove(0);
        assert_eq!(offer["eligibility"]["allowed"], json!(["mana"]), "{offer}");
        assert_eq!(offer["sale"], "secondary");
        let mana = &offer["mana"];
        assert_eq!(mana["chainId"], ChainId::SEPOLIA.0, "{offer}");
        assert_eq!(mana["amount"], "1000");
        assert_eq!(mana["nativeGasRequired"], true);
        assert_eq!(mana["call"]["to"], v3.address);
        assert_eq!(mana["allowance"]["spender"], v3.address);
        assert_eq!(
            mana["allowance"]["token"],
            contracts["MANAToken"].as_str().unwrap().to_lowercase()
        );
        for name in ["signature", "receivesMana", "sellerOwnsToken"] {
            let checks = mana["checks"].as_array().unwrap();
            let check = checks.iter().find(|c| c["name"] == name).unwrap();
            assert_eq!(check["ok"], true, "{check}");
        }
    }
}

/// A listing signed for Sepolia's paused marketplace gets no price: buying it
/// could only fail, after the buyer had paid for a MANA approval.
#[tokio::test]
async fn sepolia_prices_no_listing_of_its_paused_marketplace() {
    use crate::market::listings::{self, ETHEREUM_SEPOLIA, test_support};
    use crate::types::ChainId;
    if !on_a_testnet_node("sepolia_prices_no_listing_of_its_paused_marketplace") {
        return;
    }
    let Some((state, endpoint)) = node(ChainId::SEPOLIA.0).await else {
        return;
    };
    let v2 = listings::offchain_marketplace_v2(ETHEREUM_SEPOLIA).unwrap();
    let trade = test_support::signed_trade_on(ETHEREUM_SEPOLIA, &v2);
    let id = listings::insert_trade(&state.pool, &trade, "ETHEREUM", v2.address)
        .await
        .unwrap();
    let line = json!({
        "asset": { "chainId": ChainId::SEPOLIA, "contract": trade.sent[0].contract_address,
            "token": { "kind": "token", "tokenId": "42" } },
        "listing": { "tradeId": id }
    });
    let offer = offers(&state, vec![line]).await.remove(0);
    let message = offer["message"].as_str().unwrap();
    assert!(
        message.contains("not an off-chain marketplace of its chain"),
        "{offer}"
    );
    assert!(
        offer["quotes"].is_null() && offer["mana"].is_null(),
        "{offer}"
    );
    assert!(endpoint.asked.lock().is_empty());
}

#[tokio::test]
async fn sepolia_sells_no_new_item_and_rents_nothing() {
    use crate::types::ChainId;
    let Some((state, endpoint)) = node(ChainId::SEPOLIA.0).await else {
        return;
    };
    let mut item = mint(1);
    item["asset"]["chainId"] = json!(ChainId::SEPOLIA);
    let land = crate::land_authz::LAND_REGISTRY_SEPOLIA;
    sqlx::query("INSERT INTO signatures.rental_assets (contract_address, token_id, nft_id, network, chain_id, category, search_text, nft_created_at, nft_updated_at, fetched_at) VALUES ($1, 7, 'n', 'ETHEREUM', 11155111, 'parcel', 'p', now(), now(), now())")
        .bind(land)
        .execute(&state.pool)
        .await
        .unwrap();
    let rental_id: uuid::Uuid = sqlx::query_scalar(
        "INSERT INTO signatures.rentals (contract_address, token_id, network, chain_id, expiration, nonces, signature, rental_contract_address, status) VALUES ($1, 7, 'ETHEREUM', 11155111, now() + interval '1 day', '{0,0,0}', '0x01', $2, 'open') RETURNING id",
    )
    .bind(land)
    .bind(CREATOR)
    .fetch_one(&state.pool)
    .await
    .unwrap();
    for (sql, by) in [
        (
            "INSERT INTO signatures.rental_listings (id, lessor) VALUES ($1, $2)",
            Some(CREATOR),
        ),
        (
            "INSERT INTO signatures.rental_periods (rental_id, min_days, max_days, price_per_day) VALUES ($1, 1, 30, 5)",
            None,
        ),
    ] {
        let query = sqlx::query(sql).bind(rental_id);
        match by {
            Some(lessor) => query.bind(lessor),
            None => query,
        }
        .execute(&state.pool)
        .await
        .unwrap();
    }
    let rental = json!({
        "asset": { "chainId": ChainId::SEPOLIA, "contract": land,
            "token": { "kind": "token", "tokenId": "7" } },
        "listing": { "rentalId": rental_id }
    });
    let refused = offers(&state, vec![item, rental]).await;
    assert_eq!(
        refused[1]["message"], "the chain has no rentals contract",
        "{}",
        refused[1]
    );
    for offer in refused {
        assert!(offer["error"].is_string(), "{offer}");
        assert!(
            offer["mana"].is_null() && offer["quotes"].is_null(),
            "{offer}"
        );
    }
    assert!(endpoint.asked.lock().is_empty());
}

/// Only prices open on Sepolia: the server prepares no action and follows no
/// purchase there but a NAME registration.
#[tokio::test]
async fn sepolia_prepares_and_follows_nothing_but_registrations() {
    use crate::types::ChainId;
    let Some((state, endpoint)) = node(ChainId::SEPOLIA.0).await else {
        return;
    };
    let wallet = scratch_wallet();
    let asset = json!({ "chainId": ChainId::SEPOLIA, "contract": COLLECTION,
        "token": { "kind": "token", "tokenId": "7" } });
    let mut asked = vec![(
        super::super::actions::ROUTE,
        json!({ "kind": "transfer", "asset": asset, "to": CREATOR }),
    )];
    for kind in super::super::executions::KINDS {
        if kind != "register_name" {
            asked.push((
                super::super::executions::ROUTE,
                json!({ "kind": kind, "chainId": ChainId::SEPOLIA, "asset": asset, "to": CREATOR,
                    "listing": { "tradeId": "00000000-0000-4000-8000-000000000000" },
                    "txHash": format!("0x{}", "ab".repeat(32)) }),
            ));
        }
    }
    for (route, body) in asked {
        let (status, answer) = post_as(&state, &wallet, route, &body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body} {answer}");
        assert_eq!(
            answer["message"], "chain 11155111 is not one the Shop settles on",
            "{body}"
        );
    }
    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.executions")
        .fetch_one(&state.pool)
        .await
        .unwrap();
    assert_eq!(stored, 0);
    assert!(endpoint.asked.lock().is_empty());
}

/// Sepolia has no older order book here, so an order the index holds has no
/// price, whichever chain its cursor was walked on.
#[tokio::test]
async fn sepolia_prices_no_older_order() {
    use crate::types::ChainId;
    let Some((state, endpoint)) = node(ChainId::SEPOLIA.0).await else {
        return;
    };
    sqlx::query("INSERT INTO shop.nft_order (network, contract_address, token_id, order_id, marketplace_address, status, seller, price, expires_at, created_at, updated_at, updated_block, updated_log) VALUES ('ethereum', $1, 7, '0x01', '0xccf0c17da6cd68041b1bf0f7e015767242077d8c', 'open', $2, 1000, 99999999999, 0, 0, 1, 0)")
        .bind(COLLECTION)
        .bind(CREATOR)
        .execute(&state.pool)
        .await
        .unwrap();
    let line = json!({
        "asset": { "chainId": ChainId::SEPOLIA, "contract": COLLECTION,
            "token": { "kind": "token", "tokenId": "7" } },
        "listing": { "orderId": "0x01" }
    });
    for chain_id in [1, 11_155_111] {
        index_nfts(&state, chain_id).await;
        let offer = offers(&state, vec![line.clone()]).await.remove(0);
        assert_eq!(
            offer["message"], "the chain has no legacy marketplace",
            "{offer}"
        );
        assert!(
            offer["quotes"].is_null() && offer["mana"].is_null(),
            "{offer}"
        );
    }
    assert!(endpoint.asked.lock().is_empty());
}

/// Publishes the Ethereum NFT index as walked on `chain_id`.
async fn index_nfts(state: &SharedState, chain_id: i64) {
    sqlx::query("INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, folded_block, folded_at, full_history, chain_id) VALUES ('nft', 'ethereum', 0, 200, 200, timezone('UTC', now()), true, $1) ON CONFLICT (indexer, network) DO UPDATE SET chain_id = EXCLUDED.chain_id")
        .bind(chain_id)
        .execute(&state.pool)
        .await
        .unwrap();
}

async fn post_as(
    state: &SharedState,
    wallet: &Wallet,
    route: &str,
    body: &Value,
) -> (StatusCode, Value) {
    let mut request = Request::post(route).header(header::CONTENT_TYPE, "application/json");
    for (name, value) in
        &signed_headers_with(wallet, "post", route, r#"{"walletKind":"web3"}"#).await
    {
        request = request.header(name, value);
    }
    let response = super::super::shop_router(state.clone())
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

#[tokio::test]
async fn a_production_shop_refuses_sepolia() {
    use crate::types::ChainId;
    let Some((state, _)) = node(ChainId::ETHEREUM.0).await else {
        return;
    };
    let line = json!({
        "asset": { "chainId": ChainId::SEPOLIA, "contract": COLLECTION,
            "token": { "kind": "token", "tokenId": "7" } },
        "listing": { "tradeId": "unused" }
    });
    let offer = offers(&state, vec![line]).await.remove(0);
    assert_eq!(
        offer["message"], "chain 11155111 is not one the Shop settles on",
        "{offer}"
    );
}

fn mint(item: usize) -> Value {
    json!({ "asset": { "chainId": 137, "contract": COLLECTION, "token": { "kind": "item", "itemId": item.to_string() } },
            "listing": { "acquisition": "store" } })
}

/// The line of an open resale of a LAND token on Ethereum, which only MANA pays.
async fn land_resale(state: &SharedState) -> Value {
    let venue = crate::market::listings::offchain_marketplace_v3(1).unwrap();
    let land = crate::land_authz::LAND_REGISTRY_MAINNET;
    let mut trade: Value = serde_json::from_str(
        &crate::market::listings::test_support::trade_json_on(CREATOR, "0x00", 1),
    )
    .unwrap();
    trade["network"] = json!("ETHEREUM");
    trade["sent"][0]["contractAddress"] = json!(land);
    let id = crate::market::listings::insert_trade(
        &state.pool,
        &crate::market::listings::test_support::parse(&trade.to_string()),
        "ETHEREUM",
        venue.address,
    )
    .await
    .unwrap();
    json!({ "asset": { "chainId": 1, "contract": land, "token": { "kind": "token", "tokenId": "42" } },
            "listing": { "tradeId": id } })
}

/// The line of an open resale on Polygon of token `token` for `usd_wei` in dollars, which only MANA pays.
async fn dollar_resale(state: &SharedState, token: u64, usd_wei: u64) -> Value {
    let venue = crate::market::listings::offchain_marketplace_v3(137).unwrap();
    let mut trade: Value =
        serde_json::from_str(&crate::market::listings::test_support::trade_json_on(
            CREATOR,
            &format!("0x{token:0130x}"),
            137,
        ))
        .unwrap();
    trade["sent"][0]["contractAddress"] = json!(COLLECTION);
    trade["sent"][0]["tokenId"] = json!(token.to_string());
    trade["received"][0]["assetType"] = json!(2);
    trade["received"][0]["amount"] = json!(usd_wei.to_string());
    let id = crate::market::listings::insert_trade(
        &state.pool,
        &crate::market::listings::test_support::parse(&trade.to_string()),
        "MATIC",
        venue.address,
    )
    .await
    .unwrap();
    json!({ "asset": { "chainId": 137, "contract": COLLECTION, "token": { "kind": "token", "tokenId": token.to_string() } },
            "listing": { "tradeId": id } })
}

/// The answers of `lines` to a wallet, their chain reads ending at one deadline.
async fn answers_in_time(state: &SharedState, lines: Vec<Value>) -> Vec<OfferAnswer> {
    answers_within(state, lines, Duration::from_secs(2)).await
}

/// The answers of `lines` to a wallet whose chain reads have `time` together.
async fn answers_within(
    state: &SharedState,
    lines: Vec<Value>,
    time: Duration,
) -> Vec<OfferAnswer> {
    let lines: Vec<LineRequest> = lines
        .into_iter()
        .map(|line| serde_json::from_value(line).unwrap())
        .collect();
    let session = Session::Web3 {
        wallet: EvmAddress::parse(CREATOR).unwrap(),
    };
    let rates = mana_usd_rates(&state.pool).await.unwrap();
    let reads = Arc::new(Reads::until(Instant::now() + time));
    let asked = Instant::now();
    let answers = quote_lines(state, session, &lines, &rates, 0, &reads).await;
    assert!(asked.elapsed() < Duration::from_secs(5));
    answers
}

/// The offers of `lines`, asked by a signed wallet over the route.
async fn offers(state: &SharedState, lines: Vec<Value>) -> Vec<Value> {
    let wallet: Wallet = scratch_wallet();
    let mut request = Request::post(ROUTE).header(header::CONTENT_TYPE, "application/json");
    for (name, value) in
        &signed_headers_with(&wallet, "post", ROUTE, r#"{"walletKind":"web3"}"#).await
    {
        request = request.header(name, value);
    }
    let response = super::super::shop_router(state.clone())
        .oneshot(
            request
                .body(Body::from(json!({ "lines": lines }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let mut body: Value = serde_json::from_slice(&body).unwrap();
    serde_json::from_value(body["offers"].take()).unwrap()
}

#[tokio::test]
async fn the_lines_of_a_request_share_the_reads_of_its_wallet() {
    for (lines, reads) in [(1, 5), (10, 14)] {
        let Some((state, node)) = node(137).await else {
            return;
        };
        let offers = offers(&state, (0..lines).map(mint).collect()).await;
        assert_eq!(offers.len(), lines);
        for (item, offer) in offers.iter().enumerate() {
            assert_eq!(offer["asset"]["token"]["itemId"], item.to_string());
            assert_eq!(offer["quotes"].as_array().unwrap().len(), 2, "{offer}");
            assert_eq!(
                offer["mana"]["balances"]["mana"], "5000000000000000000",
                "{offer}"
            );
            assert_eq!(offer["mana"]["gas"]["source"], "rpc", "{offer}");
        }
        assert_eq!(node.count("eth_estimateGas"), lines, "one per mint");
        assert_eq!(node.count(""), reads, "{lines} lines: {:?}", node.asked);
        assert_eq!(node.count("eth_chainId"), 1);
    }
}

/// Only the server knows the relay's minimum: a buyer learns it from the methods and the gas the offer names.
#[tokio::test]
async fn a_price_below_the_relays_minimum_is_offered_in_mana_only_to_a_wallet_that_pays_its_gas() {
    let Some((mut state, chain)) = node(137).await else {
        return;
    };
    chain.no_gas_money.store(true, Ordering::SeqCst);
    Arc::get_mut(&mut state).unwrap().settings.relay_minimum = ManaWei::from_mana(1);
    // Item 0 stays at 1 MANA.
    sqlx::query("UPDATE shop.items SET price = 600000000000000000 WHERE item_id = 1")
        .execute(&state.pool)
        .await
        .unwrap();
    let lines: Vec<LineRequest> = [mint(0), mint(1)]
        .into_iter()
        .map(|line| serde_json::from_value(line).unwrap())
        .collect();
    let rates = mana_usd_rates(&state.pool).await.unwrap();
    let buyer = EvmAddress::parse(CREATOR).unwrap();
    let both = json!(["credits", "mana"]);
    // 200,000 gas at 1 gwei.
    let fee = json!("200000000000000");
    for (session, below) in [
        (
            Session::Web2 { account: buyer },
            (json!(["credits"]), Value::Null, Value::Null),
        ),
        (
            Session::Web3 { wallet: buyer },
            (both.clone(), json!(true), fee),
        ),
    ] {
        let reads = Arc::new(Reads::until(Instant::now() + Duration::from_secs(10)));
        let answers = quote_lines(&state, session, &lines, &rates, 0, &reads).await;
        let terms: Vec<(Value, Value, Value)> = answers
            .iter()
            .map(|answer| {
                let offer = serde_json::to_value(answer).unwrap();
                let mana = &offer["mana"];
                let gas = mana["nativeGasRequired"].clone();
                let short = mana["balances"]["nativeShortfall"].clone();
                (offer["eligibility"]["allowed"].clone(), gas, short)
            })
            .collect();
        let relayed = (both.clone(), json!(false), json!("0"));
        assert_eq!(terms, [relayed, below], "{session:?}");
    }
}

/// The relay prices the call a quote gives as the quote did, so what is offered as relayed is taken.
#[tokio::test]
async fn the_quote_and_the_relay_agree_on_a_dollar_price_at_the_minimum() {
    use crate::evm::abi::{SaleKind, SalePrice, sale_price_at, trade_fixtures::wrap_combined};
    let Some((mut state, _)) = node(137).await else {
        return;
    };
    let minimum = ManaWei::from_mana(1);
    Arc::get_mut(&mut state).unwrap().settings.relay_minimum = minimum;
    let rates = mana_usd_rates(&state.pool).await.unwrap();
    // 1 MANA is 0.5 USD.
    let at = 500_000_000_000_000_000;
    let mut lines = Vec::new();
    for (token, usd_wei) in [(1, at), (2, at - 1)] {
        lines.push(dollar_resale(&state, token, usd_wei).await);
    }
    let mut taken = Vec::new();
    for answer in answers_in_time(&state, lines).await {
        let offer = serde_json::to_value(&answer).unwrap();
        let data = offer["mana"]["call"]["data"]
            .as_str()
            .unwrap_or_else(|| panic!("no call: {offer}"));
        let call = wrap_combined(alloy_primitives::hex::decode(data).unwrap());
        let kind = SaleKind::OffChainMarketplace;
        let SalePrice::Priced(price) = sale_price_at(&call, 137, kind, rates.purchase) else {
            panic!("a priced sale: {offer}");
        };
        let relayed = price >= minimum.get();
        assert_eq!(offer["mana"]["nativeGasRequired"], !relayed, "{offer}");
        taken.push(relayed);
    }
    assert_eq!(taken, [true, false]);
}

#[tokio::test]
async fn a_repeated_line_is_quoted_once_and_answered_in_its_place() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    let offers = offers(&state, vec![mint(99), mint(3), mint(99), mint(3)]).await;
    assert_eq!(offers[1], offers[3]);
    assert_eq!(offers[1]["asset"]["token"]["itemId"], "3");
    assert_eq!(
        (&offers[0]["index"], &offers[2]["index"]),
        (&json!(0), &json!(2))
    );
    assert_eq!(offers[0]["message"], offers[2]["message"]);
    assert_eq!(node.count("eth_estimateGas"), 1);
}

/// A resale is not offered while the Marketplace's rollout is off, which needs
/// no read of the chain to say.
#[tokio::test]
async fn a_line_that_is_not_offered_reads_no_chain() {
    let Some((state, node)) = node(1).await else {
        return;
    };
    state.market.set_marketplace_features(false);
    let line = land_resale(&state).await;
    let offers = offers(&state, vec![line]).await;
    assert_eq!(offers[0]["error"], "Forbidden", "{}", offers[0]);
    assert_eq!(*node.asked.lock(), Vec::<String>::new());
}

/// A listing its seller took down, or one already sold, is answered like one
/// this node never held, with no read of the chain. While no verdict is
/// published it keeps its quotes.
#[tokio::test]
async fn a_trade_that_ended_is_offered_no_more_than_a_missing_one() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    let mut lines = Vec::new();
    for (token, status) in [(1, "open"), (2, "cancelled"), (3, "sold")] {
        let line = dollar_resale(&state, token, 1_000_000_000_000_000_000).await;
        let id = line["listing"]["tradeId"].as_str().unwrap();
        crate::test_db::trade_verdict(&state.pool, id, status).await;
        lines.push(line);
    }
    let mut missing = lines[0].clone();
    missing["listing"]["tradeId"] = json!(uuid::Uuid::new_v4().to_string());
    lines.push(missing);

    let unpublished = offers(&state, lines[..3].to_vec()).await;
    for offer in &unpublished {
        assert_eq!(offer["quotes"].as_array().map(Vec::len), Some(1), "{offer}");
    }

    crate::market::trade_events::tests::publish_cursors(&state.pool).await;
    let answers = offers(&state, lines.clone()).await;
    assert_eq!(
        answers[0]["quotes"].as_array().map(Vec::len),
        Some(1),
        "{}",
        answers[0]
    );
    for ended in &answers[1..] {
        assert_eq!(ended["error"], "Bad Request", "{ended}");
        assert_eq!(ended.get("source"), answers[3].get("source"), "{ended}");
        assert_eq!(ended.get("refusal"), answers[3].get("refusal"), "{ended}");
        assert!(ended.get("quotes").is_none(), "{ended}");
    }
    node.asked.lock().clear();
    offers(&state, lines[1..3].to_vec()).await;
    assert_eq!(*node.asked.lock(), Vec::<String>::new());
}

/// A listing outside its signed dates is answered like a missing one, also
/// before any verdict is published.
#[tokio::test]
async fn a_trade_outside_its_dates_is_offered_no_more_than_a_missing_one() {
    let Some((state, _node)) = node(137).await else {
        return;
    };
    let now = chrono::Utc::now().timestamp_millis();
    let mut lines = Vec::new();
    for (token, key, at) in [
        (1, "effective", now - 60_000),
        (2, "expiration", now - 60_000),
        (3, "effective", now + 3_600_000),
    ] {
        let line = dollar_resale(&state, token, 1_000_000_000_000_000_000).await;
        sqlx::query(
            "UPDATE shop.trades SET checks = jsonb_set(checks, ARRAY[$2], to_jsonb($3::bigint)) WHERE id = $1::uuid",
        )
        .bind(line["listing"]["tradeId"].as_str().unwrap())
        .bind(key)
        .bind(at)
        .execute(&state.pool)
        .await
        .unwrap();
        lines.push(line);
    }
    let answers = offers(&state, lines).await;
    assert_eq!(
        answers[0]["quotes"].as_array().map(Vec::len),
        Some(1),
        "{}",
        answers[0]
    );
    for (outside, why) in answers[1..].iter().zip(["expired", "not yet effective"]) {
        assert_eq!(outside["error"], "Bad Request", "{outside}");
        let message = outside["message"].as_str().unwrap();
        assert!(message.ends_with(&format!("({why})")), "{outside}");
        assert!(outside.get("quotes").is_none(), "{outside}");
    }
}

/// An item taken off the market fails its own line, by the word a cart marks
/// a line that is gone, and the other lines keep their quotes.
#[tokio::test]
async fn an_item_off_the_market_leaves_the_other_lines_their_quotes() {
    let Some((state, _node)) = node(137).await else {
        return;
    };
    let lines = vec![mint(0), mint(1)];
    let item = |line: &Value| {
        line["asset"]["token"]["itemId"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    crate::market::moderation::tests::flag(
        &state.pool,
        "matic",
        COLLECTION,
        "item",
        &item(&lines[0]),
    )
    .await;
    let answers = offers(&state, lines).await;
    assert_eq!(answers[0]["error"], "Bad Request", "{}", answers[0]);
    assert_eq!(
        answers[0]["message"],
        crate::market::moderation::Refusal::Flagged.to_string()
    );
    assert!(answers[1]["quotes"].is_array(), "{}", answers[1]);
}

/// Past the request's deadline the MANA facts are unknown; Credits, which read
/// no chain, are quoted for every line.
#[tokio::test]
async fn an_endpoint_that_stops_answering_leaves_the_credits_quotes() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    let ask = async || {
        let answers = answers_in_time(&state, (0..10).map(mint).collect()).await;
        answers.into_iter().map(|answer| match answer {
            OfferAnswer::Offer(offer) => *offer,
            OfferAnswer::Error(e) => panic!("{e:?}"),
        })
    };

    // The endpoint has not said which chain it serves: no MANA quote.
    node.unnamed.store(true, Ordering::SeqCst);
    for offer in ask().await {
        assert!(
            matches!(offer.quotes[..], [Quote::Credits { quoted }] if quoted.get() == 50),
            "{offer:?}"
        );
        assert_eq!(offer.mana, None);
        assert_eq!(
            json!(offer.unavailable),
            json!([{ "method": "mana", "missing": "chainEndpoint" }])
        );
        assert_eq!(offer.settlement.len(), 1);
        assert_eq!(offer.eligibility.allowed.len(), 2, "MANA stays on screen");
    }
    assert_eq!((node.count("eth_chainId"), node.count("")), (1, 0));

    // It has, and then stops answering.
    node.unnamed.store(false, Ordering::SeqCst);
    node.silent.store(true, Ordering::SeqCst);
    for offer in ask().await {
        assert_eq!(offer.quotes.len(), 2, "{offer:?}");
        let mana = offer.mana.unwrap();
        assert_eq!((mana.balances, mana.gas.source), (None, "static"));
        assert!(mana.gas.detail.unwrap().contains("unavailable"));
    }
}

/// A read that fails once leaves only the line that sent it without its fact:
/// the lines that wait for it or come later share the answer of a second one.
#[tokio::test]
async fn a_read_that_failed_once_is_sent_again_for_the_other_lines() {
    // The reads of ten lines are 14; a line that cannot tell the chain makes
    // none of them, its gas estimate included.
    for (method, count) in [
        ("eth_chainId", 13),
        ("eth_gasPrice", 15),
        ("eth_getBalance", 15),
        ("eth_call", 15),
    ] {
        let Some((state, node)) = node(137).await else {
            return;
        };
        node.failing.lock().insert(method.into(), 1);
        let offers = offers(&state, (0..10).map(mint).collect()).await;
        let whole = offers
            .iter()
            .filter(|offer| {
                offer["quotes"].as_array().unwrap().len() == 2
                    && offer["mana"]["gas"]["feeWei"].is_string()
                    && offer["mana"]["balances"].is_object()
            })
            .count();
        assert_eq!(whole, 9, "{method}: {offers:?}");
        assert_eq!(node.count(""), count, "{method}: {:?}", node.asked);
        let named = if method == "eth_chainId" { 2 } else { 1 };
        assert_eq!(node.count("eth_chainId"), named, "{method}");
    }
}

/// An endpoint that fails every read is asked one read more in all.
#[tokio::test]
async fn an_endpoint_that_is_down_is_asked_one_read_more() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    let lines = || (0..10).map(mint).collect();
    node.failing.lock().insert(String::new(), usize::MAX);
    for offer in offers(&state, lines()).await {
        assert_eq!(offer["quotes"].as_array().unwrap().len(), 1, "{offer}");
    }
    assert_eq!((node.count("eth_chainId"), node.count("")), (2, 0));

    // It says its chain, and then fails the ten lines' 14 reads.
    node.failing.lock().clear();
    offers(&state, vec![mint(0)]).await;
    node.asked.lock().clear();
    node.failing.lock().insert(String::new(), usize::MAX);
    for offer in offers(&state, lines()).await {
        assert_eq!(offer["quotes"].as_array().unwrap().len(), 2, "{offer}");
        assert!(offer["mana"]["balances"].is_null(), "{offer}");
    }
    assert_eq!(node.count(""), 15, "{:?}", node.asked);
}

/// A read that took a second to fail is not sent again: the lines wait no
/// longer for an endpoint that is down and slow to say so.
#[tokio::test]
async fn a_read_that_failed_slowly_is_not_sent_again() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    node.slow.store(true, Ordering::SeqCst);
    node.failing.lock().insert("eth_chainId".into(), 1);
    for offer in offers(&state, (0..10).map(mint).collect()).await {
        assert_eq!(offer["quotes"].as_array().unwrap().len(), 1, "{offer}");
    }
    assert_eq!((node.count("eth_chainId"), node.count("")), (1, 0));
}

/// A read sent again to an endpoint that stopped answering doesn't wait for the
/// request's deadline.
#[tokio::test]
async fn a_read_sent_again_has_a_second() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    node.failing.lock().insert("eth_chainId".into(), 1);
    node.unnamed.store(true, Ordering::SeqCst);
    // `answers_within` ends within 5 s.
    let answers =
        answers_within(&state, (0..10).map(mint).collect(), Duration::from_secs(60)).await;
    assert_eq!(answers.len(), 10);
    assert_eq!(node.count("eth_chainId"), 2);
}

/// The error of the only line, which has no offer.
fn refusal(answers: &[OfferAnswer]) -> &LineError {
    match answers {
        [OfferAnswer::Error(e)] => e,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn an_endpoint_of_another_chain_refuses_a_line_that_credits_can_pay() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    node.chain_id.store(1, Ordering::SeqCst);
    let answers = answers_in_time(&state, vec![mint(0)]).await;
    let refused = refusal(&answers);
    assert_eq!(refused.error, "Service Unavailable");
    assert!(refused.message.ends_with("serves chain 1"), "{refused:?}");
}

#[tokio::test]
async fn an_endpoint_that_names_no_chain_refuses_a_line_that_only_mana_pays() {
    let Some((state, node)) = node(1).await else {
        return;
    };
    node.unnamed.store(true, Ordering::SeqCst);
    let answers = answers_in_time(&state, vec![land_resale(&state).await]).await;
    let refused = refusal(&answers);
    assert_eq!(refused.error, "Service Unavailable");
    assert!(
        refused.message.contains("did not say which chain"),
        "{refused:?}"
    );
}
