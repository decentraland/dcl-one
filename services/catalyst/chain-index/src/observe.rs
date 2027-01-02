//! Opt-in metadata for comparing log requests across processes. The reader
//! fingerprints bounded inputs inline without retaining RPC payloads.
//! A dedicated thread formats and logs queued metadata.

use std::fmt::Write as _;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::portal::compare::AcceptedView;
use crate::rpc::Rpc;

pub(crate) const DROPS: dcl_metrics::CounterFamily<1> = dcl_metrics::CounterFamily::new(
    "catalyst_index_rpc_observation_drops_total",
    "Opt-in RPC observations omitted at the producer.",
    Some(dcl_metrics::Unit::Count),
    &["reason"],
);

type Key = [u8; 32];
type Labels = [&'static str; 3];
static NEXT_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static SINK: OnceLock<mpsc::Sender<(u64, Event)>> = OnceLock::new();

/// Install once at index startup. Use opaque labels, a common scope for
/// comparable sources, and a distinct replica name per concurrent process.
pub fn observe_log_reads(scope: &str, replica: &str) -> anyhow::Result<()> {
    if scope.is_empty() && replica.is_empty() {
        return Ok(());
    }
    for label in [scope, replica] {
        anyhow::ensure!(
            (1..=64).contains(&label.len())
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "RPC observation requires scope and replica labels of 1–64 ASCII letters, digits, underscores or hyphens"
        );
    }
    if !tracing::enabled!(tracing::Level::INFO) {
        tracing::warn!(
            "RPC observation enabled but info logs for catalyst_chain_index::observe are disabled, skipping installation"
        );
        return Ok(());
    }
    let (scope, replica) = (scope.to_owned(), replica.to_owned());
    let (tx, mut rx) = mpsc::channel::<(u64, Event)>(1024);
    std::thread::Builder::new()
        .name("index-observations".into())
        .spawn(move || {
            let boot = now_ms();
            while let Some((sequence, event)) = rx.blocking_recv() {
                if !tracing::enabled!(tracing::Level::INFO) {
                    DROPS.handle(["filtered"]).increment(1);
                    continue;
                }
                tracing::info!(
                    "index_rpc_observation {}",
                    event.record(&scope, &replica, boot, sequence)
                );
            }
        })?;
    SINK.set(tx)
        .map_err(|_| anyhow::anyhow!("RPC observations already installed"))
}

#[cfg(test)]
tokio::task_local! {
    static TEST_SINK: mpsc::Sender<(u64, Event)>;
}

#[cfg(test)]
pub(crate) async fn capture(work: impl Future<Output = ()>) -> Vec<Value> {
    let (tx, mut rx) = mpsc::channel(8);
    TEST_SINK.scope(tx, work).await;
    std::iter::from_fn(|| rx.try_recv().ok())
        .map(|(seq, event)| event.record("test", "a", 0, seq))
        .collect()
}

fn enqueue(tx: &mpsc::Sender<(u64, Event)>, seq: &AtomicU64, event: Event) {
    // Reserve a number before enqueue so dropped events leave a gap.
    if tx
        .try_send((seq.fetch_add(1, Ordering::Relaxed), event))
        .is_err()
    {
        DROPS.handle(["queue"]).increment(1);
    }
}

fn send(event: Event) {
    #[cfg(test)]
    if let Ok(tx) = TEST_SINK.try_with(Clone::clone) {
        return enqueue(&tx, &NEXT_SEQUENCE, event);
    }
    if let Some(tx) = SINK.get() {
        enqueue(tx, &NEXT_SEQUENCE, event);
    }
}

fn hex(key: &Key) -> String {
    let mut s = String::with_capacity(64);
    for b in key {
        let _ = write!(s, "{b:02x}");
    }
    s
}

struct Event {
    labels: Labels,
    filter: Key,
    first: u64,
    last: u64,
    at_ms: u64,
    detail: Detail,
}

enum Detail {
    Attempt {
        ordinal: usize,
        elapsed_ms: u64,
        logs: Option<usize>,
    },
    Accepted {
        chain_id: u64,
        branch: Key,
        logs: usize,
    },
}

impl Event {
    fn record(self, scope: &str, replica: &str, boot: u64, sequence: u64) -> Value {
        let [indexer, network, phase] = self.labels;
        let mut record = json!({
            "scope":scope, "replica":replica, "boot":boot, "seq":sequence, "at_ms":self.at_ms,
            "indexer":indexer, "network":network,"phase":phase,
            "filter":hex(&self.filter), "first":self.first,"last":self.last
        });
        match self.detail {
            Detail::Attempt {
                ordinal,
                elapsed_ms,
                logs,
            } => {
                record["kind"] = json!("attempt");
                record["ordinal"] = json!(ordinal);
                record["elapsed_ms"] = json!(elapsed_ms);
                record["logs"] = json!(logs);
            }
            Detail::Accepted {
                chain_id,
                branch,
                logs,
            } => {
                record["kind"] = json!("accepted");
                record["chain_id"] = json!(chain_id);
                record["branch"] = json!(hex(&branch));
                record["logs"] = json!(logs);
            }
        }
        record
    }
}

fn now_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or_default()
}

