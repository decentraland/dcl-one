//! The broker reconciler: a periodic pass over the unsettled
//! rows of the two NAME ledgers on the NAMEs chain (bounded, durable sweeps
//! in `id` order, `LIMIT 100`, older than two minutes as of the pass clock)
//! that reads their receipts and moves them to the status the receipt
//! implies. NAME transfers recorded with their signed bytes are re-sent from
//! them first, and released once they provably can never mine
//! (`super::recorded`).

use std::sync::Arc;

use chrono::NaiveDateTime;
use sqlx::Row;
use tokio_util::sync::CancellationToken;

use super::calls::PurchaseMode;
use super::recorded::{self, Ledger, Recheck};
use crate::evm::signer::{DirectSigner, ReceiptOutcome};
use crate::evm::{State, now};
use crate::jobs::JobContext;

const DUE_BATCH: i64 = 100;
const SETTLE_GRACE_SECS: i64 = 120;

/// The status a NAME buy's receipt moves it to: a buy is one transaction,
/// so a `sent` buy is `confirmed` or `reverted` by its receipt.
pub fn next_broker_status(current: &str, outcome: ReceiptOutcome) -> Option<&'static str> {
    match (current, outcome) {
        ("sent", ReceiptOutcome::Confirmed) => Some("confirmed"),
        ("sent", ReceiptOutcome::Reverted) => Some("reverted"),
        _ => None,
    }
}

fn due_before(pass_clock: NaiveDateTime) -> NaiveDateTime {
    pass_clock - chrono::Duration::seconds(SETTLE_GRACE_SECS)
}

// Only these local ledgers can reach the SQL identifiers below.
async fn receipt_batch(
    pool: &sqlx::PgPool,
    ledger: &'static str,
    chain: i64,
    pass_clock: NaiveDateTime,
) -> sqlx::Result<Vec<sqlx::postgres::PgRow>> {
    let (columns, predicate) = match ledger {
        "broker_purchases" => (
            "id, idempotency_key, status, mode, tx_hash",
            "status = 'sent'",
        ),
        "name_transfers" => ("id, tx_hash, signed_tx", "status = 'sent'"),
        _ => unreachable!("receipt ledger is a local constant"),
    };
    let mut sweep = crate::worker_progress::Sweep::begin(pool, ledger, chain).await?;
    let mut rows = Vec::new();
    for _ in 0..2 {
        if sweep.position >= sweep.ceiling {
            sweep.position = 0;
            sweep.ceiling = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "SELECT COALESCE(max(id), 0) FROM shop.{ledger} WHERE {predicate} AND chain_id = $1 AND updated_at < $2"
            ))).bind(chain).bind(due_before(pass_clock)).fetch_one(&mut *sweep.tx).await?;
        }
        rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT {columns} FROM shop.{ledger} WHERE {predicate} AND chain_id = $1 AND updated_at < $2 AND id > $3 AND id <= $4 ORDER BY id LIMIT $5"
        ))).bind(chain).bind(due_before(pass_clock)).bind(sweep.position).bind(sweep.ceiling).bind(DUE_BATCH)
            .fetch_all(&mut *sweep.tx).await?;
        if let Some(last) = rows.last() {
            sweep.position = last.get("id");
            break;
        }
        // Completed/deleted rows can exhaust a cohort before its ceiling.
        sweep.position = sweep.ceiling;
    }
    // Reserve the page before RPCs so a blocked prefix cannot starve the tail.
    // A handoff retries unfinished rows when this ledger wraps its sweep.
    sweep.commit().await?;
    Ok(rows)
}

#[cfg(test)]
pub(crate) async fn reconcile_once(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
) -> Result<u64, sqlx::Error> {
    reconcile_purchases(state, signer, pass_clock, &CancellationToken::new()).await
}

