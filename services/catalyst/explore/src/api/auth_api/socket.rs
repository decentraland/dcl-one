use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Router};
use chrono::{DateTime, Utc};
use dashmap::DashMap;
use serde::Deserialize;
use serde_json::{Value, json};
use socketioxide::SocketIo;
use socketioxide::extract::{AckSender, SocketRef, TryData};
use tokio_util::sync::CancellationToken;

use super::{
    AppState, CreateRequestBody, CreateRequestResponse, DEFAULT_BODY_SIZE_BYTES,
    HttpOutcomeMessage, RateLimitDecision, Receipt, ReceiptOutcome, RelayJson, acknowledge_receipt,
    claim_outcome, create_request, get_request_v2, naive, now_micros, post_request_validation,
    receipt_hash, submit_outcome,
};
use crate::jobs::Jobs;
use crate::shared::cors::{decentraland_cors, is_decentraland_origin};

const SESSIONS: dcl_metrics::CounterFamily<0> = dcl_metrics::CounterFamily::new(
    "dcl_auth_socketio_sessions_total",
    "Auth Socket.IO namespace sessions opened.",
    None,
    &[],
);
const EVENTS: dcl_metrics::CounterFamily<1> = dcl_metrics::CounterFamily::new(
    "dcl_auth_socketio_events_total",
    "Inbound auth Socket.IO events handled.",
    None,
    &["event"],
);

/// Socket.IO exposes namespace and application callbacks for both Engine.IO
/// polling and WebSocket clients.
pub const SOCKET_FAMILIES: &[dcl_metrics::Descriptor] = &[SESSIONS.descriptor, EVENTS.descriptor];

const PATH: &str = "/auth-api/socket.io/";
const PUSH_INTERVAL: Duration = Duration::from_millis(500);
const IDLE_CHECK: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(crate) struct SocketBindings {
    bindings: DashMap<String, Binding>,
    bound: std::sync::Arc<tokio::sync::Notify>,
}

struct Binding {
    socket: SocketRef,
    expiration: DateTime<Utc>,
    resume_hash: Option<[u8; 32]>,
    validation_sent: bool,
}

impl SocketBindings {
    /// Only the creator and a socket proving possession of its receipt may bind.
    fn bind(
        &self,
        id: String,
        socket: SocketRef,
        expiration: DateTime<Utc>,
        resume_hash: Option<[u8; 32]>,
    ) {
        use dashmap::mapref::entry::Entry;
        let binding = Binding {
            socket,
            expiration,
            resume_hash,
            validation_sent: false,
        };
        match self.bindings.entry(id) {
            Entry::Occupied(mut current) => {
                // Periodic resume on a live socket needs neither another
                // validation prompt nor an early observer wakeup.
                if current.get().socket.id == binding.socket.id {
                    return;
                }
                current.insert(binding);
            }
            Entry::Vacant(entry) => {
                entry.insert(binding);
            }
        }
        self.bound.notify_one();
    }

    pub(crate) fn spawn(&self, state: &AppState, jobs: &Jobs) {
        let state = std::sync::Arc::downgrade(state);
        let cancel = jobs.root_token();
        jobs.watch_local_activity(
            crate::shared::notifications::wake::AUTH_OUTCOMES,
            self.bound.clone(),
            PUSH_INTERVAL,
            IDLE_CHECK,
            move || {
                let state = state.clone();
                let cancel = cancel.clone();
                async move {
                    if let Some(app) = state.upgrade()
                        && !app.auth_sockets.bindings.is_empty()
                    {
                        app.auth_sockets.push(&app, &cancel).await?;
                        return Ok(!app.auth_sockets.bindings.is_empty());
                    }
                    Ok(false)
                }
            },
        );
    }

