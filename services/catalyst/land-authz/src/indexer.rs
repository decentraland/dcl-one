//! The LAND authorization indexer as one `jobs::spawn_periodic` pass:
//! `eth_getLogs` over the two registries through the ONE client, appended to
//! `land_authz.authz_event` in `UNNEST` chunks with the cursor advanced in the
//! same transaction (a `kill -9` between passes re-fetches at most one range
//! and `ON CONFLICT DO NOTHING` drops the duplicates; a stored event that
//! differs from the answer is deleted first, and one the answer leaves out
//! only when its block rules it out), a bounded number of
//! log, header and repair requests per pass (a full replay is many passes,
//! each leaving a durable `last_block`), then the fold of the touched keys
//! into `token_right` / `estate_land` / `account_right` and, only when the
//! confirmed head is within [`HEAD_LAG_BLOCKS`] of what was indexed, the
//! publish marker `folded_block`. The index stays `Settings::confirmations`
//! blocks behind the head, and every pass first compares the cursor block's
//! stored hash with the chain: on a mismatch (a reorg past that depth) it
//! rewinds to the checkpoint kept [`CHECKPOINT_DEPTH_BLOCKS`] or more below
//! the cursor when the chain still has that block, or to the start block
//! otherwise, deletes the log past the rewind and the rights it decided,
//! and the next passes re-index and refold. Readers
//! trust the fold ([`observation_ready`]) while `folded_at` is at most
//! [`READY_WINDOW`] old and the fold is current: `folded_block = last_block`
//! (the old server's rule, [`index_ready`]), or no authorization event walked
//! past `folded_block`, so a pass between its walk and its publish does not
//! take every LAND check down.
//!
//! A transfer also keeps its sender and transaction, which no fold reads:
//! the activity's transfer leg does. After publishing, a pass repairs the
//! older transfers indexed without them ([`repair_transfer_parties`]), as it
//! repairs legacy block times.
//!
//! The fold is deterministic over the log (DATABASE.md rule 5): every leg is
//! decided by the single latest event that touches its key, so a rebuild is
//! the same three statements with `since = -1`; an incremental pass folds
//! only the keys an event past the previous `folded_block` touched, and
//! arrives at the same rows because each key's history is read whole.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::chain_index::runtime::walker::BlockEvidence;
use crate::chain_index::runtime::{Budget, ScanRange};
use alloy_primitives::{Address, B256, Bloom, BloomInput};
use anyhow::{Context, bail};
use chrono::{DateTime, Duration as ChronoDuration, NaiveDateTime, Utc};
use serde_json::json;
use sqlx::{PgConnection, PgPool};

use super::events::{
    ALL_TOPICS, AuthzEvent, DecodeError, EstateDataEvent, TOPIC_TRANSFER_3, TOPIC_TRANSFER_5,
    TOPIC_TRANSFER_6, decode_estate_data, decode_log, is_data_topic,
};
use super::{KIND_ADD_LAND, KIND_REMOVE_LAND, KIND_TRANSFER, LandAuthzState, Settings};
use crate::jobs::JobContext;

use crate::chain_index::logs::{Kept, accrue, block_logs, keeps_logs};
use crate::chain_index::rpc::{BlockHeader, HEADER_BATCH, RpcLog, hex_to_i64};
use crate::chain_index::rpc::{Rpc, RpcCost, RpcError};
use crate::shared::casts::{RowCount, len_i64, saturating_i64};

/// A block height as its `bigint` column, saturated. Heights read from the
/// chain are at most the head, which a pass checks against the `i64` range;
/// only a `LAND_AUTHZ_REPLAY_FROM_BLOCK` past it can saturate.
fn row_block(n: u64) -> i64 {
    saturating_i64(n)
}

impl From<RpcError> for IndexError {
    fn from(error: RpcError) -> Self {
        match error {
            RpcError::Counted { source, .. } => Self::from(*source),
            RpcError::Budget { upper, requests } => Self::Budget { upper, requests },
            RpcError::Transport(message) => Self::Transport(message),
            RpcError::Rpc(message) | RpcError::Malformed(message) => Self::Rpc(message),
            RpcError::BlockUnavailable(_) => Self::Rpc(error.to_string()),
            RpcError::Provider(error) => Self::Transport(error.to_string()),
        }
    }
}

/// Publish a fold only when the confirmed head (the head less
/// `Settings::confirmations`) has not moved further than this past the
/// indexed block: a fold of an old snapshot is not "current rights".
pub const HEAD_LAG_BLOCKS: u64 = 25;
/// The least depth below the cursor of the checkpoint a reorg rewinds to:
/// past Ethereum's finality (two epochs, 64 blocks) on top of the
/// confirmation depth. A pass whose cursor hash matched moves the
/// checkpoint up once it is twice this far behind, so a rewind re-reads
/// fewer than `2 * CHECKPOINT_DEPTH_BLOCKS` blocks plus the blocks indexed
/// since. A reorg that also replaced the checkpoint block rewinds to the
/// start block: a full replay.
pub const CHECKPOINT_DEPTH_BLOCKS: u64 = 128;
/// How old a published fold may be before LAND rights become unavailable (a stopped indexer).
pub const READY_WINDOW: ChronoDuration = ChronoDuration::minutes(30);
/// Rows per `INSERT ... UNNEST` statement.
const INSERT_CHUNK: usize = 1_000;
/// Chain/host clocks may differ slightly; authorization still uses strict chain time.
pub const HEADER_CLOCK_SKEW_SECONDS: i64 = 60;
/// Retry batch support after this many fallback fetches, without restarting.
pub const HEADER_BATCH_RETRY_FETCHES: usize = 4;
/// Repair cannot hold up the next live pass after publishing current rights.
pub const LEGACY_REPAIR_TIME_LIMIT: std::time::Duration = std::time::Duration::from_secs(30);
/// Keys one batch of [`fill_token_times`] reads: at most this many rows
/// written, locked and captured by the account listing in one statement.
pub const TOKEN_TIME_FILL_BATCH: i64 = 1_000;
/// How long one pass spends in [`fill_token_times`], after the repairs and
/// within [`LEGACY_REPAIR_TIME_LIMIT`].
pub(crate) const TOKEN_TIME_FILL_BUDGET: std::time::Duration = std::time::Duration::from_secs(10);
/// No batch of [`fill_token_times`] starts this close to the end of
/// [`LEGACY_REPAIR_TIME_LIMIT`], so the limit does not cut one short.
pub(crate) const TOKEN_TIME_FILL_MARGIN: std::time::Duration = std::time::Duration::from_secs(2);
/// How long one batch of [`fill_token_times`] waits for a lock (its
/// transaction's `lock_timeout`): on a row another fold holds, or on the
/// table behind a schema change. Past it the batch commits nothing and the
/// walk stops for the pass, to resume from the same key.
pub(crate) const TOKEN_TIME_FILL_LOCK_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(1);

#[derive(Debug, thiserror::Error)]
pub enum IndexError {
    #[error("RPC request budget exhausted at range ending {upper}")]
    Budget { upper: u64, requests: usize },
    #[error("rpc transport: {0}")]
    Transport(String),
    #[error("rpc returned an error that carries no usable block range: {0}")]
    Rpc(String),
    #[error("database: {0}")]
    Db(#[from] sqlx::Error),
    /// Another process took the job's lease: this pass is stale and its
    /// transaction was not committed.
    #[error(transparent)]
    Fenced(#[from] crate::jobs::FenceError),
    #[error("could not decode a log at block {block} index {index}: {source}")]
    Decode {
        block: i64,
        index: i32,
        #[source]
        source: DecodeError,
    },
}

/// Resolve a bounded set within the remaining request budget. Some RPC
/// endpoints reject batches or omit individual responses. Keep their valid
/// answers, then use single requests for a bounded number of fetches before
/// probing batches again. Two-request passes still make progress between
/// probes, while transient failures cannot permanently disable batching.
async fn timestamp_headers(
    rpc: &Rpc<'_>,
    numbers: &[u64],
    singles: &AtomicUsize,
    budget: usize,
    requests: &mut usize,
) -> HashMap<u64, BlockHeader> {
    let mut out = HashMap::<u64, BlockHeader>::new();
    if numbers.is_empty() || budget == 0 {
        return out;
    }
    debug_assert!(numbers.len() <= HEADER_BATCH);
    let start = *requests;
    let retry_batch = singles
        .try_update(Ordering::SeqCst, Ordering::SeqCst, |remaining| {
            remaining.checked_sub(1)
        })
        .is_err();
    if retry_batch {
        *requests += 1;
        match rpc.block_header_batch(numbers).await {
            Ok(headers) => {
                for header in headers {
                    if valid_header_time(header.timestamp) {
                        out.insert(header.number, header);
                    }
                }
            }
            Err(RpcError::Malformed(error)) => {
                // A single read cannot settle a conflict under the same
                // opening witness. Retry on a fresh pass.
                tracing::warn!(%error, "land-authz: ambiguous timestamp batch");
                singles.store(HEADER_BATCH_RETRY_FETCHES, Ordering::SeqCst);
                return out;
            }
            Err(error) => {
                tracing::warn!(%error, "land-authz: timestamp batch unavailable; using budgeted single headers")
            }
        }
        if out.len() < numbers.len() {
            singles.store(HEADER_BATCH_RETRY_FETCHES, Ordering::SeqCst);
        }
    }
    for number in numbers {
        if out.contains_key(number) {
            continue;
        }
        if *requests - start >= budget {
            break;
        }
        *requests += 1;
        match rpc.block_header(*number).await {
            Ok(header) if valid_header_time(header.timestamp) => {
                out.insert(*number, header);
            }
            result => {
                tracing::warn!(
                    block = number,
                    ?result,
                    "land-authz: timestamp header unresolved; retaining verified prefix"
                );
                break;
            }
        }
    }
    out
}

pub fn decode_logs(logs: &[RpcLog]) -> Result<Vec<AuthzEvent>, IndexError> {
    let mut events = Vec::with_capacity(logs.len());
    for log in logs {
        let block = hex_to_i64(&log.block_number)
            .ok_or_else(|| IndexError::Rpc(format!("bad blockNumber {}", log.block_number)))?;
        let index = hex_to_i64(&log.log_index)
            .and_then(|i| i32::try_from(i).ok())
            .ok_or_else(|| IndexError::Rpc(format!("bad logIndex {}", log.log_index)))?;
        let time = log
            .block_timestamp
            .as_deref()
            .and_then(hex_to_i64)
            .filter(|time| valid_header_time(*time))
            .ok_or_else(|| {
                IndexError::Rpc(format!("missing or invalid block timestamp at {block}"))
            })?;
        // data documents are read by [`decode_estate_data_logs`]
        if log.topics.first().is_some_and(|t| is_data_topic(t)) {
            continue;
        }
        match decode_log(&log.address, &log.topics, &log.data, block, index, time) {
            // A transfer keeps its transaction; a log served without one
            // is left to the repair ([`repair_transfer_parties`]).
            Ok(ev) if ev.kind == KIND_TRANSFER => events.push(AuthzEvent {
                tx_hash: tx_hash_of(log),
                ..ev
            }),
            Ok(ev) => events.push(ev),
            Err(DecodeError::UnhandledTopic(t)) => {
                tracing::warn!(topic = %t, block, index, "land-authz: ignoring a log this indexer does not model")
            }
            Err(source) => {
                return Err(IndexError::Decode {
                    block,
                    index,
                    source,
                });
            }
        }
    }
    Ok(events)
}

/// The log's transaction hash, lower case; `None` when the endpoint
/// omitted it or sent something that is not one.
fn tx_hash_of(log: &RpcLog) -> Option<String> {
    log.transaction_hash
        .as_deref()
        .and_then(|hash| hash.strip_prefix("0x"))
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(|hex| format!("0x{}", hex.to_ascii_lowercase()))
}

/// The Estate registry's data documents among `logs`
/// ([`decode_estate_data`]); every other log, and a document that does not
/// parse, is skipped.
pub fn decode_estate_data_logs(logs: &[RpcLog], estate_registry: &str) -> Vec<EstateDataEvent> {
    logs.iter()
        .filter_map(|log| {
            let Ok(index) = i32::try_from(hex_to_i64(&log.log_index)?) else {
                tracing::warn!(index = %log.log_index, "land-authz: skipped a data document with an out-of-range log index");
                return None;
            };
            decode_estate_data(
                estate_registry,
                &log.address,
                &log.topics,
                &log.data,
                hex_to_i64(&log.block_number)?,
                index,
            )
        })
        .collect()
}

/// Whether a log of the range is kept: a data document only from the
/// Estate registry (the LAND registry's parcel `Update` shares its topic).
fn kept_log(log: &RpcLog, estate_registry: &str) -> bool {
    !log.topics.first().is_some_and(|t| is_data_topic(t))
        || log.address.eq_ignore_ascii_case(estate_registry)
}

/// Appends Estate data documents; a row already kept stays.
pub async fn insert_estate_data(
    conn: &mut PgConnection,
    events: &[EstateDataEvent],
) -> Result<usize, sqlx::Error> {
    let mut written = 0usize;
    for chunk in events.chunks(INSERT_CHUNK) {
        let blocks: Vec<i64> = chunk.iter().map(|e| e.block_number).collect();
        let indexes: Vec<i32> = chunk.iter().map(|e| e.log_index).collect();
        let addrs: Vec<&str> = chunk.iter().map(|e| e.token_address.as_str()).collect();
        let estates: Vec<&str> = chunk.iter().map(|e| e.estate_id.as_str()).collect();
        let names: Vec<Option<&str>> = chunk.iter().map(|e| e.name.as_deref()).collect();
        let descriptions: Vec<Option<&str>> =
            chunk.iter().map(|e| e.description.as_deref()).collect();
        written += sqlx::query(
            "INSERT INTO land_authz.estate_data_event \
                 (block_number, log_index, token_address, estate_id, name, description) \
             SELECT b, i, a, e::numeric, n, d \
             FROM UNNEST($1::bigint[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[]) \
                  AS u(b, i, a, e, n, d) \
             ON CONFLICT (block_number, log_index) DO NOTHING",
        )
        .bind(&blocks)
        .bind(&indexes)
        .bind(&addrs)
        .bind(&estates)
        .bind(&names)
        .bind(&descriptions)
        .execute(&mut *conn)
        .await?
        .rows_usize();
    }
    Ok(written)
}

fn valid_header_time(time: i64) -> bool {
    time > 0 && time <= Utc::now().timestamp() + HEADER_CLOCK_SKEW_SECONDS
}

/// LAND receives unsorted logs. Keep the evidence for each height until the
/// final prefix and its header are known, before filling any missing time.
#[derive(Default)]
struct LogBlock<'a> {
    evidence: BlockEvidence<'a>,
    missing_time: bool,
    missing_hash: bool,
}

fn log_time(log: &RpcLog) -> Option<i64> {
    log.block_timestamp
        .as_deref()
        .and_then(hex_to_i64)
        .filter(|time| *time > 0)
}

fn log_blocks<'a>(
    request: ScanRange,
    read_end: u64,
    estate_registry: &str,
    logs: &'a [RpcLog],
) -> Result<BTreeMap<u64, LogBlock<'a>>, IndexError> {
    request
        .check_prefix(read_end)
        .map_err(|e| IndexError::Rpc(e.to_string()))?;
    let mut blocks = BTreeMap::<u64, LogBlock<'_>>::new();
    for log in logs {
        let block = hex_to_i64(&log.block_number)
            .and_then(|n| u64::try_from(n).ok())
            .filter(|n| (request.from..=read_end).contains(n))
            .ok_or_else(|| {
                IndexError::Rpc(format!(
                    "invalid blockNumber {:?} for read {}..={read_end}",
                    log.block_number.chars().take(32).collect::<String>(),
                    request.from
                ))
            })?;
        // A discarded parcel Update still supplies evidence about its block.
        let entry = blocks.entry(block).or_default();
        let time = log_time(log);
        entry
            .evidence
            .observe(row_block(block), log.block_hash.as_deref(), time)
            .map_err(|error| IndexError::Rpc(error.to_string()))?;
        if kept_log(log, estate_registry) {
            entry.missing_time |= time.is_none();
            entry.missing_hash |= log.block_hash.is_none();
        }
    }
    Ok(blocks)
}

/// The opening header already witnesses its own height. Reserve the batch
/// for the first distinct missing times below it, in block order.
fn timestamp_window(
    mut read: ScanRange,
    blocks: &BTreeMap<u64, LogBlock<'_>>,
    opening: u64,
) -> (ScanRange, Vec<u64>) {
    let mut missing = Vec::new();
    for (&number, block) in blocks {
        if block.missing_time && number != opening {
            if missing.len() == HEADER_BATCH {
                read.to = number - 1;
                break;
            }
            missing.push(number);
        }
    }
    (read, missing)
}

fn hydrated_end(read: ScanRange, unresolved: Option<u64>) -> Result<Option<u64>, IndexError> {
    if unresolved == Some(read.from) {
        return Ok(None);
    }
    let reached = unresolved.map_or(read.to, |block| block.saturating_sub(1));
    read.check_prefix(reached).map_err(|e| {
        IndexError::Rpc(format!(
            "internal hydration barrier {unresolved:?} outside read {read:?}: {e}"
        ))
    })?;
    Ok(Some(reached))
}