#[derive(Debug, PartialEq, Eq)]
enum Omission {
    Unsupported,
    Oversized,
}

impl Omission {
    fn count(self) {
        let reason = match self {
            Self::Unsupported => "unsupported",
            Self::Oversized => "oversized",
        };
        DROPS.handle([reason]).increment(1);
    }
}

// Bound hashing and sorting work independently of response size. Length
// prefixes keep adjacent topic positions distinct. Alternatives commute.
fn alternatives<'a>(
    hash: &mut Sha256,
    remaining: &mut usize,
    values: impl Iterator<Item = Option<&'a str>>,
) -> Result<(), Omission> {
    let mut keys = Vec::new();
    for value in values {
        let value = value.ok_or(Omission::Unsupported)?;
        *remaining = remaining.checked_sub(1).ok_or(Omission::Oversized)?;
        if value.len() > 66 {
            return Err(Omission::Oversized);
        }
        keys.push(value.to_ascii_lowercase());
    }
    keys.sort_unstable();
    keys.dedup();
    hash.update(
        u32::try_from(keys.len())
            .map_err(|_| Omission::Oversized)?
            .to_be_bytes(),
    );
    for key in keys {
        hash.update([u8::try_from(key.len()).map_err(|_| Omission::Oversized)?]);
        hash.update(key);
    }
    Ok(())
}

fn fingerprint<'a>(
    remaining: &mut usize,
    addresses: impl Iterator<Item = Option<&'a str>>,
    topics: &Value,
) -> Result<Key, Omission> {
    let mut hash = Sha256::new();
    alternatives(&mut hash, remaining, addresses)?;
    let positions = match topics {
        Value::Null => &[][..],
        Value::Array(items) => items.as_slice(),
        _ => return Err(Omission::Unsupported),
    };
    if positions.len() > 4 {
        return Err(Omission::Oversized);
    }
    for t in positions {
        match t {
            // Even trailing wildcards require a topic at this position.
            // Keep arity consistent with portal::Filter::matches.
            Value::Null => hash.update([0]),
            Value::Array(items) if items.is_empty() => hash.update([0]),
            Value::Array(items) => {
                hash.update([1]);
                alternatives(&mut hash, remaining, items.iter().map(Value::as_str))?;
            }
            _ => {
                hash.update([1]);
                alternatives(&mut hash, remaining, std::iter::once(t.as_str()))?;
            }
        }
    }
    Ok(hash.finalize().into())
}

/// The addresses and topics of one request. A packed one has a full chunk of
/// addresses, 1,000 by default, with the topics of every index it reads for.
const REQUEST_STRINGS: usize = 2048;

fn request_key(address: &Value, topics: &Value) -> Result<Key, Omission> {
    let mut remaining = REQUEST_STRINGS;
    match address {
        Value::Null => fingerprint(&mut remaining, std::iter::empty(), topics),
        Value::Array(items) => fingerprint(&mut remaining, items.iter().map(Value::as_str), topics),
        _ => fingerprint(&mut remaining, std::iter::once(address.as_str()), topics),
    }
}

