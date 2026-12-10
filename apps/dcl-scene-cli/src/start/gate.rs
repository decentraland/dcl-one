//! Who a request is, and whether its route answers it.
//!
//! Every route of the server is listed with who it answers ([`Ask`]), and the
//! router wraps each one in the same layer ([`admit`]), which reads the
//! route's own row: a handler cannot be reached by a request its row does not
//! name, and a handler holds no test of its own. What the layer learned about
//! the request reaches the handler as [`Asked`].
//!
//! What this defends: the developer's data (the scene's stored values and
//! environment, its files, a publish signed by their wallet) against another
//! machine on the network, a client of the tunnel or of a declared forward, a
//! page of another origin in the developer's browser, and a scene's code in
//! the embedded player, which is same-origin with these routes. It does not
//! defend against another program or account on this machine, a forward
//! nobody declared, or whoever reads the terminal's output.

use super::{AppState, forwarded_host, forwarded_prefix, forwarded_proto, origin_list};
use axum::{
    body::Body,
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Version, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// What one run tells its developer's requests from all others by: the run's
/// token, and whether a forward was declared.
#[derive(Clone)]
pub(crate) struct Gate {
    /// The run's capability token. A page gets it from its `<meta>`
    /// ([`Asked::token`]), a program from the `ready` event of `start --json`,
    /// the scene host this run starts from its environment
    /// ([`PREVIEW_TOKEN_ENV`]).
    pub(crate) token: String,
    /// `--public-url`, the one place a run keeps it: something forwards
    /// connections to this server for clients that are anywhere
    /// ([`Gate::declared_forward`]), and they ask for it by this address.
    pub(crate) forward: Option<super::PublicUrl>,
}

impl Default for Gate {
    fn default() -> Self {
        Gate {
            token: mint_token(),
            forward: None,
        }
    }
}

/// The variable a local client of a preview reads the run's token from, as
/// `<token>@<host>:<port>`: the token, and the one address it is sent to
/// ([`bearer_for`]). The scene host `start` spawns gets it there; `start
/// --public-url` prints the line that sets it for `host` and `storage
/// --target preview` run in another terminal.
pub(crate) const PREVIEW_TOKEN_ENV: &str = "DCL_SCENE_CLI_PREVIEW_TOKEN";

/// The value of [`PREVIEW_TOKEN_ENV`] for a client of the preview at
/// `preview`: the token bound to that address. `None` when the address is
/// not a loopback one.
pub(crate) fn binding_for(token: &str, preview: &str) -> Option<String> {
    let url = url::Url::parse(preview.trim()).ok()?;
    let host = url.host_str().filter(|host| loopback_host(host))?;
    Some(format!("{token}@{host}:{}", url.port_or_known_default()?))
}

/// The token `binding` (a value of [`PREVIEW_TOKEN_ENV`]) holds for the
/// preview at `preview`: only when both name a loopback host and the same
/// port. A token is never sent to another machine, nor to another port of
/// this one, where a different program may listen.
pub(crate) fn bearer_in(binding: &str, preview: &str) -> Option<String> {
    let (token, bound) = binding.trim().rsplit_once('@')?;
    let bound = parse_authority(bound)?;
    let preview = url::Url::parse(preview.trim()).ok()?;
    let web = matches!(preview.scheme(), "http" | "https" | "ws" | "wss");
    (!token.is_empty()
        && web
        && loopback_url(&bound)
        && loopback_url(&preview)
        && bound.port_or_known_default() == preview.port_or_known_default())
    .then(|| token.to_string())
}

/// [`bearer_in`] of this process's environment.
pub(crate) fn bearer_for(preview: &str) -> Option<String> {
    bearer_in(&std::env::var(PREVIEW_TOKEN_ENV).ok()?, preview)
}

impl Gate {
    /// Whether a forward was declared (`--public-url`). See
    /// [`Gate::this_machine`].
    pub(crate) fn declared_forward(&self) -> bool {
        self.forward.is_some()
    }

    /// The one test of "this machine".
    ///
    /// Without a declared forward it is a request made on this machine, to
    /// this server by a loopback name, with nothing in between: the peer is a
    /// loopback address, the request is not HTTP/1.0 (what nginx speaks to
    /// its upstream unless told otherwise; no browser and no client of this
    /// CLI does), and the headers are [`direct_to_loopback`]. The tunnel's
    /// agent connects from the loopback address for clients that are
    /// anywhere and stamps its replay ([`crate::tunnel::FORWARDED_HEADER`]);
    /// a reverse proxy on this machine is told apart by the `Host` it passes
    /// on or the header it adds, and one that does neither is not told apart.
    ///
    /// A forward of bytes (`ssh -R`, socat, a proxy that rewrites nothing)
    /// adds no header, and every header of its requests is the far client's
    /// own, `Host` included. So with a declared forward (`--public-url`) no
    /// request is this machine's by its address or its headers: only one
    /// that carries the run's token is, as the bearer, in `?token=` of a
    /// websocket upgrade, or as the cookie of [`Gate::own_link`] on a
    /// browser's navigation. The cookie rides every same-origin request of
    /// that browser, a scene's in the embedded player included, so on
    /// anything but a navigation it proves nothing.
    fn this_machine(
        &self,
        port: u16,
        peer: Option<SocketAddr>,
        version: Version,
        headers: &HeaderMap,
        query: Option<&str>,
        ws_token: bool,
    ) -> bool {
        match self.declared_forward() {
            true => {
                self.bearer_ok(headers)
                    || (ws_token && self.query_ok(query))
                    || (navigation(headers) && self.cookie_ok(port, headers))
            }
            false => {
                peer.is_some_and(|peer| peer.ip().is_loopback())
                    && version != Version::HTTP_10
                    && direct_to_loopback(headers)
            }
        }
    }

    /// What a route says to a request that is not this machine's: `why`,
    /// and behind a declared forward what makes a request this machine's,
    /// since there a program on this machine is refused like any other.
    fn elsewhere(&self, why: &str) -> String {
        match self.declared_forward() {
            true => format!("{why}; {FORWARD_HINT}"),
            false => why.to_string(),
        }
    }

    /// Whether `Authorization: Bearer <token>` carries this run's token.
    pub(super) fn bearer_ok(&self, headers: &HeaderMap) -> bool {
        headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| {
                let (scheme, rest) = v.trim().split_once(' ')?;
                scheme.eq_ignore_ascii_case("bearer").then(|| rest.trim())
            })
            .is_some_and(|given| constant_time_eq(given, &self.token))
    }

    /// Whether `?token=` carries this run's token.
    pub(super) fn query_ok(&self, query: Option<&str>) -> bool {
        query.is_some_and(|q| {
            url::form_urlencoded::parse(q.as_bytes())
                .any(|(k, v)| k == "token" && constant_time_eq(&v, &self.token))
        })
    }

    /// The cookie of [`Gate::own_link`], named by the server's port: a
    /// browser keeps one cookie jar for every port of a host, so two previews
    /// on this machine would otherwise replace each other's.
    pub(crate) fn cookie_name(port: u16) -> String {
        format!("dcl-preview-{port}")
    }

    /// Whether the request carries the cookie [`Gate::own_link`] sets.
    fn cookie_ok(&self, port: u16, headers: &HeaderMap) -> bool {
        let name = Gate::cookie_name(port);
        headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .any(|(k, v)| k == name && constant_time_eq(v, &self.token))
    }

    /// The developer's own link behind a declared forward: the launch page
    /// with the run's token, printed in the terminal and in the `ready`
    /// event, never served.
    pub(crate) fn own_url(&self, port: u16) -> Option<String> {
        self.declared_forward()
            .then(|| format!("http://127.0.0.1:{port}/?token={}", self.token))
    }

    /// The answer to a page asked for by [`Gate::own_url`]: the same address
    /// without the token, and the token as a cookie of this host that
    /// scripts cannot read and other sites' requests do not carry. The
    /// browser's next navigations are then this machine's. Only for a
    /// loopback `Host`: the link names 127.0.0.1, and the public address
    /// gets no cookie. `None` for any other request.
    pub(super) fn own_link(&self, port: u16, req: &Request) -> Option<Response> {
        let asked_by_link = self.declared_forward()
            && req.method() == Method::GET
            && !req.headers().contains_key(header::UPGRADE)
            && host_of(req.headers()).is_some_and(loopback_host)
            && self.query_ok(req.uri().query());
        if !asked_by_link {
            return None;
        }
        let rest: Vec<(String, String)> =
            url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
                .filter(|(k, _)| k != "token")
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
        let path = req.uri().path();
        let safe_path = if path.starts_with('/') && !path.starts_with("//") && !path.contains('\\')
        {
            path
        } else {
            "/"
        };
        let mut location = format!("{}{safe_path}", forwarded_prefix(req.headers()));
        if !rest.is_empty() {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(rest)
                .finish();
            location = format!("{location}?{query}");
        }
        let secure = match forwarded_proto(req.headers()) {
            "https" => "; Secure",
            _ => "",
        };
        let cookie = format!(
            "{}={}; Path=/; HttpOnly; SameSite=Strict{secure}",
            Gate::cookie_name(port),
            self.token
        );
        Some(
            (
                StatusCode::SEE_OTHER,
                [
                    (header::LOCATION, location),
                    (header::SET_COOKIE, cookie),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                    (header::REFERRER_POLICY, "no-referrer".to_string()),
                ],
            )
                .into_response(),
        )
    }
}

