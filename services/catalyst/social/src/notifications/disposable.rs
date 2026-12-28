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
        self.load_from(&self.pool).await
    }

    async fn load_from(
        &self,
        db: impl sqlx::PgExecutor<'_>,
    ) -> sqlx::Result<Option<(Vec<u8>, Duration)>> {
        // Match the claim clock at PostgreSQL precision. Rounding up to a
        // second could mark a follower due before any replica may claim.
        let row: Option<(Vec<u8>, i64)> = sqlx::query_as(
            "SELECT body, GREATEST(0,extract(epoch FROM now()-fetched_at)*1000000)::bigint
             FROM social.disposable_email_domains WHERE source=$1 AND body IS NOT NULL
             AND fetched_at > now() - interval '24 hours'",
        )
        .bind(&self.key)
        .fetch_optional(db)
        .await?;
        Ok(row.map(|(body, age)| (body, Duration::from_micros(age.unsigned_abs()))))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn follower_preserves_the_fraction_before_the_hourly_claim() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let source = Source::new(pool.clone(), "https://example.org/domains", 1);
        let owner = Uuid::new_v4();
        assert!(source.claim(owner).await.unwrap());
        assert!(source.finish(owner, Some(b"example.org")).await.unwrap());

        // now() is stable for the transaction, even on slow runners.
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("UPDATE social.disposable_email_domains SET fetched_at=now()-interval '3599.75 seconds' WHERE source=$1")
            .bind(&source.key)
            .execute(&mut *tx)
            .await
            .unwrap();
        let (_, age) = source.load_from(&mut *tx).await.unwrap().unwrap();
        assert_eq!(age, Duration::from_millis(3_599_750));
    }
}
