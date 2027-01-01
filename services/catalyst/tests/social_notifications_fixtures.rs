// from: catalyrst/crates/catalyrst-conformance/fixtures/notifications/*.json (the fixtures under tests/fixtures/notifications/), catalyrst/crates/catalyrst-conformance/src/bin/replay.rs (the comparison rules)
//! The notifications conformance fixtures replayed against the in-process
//! router as `serve` mounts it (nested under `/notifications`). The old
//! fixtures are answer bodies only, so each is paired here with the request
//! that produces it and compared by shape: the key set of every object (the
//! first element of an array), scalars loosely, plus the values that are not
//! volatile (flags, counts, labels). Needs CATALYST_TEST_DATABASE_URL; one
//! scratch database for the file.

use std::sync::Arc;

use alloy::signers::{Signer, local::PrivateKeySigner};
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use catalyst::auth::{AuthLink, AuthLinkType};
use catalyst::http::Outbound;
use catalyst::shared::signed_fetch::{
    AUTH_CHAIN_HEADER_PREFIX, AUTH_METADATA_HEADER, AUTH_TIMESTAMP_HEADER, build_payload_v6,
};
use catalyst::social::notifications::{Settings, State, router};
use catalyst::social::rpc::profiles::Profiles;

use crate::db;

const ADMIN: &str = "fixture-admin-token";
const METADATA: &str = r#"{"signer":"dcl:explorer"}"#;

fn fixture(name: &str) -> Value {
    let path = format!(
        "{}/tests/fixtures/notifications/{name}.json",
        env!("CARGO_MANIFEST_DIR")
    );
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}")))
        .unwrap()
}

/// The walker's shape: object -> its keys with their shapes, array -> the
/// first element's shape (or "empty"), scalar -> "scalar" (null included).
fn shape(v: &Value) -> Value {
    match v {
        Value::Object(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), shape(v))).collect()),
        Value::Array(a) => json!({ "array": a.first().map(shape).unwrap_or(json!("empty")) }),
        _ => json!("scalar"),
    }
}

fn assert_shape(name: &str, answer: &Value) {
    let expected = fixture(name);
    assert_eq!(
        shape(answer),
        shape(&expected),
        "{name}: answer {answer} does not have the fixture's shape {expected}"
    );
}

struct Wallet(PrivateKeySigner);

impl Wallet {
    fn address(&self) -> String {
        format!("{:#x}", self.0.address()).to_lowercase()
    }

    async fn headers(&self, method: &str, path: &str) -> Vec<(String, String)> {
        let timestamp = chrono::Utc::now().timestamp_millis().to_string();
        let payload = build_payload_v6(method, path, &timestamp, METADATA);
        let signature = self
            .0
            .sign_message(payload.as_bytes())
            .await
            .unwrap()
            .to_string();
        let chain = [
            AuthLink {
                link_type: AuthLinkType::SIGNER,
                payload: format!("{:#x}", self.0.address()),
                signature: Some(String::new()),
            },
            AuthLink {
                link_type: AuthLinkType::EcdsaSignedEntity,
                payload,
                signature: Some(signature),
            },
        ];
        let mut out = vec![
            (AUTH_TIMESTAMP_HEADER.to_string(), timestamp),
            (AUTH_METADATA_HEADER.to_string(), METADATA.to_string()),
        ];
        for (i, link) in chain.iter().enumerate() {
            out.push((
                format!("{AUTH_CHAIN_HEADER_PREFIX}{i}"),
                serde_json::to_string(link).unwrap(),
            ));
        }
        out
    }
}

async fn send(
    app: &Router,
    method: &str,
    path: &str,
    headers: Vec<(String, String)>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder().method(method).uri(path);
    for (k, v) in &headers {
        req = req.header(k, v);
    }
    let req = match body {
        Some(b) => req
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(b.to_string()))
            .unwrap(),
        None => req.body(Body::empty()).unwrap(),
    };
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
        .await
        .unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or(Value::String(String::from_utf8_lossy(&bytes).into()))
    };
    (status, value)
}

