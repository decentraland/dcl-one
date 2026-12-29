//! Rows and balance moves the tests set up without the route that writes them.

use chrono::NaiveDateTime;
use sqlx::Row;

use super::authorize::{NewGroup, ReserveOutcome, ReserveRefusal};
use super::errors::ApiError;
use super::packs::{PackOrder, PackRow};
use super::store::Credits;
use super::wallet::GrantOutcome;

/// A pledge of `usd_cents` with no chain, no manager and no lines.
pub(super) fn pledge<'a>(
    id: &'a str,
    address: &'a str,
    usd_cents: i64,
    expires_at: NaiveDateTime,
) -> NewGroup<'a> {
    NewGroup {
        id,
        address,
        chain_id: 0,
        contract: "",
        credit_hash: "",
        quoted_cents: usd_cents,
        charged_cents: usd_cents,
        amount_wei: "1000000000000000000",
        purchase_wei: None,
        oracle_rate: "",
        oracle_decimals: 0,
        source: None,
        expires_at,
        lines: &[],
        assets: &[],
    }
}

impl Credits {
    /// [`Self::settle_in_tx`] of a debit without a hold, in a transaction of its own.
    pub(super) async fn spend(
        &self,
        address: &str,
        amount: &str,
        tx_ref: &str,
        idempotency_key: Option<&str>,
    ) -> Result<GrantOutcome, ApiError> {
        let mut tx = self.pool.begin().await?;
        let outcome = self
            .settle_in_tx(&mut tx, address, amount, tx_ref, idempotency_key, false)
            .await?;
        tx.commit().await?;
        Ok(outcome)
    }

    /// [`Self::reserve_credit_group`] with a refusal as the error the wire answers.
    pub(super) async fn reserve_authorization(
        &self,
        group: &NewGroup<'_>,
        idempotency_key: &str,
    ) -> Result<ReserveOutcome, ApiError> {
        self.reserve_credit_group(group, idempotency_key, None, None)
            .await?
            .map_err(|refusal| match refusal {
                ReserveRefusal::Insufficient { .. } => {
                    ApiError::payment_required("insufficient credit balance")
                }
                ReserveRefusal::TooManyLive { .. } | ReserveRefusal::OperationReused => {
                    ApiError::conflict("no new pledge")
                }
            })
    }

    pub(super) async fn insert_pending_purchase(
        &self,
        address: &str,
        pack: &PackRow,
        payment_intent_id: &str,
    ) -> Result<i64, ApiError> {
        let row = sqlx::query(
            "INSERT INTO credits.purchases \
                 (address, sku, credits, amount_cents, currency, stripe_payment_intent, method, status) \
             VALUES ($1, $2, $3::numeric, $4, $5, $6, 'card', 'pending') \
             RETURNING id",
        )
        .bind(address)
        .bind(&pack.sku)
        .bind(&pack.credits)
        .bind(pack.price_cents)
        .bind(&pack.currency)
        .bind(payment_intent_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(row.get::<i64, _>("id"))
    }

    pub(super) async fn insert_pending_order(
        &self,
        order_id: &str,
        address: &str,
        order: &PackOrder<'_>,
        checkout_session_id: &str,
    ) -> Result<(), ApiError> {
        sqlx::query(
            "INSERT INTO credits.purchases \
                 (order_id, address, sku, credits, amount_cents, quantity, source, currency, stripe_checkout_session, method, status) \
             VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8, $9, 'card', 'pending')",
        )
        .bind(order_id)
        .bind(address)
        .bind(&order.pack.sku)
        .bind(&order.credits)
        .bind(order.amount_cents)
        .bind(
            i32::try_from(order.quantity)
                .map_err(|_| ApiError::Internal(format!("pack quantity {} is past i32", order.quantity)))?,
        )
        .bind(order.source)
        .bind(&order.pack.currency)
        .bind(checkout_session_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
