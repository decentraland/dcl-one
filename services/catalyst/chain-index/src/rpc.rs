//! Ethereum JSON-RPC logs, headers and bounded range retrieval.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::time::Instant;

pub use crate::observe::observe_log_reads;
use serde::Deserialize;
use serde_json::{Value, json};

const RPC_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
// Allow one full timeout and a narrower retry, even with an unlimited
// caller budget. The probe and any retries after it share this deadline.
const LOG_READ_TIMEOUT: Duration = Duration::from_secs(2 * RPC_TIMEOUT.as_secs());
/// The times one log read asks its range again after a node that has not
/// reached the end: the next request can land on another node.
const LAGGING_NODE_RETRIES: usize = 2;
/// The wait before the last of them, for an endpoint whose nodes all lag.
const LAGGING_NODE_DELAY: Duration = Duration::from_millis(500);
const RPC_BODY_CAP: usize = 64 * 1024 * 1024;
pub const HEADER_BATCH: usize = 100;

const SENDS: dcl_metrics::CounterFamily<1> = dcl_metrics::CounterFamily::new(
    "catalyst_chain_rpc_sends_total",
    "HTTP attempts by the shared chain RPC client, including failures and cancellations.",
    Some(dcl_metrics::Unit::Count),
    &["method"],
);
const REFUSALS: dcl_metrics::CounterFamily<1> = dcl_metrics::CounterFamily::new(
    "catalyst_chain_rpc_refusals_total",
    "Endpoint failures and log filter refusals by class.",
    Some(dcl_metrics::Unit::Count),
    &["reason"],
);
const INDEX_SENDS: dcl_metrics::CounterFamily<3> = dcl_metrics::CounterFamily::new(
    "catalyst_index_rpc_sends_total",
    "Chain RPC HTTP attempts attributed to an indexing phase, including failures and cancellations.",
    Some(dcl_metrics::Unit::Count),
    &["indexer", "network", "phase"],
);
const INDEX_CALLS: dcl_metrics::CounterFamily<3> = dcl_metrics::CounterFamily::new(
    "catalyst_index_rpc_calls_total",
    "JSON-RPC calls attempted by an indexing phase, counting each batch element separately.",
    Some(dcl_metrics::Unit::Count),
    &["indexer", "network", "phase"],
);
const INDEX_REFUSALS: dcl_metrics::CounterFamily<3> = dcl_metrics::CounterFamily::new(
    "catalyst_index_rpc_refusals_total",
    "Classified chain RPC refusals attributed to an indexing phase.",
    Some(dcl_metrics::Unit::Count),
    &["indexer", "network", "phase"],
);
const SHARED_TIMESTAMPS: dcl_metrics::CounterFamily<3> = dcl_metrics::CounterFamily::new(
    "catalyst_index_shared_timestamps_total",
    "Timestamp batch coordination decisions while sharing is enabled.",
    Some(dcl_metrics::Unit::Count),
    &["indexer", "network", "outcome"],
);
pub const FAMILIES: &[dcl_metrics::Descriptor] = &[
    SENDS.descriptor,
    REFUSALS.descriptor,
    INDEX_SENDS.descriptor,
    INDEX_CALLS.descriptor,
    SHARED_TIMESTAMPS.descriptor,
    INDEX_REFUSALS.descriptor,
    crate::observe::DROPS.descriptor,
];

/// Resolve the phase's handles once, outside the send and retry loops.
/// A shared source gets one set for the whole group, regardless of how
/// many projections consume a response or charge their own budgets for it.
pub struct RpcCost {
    labels: [&'static str; 3],
    sends: dcl_metrics::Counter,
    calls: dcl_metrics::Counter,
    refusals: dcl_metrics::Counter,
}

impl RpcCost {
    /// Supply only fixed projection, network and phase names.
    pub fn new(indexer: &'static str, network: &'static str, phase: &'static str) -> Self {
        let labels = [indexer, network, phase];
        Self {
            labels,
            sends: INDEX_SENDS.handle(labels),
            calls: INDEX_CALLS.handle(labels),
            refusals: INDEX_REFUSALS.handle(labels),
        }
    }

    pub fn group(network: &'static str) -> Self {
        Self::new("shared", network, "group")
    }
}

/// Count rejected log coverage separately from transport failures. The
/// response reached the caller, which alone knows the accepted range.
pub fn invalid_land_log_coverage() {
    REFUSALS.handle(["land_log_coverage"]).increment(1);
}

/// Count one refusal per window, regardless of the number of conflicting logs.
pub(crate) fn log_conflict(block: i64, index: i64) -> RpcError {
    REFUSALS.handle(["log_conflict"]).increment(1);
    RpcError::Rpc(format!("conflicting logs at block {block}, index {index}"))
}

/// One supervisor's holds on its configured endpoints. No request sleeps
/// here. The supervisor delays new passes while current reads finish.
#[derive(Default)]
pub struct Cooldowns(Mutex<HashMap<String, Instant>>);

impl Cooldowns {
    pub fn until(&self, url: &str) -> Option<Instant> {
        self.0
            .lock()
            .expect("cooldowns")
            .get(url)
            .copied()
            .filter(|until| *until > Instant::now())
    }