/// What [`Gate::elsewhere`] adds behind a declared forward.
pub(super) const FORWARD_HINT: &str = "behind --public-url a request is this machine's only with the run's token: \
     open the link that start printed, or send Authorization: Bearer <token>";

/// How a page starts what it says to a request that is not this machine's
/// ([`Asked::elsewhere_notice`]).
pub(super) const NOTICE_ELSEWHERE: &str = "This preview is hosted on another machine";

/// The same behind a declared forward, where this machine's own browser is
/// such a request until it opened the developer's own link.
pub(super) const NOTICE_BEHIND_FORWARD: &str = "This preview is behind --public-url";

/// What a route answers a browser's request that lacks the run's token.
pub(super) const TOKEN_HINT: &str = "this request needs the preview's capability token: open the launch page at http://127.0.0.1:<port> on the machine running dcl-scene-cli start, or send Authorization: Bearer <token> with the token of the ready event of start --json";

const OTHER_ORIGIN: &str = "this request did not come from the preview's own page";

const UNLISTED_ORIGIN: &str =
    "cross-origin websocket rejected \u{2014} set DCL_SCENE_CLI_ALLOWED_ORIGINS to permit it";

/// Who a route answers, whatever address the listener is bound to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Audience {
    /// Whoever reaches the listener.
    Anyone,
    /// This machine ([`Gate::this_machine`]), whatever the options.
    ThisMachine,
    /// This machine; under `--allow-remote-deploy` any machine as well, which
    /// holds no token of the run: the flag lets it in without one
    /// ([`Proof::TokenFromBrowser`]).
    ThisMachineOrRemoteDeploy,
}

