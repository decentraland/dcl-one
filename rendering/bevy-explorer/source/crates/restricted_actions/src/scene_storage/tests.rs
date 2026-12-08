use super::*;
use common::rpc::{SceneStorageCall, SceneStorageRequest};

fn call(method: &str, path: &str, query: Option<&str>) -> Result<StorageCall, SceneStorageError> {
    validate(method, path, query, None, None)
}

#[test]
fn accepts_the_storage_routes_as_given() {
    for path in [
        "/values",
        "/values/key",
        "/values/a%2Fb%20c",
        "/players/0xabc/values/k",
        "/env/MY_KEY",
        "/values/v1.2",
    ] {
        let valid = call("get", path, None).unwrap();
        assert_eq!((valid.method.as_str(), valid.path.as_str()), ("GET", path));
    }
    let valid = call("Delete", "/values/k", Some("prefix=a%2F&limit=5")).unwrap();
    assert_eq!(valid.method, "DELETE");
    assert_eq!(valid.query.as_deref(), Some("prefix=a%2F&limit=5"));
    // an empty query is no query
    assert_eq!(call("GET", "/values", Some("")).unwrap().query, None);
}

#[test]
fn refuses_anything_but_a_storage_route() {
    for path in [
        "",
        "values",
        "/",
        "/content/x",
        "/Values/k",
        "/valuesx",
        "//values",
        "/values//k",
        "/values/",
        "/values/.",
        "/values/..",
        "/values/%2e%2E",
        "/values/%2E",
        "/values/../env/k",
        "/values/a b",
        "/values/a\\b",
        "/values/a?b",
        "/values/a#b",
        "/values/%zz",
        "/values/%2",
        "/values/ü",
        "https://storage.example/values",
    ] {
        assert_eq!(
            call("GET", path, None),
            Err(SceneStorageError::InvalidRequest),
            "{path:?}"
        );
    }
    let long = format!("/values/{}", "a".repeat(MAX_PATH_BYTES));
    assert_eq!(
        call("GET", &long, None),
        Err(SceneStorageError::InvalidRequest)
    );
}

#[test]
fn refuses_other_methods_and_malformed_queries_bodies_and_types() {
    for method in ["HEAD", "PATCH", "OPTIONS", "", "GET "] {
        assert_eq!(
            call(method, "/values", None),
            Err(SceneStorageError::InvalidRequest),
            "{method:?}"
        );
    }
    for query in ["a=b#c", "a=%zz", "a b", "a=\n"] {
        assert_eq!(
            call("GET", "/values", Some(query)),
            Err(SceneStorageError::InvalidRequest),
            "{query:?}"
        );
    }
    let too_big = vec![0; MAX_REQUEST_BYTES + 1];
    assert_eq!(
        validate("PUT", "/values/k", None, Some(too_big), None),
        Err(SceneStorageError::InvalidRequest)
    );
    assert!(validate(
        "PUT",
        "/values/k",
        None,
        Some(vec![0; MAX_REQUEST_BYTES]),
        None
    )
    .is_ok());
    for content_type in ["", "a\r\nx-injected: 1"] {
        assert_eq!(
            validate(
                "PUT",
                "/values/k",
                None,
                None,
                Some(content_type.to_owned())
            ),
            Err(SceneStorageError::InvalidRequest),
            "{content_type:?}"
        );
    }
}

#[test]
fn matches_exactly_the_two_hardcoded_https_hosts() {
    for (uri, route) in [
        (
            "https://storage.decentraland.org/values/a%2Fb?x=%20",
            Some(("/values/a%2Fb", Some("x=%20"))),
        ),
        (
            "https://storage.decentraland.zone/env/K",
            Some(("/env/K", None)),
        ),
        // a host is any case, and an explicit default port is the default port
        (
            "https://STORAGE.Decentraland.ORG/values",
            Some(("/values", None)),
        ),
        (
            "https://storage.decentraland.org:443/values",
            Some(("/values", None)),
        ),
        (
            "https://storage.decentraland.org/values#f",
            Some(("/values", None)),
        ),
        ("https://storage.decentraland.org:8443/values", None),
        ("http://storage.decentraland.org/values", None),
        ("https://user@storage.decentraland.org/values", None),
        ("https://user:pw@storage.decentraland.org/values", None),
        ("https://storage.decentraland.org./values", None),
        ("https://storage.decentraland.org.example.com/values", None),
        ("https://storage.decentraland.today/values", None),
        ("https://storage.example/values", None),
        // a preview realm's storage
        ("http://localhost:8000/values", None),
        ("http://127.0.0.1:8000/values", None),
        ("not a url", None),
    ] {
        let found = hardcoded_storage_route(uri);
        assert_eq!(
            found.as_ref().map(|(p, q)| (p.as_str(), q.as_deref())),
            route,
            "{uri}"
        );
    }
}

fn signed_fetch(uri: &str, body: Option<&str>) -> SignRequest {
    SignRequest {
        method: "PUT".into(),
        uri: uri.into(),
        body_hash: body.map(|_| "a".repeat(64)),
        body: body.map(str::to_owned),
        content_type: Some("application/json".into()),
        takes_performed: true,
        response: RpcResultSender::channel().0,
    }
}