/// Stop at the first unresolved height. A fetched time must agree with
/// every supplied time and every retained log must name the header's hash.
fn timestamp_barrier(
    read: ScanRange,
    blocks: &BTreeMap<u64, LogBlock<'_>>,
    headers: &HashMap<u64, BlockHeader>,
) -> Option<u64> {
    for (&number, block) in blocks.range(..=read.to) {
        if !block.missing_time {
            continue;
        }
        let Some(header) = headers.get(&number) else {
            return Some(number);
        };
        if block.missing_hash
            || !valid_header_time(header.timestamp)
            || !block.evidence.matches(header)
        {
            tracing::warn!(
                block = number,
                "land-authz: inconsistent timestamp evidence, retaining verified prefix"
            );
            return Some(number);
        }
    }
    None
}

/// Repair only this network's configured registries after live ingest. Apply
/// every resolved block durably, then take another bounded batch while budget
/// remains. A missing/failing header leaves the gate false without starving
/// current logs; an empty final due-set marks completion in the same pass.
async fn repair_timestamps(
    state: &LandAuthzState,
    rpc: &Rpc<'_>,
    budget: usize,
    requests: &mut usize,
) -> Result<(), IndexError> {
    let pool = &state.pool;
    let settings = &state.settings;
    let ready: bool = sqlx::query_scalar(
        "SELECT history_timestamps_ready FROM land_authz.index_cursor WHERE network = $1",
    )
    .bind(&settings.network)
    .fetch_one(pool)
    .await?;
    if ready {
        return Ok(());
    }
    let start = *requests;
    loop {
        let blocks: Vec<i64> = sqlx::query_scalar("SELECT DISTINCT block_number FROM land_authz.authz_event WHERE block_time <= 0 AND token_address IN ($1, $2) ORDER BY block_number LIMIT $3")
            .bind(&settings.land_registry).bind(&settings.estate_registry).bind(len_i64(HEADER_BATCH)).fetch_all(pool).await?;
        if blocks.is_empty() {
            sqlx::query("UPDATE land_authz.index_cursor SET history_timestamps_ready = true WHERE network = $1 AND land_registry = $2 AND estate_registry = $3")
                .bind(&settings.network).bind(&settings.land_registry).bind(&settings.estate_registry).execute(pool).await?;
            return Ok(());
        }
        if *requests - start >= budget {
            return Ok(());
        }
        let numbers = blocks
            .iter()
            .map(|n| {
                u64::try_from(*n).map_err(|_| IndexError::Rpc("negative historical block".into()))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let headers = timestamp_headers(
            rpc,
            &numbers,
            &state.single_timestamp_headers,
            budget - (*requests - start),
            requests,
        )
        .await;
        if headers.is_empty() {
            return Ok(());
        }
        let (repaired, times): (Vec<i64>, Vec<i64>) = numbers
            .iter()
            .filter_map(|n| headers.get(n).map(|h| (row_block(*n), h.timestamp)))
            .unzip();
        // One statement: the log's rewrite count moves with the times it
        // rewrote, so a reader comparing it sees the change (`rewrites`).
        sqlx::query("WITH fixed AS (UPDATE land_authz.authz_event e SET block_time = b.time FROM unnest($1::bigint[], $2::bigint[]) b(number, time) WHERE e.block_number = b.number AND e.block_time <= 0 AND e.token_address IN ($3, $4) RETURNING 1) \
                     UPDATE land_authz.index_cursor SET rewrites = rewrites + 1 WHERE network = $5 AND EXISTS (SELECT 1 FROM fixed)")
            .bind(&repaired).bind(&times).bind(&settings.land_registry).bind(&settings.estate_registry).bind(&settings.network).execute(pool).await?;
    }
}

/// The progress of [`fill_token_times`] in this process.
#[derive(Debug, Default)]
pub struct TokenTimeFill {
    /// The last key a batch read; `None` before the first batch.
    pub(crate) after: Option<(String, String)>,
    /// A walk reached the end of the table: this process fills no more.
    pub(crate) done: bool,
}

/// What one pass of [`fill_token_times`] did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct TokenTimeFillPass {
    pub batches: u64,
    pub filled: u64,
    /// The walk reached the end of the table in this pass.
    pub done: bool,
    /// A batch waited past [`TOKEN_TIME_FILL_LOCK_TIMEOUT`]: it committed
    /// nothing, and the next pass resumes from the same key.
    pub deferred: bool,
}

/// One batch of [`fill_token_times`]: the next `$3` keys past (`$1`, `$2`)
/// in primary-key order, and of them the rows whose stored time is not
/// their position's, or is not positive, and whose event has a positive
/// time, set from the event. Returns the batch's last key, the rows filled and the keys read.
/// Materialized so the keys are read once, by the primary key, and the
/// update joins the event by its primary key.
const FILL_TOKEN_TIMES_SQL: &str = "
WITH batch AS MATERIALIZED (
    SELECT token_address, token_id FROM land_authz.token_right
    WHERE (token_address, token_id) > ($1, $2::numeric)
    ORDER BY token_address, token_id LIMIT $3
), filled AS (
    UPDATE land_authz.token_right p
    SET updated_time = e.block_time, updated_time_block = p.updated_block
    FROM batch b, land_authz.authz_event e
    WHERE p.token_address = b.token_address AND p.token_id = b.token_id
      AND (p.updated_time_block IS DISTINCT FROM p.updated_block OR p.updated_time <= 0)
      AND e.block_number = p.updated_block AND e.log_index = p.updated_log AND e.block_time > 0
    RETURNING 1
), last AS (
    SELECT token_address, token_id FROM batch ORDER BY token_address DESC, token_id DESC LIMIT 1
)
SELECT (SELECT token_address FROM last), (SELECT token_id::text FROM last),
       (SELECT count(*) FROM filled), (SELECT count(*) FROM batch)";

/// Fills the stored time of every LAND and estate right that lacks its
/// position's: a row not filled yet, one an older binary folded during a
/// rollout, and one the fold stored while its event had no time (`0`). It
/// walks the table in batches of [`TOKEN_TIME_FILL_BATCH`] keys, from where
/// this process's last batch stopped, until `deadline` or the end of the
/// table; after the end this process skips it. A restart walks once more,
/// and the rows already filled match nothing. Each batch is one statement in
/// its own transaction, outside the fold's lock, waiting at most
/// [`TOKEN_TIME_FILL_LOCK_TIMEOUT`] for a lock: ROW EXCLUSIVE on the table
/// and row locks on the batch's rows, which the readers do not wait for. A
/// batch that waits longer (a row an overlapping fold holds, a schema change
/// queued on the table) commits nothing, and the walk stops for the pass
/// with its key unchanged. A row the fold moves while a batch runs is re-read
/// and no longer joins the event the batch read, so it keeps its pair and its
/// readers take the log. A row whose event has no positive time keeps what it
/// has until a walk reaches it after the block-time repair set the time:
/// this process's if its walk has not passed the row yet, a new process's if
/// it has.
pub async fn fill_token_times(
    state: &LandAuthzState,
    deadline: tokio::time::Instant,
) -> Result<TokenTimeFillPass, sqlx::Error> {
    fill_token_times_while(state, || tokio::time::Instant::now() < deadline).await
}

/// [`fill_token_times`], starting each batch only while `more` answers true.
pub(crate) async fn fill_token_times_while(
    state: &LandAuthzState,
    mut more: impl FnMut() -> bool,
) -> Result<TokenTimeFillPass, sqlx::Error> {
    let mut pass = TokenTimeFillPass::default();
    loop {
        let (after_address, after_id) = {
            let fill = state.token_time_fill.lock();
            if fill.done {
                return Ok(pass);
            }
            // The empty address sorts before every registry's.
            fill.after
                .clone()
                .unwrap_or_else(|| (String::new(), "0".to_owned()))
        };
        if !more() {
            return Ok(pass);
        }
        let batch = async {
            let mut tx = state.pool.begin().await?;
            sqlx::query("SELECT set_config('lock_timeout', $1, true)")
                .bind(lock_timeout_setting(TOKEN_TIME_FILL_LOCK_TIMEOUT))
                .execute(&mut *tx)
                .await?;
            let row: (Option<String>, Option<String>, i64, i64) =
                sqlx::query_as(FILL_TOKEN_TIMES_SQL)
                    .bind(&after_address)
                    .bind(&after_id)
                    .bind(TOKEN_TIME_FILL_BATCH)
                    .fetch_one(&mut *tx)
                    .await?;
            tx.commit().await?;
            Ok::<_, sqlx::Error>(row)
        };
        let (last_address, last_id, filled, read) = match batch.await {
            Ok(row) => row,
            Err(e) if lock_not_available(&e) => {
                pass.deferred = true;
                return Ok(pass);
            }
            Err(e) => return Err(e),
        };
        pass.batches += 1;
        pass.filled += u64::try_from(filled).unwrap_or(0);
        let mut fill = state.token_time_fill.lock();
        match (last_address, last_id) {
            (Some(address), Some(id)) if read >= TOKEN_TIME_FILL_BATCH => {
                fill.after = Some((address, id));
            }
            _ => {
                fill.after = None;
                fill.done = true;
                pass.done = true;
                return Ok(pass);
            }
        }
    }
}

/// The widest block range one transfer-repair read asks for; the endpoint
/// may narrow it ([`Rpc::get_logs_bounded`]).
pub const TRANSFER_REPAIR_WINDOW: u64 = 50_000;

/// The three `Transfer` shapes, the only logs the transfer repair reads.
const TRANSFER_TOPICS: [&str; 3] = [TOPIC_TRANSFER_3, TOPIC_TRANSFER_5, TOPIC_TRANSFER_6];

/// Fills the sender and transaction of the transfers indexed before the log
/// kept them, oldest first, at or below the cursor's checkpoint (final, and
/// an ancestor of what was indexed). Each window re-reads the registries'
/// `Transfer` logs between two reads of the checkpoint block that both
/// answer its recorded hash, so the logs are of the indexed chain, and a row
/// takes them only from the log at its own position with its token and
/// receiver. A due row the window leaves unfilled commits nothing and stops
/// the repair with an error naming it: its log no longer matches the chain
/// (a replay repairs that), or the endpoint served it without its
/// transaction. Rows above the checkpoint wait for it to move up; the
/// activity's LAND transfers stay unavailable until no row is due.
async fn repair_transfer_parties(
    state: &LandAuthzState,
    rpc: &Rpc<'_>,
    budget: usize,
    requests: &mut usize,
) -> Result<(), IndexError> {
    let pool = &state.pool;
    let settings = &state.settings;
    let start = *requests;
    loop {
        let Some((ceiling, checkpoint)): Option<(i64, String)> = sqlx::query_as(
            "SELECT checkpoint_block, checkpoint_hash FROM land_authz.index_cursor \
             WHERE network = $1 AND land_registry = $2 AND estate_registry = $3 \
               AND checkpoint_block IS NOT NULL AND checkpoint_hash IS NOT NULL",
        )
        .bind(&settings.network)
        .bind(&settings.land_registry)
        .bind(&settings.estate_registry)
        .fetch_optional(pool)
        .await?
        else {
            return Ok(());
        };
        let first: Option<i64> = sqlx::query_scalar(
            "SELECT min(block_number) FROM land_authz.authz_event \
             WHERE kind = 'transfer' AND (from_address IS NULL OR tx_hash IS NULL) AND block_number <= $1",
        )
        .bind(ceiling)
        .fetch_one(pool)
        .await?;
        let Some(first) = first else {
            return Ok(());
        };
        // Two reads of the checkpoint block around at least one getLogs.
        let left = budget.saturating_sub(*requests - start);
        if left < 3 {
            return Ok(());
        }
        let first = u64::try_from(first)
            .map_err(|_| IndexError::Rpc("negative historical block".into()))?;
        let ceiling_block = u64::try_from(ceiling)
            .map_err(|_| IndexError::Rpc("negative checkpoint block".into()))?;
        let upper = first
            .saturating_add(TRANSFER_REPAIR_WINDOW - 1)
            .min(ceiling_block);
        let upper = match *state.transfer_retry.lock() {
            Some((from, bound)) if from == first => upper.min(bound),
            _ => upper,
        };
        *requests += 1;
        let before = rpc.block_header(ceiling_block).await?;
        if !before.hash.eq_ignore_ascii_case(&checkpoint) {
            return Err(IndexError::Rpc(format!(
                "checkpoint block {ceiling} changed; the transfer repair waits for the cursor check"
            )));
        }
        // The outer repair timer can drop this future before the RPC reader
        // returns its budget hint. Keep a smaller retry ready for that case.
        // Only a committed repair clears the hint and advances durable work.
        *state.transfer_retry.lock() = Some((first, first + (upper - first) / 2));
        let (logs, reached, used) = match rpc
            .get_logs_bounded(
                first,
                upper,
                &json!([settings.land_registry, settings.estate_registry]),
                &json!([TRANSFER_TOPICS]),
                left - 2,
            )
            .await
        {
            Ok(read) => read,
            Err(RpcError::Budget {
                upper,
                requests: used,
            }) => {
                *state.transfer_retry.lock() = Some((first, upper));
                *requests += used;
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        *requests += used + 1;
        let after = rpc.block_header(ceiling_block).await?;
        let blocks = log_blocks(
            ScanRange {
                from: first,
                to: upper,
            },
            reached,
            &settings.estate_registry,
            &logs,
        )?;
        if !before.same_block(&after)
            || blocks
                .get(&ceiling_block)
                .is_some_and(|block| !block.evidence.matches(&after))
        {
            return Err(IndexError::Rpc(format!(
                "checkpoint block {ceiling} changed while blocks {first}..={reached} were read"
            )));
        }
        let mut read = Columns::default();
        for log in &logs {
            let (Some(block), Some(index)) = (
                hex_to_i64(&log.block_number),
                hex_to_i64(&log.log_index).and_then(|i| i32::try_from(i).ok()),
            ) else {
                continue;
            };
            let Ok(ev) = decode_log(&log.address, &log.topics, &log.data, block, index, 0) else {
                continue;
            };
            read.blocks.push(block);
            read.indexes.push(index);
            read.addrs.push(ev.token_address);
            read.token_ids.push(ev.token_id);
            read.accounts.push(ev.account);
            read.senders.push(ev.from_address);
            read.hashes.push(tx_hash_of(log));
        }
        let mut tx = pool.begin().await?;
        sqlx::query(
            "UPDATE land_authz.authz_event e SET from_address = u.sender, tx_hash = u.hash \
             FROM UNNEST($1::bigint[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) \
                  AS u(b, i, a, tid, acct, sender, hash) \
             WHERE e.block_number = u.b AND e.log_index = u.i AND e.kind = 'transfer' \
               AND e.token_address = u.a AND e.token_id = u.tid::numeric \
               AND e.account IS NOT DISTINCT FROM u.acct \
               AND u.sender IS NOT NULL AND u.hash IS NOT NULL \
               AND (e.from_address IS NULL OR e.tx_hash IS NULL)",
        )
        .bind(&read.blocks)
        .bind(&read.indexes)
        .bind(&read.addrs)
        .bind(&read.token_ids)
        .bind(&read.accounts)
        .bind(&read.senders)
        .bind(&read.hashes)
        .execute(&mut *tx)
        .await?;
        let unfilled: Option<(i64, i32)> = sqlx::query_as(
            "SELECT block_number, log_index FROM land_authz.authz_event \
             WHERE kind = 'transfer' AND (from_address IS NULL OR tx_hash IS NULL) \
               AND block_number BETWEEN $1 AND $2 ORDER BY block_number, log_index LIMIT 1",
        )
        .bind(row_block(first))
        .bind(row_block(reached))
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((block, index)) = unfilled {
            tx.rollback().await?;
            let served = read
                .blocks
                .iter()
                .zip(&read.indexes)
                .position(|(b, i)| (*b, *i) == (block, index));
            return Err(IndexError::Rpc(match served {
                Some(at) if read.hashes[at].is_none() => format!(
                    "the endpoint served the transfer at block {block} index {index} without its transaction"
                ),
                _ => format!(
                    "the transfer at block {block} index {index} does not match the chain's log; \
                     a replay (LAND_AUTHZ_REPLAY_FROM_BLOCK) replaces it"
                ),
            }));
        }
        tx.commit().await?;
        *state.transfer_retry.lock() = None;
        tracing::info!(network = %settings.network, from = first, to = reached, logs = logs.len(), "land-authz: repaired transfer senders and transactions");
    }
}

/// One `UNNEST` chunk, column by column.
#[derive(Default)]
struct Columns {
    blocks: Vec<i64>,
    indexes: Vec<i32>,
    times: Vec<i64>,
    addrs: Vec<String>,
    kinds: Vec<String>,
    token_ids: Vec<Option<String>>,
    estate_ids: Vec<Option<String>>,
    accounts: Vec<Option<String>>,
    operators: Vec<Option<String>>,
    approvals: Vec<Option<bool>>,
    senders: Vec<Option<String>>,
    hashes: Vec<Option<String>>,
}

impl Columns {
    fn of(events: &[AuthzEvent]) -> Self {
        let mut c = Self::default();
        for e in events {
            c.blocks.push(e.block_number);
            c.indexes.push(e.log_index);
            c.times.push(e.block_time);
            c.addrs.push(e.token_address.clone());
            c.kinds.push(e.kind.to_string());
            c.token_ids.push(e.token_id.clone());
            c.estate_ids.push(e.estate_id.clone());
            c.accounts.push(e.account.clone());
            c.operators.push(e.operator.clone());
            c.approvals.push(e.approved);
            c.senders.push(e.from_address.clone());
            c.hashes.push(e.tx_hash.clone());
        }
        c
    }
}

/// Appends `events` (`ON CONFLICT (block_number, log_index) DO NOTHING`);
/// returns the rows actually written.
pub async fn insert_events(
    conn: &mut PgConnection,
    events: &[AuthzEvent],
) -> Result<usize, sqlx::Error> {
    let mut written = 0usize;
    for chunk in events.chunks(INSERT_CHUNK) {
        let c = Columns::of(chunk);
        let result = sqlx::query(
            "INSERT INTO land_authz.authz_event \
                 (block_number, log_index, block_time, token_address, kind, token_id, estate_id, account, operator, approved, \
                  from_address, tx_hash) \
             SELECT b, i, t, a, k, tid::numeric, eid::numeric, acct, op, appr, sender, hash \
             FROM UNNEST($1::bigint[], $2::int[], $3::bigint[], $4::text[], $5::text[], \
                         $6::text[], $7::text[], $8::text[], $9::text[], $10::boolean[], $11::text[], $12::text[]) \
                  AS u(b, i, t, a, k, tid, eid, acct, op, appr, sender, hash) \
             ON CONFLICT (block_number, log_index) DO NOTHING",
        )
        .bind(&c.blocks)
        .bind(&c.indexes)
        .bind(&c.times)
        .bind(&c.addrs)
        .bind(&c.kinds)
        .bind(&c.token_ids)
        .bind(&c.estate_ids)
        .bind(&c.accounts)
        .bind(&c.operators)
        .bind(&c.approvals)
        .bind(&c.senders)
        .bind(&c.hashes)
        .execute(&mut *conn)
        .await?;
        written += result.rows_usize();
    }
    Ok(written)
}

/// Whether blocks `[from, to]` hold stored events: only a range read again
/// does, a range past the log holds nothing.
async fn holds_events(pool: &PgPool, (from, to): (i64, i64)) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM land_authz.authz_event WHERE block_number BETWEEN $1 AND $2) \
             OR EXISTS (SELECT 1 FROM land_authz.estate_data_event WHERE block_number BETWEEN $1 AND $2)",
    )
    .bind(from)
    .bind(to)
    .fetch_one(pool)
    .await
}

