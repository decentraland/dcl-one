//! The CreditUsed usage index: the one fresh chain index of the credits
//! module (`credits.usages`, `credits.usage_index_cursor`). The old crate's
//! reconciler joined a `credit_usages` table the
//! squid was meant to fill (it never did: the squid kept CreditUsed only as
//! a cross-chain order detail), so a pledge minted by `POST
//! /credits/authorize` was never debited; that is why the lane stayed off.
//!
//! One `jobs::spawn_periodic` pass (`credits-usage-index`), the
//! `land_authz` pattern:
//! - `eth_getLogs` over `CREDITS_MANAGER_CONTRACT` and the CreditUsed topic
//!   on the collections chain (`RPC_ENDPOINT_POLYGON`, `COLLECTIONS_CHAIN_ID`)
//!   through the shared JSON-RPC log client (`chain_index::rpc::Rpc`,
//!   over the ONE guarded client), up to the chain's `finalized` block
//!   (Polygon milestones: a few blocks behind the head; an endpoint without
//!   the tag gets head - [`FALLBACK_CONFIRMATIONS`]), so a reorg never
//!   inserts a log that later vanishes. The client narrows a refused window
//!   (a `[from, to]` hint, "exceeds limit of N", else halving); this module
//!   remembers the width the endpoint took, so the next window asks for it
//!   directly, and doubles it after a success up to that learned ceiling.
//! - each accepted window's rows and the cursor advance commit in ONE
//!   transaction (`ON CONFLICT DO NOTHING` on `(chain_id, block_number,
//!   log_index)`), so a `kill -9` re-reads at most one window and adds no
//!   duplicate; a pass makes at most `CREDITS_USAGE_INDEX_REQUESTS_PER_PASS`
//!   requests for new blocks and resumes from the durable `last_block` next
//!   time.
//! - each pass first reads the [`REREAD_BLOCKS`] up to `last_block` again: a
//!   node behind the endpoint that has not reached the end of a range can
//!   answer with the logs it has and no error.
//! - the fold, deterministic over the log (`settlement::settle`): every
//!   CreditUsed log in `(folded_block - REREAD_BLOCKS, target]` not settled
//!   yet whose salt is a credit this node signed becomes one ledger effect,
//!   keyed by the log
//!   (`credits.usage_settlements`): the first log of a salt debits the
//!   group's charged cents (and, as a second spend, what it consumed above
//!   the purchase's share of the credit, priced as a remainder; kept on the
//!   row as unpaid when the wallet cannot cover it) and moves the
//!   authorization to `consumed`
//!   whatever it was (`retired`, `released` or `expired` too: a cancel or an
//!   expiry is not proof a signed credit went unused), a later log debits
//!   the remainder it spent at the credit's oracle rate. A replay finds the
//!   settlement row and moves nothing; a debit the balance cannot cover
//!   rolls back and is reported; the passes whose fold still covers its block
//!   and the reconciler's full pass retry it.
//! - the publish: `folded_block = last_block = target` with the target's
//!   chain time, only when the finalized head moved at most
//!   [`HEAD_LAG_BLOCKS`] during the pass and no stop block holds the index
//!   short. Readers trust it through [`index_ready`]: folded at most
//!   [`READY_WINDOW`] ago, whatever a later pass has read since.
//!
//! Consumers: `POST /credits/authorize` mints a pledge only while the index
//! is ready (503 envelope naming this source otherwise), and the expiry
//! sweep never expires a pledge whose `expires_at` is past the index's
//! `closed_block_time` (the reservation holds until the chain has been read
//! past the credit's expiry and no pass reads that part again; a node without
//! the index reads nothing, so it expires no pledge).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use alloy_primitives::U256;
use anyhow::{Context, bail};
use chrono::{DateTime, Duration as ChronoDuration, NaiveDateTime, Utc};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};

use super::errors::ApiError;
use super::reconcile::CreditUsageDiff;
use super::store::Credits;
pub use crate::chain_index::rpc::{Rpc, RpcLog};
use crate::chain_index::rpc::{RpcError, hex_to_i64};
use crate::http::Outbound;
use crate::jobs::{JobContext, PeriodicCfg};

pub const JOB_NAME: &str = "credits-usage-index";
/// The source a refusal names, and the variable that attaches the job.
pub const SOURCE: &str = "credits-usage-index";
pub const CONFIGURE: &str = "CREDITS_USAGE_INDEX_ENABLED";

/// `keccak256("CreditUsed(address,bytes32,(uint256,uint256,bytes32),uint256)")`.
pub const CREDIT_USED_TOPIC: &str =
    "0xa68d6ae15d7c3b8ca4d13dbccb4762b825753f5bbafab66b88d893af0c1b7179";
/// `keccak256("CreditsUsed(address,uint256,uint256)")`: the manager's log
/// that closes each `useCredits`, after its CreditUsed logs.
pub const CREDITS_USED_TOPIC: &str =
    "0xbf0c0494baf6ed7e1481b0ec6d3ed75f70442f3ac8d509e54e80251640471373";
/// `keccak256("Executed((address,bytes,bytes))")`: dcl-one's NAME executor
/// ran a route (`RegisterNameCrossChainExecutor.execute`, which only its
/// credits manager may call, inside one `useCredits`).
pub const EXECUTED_TOPIC: &str =
    "0x13f06e51267156539423bbcbbec12b9cc46dbd8bf811115200e264ede6ad69c7";

pub const CHAIN_POLYGON: i64 = 137;
pub const CHAIN_AMOY: i64 = 80_002;
/// The first block the upstream credits index reads on each chain
/// (decentraland/credits-squid-core `FROM_BLOCK`): before both managers.
pub const START_BLOCK_POLYGON: u64 = 70_459_461;
pub const START_BLOCK_AMOY: u64 = 20_612_932;

/// How old a published fold may be before the authorize lane closes again.
pub const READY_WINDOW: ChronoDuration = ChronoDuration::minutes(10);
/// How far ahead of a reader's clock `folded_at`, stamped by the replica that
/// holds the job, may be and still count.
const CLOCK_SKEW: ChronoDuration = ChronoDuration::minutes(1);
/// The longest wait after a failed pass: the lane reopens this soon after an RPC outage.
const MAX_ERROR_BACKOFF: Duration = Duration::from_secs(60);
/// Publish only when the finalized head moved at most this far during the
/// pass (about five minutes of Polygon blocks).
pub const HEAD_LAG_BLOCKS: u64 = 150;
/// The confirmation depth used when the endpoint does not know `finalized`.
pub const FALLBACK_CONFIRMATIONS: u64 = 256;
/// The blocks up to the cursor that every pass reads and folds again, about
/// four minutes of Polygon: how far behind the finalized block a node that
/// answered for it may have been.
pub const REREAD_BLOCKS: i64 = 128;

/// The first window width: what the free Polygon endpoints accept.
const INITIAL_SPAN: u64 = 10_000;
const MAX_SPAN: u64 = 500_000;
const INSERT_CHUNK: usize = 1_000;

/// The index's configuration, filled by `credits::Settings::parse`.
#[derive(Clone)]
pub struct Settings {
    /// `CREDITS_USAGE_INDEX_ENABLED` (false).
    pub enabled: bool,
    /// `RPC_ENDPOINT_POLYGON`: https to a public host; never logged (gateway keys sit in the path).
    pub rpc_url: Option<String>,
    /// `COLLECTIONS_CHAIN_ID` (137): the cursor row's key, checked against `eth_chainId`.
    pub chain_id: i64,
    /// `CREDITS_MANAGER_CONTRACT`, lowercase.
    pub contract: Option<String>,
    /// `CREDITS_USAGE_START_BLOCK`, else the chain's known start.
    pub start_block: u64,
    /// Explicit first block for the Polygon manager under exclusive custody.
    pub handover_block: Option<i64>,
    /// `CREDITS_USAGE_INDEX_INTERVAL_SECS` (30).
    pub interval: Duration,
    /// `CREDITS_USAGE_INDEX_REQUESTS_PER_PASS` (50).
    pub requests_per_pass: usize,
    /// `CREDITS_USAGE_REPLAY_FROM_BLOCK`: rewind durably once at the first pass.
    pub replay_from_block: Option<u64>,
    /// `CREDITS_USAGE_STOP_BLOCK`: index no further (a development bound; never published).
    pub stop_block: Option<u64>,
}

impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("usage::Settings")
            .field("enabled", &self.enabled)
            .field("rpc_url", &self.rpc_url.as_ref().map(|_| "<set>"))
            .field("chain_id", &self.chain_id)
            .field("contract", &self.contract)
            .field("start_block", &self.start_block)
            .field("handover_block", &self.handover_block)
            .field("interval", &self.interval)
            .field("requests_per_pass", &self.requests_per_pass)
            .field("replay_from_block", &self.replay_from_block)
            .field("stop_block", &self.stop_block)
            .finish()
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            rpc_url: None,
            chain_id: CHAIN_POLYGON,
            contract: None,
            start_block: START_BLOCK_POLYGON,
            handover_block: None,
            interval: Duration::from_secs(30),
            requests_per_pass: 50,
            replay_from_block: None,
            stop_block: None,
        }
    }
}

/// The job's schedule: a pass every `interval`, or after a failure within [`MAX_ERROR_BACKOFF`].
pub(super) fn job_cfg(interval: Duration) -> PeriodicCfg {
    PeriodicCfg::every(interval)
        .with_jitter(Duration::from_secs(5))
        .with_error_backoff(MAX_ERROR_BACKOFF.max(interval))
}

impl Settings {
    /// Where a full replay starts on `chain_id` when no start block is configured.
    pub fn default_start_block(chain_id: i64) -> u64 {
        match chain_id {
            CHAIN_POLYGON => START_BLOCK_POLYGON,
            CHAIN_AMOY => START_BLOCK_AMOY,
            _ => 0,
        }
    }

    fn verify_binding(&self, contract: &str) -> bool {
        self.handover_block.is_none_or(|first| {
            first > 0
                && u64::try_from(first).ok() == Some(self.start_block)
                && self.chain_id == CHAIN_POLYGON
                && self.contract.as_deref() == Some(contract)
                && super::settlement::handover_manager(contract)
        })
    }

    /// The job runs (and the sweep waits for it) only with all three.
    pub fn is_configured(&self) -> bool {
        self.enabled && self.rpc_url.is_some() && self.contract.is_some()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum IndexError {
    #[error(transparent)]
    Rpc(#[from] RpcError),
    #[error("rpc answer unusable: {0}")]
    Malformed(String),
    #[error("database: {0}")]
    Db(#[from] sqlx::Error),
    /// Another process took the job's lease: this pass is stale and its
    /// transaction was not committed.
    #[error(transparent)]
    Fenced(#[from] crate::jobs::FenceError),
    #[error("could not decode the log at block {block} index {index}: {detail}")]
    Decode {
        block: i64,
        index: i32,
        detail: String,
    },
}

/// One decoded CreditUsed log, every uint256 as its decimal string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Usage {
    pub block_number: i64,
    pub log_index: i32,
    pub contract: String,
    pub tx_hash: String,
    pub block_time: Option<NaiveDateTime>,
    pub sender: String,
    pub credit_id: String,
    pub salt: String,
    pub credit_value: String,
    pub credit_expires_at: String,
    pub value_wei: String,
}

/// One `Executed` log of a NAME executor, with the `useCredits` it ran in:
/// the manager's CreditUsed logs after it and before
/// `credits_used_log_index` are the credits that call spent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Execution {
    pub block_number: i64,
    pub log_index: i32,
    pub executor: String,
    pub tx_hash: String,
    /// The closing `CreditsUsed` log's sender: the manager's caller.
    pub sender: String,
    pub credits_used_log_index: i32,
    /// `name_route::route::data_hash` of the call's `data`, re-encoded from
    /// the log.
    pub data_hash: String,
    pub fee_wei: String,
}

fn hex_u64(s: &str) -> Option<u64> {
    hex_to_i64(s.trim()).and_then(|n| u64::try_from(n).ok())
}

/// `n` as the `bigint` block column.
fn block_column(n: u64) -> Result<i64, sqlx::Error> {
    i64::try_from(n).map_err(|_| sqlx::Error::Encode(format!("block {n} is past i64").into()))
}

fn is_word(s: &str) -> bool {
    s.len() == 66 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// A 0x-prefixed 20-byte address, lowercased; `None` for anything else.
pub fn normalize_address(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    crate::types::is_hex_address(&lower).then_some(lower)
}

pub fn decode_log(log: &RpcLog) -> Result<Usage, String> {
    let block_number = hex_u64(&log.block_number)
        .and_then(|n| i64::try_from(n).ok())
        .ok_or_else(|| format!("bad blockNumber {}", log.block_number))?;
    let log_index = hex_u64(&log.log_index)
        .and_then(|n| i32::try_from(n).ok())
        .ok_or_else(|| format!("bad logIndex {}", log.log_index))?;
    let topics: Vec<String> = log.topics.iter().map(|t| t.to_ascii_lowercase()).collect();
    if topics.len() != 3 || topics[0] != CREDIT_USED_TOPIC {
        return Err(format!("not a CreditUsed log ({} topics)", topics.len()));
    }
    if !is_word(&topics[1]) || !is_word(&topics[2]) || !topics[1][2..26].bytes().all(|b| b == b'0')
    {
        return Err("malformed indexed topics".to_string());
    }
    let data = log
        .data
        .trim()
        .trim_start_matches("0x")
        .to_ascii_lowercase();
    if data.len() != 4 * 64 || !data.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "data carries {} hex digits, want 256 (value, expiresAt, salt, _value)",
            data.len()
        ));
    }
    let word = |i: usize| &data[i * 64..(i + 1) * 64];
    let uint = |i: usize| -> String {
        let bytes = alloy_primitives::hex::decode(word(i)).expect("checked hex");
        U256::from_be_slice(&bytes).to_string()
    };
    let contract = normalize_address(&log.address)
        .ok_or_else(|| format!("bad log address {}", log.address))?;
    let tx_hash = log
        .transaction_hash
        .as_deref()
        .map(str::to_ascii_lowercase)
        .filter(|h| is_word(h))
        .ok_or_else(|| "missing or malformed transactionHash".to_string())?;
    let block_time = log
        .block_timestamp
        .as_deref()
        .and_then(hex_u64)
        .and_then(|t| DateTime::from_timestamp(i64::try_from(t).ok()?, 0))
        .map(|t| t.naive_utc());
    Ok(Usage {
        block_number,
        log_index,
        contract,
        tx_hash,
        block_time,
        sender: format!("0x{}", &topics[1][26..]),
        credit_id: topics[2].clone(),
        salt: format!("0x{}", word(2)),
        credit_value: uint(0),
        credit_expires_at: uint(1),
        value_wei: uint(3),
    })
}

/// The `(block, log index)` of `log`, as far as they parse: what a refusal
/// names.
fn position(log: &RpcLog) -> (i64, i32) {
    (
        hex_u64(&log.block_number)
            .and_then(|n| i64::try_from(n).ok())
            .unwrap_or(0),
        hex_u64(&log.log_index)
            .and_then(|n| i32::try_from(n).ok())
            .unwrap_or(0),
    )
}

/// A window's logs of `manager` and of the NAME `executors` (lowercase): the
/// CreditUsed usages, and each executor's `Executed` with the `useCredits` it
/// ran in, closed by the first of the manager's `CreditsUsed` logs after it
/// in its transaction. A log of another event or address, or an execution
/// that no `CreditsUsed` closes, refuses the window: the chain cannot hold
/// one, so the answer is not the chain's.
pub fn decode_window(
    logs: &[RpcLog],
    manager: &str,
    executors: &[String],
) -> Result<(Vec<Usage>, Vec<Execution>), IndexError> {
    let refuse = |log: &RpcLog, detail: String| {
        let (block, index) = position(log);
        IndexError::Decode {
            block,
            index,
            detail,
        }
    };
    let mut usages = Vec::with_capacity(logs.len());
    // (block, tx, log index, sender) of each CreditsUsed.
    let mut closings: Vec<(i64, String, i32, String)> = Vec::new();
    let mut executions = Vec::new();
    for log in logs {
        let topic = log
            .topics
            .first()
            .map(|t| t.to_ascii_lowercase())
            .unwrap_or_default();
        let address = normalize_address(&log.address);
        if topic == CREDIT_USED_TOPIC {
            usages.push(decode_log(log).map_err(|detail| refuse(log, detail))?);
            continue;
        }
        let (block_number, log_index) = match (
            hex_u64(&log.block_number).and_then(|n| i64::try_from(n).ok()),
            hex_u64(&log.log_index).and_then(|n| i32::try_from(n).ok()),
        ) {
            (Some(block), Some(index)) => (block, index),
            _ => return Err(refuse(log, "bad blockNumber or logIndex".to_string())),
        };
        let tx_hash = log
            .transaction_hash
            .as_deref()
            .map(str::to_ascii_lowercase)
            .filter(|h| is_word(h))
            .ok_or_else(|| refuse(log, "missing or malformed transactionHash".to_string()))?;
        if topic == CREDITS_USED_TOPIC && address.as_deref() == Some(manager) {
            let sender = log
                .topics
                .get(1)
                .map(|t| t.to_ascii_lowercase())
                .filter(|t| {
                    log.topics.len() == 2 && is_word(t) && t[2..26].bytes().all(|b| b == b'0')
                })
                .ok_or_else(|| refuse(log, "malformed CreditsUsed topics".to_string()))?;
            closings.push((
                block_number,
                tx_hash,
                log_index,
                format!("0x{}", &sender[26..]),
            ));
        } else if topic == EXECUTED_TOPIC && address.as_ref().is_some_and(|a| executors.contains(a))
        {
            let data = alloy_primitives::hex::decode(log.data.trim())
                .map_err(|_| refuse(log, "Executed data is not hex".to_string()))?;
            let (data_hash, fee) = super::name_route::route::executed_call(&data)
                .ok_or_else(|| refuse(log, "Executed data is not an executor call".to_string()))?;
            executions.push(Execution {
                block_number,
                log_index,
                executor: address.unwrap_or_default(),
                tx_hash,
                sender: String::new(),
                credits_used_log_index: -1,
                data_hash: format!("{data_hash:#x}"),
                fee_wei: fee.to_string(),
            });
        } else {
            return Err(refuse(
                log,
                format!(
                    "a log of {} with topic {topic} was not asked for",
                    log.address
                ),
            ));
        }
    }
    for execution in &mut executions {
        let closing = closings
            .iter()
            .filter(|(block, tx, index, _)| {
                *block == execution.block_number
                    && *tx == execution.tx_hash
                    && *index > execution.log_index
            })
            .min_by_key(|(_, _, index, _)| *index)
            .ok_or_else(|| IndexError::Decode {
                block: execution.block_number,
                index: execution.log_index,
                detail: "an Executed log with no CreditsUsed after it in its transaction"
                    .to_string(),
            })?;
        execution.credits_used_log_index = closing.2;
        execution.sender = closing.3.clone();
    }
    Ok((usages, executions))
}

/// Appends `executions` (`ON CONFLICT DO NOTHING`), the logs of `manager`'s
/// NAME executor, each stamped with the routes this node issued for its call
/// (`credits.name_routes` by data hash, sender, chain and manager): their
/// authorizations and NAME. Settlement reads only the execution, so a route's
/// row may be purged once its execution is indexed. Returns the rows written.
pub async fn insert_executions(
    conn: &mut PgConnection,
    chain_id: i64,
    manager: &str,
    executions: &[Execution],
) -> Result<usize, sqlx::Error> {
    let mut written = 0usize;
    for chunk in executions.chunks(INSERT_CHUNK) {
        let col = |f: fn(&Execution) -> String| chunk.iter().map(f).collect::<Vec<String>>();
        let blocks: Vec<i64> = chunk.iter().map(|e| e.block_number).collect();
        let indexes: Vec<i32> = chunk.iter().map(|e| e.log_index).collect();
        let closings: Vec<i32> = chunk.iter().map(|e| e.credits_used_log_index).collect();
        let result = sqlx::query(
            "INSERT INTO credits.name_route_executions \
                 (chain_id, block_number, log_index, executor, manager, tx_hash, sender, credits_used_log_index, data_hash, fee_wei, \
                  route_authorizations, route_name) \
             SELECT $1, e.b, e.i, e.ex, $2, e.tx, e.s, e.c, e.d, e.f::numeric, r.authorizations, r.name \
             FROM UNNEST($3::bigint[], $4::int[], $5::text[], $6::text[], $7::text[], $8::int[], $9::text[], $10::text[]) \
                  AS e(b, i, ex, tx, s, c, d, f) \
             CROSS JOIN LATERAL ( \
                 SELECT COALESCE(array_agg(DISTINCT n.authorization_id ORDER BY n.authorization_id), '{}') AS authorizations, \
                        min(n.name) AS name \
                 FROM credits.name_routes n \
                 WHERE n.data_hash = e.d AND n.sender = e.s AND n.chain_id = $1 AND n.manager = $2 \
                   AND n.authorization_id IS NOT NULL) r \
             ON CONFLICT (chain_id, block_number, log_index) DO NOTHING",
        )
        .bind(chain_id)
        .bind(manager)
        .bind(&blocks)
        .bind(&indexes)
        .bind(col(|e| e.executor.clone()))
        .bind(col(|e| e.tx_hash.clone()))
        .bind(col(|e| e.sender.clone()))
        .bind(&closings)
        .bind(col(|e| e.data_hash.clone()))
        .bind(col(|e| e.fee_wei.clone()))
        .execute(&mut *conn)
        .await?;
        written =
            written.saturating_add(usize::try_from(result.rows_affected()).unwrap_or(usize::MAX));
    }
    Ok(written)
}

/// A block number and its chain time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BlockRef {
    pub number: u64,
    pub time: NaiveDateTime,
}