#[tokio::test]
async fn the_notification_fixtures_replay_against_the_mounted_router() {
    let Some(scratch) = db::scratch_database().await else {
        return;
    };
    let state = Arc::new(State::new(
        scratch.pool.clone(),
        Profiles::new(Some(scratch.pool.clone())),
        Settings {
            admin_token: Some(ADMIN.to_string()),
            ..Settings::default()
        },
        Outbound::for_tests(),
        None,
    ));
    let app = Router::new().nest("/notifications", router(state));
    let me = Wallet(PrivateKeySigner::random());
    let other = Wallet(PrivateKeySigner::random());

    // auth-error-production.json: an unsigned request answers upstream's envelope byte
    // for byte (no `ok`, the ADR-44 sentence as the message).
    let (status, body) = send(&app, "GET", "/notifications/notifications", vec![], None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body, fixture("auth-error-production"));

    // broadcast.json: the admin bearer broadcasts one badge_granted to two wallets.
    let broadcast = json!({ "type": "badge_granted", "metadata": { "badgeId": "welcome" }, "addresses": [me.address(), other.address()] });
    let (status, body) = send(
        &app,
        "POST",
        "/notifications/notifications/broadcast",
        vec![("authorization".into(), format!("Bearer {ADMIN}"))],
        Some(broadcast.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_shape("broadcast", &body);
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["type"], json!("badge_granted"));
    assert_eq!(body["recipients"], json!(2));
    assert!(Uuid::parse_str(body["broadcastId"].as_str().unwrap()).is_ok());
    let (status, body) = send(
        &app,
        "POST",
        "/notifications/notifications/broadcast",
        vec![],
        Some(broadcast),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "no bearer: {body}");

    // list-response.json: the recipient lists it (signed fetch), one item with the fixture's keys.
    let (status, body) = send(
        &app,
        "GET",
        "/notifications/notifications?limit=10",
        me.headers("get", "/notifications/notifications").await,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_shape("list-response", &body);
    let item = &body["notifications"][0];
    assert_eq!(item["type"], json!("badge_granted"));
    assert_eq!(item["address"], json!(me.address()));
    assert_eq!(item["read"], json!(false));
    assert_eq!(item["metadata"]["badgeId"], json!("welcome"));
    assert!(
        item["timestamp"].as_str().unwrap().parse::<i64>().is_ok(),
        "epoch ms as a string: {item}"
    );
    let id = item["id"].as_str().unwrap().to_string();

    // mark-read.json: one of the fixture's three ids exists here, so `updated` is 1.
    let (status, body) = send(
        &app,
        "PUT",
        "/notifications/notifications/read",
        me.headers("put", "/notifications/notifications/read").await,
        Some(json!({ "notificationIds": [id, Uuid::new_v4().to_string(), Uuid::new_v4().to_string()] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_shape("mark-read", &body);
    assert_eq!(body["updated"], json!(1));

    // subscription.json: a pending email makes `unconfirmedEmail` appear (set-email writes the
    // row, then answers 500 because no mailer is configured, as the old service did).
    let (status, _) = send(
        &app,
        "PUT",
        "/notifications/set-email",
        me.headers("put", "/notifications/set-email").await,
        Some(json!({ "email": "pending@example.com", "isCreditsWorkflow": false })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "the unconfigured mailer answers 500 after writing the pending row"
    );
    let (status, body) = send(
        &app,
        "GET",
        "/notifications/subscription",
        me.headers("get", "/notifications/subscription").await,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The fixture's `details` lists the two flags only; the service answers the full
    // document (the flags plus one `{email, in_app}` pair per NOTIFICATION_TYPES entry),
    // so the fixture is the floor of the key set here, not the whole of it.
    let expected = fixture("subscription");
    for (key, value) in expected.as_object().unwrap() {
        if key == "details" {
            for (flag, v) in value.as_object().unwrap() {
                assert_eq!(shape(&body["details"][flag]), shape(v), "details.{flag}");
            }
        } else {
            assert_eq!(shape(&body[key]), shape(value), "{key}");
        }
    }
    // `email` is absent until confirmed, as upstream's `undefined`.
    assert!(body.get("email").is_none(), "{body}");
    assert_eq!(
        body.as_object().unwrap().len() + 1,
        expected.as_object().unwrap().len(),
        "{body}"
    );
    assert!(
        body["details"]["message_type"]["badge_granted"]["in_app"].is_boolean(),
        "{body}"
    );
    assert_eq!(body["address"], json!(me.address()));
    assert_eq!(body["unconfirmedEmail"], json!("pending@example.com"));
    assert_eq!(body["details"]["ignore_all_email"], json!(false));
    assert_eq!(body["details"]["ignore_all_in_app"], json!(false));

    // opt-out-created.json and community-opt-out.json.
    let community = Uuid::new_v4().to_string();
    let (status, body) = send(
        &app,
        "POST",
        "/notifications/subscription/opt-outs",
        me.headers("post", "/notifications/subscription/opt-outs")
            .await,
        Some(json!({ "scope": "community", "scopeId": community })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_shape("opt-out-created", &body);
    assert_eq!(
        body,
        json!({ "scope": "community", "scopeId": community, "optedOut": true })
    );
    let path = format!("/notifications/subscription/opt-outs/community/{community}");
    let (status, body) = send(&app, "GET", &path, me.headers("get", &path).await, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_shape("community-opt-out", &body);
    assert_eq!(
        body,
        json!({ "scope": "community", "scopeId": community, "optedOut": true })
    );

    scratch.teardown().await;
}

fn inbox_router(pool: &sqlx::PgPool) -> Router {
    Router::new().nest(
        "/notifications",
        router(Arc::new(State::new(
            pool.clone(),
            Profiles::new(None),
            Settings::default(),
            Outbound::for_tests(),
            None,
        ))),
    )
}

async fn set_preferences(app: &Router, wallet: &Wallet, details: Value) {
    let path = "/notifications/subscription";
    let (status, body) = send(
        app,
        "PUT",
        path,
        wallet.headers("put", path).await,
        Some(details),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
}

async fn unread(app: &Router, wallet: &Wallet) -> Vec<Value> {
    inbox(app, wallet, "onlyUnread=true").await
}

async fn inbox(app: &Router, wallet: &Wallet, query: &str) -> Vec<Value> {
    let path = "/notifications/notifications";
    let (status, body) = send(
        app,
        "GET",
        &format!("{path}?{query}"),
        wallet.headers("get", path).await,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["notifications"].as_array().unwrap().clone()
}

#[tokio::test]
async fn a_polygon_bid_and_sale_keep_their_recipients_and_read_state_on_replay() {
    use catalyst::shop::market::{bid_notices, sale_notices, sales_index::BID_V2_MATIC};

    let Some(scratch) = db::scratch_database().await else {
        return;
    };
    let pool = &scratch.pool;
    let app = inbox_router(pool);
    let seller = Wallet(PrivateKeySigner::random());
    let bidder = Wallet(PrivateKeySigner::random());
    let contract = "0x00000000000000000000000000000000000000d4";
    let links = sale_notices::Links {
        marketplace: "https://decentraland.org/marketplace".into(),
        land_images: "https://api.example".into(),
        item_images: None,
        items_mirror_enabled: false,
        trade_chains: (1, 137),
    };
    let settings = bid_notices::Settings {
        marketplace: links.marketplace.clone(),
        land_images: links.land_images.clone(),
        item_images: None,
        items_mirror_enabled: false,
    };
    let bids = || bid_notices::run_once(pool, &settings, chrono::Utc::now());
    let sales = || sale_notices::run_once(pool, &links, chrono::Utc::now());

    // Both producers start at the published head and skip earlier history.
    sqlx::query(
        "INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, fold_through, folded_block, folded_at, full_history, chain_id)
         VALUES ('sales','matic',1,100,100,100,now(),true,137), ('nft','matic',1,100,100,100,now(),true,137)"
    ).execute(pool).await.unwrap();
    assert_eq!(bids().await.unwrap(), bid_notices::Pass::Emitted(0));
    assert_eq!(sales().await.unwrap().emitted, 0);

    // By the time the producers run, the bidder already owns token 7.
    sqlx::query(
        "INSERT INTO shop.collections (network,contract_address,chain_id,name,creator,owner,urn,is_completed,is_approved,is_editable,created_at,updated_at,reviewed_at,mirrored_at)
         VALUES ('matic',$1,137,'Shoes',$2,$2,'urn:shoes',true,true,false,1,1,1,now())"
    ).bind(contract).bind(seller.address()).execute(pool).await.unwrap();
    sqlx::query(
        "INSERT INTO shop.items (network,contract_address,item_id,chain_id,item_type,urn,creator,rarity,total_supply,max_supply,available,price,image,name,category,created_at,updated_at,reviewed_at,mirrored_at)
         VALUES ('matic',$1,0,137,'wearable_v2','urn:shoes:0',$2,'epic',1,10,9,0,'https://img.example/0','Boots','feet',1,1,1,now())"
    ).bind(contract).bind(seller.address()).execute(pool).await.unwrap();
    sqlx::query(
        "INSERT INTO shop.nft (network,contract_address,token_id,owner,item_id,issued_id,minted_block,minted_at,transferred_block,transferred_log,transferred_at)
         VALUES ('matic',$1,7,$2,0,7,90,1,102,0,3)"
    ).bind(contract).bind(bidder.address()).execute(pool).await.unwrap();
    sqlx::query(
        "INSERT INTO shop.nft_event (network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,from_address,to_address)
         VALUES ('matic',90,0,1,'transfer',$1,$1,7,'0x0000000000000000000000000000000000000000',$2),
                ('matic',102,0,3,'transfer',$1,$1,7,$2,$3)"
    ).bind(contract).bind(seller.address()).bind(bidder.address()).execute(pool).await.unwrap();
    sqlx::query(
        "INSERT INTO shop.sale_event (network,block_number,log_index,block_time,kind,emitter,contract_address,token_id,bid_id,buyer,seller,price,expires_at,tx_hash)
         VALUES ('matic',101,0,2,'bid_created',$1,$2,7,$3,$4,NULL,1500000000000000000,86402,$5),
                ('matic',102,1,3,'bid_accepted',$1,$2,7,$3,$4,$6,1500000000000000000,NULL,$7)"
    ).bind(BID_V2_MATIC).bind(contract).bind(format!("0x{:064x}", 1)).bind(bidder.address())
        .bind(format!("0x{:064x}", 2)).bind(seller.address()).bind(format!("0x{:064x}", 3))
        .execute(pool).await.unwrap();
    sqlx::query("UPDATE shop.chain_cursor SET last_block=102, fold_through=102, folded_block=102 WHERE network='matic' AND indexer='sales'")
        .execute(pool).await.unwrap();
    assert_eq!(bids().await.unwrap(), bid_notices::Pass::Emitted(0));
    sqlx::query("UPDATE shop.chain_cursor SET last_block=102, fold_through=102, folded_block=102 WHERE network='matic' AND indexer='nft'")
        .execute(pool).await.unwrap();
    assert_eq!(bids().await.unwrap(), bid_notices::Pass::Emitted(1));
    assert_eq!(sales().await.unwrap().emitted, 2);

    let received = inbox(&app, &seller, "limit=50").await;
    let accepted = inbox(&app, &bidder, "limit=50&from=0").await;
    assert_eq!(received.len(), 2);
    assert_eq!(accepted.len(), 1);
    assert_eq!(received[0]["type"], "item_sold");
    assert_eq!(received[1]["type"], "bid_received");
    assert_eq!(accepted[0]["type"], "bid_accepted");
    for row in received.iter().chain(&accepted) {
        assert_eq!(row["read"], false);
        assert_eq!(row["metadata"]["seller"], seller.address());
        assert_eq!(row["metadata"]["nftName"], "Boots");
    }
    for row in [&received[1], &accepted[0]] {
        assert_eq!(row["metadata"]["price"], "1500000000000000000");
    }
    assert_eq!(
        received[1]["metadata"]["link"],
        format!("{}/account?assetType=nft&section=bids", links.marketplace)
    );
    for row in [&received[0], &accepted[0]] {
        assert_eq!(
            row["metadata"]["link"],
            format!("{}/contracts/{contract}/tokens/7", links.marketplace)
        );
    }

    // A read from Sites affects only the seller's selected notice, even on a retry.
    let path = "/notifications/notifications/read";
    for expected in [1, 0] {
        let (status, body) = send(
            &app,
            "PUT",
            path,
            seller.headers("put", path).await,
            Some(json!({"notificationIds": [received[1]["id"], accepted[0]["id"]]})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["updated"], expected);
        assert_eq!(unread(&app, &seller).await, received[..1]);
        assert_eq!(unread(&app, &bidder).await, accepted);
    }
    let after_read = inbox(&app, &seller, "limit=50&from=0").await;
    assert_eq!(after_read.len(), 2);
    assert_eq!(after_read[1]["id"], received[1]["id"]);
    assert_eq!(after_read[1]["read"], true);
    let rewind = sqlx::query("UPDATE shop.notification_cursor SET block_number=100, log_index=2147483647 WHERE producer IN ('bid_received','sales:bid_accepted:matic')")
        .execute(pool).await.unwrap();
    assert_eq!(rewind.rows_affected(), 2);
    assert_eq!(bids().await.unwrap(), bid_notices::Pass::Emitted(0));
    assert_eq!(sales().await.unwrap().emitted, 0);
    let replayed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM shop.notification_cursor WHERE (producer,block_number,log_index)
         IN (('bid_received',101,0), ('sales:bid_accepted:matic',102,1))",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(replayed, 2);
    assert_eq!(inbox(&app, &seller, "limit=50&from=0").await, after_read);
    assert_eq!(inbox(&app, &bidder, "limit=50").await, accepted);
    assert_eq!(unread(&app, &seller).await, received[..1]);
    assert_eq!(unread(&app, &bidder).await, accepted);
    scratch.teardown().await;
}

#[tokio::test]
async fn a_paid_signed_bid_reaches_both_inboxes_but_only_the_bidder_can_get_mail() {
    use catalyst::shop::market::{listings, nft_index::DCL_REGISTRAR, sale_notices};
    let Some(scratch) = db::scratch_database().await else {
        return;
    };
    let pool = &scratch.pool;
    let app = inbox_router(pool);
    let seller = Wallet(PrivateKeySigner::random());
    let bidder = Wallet(PrivateKeySigner::random());
    let other = Wallet(PrivateKeySigner::random());
    let links = sale_notices::Links {
        marketplace: "https://decentraland.org/marketplace".into(),
        land_images: "https://api.example".into(),
        item_images: None,
        items_mirror_enabled: false,
        trade_chains: (1, 137),
    };
    sqlx::query("INSERT INTO social.subscriptions (address,email) VALUES ($1,'seller@example.org'), ($2,'bidder@example.org')")
        .bind(seller.address()).bind(bidder.address()).execute(pool).await.unwrap();
    // The NFT index already reflects another transfer after the sale.
    sqlx::query("INSERT INTO shop.nft (network, contract_address, token_id, owner, ens_subdomain, minted_block, minted_at, transferred_block, transferred_log, transferred_at)
                 VALUES ('ethereum', $1, 7, $2, 'Moon', 1, 1, 102, 1, 2)")
        .bind(DCL_REGISTRAR).bind(other.address()).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.chain_cursor (indexer, network, start_block, last_block, fold_through, folded_block, folded_at, full_history, chain_id)
                 VALUES ('trade_events', 'ethereum', 1, 100, 100, 100, now(), true, 1)")
        .execute(pool).await.unwrap();
    let pass = || sale_notices::run_once(pool, &links, chrono::Utc::now());
    assert_eq!(pass().await.unwrap().emitted, 0);
    let assets = json!({
        "sent": [{"assetType": "1", "contractAddress": listings::mana_token(1).unwrap(), "value": "1500000000000000000", "beneficiary": seller.address()}],
        "received": [{"assetType": "3", "contractAddress": DCL_REGISTRAR, "value": "7", "beneficiary": bidder.address()}],
        "uses": "1"
    });
    sqlx::query("INSERT INTO shop.trade_event (network, block_number, log_index, block_time, marketplace_address, kind, caller, hashed_signature, signer, assets, tx_hash)
                 VALUES ('ethereum',101,0,1700000000,$1,'traded',$2,'0x01',$3,$4,'0xabc')")
        .bind(listings::offchain_marketplace_v3(1).unwrap().address)
        .bind(seller.address()).bind(bidder.address()).bind(assets).execute(pool).await.unwrap();
    assert_eq!(pass().await.unwrap().emitted, 0, "unpublished trade");
    sqlx::query("UPDATE shop.chain_cursor SET last_block=101, fold_through=101, folded_block=101 WHERE indexer='trade_events'")
        .execute(pool).await.unwrap();
    assert_eq!(pass().await.unwrap().emitted, 2);
    for (wallet, kind) in [(&seller, "item_sold"), (&bidder, "bid_accepted")] {
        let rows = unread(&app, wallet).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["address"], wallet.address());
        assert_eq!(rows[0]["type"], kind);
        let meta = &rows[0]["metadata"];
        assert_eq!(meta["seller"], seller.address());
        assert_eq!(meta["network"], "ETHEREUM");
        assert_eq!(
            meta["link"],
            format!("{}/contracts/{DCL_REGISTRAR}/tokens/7", links.marketplace)
        );
    }
    assert!(unread(&app, &other).await.is_empty());
    let decisions: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT n.type, d.state, d.last_error FROM social.notifications n
         JOIN social.notification_deliveries d ON d.notification_id=n.id WHERE d.channel='email' ORDER BY n.type")
        .fetch_all(pool).await.unwrap();
    assert_eq!(
        decisions,
        vec![
            ("bid_accepted".into(), "pending".into(), None),
            (
                "item_sold".into(),
                "skipped".into(),
                Some("in-app only".into())
            ),
        ]
    );

    // Another execution for this token has its own identity and decisions.
    sqlx::query("UPDATE social.subscriptions SET details=$2 WHERE address=$1")
        .bind(seller.address())
        .bind(json!({"message_type":{"item_sold":{"in_app":false}}}))
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("UPDATE social.subscriptions SET details=$2 WHERE address=$1")
        .bind(bidder.address())
        .bind(json!({"ignore_all_email":true}))
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO shop.trade_event (network, block_number, log_index, block_time, marketplace_address, kind, caller, hashed_signature, signer, assets, tx_hash)
                 SELECT network,102,0,block_time+1,marketplace_address,kind,caller,'0x02',signer,assets,'0xdef'
                 FROM shop.trade_event WHERE block_number=101")
        .execute(pool).await.unwrap();
    sqlx::query("UPDATE shop.chain_cursor SET last_block=102, fold_through=102, folded_block=102 WHERE indexer='trade_events'")
        .execute(pool).await.unwrap();
    assert_eq!(pass().await.unwrap().emitted, 2);
    sqlx::query("UPDATE shop.notification_cursor SET block_number=100, log_index=2147483647 WHERE producer='sales:traded:ethereum'")
        .execute(pool).await.unwrap();
    assert_eq!(pass().await.unwrap().emitted, 0);
    assert_eq!(unread(&app, &seller).await.len(), 1);
    assert_eq!(unread(&app, &bidder).await.len(), 2);
    let deliveries: (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE state='pending') FROM social.notification_deliveries")
        .fetch_one(pool).await.unwrap();
    assert_eq!(deliveries, (4, 1));
    scratch.teardown().await;
}

#[tokio::test]
async fn shop_preferences_apply_to_new_notices_independently_of_email() {
    use catalyst::shared::identity::Address;
    use catalyst::shared::notifications::{
        NewNotification, insert_keyed_shop_notification, queue_shop_notifications,
    };

    let Some(scratch) = db::scratch_database().await else {
        return;
    };
    let pool = &scratch.pool;
    let app = inbox_router(pool);
    let me = Wallet(PrivateKeySigner::random());
    let other = Wallet(PrivateKeySigner::random());
    sqlx::query("INSERT INTO social.subscriptions(address,email) VALUES($1,'shop@example.org')")
        .bind(me.address())
        .execute(pool)
        .await
        .unwrap();
    let preferences = |mute: bool| {
        json!({
            "ignore_all_in_app": mute,
            "ignore_all_email": false,
            "message_type": {
                "bid_received": {"in_app": true, "email": false},
                "item_sold": {"in_app": false, "email": true},
                "credits_reminder_claim_credits": {"in_app": false, "email": true},
                "credits_reminder_usage": {"in_app": true, "email": true}
            }
        })
    };
    set_preferences(&app, &me, preferences(false)).await;

    let notice = |wallet: &Wallet, kind: &str| {
        NewNotification::now(Address::parse(&wallet.address()).unwrap(), kind, json!({}))
    };
    let bid = notice(&me, "bid_received");
    let sale = notice(&me, "item_sold");
    let batch = [bid.clone(), sale.clone(), notice(&other, "item_sold")];
    assert_eq!(
        queue_shop_notifications(pool, &batch).await.unwrap(),
        (3, true)
    );
    assert_eq!(unread(&app, &other).await[0]["type"], "item_sold");
    let claim = notice(&me, "credits_reminder_claim_credits");
    assert_eq!(
        insert_keyed_shop_notification(pool, "claim-week-1", &claim)
            .await
            .unwrap(),
        1
    );

    // A global mute takes precedence over an enabled type on both write paths.
    set_preferences(&app, &me, preferences(true)).await;
    assert_eq!(
        queue_shop_notifications(pool, std::slice::from_ref(&bid))
            .await
            .unwrap(),
        (0, false)
    );
    let during_mute = unread(&app, &me).await;
    assert_eq!(during_mute.len(), 1);
    assert_eq!(during_mute[0]["id"], bid.id.to_string());
    let muted_bid = notice(&me, "bid_received");
    assert_eq!(
        queue_shop_notifications(pool, std::slice::from_ref(&muted_bid))
            .await
            .unwrap(),
        (1, false)
    );
    let reminder = notice(&me, "credits_reminder_usage");
    assert_eq!(
        insert_keyed_shop_notification(pool, "week-1", &reminder)
            .await
            .unwrap(),
        1
    );

    // Re-enabling delivery cannot expose or re-email muted history.
    set_preferences(
        &app,
        &me,
        json!({
            "ignore_all_in_app": false, "ignore_all_email": false,
            "message_type": {"item_sold": {"in_app": true, "email": true}}
        }),
    )
    .await;
    assert_eq!(
        queue_shop_notifications(pool, &batch).await.unwrap(),
        (0, false)
    );
    let retry = notice(&me, "credits_reminder_usage");
    assert_eq!(
        insert_keyed_shop_notification(pool, "week-1", &retry)
            .await
            .unwrap(),
        0
    );
    let path = "/notifications/notifications";
    let (status, body) = send(&app, "GET", path, me.headers("get", path).await, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let visible = unread(&app, &me).await;
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0]["id"], bid.id.to_string());
    assert_eq!(body["notifications"], json!(visible));
    for (id, shown, expected) in [
        (bid.id, true, "skipped"),
        (sale.id, false, "pending"),
        (claim.id, false, "pending"),
        (muted_bid.id, false, "skipped"),
        (reminder.id, false, "pending"),
    ] {
        let flags: (bool, bool, bool, String) = sqlx::query_as(
            "SELECT n.in_app, n.read, n.read_at IS NOT NULL, d.state
             FROM social.notifications n JOIN social.notification_deliveries d ON d.notification_id=n.id
             WHERE n.id=$1 AND d.channel='email'",
        ).bind(id).fetch_one(pool).await.unwrap();
        assert_eq!(flags, (shown, !shown, !shown, expected.into()));
    }
    let fresh = notice(&me, "item_sold");
    assert_eq!(
        queue_shop_notifications(pool, &[fresh]).await.unwrap(),
        (1, true)
    );
    assert_eq!(unread(&app, &me).await.len(), 2);
    scratch.teardown().await;
}
