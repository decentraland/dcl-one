use axum::Json;
use axum::extract::{Request, State};
use axum::response::IntoResponse;

use super::SharedState;
use super::errors::AppResult;
use super::queries;
use super::query_params::{parse_query_string, qs_get_js_number};

const MAX_FAILED_DEPLOYMENTS_PAGE_SIZE: i64 = 1000;

/// Without `offset`/`limit` the first 1000 rows come back in table order;
/// with either, a page of at most 1000. Upstream answers its whole list to
/// the first form; here a longer list is read in pages.
pub async fn get_failed_deployments(
    State(state): State<SharedState>,
    request: Request,
) -> AppResult<impl IntoResponse> {
    let params = parse_query_string(request.uri().query().unwrap_or(""));
    let offset = qs_get_js_number(&params, "offset");
    let limit = qs_get_js_number(&params, "limit");

    let paged = offset.is_some() || limit.is_some();
    let safe_offset = offset.filter(|&o| o > 0).unwrap_or(0);
    let safe_limit = match limit {
        Some(l) => l.clamp(0, MAX_FAILED_DEPLOYMENTS_PAGE_SIZE),
        None => MAX_FAILED_DEPLOYMENTS_PAGE_SIZE,
    };

    let failed = queries::failed_deployments(&state.pool, safe_offset, safe_limit, paged).await?;
    Ok(Json(failed))
}
