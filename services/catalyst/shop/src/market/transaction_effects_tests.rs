use super::*;
use crate::market::{
    self,
    listings::RpcEndpoints,
    tests::support::{OwnDb, status_and_json},
};
use crate::shared::signed_fetch::test_support::{address, signed_headers};
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
    routing::post,
};
use tower::ServiceExt;

const BLOCK: i64 = 100_000_000;
fn hash(digit: char) -> String {
    format!("0x{}", digit.to_string().repeat(64))
}
fn query() -> Query {
    Query {
        chain_id: 1,
        tx_hash: hash('c'),
    }
}
fn log(emitter: &str, topics: &[&str], data: &str) -> Value {
    json!({"address":emitter,"topics":topics,"data":data,"blockNumber":format!("{BLOCK:#x}"),"blockHash":hash('a'),"transactionHash":hash('c'),"transactionIndex":"0x0","logIndex":"0x1","removed":false})
}
fn receipt(logs: Vec<Value>) -> Value {
    json!({"blockNumber":format!("{BLOCK:#x}"),"blockHash":hash('a'),"transactionHash":hash('c'),"transactionIndex":"0x0","status":"0x1","logs":logs})
}
fn party() -> String {
    format!("0x{}{}", "0".repeat(24), &address()[2..])
}
fn transfer() -> Value {
    log(
        nft::DCL_REGISTRAR,
        &[nft::TOPIC_TRANSFER, &hash('0'), &party(), &hash('1')],
        "0x",
    )
}

#[test]
fn rejects_broken_log_coordinates_and_excess_effects() {
    for (field, bad) in [
        ("blockNumber", json!("0x1")),
        ("transactionIndex", json!("0x1")),
        ("transactionHash", json!(hash('b'))),
        ("logIndex", json!("0x-1")),
        ("blockHash", json!(hash('b'))),
        ("removed", json!(true)),
        ("address", json!("0x01")),
    ] {
        let mut row = transfer();
        row[field] = bad;
        let r: Receipt = serde_json::from_value(receipt(vec![row])).unwrap();
        assert!(events(&query(), &r, BLOCK).is_none(), "{field}");
    }
    let raw = receipt(vec![transfer(), transfer()]);
    let mut r: Receipt = serde_json::from_value(raw).unwrap();
    assert!(events(&query(), &r, BLOCK).is_none());
    r.logs[1].log.log_index = "0x3".into();
    assert!(events(&query(), &r, BLOCK).is_none());
    let logs = (1..=33)
        .map(|pos| {
            let mut t = transfer();
            t["logIndex"] = json!(format!("{pos:#x}"));
            t
        })
        .collect();
    let mut r: Receipt = serde_json::from_value(receipt(logs)).unwrap();
    assert!(events(&query(), &r, BLOCK).is_none());
    r.logs.pop();
    assert_eq!(events(&query(), &r, BLOCK).unwrap().len(), 32);
}

#[test]
fn only_deployed_markets_on_each_chain_can_supply_cancellations() {
    for net in ChainNet::ALL {
        for chain_id in [net.chain_id(), net.testnet_chain_id()] {
            let q = Query {
                chain_id,
                ..query()
            };
            let d = nft::deployments::Deployments::for_chain(net, chain_id).unwrap();
            let verify = |row| {
                events(
                    &q,
                    &serde_json::from_value(receipt(vec![row])).unwrap(),
                    BLOCK,
                )
                .unwrap()
            };
            let signed = |venue| {
                log(
                    venue,
                    &[
                        trade_events::TOPIC_SIGNATURE_CANCELLED,
                        &party(),
                        &hash('3'),
                    ],
                    "0x",
                )
            };
            for (market, _, _) in trade_events::deployments(chain_id) {
                let es = verify(signed(market));
                assert_eq!(es[0].parties, [address()]);
                assert_eq!(es[0].kind, trade_events::KIND_SIGNATURE_CANCELLED);
            }
            assert!(verify(signed(d.markets[0].0)).is_empty());
            for (market, _) in d.markets {
                let row = log(
                    market,
                    &[nft::TOPIC_ORDER_CANCELLED, &hash('1'), &party()],
                    &format!("{}{}", hash('4'), &party()[2..]),
                );
                let es = verify(row);
                assert_eq!(es[0].asset.as_deref(), Some(address().as_str()));
                assert_eq!(es[0].parties, [address()]);
            }
        }
    }
}

