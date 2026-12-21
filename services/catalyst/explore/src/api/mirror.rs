//! What every mirror in this module shares: the persisted pass marker
//! (`explore_api.mirror_passes`: a pass is complete when `completed_at` is at
//! or after `started_at`, and `cursor` is what the next one resumes from),
//! the guarded upstream fetch, and the `GET /mirrors` report.

use std::future::Future;

use anyhow::Context as _;
use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::NaiveDateTime;
use reqwest::header::ETAG;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;

use super::{Settings, Shared};
use crate::jobs::JobContext;

pub struct PassOutcome {
    pub items: i64,
    pub cursor: Option<String>,
}

/// Check the generation in the same transaction as the last write. Network
/// and blob reads must finish before opening this transaction.
pub(super) async fn commit(
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    ctx: &JobContext,
) -> anyhow::Result<()> {
    ctx.check_fence(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Runs one pass under its marker: `started_at` before the body, then either
/// `completed_at` + items + cursor, or `last_error` with the marker left
/// incomplete for the report and the next pass.
pub async fn run<F, Fut>(pool: &PgPool, name: &str, ctx: &JobContext, body: F) -> anyhow::Result<()>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = anyhow::Result<PassOutcome>>,
{
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO explore_api.mirror_passes (mirror, started_at)
         VALUES ($1, timezone('UTC', now()))
         ON CONFLICT (mirror) DO UPDATE SET started_at = EXCLUDED.started_at",
    )
    .bind(name)
    .execute(&mut *tx)
    .await
    .with_context(|| format!("{name}: recording the pass start"))?;
    commit(tx, ctx).await?;

    finish(pool, name, ctx, body().await).await
}

async fn finish(
    pool: &PgPool,
    name: &str,
    ctx: &JobContext,
    result: anyhow::Result<PassOutcome>,
) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    match result {
        Ok(outcome) => {
            sqlx::query(
                "UPDATE explore_api.mirror_passes
                 SET passes = passes + 1, items = $2, cursor = COALESCE($3, cursor),
                     completed_at = timezone('UTC', now()), last_error = NULL
                 WHERE mirror = $1",
            )
            .bind(name)
            .bind(outcome.items)
            .bind(outcome.cursor.as_deref())
            .execute(&mut *tx)
            .await
            .with_context(|| format!("{name}: recording the pass completion"))?;
            commit(tx, ctx).await?;
            ctx.progress(format!(
                "{name}: complete pass, {} items, cursor {}",
                outcome.items,
                outcome.cursor.as_deref().unwrap_or("-")
            ));
            tracing::info!(mirror = name, items = outcome.items, cursor = ?outcome.cursor, "mirror pass complete");
            Ok(())
        }
        Err(err) => {
            let message = format!("{err:#}");
            sqlx::query("UPDATE explore_api.mirror_passes SET last_error = $2 WHERE mirror = $1")
                .bind(name)
                .bind(&message)
                .execute(&mut *tx)
                .await
                .with_context(|| format!("{name}: recording the pass failure"))?;
            commit(tx, ctx).await?;
            Err(err)
        }
    }
}

/// What a conditional GET of one upstream object answered.
pub enum Conditional {
    /// 304 to the validators sent.
    NotModified,
    /// 404, 403 or 410: the upstream does not hold the object (an S3 bucket
    /// answers 403 for a missing key it may not list).
    Missing(reqwest::StatusCode),
    Fetched {
        body: Vec<u8>,
        etag: Option<String>,
        last_modified: Option<String>,
        content_type: Option<String>,
    },
}

/// A guarded GET with a body cap and optional validators for a held copy.
/// Any status other than 2xx, 304 and the missing ones is an error naming
/// the host and path only.
pub async fn fetch_conditional(
    client: &crate::http::Outbound,
    settings: &Settings,
    url: &str,
    etag: Option<&str>,
    last_modified: Option<&str>,
    cap: usize,
    timeout: std::time::Duration,
) -> anyhow::Result<Conditional> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(e) = etag.and_then(|e| reqwest::header::HeaderValue::from_str(e).ok()) {
        headers.insert(reqwest::header::IF_NONE_MATCH, e);
    }
    if let Some(m) = last_modified.and_then(|m| reqwest::header::HeaderValue::from_str(m).ok()) {
        headers.insert(reqwest::header::IF_MODIFIED_SINCE, m);
    }
    let target = settings.guarded_url(url)?;
    let resp = client
        .get(target)
        .timeout(timeout)
        .headers(headers)
        .send()
        .await
        .with_context(|| format!("{}: request failed", shown(url)))?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_MODIFIED {
        return Ok(Conditional::NotModified);
    }
    if matches!(status.as_u16(), 403 | 404 | 410) {
        return Ok(Conditional::Missing(status));
    }
    if !status.is_success() {
        anyhow::bail!("{} answered {status}", shown(url));
    }
    let header = |name: reqwest::header::HeaderName| {
        resp.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    let (etag, last_modified, content_type) = (
        header(ETAG),
        header(reqwest::header::LAST_MODIFIED),
        header(reqwest::header::CONTENT_TYPE),
    );
    let body = crate::http::read_body_capped(resp, cap)
        .await
        .with_context(|| format!("{}: reading the body", shown(url)))?;
    Ok(Conditional::Fetched {
        body,
        etag,
        last_modified,
        content_type,
    })
}

