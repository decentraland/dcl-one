//! The storage route as both engines apply it: a scene's fetch and signed fetch through the
//! scene's client, and its sockets through `socket_policy`.

use std::{cell::RefCell, future::Future, rc::Rc};

use common::rpc::RpcCall;
use dcl_types::{interface::crdt_context::CrdtContext, RpcCalls, SceneId, SceneResourceCounters};
use futures_lite::future::{block_on, poll_once};
use prost::Message;

use crate::{
    guest_api,
    http::{HttpClient, HttpRequest, HttpResponse, HttpResult, Redirect},
    request_policy::client,
    socket_policy,
    test_state::TestState,
    State,
};

const STORAGE: &str = "https://storage.example";

/// What the engine answers a scene asking it to sign `uri`, through the check
/// `restricted_actions` signs with: the URI it signs and the headers, with the storage scope
/// when the storage delegation signs it; or why it refuses.
pub(crate) fn engine_signs(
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

/// What reached the engine and the network.
#[derive(Default)]
struct Seen {
    /// Origins the Fetch permission was asked for.
    permissions: Vec<String>,
    /// URIs the engine was asked to sign.
    asked: Vec<String>,
    /// URIs the engine signed, after its storage route.
    signed: Vec<String>,
    /// Requests the network received: URL and headers.
    sent: Vec<(String, Vec<(String, String)>)>,
}

struct Scene {
    state: Rc<RefCell<TestState>>,
    seen: Rc<RefCell<Seen>>,
}

fn scene(is_server: bool, storage: Option<&str>) -> Scene {
    let mut state = TestState::default();
    let mut context = CrdtContext::new(
        SceneId(bevy::prelude::Entity::from_raw(0)),
        "hash".into(),
        "title".into(),
        false,
        false,
        is_server,
    );
    // a native server's engine routes, with its storage service if it knows one
    context.storage_route = is_server.then(|| common::storage_route::StorageRoute {
        service: storage.map(str::to_owned),
    });
    state.put(context);
    state.put(SceneResourceCounters::default());
    state.put(RpcCalls::default());
    let state = Rc::new(RefCell::new(state));
    let seen = Rc::new(RefCell::new(Seen::default()));
    let network = {
        let seen = seen.clone();
        HttpClient::new(move |request: HttpRequest| {
            seen.borrow_mut()
                .sent
                .push((request.url.clone(), request.headers.clone()));
            let url = request.url;
            async move {
                Ok(HttpResponse {
                    status: 200,
                    status_text: "OK".to_owned(),
                    headers: Vec::new(),
                    url,
                    body: b"ok".to_vec(),
                })
            }
        })
    };
    let http = client(Rc::downgrade(&state), network);
    state.borrow_mut().put(http);
    Scene { state, seen }
}

impl Scene {
    /// Runs `future`, answering the engine: every permission granted, every request signed.
    fn run<T>(&self, future: impl Future<Output = T>) -> T {
        let mut future = std::pin::pin!(future);
        loop {
            if let Some(out) = block_on(poll_once(&mut future)) {
                return out;
            }
            let calls = std::mem::take(&mut **self.state.borrow_mut().borrow_mut::<RpcCalls>());
            assert!(
                !calls.is_empty(),
                "the request waits on nothing the engine answers"
            );
            for call in calls {
                match call {
                    RpcCall::RequestGenericPermission {
                        message, response, ..
                    } => {
                        self.seen
                            .borrow_mut()
                            .permissions
                            .push(message.unwrap_or_default());
                        response.send(true);
                    }
                    RpcCall::SignRequest(request) => {
                        self.seen.borrow_mut().asked.push(request.uri.clone());
                        let signed =
                            engine_signs(self.state.borrow().borrow::<CrdtContext>(), &request.uri);
                        if let Ok((uri, _)) = &signed {
                            self.seen.borrow_mut().signed.push(uri.clone());
                        }
                        request.response.send(signed.map(|(_, headers)| headers));
                    }
                    _ => {}
                }
            }
        }
    }

    fn fetch(&self, url: &str) -> HttpResult {
        let http = self.state.borrow().borrow::<HttpClient>().clone();
        self.run(http.send(HttpRequest {
            method: "GET".to_owned(),
            url: url.to_owned(),
            headers: Vec::new(),
            body: None,
            redirect: Redirect::Follow,
        }))
    }

    fn signed(&self, method: &str, url: &str) -> Result<Vec<u8>, String> {
        let request = guest_api::method_id(&format!("SignedFetch/{method}"));
        let message = dcl_component::proto_components::kernel::apis::SignedFetchRequest {
            url: url.to_owned(),
            init: None,
        };
        self.run(guest_api::call(
            self.state.clone(),
            request,
            message.encode_to_vec(),
        ))
    }

    fn counters(&self) -> SceneResourceCounters {
        self.state
            .borrow()
            .borrow::<SceneResourceCounters>()
            .clone()
    }

    fn sent(&self) -> Vec<String> {
        self.seen
            .borrow()
            .sent
            .iter()
            .map(|(url, _)| url.clone())
            .collect()
    }
}

#[test]
fn a_rerouting_server_sends_a_hardcoded_storage_request_to_its_storage_origin() {
    for (asked, sent) in [
        (
            "https://storage.decentraland.org/values/k?x=1",
            "https://storage.example/values/k?x=1",
        ),
        (
            "https://storage.decentraland.zone/players/0xabc/values/a%2Fb#f",
            "https://storage.example/players/0xabc/values/a%2Fb",
        ),
    ] {
        let scene = scene(true, Some(STORAGE));
        let response = scene.fetch(asked).unwrap();
        assert_eq!(scene.sent(), [sent]);
        // the permission is asked for where it goes, and the scene sees what it asked for
        assert_eq!(
            scene.seen.borrow().permissions,
            ["https://storage.example:443"]
        );
        assert_eq!(response.url, asked);
        let counters = scene.counters();
        assert_eq!(
            (counters.storage_requests, counters.storage_completed),
            (1, 1)
        );
    }
}

#[test]
fn a_rerouting_server_refuses_the_hardcoded_hosts_it_cannot_reroute() {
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
        let scene = scene(true, storage);
        let error = scene.fetch(url).unwrap_err();
        assert!(
            error.starts_with("storage request refused"),
            "{url}: {error}"
        );
        assert!(scene.sent().is_empty(), "{url}");
        assert!(scene.seen.borrow().permissions.is_empty(), "{url}");
        let counters = scene.counters();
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

#[test]
fn a_rerouting_server_counts_only_its_storage_origin_as_storage() {
    for (url, is_storage) in [
        ("https://storage.example/values/k", true),
        ("https://STORAGE.example:443/values/k", true),
        ("https://storage.example:8443/values/k", false),
        ("http://storage.example/values/k", false),
        ("https://storage.decentraland.today/values/k", false),
        (
            "https://storage.decentraland.org.evil.example/values/k",
            false,
        ),
        ("https://evilstorage.decentraland.org/values/k", false),
    ] {
        let scene = scene(true, Some(STORAGE));
        let response = scene.fetch(url).unwrap();
        // what is not a hardcoded storage host goes where it was addressed
        assert_eq!(scene.sent().len(), 1, "{url}");
        assert_eq!(response.url, scene.sent()[0], "{url}");
        assert_eq!(
            scene.counters().storage_requests,
            u64::from(is_storage),
            "{url}"
        );
    }
}

#[test]
fn a_client_and_a_hardcoded_storage_service_keep_the_requested_url() {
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
            let scene = scene(is_server, storage);
            scene.fetch(url).unwrap();
            assert_eq!(scene.sent(), [url], "{storage:?} {url}");
            assert_eq!(
                scene.counters().storage_requests,
                u64::from(is_storage),
                "{storage:?} {url}"
            );
        }
    }
}

