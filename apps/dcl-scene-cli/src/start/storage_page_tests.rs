//! The storage routes and page, called as the router would call them: a
//! loopback peer, same-origin headers, a temp scene whose `.dcl-one` holds
//! the database.

use super::AppState;
use super::storage_page::{self as sp, SOURCE_HEADER};
use super::testkit::{Tmp, body_text, scene, state};
use crate::storage::{self, Scope, Target};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::Response;
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

const LOCAL: SocketAddr =
    SocketAddr::new(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), 41000);
const REMOTE: SocketAddr = SocketAddr::new(
    std::net::IpAddr::V4(std::net::Ipv4Addr::new(10, 0, 0, 9)),
    41000,
);

/// The token of every state [`st`] makes, so a header set needs no state.
const TOKEN: &str = "storage-tests-token";

/// A caller that holds the run's token, as every reader and writer must.
fn headers(source: &str) -> HeaderMap {
    let mut h = tokenless(source);
    h.insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {TOKEN}")).unwrap(),
    );
    h
}

/// A program on this machine that sends no browser header and no token.
fn tokenless(source: &str) -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8000"));
    h.insert(SOURCE_HEADER, HeaderValue::from_str(source).unwrap());
    h
}

fn confirm(mut h: HeaderMap) -> HeaderMap {
    h.insert("x-confirm-delete-all", HeaderValue::from_static("true"));
    h
}

fn uri(s: &str) -> Uri {
    s.parse().unwrap()
}

/// Keys travel percent-encoded in the path, as the browser and the host send them.
fn enc(s: &str) -> String {
    crate::deploy::encode_segment(s)
}

fn st(tmp: &Tmp) -> Arc<AppState> {
    let mut st = state(vec![scene(&tmp.0, "shop", &["1,2"], "")]);
    st.token = TOKEN.to_string();
    Arc::new(st)
}

fn root(st: &AppState) -> std::path::PathBuf {
    st.first_project().unwrap().root
}

async fn json_of(resp: Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let text = body_text(resp).await;
    let value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    (status, value)
}

async fn put_scene(st: &Arc<AppState>, key: &str, body: &str, source: &str) -> Response {
    sp::scene_put(
        State(st.clone()),
        ConnectInfo(LOCAL),
        headers(source),
        uri(&format!("/values/{}", enc(key))),
        Path(key.to_string()),
        Bytes::from(body.to_string()),
    )
    .await
}

async fn get_scene(st: &Arc<AppState>, key: &str, peer: SocketAddr) -> Response {
    sp::scene_get(
        State(st.clone()),
        ConnectInfo(peer),
        headers("test"),
        uri(&format!("/values/{}", enc(key))),
        Path(key.to_string()),
    )
    .await
}

fn page_query(query: &str) -> sp::PageQuery {
    let get = |name: &str| {
        query
            .split('&')
            .find_map(|pair| pair.strip_prefix(&format!("{name}=")))
            .map(str::to_string)
    };
    sp::PageQuery {
        offset: get("offset").map(|n| n.parse().unwrap()),
        tab: get("tab"),
        player: get("player"),
    }
}

fn list_query(query: &str) -> sp::ListQuery {
    let get = |name: &str| {
        query
            .split('&')
            .find_map(|pair| pair.strip_prefix(&format!("{name}=")))
            .map(str::to_string)
    };
    sp::ListQuery {
        prefix: get("prefix"),
        limit: get("limit").map(|n| n.parse().unwrap()),
        offset: get("offset").map(|n| n.parse().unwrap()),
    }
}

/// `token=..&upstream=on&service=..&url=..&tab=..` as the browser posts it.
fn target_form(form: &str) -> sp::TargetForm {
    let get = |name: &str| {
        form.split('&')
            .find_map(|pair| pair.strip_prefix(&format!("{name}=")))
            .map(|v| v.replace("%3A", ":").replace("%2F", "/"))
    };
    sp::TargetForm {
        token: get("token").unwrap_or_default(),
        upstream: get("upstream"),
        service: get("service"),
        url: get("url"),
        tab: get("tab"),
    }
}

async fn page(st: &Arc<AppState>, query: &str) -> String {
    let q = page_query(query);
    body_text(
        sp::page(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            Query(q),
        )
        .await,
    )
    .await
}

