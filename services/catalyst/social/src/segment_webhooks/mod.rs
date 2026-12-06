//! Client event ingestion and independent onboarding progress.
//!
//! `/forward` and `/forward-web` accept Segment HMAC deliveries into
//! `social.client_events`; its retained login rows support advisory account
//! clusters. Client IPs and installation identifiers are untrusted evidence,
//! never sufficient to impose financial flags. The existing `/forward` CP7
//! path remains keyed on the verified login-chain owner.
//!
//! `/forward-onboarding-checkpoint` instead requires a fresh wallet
//! signed-fetch signature over the path and metadata, with `bodySha256`
//! committing to the exact body. Neither Segment's delivery signature nor a
//! copied login chain authorizes it. Direct wallet callers need no Segment
//! signing secret. The verified wallet resolves through the auth server's
//! stored email binding; user, wallet, email and metadata fields in the body
//! never select the user. Invalid proof is 401, invalid checkpoint/action
//! 400, and failed storage 500 for retry. Social's writes switch gates all
//! routes. A valid repeated checkpoint is idempotent.
//!
//! `SEGMENT_DENIED_ANONYMOUS_IDS` refuses listed resolved identifiers before
//! event or progress persistence. Explorer uses the launcher id, falling
//! back to a Bevy installation UUID; web uses `anonymousId`. A denied web
//! identify returns `validationPassed: 0`, while explorer/checkpoint writes
//! return 403. Identifiers are case-sensitive and clients can change them.
//! `GET /admin/clusters` requires `CATALYRST_SEGMENT_ADMIN_TOKEN` (an
//! operator secret of at least 32 bytes, never argv) and lists bounded,
//! advisory groups from retained login rows; an unset token refuses access.
//! See the account-clusters ADR and DATABASE.md for workload and trust rules.

mod checkpoint;
pub mod clusters;
mod explorer;
pub mod store;
#[cfg(test)]
mod tests;
mod web;

use std::sync::Arc;
use std::time::Duration;

use crate::shared::routing::{get, post};
use axum::Router;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::explore::api::onboarding::OnboardingState;
use crate::jobs::{Jobs, PeriodicCfg};

/// The settings `serve` resolves from `Config` (`SocialConfig`).
#[derive(Clone, Debug, Default)]
pub struct Settings {
    /// `SEGMENT_SIGNING_KEY`; unset, Segment delivery routes answer 503.
    pub signing_key: Option<String>,
    /// `FORCE_EXPLORER_CONTEXT_VALIDATION`: a soft context check refuses the event.
    pub force_context_validation: bool,
    /// `SEGMENT_EXPECTED_REALM` and `SEGMENT_EXPECTED_REALM_URL`: the realm
    /// check of the notifier's production environment; unset, skipped.
    pub expected_realm: Option<String>,
    pub expected_realm_url: Option<String>,
    /// `SEGMENT_WEB_PROJECT_ID`: the project whose identify events are stored.
    pub web_project_id: String,
    /// `CLIENT_EVENTS_RETENTION_DAYS`.
    pub retention: Duration,
    /// `CATALYRST_SEGMENT_ADMIN_TOKEN`, the bearer of `GET /admin/clusters`;
    /// unset, the route refuses every request.
    pub admin_token: Option<String>,
    /// Validated operator deny set; exact, case-sensitive anonymous identifiers.
    pub denied_anonymous_ids: std::collections::BTreeSet<String>,
}

pub struct State {
    pub pool: PgPool,
    pub settings: Settings,
    /// The explore onboarding checkpoints a forwarded event records into.
    pub onboarding: Arc<OnboardingState>,
}

pub type SharedState = Arc<State>;

impl State {
    pub fn new(pool: PgPool, settings: Settings, onboarding: Arc<OnboardingState>) -> Self {
        Self {
            pool,
            settings,
            onboarding,
        }
    }