/// What a route that is not for [`Audience::Anyone`] asks on top of its
/// audience. Each of them refuses a page of another origin
/// ([`other_origin`]), except [`Proof::TokenFromListedOrigin`], which has its
/// own list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Proof {
    /// The run's token, as the bearer or in `?token=` of a websocket.
    Token,
    /// [`Proof::Token`], from the preview's own origin, a page without one
    /// (`Origin: null`) or an origin of `DCL_SCENE_CLI_ALLOWED_ORIGINS`: the
    /// inspector runs in other shells than this server's page.
    TokenFromListedOrigin,
    /// The run's token from a browser; a program, which sends no browser
    /// header ([`browser_marked`]), sends none. The embedded player makes a
    /// scene same-origin with these routes, and a scene holds no token.
    TokenFromBrowser,
    /// As [`Proof::TokenFromBrowser`], and a browser's top-level navigation
    /// passes without the token: a page load, a download link.
    TokenOrNavigation,
    /// A program's request or a browser's top-level navigation, never a
    /// page's fetch, token or not: what may start something by loading.
    ProgramOrNavigation,
    /// The token of the page's form, which a page carries when
    /// [`Asked::token`] gives it the run's.
    FormToken,
    /// The deploy run's own token, in `X-Deploy-Token`, while a run is
    /// pending, on top of [`Proof::TokenFromBrowser`].
    DeployToken,
}