/// A stored event or estate document with no log at its position in an answer.
#[derive(sqlx::FromRow)]
struct Unanswered {
    block_number: i64,
    log_index: i32,
    kind: String,
}

const UNANSWERED_SQL: &str = "
SELECT block_number, log_index, kind FROM (
    SELECT block_number, log_index, kind FROM land_authz.authz_event WHERE token_address IN ($1, $2)
    UNION ALL
    SELECT block_number, log_index, 'estate_data' FROM land_authz.estate_data_event WHERE token_address = $2
) stored
WHERE block_number BETWEEN $3 AND $6 AND (block_number, log_index, kind) > ($3, $4, $5)
  AND NOT EXISTS (
      SELECT 1 FROM UNNEST($7::bigint[], $8::int[]) AS log(b, i) WHERE log.b = block_number AND log.i = log_index)
ORDER BY block_number, log_index, kind LIMIT $9";

/// Whether a block of this `bloom` can hold a log the walk reads: one of a
/// registry of `settings` and one of the walked topics are in it.
fn may_hold_walked_log(bloom: &Bloom, settings: &Settings) -> bool {
    let holds = |bytes: &[u8]| bloom.contains_input(BloomInput::Raw(bytes));
    let registry = |address: &String| {
        address
            .parse::<Address>()
            .map_or(true, |address| holds(address.as_slice()))
    };
    let signed = |topic: &&str| {
        topic
            .parse::<B256>()
            .map_or(true, |topic| holds(topic.as_slice()))
    };
    [&settings.land_registry, &settings.estate_registry]
        .into_iter()
        .any(registry)
        && ALL_TOPICS.iter().any(signed)
}

/// Every log of the block of `header`, asked for by its hash, or `None` for an
/// answer that is not all of them: a block's logs are numbered from zero and
/// make up its `bloom`.
async fn whole_block(
    rpc: &Rpc<'_>,
    header: &BlockHeader,
    bloom: &Bloom,
) -> Result<Option<Vec<RpcLog>>, RpcError> {
    let Some((mut logs, held)) = block_logs(rpc, header).await? else {
        return Ok(None);
    };
    logs.sort_by_key(|log| hex_to_i64(&log.log_index));
    let numbered = (0..)
        .zip(&logs)
        .all(|(index, log)| hex_to_i64(&log.log_index) == Some(index));
    Ok((numbered && held == *bloom).then_some(logs))
}

/// Checks the stored events of blocks `[from, end]` that `logs`, the answer
/// for them, has no log for. An endpoint may leave out logs it no longer
/// keeps, so a missing log alone is no reason to drop an event: its block's
/// header has to show that the block holds no walked log
/// ([`may_hold_walked_log`]), and where it may, every log of the block decides
/// ([`whole_block`]). The header of `end` comes in the same batch, which one
/// node answers, and must be the one the range was verified with. An endpoint
/// that refuses a batch, or answers a part of it, is asked for a smaller one,
/// down to two headers. An event that is not ruled out is an error that
/// names it. Requests past `allowance` are not sent: the block to end a
/// smaller range at is answered instead. The first block of the range is
/// checked whatever it takes, or a small allowance would never pass it.
async fn check_unanswered(
    state: &LandAuthzState,
    rpc: &Rpc<'_>,
    from: u64,
    end: &BlockHeader,
    logs: &[RpcLog],
    mut allowance: usize,
    requests: &mut usize,
) -> Result<Option<u64>, IndexError> {
    let settings = &state.settings;
    let (mut blocks, mut indexes, mut served) = (Vec::new(), Vec::new(), HashMap::new());
    for log in logs {
        let index = hex_to_i64(&log.log_index).and_then(|i| i32::try_from(i).ok());
        if let (Some(block), Some(index)) = (hex_to_i64(&log.block_number), index) {
            blocks.push(block);
            indexes.push(index);
            accrue(served.entry(block).or_insert(Bloom::ZERO), log);
        }
    }
    let walked = |log: &RpcLog| {
        [&settings.land_registry, &settings.estate_registry]
            .iter()
            .any(|registry| registry.eq_ignore_ascii_case(&log.address))
            && log
                .topics
                .first()
                .is_some_and(|first| ALL_TOPICS.iter().any(|t| t.eq_ignore_ascii_case(first)))
            && kept_log(log, &settings.estate_registry)
    };
    // A page and the header of `end` fill one batch.
    let mut page = HEADER_BATCH - 1;
    let mut after = (row_block(from), -1, String::new());
    // The last block whose logs were read whole.
    let mut whole = None;
    loop {
        let rows: Vec<Unanswered> = sqlx::query_as(UNANSWERED_SQL)
            .bind(&settings.land_registry)
            .bind(&settings.estate_registry)
            .bind(after.0)
            .bind(after.1)
            .bind(&after.2)
            .bind(row_block(end.number))
            .bind(&blocks)
            .bind(&indexes)
            .bind(len_i64(page))
            .fetch_all(&state.pool)
            .await?;
        let Some(first) = rows.first() else {
            return Ok(None);
        };
        // Every row below a block that has to wait is ruled out.
        let first = first.block_number.unsigned_abs();
        if allowance == 0 && first > from {
            return Ok(Some(first - 1));
        }
        let mut numbers: Vec<u64> = rows
            .iter()
            .map(|row| row.block_number.unsigned_abs())
            .chain([end.number])
            .collect();
        numbers.dedup();
        allowance = allowance.saturating_sub(1);
        *requests += 1;
        let read = rpc.block_bloom_batch(&numbers).await;
        let whole_batch = read
            .as_ref()
            .is_ok_and(|headers| headers.len() == numbers.len());
        if !whole_batch && page > 1 {
            page = page.div_ceil(10);
            continue;
        }
        let headers: HashMap<i64, (BlockHeader, Option<String>)> = read?
            .into_iter()
            .map(|read| (row_block(read.0.number), read))
            .collect();
        if !headers
            .get(&row_block(end.number))
            .is_some_and(|(header, _)| header.same_block(end))
        {
            return Err(IndexError::Rpc(format!(
                "block {} was not answered as it was read with the logs of blocks {from}..={}",
                end.number, end.number
            )));
        }
        for row in &rows {
            let (block, index, kind) = (row.block_number, row.log_index, &row.kind);
            if whole == Some(block) {
                continue;
            }
            let unanswered = format!(
                "the endpoint answered no log for the stored {kind} at block {block} index {index}"
            );
            let held = served.get(&block).copied().unwrap_or(Bloom::ZERO);
            let Some((header, bloom)) = headers
                .get(&block)
                .and_then(|(header, bloom)| {
                    Some((header, bloom.as_deref()?.parse::<Bloom>().ok()?))
                })
                .filter(|(_, bloom)| bloom.contains(&held))
            else {
                return Err(IndexError::Rpc(format!(
                    "{unanswered}, nor a header of that block with a readable logsBloom that \
                     holds its logs; nothing was replaced. The next pass asks for them again"
                )));
            };
            if !may_hold_walked_log(&bloom, settings) {
                continue;
            }
            if allowance == 0 && header.number > from {
                return Ok(Some(header.number - 1));
            }
            allowance = allowance.saturating_sub(1);
            *requests += 1;
            let all = whole_block(rpc, header, &bloom)
                .await
                .map_err(|error| match error {
                    RpcError::Rpc(said) => IndexError::Rpc(format!(
                        "{unanswered}, and refused the logs of that block: {said}; \
                         nothing was replaced"
                    )),
                    error => error.into(),
                })?;
            let Some(all) = all else {
                return Err(IndexError::Rpc(format!(
                    "{unanswered}, nor all the logs of that block, and its logsBloom does not rule \
                     the event out; nothing was replaced. \
                     Replay with an endpoint that serves the logs of that block"
                )));
            };
            // The range's answer has to hold the block's logs of the walk.
            let answered: HashSet<i64> = blocks
                .iter()
                .zip(&indexes)
                .filter_map(|(b, i)| (*b == block).then_some(i64::from(*i)))
                .collect();
            let left_out = all
                .iter()
                .filter(|log| walked(log))
                .filter_map(|log| hex_to_i64(&log.log_index))
                .find(|index| !answered.contains(index));
            if let Some(left_out) = left_out {
                return Err(IndexError::Rpc(format!(
                    "{unanswered}, and left out the log at index {left_out} of that block; \
                     nothing was replaced. The next pass asks for them again"
                )));
            }
            whole = Some(block);
        }
        match rows.into_iter().next_back() {
            Some(last) => after = (last.block_number, last.log_index, last.kind),
            None => return Ok(None),
        }
    }
}

/// Drops the configured registries' stored events of blocks `[from, to]` that
/// are not in the chain's answer for them (`events`, `documents`), with the
/// rights each dropped event decided, once [`check_unanswered`] passed (a
/// pass that stored more since then moved the cursor, so this range rolls
/// back). A replay reads stored ranges again, and [`insert_events`] keeps a
/// stored event, so a wrong one would outlive it. A log answered without its
/// transaction does not replace the same event with one, and a transfer
/// stored without its sender or transaction is left to the repair
/// ([`repair_transfer_parties`]).
///
/// Dropping also withdraws the publication, as [`rewind_reorg`] does: an
/// incremental fold would not write back a key whose newest event is gone.
/// Answers whether it withdrew one. The cursor row is waited for at most
/// [`Settings::rebind_lock_timeout`].
async fn drop_unanswered(
    conn: &mut PgConnection,
    settings: &Settings,
    (from, to): (i64, i64),
    events: &[AuthzEvent],
    documents: &[EstateDataEvent],
) -> Result<bool, sqlx::Error> {
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(lock_timeout_setting(settings.rebind_lock_timeout))
        .execute(&mut *conn)
        .await?;
    // The cursor row before the rights, as a fold and a reorg take them.
    let folded: Option<i64> = sqlx::query_scalar(
        "SELECT folded_block FROM land_authz.index_cursor WHERE network = $1 FOR UPDATE",
    )
    .bind(&settings.network)
    .fetch_optional(&mut *conn)
    .await?
    .flatten();
    let c = Columns::of(events);
    let dropped: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(delete_events_sql(
        "block_number BETWEEN $1 AND $4 AND NOT EXISTS ( \
             SELECT 1 FROM UNNEST($5::bigint[], $6::int[], $7::bigint[], $8::text[], $9::text[], \
                                  $10::text[], $11::text[], $12::text[], $13::text[], $14::boolean[], $15::text[], $16::text[]) \
                       AS u(b, i, t, a, k, tid, eid, acct, op, appr, sender, hash) \
             WHERE u.b = block_number AND u.i = log_index \
               AND (u.hash IS NULL OR tx_hash IS NULL OR u.hash = tx_hash) \
               AND (from_address IS NULL OR u.sender IS NOT DISTINCT FROM from_address) \
               AND (u.t, u.a, u.k, u.tid::numeric, u.eid::numeric, u.acct, u.op, u.appr) \
                   IS NOT DISTINCT FROM \
                   (block_time, token_address, kind, token_id, estate_id, account, operator, approved))",
    )))
    .bind(from)
    .bind(&settings.land_registry)
    .bind(&settings.estate_registry)
    .bind(to)
    .bind(&c.blocks)
    .bind(&c.indexes)
    .bind(&c.times)
    .bind(&c.addrs)
    .bind(&c.kinds)
    .bind(&c.token_ids)
    .bind(&c.estate_ids)
    .bind(&c.accounts)
    .bind(&c.operators)
    .bind(&c.approvals)
    .bind(&c.senders)
    .bind(&c.hashes)
    .fetch_one(&mut *conn)
    .await?;
    let blocks: Vec<i64> = documents.iter().map(|d| d.block_number).collect();
    let indexes: Vec<i32> = documents.iter().map(|d| d.log_index).collect();
    let estates: Vec<&str> = documents.iter().map(|d| d.estate_id.as_str()).collect();
    let names: Vec<Option<&str>> = documents.iter().map(|d| d.name.as_deref()).collect();
    let descriptions: Vec<Option<&str>> =
        documents.iter().map(|d| d.description.as_deref()).collect();
    let documents = sqlx::query(
        "DELETE FROM land_authz.estate_data_event e \
         WHERE e.block_number BETWEEN $1 AND $2 AND e.token_address = $3 AND NOT EXISTS ( \
             SELECT 1 FROM UNNEST($4::bigint[], $5::int[], $6::text[], $7::text[], $8::text[]) AS u(b, i, e, n, d) \
             WHERE u.b = e.block_number AND u.i = e.log_index \
               AND (u.e::numeric, u.n, u.d) IS NOT DISTINCT FROM (e.estate_id, e.name, e.description))",
    )
    .bind(from)
    .bind(to)
    .bind(&settings.estate_registry)
    .bind(&blocks)
    .bind(&indexes)
    .bind(&estates)
    .bind(&names)
    .bind(&descriptions)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    if dropped == 0 && documents == 0 {
        return Ok(false);
    }
    sqlx::query(
        "UPDATE land_authz.index_cursor \
         SET rewrites = rewrites + 1, folded_block = NULL, folded_at = NULL WHERE network = $1",
    )
    .bind(&settings.network)
    .execute(&mut *conn)
    .await?;
    tracing::warn!(network = %settings.network, from, to, events = dropped, documents, "land-authz: replaced stored events that differ from what the chain answered");
    Ok(folded.is_some())
}

/// `land_authz.index_cursor`, one row per network.
#[derive(Clone, Debug, PartialEq, Eq, sqlx::FromRow)]
pub struct Cursor {
    pub network: String,
    pub land_registry: String,
    pub estate_registry: String,
    pub last_block: i64,
    pub folded_block: Option<i64>,
    pub folded_at: Option<NaiveDateTime>,
    pub full_replay_started: bool,
    pub updated_at: NaiveDateTime,
}

const CURSOR_COLUMNS: &str = "network, land_registry, estate_registry, last_block, folded_block, folded_at, full_replay_started, updated_at";

pub async fn cursor(pool: &PgPool, network: &str) -> Result<Option<Cursor>, sqlx::Error> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {CURSOR_COLUMNS} FROM land_authz.index_cursor WHERE network = $1"
    )))
    .bind(network)
    .fetch_optional(pool)
    .await
}

/// Readiness observations share the database clock that writes folded_at.
/// Keeping both values in one query also makes the status age consistent with
/// its ready flag, without depending on an HTTP worker's local clock.
#[derive(Debug, sqlx::FromRow)]
pub struct CursorObservation {
    #[sqlx(flatten)]
    pub cursor: Cursor,
    pub observed_at: NaiveDateTime,
    /// Whether any authorization event past the published fold is in the
    /// log, read in the same statement: a pass commits its walk before it
    /// folds and publishes, so the fold names every token's current rights
    /// only while there is none.
    pub events_past_fold: bool,
}

