use super::*;
use std::{
    cell::RefCell,
    rc::Rc,
    str::FromStr,
    sync::{Arc, Mutex},
    time::Duration,
};

use common::{rpc::RpcCall, sync::MutexExt};
use dcl_types::{RpcCalls, SceneId, SceneResourceCounters};
use prost::Message;
use reqwest::dns::Resolve;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

use crate::{
    guest_api,
    http::{HttpResponse, Redirect},
    request_policy::{client, StorageNetwork},
    test_state::TestState,
};

const HOST: &str = "gateway-storage.catalyst.svc.cluster.local";

fn target(answer: &[&str]) -> InClusterTarget {
    let answer: Vec<SocketAddr> = answer
        .iter()
        .map(|ip| SocketAddr::new(ip.parse().unwrap(), 0))
        .collect();
    InClusterTarget {
        host: HOST.to_owned(),
        lookup: Arc::new(move |_| {
            let answer = answer.clone();
            Box::pin(async move { Ok(answer) })
        }),
    }
}

/// The real resolver, its checked answer then dialled at loopback, where the test listener is.
struct DialLoopback(InClusterResolver);

impl Resolve for DialLoopback {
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

#[test]
fn only_rfc1918_and_unique_local_addresses_are_in_the_cluster() {
    for ip in [
        "10.0.0.5",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.1.1",
        "fd12:3456::1",
        "fc00::1",
    ] {
        assert!(is_cluster_private(&ip.parse().unwrap()), "{ip}");
    }
    for ip in [
        "127.0.0.1",
        "169.254.169.254",
        "169.254.1.1",
        "0.0.0.0",
        "100.64.0.1",
        "172.32.0.1",
        "8.8.8.8",
        "::1",
        "::",
        "fe80::1",
        "fd00:ec2::254",
        "::ffff:10.0.0.5",
        "::ffff:127.0.0.1",
        "2606:4700::1",
    ] {
        assert!(!is_cluster_private(&ip.parse().unwrap()), "{ip}");
    }
}

#[tokio::test]
async fn resolves_the_storage_host_only_to_private_addresses() {
    let addrs = resolve(&target(&["10.0.0.5", "fd00::5"]), HOST)
        .await
        .unwrap();
    assert_eq!(addrs.len(), 2);

    for answer in [
        &["127.0.0.1"][..],
        &["169.254.169.254"],
        &["8.8.8.8"],
        &["10.0.0.5", "8.8.8.8"],
        &["100.64.0.1"],
        &[],
    ] {
        let error = resolve(&target(answer), HOST).await.unwrap_err();
        assert!(!error.to_string().contains(HOST), "{error}");
    }
    // another host is never looked up
    let error = resolve(&target(&["10.0.0.5"]), "storage.example")
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "only the storage service is resolved");
}

#[tokio::test]
async fn the_connect_resolver_applies_the_same_rule() {
    let resolver = InClusterResolver(target(&["10.0.0.5"]));
    let addrs: Vec<_> = resolver
        .resolve(reqwest::dns::Name::from_str(HOST).unwrap())
        .await
        .unwrap()
        .collect();
    assert_eq!(addrs, vec![SocketAddr::new("10.0.0.5".parse().unwrap(), 0)]);
    for (answer, host) in [
        (&["127.0.0.1"][..], HOST),
        (&["10.0.0.5"], "storage.example"),
    ] {
        let resolver = InClusterResolver(target(answer));
        assert!(resolver
            .resolve(reqwest::dns::Name::from_str(host).unwrap())
            .await
            .is_err());
    }
}

#[tokio::test]
async fn the_pre_flight_check_wants_http_at_the_storage_host() {
    let target = target(&["10.0.0.5"]);
    assert!(
        assert_in_cluster_url(&format!("http://{HOST}:8081/values/k"), &target)
            .await
            .is_ok()
    );
    for url in [
        format!("https://{HOST}:8081/values/k"),
        "http://storage.example/values/k".to_owned(),
        "http://10.0.0.5:8081/values/k".to_owned(),
    ] {
        assert!(assert_in_cluster_url(&url, &target).await.is_err(), "{url}");
    }
}

/// A plain HTTP server on loopback that records each request it reads and answers `ok`, or
/// declares a body over the server's cap when the path is `/large`.
async fn storage_listener() -> (u16, Arc<Mutex<Vec<String>>>) {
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
            let request = String::from_utf8_lossy(&request).into_owned();
            let reply: &[u8] = if request.starts_with("GET /large ") {
                b"HTTP/1.1 200 OK\r\nContent-Length: 20000000\r\nConnection: close\r\n\r\n"
            } else {
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
            };
            record.lock_ignore_poison().push(request);
            let _ = socket.write_all(reply).await;
        }
    });
    (port, received)
}

/// A server scene whose storage service is the in-cluster service on `port`, its lookup
/// answering `answer` and the answer dialled at loopback. Its public network only records, and
/// the engine records the signatures it makes.
struct Scene {
    state: Rc<RefCell<TestState>>,
    public: Rc<RefCell<Vec<String>>>,
    signed: Rc<RefCell<Vec<(String, Vec<(String, String)>)>>>,
}

