//! One lease per deployment. A round fetches each configured JSON file once,
//! in parallel. Each result commits independently under the current fence.
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use futures::future::join_all;
use serde_json::Value;

use super::{Settings, Shared, feature_flags, mirror};
use crate::config::FlagInputs;
use crate::jobs::{self, JobContext, Jobs, PeriodicCfg};

pub const JOB: &str = "feature-flags-publish";
pub const WAKE: &str = "feature-flags";

pub struct Publisher {
    sources: BTreeMap<String, String>,
    origin: String,
    interval: Duration,
    timeout: Duration,
}

fn site_origin(name: &'static str, raw: &str) -> anyhow::Result<String> {
    let site = raw.trim();
    let url = if name == "CREDITS_SERVER_URL" && !site.contains("://") {
        reqwest::Url::parse(&format!("https://{site}"))
    } else {
        reqwest::Url::parse(site)
    }
    .context(name)?;
    anyhow::ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none(),
        "invalid {name} for feature flags"
    );
    Ok(url.origin().ascii_serialization())
}

impl Publisher {
    pub fn new(settings: &Settings, inputs: FlagInputs<'_>) -> anyhow::Result<Self> {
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
        let mut audiences = Vec::new();
        for source in inputs.sources {
            let base = source.base.trim().trim_end_matches('/');
            if base.is_empty() {
                continue;
            }
            for app in source.apps {
                plan.add(app, format!("{base}/{app}.json"), source.interval)?;
            }
            if let Some(audience) = source.audience {
                audiences.push(audience);
            }
            if let Some(timeout) = source.timeout {
                plan.timeout = timeout;
            }
        }
        if plan.sources.is_empty() {
            return Ok(plan);
        }
        let (name, site) = inputs.site;
        plan.origin = site_origin(name, site)?;
        for (key, raw) in audiences {
            if !raw.trim().is_empty() {
                anyhow::ensure!(
                    site_origin(key, raw)? == plan.origin,
                    "{key} and {name} must have the same feature flag origin"
                );
            }
        }
        for source in plan.sources.values() {
            settings.guarded_url(source)?;
        }
        Ok(plan)
    }

    fn add(&mut self, app: &str, url: String, interval: Duration) -> anyhow::Result<()> {
        let mut parsed = reqwest::Url::parse(url.trim()).context("invalid feature flag source")?;
        anyhow::ensure!(
            parsed.username().is_empty() && parsed.password().is_none(),
            "feature flag source must not contain credentials"
        );
        parsed.set_fragment(None);
        let url = parsed.to_string();
        if let Some(existing) = self.sources.get(app) {
            anyhow::ensure!(
                *existing == url,
                "conflicting feature flag sources for {app}. Configure one URL per document"
            );
        }
        self.sources.insert(app.to_owned(), url);
        self.interval = self
            .interval
            .min(interval.max(crate::shared::feature_flags::MIN_REFRESH));
        Ok(())
    }

    pub fn spawn(self, state: &Shared, jobs: &Jobs) {
        if self.sources.is_empty() {
            return;
        }
        for app in self.sources.keys() {
            tracing::info!(%app,referer=%self.origin,interval_secs=self.interval.as_secs(),"feature flag publication plan");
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
                    mark_failed(&state.pool, app, ctx.fence()).await?;
                }
                outcome
            };
            let result =
                if state.settings.mirrors_enabled && app == &state.settings.feature_flags_app {
                    mirror::run(&state.pool, feature_flags::MIRROR, ctx, || async {
                        let cursor = publish().await?;
                        feature_flags::reload(&state.flags, &state.pool, app).await?;
                        Ok(mirror::PassOutcome {
                            items: feature_flags::count_entries(&state.flags.document()),
                            cursor,
                        })
                    })
                    .await
                } else {
                    publish().await.map(drop)
                };
            if let Err(error) = &result {
                tracing::warn!(app, %error, "feature flag publication failed");
            }
            (app, result)
        }))
        .await;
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
        // A change of audience requires a full response even if the remote
        // validator matches. It changes which document Explorer may serve.
        let credits_only = app == "explorer" && !state.settings.mirrors_enabled;
        let previous: Option<String> = sqlx::query_scalar(
            "SELECT etag FROM explore_api.feature_flags WHERE app=$1 AND published_at=fetched_at AND etag IS NOT NULL AND (credits_only_document IS NOT NULL) = $2"
        ).bind(app).bind(credits_only).fetch_optional(&state.pool).await?;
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
            renew(
                &state.pool,
                app,
                previous.as_deref(),
                credits_only,
                ctx.fence(),
            )
            .await?;
            return Ok(previous);
        }
        let doc: Value =
            serde_json::from_slice(&fetched.body).context("invalid feature flag JSON")?;
        feature_flags::validate(&doc)
            .map_err(|_| anyhow::anyhow!("invalid feature flag document"))?;
        feature_flags::store_fenced(
            &state.pool,
            app,
            &doc,
            fetched.etag.as_deref(),
            credits_only,
            ctx.fence(),
        )
        .await?;
        Ok(fetched.etag)
    }
}

