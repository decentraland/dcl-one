//! The JSON-RPC relay proper: one request or one batch planned against the
//! allowlist, the network map and the memo, the remainder forwarded to the
//! upstream as one batch (ids rewritten to slot indexes, anything the
//! upstream does not answer retried per element), every answer normalised
//! to a JSON-RPC 2.0 envelope echoing the caller's id.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use futures::StreamExt;
use serde::de::IgnoredAny;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::{RawValue, to_raw_value};
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, SemaphorePermit};

use super::clients::{Client, Share};
use super::{RpcMemo, Shared, State, UPSTREAM_TIMEOUT};

/// The most requests one batch may carry; a longer batch is refused whole
/// with one `-32600` error and never reaches the upstream.
pub const MAX_BATCH: usize = 100;

/// The largest `POST` body, the gateway's own limit, and the largest message
/// on a socket. The Shop reads an Estate 1,500 parcels at a time, in requests
/// of about 673 KB.
pub const MAX_REQUEST_BYTES: usize = 1024 * 1024;

/// The most request bytes held at once, over every caller and network
/// (`State::hold`).
pub(super) const MAX_HELD_BYTES: usize = 128 * 1024 * 1024;

/// The most of them that wait for one upstream (`State::hold_for`), so that a
/// slow one leaves room for the others.
pub(super) const MAX_UPSTREAM_HELD_BYTES: usize = MAX_HELD_BYTES / 4;

/// The most of them one client holds (`clients::Client`), a quarter of an
/// upstream's. The Shop reads the largest Estate, of 9,559 parcels, in seven
/// requests at once, 4.1 MiB in all; a small request on each socket an address
/// may open is 4 MiB.
pub(super) const MAX_CLIENT_HELD_BYTES: u32 = 8 * 1024 * 1024;

/// What a smaller request counts for: it holds a connection and a task too.
const MIN_HELD_BYTES: usize = 16 * 1024;

/// The error while the relay holds all it may, in all, for one upstream or for
/// one client: EIP-1474's "limit exceeded".
const BUSY: (i64, &str) = (-32005, "The relay is busy; retry in a moment");

/// The most bytes read from one upstream answer.
const MAX_UPSTREAM_BODY: usize = 16 * 1024 * 1024;

/// The most per-element forwards in flight when the upstream leaves batch
/// slots unanswered.
const FALLBACK_CONCURRENCY: usize = 8;

/// The most per-element fallback forwards in flight across every request
/// at once (`State::fallback_slots`).
pub(super) const FALLBACK_SLOTS: usize = 32;

/// How long the per-element fallback of one batch may run; slots still
/// unanswered then get a `-32603` error.
const FALLBACK_BUDGET: Duration = UPSTREAM_TIMEOUT;

/// What a request of `bytes` counts for.
fn counted(bytes: u64) -> u32 {
    let bytes = bytes.clamp(MIN_HELD_BYTES as u64, MAX_REQUEST_BYTES as u64);
    u32::try_from(bytes).expect("a request's limit fits")
}

impl State {
    /// Reserves a request's bytes, of its client's share and of
    /// `MAX_HELD_BYTES`, until the guards are dropped; the status of the refusal
    /// while the client, or the relay, holds all it may.
    pub(super) fn hold(
        &self,
        client: Client,
        bytes: u64,
    ) -> Result<(Share, SemaphorePermit<'_>), StatusCode> {
        let bytes = counted(bytes);
        let share = self.client_bytes.take(client, bytes);
        let share = share.ok_or(StatusCode::TOO_MANY_REQUESTS)?;
        match self.held_bytes.try_acquire_many(bytes) {
            Ok(room) => Ok((share, room)),
            Err(_) => Err(StatusCode::SERVICE_UNAVAILABLE),
        }
    }

    /// Reserves them of `upstream`'s `MAX_UPSTREAM_HELD_BYTES`, for a request
    /// that is about to be sent there; `None` while it holds all it may.
    pub(super) fn hold_for(&self, upstream: &str, bytes: u64) -> Option<OwnedSemaphorePermit> {
        let room = self
            .upstream_bytes
            .lock()
            .expect("upstream_bytes lock poisoned")
            .entry(upstream.to_string())
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_UPSTREAM_HELD_BYTES)))
            .clone();
        room.try_acquire_many_owned(counted(bytes)).ok()
    }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })
}

fn normalize_response(id: Value, body: Value) -> Value {
    let Value::Object(mut map) = body else {
        return rpc_error(
            id,
            -32603,
            "Upstream returned a non-object JSON-RPC response",
        );
    };
    map.insert("jsonrpc".into(), Value::String("2.0".into()));
    map.insert("id".into(), id.clone());
    if !map.contains_key("result") && !map.contains_key("error") {
        return rpc_error(
            id,
            -32603,
            "Upstream response carried neither result nor error",
        );
    }
    Value::Object(map)
}

/// One JSON-RPC request, each member in the caller's own text. The relay reads
/// and forwards these four members and no other.
#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(default)]
struct Request<'a> {
    #[serde(borrow, deserialize_with = "written")]
    #[serde(skip_serializing_if = "Option::is_none")]
    jsonrpc: Option<&'a RawValue>,
    #[serde(borrow, deserialize_with = "written")]
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<&'a RawValue>,
    #[serde(borrow, deserialize_with = "written")]
    #[serde(skip_serializing_if = "Option::is_none")]
    method: Option<&'a RawValue>,
    #[serde(borrow, deserialize_with = "written")]
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<&'a RawValue>,
}

