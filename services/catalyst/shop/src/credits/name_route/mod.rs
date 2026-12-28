// from: credits-server@ca28818:src/controllers/handlers/get-credits-name-route.ts, src/logic/cross-chain-routes/across-component.ts
//! NAME registration paid with credits. The buyer gets one credit for the NAME
//! (`POST /credits/credits/authorize` with a `name` line, `batch.rs`), then asks
//! for the route (`GET /v1/names/credit-route`, legacy
//! `/credits/credits-name-route`), which is issued only while that
//! authorization is live: the node asks Across to swap the NAME price in MANA
//! on Polygon into USDC, delivered to Across's handler on Ethereum, checks the
//! answer against the allowed contracts' ABI ([`route`]) and co-signs it as the
//! custom external call the CreditsManager runs through dcl-one's own
//! `RegisterNameCrossChainExecutor`. The buyer sends both in one `useCredits`.
//!
//! - **What is signed.** `externalCall = { target: our executor, selector:
//!   execute, data: (periphery, swapTx.data, fee buffer), expiresAt, salt }`,
//!   with `salt = keccak256(abi.encode("dcl-one:name-route:v1", name,
//!   beneficiary))[0:16] ‖ 16 random bytes`: the NAME and its beneficiary are
//!   readable in a field the signature covers, and the random half keeps each
//!   call single-use on chain. The beneficiary is always the signer, never a
//!   contract wallet (an EIP-1654 signature, or code at the address on
//!   Polygon), which may not control its address on Ethereum; the call expires
//!   with Across's quote, at most [`ROUTE_TTL_SECS`] away.
//! - **Why it reaches no resale.** The manager runs a custom call only with a
//!   co-signature of `EXTERNAL_CALL_SIGNER_ROLE`, and this node co-signs only
//!   routes whose every Ethereum call is pinned: approve the controller,
//!   `register(name, signer)`, return what is left. The executor is dcl-one's
//!   own deploy, never one of the shared upstream executors, which the issuance
//!   gate still refuses to see allowed on the manager.
//! - **The credit leaves with its route.** The NAME's credit is reserved with
//!   its signature withheld (`credits.authorizations.signature_withheld`):
//!   `/credits/authorize` answers it unsigned. Its signature is made here, and
//!   only in the answer that carries a stored route: the route row is written,
//!   and the flag cleared, in one transaction holding the authorization's row
//!   lock. A cancel takes the same lock, so it releases a credit whose
//!   signature never left (its balance spendable at once) and retires one
//!   whose signature did.
//! - **One authorization, one route, one relay.** A route is issued only for
//!   the signer's live, authorized NAME line for that NAME on this chain and
//!   manager (the credit the request names, else the one that expires last),
//!   and stored by the manager's own hash of the call with that
//!   authorization's id (`credits.name_routes`). While that route is live and
//!   unrelayed, the same request is answered with it again, the same call
//!   re-signed, never a new quote; with less than [`MIN_ROUTE_LIFE_SECS`] left
//!   it answers 409 `ROUTE_PENDING` until it expires, so an authorization never
//!   has two live routes. The relay ([`guard_relayed`])
//!   accepts a `useCredits` to the executor only for a stored, unexpired,
//!   unrelayed route of its sender, spending that same authorization's credit,
//!   both under one SQL condition. A route is marked relayed before the
//!   transaction is simulated, so a send that fails takes a new route. The
//!   chain does not bind a route to one credit: a wallet that sends
//!   `useCredits` itself may spend its route with another credit of its own,
//!   and settlement flags such a spend rather than settling it as that
//!   credit's item.
//! - **What it can cost.** A route is checked against the allow-listed
//!   contracts' ABI and the node's own MANA rate. A wrong quote can cost at
//!   most the fee buffer when the NAME registers. When it doesn't (the NAME
//!   was registered meanwhile), the credit is spent, the recovery address
//!   receives the deposit, and up to the rate tolerance plus the fee buffer is
//!   not recovered; support re-issues the credit by hand. A deposit Across
//!   does not fill is refunded in USDC to the executor, whose admin withdraws
//!   it with `withdrawERC20`.
//!
//! A node issues routes only with all of these, beside what a purchase with
//! credits needs; without any, the route answers 503 naming it and a NAME line
//! is refused at authorization:
//!
//! | Requirement | Where |
//! | --- | --- |
//! | The credits chain is Polygon | `CREDITS_MANAGER_CONTRACT` and the CreditUsed index on chain 137 |
//! | The executor, paired with the manager | `RegisterNameCrossChainExecutor_DCL_ONE` beside `CreditsManager_DCL_ONE` in `evm/addresses.json` (the Shop reads the same entry) |
//! | Where leftovers and a failed registration's value go | `CREDITS_NAME_ROUTE_RECOVERY`, an Ethereum address |
//! | The quote | `CREDITS_NAME_ROUTE_ACROSS_API_URL` (the mirror posture names Across's public API) |
//! | The co-signer | `CREDITS_EXTERNAL_CALL_SIGNER_KEY_FILE`, holding `EXTERNAL_CALL_SIGNER_ROLE` on the manager |
//! | The manager allows the executor | `allowCustomExternalCall(<executor>, 0xfd165a73, true)` by the manager's admin |
//! | The executor serves the manager | its `creditsManager()` is the manager, its `executor()` the pinned periphery, unpaused, funded with MANA for the fee buffers |
//!
//! The registry entry also tells the CreditUsed index to read the executor's
//! logs, and the settlement that a NAME's credit used without one was spent
//! elsewhere (`settlement::SPENT_ELSEWHERE`). So the entry changes only while no
//! route is live:
//!
//! - **to add it,** deploy it to every process that runs the index with
//!   `CREDITS_NAME_ROUTE_RECOVERY` unset, and set that only then. A window read
//!   by a process without the entry has no `Executed` to show for a route;
//! - **to change or remove it,** unset `CREDITS_NAME_ROUTE_RECOVERY` first and
//!   wait until the index has folded past the last route's expiry.
//!
//! The gate reads the on-chain facts before anything is quoted, stored or
//! signed, and keeps the answer for a minute. `CREDITS_NAME_ROUTE_MAX_OVERHEAD_MANA`
//! (40) caps the MANA a route may take over the NAME price and
//! `CREDITS_NAME_ROUTE_RATE_TOLERANCE_BPS` (1000) how far below the NAME's value
//! at the MANA/USD rate its deposit may be.