async fn call(app: &Router, body: String, headers: HeaderMap) -> (StatusCode, Value) {
    let mut req = Request::post(format!("/shop-api{PATH}"))
        .header("content-type", "application/json")
        .body(Body::from(body))
        .unwrap();
    req.headers_mut().extend(headers);
    let response = app.clone().oneshot(req).await.unwrap();
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    status_and_json(response).await
}

async fn signed(body: &str, path: &str, signer: &str) -> HeaderMap {
    let meta = json!({"intent":"dcl:transaction-effects","signer":signer,"bodySha256":hex::encode(Sha256::digest(body))});
    signed_headers("post", path, &meta.to_string(), true).await
}
fn body() -> String {
    json!({"chainId":1,"txHash":hash('c')}).to_string()
}

#[tokio::test]
async fn requires_exact_signed_payload_before_rpc() {
    let app = Router::new().nest(
        "/shop-api",
        market::market_router(market::tests::support::state_without_db()),
    );
    let path = format!("/shop-api{PATH}");
    let payload = body();
    for headers in [
        HeaderMap::new(),
        signed(&payload, PATH, "dcl:marketplace").await,
        signed(&payload, &path, market::signed::SCENE_SIGNER).await,
        signed(&format!("{payload} "), &path, "dcl:marketplace").await,
    ] {
        assert_eq!(
            call(&app, payload.clone(), headers).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
    for body in [
        payload.replace(&hash('c'), "0x1"),
        payload.replace("\"chainId\":1", "\"chainId\":999"),
        payload.replace('{', "{\"owner\":false,"),
    ] {
        assert_eq!(
            call(&app, body, HeaderMap::new()).await.0,
            StatusCode::BAD_REQUEST
        );
    }
}

#[tokio::test]
async fn receipt_precedes_publication_and_replacement_withdraws_it() {
    let Some(db) = OwnDb::create("effects").await else {
        return;
    };
    let (state, app, served, server, headers) = fixture(db.pool.clone(), Duration::ZERO).await;
    let read = || call(&app, body(), headers.clone());
    let (status, result) = read().await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["status"], "included");
    assert_eq!(result["published"], false);
    sqlx::query("INSERT INTO shop.chain_cursor(indexer, network, start_block,last_block,last_block_hash,fold_through,folded_block,folded_at,full_history,chain_id)
         VALUES ('nft','ethereum',0,$1,$2,$1,$1,timezone('UTC', now()),true,1)").bind(BLOCK).bind(hash('a')).execute(&db.pool).await.unwrap();
    assert_eq!(read().await.1["published"], false);
    sqlx::query("INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,from_address,to_address,tx_hash)
         VALUES ('ethereum',$1,1,1,'transfer',$2,$2,$3::text::numeric,$4,$5,$6)")
        .bind(BLOCK).bind(nft::DCL_REGISTRAR).bind(alloy_primitives::U256::from_str_radix(&hash('1')[2..],16).unwrap().to_string())
        .bind(nft::ZERO_ADDRESS).bind(address()).bind(hash('c')).execute(&db.pool).await.unwrap();
    assert_eq!(read().await.1["published"], true);
    let q = query();
    let r: Receipt = serde_json::from_value(served.lock().clone()).unwrap();
    let es = events(&q, &r, BLOCK).unwrap();
    assert_eq!(
        publication(
            &state,
            ChainNet::Ethereum,
            &q,
            BLOCK,
            &hash('a'),
            &es,
            nft::ZERO_ADDRESS
        )
        .await
        .unwrap(),
        None
    );
    assert_eq!(
        publication(
            &state,
            ChainNet::Ethereum,
            &q,
            BLOCK,
            &hash('b'),
            &es,
            &address()
        )
        .await
        .unwrap(),
        Some(false)
    );
    let (block_hash, viewer) = (hash('a'), address());
    let probe = || {
        publication(
            &state,
            ChainNet::Ethereum,
            &q,
            BLOCK,
            &block_hash,
            &es,
            &viewer,
        )
    };
    sqlx::query("UPDATE shop.chain_cursor SET last_block=$1,fold_through=$1,folded_block=$1")
        .bind(BLOCK + 1)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(probe().await.unwrap(), Some(true));
    sqlx::query("UPDATE shop.nft_event SET token_id=token_id+1")
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(probe().await.unwrap(), Some(false));
    sqlx::query("UPDATE shop.nft_event SET token_id=token_id-1")
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(probe().await.unwrap(), Some(true));
    sqlx::query("INSERT INTO shop.chain_checkpoint(indexer,network,block_number,block_hash,block_time) VALUES ('nft','ethereum',$1,$2,1)").bind(BLOCK).bind(hash('b')).execute(&db.pool).await.unwrap();
    assert_eq!(probe().await.unwrap(), Some(false));
    served.lock()["blockHash"] = json!(hash('b'));
    assert_eq!(read().await.0, StatusCode::SERVICE_UNAVAILABLE);
    *served.lock() = Value::Null;
    assert!(matches!(
        acquire(&state, &q).await.as_deref(),
        Some(Evidence::Pending)
    ));
    *served.lock() = receipt(vec![]);
    served.lock()["status"] = json!("0x0");
    assert!(matches!(
        acquire(&state, &q).await.as_deref(),
        Some(Evidence::Reverted)
    ));
    served.lock()["transactionIndex"] = json!("0x1");
    assert!(acquire(&state, &q).await.is_none());
    *served.lock() = receipt(vec![transfer()]);
    served.lock()["transactionHash"] = json!(hash('b'));
    assert!(acquire(&state, &q).await.is_none());
    server.abort();
    drop(app);
    drop(state);
    db.drop().await;
}

#[test]
fn bursts_and_new_hashes_have_separate_wallet_limits() {
    let checks = Checks::default();
    let signer = address();
    for _ in 0..4 {
        assert!(checks.admit(&signer, &query()));
    }
    assert!(!checks.admit(&signer, &query()));
    let mut recent = Recent::default();
    let now = std::time::Instant::now();
    for id in 1..=8 {
        let q = Query {
            tx_hash: format!("0x{id:064x}"),
            chain_id: 1,
        };
        assert!(recent.admit(&signer, &q, now));
        assert!(recent.admit(&signer, &q, now));
    }
    assert!(!recent.admit(&signer, &query(), now + Duration::from_secs(59)));
    assert!(recent.admit("another", &query(), now + Duration::from_secs(59)));
    assert!(recent.admit(&signer, &query(), now + Duration::from_secs(60)));
    assert_eq!(recent.expiry.len(), 2);
}

#[tokio::test]
async fn one_receipt_two_participants_and_an_unknown_contract() {
    let Some(db) = OwnDb::create("participant").await else {
        return;
    };
    let state = MarketplaceState::new(
        db.pool.clone(),
        crate::http::Outbound::for_tests(),
        market::Settings::for_tests(),
    );
    let q = query();
    let venue = trade_events::deployments(1).last().unwrap().0;
    let mut cancel = log(
        venue,
        &[
            trade_events::TOPIC_SIGNATURE_CANCELLED,
            &party(),
            &hash('3'),
        ],
        "0x",
    );
    cancel["logIndex"] = json!("0x2");
    let mut unknown = transfer();
    unknown["logIndex"] = json!("0x3");
    unknown["address"] = json!(format!("0x{}", "f".repeat(40)));
    let mut movement = transfer();
    let other = format!("0x{}", "2".repeat(40));
    movement["topics"][2] = json!(format!("0x{}{}", "0".repeat(24), &other[2..]));
    let r: Receipt = serde_json::from_value(receipt(vec![movement, cancel, unknown])).unwrap();
    let es = events(&q, &r, BLOCK).unwrap();
    let net = ChainNet::Ethereum;
    let block_hash = hash('a');
    assert_eq!(
        publication(&state, net, &q, BLOCK, &block_hash, &es[2..], &address())
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        publication(&state, net, &q, BLOCK, &block_hash, &es, &address())
            .await
            .unwrap(),
        Some(false)
    );
    sqlx::query("INSERT INTO shop.chain_cursor(indexer, network, start_block,last_block,last_block_hash,fold_through,folded_block,folded_at,full_history,chain_id)
         VALUES ('trade_events','ethereum',0,$1,$2,$1,$1,timezone('UTC', now()),true,1)").bind(BLOCK).bind(&block_hash).execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO shop.trade_event(network,block_number,log_index,block_time,kind,marketplace_address,caller,hashed_signature,tx_hash)
         VALUES ('ethereum',$1,2,1,'signature_cancelled',$2,$3,$4,$5)").bind(BLOCK).bind(venue).bind(address()).bind(hash('3')).bind(&q.tx_hash).execute(&db.pool).await.unwrap();
    assert_eq!(
        publication(&state, net, &q, BLOCK, &block_hash, &es, &address())
            .await
            .unwrap(),
        Some(true)
    );
    assert_eq!(
        publication(&state, net, &q, BLOCK, &block_hash, &es, &other)
            .await
            .unwrap(),
        Some(false)
    );
    let viewer = address();
    let read = || publication(&state, net, &q, BLOCK, &block_hash, &es, &viewer);
    sqlx::query("UPDATE shop.chain_cursor SET last_block=$1,fold_through=$1,folded_block=$1")
        .bind(BLOCK + 1)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE shop.trade_event SET hashed_signature=$1")
        .bind(hash('4'))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(false));
    sqlx::query("UPDATE shop.trade_event SET hashed_signature=$1")
        .bind(hash('3'))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(true));
    sqlx::query("UPDATE shop.trade_event SET tx_hash=$1")
        .bind(hash('b'))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(
        publication(&state, net, &q, BLOCK, &block_hash, &es, &address())
            .await
            .unwrap(),
        Some(false)
    );
    drop(state);
    db.drop().await;
}

#[tokio::test]
async fn land_needs_the_ready_matching_registry_and_event() {
    let Some(db) = OwnDb::create("land_effect").await else {
        return;
    };
    let st = MarketplaceState::new(
        db.pool.clone(),
        crate::http::Outbound::for_tests(),
        market::Settings::for_tests(),
    );
    let l = crate::land_authz::LAND_MAINNET;
    let mut row = transfer();
    row["address"] = json!(l.land_registry);
    let r: Receipt = serde_json::from_value(receipt(vec![row])).unwrap();
    let q = query();
    let es = events(&q, &r, BLOCK).unwrap();
    let (h, viewer) = (hash('a'), address());
    let read = || publication(&st, ChainNet::Ethereum, &q, BLOCK, &h, &es, &viewer);
    sqlx::query("INSERT INTO land_authz.authz_event(block_number,log_index,block_time,token_address,kind,token_id,account,tx_hash,from_address)
       VALUES ($1,1,1,$2,'transfer',$3::text::numeric,$4,$5,$6)").bind(BLOCK).bind(l.land_registry)
       .bind(alloy_primitives::U256::from_str_radix(&hash('1')[2..],16).unwrap().to_string()).bind(&viewer).bind(&q.tx_hash).bind(nft::ZERO_ADDRESS)
       .execute(&db.pool).await.unwrap();
    assert_eq!(read().await.unwrap(), Some(false));
    sqlx::query("INSERT INTO land_authz.index_cursor(network,land_registry,estate_registry,last_block,folded_block,folded_block_hash,folded_at)
      VALUES ($1,$2,$3,$4,$4,$5,timezone('UTC', now()))").bind(l.network).bind(l.land_registry).bind(l.estate_registry).bind(BLOCK).bind(&h)
      .execute(&db.pool).await.unwrap();
    assert_eq!(read().await.unwrap(), Some(true));
    sqlx::query("UPDATE land_authz.index_cursor SET folded_block_hash=$1")
        .bind(hash('b'))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(false));
    sqlx::query("UPDATE land_authz.index_cursor SET last_block=$1,folded_block=$1,checkpoint_block=$2,checkpoint_hash=$3")
        .bind(BLOCK + 128)
        .bind(BLOCK)
        .bind(format!("0x{}", "A".repeat(64)))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(true));
    sqlx::query("UPDATE land_authz.index_cursor SET checkpoint_hash=$1")
        .bind(hash('b'))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(false));
    sqlx::query("UPDATE land_authz.index_cursor SET checkpoint_block=$1")
        .bind(BLOCK - 1)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(true));
    sqlx::query("UPDATE land_authz.authz_event SET token_id=token_id+1")
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(false));
    sqlx::query("UPDATE land_authz.authz_event SET token_id=token_id-1,from_address=NULL")
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(false));
    drop(st);
    db.drop().await;
}

