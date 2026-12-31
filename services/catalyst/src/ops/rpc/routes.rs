//! The relay's public routes: `POST /{network}` (one request or a batch),
//! `GET /{network}` as the WebSocket upgrade (each text frame one payload,
//! answered in order on the same socket), `GET /health`, and `GET /`, the
//! networks index the old nginx vhost answered statically.
//!
//! While the relay holds all the request bytes it may, a `POST` is a 503 with
//! `Retry-After`, or a 429 while it holds all it may for that client; a payload
//! on a socket gets a JSON-RPC error and the socket stays open. While it holds
//! all it may for one upstream, a request for that one gets the JSON-RPC error
//! over HTTP too. A `POST` whose body does not arrive in time is a 408, and a
//! socket without a request for `State::socket_idle`, or that takes longer than
//! `State::socket_send` to read an answer, is closed.

use std::time::Duration;

use axum::body::HttpBody;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, FromRequest, Path, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use tokio::time::timeout;

use super::clients::Client;
use super::{Shared, relay};

/// The most open sockets. The Explorer opens one for each running scene that
/// reads the chain.
pub const MAX_SOCKETS: usize = 2048;

/// The most of them one client holds (`clients::Client`): many players can
/// share an address.
pub const MAX_SOCKETS_PER_ADDRESS: u32 = 256;

/// How long a `POST` may take to send its body, which holds its bytes from the
/// start. The gateway sends a request on once it has read all of it.
const BODY_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a socket may stay open without a request, the time after which the
/// gateway closes one that is silent. The Explorer opens it again by itself.
pub(super) const SOCKET_IDLE: Duration = Duration::from_mins(10);

/// How long a socket may take to read an answer.
pub(super) const SOCKET_SEND: Duration = Duration::from_mins(1);

/// How long the close of an idle socket may take to send.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/", get(index))
        .route("/health", get(|| async { "ok" }))
        .route(
            "/{network}",
            post(http_rpc)
                .get(ws_upgrade)
                .layer(DefaultBodyLimit::max(relay::MAX_REQUEST_BYTES)),
        )
}

/// `{"mainnet": "<public_base>/mainnet", ...}` for every configured network.
async fn index(State(state): State<Shared>) -> Response {
    let base = &state.settings.public_base;
    let networks: Map<String, Value> = state
        .upstreams_snapshot()
        .keys()
        .map(|n| (n.clone(), Value::String(format!("{base}/{n}"))))
        .collect();
    Json(Value::Object(networks)).into_response()
}

/// The refusal of a caller whose request was not read, so its id is not known.
fn busy(status: StatusCode) -> Response {
    let body = Json(relay::busy(RawValue::NULL));
    (status, [(header::RETRY_AFTER, "1")], body).into_response()
}

async fn http_rpc(
    Path(network): Path<String>,
    State(state): State<Shared>,
    request: Request,
) -> Response {
    // A body that does not say its size counts as the largest.
    let size = request.body().size_hint().upper().unwrap_or(u64::MAX);
    let _held = match state.hold(Client::of(request.headers()), size) {
        Ok(held) => held,
        Err(refusal) => return busy(refusal),
    };
    let body = Json::<Box<RawValue>>::from_request(request, &());
    match timeout(BODY_TIMEOUT, body).await {
        Ok(Ok(Json(payload))) => {
            Json(relay::handle_payload(&state, &network, &payload, size).await).into_response()
        }
        Ok(Err(refusal)) => refusal.into_response(),
        Err(_) => (StatusCode::REQUEST_TIMEOUT, "The body took too long").into_response(),
    }
}

async fn ws_upgrade(
    Path(network): Path<String>,
    State(state): State<Shared>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let client = Client::of(&headers);
    let Some(share) = state.client_sockets.take(client, 1) else {
        dcl_metrics::ws::rejected("rpc_relay", "rate_limited");
        return busy(StatusCode::TOO_MANY_REQUESTS);
    };
    let Ok(open) = state.sockets.clone().try_acquire_owned() else {
        dcl_metrics::ws::rejected("rpc_relay", "capacity");
        return busy(StatusCode::SERVICE_UNAVAILABLE);
    };
    ws.read_buffer_size(crate::shared::rpc::ws::READ_BUFFER_BYTES)
        .max_message_size(relay::MAX_REQUEST_BYTES)
        .max_frame_size(relay::MAX_REQUEST_BYTES)
        .on_upgrade(move |socket| async move {
            handle_socket(socket, state, network, client).await;
            drop((open, share));
        })
}

