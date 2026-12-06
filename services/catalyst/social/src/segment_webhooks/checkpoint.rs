//! Independent onboarding writes require a fresh wallet signed-fetch request.
//! Its signed metadata binds the exact body with `bodySha256`. Segment's
//! delivery HMAC and a login chain in the body never authorize progress.
//! The verified signer selects the auth server's wallet-to-email binding;
//! client-supplied users, wallets, emails and metadata are ignored.

use crate::shared::signed_fetch::{
    AUTH_METADATA_HEADER, ORIGINAL_PATH_HEADER, PayloadPolicy, SignedPath, require_signer_at,
};
use axum::body::Bytes;
use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::explorer::checkpoint;
use super::{SharedState, refused, reply, text};
use crate::explore::api::onboarding::CheckpointError;

pub(super) async fn forward(
    State(state): State<SharedState>,
    original: OriginalUri,
    mut headers: HeaderMap,
    body: Bytes,
) -> Response {
    // Only the external path and the route's own spelling are accepted aliases.
    const ROUTE: &str = "/forward-onboarding-checkpoint";
    if headers.get(ORIGINAL_PATH_HEADER).is_some_and(|value| {
        value
            .to_str()
            .map_or(true, |path| path.split('?').next() != Some(ROUTE))
    }) {
        headers.remove(ORIGINAL_PATH_HEADER);
    }
    let wallet = match require_signer_at(
        &headers,
        "post",
        &SignedPath::at(&original.0, ROUTE),
        PayloadPolicy::V6Only,
        None,
    )
    .await
    {
        Ok(signer) => signer.as_str().to_string(),
        Err(_) => return refused(StatusCode::UNAUTHORIZED, "Invalid signature"),
    };
    let metadata = headers
        .get(AUTH_METADATA_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| serde_json::from_str::<Value>(value).ok());
    let signed_hash = metadata
        .as_ref()
        .and_then(|value| value.get("bodySha256"))
        .and_then(Value::as_str);
    if !signed_hash
        .is_some_and(|hash| hash.eq_ignore_ascii_case(&hex::encode(Sha256::digest(&body))))
    {
        return refused(StatusCode::UNAUTHORIZED, "Signed bodySha256 required");
    }
    let event = serde_json::from_slice::<Value>(&body).ok();
    if event
        .as_ref()
        .and_then(|event| {
            super::explorer::anonymous_id(event)
                .or_else(|| super::identity(event, "anonymousId").map(str::to_string))
        })
        .is_some_and(|id| state.settings.denied_anonymous_ids.contains(&id))
    {
        return refused(StatusCode::FORBIDDEN, "Anonymous identifier denied");
    }
    let properties = event.as_ref().and_then(|body| body.get("properties"));
    let checkpoint_id = js_number(properties.and_then(|properties| properties.get("checkpointId")));
    if checkpoint_id.is_nan() || !(1.0..=7.0).contains(&checkpoint_id) {
        tracing::warn!(
            checkpoint_id,
            "Invalid or missing checkpointId in event properties"
        );
        return refused(StatusCode::BAD_REQUEST, "Invalid checkpointId");
    }
    let Some(id) = (1..=7_i32).find(|id| f64::from(*id) == checkpoint_id) else {
        return refused(StatusCode::BAD_REQUEST, "Invalid checkpointId");
    };
    let Some(action) = properties
        .and_then(|properties| text(properties, "action"))
        .filter(|action| matches!(*action, "reached" | "completed"))
    else {
        return refused(StatusCode::BAD_REQUEST, "Invalid action");
    };
    match state
        .onboarding
        .record_checkpoint(checkpoint(&wallet, i64::from(id), action))
        .await
    {
        Ok(()) => reply(StatusCode::OK, json!({ "ok": true })),
        Err(CheckpointError::Invalid(error)) => refused(StatusCode::BAD_REQUEST, &error),
        Err(error @ CheckpointError::Store(_)) => {
            tracing::error!(%error, "Segment checkpoint: store failed");
            refused(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
        }
    }
}

/// JavaScript's `Number(value)` for a JSON value (`undefined` and objects are `NaN`).
fn js_number(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Object(_)) => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => catalyst_shared::js::number_from_str(s),
        Some(Value::Array(items)) => match items.as_slice() {
            [] => 0.0,
            [one] => js_number(Some(one)),
            _ => f64::NAN,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::js_number;
    use serde_json::json;

    #[test]
    fn number_semantics_match_javascript_for_the_checkpoint_id() {
        assert!(js_number(None).is_nan());
        assert_eq!(js_number(Some(&json!(null))), 0.0);
        assert_eq!(js_number(Some(&json!(3))), 3.0);
        assert_eq!(js_number(Some(&json!("3"))), 3.0);
        assert_eq!(js_number(Some(&json!(" 7 "))), 7.0);
        assert_eq!(js_number(Some(&json!(""))), 0.0);
        assert!(js_number(Some(&json!("three"))).is_nan());
        assert!(js_number(Some(&json!({}))).is_nan());
        assert_eq!(js_number(Some(&json!(true))), 1.0);
        assert_eq!(js_number(Some(&json!("0x5"))), 5.0);
        assert!(js_number(Some(&json!("inf"))).is_nan());
        assert!(js_number(Some(&json!("infinity"))).is_nan());
        assert_eq!(js_number(Some(&json!("\u{3000}4\u{FEFF}"))), 4.0);
    }
}