fn get_headers(uri: &str, body: Option<&str>) -> SignRequest {
    SignRequest {
        body: None,
        content_type: None,
        takes_performed: false,
        ..signed_fetch(uri, body)
    }
}

#[test]
fn only_a_servers_signed_fetch_to_a_hardcoded_host_is_a_storage_request() {
    let to_storage = RpcCall::SignRequest(signed_fetch(
        "https://storage.decentraland.org/values/k?x=1",
        Some("{}"),
    ));
    let Some((Reply::SignedFetch(_), Ok(call))) = storage_request(&to_storage, true) else {
        panic!("a server sends it itself")
    };
    assert_eq!(
        call,
        StorageCall {
            method: "PUT".into(),
            path: "/values/k".into(),
            query: Some("x=1".into()),
            body: Some(b"{}".to_vec()),
            content_type: Some("application/json".into()),
        }
    );
    // clients sign it as any other
    assert!(storage_request(&to_storage, false).is_none());
    // getHeaders is signed, never sent
    let headers_only = RpcCall::SignRequest(get_headers(
        "https://storage.decentraland.org/values/k?x=1",
        Some("{}"),
    ));
    assert!(storage_request(&headers_only, true).is_none());
    // other hosts are signed as before
    let elsewhere = RpcCall::SignRequest(signed_fetch("https://storage.example/values/k", None));
    assert!(storage_request(&elsewhere, true).is_none());
    // a path that is no storage route is the engine's to answer
    let other = RpcCall::SignRequest(signed_fetch(
        "https://storage.decentraland.zone/content",
        None,
    ));
    assert!(matches!(
        storage_request(&other, true),
        Some((_, Err(SceneStorageError::InvalidRequest)))
    ));
    // a signed body that did not cross is refused
    let mut unsent = signed_fetch("https://storage.decentraland.org/values/k", Some("{}"));
    unsent.body = None;
    assert!(matches!(
        storage_request(&RpcCall::SignRequest(unsent), true),
        Some((_, Err(SceneStorageError::InvalidRequest)))
    ));
    // SceneStorage is always a storage request
    let scene_storage = RpcCall::SceneStorage(SceneStorageRequest {
        method: "GET".into(),
        path: "/env/K".into(),
        query: None,
        body: None,
        content_type: None,
        response: RpcResultSender::channel().0,
    });
    assert!(matches!(
        storage_request(&scene_storage, false),
        Some((Reply::SceneStorage(_), Ok(_)))
    ));
}

#[test]
fn a_signed_fetch_sees_refused_routes_as_the_service_would_answer_them() {
    let refused = |error| as_fetch_answer(SceneStorageAnswer::refused(error));
    assert_eq!(refused(SceneStorageError::InvalidRequest).status, Some(404));
    assert_eq!(refused(SceneStorageError::RateLimited).status, Some(429));
    for error in [SceneStorageError::Unavailable, SceneStorageError::Network] {
        assert_eq!(refused(error), SceneStorageAnswer::refused(error));
    }
    let answered = SceneStorageAnswer::answered(200, b"x".to_vec(), None);
    assert_eq!(as_fetch_answer(answered.clone()), answered);
}

#[test]
fn only_an_https_storage_service_without_credentials_is_sent_to() {
    for storage in [
        "http://storage.example",
        "http://gateway-storage.catalyst.svc.cluster.local:8081",
        "https://user:pw@storage.example",
        "https://storage.example/?x=1",
        "storage.example",
    ] {
        assert!(storage_base(storage).is_err(), "{storage}");
    }
    assert!(storage_base("https://storage.example").is_ok());
    assert!(storage_base("https://storage.example:8443/world-storage").is_ok());
}

#[test]
fn the_target_is_the_base_path_then_the_route_as_given() {
    let route = call("PUT", "/players/0xab/values/a%2Fb%2e", Some("x=%2F&y")).unwrap();
    for (base, expected) in [
        (
            "https://storage.example",
            "https://storage.example/players/0xab/values/a%2Fb%2e?x=%2F&y",
        ),
        (
            "https://storage.example:8443/world-storage/",
            "https://storage.example:8443/world-storage/players/0xab/values/a%2Fb%2e?x=%2F&y",
        ),
    ] {
        let url = target_url(&storage_base(base).unwrap(), &route).unwrap();
        assert_eq!(url.as_str(), expected);
    }
}

fn delegation(expiration: i64) -> StorageDelegation {
    let mut ephemeral = wallet::Wallet::default();
    ephemeral.finalize_as_guest_with_seed([7; 32]);
    StorageDelegation {
        wallet: ephemeral,
        scope_header: "scope".to_owned(),
        meta: r#"{"signer":"dcl:authoritative-server"}"#.to_owned(),
        world: "world.dcl.eth".to_owned(),
        scene_id: "scene".to_owned(),
        parcel: "0,0".to_owned(),
        expiration,
    }
}