/// A member that is there, `null` included: a request with a null id is
/// answered, one without an id may not be.
fn written<'de, D: Deserializer<'de>>(member: D) -> Result<Option<&'de RawValue>, D::Error> {
    <&RawValue>::deserialize(member).map(Some)
}

impl<'a> Request<'a> {
    /// Anything but an object that has each member once reads as a request
    /// without a method.
    fn read(text: &'a RawValue) -> Self {
        let text = text.get();
        let object = text.starts_with('{').then(|| serde_json::from_str(text));
        object.and_then(Result::ok).unwrap_or_default()
    }

    /// The id to echo, null when there is none; `None` when it is not a
    /// string, a number or null, which JSON-RPC does not allow.
    fn id(&self) -> Option<Value> {
        match self.id.map(RawValue::get) {
            None => Some(Value::Null),
            Some(id) if id.starts_with(['{', '[', 't', 'f']) => None,
            Some(id) => serde_json::from_str(id).ok(),
        }
    }
}

struct Forward<'a> {
    id: Value,
    req: Request<'a>,
    memo: Option<(String, Duration)>,
}

enum Plan<'a> {
    Ready(Value),
    Forward(Forward<'a>),
}

fn memo_key(req: &Request, network: &str, method: &str) -> Option<(String, Duration)> {
    let ttl = RpcMemo::ttl_for(method)?;
    let no_params = req.params.is_none_or(|params| {
        params.get() == "null"
            || serde_json::from_str::<Vec<IgnoredAny>>(params.get()).is_ok_and(|p| p.is_empty())
    });
    no_params.then(|| (format!("{}:{method}", network.to_ascii_lowercase()), ttl))
}

fn plan<'a>(state: &State, network: &str, upstream: Option<&str>, req: Request<'a>) -> Plan<'a> {
    let Some(id) = req.id() else {
        return Plan::Ready(rpc_error(
            Value::Null,
            -32600,
            "Invalid Request: an id is a string, a number or null",
        ));
    };
    let method = req.method.map(RawValue::get);
    let Some(method) = method.and_then(|m| serde_json::from_str::<String>(m).ok()) else {
        return Plan::Ready(rpc_error(id, -32600, "Invalid Request: missing method"));
    };
    if !state.is_method_allowed(&method) {
        return Plan::Ready(rpc_error(
            id,
            -32601,
            &format!("Method not allowed on read-only relay: {method}"),
        ));
    }
    if upstream.is_none() {
        return Plan::Ready(rpc_error(
            id,
            -32602,
            &format!("Unsupported network: {network}"),
        ));
    }
    let memo = memo_key(&req, network, &method);
    if let Some((key, _)) = &memo
        && let Some(body) = state.memo.get(key)
    {
        return Plan::Ready(normalize_response(id, body));
    }
    Plan::Forward(Forward { id, req, memo })
}

fn remember(state: &State, memo: Option<(String, Duration)>, body: &Value) {
    if let Some((key, ttl)) = memo {
        state.memo.put(key, ttl, body);
    }
}

#[derive(Debug)]
enum PostError {
    Transport(String),
    /// The answer could not be read whole: over `MAX_UPSTREAM_BODY` or cut
    /// off. Never retried per element.
    Unreadable(String),
    InvalidJson(String),
}

impl std::fmt::Display for PostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(error) => write!(f, "Upstream request failed: {error}"),
            Self::Unreadable(error) => write!(f, "Upstream response unreadable: {error}"),
            Self::InvalidJson(error) => write!(f, "Upstream returned invalid JSON: {error}"),
        }
    }
}

/// One upstream POST: through the guarded client, or the pooled client as
/// is when the operator opted private upstreams in. Error texts never carry
/// the URL (`SendError` strips it; `reqwest::Error::without_url`).
async fn post_json(
    state: &State,
    upstream: &str,
    body: &impl Serialize,
) -> Result<Value, PostError> {
    let resp = if state.settings.allow_private_upstream {
        state
            .http
            .raw()
            .post(upstream)
            .timeout(UPSTREAM_TIMEOUT)
            .json(body)
            .send()
            .await
            .map_err(|e| PostError::Transport(e.without_url().to_string()))?
    } else {
        state
            .http
            .post(upstream)
            .timeout(UPSTREAM_TIMEOUT)
            .json(body)
            .send()
            .await
            .map_err(|e| PostError::Transport(e.to_string()))?
    };
    let bytes = crate::http::read_body_capped(resp, MAX_UPSTREAM_BODY)
        .await
        .map_err(|e| PostError::Unreadable(e.to_string()))?;
    serde_json::from_slice(&bytes)
        .map_err(|_| PostError::InvalidJson("error decoding response body".into()))
}

