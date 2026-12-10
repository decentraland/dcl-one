//! The table of routes ([`routes`]) against the server it builds: every route
//! and every method, asked by each kind of requester, in each mode that
//! changes who a route answers. What is expected is written once, in
//! [`admits`], from the table's own words ([`Audience`], [`Proof`]) and from
//! what the test knows of the requester, never from the code that decides.
//! The README's table is the same list, printed. Then what the gate hands
//! out: the run's token in a page, the developer's own link, the token of the
//! scene's own commands.

use super::gate::{FORWARD_HINT, bearer_in};
use super::testkit::{self, Tmp};
use super::*;
use axum::extract::ConnectInfo;
use axum::http::{Method, Version};

/// The page a browser's request comes from.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Page {
    /// No page: a program, which sends no browser header.
    Program,
    /// A page of this origin; `{port}` is the server's.
    Of(&'static str),
    /// A page without an origin (a `file:` page, a sandboxed frame):
    /// `Origin: null`.
    Opaque,
}

/// Who asks, as the properties the table speaks of.
#[derive(Clone, Copy, Debug)]
struct Asker {
    name: &'static str,
    /// The address the connection comes from.
    peer: &'static str,
    /// The name the request asks for; `{port}` is the server's.
    host: &'static str,
    /// A header a proxy or the tunnel adds.
    added: Option<(&'static str, &'static str)>,
    page: Page,
    /// A browser's top-level navigation (the address bar, a link).
    navigation: bool,
    /// Holds the run's token: sends it as the bearer, in `?token=` of a
    /// websocket, in the form and in `X-Deploy-Token`.
    token: bool,
    /// Holds the cookie of the developer's own link.
    cookie: bool,
    /// Speaks HTTP/1.0, as nginx does to its upstream by default.
    http10: bool,
    /// A page loaded into a frame of the page that asks.
    framed: bool,
}

const PROGRAM: Asker = Asker {
    name: "a program on this machine",
    peer: "127.0.0.1:4000",
    host: "127.0.0.1:{port}",
    added: None,
    page: Page::Program,
    navigation: false,
    token: true,
    cookie: false,
    http10: false,
    framed: false,
};

const OWN: Page = Page::Of("http://127.0.0.1:{port}");

const OWN_PAGE: Asker = Asker {
    name: "the preview's own page on this machine",
    page: OWN,
    ..PROGRAM
};

const ADDRESS_BAR: Asker = Asker {
    name: "this machine's browser, the address bar",
    page: OWN,
    navigation: true,
    token: false,
    ..PROGRAM
};

/// An origin `DCL_SCENE_CLI_ALLOWED_ORIGINS` names while the table is asked.
const LISTED_ORIGIN: &str = "https://listed.route-table.example";

/// Every requester the table tells apart. The ones that are not this machine
/// hold the run's token all the same: what refuses them is who they are.
fn askers() -> Vec<Asker> {
    let proxied = |name, header| Asker {
        name,
        added: Some(header),
        ..PROGRAM
    };
    vec![
        PROGRAM,
        OWN_PAGE,
        Asker {
            name: "a program on this machine without the token",
            token: false,
            ..PROGRAM
        },
        Asker {
            name: "the preview's own page without the token (a scene in the embedded player)",
            token: false,
            ..OWN_PAGE
        },
        ADDRESS_BAR,
        Asker {
            name: "a program on this machine, by the name localhost",
            host: "localhost:{port}",
            ..PROGRAM
        },
        Asker {
            name: "the preview's own page, by the name localhost",
            host: "localhost:{port}",
            page: Page::Of("http://localhost:{port}"),
            ..PROGRAM
        },
        Asker {
            name: "the address bar, by the name localhost",
            host: "localhost:{port}",
            page: Page::Of("http://localhost:{port}"),
            ..ADDRESS_BAR
        },
        Asker {
            name: "a program on this machine over IPv6, by the name [::1]",
            peer: "[::1]:4000",
            host: "[::1]:{port}",
            ..PROGRAM
        },
        Asker {
            name: "the localhost page asking 127.0.0.1 (another origin of this machine)",
            page: Page::Of("http://localhost:{port}"),
            ..PROGRAM
        },
        Asker {
            name: "a page on another port of 127.0.0.1",
            page: Page::Of("http://127.0.0.1:9"),
            ..PROGRAM
        },
        Asker {
            name: "another machine",
            peer: "10.0.0.7:4000",
            host: "10.0.0.7:{port}",
            ..PROGRAM
        },
        Asker {
            name: "another machine's page",
            peer: "10.0.0.7:4000",
            host: "10.0.0.7:{port}",
            page: Page::Of("http://10.0.0.7:{port}"),
            ..PROGRAM
        },
        Asker {
            name: "another machine's address bar",
            peer: "10.0.0.7:4000",
            host: "10.0.0.7:{port}",
            page: Page::Of("http://10.0.0.7:{port}"),
            ..ADDRESS_BAR
        },
        Asker {
            name: "another machine's page without the token",
            peer: "10.0.0.7:4000",
            host: "10.0.0.7:{port}",
            page: Page::Of("http://10.0.0.7:{port}"),
            token: false,
            ..PROGRAM
        },
        Asker {
            name: "another machine that names 127.0.0.1",
            peer: "10.0.0.7:4000",
            ..PROGRAM
        },
        Asker {
            name: "another machine's address bar that names 127.0.0.1",
            peer: "10.0.0.7:4000",
            ..ADDRESS_BAR
        },
        proxied(
            "the tunnel's replay",
            (crate::tunnel::FORWARDED_HEADER, "1"),
        ),
        proxied(
            "a proxy: X-Forwarded-For",
            ("x-forwarded-for", "203.0.113.7"),
        ),
        proxied(
            "a proxy: X-Forwarded-Host",
            ("x-forwarded-host", "preview.example"),
        ),
        proxied("a proxy: Forwarded", ("forwarded", "for=203.0.113.7")),
        proxied("a proxy: Via", ("via", "1.1 proxy")),
        proxied("a proxy: X-Real-IP", ("x-real-ip", "203.0.113.7")),
        proxied(
            "a proxy: CF-Connecting-IP",
            ("cf-connecting-ip", "203.0.113.7"),
        ),
        proxied("a proxy: True-Client-IP", ("true-client-ip", "203.0.113.7")),
        Asker {
            name: "a proxy that passes its own Host",
            host: "preview.example",
            ..PROGRAM
        },
        Asker {
            name: "a proxy that speaks HTTP/1.0 and adds nothing",
            http10: true,
            ..PROGRAM
        },
        Asker {
            name: "a page of another origin in this machine's browser",
            page: Page::Of("http://evil.example"),
            ..PROGRAM
        },
        Asker {
            name: "a frame of the preview's own page (a scene that frames a page)",
            page: OWN,
            token: false,
            framed: true,
            ..PROGRAM
        },
        Asker {
            name: "a frame in the browser that opened the developer's own link",
            page: OWN,
            token: false,
            cookie: true,
            framed: true,
            ..PROGRAM
        },
        Asker {
            name: "a link on another site, followed in this machine's browser",
            page: Page::Of("http://evil.example"),
            ..ADDRESS_BAR
        },
        Asker {
            name: "a rebound page: its own name for 127.0.0.1",
            host: "evil.example:{port}",
            page: Page::Of("http://evil.example:{port}"),
            ..PROGRAM
        },
        Asker {
            name: "a page without an origin (Origin: null)",
            page: Page::Opaque,
            ..PROGRAM
        },
        Asker {
            name: "a page of a listed origin",
            page: Page::Of(LISTED_ORIGIN),
            ..PROGRAM
        },
        Asker {
            name: "the browser that opened the developer's own link",
            page: OWN,
            cookie: true,
            ..PROGRAM
        },
        Asker {
            name: "that browser's address bar",
            cookie: true,
            ..ADDRESS_BAR
        },
        Asker {
            name: "a scene in that browser's embedded player",
            page: OWN,
            token: false,
            cookie: true,
            ..PROGRAM
        },
        Asker {
            name: "a program that replays that browser's cookie",
            token: false,
            cookie: true,
            ..PROGRAM
        },
    ]
}

