use super::*;
use common::{rpc::RpcCall, sync::MutexExt};
use dcl_types::RpcCalls;
use dcl_types::SceneId;
use deno_core::{ascii_str, JsRuntime};
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{io::AsyncReadExt, net::TcpListener};

const STORAGE: &str = "https://storage.example";
const INTERNAL: &str = "http://gateway-storage.catalyst.svc.cluster.local:8081";
const INTERNAL_HOST: &str = "gateway-storage.catalyst.svc.cluster.local";

fn runtime(is_server: bool, preview: bool, storage: Option<&str>) -> JsRuntime {
    let (runtime, _) =
        crate::js::create_runtime(false, false, "test-storage-route", Default::default());
    {
        let state = runtime.op_state();
        let mut state = state.borrow_mut();
        let mut context = CrdtContext::new(
            SceneId(bevy::prelude::Entity::from_raw(0)),
            "hash".into(),
            "title".into(),
            false,
            preview,
            is_server,
        );
        // a native server's engine routes, with its storage service if it knows one
        context.storage_route = is_server.then(|| common::storage_route::StorageRoute {
            service: storage.map(str::to_owned),
        });
        state.put(context);
        state.put(SceneResourceCounters::default());
        state.put(RpcCalls::default());
        state.put(Vec::<dcl_types::SceneLogMessage>::default());
        state.put(dcl_types::SceneElapsedTime(0.0));
    }
    runtime
}

fn global_string(runtime: &mut JsRuntime, name: &'static str) -> String {
    let value = runtime
        .execute_script("<test>", format!("String(globalThis.{name})"))
        .unwrap();
    deno_core::scope!(scope, runtime);
    deno_core::v8::Local::new(scope, value).to_rust_string_lossy(scope)
}

/// A built but unsent request: where it goes, what the scene asked, whether it counts as storage,
/// and the URL of the request the client would send.
#[derive(Debug, PartialEq)]
struct Built {
    url: String,
    requested_url: String,
    is_storage: bool,
    request_url: String,
    /// The host of the in-cluster transport, when it carries the request.
    in_cluster: Option<String>,
}

fn build(
    is_server: bool,
    storage: Option<&str>,
    url: &str,
) -> (Result<Built, String>, SceneResourceCounters) {
    build_with(is_server, storage, url, false)
}

/// [`build`], through a scene's own `createHttpClient` client when `custom_client`.
fn build_with(
    is_server: bool,
    storage: Option<&str>,
    url: &str,
    custom_client: bool,
) -> (Result<Built, String>, SceneResourceCounters) {
    let mut runtime = runtime(is_server, false, storage);
    let client = if custom_client {
        "Deno.core.ops.op_fetch_custom_client({ caCerts: [] })"
    } else {
        "null"
    };
    runtime
        .execute_script(
            "<test>",
            format!(
                r#"try {{
                    globalThis.__rid = Deno.core.ops.op_fetch("GET", {url:?}, [], {client}, false, null, null).requestRid;
                }} catch (e) {{
                    globalThis.__error = String(e);
                }}"#
            ),
        )
        .unwrap();
    let state = runtime.op_state();
    let counters = state.borrow().borrow::<SceneResourceCounters>().clone();
    let rid = global_string(&mut runtime, "__rid");
    let Ok(rid) = rid.parse::<ResourceId>() else {
        return (Err(global_string(&mut runtime, "__error")), counters);
    };
    let state = state.borrow();
    let resource = state
        .resource_table
        .get::<FetchRequestResource>(rid)
        .unwrap();
    let request = resource.request.try_clone().unwrap().build().unwrap();
    let built = Built {
        url: resource.url.clone(),
        requested_url: resource.requested_url.clone(),
        is_storage: resource.is_storage,
        request_url: request.url().to_string(),
        in_cluster: resource
            .in_cluster
            .as_ref()
            .map(|target| target.host.clone()),
    };
    (Ok(built), counters)
}

