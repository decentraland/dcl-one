// from: catalyrst/crates/catalyrst-explorer-api/src/modules/feature_flags.rs (document and route shapes; the served document is the mirrored upstream one with feature_flags_local applied, the embedded asset only the fallback before the first pass)
//! `GET /<app>.json` and `GET /flags/{name}` serve the Explorer snapshot.
//! The publisher uses one configured site origin for all applications. The
//! document is kept as received (`explore_api.feature_flags`, one row per app)
//! so a key upstream adds reaches the client; `feature_flags_local` overrides
//! individual flags.

use crate::shared::routing::get;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde_json::{Value, json};
use sqlx::PgPool;

use super::Shared;
pub use crate::shared::feature_flags::{
    Snapshot, clear_local_flag, set_local_flag, validate, with_local_overrides,
};

pub const MIRROR: &str = "feature-flags";
/// The builder's application, whose document the pass also stores for the
/// builder to read its automated review's flag from.
pub const BUILDER_APP: &str = "builder";
const EMBEDDED_FLAGS: &str = include_str!("feature-flags.explorer.json");

pub fn embedded_document() -> Value {
    serde_json::from_str(EMBEDDED_FLAGS).expect("feature-flags.explorer.json parses")
}

/// The mirrored row for `app` (the embedded asset when there is none yet)
/// with every local override applied to `flags`, into `snapshot`.
pub async fn reload(snapshot: &Snapshot, pool: &PgPool, app: &str) -> sqlx::Result<()> {
    reload_observed(snapshot, pool, app).await.map(drop)
}

/// Follow changes and return the latest upstream publication time for freshness metrics.
pub async fn reload_observed(
    snapshot: &Snapshot,
    pool: &PgPool,
    app: &str,
) -> sqlx::Result<Option<f64>> {
    let mut installed = snapshot.lock_reload().await;
    // A first mirror can have identical bytes to the bundled defaults. Its
    // source can therefore change without advancing the document revision.
    let (revision, published, sourced): (i64, Option<f64>, bool) = sqlx::query_as(
        "SELECT COALESCE((SELECT revision FROM meta.projection_revisions WHERE name='flags'),0),
                EXTRACT(EPOCH FROM f.fetched_at)::float8, f.app IS NOT NULL AND NOT f.document_is_bundled
         FROM (SELECT $1::text AS app) requested LEFT JOIN explore_api.feature_flags f USING (app)",
    ).bind(app).fetch_one(pool).await?;
    if installed.as_ref().is_some_and(|(held_app, seen)| {
        held_app == app && *seen == revision && snapshot.is_sourced() == sourced
    }) {
        return Ok(published);
    }
    let (row, overrides): (Option<Value>, Value) = sqlx::query_as(
        "SELECT (SELECT document FROM explore_api.feature_flags WHERE app = $1 AND NOT document_is_bundled),
                COALESCE((SELECT jsonb_object_agg(name, value)
                          FROM explore_api.feature_flags_local WHERE app = $1), '{}'::jsonb)",
    )
    .bind(app)
    .fetch_one(pool)
    .await?;
    let sourced = row.is_some();
    let mut doc = row.unwrap_or_else(|| {
        if app == "explorer" {
            embedded_document()
        } else {
            json!({"flags": {}, "variants": {}})
        }
    });
    if let (Some(flags), Some(overrides)) = (
        doc.get_mut("flags").and_then(Value::as_object_mut),
        overrides.as_object(),
    ) {
        flags.extend(
            overrides
                .iter()
                .map(|(name, value)| (name.clone(), value.clone())),
        );
    }
    snapshot.replace_sourced(doc, sourced);
    *installed = Some((app.to_owned(), revision));
    Ok(published)
}

/// Write an unstamped row to exercise upgrades from older deployments.
#[cfg(any(test, feature = "test-support"))]
pub async fn store(pool: &PgPool, app: &str, doc: &Value, etag: Option<&str>) -> sqlx::Result<()> {
    store_on(pool, app, doc, etag).await
}