async fn handle_single(state: &Shared, network: &str, bytes: u64, req: Request<'_>) -> Value {
    let upstream = state.upstream_for(network);
    match plan(state, network, upstream.as_deref(), req) {
        Plan::Ready(body) => body,
        Plan::Forward(item) => {
            let upstream = upstream.as_deref().unwrap_or("");
            let Some(_held) = state.hold_for(upstream, bytes) else {
                return rpc_error(item.id, BUSY.0, BUSY.1);
            };
            let body = forward(state, upstream, item.id, &item.req).await;
            remember(state, item.memo, &body);
            body
        }
    }
}

async fn forward(state: &State, upstream: &str, id: Value, req: &Request<'_>) -> Value {
    match post_json(state, upstream, req).await {
        Ok(body) => normalize_response(id, body),
        Err(error) => rpc_error(id, -32603, &error.to_string()),
    }
}

/// One upstream batch with ids rewritten to slot indexes; anything the batch
/// does not answer falls back to per-element forwards, at most
/// `FALLBACK_CONCURRENCY` at a time, within the relay-wide
/// `FALLBACK_SLOTS`, and for at most `budget` in all.
async fn forward_batch(
    state: &Shared,
    upstream: &str,
    items: &[Forward<'_>],
    budget: Duration,
) -> Vec<Value> {
    if items.len() == 1 {
        return vec![forward(state, upstream, items[0].id.clone(), &items[0].req).await];
    }
    let slots: Vec<Box<RawValue>> = (0..items.len())
        .map(|i| to_raw_value(&i).expect("a number is JSON"))
        .collect();
    let wire: Vec<Request> = items
        .iter()
        .zip(&slots)
        .map(|(item, slot)| Request {
            id: Some(slot),
            ..item.req
        })
        .collect();
    let body = match post_json(state, upstream, &wire).await {
        Ok(body) => Some(body),
        Err(error @ (PostError::Transport(_) | PostError::Unreadable(_))) => {
            let message = error.to_string();
            return items
                .iter()
                .map(|item| rpc_error(item.id.clone(), -32603, &message))
                .collect();
        }
        Err(PostError::InvalidJson(_)) => None,
    };
    let mut by_slot: HashMap<usize, Value> = HashMap::new();
    if let Some(Value::Array(elements)) = body {
        for element in elements {
            // An id beyond `usize` names no slot.
            if let Some(slot) = element
                .get("id")
                .and_then(Value::as_u64)
                .and_then(|id| usize::try_from(id).ok())
            {
                by_slot.insert(slot, element);
            }
        }
    }
    let mut out: Vec<Option<Value>> = items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            by_slot
                .remove(&i)
                .map(|element| normalize_response(item.id.clone(), element))
        })
        .collect();
    let unanswered: Vec<usize> = (0..items.len()).filter(|&i| out[i].is_none()).collect();
    let mut retries = futures::stream::iter(unanswered)
        .map(|i| async move {
            let _slot = state.fallback_slots.acquire().await;
            let item = &items[i];
            (
                i,
                forward(state, upstream, item.id.clone(), &item.req).await,
            )
        })
        .buffer_unordered(FALLBACK_CONCURRENCY);
    let deadline = tokio::time::Instant::now() + budget;
    while let Ok(Some((i, body))) = tokio::time::timeout_at(deadline, retries.next()).await {
        out[i] = Some(body);
    }
    out.into_iter()
        .zip(items)
        .map(|(body, item)| {
            body.unwrap_or_else(|| {
                rpc_error(item.id.clone(), -32603, "Upstream did not answer in time")
            })
        })
        .collect()
}

/// The requests of a batch, or the one answer to a batch that is empty or over
/// `MAX_BATCH`. It is counted before a list of it is made.
fn batch(payload: &RawValue) -> Result<Vec<Request<'_>>, Value> {
    let text = payload.get();
    let count = serde_json::from_str::<Vec<IgnoredAny>>(text).map_or(0, |items| items.len());
    let refusal = match count {
        0 => "Invalid Request: empty batch".to_string(),
        1..=MAX_BATCH => {
            let items: Vec<&RawValue> = serde_json::from_str(text).unwrap_or_default();
            return Ok(items.into_iter().map(Request::read).collect());
        }
        _ => format!("Invalid Request: a batch carries at most {MAX_BATCH} requests"),
    };
    Err(rpc_error(Value::Null, -32600, &refusal))
}

/// The answer to a payload the relay has no room for: the error for each of
/// its requests, under its own id, so that a caller on a socket can match it.
pub fn busy(payload: &RawValue) -> Value {
    let refuse = |req: Request| rpc_error(req.id().unwrap_or_default(), BUSY.0, BUSY.1);
    if !payload.get().starts_with('[') {
        return refuse(Request::read(payload));
    }
    match batch(payload) {
        Ok(items) => Value::Array(items.into_iter().map(refuse).collect()),
        Err(refusal) => refusal,
    }
}