    async fn push(&self, state: &AppState, cancel: &CancellationToken) -> sqlx::Result<()> {
        let now = now_micros();
        self.bindings
            .retain(|_, binding| binding.expiration >= now && binding.socket.connected());
        let ids: Vec<_> = self
            .bindings
            .iter()
            .map(|entry| (entry.key().clone(), !entry.validation_sent))
            .collect();
        if ids.is_empty() {
            return Ok(());
        }
        for page in ids.chunks(256) {
            let (ids, validation): (Vec<_>, Vec<_>) = page
                .iter()
                .map(|(id, wanted)| (id.as_str(), *wanted))
                .unzip();
            let read = sqlx::query_as::<_, (String, i16, bool, String)>(
                "SELECT request_id, code, requires_validation, status
                 FROM explore_api.auth_requests
                 JOIN unnest($1::text[], $3::boolean[]) AS bound(id, wants_validation) ON request_id=bound.id
                 WHERE expiration >= $2
                   AND ((requires_validation AND bound.wants_validation) OR status <> 'pending')",
            )
            .bind(&ids)
            .bind(naive(now))
            .bind(validation)
            .fetch_all(&state.pool);
            let Some(ready) = cancel.run_until_cancelled(read).await else {
                return Ok(());
            };

            for (id, code, needs_validation, status) in ready? {
                if cancel.is_cancelled() {
                    return Ok(());
                }
                if status == "fulfilled" {
                    self.bindings.remove(&id);
                    continue;
                }
                let Some(mut binding) = self.bindings.get_mut(&id) else {
                    continue;
                };
                if needs_validation && !binding.validation_sent {
                    binding.validation_sent = binding
                        .socket
                        .emit(
                            "request-validation-status",
                            &json!({ "requestId": id, "code": code }),
                        )
                        .is_ok();
                }
                if status == "signed" {
                    let socket = binding.socket.clone();
                    let hash = binding.resume_hash;
                    drop(binding);
                    if let Err(error) = self
                        .deliver_outcome(state, &id, &socket, hash, cancel)
                        .await
                    {
                        tracing::warn!(%error, "auth relay socket outcome delivery failed");
                    }
                }
            }
        }
        Ok(())
    }

    async fn deliver_outcome(
        &self,
        state: &AppState,
        id: &str,
        socket: &SocketRef,
        resume_hash: Option<[u8; 32]>,
        cancel: &CancellationToken,
    ) -> sqlx::Result<()> {
        // Before emit, dropping an uncommitted claim rolls it back. Once
        // queued, finish the commit even if shutdown has started.
        let Some(tx) = cancel.run_until_cancelled(state.pool.begin()).await else {
            return Ok(());
        };
        let mut tx = tx?;
        let Some(outcome) = cancel
            .run_until_cancelled(async {
                match resume_hash {
                    None => claim_outcome(&mut *tx, id, now_micros()).await,
                    Some(hash) => {
                        match super::read_receipt(&mut tx, id, &hash, now_micros()).await? {
                            ReceiptOutcome::Signed(outcome) => Ok(Some(outcome)),
                            ReceiptOutcome::Pending | ReceiptOutcome::NotFound => Ok(None),
                        }
                    }
                }
            })
            .await
        else {
            return Ok(());
        };
        if let Some(outcome) = outcome? {
            let outcome: Value =
                serde_json::from_str(&outcome).map_err(|err| sqlx::Error::Decode(Box::new(err)))?;
            if socket.emit("outcome", &outcome).is_err() {
                // A failed enqueue leaves the outcome available to HTTP polling.
                return tx.rollback().await;
            }
        }

        // An enqueued outcome must not be sent again on this socket if commit fails.
        self.bindings
            .remove_if(id, |_, current| current.socket.id == socket.id);
        tx.commit().await
    }
}

