use super::*;
use crate::{
    market::{
        chain_walk::ChainNet,
        sale_fold::test_support::{self, Sale},
    },
    test_db::OwnDatabase,
};
use serde_json::json;
use sqlx::PgPool;

const ADDRESS: &str = "0x12345678901234567890123456789012345678ab";
pub(super) fn config() -> Arc<Settings> {
    Settings::load(
        "shadow",
        0,
        300,
        Some("https://shop.example".into()),
        None,
        None,
        None,
        [Some("eth".into()), Some("poly".into())],
        Some(ADDRESS.into()),
    )
    .unwrap()
    .unwrap()
}

fn event(key: &str, at: i64) -> Event {
    Event {
        identity: key.into(),
        kind: "sale".into(),
        occurred: at,
        due: at,
        data: json!({"network":"matic","address":ADDRESS,"window":at,"venue":"store","payment":"50 Credits + 10 MANA","method":"Credits + MANA","lines":[{"name":"Cloudline","label":"Wearable"}]}),
        batch: None,
    }
}

#[test]
fn config_is_off_by_default_and_rejects_bad_origins_and_shared_destinations() {
    assert!(
        Settings::load("off", 0, 300, None, None, None, None, [None, None], None)
            .unwrap()
            .is_none()
    );
    for origin in [
        "http://shop.example",
        "https://user@shop.example",
        "https://shop.example/path",
        "https://shop.example/#x",
    ] {
        assert!(
            Settings::load(
                "shadow",
                0,
                300,
                Some(origin.into()),
                None,
                None,
                None,
                [Some("eth".into()), Some("poly".into())],
                None
            )
            .is_err()
        );
    }
    assert!(
        Settings::load(
            "live",
            0,
            300,
            Some("https://shop.example".into()),
            Some("C123456".into()),
            Some("C123456".into()),
            None,
            [Some("eth".into()), Some("poly".into())],
            None
        )
        .is_err()
    );
    for n in [0, -1, 900] {
        assert!(
            Settings::load(
                "shadow",
                0,
                n,
                Some("https://shop.example".into()),
                None,
                None,
                None,
                [Some("eth".into()), Some("poly".into())],
                None
            )
            .is_err()
        );
    }
}

#[test]
fn profile_links_use_the_account_not_the_display_name_and_cover_private_alerts() {
    let s = config();
    let mut e = event("one", 300);
    let rich = |e: &Event| cards::render(&s, std::slice::from_ref(e))["blocks"].to_string();
    assert!(rich(&e).contains(&format!("/shop/accounts/{ADDRESS}|0x12…ab>")));
    e.data["profile"] = json!("Nova|><!channel> @everyone *_\n\u{202e}");
    for kind in [
        "sale",
        "pack_credited",
        "collection",
        "dispute_won",
        "pack_reversed",
        "repeated_expiry",
    ] {
        e.kind = kind.into();
        let text = rich(&e);
        assert!(text.contains(&format!(
            "/shop/accounts/{ADDRESS}|Nova¦&gt;&lt;!channel&gt; ＠everyone"
        )));
        assert!(!text.contains("<!channel>"));
        assert!(!text.contains("@everyone"));
        assert!(
            !cards::render(&s, &[e.clone()])["text"]
                .as_str()
                .unwrap()
                .contains(ADDRESS)
        );
    }
    e.data["profile"] = json!("雪".repeat(90));
    assert_eq!(rich(&e).matches('雪').count(), 32);
    e.kind = "sale".into();
    e.data["address"] = Value::Null;
    assert!(rich(&e).contains("Buyer unavailable"));
    assert!(!rich(&e).contains("/accounts/"));
}

async fn inspect_sql(pool: &PgPool, at: i64) {
    let net = ChainNet::Matic;
    for (i, kind) in ["store", "order", "bid", "trade"].into_iter().enumerate() {
        test_support::insert(
            pool,
            &Sale {
                net,
                block: 120,
                log: i32::try_from(i).unwrap(),
                ordinal: 0,
                time: at,
                execution: kind,
                kind: test_support::asset_kind(kind),
                contract: ADDRESS.into(),
                item_id: Some("1".into()),
                token_id: Some("42".into()),
                price: "10".into(),
                currency: None,
                buyer: ADDRESS.into(),
                seller: None,
            },
        )
        .await;
    }
    let rows = chain::rows(&mut pool.acquire().await.unwrap(), net, 119, 120, "sale")
        .await
        .unwrap();
    assert_eq!(rows.len(), 4);
    for lane in ["raw", "collection"] {
        assert!(
            chain::rows(&mut pool.acquire().await.unwrap(), net, 119, 120, lane)
                .await
                .unwrap()
                .is_empty()
        )
    }
}

