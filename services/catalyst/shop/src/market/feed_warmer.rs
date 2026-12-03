//! Keeps the database pages of the Shop's default feeds warm.
//!
//! The Shop opens on the first page of `/v3/catalog/unified` for what is on sale, newest first,
//! one row per item ([`DEFAULT_FEEDS`]). Read cold, that page statement can run
//! past a request's [`super::nft_reads::READ_STATEMENT_TIMEOUT`] and answer 503. [`spawn`] reads
//! the default feeds every [`WARM_EVERY`], one at a time, under [`WARM_STATEMENT_TIMEOUT`]. The
//! pages those reads touch stay in the database's cache for the requests that follow, on every
//! process that shares the database. That cache is shared, so one process in the fleet warms it:
//! the warmer is a fleet-wide job, under its lease.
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
/// The longest wait after failed passes: the wait doubles from [`WARM_EVERY`] per pass that
/// failed in a row, so a database that cannot answer is not asked every minute.
pub const WARM_BACKOFF_MAX: Duration = Duration::from_secs(15 * 60);

/// The Shop's default feeds as its clients ask for them: the first page of what is on sale,
/// newest first, one row per item.
/// - The in-world Shop opens on wearables, and reads emotes on its tab switch.
/// - The web Shop's items grid opens on All (no category), then on the category a visitor picks.
///
/// Both send `listingType=primary` for a visitor without the Marketplace: creators' primary sales
/// only, a statement of its own. Neither sends any other category to this route.
pub const DEFAULT_FEEDS: [&str; 6] = [
    "first=48&skip=0&sortBy=newest&onSale=true&groupBy=item",
    "category=wearable&first=48&skip=0&sortBy=newest&onSale=true&groupBy=item",
    "category=emote&first=48&skip=0&sortBy=newest&onSale=true&groupBy=item",
    "first=48&skip=0&sortBy=newest&onSale=true&listingType=primary&groupBy=item",
    "category=wearable&first=48&skip=0&sortBy=newest&onSale=true&listingType=primary&groupBy=item",
    "category=emote&first=48&skip=0&sortBy=newest&onSale=true&listingType=primary&groupBy=item",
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
    /// The feeds read.
    pub read: usize,
    /// The feeds whose read failed, each with why.
    pub failed: Vec<(&'static str, String)>,
    /// Whether `cancel` ended the pass before it had tried every feed.
    pub cancelled: bool,
}

impl Pass {
    /// Every default feed was read.
    pub fn complete(&self) -> bool {
        !self.cancelled && self.failed.is_empty() && self.read == DEFAULT_FEEDS.len()
    }
}

/// One pass: each default feed read in turn, until `cancel` fires.
pub async fn warm(state: &SharedState, cancel: &CancellationToken) -> Pass {
    let mut pass = Pass::default();
    for query in DEFAULT_FEEDS {
        let pairs = pairs_of(query);
        let filters = super::shop::parse_unified_filters(&pairs);
        let group_by = super::shop::parse_unified_group_by(&pairs);
        let read = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                pass.cancelled = true;
                return pass;
            }
            read = tokio::time::timeout(
                WARM_LIMIT,
                super::shop::read_feed(state, &filters, group_by, WARM_STATEMENT_TIMEOUT),
            ) => read,
        };
        match read {
            Ok(Ok(_)) => pass.read += 1,
            Ok(Err(error)) => pass.failed.push((query, error)),
            Err(_) => pass.failed.push((
                query,
                format!("the read ran past its {} s limit", WARM_LIMIT.as_secs()),
            )),
        }
    }
    pass
}

/// The job's pass: `Ok`, the success the runner records, only when every default feed was read.
/// A pass with a failed read, or one that `cancel` cut short, is an error the runner records as
/// a failed pass. `failing` is set by a failed pass and cleared, with a log line, by the next
/// complete one; a cancelled pass leaves it as it was.
async fn job_pass(
    state: &SharedState,
    failing: &AtomicBool,
    cancel: &CancellationToken,
) -> anyhow::Result<()> {
    let pass = warm(state, cancel).await;
    if pass.cancelled {
        anyhow::bail!(
            "cancelled after {} of {} default feeds: the pass is incomplete",
            pass.read,
            DEFAULT_FEEDS.len()
        );
    }
    if !pass.complete() {
        failing.store(true, Ordering::Relaxed);
        let (feed, error) = pass
            .failed
            .first()
            .map_or(("", ""), |(feed, error)| (*feed, error.as_str()));
        anyhow::bail!(
            "could not read {} of {} default feeds; first `{feed}`: {error}",
            pass.failed.len(),
            DEFAULT_FEEDS.len()
        );
    }
    if failing.swap(false, Ordering::Relaxed) {
        tracing::info!("the Shop feed warmer reads every default feed again");
    }
    Ok(())
}