/// `bytes` is what the request took of `State::hold`: its upstream's share
/// counts the same.
pub async fn handle_payload(
    state: &Shared,
    network: &str,
    payload: &RawValue,
    bytes: u64,
) -> Value {
    match payload.get().as_bytes().first() {
        Some(b'[') => {
            let items = match batch(payload) {
                Ok(items) => items,
                Err(refusal) => return refusal,
            };
            let upstream = state.upstream_for(network);
            let mut out: Vec<Option<Value>> = Vec::with_capacity(items.len());
            let mut slots: Vec<usize> = Vec::new();
            let mut forwards: Vec<Forward<'_>> = Vec::new();
            for (slot, item) in items.into_iter().enumerate() {
                match plan(state, network, upstream.as_deref(), item) {
                    Plan::Ready(body) => out.push(Some(body)),
                    Plan::Forward(item) => {
                        out.push(None);
                        slots.push(slot);
                        forwards.push(item);
                    }
                }
            }
            if !forwards.is_empty() {
                let upstream = upstream.as_deref().unwrap_or("");
                let bodies = match state.hold_for(upstream, bytes) {
                    Some(_held) => forward_batch(state, upstream, &forwards, FALLBACK_BUDGET).await,
                    None => forwards
                        .iter()
                        .map(|item| rpc_error(item.id.clone(), BUSY.0, BUSY.1))
                        .collect(),
                };
                for ((slot, item), body) in slots.into_iter().zip(forwards).zip(bodies) {
                    remember(state, item.memo, &body);
                    out[slot] = Some(body);
                }
            }
            Value::Array(out.into_iter().flatten().collect())
        }
        Some(b'{') => handle_single(state, network, bytes, Request::read(payload)).await,
        _ => rpc_error(
            Value::Null,
            -32600,
            "Invalid Request: expected object or array",
        ),
    }
}