pub mod across;
pub mod route;

#[cfg(test)]
mod fork_tests;
#[cfg(test)]
mod route_tests;
#[cfg(test)]
mod tests;

use std::str::FromStr;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use alloy_primitives::{Address, B256, U256};
use async_trait::async_trait;
use serde_json::{Value, json};

use super::batch::AuthorizedCreditOut;
use super::digest::{CreditIdentity, ExternalCallIdentity, TreasuryWallet, bytes32_hex};
use super::errors::ApiError;
use crate::http::Outbound;
use crate::policy_entry::EXECUTOR_EXECUTE_SELECTOR;
use crate::shared::limits::{RateLimitDecision, RateLimiter};
use crate::types::{ChainId, CustomEffect, EvmAddress, ExternalCall, ManaUsdRate, NameLabel};
use route::{NAME_PRICE_WEI, POLYGON_TO_ETHEREUM, Pins, Refusal, Terms};

pub const SOURCE: &str = "credits-name-route";
pub const CONFIGURE: &str = "CREDITS_NAME_ROUTE_RECOVERY";
pub const DEFAULT_MAX_OVERHEAD_MANA: u32 = 40;
/// The overhead cap's bounds: at least the fee buffer's floor
/// ([`route::MIN_FEE_BUFFER_WEI`], 2 MANA), so the buffer never exceeds the
/// cap, and at most half the NAME price, so a buffer can never fund a second
/// registration even where MANA trades lower on Ethereum.
pub const MIN_MAX_OVERHEAD_MANA: u32 = 2;
pub const MAX_MAX_OVERHEAD_MANA: u32 = 50;
pub const DEFAULT_RATE_TOLERANCE_BPS: u32 = 1_000;
/// The furthest a tolerance may go: a deposit worth half the NAME.
pub const MAX_RATE_TOLERANCE_BPS: u32 = 5_000;
/// A route lives at most this long (upstream's fallback expiry), and never
/// past Across's quote.
pub const ROUTE_TTL_SECS: u64 = 600;
/// A quote that expires sooner than this is not worth signing.
pub const MIN_ROUTE_LIFE_SECS: u64 = 60;
/// Routes one wallet may ask for a minute.
pub const ROUTES_PER_MINUTE: u32 = 10;
/// A live NAME authorization `a`: of `$sender`, on `$chain` and `$manager`,
/// still `authorized` and unexpired at `$now`, with a NAME line
/// (`primary_name_registration`, `batch.rs`) for `$name` in any case. The one
/// condition a route is issued under ([`issue`]) and relayed under
/// ([`guard_relayed`]), written once so the two cannot drift.
macro_rules! live_name_authorization {
    ($sender:literal, $chain:literal, $manager:literal, $name:literal, $now:literal) => {
        concat!(
            "a.address = ",
            $sender,
            " AND a.chain_id = ",
            $chain,
            " AND a.contract = ",
            $manager,
            " AND a.status = 'authorized' AND a.expires_at > ",
            $now,
            " AND EXISTS (SELECT 1 FROM credits.authorization_lines l \
               WHERE l.authorization_id = a.id AND l.sale_kind = 'primary_name_registration' \
                 AND lower(l.registered_name) = lower(",
            $name,
            "))"
        )
    };
}

static ROUTES: LazyLock<RateLimiter> = LazyLock::new(|| {
    RateLimiter::new(
        crate::shared::fleet_share::share(ROUTES_PER_MINUTE),
        Duration::from_secs(60),
    )
});

/// The NAME route's settings, parsed at startup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    pub recovery: Option<Address>,
    /// `None` (empty): no quote can be asked for, so NAME routes are off.
    pub across_api_url: Option<String>,
    pub integrator_id: [u8; 2],
    pub max_overhead_wei: U256,
    pub rate_tolerance_bps: u32,
}

impl Settings {
    pub fn parse(
        recovery: Option<&str>,
        across_api_url: &str,
        integrator_id: &str,
        max_overhead_mana: u32,
        rate_tolerance_bps: u32,
    ) -> anyhow::Result<Self> {
        let recovery = match recovery.map(str::trim).filter(|r| !r.is_empty()) {
            None => None,
            Some(text) => {
                let address = EvmAddress::parse(text).map_err(|_| {
                    anyhow::anyhow!("CREDITS_NAME_ROUTE_RECOVERY: {text:?} is not an address")
                })?;
                if address.address() == Address::ZERO {
                    anyhow::bail!("CREDITS_NAME_ROUTE_RECOVERY must not be the zero address");
                }
                Some(address.address())
            }
        };
        let across_api_url = Some(across_api_url.trim().trim_end_matches('/').to_string())
            .filter(|url| !url.is_empty());
        if let Some(url) = &across_api_url
            && !(url.starts_with("https://") && crate::http::is_safe_http_url(url))
        {
            anyhow::bail!("CREDITS_NAME_ROUTE_ACROSS_API_URL must be a public https URL");
        }
        let integrator_id = integrator_id
            .trim()
            .strip_prefix("0x")
            .filter(|hex| hex.len() == 4)
            .and_then(|hex| hex::decode(hex).ok())
            .and_then(|bytes| <[u8; 2]>::try_from(bytes).ok())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "CREDITS_NAME_ROUTE_ACROSS_INTEGRATOR_ID must be 0x and 4 hex digits"
                )
            })?;
        if !(MIN_MAX_OVERHEAD_MANA..=MAX_MAX_OVERHEAD_MANA).contains(&max_overhead_mana) {
            anyhow::bail!(
                "CREDITS_NAME_ROUTE_MAX_OVERHEAD_MANA must be between {MIN_MAX_OVERHEAD_MANA} and {MAX_MAX_OVERHEAD_MANA}"
            );
        }
        let max_overhead_wei =
            U256::from(max_overhead_mana) * U256::from(10u8).pow(U256::from(18u8));
        if rate_tolerance_bps > MAX_RATE_TOLERANCE_BPS {
            anyhow::bail!(
                "CREDITS_NAME_ROUTE_RATE_TOLERANCE_BPS must be at most {MAX_RATE_TOLERANCE_BPS}"
            );
        }
        Ok(Self {
            recovery,
            across_api_url,
            integrator_id,
            max_overhead_wei,
            rate_tolerance_bps,
        })
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self::parse(
            None,
            "",
            across::DEFAULT_INTEGRATOR_ID,
            DEFAULT_MAX_OVERHEAD_MANA,
            DEFAULT_RATE_TOLERANCE_BPS,
        )
        .expect("the defaults parse")
    }
}

