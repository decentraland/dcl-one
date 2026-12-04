//! The broker reconciler: a `jobs::spawn_periodic` pass over the unsettled
//! rows of the three ledgers (bounded, durable sweeps in `id` order,
//! `LIMIT 100`, older than two minutes as of the pass clock) that reads
//! their receipts and moves them to the status the receipt implies. Escrow
//! actions and NAME transfers recorded with their signed bytes are re-sent
//! from them first, and released once they provably can never mine
//! (`super::recorded`). An escrow reclaim released that way is sent again
//! by the same job, while it has fewer than
//! [`MAX_RELEASED_RECLAIM_TXS`] released transactions. Keyless escrow actions
//! left `pending` with nothing recorded, which no claim can take over, are
//! marked `error`.

use std::sync::Arc;

use chrono::NaiveDateTime;
use sqlx::Row;

use super::calls::PurchaseMode;
use super::claims::RECORDED_PENDING_TAKEOVER_SECS;
use super::recorded::{self, Ledger, Recheck};
use crate::evm::signer::{DirectSigner, ReceiptOutcome};
use crate::evm::{State, now};
use crate::jobs::JobContext;

const DUE_BATCH: i64 = 100;
const SETTLE_GRACE_SECS: i64 = 120;

pub fn next_broker_status(
    current: &str,
    mode: PurchaseMode,
    outcome: ReceiptOutcome,
) -> Option<&'static str> {
    match (current, outcome) {
        ("sent", ReceiptOutcome::Confirmed) if mode.has_forward_leg() => Some("bought"),
        ("sent", ReceiptOutcome::Confirmed) => Some("confirmed"),
        ("sent", ReceiptOutcome::Reverted) => Some("reverted"),
        ("forwarding", ReceiptOutcome::Confirmed) => Some("confirmed"),
        ("forwarding", ReceiptOutcome::Reverted) => Some("reverted"),
        _ => None,
    }
}

fn pollable_hash(
    status: &str,
    tx_hash: Option<&str>,
    forward_tx_hash: Option<&str>,
) -> Option<String> {
    match status {
        "sent" => tx_hash.map(str::to_string),
        "forwarding" => forward_tx_hash.map(str::to_string),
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
            "id, idempotency_key, status, mode, tx_hash, forward_tx_hash",
            "status IN ('sent', 'forwarding')",
        ),
        "name_transfers" => ("id, tx_hash, signed_tx", "status = 'sent'"),
        "escrow_actions" => (
            "id, tx_hash, signed_tx",
            "status = 'sent' AND tx_hash IS NOT NULL",
        ),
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
    sweep.commit().await?;
    Ok(rows)
}

pub async fn reconcile_once(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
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
        let key: Option<String> = r.get("idempotency_key");
        let status: String = r.get("status");
        let mode_raw: String = r.get("mode");
        let tx_hash: Option<String> = r.get("tx_hash");
        let forward_tx_hash: Option<String> = r.get("forward_tx_hash");
        let Some(key) = key else { continue };
        let Some(mode) = PurchaseMode::from_db_str(&mode_raw) else {
            tracing::warn!(idempotency_key = %key, mode = %mode_raw, "reconcile: unknown purchase mode; skipping row");
            continue;
        };
        let Some(hash) = pollable_hash(&status, tx_hash.as_deref(), forward_tx_hash.as_deref())
        else {
            continue;
        };
        let outcome = match signer.await_receipt(&hash).await {
            Ok(o) => o,
            Err(e) => {
                tracing::warn!(idempotency_key = %key, error = %e, "reconcile: receipt poll failed; will retry next tick");
                continue;
            }
        };
        if let Some(new_status) = next_broker_status(&status, mode, outcome)
            && advance_broker(
                &state.pool,
                &key,
                &status,
                new_status,
                tx_hash.as_deref(),
                forward_tx_hash.as_deref(),
            )
            .await?
        {
            advanced += 1;
            tracing::info!(idempotency_key = %key, from = %status, to = %new_status, tx_hash = %hash, "reconcile: broker buy advanced from receipt");
        }
    }
    Ok(advanced)
}

