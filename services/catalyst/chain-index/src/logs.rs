//! The source a chain walk reads its logs from. A source answers five
//! reads, and each read reports the requests it took:
//!
//! - the chain id it serves;
//! - the newest block;
//! - the newest finalized block;
//! - the header of a block by height;
//! - a window of logs for a set of filter groups, with the block it proved
//!   complete;
//!
//! plus the block times those logs need.
//!
//! The walk's policy stays with its domain (ADR 2026-11-13): the target
//! block, the confirmation depth, the cursor, the request budget,
//! cancellation, reorg handling and publication. [`RpcSource`] reads over
//! Ethereum JSON-RPC.
//!
//! The requests a read reports are the JSON-RPC requests it sent, not a
//! provider's bill; a window also reports what the walk charges its log
//! budget for it ([`Window::charge`]), which over [`RpcSource`] is its
//! requests. For [`RpcSource`] they are HTTP requests:
//! - a JSON-RPC batch counts one;
//! - a refused request counts one;
//! - every request a window sends counts, as it goes out: those that narrow
//!   its range and an address-count refusal after them included.

mod timestamps;
pub(crate) use timestamps::Outcome as TimestampOutcome;
pub use timestamps::TimestampFlights;

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{Value, json};

use crate::rpc::{
    BlockHeader, Rpc, RpcError, RpcLog, hex_to_i64, is_address_limit, lacks_trusted_block,
};

/// One `eth_getLogs` filter: these addresses (split in chunks) and this
/// `topics` array. The groups of one walk name disjoint addresses.
#[derive(Clone, Debug)]
pub struct LogGroup {
    pub addresses: Vec<String>,
    pub topics: Value,
}

/// What one window read returned.
#[derive(Debug, Default)]
pub struct Window {
    pub logs: Vec<RpcLog>,
    /// Every log of `[from, reached]` of every group is in `logs`.
    pub reached: u64,
    /// The JSON-RPC requests the window sent, counted as the module
    /// documentation says.
    pub requests: usize,
    /// What the walk charges its log budget for the window: `requests` for
    /// an RPC read; for a read from a portal
    /// ([`crate::portal::admit::AdmittedPortal`]), what the window's filters
    /// cost as RPC log requests, never less than the RPC log requests it
    /// sent.
    pub charge: usize,
    /// The portal requests the window sent, discarded attempts included.
    pub portal_sends: usize,
    /// Cause of the tightest RPC prefix across all filters.
    pub shortening: crate::runtime::Shortening,
}

/// A value and the requests reading it took, as the module documentation
/// counts them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Read<T> {
    pub value: T,
    pub requests: usize,
}

impl<T> Read<T> {
    fn one(value: T) -> Self {
        Self { value, requests: 1 }
    }
}

pub fn log_position(log: &RpcLog) -> (i64, i64) {
    (
        hex_to_i64(&log.block_number).unwrap_or(i64::MAX),
        hex_to_i64(&log.log_index).unwrap_or(i64::MAX),
    )
}

/// The requests one window will need at the current chunk size.
pub fn requests_for(groups: &[LogGroup], chunk: usize) -> usize {
    groups
        .iter()
        .map(|g| g.addresses.len().div_ceil(chunk.max(1)))
        .sum()
}