#[test]
fn a_signed_fetch_sends_the_url_the_engine_signed() {
    let scene = scene(true, Some(STORAGE));
    let reply = scene
        .signed(
            "SignedFetch",
            "https://storage.decentraland.org/values/k?x=1#f",
        )
        .unwrap();
    let reply =
        dcl_component::proto_components::kernel::apis::FlatFetchResponse::decode(&reply[..])
            .unwrap();
    assert_eq!(reply.status, 200);
    let routed = "https://storage.example/values/k?x=1";
    // the engine is asked for the requested URL, routes it the same way, and signs what is sent
    assert_eq!(
        scene.seen.borrow().asked,
        ["https://storage.decentraland.org/values/k?x=1#f"]
    );
    assert_eq!(scene.seen.borrow().signed, [routed]);
    assert_eq!(scene.sent(), [routed]);
    // with the engine's signature
    assert!(scene.seen.borrow().sent[0]
        .1
        .contains(&("x-identity-auth-chain-0".to_owned(), "signer".to_owned())));
    assert_eq!(scene.counters().storage_requests, 1);

    // the headers a scene asks for are the ones for the routed URL
    let scene = self::scene(true, Some(STORAGE));
    scene
        .signed("GetHeaders", "https://storage.decentraland.zone/env/k")
        .unwrap();
    assert_eq!(
        scene.seen.borrow().signed,
        ["https://storage.example/env/k"]
    );
    assert!(scene.sent().is_empty());

    // elsewhere it is signed and sent as requested
    let scene = self::scene(false, Some(STORAGE));
    let asked = "https://storage.decentraland.org/values/k";
    scene.signed("SignedFetch", asked).unwrap();
    assert_eq!(scene.seen.borrow().signed, [asked]);
    assert_eq!(scene.sent(), [asked]);
}