/// Moves a broker buy from the status this pass read to the one its receipt
/// implies, only while the row still names the transactions the receipt was
/// read for. A buy released as dead and sent again under the same key holds a
/// new transaction in the same status: the old one's receipt (a revert, which
/// would open a refund beside the live buy) is not its outcome. `false` when
/// the row moved on.
async fn advance_broker(
    pool: &sqlx::PgPool,
    key: &str,
    from: &str,
    to: &str,
    tx_hash: Option<&str>,
    forward_tx_hash: Option<&str>,
) -> sqlx::Result<bool> {
    let moved = sqlx::query(
        "UPDATE shop.broker_purchases SET status = $2, updated_at = timezone('UTC', now()) \
         WHERE idempotency_key = $1 AND status = $3 \
           AND tx_hash IS NOT DISTINCT FROM $4 AND forward_tx_hash IS NOT DISTINCT FROM $5",
    )
    .bind(key)
    .bind(to)
    .bind(from)
    .bind(tx_hash)
    .bind(forward_tx_hash)
    .execute(pool)
    .await?;
    Ok(moved.rows_affected() > 0)
}

pub async fn reconcile_name_transfers_once(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
) -> Result<u64, sqlx::Error> {
    reconcile_recorded_once(state, signer, Ledger::NameTransfers, pass_clock).await
}

/// Marks `error` the stale keyless escrow actions, sends again the escrow
/// reclaims released as dead, then settles the due `sent` escrow actions.
/// The retry runs before the settling sweep, so a reclaim released by this
/// pass's sweep is retried by the next one. A failure of the keyless sweep
/// or of the retry is logged and never stops the settling sweep.
pub async fn reconcile_escrow_actions_once(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
) -> Result<u64, sqlx::Error> {
    let chain = crate::types::chain_id_column(signer.chain_id())?;
    // A failure here only delays the sweep to the next pass; the receipt
    // reconciliation below still runs.
    let failed = fail_stale_keyless_escrow_actions(&state.pool, chain)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "reconcile: stale keyless escrow sweep failed; will retry next tick");
            0
        });
    let retried = retry_dead_reclaims(state, signer, pass_clock).await;
    Ok(failed
        + retried
        + reconcile_recorded_once(state, signer, Ledger::EscrowActions, pass_clock).await?)
}

/// The most transactions one escrow reclaim may have released as dead (its
/// `released_tx_hashes`, counted over the row's whole life: the first send,
/// every reconciler retry and every admin re-arm) for the reconciler to
/// still send it again. With 3, the reconciler sends a reclaim at most twice
/// after its first send was released; from then on it is an operator's
/// (`DATABASE.md`, "Recorded escrow actions and NAME transfers").
pub(crate) const MAX_RELEASED_RECLAIM_TXS: i32 = 3;

/// The predicate of `shop.escrow_actions_dead_reclaim_idx`: reclaims whose
/// last transaction was released as dead, `error` or re-armed `pending`. A
/// reclaim that failed before its record is also `error`, but has no
/// released hash; its caller retries it.
const DEAD_RECLAIM: &str = "action = 'reclaim' AND status IN ('error', 'pending') \
     AND cardinality(released_tx_hashes) > 0";

/// Which [`DEAD_RECLAIM`] rows the reconciler may re-arm (`$7` the takeover
/// delay in seconds): an `error` one, or a `write_ahead` one left `pending`
/// with nothing recorded for longer than [`RECORDED_PENDING_TAKEOVER_SECS`]
/// on the database clock. That `pending` is a re-arm (the reconciler's, the
/// admin reclaim's or a caller's) whose claimant stopped before its record,
/// so nothing was sent; with a key that no caller retries, only the
/// reconciler takes it over. A row kept from before `write_ahead` may have
/// been sent before its record and is never taken over.
const REARMABLE_RECLAIM: &str = "(status = 'error' \
     OR (status = 'pending' AND write_ahead AND tx_hash IS NULL \
         AND updated_at < timezone('UTC', now()) - make_interval(secs => $7)))";