pub struct Fetched {
    pub status: reqwest::StatusCode,
    pub etag: Option<String>,
    pub body: Vec<u8>,
}

/// One upstream call: the URL through the SSRF guard, the body through the
/// cap. `Ok` for 2xx and for 304 (empty body); any other status is an error.
pub async fn fetch(
    client: &crate::http::Outbound,
    settings: &Settings,
    method: reqwest::Method,
    url: &str,
    json: Option<&Value>,
    headers: &[(&str, &str)],
    cap: usize,
) -> anyhow::Result<Fetched> {
    let target = settings.guarded_url(url)?;
    let mut req = client
        .request(method, target)
        .header("accept", "application/json");
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    if let Some(body) = json {
        req = req.json(body);
    }
    let resp = req
        .send()
        .await
        .with_context(|| format!("{}: request failed", shown(url)))?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_MODIFIED {
        return Ok(Fetched {
            status,
            etag: None,
            body: Vec::new(),
        });
    }
    if !status.is_success() {
        anyhow::bail!("{} answered {status}", shown(url));
    }
    let etag = resp
        .headers()
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = crate::http::read_body_capped(resp, cap)
        .await
        .with_context(|| format!("{}: reading the body", shown(url)))?;
    Ok(Fetched { status, etag, body })
}

/// The form of an upstream URL that error texts carry: host and path, no
/// scheme, credentials or query. The texts land in `last_error` on
/// `/mirrors` and in logs; the full URL is configuration.
pub fn shown(url: &str) -> String {
    match reqwest::Url::parse(url) {
        Ok(u) => format!("{}{}", u.host_str().unwrap_or("?"), u.path()),
        Err(_) => "<unparseable url>".to_string(),
    }
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PassRow {
    pub mirror: String,
    pub passes: i64,
    pub items: i64,
    pub cursor: Option<String>,
    pub started_at: Option<NaiveDateTime>,
    pub completed_at: Option<NaiveDateTime>,
    pub last_error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PassReport {
    #[serde(flatten)]
    pub row: PassRow,
    /// `completed_at` at or after `started_at`: the last pass ran to the end.
    pub complete: bool,
    /// Seconds since the last complete pass; `None` before the first.
    pub age_secs: Option<i64>,
}

// Keep pass history for rollback without exposing a retired job's last
// failure or growing age on either status endpoint.
const RETIRED: &[&str] = &["satellite"];

/// The admin console expects whole rows with their original column names.
pub async fn admin_rows(pool: &PgPool) -> sqlx::Result<Vec<Value>> {
    sqlx::query_scalar(
        "SELECT to_jsonb(t) FROM explore_api.mirror_passes t
         WHERE mirror <> ALL($1) ORDER BY mirror",
    )
    .bind(RETIRED)
    .fetch_all(pool)
    .await
}

pub async fn report(pool: &PgPool) -> sqlx::Result<Vec<PassReport>> {
    let rows: Vec<PassRow> = sqlx::query_as(
        "SELECT mirror, passes, items, cursor, started_at, completed_at, last_error
         FROM explore_api.mirror_passes WHERE mirror <> ALL($1) ORDER BY mirror",
    )
    .bind(RETIRED)
    .fetch_all(pool)
    .await?;
    let now = chrono::Utc::now().naive_utc();
    Ok(rows
        .into_iter()
        .map(|row| {
            let complete = match (row.started_at, row.completed_at) {
                (Some(started), Some(completed)) => completed >= started,
                _ => false,
            };
            let age_secs = row.completed_at.map(|c| (now - c).num_seconds());
            PassReport {
                row,
                complete,
                age_secs,
            }
        })
        .collect())
}

/// `GET /mirrors`: the pass markers, plus the in-memory grid stamp the map
/// routes serve from, the world manifest this process holds (`worldManifest`)
/// and the last pass of the job that computes one (`worldManifestNative`,
/// read from its marker: on a node that keeps the upstream copy it carries
/// how the computed sets differ from the copy's).
pub async fn status(State(state): State<Shared>) -> Response {
    match report(&state.pool).await {
        Ok(mirrors) => {
            // The computing job's last pass, whichever process ran it.
            let native = super::world_manifest::native::recorded_report(
                mirrors
                    .iter()
                    .find(|m| m.row.mirror == super::world_manifest::native::MIRROR)
                    .and_then(|m| m.row.cursor.as_deref()),
            );
            (
                StatusCode::OK,
                [("cache-control", "no-store")],
                Json(json!({
                    "mirrors": mirrors,
                    "mapGridLastUpdatedAt": state.map.last_updated_at(),
                    "mapGridReady": state.map.is_ready(),
                    "satelliteRegions": state.satellite.region_count(),
                    "satelliteGeneration": state.satellite.generation(),
                    "worldManifest": state.world_manifest.snapshot().map(|h| json!({
                        "blob": h.cid, "bytes": h.body.len(), "occupied": h.counts.occupied,
                        "roads": h.counts.roads, "empty": h.counts.empty, "fetchedAt": h.fetched_at,
                    })),
                    "worldManifestNative": native,
                })),
            )
                .into_response()
        }
        Err(err) => super::internal_error("reading explore_api.mirror_passes", err),
    }
}
