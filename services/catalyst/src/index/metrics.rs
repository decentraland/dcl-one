//! Observe durable cursors independently of the workers that advance them.
use crate::chain_index::observation;
use crate::land_authz;
use crate::shared::casts::ApproxF64;
use crate::shop::market::{MarketplaceState, chain_jobs, chain_walk::ChainNet, mirrors, trades};
use chrono::{NaiveDateTime, Utc};
use sqlx::PgPool;
use std::{sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};

const SOURCE_OBSERVED: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_source_observed",
    "Whether the latest sample observed this source.",
    None,
    &["source", "network"],
);
const LAG_LIMIT_BLOCKS: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_lag_limit_blocks",
    "Configured lag threshold in blocks.",
    None,
    &["source", "network"],
);
const HELD_AT_STOP: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_held_at_stop",
    "Whether the cursor has reached its configured stop.",
    None,
    &["source", "network"],
);
const PUBLICATION_EXPECTED: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_publication_expected",
    "Whether the cursor is expected to publish.",
    None,
    &["source", "network"],
);
const HEAD_AGE_SECONDS: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_head_age_seconds",
    "Age of the last verified head read by an indexer.",
    Some(dcl_metrics::Unit::Seconds),
    &["source", "network"],
);
const LAG_BLOCKS: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_lag_blocks",
    "Chain head minus the persisted last block.",
    None,
    &["source", "network"],
);
const LAST_BLOCK: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_last_block",
    "Last persisted block height.",
    None,
    &["source", "network"],
);
const FOLDED_BLOCK: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_folded_block",
    "Last published block height.",
    None,
    &["source", "network"],
);
const FOLD_AGE_SECONDS: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_fold_age_seconds",
    "Elapsed time since the last fold.",
    Some(dcl_metrics::Unit::Seconds),
    &["source", "network"],
);
const QUARANTINED: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_quarantined",
    "Whether the cursor is quarantined.",
    None,
    &["source", "network"],
);
const MIRROR_AGE_LIMIT_SECONDS: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_mirror_age_limit_seconds",
    "Configured mirror freshness threshold.",
    Some(dcl_metrics::Unit::Seconds),
    &["source", "network"],
);
const MIRROR_AGE_SECONDS: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_mirror_age_seconds",
    "Age of the latest mirror update.",
    Some(dcl_metrics::Unit::Seconds),
    &["source", "network"],
);
const MIRROR_PAGES: dcl_metrics::GaugeFamily<2> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_mirror_pages",
    "Recorded mirror page count.",
    None,
    &["source", "network"],
);
const SALES_PUBLICATION_AGE_SECONDS: dcl_metrics::GaugeFamily<1> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_sales_publication_age_seconds",
    "Age of the sales accounting publication; NaN while the network's sales are withheld.",
    Some(dcl_metrics::Unit::Seconds),
    &["network"],
);
const SAMPLE_TIMESTAMP_SECONDS: dcl_metrics::GaugeFamily<0> = dcl_metrics::GaugeFamily::new(
    "catalyst_index_sample_timestamp_seconds",
    "Unix timestamp of the latest monitoring pass.",
    Some(dcl_metrics::Unit::Seconds),
    &[],
);
pub(super) const FAMILIES: &[dcl_metrics::Descriptor] = &[
    SOURCE_OBSERVED.descriptor,
    LAG_LIMIT_BLOCKS.descriptor,
    HELD_AT_STOP.descriptor,
    PUBLICATION_EXPECTED.descriptor,
    HEAD_AGE_SECONDS.descriptor,
    LAG_BLOCKS.descriptor,
    LAST_BLOCK.descriptor,
    FOLDED_BLOCK.descriptor,
    FOLD_AGE_SECONDS.descriptor,
    QUARANTINED.descriptor,
    MIRROR_AGE_LIMIT_SECONDS.descriptor,
    MIRROR_AGE_SECONDS.descriptor,
    MIRROR_PAGES.descriptor,
    SALES_PUBLICATION_AGE_SECONDS.descriptor,
    SAMPLE_TIMESTAMP_SECONDS.descriptor,
];

struct Target {
    source: &'static str,
    network: String,
}