/// [`cursor_observed`]'s statement. Whether an event lies past the fold is
/// the log's newest block, one backward probe of `authz_event_pkey`, compared
/// with the fold once. A correlated `EXISTS (... block_number > fold)` was
/// planned as a scan expecting an early match, and on a caught-up log it read
/// every event to find none: 16,928 buffers per call over 498,111 events on
/// the deployed host, against 8. An empty log has no event past any fold,
/// and a cursor never folded compares from -1, as before.
pub(crate) fn cursor_observed_sql() -> String {
    format!(
        "SELECT {CURSOR_COLUMNS}, timezone('UTC', now()) AS observed_at, \
                COALESCE((SELECT max(e.block_number) FROM land_authz.authz_event e) \
                         > COALESCE(index_cursor.folded_block, -1), false) AS events_past_fold \
         FROM land_authz.index_cursor WHERE network = $1"
    )
}

pub async fn cursor_observed<'e, E>(
    executor: E,
    network: &str,
) -> Result<Option<CursorObservation>, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_as(sqlx::AssertSqlSafe(cursor_observed_sql()))
        .bind(network)
        .fetch_optional(executor)
        .await
}

/// A read of the local index at one snapshot: a `REPEATABLE READ, READ
/// ONLY` transaction whose first statement found the cursor ready for the
/// reader's registries ([`observation_ready`]). Every read run on `tx` sees
/// the database exactly as that check did. A full replay that rebinds the
/// cursor meanwhile, and the links its fold writes afterwards, stay
/// invisible to it, so a reader that checked before the rebind answers from
/// its registries' coherent state and never joins its rights to another
/// registry's estate links. It takes no lock: neither the rebind nor the
/// indexer waits on a reader.
pub struct ReadySnapshot {
    pub cursor: Cursor,
    pub tx: sqlx::Transaction<'static, sqlx::Postgres>,
}

/// `Some` when the local index of these registries may answer, with the
/// snapshot every dependent read must run on ([`ReadySnapshot`]); `None`
/// when it may not (the transaction is rolled back).
pub async fn ready_snapshot(
    pool: &PgPool,
    network: &str,
    land_registry: &str,
    estate_registry: &str,
) -> Result<Option<ReadySnapshot>, sqlx::Error> {
    ready_snapshot_within(pool, network, land_registry, estate_registry, READY_WINDOW).await
}

pub(crate) async fn ready_snapshot_within(
    pool: &PgPool,
    network: &str,
    land_registry: &str,
    estate_registry: &str,
    max_age: ChronoDuration,
) -> Result<Option<ReadySnapshot>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    Ok(match cursor_observed(&mut *tx, network).await? {
        Some(observation)
            if observation_ready_within(&observation, land_registry, estate_registry, max_age) =>
        {
            Some(ReadySnapshot {
                cursor: observation.cursor,
                tx,
            })
        }
        _ => None,
    })
}

/// The row a fresh database starts from: `last_block = start - 1` so the
/// first pass begins at the LAND registry's deployment block, and this IS
/// the full replay (`full_replay_started`). An existing row is left alone;
/// a new one is refused beside another network's cursor.
pub async fn ensure_cursor(pool: &PgPool, settings: &Settings) -> Result<Cursor, anyhow::Error> {
    if cursor(pool, &settings.network).await?.is_none() {
        // A new network's cursor is admitted only to a database holding no
        // other network's ([`admit_network`]).
        let mut tx = pool.begin().await?;
        if let Some(other) = admit_network(&mut tx, &settings.network, settings.rebind_lock_timeout)
            .await
            .context("admitting the land-authz cursor")?
        {
            return Err(shared_database(&settings.network, &other));
        }
        sqlx::query(
            "INSERT INTO land_authz.index_cursor (network, land_registry, estate_registry, last_block, full_replay_started) \
             VALUES ($1, $2, $3, $4, true) ON CONFLICT (network) DO NOTHING",
        )
        .bind(&settings.network)
        .bind(&settings.land_registry)
        .bind(&settings.estate_registry)
        .bind(row_block(settings.start_block) - 1)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
    }
    let row = cursor(pool, &settings.network)
        .await?
        .context("the cursor row vanished after its insert")?;
    if row.land_registry != settings.land_registry
        || row.estate_registry != settings.estate_registry
    {
        bail!(
            "land_authz.index_cursor for {} was indexed from registries {}/{} but this node is configured with {}/{}: \
             the log would mix two contracts; set LAND_AUTHZ_REPLAY_FROM_BLOCK={} to replay it from the start, \
             and unset it once the replay has published (while it is set, every restart replays again)",
            settings.network,
            row.land_registry,
            row.estate_registry,
            settings.land_registry,
            settings.estate_registry,
            settings.start_block
        );
    }
    Ok(row)
}

/// Advances the cursor of the configured registries' log to `block`, whose
/// hash was `hash` when its logs were read (`None`: not known; the next pass
/// records the chain's). A cursor rebound to other registries meanwhile is
/// not this pass's: no row matches, and the range's transaction rolls back.
/// The same holds for a cursor that no longer stands at `previous`, the block
/// the range was read on top of: a rewind for a replay or a reorg, or another
/// pass's advance, moved it, and committing this range would skip the replay
/// or leave a gap. `None` moves the cursor wherever it stands.
pub async fn set_cursor(
    conn: &mut PgConnection,
    settings: &Settings,
    previous: Option<i64>,
    block: i64,
    hash: Option<&str>,
) -> Result<(), sqlx::Error> {
    let updated = sqlx::query(
        "UPDATE land_authz.index_cursor SET last_block = $2, last_block_hash = $5, updated_at = timezone('UTC', now()) \
         WHERE network = $1 AND land_registry = $3 AND estate_registry = $4 \
           AND ($6::bigint IS NULL OR last_block = $6)",
    )
    .bind(&settings.network)
    .bind(block)
    .bind(&settings.land_registry)
    .bind(&settings.estate_registry)
    .bind(hash)
    .bind(previous)
    .execute(conn)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(sqlx::Error::RowNotFound);
    }
    Ok(())
}

/// Rewinds durably before a repair scan, and clears the publish marker at
/// once (LAND rights are unavailable until the repaired history is folded
/// at chain head). On the same registries `last_block` never moves
/// forward, so a later rewind cannot skip an earlier gap. A rewind to the
/// start block records the full replay [`mark_folded`] requires and may
/// switch registries: the new registries' log then starts exactly at `from`,
/// wherever the old cursor stood, and the history timestamps are owed again.
/// The old registries' events and rights are kept, since every reader names
/// its registry and the readiness gate requires the cursor to be of the
/// reader's registries ([`observation_ready`]), so a node still configured
/// with the old ones falls back instead of answering; the estate links are
/// not (a link does not record its
/// registry, so an old one would join a new estate of the same id), and the
/// replay's fold rebuilds them from the new estate registry alone. A partial
/// rewind never touches a cursor indexed from other registries.
///
/// Only a switch locks the cursor row explicitly (`FOR UPDATE`), the lock a
/// fold of the old registries holds while it writes their links
/// ([`fold_in_tx`]), so the links are deleted after that fold commits. The
/// switch waits at most [`Settings::rebind_lock_timeout`] for it, and otherwise defers
/// to the next pass: a fold left running by a lost lease holds the row for
/// up to its own statement timeout, and failing the pass would pause the
/// indexer for its error backoff. A rewind on the same registries takes no
/// explicit lock and writes only columns no key covers, so it does not wait
/// on a fold's `FOR KEY SHARE` (its write still waits on another writer of
/// the row).
///
/// The database holds one network's index: `estate_land` is keyed by the
/// LAND token alone. Creating the cursor or switching it therefore happens
/// under [`admit_network`], as [`ensure_cursor`]'s creation does, and a
/// switch refuses to run beside another network's cursor, whose links it
/// would delete.
pub async fn begin_replay(
    pool: &PgPool,
    settings: &Settings,
    from: u64,
) -> Result<ReplayStart, sqlx::Error> {
    // A lock timeout anywhere in the replay's transaction (the admission,
    // the cursor row, or a write behind another writer) defers it: nothing
    // was committed, and the next pass tries again without the error backoff.
    match rewind_for_replay(pool, settings, from).await {
        Err(e) if lock_not_available(&e) => Ok(ReplayStart::Deferred),
        started => started,
    }
}

/// [`begin_replay`]'s transaction; a lock timeout comes back as the error.
async fn rewind_for_replay(
    pool: &PgPool,
    settings: &Settings,
    from: u64,
) -> Result<ReplayStart, sqlx::Error> {
    let before = row_block(from) - 1;
    let full = from <= settings.start_block;
    let mut tx = pool.begin().await?;
    let previous: Option<(String, String)> = sqlx::query_as(
        "SELECT land_registry, estate_registry FROM land_authz.index_cursor WHERE network = $1",
    )
    .bind(&settings.network)
    .fetch_optional(&mut *tx)
    .await?;
    let switch = previous.as_ref().is_some_and(|(land, estate)| {
        *land != settings.land_registry || *estate != settings.estate_registry
    });
    if switch && !full {
        return Ok(ReplayStart::Refused);
    }
    let admitting = previous.is_none() || switch;
    if admitting
        && let Some(other) =
            admit_network(&mut tx, &settings.network, settings.rebind_lock_timeout).await?
    {
        return Ok(ReplayStart::SharedDatabase { other });
    }
    if switch {
        let locked: Option<(String, String)> = sqlx::query_as(
            "SELECT land_registry, estate_registry FROM land_authz.index_cursor WHERE network = $1 FOR UPDATE",
        )
        .bind(&settings.network)
        .fetch_optional(&mut *tx)
        .await?;
        // Another pass made this same switch while this one waited (two
        // nodes overlapping after a lost lease): the cursor is already of
        // these registries, rewound to their start, and its links are theirs,
        // so the replay is begun and this one writes nothing.
        if locked.is_some_and(|(land, estate)| {
            land == settings.land_registry && estate == settings.estate_registry
        }) {
            return Ok(ReplayStart::Begun);
        }
    }
    // Unadmitted, the row was read without a lock: the rewind writes it only
    // while it is still of these registries, so a switch committed since the
    // read is never undone without its links deleted, and it never creates
    // a cursor outside `admit_network`.
    let sql = if admitting {
        format!(
            "INSERT INTO land_authz.index_cursor AS c \
                 (network, land_registry, estate_registry, last_block, folded_block, folded_at, full_replay_started) \
             VALUES ($1, $2, $3, $4, NULL, NULL, $5) \
             ON CONFLICT (network) DO UPDATE SET {REWIND_SET} \
             WHERE $6 OR (c.land_registry = $2 AND c.estate_registry = $3)"
        )
    } else {
        format!(
            "UPDATE land_authz.index_cursor AS c SET {REWIND_SET} \
             WHERE c.network = $1 AND c.land_registry = $2 AND c.estate_registry = $3"
        )
    };
    let written = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(&settings.network)
        .bind(&settings.land_registry)
        .bind(&settings.estate_registry)
        .bind(before)
        .bind(full)
        .bind(switch)
        .execute(&mut *tx)
        .await?;
    if written.rows_affected() != 1 {
        return Ok(ReplayStart::Deferred);
    }
    if switch {
        sqlx::query("DELETE FROM land_authz.estate_land")
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(ReplayStart::Begun)
}

/// The rewind [`begin_replay`] writes over a cursor row `c`: `$4` the block
/// before `from`, `$5` whether it is a full replay, `$6` whether it switches
/// registries (`$2`, `$3`).
const REWIND_SET: &str = "last_block = CASE WHEN $6 THEN $4 ELSE LEAST(c.last_block, $4) END, \
     last_block_hash = CASE WHEN $6 OR $4 < c.last_block THEN NULL ELSE c.last_block_hash END, \
     checkpoint_block = CASE WHEN $6 OR $4 < c.checkpoint_block THEN NULL ELSE c.checkpoint_block END, \
     checkpoint_hash = CASE WHEN $6 OR $4 < c.checkpoint_block THEN NULL ELSE c.checkpoint_hash END, \
     folded_block = NULL, folded_at = NULL, \
     full_replay_started = c.full_replay_started OR $5, \
     history_timestamps_ready = c.history_timestamps_ready AND NOT $6, \
     land_registry = $2, estate_registry = $3, \
     rewrites = c.rewrites + 1, \
     updated_at = timezone('UTC', now())";

/// What [`begin_replay`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayStart {
    /// The cursor was rewound, and on a switch rebound.
    Begun,
    /// A partial rewind over a cursor indexed from other registries: nothing
    /// was written.
    Refused,
    /// Nothing was written, and the next pass tries again: a lock was not
    /// granted within [`Settings::rebind_lock_timeout`] (another pass held
    /// [`admit_network`]'s lock, a fold of the old registries held their
    /// cursor row, or another writer held the row being written), or the row
    /// was switched to other registries under an unadmitted rewind.
    Deferred,
    /// The database also holds `other`'s cursor, so a switch would delete
    /// that network's estate links too: nothing was written.
    SharedDatabase { other: String },
}

/// How long a cursor's creation or switch waits for [`admit_network`]'s lock,
/// and a switch for a fold of the old registries to commit (set as the
/// transaction's `lock_timeout`); [`Settings::rebind_lock_timeout`]'s default.
pub const REBIND_LOCK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// `timeout` as a PostgreSQL `lock_timeout` value.
fn lock_timeout_setting(timeout: std::time::Duration) -> String {
    format!("{}ms", timeout.as_millis())
}

/// PostgreSQL's `lock_not_available`, raised when `lock_timeout` elapses.
const LOCK_NOT_AVAILABLE: &str = "55P03";

fn lock_not_available(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(e) if e.code().as_deref() == Some(LOCK_NOT_AVAILABLE))
}

/// The advisory lock that makes "one network's index per database" atomic.
const CURSOR_NETWORKS_LOCK: &str = "land-authz:cursor-networks";

/// Takes, until the transaction ends, the lock under which a network's
/// cursor is created ([`ensure_cursor`]) or rebound to other registries
/// ([`begin_replay`], which deletes the estate links), and answers the other
/// network whose cursor this database already holds, if any. Taken before
/// any cursor row lock, and waited for at most `lock_timeout` (which stays
/// set for the rest of the transaction). A row lock
/// alone cannot do this: it protects a cursor that exists, not the absence
/// of another network's. Readers and folds never take it.
pub(crate) async fn admit_network(
    conn: &mut PgConnection,
    network: &str,
    lock_timeout: std::time::Duration,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(lock_timeout_setting(lock_timeout))
        .execute(&mut *conn)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(CURSOR_NETWORKS_LOCK)
        .execute(&mut *conn)
        .await?;
    sqlx::query_scalar(
        "SELECT network FROM land_authz.index_cursor WHERE network <> $1 ORDER BY network LIMIT 1",
    )
    .bind(network)
    .fetch_optional(conn)
    .await
}

/// The error for a cursor that would join, or a switch that would delete the
/// links of, another network's index in the same database.
pub(crate) fn shared_database(network: &str, other: &str) -> anyhow::Error {
    anyhow::anyhow!(
        "the land-authz index of {other} shares this database: {network}'s index cannot be created or switched to other registries beside it (land_authz.estate_land holds one network's estate links); give each network its own database"
    )
}

/// Publishes a completed fold: only on the configured registries' row whose
/// `last_block` is the block the fold covered and whose history was
/// replayed in full. A failed or interrupted fold leaves the previous marker
/// (or none) behind.
pub async fn mark_folded<'e>(
    pool: impl sqlx::PgExecutor<'e>,
    settings: &Settings,
    head: u64,
) -> Result<bool, sqlx::Error> {
    publish_fold(pool, settings, head, None).await
}

/// [`mark_folded`] for a pass that read the cursor's `rewrites` together
/// with its fold's lower bound: it publishes only while `rewrites` is still
/// that value. A rewrite since then (an offline rights reset, a rewind)
/// leaves the cursor as the rewrite left it, and the next pass folds from
/// what it reads then: every right, after a reset.
pub(crate) async fn mark_folded_unrewritten<'e>(
    pool: impl sqlx::PgExecutor<'e>,
    settings: &Settings,
    head: u64,
    rewrites: i64,
) -> Result<bool, sqlx::Error> {
    publish_fold(pool, settings, head, Some(rewrites)).await
}

