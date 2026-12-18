//! The last head seen during normal indexing. Never used for indexing decisions.
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::{
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

/// Keep provider credentials out of the database and metric labels.
pub fn endpoint(url: &str) -> Vec<u8> {
    Sha256::digest(url.as_bytes()).to_vec()
}

/// One recorder per walk, bound to a single RPC source.
pub struct Recorder<'a> {
    pool: &'a PgPool,
    last_attempt: Mutex<Option<Instant>>,
    pub(crate) chain: OnceLock<u64>,
}

impl<'a> Recorder<'a> {
    pub fn new(pool: &'a PgPool) -> Self {
        Self {
            pool,
            last_attempt: Mutex::default(),
            chain: OnceLock::new(),
        }
    }

    /// The same walk can check the head again after folding. Skip redundant
    /// writes inside the database throttle window, but allow long walks to
    /// report a later head. The walk never awaits a metrics connection.
    pub(crate) fn observe(&self, url: &str, head: u64, at: DateTime<Utc>) {
        let Some(&chain) = self.chain.get() else {
            return;
        };
        {
            let mut last = self
                .last_attempt
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if last.is_some_and(|t| t.elapsed() < Duration::from_secs(15)) {
                return;
            }
            *last = Some(Instant::now());
        }
        let pool = self.pool.clone();
        let key = endpoint(url);
        crate::shared::task::spawn(async move {
            write(&pool, key, chain, head, at).await;
        });
    }
}

/// A busy database must not hold up a walk. Order by observation time, not
/// height (reorgs) or commit order (overlapping replicas).
pub async fn record(
    pool: &PgPool,
    url: &str,
    chain_id: u64,
    head: u64,
    observed_at: DateTime<Utc>,
) {
    write(pool, endpoint(url), chain_id, head, observed_at).await;
}

async fn write(pool: &PgPool, key: Vec<u8>, chain_id: u64, head: u64, observed_at: DateTime<Utc>) {
    let (Ok(chain), Ok(height)) = (i64::try_from(chain_id), i64::try_from(head)) else {
        return;
    };
    let write = sqlx::query(
        "INSERT INTO meta.index_head AS h (endpoint, chain_id, height, observed_at)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (endpoint, chain_id) DO UPDATE SET
             height = excluded.height, observed_at = excluded.observed_at
         WHERE h.observed_at <= excluded.observed_at - interval '15 seconds'
            OR h.observed_at > timezone('UTC',now()) + interval '1 minute'",
    )
    .bind(key)
    .bind(chain)
    .bind(height)
    .bind(observed_at.naive_utc())
    .execute(pool);
    match tokio::time::timeout(Duration::from_millis(250), write).await {
        Ok(Ok(_)) => (),
        Ok(Err(error)) => tracing::warn!(%error, "could not persist index head"),
        Err(_) => tracing::debug!("index head write timed out"),
    }
}
