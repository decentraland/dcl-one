//! Unnamed relay recovery is tied to the original quota reservation. It
//! can finish accounting but never resubmits a transaction.
use super::SharedState;
use crate::shared::auth_relays::{
    self,
    recovery::{ClaimRef, Evidence, LIMIT, Pending},
};
use sqlx::{FromRow, PgPool, Postgres, Row, pool::PoolConnection};
use std::time::Duration;

#[derive(Clone, Copy)]
pub(crate) enum Checkpoint<'a> {
    Approval(ClaimRef<'a>),
    Reservation(&'a PgPool, &'a str),
}

impl<'a> Checkpoint<'a> {
    pub(super) fn pool(self) -> &'a PgPool {
        match self {
            Self::Approval(c) => c.pool,
            Self::Reservation(pool, _) => pool,
        }
    }

    pub(super) fn is_named(self) -> bool {
        matches!(self, Self::Approval(_))
    }

    pub(super) async fn save(self, evidence: Evidence<'_>) -> sqlx::Result<()> {
        match self {
            Self::Approval(c) => c.save(evidence).await,
            Self::Reservation(pool, _) => self.save_reserved(pool.acquire().await?, evidence).await,
        }
    }

    pub(super) async fn save_reserved(
        self,
        connection: PoolConnection<Postgres>,
        evidence: Evidence<'_>,
    ) -> sqlx::Result<()> {
        let session = match self {
            Self::Approval(claim) => return claim.save_reserved(connection, evidence).await,
            Self::Reservation(_, session) => session,
        };
        let mut direct = None;
        let mut oz = None;
        let mut accepted = None;
        match evidence {
            Evidence::Direct {
                hash,
                signer,
                chain_id,
                nonce,
            } => direct = Some((hash, signer, chain_id, nonce)),
            Evidence::Oz { provider, id } => oz = Some((provider, id)),
            Evidence::Accepted(hash) => accepted = Some(hash),
        }
        let mut tx = sqlx::Transaction::begin(connection, None).await?;
        // Lock the reservation before its evidence, as settlement does.
        let id: i64 = sqlx::query_scalar(
            "SELECT id FROM economy.transactions WHERE session_id=$1 AND tx_hash IS NULL FOR UPDATE",
        )
        .bind(session)
        .fetch_one(&mut *tx)
        .await?;
        if direct.is_some() {
            super::replay::before_direct_send(&mut tx, id).await?;
        }
        let saved = sqlx::query(
            "INSERT INTO economy.relay_recovery AS old
            (transaction_id,next_attempt,accepted_hash,signed_hash,signer,chain_id,nonce,oz_provider,oz_id)
            VALUES ($1, timezone('UTC',now()) + interval '1 minute',$2,$3,$4,$5,$6,$7,$8)
            ON CONFLICT (transaction_id) DO UPDATE SET accepted_hash=excluded.accepted_hash,
                signed_hash=NULL,signer=NULL,chain_id=NULL,nonce=NULL,oz_id=NULL,oz_provider=NULL
            WHERE excluded.accepted_hash IS NOT NULL AND old.accepted_hash IS NULL
              AND (old.signed_hash IS NULL OR old.signed_hash=excluded.accepted_hash)",
        )
        .bind(id)
        .bind(accepted)
        .bind(direct.map(|d| d.0))
        .bind(direct.map(|d| d.1))
        .bind(direct.map(|d| d.2))
        .bind(direct.map(|d| d.3))
        .bind(oz.map(|o| o.0))
        .bind(oz.map(|o| o.1))
        .execute(&mut *tx)
        .await?;
        if saved.rows_affected() != 1 {
            return Err(sqlx::Error::RowNotFound);
        }
        tx.commit().await
    }

    pub(super) async fn retire_hosted(self, id: &str) -> sqlx::Result<()> {
        match self {
            Self::Approval(c) => c.retire_hosted(id).await,
            Self::Reservation(pool, session) => {
                let mut tx = pool.begin().await?;
                let key: i64 = sqlx::query_scalar(
                    "SELECT id FROM economy.transactions WHERE session_id=$1 FOR UPDATE",
                )
                .bind(session)
                .fetch_one(&mut *tx)
                .await?;
                sqlx::query(
                    "DELETE FROM economy.relay_recovery WHERE transaction_id=$1 AND oz_id=$2",
                )
                .bind(key)
                .bind(id)
                .execute(&mut *tx)
                .await?;
                tx.commit().await
            }
        }
    }
}