/// What a chain walk reads. See the module documentation.
#[async_trait::async_trait]
pub trait LogSource: Send + Sync {
    /// The chain id the source serves.
    async fn chain_id(&self) -> Result<Read<u64>, RpcError>;
    /// The newest block number.
    async fn head(&self) -> Result<Read<u64>, RpcError>;
    /// The newest finalized block's header.
    async fn finalized(&self) -> Result<Read<BlockHeader>, RpcError>;
    /// The header of block `number`.
    async fn header(&self, number: u64) -> Result<Read<BlockHeader>, RpcError>;
    /// Every log of `[from, reached]` of every group, sorted by position and
    /// without duplicates. The implementation guarantees
    /// `from <= reached <= to` and that every log lies in `[from, reached]`;
    /// the walk commits up to `reached` on that guarantee. An endpoint that
    /// refuses the address count halves `chunk`, which the caller keeps for
    /// the rest of its pass.
    ///
    /// `branch` is a block at or above `to` that the caller read or trusts:
    /// logs from a node without that block are refused ([`Rpc::on_branch`]).
    /// `None` only when the caller has no such block.
    async fn window(
        &self,
        branch: Option<&BlockHeader>,
        from: u64,
        to: u64,
        groups: &[LogGroup],
        chunk: &mut usize,
    ) -> Result<Window, RpcError>;
    /// [`LogSource::window`], adding to `sent` every request it sends as it
    /// goes out, whatever the read's outcome: a read that fails, or is
    /// dropped, has still spent them. `sent` is the caller's own counter for
    /// this read: the window's requests are what it grew by. The default
    /// adds the window's requests once it is read.
    async fn window_counted(
        &self,
        branch: Option<&BlockHeader>,
        from: u64,
        to: u64,
        groups: &[LogGroup],
        chunk: &mut usize,
        sent: &AtomicUsize,
    ) -> Result<Window, RpcError> {
        let w = self.window(branch, from, to, groups, chunk).await?;
        sent.fetch_add(w.requests, Ordering::SeqCst);
        Ok(w)
    }
    /// A historical RPC window with a hard send ceiling. Sources without a
    /// bounded transport can leave the optional replay pending.
    async fn archive_window(
        &self,
        _branch: Option<&BlockHeader>,
        from: u64,
        _to: u64,
        _groups: &[LogGroup],
        _chunk: &mut usize,
        _budget: usize,
    ) -> Result<Window, RpcError> {
        Err(RpcError::Budget {
            upper: from,
            requests: 0,
        })
    }
    /// The block time of every log's block.
    async fn block_times(&self, logs: &[RpcLog]) -> Result<Read<HashMap<i64, i64>>, RpcError>;
    /// A window the walk accepted: its bracket and predecessor check
    /// passed, its commit may still fail. A comparing source hands it off
    /// ([`crate::portal::shadow`]); it never waits, reads nothing and changes
    /// no outcome. The default does nothing.
    fn accepted(&self, _read: &crate::portal::compare::AcceptedView<'_>) {}
    /// A backfill lane window read below the cursor: never compared, only
    /// counted by a comparing source. The default does nothing.
    fn lane_read(&self) {}
}

/// The source over one Ethereum JSON-RPC endpoint: one request per header,
/// head, finalized or chain id read.
#[derive(Clone, Copy)]
pub struct RpcSource<'a> {
    rpc: Rpc<'a>,
    recorder: Option<&'a crate::observation::Recorder<'a>>,
}

impl<'a> RpcSource<'a> {
    pub fn new(rpc: Rpc<'a>) -> Self {
        Self {
            rpc,
            recorder: None,
        }
    }

    pub fn recording(mut self, recorder: &'a crate::observation::Recorder<'a>) -> Self {
        self.recorder = Some(recorder);
        self
    }
}

#[async_trait::async_trait]
impl LogSource for RpcSource<'_> {
    fn accepted(&self, read: &crate::portal::compare::AcceptedView<'_>) {
        crate::observe::accepted(&self.rpc, read);
    }

    async fn chain_id(&self) -> Result<Read<u64>, RpcError> {
        let v = self.rpc.call("eth_chainId", json!([])).await?;
        let chain = v
            .get("result")
            .and_then(Value::as_str)
            .and_then(|s| u64::from_str_radix(s.trim_start_matches("0x"), 16).ok())
            .ok_or_else(|| RpcError::Malformed(format!("eth_chainId returned {v}")))?;
        if let Some(recorder) = self.recorder {
            let _ = recorder.chain.set(chain);
        }
        Ok(Read::one(chain))
    }

    async fn head(&self) -> Result<Read<u64>, RpcError> {
        let at = chrono::Utc::now();
        let head = self.rpc.head_block().await?;
        if let Some(recorder) = self.recorder {
            recorder.observe(self.rpc.url, head, at);
        }
        Ok(Read::one(head))
    }

    async fn finalized(&self) -> Result<Read<BlockHeader>, RpcError> {
        self.rpc.finalized_header().await.map(Read::one)
    }

    async fn header(&self, number: u64) -> Result<Read<BlockHeader>, RpcError> {
        self.rpc.block_header(number).await.map(Read::one)
    }

    async fn window(
        &self,
        branch: Option<&BlockHeader>,
        from: u64,
        to: u64,
        groups: &[LogGroup],
        chunk: &mut usize,
    ) -> Result<Window, RpcError> {
        self.window_counted(branch, from, to, groups, chunk, &AtomicUsize::new(0))
            .await
    }

    async fn window_counted(
        &self,
        branch: Option<&BlockHeader>,
        from: u64,
        to: u64,
        groups: &[LogGroup],
        chunk: &mut usize,
        sent: &AtomicUsize,
    ) -> Result<Window, RpcError> {
        let rpc = self.rpc.on_branch(branch);
        fetch_window(&rpc, from, to, groups, chunk, sent, usize::MAX).await
    }

    async fn archive_window(
        &self,
        branch: Option<&BlockHeader>,
        from: u64,
        to: u64,
        groups: &[LogGroup],
        chunk: &mut usize,
        budget: usize,
    ) -> Result<Window, RpcError> {
        let sent = AtomicUsize::new(0);
        let rpc = self.rpc.on_branch(branch);
        fetch_window(&rpc, from, to, groups, chunk, &sent, budget)
            .await
            .map_err(|error| match error {
                RpcError::Budget { .. } => error,
                source => RpcError::Counted {
                    requests: sent.load(Ordering::SeqCst),
                    source: Box::new(source),
                },
            })
    }

    async fn block_times(&self, logs: &[RpcLog]) -> Result<Read<HashMap<i64, i64>>, RpcError> {
        let sent = AtomicUsize::new(0);
        block_times(&self.rpc.also_counting(&sent), logs)
            .await
            .map(|(value, requests)| Read { value, requests })
            .map_err(|source| RpcError::Counted {
                requests: sent.load(Ordering::SeqCst),
                source: Box::new(source),
            })
    }
}

