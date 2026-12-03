//! Keeps the database pages of the Shop's default feeds warm.
//!
//! The in-world Shop opens on the first page of `/v3/catalog/unified` for everything on sale,
//! newest first, one row per item ([`DEFAULT_FEEDS`]). Read cold, that page statement can run
//! past a request's [`super::nft_reads::READ_STATEMENT_TIMEOUT`] and answer 503. In each serve
//! process, [`spawn`] reads the default feeds every [`WARM_EVERY`], one at a time, under
//! [`WARM_STATEMENT_TIMEOUT`]. The pages those reads touch stay in the database's cache for the
//! requests that follow, on every process that shares the database.
//!
//! It answers no request: every request still reads live, under its own bound, with its own
//! gate and proofs. The warmer only reduces how often such a read finds the pages cold.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use super::SharedState;

/// How often [`spawn`] reads the default feeds. A pass runs its feeds one at a time, and the next
/// pass waits for it, so passes never overlap.
pub const WARM_EVERY: Duration = Duration::from_secs(60);
/// The statement bound of a warming read, where a request has
/// [`super::nft_reads::READ_STATEMENT_TIMEOUT`]: a cold page is read in full.
pub const WARM_STATEMENT_TIMEOUT: Duration = Duration::from_secs(60);
/// A warming read still running at this point is given up.
pub const WARM_LIMIT: Duration = Duration::from_secs(90);

/// The Shop's default feeds as it asks for them: the first page of everything on sale, newest
/// first, one row per item, for All and each category tab.
pub const DEFAULT_FEEDS: [&str; 4] = [
    "first=48&skip=0&sortBy=newest&onSale=true&groupBy=item",
    "category=wearable&first=48&skip=0&sortBy=newest&onSale=true&groupBy=item",
    "category=emote&first=48&skip=0&sortBy=newest&onSale=true&groupBy=item",
    "category=ens&first=48&skip=0&sortBy=newest&onSale=true&groupBy=item",
];

fn pairs_of(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// What one pass did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Pass {
    pub read: usize,
    pub failed: Vec<&'static str>,
}

/// One pass: each default feed read in turn, until `cancel` fires.
pub async fn warm(state: &SharedState, cancel: &CancellationToken) -> Pass {
    let mut pass = Pass::default();
    for query in DEFAULT_FEEDS {
        let pairs = pairs_of(query);
        let filters = super::shop::parse_unified_filters(&pairs);
        let group_by = super::shop::parse_unified_group_by(&pairs);
        let read = tokio::select! {
            read = tokio::time::timeout(
                WARM_LIMIT,
                super::shop::read_feed(state, &filters, group_by, WARM_STATEMENT_TIMEOUT),
            ) => read,
            () = cancel.cancelled() => return pass,
        };
        match read {
            Ok(Ok(_)) => pass.read += 1,
            Ok(Err(error)) => {
                tracing::debug!(feed = query, %error, "a Shop feed warming read failed");
                pass.failed.push(query);
            }
            Err(_) => {
                tracing::debug!(feed = query, "a Shop feed warming read ran past its limit");
                pass.failed.push(query);
            }
        }
    }
    pass
}

/// The warmer, in each serve process while `MARKETPLACE_CATALOG_CACHE_TTL_SECS` is not 0. The
/// first pass runs at start. A pass that fails is logged once as it starts failing and once as it
/// recovers, so a node with no catalogue to read does not log every minute.
pub(crate) fn spawn(state: &SharedState, jobs: &crate::jobs::Jobs) {
    if !state.catalog_cache.enabled() {
        return;
    }
    let state = Arc::clone(state);
    let failing = Arc::new(AtomicBool::new(false));
    jobs.spawn_periodic(
        "shop-feed-warmer",
        crate::jobs::PeriodicCfg::every(WARM_EVERY),
        move |ctx| {
            let (state, failing) = (state.clone(), failing.clone());
            async move {
                let pass = warm(&state, &ctx.cancel).await;
                let failed = !pass.failed.is_empty();
                if failed != failing.swap(failed, Ordering::Relaxed) {
                    if failed {
                        tracing::warn!(feeds = ?pass.failed, read = pass.read, "the Shop feed warmer cannot read some default feeds");
                    } else {
                        tracing::info!(read = pass.read, "the Shop feed warmer reads every default feed again");
                    }
                }
                Ok(())
            }
        },
    );
}

