//! Outbound JSON-RPC attempts, counted after the endpoint guard admits the send.
use std::future::Future;

use dcl_metrics::{CounterFamily, Descriptor, GaugeFamily};
use serde_json::Value;

const POSTS: CounterFamily<4> = CounterFamily::new(
    "dcl_rpc_posts_total",
    "Outbound JSON-RPC POST attempts, including failed sends.",
    None,
    &["component", "network", "purpose", "attempt"],
);
const CALLS: CounterFamily<5> = CounterFamily::new(
    "dcl_rpc_calls_total",
    "JSON-RPC members in outbound POST attempts.",
    None,
    &["component", "network", "purpose", "attempt", "method"],
);
const BLOCKS: CounterFamily<2> = CounterFamily::new(
    "dcl_index_blocks_processed_total",
    "Block heights advanced by committed projection windows, including replay.",
    None,
    &["component", "network"],
);
const BACKLOG: GaugeFamily<2> = GaugeFamily::new(
    "dcl_index_backlog_blocks",
    "Blocks from a projection's cursor to its eligible target at the start of a walk.",
    None,
    &["component", "network"],
);
pub const FAMILIES: &[Descriptor] = &[
    POSTS.descriptor,
    CALLS.descriptor,
    BLOCKS.descriptor,
    BACKLOG.descriptor,
];

pub fn network(id: i64) -> &'static str {
    match id {
        1 => "mainnet",
        137 => "polygon",
        11155111 => "sepolia",
        80002 => "amoy",
        _ => "other",
    }
}

/// Labels supplied by the operation, never from endpoint URLs or client input.
#[derive(Clone, Copy, Debug)]
pub struct Context {
    component: &'static str,
    network: &'static str,
    purpose: &'static str,
}

tokio::task_local! {
    static CONTEXT: Context;
    static PURPOSE: &'static str;
    static REPEATED: bool;
}

impl Context {
    pub fn new(component: &'static str, network: &'static str, purpose: &'static str) -> Self {
        Self {
            component,
            network,
            purpose,
        }
    }
    pub fn index(indexer: &'static str, chain_id: i64) -> Self {
        Self::new(indexer, network(chain_id), "index_walk")
    }
    pub async fn scope<T>(self, work: impl Future<Output = T>) -> T {
        CONTEXT.scope(self, work).await
    }
}

pub async fn purpose<T>(purpose: &'static str, work: impl Future<Output = T>) -> T {
    PURPOSE.scope(purpose, work).await
}

/// Marks a fallback or reissued read at the code which knows it is repeating work.
pub async fn repeat<T>(repeated: bool, work: impl Future<Output = T>) -> T {
    if repeated {
        REPEATED.scope(true, work).await
    } else {
        work.await
    }
}

// Network-wide series stay bounded even if an arbitrary RPC method is supplied.
const METHODS: [&str; 4] = ["eth_getBlockByNumber", "eth_getLogs", "eth_call", "other"];

pub(super) fn record(context: Option<Context>, body: &Value, hop: usize) {
    let cx = context
        .or_else(|| CONTEXT.try_with(|c| *c).ok())
        .unwrap_or(Context::new("unattributed", "unknown", "other"));
    let purpose = PURPOSE.try_with(|p| *p).unwrap_or(cx.purpose);
    let attempt = if hop > 0 {
        "redirect"
    } else if REPEATED.try_with(|v| *v).unwrap_or(false) {
        "repeat"
    } else {
        "initial"
    };
    POSTS
        .handle([cx.component, cx.network, purpose, attempt])
        .increment(1);
    let members = body
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(body));
    let mut counts = [0u64; METHODS.len()];
    for member in members {
        let method = member.get("method").and_then(Value::as_str);
        let i = METHODS
            .iter()
            .position(|&m| Some(m) == method)
            .unwrap_or(METHODS.len() - 1);
        counts[i] += 1;
    }
    for (method, n) in METHODS.into_iter().zip(counts) {
        if n > 0 {
            CALLS
                .handle([cx.component, cx.network, purpose, attempt, method])
                .increment(n);
        }
    }
}

fn distance(end: u64, cursor: i64) -> u64 {
    // A fresh cursor may stand at -1, before the genesis block.
    if cursor < 0 {
        end.saturating_add(1)
    } else {
        end.saturating_sub(cursor.unsigned_abs())
    }
}

pub fn committed(component: &'static str, chain_id: i64, end: u64, cursor: i64) {
    BLOCKS
        .handle([component, network(chain_id)])
        .increment(distance(end, cursor));
}

pub fn backlog(component: &'static str, chain_id: i64, end: u64, cursor: i64) {
    BACKLOG
        .handle([component, network(chain_id)])
        .set(dcl_metrics::metric_value(distance(end, cursor)));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        HttpClientCfg, Outbound,
        jsonrpc::{Rpc, request},
    };
    use serde_json::json;

    #[test]
    fn cursor_distance_includes_genesis_but_never_wraps() {
        assert_eq!(distance(0, -1), 1);
        assert_eq!(distance(124, 100), 24);
        assert_eq!(distance(124, 125), 0);
    }

    #[tokio::test]
    async fn counts_sent_members_and_repeats_once_per_post() {
        let recorder = dcl_metrics::Registry::new(&[FAMILIES])
            .unwrap()
            .build_recorder(dcl_metrics::PrometheusBuilder::new())
            .unwrap();
        let _local = dcl_metrics::set_default_local_recorder(&recorder);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let app =
            axum::Router::new().route("/", axum::routing::post(|| async { axum::Json(json!([])) }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let guarded = Outbound::new(HttpClientCfg::default()).unwrap();
        assert!(
            Rpc::new(&guarded, &url)
                .call("eth_call", json!([]))
                .await
                .is_err()
        );
        let http = Outbound::for_tests();
        let rpc = Rpc::new(&http, &url);
        Context::index("shared_walk", 137)
            .scope(async {
                let batch = ["eth_call", "eth_getLogs", "eth_call", "unknownMethod"]
                    .map(|m| request(1, m, json!([])));
                rpc.batch(&batch).await.unwrap();
                repeat(
                    true,
                    purpose(
                        "event_timestamp",
                        rpc.call("eth_getBlockByNumber", json!(["0x1", false])),
                    ),
                )
                .await
                .unwrap();
            })
            .await;
        server.abort();
        let output = recorder.handle().render();
        let value = |name: &str, labels: &[&str]| -> u64 {
            output
                .lines()
                .filter(|l| l.starts_with(name) && labels.iter().all(|v| l.contains(v)))
                .map(|l| l.rsplit_once(' ').unwrap().1.parse::<u64>().unwrap())
                .sum()
        };
        assert_eq!(value("dcl_rpc_posts_total", &[]), 2);
        assert_eq!(
            value(
                "dcl_rpc_calls_total",
                &["component=\"shared_walk\"", "network=\"polygon\""]
            ),
            5
        );
        assert_eq!(
            value(
                "dcl_rpc_calls_total",
                &["method=\"eth_call\"", "attempt=\"initial\""]
            ),
            2
        );
        assert_eq!(value("dcl_rpc_calls_total", &["method=\"other\""]), 1);
        assert_eq!(
            value(
                "dcl_rpc_posts_total",
                &["attempt=\"repeat\"", "purpose=\"event_timestamp\""]
            ),
            1
        );
        assert!(!output.contains("unknownMethod"));
    }
}