#[tokio::test]
async fn scene_values_round_trip_over_upstreams_routes() {
    let tmp = Tmp::new("sto-scene");
    let st = st(&tmp);
    let (status, body) =
        json_of(put_scene(&st, "score", r#"{"value":{"a":[1,true]}}"#, "scene").await).await;
    assert_eq!(
        (status, body),
        (200, json!({ "value": { "a": [1, true] } }))
    );
    let (status, body) = json_of(get_scene(&st, "score", LOCAL).await).await;
    assert_eq!(
        (status, body),
        (200, json!({ "value": { "a": [1, true] } }))
    );
    let (status, body) = json_of(get_scene(&st, "missing", LOCAL).await).await;
    assert_eq!(status, 404);
    assert_eq!(body["error"], "Not Found");
    assert_eq!(body["message"], "Value not found");
    put_scene(&st, "scratch", r#"{"value":7}"#, "scene").await;
    put_scene(&st, "second", r#"{"value":"two"}"#, "cli").await;
    let list = |q: &str| {
        let st = st.clone();
        let q = list_query(q);
        async move {
            json_of(
                sp::scene_list(
                    State(st),
                    ConnectInfo(LOCAL),
                    headers("test"),
                    uri("/values"),
                    Query(q),
                )
                .await,
            )
            .await
        }
    };
    let (status, body) = list("prefix=sc&limit=1&offset=1").await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({ "data": [{ "key": "scratch", "value": 7 }], "pagination": { "limit": 1, "offset": 1, "total": 2 } })
    );
    let all = list("").await.1;
    assert_eq!(
        all["pagination"],
        json!({ "limit": 100, "offset": 0, "total": 3 })
    );
    assert_eq!(
        list("limit=500").await.1["pagination"]["limit"],
        100,
        "the limit is clamped, as the service clamps it"
    );
    let del = sp::scene_delete(
        State(st.clone()),
        ConnectInfo(LOCAL),
        headers("ui"),
        uri("/values/scratch"),
        Path("scratch".to_string()),
    )
    .await;
    assert_eq!(del.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        get_scene(&st, "scratch", LOCAL).await.status(),
        StatusCode::NOT_FOUND
    );
    let clear = |h: HeaderMap| {
        let st = st.clone();
        async move { sp::scene_clear(State(st), ConnectInfo(LOCAL), h, uri("/values")).await }
    };
    let (status, body) = json_of(clear(headers("cli")).await).await;
    assert_eq!(status, 400, "a clear needs the confirm header");
    assert_eq!(body["error"], "Bad request");
    assert_eq!(
        body["message"],
        "Missing required header: X-Confirm-Delete-All"
    );
    assert_eq!(
        clear(confirm(headers("cli"))).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(list("").await.1["pagination"]["total"], 0);
    let db = storage::open(&root(&st)).unwrap();
    let log = db.activity(10).unwrap();
    assert_eq!(
        (log[0].op.as_str(), log[0].source.as_str()),
        ("clear", "cli")
    );
    assert!(log.iter().any(|a| a.source == "scene" && a.key == "score"));
}

#[tokio::test]
async fn player_values_are_keyed_by_lowercase_address_and_players_are_listed() {
    let tmp = Tmp::new("sto-player");
    let st = st(&tmp);
    let put = sp::player_put(
        State(st.clone()),
        ConnectInfo(LOCAL),
        headers("scene"),
        uri("/players/0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD/values/score"),
        Path((
            "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD".to_string(),
            "score".to_string(),
        )),
        Bytes::from(r#"{"value":3}"#),
    )
    .await;
    assert_eq!(put.status(), StatusCode::OK);
    let (status, body) = json_of(
        sp::player_get(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            uri("/players/0xabcdefabcdefabcdefabcdefabcdefabcdefabcd/values/score"),
            Path((
                "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd".to_string(),
                "score".to_string(),
            )),
        )
        .await,
    )
    .await;
    assert_eq!((status, body), (200, json!({ "value": 3 })));
    let (status, body) = json_of(
        sp::players(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            uri("/players"),
            Query(sp::ListQuery::default()),
        )
        .await,
    )
    .await;
    assert_eq!(
        (status, body),
        (
            200,
            json!({ "data": ["0xabcdefabcdefabcdefabcdefabcdefabcdefabcd"], "pagination": { "limit": 100, "offset": 0, "total": 1 } })
        ),
        "the production shape: address strings"
    );
    let (status, body) = json_of(
        sp::player_list(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            uri("/players/0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD/values"),
            Path("0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD".to_string()),
            Query(sp::ListQuery::default()),
        )
        .await,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["data"][0]["key"], "score");
    let (status, body) = json_of(
        sp::player_get(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            uri("/players/0xabc/values/score"),
            Path(("0xabc".to_string(), "score".to_string())),
        )
        .await,
    )
    .await;
    assert_eq!(
        (status, body),
        (
            400,
            json!({ "error": "Bad request", "message": "Invalid player address" })
        )
    );
    let (status, body) = json_of(
        sp::usage_player(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            uri("/usage/players/0xabcdefabcdefabcdefabcdefabcdefabcdefabcd"),
            Path("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd".to_string()),
        )
        .await,
    )
    .await;
    assert_eq!(
        (status, body),
        (
            200,
            json!({ "usedBytes": 1, "maxTotalSizeBytes": storage::MAX_PLAYER_TOTAL_BYTES })
        )
    );
    let clear = sp::player_clear(
        State(st.clone()),
        ConnectInfo(LOCAL),
        confirm(headers("ui")),
        uri("/players/0xabcdefabcdefabcdefabcdefabcdefabcdefabcd/values"),
        Path("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd".to_string()),
    )
    .await;
    assert_eq!(clear.status(), StatusCode::NO_CONTENT);
    assert!(
        storage::open(&root(&st))
            .unwrap()
            .players()
            .unwrap()
            .is_empty()
    );
    for address in [
        "0x1111111111111111111111111111111111111111",
        "0x2222222222222222222222222222222222222222",
    ] {
        sp::player_put(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("scene"),
            uri(&format!("/players/{address}/values/k")),
            Path((address.to_string(), "k".to_string())),
            Bytes::from(r#"{"value":true}"#),
        )
        .await;
    }
    let clear_all = |h: HeaderMap| {
        let st = st.clone();
        async move { sp::players_clear(State(st), ConnectInfo(LOCAL), h, uri("/players")).await }
    };
    assert_eq!(
        clear_all(headers("ui")).await.status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        clear_all(confirm(headers("ui"))).await.status(),
        StatusCode::NO_CONTENT,
        "DELETE /players clears every player"
    );
    let db = storage::open(&root(&st)).unwrap();
    assert!(db.players().unwrap().is_empty());
    assert_eq!(db.activity(1).unwrap()[0].scope, "players");
}

#[tokio::test]
async fn env_reads_overlay_dotenv_and_writes_must_be_strings() {
    let tmp = Tmp::new("sto-env");
    let st = st(&tmp);
    std::fs::write(root(&st).join(".env"), "API=file\nOTHER=x\n").unwrap();
    let get = |key: &str| {
        let st = st.clone();
        let key = key.to_string();
        async move {
            json_of(
                sp::env_get(
                    State(st),
                    ConnectInfo(LOCAL),
                    headers("scene"),
                    uri(&format!("/env/{}", enc(&key))),
                    Path(key),
                )
                .await,
            )
            .await
        }
    };
    assert_eq!(get("API").await, (200, json!({ "value": "file" })));
    assert_eq!(get("NOPE").await.0, 404);
    let put = |body: &str| {
        let st = st.clone();
        let body = body.to_string();
        async move {
            sp::env_put(
                State(st),
                ConnectInfo(LOCAL),
                headers("cli"),
                uri("/env/API"),
                Path("API".to_string()),
                Bytes::from(body),
            )
            .await
        }
    };
    assert_eq!(
        put(r#"{"value":"runtime"}"#).await.status(),
        StatusCode::NO_CONTENT
    );
    let (status, body) = json_of(put(r#"{"value":1}"#).await).await;
    assert_eq!(status, 400);
    assert_eq!(body["message"], "Environment variables are strings");
    assert_eq!(get("API").await, (200, json!({ "value": "runtime" })));
    let (status, body) = json_of(
        sp::env_list(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            uri("/env"),
            Query(sp::ListQuery::default()),
        )
        .await,
    )
    .await;
    assert_eq!(
        (status, body),
        (
            200,
            json!({ "data": ["API", "OTHER"], "pagination": { "limit": 100, "offset": 0, "total": 2 } })
        ),
        "the production shape: the names of runtime and .env variables alike"
    );
    let (status, body) = json_of(
        sp::usage_env(
            State(st.clone()),
            ConnectInfo(LOCAL),
            headers("test"),
            uri("/usage/env"),
        )
        .await,
    )
    .await;
    assert_eq!(
        (status, body),
        (
            200,
            json!({ "usedBytes": 9, "maxTotalSizeBytes": storage::MAX_ENV_TOTAL_BYTES })
        ),
        "the runtime override's JSON text; .env is the scene's file, not storage"
    );
    let (status, body) = json_of(
        put(&format!(
            r#"{{"value":"{}"}}"#,
            "x".repeat(storage::MAX_ENV_VALUE_BYTES)
        ))
        .await,
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(
        body["message"],
        format!(
            "Value size ({} bytes) exceeds the maximum allowed size ({} bytes)",
            storage::MAX_ENV_VALUE_BYTES + 2,
            storage::MAX_ENV_VALUE_BYTES
        )
    );
    let del = sp::env_delete(
        State(st.clone()),
        ConnectInfo(LOCAL),
        headers("ui"),
        uri("/env/API"),
        Path("API".to_string()),
    )
    .await;
    assert_eq!(del.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        get("API").await,
        (200, json!({ "value": "file" })),
        ".env shows through again"
    );
    let clear = sp::env_clear(
        State(st.clone()),
        ConnectInfo(LOCAL),
        confirm(headers("ui")),
        uri("/env"),
    )
    .await;
    assert_eq!(clear.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn writes_and_reads_are_refused_off_machine_and_cross_origin() {
    let tmp = Tmp::new("sto-gate");
    let st = st(&tmp);
    let remote = sp::scene_put(
        State(st.clone()),
        ConnectInfo(REMOTE),
        headers("scene"),
        uri("/values/k"),
        Path("k".to_string()),
        Bytes::from(r#"{"value":1}"#),
    )
    .await;
    let (status, body) = json_of(remote).await;
    assert_eq!(status, 403);
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("machine hosting"),
        "{body}"
    );
    let mut foreign = headers("ui");
    foreign.insert(
        header::ORIGIN,
        HeaderValue::from_static("http://evil.example"),
    );
    let cross = sp::scene_put(
        State(st.clone()),
        ConnectInfo(LOCAL),
        foreign,
        uri("/values/k"),
        Path("k".to_string()),
        Bytes::from(r#"{"value":1}"#),
    )
    .await;
    assert_eq!(cross.status(), StatusCode::FORBIDDEN);
    put_scene(&st, "k", r#"{"value":1}"#, "scene").await;
    assert_eq!(
        get_scene(&st, "k", REMOTE).await.status(),
        StatusCode::FORBIDDEN,
        "the values are the developer's, whichever store holds them"
    );
    storage::open(&root(&st))
        .unwrap()
        .set_target(&Target::Zone)
        .unwrap();
    assert_eq!(
        get_scene(&st, "k", REMOTE).await.status(),
        StatusCode::FORBIDDEN,
        "a service target signs as the developer, so reads stay on the machine there too"
    );
}

/// The read routes of a local target answer the holder of the run's token
/// on this machine and nobody else: what they return is what the scene's
/// server keeps to itself in production, the environment variables first.
/// The page, the host isolate and the `storage` CLI send the token with
/// their reads as with their writes.
#[tokio::test]
async fn every_reader_of_local_storage_needs_the_token_on_this_machine() {
    let tmp = Tmp::new("sto-read-gate");
    let st = st(&tmp);
    std::fs::write(root(&st).join(".env"), "SHOP_KEY_7F3=from-dotenv\n").unwrap();
    put_scene(&st, "k", r#"{"value":"kept-7f3"}"#, "scene").await;
    let address = "0x00000000000000000000000000000000000000aa";
    let put = sp::player_put(
        State(st.clone()),
        ConnectInfo(LOCAL),
        headers("scene"),
        uri(&format!("/players/{address}/values/coins-7f3")),
        Path((address.to_string(), "coins-7f3".to_string())),
        Bytes::from(r#"{"value":3}"#),
    )
    .await;
    assert_eq!(put.status(), StatusCode::OK);

    let through_tunnel = {
        let mut h = headers("test");
        h.insert(
            crate::tunnel::FORWARDED_HEADER,
            HeaderValue::from_static("1"),
        );
        h
    };
    let through_proxy = {
        let mut h = headers("test");
        h.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.2"));
        h
    };
    let other_origin = {
        let mut h = headers("test");
        h.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://evil.example"),
        );
        h
    };
    let rebound = {
        let mut h = tokenless("test");
        h.insert(header::HOST, HeaderValue::from_static("evil.example:8000"));
        h
    };
    let embedded_scene = {
        let mut h = tokenless("test");
        h.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
        h
    };
    let callers = [
        ("the token holder", LOCAL, headers("test"), 200),
        ("another machine", REMOTE, headers("test"), 403),
        ("the tunnel", LOCAL, through_tunnel, 403),
        ("a proxy", LOCAL, through_proxy, 403),
        ("a page of another origin", LOCAL, other_origin, 403),
        (
            "a local program without the token",
            LOCAL,
            tokenless("test"),
            401,
        ),
        ("a page under another name", LOCAL, rebound, 401),
        ("a scene in the embedded player", LOCAL, embedded_scene, 401),
    ];
    for (who, peer, h, expected) in callers {
        let s = || State(st.clone());
        let p = || ConnectInfo(peer);
        let replies = [
            (
                "/env",
                sp::env_list(s(), p(), h.clone(), uri("/env"), Query(list_query(""))).await,
            ),
            (
                "/env/{key}",
                sp::env_get(
                    s(),
                    p(),
                    h.clone(),
                    uri("/env/SHOP_KEY_7F3"),
                    Path("SHOP_KEY_7F3".into()),
                )
                .await,
            ),
            (
                "/values",
                sp::scene_list(s(), p(), h.clone(), uri("/values"), Query(list_query(""))).await,
            ),
            (
                "/values/{key}",
                sp::scene_get(s(), p(), h.clone(), uri("/values/k"), Path("k".into())).await,
            ),
            (
                "/players",
                sp::players(s(), p(), h.clone(), uri("/players"), Query(list_query(""))).await,
            ),
            (
                "/players/{address}/values",
                sp::player_list(
                    s(),
                    p(),
                    h.clone(),
                    uri(&format!("/players/{address}/values")),
                    Path(address.to_string()),
                    Query(list_query("")),
                )
                .await,
            ),
            (
                "/players/{address}/values/{key}",
                sp::player_get(
                    s(),
                    p(),
                    h.clone(),
                    uri(&format!("/players/{address}/values/coins-7f3")),
                    Path((address.to_string(), "coins-7f3".to_string())),
                )
                .await,
            ),
            (
                "/usage/world",
                sp::usage_world(s(), p(), h.clone(), uri("/usage/world")).await,
            ),
            (
                "/usage/env",
                sp::usage_env(s(), p(), h.clone(), uri("/usage/env")).await,
            ),
            ("/storage/export", sp::export(s(), p(), h.clone()).await),
            (
                "/storage",
                sp::page(s(), p(), h.clone(), Query(page_query("tab=env"))).await,
            ),
        ];
        for (route, reply) in replies {
            let status = reply.status().as_u16();
            let body = body_text(reply).await;
            // the page still opens for everyone, as a frame without values
            let wanted = if route == "/storage" { 200 } else { expected };
            assert_eq!(status, wanted, "{who} reading {route}: {body}");
            if expected == 200 {
                assert!(body.contains("from-dotenv") || route != "/storage");
            } else {
                for kept in [
                    "from-dotenv",
                    "SHOP_KEY_7F3",
                    "kept-7f3",
                    "coins-7f3",
                    address,
                ] {
                    assert!(!body.contains(kept), "{who} reading {route}: {body}");
                }
            }
        }
    }
}

/// The page itself, for a local target: a navigation of the browser that
/// opened the edit link draws the values, one that did not gets the frame.
#[tokio::test]
async fn the_local_page_draws_values_only_for_the_browser_that_opened_the_edit_link() {
    let tmp = Tmp::new("sto-page-read-gate");
    let st = st(&tmp);
    std::fs::write(root(&st).join(".env"), "API_KEY=from-dotenv\n").unwrap();
    let mut browser = tokenless("test");
    browser.insert("sec-fetch-site", HeaderValue::from_static("none"));
    browser.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    browser.insert("sec-fetch-dest", HeaderValue::from_static("document"));
    let open = |h: HeaderMap| {
        let st = st.clone();
        async move {
            let reply = sp::page(
                State(st),
                ConnectInfo(LOCAL),
                h,
                Query(page_query("tab=env")),
            )
            .await;
            (reply.status(), body_text(reply).await)
        }
    };
    let (status, body) = open(browser.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !body.contains("from-dotenv") && !body.contains("API_KEY"),
        "{body}"
    );
    assert!(body.contains("open the edit link"), "{body}");
    browser.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!("{}={}", st.page_key_cookie(), st.page_key)).unwrap(),
    );
    let (status, body) = open(browser).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("from-dotenv"), "{body}");
}

/// Every writer must hold the run's token, whatever headers it sends. A
/// request with a browser's headers may be a scene in the embedded player,
/// same-origin with `/values`; one with none may be a port forward, a scene
/// in a native client or another account's program, and a proxy's headers
/// make it remote outright. The `storage` CLI and the host isolate send the
/// token they read from the project's work folder.
#[tokio::test]
async fn every_writer_needs_the_token_with_or_without_browser_headers() {
    let tmp = Tmp::new("sto-token");
    let st = st(&tmp);
    put_scene(&st, "k", r#"{"value":1}"#, "scene").await;
    let scene_in_player = || {
        let mut h = confirm(tokenless("scene"));
        h.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:8000"),
        );
        h.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
        h.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
        h
    };
    let wipe = sp::scene_clear(
        State(st.clone()),
        ConnectInfo(LOCAL),
        scene_in_player(),
        uri("/values"),
    )
    .await;
    let (status, body) = json_of(wipe).await;
    assert_eq!(status, 401, "{body}");
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("Authorization: Bearer"),
        "{body}"
    );
    let mut wrong = scene_in_player();
    wrong.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer nope"),
    );
    let wipe = sp::scene_clear(State(st.clone()), ConnectInfo(LOCAL), wrong, uri("/values")).await;
    assert_eq!(wipe.status(), StatusCode::UNAUTHORIZED);

    let put = |h: HeaderMap| {
        sp::scene_put(
            State(st.clone()),
            ConnectInfo(LOCAL),
            h,
            uri("/values/k"),
            Path("k".to_string()),
            Bytes::from(r#"{"value":2}"#),
        )
    };
    assert_eq!(
        put(tokenless("scene")).await.status(),
        StatusCode::UNAUTHORIZED,
        "no browser headers and no token is not a trusted local program"
    );
    let wipe = sp::scene_clear(
        State(st.clone()),
        ConnectInfo(LOCAL),
        confirm(tokenless("cli")),
        uri("/values"),
    )
    .await;
    assert_eq!(wipe.status(), StatusCode::UNAUTHORIZED);
    let env_put = sp::env_put(
        State(st.clone()),
        ConnectInfo(LOCAL),
        tokenless("cli"),
        uri("/env/API_KEY"),
        Path("API_KEY".to_string()),
        Bytes::from("v"),
    )
    .await;
    assert_eq!(env_put.status(), StatusCode::UNAUTHORIZED);
    let env_delete = sp::env_delete(
        State(st.clone()),
        ConnectInfo(LOCAL),
        tokenless("cli"),
        uri("/env/API_KEY"),
        Path("API_KEY".to_string()),
    )
    .await;
    assert_eq!(env_delete.status(), StatusCode::UNAUTHORIZED);
    let import = sp::import(
        State(st.clone()),
        ConnectInfo(LOCAL),
        tokenless("cli"),
        Query(sp::ImportQuery::default()),
        Bytes::from("{}"),
    )
    .await;
    assert_eq!(import.status(), StatusCode::UNAUTHORIZED);
    for proxy_header in ["x-forwarded-proto", "x-forwarded-for", "forwarded", "via"] {
        let mut relayed = headers("cli");
        relayed.insert(proxy_header, HeaderValue::from_static("https"));
        assert_eq!(
            put(relayed).await.status(),
            StatusCode::FORBIDDEN,
            "{proxy_header}: a relayed request is remote even with the token"
        );
    }
    let (_, body) = json_of(get_scene(&st, "k", LOCAL).await).await;
    assert_eq!(body, json!({ "value": 1 }), "the value survived them all");

    assert!(
        put(headers("cli")).await.status().is_success(),
        "the storage CLI and the host isolate, with the token"
    );
    let mut page = scene_in_player();
    page.insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", st.token)).unwrap(),
    );
    let wipe = sp::scene_clear(State(st.clone()), ConnectInfo(LOCAL), page, uri("/values")).await;
    assert!(
        wipe.status().is_success(),
        "the page's own script, with the bearer: {}",
        wipe.status()
    );
    assert_eq!(
        get_scene(&st, "k", LOCAL).await.status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn bodies_must_carry_a_value_and_keys_and_sizes_are_bounded() {
    let tmp = Tmp::new("sto-body");
    let st = st(&tmp);
    let (status, body) = json_of(put_scene(&st, "k", "[]", "scene").await).await;
    assert_eq!(status, 400);
    assert!(
        body["message"].as_str().unwrap().contains("\"value\""),
        "{body}"
    );
    let (status, _) = json_of(put_scene(&st, "k", "not json", "scene").await).await;
    assert_eq!(status, 400);
    let huge = format!(
        r#"{{"value":"{}"}}"#,
        "x".repeat(storage::MAX_WORLD_VALUE_BYTES)
    );
    let (status, body) = json_of(put_scene(&st, "k", &huge, "scene").await).await;
    assert_eq!(
        (status, body["message"].as_str().unwrap_or_default()),
        (
            400,
            format!(
                "Value size ({} bytes) exceeds the maximum allowed size ({} bytes)",
                storage::MAX_WORLD_VALUE_BYTES + 2,
                storage::MAX_WORLD_VALUE_BYTES
            )
            .as_str()
        ),
        "the service's rule, in its words"
    );
    let (status, body) =
        json_of(put_scene(&st, "nul", r#"{"value":"a\u0000b"}"#, "scene").await).await;
    assert_eq!(status, 400);
    assert_eq!(
        body["message"],
        "Values must not contain the \\u0000 (NUL) character"
    );
    let (status, body) =
        json_of(put_scene(&st, &"k".repeat(256), r#"{"value":1}"#, "scene").await).await;
    assert_eq!(status, 400);
    assert_eq!(body["message"], "Key must be between 1 and 255 characters");
    assert_eq!(
        get_scene(&st, "k", LOCAL).await.status(),
        StatusCode::NOT_FOUND,
        "nothing was stored"
    );
}

#[tokio::test]
async fn the_page_draws_the_switch_the_tabs_and_the_rows() {
    let tmp = Tmp::new("sto-page");
    let st = st(&tmp);
    put_scene(&st, "score", r#"{"value":{"best":9}}"#, "scene").await;
    put_scene(&st, "<name>", r#"{"value":"a & b"}"#, "cli").await;
    std::fs::write(root(&st).join(".env"), "SECRET=hunter2\n").unwrap();
    sp::player_put(
        State(st.clone()),
        ConnectInfo(LOCAL),
        headers("scene"),
        uri("/players/0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD/values/lives"),
        Path((
            "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD".to_string(),
            "lives".to_string(),
        )),
        Bytes::from(r#"{"value":3}"#),
    )
    .await;

    let html = page(&st, "").await;
    assert_eq!(html.matches(r#"class="pgnav__lnk""#).count(), 5);
    assert!(
        html.contains(r#"href="/storage" aria-current="page">Storage"#),
        "{html}"
    );
    assert!(html.contains(r#"class="ui-filter is-active" href="/storage?tab=scene" aria-current="page">Scene<span class="sto__n">2</span>"#), "{html}");
    assert!(
        html.contains(r#"href="/storage?tab=player">Player<span class="sto__n">1</span>"#),
        "{html}"
    );
    assert!(
        html.contains(
            r#"data-key="score" data-json="{
  &quot;best&quot;: 9
}""#
        ),
        "the editor opens with pretty JSON: {html}"
    );
    assert!(
        html.contains(r#"data-key="&lt;name&gt;" data-json="&quot;a &amp; b&quot;""#),
        "escaped: {html}"
    );
    assert!(
        html.contains("<span class=\"sto__val\">a &amp; b</span>"),
        "strings show verbatim: {html}"
    );
    assert!(
        html.contains(r#"name="upstream"><span class="knob__k">Use upstream storage</span>"#),
        "{html}"
    );
    assert!(!html.contains(r#"name="upstream" checked"#));
    assert!(
        html.contains(r#"<div class="sto__choice" data-choice hidden>"#),
        "the service choice hides while local"
    );
    assert!(
        html.contains("Values live in this project's <code>.dcl-one/storage.sqlite</code>"),
        "{html}"
    );
    assert!(html.contains("Recent writes (3)"), "{html}");
    assert!(
        html.contains(r#"scene/score <span class="sto__src">scene</span>"#),
        "{html}"
    );
    assert!(html.contains(r#"href="/storage/export" download="server-storage.json""#));
    assert!(html.contains(r#"data-act="clear" data-what="every scene value""#));
    assert!(html.contains(r#"name="merge" checked"#));
    assert!(html.contains("replacement asks for confirmation"));
    assert!(html.contains("numbers keep their JSON types"));

    let env = page(&st, "tab=env").await;
    assert!(
        env.contains(r#"href="/storage?tab=env" aria-current="page">Environment"#),
        "{env}"
    );
    assert!(
        env.contains(r#"data-key="SECRET" data-json="hunter2""#),
        "{env}"
    );
    assert!(env.contains("<span class=\"sto__val\">\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}</span>"), "masked: {env}");
    assert!(env.contains(r#"data-act="reveal""#));
    assert!(
        env.contains(r#"<span class="sto__meta">from .env</span>"#),
        "{env}"
    );
    assert!(
        !env.contains(r#"data-what="every runtime environment override""#),
        "nothing to clear: only .env rows"
    );

    let players = page(&st, "tab=player").await;
    assert!(
        players.contains(
            r#"href="/storage?tab=player&amp;player=0xabcdefabcdefabcdefabcdefabcdefabcdefabcd">0xabcd…abcd <span class="sto__n">1</span>"#
        ),
        "{players}"
    );
    assert!(players.contains("Pick a wallet address"));
    let one = page(
        &st,
        "tab=player&player=0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD",
    )
    .await;
    assert!(
        one.contains(
            r#"data-scope="player" data-address="0xabcdefabcdefabcdefabcdefabcdefabcdefabcd""#
        ),
        "{one}"
    );
    assert!(one.contains(r#"data-key="lives" data-json="3""#), "{one}");
    assert!(one.contains(r#"data-what="every value of this player""#));
    assert!(
        one.contains(r#"href="/storage?tab=player&amp;player=0xabcdefabcdefabcdefabcdefabcdefabcdefabcd" aria-current="true""#),
        "{one}"
    );
}

#[tokio::test]
async fn the_target_switch_persists_and_the_page_reflects_it() {
    let _guard = crate::deploy::ENV_LOCK.lock().await;
    crate::remove_test_env("DCL_PRIVATE_KEY");
    let tmp = Tmp::new("sto-target");
    let st = st(&tmp);
    let tok = super::deploy_page::token(&st).to_string();
    let submit = |form: &str| {
        let st = st.clone();
        let form = target_form(form);
        async move {
            sp::set_target(
                State(st),
                ConnectInfo(LOCAL),
                headers("ui"),
                axum::Form(form),
            )
            .await
        }
    };
    let resp = submit(&format!("token={tok}&upstream=on&service=zone&tab=env")).await;
    assert_eq!(resp.status(), StatusCode::SEE_OTHER);
    assert_eq!(resp.headers()[header::LOCATION], "/storage?tab=env");
    assert_eq!(
        storage::open(&root(&st)).unwrap().target().unwrap(),
        Target::Zone
    );

    let html = page(&st, "tab=env").await;
    assert!(html.contains(r#"name="upstream" checked"#), "{html}");
    assert!(
        html.contains(r#"<div class="sto__choice" data-choice>"#),
        "the choice shows"
    );
    assert!(html.contains(r#"value="zone" checked"#), "{html}");
    assert!(html.contains(r#"data-target="zone""#));
    assert!(html.contains("Every request goes to <code>https://storage.decentraland.zone</code> for parcel 1,2, but nothing here can sign them"), "{html}");
    assert!(!html.contains("Recent writes"), "the log is local-only");
    assert!(
        html.contains("switch storage back to local to use them"),
        "{html}"
    );

    let bad = submit(&format!(
        "token={tok}&upstream=on&service=custom&url=ftp%3A%2F%2Fx"
    ))
    .await;
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
    let none = submit(&format!("token={tok}&upstream=on&service=custom&url=")).await;
    assert_eq!(none.status(), StatusCode::BAD_REQUEST);
    let custom = submit(&format!(
        "token={tok}&upstream=on&service=custom&url=http%3A%2F%2Flocalhost%3A5199%2Fstorage%2F"
    ))
    .await;
    assert_eq!(custom.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        storage::open(&root(&st)).unwrap().target().unwrap(),
        Target::Custom("http://localhost:5199/storage".into())
    );
    let html = page(&st, "").await;
    assert!(html.contains(r#"value="custom" checked"#), "{html}");
    assert!(
        html.contains(
            r#"value="http://localhost:5199/storage" aria-label="Custom storage service URL">"#
        ),
        "the url input is shown: {html}"
    );

    let back = submit(&format!("token={tok}&service=org")).await;
    assert_eq!(back.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        storage::open(&root(&st)).unwrap().target().unwrap(),
        Target::Local
    );
    let stale = submit("token=nope&upstream=on&service=org").await;
    assert_eq!(stale.status(), StatusCode::FORBIDDEN);
    let remote = sp::set_target(
        State(st.clone()),
        ConnectInfo(REMOTE),
        headers("ui"),
        axum::Form(target_form(&format!("token={tok}&upstream=on&service=org"))),
    )
    .await;
    assert_eq!(remote.status(), StatusCode::FORBIDDEN);
}

type Seen = Arc<Mutex<Vec<(String, String, HeaderMap, String)>>>;

/// A stand-in storage service that records every request and answers with
/// a fixed body, so the proxy's signing and relaying can be read back.
async fn mock_service(status: StatusCode, body: &'static str) -> (String, Seen) {
    let seen: Seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = axum::Router::new().fallback(
        move |method: axum::http::Method, uri: Uri, headers: HeaderMap, body_in: String| {
            let log = log.clone();
            async move {
                log.lock()
                    .unwrap()
                    .push((method.to_string(), uri.to_string(), headers, body_in));
                (status, [(header::CONTENT_TYPE, "application/json")], body)
            }
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}"), seen)
}

#[tokio::test]
async fn a_service_target_forwards_signed_requests_and_relays_the_answer() {
    let _guard = crate::deploy::ENV_LOCK.lock().await;
    crate::set_test_env(
        "DCL_PRIVATE_KEY",
        "0x0123456789012345678901234567890123456789012345678901234567890123",
    );
    let tmp = Tmp::new("sto-proxy");
    let st = st(&tmp);
    let (base, seen) = mock_service(StatusCode::CREATED, r#"{"value":"from the service"}"#).await;
    storage::open(&root(&st))
        .unwrap()
        .set_target(&Target::Custom(format!("{base}/storage")))
        .unwrap();

    let (status, body) =
        json_of(put_scene(&st, "hi there", r#"{"value":[1]}"#, "scene").await).await;
    assert_eq!(
        (status, body),
        (201, json!({ "value": "from the service" })),
        "relayed as answered"
    );
    {
        let seen = seen.lock().unwrap();
        let (method, uri, headers, body) = &seen[0];
        assert_eq!(
            (method.as_str(), uri.as_str()),
            ("PUT", "/storage/values/hi%20there")
        );
        assert_eq!(body, r#"{"value":[1]}"#);
        assert_eq!(headers[SOURCE_HEADER], "scene");
        assert_eq!(headers["x-identity-metadata"], r#"{"parcel":"1,2"}"#);
        assert!(headers.contains_key("x-identity-timestamp"));
        let link: Value =
            serde_json::from_str(headers["x-identity-auth-chain-1"].to_str().unwrap()).unwrap();
        assert_eq!(link["type"], "ECDSA_SIGNED_ENTITY");
        assert!(
            link["payload"]
                .as_str()
                .unwrap()
                .starts_with("put:/storage/values/hi%20there:"),
            "{link}"
        );
        assert!(!headers.contains_key("x-confirm-delete-all"));
    }
    assert!(
        storage::open(&root(&st))
            .unwrap()
            .get(Scope::Scene, "hi there")
            .unwrap()
            .is_none(),
        "nothing lands locally while a service is the target"
    );

    let clear = sp::scene_clear(
        State(st.clone()),
        ConnectInfo(LOCAL),
        confirm(headers("cli")),
        uri("/values"),
    )
    .await;
    assert_eq!(clear.status(), StatusCode::CREATED);
    {
        let seen = seen.lock().unwrap();
        let (method, uri, headers, _) = &seen[1];
        assert_eq!(
            (method.as_str(), uri.as_str()),
            ("DELETE", "/storage/values")
        );
        assert_eq!(
            headers["x-confirm-delete-all"], "true",
            "the confirm header rides along"
        );
    }
    let list = sp::scene_list(
        State(st.clone()),
        ConnectInfo(LOCAL),
        headers("test"),
        uri("/values?prefix=a&limit=5"),
        Query(sp::ListQuery::default()),
    )
    .await;
    assert_eq!(list.status(), StatusCode::CREATED);
    assert_eq!(
        seen.lock().unwrap()[2].1,
        "/storage/values?prefix=a&limit=5",
        "the query is forwarded verbatim"
    );

    let html = page(&st, "").await;
    assert!(html.contains("signed as 0x"), "{html}");
    assert!(html.contains("(DCL_PRIVATE_KEY)"), "{html}");
    assert!(
        html.contains(r#"<p class="note sto__problem">the service answered HTTP 201"#),
        "a listing that is not a 200 is reported: {html}"
    );

    crate::remove_test_env("DCL_PRIVATE_KEY");
    storage::open(&root(&st))
        .unwrap()
        .set_target(&Target::Custom("http://127.0.0.1:1".into()))
        .unwrap();
    let (status, body) = json_of(get_scene(&st, "k", LOCAL).await).await;
    assert_eq!(status, 502);
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("could not reach the storage service"),
        "{body}"
    );
    let (status, body) =
        json_of(sp::export(State(st.clone()), ConnectInfo(LOCAL), headers("test")).await).await;
    assert_eq!(status, 409, "{body}");
}

#[tokio::test]
async fn a_service_listing_fills_the_page() {
    let _guard = crate::deploy::ENV_LOCK.lock().await;
    crate::remove_test_env("DCL_PRIVATE_KEY");
    let tmp = Tmp::new("sto-proxy-page");
    let st = st(&tmp);
    let (base, seen) = mock_service(
        StatusCode::OK,
        r#"{"data":[{"key":"remote","value":{"n":1}}],"pagination":{"offset":0,"total":40}}"#,
    )
    .await;
    storage::open(&root(&st))
        .unwrap()
        .set_target(&Target::Custom(base))
        .unwrap();
    let html = page(
        &st,
        "tab=player&player=0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD",
    )
    .await;
    assert!(html.contains(r#"data-key="remote""#), "{html}");
    assert!(html.contains("Showing 1 of 40 keys"), "{html}");
    assert!(html.contains(
        "/storage?tab=player&amp;player=0xabcdefabcdefabcdefabcdefabcdefabcdefabcd&amp;offset=1"
    ));
    assert!(html.contains("nothing here can sign them"), "{html}");
    let seen = seen.lock().unwrap();
    assert_eq!(
        seen[0].1,
        "/players/0xabcdefabcdefabcdefabcdefabcdefabcdefabcd/values?limit=100&offset=0"
    );
    assert!(
        !seen[0].2.contains_key("x-identity-auth-chain-0"),
        "unsigned when nobody can sign"
    );
    assert_eq!(seen[0].2[SOURCE_HEADER], "ui");
}

#[tokio::test]
async fn snapshots_export_and_import_through_the_routes() {
    let tmp = Tmp::new("sto-snapshot");
    let st = st(&tmp);
    put_scene(&st, "w", r#"{"value":1}"#, "scene").await;
    let resp = sp::export(State(st.clone()), ConnectInfo(LOCAL), headers("test")).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()[header::CONTENT_DISPOSITION],
        "attachment; filename=\"server-storage.json\""
    );
    let snapshot: Value = serde_json::from_str(&body_text(resp).await).unwrap();
    assert_eq!(
        snapshot,
        json!({ "env": {}, "world": { "w": 1 }, "players": {} })
    );

    let import = |query: &str, body: &str, peer: SocketAddr| {
        let st = st.clone();
        let q = sp::ImportQuery {
            merge: query.strip_prefix("merge=").map(str::to_string),
        };
        let body = body.to_string();
        async move {
            json_of(
                sp::import(
                    State(st),
                    ConnectInfo(peer),
                    headers("ui"),
                    Query(q),
                    Bytes::from(body),
                )
                .await,
            )
            .await
        }
    };
    let (status, body) = import(
        "merge=1",
        r#"{"world":{"x":2},"players":{"0xA":{"k":"v"}}}"#,
        LOCAL,
    )
    .await;
    assert_eq!(
        (status, body.clone()),
        (
            200,
            json!({ "merged": true, "counts": { "scene": 2, "player": 1, "env": 0 } })
        ),
        "{body}"
    );
    let (status, body) = import("", r#"{"world":{"only":true}}"#, LOCAL).await;
    assert_eq!(status, 200);
    assert_eq!(body["counts"], json!({ "scene": 1, "player": 0, "env": 0 }));
    assert_eq!(import("", "[]", LOCAL).await.0, 400);
    assert_eq!(import("", "nope", LOCAL).await.0, 400);
    assert_eq!(import("", "{}", REMOTE).await.0, 403);
    let db = storage::open(&root(&st)).unwrap();
    assert_eq!(db.get(Scope::Scene, "only").unwrap(), Some(json!(true)));
    assert_eq!(db.activity(3).unwrap()[0].op, "import");
}

#[tokio::test]
async fn without_a_scene_the_routes_say_so() {
    let st = Arc::new(state(Vec::new()));
    let (status, body) = json_of(get_scene(&st, "k", LOCAL).await).await;
    assert_eq!(status, 503);
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .contains("no scene is loaded")
    );
    let html = page(&st, "").await;
    assert!(html.contains("No scene is loaded, so there is no storage to show."));
}

#[test]
fn the_start_line_names_the_target_the_signer_and_the_switch() {
    let base = "http://127.0.0.1:8000/";
    assert_eq!(
        sp::start_line(&Target::Local, None, base),
        "Storage: local SQLite (.dcl-one/storage.sqlite); switch at http://127.0.0.1:8000/storage"
    );
    assert_eq!(
        sp::start_line(&Target::Zone, None, base),
        "Storage: storage.decentraland.zone, unsigned until DCL_PRIVATE_KEY is set or a wallet connects on http://127.0.0.1:8000/deploy; switch at http://127.0.0.1:8000/storage"
    );
    let key = crate::storage_remote::Signer::Key(
        "0x0123456789012345678901234567890123456789012345678901234567890123".to_string(),
    );
    let line = sp::start_line(
        &Target::Custom("http://localhost:5199/storage".into()),
        Some(&key),
        base,
    );
    assert!(
        line.starts_with("Storage: http://localhost:5199/storage, signed by 0x"),
        "{line}"
    );
    assert!(
        line.ends_with("(DCL_PRIVATE_KEY); switch at http://127.0.0.1:8000/storage"),
        "{line}"
    );
}

#[tokio::test]
async fn upstream_html_reads_keep_the_route_capability_gate() {
    let tmp = Tmp::new("sto-page-gate");
    let st = st(&tmp);
    let (base, seen) =
        mock_service(StatusCode::OK, r#"{"data":[],"pagination":{"total":0}}"#).await;
    storage::open(&root(&st))
        .unwrap()
        .set_target(&Target::Custom(base))
        .unwrap();
    let mut browser = tokenless("test");
    browser.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
    let mut foreign = browser.clone();
    foreign.insert(
        header::ORIGIN,
        HeaderValue::from_static("https://example.com"),
    );
    foreign.insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", st.token)).unwrap(),
    );
    for (peer, h, expected) in [
        (REMOTE, headers("test"), StatusCode::FORBIDDEN),
        (LOCAL, browser.clone(), StatusCode::UNAUTHORIZED),
        (LOCAL, foreign, StatusCode::FORBIDDEN),
    ] {
        let response = sp::page(
            State(st.clone()),
            ConnectInfo(peer),
            h,
            Query(sp::PageQuery::default()),
        )
        .await;
        assert_eq!(response.status(), expected);
    }
    assert!(
        seen.lock().unwrap().is_empty(),
        "refused HTML must not forward signed requests"
    );
    browser.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    browser.insert("sec-fetch-dest", HeaderValue::from_static("document"));
    assert_eq!(
        sp::page(
            State(st.clone()),
            ConnectInfo(LOCAL),
            browser.clone(),
            Query(sp::PageQuery::default())
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED,
        "the headers of a navigation are not the browser that opened the edit link"
    );
    assert!(seen.lock().unwrap().is_empty());
    browser.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!("{}={}", st.page_key_cookie(), st.page_key)).unwrap(),
    );
    assert_eq!(
        sp::page(
            State(st),
            ConnectInfo(LOCAL),
            browser,
            Query(sp::PageQuery::default())
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert_eq!(
        seen.lock().unwrap().len(),
        1,
        "top-level local authoring navigation still works"
    );
}

#[test]
fn storage_browser_keeps_import_and_edit_drafts_safe() {
    let output = std::process::Command::new("node")
        .arg("scripts/storage-ui.test.mjs")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .expect("node is required for the browser contract tests");
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
async fn storage_pages_preserve_the_scope_and_player() {
    let tmp = Tmp::new("sto-paging");
    let st = st(&tmp);
    let db = storage::open(&root(&st)).unwrap();
    for n in 0..101 {
        db.set(Scope::Scene, &format!("key{n:03}"), &json!(n), "test")
            .unwrap();
    }
    let first = page(&st, "").await;
    assert!(first.contains("/storage?tab=scene&amp;offset=100"));
    assert!(!first.contains(r#"data-key="key100""#));
    let second = page(&st, "offset=100").await;
    assert!(second.contains(r#"data-key="key100""#));
    assert!(!second.contains(r#"data-key="key000""#));
    assert!(second.contains("/storage?tab=scene&amp;offset=0"));
}
