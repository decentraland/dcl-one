// from: shop-server@dc1a8be96:src/controllers/routes.ts (the notify block), src/controllers/schemas/{notify-request,notify-on-sale}.ts, src/controllers/handlers/{create-notify-request,get-notify-request,delete-notify-request,notify-on-sale-handler}.ts, src/ports/notify/component.ts, src/logic/notify/{consumer,on-sale}.ts
//! Availability subscriptions: shop-server's "notify me when available"
//! waitlist (SHOP.md, "Backend work" 6). A signed-in buyer asks to be
//! emailed when a sold-out or unlisted item is on sale again; the wallet is
//! the verified signed-fetch signer (a scene-signed chain is refused: a
//! scene the buyer walks into must not read their email or cancel their
//! alerts as that account), so a caller only ever reads, writes or cancels
//! their own row (`shop.item_notify_requests`).
//!
//! The two hops shop-server made over the network are local here
//! (`delivery`): the trigger is the `shop-notify-availability` job reading
//! the pending items' state from the items mirror and recording an on-sale
//! transition together with one outbox row per pending subscriber
//! (`shop.item_notify_outbox`, the SQS hop); the sender is the
//! `shop-notify-deliveries` job claiming due rows under a lease, mailing
//! each through `social::notifications::email` (the upstream
//! code-rendered template, web2 copy only) outside any transaction, and
//! marking the row sent and the request notified in one statement, so a
//! duplicate trigger or a redelivery never re-notifies. An in-process
//! caller (an indexer that sees the ITEM_PUBLISHED event) may call
//! [`item_on_sale`] directly: the upstream `POST /notify/item-on-sale`
//! without the bearer.
//!
//! Routes (`shop_router`, under `/shop-api`, the writes behind
//! `DATA_WRITES_ENABLED`): `POST|GET|DELETE /v1/notify-requests`, the
//! upstream wire shapes (`201 { ok: true }`, `{ subscribed, email? }`,
//! `{ unsubscribed: n }`, `{ error }` refusals).

pub mod delivery;
pub mod store;

#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;

use crate::shared::routing::{erase, get, post};
use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{OriginalUri, Query, State as Extract};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::auth::eip1654::Eip1654Validator;
use crate::jobs::{Jobs, PeriodicCfg};
use crate::shared::signed_fetch::{self, PayloadPolicy, SignedFetchError, SignedPath};
use crate::shared::writes::DataWrites;

pub use delivery::{AvailabilityMailer, OnSaleItem, item_on_sale};
pub use store::{NotifyRequest, NotifyStatus, Subscriptions};

pub const DEFAULT_SHOP_BASE_URL: &str = "https://decentraland.org/shop";
pub const DEFAULT_DELIVERY_INTERVAL: Duration = Duration::from_secs(30);
pub const DEFAULT_WATCH_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Settings {
    /// `SHOP_BASE_URL`: the deep link base of the item page and the opt-out page in the email.
    pub shop_base_url: String,
    /// `SHOP_NOTIFY_DELIVERY_INTERVAL_SECS`, `SHOP_NOTIFY_WATCH_INTERVAL_SECS`.
    pub delivery_interval: Duration,
    pub watch_interval: Duration,
    pub skip_delivery: bool,
    pub writes_enabled: bool,
    pub version: String,
    pub commit_hash: String,
    /// `NOTIFY_TRIGGER_TOKEN`: bearer token protecting `POST /notify/item-on-sale`.
    pub notify_trigger_token: Option<String>,
}

impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Settings")
            .field("shop_base_url", &self.shop_base_url)
            .field("delivery_interval", &self.delivery_interval)
            .field("watch_interval", &self.watch_interval)
            .field("skip_delivery", &self.skip_delivery)
            .field("writes_enabled", &self.writes_enabled)
            .field("version", &self.version)
            .field("commit_hash", &self.commit_hash)
            .field(
                "notify_trigger_token",
                &self
                    .notify_trigger_token
                    .as_deref()
                    .is_some_and(|t| !t.is_empty()),
            )
            .finish()
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            shop_base_url: DEFAULT_SHOP_BASE_URL.to_string(),
            delivery_interval: DEFAULT_DELIVERY_INTERVAL,
            watch_interval: DEFAULT_WATCH_INTERVAL,
            skip_delivery: false,
            writes_enabled: false,
            version: String::new(),
            commit_hash: String::new(),
            notify_trigger_token: None,
        }
    }
}

pub struct State {
    pub store: Subscriptions,
    pub mailer: Arc<dyn AvailabilityMailer>,
    pub settings: Settings,
    pub eip1654: Option<Arc<dyn Eip1654Validator>>,
}