/// The contract registry the node and the Shop share (`evm/addresses.json`).
static REGISTRY: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../evm/addresses.json")).expect("the registry parses")
});

/// The registry key of dcl-one's executor, beside `CreditsManager_DCL_ONE`.
pub const REGISTRY_EXECUTOR: &str = "RegisterNameCrossChainExecutor_DCL_ONE";
const REGISTRY_MANAGER: &str = "CreditsManager_DCL_ONE";

/// The executor tests stand in for an undeployed one.
#[cfg(test)]
pub(crate) const TEST_EXECUTOR: Address =
    alloy_primitives::address!("0x00000000000000000000000000000000000e1e1e");

fn registry_network(chain_id: u64) -> Option<&'static str> {
    match chain_id {
        137 => Some("matic"),
        80002 => Some("amoy"),
        _ => None,
    }
}

fn registry_address(network: &str, key: &str) -> Option<Address> {
    REGISTRY[network][key]
        .as_str()
        .and_then(|a| Address::from_str(a.trim()).ok())
}

/// dcl-one's NAME executor on `chain_id`, the one paired with `manager` in the
/// registry; `None` when the registry names none (not deployed) or `manager`
/// is not dcl-one's. Tests stand [`TEST_EXECUTOR`] in for an undeployed one.
pub fn registry_executor(chain_id: u64, manager: Address) -> Option<Address> {
    let network = registry_network(chain_id)?;
    if registry_address(network, REGISTRY_MANAGER) != Some(manager) {
        return None;
    }
    let executor = registry_address(network, REGISTRY_EXECUTOR);
    #[cfg(test)]
    let executor = executor.or(Some(TEST_EXECUTOR));
    executor
}

/// dcl-one's NAME executors on `chain_id`: the targets the relay decodes as a
/// NAME route ([`CustomEffect::NameRoute`]); never a shared upstream one.
pub fn registry_executors(chain_id: u64) -> Vec<Address> {
    let Some(network) = registry_network(chain_id) else {
        return Vec::new();
    };
    let executor = registry_address(network, REGISTRY_EXECUTOR);
    #[cfg(test)]
    let executor = executor.or(Some(TEST_EXECUTOR));
    executor
        .into_iter()
        .filter(|a| !crate::policy_entry::passthrough_executors(ChainId(chain_id)).contains(a))
        .collect()
}

/// Who holds a NAME: the node's names index, or a test's table.
#[async_trait]
pub trait NameHolders: Send + Sync {
    /// `Ok(true)` when anyone holds `label` (any case); `Err` when the index
    /// cannot say now.
    async fn is_held(&self, label: &str) -> Result<bool, String>;
}

/// The names index, read as an authorization reads it: a stale or
/// unpublished index cannot say.
pub struct IndexHolders(pub Arc<dyn crate::chain_index::names::NameAuthority>);

#[async_trait]
impl NameHolders for IndexHolders {
    async fn is_held(&self, label: &str) -> Result<bool, String> {
        use crate::chain_index::names::{NamesError, Purpose};
        match self.0.name_owner(label, Purpose::Authorize).await {
            Ok(answer) => Ok(answer.value.is_some()),
            // Two holders of one label: certainly not free.
            Err(NamesError::Ambiguous(_)) => Ok(true),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// NAME routes on this node, fully configured.
pub struct NameRoutes {
    pub pins: Pins,
    pub chain_id: u64,
    pub manager: Address,
    pub executor: Address,
    pub recovery: Address,
    pub tag: [u8; 8],
    pub max_overhead_wei: U256,
    pub rate_tolerance_bps: u32,
    pub(crate) credits_signer: TreasuryWallet,
    pub(crate) co_signer: TreasuryWallet,
    pub(crate) quotes: Arc<dyn across::Quotes>,
}

impl std::fmt::Debug for NameRoutes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NameRoutes")
            .field("chain_id", &self.chain_id)
            .field("manager", &self.manager)
            .field("executor", &self.executor)
            .finish_non_exhaustive()
    }
}

/// Whether this node issues NAME routes, and if not, why.
#[derive(Debug, Clone)]
pub enum Availability {
    On(Arc<NameRoutes>),
    Off(String),
}

impl NameRoutes {
    /// The routes `settings` configure, over Across through `http`.
    pub fn from_settings(settings: &super::Settings, http: Outbound) -> Availability {
        let route = &settings.name_route;
        let Some(url) = route.across_api_url.as_deref() else {
            return Availability::Off(
                "NAME routes are off: CREDITS_NAME_ROUTE_ACROSS_API_URL is empty".into(),
            );
        };
        let quotes = Arc::new(across::AcrossApi::new(
            http,
            url,
            &format!("0x{}", hex::encode(route.integrator_id)),
            across::DEFAULT_TIMEOUT,
        ));
        Self::configured(settings, quotes)
    }