#[test]
fn storage_is_unavailable_unless_a_server_holds_the_scenes_delegation() {
    let delegations = StorageDelegations {
        by_scene: std::collections::HashMap::from([
            ("scene".to_owned(), delegation(i64::MAX)),
            ("lapsed".to_owned(), delegation(10)),
        ]),
        fallback: None,
    };
    assert!(delegation_for(Some(&delegations), true, "scene", 100).is_some());
    // a client, no delegations, another scene, a lapsed one
    assert!(delegation_for(Some(&delegations), false, "scene", 100).is_none());
    assert!(delegation_for(None, true, "scene", 100).is_none());
    assert!(delegation_for(Some(&delegations), true, "other", 100).is_none());
    assert!(delegation_for(Some(&delegations), true, "lapsed", 100).is_none());

    let valid = || call("GET", "/values/k", None);
    let storage = "https://storage.example";
    assert_eq!(
        admit(valid(), None, 0, storage).err().unwrap(),
        SceneStorageError::Unavailable
    );
    // with no delegation, nothing about the request is told
    assert_eq!(
        admit(call("GET", "/content", None), None, 0, storage)
            .err()
            .unwrap(),
        SceneStorageError::Unavailable
    );
    let held = delegation(i64::MAX);
    assert_eq!(
        admit(call("GET", "/content", None), Some(&held), 0, storage)
            .err()
            .unwrap(),
        SceneStorageError::InvalidRequest
    );
    assert_eq!(
        admit(valid(), Some(&held), 0, "http://storage.example")
            .err()
            .unwrap(),
        SceneStorageError::Unavailable
    );
    let (url, _, _) = admit(valid(), Some(&held), MAX_IN_FLIGHT_PER_SCENE - 1, storage).unwrap();
    assert_eq!(url.as_str(), "https://storage.example/values/k");
    assert_eq!(
        admit(valid(), Some(&held), MAX_IN_FLIGHT_PER_SCENE, storage)
            .err()
            .unwrap(),
        SceneStorageError::RateLimited
    );
}

#[test]
fn the_in_flight_cap_is_above_a_scenes_own_fetch_slots() {
    const SCENE_FETCH_SLOTS: usize = 5;
    const { assert!(MAX_IN_FLIGHT_PER_SCENE > SCENE_FETCH_SLOTS) };
    const { assert!(remote::MAX_RESPONSE_BYTES >= 10 * 1024 * 1024) };
}

// ---- the system, as a client's engine runs it ----

fn app() -> App {
    bevy::tasks::IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
    let mut app = App::new();
    app.add_plugins(common::util::UtilsPlugin)
        .add_event::<RpcCallEvent>()
        .add_systems(Update, (handle_scene_storage, answer_scene_storage).chain());
    app
}

#[test]
fn a_client_answers_scene_storage_unavailable_and_leaves_signed_fetches_alone() {
    let mut app = app();
    let scene = app.world_mut().spawn_empty().id();
    let origin = RpcOrigin::Scene {
        entity: scene,
        hash: "scene".into(),
    };
    let (response, mut answer) = RpcResultSender::channel();
    app.world_mut().send_event(RpcCallEvent {
        origin: origin.clone(),
        call: RpcCall::SceneStorage(SceneStorageRequest {
            method: "GET".into(),
            path: "/values/k".into(),
            query: None,
            body: None,
            content_type: None,
            response,
        }),
    });
    let (response, mut fetched) = RpcResultSender::channel();
    let mut request = signed_fetch("https://storage.decentraland.org/values/k", None);
    request.response = response;
    app.world_mut().send_event(RpcCallEvent {
        origin,
        call: RpcCall::SignRequest(request),
    });
    app.update();

    assert_eq!(
        answer.try_recv().unwrap(),
        SceneStorageAnswer::refused(SceneStorageError::Unavailable)
    );
    // `handle_sign_request` answers it
    assert!(matches!(
        fetched.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    ));
}

