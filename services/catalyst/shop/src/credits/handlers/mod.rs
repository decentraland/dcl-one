//! The route handlers, one file per old handler module. Every user route
//! binds the wallet through signed fetch (`x-identity-*` headers over
//! `method:path:timestamp:metadata`, the shared verifier's 5 minute window,
//! 6.x then the legacy payload as the old crypto crate accepted): the
//! signature is checked over the request's own path (`/credits/users` under
//! the gateway prefix) and the proxy's `x-original-path` when it ends with the
//! route (`/users` on a prefix-stripping host), as every other surface does. No handler
//! reads `x-identity-metadata`: every address comes from the recovered
//! signature alone. Any auth-chain refusal answers the ADR-44 400.

pub mod admin;
pub mod authorize;
pub mod charge;
pub mod history;
pub mod iap;
pub mod orders;
pub mod packs;
pub mod prices;
pub mod publication;
pub mod reports;
pub mod scene_rewards;
pub mod stripe;
pub mod studio_operators;
pub mod studios;
pub mod users;

use axum::extract::OriginalUri;
use axum::http::HeaderMap;

use super::SharedState;
use super::errors::ApiError;
use crate::shared::signed_fetch::{PayloadPolicy, SignedPath, Signer, require_signer_at};

pub async fn signer_from(
    state: &SharedState,
    headers: &HeaderMap,
    method: &str,
    route_path: &str,
    original: &OriginalUri,
) -> Result<Signer, ApiError> {
    require_signer_at(
        headers,
        method,
        &SignedPath::at(&original.0, route_path),
        PayloadPolicy::V6ThenLegacy,
        state.eip1654.as_deref(),
    )
    .await
    .map_err(Into::into)
}

/// Refuses a route that starts or reopens a card payment while `dapps-shop-credits-card` is off
/// (`market::features::CREDITS_CARD`). The intent and checkout routes call it right after the signature, before the
/// provider or the pack is read, so a paused node answers them the same 403 whatever else they lack. Resume calls it
/// only on the branch that hands out a payable URL: paused, it still answers what the order is (404 unknown, 409 paid
/// or ended, 502 or 503 from the provider) and 403 only for a session still payable.
pub(crate) fn require_card(state: &SharedState) -> Result<(), ApiError> {
    match state.card_purchases() {
        crate::market::features::CardAccess::Open => Ok(()),
        crate::market::features::CardAccess::Paused => Err(ApiError::CardPurchasesPaused),
    }
}

/// Runs the reservation of a card purchase and its call to Stripe in a task of its own and waits for it: a client that
/// goes away meanwhile cannot leave the reservation without the id of its payment.
pub(crate) async fn finish_in_task<T: Send + 'static>(
    work: impl Future<Output = Result<T, ApiError>> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::spawn(work).await.unwrap_or_else(|e| {
        Err(ApiError::Internal(format!(
            "a card purchase did not finish: {e}"
        )))
    })
}

pub(crate) fn random_32_hex() -> Result<String, ApiError> {
    encode_random(super::batch::getrandom_32())
}

fn encode_random(entropy: Option<[u8; 32]>) -> Result<String, ApiError> {
    entropy
        .map(hex::encode)
        .ok_or_else(|| ApiError::service_unavailable("randomness unavailable"))
}

#[test]
fn checkout_order_entropy_is_required_and_encoded_without_loss() {
    assert!(encode_random(None).is_err());
    assert_eq!(encode_random(Some([0xab; 32])).unwrap(), "ab".repeat(32));
    let id = random_32_hex().unwrap();
    assert_eq!(id.len(), 64);
    assert!(
        id.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    );
    assert_ne!(id, random_32_hex().unwrap());
}