async fn fixture(
    pool: sqlx::PgPool,
    delay: Duration,
) -> (
    Arc<MarketplaceState>,
    Router,
    Arc<parking_lot::Mutex<Value>>,
    tokio::task::JoinHandle<()>,
    HeaderMap,
) {
    let served = Arc::new(parking_lot::Mutex::new(receipt(vec![transfer()])));
    let mock = {
        let served = served.clone();
        move |Json(req): Json<Value>| {
            let result = match req["method"].as_str().unwrap() {
                "eth_chainId" => json!("0x1"),
                "eth_getTransactionReceipt" => served.lock().clone(),
                "eth_getBlockByNumber" => {
                    json!({"number":format!("{BLOCK:#x}"),"hash":hash('a'),"transactions":[hash('c')]})
                }
                _ => panic!(),
            };
            async move {
                tokio::time::sleep(delay).await;
                Json(json!({"jsonrpc":"2.0","id":req["id"],"result":result}))
            }
        }
    };
    let rpc = Router::new().route("/", post(mock));
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("1=http://{}/", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, rpc).await.unwrap() });
    let settings = market::Settings::for_tests().with_market(market::MarketSettings {
        trade_rpc_urls: RpcEndpoints::from_env(Some(&url)),
        ..Default::default()
    });
    let state = Arc::new(MarketplaceState::new(
        pool,
        crate::http::Outbound::for_tests(),
        settings,
    ));
    state
        .test_allow_loopback
        .store(true, std::sync::atomic::Ordering::Relaxed);
    let app = Router::new().nest("/shop-api", market::market_router(state.clone()));
    let headers = signed(&body(), &format!("/shop-api{PATH}"), "dcl:marketplace").await;
    (state, app, served, server, headers)
}