/// What changes who a route answers.
#[derive(Clone, Copy, Debug, Default)]
struct Mode {
    name: &'static str,
    /// The listener is open to the network (`--lan`, `--mobile`,
    /// `--allow-remote-deploy`); else it answers this machine alone, and only
    /// by its own name.
    network: bool,
    /// `--allow-remote-deploy`.
    remote_deploy: bool,
    /// `--public-url`: a declared forward.
    declared_forward: bool,
    /// Storage is a service, not the local database: no row reads it.
    storage_service: bool,
}

/// The address of `--public-url` in the modes that declare a forward.
const PUBLIC_HOST: &str = "preview.example";

const LAN: Mode = Mode {
    name: "start --lan",
    network: true,
    remote_deploy: false,
    declared_forward: false,
    storage_service: false,
};

const MODES: [Mode; 7] = [
    Mode {
        name: "start",
        network: false,
        ..LAN
    },
    LAN,
    Mode {
        name: "start --allow-remote-deploy",
        remote_deploy: true,
        ..LAN
    },
    Mode {
        name: "start --public-url",
        network: false,
        declared_forward: true,
        ..LAN
    },
    Mode {
        name: "start --public-url --lan",
        declared_forward: true,
        ..LAN
    },
    Mode {
        name: "start --public-url --allow-remote-deploy",
        remote_deploy: true,
        declared_forward: true,
        ..LAN
    },
    Mode {
        name: "start --lan, storage on a service",
        storage_service: true,
        ..LAN
    },
];

/// `start`, `start --lan` and `start --public-url`.
const START: Mode = MODES[0];
const FORWARDED: Mode = MODES[3];

impl Asker {
    fn program(&self) -> bool {
        self.page == Page::Program
    }

    fn loopback_name(&self) -> bool {
        ["127.0.0.1:", "localhost:", "[::1]:"]
            .iter()
            .any(|name| self.host.starts_with(name))
    }

    /// The boundary's "this machine", restated: a connection from this
    /// machine, for a loopback name, with nothing a proxy adds and not in
    /// the dialect of one; behind a declared forward, by the token alone, or
    /// by the cookie on a navigation.
    fn this_machine(&self, mode: Mode) -> bool {
        match mode.declared_forward {
            true => self.token || (self.cookie && self.navigation),
            false => {
                (self.peer.starts_with("127.") || self.peer.starts_with("[::1]"))
                    && self.loopback_name()
                    && self.added.is_none()
                    && !self.http10
            }
        }
    }

    /// Whether the request asks for the server by a name that a server for
    /// this machine alone answers: a loopback name, or the address of
    /// `--public-url`. Asked by another name, such a server refuses the
    /// request whole, before any route.
    fn by_its_name(&self, mode: Mode) -> bool {
        mode.network || self.loopback_name() || (mode.declared_forward && self.host == PUBLIC_HOST)
    }

    /// The origin of the page that asks, when it is not the one asked.
    fn other_origin(&self) -> bool {
        match self.page {
            Page::Program => false,
            Page::Opaque => true,
            Page::Of(origin) => origin != format!("http://{}", self.host),
        }
    }

    fn listed_origin(&self) -> bool {
        !self.other_origin() || self.page == Page::Opaque || self.page == Page::Of(LISTED_ORIGIN)
    }
}

/// Whether the table says the row `ask` admits `asker`: who they are, where
/// their page is from, and what they show.
fn admits(ask: &Ask, asker: Asker, mode: Mode) -> bool {
    let Some(proof) = ask.proof else {
        assert_eq!(
            ask.audience,
            Audience::Anyone,
            "only a row for anyone asks nothing"
        );
        return true;
    };
    let this_machine = asker.this_machine(mode);
    let let_in = match ask.audience {
        Audience::Anyone => panic!("a row for anyone asks nothing"),
        Audience::ThisMachine => false,
        Audience::ThisMachineOrRemoteDeploy => mode.remote_deploy && !this_machine,
    };
    let origin = match proof {
        Proof::TokenFromListedOrigin => asker.listed_origin(),
        _ => !asker.other_origin(),
    };
    let proven = match proof {
        Proof::Token | Proof::TokenFromListedOrigin | Proof::FormToken | Proof::DeployToken => {
            asker.token
        }
        Proof::TokenFromBrowser => asker.program() || asker.token || let_in,
        Proof::TokenOrNavigation => asker.program() || asker.token || asker.navigation,
        Proof::ProgramOrNavigation => asker.program() || asker.navigation,
    };
    (this_machine || let_in) && origin && proven
}

/// Who may be given the run's token or a form's in a page: this machine's own
/// page load, or a request of this machine that already holds it.
fn may_read_the_token(asker: Asker, mode: Mode) -> bool {
    asker.this_machine(mode) && (asker.token || asker.navigation)
}