pub(crate) struct Read {
    labels: Labels,
    filter: Key,
}

pub(crate) fn begin(rpc: &Rpc<'_>, address: &Value, topics: &Value) -> Option<Read> {
    #[cfg(test)]
    let enabled = TEST_SINK.try_with(|_| ()).is_ok() || SINK.get().is_some();
    #[cfg(not(test))]
    let enabled = SINK.get().is_some();
    if !enabled {
        return None;
    }
    let labels = rpc.observation_labels()?;
    let filter = request_key(address, topics).map_err(Omission::count).ok()?;
    Some(Read { labels, filter })
}

pub(crate) struct Attempt<'a> {
    read: &'a Read,
    first: u64,
    last: u64,
    ordinal: usize,
    started: Instant,
    at_ms: u64,
    logs: Option<usize>,
}

impl Read {
    pub(crate) fn attempt(&self, first: u64, last: u64, ordinal: usize) -> Attempt<'_> {
        Attempt {
            read: self,
            first,
            last,
            ordinal,
            started: Instant::now(),
            at_ms: now_ms(),
            logs: None,
        }
    }
}

impl Attempt<'_> {
    pub(crate) fn success(&mut self, count: usize) {
        self.logs = Some(count);
    }

    fn event(&self) -> Event {
        Event {
            labels: self.read.labels,
            filter: self.read.filter,
            first: self.first,
            last: self.last,
            at_ms: self.at_ms,
            detail: Detail::Attempt {
                ordinal: self.ordinal,
                logs: self.logs,
                elapsed_ms: u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            },
        }
    }
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        send(self.event());
    }
}

fn window_key(read: &AcceptedView<'_>) -> Result<Key, Omission> {
    if read.reached_hash.len() != 66 {
        return Err(Omission::Unsupported);
    }
    if read.groups.len() > 128 {
        return Err(Omission::Oversized);
    }
    // An accepted window can span many individually chunked requests.
    let mut remaining = 16_384;
    let mut groups = Vec::with_capacity(read.groups.len());
    for g in read.groups {
        groups.push(fingerprint(
            &mut remaining,
            g.addresses.iter().map(|a| Some(a.as_str())),
            &g.topics,
        )?);
    }
    groups.sort_unstable();
    let mut hash = Sha256::new();
    for group in groups {
        hash.update(group);
    }
    Ok(hash.finalize().into())
}