#[tokio::test]
async fn five_per_batch_with_a_crash_retry_refusal_and_no_shadow_promotion() {
    let Some(db) = OwnDatabase::create("shop_activity").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let at = Utc::now().timestamp();
    inspect_sql(pool, at).await;
    assert_eq!(
        ledger::start(pool, false, at - 20, 0).await.unwrap(),
        at - 20
    );
    assert_eq!(ledger::start(pool, false, at, 0).await.unwrap(), at - 20);
    for i in 0..7 {
        let mut e = event(&format!("tx:{i}"), at);
        if i == 0 {
            e.data["address"] = Value::Null
        }
        admit(pool, &s, &e).await.unwrap();
        e.data["address"] = json!("0x1000000000000000000000000000000000000000");
        admit(pool, &s, &e).await.unwrap();
    }
    let mut stale = event("late", at - 901);
    stale.occurred = at - 901;
    admit(pool, &s, &stale).await.unwrap();
    ledger::intake(pool, &s, at - 20, at).await.unwrap();
    chain::resolve(pool, &s).await.unwrap();
    let (a, b) = tokio::join!(reserve(pool, &s, at), reserve(pool, &s, at));
    let mut first = a.unwrap();
    first.extend(b.unwrap());
    assert_eq!(first.len(), 5);
    assert!(first[0].wallet().is_none());
    let card = cards::render(&s, &first);
    assert_eq!(
        card["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|b| b["type"] == "section")
            .count(),
        5
    );
    let batch = first[0].batch.unwrap();
    delivery::finish(pool, &s, batch, at, delivery::Outcome::Refused(45))
        .await
        .unwrap();
    assert!(reserve(pool, &s, at + 44).await.unwrap().is_empty());
    let replay = reserve(pool, &s, at + 45).await.unwrap();
    assert_eq!(replay.len(), 5);
    assert!(replay.iter().all(|e| e.batch == Some(batch)));
    // No acknowledgement. A later worker sees only the two untouched rows.
    let rest = reserve(pool, &s, at + 60).await.unwrap();
    assert_eq!(rest.len(), 2);
    delivery::finish(
        pool,
        &s,
        rest[0].batch.unwrap(),
        at + 60,
        delivery::Outcome::Uncertain,
    )
    .await
    .unwrap();
    assert!(reserve(pool, &s, at + 120).await.unwrap().is_empty());
    let recap = ledger::recap(pool, false, at - 100).await.unwrap();
    assert_eq!(recap["sales"], 7);
    assert_eq!(recap["buyers"], 1);
    assert_eq!(recap["unknownBuyers"], 1);
    assert_eq!(
        ledger::recap(pool, true, at - 100).await.unwrap()["sales"],
        0
    );
    db.drop().await;
}

async fn reserve(pool: &PgPool, s: &Settings, at: i64) -> Result<Vec<Event>> {
    let keys = delivery::reserve(pool, s, at, None)
        .await?
        .into_iter()
        .map(|e| e.identity)
        .collect::<Vec<_>>();
    delivery::reserve(pool, s, at, Some(&keys)).await
}

#[tokio::test]
async fn activity_requires_settled_credit_evidence_and_resolves_local_names() {
    let Some(db) = OwnDatabase::create("shop_funding").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let at = Utc::now().timestamp();
    let salt = format!("0x{:064x}", 7);
    let hash = format!("0x{:064x}", 8);
    let mut e = event("purchase", at);
    e.data["address"] = Value::Null;
    e.data["method"] = json!("unknown");
    e.data["block"] = json!(123);
    e.data["hash"] = json!(hash);
    e.data["lines"] = json!([{"contract":ADDRESS,"item":"42","label":"Wearable"}]);
    e.data["funding"] = json!({"manager":ADDRESS,"buyer":ADDRESS,"topup":"10000000000000000000","coverage":"40","salts":[salt]});
    admit(pool, &s, &e).await.unwrap();
    sqlx::query("INSERT INTO credits.usages(chain_id,block_number,log_index,contract,tx_hash,sender,credit_id,salt,credit_value,credit_expires_at,value_wei)
        VALUES(137,123,1,$1,$2,$1,$3,$3,50,12345678,40)")
        .bind(ADDRESS).bind(&hash).bind(&salt).execute(pool).await.unwrap();
    chain::resolve(pool, &s).await.unwrap();
    let method = || {
        sqlx::query_scalar::<_, String>(
            "SELECT data->>'method' FROM credits.shop_activity WHERE identity='purchase'",
        )
        .fetch_one(pool)
    };
    assert_eq!(method().await.unwrap(), "unknown");
    sqlx::query("INSERT INTO credits.usage_settlements(chain_id,block_number,log_index,authorization_id,address,kind,value_wei,debited_credits,tx_ref)
        VALUES (137,123,1,$1,$2,'purchase',40,50,$3)")
        .bind(&salt).bind(ADDRESS).bind(&hash).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO content.deployments(deployer_address,version,entity_type,entity_id,entity_metadata,entity_timestamp,entity_pointers,local_timestamp,auth_chain)
       VALUES($1,'v3','profile','profile-id',$2,now(),ARRAY[$1],now(),'[]')")
        .bind(ADDRESS).bind(json!({"v":{"avatars":[{"name":"Sky"}]}})).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO content.active_pointers(pointer,entity_id,entity_type) VALUES($1,'profile-id','profile')").bind(ADDRESS).execute(pool).await.unwrap();
    chain::resolve(pool, &s).await.unwrap();
    assert_eq!(method().await.unwrap(), "unknown");
    sqlx::query("INSERT INTO credits.authorizations(id,address,usd_cents,amount_wei,status,expires_at) VALUES($1,$2,500,40,'consumed',now())")
        .bind(&salt).bind(ADDRESS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO credits.authorization_lines(authorization_id,position,quoted_cents,charged_cents,sale_kind,asset_kind,asset_chain_id,asset_contract,asset_item_id)
       VALUES($1,0,500,500,'primary_mint','wearable',137,$2,42)")
        .bind(&salt).bind(ADDRESS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO credits.authorization_lines(authorization_id,position,quoted_cents,charged_cents,sale_kind,asset_kind,asset_chain_id,asset_contract,asset_item_id,trade_id)
       VALUES($1,1,500,500,'primary_mint','wearable',137,$2,43,'unmatched')")
        .bind(&salt).bind(ADDRESS).execute(pool).await.unwrap();
    chain::resolve(pool, &s).await.unwrap();
    assert_eq!(method().await.unwrap(), "unknown");
    sqlx::query("DELETE FROM credits.authorization_lines WHERE authorization_id=$1 AND position=1")
        .bind(&salt)
        .execute(pool)
        .await
        .unwrap();
    // Older signatures can be matched only by the verified chain-state digest.
    let venue = "0xcccccccccccccccccccccccccccccccccccccccc";
    let digest = format!("0x{:064x}", 11);
    let id=sqlx::query_scalar::<_,uuid::Uuid>("INSERT INTO shop.trades(network,chain_id,signature,hashed_signature,checks,signer,type,expires_at,effective_since,contract)
         VALUES('matic',137,'example','legacy','{}',$1,'public_item_order',now(),now(),$2) RETURNING id")
         .bind(ADDRESS).bind(venue).fetch_one(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.trade_chain_state(trade_id,network,digest,status,folded_block) VALUES($1,'matic',$2,'sold',123)")
        .bind(id).bind(&digest).execute(pool).await.unwrap();
    sqlx::query("UPDATE credits.authorization_lines SET trade_id=$1 WHERE authorization_id=$2")
        .bind(id.to_string())
        .bind(&salt)
        .execute(pool)
        .await
        .unwrap();
    for (signer, marketplace, signature, expected) in [
        (venue, venue, digest.as_str(), "unknown"),
        (ADDRESS, ADDRESS, &digest, "unknown"),
        (ADDRESS, venue, "wrong", "unknown"),
        (ADDRESS, venue, &digest, "Credits + MANA"),
    ] {
        sqlx::query("UPDATE credits.shop_activity SET data=data||$1 WHERE identity='purchase'")
            .bind(json!({"signer":signer,"marketplace":marketplace,"signature":signature}))
            .execute(pool)
            .await
            .unwrap();
        chain::resolve(pool, &s).await.unwrap();
        assert_eq!(method().await.unwrap(), expected);
    }
    sqlx::query("SELECT 1").execute(pool).await.unwrap();
    tokio::time::sleep(Duration::from_millis(10)).await;
    cards::decorate(pool.clone(), false, "purchase".into(), ADDRESS.into());
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let value: Value = sqlx::query_scalar(
                "SELECT data FROM credits.shop_activity WHERE identity='purchase'",
            )
            .fetch_one(pool)
            .await
            .unwrap();
            if value["profile"] == "Sky" {
                assert_eq!(value["payment"], "50 Credits + 10 MANA");
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    db.drop().await;
}

#[tokio::test]
async fn stripe_intake_uses_the_original_time_and_the_grant_identity() {
    let Some(db) = OwnDatabase::create("activity_stripe").await else {
        return;
    };
    let pool = &db.pool;
    let at = Utc::now().timestamp();
    let s = config();
    ledger::start(pool, false, at - 20, 0).await.unwrap();
    sqlx::query("INSERT INTO credits.alerts(kind,dedupe_key,payload,created_at)
        SELECT 'pack_credited',i::text,'{}',timezone('UTC', now())-interval '2 seconds' FROM generate_series(1,100) i")
        .execute(pool).await.unwrap();
    for (event, key, time) in [
        ("first", "one", at - 1),
        ("second", "one", at - 1),
        ("old", "two", at - 3000),
    ] {
        sqlx::query("INSERT INTO credits.stripe_events(event_id,type,payload,processed_at) VALUES($1,'payment_intent.succeeded',$2,now())")
            .bind(event).bind(json!({"created":time})).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO credits.alerts(kind,dedupe_key,payload,created_at) VALUES('pack_credited',$1,$2,to_timestamp($3::bigint) AT TIME ZONE 'UTC')")
            .bind(event).bind(json!({"stripeEvent":event,"activityKey":key,"credits":"50","quantity":1,"chargedCents":500,"currency":"usd","address":ADDRESS})).bind(at).execute(pool).await.unwrap();
    }
    for _ in 0..3 {
        ledger::intake(pool, &s, at - 20, at).await.unwrap()
    }
    let summary = ledger::recap(pool, false, at - 20).await.unwrap();
    assert_eq!(summary["packs"], 1);
    assert_eq!(summary["gross"], 500);
    assert_eq!(
        delivery::dispatch(pool, &s, &Outbound::for_tests())
            .await
            .unwrap(),
        1
    );
    let status: String = sqlx::query_scalar("SELECT state FROM credits.shop_activity")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(status, "shadow");
    db.drop().await;
}

#[tokio::test]
async fn live_restarts_preserve_the_boundary_and_a_new_handoff_expires_old_work() {
    let Some(db) = OwnDatabase::create("activity_handoff").await else {
        return;
    };
    let pool = &db.pool;
    let at = Utc::now().timestamp();
    assert!(ledger::start(pool, true, at, at - FRESH - 1).await.is_err());
    assert_eq!(ledger::start(pool, true, at, at).await.unwrap(), at);
    sqlx::query("INSERT INTO credits.shop_activity (live,identity,kind,state,occurred,due,data,observed) VALUES(true,'old','sale','pending',$1,$1,'{}',$1)").bind(at).execute(pool).await.unwrap();
    assert_eq!(ledger::start(pool, true, at + 1000, at).await.unwrap(), at);
    assert_eq!(
        ledger::start(pool, true, at + 1001, at + 1000)
            .await
            .unwrap(),
        at + 1000
    );
    assert!(ledger::start(pool, true, at + 1002, at).await.is_err());
    let state: String =
        sqlx::query_scalar("SELECT state FROM credits.shop_activity WHERE identity='old'")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(state, "expired");
    db.drop().await;
}

#[tokio::test]
async fn expiry_uses_the_first_threshold_and_a_success_rearms_the_wallet() {
    let Some(db) = OwnDatabase::create("activity_expiry").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let at = Utc::now().timestamp();
    let start = at - 400;
    ledger::start(pool, false, start, 0).await.unwrap();
    for i in 1..=8 {
        let id = format!("attempt{i}");
        sqlx::query("INSERT INTO credits.authorizations(id,address,usd_cents,amount_wei,contract_address,item_id,status,expires_at,created_at)
 VALUES($1,$2,500,40,$2,'42',$3,to_timestamp($4::bigint) AT TIME ZONE 'UTC', (to_timestamp($4::bigint) AT TIME ZONE 'UTC')-interval '5 seconds')")
 .bind(&id).bind(ADDRESS).bind(if i==5{"consumed"}else{"expired"}).bind(start+10*i).execute(pool).await.unwrap();
        if i >= 3 && i != 5 {
            sqlx::query("INSERT INTO credits.alerts(kind,dedupe_key,payload,created_at) VALUES('repeated_expiry',$1,$2,to_timestamp($3::bigint) AT TIME ZONE 'UTC')").bind(&id)
 .bind(json!({"address":ADDRESS,"item":format!("{ADDRESS}:42"),"newest":id})).bind(at).execute(pool).await.unwrap();
            ledger::intake(pool, &s, start, at).await.unwrap();
        }
    }
    let rows = sqlx::query_as::<_, Event>(
        "SELECT identity,kind,occurred,due,data,batch FROM credits.shop_activity ORDER BY occurred",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].occurred, start + 30);
    assert!(!ledger::unresolved(pool, &rows[0]).await.unwrap());
    assert!(ledger::unresolved(pool, &rows[1]).await.unwrap());
    db.drop().await;
}

#[tokio::test]
async fn a_delayed_grant_cannot_refresh_an_earlier_refund_or_promote_test_data() {
    let Some(db) = OwnDatabase::create("activity_late_refund").await else {
        return;
    };
    let pool = &db.pool;
    let at = Utc::now().timestamp();
    let mut s = config();
    let live = Arc::get_mut(&mut s).unwrap();
    live.live = true;
    live.activation = at - 10;
    let start = handoff(pool, live, at).await.unwrap();
    for (event, occurred, mode) in [
        ("before", at - 100, true),
        ("after", at - 3, true),
        ("test", at - 1, false),
    ] {
        let payment = format!("payment_{event}");
        let proof = json!({"created":occurred,"livemode":mode,"data":{"object":{"payment_intent":payment,"amount_refunded":300}}});
        sqlx::query("INSERT INTO credits.stripe_events(event_id,type,payload,processed_at) VALUES($1,'charge.refunded',$2,now())")
            .bind(event).bind(proof).execute(pool).await.unwrap();
        sqlx::query("INSERT INTO credits.alerts(kind,dedupe_key,payload) VALUES('pack_reversed',$1,$2)")
            .bind(event).bind(json!({"stripeEvent":"late_grant","activityKey":event,"paymentIntent":payment,"currency":"usd","amount":300,"reason":"refund","cumulative":300})).execute(pool).await.unwrap();
    }
    ledger::intake(pool, live, start, at + 1).await.unwrap();
    let rows: Vec<(String, i64)> =
        sqlx::query_as("SELECT identity,occurred FROM credits.shop_activity WHERE live")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(rows, vec![("pack_reversed:after".to_owned(), at - 3)]);
    db.drop().await;
}

#[tokio::test]
async fn refused_batches_keep_source_order_and_expire_as_one() {
    let Some(db) = OwnDatabase::create("activity_batch_expiry").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let at = Utc::now().timestamp();
    ledger::start(pool, false, at - 800, 0).await.unwrap();
    let mut earlier = event("z", at);
    earlier.occurred = at - 799;
    admit(pool, &s, &event("a", at)).await.unwrap();
    admit(pool, &s, &earlier).await.unwrap();
    let first = reserve(pool, &s, at).await.unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].identity, "z");
    delivery::finish(
        pool,
        &s,
        first[0].batch.unwrap(),
        at,
        delivery::Outcome::Refused(120),
    )
    .await
    .unwrap();
    assert!(reserve(pool, &s, at + 120).await.unwrap().is_empty());
    assert_eq!(
        ledger::recap(pool, false, at - 800).await.unwrap()["sales"],
        2
    );
    db.drop().await;
}

fn simulated_live(at: i64) -> Arc<Settings> {
    let mut s = config();
    let settings = Arc::get_mut(&mut s).unwrap();
    settings.activation = at;
    settings.live = true;
    settings.channels = ["activity".into(), "ops".into()];
    s
}

#[tokio::test]
async fn handoff_fences_a_paused_intake_and_a_late_rate_limit() {
    let Some(db) = OwnDatabase::create("activity_pause").await else {
        return;
    };
    let pool = &db.pool;
    let at = Utc::now().timestamp();
    let old = simulated_live(at - 10);
    let new = simulated_live(at);
    handoff(pool, &old, at).await.unwrap();
    let mut pack = event("grant", at - 6);
    pack.kind = "pack_credited".into();
    admit(pool, &old, &pack).await.unwrap();
    let id = reserve(pool, &old, at - 2).await.unwrap()[0].batch.unwrap();
    handoff(pool, &new, at).await.unwrap();
    assert!(
        delivery::finish(pool, &old, id, at, delivery::Outcome::Refused(1))
            .await
            .is_err()
    );
    assert!(admit(pool, &old, &event("paused", at - 5)).await.is_err());
    assert!(ledger::intake(pool, &old, at - 10, at).await.is_err());
    admit(pool, &new, &pack).await.unwrap();
    assert!(reserve(pool, &new, at + 10).await.unwrap().is_empty());
    let states: Vec<String> =
        sqlx::query_scalar("SELECT state FROM credits.shop_activity WHERE live")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(states, ["uncertain"]);
    db.drop().await;
}

#[tokio::test]
async fn dispute_uses_the_first_actionable_provider_time_in_both_arrival_orders() {
    let Some(db) = OwnDatabase::create("activity_dispute").await else {
        return;
    };
    let pool = &db.pool;
    let at = Utc::now().timestamp();
    let s = simulated_live(at - 10);
    let start = handoff(pool, &s, at).await.unwrap();
    for (id, reverse, inquiry) in [
        ("early", false, false),
        ("late", true, false),
        ("inquiry", true, true),
    ] {
        for created in [true, false] {
            let kind = if created {
                "charge.dispute.created"
            } else {
                "charge.dispute.funds_withdrawn"
            };
            let status = if inquiry && created {
                "warning_needs_response"
            } else {
                "needs_response"
            };
            let proof = json!({"created":if created{at-100}else{at-2},"livemode":true,"data":{"object":{"payment_intent":id,"id":id,"status":status,"amount":500}}});
            sqlx::query("INSERT INTO credits.stripe_events(event_id,type,payload,received_at,processed_at) VALUES($1,$2,$3,now()-$4::bigint*interval '1 second',now())")
        .bind(format!("{id}-{created}")).bind(kind).bind(proof).bind(i64::from(created!=reverse)).execute(pool).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO credits.alerts(kind,dedupe_key,payload) VALUES('pack_reversed',$1,$2)",
        )
        .bind(id)
        .bind(json!({"activityKey":id,"reason":"chargeback","paymentIntent":id,"disputeId":id}))
        .execute(pool)
        .await
        .unwrap();
    }
    ledger::intake(pool, &s, start, at + 1).await.unwrap();
    let rows: Vec<(String, i64)> =
        sqlx::query_as("SELECT identity,occurred FROM credits.shop_activity WHERE live")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(rows, vec![("pack_reversed:inquiry".to_string(), at - 2)]);
    db.drop().await;
}

#[tokio::test]
async fn the_operator_gets_the_financial_report_separately_from_the_public_recap() {
    let Some(db) = OwnDatabase::create("activity_report").await else {
        return;
    };
    let pool = &db.pool;
    let at = Utc::now().timestamp();
    let day = at.div_euclid(86400) * 86400 - 86400;
    let date = chrono::DateTime::from_timestamp(day, 0)
        .unwrap()
        .format("%Y-%m-%d")
        .to_string();
    let s = simulated_live(day - 30);
    let start = handoff(pool, &s, day - 30).await.unwrap();
    let report = json!({"day":date,"integrity":{"expired":18}});
    sqlx::query(
        "INSERT INTO credits.alerts(kind,dedupe_key,payload) VALUES('daily_summary',$1,$2)",
    )
    .bind(&date)
    .bind(&report)
    .execute(pool)
    .await
    .unwrap();
    for _ in 0..2 {
        ledger::intake(pool, &s, start, at + 2).await.unwrap();
    }
    let rows = sqlx::query_as::<_, Event>(
        "SELECT identity,kind,occurred,due,data,batch FROM credits.shop_activity ORDER BY kind",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    let ops = cards::render(&s, &rows[..1]);
    let public = cards::render(&s, &rows[1..]);
    assert_eq!(ops["channel"], "ops");
    assert_eq!(ops["text"], super::super::daily_summary::message(&report));
    assert!(ops.to_string().contains("expired unused"));
    assert_eq!(public["channel"], "activity");
    assert!(!public.to_string().contains("expired unused"));
    assert!(public.to_string().contains("Incomplete chain coverage"));
    // The operator must still get a fresh report during the first partial
    // day, before this activation has a complete day of activity to share.
    let shadow = config();
    ledger::start(pool, false, at - 60, 0).await.unwrap();
    ledger::intake(pool, &shadow, at - 60, at + 2)
        .await
        .unwrap();
    let partial: Vec<String> =
        sqlx::query_scalar("SELECT kind FROM credits.shop_activity WHERE NOT live")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(partial, ["daily_financial"]);
    db.drop().await;
}

#[tokio::test]
async fn either_lane_can_arrive_after_freezing_without_reopening_the_post() {
    let Some(db) = OwnDatabase::create("activity_overlap").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let at = Utc::now().timestamp();
    ledger::start(pool, false, at - 30, 0).await.unwrap();
    for (i, (a, b)) in [("raw", "sale"), ("sale", "raw"), ("both", "both")]
        .into_iter()
        .enumerate()
    {
        let mut e = event(a, at);
        e.data["sourceKind"] = json!(a);
        admit(pool, &s, &e).await.unwrap();
        let now = at + i64::try_from(i).unwrap() * 10;
        let group = reserve(pool, &s, now).await.unwrap();
        assert_eq!(group.len(), 1);
        delivery::finish(
            pool,
            &s,
            group[0].batch.unwrap(),
            now,
            delivery::Outcome::Shadow,
        )
        .await
        .unwrap();
        e.data["sourceKind"] = json!(b);
        admit(pool, &s, &e).await.unwrap();
        assert!(reserve(pool, &s, now + 3).await.unwrap().is_empty());
    }
    let n:i64=sqlx::query_scalar("SELECT count(*) FROM credits.shop_activity WHERE saw_sale AND saw_raw AND state='shadow' AND data->>'sourceKind'=identity").fetch_one(pool).await.unwrap();
    assert_eq!(n, 3);
    db.drop().await;
}

#[tokio::test]
async fn recap_excludes_a_removed_sale_and_counts_a_missed_delivery() {
    let Some(db) = OwnDatabase::create("activity_canonical").await else {
        return;
    };
    let pool = &db.pool;
    let at = Utc::now().timestamp();
    let s = config();
    inspect_sql(pool, at - 1000).await;
    sqlx::query("INSERT INTO shop.sale_payment(network,block_number,log_index,ordinal,currency,gross,payer,settled)
 SELECT 'matic',120,i,0,$1,100,$1,true FROM generate_series(1,2) i").bind(ADDRESS).execute(pool).await.unwrap();
    for (i, venue) in [(1, "order"), (2, "bid")] {
        let mut e = event(venue, at - 1000);
        e.data["block"] = json!(120);
        e.data["venue"] = json!(venue);
        e.data["index"] = json!(i);
        e.data["hash"] = json!(format!("0x{:048x}{i:016x}", 120));
        admit(pool, &s, &e).await.unwrap();
    }
    let day = at - 1100;
    assert_eq!(
        ledger::recap(pool, false, day).await.unwrap()["incomplete"],
        true
    );
    test_support::publish(pool, ChainNet::Matic, 120).await;
    assert_eq!(ledger::recap(pool, false, day).await.unwrap()["sales"], 2);
    sqlx::query("DELETE FROM shop.sale_execution WHERE network='matic' AND block_number=120 AND log_index=1").execute(pool).await.unwrap();
    test_support::publish(pool, ChainNet::Matic, 120).await;
    assert_eq!(ledger::recap(pool, false, day).await.unwrap()["sales"], 1);
    db.drop().await;
}

#[tokio::test]
async fn an_empty_recap_needs_both_trade_and_sale_publications_and_polygon_completions() {
    let Some(db) = OwnDatabase::create("activity_empty_day").await else {
        return;
    };
    let pool = &db.pool;
    for net in [ChainNet::Ethereum, ChainNet::Matic] {
        test_support::publish(pool, net, 42).await;
    }
    sqlx::query("INSERT INTO shop.chain_cursor (indexer,network,chain_id,start_block,last_block,last_block_hash,full_history,folded_block,folded_at)
      VALUES($1,'matic',137,1,42,'0x'||repeat('0',64),true,42,timezone('UTC', now()))")
      .bind(crate::market::chain_walk::INDEXER_COLLECTIONS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.collection_projection(network,owned_at,projected_through) VALUES('matic',now(),42)").execute(pool).await.unwrap();
    let incomplete =
        || async { ledger::recap(pool, false, 0).await.unwrap()["incomplete"].clone() };
    let s = config();
    assert_eq!(incomplete().await, true);
    for net in [ChainNet::Ethereum, ChainNet::Matic] {
        chain::observe(pool, &s, net, 0, 42, 42).await.unwrap();
    }
    assert_eq!(incomplete().await, false);
    // Proof still in flight at close belongs to its own UTC day.
    sqlx::query("INSERT INTO credits.shop_activity_proof(live,network,block_number,log_index,observed,due,fact,epoch)
        VALUES(false,'matic',42,1,1,1,'{\"block_time\":86400,\"facts\":{\"payment\":true}}',0)").execute(pool).await.unwrap();
    assert_eq!(incomplete().await, false);
    assert_eq!(
        ledger::recap(pool, false, 86400).await.unwrap()["incomplete"],
        true
    );
    sqlx::query("DELETE FROM credits.shop_activity_proof")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("UPDATE shop.collection_projection SET owned_at=NULL WHERE network='matic'")
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(incomplete().await, true);
    sqlx::query("UPDATE shop.collection_projection SET owned_at=now() WHERE network='matic'")
        .execute(pool)
        .await
        .unwrap();
    for net in [ChainNet::Ethereum, ChainNet::Matic] {
        sqlx::query("DELETE FROM shop.sale_publication WHERE network=$1")
            .bind(net.db_name())
            .execute(pool)
            .await
            .unwrap();
        assert_eq!(incomplete().await, true);
        test_support::publish(pool, net, 42).await;
        sqlx::query("UPDATE shop.chain_cursor SET folded_at=NULL WHERE indexer='trade_events' AND network=$1").bind(net.db_name()).execute(pool).await.unwrap();
        assert_eq!(incomplete().await, true);
        test_support::publish(pool, net, 42).await;
        assert_eq!(incomplete().await, true);
        chain::observe(pool, &s, net, 0, 42, 42).await.unwrap();
        assert_eq!(incomplete().await, false);
        // Isolate the raw lane lag. Mutating the chain cursor itself
        // invalidates the dependent sale publication as well.
        sqlx::query("UPDATE credits.shop_activity_progress SET revision='older' WHERE NOT live AND source=$1")
            .bind(format!("{}:raw",net.db_name())).execute(pool).await.unwrap();
        assert_eq!(incomplete().await, true);
        chain::observe(pool, &s, net, 0, 42, 42).await.unwrap();
        assert_eq!(incomplete().await, false);
    }
    db.drop().await;
}

#[tokio::test]
async fn receipt_siblings_move_independently_of_their_frozen_cards() {
    let Some(db) = OwnDatabase::create("activity_relocation").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let at = Utc::now().timestamp();
    ledger::start(pool, false, at - 20, 0).await.unwrap();
    let hash = format!("0x{:064x}", 9);
    test_support::publish(pool, ChainNet::Matic, 42).await;
    chain::observe(pool, &s, ChainNet::Matic, at - 20, 40, at)
        .await
        .unwrap();
    chain::observe(pool, &s, ChainNet::Matic, at - 20, 42, at)
        .await
        .unwrap();
    let purchase = |pos, block, index| {
        let mut e = event(&format!("sale:137:{hash}:{pos}"), at);
        e.data["block"] = json!(block);
        e.data["index"] = json!(index);
        e.data["venue"] = json!("order");
        e.data["sourceKind"] = json!("sale");
        e.data["hash"] = json!(hash);
        e
    };
    for pos in [1, 2] {
        admit(pool, &s, &purchase(pos, 41, pos)).await.unwrap();
    }
    let group = reserve(pool, &s, at).await.unwrap();
    assert_eq!(group.len(), 2);
    delivery::finish(
        pool,
        &s,
        group[0].batch.unwrap(),
        at,
        delivery::Outcome::Shadow,
    )
    .await
    .unwrap();
    sqlx::query("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time) VALUES('matic',42,5,$1,$2,'order',$3)")
       .bind(&hash).bind(ADDRESS).bind(at).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.sale_payment(network,block_number,log_index,ordinal,currency,gross,payer,settled) VALUES('matic',42,5,0,$1,100,$1,true)")
       .bind(ADDRESS).execute(pool).await.unwrap();
    test_support::publish(pool, ChainNet::Matic, 42).await;
    chain::observe(pool, &s, ChainNet::Matic, at - 20, 42, at + 1)
        .await
        .unwrap();
    let fact: Value = sqlx::query_scalar("SELECT fact FROM credits.shop_activity_proof")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(fact["facts"]["relocation"], true);
    assert_eq!(fact["block_number"], 42);
    assert_eq!(fact["log_index"], 5);
    // Stand in for the successful receipt RPC with the same ordinal.
    chain::consume(
        pool,
        &s,
        ChainNet::Matic,
        &fact,
        at + 1,
        Some(&purchase(1, 42, 5)),
    )
    .await
    .unwrap();
    assert!(reserve(pool, &s, at + 10).await.unwrap().is_empty());
    let saved: Vec<(String, String)> = sqlx::query_as(
        "SELECT data->>'block',canonical->>'block' FROM credits.shop_activity ORDER BY identity",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(
        saved,
        [
            ("41".to_owned(), "42".to_owned()),
            ("41".to_owned(), "41".to_owned())
        ]
    );
    assert_eq!(
        ledger::recap(pool, false, at - 20).await.unwrap()["sales"],
        1
    );
    // Move again onto the other sibling's former location. Only ordinal
    // one survived, so ordinal two can no longer own the same index.
    sqlx::query(
        "DELETE FROM shop.sale_execution WHERE network='matic' AND block_number=42 AND log_index=5",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time) VALUES('matic',41,2,$1,$2,'order',$3)")
       .bind(&hash).bind(ADDRESS).bind(at).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.sale_payment(network,block_number,log_index,ordinal,currency,gross,payer,settled) VALUES('matic',41,2,0,$1,100,$1,true)")
       .bind(ADDRESS).execute(pool).await.unwrap();
    test_support::publish(pool, ChainNet::Matic, 42).await;
    chain::observe(pool, &s, ChainNet::Matic, at - 20, 42, at + 2)
        .await
        .unwrap();
    let moved: Value = sqlx::query_scalar("SELECT fact FROM credits.shop_activity_proof")
        .fetch_one(pool)
        .await
        .unwrap();
    chain::consume(
        pool,
        &s,
        ChainNet::Matic,
        &moved,
        at + 2,
        Some(&purchase(1, 41, 2)),
    )
    .await
    .unwrap();
    assert_eq!(
        ledger::recap(pool, false, at - 20).await.unwrap()["sales"],
        1
    );
    assert!(reserve(pool, &s, at + 20).await.unwrap().is_empty());
    db.drop().await;
}

async fn put_order(pool: &PgPool, hash: &str, block: i64, index: i32, at: i64, price: i64) {
    sqlx::query("INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time) VALUES('matic',$1,$2,$3,$4,'order',$5)")
        .bind(block).bind(index).bind(hash).bind(ADDRESS).bind(at).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.sale_payment(network,block_number,log_index,ordinal,currency,gross,payer,settled) VALUES('matic',$1,$2,0,$3,$4::bigint,$3,true)")
        .bind(block).bind(index).bind(ADDRESS).bind(price).execute(pool).await.unwrap();
}

fn proven_order(hash: &str, ordinal: usize, fact: &Value) -> Event {
    let mut e = event(
        &format!("sale:137:{hash}:{ordinal}"),
        fact["block_time"].as_i64().unwrap(),
    );
    e.data["block"] = fact["block_number"].clone();
    e.data["index"] = fact["log_index"].clone();
    e.data["venue"] = json!("order");
    e.data["sourceKind"] = json!("sale");
    e.data["hash"] = json!(hash);
    e
}

#[tokio::test]
async fn a_rewrite_before_first_proof_requires_an_unambiguous_purchase() {
    let Some(db) = OwnDatabase::create("activity_delayed").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let at = Utc::now().timestamp();
    let net = ChainNet::Matic;
    ledger::start(pool, false, at - 20, 0).await.unwrap();
    test_support::publish(pool, net, 45).await;
    chain::observe(pool, &s, net, at - 20, 40, at)
        .await
        .unwrap();
    let hashes = [1, 2, 3].map(|n| format!("0x{n:064x}"));
    for (i, hash) in (1..).zip(&hashes) {
        put_order(pool, hash, 41, i, at, 100).await;
    }
    // The vanished sibling must not occupy the survivor's new coordinates.
    put_order(pool, &hashes[0], 42, 5, at, 250).await;
    chain::observe(pool, &s, net, at - 20, 45, at)
        .await
        .unwrap();
    let old: Value =
        sqlx::query_scalar("SELECT fact FROM credits.shop_activity_proof WHERE log_index=1")
            .fetch_one(pool)
            .await
            .unwrap();
    sqlx::query("DELETE FROM shop.sale_execution")
        .execute(pool)
        .await
        .unwrap();
    // Only the second transaction has a distinguishable new earlier buy.
    put_order(pool, &hashes[0], 42, 5, at, 100).await;
    put_order(pool, &hashes[1], 42, 6, at, 200).await;
    put_order(pool, &hashes[1], 42, 7, at, 100).await;
    put_order(pool, &hashes[2], 42, 8, at, 100).await;
    put_order(pool, &hashes[2], 42, 9, at, 100).await;
    test_support::publish(pool, net, 45).await;
    chain::observe(pool, &s, net, at - 20, 45, at + 1)
        .await
        .unwrap();
    chain::consume(
        pool,
        &s,
        net,
        &old,
        at,
        Some(&proven_order(&hashes[0], 0, &old)),
    )
    .await
    .unwrap();
    let facts: Vec<Value> = sqlx::query_scalar(
        "SELECT fact FROM credits.shop_activity_proof ORDER BY block_number,log_index",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(facts[0]["facts"]["unresolved"], true);
    assert_eq!(facts[0]["tx_hash"], hashes[2]);
    assert_eq!(
        facts
            .iter()
            .filter(|v| v["facts"]["unresolved"] == true)
            .count(),
        2
    );
    for fact in facts.iter().filter(|v| v["facts"]["unresolved"] != true) {
        let i = fact["log_index"].as_u64().unwrap();
        assert_eq!(fact["facts"]["relocation"], !matches!(i, 5 | 7));
        if matches!(i, 5 | 7) {
            assert_eq!(fact["facts"]["venueLogs"], if i == 5 { 1 } else { 2 });
        }
        let hash = fact["tx_hash"].as_str().unwrap();
        let ordinal = usize::from(matches!(i, 7 | 9));
        let e = proven_order(hash, ordinal, fact);
        chain::consume(pool, &s, net, fact, at + 1, Some(&e))
            .await
            .unwrap();
    }
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT identity FROM credits.shop_activity ORDER BY identity")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(
        ids,
        [
            format!("sale:137:{}:0", hashes[0]),
            format!("sale:137:{}:1", hashes[1])
        ]
    );
    assert_eq!(reserve(pool, &s, at + 2).await.unwrap().len(), 2);
    assert!(reserve(pool, &s, at + 3).await.unwrap().is_empty());
    db.drop().await;
}

#[tokio::test]
async fn recap_waits_for_scans_and_rechecks_the_day_at_unchanged_coordinates() {
    let Some(db) = OwnDatabase::create("activity_midnight").await else {
        return;
    };
    let pool = &db.pool;
    let s = config();
    let day = Utc::now().timestamp().div_euclid(86400) * 86400;
    let old = day - 86400;
    let net = ChainNet::Matic;
    let hash = format!("0x{:064x}", 7);
    for n in [net, ChainNet::Ethereum] {
        test_support::publish(pool, n, 42).await;
        chain::observe(pool, &s, n, old, 42, day).await.unwrap();
    }
    sqlx::query("INSERT INTO shop.chain_cursor (indexer,network,chain_id,start_block,last_block,last_block_hash,full_history,folded_block,folded_at)
      VALUES($1,'matic',137,1,42,'0x'||repeat('0',64),true,42,timezone('UTC', now()))")
      .bind(crate::market::chain_walk::INDEXER_COLLECTIONS).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO shop.collection_projection(network,owned_at,projected_through) VALUES('matic',now(),42)").execute(pool).await.unwrap();
    put_order(pool, &hash, 42, 5, day - 1, 100).await;
    let e = proven_order(
        &hash,
        1,
        &json!({"block_number":42,"log_index":5,"block_time":day-1}),
    );
    admit(pool, &s, &e).await.unwrap();
    assert_eq!(
        ledger::recap(pool, false, old).await.unwrap()["incomplete"],
        false
    );
    for at in [day - 1, day + 1] {
        sqlx::query("UPDATE shop.sale_execution SET block_time=$1")
            .bind(at)
            .execute(pool)
            .await
            .unwrap();
        test_support::publish(pool, net, 42).await;
        // Publication is visible before a proof target exists.
        assert_eq!(
            ledger::recap(pool, false, old).await.unwrap()["incomplete"],
            true
        );
        chain::observe(pool, &s, net, old, 42, day + 2)
            .await
            .unwrap();
        let fact: Value = sqlx::query_scalar("SELECT fact FROM credits.shop_activity_proof")
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(fact["block_time"], at);
        assert_eq!(fact["facts"]["relocation"], true);
        assert_eq!(
            ledger::recap(pool, false, day).await.unwrap()["incomplete"],
            at >= day
        );
        assert_eq!(
            ledger::recap(pool, false, old).await.unwrap()["incomplete"],
            true
        );
        chain::consume(
            pool,
            &s,
            net,
            &fact,
            day + 2,
            Some(&proven_order(&hash, 1, &fact)),
        )
        .await
        .unwrap();
        let previous = ledger::recap(pool, false, old).await.unwrap();
        assert_eq!(previous["sales"], i32::from(at < day));
        assert_eq!(previous["incomplete"], false);
        assert_eq!(
            ledger::recap(pool, false, day).await.unwrap()["sales"],
            i32::from(at >= day)
        );
    }
    let saved: Vec<(i64, i64, Value)> =
        sqlx::query_as("SELECT occurred,canonical_time,data FROM credits.shop_activity")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(saved, [(day - 1, day + 1, e.data)]);
    db.drop().await;
}
