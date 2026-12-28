pub mod config;
/// The wire types, defined once in dcl-preview-tunnel-protocol so this relay
/// and every agent (dcl-scene-cli included) can never drift out of sync with
/// each other; re-exported here at the path this crate always used.
pub use dcl_preview_tunnel_protocol as protocol;

pub use config::Config;

use axum::{
    Router,
    body::{Body, Bytes},
    extract::{
        FromRequestParts, Path as AxPath, Request, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{any, get},
};
use futures::{SinkExt, StreamExt};
use protocol::{ChannelKind, Control, Resume, TRUNK_MESSAGE_MAX_BYTES, encode_data};
use rand::RngExt;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use tokio::time::Instant;

const ID_ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz234567";
const ID_LEN: usize = 10;
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
const EVENT_SEND_TIMEOUT: Duration = Duration::from_secs(5);
const CHANNEL_EVENT_BUFFER: usize = 256;
const TRUNK_BUFFER: usize = 1024;
/// Payload of one data frame of a request body: small, so a body of any
/// allowed size passes the limit an agent sets on a trunk message.
const BODY_FRAME_BYTES: usize = 64 * 1024;
const SERVICE_WORKER: &str = "service-worker";
const SERVICE_WORKER_ALLOWED: &str = "service-worker-allowed";

pub struct AppState {
    cfg: Config,
    epochs: AtomicU64,
    agents: Mutex<HashMap<String, AgentEntry>>,
    buffered: Arc<ByteBudget>,
}

impl AppState {
    pub fn new(cfg: Config) -> Self {
        let buffered = ByteBudget::new(cfg.total_buffer_max_bytes, None);
        AppState {
            cfg,
            epochs: AtomicU64::new(0),
            agents: Mutex::new(HashMap::new()),
            buffered,
        }
    }
}

/// Request body bytes held in memory on their way to an agent, against a
/// limit: a tunnel's own, which also counts against the relay's.
/// Websocket messages do not draw on it: see [`AgentConn::messages`].
struct ByteBudget {
    limit: usize,
    used: AtomicUsize,
    parent: Option<Arc<ByteBudget>>,
}

impl ByteBudget {
    fn new(limit: usize, parent: Option<Arc<ByteBudget>>) -> Arc<Self> {
        Arc::new(ByteBudget {
            limit,
            used: AtomicUsize::new(0),
            parent,
        })
    }

    /// Takes `bytes` here and in every parent, or nowhere.
    fn try_take(&self, bytes: usize) -> bool {
        let fits = |used: usize| used.checked_add(bytes).filter(|sum| *sum <= self.limit);
        if self
            .used
            .try_update(Ordering::Relaxed, Ordering::Relaxed, fits)
            .is_err()
        {
            return false;
        }
        if self.parent.as_ref().is_some_and(|p| !p.try_take(bytes)) {
            self.used.fetch_sub(bytes, Ordering::Relaxed);
            return false;
        }
        true
    }

    fn give_back(&self, bytes: usize) {
        self.used.fetch_sub(bytes, Ordering::Relaxed);
        if let Some(parent) = &self.parent {
            parent.give_back(bytes);
        }
    }
}

/// A share of a [`ByteBudget`], given back when dropped.
struct Held {
    budget: Arc<ByteBudget>,
    bytes: usize,
}

impl Held {
    fn none(budget: &Arc<ByteBudget>) -> Self {
        Held {
            budget: budget.clone(),
            bytes: 0,
        }
    }

    /// Holds `bytes` in all. False, with the share unchanged, when the budget
    /// has no room for the difference.
    fn grow_to(&mut self, bytes: usize) -> bool {
        let Some(more) = bytes.checked_sub(self.bytes) else {
            return true;
        };
        if !self.budget.try_take(more) {
            return false;
        }
        self.bytes = bytes;
        true
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.budget.give_back(self.bytes);
    }
}

struct AgentEntry {
    resume_key: String,
    epoch: u64,
    conn: Option<AgentConn>,
}

#[derive(Clone)]
struct AgentConn {
    tx: mpsc::Sender<TrunkOut>,
    channels: Arc<Mutex<HashMap<u32, Channel>>>,
    next_ch: Arc<AtomicU32>,
    buffered: Arc<ByteBudget>,
    /// Room for visitors' websocket messages on their way to the agent, in
    /// bytes: one full message. It is apart from the bodies' budget, so
    /// request bodies never take it, and a socket waits for it.
    messages: Arc<Semaphore>,
}

enum TrunkOut {
    Control(Control),
    /// The payload's share of the bodies' budget, or of the room for
    /// messages, is held until the frame is written.
    Data {
        ch: u32,
        binary: bool,
        payload: Bytes,
        _held: Option<Arc<Held>>,
        _room: Option<OwnedSemaphorePermit>,
    },
}

struct Channel {
    is_ws: bool,
    reply: Option<oneshot::Sender<Control>>,
    events: mpsc::Sender<ChanEvent>,
    ended: Arc<AtomicBool>,
}

enum ChanEvent {
    Data {
        binary: bool,
        payload: Vec<u8>,
    },
    Close {
        code: Option<u16>,
        reason: Option<String>,
    },
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/t/_connect", get(trunk))
        .route("/t/{id}", any(public_bare))
        .route("/t/{id}/", any(public_root))
        .route("/t/{id}/{*path}", any(public_sub))
        .with_state(state)
}

fn lock<'a, T>(m: &'a Mutex<T>) -> std::sync::MutexGuard<'a, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

async fn trunk(State(st): State<Arc<AppState>>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(TRUNK_MESSAGE_MAX_BYTES)
        .max_frame_size(TRUNK_MESSAGE_MAX_BYTES)
        .on_upgrade(move |socket| handle_trunk(socket, st))
}

async fn recv_control(socket: &mut WebSocket) -> Option<Control> {
    loop {
        match socket.recv().await {
            Some(Ok(Message::Text(text))) => return Control::decode(&text),
            Some(Ok(Message::Close(_))) | None => return None,
            Some(Ok(_)) => continue,
            Some(Err(_)) => return None,
        }
    }
}

async fn close_with(socket: &mut WebSocket, code: u16, reason: &str) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.to_string().into(),
        })))
        .await;
}