    /// The hourly purge of rows older than the retention: at most a million
    /// rows a pass, so the table keeps up with some 280 inserts a second.
    pub fn spawn_jobs(self: &Arc<Self>, jobs: &Jobs) {
        let state = self.clone();
        jobs.spawn_periodic_leased(
            "client-events-purge",
            PeriodicCfg::every(Duration::from_secs(3600))
                .with_jitter(Duration::from_secs(60))
                .with_error_backoff(Duration::from_secs(3600)),
            move |ctx| {
                let state = state.clone();
                async move {
                    let retention = chrono::Duration::from_std(state.settings.retention)?;
                    let deleted = store::purge(&state.pool, chrono::Utc::now() - retention).await?;
                    if deleted > 0 {
                        tracing::info!(deleted, "client events purge pass");
                        ctx.progress(format!("deleted {deleted}"));
                    }
                    Ok(())
                }
            },
        );
    }
}

/// The routes, unprefixed: nest under `/events-notifier`. Segment events are
/// small; bodies are capped at 256 KiB.
pub fn router(state: SharedState) -> Router {
    Router::new()
        .route("/forward", post(explorer::forward))
        .route("/forward-web", post(web::forward))
        .route("/forward-onboarding-checkpoint", post(checkpoint::forward))
        .route("/admin/clusters", get(clusters::inspect))
        .layer(axum::extract::DefaultBodyLimit::max(256 * 1024))
        .with_state(state)
}

/// The notifier's envelope: `{ok: false, error}` under `status`.
fn refused(status: StatusCode, error: &str) -> Response {
    reply(status, json!({ "ok": false, "error": error }))
}

fn reply(status: StatusCode, body: Value) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

/// The signature check every route runs first: 503 without a key, 401 when
/// `x-signature` is missing or is not the body's HMAC.
fn gate(state: &State, headers: &HeaderMap, body: &[u8]) -> Result<(), Response> {
    let Some(key) = state.settings.signing_key.as_deref() else {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::RETRY_AFTER, "3600"),
            ],
            json!({
                "ok": false,
                "error": "Service Unavailable",
                "message": "SEGMENT_SIGNING_KEY is not set: this node is not a Segment destination",
            })
            .to_string(),
        )
            .into_response());
    };
    let signature = headers.get("x-signature").and_then(|v| v.to_str().ok());
    if !crate::shared::segment_signature::verify(key.as_bytes(), body, signature) {
        tracing::warn!(
            signature = signature.unwrap_or("empty-signature"),
            "Segment webhook: invalid signature"
        );
        return Err(refused(StatusCode::UNAUTHORIZED, "Invalid signature"));
    }
    Ok(())
}

/// `new Date(value).getTime()` for the RFC 3339 strings Segment sends.
fn parse_time(value: Option<&Value>) -> Option<chrono::DateTime<chrono::Utc>> {
    let text = value?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|t| t.with_timezone(&chrono::Utc))
}

/// An object of the pairs whose value is present: what `JSON.stringify`
/// keeps of an object literal with `undefined` members.
fn object(pairs: &[(&str, Option<&Value>)]) -> Value {
    Value::Object(
        pairs
            .iter()
            .filter_map(|(key, value)| value.map(|v| (key.to_string(), v.clone())))
            .collect(),
    )
}

/// A non-empty string member of `value`.
fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// The bound on the identity columns a client string reaches (`key`, the
/// session, anonymous and realm ids, the IP): the row's key and the notify
/// payload, which Postgres caps at 8000 bytes once escaped (a quote or a
/// backslash doubles, a control character is six bytes, so [`identity`]
/// refuses those), so a longer optional value is absent and a longer
/// `messageId` refuses the event.
pub(crate) const MAX_IDENTITY_BYTES: usize = 512;

/// [`text`] within [`MAX_IDENTITY_BYTES`] and free of control characters.
fn identity<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    text(value, key).filter(|s| s.len() <= MAX_IDENTITY_BYTES && !s.chars().any(char::is_control))
}
