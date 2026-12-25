//! The last head seen during normal indexing. Never used for indexing decisions.
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::{
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const WRITE_WINDOW_SECONDS: u32 = 15;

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
            if !reserve_write(&mut last, Instant::now()) {
                return;
            }
        }
        let pool = self.pool.clone();
        let key = endpoint(url);
        crate::shared::task::spawn(async move {
            write(&pool, key, chain, head, at).await;
        });
    }
}

/// One observation, as a [`Recorder`] would write it for a chain it had read.
#[cfg(any(test, feature = "test-support"))]
#[doc(hidden)]
pub async fn record(
    pool: &PgPool,
    url: &str,
    chain_id: u64,
    head: u64,
    observed_at: DateTime<Utc>,
) {
    write(pool, endpoint(url), chain_id, head, observed_at).await;
}

/// A busy database must not hold up a walk. Order by observation time, not
/// height (reorgs) or commit order (overlapping replicas).
async fn write(pool: &PgPool, key: Vec<u8>, chain_id: u64, head: u64, observed_at: DateTime<Utc>) {
    let (Ok(chain), Ok(height)) = (i64::try_from(chain_id), i64::try_from(head)) else {
        return;
    };
    let write = sqlx::query(
        "INSERT INTO meta.index_head AS h (endpoint, chain_id, height, observed_at)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (endpoint, chain_id) DO UPDATE SET
             height = excluded.height, observed_at = excluded.observed_at
         WHERE h.observed_at <= excluded.observed_at - $5::bigint * interval '1 second'
            OR h.observed_at > timezone('UTC',now()) + interval '1 minute'",
    )
    .bind(key)
    .bind(chain)
    .bind(height)
    .bind(observed_at.naive_utc())
    .bind(i64::from(WRITE_WINDOW_SECONDS))
    .execute(pool);
    match tokio::time::timeout(Duration::from_millis(250), write).await {
        Ok(Ok(_)) => (),
        Ok(Err(error)) => tracing::warn!(%error, "could not persist index head"),
        Err(_) => tracing::warn!("index head write timed out"),
    }
}

fn reserve_write(last: &mut Option<Instant>, now: Instant) -> bool {
    if last.is_some_and(|t| {
        now.duration_since(t) < Duration::from_secs(u64::from(WRITE_WINDOW_SECONDS))
    }) {
        return false;
    }
    *last = Some(now);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_observations_do_not_extend_the_write_window() {
        let mut last = None;
        let now = Instant::now();
        assert!(reserve_write(&mut last, now));
        assert!(!reserve_write(&mut last, now + Duration::from_secs(14)));
        assert!(reserve_write(&mut last, now + Duration::from_secs(15)));
    }
}