fn block_ref(number: u64, timestamp: i64) -> Result<BlockRef, IndexError> {
    DateTime::from_timestamp(timestamp, 0)
        .map(|t| BlockRef {
            number,
            time: t.naive_utc(),
        })
        .ok_or_else(|| IndexError::Malformed(format!("block {number} has timestamp {timestamp}")))
}

/// `eth_chainId` of the endpoint.
pub async fn chain_id(rpc: &Rpc<'_>) -> Result<i64, IndexError> {
    let v = rpc.call("eth_chainId", json!([])).await?;
    v.get("result")
        .and_then(Value::as_str)
        .and_then(hex_to_i64)
        .ok_or_else(|| IndexError::Malformed(format!("eth_chainId returned {v}")))
}

/// The chain's `finalized` block; an endpoint that refuses or does not know
/// the tag gets the head minus [`FALLBACK_CONFIRMATIONS`].
pub async fn finalized(rpc: &Rpc<'_>) -> Result<BlockRef, IndexError> {
    let v = rpc
        .call("eth_getBlockByNumber", json!(["finalized", false]))
        .await?;
    if let Some(block) = v.get("result").filter(|r| !r.is_null()) {
        let number = block
            .get("number")
            .and_then(Value::as_str)
            .and_then(hex_u64);
        let timestamp = block
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(hex_to_i64);
        return match (number, timestamp) {
            (Some(n), Some(t)) => block_ref(n, t),
            _ => Err(IndexError::Malformed(format!(
                "the finalized block has no number/timestamp: {block}"
            ))),
        };
    }
    let n = rpc
        .head_block()
        .await?
        .saturating_sub(FALLBACK_CONFIRMATIONS);
    block_at(rpc, n).await
}

/// One block's number and chain time.
pub async fn block_at(rpc: &Rpc<'_>, number: u64) -> Result<BlockRef, IndexError> {
    let header = rpc.block_header(number).await?;
    block_ref(number, header.timestamp)
}

/// The chain times of `blocks`, and the requests they took.
async fn block_times(
    rpc: &Rpc<'_>,
    blocks: impl Iterator<Item = i64>,
) -> Result<(HashMap<i64, NaiveDateTime>, usize), IndexError> {
    let blocks: Vec<u64> = blocks.filter_map(|block| block.try_into().ok()).collect();
    let (headers, requests) = rpc.block_headers(&blocks).await?;
    let times = headers
        .into_values()
        .map(|header| {
            let (number, timestamp) = (header.number, header.timestamp);
            let time = DateTime::from_timestamp(timestamp, 0).ok_or_else(|| {
                IndexError::Malformed(format!("block {number} has timestamp {timestamp}"))
            })?;
            Ok((block_column(number)?, time.naive_utc()))
        })
        .collect::<Result<_, IndexError>>()?;
    Ok((times, requests))
}

/// The newest block that no pass reads again once the fold stands at `folded`
/// ([`UsageIndex::reread`]).
fn closed_block(folded: u64) -> u64 {
    folded.saturating_sub(REREAD_BLOCKS.unsigned_abs())
}

/// `credits.usage_index_cursor`, one row per chain.
#[derive(Clone, Debug, PartialEq, Eq, sqlx::FromRow)]
pub struct Cursor {
    pub chain_id: i64,
    pub contract: String,
    pub last_block: i64,
    pub folded_block: Option<i64>,
    pub folded_block_time: Option<NaiveDateTime>,
    pub closed_block_time: Option<NaiveDateTime>,
    pub folded_at: Option<NaiveDateTime>,
    pub full_replay_started: bool,
    pub handover_block: Option<i64>,
    pub updated_at: NaiveDateTime,
}