#[tokio::test]
async fn server_builds_the_rerouted_request() {
    let asked = "https://storage.decentraland.org/values/k?x=1";
    let (built, counters) = build(true, Some(STORAGE), asked);
    assert_eq!(
        built.unwrap(),
        Built {
            url: "https://storage.example/values/k?x=1".into(),
            requested_url: asked.into(),
            is_storage: true,
            request_url: "https://storage.example/values/k?x=1".into(),
            in_cluster: None,
        }
    );
    assert_eq!(counters.storage_requests, 1);

    let (built, _) = build(
        true,
        Some(STORAGE),
        "https://storage.decentraland.zone/players/0xabc/values/a%2Fb",
    );
    assert_eq!(
        built.unwrap().request_url,
        "https://storage.example/players/0xabc/values/a%2Fb"
    );
}

#[tokio::test]
async fn lookalikes_are_sent_unchanged_and_not_counted_as_storage() {
    for (url, host) in [
        (
            "https://storage.decentraland.org.evil.example/values/k",
            "storage.decentraland.org.evil.example",
        ),
        (
            "https://evilstorage.decentraland.org/values/k",
            "evilstorage.decentraland.org",
        ),
        (
            "https://storage.decentraland.org@evil.example/values/k",
            "evil.example",
        ),
    ] {
        let (built, counters) = build(true, Some(STORAGE), url);
        let built = built.unwrap();
        assert_eq!(built.url, url);
        let request_url = deno_core::url::Url::parse(&built.request_url).unwrap();
        assert_eq!(request_url.host_str(), Some(host));
        assert!(!built.is_storage, "{url}");
        assert_eq!(counters.storage_requests, 0, "{url}");
    }
}

#[tokio::test]
async fn server_refuses_hardcoded_hosts_it_cannot_reroute() {
    for (storage, url) in [
        (Some(STORAGE), "http://storage.decentraland.org/values/k"),
        (
            Some(STORAGE),
            "https://storage.decentraland.org:8443/values/k",
        ),
        (
            Some(STORAGE),
            "https://user@storage.decentraland.org/values/k",
        ),
        (
            Some("http://storage.example"),
            "https://storage.decentraland.org/values/k",
        ),
        (None, "https://storage.decentraland.org/values/k"),
    ] {
        let (built, counters) = build(true, storage, url);
        let error = built.unwrap_err();
        assert!(error.contains("storage request refused"), "{url}: {error}");
        // a misconfigured server shows its refusals as failed storage requests
        assert_eq!(
            (
                counters.fetch_started,
                counters.fetch_failed,
                counters.storage_requests,
                counters.storage_failed,
            ),
            (1, 1, 1, 1),
            "{url}"
        );
    }
}

#[tokio::test]
async fn a_rerouting_server_counts_only_its_storage_origin_as_storage() {
    for (url, is_storage) in [
        ("https://storage.decentraland.org/values/k", true),
        ("https://storage.example/values/k", true),
        ("https://STORAGE.example:443/values/k", true),
        ("https://storage.example:8443/values/k", false),
        ("http://storage.example/values/k", false),
        ("https://storage.decentraland.today/values/k", false),
        ("https://storage.other.example/values/k", false),
    ] {
        let (built, counters) = build(true, Some(STORAGE), url);
        assert_eq!(built.unwrap().is_storage, is_storage, "{url}");
        assert_eq!(counters.storage_requests, u64::from(is_storage), "{url}");
        assert_eq!(counters.fetch_failed, 0, "{url}");
    }
}

#[tokio::test]
async fn client_and_hardcoded_storage_service_keep_todays_request() {
    for (is_server, storage) in [
        (false, None),
        (false, Some(STORAGE)),
        (true, Some("https://storage.decentraland.org")),
        (true, Some("https://storage.decentraland.zone")),
    ] {
        for (url, is_storage) in [
            ("https://storage.decentraland.org/values/k", true),
            ("http://storage.decentraland.org/values/k", true),
            ("https://storage.decentraland.zone:8443/values/k", true),
            ("https://storage.decentraland.today/values/k", true),
            ("https://storage.example/values/k", false),
        ] {
            let (built, counters) = build(is_server, storage, url);
            let built = built.unwrap();
            assert_eq!(built.url, url);
            assert_eq!(built.request_url, url);
            assert_eq!(built.is_storage, is_storage, "{storage:?} {url}");
            assert_eq!(counters.storage_requests, u64::from(is_storage));
        }
    }
}

