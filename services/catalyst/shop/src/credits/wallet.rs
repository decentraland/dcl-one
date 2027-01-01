//! The balance moves: the settlement's spend (earned first, reject-if-short
//! under the wallet lock, the outstanding authorizations counted against the
//! budget unless the credit still held its price) and revoke (paid first,
//! floored at zero, the shortfall reported). Every move writes its
//! `credits.ledger` rows in the same transaction as the balance update, from
//! the same NUMERIC values, filtered by a NUMERIC `> 0` predicate.
//!
//! Every earlier version of this decided in Rust with
//! `portion.parse::<f64>().unwrap_or(0.0) > 0.0` while the effect was applied
//! in NUMERIC. Those two disagree: PostgreSQL says `1e-400::numeric > 0` is
//! TRUE, `f64::from_str("1e-400")` is `0.0`. The balance moved, the row was
//! omitted, and reconcile diverged forever. Keeping the predicate inside the
//! INSERT makes that divergence unrepresentable.

use serde_json::json;
use sqlx::Row;

use super::errors::ApiError;
use super::money::CreditAmount;
use super::store::{AuditEntry, Credits, SYSTEM_ACTOR};
use crate::types::UsdCents;

/// A `revoke` audit row's detail: `base` plus what was charged back,
/// removed and left uncovered; `amount` is what was removed.
pub(crate) fn revoke_detail(
    base: &serde_json::Value,
    tx_ref: &str,
    charged_back: &str,
    removed: &str,
    shortfall: &str,
    reason: &str,
) -> serde_json::Value {
    let mut detail = base.clone();
    if let serde_json::Value::Object(map) = &mut detail {
        map.insert("txRef".into(), json!(tx_ref));
        map.insert("chargedBack".into(), json!(charged_back));
        map.insert("removed".into(), json!(removed));
        map.insert("shortfall".into(), json!(shortfall));
        map.insert("reason".into(), json!(reason));
        map.insert("amount".into(), json!(removed));
    }
    detail
}

#[derive(Debug, Clone)]
pub struct GrantOutcome {
    pub available: String,
    pub applied: String,
    pub replayed: bool,
}

const LEDGER_SPLIT_INSERT: &str = "INSERT INTO credits.ledger \
         (address, kind, amount, tx_ref, bucket, captcha_ok) \
     SELECT $1, $5, v.amount, $4, v.bucket, FALSE \
     FROM (VALUES ('earned'::text, $2::numeric), ('paid'::text, $3::numeric)) \
          AS v(bucket, amount) \
     WHERE v.amount > 0 \
     ORDER BY v.bucket";

/// The split plus its `ops.admin_audit` row in one statement, the ledger
/// rows naming the audit row: `$1` address, `$2` earned, `$3` paid, `$4`
/// tx_ref, `$5` kind, then `$6` action, `$7` actor, `$8` detail.
macro_rules! ledger_split_insert_with_audit_sql {
    () => {
        "WITH a AS ( \
             INSERT INTO ops.admin_audit (actor, domain, action, target, detail, result) \
             VALUES ($7, 'credits', $6, $1, $8, 'ok') RETURNING id \
         ) \
         INSERT INTO credits.ledger \
             (address, kind, amount, tx_ref, bucket, captcha_ok, admin_audit_id) \
         SELECT $1, $5, v.amount, $4, v.bucket, FALSE, a.id \
         FROM (VALUES ('earned'::text, $2::numeric), ('paid'::text, $3::numeric)) \
              AS v(bucket, amount), a \
         WHERE v.amount > 0"
    };
}
pub(crate) const LEDGER_SPLIT_INSERT_WITH_AUDIT: &str = ledger_split_insert_with_audit_sql!();

