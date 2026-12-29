//! The revoker's sends (`settlement.rs`, [`Revoker`]): every transaction is
//! recorded before it is sent, fenced on `pending`, and every later write on
//! the status and hash a pass read, so overlapping passes send once and a
//! stale pass never rewrites an outcome.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use alloy_signer_local::PrivateKeySigner;
use axum::Json;
use axum::routing::post;
use serde_json::{Value, json};

use super::settlement::{RevocationRow, RevocationStep, Revoker, release_dead_revocation};
use super::store::Credits;
use super::tests::OwnDatabase;
use crate::evm::chain::ChainComponent;

const CHAIN: i64 = 137;
const MANAGER: &str = "0x0000000000000000000000000000000000000001";

/// What the fake chain saw and answers: every raw transaction sent, the
/// receipt status (`0x1`, `0x0`) of the hashes that have one, the relayer's
/// transaction count at every block tag, and whether a transaction lookup
/// finds nothing.
struct Chain {
    sent: Vec<String>,
    receipts: HashMap<String, &'static str>,
    count: u64,
    /// The `finalized` count when it lags `count`.
    finalized: Option<u64>,
    unknown: bool,
    /// `eth_sendRawTransaction` answers an error and keeps nothing.
    refuse_sends: bool,
}

impl Default for Chain {
    fn default() -> Self {
        Self {
            sent: Vec::new(),
            receipts: HashMap::new(),
            count: 5,
            finalized: None,
            unknown: false,
            refuse_sends: false,
        }
    }
}

type Shared = Arc<Mutex<Chain>>;

/// A JSON-RPC endpoint with a 1559 fee market, the test's transaction count
/// at every block tag, and receipts only for the hashes the test settles.
async fn fake_chain() -> (String, Shared) {
    let shared: Shared = Arc::default();
    async fn handle(
        axum::extract::State(chain): axum::extract::State<Shared>,
        Json(req): Json<Value>,
    ) -> Json<Value> {
        let id = req.get("id").cloned().unwrap_or(json!(1));
        let ok = |v: Value| Json(json!({ "jsonrpc": "2.0", "id": id, "result": v }));
        match req["method"].as_str().unwrap_or("") {
            "eth_chainId" => ok(json!("0x89")),
            "eth_estimateGas" => ok(json!("0x5208")),
            "eth_gasPrice" => ok(json!("0x3b9aca00")),
            "eth_maxPriorityFeePerGas" => ok(json!("0x59682f00")),
            "eth_getTransactionCount" => {
                let chain = chain.lock().unwrap();
                let count = match (req["params"][1].as_str(), chain.finalized) {
                    (Some("finalized"), Some(finalized)) => finalized,
                    _ => chain.count,
                };
                ok(json!(format!("{count:#x}")))
            }
            "eth_blockNumber" => ok(json!("0x50")),
            "eth_getBlockByNumber" => ok(
                json!({ "number": "0x50", "baseFeePerGas": "0x3b9aca00", "timestamp": "0x6553f100" }),
            ),
            "eth_sendRawTransaction" => {
                if chain.lock().unwrap().refuse_sends {
                    return Json(
                        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "insufficient funds for gas * price + value" } }),
                    );
                }
                let raw = req["params"][0].as_str().unwrap_or("").to_string();
                let bytes = hex::decode(raw.trim_start_matches("0x")).unwrap_or_default();
                chain.lock().unwrap().sent.push(raw);
                ok(json!(format!("{:#x}", alloy_primitives::keccak256(&bytes))))
            }
            "eth_getTransactionReceipt" => {
                let hash = req["params"][0].as_str().unwrap_or("").to_lowercase();
                match chain.lock().unwrap().receipts.get(&hash) {
                    Some(status) => {
                        ok(json!({ "status": status, "blockNumber": "0x10", "logs": [] }))
                    }
                    None => ok(Value::Null),
                }
            }
            "eth_getTransactionByHash" => {
                if chain.lock().unwrap().unknown {
                    ok(Value::Null)
                } else {
                    ok(json!({ "hash": req["params"][0] }))
                }
            }
            _ => Json(
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "method not found" } }),
            ),
        }
    }
    let app = axum::Router::new()
        .route("/", post(handle))
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake chain");
    let addr = listener.local_addr().expect("chain addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), shared)
}

/// A revoker over the fake chain with `key`: one per simulated process, so
/// no in-process lock orders two of them.
fn revoker(pool: &sqlx::PgPool, url: &str, key: &str) -> Revoker {
    let chain = Arc::new(ChainComponent::new(
        crate::http::Outbound::for_tests(),
        url,
        Duration::from_secs(5),
    ));
    Revoker::new(Credits::new(pool.clone()), chain, key, CHAIN).unwrap()
}

fn random_key() -> String {
    format!("0x{}", hex::encode(PrivateKeySigner::random().to_bytes()))
}

