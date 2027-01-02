//! The CreditUsed usage index (`usage.rs`) against a JSON-RPC stub of the
//! collections chain, on a database of its own (`tests::OwnDatabase`: the
//! expiry sweep and the reconciler walk every row): the bounded first pass,
//! the resume of a fresh index from the cursor alone, the fold that debits
//! each used credit once (a released and an expired pledge too), the
//! refused debit, the replay, the manager and chain guards, the
//! read-only pass, the expiry sweep held by the index, the authorize lane
//! over a ready and a stale index and the reconciler's CreditUsed pass. The
//! old test's `sql_capture` lock count is not carried (no capture hook).

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    reason = "test fixtures use small literal values"
)]

use std::sync::Arc;

use axum::http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use sqlx::PgPool;

use super::errors::ApiError;
use super::store::Credits;
use super::tests::{
    OwnDatabase, app, assert_reconciles, available, call, scratch_wallet, seed_wallet, send,
    signed_headers,
};
use super::{RawSettings, Settings, SharedState, State};
use crate::http::Outbound;

/// A Polygon JSON-RPC stub: `eth_chainId`, `eth_getBlockByNumber` (the
/// `finalized` tag, `latest`, a number; block `n` is `t_base + 2n`) and
/// `eth_getLogs` refusing a window wider than `limit` blocks the way
/// rpc.decentraland.org does ("range N exceeds limit of L").
struct ChainStub {
    chain_id: i64,
    head: u64,
    finalized: u64,
    limit: u64,
    t_base: i64,
    logs: Vec<Value>,
    /// The highest block the answering node has: it leaves out later logs
    /// and gives no error.
    behind: Option<u64>,
    get_logs: usize,
    /// The `address` and `topics` of the last `eth_getLogs`.
    last_filter: Option<(Value, Value)>,
}

type SharedChain = Arc<std::sync::Mutex<ChainStub>>;

async fn chain_rpc(
    axum::extract::State(chain): axum::extract::State<SharedChain>,
    axum::Json(req): axum::Json<Value>,
) -> axum::Json<Value> {
    let mut c = chain.lock().unwrap();
    let hex = |n: u64| format!("0x{n:x}");
    let parse =
        |v: &Value| u64::from_str_radix(v.as_str().unwrap().trim_start_matches("0x"), 16).unwrap();
    let result = match req["method"].as_str().unwrap() {
        "eth_chainId" => json!(hex(c.chain_id as u64)),
        "eth_getBlockByNumber" => {
            let n = match req["params"][0].as_str().unwrap() {
                "finalized" => c.finalized,
                "latest" => c.head,
                _ => parse(&req["params"][0]),
            };
            json!({ "number": hex(n), "hash": format!("0x{n:064x}"), "timestamp": hex((c.t_base + 2 * n as i64) as u64) })
        }
        "eth_getLogs" => {
            c.get_logs += 1;
            let (from, to) = (
                parse(&req["params"][0]["fromBlock"]),
                parse(&req["params"][0]["toBlock"]),
            );
            if to - from + 1 > c.limit {
                return axum::Json(
                    json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32602, "message": format!("range {} exceeds limit of {}", to - from + 1, c.limit) } }),
                );
            }
            let filter = &req["params"][0];
            c.last_filter = Some((filter["address"].clone(), filter["topics"].clone()));
            let addresses = filter["address"].as_array().unwrap();
            let topics = filter["topics"][0].as_array().unwrap();
            json!(
                c.logs
                    .iter()
                    .filter(|l| addresses.contains(&l["address"])
                        && topics.contains(&l["topics"][0])
                        && c.behind.is_none_or(|has| parse(&l["blockNumber"]) <= has)
                        && (from..=to).contains(&parse(&l["blockNumber"])))
                    .cloned()
                    .collect::<Vec<_>>()
            )
        }
        other => panic!("unexpected {other}"),
    };
    axum::Json(json!({ "jsonrpc": "2.0", "id": 1, "result": result }))
}

fn word(n: u128) -> String {
    format!("{n:064x}")
}

/// A CreditUsed log of `contract` at `block`: the credit's value, a far
/// expiry, `salt`, and the consumed `value`.
fn credit_used_log(
    contract: &str,
    block: u64,
    index: u64,
    sender: &str,
    salt: &str,
    credit_value: u128,
    used: u128,
) -> Value {
    json!({
        "address": contract,
        "topics": [super::usage::CREDIT_USED_TOPIC, format!("0x{:0>64}", sender.trim_start_matches("0x")), format!("0x{}", word(block as u128 * 1000 + index as u128))],
        "data": format!("0x{}{}{}{}", word(credit_value), word(4_070_908_800), salt.trim_start_matches("0x"), word(used)),
        "blockNumber": format!("0x{block:x}"),
        "logIndex": format!("0x{index:x}"),
        "transactionHash": format!("0x{:064x}", block as u128 * 100 + index as u128),
        "blockTimestamp": null,
        "removed": false
    })
}

pub(super) fn salt() -> String {
    format!("0x{}", uuid::Uuid::new_v4().simple().to_string().repeat(2))
}

pub(super) fn usage_settings(
    rpc: &str,
    chain_id: i64,
    contract: &str,
    budget: usize,
) -> super::usage::Settings {
    super::usage::Settings {
        enabled: true,
        rpc_url: Some(rpc.to_string()),
        chain_id,
        contract: Some(contract.to_string()),
        start_block: 1000,
        requests_per_pass: budget,
        ..super::usage::Settings::default()
    }
}

pub(super) async fn authorization(
    pool: &PgPool,
    id: &str,
    addr: &str,
    usd_cents: i64,
    status: &str,
    expires: chrono::NaiveDateTime,
) {
    sqlx::query("INSERT INTO credits.authorizations (id, address, usd_cents, amount_wei, status, expires_at) VALUES ($1, $2, $3, 1, $4, $5)")
        .bind(id)
        .bind(addr)
        .bind(usd_cents)
        .bind(status)
        .bind(expires)
        .execute(pool)
        .await
        .unwrap();
}