pub type SharedState = Arc<State>;

impl State {
    pub fn new(
        pool: PgPool,
        mailer: Arc<dyn AvailabilityMailer>,
        settings: Settings,
        eip1654: Option<Arc<dyn Eip1654Validator>>,
    ) -> Self {
        Self {
            store: Subscriptions::new(pool),
            mailer,
            settings,
            eip1654,
        }
    }

    /// The watcher queues alerts independently of local mail credentials and the write gate.
    /// Only eligible replicas compete for the delivery lease.
    pub fn spawn_jobs(self: &Arc<Self>, jobs: &Jobs) {
        let state = self.clone();
        jobs.spawn_periodic_leased(
            "shop-notify-availability",
            PeriodicCfg::every(self.settings.watch_interval.max(Duration::from_secs(1)))
                .with_jitter(Duration::from_secs(5))
                .with_error_backoff(Duration::from_secs(600)),
            move |ctx| {
                let state = state.clone();
                async move {
                    let summary = delivery::watch_pass(state.store.pool()).await?;
                    if summary.transitions > 0 || summary.enqueued > 0 {
                        tracing::info!(?summary, "availability watch pass");
                    }
                    ctx.progress(format!("{summary:?}"));
                    Ok(())
                }
            },
        );
        let Some(policy) = delivery::DeliveryPolicy::for_replica(
            self.mailer.as_ref(),
            self.settings.skip_delivery,
        ) else {
            tracing::info!("availability alert delivery waits for a replica with mail credentials");
            return;
        };
        if self.settings.skip_delivery {
            tracing::info!(
                "SHOP_NOTIFY_SKIP_DELIVERY enabled: availability alerts are recorded as skipped"
            );
        }
        let state = self.clone();
        jobs.spawn_periodic_leased(
            "shop-notify-deliveries",
            PeriodicCfg::every(self.settings.delivery_interval.max(Duration::from_secs(1)))
                .with_jitter(Duration::from_secs(5))
                .with_error_backoff(Duration::from_secs(300)),
            move |ctx| {
                let state = state.clone();
                async move {
                    let summary = delivery::run_eligible_pass(
                        state.store.pool(),
                        state.mailer.as_ref(),
                        &state.settings.shop_base_url,
                        policy,
                    )
                    .await?;
                    if summary.claimed > 0 {
                        tracing::info!(?summary, "availability deliveries pass");
                        ctx.progress(format!("{summary:?}"));
                    }
                    Ok(())
                }
            },
        );
    }
}

/// The waitlist routes; `main.rs` mounts them under `/shop-api` only (the upstream host was the sole alias).
pub fn shop_router(state: SharedState) -> Router {
    let enabled = state.settings.writes_enabled;
    let api = Router::new()
        .route("/status", get(status))
        .route("/notify/item-on-sale", post(notify_on_sale))
        .route(
            "/v1/notify-requests",
            get(read).post(erase(create)).delete(erase(unsubscribe)),
        )
        .with_state(state);
    DataWrites::guard(api, enabled).layer(axum::middleware::from_fn(
        crate::shared::cors::decentraland_cors,
    ))
}

#[derive(Debug)]
pub enum ApiError {
    Status(StatusCode, String),
    InvalidBody(Vec<Value>),
    /// The static signed-fetch refusal (verifier internals never leak).
    Unauthorized,
    Internal(String),
}

impl ApiError {
    fn bad_request(msg: impl Into<String>) -> Self {
        Self::Status(StatusCode::BAD_REQUEST, msg.into())
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        Self::Internal(format!("database: {e}"))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        match self {
            Self::Status(status, message) => (status, Json(json!({ "error": message }))).into_response(),
            Self::InvalidBody(data) => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "message": "Invalid JSON body", "data": data })),
            )
                .into_response(),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized", "message": "This endpoint requires a signed-fetch request (ADR-44)." })),
            )
                .into_response(),
            Self::Internal(detail) => {
                tracing::error!(error = %detail, "notify-requests route failed");
                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "Failed to process notify request" }))).into_response()
            }
        }
    }
}

fn signed_fetch_error(e: SignedFetchError) -> ApiError {
    match e {
        SignedFetchError::MalformedChain { ref detail } if e.is_metadata_refusal() => {
            ApiError::bad_request(format!("Invalid signer: {detail}"))
        }
        // The client source spent its contract-wallet checks: retry later.
        SignedFetchError::RateLimited => {
            ApiError::Status(StatusCode::TOO_MANY_REQUESTS, e.to_string())
        }
        other => {
            tracing::debug!(error = %other, "signed-fetch verification failed for /notify-requests");
            ApiError::Unauthorized
        }
    }
}