    /// As [`Self::from_settings`], over `quotes`.
    pub fn configured(settings: &super::Settings, quotes: Arc<dyn across::Quotes>) -> Availability {
        if !settings.writes_enabled {
            return Availability::Off("NAME routes are off on a read-only node".into());
        }
        let route = &settings.name_route;
        let Some(recovery) = route.recovery else {
            return Availability::Off(
                "NAME routes are off: CREDITS_NAME_ROUTE_RECOVERY is unset".into(),
            );
        };
        if !settings.credits_onchain_authorize_enabled {
            return Availability::Off(
                "NAME routes are off: CREDITS_ONCHAIN_AUTHORIZE_ENABLED is false".into(),
            );
        }
        let Ok(chain_id) = u64::try_from(settings.usage.chain_id) else {
            return Availability::Off(
                "NAME routes are off: the credits chain is out of range".into(),
            );
        };
        if chain_id != POLYGON_TO_ETHEREUM.origin_chain_id {
            return Availability::Off(format!(
                "NAME routes run on Polygon only; the credits chain is {chain_id}"
            ));
        }
        let Some(manager) = settings
            .credits_manager_contract
            .as_deref()
            .and_then(|m| EvmAddress::parse(m).ok())
            .map(|m| m.address())
        else {
            return Availability::Off(
                "NAME routes are off: CREDITS_MANAGER_CONTRACT is unset".into(),
            );
        };
        if let Some(why) = super::settlement::shared_manager(manager, settings.usage.handover_block)
        {
            return Availability::Off(format!("NAME routes are off: {why}"));
        }
        let Some(executor) = registry_executor(chain_id, manager) else {
            return Availability::Off(format!(
                "NAME routes are off: no {REGISTRY_EXECUTOR} pairs with CREDITS_MANAGER_CONTRACT in the contract registry"
            ));
        };
        if crate::policy_entry::passthrough_executors(ChainId(chain_id)).contains(&executor) {
            return Availability::Off(
                "NAME routes are off: the executor is a shared upstream one".into(),
            );
        }
        let Some(credits_key) = settings.credits_signer_key.as_deref() else {
            return Availability::Off(
                "NAME routes are off: CREDITS_SIGNER_KEY_FILE is unset".into(),
            );
        };
        let Some(co_signer_key) = settings.credits_external_call_signer_key.as_deref() else {
            return Availability::Off(
                "NAME routes are off: CREDITS_EXTERNAL_CALL_SIGNER_KEY_FILE is unset".into(),
            );
        };
        let (Ok(credits_signer), Ok(co_signer)) = (
            TreasuryWallet::from_hex(credits_key),
            TreasuryWallet::from_hex(co_signer_key),
        ) else {
            return Availability::Off(
                "NAME routes are off: a credits signer key does not parse".into(),
            );
        };
        Availability::On(Arc::new(Self {
            pins: POLYGON_TO_ETHEREUM,
            chain_id,
            manager,
            executor,
            recovery,
            tag: route::integrator_tag(route.integrator_id),
            max_overhead_wei: route.max_overhead_wei,
            rate_tolerance_bps: route.rate_tolerance_bps,
            credits_signer,
            co_signer,
            quotes,
        }))
    }
}

/// `GET /v1/names/credit-route`'s query.
#[derive(Debug, Default, serde::Deserialize)]
pub struct Query {
    pub name: Option<String>,
    #[serde(rename = "chainId")]
    pub chain_id: Option<String>,
    pub provider: Option<String>,
    /// The NAME credit the buyer will spend (its id, the salt): the route is
    /// issued for that authorization only. Without it, for the signer's live
    /// NAME authorization that expires last.
    #[serde(rename = "creditId")]
    pub credit_id: Option<String>,
}

/// Why no route is answered, each as upstream answers it.
#[derive(Debug)]
pub enum RouteError {
    Api(ApiError),
    /// 404 `NAMES_DISABLED`: NAMEs are not sold with credits on that chain.
    Closed,
    /// 400: the request is wrong, or the NAME is taken.
    Invalid(String),
    /// 409 `NAME_NOT_AUTHORIZED`: the signer holds no live credit authorization
    /// for this NAME; a route is signed only for one.
    NotAuthorized,
    /// 400 `CONTRACT_WALLET`: the signer is a contract wallet, which may not
    /// control its own address on Ethereum, where the NAME is registered.
    ContractWallet,
    /// 503 `ROUTE_COST_TOO_HIGH`.
    CostTooHigh,
    /// 503 `ROUTE_UNAVAILABLE`: no route passes the checks now.
    Unavailable(String),
    /// 409 `ROUTE_PENDING`: the authorization's live route has too little life
    /// left to answer again, and another would be a second live route.
    Pending,
    /// 429.
    RateLimited,
}

impl From<ApiError> for RouteError {
    fn from(e: ApiError) -> Self {
        Self::Api(e)
    }
}

impl axum::response::IntoResponse for RouteError {
    fn into_response(self) -> axum::response::Response {
        use axum::http::{StatusCode, header};
        let coded = |status: StatusCode, error: &str, code: &str| {
            (
                status,
                axum::Json(json!({ "ok": false, "error": error, "message": error, "code": code })),
            )
                .into_response()
        };
        match self {
            Self::Api(e) => e.into_response(),
            Self::Closed => coded(StatusCode::NOT_FOUND, "Name registration is not enabled", "NAMES_DISABLED"),
            Self::Invalid(message) => {
                (StatusCode::BAD_REQUEST, axum::Json(json!({ "ok": false, "error": message, "message": message })))
                    .into_response()
            }
            Self::NotAuthorized => coded(
                StatusCode::CONFLICT,
                "Authorize this NAME with your Credits first, then ask for its route.",
                "NAME_NOT_AUTHORIZED",
            ),
            Self::ContractWallet => coded(
                StatusCode::BAD_REQUEST,
                "This NAME would be registered to your address on Ethereum, which a contract wallet may not control. Use a wallet that signs for itself.",
                "CONTRACT_WALLET",
            ),
            Self::CostTooHigh => coded(
                StatusCode::SERVICE_UNAVAILABLE,
                "Name registration is temporarily unavailable due to high network costs. Please try again later.",
                "ROUTE_COST_TOO_HIGH",
            ),
            Self::Unavailable(_) => coded(
                StatusCode::SERVICE_UNAVAILABLE,
                "Route not available at the moment. Please try again later.",
                "ROUTE_UNAVAILABLE",
            ),
            Self::Pending => coded(
                StatusCode::CONFLICT,
                "This NAME's route is about to expire. Please try again in a minute.",
                "ROUTE_PENDING",
            ),
            Self::RateLimited => (
                StatusCode::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, "6")],
                axum::Json(json!({ "error": "Too many requests. Slow down and try again shortly.", "retryAfterSeconds": 6 })),
            )
                .into_response(),
        }
    }
}