const CURSOR_COLUMNS: &str = "chain_id, contract, last_block, folded_block, folded_block_time, closed_block_time, folded_at, full_replay_started, handover_block, updated_at";

pub async fn cursor(pool: &PgPool, chain_id: i64) -> Result<Option<Cursor>, sqlx::Error> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {CURSOR_COLUMNS} FROM credits.usage_index_cursor WHERE chain_id = $1"
    )))
    .bind(chain_id)
    .fetch_optional(pool)
    .await
}

/// A fresh database starts at `start - 1` with the full replay recorded; an
/// existing row is kept, and one indexed from another manager is refused.
pub async fn ensure_cursor(
    pool: &PgPool,
    settings: &Settings,
    contract: &str,
) -> anyhow::Result<Cursor> {
    anyhow::ensure!(
        settings.verify_binding(contract),
        "invalid manager handover binding"
    );
    sqlx::query(
        "INSERT INTO credits.usage_index_cursor (chain_id, contract, last_block, full_replay_started, handover_block) \
         VALUES ($1, $2, $3, true, $4) ON CONFLICT (chain_id) DO NOTHING",
    )
    .bind(settings.chain_id)
    .bind(contract)
    .bind(block_column(settings.start_block)? - 1)
    .bind(settings.handover_block)
    .execute(pool)
    .await?;
    let row = cursor(pool, settings.chain_id)
        .await?
        .context("the usage cursor row vanished after its insert")?;
    if row.handover_block != settings.handover_block {
        bail!("CreditUsed cursor does not match the manager handover block");
    }
    if row.contract != contract {
        bail!(
            "credits.usage_index_cursor for chain {} was indexed from CreditsManager {} but this node is configured with {}: \
             the log would mix two managers; set CREDITS_USAGE_REPLAY_FROM_BLOCK={} to replay it from the start",
            settings.chain_id,
            row.contract,
            contract,
            settings.start_block
        );
    }
    Ok(row)
}

/// Advances the cursor of `contract`'s log from `previous`, the block the
/// window was read on top of, to `block`. A cursor rebound to another manager
/// meanwhile is not this pass's, and neither is one that no longer stands at
/// `previous` (a replay rewound it, or another pass advanced it: committing
/// the window would leave usages between the two unread): no row matches,
/// and the window's transaction rolls back.
pub async fn set_cursor(
    conn: &mut PgConnection,
    chain_id: i64,
    contract: &str,
    previous: i64,
    block: i64,
) -> Result<(), sqlx::Error> {
    let updated = sqlx::query(
        "UPDATE credits.usage_index_cursor SET last_block = $2, updated_at = timezone('UTC', now()) \
         WHERE chain_id = $1 AND contract = $3 AND last_block = $4",
    )
    .bind(chain_id)
    .bind(block)
    .bind(contract)
    .bind(previous)
    .execute(conn)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(sqlx::Error::RowNotFound);
    }
    Ok(())
}

/// Rewinds durably before a repair scan, and clears the publish marker at
/// once (the authorize lane closes until the repaired history is folded).
/// On the same manager `last_block` never moves forward, so no gap is
/// skipped. A rewind to the start block records the full replay
/// [`mark_folded`] requires and may switch managers: the new manager's log
/// then starts exactly at `from`, wherever the old one's cursor stood. A
/// partial rewind never touches another manager's cursor. Returns whether
/// the cursor row was written.
pub async fn begin_replay(
    pool: &PgPool,
    settings: &Settings,
    contract: &str,
    from: u64,
) -> Result<bool, sqlx::Error> {
    if !settings.verify_binding(contract)
        || (settings.handover_block.is_some() && from < settings.start_block)
    {
        return Ok(false);
    }
    let full = from <= settings.start_block;
    let written = sqlx::query(
        "INSERT INTO credits.usage_index_cursor AS c (chain_id, contract, last_block, full_replay_started, handover_block) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (chain_id) DO UPDATE SET \
             last_block = CASE WHEN c.contract = EXCLUDED.contract \
                 THEN LEAST(c.last_block, EXCLUDED.last_block) ELSE EXCLUDED.last_block END, \
             folded_block = NULL, folded_block_time = NULL, closed_block_time = NULL, folded_at = NULL, \
             full_replay_started = c.full_replay_started OR EXCLUDED.full_replay_started, \
             contract = EXCLUDED.contract, \
             updated_at = timezone('UTC', now()) \
         WHERE c.handover_block IS NOT DISTINCT FROM EXCLUDED.handover_block \
           AND (c.contract = EXCLUDED.contract OR (c.handover_block IS NULL AND EXCLUDED.full_replay_started))",
    )
    .bind(settings.chain_id)
    .bind(contract)
    .bind(block_column(from)? - 1)
    .bind(full)
    .bind(settings.handover_block)
    .execute(pool)
    .await?;
    Ok(written.rows_affected() == 1)
}

/// Publishes a completed fold on the row whose `last_block` is the block
/// the fold covered and whose history was replayed in full. `closed` is the
/// newest block that no later pass reads again ([`closed_block`]).
pub async fn mark_folded<'e>(
    pool: impl sqlx::PgExecutor<'e>,
    chain_id: i64,
    contract: &str,
    through: BlockRef,
    closed: BlockRef,
    now: DateTime<Utc>,
) -> Result<bool, sqlx::Error> {
    let updated = sqlx::query(
        "UPDATE credits.usage_index_cursor SET folded_block = last_block, folded_block_time = $3, closed_block_time = $6, folded_at = $4 \
         WHERE chain_id = $1 AND last_block = $2 AND full_replay_started AND contract = $5",
    )
    .bind(chain_id)
    .bind(block_column(through.number)?)
    .bind(through.time)
    .bind(now.naive_utc())
    .bind(contract)
    .bind(closed.time)
    .execute(pool)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// The readiness rule: a fold published at most [`READY_WINDOW`] ago. A pass
/// that has read past it and not settled yet, or failed there, does not close
/// the lane: a signed credit holds its price until its purchase settles or the
/// fold passes its expiry, so a purchase read and not settled still counts.
pub fn index_ready(cursor: &Cursor, now: DateTime<Utc>) -> bool {
    let folded = cursor
        .folded_block
        .is_some_and(|block| block <= cursor.last_block);
    let Some(folded_at) = cursor.folded_at.filter(|_| folded) else {
        return false;
    };
    let age = now.naive_utc().signed_duration_since(folded_at);
    age >= -CLOCK_SKEW && age <= READY_WINDOW
}

/// Appends `usages` (`ON CONFLICT DO NOTHING`); returns the rows written.
pub async fn insert_usages(
    conn: &mut PgConnection,
    chain_id: i64,
    usages: &[Usage],
) -> Result<usize, sqlx::Error> {
    let mut written = 0usize;
    for chunk in usages.chunks(INSERT_CHUNK) {
        let col = |f: fn(&Usage) -> String| chunk.iter().map(f).collect::<Vec<String>>();
        let blocks: Vec<i64> = chunk.iter().map(|u| u.block_number).collect();
        let indexes: Vec<i32> = chunk.iter().map(|u| u.log_index).collect();
        let times: Vec<Option<NaiveDateTime>> = chunk.iter().map(|u| u.block_time).collect();
        let result = sqlx::query(
            "INSERT INTO credits.usages \
                 (chain_id, block_number, log_index, contract, tx_hash, block_time, sender, credit_id, salt, \
                  credit_value, credit_expires_at, value_wei) \
             SELECT $1, b, i, c, tx, bt, s, cid, salt, cv::numeric, ce::numeric, v::numeric \
             FROM UNNEST($2::bigint[], $3::int[], $4::text[], $5::text[], $6::timestamp[], $7::text[], $8::text[], \
                         $9::text[], $10::text[], $11::text[], $12::text[]) \
                  AS u(b, i, c, tx, bt, s, cid, salt, cv, ce, v) \
             ON CONFLICT (chain_id, block_number, log_index) DO NOTHING",
        )
        .bind(chain_id)
        .bind(&blocks)
        .bind(&indexes)
        .bind(col(|u| u.contract.clone()))
        .bind(col(|u| u.tx_hash.clone()))
        .bind(&times)
        .bind(col(|u| u.sender.clone()))
        .bind(col(|u| u.credit_id.clone()))
        .bind(col(|u| u.salt.clone()))
        .bind(col(|u| u.credit_value.clone()))
        .bind(col(|u| u.credit_expires_at.clone()))
        .bind(col(|u| u.value_wei.clone()))
        .execute(&mut *conn)
        .await?;
        written =
            written.saturating_add(usize::try_from(result.rows_affected()).unwrap_or(usize::MAX));
    }
    Ok(written)
}

/// The settlement of `(since, through]`: every CreditUsed log of a credit
/// this node signed becomes a ledger effect exactly once
/// (`settlement::settle`; `since = -1` is the full pass).
pub async fn fold(
    credits: &Credits,
    chain_id: i64,
    contract: &str,
    since: i64,
    through: i64,
) -> Result<Vec<CreditUsageDiff>, ApiError> {
    super::settlement::settle(credits, chain_id, contract, since, through).await
}

/// [`fold`] under the index job's lease (`settlement::settle_fenced`).
async fn fold_fenced(
    credits: &Credits,
    chain_id: i64,
    contract: &str,
    since: i64,
    through: i64,
    fence: Option<&crate::jobs::Fence>,
) -> Result<Vec<CreditUsageDiff>, ApiError> {
    super::settlement::settle_fenced(credits, chain_id, contract, since, through, fence).await
}

/// What one pass did; the job trace and the tests read it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PassOutcome {
    pub target: u64,
    /// `last_block` when the pass returned.
    pub indexed_to: i64,
    pub requests: usize,
    pub usages_written: usize,
    /// Returned before the target: the request budget or a shutdown.
    pub paused: bool,
    pub consumed: usize,
    pub failed: usize,
    /// Logs left for later behind an earlier, unsettled use of their credit
    /// (`settlement::DEFERRED`): settled by a pass that covers both, the
    /// operator's reconcile when this one's window has moved past them.
    pub deferred: usize,
    pub published: bool,
}