async fn check_origin(req: Request, next: Next) -> Response {
    let desktop_websocket = req
        .headers()
        .get(header::UPGRADE)
        .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"));
    if req.headers().get(header::ORIGIN).is_some_and(|origin| {
        !origin.to_str().is_ok_and(|value| {
            is_decentraland_origin(value) || (value == "null" && desktop_websocket)
        })
    }) {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(req).await
}

pub(crate) fn router(state: AppState) -> Router {
    let (service, io) = SocketIo::builder()
        .req_path("/auth-api/socket.io")
        .max_payload(DEFAULT_BODY_SIZE_BYTES as u64)
        .ws_max_frame_size(DEFAULT_BODY_SIZE_BYTES)
        .build_svc();
    io.ns("/", move |socket: SocketRef| {
        let state = state.clone();
        async move { register(socket, state) }
    });
    Router::new()
        .route_service(PATH, service.clone())
        .route_service("/auth-api/socket.io", service)
        .layer(middleware::from_fn(check_origin))
        .layer(middleware::from_fn(decentraland_cors))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestId {
    request_id: uuid::Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SocketOutcome {
    request_id: uuid::Uuid,
    #[serde(flatten)]
    outcome: HttpOutcomeMessage,
}

async fn ack_response(ack: AckSender, response: Response) {
    let _ = ack.send(&json_response(response).await);
}

async fn json_response(response: Response) -> Value {
    let success = response.status().is_success();
    let bytes = axum::body::to_bytes(response.into_body(), 2 * DEFAULT_BODY_SIZE_BYTES).await;
    match bytes {
        Ok(bytes) if success && bytes.is_empty() => json!({}),
        Ok(bytes) => serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "error": "Internal server error" })),
        Err(_) => json!({ "error": "Internal server error" }),
    }
}

fn metadata(socket: &SocketRef) -> (Option<Extension<ConnectInfo<SocketAddr>>>, HeaderMap) {
    let parts = socket.req_parts();
    (
        parts.extensions.get().copied().map(Extension),
        parts.headers.clone(),
    )
}

/// The client source of the socket's connecting request, for the node's
/// budget of contract-wallet checks (`eip1654_budget`): socketioxide runs each
/// event outside that request's scope, so an event's checks are charged to it
/// here.
fn client_source(
    state: &AppState,
    peer: Option<&Extension<ConnectInfo<SocketAddr>>>,
    headers: &HeaderMap,
) -> Option<String> {
    crate::shared::client_ip::distinct_client_ip(
        headers,
        peer.map(|Extension(ConnectInfo(peer))| *peer),
        &state.settings.trusted_proxy_cidrs,
    )
}

fn receipt_throttled(ack: AckSender) {
    let _ = ack.send(&json!({"error":"Too many receipt events","retryAfter":2}));
}

fn bad_message(ack: AckSender) {
    let _ = ack.send(&json!({ "error": "Invalid request body" }));
}

