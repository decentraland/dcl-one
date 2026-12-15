//! Goal rewards need fresh, successful shared publications for each policy.
//! Local overrides and trial restrictions are evaluated separately by the gate.

pub use crate::market::features::Source;
use crate::{market::features::TimedDocument, shared::feature_flags};
use parking_lot::RwLock;
use serde_json::Value;
use sqlx::PgPool;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::time::Instant;

pub struct Flags {
    source: Source,
    pool: PgPool,
    unavailable: [AtomicBool; 2],
    documents: RwLock<[Option<TimedDocument>; 2]>,
    reload: tokio::sync::Mutex<()>,
}

impl Flags {
    pub fn new(mut source: Source, pool: PgPool) -> Self {
        source.refresh = source.refresh.max(feature_flags::MIN_REFRESH);
        Self {
            source,
            pool,
            unavailable: Default::default(),
            documents: RwLock::new([None, None]),
            reload: tokio::sync::Mutex::new(()),
        }
    }

    pub(super) fn documents(&self) -> [Option<Value>; 2] {
        let documents = self.documents.read();
        std::array::from_fn(|i| {
            let doc = documents[i].as_ref().and_then(TimedDocument::current);
            if self.source.enabled {
                let missing = doc.is_none();
                let was_missing = self.unavailable[i].swap(missing, Ordering::Relaxed);
                if missing && !was_missing {
                    tracing::warn!(
                        app = ["dapps", "explorer"][i],
                        max_age_secs = self.source.refresh.saturating_mul(2).as_secs(),
                        "Credits policy missing, failed or stale. Check publisher sources and refresh intervals across replicas"
                    );
                }
            }
            doc.cloned()
        })
    }

    pub async fn refresh(&self) -> anyhow::Result<()> {
        if !self.source.enabled {
            return Ok(());
        }
        let _reload = self.reload.lock().await;
        let observed = Instant::now();
        let (dapps, explorer) = tokio::join!(
            feature_flags::published(&self.pool, "dapps"),
            feature_flags::published(&self.pool, "explorer"),
        );
        let mut error = None;
        let documents = [dapps, explorer].map(|result| match result {
            Ok(publication) => self.policy(publication, observed),
            Err(e) => {
                error = Some(e);
                None
            }
        });
        // Install successful siblings even when the other read failed. A known
        // disabled dapps policy can still settle a photo without Explorer.
        *self.documents.write() = documents;
        if let Some(e) = error {
            return Err(e.into());
        }
        Ok(())
    }

    fn policy(
        &self,
        publication: Option<feature_flags::Published>,
        observed: Instant,
    ) -> Option<TimedDocument> {
        let doc = publication.filter(|doc| doc.healthy)?;
        TimedDocument::new(doc, observed, self.source.refresh.saturating_mul(2))
    }

    #[cfg(test)]
    pub(crate) fn set_documents(&self, dapps: Option<Value>, explorer: Option<Value>) {
        *self.documents.write() = [dapps, explorer].map(|doc| doc.map(TimedDocument::for_tests));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    #[tokio::test(start_paused = true)]
    async fn short_refresh_uses_two_effective_publisher_intervals() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://localhost/credits_flags_test")
            .unwrap();
        for seconds in [1, 4, 10, 12] {
            let flags = Flags::new(
                Source {
                    enabled: true,
                    refresh: Duration::from_secs(seconds),
                },
                pool.clone(),
            );
            let doc = flags
                .policy(
                    Some(feature_flags::Published {
                        document: json!({"flags": {}, "variants": {}}),
                        age: Duration::ZERO,
                        healthy: true,
                    }),
                    Instant::now(),
                )
                .unwrap();
            tokio::time::advance(Duration::from_secs(2 * seconds.max(10) - 1)).await;
            assert!(doc.current().is_some());
            tokio::time::advance(Duration::from_secs(2)).await;
            assert!(doc.current().is_none());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn reward_policy_expires_from_upstream_success_even_if_the_reader_stops() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://localhost/credits_flags_test")
            .unwrap();
        let flags = Flags::new(
            Source {
                enabled: true,
                ..Default::default()
            },
            pool,
        );
        let published = |age, healthy| {
            Some(feature_flags::Published {
                document: json!({"flags": {}, "variants": {}}),
                age: Duration::from_secs(age),
                healthy,
            })
        };
        let now = Instant::now();
        assert!(flags.policy(published(0, false), now).is_none());
        assert!(flags.policy(published(121, true), now).is_none());
        *flags.documents.write() = [
            flags.policy(published(0, true), now),
            flags.policy(published(119, true), now),
        ];
        assert!(flags.documents().iter().all(Option::is_some));
        tokio::time::advance(Duration::from_secs(2)).await;
        let [dapps, explorer] = flags.documents();
        assert!(dapps.is_some());
        assert!(explorer.is_none());
        assert!(flags.unavailable[1].load(Ordering::Relaxed));
        tokio::time::advance(Duration::from_secs(120)).await;
        assert_eq!(flags.documents(), [None, None]);
        // A Social-only holder may need 240 s between rounds. This reader
        // must surface the gap and wait for a fresh policy before recovery.
        assert!(flags.unavailable[0].load(Ordering::Relaxed));
        tokio::time::advance(Duration::from_secs(118)).await;
        assert_eq!(flags.documents(), [None, None]);
        *flags.documents.write() = [flags.policy(published(0, true), Instant::now()), None];
        assert!(flags.documents()[0].is_some());
        assert!(!flags.unavailable[0].load(Ordering::Relaxed));
        assert!(flags.unavailable[1].load(Ordering::Relaxed));
    }
}