    fn hold(&self, url: &str, duration: Duration) {
        let until = Instant::now() + duration;
        let mut entries = self.0.lock().expect("cooldowns");
        let entry = entries.entry(url.to_owned()).or_insert(until);
        *entry = (*entry).max(until);
    }
}

#[derive(Clone, Copy)]
enum EndpointFailure {
    Credentials,
    RateLimit,
    Unavailable,
}

impl EndpointFailure {
    fn policy(self) -> (&'static str, u64) {
        match self {
            Self::Credentials => ("credentials", 30),
            Self::RateLimit => ("rate_limit", 5),
            Self::Unavailable => ("unavailable", 2),
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Credentials => "RPC credentials rejected",
            Self::RateLimit => "RPC rate limited",
            Self::Unavailable => "upstream unavailable",
        }
    }
}

fn explicit_log_range(message: &str) -> bool {
    message.contains("[0x") && suggested_upper_bound(message).is_some()
        || message.contains("limited to a")
            && (message.contains("block range") || message.contains("blocks range"))
}

/// Only evidence about the endpoint can delay another projection.
/// In particular -32005 can be a filter limit or throttling.
fn endpoint_failure(method: &str, status: u16, answer: &Value) -> Option<EndpointFailure> {
    let code = answer.pointer("/error/code").and_then(Value::as_i64);
    let message = answer
        .pointer("/error/message")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(status, 401 | 403)
        || matches!(code, Some(401 | 403))
        || message.contains("invalid api key")
        || message.contains("invalid credentials")
    {
        Some(EndpointFailure::Credentials)
    } else if status == 429 || code == Some(429) {
        Some(EndpointFailure::RateLimit)
    } else if matches!(status, 502 | 503) || method != "eth_getLogs" && matches!(status, 504 | 524)
    {
        Some(EndpointFailure::Unavailable)
    } else if method == "eth_getLogs"
        && (explicit_log_range(&message)
            || message.contains("range") && suggested_range_limit(&message).is_some())
    {
        // A filter hint can mention plan rate limits. Explicit endpoint
        // statuses above still take priority over a suggested range.
        None
    } else if message.contains("unauthorized") {
        Some(EndpointFailure::Credentials)
    } else if message.contains("rate limit")
        || message.contains("rate-limit")
        || message.contains("too many requests")
    {
        Some(EndpointFailure::RateLimit)
    } else if message.contains("upstream unavailable")
        || message.contains("service unavailable")
        || message.contains("server busy")
        || message.contains("server overloaded")
    {
        Some(EndpointFailure::Unavailable)
    } else {
        None
    }
}

/// Whether a JSON-RPC error is about the endpoint (its credentials, its rate,
/// its state) and not about the request.
pub fn is_endpoint_error(code: i64, message: &str) -> bool {
    let answer = json!({ "error": { "code": code, "message": message } });
    endpoint_failure("", 200, &answer).is_some()
}

#[derive(Debug, thiserror::Error)]
pub enum RpcError {
    #[error("{source}")]
    Counted {
        requests: usize,
        source: Box<RpcError>,
    },
    /// A send or time limit stopped this pass. Retry through `upper`
    /// from the same starting block without advancing the cursor.
    #[error("RPC read budget exhausted at range ending {upper}")]
    Budget { upper: u64, requests: usize },
    /// The provider explicitly returned a null result for this numbered block.
    #[error("eth_getBlockByNumber {0} returned null")]
    BlockUnavailable(u64),
    /// The node that read the logs has another block at this height than the
    /// one the caller trusts ([`Rpc::on_branch`]).
    #[error("eth_getLogs came from a node with another block {0}")]
    OtherBranch(u64),
    #[error("rpc transport: {0}")]
    Transport(String),
    #[error("rpc returned an error that carries no usable block range: {0}")]
    Rpc(String),
    /// An answer whose result is not the shape the method returns.
    #[error("rpc returned a malformed answer: {0}")]
    Malformed(String),
    #[error(transparent)]
    Provider(#[from] crate::http::jsonrpc::RpcError),
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct RpcLog {
    pub address: String,
    pub topics: Vec<String>,
    pub data: String,
    #[serde(rename = "blockNumber")]
    pub block_number: String,
    #[serde(rename = "logIndex")]
    pub log_index: String,
    #[serde(rename = "blockTimestamp")]
    pub block_timestamp: Option<String>,
    #[serde(rename = "blockHash", default)]
    pub block_hash: Option<String>,
    #[serde(rename = "transactionHash", default)]
    pub transaction_hash: Option<String>,
}

// Keep zero padding for provider compatibility. Checking the first digit
// prevents from_str_radix from accepting a leading sign.
fn quantity_digits(s: &str) -> Option<&str> {
    let digits = s.strip_prefix("0x")?;
    digits
        .as_bytes()
        .first()?
        .is_ascii_hexdigit()
        .then_some(digits)
}

pub fn hex_to_i64(s: &str) -> Option<i64> {
    i64::from_str_radix(quantity_digits(s)?, 16).ok()
}

/// The public RPC caps a filtered `eth_getLogs` at ten thousand rows but names
/// a range that would fit; following that hint is what keeps a full history
/// scan to tens of requests instead of thousands of fixed-width windows.
pub fn suggested_upper_bound(message: &str) -> Option<u64> {
    let open = message.rfind('[')?;
    let close = message[open..].find(']')? + open;
    let inner = &message[open + 1..close];
    let (_, hi) = inner.split_once(',')?;
    u64::from_str_radix(hi.trim().trim_start_matches("0x"), 16).ok()
}

/// The other refusal shape the public endpoints answer (observed on
/// rpc.decentraland.org's second backend, 2026-09-25): "range 50000 exceeds
/// limit of 10000" names the widest window it takes, not a block.
pub fn suggested_range_limit(message: &str) -> Option<u64> {
    let (prefix, tail) = message.trim().split_once("exceeds limit of ")?;
    let mut words = prefix.split_ascii_whitespace().rev();
    let requested = match words.next() {
        Some("range") => false,
        Some(width)
            if width.bytes().all(|b| b.is_ascii_digit()) && words.next() == Some("range") =>
        {
            true
        }
        None => true, // Bare gateway hint, valid only for the current retry.
        _ => return None,
    };
    let tail = tail.strip_suffix(" (rate limit by plan)").unwrap_or(tail);
    let mut fields = tail.split_ascii_whitespace();
    let count = fields.next()?;
    match fields.next() {
        Some("block" | "blocks") if fields.next().is_none() => {}
        None if requested => {}
        _ => return None,
    }
    let mut groups = count.split(',');
    let first = groups.next()?;
    if first.is_empty()
        || !first.bytes().all(|b| b.is_ascii_digit())
        || (count.contains(',') && first.len() > 3)
    {
        return None;
    }
    let mut limit = first.parse::<u64>().ok()?;
    for group in groups {
        if group.len() != 3 || !group.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        limit = limit.checked_mul(1000)?.checked_add(group.parse().ok()?)?;
    }
    (limit > 0).then_some(limit)
}

/// A refusal no block range fixes: the filter names more addresses than
/// the endpoint takes ("exceed max addresses or topics per search
/// position"). The caller splits its address list instead of the range.
pub fn is_address_limit(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("max addresses") || m.contains("too many addresses")
}

/// How a node that lacks a block can answer its header instead of `null`.
fn is_missing_block(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    ["header not found", "block not found", "unknown block"]
        .iter()
        .any(|text| m.contains(text))
}

/// One block header's identity: the reorg check and the time bound of the
/// marketplace indexers read it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlockHeader {
    pub number: u64,
    pub hash: String,
    pub timestamp: i64,
}

impl BlockHeader {
    /// RPC decoding normalizes hashes to lowercase. The Shop schema enforces
    /// lowercase cursor and checkpoint hashes, so exact equality is safe there.
    /// This comparison defensively accepts witnesses from other sources that
    /// preserve a provider's hex casing.
    pub fn same_block(&self, other: &Self) -> bool {
        self.number == other.number
            && self.timestamp == other.timestamp
            && self.hash.eq_ignore_ascii_case(&other.hash)
    }
}

/// Ethereum logs and headers over the shared outbound client.
#[derive(Clone, Copy)]
pub struct Rpc<'a> {
    http: &'a crate::http::Outbound,
    pub(crate) url: &'a str,
    /// Counts every HTTP request as it is sent, whatever its outcome.
    sent: Option<&'a std::sync::atomic::AtomicUsize>,
    /// One read's own count, kept the same way beside `sent`.
    also: Option<&'a std::sync::atomic::AtomicUsize>,
    strict_status: bool,
    timestamp_flights: Option<&'a crate::logs::TimestampFlights>,
    cooldowns: Option<&'a Cooldowns>,
    cost: Option<&'a RpcCost>,
    branch: Option<&'a BlockHeader>,
}

impl<'a> Rpc<'a> {
    /// The client over another endpoint, for callers that pass their own
    /// filter to [`Rpc::get_logs_matching`].
    pub fn at(http: &'a crate::http::Outbound, url: &'a str) -> Self {
        Self {
            http,
            url,
            sent: None,
            also: None,
            strict_status: false,
            timestamp_flights: None,
            cooldowns: None,
            cost: None,
            branch: None,
        }
    }

