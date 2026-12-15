//! One lease per deployment. A round fetches each configured JSON file once,
//! in parallel. Each result commits independently under the current fence.
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use futures::future::join_all;
use serde_json::Value;

use super::{Settings, Shared, feature_flags, mirror};
use crate::config::Config;
use crate::jobs::{self, JobContext, Jobs, PeriodicCfg};

pub const JOB: &str = "feature-flags-publish";
pub const WAKE: &str = "feature-flags";

pub struct Publisher {
    sources: BTreeMap<String, String>,
    origin: String,
    interval: Duration,
    timeout: Duration,
}

impl Publisher {
    pub fn new(settings: &Settings, config: &Config) -> anyhow::Result<Self> {
        let mut plan = Self {
            sources: BTreeMap::new(),
            origin: String::new(),
            interval: Duration::MAX,
            timeout: Duration::from_secs(10),
        };
        let mirror_interval = Duration::from_secs(300);
        let explorer = &settings.sources.feature_flags;
        if settings.mirrors_enabled && !explorer.is_empty() {
            plan.add(
                &settings.feature_flags_app,
                explorer.clone(),
                mirror_interval,
            )?;
            if let Some(builder) =
                feature_flags::sibling_document(explorer, feature_flags::BUILDER_APP)
            {
                plan.add(feature_flags::BUILDER_APP, builder, mirror_interval)?;
            }
        }
        if !settings.events_flags_url.is_empty() {
            plan.add(
                "events",
                format!("{}/events.json", settings.events_flags_url),
                crate::events::foundation::REFRESH_INTERVAL,
            )?;
        }
        let social = &config.social;
        let shop = &config.shop;
        let social_interval = match social.social_feature_flags_refresh_ms {
            0 => Duration::from_secs(240),
            ms => Duration::from_millis(ms),
        };
        for (base, interval, apps) in [
            (
                &social.social_feature_flags_url,
                social_interval,
                &["dapps"][..],
            ),
            (
                &shop.shop_feature_flags_url,
                Duration::from_secs(shop.shop_feature_flags_refresh_secs.max(1)),
                &["dapps"][..],
            ),
            (
                &shop.credits_feature_flags_url,
                Duration::from_secs(shop.credits_feature_flags_refresh_secs.max(10)),
                &["dapps", "explorer"][..],
            ),
        ] {
            if base.trim().is_empty() {
                continue;
            }
            for app in apps {
                plan.add(
                    app,
                    format!("{}/{app}.json", base.trim().trim_end_matches('/')),
                    interval,
                )?;
            }
        }
        if !social.social_feature_flags_url.trim().is_empty()
            && social.social_feature_flags_timeout_ms > 0
        {
            plan.timeout = Duration::from_millis(social.social_feature_flags_timeout_ms);
        }
        if plan.sources.is_empty() {
            return Ok(plan);
        }
        let explicit = shop.shop_feature_flags_origin.trim();
        let (name, site) = if explicit.is_empty() {
            ("SHOP_BASE_URL", shop.shop_base_url.trim())
        } else {
            ("SHOP_FEATURE_FLAGS_ORIGIN", explicit)
        };
        let url = reqwest::Url::parse(site).context(name)?;
        anyhow::ensure!(
            matches!(url.scheme(), "https" | "http")
                && url.username().is_empty()
                && url.password().is_none(),
            "invalid {name} for feature flags"
        );
        plan.origin = url.origin().ascii_serialization();
        for source in plan.sources.values() {
            let parsed = settings.guarded_url(source)?;
            anyhow::ensure!(
                parsed.username().is_empty() && parsed.password().is_none(),
                "feature flag source must not contain credentials"
            );
        }
        Ok(plan)
    }

    fn add(&mut self, app: &str, url: String, interval: Duration) -> anyhow::Result<()> {
        if let Some(existing) = self.sources.get(app) {
            anyhow::ensure!(
                *existing == url,
                "conflicting feature flag sources for {app}. Configure one URL per document"
            );
        }
        self.sources.insert(app.to_owned(), url);
        self.interval = self.interval.min(interval);
        Ok(())
    }

    pub fn spawn(self, state: &Shared, jobs: &Jobs) {
        if self.sources.is_empty() {
            return;
        }
        let state = state.clone();
        let plan = Arc::new(self);
        jobs.spawn_periodic_leased(JOB, PeriodicCfg::every(plan.interval), move |ctx| {
            let (plan, state) = (plan.clone(), state.clone());
            async move { plan.run(&state, &ctx).await }
        });
    }