async fn publish_fold<'e>(
    pool: impl sqlx::PgExecutor<'e>,
    settings: &Settings,
    head: u64,
    rewrites: Option<i64>,
) -> Result<bool, sqlx::Error> {
    let updated = sqlx::query(
        "UPDATE land_authz.index_cursor SET folded_block = last_block, folded_at = timezone('UTC', now()) \
         WHERE network = $1 AND last_block = $2 AND full_replay_started \
           AND land_registry = $3 AND estate_registry = $4 \
           AND ($5::bigint IS NULL OR rewrites = $5)",
    )
    .bind(&settings.network)
    .bind(row_block(head))
    .bind(&settings.land_registry)
    .bind(&settings.estate_registry)
    .bind(rewrites)
    .execute(pool)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// The readiness rule: the latest event cursor has been folded and the fold
/// is recent. Production passes the database observation time; unit tests
/// can inject a clock without affecting production readiness authority.
pub fn index_ready(cursor: &Cursor, now: DateTime<Utc>) -> bool {
    index_ready_within(cursor, now, READY_WINDOW)
}

fn index_ready_within(cursor: &Cursor, now: DateTime<Utc>, max_age: ChronoDuration) -> bool {
    cursor.folded_block == Some(cursor.last_block) && fold_published_within(cursor, now, max_age)
}

/// Whether a reader of `land_registry` and `estate_registry` may answer from
/// the local index: the readiness rule ([`index_ready`]) on a cursor indexed
/// from exactly those registries. A full replay can rebind the network's
/// cursor to other registries ([`begin_replay`]); for a node still
/// configured with the old ones, that published cursor is not its index.
/// Its rights rows are of its own registries, while `estate_land` (which
/// names no registry) now follows the cursor's estate registry, so an answer
/// from both would mix two contracts.
pub fn observation_ready(
    observation: &CursorObservation,
    land_registry: &str,
    estate_registry: &str,
) -> bool {
    observation_ready_within(observation, land_registry, estate_registry, READY_WINDOW)
}

pub(crate) fn observation_ready_within(
    observation: &CursorObservation,
    land_registry: &str,
    estate_registry: &str,
    max_age: ChronoDuration,
) -> bool {
    let now = observation.observed_at.and_utc();
    let cursor = &observation.cursor;
    crate::publication::may_read(
        cursor.land_registry == land_registry && cursor.estate_registry == estate_registry,
        fold_published_within(cursor, now, max_age),
        cursor.folded_block == Some(cursor.last_block),
        observation.events_past_fold,
    )
}

/// A published fold no older than `max_age`. With no authorization event
/// walked past it, it is every token's current state even while the cursor
/// has walked on (a pass between its walk and its publish, a paused pass, a
/// head that moved on after the fold): readers answer from it rather than
/// refusing every LAND check for that window.
fn fold_published_within(cursor: &Cursor, now: DateTime<Utc>, max_age: ChronoDuration) -> bool {
    let Some(folded_at) = cursor.folded_at else {
        return false;
    };
    let age = now.naive_utc().signed_duration_since(folded_at);
    cursor.folded_block.is_some() && age >= ChronoDuration::zero() && age <= max_age
}

/// `Some(cursor)` when the local index of these registries may answer on the
/// database clock ([`observation_ready`]). A database error reads as not
/// ready (unavailable, never a grant).
pub async fn ready_cursor(
    pool: &PgPool,
    network: &str,
    land_registry: &str,
    estate_registry: &str,
) -> Option<Cursor> {
    match cursor_observed(pool, network).await {
        Ok(Some(observation))
            if observation_ready(&observation, land_registry, estate_registry) =>
        {
            Some(observation.cursor)
        }
        Ok(_) => None,
        Err(e) => {
            tracing::warn!(error = %e, "land-authz: cannot read index_cursor; LAND rights are unavailable");
            None
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FoldCounts {
    pub tokens: u64,
    pub accounts: u64,
    pub estate_lands: u64,
}

const ZERO_ADDRESS: &str = "0x0000000000000000000000000000000000000000";

const FOLD_TOKEN_SQL: &str = "
WITH touched AS (
    SELECT DISTINCT token_address, token_id FROM land_authz.authz_event
    WHERE token_id IS NOT NULL AND kind IN ('approval', 'transfer', 'update_operator') AND block_number > $2
),
latest_touch AS (
    SELECT DISTINCT ON (e.token_address, e.token_id) e.token_address, e.token_id, e.block_number, e.log_index, e.block_time
    FROM land_authz.authz_event e JOIN touched t ON (t.token_address, t.token_id) = (e.token_address, e.token_id)
    WHERE e.token_id IS NOT NULL AND e.kind IN ('approval', 'transfer', 'update_operator')
    ORDER BY e.token_address, e.token_id, e.block_number DESC, e.log_index DESC
),
latest_operator AS (
    SELECT DISTINCT ON (e.token_address, e.token_id) e.token_address, e.token_id,
           CASE WHEN e.kind = 'approval' THEN e.operator END AS operator
    FROM land_authz.authz_event e JOIN touched t ON (t.token_address, t.token_id) = (e.token_address, e.token_id)
    WHERE e.token_id IS NOT NULL AND e.kind IN ('approval', 'transfer')
    ORDER BY e.token_address, e.token_id, e.block_number DESC, e.log_index DESC
),
latest_update_operator AS (
    SELECT DISTINCT ON (e.token_address, e.token_id) e.token_address, e.token_id,
           CASE WHEN e.kind = 'update_operator' THEN e.operator END AS update_operator
    FROM land_authz.authz_event e JOIN touched t ON (t.token_address, t.token_id) = (e.token_address, e.token_id)
    WHERE e.token_id IS NOT NULL AND e.kind IN ('update_operator', 'transfer')
    ORDER BY e.token_address, e.token_id, e.block_number DESC, e.log_index DESC
),
latest_owner AS (
    SELECT DISTINCT ON (e.token_address, e.token_id) e.token_address, e.token_id, e.account AS owner
    FROM land_authz.authz_event e JOIN touched t ON (t.token_address, t.token_id) = (e.token_address, e.token_id)
    WHERE e.token_id IS NOT NULL AND e.kind = 'transfer'
    ORDER BY e.token_address, e.token_id, e.block_number DESC, e.log_index DESC
),
first_transfer AS (
    SELECT DISTINCT ON (e.token_address, e.token_id) e.token_address, e.token_id,
           e.block_number AS minted_block, e.log_index AS minted_log
    FROM land_authz.authz_event e JOIN touched t ON (t.token_address, t.token_id) = (e.token_address, e.token_id)
    WHERE e.token_id IS NOT NULL AND e.kind = 'transfer'
    ORDER BY e.token_address, e.token_id, e.block_number, e.log_index
),
merged AS (
    SELECT token_address, token_id,
           NULLIF(w.owner, $3) AS owner,
           o.operator, u.update_operator,
           lt.block_number AS updated_block, lt.log_index AS updated_log, lt.block_time AS updated_time,
           f.minted_block, f.minted_log
    FROM latest_touch lt
    LEFT JOIN latest_operator o USING (token_address, token_id)
    LEFT JOIN latest_update_operator u USING (token_address, token_id)
    LEFT JOIN latest_owner w USING (token_address, token_id)
    LEFT JOIN first_transfer f USING (token_address, token_id)
)
INSERT INTO land_authz.token_right
    (token_address, token_id, x, y, owner, operator, update_operator, updated_block, updated_log, minted_block, minted_log,
     updated_time, updated_time_block)
SELECT token_address, token_id,
       CASE WHEN token_address = $1 THEN land_authz.token_x(token_id) END,
       CASE WHEN token_address = $1 THEN land_authz.token_y(token_id) END,
       owner, operator, update_operator, updated_block, updated_log, minted_block, minted_log,
       updated_time, updated_block
FROM merged
ON CONFLICT (token_address, token_id) DO UPDATE SET
    owner           = EXCLUDED.owner,
    operator        = EXCLUDED.operator,
    update_operator = EXCLUDED.update_operator,
    x               = EXCLUDED.x,
    y               = EXCLUDED.y,
    updated_block   = EXCLUDED.updated_block,
    updated_log     = EXCLUDED.updated_log,
    minted_block    = EXCLUDED.minted_block,
    minted_log      = EXCLUDED.minted_log,
    updated_time    = EXCLUDED.updated_time,
    updated_time_block = EXCLUDED.updated_time_block";

const FOLD_ACCOUNT_SQL: &str = "
WITH touched AS (
    SELECT DISTINCT token_address, account, operator, kind FROM land_authz.authz_event
    WHERE kind IN ('update_manager', 'approved_for_all') AND account IS NOT NULL AND operator IS NOT NULL
      AND block_number > $1
),
latest AS (
    SELECT DISTINCT ON (e.token_address, e.account, e.operator, e.kind)
           e.token_address, e.account, e.operator, e.kind, e.approved, e.block_number, e.log_index
    FROM land_authz.authz_event e
    JOIN touched t ON (t.token_address, t.account, t.operator, t.kind) = (e.token_address, e.account, e.operator, e.kind)
    WHERE e.account IS NOT NULL AND e.operator IS NOT NULL
    ORDER BY e.token_address, e.account, e.operator, e.kind, e.block_number DESC, e.log_index DESC
)
INSERT INTO land_authz.account_right
    (token_address, account, operator, kind, is_approved, updated_block, updated_log)
SELECT token_address, account, operator, kind, COALESCE(approved, false), block_number, log_index
FROM latest
ON CONFLICT (token_address, account, operator, kind) DO UPDATE SET
    is_approved   = EXCLUDED.is_approved,
    updated_block = EXCLUDED.updated_block,
    updated_log   = EXCLUDED.updated_log";

const FOLD_ESTATE_SQL: &str = "
WITH touched AS (
    SELECT DISTINCT token_id FROM land_authz.authz_event
    WHERE token_address = $2 AND kind IN ('add_land', 'remove_land') AND block_number > $1
),
latest AS (
    SELECT DISTINCT ON (e.token_id) e.token_id, e.estate_id, e.kind, e.block_number, e.log_index
    FROM land_authz.authz_event e JOIN touched t ON t.token_id = e.token_id
    WHERE e.token_address = $2 AND e.kind IN ('add_land', 'remove_land')
    ORDER BY e.token_id, e.block_number DESC, e.log_index DESC
),
removed AS (
    DELETE FROM land_authz.estate_land el USING latest l
    WHERE el.land_token_id = l.token_id AND l.kind = 'remove_land'
    RETURNING el.land_token_id
)
INSERT INTO land_authz.estate_land (land_token_id, estate_token_id, updated_block, updated_log)
SELECT token_id, estate_id, block_number, log_index FROM latest WHERE kind = 'add_land'
ON CONFLICT (land_token_id) DO UPDATE SET
    estate_token_id = EXCLUDED.estate_token_id,
    updated_block   = EXCLUDED.updated_block,
    updated_log     = EXCLUDED.updated_log";

/// Folds the log into current rights, in one transaction: the keys an event
/// with `block_number > since` touched (`since = None`: every key, the
/// rebuild). Each per-token leg is decided by the single latest event that
/// touches it, so "granted then revoked" and "granted then transferred
/// away" both end denied: a transfer stores NULL, a grant to the zero
/// address stores the zero address (the land-manager subgraph's cleared
/// leg, which `deploy_flags_for` reads as no grant); `owner` is the latest
/// `Transfer`'s `to`, NULL for the zero address; a LAND's estate is its latest
/// `AddLand` unless a later `RemoveLand` deleted the row.
pub async fn fold(
    pool: &PgPool,
    settings: &Settings,
    since: Option<i64>,
) -> Result<FoldCounts, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let counts = fold_in_tx(&mut tx, settings, since).await?;
    tx.commit().await?;
    Ok(counts)
}

/// [`fold`] inside the caller's transaction. It writes only while the
/// cursor still names `settings`' registries, and holds that row until the
/// transaction ends. The estate links carry no registry of their own, so a
/// pass bound to registries a full replay has since replaced must not write
/// them. A fold already running when the replay rebinds the cursor makes
/// [`begin_replay`] (`FOR UPDATE` on the same row) wait, so the replay's
/// deletion of the old links lands after it. A fold that starts after the
/// rebind finds no row and writes nothing: `RowNotFound`, as
/// [`set_cursor`] answers such a pass. The lock is `FOR KEY SHARE`, the
/// weakest that `FOR UPDATE` still waits on: the cursor's ordinary writers
/// (`set_cursor`, `mark_folded`, the timestamp repair) update non-key
/// columns and never wait on a fold, even one left running by a lost lease.
/// So a rebind must lock the row `FOR UPDATE` before it changes the
/// registries, as [`begin_replay`] does.
pub(crate) async fn fold_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    settings: &Settings,
    since: Option<i64>,
) -> Result<FoldCounts, sqlx::Error> {
    fold_in_tx_before(tx, settings, since, None).await
}

async fn fold_in_tx_before(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    settings: &Settings,
    since: Option<i64>,
    deadline: Option<tokio::time::Instant>,
) -> Result<FoldCounts, sqlx::Error> {
    // Bound server work before taking any locks. The transaction deadline also
    // releases locks if the client drops this future during a running statement.
    // Before PostgreSQL 17, only the statement timeout is available.
    if let Some(deadline) = deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(sqlx::Error::Protocol(
                "LAND publication deadline elapsed".into(),
            ));
        }
        let millis = remaining.as_millis().max(1);
        sqlx::query(
            "SELECT set_config('statement_timeout', $1, true), \
                    CASE WHEN current_setting('server_version_num')::int >= 170000 \
                    THEN set_config('transaction_timeout', $2, true) END",
        )
        .bind(format!("{}ms", (millis * 9 / 10).max(1)))
        .bind(format!("{millis}ms"))
        .execute(&mut **tx)
        .await?;
    }
    let since = since.unwrap_or(-1);
    let bound: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM land_authz.index_cursor \
         WHERE network = $1 AND land_registry = $2 AND estate_registry = $3 FOR KEY SHARE",
    )
    .bind(&settings.network)
    .bind(&settings.land_registry)
    .bind(&settings.estate_registry)
    .fetch_optional(&mut **tx)
    .await?;
    if bound.is_none() {
        return Err(sqlx::Error::RowNotFound);
    }
    // One fold of a network at a time. Two could only meet when a pass left
    // running by a lost lease overlaps its successor's, and both would write
    // the same rights rows from different reads of the log. The wait is under
    // the transaction's statement timeout; a fold that cannot start fails its pass,
    // which retries.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('land-authz-fold:' || $1, 0))")
        .bind(&settings.network)
        .execute(&mut **tx)
        .await?;
    // Each statement is planned for its own `since`. Prepared on a pooled
    // connection, a statement may otherwise switch to a generic plan after
    // five runs. The membership check's generic plan scans the whole log on
    // a pass with no estate event: 15,688 buffers against 3 planned for its
    // value (METRICS.md, LAND fold statistics).
    sqlx::query("SET LOCAL plan_cache_mode = force_custom_plan")
        .execute(&mut **tx)
        .await?;
    // The history this fold processes, read once under the lock: a walk, a
    // replay rewind or the block-time repair may move the cursor while the
    // fold runs (they never wait on it; a reorg rewind locks the row `FOR
    // UPDATE` and does), and the rank must carry the identity the fold
    // started from.
    // A resumed pass can have work even if it inserted nothing. Probe the
    // newest durable event under the fold lock, as in cursor_observed_sql.
    let (rewrites, last_block, timestamps_ready, newest): (i64, i64, bool, Option<i64>) =
        sqlx::query_as(
            "SELECT rewrites, last_block, history_timestamps_ready, \
                    (SELECT max(block_number) FROM land_authz.authz_event) \
             FROM land_authz.index_cursor WHERE network = $1",
        )
        .bind(&settings.network)
        .fetch_one(&mut **tx)
        .await?;
    // Bootstrap is a job, not a request: the pool's 60 s statement_timeout
    // is for the routes. The rebuild fold (since = -1) over the whole registry history
    // is one statement per leg and may outlive it (the first live fold of
    // 34,034 events, 0.5 s warm, was cancelled at 60 s while the killed
    // node's orphaned fold still held the rows, 2026-09-25); a failed fold
    // retries with backoff, so the bound stays generous but finite.
    if deadline.is_none() {
        sqlx::query("SET LOCAL statement_timeout = '1800s'")
            .execute(&mut **tx)
            .await?;
    }
    let history = (rewrites, last_block, timestamps_ready);
    if since >= 0 && newest.is_none_or(|block| block <= since) {
        // A changed rewrite generation or missing rank still needs repair.
        rank_in_tx(tx, settings, since, history, false).await?;
        return Ok(FoldCounts::default());
    }
    // The rebuild (since = -1) follows a bulk insert, before autoanalyze has
    // seen the rows. Without column statistics the planner sizes the
    // `touched` CTE at 68 rows and nests loops over it (34,397 events: the
    // live fold ran 169 s until the connection was lost; with statistics
    // the same statement hash-joins in 0.5 s, 2026-09-25). An incremental
    // fold does not analyze: it would read the whole log on every pass.
    // Its keys are read by index at any statistics age. The planner takes
    // the log's real maximum from the primary key, so it accounts for rows
    // appended since the last ANALYZE. On a 498,165-event log, statistics
    // 25,000 and 50,000 events old (autoanalyze's thresholds at 5% and 10%)
    // planned folds of up to 1,000 events as fresh ones did.
    if since < 0 {
        sqlx::query("ANALYZE land_authz.authz_event")
            .execute(&mut **tx)
            .await?;
    }
    let tokens = sqlx::query(FOLD_TOKEN_SQL)
        .bind(&settings.land_registry)
        .bind(since)
        .bind(ZERO_ADDRESS)
        .execute(&mut **tx)
        .await?
        .rows_affected();
    let accounts = sqlx::query(FOLD_ACCOUNT_SQL)
        .bind(since)
        .execute(&mut **tx)
        .await?
        .rows_affected();
    let estate_lands = sqlx::query(FOLD_ESTATE_SQL)
        .bind(since)
        .bind(&settings.estate_registry)
        .execute(&mut **tx)
        .await?
        .rows_affected();
    // A membership removal deletes rows the statement does not count.
    let membership_events: bool = since >= 0
        && sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM land_authz.authz_event \
             WHERE block_number > $1 AND kind IN ('add_land', 'remove_land'))",
        )
        .bind(since)
        .fetch_one(&mut **tx)
        .await?;
    rank_in_tx(
        tx,
        settings,
        since,
        history,
        tokens > 0 || estate_lands > 0 || membership_events,
    )
    .await?;
    Ok(FoldCounts {
        tokens,
        accounts,
        estate_lands,
    })
}