fn economy(pool: &sqlx::PgPool, names_enabled: bool) -> crate::evm::SharedState {
    let url = "http://127.0.0.1:1";
    Arc::new(
        crate::evm::State::new(
            pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::evm::Settings {
                eth_rpc_url: Some(url.into()),
                polygon_rpc_url: Some(url.into()),
                relayer_private_key: Some(random_key()),
                meta_tx_broadcast_enabled: true,
                names_signer_enabled: names_enabled,
                ..crate::evm::Settings::for_tests()
            },
        )
        .unwrap(),
    )
}

fn writer(
    pool: &sqlx::PgPool,
    writes_enabled: bool,
    sender: Option<Arc<Revoker>>,
) -> super::SharedState {
    let mut state = super::tests::test_state(
        pool.clone(),
        super::tests::StateCfg {
            writes_enabled,
            ..Default::default()
        },
    );
    Arc::get_mut(&mut state).unwrap().revoker = sender;
    state
}

#[tokio::test]
async fn transaction_reconciliation_keeps_independent_signer_and_writer_gates() {
    let pool = super::tests::lazy_pool();
    for names in [false, true] {
        let economy = economy(&pool, names);
        for writes in [false, true] {
            for signed in [false, true] {
                let sender =
                    signed.then(|| Arc::new(revoker(&pool, "http://127.0.0.1:1", &random_key())));
                let state = writer(&pool, writes, sender);
                for fleet in [false, true] {
                    let jobs = crate::jobs::Jobs::new().with_fleet_jobs(fleet);
                    crate::spawn_transaction_reconciliation(&jobs, &economy, &state);
                    // Registration is synchronous. Stop before any network or database access.
                    jobs.root_token().cancel();
                    let parents = jobs.report();
                    let revocations = writes && signed;
                    assert_eq!(parents.len(), usize::from(fleet && (names || revocations)));
                    if let Some(parent) = parents.first() {
                        assert_eq!(parent.name, "transaction-reconciliation");
                        assert!(!parent.fleet_wide);
                    }
                    let group = jobs.group_reports();
                    assert_eq!(group.len(), usize::from(names) + usize::from(revocations));
                    assert!(group.iter().all(|op| op.fleet_wide));
                    if !fleet {
                        assert!(
                            group
                                .iter()
                                .all(|op| op.state == crate::jobs::JobState::StoodDown)
                        );
                    }
                    assert_eq!(group.iter().any(|op| op.name == "broker-reconcile"), names);
                    assert_eq!(
                        group
                            .iter()
                            .any(|op| op.name == super::settlement::JOB_NAME),
                        revocations
                    );
                    assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
                }
            }
        }
    }
}