/// The route for `query`, signed for `signer` (lowercased address) at `now_s`.
/// `contract_wallet`: the signed fetch was validated as a contract wallet's
/// (an EIP-1654 link).
pub async fn issue(
    state: &super::State,
    signer: &str,
    contract_wallet: bool,
    query: &Query,
    now_s: u64,
) -> Result<Value, RouteError> {
    let provider = query.provider.as_deref().map(str::trim).unwrap_or("across");
    if !provider.eq_ignore_ascii_case("across") {
        return Err(RouteError::Invalid(format!(
            "Invalid provider: {provider}. Must be 'across'."
        )));
    }
    let (Some(name), Some(chain)) = (query.name.as_deref(), query.chain_id.as_deref()) else {
        return Err(RouteError::Invalid(
            "Missing required parameters: name, chainId".into(),
        ));
    };
    let chain_id: u64 = chain
        .trim()
        .parse()
        .map_err(|_| RouteError::Invalid(format!("Invalid chainId: {chain}")))?;
    if chain_id != POLYGON_TO_ETHEREUM.origin_chain_id {
        return if chain_id == 80002 {
            Err(RouteError::Closed)
        } else {
            Err(RouteError::Invalid(format!(
                "Unsupported chain: {chain_id}"
            )))
        };
    }
    let routes = match &state.name_routes {
        Availability::On(routes) => routes.clone(),
        Availability::Off(why) => {
            return Err(ApiError::source_unavailable(SOURCE, CONFIGURE, why.clone()).into());
        }
    };
    if ROUTES.check(signer) == RateLimitDecision::Deny {
        return Err(RouteError::RateLimited);
    }
    // The bytes `register` receives, hashed into the salt and confirmed by the
    // buyer: the registrar's form exactly, never re-normalized here.
    let label = NameLabel::parse(name).map_err(|_| {
        RouteError::Invalid(
            "Invalid name. Names must be 2-15 characters, ASCII letters and digits only.".into(),
        )
    })?;
    let beneficiary = EvmAddress::parse(signer)
        .map_err(|_| ApiError::bad_request("Invalid or missing signed-fetch authentication"))?
        .address();
    let credit_id = match query.credit_id.as_deref().map(str::trim) {
        None => None,
        Some(id) => {
            let id = id.to_ascii_lowercase();
            if id.len() != 66
                || !id.starts_with("0x")
                || !id[2..].bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(RouteError::Invalid(format!("Invalid creditId: {id}")));
            }
            Some(id)
        }
    };

    let Some(holders) = state.name_holders.as_ref() else {
        return Err(RouteError::Unavailable(
            "no names index answers on this node".into(),
        ));
    };
    match holders.is_held(label.as_str()).await {
        Ok(false) => {}
        Ok(true) => {
            return Err(RouteError::Invalid(
                "Name is not available. It may already be registered.".into(),
            ));
        }
        Err(why) => {
            return Err(RouteError::Unavailable(format!(
                "the names index cannot say: {why}"
            )));
        }
    }
    // `register(name, signer)` mints to the signer's address on Ethereum,
    // which a contract wallet on Polygon may not control there.
    if contract_wallet {
        return Err(RouteError::ContractWallet);
    }

    if state.usage.settings.handover_block.is_some()
        && state.usage.ready_at(chrono::Utc::now()).await.is_none()
    {
        return Err(RouteError::Unavailable(
            "the CreditUsed index is not ready".into(),
        ));
    }
    let gate = match state
        .gate
        .check(routes.manager, routes.credits_signer.signer())
        .await
    {
        Ok(()) => {
            state
                .gate
                .check_name_route(
                    routes.manager,
                    routes.co_signer.signer(),
                    routes.executor,
                    routes.pins.periphery,
                )
                .await
        }
        refused => refused,
    };
    if let Err(why) = gate {
        return Err(ApiError::source_unavailable(
            super::settlement::GATE_SOURCE,
            super::settlement::GATE_CONFIGURE,
            format!("NAME routes are refused: {why}"),
        )
        .into());
    }
    let Some(authorization) = name_authorization(
        &state.credits.pool,
        signer,
        routes.chain_id,
        routes.manager,
        label.as_str(),
        credit_id.as_deref(),
        now_s,
    )
    .await?
    else {
        return Err(RouteError::NotAuthorized);
    };
    // A wallet with code on Polygon is a contract (deployed, or delegated)
    // whatever its signature looked like; one that cannot be read refuses.
    match state.gate.account_has_code(beneficiary).await {
        Ok(false) => {}
        Ok(true) => return Err(RouteError::ContractWallet),
        Err(why) => {
            return Err(RouteError::Unavailable(format!(
                "the signer's code cannot be read: {why}"
            )));
        }
    }

    // The authorization's live route, when it has one, is answered again: no new quote.
    match under_lock(
        &state.credits.pool,
        &routes,
        &authorization,
        beneficiary,
        label.as_str(),
        now_s,
        None,
    )
    .await?
    {
        Locked::Answer(answered) => {
            let (issued, credit) = *answered;
            tracing::info!(address = %signer, name = %label.as_str(), call_hash = %bytes32_hex(issued.call.hash()), "answered a NAME route again");
            return Ok(signed_answer(&routes, &issued, &credit)?);
        }
        Locked::Pending => return Err(RouteError::Pending),
        Locked::NotAuthorized => return Err(RouteError::NotAuthorized),
        Locked::NoRoute => {}
    }

    let rate = state.pricing.fetch_mana_usd().await?;
    let rate = ManaUsdRate::parse_usd_per_mana(&rate).ok_or_else(|| {
        RouteError::Unavailable(format!("oracle rate {rate:?} is not a positive decimal"))
    })?;
    let min_output_amount = route::min_output_amount(
        rate.rate(),
        rate.decimals(),
        routes.pins.output_token_decimals,
        routes.rate_tolerance_bps,
    )
    .filter(|floor| !floor.is_zero())
    .ok_or_else(|| {
        RouteError::Unavailable("the NAME price has no value at the MANA/USD rate".into())
    })?;

    let request = across::QuoteRequest {
        executor: routes.executor,
        recovery: routes.recovery,
        name: label.as_str().to_string(),
        beneficiary,
    };
    let quote = routes
        .quotes
        .swap_approval(&routes.pins, &request)
        .await
        .map_err(RouteError::Unavailable)?;
    let expires_at = quote
        .expires_at
        .unwrap_or(now_s + ROUTE_TTL_SECS)
        .min(now_s + ROUTE_TTL_SECS);
    if expires_at < now_s + MIN_ROUTE_LIFE_SECS {
        return Err(RouteError::Unavailable(
            "Across's quote expires too soon".into(),
        ));
    }
    let terms = Terms {
        executor: routes.executor,
        recovery: routes.recovery,
        name: label.as_str().to_string(),
        beneficiary,
        max_overhead_wei: routes.max_overhead_wei,
        min_output_amount,
        expires_at,
        tag: routes.tag,
    };
    let checked = match route::check(&routes.pins, &terms, quote.to, quote.chain_id, &quote.data) {
        Ok(checked) => checked,
        Err(Refusal::CostTooHigh { overhead_wei }) => {
            tracing::warn!(address = %signer, quote = %quote.id, overhead_wei = %overhead_wei, cap_wei = %routes.max_overhead_wei, "refused a NAME route: Across's overhead is over the cap");
            return Err(RouteError::CostTooHigh);
        }
        Err(Refusal::Shape(why)) => {
            tracing::warn!(address = %signer, quote = %quote.id, why, "refused a NAME route");
            return Err(RouteError::Unavailable(why.to_string()));
        }
    };

    let random = super::batch::getrandom_32()
        .ok_or_else(|| ApiError::Internal("CSPRNG unavailable".into()))?;
    let mut half = [0u8; 16];
    half.copy_from_slice(&random[..16]);
    let call = signed_call(
        &routes,
        beneficiary,
        label.as_str(),
        &quote,
        checked.fee_buffer_wei,
        expires_at,
        half,
    );
    let fresh = Issued {
        call,
        quote_id: quote.id.clone(),
        fill_secs: quote.expected_fill_time,
    };
    match under_lock(
        &state.credits.pool,
        &routes,
        &authorization,
        beneficiary,
        label.as_str(),
        now_s,
        Some(&fresh),
    )
    .await?
    {
        Locked::Answer(answered) => {
            let (issued, credit) = *answered;
            tracing::info!(address = %signer, name = %label.as_str(), quote = %issued.quote_id, call_hash = %bytes32_hex(issued.call.hash()), overhead_wei = %checked.overhead_wei, fee_buffer_wei = %checked.fee_buffer_wei, "issued a NAME route");
            Ok(signed_answer(&routes, &issued, &credit)?)
        }
        Locked::Pending => Err(RouteError::Pending),
        Locked::NotAuthorized => Err(RouteError::NotAuthorized),
        Locked::NoRoute => {
            Err(ApiError::Internal("a fresh NAME route was not stored".into()).into())
        }
    }
}