/// The answer to one message. The message and what it holds of the relay's
/// bytes are let go once the answer is ready.
async fn answer(state: &Shared, network: &str, client: Client, text: Utf8Bytes) -> Value {
    let payload = match serde_json::from_str::<&RawValue>(&text) {
        Ok(payload) => payload,
        Err(e) => return relay::parse_error(&e),
    };
    let size = text.len() as u64;
    let Ok(_held) = state.hold(client, size) else {
        return relay::busy(payload);
    };
    relay::handle_payload(state, network, payload, size).await
}

type Socket = dcl_metrics::ws::Socket<WebSocket>;

/// The next request on a socket, whose pings are answered meanwhile; `None`
/// once it has ended.
async fn next_request(socket: &mut Socket) -> Option<Utf8Bytes> {
    while let Some(Ok(message)) = socket.next().await {
        match message {
            Message::Text(request) => return Some(request),
            Message::Ping(ping) => socket.send(Message::Pong(ping)).await.ok()?,
            Message::Close(_) => return None,
            _ => {}
        }
    }
    None
}

/// The idle time runs from an answer to the next request, whatever pings come
/// between.
async fn handle_socket(socket: WebSocket, state: Shared, network: String, client: Client) {
    let mut socket = Socket::new(socket, "rpc_relay");
    loop {
        let request = match timeout(state.socket_idle, next_request(&mut socket)).await {
            Ok(Some(request)) => request,
            Ok(None) => return,
            Err(_) => {
                let _ = timeout(CLOSE_TIMEOUT, socket.send(Message::Close(None))).await;
                return;
            }
        };
        let answer = answer(&state, &network, client, request).await;
        let answer = Message::Text(answer.to_string().into());
        let Ok(Ok(())) = timeout(state.socket_send, socket.send(answer)).await else {
            return;
        };
    }
}

#[cfg(test)]
mod tests {
    use std::future::IntoFuture;

    use axum::body::Body;
    use axum::http::{Request, header};
    use serde_json::json;
    use tower::ServiceExt;

    use super::*;
    use crate::ops::rpc::relay::tests::{mock_upstream, test_state};
    use crate::ops::rpc::{Settings, State as RpcState};