async fn balance_is(pool: &PgPool, addr: &str, want: &str) -> bool {
    sqlx::query_scalar("SELECT available = $2::numeric FROM credits.wallets WHERE address = $1")
        .bind(addr)
        .bind(want)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub(super) async fn auth_status(pool: &PgPool, id: &str) -> String {
    sqlx::query_scalar("SELECT status FROM credits.authorizations WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[test]
fn manager_handover_requires_an_explicit_matching_block_and_manager() {
    use super::settlement::{HANDOVER_MANAGER, SHARED_MANAGERS, shared_manager};
    use crate::policy_entry::DCL_ONE_POLYGON_MANAGER;

    let raw = RawSettings {
        usage_chain_id: 137,
        credits_manager_contract: Some(format!("{HANDOVER_MANAGER:#x}")),
        usage_start_block: Some(1000),
        manager_handover_block: Some(1000),
        ..Default::default()
    };
    let settings = Settings::parse(raw.clone()).unwrap();
    assert!(!settings.writes_enabled && !settings.credits_onchain_authorize_enabled);
    assert_eq!(settings.usage.handover_block, Some(1000));
    let trial = Settings::parse(RawSettings {
        trial_mode: true,
        ..raw.clone()
    });
    assert!(trial.is_err_and(|e| e.to_string().contains("outside trial mode")));
    assert!(shared_manager(HANDOVER_MANAGER, settings.usage.handover_block).is_none());
    assert!(shared_manager(HANDOVER_MANAGER, None).is_some());
    assert!(shared_manager(DCL_ONE_POLYGON_MANAGER, None).is_none());
    for manager in SHARED_MANAGERS {
        assert!(shared_manager(manager, Some(1000)).is_some());
    }
    for bad in [
        RawSettings {
            usage_start_block: None,
            ..raw.clone()
        },
        RawSettings {
            usage_start_block: Some(1001),
            ..raw.clone()
        },
        RawSettings {
            usage_start_block: Some(0),
            manager_handover_block: Some(0),
            ..raw.clone()
        },
        RawSettings {
            usage_start_block: Some(u64::MAX),
            manager_handover_block: Some(u64::MAX),
            ..raw.clone()
        },
        RawSettings {
            usage_replay_from_block: Some(999),
            ..raw.clone()
        },
        RawSettings {
            usage_chain_id: 80002,
            ..raw.clone()
        },
        RawSettings {
            credits_manager_contract: None,
            ..raw.clone()
        },
        RawSettings {
            credits_manager_contract: Some(format!("{DCL_ONE_POLYGON_MANAGER:#x}")),
            ..raw.clone()
        },
        RawSettings {
            credits_manager_contract: Some(format!("{:#x}", SHARED_MANAGERS[0])),
            ..raw
        },
    ] {
        assert!(Settings::parse(bad).is_err());
    }
}

#[tokio::test]
async fn manager_handover_binds_the_first_cursor_and_only_a_full_matching_fold_is_ready() {
    use super::usage::{UsageIndex, begin_replay, cursor, ensure_cursor};
    let Some(db) = OwnDatabase::create("handover").await else {
        return;
    };
    let pool = &db.pool;
    // Local cursor tests only. No chain call or signing key.
    let manager = format!("{:#x}", super::settlement::HANDOVER_MANAGER);
    let at = |first: u64| super::usage::Settings {
        handover_block: Some(first as i64),
        start_block: first,
        ..usage_settings("http://127.0.0.1:9", 137, &manager, 1)
    };
    let first = at(1000);
    let second = at(1001);
    let other = format!("{:#x}", crate::policy_entry::DCL_ONE_POLYGON_MANAGER);
    let wrong = super::usage::Settings {
        contract: Some(other.clone()),
        ..first.clone()
    };
    assert!(ensure_cursor(pool, &first, &other).await.is_err());
    assert!(ensure_cursor(pool, &wrong, &manager).await.is_err());
    assert!(ensure_cursor(pool, &wrong, &other).await.is_err());
    assert!(cursor(pool, 137).await.unwrap().is_none());
    let (a, b) = tokio::join!(
        ensure_cursor(pool, &first, &manager),
        ensure_cursor(pool, &second, &manager)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let (win, lose) = if a.is_ok() {
        (first, second)
    } else {
        (second, first)
    };
    let index = |s| UsageIndex::new(Credits::new(pool.clone()), Outbound::for_tests(), s);
    let winning = index(win.clone());
    let losing = index(lose.clone());
    let row = cursor(pool, 137).await.unwrap().unwrap();
    assert_eq!(row.handover_block, win.handover_block);
    assert_eq!(row.last_block, win.start_block as i64 - 1);
    assert!(winning.ready_at(chrono::Utc::now()).await.is_none());
    assert!(
        !begin_replay(pool, &lose, &manager, lose.start_block)
            .await
            .unwrap()
    );
    assert!(
        !begin_replay(pool, &win, &manager, win.start_block - 1)
            .await
            .unwrap()
    );
    let old = super::usage::Settings {
        handover_block: None,
        ..win.clone()
    };
    assert!(ensure_cursor(pool, &old, &manager).await.is_err());
    assert!(
        !begin_replay(pool, &old, &manager, old.start_block)
            .await
            .unwrap()
    );
    assert!(
        !begin_replay(pool, &old, &other, old.start_block)
            .await
            .unwrap()
    );
    assert_eq!(cursor(pool, 137).await.unwrap().unwrap(), row);
    let now = chrono::Utc::now();
    // A pass can read past its last published fold. The published fold
    // itself must have reached the first block under this issuer.
    sqlx::query("UPDATE credits.usage_index_cursor SET last_block = 1500, folded_block = handover_block - 1, folded_at = $1 WHERE chain_id = 137")
        .bind(now.naive_utc()).execute(pool).await.unwrap();
    assert!(winning.ready_at(now).await.is_none());
    sqlx::query(
        "UPDATE credits.usage_index_cursor SET folded_block = handover_block WHERE chain_id = 137",
    )
    .execute(pool)
    .await
    .unwrap();
    assert!(winning.ready_at(now).await.is_some());
    assert!(losing.ready_at(now).await.is_none());
    assert!(index(old.clone()).ready_at(now).await.is_none());
    assert!(
        begin_replay(pool, &win, &manager, win.start_block)
            .await
            .unwrap()
    );
    assert!(winning.ready_at(now).await.is_none());
    // Simulate a database upgraded with an older cursor, even for the same manager.
    sqlx::query("UPDATE credits.usage_index_cursor SET handover_block = NULL WHERE chain_id = 137")
        .execute(pool)
        .await
        .unwrap();
    assert!(ensure_cursor(pool, &win, &manager).await.is_err());
    assert!(
        !begin_replay(pool, &win, &manager, win.start_block)
            .await
            .unwrap()
    );
    db.drop().await;
}

#[tokio::test]
async fn the_usage_index_resumes_after_a_kill_folds_each_credit_once_and_gates_the_authorize_lane()
{
    let Some(db) = OwnDatabase::create("usage").await else {
        return;
    };
    let pool = db.pool.clone();
    let chain_id: i64 = 137;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let (w1, w2) = (scratch_wallet(), scratch_wallet());
    seed_wallet(&pool, &w1.address, "0", "200").await;
    seed_wallet(&pool, &w2.address, "0", "1").await;
    let later = super::store::now() + chrono::Duration::minutes(10);
    let (s1, s2, s3, s4, s5, foreign) = (salt(), salt(), salt(), salt(), salt(), salt());
    authorization(&pool, &s1, &w1.address, 500, "authorized", later).await;
    authorization(&pool, &s2, &w1.address, 300, "released", later).await;
    authorization(&pool, &s3, &w1.address, 200, "authorized", later).await;
    authorization(&pool, &s4, &w1.address, 200, "authorized", later).await;
    authorization(&pool, &s5, &w2.address, 500, "released", later).await;
    let t_base = chrono::Utc::now().timestamp() - 20_000;
    let chain: SharedChain = Arc::new(std::sync::Mutex::new(ChainStub {
        chain_id,
        head: 6_000,
        finalized: 5_990,
        limit: 1_000,
        t_base,
        logs: vec![
            credit_used_log(
                &contract,
                1_500,
                3,
                &w1.address,
                &s1,
                10u128.pow(19),
                10u128.pow(19),
            ),
            credit_used_log(
                &contract,
                1_600,
                0,
                &w1.address,
                &foreign,
                10u128.pow(19),
                10u128.pow(18),
            ),
            credit_used_log(
                &contract,
                2_600,
                1,
                &w1.address,
                &s2,
                6 * 10u128.pow(18),
                6 * 10u128.pow(18),
            ),
            credit_used_log(
                &contract,
                3_700,
                2,
                &w1.address,
                &s4,
                4 * 10u128.pow(18),
                10u128.pow(18),
            ),
            credit_used_log(
                &contract,
                3_800,
                0,
                &w1.address,
                &s4,
                4 * 10u128.pow(18),
                3 * 10u128.pow(18),
            ),
            credit_used_log(
                &contract,
                4_900,
                5,
                &w2.address,
                &s5,
                10u128.pow(19),
                10u128.pow(19),
            ),
            credit_used_log(
                "0x000000000000000000000000000000000000dead",
                2_000,
                0,
                &w1.address,
                &s3,
                1,
                1,
            ),
        ],
        behind: None,
        get_logs: 0,
        last_filter: None,
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rpc = format!("http://{}", listener.local_addr().unwrap());
    let stub = axum::Router::new()
        .route("/", axum::routing::post(chain_rpc))
        .with_state(chain.clone());
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let credits = || Credits::new(pool.clone()).with_usage_index(chain_id);
    let usages = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM credits.usages WHERE chain_id = 137")
            .fetch_one(&pool)
            .await
            .unwrap()
    };

    // A bounded first pass: the endpoint refuses the 4,991-block window and
    // names its limit, then two 1,000-block windows; the budget pauses it.
    let first = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        usage_settings(&rpc, chain_id, &contract, 3),
    );
    let out = first.run_pass(None, true).await.unwrap();
    assert!(out.paused && !out.published, "{out:?}");
    assert_eq!(
        (out.requests, out.indexed_to, out.usages_written),
        (3, 2_999, 3),
        "{out:?}"
    );
    assert_eq!(usages().await, 3);
    assert!(first.ready_at(chrono::Utc::now()).await.is_none());
    assert_eq!(
        auth_status(&pool, &s1).await,
        "authorized",
        "a paused pass folds nothing"
    );

    // The kill -9 shape: a new index; only the cursor row survives.
    drop(first);
    let index = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        usage_settings(&rpc, chain_id, &contract, 50),
    );
    let out = index.run_pass(None, true).await.unwrap();
    assert!(!out.paused && out.published, "{out:?}");
    assert_eq!(
        (out.indexed_to, out.usages_written, out.consumed, out.failed),
        (5_990, 3, 4, 1),
        "{out:?}: three purchases and s4's second use, a remainder"
    );
    assert_eq!(
        usages().await,
        6,
        "every log once: the blocks read again add nothing, the other manager's log is not ours"
    );
    for (salt, want) in [
        (&s1, "consumed"),
        (&s2, "consumed"),
        (&s3, "authorized"),
        (&s4, "consumed"),
        (&s5, "released"),
    ] {
        assert_eq!(auth_status(&pool, salt).await, want, "{salt}");
    }
    assert!(
        balance_is(&pool, &w1.address, "100").await,
        "200 - 50 - 30 (a released pledge used on chain) - 20 (the purchase; s4's second use is a remainder on a pre-protocol row without a rate: settled at zero): {}",
        available(&pool, &w1.address).await
    );
    let settlements: Vec<(String, String)> = sqlx::query_as("SELECT authorization_id, kind FROM credits.usage_settlements ORDER BY block_number, log_index").fetch_all(&pool).await.unwrap();
    assert_eq!(
        settlements,
        vec![
            (s1.clone(), "purchase".into()),
            (s2.clone(), "purchase".into()),
            (s4.clone(), "purchase".into()),
            (s4.clone(), "remainder".into())
        ],
        "one settlement row per log of ours; the refused debit has none"
    );
    assert!(
        balance_is(&pool, &w2.address, "1").await,
        "a 50-credit debit the 1-credit balance cannot cover moves nothing"
    );
    let spends: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM credits.ledger WHERE kind = 'spend' AND tx_ref LIKE 'credit-used:%'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(spends, 3);
    assert_reconciles(&pool, &w1.address, "after the fold").await;
    assert!(
        index.ready_at(chrono::Utc::now()).await.is_some(),
        "folded at the finalized block, just now"
    );

    // An idle pass re-publishes and moves nothing.
    let out = index.run_pass(None, true).await.unwrap();
    assert!(
        out.published && out.usages_written == 0 && out.consumed == 0,
        "{out:?}"
    );
    assert!(balance_is(&pool, &w1.address, "100").await);

    // The replay (CREDITS_USAGE_REPLAY_FROM_BLOCK = the start): the lane
    // closes, the rebuild re-reads the log and arrives at the same rows.
    let replay = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        super::usage::Settings {
            replay_from_block: Some(1000),
            ..usage_settings(&rpc, chain_id, &contract, 50)
        },
    );
    super::usage::begin_replay(&pool, &replay.settings, &contract, 1000)
        .await
        .unwrap();
    assert!(
        replay.ready_at(chrono::Utc::now()).await.is_none(),
        "a rewound index is not trusted"
    );
    let out = replay.run_pass(None, true).await.unwrap();
    assert!(
        out.published && out.usages_written == 0 && out.consumed == 0 && out.failed == 1,
        "{out:?}"
    );
    assert_eq!(usages().await, 6);
    assert!(balance_is(&pool, &w1.address, "100").await);

    // Another manager on the same chain is refused until replayed.
    let other = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        usage_settings(
            &rpc,
            chain_id,
            "0x00000000000000000000000000000000000000aa",
            50,
        ),
    );
    let err = other.run_pass(None, true).await.unwrap_err().to_string();
    assert!(err.contains("CREDITS_USAGE_REPLAY_FROM_BLOCK"), "{err}");
    // An endpoint serving another chain is refused before any log is read.
    let wrong = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        super::usage::Settings {
            chain_id: 80_002,
            ..usage_settings(&rpc, chain_id, &contract, 50)
        },
    );
    let err = wrong.run_pass(None, true).await.unwrap_err().to_string();
    assert!(err.contains("serves chain 137"), "{err}");
    // With OPS_WRITES_ENABLED off the pass indexes but never folds or publishes.
    chain.lock().unwrap().finalized = 6_000;
    let read_only = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        usage_settings(&rpc, chain_id, &contract, 50),
    );
    let out = read_only.run_pass(None, false).await.unwrap();
    assert!(!out.published && out.indexed_to == 6_000, "{out:?}");

    // The expiry sweep waits for the index: s3's pledge expired an hour ago
    // by the clock, but the chain has been read only to about 2.2 h ago.
    sqlx::query("UPDATE credits.authorizations SET expires_at = $2 WHERE id = $1")
        .bind(&s3)
        .bind(super::store::now() - chrono::Duration::hours(1))
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(credits().expire_stale_authorizations().await.unwrap(), 0);
    assert_eq!(
        auth_status(&pool, &s3).await,
        "authorized",
        "the index has not read past its expiry"
    );
    let blocked = credits()
        .spend(&w1.address, "90", "checkout:held", None)
        .await
        .expect_err("the held pledge still counts against the balance");
    assert!(matches!(blocked, ApiError::PaymentRequired(_)));
    chain.lock().unwrap().finalized = 9_990;
    chain.lock().unwrap().head = 10_000;
    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.published, "{out:?}");
    assert_eq!(
        credits().expire_stale_authorizations().await.unwrap(),
        1,
        "folded past the expiry: now it may lapse"
    );
    assert_eq!(auth_status(&pool, &s3).await, "expired");
    assert_eq!(
        Credits::new(pool.clone())
            .expire_stale_authorizations()
            .await
            .unwrap(),
        0,
        "without an index no pledge is released"
    );

    // The authorize lane over the ready index, then the reconciler's CreditUsed pass.
    let signer_key = "0x4c0883a69102937d6231471b5dbb6204fe512961708279f2e3e8a5d4b8e3e3e3";
    let mut settings = Settings::parse(RawSettings {
        writes_enabled: true,
        credits_onchain_authorize_enabled: true,
        credits_signer_key: Some(signer_key.into()),
        credits_manager_contract: Some(contract.clone()),
        mana_price_max_staleness_secs: 3600,
        ..RawSettings::default()
    })
    .unwrap();
    settings.usage = usage_settings(&rpc, chain_id, &contract, 50);
    let collection = "0xeede64bfaf8055492aa500846ec7c6e6a9f533d5";
    let market = super::tests::FakeMarket::default()
        .with_item(collection, "7", "2000000000000000000", true)
        .with_mana_usd("0.5");
    let state: SharedState = Arc::new(
        State::with_sources(
            pool.clone(),
            Outbound::for_tests(),
            settings,
            Arc::new(market),
            None,
        )
        .with_gate(Arc::new(super::settlement::FixedGate(Ok(())))),
    );
    let lane = app(state.clone());
    let (status, v) = call(
        &lane,
        &w1,
        "post",
        "/credits/credits/authorize",
        &[],
        Some(json!({ "usdPriceCents": 100, "contractAddress": collection, "itemId": "7" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(v["credit"]["contract"], contract.as_str());
    assert_eq!(
        v["maxCreditedValue"], "2040000000000000000",
        "1.00 USD at 0.5 USD/MANA is 2 MANA; 1.02 buffer, no headroom"
    );
    let (status, _, v) = send(
        &lane,
        "GET",
        "/credits/usage-index/status",
        HeaderMap::new(),
        None,
    )
    .await;
    assert_eq!(
        (
            status,
            v["ready"].as_bool(),
            v["cursor"]["foldedBlock"].as_i64()
        ),
        (StatusCode::OK, Some(true), Some(9_990)),
        "{v}"
    );
    let report = state.reconcile_report().await.unwrap();
    assert_eq!(report.credit_usage_index, "ready");
    let unpaid: Vec<&str> = report
        .credit_usages_reconciled
        .iter()
        .filter(|d| !d.consumed)
        .map(|d| d.credit_id.as_str())
        .collect();
    assert_eq!(
        unpaid,
        [s5.as_str()],
        "the used credit the wallet could not cover is listed, retried and still refused"
    );
    assert!(!report.ok);

    // A stale fold closes the lane again: 503 naming the source, nothing reserved.
    sqlx::query("UPDATE credits.usage_index_cursor SET folded_at = folded_at - interval '11 minutes' WHERE chain_id = 137").execute(&pool).await.unwrap();
    let (status, headers, v) = {
        let headers = signed_headers(&w1, "post", "/credits/credits/authorize").await;
        send(
            &lane,
            "POST",
            "/credits/credits/authorize",
            headers,
            Some(json!({ "usdPriceCents": 100, "contractAddress": collection, "itemId": "7" })),
        )
        .await
    };
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!(
        (v["source"].as_str(), v["configure"].as_str()),
        (
            Some("credits-usage-index"),
            Some("CREDITS_USAGE_INDEX_ENABLED")
        )
    );
    assert_eq!(headers.get("retry-after").unwrap(), "60");
    let pledges: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM credits.authorizations WHERE address = $1 AND contract IS NOT NULL",
    )
    .bind(&w1.address)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(pledges, 1, "the stale lane reserved nothing new");

    // A new manager on the chain: a partial replay is still refused and leaves the
    // cursor alone; a full one (CREDITS_USAGE_REPLAY_FROM_BLOCK = the start, as the
    // refusal says) rebinds the cursor and indexes the new manager from the start.
    let new_manager = "0x00000000000000000000000000000000000000bb";
    let partial = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        super::usage::Settings {
            replay_from_block: Some(5_000),
            ..usage_settings(&rpc, chain_id, new_manager, 50)
        },
    );
    let err = partial.run_pass(None, true).await.unwrap_err().to_string();
    assert!(
        err.contains("CREDITS_USAGE_REPLAY_FROM_BLOCK=1000"),
        "{err}"
    );
    let before = super::usage::cursor(&pool, chain_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (before.contract.as_str(), before.last_block),
        (contract.as_str(), 9_990),
        "the refused replay rewound nothing"
    );
    let rebound = super::usage::UsageIndex::new(
        credits(),
        Outbound::for_tests(),
        super::usage::Settings {
            replay_from_block: Some(1000),
            ..usage_settings(&rpc, chain_id, new_manager, 50)
        },
    );
    let settlements = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM credits.usage_settlements")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    let settled = settlements().await;
    // A rewind whose write fails is not consumed: the same index retries it.
    sqlx::query(
        "CREATE FUNCTION credits.refuse_cursor_update() RETURNS trigger LANGUAGE plpgsql \
         AS $$ BEGIN RAISE EXCEPTION 'cursor write refused by the test'; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER refuse_cursor_update BEFORE UPDATE ON credits.usage_index_cursor \
         FOR EACH ROW EXECUTE FUNCTION credits.refuse_cursor_update()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let err = format!("{:#}", rebound.run_pass(None, true).await.unwrap_err());
    assert!(err.contains("cursor write refused by the test"), "{err}");
    let kept = super::usage::cursor(&pool, chain_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        (kept.contract.as_str(), kept.last_block),
        (contract.as_str(), 9_990),
        "the failed rewind changed nothing"
    );
    sqlx::query("DROP TRIGGER refuse_cursor_update ON credits.usage_index_cursor")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION credits.refuse_cursor_update()")
        .execute(&pool)
        .await
        .unwrap();
    let out = rebound.run_pass(None, true).await.unwrap();
    assert!(out.published && out.indexed_to == 9_990, "{out:?}");
    assert_eq!(
        (out.usages_written, out.consumed, out.failed),
        (0, 0, 0),
        "{out:?}: the new manager has no log, and the old one's are not folded as its own"
    );
    let after = super::usage::cursor(&pool, chain_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after.contract, new_manager);
    assert_eq!(usages().await, 6, "the old manager's rows are kept");
    assert_eq!(settlements().await, settled, "and nothing new settles");

    // The rewind itself. A manager switch starts the new log exactly at its start,
    // even when the old cursor stood before it; a same-manager rewind never moves
    // the cursor forward; a partial rewind leaves another manager's cursor alone.
    let at = |start_block: u64, manager: &str| super::usage::Settings {
        start_block,
        ..usage_settings(&rpc, chain_id, manager, 50)
    };
    let row = || async {
        super::usage::cursor(&pool, chain_id)
            .await
            .unwrap()
            .unwrap()
    };
    sqlx::query(
        "UPDATE credits.usage_index_cursor SET contract = $2, last_block = 2000, \
         folded_block = NULL, folded_block_time = NULL, folded_at = NULL WHERE chain_id = $1",
    )
    .bind(chain_id)
    .bind(&contract)
    .execute(&pool)
    .await
    .unwrap();
    assert!(
        super::usage::begin_replay(&pool, &at(5_000, new_manager), new_manager, 5_000)
            .await
            .unwrap()
    );
    let r = row().await;
    assert_eq!(
        (r.contract.as_str(), r.last_block, r.folded_block),
        (new_manager, 4_999, None)
    );
    assert!(
        super::usage::begin_replay(&pool, &at(5_000, new_manager), new_manager, 7_000)
            .await
            .unwrap()
    );
    assert_eq!(
        row().await.last_block,
        4_999,
        "a later rewind on the same manager skips no block"
    );
    sqlx::query("UPDATE credits.usage_index_cursor SET last_block = 9000 WHERE chain_id = $1")
        .bind(chain_id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        super::usage::begin_replay(&pool, &at(5_000, new_manager), new_manager, 7_000)
            .await
            .unwrap()
    );
    assert_eq!(
        row().await.last_block,
        6_999,
        "a same-manager rewind goes back to the block asked"
    );
    assert!(
        !super::usage::begin_replay(&pool, &at(5_000, &contract), &contract, 8_000)
            .await
            .unwrap()
    );
    let r = row().await;
    assert_eq!(
        (r.contract.as_str(), r.last_block),
        (new_manager, 6_999),
        "a partial rewind for another manager writes nothing"
    );

    // After the switch, the new manager's fold never releases a credit signed for the
    // old one: it could have been used on a chain nothing reads any more.
    sqlx::query(
        "UPDATE credits.usage_index_cursor SET folded_block = last_block, \
         folded_block_time = timezone('UTC', now()), folded_at = timezone('UTC', now()) WHERE chain_id = $1",
    )
    .bind(chain_id)
    .execute(&pool)
    .await
    .unwrap();
    let old_pledge: String = sqlx::query_scalar(
        "UPDATE credits.authorizations SET expires_at = timezone('UTC', now()) - interval '1 hour' \
         WHERE address = $1 AND contract = $2 AND status = 'authorized' RETURNING id",
    )
    .bind(&w1.address)
    .bind(&contract)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(credits().expire_stale_authorizations().await.unwrap(), 0);
    assert_eq!(
        auth_status(&pool, &old_pledge).await,
        "authorized",
        "the old manager's pledge stays held"
    );
    sqlx::query("UPDATE credits.authorizations SET contract = $2 WHERE id = $1")
        .bind(&old_pledge)
        .bind(new_manager)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        credits().expire_stale_authorizations().await.unwrap(),
        1,
        "the same pledge on the indexed manager lapses once folded past its expiry"
    );
    assert_eq!(auth_status(&pool, &old_pledge).await, "expired");

    db.drop().await;
}

/// Records that the CreditUsed index of chain 137 has folded past now, so a
/// sweep bound to it (`Credits::with_usage_index(137)`) lapses every pledge
/// already past its expiry. It writes the database's one cursor row of that
/// chain (a manager's row already there keeps its contract): only on a
/// database of the test's own.
pub(super) async fn index_folded_past_now(pool: &PgPool) {
    sqlx::query(
        "INSERT INTO credits.usage_index_cursor \
             (chain_id, contract, last_block, folded_block, folded_block_time, folded_at, full_replay_started) \
         VALUES (137, $1, 100, 100, timezone('UTC', now()) + interval '1 hour', timezone('UTC', now()), true) \
         ON CONFLICT (chain_id) DO UPDATE SET folded_block_time = EXCLUDED.folded_block_time",
    )
    .bind(format!("0x{}", "c".repeat(40)))
    .execute(pool)
    .await
    .unwrap();
}

/// The cursor row of a CreditUsed index of `contract` on chain 137 that has
/// folded through block 1,000 of [`used_credit_index`]'s chain, whose time it
/// carries.
async fn folded_through_block_1000(pool: &PgPool, contract: &str) {
    sqlx::query(
        "INSERT INTO credits.usage_index_cursor \
             (chain_id, contract, last_block, folded_block, folded_block_time, folded_at, full_replay_started) \
         VALUES (137, $1, 1000, 1000, $2, $2, true)",
    )
    .bind(contract)
    .bind(super::store::now() - chrono::Duration::seconds(18_000))
    .execute(pool)
    .await
    .unwrap();
}

/// A pledge stays held until the CreditUsed index has read past its expiry;
/// with no index it is never released by the clock. The credit here was
/// signed while the index ran and used on chain shortly before it expired;
/// the node then runs without the index. The maintenance tick keeps the
/// pledge, so its cents stay unspendable, and once the index is back its fold
/// debits the use in full.
#[tokio::test]
async fn a_pledge_signed_under_the_index_stays_held_while_the_node_runs_without_it() {
    let Some(db) = OwnDatabase::create("usage_unindexed").await else {
        return;
    };
    let pool = db.pool.clone();
    let buyer = scratch_wallet();
    seed_wallet(&pool, &buyer.address, "0", "100").await;
    let pledge = salt();
    let expired = super::store::now() - chrono::Duration::minutes(1);
    authorization(&pool, &pledge, &buyer.address, 1_000, "authorized", expired).await;
    // Its use sits at block 1,500; the index had folded through block 1,000.
    let index = one_used_credit_index(&pool, &buyer.address, &pledge).await;
    folded_through_block_1000(&pool, index.settings.contract.as_deref().unwrap()).await;

    let unindexed = Credits::new(pool.clone());
    super::maintenance::run_once(&unindexed).await.unwrap();
    assert_eq!(unindexed.expire_stale_authorizations().await.unwrap(), 0);
    assert_eq!(
        auth_status(&pool, &pledge).await,
        "authorized",
        "past its expiry by the clock, but nothing has read the chain past it"
    );
    let held = unindexed.spendable(&buyer.address).await.unwrap();
    assert_eq!((held.held_cents, held.spendable_cents()), (1_000, 0));

    let out = index.run_pass(None, true).await.unwrap();
    assert!(
        out.published && out.consumed == 1 && out.failed == 0,
        "{out:?}"
    );
    assert_eq!(auth_status(&pool, &pledge).await, "consumed");
    assert!(
        balance_is(&pool, &buyer.address, "0").await,
        "the use is debited in full: {}",
        available(&pool, &buyer.address).await
    );
    let unpaid: i64 = sqlx::query_scalar("SELECT count(*) FROM credits.alerts WHERE kind = $1")
        .bind(super::alerts::UNPAID_CONSUMPTION)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(unpaid, 0);
    db.drop().await;
}

/// The bound the sweep reads moves only with a published fold. A pass with
/// operator-plane writes off reads a use but neither folds nor publishes, a
/// stop block short of the finalized block folds without publishing, and a
/// replay clears the published fold: in each case a pledge past its expiry
/// stays held. A complete pass then publishes, and the pledge lapses.
#[tokio::test]
async fn only_a_published_fold_moves_the_expiry_bound() {
    let Some(db) = OwnDatabase::create("usage_bound").await else {
        return;
    };
    let pool = db.pool.clone();
    let buyer = scratch_wallet();
    seed_wallet(&pool, &buyer.address, "0", "150").await;
    let (used, unused) = (salt(), salt());
    // Both expire between the chain times of blocks 1,500 and 1,800.
    let expiry = super::store::now() - chrono::Duration::seconds(16_700);
    authorization(&pool, &used, &buyer.address, 1_000, "authorized", expiry).await;
    authorization(&pool, &unused, &buyer.address, 500, "authorized", expiry).await;
    let index = one_used_credit_index(&pool, &buyer.address, &used).await;
    folded_through_block_1000(&pool, index.settings.contract.as_deref().unwrap()).await;
    let sweep = || async {
        Credits::new(pool.clone())
            .with_usage_index(137)
            .expire_stale_authorizations()
            .await
            .unwrap()
    };
    let folded = || async {
        super::usage::cursor(&pool, 137)
            .await
            .unwrap()
            .unwrap()
            .folded_block
    };

    let out = index.run_pass(None, false).await.unwrap();
    assert!(
        !out.published && out.indexed_to == 1_990 && out.consumed == 0,
        "{out:?}"
    );
    assert_eq!(folded().await, Some(1_000), "writes off: nothing folded");
    assert_eq!(sweep().await, 0, "the use is read, not folded: both held");

    let stopped = super::usage::UsageIndex::new(
        Credits::new(pool.clone()).with_usage_index(137),
        Outbound::for_tests(),
        super::usage::Settings {
            stop_block: Some(1_800),
            ..index.settings.clone()
        },
    );
    let out = stopped.run_pass(None, true).await.unwrap();
    assert!(!out.published && out.consumed == 1, "{out:?}");
    assert_eq!(auth_status(&pool, &used).await, "consumed");
    assert_eq!(
        folded().await,
        Some(1_000),
        "a stop block publishes nothing"
    );
    assert_eq!(sweep().await, 0);
    assert_eq!(auth_status(&pool, &unused).await, "authorized");

    super::usage::begin_replay(
        &pool,
        &index.settings,
        index.settings.contract.as_deref().unwrap(),
        1_000,
    )
    .await
    .unwrap();
    assert_eq!(folded().await, None);
    assert_eq!(sweep().await, 0, "a replay holds every pledge");
    assert_eq!(auth_status(&pool, &unused).await, "authorized");

    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.published, "{out:?}");
    assert_eq!(sweep().await, 1, "folded past its expiry: now it lapses");
    assert_eq!(auth_status(&pool, &unused).await, "expired");
    assert_eq!(auth_status(&pool, &used).await, "consumed");
    db.drop().await;
}

#[test]
fn the_tick_and_the_sweep_share_one_expiry_bound() {
    assert!(super::maintenance::TICK_SQL.contains(&super::usage::expiry_bound_sql("$1", "$4")));
}

/// `cargo test --lib credits::tests::live -- --ignored`: the CreditUsed
/// index over the last 50,000 Polygon blocks of the production manager
/// through rpc.decentraland.org/polygon (10,000-block windows), killed after
/// its first window and resumed by a fresh index: no duplicate, published.
#[tokio::test]
#[ignore = "reads rpc.decentraland.org/polygon"]
async fn live_usage_index_over_the_production_manager() {
    let Some(db) = OwnDatabase::create("usagelive").await else {
        return;
    };
    let http = Outbound::new(crate::http::HttpClientCfg::default()).unwrap();
    let rpc = "https://rpc.decentraland.org/polygon";
    let contract = "0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5";
    let probe = super::usage::Rpc::at(&http, rpc);
    let finalized = super::usage::finalized(&probe).await.unwrap();
    let settings = |budget: usize| super::usage::Settings {
        enabled: true,
        rpc_url: Some(rpc.to_string()),
        chain_id: 137,
        contract: Some(contract.to_string()),
        start_block: finalized.number - 50_000,
        requests_per_pass: budget,
        ..super::usage::Settings::default()
    };
    let credits = Credits::new(db.pool.clone()).with_usage_index(137);
    let first = super::usage::UsageIndex::new(credits.clone(), http.clone(), settings(1));
    let started = std::time::Instant::now();
    let out = first.run_pass(None, true).await.unwrap();
    eprintln!(
        "pass 1 (killed after one request): {out:?} in {:?}",
        started.elapsed()
    );
    drop(first);
    let index = super::usage::UsageIndex::new(credits, http, settings(20));
    let started = std::time::Instant::now();
    let out = index.run_pass(None, true).await.unwrap();
    let (rows, distinct): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(DISTINCT (block_number, log_index)) FROM credits.usages",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    eprintln!(
        "pass 2 (resumed): {out:?} in {:?}; {rows} CreditUsed logs, {distinct} distinct",
        started.elapsed()
    );
    assert!(out.published && rows == distinct, "{out:?}");
    assert!(index.ready_at(chrono::Utc::now()).await.is_some());
    db.drop().await;
}