    pub async fn run(&self, state: &Shared, ctx: &JobContext) -> anyhow::Result<()> {
        let results = join_all(self.sources.iter().map(|(app, url)| async move {
            let publish = || async {
                let outcome = self.fetch(state, ctx, app, url).await;
                if outcome.is_err() {
                    // Leave the previous bytes and their original timestamp for
                    // grace-period readers. Credits must see the failure too.
                    let mut tx = state.pool.begin().await?;
                    sqlx::query("UPDATE explore_api.feature_flags SET failed = true WHERE app = $1 AND NOT failed")
                        .bind(app).execute(&mut *tx).await?;
                    crate::mirror_state::check_fence(ctx.fence(), &mut tx).await?;
                    tx.commit().await?;
                }
                outcome
            };
            let result = if app == &state.settings.feature_flags_app {
                mirror::run(&state.pool, feature_flags::MIRROR, ctx, || async {
                    let cursor = publish().await?;
                    feature_flags::reload(&state.flags, &state.pool, app).await?;
                    Ok(mirror::PassOutcome { items: feature_flags::count_entries(&state.flags.document()), cursor })
                }).await
            } else {
                publish().await.map(drop)
            };
            if let Err(error) = &result {
                tracing::warn!(app, %error, "feature flag publication failed");
            }
            (app, result)
        })).await;
        jobs::notify(&state.pool, WAKE).await;
        let failed: Vec<_> = results
            .into_iter()
            .filter_map(|(app, result)| result.err().map(|_| app.as_str()))
            .collect();
        anyhow::ensure!(
            failed.is_empty(),
            "failed feature flag documents: {}",
            failed.join(", ")
        );
        Ok(())
    }

    async fn fetch(
        &self,
        state: &Shared,
        ctx: &JobContext,
        app: &str,
        url: &str,
    ) -> anyhow::Result<Option<String>> {
        let previous: Option<String> = sqlx::query_scalar(
            "SELECT etag FROM explore_api.feature_flags WHERE app=$1 AND published_at=fetched_at AND etag IS NOT NULL"
        ).bind(app).fetch_optional(&state.pool).await?;
        let mut headers = vec![("referer", self.origin.as_str()), ("x-debug", "false")];
        if let Some(etag) = previous.as_deref() {
            headers.push(("if-none-match", etag));
        }
        if app == "events"
            && let Some(hash) = state.settings.events_flags_user_id.as_deref()
        {
            headers.push(("x-address-hash", hash));
        }
        let timeout = if app == "dapps" {
            self.timeout
        } else {
            Duration::from_secs(10)
        };
        let fetched = tokio::time::timeout(
            timeout,
            mirror::fetch(
                &state.http,
                &state.settings,
                reqwest::Method::GET,
                url,
                None,
                &headers,
                crate::shared::feature_flags::BODY_CAP,
            ),
        )
        .await
        .context("feature flag request timed out")??;
        if fetched.status == reqwest::StatusCode::NOT_MODIFIED {
            let mut tx = state.pool.begin().await?;
            let changed = sqlx::query(
                "UPDATE explore_api.feature_flags SET fetched_at = timezone('UTC', now()),
                 published_at = timezone('UTC', now()), failed = false
                 WHERE app = $1 AND published_at = fetched_at AND etag = $2",
            )
            .bind(app)
            .bind(&previous)
            .execute(&mut *tx)
            .await?;
            anyhow::ensure!(
                changed.rows_affected() == 1,
                "unmatched feature flag validator"
            );
            crate::mirror_state::check_fence(ctx.fence(), &mut tx).await?;
            tx.commit().await?;
            return Ok(previous);
        }
        let doc: Value =
            serde_json::from_slice(&fetched.body).context("invalid feature flag JSON")?;
        feature_flags::validate(&doc)
            .map_err(|_| anyhow::anyhow!("invalid feature flag document"))?;
        feature_flags::store_fenced(&state.pool, app, &doc, fetched.etag.as_deref(), ctx.fence())
            .await?;
        Ok(fetched.etag)
    }
}

/// The document revision covers local overrides and changed bytes. A 304,
/// failed attempt or legacy writer can change eligibility without changing
/// the bytes, so the reader also observes the two reward policy stamps.
#[derive(PartialEq, sqlx::FromRow)]
struct Observation {
    revision: i64,
    policies: Value,
}

impl Observation {
    async fn read(pool: &sqlx::PgPool) -> sqlx::Result<Self> {
        sqlx::query_as(
            "SELECT COALESCE((SELECT revision FROM meta.projection_revisions WHERE name='flags'),0) AS revision,
                    COALESCE(jsonb_agg(jsonb_build_array(app,fetched_at,published_at,failed) ORDER BY app), '[]') AS policies
             FROM explore_api.feature_flags WHERE app IN ('dapps','explorer')"
        ).fetch_one(pool).await
    }
}

/// One reader on every replica, including processes that run no fleet jobs.
/// Only advance the observation after all readers installed their results.
pub fn spawn_reader<F, Fut>(state: &Shared, jobs: &Jobs, interval: Duration, reload: F)
where
    F: Fn() -> Fut + Send + 'static,
    Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
{
    let state = state.clone();
    let installed = Arc::new(tokio::sync::Mutex::new(None));
    jobs.spawn_periodic(
        "feature-flags-reload",
        PeriodicCfg::every(interval).with_wake(WAKE),
        move |_| {
            let (state, installed, reload) = (state.clone(), installed.clone(), reload());
            async move {
                tokio::time::timeout(Duration::from_secs(5), async {
                    let mut installed = installed.lock().await;
                    let observed = Observation::read(&state.pool).await?;
                    if installed.as_ref() == Some(&observed) {
                        return Ok(());
                    }
                    let (explorer, other) = tokio::join!(
                        feature_flags::reload(
                            &state.flags,
                            &state.pool,
                            &state.settings.feature_flags_app
                        ),
                        reload
                    );
                    explorer?;
                    other?;
                    *installed = Some(observed);
                    Ok(())
                })
                .await
                .context("feature flag reload timed out")?
            }
        },
    );
}