/// Publish only while `fence` is the lease's latest claim. A
/// document read before another process took the lease does not replace the
/// one that process stored after it.
pub async fn store_fenced(
    pool: &PgPool,
    app: &str,
    doc: &Value,
    etag: Option<&str>,
    credits_only: bool,
    fence: Option<&crate::jobs::Fence>,
) -> anyhow::Result<()> {
    // Credits can request explorer.json while the Explorer mirror is off.
    // Old replicas read document directly. Give them a valid base on the
    // first insert, and mark it so new replicas can use their own defaults.
    // Subsequent policy writes preserve the base and its origin together.
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO explore_api.feature_flags AS held
            (app, document, etag, fetched_at, published_at, credits_only_document, document_is_bundled)
         VALUES ($1, COALESCE($4::text::jsonb, $2::jsonb), $3, timezone('UTC', now()), timezone('UTC', now()),
                 CASE WHEN $4::text IS NOT NULL THEN $2::jsonb END, $4::text IS NOT NULL)
         ON CONFLICT (app) DO UPDATE SET
            document = CASE WHEN EXCLUDED.credits_only_document IS NULL
                            THEN EXCLUDED.document ELSE held.document END,
            document_is_bundled = EXCLUDED.document_is_bundled AND held.document_is_bundled,
            credits_only_document = EXCLUDED.credits_only_document,
            etag = EXCLUDED.etag, fetched_at = EXCLUDED.fetched_at,
            published_at = EXCLUDED.published_at, failed = false",
    )
    .bind(app)
    .bind(doc)
    .bind(etag)
    .bind(credits_only.then_some(EMBEDDED_FLAGS))
    .execute(&mut *tx)
    .await?;
    crate::mirror_state::check_fence(fence, &mut tx).await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(any(test, feature = "test-support"))]
async fn store_on<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    app: &str,
    doc: &Value,
    etag: Option<&str>,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO explore_api.feature_flags (app, document, etag, fetched_at)
         VALUES ($1, $2, $3, timezone('UTC', now()))
         ON CONFLICT (app) DO UPDATE
         SET document = EXCLUDED.document, etag = EXCLUDED.etag, fetched_at = EXCLUDED.fetched_at",
    )
    .bind(app)
    .bind(doc)
    .bind(etag)
    .execute(executor)
    .await?;
    Ok(())
}

/// The sibling document of the same feature-flags service: the source names
/// one `<app>.json`; `builder.json` lives beside it.
pub(super) fn sibling_document(url: &str, app: &str) -> Option<String> {
    let (dir, file) = url.rsplit_once('/')?;
    if dir.is_empty() || !file.ends_with(".json") {
        return None;
    }
    Some(format!("{dir}/{app}.json"))
}

pub(super) fn count_entries(doc: &Value) -> i64 {
    let count = |key: &str| {
        doc.get(key)
            .and_then(Value::as_object)
            .map_or(0, |o| crate::casts::len_i64(o.len()))
    };
    count("flags") + count("variants")
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/flags/{name}", get(get_flag))
        .route("/{app_name}", get(get_app_json))
}

/// Any app name answers the mirrored document, as the old service did;
/// upstream's `cache-control: private,no-store` is kept.
async fn get_app_json(State(state): State<Shared>, Path(_app_name): Path<String>) -> Response {
    (
        StatusCode::OK,
        [("cache-control", "private,no-store,max-age=0")],
        Json(state.flags.document()),
    )
        .into_response()
}

async fn get_flag(State(state): State<Shared>, Path(name): Path<String>) -> Response {
    let doc = state.flags.document();
    if let Some(variant) = doc.get("variants").and_then(|v| v.get(&name)) {
        return (StatusCode::OK, Json(variant.clone())).into_response();
    }
    if let Some(flag) = doc.get("flags").and_then(|f| f.get(&name)) {
        return (StatusCode::OK, Json(flag.clone())).into_response();
    }
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "flag_not_found", "name": name })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::{BUILDER_APP, sibling_document};

    #[test]
    fn the_builder_document_sits_beside_the_explorer_one() {
        assert_eq!(
            sibling_document(
                "https://feature-flags.decentraland.org/explorer.json",
                BUILDER_APP
            ),
            Some("https://feature-flags.decentraland.org/builder.json".into())
        );
        assert_eq!(
            sibling_document("http://127.0.0.1:9/flags/explorer.json", BUILDER_APP),
            Some("http://127.0.0.1:9/flags/builder.json".into())
        );
        assert_eq!(sibling_document("explorer.json", BUILDER_APP), None);
        assert_eq!(
            sibling_document("https://x.example/flags", BUILDER_APP),
            None
        );
    }
}