impl Target {
    fn set(&self, family: dcl_metrics::GaugeFamily<2>, value: f64) {
        family
            .handle_owned([self.source.into(), self.network.clone().into()])
            .set(value);
    }
}

struct CursorTarget {
    target: Target,
    endpoint: Option<Vec<u8>>,
    max_age: Duration,
    stop_block: Option<u64>,
    chain_id: u64,
    lag_limit: u64,
}

struct MirrorTarget {
    target: Target,
    url: String,
    max_age: Duration,
}

struct Monitor {
    land_registry: String,
    estate_registry: String,
    cursors: Vec<CursorTarget>,
    mirrors: Vec<MirrorTarget>,
    /// The networks whose sales this process accounts for.
    sales: Vec<ChainNet>,
}

pub(super) struct Sampler {
    monitor: Monitor,
    pool: PgPool,
    last_attempt: Mutex<Option<Instant>>,
}

impl Sampler {
    pub(super) fn new(
        market: &Arc<MarketplaceState>,
        land: &land_authz::Settings,
        rentals: Option<bool>,
    ) -> Self {
        Self {
            monitor: Monitor::configured(market, land, rentals),
            pool: market.pool.clone(),
            last_attempt: Mutex::new(None),
        }
    }

    pub(super) async fn refresh(&self) {
        // Coalesce simultaneous requests, including the first scrape. Never
        // advance the timestamp when a required progress read fails.
        let mut last = self.last_attempt.lock().await;
        if last.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) {
            return;
        }
        match tokio::time::timeout(Duration::from_secs(2), self.monitor.sample(&self.pool)).await {
            Ok(Ok(())) => (),
            Ok(Err(error)) => tracing::warn!(%error, "index metrics read failed"),
            Err(_) => tracing::warn!("index metrics read timed out"),
        }
        *last = Some(Instant::now());
    }
}

impl Monitor {
    fn configured(
        market: &Arc<MarketplaceState>,
        land: &land_authz::Settings,
        rentals: Option<bool>,
    ) -> Self {
        let mut cursors = Vec::new();
        for net in ChainNet::ALL {
            for (index, url) in chain_jobs::expected_cursors(market, net, rentals) {
                let settings = &market.settings.market.indexes;
                let Ok(chain_id) = u64::try_from(index.chain_id()) else {
                    tracing::warn!(
                        source = index.indexer(),
                        "index chain ID is negative; not reported"
                    );
                    continue;
                };
                cursors.push(CursorTarget {
                    target: Target {
                        source: index.indexer(),
                        network: net.db_name().into(),
                    },
                    endpoint: url.as_deref().map(observation::endpoint),
                    max_age: settings.interval.saturating_add(Duration::from_secs(180)),
                    stop_block: settings.stop_block(net),
                    chain_id,
                    lag_limit: net.confirmations() + net.publish_lag(),
                });
            }
        }
        if land.index_enabled {
            cursors.push(CursorTarget {
                target: Target {
                    source: "land_authz",
                    network: land.network.clone(),
                },
                endpoint: land.rpc_url.as_deref().map(observation::endpoint),
                max_age: land.interval.saturating_add(Duration::from_secs(180)),
                stop_block: land.stop_block,
                chain_id: if land.network == crate::chain_index::registries::NETWORK_SEPOLIA {
                    11_155_111
                } else {
                    1
                },
                lag_limit: land
                    .confirmations
                    .saturating_add(land_authz::indexer::HEAD_LAG_BLOCKS),
            });
        }
        let settings = &market.settings;
        let mut mirrors = Vec::new();
        if settings.market.mirrors_enabled {
            for net in settings.collection_networks() {
                if let Some(url) = net.url(&market.index) {
                    for mirror in [mirrors::Mirror::Collections, mirrors::Mirror::Items] {
                        mirrors.push(MirrorTarget {
                            target: Target {
                                source: mirror.name(),
                                network: net.db_name().into(),
                            },
                            url: url.into(),
                            max_age: mirrors::stale_after(settings, mirror),
                        });
                    }
                }
            }
        }
        if let Some(url) = &settings.trades_sync_upstream_url {
            mirrors.push(MirrorTarget {
                target: Target {
                    source: "trades",
                    network: "offchain".into(),
                },
                url: url.clone(),
                max_age: trades::max_age(settings.trades_sync_interval),
            });
        }
        Self {
            cursors,
            mirrors,
            sales: ChainNet::ALL
                .into_iter()
                .filter(|&net| chain_jobs::sales_rpc_url(market, net).is_some())
                .collect(),
            land_registry: land.land_registry.clone(),
            estate_registry: land.estate_registry.clone(),
        }
    }
}