/// The index state: the ONE pool and client, the credits component the fold
/// debits through, and the process-local window width.
pub struct UsageIndex {
    pub pool: PgPool,
    pub http: Outbound,
    pub settings: Settings,
    pub credits: Credits,
    span: AtomicU64,
    ceiling: AtomicU64,
    replay_requested: AtomicBool,
    /// The NAME executor the registry pairs with this index's manager
    /// (lowercase), whose `Executed` logs the index reads with the manager's
    /// whenever the registry lists it, whether routes are on or not: a route
    /// issued before a restart that turned them off can still be spent within
    /// its life. Empty for any other manager: another manager's executor runs
    /// inside `useCredits` calls whose `CreditsUsed` this index never asks for.
    name_executors: Vec<String>,
}

impl UsageIndex {
    pub fn new(credits: Credits, http: Outbound, settings: Settings) -> Self {
        let manager = settings
            .contract
            .as_deref()
            .and_then(|c| c.parse::<alloy_primitives::Address>().ok());
        let name_executors = u64::try_from(settings.chain_id)
            .ok()
            .zip(manager)
            .and_then(|(chain, manager)| super::name_route::registry_executor(chain, manager))
            .map(|a| format!("{a:#x}"))
            .into_iter()
            .collect();
        Self {
            pool: credits.pool.clone(),
            http,
            settings,
            credits,
            span: AtomicU64::new(INITIAL_SPAN),
            ceiling: AtomicU64::new(MAX_SPAN),
            replay_requested: AtomicBool::new(false),
            name_executors,
        }
    }

    /// The index with `executors` for the NAME executors the registry lists.
    #[cfg(test)]
    pub fn with_name_executors(mut self, executors: Vec<String>) -> Self {
        self.name_executors = executors;
        self
    }

    /// `credits_usage_index_ready` and `credits_usage_index_lag_seconds`
    /// as [`Self::ready_at`] reads the lane at `now`; the lag is from the
    /// last folded block's time, set only while the lane is open.
    #[allow(clippy::cast_precision_loss, reason = "a lag in seconds for a gauge")]
    pub async fn record_readiness(&self, now: DateTime<Utc>) {
        let ready = self.ready_at(now).await;
        let lag = ready
            .as_ref()
            .and_then(|c| c.folded_block_time)
            .map(|t| (now.naive_utc() - t).num_milliseconds() as f64 / 1000.0);
        super::metrics::usage_index(ready.is_some(), lag);
    }

    /// The cursor row when the authorize lane may mint at `now`; a
    /// database error reads as not ready (fail closed).
    pub async fn ready_at(&self, now: DateTime<Utc>) -> Option<Cursor> {
        if !self.settings.is_configured() {
            return None;
        }
        match cursor(&self.pool, self.settings.chain_id).await {
            Ok(Some(row))
                if index_ready(&row, now)
                    && self.settings.verify_binding(&row.contract)
                    && Some(&row.contract) == self.settings.contract.as_ref()
                    && row.handover_block == self.settings.handover_block
                    && row.handover_block.is_none_or(|first| {
                        row.full_replay_started
                            && row.folded_block.is_some_and(|fold| fold >= first)
                    }) =>
            {
                Some(row)
            }
            Ok(_) => None,
            Err(e) => {
                tracing::warn!(error = %e, "credits-usage-index: cannot read the cursor; the authorize lane stays closed");
                None
            }
        }
    }

    fn widen(&self) {
        let ceiling = self.ceiling.load(Ordering::Relaxed);
        let span = self.span.load(Ordering::Relaxed);
        self.span.store(
            span.saturating_mul(2).min(ceiling).max(1),
            Ordering::Relaxed,
        );
    }

    /// The endpoint took a narrower window than asked: that width is its ceiling.
    fn learn(&self, width: u64) {
        let width = width.max(1);
        self.ceiling.store(width, Ordering::Relaxed);
        self.span.store(width, Ordering::Relaxed);
    }

    /// The usages and NAME executions of `[from, to]`, the block the answer
    /// reached and the requests it took, those for the times its logs came
    /// without included.
    async fn read_window(
        &self,
        rpc: &Rpc<'_>,
        contract: &str,
        from: u64,
        to: u64,
    ) -> Result<(Vec<Usage>, Vec<Execution>, u64, usize), IndexError> {
        let (addresses, topics) = if self.name_executors.is_empty() {
            (json!([contract]), json!([[CREDIT_USED_TOPIC]]))
        } else {
            let mut addresses = vec![contract.to_string()];
            addresses.extend(self.name_executors.iter().cloned());
            (
                json!(addresses),
                json!([[CREDIT_USED_TOPIC, CREDITS_USED_TOPIC, EXECUTED_TOPIC]]),
            )
        };
        let (logs, reached, used) = rpc.get_logs_matching(from, to, &addresses, &topics).await?;
        let (mut usages, executions) = decode_window(&logs, contract, &self.name_executors)?;
        let untimed = usages.iter().filter(|u| u.block_time.is_none());
        let (times, asked) = block_times(rpc, untimed.map(|u| u.block_number)).await?;
        for usage in &mut usages {
            let time = times.get(&usage.block_number).copied();
            usage.block_time = usage.block_time.or(time);
        }
        Ok((usages, executions, reached, used + asked))
    }

    /// Refuses an endpoint of another chain. Asked by every pass and before a
    /// stored use gets its time: one URL can come to serve another chain.
    async fn check_chain(&self, rpc: &Rpc<'_>) -> anyhow::Result<()> {
        let chain = chain_id(rpc).await.context("eth_chainId")?;
        anyhow::ensure!(
            chain == self.settings.chain_id,
            "RPC_ENDPOINT_POLYGON serves chain {chain} but COLLECTIONS_CHAIN_ID is {}: refusing to index another chain's logs",
            self.settings.chain_id
        );
        Ok(())
    }