/// A credit is signed from the last published fold while a pass reads past it. The purchase
/// that pass has read and not settled still holds its price, so the wallet is offered only what
/// is left, and the same is left once the purchase has settled.
#[tokio::test]
async fn a_credit_is_signed_while_a_pass_is_reading_and_an_unsettled_purchase_stays_held() {
    let Some(db) = OwnDatabase::create("usage_mid_pass").await else {
        return;
    };
    let pool = db.pool.clone();
    let chain_id: i64 = 137;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "100").await;
    let pledge = salt();
    let later = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &pledge, &wallet.address, 600, "authorized", later).await;
    let used = credit_used_log(
        &contract,
        1_500,
        0,
        &wallet.address,
        &pledge,
        10u128.pow(19),
        10u128.pow(19),
    );
    let (index, chain) = stub_index(&pool, chain_id, &contract, vec![used]).await;
    chain.lock().unwrap().finalized = 1_400;
    assert!(index.run_pass(None, true).await.unwrap().published);

    let mut settings = Settings::parse(RawSettings {
        writes_enabled: true,
        credits_onchain_authorize_enabled: true,
        credits_signer_key: Some(
            "0x4c0883a69102937d6231471b5dbb6204fe512961708279f2e3e8a5d4b8e3e3e3".into(),
        ),
        credits_manager_contract: Some(contract.clone()),
        mana_price_max_staleness_secs: 3600,
        ..RawSettings::default()
    })
    .unwrap();
    settings.usage = usage_settings("http://127.0.0.1:9/", chain_id, &contract, 50);
    let collection = "0xeede64bfaf8055492aa500846ec7c6e6a9f533d5";
    let market = super::tests::FakeMarket::default()
        .with_item(collection, "1", "2000000000000000000", true)
        .with_item(collection, "3", "6000000000000000000", true)
        .with_item(collection, "5", "10000000000000000000", true)
        .with_mana_usd("0.5");
    let lane = app(Arc::new(
        State::with_sources(
            pool.clone(),
            Outbound::for_tests(),
            settings,
            Arc::new(market),
            None,
        )
        .with_gate(Arc::new(super::settlement::FixedGate(Ok(())))),
    ));
    let authorize = |item: &'static str, cents: i64| {
        let (lane, wallet) = (&lane, &wallet);
        async move {
            call(
                lane,
                wallet,
                "post",
                "/credits/credits/authorize",
                &[],
                Some(json!({ "usdPriceCents": cents, "contractAddress": collection, "itemId": item })),
            )
            .await
        }
    };

    // The pass stops on its request budget past the use: read, not settled.
    chain.lock().unwrap().finalized = 9_990;
    chain.lock().unwrap().head = 10_000;
    let budget = super::usage::Settings {
        requests_per_pass: 1,
        ..index.settings.clone()
    };
    let bounded = super::usage::UsageIndex::new(
        Credits::new(pool.clone()).with_usage_index(chain_id),
        Outbound::for_tests(),
        budget,
    );
    let out = bounded.run_pass(None, true).await.unwrap();
    assert!(out.paused && !out.published, "{out:?}");
    let cursor = super::usage::cursor(&pool, chain_id)
        .await
        .unwrap()
        .unwrap();
    assert!(
        cursor.last_block >= 1_500 && cursor.folded_block == Some(1_400),
        "{cursor:?}"
    );
    assert_eq!(auth_status(&pool, &pledge).await, "authorized");

    // 100 credits less the 60 the unsettled use holds.
    let (status, v) = authorize("5", 500).await;
    assert_eq!(status, StatusCode::PAYMENT_REQUIRED, "{v}");
    let (status, v) = authorize("1", 100).await;
    assert_eq!(status, StatusCode::OK, "{v}");

    // The rest of the catch-up settles the use: 40 left, 10 of them held.
    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.published && out.consumed == 1, "{out:?}");
    assert!(balance_is(&pool, &wallet.address, "40").await);
    let (status, v) = authorize("5", 500).await;
    assert_eq!(status, StatusCode::PAYMENT_REQUIRED, "{v}");
    let (status, v) = authorize("3", 300).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let held: String = sqlx::query_scalar(
        "SELECT sum(usd_cents)::text FROM credits.authorizations WHERE address = $1 AND status = 'authorized'",
    )
    .bind(&wallet.address)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(held, "400", "never more than the balance");
    db.drop().await;
}