/// One method of a route: who it answers and what it says to the others.
/// `*` is every method; `GET` is `HEAD` too.
#[derive(Clone, Copy)]
pub(crate) struct Ask {
    pub(crate) method: &'static str,
    pub(crate) audience: Audience,
    /// `None` for [`Audience::Anyone`] alone.
    pub(crate) proof: Option<Proof>,
    /// The route's words to a request that is not of its audience.
    elsewhere: &'static str,
    /// Its words to one of its audience that lacks the proof.
    unproven: &'static str,
    /// The shape of its refusals: plain text, or the JSON of its API.
    reply: fn(StatusCode, String) -> Response,
    /// The route is a page: a request its row does not admit is served the
    /// page all the same, drawn without what the row guards
    /// ([`Asked::admitted`]).
    pub(crate) drawn: bool,
    /// The route is a WebSocket upgrade endpoint that accepts `?token=` on
    /// genuine WebSocket upgrades (`GET` with `Upgrade: websocket` and
    /// `Connection: upgrade`).
    pub(crate) ws_upgrade: bool,
}

fn plain(status: StatusCode, why: String) -> Response {
    (status, format!("{why}\n")).into_response()
}

impl Ask {
    /// `method` answered to whoever reaches the listener.
    pub(crate) const fn open(method: &'static str) -> Ask {
        Ask {
            method,
            audience: Audience::Anyone,
            proof: None,
            elsewhere: "",
            unproven: "",
            reply: plain,
            drawn: false,
            ws_upgrade: false,
        }
    }

    /// `method` answered to `audience` with `proof`; `elsewhere` is what the
    /// route says to the others.
    pub(crate) const fn only(
        method: &'static str,
        audience: Audience,
        proof: Proof,
        elsewhere: &'static str,
    ) -> Ask {
        Ask {
            method,
            audience,
            proof: Some(proof),
            elsewhere,
            unproven: TOKEN_HINT,
            reply: plain,
            drawn: false,
            ws_upgrade: false,
        }
    }

    /// The same row for another method.
    pub(crate) const fn on(mut self, method: &'static str) -> Ask {
        self.method = method;
        self
    }

    /// The route's own words to a request that lacks the proof.
    pub(crate) const fn unproven(mut self, why: &'static str) -> Ask {
        self.unproven = why;
        self
    }

    /// Refusals in the shape of the route's API.
    pub(crate) const fn reply(mut self, reply: fn(StatusCode, String) -> Response) -> Ask {
        self.reply = reply;
        self
    }

    /// A page: served to everyone, drawn for the row's audience.
    pub(crate) const fn drawn(mut self) -> Ask {
        self.drawn = true;
        self
    }

    /// A WebSocket upgrade route that accepts `?token=` on genuine upgrades.
    pub(crate) const fn ws_upgrade(mut self) -> Ask {
        self.ws_upgrade = true;
        self
    }

    /// The row that answers `method`: its own, else `GET`'s for `HEAD`, else
    /// the row of every method.
    fn of<'a>(asks: &'a [Ask], method: &Method) -> Option<&'a Ask> {
        let named = |name: &str| asks.iter().find(|ask| ask.method == name);
        named(method.as_str())
            .or_else(|| (method == Method::HEAD).then(|| named("GET")).flatten())
            .or_else(|| named("*"))
    }
}

impl std::fmt::Debug for Ask {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({:?}, {:?})", self.method, self.audience, self.proof)?;
        match self.drawn {
            true => write!(f, ", drawn"),
            false => Ok(()),
        }
    }
}

/// Why the layer refuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refusal {
    /// Not of the route's audience: 403, in the route's own words.
    Elsewhere,
    /// A page of another origin: 403.
    OtherOrigin(&'static str),
    /// Without the run's token: 401.
    NoToken,
    /// Without the form's or the deploy run's token: 403.
    NoOtherToken,
    /// A form too large to read its token from: 413.
    TooLarge,
}