/// A route as it is answered: the signed call and the quote it came from.
#[derive(Debug, Clone)]
pub(crate) struct Issued {
    pub(crate) call: ExternalCallIdentity,
    pub(crate) quote_id: String,
    pub(crate) fill_secs: u64,
}

/// What [`under_lock`] decided, holding the authorization's row lock.
enum Locked {
    /// Answer this route, with the authorization's credit signed beside it.
    Answer(Box<(Issued, CreditIdentity)>),
    /// The live route can't be answered again (too little life left, or a row
    /// issued before the call was kept): no other route until it expires.
    Pending,
    /// The authorization is not live (cancelled, expired, consumed, another
    /// NAME): no route, and no credit signature.
    NotAuthorized,
    /// No live route, and no fresh one given to store.
    NoRoute,
}

/// Holding `authorization_id`'s row lock (`FOR UPDATE`, which a cancel's
/// update waits on): rechecks that the authorization is live for `name`,
/// answers its live route when it has one, and otherwise stores `fresh` and
/// clears the credit's withheld flag in the same transaction. The credit's
/// signature is made by the caller only from an [`Locked::Answer`], so it
/// leaves only with a stored route.
async fn under_lock(
    pool: &sqlx::PgPool,
    routes: &NameRoutes,
    authorization_id: &str,
    beneficiary: Address,
    name: &str,
    now_s: u64,
    fresh: Option<&Issued>,
) -> Result<Locked, ApiError> {
    let mut tx = pool.begin().await?;
    let sender = format!("{beneficiary:#x}");
    let chain = crate::types::chain_id_column::<i64>(routes.chain_id)
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    let row = sqlx::query(concat!(
        "SELECT a.id, a.amount_wei::text AS amount_wei, a.expires_at FROM credits.authorizations a WHERE a.id = $6 AND ",
        live_name_authorization!("$1", "$2", "$3", "$4", "$5"),
        " FOR UPDATE OF a",
    ))
    .bind(&sender)
    .bind(chain)
    .bind(format!("{:#x}", routes.manager))
    .bind(name)
    .bind(timestamp(now_s)?)
    .bind(authorization_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        tx.rollback().await?;
        return Ok(Locked::NotAuthorized);
    };
    let credit = credit_identity(routes, beneficiary, &row)?;
    if let Some(stored) =
        live_route(&mut tx, routes, beneficiary, authorization_id, name, now_s).await?
    {
        tx.commit().await?;
        return Ok(match stored {
            Some(issued) => Locked::Answer(Box::new((issued, credit))),
            None => Locked::Pending,
        });
    }
    let Some(fresh) = fresh else {
        tx.rollback().await?;
        return Ok(Locked::NoRoute);
    };
    store(&mut tx, fresh, name, authorization_id).await?;
    sqlx::query("UPDATE credits.authorizations SET signature_withheld = false WHERE id = $1")
        .bind(authorization_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Locked::Answer(Box::new((fresh.clone(), credit))))
}