/// Every right's first `Transfer` by position, written where it differs:
/// the re-initialisation of [`rank_in_tx`]. A right with no transfer gets
/// NULL.
const MINTED_ALL_SQL: &str = "
UPDATE land_authz.token_right r SET minted_block = f.block_number, minted_log = f.log_index
FROM land_authz.token_right t
LEFT JOIN (
    SELECT DISTINCT ON (e.token_address, e.token_id) e.token_address, e.token_id, e.block_number, e.log_index
    FROM land_authz.authz_event e
    WHERE e.token_id IS NOT NULL AND e.kind = 'transfer' AND e.token_address IN ($1, $2)
    ORDER BY e.token_address, e.token_id, e.block_number, e.log_index
) f ON f.token_address = t.token_address AND f.token_id = t.token_id
WHERE r.token_address = t.token_address AND r.token_id = t.token_id AND t.token_address IN ($1, $2)
  AND (r.minted_block IS DISTINCT FROM f.block_number OR r.minted_log IS DISTINCT FROM f.log_index)";

/// Every estate of the registry `$1` gets its member count, 0 with none,
/// written where it differs: both sides of a membership that moved, an
/// estate emptied by a removal or a rewind, and a right that appeared after
/// its members.
pub(crate) const ESTATE_SIZES_SQL: &str = "
UPDATE land_authz.token_right r SET estate_size = s.n
FROM (
    SELECT t.token_id, count(el.land_token_id)::integer AS n
    FROM land_authz.token_right t
    LEFT JOIN land_authz.estate_land el ON el.estate_token_id = t.token_id
    WHERE t.token_address = $1
    GROUP BY t.token_id
) s
WHERE r.token_address = $1 AND r.token_id = s.token_id AND r.estate_size IS DISTINCT FROM s.n";

/// The fold's rank row: the cursor's registries and `rewrites`, the block
/// this fold covers (`$5`, published as `folded_block` by [`mark_folded`]),
/// and the owned parcels and owned estates with members, counted.
pub(crate) const RANK_UPSERT_SQL: &str = "
INSERT INTO land_authz.token_rank
    (network, land_registry, estate_registry, rewrites, ranked_through, owned_parcels, owned_nonempty_estates)
VALUES ($1, $2, $3, $4, $5,
    (SELECT count(*) FROM land_authz.token_right WHERE token_address = $2 AND owner IS NOT NULL),
    (SELECT count(*) FROM land_authz.token_right WHERE token_address = $3 AND owner IS NOT NULL AND estate_size > 0))
ON CONFLICT (network) DO UPDATE SET
    land_registry          = EXCLUDED.land_registry,
    estate_registry        = EXCLUDED.estate_registry,
    rewrites               = EXCLUDED.rewrites,
    ranked_through         = EXCLUDED.ranked_through,
    owned_parcels          = EXCLUDED.owned_parcels,
    owned_nonempty_estates = EXCLUDED.owned_nonempty_estates";

/// The rank data of a fold ([`land_authz.token_rank`]), in its transaction,
/// under its locks. The token leg already wrote the first transfer of every
/// token it touched; this keeps the rest current:
/// - The row must describe the history this fold extends: the cursor's
///   registries and `rewrites`, at a height from `since` to the history's
///   `last_block`. A fold left unpublished stamped a height past `since`,
///   and this fold re-folds every token touched past `since`, so it extends
///   that row rather than starting over. Otherwise an older writer published
///   past the row's height, or a rewind changed the history under it: every
///   right's first transfer is recomputed, even on a pass with nothing to
///   fold. A rebuild (`since` -1) touched every right. The row then names
///   the history the fold read under its lock (`rewrites`, `last_block`),
///   which [`mark_folded`] publishes; a pass never stamps a height or a
///   history it did not fold.
/// - Estate sizes and the counts are recomputed when the fold changed rights
///   or memberships, or re-initialised; otherwise only the height moves.
/// - Before the history's block times are repaired nothing is ranked (the
///   readers need them), and the repair raises `rewrites` on its own: the
///   first fold after it re-initialises once, rather than every pass of the
///   repair.
async fn rank_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    settings: &Settings,
    since: i64,
    (rewrites, last_block, timestamps_ready): (i64, i64, bool),
    changed: bool,
) -> Result<(), sqlx::Error> {
    if !timestamps_ready {
        return Ok(());
    }
    let ranked: Option<i64> = if since >= 0 {
        sqlx::query_scalar(
            "SELECT ranked_through FROM land_authz.token_rank WHERE network = $1 \
             AND land_registry = $2 AND estate_registry = $3 AND rewrites = $4 \
             AND ranked_through BETWEEN $5 AND $6",
        )
        .bind(&settings.network)
        .bind(&settings.land_registry)
        .bind(&settings.estate_registry)
        .bind(rewrites)
        .bind(since)
        .bind(last_block)
        .fetch_optional(&mut **tx)
        .await?
    } else {
        None
    };
    if since >= 0 && ranked.is_none() {
        sqlx::query(MINTED_ALL_SQL)
            .bind(&settings.land_registry)
            .bind(&settings.estate_registry)
            .execute(&mut **tx)
            .await?;
    }
    if let Some(through) = ranked
        && !changed
    {
        if through != last_block {
            sqlx::query("UPDATE land_authz.token_rank SET ranked_through = $2 WHERE network = $1")
                .bind(&settings.network)
                .bind(last_block)
                .execute(&mut **tx)
                .await?;
        }
        return Ok(());
    }
    sqlx::query(ESTATE_SIZES_SQL)
        .bind(&settings.estate_registry)
        .execute(&mut **tx)
        .await?;
    sqlx::query(RANK_UPSERT_SQL)
        .bind(&settings.network)
        .bind(&settings.land_registry)
        .bind(&settings.estate_registry)
        .bind(rewrites)
        .bind(last_block)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// What one pass did; the job trace and the tests read it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PassOutcome {
    pub head: u64,
    /// The block `last_block` reached when the pass returned.
    pub indexed_to: i64,
    /// Log, hydration and repair calls charged to the configured allowance.
    pub requests: usize,
    /// HTTP attempts for the whole pass, including head, fork, checkpoint
    /// and scheduled identity checks. One batch is one HTTP attempt.
    pub rpc_sends: usize,
    pub events_written: usize,
    /// The pass returned before reaching the target: the request budget or a shutdown.
    pub paused: bool,
    pub folded: Option<FoldCounts>,
    pub published: bool,
    /// The cursor block's hash changed (a reorg): the cursor was rewound to
    /// this block and the pass ended.
    pub reorg_rewound_to: Option<i64>,
}

fn land_rpc_cost(network: &str, phase: &'static str) -> RpcCost {
    let label = match network {
        crate::NETWORK_MAINNET => crate::NETWORK_MAINNET,
        crate::NETWORK_SEPOLIA => crate::NETWORK_SEPOLIA,
        _ => "other",
    };
    RpcCost::new("land_authz", label, phase)
}

/// The smallest allowance of a pass: a range can take one read of its logs
/// and one of the times they omit.
const MIN_REQUESTS_PER_PASS: usize = 2;

/// The block a pass walks to when the chain's head is `head`.
fn walk_target(settings: &Settings, head: u64) -> u64 {
    let confirmed = head.saturating_sub(settings.confirmations);
    settings.stop_block.map_or(confirmed, |s| s.min(confirmed))
}

/// The walk's read of both registries' logs from `from` to the block of
/// `end`, from at most `budget` requests.
async fn walk_logs(
    rpc: &Rpc<'_>,
    settings: &Settings,
    from: u64,
    end: &BlockHeader,
    budget: usize,
) -> Result<(Vec<RpcLog>, u64, usize), RpcError> {
    let registries = json!([settings.land_registry, settings.estate_registry]);
    rpc.get_logs_bounded(from, end.number, &registries, &json!([ALL_TOPICS]), budget)
        .await
}

