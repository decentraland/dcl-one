// from: credits-server@465e628bc:src/logic/usd-reconciler.ts (settle on indexed consumption, recover a released intent), src/logic/credits-revoker.ts (revokeCredits by credit hash), offchain-marketplace-contract@87350c63e:src/credits/CreditsManagerPolygon.sol (the flags, roles and allowlist the gate reads); docs/shop/CONTRACTS.md ("Checks a dedicated manager must pass", "No spendable remainder")
//! Everything after the signature:
//!
//! - **The issuance gate** ([`IssuanceGate`], [`ChainGate`]): before any
//!   credit is signed, the configured CreditsManager is read on chain:
//!   `secondarySalesAllowed()` false, `primarySalesAllowed()` true, not
//!   paused, our signer holds `CREDITS_SIGNER_ROLE`, the known pass-through
//!   NAME executors are not allowlisted, the manager is not one of the shared
//!   upstream managers, and the endpoint serves the configured chain. Any
//!   failed or unreadable check refuses issuance (fail closed); what the chain
//!   answered is memoised for [`GATE_TTL`], so a flipped flag stops issuance
//!   within a minute, and a check that could not be read is read again by the
//!   next request. A publication credit ([`IssuanceGate::check_publication`])
//!   also needs the manager to allow the collection manager's
//!   `createCollection` as a custom external call and the external-call
//!   signer to hold `EXTERNAL_CALL_SIGNER_ROLE`.
//! - **Settlement** ([`settle`]): the CreditUsed logs the index wrote
//!   (`credits.usages`) become ledger effects exactly once per log
//!   (`credits.usage_settlements`, PK = the log's key, written in the
//!   transaction of the debit). The first log of a salt settles the group's
//!   purchase (its charged cents, the ledger key `credit-used:<salt>`), any
//!   later log a remainder the buyer spent directly, at the credit's oracle
//!   rate rounded up to whole credits. A first log that consumed more than
//!   the purchase's share of its credit (`purchase_wei`, stored when the
//!   credit was signed) also debits that part, priced as a remainder is
//!   ([`first_use_excess_credits`]), as a ledger effect of its own
//!   (`credit-used:<salt>:headroom`): the purchase's hold covers the charge
//!   alone, so when the wallet cannot cover that part the charge is debited
//!   and settled without it, the part stays on the row (`unpaid_credits`)
//!   and every later index pass retries it ([`UNPAID_HEADROOM_SQL`]).
//!   A first log the index finds after a later one settled as the purchase
//!   debits what the two cost in the order of the chain, less that purchase.
//!   The authorization becomes `consumed` whatever it was (`retired`,
//!   `released`, `expired`: a cancel or an expiry is not proof a signed
//!   credit went unused), and its hash is queued for revocation. A debit the
//!   balance cannot cover writes nothing and is retried by every later index
//!   pass, and by the reconciler's full pass; the later debits of its wallet
//!   wait behind it. A credit used after its hold
//!   was released or expired, one consumed near its MANA cap, and one its
//!   wallet cannot cover each queue an alert (`alerts.rs`): the first two in
//!   the settlement's transaction, the last once that rolled back.
//! - **Reporting** (`credits-settlement-report` in expiry dispatch): one
//!   leased writer publishes the settlement gauges and checks daily for
//!   stale processing orders, even when no revoker is configured.
//! - **Revocation** ([`Revoker`], `credits-settlement` in `transaction-reconciliation`): the outbox
//!   `credits.revocations` is drained with `revokeCredits(bytes32[])` from
//!   the `CREDITS_REVOKER_KEY_FILE` signer when one is configured. Each
//!   transaction is signed and recorded (`pending` to `sent`, with its hash
//!   and bytes, fenced on `pending`) before it is sent, so of two passes over
//!   the same row only the one that records sends. A `sent` row without a
//!   receipt re-sends its recorded bytes; one that can never mine (two dead
//!   looks ten minutes apart) returns to `pending` and is signed again.
//!   Every later write is fenced on the status and hash the pass read, so a
//!   stale pass cannot move a row backwards or overwrite its outcome. A
//!   `pending` row is retried until its credit expires, then closed `failed`
//!   ([`close_expired`]): an expired credit can no longer be spent.

use std::collections::HashSet;
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

use alloy_primitives::{Address, B256, Bytes, U256, keccak256};
use alloy_sol_types::{SolCall, SolValue, sol};
use async_trait::async_trait;
use sqlx::Row;

use super::alerts;
use super::errors::ApiError;
use super::events;
use super::metrics;
use super::reconcile::CreditUsageDiff;
use super::store::{Credits, now};
use crate::evm::chain::ChainComponent;
use crate::evm::errors::ApiError as SendError;
use crate::evm::signer::{DirectSigner, Rebroadcast, ReceiptOutcome, SignedTx};
use crate::jobs::{JobContext, Jobs, PeriodicCfg, PeriodicGroup};
use crate::policy_entry::EXECUTOR_EXECUTE_SELECTOR;
use crate::shared::cache::TtlMap;
use crate::shared::writes::{PassGate, WRITES_DISABLED_MESSAGE};
use crate::types::{ManaUsdRate, ManaWei, UsdCents};

pub const GATE_SOURCE: &str = "credits-manager-gate";
pub const GATE_CONFIGURE: &str = "CREDITS_MANAGER_CONTRACT";
pub const GATE_TTL: Duration = Duration::from_secs(60);
pub const JOB_NAME: &str = "credits-settlement";
/// Revocations one pass drives at most.
const REVOCATIONS_PER_PASS: i64 = 20;
/// Failures after which a `sent` row leaves the sweep. A `pending` one stays until its credit expires.
const REVOCATION_MAX_ATTEMPTS: i32 = 10;
const REVOCATION_GAS_CAP: u64 = 300_000;
/// How far apart two dead looks at a recorded revocation must be before the
/// row goes back to `pending`: one lookup can be wrong (a lagging
/// load-balanced backend), two looks ten minutes apart agreeing are taken as final.
const REVOCATION_DEAD_CONFIRM_SECS: u32 = 600;
/// The oldest recorded send a dead look may release. Nodes may prune the
/// lookup index of old transactions, so for an older send a missing receipt
/// is not evidence: it is logged and left for manual reconciliation.
const REVOCATION_DEAD_RELEASE_MAX_AGE_DAYS: i32 = 7;
/// Logs one settlement statement lists (keyset over the log key).
const SETTLE_BATCH: u8 = 200;

/// The registry's Polygon CreditsManager. Keep historical payment evidence
/// recognizable regardless of which service now signs for the contract.
pub const HANDOVER_MANAGER: Address = crate::policy_entry::SHARED_UPSTREAM_MANAGERS[0];

/// The deprecated Polygon manager and both shared Amoy managers never issue here.
pub const SHARED_MANAGERS: [Address; 3] = [
    crate::policy_entry::SHARED_UPSTREAM_MANAGERS[1],
    crate::policy_entry::SHARED_UPSTREAM_MANAGERS[2],
    crate::policy_entry::SHARED_UPSTREAM_MANAGERS[3],
];

pub(super) fn handover_manager(contract: &str) -> bool {
    contract.parse::<Address>().ok() == Some(HANDOVER_MANAGER)
}

/// Selecting a registry entry alone conveys no signing authority.
pub(super) fn shared_manager(manager: Address, handover_block: Option<i64>) -> Option<String> {
    if SHARED_MANAGERS.contains(&manager) {
        return Some("CREDITS_MANAGER_CONTRACT is a shared upstream manager".into());
    }
    (manager == HANDOVER_MANAGER && handover_block.is_none())
        .then(|| "the shared upstream manager requires CREDITS_MANAGER_HANDOVER_BLOCK".into())
}

/// The pass-through NAME executors (CORAL/Squid and Across), whose
/// `execute` selector is [`EXECUTOR_EXECUTE_SELECTOR`]: a manager that
/// allowlists one lets a custom call
/// reach a resale (CONTRACTS.md, "Can a custom call reach a resale?").
pub const PASS_THROUGH_EXECUTORS: [&str; 3] = [
    "0x84c682b1b862859730446bca5b853a5693aefc84",
    "0xc9a9c416fbfd424d09e3f905142799abb10c2fa7",
    "0x5e359ebd4cc379f46020fac720261dc9c1d80404",
];

sol! {
    interface ICreditsManager {
        function primarySalesAllowed() external view returns (bool);
        function secondarySalesAllowed() external view returns (bool);
        function paused() external view returns (bool);
        function hasRole(bytes32 role, address account) external view returns (bool);
        function allowedCustomExternalCalls(address target, bytes4 selector) external view returns (bool);
        function revokeCredits(bytes32[] creditHashes) external;
        function isRevoked(bytes32 creditHash) external view returns (bool);
    }

    /// dcl-one's `RegisterNameCrossChainExecutor` (src/credits/name_route).
    interface INameExecutor {
        function creditsManager() external view returns (address);
        function executor() external view returns (address);
        function mana() external view returns (address);
        function paused() external view returns (bool);
        function NAME_PRICE() external view returns (uint256);
    }
}

pub fn credits_signer_role() -> B256 {
    keccak256(b"CREDITS_SIGNER_ROLE")
}

pub fn external_call_signer_role() -> B256 {
    keccak256(b"EXTERNAL_CALL_SIGNER_ROLE")
}

/// `revokeCredits([hash])` calldata.
pub fn revoke_calldata(credit_hash: B256) -> Bytes {
    Bytes::from(
        ICreditsManager::revokeCreditsCall {
            creditHashes: vec![credit_hash],
        }
        .abi_encode(),
    )
}

/// Whether the configured manager may have credits issued against it now.
#[async_trait]
pub trait IssuanceGate: Send + Sync {
    /// `Err(reason)` refuses; the reason names the check, never a URL.
    async fn check(&self, manager: Address, signer: Address) -> Result<(), String>;

    /// Whether `manager` executes `createCollection` on `collection_manager`
    /// as a custom external call co-signed by `signer`.
    async fn check_publication(
        &self,
        manager: Address,
        signer: Address,
        collection_manager: Address,
    ) -> Result<(), String>;

    /// Whether `manager` executes dcl-one's NAME `executor` as a custom
    /// external call co-signed by `signer`, and the executor serves `manager`
    /// through `periphery`, unpaused, at the NAME price (src/credits/name_route).
    async fn check_name_route(
        &self,
        _manager: Address,
        _signer: Address,
        _executor: Address,
        _periphery: Address,
    ) -> Result<(), String> {
        Err("this gate does not check NAME routes".to_string())
    }

    /// Whether `account` has code on the credits chain: a contract wallet, or
    /// an account that delegates to one. `Err` when it cannot be read; a NAME
    /// route then refuses.
    async fn account_has_code(&self, _account: Address) -> Result<bool, String> {
        Err("this gate does not read accounts".to_string())
    }
}

/// What the chain answered: the manager may issue, or why not. A read that
/// failed is no verdict.
type Verdict = Result<(), String>;

/// The gate over a JSON-RPC endpoint of the credits chain.
pub struct ChainGate {
    handover_block: Option<i64>,
    chain: Arc<ChainComponent>,
    chain_id: u64,
    memo: TtlMap<(Address, Address), Verdict>,
    publication_memo: TtlMap<(Address, Address, Address), Verdict>,
    name_route_memo: TtlMap<(Address, Address, Address, Address), Verdict>,
}

impl ChainGate {
    pub fn new(chain: Arc<ChainComponent>, chain_id: u64) -> Self {
        Self {
            chain,
            chain_id,
            handover_block: None,
            memo: TtlMap::new(GATE_TTL),
            publication_memo: TtlMap::new(GATE_TTL),
            name_route_memo: TtlMap::new(GATE_TTL),
        }
    }

    pub(super) fn with_handover(mut self, block: Option<i64>) -> Self {
        self.handover_block = block;
        self
    }

    async fn evaluate_name_route(
        &self,
        manager: Address,
        signer: Address,
        executor: Address,
        periphery: Address,
    ) -> Result<Verdict, String> {
        let allowed = ICreditsManager::allowedCustomExternalCallsCall {
            target: executor,
            selector: EXECUTOR_EXECUTE_SELECTOR.into(),
        }
        .abi_encode();
        if !self
            .read_bool(
                manager,
                allowed,
                "allowedCustomExternalCalls(NAME executor, execute)",
            )
            .await?
        {
            return Ok(Err(format!(
                "the manager does not allow execute on the NAME executor {executor:#x} as a custom external call"
            )));
        }
        let role = ICreditsManager::hasRoleCall {
            role: external_call_signer_role(),
            account: signer,
        }
        .abi_encode();
        if !self
            .read_bool(manager, role, "hasRole(EXTERNAL_CALL_SIGNER_ROLE, signer)")
            .await?
        {
            return Ok(Err(format!(
                "the configured external-call signer {signer:#x} does not hold EXTERNAL_CALL_SIGNER_ROLE on the manager"
            )));
        }
        let served = self
            .read_address(
                executor,
                INameExecutor::creditsManagerCall {}.abi_encode(),
                "the NAME executor's creditsManager()",
            )
            .await?;
        if served != manager {
            return Ok(Err(format!(
                "the NAME executor serves the manager {served:#x}, not this one"
            )));
        }
        let through = self
            .read_address(
                executor,
                INameExecutor::executorCall {}.abi_encode(),
                "the NAME executor's executor()",
            )
            .await?;
        if through != periphery {
            return Ok(Err(format!(
                "the NAME executor forwards to {through:#x}, not the pinned periphery"
            )));
        }
        let mana = self
            .read_address(
                executor,
                INameExecutor::manaCall {}.abi_encode(),
                "the NAME executor's mana()",
            )
            .await?;
        if mana != crate::credits::name_route::route::POLYGON_TO_ETHEREUM.swap_token {
            return Ok(Err(format!("the NAME executor pulls {mana:#x}, not MANA")));
        }
        if self
            .read_bool(
                executor,
                INameExecutor::pausedCall {}.abi_encode(),
                "the NAME executor's paused()",
            )
            .await?
        {
            return Ok(Err("the NAME executor is paused".to_string()));
        }
        let price = self
            .chain
            .eth_call(executor, &INameExecutor::NAME_PRICECall {}.abi_encode())
            .await
            .map_err(|e| {
                format!(
                    "the NAME executor's NAME_PRICE() could not be read ({})",
                    redact(&e.to_string())
                )
            })
            .and_then(|bytes| {
                U256::abi_decode(&bytes)
                    .map_err(|_| "the NAME executor's NAME_PRICE() is not a uint256".to_string())
            })?;
        if price != crate::credits::name_route::route::NAME_PRICE_WEI {
            return Ok(Err(format!(
                "the NAME executor's NAME_PRICE() is {price}, not 100 MANA"
            )));
        }
        Ok(Ok(()))
    }