fn scene(port: u16, answer: &[&str]) -> Scene {
    scene_in(false, port, answer)
}

fn scene_in(preview: bool, port: u16, answer: &[&str]) -> Scene {
    let mut state = TestState::default();
    let mut context = CrdtContext::new(
        SceneId(bevy::prelude::Entity::from_raw(0)),
        "hash".into(),
        "title".into(),
        false,
        preview,
        true,
    );
    context.storage_route = Some(common::storage_route::StorageRoute {
        service: Some(format!("http://{HOST}:{port}")),
    });
    state.put(context);
    state.put(SceneResourceCounters::default());
    state.put(RpcCalls::default());
    let target = target(answer);
    let resolver = Arc::new(DialLoopback(InClusterResolver::new(target.clone())));
    let storage = network_with(target, resolver, &state);
    state.put(StorageNetwork(storage));
    let state = Rc::new(RefCell::new(state));
    let public = Rc::new(RefCell::new(Vec::new()));
    let network = {
        let public = public.clone();
        HttpClient::new(move |request: HttpRequest| {
            public.borrow_mut().push(request.url.clone());
            async move { Err("the public network is not reached in this test".to_owned()) }
        })
    };
    let http = client(Rc::downgrade(&state), network);
    state.borrow_mut().put(http);
    Scene {
        state,
        public,
        signed: Rc::default(),
    }
}

impl Scene {
    /// Runs `future`, answering the engine: every permission granted, every request signed.
    async fn run<T>(&self, future: impl Future<Output = T>) -> T {
        let mut future = std::pin::pin!(future);
        loop {
            tokio::select! {
                out = &mut future => return out,
                _ = tokio::time::sleep(Duration::from_millis(5)) => {}
            }
            let calls = std::mem::take(&mut **self.state.borrow_mut().borrow_mut::<RpcCalls>());
            for call in calls {
                match call {
                    RpcCall::RequestGenericPermission { response, .. } => {
                        // `send` blocks until the receiver takes it
                        tokio::task::spawn_blocking(move || response.send(true));
                    }
                    RpcCall::SignRequest(request) => {
                        let signed = crate::request_policy::storage_route_tests::engine_signs(
                            self.state.borrow().borrow::<CrdtContext>(),
                            &request.uri,
                        );
                        if let Ok(signed) = &signed {
                            self.signed.borrow_mut().push(signed.clone());
                        }
                        tokio::task::spawn_blocking(move || {
                            request.response.send(signed.map(|(_, headers)| headers))
                        });
                    }
                    _ => {}
                }
            }
        }
    }

    async fn fetch(&self, url: &str) -> Result<HttpResponse, String> {
        let http = self.state.borrow().borrow::<HttpClient>().clone();
        self.run(http.send(HttpRequest {
            method: "GET".to_owned(),
            url: url.to_owned(),
            headers: Vec::new(),
            body: None,
            redirect: Redirect::Follow,
        }))
        .await
    }

    async fn signed_fetch(&self, url: &str) -> Result<Vec<u8>, String> {
        let message = dcl_component::proto_components::kernel::apis::SignedFetchRequest {
            url: url.to_owned(),
            init: None,
        };
        self.run(guest_api::call(
            self.state.clone(),
            guest_api::method_id("SignedFetch/SignedFetch"),
            message.encode_to_vec(),
        ))
        .await
    }
}

