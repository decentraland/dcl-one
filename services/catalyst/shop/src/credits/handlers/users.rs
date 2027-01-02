//! Signed USD balances and compatibility responses for the inactive program.

use axum::Json;
use axum::extract::{OriginalUri, Path, State};
use axum::http::HeaderMap;
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};

use super::signer_from;
use crate::credits::SharedState;
use crate::credits::dto::{
    CreditsData, CreditsProgramProgressResponse, CreditsTotals, ProgressSeason, ProgressWeek,
    SeasonsData, UsdCredits, UserCreditsResponse, UserData,
};
use crate::credits::errors::ApiError;
use crate::credits::history::HeldOut;
use crate::credits::store::Credits;
use crate::types::UsdCents;

type Refusal = (StatusCode, Json<Value>);

pub async fn enroll(
    State(state): State<SharedState>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Refusal, ApiError> {
    signer_from(&state, &headers, "post", "/users", &original).await?;
    Ok((
        StatusCode::BAD_REQUEST,
        Json(json!({"error":"No active season found"})),
    ))
}

pub async fn challenge(
    State(state): State<SharedState>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Refusal, ApiError> {
    signer_from(&state, &headers, "get", "/captcha", &original).await?;
    Ok(no_claim(StatusCode::FORBIDDEN))
}

pub async fn claim(
    State(state): State<SharedState>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Refusal, ApiError> {
    signer_from(&state, &headers, "post", "/captcha", &original).await?;
    Ok(no_claim(StatusCode::BAD_REQUEST))
}

fn no_claim(status: StatusCode) -> Refusal {
    (
        status,
        Json(json!({"ok":false,"message":"No unclaimed credits found"})),
    )
}

pub async fn progress(
    State(state): State<SharedState>,
    Path(wallet_id): Path<String>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Json<CreditsProgramProgressResponse>, ApiError> {
    let wallet = wallet_id.to_lowercase();
    let path = format!("/users/{}/progress", wallet_id);
    let signer = signer_from(&state, &headers, "get", &path, &original).await?;

    if signer.as_str() != wallet {
        return Err(ApiError::forbidden("walletId does not match signer"));
    }

    let blocked = Credits::claim_blocked_on(&state.credits.pool, &wallet).await?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    Ok(Json(CreditsProgramProgressResponse {
        season: ProgressSeason {
            time_left: 0,
            start_date: now.clone(),
            end_date: now,
            season_state: "ENDED".into(),
        },
        current_week: ProgressWeek { time_left: 0 },
        user: UserData {
            has_started_program: false,
        },
        credits: CreditsData {
            available: 0.0,
            expires_in: 0,
            is_blocked_for_claiming: blocked,
        },
        goals: Vec::new(),
    }))
}

pub async fn user_credits(
    State(state): State<SharedState>,
    Path(wallet_id): Path<String>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Json<UserCreditsResponse>, ApiError> {
    let wallet = wallet_id.to_lowercase();
    let path = format!("/users/{}/credits", wallet_id);
    let signer = signer_from(&state, &headers, "get", &path, &original).await?;

    if signer.as_str() != wallet {
        return Err(ApiError::forbidden("walletId does not match signer"));
    }
    Ok(Json(user_credits_body(&state, &wallet).await?))
}

/// What `GET /users/{address}/credits` answers for `wallet` (lowercase), the
/// body the balance stream sends too (`stream.rs`). Read from one REPEATABLE
/// READ, READ ONLY snapshot, so a pledge committed during the read shows in
/// the spendable balance and the hold together, or in neither.
pub(crate) async fn user_credits_body(
    state: &SharedState,
    wallet: &str,
) -> Result<UserCreditsResponse, ApiError> {
    let mut tx = state.credits.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let spendable = state.credits.spendable_on(&mut tx, wallet).await?;
    let held = Credits::held_on(&mut *tx, wallet).await?;
    let unused_cents = held.as_ref().map_or(0, |held| held.cents);
    let lacking = UsdCents::new(spendable.lacking_cents(unused_cents)).credits_ceil();
    let mut response =
        user_credits_response(spendable.spendable_cents(), held, state.card_purchases());
    response.usd.owed_credits = Some(lacking).filter(|credits| *credits > 0);
    let blocked = Credits::claim_blocked_on(&mut *tx, wallet).await?;
    tx.commit().await?;
    if blocked {
        response.message = Some("Claiming is unavailable".into());
        response.is_blocked_for_claiming = Some(true);
    }
    Ok(response)
}

fn user_credits_response(
    spendable_cents: i64,
    held: Option<HeldOut>,
    card_purchases: crate::market::features::CardAccess,
) -> UserCreditsResponse {
    let cents = UsdCents::new(spendable_cents);
    UserCreditsResponse {
        message: None,
        is_blocked_for_claiming: None,
        credits: Vec::new(),
        total_credits: 0.0,
        totals: CreditsTotals {
            expiring: 0.0,
            non_expiring: 0.0,
        },
        usd: UsdCredits {
            balance_cents: cents.get(),
            credits: cents.credits_floor(),
            held,
            owed_credits: None,
        },
        card_purchases,
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, export_to = "credits/"))]
pub struct BalanceOut {
    address: String,
    available: String,
}

pub async fn balance(
    State(state): State<SharedState>,
    Path(wallet_id): Path<String>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Json<BalanceOut>, ApiError> {
    let wallet = wallet_id.to_lowercase();
    let path = format!("/wallet/{}/balance", wallet_id);
    let signer = signer_from(&state, &headers, "get", &path, &original).await?;

    if signer.as_str() != wallet {
        return Err(ApiError::forbidden("walletId does not match signer"));
    }

    let available = state.credits.balance(&wallet).await?;

    Ok(Json(BalanceOut {
        address: wallet,
        available,
    }))
}

pub async fn seasons() -> Json<SeasonsData> {
    Json(SeasonsData {
        last_season: None,
        current_season: None,
        next_season: None,
    })
}

pub async fn status(
    State(state): State<SharedState>,
    Path(wallet): Path<String>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let signer = signer_from(
        &state,
        &headers,
        "get",
        &format!("/users/{wallet}/status"),
        &original,
    )
    .await?;
    if !signer.as_str().eq_ignore_ascii_case(&wallet) {
        return Err(ApiError::forbidden("walletId does not match signer"));
    }
    Ok(Json(
        json!({"ok":true,"data":{"status":"not_registered","optedOutAt":null}}),
    ))
}

pub async fn unregister(
    State(state): State<SharedState>,
    Path(wallet): Path<String>,
    original: OriginalUri,
    headers: HeaderMap,
) -> Result<Refusal, ApiError> {
    let signer = signer_from(
        &state,
        &headers,
        "delete",
        &format!("/users/{wallet}"),
        &original,
    )
    .await?;
    if !signer.as_str().eq_ignore_ascii_case(&wallet) {
        return Err(ApiError::forbidden("walletId does not match signer"));
    }
    Ok((
        StatusCode::NOT_FOUND,
        Json(json!({"ok":false,"error":"User not found"})),
    ))
}

pub async fn season() -> Refusal {
    (
        StatusCode::NOT_FOUND,
        Json(json!({"error":"No active season found"})),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn user_credits_wire_shape_matches_upstream_client_dto() {
        let v = serde_json::to_value(user_credits_response(
            125,
            None,
            crate::market::features::CardAccess::Open,
        ))
        .unwrap();
        // `cardPurchases` is this node's own field beside the upstream shape, which a client reading only that ignores.
        assert_eq!(
            v,
            json!({
                "credits": [],
                "totalCredits": 0,
                "totals": { "expiring": 0, "nonExpiring": 0 },
                "usd": { "balanceCents": 125, "credits": 12 },
                "cardPurchases": "open"
            })
        );
        let held = HeldOut {
            cents: 90,
            credits: 9,
            releases_at_seconds: Some(1_800_000_060),
            purchases: Vec::new(),
        };
        let v = serde_json::to_value(user_credits_response(
            1234,
            Some(held),
            crate::market::features::CardAccess::Open,
        ))
        .unwrap();
        assert_eq!(v["usd"]["balanceCents"], 1234);
        assert_eq!(v["usd"]["credits"], 123);
        assert_eq!(
            v["usd"]["held"],
            json!({ "cents": 90, "credits": 9, "releasesAtSeconds": 1_800_000_060i64, "purchases": [] })
        );
    }

    #[test]
    fn user_credits_zero_state_for_unknown_wallet() {
        let v = serde_json::to_value(user_credits_response(
            0,
            None,
            crate::market::features::CardAccess::Open,
        ))
        .unwrap();
        assert_eq!(v["totalCredits"], 0);
        assert_eq!(v["usd"]["credits"], 0);
        assert_eq!(v["usd"]["balanceCents"], 0);
        assert!(v["usd"].get("held").is_none());
    }

    #[test]
    fn wire_identity_balance() {
        let out = BalanceOut {
            address: "0xabc".into(),
            available: "12.5".into(),
        };
        assert_eq!(
            serde_json::to_value(&out).unwrap(),
            json!({ "address": "0xabc", "available": "12.5" })
        );
    }
}
