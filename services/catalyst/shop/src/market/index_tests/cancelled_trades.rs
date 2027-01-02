use super::*;
use crate::market::market_router;
use crate::shared::signed_fetch::test_support::{address, signed_headers};
use tower::ServiceExt;

const PATH: &str = "/v1/cancelled-trades";
const QUERY: &str = "/v1/cancelled-trades?reason=contract_signature_index_bump";

async fn listing(pool: &PgPool, signer: &str, venue: &str, token: i64, created: i64) -> uuid::Uuid {
    let id = uuid::Uuid::new_v4();
    let key = format!("0x{:064x}", id.as_u128());
    sqlx::query("INSERT INTO shop.trades(id,network,chain_id,signature,hashed_signature,checks,signer,
        type,expires_at,effective_since,created_at,contract)
        VALUES($1,'MATIC',137,$2,$2,'{\"signerSignatureIndex\":0,\"contractSignatureIndex\":0,\"uses\":1}',
            $3,'public_nft_order',timezone('UTC',now())+interval '1 hour',
            to_timestamp($4) AT TIME ZONE 'UTC',to_timestamp($4) AT TIME ZONE 'UTC',$5)")
        .bind(id).bind(key).bind(signer).bind(created as f64).bind(venue)
        .execute(pool).await.unwrap();
    sqlx::query(
        "WITH asset AS (
        INSERT INTO shop.trade_assets(trade_id,direction,asset_type,contract_address)
        VALUES($1,'sent',3,$2) RETURNING id)
        INSERT INTO shop.trade_assets_erc721(asset_id,token_id)
        SELECT id,$3 FROM asset",
    )
    .bind(id)
    .bind(CARL)
    .bind(token.to_string())
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "WITH price AS (
        INSERT INTO shop.trade_assets(trade_id,direction,asset_type,contract_address)
        VALUES($1,'received',1,$2) RETURNING id)
        INSERT INTO shop.trade_assets_erc20(asset_id,amount) SELECT id,1000 FROM price",
    )
    .bind(id)
    .bind(listings::mana_token(137))
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Publishes the indexes the route reads, and gives `owner` the first 12 tokens
/// of `CARL`'s collection.
async fn publish(pool: &PgPool, owner: &str) {
    sqlx::query(
        "INSERT INTO shop.chain_cursor(indexer,network,chain_id,start_block,last_block,
        full_history,folded_block,folded_at)
        SELECT ix,n,c,1,12,true,10,timezone('UTC',now())
        FROM unnest(ARRAY['nft','trade_events']) ix
        CROSS JOIN (VALUES ('ethereum',1),('matic',137)) networks(n,c)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO shop.mirror_state(mirror,network,source_url,last_complete_pass_at)
        SELECT 'items',net,'test',timezone('UTC',now()) FROM unnest(ARRAY['ethereum','matic']) net",
    )
    .execute(pool)
    .await
    .unwrap();
    seed_item(
        pool,
        "matic",
        CARL,
        1,
        "cancelled-hat",
        "Hat",
        "wearable_v2",
        "hat",
    )
    .await;
    sqlx::query(
        "INSERT INTO shop.nft(network,contract_address,token_id,owner,item_id,minted_block,
        minted_at,transferred_block,transferred_log,transferred_at)
        SELECT 'matic',$1,token,$2,1,1,1,1,1,1 FROM generate_series(1,12) token",
    )
    .bind(CARL)
    .bind(owner)
    .execute(pool)
    .await
    .unwrap();
}