/// Every log of `[from, reached]` (some `reached <= to` every request
/// accepted) of every group: a request that narrows the range narrows the
/// window for all of them (the logs past it are dropped and re-read next
/// window), and an address-count refusal halves `chunk` and repeats. Its
/// requests are counted by the client it is given ([`Rpc::also_counting`]).
pub(crate) async fn fetch_window(
    rpc: &Rpc<'_>,
    from: u64,
    to: u64,
    groups: &[LogGroup],
    chunk: &mut usize,
    sent: &AtomicUsize,
    budget: usize,
) -> Result<Window, RpcError> {
    let (Ok(from_i), Ok(_)) = (i64::try_from(from), i64::try_from(to)) else {
        return Err(RpcError::Rpc(format!(
            "log window {from}..={to} is past i64"
        )));
    };
    let before = sent.load(Ordering::SeqCst);
    let rpc = rpc.also_counting(sent);
    let mut ordered = true;
    let mut out = Window {
        logs: Vec::new(),
        reached: to,
        ..Window::default()
    };
    for group in groups {
        let mut i = 0usize;
        while i < group.addresses.len() {
            let end = (i + (*chunk).max(1)).min(group.addresses.len());
            let slice = &group.addresses[i..end];
            let address = if slice.len() == 1 {
                json!(slice[0])
            } else {
                json!(slice)
            };
            let spent = sent.load(Ordering::SeqCst) - before;
            if spent >= budget {
                return Err(RpcError::Budget {
                    upper: out.reached,
                    requests: spent,
                });
            }
            // Keep an unbounded window unbounded across groups and chunks.
            // The reader uses this distinction when its deadline expires.
            let remaining = match budget {
                usize::MAX => usize::MAX,
                limit => limit - spent,
            };
            let read = rpc
                .get_logs_with_cause(from, out.reached, &address, &group.topics, remaining)
                .await;
            // The range an earlier chunk narrowed is kept for the next pass.
            if lacks_trusted_block(&read) && out.reached < to && budget != usize::MAX {
                return Err(RpcError::Budget {
                    upper: out.reached,
                    requests: sent.load(Ordering::SeqCst) - before,
                });
            }
            match read {
                Ok((logs, upper, _, cause)) => {
                    // In the window, `upper <= to` fits i64.
                    let in_window = upper >= from && upper <= out.reached;
                    let upper_i = i64::try_from(upper).ok().filter(|_| in_window);
                    let Some(upper_i) = upper_i else {
                        return Err(RpcError::Rpc(
                            "invalid log window bounds or position".into(),
                        ));
                    };
                    if upper < out.reached {
                        out.shortening = cause;
                        out.reached = upper;
                        out.logs.retain(|l| log_position(l).0 <= upper_i);
                    }
                    append_chunk(&mut out.logs, logs, from_i, upper_i, &mut ordered)?;
                    i = end;
                }
                Err(RpcError::Budget { upper, .. }) => {
                    return Err(RpcError::Budget {
                        upper,
                        requests: sent.load(Ordering::SeqCst) - before,
                    });
                }
                Err(RpcError::Rpc(message)) if is_address_limit(&message) && *chunk > 1 => {
                    *chunk = (*chunk / 2).max(1);
                    tracing::info!(
                        chunk = *chunk,
                        "chain logs: the endpoint refused the address count; halving the chunk"
                    );
                }
                Err(e) => return Err(e),
            }
        }
    }
    out.requests = sent.load(Ordering::SeqCst) - before;
    out.charge = out.requests;
    if !ordered {
        normalize_logs(&mut out.logs)?;
    }
    Ok(out)
}