    /// Opt in to overlapping timestamp reads within this network supervisor.
    pub fn with_timestamp_flights(
        mut self,
        flights: Option<&'a crate::logs::TimestampFlights>,
    ) -> Self {
        self.timestamp_flights = flights;
        self
    }

    pub(crate) fn timestamp_flights(&self) -> Option<&'a crate::logs::TimestampFlights> {
        self.timestamp_flights
    }

    pub(crate) fn timestamp_outcome(&self, outcome: crate::logs::TimestampOutcome) {
        if let Some(cost) = self.cost {
            let [indexer, network, _] = cost.labels;
            SHARED_TIMESTAMPS
                .handle([indexer, network, outcome.label()])
                .increment(1);
        }
    }

    /// Record endpoint failures for the scheduler that owns these walks.
    pub fn with_cooldowns(mut self, cooldowns: &'a Cooldowns) -> Self {
        self.cooldowns = Some(cooldowns);
        self
    }

    /// Charge attempts at handoff, even if the caller drops the future.
    pub fn with_cost(mut self, cost: &'a RpcCost) -> Self {
        self.cost = Some(cost);
        self
    }

    /// Take logs only from a node that has this block. Such a node is on the
    /// block's branch and has every block below it, so `block` must be at or
    /// above the ranges read. Without one, the node only has to have some
    /// block at the end of the range.
    pub fn on_branch(mut self, block: Option<&'a BlockHeader>) -> Self {
        self.branch = block;
        self
    }

    fn record_refusal(&self, reason: &'static str) {
        REFUSALS.handle([reason]).increment(1);
        if let Some(cost) = self.cost {
            cost.refusals.increment(1);
        }
    }

    fn refuse(&self, failure: EndpointFailure) {
        let (reason, seconds) = failure.policy();
        self.record_refusal(reason);
        if let Some(holds) = self.cooldowns {
            holds.hold(self.url, Duration::from_secs(seconds));
        }
    }

    pub(crate) fn observation_labels(&self) -> Option<[&'static str; 3]> {
        self.cost.map(|cost| cost.labels)
    }