    async fn read_address(
        &self,
        contract: Address,
        data: Vec<u8>,
        what: &str,
    ) -> Result<Address, String> {
        let bytes = self
            .chain
            .eth_call(contract, &data)
            .await
            .map_err(|e| format!("{what} could not be read ({})", redact(&e.to_string())))?;
        Address::abi_decode(&bytes)
            .map_err(|_| format!("{what} answered {} bytes, not an address", bytes.len()))
    }

    async fn evaluate_publication(
        &self,
        manager: Address,
        signer: Address,
        collection_manager: Address,
    ) -> Result<Verdict, String> {
        let allowed = ICreditsManager::allowedCustomExternalCallsCall {
            target: collection_manager,
            selector: super::publication::createCollectionCall::SELECTOR.into(),
        }
        .abi_encode();
        if !self
            .read_bool(
                manager,
                allowed,
                "allowedCustomExternalCalls(CollectionManager, createCollection)",
            )
            .await?
        {
            return Ok(Err(format!(
                "the manager does not allow createCollection on {collection_manager:#x} as a custom external call"
            )));
        }
        let role = ICreditsManager::hasRoleCall {
            role: external_call_signer_role(),
            account: signer,
        }
        .abi_encode();
        if !self
            .read_bool(manager, role, "hasRole(EXTERNAL_CALL_SIGNER_ROLE, signer)")
            .await?
        {
            return Ok(Err(format!(
                "the configured external-call signer {signer:#x} does not hold EXTERNAL_CALL_SIGNER_ROLE on the manager"
            )));
        }
        Ok(Ok(()))
    }

    async fn read_bool(
        &self,
        contract: Address,
        data: Vec<u8>,
        what: &str,
    ) -> Result<bool, String> {
        let bytes = self
            .chain
            .eth_call(contract, &data)
            .await
            .map_err(|e| format!("{what} could not be read ({})", redact(&e.to_string())))?;
        bool::abi_decode(&bytes)
            .map_err(|_| format!("{what} answered {} bytes, not a bool", bytes.len()))
    }

    async fn evaluate(&self, manager: Address, signer: Address) -> Result<Verdict, String> {
        if let Some(refusal) = shared_manager(manager, self.handover_block) {
            return Ok(Err(refusal));
        }
        let chain =
            self.chain.get_chain_id().await.map_err(|e| {
                format!("eth_chainId could not be read ({})", redact(&e.to_string()))
            })?;
        if chain != self.chain_id {
            return Ok(Err(format!(
                "the RPC endpoint serves chain {chain}, the credits chain is {}",
                self.chain_id
            )));
        }
        if self
            .read_bool(
                manager,
                ICreditsManager::pausedCall {}.abi_encode(),
                "paused()",
            )
            .await?
        {
            return Ok(Err("the CreditsManager is paused".to_string()));
        }
        if !self
            .read_bool(
                manager,
                ICreditsManager::primarySalesAllowedCall {}.abi_encode(),
                "primarySalesAllowed()",
            )
            .await?
        {
            return Ok(Err(
                "primarySalesAllowed() is false: no primary purchase can settle".to_string(),
            ));
        }
        if self
            .read_bool(
                manager,
                ICreditsManager::secondarySalesAllowedCall {}.abi_encode(),
                "secondarySalesAllowed()",
            )
            .await?
        {
            return Ok(Err(
                "secondarySalesAllowed() is true: a credit could be spent on a resale".to_string(),
            ));
        }
        let role = ICreditsManager::hasRoleCall {
            role: credits_signer_role(),
            account: signer,
        }
        .abi_encode();
        if !self
            .read_bool(manager, role, "hasRole(CREDITS_SIGNER_ROLE, signer)")
            .await?
        {
            return Ok(Err(format!(
                "the configured signer {signer:#x} does not hold CREDITS_SIGNER_ROLE on the manager"
            )));
        }
        for executor in PASS_THROUGH_EXECUTORS {
            let target = Address::from_str(executor).expect("a pinned address");
            let call = ICreditsManager::allowedCustomExternalCallsCall {
                target,
                selector: EXECUTOR_EXECUTE_SELECTOR.into(),
            }
            .abi_encode();
            if self
                .read_bool(
                    manager,
                    call,
                    "allowedCustomExternalCalls(executor, execute)",
                )
                .await?
            {
                return Ok(Err(format!(
                    "the manager allowlists the pass-through executor {executor}: a custom call could reach a resale"
                )));
            }
        }
        Ok(Ok(()))
    }
}

fn redact(message: &str) -> String {
    let mut out = String::new();
    for word in message.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(if word.contains("://") { "<url>" } else { word });
    }
    out.chars().take(200).collect()
}

#[async_trait]
impl IssuanceGate for ChainGate {
    async fn check(&self, manager: Address, signer: Address) -> Result<(), String> {
        self.memo
            .get_or_fetch_shared((manager, signer), || self.evaluate(manager, signer))
            .await?
    }

    async fn check_publication(
        &self,
        manager: Address,
        signer: Address,
        collection_manager: Address,
    ) -> Result<(), String> {
        self.publication_memo
            .get_or_fetch_shared((manager, signer, collection_manager), || {
                self.evaluate_publication(manager, signer, collection_manager)
            })
            .await?
    }

    async fn check_name_route(
        &self,
        manager: Address,
        signer: Address,
        executor: Address,
        periphery: Address,
    ) -> Result<(), String> {
        self.name_route_memo
            .get_or_fetch_shared((manager, signer, executor, periphery), || {
                self.evaluate_name_route(manager, signer, executor, periphery)
            })
            .await?
    }

    async fn account_has_code(&self, account: Address) -> Result<bool, String> {
        self.chain
            .get_code(account)
            .await
            .map(|code| !code.is_empty())
            .map_err(|e| redact(&e.to_string()))
    }
}

/// No endpoint to read the manager from: issuance stays refused.
pub struct ClosedGate;

#[async_trait]
impl IssuanceGate for ClosedGate {
    async fn check(&self, _manager: Address, _signer: Address) -> Result<(), String> {
        Err("no RPC endpoint reads the CreditsManager (RPC_ENDPOINT_POLYGON with CREDITS_USAGE_INDEX_ENABLED)".to_string())
    }

    async fn check_publication(
        &self,
        manager: Address,
        signer: Address,
        _collection_manager: Address,
    ) -> Result<(), String> {
        self.check(manager, signer).await
    }

    async fn check_name_route(
        &self,
        manager: Address,
        signer: Address,
        _executor: Address,
        _periphery: Address,
    ) -> Result<(), String> {
        self.check(manager, signer).await
    }
}

/// The tests' gate: a fixed verdict.
pub struct FixedGate(pub Result<(), String>);

#[async_trait]
impl IssuanceGate for FixedGate {
    async fn check(&self, _manager: Address, _signer: Address) -> Result<(), String> {
        self.0.clone()
    }

    async fn check_publication(
        &self,
        _manager: Address,
        _signer: Address,
        _collection_manager: Address,
    ) -> Result<(), String> {
        self.0.clone()
    }

    async fn check_name_route(
        &self,
        _manager: Address,
        _signer: Address,
        _executor: Address,
        _periphery: Address,
    ) -> Result<(), String> {
        self.0.clone()
    }

    /// Every account is a plain one under the tests' gate.
    async fn account_has_code(&self, _account: Address) -> Result<bool, String> {
        self.0.clone().map(|()| false)
    }
}

/// One CreditUsed log awaiting settlement.
#[derive(Debug, Clone)]
struct Candidate {
    block_number: i64,
    log_index: i32,
    salt: String,
    sender: String,
    value_wei: String,
    tx_hash: String,
    /// The authorization's: the wallet that pays, its state and its charge.
    address: String,
    status: String,
    usd_cents: i64,
    /// Whether its alert is queued ([`Credits::tell_unpaid`]).
    told: bool,
}

/// A log's `(block, log index)`.
pub type LogKey = (i64, i32);

/// The logs of chain `$1` and manager `$2` not settled yet that `filter`
/// keeps, in log order.
fn candidates_sql(filter: &str) -> String {
    format!(
        "SELECT u.block_number, u.log_index, u.salt, u.sender, u.value_wei::text AS value_wei, u.tx_hash, \
                a.address, a.status, a.usd_cents, \
                EXISTS (SELECT 1 FROM credits.alerts t WHERE t.kind = '{told}' \
                        AND t.dedupe_key = concat_ws(':', u.chain_id, u.block_number, u.log_index)) AS told \
         FROM credits.usages u \
         JOIN credits.authorizations a ON a.id = u.salt \
         LEFT JOIN credits.usage_settlements s ON s.chain_id = u.chain_id AND s.block_number = u.block_number AND s.log_index = u.log_index \
         WHERE u.chain_id = $1 AND u.contract = $2 AND s.chain_id IS NULL AND {filter} \
         ORDER BY u.block_number, u.log_index",
        told = alerts::UNPAID_CONSUMPTION
    )
}

/// What one fold settles.
#[derive(Debug, Clone, Copy)]
pub struct Fold<'a> {
    /// The logs earlier folds left unsettled, in log order: those at or below
    /// `since` are read by their key.
    pub owed: &'a [LogKey],
    /// Every log of `(since, through]`.
    pub since: i64,
    pub through: i64,
    /// Whether the headroom earlier folds left unpaid is retried too.
    pub headroom: bool,
}

/// Settles the logs of `(since, through]` not yet settled, in log order;
/// every attempt is reported, a refused debit with `consumed: false`. The
/// full pass (`since < 0`) then retries the headroom debits still unpaid
/// ([`Pass::settle_unpaid_headroom`]), as every pass of the index does.
pub async fn settle(
    credits: &Credits,
    chain_id: i64,
    contract: &str,
    since: i64,
    through: i64,
) -> Result<Vec<CreditUsageDiff>, ApiError> {
    let fold = Fold {
        owed: &[],
        since,
        through,
        headroom: since < 0,
    };
    settle_fenced(credits, chain_id, contract, fold, None)
        .await
        .map(|settled| settled.diffs)
}

/// What one fold did.
#[derive(Debug, Default)]
pub struct Settled {
    pub diffs: Vec<CreditUsageDiff>,
    /// The logs it left unsettled, in log order: refused, or waiting behind
    /// one that was.
    pub unsettled: Vec<LogKey>,
}

/// [`settle`] for the usage index's leased pass: each log's transaction checks
/// `fence` before it commits, so a pass still running after another process
/// took the lease settles nothing more and ends at its first refused log.
///
/// A wallet's debits are made in log order, its headroom last: once the
/// balance refuses one, the later ones of that wallet wait for the next pass
/// and cost this one no transaction.
pub async fn settle_fenced(
    credits: &Credits,
    chain_id: i64,
    contract: &str,
    fold: Fold<'_>,
    fence: Option<&crate::jobs::Fence>,
) -> Result<Settled, ApiError> {
    let mut out = Settled::default();
    // Only the headroom an earlier pass left unpaid is retried, not what this
    // pass's own logs are about to leave.
    let started: Option<chrono::NaiveDateTime> = if fold.headroom {
        Some(
            sqlx::query_scalar("SELECT timezone('UTC', now())")
                .fetch_one(&credits.pool)
                .await?,
        )
    } else {
        None
    };
    let mut pass = Pass {
        credits,
        chain_id,
        contract,
        fence,
        short: HashSet::new(),
        used: HashSet::new(),
    };
    let below = fold.owed.partition_point(|(block, _)| *block <= fold.since);
    let owed_sql = candidates_sql(
        "(u.block_number, u.log_index) IN (SELECT * FROM unnest($3::bigint[], $4::int[]))",
    );
    for keys in fold.owed[..below].chunks(SETTLE_BATCH.into()) {
        let (blocks, logs): (Vec<i64>, Vec<i32>) = keys.iter().copied().unzip();
        let rows = sqlx::query(sqlx::AssertSqlSafe(owed_sql.as_str()))
            .bind(chain_id)
            .bind(contract)
            .bind(blocks)
            .bind(logs)
            .fetch_all(&credits.pool)
            .await?;
        pass.settle_rows(rows, &mut out).await?;
    }
    let range_sql = candidates_sql(
        "u.block_number > $3 AND u.block_number <= $4 AND (u.block_number, u.log_index) > ($5, $6)",
    ) + " LIMIT $7";
    let mut after: LogKey = (-1, -1);
    loop {
        let rows = sqlx::query(sqlx::AssertSqlSafe(range_sql.as_str()))
            .bind(chain_id)
            .bind(contract)
            .bind(fold.since)
            .bind(fold.through)
            .bind(after.0)
            .bind(after.1)
            .bind(i64::from(SETTLE_BATCH))
            .fetch_all(&credits.pool)
            .await?;
        let n = rows.len();
        if let Some(last) = rows.last() {
            after = (last.get("block_number"), last.get("log_index"));
        }
        pass.settle_rows(rows, &mut out).await?;
        if n < usize::from(SETTLE_BATCH) {
            break;
        }
    }
    // The headroom of purchases already settled comes after the logs: a
    // purchase's charge comes before any headroom.
    if let Some(started) = started {
        out.diffs
            .extend(pass.settle_unpaid_headroom(fold.through, started).await?);
    }
    Ok(out)
}