async fn handle_trunk(mut socket: WebSocket, st: Arc<AppState>) {
    let hello = tokio::time::timeout(HELLO_TIMEOUT, recv_control(&mut socket)).await;
    let (token, resume, agent) = match hello {
        Ok(Some(Control::Hello {
            token,
            resume,
            agent,
        })) => (token, resume, agent),
        _ => {
            close_with(&mut socket, 4400, "expected a hello control message").await;
            return;
        }
    };
    let authorized = if st.cfg.tokens.is_empty() {
        st.cfg.allow_anonymous
    } else {
        token
            .as_deref()
            .is_some_and(|t| st.cfg.tokens.iter().any(|x| constant_time_eq(x, t)))
    };
    if !authorized {
        close_with(&mut socket, 4401, "invalid token").await;
        return;
    }
    let (tx, mut rx) = mpsc::channel::<TrunkOut>(TRUNK_BUFFER);
    let conn = AgentConn {
        tx,
        channels: Arc::new(Mutex::new(HashMap::new())),
        next_ch: Arc::new(AtomicU32::new(0)),
        buffered: ByteBudget::new(st.cfg.tunnel_buffer_max_bytes, Some(st.buffered.clone())),
        messages: Arc::new(Semaphore::new(st.cfg.ws_message_max_bytes)),
    };
    let (id, resume_key, epoch) = match register(&st, conn.clone(), resume) {
        Ok(r) => r,
        Err(reason) => {
            close_with(&mut socket, 4409, reason).await;
            return;
        }
    };
    let welcome = Control::Welcome {
        id: id.clone(),
        public_url: format!("{}/t/{}", st.cfg.public_base().trim_end_matches('/'), id),
        resume_key,
        ping_s: st.cfg.ping_secs,
    };
    if socket
        .send(Message::Text(welcome.encode().into()))
        .await
        .is_err()
    {
        teardown(&st, &id, epoch, &conn);
        return;
    }
    tracing::info!(id, agent, "tunnel agent connected");
    let ping = Duration::from_secs(st.cfg.ping_secs);
    // An agent that stops reading is as gone as one that stops answering
    // pings: a write it does not take in this long drops the trunk, and with
    // it what is queued for it.
    let write_deadline = ping * 3;
    let mut last_in = Instant::now();
    let mut ticker = tokio::time::interval_at(Instant::now() + ping, ping);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let (mut sink, mut stream) = socket.split();
    loop {
        tokio::select! {
            out = rx.recv() => match out {
                Some(TrunkOut::Control(c)) => {
                    let msg = Message::Text(c.encode().into());
                    if !trunk_write(&mut sink, msg, write_deadline).await {
                        tracing::warn!(id, "tunnel agent not reading, dropping trunk");
                        break;
                    }
                }
                Some(TrunkOut::Data { ch, binary, payload, .. }) => {
                    let msg = Message::Binary(encode_data(ch, binary, &payload).into());
                    if !trunk_write(&mut sink, msg, write_deadline).await {
                        tracing::warn!(id, "tunnel agent not reading, dropping trunk");
                        break;
                    }
                }
                None => break,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(msg)) => {
                    last_in = Instant::now();
                    match msg {
                        Message::Text(text) => handle_agent_control(&conn, &text).await,
                        Message::Binary(bytes) => {
                            if let Some(frame) = protocol::decode_data(&bytes) {
                                route_event(
                                    &conn,
                                    frame.ch,
                                    ChanEvent::Data {
                                        binary: frame.binary,
                                        payload: frame.payload,
                                    },
                                )
                                .await;
                            }
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
                Some(Err(_)) | None => break,
            },
            _ = ticker.tick() => {
                if last_in.elapsed() > ping * 3 {
                    tracing::warn!(id, "tunnel agent unresponsive, dropping trunk");
                    break;
                }
                let msg = Message::Text(Control::Ping.encode().into());
                if !trunk_write(&mut sink, msg, write_deadline).await {
                    break;
                }
            }
        }
    }
    tracing::info!(id, "tunnel agent disconnected");
    teardown(&st, &id, epoch, &conn);
}

/// Writes one message to the agent. False when the write fails or the agent
/// does not take it within `deadline`.
async fn trunk_write(
    sink: &mut futures::stream::SplitSink<WebSocket, Message>,
    msg: Message,
    deadline: Duration,
) -> bool {
    matches!(
        tokio::time::timeout(deadline, sink.send(msg)).await,
        Ok(Ok(()))
    )
}

fn register(
    st: &Arc<AppState>,
    conn: AgentConn,
    resume: Option<Resume>,
) -> Result<(String, String, u64), &'static str> {
    let mut agents = lock(&st.agents);
    let epoch = st.epochs.fetch_add(1, Ordering::Relaxed) + 1;
    if let Some(res) = resume
        && let Some(entry) = agents.get_mut(&res.id)
        && entry.resume_key == res.key
    {
        if let Some(old) = entry.conn.take() {
            fail_channels(&old);
        }
        entry.epoch = epoch;
        entry.conn = Some(conn);
        return Ok((res.id, entry.resume_key.clone(), epoch));
    }
    let full = agents.len() >= st.cfg.max_agents;
    let id = if st.cfg.allow_ids.is_empty() {
        if full {
            return Err("tunnel capacity reached");
        }
        loop {
            let cand = random_id();
            if !agents.contains_key(&cand) {
                break cand;
            }
        }
    } else {
        // At the cap only a grace-held id can be taken, since it adds no entry.
        let free = |cand: &&String| {
            agents
                .get(cand.as_str())
                .map_or(!full, |e| e.conn.is_none())
        };
        match st.cfg.allow_ids.iter().find(free) {
            Some(id) => id.clone(),
            None if full => return Err("tunnel capacity reached"),
            None => return Err("no free tunnel id (TUNNEL_ALLOW_IDS exhausted)"),
        }
    };
    // A grace-held allow-listed id is reused in place; only a new entry counts.
    if full && !agents.contains_key(&id) {
        return Err("tunnel capacity reached");
    }
    let resume_key = random_key();
    if let Some(prev) = agents.insert(
        id.clone(),
        AgentEntry {
            resume_key: resume_key.clone(),
            epoch,
            conn: Some(conn),
        },
    ) && let Some(old) = prev.conn
    {
        fail_channels(&old);
    }
    Ok((id, resume_key, epoch))
}

fn teardown(st: &Arc<AppState>, id: &str, epoch: u64, conn: &AgentConn) {
    fail_channels(conn);
    {
        let mut agents = lock(&st.agents);
        match agents.get_mut(id) {
            Some(entry) if entry.epoch == epoch => entry.conn = None,
            _ => return,
        }
    }
    let st = st.clone();
    let id = id.to_string();
    let grace = st.cfg.grace_secs;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(grace)).await;
        let mut agents = lock(&st.agents);
        if agents
            .get(&id)
            .is_some_and(|e| e.epoch == epoch && e.conn.is_none())
        {
            agents.remove(&id);
            tracing::info!(id, "tunnel id released after grace period");
        }
    });
}