/// The job's pass (`UsageIndex::gated_pass`) folds into the ledger, so it writes only while
/// OPS_WRITES_ENABLED is on: with the switch off it indexes the log and neither folds nor
/// publishes, so the authorize lane does not open on it; the switch on folds the same usage
/// and publishes.
#[tokio::test]
async fn the_usage_pass_folds_and_publishes_only_while_the_switch_lets_it() {
    use crate::shared::writes::PassGate;
    let Some(db) = OwnDatabase::create("usage_hold").await else {
        return;
    };
    let pool = db.pool.clone();
    let chain_id: i64 = 137;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "100").await;
    let pledge = salt();
    let later = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &pledge, &wallet.address, 500, "authorized", later).await;
    let chain: SharedChain = Arc::new(std::sync::Mutex::new(ChainStub {
        chain_id,
        head: 2_000,
        finalized: 1_990,
        limit: 1_000,
        t_base: chrono::Utc::now().timestamp() - 20_000,
        logs: vec![credit_used_log(
            &contract,
            1_500,
            0,
            &wallet.address,
            &pledge,
            10u128.pow(19),
            10u128.pow(19),
        )],
        behind: None,
        get_logs: 0,
        last_filter: None,
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rpc = format!("http://{}", listener.local_addr().unwrap());
    let stub = axum::Router::new()
        .route("/", axum::routing::post(chain_rpc))
        .with_state(chain.clone());
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let index = Arc::new(super::usage::UsageIndex::new(
        Credits::new(pool.clone()).with_usage_index(chain_id),
        Outbound::for_tests(),
        usage_settings(&rpc, chain_id, &contract, 50),
    ));
    let gate = Arc::new(PassGate::new(super::usage::JOB_NAME));

    let out = index.gated_pass(None, &gate, false).await.unwrap();
    assert!(
        !out.published && out.indexed_to == 1_990,
        "switch off: {out:?}"
    );
    assert_eq!(out.consumed, 0, "switch off: {out:?}");
    assert_eq!(
        auth_status(&pool, &pledge).await,
        "authorized",
        "off: the used credit is indexed, not folded"
    );
    assert!(index.ready_at(chrono::Utc::now()).await.is_none());

    let out = index.gated_pass(None, &gate, true).await.unwrap();
    assert!(out.published && out.consumed == 1, "switch on: {out:?}");
    assert_eq!(auth_status(&pool, &pledge).await, "consumed");
    assert!(index.ready_at(chrono::Utc::now()).await.is_some());

    // A skipped fold says why in the job's report.
    let jobs = crate::jobs::Jobs::new();
    {
        let (index, gate) = (index.clone(), gate.clone());
        jobs.spawn("usage-switch-off", move |ctx| async move {
            index.gated_pass(Some(&ctx), &gate, false).await.map(|_| ())
        });
    }
    let done = |r: &crate::jobs::JobReport| {
        matches!(
            r.state,
            crate::jobs::JobState::Finished | crate::jobs::JobState::Failed
        )
    };
    let mut reports = jobs.report();
    for _ in 0..200 {
        if reports.iter().all(done) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        reports = jobs.report();
    }
    assert!(
        reports
            .iter()
            .all(|r| matches!(r.state, crate::jobs::JobState::Finished)),
        "the pass finishes"
    );
    let progress = |name: &str| {
        reports
            .iter()
            .find(|r| r.name == name)
            .and_then(|r| r.progress.clone())
            .unwrap_or_default()
    };
    let off = progress("usage-switch-off");
    assert!(
        off.contains("not folded, not published") && off.contains("OPS_WRITES_ENABLED=false"),
        "{off}"
    );
    db.drop().await;
}

/// A usage index over a chain stub holding one CreditUsed log of `pledge`
/// (10 MANA at block 1_500), for `wallet`.
pub(super) async fn one_used_credit_index(
    pool: &PgPool,
    wallet: &str,
    pledge: &str,
) -> super::usage::UsageIndex {
    used_credit_index(pool, wallet, pledge, 10u128.pow(19)).await
}

/// [`one_used_credit_index`] with `used` wei consumed.
pub(super) async fn used_credit_index(
    pool: &PgPool,
    wallet: &str,
    pledge: &str,
    used: u128,
) -> super::usage::UsageIndex {
    used_credits_index(pool, wallet, &[pledge], used).await
}

/// [`used_credit_index`] of several pledges, used one after the other.
async fn used_credits_index(
    pool: &PgPool,
    wallet: &str,
    pledges: &[&str],
    used: u128,
) -> super::usage::UsageIndex {
    let chain_id: i64 = 137;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let chain: SharedChain = Arc::new(std::sync::Mutex::new(ChainStub {
        chain_id,
        head: 2_000,
        finalized: 1_990,
        limit: 1_000,
        t_base: chrono::Utc::now().timestamp() - 20_000,
        logs: (0..)
            .zip(pledges)
            .map(|(log, pledge)| {
                credit_used_log(&contract, 1_500, log, wallet, pledge, 10u128.pow(19), used)
            })
            .collect(),
        behind: None,
        get_logs: 0,
        last_filter: None,
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rpc = format!("http://{}", listener.local_addr().unwrap());
    let stub = axum::Router::new()
        .route("/", axum::routing::post(chain_rpc))
        .with_state(chain);
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    super::usage::UsageIndex::new(
        Credits::new(pool.clone()).with_usage_index(chain_id),
        Outbound::for_tests(),
        usage_settings(&rpc, chain_id, &contract, 50),
    )
}

async fn credit_used_spends(pool: &PgPool, pledge: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM credits.ledger WHERE kind = 'spend' AND tx_ref = $1")
        .bind(format!("credit-used:{pledge}"))
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A used credit's own pledge does not count against its debit: a 60-credit
/// pledge on a 100-credit wallet settles in one pass and leaves 40, and a
/// second pass moves nothing.
#[tokio::test]
async fn a_used_credit_above_half_the_balance_debits_once_in_one_pass() {
    let Some(db) = OwnDatabase::create("usage_own_pledge").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "100").await;
    let pledge = salt();
    let later = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &pledge, &wallet.address, 600, "authorized", later).await;
    let index = one_used_credit_index(&pool, &wallet.address, &pledge).await;

    let out = index.run_pass(None, true).await.unwrap();
    assert!(
        out.published && out.consumed == 1 && out.failed == 0,
        "{out:?}"
    );
    assert_eq!(auth_status(&pool, &pledge).await, "consumed");
    assert!(balance_is(&pool, &wallet.address, "40").await);
    assert_eq!(credit_used_spends(&pool, &pledge).await, 1);

    let again = index.run_pass(None, true).await.unwrap();
    assert!(
        again.published && again.consumed == 0 && again.failed == 0,
        "{again:?}"
    );
    assert_eq!(auth_status(&pool, &pledge).await, "consumed");
    assert!(
        balance_is(&pool, &wallet.address, "40").await,
        "the second pass debits nothing"
    );
    assert_eq!(credit_used_spends(&pool, &pledge).await, 1);
    db.drop().await;
}

/// A node that has not reached the end of the range leaves a use out of its
/// answer, and the pass publishes past it. The next pass reads the last blocks
/// again: the credit is debited once, and the cursor never goes back.
#[tokio::test]
async fn a_use_left_out_by_a_node_that_is_behind_is_debited_by_the_next_pass() {
    let Some(db) = OwnDatabase::create("usage_behind").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "100").await;
    let pledge = salt();
    let later = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &pledge, &wallet.address, 600, "authorized", later).await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let mana = 10u128.pow(19);
    let (index, chain) = stub_index(
        &pool,
        137,
        &contract,
        vec![credit_used_log(
            &contract,
            1_950,
            0,
            &wallet.address,
            &pledge,
            mana,
            mana,
        )],
    )
    .await;
    chain.lock().unwrap().behind = Some(1_949);
    let first = index.run_pass(None, true).await.unwrap();
    assert!(first.published && first.usages_written == 0, "{first:?}");
    assert_eq!(first.indexed_to, 1_990);
    assert_eq!(auth_status(&pool, &pledge).await, "authorized");

    {
        let mut chain = chain.lock().unwrap();
        chain.behind = None;
        chain.finalized = 2_000;
    }
    let second = index.run_pass(None, true).await.unwrap();
    assert!(second.published, "{second:?}");
    assert_eq!(
        (second.usages_written, second.consumed, second.indexed_to),
        (1, 1, 2_000)
    );
    assert_eq!(auth_status(&pool, &pledge).await, "consumed");
    assert!(balance_is(&pool, &wallet.address, "40").await);

    // The head has not moved: the blocks are read again and nothing changes.
    let asked = chain.lock().unwrap().get_logs;
    let third = index.run_pass(None, true).await.unwrap();
    assert!(third.published, "{third:?}");
    assert_eq!(
        (third.usages_written, third.consumed, third.indexed_to),
        (0, 0, 2_000)
    );
    assert_eq!(chain.lock().unwrap().get_logs, asked + 1);
    assert_eq!(credit_used_spends(&pool, &pledge).await, 1);
    db.drop().await;
}

/// 20.4 MANA: the purchase's share of [`pledge_with_headroom`]'s credit.
const BUFFERED_SHARE: &str = "20400000000000000000";
/// 30.6 MANA: what that credit is signed for.
const SIGNED_WITH_HEADROOM: &str = "30600000000000000000";

/// A 6.00 USD pledge at 0.30 USD/MANA signed with the 2% buffer and 150%
/// headroom: 20 MANA of need, 20.4 with the buffer, 30.6 signed. `share` is
/// the purchase's part of that value as its row stores it.
async fn pledge_with_headroom(pool: &PgPool, addr: &str, share: Option<&str>) -> String {
    let pledge = salt();
    let later = super::store::now() + chrono::Duration::minutes(10);
    authorization(pool, &pledge, addr, 600, "authorized", later).await;
    sqlx::query(
        "UPDATE credits.authorizations SET amount_wei = $2::numeric, purchase_wei = $3::numeric, \
         oracle_rate = 300000000000000000, oracle_decimals = 18 WHERE id = $1",
    )
    .bind(&pledge)
    .bind(SIGNED_WITH_HEADROOM)
    .bind(share)
    .execute(pool)
    .await
    .unwrap();
    pledge
}

/// One indexed CreditUsed log of `pledge` at `block`, as the index writes it.
async fn used_at(pool: &PgPool, manager: &str, block: i64, sender: &str, pledge: &str, wei: u128) {
    sqlx::query(
        "INSERT INTO credits.usages (chain_id, block_number, log_index, contract, tx_hash, sender, credit_id, salt, \
             credit_value, credit_expires_at, value_wei) VALUES (137, $1, 0, $2, $3, $4, $5, $5, 1, 0, $6::numeric)",
    )
    .bind(block)
    .bind(manager)
    .bind(format!("0x{block:064x}"))
    .bind(sender)
    .bind(pledge)
    .bind(wei.to_string())
    .execute(pool)
    .await
    .unwrap();
}

/// A credit's settlement rows in log order: kind, debited and unpaid credits.
async fn settled_rows(pool: &PgPool, pledge: &str) -> Vec<(String, String, Option<String>)> {
    sqlx::query_as(
        "SELECT kind, debited_credits::text, unpaid_credits::text FROM credits.usage_settlements \
         WHERE authorization_id = $1 ORDER BY block_number, log_index",
    )
    .bind(pledge)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// The ledger spends of a credit's headroom, beside its purchase's.
async fn headroom_spends(pool: &PgPool, pledge: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT trim_scale(amount)::text FROM credits.ledger WHERE kind = 'spend' AND tx_ref = $1 ORDER BY id",
    )
    .bind(format!("credit-used:{pledge}:headroom"))
    .fetch_all(pool)
    .await
    .unwrap()
}

fn row(kind: &str, debited: &str, unpaid: Option<&str>) -> (String, String, Option<String>) {
    (kind.into(), debited.into(), unpaid.map(Into::into))
}

/// Headroom costs the same in whichever log it is spent: a first use that
/// consumes 30 MANA of a credit whose purchase's share is 20.4 debits the
/// purchase's 60 credits under the purchase's key, as ever, and the 9.6 MANA
/// above the share (2.88 USD: 29 credits) as a spend of its own. A first use
/// inside the share debits the charge alone, and so does every first use of a
/// credit signed without headroom (its share is its whole value) or whose row
/// stores no share.
#[tokio::test]
async fn a_first_use_into_the_headroom_debits_it_beside_the_purchase() {
    let mana = 10u128.pow(18);
    // The share the row stores, the MANA the first use consumed, and what it
    // debits of the wallet's 100 credits as headroom.
    let cases = [
        (Some(BUFFERED_SHARE), 30 * mana, Some("29")),
        (Some(BUFFERED_SHARE), 204 * mana / 10, None),
        (Some(SIGNED_WITH_HEADROOM), 30 * mana, None),
        (None, 30 * mana, None),
    ];
    for (share, used, headroom) in cases {
        let Some(db) = OwnDatabase::create("usage_first_use_headroom").await else {
            return;
        };
        let pool = db.pool.clone();
        let wallet = scratch_wallet();
        seed_wallet(&pool, &wallet.address, "0", "100").await;
        let pledge = pledge_with_headroom(&pool, &wallet.address, share).await;
        let index = used_credit_index(&pool, &wallet.address, &pledge, used).await;
        let out = index.run_pass(None, true).await.unwrap();
        assert!(out.consumed == 1 && out.failed == 0, "{out:?}");
        let debit = 60 + headroom.map_or(0, |h| h.parse::<i64>().unwrap());
        assert_eq!(
            settled_rows(&pool, &pledge).await,
            [row("purchase", &debit.to_string(), None)],
            "{share:?} with {used} wei used"
        );
        assert_eq!(credit_used_spends(&pool, &pledge).await, 1);
        assert_eq!(
            headroom_spends(&pool, &pledge).await,
            headroom.map(str::to_string).into_iter().collect::<Vec<_>>(),
            "{share:?} with {used} wei used"
        );
        assert!(balance_is(&pool, &wallet.address, &(100 - debit).to_string()).await);
        db.drop().await;
    }
}

/// The index can find a credit's first use after a later one settled as the
/// purchase. The two cost what they cost in the order of the chain.
#[tokio::test]
async fn a_first_use_found_late_costs_no_more_than_in_order() {
    let Some(db) = OwnDatabase::create("usage_first_use_late").await else {
        return;
    };
    let pool = db.pool.clone();
    let credits = Credits::new(pool.clone());
    let mut block = 0;
    // Tenths of a MANA of the first and the later use, and what is left of
    // 200 credits.
    for (first, later, left) in [(204, 102, "109"), (102, 204, "78"), (250, 56, "109")] {
        for late in [false, true] {
            let wallet = scratch_wallet();
            let manager = scratch_wallet().address;
            seed_wallet(&pool, &wallet.address, "0", "200").await;
            let pledge = pledge_with_headroom(&pool, &wallet.address, Some(BUFFERED_SHARE)).await;
            let mut uses = [(block + 1, first), (block + 2, later)];
            block += 2;
            if late {
                uses.reverse();
            }
            for (at, tenths) in uses {
                let wei = tenths * 10u128.pow(17);
                used_at(&pool, &manager, at, &wallet.address, &pledge, wei).await;
                let diffs = super::settlement::settle(&credits, 137, &manager, -1, 100)
                    .await
                    .unwrap();
                assert!(diffs.iter().all(|d| d.consumed), "{diffs:?}");
            }
            let rows = settled_rows(&pool, &pledge).await;
            assert_eq!(rows.len(), 2, "{rows:?}");
            assert!(
                balance_is(&pool, &wallet.address, left).await,
                "{first} then {later}, late {late}: {rows:?}"
            );
        }
    }
    db.drop().await;
}

/// The purchase's hold covers its charge alone. A wallet holding exactly the
/// 60 credits of the purchase whose first use also consumed 29 credits of
/// headroom still pays the purchase: its 60 are debited, the credit is
/// consumed and settled, and the 29 stay on the row as unpaid, alerted once.
/// A full pass retries them: nothing moves while the wallet cannot cover
/// them, and once it can they are debited exactly once.
#[tokio::test]
async fn a_wallet_that_cannot_cover_the_headroom_still_pays_its_purchase() {
    let Some(db) = OwnDatabase::create("usage_unpaid_headroom").await else {
        return;
    };
    let pool = db.pool.clone();
    let credits = Credits::new(pool.clone());
    let wallet = scratch_wallet();
    let manager = scratch_wallet().address;
    seed_wallet(&pool, &wallet.address, "0", "60").await;
    let pledge = pledge_with_headroom(&pool, &wallet.address, Some(BUFFERED_SHARE)).await;
    used_at(
        &pool,
        &manager,
        1,
        &wallet.address,
        &pledge,
        30 * 10u128.pow(18),
    )
    .await;
    let full_pass = || super::settlement::settle(&credits, 137, &manager, -1, 10);
    let outcome = |diffs: Vec<super::reconcile::CreditUsageDiff>| {
        diffs
            .into_iter()
            .map(|d| (d.kind, d.debited, d.consumed))
            .collect::<Vec<_>>()
    };

    assert_eq!(
        outcome(full_pass().await.unwrap()),
        [("purchase".to_string(), "60".to_string(), true)],
        "the purchase settles, and the pass that left the headroom does not retry it"
    );
    assert_eq!(auth_status(&pool, &pledge).await, "consumed");
    assert_eq!(
        settled_rows(&pool, &pledge).await,
        [row("purchase", "60", Some("29"))]
    );
    assert_eq!(credit_used_spends(&pool, &pledge).await, 1);
    assert!(headroom_spends(&pool, &pledge).await.is_empty());
    assert!(balance_is(&pool, &wallet.address, "0").await);
    let alerts: Vec<(String, sqlx::types::Json<Value>)> =
        sqlx::query_as("SELECT dedupe_key, payload FROM credits.alerts WHERE kind = $1")
            .bind(super::alerts::UNPAID_CONSUMPTION)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert_eq!(alerts[0].0, "137:1:0:headroom");
    assert_eq!(
        (
            &alerts[0].1["debitedCredits"],
            &alerts[0].1["chargedCredits"],
            &alerts[0].1["headroom"]
        ),
        (&json!("29"), &json!("60"), &json!(true))
    );

    // An incremental pass leaves it alone; the full pass retries and reports it unpaid.
    assert!(
        super::settlement::settle(&credits, 137, &manager, 0, 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        outcome(full_pass().await.unwrap()),
        [("headroom".to_string(), "29".to_string(), false)]
    );
    assert_eq!(
        settled_rows(&pool, &pledge).await,
        [row("purchase", "60", Some("29"))]
    );

    // A top-up short of the headroom changes nothing; one that covers it is debited once.
    for (grant, left, rows, paid) in [
        ("28", "28", row("purchase", "60", Some("29")), false),
        ("1", "0", row("purchase", "89", None), true),
    ] {
        sqlx::query(
            "UPDATE credits.wallets SET available = available + $2::numeric WHERE address = $1",
        )
        .bind(&wallet.address)
        .bind(grant)
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(
            outcome(full_pass().await.unwrap()),
            [("headroom".to_string(), "29".to_string(), paid)]
        );
        assert_eq!(settled_rows(&pool, &pledge).await, [rows]);
        assert!(balance_is(&pool, &wallet.address, left).await);
    }
    assert_eq!(headroom_spends(&pool, &pledge).await, ["29"]);
    assert!(
        full_pass().await.unwrap().is_empty(),
        "nothing is left to retry"
    );
    assert_eq!(credit_used_spends(&pool, &pledge).await, 1);
    assert_eq!(headroom_spends(&pool, &pledge).await, ["29"]);
    assert_eq!(
        alerts_count(&pool, super::alerts::UNPAID_CONSUMPTION).await,
        1
    );
    db.drop().await;
}

/// The charge of a first use is paid with the price the credit held, the
/// headroom with no hold at all: a wallet of 100 credits with another open
/// credit holding 40 pays the purchase's 60, and the 29 of headroom stay
/// unpaid while the 40 left are the other credit's. The retry is measured the
/// same way, and debits them once that hold has ended.
#[tokio::test]
async fn headroom_is_not_paid_with_what_another_open_credit_holds() {
    let Some(db) = OwnDatabase::create("usage_headroom_other_pledge").await else {
        return;
    };
    let pool = db.pool.clone();
    let credits = Credits::new(pool.clone());
    let wallet = scratch_wallet();
    let manager = scratch_wallet().address;
    seed_wallet(&pool, &wallet.address, "0", "100").await;
    let pledge = pledge_with_headroom(&pool, &wallet.address, Some(BUFFERED_SHARE)).await;
    let other = salt();
    let later = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &other, &wallet.address, 400, "authorized", later).await;
    used_at(
        &pool,
        &manager,
        1,
        &wallet.address,
        &pledge,
        30 * 10u128.pow(18),
    )
    .await;
    let full_pass = || super::settlement::settle(&credits, 137, &manager, -1, 10);

    let diffs = full_pass().await.unwrap();
    assert!(diffs.len() == 1 && diffs[0].consumed, "{diffs:?}");
    assert_eq!(
        settled_rows(&pool, &pledge).await,
        [row("purchase", "60", Some("29"))]
    );
    assert!(balance_is(&pool, &wallet.address, "40").await);

    let diffs = full_pass().await.unwrap();
    assert!(
        diffs.len() == 1 && diffs[0].kind == "headroom" && !diffs[0].consumed,
        "the retry leaves the other credit's 40 covered: {diffs:?}"
    );
    assert!(headroom_spends(&pool, &pledge).await.is_empty());
    assert!(balance_is(&pool, &wallet.address, "40").await);

    sqlx::query("UPDATE credits.authorizations SET status = 'released' WHERE id = $1")
        .bind(&other)
        .execute(&pool)
        .await
        .unwrap();
    let diffs = full_pass().await.unwrap();
    assert!(diffs.len() == 1 && diffs[0].consumed, "{diffs:?}");
    assert_eq!(
        settled_rows(&pool, &pledge).await,
        [row("purchase", "89", None)]
    );
    assert_eq!(headroom_spends(&pool, &pledge).await, ["29"]);
    assert!(balance_is(&pool, &wallet.address, "11").await);
    db.drop().await;
}

async fn alerts_count(pool: &PgPool, kind: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM credits.alerts WHERE kind = $1")
        .bind(kind)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn top_up(pool: &PgPool, addr: &str, credits: &str) {
    sqlx::query(
        "UPDATE credits.wallets SET available = available + $2::numeric WHERE address = $1",
    )
    .bind(addr)
    .bind(credits)
    .execute(pool)
    .await
    .unwrap();
}

/// A pass over the chain up to `finalized`.
async fn pass_at(
    index: &super::usage::UsageIndex,
    chain: &SharedChain,
    finalized: u64,
) -> super::usage::PassOutcome {
    {
        let mut chain = chain.lock().unwrap();
        (chain.finalized, chain.head) = (finalized, finalized + 10);
    }
    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.published, "{out:?}");
    out
}

/// A debit the wallet cannot cover is tried again by every pass, however far
/// the chain has moved and after a restart, with the later use of the same
/// credit behind it: once the wallet can pay, the next pass debits both, once.
/// Meanwhile the passes publish, settle the other wallets and alert once.
#[tokio::test]
async fn a_refused_debit_is_retried_by_every_pass_until_the_wallet_can_pay() {
    for restart in [false, true] {
        let Some(db) = OwnDatabase::create("usage_owed").await else {
            return;
        };
        let pool = db.pool.clone();
        let (debtor, other) = (scratch_wallet().address, scratch_wallet().address);
        seed_wallet(&pool, &debtor, "0", "10").await;
        seed_wallet(&pool, &other, "0", "60").await;
        let owed = pledge_with_headroom(&pool, &debtor, None).await;
        let paid = pledge_with_headroom(&pool, &other, None).await;
        let contract =
            format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
        let mana = 10u128.pow(18);
        let used = |block, wallet: &str, pledge: &str, spent| {
            credit_used_log(&contract, block, 0, wallet, pledge, 30 * mana, spent * mana)
        };
        // 60 credits for the purchase, then 10 MANA more: 30 credits.
        let logs = vec![
            used(1_500, &debtor, &owed, 20),
            used(1_600, &debtor, &owed, 10),
            used(2_900, &other, &paid, 20),
        ];
        let (mut index, chain) = stub_index(&pool, 137, &contract, logs).await;

        let out = pass_at(&index, &chain, 1_990).await;
        assert_eq!((out.consumed, out.failed, out.deferred), (0, 1, 1));
        let out = pass_at(&index, &chain, 3_000).await;
        assert_eq!(
            (out.consumed, out.failed, out.deferred),
            (1, 1, 1),
            "{restart}"
        );
        assert_eq!(
            alerts_count(&pool, super::alerts::UNPAID_CONSUMPTION).await,
            1
        );
        if restart {
            index = super::usage::UsageIndex::new(
                Credits::new(pool.clone()).with_usage_index(137),
                Outbound::for_tests(),
                index.settings.clone(),
            );
        }

        top_up(&pool, &debtor, "80").await;
        // With writes off the pass debits nothing, and forgets nothing.
        index.run_pass(None, false).await.unwrap();
        assert!(balance_is(&pool, &debtor, "90").await);
        let out = pass_at(&index, &chain, 3_010).await;
        assert_eq!(
            (out.consumed, out.failed, out.deferred),
            (2, 0, 0),
            "{restart}"
        );
        assert!(balance_is(&pool, &debtor, "0").await);
        assert_eq!(
            settled_rows(&pool, &owed).await,
            [row("purchase", "60", None), row("remainder", "30", None)]
        );

        // Nothing is owed: a pass reads the last blocks alone again.
        let old = pledge_with_headroom(&pool, &other, None).await;
        used_at(&pool, &contract, 1_200, &other, &old, mana).await;
        let out = pass_at(&index, &chain, 3_020).await;
        assert_eq!((out.consumed, out.failed, out.deferred), (0, 0, 0));
        assert_eq!(credit_used_spends(&pool, &owed).await, 1);
        db.drop().await;
    }
}

/// The headroom a purchase could not pay is tried again by every pass too.
#[tokio::test]
async fn unpaid_headroom_is_retried_by_every_pass_until_the_wallet_can_pay() {
    let Some(db) = OwnDatabase::create("usage_owed_headroom").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet().address;
    seed_wallet(&pool, &wallet, "0", "60").await;
    let pledge = pledge_with_headroom(&pool, &wallet, Some(BUFFERED_SHARE)).await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let spent = 30 * 10u128.pow(18);
    let log = credit_used_log(&contract, 1_500, 0, &wallet, &pledge, spent, spent);
    let (index, chain) = stub_index(&pool, 137, &contract, vec![log]).await;

    let out = pass_at(&index, &chain, 1_990).await;
    assert_eq!((out.consumed, out.failed), (1, 0));
    assert_eq!(
        settled_rows(&pool, &pledge).await,
        [row("purchase", "60", Some("29"))]
    );
    let out = pass_at(&index, &chain, 3_000).await;
    assert_eq!((out.consumed, out.failed), (0, 1));

    top_up(&pool, &wallet, "29").await;
    let out = pass_at(&index, &chain, 3_010).await;
    assert_eq!((out.consumed, out.failed), (1, 0));
    assert_eq!(
        settled_rows(&pool, &pledge).await,
        [row("purchase", "89", None)]
    );
    assert!(balance_is(&pool, &wallet, "0").await);
    let out = pass_at(&index, &chain, 3_020).await;
    assert_eq!((out.consumed, out.failed), (0, 0));
    assert_eq!(headroom_spends(&pool, &pledge).await, ["29"]);
    assert_eq!(
        alerts_count(&pool, super::alerts::UNPAID_CONSUMPTION).await,
        1
    );
    db.drop().await;
}

/// An index over a wallet of 60 credits that used each of its `pledges`
/// credits of 60 `uses` times, a tenth of a MANA (one credit) a time, one log
/// a block from 1_500 on: its balance covers the first use alone.
async fn many_uses(
    pool: &PgPool,
    pledges: u64,
    uses: u64,
) -> (super::usage::UsageIndex, SharedChain, String) {
    let debtor = scratch_wallet().address;
    seed_wallet(pool, &debtor, "0", "60").await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let mana = 10u128.pow(18);
    let mut logs = Vec::new();
    for _ in 0..pledges {
        let pledge = pledge_with_headroom(pool, &debtor, None).await;
        for _ in 0..uses {
            let block = 1_500 + logs.len() as u64;
            logs.push(credit_used_log(
                &contract,
                block,
                0,
                &debtor,
                &pledge,
                30 * mana,
                mana / 10,
            ));
        }
    }
    let (index, chain) = stub_index(pool, 137, &contract, logs).await;
    (index, chain, debtor)
}

/// The transactions of `pool`'s one connection so far, by its own count, and
/// the `credits` rows they wrote beside the index's cursor, rolled back or not,
/// whose counters this writes out first.
async fn work(pool: &PgPool) -> (i64, i64) {
    sqlx::query("SELECT pg_stat_force_next_flush()")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query_as(
        "SELECT (SELECT split_part(virtualtransaction, '/', 2)::bigint FROM pg_locks WHERE pid = pg_backend_pid() LIMIT 1), \
                (SELECT sum(n_tup_ins + n_tup_upd + n_tup_del)::bigint FROM pg_stat_user_tables \
                 WHERE schemaname = 'credits' AND relname <> 'usage_index_cursor')",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A pass over a wallet that cannot pay costs the same however many debits
/// wait behind the refused one, of the same credit or of others.
#[tokio::test]
async fn the_debits_behind_a_refused_one_cost_no_transaction() {
    let mut costs = Vec::new();
    for (pledges, uses) in [(1, 2), (1, 51), (17, 3)] {
        let Some(db) = OwnDatabase::create("usage_waiting_cost").await else {
            return;
        };
        let pool = db.another_pool(1).await;
        let (index, chain, debtor) = many_uses(&pool, pledges, uses).await;
        let waiting = (pledges * uses - 2) as usize;
        let out = pass_at(&index, &chain, 1_990).await;
        assert_eq!((out.consumed, out.failed, out.deferred), (1, 1, waiting));
        let (before, _) = work(&pool).await;
        let out = pass_at(&index, &chain, 1_991).await;
        assert_eq!((out.consumed, out.failed, out.deferred), (0, 1, waiting));
        costs.push(work(&pool).await.0 - before);

        // Once it can pay, one pass settles them all.
        top_up(&pool, &debtor, "1200").await;
        let out = pass_at(&index, &chain, 1_992).await;
        assert_eq!((out.failed, out.deferred), (0, 0), "{out:?}");
        assert_eq!(out.consumed, waiting + 1);
        pool.close().await;
        db.drop().await;
    }
    assert!(costs.iter().all(|cost| *cost == costs[0]), "{costs:?}");
}

/// Unpaid headroom waits behind the wallet's first refusal too.
#[tokio::test]
async fn the_unpaid_headroom_of_a_short_wallet_costs_one_transaction() {
    let mut costs = Vec::new();
    for pledges in [1u64, 20] {
        let Some(db) = OwnDatabase::create("usage_headroom_cost").await else {
            return;
        };
        let pool = db.another_pool(1).await;
        let wallet = scratch_wallet().address;
        seed_wallet(&pool, &wallet, "0", &(60 * pledges).to_string()).await;
        let contract =
            format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
        let spent = 30 * 10u128.pow(18);
        let mut logs = Vec::new();
        for block in 1_500..1_500 + pledges {
            let pledge = pledge_with_headroom(&pool, &wallet, Some(BUFFERED_SHARE)).await;
            logs.push(credit_used_log(
                &contract, block, 0, &wallet, &pledge, spent, spent,
            ));
        }
        let (index, chain) = stub_index(&pool, 137, &contract, logs).await;
        let out = pass_at(&index, &chain, 1_990).await;
        assert_eq!((out.consumed, out.failed), (pledges as usize, 0));
        let (before, _) = work(&pool).await;
        let out = pass_at(&index, &chain, 1_991).await;
        assert_eq!((out.consumed, out.failed), (0, pledges as usize));
        costs.push(work(&pool).await.0 - before);
        pool.close().await;
        db.drop().await;
    }
    assert_eq!(costs[0], costs[1]);
}

/// A wallet's debits are made in log order: behind one its balance refuses,
/// the use of another credit waits, though its own hold covers it. It is owed
/// and told to the operator meanwhile. Another wallet settles in the same pass.
#[tokio::test]
async fn a_refused_debit_holds_back_its_wallet_and_no_other() {
    let Some(db) = OwnDatabase::create("usage_wallet_order").await else {
        return;
    };
    let pool = db.pool.clone();
    let (debtor, other) = (scratch_wallet().address, scratch_wallet().address);
    seed_wallet(&pool, &debtor, "0", "100").await;
    seed_wallet(&pool, &other, "0", "60").await;
    let first = pledge_with_headroom(&pool, &debtor, None).await;
    let small = salt();
    let expiry = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &small, &debtor, 100, "authorized", expiry).await;
    let paid = pledge_with_headroom(&pool, &other, None).await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let mana = 10u128.pow(18);
    let used = |block, wallet: &str, pledge: &str, spent| {
        credit_used_log(&contract, block, 0, wallet, pledge, 30 * mana, spent * mana)
    };
    // The purchase takes 60 of 100 credits. 15 MANA more cost 45, and 30 are
    // free beside the small credit's 10.
    let logs = vec![
        used(1_500, &debtor, &first, 20),
        used(1_600, &debtor, &first, 15),
        used(1_700, &debtor, &small, 1),
        used(1_800, &other, &paid, 20),
    ];
    let (index, chain) = stub_index(&pool, 137, &contract, logs).await;
    for finalized in [1_990, 3_000] {
        let out = pass_at(&index, &chain, finalized).await;
        let consumed = if finalized == 1_990 { 2 } else { 0 };
        assert_eq!((out.consumed, out.failed, out.deferred), (consumed, 1, 1));
        assert!(settled_rows(&pool, &small).await.is_empty());
        assert!(balance_is(&pool, &debtor, "40").await);
        assert!(balance_is(&pool, &other, "0").await);
        let now = index.credits.spendable(&debtor).await.unwrap();
        assert_eq!((now.held_cents, now.owed_cents), (100, 450));
        let told: Vec<(String, String)> = sqlx::query_as(
            "SELECT payload->>'salt', payload->>'debitedCredits' FROM credits.alerts WHERE kind = $1 ORDER BY id",
        )
        .bind(super::alerts::UNPAID_CONSUMPTION)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            told,
            [
                (first.clone(), "45".to_string()),
                (small.clone(), "10".to_string())
            ]
        );
    }

    top_up(&pool, &debtor, "15").await;
    let out = pass_at(&index, &chain, 3_010).await;
    assert_eq!((out.consumed, out.failed, out.deferred), (2, 0, 0));
    assert!(balance_is(&pool, &debtor, "0").await);
    db.drop().await;
}

/// A wallet of 100 credits with two signed: the first holds 60 of them, the
/// other 10, and each MANA costs 3. `uses` are `(block, of the other, MANA)`.
async fn two_credits(
    pool: &PgPool,
    uses: &[(u64, bool, u128)],
) -> (
    super::usage::UsageIndex,
    SharedChain,
    super::tests::Wallet,
    [String; 2],
) {
    let wallet = scratch_wallet();
    seed_wallet(pool, &wallet.address, "0", "100").await;
    let first = pledge_with_headroom(pool, &wallet.address, None).await;
    let other = salt();
    let expiry = super::store::now() + chrono::Duration::minutes(10);
    authorization(pool, &other, &wallet.address, 100, "authorized", expiry).await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let mana = 10u128.pow(18);
    let logs = uses
        .iter()
        .map(|(block, of_other, spent)| {
            let credit = if *of_other { &other } else { &first };
            credit_used_log(
                &contract,
                *block,
                0,
                &wallet.address,
                credit,
                30 * mana,
                spent * mana,
            )
        })
        .collect();
    let (index, chain) = stub_index(pool, 137, &contract, logs).await;
    (index, chain, wallet, [first, other])
}

/// The credits whose refused or waiting debits the operator was told of.
async fn told_unpaid(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT payload->>'salt' FROM credits.alerts WHERE kind = $1 ORDER BY id")
        .bind(super::alerts::UNPAID_CONSUMPTION)
        .fetch_all(pool)
        .await
        .unwrap()
}

/// A later use that waits is not told as its credit's purchase, also when the
/// purchase settled in the same pass.
#[tokio::test]
async fn a_waiting_later_use_is_not_told_as_a_purchase() {
    let Some(db) = OwnDatabase::create("usage_waiting_alert").await else {
        return;
    };
    let uses = [
        (1_500, true, 1),
        (1_600, false, 20),
        (1_650, false, 15),
        (1_700, true, 1),
    ];
    let (index, chain, _, [first, _]) = two_credits(&db.pool, &uses).await;
    let out = pass_at(&index, &chain, 1_990).await;
    assert_eq!((out.consumed, out.failed, out.deferred), (2, 1, 1));
    assert_eq!(told_unpaid(&db.pool).await, [first]);
    db.drop().await;
}

/// A waiting purchase whose alert could not be written is told by the next
/// pass that can, once.
#[tokio::test]
async fn an_alert_that_was_not_queued_is_queued_by_a_later_pass() {
    let Some(db) = OwnDatabase::create("usage_lost_alert").await else {
        return;
    };
    let uses = [(1_500, false, 20), (1_600, false, 15), (1_700, true, 1)];
    let (index, chain, _, [first, other]) = two_credits(&db.pool, &uses).await;
    sqlx::query(
        "ALTER TABLE credits.alerts ADD CONSTRAINT lost CHECK (dedupe_key <> '137:1700:0')",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let out = pass_at(&index, &chain, 1_990).await;
    assert_eq!((out.consumed, out.failed, out.deferred), (1, 1, 1));
    assert_eq!(told_unpaid(&db.pool).await, std::slice::from_ref(&first));
    sqlx::query("ALTER TABLE credits.alerts DROP CONSTRAINT lost")
        .execute(&db.pool)
        .await
        .unwrap();
    for finalized in [1_991, 1_992] {
        let out = pass_at(&index, &chain, finalized).await;
        assert_eq!((out.consumed, out.failed, out.deferred), (0, 1, 1));
        assert_eq!(told_unpaid(&db.pool).await, [first.clone(), other.clone()]);
    }
    db.drop().await;
}

/// A debit without a hold leaves the wallet's holds covered, so what the
/// wallet is told to add counts an unused one. Adding that much is enough.
#[tokio::test]
async fn what_is_owed_counts_the_hold_its_debit_cannot_use() {
    let Some(db) = OwnDatabase::create("usage_owed_beside_hold").await else {
        return;
    };
    // 40 credits are left, 10 of them on hold, and the later use costs 33.
    let uses = [(1_500, false, 20), (1_600, false, 11)];
    let (index, chain, wallet, _) = two_credits(&db.pool, &uses).await;
    let mut settings = Settings::parse(RawSettings::default()).unwrap();
    settings.usage = index.settings.clone();
    let app = app(Arc::new(State::with_sources(
        db.pool.clone(),
        Outbound::for_tests(),
        settings,
        Arc::new(super::tests::FakeMarket::default()),
        None,
    )));
    let path = format!("/credits/users/{}/credits", wallet.address);
    let shown = async || {
        let (_, body) = call(&app, &wallet, "get", &path, &[], None).await;
        let usd = &body["usd"];
        [
            &usd["balanceCents"],
            &usd["held"]["credits"],
            &usd["owedCredits"],
        ]
        .map(Value::clone)
    };
    let out = pass_at(&index, &chain, 1_990).await;
    assert_eq!((out.consumed, out.failed), (1, 1));
    assert_eq!(shown().await, [json!(0), json!(10), json!(3)]);

    top_up(&db.pool, &wallet.address, "3").await;
    let out = pass_at(&index, &chain, 1_991).await;
    assert_eq!((out.consumed, out.failed), (1, 0));
    assert_eq!(shown().await, [json!(0), json!(10), json!(null)]);
    db.drop().await;
}

/// A pass reads an unpaid log by its key, not every log since it.
#[tokio::test]
async fn a_debt_does_not_make_a_pass_read_the_settled_log_again() {
    let Some(db) = OwnDatabase::create("usage_debt_reads").await else {
        return;
    };
    let (index, chain, debtor) = many_uses(&db.pool, 1, 3).await;
    let out = pass_at(&index, &chain, 1_990).await;
    assert_eq!((out.consumed, out.failed, out.deferred), (1, 1, 1));
    // A log no pass has settled, between the debt and the last 128 blocks.
    let other = scratch_wallet().address;
    seed_wallet(&db.pool, &other, "0", "60").await;
    let old = pledge_with_headroom(&db.pool, &other, None).await;
    let contract = index.settings.contract.clone().unwrap();
    used_at(&db.pool, &contract, 1_600, &other, &old, 10u128.pow(18)).await;
    let out = pass_at(&index, &chain, 1_991).await;
    assert_eq!((out.consumed, out.failed, out.deferred), (0, 1, 1));
    top_up(&db.pool, &debtor, "2").await;
    let out = pass_at(&index, &chain, 1_992).await;
    assert_eq!((out.consumed, out.failed, out.deferred), (2, 0, 0));
    db.drop().await;
}

/// A retry the balance refuses writes no row and takes no sequence value, for
/// a use and for unpaid headroom.
#[tokio::test]
async fn a_debit_refused_again_writes_nothing() {
    for headroom in [false, true] {
        let Some(db) = OwnDatabase::create("usage_refused_writes").await else {
            return;
        };
        let pool = db.another_pool(1).await;
        let (index, chain) = if headroom {
            let wallet = scratch_wallet().address;
            seed_wallet(&pool, &wallet, "0", "60").await;
            let pledge = pledge_with_headroom(&pool, &wallet, Some(BUFFERED_SHARE)).await;
            let contract =
                format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
            let spent = 30 * 10u128.pow(18);
            let log = credit_used_log(&contract, 1_500, 0, &wallet, &pledge, spent, spent);
            stub_index(&pool, 137, &contract, vec![log]).await
        } else {
            let (index, chain, _) = many_uses(&pool, 2, 2).await;
            (index, chain)
        };
        pass_at(&index, &chain, 1_990).await;
        let alerts = async || -> i64 {
            sqlx::query_scalar(
                "SELECT last_value FROM pg_sequences WHERE schemaname = 'credits' AND sequencename LIKE 'alerts%'",
            )
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        let before = (work(&pool).await.1, alerts().await);
        let out = pass_at(&index, &chain, 1_991).await;
        assert_eq!(
            (work(&pool).await.1, alerts().await),
            before,
            "headroom: {headroom}"
        );
        assert_eq!((out.consumed, out.failed), (0, 1));
        pool.close().await;
        db.drop().await;
    }
}

/// A debit the ledger already has settles its log whatever is left of the
/// balance: it is not refused, and not made twice.
#[tokio::test]
async fn a_debit_already_in_the_ledger_settles_on_an_empty_wallet() {
    let Some(db) = OwnDatabase::create("usage_debit_replayed").await else {
        return;
    };
    let pool = db.pool.clone();
    let (index, chain, debtor) = many_uses(&pool, 1, 1).await;
    assert_eq!(pass_at(&index, &chain, 1_990).await.consumed, 1);
    assert!(balance_is(&pool, &debtor, "0").await);
    sqlx::query("DELETE FROM credits.usage_settlements")
        .execute(&pool)
        .await
        .unwrap();
    let manager = index.settings.contract.as_deref().unwrap();
    let again = super::settlement::settle(&index.credits, 137, manager, -1, 2_000)
        .await
        .unwrap();
    assert!(
        matches!(&again[..], [diff] if diff.consumed && diff.replayed),
        "{again:?}"
    );
    let spends: i64 =
        sqlx::query_scalar("SELECT count(*) FROM credits.ledger WHERE kind = 'spend'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(spends, 1);
    db.drop().await;
}

/// What is owed for the largest uses stays a number: the wallet can spend and
/// pledge nothing.
#[tokio::test]
async fn what_is_owed_for_the_largest_uses_does_not_overflow() {
    let Some(db) = OwnDatabase::create("usage_owed_largest").await else {
        return;
    };
    let pool = db.pool.clone();
    let (index, chain, debtor) = many_uses(&pool, 1, 1).await;
    pass_at(&index, &chain, 1_990).await;
    sqlx::query("UPDATE credits.authorizations SET oracle_rate = 1000000000000000000")
        .execute(&pool)
        .await
        .unwrap();
    let used: String = sqlx::query_scalar("SELECT id FROM credits.authorizations")
        .fetch_one(&pool)
        .await
        .unwrap();
    let expiry = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &salt(), &debtor, 600, "authorized", expiry).await;
    let contract = index.settings.contract.clone().unwrap();
    // At one dollar per MANA, 2^63 - 8 cents each.
    let wei = (i64::MAX - 7) as u128 * 10u128.pow(16);
    for block in [1_950, 1_951] {
        used_at(&pool, &contract, block, &debtor, &used, wei).await;
    }
    let now = index.credits.spendable(&debtor).await.unwrap();
    assert_eq!((now.owed_cents, now.spendable_cents()), (i64::MAX, 0));
    let id = salt();
    let group = super::fixtures::pledge(&id, &debtor, 10, expiry);
    assert_eq!(
        index
            .credits
            .reserve_credit_group(&group, &id, None, None)
            .await
            .unwrap()
            .unwrap_err(),
        super::authorize::ReserveRefusal::Insufficient {
            balance_cents: 0,
            required_cents: 10
        }
    );
    db.drop().await;
}

/// What a process remembers ends with its lease. Another one replays the log
/// meanwhile, finds a use the first had missed and cannot debit it: the first
/// retries it once the lease is back.
#[tokio::test]
async fn a_debt_another_process_found_is_retried_when_the_lease_comes_back() {
    let Some(db) = OwnDatabase::create("usage_owed_lease").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet().address;
    seed_wallet(&pool, &wallet, "0", "10").await;
    let pledge = pledge_with_headroom(&pool, &wallet, None).await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let (first, chain) = stub_index(&pool, 137, &contract, Vec::new()).await;
    let second = super::usage::UsageIndex::new(
        Credits::new(pool.clone()).with_usage_index(137),
        Outbound::for_tests(),
        super::usage::Settings {
            replay_from_block: Some(1_000),
            ..first.settings.clone()
        },
    );
    let namespace = format!("test-{}", uuid::Uuid::new_v4().simple());
    let run = async |index: &super::usage::UsageIndex, finalized: u64| {
        {
            let mut chain = chain.lock().unwrap();
            (chain.finalized, chain.head) = (finalized, finalized + 10);
        }
        let (jobs, ctx) = leased_ctx(&pool, &namespace, super::usage::JOB_NAME).await;
        let out = index.run_pass(Some(&ctx), true).await.unwrap();
        jobs.shutdown(std::time::Duration::from_secs(5)).await;
        assert!(out.published, "{out:?}");
        (out.consumed, out.failed)
    };
    assert_eq!(run(&first, 3_000).await, (0, 0));
    let mana = 10u128.pow(18);
    chain.lock().unwrap().logs = vec![credit_used_log(
        &contract,
        1_500,
        0,
        &wallet,
        &pledge,
        30 * mana,
        20 * mana,
    )];
    assert_eq!(run(&second, 3_010).await, (0, 1));
    top_up(&pool, &wallet, "50").await;
    assert_eq!(run(&first, 3_020).await, (1, 0));
    assert!(balance_is(&pool, &wallet, "0").await);
    db.drop().await;
}

/// A used credit that is not debited yet keeps its hold past its expiry, so
/// the wallet's next credits pay for it before they buy anything else.
#[tokio::test]
async fn a_used_credit_keeps_its_hold_until_it_is_debited() {
    let Some(db) = OwnDatabase::create("usage_owed_hold").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet().address;
    seed_wallet(&pool, &wallet, "0", "10").await;
    // All three expire between the chain times of blocks 1,600 and 1,990.
    let expiry = super::store::now() - chrono::Duration::seconds(16_700);
    let (owed, given_up, unused) = (salt(), salt(), salt());
    authorization(&pool, &owed, &wallet, 600, "authorized", expiry).await;
    authorization(&pool, &given_up, &wallet, 200, "retired", expiry).await;
    authorization(&pool, &unused, &wallet, 100, "authorized", expiry).await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let mana = 10u128.pow(18);
    let logs = [(1_500, &owed), (1_600, &given_up)]
        .map(|(block, pledge)| credit_used_log(&contract, block, 0, &wallet, pledge, mana, mana));
    let (index, chain) = stub_index(&pool, 137, &contract, logs.to_vec()).await;

    let out = pass_at(&index, &chain, 1_990).await;
    assert_eq!((out.consumed, out.failed, out.deferred), (0, 1, 1));
    let credits = Credits::new(pool.clone()).with_usage_index(137);
    super::maintenance::run_once(&credits).await.unwrap();
    assert_eq!(credits.expire_stale_authorizations().await.unwrap(), 0);
    assert_eq!(auth_status(&pool, &unused).await, "expired");
    assert_eq!(auth_status(&pool, &owed).await, "authorized");
    assert_eq!(auth_status(&pool, &given_up).await, "retired");

    assert!(
        credits.held(&wallet).await.unwrap().is_none(),
        "what is owed does not come back"
    );

    // 100 credits: 80 are owed.
    top_up(&pool, &wallet, "90").await;
    let spendable = credits.spendable(&wallet).await.unwrap();
    assert_eq!(
        (spendable.held_cents, spendable.spendable_cents()),
        (800, 200)
    );
    assert!(credits.would_refuse(&wallet, 210).await.unwrap().is_some());
    assert!(credits.would_refuse(&wallet, 200).await.unwrap().is_none());

    let out = pass_at(&index, &chain, 3_000).await;
    assert_eq!((out.consumed, out.failed), (2, 0));
    assert!(balance_is(&pool, &wallet, "20").await);
    let spendable = credits.spendable(&wallet).await.unwrap();
    assert_eq!(
        (spendable.held_cents, spendable.spendable_cents()),
        (0, 200)
    );
    // Neither was released, so neither debit is a late recovery.
    assert_eq!(
        alerts_count(&pool, super::alerts::RECOVERED_CONSUMPTION).await,
        0
    );
    db.drop().await;
}

/// What the next pass debits is not spendable meanwhile: a wallet that then
/// pledges everything it can still pays what it owes. A log of a manager the
/// index does not fold is no debt.
#[tokio::test]
async fn what_a_wallet_owes_is_not_spendable_before_its_debit() {
    let Some(db) = OwnDatabase::create("usage_owed_spendable").await else {
        return;
    };
    let pool = db.pool.clone();
    let (manager, former) = (scratch_wallet().address, scratch_wallet().address);
    let mut settings = Settings::parse(RawSettings::default()).unwrap();
    settings.usage = usage_settings("http://127.0.0.1:9", 137, &manager, 1);
    let state: SharedState = Arc::new(State::with_sources(
        pool.clone(),
        Outbound::for_tests(),
        settings,
        Arc::new(super::tests::FakeMarket::default()),
        None,
    ));
    let credits = state.credits.clone();
    let app = app(state);
    sqlx::query("INSERT INTO credits.usage_index_cursor (chain_id, contract, last_block) VALUES (137, $1, 100)")
        .bind(&manager)
        .execute(&pool)
        .await
        .unwrap();
    // Per case: the wallet's credits, the uses settled with them and those
    // read since (block, tenths of a MANA), whether the hold ended, and the
    // cents owed beyond the 60 credits a live purchase holds.
    type Uses = &'static [(i64, u128)];
    let cases: [(&str, &str, Uses, Uses, bool, i64); 9] = [
        (
            "a purchase its hold covers",
            "60",
            &[],
            &[(1, 204)],
            false,
            0,
        ),
        ("headroom", "60", &[], &[(2, 300)], false, 290),
        ("unpaid headroom", "60", &[(3, 300)], &[], false, 290),
        (
            "a use after its hold ended",
            "0",
            &[],
            &[(4, 300)],
            true,
            890,
        ),
        ("a remainder", "60", &[(5, 204)], &[(6, 102)], false, 310),
        ("both uses", "60", &[], &[(7, 204), (8, 102)], false, 310),
        (
            "a first use found late",
            "60",
            &[(10, 204)],
            &[(9, 102)],
            false,
            620,
        ),
        (
            "two first uses found late",
            "60",
            &[(14, 204)],
            &[(12, 102), (13, 102)],
            false,
            930,
        ),
        ("a use of another manager", "60", &[], &[], false, 0),
    ];
    for (name, funds, settled, read, ended, owed) in cases {
        let signer = scratch_wallet();
        let wallet = signer.address.clone();
        seed_wallet(&pool, &wallet, "0", funds).await;
        let pledge = pledge_with_headroom(&pool, &wallet, Some(BUFFERED_SHARE)).await;
        if ended {
            sqlx::query("UPDATE credits.authorizations SET status = 'released' WHERE id = $1")
                .bind(&pledge)
                .execute(&pool)
                .await
                .unwrap();
        }
        let settle = || super::settlement::settle(&credits, 137, &manager, -1, 100);
        for uses in [settled, read] {
            settle().await.unwrap();
            for (block, tenths) in uses {
                let wei = tenths * 10u128.pow(17);
                used_at(&pool, &manager, *block, &wallet, &pledge, wei).await;
            }
        }
        if settled.is_empty() && read.is_empty() {
            used_at(&pool, &former, 11, &wallet, &pledge, 10u128.pow(18)).await;
        }

        // The purchase takes all the wallet has: what is owed beyond it is
        // what the wallet lacks.
        let path = format!("/credits/users/{wallet}/credits");
        let (_, body) = call(&app, &signer, "get", &path, &[], None).await;
        let lacks = if owed > 0 {
            json!(owed / 10)
        } else {
            json!(null)
        };
        assert_eq!(body["usd"]["owedCredits"], lacks, "{name}: {body}");
        assert_eq!(body["usd"]["held"], json!(null), "{name}: {body}");

        top_up(&pool, &wallet, "200").await;
        let now = credits.spendable(&wallet).await.unwrap();
        assert_eq!(now.owed_cents, owed, "{name}: {now:?}");
        let all = now.balance_cents - now.held_cents - owed;
        assert_eq!(now.spendable_cents(), all, "{name}: {now:?}");
        let (_, body) = call(&app, &signer, "get", &path, &[], None).await;
        assert_eq!(body["usd"]["balanceCents"], all, "{name}: {body}");
        assert_eq!(body["usd"]["owedCredits"], json!(null), "{name}: {body}");
        assert!(credits.would_refuse(&wallet, all).await.unwrap().is_none());
        assert!(
            credits
                .would_refuse(&wallet, all + 1)
                .await
                .unwrap()
                .is_some()
        );
        let reserve = async |cents: i64| {
            let id = salt();
            let expiry = super::store::now() + chrono::Duration::minutes(10);
            let group = super::fixtures::pledge(&id, &wallet, cents, expiry);
            credits
                .reserve_credit_group(&group, &id, None, None)
                .await
                .unwrap()
        };
        assert_eq!(
            reserve(all + 1).await.unwrap_err(),
            super::authorize::ReserveRefusal::Insufficient {
                balance_cents: all,
                required_cents: all + 1
            },
            "{name}"
        );
        assert!(reserve(all).await.is_ok(), "{name}");

        let debits = settle().await.unwrap();
        assert!(debits.iter().all(|d| d.consumed), "{name}: {debits:?}");
        let after = credits.spendable(&wallet).await.unwrap();
        assert_eq!(
            (after.owed_cents, after.balance_cents - after.held_cents),
            (0, 0),
            "{name}: {after:?}"
        );
    }
    db.drop().await;
}

/// Headroom is charged once, in the log that spends it: a first use of 30
/// MANA pays the purchase's 60 credits and 29 for the 9.6 MANA above its
/// share, and a second log spending the last 0.6 MANA pays for those alone
/// (0.18 USD: 2 credits). The 31 credits of headroom are what 10.2 MANA cost
/// in one log.
#[tokio::test]
async fn headroom_a_first_use_paid_is_not_charged_again_by_a_later_log() {
    let Some(db) = OwnDatabase::create("usage_headroom_then_remainder").await else {
        return;
    };
    let pool = db.pool.clone();
    let credits = Credits::new(pool.clone());
    let wallet = scratch_wallet();
    let manager = scratch_wallet().address;
    seed_wallet(&pool, &wallet.address, "0", "200").await;
    let pledge = pledge_with_headroom(&pool, &wallet.address, Some(BUFFERED_SHARE)).await;
    let mana = 10u128.pow(18);
    used_at(&pool, &manager, 1, &wallet.address, &pledge, 30 * mana).await;
    used_at(&pool, &manager, 2, &wallet.address, &pledge, 6 * mana / 10).await;

    let diffs = super::settlement::settle(&credits, 137, &manager, -1, 10)
        .await
        .unwrap();
    assert!(diffs.iter().all(|d| d.consumed), "{diffs:?}");
    assert_eq!(
        settled_rows(&pool, &pledge).await,
        [row("purchase", "89", None), row("remainder", "2", None)]
    );
    assert_eq!(
        super::settlement::remainder_credits(
            &(102 * mana / 10).to_string(),
            Some("300000000000000000"),
            Some(18)
        ),
        Some(31)
    );
    assert!(balance_is(&pool, &wallet.address, "109").await);
    let spends: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM credits.ledger WHERE kind = 'spend' AND tx_ref LIKE $1",
    )
    .bind(format!("credit-used:{pledge}%"))
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(spends, 3, "the purchase, its headroom and the remainder");
    assert!(
        super::settlement::settle(&credits, 137, &manager, -1, 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(balance_is(&pool, &wallet.address, "109").await);
    db.drop().await;
}

/// The context of a process that took the lease `name` of `namespace`. It
/// keeps it until the jobs are shut down.
async fn leased_ctx(
    pool: &PgPool,
    namespace: &str,
    name: &'static str,
) -> (crate::jobs::Jobs, crate::jobs::JobContext) {
    let jobs = crate::jobs::Jobs::with_leases(
        pool.clone(),
        crate::jobs::LeaseSettings {
            namespace: namespace.to_string(),
            ..Default::default()
        },
    );
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    jobs.spawn_leased(name, move |ctx: crate::jobs::JobContext| {
        let tx = tx.clone();
        async move {
            let _ = tx.send(ctx.clone());
            ctx.cancel.cancelled().await;
            Ok(())
        }
    });
    let ctx = rx.recv().await.expect("the leased body ran");
    (jobs, ctx)
}

/// A job context under a lease another process has since claimed: what a
/// pass still running after its lease moved holds.
pub(super) async fn superseded_ctx(
    pool: &PgPool,
    name: &'static str,
) -> (crate::jobs::Jobs, crate::jobs::JobContext) {
    let namespace = format!("test-{}", uuid::Uuid::new_v4().simple());
    let (jobs, ctx) = leased_ctx(pool, &namespace, name).await;
    let claimed = sqlx::query(
        "UPDATE ops.job_lease_fence SET generation = generation + 1 WHERE namespace = $1 AND name = $2",
    )
    .bind(&namespace)
    .bind(name)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(claimed.rows_affected(), 1);
    (jobs, ctx)
}

/// A pass still running after another process took its lease commits no
/// window, settles no usage and publishes no fold, and a window read on top
/// of a block the cursor left is refused.
#[tokio::test]
async fn a_stale_usage_pass_commits_no_window() {
    let Some(db) = OwnDatabase::create("usage_stale").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "100").await;
    let pledge = salt();
    let later = super::store::now() + chrono::Duration::minutes(10);
    authorization(&pool, &pledge, &wallet.address, 600, "authorized", later).await;
    let index = one_used_credit_index(&pool, &wallet.address, &pledge).await;
    let cursor = async || -> Option<(String, i64)> {
        sqlx::query_as(
            "SELECT contract, last_block FROM credits.usage_index_cursor WHERE chain_id = 137",
        )
        .fetch_optional(&pool)
        .await
        .unwrap()
    };

    let (jobs, stale) = superseded_ctx(&pool, "credits-usage-index").await;
    let refused = format!(
        "{:#}",
        index.run_pass(Some(&stale), true).await.unwrap_err()
    );
    assert!(refused.contains("was taken again"), "{refused}");
    let (contract, standing) = cursor().await.expect("the pass created its cursor");
    assert!(standing < 1_500, "no window was committed: {standing}");
    assert_eq!(auth_status(&pool, &pledge).await, "authorized");
    assert_eq!(credit_used_spends(&pool, &pledge).await, 0);

    // A window read on top of another block than the cursor's.
    let mut conn = pool.acquire().await.unwrap();
    assert!(matches!(
        super::usage::set_cursor(&mut conn, 137, &contract, standing + 7, standing + 9).await,
        Err(sqlx::Error::RowNotFound)
    ));
    drop(conn);
    assert_eq!(cursor().await, Some((contract, standing)));

    // The log is indexed but not settled (the operator plane's writes held):
    // the cursor stands at the target with an unsettled usage behind it.
    let out = index.run_pass(None, false).await.unwrap();
    assert!(!out.published && out.consumed == 0, "{out:?}");
    let (_, caught_up) = cursor().await.unwrap();
    assert!(
        caught_up >= 1_500,
        "the log's block is indexed: {caught_up}"
    );

    // A stale pass with nothing to index goes straight to the fold: it
    // settles nothing and publishes nothing.
    let refused = format!(
        "{:#}",
        index.run_pass(Some(&stale), true).await.unwrap_err()
    );
    assert!(refused.contains("was taken again"), "{refused}");
    assert_eq!(auth_status(&pool, &pledge).await, "authorized");
    assert_eq!(credit_used_spends(&pool, &pledge).await, 0);
    assert!(balance_is(&pool, &wallet.address, "100").await);
    let folded: Option<i64> = sqlx::query_scalar(
        "SELECT folded_block FROM credits.usage_index_cursor WHERE chain_id = 137",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(folded, None, "nothing was published");

    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.published && out.consumed == 1, "{out:?}");
    assert_eq!(auth_status(&pool, &pledge).await, "consumed");

    // With every log settled, the stale pass still publishes nothing.
    let refused = format!(
        "{:#}",
        index.run_pass(Some(&stale), true).await.unwrap_err()
    );
    assert!(refused.contains("was taken again"), "{refused}");
    jobs.shutdown(std::time::Duration::from_secs(5)).await;
    db.drop().await;
}

/// Another live pledge counts against the debit of a credit whose hold had
/// ended: with 50 credits held by a second pledge, its 60 credits are refused
/// on a 100-credit wallet, and its authorization stays as it was. A credit
/// that still held its 60 is debited, and the other keeps its hold.
#[tokio::test]
async fn another_pledge_holds_back_only_a_debit_without_a_hold_of_its_own() {
    for (status, debited) in [("expired", false), ("authorized", true), ("retired", true)] {
        let Some(db) = OwnDatabase::create("usage_other_pledge").await else {
            return;
        };
        let pool = db.pool.clone();
        let wallet = scratch_wallet();
        seed_wallet(&pool, &wallet.address, "0", "100").await;
        let (pledge, other) = (salt(), salt());
        let later = super::store::now() + chrono::Duration::minutes(10);
        authorization(&pool, &pledge, &wallet.address, 600, status, later).await;
        authorization(&pool, &other, &wallet.address, 500, "authorized", later).await;
        let index = one_used_credit_index(&pool, &wallet.address, &pledge).await;

        let out = index.run_pass(None, true).await.unwrap();
        assert!(
            out.published && (out.consumed, out.failed) == if debited { (1, 0) } else { (0, 1) },
            "{status}: {out:?}"
        );
        assert_eq!(
            auth_status(&pool, &pledge).await,
            if debited { "consumed" } else { status },
            "a refused debit rolls the early flip back"
        );
        assert_eq!(auth_status(&pool, &other).await, "authorized");
        let left = if debited { "40" } else { "100" };
        assert!(balance_is(&pool, &wallet.address, left).await, "{status}");
        assert_eq!(
            credit_used_spends(&pool, &pledge).await,
            i64::from(debited),
            "{status}"
        );
        let settlements: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM credits.usage_settlements WHERE authorization_id = $1",
        )
        .bind(&pledge)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(settlements, i64::from(debited), "{status}");
        db.drop().await;
    }
}

/// Two used credits of 25 on a wallet with 40: the first is
/// debited, the second is unpaid, a later full pass moves nothing more, and
/// the 25 still held refuse a new credit of 1 on the 15 left.
#[tokio::test]
async fn used_credits_are_debited_as_far_as_the_balance_goes() {
    let Some(db) = OwnDatabase::create("usage_as_far_as").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "40").await;
    let (first, second) = (salt(), salt());
    let later = super::store::now() + chrono::Duration::minutes(10);
    for pledge in [&first, &second] {
        authorization(&pool, pledge, &wallet.address, 250, "authorized", later).await;
    }
    let index =
        used_credits_index(&pool, &wallet.address, &[&first, &second], 10u128.pow(19)).await;
    let out = index.run_pass(None, true).await.unwrap();
    assert_eq!((out.consumed, out.failed), (1, 1), "{out:?}");
    let manager = index.settings.contract.as_deref().unwrap();
    let again = super::usage::fold(&index.credits, 137, manager, -1, 2_000)
        .await
        .unwrap();
    let unpaid: Vec<&String> = again
        .iter()
        .filter(|d| !d.consumed)
        .map(|d| &d.credit_id)
        .collect();
    assert_eq!(unpaid, [&second]);
    assert!(balance_is(&pool, &wallet.address, "15").await);
    assert_eq!(auth_status(&pool, &first).await, "consumed");
    assert_eq!(auth_status(&pool, &second).await, "authorized");
    assert_eq!(credit_used_spends(&pool, &first).await, 1);
    assert_eq!(credit_used_spends(&pool, &second).await, 0);
    let (new, key) = (salt(), salt());
    let refused = Credits::new(pool.clone())
        .reserve_authorization(
            &super::fixtures::pledge(&new, &wallet.address, 10, later),
            &key,
        )
        .await
        .expect_err("the hold is above the balance");
    assert_eq!(refused.status(), StatusCode::PAYMENT_REQUIRED);
    db.drop().await;
}

/// `serve` runs the CreditUsed index through `State::spawn_jobs`, beside the other credits
/// writers; `catalyst index` builds no credits state.
#[tokio::test]
async fn the_credits_jobs_carry_the_usage_index_when_it_is_configured() {
    let Some(db) = OwnDatabase::create("usage_jobs").await else {
        return;
    };
    let names = |enabled: bool| {
        let pool = db.pool.clone();
        async move {
            let mut settings = Settings::parse(RawSettings::default()).unwrap();
            settings.usage = super::usage::Settings {
                enabled,
                ..usage_settings(
                    "http://127.0.0.1:9",
                    137,
                    "0x00000000000000000000000000000000000000aa",
                    1,
                )
            };
            let state: SharedState = Arc::new(State::with_sources(
                pool,
                Outbound::for_tests(),
                settings,
                Arc::new(super::tests::FakeMarket::default()),
                None,
            ));
            let jobs = crate::jobs::Jobs::new();
            state.spawn_jobs(&jobs).await;
            let names: Vec<String> = jobs.report().into_iter().map(|j| j.name).collect();
            jobs.shutdown(std::time::Duration::from_secs(5)).await;
            names
        }
    };
    let on = names(true).await;
    assert!(on.iter().any(|n| n == super::usage::JOB_NAME), "{on:?}");
    let off = names(false).await;
    assert!(!off.iter().any(|n| n == super::usage::JOB_NAME), "{off:?}");
    db.drop().await;
}

/// An index over a stub chain holding `logs` of `contract`, and the stub.
async fn stub_index(
    pool: &PgPool,
    chain_id: i64,
    contract: &str,
    logs: Vec<Value>,
) -> (super::usage::UsageIndex, SharedChain) {
    let chain: SharedChain = Arc::new(std::sync::Mutex::new(ChainStub {
        chain_id,
        head: 2_000,
        finalized: 1_990,
        limit: 1_000,
        t_base: chrono::Utc::now().timestamp() - 20_000,
        logs,
        behind: None,
        get_logs: 0,
        last_filter: None,
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rpc = format!("http://{}", listener.local_addr().unwrap());
    let stub = axum::Router::new()
        .route("/", axum::routing::post(chain_rpc))
        .with_state(chain.clone());
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let index = super::usage::UsageIndex::new(
        Credits::new(pool.clone()).with_usage_index(chain_id),
        Outbound::for_tests(),
        usage_settings(&rpc, chain_id, contract, 50),
    );
    (index, chain)
}

/// `log` in transaction `tx`.
fn in_tx(mut log: Value, tx: &str) -> Value {
    log["transactionHash"] = json!(tx);
    log
}

/// The NAME executor's `Executed` of a route carrying `swap` and `fee`, as
/// the executor emits it.
fn executed_log(executor: &str, block: u64, index: u64, tx: &str, swap: &[u8], fee: u128) -> Value {
    use alloy_sol_types::SolValue;
    let call = super::name_route::route::ExecutorCall {
        target: super::name_route::route::POLYGON_TO_ETHEREUM.periphery,
        data: swap.to_vec().into(),
        extra: alloy_primitives::U256::from(fee).abi_encode().into(),
    };
    json!({
        "address": executor,
        "topics": [super::usage::EXECUTED_TOPIC],
        "data": format!("0x{}", alloy_primitives::hex::encode(call.abi_encode())),
        "blockNumber": format!("0x{block:x}"),
        "logIndex": format!("0x{index:x}"),
        "transactionHash": tx,
        "blockTimestamp": null,
        "removed": false
    })
}

/// The manager's `CreditsUsed` closing a `useCredits` of `sender`.
fn credits_used_log(contract: &str, block: u64, index: u64, tx: &str, sender: &str) -> Value {
    json!({
        "address": contract,
        "topics": [super::usage::CREDITS_USED_TOPIC, format!("0x{:0>64}", sender.trim_start_matches("0x"))],
        "data": format!("0x{}{}", word(10u128.pow(20)), word(10u128.pow(20))),
        "blockNumber": format!("0x{block:x}"),
        "logIndex": format!("0x{index:x}"),
        "transactionHash": tx,
        "blockTimestamp": null,
        "removed": false
    })
}

/// A credit spent through a NAME route issued for another authorization (or
/// by a route this node never issued) settles as `name_route_other_credit`:
/// debited and consumed as its purchase, with the route's NAME when known,
/// an alert, and no feed line or purchase event. The route's own credit, and
/// an honest purchase in a second `useCredits` of the same transaction,
/// settle as purchases. Each reader of the settlements treats the kind as
/// written, and a second pass moves nothing. Settlement reads only the
/// executions, stamped with their routes when indexed: the routes' rows are
/// purged between the index and the fold.
#[tokio::test]
async fn a_credit_spent_through_a_name_route_not_issued_for_it_is_flagged_not_bought() {
    let Some(db) = OwnDatabase::create("usage_name_route").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "3000").await;
    let later = super::store::now() + chrono::Duration::minutes(10);
    let (route_credit, other, honest, foreign) = (salt(), salt(), salt(), salt());
    for (id, cents) in [
        (&route_credit, 1_000),
        (&other, 500),
        (&honest, 300),
        (&foreign, 200),
    ] {
        authorization(&pool, id, &wallet.address, cents, "authorized", later).await;
        sqlx::query(
            "INSERT INTO credits.authorization_lines (authorization_id, position, quoted_cents, charged_cents, sale_kind, asset_kind, asset_chain_id, asset_contract, contract_address, item_id) \
             VALUES ($1, 0, $2, $2, 'primary_mint', 'wearable', 137, '0x00000000000000000000000000000000000000c1', '0x00000000000000000000000000000000000000c1', '7')",
        )
        .bind(id)
        .bind(cents)
        .execute(&pool)
        .await
        .unwrap();
    }
    let chain_id = 137i64;
    // The manager the registry pairs with the (test) executor.
    let contract = format!("{:#x}", crate::policy_entry::DCL_ONE_POLYGON_MANAGER);
    let executor = format!("{:#x}", super::name_route::TEST_EXECUTOR);
    let (swap, fee) = (vec![7u8; 100], 12_505_475_327_361_825_191u128);
    let data = super::name_route::route::execute_data(
        super::name_route::route::POLYGON_TO_ETHEREUM.periphery,
        &swap,
        alloy_primitives::U256::from(fee),
    );
    let data_hash = format!("{:#x}", super::name_route::route::data_hash(&data));
    sqlx::query(
        "INSERT INTO credits.name_routes (call_hash, sender, chain_id, manager, name, quote_id, expires_at, authorization_id, data_hash) \
         VALUES ($1, $2, 137, $3, 'routename', 'q-1', $4, $5, $6)",
    )
    .bind(format!("0x{}", "ab".repeat(32)))
    .bind(&wallet.address)
    .bind(&contract)
    .bind(later)
    .bind(&route_credit)
    .bind(&data_hash)
    .execute(&pool)
    .await
    .unwrap();
    let tx = |n: u64| format!("0x{n:064x}");
    let used = |block: u64, index: u64, credit: &str, t: u64| {
        in_tx(
            credit_used_log(
                &contract,
                block,
                index,
                &wallet.address,
                credit,
                10u128.pow(20),
                10u128.pow(19),
            ),
            &tx(t),
        )
    };
    let logs = vec![
        // One transaction, two useCredits: the route paid with another
        // credit, then an honest purchase.
        executed_log(&executor, 1_500, 0, &tx(1), &swap, fee),
        used(1_500, 1, &other, 1),
        credits_used_log(&contract, 1_500, 2, &tx(1), &wallet.address),
        used(1_500, 3, &honest, 1),
        credits_used_log(&contract, 1_500, 4, &tx(1), &wallet.address),
        // The route paid with the credit it was issued for.
        executed_log(&executor, 1_501, 0, &tx(2), &swap, fee),
        used(1_501, 1, &route_credit, 2),
        credits_used_log(&contract, 1_501, 2, &tx(2), &wallet.address),
        // A route this node never issued.
        executed_log(&executor, 1_502, 0, &tx(3), &[8u8; 100], fee),
        used(1_502, 1, &foreign, 3),
        credits_used_log(&contract, 1_502, 2, &tx(3), &wallet.address),
    ];
    let (index, chain) = stub_index(&pool, chain_id, &contract, logs).await;
    let mut captured = super::events::capture::events();
    assert!(index.credits.attach_revenue_events(captured.events.clone()));

    // Indexed, not folded yet.
    let out = index.run_pass(None, false).await.unwrap();
    assert!(!out.published && out.consumed == 0, "{out:?}");
    let (addresses, topics) = chain.lock().unwrap().last_filter.clone().unwrap();
    assert_eq!(addresses, json!([contract, executor]));
    assert_eq!(
        topics,
        json!([[
            super::usage::CREDIT_USED_TOPIC,
            super::usage::CREDITS_USED_TOPIC,
            super::usage::EXECUTED_TOPIC
        ]])
    );
    let stamps: Vec<(Vec<String>, Option<String>)> = sqlx::query_as(
        "SELECT route_authorizations, route_name FROM credits.name_route_executions ORDER BY block_number",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        stamps,
        [
            (vec![route_credit.clone()], Some("routename".to_string())),
            (vec![route_credit.clone()], Some("routename".to_string())),
            (vec![], None),
        ],
        "each execution carries the routes issued for its call, and none for a call this node never signed"
    );
    // The tick purges a route a day past its expiry: settlement no longer
    // needs its row.
    sqlx::query("DELETE FROM credits.name_routes")
        .execute(&pool)
        .await
        .unwrap();
    let out = index.run_pass(None, true).await.unwrap();
    assert!(
        out.published && out.consumed == 4 && out.failed == 0,
        "{out:?}"
    );
    let executions: Vec<(i64, i32, String, i32, String, String)> = sqlx::query_as(
        "SELECT block_number, log_index, sender, credits_used_log_index, data_hash, fee_wei::text \
         FROM credits.name_route_executions ORDER BY block_number",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(executions.len(), 3);
    assert_eq!(
        executions[0],
        (
            1_500,
            0,
            wallet.address.clone(),
            2,
            data_hash.clone(),
            fee.to_string()
        ),
        "the execution is closed by its own call's CreditsUsed, not the second call's"
    );
    let settled: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT authorization_id, kind, route_name FROM credits.usage_settlements ORDER BY block_number, log_index",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let flagged = super::settlement::NAME_ROUTE_OTHER_CREDIT.to_string();
    assert_eq!(
        settled,
        vec![
            (
                other.clone(),
                flagged.clone(),
                Some("routename".to_string())
            ),
            (honest.clone(), "purchase".to_string(), None),
            (route_credit.clone(), "purchase".to_string(), None),
            (foreign.clone(), flagged, None),
        ]
    );
    // Every credit is debited as its purchase: 100 + 50 + 30 + 20 credits.
    assert!(balance_is(&pool, &wallet.address, "2800").await);
    for id in [&route_credit, &other, &honest, &foreign] {
        assert_eq!(auth_status(&pool, id).await, "consumed");
    }
    let alerted = |kind: &'static str| {
        let pool = pool.clone();
        async move {
            let mut salts: Vec<String> =
                sqlx::query_scalar("SELECT payload->>'salt' FROM credits.alerts WHERE kind = $1")
                    .bind(kind)
                    .fetch_all(&pool)
                    .await
                    .unwrap();
            salts.sort();
            salts
        }
    };
    let sorted = |mut v: Vec<String>| {
        v.sort();
        v
    };
    assert_eq!(
        alerted(super::alerts::NAME_ROUTE_OTHER_CREDIT).await,
        sorted(vec![other.clone(), foreign.clone()])
    );
    assert_eq!(
        alerted(super::alerts::PURCHASE_SETTLED).await,
        sorted(vec![honest.clone(), route_credit.clone()]),
        "the feed reports only what was bought"
    );
    let mut fired = Vec::new();
    while let Some(event) = captured.next(std::time::Duration::from_millis(300)).await {
        assert_eq!(event["event"], super::events::USD_PURCHASE_SETTLED);
        fired.push(event["body"]["salt"].as_str().unwrap().to_string());
    }
    assert_eq!(
        sorted(fired),
        sorted(vec![honest.clone(), route_credit.clone()])
    );

    // The readers.
    let history = index
        .credits
        .purchases_history(&wallet.address, true, 200, 0)
        .await
        .unwrap();
    let line = |id: &str| {
        history
            .purchases
            .iter()
            .find(|p| p.salt == id)
            .cloned()
            .unwrap()
    };
    let paid_route = line(&other);
    assert_eq!(
        (
            paid_route.registered_name.as_deref(),
            paid_route.trade_id.as_deref(),
            paid_route.contract_address.as_deref(),
            paid_route.item_id.as_deref(),
            paid_route.status
        ),
        (Some("routename"), None, None, None, "SETTLED"),
        "the credit reads as the NAME registration it paid, not as its item"
    );
    assert_eq!(line(&foreign).registered_name, None, "a route of no row's");
    let day = super::store::now().date();
    let figures = super::daily_summary::figures(&index.credits, day, super::store::now())
        .await
        .unwrap();
    assert_eq!(
        (
            &figures["purchases"]["items"],
            &figures["purchases"]["checkouts"],
            &figures["purchases"]["buyers"],
            &figures["purchases"]["credits"]
        ),
        (&json!(2), &json!(2), &json!(1), &json!("200")),
        "a flagged spend is no item, checkout or buyer, but its credits are spent: {figures}"
    );
    let (audit, _) = index
        .credits
        .report_purchase_audit(
            Some(&wallet.address),
            super::purchase_audit::AuditSort::SettledAt,
            false,
            50,
            0,
        )
        .await
        .unwrap();
    let reserved: i64 = audit.iter().map(|t| t.reserved_usd_cents).sum();
    assert_eq!(
        reserved, 2_000,
        "the audit sums every debit, the flagged ones too"
    );
    let snapshot = super::metrics::Snapshot::read(&index.credits)
        .await
        .unwrap();
    assert_eq!(snapshot.usages_unpaid, 0, "a flagged log is settled");
    assert_eq!(
        alerted(super::alerts::CAP_NEAR_LIMIT).await.len(),
        4,
        "the cap alert sums the flagged spend's MANA too"
    );

    let again = index.run_pass(None, true).await.unwrap();
    assert!(again.published && again.consumed == 0, "{again:?}");
    assert!(balance_is(&pool, &wallet.address, "2800").await);
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM credits.usage_settlements")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 4, "a second pass settles nothing again");
    assert_eq!(
        alerted(super::alerts::NAME_ROUTE_OTHER_CREDIT).await.len(),
        2
    );
    db.drop().await;
}

/// One wallet's NAME credits over the stub chain: each is authorized for its
/// NAME with the route this node issued for it.
struct NameCredits {
    db: OwnDatabase,
    wallet: String,
    manager: String,
    fee: u128,
}

impl NameCredits {
    async fn new(name: &str, balance: &str, manager: String) -> Option<Self> {
        let db = OwnDatabase::create(name).await?;
        let wallet = scratch_wallet().address;
        seed_wallet(&db.pool, &wallet, "0", balance).await;
        Some(Self {
            db,
            wallet,
            manager,
            fee: 12_505_475_327_361_825_191,
        })
    }

    /// A 100-credit authorization for the NAME `name`.
    async fn credit(&self, name: &str) -> String {
        self.line(name, "primary_name_registration").await
    }

    async fn line(&self, name: &str, sale_kind: &str) -> String {
        let id = salt();
        let later = super::store::now() + chrono::Duration::minutes(10);
        authorization(&self.db.pool, &id, &self.wallet, 1_000, "authorized", later).await;
        // 0.05 USD a MANA: a remainder of 10 MANA is 5 credits.
        sqlx::query("UPDATE credits.authorizations SET oracle_rate = 5000000, oracle_decimals = 8 WHERE id = $1")
            .bind(&id)
            .execute(&self.db.pool)
            .await
            .unwrap();
        let name_line = sale_kind == "primary_name_registration";
        sqlx::query(
            "INSERT INTO credits.authorization_lines (authorization_id, position, quoted_cents, charged_cents, sale_kind, asset_kind, asset_chain_id, asset_contract, contract_address, item_id, registered_name) \
             VALUES ($1, 0, 1000, 1000, $2, $3, $4, '0x00000000000000000000000000000000000000c1', $5, $6, $7)",
        )
        .bind(&id)
        .bind(sale_kind)
        .bind(if name_line { "name" } else { "wearable" })
        .bind(if name_line { 1i64 } else { 137 })
        .bind((!name_line).then_some("0x00000000000000000000000000000000000000c1"))
        .bind((!name_line).then_some("7"))
        .bind(name_line.then_some(name))
        .execute(&self.db.pool)
        .await
        .unwrap();
        id
    }

    /// The swap whose route calls `target` for `credit`'s NAME.
    async fn route(&self, credit: &str, name: &str, target: &str) -> Vec<u8> {
        let swap = name.as_bytes().repeat(20);
        let data = super::name_route::route::execute_data(
            super::name_route::route::POLYGON_TO_ETHEREUM.periphery,
            &swap,
            alloy_primitives::U256::from(self.fee),
        );
        sqlx::query(
            "INSERT INTO credits.name_routes (call_hash, sender, chain_id, manager, name, quote_id, expires_at, authorization_id, data_hash, target) \
             VALUES ($1, $2, 137, $3, $4, 'q-1', timezone('UTC', now()) + interval '10 minutes', $5, $6, $7)",
        )
        .bind(salt())
        .bind(&self.wallet)
        .bind(&self.manager)
        .bind(name)
        .bind(credit)
        .bind(format!("{:#x}", super::name_route::route::data_hash(&data)))
        .bind(target)
        .execute(&self.db.pool)
        .await
        .unwrap();
        swap
    }

    /// `credit` spent in `block`: by no route, or through the one `swap` is of.
    fn spend(&self, block: u64, credit: &str, swap: Option<&[u8]>) -> Vec<Value> {
        let tx = format!("0x{block:064x}");
        let mut logs = vec![];
        if let Some(swap) = swap {
            let executor = format!("{:#x}", super::name_route::TEST_EXECUTOR);
            logs.push(executed_log(&executor, block, 0, &tx, swap, self.fee));
        }
        let used = credit_used_log(
            &self.manager,
            block,
            1,
            &self.wallet,
            credit,
            10u128.pow(20),
            10u128.pow(19),
        );
        logs.push(in_tx(used, &tx));
        logs.push(credits_used_log(&self.manager, block, 2, &tx, &self.wallet));
        logs
    }

    async fn kinds(&self) -> Vec<(i64, String)> {
        sqlx::query_as(
            "SELECT block_number, kind FROM credits.usage_settlements ORDER BY block_number",
        )
        .fetch_all(&self.db.pool)
        .await
        .unwrap()
    }

    async fn alerted(&self, kind: &str) -> Vec<Value> {
        sqlx::query_scalar("SELECT payload FROM credits.alerts WHERE kind = $1 ORDER BY dedupe_key")
            .bind(kind)
            .fetch_all(&self.db.pool)
            .await
            .unwrap()
    }
}

fn dcl_one_manager() -> String {
    format!("{:#x}", crate::policy_entry::DCL_ONE_POLYGON_MANAGER)
}

/// A NAME's credit spent with no route bought no NAME: it settles as
/// `spent_elsewhere`, debited and consumed as its purchase or remainder, with
/// an alert and no feed line or purchase event. The NAME bought through its own
/// route, an item's credit, and a NAME whose stored route calls an executor the
/// index doesn't read settle as before. Each reader takes the kind as written.
#[tokio::test]
async fn a_names_credit_spent_on_something_else_is_flagged_not_bought() {
    use super::settlement::SPENT_ELSEWHERE;
    let Some(t) = NameCredits::new("usage_elsewhere", "9000", dcl_one_manager()).await else {
        return;
    };
    let executor = format!("{:#x}", super::name_route::TEST_EXECUTOR);
    let former = format!("0x{}", "9e".repeat(20));
    let elsewhere = t.credit("elsewhere").await;
    let bought = t.credit("bought").await;
    let late = t.credit("late").await;
    let twice = t.credit("twice").await;
    let between = t.credit("between").await;
    let item = t.line("", "primary_mint").await;
    let moved = t.credit("moved").await;
    t.route(&elsewhere, "elsewhere", &executor).await;
    let bought_swap = t.route(&bought, "bought", &executor).await;
    let late_swap = t.route(&late, "late", &executor).await;
    let between_swap = t.route(&between, "between", &executor).await;
    t.route(&moved, "moved", &former).await;
    let logs = [
        t.spend(1_500, &elsewhere, None),
        // Its route first, then what is left elsewhere.
        t.spend(1_501, &bought, Some(&bought_swap)),
        t.spend(1_502, &bought, None),
        // Elsewhere first, then its own route with what is left.
        t.spend(1_503, &late, None),
        t.spend(1_504, &late, Some(&late_swap)),
        t.spend(1_505, &twice, None),
        t.spend(1_506, &twice, None),
        t.spend(1_507, &item, None),
        // Its route calls an executor the registry no longer lists.
        t.spend(1_508, &moved, None),
        // Elsewhere, its own route, and elsewhere again.
        t.spend(1_509, &between, None),
        t.spend(1_510, &between, Some(&between_swap)),
        t.spend(1_511, &between, None),
    ]
    .concat();
    let (index, _) = stub_index(&t.db.pool, 137, &t.manager, logs).await;
    let mut captured = super::events::capture::events();
    assert!(index.credits.attach_revenue_events(captured.events.clone()));
    let out = index.run_pass(None, true).await.unwrap();
    assert!(
        out.published && out.consumed == 12 && out.failed == 0,
        "{out:?}"
    );
    let want: Vec<(i64, String)> = [
        (1_500, SPENT_ELSEWHERE),
        (1_501, "purchase"),
        (1_502, SPENT_ELSEWHERE),
        (1_503, SPENT_ELSEWHERE),
        (1_504, "remainder"),
        (1_505, SPENT_ELSEWHERE),
        (1_506, SPENT_ELSEWHERE),
        (1_507, "purchase"),
        (1_508, "purchase"),
        (1_509, SPENT_ELSEWHERE),
        (1_510, "remainder"),
        (1_511, SPENT_ELSEWHERE),
    ]
    .map(|(block, kind)| (block, kind.to_string()))
    .into();
    assert_eq!(t.kinds().await, want);

    // Each credit's first use is its 100, whatever it paid, and each later one
    // its own value: 5.
    let debits: Vec<(i64, String)> = sqlx::query_as(
        "SELECT block_number, trim_scale(debited_credits)::text FROM credits.usage_settlements ORDER BY block_number",
    )
    .fetch_all(&t.db.pool)
    .await
    .unwrap();
    let later_uses = [1_502, 1_504, 1_506, 1_510, 1_511];
    assert_eq!(
        debits,
        want.iter()
            .map(|(block, _)| {
                let first = !later_uses.contains(block);
                (*block, if first { "100" } else { "5" }.to_string())
            })
            .collect::<Vec<_>>()
    );
    assert!(balance_is(&t.db.pool, &t.wallet, "8275").await);
    for id in [&elsewhere, &bought, &late, &twice, &between, &item, &moved] {
        assert_eq!(auth_status(&t.db.pool, id).await, "consumed");
    }
    let alerts = t.alerted(super::alerts::SPENT_ELSEWHERE).await;
    assert_eq!(
        alerts
            .iter()
            .map(|a| (
                a["salt"].as_str().unwrap(),
                a["name"].as_str().unwrap(),
                a["nameBought"].as_bool().unwrap()
            ))
            .collect::<Vec<_>>(),
        [
            (elsewhere.as_str(), "elsewhere", false),
            (&bought, "bought", true),
            (&late, "late", false),
            (&twice, "twice", false),
            (&twice, "twice", false),
            (&between, "between", false),
            (&between, "between", true),
        ],
        "one alert per log, which says when the NAME was bought before"
    );
    let text = super::alerts::render(super::alerts::SPENT_ELSEWHERE, &alerts[0], "");
    assert!(
        text.contains("the NAME elsewhere and spent on something else")
            && text.contains(
                "debited 100 credits, and this use was not reported as a NAME purchase; tx"
            )
            && text.contains(&format!("0x{:064x}", 1_500)),
        "{text}"
    );
    let text = super::alerts::render(super::alerts::SPENT_ELSEWHERE, &alerts[1], "");
    assert!(
        text.contains("not reported as a NAME purchase. Its NAME was bought before; tx"),
        "{text}"
    );
    let sorted = |mut v: Vec<String>| {
        v.sort();
        v
    };
    let fed = t.alerted(super::alerts::PURCHASE_SETTLED).await;
    assert_eq!(
        sorted(
            fed.iter()
                .map(|a| a["salt"].as_str().unwrap().to_string())
                .collect()
        ),
        sorted(vec![bought.clone(), item.clone(), moved.clone()]),
        "the feed reports only what was bought"
    );
    let mut fired = Vec::new();
    while let Some(event) = captured.next(std::time::Duration::from_millis(300)).await {
        fired.push(event["body"]["salt"].as_str().unwrap().to_string());
    }
    assert_eq!(
        sorted(fired),
        sorted(vec![bought.clone(), item.clone(), moved.clone()])
    );

    // The readers.
    let history = index
        .credits
        .purchases_history(&t.wallet, true, 200, 0)
        .await
        .unwrap();
    let shown = |id: &str| {
        let p = history.purchases.iter().find(|p| p.salt == id).unwrap();
        (
            p.registered_name.clone(),
            p.item_id.clone(),
            p.tx_hash.clone().unwrap(),
        )
    };
    let tx = |block: u64| format!("0x{block:064x}");
    assert_eq!(shown(&elsewhere), (None, None, tx(1_500)));
    assert_eq!(shown(&twice), (None, None, tx(1_505)));
    assert_eq!(shown(&bought), (Some("bought".into()), None, tx(1_501)));
    assert_eq!(
        shown(&late),
        (Some("late".into()), None, tx(1_504)),
        "a NAME registered with what was left is shown, with the route's transaction"
    );
    assert_eq!(shown(&item), (None, Some("7".into()), tx(1_507)));
    assert_eq!(
        shown(&between),
        (Some("between".into()), None, tx(1_510)),
        "its route's use is what it bought, though another came first"
    );
    let day = super::store::now();
    let figures = super::daily_summary::figures(&index.credits, day.date(), day)
        .await
        .unwrap();
    let bought_that_day = &figures["purchases"];
    assert_eq!(
        (
            &bought_that_day["items"],
            &bought_that_day["checkouts"],
            bought_that_day["itemCredits"]
                .as_str()
                .unwrap()
                .parse::<f64>()
                .unwrap(),
            bought_that_day["credits"]
                .as_str()
                .unwrap()
                .parse::<f64>()
                .unwrap(),
        ),
        (&json!(3), &json!(3), 300.0, 725.0),
        "spent elsewhere is no item, but its credits are spent: {figures}"
    );
    let text = super::daily_summary::message(&figures);
    assert!(
        text.contains("*Items bought*  3 items in 3 checkouts · 300 credits ($30.00) · AOV $10.00")
            && text.contains("120 MANA moved ($72.50)"),
        "the items' line is the purchases' alone: {text}"
    );
    let snapshot = super::metrics::Snapshot::read(&index.credits)
        .await
        .unwrap();
    assert_eq!(snapshot.usages_unpaid, 0, "it is settled");

    let again = index.run_pass(None, true).await.unwrap();
    assert!(again.published && again.consumed == 0, "{again:?}");
    assert!(balance_is(&t.db.pool, &t.wallet, "8275").await);
    assert_eq!(t.kinds().await, want);
    assert_eq!(t.alerted(super::alerts::SPENT_ELSEWHERE).await.len(), 7);
    t.db.drop().await;
}

/// A manager the registry pairs no executor with: the index asks for no
/// `Executed`, so nothing tells how a NAME's credit was spent, and it stays the
/// purchase it was authorized as.
#[tokio::test]
async fn with_no_executor_to_read_a_names_credit_settles_as_its_purchase() {
    let other_manager = format!("0x{}", "7a".repeat(20));
    let Some(t) = NameCredits::new("usage_elsewhere_unpaired", "3000", other_manager).await else {
        return;
    };
    let credit = t.credit("unpaired").await;
    let logs = t.spend(1_500, &credit, None);
    let (index, _) = stub_index(&t.db.pool, 137, &t.manager, logs).await;
    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.consumed == 1 && out.failed == 0, "{out:?}");
    assert_eq!(t.kinds().await, [(1_500, "purchase".to_string())]);
    assert!(t.alerted(super::alerts::SPENT_ELSEWHERE).await.is_empty());
    t.db.drop().await;
}

/// A log whose debit was refused is settled later by the reconciler's full
/// pass, which folds with the ledger alone: it decides the same kind.
#[tokio::test]
async fn the_full_pass_settles_a_refused_spend_elsewhere_as_one() {
    let Some(t) = NameCredits::new("usage_elsewhere_refused", "0", dcl_one_manager()).await else {
        return;
    };
    let credit = t.credit("refused").await;
    let logs = t.spend(1_500, &credit, None);
    let (index, _) = stub_index(&t.db.pool, 137, &t.manager, logs).await;
    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.consumed == 0 && out.failed == 1, "{out:?}");
    assert!(t.kinds().await.is_empty());
    let unpaid = t.alerted(super::alerts::UNPAID_CONSUMPTION).await;
    assert_eq!(unpaid[0]["kind"], super::settlement::SPENT_ELSEWHERE);
    sqlx::query("DELETE FROM credits.wallets WHERE address = $1")
        .bind(&t.wallet)
        .execute(&t.db.pool)
        .await
        .unwrap();
    seed_wallet(&t.db.pool, &t.wallet, "0", "3000").await;
    super::usage::fold(&index.credits, 137, &t.manager, -1, 2_000)
        .await
        .unwrap();
    assert_eq!(
        t.kinds().await,
        [(1_500, super::settlement::SPENT_ELSEWHERE.to_string())]
    );
    t.db.drop().await;
}

/// Without a NAME executor in the registry the request is the manager's
/// CreditUsed logs alone, as before routes.
#[tokio::test]
async fn without_a_listed_executor_the_index_asks_for_credit_used_alone() {
    let Some(db) = OwnDatabase::create("usage_no_executor").await else {
        return;
    };
    let contract = format!("{:#x}", crate::policy_entry::DCL_ONE_POLYGON_MANAGER);
    let (index, chain) = stub_index(&db.pool, 137, &contract, vec![]).await;
    let index = index.with_name_executors(vec![]);
    index.run_pass(None, true).await.unwrap();
    let (addresses, topics) = chain.lock().unwrap().last_filter.clone().unwrap();
    assert_eq!(addresses, json!([contract]));
    assert_eq!(topics, json!([[super::usage::CREDIT_USED_TOPIC]]));
    db.drop().await;
}

/// The index reads the executor the registry pairs with its own manager, and
/// none for another manager on the same chain: that executor's `Executed`
/// would arrive in calls whose `CreditsUsed` this index never asks for.
#[tokio::test]
async fn the_index_reads_only_the_executor_paired_with_its_manager() {
    let paired = format!("{:#x}", crate::policy_entry::DCL_ONE_POLYGON_MANAGER);
    let other = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let executor = format!("{:#x}", super::name_route::TEST_EXECUTOR);
    for (contract, addresses, topics) in [
        (
            &paired,
            json!([paired, executor]),
            json!([[
                super::usage::CREDIT_USED_TOPIC,
                super::usage::CREDITS_USED_TOPIC,
                super::usage::EXECUTED_TOPIC
            ]]),
        ),
        (
            &other,
            json!([other]),
            json!([[super::usage::CREDIT_USED_TOPIC]]),
        ),
    ] {
        let Some(db) = OwnDatabase::create("usage_paired_executor").await else {
            return;
        };
        let (index, chain) = stub_index(&db.pool, 137, contract, vec![]).await;
        index.run_pass(None, true).await.unwrap();
        let filter = chain.lock().unwrap().last_filter.clone().unwrap();
        assert_eq!(filter, (addresses, topics), "{contract}");
        db.drop().await;
    }
}

/// The tick purges a route only once the index has read past its expiry: a
/// route whose expiry the index hasn't reached is kept, so its execution,
/// indexed after, still carries it, and its own credit settles as the purchase.
#[tokio::test]
async fn the_tick_keeps_a_route_the_index_has_not_read_past() {
    let Some(db) = OwnDatabase::create("usage_name_route_purge").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet();
    seed_wallet(&pool, &wallet.address, "0", "3000").await;
    let later = super::store::now() + chrono::Duration::minutes(10);
    let route_credit = salt();
    authorization(
        &pool,
        &route_credit,
        &wallet.address,
        1_000,
        "authorized",
        later,
    )
    .await;
    sqlx::query(
        "INSERT INTO credits.authorization_lines (authorization_id, position, quoted_cents, charged_cents, sale_kind, asset_kind, asset_chain_id, asset_contract, contract_address, item_id) \
         VALUES ($1, 0, 1000, 1000, 'primary_mint', 'wearable', 137, '0x00000000000000000000000000000000000000c1', '0x00000000000000000000000000000000000000c1', '7')",
    )
    .bind(&route_credit)
    .execute(&pool)
    .await
    .unwrap();
    let contract = format!("{:#x}", crate::policy_entry::DCL_ONE_POLYGON_MANAGER);
    let executor = format!("{:#x}", super::name_route::TEST_EXECUTOR);
    let (swap, fee) = (vec![7u8; 100], 12_505_475_327_361_825_191u128);
    let data = super::name_route::route::execute_data(
        super::name_route::route::POLYGON_TO_ETHEREUM.periphery,
        &swap,
        alloy_primitives::U256::from(fee),
    );
    // Expired two days ago: past the purge's day, not past what the index has read.
    sqlx::query(
        "INSERT INTO credits.name_routes (call_hash, sender, chain_id, manager, name, quote_id, expires_at, authorization_id, data_hash) \
         VALUES ($1, $2, 137, $3, 'routename', 'q-1', timezone('UTC', now()) - interval '2 days', $4, $5)",
    )
    .bind(format!("0x{}", "ab".repeat(32)))
    .bind(&wallet.address)
    .bind(&contract)
    .bind(&route_credit)
    .bind(format!("{:#x}", super::name_route::route::data_hash(&data)))
    .execute(&pool)
    .await
    .unwrap();
    let tx = format!("0x{:064x}", 1);
    let logs = vec![
        executed_log(&executor, 1_501, 0, &tx, &swap, fee),
        in_tx(
            credit_used_log(
                &contract,
                1_501,
                1,
                &wallet.address,
                &route_credit,
                10u128.pow(20),
                10u128.pow(19),
            ),
            &tx,
        ),
        credits_used_log(&contract, 1_501, 2, &tx, &wallet.address),
    ];
    let (index, _chain) = stub_index(&pool, 137, &contract, logs).await;

    let routes = async || -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM credits.name_routes")
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    super::maintenance::run_once(&index.credits).await.unwrap();
    assert_eq!(
        routes().await,
        1,
        "kept: the index has read nothing past its expiry"
    );

    let out = index.run_pass(None, true).await.unwrap();
    assert!(out.consumed >= 1, "{out:?}");
    let settled: Vec<(String, String)> =
        sqlx::query_as("SELECT authorization_id, kind FROM credits.usage_settlements")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        settled,
        [(route_credit.clone(), "purchase".to_string())],
        "its own credit settles as the purchase"
    );

    // A cursor of another manager speaks for nothing here: nothing is purged.
    sqlx::query("UPDATE credits.usage_index_cursor SET contract = '0x00000000000000000000000000000000000000ff', folded_block_time = timezone('UTC', now())")
        .execute(&pool)
        .await
        .unwrap();
    super::maintenance::run_once(&index.credits).await.unwrap();
    assert_eq!(
        routes().await,
        1,
        "a cursor of another manager purges nothing"
    );

    // Once its own index has read past it, the route goes.
    sqlx::query("UPDATE credits.usage_index_cursor SET contract = $1, folded_block_time = timezone('UTC', now())")
        .bind(&contract)
        .execute(&pool)
        .await
        .unwrap();
    super::maintenance::run_once(&index.credits).await.unwrap();
    assert_eq!(
        routes().await,
        0,
        "purged once the index read a day past its expiry"
    );
}

/// However long an RPC outage lasts, the authorize lane reopens within a minute of its end.
#[test]
fn a_failing_index_is_retried_within_a_minute() {
    let cfg = super::usage::job_cfg(super::usage::Settings::default().interval);
    for failures in 1..=20 {
        assert!(cfg.wait_after_failure(failures) <= std::time::Duration::from_secs(60));
    }
}

/// A pass whose node is more than 128 blocks behind the last fold. Afterwards
/// the wallet can pay, and the next pass should debit it.
#[tokio::test]
async fn a_pass_far_behind_the_fold_keeps_the_debts_between() {
    let Some(db) = OwnDatabase::create("usage_behind").await else {
        return;
    };
    let pool = db.pool.clone();
    let wallet = scratch_wallet().address;
    seed_wallet(&pool, &wallet, "0", "10").await;
    let pledge = pledge_with_headroom(&pool, &wallet, None).await;
    let contract = format!("0x{}", &uuid::Uuid::new_v4().simple().to_string()[..32]) + "00000000";
    let mana = 10u128.pow(18);
    let log = credit_used_log(&contract, 2_800, 0, &wallet, &pledge, 30 * mana, 20 * mana);
    let (index, chain) = stub_index(&pool, 137, &contract, vec![log]).await;
    let out = pass_at(&index, &chain, 3_000).await;
    assert_eq!((out.consumed, out.failed), (0, 1));
    chain.lock().unwrap().finalized = 2_700;
    let out = index.run_pass(None, true).await.unwrap();
    assert_eq!((out.consumed, out.failed, out.published), (0, 0, false));
    top_up(&pool, &wallet, "50").await;
    let out = pass_at(&index, &chain, 3_100).await;
    assert_eq!((out.consumed, out.failed), (1, 0), "the debt was forgotten");
    db.drop().await;
}