/// What the layer learned about a request, for the handler that draws for
/// it. A handler that reads it gives an answer that differs by who asked, so
/// the layer marks that answer as one no cache may keep.
#[derive(Clone, Debug)]
pub(crate) struct Asked {
    this_machine: bool,
    token: Option<Arc<str>>,
    admitted: bool,
    declared_forward: bool,
    read: Arc<AtomicBool>,
}

impl Asked {
    fn note(&self) {
        self.read.store(true, Ordering::Relaxed);
    }

    /// The request is this machine's ([`Gate::this_machine`]).
    pub(crate) fn this_machine(&self) -> bool {
        self.note();
        self.this_machine
    }

    /// The run's token, for a page that may carry it: this machine's own
    /// page load, which is a browser's top-level navigation, or a request
    /// that already holds the token as the bearer (a page re-fetching itself
    /// to redraw). Nothing else: a page is readable by a same-origin fetch,
    /// which would hand it to a scene in the embedded player; a header-less
    /// request would hand it to a scene in the native client; and a framed
    /// navigation (`Sec-Fetch-Dest: iframe`) to whoever framed the page. A
    /// client without Fetch Metadata gets the page without it. Behind a
    /// declared forward this machine's navigation is the one that carries
    /// the cookie of the developer's own link ([`Gate::own_link`]): the
    /// token is served to a request that already holds it and to no other.
    pub(crate) fn token(&self) -> Option<&str> {
        self.note();
        self.token.as_deref()
    }

    /// The route's row admits the request. Always true past the layer on a
    /// row that is not drawn; on a drawn one the page reads it to leave out
    /// what the row guards.
    pub(crate) fn admitted(&self) -> bool {
        self.note();
        self.admitted
    }

    /// What a page says in place of what it does only for this machine:
    /// nothing to this machine; to another, that the preview is hosted
    /// elsewhere and `clause`; behind a declared forward, where this
    /// machine's own browser is told apart by the link `start` printed, to
    /// open that link.
    pub(crate) fn elsewhere_notice(&self, clause: &str) -> Option<String> {
        if self.this_machine() {
            return None;
        }
        Some(match self.declared_forward {
            true => format!(
                "{NOTICE_BEHIND_FORWARD}, where a browser is this machine's only after it opened \
                 the link that start printed (\u{201c}Your own link\u{201d} in its terminal), so {clause}. \
                 Open that link to make changes."
            ),
            false => format!(
                "{NOTICE_ELSEWHERE}, so {clause}. \
                 Open this page on the hosting machine to make changes."
            ),
        })
    }

    /// As the layer builds it for `headers` of a request that is this
    /// machine's or not, on a row that admits it.
    #[cfg(test)]
    pub(crate) fn of(st: &AppState, headers: &HeaderMap, this_machine: bool) -> Asked {
        let page_load = st.gate.bearer_ok(headers) || top_level_navigation(headers);
        Asked {
            this_machine,
            token: (this_machine && page_load).then(|| st.gate.token.as_str().into()),
            admitted: true,
            declared_forward: st.gate.declared_forward(),
            read: Arc::default(),
        }
    }

    /// [`Asked::of`] on a drawn row that does not admit the request.
    #[cfg(test)]
    pub(crate) fn not_admitted(mut self) -> Asked {
        self.admitted = false;
        self
    }
}

/// The largest form the layer reads a token from: what the form extractor
/// itself accepts.
const FORM_LIMIT: usize = 2 * 1024 * 1024;