    /// The endpoint's address.
    pub fn url(&self) -> &'a str {
        self.url
    }

    /// Preserve HTTP errors for callers that do not need range hints from their bodies.
    pub fn with_strict_status(mut self) -> Self {
        self.strict_status = true;
        self
    }

    /// The same client, adding one to `sent` for every HTTP request it sends
    /// (a call or a batch), before the request goes out: a read that fails
    /// after several requests has still spent them.
    pub fn counting(self, sent: &'a std::sync::atomic::AtomicUsize) -> Self {
        Self {
            sent: Some(sent),
            ..self
        }
    }

    /// The same client, also adding one to `sent` for every HTTP request it
    /// sends, beside the counter [`Rpc::counting`] gave it: one read's own
    /// count, retries and failures included.
    pub fn also_counting(self, sent: &'a std::sync::atomic::AtomicUsize) -> Self {
        Self {
            also: Some(sent),
            ..self
        }
    }

    /// One HTTP request about to be sent.
    fn jsonrpc(&self, method: &str, calls: usize) -> crate::http::jsonrpc::Rpc<'a> {
        let method = match method {
            "eth_chainId" => "eth_chainId",
            "eth_blockNumber" => "eth_blockNumber",
            "eth_getBlockByNumber" => "eth_getBlockByNumber",
            "eth_getLogs" => "eth_getLogs",
            "eth_getTransactionReceipt" => "eth_getTransactionReceipt",
            "eth_call" => "eth_call",
            "batch" => "batch",
            _ => "other",
        };
        SENDS.handle([method]).increment(1);
        if let Some(cost) = self.cost {
            cost.sends.increment(1);
            cost.calls.increment(calls as u64);
        }
        for sent in [self.sent, self.also].into_iter().flatten() {
            sent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        crate::http::jsonrpc::Rpc::new(self.http, self.url)
            .with_timeout(RPC_TIMEOUT)
            .with_body_cap(RPC_BODY_CAP)
    }

    /// A JSON-RPC batch over the same timeout and response body limit.
    pub async fn batch(
        &self,
        requests: &[Value],
    ) -> Result<Vec<Value>, crate::http::jsonrpc::RpcError> {
        let rpc = self.jsonrpc("batch", requests.len());
        if self.strict_status {
            rpc.batch_strict_status(requests).await
        } else {
            rpc.batch(requests).await
        }
        .inspect_err(|e| self.transport_failure("batch", e))
    }

    fn transport_failure(&self, method: &str, error: &crate::http::jsonrpc::RpcError) {
        use crate::http::jsonrpc::RpcError as HttpError;
        match error {
            // A wide log range can time out at the gateway or hit the
            // client timeout or body cap. Leave other walks runnable.
            HttpError::Transport(_) | HttpError::Status(504 | 524) if method == "eth_getLogs" => {
                self.record_refusal("log_transport");
            }
            HttpError::Status(500..=599) | HttpError::Transport(_) => {
                self.refuse(EndpointFailure::Unavailable)
            }
            HttpError::Status(status) => {
                if let Some(reason) = endpoint_failure(method, *status, &Value::Null) {
                    self.refuse(reason);
                }
            }
            _ => {}
        }
    }

    /// One call's envelope. Logs are read with [`Rpc::logs_with_end`].
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let rpc = self.jsonrpc(method, 1);
        let (status, answer) = if self.strict_status {
            let answer = rpc
                .envelope_strict_status(method, params)
                .await
                .inspect_err(|e| self.transport_failure(method, e))?;
            (200, answer)
        } else {
            rpc.envelope_with_status(method, params)
                .await
                .inspect_err(|e| self.transport_failure(method, e))
                .map_err(|e| RpcError::Transport(format!("{method}: {e}")))?
        };
        if answer.get("result").is_none_or(Value::is_null)
            && let Some(reason) = endpoint_failure(method, status, &answer)
        {
            self.refuse(reason);
        }
        Ok(answer)
    }

    /// The logs of one `eth_getLogs` filter, or the refusal's envelope.
    ///
    /// An endpoint is often several nodes, and one that has not reached
    /// `upper` answers with the logs it has and no error. One node answers a
    /// batch, so a header in the same batch shows what that node had: the
    /// caller's block ([`Self::on_branch`]), or else any block at `upper`.
    /// Logs without that header, or with another hash, are never accepted.
    async fn logs_with_end(&self, filter: Value, upper: u64) -> Result<Value, RpcError> {
        const METHOD: &str = "eth_getLogs";
        let is_refusal = |reply: &Value| reply.get("error").is_some_and(|e| !e.is_null());
        let last = self.branch.map_or(upper, |block| block.number);
        if last < upper {
            return Err(RpcError::Rpc(format!(
                "block {last} says nothing about logs through {upper}"
            )));
        }
        // The header goes first: a node runs a batch in order, so it had the
        // block before it searched the logs, not only after.
        let batch = [
            crate::http::jsonrpc::request(
                2,
                "eth_getBlockByNumber",
                json!([format!("0x{last:x}"), false]),
            ),
            crate::http::jsonrpc::request(1, METHOD, json!([filter])),
        ];
        let (status, answer) = self
            .jsonrpc(METHOD, batch.len())
            .batch_with_status(&batch)
            .await
            .inspect_err(|e| self.transport_failure(METHOD, e))
            .map_err(RpcError::Provider)?;
        let (mut logs, mut end, mut malformed) = (None, None, None);
        match answer {
            // One envelope refuses the whole batch, alone or in an array.
            Value::Array(mut items)
                if items.len() == 1 && is_refusal(&items[0]) && items[0]["id"].is_null() =>
            {
                logs = items.pop();
            }
            Value::Array(items) => {
                for item in items {
                    // Any reply can carry it, also the header's or one without an id.
                    if is_refusal(&item)
                        && let Some(reason) = endpoint_failure(METHOD, status, &item)
                    {
                        self.refuse(reason);
                        return Err(RpcError::Rpc(reason.message().into()));
                    }
                    let slot = match item["id"].as_u64() {
                        Some(1) => &mut logs,
                        Some(2) => &mut end,
                        _ => {
                            malformed = Some("unmatched reply to logs");
                            continue;
                        }
                    };
                    if slot.replace(item).is_some() {
                        malformed = Some("repeated reply to logs");
                    }
                }
            }
            refusal => logs = is_refusal(&refusal).then_some(refusal),
        }
        let mut logs = logs.unwrap_or_else(|| json!({}));
        if is_refusal(&logs) {
            logs["result"] = Value::Null;
        }
        let answered = logs.get("result").is_some_and(|r| !r.is_null());
        if !answered && let Some(reason) = endpoint_failure(METHOD, status, &logs) {
            self.refuse(reason);
            // The caller splits filters on an address-limit message.
            // An endpoint refusal can mention the filter as well, so
            // only pass the classified reason to that caller.
            return Err(RpcError::Rpc(reason.message().into()));
        }
        if !(200..300).contains(&status) {
            // Preserve explicit filter errors for the range reader. Only
            // an unclassified gateway timeout counts as log_transport.
            let refused = logs.pointer("/error/message").and_then(Value::as_str);
            let filter_error = refused.is_some_and(|message| {
                let lower = message.to_ascii_lowercase();
                explicit_log_range(&lower)
                    || suggested_range_limit(&lower).is_some()
                    || is_address_limit(message)
            });
            if answered || matches!(status, 504 | 524) && !filter_error {
                let error = crate::http::jsonrpc::RpcError::Status(status);
                self.transport_failure(METHOD, &error);
                return Err(error.into());
            }
        }
        if let Some(malformed) = malformed {
            return Err(RpcError::Malformed(malformed.into()));
        }
        let mut end = end.unwrap_or_default();
        let end_refused = is_refusal(&end);
        let no_block = match end.pointer("/error/message").and_then(Value::as_str) {
            Some(message) => is_missing_block(message),
            None => !end_refused && end.get("result") == Some(&Value::Null),
        };
        // Checked for refused logs too: a node can refuse a range past its head.
        if no_block {
            self.record_refusal("log_end");
            return Err(RpcError::BlockUnavailable(last));
        }
        if answered {
            if end_refused {
                // A limit on the whole batch can fall on the header. It is
                // the read's refusal, so a narrower range is asked next.
                end["result"] = Value::Null;
                return Ok(end);
            }
            let Some(end) = numbered_header(&end["result"], last) else {
                return Err(RpcError::Malformed(format!(
                    "eth_getLogs came without the header of block {last}"
                )));
            };
            if self
                .branch
                .is_some_and(|block| !block.hash.eq_ignore_ascii_case(&end.hash))
            {
                self.record_refusal("log_branch");
                return Err(RpcError::OtherBranch(last));
            }
        }
        Ok(logs)
    }

    pub async fn head_block(&self) -> Result<u64, RpcError> {
        let v = self.call("eth_blockNumber", json!([])).await?;
        v.get("result")
            .and_then(Value::as_str)
            .and_then(quantity_digits)
            .and_then(|digits| u64::from_str_radix(digits, 16).ok())
            .ok_or_else(|| RpcError::Rpc(format!("eth_blockNumber returned {v}")))
    }

    pub async fn finalized_header(&self) -> Result<BlockHeader, RpcError> {
        Ok(self.finalized_header_with_parent().await?.0)
    }

    /// Finalized header and its optional parent link for adjacent-height checks.
    pub async fn finalized_header_with_parent(
        &self,
    ) -> Result<(BlockHeader, Option<String>), RpcError> {
        let v = self
            .call("eth_getBlockByNumber", json!(["finalized", false]))
            .await?;
        let block = &v["result"];
        let number = block["number"]
            .as_str()
            .and_then(hex_to_i64)
            .and_then(|n| u64::try_from(n).ok())
            .ok_or_else(|| RpcError::Rpc("invalid finalized number".into()))?;
        let hash = block["hash"]
            .as_str()
            .filter(|h| {
                h.len() == 66
                    && h.starts_with("0x")
                    && h[2..].bytes().all(|c| c.is_ascii_hexdigit())
            })
            .ok_or_else(|| RpcError::Rpc("invalid finalized hash".into()))?
            .to_ascii_lowercase();
        let timestamp = block["timestamp"]
            .as_str()
            .and_then(hex_to_i64)
            .filter(|t| *t >= 0)
            .ok_or_else(|| RpcError::Rpc("invalid finalized timestamp".into()))?;
        Ok((
            BlockHeader {
                number,
                hash,
                timestamp,
            },
            block
                .get("parentHash")
                .map(|v| v.as_str().unwrap_or_default().to_owned()),
        ))
    }

    /// `eth_getBlockByNumber` without transactions: the hash and time of one block.
    pub async fn block_header(&self, number: u64) -> Result<BlockHeader, RpcError> {
        Ok(self.block_header_with_parent(number).await?.0)
    }

    /// The numbered header plus its parent link, when supplied. Callers
    /// consulting adjacent heights can reject contradictory fork evidence.
    pub async fn block_header_with_parent(
        &self,
        number: u64,
    ) -> Result<(BlockHeader, Option<String>), RpcError> {
        // A numbered header has no log-range hints to recover from an HTTP
        // error. In particular a 503 with a null body must remain retryable.
        let v = self
            .with_strict_status()
            .call(
                "eth_getBlockByNumber",
                json!([format!("0x{number:x}"), false]),
            )
            .await?;
        if v.get("id").and_then(Value::as_u64) != Some(1)
            || v.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        {
            return Err(RpcError::Malformed(
                "unmatched block header response".into(),
            ));
        }
        if v.get("error").is_some_and(|error| !error.is_null()) {
            return Err(RpcError::Rpc(format!(
                "eth_getBlockByNumber {number} returned {v}"
            )));
        }
        if v.get("result") == Some(&Value::Null) {
            return Err(RpcError::BlockUnavailable(number));
        }
        let block = &v["result"];
        let header = numbered_header(block, number)
            .ok_or_else(|| RpcError::Malformed(format!("invalid block header for {number}")))?;
        Ok((
            header,
            block
                .get("parentHash")
                .map(|v| v.as_str().unwrap_or_default().to_owned()),
        ))
    }

    /// Read one bounded batch without retrying missing entries. Check each
    /// reply against its own request before it can leave this batch. Two
    /// different replies to one ID make the response ambiguous, regardless of
    /// which came first. An exact repeat adds nothing.
    pub async fn block_header_batch(&self, chunk: &[u64]) -> Result<Vec<BlockHeader>, RpcError> {
        if chunk.is_empty() {
            return Ok(Vec::new());
        }
        if chunk.len() > HEADER_BATCH {
            return Err(RpcError::Transport("header batch exceeds limit".into()));
        }
        let body: Vec<Value> = chunk
            .iter()
            .enumerate()
            .map(|(i, n)| {
                crate::http::jsonrpc::request(
                    i as u64,
                    "eth_getBlockByNumber",
                    json!([format!("0x{n:x}"), false]),
                )
            })
            .collect();
        let items = self
            .with_strict_status()
            .batch(&body)
            .await
            .map_err(|e| RpcError::Transport(format!("eth_getBlockByNumber batch: {e}")))?;
        let mut seen: [Option<&Value>; HEADER_BATCH] = [None; HEADER_BATCH];
        let mut headers = Vec::with_capacity(chunk.len());
        for item in &items {
            let Some(id) = item["id"]
                .as_u64()
                .and_then(|id| usize::try_from(id).ok())
                .filter(|&id| id < chunk.len())
            else {
                continue;
            };
            if let Some(first) = seen[id].replace(item) {
                if first == item {
                    continue;
                }
                return Err(RpcError::Malformed(format!(
                    "conflicting replies to block header id {id}"
                )));
            }
            if item["jsonrpc"] == "2.0"
                && item["error"].is_null()
                && let Some(header) = numbered_header(&item["result"], chunk[id])
            {
                headers.push(header);
            }
        }
        Ok(headers)
    }

    /// `eth_getBlockByNumber` for many blocks, in JSON-RPC batches of at
    /// most [`HEADER_BATCH`] (one HTTP request each), keyed by number, and
    /// the requests it took. A batch the endpoint answers without an element
    /// leaves that block to one single call. The marketplace indexes need it:
    /// 4 in 10 of rpc.decentraland.org/polygon's backends omit a log's
    /// `blockTimestamp` (sampled 2026-09-25), and a window can hold a
    /// thousand distinct blocks.
    pub async fn block_headers(
        &self,
        numbers: &[u64],
    ) -> Result<(std::collections::HashMap<u64, BlockHeader>, usize), RpcError> {
        // Index scans normally supply a sorted set. For overlapping inputs,
        // ask once per height so two different chunks cannot prove it twice.
        let unique;
        let numbers = if numbers.is_sorted_by(|a, b| a < b) {
            numbers
        } else {
            let mut seen = std::collections::HashSet::new();
            unique = numbers
                .iter()
                .copied()
                .filter(|n| seen.insert(*n))
                .collect::<Vec<_>>();
            &unique
        };
        let mut out = HashMap::with_capacity(numbers.len());
        let mut requests = 0usize;
        for chunk in numbers.chunks(HEADER_BATCH) {
            for header in self.block_header_batch(chunk).await? {
                out.insert(header.number, header);
            }
            requests += 1;
            for n in chunk {
                if !out.contains_key(n) {
                    let header = self.block_header(*n).await?;
                    requests += 1;
                    out.insert(*n, header);
                }
            }
        }
        Ok((out, requests))
    }

    /// Logs over any filter: `address` and `topics` are the
    /// `eth_getLogs` fields as given. A refusal naming a block
    /// (`[from, hi]`) or a window width ("exceeds limit of N") narrows to
    /// it. An address refusal asks the caller to split. An opaque refusal
    /// or log transport failure gets two halvings and a single-block
    /// probe within the caller's budget. A successful probe
    /// establishes a size limit and lets the reader continue narrowing.
    pub async fn get_logs_matching(
        &self,
        from: u64,
        to: u64,
        address: &Value,
        topics: &Value,
    ) -> Result<(Vec<RpcLog>, u64, usize), RpcError> {
        self.get_logs_bounded(from, to, address, topics, usize::MAX)
            .await
    }

    /// A finite budget returns the narrowed retry range on a deadline, or when
    /// the node that answers lacks the trusted block.
    /// Pass `usize::MAX` only for callers that do not retain retry hints.
    pub async fn get_logs_bounded(
        &self,
        from: u64,
        to: u64,
        address: &Value,
        topics: &Value,
        budget: usize,
    ) -> Result<(Vec<RpcLog>, u64, usize), RpcError> {
        self.get_logs_with_cause(from, to, address, topics, budget)
            .await
            .map(|(logs, end, sends, _)| (logs, end, sends))
    }

    pub(crate) async fn get_logs_with_cause(
        &self,
        from: u64,
        to: u64,
        address: &Value,
        topics: &Value,
        budget: usize,
    ) -> Result<(Vec<RpcLog>, u64, usize, crate::runtime::Shortening), RpcError> {
        use crate::runtime::Shortening;
        let mut cause = Shortening::Unknown;
        let deadline = Instant::now() + LOG_READ_TIMEOUT;
        let observation = crate::observe::begin(self, address, topics);
        let mut upper = to;
        let mut opaque = 0;
        let mut resume = None;
        let mut single = None;
        let mut requests = 0usize;
        let mut lagging = 0;
        loop {
            if requests >= budget {
                return Err(RpcError::Budget { upper, requests });
            }
            if Instant::now() >= deadline {
                break;
            }
            requests += 1;
            let filter = json!({
                "fromBlock": format!("0x{from:x}"),
                "toBlock": format!("0x{upper:x}"),
                "address": address,
                "topics": topics,
            });
            use crate::http::jsonrpc::RpcError as HttpError;
            let mut attempt = observation
                .as_ref()
                .map(|o| o.attempt(from, upper, requests));
            let Ok(mut answer) =
                tokio::time::timeout_at(deadline, self.logs_with_end(filter, upper)).await
            else {
                self.record_refusal("log_transport");
                break;
            };
            // The body is owned: move the result out instead of copying it (a body may
            // reach `RPC_BODY_CAP`). A null result is dropped and read as no result.
            if let Ok(v) = &mut answer
                && let Some(result) = v
                    .as_object_mut()
                    .and_then(|m| m.remove("result"))
                    .filter(|r| !r.is_null())
            {
                let logs = read_logs(result)?;
                if let Some(attempt) = &mut attempt {
                    attempt.success(logs.len());
                }
                if let Some(next) = resume.take().filter(|_| requests < budget) {
                    // The endpoint serves one block. Resume narrowing so an
                    // opaque size limit does not turn a backfill into one
                    // successful block per window.
                    single = Some(logs);
                    upper = next;
                    continue;
                }
                return Ok((logs, upper, requests, cause));
            }
            if matches!(answer, Err(RpcError::BlockUnavailable(_)))
                && lagging < LAGGING_NODE_RETRIES
                && requests < budget
            {
                lagging += 1;
                if lagging == LAGGING_NODE_RETRIES {
                    tokio::time::sleep(LAGGING_NODE_DELAY).await;
                }
                continue;
            }
            // A narrower range is kept for the next pass.
            if lacks_trusted_block(&answer)
                && (single.is_some() || upper < to && budget != usize::MAX)
            {
                break;
            }
            cause = Shortening::Unknown;
            let hint = match answer {
                // Treat timeouts and body cap errors like opaque refusals.
                // The transport has already counted this request's failure.
                Err(RpcError::Provider(HttpError::Transport(_) | HttpError::Status(504 | 524)))
                    if upper > from =>
                {
                    if single.is_none() {
                        opaque += 1;
                    }
                    None
                }
                Err(error) => return Err(error),
                Ok(v) => {
                    let message = v
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("no result and no error")
                        .to_string();
                    if is_address_limit(&message) {
                        self.record_refusal("address");
                        return Err(RpcError::Rpc(message));
                    }
                    let lower = message.to_ascii_lowercase();
                    let width = suggested_range_limit(&lower).and_then(|n| from.checked_add(n - 1));
                    let hint = suggested_upper_bound(&lower)
                        .or(width)
                        .filter(|&hi| hi >= from && hi < upper);
                    let range = single.is_some()
                        || hint.is_some()
                        || lower.contains("block range")
                        || lower.contains("blocks range")
                        || lower.contains("too many results")
                        || lower.contains("query returned more")
                        || lower.contains("response size");
                    self.record_refusal(if range { "range" } else { "unknown" });
                    if upper <= from {
                        return Err(RpcError::Rpc(message));
                    }
                    // A bare gateway hint can narrow this retry without
                    // establishing a provider-wide block limit.
                    if hint.is_some() && hint == width && lower.contains("range") {
                        cause = Shortening::ExplicitLimit;
                    } else if range && single.is_none() && opaque == 0 {
                        cause = Shortening::Range;
                    }
                    if !range {
                        opaque += 1;
                    }
                    hint
                }
            };
            // Bound even a series of hints that shrink by only one block
            // each time. The caller's tighter budget still wins.
            let next = hint.unwrap_or_else(|| from + (upper - from) / 2);
            if next == from || requests >= 64 || requests == budget {
                if let Some(logs) = single {
                    return Ok((logs, from, requests, Shortening::Unknown));
                }
                if requests >= 64 {
                    cause = Shortening::Unknown;
                }
                upper = if requests >= 64 { from } else { next };
            } else if opaque >= 3 && single.is_none() {
                // Keep the halved bound even when the probe is our last send.
                // A successful last probe still returns its complete block.
                resume = Some(next);
                upper = from;
            } else {
                upper = next;
            }
        }
        // A successful probe is still complete for its one block.
        match single {
            Some(logs) => Ok((logs, from, requests, Shortening::Unknown)),
            // A bounded pass can retain the narrower window across attempts.
            // Without that hint, slow refusals can consume every pass
            // rediscovering the same limit.
            None if upper < to && budget != usize::MAX => Err(RpcError::Budget {
                // An interrupted probe says nothing about the size limit.
                upper: resume.unwrap_or(upper),
                requests,
            }),
            None => Err(RpcError::Transport(
                "eth_getLogs read deadline exceeded".into(),
            )),
        }
    }
}

