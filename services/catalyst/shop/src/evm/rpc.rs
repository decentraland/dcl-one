//! JSON-RPC calls over the shared client (`crate::http::jsonrpc`), with the
//! relay's two kinds of failure and one answer per read of a request. The
//! endpoint is an operator-configured URL that may carry a gateway key in its
//! path, so it is never echoed in an error or a log line, and every request
//! passes the SSRF guard and the body cap.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;
use tokio::time::{Instant, timeout_at};

use crate::http::Outbound;
use crate::http::jsonrpc::{Rpc as Node, RpcError as NodeError};

/// Receipts of a busy block carry hundreds of logs; four MiB covers them.
const RPC_BODY_CAP: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RpcError {
    /// The node could not answer (guard refusal, transport, HTTP status,
    /// malformed body): a property of the endpoint, never of a contract.
    Transport(String),
    /// The node answered with a JSON-RPC error object.
    Response { code: i64, message: String },
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RpcError::Transport(m) => write!(f, "rpc unavailable: {m}"),
            RpcError::Response { code, message } => write!(f, "rpc error {code}: {message}"),
        }
    }
}

impl RpcError {
    /// Whether the error is the target reverting rather than the node
    /// failing: EIP-1474 code 3, or a node-specific error naming the revert.
    pub fn is_execution_revert(&self) -> bool {
        match self {
            RpcError::Response { code: 3, .. } => true,
            RpcError::Response { message, .. } => {
                let m = message.to_ascii_lowercase();
                m.contains("execution reverted") || m.contains("revert")
            }
            RpcError::Transport(_) => false,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            RpcError::Transport(m) | RpcError::Response { message: m, .. } => m,
        }
    }
}

#[derive(Debug, Deserialize)]
struct JsonRpcResponse {
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<JsonRpcErrorBody>,
}

#[derive(Debug, Deserialize)]
struct JsonRpcErrorBody {
    #[serde(default)]
    code: i64,
    #[serde(default)]
    message: String,
}

type Answer = Result<Option<Value>, RpcError>;

/// A read that failed within this time may be sent again, and then has as
/// long: a node that fails slowly holds a request no longer for it.
const SENT_AGAIN: Duration = Duration::from_secs(1);

/// A read's answer and the time it took, once it has one.
type Read = Arc<tokio::sync::Mutex<Option<(Answer, Duration)>>>;

/// The reads of one request: each distinct one is sent once and its answer
/// shared, and none is sent or awaited past the deadline. One that soon failed
/// to get an answer from the node ([`SENT_AGAIN`]) is sent again for the next
/// caller, one at a time and until one fails again: a node that is down gets
/// one read more in all.
pub struct Reads {
    deadline: Instant,
    /// Whether a failed read may be sent again: taken by the one that is, and
    /// given back when the node answers it.
    again: AtomicBool,
    answers: parking_lot::Mutex<HashMap<String, Read>>,
}

impl Reads {
    pub fn until(deadline: Instant) -> Self {
        Self {
            deadline,
            again: AtomicBool::new(true),
            answers: Default::default(),
        }
    }
}

#[derive(Clone)]
pub struct Rpc {
    http: Outbound,
    url: String,
    timeout: Duration,
    reads: Option<Arc<Reads>>,
}

impl std::fmt::Debug for Rpc {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Rpc")
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

impl Rpc {
    pub fn new(http: Outbound, url: &str, timeout: Duration) -> Self {
        Self {
            http,
            url: url.trim().to_string(),
            timeout,
            reads: None,
        }
    }

    /// This client for the reads of one request: never for a call that
    /// changes state, which a repeat must send again.
    pub fn within(mut self, reads: Arc<Reads>) -> Self {
        self.reads = Some(reads);
        self
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        Ok(self
            .call_result(method, params)
            .await?
            .unwrap_or(Value::Null))
    }

