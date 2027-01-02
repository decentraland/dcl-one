//! `/admin/reconcile`: the invariants the ledger design rests on, asserted
//! in SQL. `available` and `earned_available` must equal the signed ledger
//! sums per wallet (a `FULL OUTER JOIN` of the per-address sums against
//! `credits.wallets`), and paid purchases (Stripe and App Store) must equal the
//! granted `purchase` rows. Drift is reported and logged as an error; nothing
//! here changes the ledger to fit a balance.
//!
//! The CreditUsed pass ([`super::State::reconcile_report`]): the full fold
//! of the usage index (`usage::fold` over every indexed log, not just the
//! incremental range the job folds), so a debit the job could not make is
//! retried and every pledge still unpaid is listed (`consumed: false`);
//! `creditUsageIndex` says `unavailable` (not configured), `not_ready` or
//! `ready`, and `writes_disabled` when `OPS_WRITES_ENABLED` is off (the
//! fold debits the ledger, so it does not run). Nor does it run while a use
//! stored without the time that prices it cannot get it from the chain:
//! `creditUsageError` says why, and the ledger checks are still reported.

use serde::Serialize;
use sqlx::Row;

use super::errors::ApiError;
use super::store::Credits;

#[derive(Debug, Serialize)]
pub struct LedgerBalanceDiff {
    pub address: String,
    #[serde(rename = "ledgerSum")]
    pub ledger_sum: String,
    pub available: String,
}

#[derive(Debug, Serialize)]
pub struct PurchaseGrantDiff {
    pub address: String,
    #[serde(rename = "paidCredits")]
    pub paid_credits: String,
    #[serde(rename = "grantedCredits")]
    pub granted_credits: String,
}

#[derive(Debug, Serialize)]
pub struct CreditUsageDiff {
    #[serde(rename = "creditId")]
    pub credit_id: String,
    pub address: String,
    pub debited: String,
    pub consumed: bool,
    pub replayed: bool,
    #[serde(rename = "newBalance")]
    pub new_balance: String,
    /// `purchase` (the group's charged cents, with any headroom its first use
    /// consumed that was debited with it), `remainder` (a later use of the
    /// same credit), `deferred` (an earlier use of the credit is not settled
    /// yet; a pass covering it settles both in order) or `headroom` (the full
    /// pass's retry of headroom a settled purchase still owed).
    pub kind: String,
}

#[derive(Debug, Serialize)]
pub struct ReconcileReport {
    pub ok: bool,
    #[serde(rename = "ledgerBalanceMismatches")]
    pub ledger_balance_mismatches: Vec<LedgerBalanceDiff>,
    #[serde(rename = "earnedBalanceMismatches")]
    pub earned_balance_mismatches: Vec<LedgerBalanceDiff>,
    #[serde(rename = "purchaseGrantMismatches")]
    pub purchase_grant_mismatches: Vec<PurchaseGrantDiff>,
    #[serde(rename = "creditUsagesReconciled")]
    pub credit_usages_reconciled: Vec<CreditUsageDiff>,
    /// `unavailable` | `not_ready` | `ready` | `writes_disabled` (the CreditUsed index).
    #[serde(rename = "creditUsageIndex")]
    pub credit_usage_index: &'static str,
    /// Why no CreditUsed log was settled, when the chain could not be read.
    #[serde(rename = "creditUsageError", skip_serializing_if = "Option::is_none")]
    pub credit_usage_error: Option<String>,
}

const RECONCILE_LIMIT: i64 = 500;

impl Credits {
    pub async fn reconcile(&self) -> Result<ReconcileReport, ApiError> {
        let (ledger_balance_mismatches, earned_balance_mismatches, purchase_grant_mismatches) = tokio::try_join!(
            self.reconcile_ledger_balance(),
            self.reconcile_earned_balance(),
            self.reconcile_purchase_grant(),
        )?;

        if !ledger_balance_mismatches.is_empty() {
            tracing::error!(
                invariant = "ledger_sum==available",
                count = ledger_balance_mismatches.len(),
                addresses = ?ledger_balance_mismatches.iter().map(|d| d.address.as_str()).collect::<Vec<_>>(),
                "RECONCILE ALERT: signed credits.ledger sum does not equal credits.wallets.available"
            );
        }
        if !earned_balance_mismatches.is_empty() {
            tracing::error!(
                invariant = "earned_ledger_sum==earned_available",
                count = earned_balance_mismatches.len(),
                addresses = ?earned_balance_mismatches.iter().map(|d| d.address.as_str()).collect::<Vec<_>>(),
                "RECONCILE ALERT: signed earned-bucket ledger sum does not equal credits.wallets.earned_available"
            );
        }
        if !purchase_grant_mismatches.is_empty() {
            tracing::error!(
                invariant = "paid_purchases==purchase_ledger",
                count = purchase_grant_mismatches.len(),
                "RECONCILE ALERT: paid Stripe and App Store purchases do not equal granted 'purchase' Credits"
            );
        }

        let ok = ledger_balance_mismatches.is_empty()
            && earned_balance_mismatches.is_empty()
            && purchase_grant_mismatches.is_empty();

        Ok(ReconcileReport {
            ok,
            ledger_balance_mismatches,
            earned_balance_mismatches,
            purchase_grant_mismatches,
            credit_usages_reconciled: Vec::new(),
            credit_usage_index: "unavailable",
            credit_usage_error: None,
        })
    }