    /// Gives the uses stored without a time that are not settled yet the one
    /// of their block, if their credit's share was raised: only then does the
    /// time price them. Returns the requests it took.
    pub(super) async fn time_stored_usages(
        &self,
        contract: &str,
        ctx: Option<&JobContext>,
    ) -> anyhow::Result<usize> {
        let Some(url) = self.settings.rpc_url.as_deref() else {
            return Ok(0);
        };
        let blocks: Vec<i64> = sqlx::query_scalar(
            "SELECT DISTINCT u.block_number FROM credits.superseded_purchase_shares raised \
             JOIN credits.usages u ON u.salt = raised.authorization_id \
             WHERE u.chain_id = $1 AND u.contract = $2 AND u.block_time IS NULL \
               AND NOT EXISTS (SELECT 1 FROM credits.usage_settlements s \
                               WHERE s.chain_id = u.chain_id AND s.block_number = u.block_number AND s.log_index = u.log_index)",
        )
        .bind(self.settings.chain_id)
        .bind(contract)
        .fetch_all(&self.pool)
        .await?;
        if blocks.is_empty() {
            return Ok(0);
        }
        let rpc = Rpc::at(&self.http, url);
        self.check_chain(&rpc).await?;
        let (times, asked) = block_times(&rpc, blocks.into_iter()).await?;
        let (blocks, times): (Vec<i64>, Vec<NaiveDateTime>) = times.into_iter().unzip();
        let mut tx = self.pool.begin().await?;
        sqlx::query(
            "UPDATE credits.usages u SET block_time = b.time \
             FROM UNNEST($3::bigint[], $4::timestamp[]) AS b(number, time) \
             WHERE u.chain_id = $1 AND u.contract = $2 AND u.block_number = b.number AND u.block_time IS NULL",
        )
        .bind(self.settings.chain_id)
        .bind(contract)
        .bind(blocks)
        .bind(times)
        .execute(&mut *tx)
        .await?;
        if let Some(ctx) = ctx {
            ctx.check_fence(&mut tx).await?;
        }
        tx.commit().await?;
        Ok(asked)
    }

    /// Reads the [`REREAD_BLOCKS`] up to the cursor again and adds what the
    /// earlier read missed. The cursor stays where it is. The pass's budget
    /// does not count these requests, so a small one still advances. A window
    /// is no wider than the endpoint was seen to take.
    async fn reread(
        &self,
        rpc: &Rpc<'_>,
        contract: &str,
        last_block: i64,
        ctx: Option<&JobContext>,
        outcome: &mut PassOutcome,
    ) -> Result<(), IndexError> {
        let from = (last_block + 1 - REREAD_BLOCKS).max(block_column(self.settings.start_block)?);
        let (Ok(mut next), Ok(to)) = (u64::try_from(from), u64::try_from(last_block)) else {
            return Ok(());
        };
        while next <= to {
            if ctx.is_some_and(|c| c.is_cancelled()) {
                return Ok(());
            }
            let span = self.span.load(Ordering::Relaxed).max(1);
            let upper = next.saturating_add(span - 1).min(to);
            let (usages, executions, reached, _) =
                self.read_window(rpc, contract, next, upper).await?;
            let mut tx = self.pool.begin().await?;
            let written = insert_usages(&mut tx, self.settings.chain_id, &usages).await?;
            insert_executions(&mut tx, self.settings.chain_id, contract, &executions).await?;
            if let Some(ctx) = ctx {
                ctx.check_fence(&mut tx).await?;
            }
            tx.commit().await?;
            outcome.usages_written += written;
            if written > 0 {
                tracing::warn!(
                    from = next,
                    to = reached,
                    written,
                    "credits-usage-index: the endpoint had left out logs of blocks already read"
                );
            }
            next = reached + 1;
        }
        Ok(())
    }

    /// Indexes `[from, to]` with at most `budget` requests, each accepted
    /// window committed with its cursor advance.
    #[allow(
        clippy::too_many_arguments,
        reason = "the range, its budget and the job/outcome sinks are independent inputs"
    )]
    pub async fn sync_range(
        &self,
        rpc: &Rpc<'_>,
        contract: &str,
        from: u64,
        to: u64,
        budget: usize,
        ctx: Option<&JobContext>,
        outcome: &mut PassOutcome,
    ) -> Result<(), IndexError> {
        let chain_id = self.settings.chain_id;
        let mut next = from;
        while next <= to {
            if ctx.is_some_and(|c| c.is_cancelled()) || outcome.requests >= budget {
                outcome.paused = true;
                return Ok(());
            }
            let span = self.span.load(Ordering::Relaxed).max(1);
            let upper = next.saturating_add(span - 1).min(to);
            let (usages, executions, reached, used) =
                self.read_window(rpc, contract, next, upper).await?;
            outcome.requests += used;
            if reached < upper {
                self.learn(reached - next + 1);
            } else {
                self.widen();
            }
            let upper = reached;
            let upper_col = block_column(upper)?;
            let mut tx = self.pool.begin().await?;
            let written = insert_usages(&mut tx, chain_id, &usages).await?;
            insert_executions(&mut tx, chain_id, contract, &executions).await?;
            set_cursor(
                &mut tx,
                chain_id,
                contract,
                block_column(next)? - 1,
                upper_col,
            )
            .await?;
            // Last before the commit: a pass whose lease another process
            // took commits nothing ([`crate::jobs::Fence::check`]).
            if let Some(ctx) = ctx {
                ctx.check_fence(&mut tx).await?;
            }
            tx.commit().await?;
            outcome.usages_written += written;
            outcome.indexed_to = upper_col;
            if !usages.is_empty() {
                tracing::info!(
                    chain_id,
                    from = next,
                    to = upper,
                    logs = usages.len(),
                    written,
                    "credits-usage-index: indexed range"
                );
            }
            if let Some(ctx) = ctx {
                ctx.progress(format!(
                    "indexed to block {upper} of {to} ({} requests this pass)",
                    outcome.requests
                ));
            }
            next = upper + 1;
        }
        Ok(())
    }

    /// The `credits-usage-index` job's pass ([`super::State::spawn_jobs`]):
    /// [`Self::run_pass`], folding only when `gate` lets this pass write
    /// (`OPS_WRITES_ENABLED`); a skipped fold says so in the job's progress.
    pub(super) async fn gated_pass(
        &self,
        ctx: Option<&JobContext>,
        gate: &crate::shared::writes::PassGate,
        writes_enabled: bool,
    ) -> anyhow::Result<PassOutcome> {
        let allowed = gate.allows(writes_enabled);
        let outcome = self.run_pass(ctx, allowed).await;
        // After every pass, a failed one included: the lane's state is what
        // the gauges report, not the pass's success.
        self.record_readiness(Utc::now()).await;
        let outcome = outcome?;
        if let (false, Some(ctx)) = (allowed, ctx) {
            ctx.progress(format!(
                "indexed to {}; not folded, not published: {}",
                outcome.indexed_to,
                crate::shared::writes::WRITES_DISABLED_MESSAGE
            ));
        }
        Ok(outcome)
    }

    /// One [`Self::run_pass`], with its fold, for a local test stack that
    /// starts no jobs. A normal build does not have it.
    #[cfg(feature = "test-support")]
    pub async fn run_pass_for_tests(&self) -> anyhow::Result<PassOutcome> {
        self.run_pass(None, true).await
    }

    /// One pass: replay if asked, catch up to the finalized block under the
    /// request budget, fold the new usages, publish when still at the head.
    /// With `fold_enabled` false (`OPS_WRITES_ENABLED` off: the fold debits
    /// the ledger) the pass indexes the log and stops before the fold, so
    /// nothing is published and the authorize lane closes once the last fold
    /// is [`READY_WINDOW`] old (the write gate refuses it at once).
    pub(super) async fn run_pass(
        &self,
        ctx: Option<&JobContext>,
        fold_enabled: bool,
    ) -> anyhow::Result<PassOutcome> {
        let settings = &self.settings;
        let (Some(rpc_url), Some(contract)) =
            (settings.rpc_url.as_deref(), settings.contract.as_deref())
        else {
            bail!(
                "the credits usage index needs RPC_ENDPOINT_POLYGON and CREDITS_MANAGER_CONTRACT"
            );
        };
        let rpc = Rpc::at(&self.http, rpc_url);
        self.check_chain(&rpc).await?;
        // The replay counts as done only once its rewind is durable: a failed
        // write leaves it requested, and the next pass tries again.
        let replay = settings
            .replay_from_block
            .filter(|_| !self.replay_requested.load(Ordering::SeqCst));
        // A full replay rebinds the cursor to this manager, so it runs before the
        // check that refuses a cursor indexed from another one; a partial replay
        // never rewinds another manager's cursor.
        let full = replay.filter(|&from| from <= settings.start_block);
        if let Some(from) = full {
            let started = begin_replay(&self.pool, settings, contract, from)
                .await
                .context("beginning the replay")?;
            anyhow::ensure!(started, "the replay conflicts with the manager handover");
            self.replay_requested.store(true, Ordering::SeqCst);
        }
        let mut row = ensure_cursor(&self.pool, settings, contract).await?;
        if let Some(from) = replay {
            if full.is_none() {
                let written = begin_replay(&self.pool, settings, contract, from)
                    .await
                    .context("beginning the replay")?;
                anyhow::ensure!(
                    written,
                    "the usage cursor was rebound to another manager during the replay"
                );
                self.replay_requested.store(true, Ordering::SeqCst);
            }
            row = cursor(&self.pool, settings.chain_id)
                .await?
                .context("cursor row after the replay rewind")?;
            tracing::warn!(
                chain_id = settings.chain_id,
                from,
                "credits-usage-index: replay started; the authorize lane is closed until it is folded"
            );
        }
        let final_block = finalized(&rpc).await.context("the finalized block")?;
        let target = match settings.stop_block {
            Some(stop) if stop < final_block.number => stop,
            _ => final_block.number,
        };
        let mut outcome = PassOutcome {
            target,
            indexed_to: row.last_block,
            ..Default::default()
        };
        self.reread(&rpc, contract, row.last_block, ctx, &mut outcome)
            .await
            .context("eth_getLogs of the last blocks")?;
        let from = u64::try_from(row.last_block.saturating_add(1))
            .with_context(|| format!("usage cursor at negative block {}", row.last_block))?;
        if from <= target {
            self.sync_range(
                &rpc,
                contract,
                from,
                target,
                settings.requests_per_pass,
                ctx,
                &mut outcome,
            )
            .await
            .context("eth_getLogs")?;
            if outcome.paused {
                return Ok(outcome);
            }
        }
        if !fold_enabled {
            if let Some(ctx) = ctx {
                ctx.progress(format!(
                    "indexed to {target}; operator-plane writes off or held: not folded, not published"
                ));
            }
            return Ok(outcome);
        }
        outcome.requests += self
            .time_stored_usages(contract, ctx)
            .await
            .context("the time of a use stored without one")?;
        let target_col = block_column(target)?;
        // `-1`, the full pass, only before a first fold.
        let since = row
            .folded_block
            .map_or(-1, |folded| (folded - REREAD_BLOCKS).max(0))
            .min(target_col);
        let diffs = fold_fenced(
            &self.credits,
            settings.chain_id,
            contract,
            since,
            target_col,
            ctx.and_then(JobContext::fence),
        )
        .await
        .map_err(|e| anyhow::anyhow!("folding the usages: {e}"))?;
        outcome.consumed = diffs.iter().filter(|d| d.consumed && !d.replayed).count();
        outcome.failed = diffs
            .iter()
            .filter(|d| !d.consumed && d.kind != super::settlement::DEFERRED)
            .count();
        let deferred: Vec<&str> = diffs
            .iter()
            .filter(|d| d.kind == super::settlement::DEFERRED)
            .map(|d| d.credit_id.as_str())
            .collect();
        outcome.deferred = deferred.len();
        if !deferred.is_empty() {
            tracing::warn!(count = deferred.len(), credit_ids = ?deferred, "credits-usage: logs left behind an earlier, unsettled use of their credit; a pass covering both (the reconcile) settles them");
        }
        if settings.stop_block.is_some_and(|s| s < final_block.number) {
            if let Some(ctx) = ctx {
                ctx.progress(format!("indexed to {target}: CREDITS_USAGE_STOP_BLOCK holds the index short, not published"));
            }
            return Ok(outcome);
        }
        let latest = finalized(&rpc)
            .await
            .context("the finalized block after the fold")?;
        if latest.number.saturating_sub(target) > HEAD_LAG_BLOCKS {
            if let Some(ctx) = ctx {
                ctx.progress(format!("folded at {target} but finalized moved to {}; publishing after the next catch-up", latest.number));
            }
            return Ok(outcome);
        }
        let through = if target == final_block.number {
            final_block
        } else {
            block_at(&rpc, target).await.context("the target block")?
        };
        let closed = block_at(&rpc, closed_block(target))
            .await
            .context("the newest block not read again")?;
        // The publication commits under the fence too: a pass that lost its
        // lease does not open the authorize lane on its own reading.
        outcome.published = async {
            let mut tx = self.pool.begin().await?;
            let published = mark_folded(
                &mut *tx,
                settings.chain_id,
                contract,
                through,
                closed,
                Utc::now(),
            )
            .await?;
            if let Some(ctx) = ctx {
                ctx.check_fence(&mut tx).await?;
            }
            tx.commit().await?;
            Ok::<_, IndexError>(published)
        }
        .await
        .context("publishing the fold")?;
        if !outcome.published {
            tracing::warn!(
                chain_id = settings.chain_id,
                target,
                "credits-usage-index: fold not published (cursor moved or no full replay recorded)"
            );
        }
        if let Some(ctx) = ctx {
            ctx.progress(format!(
                "folded at block {target}: {} usages written, {} pledges consumed, {} debits refused, {} deferred; published={}",
                outcome.usages_written, outcome.consumed, outcome.failed, outcome.deferred, outcome.published
            ));
        }
        Ok(outcome)
    }
}