/// The reclaims released as dead that the reconciler sends again, besides
/// [`DEAD_RECLAIM`] (`$1` the cap, `$2` the age bound in days):
/// - fewer than [`MAX_RELEASED_RECLAIM_TXS`] released transactions;
/// - not stopped with the released transactions it holds
///   (`retry_released_count`): the reconciler's last retry had its gas
///   estimate reverted with the item no longer in escrow (`ownerOf` names
///   another owner), and is not tried again until another transaction is
///   released;
/// - claimed at most [`recorded::DEAD_RELEASE_MAX_AGE_DAYS`] ago by the
///   database clock (`created_at`; a released row has no `recorded_at`), so
///   an old reclaim is never sent long after it was asked for;
/// - an admin grant reclaim (key `admin:reclaim:{escrow_ref}`) only once its
///   grant (the newest `shop.usage_grants` row with that `escrow_ref`) is
///   `revoked`. The admin reclaim revokes the grant and refunds the line
///   only after its send returns; a send that timed out after its record
///   left the grant `active`, and the operator's retry of that call, which
///   also revokes and refunds, sends it.
const RETRYABLE_RECLAIM: &str = "cardinality(released_tx_hashes) < $1 \
     AND retry_released_count IS DISTINCT FROM cardinality(released_tx_hashes) \
     AND created_at >= timezone('UTC', now()) - make_interval(days => $2) \
     AND (idempotency_key IS NULL OR NOT starts_with(idempotency_key, 'admin:reclaim:') \
          OR (SELECT g.status FROM shop.usage_grants g \
              WHERE g.escrow_ref = substring(idempotency_key FROM 15) \
              ORDER BY g.id DESC LIMIT 1) = 'revoked')";

/// A reclaim released as dead, as one pass read it.
#[derive(Debug, sqlx::FromRow)]
pub(crate) struct DeadReclaim {
    pub(crate) id: i64,
    collection: Option<String>,
    token_id: Option<String>,
    escrow_address: Option<String>,
    pub(crate) updated_at: NaiveDateTime,
}

/// Sends again each escrow reclaim the reconciler released as dead
/// (`recorded::recheck`) that [`REARMABLE_RECLAIM`] and
/// [`RETRYABLE_RECLAIM`] admit, taking over one whose re-arm stopped before
/// its record. A released
/// reclaim's item is still in escrow, and nothing else sends it again: the
/// admin reclaim does only when an operator calls it, and a reclaim sent
/// without a key has no caller to retry it.
///
/// The row is re-armed as its own claim ([`rearm_dead_reclaim`]) and sent by
/// [`recorded::send_recorded`], which first restores a released transaction
/// that mined after all. Nothing is re-armed while the operator has paused
/// broadcasting (read before each row). Only rows naming the configured
/// escrow are selected, so rows naming another one never fill the batch;
/// they are counted and logged when their count changes. A row whose
/// columns do not parse is logged and left alone. Errors are logged; the
/// count of reclaims sent is returned.
async fn retry_dead_reclaims(
    state: &State,
    signer: &DirectSigner,
    pass_clock: NaiveDateTime,
) -> u64 {
    let Some(escrow) = state.settings.landiler_escrow_address.as_deref() else {
        return 0;
    };
    let Ok(escrow) = super::calls::parse_address("LANDILER_ESCROW_ADDRESS", escrow) else {
        tracing::error!(
            "reconcile: LANDILER_ESCROW_ADDRESS is not a valid address; reclaims released as dead are not sent again"
        );
        return 0;
    };
    let escrow_hex = format!("{escrow:#x}");
    let chain: i64 = match crate::types::chain_id_column(signer.chain_id()) {
        Ok(chain) => chain,
        Err(e) => {
            tracing::error!(error = %e, "reconcile: the signer's chain id does not fit; reclaims released as dead are not sent again");
            return 0;
        }
    };
    report_foreign_reclaims(&state.pool, chain, &escrow_hex).await;
    let rows = match dead_reclaims(&state.pool, chain, &escrow_hex, pass_clock).await {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(error = %e, "reconcile: reading the reclaims released as dead failed; will retry next tick");
            return 0;
        }
    };

    let mut retried = 0u64;
    for row in rows {
        let call = match reclaim_call(&row, escrow) {
            Ok(call) => call,
            Err(why) => {
                tracing::error!(row_id = row.id, reason = %why, "reconcile: reclaim released as dead is not sent again; reconcile it manually");
                continue;
            }
        };
        match state.relayer_control.read().await {
            Ok(control) if control.enabled => {}
            Ok(_) => {
                tracing::warn!("reconcile: broadcasting is paused; reclaims released as dead wait");
                break;
            }
            Err(e) => {
                tracing::warn!(error = %e, "reconcile: relayer toggle unreadable; reclaims released as dead wait");
                break;
            }
        }
        // Every check that can refuse is above: once re-armed, the row is
        // left only through `send_recorded`, which records the transaction
        // or marks the row `error` again.
        let claimed_at = match rearm_dead_reclaim(&state.pool, &row).await {
            Ok(Some(claimed_at)) => claimed_at,
            Ok(None) => continue,
            Err(e) => {
                tracing::warn!(row_id = row.id, error = %e, "reconcile: re-arming a reclaim released as dead failed; will retry next tick");
                continue;
            }
        };
        match recorded::send_recorded(
            &state.pool,
            signer,
            Ledger::EscrowActions,
            row.id,
            claimed_at,
            call,
        )
        .await
        {
            Ok(tx_hash) => {
                retried += 1;
                tracing::warn!(row_id = row.id, tx_hash = %tx_hash, "reconcile: reclaim released as dead sent again");
            }
            Err(e) => report_failed_retry(&state.pool, signer, &row, escrow, claimed_at, &e).await,
        }
    }
    retried
}

