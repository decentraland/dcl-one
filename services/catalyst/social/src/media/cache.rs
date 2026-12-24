//! `social.translation_cache`: one row per (engine, target language, sha256
//! of the source language, the format and the source text, [`key_hash`]).
//! Read as one `= ANY($hashes)` probe per request on the
//! primary key, written with one `UNNEST` upsert for the misses, pruned in
//! bounded batches when a TTL is configured.

use std::time::Duration;

use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tokio::time::{Instant, timeout_at};

use super::backend::TranslatedItem;
use crate::jobs::JobContext;

/// The `text_sha256` of one text: every request input that changes the
/// engine's answer besides the target language, which has its own column.
/// `source` and `format` are the validated, lower-cased request values, so
/// neither holds the separator.
pub fn key_hash(source: &str, format: &str, text: &str) -> Vec<u8> {
    let mut hasher = Sha256::new();
    hasher.update(source.as_bytes());
    hasher.update([0]);
    hasher.update(format.as_bytes());
    hasher.update([0]);
    hasher.update(text.as_bytes());
    hasher.finalize().to_vec()
}

#[derive(sqlx::FromRow)]
pub struct CachedRow {
    pub stale: bool,
    pub text_sha256: Vec<u8>,
    pub translated_text: String,
    pub detected_language: String,
    pub detected_confidence: f32,
}

pub async fn fetch(
    pool: &PgPool,
    backend: &str,
    target: &str,
    hashes: &[Vec<u8>],
    ttl_days: Option<i32>,
) -> Result<Vec<CachedRow>, sqlx::Error> {
    if hashes.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as(
        "SELECT text_sha256, translated_text, detected_language, detected_confidence, \
                ($4::integer IS NOT NULL AND timezone('UTC', statement_timestamp()) - created_at \
                 > make_interval(days => $4)) AS stale \
         FROM social.translation_cache \
         WHERE backend = $1 AND target_lang = $2 AND text_sha256 = ANY($3)",
    )
    .bind(backend)
    .bind(target)
    .bind(hashes)
    .bind(ttl_days)
    .fetch_all(pool)
    .await
}

pub async fn store(
    pool: &PgPool,
    backend: &str,
    target: &str,
    rows: &[(Vec<u8>, &TranslatedItem)],
) -> Result<(), sqlx::Error> {
    if rows.is_empty() {
        return Ok(());
    }
    // In key order, so two processes lock shared rows in the same order.
    let mut rows: Vec<_> = rows.iter().collect();
    rows.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
    let hashes: Vec<Vec<u8>> = rows.iter().map(|(h, _)| h.clone()).collect();
    let translated: Vec<String> = rows
        .iter()
        .map(|(_, i)| i.translated_text.clone())
        .collect();
    let languages: Vec<String> = rows
        .iter()
        .map(|(_, i)| i.detected_language.clone())
        .collect();
    let confidences: Vec<f32> = rows.iter().map(|(_, i)| i.detected_confidence).collect();
    sqlx::query(
        "INSERT INTO social.translation_cache \
           (backend, target_lang, text_sha256, translated_text, detected_language, detected_confidence) \
         SELECT $1, $2, h, t, l, c \
         FROM UNNEST($3::bytea[], $4::text[], $5::text[], $6::real[]) AS u(h, t, l, c) \
         ON CONFLICT (backend, target_lang, text_sha256) DO UPDATE SET \
           translated_text = EXCLUDED.translated_text, \
           detected_language = EXCLUDED.detected_language, \
           detected_confidence = EXCLUDED.detected_confidence, \
           created_at = EXCLUDED.created_at",
    )
    .bind(backend)
    .bind(target)
    .bind(&hashes)
    .bind(&translated)
    .bind(&languages)
    .bind(&confidences)
    .execute(pool)
    .await?;
    Ok(())
}

/// Rows deleted per statement; each statement is its own short transaction.
pub const PRUNE_BATCH: i64 = 1000;
/// Statements per pass, so a huge backlog is drained over passes, never in one.
const PRUNE_MAX_BATCHES: usize = 200;

/// Leave the dispatcher time to report progress before its 60-second timeout.
pub const PRUNE_BUDGET: Duration = Duration::from_secs(45);

pub struct PruneProgress {
    pub deleted: u64,
    pub budget_reached: bool,
}