#[test]
fn a_signed_fetch_the_route_refuses_is_neither_signed_nor_sent() {
    for (storage, url) in [
        (Some(STORAGE), "http://storage.decentraland.org/values/k"),
        (None, "https://storage.decentraland.org/values/k"),
    ] {
        for method in ["SignedFetch", "GetHeaders"] {
            let scene = scene(true, storage);
            let error = scene.signed(method, url).unwrap_err();
            assert!(
                error.starts_with("storage request refused"),
                "{url}: {error}"
            );
            assert!(scene.seen.borrow().signed.is_empty(), "{url}");
            assert!(scene.sent().is_empty(), "{url}");
            // counted as a refused fetch
            let counters = scene.counters();
            assert_eq!(
                (
                    counters.fetch_started,
                    counters.fetch_failed,
                    counters.storage_requests,
                    counters.storage_failed,
                ),
                (1, 1, 1, 1),
                "{method} {url}"
            );
        }
    }
}

#[test]
fn a_server_routes_only_when_its_engine_says_so() {
    // a server context without the engine's route (the web scene server) keeps every request
    let scene = scene(false, None);
    scene
        .state
        .borrow_mut()
        .borrow_mut::<CrdtContext>()
        .is_server = true;
    let url = "https://storage.decentraland.org/values/k";
    scene.fetch(url).unwrap();
    assert_eq!(scene.sent(), [url]);
}

#[test]
fn a_rerouting_server_refuses_sockets_to_the_hardcoded_hosts() {
    let target = |is_server: bool, storage: Option<&str>, url: &str| {
        let scene = scene(is_server, storage);
        let state = scene.state.borrow();
        socket_policy::scene_target(&*state, url, "").map(|target| target.origin)
    };
    for url in [
        "wss://storage.decentraland.org/values/k",
        "wss://storage.decentraland.zone/",
        "ws://storage.decentraland.org/",
    ] {
        for storage in [Some(STORAGE), None] {
            let error = target(true, storage, url).unwrap_err().to_string();
            assert!(
                error.starts_with("storage request refused"),
                "{url}: {error}"
            );
        }
        // a client keeps them
        if url.starts_with("wss") {
            assert!(target(false, Some(STORAGE), url).is_ok(), "{url}");
        }
    }
    // other hosts, and a server on a hardcoded storage service, are untouched
    assert_eq!(
        target(true, Some(STORAGE), "wss://storage.example/").unwrap(),
        "wss://storage.example:443"
    );
    assert!(target(
        true,
        Some("https://storage.decentraland.org"),
        "wss://storage.decentraland.org/"
    )
    .is_ok());
}

#[test]
fn a_rewrite_to_an_in_cluster_service_without_its_transport_is_refused() {
    let internal = "http://gateway-storage.catalyst.svc.cluster.local:8081";
    let scene = scene(true, Some(internal));
    let error = scene
        .fetch("https://storage.decentraland.org/values/k")
        .unwrap_err();
    assert_eq!(
        error,
        "storage request refused: the storage service is unreachable"
    );
    // the public network never carries it
    assert!(scene.sent().is_empty());
    let counters = scene.counters();
    assert_eq!(
        (
            counters.fetch_started,
            counters.fetch_failed,
            counters.storage_requests,
            counters.storage_failed,
        ),
        (1, 1, 1, 1)
    );
}
