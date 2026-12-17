//! Durable last-good email list. The database clock orders refresh claims.
//! An interrupted owner loses publish rights when a peer acquires a new claim.
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

pub(super) const TOPIC: &str = "notification-disposable-domains";

#[derive(Clone)]
pub(super) struct Source {
    pool: PgPool,
    key: String,
}

impl Source {
    pub fn new(pool: PgPool, url: &str, minimum: usize) -> Self {
        let key = hex::encode(Sha256::digest(format!("{minimum}:{url}")));
        Self { pool, key }
    }

    pub async fn load(&self) -> sqlx::Result<Option<(Vec<u8>, Duration)>> {
        let row: Option<(Vec<u8>, i64)> = sqlx::query_as(
            "SELECT body, GREATEST(0,ceil(extract(epoch FROM now()-fetched_at)))::bigint
             FROM social.disposable_email_domains WHERE source=$1 AND body IS NOT NULL
             AND fetched_at > now() - interval '24 hours'",
        )
        .bind(&self.key)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(body, age)| (body, Duration::from_secs(age.unsigned_abs()))))
    }

    pub async fn claim(&self, owner: Uuid) -> sqlx::Result<bool> {
        Ok(sqlx::query(
            "INSERT INTO social.disposable_email_domains AS d (source, owner, retry_at)
             VALUES ($1, $2, now() + interval '45 seconds')
             ON CONFLICT (source) DO UPDATE SET owner=$2, retry_at=EXCLUDED.retry_at
             WHERE d.retry_at <= now() AND (d.fetched_at IS NULL OR d.fetched_at <= now()-interval '1 hour')"
        ).bind(&self.key).bind(owner).execute(&self.pool).await?.rows_affected() == 1)
    }

    pub async fn downloading(&self) -> sqlx::Result<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM social.disposable_email_domains
            WHERE source=$1 AND owner IS NOT NULL AND retry_at > now())",
        )
        .bind(&self.key)
        .fetch_one(&self.pool)
        .await
    }

    pub async fn finish(&self, owner: Uuid, body: Option<&[u8]>) -> sqlx::Result<bool> {
        let published = sqlx::query(
            "UPDATE social.disposable_email_domains SET owner=NULL,
             body=COALESCE($3,body),
             fetched_at=CASE WHEN $3 IS NULL THEN fetched_at ELSE now() END,
             retry_at=CASE WHEN $3 IS NULL THEN now()+interval '1 minute' ELSE now() END
             WHERE source=$1 AND owner=$2",
        )
        .bind(&self.key)
        .bind(owner)
        .bind(body)
        .execute(&self.pool)
        .await?
        .rows_affected()
            == 1;
        if published && body.is_some() {
            crate::jobs::shared_cache::hint(&self.pool, TOPIC);
        }
        Ok(published)
    }
}