/// The due reclaims released as dead on the signer's chain, oldest first.
async fn dead_reclaims(
    pool: &sqlx::PgPool,
    chain: i64,
    escrow_hex: &str,
    pass_clock: NaiveDateTime,
) -> Result<Vec<DeadReclaim>, sqlx::Error> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT id, collection, token_id, escrow_address, updated_at \
         FROM shop.escrow_actions \
         WHERE {DEAD_RECLAIM} AND {REARMABLE_RECLAIM} AND {RETRYABLE_RECLAIM} \
           AND chain_id = $3 AND lower(escrow_address) = $4 AND updated_at < $5 \
         ORDER BY id LIMIT $6"
    )))
    .bind(MAX_RELEASED_RECLAIM_TXS)
    .bind(recorded::DEAD_RELEASE_MAX_AGE_DAYS)
    .bind(chain)
    .bind(escrow_hex)
    .bind(due_before(pass_clock))
    .bind(DUE_BATCH)
    .bind(f64::from(RECORDED_PENDING_TAKEOVER_SECS))
    .fetch_all(pool)
    .await
}

/// The number of otherwise retryable reclaims released as dead that name
/// another escrow than the configured one, by chain id, as this process last
/// logged it. It lives in process memory only: each replica, and each
/// restart, logs the current count once.
static FOREIGN_RECLAIMS_LOGGED: std::sync::Mutex<std::collections::BTreeMap<i64, i64>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

/// Logs the reclaims released as dead that name another escrow than the
/// configured one: the retry never selects them (a reclaim is sent only to
/// the configured escrow), so they are an operator's. Logged when their
/// count changes in this process, not on every pass.
async fn report_foreign_reclaims(pool: &sqlx::PgPool, chain: i64, escrow_hex: &str) {
    let count: Result<i64, sqlx::Error> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT count(*) FROM shop.escrow_actions \
         WHERE {DEAD_RECLAIM} AND status = 'error' AND {RETRYABLE_RECLAIM} \
           AND chain_id = $3 AND lower(escrow_address) IS DISTINCT FROM $4"
    )))
    .bind(MAX_RELEASED_RECLAIM_TXS)
    .bind(recorded::DEAD_RELEASE_MAX_AGE_DAYS)
    .bind(chain)
    .bind(escrow_hex)
    .fetch_one(pool)
    .await;
    match count {
        Ok(count) => {
            let logged = FOREIGN_RECLAIMS_LOGGED
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(chain, count)
                .unwrap_or(0);
            if count > 0 && count != logged {
                tracing::error!(count, chain, escrow = %escrow_hex, "reconcile: reclaims released as dead name another escrow than the configured one; they are not sent again (DATABASE.md, reclaims left in escrow)");
            }
        }
        Err(e) => {
            tracing::warn!(error = %e, "reconcile: counting reclaims released as dead for another escrow failed");
        }
    }
}

