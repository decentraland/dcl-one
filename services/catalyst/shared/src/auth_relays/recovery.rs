//! Durable lookup keys for named relay settlements. Only the relay that
//! holds the claim may checkpoint a send. No replayable bytes are stored.
use chrono::NaiveDateTime;
use sqlx::PgPool;

#[derive(Clone, Copy)]
pub struct ClaimRef<'a> {
    pub pool: &'a PgPool,
    pub request_id: &'a str,
    pub token: &'a str,
}

pub enum Evidence<'a> {
    Direct {
        hash: &'a str,
        signer: &'a str,
        chain_id: i64,
        nonce: i64,
    },
    Oz {
        provider: &'a [u8],
        id: &'a str,
    },
    Accepted(&'a str),
}

impl ClaimRef<'_> {
    /// Direct signing requires a committed checkpoint before sending.
    /// A hosted provider can only supply its identifier after submission.
    pub async fn save(self, evidence: Evidence<'_>) -> sqlx::Result<()> {
        let locked = super::begin_settlement(self.pool, self.request_id, self.token).await?;
        self.save_locked(locked, evidence).await
    }

    /// Use capacity reserved before acquiring a separate signer nonce lock.
    pub async fn save_reserved(
        self,
        connection: sqlx::pool::PoolConnection<sqlx::Postgres>,
        evidence: Evidence<'_>,
    ) -> sqlx::Result<()> {
        let mut tx = sqlx::Transaction::begin(connection, None).await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        let locked = super::settlement_in(tx, self.request_id, self.token).await?;
        self.save_locked(locked, evidence).await
    }

    /// A cancelled hosted ID can later refer to a replacement transaction.
    /// Serialize with settlement and commit revocation before contacting the provider.
    pub async fn retire_hosted(self, id: &str) -> sqlx::Result<()> {
        let mut locked = super::begin_settlement(self.pool, self.request_id, self.token).await?;
        if !locked.owns_unsettled() {
            return Err(sqlx::Error::RowNotFound);
        }
        sqlx::query("DELETE FROM explore_api.auth_relay_recovery WHERE request_id=$1 AND oz_id=$2")
            .bind(self.request_id)
            .bind(id)
            .execute(locked.conn())
            .await?;
        locked.tx.commit().await
    }

    async fn save_locked(
        self,
        mut locked: super::Settlement,
        evidence: Evidence<'_>,
    ) -> sqlx::Result<()> {
        if !locked.owns_unsettled() {
            return Err(sqlx::Error::RowNotFound);
        }
        let mut accepted = None;
        let mut direct = None;
        let mut oz = None;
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
        // The live relay gets its full send window before a lookup. Only a
        // provider-confirmed result may supersede the original lookup key.
        let saved = sqlx::query(
            "INSERT INTO explore_api.auth_relay_recovery AS old
             (request_id, next_attempt, accepted_hash, signed_hash, signer, chain_id, nonce, oz_provider, oz_id)
             SELECT request_id, CASE WHEN $2::text IS NULL THEN in_flight_until
                ELSE timezone('UTC', now()) + interval '30 seconds' END, $2, $3, $4, $5, $6, $7, $8
             FROM explore_api.auth_request_relays WHERE request_id = $1
                AND ($3::text IS NULL OR state = 'in_flight')
             ON CONFLICT (request_id) DO UPDATE SET accepted_hash = excluded.accepted_hash,
                next_attempt = excluded.next_attempt, signed_hash = NULL, signer = NULL,
                chain_id = NULL, nonce = NULL, oz_provider = NULL, oz_id = NULL
             WHERE old.accepted_hash IS NULL AND excluded.accepted_hash IS NOT NULL
                AND (old.signed_hash IS NULL OR old.signed_hash = excluded.accepted_hash)",
        )
        .bind(self.request_id)
        .bind(accepted)
        .bind(direct.map(|d| d.0))
        .bind(direct.map(|d| d.1))
        .bind(direct.map(|d| d.2))
        .bind(direct.map(|d| d.3))
        .bind(oz.map(|d| d.0))
        .bind(oz.map(|d| d.1))
        .execute(locked.conn()).await?;
        if saved.rows_affected() != 1 {
            return Err(sqlx::Error::RowNotFound);
        }
        locked.tx.commit().await
    }
}