    /// [`Self::call`] that tells an explicit `"result": null` (`Some(Null)`)
    /// from a reply carrying neither `result` nor `error` (`None`), for
    /// callers that read a `null` as evidence.
    pub async fn call_result(&self, method: &str, params: Value) -> Answer {
        let Some(reads) = &self.reads else {
            return self.send(method, params).await;
        };
        let read = reads
            .answers
            .lock()
            .entry(format!("{} {method} {params}", self.url))
            .or_default()
            .clone();
        // Held while the read is out: the callers that wait share its answer.
        let mut kept = read.lock().await;
        let now = Instant::now();
        let mut until = reads.deadline;
        let again = match &*kept {
            None => false,
            Some((Err(RpcError::Transport(_)), took))
                if *took < SENT_AGAIN
                    && now < until
                    && reads.again.swap(false, Ordering::Relaxed) =>
            {
                until = until.min(now + SENT_AGAIN);
                true
            }
            Some((known, _)) => return known.clone(),
        };
        let late = || {
            Err(RpcError::Transport(format!(
                "{method}: no answer in the time the request has for it"
            )))
        };
        let sent = if now >= until {
            late()
        } else {
            timeout_at(until, self.send(method, params))
                .await
                .unwrap_or_else(|_| late())
        };
        if again && !matches!(sent, Err(RpcError::Transport(_))) {
            reads.again.store(true, Ordering::Relaxed);
        }
        kept.insert((sent, now.elapsed())).0.clone()
    }

    async fn send(&self, method: &str, params: Value) -> Answer {
        let reply = Node::new(&self.http, &self.url)
            .with_timeout(self.timeout)
            .with_body_cap(RPC_BODY_CAP)
            .envelope_strict_status(method, params)
            .await
            .map_err(|e| match e {
                NodeError::Transport(m) => RpcError::Transport(format!("{method}: {m}")),
                e => RpcError::Transport(format!("{method}: {e}")),
            })?;
        let has_result = reply.get("result").is_some();
        // Typed: an answer that is no JSON-RPC reply is the node's failure, not the target's.
        let parsed: JsonRpcResponse = serde_json::from_value(reply)
            .map_err(|e| RpcError::Transport(format!("{method}: malformed rpc body: {e}")))?;
        if let Some(err) = parsed.error {
            return Err(RpcError::Response {
                code: err.code,
                message: err.message,
            });
        }
        Ok(has_result.then(|| parsed.result.unwrap_or(Value::Null)))
    }

