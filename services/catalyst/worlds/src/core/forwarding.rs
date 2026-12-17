//! Read-only history of Worlds deployment forwarding.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde_json::Value;

use crate::content::forward::{self, Lane, ListQuery};

use super::SharedState;
use super::auth::authorize_admin;
use super::http::ApiError;

const LANE: Lane = Lane {
    table: "worlds.forward_outbox",
    world_column: Some("world_name"),
};

/// `GET /admin/forwarding/{entity_id}`: one publish's forwarding record.
pub async fn get(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Path(entity_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    authorize_admin(state.settings.admin_token.as_deref(), &headers)?;
    forward::status_of(&state.pool, &LANE, &entity_id)
        .await?
        .map(Json)
        .ok_or_else(|| ApiError::not_found(format!("No forwarding record for {entity_id}.")))
}

/// `GET /admin/forwarding?status=&before=&limit=`: the records, newest
/// first, `next` the cursor of the following page.
pub async fn list(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>, ApiError> {
    authorize_admin(state.settings.admin_token.as_deref(), &headers)?;
    let status = q.status().map_err(ApiError::bad_request)?;
    Ok(Json(
        forward::list(&state.pool, &LANE, status, q.before, q.limit).await?,
    ))
}

pub async fn retry(
    State(state): State<SharedState>,
    headers: HeaderMap,
    Path(_): Path<String>,
) -> Result<Json<Value>, ApiError> {
    authorize_admin(state.settings.admin_token.as_deref(), &headers)?;
    Err(ApiError::service_unavailable(
        "Deployment forwarding is disabled.",
    ))
}