/// One fold in progress.
struct Pass<'a> {
    credits: &'a Credits,
    chain_id: i64,
    contract: &'a str,
    fence: Option<&'a crate::jobs::Fence>,
    /// The wallets whose balance refused a debit.
    short: HashSet<String>,
    /// The credits with an earlier log in this fold, settled or not.
    used: HashSet<String>,
}

impl Pass<'_> {
    async fn settle_rows(
        &mut self,
        rows: Vec<sqlx::postgres::PgRow>,
        out: &mut Settled,
    ) -> Result<(), ApiError> {
        for row in rows {
            let c = Candidate {
                block_number: row.get("block_number"),
                log_index: row.get("log_index"),
                salt: row.get("salt"),
                sender: row.get("sender"),
                value_wei: row.get("value_wei"),
                tx_hash: row.get("tx_hash"),
                address: row.get("address"),
                status: row.get("status"),
                usd_cents: row.get("usd_cents"),
                told: row.get("told"),
            };
            let diff = if self.short.contains(&c.address) {
                self.wait(&c).await
            } else {
                self.credits
                    .settle_usage(
                        self.chain_id,
                        self.contract,
                        &c,
                        self.fence,
                        &mut self.short,
                    )
                    .await?
            };
            if !diff.consumed {
                out.unsettled.push((c.block_number, c.log_index));
            }
            self.used.insert(c.salt);
            out.diffs.push(diff);
        }
        Ok(())
    }

    /// Leaves `c` behind the debit its wallet's balance refused. The first use
    /// of a credit is told to the operator once, by the first pass that can
    /// queue it; a later use when its own debit is refused.
    async fn wait(&self, c: &Candidate) -> CreditUsageDiff {
        let first_use = c.status != "consumed" && !self.used.contains(&c.salt);
        if first_use && !c.told {
            self.credits
                .tell_unpaid(
                    self.chain_id,
                    c,
                    &c.status,
                    "purchase",
                    &UsdCents::new(c.usd_cents).credits_ceil().to_string(),
                    "an earlier debit of its wallet was refused",
                )
                .await;
        }
        CreditUsageDiff {
            credit_id: c.salt.clone(),
            address: c.address.clone(),
            debited: "0".into(),
            consumed: false,
            replayed: false,
            new_balance: String::new(),
            kind: DEFERRED.to_string(),
        }
    }

    /// Retries the headroom debits of purchases settled before `before` that
    /// earlier passes left unpaid: each in its own transaction, with the
    /// settlement row locked, under the key the first attempt used, so two
    /// passes debit once. A debit that lands moves the row's `unpaid_credits`
    /// into its `debited_credits`; one the wallet still cannot cover changes
    /// nothing and is reported with `consumed: false`, as those behind it are.
    async fn settle_unpaid_headroom(
        &mut self,
        through: i64,
        before: chrono::NaiveDateTime,
    ) -> Result<Vec<CreditUsageDiff>, ApiError> {
        let mut out = Vec::new();
        let (mut after_block, mut after_log) = (-1i64, -1i32);
        loop {
            let rows: Vec<(i64, i32, String, String, String)> = sqlx::query_as(UNPAID_HEADROOM_SQL)
                .bind(self.chain_id)
                .bind(self.contract)
                .bind(through)
                .bind(after_block)
                .bind(after_log)
                .bind(i64::from(SETTLE_BATCH))
                .bind(before)
                .fetch_all(&self.credits.pool)
                .await?;
            let n = rows.len();
            for (block_number, log_index, salt, address, unpaid) in rows {
                (after_block, after_log) = (block_number, log_index);
                let diff = if self.short.contains(&address) {
                    Some(unpaid_headroom(salt, address, unpaid))
                } else {
                    self.credits
                        .settle_headroom(
                            self.chain_id,
                            block_number,
                            log_index,
                            self.fence,
                            &mut self.short,
                        )
                        .await?
                };
                out.extend(diff);
            }
            if n < usize::from(SETTLE_BATCH) {
                return Ok(out);
            }
        }
    }
}

/// What a headroom debit that was not made reports.
fn unpaid_headroom(credit_id: String, address: String, unpaid: String) -> CreditUsageDiff {
    CreditUsageDiff {
        credit_id,
        address,
        debited: unpaid,
        consumed: false,
        replayed: false,
        new_balance: String::new(),
        kind: HEADROOM.to_string(),
    }
}

/// Whole credits a remainder of `value_wei` costs at the credit's oracle
/// rate: USD cents rounded up, then up to a whole credit; a positive
/// remainder below a cent (the rate conversion floors at a USD-wei) still
/// costs one, so no spend settles free. `None` for a row without a rate (a
/// pre-protocol pledge, never spendable on chain).
pub fn remainder_credits(
    value_wei: &str,
    oracle_rate: Option<&str>,
    oracle_decimals: Option<i16>,
) -> Option<i64> {
    let rate = ManaUsdRate::new(
        U256::from_str_radix(oracle_rate?, 10).ok()?,
        u8::try_from(oracle_decimals?).ok()?,
    )?;
    let value = ManaWei::new(U256::from_str_radix(value_wei, 10).ok()?);
    Some(match value.usd_cents_ceil(rate)?.charge_for_quote() {
        Some(charge) => charge.credits_ceil(),
        None => i64::from(!value.is_zero()),
    })
}

/// Whole credits a credit's first use costs on top of its purchase's charge:
/// the part of `value_wei` above `purchase_wei`, the purchase's share of the
/// signed `amount_wei` as stored when the credit was signed
/// (`CreditSizing::purchase_share`), priced as [`remainder_credits`] prices a
/// later use, so headroom costs the same in whichever log it is spent. The
/// consumption counts up to `amount_wei`, so a credit signed without headroom
/// (its share is its whole value) adds nothing whatever the log says. A row
/// without a share (signed before the column, or by a build that does not
/// write it) adds nothing either: the flat charge, never above the quote.
/// `None` when a part above the share cannot be priced (no rate on the row,
/// or a value that does not parse or overflows).
pub fn first_use_excess_credits(
    value_wei: &str,
    amount_wei: &str,
    purchase_wei: Option<&str>,
    oracle_rate: Option<&str>,
    oracle_decimals: Option<i16>,
) -> Option<i64> {
    let Some(purchase_wei) = purchase_wei else {
        return Some(0);
    };
    let value = U256::from_str_radix(value_wei, 10).ok()?;
    let signed = U256::from_str_radix(amount_wei, 10).ok()?;
    let share = U256::from_str_radix(purchase_wei, 10).ok()?;
    let excess = value.min(signed).saturating_sub(share);
    if excess.is_zero() {
        return Some(0);
    }
    remainder_credits(&excess.to_string(), oracle_rate, oracle_decimals)
}

/// What prices the uses of one signed credit.
struct SignedCredit {
    usd_cents: i64,
    amount_wei: String,
    purchase_wei: Option<String>,
    oracle_rate: Option<String>,
    oracle_decimals: Option<i16>,
}

/// The columns of `credits.authorizations a` a [`SignedCredit`] is read from.
const SIGNED_CREDIT_COLUMNS: &str = "a.usd_cents, a.amount_wei::text AS amount_wei, a.purchase_wei::text AS purchase_wei, \
     a.oracle_rate::text AS oracle_rate, a.oracle_decimals";

/// The use a credit's purchase was settled on: whether it comes after the log
/// being priced (the index can find an earlier use late), and its MANA.
type SettledFirst = (bool, Option<String>);

impl SignedCredit {
    fn read(row: &sqlx::postgres::PgRow) -> Self {
        Self {
            usd_cents: row.get("usd_cents"),
            amount_wei: row.get("amount_wei"),
            purchase_wei: row.get("purchase_wei"),
            oracle_rate: row.get("oracle_rate"),
            oracle_decimals: row.get("oracle_decimals"),
        }
    }

    /// The purchase's own charge.
    fn charge(&self) -> i64 {
        UsdCents::new(self.usd_cents).credits_ceil()
    }

    /// [`first_use_excess_credits`]: a debit of its own, after the charge.
    fn excess(&self, value_wei: &str) -> Option<i64> {
        first_use_excess_credits(
            value_wei,
            &self.amount_wei,
            self.purchase_wei.as_deref(),
            self.oracle_rate.as_deref(),
            self.oracle_decimals,
        )
    }

    /// What a use costs once the purchase is settled.
    fn remainder(&self, value_wei: &str, settled: &SettledFirst) -> Option<i64> {
        let rest = |value: &str| {
            remainder_credits(value, self.oracle_rate.as_deref(), self.oracle_decimals)
        };
        match settled {
            // The later use paid as the purchase. It owes its price as a
            // remainder, less the headroom it was debited, and this one its
            // own headroom.
            (true, Some(later)) => self
                .excess(value_wei)
                .zip(rest(later))
                .zip(self.excess(later))
                .and_then(|((own, rest), counted)| own.checked_add(rest)?.checked_sub(counted)),
            _ => rest(value_wei),
        }
    }
}

/// The uses of `$1`'s credits not settled yet, in log order per credit, of the
/// manager the index of chain `$2` folds, beside the headroom its settled
/// purchases still owe. A log of another manager is not read: no fold debits it.
fn owed_sql() -> String {
    format!(
        "WITH manager AS (SELECT chain_id, contract FROM credits.usage_index_cursor WHERE chain_id = $2), \
         headroom AS ( \
             SELECT COALESCE(ceil(sum(s.unpaid_credits)), 0)::bigint AS credits \
             FROM manager m \
             JOIN credits.usage_settlements s ON s.chain_id = m.chain_id AND s.unpaid_credits IS NOT NULL AND s.address = $1 \
             JOIN credits.usages u ON u.chain_id = s.chain_id AND u.block_number = s.block_number AND u.log_index = s.log_index \
              AND u.contract = m.contract \
         ), used AS ( \
             SELECT a.id, a.status IN {live} AS held, {SIGNED_CREDIT_COLUMNS}, \
                    u.block_number, u.log_index, u.value_wei::text AS value_wei, f.later, f.first_wei \
             FROM manager m \
             JOIN credits.authorizations a ON a.address = $1 \
             JOIN credits.usages u ON u.salt = a.id AND u.chain_id = m.chain_id AND u.contract = m.contract \
             LEFT JOIN LATERAL ( \
                 SELECT (s.block_number, s.log_index) > (u.block_number, u.log_index) AS later, p.value_wei::text AS first_wei \
                 FROM credits.usage_settlements s \
                 LEFT JOIN credits.usages p USING (chain_id, block_number, log_index) \
                 WHERE s.authorization_id = a.id ORDER BY s.block_number, s.log_index LIMIT 1 \
             ) f ON TRUE \
             WHERE NOT EXISTS (SELECT 1 FROM credits.usage_settlements s \
                               WHERE s.chain_id = u.chain_id AND s.block_number = u.block_number AND s.log_index = u.log_index) \
         ) \
         SELECT h.credits AS headroom, used.* FROM headroom h LEFT JOIN used ON TRUE \
         ORDER BY used.id, used.block_number, used.log_index",
        live = super::authorize::LIVE_STATUSES
    )
}

/// The cents of the debits `address` owes for uses the index of `chain` has
/// read, beyond what its live pledges hold for them: the next passes make
/// them, so they are not the wallet's to spend. Priced as
/// [`Credits::settle_usage`] debits them; one it cannot price costs nothing
/// there either. 0 without an index, and never above `i64::MAX`.
pub(super) async fn owed_cents(
    conn: &mut sqlx::PgConnection,
    chain: Option<i64>,
    address: &str,
) -> Result<i64, ApiError> {
    let Some(chain) = chain else {
        return Ok(0);
    };
    let rows = sqlx::query(sqlx::AssertSqlSafe(owed_sql()))
        .bind(address)
        .bind(chain)
        .fetch_all(conn)
        .await?;
    let mut credits = rows
        .first()
        .map_or(0, |row| i128::from(row.get::<i64, _>("headroom")));
    let mut held = 0i128;
    let mut previous: Option<String> = None;
    for row in rows {
        let Some(id) = row.get::<Option<String>, _>("id") else {
            break;
        };
        let credit = SignedCredit::read(&row);
        let value: String = row.get("value_wei");
        let settled = if previous.as_ref() == Some(&id) {
            // Behind an unsettled use, which is settled before it.
            Some((false, None))
        } else {
            row.get::<Option<bool>, _>("later")
                .map(|later| (later, row.get("first_wei")))
        };
        credits += match settled {
            Some(settled) => i128::from(credit.remainder(&value, &settled).unwrap_or(0)),
            None => {
                if row.get::<bool, _>("held") {
                    held += i128::from(credit.usd_cents);
                }
                i128::from(credit.charge()) + i128::from(credit.excess(&value).unwrap_or(0))
            }
        };
        previous = Some(id);
    }
    let owed = (credits * i128::from(UsdCents::CENTS_PER_CREDIT) - held).max(0);
    Ok(i64::try_from(owed).unwrap_or(i64::MAX))
}

/// The ledger key of the headroom a first use consumed, beside its
/// purchase's (`tx_ref`, `credit-used:<salt>`).
fn headroom_key(tx_ref: &str) -> String {
    format!("{tx_ref}:headroom")
}

/// The kind a retried headroom debit reports ([`Pass::settle_unpaid_headroom`]).
pub const HEADROOM: &str = "headroom";

/// The purchases of `contract` at or below `through`, settled before `$7`,
/// whose first use still owes headroom, in log order after `($4, $5)`: the
/// partial `usage_settlements_unpaid_idx` holds only those rows.
const UNPAID_HEADROOM_SQL: &str = "SELECT s.block_number, s.log_index, s.authorization_id, s.address, s.unpaid_credits::text AS unpaid \
     FROM credits.usage_settlements s \
     JOIN credits.usages u ON u.chain_id = s.chain_id AND u.block_number = s.block_number AND u.log_index = s.log_index \
     WHERE s.unpaid_credits IS NOT NULL AND s.chain_id = $1 AND u.contract = $2 AND s.block_number <= $3 \
       AND (s.block_number, s.log_index) > ($4, $5) AND s.settled_at < $7 \
     ORDER BY s.block_number, s.log_index \
     LIMIT $6";