fn fail_channels(conn: &AgentConn) {
    let mut channels = lock(&conn.channels);
    for (_, chan) in channels.drain() {
        if let Some(reply) = chan.reply {
            let _ = reply.send(Control::OpenErr {
                ch: 0,
                error: "tunnel agent disconnected".into(),
            });
        }
        let _ = chan.events.try_send(ChanEvent::Close {
            code: Some(1012),
            reason: Some("tunnel agent disconnected".into()),
        });
    }
}

async fn handle_agent_control(conn: &AgentConn, text: &str) {
    match Control::decode(text) {
        Some(reply @ (Control::OpenOk { .. } | Control::OpenErr { .. })) => {
            deliver_reply(conn, reply);
        }
        Some(Control::End { ch }) => end_response(conn, ch),
        Some(Control::Close { ch, code, reason }) => {
            route_event(conn, ch, ChanEvent::Close { code, reason }).await;
            lock(&conn.channels).remove(&ch);
        }
        Some(Control::Ping) => {
            let _ = conn.tx.try_send(TrunkOut::Control(Control::Pong));
        }
        _ => {}
    }
}

fn deliver_reply(conn: &AgentConn, reply: Control) {
    let (ch, failed) = match &reply {
        Control::OpenOk { ch, .. } => (*ch, false),
        Control::OpenErr { ch, .. } => (*ch, true),
        _ => return,
    };
    let sender = {
        let mut channels = lock(&conn.channels);
        let sender = channels.get_mut(&ch).and_then(|c| c.reply.take());
        if failed {
            channels.remove(&ch);
        }
        sender
    };
    if let Some(tx) = sender {
        let _ = tx.send(reply);
    }
}

/// Every frame of an HTTP response is queued, so its channel closes complete.
fn end_response(conn: &AgentConn, ch: u32) {
    let mut channels = lock(&conn.channels);
    if let Some(chan) = channels.get(&ch)
        && !chan.is_ws
    {
        chan.ended.store(true, Ordering::Release);
        channels.remove(&ch);
    }
}

async fn route_event(conn: &AgentConn, ch: u32, event: ChanEvent) {
    let Some(events) = lock(&conn.channels).get(&ch).map(|c| c.events.clone()) else {
        return;
    };
    if events
        .send_timeout(event, EVENT_SEND_TIMEOUT)
        .await
        .is_err()
    {
        lock(&conn.channels).remove(&ch);
        let _ = conn.tx.try_send(TrunkOut::Control(Control::Close {
            ch,
            code: Some(1013),
            reason: Some("slow consumer".into()),
        }));
    }
}

/// Length leaks; contents do not.
fn constant_time_eq(expected: &str, given: &str) -> bool {
    expected.len() == given.len()
        && expected
            .bytes()
            .zip(given.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

fn random_id() -> String {
    let mut v = rand::rng().random::<u128>();
    (0..ID_LEN)
        .map(|_| {
            let c = ID_ALPHABET[(v & 31) as usize] as char;
            v >>= 5;
            c
        })
        .collect()
}

fn random_key() -> String {
    format!("{:032x}", rand::rng().random::<u128>())
}

async fn public_root(
    State(st): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    req: Request,
) -> Response {
    handle_public(st, id, "/".to_string(), req).await
}

/// `/t/{id}` without the slash: a worker script here would default to scope
/// `/t/`, every tunnel's, so worker script fetches are refused.
async fn public_bare(
    State(st): State<Arc<AppState>>,
    AxPath(id): AxPath<String>,
    req: Request,
) -> Response {
    if req.headers().contains_key(SERVICE_WORKER) {
        return (
            StatusCode::FORBIDDEN,
            "service workers must be served under /t/<id>/",
        )
            .into_response();
    }
    handle_public(st, id, "/".to_string(), req).await
}

async fn public_sub(
    State(st): State<Arc<AppState>>,
    AxPath((id, path)): AxPath<(String, String)>,
    req: Request,
) -> Response {
    handle_public(st, id, format!("/{path}"), req).await
}

async fn handle_public(st: Arc<AppState>, id: String, path: String, req: Request) -> Response {
    let conn = {
        let agents = lock(&st.agents);
        match agents.get(&id) {
            None => {
                return (StatusCode::NOT_FOUND, "unknown tunnel id").into_response();
            }
            Some(entry) => match &entry.conn {
                None => {
                    return (
                        StatusCode::BAD_GATEWAY,
                        "tunnel agent disconnected \u{2014} waiting for it to reconnect",
                    )
                        .into_response();
                }
                Some(conn) => conn.clone(),
            },
        }
    };
    let is_ws = req
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    if is_ws {
        handle_public_ws(st, conn, path, req).await
    } else {
        handle_public_http(st, conn, path, req).await
    }
}

/// Browser credentials for the relay's host never reach an agent: cookies and
/// ambient `Authorization` schemes; a page's explicit bearer still passes.
fn is_ambient_credential(name: &header::HeaderName, value: &header::HeaderValue) -> bool {
    if name == header::COOKIE {
        return true;
    }
    name == header::AUTHORIZATION
        && !value.to_str().ok().is_some_and(|v| {
            v.trim_start()
                .split_once(' ')
                .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        })
}

/// Response headers whose effect is origin-wide, so on the shared origin they
/// would reach every tunnel: state, workers, reporting, transport policy and
/// client hints.
const ORIGIN_WIDE_RESPONSE_HEADERS: &[&str] = &[
    "set-cookie",
    "set-cookie2",
    SERVICE_WORKER_ALLOWED,
    "clear-site-data",
    "nel",
    "report-to",
    "reporting-endpoints",
    "strict-transport-security",
    "alt-svc",
    "accept-ch",
    "critical-ch",
    "origin-agent-cluster",
    "set-login",
];

fn is_cross_tunnel_response_header(name: &str) -> bool {
    ORIGIN_WIDE_RESPONSE_HEADERS
        .iter()
        .any(|blocked| name.eq_ignore_ascii_case(blocked))
}

fn collect_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(name, _)| !protocol::is_hop_by_hop(name.as_str()))
        .filter(|(name, value)| !is_ambient_credential(name, value))
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|v| (name.as_str().to_string(), v.to_string()))
        })
        .collect()
}