impl Credits {
    pub async fn balance(&self, address: &str) -> Result<String, ApiError> {
        let row = sqlx::query(
            "SELECT available::text AS available FROM credits.wallets WHERE address = $1",
        )
        .bind(address)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row
            .map(|r| r.get::<String, _>("available"))
            .unwrap_or_else(|| "0".to_string()))
    }

    /// The debit of a usage settlement: the credit was authorized and used on
    /// chain, so the operator's block, which refuses new pledges, does not
    /// hold it back. Nor do the wallet's other open pledges when the credit
    /// `was_held`: its price was set aside beside theirs. A debit that had no
    /// hold leaves them covered. A debit the balance refuses writes nothing.
    pub(crate) async fn settle_in_tx(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        address: &str,
        amount: &str,
        tx_ref: &str,
        idempotency_key: Option<&str>,
        was_held: bool,
    ) -> Result<GrantOutcome, ApiError> {
        let amount = CreditAmount::parse_non_negative(amount)?;
        if amount.is_zero() {
            let available: String = sqlx::query(
                "SELECT COALESCE((SELECT available::text FROM credits.wallets WHERE address = $1), '0') AS available",
            )
            .bind(address)
            .fetch_one(&mut **tx)
            .await?
            .get("available");
            return Ok(GrantOutcome {
                available,
                applied: amount.to_string(),
                replayed: false,
            });
        }
        let amount = amount.as_str();
        let current = sqlx::query(
            "SELECT available::text AS available, \
                    (available - COALESCE(( \
                         SELECT SUM(usd_cents) FROM credits.authorizations \
                         WHERE address = $1 AND status IN ('authorized', 'retired') AND NOT $4 \
                     ), 0)::numeric / $3::numeric >= $2::numeric) AS sufficient, \
                    LEAST(earned_available, $2::numeric)::text AS earned_spent, \
                    ($2::numeric - LEAST(earned_available, $2::numeric))::text AS paid_spent \
             FROM credits.wallets WHERE address = $1 FOR UPDATE",
        )
        .bind(address)
        .bind(amount)
        .bind(UsdCents::CENTS_PER_CREDIT)
        .bind(was_held)
        .fetch_optional(&mut **tx)
        .await?;

        let current = current.filter(|row| row.get("sufficient"));
        // The ledger may have this debit already, whatever is left.
        if current.is_none() {
            let made: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM credits.idempotency WHERE scope = 'spend' AND idempotency_key = $1)",
            )
            .bind(idempotency_key)
            .fetch_one(&mut **tx)
            .await?;
            if !made {
                return Err(ApiError::payment_required("insufficient credits balance"));
            }
        }
        if let Some(key) = idempotency_key {
            let claimed = sqlx::query(
                "INSERT INTO credits.idempotency \
                     (scope, idempotency_key, address, amount, available, tx_ref) \
                 VALUES ('spend', $1, $2, $3::numeric, 0, $4) \
                 ON CONFLICT (scope, idempotency_key) DO NOTHING \
                 RETURNING idempotency_key",
            )
            .bind(key)
            .bind(address)
            .bind(amount)
            .bind(tx_ref)
            .fetch_optional(&mut **tx)
            .await?
            .is_some();

            if !claimed {
                let prior = sqlx::query(
                    "SELECT available::text AS available, amount::text AS amount, \
                            (lower(address) = lower($2)) AS addr_match, \
                            (amount = $3::numeric) AS amount_match \
                     FROM credits.idempotency WHERE scope = 'spend' AND idempotency_key = $1",
                )
                .bind(key)
                .bind(address)
                .bind(amount)
                .fetch_one(&mut **tx)
                .await?;
                let addr_match: bool = prior.get("addr_match");
                let amount_match: bool = prior.get("amount_match");
                if !addr_match || !amount_match {
                    return Err(ApiError::conflict(
                        "idempotency key already used for a different spend (address/amount mismatch)",
                    ));
                }
                return Ok(GrantOutcome {
                    available: prior.get("available"),
                    applied: prior.get("amount"),
                    replayed: true,
                });
            }
        }

        let Some(current) = current else {
            return Err(ApiError::payment_required("insufficient credits balance"));
        };
        let earned_spent: String = current.get("earned_spent");
        let paid_spent: String = current.get("paid_spent");

        let row = sqlx::query(
            "UPDATE credits.wallets \
             SET available = available - $2::numeric, \
                 earned_available = earned_available - LEAST(earned_available, $2::numeric), \
                 updated_at = timezone('UTC', now()) \
             WHERE address = $1 \
             RETURNING available::text AS available",
        )
        .bind(address)
        .bind(amount)
        .fetch_one(&mut **tx)
        .await?;
        let available: String = row.get("available");

        sqlx::query(LEDGER_SPLIT_INSERT)
            .bind(address)
            .bind(&earned_spent)
            .bind(&paid_spent)
            .bind(tx_ref)
            .bind("spend")
            .execute(&mut **tx)
            .await?;

        if let Some(key) = idempotency_key {
            sqlx::query(
                "UPDATE credits.idempotency \
                 SET available = $2::numeric, applied = $3::numeric \
                 WHERE scope = 'spend' AND idempotency_key = $1",
            )
            .bind(key)
            .bind(&available)
            .bind(amount)
            .execute(&mut **tx)
            .await?;
        }

        Ok(GrantOutcome {
            available,
            applied: amount.to_string(),
            replayed: false,
        })
    }

    /// Remove credits from a wallet as the compensation for a REVERSED fiat
    /// payment (Stripe refund / dispute / chargeback). The balance floors at
    /// zero (the CHECKs make a negative one unrepresentable), what could not
    /// be clawed back is reported as `shortfall`, and the debit is split
    /// PAID-FIRST (a purchase grants paid credits, so a charged-back pack does
    /// not eat credits earned by playing) as `consume` rows so the signed
    /// ledger sum keeps matching.
    #[allow(
        clippy::too_many_arguments,
        reason = "the reversal's fields and its audit actor, each used once"
    )]
    pub(crate) async fn revoke_in_tx(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        address: &str,
        amount: &str,
        tx_ref: &str,
        reason: &str,
        detail: &serde_json::Value,
        actor: &str,
    ) -> Result<RevokeOutcome, ApiError> {
        let amount = CreditAmount::parse_positive(amount)?;
        let amount = amount.as_str();

        let before = sqlx::query(
            "SELECT available::text AS available, earned_available::text AS earned \
             FROM credits.wallets WHERE address = $1 FOR UPDATE",
        )
        .bind(address)
        .fetch_optional(&mut **tx)
        .await?;

        let Some(before) = before else {
            let mut detail = revoke_detail(detail, tx_ref, amount, "0", amount, reason);
            if let serde_json::Value::Object(map) = &mut detail {
                map.insert("walletRow".into(), json!("missing"));
            }
            Self::audit(
                &mut **tx,
                AuditEntry {
                    action: "revoke",
                    actor,
                    target: Some(address),
                    detail: &detail,
                },
            )
            .await?;
            sqlx::query(
                "INSERT INTO credits.wallets (address, is_blocked_for_claiming) VALUES ($1, true) \
                 ON CONFLICT (address) DO UPDATE SET is_blocked_for_claiming = true",
            )
            .bind(address)
            .execute(&mut **tx)
            .await?;
            tracing::error!(
                address = %address,
                tx_ref = %tx_ref,
                charged_back = %amount,
                "credits revoke found NO wallet row: the entire charge-back is an unrecovered loss; wallet blocked"
            );
            return Ok(RevokeOutcome {
                available: "0".to_string(),
                removed: "0".to_string(),
                paid_removed: "0".to_string(),
                earned_removed: "0".to_string(),
                shortfall: amount.to_string(),
                has_shortfall: true,
                uncovered: true,
                uncovered_amount: amount.to_string(),
            });
        };
        let available_before: String = before.get("available");
        let earned_before: String = before.get("earned");

        // A reversal the balance cannot cover, net of live pledges, blocks the
        // wallet from spending until an operator reviews it.
        let row = sqlx::query(
            "WITH held AS ( \
               SELECT COALESCE(SUM(usd_cents), 0)::numeric / $5::numeric AS credits \
               FROM credits.authorizations \
               WHERE address = $1 AND status IN ('authorized', 'retired') \
             ) \
             UPDATE credits.wallets \
             SET available = GREATEST(available - $2::numeric, 0), \
                 earned_available = LEAST(earned_available, GREATEST(available - $2::numeric, 0)), \
                 is_blocked_for_claiming = is_blocked_for_claiming OR $2::numeric > available - (SELECT credits FROM held), \
                 updated_at = timezone('UTC', now()) \
             WHERE address = $1 \
             RETURNING available::text AS available, \
                       ($3::numeric - available)::text AS removed, \
                       ($4::numeric - earned_available)::text AS earned_removed, \
                       (($3::numeric - available) - ($4::numeric - earned_available))::text AS paid_removed, \
                       GREATEST($2::numeric - ($3::numeric - available), 0)::text AS shortfall, \
                       ($2::numeric > $3::numeric - available) AS has_shortfall, \
                       ($2::numeric > $3::numeric - (SELECT credits FROM held)) AS uncovered, \
                       GREATEST($2::numeric - GREATEST($3::numeric - (SELECT credits FROM held), 0), 0)::text AS uncovered_amount",
        )
        .bind(address)
        .bind(amount)
        .bind(&available_before)
        .bind(&earned_before)
        .bind(UsdCents::CENTS_PER_CREDIT)
        .fetch_one(&mut **tx)
        .await?;
        // This reversal's own condition, not a block an operator set earlier.
        let blocked: bool = row.get("uncovered");
        if blocked {
            tracing::error!(address = %address, tx_ref = %tx_ref, "fiat reversal exceeds the unpledged balance: wallet blocked from spending credits");
            // This reversal relies on the block too: an earlier App Store refund no longer lifts it alone.
            sqlx::query(
                "UPDATE credits.iap_transactions SET raised_block = false WHERE address = $1 AND raised_block",
            )
            .bind(address)
            .execute(&mut **tx)
            .await?;
        }
        let available: String = row.get("available");
        let removed: String = row.get("removed");
        let earned_removed: String = row.get("earned_removed");
        let paid_removed: String = row.get("paid_removed");
        let shortfall: String = row.get("shortfall");
        let has_shortfall: bool = row.get("has_shortfall");
        let uncovered_amount: String = row.get("uncovered_amount");

        let mut detail = revoke_detail(detail, tx_ref, amount, &removed, &shortfall, reason);
        if let serde_json::Value::Object(map) = &mut detail {
            map.insert("blocked".into(), json!(blocked));
        }
        sqlx::query(LEDGER_SPLIT_INSERT_WITH_AUDIT)
            .bind(address)
            .bind(&earned_removed)
            .bind(&paid_removed)
            .bind(tx_ref)
            .bind("consume")
            .bind("revoke")
            .bind(actor)
            .bind(&detail)
            .execute(&mut **tx)
            .await?;

        Ok(RevokeOutcome {
            available,
            removed,
            paid_removed,
            earned_removed,
            shortfall,
            has_shortfall,
            uncovered: blocked,
            uncovered_amount,
        })
    }

    /// Puts back what a dispute's [`Self::revoke_in_tx`] removed once Stripe
    /// closes the dispute as won: each bucket gets back exactly what left it,
    /// so the balance and its earned share return to where the reversal found
    /// them; a shortfall the buyer had spent was never removed and is not
    /// added. The `grant` rows name a `restore` audit row. A claim block the
    /// reversal set stays for an operator to lift. Answers the new balance.
    pub(crate) async fn restore_in_tx(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        address: &str,
        paid: &str,
        earned: &str,
        tx_ref: &str,
        detail: &serde_json::Value,
    ) -> Result<String, ApiError> {
        let row = sqlx::query(
            "INSERT INTO credits.wallets (address, available, earned_available, has_started_program, updated_at) \
             VALUES ($1, $2::numeric + $3::numeric, $3::numeric, FALSE, timezone('UTC', now())) \
             ON CONFLICT (address) DO UPDATE \
                 SET available = credits.wallets.available + $2::numeric + $3::numeric, \
                     earned_available = credits.wallets.earned_available + $3::numeric, \
                     updated_at = timezone('UTC', now()) \
             RETURNING available::text AS available, ($2::numeric + $3::numeric)::text AS restored",
        )
        .bind(address)
        .bind(paid)
        .bind(earned)
        .fetch_one(&mut **tx)
        .await?;
        let available: String = row.get("available");
        let restored: String = row.get("restored");

        let mut detail = detail.clone();
        if let serde_json::Value::Object(map) = &mut detail {
            map.insert("txRef".into(), json!(tx_ref));
            map.insert("restoredPaid".into(), json!(paid));
            map.insert("restoredEarned".into(), json!(earned));
            map.insert("reason".into(), json!("stripe dispute won"));
            map.insert("amount".into(), json!(restored));
        }
        sqlx::query(LEDGER_SPLIT_INSERT_WITH_AUDIT)
            .bind(address)
            .bind(earned)
            .bind(paid)
            .bind(tx_ref)
            .bind("grant")
            .bind("restore")
            .bind(SYSTEM_ACTOR)
            .bind(&detail)
            .execute(&mut **tx)
            .await?;
        Ok(available)
    }
}

#[derive(Debug, Clone)]
pub struct RevokeOutcome {
    pub available: String,
    pub removed: String,
    /// `removed`, split by the bucket it left (paid first).
    pub paid_removed: String,
    pub earned_removed: String,
    /// Credits that could NOT be removed because the buyer had already spent
    /// them. Non-zero means an unrecovered loss; callers must log it loudly.
    pub shortfall: String,
    /// Whether `shortfall` is strictly positive, decided by PostgreSQL in
    /// NUMERIC (the text form may render as "0.00").
    pub has_shortfall: bool,
    /// The reversal exceeds the balance net of live pledges: the wallet was blocked.
    pub uncovered: bool,
    /// How much of the reversal the balance net of live pledges could not cover.
    pub uncovered_amount: String,
}