/// Only the revoker's database read fails. The independent report must
/// finish successfully and the leased sender must expose its pass error.
#[tokio::test]
async fn a_configured_sender_reports_its_error_without_stopping_the_report() {
    use super::settlement::{JOB_NAME, register_report};
    use crate::jobs::{Jobs, LeaseSettings, Leases};

    let Some(db) = OwnDatabase::create("revoke_jobs").await else {
        return;
    };
    let closed = db.another_pool(1).await;
    let sender = Arc::new(revoker(&closed, "http://127.0.0.1:1", &random_key()));
    closed.close().await;
    let expected = sender.run_pass(None).await.unwrap_err().to_string();
    let settings = LeaseSettings {
        poll: Duration::from_millis(100),
        ..Default::default()
    };
    // The old replica holds both original leases and hands them off one at a time.
    let peer = Arc::new(Leases::new(db.pool.clone(), settings.clone()));
    let broker_lease = peer.try_acquire("broker-reconcile").await.unwrap().unwrap();
    let revocation_lease = peer
        .try_acquire("credits-settlement")
        .await
        .unwrap()
        .unwrap();
    let jobs = Jobs::with_leases(db.pool.clone(), settings).with_first_pass_now(true);
    let state = writer(&db.pool, true, Some(sender));
    crate::spawn_transaction_reconciliation(&jobs, &economy(&db.pool, true), &state);
    register_report(
        &jobs,
        state.credits.clone(),
        true,
        Duration::from_secs(3600),
    );
    jobs.verify_lease_names().await.unwrap();
    assert_eq!(jobs.expiry_names(), ["credits-settlement-report"]);
    jobs.start_expiry_dispatcher();
    tokio::time::timeout(Duration::from_secs(10), async {
        while jobs.expiry_reports()[0].passes == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(jobs.leases().unwrap().held(), ["credits-settlement-report"]);
    let group = jobs.group_reports();
    assert_eq!(group.len(), 2);
    for op in group {
        assert_eq!(op.state, crate::jobs::JobState::Standby, "{op:?}");
        assert_eq!(op.passes, 0, "{op:?}");
    }
    revocation_lease.release().await;
    let sender = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let job = jobs
                .group_reports()
                .into_iter()
                .find(|job| job.name == JOB_NAME)
                .unwrap();
            if job.passes > 0 {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(sender.fleet_wide);
    assert!(
        sender
            .last_error
            .as_deref()
            .is_some_and(|error| error.contains(&expected))
    );
    assert!(jobs.expiry_reports()[0].last_error.is_none());
    assert_eq!(
        jobs.leases().unwrap().held(),
        [JOB_NAME, "credits-settlement-report"]
    );
    broker_lease.release().await;
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let broker = jobs
                .group_reports()
                .into_iter()
                .find(|r| r.name == "broker-reconcile")
                .unwrap();
            if broker.passes > 0 {
                assert!(broker.last_error.is_none(), "{broker:?}");
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        jobs.leases().unwrap().held(),
        ["broker-reconcile", JOB_NAME, "credits-settlement-report"]
    );
    assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    drop(peer);
    db.drop().await;
}

/// A pass in which every revocation failed is the job's error, so it is retried sooner.
#[tokio::test]
async fn a_sender_whose_revocations_all_failed_reports_an_error() {
    use super::settlement::JOB_NAME;

    let Some(db) = OwnDatabase::create("revoke_all_failed").await else {
        return;
    };
    enqueue(&db.pool, &credit_hash(0xf3)).await;
    let sender = Arc::new(revoker(&db.pool, "http://127.0.0.1:1", &random_key()));
    let jobs = crate::jobs::Jobs::new().with_first_pass_now(true);
    let state = writer(&db.pool, true, Some(sender));
    crate::spawn_transaction_reconciliation(&jobs, &economy(&db.pool, false), &state);
    let report = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let reports = jobs.group_reports();
            if let Some(job) = reports
                .into_iter()
                .find(|job| job.name == JOB_NAME && job.passes > 0)
            {
                break job;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        report
            .last_error
            .as_deref()
            .is_some_and(|error| error.contains("all 1 revocations failed")),
        "{report:?}"
    );
    assert!(jobs.shutdown(Duration::from_secs(5)).await.is_empty());
    db.drop().await;
}

fn credit_hash(n: u64) -> String {
    format!("0x{n:064x}")
}

async fn enqueue(pool: &sqlx::PgPool, hash: &str) {
    sqlx::query(
        "INSERT INTO credits.revocations (credit_hash, authorization_id, chain_id, contract, reason) \
         VALUES ($1, 'auth', $2, $3, 'consumed')",
    )
    .bind(hash)
    .bind(CHAIN)
    .bind(MANAGER)
    .execute(pool)
    .await
    .unwrap();
}

/// `(status, tx_hash, signed_tx, attempts)` of a row.
async fn state(pool: &sqlx::PgPool, hash: &str) -> (String, Option<String>, Option<String>, i32) {
    sqlx::query_as(
        "SELECT status, tx_hash, signed_tx, attempts FROM credits.revocations WHERE credit_hash = $1",
    )
    .bind(hash)
    .fetch_one(pool)
    .await
    .unwrap()
}

fn row(hash: &str, status: &str, tx_hash: Option<&str>, signed_tx: Option<&str>) -> RevocationRow {
    RevocationRow {
        credit_hash: hash.to_string(),
        contract: MANAGER.to_string(),
        status: status.to_string(),
        tx_hash: tx_hash.map(str::to_string),
        signed_tx: signed_tx.map(str::to_string),
    }
}

/// Two passes that read the same `pending` row (an overlapping lease, a
/// slow pass) broadcast one transaction: the record is fenced on `pending`,
/// and the pass that loses it sends nothing. A third pass from the same
/// stale read sends nothing either, and the row keeps the winner's bytes.
#[tokio::test]
async fn overlapping_passes_over_one_pending_row_send_once() {
    let Some(db) = OwnDatabase::create("revoke_overlap").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let key = random_key();
    let (a, b) = (revoker(&db.pool, &url, &key), revoker(&db.pool, &url, &key));
    let hash = credit_hash(0xa1);
    enqueue(&db.pool, &hash).await;
    let stale = row(&hash, "pending", None, None);

    let (first, second) = tokio::join!(a.step(&stale), b.step(&stale));
    let mut steps = [first.unwrap(), second.unwrap()];
    steps.sort_by_key(|s| *s == RevocationStep::Sent);
    assert_eq!(steps, [RevocationStep::Nothing, RevocationStep::Sent]);
    assert_eq!(a.step(&stale).await.unwrap(), RevocationStep::Nothing);

    let sent = chain.lock().unwrap().sent.clone();
    assert_eq!(sent.len(), 1, "one broadcast for one row: {sent:?}");
    let (status, tx_hash, signed_tx, attempts) = state(&db.pool, &hash).await;
    assert_eq!(status, "sent");
    assert_eq!(
        signed_tx.as_deref(),
        Some(sent[0].as_str()),
        "the sent bytes are the recorded ones"
    );
    let own = format!(
        "{:#x}",
        alloy_primitives::keccak256(hex::decode(sent[0].trim_start_matches("0x")).unwrap())
    );
    assert_eq!(tx_hash.as_deref(), Some(own.as_str()));
    assert_eq!(attempts, 0, "losing the record is not a failure");
    db.drop().await;
}

#[tokio::test]
async fn manager_handover_requires_a_bound_revoker_and_rejects_foreign_rows() {
    let Some(db) = OwnDatabase::create("revoke_handover").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let mut revoker = revoker(&db.pool, &url, &random_key());
    let hash = credit_hash(0xe4);
    enqueue(&db.pool, &hash).await;
    let mut foreign = row(&hash, "pending", None, None);
    foreign.contract = format!("{:#x}", super::settlement::HANDOVER_MANAGER);
    assert_eq!(
        revoker.step(&foreign).await.unwrap(),
        RevocationStep::Nothing,
        "a queued row alone cannot authorize a different manager"
    );
    revoker.handover_block = Some(1000);
    assert_eq!(
        revoker
            .step(&row(&hash, "pending", None, None))
            .await
            .unwrap(),
        RevocationStep::Nothing
    );
    assert_eq!(CHAIN, super::usage::CHAIN_POLYGON);
    let refused = async |case: &str| {
        assert!(
            matches!(
                revoker.run_pass(None).await,
                Err(super::errors::ApiError::Internal(message)) if message.contains("handover")
            ),
            "{case}"
        );
    };
    refused("no cursor").await;
    let manager = foreign.contract.as_str();
    for (case, contract, start, full, last) in [
        ("unmarked", manager, None, true, 1000_i64),
        ("other start", manager, Some(999_i64), true, 1000),
        ("other manager", MANAGER, Some(1000), true, 1000),
        ("partial replay", manager, Some(1000), false, 1000),
        ("before first block", manager, Some(1000), true, 999),
    ] {
        sqlx::query(
            "INSERT INTO credits.usage_index_cursor
                 (chain_id, contract, handover_block, full_replay_started, last_block)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (chain_id) DO UPDATE SET contract=$2, handover_block=$3,
                 full_replay_started=$4, last_block=$5",
        )
        .bind(CHAIN)
        .bind(contract)
        .bind(start)
        .bind(full)
        .bind(last)
        .execute(&db.pool)
        .await
        .unwrap();
        refused(case).await;
    }
    // At the first owned block the cursor allows the pass. The queued row
    // still belongs to the other manager, so the row guard keeps it pending.
    sqlx::query(
        "UPDATE credits.usage_index_cursor SET last_block=handover_block WHERE chain_id=$1",
    )
    .bind(CHAIN)
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(revoker.run_pass(None).await.unwrap().waiting, 1);
    assert!(chain.lock().unwrap().sent.is_empty());
    assert_eq!(state(&db.pool, &hash).await.0, "pending");

    // Only the matching row reaches the loopback RPC with the random test key.
    sqlx::query("UPDATE credits.revocations SET contract=$1 WHERE credit_hash=$2")
        .bind(manager)
        .bind(&hash)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(revoker.run_pass(None).await.unwrap().sent, 1);
    assert_eq!(chain.lock().unwrap().sent.len(), 1);
    assert_eq!(state(&db.pool, &hash).await.0, "sent");
    db.drop().await;
}

/// A `sent` row with no receipt re-sends its recorded bytes; a stale pass
/// cannot move a confirmed row: not back to `sent` by a stale `pending`
/// read, not to `failed` by the reverted receipt of another hash.
#[tokio::test]
async fn a_stale_pass_never_rewrites_a_confirmed_revocation() {
    let Some(db) = OwnDatabase::create("revoke_stale").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let revoker = revoker(&db.pool, &url, &random_key());
    let hash = credit_hash(0xb2);
    enqueue(&db.pool, &hash).await;
    let pending = row(&hash, "pending", None, None);
    assert_eq!(revoker.step(&pending).await.unwrap(), RevocationStep::Sent);
    let (_, tx_hash, signed_tx, _) = state(&db.pool, &hash).await;
    let (tx_hash, signed_tx) = (tx_hash.unwrap(), signed_tx.unwrap());
    let sent = row(&hash, "sent", Some(&tx_hash), Some(&signed_tx));

    assert_eq!(revoker.step(&sent).await.unwrap(), RevocationStep::Nothing);
    assert_eq!(
        chain.lock().unwrap().sent,
        [signed_tx.clone(), signed_tx.clone()],
        "no receipt yet: the same bytes go out again"
    );

    chain
        .lock()
        .unwrap()
        .receipts
        .insert(tx_hash.clone(), "0x1");
    assert_eq!(
        revoker.step(&sent).await.unwrap(),
        RevocationStep::Confirmed
    );

    let other = format!("0x{}", "cd".repeat(32));
    chain.lock().unwrap().receipts.insert(other.clone(), "0x0");
    let stale_other = row(&hash, "sent", Some(&other), None);
    assert_eq!(
        revoker.step(&stale_other).await.unwrap(),
        RevocationStep::Nothing
    );
    assert_eq!(
        revoker.step(&sent).await.unwrap(),
        RevocationStep::Nothing,
        "already confirmed"
    );
    assert_eq!(
        revoker.step(&pending).await.unwrap(),
        RevocationStep::Nothing
    );

    assert_eq!(chain.lock().unwrap().sent.len(), 2, "no pass signed again");
    let (status, kept_hash, _, attempts) = state(&db.pool, &hash).await;
    assert_eq!(status, "confirmed");
    assert_eq!(kept_hash.as_deref(), Some(tx_hash.as_str()));
    assert_eq!(attempts, 0);
    db.drop().await;
}

/// A dead recorded send returns to `pending` only for the hash the row
/// still holds and only once its first dead look is ten minutes old.
#[tokio::test]
async fn a_dead_send_is_released_only_after_a_confirmed_look() {
    let Some(db) = OwnDatabase::create("revoke_dead").await else {
        return;
    };
    let hash = credit_hash(0xc3);
    enqueue(&db.pool, &hash).await;
    let tx = format!("0x{}", "ab".repeat(32));
    sqlx::query(
        "UPDATE credits.revocations SET status = 'sent', tx_hash = $2, signed_tx = '0x00', \
             sent_at = timezone('UTC', now()), dead_seen_at = timezone('UTC', now()) \
         WHERE credit_hash = $1",
    )
    .bind(&hash)
    .bind(&tx)
    .execute(&db.pool)
    .await
    .unwrap();
    assert!(
        !release_dead_revocation(&db.pool, &hash, &tx).await.unwrap(),
        "a fresh look releases nothing"
    );
    sqlx::query("UPDATE credits.revocations SET dead_seen_at = dead_seen_at - interval '11 minutes' WHERE credit_hash = $1")
        .bind(&hash)
        .execute(&db.pool)
        .await
        .unwrap();
    let other = format!("0x{}", "ef".repeat(32));
    assert!(
        !release_dead_revocation(&db.pool, &hash, &other)
            .await
            .unwrap(),
        "another hash releases nothing"
    );
    assert!(release_dead_revocation(&db.pool, &hash, &tx).await.unwrap());
    let (status, tx_hash, signed_tx, _) = state(&db.pool, &hash).await;
    assert_eq!(
        (status.as_str(), tx_hash, signed_tx),
        ("pending", None, None)
    );
    assert!(
        !release_dead_revocation(&db.pool, &hash, &tx).await.unwrap(),
        "once"
    );
    db.drop().await;
}

/// `dead_seen_at` of a row.
async fn dead_seen(pool: &sqlx::PgPool, hash: &str) -> Option<chrono::NaiveDateTime> {
    sqlx::query_scalar("SELECT dead_seen_at FROM credits.revocations WHERE credit_hash = $1")
        .bind(hash)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// A recorded send that a finalized transaction outran (its nonce is taken,
/// neither receipt nor transaction is found) is first noted; a look that
/// finds it alive forgets the note; a second dead look ten minutes after the
/// first returns the row to `pending`, and the next step signs a new
/// transaction at the next nonce. A send recorded too long ago is never
/// released and spends an attempt at each look.
#[tokio::test]
async fn a_send_that_can_never_mine_is_signed_again_after_two_looks() {
    let Some(db) = OwnDatabase::create("revoke_dead_path").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let revoker = revoker(&db.pool, &url, &random_key());
    let hash = credit_hash(0xd4);
    enqueue(&db.pool, &hash).await;
    let pending = row(&hash, "pending", None, None);
    assert_eq!(revoker.step(&pending).await.unwrap(), RevocationStep::Sent);
    let (_, first, first_raw, _) = state(&db.pool, &hash).await;
    let (first, first_raw) = (first.unwrap(), first_raw.unwrap());
    let sent = row(&hash, "sent", Some(&first), Some(&first_raw));

    {
        let mut chain = chain.lock().unwrap();
        chain.count = 6;
        chain.unknown = true;
    }
    assert_eq!(revoker.step(&sent).await.unwrap(), RevocationStep::Nothing);
    assert!(
        dead_seen(&db.pool, &hash).await.is_some(),
        "the first dead look is noted"
    );

    chain.lock().unwrap().unknown = false;
    assert_eq!(revoker.step(&sent).await.unwrap(), RevocationStep::Nothing);
    assert!(
        dead_seen(&db.pool, &hash).await.is_none(),
        "an alive look forgets it"
    );

    chain.lock().unwrap().unknown = true;
    assert_eq!(revoker.step(&sent).await.unwrap(), RevocationStep::Nothing);
    sqlx::query("UPDATE credits.revocations SET dead_seen_at = dead_seen_at - interval '11 minutes' WHERE credit_hash = $1")
        .bind(&hash)
        .execute(&db.pool)
        .await
        .unwrap();
    assert_eq!(revoker.step(&sent).await.unwrap(), RevocationStep::Released);
    let (status, tx_hash, signed_tx, attempts) = state(&db.pool, &hash).await;
    assert_eq!(
        (status.as_str(), tx_hash, signed_tx, attempts),
        ("pending", None, None, 0)
    );
    assert_eq!(
        revoker.step(&sent).await.unwrap(),
        RevocationStep::Nothing,
        "a stale read of the released send changes nothing"
    );

    assert_eq!(revoker.step(&pending).await.unwrap(), RevocationStep::Sent);
    let (status, second, second_raw, _) = state(&db.pool, &hash).await;
    let (second, second_raw) = (second.unwrap(), second_raw.unwrap());
    assert_eq!(status, "sent");
    assert_ne!(second, first, "a new transaction at the next nonce");

    {
        let mut chain = chain.lock().unwrap();
        chain.count = 7;
        chain.unknown = true;
    }
    sqlx::query("UPDATE credits.revocations SET sent_at = sent_at - interval '8 days' WHERE credit_hash = $1")
        .bind(&hash)
        .execute(&db.pool)
        .await
        .unwrap();
    let old = row(&hash, "sent", Some(&second), Some(&second_raw));
    assert_eq!(revoker.step(&old).await.unwrap(), RevocationStep::Error);
    let (status, kept, _, attempts) = state(&db.pool, &hash).await;
    assert_eq!(
        (status.as_str(), kept.as_deref(), attempts),
        ("sent", Some(second.as_str()), 1),
        "too old to trust a missing receipt: kept for reconciliation"
    );
    db.drop().await;
}

/// A pass reads its page from the sweep, sends the pending row, and a later
/// pass confirms it from its receipt.
#[tokio::test]
async fn passes_send_a_queued_revocation_then_confirm_it() {
    let Some(db) = OwnDatabase::create("revoke_passes").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let revoker = revoker(&db.pool, &url, &random_key());
    let hash = credit_hash(0xe5);
    enqueue(&db.pool, &hash).await;

    let first = revoker.run_pass(None).await.unwrap();
    assert_eq!((first.sent, first.errors), (1, 0));
    let (_, tx_hash, signed_tx, _) = state(&db.pool, &hash).await;
    let tx_hash = tx_hash.unwrap();
    assert_eq!(chain.lock().unwrap().sent, [signed_tx.unwrap()]);

    chain
        .lock()
        .unwrap()
        .receipts
        .insert(tx_hash.clone(), "0x1");
    let second = revoker.run_pass(None).await.unwrap();
    assert_eq!((second.sent, second.confirmed, second.errors), (0, 1, 0));
    assert_eq!(state(&db.pool, &hash).await.0, "confirmed");
    assert_eq!(chain.lock().unwrap().sent.len(), 1);
    db.drop().await;
}

/// A `pending` row outlives any RPC outage while its credit can be spent, and
/// is closed unsent once the credit expired, its attempts spent or not.
#[tokio::test]
async fn an_unsent_revocation_is_retried_until_its_credit_expires() {
    let Some(db) = OwnDatabase::create("revoke_outage").await else {
        return;
    };
    let (live, expired) = (credit_hash(0xf1), credit_hash(0xf2));
    for (id, hash, ttl) in [("live", &live, 300.0), ("expired", &expired, -1.0)] {
        enqueue(&db.pool, hash).await;
        sqlx::query("UPDATE credits.revocations SET authorization_id = $2, created_at = created_at - interval '1 minute' WHERE credit_hash = $1")
            .bind(hash)
            .bind(id)
            .execute(&db.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO credits.authorizations (id, address, usd_cents, amount_wei, status, expires_at) \
             VALUES ($1, $2, 500, 1, 'consumed', timezone('UTC', now()) + make_interval(secs => $3))",
        )
        .bind(id)
        .bind(MANAGER)
        .bind(ttl)
        .execute(&db.pool)
        .await
        .unwrap();
    }
    sqlx::query("UPDATE credits.revocations SET attempts = 10, last_error = 'rpc down' WHERE credit_hash = $1")
        .bind(&expired)
        .execute(&db.pool)
        .await
        .unwrap();

    let key = random_key();
    let down = revoker(&db.pool, "http://127.0.0.1:1", &key);
    for pass in 0..12 {
        let out = down.run_pass(None).await.unwrap();
        assert_eq!((out.errors, out.expired), (1, usize::from(pass == 0)));
        assert!(out.all_failed(), "{out:?}");
    }
    let (status, _, _, attempts) = state(&db.pool, &live).await;
    assert_eq!((status.as_str(), attempts), ("pending", 0));
    assert_eq!(state(&db.pool, &expired).await.0, "failed");
    assert_eq!(
        notes(&db.pool, &expired).await.0.as_deref(),
        Some("the credit expired before it was revoked: rpc down")
    );

    // One an older version gave up on is sent too, with its attempts ahead of it.
    sqlx::query("UPDATE credits.revocations SET attempts = 10 WHERE credit_hash = $1")
        .bind(&live)
        .execute(&db.pool)
        .await
        .unwrap();
    let (url, chain) = fake_chain().await;
    let up = revoker(&db.pool, &url, &key);
    let out = up.run_pass(None).await.unwrap();
    assert_eq!((out.sent, out.errors), (1, 0));
    assert!(!out.all_failed());
    let (status, tx_hash, _, attempts) = state(&db.pool, &live).await;
    assert_eq!((status.as_str(), attempts), ("sent", 0));
    chain
        .lock()
        .unwrap()
        .receipts
        .insert(tx_hash.unwrap(), "0x1");
    let out = up.run_pass(None).await.unwrap();
    assert_eq!((out.confirmed, out.errors), (1, 0));
    db.drop().await;
}

/// `expired` counts the sends that were missed: not a row queued after its credit expired, and
/// also when the pass fails later, since no other pass sees the closed rows.
#[tokio::test]
async fn only_revocations_queued_in_time_count_as_expired() {
    let Some(db) = OwnDatabase::create("revoke_expired_count").await else {
        return;
    };
    let (recorder, handle) = super::metrics_tests::recorder();
    let _local = dcl_metrics::set_default_local_recorder(&recorder);
    let counted =
        || super::metrics_tests::value(&handle, "credits_revocations_total{status=\"expired\"}");
    sqlx::query(
        "INSERT INTO credits.authorizations (id, address, usd_cents, amount_wei, status, expires_at) \
         VALUES ('expired', $1, 500, 1, 'consumed', timezone('UTC', now()) - interval '1 minute')",
    )
    .bind(MANAGER)
    .execute(&db.pool)
    .await
    .unwrap();
    let (in_time, late, live) = (credit_hash(0xe1), credit_hash(0xe2), credit_hash(0xe3));
    for hash in [&in_time, &late, &live] {
        enqueue(&db.pool, hash).await;
    }
    sqlx::query(
        "UPDATE credits.revocations SET authorization_id = 'expired', created_at = CASE \
             WHEN credit_hash = $1 THEN created_at - interval '2 minutes' ELSE created_at END \
         WHERE credit_hash IN ($1, $2)",
    )
    .bind(&in_time)
    .bind(&late)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query("ALTER TABLE shop.worker_progress RENAME TO hidden")
        .execute(&db.pool)
        .await
        .unwrap();
    let (url, _chain) = fake_chain().await;
    let revoker = revoker(&db.pool, &url, &random_key());
    assert!(revoker.run_pass(None).await.is_err());
    for hash in [&in_time, &late] {
        assert_eq!(state(&db.pool, hash).await.0, "failed");
    }
    assert_eq!(counted(), 1.0);

    sqlx::query("ALTER TABLE shop.hidden RENAME TO worker_progress")
        .execute(&db.pool)
        .await
        .unwrap();
    let out = revoker.run_pass(None).await.unwrap();
    assert_eq!((out.sent, out.expired), (1, 0));
    assert_eq!(counted(), 1.0);
    db.drop().await;
}

/// Closing expired rows is upkeep: when it fails, live revocations still go out.
#[tokio::test]
async fn a_failing_close_does_not_hold_back_live_revocations() {
    let Some(db) = OwnDatabase::create("revoke_close_fails").await else {
        return;
    };
    let hash = credit_hash(0xf4);
    enqueue(&db.pool, &hash).await;
    let expired = credit_hash(0xf5);
    enqueue(&db.pool, &expired).await;
    sqlx::query(
        "INSERT INTO credits.authorizations (id, address, usd_cents, amount_wei, status, expires_at) \
         VALUES ('expired', $1, 500, 1, 'consumed', timezone('UTC', now()) - interval '1 second')",
    )
    .bind(MANAGER)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE credits.revocations SET authorization_id = 'expired' WHERE credit_hash = $1",
    )
    .bind(&expired)
    .execute(&db.pool)
    .await
    .unwrap();
    sqlx::raw_sql(
        "CREATE FUNCTION credits.refuse_close() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN RAISE EXCEPTION 'close refused'; END; $$; \
         CREATE TRIGGER refuse_close BEFORE UPDATE ON credits.revocations FOR EACH ROW \
         WHEN (NEW.status = 'failed') EXECUTE FUNCTION credits.refuse_close()",
    )
    .execute(&db.pool)
    .await
    .unwrap();

    let (url, _chain) = fake_chain().await;
    let out = (revoker(&db.pool, &url, &random_key()).run_pass(None))
        .await
        .unwrap();
    assert_eq!(out.expired, 0);
    assert_eq!(state(&db.pool, &hash).await.0, "sent");
    db.drop().await;
}

/// `(last_error, dead_seen_at)` of a row.
async fn notes(pool: &sqlx::PgPool, hash: &str) -> (Option<String>, Option<chrono::NaiveDateTime>) {
    sqlx::query_as(
        "SELECT last_error, dead_seen_at FROM credits.revocations WHERE credit_hash = $1",
    )
    .bind(hash)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A send refused after its record (an unfunded relayer) leaves the row
/// `sent` with its bytes and the cause in `last_error`, spending no attempt;
/// the next step re-sends exactly those bytes.
#[tokio::test]
async fn a_recorded_send_that_fails_is_noted_and_resent_next_pass() {
    let Some(db) = OwnDatabase::create("revoke_send_fail").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let revoker = revoker(&db.pool, &url, &random_key());
    let hash = credit_hash(0xf6);
    enqueue(&db.pool, &hash).await;
    chain.lock().unwrap().refuse_sends = true;
    let pending = row(&hash, "pending", None, None);
    assert_eq!(revoker.step(&pending).await.unwrap(), RevocationStep::Error);
    assert!(chain.lock().unwrap().sent.is_empty());
    let (status, tx_hash, signed_tx, attempts) = state(&db.pool, &hash).await;
    assert_eq!((status.as_str(), attempts), ("sent", 0));
    let (tx_hash, signed_tx) = (tx_hash.unwrap(), signed_tx.unwrap());
    let (last_error, _) = notes(&db.pool, &hash).await;
    assert!(
        last_error
            .as_deref()
            .is_some_and(|e| e.contains("insufficient funds")),
        "the cause is on the row: {last_error:?}"
    );

    chain.lock().unwrap().refuse_sends = false;
    let sent = row(&hash, "sent", Some(&tx_hash), Some(&signed_tx));
    assert_eq!(revoker.step(&sent).await.unwrap(), RevocationStep::Nothing);
    assert_eq!(
        chain.lock().unwrap().sent,
        [signed_tx],
        "the recorded bytes go out"
    );
    assert_eq!(state(&db.pool, &hash).await.3, 0);
    db.drop().await;
}

/// Another transaction holds the recorded nonce at `latest` but not yet at
/// `finalized`: the step waits, noting why, with no dead look and no attempt.
#[tokio::test]
async fn a_send_waiting_for_finality_spends_no_attempt() {
    let Some(db) = OwnDatabase::create("revoke_finality").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let revoker = revoker(&db.pool, &url, &random_key());
    let hash = credit_hash(0xf7);
    enqueue(&db.pool, &hash).await;
    let pending = row(&hash, "pending", None, None);
    assert_eq!(revoker.step(&pending).await.unwrap(), RevocationStep::Sent);
    let (_, tx_hash, signed_tx, _) = state(&db.pool, &hash).await;
    let sent = row(&hash, "sent", tx_hash.as_deref(), signed_tx.as_deref());
    {
        let mut chain = chain.lock().unwrap();
        chain.count = 6;
        chain.finalized = Some(5);
        chain.unknown = true;
    }
    for _ in 0..3 {
        assert_eq!(revoker.step(&sent).await.unwrap(), RevocationStep::Error);
    }
    let (status, _, _, attempts) = state(&db.pool, &hash).await;
    assert_eq!((status.as_str(), attempts), ("sent", 0));
    let (last_error, dead_seen_at) = notes(&db.pool, &hash).await;
    assert!(last_error.is_some_and(|e| e.contains("not yet final")));
    assert!(dead_seen_at.is_none(), "not final, not dead");
    assert_eq!(
        chain.lock().unwrap().sent.len(),
        1,
        "nothing re-sent while waiting"
    );
    db.drop().await;
}

/// Recorded bytes that hash to another hash than the row's are never sent;
/// each look spends an attempt, so the row leaves the sweep at the limit.
#[tokio::test]
async fn recorded_bytes_of_another_hash_spend_attempts() {
    let Some(db) = OwnDatabase::create("revoke_mismatch").await else {
        return;
    };
    let (url, chain) = fake_chain().await;
    let revoker = revoker(&db.pool, &url, &random_key());
    let hash = credit_hash(0xf8);
    enqueue(&db.pool, &hash).await;
    let pending = row(&hash, "pending", None, None);
    assert_eq!(revoker.step(&pending).await.unwrap(), RevocationStep::Sent);
    let (_, _, signed_tx, _) = state(&db.pool, &hash).await;
    let other = format!("0x{}", "12".repeat(32));
    sqlx::query("UPDATE credits.revocations SET tx_hash = $2 WHERE credit_hash = $1")
        .bind(&hash)
        .bind(&other)
        .execute(&db.pool)
        .await
        .unwrap();
    let mismatched = row(&hash, "sent", Some(&other), signed_tx.as_deref());
    assert_eq!(
        revoker.step(&mismatched).await.unwrap(),
        RevocationStep::Error
    );
    assert_eq!(
        revoker.step(&mismatched).await.unwrap(),
        RevocationStep::Error
    );
    let (status, _, _, attempts) = state(&db.pool, &hash).await;
    assert_eq!((status.as_str(), attempts), ("sent", 2));
    let (last_error, _) = notes(&db.pool, &hash).await;
    assert!(last_error.is_some_and(|e| e.contains("not re-sending")));
    assert_eq!(
        chain.lock().unwrap().sent.len(),
        1,
        "the mismatched bytes are not re-sent"
    );
    db.drop().await;
}