/// The verified, lowercased signer over the path the request arrived on.
async fn require_signer(
    state: &State,
    headers: &HeaderMap,
    method: &Method,
    original: &OriginalUri,
) -> Result<String, ApiError> {
    signed_fetch::require_signer_at(
        headers,
        method.as_str().to_ascii_lowercase().as_str(),
        &SignedPath::at(&original.0, "/v1/notify-requests"),
        PayloadPolicy::V6ThenLegacy,
        state.eip1654.as_deref(),
    )
    .await
    .map(|s| s.into_string().to_ascii_lowercase())
    .map_err(signed_fetch_error)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CreateNotifyRequest {
    pub contract_address: String,
    pub item_id: String,
    pub chain_id: i64,
    pub email: String,
}

/// ajv's `format: "email"` (the fast check): one `@`, no whitespace or
/// control characters, a local part and a dotted domain, at most 254 chars.
pub fn is_email(s: &str) -> bool {
    if s.len() > 254 || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some((local, domain)) = s.rsplit_once('@') else {
        return false;
    };
    if local.is_empty() || local.len() > 64 || domain.is_empty() || !domain.contains('.') {
        return false;
    }
    let label_ok = |l: &str| {
        !l.is_empty()
            && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    domain.split('.').all(label_ok)
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
}

/// Pending notify requests one wallet may hold.
pub const MAX_PENDING_PER_WALLET: i64 = 50;
/// Pending notify requests one email address may receive, across wallets.
pub const MAX_PENDING_PER_EMAIL: i64 = 20;

pub fn validate_create(req: &CreateNotifyRequest) -> Result<(), String> {
    if !crate::market::is_valid_eth_address(&req.contract_address) {
        return Err("contractAddress must be a 0x-prefixed 40-hex-char address".into());
    }
    if req.item_id.is_empty() || req.item_id.len() > 78 {
        return Err("itemId must be 1..78 characters".into());
    }
    if req.chain_id < 1 {
        return Err("chainId must be an integer >= 1".into());
    }
    if !is_email(&req.email) {
        return Err("email must be a valid email address".into());
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct ItemQuery {
    #[serde(rename = "contractAddress")]
    contract_address: Option<String>,
    #[serde(rename = "itemId")]
    item_id: Option<String>,
}

fn ajv_error(
    instance_path: &str,
    schema_path: &str,
    keyword: &str,
    params: Value,
    message: &str,
) -> Value {
    json!({
        "instancePath": instance_path,
        "schemaPath": schema_path,
        "keyword": keyword,
        "params": params,
        "message": message,
    })
}

fn parse_create_notify_request(body: &[u8]) -> Result<(CreateNotifyRequest, i32), ApiError> {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return Err(ApiError::InvalidBody(Vec::new()));
    };
    let Some(object) = value.as_object() else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "",
            "#/type",
            "type",
            json!({ "type": "object" }),
            "must be object",
        )]));
    };
    for required in ["contractAddress", "itemId", "chainId", "email"] {
        if !object.contains_key(required) {
            return Err(ApiError::InvalidBody(vec![ajv_error(
                "",
                "#/required",
                "required",
                json!({ "missingProperty": required }),
                &format!("must have required property '{required}'"),
            )]));
        }
    }
    if let Some(extra) = object.keys().find(|k| {
        !matches!(
            k.as_str(),
            "contractAddress" | "itemId" | "chainId" | "email"
        )
    }) {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "",
            "#/additionalProperties",
            "additionalProperties",
            json!({ "additionalProperty": extra }),
            "must NOT have additional properties",
        )]));
    }
    let Some(contract_address) = object.get("contractAddress").and_then(Value::as_str) else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/contractAddress",
            "#/properties/contractAddress/type",
            "type",
            json!({ "type": "string" }),
            "must be string",
        )]));
    };
    if !crate::market::is_valid_eth_address(contract_address) {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/contractAddress",
            "#/properties/contractAddress/pattern",
            "pattern",
            json!({ "pattern": "^0x[0-9a-fA-F]{40}$" }),
            "must match pattern \"^0x[0-9a-fA-F]{40}$\"",
        )]));
    }
    let Some(item_id) = object.get("itemId").and_then(Value::as_str) else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/itemId",
            "#/properties/itemId/type",
            "type",
            json!({ "type": "string" }),
            "must be string",
        )]));
    };
    if item_id.is_empty() {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/itemId",
            "#/properties/itemId/minLength",
            "minLength",
            json!({ "limit": 1 }),
            "must NOT have fewer than 1 characters",
        )]));
    }
    if item_id.len() > 78 {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/itemId",
            "#/properties/itemId/maxLength",
            "maxLength",
            json!({ "limit": 78 }),
            "must NOT have more than 78 characters",
        )]));
    }
    let Some(chain_id_raw) = object.get("chainId").and_then(Value::as_i64) else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/chainId",
            "#/properties/chainId/type",
            "type",
            json!({ "type": "integer" }),
            "must be integer",
        )]));
    };
    if chain_id_raw < 1 {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/chainId",
            "#/properties/chainId/minimum",
            "minimum",
            json!({ "comparison": ">=", "limit": 1 }),
            "must be >= 1",
        )]));
    }
    let Ok(chain_id) = i32::try_from(chain_id_raw) else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/chainId",
            "#/properties/chainId/maximum",
            "maximum",
            json!({ "comparison": "<=", "limit": i32::MAX }),
            &format!("must be <= {}", i32::MAX),
        )]));
    };
    let Some(email) = object.get("email").and_then(Value::as_str) else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/email",
            "#/properties/email/type",
            "type",
            json!({ "type": "string" }),
            "must be string",
        )]));
    };
    if !is_email(email) {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/email",
            "#/properties/email/format",
            "format",
            json!({ "format": "email" }),
            "must match format \"email\"",
        )]));
    }
    Ok((
        CreateNotifyRequest {
            contract_address: contract_address.to_string(),
            item_id: item_id.to_string(),
            chain_id: chain_id_raw,
            email: email.to_string(),
        },
        chain_id,
    ))
}