async fn reconcile_purchases(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
    cancel: &CancellationToken,
) -> Result<u64, sqlx::Error> {
    let rows = receipt_batch(
        &state.pool,
        "broker_purchases",
        crate::types::chain_id_column(signer.chain_id())?,
        pass_clock,
    )
    .await?;

    let mut advanced = 0u64;
    for r in rows {
        if cancel.is_cancelled() {
            break;
        }
        let key: Option<String> = r.get("idempotency_key");
        let status: String = r.get("status");
        let mode_raw: String = r.get("mode");
        let tx_hash: Option<String> = r.get("tx_hash");
        let Some(key) = key else { continue };
        if PurchaseMode::from_db_str(&mode_raw).is_none() {
            tracing::warn!(idempotency_key = %key, mode = %mode_raw, "reconcile: not a NAME buy; skipping row");
            continue;
        }
        let Some(hash) = tx_hash.clone() else {
            continue;
        };
        let Some(receipt) = cancel
            .run_until_cancelled(signer.fetch_receipt_once(&hash))
            .await
        else {
            break;
        };
        let outcome = match receipt {
            Ok((o, _)) => o,
            Err(e) => {
                tracing::warn!(idempotency_key = %key, error = %e, "reconcile: receipt poll failed; will retry on a later sweep");
                continue;
            }
        };
        if let Some(new_status) = next_broker_status(&status, outcome)
            && advance_broker(&state.pool, &key, &status, new_status, tx_hash.as_deref()).await?
        {
            advanced += 1;
            tracing::info!(idempotency_key = %key, from = %status, to = %new_status, tx_hash = %hash, "reconcile: broker buy advanced from receipt");
        }
    }
    Ok(advanced)
}

/// Moves a NAME buy from the status this pass read to the one its receipt
/// implies, only while the row still names the transaction the receipt was
/// read for. A buy released as dead and sent again under the same key holds a
/// new transaction in the same status: the old one's receipt is not its
/// outcome. `false` when the row moved on.
async fn advance_broker(
    pool: &sqlx::PgPool,
    key: &str,
    from: &str,
    to: &str,
    tx_hash: Option<&str>,
) -> sqlx::Result<bool> {
    let moved = sqlx::query(
        "UPDATE shop.broker_purchases SET status = $2, updated_at = timezone('UTC', now()) \
         WHERE idempotency_key = $1 AND status = $3 AND tx_hash IS NOT DISTINCT FROM $4",
    )
    .bind(key)
    .bind(to)
    .bind(from)
    .bind(tx_hash)
    .execute(pool)
    .await?;
    Ok(moved.rows_affected() > 0)
}

#[cfg(test)]
pub(crate) async fn reconcile_name_transfers_once(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
) -> Result<u64, sqlx::Error> {
    reconcile_recorded_once(
        state,
        signer,
        Ledger::NameTransfers,
        pass_clock,
        &CancellationToken::new(),
    )
    .await
}

/// Settles the due `sent` rows of a one-leg ledger. A row recorded with its
/// signed bytes is first re-sent from them ([`recorded::recheck`]): one that
/// can never mine is released after two dead looks. Every
/// transition is fenced on the row still holding the transaction this pass
/// read, so an overlapping pass or a re-armed claim is never overwritten.
async fn reconcile_recorded_once(
    state: &State,
    signer: &DirectSigner,
    ledger: Ledger,
    pass_clock: NaiveDateTime,
    cancel: &CancellationToken,
) -> Result<u64, sqlx::Error> {
    let name = match ledger {
        Ledger::NameTransfers => "name_transfers",
    };
    let rows = receipt_batch(
        &state.pool,
        name,
        crate::types::chain_id_column(signer.chain_id())?,
        pass_clock,
    )
    .await?;

    let mut advanced = 0u64;
    for r in rows {
        if cancel.is_cancelled() {
            break;
        }
        let id: i64 = r.get("id");
        let hash: Option<String> = r.get("tx_hash");
        let raw: Option<String> = r.get("signed_tx");
        let Some(hash) = hash else { continue };
        if let Some(raw) = raw.as_deref() {
            // Let a started same-byte resend finish its nonce bookkeeping.
            // Only the read-only receipt lookup can be interrupted mid-RPC.
            match recorded::recheck(&state.pool, signer, ledger, id, &hash, raw).await {
                Ok(Recheck::Alive) => {}
                Ok(Recheck::Released) => {
                    advanced += 1;
                    continue;
                }
                Ok(look) => {
                    tracing::warn!(ledger = name, row_id = id, tx_hash = %hash, ?look, "reconcile: recorded transaction not settled this pass");
                    continue;
                }
                Err(e) => {
                    tracing::warn!(ledger = name, row_id = id, tx_hash = %hash, error = %e, "reconcile: re-send of the recorded transaction failed; will retry on a later sweep");
                    continue;
                }
            }
        }
        let Some(receipt) = cancel
            .run_until_cancelled(signer.fetch_receipt_once(&hash))
            .await
        else {
            break;
        };
        let outcome = match receipt {
            Ok((o, _)) => o,
            Err(e) => {
                tracing::warn!(ledger = name, row_id = id, error = %e, "reconcile: receipt poll failed; will retry on a later sweep");
                continue;
            }
        };
        let new_status = match outcome {
            ReceiptOutcome::Confirmed => "confirmed",
            ReceiptOutcome::Reverted => "reverted",
            ReceiptOutcome::Pending => continue,
        };
        if recorded::settle(&state.pool, ledger, id, &hash, new_status).await? {
            advanced += 1;
            tracing::info!(ledger = name, row_id = id, to = %new_status, tx_hash = %hash, "reconcile: settled from receipt");
        }
    }
    Ok(advanced)
}