/// A channel's entry in its agent's table. Dropping it frees the slot and, if
/// the agent was told about the channel and has not ended it, closes it there.
/// That `Close` may follow the relay's own `End`; agents treat a `Close` for a
/// finished or unknown channel as a no-op.
struct ChannelSlot {
    conn: AgentConn,
    ch: u32,
    announced: bool,
    /// Set once the agent sent an HTTP response whole; a channel that closes
    /// without it was cut short.
    ended: Arc<AtomicBool>,
    close_code: Option<u16>,
    close_reason: Option<&'static str>,
}

impl ChannelSlot {
    /// The agent already knows the channel is over.
    fn settle(&mut self) {
        self.announced = false;
    }
}

impl Drop for ChannelSlot {
    fn drop(&mut self) {
        let present = lock(&self.conn.channels).remove(&self.ch).is_some();
        if present && self.announced {
            let close = TrunkOut::Control(Control::Close {
                ch: self.ch,
                code: self.close_code,
                reason: self.close_reason.map(str::to_owned),
            });
            // A full trunk queue still gets the close, bounded like any other send.
            if let Err(mpsc::error::TrySendError::Full(close)) = self.conn.tx.try_send(close)
                && let Ok(runtime) = tokio::runtime::Handle::try_current()
            {
                let tx = self.conn.tx.clone();
                runtime.spawn(async move {
                    let _ = tx.send_timeout(close, EVENT_SEND_TIMEOUT).await;
                });
            }
        }
    }
}

type OpenedChannel = (
    ChannelSlot,
    oneshot::Receiver<Control>,
    mpsc::Receiver<ChanEvent>,
);

fn open_channel(st: &AppState, conn: &AgentConn, is_ws: bool) -> Option<OpenedChannel> {
    let mut channels = lock(&conn.channels);
    if channels.len() >= st.cfg.max_channels_per_agent {
        return None;
    }
    let ch = conn.next_ch.fetch_add(1, Ordering::Relaxed) + 1;
    let (reply_tx, reply_rx) = oneshot::channel();
    let (events_tx, events_rx) = mpsc::channel(CHANNEL_EVENT_BUFFER);
    let ended = Arc::new(AtomicBool::new(false));
    channels.insert(
        ch,
        Channel {
            is_ws,
            reply: Some(reply_tx),
            events: events_tx,
            ended: ended.clone(),
        },
    );
    let slot = ChannelSlot {
        conn: conn.clone(),
        ch,
        announced: false,
        ended,
        close_code: is_ws.then_some(1001),
        close_reason: None,
    };
    Some((slot, reply_rx, events_rx))
}

fn too_large() -> Response {
    (StatusCode::PAYLOAD_TOO_LARGE, "request body too large").into_response()
}

fn out_of_buffer() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        "the relay is at its limit of request bodies in memory; retry shortly",
    )
        .into_response()
}

/// Reads a request body of at most `max` bytes, holding a share of the
/// tunnel's budget for the memory it takes. The share grows as the body
/// arrives: a declared length bounds the buffer and claims nothing.
async fn read_body(
    body: Body,
    declared: Option<usize>,
    max: usize,
    held: &mut Held,
) -> Result<Bytes, Response> {
    let mut buf = Vec::new();
    let full = declared.map_or(max, |len| len.min(max));
    let mut chunks = body.into_data_stream();
    while let Some(chunk) = chunks.next().await {
        let Ok(chunk) = chunk else {
            return Err((StatusCode::BAD_REQUEST, "request body could not be read").into_response());
        };
        let needed = buf.len() + chunk.len();
        if needed > max {
            return Err(too_large());
        }
        if needed > buf.capacity() {
            let target = buf.capacity().saturating_mul(2).min(full).max(needed);
            if !held.grow_to(target) {
                return Err(out_of_buffer());
            }
            buf.reserve_exact(target - buf.len());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(Bytes::from(buf))
}

/// Queues a body for the agent in frames that share its memory. False when
/// the trunk is gone.
async fn send_body(conn: &AgentConn, ch: u32, body: Bytes, held: Held) -> bool {
    let held = Arc::new(held);
    let mut sent = 0;
    while sent < body.len() {
        let end = body.len().min(sent + BODY_FRAME_BYTES);
        let frame = TrunkOut::Data {
            ch,
            binary: true,
            payload: body.slice(sent..end),
            _held: Some(held.clone()),
            _room: None,
        };
        if conn.tx.send(frame).await.is_err() {
            return false;
        }
        sent = end;
    }
    true
}

fn too_many_channels() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        "tunnel agent is at its concurrent request limit",
    )
        .into_response()
}

async fn await_open_reply(
    st: &AppState,
    slot: &mut ChannelSlot,
    reply_rx: oneshot::Receiver<Control>,
) -> Result<Control, (StatusCode, &'static str)> {
    match tokio::time::timeout(Duration::from_secs(st.cfg.open_timeout_secs), reply_rx).await {
        Ok(Ok(control)) => Ok(control),
        Ok(Err(_)) => Err((StatusCode::BAD_GATEWAY, "tunnel agent disconnected")),
        Err(_) => {
            slot.close_reason = Some("open timed out");
            Err((
                StatusCode::GATEWAY_TIMEOUT,
                "tunnel agent did not answer in time",
            ))
        }
    }
}