/// Validate every position once, including across address groups. Narrowing
/// has already removed any discarded suffix. Equal positions always go
/// through normalization, even if the duplicate came from another chunk.
fn append_chunk(
    out: &mut Vec<RpcLog>,
    logs: Vec<RpcLog>,
    from: i64,
    upper: i64,
    ordered: &mut bool,
) -> Result<(), RpcError> {
    let mut previous = out.last().map(log_position);
    for log in &logs {
        let Some(block) = hex_to_i64(&log.block_number).filter(|b| (from..=upper).contains(b))
        else {
            return Err(RpcError::Rpc(
                "invalid log window bounds or position".into(),
            ));
        };
        let Some(index) =
            hex_to_i64(&log.log_index).filter(|i| (0..=i64::from(i32::MAX)).contains(i))
        else {
            return Err(RpcError::Rpc(
                "invalid log window bounds or position".into(),
            ));
        };
        let position = (block, index);
        *ordered &= previous.is_none_or(|last| last < position);
        previous = Some(position);
    }
    if out.is_empty() {
        *out = logs;
    } else {
        out.extend(logs);
    }
    Ok(())
}

/// A missing observation contributes no evidence. Retain any supplied value
/// so an intervening omission cannot mask a later contradiction.
fn merge_optional(
    kept: &mut Option<String>,
    incoming: &mut Option<String>,
    agrees: impl FnOnce(&str, &str) -> bool,
) -> bool {
    match (kept.as_deref(), incoming.as_deref()) {
        (Some(a), Some(b)) => agrees(a, b),
        (None, Some(_)) => {
            *kept = incoming.take();
            true
        }
        _ => true,
    }
}

/// Positions are already equal numerically. Only quantities admit padding.
/// Addresses, topics, data and hashes must still agree byte for byte.
fn merge_repeat(kept: &mut RpcLog, incoming: &mut RpcLog) -> bool {
    kept.address.eq_ignore_ascii_case(&incoming.address)
        && kept.data.eq_ignore_ascii_case(&incoming.data)
        && kept.topics.len() == incoming.topics.len()
        && kept
            .topics
            .iter()
            .zip(&incoming.topics)
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
        && merge_optional(
            &mut kept.block_timestamp,
            &mut incoming.block_timestamp,
            |a, b| a == b || matches!((hex_to_i64(a), hex_to_i64(b)), (Some(x), Some(y)) if x == y),
        )
        && merge_optional(
            &mut kept.block_hash,
            &mut incoming.block_hash,
            str::eq_ignore_ascii_case,
        )
        && merge_optional(
            &mut kept.transaction_hash,
            &mut incoming.transaction_hash,
            str::eq_ignore_ascii_case,
        )
}

/// Overlapping requests may return the same log with different optional
/// metadata. Compare each repeat with the accumulated evidence at its position.
fn normalize_logs(logs: &mut Vec<RpcLog>) -> Result<(), RpcError> {
    use crate::normalization::{REJECT, REPEAT, advance};
    logs.sort_by_cached_key(log_position);
    let mut conflict = None;
    logs.dedup_by(|next, previous| {
        let at = log_position(next);
        let same = at == log_position(previous);
        let compatible = same && merge_repeat(previous, next);
        let state = advance(conflict.is_some(), same, compatible);
        if state == REJECT {
            conflict.get_or_insert(at);
        }
        state == REPEAT
    });
    if let Some((block, index)) = conflict {
        return Err(crate::rpc::log_conflict(block, index));
    }
    Ok(())
}