pub fn parse_error(e: &serde_json::Error) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": Value::Null,
        "error": { "code": -32700, "message": format!("Parse error: {e}") },
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::ops::rpc::{Settings, State};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn error_envelope_is_jsonrpc_2_0_conformant() {
        let e = rpc_error(json!(7), -32601, "nope");
        assert_eq!(e["jsonrpc"], json!("2.0"));
        assert_eq!(e["id"], json!(7));
        assert_eq!(e["error"]["code"], json!(-32601));
        assert!(
            e.get("result").is_none(),
            "error response must not carry result"
        );
    }

    #[test]
    fn normalize_forces_jsonrpc_and_echoes_id() {
        let out = normalize_response(json!(42), json!({ "id": "abc", "result": "0x1" }));
        assert_eq!(out["jsonrpc"], json!("2.0"));
        assert_eq!(out["id"], json!(42));
        assert_eq!(out["result"], json!("0x1"));
        assert!(out.get("error").is_none());
    }

    #[test]
    fn normalize_preserves_upstream_error() {
        let out = normalize_response(
            json!(1),
            json!({ "error": { "code": -32000, "message": "reverted" } }),
        );
        assert_eq!(out["jsonrpc"], json!("2.0"));
        assert_eq!(out["id"], json!(1));
        assert_eq!(out["error"]["code"], json!(-32000));
        assert!(out.get("result").is_none());
    }

    #[test]
    fn normalize_repairs_resultless_and_errorless_body() {
        let out = normalize_response(json!(3), json!({ "foo": "bar" }));
        assert_eq!(out["id"], json!(3));
        assert_eq!(out["error"]["code"], json!(-32603));
    }

    #[test]
    fn normalize_rejects_non_object_body() {
        let out = normalize_response(json!(9), json!(["not", "an", "object"]));
        assert_eq!(out["id"], json!(9));
        assert_eq!(out["error"]["code"], json!(-32603));
    }

    pub(crate) fn test_state(networks: &[(&str, &str)]) -> Shared {
        State::new(
            Settings::for_tests(networks),
            crate::http::Outbound::for_tests(),
            crate::ops::rpc::tests::lazy_pool(),
        )
    }

    async fn handle_payload(state: &Shared, network: &str, payload: Value) -> Value {
        super::handle_payload(state, network, &to_raw_value(&payload).unwrap(), 0).await
    }

    async fn handle_single(state: &Shared, network: &str, req: Value) -> Value {
        assert!(req.is_object());
        handle_payload(state, network, req).await
    }

    /// Only what would be sent to that upstream is refused, under any name of the network.
    #[tokio::test]
    async fn an_upstream_with_a_full_share_leaves_the_rest_answering() {
        let (full, upstream) = mock_upstream(true).await;
        let (free, _other) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &full), ("matic", &full), ("mainnet", &free)]);
        let kept = json!({ "result": "137" });
        state
            .memo
            .put("polygon:net_version".into(), Duration::from_mins(1), &kept);
        let held: Vec<_> = std::iter::from_fn(|| state.hold_for(&full, u64::MAX)).collect();
        assert_eq!(held.len(), MAX_UPSTREAM_HELD_BYTES / MAX_REQUEST_BYTES);

        let request = |id: &str, method: &str| json!({ "id": id, "method": method });
        for (network, method, code) in [
            ("polygon", "eth_gasPrice", json!(-32005)),
            ("matic", "eth_gasPrice", json!(-32005)),
            ("polygon", "eth_sendRawTransaction", json!(-32601)),
            ("polygon", "net_version", Value::Null),
            ("mainnet", "eth_gasPrice", Value::Null),
        ] {
            let out = handle_payload(&state, network, request("a", method)).await;
            assert_eq!(
                (&out["id"], &out["error"]["code"]),
                (&json!("a"), &code),
                "{network} {method}"
            );
        }
        let batch = json!([request("a", "net_version"), request("b", "eth_gasPrice")]);
        let out = handle_payload(&state, "polygon", batch).await;
        assert_eq!(
            (&out[0]["id"], &out[0]["result"]),
            (&json!("a"), &json!("137"))
        );
        assert_eq!(
            (&out[1]["id"], &out[1]["error"]["code"]),
            (&json!("b"), &json!(-32005))
        );
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 0);

        drop(held);
        let out = handle_payload(&state, "polygon", request("a", "eth_gasPrice")).await;
        assert!(out.get("error").is_none(), "{out}");
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn unsupported_network_returns_invalid_params() {
        let state = test_state(&[("polygon", "https://example/polygon")]);
        let req = json!({ "jsonrpc": "2.0", "id": 5, "method": "eth_blockNumber" });
        let out = handle_single(&state, "solana", req).await;
        assert_eq!(out["jsonrpc"], json!("2.0"));
        assert_eq!(out["id"], json!(5));
        assert_eq!(out["error"]["code"], json!(-32602));
        assert!(
            out["error"]["message"].as_str().unwrap().contains("solana"),
            "error should name the offending network"
        );
    }

    pub(crate) struct Upstream {
        pub posts: Arc<AtomicUsize>,
        pub payloads: Arc<std::sync::Mutex<Vec<Value>>>,
        /// The most requests the stub ever held at once.
        pub peak: Arc<AtomicUsize>,
    }

    fn answer(req: &Value) -> Value {
        let method = req["method"].as_str().unwrap_or("");
        let result = match method {
            "eth_blockNumber" => json!("0x10"),
            "net_version" => json!("137"),
            "eth_getBalance" => json!(format!("0xbal{}", req["params"][0].as_str().unwrap_or(""))),
            _ => json!(null),
        };
        json!({ "jsonrpc": "2.0", "id": req["id"], "result": result })
    }

    pub(crate) async fn mock_upstream(batches: bool) -> (String, Upstream) {
        mock_upstream_with_reply(if batches {
            BatchReply::Complete
        } else {
            BatchReply::Unsupported
        })
        .await
    }

    #[derive(Clone, Copy)]
    enum BatchReply {
        Complete,
        Unsupported,
        Body(axum::http::StatusCode, &'static str),
        /// Batches as `Unsupported`; single requests are never answered.
        Hang,
    }

    async fn mock_upstream_with_reply(batch_reply: BatchReply) -> (String, Upstream) {
        use axum::response::IntoResponse;
        use axum::{Json, Router, routing::post};
        let posts = Arc::new(AtomicUsize::new(0));
        let payloads = Arc::new(std::sync::Mutex::new(Vec::new()));
        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let (p, l, f, k) = (
            posts.clone(),
            payloads.clone(),
            in_flight.clone(),
            peak.clone(),
        );
        let app = Router::new().route(
            "/",
            post(move |Json(payload): Json<Value>| {
                let (p, l, f, k) = (p.clone(), l.clone(), f.clone(), k.clone());
                async move {
                    p.fetch_add(1, Ordering::SeqCst);
                    l.lock().unwrap().push(payload.clone());
                    k.fetch_max(f.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    if payload.is_object() {
                        // Hold single requests briefly so overlapping ones are seen.
                        let hold = match batch_reply {
                            BatchReply::Hang => Duration::from_secs(3600),
                            _ => Duration::from_millis(10),
                        };
                        tokio::time::sleep(hold).await;
                    }
                    f.fetch_sub(1, Ordering::SeqCst);
                    let reply = match &payload {
                        Value::Array(items) => match batch_reply {
                            BatchReply::Complete => {
                                Value::Array(items.iter().map(answer).collect())
                            }
                            BatchReply::Unsupported | BatchReply::Hang => json!({
                                "jsonrpc": "2.0", "id": null,
                                "error": { "code": -32600, "message": "batch not supported" }
                            }),
                            BatchReply::Body(status, body) => {
                                return (status, body).into_response();
                            }
                        },
                        single => answer(single),
                    };
                    Json(reply).into_response()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (
            format!("http://{addr}/"),
            Upstream {
                posts,
                payloads,
                peak,
            },
        )
    }

    fn batch_payload() -> Value {
        json!([
            { "jsonrpc": "2.0", "id": "a", "method": "eth_getBalance", "params": ["0x1", "latest"] },
            { "jsonrpc": "2.0", "id": 7, "method": "eth_sendRawTransaction", "params": ["0x"] },
            { "jsonrpc": "2.0", "id": "a", "method": "eth_getBalance", "params": ["0x2", "latest"] },
            { "jsonrpc": "2.0", "method": "net_version" },
        ])
    }

    fn check_batch(out: &Value) {
        let out = out.as_array().unwrap();
        assert_eq!(out.len(), 4);
        assert_eq!(out[0]["id"], json!("a"));
        assert_eq!(out[0]["result"], json!("0xbal0x1"));
        assert_eq!(out[1]["id"], json!(7));
        assert_eq!(out[1]["error"]["code"], json!(-32601));
        assert_eq!(out[2]["id"], json!("a"));
        assert_eq!(out[2]["result"], json!("0xbal0x2"));
        assert_eq!(out[3]["id"], json!(null));
        assert_eq!(out[3]["result"], json!("137"));
        for item in out {
            assert_eq!(item["jsonrpc"], json!("2.0"));
        }
    }

    #[tokio::test]
    async fn batch_is_one_upstream_post_with_ids_echoed() {
        let (url, upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url)]);
        let out = handle_payload(&state, "polygon", batch_payload()).await;
        check_batch(&out);
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 1);
        let sent = upstream.payloads.lock().unwrap();
        let wire = sent[0].as_array().unwrap();
        assert_eq!(
            wire.len(),
            3,
            "the locally rejected element never goes upstream"
        );
        assert_eq!(wire[0]["id"], json!(0));
        assert_eq!(wire[2]["id"], json!(2));
        assert_eq!(wire[2]["method"], json!("net_version"));
    }

    #[tokio::test]
    async fn batch_falls_back_per_element_when_upstream_rejects_batches() {
        let (url, upstream) = mock_upstream(false).await;
        let state = test_state(&[("polygon", &url)]);
        let out = handle_payload(&state, "polygon", batch_payload()).await;
        check_batch(&out);
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 4);
        let sent = upstream.payloads.lock().unwrap();
        assert!(sent[1..].iter().all(|p| p.is_object()));
        assert_eq!(
            sent[1..].iter().filter(|p| p["id"] == json!("a")).count(),
            2
        );
    }

    /// An upstream that keeps the text of each request.
    async fn text_upstream() -> (String, Arc<std::sync::Mutex<Vec<String>>>) {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let keep = seen.clone();
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |text: String| {
                let batch = text.starts_with('[');
                keep.lock().unwrap().push(text);
                std::future::ready(if batch {
                    r#"[{"id":0,"result":"0x0"},{"id":1,"result":"0x1"}]"#
                } else {
                    r#"{"id":null,"result":"0x2"}"#
                })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, seen)
    }

    #[tokio::test]
    async fn a_request_reaches_the_upstream_in_the_callers_text() {
        let (url, seen) = text_upstream().await;
        let state = test_state(&[("polygon", &url)]);
        let params =
            r#"[ {"to":"0x1", "value":123456789012345678901234567890, "gas":1.0}, "latest" ]"#;
        let relay = async |text: String| {
            let payload = serde_json::from_str::<&RawValue>(&text).unwrap();
            super::handle_payload(&state, "polygon", payload, 0).await
        };
        let single =
            format!(r#"{{"jsonrpc":"2.0","id":null,"method":"eth_call","params":{params}}}"#);
        assert_eq!(relay(single.clone()).await["result"], json!("0x2"));
        let no_id = r#"{"method":"eth_gasPrice","params":null}"#;
        assert_eq!(relay(no_id.into()).await["id"], json!(null));
        let out = relay(format!(
            r#"[{{"params":{params},"method":"eth_call","id":"a","extra":1}},{no_id}]"#
        ))
        .await;
        assert_eq!(
            (&out[0]["id"], &out[0]["result"]),
            (&json!("a"), &json!("0x0"))
        );
        assert_eq!(
            (&out[1]["id"], &out[1]["result"]),
            (&json!(null), &json!("0x1"))
        );
        let batch = format!(
            r#"[{{"id":0,"method":"eth_call","params":{params}}},{{"id":1,"method":"eth_gasPrice","params":null}}]"#
        );
        assert_eq!(*seen.lock().unwrap(), [single, no_id.into(), batch]);
    }

    #[tokio::test]
    async fn what_is_not_a_request_is_answered_without_an_upstream_call() {
        let (url, upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url)]);
        let invalid = |id: Value| (id, json!(-32600));
        for (text, expected) in [
            ("7", vec![invalid(json!(null))]),
            (
                r#"{"id":4,"method":["net_version"]}"#,
                vec![invalid(json!(4))],
            ),
            (
                r#"{"id":[4],"method":"net_version"}"#,
                vec![invalid(json!(null))],
            ),
            (
                r#"{"id":true,"method":"net_version"}"#,
                vec![invalid(json!(null))],
            ),
            (
                r#"{"id":4,"method":"net_version","method":"net_version"}"#,
                vec![invalid(json!(null))],
            ),
            (
                r#"[1, ["2.0", 5, "net_version"], {"id":"x"}, {"id":6,"method":"eth_sign"}]"#,
                vec![
                    invalid(json!(null)),
                    invalid(json!(null)),
                    invalid(json!("x")),
                    (json!(6), json!(-32601)),
                ],
            ),
        ] {
            let payload = serde_json::from_str::<&RawValue>(text).unwrap();
            let out = match super::handle_payload(&state, "polygon", payload, 0).await {
                Value::Array(items) => items,
                single => vec![single],
            };
            let out: Vec<_> = out
                .iter()
                .map(|item| (item["id"].clone(), item["error"]["code"].clone()))
                .collect();
            assert_eq!(out, expected, "{text}");
        }
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 0);
    }

    fn balance_batch(len: usize) -> Value {
        Value::Array(
            (0..len)
                .map(|i| {
                    json!({ "id": i, "method": "eth_getBalance", "params": [format!("0x{i}"), "latest"] })
                })
                .collect(),
        )
    }

    #[tokio::test]
    async fn an_oversized_batch_is_refused_without_an_upstream_call() {
        let (url, upstream) = mock_upstream(false).await;
        let state = test_state(&[("polygon", &url)]);
        let out = handle_payload(&state, "polygon", balance_batch(MAX_BATCH + 1)).await;
        assert_eq!(out["jsonrpc"], json!("2.0"));
        assert_eq!(out["id"], json!(null));
        assert_eq!(out["error"]["code"], json!(-32600));
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn the_per_element_fallback_is_bounded() {
        let (url, upstream) = mock_upstream(false).await;
        let state = test_state(&[("polygon", &url)]);
        let out = handle_payload(&state, "polygon", balance_batch(MAX_BATCH)).await;
        let out = out.as_array().unwrap();
        assert_eq!(out.len(), MAX_BATCH);
        for (i, item) in out.iter().enumerate() {
            assert_eq!(item["id"], json!(i));
            assert_eq!(item["result"], json!(format!("0xbal0x{i}")));
        }
        assert_eq!(upstream.posts.load(Ordering::SeqCst), MAX_BATCH + 1);
        let peak = upstream.peak.load(Ordering::SeqCst);
        assert!(
            (1..=FALLBACK_CONCURRENCY).contains(&peak),
            "{peak} requests in flight"
        );
    }

    #[tokio::test]
    async fn the_per_element_fallback_stops_at_its_budget() {
        let (url, upstream) = mock_upstream_with_reply(BatchReply::Hang).await;
        let state = test_state(&[("polygon", &url)]);
        let request = json!({ "method": "eth_getBalance", "params": ["0x1", "latest"] });
        let request = to_raw_value(&request).unwrap();
        let items: Vec<Forward> = (0..3)
            .map(|i| Forward {
                id: json!(i),
                req: Request::read(&request),
                memo: None,
            })
            .collect();
        let started = std::time::Instant::now();
        let out = forward_batch(&state, &url, &items, Duration::from_millis(200)).await;
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 4);
        for (i, item) in out.iter().enumerate() {
            assert_eq!(item["id"], json!(i));
            assert_eq!(item["error"]["code"], json!(-32603));
        }
    }

    #[tokio::test]
    async fn fallback_forwards_share_one_relay_wide_limit() {
        let (url, upstream) = mock_upstream(false).await;
        let state = test_state(&[("polygon", &url)]);
        let requests = FALLBACK_SLOTS / FALLBACK_CONCURRENCY + 2;
        let outs = futures::future::join_all(
            (0..requests).map(|_| handle_payload(&state, "polygon", balance_batch(MAX_BATCH))),
        )
        .await;
        for out in outs {
            assert_eq!(out.as_array().unwrap().len(), MAX_BATCH);
            assert!(out[0]["result"].is_string(), "{}", out[0]);
        }
        let peak = upstream.peak.load(Ordering::SeqCst);
        // The batch posts themselves are answered at once and may overlap too.
        assert!(
            peak <= FALLBACK_SLOTS + requests,
            "{peak} requests in flight"
        );
    }

    /// An answer over the cap fails every slot after the one batch call,
    /// with no per-element retry.
    #[tokio::test]
    async fn an_over_cap_batch_answer_is_not_retried_per_element() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let posts = Arc::new(AtomicUsize::new(0));
        let received = posts.clone();
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buffer = [0; 4096];
                assert!(socket.read(&mut buffer).await.unwrap() > 0);
                received.fetch_add(1, Ordering::SeqCst);
                let head = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n",
                    MAX_UPSTREAM_BODY + 1
                );
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });
        let state = test_state(&[("polygon", &url)]);
        let out = handle_payload(&state, "polygon", balance_batch(3)).await;
        server.abort();
        assert_eq!(posts.load(Ordering::SeqCst), 1);
        for (i, item) in out.as_array().unwrap().iter().enumerate() {
            assert_eq!(item["id"], json!(i));
            assert_eq!(item["error"]["code"], json!(-32603));
            let message = item["error"]["message"].as_str().unwrap();
            assert!(
                message.starts_with("Upstream response unreadable"),
                "{message}"
            );
        }
    }

    #[tokio::test]
    async fn malformed_or_incomplete_batches_retry_only_unanswered_slots_even_on_http_error() {
        for (reply, expected_posts) in [
            ("not JSON", 4),
            (
                r#"[{"id":0,"result":"0xbal0x1"},{"id":2,"result":"137"}]"#,
                2,
            ),
        ] {
            let (url, upstream) = mock_upstream_with_reply(BatchReply::Body(
                axum::http::StatusCode::BAD_GATEWAY,
                reply,
            ))
            .await;
            let state = test_state(&[("polygon", &url)]);
            let out = handle_payload(&state, "polygon", batch_payload()).await;
            check_batch(&out);
            assert_eq!(upstream.posts.load(Ordering::SeqCst), expected_posts);
            let sent = upstream.payloads.lock().unwrap();
            assert!(sent[1..].iter().all(Value::is_object));
            if expected_posts == 2 {
                assert_eq!(sent[1]["id"], json!("a"));
                assert_eq!(sent[1]["params"][0], json!("0x2"));
            }
        }
    }

    #[tokio::test]
    async fn transport_failure_returns_every_batch_slot_without_individual_retries_or_url() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        for allow_private in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/v3/SECRET", listener.local_addr().unwrap());
            let posts = Arc::new(AtomicUsize::new(0));
            let received = posts.clone();
            let server = tokio::spawn(async move {
                loop {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut buffer = [0; 4096];
                    assert!(socket.read(&mut buffer).await.unwrap() > 0);
                    received.fetch_add(1, Ordering::SeqCst);
                    socket.shutdown().await.unwrap();
                }
            });
            let mut settings = Settings::for_tests(&[("polygon", &url)]);
            settings.allow_private_upstream = allow_private;
            let state = State::new(
                settings,
                crate::http::Outbound::for_tests(),
                crate::ops::rpc::tests::lazy_pool(),
            );
            let out = handle_payload(&state, "polygon", batch_payload()).await;
            server.abort();
            assert_eq!(posts.load(Ordering::SeqCst), 1);
            for index in [0, 2, 3] {
                assert_eq!(
                    out[index],
                    json!({
                        "jsonrpc": "2.0",
                        "id": if index == 3 { Value::Null } else { json!("a") },
                        "error": {
                            "code": -32603,
                            "message": "Upstream request failed: error sending request"
                        }
                    })
                );
            }
            assert_eq!(out[1]["error"]["code"], json!(-32601));
        }
    }

    #[tokio::test]
    async fn malformed_single_response_preserves_error_text_without_the_upstream_url() {
        use axum::{Router, http::StatusCode, routing::post};

        for allow_private in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/v3/SECRET", listener.local_addr().unwrap());
            let app = Router::new().route(
                "/v3/SECRET",
                post(|| async { (StatusCode::BAD_GATEWAY, "not JSON") }),
            );
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let mut settings = Settings::for_tests(&[("polygon", &url)]);
            settings.allow_private_upstream = allow_private;
            let state = State::new(
                settings,
                crate::http::Outbound::for_tests(),
                crate::ops::rpc::tests::lazy_pool(),
            );
            let out = handle_single(
                &state,
                "polygon",
                json!({ "id": "single", "method": "eth_getBalance", "params": ["0x1", "latest"] }),
            )
            .await;
            server.abort();
            assert_eq!(
                out,
                json!({
                    "jsonrpc": "2.0",
                    "id": "single",
                    "error": {
                        "code": -32603,
                        "message": "Upstream returned invalid JSON: error decoding response body"
                    }
                })
            );
        }
    }

    #[tokio::test]
    async fn an_empty_params_list_uses_the_memo_however_it_is_written() {
        let (url, upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url)]);
        for (params, posts) in [("[]", 1), ("[ ]", 1), ("null", 1), ("[null]", 2), ("{}", 3)] {
            let text = format!(r#"{{"id":1,"method":"net_version","params":{params}}}"#);
            let payload = serde_json::from_str::<&RawValue>(&text).unwrap();
            let out = super::handle_payload(&state, "polygon", payload, 0).await;
            assert_eq!(out["result"], json!("137"));
            assert_eq!(upstream.posts.load(Ordering::SeqCst), posts, "{params}");
        }
    }

    #[tokio::test]
    async fn block_number_is_memoized_briefly() {
        let (url, upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url)]);
        let req = json!({ "jsonrpc": "2.0", "id": 1, "method": "eth_blockNumber", "params": [] });
        let first = handle_single(&state, "polygon", req.clone()).await;
        assert_eq!(first["result"], json!("0x10"));
        let second = handle_single(
            &state,
            "POLYGON",
            json!({ "id": 2, "method": "eth_blockNumber" }),
        )
        .await;
        assert_eq!(second["id"], json!(2));
        assert_eq!(second["result"], json!("0x10"));
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 1);
        let batch = handle_payload(&state, "polygon", json!([req])).await;
        assert_eq!(batch[0]["result"], json!("0x10"));
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 1);
        handle_single(
            &state,
            "polygon",
            json!({ "id": 3, "method": "eth_getBalance", "params": ["0x1", "latest"] }),
        )
        .await;
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 2);
    }

    /// The guarded path (no private opt-in): the test client admits the
    /// loopback stub, so the same relay runs through `Outbound::post`.
    #[tokio::test]
    async fn the_guarded_client_relays_too() {
        let (url, upstream) = mock_upstream(true).await;
        let mut settings = Settings::for_tests(&[("polygon", &url)]);
        settings.allow_private_upstream = false;
        let state = State::new(
            settings,
            crate::http::Outbound::for_tests(),
            crate::ops::rpc::tests::lazy_pool(),
        );
        let out = handle_single(
            &state,
            "polygon",
            json!({ "id": 1, "method": "net_version" }),
        )
        .await;
        assert_eq!(out["result"], json!("137"));
        assert_eq!(upstream.posts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn an_unreachable_upstream_is_an_internal_error_without_the_url() {
        let state = test_state(&[("polygon", "http://127.0.0.1:1/v3/SECRET")]);
        let out = handle_single(
            &state,
            "polygon",
            json!({ "id": 1, "method": "eth_getBalance", "params": ["0x1", "latest"] }),
        )
        .await;
        assert_eq!(out["error"]["code"], json!(-32603));
        let message = out["error"]["message"].as_str().unwrap();
        assert!(message.starts_with("Upstream request failed"), "{message}");
        assert!(!message.contains("SECRET"), "{message}");
    }
}