async fn signed_get(app: &axum::Router, path: &str) -> (StatusCode, Value) {
    let headers = signed_headers("get", PATH, r#"{"signer":"dcl:marketplace"}"#, true).await;
    let mut request = axum::http::Request::builder()
        .uri(path)
        .body(axum::body::Body::empty())
        .unwrap();
    *request.headers_mut() = headers;
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

/// A listing its venue's raise cancelled is offered again, unless a later one of
/// the same token is on a venue no raise took past it. The listings are on the
/// three contracts, and V2 has no raise.
#[tokio::test]
async fn a_later_listing_replaces_a_cancelled_one_only_where_no_raise_passed_it() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let pool = &db.pool;
    let signer = address();
    let settings = index_settings(100, 20);
    let app = market_router(state_over(pool.clone(), "http://127.0.0.1", settings, true));
    publish(pool, &signer).await;
    let venues = [0, 1, 2].map(|i| trade_events::marketplaces(ChainNet::Matic)[i].0);
    let raised_to = [2, 0, 1];
    for (venue, block, index) in [(0, 9, 1), (0, 10, 2), (2, 10, 1)] {
        sqlx::query(
            "INSERT INTO shop.trade_event(network,block_number,log_index,block_time,
            marketplace_address,kind,caller,new_index,tx_hash)
            VALUES ('matic',$1,$2,200,$3,'contract_index_increased',$3,$4,'0x')",
        )
        .bind(block)
        .bind(venue)
        .bind(venues[venue as usize])
        .bind(index)
        .execute(pool)
        .await
        .unwrap();
    }
    // (token, whether a raise passed it, whether it was used before that, id)
    let mut listings = Vec::new();
    let mut seed = 17_u32;
    for n in 0..96_i64 {
        seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        let (venue, index) = ((seed >> 8) as usize % 3, (seed >> 12) % 3);
        let (used, token) = ((seed >> 16).is_multiple_of(3), n % 12 + 1);
        let id = listing(pool, &signer, venues[venue], token, 100 + n).await;
        sqlx::query(
            "WITH index AS (UPDATE shop.trades SET checks=checks||jsonb_build_object('contractSignatureIndex',$2)
                WHERE id=$1),
            digest AS (INSERT INTO shop.trade_chain_state(trade_id,network,digest,status,folded_block)
                SELECT id,'matic','0x'||$3,'open',10 FROM shop.trades WHERE id=$1 AND contract=$4)
            INSERT INTO shop.trade_event(network,block_number,log_index,block_time,marketplace_address,
                kind,caller,signer,hashed_signature,tx_hash)
            SELECT 'matic',8,$3,199,contract,'traded',signer,signer,hashed_signature,'0x'
            FROM shop.trades WHERE id=$1 AND $5",
        )
        .bind(id)
        .bind(i64::from(index))
        .bind(n)
        .bind(venues[2])
        .bind(used)
        .execute(pool)
        .await
        .unwrap();
        listings.push((token, raised_to[venue] > index, used, id));
    }
    let offered: std::collections::BTreeMap<i64, uuid::Uuid> = listings
        .iter()
        .enumerate()
        .filter(|(n, (token, passed, used, _))| {
            let mut later = listings[n + 1..].iter().filter(|l| l.0 == *token);
            *passed && !used && later.all(|l| l.1)
        })
        .map(|(_, (token, _, _, id))| (*token, *id))
        .collect();
    // Half of them have a later listing, which a raise cancelled too.
    let replaced = listings[84..]
        .iter()
        .filter(|last| offered.get(&last.0).is_some_and(|id| *id != last.3))
        .count();
    assert_eq!((offered.len(), replaced), (6, 3));

    let (status, body) = signed_get(&app, QUERY).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let answered: std::collections::BTreeMap<i64, uuid::Uuid> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|trade| {
            (
                trade["asset"]["tokenId"].as_str().unwrap().parse().unwrap(),
                trade["id"].as_str().unwrap().parse().unwrap(),
            )
        })
        .collect();
    assert_eq!(answered, offered);
    assert_eq!(body["total"], offered.len());
    db.drop().await;
}