/// The block time of every log: the endpoint's `blockTimestamp` when it sent
/// one, else the headers of the distinct blocks without one, fetched in
/// JSON-RPC batches (`Rpc::block_headers`; the requests are counted).
pub(crate) async fn block_times(
    rpc: &Rpc<'_>,
    logs: &[RpcLog],
) -> Result<(HashMap<i64, i64>, usize), RpcError> {
    let mut times: HashMap<i64, i64> = HashMap::new();
    let mut missing: BTreeSet<i64> = BTreeSet::new();
    for log in logs {
        let block = hex_to_i64(&log.block_number)
            .ok_or_else(|| RpcError::Rpc(format!("invalid log block {}", log.block_number)))?;
        match log.block_timestamp.as_deref().and_then(hex_to_i64) {
            Some(t) => {
                times.insert(block, t);
            }
            None => {
                missing.insert(block);
            }
        }
    }
    let wanted: Vec<u64> = missing
        .into_iter()
        .filter(|b| !times.contains_key(b))
        .map(|b| u64::try_from(b).map_err(|_| RpcError::Rpc(format!("negative log block {b}"))))
        .collect::<Result<_, _>>()?;
    if wanted.is_empty() {
        return Ok((times, 0));
    }
    let pins = timestamps::Pins::collect(logs, &wanted)?;
    let mut requests = 0;
    for batch in wanted.chunks(crate::rpc::HEADER_BATCH) {
        let (headers, sends) = match rpc.timestamp_flights() {
            Some(flights) => {
                flights
                    .read(
                        rpc.url(),
                        batch,
                        &pins,
                        |outcome| rpc.timestamp_outcome(outcome),
                        |missing| async move { rpc.block_headers(&missing).await },
                    )
                    .await?
            }
            None => pins.checked(batch, rpc.block_headers(batch).await?)?,
        };
        requests += sends;
        for (number, header) in headers {
            let number = i64::try_from(number)
                .map_err(|_| RpcError::Rpc(format!("block header {number} is past i64")))?;
            times.insert(number, header.timestamp);
        }
    }
    Ok((times, requests))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn carry_order_across_chunks_and_normalize_repeats_after_narrowing() {
        let mut out = Vec::new();
        let mut ordered = true;
        let at = |n| RpcLog {
            block_number: format!("0x{n:x}"),
            ..observed_log()
        };
        append_chunk(&mut out, vec![at(5), at(6)], 5, 9, &mut ordered).unwrap();
        append_chunk(&mut out, vec![at(9)], 5, 9, &mut ordered).unwrap();
        assert!(ordered);
        out.retain(|log| log_position(log).0 <= 7);
        append_chunk(&mut out, vec![at(6), at(7)], 5, 7, &mut ordered).unwrap();
        assert!(!ordered);
        append_chunk(&mut out, vec![], 5, 7, &mut ordered).unwrap();
        assert!(!ordered);
        normalize_logs(&mut out).unwrap();
        assert_eq!(out, vec![at(5), at(6), at(7)]);
        let conflict = RpcLog {
            data: "0xcc".into(),
            ..at(5)
        };
        ordered = true;
        append_chunk(&mut out, vec![conflict], 5, 7, &mut ordered).unwrap();
        assert!(!ordered);
        assert!(normalize_logs(&mut out).is_err());
        for invalid in [
            at(4),
            at(8),
            RpcLog {
                log_index: "0x80000000".into(),
                ..at(6)
            },
        ] {
            assert!(append_chunk(&mut out, vec![invalid], 5, 7, &mut ordered).is_err());
        }
    }

    #[test]
    fn normalization_matches_a_position_map_for_short_histories() {
        use std::collections::BTreeMap;
        // One repeated position with two conflicting payloads, a later log
        // in the same block and a log in the following block.
        let events =
            [(1, 0, "a"), (1, 0, "b"), (1, 1, "c"), (2, 0, "d")].map(|(block, index, data)| {
                RpcLog {
                    address: String::new(),
                    topics: vec![],
                    data: data.into(),
                    block_number: format!("0x{block:x}"),
                    log_index: format!("0x{index:x}"),
                    block_timestamp: None,
                    block_hash: None,
                    transaction_hash: None,
                }
            });
        for len in 0..=6 {
            for mut code in 0..4usize.pow(len) {
                let mut logs = Vec::new();
                let mut seen = BTreeMap::new();
                let mut conflict = false;
                for _ in 0..len {
                    let event = &events[code % 4];
                    code /= 4;
                    if let Some(old) = seen.insert(log_position(event), event) {
                        conflict |= old != event;
                    }
                    logs.push(event.clone());
                }
                for split in 0..=logs.len() {
                    let mut out = Vec::new();
                    let mut ordered = true;
                    for part in [&logs[..split], &logs[split..]] {
                        append_chunk(&mut out, part.to_vec(), 1, 2, &mut ordered).unwrap();
                    }
                    if ordered {
                        assert!(!conflict);
                    } else {
                        assert_eq!(normalize_logs(&mut out).is_err(), conflict);
                    }
                    if !conflict {
                        assert!(out.iter().eq(seen.values().copied()));
                    }
                }
            }
        }
    }

    pub(super) fn observed_log() -> RpcLog {
        RpcLog {
            address: "0xaa".into(),
            topics: vec!["0xbb".into(), "0xcc".into()],
            data: "0xdd".into(),
            block_number: "0x9".into(),
            log_index: "0x1".into(),
            block_timestamp: Some("0x1a".into()),
            block_hash: Some("0xee".into()),
            transaction_hash: Some("0xff".into()),
        }
    }

    #[test]
    fn normalization_accepts_equivalent_hex_and_keeps_all_observed_metadata() {
        let first = observed_log();
        let mut other = RpcLog {
            address: "0xAA".into(),
            topics: vec!["0xBB".into(), "0xCc".into()],
            data: "0xDD".into(),
            block_number: "0x09".into(),
            log_index: "0x01".into(),
            block_timestamp: Some("0x01A".into()),
            block_hash: Some("0xEE".into()),
            transaction_hash: Some("0xFf".into()),
        };
        let mut next = first.clone();
        next.block_number = "0xa".into();
        let mut logs = vec![next.clone(), first.clone(), other.clone(), next.clone()];
        normalize_logs(&mut logs).unwrap();
        assert_eq!(logs, [first.clone(), next]);

        other.block_timestamp = None;
        other.transaction_hash = None;
        let mut partial = first.clone();
        partial.block_hash = None;
        for mut pair in [vec![other.clone(), partial.clone()], vec![partial, other]] {
            normalize_logs(&mut pair).unwrap();
            assert_eq!(pair.len(), 1);
            assert_eq!(pair[0].block_timestamp, first.block_timestamp);
            assert_eq!(pair[0].transaction_hash, first.transaction_hash);
            assert_eq!(pair[0].block_hash.as_deref(), Some("0xEE"));
        }
    }

    #[test]
    fn normalization_rejects_inconsistent_evidence_even_across_omissions() {
        let recorder = dcl_metrics::Registry::new(&[crate::rpc::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let first = observed_log();
        let mut missing = first.clone();
        missing.block_timestamp = None;
        missing.block_hash = None;
        missing.transaction_hash = None;
        for field in 0..8 {
            let mut other = first.clone();
            match field {
                0 => other.data = "0x00dd".into(),
                1 => other.address.clear(),
                2 => other.topics.swap(0, 1),
                3 => other.block_timestamp = Some("0x1b".into()),
                4 => other.block_hash = Some("0x12".into()),
                5 => other.transaction_hash = Some("0x34".into()),
                6 => other.topics.clear(),
                _ => other.block_timestamp = Some("bad-time".into()),
            }
            let mut logs = vec![first.clone(), missing.clone(), other];
            for _ in 0..2 {
                assert!(matches!(normalize_logs(&mut logs.clone()),
                    Err(RpcError::Rpc(message)) if message.contains("block 9, index 1")));
                logs.reverse();
            }
        }
        // Two contradictions in a single window must add just one refusal.
        let mut second = first.clone();
        second.data.clear();
        let mut third = first.clone();
        third.address.clear();
        assert!(normalize_logs(&mut vec![first, second, third]).is_err());
        let scrape = handle.render();
        assert!(
            scrape.lines().any(
                |line| line == r#"catalyst_chain_rpc_refusals_total{reason="log_conflict"} 17"#
            ),
            "{scrape}"
        );
    }

    #[tokio::test]
    async fn block_times_refuses_a_negative_log_block() {
        let http = crate::http::Outbound::for_tests();
        let rpc = Rpc::at(&http, "http://127.0.0.1:1");
        let log = RpcLog {
            address: String::new(),
            topics: vec![],
            data: String::new(),
            block_number: "0x-5".into(),
            log_index: "0x0".into(),
            block_timestamp: None,
            block_hash: None,
            transaction_hash: None,
        };
        let err = block_times(&rpc, &[log]).await.unwrap_err();
        assert!(err.to_string().contains("invalid log block 0x-5"), "{err}");
    }

    #[test]
    fn a_window_needs_one_request_per_address_chunk_per_group() {
        let g = |n: usize| LogGroup {
            addresses: (0..n).map(|i| format!("0x{i:040x}")).collect(),
            topics: json!([]),
        };
        assert_eq!(requests_for(&[g(2_500), g(2)], 1_000), 4);
        assert_eq!(requests_for(&[g(0)], 1_000), 0);
    }
}