    async fn reconcile_earned_balance(&self) -> Result<Vec<LedgerBalanceDiff>, ApiError> {
        let rows = sqlx::query(
            "WITH ledger AS ( \
                 SELECT address, \
                        SUM(CASE \
                                WHEN kind IN ('grant','refund','purchase','claim') THEN amount \
                                WHEN kind IN ('spend','consume','expire') THEN -amount \
                                ELSE 0 END) AS s \
                 FROM credits.ledger WHERE bucket = 'earned' GROUP BY address \
             ) \
             SELECT COALESCE(l.address, u.address) AS address, \
                    COALESCE(l.s, 0)::text AS ledger_sum, \
                    COALESCE(u.earned_available, 0)::text AS available \
             FROM ledger l \
             FULL OUTER JOIN credits.wallets u ON u.address = l.address \
             WHERE COALESCE(l.s, 0) <> COALESCE(u.earned_available, 0) \
             ORDER BY 1 LIMIT $1",
        )
        .bind(RECONCILE_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| LedgerBalanceDiff {
                address: r.get("address"),
                ledger_sum: r.get("ledger_sum"),
                available: r.get("available"),
            })
            .collect())
    }

    async fn reconcile_ledger_balance(&self) -> Result<Vec<LedgerBalanceDiff>, ApiError> {
        let rows = sqlx::query(
            "WITH ledger AS ( \
                 SELECT address, \
                        SUM(CASE \
                                WHEN kind IN ('grant','refund','purchase','claim') THEN amount \
                                WHEN kind IN ('spend','consume','expire') THEN -amount \
                                ELSE 0 END) AS s \
                 FROM credits.ledger GROUP BY address \
             ) \
             SELECT COALESCE(l.address, u.address) AS address, \
                    COALESCE(l.s, 0)::text AS ledger_sum, \
                    COALESCE(u.available, 0)::text AS available \
             FROM ledger l \
             FULL OUTER JOIN credits.wallets u ON u.address = l.address \
             WHERE COALESCE(l.s, 0) <> COALESCE(u.available, 0) \
             ORDER BY 1 LIMIT $1",
        )
        .bind(RECONCILE_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| LedgerBalanceDiff {
                address: r.get("address"),
                ledger_sum: r.get("ledger_sum"),
                available: r.get("available"),
            })
            .collect())
    }

    async fn reconcile_purchase_grant(&self) -> Result<Vec<PurchaseGrantDiff>, ApiError> {
        let rows = sqlx::query(
            "WITH paid AS ( \
                 SELECT address, SUM(credits) AS c FROM ( \
                     SELECT address, credits FROM credits.purchases \
                     WHERE status IN ('paid','refunded','disputed') \
                     UNION ALL \
                     SELECT address, credits FROM credits.iap_transactions WHERE credited_by IS NOT NULL \
                 ) p GROUP BY address \
             ), granted AS ( \
                 SELECT address, SUM(amount) AS g \
                 FROM credits.ledger WHERE kind = 'purchase' GROUP BY address \
             ) \
             SELECT COALESCE(p.address, g.address) AS address, \
                    COALESCE(p.c, 0)::text AS paid_credits, \
                    COALESCE(g.g, 0)::text AS granted_credits \
             FROM paid p \
             FULL OUTER JOIN granted g ON g.address = p.address \
             WHERE COALESCE(p.c, 0) <> COALESCE(g.g, 0) \
             ORDER BY 1 LIMIT $1",
        )
        .bind(RECONCILE_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| PurchaseGrantDiff {
                address: r.get("address"),
                paid_credits: r.get("paid_credits"),
                granted_credits: r.get("granted_credits"),
            })
            .collect())
    }
}