// Cursor and mirror rows are bounded by the number of source/network pairs.
#[derive(sqlx::FromRow)]
struct Cursor {
    source: String,
    network: String,
    last_block: i64,
    full_history: bool,
    chain_id: Option<i64>,
    folded_block: Option<i64>,
    folded_at: Option<NaiveDateTime>,
    quarantined: bool,
}

#[derive(sqlx::FromRow)]
struct Mirror {
    source: String,
    network: String,
    url: String,
    completed: Option<NaiveDateTime>,
    pages: i64,
}

#[derive(sqlx::FromRow)]
struct Head {
    endpoint: Vec<u8>,
    chain_id: i64,
    height: i64,
    observed_at: NaiveDateTime,
}

impl Monitor {
    async fn sample(&self, pool: &PgPool) -> anyhow::Result<()> {
        let started = Instant::now();
        let cursors = sqlx::query_as::<_, Cursor>(
            "SELECT indexer AS source, network, last_block, folded_block, folded_at, chain_id, full_history,
                    quarantined_at IS NOT NULL AS quarantined FROM shop.chain_cursor
             UNION ALL SELECT 'land_authz', network, last_block, folded_block, folded_at,
                    NULL::bigint, full_replay_started, false FROM land_authz.index_cursor WHERE land_registry = $1 AND estate_registry = $2",
        )
        .bind(&self.land_registry).bind(&self.estate_registry)
        .fetch_all(pool)
        .await?;
        let mirrors = sqlx::query_as::<_, Mirror>(
            "SELECT mirror AS source, network, source_url AS url, last_complete_pass_at AS completed,
                    pages_fetched AS pages FROM shop.mirror_state
             UNION ALL SELECT 'trades', 'offchain', upstream_url, completed_at, pages_fetched
                    FROM shop.trades_mirror WHERE id = 1"
        ).fetch_all(pool).await?;
        let sales: Vec<(String, Option<NaiveDateTime>)> =
            sqlx::query_as("SELECT network, published_at FROM shop.sale_publication")
                .fetch_all(pool)
                .await?;
        // Optional during a rolling migration. Read progress first and leave
        // room to publish it even if the head table is locked or unavailable.
        let endpoints: Vec<_> = self
            .cursors
            .iter()
            .filter_map(|c| c.endpoint.clone())
            .collect();
        let read_heads = sqlx::query_as::<_,Head>(
            "SELECT endpoint, chain_id, height, observed_at FROM meta.index_head WHERE endpoint = ANY($1)"
        ).bind(endpoints).fetch_all(pool);
        let budget = Duration::from_millis(1900)
            .saturating_sub(started.elapsed())
            .min(Duration::from_millis(250));
        let heads = match tokio::time::timeout(budget, read_heads).await {
            Ok(Ok(rows)) => rows,
            Ok(Err(error)) => {
                tracing::warn!(%error, "index head read failed, reporting unknown lag");
                Vec::new()
            }
            Err(_) => {
                tracing::warn!("index head read timed out, reporting unknown lag");
                Vec::new()
            }
        };
        let now = Utc::now().naive_utc();
        for c in &self.cursors {
            let row = cursors
                .iter()
                .find(|r| r.source == c.target.source && r.network == c.target.network);
            let observation = heads.iter().find(|h| {
                Some(&h.endpoint) == c.endpoint.as_ref()
                    && u64::try_from(h.chain_id).ok() == Some(c.chain_id)
                    && h.observed_at <= now + chrono::Duration::minutes(1)
            });
            if c.endpoint.is_some() {
                c.target.set(
                    HEAD_AGE_SECONDS,
                    age(now, observation.map(|h| h.observed_at)),
                );
            }
            let head = observation
                .filter(|h| (now - h.observed_at).to_std().unwrap_or_default() <= c.max_age)
                .and_then(|h| u64::try_from(h.height).ok());
            if row.is_none() {
                tracing::debug!(network = %c.target.network, source = c.target.source, "matching index cursor missing");
            }
            c.report(row, head, now);
        }
        for m in &self.mirrors {
            let row = mirrors.iter().find(|r| {
                r.source == m.target.source && r.network == m.target.network && r.url == m.url
            });
            m.report(row, now);
        }
        for net in &self.sales {
            let published = sales.iter().find(|(n, _)| n == net.db_name());
            SALES_PUBLICATION_AGE_SECONDS
                .handle([net.db_name()])
                .set(age(now, published.and_then(|(_, at)| *at)));
        }
        SAMPLE_TIMESTAMP_SECONDS
            .handle([])
            .set(gauge(now.and_utc().timestamp()));
        Ok(())
    }
}