/// The credit a locked authorization row is signed as: for `beneficiary` on the
/// routes' chain and manager, for its stored value and expiry, salted by its id.
fn credit_identity(
    routes: &NameRoutes,
    beneficiary: Address,
    row: &sqlx::postgres::PgRow,
) -> Result<CreditIdentity, ApiError> {
    use sqlx::Row;
    let id: String = row.get("id");
    let amount: String = row.get("amount_wei");
    let expires: chrono::NaiveDateTime = row.get("expires_at");
    Ok(CreditIdentity {
        sender: beneficiary,
        chain_id: routes.chain_id,
        manager: routes.manager,
        value: U256::from_str_radix(&amount, 10)
            .map_err(|_| ApiError::Internal("a NAME credit has no value".into()))?,
        expires_at: u64::try_from(expires.and_utc().timestamp())
            .map_err(|_| ApiError::Internal("a NAME credit expires before 1970".into()))?,
        salt: B256::from_str(&id)
            .map_err(|_| ApiError::Internal("a NAME credit has a non-bytes32 id".into()))?,
    })
}

/// The live, unrelayed route issued for `authorization_id` to `beneficiary` for
/// `name`: `Some(Some(route))` to answer again (rebuilt from its row, and only
/// while it is the call its hash names and has [`MIN_ROUTE_LIFE_SECS`] left),
/// `Some(None)` when one is live but can't be answered, `None` when none is.
async fn live_route(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    routes: &NameRoutes,
    beneficiary: Address,
    authorization_id: &str,
    name: &str,
    now_s: u64,
) -> Result<Option<Option<Issued>>, ApiError> {
    use sqlx::Row;
    let row = sqlx::query(
        "SELECT call_hash, target, call_data, salt, expires_at, quote_id, fill_secs FROM credits.name_routes \
         WHERE authorization_id = $1 AND sender = $2 AND lower(name) = lower($3) AND relayed_at IS NULL AND expires_at > $4 \
         ORDER BY expires_at DESC LIMIT 1",
    )
    .bind(authorization_id)
    .bind(format!("{beneficiary:#x}"))
    .bind(name)
    .bind(timestamp(now_s)?)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let expires: chrono::NaiveDateTime = row.get("expires_at");
    let expires_at = u64::try_from(expires.and_utc().timestamp()).unwrap_or(0);
    if expires_at < now_s + MIN_ROUTE_LIFE_SECS {
        return Ok(Some(None));
    }
    let (Some(target), Some(data), Some(salt)) = (
        row.get::<Option<String>, _>("target"),
        row.get::<Option<String>, _>("call_data"),
        row.get::<Option<String>, _>("salt"),
    ) else {
        return Ok(Some(None));
    };
    let (Ok(target), Ok(data), Ok(salt)) = (
        Address::from_str(&target),
        hex::decode(data.trim_start_matches("0x")),
        B256::from_str(&salt),
    ) else {
        return Ok(Some(None));
    };
    let call = ExternalCallIdentity {
        sender: beneficiary,
        chain_id: routes.chain_id,
        manager: routes.manager,
        target,
        selector: EXECUTOR_EXECUTE_SELECTOR,
        data,
        expires_at: U256::from(expires_at),
        salt,
    };
    // The call the row names, exactly: a manager or executor that changed since is another call.
    if bytes32_hex(call.hash()) != row.get::<String, _>("call_hash") {
        return Ok(Some(None));
    }
    Ok(Some(Some(Issued {
        call,
        quote_id: row.get("quote_id"),
        fill_secs: row
            .get::<Option<i64>, _>("fill_secs")
            .and_then(|f| u64::try_from(f).ok())
            .unwrap_or(0),
    })))
}

/// The answer for `issued` with `credit` beside it: both signatures made now,
/// deterministically, so the same route answers the same bytes again.
fn signed_answer(
    routes: &NameRoutes,
    issued: &Issued,
    credit: &CreditIdentity,
) -> Result<Value, ApiError> {
    let signature = routes
        .co_signer
        .sign_external_call(&issued.call)
        .map_err(|e| ApiError::Internal(format!("external call signing failed: {e}")))?;
    let credit_signature = routes
        .credits_signer
        .sign_credit(credit)
        .map_err(|e| ApiError::Internal(format!("credit signing failed: {e}")))?;
    let amount = credit.value.to_string();
    let credit_out = AuthorizedCreditOut {
        id: bytes32_hex(credit.salt),
        amount: amount.clone(),
        available_amount: amount,
        expires_at: i64::try_from(credit.expires_at)
            .map_err(|_| ApiError::Internal("credit expiry is past i64".into()))?,
        signature: Some(credit_signature),
        contract: format!("{:#x}", credit.manager),
    };
    let mut answered = answer(
        routes,
        &issued.call,
        &signature,
        &issued.quote_id,
        issued.fill_secs,
    );
    answered["credit"] =
        serde_json::to_value(credit_out).map_err(|e| ApiError::Internal(e.to_string()))?;
    Ok(answered)
}

/// The custom external call a checked quote becomes.
pub(crate) fn signed_call(
    routes: &NameRoutes,
    beneficiary: Address,
    name: &str,
    quote: &across::Quote,
    fee_buffer_wei: U256,
    expires_at: u64,
    random: [u8; 16],
) -> ExternalCallIdentity {
    ExternalCallIdentity {
        sender: beneficiary,
        chain_id: routes.chain_id,
        manager: routes.manager,
        target: routes.executor,
        selector: EXECUTOR_EXECUTE_SELECTOR,
        data: route::execute_data(quote.to, &quote.data, fee_buffer_wei),
        expires_at: U256::from(expires_at),
        salt: route::salt(name, beneficiary, random),
    }
}

/// The wire shape the Shop reads (`NameCreditRoute`), upstream's; the route's
/// credit is added beside it (`credit`, [`signed_answer`]).
pub(crate) fn answer(
    routes: &NameRoutes,
    call: &ExternalCallIdentity,
    signature: &str,
    quote_id: &str,
    fill_secs: u64,
) -> Value {
    json!({
        "externalCall": {
            "target": format!("{:#x}", call.target),
            "selector": format!("0x{}", hex::encode(call.selector)),
            "data": format!("0x{}", hex::encode(&call.data)),
            "expiresAt": u64::try_from(call.expires_at).unwrap_or(u64::MAX),
            "salt": bytes32_hex(call.salt),
        },
        "customExternalCallSignature": signature,
        "quoteId": quote_id,
        "estimatedRouteDuration": fill_secs,
        "fromChainId": routes.chain_id.to_string(),
        "toChainId": routes.pins.destination_chain_id.to_string(),
        "provider": "across",
    })
}