/// The kind of a log left for later: the balance refused an earlier debit of
/// its wallet, or an earlier use of its credit, which has to be the purchase,
/// is not settled yet.
pub const DEFERRED: &str = "deferred";

/// The kind of a credit spent through a NAME route that was not issued for
/// it: the chain does not bind a route to one credit, so a wallet that sends
/// `useCredits` itself may pay a route this node co-signed for its NAME
/// authorization with another credit of its own. The credit's cents are
/// debited as its purchase or remainder would be, but no item is reported
/// bought: no feed line, no purchase event, and an alert instead.
pub const NAME_ROUTE_OTHER_CREDIT: &str = "name_route_other_credit";

/// The kind of a credit spent on something other than what it was authorized
/// for. Today only a NAME's credit can be told: its route hands it out signed,
/// the chain does not bind it to that route, and a use of it with no
/// `Executed` of the NAME executor registered no NAME. Debited as its purchase
/// or remainder would be, with no feed line or purchase event, and an alert.
pub const SPENT_ELSEWHERE: &str = "spent_elsewhere";

/// The NAME executor's execution the CreditUsed log at `(block, log)` of
/// `tx` was spent in, if any: an indexed `Executed` before it in the same
/// `useCredits` (after it, the call's closing `CreditsUsed`). With the hash
/// of the call's data, whether the routes this node issued for that call
/// (stamped on the execution when it was indexed) name `$5` (the log's salt)
/// as their authorization, and their NAME.
const EXECUTION_SQL: &str = "SELECT e.data_hash, $5::text = ANY (e.route_authorizations) AS own, \
        e.route_name AS name \
     FROM credits.name_route_executions e \
     WHERE e.chain_id = $1 AND e.block_number = $2 AND e.manager = $3 AND e.tx_hash = $4 \
       AND e.log_index < $6 AND $6 < e.credits_used_log_index \
     ORDER BY e.log_index DESC LIMIT 1";

/// Whether the absence of an `Executed` proves that the credit `salt` was not
/// spent through its NAME route: the registry pairs an executor with this
/// manager, so the index asks for its logs, and no route this node issued for
/// the credit calls another one (an executor the registry listed before, whose
/// logs the index no longer reads). A purged route leaves it to the registry.
async fn routes_are_read(
    conn: &mut sqlx::PgConnection,
    chain_id: i64,
    contract: &str,
    salt: &str,
) -> Result<bool, ApiError> {
    let executor = u64::try_from(chain_id)
        .ok()
        .zip(Address::from_str(contract).ok())
        .and_then(|(chain, manager)| super::name_route::registry_executor(chain, manager));
    let Some(executor) = executor else {
        return Ok(false);
    };
    let another: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM credits.name_routes WHERE authorization_id = $1 AND target IS DISTINCT FROM $2)",
    )
    .bind(salt)
    .bind(format!("{executor:#x}"))
    .fetch_one(conn)
    .await?;
    Ok(!another)
}

/// One line of a settled credit, as its event reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct GroupLineCharge {
    position: i32,
    charged_cents: i64,
    trade_id: Option<String>,
}

/// A purchase's settled lines as credits-server reported them, one per
/// intent: each line's charged cents, its trade and its share of the MANA the
/// log moved, pro rata by cents, the rounding remainder to the largest line
/// (the first by position among equals). A credit without line rows (a
/// single-line reserve) is one line with its own cents and trade.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SettledLine {
    usd_cents: i64,
    trade_id: Option<String>,
    mana_settled_wei: String,
}

fn settled_lines(
    usd_cents: i64,
    trade_id: Option<&str>,
    lines: &[GroupLineCharge],
    value_wei: &str,
) -> Vec<SettledLine> {
    if lines.is_empty() {
        return vec![SettledLine {
            usd_cents,
            trade_id: trade_id.map(str::to_string),
            mana_settled_wei: value_wei.to_string(),
        }];
    }
    let total = U256::from_str_radix(value_wei, 10).unwrap_or_else(|_| {
        tracing::warn!(
            value_wei,
            "a settled credit's MANA is not a decimal number; its lines report 0"
        );
        U256::ZERO
    });
    let group_cents: i64 = lines.iter().map(|l| l.charged_cents.max(0)).sum();
    // total * cents / group as (total / group) * cents + (total % group) *
    // cents / group: neither product can overflow, since a line's cents are
    // at most the group's, whatever the total.
    let mut shares: Vec<U256> = lines
        .iter()
        .map(|l| match u64::try_from(group_cents) {
            Ok(group) if group > 0 => {
                let (group, cents) = (
                    U256::from(group),
                    U256::from(u64::try_from(l.charged_cents).unwrap_or(0)),
                );
                total / group * cents + total % group * cents / group
            }
            _ => U256::ZERO,
        })
        .collect();
    let allocated = shares.iter().fold(U256::ZERO, |sum, share| sum + *share);
    let largest = lines
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| {
            a.charged_cents
                .cmp(&b.charged_cents)
                .then(b.position.cmp(&a.position))
        })
        .map_or(0, |(i, _)| i);
    shares[largest] += total - allocated;
    lines
        .iter()
        .zip(shares)
        .map(|(line, share)| SettledLine {
            usd_cents: line.charged_cents,
            trade_id: line.trade_id.clone(),
            mana_settled_wei: share.to_string(),
        })
        .collect()
}

impl Credits {
    /// One retry of the headroom the purchase settled at `(block_number,
    /// log_index)` still owes; `None` when another pass paid it meanwhile.
    /// No hold ever covered the headroom, so the debit is measured against
    /// the balance net of the wallet's live pledges.
    async fn settle_headroom(
        &self,
        chain_id: i64,
        block_number: i64,
        log_index: i32,
        fence: Option<&crate::jobs::Fence>,
        short: &mut HashSet<String>,
    ) -> Result<Option<CreditUsageDiff>, ApiError> {
        let mut tx = self.pool.begin().await?;
        let row: Option<(String, String, String, Option<String>)> = sqlx::query_as(
            "SELECT authorization_id, address, tx_ref, unpaid_credits::text FROM credits.usage_settlements \
             WHERE chain_id = $1 AND block_number = $2 AND log_index = $3 FOR UPDATE",
        )
        .bind(chain_id)
        .bind(block_number)
        .bind(log_index)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((salt, address, tx_ref, Some(unpaid))) = row else {
            tx.rollback().await?;
            return Ok(None);
        };
        let key = headroom_key(&tx_ref);
        let spent = match self
            .settle_in_tx(&mut tx, &address, &unpaid, &key, Some(&key), false)
            .await
        {
            Ok(spent) => spent,
            Err(ApiError::Database(e)) => return Err(ApiError::Database(e)),
            Err(e) => {
                tx.rollback().await?;
                // The first refusal queued the alert and logged the error.
                tracing::debug!(credit = %salt, %address, credits = %unpaid, error = %e, "credit-used headroom debit refused again: the wallet still cannot cover what its credit's first use consumed above the purchase");
                if matches!(e, ApiError::PaymentRequired(_)) {
                    short.insert(address.clone());
                }
                return Ok(Some(unpaid_headroom(salt, address, unpaid)));
            }
        };
        sqlx::query(
            "UPDATE credits.usage_settlements SET debited_credits = debited_credits + unpaid_credits, unpaid_credits = NULL \
             WHERE chain_id = $1 AND block_number = $2 AND log_index = $3",
        )
        .bind(chain_id)
        .bind(block_number)
        .bind(log_index)
        .execute(&mut *tx)
        .await?;
        if let Some(fence) = fence {
            fence
                .check(&mut tx)
                .await
                .map_err(|refused| match refused {
                    crate::jobs::FenceError::Database(e) => ApiError::from(e),
                    fenced => ApiError::conflict(fenced.to_string()),
                })?;
        }
        tx.commit().await?;
        tracing::info!(credit = %salt, %address, credits = %unpaid, "credits-settlement: the headroom a credit's first use consumed is now debited");
        Ok(Some(CreditUsageDiff {
            credit_id: salt,
            address,
            debited: unpaid,
            consumed: true,
            replayed: spent.replayed,
            new_balance: spent.available,
            kind: HEADROOM.to_string(),
        }))
    }

