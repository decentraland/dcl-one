//! A retry of an unnamed POST is identified by the exact signed execution.
//! Bind it to the quota reservation before sending. Never cache a signature,
//! call a provider on a retry, or infer acceptance from quota usage alone.
use super::transaction::TransactionData;
use crate::shared::auth_relays;
use sqlx::PgPool;

pub(super) struct SignedCall {
    chain: i32,
    digest: String,
}

pub(super) enum Previous {
    Unknown,
    Sent(String),
}

impl SignedCall {
    pub(super) fn new(chain: u64, tx: &TransactionData) -> sqlx::Result<Self> {
        Ok(Self {
            chain: crate::types::chain_id_column(chain)?,
            digest: auth_relays::call_hash(&tx.from, &tx.params[0], &tx.params[1]),
        })
    }

    pub(super) async fn lookup<'e>(
        &self,
        executor: impl sqlx::PgExecutor<'e>,
    ) -> sqlx::Result<Option<Previous>> {
        let prior: Option<Option<String>> = sqlx::query_scalar(
            "SELECT CASE WHEN r.accepted THEN t.tx_hash END
             FROM economy.relay_requests r JOIN economy.transactions t ON t.id=r.transaction_id
             WHERE r.chain_id=$1 AND r.signed_call=$2
               AND r.expires_at > timezone('UTC',statement_timestamp())",
        )
        .bind(self.chain)
        .bind(&self.digest)
        .fetch_optional(executor)
        .await?;
        Ok(prior.map(
            |hash| match hash.as_deref().and_then(auth_relays::tx_hash) {
                Some(hash) => Previous::Sent(hash),
                None => Previous::Unknown,
            },
        ))
    }

    /// Wait out a concurrent reservation before telling a refused caller
    /// nothing was sent. The snapshot after taking the wallet lock must
    /// include the other holder's commit.
    pub(super) async fn settled(
        &self,
        pool: &PgPool,
        sender: &str,
    ) -> sqlx::Result<Option<Previous>> {
        let mut tx = pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtext($1))")
            .bind(sender.to_ascii_lowercase())
            .execute(&mut *tx)
            .await?;
        let previous = self.lookup(&mut *tx).await?;
        tx.commit().await?;
        Ok(previous)
    }

    /// Executed inside the quota transaction. Losing this race must roll
    /// back the new reservation. Expiry does not depend on a worker sweep.
    pub(super) async fn reserve(
        &self,
        conn: &mut sqlx::PgConnection,
        id: i64,
    ) -> sqlx::Result<bool> {
        let result = sqlx::query(
            "INSERT INTO economy.relay_requests AS prior
                 (transaction_id, chain_id, signed_call, expires_at)
             VALUES ($1,$2,$3,timezone('UTC',statement_timestamp()) + interval '1 day')
             ON CONFLICT (chain_id,signed_call) DO UPDATE
                SET transaction_id=excluded.transaction_id, expires_at=excluded.expires_at, accepted=false
              WHERE prior.expires_at <= timezone('UTC',statement_timestamp())",
        )
        .bind(id)
        .bind(self.chain)
        .bind(&self.digest)
        .execute(conn)
        .await?;
        Ok(result.rows_affected() == 1)
    }
}

/// A bounded sweep independent of whether another client retries that call.
pub(super) async fn sweep(pool: &PgPool) -> sqlx::Result<bool> {
    let result = sqlx::query(
        "DELETE FROM economy.relay_requests WHERE transaction_id IN (
            SELECT transaction_id FROM economy.relay_requests
            WHERE expires_at <= timezone('UTC',now())
            ORDER BY expires_at LIMIT 256 FOR UPDATE SKIP LOCKED
        )",
    )
    .execute(pool)
    .await?;
    Ok(result.rows_affected() == 256)
}