    /// A call whose result is a `0x` hex string (quantities and data).
    pub async fn call_hex(&self, method: &str, params: Value) -> Result<String, RpcError> {
        match self.call(method, params).await? {
            Value::String(s) => Ok(s),
            Value::Null => Err(RpcError::Transport(format!("{method} returned no result"))),
            other => Err(RpcError::Transport(format!(
                "{method} returned a non-string result: {other}"
            ))),
        }
    }
}

pub fn decode_hex(hex_str: &str) -> Option<Vec<u8>> {
    let stripped = hex_str.strip_prefix("0x").unwrap_or(hex_str);
    if stripped.is_empty() {
        return Some(Vec::new());
    }
    hex::decode(stripped).ok()
}

pub fn parse_quantity_u128(hex_str: &str) -> Result<u128, RpcError> {
    let h = hex_str.trim().trim_start_matches("0x");
    if h.is_empty() {
        return Ok(0);
    }
    u128::from_str_radix(h, 16)
        .map_err(|e| RpcError::Transport(format!("bad quantity {hex_str}: {e}")))
}

pub fn parse_quantity_u64(hex_str: &str) -> Result<u64, RpcError> {
    let v = parse_quantity_u128(hex_str)?;
    u64::try_from(v)
        .map_err(|_| RpcError::Transport(format!("quantity {hex_str} does not fit u64")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn revert_is_distinguished_from_transport() {
        assert!(
            RpcError::Response {
                code: 3,
                message: "execution reverted".into()
            }
            .is_execution_revert()
        );
        assert!(
            RpcError::Response {
                code: -32000,
                message: "execution reverted: bad".into()
            }
            .is_execution_revert()
        );
        assert!(
            !RpcError::Response {
                code: -32000,
                message: "header not found".into()
            }
            .is_execution_revert()
        );
        assert!(
            !RpcError::Response {
                code: 429,
                message: "rate limited".into()
            }
            .is_execution_revert()
        );
        assert!(
            !RpcError::Transport("execution reverted".into()).is_execution_revert(),
            "a transport failure is never a revert"
        );
    }

    #[test]
    fn empty_code_decodes_to_no_bytes() {
        assert_eq!(decode_hex("0x"), Some(Vec::new()));
        assert_eq!(decode_hex(""), Some(Vec::new()));
        assert_eq!(decode_hex("0x0102"), Some(vec![0x01, 0x02]));
        assert_eq!(decode_hex("0xzz"), None);
    }

    #[test]
    fn quantities_parse_with_and_without_padding() {
        assert_eq!(parse_quantity_u128("0x89").unwrap(), 137);
        assert_eq!(parse_quantity_u64("0x0").unwrap(), 0);
        assert_eq!(parse_quantity_u64("0x").unwrap(), 0);
        assert!(parse_quantity_u64("0xzz").is_err());
        assert!(parse_quantity_u64(&format!("0x{}", "f".repeat(20))).is_err());
    }

    #[tokio::test]
    async fn the_guard_refuses_a_private_endpoint_before_any_byte_leaves() {
        let rpc = Rpc::new(
            Outbound::new(crate::http::HttpClientCfg::default()).unwrap(),
            "http://127.0.0.1:9/",
            Duration::from_secs(1),
        );
        let err = rpc.call("eth_chainId", json!([])).await.unwrap_err();
        assert!(
            matches!(err, RpcError::Transport(ref m) if m.contains("refused")),
            "{err}"
        );
    }

    #[test]
    fn debug_never_prints_the_endpoint() {
        let rpc = Rpc::new(
            Outbound::for_tests(),
            "https://rpc.example/v3/SECRET",
            Duration::from_secs(1),
        );
        assert!(!format!("{rpc:?}").contains("SECRET"));
    }

    /// Only a JSON-RPC error of a 2xx reply is the target's answer; anything
    /// else that is no reply is the node's failure.
    #[tokio::test]
    async fn an_odd_answer_is_the_nodes_failure() {
        let answers = [
            (200, r#"{"result":"0x1","error":null}"#),
            (200, r#"{"result":null}"#),
            (200, r#"{"jsonrpc":"2.0"}"#),
            (200, r#"{"error":{"code":3,"message":"no"}}"#),
            (200, r#"{"error":"busy"}"#),
            (200, r#""busy""#),
            (200, "<html>"),
            (500, r#"{"error":{"code":3,"message":"no"}}"#),
        ];
        let app = axum::Router::new().route(
            "/{n}",
            axum::routing::post(
                move |axum::extract::Path(n): axum::extract::Path<usize>| async move {
                    let (status, body) = answers[n];
                    (axum::http::StatusCode::from_u16(status).unwrap(), body)
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut got = Vec::new();
        for n in 0..answers.len() {
            let url = format!("http://{addr}/{n}");
            let rpc = Rpc::new(Outbound::for_tests(), &url, Duration::from_secs(5));
            got.push(match rpc.send("eth_call", json!([])).await {
                Ok(answer) => format!("{answer:?}"),
                Err(RpcError::Response { code, message }) => format!("{code} {message}"),
                Err(RpcError::Transport(why)) => {
                    assert!(why.starts_with("eth_call: "), "{why}");
                    "failed".into()
                }
            });
        }
        assert_eq!(
            got,
            [
                r#"Some(String("0x1"))"#,
                "Some(Null)",
                "None",
                "3 no",
                "failed",
                "failed",
                "failed",
                "failed"
            ]
        );
        server.abort();
    }
}