/// A scene's signing requests to the configured storage service, when that is not a hardcoded
/// host, are signed as for any other host, with the engine wallet: never with the storage
/// delegation, which only `~system/SceneStorage` and the hardcoded-host path use.
#[test]
fn signing_requests_to_the_configured_storage_service_get_no_delegation() {
    use bevy::asset::io::memory::MemoryAssetReader;
    use common::base_domain::{service, set_services, Service};

    const STORAGE: &str = "https://storage.example";
    set_services([(Service::Storage, STORAGE)]).unwrap();
    assert_eq!(service(Service::Storage), STORAGE);

    bevy::tasks::IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
    let ipfs = ipfs::IpfsResource {
        inner: std::sync::Arc::new(ipfs::IpfsIo::new(
            false,
            Box::new(MemoryAssetReader { root: default() }),
            None,
            default(),
            1,
            tokio::sync::mpsc::unbounded_channel().0,
        )),
    };
    ipfs.add_collection(
        "scene".into(),
        default(),
        None,
        Some(r#"{"main":"bin/index.js","scene":{"base":"0,0","parcels":["0,0"]}}"#.into()),
    );
    let mut engine = wallet::Wallet::default();
    engine.finalize_as_guest_with_seed([9; 32]);
    let mut profile = comms::profile::CurrentUserProfile::default();
    profile.profile = Some(default());

    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .add_event::<RpcCallEvent>()
        .add_event::<system_bridge::SystemApi>()
        .insert_resource(ipfs)
        .insert_resource(engine)
        .insert_resource(profile)
        .insert_resource(StorageDelegations {
            by_scene: std::collections::HashMap::from([("scene".to_owned(), delegation(i64::MAX))]),
            fallback: None,
        })
        .init_resource::<common::structs::CurrentRealm>()
        .init_resource::<comms::global_crdt::SceneRealms>()
        .init_resource::<comms::ServerSceneRooms>()
        .init_resource::<common::structs::PreviewMode>()
        .add_systems(Update, crate::handle_sign_request);
    let scene = app.world_mut().spawn_empty().id();
    let origin = RpcOrigin::Scene {
        entity: scene,
        hash: "scene".into(),
    };
    let uri = format!("{STORAGE}/values/k");
    let mut waiting = Vec::new();
    for mut request in [get_headers(&uri, None), signed_fetch(&uri, None)] {
        let (response, answer) = RpcResultSender::channel();
        request.response = response;
        app.world_mut().send_event(RpcCallEvent {
            origin: origin.clone(),
            call: RpcCall::SignRequest(request),
        });
        waiting.push(answer);
    }

    let mut signed = Vec::new();
    for _ in 0..500 {
        app.update();
        waiting.retain_mut(|rx| {
            let Ok(answer) = rx.try_recv() else {
                return true;
            };
            let Ok(SignReply::Headers(headers)) = answer else {
                panic!("signed, not sent: {answer:?}");
            };
            signed.push(headers);
            false
        });
        if waiting.is_empty() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    assert_eq!(signed.len(), 2, "both requests are signed");
    for headers in signed {
        let header = |name: &str| {
            headers
                .iter()
                .find(|(given, _)| given.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.clone())
        };
        assert_eq!(header("x-authoritative-scope"), None);
        let meta: serde_json::Value =
            serde_json::from_str(&header("x-identity-metadata").unwrap()).unwrap();
        assert_eq!(meta["signer"], "decentraland-kernel-scene");
        assert_eq!(meta["sceneId"], "scene");
    }
}

// ---- the network boundary, against local listeners ----

use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
};

/// What a listener received: the request line, lowercased headers and the body.
#[derive(Debug, Default, Clone)]
struct Received {
    line: String,
    headers: std::collections::HashMap<String, String>,
    body: Vec<u8>,
}

/// A one-request-per-connection HTTP listener on loopback that answers every request with
/// `reply` and records what it received.
fn listener(reply: Vec<u8>) -> (String, Arc<Mutex<Vec<Received>>>) {
    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    std::thread::spawn(move || {
        for stream in socket.incoming() {
            let Ok(mut stream) = stream else { return };
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            let head_end = loop {
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break None;
                }
                raw.extend_from_slice(&buf[..n]);
                if let Some(i) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break Some(i);
                }
            };
            let Some(head_end) = head_end else { continue };
            let head = String::from_utf8_lossy(&raw[..head_end]).to_string();
            let mut lines = head.split("\r\n");
            let line = lines.next().unwrap_or_default().to_owned();
            let headers: std::collections::HashMap<_, _> = lines
                .filter_map(|l| l.split_once(':'))
                .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
                .collect();
            let length: usize = headers
                .get("content-length")
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            let mut body = raw[head_end + 4..].to_vec();
            while body.len() < length {
                let n = stream.read(&mut buf).unwrap_or(0);
                if n == 0 {
                    break;
                }
                body.extend_from_slice(&buf[..n]);
            }
            record.lock().unwrap().push(Received {
                line,
                headers,
                body,
            });
            let _ = stream.write_all(&reply);
        }
    });
    (base, seen)
}

fn http_reply(status: &str, extra: &str, body: &str) -> Vec<u8> {
    format!(
        "HTTP/1.1 {status}\r\n{extra}content-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
    .into_bytes()
}

fn run<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(future)
}

/// A server's signed fetch to a hardcoded host, as the engine sends it to the storage service at
/// `base`: what it builds is what it sends.
fn shim_target(base: &str, uri: &str, body: Option<&str>) -> (url::Url, StorageCall) {
    let Some((_, Ok(call))) = storage_request(&RpcCall::SignRequest(signed_fetch(uri, body)), true)
    else {
        panic!("not a storage request")
    };
    // `storage_base` takes https only: a loopback listener is reached through `target_url` alone
    let base = url::Url::parse(base).unwrap();
    (target_url(&base, &call).unwrap(), call)
}