/// Indexes `[from, to]` with at most `max(request_budget, 2)` log and
/// timestamp requests. Fork checks are counted outside that allowance.
/// Each answered range commits with its cursor advance.
/// [`check_unanswered`] spends the same allowance.
pub async fn sync_range(
    state: &LandAuthzState,
    rpc: &Rpc<'_>,
    from: u64,
    to: u64,
    request_budget: usize,
    ctx: Option<&JobContext>,
    outcome: &mut PassOutcome,
) -> Result<(), IndexError> {
    let network = &state.settings.network;
    // The RPC reader reserves usize::MAX for calls without a retry budget.
    let request_budget = request_budget.clamp(MIN_REQUESTS_PER_PASS, usize::MAX - 1);
    // The hash the block before `from` was committed with: each range
    // checks that it still builds on it.
    let mut committed: Option<String> = sqlx::query_scalar(
        "SELECT last_block_hash FROM land_authz.index_cursor \
         WHERE network = $1 AND land_registry = $2 AND estate_registry = $3 AND last_block = $4",
    )
    .bind(&state.settings.network)
    .bind(&state.settings.land_registry)
    .bind(&state.settings.estate_registry)
    .bind(row_block(from) - 1)
    .fetch_optional(&state.pool)
    .await?
    .flatten();
    let mut next = from;
    while next <= to {
        let budget = Budget::strict(request_budget, outcome.requests);
        if ctx.is_some_and(|c| c.is_cancelled()) || !budget.admits(1) {
            outcome.paused = true;
            return Ok(());
        }
        let retry_upper = state.retry_upper.load(Ordering::SeqCst);
        let upper = if retry_upper >= next {
            to.min(retry_upper)
        } else {
            to
        };
        // The range's last block is read before and after its logs: its
        // hash commits to every block below it, so an equal pair means the
        // logs, timestamps and cursor hash all come from one fork.
        // A header the node cannot serve yet, or serves unusable, pauses the
        // pass as an unresolved timestamp does; the next pass retries the range.
        let before = match rpc.block_header(upper).await {
            Ok(header) => header,
            Err(
                error @ (RpcError::Rpc(_) | RpcError::Malformed(_) | RpcError::BlockUnavailable(_)),
            ) => {
                tracing::warn!(network = %network, block = upper, %error, "land-authz: range header unavailable; retrying next pass");
                outcome.paused = true;
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        // Inside the bracket, the block before the range must still have
        // the hash it was committed with: a reorg between two ranges (or
        // after the pass checked the cursor) would otherwise leave the
        // committed tail of the abandoned fork under a canonical hash.
        if let Some(committed) = committed.as_deref() {
            let previous = rpc.block_header(next - 1).await?;
            if !previous.hash.eq_ignore_ascii_case(committed) {
                return Err(IndexError::Rpc(format!(
                    "block {} changed since it was indexed",
                    next - 1
                )));
            }
        }
        let read = walk_logs(rpc, &state.settings, next, &before, budget.remaining()).await;
        let (mut logs, read_end, used) = match read.map_err(IndexError::from) {
            Ok(result) => result,
            Err(IndexError::Budget { upper, requests }) => {
                state.retry_upper.store(upper, Ordering::SeqCst);
                outcome.requests += requests;
                outcome.paused = true;
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        outcome.requests += used;
        let blocks = log_blocks(
            ScanRange {
                from: next,
                to: upper,
            },
            read_end,
            &state.settings.estate_registry,
            &logs,
        )
        .inspect_err(|error| {
            crate::chain_index::rpc::invalid_land_log_coverage();
            // Paths and query strings can contain provider credentials.
            let endpoint = url::Url::parse(rpc.url()).ok();
            tracing::warn!(host = endpoint.as_ref().and_then(url::Url::host_str), %error,
                "land-authz: invalid log coverage");
        })?;
        let (read, missing) = timestamp_window(
            ScanRange {
                from: next,
                to: read_end,
            },
            &blocks,
            upper,
        );
        let allowance = Budget::strict(request_budget, outcome.requests);
        if !missing.is_empty() && !allowance.admits(1) {
            state.retry_upper.store(read.to, Ordering::SeqCst);
            outcome.paused = true;
            return Ok(());
        }
        let mut headers = timestamp_headers(
            rpc,
            &missing,
            &state.single_timestamp_headers,
            allowance.remaining(),
            &mut outcome.requests,
        )
        .await;
        if read.to == upper && blocks.get(&upper).is_some_and(|block| block.missing_time) {
            headers.insert(upper, before.clone());
        }
        let unresolved = timestamp_barrier(read, &blocks, &headers);
        let Some(reached) = hydrated_end(read, unresolved)? else {
            state.retry_upper.store(next, Ordering::SeqCst);
            outcome.paused = true;
            return Ok(());
        };
        if reached < read.to {
            state.retry_upper.store(reached, Ordering::SeqCst);
        }
        // The cursor block's hash, recorded with the advance: the next pass
        // compares it with the chain ([`check_cursor_block`]). A changed
        // last block, or a log of the cursor block from another fork, means
        // the chain moved under this read: nothing is committed.
        let reached_header = if reached == upper {
            None
        } else {
            Some(rpc.block_header(reached).await?)
        };
        let after = rpc.block_header(upper).await?;
        if !before.same_block(&after) {
            return Err(IndexError::Rpc(format!(
                "block {upper} changed while blocks {next}..={upper} were read"
            )));
        }
        let header = reached_header.unwrap_or(after);
        if blocks
            .get(&reached)
            .is_some_and(|block| !block.evidence.matches(&header))
            || headers
                .get(&reached)
                .is_some_and(|time| !time.same_block(&header))
        {
            return Err(IndexError::Rpc(format!(
                "block {reached} changed while its logs were read"
            )));
        }
        drop(blocks);
        logs.retain_mut(|log| {
            if !kept_log(log, &state.settings.estate_registry) {
                return false;
            }
            let Some(number) = hex_to_i64(&log.block_number).and_then(|n| u64::try_from(n).ok())
            else {
                return false;
            };
            if number > reached {
                return false;
            }
            if log_time(log).is_none()
                && let Some(header) = headers.get(&number)
            {
                log.block_timestamp = Some(format!("0x{:x}", header.timestamp));
            }
            true
        });
        let events = decode_logs(&logs)?;
        let documents = decode_estate_data_logs(&logs, &state.settings.estate_registry);
        let reached_row = row_block(reached);
        let range = (row_block(next), reached_row);
        let replayed = holds_events(&state.pool, range).await?;
        if replayed {
            let allowance = Budget::strict(request_budget, outcome.requests).remaining();
            let sent = &mut outcome.requests;
            let less = check_unanswered(state, rpc, next, &header, &logs, allowance, sent).await?;
            if let Some(upper) = less {
                state.retry_upper.store(upper, Ordering::SeqCst);
                outcome.paused = true;
                return Ok(());
            }
        }
        let mut tx = state.pool.begin().await?;
        let withdrawn = if replayed {
            match drop_unanswered(&mut tx, &state.settings, range, &events, &documents).await {
                Err(error) if lock_not_available(&error) => {
                    tracing::warn!(network = %network, from = next, to = reached, "land-authz: a replayed range waits on a lock another pass holds; retrying next pass");
                    outcome.paused = true;
                    return Ok(());
                }
                withdrawn => withdrawn?,
            }
        } else {
            false
        };
        let written = insert_events(&mut tx, &events).await?;
        insert_estate_data(&mut tx, &documents).await?;
        set_cursor(
            &mut tx,
            &state.settings,
            Some(row_block(next) - 1),
            reached_row,
            Some(&header.hash),
        )
        .await?;
        // Last before the commit: a pass whose lease another process took
        // commits nothing ([`crate::jobs::Fence::check`]).
        if let Some(ctx) = ctx {
            ctx.check_fence(&mut tx).await?;
        }
        tx.commit().await?;
        outcome.events_written += written;
        outcome.indexed_to = reached_row;
        tracing::info!(network = %network, from = next, to = reached, logs = logs.len(), written, "land-authz: indexed range");
        if let Some(ctx) = ctx {
            ctx.progress(format!(
                "indexed to block {reached} of {to} ({} budgeted requests this pass)",
                outcome.requests
            ));
        }
        state.retry_upper.store(u64::MAX, Ordering::SeqCst);
        if withdrawn {
            // The rebuild waits for the next pass, which has no publication
            // to refresh in time, as after a reorg.
            outcome.paused = true;
            return Ok(());
        }
        committed = Some(header.hash);
        next = reached + 1;
    }
    Ok(())
}

/// Compares the cursor block's recorded hash with the chain's. A cursor
/// without one (a row from before the hash was kept, or just rewound to
/// the start block) records the chain's. On a match, a missing or stale
/// checkpoint moves to [`CHECKPOINT_DEPTH_BLOCKS`] below the cursor: that
/// block's chain hash, read between two reads of the cursor block that
/// both still answer the recorded hash, so it is the ancestor of what was
/// indexed. On a mismatch, the blocks the log holds past the fork point
/// came from a fork the chain abandoned: [`rewind_reorg`] moves the cursor
/// to the checkpoint when the chain still has the checkpoint's hash there,
/// and to the block before the start block otherwise (no checkpoint yet,
/// or a reorg deeper than it), and answers the block it now stands on.
async fn check_cursor_block(
    state: &LandAuthzState,
    rpc: &Rpc<'_>,
    last_block: i64,
) -> Result<Option<i64>, IndexError> {
    let settings = &state.settings;
    if last_block < row_block(settings.start_block) {
        return Ok(None);
    }
    // At or past the start block, so non-negative.
    let last_height = last_block.unsigned_abs();
    let Some((stored, checkpoint_block, checkpoint_hash)): Option<(
        Option<String>,
        Option<i64>,
        Option<String>,
    )> = sqlx::query_as(
        "SELECT last_block_hash, checkpoint_block, checkpoint_hash FROM land_authz.index_cursor \
         WHERE network = $1 AND land_registry = $2 AND estate_registry = $3 AND last_block = $4",
    )
    .bind(&settings.network)
    .bind(&settings.land_registry)
    .bind(&settings.estate_registry)
    .bind(last_block)
    .fetch_optional(&state.pool)
    .await?
    else {
        // Moved or rebound since it was read: the next pass checks it.
        return Ok(None);
    };
    let header = rpc.block_header(last_height).await?;
    match stored {
        None => {
            sqlx::query(
                "UPDATE land_authz.index_cursor SET last_block_hash = $5 \
                 WHERE network = $1 AND land_registry = $2 AND estate_registry = $3 \
                   AND last_block = $4 AND last_block_hash IS NULL",
            )
            .bind(&settings.network)
            .bind(&settings.land_registry)
            .bind(&settings.estate_registry)
            .bind(last_block)
            .bind(&header.hash)
            .execute(&state.pool)
            .await?;
            Ok(None)
        }
        Some(stored) if stored.eq_ignore_ascii_case(&header.hash) => {
            let depth = row_block(CHECKPOINT_DEPTH_BLOCKS);
            let candidate = last_block - depth;
            let stale = checkpoint_block.is_none_or(|block| last_block - block >= 2 * depth);
            if stale && candidate >= row_block(settings.start_block) {
                // At or past the start block, so non-negative.
                let checkpoint = rpc.block_header(candidate.unsigned_abs()).await?;
                let again = rpc.block_header(last_height).await?;
                if !again.same_block(&header) {
                    return Err(IndexError::Rpc(format!(
                        "block {last_height} changed while the checkpoint was read"
                    )));
                }
                sqlx::query(
                    "UPDATE land_authz.index_cursor SET checkpoint_block = $5, checkpoint_hash = $6 \
                     WHERE network = $1 AND land_registry = $2 AND estate_registry = $3 \
                       AND last_block = $4 AND last_block_hash = $7",
                )
                .bind(&settings.network)
                .bind(&settings.land_registry)
                .bind(&settings.estate_registry)
                .bind(last_block)
                .bind(candidate)
                .bind(&checkpoint.hash)
                .bind(&stored)
                .execute(&state.pool)
                .await?;
            }
            Ok(None)
        }
        Some(stored) => {
            let mut to = (row_block(settings.start_block) - 1, None);
            if let (Some(block), Some(hash)) = (checkpoint_block, checkpoint_hash)
                && block < last_block
                && block >= row_block(settings.start_block)
                && rpc
                    .block_header(block.unsigned_abs())
                    .await?
                    .hash
                    .eq_ignore_ascii_case(&hash)
            {
                to = (block, Some(hash));
            }
            let (to, to_hash) = to;
            if !rewind_reorg(&state.pool, settings, last_block, to, to_hash.as_deref()).await? {
                return Ok(None);
            }
            tracing::warn!(network = %settings.network, block = last_block, stored, chain = %header.hash, rewound_to = to, full_replay = to_hash.is_none(), "land-authz: the cursor block's hash changed (a reorg past the confirmation depth); rewound and re-indexing");
            Ok(Some(to))
        }
    }
}

/// Undoes the log past `to` after a reorg, in one transaction: the cursor
/// moves back to `to` with `to_hash` (the verified checkpoint's hash, or
/// `None` at the start block), no checkpoint and no publish marker (LAND
/// rights are unavailable until the refold publishes), the configured registries'
/// events past `to` are deleted, and so are the rights rows those events
/// decided. The next fold is the rebuild (`folded_block` is NULL), which
/// writes back every key a remaining event touches; a key whose events
/// were all on the abandoned fork keeps no row. `false` when the cursor
/// moved from `from` meanwhile (nothing written). The row is locked
/// `FOR UPDATE`, so a fold still writing rights from the old log commits
/// first.
///
/// `social.land_transfer_cursor` is not moved: the `land_transfer_received`
/// producer has already handled positions up to it, so it neither retracts
/// a notice for an abandoned transfer nor announces a canonical transfer
/// re-indexed at or below it. Social owns that cursor, and its notification
/// ids key on (block, log index), the only identity `authz_event` keeps (no
/// transaction hash), so moving the cursor back would still skip a canonical
/// transfer at an abandoned one's position.
pub async fn rewind_reorg(
    pool: &PgPool,
    settings: &Settings,
    from: i64,
    to: i64,
    to_hash: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(lock_timeout_setting(settings.rebind_lock_timeout))
        .execute(&mut *tx)
        .await?;
    let locked: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM land_authz.index_cursor \
         WHERE network = $1 AND land_registry = $2 AND estate_registry = $3 AND last_block = $4 FOR UPDATE",
    )
    .bind(&settings.network)
    .bind(&settings.land_registry)
    .bind(&settings.estate_registry)
    .bind(from)
    .fetch_optional(&mut *tx)
    .await?;
    if locked.is_none() {
        return Ok(false);
    }
    sqlx::query(sqlx::AssertSqlSafe(delete_events_sql("block_number > $1")))
        .bind(to)
        .bind(&settings.land_registry)
        .bind(&settings.estate_registry)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM land_authz.estate_data_event WHERE block_number > $1 AND token_address = $2",
    )
    .bind(to)
    .bind(&settings.estate_registry)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE land_authz.index_cursor SET last_block = $2, last_block_hash = $3, \
             checkpoint_block = NULL, checkpoint_hash = NULL, \
             folded_block = NULL, folded_at = NULL, rewrites = rewrites + 1, \
             updated_at = timezone('UTC', now()) \
         WHERE network = $1",
    )
    .bind(&settings.network)
    .bind(to)
    .bind(to_hash)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// Deletes the configured registries' (`$2` LAND, `$3` Estate) events that
/// `which` selects and the rights rows each decided, by the fold legs' keys;
/// answers how many events.
fn delete_events_sql(which: &str) -> String {
    format!(
        "
WITH gone AS (
    DELETE FROM land_authz.authz_event
    WHERE token_address IN ($2, $3) AND {which}
    RETURNING token_address, kind, token_id, account, operator
),
tokens AS (
    DELETE FROM land_authz.token_right r USING gone g
    WHERE g.kind IN ('approval', 'transfer', 'update_operator') AND g.token_id IS NOT NULL
      AND (r.token_address, r.token_id) = (g.token_address, g.token_id)
),
accounts AS (
    DELETE FROM land_authz.account_right r USING gone g
    WHERE g.kind IN ('update_manager', 'approved_for_all')
      AND (r.token_address, r.account, r.operator, r.kind) = (g.token_address, g.account, g.operator, g.kind)
),
members AS (
    DELETE FROM land_authz.estate_land el USING gone g
    WHERE g.token_address = $3 AND g.kind IN ('add_land', 'remove_land') AND el.land_token_id = g.token_id
)
SELECT count(*) FROM gone"
    )
}

/// Whether the blocks `[from, to]` start with ones whose logs an endpoint may
/// have dropped. Nearer the head, no pass spends a request on that question.
fn starts_old(from: u64, to: u64) -> bool {
    usize::try_from(to.saturating_sub(from)).is_ok_and(|blocks| blocks >= HEADER_BATCH)
}

/// The share of a live pass that [`replay_may_start`] can take.
pub const REPLAY_CHECK_TIME_LIMIT: std::time::Duration = std::time::Duration::from_secs(15);

/// Whether the requested replay from `from` can start now. Its rewind
/// withdraws the rights until the history is read again, so the endpoint
/// first has to show that it can serve the replay ([`unfit_for_replay`]).
/// Until it does, the replay stays requested and the pass goes on without it.
/// A replay that switches registries leaves nothing to go on with: the pass
/// fails.
async fn replay_may_start(
    state: &LandAuthzState,
    rpc_url: &str,
    from: u64,
    sent: &AtomicUsize,
) -> anyhow::Result<bool> {
    let settings = &state.settings;
    let Some(row) = cursor(&state.pool, &settings.network).await? else {
        // The pass checks a first walk itself.
        return Ok(true);
    };
    let switch = row.land_registry != settings.land_registry
        || row.estate_registry != settings.estate_registry;
    if switch && from > settings.start_block {
        // Only a full replay switches: [`ensure_cursor`] refuses this one.
        return Ok(true);
    }
    // A replay from past the cursor starts at the cursor, and no block below
    // the registries' first one tells anything.
    let next = u64::try_from(row.last_block.saturating_add(1)).unwrap_or(0);
    let first = from.min(next).max(settings.start_block);
    let cost = land_rpc_cost(&settings.network, "walk");
    let rpc = Rpc::at(&state.http, rpc_url)
        .with_cost(&cost)
        .counting(sent);
    let check = unfit_for_replay(&rpc, settings, first);
    let why = match tokio::time::timeout(settings.replay_check_time_limit, check).await {
        Ok(Ok(None)) => return Ok(true),
        Ok(Ok(Some(why))) => why,
        Ok(Err(error)) => error.to_string(),
        Err(_) => "it did not answer in time".to_owned(),
    };
    crate::chain_index::rpc::waiting_land_replay();
    if switch {
        bail!(
            "the replay that switches the index to the configured registries waits, because the \
             endpoint did not show that it can serve it: {why}. Set ETH_RPC_URL to one that does"
        );
    }
    tracing::error!(network = %settings.network, from, %why, "land-authz: the requested replay waits and the index goes on without it: the endpoint did not show that it can serve the replay. Set ETH_RPC_URL to one that does, or unset LAND_AUTHZ_REPLAY_FROM_BLOCK");
    Ok(false)
}

/// Why the endpoint cannot serve a replay from `first`, if it shows that: it
/// must keep the logs there ([`keeps_logs`]) and answer the walk's own read of
/// them within the smallest allowance.
async fn unfit_for_replay(
    rpc: &Rpc<'_>,
    settings: &Settings,
    first: u64,
) -> Result<Option<String>, RpcError> {
    let target = walk_target(settings, rpc.head_block().await?);
    if first > target {
        return Ok(None);
    }
    if starts_old(first, target) && !keeps_logs(rpc, first, target).await?.value.shown()? {
        return Ok(Some(format!(
            "it does not serve the logs from block {first}"
        )));
    }
    let block = rpc.block_header(first).await?;
    walk_logs(rpc, settings, first, &block, MIN_REQUESTS_PER_PASS).await?;
    Ok(None)
}

/// Whether the requested replay is now durable, so the pass goes on; it is
/// then consumed. A deferred one stays requested and ends the pass without
/// an error, so the next pass comes at the normal interval rather than
/// after the error backoff.
fn replay_begun(state: &LandAuthzState, started: ReplayStart) -> anyhow::Result<bool> {
    let settings = &state.settings;
    match started {
        ReplayStart::Begun => {
            state.replay_requested.store(true, Ordering::SeqCst);
            Ok(true)
        }
        ReplayStart::Deferred => {
            // Warned, not just noted: a fold left open (a connection idle in
            // its transaction) defers the switch on every pass until it ends.
            tracing::warn!(network = %settings.network, "land-authz: the replay was deferred: a lock was not granted in time (another pass admitting a cursor, a fold of the old registries holding theirs, or another writer of the cursor row), or the cursor was switched under the rewind; retrying next pass");
            Ok(false)
        }
        ReplayStart::Refused => {
            bail!("the land-authz cursor was rebound to other registries during the replay")
        }
        ReplayStart::SharedDatabase { other } => Err(shared_database(&settings.network, &other)),
    }
}

type HeadSender = tokio::sync::oneshot::Sender<(u64, DateTime<Utc>)>;

/// One periodic pass: replay if requested, check the cursor block's hash
/// ([`check_cursor_block`]), catch up to the confirmed head under the request
/// budget, and when caught up fold and (within [`HEAD_LAG_BLOCKS`] of the
/// confirmed head, with no `stop_block` holding the index short) publish.
async fn run_pass_to_publication(
    state: &LandAuthzState,
    ctx: &JobContext,
    deadline: Option<tokio::time::Instant>,
    observation: Option<HeadSender>,
    sent: &AtomicUsize,
) -> anyhow::Result<(PassOutcome, bool)> {
    let settings = &state.settings;
    let Some(rpc_url) = settings.rpc_url.as_deref() else {
        bail!("ETH_RPC_URL is unset: the land-authz indexer has no log source");
    };
    let pool = &state.pool;
    // The replay counts as done only once its rewind is durable: a failed
    // write leaves it requested, and the next pass tries again.
    let replay = settings
        .replay_from_block
        .filter(|_| !state.replay_requested.load(Ordering::SeqCst));
    let replay = match replay {
        Some(from) if !replay_may_start(state, rpc_url, from, sent).await? => None,
        replay => replay,
    };
    // A full replay rebinds the cursor to the configured registries, so it
    // runs before the check that refuses a cursor indexed from other ones
    // (the remedy that check names); a partial replay never rewinds another
    // registries' cursor.
    let full = replay.filter(|&from| from <= settings.start_block);
    if let Some(from) = full {
        let started = begin_replay(pool, settings, from)
            .await
            .context("beginning the replay")?;
        if !replay_begun(state, started)? {
            return Ok((PassOutcome::default(), false));
        }
    }
    let mut row = match ensure_cursor(pool, settings).await {
        // A new cursor waits on another pass's admission past the lock
        // timeout: the pass ends as a deferred replay does, without the
        // error backoff.
        Err(e)
            if e.downcast_ref::<sqlx::Error>()
                .is_some_and(lock_not_available) =>
        {
            tracing::warn!(network = %settings.network, "land-authz: the cursor waits on another pass admitting one; retrying next pass");
            return Ok((PassOutcome::default(), false));
        }
        row => row?,
    };
    if let Some(from) = replay {
        if full.is_none() {
            let started = begin_replay(pool, settings, from)
                .await
                .context("beginning the replay")?;
            if !replay_begun(state, started)? {
                return Ok((PassOutcome::default(), false));
            }
        }
        row = cursor(pool, &settings.network)
            .await?
            .context("cursor row after the replay rewind")?;
        tracing::warn!(network = %settings.network, from, "land-authz: replay started; LAND rights are unavailable until it is folded at head. Unset LAND_AUTHZ_REPLAY_FROM_BLOCK once it has published: while it is set, every restart replays again");
    }
    let cost = land_rpc_cost(&settings.network, "walk");
    let rpc = Rpc::at(&state.http, rpc_url)
        .with_cost(&cost)
        .counting(sent);
    if let Some(to) = check_cursor_block(state, &rpc, row.last_block)
        .await
        .context("checking the cursor block's hash")?
    {
        return Ok((
            PassOutcome {
                indexed_to: to,
                reorg_rewound_to: Some(to),
                ..Default::default()
            },
            false,
        ));
    }
    let observed_at = Utc::now();
    let head = rpc.head_block().await.context("eth_blockNumber")?;
    // Every height the pass handles is at most the head ([`row_block`]).
    if i64::try_from(head).is_err() {
        bail!("eth_blockNumber {head} is past the bigint range");
    }
    if let Some(sender) = observation {
        let _ = sender.send((head, observed_at));
    }
    let target = walk_target(settings, head);
    let mut outcome = PassOutcome {
        head,
        indexed_to: row.last_block,
        ..Default::default()
    };
    let from = u64::try_from(row.last_block + 1)
        .with_context(|| format!("cursor block {} is below the start", row.last_block))?;
    if from <= target {
        // An endpoint without the old logs answers their blocks with none, and
        // a stored event shows it only for its own block. The requests are not
        // the walk's, so they never use up a small allowance.
        if starts_old(from, target) {
            let kept = match keeps_logs(&rpc, from, target).await.map(|read| read.value) {
                // Published rights would go offline over a filter that the
                // walk itself never sends.
                Ok(Kept::Refused(why)) if from > settings.start_block => {
                    tracing::warn!(network = %settings.network, from, %why, "land-authz: the endpoint refuses eth_getLogs by block hash without an address, so it cannot show that it keeps the logs of these blocks; indexing them unchecked");
                    Ok(true)
                }
                kept => kept.and_then(Kept::shown),
            };
            if !kept.context("checking that the endpoint keeps old logs")? {
                bail!(
                    "the endpoint does not serve the logs from block {from}; nothing was indexed. \
                     Set ETH_RPC_URL to one that does"
                );
            }
        }
        sync_range(
            state,
            &rpc,
            from,
            target,
            settings.requests_per_pass,
            Some(ctx),
            &mut outcome,
        )
        .await
        .context("eth_getLogs")?;
        if outcome.paused {
            return Ok((outcome, false));
        }
    }
    // The fold's lower bound and the cursor's `rewrites`, read in one
    // statement: the publication below requires the same `rewrites`, so a
    // rewrite between the two (an offline rights reset, a rewind) is not
    // covered by a fold chosen before it.
    let (since, rewrites): (Option<i64>, i64) = sqlx::query_as(
        "SELECT folded_block, rewrites FROM land_authz.index_cursor WHERE network = $1",
    )
    .bind(&settings.network)
    .fetch_one(pool)
    .await
    .context("the cursor's fold bound")?;
    let counts = async {
        let mut tx = pool.begin().await?;
        let counts = fold_in_tx_before(&mut tx, settings, since, deadline).await?;
        ctx.check_fence(&mut tx).await?;
        tx.commit().await?;
        Ok::<_, IndexError>(counts)
    }
    .await
    .context("folding the log")?;
    outcome.folded = Some(counts);
    let latest = rpc
        .head_block()
        .await
        .context("eth_blockNumber after the fold")?;
    let latest_confirmed = latest.saturating_sub(settings.confirmations);
    let held_short = settings.stop_block.is_some_and(|s| s < latest_confirmed);
    if held_short {
        ctx.progress(format!("indexed to {target}, head {latest}: LAND_AUTHZ_STOP_BLOCK holds the index short, not published"));
        return Ok((outcome, false));
    }
    if latest_confirmed.saturating_sub(target) > HEAD_LAG_BLOCKS {
        ctx.progress(format!(
            "folded at {target} but the head moved to {latest}; publishing after the next catch-up"
        ));
        return Ok((outcome, false));
    }
    // The publication commits under the fence too: a pass that lost its
    // lease does not publish LAND rights on its own reading.
    outcome.published = async {
        let mut tx = pool.begin().await?;
        let published = mark_folded_unrewritten(&mut *tx, settings, target, rewrites).await?;
        ctx.check_fence(&mut tx).await?;
        tx.commit().await?;
        Ok::<_, IndexError>(published)
    }
    .await
    .context("publishing the fold")?;
    if !outcome.published {
        tracing::warn!(network = %settings.network, target, "land-authz: fold not published (cursor moved or rewritten, or no full replay recorded)");
    }
    ctx.progress(format!(
        "folded at block {target} (head {latest}): {} tokens, {} account rights, {} estate lands; published={}",
        counts.tokens, counts.accounts, counts.estate_lands, outcome.published
    ));
    Ok((outcome, true))
}

async fn publication_pass(
    refreshing: bool,
    deadline: tokio::time::Instant,
    pass: impl std::future::Future<Output = anyhow::Result<(PassOutcome, bool)>>,
) -> anyhow::Result<(PassOutcome, bool)> {
    if refreshing {
        tokio::time::timeout_at(deadline, pass)
            .await
            .context("LAND live pass exceeded its publication deadline")?
    } else {
        pass.await
    }
}

/// Refresh a publication within its live deadline, then repair history.
/// A first replay without a publication keeps the full bootstrap fold budget.
pub async fn run_pass(state: &LandAuthzState, ctx: &JobContext) -> anyhow::Result<PassOutcome> {
    run_pass_with_budget(state, ctx, crate::LIVE_PASS_TIME_LIMIT).await
}

/// Only the scheduled job identifies the provider for metrics. Use the
/// walk's own head even on an empty range or if a later step fails. The
/// observation shares no request budget or result with publication.
pub(crate) async fn run_job_pass(
    state: &LandAuthzState,
    ctx: &JobContext,
) -> anyhow::Result<PassOutcome> {
    use crate::chain_index::logs::{LogSource, RpcSource};

    let (tx, rx) = tokio::sync::oneshot::channel();
    let budget = crate::LIVE_PASS_TIME_LIMIT;
    let deadline = tokio::time::Instant::now() + budget + LEGACY_REPAIR_TIME_LIMIT;
    let sent = AtomicUsize::new(0);
    let pass = run_pass_inner(state, ctx, budget, Some(tx), &sent);
    let observe = async {
        let Ok((head, at)) = rx.await else { return };
        let Some(url) = state.settings.rpc_url.as_deref() else {
            return;
        };
        // LAND reads block hashes and height, neither of which verifies the
        // chain. A previous pass (even at this URL) may predate a failover.
        let cost = land_rpc_cost(&state.settings.network, "observation");
        let source = RpcSource::new(Rpc::at(&state.http, url).with_cost(&cost).counting(&sent));
        let verify = async {
            let Ok(chain) = source.chain_id().await else {
                return;
            };
            if crate::chain_index::portal::dataset_chain(&state.settings.network)
                == Some(chain.value)
            {
                crate::chain_index::observation::record(&state.pool, url, chain.value, head, at)
                    .await;
            }
        };
        // Never extend the live publication + repair allowance or hold up
        // shutdown for an endpoint that ignores the identity request.
        let until = deadline.min(tokio::time::Instant::now() + std::time::Duration::from_secs(2));
        tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => {}
            _ = tokio::time::sleep_until(until) => {}
            _ = verify => {}
        }
    };
    let (result, ()) = tokio::join!(pass, observe);
    let rpc_sends = sent.into_inner();
    // A failed pass has spent its requests too.
    tracing::info!(
        network = %state.settings.network,
        rpc_sends,
        budgeted_requests = result.as_ref().ok().map(|outcome| outcome.requests),
        failed = result.is_err(),
        "land-authz: pass RPC usage"
    );
    let mut outcome = result?;
    outcome.rpc_sends = rpc_sends;
    Ok(outcome)
}

pub(crate) async fn run_pass_with_budget(
    state: &LandAuthzState,
    ctx: &JobContext,
    budget: std::time::Duration,
) -> anyhow::Result<PassOutcome> {
    let sent = AtomicUsize::new(0);
    let mut outcome = run_pass_inner(state, ctx, budget, None, &sent).await?;
    outcome.rpc_sends = sent.into_inner();
    Ok(outcome)
}

async fn run_pass_inner(
    state: &LandAuthzState,
    ctx: &JobContext,
    budget: std::time::Duration,
    observation: Option<HeadSender>,
    sent: &AtomicUsize,
) -> anyhow::Result<PassOutcome> {
    let deadline = tokio::time::Instant::now() + budget;
    let refreshing = cursor(&state.pool, &state.settings.network)
        .await?
        .is_some_and(|cursor| cursor.folded_block.is_some());
    let pass = run_pass_to_publication(
        state,
        ctx,
        refreshing.then_some(deadline),
        observation,
        sent,
    );
    // A first full replay can need the existing long fold budget. It cannot
    // supply financial evidence until it publishes. Live refreshes are bounded
    // so their publication gap has a finite freshness allowance.
    let (mut outcome, repair) = publication_pass(refreshing, deadline, pass).await?;
    // Outside the publication deadline and only after the owner-fenced
    // commit. A missed hint leaves the consumer's recovery timer intact.
    if outcome.published {
        crate::jobs::notify(&state.pool, crate::shared::notifications::wake::LAND).await;
    }
    if !repair {
        return Ok(outcome);
    }
    let settings = &state.settings;
    let rpc_url = settings
        .rpc_url
        .as_deref()
        .context("ETH_RPC_URL is unset")?;
    let cost = land_rpc_cost(&settings.network, "repair");
    let rpc = Rpc::at(&state.http, rpc_url)
        .with_cost(&cost)
        .counting(sent);
    // Publish ordinary ownership before potentially slow historical repair.
    // A cancelled/timed-out repair retains committed chunks and leaves its
    // collaborator gate false until a subsequent pass observes an empty set.
    let remaining = settings
        .requests_per_pass
        .max(2)
        .saturating_sub(outcome.requests);
    let before_repairs = outcome.requests;
    let repairs_started = tokio::time::Instant::now();
    tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => { outcome.paused = true; }
        _ = tokio::time::sleep(LEGACY_REPAIR_TIME_LIMIT) => {
            tracing::warn!("land-authz: historical repair time budget exhausted");
        }
        result = async {
            let repaired = async {
                repair_timestamps(state, &rpc, remaining, &mut outcome.requests)
                    .await
                    .map_err(|error| ("timestamp", error))?;
                let remaining = remaining.saturating_sub(outcome.requests - before_repairs);
                repair_transfer_parties(state, &rpc, remaining, &mut outcome.requests)
                    .await
                    .map_err(|error| ("transfer", error))
            }
            .await;
            if let Err((repair, error)) = repaired {
                tracing::warn!(%error, repair, "land-authz: legacy {repair} repair deferred");
            }
            // The fill shares the repairs' limit and starts no batch in its
            // last `TOKEN_TIME_FILL_MARGIN`, so it never extends a pass past
            // the limit.
            let deadline = (tokio::time::Instant::now() + TOKEN_TIME_FILL_BUDGET)
                .min(repairs_started + LEGACY_REPAIR_TIME_LIMIT - TOKEN_TIME_FILL_MARGIN);
            fill_token_times(state, deadline).await
        } => {
            match result {
                Ok(fill) if fill.batches > 0 || fill.deferred => tracing::info!(
                    batches = fill.batches,
                    filled = fill.filled,
                    done = fill.done,
                    deferred = fill.deferred,
                    "land-authz: token times filled"
                ),
                Ok(_) => {}
                Err(error) => tracing::warn!(%error, "land-authz: token time fill deferred"),
            }
        }
    }
    Ok(outcome)
}