fn parse_notify_on_sale_request(body: &[u8]) -> Result<(String, String), ApiError> {
    let Ok(value) = serde_json::from_slice::<Value>(body) else {
        return Err(ApiError::InvalidBody(Vec::new()));
    };
    let Some(object) = value.as_object() else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "",
            "#/type",
            "type",
            json!({ "type": "object" }),
            "must be object",
        )]));
    };
    for required in ["contractAddress", "itemId"] {
        if !object.contains_key(required) {
            return Err(ApiError::InvalidBody(vec![ajv_error(
                "",
                "#/required",
                "required",
                json!({ "missingProperty": required }),
                &format!("must have required property '{required}'"),
            )]));
        }
    }
    if let Some(extra) = object
        .keys()
        .find(|k| !matches!(k.as_str(), "contractAddress" | "itemId"))
    {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "",
            "#/additionalProperties",
            "additionalProperties",
            json!({ "additionalProperty": extra }),
            "must NOT have additional properties",
        )]));
    }
    let Some(contract_address) = object.get("contractAddress").and_then(Value::as_str) else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/contractAddress",
            "#/properties/contractAddress/type",
            "type",
            json!({ "type": "string" }),
            "must be string",
        )]));
    };
    if !crate::market::is_valid_eth_address(contract_address) {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/contractAddress",
            "#/properties/contractAddress/pattern",
            "pattern",
            json!({ "pattern": "^0x[0-9a-fA-F]{40}$" }),
            "must match pattern \"^0x[0-9a-fA-F]{40}$\"",
        )]));
    }
    let Some(item_id) = object.get("itemId").and_then(Value::as_str) else {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/itemId",
            "#/properties/itemId/type",
            "type",
            json!({ "type": "string" }),
            "must be string",
        )]));
    };
    if item_id.len() > 78 {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/itemId",
            "#/properties/itemId/maxLength",
            "maxLength",
            json!({ "limit": 78 }),
            "must NOT have more than 78 characters",
        )]));
    }
    if item_id.is_empty() || !item_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::InvalidBody(vec![ajv_error(
            "/itemId",
            "#/properties/itemId/pattern",
            "pattern",
            json!({ "pattern": "^[0-9]+$" }),
            "must match pattern \"^[0-9]+$\"",
        )]));
    }
    Ok((contract_address.to_ascii_lowercase(), item_id.to_string()))
}

async fn status(Extract(state): Extract<SharedState>) -> Json<Value> {
    Json(json!({
        "version": state.settings.version,
        "commitHash": state.settings.commit_hash,
        "currentTime": chrono::Utc::now().timestamp_millis(),
    }))
}