#[tokio::test]
async fn a_signed_fetch_the_route_refuses_counts_as_a_refused_fetch() {
    for (storage, url) in [
        (Some(STORAGE), "http://storage.decentraland.org/values/k"),
        (None, "https://storage.decentraland.org/values/k"),
    ] {
        let mut runtime = runtime(true, false, storage);
        runtime
            .execute_script(
                "<test>",
                format!(
                    r#"require("~system/SignedFetch").signedFetch({{ url: {url:?}, init: {{}} }})
                    .then(() => "sent", (e) => `error ${{e}}`)
                    .then((s) => globalThis.__outcome = s);"#
                ),
            )
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(10),
            runtime.run_event_loop(deno_core::PollEventLoopOptions::default()),
        )
        .await
        .expect("signed fetch did not settle")
        .unwrap();
        let outcome = global_string(&mut runtime, "__outcome");
        assert!(outcome.contains("storage request refused"), "{outcome}");
        let state = runtime.op_state();
        let state = state.borrow();
        // never asked of the engine
        assert!(state.borrow::<RpcCalls>().is_empty(), "{url}");
        let counters = state.borrow::<SceneResourceCounters>();
        assert_eq!(
            (
                counters.fetch_started,
                counters.fetch_failed,
                counters.storage_requests,
                counters.storage_failed,
            ),
            (1, 1, 1, 1),
            "{url}"
        );
    }
}

/// One scene `fetch` of a hardcoded storage URL on a server whose storage service is `storage`.
/// Only a Fetch permission for `storage` is granted, so a request that was not rerouted never
/// leaves. Returns the outcome and the origins the permission was asked for.
async fn fetch_rerouted(preview: bool, storage: &str) -> (String, Vec<String>) {
    fetch_rerouted_with(preview, storage, None, false).await
}

/// [`fetch_rerouted`], resolving the in-cluster transport with `lookup`, and passing the scene's
/// own `createHttpClient` client when `custom_client`.
async fn fetch_rerouted_with(
    preview: bool,
    storage: &str,
    lookup: Option<in_cluster::StorageLookup>,
    custom_client: bool,
) -> (String, Vec<String>) {
    let mut runtime = runtime(true, preview, Some(storage));
    if let Some(lookup) = lookup {
        runtime.op_state().borrow_mut().put(lookup);
    }
    let allowed = common::util::prompt_origin(&deno_core::url::Url::parse(storage).unwrap());
    runtime
        .execute_script(
            "<test>",
            if custom_client {
                ascii_str!(
                    r#"const { HttpClientPrototype } =
                        Deno.core.loadExtScript("ext:deno_fetch/22_http_client.js");
                    const client = Object.create(HttpClientPrototype);
                    client[Deno.core.internalRidSymbol] =
                        Deno.core.ops.op_fetch_custom_client({ caCerts: [] });
                    fetch("https://storage.decentraland.org/values/k", { client })
                    .then((r) => `status ${r.status}`, (e) => `error ${e}`)
                    .then((s) => globalThis.__outcome = s);"#
                )
            } else {
                ascii_str!(
                    r#"fetch("https://storage.decentraland.org/values/k")
                    .then((r) => `status ${r.status}`, (e) => `error ${e}`)
                    .then((s) => globalThis.__outcome = s);"#
                )
            },
        )
        .unwrap();
    let op_state = runtime.op_state();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let answer = {
        let asked = asked.clone();
        async move {
            loop {
                tokio::time::sleep(Duration::from_millis(10)).await;
                let calls = std::mem::take(&mut **op_state.borrow_mut().borrow_mut::<RpcCalls>());
                for call in calls {
                    if let RpcCall::RequestGenericPermission {
                        message, response, ..
                    } = call
                    {
                        let grant = message == allowed;
                        asked.lock_ignore_poison().extend(message);
                        // `send` blocks until the receiver takes it
                        tokio::task::spawn_blocking(move || response.send(grant));
                    }
                }
            }
        }
    };
    tokio::select! {
        r = tokio::time::timeout(
            Duration::from_secs(10),
            runtime.run_event_loop(deno_core::PollEventLoopOptions::default()),
        ) => r.expect("fetch did not settle").unwrap(),
        _ = answer => unreachable!(),
    }
    let outcome = global_string(&mut runtime, "__outcome");
    let asked = asked.lock_ignore_poison().clone();
    (outcome, asked)
}