/// The expiry bound of `credits.authorizations`: the chain time up to which
/// the CreditUsed index of `$chain` is folded and closed to late logs, never
/// past `$now`. Spliced into the sweep statements.
///
/// A signed credit can be used on chain until its expiry whatever this
/// database says, and a pass can still find a log that an earlier one missed
/// ([`REREAD_BLOCKS`]), so a pledge stays held until no pass reads again the
/// blocks up to that expiry. Nothing else stands in for that reading: the bound is `-infinity`
/// before a first fold, while a replay rebuilds the fold, and on a node with
/// no index configured (`$chain` NULL), so no pledge is ever released by the
/// clock alone. It is released once an index folds past it.
///
/// The fold only speaks for its own manager's log. A credit signed for
/// another manager (`credits.authorizations.contract`, kept from before a
/// manager switch) is bounded by `-infinity`: no sweep releases it, since
/// nothing reads the chain it could have been used on. It stays held until
/// it is settled against that manager's log or released by hand.
pub(crate) fn expiry_bound_sql(now_param: &str, chain_param: &str) -> String {
    fold_bound_sql(now_param, chain_param, "credits.authorizations.contract")
}

/// The chain time of the newest block the CreditUsed index of `$chain` has
/// folded and reads no more, while a fold stands (a build without that column
/// leaves it behind when it starts a replay), for the
/// manager in `contract_column` (a NULL column takes the index's own manager),
/// never past `$now`, and `-infinity` while that index can't say: no cursor,
/// a cursor of another manager, or no fold yet. The one bound every sweep that
/// waits on the index splices in: the credits' expiry ([`expiry_bound_sql`])
/// and the NAME routes' purge (`maintenance::TICK_SQL`).
pub(crate) fn fold_bound_sql(now_param: &str, chain_param: &str, contract_column: &str) -> String {
    format!(
        "LEAST({now_param}, \
         COALESCE((SELECT c.closed_block_time FROM credits.usage_index_cursor c WHERE c.chain_id = {chain_param}::bigint AND c.folded_block IS NOT NULL \
                   AND ({contract_column} IS NULL OR c.contract = {contract_column})), \
                  '-infinity'::timestamp))"
    )
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    /// The CreditUsed log of block 0x5a034c4 on Polygon (manager
    /// 0x8b3a...8cc5), captured 2026-09-25 from rpc.decentraland.org/polygon.
    pub(crate) const CAPTURED_LOG: &str = r#"{
        "address": "0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5",
        "topics": [
            "0xa68d6ae15d7c3b8ca4d13dbccb4762b825753f5bbafab66b88d893af0c1b7179",
            "0x000000000000000000000000f4ab0b827863352bb551027c385c9e5476fe2cf9",
            "0xd22b50d84aabdb817fb5ca9b6678122f3de586a6749a5a544fd04e97ca51a5fa"
        ],
        "data": "0x000000000000000000000000000000000000000000000001a055690d9db8000000000000000000000000000000000000000000000000000000000000f2a523807230758daa7ee19926df144b3171b155d9fe7e866ac8c56d1d3f53d485b5d65700000000000000000000000000000000000000000000000014d1120d7b160000",
        "blockNumber": "0x5a034c4",
        "logIndex": "0x83",
        "transactionHash": "0xcddf80dc3ecd13c96865beb66f47b317e8e71044b9d57bcdb005fd9be24ae6f1",
        "blockTimestamp": "0x6ab58d9a",
        "removed": false
    }"#;

    #[test]
    fn the_captured_log_decodes_salt_value_and_sender() {
        let log: RpcLog = serde_json::from_str(CAPTURED_LOG).unwrap();
        let u = decode_log(&log).unwrap();
        assert_eq!(u.block_number, 0x5a034c4);
        assert_eq!(u.log_index, 0x83);
        assert_eq!(u.sender, "0xf4ab0b827863352bb551027c385c9e5476fe2cf9");
        assert_eq!(
            u.credit_id,
            "0xd22b50d84aabdb817fb5ca9b6678122f3de586a6749a5a544fd04e97ca51a5fa"
        );
        assert_eq!(
            u.salt, "0x7230758daa7ee19926df144b3171b155d9fe7e866ac8c56d1d3f53d485b5d657",
            "the salt is the struct's, not the indexed creditId"
        );
        assert_eq!(u.credit_value, "30000000000000000000");
        assert_eq!(u.credit_expires_at, "4070908800");
        assert_eq!(
            u.value_wei, "1500000000000000000",
            "a partial use of a 30 MANA credit"
        );
        assert_eq!(u.block_time.unwrap().and_utc().timestamp(), 0x6ab58d9a);
    }

    #[test]
    fn a_log_index_past_i32_is_refused() {
        let mut log: RpcLog = serde_json::from_str(CAPTURED_LOG).unwrap();
        log.log_index = "0x80000000".into();
        assert!(decode_log(&log).unwrap_err().contains("bad logIndex"));
    }

    #[test]
    fn a_foreign_or_short_log_is_refused() {
        let mut log: RpcLog = serde_json::from_str(CAPTURED_LOG).unwrap();
        log.data.truncate(130);
        assert!(decode_log(&log).unwrap_err().contains("256"));
        let mut log: RpcLog = serde_json::from_str(CAPTURED_LOG).unwrap();
        log.topics[0] = "0xbf0c0494baf6ed7e1481b0ec6d3ed75f70442f3ac8d509e54e80251640471373".into();
        assert!(decode_log(&log).is_err(), "CreditsUsed is another event");
        let mut log: RpcLog = serde_json::from_str(CAPTURED_LOG).unwrap();
        log.transaction_hash = None;
        assert!(decode_log(&log).is_err());
    }

    /// A window of one `useCredits` running the executor: `Executed`, the
    /// captured CreditUsed moved into its transaction, `CreditsUsed`.
    fn route_window() -> (Vec<RpcLog>, String, String) {
        use alloy_sol_types::SolValue;
        let mut used: RpcLog = serde_json::from_str(CAPTURED_LOG).unwrap();
        let manager = normalize_address(&used.address).unwrap();
        let executor = "0x00000000000000000000000000000000000000e1".to_string();
        let tx = used.transaction_hash.clone().unwrap();
        let call = crate::credits::name_route::route::ExecutorCall {
            target: alloy_primitives::Address::repeat_byte(0xaa),
            data: vec![1u8, 2, 3].into(),
            extra: U256::from(5u8).abi_encode().into(),
        };
        let log = |address: &str, topics: Vec<String>, data: String, index: u64| RpcLog {
            address: address.to_string(),
            topics,
            data,
            block_number: used.block_number.clone(),
            log_index: format!("0x{index:x}"),
            transaction_hash: Some(tx.clone()),
            ..used.clone()
        };
        let executed = log(
            &executor,
            vec![EXECUTED_TOPIC.to_string()],
            format!("0x{}", alloy_primitives::hex::encode(call.abi_encode())),
            0x80,
        );
        let sender_topic = used.topics[1].clone();
        let closing = log(
            &manager,
            vec![CREDITS_USED_TOPIC.to_string(), sender_topic],
            format!("0x{}", "0".repeat(128)),
            0x84,
        );
        used.address = manager.clone();
        (vec![executed, used, closing], manager, executor)
    }

    #[test]
    fn a_window_pairs_each_execution_with_the_call_it_ran_in() {
        let (logs, manager, executor) = route_window();
        let (usages, executions) =
            decode_window(&logs, &manager, std::slice::from_ref(&executor)).unwrap();
        assert_eq!(usages.len(), 1);
        assert_eq!(executions.len(), 1);
        let e = &executions[0];
        assert_eq!(
            (
                e.log_index,
                e.credits_used_log_index,
                e.sender.as_str(),
                e.fee_wei.as_str()
            ),
            (
                0x80,
                0x84,
                "0xf4ab0b827863352bb551027c385c9e5476fe2cf9",
                "5"
            )
        );
        let data = crate::credits::name_route::route::execute_data(
            alloy_primitives::Address::repeat_byte(0xaa),
            &[1, 2, 3],
            U256::from(5u8),
        );
        assert_eq!(
            e.data_hash,
            format!("{:#x}", crate::credits::name_route::route::data_hash(&data))
        );
    }

    /// An earlier `useCredits` in the same transaction (its `CreditsUsed`
    /// before the `Executed`) does not close the execution.
    #[test]
    fn an_execution_is_closed_by_the_first_credits_used_after_it() {
        let (mut logs, manager, executor) = route_window();
        let mut earlier = logs[2].clone();
        earlier.log_index = "0x10".to_string();
        logs.insert(0, earlier);
        let (_, executions) =
            decode_window(&logs, &manager, std::slice::from_ref(&executor)).unwrap();
        assert_eq!(executions.len(), 1);
        assert_eq!(executions[0].credits_used_log_index, 0x84);
    }

    #[test]
    fn a_window_the_chain_could_not_hold_is_refused() {
        let (logs, manager, executor) = route_window();
        let executors = std::slice::from_ref(&executor);
        let refused = |logs: &[RpcLog], executors: &[String]| match decode_window(
            logs, &manager, executors,
        ) {
            Err(IndexError::Decode { detail, .. }) => detail,
            other => panic!("{other:?}"),
        };
        assert!(
            refused(&logs[..2], executors).contains("no CreditsUsed after it"),
            "an execution no CreditsUsed closes"
        );
        assert!(
            refused(&logs, &[]).contains("was not asked for"),
            "an Executed of an executor not listed"
        );
        let mut foreign = logs.clone();
        foreign[2].address = executor.clone();
        assert!(
            refused(&foreign, executors).contains("was not asked for"),
            "a CreditsUsed of another address"
        );
        let mut cut = logs.clone();
        let short = cut[0].data.len() - 2;
        cut[0].data.truncate(short);
        assert!(refused(&cut, executors).contains("not an executor call"));
        let mut other = logs.clone();
        other[0].topics[0] = format!("0x{}", "11".repeat(32));
        assert!(refused(&other, executors).contains("was not asked for"));
    }

    #[test]
    fn index_readiness_requires_a_recent_fold() {
        let now = Utc::now();
        let row = |last: i64, folded: Option<i64>, at: Option<DateTime<Utc>>| Cursor {
            chain_id: CHAIN_POLYGON,
            contract: "0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5".into(),
            last_block: last,
            folded_block: folded,
            folded_block_time: at.map(|t| t.naive_utc()),
            closed_block_time: at.map(|t| t.naive_utc()),
            folded_at: at.map(|t| t.naive_utc()),
            full_replay_started: true,
            handover_block: None,
            updated_at: now.naive_utc(),
        };
        assert!(!index_ready(&row(100, None, None), now));
        assert!(
            index_ready(&row(101, Some(100), Some(now)), now),
            "a pass has read past the fold"
        );
        assert!(
            !index_ready(&row(99, Some(100), Some(now)), now),
            "a replay stands under the fold"
        );
        assert!(!index_ready(
            &row(100, Some(100), Some(now - ChronoDuration::minutes(11))),
            now
        ));
        assert!(!index_ready(
            &row(100, Some(100), Some(now + ChronoDuration::minutes(2))),
            now
        ));
        assert!(
            index_ready(
                &row(100, Some(100), Some(now + ChronoDuration::seconds(30))),
                now
            ),
            "stamped by a clock a little ahead"
        );
        assert!(index_ready(
            &row(100, Some(100), Some(now - ChronoDuration::minutes(2))),
            now
        ));
    }

    #[test]
    fn settings_redact_the_rpc_url_and_know_each_chains_start() {
        let s = Settings {
            rpc_url: Some("https://rpc.example/v1/SECRET".into()),
            ..Settings::default()
        };
        assert!(!format!("{s:?}").contains("SECRET"));
        assert_eq!(
            Settings::default_start_block(CHAIN_POLYGON),
            START_BLOCK_POLYGON
        );
        assert_eq!(Settings::default_start_block(CHAIN_AMOY), START_BLOCK_AMOY);
        assert_eq!(Settings::default_start_block(1), 0);
        assert!(
            !s.is_configured(),
            "off until CREDITS_USAGE_INDEX_ENABLED and a contract"
        );
        assert_eq!(
            normalize_address(" 0x8B3A40CA1B6F5CAFC99D112A4D02E897D1FD8CC5 ").as_deref(),
            Some("0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5")
        );
        assert_eq!(normalize_address("0x1234"), None);
    }
}