    /// One log's settlement in one transaction: the wallet row and then the
    /// authorization row are locked, in a reservation's order, the kind
    /// decided from the settlements already recorded, the debit made under an
    /// idempotency key, the status flipped to `consumed`, the
    /// settlement row inserted and the revocation queued. A concurrent
    /// pass loses on the settlement PK and moves nothing. A first use that
    /// consumed headroom debits it after the charge, behind a savepoint: a
    /// wallet that cannot cover it still pays and settles the purchase, and
    /// the row keeps the part as `unpaid_credits`. A charge the balance refuses
    /// adds the wallet to `short` and writes nothing but the alert of the
    /// first refusal.
    async fn settle_usage(
        &self,
        chain_id: i64,
        contract: &str,
        c: &Candidate,
        fence: Option<&crate::jobs::Fence>,
        short: &mut HashSet<String>,
    ) -> Result<CreditUsageDiff, ApiError> {
        let mut tx = self.pool.begin().await?;
        // The settlement facts are read in their own statements once the locks
        // are held, at a pinned READ COMMITTED: a statement that waited for
        // a lock still reads from the snapshot it started with, so a count
        // taken alongside the lock could miss the settlement the previous
        // holder just committed, and two passes would both settle a purchase.
        sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "SELECT 1 FROM credits.wallets WHERE address = \
                 (SELECT address FROM credits.authorizations WHERE id = $1) FOR UPDATE",
        )
        .bind(&c.salt)
        .execute(&mut *tx)
        .await?;
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT a.address, {SIGNED_CREDIT_COLUMNS}, a.credit_hash, a.status, a.trade_id \
             FROM credits.authorizations a WHERE a.id = $1 FOR UPDATE"
        )))
        .bind(&c.salt)
        .fetch_one(&mut *tx)
        .await?;
        let address: String = row.get("address");
        let signed = SignedCredit::read(&row);
        let usd_cents = signed.usd_cents;
        let credit_hash: Option<String> = row.get("credit_hash");
        // Released or expired: its hold no longer counted against the balance.
        let status: String = row.get("status");
        let recovered = matches!(status.as_str(), "released" | "expired");
        // A later log of an already consumed credit (a remainder) moves no pledge.
        let newly_consumed = status != "consumed";
        let trade_id: Option<String> = row.get("trade_id");
        // Another pass settled this log while this one waited for the locks.
        if let Some(recorded) = sqlx::query(
            "SELECT kind, debited_credits::text AS debited FROM credits.usage_settlements \
             WHERE chain_id = $1 AND block_number = $2 AND log_index = $3",
        )
        .bind(chain_id)
        .bind(c.block_number)
        .bind(c.log_index)
        .fetch_optional(&mut *tx)
        .await?
        {
            tx.rollback().await?;
            return Ok(CreditUsageDiff {
                credit_id: c.salt.clone(),
                address,
                debited: recorded.get("debited"),
                consumed: true,
                replayed: true,
                new_balance: String::new(),
                kind: recorded.get("kind"),
            });
        }
        // A credit's purchase is its first use: a log waits while an earlier
        // log of its salt is unsettled, whichever pass reached it first, and
        // the pass that covers the earlier one settles both in order.
        let earlier_unsettled: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM credits.usages u \
                 WHERE u.salt = $1 AND u.chain_id = $2 AND u.contract = $3 \
                   AND (u.block_number, u.log_index) < ($4, $5) \
                   AND NOT EXISTS (SELECT 1 FROM credits.usage_settlements s \
                                   WHERE s.chain_id = u.chain_id AND s.block_number = u.block_number \
                                     AND s.log_index = u.log_index))",
        )
        .bind(&c.salt)
        .bind(chain_id)
        .bind(contract)
        .bind(c.block_number)
        .bind(c.log_index)
        .fetch_one(&mut *tx)
        .await?;
        if earlier_unsettled {
            tx.rollback().await?;
            return Ok(CreditUsageDiff {
                credit_id: c.salt.clone(),
                address,
                debited: "0".into(),
                consumed: false,
                replayed: false,
                new_balance: String::new(),
                kind: DEFERRED.to_string(),
            });
        }
        let settled: Option<SettledFirst> = sqlx::query_as(
            "SELECT (s.block_number, s.log_index) > ($2, $3), u.value_wei::text \
             FROM credits.usage_settlements s \
             LEFT JOIN credits.usages u USING (chain_id, block_number, log_index) \
             WHERE s.authorization_id = $1 ORDER BY s.block_number, s.log_index LIMIT 1",
        )
        .bind(&c.salt)
        .bind(c.block_number)
        .bind(c.log_index)
        .fetch_optional(&mut *tx)
        .await?;
        let line_rows = sqlx::query(
            "SELECT position, charged_cents, trade_id, sale_kind, registered_name FROM credits.authorization_lines \
             WHERE authorization_id = $1 ORDER BY position",
        )
        .bind(&c.salt)
        .fetch_all(&mut *tx)
        .await?;
        let lines: Vec<GroupLineCharge> = line_rows
            .iter()
            .map(|r| GroupLineCharge {
                position: r.get("position"),
                charged_cents: r.get("charged_cents"),
                trade_id: r.get("trade_id"),
            })
            .collect();
        // The NAME the credit was authorized for, when it is a NAME's.
        let for_name: Option<Option<String>> = line_rows
            .iter()
            .find(|r| r.get::<String, _>("sale_kind") == "primary_name_registration")
            .map(|r| r.get("registered_name"));
        if c.sender != address {
            tracing::warn!(credit = %c.salt, %address, sender = %c.sender, "credits-settlement: a credit this node signed for one wallet was used by another; debiting the signer's wallet");
        }
        let (paid_as, credits, headroom) = if let Some(settled) = &settled {
            match signed.remainder(&c.value_wei, settled) {
                Some(credits) => ("remainder", credits, 0),
                None => {
                    tracing::error!(credit = %c.salt, value = %c.value_wei, "credits-settlement: a remainder was spent on a credit without an oracle rate; nothing to price it with");
                    ("remainder", 0, 0)
                }
            }
        } else {
            let headroom = match signed.excess(&c.value_wei) {
                Some(credits) => credits,
                None => {
                    tracing::error!(credit = %c.salt, value = %c.value_wei, signed = %signed.amount_wei, purchase = ?signed.purchase_wei, "credits-settlement: a first use consumed more than its purchase's share and it cannot be priced (no oracle rate, or a value out of range); the charge alone is debited");
                    0
                }
            };
            ("purchase", signed.charge(), headroom)
        };
        let amount = credits.to_string();
        let key = if paid_as == "purchase" {
            format!("credit-used:{}", c.salt)
        } else {
            format!("credit-used:{}:{}:{}", c.salt, c.block_number, c.log_index)
        };
        // Spent through a NAME route issued for another authorization, or by
        // no route of this node's: debited as `paid_as`, recorded as what it is.
        let route: Option<(String, bool, Option<String>)> = sqlx::query_as(EXECUTION_SQL)
            .bind(chain_id)
            .bind(c.block_number)
            .bind(contract)
            .bind(&c.tx_hash)
            .bind(&c.salt)
            .bind(c.log_index)
            .fetch_optional(&mut *tx)
            .await?;
        // A NAME's credit used by no route at all paid for something else.
        let elsewhere = match for_name {
            Some(name)
                if route.is_none()
                    && routes_are_read(&mut tx, chain_id, contract, &c.salt).await? =>
            {
                Some(name)
            }
            _ => None,
        };
        let other_credit = route.filter(|(_, own, _)| !own);
        let kind = if other_credit.is_some() {
            NAME_ROUTE_OTHER_CREDIT
        } else if elsewhere.is_some() {
            SPENT_ELSEWHERE
        } else {
            paid_as
        };
        // A credit's first use pays with the price it held; a remainder, or a
        // use after the hold ended, holds nothing.
        let was_held = settled.is_none() && newly_consumed && !recovered;
        let spent = match self
            .settle_in_tx(&mut tx, &address, &amount, &key, Some(&key), was_held)
            .await
        {
            Ok(spent) => spent,
            Err(ApiError::Database(e)) => return Err(ApiError::Database(e)),
            Err(e) => {
                tx.rollback().await?;
                if matches!(e, ApiError::PaymentRequired(_)) {
                    short.insert(address.clone());
                }
                self.tell_unpaid(chain_id, c, &status, kind, &amount, &e.to_string())
                    .await;
                return Ok(CreditUsageDiff {
                    credit_id: c.salt.clone(),
                    address,
                    debited: amount,
                    consumed: false,
                    replayed: false,
                    new_balance: String::new(),
                    kind: kind.to_string(),
                });
            }
        };
        // Before the headroom's debit, which leaves the live pledges covered:
        // this one has just been paid.
        sqlx::query("UPDATE credits.authorizations SET status = 'consumed', consumed_at = COALESCE(consumed_at, $2) WHERE id = $1")
            .bind(&c.salt)
            .bind(now())
            .execute(&mut *tx)
            .await?;
        // The hold covered the charge alone, so the headroom is tried behind
        // a savepoint, as a debit without a hold (measured against the balance
        // net of the wallet's live pledges, whatever the charge was measured
        // against): refused, it takes back only its own claim, the charge
        // and the settlement stand, and the row carries what is still owed.
        let mut spent = spent;
        let mut unpaid: Option<String> = None;
        let mut amount = amount;
        if headroom > 0 {
            let owed = headroom.to_string();
            let key = headroom_key(&key);
            let mut savepoint = sqlx::Acquire::begin(&mut *tx).await?;
            match self
                .settle_in_tx(&mut savepoint, &address, &owed, &key, Some(&key), false)
                .await
            {
                Ok(paid) => {
                    savepoint.commit().await?;
                    amount = credits.saturating_add(headroom).to_string();
                    spent.available = paid.available;
                }
                Err(ApiError::Database(e)) => return Err(ApiError::Database(e)),
                Err(e) => {
                    savepoint.rollback().await?;
                    tracing::error!(credit = %c.salt, %address, kind, credits = %owed, error = %e, "credit-used headroom debit FAILED: the purchase's charge is debited, but the wallet cannot cover what the use consumed above it; every later index pass retries it");
                    alerts::record(
                        &mut tx,
                        alerts::UNPAID_CONSUMPTION,
                        &format!("{chain_id}:{}:{}:headroom", c.block_number, c.log_index),
                        serde_json::json!({
                            "salt": c.salt, "address": address, "status": status, "kind": kind,
                            "debitedCredits": owed, "chargedCredits": amount, "headroom": true,
                            "txHash": c.tx_hash, "valueWei": c.value_wei,
                        }),
                    )
                    .await?;
                    unpaid = Some(owed);
                }
            }
        }
        sqlx::query(
            "INSERT INTO credits.usage_settlements (chain_id, block_number, log_index, authorization_id, address, kind, value_wei, debited_credits, tx_ref, route_name, unpaid_credits) \
             VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, $9, $10, $11::numeric)",
        )
        .bind(chain_id)
        .bind(c.block_number)
        .bind(c.log_index)
        .bind(&c.salt)
        .bind(&address)
        .bind(kind)
        .bind(&c.value_wei)
        .bind(&amount)
        .bind(&key)
        .bind(other_credit.as_ref().and_then(|(_, _, name)| name.as_deref()))
        .bind(unpaid.as_deref())
        .execute(&mut *tx)
        .await?;
        if let Some((data_hash, _, name)) = &other_credit {
            tracing::warn!(credit = %c.salt, %address, tx = %c.tx_hash, %data_hash, name = ?name, "credits-settlement: a credit was spent through a NAME route not issued for it; debited, not reported as bought");
            alerts::record(
                &mut tx,
                alerts::NAME_ROUTE_OTHER_CREDIT,
                &format!("{chain_id}:{}:{}", c.block_number, c.log_index),
                serde_json::json!({
                    "salt": c.salt, "address": address, "txHash": c.tx_hash, "dataHash": data_hash,
                    "name": name, "debitedCredits": amount, "valueWei": c.value_wei,
                }),
            )
            .await?;
        }
        if let Some(name) = &elsewhere {
            // Its route may have been paid first, whatever that use settled
            // as: the purchase, or a remainder when another use came before.
            let name_bought: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM credits.usage_settlements \
                 WHERE authorization_id = $1 AND kind IN ('purchase', 'remainder'))",
            )
            .bind(&c.salt)
            .fetch_one(&mut *tx)
            .await?;
            tracing::warn!(credit = %c.salt, %address, tx = %c.tx_hash, name = ?name, "credits-settlement: a NAME's credit was spent on something else; debited, not reported as bought");
            alerts::record(
                &mut tx,
                alerts::SPENT_ELSEWHERE,
                &format!("{chain_id}:{}:{}", c.block_number, c.log_index),
                serde_json::json!({
                    "salt": c.salt, "address": address, "txHash": c.tx_hash,
                    "name": name, "nameBought": name_bought, "debitedCredits": amount,
                    "valueWei": c.value_wei,
                }),
            )
            .await?;
        }
        if let Some(hash) = credit_hash {
            enqueue_revocation(&mut tx, &hash, &c.salt, chain_id, contract, "consumed").await?;
        }
        if recovered {
            alerts::record(
                &mut tx,
                alerts::RECOVERED_CONSUMPTION,
                &c.salt,
                serde_json::json!({
                    "salt": c.salt, "address": address, "status": status, "usdCents": usd_cents,
                    "debitedCredits": amount, "txHash": c.tx_hash, "valueWei": c.value_wei,
                }),
            )
            .await?;
        }
        alerts::record_cap_near_limit(&mut tx, &c.salt, &c.tx_hash).await?;
        // The feed's line, once: a replayed debit was reported when recorded.
        if kind == "purchase" && !spent.replayed {
            alerts::record_purchase_settled(
                &mut tx,
                &c.salt,
                chain_id,
                &c.tx_hash,
                &c.value_wei,
                recovered,
            )
            .await?;
        }
        // Last before the commit: a pass whose lease another process took
        // moves no ledger row.
        if let Some(fence) = fence {
            fence
                .check(&mut tx)
                .await
                .map_err(|refused| match refused {
                    crate::jobs::FenceError::Database(e) => ApiError::from(e),
                    fenced => ApiError::conflict(fenced.to_string()),
                })?;
        }
        tx.commit().await?;
        crate::jobs::notify(&self.pool, alerts::WAKE).await;
        // This pass inserted the log's settlement row (its key), so the log
        // and the pledge's move are counted once, after the commit.
        metrics::settlement(kind, recovered);
        if newly_consumed {
            metrics::pledges(metrics::Pledge::Consumed, 1);
        }
        // The settlement row's key makes this the one pass that recorded the
        // purchase, so it is reported once, after the commit: one event per
        // line, as credits-server reported one per intent. A purchase debit
        // the ledger already held (a replay: the purchase was recorded, and
        // reported, before this settlement row) is not reported again.
        if kind == "purchase" && !spent.replayed {
            for line in settled_lines(usd_cents, trade_id.as_deref(), &lines, &c.value_wei) {
                events::fire(
                    self.revenue_events(),
                    events::USD_PURCHASE_SETTLED,
                    events::purchase_settled(&events::PurchaseSettled {
                        salt: &c.salt,
                        user_address: &address,
                        usd_cents: line.usd_cents,
                        mana_settled_wei: &line.mana_settled_wei,
                        trade_id: line.trade_id.as_deref(),
                        tx_hash: &c.tx_hash,
                        recovered,
                    }),
                );
            }
        }
        Ok(CreditUsageDiff {
            credit_id: c.salt.clone(),
            address,
            debited: amount,
            consumed: true,
            replayed: spent.replayed,
            new_balance: spent.available,
            kind: kind.to_string(),
        })
    }

    /// The alert and the error of a use whose debit was not made, once per log
    /// however often the fold retries it. A failed insert is logged and the
    /// pass goes on.
    async fn tell_unpaid(
        &self,
        chain_id: i64,
        c: &Candidate,
        status: &str,
        kind: &str,
        credits: &str,
        reason: &str,
    ) {
        let queued = async {
            alerts::queue(
                &mut *self.pool.acquire().await?,
                alerts::UNPAID_CONSUMPTION,
                &format!("{chain_id}:{}:{}", c.block_number, c.log_index),
                serde_json::json!({
                    "salt": c.salt, "address": c.address, "status": status, "kind": kind,
                    "debitedCredits": credits, "txHash": c.tx_hash, "valueWei": c.value_wei,
                }),
            )
            .await
        }
        .await;
        match queued {
            Ok(false) => {
                tracing::debug!(credit = %c.salt, address = %c.address, kind, reason, "credit-used debit refused again: the wallet still cannot cover it");
            }
            first => {
                tracing::error!(credit = %c.salt, address = %c.address, kind, reason, "credit-used debit FAILED: the credit was used on chain but the wallet cannot cover it; every later index pass retries it");
                if let Err(error) = first {
                    tracing::error!(credit = %c.salt, %error, "queueing the unpaid-consumption alert failed");
                }
            }
        }
    }

    /// The lines of a group in request order (the batch echo, the history).
    pub async fn authorization_lines(
        &self,
        id: &str,
    ) -> Result<Vec<super::authorize::GroupLine>, ApiError> {
        let rows = sqlx::query(
            "SELECT quoted_cents, charged_cents, sale_kind, asset_kind, asset_chain_id, asset_contract, asset_item_id::text AS asset_item_id, \
                    asset_token_id::text AS asset_token_id, trade_id, contract_address, item_id, registered_name \
             FROM credits.authorization_lines WHERE authorization_id = $1 ORDER BY position",
        )
        .bind(id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| super::authorize::GroupLine {
                quoted_cents: r.get("quoted_cents"),
                charged_cents: r.get("charged_cents"),
                sale_kind: leak(r.get::<String, _>("sale_kind")),
                asset_kind: leak(r.get::<String, _>("asset_kind")),
                asset_chain_id: r.get("asset_chain_id"),
                asset_contract: r.get("asset_contract"),
                asset_item_id: r.get("asset_item_id"),
                asset_token_id: r.get("asset_token_id"),
                trade_id: r.get("trade_id"),
                contract_address: r.get("contract_address"),
                item_id: r.get("item_id"),
                registered_name: r.get("registered_name"),
            })
            .collect())
    }
}

/// The store's small closed vocabularies back to their static names.
fn leak(s: String) -> &'static str {
    match s.as_str() {
        "primary_mint" => "primary_mint",
        "primary_name_registration" => "primary_name_registration",
        "secondary" => "secondary",
        "publication_fee" => "publication_fee",
        "wearable" => "wearable",
        "emote" => "emote",
        "name" => "name",
        "collection" => "collection",
        _ => "other",
    }
}

/// Queue the hash once. Consumption supersedes an App Store refund
/// so reversing that refund cannot withdraw a required revocation.
pub async fn enqueue_revocation(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    credit_hash: &str,
    authorization_id: &str,
    chain_id: i64,
    contract: &str,
    reason: &str,
) -> Result<bool, ApiError> {
    let res = sqlx::query(
        "INSERT INTO credits.revocations (credit_hash, authorization_id, chain_id, contract, reason) VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (credit_hash) DO UPDATE SET reason = EXCLUDED.reason \
         WHERE EXCLUDED.reason = 'consumed' AND starts_with(credits.revocations.reason, $6)",
    )
    .bind(credit_hash)
    .bind(authorization_id)
    .bind(chain_id)
    .bind(contract)
    .bind(reason)
    .bind(super::iap::revocation_reason(""))
    .execute(&mut **tx)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// What one revocation pass did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RevocationOutcome {
    pub sent: usize,
    pub confirmed: usize,
    pub failed: usize,
    pub errors: usize,
    /// Recorded sends that can never mine, returned to `pending` to be signed again.
    pub released: usize,
    /// Rows with nothing to do yet: a send waiting for its receipt.
    pub waiting: usize,
    /// `pending` rows closed because their credit expired after they were queued.
    pub expired: usize,
}