/// The warmer, while `MARKETPLACE_CATALOG_CACHE_TTL_SECS` is not 0: that setting turns off the v1
/// memo and the warmer together. It is a fleet-wide job (`shop-feed-warmer`): it runs in the one
/// serve process that holds its lease, and an API replica (no fleet jobs) stands it down. N
/// replicas don't read the same pages N times. Its first pass runs within [`WARM_EVERY`] of
/// taking the lease, at a random point. After a failed pass the runner logs it and waits twice
/// as long each time, up to [`WARM_BACKOFF_MAX`].
pub(crate) fn spawn(state: &SharedState, jobs: &crate::jobs::Jobs) {
    if !state.catalog_cache.enabled() {
        return;
    }
    spawn_with(state, jobs, warm_cfg());
}

/// [`spawn`]'s timing: every [`WARM_EVERY`], the first pass after taking the lease jittered by
/// up to as long, failed passes backed off up to [`WARM_BACKOFF_MAX`].
fn warm_cfg() -> crate::jobs::PeriodicCfg {
    crate::jobs::PeriodicCfg::every(WARM_EVERY)
        .with_jitter(WARM_EVERY)
        .with_error_backoff(WARM_BACKOFF_MAX)
}

fn spawn_with(
    state: &SharedState,
    jobs: &crate::jobs::Jobs,
    cfg: crate::jobs::PeriodicCfg,
) -> CancellationToken {
    let state = Arc::clone(state);
    let failing = Arc::new(AtomicBool::new(false));
    jobs.spawn_periodic_leased("shop-feed-warmer", cfg, move |ctx| {
        let (state, failing) = (state.clone(), failing.clone());
        async move { job_pass(&state, &failing, &ctx.cancel).await }
    })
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
        }
        assert!(
            live_total(state).await > 0,
            "the fixture lists something on sale"
        );

        // The bound is the page statement's: held behind a lock on `shop.nft_event`, which only
        // the page statement reads, a 1 ms bound cancels it.
        let mut blocker = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.nft_event IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *blocker)
            .await
            .unwrap();
        for query in DEFAULT_FEEDS {
            let pairs = pairs_of(query);
            let filters = super::super::shop::parse_unified_filters(&pairs);
            let group_by = super::super::shop::parse_unified_group_by(&pairs);
            let cut = tokio::time::timeout(
                Duration::from_secs(5),
                super::super::shop::read_feed(state, &filters, group_by, Duration::from_millis(1)),
            )
            .await
            .expect("the 1 ms bound ends the read")
            .expect_err("a 1 ms bound cancels the page statement");
            assert!(cut.contains("statement timeout"), "{query}: {cut}");
        }
        blocker.rollback().await.unwrap();

        let cancel = CancellationToken::new();
        let pass = warm(state, &cancel).await;
        assert!(pass.complete(), "{pass:?}");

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
        assert!(pass.complete(), "{pass:?}");
        assert!(started.elapsed() >= hold);

        // A cancelled pass stops before its next feed, and is not complete.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let pass = warm(state, &cancelled).await;
        assert_eq!(
            pass,
            Pass {
                cancelled: true,
                ..Pass::default()
            }
        );
        assert!(!pass.complete());

        at_the_runner(state, pool).await;
    }

    fn warmer(jobs: &crate::jobs::Jobs) -> crate::jobs::JobReport {
        jobs.report()
            .into_iter()
            .find(|r| r.name == "shop-feed-warmer")
            .expect("the warmer runs")
    }

    /// Waits up to `within` for the warmer to have completed `n` passes. Unless `ok_allowed`, no
    /// pass seen meanwhile may have recorded a success.
    async fn passes_reach(jobs: &crate::jobs::Jobs, n: u64, within: Duration, ok_allowed: bool) {
        let deadline = Instant::now() + within;
        loop {
            let report = warmer(jobs);
            let progress = report.progress.unwrap_or_default();
            assert!(
                ok_allowed || !progress.contains(" ok "),
                "no pass may succeed here: {progress}"
            );
            if report.passes >= n {
                return;
            }
            assert!(Instant::now() < deadline, "pass {n} never completed");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn rename(pool: &sqlx::PgPool, from: &str, to: &str) {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "ALTER TABLE shop.{from} RENAME TO {to}"
        )))
        .execute(pool)
        .await
        .unwrap();
    }

    /// The runner records a success only for a complete pass. With `shop.nft` (read by every
    /// page statement, not by the gate) renamed away, every read fails.
    async fn at_the_runner(state: &SharedState, pool: &sqlx::PgPool) {
        let tick = Duration::from_millis(100);
        let cfg = || crate::jobs::PeriodicCfg::every(tick).with_error_backoff(tick);
        let feeds = DEFAULT_FEEDS.len();

        // A failed pass, then a pass cancelled while its first read waits: neither succeeds.
        rename(pool, "nft", "nft_warmer_away").await;
        let jobs = crate::jobs::Jobs::new();
        let cancel = spawn_with(state, &jobs, cfg());
        passes_reach(&jobs, 1, Duration::from_secs(30), false).await;
        let report = warmer(&jobs);
        assert!(
            report
                .progress
                .as_deref()
                .unwrap_or_default()
                .starts_with("pass 1 failed"),
            "{report:?}"
        );
        assert!(
            report
                .last_error
                .as_deref()
                .unwrap_or_default()
                .contains(&format!("could not read {feeds} of {feeds}")),
            "{report:?}"
        );
        let mut blocker = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE shop.nft_event IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *blocker)
            .await
            .unwrap();
        rename(pool, "nft_warmer_away", "nft").await;
        // Once a pass waits on the lock, the count stops moving.
        let mut waiting = warmer(&jobs).passes;
        let settled = Instant::now() + Duration::from_secs(10);
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let now = warmer(&jobs).passes;
            if now == waiting {
                break;
            }
            assert!(Instant::now() < settled, "a pass never waited on the lock");
            waiting = now;
        }
        passes_reach(&jobs, waiting, Duration::ZERO, false).await;
        cancel.cancel();
        passes_reach(&jobs, waiting + 1, Duration::from_secs(5), false).await;
        let report = warmer(&jobs);
        assert!(
            report
                .progress
                .as_deref()
                .unwrap_or_default()
                .starts_with(&format!("pass {} failed", waiting + 1)),
            "{report:?}"
        );
        assert!(
            report
                .last_error
                .as_deref()
                .unwrap_or_default()
                .contains(&format!("cancelled after 0 of {feeds}")),
            "{report:?}"
        );
        blocker.rollback().await.unwrap();
        jobs.shutdown(Duration::from_secs(5)).await;

        // A process without fleet jobs (an API replica) stands the warmer down: one process in
        // the fleet warms the shared cache.
        let replica = crate::jobs::Jobs::new().with_fleet_jobs(false);
        spawn_with(state, &replica, cfg());
        let deadline = Instant::now() + Duration::from_secs(5);
        let report = loop {
            let report = warmer(&replica);
            if report.progress.is_some() || Instant::now() >= deadline {
                break report;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        tokio::time::sleep(tick * 5).await;
        let later = warmer(&replica);
        assert!(report.fleet_wide, "{report:?}");
        assert!(
            later
                .progress
                .as_deref()
                .unwrap_or_default()
                .starts_with("stood down"),
            "{later:?}"
        );
        assert_eq!(later.passes, 0, "{later:?}");
        replica.shutdown(Duration::from_secs(5)).await;

        // A failed pass, then a complete one: that pass is the success.
        rename(pool, "nft", "nft_warmer_away").await;
        let jobs = crate::jobs::Jobs::new();
        spawn_with(state, &jobs, cfg());
        passes_reach(&jobs, 1, Duration::from_secs(30), false).await;
        rename(pool, "nft_warmer_away", "nft").await;
        let failed = warmer(&jobs).passes;
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let report = warmer(&jobs);
            if report.passes > failed
                && report
                    .progress
                    .as_deref()
                    .unwrap_or_default()
                    .contains(" ok ")
            {
                break;
            }
            assert!(Instant::now() < deadline, "no complete pass: {report:?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        jobs.shutdown(Duration::from_secs(5)).await;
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
        use super::super::shop::ShopListingType::Primary;
        let feeds: Vec<_> = DEFAULT_FEEDS
            .iter()
            .map(|q| {
                let f = super::super::shop::parse_unified_filters(&pairs_of(q));
                (f.base.category, f.base.listing_type, f.base.sort_by)
            })
            .collect();
        let feed = |category: Option<&str>, listing_type| {
            (
                category.map(str::to_string),
                listing_type,
                Some(super::super::shop::ShopSortBy::Newest),
            )
        };
        assert_eq!(
            feeds,
            [
                feed(None, None),
                feed(Some("wearable"), None),
                feed(Some("emote"), None),
                feed(None, Some(Primary)),
                feed(Some("wearable"), Some(Primary)),
                feed(Some("emote"), Some(Primary)),
            ]
        );
    }

    #[test]
    fn the_first_pass_is_spread_and_failures_back_off() {
        let cfg = warm_cfg();
        assert_eq!(
            (cfg.interval, cfg.jitter, cfg.error_backoff_max),
            (WARM_EVERY, WARM_EVERY, Some(WARM_BACKOFF_MAX))
        );
        assert!(cfg.run_on_start);
    }
}