/// The layer around every route: the row of `asks` for the request's method
/// decides, and no handler runs for a request its row refuses.
///
/// A method no row names is answered 405 here. A row for anyone passes. Any
/// other asks, in this order: the audience; the
/// origin (no page of another origin); the proof. A refusal is the route's
/// words in the route's shape; on a drawn row the page is served instead,
/// told that the row did not admit the request. `HEAD` is asked as `GET` and
/// is never admitted on a drawn row, so it reads a page without starting what
/// loading the page starts. Every answer of a row that is not for anyone, and
/// every answer whose handler read [`Asked`], is marked `no-store` and varies
/// by what the decision read.
pub(super) async fn admit(
    State((st, asks)): State<(Arc<AppState>, &'static [Ask])>,
    mut req: Request,
    next: Next,
) -> Response {
    let Some(ask) = Ask::of(asks, req.method()) else {
        // A method the route's handler may answer and its rows do not name
        // reaches no handler.
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    };
    let headers = req.headers();
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|peer| peer.0);
    let query = req.uri().query();
    let ws_token = ask.ws_upgrade && is_websocket_upgrade(req.method(), headers);
    let this_machine = st
        .gate
        .this_machine(st.port, peer, req.version(), headers, query, ws_token);
    let bearer = st.gate.bearer_ok(headers) || (ws_token && st.gate.query_ok(query));
    let top_level = top_level_navigation(headers);
    let mut asked = Asked {
        this_machine,
        token: (this_machine && (bearer || top_level)).then(|| st.gate.token.as_str().into()),
        admitted: true,
        declared_forward: st.gate.declared_forward(),
        read: Arc::default(),
    };
    let mut verdict = match ask.proof {
        None => Ok(()),
        Some(proof) => {
            let let_in = ask.audience == Audience::ThisMachineOrRemoteDeploy
                && st.allow_remote_deploy
                && !this_machine;
            let browser = browser_marked(headers);
            let trusted_forwarded_host = forwarded_host(headers).filter(|fh| {
                (peer.is_some_and(|peer| peer.ip().is_loopback())
                    && headers.contains_key(crate::tunnel::FORWARDED_HEADER))
                    || st.gate.forward.as_ref().is_some_and(|p| p.is_named(fh))
            });
            let expected_host = trusted_forwarded_host
                .as_deref()
                .or_else(|| host_of(headers))
                .unwrap_or_default();
            let origin = match proof {
                Proof::TokenFromListedOrigin => {
                    (!listed_origin(headers)).then_some(UNLISTED_ORIGIN)
                }
                _ => other_origin_for(headers, expected_host),
            };
            if !this_machine && !let_in {
                Err(Refusal::Elsewhere)
            } else if let Some(why) = origin {
                Err(Refusal::OtherOrigin(why))
            } else {
                let proven = match proof {
                    Proof::Token | Proof::TokenFromListedOrigin => bearer,
                    Proof::TokenFromBrowser => !browser || bearer || let_in,
                    Proof::TokenOrNavigation => !browser || bearer || top_level,
                    Proof::ProgramOrNavigation => !browser || top_level,
                    // Read from the body below, once the rest has passed.
                    Proof::FormToken => true,
                    Proof::DeployToken => {
                        (!browser || bearer || let_in)
                            && super::deploy_api::holds_run_token(&st, headers)
                    }
                };
                match (proven, proof) {
                    (true, _) => Ok(()),
                    (false, Proof::DeployToken) if !browser || bearer || let_in => {
                        Err(Refusal::NoOtherToken)
                    }
                    (false, _) => Err(Refusal::NoToken),
                }
            }
        }
    };
    if verdict.is_ok() && ask.proof == Some(Proof::FormToken) {
        let (parts, body) = req.into_parts();
        let bytes = axum::body::to_bytes(body, FORM_LIMIT).await;
        let given = bytes.as_ref().ok().and_then(|bytes| {
            url::form_urlencoded::parse(bytes)
                .find(|(k, _)| k == "token")
                .map(|(_, v)| v.into_owned())
        });
        verdict = match (&bytes, given) {
            (Err(_), _) => Err(Refusal::TooLarge),
            (Ok(_), Some(given)) if constant_time_eq(&given, super::deploy_page::token(&st)) => {
                Ok(())
            }
            (Ok(_), _) => Err(Refusal::NoOtherToken),
        };
        req = Request::from_parts(parts, Body::from(bytes.unwrap_or_default()));
    }
    if ask.drawn && req.method() == Method::HEAD {
        verdict = verdict.and(Err(Refusal::Elsewhere));
    }
    let closed = ask.proof.is_some();
    let mut response = match verdict {
        Ok(()) => {
            req.extensions_mut().insert(asked.clone());
            next.run(req).await
        }
        Err(_) if ask.drawn => {
            asked.admitted = false;
            req.extensions_mut().insert(asked.clone());
            next.run(req).await
        }
        Err(refusal) => {
            let (status, why) = match refusal {
                Refusal::Elsewhere => (StatusCode::FORBIDDEN, st.gate.elsewhere(ask.elsewhere)),
                Refusal::OtherOrigin(why) => (StatusCode::FORBIDDEN, why.to_string()),
                Refusal::NoToken => {
                    let why = match ask.proof {
                        // The row's own words are for its other token.
                        Some(Proof::DeployToken) => TOKEN_HINT,
                        _ => ask.unproven,
                    };
                    (StatusCode::UNAUTHORIZED, why.to_string())
                }
                Refusal::NoOtherToken => (StatusCode::FORBIDDEN, ask.unproven.to_string()),
                Refusal::TooLarge => (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "the form is too large".to_string(),
                ),
            };
            (ask.reply)(status, why)
        }
    };
    if closed || asked.read.load(Ordering::Relaxed) {
        differs_by_asker(response.headers_mut());
    }
    response
}