fn timestamp(seconds: u64) -> Result<chrono::NaiveDateTime, ApiError> {
    i64::try_from(seconds)
        .ok()
        .and_then(|t| chrono::DateTime::from_timestamp(t, 0))
        .map(|t| t.naive_utc())
        .ok_or_else(|| ApiError::Internal("a NAME route's expiry is out of range".into()))
}

/// The id of `sender`'s live NAME authorization for `name` on this chain and
/// manager at `now_s`: `credit_id` when given, else the latest to expire.
async fn name_authorization(
    pool: &sqlx::PgPool,
    sender: &str,
    chain_id: u64,
    manager: Address,
    name: &str,
    credit_id: Option<&str>,
    now_s: u64,
) -> Result<Option<String>, ApiError> {
    let chain = crate::types::chain_id_column::<i64>(chain_id)
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    Ok(sqlx::query_scalar(concat!(
        "SELECT a.id FROM credits.authorizations a WHERE ($6::text IS NULL OR a.id = $6) AND ",
        live_name_authorization!("$1", "$2", "$3", "$4", "$5"),
        " ORDER BY a.expires_at DESC, a.id LIMIT 1",
    ))
    .bind(sender)
    .bind(chain)
    .bind(format!("{manager:#x}"))
    .bind(name)
    .bind(timestamp(now_s)?)
    .bind(credit_id)
    .fetch_optional(pool)
    .await?)
}

/// Records an issued route: its hash, whose it is, what it registers, the
/// authorization it was issued for, the hash of its data (which settlement
/// matches the executor's log against) and the rest of its call, which a
/// repeated request is answered with ([`live_route`]).
async fn store(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    issued: &Issued,
    name: &str,
    authorization_id: &str,
) -> Result<(), ApiError> {
    let call = &issued.call;
    let expires_at = u64::try_from(call.expires_at)
        .map_err(|_| ApiError::Internal("a NAME route's expiry is out of range".into()))?;
    sqlx::query(
        "INSERT INTO credits.name_routes (call_hash, sender, chain_id, manager, name, quote_id, expires_at, authorization_id, data_hash, \
                                          target, call_data, salt, fill_secs) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
    )
    .bind(bytes32_hex(call.hash()))
    .bind(format!("{:#x}", call.sender))
    .bind(crate::types::chain_id_column::<i64>(call.chain_id).map_err(|e| ApiError::Internal(e.to_string()))?)
    .bind(format!("{:#x}", call.manager))
    .bind(name)
    .bind(&issued.quote_id)
    .bind(timestamp(expires_at)?)
    .bind(authorization_id)
    .bind(format!("{:#x}", route::data_hash(&call.data)))
    .bind(format!("{:#x}", call.target))
    .bind(format!("0x{}", hex::encode(&call.data)))
    .bind(bytes32_hex(call.salt))
    .bind(i64::try_from(issued.fill_secs).unwrap_or(i64::MAX))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Whether a relayed `useCredits` to the NAME executor spends, once, a route
/// this node issued to its sender on this chain and `manager`, unexpired, with
/// the one NAME credit this node issued to the same sender for the same NAME:
/// `max_credited` at most the credit's value, `max_uncredited` at most what the
/// credit leaves of the NAME price. Marks the route relayed. `Err` says why not.
pub async fn guard_relayed(
    pool: &sqlx::PgPool,
    chain_id: ChainId,
    sender: EvmAddress,
    manager: Address,
    call: &crate::policy_entry::UseCreditsCall,
) -> Result<(), String> {
    let ExternalCall::Custom {
        effect: CustomEffect::NameRoute,
        ..
    } = &call.call
    else {
        return Err("the call is not a NAME route".to_string());
    };
    let [credit] = call.credits.as_slice() else {
        return Err("a NAME route spends exactly one credit".to_string());
    };
    if call.max_credited.get() > credit.value.get() {
        return Err("a NAME route credits no more than its credit".to_string());
    }
    let gap = NAME_PRICE_WEI.saturating_sub(credit.value.get());
    if call.max_uncredited.get() > gap {
        return Err(
            "a NAME route takes no more MANA than its credit leaves of the NAME price".to_string(),
        );
    }
    let expires_at = u64::try_from(credit.expires_at)
        .ok()
        .and_then(|seconds| timestamp(seconds).ok())
        .ok_or("the credit's expiry is out of range")?;
    let call_hash = ExternalCallIdentity {
        sender: sender.address(),
        chain_id: chain_id.0,
        manager,
        target: call.sent.target,
        selector: call.sent.selector,
        data: call.sent.data.clone(),
        expires_at: call.sent.expires_at,
        salt: B256::from(call.sent.salt),
    }
    .hash();
    let chain = crate::types::chain_id_column::<i64>(chain_id.0).map_err(|e| e.to_string())?;
    let relayed: Option<String> = sqlx::query_scalar(concat!(
        "UPDATE credits.name_routes r SET relayed_at = $7 \
         WHERE r.call_hash = $1 AND r.sender = $2 AND r.chain_id = $3 AND r.manager = $4 \
           AND r.expires_at > $7 AND r.relayed_at IS NULL AND r.authorization_id = $5 \
           AND EXISTS (SELECT 1 FROM credits.authorizations a \
                       WHERE a.id = $5 AND a.amount_wei = $6::numeric AND a.expires_at = $8 AND ",
        live_name_authorization!("r.sender", "r.chain_id", "r.manager", "r.name", "$7"),
        ") RETURNING r.name",
    ))
    .bind(bytes32_hex(call_hash))
    .bind(sender.to_string())
    .bind(chain)
    .bind(format!("{manager:#x}"))
    .bind(bytes32_hex(B256::from(credit.salt)))
    .bind(credit.value.get().to_string())
    .bind(super::store::now())
    .bind(expires_at)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        tracing::error!(error = %e, "the NAME route of a relayed useCredits could not be read");
        "the NAME route could not be read; try again".to_string()
    })?;
    match relayed {
        Some(_) => Ok(()),
        None => Err(
            "no live, unrelayed NAME route of this node, with its NAME credit, covers this call"
                .to_string(),
        ),
    }
}
