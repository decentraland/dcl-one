//! dcl-lists: `POST /pois` (the map's points of interest, parcel coords) and
//! `POST /banned-names`, each `{"data": [...]}`. POIs come from stored rows and
//! operator edits. Only banned names are mirrored. Both reads apply the
//! `lists_local` overlay over `explore_api.lists`.

use std::sync::LazyLock;

use crate::shared::routing::post;
use anyhow::Context as _;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use super::{Shared, mirror};
use crate::jobs::JobContext;

/// The points-of-interest list (`POST /pois`), parcel coordinates.
pub const POIS: &str = "pois";
const BANNED_NAMES: &str = "banned-names";
pub const MIRROR: &str = "lists";
const BODY_CAP: usize = 4 << 20;

#[derive(Debug, Serialize, Deserialize)]
pub struct ListResponse {
    pub data: Vec<String>,
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/pois", post(post_pois))
        .route("/banned-names", post(post_banned_names))
}

/// The served set: base values plus local additions, minus local removals, sorted.
pub async fn values<'e>(pool: impl sqlx::PgExecutor<'e>, list: &str) -> sqlx::Result<Vec<String>> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT value FROM (
             SELECT value FROM explore_api.lists WHERE list = $1
             UNION
             SELECT value FROM explore_api.lists_local WHERE list = $1 AND present
         ) v
         WHERE value NOT IN (SELECT value FROM explore_api.lists_local WHERE list = $1 AND NOT present)
         ORDER BY value COLLATE \"C\"",
    )
    .bind(list)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|(v,)| v).collect())
}

/// [`digest`] of what [`values`] answers for the banned names, as one scalar.
pub const BANNED_NAMES_DIGEST: &str = "(SELECT encode(sha256(convert_to(
    COALESCE(string_agg(value, E'\\n' ORDER BY value COLLATE \"C\"), ''), 'UTF8')), 'hex')
  FROM (SELECT value FROM explore_api.lists WHERE list = 'banned-names'
        UNION
        SELECT value FROM explore_api.lists_local WHERE list = 'banned-names' AND present) v
  WHERE value NOT IN (SELECT value FROM explore_api.lists_local WHERE list = 'banned-names' AND NOT present))";

pub fn digest(values: &[String]) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(values.join("\n")))
}

/// `present = true` adds a value to the effective list. `false` hides it.
pub async fn set_local(pool: &PgPool, list: &str, value: &str, present: bool) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO explore_api.lists_local (list, value, present)
         VALUES ($1, $2, $3)
         ON CONFLICT (list, value) DO UPDATE
         SET present = EXCLUDED.present, updated_at = timezone('UTC', now())",
    )
    .bind(list)
    .bind(value)
    .bind(present)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn clear_local(pool: &PgPool, list: &str, value: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM explore_api.lists_local WHERE list = $1 AND value = $2")
        .bind(list)
        .bind(value)
        .execute(pool)
        .await?;
    Ok(())
}

/// Replaces the base rows with `values` in one transaction. The overlay
/// still applies to the new base rows.
pub async fn replace(pool: &PgPool, list: &str, values: &[String]) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    replace_on(&mut tx, list, values).await?;
    tx.commit().await
}

async fn replace_on(
    tx: &mut sqlx::PgConnection,
    list: &str,
    values: &[String],
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO explore_api.lists (list, value)
         SELECT $1, v FROM unnest($2::text[]) AS v
         ON CONFLICT (list, value) DO NOTHING",
    )
    .bind(list)
    .bind(values)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM explore_api.lists l WHERE l.list = $1
                 AND NOT EXISTS (SELECT FROM unnest($2::text[]) AS src(name) WHERE src.name = l.value)")
        .bind(list)
        .bind(values)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

/// Publishes only a nonempty list of nonempty names without surrounding
/// whitespace, control, format or default-ignorable characters. Readers
/// lowercase the stored names without trimming them. Rejecting the whole
/// refresh keeps the last policy in force if any entry is malformed.
pub async fn run_pass(state: &Shared, ctx: &JobContext) -> anyhow::Result<()> {
    mirror::run(&state.pool, MIRROR, ctx, || async {
        let url = format!("{}/{BANNED_NAMES}", state.settings.sources.lists);
        let fetched = mirror::fetch(
            &state.http,
            &state.settings,
            reqwest::Method::POST,
            &url,
            None,
            &[],
            BODY_CAP,
        )
        .await?;
        let doc: ListResponse = serde_json::from_slice(&fetched.body)
            .with_context(|| format!("{}: body is not {{\"data\": [...]}}", mirror::shown(&url)))?;
        static INVISIBLE: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(r"[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]")
                .expect("literal regex compiles")
        });
        anyhow::ensure!(
            doc.data.iter().all(|name| {
                !name.is_empty() && name.trim() == name && !INVISIBLE.is_match(name)
            }),
            "{} answered a blank or malformed name. Keeping stored banned names.",
            mirror::shown(&url)
        );
        let mut values = doc.data;
        values.sort();
        values.dedup();
        anyhow::ensure!(
            !values.is_empty(),
            "{} answered an empty list. Keeping stored banned names.",
            mirror::shown(&url)
        );
        let mut tx = state.pool.begin().await?;
        replace_on(&mut tx, BANNED_NAMES, &values)
            .await
            .context("replacing explore_api.lists banned-names")?;
        mirror::commit(tx, ctx).await?;
        Ok(mirror::PassOutcome {
            items: crate::casts::len_i64(values.len()),
            cursor: None,
        })
    })
    .await
}

async fn serve(state: &Shared, list: &str) -> Response {
    match values(&state.pool, list).await {
        Ok(data) => Json(ListResponse { data }).into_response(),
        Err(err) => super::internal_error("reading explore_api.lists", err),
    }
}

async fn post_pois(State(state): State<Shared>) -> Response {
    serve(&state, POIS).await
}

async fn post_banned_names(State(state): State<Shared>) -> Response {
    serve(&state, BANNED_NAMES).await
}