/// Accepts one connection and records its first byte.
fn first_byte(listener: TcpListener) -> Arc<Mutex<Option<u8>>> {
    let first = Arc::new(Mutex::new(None));
    let record = first.clone();
    tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut byte = [0u8];
            if socket.read_exact(&mut byte).await.is_ok() {
                *record.lock_ignore_poison() = Some(byte[0]);
            }
        }
    });
    first
}

#[tokio::test]
async fn rerouted_request_dials_the_storage_service_only_when_its_address_is_allowed() {
    // preview allows loopback: the TLS handshake for the hardcoded URL reaches the storage service
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let storage = format!(
        "https://127.0.0.1:{}",
        listener.local_addr().unwrap().port()
    );
    let first = first_byte(listener);
    let (outcome, asked) = fetch_rerouted(true, &storage).await;
    assert_eq!(asked, vec![storage.clone()]);
    assert!(outcome.starts_with("error "), "{outcome}");
    // a TLS handshake record
    assert_eq!(*first.lock_ignore_poison(), Some(0x16));

    // a production server: the loopback storage service is refused before any connection
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let storage = format!(
        "https://127.0.0.1:{}",
        listener.local_addr().unwrap().port()
    );
    let first = first_byte(listener);
    let (outcome, asked) = fetch_rerouted(false, &storage).await;
    assert_eq!(asked, vec![storage]);
    assert!(outcome.starts_with("error "), "{outcome}");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(*first.lock_ignore_poison(), None);
}

#[tokio::test]
async fn rerouted_request_to_a_private_https_storage_service_is_refused() {
    let (outcome, asked) = fetch_rerouted(false, "https://10.0.0.5").await;
    assert_eq!(asked, vec!["https://10.0.0.5:443".to_owned()]);
    assert!(outcome.starts_with("error "), "{outcome}");
}

/// A lookup that answers `answer` and records each host it is asked for. Past `answers` calls it
/// fails, so a test stops before any connection.
fn recording_lookup(
    answer: SocketAddr,
    answers: usize,
) -> (in_cluster::StorageLookup, Arc<Mutex<Vec<String>>>) {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let record = asked.clone();
    let lookup = in_cluster::StorageLookup(Arc::new(move |host| {
        let mut asked = record.lock_ignore_poison();
        asked.push(host);
        let result = if asked.len() <= answers {
            Ok(vec![answer])
        } else {
            Err(std::io::Error::other("stop before connecting"))
        };
        Box::pin(async move { result })
    }));
    (lookup, asked)
}

#[tokio::test]
async fn rerouted_request_to_an_in_cluster_storage_service_resolves_to_a_private_address() {
    // the pre-flight check accepts the private answer and the connect resolver is asked next,
    // with or without a scene's own client: only the in-cluster client resolves through it
    for custom_client in [true, false] {
        let (lookup, looked_up) = recording_lookup("10.0.0.5:0".parse().unwrap(), 1);
        let (outcome, asked) =
            fetch_rerouted_with(false, INTERNAL, Some(lookup), custom_client).await;
        assert_eq!(asked, vec![INTERNAL.to_owned()], "{outcome}");
        assert_eq!(
            *looked_up.lock_ignore_poison(),
            vec![INTERNAL_HOST.to_owned(), INTERNAL_HOST.to_owned()],
            "{custom_client}"
        );
        assert!(outcome.starts_with("error "), "{outcome}");
    }
    let (lookup, _) = recording_lookup("10.0.0.5:0".parse().unwrap(), 1);
    let (outcome, _) = fetch_rerouted_with(false, INTERNAL, Some(lookup), false).await;
    assert!(outcome.starts_with("error "), "{outcome}");
    // the scene sees the URL it asked for
    assert!(!outcome.contains(INTERNAL_HOST), "{outcome}");
    assert!(
        outcome.contains("https://storage.decentraland.org/values/k"),
        "{outcome}"
    );
}