#[tokio::test]
async fn cancelled_trades_prove_the_bump_against_the_signed_wallet_and_published_history() {
    let Some(db) = ScratchDb::create().await else {
        return;
    };
    let pool = &db.pool;
    let signer = address();
    let venue = listings::offchain_marketplace_v2(137).unwrap().address;
    let other_venue = listings::offchain_marketplace_v3(137).unwrap().address;
    let state = state_over(
        pool.clone(),
        "http://127.0.0.1",
        index_settings(100, 20),
        true,
    );
    let app = market_router(state);
    publish(pool, &signer).await;
    sqlx::query("UPDATE shop.nft SET owner=$1 WHERE token_id=5")
        .bind(BOB)
        .execute(pool)
        .await
        .unwrap();
    let kept = listing(pool, &signer, venue, 1, 101).await;
    let individually_cancelled = listing(pool, &signer, venue, 2, 102).await;
    let executed = listing(pool, &signer, venue, 3, 103).await;
    let cancelled_later = listing(pool, &signer, venue, 4, 104).await;
    listing(pool, &signer, venue, 5, 105).await; // no longer owned
    listing(pool, &signer, venue, 6, 106).await;
    listing(pool, &signer, other_venue, 6, 107).await; // re-created
    listing(pool, BOB, venue, 7, 108).await; // another wallet
    for (log, kind, id) in [
        (
            2,
            trade_events::KIND_SIGNATURE_CANCELLED,
            individually_cancelled,
        ),
        (3, trade_events::KIND_TRADED, executed),
        (6, trade_events::KIND_SIGNATURE_CANCELLED, cancelled_later),
    ] {
        sqlx::query(
            "INSERT INTO shop.trade_event(network,block_number,log_index,block_time,
            marketplace_address, kind, caller, signer, hashed_signature, tx_hash)
            SELECT 'matic',10,$1,200,$2,$3,signer,signer,hashed_signature,'0x'||repeat('1',64)
            FROM shop.trades WHERE id=$4",
        )
        .bind(log)
        .bind(venue)
        .bind(kind)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO shop.trade_event(network,block_number,log_index,block_time,
        marketplace_address, kind, caller, new_index,tx_hash)
        VALUES ('matic',10,5,200,$1,'contract_index_increased',$1,1,'0x'||repeat('2',64)),
               ('matic',11,0,201,$2,'contract_index_increased',$2,1,'0x'||repeat('3',64))",
    )
    .bind(venue)
    .bind(other_venue)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(get_json(&app, QUERY).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(signed_get(&app, PATH).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        signed_get(&app, &format!("{QUERY}&first=0")).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        signed_get(&app, &format!("{QUERY}&type=invalid")).await.0,
        StatusCode::BAD_REQUEST
    );
    let (status, body) = signed_get(&app, &format!("{QUERY}&type=public_nft_order&first=1")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({
            "data":[{"id":cancelled_later,"type":"public_nft_order","network":"MATIC","chainId":137,
                "contract":venue,"reason":"contract_signature_index_bump","createdAt":104000,
                "expiresAt":body["data"][0]["expiresAt"],"cancelledAt":200000,
                "asset":{"contractAddress":CARL,"tokenId":"4","itemId":null,"name":"Hat","image":"https://img/cancelled-hat"},
                "price":{"assetType":1,"amount":"1000"}}],"total":2
        })
    );
    let (status, second) = signed_get(&app, &format!("{QUERY}&first=1&skip=1")).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["data"][0]["id"], json!(kept));
    assert_eq!(second["total"], 2);
    assert_eq!(
        signed_get(&app, &format!("{QUERY}&skip=2")).await,
        (StatusCode::OK, json!({"data":[],"total":2}))
    );
    assert_eq!(
        signed_get(&app, &format!("{QUERY}&type=bid")).await,
        (StatusCode::OK, json!({"data":[],"total":0}))
    );
    let ethereum_venue = listings::offchain_marketplace_v2(1).unwrap().address;
    let land = crate::land_authz::LAND_MAINNET;
    let land_trade = listing(pool, &signer, venue, 1, 109).await;
    sqlx::query("UPDATE shop.trades SET network='ETHEREUM',chain_id=1,contract=$2 WHERE id=$1")
        .bind(land_trade)
        .bind(ethereum_venue)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE shop.trade_assets SET contract_address=$2 WHERE trade_id=$1 AND asset_type=3",
    )
    .bind(land_trade)
    .bind(land.land_registry)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO shop.trade_event(network,block_number,log_index,block_time,
        marketplace_address,kind,caller,new_index,tx_hash)
        VALUES ('ethereum',10,5,200,$1,'contract_index_increased',$1,1,'0x'||repeat('4',64))",
    )
    .bind(ethereum_venue)
    .execute(pool)
    .await
    .unwrap();
    let (status, missing_land) = signed_get(&app, QUERY).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{missing_land}");
    assert_eq!(missing_land["source"], "land-authz-index");
    sqlx::query(
        "INSERT INTO land_authz.index_cursor
        (network,land_registry,estate_registry,last_block,folded_block,folded_at)
        VALUES ($1,$2,$3,10,10,timezone('UTC',now()))",
    )
    .bind(land.network)
    .bind(land.land_registry)
    .bind(land.estate_registry)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO land_authz.token_right(token_address,token_id,x,y,owner,updated_block,updated_log)
        VALUES ($1,1,0,1,$2,1,0)")
        .bind(land.land_registry).bind(&signer).execute(pool).await.unwrap();
    let (status, ready_land) = signed_get(&app, &format!("{QUERY}&first=1")).await;
    assert_eq!(status, StatusCode::OK, "{ready_land}");
    assert_eq!(ready_land["total"], 3);
    assert_eq!(ready_land["data"][0]["id"], json!(land_trade));
    assert_eq!(
        ready_land["data"][0]["asset"]["contractAddress"],
        land.land_registry
    );
    sqlx::query(
        "UPDATE shop.chain_cursor SET chain_id=80002
        WHERE network='matic' AND indexer='trade_events'",
    )
    .execute(pool)
    .await
    .unwrap();
    let (status, wrong_chain) = signed_get(&app, QUERY).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{wrong_chain}");
    assert_eq!(wrong_chain["source"], "trade-events-index");
    sqlx::query(
        "UPDATE shop.chain_cursor SET chain_id=137,folded_block=NULL,folded_at=NULL
        WHERE network='matic' AND indexer='trade_events'",
    )
    .execute(pool)
    .await
    .unwrap();
    let (status, withdrawn) = signed_get(&app, QUERY).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{withdrawn}");
    assert_eq!(withdrawn["source"], "trade-events-index");
    db.drop().await;
}