pub(crate) fn accepted(rpc: &Rpc<'_>, read: &AcceptedView<'_>) {
    if SINK.get().is_none() {
        return;
    }
    let Some(labels) = rpc.observation_labels() else {
        return;
    };
    if read.groups.is_empty() {
        return;
    }
    let Some(filter) = window_key(read).map_err(Omission::count).ok() else {
        return;
    };
    send(Event {
        labels,
        filter,
        first: read.from,
        last: read.reached,
        at_ms: now_ms(),
        detail: Detail::Accepted {
            chain_id: read.chain_id,
            branch: Sha256::digest(read.reached_hash.to_ascii_lowercase()).into(),
            logs: read.logs.len(),
        },
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logs::LogGroup;

    #[test]
    fn settings_default_to_off_and_reject_unpaired_or_sensitive_labels() {
        observe_log_reads("", "").unwrap();
        for (scope, replica) in [
            ("", "a"),
            ("scope", ""),
            ("https://rpc.example", "id"),
            ("a", "x y"),
        ] {
            assert!(observe_log_reads(scope, replica).is_err());
        }
        assert!(SINK.get().is_none());
    }

    #[test]
    fn keys_ignore_case_and_set_order_but_keep_topic_positions() {
        let key = request_key(&json!(["0xBB", "0xAA"]), &json!([["AB", "CD"], null]));
        assert!(key.is_ok());
        assert_eq!(
            key,
            request_key(
                &json!(["0xaa", "0xbb", "0xBB"]),
                &json!([["cd", "ab"], null])
            )
        );
        assert_ne!(
            key,
            request_key(&json!(["0xaa", "0xbb"]), &json!([null, ["cd", "ab"]]))
        );
        assert_ne!(
            key,
            request_key(&json!("0xaa"), &json!([["cd", "ab"], null]))
        );
        assert_eq!(
            request_key(&json!(vec!["a"; REQUEST_STRINGS + 1]), &json!([])),
            Err(Omission::Oversized)
        );
        assert_eq!(
            request_key(&json!([1]), &json!([])),
            Err(Omission::Unsupported)
        );
        assert_eq!(
            request_key(&Value::Null, &json!(true)),
            Err(Omission::Unsupported)
        );
    }

    /// A packed request can carry a full chunk of addresses with the topics of
    /// every index of its network.
    #[test]
    fn a_full_packed_request_has_a_key() {
        let addresses: Vec<String> = (0..1000).map(|i| format!("0x{i:040x}")).collect();
        let topics: Vec<String> = (0..44).map(|i| format!("0x{i:064x}")).collect();
        assert!(request_key(&json!(addresses), &json!([topics])).is_ok());
    }

    #[test]
    fn equivalent_wildcards_keep_the_minimum_topic_count() {
        let key = |topics| request_key(&Value::Null, &topics).unwrap();
        assert_eq!(key(json!(null)), key(json!([])));
        assert_eq!(key(json!([[]])), key(json!([null])));
        assert_ne!(key(json!([])), key(json!([null])));
        assert_ne!(key(json!(["T"])), key(json!(["T", null])));
    }

    #[test]
    fn a_full_queue_leaves_a_gap_on_the_next_successful_send() {
        let (tx, mut rx) = mpsc::channel(1);
        let sequence = AtomicU64::new(0);
        let read = Read {
            labels: ["shared", "matic", "group"],
            filter: [0; 32],
        };
        let attempt = read.attempt(1, 2, 1);
        enqueue(&tx, &sequence, attempt.event());
        enqueue(&tx, &sequence, attempt.event());
        assert_eq!(rx.try_recv().unwrap().0, 0);
        enqueue(&tx, &sequence, attempt.event());
        assert_eq!(rx.try_recv().unwrap().0, 2);
    }

    #[test]
    fn attempts_keep_retries_and_empty_success_distinct_from_failed_reads() {
        let read = Read {
            labels: ["shared", "matic", "group"],
            filter: request_key(&json!("0xdeadbeef"), &json!([])).unwrap(),
        };
        let failed = read.attempt(10, 50, 1).event().record("test", "a", 123, 0);
        assert_eq!(failed["logs"], Value::Null);
        assert!(!failed.to_string().contains("0xdeadbeef"));
        let mut retry = read.attempt(10, 20, 2);
        retry.success(0);
        let ok = retry.event().record("test", "a", 123, 1);
        assert_eq!(failed["boot"], 123);
        assert_eq!(ok["boot"], failed["boot"]);
        assert_eq!(ok["ordinal"], 2);
        assert_eq!(ok["last"], 20);
        assert_eq!(ok["logs"], 0);
        assert_eq!(ok["filter"], failed["filter"]);
    }

    #[test]
    fn accepted_windows_preserve_the_group_filters_across_reordering() {
        let mut groups = [
            LogGroup {
                addresses: vec!["a".into()],
                topics: json!(["x"]),
            },
            LogGroup {
                addresses: vec!["b".into()],
                topics: json!(["y"]),
            },
        ];
        let key = |groups: &[LogGroup]| {
            window_key(&AcceptedView {
                chain_id: 137,
                from: 10,
                reached: 20,
                reached_hash: &format!("0x{:064x}", 20),
                groups,
                logs: &[],
                times: &Default::default(),
            })
            .unwrap()
        };
        let first = key(&groups);
        groups.swap(0, 1);
        assert_eq!(first, key(&groups));
        groups[0].topics = json!(["x"]);
        assert_ne!(first, key(&groups));
        groups[0].addresses = (0..2048).map(|n| format!("0x{n:040x}")).collect();
        assert_ne!(first, key(&groups));
    }
}
