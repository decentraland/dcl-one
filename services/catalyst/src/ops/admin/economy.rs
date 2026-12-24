//! `/admin/api/credits/*` and `/admin/api/price/*`.
//!
//! Credits operations require the configured service credential, the
//! session wallet and the write gate. Grant issuance records its single
//! audit within the ledger transaction. Revokes and blocks retain their
//! console call audit as well as the ledger's operator audit.
//!
//! Price: the override console's `PUT`/`DELETE` handlers with the price
//! bearer and the wallet as `x-catalyrst-admin` (the override's recorded
//! operator), behind `DATA_WRITES_ENABLED` (`marketplace::DataWrites`).

use axum::Json;
use axum::extract::{Path, State};
use axum::http::Method;
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};

use super::SharedState;
use super::auth::AdminSession;
use super::console::{
    Call, address_field, body_as, bool_field, configured, finish, not_configured, refused,
    segment_field, service_headers, str_field, token_missing,
};
use crate::shared::writes::DataWrites;
use crate::shop::credits::admin::{normalize_address, validate_positive_amount, validated_reason};
use crate::shop::credits::errors::ApiError as CreditsError;

/// The credits state behind the credits admin credential and the credits
/// gate's own predicate, or the answer.
async fn credits_gate(
    state: &SharedState,
    path: &str,
) -> Result<crate::shop::credits::SharedState, Response> {
    let Some(cs) = state.domains.credits.clone() else {
        return Err(not_configured("credits"));
    };
    if cs
        .settings
        .admin_token
        .as_deref()
        .is_none_or(|t| t.trim().is_empty())
    {
        return Err(token_missing("credits"));
    }
    if !cs.settings.writes_enabled && crate::shop::credits::writes::is_gated(&Method::POST, path) {
        return Err(refused(crate::shop::credits::writes::disabled_response()).await);
    }
    Ok(cs)
}

fn opt_string(body: &Value, key: &str) -> Option<String> {
    str_field(body, key).filter(|s| !s.trim().is_empty())
}

/// The form confirms one operation. Only the authenticated session supplies its actor.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct ConsoleGrant {
    address: String,
    amount: String,
    reason: String,
    annotation: Option<String>,
    operation_id: String,
    confirmed: bool,
}

pub async fn credits_grant(
    session: AdminSession,
    State(state): State<SharedState>,
    body: Result<Json<ConsoleGrant>, axum::extract::rejection::JsonRejection>,
) -> Response {
    use crate::shop::credits::issuance::{Grant, Refusal, operation_id};
    let cs = match credits_gate(&state, "/admin/credits/grant").await {
        Ok(cs) => cs,
        Err(resp) => return resp,
    };
    let grant = async {
        let Json(form) = body.map_err(|_| Refusal::Invalid)?;
        if !form.confirmed || !form.amount.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Refusal::Invalid);
        }
        let recipient = normalize_address(&form.address).map_err(|_| Refusal::Invalid)?;
        let receipt = cs
            .console_grant(Grant {
                operator: session.address(),
                recipient: &recipient,
                operation: operation_id(&form.operation_id)?,
                credits: form.amount.parse().map_err(|_| Refusal::Invalid)?,
                reason: &form.reason,
                annotation: form.annotation.as_deref(),
            })
            .await?;
        Ok(Json(
            json!({"address":recipient,"applied":receipt.credits.to_string(),
            "creditId":receipt.credit_id, "replayed":receipt.replayed}),
        ))
    }
    .await;
    // Successful retries share the issuer's original audit. Never copy a
    // rejected request's untrusted target or free text to the audit.
    let answer = grant.into_response();
    if !answer.status().is_success() {
        use crate::shared::audit;
        let entry = audit::Entry::new(session.address(), "credits", "credits.grant")
            .detail(json!({"status": answer.status().as_u16()}))
            .result("error");
        if audit::record(&state.pool, &entry).await.is_err() {
            tracing::warn!("could not audit a refused console grant");
        }
    }
    super::console::envelope(answer).await
}

/// `POST /admin/api/credits/revoke` `{address, amount, reason?}`.
pub async fn credits_revoke(
    session: AdminSession,
    State(state): State<SharedState>,
    Json(body): Json<Value>,
) -> Response {
    let cs = match credits_gate(&state, "/admin/credits/revoke").await {
        Ok(cs) => cs,
        Err(resp) => return resp,
    };
    let actor = session.address().to_string();
    let answer = async {
        let address = normalize_address(&str_field(&body, "address").unwrap_or_default())?;
        let amount = validate_positive_amount(&str_field(&body, "amount").unwrap_or_default())?;
        let reason = validated_reason(&opt_string(&body, "reason"))?;
        let detail = json!({ "address": address, "amount": amount, "reason": reason, "via": "console" });
        let outcome = cs.credits.admin_revoke_credits(&address, &amount, reason.as_deref(), Some(&actor), &detail).await?;
        Ok::<_, CreditsError>(Json(json!({ "address": address, "applied": outcome.applied, "available": outcome.available, "replayed": outcome.replayed })))
    }
    .await
    .into_response();
    let target = str_field(&body, "address")
        .unwrap_or_default()
        .to_lowercase();
    finish(
        &state,
        Call::new(&session, "credits", "credits.revoke")
            .target(target)
            .detail(body),
        answer,
    )
    .await
}