/// A new row after this read is eligible on the next pass. Keep the
/// strict grace period and chain filter in sync with receipt_batch.
async fn due_ledgers(
    pool: &sqlx::PgPool,
    chain: i64,
    pass_clock: NaiveDateTime,
) -> sqlx::Result<(bool, bool)> {
    sqlx::query_as(
        "SELECT EXISTS(SELECT FROM shop.broker_purchases WHERE status='sent' AND chain_id=$1 AND updated_at < $2),
                EXISTS(SELECT FROM shop.name_transfers WHERE status='sent' AND chain_id=$1 AND updated_at < $2)",
    )
    .bind(chain).bind(due_before(pass_clock)).fetch_one(pool).await
}

/// A pending receipt stays due for the next sweep. Never use the interactive
/// receipt wait here, since one pending hash would delay every following row.
async fn reconcile_ledgers(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
    ctx: &JobContext,
) -> anyhow::Result<u64> {
    let mut advanced = 0;
    let (purchases, transfers) = ctx
        .interruptible(due_ledgers(
            &state.pool,
            crate::types::chain_id_column(signer.chain_id())?,
            pass_clock,
        ))
        .await??;
    let cancel = &ctx.cancel;
    if purchases && !cancel.is_cancelled() {
        advanced += reconcile_purchases(state, signer, pass_clock, cancel).await?;
    }
    if transfers && !cancel.is_cancelled() {
        advanced +=
            reconcile_recorded_once(state, signer, Ledger::NameTransfers, pass_clock, cancel)
                .await?;
    }
    Ok(advanced)
}