async fn handle_public_http(
    st: Arc<AppState>,
    conn: AgentConn,
    path: String,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let declared = parts
        .headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|len| len > st.cfg.body_max_bytes as u64) {
        return too_large();
    }
    let declared = declared.and_then(|len| usize::try_from(len).ok());
    // Claim the slot before buffering, so a request over the limit costs no body.
    let Some((mut slot, reply_rx, events_rx)) = open_channel(&st, &conn, false) else {
        return too_many_channels();
    };
    let ch = slot.ch;
    let mut held = Held::none(&conn.buffered);
    // A trickled body must not hold the slot past the read deadline.
    let read = read_body(body, declared, st.cfg.body_max_bytes, &mut held);
    let body = match tokio::time::timeout(Duration::from_secs(st.cfg.body_timeout_secs), read).await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(refusal)) => return refusal,
        Err(_) => {
            return (
                StatusCode::REQUEST_TIMEOUT,
                "request body not received in time",
            )
                .into_response();
        }
    };
    let open = Control::Open {
        ch,
        kind: ChannelKind::Http,
        method: Some(parts.method.as_str().to_string()),
        path,
        query: parts.uri.query().map(str::to_string),
        headers: collect_headers(&parts.headers),
        subprotocols: None,
    };
    if conn.tx.send(TrunkOut::Control(open)).await.is_err() {
        return (StatusCode::BAD_GATEWAY, "tunnel agent disconnected").into_response();
    }
    slot.announced = true;
    if !send_body(&conn, ch, body, held).await {
        return (StatusCode::BAD_GATEWAY, "tunnel agent disconnected").into_response();
    }
    if conn
        .tx
        .send(TrunkOut::Control(Control::End { ch }))
        .await
        .is_err()
    {
        return (StatusCode::BAD_GATEWAY, "tunnel agent disconnected").into_response();
    }
    let reply = match await_open_reply(&st, &mut slot, reply_rx).await {
        Ok(reply) => reply,
        Err(refusal) => return refusal.into_response(),
    };
    match reply {
        Control::OpenOk {
            status, headers, ..
        } => {
            let mut builder = Response::builder()
                .status(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY));
            for (name, value) in headers.unwrap_or_default() {
                if protocol::is_hop_by_hop(&name)
                    || name.eq_ignore_ascii_case("content-length")
                    || is_cross_tunnel_response_header(&name)
                    || name.eq_ignore_ascii_case(header::X_CONTENT_TYPE_OPTIONS.as_str())
                {
                    continue;
                }
                builder = builder.header(name, value);
            }
            // The relay's own, whatever the agent sent: a body is only ever
            // the type its response declares.
            builder = builder.header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            // The body owns the slot: a client that goes away frees it. A
            // response cut short is an error, so the visitor's own ends as cut.
            let stream = futures::stream::try_unfold(
                (events_rx, slot),
                |(mut events_rx, mut slot)| async move {
                    if let Some(ChanEvent::Data { payload, .. }) = events_rx.recv().await {
                        return Ok(Some((Bytes::from(payload), (events_rx, slot))));
                    }
                    slot.settle();
                    if slot.ended.load(Ordering::Acquire) {
                        Ok(None)
                    } else {
                        Err(std::io::Error::other("the response was cut short"))
                    }
                },
            );
            builder.body(Body::from_stream(stream)).unwrap_or_else(|_| {
                (
                    StatusCode::BAD_GATEWAY,
                    "invalid response from tunnel agent",
                )
                    .into_response()
            })
        }
        Control::OpenErr { error, .. } => (
            StatusCode::BAD_GATEWAY,
            format!("tunnel agent error: {error}"),
        )
            .into_response(),
        _ => (
            StatusCode::BAD_GATEWAY,
            "unexpected reply from tunnel agent",
        )
            .into_response(),
    }
}

async fn handle_public_ws(
    st: Arc<AppState>,
    conn: AgentConn,
    path: String,
    req: Request,
) -> Response {
    let (mut parts, _body) = req.into_parts();
    let upgrade =
        match <WebSocketUpgrade as FromRequestParts<()>>::from_request_parts(&mut parts, &()).await
        {
            Ok(upgrade) => upgrade,
            Err(e) => return e.into_response(),
        };
    let subprotocols: Vec<String> = parts
        .headers
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let Some((mut slot, reply_rx, events_rx)) = open_channel(&st, &conn, true) else {
        return too_many_channels();
    };
    let ch = slot.ch;
    let open = Control::Open {
        ch,
        kind: ChannelKind::Ws,
        method: None,
        path,
        query: parts.uri.query().map(str::to_string),
        headers: collect_headers(&parts.headers),
        subprotocols: (!subprotocols.is_empty()).then_some(subprotocols),
    };
    if conn.tx.send(TrunkOut::Control(open)).await.is_err() {
        return (StatusCode::BAD_GATEWAY, "tunnel agent disconnected").into_response();
    }
    slot.announced = true;
    let reply = match await_open_reply(&st, &mut slot, reply_rx).await {
        Ok(reply) => reply,
        Err(refusal) => return refusal.into_response(),
    };
    let subprotocol = match reply {
        Control::OpenOk { subprotocol, .. } => subprotocol,
        Control::OpenErr { error, .. } => {
            return (
                StatusCode::BAD_GATEWAY,
                format!("tunnel agent error: {error}"),
            )
                .into_response();
        }
        _ => {
            return (
                StatusCode::BAD_GATEWAY,
                "unexpected reply from tunnel agent",
            )
                .into_response();
        }
    };
    let upgrade = match subprotocol {
        Some(sp) => upgrade.protocols([sp]),
        None => upgrade,
    };
    let message_max = st.cfg.ws_message_max_bytes;
    // A failed upgrade drops the closure, and the slot with it.
    upgrade
        .max_message_size(message_max)
        .max_frame_size(message_max)
        .on_upgrade(move |socket| pump_public_ws(socket, slot, events_rx, message_max))
}