    async fn call(
        app: &Router,
        method: &str,
        path: &str,
        bearer: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder().method(method).uri(path);
        if let Some(b) = bearer {
            req = req.header(header::AUTHORIZATION, format!("Bearer {b}"));
        }
        let body = match body {
            Some(v) => {
                req = req.header(header::CONTENT_TYPE, "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or(Value::String(String::from_utf8_lossy(&bytes).into()))
        };
        (status, value)
    }

    #[tokio::test]
    async fn post_relays_and_the_index_lists_the_networks() {
        let (url, upstream) = mock_upstream(true).await;
        let app = crate::ops::rpc::router(test_state(&[("polygon", &url), ("mainnet", &url)]));
        let (status, out) = call(
            &app,
            "POST",
            "/polygon",
            None,
            Some(json!({"jsonrpc": "2.0", "id": 1, "method": "net_version"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(out["result"], json!("137"));
        assert_eq!(upstream.posts.load(std::sync::atomic::Ordering::SeqCst), 1);
        let (status, out) = call(
            &app,
            "POST",
            "/polygon",
            None,
            Some(json!({"id": 2, "method": "eth_sendRawTransaction", "params": ["0x"]})),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "a refused method is a JSON-RPC error, not an HTTP one"
        );
        assert_eq!(out["error"]["code"], json!(-32601));
        let (status, out) = call(&app, "GET", "/", None, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            out,
            json!({"mainnet": "http://localhost/rpc/mainnet", "polygon": "http://localhost/rpc/polygon"})
        );
        assert_eq!(
            call(&app, "GET", "/health", None, None).await,
            (StatusCode::OK, Value::String("ok".into()))
        );
    }

    /// The size of the Shop's read of 1,500 parcels of an Estate
    /// (`library/shop/land/estate.ts`).
    const ESTATE_READ_BYTES: usize = 673_100;

    fn post_of(body: impl Into<Body>) -> Request<Body> {
        Request::post("/polygon")
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.into())
            .unwrap()
    }

    /// The same from a client address.
    fn post_from(address: &'static str, network: &str, body: impl Into<Body>) -> Request<Body> {
        let mut request = post_of(body);
        *request.uri_mut() = format!("/{network}").parse().unwrap();
        request.headers_mut().extend(headers_of(address));
        request
    }

    fn headers_of(address: &'static str) -> HeaderMap {
        let address = axum::http::HeaderValue::from_static(address);
        HeaderMap::from_iter([(header::HeaderName::from_static("x-real-ip"), address)])
    }

    async fn serve(state: &Shared) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, crate::ops::rpc::router(state.clone())).into_future());
        addr
    }

    type Ws = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    /// A socket from a client address, or the status of its refusal.
    async fn connect(relay: std::net::SocketAddr, address: &'static str) -> Result<Ws, StatusCode> {
        use tokio_tungstenite::tungstenite::{Error, client::IntoClientRequest};

        let mut request = format!("ws://{relay}/polygon")
            .into_client_request()
            .unwrap();
        request.headers_mut().extend(headers_of(address));
        match tokio_tungstenite::connect_async(request).await {
            Ok((ws, _)) => Ok(ws),
            Err(Error::Http(response)) => Err(response.status()),
            Err(error) => panic!("{error}"),
        }
    }

    async fn ask(ws: &mut Ws, request: &Value) -> Value {
        let text = tokio_tungstenite::tungstenite::Message::text(request.to_string());
        ws.send(text).await.unwrap();
        let reply = ws.next().await.unwrap().unwrap();
        serde_json::from_str(reply.to_text().unwrap()).unwrap()
    }

    fn call_of(bytes: usize) -> String {
        let text = |data: &str| {
            json!({"id": 1, "method": "eth_call", "params": [{"to": "0x1", "data": data}, "latest"]})
                .to_string()
        };
        let data = "0".repeat(bytes - text("").len());
        text(&data)
    }

    #[tokio::test]
    async fn an_estate_read_is_relayed_and_a_body_over_the_limit_is_refused() {
        let (url, upstream) = mock_upstream(true).await;
        let app = crate::ops::rpc::router(test_state(&[("polygon", &url)]));
        for (bytes, status) in [
            (ESTATE_READ_BYTES, StatusCode::OK),
            (relay::MAX_REQUEST_BYTES, StatusCode::OK),
            (relay::MAX_REQUEST_BYTES + 1, StatusCode::PAYLOAD_TOO_LARGE),
        ] {
            let body = call_of(bytes);
            assert_eq!(body.len(), bytes);
            let response = app.clone().oneshot(post_of(body.clone())).await.unwrap();
            assert_eq!(response.status(), status, "{bytes}");
            if status == StatusCode::OK {
                let sent = upstream.payloads.lock().unwrap().pop().unwrap();
                assert!(sent == serde_json::from_str::<Value>(&body).unwrap());
            }
        }
        assert_eq!(upstream.posts.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn the_largest_estate_is_read_at_once_from_one_address() {
        let (url, _upstream) = mock_upstream(true).await;
        let app = crate::ops::rpc::router(test_state(&[("polygon", &url)]));
        // 1,500 of its 9,559 parcels in each request, and the rest in the last.
        let mut reads = vec![ESTATE_READ_BYTES; 6];
        reads.push(ESTATE_READ_BYTES * 559 / 1_500);
        let answers = futures::future::join_all(reads.into_iter().map(|bytes| {
            let read = post_from("203.0.113.7", "polygon", call_of(bytes));
            app.clone().oneshot(read)
        }));
        for answer in answers.await {
            assert_eq!(answer.unwrap().status(), StatusCode::OK);
        }
    }

    /// One client asks for more than the relay, and each upstream, may hold;
    /// another one is answered by the same upstreams.
    #[tokio::test]
    async fn a_client_at_its_share_leaves_the_others_answered() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        const NETWORKS: [&str; 4] = ["polygon", "mainnet", "sepolia", "amoy"];
        let waiting = std::sync::Arc::new(AtomicUsize::new(0));
        let mut upstreams = Vec::new();
        for network in NETWORKS {
            let waiting = waiting.clone();
            let slow = Router::new().route(
                "/",
                post(async move |Json(request): Json<Value>| {
                    if request["method"] == "eth_call" {
                        waiting.fetch_add(1, Ordering::SeqCst);
                        std::future::pending::<()>().await;
                    }
                    Json(json!({"id": request["id"], "result": "0x1"}))
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            upstreams.push((
                network,
                format!("http://{}/", listener.local_addr().unwrap()),
            ));
            tokio::spawn(
                axum::serve(listener, slow.layer(DefaultBodyLimit::disable())).into_future(),
            );
        }
        let upstreams: Vec<_> = upstreams.iter().map(|(n, u)| (*n, u.as_str())).collect();
        let state = test_state(&upstreams);
        let app = crate::ops::rpc::router(state.clone());
        let relay = serve(&state).await;

        let (full, other) = ("203.0.113.7", "203.0.113.8");
        let largest = axum::body::Bytes::from(call_of(relay::MAX_REQUEST_BYTES));
        let mut asked = tokio::task::JoinSet::new();
        for network in NETWORKS {
            for i in 0..=relay::MAX_UPSTREAM_HELD_BYTES / relay::MAX_REQUEST_BYTES {
                if i % 2 == 0 {
                    let post = post_from(full, network, largest.clone());
                    let asking = app.clone().oneshot(post);
                    asked.spawn(async move { drop(asking.await) });
                } else {
                    let client = Client::of(&headers_of(full));
                    let (state, text) = (state.clone(), Utf8Bytes::try_from(largest.clone()));
                    asked.spawn(async move {
                        drop(answer(&state, network, client, text.unwrap()).await);
                    });
                }
            }
        }
        timeout(Duration::from_secs(30), async {
            while asked.len() > waiting.load(Ordering::SeqCst) {
                while asked.try_join_next().is_some() {}
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("each request waits for its upstream or is refused");

        let request = json!({"id": 1, "method": "eth_gasPrice"});
        let mut ws = connect(relay, other).await.unwrap();
        for network in NETWORKS {
            let post = post_from(other, network, request.to_string());
            let response = app.clone().oneshot(post).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{network}");
            let body = axum::body::to_bytes(response.into_body(), 1024).await;
            let body: Value = serde_json::from_slice(&body.unwrap()).unwrap();
            assert_eq!(body["result"], json!("0x1"), "{network}: {body}");
        }
        assert_eq!(ask(&mut ws, &request).await["result"], json!("0x1"));

        let post = post_from(full, "polygon", request.to_string());
        let response = app.clone().oneshot(post).await.unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(response.headers()[header::RETRY_AFTER], "1");
        let mut ws = connect(relay, full).await.unwrap();
        let refused = ask(&mut ws, &request).await;
        assert_eq!(
            (&refused["id"], &refused["error"]["code"]),
            (&json!(1), &json!(-32005))
        );
        asked.shutdown().await;
        assert!(state.client_bytes.is_empty());
        assert_eq!(ask(&mut ws, &request).await["result"], json!("0x1"));
    }

    #[tokio::test]
    async fn a_busy_relay_asks_to_retry_and_a_socket_stays_open() {
        let (url, upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url)]);
        let app = crate::ops::rpc::router(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, app.clone()).into_future());
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/polygon"))
            .await
            .unwrap();
        let mut ask = async |payload: Value| {
            let text = tokio_tungstenite::tungstenite::Message::text(payload.to_string());
            ws.send(text).await.unwrap();
            let reply = ws.next().await.unwrap().unwrap();
            serde_json::from_str::<Value>(reply.to_text().unwrap()).unwrap()
        };
        let request = json!({"id": 1, "method": "eth_gasPrice"});

        let free = u32::try_from(relay::MAX_HELD_BYTES).unwrap();
        let held = state.held_bytes.try_acquire_many(free).unwrap();
        let client = Client::of(&headers_of("203.0.113.7"));
        let refusal = state.hold(client, 1).err();
        assert_eq!(refusal, Some(StatusCode::SERVICE_UNAVAILABLE));
        assert!(state.client_bytes.is_empty());
        let response = app
            .clone()
            .oneshot(post_of(request.to_string()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::RETRY_AFTER], "1");
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            (&body["id"], &body["error"]["code"]),
            (&json!(null), &json!(-32005))
        );
        let reply = ask(json!([request, {"id": "b", "method": "eth_gasPrice"}])).await;
        for (i, id) in [json!(1), json!("b")].iter().enumerate() {
            assert_eq!(
                (&reply[i]["id"], &reply[i]["error"]["code"]),
                (id, &json!(-32005))
            );
        }
        assert_eq!(ask(request.clone()).await["error"]["code"], json!(-32005));
        assert_eq!(upstream.posts.load(std::sync::atomic::Ordering::SeqCst), 0);

        drop(held);
        assert_eq!(ask(request.clone()).await["id"], json!(1));
        let response = app.oneshot(post_of(request.to_string())).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(upstream.posts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(state.held_bytes.available_permits(), relay::MAX_HELD_BYTES);
    }

    /// The space around a request counts for its upstream as it does for the
    /// relay, so a slow upstream leaves the others their room.
    #[tokio::test]
    async fn padding_counts_for_the_upstream_too() {
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", silent.local_addr().unwrap());
        let (free, _upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url), ("mainnet", &free)]);
        let app = crate::ops::rpc::router(state.clone());
        let request = json!({"id": 1, "method": "eth_gasPrice"}).to_string();
        let padded = request.clone() + &" ".repeat(relay::MAX_REQUEST_BYTES - request.len());
        let share = relay::MAX_UPSTREAM_HELD_BYTES / relay::MAX_REQUEST_BYTES;
        let mut waiting = tokio::task::JoinSet::new();
        for i in 0..share {
            if i % 2 == 0 {
                let asked = app.clone().oneshot(post_of(padded.clone()));
                waiting.spawn(async move { drop(asked.await) });
            } else {
                let (state, padded) = (state.clone(), Utf8Bytes::from(padded.as_str()));
                waiting.spawn(async move {
                    drop(answer(&state, "polygon", Client::default(), padded).await);
                });
            }
        }
        timeout(Duration::from_secs(5), async {
            while state.hold_for(&url, 1).is_some() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the upstream's share is taken");
        let nobody = Client::default();
        let refused = answer(&state, "polygon", nobody, request.as_str().into()).await;
        assert_eq!(refused["error"]["code"], json!(-32005));
        let answered = answer(&state, "mainnet", nobody, request.as_str().into()).await;
        assert_eq!(answered.get("error"), None, "{answered}");
    }

    /// A request counts while its upstream has not answered, and no longer once
    /// it failed or its caller went away.
    #[tokio::test]
    async fn a_request_holds_its_bytes_until_it_ends() {
        // Connections are accepted and never answered.
        let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", silent.local_addr().unwrap());
        let state = test_state(&[("polygon", &url), ("mainnet", "http://127.0.0.1:1/")]);
        let app = crate::ops::rpc::router(state.clone());
        let held = || relay::MAX_HELD_BYTES - state.held_bytes.available_permits();
        for (bytes, counted) in [(200, 16 * 1024), (ESTATE_READ_BYTES, ESTATE_READ_BYTES)] {
            let waiting = tokio::spawn(app.clone().oneshot(post_of(call_of(bytes))));
            timeout(Duration::from_secs(5), async {
                while held() == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert_eq!(held(), counted);
            waiting.abort();
            assert!(waiting.await.unwrap_err().is_cancelled());
            assert_eq!(held(), 0);
        }
        let request = json!({"id": 1, "method": "eth_gasPrice"});
        let (status, out) = call(&app, "POST", "/mainnet", None, Some(request)).await;
        assert_eq!(
            (status, &out["error"]["code"]),
            (StatusCode::OK, &json!(-32603))
        );
        assert_eq!(held(), 0);
    }

    /// The clock is the test's: it moves on while the relay waits.
    #[tokio::test(start_paused = true)]
    async fn a_body_that_does_not_arrive_gives_its_bytes_back() {
        let state = test_state(&[("polygon", "http://127.0.0.1:1/")]);
        let app = crate::ops::rpc::router(state.clone());
        let sent = futures::stream::iter([Ok::<_, std::io::Error>("{")]);
        let body = Body::from_stream(sent.chain(futures::stream::pending()));
        let asked = app.oneshot(post_from("203.0.113.7", "polygon", body));
        let limit = BODY_TIMEOUT + Duration::from_secs(1);
        let answer = timeout(limit, asked).await;
        let answer = answer.expect("the relay stops waiting").unwrap();
        assert_eq!(answer.status(), StatusCode::REQUEST_TIMEOUT);
        assert_eq!(state.held_bytes.available_permits(), relay::MAX_HELD_BYTES);
        assert!(state.client_bytes.is_empty());
    }

    #[tokio::test]
    async fn a_socket_over_the_limit_is_refused_until_another_closes() {
        let (url, _upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url)]);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, crate::ops::rpc::router(state.clone())).into_future());
        let others = u32::try_from(MAX_SOCKETS - 1).unwrap();
        let _others = state.sockets.try_acquire_many(others).unwrap();
        let connect = || tokio_tungstenite::connect_async(format!("ws://{addr}/polygon"));
        let (mut ws, _) = connect().await.unwrap();
        let refused = connect().await.unwrap_err();
        assert!(
            matches!(&refused, tokio_tungstenite::tungstenite::Error::Http(response)
                if response.status() == StatusCode::SERVICE_UNAVAILABLE
                    && response.headers()[header::RETRY_AFTER] == "1"),
            "{refused}"
        );
        ws.close(None).await.unwrap();
        let freed = timeout(Duration::from_secs(5), state.sockets.acquire());
        drop(freed.await.unwrap());
        assert!(connect().await.is_ok());
    }

    #[tokio::test]
    async fn an_address_has_its_share_of_the_sockets() {
        let (url, _upstream) = mock_upstream(true).await;
        let state = test_state(&[("polygon", &url)]);
        let relay = serve(&state).await;
        let connect = |address| connect(relay, address);
        let take = |address| {
            let client = Client::of(&headers_of(address));
            state.client_sockets.take(client, 1).unwrap()
        };
        let _others: Vec<_> = (1..MAX_SOCKETS_PER_ADDRESS)
            .flat_map(|_| [take("203.0.113.7"), take("10.0.0.7")])
            .collect();
        let last = connect("203.0.113.7").await.unwrap();
        assert_eq!(
            connect("203.0.113.7").await.unwrap_err(),
            StatusCode::TOO_MANY_REQUESTS
        );
        // An internal address names no client, so its sockets are not counted.
        let mut open = Vec::new();
        for address in ["203.0.113.8", "10.0.0.7", "10.0.0.7"] {
            open.push(connect(address).await.unwrap());
        }
        drop(last);
        timeout(Duration::from_secs(5), async {
            while connect("203.0.113.7").await.is_err() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }

    /// A request keeps a socket open, a ping does not.
    #[tokio::test]
    async fn a_socket_without_a_request_is_closed() {
        use tokio_tungstenite::tungstenite::Message;

        let (url, _upstream) = mock_upstream(true).await;
        let mut state = test_state(&[("polygon", &url)]);
        let idle = Duration::from_secs(2);
        std::sync::Arc::get_mut(&mut state).unwrap().socket_idle = idle;
        let relay = serve(&state).await;
        let mut ws = connect(relay, "203.0.113.7").await.unwrap();
        for _ in 0..2 {
            tokio::time::sleep(idle * 6 / 10).await;
            let answer = ask(&mut ws, &json!({"id": 1, "method": "net_version"})).await;
            assert_eq!(answer["result"], json!("137"));
        }
        let answered = std::time::Instant::now();
        let mut pings = tokio::time::interval(idle / 20);
        let closed = timeout(Duration::from_secs(20), async {
            loop {
                tokio::select! {
                    _ = pings.tick() => ws.send(Message::Ping(Default::default())).await.unwrap(),
                    message = ws.next() => match message.unwrap().unwrap() {
                        Message::Close(_) => break,
                        message => assert!(message.is_pong(), "{message}"),
                    }
                }
            }
        });
        closed.await.expect("pings do not keep the socket");
        assert!(answered.elapsed() > idle * 9 / 10);
    }

    #[tokio::test]
    async fn a_socket_that_does_not_read_its_answer_is_closed() {
        let long = json!({"id": 1, "result": "0".repeat(8 << 20)}).to_string();
        let long = axum::body::Bytes::from(long);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let upstream = Router::new().route("/", post(move || std::future::ready(long.clone())));
        tokio::spawn(axum::serve(listener, upstream).into_future());
        let mut state = test_state(&[("polygon", &url)]);
        std::sync::Arc::get_mut(&mut state).unwrap().socket_send = Duration::from_secs(1);
        let relay = serve(&state).await;
        let mut ws = connect(relay, "203.0.113.7").await.unwrap();
        let request = json!({"id": 1, "method": "eth_gasPrice"}).to_string();
        ws.send(tokio_tungstenite::tungstenite::Message::text(request))
            .await
            .unwrap();
        timeout(Duration::from_secs(20), async {
            while !state.client_sockets.is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the relay stops sending");
    }

    #[tokio::test]
    async fn admin_routes_fail_closed_and_edit_the_relay() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let mut settings = Settings::for_tests(&[("polygon", "https://example/polygon")]);
        settings.admin_token = Some("t0k".into());
        let state = RpcState::new(settings, crate::http::Outbound::for_tests(), pool);
        let app = crate::ops::rpc::router(state.clone());
        assert_eq!(
            call(&app, "GET", "/admin/rpc/config", None, None).await.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            call(&app, "GET", "/admin/rpc/config", Some("nope"), None)
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        let (status, cfg) = call(&app, "GET", "/admin/rpc/config", Some("t0k"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cfg["networks"]["polygon"], json!("https://example/polygon"));
        assert!(
            cfg["methods"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m == "eth_call")
        );

        let (status, out) = call(
            &app,
            "POST",
            "/admin/rpc/methods",
            Some("t0k"),
            Some(json!({"method": "eth_feeHistory"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(out["added"], json!(true));
        assert!(state.is_method_allowed("eth_feeHistory"));
        let (status, _) = call(&app, "POST", "/admin/rpc/methods/reset", Some("t0k"), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(!state.is_method_allowed("eth_feeHistory"));

        let (status, out) = call(
            &app,
            "POST",
            "/admin/rpc/networks",
            Some("t0k"),
            Some(json!({"network": "MAINNET", "url": "http://10.0.0.5:8545"})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{out}");
        let (status, out) = call(
            &app,
            "POST",
            "/admin/rpc/networks",
            Some("t0k"),
            Some(json!({"network": "MAINNET", "url": "https://rpc.example.org/v3/KEY"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{out}");
        assert_eq!(
            state.upstream_for("mainnet").as_deref(),
            Some("https://rpc.example.org/v3/KEY")
        );
        let (status, out) = call(
            &app,
            "DELETE",
            "/admin/rpc/networks/mainnet",
            Some("t0k"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(out["removed"], json!(true));
        assert_eq!(state.upstream_for("mainnet"), None);
    }

    /// The audit rows of the edits above on the scratch database: host,
    /// never the URL.
    #[tokio::test]
    async fn admin_edits_are_audited_with_the_host_only() {
        let Some(pool) = crate::db::scratch::pool(2).await else {
            return;
        };
        let mut settings = Settings::for_tests(&[]);
        settings.admin_token = Some("t0k".into());
        let state = RpcState::new(settings, crate::http::Outbound::for_tests(), pool.clone());
        let app = crate::ops::rpc::router(state);
        let network = format!("net{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let (status, _) = call(
            &app,
            "POST",
            "/admin/rpc/networks",
            Some("t0k"),
            Some(json!({"network": network, "url": "https://rpc.example.org/v3/SECRETKEY"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = call(
            &app,
            "DELETE",
            &format!("/admin/rpc/networks/{network}"),
            Some("t0k"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let rows: Vec<(String, String, String, Value)> = sqlx::query_as(
            "SELECT actor, action, result, detail FROM ops.admin_audit WHERE domain = 'rpc' AND target = $1 ORDER BY id",
        )
        .bind(&network)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            (rows[0].0.as_str(), rows[0].1.as_str(), rows[0].2.as_str()),
            ("token:CATALYRST_RPC_ADMIN_TOKEN", "networks.upsert", "ok")
        );
        assert_eq!(rows[0].3["host"], json!("rpc.example.org"));
        assert!(!rows[0].3.to_string().contains("SECRETKEY"));
        assert_eq!(rows[1].1, "networks.remove");
        assert_eq!(rows[1].3["removed"], json!(true));
    }

    #[tokio::test]
    async fn the_websocket_answers_each_frame_in_order() {
        let recorder = dcl_metrics::PrometheusBuilder::new().build_recorder();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let (url, _upstream) = mock_upstream(true).await;
        let app = crate::ops::rpc::router(test_state(&[("polygon", &url)]));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, app).into_future());
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/polygon"))
            .await
            .unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({"id": 1, "method": "net_version"}).to_string().into(),
        ))
        .await
        .unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            "not json".into(),
        ))
        .await
        .unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!([{"id": "b", "method": "eth_blockNumber"}])
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let mut replies = Vec::new();
        while replies.len() < 3 {
            if let tokio_tungstenite::tungstenite::Message::Text(t) =
                ws.next().await.unwrap().unwrap()
            {
                replies.push(serde_json::from_str::<Value>(&t).unwrap())
            }
        }
        assert_eq!(replies[0]["id"], json!(1));
        assert_eq!(replies[0]["result"], json!("137"));
        assert_eq!(replies[1]["error"]["code"], json!(-32700));
        assert_eq!(replies[2][0]["id"], json!("b"));
        assert_eq!(replies[2][0]["result"], json!("0x10"));
        let scrape = recorder.handle().render();
        for outcome in ["received", "flushed"] {
            assert!(
                scrape
                    .lines()
                    .any(|line| line.starts_with("dcl_ws_messages_total{")
                        && line.contains("protocol=\"rpc_relay\"")
                        && line.contains(&format!("outcome=\"{outcome}\""))
                        && line.ends_with(" 3")),
                "{scrape}"
            );
        }
        ws.close(None).await.unwrap();
    }

    #[tokio::test]
    async fn the_websocket_refuses_a_message_over_the_limit() {
        let (url, upstream) = mock_upstream(true).await;
        let app = crate::ops::rpc::router(test_state(&[("polygon", &url)]));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, app).into_future());
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/polygon"))
            .await
            .unwrap();
        let largest = call_of(relay::MAX_REQUEST_BYTES);
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            largest.into(),
        ))
        .await
        .unwrap();
        let reply = ws.next().await.unwrap().unwrap();
        let reply: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
        assert_eq!(
            (&reply["id"], reply.get("error")),
            (&json!(1), None),
            "{reply}"
        );
        let oversized = " ".repeat(relay::MAX_REQUEST_BYTES + 1);
        // The server may drop the socket while the frame is still being written.
        let _ = ws
            .send(tokio_tungstenite::tungstenite::Message::Text(
                oversized.into(),
            ))
            .await;
        while let Some(Ok(message)) = ws.next().await {
            assert!(
                !message.is_text(),
                "an oversized message must not be answered"
            );
        }
        assert_eq!(upstream.posts.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