#[test]
fn the_shim_sends_the_route_signed_to_the_storage_service_without_the_host() {
    let (base, seen) = listener(http_reply("201 Created", "", r#"{"ok":true}"#));
    let (url, call) = shim_target(
        &format!("{base}/world-storage"),
        "https://storage.decentraland.org/players/0xAB/values/a%2Fb%20c?x=%2F&y=1",
        Some(r#"{"v":1}"#),
    );
    let answer = run(remote::send(url, call, delegation(i64::MAX)));
    assert_eq!(
        answer,
        SceneStorageAnswer::answered(
            201,
            br#"{"ok":true}"#.to_vec(),
            Some("application/json".into())
        )
    );

    let received = seen.lock().unwrap().pop().expect("the request arrived");
    let path = "/world-storage/players/0xAB/values/a%2Fb%20c";
    assert_eq!(received.line, format!("PUT {path}?x=%2F&y=1 HTTP/1.1"));
    assert_eq!(received.body, br#"{"v":1}"#);
    assert_eq!(received.headers["content-type"], "application/json");
    assert!(!received.headers["host"].contains("decentraland"));
    // signed with the delegation, over the exact path that arrived and the body's digest
    assert_eq!(received.headers["x-authoritative-scope"], "scope");
    let link: serde_json::Value =
        serde_json::from_str(&received.headers["x-identity-auth-chain-1"]).unwrap();
    let payload = link["payload"].as_str().unwrap();
    assert!(
        payload.starts_with(&format!("put:{}:", path.to_lowercase())),
        "{payload}"
    );
    use sha2::{Digest, Sha256};
    let meta: serde_json::Value =
        serde_json::from_str(&received.headers["x-identity-metadata"]).unwrap();
    assert_eq!(
        meta["hashPayload"],
        format!("{:x}", Sha256::digest(&received.body))
    );
    assert_eq!(meta["signer"], "dcl:authoritative-server");
}

#[test]
fn a_redirect_is_never_followed_with_the_signature() {
    let (elsewhere, stolen) = listener(http_reply("200 OK", "", "{}"));
    let (base, seen) = listener(http_reply(
        "302 Found",
        &format!("location: {elsewhere}/steal\r\n"),
        "",
    ));
    let (url, call) = shim_target(&base, "https://storage.decentraland.zone/env/K", None);
    let answer = run(remote::send(url, call, delegation(i64::MAX)));
    assert_eq!(answer.status, Some(302));
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert!(stolen.lock().unwrap().is_empty());
}

#[test]
fn an_answer_past_the_response_cap_is_a_network_error() {
    let fits = "x".repeat(remote::MAX_RESPONSE_BYTES);
    let (base, _) = listener(http_reply("200 OK", "", &fits));
    let (url, call) = shim_target(&base, "https://storage.decentraland.org/values", None);
    let answer = run(remote::send(url, call, delegation(i64::MAX)));
    assert_eq!(
        answer.body.map(|b| b.len()),
        Some(remote::MAX_RESPONSE_BYTES)
    );

    let over = "x".repeat(remote::MAX_RESPONSE_BYTES + 1);
    let (base, _) = listener(http_reply("200 OK", "", &over));
    let (url, call) = shim_target(&base, "https://storage.decentraland.org/values", None);
    assert_eq!(
        run(remote::send(url, call, delegation(i64::MAX))),
        SceneStorageAnswer::refused(SceneStorageError::Network)
    );
}

#[test]
fn an_unreachable_storage_service_is_a_network_error() {
    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    drop(socket);
    let (url, call) = shim_target(&base, "https://storage.decentraland.org/values", None);
    assert_eq!(
        run(remote::send(url, call, delegation(i64::MAX))),
        SceneStorageAnswer::refused(SceneStorageError::Network)
    );
}

// ---- typed operations ----

fn routed(op: SceneStorageOp) -> StorageCall {
    route(&op).unwrap().0
}

fn get(key: &str, player: Option<&str>) -> SceneStorageOp {
    SceneStorageOp::GetValue {
        key: key.into(),
        player: player.map(str::to_owned),
    }
}

fn set(key: &str, value_json: &str, player: Option<&str>) -> SceneStorageOp {
    SceneStorageOp::SetValue {
        key: key.into(),
        value_json: value_json.into(),
        player: player.map(str::to_owned),
    }
}

fn list(
    prefix: Option<&str>,
    limit: Option<u32>,
    offset: Option<u32>,
    player: Option<&str>,
) -> SceneStorageOp {
    SceneStorageOp::ListValues {
        prefix: prefix.map(str::to_owned),
        limit,
        offset,
        player: player.map(str::to_owned),
    }
}

const PLAYER: &str = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const PLAYER_PATH: &str = "/players/0xabcdef0123456789abcdef0123456789abcdef01";

#[test]
fn each_operation_builds_its_storage_route() {
    let call = routed(get("k", None));
    assert_eq!(
        (
            call.method.as_str(),
            call.path.as_str(),
            call.query,
            call.body
        ),
        ("GET", "/values/k", None, None)
    );
    let call = routed(get("k", Some(PLAYER)));
    assert_eq!(call.path, format!("{PLAYER_PATH}/values/k"));

    let call = routed(set("k", r#"{"a": [1, null]}"#, Some(PLAYER)));
    assert_eq!(
        (call.method.as_str(), call.path.as_str()),
        ("PUT", format!("{PLAYER_PATH}/values/k").as_str())
    );
    assert_eq!(call.body.unwrap(), br#"{"value":{"a": [1, null]}}"#);
    assert_eq!(call.content_type.as_deref(), Some("application/json"));

    let call = routed(SceneStorageOp::DeleteValue {
        key: "k".into(),
        player: None,
    });
    assert_eq!(
        (call.method.as_str(), call.path.as_str(), call.body),
        ("DELETE", "/values/k", None)
    );

    let call = routed(list(Some("a b/'c"), Some(10), Some(20), Some(PLAYER)));
    assert_eq!(
        (call.method.as_str(), call.path.as_str()),
        ("GET", format!("{PLAYER_PATH}/values").as_str())
    );
    assert_eq!(
        call.query.as_deref(),
        Some("prefix=a%20b%2F%27c&limit=10&offset=20")
    );

    let call = routed(SceneStorageOp::GetEnv {
        key: "MY_KEY".into(),
    });
    assert_eq!(
        (call.method.as_str(), call.path.as_str()),
        ("GET", "/env/MY_KEY")
    );
}

#[test]
fn keys_are_encoded_as_encode_uri_component_and_sent_as_built() {
    assert_eq!(
        encode_component("a/b?c%d é😀"),
        "a%2Fb%3Fc%25d%20%C3%A9%F0%9F%98%80"
    );
    assert_eq!(encode_component("-_.!~*'()"), "-_.!~*'()");
    assert_eq!(encode_component("#&=+:;,@$"), "%23%26%3D%2B%3A%3B%2C%40%24");

    let base = storage_base("https://storage.example/base/").unwrap();
    for key in [
        "a/b",
        "a?b",
        "100%",
        "a#b",
        "ключ",
        "鍵",
        "😀",
        "it's (*)!",
        "..a",
        &"鍵".repeat(255),
        &"😀".repeat(255),
    ] {
        for op in [
            get(key, None),
            set(key, "1", Some(PLAYER)),
            SceneStorageOp::GetEnv { key: key.into() },
            list(Some(key), None, None, None),
        ] {
            let call = routed(op);
            let url = target_url(&base, &call).expect("sent exactly as built");
            assert_eq!(url.path(), format!("/base{}", call.path));
            assert_eq!(url.query(), call.query.as_deref());
        }
        assert_eq!(
            routed(get(key, None)).path,
            format!("/values/{}", encode_component(key))
        );
    }
}

#[test]
fn a_player_is_a_lowercased_address() {
    assert_eq!(
        routed(list(None, None, None, Some(PLAYER))).path,
        format!("{PLAYER_PATH}/values")
    );
    for player in [
        "",
        "0x",
        "abcdef0123456789abcdef0123456789abcdef0123",
        "0Xabcdef0123456789abcdef0123456789abcdef01",
        "0xabcdef0123456789abcdef0123456789abcdef0",
        "0xabcdef0123456789abcdef0123456789abcdef012",
        "0xgbcdef0123456789abcdef0123456789abcdef01",
        "0xabcdef0123456789abcdef0123456789abcdef0/",
    ] {
        assert!(route(&get("k", Some(player))).is_err(), "{player}");
        assert!(
            route(&list(None, None, None, Some(player))).is_err(),
            "{player}"
        );
    }
}

#[test]
fn bad_keys_values_and_bounds_are_refused() {
    let long = "k".repeat(256);
    for key in ["", ".", "..", "a\0b", long.as_str()] {
        assert!(route(&get(key, None)).is_err(), "{key}");
        assert!(route(&set(key, "1", None)).is_err(), "{key}");
        assert!(route(&SceneStorageOp::GetEnv { key: key.into() }).is_err());
    }
    assert!(route(&get(&"k".repeat(255), None)).is_ok());

    for value in [
        "",
        " ",
        "{",
        "1,\"x\":2",
        "1 2",
        "undefined",
        "{'a':1}",
        "[1,]",
    ] {
        assert!(route(&set("k", value, None)).is_err(), "{value}");
    }
    for value in ["null", "0", "false", "\"\"", " [1] ", "{\"a\":{\"b\":[]}}"] {
        assert!(route(&set("k", value, None)).is_ok(), "{value}");
    }

    // the storage service decides a value's size limit; only a body past the request's own is
    // refused here
    let fits = |n: usize| format!("\"{}\"", "x".repeat(n - 2));
    let wrapping = r#"{"value":}"#.len();
    for player in [None, Some(PLAYER)] {
        assert!(route(&set("k", &fits(1024 * 1024), player)).is_ok());
        let largest = routed(set("k", &fits(MAX_REQUEST_BYTES - wrapping), player));
        assert_eq!(largest.body.map(|body| body.len()), Some(MAX_REQUEST_BYTES));
        assert!(route(&set("k", &fits(MAX_REQUEST_BYTES - wrapping + 1), player)).is_err());
    }

    // the storage service clamps a list's limit and offset
    assert_eq!(
        routed(list(None, Some(101), Some(100_001), None))
            .query
            .as_deref(),
        Some("limit=101&offset=100001")
    );
    assert_eq!(
        routed(list(None, Some(u32::MAX), Some(u32::MAX), Some(PLAYER)))
            .query
            .as_deref(),
        Some("limit=4294967295&offset=4294967295")
    );
    assert!(route(&list(Some("a\0"), None, None, None)).is_err());
    assert!(route(&list(Some(&long), None, None, None)).is_err());
}

#[test]
fn a_list_leaves_out_what_the_sdk_leaves_out() {
    for op in [
        list(None, None, None, None),
        list(Some(""), Some(0), Some(0), None),
    ] {
        let call = routed(op);
        assert_eq!((call.path.as_str(), call.query), ("/values", None));
    }
    assert_eq!(
        routed(list(None, None, Some(5), None)).query.as_deref(),
        Some("offset=5")
    );
    assert_eq!(
        routed(list(Some("p"), Some(3), None, None))
            .query
            .as_deref(),
        Some("prefix=p&limit=3")
    );
}

fn reply(expect: Expect, status: u16, body: &str) -> SceneStorageReply {
    typed_reply(
        expect,
        SceneStorageAnswer::answered(status, body.as_bytes().to_vec(), None),
    )
}

fn failed(reply: SceneStorageReply) -> (i32, Option<u32>) {
    let failure = reply.result.unwrap_err();
    (failure.error, failure.status)
}

#[test]
fn a_value_is_its_json_text_and_404_is_absent() {
    for stored in [
        "null",
        "0",
        "false",
        "\"\"",
        "{\"a\": [1, 2]}",
        "\"a\\\"b\"",
    ] {
        let answered = reply(Expect::Value, 200, &format!("{{\"value\":{stored}}}"));
        assert_eq!(
            answered.result,
            Ok(SceneStorageValue::Value(Some(stored.to_owned())))
        );
        assert_eq!(answered.status, Some(200));
    }
    assert_eq!(
        reply(Expect::Value, 404, r#"{"message":"Value not found"}"#).result,
        Ok(SceneStorageValue::Value(None))
    );
    assert_eq!(
        reply(Expect::Env, 404, "").result,
        Ok(SceneStorageValue::Env(None))
    );
    assert_eq!(
        reply(Expect::Env, 200, r#"{"value":"secret"}"#).result,
        Ok(SceneStorageValue::Env(Some("secret".into())))
    );
    assert_eq!(
        reply(Expect::Write, 204, "").result,
        Ok(SceneStorageValue::Written)
    );
    assert_eq!(
        reply(Expect::Write, 200, r#"{"value":1}"#).result,
        Ok(SceneStorageValue::Written)
    );
}

#[test]
fn statuses_map_to_failures() {
    let service = SceneStorageError::Service as i32;
    // a delete's 404 keeps its status, so the scene can tell a missing key apart
    assert_eq!(failed(reply(Expect::Write, 404, "")), (service, Some(404)));
    // a value the storage service finds too large
    assert_eq!(failed(reply(Expect::Write, 413, "")), (service, Some(413)));
    for expect in [Expect::Value, Expect::Write, Expect::List(0), Expect::Env] {
        assert_eq!(
            failed(reply(expect, 429, "")),
            (SceneStorageError::RateLimited as i32, Some(429))
        );
        for status in [302, 400, 401, 403, 413, 500, 502, 503] {
            assert_eq!(
                failed(reply(expect, status, "")),
                (service, Some(status as u32))
            );
        }
    }
    for error in [
        SceneStorageError::Unavailable,
        SceneStorageError::InvalidRequest,
        SceneStorageError::RateLimited,
        SceneStorageError::Network,
    ] {
        let refused = typed_reply(Expect::Value, SceneStorageAnswer::refused(error));
        assert_eq!(refused.status, None);
        assert_eq!(failed(refused), (error as i32, None));
    }
}

#[test]
fn a_2xx_body_not_shaped_as_the_route_answers_is_a_service_failure() {
    let service = (SceneStorageError::Service as i32, Some(200));
    for body in ["", "{}", "[]", "{\"value\":", "not json", "{\"data\":1}"] {
        assert_eq!(failed(reply(Expect::Value, 200, body)), service, "{body}");
        assert_eq!(failed(reply(Expect::List(0), 200, body)), service, "{body}");
    }
    assert_eq!(failed(reply(Expect::Env, 200, r#"{"value":1}"#)), service);
    assert_eq!(
        failed(reply(Expect::List(0), 200, r#"{"data":[{"key":"a"}]}"#)),
        service
    );
    assert_eq!(
        failed(reply(
            Expect::List(0),
            200,
            r#"{"data":[{"key":1,"value":1}]}"#
        )),
        service
    );
}

#[test]
fn a_list_is_its_entries_and_pagination() {
    let body = r#"{"data":[{"key":"a/1","value":{"x": 1}},{"key":"a/2","value":null}],"pagination":{"limit":2,"offset":4,"total":9}}"#;
    let answered = reply(Expect::List(4), 200, body);
    assert_eq!(answered.received, body.len() as u64);
    assert_eq!(
        answered.result,
        Ok(SceneStorageValue::Values {
            values: vec![
                ("a/1".into(), "{\"x\": 1}".into()),
                ("a/2".into(), "null".into())
            ],
            offset: 4,
            total: 9,
        })
    );
    // as the SDK: the offset asked for and the page's size when the body leaves them out
    assert_eq!(
        reply(Expect::List(7), 200, r#"{"data":[{"key":"k","value":1}]}"#).result,
        Ok(SceneStorageValue::Values {
            values: vec![("k".into(), "1".into())],
            offset: 7,
            total: 1,
        })
    );
}

#[test]
fn a_refused_operation_answers_why() {
    let (sender, mut rx) = RpcResultSender::channel();
    Reply::Typed(Expect::Write, Some("the key is bad"), sender).send(SceneStorageAnswer::refused(
        SceneStorageError::InvalidRequest,
    ));
    let failure = rx.try_recv().unwrap().result.unwrap_err();
    assert_eq!(
        (failure.error, failure.message.as_deref()),
        (
            SceneStorageError::InvalidRequest as i32,
            Some("the key is bad")
        )
    );
}

/// A typed operation as the engine sends it to the storage service at `base`.
fn typed_target(base: &str, op: SceneStorageOp) -> (url::Url, StorageCall, Expect) {
    let (call, expect) = route(&op).unwrap();
    let base = url::Url::parse(base).unwrap();
    (target_url(&base, &call).unwrap(), call, expect)
}

#[test]
fn a_typed_operation_is_sent_signed_through_the_same_client() {
    let (base, seen) = listener(http_reply("200 OK", "", r#"{"value":{"b":2}}"#));
    let (url, call, expect) = typed_target(
        &format!("{base}/world-storage"),
        set("a/b?c%d é", r#"{"b":2}"#, Some(PLAYER)),
    );
    let answer = typed_reply(expect, run(remote::send(url, call, delegation(i64::MAX))));
    assert_eq!(answer.result, Ok(SceneStorageValue::Written));

    let received = seen.lock().unwrap().pop().expect("the request arrived");
    let path = format!("/world-storage{PLAYER_PATH}/values/a%2Fb%3Fc%25d%20%C3%A9");
    assert_eq!(received.line, format!("PUT {path} HTTP/1.1"));
    assert_eq!(received.body, br#"{"value":{"b":2}}"#);
    assert_eq!(received.headers["content-type"], "application/json");
    assert_eq!(received.headers["x-authoritative-scope"], "scope");
    let link: serde_json::Value =
        serde_json::from_str(&received.headers["x-identity-auth-chain-1"]).unwrap();
    let payload = link["payload"].as_str().unwrap();
    assert!(
        payload.starts_with(&format!("put:{}:", path.to_lowercase())),
        "{payload}"
    );

    let (base, seen) = listener(http_reply(
        "200 OK",
        "",
        r#"{"data":[],"pagination":{"limit":5,"offset":5,"total":5}}"#,
    ));
    let (url, call, expect) = typed_target(&base, list(Some("a/"), Some(5), Some(5), None));
    let answer = typed_reply(expect, run(remote::send(url, call, delegation(i64::MAX))));
    assert_eq!(
        answer.result,
        Ok(SceneStorageValue::Values {
            values: vec![],
            offset: 5,
            total: 5
        })
    );
    let received = seen.lock().unwrap().pop().unwrap();
    assert_eq!(
        received.line,
        "GET /values?prefix=a%2F&limit=5&offset=5 HTTP/1.1"
    );
}

#[test]
fn a_typed_operation_maps_the_services_errors() {
    let (base, _) = listener(http_reply(
        "404 Not Found",
        "",
        r#"{"message":"Value not found"}"#,
    ));
    let (url, call, expect) = typed_target(&base, get("missing", None));
    let answer = typed_reply(expect, run(remote::send(url, call, delegation(i64::MAX))));
    assert_eq!(answer.result, Ok(SceneStorageValue::Value(None)));
    assert_eq!(answer.status, Some(404));

    let (base, _) = listener(http_reply("429 Too Many Requests", "", "{}"));
    let (url, call, expect) = typed_target(&base, get("k", None));
    let answer = typed_reply(expect, run(remote::send(url, call, delegation(i64::MAX))));
    assert_eq!(
        failed(answer),
        (SceneStorageError::RateLimited as i32, Some(429))
    );

    let (base, _) = listener(http_reply("503 Service Unavailable", "", "{}"));
    let (url, call, expect) = typed_target(&base, SceneStorageOp::GetEnv { key: "K".into() });
    let answer = typed_reply(expect, run(remote::send(url, call, delegation(i64::MAX))));
    assert_eq!(
        failed(answer),
        (SceneStorageError::Service as i32, Some(503))
    );

    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    drop(socket);
    let (url, call, expect) = typed_target(&base, get("k", None));
    let answer = typed_reply(expect, run(remote::send(url, call, delegation(i64::MAX))));
    assert_eq!(failed(answer), (SceneStorageError::Network as i32, None));
}

#[test]
fn a_typed_operation_is_always_a_storage_request() {
    let typed = RpcCall::SceneStorageTyped(SceneStorageCall {
        op: SceneStorageOp::GetEnv { key: "K".into() },
        response: RpcResultSender::channel().0,
    });
    assert!(matches!(
        storage_request(&typed, false),
        Some((Reply::Typed(Expect::Env, None, _), Ok(_)))
    ));
    let refused = RpcCall::SceneStorageTyped(SceneStorageCall {
        op: SceneStorageOp::GetEnv { key: "".into() },
        response: RpcResultSender::channel().0,
    });
    assert!(matches!(
        storage_request(&refused, true),
        Some((
            Reply::Typed(_, Some(_), _),
            Err(SceneStorageError::InvalidRequest)
        ))
    ));
}

#[test]
fn a_client_answers_a_typed_operation_unavailable() {
    let mut app = app();
    let scene = app.world_mut().spawn_empty().id();
    let (response, mut answer) = RpcResultSender::channel();
    app.world_mut().send_event(RpcCallEvent {
        origin: RpcOrigin::Scene {
            entity: scene,
            hash: "scene".into(),
        },
        call: RpcCall::SceneStorageTyped(SceneStorageCall {
            op: SceneStorageOp::GetValue {
                key: "k".into(),
                player: None,
            },
            response,
        }),
    });
    app.update();

    let answer = answer.try_recv().unwrap();
    assert_eq!(answer.status, None);
    assert_eq!(
        answer.result.unwrap_err().error,
        SceneStorageError::Unavailable as i32
    );
}