/// Logs a retry that did not send, and stops retrying a reclaim whose
/// gas estimate reverted once the item is no longer in escrow (for instance,
/// it left by another path), so the reclaim is an operator's.
///
/// A revert alone does not tell why: a paused escrow or a relayer it no
/// longer authorizes reverts every reclaim alike. So the stop is written
/// only when the collection's `ownerOf` answers an owner other than the
/// escrow. While the escrow still owns the item, or `ownerOf` cannot be read
/// or reverts, the row stays retryable and the cause is logged as an error.
/// Any other failure (an RPC or transport error, the nonce lock, fees, a
/// released hash's receipt lookup) also leaves the row retryable after the
/// settle grace.
///
/// The stop sets `retry_released_count` to the row's released transactions,
/// fenced on the row still being the `error` this claim's failure left
/// (`updated_at` at or after the claim time). A crash after the failure mark
/// and before the stop costs one more retry, whose estimate reverts again. A
/// crash between the re-arm and the record leaves the row `pending` with no
/// `tx_hash`, which the next pass past [`RECORDED_PENDING_TAKEOVER_SECS`]
/// takes over.
async fn report_failed_retry(
    pool: &sqlx::PgPool,
    signer: &DirectSigner,
    row: &DeadReclaim,
    escrow: alloy_primitives::Address,
    claimed_at: NaiveDateTime,
    error: &crate::evm::errors::ApiError,
) {
    let id = row.id;
    if !matches!(error, crate::evm::errors::ApiError::RelayReverted(_)) {
        tracing::warn!(row_id = id, error = %error, "reconcile: reclaim released as dead not sent by this pass; it is retried after the settle grace, or its recorded transaction is re-sent by the sweep");
        return;
    }
    match escrowed_item_owner(signer, row).await {
        Ok(owner) if owner != escrow => {}
        Ok(_) => {
            tracing::error!(row_id = id, error = %error, "reconcile: the gas estimate of a reclaim released as dead reverted though the escrow still owns the item (is the escrow paused, or the relayer no longer authorized?); it is retried after the settle grace");
            return;
        }
        Err(why) => {
            tracing::error!(row_id = id, error = %error, reason = %why, "reconcile: the gas estimate of a reclaim released as dead reverted and the item's owner is unknown; it is retried after the settle grace");
            return;
        }
    }
    let stopped: Result<Option<i64>, sqlx::Error> = sqlx::query_scalar(
        "UPDATE shop.escrow_actions \
         SET retry_released_count = cardinality(released_tx_hashes), \
             updated_at = timezone('UTC', now()) \
         WHERE id = $1 AND status = 'error' AND tx_hash IS NULL AND updated_at >= $2 \
         RETURNING id",
    )
    .bind(id)
    .bind(claimed_at)
    .fetch_optional(pool)
    .await;
    match stopped {
        Ok(Some(_)) => {
            tracing::error!(row_id = id, error = %error, "reconcile: the gas estimate of a reclaim released as dead reverted and the item is no longer in escrow; it is not sent again automatically (DATABASE.md, reclaims left in escrow)");
        }
        Ok(None) => {
            tracing::warn!(row_id = id, error = %error, "reconcile: the gas estimate of a reclaim released as dead reverted, but the row moved on");
        }
        Err(e) => {
            tracing::warn!(row_id = id, error = %error, db_error = %e, "reconcile: the gas estimate of a reclaim released as dead reverted; recording the stop failed, so it is tried again");
        }
    }
}

mod erc721_abi {
    alloy_sol_types::sol! {
        function ownerOf(uint256 tokenId) external view returns (address);
    }
}

/// The current owner of the row's item: the collection's `ownerOf` on the
/// signer's chain. A revert, an unreadable answer or an RPC error is an
/// error.
async fn escrowed_item_owner(
    signer: &DirectSigner,
    row: &DeadReclaim,
) -> Result<alloy_primitives::Address, String> {
    use alloy_sol_types::SolCall;
    let (Some(collection), Some(token_id)) = (row.collection.as_deref(), row.token_id.as_deref())
    else {
        return Err("the row lacks its collection or token".into());
    };
    let collection =
        super::calls::parse_address("collection", collection).map_err(|e| e.to_string())?;
    let token_id = super::calls::parse_token_id(token_id).map_err(|e| e.to_string())?;
    let data = erc721_abi::ownerOfCall { tokenId: token_id }.abi_encode();
    match signer.chain().call_view(collection, data).await {
        Ok(Some(bytes)) => erc721_abi::ownerOfCall::abi_decode_returns(&bytes)
            .map_err(|e| format!("ownerOf answered undecodable bytes: {e}")),
        Ok(None) => Err("ownerOf reverted".into()),
        Err(e) => Err(format!("ownerOf failed: {e}")),
    }
}