impl RevocationOutcome {
    /// Every row the pass drove failed, as while the RPC is down. A recorded send the node
    /// refuses to take again (a revoker without funds) counts as waiting, not as failed.
    pub(super) fn all_failed(&self) -> bool {
        self.errors > 0
            && self.sent + self.confirmed + self.failed + self.released + self.waiting == 0
    }
}

/// One unfinished `credits.revocations` row as a pass read it.
#[derive(Debug, Clone)]
pub(super) struct RevocationRow {
    pub credit_hash: String,
    pub contract: String,
    pub status: String,
    pub tx_hash: Option<String>,
    pub signed_tx: Option<String>,
}

impl RevocationRow {
    fn from_row(r: &sqlx::postgres::PgRow) -> Self {
        Self {
            credit_hash: r.get("credit_hash"),
            contract: r.get("contract"),
            status: r.get("status"),
            tx_hash: r.get("tx_hash"),
            signed_tx: r.get("signed_tx"),
        }
    }
}

/// What one row's step did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RevocationStep {
    Sent,
    Confirmed,
    Failed,
    Error,
    Released,
    /// Nothing to do yet, or another pass moved the row first.
    Nothing,
}

/// How far the record step of a broadcast got.
const RECORD_NOT_REACHED: u8 = 0;
const RECORD_LOST: u8 = 1;
const RECORD_STORED: u8 = 2;

/// The `revokeCredits` sender: the revoker key over the credits chain.
pub struct Revoker {
    pub credits: Credits,
    pub signer: Arc<DirectSigner>,
    pub chain_id: i64,
    pub(super) handover_block: Option<i64>,
}

impl Revoker {
    /// `CREDITS_REVOKER_KEY_FILE` over the usage index's endpoint; the error
    /// names the variable, never the key.
    pub fn new(
        credits: Credits,
        chain: Arc<ChainComponent>,
        key: &str,
        chain_id: i64,
    ) -> Result<Self, String> {
        let signer = DirectSigner::new(
            chain,
            key,
            u64::try_from(chain_id).map_err(|_| format!("invalid chain id {chain_id}"))?,
            REVOCATION_GAS_CAP,
            Duration::from_secs(1),
            Duration::from_secs(60),
        )
        .map_err(|_| "invalid CREDITS_REVOKER_KEY: not a 32-byte secp256k1 key".to_string())?
        .with_nonce_lock(credits.pool.clone());
        Ok(Self {
            credits,
            signer: Arc::new(signer),
            chain_id,
            handover_block: None,
        })
    }

    /// One durable bounded sweep page: broadcast a `pending` row, poll a
    /// `sent` row; every chain call runs with no transaction open.
    pub async fn run_pass(&self, ctx: Option<&JobContext>) -> Result<RevocationOutcome, ApiError> {
        let mut outcome = RevocationOutcome::default();
        // Upkeep: its failure must not hold back the revocations that still count.
        match close_expired(&self.credits.pool, self.chain_id).await {
            Ok(closed) => {
                outcome.expired = closed;
                // Counted now: the pass can still fail, and these rows are not closed again.
                metrics::revocations_expired(closed);
            }
            Err(e) => tracing::warn!(error = %e, "closing expired credit revocations failed"),
        }
        let rows = revocation_batch(&self.credits.pool, self.chain_id).await?;
        if !rows.is_empty()
            && let Some(first) = self.handover_block
        {
            let bound = super::usage::cursor(&self.credits.pool, self.chain_id)
                .await?
                .is_some_and(|c| {
                    c.handover_block == Some(first)
                        && handover_manager(&c.contract)
                        && c.full_replay_started
                        && c.last_block >= first
                });
            if self.chain_id != super::usage::CHAIN_POLYGON || !bound {
                return Err(ApiError::Internal(
                    "revocation cursor does not match the manager handover".into(),
                ));
            }
        }
        for r in rows {
            if ctx.is_some_and(|c| c.is_cancelled()) {
                break;
            }
            match self.step(&RevocationRow::from_row(&r)).await? {
                RevocationStep::Sent => outcome.sent += 1,
                RevocationStep::Confirmed => outcome.confirmed += 1,
                RevocationStep::Failed => outcome.failed += 1,
                RevocationStep::Error => outcome.errors += 1,
                RevocationStep::Released => outcome.released += 1,
                RevocationStep::Nothing => outcome.waiting += 1,
            }
        }
        if let Some(ctx) = ctx {
            ctx.progress(format!(
                "revocations: {} sent, {} confirmed, {} failed, {} errors, {} released, {} expired",
                outcome.sent,
                outcome.confirmed,
                outcome.failed,
                outcome.errors,
                outcome.released,
                outcome.expired
            ));
        }
        Ok(outcome)
    }

    /// Drives one row from the state a pass read. Every write is fenced on
    /// that state (the status and, past `pending`, the recorded hash), so a
    /// pass working from a stale read changes nothing another pass moved.
    pub(super) async fn step(&self, row: &RevocationRow) -> Result<RevocationStep, ApiError> {
        // A queued row cannot select the manager on the other side of a handover.
        if handover_manager(&row.contract) != self.handover_block.is_some() {
            return Ok(RevocationStep::Nothing);
        }
        if row.status == "pending" {
            return self.broadcast(row).await;
        }
        let Some(hash) = row.tx_hash.as_deref() else {
            return Ok(RevocationStep::Nothing);
        };
        let settled = |moved: bool, step: RevocationStep| {
            if moved { step } else { RevocationStep::Nothing }
        };
        match self.signer.fetch_receipt_once(hash).await {
            Ok((ReceiptOutcome::Confirmed, _)) => Ok(settled(
                self.settle(&row.credit_hash, hash, "confirmed", None)
                    .await?,
                RevocationStep::Confirmed,
            )),
            Ok((ReceiptOutcome::Reverted, _)) => Ok(settled(
                self.settle(
                    &row.credit_hash,
                    hash,
                    "failed",
                    Some("revokeCredits reverted"),
                )
                .await?,
                RevocationStep::Failed,
            )),
            Ok((ReceiptOutcome::Pending, _)) => match row.signed_tx.as_deref() {
                Some(raw) => self.resend(&row.credit_hash, hash, raw).await,
                // A send recorded without its bytes is left to its receipt.
                None => Ok(RevocationStep::Nothing),
            },
            Err(e) => {
                self.note_sent_error(&row.credit_hash, hash, &e.to_string(), true)
                    .await?;
                Ok(RevocationStep::Error)
            }
        }
    }

    /// Signs `revokeCredits` and records it before it is sent: the record
    /// moves the row from `pending` to `sent` with the hash and the signed
    /// bytes, fenced on `pending`, so of two passes over the same row one
    /// records and sends and the other sends nothing.
    async fn broadcast(&self, row: &RevocationRow) -> Result<RevocationStep, ApiError> {
        let call = B256::from_str(&row.credit_hash)
            .map_err(|_| "credit hash is not bytes32".to_string())
            .and_then(|hash| {
                Address::from_str(&row.contract)
                    .map(|to| (to, revoke_calldata(hash)))
                    .map_err(|_| "manager is not an address".to_string())
            });
        let (to, data) = match call {
            Ok(call) => call,
            Err(e) => {
                self.note_pending_error(&row.credit_hash, &e).await?;
                return Ok(RevocationStep::Error);
            }
        };
        let stage = AtomicU8::new(RECORD_NOT_REACHED);
        let recorded = std::sync::OnceLock::<String>::new();
        let pool = &self.credits.pool;
        let credit_hash = row.credit_hash.as_str();
        let sent = self
            .signer
            .send_direct_call_recorded(to, data, |signed| {
                let (stage, recorded) = (&stage, &recorded);
                async move {
                    let stored = record_revocation_send(pool, credit_hash, &signed).await?;
                    if stored {
                        let _ = recorded.set(signed.hash.clone());
                    }
                    stage.store(
                        if stored { RECORD_STORED } else { RECORD_LOST },
                        Ordering::SeqCst,
                    );
                    if stored {
                        Ok(())
                    } else {
                        Err(SendError::Conflict(format!(
                            "revocation {credit_hash} is no longer pending; nothing was sent"
                        )))
                    }
                }
            })
            .await;
        match (sent, stage.load(Ordering::SeqCst)) {
            (Ok(_), _) => Ok(RevocationStep::Sent),
            // Another pass recorded first: its transaction is the row's.
            (Err(_), RECORD_LOST) => Ok(RevocationStep::Nothing),
            // Recorded, the send failed: the next pass re-sends the bytes,
            // so the failure is noted without spending an attempt.
            (Err(e), RECORD_STORED) => {
                tracing::warn!(credit_hash = %row.credit_hash, error = %e, "recorded revokeCredits was not sent; the next pass re-sends it");
                if let Some(hash) = recorded.get() {
                    self.note_sent_error(&row.credit_hash, hash, &e.to_string(), false)
                        .await?;
                }
                Ok(RevocationStep::Error)
            }
            (Err(e), _) => {
                self.note_pending_error(&row.credit_hash, &e.to_string())
                    .await?;
                Ok(RevocationStep::Error)
            }
        }
    }

    /// Re-sends the recorded bytes of a `sent` row with no receipt. A send
    /// that can never mine (a finalized transaction holds its nonce),
    /// confirmed by two looks [`REVOCATION_DEAD_CONFIRM_SECS`] apart, goes
    /// back to `pending` so the next pass signs it again. Waiting for
    /// finality or a refused send spends no attempt: the row stays in the
    /// sweep until it settles. Recorded bytes that cannot be re-sent (not
    /// hex, or hashing to another hash than the row's) spend one, so such a
    /// row leaves the sweep at the attempt limit.
    async fn resend(
        &self,
        credit_hash: &str,
        tx_hash: &str,
        raw: &str,
    ) -> Result<RevocationStep, ApiError> {
        match self.signer.rebroadcast(tx_hash, raw).await {
            Ok(Rebroadcast::Dead) => self.dead_look(credit_hash, tx_hash).await,
            Ok(_) => {
                sqlx::query(
                    "UPDATE credits.revocations SET dead_seen_at = NULL \
                     WHERE credit_hash = $1 AND status = 'sent' AND tx_hash = $2 AND dead_seen_at IS NOT NULL",
                )
                .bind(credit_hash)
                .bind(tx_hash)
                .execute(&self.credits.pool)
                .await?;
                Ok(RevocationStep::Nothing)
            }
            Err(e) => {
                let permanent = matches!(e, SendError::Internal(_));
                self.note_sent_error(credit_hash, tx_hash, &e.to_string(), permanent)
                    .await?;
                Ok(RevocationStep::Error)
            }
        }
    }

    /// Notes a dead look at the recorded send and releases the row once an
    /// earlier look at least [`REVOCATION_DEAD_CONFIRM_SECS`] ago agrees.
    async fn dead_look(
        &self,
        credit_hash: &str,
        tx_hash: &str,
    ) -> Result<RevocationStep, ApiError> {
        let looked: Option<(bool, bool)> = sqlx::query_as(
            "UPDATE credits.revocations SET dead_seen_at = COALESCE(dead_seen_at, timezone('UTC', now())) \
             WHERE credit_hash = $1 AND status = 'sent' AND tx_hash = $2 \
             RETURNING dead_seen_at <= timezone('UTC', now()) - make_interval(secs => $3) AS confirmed, \
                       COALESCE(sent_at >= timezone('UTC', now()) - make_interval(days => $4), false) AS recent",
        )
        .bind(credit_hash)
        .bind(tx_hash)
        .bind(f64::from(REVOCATION_DEAD_CONFIRM_SECS))
        .bind(REVOCATION_DEAD_RELEASE_MAX_AGE_DAYS)
        .fetch_optional(&self.credits.pool)
        .await?;
        match looked {
            None | Some((false, true)) => Ok(RevocationStep::Nothing),
            Some((_, false)) => {
                tracing::error!(credit_hash = %credit_hash, tx_hash = %tx_hash, "recorded revokeCredits looks dead but was sent too long ago to trust a missing receipt; reconcile manually");
                self.note_sent_error(
                    credit_hash,
                    tx_hash,
                    "recorded transaction looks dead but is too old to release; reconcile manually",
                    true,
                )
                .await?;
                Ok(RevocationStep::Error)
            }
            Some((true, true)) => {
                if !release_dead_revocation(&self.credits.pool, credit_hash, tx_hash).await? {
                    return Ok(RevocationStep::Nothing);
                }
                tracing::error!(credit_hash = %credit_hash, tx_hash = %tx_hash, "recorded revokeCredits can never mine; signing it again");
                Ok(RevocationStep::Released)
            }
        }
    }

    /// Moves a `sent` row to its outcome; `false` when the row no longer
    /// holds `tx_hash` as `sent` (another pass settled or released it).
    async fn settle(
        &self,
        credit_hash: &str,
        tx_hash: &str,
        status: &str,
        error: Option<&str>,
    ) -> Result<bool, ApiError> {
        let res = sqlx::query(
            "UPDATE credits.revocations SET status = $3, last_error = $4, dead_seen_at = NULL, \
                 attempts = attempts + CASE WHEN $4 IS NULL THEN 0 ELSE 1 END, updated_at = timezone('UTC', now()) \
             WHERE credit_hash = $1 AND status = 'sent' AND tx_hash = $2",
        )
        .bind(credit_hash)
        .bind(tx_hash)
        .bind(status)
        .bind(error)
        .execute(&self.credits.pool)
        .await?;
        Ok(res.rows_affected() == 1)
    }