/// The warmer's checks over a published catalogue, run by the market fixture test
/// (`the_mirrors_walk_the_subgraph_and_every_market_route_answers_over_them`).
#[cfg(test)]
pub(crate) mod served {
    use std::time::Instant;

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use serde_json::Value;
    use tower::ServiceExt;

    use super::*;

    async fn get(state: &SharedState, uri: &str) -> (StatusCode, Value) {
        let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
        let resp = super::super::market_router(state.clone())
            .oneshot(req)
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    pub(crate) async fn the_default_feeds_are_read_under_the_warming_bound(
        state: &SharedState,
        pool: &sqlx::PgPool,
    ) {
        // A warming read is the route's own page, under its own bound.
        for query in DEFAULT_FEEDS {
            let pairs = pairs_of(query);
            let filters = super::super::shop::parse_unified_filters(&pairs);
            let group_by = super::super::shop::parse_unified_group_by(&pairs);
            let (status, live) = get(state, &format!("/v3/catalog/unified?{query}")).await;
            assert_eq!(status, StatusCode::OK, "{query}: {live}");
            let warmed =
                super::super::shop::read_feed(state, &filters, group_by, WARM_STATEMENT_TIMEOUT)
                    .await
                    .unwrap();
            assert_eq!(
                (&warmed["data"], &warmed["total"]),
                (&live["data"], &live["total"]),
                "{query}"
            );
            let cut =
                super::super::shop::read_feed(state, &filters, group_by, Duration::from_millis(1))
                    .await
                    .expect_err("a 1 ms bound cancels the page statement");
            assert!(cut.contains("statement timeout"), "{query}: {cut}");
        }
        assert!(
            live_total(state).await > 0,
            "the fixture lists something on sale"
        );

        let cancel = CancellationToken::new();
        assert_eq!(
            warm(state, &cancel).await,
            Pass {
                read: DEFAULT_FEEDS.len(),
                failed: vec![]
            }
        );

        // A warming read waits past a request's bound: held behind a lock for longer than it,
        // the pass still reads every feed once the lock goes. Only the page statement waits:
        // its trades' ownership proof reads `shop.nft_event`, the catalogue gate does not.
        let mut blocker = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.nft_event IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *blocker)
            .await
            .unwrap();
        let started = Instant::now();
        let warming = {
            let state = state.clone();
            tokio::spawn(async move { warm(&state, &CancellationToken::new()).await })
        };
        let hold = super::super::nft_reads::READ_STATEMENT_TIMEOUT + Duration::from_secs(1);
        tokio::time::sleep(hold).await;
        assert!(!warming.is_finished(), "the warming read waits on the lock");
        blocker.rollback().await.unwrap();
        let pass = tokio::time::timeout(Duration::from_secs(60), warming)
            .await
            .expect("the pass ends once the lock goes")
            .unwrap();
        assert_eq!(pass.read, DEFAULT_FEEDS.len(), "{pass:?}");
        assert!(started.elapsed() >= hold);

        // A cancelled pass stops before its next feed.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert_eq!(warm(state, &cancelled).await, Pass::default());
    }

    async fn live_total(state: &SharedState) -> i64 {
        let (_, body) = get(state, &format!("/v3/catalog/unified?{}", DEFAULT_FEEDS[0])).await;
        body["total"].as_i64().unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_feeds_parse_as_the_shop_asks() {
        for query in DEFAULT_FEEDS {
            let pairs = pairs_of(query);
            let filters = super::super::shop::parse_unified_filters(&pairs);
            assert_eq!(
                super::super::shop::parse_unified_group_by(&pairs),
                super::super::shop::UnifiedGroupBy::Item,
                "{query}"
            );
            assert_eq!(
                (filters.base.first, filters.base.skip),
                (Some(48), Some(0)),
                "{query}"
            );
            assert!(filters.contract_addresses.is_none() && filters.item_ids.is_none());
        }
        let categories: Vec<_> = DEFAULT_FEEDS
            .iter()
            .map(|q| {
                super::super::shop::parse_unified_filters(&pairs_of(q))
                    .base
                    .category
            })
            .collect();
        assert_eq!(
            categories,
            [
                None,
                Some("wearable".to_string()),
                Some("emote".to_string()),
                Some("ens".to_string())
            ]
        );
    }
}