/// `POST /admin/api/credits/user-block` `{address, blocked, reason?}`: the
/// claim block (`/admin/users/{address}/block`).
pub async fn credits_user_block(
    session: AdminSession,
    State(state): State<SharedState>,
    Json(body): Json<Value>,
) -> Response {
    let address = match address_field(&body, "address", "address") {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let cs = match credits_gate(&state, &format!("/admin/users/{address}/block")).await {
        Ok(cs) => cs,
        Err(resp) => return resp,
    };
    let actor = session.address().to_string();
    let answer = async {
        let address = normalize_address(&address)?;
        let blocked = bool_field(&body, "blocked")
            .ok_or_else(|| CreditsError::bad_request("missing JSON body { blocked }"))?;
        let reason = validated_reason(&opt_string(&body, "reason"))?;
        let detail =
            json!({ "address": address, "blocked": blocked, "reason": reason, "via": "console" });
        let blocked = cs
            .credits
            .admin_set_blocked(&address, blocked, reason.as_deref(), Some(&actor), &detail)
            .await?;
        Ok::<_, CreditsError>(Json(json!({ "address": address, "blocked": blocked })))
    }
    .await
    .into_response();
    finish(
        &state,
        Call::new(&session, "credits", "credits.user.block")
            .target(address)
            .detail(body),
        answer,
    )
    .await
}

/// The price state behind the data gate and its bearer, or the answer.
async fn price_for(
    state: &SharedState,
    session: &AdminSession,
    method: Method,
    path: &str,
) -> Result<(crate::price::SharedState, axum::http::HeaderMap), Response> {
    let Some(ps) = state.domains.price.clone() else {
        return Err(not_configured("price"));
    };
    if !ps.settings.writes_enabled && DataWrites::is_gated(&method, path) {
        return Err(refused(DataWrites::disabled_response()).await);
    }
    let Some(token) = configured(ps.settings.admin_token.as_deref()) else {
        return Err(token_missing("price"));
    };
    let headers = service_headers(Some(token), session.address());
    Ok((ps, headers))
}

fn token_vs(body: &Value) -> Result<(String, String), Response> {
    Ok((
        segment_field(body, "token", "token")?,
        segment_field(body, "vs", "vs")?,
    ))
}

/// `POST /admin/api/price/override-set` `{token, vs, value, note?}`.
pub async fn price_override_set(
    session: AdminSession,
    State(state): State<SharedState>,
    Json(body): Json<Value>,
) -> Response {
    let (token, vs) = match token_vs(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (ps, headers) = match price_for(
        &state,
        &session,
        Method::PUT,
        &format!("/admin/api/price/overrides/{token}/{vs}"),
    )
    .await
    {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let rest = super::console::body_without(&body, &["token", "vs"]).unwrap_or_else(|| json!({}));
    let typed = match body_as::<crate::price::handlers::SetOverrideBody>(rest.clone()) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let answer = crate::price::handlers::set_override(
        State(ps),
        headers,
        Path((token.clone(), vs.clone())),
        Json(typed),
    )
    .await;
    finish(
        &state,
        Call::new(&session, "economy", "price.override.set")
            .target(format!("{token}/{vs}"))
            .detail(rest),
        answer,
    )
    .await
}

/// `POST /admin/api/price/override-delete` `{token, vs}`.
pub async fn price_override_delete(
    session: AdminSession,
    State(state): State<SharedState>,
    Json(body): Json<Value>,
) -> Response {
    let (token, vs) = match token_vs(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (ps, headers) = match price_for(
        &state,
        &session,
        Method::DELETE,
        &format!("/admin/api/price/overrides/{token}/{vs}"),
    )
    .await
    {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let answer = crate::price::handlers::clear_override(
        State(ps),
        headers,
        Path((token.clone(), vs.clone())),
    )
    .await;
    finish(
        &state,
        Call::new(&session, "economy", "price.override.delete")
            .target(format!("{token}/{vs}"))
            .detail(json!({ "token": token, "vs": vs })),
        answer,
    )
    .await
}