#[tokio::test]
async fn rerouted_request_to_an_in_cluster_storage_service_is_refused_off_the_cluster_network() {
    // refused at the pre-flight check: the connect resolver is never asked, so nothing is dialled
    for answer in [
        "127.0.0.1:0",
        "169.254.169.254:0",
        "100.64.0.1:0",
        "8.8.8.8:0",
    ] {
        let (lookup, looked_up) = recording_lookup(answer.parse().unwrap(), usize::MAX);
        let (outcome, _) = fetch_rerouted_with(false, INTERNAL, Some(lookup), false).await;
        assert_eq!(
            *looked_up.lock_ignore_poison(),
            vec![INTERNAL_HOST.to_owned()],
            "{answer}"
        );
        assert!(outcome.starts_with("error "), "{answer}: {outcome}");
        assert!(!outcome.contains(INTERNAL_HOST), "{answer}: {outcome}");
    }
}

#[tokio::test]
async fn only_a_rewritten_request_takes_the_in_cluster_transport() {
    let hardcoded = "https://storage.decentraland.org/values/k?x=1";
    let (built, counters) = build(true, Some(INTERNAL), hardcoded);
    assert_eq!(
        built.unwrap(),
        Built {
            url: format!("{INTERNAL}/values/k?x=1"),
            requested_url: hardcoded.into(),
            is_storage: true,
            request_url: format!("{INTERNAL}/values/k?x=1"),
            in_cluster: Some(INTERNAL_HOST.into()),
        }
    );
    assert_eq!(counters.storage_requests, 1);

    // a scene's own client does not carry a rewritten request
    let (built, _) = build_with(true, Some(INTERNAL), hardcoded, true);
    assert_eq!(built.unwrap().in_cluster.as_deref(), Some(INTERNAL_HOST));

    // the internal URL fetched directly keeps the public-only transport, with or without a
    // client of its own
    for custom_client in [false, true] {
        let direct = format!("{INTERNAL}/values/k");
        let (built, _) = build_with(true, Some(INTERNAL), &direct, custom_client);
        let built = built.unwrap();
        assert_eq!(built.url, direct);
        assert_eq!(built.in_cluster, None);
    }
    // an https storage service keeps the public-only transport
    let (built, _) = build(true, Some(STORAGE), hardcoded);
    assert_eq!(built.unwrap().in_cluster, None);
}

#[tokio::test]
async fn a_direct_private_request_on_an_in_cluster_server_is_refused() {
    // the in-cluster lookup would accept the address; the public-only transport never reads it
    let (lookup, looked_up) = recording_lookup("10.0.0.5:0".parse().unwrap(), usize::MAX);
    let mut runtime = runtime(true, false, Some(INTERNAL));
    runtime.op_state().borrow_mut().put(lookup);
    runtime
        .execute_script(
            "<test>",
            ascii_str!(
                r#"fetch("http://10.0.0.5:8081/values/k")
                .then((r) => `status ${r.status}`, (e) => `error ${e}`)
                .then((s) => globalThis.__outcome = s);"#
            ),
        )
        .unwrap();
    let op_state = runtime.op_state();
    let answer = async move {
        loop {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let calls = std::mem::take(&mut **op_state.borrow_mut().borrow_mut::<RpcCalls>());
            for call in calls {
                if let RpcCall::RequestGenericPermission { response, .. } = call {
                    tokio::task::spawn_blocking(move || response.send(true));
                }
            }
        }
    };
    tokio::select! {
        r = tokio::time::timeout(
            Duration::from_secs(10),
            runtime.run_event_loop(deno_core::PollEventLoopOptions::default()),
        ) => r.expect("fetch did not settle").unwrap(),
        _ = answer => unreachable!(),
    }
    let outcome = global_string(&mut runtime, "__outcome");
    assert!(outcome.starts_with("error "), "{outcome}");
    assert!(looked_up.lock_ignore_poison().is_empty());
}