/// Why the reconciler will not send a released reclaim again, if it will
/// not: logged once, when the reclaim is released (`recorded::release_dead`).
/// A row naming another escrow is reported by the retry itself.
pub(crate) async fn reclaim_not_retried(
    pool: &sqlx::PgPool,
    id: i64,
) -> Result<Option<String>, sqlx::Error> {
    let reason: Option<Option<String>> = sqlx::query_scalar(
        "SELECT CASE \
           WHEN cardinality(released_tx_hashes) >= $1 \
             THEN 'it holds the most released transactions the reconciler retries' \
           WHEN created_at < timezone('UTC', now()) - make_interval(days => $2) \
             THEN 'it was claimed longer ago than the reconciler retries' \
           WHEN starts_with(idempotency_key, 'admin:reclaim:') \
                AND (SELECT g.status FROM shop.usage_grants g \
                     WHERE g.escrow_ref = substring(idempotency_key FROM 15) \
                     ORDER BY g.id DESC LIMIT 1) IS DISTINCT FROM 'revoked' \
             THEN 'its admin grant reclaim waits for the operator: the grant is not revoked' \
         END \
         FROM shop.escrow_actions WHERE id = $3",
    )
    .bind(MAX_RELEASED_RECLAIM_TXS)
    .bind(recorded::DEAD_RELEASE_MAX_AGE_DAYS)
    .bind(id)
    .fetch_optional(pool)
    .await?;
    Ok(reason.flatten())
}

/// The reclaim call the row describes, if it still names the configured
/// escrow.
fn reclaim_call(
    row: &DeadReclaim,
    escrow: alloy_primitives::Address,
) -> Result<super::calls::BrokerCall, String> {
    use super::calls::{build_reclaim, parse_address, parse_token_id};
    let (Some(collection), Some(token_id), Some(row_escrow)) = (
        row.collection.as_deref(),
        row.token_id.as_deref(),
        row.escrow_address.as_deref(),
    ) else {
        return Err("the row lacks its collection, token or escrow".into());
    };
    let row_escrow = parse_address("escrow", row_escrow).map_err(|e| e.to_string())?;
    if row_escrow != escrow {
        return Err(format!(
            "the row names escrow {row_escrow:#x}, not the configured {escrow:#x}"
        ));
    }
    let collection = parse_address("collection", collection).map_err(|e| e.to_string())?;
    let token_id = parse_token_id(token_id).map_err(|e| e.to_string())?;
    Ok(build_reclaim(escrow, collection, token_id))
}

/// Re-arms a reclaim released as dead for this pass to send, as a claim of
/// its key does: an `error` row, or a stale `write_ahead` `pending` one
/// ([`REARMABLE_RECLAIM`]), to `pending` with `write_ahead` set and a new
/// claim time, the database clock's, returned by the statement. That stamp
/// fences the record and the failure mark of [`recorded::send_recorded`].
///
/// Fenced on the row still holding nothing recorded and the `updated_at`
/// this pass read, in `error` or in a `write_ahead` `pending`. Every write to
/// the columns [`RETRYABLE_RECLAIM`] and [`REARMABLE_RECLAIM`] read changes
/// `updated_at` too (a claim or re-arm stamps it, a release appends a hash,
/// a stop after a reverted estimate sets the count, a restore removes a
/// hash; the grant's `revoked` is final and `created_at` never changes), so
/// the row is still the one this pass admitted. Of two overlapping passes,
/// or a pass and a claim of the key (the admin reclaim or the caller, whose
/// re-arm and takeover are fenced the same way), exactly one re-arms it; the
/// others change nothing. A claimant taken over while it was still signing
/// fails its record on the new stamp and broadcasts nothing.
pub(crate) async fn rearm_dead_reclaim(
    pool: &sqlx::PgPool,
    row: &DeadReclaim,
) -> Result<Option<NaiveDateTime>, sqlx::Error> {
    sqlx::query_scalar(
        "UPDATE shop.escrow_actions SET status = 'pending', write_ahead = true, \
           updated_at = timezone('UTC', now()) \
         WHERE id = $1 AND tx_hash IS NULL AND updated_at = $2 \
           AND (status = 'error' OR (status = 'pending' AND write_ahead)) \
         RETURNING updated_at",
    )
    .bind(row.id)
    .bind(row.updated_at)
    .fetch_optional(pool)
    .await
}

