//! The chain reads of one quote request, counted at a stub endpoint.

use std::sync::atomic::{AtomicBool, Ordering};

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
    chain_id: u64,
    asked: parking_lot::Mutex<Vec<String>>,
    /// Never answers `eth_chainId`.
    unnamed: AtomicBool,
    /// Never answers anything else.
    silent: AtomicBool,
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
}

async fn answer(State(node): State<Arc<Endpoint>>, Json(request): Json<Value>) -> Json<Value> {
    let method = request["method"].as_str().unwrap().to_string();
    node.asked.lock().push(method.clone());
    let quiet = if method == "eth_chainId" {
        &node.unnamed
    } else {
        &node.silent
    };
    if quiet.load(Ordering::SeqCst) {
        std::future::pending::<()>().await;
    }
    let result = match method.as_str() {
        "eth_chainId" => format!("{:#x}", node.chain_id),
        "eth_gasPrice" => "0x3b9aca00".into(),
        "eth_estimateGas" => "0x30d40".into(),
        "eth_getBalance" => "0xde0b6b3a7640000".into(),
        "eth_call" => format!("0x{:064x}", 5_000_000_000_000_000_000u64),
        other => panic!("unexpected {other}"),
    };
    Json(json!({ "jsonrpc": "2.0", "id": request["id"], "result": result }))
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
        chain_id,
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
        super::super::Settings::default(),
        super::super::venues::Book::production(|id| (id == chain_id).then(|| url.clone())),
    ));
    Some((state, endpoint))
}

fn mint(item: usize) -> Value {
    json!({ "asset": { "chainId": 137, "contract": COLLECTION, "token": { "kind": "item", "itemId": item.to_string() } },
            "listing": { "acquisition": "store" } })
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
    let line = json!({ "asset": { "chainId": 1, "contract": land, "token": { "kind": "token", "tokenId": "42" } },
                       "listing": { "tradeId": id } });
    let offers = offers(&state, vec![line]).await;
    assert_eq!(offers[0]["error"], "Forbidden", "{}", offers[0]);
    assert_eq!(*node.asked.lock(), Vec::<String>::new());
}

/// Past the request's deadline the MANA facts are unknown; Credits, which read
/// no chain, are quoted for every line.
#[tokio::test]
async fn an_endpoint_that_stops_answering_leaves_the_credits_quotes() {
    let Some((state, node)) = node(137).await else {
        return;
    };
    let lines: Vec<LineRequest> = (0..10)
        .map(|item| serde_json::from_value(mint(item)).unwrap())
        .collect();
    let session = Session::Web3 {
        wallet: EvmAddress::parse(CREATOR).unwrap(),
    };
    let rates = mana_usd_rates(&state.pool).await.unwrap();
    let ask = async || {
        let reads = Arc::new(Reads::until(Instant::now() + Duration::from_millis(400)));
        let asked = Instant::now();
        let answers = quote_lines(&state, session, &lines, &rates, 0, &reads).await;
        assert!(asked.elapsed() < Duration::from_secs(5));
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