fn age(now: NaiveDateTime, at: Option<NaiveDateTime>) -> f64 {
    at.map_or(f64::NAN, |at| gauge((now - at).num_seconds().max(0)))
}

/// An integer as a gauge sample.
fn gauge(n: impl Into<i128>) -> f64 {
    n.into().approx_f64()
}

impl CursorTarget {
    fn report(&self, row: Option<&Cursor>, head: Option<u64>, now: NaiveDateTime) {
        let t = &self.target;
        let lag = head
            .zip(row)
            .filter(|(_, r)| {
                self.target.source == "land_authz"
                    || r.chain_id.and_then(|c| u64::try_from(c).ok()) == Some(self.chain_id)
            })
            .map(|(h, r)| gauge((i128::from(h) - i128::from(r.last_block)).max(0)));
        t.set(SOURCE_OBSERVED, f64::from(lag.is_some()));
        t.set(LAG_LIMIT_BLOCKS, gauge(self.lag_limit));
        let held = self
            .stop_block
            .zip(row)
            .is_some_and(|(stop, row)| i128::from(row.last_block) >= i128::from(stop));
        t.set(HELD_AT_STOP, f64::from(held));
        t.set(
            PUBLICATION_EXPECTED,
            f64::from(row.is_some_and(|r| r.full_history) && !held),
        );
        t.set(LAG_BLOCKS, lag.unwrap_or(f64::NAN));
        t.set(LAST_BLOCK, row.map_or(f64::NAN, |r| gauge(r.last_block)));
        t.set(
            FOLDED_BLOCK,
            row.and_then(|r| r.folded_block).map_or(f64::NAN, gauge),
        );
        t.set(FOLD_AGE_SECONDS, age(now, row.and_then(|r| r.folded_at)));
        t.set(
            QUARANTINED,
            row.map_or(f64::NAN, |r| f64::from(r.quarantined)),
        );
    }
}