/// The estate-membership kinds, named here so the fold SQL and the schema
/// CHECK are read next to each other.
pub const ESTATE_KINDS: [&str; 2] = [KIND_ADD_LAND, KIND_REMOVE_LAND];

#[cfg(test)]
mod tests {
    use super::*;

    fn rpc_log(number: u64) -> RpcLog {
        serde_json::from_value(json!({
            "address": "", "topics": [], "data": "",
            "blockNumber": format!("0x{number:x}"), "logIndex": "0x0"
        }))
        .unwrap()
    }

    #[test]
    fn timestamp_window_checks_the_provider_prefix_and_each_log() {
        let request = ScanRange { from: 100, to: 200 };
        for end in [99, 201] {
            assert!(log_blocks(request, end, "estate", &[]).is_err());
        }
        let log = rpc_log(180);
        assert!(log_blocks(request, 150, "estate", std::slice::from_ref(&log)).is_err());
        let read = ScanRange { from: 100, to: 180 };
        let blocks = log_blocks(request, 180, "estate", std::slice::from_ref(&log)).unwrap();
        assert_eq!(timestamp_window(read, &blocks, 200).1, [180]);

        let parcels = [RpcLog {
            topics: vec![crate::events::TOPIC_UPDATE.into()],
            ..log
        }];
        let Err(error) = log_blocks(request, 150, "estate", &parcels) else {
            panic!("accepted out-of-range parcel")
        };
        assert!(error.to_string().contains("0xb4"));
        let blocks = log_blocks(request, 180, "estate", &parcels).unwrap();
        assert!(timestamp_window(read, &blocks, 200).1.is_empty());

        let end = u64::try_from(HEADER_BATCH).unwrap();
        let logs: Vec<_> = (0..=end).rev().map(rpc_log).collect();
        let read = ScanRange { from: 0, to: end };
        let blocks = log_blocks(read, end, "estate", &logs).unwrap();
        let (short, missing) = timestamp_window(read, &blocks, end + 1);
        assert_eq!(missing.len(), HEADER_BATCH);
        assert_eq!(short.to, end - 1);
        assert_eq!(hydrated_end(short, Some(0)).unwrap(), None);
        // A matching opening witness frees one slot in the batch.
        let (full, missing) = timestamp_window(read, &blocks, end);
        assert_eq!(full.to, end);
        assert_eq!(missing.len(), HEADER_BATCH);
        assert!(!missing.contains(&end));
    }

    #[test]
    fn hydration_can_only_shorten_the_actual_log_read() {
        let read = ScanRange { from: 100, to: 150 };
        assert!(hydrated_end(read, Some(180)).is_err());
        assert_eq!(hydrated_end(read, None).unwrap(), Some(150));
        assert_eq!(hydrated_end(read, Some(120)).unwrap(), Some(119));
        assert_eq!(hydrated_end(read, Some(100)).unwrap(), None);
    }

    #[test]
    fn unordered_block_evidence_survives_omissions_and_discarded_parcels() {
        let read = ScanRange { from: 100, to: 102 };
        let first = RpcLog {
            block_hash: Some("0xAA".into()),
            block_timestamp: Some("0x10".into()),
            ..rpc_log(101)
        };
        let parcel = RpcLog {
            block_hash: Some("0xaa".into()),
            block_timestamp: Some("0x010".into()),
            topics: vec![crate::events::TOPIC_UPDATE.into()],
            ..rpc_log(101)
        };
        let mut logs = [first, rpc_log(102), rpc_log(101), rpc_log(100), parcel];
        assert!(log_blocks(read, 102, "estate", &logs).is_ok());
        logs[4].block_timestamp = Some("0x11".into());
        assert!(log_blocks(read, 102, "estate", &logs).is_err());
        logs[4].block_timestamp = None;
        logs[4].block_hash = Some("0xbb".into());
        assert!(log_blocks(read, 102, "estate", &logs).is_err());
    }

    #[test]
    fn hydration_requires_all_hashes_and_agreement_with_supplied_times() {
        let read = ScanRange { from: 100, to: 102 };
        let timed = RpcLog {
            block_hash: Some("0xaa".into()),
            block_timestamp: Some("0x10".into()),
            ..rpc_log(101)
        };
        let headers = HashMap::from([(
            101,
            BlockHeader {
                number: 101,
                hash: "0xAA".into(),
                timestamp: 16,
            },
        )]);
        for missing in [None, Some("0x0".into()), Some("invalid".into())] {
            let mut logs = [
                RpcLog {
                    block_timestamp: missing,
                    ..timed.clone()
                },
                timed.clone(),
            ];
            let barrier = |logs: &[RpcLog]| {
                let blocks = log_blocks(read, 102, "estate", logs).unwrap();
                timestamp_barrier(read, &blocks, &headers)
            };
            assert_eq!(barrier(&logs), None);
            logs[1].block_timestamp = Some("0x11".into());
            assert_eq!(barrier(&logs), Some(101));
            logs[1].block_timestamp = Some("0x10".into());
            logs[0].block_hash = None;
            assert_eq!(barrier(&logs), Some(101));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_live_pass_has_a_deadline_but_bootstrap_can_take_longer() {
        let slow = || async {
            tokio::time::sleep(crate::LIVE_PASS_TIME_LIMIT + std::time::Duration::from_secs(1))
                .await;
            Ok((PassOutcome::default(), false))
        };
        let deadline = tokio::time::Instant::now() + crate::LIVE_PASS_TIME_LIMIT;
        let error = publication_pass(true, deadline, slow()).await.unwrap_err();
        assert!(error.to_string().contains("publication deadline"));
        publication_pass(false, deadline, slow()).await.unwrap();
    }

    #[test]
    fn production_rebind_lock_timeout_is_five_seconds() {
        assert_eq!(REBIND_LOCK_TIMEOUT, std::time::Duration::from_secs(5));
        let settings = Settings::for_network("mainnet", None).unwrap();
        assert_eq!(settings.rebind_lock_timeout, REBIND_LOCK_TIMEOUT);
        assert_eq!(lock_timeout_setting(REBIND_LOCK_TIMEOUT), "5000ms");
    }

    #[test]
    fn index_readiness_requires_a_complete_recent_fold() {
        let now = Utc::now();
        let row = |last: i64, folded: Option<i64>, at: Option<DateTime<Utc>>| Cursor {
            network: "ethereum-mainnet".into(),
            land_registry: String::new(),
            estate_registry: String::new(),
            last_block: last,
            folded_block: folded,
            folded_at: at.map(|t| t.naive_utc()),
            full_replay_started: true,
            updated_at: now.naive_utc(),
        };
        for last in [100, 101] {
            for events_past_fold in [false, true] {
                for age in [
                    -ChronoDuration::microseconds(1),
                    ChronoDuration::zero(),
                    READY_WINDOW,
                    READY_WINDOW + ChronoDuration::microseconds(1),
                ] {
                    let obs = CursorObservation {
                        cursor: row(last, Some(100), Some(now - age)),
                        observed_at: now.naive_utc(),
                        events_past_fold,
                    };
                    let fresh = (ChronoDuration::zero()..=READY_WINDOW).contains(&age);
                    assert_eq!(
                        observation_ready(&obs, "", ""),
                        fresh && (last == 100 || !events_past_fold)
                    );
                    assert!(!observation_ready(&obs, "other", ""));
                    assert!(!observation_ready(&obs, "", "other"));
                }
            }
        }
        assert!(!index_ready(&row(100, None, None), now));
        assert!(!index_ready(&row(101, Some(100), Some(now)), now));
        assert!(!index_ready(
            &row(100, Some(100), Some(now - ChronoDuration::minutes(31))),
            now
        ));
        assert!(!index_ready(
            &row(100, Some(100), Some(now + ChronoDuration::seconds(1))),
            now
        ));
        assert!(index_ready(
            &row(100, Some(100), Some(now - ChronoDuration::minutes(2))),
            now
        ));
    }
}