/// What the engine answers a scene asking it to sign `uri`, through the check
/// `restricted_actions` signs with: the URI it signs and the headers, with the storage scope
/// when the storage delegation signs it; or why it refuses.
fn engine_signs(
    context: &CrdtContext,
    uri: &str,
) -> Result<(String, Vec<(String, String)>), String> {
    let (storage, server) = context
        .storage_route
        .as_ref()
        .map_or((None, false), |route| (route.service.as_deref(), true));
    let (url, rewritten) =
        common::storage_route::signed_fetch_target(uri, None, context.preview, storage, server)?;
    let mut headers = vec![("x-identity-auth-chain-0".to_owned(), "signer".to_owned())];
    if storage.is_some_and(|storage| {
        common::storage_route::is_storage_request_with(storage, server, &url, rewritten)
    }) {
        headers.push(("x-authoritative-scope".to_owned(), "scope".to_owned()));
    }
    Ok((url.to_string(), headers))
}

/// The real in-cluster resolver, its checked answer then dialled at loopback, where the test
/// listener is.
struct DialLoopback(in_cluster::InClusterResolver);

impl reqwest::dns::Resolve for DialLoopback {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let checked = self.0.resolve(name);
        Box::pin(async move {
            let addrs = checked.await?.map(|mut addr| {
                addr.set_ip(std::net::Ipv4Addr::LOCALHOST.into());
                addr
            });
            Ok(Box::new(addrs.collect::<Vec<_>>().into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// A plain HTTP server on loopback that records the head of each request and answers `ok`.
async fn plain_listener() -> (u16, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let received = Arc::new(Mutex::new(Vec::new()));
    let record = received.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                match socket.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => request.extend_from_slice(&buf[..n]),
                }
            }
            record
                .lock_ignore_poison()
                .push(String::from_utf8_lossy(&request).into_owned());
            let _ = tokio::io::AsyncWriteExt::write_all(
                &mut socket,
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
            )
            .await;
        }
    });
    (port, received)
}

/// A scene's `signedFetch` of `url` in `runtime`, every permission granted and the engine
/// signing as it does. Returns the outcome and what the engine signed.
async fn signed_fetch_in(
    runtime: &mut JsRuntime,
    url: &str,
) -> (String, Vec<(String, Vec<(String, String)>)>) {
    runtime
        .execute_script(
            "<test>",
            format!(
                r#"require("~system/SignedFetch").signedFetch({{ url: {url:?}, init: {{}} }})
                .then((r) => `status ${{r.status}} ${{r.body}}`, (e) => `error ${{e}}`)
                .then((s) => globalThis.__outcome = s);"#
            ),
        )
        .unwrap();
    let op_state = runtime.op_state();
    let signed = Arc::new(Mutex::new(Vec::new()));
    let answer = {
        let signed = signed.clone();
        async move {
            loop {
                tokio::time::sleep(Duration::from_millis(10)).await;
                let calls = std::mem::take(&mut **op_state.borrow_mut().borrow_mut::<RpcCalls>());
                for call in calls {
                    match call {
                        RpcCall::RequestGenericPermission { response, .. } => {
                            tokio::task::spawn_blocking(move || response.send(true));
                        }
                        RpcCall::SignRequest(request) => {
                            let answer = engine_signs(
                                op_state.borrow().borrow::<CrdtContext>(),
                                &request.uri,
                            );
                            if let Ok(answer) = &answer {
                                signed.lock_ignore_poison().push(answer.clone());
                            }
                            tokio::task::spawn_blocking(move || {
                                request.response.send(answer.map(|(_, headers)| headers))
                            });
                        }
                        _ => {}
                    }
                }
            }
        }
    };
    tokio::select! {
        r = tokio::time::timeout(
            Duration::from_secs(10),
            runtime.run_event_loop(deno_core::PollEventLoopOptions::default()),
        ) => r.expect("signed fetch did not settle").unwrap(),
        _ = answer => unreachable!(),
    }
    let outcome = global_string(runtime, "__outcome");
    let signed = signed.lock_ignore_poison().clone();
    (outcome, signed)
}