/// Whether the node that answered is behind the trusted block or on another
/// branch. Asking for less does not help, but another node can answer.
pub(crate) fn lacks_trusted_block<T>(answer: &Result<T, RpcError>) -> bool {
    matches!(
        answer,
        Err(RpcError::BlockUnavailable(_) | RpcError::OtherBranch(_))
    )
}

/// The logs of one answer. A log that its node marks as removed belongs to
/// no block of the chain. Some nodes send a time of zero for an unknown one.
fn read_logs(result: Value) -> Result<Vec<RpcLog>, RpcError> {
    if let Some(logs) = result.as_array()
        && logs.iter().any(|log| log["removed"] == true)
    {
        return Err(RpcError::Malformed("eth_getLogs sent a removed log".into()));
    }
    let mut logs: Vec<RpcLog> = serde_json::from_value(result)
        .map_err(|e| RpcError::Rpc(format!("cannot read logs: {e}")))?;
    for log in &mut logs {
        log.block_timestamp
            .take_if(|time| hex_to_i64(time).is_some_and(|t| t <= 0));
    }
    Ok(logs)
}

/// Numbered reads require the same witness whether sent alone or in a batch.
pub fn numbered_header(block: &Value, number: u64) -> Option<BlockHeader> {
    let quantity = |key: &str| {
        let digits = block[key].as_str()?.strip_prefix("0x")?;
        if digits.starts_with(['+', '-']) {
            return None;
        }
        i64::from_str_radix(digits, 16).ok()
    };
    if u64::try_from(quantity("number")?).ok()? != number {
        return None;
    }
    let hash = block["hash"].as_str()?;
    let digits = hash.strip_prefix("0x")?;
    if digits.len() != 64 || !digits.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(BlockHeader {
        number,
        hash: hash.to_ascii_lowercase(),
        timestamp: quantity("timestamp")?,
    })
}