/// Marks `error` the keyless escrow actions (`idempotency_key IS NULL`) left
/// `pending` with no recorded transaction for longer than
/// [`RECORDED_PENDING_TAKEOVER_SECS`] on the database clock, which stamped
/// their insert: their caller stopped
/// before recording, so nothing was sent, and with no key no claim can ever
/// take them over. Only `write_ahead` rows: one kept from before that rule may
/// have been sent before its record. Fenced like the record, so a caller
/// still signing then records and sends nothing. At most [`DUE_BATCH`] rows
/// per pass, through `escrow_actions_keyless_pending_idx`.
async fn fail_stale_keyless_escrow_actions(
    pool: &sqlx::PgPool,
    chain: i64,
) -> Result<u64, sqlx::Error> {
    let failed = sqlx::query(
        "UPDATE shop.escrow_actions SET status = 'error', updated_at = timezone('UTC', now()) \
         WHERE id IN (\
           SELECT id FROM shop.escrow_actions \
           WHERE status = 'pending' AND idempotency_key IS NULL AND write_ahead AND tx_hash IS NULL \
             AND chain_id = $1 AND updated_at < timezone('UTC', now()) - make_interval(secs => $2) \
           ORDER BY id LIMIT $3) \
           AND status = 'pending' AND idempotency_key IS NULL AND write_ahead AND tx_hash IS NULL \
           AND updated_at < timezone('UTC', now()) - make_interval(secs => $2)",
    )
    .bind(chain)
    .bind(f64::from(RECORDED_PENDING_TAKEOVER_SECS))
    .bind(DUE_BATCH)
    .execute(pool)
    .await?
    .rows_affected();
    if failed > 0 {
        tracing::warn!(
            failed,
            "reconcile: keyless escrow actions left pending with nothing recorded marked 'error'"
        );
    }
    Ok(failed)
}