fn scope() -> (String, String) {
    ("x-authoritative-scope".to_owned(), "scope".to_owned())
}

/// A server runtime whose storage service is the in-cluster service on `port`, resolved to a
/// private address and dialled at loopback through the real in-cluster resolver.
fn in_cluster_runtime(preview: bool, port: u16) -> JsRuntime {
    let runtime = runtime(
        true,
        preview,
        Some(&format!("http://{INTERNAL_HOST}:{port}")),
    );
    {
        let state = runtime.op_state();
        let mut state = state.borrow_mut();
        let (lookup, _) = recording_lookup("10.0.0.5:0".parse().unwrap(), usize::MAX);
        state.put(lookup);
        let target = in_cluster::InClusterTarget::new(&*state, INTERNAL_HOST.to_owned());
        let resolver = DialLoopback(in_cluster::InClusterResolver::new(target));
        state.put(StorageHttpClient(in_cluster::client(Arc::new(resolver))));
    }
    runtime
}

#[tokio::test]
async fn a_rerouted_signed_fetch_reaches_the_in_cluster_service_with_the_delegation() {
    let (port, received) = plain_listener().await;
    let mut runtime = in_cluster_runtime(false, port);
    let (outcome, signed) = signed_fetch_in(
        &mut runtime,
        "https://storage.decentraland.org/values/k?x=1",
    )
    .await;
    assert_eq!(outcome, "status 200 ok");
    // the engine signed the rewritten URL with the delegation
    assert_eq!(signed.len(), 1);
    assert_eq!(
        signed[0].0,
        format!("http://{INTERNAL_HOST}:{port}/values/k?x=1")
    );
    assert!(signed[0].1.contains(&scope()));
    // plain HTTP at the in-cluster host, the path and query kept, with the signature
    let received = received.lock_ignore_poison().clone();
    assert_eq!(received.len(), 1);
    let request = received[0].to_ascii_lowercase();
    assert!(
        request.starts_with("get /values/k?x=1 http/1.1\r\n"),
        "{request}"
    );
    assert!(
        request.contains(&format!("\r\nhost: {INTERNAL_HOST}:{port}\r\n")),
        "{request}"
    );
    assert!(
        request.contains("\r\nx-identity-auth-chain-0: signer\r\n"),
        "{request}"
    );
    assert!(
        request.contains("\r\nx-authoritative-scope: scope\r\n"),
        "{request}"
    );
}

#[tokio::test]
async fn in_preview_only_a_rerouted_signed_fetch_carries_the_delegation() {
    let (port, received) = plain_listener().await;
    // addressed to the internal service itself: signed without the delegation, and never sent
    // through the in-cluster client
    let mut runtime = in_cluster_runtime(true, port);
    let direct = format!("http://{INTERNAL_HOST}:{port}/values/k");
    let (outcome, signed) = signed_fetch_in(&mut runtime, &direct).await;
    assert!(outcome.starts_with("error "), "{outcome}");
    assert_eq!(signed.len(), 1);
    assert_eq!(signed[0].0, direct);
    assert!(!signed[0].1.contains(&scope()));
    assert!(received.lock_ignore_poison().is_empty());

    // rewritten by the route: with the delegation, to the in-cluster service
    let mut runtime = in_cluster_runtime(true, port);
    let (outcome, signed) =
        signed_fetch_in(&mut runtime, "https://storage.decentraland.org/values/k").await;
    assert_eq!(outcome, "status 200 ok");
    assert!(signed[0].1.contains(&scope()));
    assert_eq!(received.lock_ignore_poison().len(), 1);
}