fn register(socket: SocketRef, state: AppState) {
    SESSIONS.handle([]).increment(1);
    let create_state = state.clone();
    socket.on(
        "request",
        move |socket: SocketRef, TryData(body): TryData<CreateRequestBody>, ack: AckSender| {
            let state = create_state.clone();
            async move {
                EVENTS.handle(["request"]).increment(1);
                let Ok(body) = body else {
                    return bad_message(ack);
                };
                let (peer, headers) = metadata(&socket);
                let source = client_source(&state, peer.as_ref(), &headers);
                let response = crate::shared::eip1654_budget::with_source(source, async {
                    crate::shared::eip1654_budget::debug_assert_scoped("the auth socket's request");
                    create_request(
                        State(state.clone()),
                        peer,
                        headers,
                        socket.req_parts().uri.clone(),
                        RelayJson(body),
                    )
                    .await
                })
                .await;
                if response.status() != StatusCode::CREATED {
                    return ack_response(ack, response).await;
                }
                let body = json_response(response).await;
                if let Ok(created) = serde_json::from_value::<CreateRequestResponse>(body.clone())
                    && ack.send(&body).is_ok()
                    && socket.connected()
                {
                    state.auth_sockets.bind(
                        created.request_id,
                        socket,
                        created.expiration,
                        created.resume_token.as_deref().map(receipt_hash),
                    );
                }
            }
        },
    );

    let resume_state = state.clone();
    socket.on(
        "resume",
        move |socket: SocketRef, TryData(data): TryData<Receipt>, ack: AckSender| {
            let state = resume_state.clone();
            async move {
                EVENTS.handle(["resume"]).increment(1);
                let Ok(Receipt {
                    request_id: Some(id),
                    resume_token,
                }) = data
                else {
                    return bad_message(ack);
                };
                if state.receipt_limits.socket.check(socket.id.as_str()) == RateLimitDecision::Deny
                {
                    return receipt_throttled(ack);
                }
                let id = id.to_string();
                let hash = resume_token.0;
                match super::receipt_expiry(&state, &id, &hash).await {
                    Ok(Some(expiration)) if socket.connected() => {
                        state
                            .auth_sockets
                            .bind(id, socket, expiration.and_utc(), Some(hash));
                        let _ = ack.send(&json!({"resumed": true}));
                    }
                    Ok(_) => {
                        let _ = ack.send(&json!({"resumed": false}));
                    }
                    Err(err) => {
                        ack_response(
                            ack,
                            super::internal_error("auth-api: rebinding request", err),
                        )
                        .await
                    }
                }
            }
        },
    );

    let acknowledge_state = state.clone();
    socket.on(
        "acknowledge",
        move |socket: SocketRef, TryData(data): TryData<Receipt>, ack: AckSender| {
            let state = acknowledge_state.clone();
            async move {
                EVENTS.handle(["acknowledge"]).increment(1);
                let Ok(Receipt {
                    request_id: Some(id),
                    resume_token,
                }) = data
                else {
                    return bad_message(ack);
                };
                if state.receipt_limits.socket.check(socket.id.as_str()) == RateLimitDecision::Deny
                {
                    return receipt_throttled(ack);
                }
                ack_response(
                    ack,
                    acknowledge_receipt(&state, &id.to_string(), &resume_token.0).await,
                )
                .await;
            }
        },
    );

    let recover_state = state.clone();
    socket.on(
        "recover",
        move |TryData(data): TryData<RequestId>, ack: AckSender| {
            let state = recover_state.clone();
            async move {
                EVENTS.handle(["recover"]).increment(1);
                let Ok(data) = data else {
                    return bad_message(ack);
                };
                ack_response(
                    ack,
                    get_request_v2(State(state), Path(data.request_id.to_string())).await,
                )
                .await;
            }
        },
    );

    let validation_state = state.clone();
    socket.on(
        "request-validation-status",
        move |TryData(data): TryData<RequestId>, ack: AckSender| {
            let state = validation_state.clone();
            async move {
                EVENTS.handle(["request-validation-status"]).increment(1);
                let Ok(data) = data else {
                    return bad_message(ack);
                };
                ack_response(
                    ack,
                    post_request_validation(State(state), Path(data.request_id.to_string())).await,
                )
                .await;
            }
        },
    );

    socket.on(
        "outcome",
        move |socket: SocketRef, TryData(data): TryData<SocketOutcome>, ack: AckSender| {
            let state = state.clone();
            async move {
                EVENTS.handle(["outcome"]).increment(1);
                let Ok(data) = data else {
                    return bad_message(ack);
                };
                let (peer, headers) = metadata(&socket);
                let source = client_source(&state, peer.as_ref(), &headers);
                let response = crate::shared::eip1654_budget::with_source(source, async {
                    crate::shared::eip1654_budget::debug_assert_scoped("the auth socket's outcome");
                    submit_outcome(
                        State(state),
                        peer,
                        headers,
                        Path(data.request_id.to_string()),
                        RelayJson(data.outcome),
                    )
                    .await
                })
                .await;
                ack_response(ack, response).await;
            }
        },
    );
}