/// A log read's batch as a test endpoint takes it: the `eth_getLogs` call
/// and the number of the block whose header it asks for first.
#[cfg(any(test, feature = "test-support"))]
pub fn log_batch(body: &Value) -> Option<(Value, u64)> {
    let [end, logs] = body.as_array()?.as_slice() else {
        return None;
    };
    if logs["method"] != "eth_getLogs" || end["method"] != "eth_getBlockByNumber" {
        return None;
    }
    let end = hex_to_i64(end["params"][0].as_str()?)?;
    Some((logs.clone(), u64::try_from(end).ok()?))
}

/// One node's answer to [`log_batch`]: the header it had before it searched
/// the logs (null when it has not reached the block), then their envelope.
#[cfg(any(test, feature = "test-support"))]
pub fn log_batch_answer(end: Option<BlockHeader>, logs: Value) -> Value {
    let end = end.map(|h| json!({ "number": format!("0x{:x}", h.number), "hash": h.hash, "timestamp": format!("0x{:x}", h.timestamp) }));
    json!([{ "jsonrpc": "2.0", "id": 2, "result": end }, logs])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn log_transport_failures_do_not_hold_other_walks() {
        let recorder = dcl_metrics::Registry::new(&[FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let http = crate::http::Outbound::for_tests();
        let holds = Cooldowns::default();
        let url = "https://example.invalid/";
        let rpc = Rpc::at(&http, url).with_cooldowns(&holds);
        use crate::http::jsonrpc::RpcError as HttpError;
        for error in [
            HttpError::Transport("request timed out".into()),
            HttpError::Transport("response body exceeds the byte cap".into()),
            HttpError::Status(504),
            HttpError::Status(524),
        ] {
            rpc.transport_failure("eth_getLogs", &error);
            assert!(holds.until(url).is_none());
        }
        let scrape = handle.render();
        assert!(
            scrape.contains(r#"catalyst_chain_rpc_refusals_total{reason="log_transport"} 4"#),
            "{scrape}"
        );
        assert!(!scrape.lines().any(|line| {
            line.starts_with(r#"catalyst_chain_rpc_refusals_total{reason="unavailable"} "#)
        }));
        for (method, status) in [
            ("eth_getLogs", 503),
            ("eth_blockNumber", 504),
            ("eth_blockNumber", 524),
        ] {
            let holds = Cooldowns::default();
            Rpc::at(&http, url)
                .with_cooldowns(&holds)
                .transport_failure(method, &HttpError::Status(status));
            assert!(holds.until(url).is_some());
        }
    }

    #[test]
    fn a_batched_header_with_a_negative_number_is_dropped() {
        let header = |number: &str| {
            numbered_header(
                &json!({ "number": number, "hash": format!("0x{:064X}",171), "timestamp": "0x10" }),
                5,
            )
        };
        assert_eq!(header("0x-5"), None);
        assert_eq!(
            header("0x5"),
            Some(BlockHeader {
                number: 5,
                hash: format!("0x{:064x}", 171),
                timestamp: 16,
            })
        );
    }

    #[test]
    fn reads_the_upper_bound_the_rpc_suggests() {
        let msg =
            "Log response size exceeded. ... this block range should work: [0x4b7fc2, 0xe95489]";
        assert_eq!(suggested_upper_bound(msg), Some(0xe95489));
        let infura = "query returned more than 10000 results. Try with this block range [0x4B7FC2, 0x4B8000].";
        assert_eq!(suggested_upper_bound(infura), Some(0x4b8000));
    }

    #[test]
    fn a_message_without_a_range_yields_nothing() {
        assert_eq!(suggested_upper_bound("query timeout"), None);
    }

    #[test]
    fn only_whole_block_counts_supply_a_range_limit() {
        assert_eq!(
            suggested_range_limit("range exceeds limit of 2,000 blocks"),
            Some(2000)
        );
        for msg in [
            "response exceeds limit of 1 mb",
            "range 50000 exceeds limit of 1 mb",
            "range 50000 exceeds limit of 1.5 blocks",
            "range exceeds limit of 2,00 blocks",
            "range exceeds limit of 0 blocks",
            "range exceeds limit of 18,446,744,073,709,551,616 blocks",
            "range 100 exceeds limit of 12 requests",
        ] {
            assert_eq!(suggested_range_limit(msg), None, "{msg}");
        }
    }

    #[test]
    fn a_window_limit_and_an_address_limit_are_read_from_the_message() {
        assert_eq!(
            suggested_range_limit("range 50000 exceeds limit of 10000"),
            Some(10_000)
        );
        assert_eq!(suggested_range_limit("query timeout"), None);
        assert!(is_address_limit(
            "exceed max addresses or topics per search position"
        ));
        assert!(!is_address_limit("range 50000 exceeds limit of 10000"));
    }

    #[test]
    fn rpc_quantities_match_lean() {
        let cases = include_str!("quantity_cases.txt");
        assert_eq!(cases.lines().count(), 21);
        for line in cases.lines() {
            let (input, answer) = line.split_once('\t').unwrap();
            let expected = (answer != "reject").then(|| answer.parse::<i64>().unwrap());
            assert_eq!(hex_to_i64(input), expected, "{input:?}");
        }
    }

    #[test]
    fn hex_block_numbers_parse() {
        assert_eq!(hex_to_i64("0x589fce"), Some(5_808_078));
        assert_eq!(hex_to_i64("0x0"), Some(0));
    }
}

#[cfg(test)]
mod header_tests;
#[cfg(test)]
mod log_tests;