    /// Notes a failure before anything was recorded, on a row still `pending`.
    async fn note_pending_error(&self, credit_hash: &str, error: &str) -> Result<(), ApiError> {
        sqlx::query(
            "UPDATE credits.revocations SET last_error = $2, updated_at = timezone('UTC', now()) \
             WHERE credit_hash = $1 AND status = 'pending'",
        )
        .bind(credit_hash)
        .bind(error)
        .execute(&self.credits.pool)
        .await?;
        Ok(())
    }

    /// Notes a failure on a row still `sent` with `tx_hash`; `count` spends
    /// one of its attempts.
    async fn note_sent_error(
        &self,
        credit_hash: &str,
        tx_hash: &str,
        error: &str,
        count: bool,
    ) -> Result<(), ApiError> {
        sqlx::query(
            "UPDATE credits.revocations SET last_error = $3, \
                 attempts = attempts + CASE WHEN $4 THEN 1 ELSE 0 END, updated_at = timezone('UTC', now()) \
             WHERE credit_hash = $1 AND status = 'sent' AND tx_hash = $2",
        )
        .bind(credit_hash)
        .bind(tx_hash)
        .bind(error)
        .bind(count)
        .execute(&self.credits.pool)
        .await?;
        Ok(())
    }
}

/// Closes as `failed` every `pending` row whose credit has expired: nothing is left to revoke.
/// Answers how many were queued while their credit could still be spent.
async fn close_expired(pool: &sqlx::PgPool, chain: i64) -> sqlx::Result<usize> {
    let in_time: Vec<bool> = sqlx::query_scalar(
        "UPDATE credits.revocations r SET status = 'failed', updated_at = timezone('UTC', now()), \
             last_error = concat_ws(': ', 'the credit expired before it was revoked', r.last_error) \
         FROM credits.authorizations a \
         WHERE r.status = 'pending' AND r.chain_id = $1 AND a.id = r.authorization_id \
           AND a.expires_at <= timezone('UTC', now()) \
         RETURNING r.created_at < a.expires_at",
    )
    .bind(chain)
    .fetch_all(pool)
    .await?;
    Ok(in_time.into_iter().filter(|in_time| *in_time).count())
}

/// The record step of a revocation's broadcast: `pending` to `sent` with the
/// signed transaction, before it is sent, with every attempt ahead of it.
/// `false` when the row is no longer `pending`, and then nothing may be sent.
pub(super) async fn record_revocation_send(
    pool: &sqlx::PgPool,
    credit_hash: &str,
    signed: &SignedTx,
) -> sqlx::Result<bool> {
    let res = sqlx::query(
        "UPDATE credits.revocations SET status = 'sent', tx_hash = $2, signed_tx = $3, \
             sent_at = timezone('UTC', now()), dead_seen_at = NULL, last_error = NULL, \
             attempts = 0, updated_at = timezone('UTC', now()) \
         WHERE credit_hash = $1 AND status = 'pending'",
    )
    .bind(credit_hash)
    .bind(&signed.hash)
    .bind(&signed.raw)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// Returns a dead recorded send to `pending`. Fenced on the send still being
/// the row's and its first dead look still being at least
/// [`REVOCATION_DEAD_CONFIRM_SECS`] old, so a look that found it alive in
/// between releases nothing.
pub(super) async fn release_dead_revocation(
    pool: &sqlx::PgPool,
    credit_hash: &str,
    tx_hash: &str,
) -> Result<bool, ApiError> {
    let res = sqlx::query(
        "UPDATE credits.revocations SET status = 'pending', tx_hash = NULL, signed_tx = NULL, \
             sent_at = NULL, dead_seen_at = NULL, last_error = $3, updated_at = timezone('UTC', now()) \
         WHERE credit_hash = $1 AND status = 'sent' AND tx_hash = $2 \
           AND dead_seen_at <= timezone('UTC', now()) - make_interval(secs => $4)",
    )
    .bind(credit_hash)
    .bind(tx_hash)
    .bind(format!("recorded transaction {tx_hash} can never mine"))
    .bind(f64::from(REVOCATION_DEAD_CONFIRM_SECS))
    .execute(pool)
    .await?;
    Ok(res.rows_affected() == 1)
}

/// How often the settlement job reports the processing orders past
/// [`super::orders::REPORT_PROCESSING_AFTER`]: daily, not on every pass.
pub(super) const REPORT_STALE_PROCESSING_EVERY: Duration = Duration::from_secs(24 * 3600);

/// The settlement job's report of processing orders that outlived their
/// payment's delay: an error log, at most once per `every`, so the order
/// nothing else will move reaches a person without a line every pass. The
/// limit is held in memory, per process: a restart, or another replica
/// taking over the job's lease, reports again at its first pass.
#[derive(Default)]
pub(super) struct StaleProcessingReport {
    last: parking_lot::Mutex<Option<std::time::Instant>>,
}

impl StaleProcessingReport {
    /// What it counted when the report was due and the count succeeded;
    /// `None` when it was not due yet, or the count failed (retried next pass).
    pub(super) async fn run(
        &self,
        credits: &Credits,
        every: Duration,
    ) -> Option<super::orders::StaleProcessing> {
        let due = {
            let last = self.last.lock();
            last.is_none_or(|at| at.elapsed() >= every)
        };
        if !due {
            return None;
        }
        let stale = match credits
            .stale_processing_orders(super::orders::REPORT_PROCESSING_AFTER)
            .await
        {
            Ok(stale) => stale,
            Err(e) => {
                tracing::warn!(error = %e, "could not count the pack orders still processing");
                return None;
            }
        };
        *self.last.lock() = Some(std::time::Instant::now());
        if stale.count > 0 {
            tracing::error!(
                count = stale.count,
                oldest_order = stale.oldest_order.as_deref().unwrap_or(""),
                "pack orders still processing long after their session completed: their payment's outcome event was likely lost; check each payment at Stripe"
            );
        }
        Some(stale)
    }
}

fn schedule(interval: Duration) -> PeriodicCfg {
    PeriodicCfg::every(interval)
        .with_jitter(Duration::from_secs(5))
        .with_error_backoff(Duration::from_secs(300))
}

/// Every writer can report, including fleets that queue revocations
/// without a sender. The report stays on the expiry dispatcher.
pub(super) fn register_report(
    jobs: &Jobs,
    credits: Credits,
    writes_enabled: bool,
    interval: Duration,
) {
    if !writes_enabled {
        tracing::info!(
            "OPS_WRITES_ENABLED=false: skipping credit revocations and the processing report"
        );
        return;
    }
    const REPORT_JOB: &str = "credits-settlement-report";
    let report = Arc::new(StaleProcessingReport::default());
    let gate = Arc::new(PassGate::new(REPORT_JOB));
    let gauges = Arc::new(metrics::LeaseGauges::settlement());
    let shutdown = jobs.root_token();
    // Both reads share the dispatcher's 60 s deadline. A timeout leaves
    // an unfinished daily count due for the next report pass.
    jobs.register_expiry(REPORT_JOB, schedule(interval), move |ctx| {
        let credits = credits.clone();
        let report = report.clone();
        let gate = gate.clone();
        // The dispatcher cancels the child token after every pass. A
        // snapshot belongs to the whole lease (or the unleased process).
        gauges.arm(
            ctx.lease()
                .map_or(&shutdown, crate::jobs::LeaseControl::lost),
        );
        async move {
            settlement_job_pass(&credits, &gate, writes_enabled, Some(&ctx), &report)
                .await
                .map(|_| ())
        }
    });
}

/// Only writers with the revocation signer compete for this lease.
pub(crate) fn register_revocations(group: &mut PeriodicGroup<'_>, state: &super::State) {
    if !state.settings.writes_enabled {
        return;
    }
    let Some(revoker) = state.revoker.clone() else {
        tracing::info!(
            "No credits revoker configured on this replica. Revocations remain available to configured senders."
        );
        return;
    };
    // A live credit stays spendable until its revocation lands: retry within a minute.
    let cfg = schedule(state.settings.checkout_worker_interval)
        .with_error_backoff(Duration::from_secs(60));
    group.register(JOB_NAME, cfg, move |ctx| {
        let revoker = revoker.clone();
        async move {
            let outcome = revoker
                .run_pass(Some(&ctx))
                .await
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            metrics::revocations(&outcome);
            anyhow::ensure!(
                !outcome.all_failed(),
                "all {} revocations failed; see credits.revocations.last_error",
                outcome.errors
            );
            Ok(())
        }
    });
}

/// Keep the daily report independent of provider or gauge read failures.
pub(super) async fn settlement_job_pass(
    credits: &Credits,
    gate: &PassGate,
    writes_enabled: bool,
    ctx: Option<&JobContext>,
    report: &StaleProcessingReport,
) -> anyhow::Result<bool> {
    let ran = settlement_pass(credits, gate, writes_enabled, ctx).await;
    if !matches!(ran, Ok(false)) {
        report.run(credits, REPORT_STALE_PROCESSING_EVERY).await;
    }
    ran
}

pub(super) async fn settlement_pass(
    credits: &Credits,
    gate: &PassGate,
    writes_enabled: bool,
    ctx: Option<&JobContext>,
) -> anyhow::Result<bool> {
    if !gate.allows(writes_enabled) {
        if let Some(ctx) = ctx {
            ctx.progress(WRITES_DISABLED_MESSAGE);
        }
        return Ok(false);
    }
    match metrics::Snapshot::read(credits).await {
        Ok(snapshot) if !ctx.is_some_and(JobContext::is_cancelled) => snapshot.record(),
        Ok(_) => return Ok(false),
        Err(e) => {
            tracing::warn!(error = %e, "credits metrics snapshot failed; gauges keep their last values")
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the fake chain answers for dcl-one's NAME executor and manager.
    #[derive(Clone)]
    struct NameChain {
        manager: Address,
        executor: Address,
        signer: Address,
        allowed: bool,
        role: bool,
        served: Address,
        through: Address,
        mana: Address,
        paused: bool,
        price: U256,
    }

    fn name_chain() -> NameChain {
        let pins = crate::credits::name_route::route::POLYGON_TO_ETHEREUM;
        let manager = crate::policy_entry::DCL_ONE_POLYGON_MANAGER;
        NameChain {
            manager,
            executor: Address::repeat_byte(0xe1),
            signer: Address::repeat_byte(0x51),
            allowed: true,
            role: true,
            served: manager,
            through: pins.periphery,
            mana: pins.swap_token,
            paused: false,
            price: crate::credits::name_route::route::NAME_PRICE_WEI,
        }
    }

    /// A JSON-RPC endpoint answering the NAME route's reads from `c`; any
    /// other call reverts.
    async fn serve_names(c: NameChain) -> String {
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |axum::Json(req): axum::Json<serde_json::Value>| {
                let c = c.clone();
                async move {
                    let id = req.get("id").cloned().unwrap_or(serde_json::json!(1));
                    let to: Address = req["params"][0]["to"].as_str().unwrap_or_default().parse().unwrap_or_default();
                    let data = hex::decode(req["params"][0]["data"].as_str().unwrap_or("0x").trim_start_matches("0x")).unwrap_or_default();
                    let on = |contract: Address, selector: [u8; 4]| to == contract && data.starts_with(&selector);
                    let out: Option<Vec<u8>> = if on(c.manager, ICreditsManager::allowedCustomExternalCallsCall::SELECTOR) {
                        let call = ICreditsManager::allowedCustomExternalCallsCall::abi_decode(&data).unwrap();
                        Some((c.allowed && call.target == c.executor && call.selector.0 == EXECUTOR_EXECUTE_SELECTOR).abi_encode())
                    } else if on(c.manager, ICreditsManager::hasRoleCall::SELECTOR) {
                        let call = ICreditsManager::hasRoleCall::abi_decode(&data).unwrap();
                        Some((c.role && call.role == external_call_signer_role() && call.account == c.signer).abi_encode())
                    } else if on(c.executor, INameExecutor::creditsManagerCall::SELECTOR) {
                        Some(c.served.abi_encode())
                    } else if on(c.executor, INameExecutor::executorCall::SELECTOR) {
                        Some(c.through.abi_encode())
                    } else if on(c.executor, INameExecutor::manaCall::SELECTOR) {
                        Some(c.mana.abi_encode())
                    } else if on(c.executor, INameExecutor::pausedCall::SELECTOR) {
                        Some(c.paused.abi_encode())
                    } else if on(c.executor, INameExecutor::NAME_PRICECall::SELECTOR) {
                        Some(c.price.abi_encode())
                    } else {
                        None
                    };
                    axum::Json(match out {
                        Some(out) => serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": format!("0x{}", hex::encode(out)) }),
                        None => serde_json::json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "execution reverted" } }),
                    })
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}/")
    }

    /// A read the endpoint failed refuses that request alone; an answer of the
    /// chain is kept.
    #[tokio::test]
    async fn the_gate_reads_again_after_a_read_that_failed() {
        let c = name_chain();
        let up = serve_names(c.clone()).await;
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = calls.clone();
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |body: String| {
                let (up, first) = (
                    up.clone(),
                    seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0,
                );
                async move {
                    if first {
                        return r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"no answer"}}"#.to_owned();
                    }
                    let sent = reqwest::Client::new().post(up).header("content-type", "application/json");
                    sent.body(body).send().await.unwrap().text().await.unwrap()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let chain = ChainComponent::new(
            crate::http::Outbound::for_tests(),
            &url,
            Duration::from_secs(10),
        );
        let gate = ChainGate::new(Arc::new(chain), 137);
        let periphery = crate::credits::name_route::route::POLYGON_TO_ETHEREUM.periphery;
        let check = || gate.check_name_route(c.manager, c.signer, c.executor, periphery);
        let refused = check().await.unwrap_err();
        assert!(refused.contains("could not be read"), "{refused}");
        assert_eq!(check().await, Ok(()));
        let read = calls.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(check().await, Ok(()));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), read);
    }

    /// A refusal that the chain answered is kept too, by each of the checks.
    #[tokio::test]
    async fn the_gate_keeps_a_refusal_of_the_chain() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = calls.clone();
        // A paused manager that allows nothing.
        let answer = move |axum::Json(req): axum::Json<serde_json::Value>| {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async move {
                let paused = hex::encode(ICreditsManager::pausedCall::SELECTOR);
                let yes = req["params"][0]["data"] == format!("0x{paused}");
                let result = if req["method"] == "eth_chainId" {
                    "0x89".to_owned()
                } else {
                    format!("0x{}", hex::encode(yes.abi_encode()))
                };
                axum::Json(
                    serde_json::json!({ "jsonrpc": "2.0", "id": req["id"], "result": result }),
                )
            }
        };
        let app = axum::Router::new().route("/", axum::routing::post(answer));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let chain = ChainComponent::new(
            crate::http::Outbound::for_tests(),
            &url,
            Duration::from_secs(10),
        );
        let gate = ChainGate::new(Arc::new(chain), 137);
        let any = Address::repeat_byte(0x71);
        let refusals = async || {
            [
                gate.check(any, any).await.unwrap_err(),
                gate.check_publication(any, any, any).await.unwrap_err(),
                gate.check_name_route(any, any, any, any).await.unwrap_err(),
            ]
        };
        let first = refusals().await;
        let why = ["is paused", "allow createCollection", "allow execute on"];
        for (refusal, why) in first.iter().zip(why) {
            assert!(refusal.contains(why), "{refusal}");
        }
        let read = calls.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(refusals().await, first);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), read);
    }

    async fn name_route_verdict(c: NameChain) -> Result<(), String> {
        let url = serve_names(c.clone()).await;
        let chain = Arc::new(ChainComponent::new(
            crate::http::Outbound::for_tests(),
            &url,
            Duration::from_secs(10),
        ));
        let periphery = crate::credits::name_route::route::POLYGON_TO_ETHEREUM.periphery;
        ChainGate::new(chain, 137)
            .check_name_route(c.manager, c.signer, c.executor, periphery)
            .await
    }

    #[tokio::test]
    async fn the_gate_reads_the_grant_the_role_and_the_executors_wiring_for_a_name_route() {
        assert_eq!(name_route_verdict(name_chain()).await, Ok(()));
        type Case = (fn(&mut NameChain), &'static str);
        let cases: [Case; 7] = [
            (
                |c| c.allowed = false,
                "does not allow execute on the NAME executor",
            ),
            (
                |c| c.role = false,
                "does not hold EXTERNAL_CALL_SIGNER_ROLE",
            ),
            (
                |c| c.served = Address::repeat_byte(0x77),
                "serves the manager",
            ),
            (
                |c| c.through = Address::repeat_byte(0x77),
                "not the pinned periphery",
            ),
            (|c| c.mana = Address::repeat_byte(0x77), "not MANA"),
            (|c| c.paused = true, "is paused"),
            (|c| c.price = U256::from(1u8), "not 100 MANA"),
        ];
        for (change, why) in cases {
            let mut c = name_chain();
            change(&mut c);
            let refused = name_route_verdict(c).await.unwrap_err();
            assert!(refused.contains(why), "{why}: {refused}");
        }
    }

    #[tokio::test]
    async fn a_revoker_refuses_a_negative_chain_id() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://nobody@127.0.0.1:1/nowhere")
            .unwrap();
        let chain = Arc::new(ChainComponent::new(
            crate::http::Outbound::for_tests(),
            "http://127.0.0.1:1",
            Duration::from_secs(1),
        ));
        let key = format!("0x{}", "11".repeat(32));
        let err = Revoker::new(Credits::new(pool), chain, &key, -1).err();
        assert_eq!(err.as_deref(), Some("invalid chain id -1"));
    }

    #[test]
    fn the_role_and_calldata_match_the_contract() {
        assert_eq!(credits_signer_role(), keccak256(b"CREDITS_SIGNER_ROLE"));
        let has_role = ICreditsManager::hasRoleCall {
            role: credits_signer_role(),
            account: Address::ZERO,
        }
        .abi_encode();
        assert_eq!(&has_role[..4], &keccak256(b"hasRole(bytes32,address)")[..4]);
        let data = revoke_calldata(B256::repeat_byte(0x11));
        assert_eq!(&data[..4], &keccak256(b"revokeCredits(bytes32[])")[..4]);
        assert_eq!(data.len(), 4 + 32 * 3, "offset, length, one hash");
        assert_eq!(
            EXECUTOR_EXECUTE_SELECTOR,
            keccak256(b"execute((address,bytes,bytes))")[..4],
            "the executors' execute selector (docs/shop/CONTRACTS.md)"
        );
    }

    #[test]
    fn a_remainder_is_priced_at_the_credits_rate_and_rounds_up_to_whole_credits() {
        assert_eq!(
            remainder_credits("3000000000000000000", Some("300000000000000000"), Some(18)),
            Some(9),
            "3 MANA at 0.30 USD is 90 cents: 9 credits"
        );
        assert_eq!(
            remainder_credits("3000000000000000010", Some("300000000000000000"), Some(18)),
            Some(10),
            "a USD-wei over 90 cents rounds up to 91, and the cent to the next credit"
        );
        assert_eq!(
            remainder_credits("1", Some("300000000000000000"), Some(18)),
            Some(1),
            "any positive remainder costs a credit"
        );
        assert_eq!(remainder_credits("3000000000000000000", None, None), None);
        assert_eq!(remainder_credits("x", Some("1"), Some(18)), None);
    }

    #[test]
    fn a_first_use_pays_for_the_headroom_it_consumed() {
        // 6.00 USD at 0.30 USD/MANA: 20 MANA, 20.4 with the 2% buffer, 30.6 signed at 150%.
        let (rate, signed) = (Some("300000000000000000"), "30600000000000000000");
        let share = Some("20400000000000000000");
        let excess = |value: &str, amount: &str, purchase| {
            first_use_excess_credits(value, amount, purchase, rate, Some(18))
        };
        assert_eq!(
            excess("30000000000000000000", signed, share),
            Some(29),
            "9.6 MANA over the purchase's share is 2.88 USD: 29 credits"
        );
        assert_eq!(excess("20400000000000000000", signed, share), Some(0));
        assert_eq!(excess("20400000000000000001", signed, share), Some(1));
        assert_eq!(
            excess("30000000000000000000", signed, Some("24480000000000000000")),
            Some(17),
            "a share raised to the need the credit was signed for: 5.52 MANA, 1.656 USD"
        );
        assert_eq!(
            excess("30000000000000000000", signed, Some(signed)),
            Some(0),
            "a credit signed without headroom is all its purchase's"
        );
        assert_eq!(
            excess("40000000000000000000", "20400000000000000000", share),
            Some(0),
            "consumption counts up to the signed value"
        );
        assert_eq!(
            excess("30000000000000000000", signed, None),
            Some(0),
            "a row without a share keeps the flat charge"
        );
        assert_eq!(
            first_use_excess_credits("30000000000000000000", signed, None, None, None),
            Some(0),
            "and needs no rate for it"
        );
        assert_eq!(
            first_use_excess_credits("20400000000000000000", signed, share, None, None),
            Some(0),
            "nor does a use inside the share"
        );
        assert_eq!(
            first_use_excess_credits("30000000000000000000", signed, share, None, None),
            None,
            "a part above the share with no rate cannot be priced"
        );
        assert_eq!(excess("x", signed, share), None);
    }

    #[test]
    fn a_settled_purchase_reports_each_line_with_its_share_of_the_mana() {
        let line = |position: i32, charged_cents: i64, trade: &str| GroupLineCharge {
            position,
            charged_cents,
            trade_id: Some(trade.to_string()),
        };
        assert_eq!(
            settled_lines(700, Some("t0"), &[], "12345"),
            [SettledLine {
                usd_cents: 700,
                trade_id: Some("t0".into()),
                mana_settled_wei: "12345".into()
            }],
            "a single-line credit is one line with its own trade"
        );
        let shares = |lines: &[GroupLineCharge], wei: &str| {
            settled_lines(0, Some("first"), lines, wei)
                .into_iter()
                .map(|l| (l.usd_cents, l.trade_id.unwrap(), l.mana_settled_wei))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            shares(
                &[line(0, 300, "a"), line(1, 500, "b"), line(2, 200, "c")],
                "1001"
            ),
            [
                (300, "a".into(), "300".into()),
                (500, "b".into(), "501".into()),
                (200, "c".into(), "200".into())
            ],
            "pro rata, the remainder to the largest line; the parent's trade is not every line's"
        );
        assert_eq!(
            shares(&[line(0, 100, "a"), line(1, 100, "b")], "3"),
            [(100, "a".into(), "2".into()), (100, "b".into(), "1".into())],
            "among equals the first by position takes the remainder"
        );
        let half: U256 = U256::from(1u8) << 254usize;
        let whole: U256 = half * U256::from(2u8);
        assert_eq!(
            shares(&[line(0, 2, "a"), line(1, 2, "b")], &whole.to_string()),
            [
                (2, "a".into(), half.to_string()),
                (2, "b".into(), half.to_string())
            ],
            "no product overflows, at 2^255 wei"
        );
        let big = "123456789012345678901234567890123456789";
        let sum = shares(&[line(0, 333, "a"), line(1, 667, "b")], big)
            .iter()
            .fold(U256::ZERO, |s, (_, _, w)| {
                s + U256::from_str_radix(w, 10).unwrap()
            });
        assert_eq!(sum.to_string(), big, "the shares add up to what moved");
    }

    #[test]
    fn redaction_hides_urls() {
        assert_eq!(
            redact("post https://rpc.example/v1/SECRET failed"),
            "post <url> failed"
        );
    }
}