/// Settles the due `sent` rows of a one-leg ledger. A row recorded with its
/// signed bytes is first re-sent from them ([`recorded::recheck`]): one that
/// can never mine is released after two dead looks (for an escrow release,
/// with its usage grant put back to `active` so it is released again). Every
/// transition is fenced on the row still holding the transaction this pass
/// read, so an overlapping pass or a re-armed claim is never overwritten.
async fn reconcile_recorded_once(
    state: &State,
    signer: &DirectSigner,
    ledger: Ledger,
    pass_clock: NaiveDateTime,
) -> Result<u64, sqlx::Error> {
    let name = match ledger {
        Ledger::NameTransfers => "name_transfers",
        Ledger::EscrowActions => "escrow_actions",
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
        let id: i64 = r.get("id");
        let hash: Option<String> = r.get("tx_hash");
        let raw: Option<String> = r.get("signed_tx");
        let Some(hash) = hash else { continue };
        if let Some(raw) = raw.as_deref() {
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
                    tracing::warn!(ledger = name, row_id = id, tx_hash = %hash, error = %e, "reconcile: re-send of the recorded transaction failed; will retry next tick");
                    continue;
                }
            }
        }
        let outcome = match signer.await_receipt(&hash).await {
            Ok(o) => o,
            Err(e) => {
                tracing::warn!(ledger = name, row_id = id, error = %e, "reconcile: receipt poll failed; will retry next tick");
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

/// One pass of the `broker-reconcile` job: the Polygon signer settles buys
/// and escrow actions, the Ethereum signer settles NAME buys and transfers.
pub async fn run_pass(state: &Arc<State>, ctx: &JobContext) -> anyhow::Result<()> {
    let pass_clock = now();
    let mut advanced = 0u64;
    if let Some(signer) = state.transaction.direct_signer() {
        advanced += reconcile_once(state, signer, pass_clock).await?;
        advanced += reconcile_escrow_actions_once(state, signer, pass_clock).await?;
    }
    if let Some(signer) = state.eth_signer.as_ref() {
        advanced += reconcile_once(state, signer, pass_clock).await?;
        advanced += reconcile_name_transfers_once(state, signer, pass_clock).await?;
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
             (idempotency_key, collection, escrow_address, price_wei, chain_id, mode, status, tx_hash, forward_tx_hash) VALUES \
             ('buy', '0x00', '0x00', 0, 137, 'primary', 'sent', '0xnew', NULL), \
             ('forward', '0x00', '0x00', 0, 137, 'primary', 'forwarding', '0xbuy', '0xnew-forward')",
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
        let advance = async |key: &str, from: &str, to: &str, tx: &str, forward: Option<&str>| {
            advance_broker(&db.pool, key, from, to, Some(tx), forward)
                .await
                .unwrap()
        };

        assert!(!advance("buy", "sent", "reverted", "0xold", None).await);
        assert_eq!(status("buy").await, "sent");
        assert!(advance("buy", "sent", "confirmed", "0xnew", None).await);
        assert_eq!(status("buy").await, "confirmed");
        // The status moved on: the same receipt read by an overlapping pass.
        assert!(!advance("buy", "sent", "confirmed", "0xnew", None).await);

        assert!(
            !advance(
                "forward",
                "forwarding",
                "reverted",
                "0xbuy",
                Some("0xold-forward")
            )
            .await
        );
        assert!(!advance("forward", "forwarding", "reverted", "0xbuy", None).await);
        assert_eq!(status("forward").await, "forwarding");
        assert!(
            advance(
                "forward",
                "forwarding",
                "confirmed",
                "0xbuy",
                Some("0xnew-forward")
            )
            .await
        );
        assert_eq!(status("forward").await, "confirmed");
        db.drop().await;
    }

    #[tokio::test]
    async fn receipt_sweeps_resume_and_retry_a_blocked_prefix() {
        let Some(db) = crate::test_db::OwnDatabase::create("receipt_sweeps").await else {
            return;
        };
        let clock = chrono::Utc::now().naive_utc();
        for (ledger, insert) in [
            (
                "broker_purchases",
                "INSERT INTO shop.broker_purchases (collection, escrow_address, price_wei, chain_id, mode, updated_at) SELECT '0x00', '0x00', 0, 137, 'primary', timezone('UTC', now()) - interval '1 hour' FROM generate_series(1, 101)",
            ),
            (
                "name_transfers",
                "INSERT INTO shop.name_transfers (idempotency_key, registrar, token_id, from_address, to_address, chain_id, status, updated_at) SELECT 'transfer-' || n, '0x00', n::text, '0x00', '0x00', 137, 'sent', timezone('UTC', now()) - interval '1 hour' FROM generate_series(1, 101) n",
            ),
            (
                "escrow_actions",
                "INSERT INTO shop.escrow_actions (action, chain_id, tx_hash, updated_at) SELECT 'release', 137, 'pending-' || n, timezone('UTC', now()) - interval '1 hour' FROM generate_series(1, 101) n",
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
    fn status_transitions_are_correct() {
        use PurchaseMode::{Primary, Secondary};
        assert_eq!(
            next_broker_status("sent", Secondary, ReceiptOutcome::Confirmed),
            Some("bought")
        );
        assert_eq!(
            next_broker_status("sent", Primary, ReceiptOutcome::Reverted),
            Some("reverted")
        );
        assert_eq!(
            next_broker_status("forwarding", Primary, ReceiptOutcome::Confirmed),
            Some("confirmed")
        );
        assert_eq!(
            next_broker_status("forwarding", Secondary, ReceiptOutcome::Reverted),
            Some("reverted")
        );
        assert_eq!(
            next_broker_status("sent", Primary, ReceiptOutcome::Pending),
            None
        );
        assert_eq!(
            next_broker_status("forwarding", Secondary, ReceiptOutcome::Pending),
            None
        );
        assert_eq!(
            next_broker_status("confirmed", Secondary, ReceiptOutcome::Confirmed),
            None
        );
        assert_eq!(
            next_broker_status("bought", Primary, ReceiptOutcome::Confirmed),
            None
        );
    }

    #[test]
    fn name_modes_confirm_straight_from_sent() {
        use PurchaseMode::{NameMint, NameSecondary};
        assert_eq!(
            next_broker_status("sent", NameMint, ReceiptOutcome::Confirmed),
            Some("confirmed")
        );
        assert_eq!(
            next_broker_status("sent", NameSecondary, ReceiptOutcome::Confirmed),
            Some("confirmed")
        );
        assert_eq!(
            next_broker_status("sent", NameMint, ReceiptOutcome::Reverted),
            Some("reverted")
        );
        assert_eq!(
            next_broker_status("sent", NameSecondary, ReceiptOutcome::Pending),
            None
        );
    }

    #[test]
    fn pollable_hash_picks_the_right_tx() {
        assert_eq!(
            pollable_hash("sent", Some("0xbuy"), Some("0xfwd")),
            Some("0xbuy".to_string())
        );
        assert_eq!(
            pollable_hash("forwarding", Some("0xbuy"), Some("0xfwd")),
            Some("0xfwd".to_string())
        );
        assert_eq!(pollable_hash("sent", None, Some("0xfwd")), None);
        assert_eq!(pollable_hash("bought", Some("0xbuy"), None), None);
    }

    #[test]
    fn the_due_set_is_two_minutes_behind_the_pass_clock() {
        let clock = chrono::DateTime::from_timestamp(1_700_000_000, 0)
            .unwrap()
            .naive_utc();
        assert_eq!((clock - due_before(clock)).num_seconds(), 120);
    }
}