#[derive(sqlx::FromRow)]
pub struct Pending {
    pub request_id: String,
    pub token: String,
    pub attempts: i32,
    pub claimed_at: NaiveDateTime,
    pub accepted_hash: Option<String>,
    pub signed_hash: Option<String>,
    pub signer: Option<String>,
    pub chain_id: Option<i64>,
    pub nonce: Option<i64>,
    pub oz_provider: Option<Vec<u8>>,
    pub oz_id: Option<String>,
}

pub const LIMIT: usize = 8;

/// Timestamp hint for the relay worker's combined poll. Only [`take_due`]
/// can decide whether a worker may claim a checkpoint.
pub const DUE_SQL: &str = "EXISTS (SELECT 1 FROM explore_api.auth_relay_recovery WHERE next_attempt <= timezone('UTC', now()))";

/// Accepted hashes need no external lookup. Missing capabilities match
/// nothing in the other two evidence columns.
#[derive(Default)]
pub struct Providers {
    pub direct_chain: Option<i64>,
    pub hosted: Option<[u8; 32]>,
}

/// Claim a bounded page without holding any locks during provider reads.
/// An interrupted page is eligible again in one minute. Only unsettled
/// claims inside their retention window can be picked up.
pub async fn take_due(pool: &PgPool, providers: Providers) -> sqlx::Result<Vec<Pending>> {
    sqlx::query_as(
        "WITH due AS (
            SELECT q.request_id, r.token, r.claimed_at
            FROM explore_api.auth_relay_recovery q
            JOIN explore_api.auth_request_relays r USING (request_id)
            JOIN explore_api.auth_requests a USING (request_id)
            WHERE q.next_attempt <= timezone('UTC', now()) AND r.state IN ('in_flight','unknown')
              AND (q.accepted_hash IS NOT NULL OR q.chain_id = $2 OR q.oz_provider = $3)
              AND timezone('UTC', now()) <= greatest(a.expiration, r.in_flight_until) + interval '1 hour'
            ORDER BY q.next_attempt, q.request_id LIMIT $1 FOR UPDATE OF q SKIP LOCKED
         )
         UPDATE explore_api.auth_relay_recovery q
         SET next_attempt = timezone('UTC', now()) + interval '1 minute', attempts = attempts + 1
         FROM due WHERE due.request_id = q.request_id
         RETURNING q.*, due.token, due.claimed_at",
    )
    .bind(i64::try_from(LIMIT).expect("small page"))
    .bind(providers.direct_chain)
    .bind(providers.hosted.as_ref().map(|digest| digest.as_slice()))
    .fetch_all(pool)
    .await
}

impl Pending {
    /// A provider read runs without locks. Check that its lookup key wasn't
    /// retired or promoted to accepted evidence before applying its answer.
    pub async fn current(&self, settlement: &mut super::Settlement) -> sqlx::Result<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM explore_api.auth_relay_recovery WHERE request_id=$1
            AND accepted_hash IS NOT DISTINCT FROM $2 AND signed_hash IS NOT DISTINCT FROM $3
            AND oz_id IS NOT DISTINCT FROM $4 AND oz_provider IS NOT DISTINCT FROM $5)",
        )
        .bind(&self.request_id)
        .bind(&self.accepted_hash)
        .bind(&self.signed_hash)
        .bind(&self.oz_id)
        .bind(&self.oz_provider)
        .fetch_one(settlement.conn())
        .await
    }

    /// No reservation remains to confirm. Preserve the indeterminate outcome.
    pub async fn retire(&self, mut settlement: super::Settlement) -> sqlx::Result<()> {
        if settlement.request_id != self.request_id
            || settlement.token != self.token
            || !settlement.owns_unsettled()
            || !self.current(&mut settlement).await?
        {
            return Err(sqlx::Error::RowNotFound);
        }
        sqlx::query("DELETE FROM explore_api.auth_relay_recovery WHERE request_id=$1")
            .bind(&self.request_id)
            .execute(settlement.conn())
            .await?;
        settlement.tx.commit().await
    }
}