/// Use the database clock and the same age comparison as fetch. Comparing
/// elapsed intervals avoids subtracting a large TTL from a timestamp.
/// Pruning limits deletions per batch and can scan the entire cache.
pub async fn prune_older_than(
    pool: &PgPool,
    ttl_days: i32,
    ctx: &JobContext,
    budget: Duration,
) -> anyhow::Result<PruneProgress> {
    let deadline = Instant::now() + budget;
    let mut total = 0u64;
    for _ in 0..PRUNE_MAX_BATCHES {
        if ctx.is_cancelled() || Instant::now() >= deadline {
            break;
        }
        let batch = sqlx::query(
            "WITH victims AS (\
               SELECT ctid FROM social.translation_cache \
               WHERE timezone('UTC', statement_timestamp()) - created_at > make_interval(days => $1) \
               LIMIT $2 FOR UPDATE SKIP LOCKED\
             ) \
             DELETE FROM social.translation_cache t USING victims WHERE t.ctid = victims.ctid",
        )
        .bind(ttl_days)
        .bind(PRUNE_BATCH)
        .execute(pool);
        // Pool acquisition and a single slow scan also consume the budget.
        // An in-flight statement can still finish under the database timeout.
        let Ok(result) = timeout_at(deadline, batch).await else {
            break;
        };
        let deleted = result?.rows_affected();
        total += deleted;
        if deleted < PRUNE_BATCH as u64 {
            return Ok(PruneProgress {
                deleted: total,
                budget_reached: false,
            });
        }
    }
    Ok(PruneProgress {
        deleted: total,
        budget_reached: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(text: &str) -> TranslatedItem {
        TranslatedItem {
            translated_text: text.to_string(),
            detected_language: "en".to_string(),
            detected_confidence: 0.9,
        }
    }

    async fn ctx() -> JobContext {
        let jobs = crate::jobs::Jobs::new();
        let (tx, rx) = tokio::sync::oneshot::channel();
        jobs.spawn("ctx", move |ctx| async move {
            let _ = tx.send(ctx.clone());
            ctx.cancel.cancelled().await;
            Ok(())
        });
        rx.await.unwrap()
    }

    #[test]
    fn the_key_covers_the_source_language_the_format_and_the_text() {
        let key = key_hash("auto", "text", "hola");
        assert_eq!(key.len(), 32);
        assert_eq!(key, key_hash("auto", "text", "hola"));
        assert_ne!(key, key_hash("es", "text", "hola"));
        assert_ne!(key, key_hash("auto", "html", "hola"));
        assert_ne!(key, key_hash("auto", "text", "hola!"));
        assert_ne!(key_hash("es", "text", "a"), key_hash("e", "stext", "a"));
        assert_ne!(key, Sha256::digest("hola").to_vec());
    }

    /// Pruning skips locked entries and removes only stale rows on retry.
    #[tokio::test]
    async fn store_fetch_upsert_and_prune_on_the_scratch_database() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let backend = format!("test-{}", uuid::Uuid::new_v4().simple());
        let (a, b) = (
            key_hash("auto", "text", "one"),
            key_hash("auto", "text", "two"),
        );
        store(
            &pool,
            &backend,
            "es",
            &[(a.clone(), &item("uno")), (b.clone(), &item("dos"))],
        )
        .await
        .unwrap();
        let mut rows = fetch(
            &pool,
            &backend,
            "es",
            &[a.clone(), b.clone(), key_hash("auto", "text", "three")],
            None,
        )
        .await
        .unwrap();
        rows.sort_by(|x, y| x.translated_text.cmp(&y.translated_text));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].translated_text, "dos");
        assert_eq!(rows[1].translated_text, "uno");
        assert_eq!(rows[1].detected_language, "en");
        assert!(
            fetch(&pool, &backend, "fr", std::slice::from_ref(&a), None)
                .await
                .unwrap()
                .is_empty(),
            "the language is part of the key"
        );
        assert!(
            fetch(&pool, &backend, "es", &[], None)
                .await
                .unwrap()
                .is_empty()
        );

        store(&pool, &backend, "es", &[(a.clone(), &item("UNO"))])
            .await
            .unwrap();
        let rows = fetch(&pool, &backend, "es", std::slice::from_ref(&a), None)
            .await
            .unwrap();
        assert_eq!(
            rows[0].translated_text, "UNO",
            "the same key is overwritten, not duplicated"
        );

        sqlx::query(
            "UPDATE social.translation_cache SET created_at = created_at - interval '40 days' \
             WHERE backend = $1 AND text_sha256 = $2",
        )
        .bind(&backend)
        .bind(&a)
        .execute(&pool)
        .await
        .unwrap();
        let stale = fetch(&pool, &backend, "es", std::slice::from_ref(&a), None)
            .await
            .unwrap();
        assert_eq!(stale.len(), 1, "without a TTL old translations remain hits");
        let ttl_days = 30;
        let ctx = ctx().await;
        // Exhaust the pool to exercise the deadline while awaiting a batch.
        let mut lock = pool.begin().await.unwrap();
        let other = pool.acquire().await.unwrap();
        let progress = prune_older_than(&pool, ttl_days, &ctx, Duration::from_millis(50))
            .await
            .unwrap();
        assert!(progress.budget_reached);
        assert_eq!(progress.deleted, 0);
        drop(other);
        sqlx::query(
            "SELECT 1 FROM social.translation_cache \
             WHERE backend = $1 AND text_sha256 = $2 FOR UPDATE",
        )
        .bind(&backend)
        .bind(&a)
        .execute(&mut *lock)
        .await
        .unwrap();
        tokio::time::timeout(
            Duration::from_secs(5),
            prune_older_than(&pool, ttl_days, &ctx, PRUNE_BUDGET),
        )
        .await
        .expect("a refresh in progress must not block cleanup")
        .unwrap();
        lock.rollback().await.unwrap();
        let deleted = prune_older_than(&pool, ttl_days, &ctx, PRUNE_BUDGET)
            .await
            .unwrap()
            .deleted;
        assert!(deleted >= 1, "the aged row is pruned ({deleted})");
        let left: Vec<CachedRow> = fetch(&pool, &backend, "es", &[a.clone(), b.clone()], None)
            .await
            .unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].text_sha256, b, "the fresh row survives");

        sqlx::query("DELETE FROM social.translation_cache WHERE backend = $1")
            .bind(&backend)
            .execute(&pool)
            .await
            .unwrap();
    }
}