/// One pass of the `broker-reconcile` job: the NAMEs chain signer settles
/// the NAME buys and transfers.
pub async fn run_pass(state: &Arc<State>, ctx: &JobContext) -> anyhow::Result<()> {
    let Some(signer) = state.eth_signer.as_ref() else {
        return Ok(());
    };
    let advanced = reconcile_ledgers(state, signer, now(), ctx).await?;
    // A started resend must finish even when its owner loses the lease.
    if ctx.is_cancelled() {
        return Err(std::io::Error::from(std::io::ErrorKind::Interrupted).into());
    }
    if advanced > 0 {
        tracing::info!(advanced, "broker reconcile pass");
    }
    ctx.progress(format!("advanced {advanced} rows"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A buy released as dead and sent again keeps its key and its status
    /// with a new transaction: the receipt of the one it replaced settles
    /// nothing.
    #[tokio::test]
    async fn a_receipt_of_a_replaced_transaction_does_not_move_the_buy() {
        let Some(db) = crate::test_db::OwnDatabase::create("broker_receipt_fence").await else {
            return;
        };
        sqlx::query(
            "INSERT INTO shop.broker_purchases \
             (idempotency_key, collection, escrow_address, price_wei, chain_id, mode, status, tx_hash) VALUES \
             ('buy', '0x00', '0x00', 0, 1, 'name-mint', 'sent', '0xnew')",
        )
        .execute(&db.pool)
        .await
        .unwrap();
        let status = async |key: &str| -> String {
            sqlx::query_scalar(
                "SELECT status FROM shop.broker_purchases WHERE idempotency_key = $1",
            )
            .bind(key)
            .fetch_one(&db.pool)
            .await
            .unwrap()
        };
        let advance = async |key: &str, from: &str, to: &str, tx: &str| {
            advance_broker(&db.pool, key, from, to, Some(tx))
                .await
                .unwrap()
        };

        assert!(!advance("buy", "sent", "reverted", "0xold").await);
        assert_eq!(status("buy").await, "sent");
        assert!(advance("buy", "sent", "confirmed", "0xnew").await);
        assert_eq!(status("buy").await, "confirmed");
        // The status moved on: the same receipt read by an overlapping pass.
        assert!(!advance("buy", "sent", "confirmed", "0xnew").await);
        db.drop().await;
    }

    /// A row left by a retired purchase mode (`primary`, `secondary` or
    /// `trade`) is logged and skipped: it keeps its status, and the NAME buy
    /// after it in the same sweep still settles from its receipt.
    #[tokio::test]
    async fn a_row_of_a_retired_mode_is_skipped_and_the_sweep_goes_on() {
        use alloy_primitives::{Address, Bytes};
        use alloy_signer_local::PrivateKeySigner;
        use std::time::Duration;

        let Some(db) = crate::test_db::OwnDatabase::create("broker_retired_mode").await else {
            return;
        };
        let (_chain, url) = crate::evm::fake_chain::FakeChain::new(137).spawn().await;
        let rpc = Arc::new(crate::evm::chain::ChainComponent::new(
            crate::http::Outbound::for_tests(),
            &url,
            Duration::from_secs(5),
        ));
        let signer = DirectSigner::new(
            rpc,
            &hex::encode(PrivateKeySigner::random().to_bytes()),
            137,
            1_000_000,
            Duration::from_millis(10),
            Duration::from_millis(200),
        )
        .unwrap();
        let mined = signer
            .send_direct_call(Address::repeat_byte(0x11), Bytes::from_static(&[1]))
            .await
            .unwrap();
        for (key, mode) in [("left-over", "primary"), ("name", "name-mint")] {
            sqlx::query(
                "INSERT INTO shop.broker_purchases \
                 (idempotency_key, collection, escrow_address, price_wei, chain_id, mode, status, tx_hash, updated_at) VALUES \
                 ($1, '0x00', '0x00', 0, 137, $2, 'sent', $3, timezone('UTC', now()) - interval '1 hour')",
            )
            .bind(key)
            .bind(mode)
            .bind(&mined)
            .execute(&db.pool)
            .await
            .unwrap();
        }
        let state = State::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::evm::Settings::for_tests(),
        )
        .unwrap();

        assert_eq!(reconcile_once(&state, &signer, now()).await.unwrap(), 1);
        let status = async |key: &str| -> String {
            sqlx::query_scalar(
                "SELECT status FROM shop.broker_purchases WHERE idempotency_key = $1",
            )
            .bind(key)
            .fetch_one(&db.pool)
            .await
            .unwrap()
        };
        assert_eq!(status("left-over").await, "sent");
        assert_eq!(status("name").await, "confirmed");
        db.drop().await;
    }

    async fn receipt_context(jobs: &crate::jobs::Jobs) -> JobContext {
        let (tx, rx) = tokio::sync::oneshot::channel();
        jobs.spawn("broker-reconcile", move |ctx| async move {
            let _ = tx.send(ctx);
            Ok(())
        });
        rx.await.unwrap()
    }

    #[tokio::test]
    async fn after_interruption_the_successor_reaches_the_tail_then_retries_the_unfinished_page() {
        use alloy_signer_local::PrivateKeySigner;
        use axum::{Json, Router, routing::post};
        use serde_json::{Value, json};
        use std::time::Duration;

        let Some(db) = crate::test_db::OwnDatabase::create("receipt_handoff").await else {
            return;
        };
        let pending = format!("0x{:064x}", 1);
        let mined = format!("0x{:064x}", 2);
        let transfer = format!("0x{:064x}", 3);
        let tail = format!("0x{:064x}", 4);
        for (key, hash) in [("pending", &pending), ("mined", &mined)] {
            sqlx::query(
                "INSERT INTO shop.broker_purchases
                 (idempotency_key, collection, escrow_address, price_wei, chain_id, mode, status, tx_hash, updated_at)
                 VALUES ($1, '0x00', '0x00', 0, 137, 'name-mint', 'sent', $2, timezone('UTC', now()) - interval '1 hour')",
            ).bind(key).bind(hash).execute(&db.pool).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO shop.name_transfers
             (idempotency_key, registrar, token_id, from_address, to_address, chain_id, status, tx_hash, updated_at)
             VALUES ('sent', '0x00', '7', '0x00', '0x00', 137, 'sent', $1, timezone('UTC', now()) - interval '1 hour')",
        ).bind(&transfer).execute(&db.pool).await.unwrap();

        // Fill the first page with rows without a hash. Only the first two
        // and the row beyond the page boundary require a receipt lookup.
        sqlx::query(
            "INSERT INTO shop.broker_purchases
             (idempotency_key, collection, escrow_address, price_wei, chain_id, mode, status, tx_hash, updated_at)
             SELECT 'padding-' || n, '0x00', '0x00', 0, 137, 'name-mint', 'sent',
                    CASE WHEN n = $1::bigint + 1 THEN $2::text END, timezone('UTC', now()) - interval '1 hour'
             FROM generate_series(3::bigint, $1::bigint + 1) n ORDER BY n",
        ).bind(DUE_BATCH).bind(&tail).execute(&db.pool).await.unwrap();

        // Interrupt the first holder while it is waiting for the RPC response.
        let jobs = crate::jobs::Jobs::new();
        let lost = receipt_context(&jobs).await;
        let (calls, mut received) = tokio::sync::mpsc::unbounded_channel();
        let cancel = lost.cancel.clone();
        let first_hash = pending.clone();
        let rpc = post(move |Json(request): Json<Value>| {
            let cancel = cancel.clone();
            let calls = calls.clone();
            let first_hash = first_hash.clone();
            async move {
                assert_eq!(request["method"], "eth_getTransactionReceipt");
                let hash = request["params"][0].as_str().unwrap();
                calls.send(hash.to_owned()).unwrap();
                if !cancel.is_cancelled() {
                    cancel.cancel();
                    std::future::pending::<()>().await;
                }
                let result = if hash == first_hash {
                    Value::Null
                } else {
                    json!({"status":"0x1"})
                };
                Json(json!({"jsonrpc":"2.0", "id":request["id"], "result":result}))
            }
        });
        let app = Router::new().route("/", rpc);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let signer = DirectSigner::new(
            Arc::new(crate::evm::chain::ChainComponent::new(
                crate::http::Outbound::for_tests(),
                &url,
                Duration::from_secs(60),
            )),
            &hex::encode(PrivateKeySigner::random().to_bytes()),
            137,
            1_000_000,
            Duration::from_millis(10),
            Duration::from_secs(60),
        )
        .unwrap();
        let state = State::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::evm::Settings::for_tests(),
        )
        .unwrap();
        let clock = now();
        tokio::time::timeout(Duration::from_secs(10), async {
            assert_eq!(
                reconcile_ledgers(&state, &signer, clock, &lost)
                    .await
                    .unwrap(),
                0
            );
            assert_eq!(received.try_recv().unwrap(), pending);
            assert!(received.is_empty());
            let successor = receipt_context(&jobs).await;
            assert_eq!(
                reconcile_ledgers(&state, &signer, clock, &successor)
                    .await
                    .unwrap(),
                2
            );
            for expected in [tail, transfer] {
                assert_eq!(received.try_recv().unwrap(), expected);
            }
            assert!(received.is_empty());
            // Only after wrapping does the successor revisit the interrupted
            // request and the ready purchase that followed it on the first page.
            assert_eq!(
                reconcile_ledgers(&state, &signer, clock, &successor)
                    .await
                    .unwrap(),
                1
            );
            for expected in [pending, mined] {
                assert_eq!(received.try_recv().unwrap(), expected);
            }
            assert!(received.is_empty());
            assert_eq!(
                due_ledgers(&db.pool, 137, clock).await.unwrap(),
                (true, false)
            );
        })
        .await
        .unwrap();
        server.abort();
        db.drop().await;
    }

    #[tokio::test]
    async fn lease_loss_during_a_signed_resend_finishes_bookkeeping_before_handoff() {
        use alloy_primitives::{Address, Bytes};
        use alloy_signer_local::PrivateKeySigner;
        use std::time::Duration;

        let Some(db) = crate::test_db::OwnDatabase::create("resend_handoff").await else {
            return;
        };
        let (chain, url) = crate::evm::fake_chain::FakeChain::new(137).spawn().await;
        let signer = DirectSigner::new(
            Arc::new(crate::evm::chain::ChainComponent::new(
                crate::http::Outbound::for_tests(),
                &url,
                Duration::from_secs(30),
            )),
            &hex::encode(PrivateKeySigner::random().to_bytes()),
            137,
            1_000_000,
            Duration::from_millis(10),
            Duration::from_secs(30),
        )
        .unwrap()
        .with_nonce_lock(db.pool.clone());
        let state = State::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::evm::Settings::for_tests(),
        )
        .unwrap();

        // Stop after recording a real signed transaction, before its first send.
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = signer
            .send_direct_call_recorded(
                Address::repeat_byte(0x11),
                Bytes::new(),
                |signed| async move {
                    let _ = tx.send(signed);
                    Err(crate::evm::errors::ApiError::Internal(
                        "stop before broadcast".into(),
                    ))
                },
            )
            .await;
        let signed = rx.await.unwrap();
        sqlx::query(
            "INSERT INTO shop.name_transfers
             (idempotency_key, registrar, token_id, from_address, to_address, chain_id, status, tx_hash, signed_tx, dead_seen_at, updated_at)
             VALUES ('sent', '0x00', '7', '0x00', '0x00', 137, 'sent', $1, $2,
                     timezone('UTC', now()), timezone('UTC', now()) - interval '1 hour')",
        ).bind(&signed.hash).bind(&signed.raw).execute(&db.pool).await.unwrap();
        let clock = now();
        let lost = CancellationToken::new();
        chain.stall_next_sends(1);
        tokio::time::timeout(Duration::from_secs(10), async {
            let pass = reconcile_recorded_once(&state, &signer, Ledger::NameTransfers, clock, &lost);
            tokio::pin!(pass);
            tokio::select! {
                result = &mut pass => panic!("the broadcast must still be in flight: {result:?}"),
                () = async {
                    while chain.stalled() == 0 {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                } => {}
            }
            lost.cancel();
            chain.lose_stalled();
            assert_eq!(pass.await.unwrap(), 0);
            // A completed recheck clears the old dead look even on a lost
            // response. Cancelling the resend itself would strand this mark.
            let recorded: (String, String, bool) = sqlx::query_as(
                "SELECT tx_hash, signed_tx, dead_seen_at IS NULL FROM shop.name_transfers WHERE status='sent'"
            ).fetch_one(&db.pool).await.unwrap();
            assert_eq!(recorded, (signed.hash, signed.raw, true));
            assert_eq!(reconcile_name_transfers_once(&state, &signer, clock).await.unwrap(), 1);
            let mined = chain.mined();
            assert_eq!(mined.len(), 1);
            assert_eq!(format!("{:#x}", mined[0].hash), recorded.0);
            assert!(chain.violations().is_empty());
        }).await.expect("the signer and its nonce lock must be available after handoff");
        db.drop().await;
    }

    #[tokio::test]
    async fn receipt_sweeps_resume_and_retry_a_blocked_prefix() {
        let Some(db) = crate::test_db::OwnDatabase::create("receipt_sweeps").await else {
            return;
        };
        let clock = chrono::Utc::now().naive_utc();
        assert_eq!(
            due_ledgers(&db.pool, 137, clock).await.unwrap(),
            (false, false)
        );
        for (ledger, insert) in [
            (
                "broker_purchases",
                "INSERT INTO shop.broker_purchases (collection, escrow_address, price_wei, chain_id, mode, status, updated_at) SELECT '0x00', '0x00', 0, 137, 'name-mint', 'sent', timezone('UTC', now()) - interval '1 hour' FROM generate_series(1, 101)",
            ),
            (
                "name_transfers",
                "INSERT INTO shop.name_transfers (idempotency_key, registrar, token_id, from_address, to_address, chain_id, status, updated_at) SELECT 'transfer-' || n, '0x00', n::text, '0x00', '0x00', 137, 'sent', timezone('UTC', now()) - interval '1 hour' FROM generate_series(1, 101) n",
            ),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(insert))
                .execute(&db.pool)
                .await
                .unwrap();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE shop.{ledger} SET tx_hash = 'ready' WHERE id = 101"
            )))
            .execute(&db.pool)
            .await
            .unwrap();
            assert_eq!(
                due_ledgers(&db.pool, 1, clock).await.unwrap(),
                (false, false)
            );
            let flags = due_ledgers(&db.pool, 137, clock).await.unwrap();
            assert!(if ledger == "broker_purchases" {
                flags.0
            } else {
                flags.1
            });
            let first = receipt_batch(&db.pool, ledger, 137, clock).await.unwrap();
            assert_eq!(first.len(), 100);
            // Simulate a crash after selection: no outcome is written. A fresh
            // call reads persisted progress and reaches the ready tail.
            let tail = receipt_batch(&db.pool, ledger, 137, clock).await.unwrap();
            assert_eq!(tail.len(), 1);
            assert_eq!(tail[0].get::<String, _>("tx_hash"), "ready");
            assert!(
                receipt_batch(&db.pool, ledger, 1, clock)
                    .await
                    .unwrap()
                    .is_empty()
            );
            let retry = receipt_batch(&db.pool, ledger, 137, clock).await.unwrap();
            assert_eq!(retry[0].get::<i64, _>("id"), 1);
            // Temporarily make a prefix row ineligible; it is rediscovered
            // after becoming due again, without changing its durable identity.
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE shop.{ledger} SET updated_at = $1 WHERE id = 1"
            )))
            .bind(clock)
            .execute(&db.pool)
            .await
            .unwrap();
            assert_eq!(
                receipt_batch(&db.pool, ledger, 137, clock).await.unwrap()[0].get::<i64, _>("id"),
                101
            );
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "UPDATE shop.{ledger} SET updated_at = $1 WHERE id = 1"
            )))
            .bind(clock - chrono::Duration::hours(1))
            .execute(&db.pool)
            .await
            .unwrap();
            assert_eq!(
                receipt_batch(&db.pool, ledger, 137, clock).await.unwrap()[0].get::<i64, _>("id"),
                1
            );
        }
        db.drop().await;
    }

    #[test]
    fn a_name_buy_settles_from_its_one_receipt() {
        assert_eq!(
            next_broker_status("sent", ReceiptOutcome::Confirmed),
            Some("confirmed")
        );
        assert_eq!(
            next_broker_status("sent", ReceiptOutcome::Reverted),
            Some("reverted")
        );
        assert_eq!(next_broker_status("sent", ReceiptOutcome::Pending), None);
        assert_eq!(
            next_broker_status("confirmed", ReceiptOutcome::Confirmed),
            None
        );
    }

    #[test]
    fn the_due_set_is_two_minutes_behind_the_pass_clock() {
        let clock = chrono::DateTime::from_timestamp(1_700_000_000, 0)
            .unwrap()
            .naive_utc();
        assert_eq!((clock - due_before(clock)).num_seconds(), 120);
    }
}