/// Marks an answer that differs by who asked: no cache keeps it, so a script
/// of this origin cannot read back from the browser's cache what the
/// developer's own navigation was given; and it varies by what the decision
/// read, for a cache that stores despite the first.
fn differs_by_asker(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.remove(header::ETAG);
    headers.append(
        header::VARY,
        HeaderValue::from_static("Sec-Fetch-Mode, Sec-Fetch-Dest, Cookie, Authorization"),
    );
}

fn host_of(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::HOST).and_then(|v| v.to_str().ok())
}

/// The header half of "this machine" without a declared forward: the request
/// asks for a loopback `Host` and carries nothing a proxy adds: no
/// `Forwarded`, no `X-Forwarded-*` (the tunnel's stamp among them), no `Via`,
/// and none of the headers a proxy names its client in. A request with no
/// `Host` is not one.
fn direct_to_loopback(headers: &HeaderMap) -> bool {
    const PROXY_HEADERS: [&str; 5] = [
        "forwarded",
        "via",
        "x-real-ip",
        "cf-connecting-ip",
        "true-client-ip",
    ];
    let forwarded = headers.keys().any(|name| {
        let name = name.as_str();
        PROXY_HEADERS.contains(&name) || name.starts_with("x-forwarded-")
    });
    !forwarded && host_of(headers).is_some_and(loopback_host)
}

/// A request from a page of another origin, by `Sec-Fetch-Site` when the
/// browser sends it, then by `Origin` parsed and compared with `Host` as a
/// whole — scheme, host and port — so `http://evil127.0.0.1:8000` is not
/// `127.0.0.1:8000`. After a DNS rebind `Origin` and `Host` agree on the
/// attacker's name: that request is refused as not this machine's, since the
/// name is not a loopback one and the page holds no token.
#[cfg(test)]
pub(super) fn other_origin(headers: &HeaderMap) -> Option<&'static str> {
    other_origin_for(headers, host_of(headers).unwrap_or_default())
}

fn other_origin_for(headers: &HeaderMap, host: &str) -> Option<&'static str> {
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok())
        && site != "same-origin"
        && site != "none"
    {
        return Some(OTHER_ORIGIN);
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())
        && !same_origin(origin, forwarded_proto(headers), host)
    {
        return Some(OTHER_ORIGIN);
    }
    None
}

/// Whether an `Origin` header names exactly the origin of a request that
/// arrived over `proto` for `host` (a `Host` header, port optional; the
/// scheme's default port when absent on either side).
fn same_origin(origin: &str, proto: &str, host: &str) -> bool {
    let Ok(origin) = url::Url::parse(origin.trim()) else {
        return false;
    };
    let Some(local) = parse_authority(host.trim()) else {
        return false;
    };
    let local_port = local.port().or(match proto {
        "https" => Some(443),
        "http" => Some(80),
        _ => None,
    });
    origin.scheme() == proto
        && origin.username().is_empty()
        && origin.password().is_none()
        && origin.path() == "/"
        && origin.query().is_none()
        && origin.fragment().is_none()
        && origin.host().is_some()
        && origin.host() == local.host()
        && origin.port_or_known_default() == local_port
}