pub(super) async fn record_response(pool: &PgPool, session: &str, hash: &str) {
    if let Some(hash) = auth_relays::tx_hash(hash) {
        let save = Checkpoint::Reservation(pool, session).save(Evidence::Accepted(&hash));
        if !matches!(
            tokio::time::timeout(Duration::from_secs(2), save).await,
            Ok(Ok(()))
        ) {
            tracing::warn!("could not checkpoint relay response, attempting live settlement");
        }
    }
}

async fn reconcile(state: &SharedState, item: &Pending) -> sqlx::Result<bool> {
    let Some(hash) = state.transaction.recovery_hash(item).await else {
        return Ok(false);
    };
    let mut tx = state.pool.begin().await?;
    let Some(id): Option<i64> = sqlx::query_scalar(
        "SELECT id FROM economy.transactions WHERE session_id=$1 AND tx_hash IS NULL FOR UPDATE",
    )
    .bind(&item.token)
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(true);
    };
    // A hosted cancellation or a newer response can invalidate a lookup
    // while the provider is being read. Never overwrite either outcome.
    let deleted = sqlx::query(
        "DELETE FROM economy.relay_recovery WHERE transaction_id=$1
        AND accepted_hash IS NOT DISTINCT FROM $2 AND signed_hash IS NOT DISTINCT FROM $3
        AND oz_id IS NOT DISTINCT FROM $4 AND oz_provider IS NOT DISTINCT FROM $5 AND attempts=$6 AND isfinite(next_attempt)",
    )
    .bind(id)
    .bind(&item.accepted_hash)
    .bind(&item.signed_hash)
    .bind(&item.oz_id)
    .bind(&item.oz_provider)
    .bind(item.attempts)
    .execute(&mut *tx)
    .await?;
    if deleted.rows_affected() == 1 {
        super::transaction::confirm_reservation_with(&mut *tx, &item.token, &hash, true).await?;
    }
    tx.commit().await?;
    Ok(true)
}

/// Count every claimed slot for the poll interval. A full page of parked
/// lookups can still have live reservations waiting behind it.
pub(super) async fn recover(
    state: &SharedState,
    ctx: &crate::jobs::JobContext,
) -> sqlx::Result<usize> {
    let providers = state
        .transaction
        .recovery_providers(state.settings.collections_chain_id);
    let claimed = sqlx::query(
        "WITH due AS (
        SELECT q.transaction_id,t.created_at,t.session_id,
            t.session_id IS NULL OR t.created_at < timezone('UTC',now()) - interval '1 day' AS expired
        FROM economy.relay_recovery q JOIN economy.transactions t ON t.id=q.transaction_id
        WHERE q.next_attempt <= timezone('UTC',now())
          AND (t.session_id IS NULL OR t.created_at < timezone('UTC',now()) - interval '1 day'
               OR q.accepted_hash IS NOT NULL OR q.chain_id=$2 OR q.oz_provider=$3)
        ORDER BY q.next_attempt,q.transaction_id LIMIT $1 FOR UPDATE OF q SKIP LOCKED
        )
        UPDATE economy.relay_recovery q
        SET next_attempt=CASE WHEN due.expired THEN 'infinity'::timestamp
                              ELSE timezone('UTC',now())+interval '1 minute' END,
            attempts=CASE WHEN due.expired THEN attempts ELSE attempts+1 END
        FROM due WHERE q.transaction_id=due.transaction_id
        RETURNING q.*,q.transaction_id::text AS request_id,due.session_id AS token,
                  due.created_at AS claimed_at,due.expired",
    )
    .bind(i64::try_from(LIMIT).expect("small page"))
    .bind(providers.direct_chain)
    .bind(providers.hosted.as_ref().map(|h| h.as_slice()))
    .fetch_all(&state.pool)
    .await?;
    for row in &claimed {
        if let (Ok(expired), Ok(at)) = (row.try_get("expired"), row.try_get("claimed_at")) {
            super::metrics::recovery_claim(if expired { "parked" } else { "unnamed" }, at);
        }
    }
    for row in &claimed {
        if row.try_get::<bool, _>("expired")? {
            continue;
        }
        let item = Pending::from_row(row)?;
        let result = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => break,
            result = tokio::time::timeout(Duration::from_secs(4), reconcile(state, &item)) => result,
        };
        if !matches!(result, Ok(Ok(true))) && (item.attempts == 1 || item.attempts % 10 == 0) {
            tracing::warn!(transaction_id=%item.request_id,attempts=item.attempts,"relay outcome unresolved, retrying lookup only");
        }
    }
    Ok(claimed.len())
}