impl MirrorTarget {
    fn report(&self, row: Option<&Mirror>, now: NaiveDateTime) {
        let t = &self.target;
        t.set(SOURCE_OBSERVED, f64::from(row.is_some()));
        t.set(MIRROR_AGE_LIMIT_SECONDS, self.max_age.as_secs_f64());
        t.set(MIRROR_AGE_SECONDS, age(now, row.and_then(|r| r.completed)));
        t.set(MIRROR_PAGES, row.map_or(f64::NAN, |r| gauge(r.pages)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        chain_index::{
            logs::{LogSource, RpcSource},
            rpc::Rpc,
        },
        http,
    };
    use axum::{Json, Router, routing::post};
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicU64, Ordering};

    fn gauge(text: &str, name: &str, source: &str, network: &str) -> f64 {
        let labels = [
            format!("source=\"{source}\""),
            format!("network=\"{network}\""),
        ];
        let prefix = format!("catalyst_index_{name}{{");
        let line = text
            .lines()
            .find(|l| l.starts_with(&prefix) && labels.iter().all(|k| l.contains(k)))
            .unwrap_or_else(|| panic!("missing {name} for {source}/{network}"));
        line.split_whitespace().last().unwrap().parse().unwrap()
    }

    #[tokio::test]
    async fn concurrent_scrapes_share_a_deadline_and_keep_the_last_good_sample() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let market = Arc::new(MarketplaceState::new(
            pool.clone(),
            http::Outbound::for_tests(),
            crate::shop::market::Settings::for_tests(),
        ));
        let sampler = Sampler::new(&market, &land_authz::Settings::for_tests(), None);
        let recorder = crate::comms::metrics::prometheus_builder()
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        sampler.refresh().await;
        let timestamp = || {
            handle
                .render()
                .lines()
                .find(|s| s.starts_with("catalyst_index_sample_timestamp_seconds "))
                .unwrap()
                .to_owned()
        };
        let good = timestamp();
        let connection = pool.acquire().await.unwrap();
        *sampler.last_attempt.lock().await = None;
        tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(sampler.refresh(), sampler.refresh());
        })
        .await
        .expect("two scrapes should wait for one two-second deadline");
        assert_eq!(timestamp(), good);
        drop(connection);
        sampler.refresh().await;
        assert_eq!(timestamp(), good);
        *sampler.last_attempt.lock().await = None;
        sampler.refresh().await;
        assert_ne!(timestamp(), good);
    }

    #[tokio::test]
    async fn samples_the_sales_publication_of_each_accounted_network() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let mut settings = crate::shop::market::Settings::for_tests();
        settings.eth_rpc_url = Some("http://127.0.0.1:9/".into());
        settings.market.indexes.sales_enabled = true;
        let market = Arc::new(MarketplaceState::new(
            pool.clone(),
            http::Outbound::for_tests(),
            settings,
        ));
        let monitor = Monitor::configured(&market, &land_authz::Settings::for_tests(), None);
        let recorder = crate::comms::metrics::prometheus_builder()
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let sampled = async || {
            monitor.sample(&pool).await.unwrap();
            let text = handle.render();
            // No RPC, no accounting.
            assert!(!text.contains("sales_publication_age_seconds{network=\"matic\""));
            let line = text
                .lines()
                .find(|l| l.starts_with("catalyst_index_sales_publication_age_seconds{"))
                .unwrap();
            assert!(line.contains("network=\"ethereum\""), "{line}");
            let value: f64 = line.split_whitespace().last().unwrap().parse().unwrap();
            value
        };
        assert!(sampled().await.is_nan(), "never published");
        for (network, hours) in [("ethereum", 3), ("matic", 1)] {
            sqlx::query(
                "INSERT INTO shop.sale_publication (network, block_number, block_hash, input_version,
                     input_epochs, input_revisions, late_collections, published_at)
                 VALUES ($1, 9, '0x' || repeat('0', 64), 1, '{}', '{}', 0, timezone('UTC', now()) - $2 * interval '1 hour')",
            )
            .bind(network)
            .bind(hours)
            .execute(&pool)
            .await
            .unwrap();
        }
        assert!(sampled().await >= 10_800.0);
        sqlx::query("UPDATE shop.sale_publication SET published_at = NULL")
            .execute(&pool)
            .await
            .unwrap();
        assert!(sampled().await.is_nan(), "withheld");
    }

    #[tokio::test]
    async fn samples_durable_progress_while_workers_are_stopped() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        sqlx::query("INSERT INTO shop.chain_cursor
            (indexer, network, start_block, last_block, folded_block, folded_at, full_history, chain_id, quarantined_at, quarantine_reason)
            VALUES ('nft','ethereum',0,88,88,timezone('UTC',now()) - interval '3 hours',true,1,NULL,NULL),
                   ('rentals','ethereum',0,20,NULL,NULL,true,1,timezone('UTC',now()),'unproven')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block)
            VALUES ('ethereum-mainnet','land','estate',35)").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO shop.mirror_state (mirror,network,source_url,last_complete_pass_at,pages_fetched)
            VALUES ('items','ethereum','fixture',timezone('UTC',now()) - interval '1 hour',7)").execute(&pool).await.unwrap();
        let height = Arc::new(AtomicU64::new(100));
        let tip = height.clone();
        let rpc = Router::new().route(
            "/",
            post(move |Json(req): Json<Value>| {
                let block = tip.load(Ordering::Relaxed);
                async move {
                    let result = match req["method"].as_str().unwrap() {
                        "eth_chainId" => "0x1".into(),
                        "eth_blockNumber" => format!("0x{block:x}"),
                        other => panic!("unexpected method {other}"),
                    };
                    Json(json!({"jsonrpc":"2.0","id":req["id"],"result":result}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, rpc).await.unwrap() });
        let http = http::Outbound::for_tests();
        let mut settings = crate::shop::market::Settings::for_tests();
        settings.eth_rpc_url = Some(url.clone());
        settings.eth_collections_subgraph_url = Some("fixture".into());
        settings.market.mirrors_enabled = true;
        settings.market.indexes.nft_enabled = true;
        settings.market.indexes.sales_enabled = true;
        let market = Arc::new(MarketplaceState::new(pool.clone(), http.clone(), settings));
        let mut land = land_authz::Settings::for_tests();
        land.index_enabled = true;
        land.land_registry = "land".into();
        land.estate_registry = "estate".into();
        land.stop_block = Some(35);
        let without_land_rpc = Monitor::configured(&market, &land, Some(false));
        land.stop_block = None;
        land.rpc_url = Some(url.clone());
        let recorder = observation::Recorder::new(&pool);
        let source = RpcSource::new(Rpc::at(&http, &url)).recording(&recorder);
        source.chain_id().await.unwrap();
        source.head().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT FROM meta.index_head WHERE endpoint=$1 AND chain_id=1)",
            )
            .bind(observation::endpoint(&url))
            .fetch_one(&pool)
            .await
            .unwrap()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("verified head was not persisted");
        server.abort();
        let _ = server.await;
        let monitor = Monitor::configured(&market, &land, Some(true));
        let recorder = crate::comms::metrics::prometheus_builder()
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        without_land_rpc.sample(&pool).await.unwrap();
        let incomplete = handle.render();
        assert_eq!(
            gauge(
                &incomplete,
                "source_observed",
                "land_authz",
                "ethereum-mainnet"
            ),
            0.0
        );
        assert_eq!(
            gauge(&incomplete, "source_observed", "nft", "ethereum"),
            1.0
        );
        assert_eq!(
            gauge(
                &incomplete,
                "held_at_stop",
                "land_authz",
                "ethereum-mainnet"
            ),
            1.0
        );
        assert!(!incomplete.contains("source=\"rentals\""));
        assert!(!incomplete.contains("source=\"committee\""));
        monitor.sample(&pool).await.unwrap();
        let text = handle.render();
        assert_eq!(gauge(&text, "lag_blocks", "nft", "ethereum"), 12.0);
        assert_eq!(gauge(&text, "quarantined", "nft", "ethereum"), 0.0);
        assert_eq!(gauge(&text, "folded_block", "nft", "ethereum"), 88.0);
        assert_eq!(gauge(&text, "publication_expected", "nft", "ethereum"), 1.0);
        assert!(gauge(&text, "fold_age_seconds", "nft", "ethereum") >= 10800.0);
        assert_eq!(
            gauge(&text, "lag_blocks", "land_authz", "ethereum-mainnet"),
            65.0
        );
        assert_eq!(gauge(&text, "quarantined", "rentals", "ethereum"), 1.0);
        assert!(gauge(&text, "folded_block", "rentals", "ethereum").is_nan());
        assert_eq!(gauge(&text, "source_observed", "sales", "matic"), 0.0);
        assert!(gauge(&text, "mirror_age_seconds", "items", "ethereum") >= 3600.0);
        assert_eq!(gauge(&text, "mirror_pages", "items", "ethereum"), 7.0);
        // Mixed rollout: the cursor and mirror advance before the head table exists.
        sqlx::query("ALTER TABLE meta.index_head RENAME TO pending_head")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE shop.mirror_state SET pages_fetched=8")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE shop.chain_cursor SET last_block=89 WHERE indexer='nft'")
            .execute(&pool)
            .await
            .unwrap();
        monitor.sample(&pool).await.unwrap();
        let degraded = handle.render();
        assert_eq!(gauge(&degraded, "last_block", "nft", "ethereum"), 89.0);
        assert_eq!(gauge(&degraded, "mirror_pages", "items", "ethereum"), 8.0);
        assert_eq!(gauge(&degraded, "quarantined", "rentals", "ethereum"), 1.0);
        assert!(gauge(&degraded, "lag_blocks", "nft", "ethereum").is_nan());
        assert!(gauge(&degraded, "head_age_seconds", "nft", "ethereum").is_nan());
        sqlx::query("ALTER TABLE meta.pending_head RENAME TO index_head")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE shop.chain_cursor SET last_block=88 WHERE indexer='nft'")
            .execute(&pool)
            .await
            .unwrap();
        let mut blocker = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE meta.index_head IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *blocker)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), monitor.sample(&pool))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            gauge(&handle.render(), "last_block", "nft", "ethereum"),
            88.0
        );
        blocker.rollback().await.unwrap();
        sqlx::query(
            "UPDATE shop.chain_cursor SET folded_at = timezone('UTC',now()) WHERE indexer = 'nft'",
        )
        .execute(&pool)
        .await
        .unwrap();
        monitor.sample(&pool).await.unwrap();
        let healthy = handle.render();
        assert_eq!(gauge(&healthy, "source_observed", "nft", "ethereum"), 1.0);
        assert!(gauge(&healthy, "fold_age_seconds", "nft", "ethereum") < 60.0);
        sqlx::query("UPDATE land_authz.index_cursor SET estate_registry = 'other', last_block=99, folded_block=99, folded_at=timezone('UTC',now())")
            .execute(&pool).await.unwrap();
        monitor.sample(&pool).await.unwrap();
        let wrong_land = handle.render();
        assert_eq!(
            gauge(
                &wrong_land,
                "source_observed",
                "land_authz",
                "ethereum-mainnet"
            ),
            0.0
        );
        assert!(
            gauge(
                &wrong_land,
                "folded_block",
                "land_authz",
                "ethereum-mainnet"
            )
            .is_nan()
        );
        sqlx::query("UPDATE shop.chain_cursor SET full_history = false WHERE indexer = 'nft'")
            .execute(&pool)
            .await
            .unwrap();
        monitor.sample(&pool).await.unwrap();
        assert_eq!(
            gauge(&handle.render(), "publication_expected", "nft", "ethereum"),
            0.0
        );
        sqlx::query("UPDATE meta.index_head SET observed_at = observed_at - interval '1 hour'")
            .execute(&pool)
            .await
            .unwrap();
        monitor.sample(&pool).await.unwrap();
        let stale = handle.render();
        assert!(gauge(&stale, "head_age_seconds", "nft", "ethereum") >= 3600.0);
        assert!(gauge(&stale, "lag_blocks", "nft", "ethereum").is_nan());
        assert_eq!(gauge(&stale, "source_observed", "nft", "ethereum"), 0.0);
        observation::record(&pool, &url, 2, 500, Utc::now()).await;
        observation::record(&pool, "other", 1, 500, Utc::now()).await;
        monitor.sample(&pool).await.unwrap();
        assert!(gauge(&handle.render(), "lag_blocks", "nft", "ethereum").is_nan());
        observation::record(&pool, &url, 1, 200, Utc::now()).await;
        observation::record(
            &pool,
            &url,
            1,
            300,
            Utc::now() - chrono::Duration::minutes(1),
        )
        .await;
        monitor.sample(&pool).await.unwrap();
        let stalled = handle.render();
        assert_eq!(gauge(&stalled, "last_block", "nft", "ethereum"), 88.0);
        assert_eq!(gauge(&stalled, "lag_blocks", "nft", "ethereum"), 112.0);

        sqlx::query("UPDATE shop.chain_cursor SET chain_id = 11155111 WHERE indexer = 'nft'")
            .execute(&pool)
            .await
            .unwrap();
        monitor.sample(&pool).await.unwrap();
        assert!(gauge(&handle.render(), "lag_blocks", "nft", "ethereum").is_nan());
        sqlx::query("DELETE FROM shop.mirror_state")
            .execute(&pool)
            .await
            .unwrap();
        monitor.sample(&pool).await.unwrap();
        let missing = handle.render();
        assert_eq!(gauge(&missing, "source_observed", "items", "ethereum"), 0.0);
        assert!(gauge(&missing, "mirror_age_seconds", "items", "ethereum").is_nan());
        assert_eq!(gauge(&missing, "source_observed", "nft", "ethereum"), 0.0);
        assert!(gauge(&missing, "lag_blocks", "nft", "ethereum").is_nan());
        assert_eq!(gauge(&missing, "quarantined", "rentals", "ethereum"), 1.0);
    }
}