#[tokio::test]
async fn a_rerouted_signed_fetch_reaches_the_in_cluster_service_over_http() {
    let (port, received) = storage_listener().await;
    let scene = scene(port, &["10.0.0.5"]);
    let reply = scene
        .signed_fetch("https://storage.decentraland.org/values/k?x=1")
        .await
        .unwrap();
    let reply =
        dcl_component::proto_components::kernel::apis::FlatFetchResponse::decode(&reply[..])
            .unwrap();
    assert_eq!((reply.status, reply.body.as_str()), (200, "ok"));
    // what the engine signed, with the storage delegation, is where the request went
    let signed = scene.signed.borrow().clone();
    assert_eq!(signed.len(), 1);
    assert_eq!(signed[0].0, format!("http://{HOST}:{port}/values/k?x=1"));
    assert!(signed[0].1.contains(&scope()));
    let received = received.lock_ignore_poison().clone();
    assert_eq!(received.len(), 1);
    // plain HTTP at the in-cluster host, the path and query kept, with the signature
    let request = received[0].to_ascii_lowercase();
    assert!(
        request.starts_with("get /values/k?x=1 http/1.1\r\n"),
        "{request}"
    );
    assert!(
        request.contains(&format!("\r\nhost: {HOST}:{port}\r\n")),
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
    assert!(scene.public.borrow().is_empty());
    let counters = scene
        .state
        .borrow()
        .borrow::<SceneResourceCounters>()
        .clone();
    assert_eq!(
        (counters.storage_requests, counters.storage_completed),
        (1, 1)
    );
}

fn scope() -> (String, String) {
    ("x-authoritative-scope".to_owned(), "scope".to_owned())
}

#[tokio::test]
async fn in_preview_only_a_rerouted_signed_fetch_carries_the_delegation() {
    let (port, received) = storage_listener().await;
    // addressed to the internal service itself: signed without the delegation, and sent through
    // the public client
    let scene = scene_in(true, port, &["10.0.0.5"]);
    let direct = format!("http://{HOST}:{port}/values/k");
    assert!(scene.signed_fetch(&direct).await.is_err());
    let signed = scene.signed.borrow().clone();
    assert_eq!(signed.len(), 1);
    assert_eq!(signed[0].0, direct);
    assert!(!signed[0].1.contains(&scope()));
    assert_eq!(*scene.public.borrow(), [direct]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(received.lock_ignore_poison().is_empty());

    // rewritten by the route: with the delegation, to the in-cluster service
    let scene = scene_in(true, port, &["10.0.0.5"]);
    scene
        .signed_fetch("https://storage.decentraland.org/values/k")
        .await
        .unwrap();
    assert!(scene.signed.borrow()[0].1.contains(&scope()));
    let received = received.lock_ignore_poison().clone();
    assert_eq!(received.len(), 1);
    assert!(
        received[0].contains("x-authoritative-scope: scope\r\n"),
        "{}",
        received[0]
    );
}

#[tokio::test]
async fn off_the_cluster_network_nothing_reaches_the_in_cluster_service() {
    let (port, received) = storage_listener().await;
    let asked = "https://storage.decentraland.org/values/k";
    for answer in [
        &["127.0.0.1"][..],
        &["10.0.0.5", "8.8.8.8"],
        &["169.254.169.254"],
        &["100.64.0.1"],
        &["::ffff:10.0.0.5"],
    ] {
        let scene = scene(port, answer);
        let error = scene.signed_fetch(asked).await.unwrap_err();
        // the error names the requested URL, never the internal one
        assert!(error.ends_with(&format!("for url ({asked})")), "{error}");
        assert!(!error.contains("svc.cluster.local"), "{error}");
        assert!(scene.public.borrow().is_empty());
    }
    // a signed fetch to the internal URL itself is not signed
    let direct_scene = self::scene(port, &["10.0.0.5"]);
    let error = direct_scene
        .signed_fetch(&format!("http://{HOST}:{port}/values/k"))
        .await
        .unwrap_err();
    assert!(error.contains("HTTPS"), "{error}");
    assert!(direct_scene.signed.borrow().is_empty());
    // the internal URL asked for directly takes the public-only client
    let scene = self::scene(port, &["10.0.0.5"]);
    let direct = format!("http://{HOST}:{port}/values/k");
    assert!(scene.fetch(&direct).await.is_err());
    assert_eq!(*scene.public.borrow(), [direct]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(received.lock_ignore_poison().is_empty());
}

#[tokio::test]
async fn in_cluster_errors_name_the_requested_url() {
    // a body over the server's cap
    let (port, received) = storage_listener().await;
    let asked = "https://storage.decentraland.org/large";
    let error = scene(port, &["10.0.0.5"]).fetch(asked).await.unwrap_err();
    assert_eq!(received.lock_ignore_poison().len(), 1);
    assert!(error.contains("exceeds"), "{error}");
    assert!(error.ends_with(&format!("for url ({asked})")), "{error}");
    assert!(!error.contains("svc.cluster.local"), "{error}");

    // a refused connection
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let asked = "https://storage.decentraland.org/values/k";
    let error = scene(port, &["10.0.0.5"]).fetch(asked).await.unwrap_err();
    assert!(error.ends_with(&format!("for url ({asked})")), "{error}");
    assert!(!error.contains("svc.cluster.local"), "{error}");
}

#[test]
fn a_scene_without_an_in_cluster_storage_service_has_no_storage_network() {
    for (server, storage) in [
        (true, Some("https://storage.example")),
        (true, Some("https://storage.decentraland.org")),
        (true, None),
        (
            false,
            Some("http://gateway-storage.catalyst.svc.cluster.local:8081"),
        ),
    ] {
        let mut state = TestState::default();
        let mut context = CrdtContext::new(
            SceneId(bevy::prelude::Entity::from_raw(0)),
            "hash".into(),
            "title".into(),
            false,
            false,
            server,
        );
        context.storage_route = server.then(|| common::storage_route::StorageRoute {
            service: storage.map(str::to_owned),
        });
        state.put(context);
        assert!(network(&state).is_none(), "{server} {storage:?}");
    }
    let mut state = TestState::default();
    let mut context = CrdtContext::new(
        SceneId(bevy::prelude::Entity::from_raw(0)),
        "hash".into(),
        "title".into(),
        false,
        false,
        true,
    );
    context.storage_route = Some(common::storage_route::StorageRoute {
        service: Some(format!("http://{HOST}:8081")),
    });
    state.put(context);
    assert_eq!(InClusterTarget::of_scene(&state).unwrap().host, HOST);
}