/// The document revision covers local overrides and changed bytes. A 304,
/// failed attempt or legacy writer can change eligibility without changing
/// the bytes, so the reader also observes the two reward policy stamps.
/// The first real Explorer mirror may match the bundled defaults exactly.
#[derive(PartialEq, sqlx::FromRow)]
struct Observation {
    revision: i64,
    explorer_bundled: bool,
    policies: Value,
}

impl Observation {
    async fn read(pool: &sqlx::PgPool) -> sqlx::Result<Self> {
        sqlx::query_as(
            "SELECT COALESCE((SELECT revision FROM meta.projection_revisions WHERE name='flags'),0) AS revision,
                    COALESCE(bool_or(document_is_bundled) FILTER (WHERE app='explorer'), false) AS explorer_bundled,
                    COALESCE(jsonb_agg(jsonb_build_array(app,fetched_at,published_at,failed) ORDER BY app), '[]') AS policies
             FROM explore_api.feature_flags WHERE app IN ('dapps','explorer')"
        ).fetch_one(pool).await
    }
}

/// Subscribe local consumers to committed publications and override changes.
/// Only the publisher is a flag job. The shared listener also refreshes the
/// caches on API-only replicas and when remote flag requests are disabled.
pub fn subscribe<F, Fut>(state: &Shared, jobs: &Jobs, recovery: Duration, reload: F)
where
    F: Fn() -> Fut + Send + 'static,
    Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
{
    let state = state.clone();
    let installed = Arc::new(tokio::sync::Mutex::new(None::<Observation>));
    jobs.on_wake(WAKE, recovery, move || {
        let (state, installed, reload) = (state.clone(), installed.clone(), reload());
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                let mut installed = installed.lock().await;
                let observed = Observation::read(&state.pool).await?;
                if installed.as_ref() == Some(&observed) {
                    return Ok(());
                }
                // A policy renewal or Credits-only fetch can change freshness
                // without changing any served document or local override.
                if installed.as_ref().is_some_and(|last| {
                    last.revision == observed.revision
                        && last.explorer_bundled == observed.explorer_bundled
                }) {
                    reload.await?;
                } else {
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
                }
                *installed = Some(observed);
                Ok(())
            })
            .await
            .context("feature flag reload timed out")?
        }
    });
}

pub(super) async fn mark_failed(
    pool: &sqlx::PgPool,
    app: &str,
    fence: Option<&crate::jobs::Fence>,
) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("UPDATE explore_api.feature_flags SET failed = true WHERE app = $1 AND NOT failed")
        .bind(app)
        .execute(&mut *tx)
        .await?;
    crate::mirror_state::check_fence(fence, &mut tx).await?;
    tx.commit().await?;
    Ok(())
}

pub(super) async fn renew(
    pool: &sqlx::PgPool,
    app: &str,
    previous: Option<&str>,
    credits_only: bool,
    fence: Option<&crate::jobs::Fence>,
) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    let changed = sqlx::query(
        "UPDATE explore_api.feature_flags SET fetched_at = timezone('UTC', now()),
                 published_at = timezone('UTC', now()), failed = false
                 WHERE app = $1 AND published_at = fetched_at AND etag = $2
                   AND (credits_only_document IS NOT NULL) = $3",
    )
    .bind(app)
    .bind(previous)
    .bind(credits_only)
    .execute(&mut *tx)
    .await?;
    anyhow::ensure!(
        changed.rows_affected() == 1,
        "unmatched feature flag validator"
    );
    crate::mirror_state::check_fence(fence, &mut tx).await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn flag_publisher_normalizes_sources_and_bounds_the_round_rate() {
        let mut settings = Settings::for_tests(super::super::Sources::defaults());
        settings.mirrors_enabled = false;
        let mut config = crate::config::Config::parse_for_tests(&[
            "x",
            "--database-url",
            "postgres:///catalyst",
        ])
        .unwrap();
        config.shop.shop_feature_flags_url = "https://EXAMPLE.org:443/".into();
        config.shop.shop_feature_flags_refresh_secs = 1;
        config.social.social_feature_flags_timeout_ms = 1;
        let plan = Publisher::new(&settings, config.flag_inputs()).unwrap();
        assert_eq!(plan.interval, Duration::from_secs(10));
        assert_eq!(plan.timeout, Duration::from_secs(10));
        config.social.social_feature_flags_url = "https://example.org".into();
        let plan = Publisher::new(&settings, config.flag_inputs()).unwrap();
        assert_eq!(plan.sources["dapps"], "https://example.org/dapps.json");
        assert_eq!(plan.timeout, Duration::from_millis(1));
    }
}