/// The server of `mode` on a real socket. A request's `x-test-peer` header
/// stands for the address its connection comes from.
struct Served {
    _tmp: Tmp,
    st: Arc<AppState>,
    port: u16,
    client: reqwest::Client,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Served {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A value of the scene's store: the storage page shows it to whom its row
/// admits.
const STORED: &str = "stored-value-of-the-scene";

/// Stands in for a handler, to read what the layer decided for a drawn row.
async fn probe(Extension(asked): Extension<Asked>) -> Response {
    let admitted = match asked.admitted() {
        true => "admitted",
        false => "drawn",
    };
    ([("x-probe", admitted)], admitted).into_response()
}

async fn serve(tag: &str, mode: Mode) -> Served {
    serve_with(tag, mode, false).await
}

/// `probed`: every handler is [`probe`], behind the same rows and the same
/// layer.
async fn serve_with(tag: &str, mode: Mode, probed: bool) -> Served {
    let tmp = Tmp::new(tag);
    let project = testkit::scene(&tmp.0, "scene", &["0,0"], "module.exports={}");
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut st = testkit::state(vec![project.clone()]);
    st.port = port;
    st.gate.forward = mode
        .declared_forward
        .then(|| PublicUrl::parse(&format!("https://{PUBLIC_HOST}")).unwrap());
    st.reach = match mode.network {
        true => Reach::Network,
        false => Reach::ThisMachine,
    };
    st.allow_remote_deploy = mode.remote_deploy;
    let st = Arc::new(st);
    // A deploy run to read, sign and cancel, so the deploy resource answers
    // past its row with something other than "nothing is pending".
    deploy_page::adopt_cli_signing(&st, deploy_api::tests::signer(None));
    let db = crate::storage::open(&project.root).unwrap();
    db.set(
        crate::storage::Scope::Scene,
        "kept",
        &serde_json::json!(STORED),
        "test",
    )
    .unwrap();
    if mode.storage_service {
        // Nothing listens there: a request that passes its row is answered
        // with the service's absence, at once.
        let nowhere = crate::storage::Target::parse("http://127.0.0.1:9/").unwrap();
        db.set_target(&nowhere).unwrap();
    }
    let peer_of = |mut req: Request, next: Next| async move {
        if let Some(peer) = req.headers_mut().remove("x-test-peer") {
            let peer: SocketAddr = peer.to_str().unwrap().parse().unwrap();
            req.extensions_mut().insert(ConnectInfo(peer));
        }
        next.run(req).await
    };
    let app = match probed {
        false => build_router(st.clone()),
        true => routes(&st)
            .into_iter()
            .fold(Router::new(), |router, route| {
                let route = Route {
                    handler: any(probe),
                    ..route
                };
                router.route(route.path, admitted(&st, route))
            })
            .layer(middleware::from_fn_with_state(st.clone(), asked_as)),
    }
    .layer(middleware::from_fn(peer_of));
    let task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    // A redirect is the answer: following one would ask another server.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    Served {
        _tmp: tmp,
        st,
        port,
        client,
        task,
    }
}

/// `path` with every parameter filled in.
fn concrete(path: &str) -> String {
    path.replace("{room_id}", "room-1")
        .replace("{address}", "0x0000000000000000000000000000000000000001")
        .replace("{*path}", "x")
        .replace("{key}", "k")
        .replace("{hash}", "bafkreiaaaa")
        .replace("{name}", "name.dcl.eth")
        .replace("{id}", "id")
        .replace("{file}", "explorer.json")
}

/// The routes that open a websocket: asked as an upgrade, or the extractor
/// answers before the handler does.
const SOCKETS: [&str; 3] = [
    "/data-layer",
    "/mini-comms/{room_id}",
    "/mini-comms/{room_id}/host",
];

/// The routes whose answer is another server's: the test does not make this
/// machine ask the network. Each is for anyone.
const ASKS_ANOTHER_SERVER: [&str; 3] =
    ["/content/entities", "/lambdas/{*path}", "/explorer/{*path}"];

impl Served {
    /// One request of `asker`, built as that requester sends it.
    fn request(
        &self,
        asker: Asker,
        method: &str,
        route: &str,
        ask: &Ask,
    ) -> reqwest::RequestBuilder {
        let port = self.port.to_string();
        let fill = |text: &str| text.replace("{port}", &port);
        let mut url = format!("http://127.0.0.1:{port}{}", concrete(route));
        let socket = SOCKETS.contains(&route) && method == "GET";
        if socket && asker.token {
            url = format!("{url}?token={}", self.st.gate.token);
        }
        let method = Method::from_bytes(method.as_bytes()).unwrap();
        let mut req = self
            .client
            .request(method.clone(), url)
            .header("host", fill(asker.host))
            .header("x-test-peer", asker.peer);
        if asker.http10 {
            req = req.version(Version::HTTP_10);
        }
        if let Some((name, value)) = asker.added {
            req = req.header(name, value);
        }
        if !asker.program() {
            let site = match asker.other_origin() {
                true => "cross-site",
                false if asker.navigation => "none",
                false => "same-origin",
            };
            req = req.header("sec-fetch-site", site);
            req = match (asker.navigation, asker.page) {
                _ if asker.framed => req
                    .header("sec-fetch-mode", "navigate")
                    .header("sec-fetch-dest", "iframe")
                    .header("accept", "text/html"),
                (true, _) => req
                    .header("sec-fetch-mode", "navigate")
                    .header("sec-fetch-dest", "document")
                    .header("accept", "text/html"),
                (false, Page::Of(origin)) => req.header("origin", fill(origin)),
                (false, _) => req.header("origin", "null"),
            };
        }
        if asker.cookie {
            let cookie = format!("{}={}", Gate::cookie_name(self.port), self.st.gate.token);
            req = req.header("cookie", cookie);
        }
        if asker.token && !socket {
            req = req.header("authorization", format!("Bearer {}", self.st.gate.token));
            req = req.header(deploy_api::TOKEN_HEADER, deploy_api::tests::TOKEN);
        }
        if socket {
            req = req
                .header("connection", "upgrade")
                .header("upgrade", "websocket")
                .header("sec-websocket-version", "13")
                .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==");
        }
        let has_body = method == Method::POST || method == Method::PUT;
        if ask.proof == Some(Proof::FormToken) {
            let token = match asker.token {
                true => deploy_page::token(&self.st),
                false => "",
            };
            // Every field a form of these routes requires; the values are
            // refused past the row, so nothing is saved or sent.
            req = req.form(&[
                ("token", token),
                ("world", "not a world name"),
                ("base", "nowhere"),
                ("coordinate", "nowhere"),
                ("world_revision", "0"),
                ("address", "not an address"),
                ("upstream", "on"),
                ("service", "custom"),
                ("url", "not an address"),
            ]);
        } else if has_body {
            req = req.json(&serde_json::json!({}));
        }
        req
    }

    /// The page at `path` as `asker`'s address bar gets it, redirects not
    /// followed.
    async fn page(&self, asker: Asker, path: &str) -> reqwest::Response {
        let asker = Asker {
            page: OWN,
            navigation: true,
            token: false,
            ..asker
        };
        self.request(asker, "GET", path, &Ask::open("GET"))
            .send()
            .await
            .unwrap()
    }
}

fn refused(status: u16) -> bool {
    status == 401 || status == 403
}

/// The methods a row is asked by: its own; `HEAD` beside `GET`, which every
/// `GET` handler answers; a few for the row of every method.
fn methods(ask: &Ask) -> &'static [&'static str] {
    match ask.method {
        "*" => &["GET", "HEAD", "POST", "PUT", "DELETE"],
        "GET" => &["GET", "HEAD"],
        "POST" => &["POST"],
        "PUT" => &["PUT"],
        "DELETE" => &["DELETE"],
        other => panic!("{other}: a method the test does not ask"),
    }
}