async fn pump_public_ws(
    socket: WebSocket,
    mut slot: ChannelSlot,
    mut events_rx: mpsc::Receiver<ChanEvent>,
    message_max: usize,
) {
    let conn = slot.conn.clone();
    let ch = slot.ch;
    let (mut sink, mut stream) = socket.split();
    loop {
        tokio::select! {
            event = events_rx.recv() => match event {
                Some(ChanEvent::Data { binary, payload }) => {
                    let msg = if binary {
                        Message::Binary(payload.into())
                    } else {
                        match String::from_utf8(payload) {
                            Ok(text) => Message::Text(text.into()),
                            Err(_) => break,
                        }
                    };
                    if sink.send(msg).await.is_err() {
                        break;
                    }
                }
                Some(ChanEvent::Close { code, reason }) => {
                    let _ = sink
                        .send(Message::Close(Some(CloseFrame {
                            code: code.unwrap_or(1000),
                            reason: reason.unwrap_or_default().into(),
                        })))
                        .await;
                    slot.settle();
                    break;
                }
                None => {
                    let _ = sink
                        .send(Message::Close(Some(CloseFrame {
                            code: 1012,
                            reason: "tunnel restarting".to_string().into(),
                        })))
                        .await;
                    slot.settle();
                    break;
                }
            },
            incoming = stream.next() => match incoming {
                Some(Ok(msg @ (Message::Text(_) | Message::Binary(_)))) => {
                    let (binary, payload) = match msg {
                        Message::Text(text) => (false, Bytes::from(text)),
                        Message::Binary(bytes) => (true, bytes),
                        _ => continue,
                    };
                    // The socket is not read while its message waits for
                    // room, which pushes back on the visitor as a full trunk
                    // queue does. The wait ends with the trunk.
                    let wanted = u32::try_from(payload.len().min(message_max)).unwrap_or(u32::MAX);
                    let room = if wanted == 0 {
                        None
                    } else {
                        tokio::select! {
                            room = conn.messages.clone().acquire_many_owned(wanted) => room.ok(),
                            () = conn.tx.closed() => break,
                        }
                    };
                    let frame = TrunkOut::Data {
                        ch,
                        binary,
                        payload,
                        _held: None,
                        _room: room,
                    };
                    if conn.tx.send(frame).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    let _ = conn.tx.try_send(TrunkOut::Control(Control::Close {
                        ch,
                        code: frame.as_ref().map(|f| f.code),
                        reason: frame
                            .filter(|f| !f.reason.is_empty())
                            .map(|f| f.reason.to_string()),
                    }));
                    slot.settle();
                    break;
                }
                Some(Ok(_)) => continue,
                Some(Err(_)) | None => break,
            },
        }
    }
    drop(slot);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_id_is_ten_lowercase_base32_chars() {
        for _ in 0..50 {
            let id = random_id();
            assert_eq!(id.len(), ID_LEN);
            assert!(id.bytes().all(|b| ID_ALPHABET.contains(&b)));
        }
        assert_ne!(random_id(), random_id());
    }

    #[test]
    fn random_key_is_32_hex_chars() {
        let key = random_key();
        assert_eq!(key.len(), 32);
        assert!(key.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn collect_headers_drops_ambient_credentials_and_keeps_a_bearer() {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT, "*/*".parse().unwrap());
        headers.insert(header::COOKIE, "session=example".parse().unwrap());
        headers.insert(header::AUTHORIZATION, "Basic ZXhhbXBsZQ==".parse().unwrap());
        assert_eq!(
            collect_headers(&headers),
            vec![("accept".to_string(), "*/*".to_string())]
        );
        headers.insert(header::AUTHORIZATION, "Bearer example".parse().unwrap());
        assert!(
            collect_headers(&headers)
                .contains(&("authorization".to_string(), "Bearer example".to_string()))
        );
    }

    #[test]
    fn token_comparison_matches_only_the_exact_token() {
        assert!(constant_time_eq("secret", "secret"));
        assert!(!constant_time_eq("secret", "secreT"));
        assert!(!constant_time_eq("secret", "secret2"));
    }

    #[test]
    fn cross_tunnel_response_headers_are_recognised() {
        for name in [
            "Set-Cookie",
            "service-worker-allowed",
            "Clear-Site-Data",
            "NEL",
            "Report-To",
            "Reporting-Endpoints",
            "Strict-Transport-Security",
            "Alt-Svc",
            "Accept-CH",
            "Critical-CH",
            "Origin-Agent-Cluster",
            "Set-Login",
        ] {
            assert!(is_cross_tunnel_response_header(name), "{name}");
        }
        assert!(!is_cross_tunnel_response_header("content-type"));
    }

    #[test]
    fn collect_headers_strips_hop_by_hop() {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT, "*/*".parse().unwrap());
        headers.insert(header::CONNECTION, "upgrade".parse().unwrap());
        headers.insert(header::UPGRADE, "websocket".parse().unwrap());
        headers.insert(header::SEC_WEBSOCKET_PROTOCOL, "rfc5".parse().unwrap());
        let collected = collect_headers(&headers);
        assert_eq!(collected, vec![("accept".to_string(), "*/*".to_string())]);
    }

    fn agent() -> AgentConn {
        AgentConn {
            tx: mpsc::channel(1).0,
            channels: Arc::new(Mutex::new(HashMap::new())),
            next_ch: Arc::new(AtomicU32::new(0)),
            buffered: ByteBudget::new(usize::MAX, None),
            messages: Arc::new(Semaphore::new(0)),
        }
    }

    #[test]
    fn a_share_counts_against_the_tunnel_and_the_relay_until_dropped() {
        let relay = ByteBudget::new(10, None);
        let one = ByteBudget::new(8, Some(relay.clone()));
        let two = ByteBudget::new(8, Some(relay.clone()));
        let mut first = Held::none(&one);
        assert!(first.grow_to(6));
        assert!(first.grow_to(4), "a smaller total keeps what is held");
        assert!(!first.grow_to(9), "past the tunnel's own limit");
        let mut second = Held::none(&two);
        assert!(!second.grow_to(5), "past the relay's limit");
        assert_eq!(
            two.used.load(Ordering::Relaxed),
            0,
            "a refusal takes nothing"
        );
        assert!(second.grow_to(4));
        assert_eq!(relay.used.load(Ordering::Relaxed), 10);
        drop(first);
        assert_eq!(one.used.load(Ordering::Relaxed), 0);
        assert_eq!(relay.used.load(Ordering::Relaxed), 4);
        assert!(second.grow_to(8));
        assert!(!Held::none(&one).grow_to(usize::MAX), "no overflow");
    }

    /// An agent whose trunk queue the test reads, on a relay with these limits.
    fn budgeted_agent(st: &AppState) -> (AgentConn, mpsc::Receiver<TrunkOut>) {
        let (tx, rx) = mpsc::channel(TRUNK_BUFFER);
        let conn = AgentConn {
            tx,
            channels: Arc::new(Mutex::new(HashMap::new())),
            next_ch: Arc::new(AtomicU32::new(0)),
            buffered: ByteBudget::new(st.cfg.tunnel_buffer_max_bytes, Some(st.buffered.clone())),
            messages: Arc::new(Semaphore::new(st.cfg.ws_message_max_bytes)),
        };
        (conn, rx)
    }

    fn upload(declared: Option<usize>, body: Body) -> Request {
        let mut request = Request::builder().method("POST").uri("/t/example/upload");
        if let Some(len) = declared {
            request = request.header(header::CONTENT_LENGTH, len);
        }
        request.body(body).unwrap()
    }

    fn chunked(chunks: &[&'static str]) -> Body {
        let chunks: Vec<_> = chunks.iter().map(|c| Ok::<_, std::io::Error>(*c)).collect();
        Body::from_stream(futures::stream::iter(chunks))
    }

    async fn status_of(st: &Arc<AppState>, conn: &AgentConn, request: Request) -> StatusCode {
        handle_public_http(st.clone(), conn.clone(), "/upload".into(), request)
            .await
            .status()
    }

    /// The body the relay queued for the agent, read up to its `End`.
    async fn queued_body(rx: &mut mpsc::Receiver<TrunkOut>) -> Vec<u8> {
        let mut body = Vec::new();
        loop {
            match rx.recv().await.unwrap() {
                TrunkOut::Control(Control::Open { .. }) => {}
                TrunkOut::Control(Control::End { .. }) => return body,
                TrunkOut::Data { payload, .. } => body.extend_from_slice(&payload),
                TrunkOut::Control(other) => panic!("unexpected {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn bodies_in_memory_are_bounded_per_tunnel_and_across_the_relay() {
        let st = Arc::new(AppState::new(Config {
            body_max_bytes: 8,
            tunnel_buffer_max_bytes: 8,
            total_buffer_max_bytes: 12,
            ..Config::default()
        }));
        let (one, mut one_rx) = budgeted_agent(&st);
        let (two, mut two_rx) = budgeted_agent(&st);

        // A body that has arrived in part holds a share for that part.
        let waiting = tokio::spawn(handle_public_http(
            st.clone(),
            one.clone(),
            "/upload".into(),
            upload(Some(8), stalled_after("abcdef")),
        ));
        while one.buffered.used.load(Ordering::Relaxed) != 6 {
            tokio::task::yield_now().await;
        }

        let refused = status_of(&st, &one, upload(Some(6), Body::from("abcdef"))).await;
        assert_eq!(
            refused,
            StatusCode::SERVICE_UNAVAILABLE,
            "the tunnel's limit"
        );
        assert!(one_rx.try_recv().is_err(), "the agent hears of neither");
        assert!(
            lock(&one.channels).len() == 1,
            "a refused request keeps no slot"
        );

        let across = status_of(&st, &two, upload(Some(8), Body::from("abcdefgh"))).await;
        assert_eq!(across, StatusCode::SERVICE_UNAVAILABLE, "the relay's limit");

        // Another tunnel still has room for a body that fits what is left.
        let relayed = tokio::spawn(handle_public_http(
            st.clone(),
            two.clone(),
            "/upload".into(),
            upload(Some(6), Body::from("abcdef")),
        ));
        assert_eq!(queued_body(&mut two_rx).await, b"abcdef");
        assert_eq!(
            two.buffered.used.load(Ordering::Relaxed),
            0,
            "written, so given back"
        );
        relayed.abort();

        // A request that goes away gives its share back.
        waiting.abort();
        let _ = waiting.await;
        assert_eq!(st.buffered.used.load(Ordering::Relaxed), 0);
        let relayed = tokio::spawn(handle_public_http(
            st.clone(),
            one.clone(),
            "/upload".into(),
            upload(Some(8), Body::from("abcdefgh")),
        ));
        assert_eq!(queued_body(&mut one_rx).await, b"abcdefgh");
        relayed.abort();
    }

    /// The response to a visitor who reads none of it yet, with its channel.
    async fn unread_response(
        st: &Arc<AppState>,
        conn: &AgentConn,
        rx: &mut mpsc::Receiver<TrunkOut>,
    ) -> (u32, Response) {
        let pending = tokio::spawn(handle_public_http(
            st.clone(),
            conn.clone(),
            "/file".into(),
            upload(None, Body::empty()),
        ));
        assert!(queued_body(rx).await.is_empty());
        let ch = *lock(&conn.channels).keys().next().unwrap();
        let ok = Control::OpenOk {
            ch,
            status: 200,
            headers: None,
            subprotocol: None,
        };
        handle_agent_control(conn, &ok.encode()).await;
        (ch, pending.await.unwrap())
    }

    async fn send_frames(conn: &AgentConn, ch: u32, frames: usize) {
        for _ in 0..frames {
            let frame = ChanEvent::Data {
                binary: true,
                payload: b"x".to_vec(),
            };
            route_event(conn, ch, frame).await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_end_of_a_response_takes_no_room_behind_unread_frames() {
        let st = Arc::new(AppState::new(Config::default()));
        let (conn, mut rx) = budgeted_agent(&st);
        let (ch, whole) = unread_response(&st, &conn, &mut rx).await;
        let began = Instant::now();
        send_frames(&conn, ch, CHANNEL_EVENT_BUFFER).await;
        handle_agent_control(&conn, &Control::End { ch }.encode()).await;
        assert_eq!(began.elapsed(), Duration::ZERO);
        assert!(lock(&conn.channels).is_empty());
        let body = axum::body::to_bytes(whole.into_body(), usize::MAX).await;
        assert_eq!(body.unwrap().len(), CHANNEL_EVENT_BUFFER);
    }

    #[tokio::test(start_paused = true)]
    async fn a_response_that_drops_a_frame_for_a_slow_visitor_fails() {
        let st = Arc::new(AppState::new(Config::default()));
        let (conn, mut rx) = budgeted_agent(&st);
        let (ch, cut) = unread_response(&st, &conn, &mut rx).await;
        send_frames(&conn, ch, CHANNEL_EVENT_BUFFER + 1).await;
        handle_agent_control(&conn, &Control::End { ch }.encode()).await;
        let body = axum::body::to_bytes(cut.into_body(), usize::MAX).await;
        assert!(body.is_err());
    }

    /// A body whose first bytes arrive and whose rest never does.
    fn stalled_after(first: &'static str) -> Body {
        Body::from_stream(
            futures::stream::once(async move { Ok::<_, std::io::Error>(first) })
                .chain(futures::stream::pending()),
        )
    }

    #[tokio::test]
    async fn a_declared_body_that_has_not_arrived_holds_no_share() {
        let st = Arc::new(AppState::new(Config {
            body_max_bytes: 8,
            tunnel_buffer_max_bytes: 8,
            total_buffer_max_bytes: 8,
            ..Config::default()
        }));
        let (conn, mut rx) = budgeted_agent(&st);
        let waiting: Vec<_> = (0..4)
            .map(|_| {
                tokio::spawn(handle_public_http(
                    st.clone(),
                    conn.clone(),
                    "/upload".into(),
                    upload(
                        Some(8),
                        Body::from_stream(
                            futures::stream::pending::<Result<Bytes, std::io::Error>>(),
                        ),
                    ),
                ))
            })
            .collect();
        while lock(&conn.channels).len() != 4 {
            tokio::task::yield_now().await;
        }
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        assert_eq!(conn.buffered.used.load(Ordering::Relaxed), 0);

        // The whole budget is still there for a body that does arrive.
        let relayed = tokio::spawn(handle_public_http(
            st.clone(),
            conn.clone(),
            "/upload".into(),
            upload(Some(8), Body::from("abcdefgh")),
        ));
        assert_eq!(queued_body(&mut rx).await, b"abcdefgh");
        relayed.abort();
        for request in waiting {
            request.abort();
        }
    }

    /// A relay on a local port, whose state the test reads.
    async fn serve(cfg: Config) -> (Arc<AppState>, std::net::SocketAddr) {
        let st = Arc::new(AppState::new(cfg));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = router(st.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (st, addr)
    }

    type TestSocket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;
    use tokio_tungstenite::tungstenite::Message as TestMessage;

    /// The agent's next message that is not a ping.
    async fn from_relay(trunk: &mut TestSocket) -> TestMessage {
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(30), trunk.next())
                .await
                .expect("timed out waiting for the relay")
                .expect("trunk ended")
                .expect("trunk error");
            match &msg {
                TestMessage::Text(text) if Control::decode(text) == Some(Control::Ping) => {}
                TestMessage::Ping(_) | TestMessage::Pong(_) => {}
                _ => return msg,
            }
        }
    }

    #[tokio::test]
    async fn an_open_websocket_keeps_relaying_while_uploads_fill_the_body_budget() {
        let (st, addr) = serve(Config {
            allow_anonymous: true,
            body_max_bytes: 8,
            tunnel_buffer_max_bytes: 8,
            total_buffer_max_bytes: 8,
            ws_message_max_bytes: 8,
            ..Config::default()
        })
        .await;
        let (mut trunk, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/t/_connect"))
            .await
            .unwrap();
        let hello = Control::Hello {
            token: None,
            resume: None,
            agent: "test-agent/0".into(),
        };
        trunk
            .send(TestMessage::Text(hello.encode().into()))
            .await
            .unwrap();
        let id = match from_relay(&mut trunk).await {
            TestMessage::Text(text) => match Control::decode(&text) {
                Some(Control::Welcome { id, .. }) => id,
                other => panic!("expected welcome, got {other:?}"),
            },
            other => panic!("expected welcome, got {other:?}"),
        };
        let visitor = tokio::spawn(tokio_tungstenite::connect_async(format!(
            "ws://{addr}/t/{id}/mini-comms/room-1"
        )));
        let ch = match from_relay(&mut trunk).await {
            TestMessage::Text(text) => match Control::decode(&text) {
                Some(Control::Open { ch, .. }) => ch,
                other => panic!("expected open, got {other:?}"),
            },
            other => panic!("expected open, got {other:?}"),
        };
        let ok = Control::OpenOk {
            ch,
            status: 101,
            headers: None,
            subprotocol: None,
        };
        trunk
            .send(TestMessage::Text(ok.encode().into()))
            .await
            .unwrap();
        let (mut visitor, _) = visitor.await.unwrap().unwrap();

        // An upload that arrives and never ends fills the tunnel's budget.
        let conn = lock(&st.agents)[&id].conn.clone().unwrap();
        let stalled = tokio::spawn(handle_public_http(
            st.clone(),
            conn.clone(),
            "/upload".into(),
            upload(None, stalled_after("abcdefgh")),
        ));
        while conn.buffered.used.load(Ordering::Relaxed) != 8 {
            tokio::task::yield_now().await;
        }
        let refused = status_of(&st, &conn, upload(Some(8), Body::from("abcdefgh"))).await;
        assert_eq!(refused, StatusCode::SERVICE_UNAVAILABLE);

        // The socket's messages still reach the agent, full-size ones too.
        for round in 0..3u8 {
            visitor
                .send(TestMessage::Binary(vec![round; 8].into()))
                .await
                .unwrap();
            match from_relay(&mut trunk).await {
                TestMessage::Binary(bytes) => {
                    let frame = protocol::decode_data(&bytes).unwrap();
                    assert_eq!((frame.ch, frame.payload), (ch, vec![round; 8]));
                }
                other => panic!("expected the message, got {other:?}"),
            }
        }
        assert_eq!(conn.buffered.used.load(Ordering::Relaxed), 8);
        stalled.abort();
    }

    #[tokio::test]
    async fn a_body_of_undeclared_length_is_bounded_as_it_arrives() {
        let st = Arc::new(AppState::new(Config {
            body_max_bytes: 8,
            tunnel_buffer_max_bytes: 8,
            total_buffer_max_bytes: 8,
            ..Config::default()
        }));
        let (conn, mut rx) = budgeted_agent(&st);
        let over = status_of(&st, &conn, upload(None, chunked(&["abcd", "efgh", "i"]))).await;
        assert_eq!(over, StatusCode::PAYLOAD_TOO_LARGE);

        let mut other = Held::none(&conn.buffered);
        assert!(other.grow_to(4));
        let full = status_of(&st, &conn, upload(None, chunked(&["abcd", "e"]))).await;
        assert_eq!(full, StatusCode::SERVICE_UNAVAILABLE);
        assert!(rx.try_recv().is_err(), "the agent hears of neither");
        assert_eq!(conn.buffered.used.load(Ordering::Relaxed), 4);
        drop(other);

        let relayed = tokio::spawn(handle_public_http(
            st.clone(),
            conn.clone(),
            "/upload".into(),
            upload(None, chunked(&["abcd", "efgh"])),
        ));
        assert_eq!(queued_body(&mut rx).await, b"abcdefgh");
        assert_eq!(st.buffered.used.load(Ordering::Relaxed), 0);
        relayed.abort();
    }

    #[test]
    fn at_the_agent_cap_any_grace_held_allowed_id_is_reused() {
        let st = Arc::new(AppState::new(Config {
            allow_ids: vec!["a".into(), "b".into()],
            max_agents: 1,
            allow_anonymous: true,
            ..Config::default()
        }));
        lock(&st.agents).insert(
            "b".into(),
            AgentEntry {
                resume_key: random_key(),
                epoch: 0,
                conn: None,
            },
        );
        let (id, _, _) = register(&st, agent(), None).unwrap();
        assert_eq!(id, "b", "the free id that adds no entry is the one taken");
        assert_eq!(
            register(&st, agent(), None).unwrap_err(),
            "tunnel capacity reached"
        );
    }
}