async fn notify_on_sale(
    Extract(state): Extract<SharedState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let (contract_address, item_id) = parse_notify_on_sale_request(&body)?;
    if !crate::auth::admin_bearer::matches(state.settings.notify_trigger_token.as_deref(), &headers)
    {
        return Ok((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response());
    }
    let notified = match delivery::item_on_sale(
        state.store.pool(),
        &OnSaleItem {
            contract_address,
            item_id,
            item_name: None,
        },
        "http",
    )
    .await
    {
        Ok(notified) => notified,
        Err(e) => {
            tracing::error!(error = %e, "item-on-sale trigger failed");
            return Ok((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Failed to process item-on-sale trigger" })),
            )
                .into_response());
        }
    };
    Ok((StatusCode::OK, Json(json!({ "notified": notified }))).into_response())
}

/// `POST /v1/notify-requests`: upsert the signer's row for the item, status
/// pending (a re-subscribe queues again). The email is PII: never logged.
async fn create(
    Extract(state): Extract<SharedState>,
    OriginalUri(original): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, ApiError> {
    let address = require_signer(&state, &headers, &Method::POST, &OriginalUri(original)).await?;
    let (req, chain_id) = parse_create_notify_request(&body)?;
    let contract = req.contract_address.to_ascii_lowercase();
    let stored = state
        .store
        .upsert_capped(
            &address,
            &req.email,
            &contract,
            &req.item_id,
            chain_id,
            MAX_PENDING_PER_WALLET,
            MAX_PENDING_PER_EMAIL,
        )
        .await?;
    if !stored {
        return Err(ApiError::Status(
            StatusCode::TOO_MANY_REQUESTS,
            "too many pending notify requests for this wallet or email".into(),
        ));
    }
    tracing::info!(address = %address, contract = %contract, item_id = %req.item_id, "notify request upserted");
    Ok((StatusCode::CREATED, Json(json!({ "ok": true }))).into_response())
}

/// `GET /v1/notify-requests?contractAddress=&itemId=`: `{ subscribed, email? }`
/// for the signer and the item; `subscribed` only while the row is pending.
async fn read(
    Extract(state): Extract<SharedState>,
    OriginalUri(original): OriginalUri,
    headers: HeaderMap,
    Query(q): Query<ItemQuery>,
) -> Result<Response, ApiError> {
    let address = require_signer(&state, &headers, &Method::GET, &OriginalUri(original)).await?;
    let (Some(contract), Some(item_id)) = (
        q.contract_address.as_deref().filter(|s| !s.is_empty()),
        q.item_id.as_deref().filter(|s| !s.is_empty()),
    ) else {
        return Err(ApiError::bad_request(
            "contractAddress and itemId are required query params",
        ));
    };
    if !crate::market::is_valid_eth_address(contract) {
        return Err(ApiError::bad_request(
            "contractAddress must be a 0x-prefixed 40-hex-char address",
        ));
    }
    let row = state
        .store
        .get(&address, &contract.to_ascii_lowercase(), item_id)
        .await?;
    let body = match row {
        Some(r) if r.status == NotifyStatus::Pending => {
            json!({ "subscribed": true, "email": r.email })
        }
        _ => json!({ "subscribed": false }),
    };
    Ok(Json(body).into_response())
}

/// `DELETE /v1/notify-requests[?contractAddress=&itemId=]`: opt out of one
/// item (both given) or every item (neither); exactly one is ambiguous.
/// Idempotent: `{ unsubscribed: <count> }`, 0 when nothing matched.
async fn unsubscribe(
    Extract(state): Extract<SharedState>,
    OriginalUri(original): OriginalUri,
    headers: HeaderMap,
    Query(q): Query<ItemQuery>,
) -> Result<Response, ApiError> {
    let address = require_signer(&state, &headers, &Method::DELETE, &OriginalUri(original)).await?;
    let contract = q
        .contract_address
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let item_id = q.item_id.as_deref().filter(|s| !s.is_empty());
    if contract.is_some() != item_id.is_some() {
        return Err(ApiError::bad_request(
            "Provide both contractAddress and itemId, or neither to unsubscribe from all items",
        ));
    }
    if let Some(c) = &contract
        && !crate::market::is_valid_eth_address(c)
    {
        return Err(ApiError::bad_request(
            "contractAddress must be a 0x-prefixed 40-hex-char address",
        ));
    }
    let scope = contract.as_deref().zip(item_id);
    let unsubscribed = state.store.unsubscribe(&address, scope).await?;
    tracing::info!(address = %address, scope = %scope.map(|(c, i)| format!("{c}:{i}")).unwrap_or_else(|| "all".into()), unsubscribed, "notify requests unsubscribed");
    Ok(Json(json!({ "unsubscribed": unsubscribed })).into_response())
}