/// What [`Proof::TokenFromListedOrigin`] accepts: no `Origin`, `Origin:
/// null`, the origin the request itself names, or one of
/// `DCL_SCENE_CLI_ALLOWED_ORIGINS`.
pub(super) fn listed_origin(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let origin = origin.trim();
    if origin.is_empty() || origin.eq_ignore_ascii_case("null") {
        return true;
    }
    let Some(origin_authority) = super::authority_of(origin) else {
        return false;
    };
    let request_authority = forwarded_host(headers)
        .or_else(|| host_of(headers).map(str::to_string))
        .map(|h| h.to_ascii_lowercase());
    if request_authority.as_deref() == Some(origin_authority.as_str()) {
        return true;
    }
    origin_list(
        std::env::var("DCL_SCENE_CLI_ALLOWED_ORIGINS")
            .ok()
            .as_deref(),
    )
    .iter()
    .any(|a| a.eq_ignore_ascii_case(&origin_authority) || a.eq_ignore_ascii_case(origin))
}

/// 32 random bytes, base64url: a bearer that rides a URL query unencoded.
pub(super) fn mint_token() -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

pub(super) fn constant_time_eq(given: &str, expected: &str) -> bool {
    given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

fn fetch_metadata(headers: &HeaderMap, name: &str, expected: &str) -> bool {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case(expected))
}

/// A browser navigating a window to the address: `Sec-Fetch-Mode: navigate`
/// and `Sec-Fetch-Dest: document`, which a page's script cannot put on a
/// request of its own. A link, the address bar, a form's submission; not a
/// fetch, a subresource or a framed page.
fn navigation(headers: &HeaderMap) -> bool {
    fetch_metadata(headers, "sec-fetch-mode", "navigate")
        && fetch_metadata(headers, "sec-fetch-dest", "document")
}

/// A [`navigation`] that reads: no `Origin`, which a form's submission
/// carries.
fn top_level_navigation(headers: &HeaderMap) -> bool {
    !headers.contains_key(header::ORIGIN) && navigation(headers)
}

/// Whether a browser sent this request: `Sec-Fetch-Site` rides every
/// request a current browser makes, and `Origin` every one that is not a
/// same-origin GET. A request with neither is a local process — the host
/// isolate, the `storage` CLI, curl — which the test of this machine already
/// trusts; one with either is a page, which must hold the token even from
/// this origin, since the embedded player makes a scene same-origin with
/// these routes.
fn browser_marked(headers: &HeaderMap) -> bool {
    headers.contains_key("sec-fetch-site") || headers.contains_key(header::ORIGIN)
}

fn is_websocket_upgrade(method: &Method, headers: &HeaderMap) -> bool {
    method == Method::GET
        && headers
            .get(header::UPGRADE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"))
        && headers
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .any(|tok| tok.trim().eq_ignore_ascii_case("upgrade"))
}

/// Parses a bare `host[:port]` authority (as carried by `Host` or
/// `X-Forwarded-Host`), rejecting userinfo, paths, queries, fragments,
/// quotes, angle brackets, whitespace, and control characters.
pub(super) fn parse_authority(host: &str) -> Option<url::Url> {
    if host.is_empty()
        || host.contains(['/', '\\', '?', '#', '@', '\'', '"', '<', '>'])
        || host.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let url = url::Url::parse(&format!("http://{host}")).ok()?;
    (url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

/// `localhost`, `127.0.0.0/8` or `[::1]`, with or without a port: a `Host`
/// header that names this machine by a loopback name.
pub(crate) fn loopback_host(host: &str) -> bool {
    parse_authority(host).is_some_and(|url| loopback_url(&url))
}

/// Whether the host of `url` is a loopback name: the one reading of it, for
/// a `Host` header ([`loopback_host`]) and for an address a page names.
pub(crate) fn loopback_url(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}
