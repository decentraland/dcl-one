//! `GET /v1/reported-tokens/{chainId}/{contractAddress}/{tokenId}`: whether a
//! token is reported as stolen (`crate::reported`, the rule every sale entry
//! applies). `reported` is `null` while an Estate's parcels can't be read, so
//! a page neither warns nor clears it.

use alloy_primitives::Address;
use axum::Json;
use axum::extract::{Path, State};
use axum::http::header::CACHE_CONTROL;
use axum::response::{IntoResponse, Response};
use serde_json::json;

use super::SharedState;
use super::wire::ApiError;
use crate::reported::{Refusal, Token, refuse};
use crate::types::parse_decimal;

pub const PATH: &str = "/v1/reported-tokens/{chain_id}/{contract}/{token_id}";

pub async fn get_reported_token(
    State(state): State<SharedState>,
    Path((chain_id, contract, token_id)): Path<(String, String, String)>,
) -> Response {
    let (Ok(chain_id), Ok(contract), Ok(token_id)) = (
        chain_id.parse::<u64>(),
        contract.parse::<Address>(),
        parse_decimal(&token_id),
    ) else {
        return ApiError::bad_request("Invalid token").into_response();
    };
    let token = Token {
        chain_id,
        contract,
        token_id,
    };
    let reported = match refuse(&state.pool, [token]).await {
        Ok(()) => Some(false),
        Err(Refusal::Reported) => Some(true),
        Err(Refusal::Unchecked) => None,
    };
    (
        [(CACHE_CONTROL, "no-cache")],
        Json(json!({ "ok": true, "data": { "reported": reported } })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::land_authz::LAND_MAINNET;
    use crate::test_db::OwnDatabase;
    use axum::http::StatusCode;
    use serde_json::Value;

    async fn ask(state: &SharedState, contract: &str, token_id: &str) -> (StatusCode, Value) {
        let path = Path(("1".into(), contract.into(), token_id.into()));
        let answer = get_reported_token(State(state.clone()), path).await;
        let status = answer.status();
        let body = axum::body::to_bytes(answer.into_body(), 4_096)
            .await
            .unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    #[tokio::test]
    async fn it_answers_reported_clean_or_unknown() {
        let Some(db) = OwnDatabase::create("reported_tokens_route").await else {
            return;
        };
        let state = std::sync::Arc::new(crate::market::MarketplaceState::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::market::Settings::for_tests(),
        ));
        let parcel = crate::reported::a_reported_parcel();
        let answer = |reported: Value| {
            (
                StatusCode::OK,
                json!({ "ok": true, "data": { "reported": reported } }),
            )
        };
        let land = LAND_MAINNET.land_registry;
        let estates = LAND_MAINNET.estate_registry;
        assert_eq!(ask(&state, land, &parcel).await, answer(json!(true)));
        assert_eq!(ask(&state, land, "1").await, answer(json!(false)));
        crate::test_db::publish_land_owner(&db.pool, estates, "23", "0x01").await;
        assert_eq!(ask(&state, estates, "23").await, answer(json!(false)));
        sqlx::query("UPDATE land_authz.index_cursor SET folded_at = folded_at - interval '1 day'")
            .execute(&db.pool)
            .await
            .unwrap();
        assert_eq!(ask(&state, estates, "23").await, answer(Value::Null));
        for (contract, token_id) in [("0x1", "1"), (land, "-1"), (land, "x")] {
            assert_eq!(
                ask(&state, contract, token_id).await.0,
                StatusCode::BAD_REQUEST,
                "{contract} {token_id}"
            );
        }
        db.drop().await;
    }
}
