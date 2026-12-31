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
    let all = events(&query(), &r, BLOCK).unwrap();
    assert!(!within_budget(&all, &address()));
    assert!(within_budget(&all, nft::ZERO_ADDRESS));
    r.logs.pop();
    assert!(within_budget(
        &events(&query(), &r, BLOCK).unwrap(),
        &address()
    ));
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
    let state = market::tests::support::state_without_db();
    let app = Router::new().nest("/shop-api", market::market_router(state.clone()));
    let limits = &state.effects;
    let chain = limits.chains.of("ethereum".into());
    let _full = chain.try_acquire_many(16).unwrap();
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
    assert!(limits.accounts.is_empty());
    let valid = signed(&payload, &path, "dcl:marketplace").await;
    let full = limits.signatures.try_acquire_many(32).unwrap();
    assert_eq!(
        call(&app, body(), valid.clone()).await.0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert!(limits.accounts.is_empty());
    drop(full);
    assert_eq!(
        call(&app, body(), valid).await.0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert!(!limits.accounts.is_empty());
    assert_eq!(limits.flights.reads_started(), 0);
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
    let (state, app, served, server, headers) = fixture(db.pool.clone(), Duration::ZERO, 1).await;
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

/// A pass commits windows past the published block before it folds them. What
/// is published stays so, and only for the block hash the fold stands on.
#[tokio::test]
async fn a_pass_ahead_of_the_fold_keeps_its_effects_published() {
    let Some(db) = OwnDb::create("effects_ahead").await else {
        return;
    };
    let (state, app, served, server, headers) = fixture(db.pool.clone(), Duration::ZERO, 1).await;
    sqlx::query("INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,from_address,to_address,tx_hash)
         VALUES ('ethereum',$1,1,1,'transfer',$2,$2,$3::text::numeric,$4,$5,$6)")
        .bind(BLOCK).bind(nft::DCL_REGISTRAR).bind(alloy_primitives::U256::from_str_radix(&hash('1')[2..],16).unwrap().to_string())
        .bind(nft::ZERO_ADDRESS).bind(address()).bind(hash('c')).execute(&db.pool).await.unwrap();
    sqlx::query("INSERT INTO shop.chain_cursor(indexer,network,start_block,last_block,last_block_hash,fold_through,folded_block,folded_at,full_history,chain_id)
         VALUES ('nft','ethereum',0,$1,$2,$3,$3,timezone('UTC', now()),true,1)")
        .bind(BLOCK + 1).bind(hash('b')).bind(BLOCK).execute(&db.pool).await.unwrap();
    let checkpoint = |digit: char| {
        sqlx::query("INSERT INTO shop.chain_checkpoint(indexer,network,block_number,block_hash,block_time) VALUES ('nft','ethereum',$1,$2,1)
             ON CONFLICT (indexer,network,block_number) DO UPDATE SET block_hash=EXCLUDED.block_hash")
            .bind(BLOCK).bind(hash(digit)).execute(&db.pool)
    };
    checkpoint('a').await.unwrap();
    let (status, result) = call(&app, body(), headers.clone()).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["published"], true, "{result}");

    let q = query();
    let r: Receipt = serde_json::from_value(served.lock().clone()).unwrap();
    let es = events(&q, &r, BLOCK).unwrap();
    let (block_hash, viewer) = (hash('a'), address());
    let read = || {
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
    checkpoint('b').await.unwrap();
    assert_eq!(read().await.unwrap(), Some(false), "another hash");
    // The hash of a later block says nothing about the fold's.
    for change in [
        "DELETE FROM shop.chain_checkpoint",
        "UPDATE shop.chain_cursor SET last_block_hash = '0x' || repeat('a', 64)",
    ] {
        sqlx::query(change).execute(&db.pool).await.unwrap();
        assert_eq!(read().await.unwrap(), Some(false), "no hash: {change}");
    }
    checkpoint('a').await.unwrap();
    assert_eq!(read().await.unwrap(), Some(true));
    sqlx::query("UPDATE shop.chain_cursor SET last_block = $1, fold_through = $1 - 1, folded_block = $1 - 1")
        .bind(BLOCK)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(read().await.unwrap(), Some(false), "read and not folded");
    server.abort();
    drop(app);
    drop(state);
    db.drop().await;
}

#[test]
fn bursts_and_new_hashes_have_separate_wallet_limits() {
    let checks = Checks::default();
    let signer = address();
    for _ in 0..8 {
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

#[test]
fn full_history_keeps_admitting_other_wallets_without_refreshing_retries() {
    let mut recent = Recent::default();
    let now = std::time::Instant::now();
    let later = now + Duration::from_secs(1);
    let first = query();
    let polygon = Query {
        chain_id: 137,
        ..query()
    };
    assert!(recent.admit("first", &first, now));
    assert!(recent.admit("first", &polygon, now));
    for n in 2..8 {
        assert!(recent.admit(
            "first",
            &Query {
                chain_id: 1,
                tx_hash: format!("0x{n:064x}")
            },
            now
        ));
    }
    for n in 8..16384 {
        assert!(recent.admit(&n.to_string(), &first, now));
    }
    assert!(recent.admit("first", &first, later));
    assert!(!recent.admit(
        "first",
        &Query {
            tx_hash: hash('f'),
            ..query()
        },
        later
    ));
    assert_eq!(recent.expiry.len(), 16384);
    assert_eq!(recent.expiry.front().unwrap().0, now);
    assert_eq!(recent.by_wallet["first"].len(), 8);
    assert!(recent.admit("new", &first, later));
    assert_eq!(recent.expiry.len(), 16384);
    assert_eq!(recent.by_wallet["first"].len(), 7);
    assert_eq!(recent.by_wallet["first"][0], (137, hash('c')));
    assert!(recent.admit("first", &first, later));
    assert!(recent.admit("new", &first, now + Duration::from_secs(60)));
    assert_eq!(recent.by_wallet.len(), 2);
    assert_eq!(recent.expiry.len(), 2);
    assert_eq!(recent.by_wallet["first"], [(1, hash('c'))]);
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
    // A legacy purchase has two readers. The transfer alone cannot close the order.
    let venue = nft::deployments::Deployments::for_chain(ChainNet::Ethereum, 1)
        .unwrap()
        .markets[0]
        .0;
    let data = format!("{}{:0>64}{:064x}", hash('4'), &l.land_registry[2..], 8);
    let mut order = log(
        venue,
        &[nft::TOPIC_ORDER_SUCCESSFUL, &hash('1'), &party(), &party()],
        &data,
    );
    order["logIndex"] = json!("0x2");
    let mut movement = transfer();
    movement["address"] = json!(l.land_registry);
    let sale: Receipt = serde_json::from_value(receipt(vec![movement, order])).unwrap();
    let sale_events = events(&q, &sale, BLOCK).unwrap();
    let purchase = || {
        publication(
            &st,
            ChainNet::Ethereum,
            &q,
            BLOCK,
            &h,
            &sale_events,
            &viewer,
        )
    };
    assert_eq!(purchase().await.unwrap(), Some(false));
    assert_eq!(
        publication(
            &st,
            ChainNet::Ethereum,
            &q,
            BLOCK,
            &h,
            &sale_events[1..],
            &viewer
        )
        .await
        .unwrap(),
        None
    );
    sqlx::query("INSERT INTO shop.chain_cursor(indexer, network, start_block,last_block,last_block_hash,fold_through,folded_block,folded_at,full_history,chain_id)
         VALUES ('nft','ethereum',0,$1,$2,$1,$1,timezone('UTC', now()),true,1)").bind(BLOCK).bind(&h).execute(&db.pool).await.unwrap();
    let success = nft::decode_log(&sale.logs[1].log, 1).unwrap().unwrap();
    sqlx::query("INSERT INTO shop.nft_event(network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,from_address,to_address,amount,detail,tx_hash)
         VALUES ('ethereum',$1,2,1,'order_successful',$2,$3,$4::text::numeric,$5,$5,8,$6,$7)")
        .bind(BLOCK).bind(venue).bind(l.land_registry).bind(success.token_id).bind(&viewer).bind(hash('4')).bind(&q.tx_hash)
        .execute(&db.pool).await.unwrap();
    assert_eq!(purchase().await.unwrap(), Some(true));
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
    chain: i64,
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
                "eth_chainId" => json!(format!("0x{chain:x}")),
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
    let url = format!("{chain}=http://{}/", socket.local_addr().unwrap());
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
    let payload = if chain == 1 { body() } else { polygon_body() };
    let headers = signed(&payload, &format!("/shop-api{PATH}"), "dcl:marketplace").await;
    (state, app, served, server, headers)
}

#[tokio::test]
async fn slow_rpc_leaves_only_the_remaining_time_for_a_blocked_read() {
    let Some(db) = OwnDb::create("blocked_effect").await else {
        return;
    };
    let (state, app, _served, server, headers) =
        fixture(db.pool.clone(), Duration::from_millis(550), 1).await;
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
        assert_slots(&state.effects, 1, 0, 0, 1);
    };
    let ((status, result), observed) = tokio::join!(
        call(&app, body(), headers),
        timeout(Duration::from_secs(3), blocked)
    );
    observed.expect("the request must have reached the locked table");
    assert_slots(&state.effects, 0, 0, 0, 0);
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
fn polygon_body() -> String {
    json!({"chainId":137,"txHash":hash('c')}).to_string()
}

fn fee_log() -> Value {
    let emitter = format!("0x{:040x}", 0x1010);
    let topic = format!(
        "{:#x}",
        alloy_primitives::keccak256(
            b"LogFeeTransfer(address,address,address,uint256,uint256,uint256,uint256,uint256)"
        )
    );
    log(
        &emitter,
        &[&topic, &party(), &party(), &party()],
        &format!("0x{}", "00".repeat(160)),
    )
}

#[tokio::test]
async fn polygon_revert_with_a_fee_log_is_final_only_on_the_observed_block() {
    let Some(db) = OwnDb::create("fee_effect").await else {
        return;
    };
    let (state, app, served, server, headers) = fixture(db.pool.clone(), Duration::ZERO, 137).await;
    let mut failed = receipt(vec![fee_log()]);
    failed["status"] = json!("0x0");
    *served.lock() = failed;
    let (status, result) = call(&app, polygon_body(), headers.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result, json!({"status":"reverted","published":false}));
    served.lock()["blockHash"] = json!(hash('b'));
    assert_eq!(
        call(&app, polygon_body(), headers.clone()).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    served.lock()["padding"] = json!("0".repeat(383 * 1024));
    assert_eq!(
        call(&app, polygon_body(), headers).await.0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    server.abort();
    drop((app, state));
    db.drop().await;
}

// Exercise the cart's maximum quantity with both kinds of Traded payload.
// Include the fee, royalty and seller transfers and room for issue, coupon,
// allowance and token bookkeeping logs on each line.
fn full_cart(item: &str) -> Value {
    use crate::evm::abi::offchain::{Coupon, Trade};
    use alloy_sol_types::SolValue;
    let coupon_topic = format!("{:#x}", alloy_primitives::keccak256(b"CouponApplied(address,bytes32,bytes32,(bytes,(uint256,uint256,uint256,bytes32,uint256,uint256,bytes32,bytes32[],(address,bytes4,bytes,bool)[]),address,bytes,bytes))"));
    let manager = format!("0x{}", "9".repeat(40));
    let (venue, _, v3) = *trade_events::deployments(137).last().unwrap();
    let mana = market::listings::mana_token(137).unwrap();
    let seller = format!("0x{}", "2".repeat(40));
    let mut logs = Vec::new();
    for i in 1..=30_u64 {
        let mut traded = trade_events::tests::traded_log(
            100_000_000,
            i,
            venue,
            &address(),
            &seller,
            &format!("0x{i:0128x}1b"),
            1,
            v3,
        );
        if i % 2 == 0 {
            traded = trade_events::tests::primary_trade_log(traded, &address(), mana, 1);
        }
        let (mut terms,) =
            <(Trade,)>::abi_decode_params(&hex::decode(&traded.data[2..]).unwrap()).unwrap();
        terms.sent[0].contractAddress = item.parse().unwrap();
        terms.sent[0].value = alloy_primitives::U256::from(i);
        terms.received[0].contractAddress = mana.parse().unwrap();
        let coupon = if i % 2 == 0 && i % 6 != 0 {
            let coupon = Coupon {
                checks: terms.checks.clone(),
                signature: vec![0x11; 65].into(),
                couponAddress: manager.parse().unwrap(),
                data: vec![0x22; 96].into(),
                callerData: vec![0x33; 192].into(),
            };
            let data = format!("0x{}", hex::encode((coupon,).abi_encode_params()));
            logs.push(log(
                &manager,
                &[&coupon_topic, &party(), &traded.topics[2], &hash('3')],
                &data,
            ));
            1
        } else {
            0
        };
        traded.data = format!("0x{}", hex::encode((terms,).abi_encode_params()));
        let topics: Vec<_> = traded.topics.iter().map(String::as_str).collect();
        logs.push(log(venue, &topics, &traded.data));
        let owner = if i % 2 == 0 {
            hash('0')
        } else {
            trade_events::tests::topic_of(&seller)
        };
        logs.push(log(
            item,
            &[
                nft::TOPIC_TRANSFER,
                &owner,
                &party(),
                &format!("0x{i:064x}"),
            ],
            "0x",
        ));
        for payee in [2, 3, 4] {
            logs.push(log(
                mana,
                &[nft::TOPIC_TRANSFER, &party(), &format!("0x{payee:064x}")],
                &hash('1'),
            ));
        }
        for _ in coupon..5 {
            let bytes = 96;
            logs.push(log(
                venue,
                &[&hash('d'), &hash('e'), &hash('a')],
                &format!("0x{}", "00".repeat(bytes)),
            ));
        }
    }
    logs.push(fee_log());
    for (i, row) in logs.iter_mut().enumerate() {
        row["logIndex"] = json!(format!("0x{i:x}"));
    }
    receipt(logs)
}

#[tokio::test]
async fn polygon_cart_checks_movements_and_execution_markers_separately() {
    let Some(db) = OwnDb::create("cart_effect").await else {
        return;
    };
    let (state, app, served, server, headers) = fixture(db.pool.clone(), Duration::ZERO, 137).await;
    let item = format!("0x{}", "8".repeat(40));
    sqlx::query("INSERT INTO shop.collections(network,contract_address,chain_id,name,creator,owner,urn,is_completed,is_approved,is_editable,created_at,updated_at,reviewed_at,mirrored_at)
    VALUES('matic',$1,137,'test','test','test','test',true,true,false,1,1,1,now())").bind(&item).execute(&db.pool).await.unwrap();
    let cart = full_cart(&item);
    let bytes = serde_json::to_vec(&cart).unwrap().len();
    assert!(bytes < 383 * 1024 - 128, "{bytes}");
    eprintln!("synthetic 30-unit cart receipt bytes {bytes}");
    let q = Query {
        chain_id: 137,
        ..query()
    };
    let raw: Receipt = serde_json::from_value(cart.clone()).unwrap();
    let decoded = events(&q, &raw, BLOCK).unwrap();
    assert_eq!(
        decoded.iter().filter(|e| e.involves(&address())).count(),
        30
    );
    assert_eq!(decoded.iter().filter(|e| e.marker()).count(), 30);
    assert_eq!(cart["logs"].as_array().unwrap().len(), 301);
    let execution = cart["logs"][0].clone();
    *served.lock() = cart;
    let read = || call(&app, polygon_body(), headers.clone());
    let busy = state.effects.publications.try_acquire_many(16).unwrap();
    assert_eq!(read().await.0, StatusCode::TOO_MANY_REQUESTS);
    drop(busy);
    let (a, b, c, d) = tokio::join!(read(), read(), read(), read());
    for (status, result) in [a, b, c, d] {
        assert_eq!(status, StatusCode::OK);
        assert_eq!(result["status"], "included");
        assert_eq!(result["published"], false);
    }
    assert_eq!(state.effects.attempts.lock().expiry.len(), 1);
    for (n, marker) in [(33, false), (33, true), (321, false)] {
        let mut logs = Vec::new();
        for i in 0..n {
            let mut row = if n > 320 {
                fee_log()
            } else if marker {
                execution.clone()
            } else {
                transfer()
            };
            row["logIndex"] = json!(format!("0x{i:x}"));
            logs.push(row);
        }
        *served.lock() = receipt(logs);
        assert_eq!(read().await.0, StatusCode::UNPROCESSABLE_ENTITY);
    }
    server.abort();
    drop((app, state));
    db.drop().await;
}

#[test]
fn payment_token_is_never_an_nft_even_for_a_recipient() {
    for chain_id in [1, 137, 11155111, 80002] {
        let q = Query {
            chain_id,
            ..query()
        };
        let mana = market::listings::mana_token(chain_id).unwrap();
        let other = trade_events::tests::topic_of(&format!("0x{}", "2".repeat(40)));
        for (src, dst) in [(party(), other.clone()), (other, party())] {
            let payment = log(mana, &[nft::TOPIC_TRANSFER, &src, &dst], &hash('1'));
            let r: Receipt = serde_json::from_value(receipt(vec![payment])).unwrap();
            assert!(events(&q, &r, BLOCK).unwrap().is_empty());
        }
    }
}

#[test]
fn four_tabs_can_follow_one_cart_for_the_first_minute() {
    let checks = Checks::default();
    let start = std::time::Instant::now();
    for (second, debt) in [(0, 4.), (3, 5.), (9, 4.), (21, 4.), (51, 4.)] {
        let now = start + Duration::from_secs(second);
        for _ in 0..4 {
            let _slot = checks.source(None).unwrap();
            checks.accounts.take_at("user", 1, now).unwrap();
            assert!(checks.attempts.lock().admit("user", &query(), now));
        }
        assert!((checks.accounts.spent_at("user", now) - debt).abs() < 0.001);
    }
    assert_eq!(checks.attempts.lock().expiry.len(), 1);
}

#[test]
fn source_spends_both_ipv6_prefixes_and_groups_mapped_ipv4() {
    let checks = Checks::default();
    for subnet in 0..4 {
        for host in 1..=120 {
            assert!(
                checks
                    .source(Some(&format!("2001:db8:1:{subnet}::{host}")))
                    .is_ok()
            );
        }
        assert!(
            checks
                .source(Some(&format!("2001:db8:1:{subnet}::ffee")))
                .is_err()
        );
    }
    assert!(checks.source(Some("2001:db8:1:5::1")).is_err());
    let held = (1..=8)
        .map(|subnet| {
            checks
                .source(Some(&format!("2001:db8:2:{subnet}::1")))
                .unwrap()
        })
        .collect::<Vec<_>>();
    assert!(checks.source(Some("2001:db8:2:9::1")).is_err());
    drop(held);
    assert!(checks.source(Some("2001:db8:2:9::1")).is_ok());
    for _ in 0..120 {
        assert!(checks.source(Some("::ffff:192.0.2.1")).is_ok());
    }
    assert!(checks.source(Some("192.0.2.1")).is_err());
    assert!(checks.source(Some("192.0.2.2")).is_ok());
}

#[tokio::test]
async fn missing_and_ambiguous_proxy_clients_share_one_bucket() {
    let state = market::tests::support::state_without_db_settings(
        market::Settings::for_tests().with_market(market::MarketSettings {
            trusted_proxy_cidrs: vec!["10.0.0.0/8".parse().unwrap()],
            ..Default::default()
        }),
    );
    let app = Router::new().nest("/shop-api", market::market_router(state.clone()));
    for _ in 0..30 {
        assert_eq!(
            call(&app, body(), HeaderMap::new()).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
    let proxy = app.layer(axum::Extension(ConnectInfo(
        "10.0.0.1:8080".parse::<std::net::SocketAddr>().unwrap(),
    )));
    let mut headers = HeaderMap::new();
    headers.append("x-real-ip", "8.8.8.8".parse().unwrap());
    assert_eq!(
        call(&proxy, body(), headers.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    headers.append("x-real-ip", "8.8.4.4".parse().unwrap());
    assert_eq!(
        call(&proxy, body(), headers).await.0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert!(state.effects.accounts.is_empty());
}

fn assert_slots(
    checks: &Checks,
    wallet: usize,
    signature: usize,
    chain: usize,
    publication: usize,
) {
    assert_eq!(
        checks
            .active_sources
            .of("unattributed".into())
            .available_permits(),
        8 - wallet - signature
    );
    assert_eq!(checks.signatures.available_permits(), 32 - signature);
    assert_eq!(checks.wallets.of(address()).available_permits(), 4 - wallet);
    assert_eq!(
        checks.chains.of("ethereum".into()).available_permits(),
        16 - chain
    );
    assert_eq!(checks.publications.available_permits(), 16 - publication);
}

struct StalledVerifier(tokio::sync::Notify);
#[async_trait::async_trait]
impl crate::auth::eip1654::Eip1654Validator for StalledVerifier {
    fn fresh_validator(&self) -> Option<&dyn crate::auth::eip1654::Eip1654Validator> {
        Some(self)
    }
    async fn validate_signature(
        &self,
        _: &str,
        _: &[u8],
        _: &[u8],
    ) -> Result<bool, crate::auth::AuthError> {
        self.0.notify_one();
        std::future::pending().await
    }
}

#[tokio::test]
async fn stalled_contract_signature_holds_only_source_and_verifier() {
    let mut state = market::tests::support::state_without_db();
    let verifier = Arc::new(StalledVerifier(tokio::sync::Notify::new()));
    Arc::get_mut(&mut state).unwrap().eip1654 = Some(verifier.clone());
    let app = Router::new().nest("/shop-api", market::market_router(state.clone()));
    let mut headers = signed(&body(), &format!("/shop-api{PATH}"), "dcl:marketplace").await;
    let key = "x-identity-auth-chain-1";
    let mut link: Value = serde_json::from_slice(headers[key].as_bytes()).unwrap();
    link["type"] = json!("ECDSA_EIP_1654_SIGNED_ENTITY");
    headers.insert(key, link.to_string().parse().unwrap());
    let ((status, _), ()) = tokio::join!(call(&app, body(), headers), async {
        timeout(Duration::from_secs(2), verifier.0.notified())
            .await
            .unwrap();
        assert_slots(&state.effects, 0, 1, 0, 0);
    });
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_slots(&state.effects, 0, 0, 0, 0);
    assert!(state.effects.accounts.is_empty());
}

#[tokio::test]
async fn followers_keep_chain_slots_after_cancellation_until_rpc_timeout() {
    let pool = market::tests::support::state_without_db().pool.clone();
    let (state, app, _served, server, headers) = fixture(pool, Duration::from_secs(5), 1).await;
    let read = || call(&app, body(), headers.clone());
    let limits = &state.effects;
    let mut leader = Box::pin(read());
    tokio::select! {
        _=&mut leader=>panic!("reader finished early"),
        ()=limits.flights.until(|f| f.in_flight()==1)=>{}
    }
    let mut followers = Box::pin(async { tokio::join!(read(), read(), read()) });
    tokio::select! {
        _=&mut followers=>panic!("followers finished early"),
        ()=limits.flights.until(|f|f.joins()==3)=>{}
    }
    assert_slots(limits, 4, 0, 4, 0);
    assert_eq!(read().await.0, StatusCode::TOO_MANY_REQUESTS);
    drop(leader);
    assert_slots(limits, 3, 0, 3, 0);
    let (a, b, c) = followers.await;
    for (status, _) in [a, b, c] {
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
    assert_eq!(limits.flights.reads_started(), 4);
    assert_slots(limits, 0, 0, 0, 0);
    server.abort();
}