async fn revocation_batch(
    pool: &sqlx::PgPool,
    chain: i64,
) -> sqlx::Result<Vec<sqlx::postgres::PgRow>> {
    if !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT FROM credits.revocations WHERE status IN ('pending','sent') AND chain_id = $1 AND (status = 'pending' OR attempts < $2))"
    ).bind(chain).bind(REVOCATION_MAX_ATTEMPTS).fetch_one(pool).await? {
        return Ok(Vec::new());
    }
    let mut sweep = crate::worker_progress::Sweep::begin(pool, "credit_revocations", chain).await?;
    let mut rows = Vec::new();
    for _ in 0..2 {
        if sweep.key_position == sweep.key_ceiling {
            sweep.key_position = vec![String::new()];
            sweep.started_at = sqlx::query_scalar("SELECT timezone('UTC', clock_timestamp())")
                .fetch_one(&mut *sweep.tx)
                .await?;
            let upper: Option<String> = sqlx::query_scalar("SELECT max(credit_hash) FROM credits.revocations WHERE status IN ('pending', 'sent') AND chain_id = $1 AND (status = 'pending' OR attempts < $2) AND created_at <= $3")
                .bind(chain).bind(REVOCATION_MAX_ATTEMPTS).bind(sweep.started_at).fetch_one(&mut *sweep.tx).await?;
            sweep.key_ceiling = vec![upper.unwrap_or_default()];
        }
        rows = sqlx::query("SELECT credit_hash, contract, status, tx_hash, signed_tx, attempts FROM credits.revocations WHERE status IN ('pending', 'sent') AND chain_id = $1 AND (status = 'pending' OR attempts < $2) AND credit_hash > $3 AND credit_hash <= $4 AND created_at <= $6 ORDER BY credit_hash LIMIT $5")
            .bind(chain).bind(REVOCATION_MAX_ATTEMPTS).bind(&sweep.key_position[0]).bind(&sweep.key_ceiling[0]).bind(REVOCATIONS_PER_PASS).bind(sweep.started_at)
            .fetch_all(&mut *sweep.tx).await?;
        if let Some(last) = rows.last() {
            sweep.key_position = vec![last.get("credit_hash")];
            break;
        }
        sweep.key_position = sweep.key_ceiling.clone();
    }
    sweep.commit().await?;
    Ok(rows)
}

#[cfg(test)]
mod progress_tests {
    use super::*;

    #[tokio::test]
    async fn revocation_sweep_reaches_ready_tail_and_resumes_after_restart() {
        let Some(db) = crate::test_db::OwnDatabase::create("revocation_sweep").await else {
            return;
        };
        sqlx::query("INSERT INTO credits.revocations (credit_hash, authorization_id, chain_id, contract, reason, status, tx_hash) SELECT '0x' || lpad(to_hex(n * 100), 64, '0'), n::text, 137, '0x0000000000000000000000000000000000000001', 'test', 'sent', CASE WHEN n = 21 THEN 'ready' ELSE 'pending' END FROM generate_series(1, 21) n").execute(&db.pool).await.unwrap();
        assert!(revocation_batch(&db.pool, 1).await.unwrap().is_empty());
        assert!(!sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT FROM shop.worker_progress WHERE worker='credit_revocations' AND scope=1)")
            .fetch_one(&db.pool).await.unwrap());
        let first = revocation_batch(&db.pool, 137).await.unwrap();
        assert_eq!(first.len(), 20);
        assert!(
            first
                .iter()
                .all(|r| r.get::<String, _>("tx_hash") == "pending")
        );
        assert!(revocation_batch(&db.pool, 1).await.unwrap().is_empty());
        sqlx::query("INSERT INTO credits.revocations (credit_hash, authorization_id, chain_id, contract, reason) VALUES ('0x' || lpad(to_hex(2050), 64, '0'), 'new', 137, '0x0000000000000000000000000000000000000001', 'new')").execute(&db.pool).await.unwrap();
        let next = revocation_batch(&db.pool, 137).await.unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].get::<String, _>("tx_hash"), "ready");
        let retry = revocation_batch(&db.pool, 137).await.unwrap();
        assert_eq!(
            retry[0].get::<String, _>("credit_hash"),
            first[0].get::<String, _>("credit_hash")
        );
        db.drop().await;
    }
}
