//! Treasury exposes the relayer's MANA payment configuration, token nonce,
//! balance and receipt verification at the root and under `/transactions-api`.
//! The chain reader and signers belong to [`crate::evm`].
//!
//! Not here yet: shop-server's treasury deposits, settlements, withdrawals,
//! the refill and swap jobs and the drift checks
//! (`src/treasury::{refill,swap,reconcile,notifications}`), and the card
//! receivable versus USDC received distinction they keep.

pub mod payments;

use crate::shared::routing::{get, post};
use axum::Router;

use crate::evm::SharedState;
use crate::shared::writes::DataWrites;

/// The payments routes behind the write gate; `POST /v1/payments/verify`
/// reads a receipt and stays open while writes are disabled
/// (`DataWrites::OPEN_WHILE_DISABLED`). `main.rs` merges the router at the
/// root and under `/transactions-api`.
pub fn router(state: SharedState) -> Router {
    let enabled = state.settings.data_writes_enabled;
    let api = Router::new()
        .route("/v1/payments/config", get(payments::config))
        .route("/v1/payments/nonce/{address}", get(payments::nonce))
        .route("/v1/payments/balance/{address}", get(payments::balance))
        .route("/v1/payments/verify", post(payments::verify))
        .with_state(state);
    DataWrites::guard(api, enabled)
}