#[tokio::test]
async fn slow_rpc_leaves_only_the_remaining_time_for_a_blocked_read() {
    let Some(db) = OwnDb::create("blocked_effect").await else {
        return;
    };
    let (state, app, _served, server, headers) =
        fixture(db.pool.clone(), Duration::from_millis(550)).await;
    let mut blocker = db.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.nft_event IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let locks = "SELECT EXISTS (SELECT FROM pg_locks WHERE relation='shop.nft_event'::regclass AND NOT granted)";
    let blocked = async {
        while !sqlx::query_scalar::<_, bool>(locks)
            .fetch_one(&mut *blocker)
            .await
            .unwrap()
        {
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let ((status, result), observed) = tokio::join!(
        call(&app, body(), headers),
        timeout(Duration::from_secs(3), blocked)
    );
    observed.expect("the request must have reached the locked table");
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(result.get("status").is_none());
    tokio::time::sleep(Duration::from_millis(400)).await;
    let waiting = sqlx::query_scalar::<_, bool>(locks)
        .fetch_one(&mut *blocker)
        .await
        .unwrap();
    assert!(!waiting);
    blocker.rollback().await.unwrap();
    server.abort();
    drop((app, state));
    db.drop().await;
}

async fn publication(
    state: &MarketplaceState,
    net: ChainNet,
    q: &Query,
    block: i64,
    hash: &str,
    events: &[Event],
    signer: &str,
) -> sqlx::Result<Option<bool>> {
    published(
        state,
        net,
        q,
        (block, hash),
        events,
        signer,
        Instant::now() + Duration::from_millis(2500),
    )
    .await
}
#[tokio::test]
async fn same_position_needs_matching_order_terms_and_traded_assets() {
    let Some(db) = OwnDb::create("order_effect").await else {
        return;
    };
    let st = MarketplaceState::new(
        db.pool.clone(),
        crate::http::Outbound::for_tests(),
        market::Settings::for_tests(),
    );
    let net = ChainNet::Ethereum;
    let q = query();
    let viewer = address();
    let h = hash('a');
    let market = nft::deployments::Deployments::for_chain(net, 1)
        .unwrap()
        .markets[0]
        .0;
    let data = format!(
        "{}{:0>64}{:064x}{:064x}",
        hash('4'),
        &nft::DCL_REGISTRAR[2..],
        8,
        1000
    );
    let order = log(
        market,
        &[nft::TOPIC_ORDER_CREATED, &hash('1'), &party()],
        &data,
    );
    let (venue, _, v3) = *trade_events::deployments(1).last().unwrap();
    let mut r: Receipt = serde_json::from_value(receipt(vec![order, transfer()])).unwrap();
    let mut traded =
        trade_events::tests::traded_log(100_000_000, 2, venue, &viewer, &viewer, "0x1234", 1, v3);
    traded.transaction_hash = Some(q.tx_hash.clone());
    traded.block_hash = Some(h.clone());
    let marker = trade_events::decode_log(&traded, 1).unwrap().unwrap();
    r.logs[1].log = traded;
    let es = events(&q, &r, BLOCK).unwrap();
    let read = || publication(&st, net, &q, BLOCK, &h, &es, &viewer);
    sqlx::query("INSERT INTO shop.chain_cursor(indexer, network, start_block,last_block,last_block_hash,fold_through,folded_block,folded_at,full_history,chain_id)
         SELECT src,'ethereum',0,$1,$2,$1,$1,timezone('UTC', now()),true,1 FROM unnest(ARRAY['nft','trade_events']) src").bind(BLOCK+1).bind(hash('b')).execute(&db.pool).await.unwrap();
    let mut tx = db.pool.begin().await.unwrap();
    trade_events::insert_events(&mut tx, net, &[marker])
        .await
        .unwrap();
    tx.commit().await.unwrap();
    sqlx::query("INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,from_address,amount,expires_at,detail,tx_hash)
         VALUES ('ethereum',$1,1,1,'order_created',$2,$3,$4::text::numeric,$5,8,$6,$7,$8)")
        .bind(BLOCK).bind(market).bind(nft::DCL_REGISTRAR).bind(alloy_primitives::U256::from_str_radix(&hash('1')[2..],16).unwrap().to_string())
        .bind(&viewer).bind(nft::expires_ms(1000)).bind(hash('4')).bind(&q.tx_hash).execute(&db.pool).await.unwrap();
    assert_eq!(read().await.unwrap(), Some(true));
    for edit in ["amount=9", "amount=8,detail=NULL", "expires_at=42"] {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE shop.nft_event SET {edit}"
        )))
        .execute(&db.pool)
        .await
        .unwrap();
        assert_eq!(read().await.unwrap(), Some(false));
        sqlx::query("UPDATE shop.nft_event SET detail=$1")
            .bind(hash('4'))
            .execute(&db.pool)
            .await
            .unwrap();
    }
    sqlx::query("UPDATE shop.nft_event SET expires_at=$1")
        .bind(nft::expires_ms(1000))
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(true));
    sqlx::query("UPDATE shop.trade_event SET assets=NULL")
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(false));
    drop(st);
    db.drop().await;
}