/// Every route and method of the table, asked by every requester in every
/// mode: answered or refused as the table says, and refused whole by a server
/// for this machine alone that is asked by another name. A drawn row is
/// served to everyone. No answer holds the run's token or a form's for a requester who
/// may not read it, and one that holds either may not be kept by a cache. A
/// route that asks another server is not asked.
#[tokio::test]
async fn every_route_answers_who_its_row_says() {
    let _guard = crate::deploy::ENV_LOCK.lock().await;
    crate::set_test_env("DCL_SCENE_CLI_ALLOWED_ORIGINS", LISTED_ORIGIN);
    let mut wrong = Vec::new();
    let (mut asked, mut rows, mut with_token) = (0, 0, 0);
    for mode in MODES {
        let served = serve("route-table", mode).await;
        let run_token = served.st.gate.token.clone();
        let form_token = deploy_page::token(&served.st).to_string();
        for route in routes(&served.st) {
            if ASKS_ANOTHER_SERVER.contains(&route.path) {
                assert!(
                    route.asks.iter().all(|ask| ask.proof.is_none()),
                    "{} asks another server and is not for anyone",
                    route.path
                );
                continue;
            }
            for ask in route.asks {
                rows += 1;
                for &method in methods(ask) {
                    for asker in askers() {
                        let by_its_name = asker.by_its_name(mode);
                        let said = by_its_name && (admits(ask, asker, mode) || ask.drawn);
                        let answer = served
                            .request(asker, method, route.path, ask)
                            .send()
                            .await
                            .unwrap();
                        asked += 1;
                        let status = answer.status().as_u16();
                        let whom = format!(
                            "{}: {method} {} ({ask:?}) answered {status} to {}",
                            mode.name, route.path, asker.name
                        );
                        if refused(status) == said {
                            wrong.push(whom.clone());
                        }
                        if !by_its_name {
                            // Refused before any route: nothing of the
                            // route's answer to look at.
                            if status != 403 {
                                wrong.push(format!("{whom}: asked by another name"));
                            }
                            continue;
                        }
                        let headers = answer.headers().clone();
                        let kept_out_of_caches = headers
                            .get("cache-control")
                            .is_some_and(|v| v == "no-store")
                            && headers
                                .get_all("vary")
                                .iter()
                                .any(|v| v.to_str().is_ok_and(|v| v.contains("Sec-Fetch-Mode")));
                        if ask.proof.is_some() && !kept_out_of_caches {
                            wrong.push(format!("{whom}: an answer a cache may keep"));
                        }
                        if SOCKETS.contains(&route.path) || status == 101 {
                            continue;
                        }
                        let body = answer.text().await.unwrap_or_default();
                        if body.contains(&run_token) || body.contains(&form_token) {
                            with_token += 1;
                            if !may_read_the_token(asker, mode) {
                                wrong.push(format!("{whom}: with a token of the run"));
                            }
                            if !kept_out_of_caches {
                                wrong
                                    .push(format!("{whom}: with a token, and a cache may keep it"));
                            }
                        }
                    }
                }
            }
        }
    }
    crate::remove_test_env("DCL_SCENE_CLI_ALLOWED_ORIGINS");
    assert!(
        wrong.is_empty(),
        "{} of {asked} answers differ from the table:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
    assert!(
        with_token > 0,
        "no page carried a token: nothing was checked"
    );
    println!(
        "route table: {rows} rows in {} modes, {} askers, {asked} requests, {with_token} answers with a token",
        MODES.len(),
        askers().len()
    );
}

/// A drawn row serves its page to everyone and tells the page whether the
/// row admits the request: asked of the layer itself, with a handler that
/// answers what it was told. `HEAD` is never admitted, so it starts nothing.
#[tokio::test]
async fn a_drawn_row_admits_who_its_row_says_and_never_a_head() {
    let _guard = crate::deploy::ENV_LOCK.lock().await;
    let mut wrong = Vec::new();
    let mut asked = 0;
    for mode in MODES {
        let served = serve_with("route-drawn", mode, true).await;
        for route in routes(&served.st) {
            for ask in route.asks.iter().filter(|ask| ask.drawn) {
                for method in ["GET", "HEAD"] {
                    for asker in askers() {
                        let by_its_name = asker.by_its_name(mode);
                        let said = method == "GET" && admits(ask, asker, mode);
                        let answer = served
                            .request(asker, method, route.path, ask)
                            .send()
                            .await
                            .unwrap();
                        asked += 1;
                        let told = answer.headers().get("x-probe").cloned();
                        let expected = match (by_its_name, said) {
                            // Refused whole: the page is not reached.
                            (false, _) => None,
                            (true, true) => Some("admitted"),
                            (true, false) => Some("drawn"),
                        };
                        if told.as_ref().and_then(|told| told.to_str().ok()) != expected {
                            wrong.push(format!(
                                "{}: {method} {} ({ask:?}) told the page {told:?} for {}",
                                mode.name, route.path, asker.name
                            ));
                        }
                    }
                }
            }
        }
    }
    assert!(asked > 0, "the table has no drawn row");
    assert!(
        wrong.is_empty(),
        "{} of {asked} drawn answers differ from the table:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

/// The drawn rows are the two pages that guard something: `/deploy`, whose
/// load starts a run, and `/storage`, which shows the scene's values.
#[tokio::test]
async fn the_drawn_rows_are_deploy_and_storage() {
    let served = serve("route-drawn-list", START).await;
    let drawn: Vec<(&str, &str, Audience, Option<Proof>)> = routes(&served.st)
        .iter()
        .flat_map(|route| {
            route
                .asks
                .iter()
                .filter(|ask| ask.drawn)
                .map(|ask| (route.path, ask.method, ask.audience, ask.proof))
        })
        .collect();
    assert_eq!(
        drawn,
        [
            (
                "/deploy",
                "GET",
                Audience::ThisMachineOrRemoteDeploy,
                Some(Proof::ProgramOrNavigation)
            ),
            (
                "/storage",
                "GET",
                Audience::ThisMachine,
                Some(Proof::TokenOrNavigation)
            ),
        ]
    );
}

/// Loading `/deploy` starts a run only for a request the page's row admits.
#[tokio::test]
async fn loading_deploy_starts_a_run_only_when_its_row_admits() {
    let _guard = crate::deploy::ENV_LOCK.lock().await;
    crate::remove_test_env("DCL_PRIVATE_KEY");
    let mut st = testkit::state(Vec::new());
    st.deploy_dry_run = false;
    let asked = Asked::of(&st, &HeaderMap::new(), true);
    assert!(deploy_page::loading_starts_a_run(&st, &asked));
    assert!(!deploy_page::loading_starts_a_run(
        &st,
        &asked.not_admitted()
    ));
}

/// The storage page shows the scene's values, its players and its
/// environment to whom its row admits, and to nobody else in any mode.
#[tokio::test]
async fn the_storage_page_shows_the_scenes_values_to_its_row_alone() {
    let mut wrong = Vec::new();
    for mode in MODES.into_iter().filter(|mode| !mode.storage_service) {
        let served = serve("storage-page", mode).await;
        let all = routes(&served.st);
        let ask = &all
            .iter()
            .find(|route| route.path == "/storage")
            .unwrap()
            .asks[0];
        for asker in askers() {
            let body = served
                .request(asker, "GET", "/storage", ask)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap();
            if body.contains(STORED) != (asker.by_its_name(mode) && admits(ask, asker, mode)) {
                wrong.push(format!(
                    "{}: the values were {} {}",
                    mode.name,
                    match body.contains(STORED) {
                        true => "shown to",
                        false => "kept from",
                    },
                    asker.name
                ));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// No row that is not for anyone passes a browser's request on what the
/// browser adds by itself: each asks for something a scene in the embedded
/// player, same-origin and with the browser's cookies, does not hold.
#[tokio::test]
async fn no_closed_row_is_open_to_a_scene_in_the_embedded_player() {
    let scene = |cookie| Asker {
        name: "a scene in the embedded player",
        page: OWN,
        token: false,
        cookie,
        ..PROGRAM
    };
    for mode in [START, LAN, FORWARDED] {
        let served = serve("route-scene", mode).await;
        for route in routes(&served.st) {
            for ask in route.asks.iter().filter(|ask| ask.proof.is_some()) {
                for asker in [scene(false), scene(true)] {
                    assert!(
                        !admits(ask, asker, mode),
                        "{}: {} {} ({ask:?}) admits a scene in the embedded player",
                        mode.name,
                        ask.method,
                        route.path
                    );
                }
            }
        }
    }
}

/// The rows that are not for anyone are the routes of the boundary, each
/// for the audience the boundary gives it: the scene's storage and
/// environment, the scene's files, the forms, the editor's socket and the
/// scene host's door for this machine; the routes a publish is signed and
/// read through for this machine or, under `--allow-remote-deploy`, any
/// machine, and with the proof each asks. Written out here and not read
/// from the rows: a row that is opened, moved to the wider audience, asked
/// for less or dropped fails this.
#[tokio::test]
async fn the_closed_rows_are_the_routes_of_the_boundary() {
    use Audience::{ThisMachine, ThisMachineOrRemoteDeploy};
    use Proof::*;
    let expected: &[(&str, Audience, Proof, &[&str])] = &[
        ("/data-layer", ThisMachine, TokenFromListedOrigin, &["GET"]),
        (
            "/deploy",
            ThisMachineOrRemoteDeploy,
            ProgramOrNavigation,
            &["GET"],
        ),
        ("/deploy", ThisMachine, FormToken, &["POST"]),
        ("/target/address", ThisMachine, FormToken, &["POST"]),
        ("/target/connect", ThisMachine, FormToken, &["POST"]),
        ("/target/point", ThisMachine, FormToken, &["POST"]),
        ("/target/entrance", ThisMachine, FormToken, &["POST"]),
        ("/target/scene/remove", ThisMachine, FormToken, &["POST"]),
        ("/target/base", ThisMachine, FormToken, &["POST"]),
        (
            "/deploy/preflight",
            ThisMachineOrRemoteDeploy,
            TokenFromBrowser,
            &["POST"],
        ),
        (
            "/deploy/sign",
            ThisMachineOrRemoteDeploy,
            TokenFromBrowser,
            &["POST"],
        ),
        (
            "/api/deploy",
            ThisMachineOrRemoteDeploy,
            TokenFromBrowser,
            &["GET", "POST"],
        ),
        (
            "/api/deploy",
            ThisMachineOrRemoteDeploy,
            DeployToken,
            &["DELETE"],
        ),
        (
            "/api/info",
            ThisMachineOrRemoteDeploy,
            TokenFromBrowser,
            &["GET"],
        ),
        (
            "/api/files",
            ThisMachineOrRemoteDeploy,
            TokenFromBrowser,
            &["GET"],
        ),
        (
            "/api/catalyst-pointers",
            ThisMachineOrRemoteDeploy,
            TokenFromBrowser,
            &["GET"],
        ),
        ("/scene-json", ThisMachine, Token, &["POST"]),
        ("/scene-thumbnail", ThisMachine, Token, &["POST"]),
        ("/storage", ThisMachine, TokenOrNavigation, &["GET"]),
        ("/storage/target", ThisMachine, FormToken, &["POST"]),
        ("/storage/export", ThisMachine, TokenOrNavigation, &["GET"]),
        ("/storage/import", ThisMachine, TokenFromBrowser, &["POST"]),
        ("/values", ThisMachine, TokenFromBrowser, &["GET", "DELETE"]),
        (
            "/values/{key}",
            ThisMachine,
            TokenFromBrowser,
            &["GET", "PUT", "DELETE"],
        ),
        (
            "/players",
            ThisMachine,
            TokenFromBrowser,
            &["GET", "DELETE"],
        ),
        (
            "/players/{address}/values",
            ThisMachine,
            TokenFromBrowser,
            &["GET", "DELETE"],
        ),
        (
            "/players/{address}/values/{key}",
            ThisMachine,
            TokenFromBrowser,
            &["GET", "PUT", "DELETE"],
        ),
        ("/env", ThisMachine, TokenFromBrowser, &["GET", "DELETE"]),
        (
            "/env/{key}",
            ThisMachine,
            TokenFromBrowser,
            &["GET", "PUT", "DELETE"],
        ),
        ("/usage/world", ThisMachine, TokenFromBrowser, &["GET"]),
        (
            "/usage/players/{address}",
            ThisMachine,
            TokenFromBrowser,
            &["GET"],
        ),
        ("/usage/env", ThisMachine, TokenFromBrowser, &["GET"]),
        (
            "/mini-comms/{room_id}/host",
            ThisMachine,
            TokenFromBrowser,
            &["GET"],
        ),
    ];
    let expected: Vec<(&str, Audience, Proof, &str)> = expected
        .iter()
        .flat_map(|(path, audience, proof, methods)| {
            methods
                .iter()
                .map(|method| (*path, *audience, *proof, *method))
        })
        .collect();
    let served = serve("route-boundary", START).await;
    let closed: Vec<(&str, Audience, Proof, &str)> = routes(&served.st)
        .iter()
        .flat_map(|route| {
            route.asks.iter().filter_map(|ask| {
                ask.proof
                    .map(|proof| (route.path, ask.audience, proof, ask.method))
            })
        })
        .collect();
    assert_eq!(closed, expected);
}

/// Behind a declared forward the token in a query makes a request this
/// machine's on a websocket upgrade alone, where a browser can set no
/// header: on any other request it is a query like another.
#[tokio::test]
async fn a_token_in_the_query_counts_on_a_websocket_upgrade_alone() {
    let served = serve("query-token", FORWARDED).await;
    let token = served.st.gate.token.clone();
    let url = |path: &str| format!("http://127.0.0.1:{}{path}?token={token}", served.port);
    let post = served
        .client
        .post(url("/scene-json"))
        .header("x-test-peer", "127.0.0.1:4000")
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(post.status(), 403, "a POST with the token in its query");
    let bogus_upgrade_post = served
        .client
        .post(url("/scene-json"))
        .header("x-test-peer", "127.0.0.1:4000")
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        bogus_upgrade_post.status(),
        403,
        "a POST with Upgrade headers does not take ?token="
    );
    let bogus_upgrade_get = served
        .client
        .get(url("/env"))
        .header("x-test-peer", "127.0.0.1:4000")
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .send()
        .await
        .unwrap();
    assert_eq!(
        bogus_upgrade_get.status(),
        403,
        "a non-websocket GET with Upgrade headers does not take ?token="
    );
    let read = served
        .client
        .get(url("/env"))
        .header("host", "vps.example:8100")
        .header("x-test-peer", "127.0.0.1:4000")
        .send()
        .await
        .unwrap();
    assert_eq!(read.status(), 403, "a read through the forward");
    let upgrade = served
        .client
        .get(url("/mini-comms/room-1/host"))
        .header("x-test-peer", "127.0.0.1:4000")
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .send()
        .await
        .unwrap();
    assert_eq!(upgrade.status(), 101, "the scene host's door");
}

/// Every request a page's script makes to a route that is not for anyone
/// sends the run's token: the page's own scripts are a browser's requests,
/// which those routes refuse without it. Read from the scripts the pages
/// ship: each `fetch` that names a method, or one of the signing routes,
/// spreads `pageAuthHeaders()` into its headers.
#[test]
fn every_write_of_a_page_script_sends_the_runs_token() {
    let scripts = [
        ("page_common.js", include_str!("page_common.js")),
        ("sign_flow.js", include_str!("sign_flow.js")),
        ("deploy_page.js", include_str!("deploy_page.js")),
        ("target.js", include_str!("target.js")),
        ("storage.js", include_str!("storage.js")),
        ("landing_edit.js", include_str!("landing_edit.js")),
    ];
    let mut writes = 0;
    for (name, script) in scripts {
        for (at, _) in script.match_indices("fetch(") {
            let mut depth = 0;
            let end = script[at..]
                .char_indices()
                .find(|(_, c)| {
                    match c {
                        '(' => depth += 1,
                        ')' => depth -= 1,
                        _ => {}
                    }
                    depth == 0 && *c == ')'
                })
                .map(|(i, _)| at + i)
                .unwrap();
            let call = &script[at..=end];
            let writes_or_signs = call.contains("method:")
                || call.contains("/preflight")
                || call.contains("dataset.api");
            if !writes_or_signs {
                continue;
            }
            writes += 1;
            assert!(
                call.contains("pageAuthHeaders()"),
                "{name}: a write without the run's token: {call}"
            );
        }
    }
    assert!(writes >= 8, "{writes} writes found: the scripts moved");
}

/// A method a handler answers and no row names reaches no handler: the layer
/// answers 405 itself. Asked of the layer with a handler that answers
/// `DELETE` beside a row for `GET` alone.
#[tokio::test]
async fn a_method_without_a_row_reaches_no_handler() {
    const ROWS: &[Ask] = &[Ask::open("GET")];
    let st = Arc::new(testkit::state(Vec::new()));
    let reached = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = reached.clone();
    let handler = get(|| async { "read" }).delete(move || {
        flag.store(true, std::sync::atomic::Ordering::Relaxed);
        async { "deleted" }
    });
    let route = Route {
        path: "/thing",
        asks: ROWS,
        cors_open: false,
        handler,
    };
    let app = Router::new().route("/thing", admitted(&st, route));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let base = format!("http://{}/thing", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    let client = reqwest::Client::new();
    assert_eq!(client.get(&base).send().await.unwrap().status(), 200);
    assert_eq!(client.delete(&base).send().await.unwrap().status(), 405);
    assert!(
        !reached.load(std::sync::atomic::Ordering::Relaxed),
        "the handler ran for a method no row names"
    );
    task.abort();
}

/// The cancel of a deploy run asks a browser of this machine for the run's
/// token as the other routes of the deploy API do, whether or not the
/// request holds the deploy run's own token and whether or not a run is
/// pending: a scene in the embedded player learns nothing there. A program
/// sends no token of the run.
#[tokio::test]
async fn the_cancel_asks_a_browser_for_the_runs_token_too() {
    let served = serve("cancel-browser", START).await;
    let url = format!(
        "http://127.0.0.1:{}{}",
        served.port,
        deploy_api::RESOURCE_PATH
    );
    let own_page = format!("http://127.0.0.1:{}", served.port);
    let cancel = |browser: bool, bearer: bool, deploy_token: bool| {
        let mut req = served
            .client
            .delete(&url)
            .header("x-test-peer", "127.0.0.1:4000");
        if browser {
            req = req
                .header("origin", &own_page)
                .header("sec-fetch-site", "same-origin");
        }
        if bearer {
            req = req.header("authorization", format!("Bearer {}", served.st.gate.token));
        }
        if deploy_token {
            req = req.header(deploy_api::TOKEN_HEADER, deploy_api::tests::TOKEN);
        }
        async move { req.send().await.unwrap().status().as_u16() }
    };
    // A run is pending. A scene's request, with the deploy run's token or not.
    assert_eq!(cancel(true, false, true).await, 401);
    assert_eq!(cancel(true, false, false).await, 401);
    // The page's own script without the deploy run's token; a program without it.
    assert_eq!(cancel(true, true, false).await, 403);
    assert_eq!(cancel(false, false, false).await, 403);
    // No run pending: a browser without the run's token is still refused.
    deploy_page::forget_cli_signing(&served.st);
    assert_eq!(cancel(true, false, false).await, 401);
    assert_eq!(cancel(false, false, false).await, 404);
    assert_eq!(cancel(true, true, false).await, 404);
}

/// A method a route answers is a method the table names: a handler cannot
/// gain a method without a row. `HEAD` goes with `GET`.
#[tokio::test]
async fn every_method_a_route_answers_is_in_the_table() {
    let served = serve("route-methods", START).await;
    let mut unnamed = Vec::new();
    for route in routes(&served.st) {
        if route.asks.iter().any(|ask| ask.method == "*") {
            continue;
        }
        for method in ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"] {
            let named = |name: &str| route.asks.iter().any(|ask| ask.method == name);
            if named(method) || (method == "HEAD" && named("GET")) {
                continue;
            }
            let status = served
                .request(PROGRAM, method, route.path, &Ask::open("GET"))
                .send()
                .await
                .unwrap()
                .status();
            if status != 405 {
                unnamed.push(format!("{method} {} answered {status}", route.path));
            }
        }
    }
    assert!(unnamed.is_empty(), "{}", unnamed.join("\n"));
}

/// The table as the README prints it: one line for each kind of row, in the
/// order the list first names it, the routes in the order of [`routes`].
fn printed_table(list: &[Route]) -> String {
    let who = |ask: &Ask| match (ask.audience, ask.drawn) {
        (Audience::Anyone, _) => "whoever reaches the listener",
        (Audience::ThisMachine, false) => "this machine",
        (Audience::ThisMachine, true) => {
            "whoever reaches the listener gets the page; this machine gets what it shows"
        }
        (Audience::ThisMachineOrRemoteDeploy, false) => {
            "this machine, or any machine under `--allow-remote-deploy`"
        }
        (Audience::ThisMachineOrRemoteDeploy, true) => {
            "whoever reaches the listener gets the page; for this machine, or any machine under `--allow-remote-deploy`, loading it starts the publish"
        }
    };
    let what = |ask: &Ask| match ask.proof {
        None => "nothing",
        Some(Proof::Token) => "the run's token",
        Some(Proof::TokenFromListedOrigin) => {
            "the run's token, from this origin, a page without one or an origin of `DCL_SCENE_CLI_ALLOWED_ORIGINS`"
        }
        Some(Proof::TokenFromBrowser) => "the run's token from a browser of this machine",
        Some(Proof::TokenOrNavigation) => {
            "the run's token from a browser, unless it is a top-level navigation"
        }
        Some(Proof::ProgramOrNavigation) => {
            "a program's request or a browser's top-level navigation, not `HEAD`"
        }
        Some(Proof::FormToken) => "the page's form token",
        Some(Proof::DeployToken) => {
            "the deploy run's token, and the run's token from a browser of this machine"
        }
    };
    let mut kinds: Vec<(Audience, Option<Proof>, bool)> = Vec::new();
    let kind = |ask: &Ask| (ask.audience, ask.proof, ask.drawn);
    for ask in list.iter().flat_map(|route| route.asks) {
        if !kinds.contains(&kind(ask)) {
            kinds.push(kind(ask));
        }
    }
    let mut out = String::from(
        "| Who the route answers | What else it asks | Routes |\n| --- | --- | --- |\n",
    );
    for wanted in kinds {
        let mut words = None;
        let routes: Vec<String> = list
            .iter()
            .flat_map(|route| route.asks.iter().map(move |ask| (route.path, ask)))
            .filter(|(_, ask)| kind(ask) == wanted)
            .map(|(path, ask)| {
                words = Some((who(ask), what(ask)));
                format!("`{} {path}`", ask.method)
            })
            .collect();
        let (who, what) = words.expect("a kind comes from a row");
        out.push_str(&format!("| {who} | {what} | {} |\n", routes.join(", ")));
    }
    out
}

/// The README's table of routes is this list. On a difference the test
/// prints the table to paste.
#[tokio::test]
async fn the_readme_table_is_the_list_of_routes() {
    let served = serve("route-readme", START).await;
    let mut list = routes(&served.st);
    if !list.iter().any(|route| route.path == "/play/{*path}") {
        // A binary without the embedded player serves the hosted one's
        // redirect at /play and /play/; the README names the embedded form.
        let at = list
            .iter()
            .position(|route| route.path == "/play/")
            .unwrap();
        let (asks, cors_open) = (list[at].asks, list[at].cors_open);
        let handler = get(|| async {});
        list.insert(
            at + 1,
            Route {
                path: "/play/{*path}",
                asks,
                cors_open,
                handler,
            },
        );
    }
    let table = printed_table(&list);
    let readme = include_str!("../../README.md");
    assert!(
        readme.contains(&table),
        "README.md, section Addresses, does not carry this table:\n{table}"
    );
}

/// The pages that carry the run's token or a form token.
const PAGES: [&str; 6] = [
    "/",
    "/deploy",
    "/target",
    "/scene",
    "/storage",
    "/storage?tab=env",
];

/// A page carries the run's token and its form token for a navigation of
/// this machine, peer included: a machine on the network that sends a
/// navigation's headers and names 127.0.0.1 gets the page without either.
/// Every one of them, token or not, is an answer no cache keeps.
#[tokio::test]
async fn a_page_carries_the_token_for_this_machines_navigation_alone() {
    let served = serve("page-token", LAN).await;
    let token = served.st.gate.token.clone();
    let form = deploy_page::token(&served.st).to_string();
    let elsewhere = Asker {
        peer: "10.0.0.7:4000",
        ..PROGRAM
    };
    for path in PAGES {
        let own = served.page(PROGRAM, path).await;
        assert_eq!(own.headers()["cache-control"], "no-store", "{path}");
        assert!(own.headers().get("etag").is_none(), "{path}");
        let own = own.text().await.unwrap();
        assert!(
            own.contains(&token),
            "{path}: this machine's page has the token"
        );
        let other = served.page(elsewhere, path).await;
        assert_eq!(other.headers()["cache-control"], "no-store", "{path}");
        let other = other.text().await.unwrap();
        assert!(
            !other.contains(&token),
            "{path}: the run's token went to a LAN peer"
        );
        assert!(
            !other.contains(&form),
            "{path}: the form token went to a LAN peer"
        );
    }
}

/// Behind a declared forward the launch page gives the token to nobody by
/// their headers; the developer's own link is answered with the same address
/// without the token and a cookie, and the pages that browser opens next are
/// this machine's. The link is answered for a loopback name alone.
#[tokio::test]
async fn the_developers_own_link_makes_a_browser_this_machine() {
    let served = serve("own-link", FORWARDED).await;
    let token = served.st.gate.token.clone();
    for path in PAGES {
        let plain = served.page(PROGRAM, path).await.text().await.unwrap();
        assert!(
            !plain.contains(&token),
            "{path}: the token was served to a loopback request"
        );
    }

    let own = served
        .st
        .gate
        .own_url(served.port)
        .expect("a declared forward has an own link");
    assert_eq!(
        own,
        format!("http://127.0.0.1:{}/?token={token}", served.port)
    );
    let link = format!("/storage?tab=env&token={token}");
    let answer = served.page(PROGRAM, &link).await;
    assert_eq!(answer.status(), 303);
    assert_eq!(answer.headers()["location"], "/storage?tab=env");
    assert_eq!(answer.headers()["cache-control"], "no-store");
    let cookie = answer.headers()["set-cookie"].to_str().unwrap().to_string();
    assert_eq!(
        cookie,
        format!(
            "dcl-preview-{}={token}; Path=/; HttpOnly; SameSite=Strict",
            served.port
        )
    );
    let over_tls = Asker {
        added: Some(("x-forwarded-proto", "https")),
        ..PROGRAM
    };
    let answer = served.page(over_tls, &link).await;
    let cookie = answer.headers()["set-cookie"].to_str().unwrap();
    assert!(cookie.ends_with("; SameSite=Strict; Secure"), "{cookie}");

    let by_public_name = Asker {
        host: "preview.example",
        ..PROGRAM
    };
    let answer = served.page(by_public_name, &link).await;
    assert_eq!(answer.status(), 200, "the link is not answered there");
    assert!(answer.headers().get("set-cookie").is_none());

    let holder = Asker {
        cookie: true,
        ..PROGRAM
    };
    for path in PAGES {
        let page = served.page(holder, path).await.text().await.unwrap();
        assert!(
            page.contains(&token),
            "{path}: the browser of the own link has the token"
        );
    }

    let wrong = served.page(PROGRAM, "/?token=not-the-token").await;
    assert_eq!(wrong.status(), 200);
    assert!(wrong.headers().get("set-cookie").is_none());
    assert!(!wrong.text().await.unwrap().contains(&token));
}

/// Without a declared forward there is no own link, and `?token=` on a page
/// is a query like another.
#[tokio::test]
async fn a_preview_without_a_declared_forward_has_no_own_link() {
    let served = serve("no-own-link", START).await;
    assert_eq!(served.st.gate.own_url(served.port), None);
    let token = served.st.gate.token.clone();
    let answer = served.page(PROGRAM, &format!("/?token={token}")).await;
    assert_eq!(answer.status(), 200);
    assert!(answer.headers().get("set-cookie").is_none());
}

/// The token of `DCL_SCENE_CLI_PREVIEW_TOKEN` is bound to one loopback
/// address: `host` and `storage --target preview` send it there and to no
/// other listener.
#[test]
fn the_token_of_the_environment_is_sent_to_its_preview_alone() {
    let binding = binding_for("run-token", "http://127.0.0.1:8000").unwrap();
    assert_eq!(binding, "run-token@127.0.0.1:8000");
    let sent = |preview: &str| bearer_in(&binding, preview);
    assert_eq!(sent("http://127.0.0.1:8000").as_deref(), Some("run-token"));
    assert_eq!(sent("http://localhost:8000/").as_deref(), Some("run-token"));
    assert_eq!(sent("http://[::1]:8000").as_deref(), Some("run-token"));
    assert_eq!(sent("http://127.0.0.1:8001"), None, "another listener");
    assert_eq!(sent("http://192.168.1.5:8000"), None, "another machine");
    assert_eq!(sent("https://preview.example"), None);
    assert_eq!(sent("not an address"), None);
    assert_eq!(bearer_in("run-token", "http://127.0.0.1:8000"), None);
    assert_eq!(bearer_in("", "http://127.0.0.1:8000"), None);
    assert_eq!(bearer_in("@127.0.0.1:8000", "http://127.0.0.1:8000"), None);
    assert_eq!(
        bearer_in("run-token@192.168.1.5:8000", "http://192.168.1.5:8000"),
        None,
        "a token is never bound to another machine"
    );
    assert_eq!(
        bearer_in("run-token@192.168.1.5:8000", "http://127.0.0.1:8000"),
        None,
        "a token bound to another machine's address is not this preview's"
    );
    assert_eq!(binding_for("run-token", "http://192.168.1.5:8000"), None);
    assert_eq!(binding_for("run-token", "https://preview.example"), None);
}

/// Behind a declared forward a program on this machine is refused like any
/// other request, so the refusal says what makes a request this machine's;
/// without one it does not.
#[tokio::test]
async fn a_refusal_behind_a_declared_forward_says_what_this_machine_is() {
    let said = |mode: Mode| async move {
        let served = serve("forward-hint", mode).await;
        let stranger = Asker {
            token: false,
            peer: "10.0.0.7:4000",
            ..PROGRAM
        };
        let all = routes(&served.st);
        let ask = &all.iter().find(|route| route.path == "/env").unwrap().asks[0];
        let answer = served
            .request(stranger, "GET", "/env", ask)
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), 403);
        let body: Value = answer.json().await.unwrap();
        body["message"].as_str().unwrap().to_string()
    };
    let plain = said(LAN).await;
    assert!(!plain.contains(FORWARD_HINT), "{plain}");
    assert_eq!(said(FORWARDED).await, format!("{plain}; {FORWARD_HINT}"));
}

/// Behind a declared forward the developer's browser at 127.0.0.1 is not
/// this machine until the own link was opened: the pages then say to open
/// that link, not that the preview is on another machine. Without a forward
/// a request from elsewhere is told the preview is hosted elsewhere.
#[tokio::test]
async fn a_page_behind_a_declared_forward_says_to_open_the_own_link() {
    use super::gate::{NOTICE_BEHIND_FORWARD, NOTICE_ELSEWHERE};
    let behind = serve("notice-forward", FORWARDED).await;
    let plain = serve("notice-plain", LAN).await;
    let elsewhere = Asker {
        peer: "10.0.0.7:4000",
        ..PROGRAM
    };
    for path in ["/deploy", "/target", "/scene", "/storage"] {
        let page = behind.page(PROGRAM, path).await.text().await.unwrap();
        assert!(
            page.contains(NOTICE_BEHIND_FORWARD),
            "{path}: no word of the own link behind a declared forward"
        );
        assert!(
            !page.contains(NOTICE_ELSEWHERE),
            "{path}: this machine's browser is told the preview is elsewhere"
        );
        let holder = Asker {
            cookie: true,
            ..PROGRAM
        };
        let page = behind.page(holder, path).await.text().await.unwrap();
        assert!(
            !page.contains(NOTICE_BEHIND_FORWARD),
            "{path}: the notice stays after the link was opened"
        );
        let page = plain.page(elsewhere, path).await.text().await.unwrap();
        assert!(page.contains(NOTICE_ELSEWHERE), "{path}");
        let page = plain.page(PROGRAM, path).await.text().await.unwrap();
        assert!(!page.contains(NOTICE_ELSEWHERE), "{path}");
    }
}

/// Malformed `Host` / `X-Forwarded-Host` / `X-Forwarded-Prefix` values are
/// rejected, `bearer_in` only binds to http/ws loopback URLs, and `own_link`
/// never redirects to a protocol-relative path.
#[tokio::test]
async fn malformed_authorities_and_protocol_relative_own_link_are_rejected() {
    for bad in [
        "evil.com@127.0.0.1:8000",
        "127.0.0.1:8000/foo",
        "127.0.0.1:8000?q=1",
        "127.0.0.1:8000#frag",
        r"127.0.0.1:8000\@evil.com",
        "127.0.0.1:8000/';alert(1);//",
    ] {
        assert!(!loopback_host(bad), "loopback_host accepted {bad:?}");
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-host", bad.parse().unwrap());
        assert_eq!(
            forwarded_host(&headers),
            None,
            "forwarded_host accepted {bad:?}"
        );
    }
    let mut bad_prefix = HeaderMap::new();
    bad_prefix.insert("x-forwarded-prefix", "/ok/';alert(1)".parse().unwrap());
    assert_eq!(forwarded_prefix(&bad_prefix), "");
    assert_eq!(
        bearer_in("tok@127.0.0.1:8000", "ftp://127.0.0.1:8000"),
        None
    );
    assert_eq!(
        bearer_in("tok@127.0.0.1:8000/path", "http://127.0.0.1:8000"),
        None
    );
    assert_eq!(
        bearer_in(r"tok@127.0.0.1:8000\@evil.com", "http://127.0.0.1:8000"),
        None
    );

    let served = serve("own-link-redirect", FORWARDED).await;
    let token = served.st.gate.token.clone();
    let res = served
        .client
        .get(format!(
            "http://127.0.0.1:{}//evil.com/?token={token}",
            served.port
        ))
        .header("x-test-peer", "127.0.0.1:4000")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 303);
    assert_eq!(res.headers().get(header::LOCATION).unwrap(), "/");
}

/// Through `--tunnel --allow-remote-deploy` or a Host-rewriting reverse proxy
/// behind `--public-url`, `other_origin` matches `Origin` against the trusted
/// `X-Forwarded-Host` rather than the internal loopback `Host`.
#[tokio::test]
async fn proxied_tunnel_and_public_url_accept_matching_forwarded_origin() {
    let tunnel = serve(
        "tunnel-remote-deploy",
        Mode {
            name: "start --tunnel --allow-remote-deploy",
            network: false,
            remote_deploy: true,
            declared_forward: false,
            storage_service: false,
        },
    )
    .await;
    let ok = tunnel
        .client
        .post(format!("http://127.0.0.1:{}/deploy/preflight", tunnel.port))
        .header("x-test-peer", "127.0.0.1:4000")
        .header(crate::tunnel::FORWARDED_HEADER, "1")
        .header("x-forwarded-proto", "https")
        .header("x-forwarded-host", "abc.preview.decentraland.org")
        .header("origin", "https://abc.preview.decentraland.org")
        .header("sec-fetch-site", "same-origin")
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_ne!(
        ok.status(),
        403,
        "matching tunnel Origin must pass other_origin: {}",
        ok.text().await.unwrap_or_default()
    );
    let cross = tunnel
        .client
        .post(format!("http://127.0.0.1:{}/deploy/preflight", tunnel.port))
        .header("x-test-peer", "127.0.0.1:4000")
        .header(crate::tunnel::FORWARDED_HEADER, "1")
        .header("x-forwarded-proto", "https")
        .header("x-forwarded-host", "abc.preview.decentraland.org")
        .header("origin", "https://evil.example")
        .header("sec-fetch-site", "same-origin")
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        cross.status(),
        403,
        "mismatched tunnel Origin must be rejected"
    );

    let public = serve(
        "public-remote-deploy",
        Mode {
            name: "start --public-url --allow-remote-deploy",
            network: false,
            remote_deploy: true,
            declared_forward: true,
            storage_service: false,
        },
    )
    .await;
    let pub_ok = public
        .client
        .post(format!("http://127.0.0.1:{}/deploy/preflight", public.port))
        .header("x-test-peer", "127.0.0.1:4000")
        .header("x-forwarded-proto", "https")
        .header("x-forwarded-host", PUBLIC_HOST)
        .header("origin", format!("https://{PUBLIC_HOST}"))
        .header("sec-fetch-site", "same-origin")
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_ne!(
        pub_ok.status(),
        403,
        "matching --public-url Origin must pass other_origin: {}",
        pub_ok.text().await.unwrap_or_default()
    );
    let pub_spoof = public
        .client
        .post(format!("http://127.0.0.1:{}/deploy/preflight", public.port))
        .header("x-test-peer", "127.0.0.1:4000")
        .header("x-forwarded-proto", "https")
        .header("x-forwarded-host", "evil.example")
        .header("origin", "https://evil.example")
        .header("sec-fetch-site", "same-origin")
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        pub_spoof.status(),
        403,
        "untrusted X-Forwarded-Host must not override Host"
    );
}
