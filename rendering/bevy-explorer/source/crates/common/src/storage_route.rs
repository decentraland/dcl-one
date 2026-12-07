//! Where a scene server sends the world-storage requests its scenes address to the hardcoded
//! hosts. A scene's SDK picks `storage.decentraland.org` or `.zone` itself, so a server whose
//! storage service is another origin rewrites a scene's fetches and signed fetches to those hosts
//! to it, or refuses them, and refuses a scene's WebSockets to them. A client, and a server whose
//! storage service is a hardcoded host, keep them as they are.
//!
//! Both the engine (signing) and the scene runtime (sending) apply [`route_with`] to the same
//! URL with the same storage service, so the signature, the address checks and the request all
//! see one final URL.

use url::Url;

use crate::{
    base_domain::{self, Service},
    util::UrlLoopbackExt,
};

const STORAGE_HOSTS: [&str; 2] = ["storage.decentraland.org", "storage.decentraland.zone"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    Unchanged,
    Rewritten(Url),
    Refused(&'static str),
}

/// A hardcoded storage host, ignoring case and one trailing dot.
fn is_hardcoded(host: &str) -> bool {
    let host = host.strip_suffix('.').unwrap_or(host);
    STORAGE_HOSTS.iter().any(|h| h.eq_ignore_ascii_case(host))
}

/// Why a storage service value is not an origin (`scheme://host[:port]`), if it is not.
fn non_origin(storage: &str) -> Option<&'static str> {
    let Ok(url) = Url::parse(storage) else {
        return Some("the storage service is not a url");
    };
    if !url.username().is_empty() || url.password().is_some() {
        Some("the storage service must not carry credentials")
    } else if url.path() != "/" {
        Some("the storage service must be an origin, with no path")
    } else if url.query().is_some() || url.fragment().is_some() {
        Some("the storage service must not have a query or fragment")
    } else {
        None
    }
}

/// One RFC 1123 DNS label: lowercase letters, digits and `-`, 1-63 long, no `-` at either end.
fn dns_label(label: &str) -> bool {
    (1..=63).contains(&label.len())
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !label.starts_with('-')
        && !label.ends_with('-')
}

/// `http://<name>.<namespace>.svc.cluster.local[:port][/]`, read from the raw value: a cluster
/// service name, an optional port 1-65535 without a leading zero and nothing else. Keep in step
/// with `in_cluster_http_origin` in `services/catalyst/multiplayer/src/config.rs`, which checks
/// the value the multiplayer controller hands the engine.
fn is_in_cluster_service(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    let port_ok = port.is_none_or(|p| {
        !p.starts_with('0')
            && p.bytes().all(|b| b.is_ascii_digit())
            && p.parse::<u16>().is_ok_and(|p| p > 0)
    });
    let host_ok = match host.split('.').collect::<Vec<_>>()[..] {
        [name, namespace, "svc", "cluster", "local"] => dns_label(name) && dns_label(namespace),
        _ => false,
    };
    port_ok
        && host_ok
        && Url::parse(raw).is_ok_and(|url| url.scheme() == "http" && url.host_str() == Some(host))
}

/// The storage service as the route reads it: `Ok(None)` when its host is a hardcoded host
/// (nothing is rewritten), `Ok(Some(origin))` for an https origin or an in-cluster http service
/// (`is_in_cluster_service`), else why the hardcoded hosts' requests cannot go to it.
pub fn parse(storage: &str) -> Result<Option<Url>, &'static str> {
    let url = Url::parse(storage).map_err(|_| "the storage service is not a url")?;
    if url.host_str().is_some_and(is_hardcoded) {
        return Ok(None);
    }
    if let Some(why) = non_origin(storage) {
        return Err(why);
    }
    match url.scheme() {
        "https" => Ok(Some(url)),
        "http" if is_in_cluster_service(storage) => Ok(Some(url)),
        "http" => Err("an http storage service must be an in-cluster service"),
        _ => Err("the storage service is not https"),
    }
}

/// Why a server must not start with the storage service `storage`, if so: a storage service that
/// is not a hardcoded host must be an origin, and over http an in-cluster service. A hardcoded host
/// is taken as it is, since nothing is rerouted to it.
pub fn refuses_to_start(storage: &str) -> Option<&'static str> {
    let why = parse(storage).err()?;
    let http = Url::parse(storage).is_ok_and(|url| url.scheme() == "http");
    (http || non_origin(storage).is_some()).then_some(why)
}

/// How a server's storage service routes the hardcoded hosts.
enum Reroute {
    /// Nothing is rewritten: a client, or a storage service that is a hardcoded host.
    Off,
    /// To this https origin or in-cluster http service.
    To(Url),
    /// The hardcoded hosts are refused, and why.
    Refused(&'static str),
}

impl Reroute {
    /// A server that does not know its storage service refuses the hardcoded hosts.
    fn of(storage: Option<&str>, server: bool) -> Self {
        if !server {
            return Self::Off;
        }
        match storage.map(parse) {
            Some(Ok(None)) => Self::Off,
            Some(Ok(Some(origin))) => Self::To(origin),
            Some(Err(why)) => Self::Refused(why),
            None => Self::Refused("the storage service is unknown"),
        }
    }

    fn route(&self, url: &Url) -> Route {
        if !url.host_str().is_some_and(is_hardcoded) {
            return Route::Unchanged;
        }
        let origin = match self {
            Self::Off => return Route::Unchanged,
            Self::Refused(why) => return Route::Refused(why),
            Self::To(origin) => origin,
        };
        if url.scheme() != "https" {
            return Route::Refused("only https storage requests are rerouted");
        }
        if url.port().is_some() {
            return Route::Refused("only storage requests on the default port are rerouted");
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Route::Refused("storage requests must not carry credentials");
        }
        // path and query are kept byte for byte; the scheme goes first so the port is read
        // against the storage service's scheme
        let mut target = url.clone();
        if target.set_scheme(origin.scheme()).is_err()
            || target.set_host(origin.host_str()).is_err()
            || target.set_port(origin.port()).is_err()
        {
            return Route::Refused("the storage service is unusable");
        }
        target.set_fragment(None);
        Route::Rewritten(target)
    }

    /// Whether a request to `url` may carry the storage delegation, `storage` being the storage
    /// service this reroute was read from.
    fn delegated(&self, storage: Option<&str>, url: &Url, rewritten: bool) -> bool {
        let at = |service: &Url| {
            service.scheme() == url.scheme()
                && service.host_str() == url.host_str()
                && service.port_or_known_default() == url.port_or_known_default()
        };
        match self {
            Self::Off => {
                url.scheme() == "https"
                    && (url
                        .host_str()
                        .is_some_and(|host| STORAGE_HOSTS.contains(&host))
                        || storage
                            .and_then(|storage| Url::parse(storage).ok())
                            .is_some_and(|service| service.scheme() == "https" && at(&service)))
            }
            // `parse` gives an https origin or an in-cluster http service, which only a request
            // the route rewrote reaches with the delegation
            Self::To(origin) => at(origin) && (origin.scheme() == "https" || rewritten),
            Self::Refused(_) => false,
        }
    }
}

/// The route of `url` for a scene of a server (`server`) whose storage service is `storage`.
/// A server that does not know its storage service refuses the hardcoded hosts.
pub fn route_with(storage: Option<&str>, server: bool, url: &Url) -> Route {
    Reroute::of(storage, server).route(url)
}

/// Whether a request to `url` may carry the storage delegation, for a server (`server`) whose
/// storage service is `storage`: exactly the storage service's scheme, host and port, which is
/// https or, while a server reroutes, an in-cluster http service. Without an active reroute (a
/// client, or a hardcoded storage service) only https matches, and the hardcoded hosts too.
pub fn is_storage_request_with(storage: &str, server: bool, url: &Url, rewritten: bool) -> bool {
    Reroute::of(Some(storage), server).delegated(Some(storage), url, rewritten)
}

/// The final URL of a scene's signed fetch to `uri` as the engine signs it, for a server
/// (`server`) whose storage service is `storage`, and whether the route rewrote it: a body hash
/// is 64 lowercase hex characters, the URL has no credentials and is https or wss outside preview
/// and loopback, its fragment is dropped, then the storage route applies. Or why it is refused.
pub fn signed_fetch_target(
    uri: &str,
    body_hash: Option<&str>,
    preview: bool,
    storage: Option<&str>,
    server: bool,
) -> Result<(Url, bool), String> {
    if let Some(hash) = body_hash {
        if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err("expected a 64-character lowercase hexadecimal body hash".to_owned());
        }
    }
    let mut parsed = Url::parse(uri).map_err(|e| format!("invalid signed fetch URL: {e}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("signed fetch URLs cannot contain credentials".to_owned());
    }
    if !(preview || ["https", "wss"].contains(&parsed.scheme()) || parsed.is_loopback()) {
        return Err("signed fetch requires HTTPS or WSS outside preview or loopback".to_owned());
    }
    // Fetch applies WHATWG path normalization and strips fragments before transmission.
    parsed.set_fragment(None);
    match route_with(storage, server, &parsed) {
        Route::Unchanged => Ok((parsed, false)),
        Route::Rewritten(target) => Ok((target, true)),
        Route::Refused(why) => Err(format!("storage request refused: {why}")),
    }
}

/// A scene request after the route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SceneRequest {
    /// The URL sent in place of the requested one.
    pub rewritten: Option<Url>,
    /// The route rewrote it to an in-cluster http storage service, whose host this is.
    pub in_cluster: Option<String>,
    /// It counts as a storage request.
    pub storage: bool,
}

/// The route of a scene's request to `url` and whether it counts as a storage request, for a
/// scene of a server (`server`) whose storage service is `storage`, or why it is refused. While a
/// server reroutes the hardcoded hosts, a storage request is one that may carry the storage
/// delegation ([`is_storage_request_with`]). Otherwise it is one to a `storage.decentraland.<tld>`
/// host, over any scheme and port.
pub fn route_scene_request(
    storage: Option<&str>,
    server: bool,
    url: &Url,
) -> Result<SceneRequest, &'static str> {
    let reroute = Reroute::of(storage, server);
    let rewritten = match reroute.route(url) {
        Route::Unchanged => None,
        Route::Rewritten(target) => Some(target),
        Route::Refused(why) => return Err(why),
    };
    let in_cluster = rewritten
        .as_ref()
        .filter(|target| target.scheme() == "http")
        .and_then(|target| target.host_str().map(str::to_owned));
    let storage = match reroute {
        Reroute::Off => url.host_str().is_some_and(|host| {
            host.strip_prefix("storage.decentraland.")
                .is_some_and(|tld| !tld.contains('.'))
        }),
        _ => reroute.delegated(
            storage,
            rewritten.as_ref().unwrap_or(url),
            rewritten.is_some(),
        ),
    };
    Ok(SceneRequest {
        rewritten,
        in_cluster,
        storage,
    })
}

/// Whether this engine is a native scene server, whose scenes' requests the route applies to.
/// The web scene server sends its scenes' requests from the browser, where they cannot be
/// rerouted, and holds no delegations.
pub fn native_server() -> bool {
    crate::structs::server_mode() && !cfg!(target_arch = "wasm32")
}

/// The engine's decision to route a scene's requests, handed to the scene runtime so it routes
/// them as the engine signs them: present on a native server only, with its storage service. A
/// route without a storage service refuses the hardcoded hosts.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct StorageRoute {
    pub service: Option<String>,
}

/// The route this engine hands its scenes' runtime. None outside a native server.
pub fn scene_storage_route() -> Option<StorageRoute> {
    native_server().then(|| StorageRoute {
        service: Some(base_domain::service(Service::Storage)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const STORAGE: &str = "https://storage.example";
    const INTERNAL: &str = "http://gateway-storage.catalyst.svc.cluster.local:8081";

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    fn rewritten(raw: &str) -> String {
        match route_with(Some(STORAGE), true, &url(raw)) {
            Route::Rewritten(target) => target.to_string(),
            other => panic!("{raw}: {other:?}"),
        }
    }

    fn refused(storage: Option<&str>, raw: &str) -> bool {
        matches!(route_with(storage, true, &url(raw)), Route::Refused(_))
    }

    #[test]
    fn server_reroutes_hardcoded_hosts_to_the_storage_origin() {
        assert_eq!(
            rewritten("https://storage.decentraland.org/values/k?x=1"),
            "https://storage.example/values/k?x=1"
        );
        assert_eq!(
            rewritten("https://storage.decentraland.zone/values/k"),
            "https://storage.example/values/k"
        );
        for raw in [
            "https://STORAGE.decentraland.org/values/k",
            "https://storage.decentraland.org./values/k",
            "https://storage.decentraland.org:443/values/k",
            "https://storage.decentraland.org/values/k#fragment",
        ] {
            assert_eq!(rewritten(raw), "https://storage.example/values/k");
        }
        assert_eq!(
            rewritten("https://storage.decentraland.org/players/0xabc/values/a%2Fb"),
            "https://storage.example/players/0xabc/values/a%2Fb"
        );
        // a port of the storage service is kept
        assert_eq!(
            route_with(
                Some("https://storage.example:8443"),
                true,
                &url("https://storage.decentraland.org/env/k")
            ),
            Route::Rewritten(url("https://storage.example:8443/env/k"))
        );
    }

    #[test]
    fn other_hosts_are_unchanged() {
        for raw in [
            "https://storage.other.example/x",
            "https://storage.decentraland.org.evil.example/values/k",
            "https://evilstorage.decentraland.org/values/k",
            "https://storage.decentraland.org@evil.example/values/k",
            "https://storage.decentraland.today/values/k",
        ] {
            assert_eq!(
                route_with(Some(STORAGE), true, &url(raw)),
                Route::Unchanged,
                "{raw}"
            );
            assert!(
                !is_storage_request_with(STORAGE, true, &url(raw), false),
                "{raw}"
            );
        }
    }

    #[test]
    fn hardcoded_hosts_that_cannot_be_rerouted_are_refused() {
        for raw in [
            "http://storage.decentraland.org/values/k",
            "wss://storage.decentraland.org/values/k",
            "https://storage.decentraland.org:8443/values/k",
            "https://user@storage.decentraland.org/values/k",
            "https://user:pass@storage.decentraland.zone/values/k",
        ] {
            assert!(refused(Some(STORAGE), raw), "{raw}");
        }
    }

    #[test]
    fn unusable_or_unknown_storage_service_refuses_hardcoded_hosts() {
        for storage in [
            Some("http://storage.example"),
            Some("https://storage.other.example/world-storage"),
            Some("https://user@storage.example"),
            Some("not a url"),
            None,
        ] {
            assert!(
                refused(storage, "https://storage.decentraland.org/values/k"),
                "{storage:?}"
            );
            // what is not a hardcoded host is still left alone
            assert_eq!(
                route_with(storage, true, &url("https://storage.other.example/x")),
                Route::Unchanged
            );
        }
    }

    #[test]
    fn hardcoded_storage_service_or_client_leaves_everything_unchanged() {
        let urls = [
            "https://storage.decentraland.org/values/k",
            "https://storage.decentraland.zone/values/k",
            "http://storage.decentraland.org/values/k",
            "https://storage.decentraland.org:8443/values/k",
        ];
        for storage in [
            "https://storage.decentraland.org",
            "https://storage.decentraland.zone",
        ] {
            for raw in urls {
                assert_eq!(route_with(Some(storage), true, &url(raw)), Route::Unchanged);
            }
        }
        for storage in [Some(STORAGE), Some("http://storage.example"), None] {
            for raw in urls {
                assert_eq!(route_with(storage, false, &url(raw)), Route::Unchanged);
            }
        }
    }

    #[test]
    fn delegation_matches_only_the_storage_origin_while_rerouting() {
        assert!(is_storage_request_with(
            STORAGE,
            true,
            &url("https://storage.example/values/k"),
            false
        ));
        assert!(is_storage_request_with(
            STORAGE,
            true,
            &url("https://STORAGE.example:443/values/k"),
            false
        ));
        for raw in [
            "https://storage.decentraland.org/values/k",
            "https://storage.decentraland.zone/values/k",
            "https://storage.example.evil.example/values/k",
            "https://storage.example:8443/values/k",
            "http://storage.example/values/k",
        ] {
            assert!(
                !is_storage_request_with(STORAGE, true, &url(raw), false),
                "{raw}"
            );
        }
        // a rewritten request carries it
        let Route::Rewritten(target) = route_with(
            Some(STORAGE),
            true,
            &url("https://storage.decentraland.org/values/k"),
        ) else {
            panic!("not rewritten");
        };
        assert!(is_storage_request_with(STORAGE, true, &target, true));
    }

    #[test]
    fn unusable_storage_service_is_never_signed_for_on_a_server() {
        for (storage, raw) in [
            ("http://storage.example", "https://storage.example/values/k"),
            ("http://storage.example", "http://storage.example/values/k"),
            (
                "http://storage.example",
                "https://storage.decentraland.org/values/k",
            ),
            (
                "https://storage.other.example/world-storage",
                "https://storage.other.example/world-storage/values/k",
            ),
            (
                "https://storage.other.example/world-storage",
                "https://storage.other.example/values/k",
            ),
        ] {
            assert!(
                !is_storage_request_with(storage, true, &url(raw), false),
                "{storage} {raw}"
            );
        }
    }

    #[test]
    fn delegation_matching_is_unchanged_without_an_active_reroute() {
        let hardcoded = "https://storage.decentraland.org/values/k";
        // production defaults, server or client
        for server in [true, false] {
            for storage in [
                "https://storage.decentraland.org",
                "https://storage.decentraland.zone",
            ] {
                assert!(is_storage_request_with(
                    storage,
                    server,
                    &url(hardcoded),
                    false
                ));
                assert!(is_storage_request_with(
                    storage,
                    server,
                    &url("https://storage.decentraland.zone/values/k"),
                    false
                ));
                assert!(!is_storage_request_with(
                    storage,
                    server,
                    &url("http://storage.decentraland.org/values/k"),
                    false
                ));
                assert!(!is_storage_request_with(
                    storage,
                    server,
                    &url("https://storage.decentraland.org.evil.example/values/k"),
                    false
                ));
            }
        }
        // a client keeps the hardcoded hosts beside its storage origin, path ignored
        for storage in [STORAGE, "https://storage.example/world-storage"] {
            assert!(is_storage_request_with(
                storage,
                false,
                &url(hardcoded),
                false
            ));
            assert!(is_storage_request_with(
                storage,
                false,
                &url("https://storage.example/values/k"),
                false
            ));
        }
        // the port is part of the origin, and https is not negotiable
        let storage = "https://storage.example:8443";
        assert!(is_storage_request_with(
            storage,
            false,
            &url("https://storage.example:8443/values/k"),
            false
        ));
        for raw in [
            "https://storage.example/values/k",
            "http://storage.example:8443/values/k",
        ] {
            assert!(
                !is_storage_request_with(storage, false, &url(raw), false),
                "{raw}"
            );
        }
    }

    #[test]
    fn a_server_refuses_to_start_only_when_its_rerouted_storage_service_is_not_an_origin() {
        // a hardcoded host is taken as it is, whatever it carries
        for storage in [
            "https://storage.decentraland.org",
            "https://user:pass@storage.decentraland.org",
            "https://storage.decentraland.zone/world-storage",
            "https://storage.decentraland.org?x=1",
            "http://storage.decentraland.org",
        ] {
            assert_eq!(refuses_to_start(storage), None, "{storage}");
            assert_eq!(parse(storage), Ok(None), "{storage}");
        }
        // an https origin or an in-cluster http service starts
        for storage in [STORAGE, "https://storage.example:8443", INTERNAL] {
            assert_eq!(refuses_to_start(storage), None, "{storage}");
        }
        for storage in [
            "http://storage.example",
            "http://gateway-storage.catalyst.svc",
            "http://gateway-storage.catalyst.svc.cluster.local:8081/world-storage",
            "https://storage.other.example/world-storage",
            "https://user@storage.example",
            "https://storage.example?x=1",
            "https://storage.example#x",
            "storage.example",
        ] {
            assert!(refuses_to_start(storage).is_some(), "{storage}");
        }
    }

    #[test]
    fn only_an_origin_is_a_storage_service() {
        for storage in [
            "https://storage.example",
            "https://storage.example/",
            "https://storage.example:8443",
            "http://storage.example",
        ] {
            assert_eq!(non_origin(storage), None, "{storage}");
        }
        for storage in [
            "https://storage.other.example/world-storage",
            "https://storage.example/x/",
            "https://user@storage.example",
            "https://user:pass@storage.example",
            "https://storage.example?x=1",
            "https://storage.example#x",
            "storage.example",
        ] {
            assert!(non_origin(storage).is_some(), "{storage}");
        }
    }

    #[test]
    fn http_storage_service_must_be_an_in_cluster_service() {
        for (storage, origin) in [
            (INTERNAL, INTERNAL),
            (
                "http://gateway-storage.catalyst.svc.cluster.local:8081/",
                INTERNAL,
            ),
            (
                "http://gateway-storage.catalyst.svc.cluster.local",
                "http://gateway-storage.catalyst.svc.cluster.local",
            ),
            (
                "http://a.b.svc.cluster.local:65535",
                "http://a.b.svc.cluster.local:65535",
            ),
            (
                "http://s3.ns-1.svc.cluster.local:1",
                "http://s3.ns-1.svc.cluster.local:1",
            ),
            // `Url` drops the default port
            (
                "http://gateway-storage.catalyst.svc.cluster.local:80",
                "http://gateway-storage.catalyst.svc.cluster.local",
            ),
        ] {
            assert!(is_in_cluster_service(storage), "{storage}");
            assert_eq!(parse(storage), Ok(Some(url(origin))), "{storage}");
            assert_eq!(refuses_to_start(storage), None, "{storage}");
        }
        let long = format!("http://{}.catalyst.svc.cluster.local", "a".repeat(64));
        for storage in [
            // short forms
            "http://gateway-storage.catalyst",
            "http://gateway-storage.catalyst.svc",
            "http://gateway-storage.catalyst.svc.cluster",
            "http://catalyst.svc.cluster.local",
            "http://x.gateway-storage.catalyst.svc.cluster.local",
            // trailing dot, case, labels
            "http://gateway-storage.catalyst.svc.cluster.local.",
            "http://gateway-storage.catalyst.svc.cluster.local.:8081",
            "http://Gateway-Storage.catalyst.svc.cluster.local:8081",
            "http://gateway-storage.catalyst.SVC.cluster.local",
            "HTTP://gateway-storage.catalyst.svc.cluster.local",
            "http://-gw.catalyst.svc.cluster.local",
            "http://gw-.catalyst.svc.cluster.local",
            "http://gw_storage.catalyst.svc.cluster.local",
            "http://.catalyst.svc.cluster.local",
            &long,
            // IP literals
            "http://10.0.0.1:8081",
            "http://[fd00::1]:8081",
            // ports
            "http://gateway-storage.catalyst.svc.cluster.local:0",
            "http://gateway-storage.catalyst.svc.cluster.local:08081",
            "http://gateway-storage.catalyst.svc.cluster.local:00",
            "http://gateway-storage.catalyst.svc.cluster.local:65536",
            "http://gateway-storage.catalyst.svc.cluster.local:",
            "http://gateway-storage.catalyst.svc.cluster.local:+8081",
            // path, credentials, query, fragment
            "http://gateway-storage.catalyst.svc.cluster.local:8081/world-storage",
            "http://gateway-storage.catalyst.svc.cluster.local:8081//",
            "http://user:pw@gateway-storage.catalyst.svc.cluster.local:8081",
            "http://user@gateway-storage.catalyst.svc.cluster.local:8081",
            "http://gateway-storage.catalyst.svc.cluster.local:8081?x=1",
            "http://gateway-storage.catalyst.svc.cluster.local:8081/?x=1",
            "http://gateway-storage.catalyst.svc.cluster.local:8081#x",
            // http to any other host
            "http://storage.example.com",
            "http://storage.example.com:8081",
            "http://localhost:8081",
        ] {
            assert!(!is_in_cluster_service(storage), "{storage}");
            assert!(parse(storage).is_err(), "{storage}");
            assert!(refuses_to_start(storage).is_some(), "{storage}");
        }
        // the in-cluster form is http only; https is any origin, as before
        assert!(!is_in_cluster_service(
            "https://gateway-storage.catalyst.svc.cluster.local"
        ));
        assert!(parse("https://gateway-storage.catalyst.svc.cluster.local").is_ok());
    }

    #[test]
    fn server_reroutes_to_an_in_cluster_service_over_http() {
        for (raw, target) in [
            (
                "https://storage.decentraland.org/values/k?x=1",
                "http://gateway-storage.catalyst.svc.cluster.local:8081/values/k?x=1",
            ),
            (
                "https://storage.decentraland.zone/players/0xabc/values/a%2Fb#f",
                "http://gateway-storage.catalyst.svc.cluster.local:8081/players/0xabc/values/a%2Fb",
            ),
        ] {
            assert_eq!(
                route_with(Some(INTERNAL), true, &url(raw)),
                Route::Rewritten(url(target)),
                "{raw}"
            );
        }
        // without a port, the default http port
        assert_eq!(
            route_with(
                Some("http://gateway-storage.catalyst.svc.cluster.local"),
                true,
                &url("https://storage.decentraland.org/env/k")
            ),
            Route::Rewritten(url(
                "http://gateway-storage.catalyst.svc.cluster.local/env/k"
            ))
        );
        for raw in [
            "http://storage.decentraland.org/values/k",
            "https://storage.decentraland.org:8443/values/k",
            "https://user@storage.decentraland.org/values/k",
        ] {
            assert!(refused(Some(INTERNAL), raw), "{raw}");
        }
        // the internal service itself is not a hardcoded host
        assert_eq!(
            route_with(
                Some(INTERNAL),
                true,
                &url("http://gateway-storage.catalyst.svc.cluster.local:8081/values/k")
            ),
            Route::Unchanged
        );
    }

    #[test]
    fn http_is_delegated_only_to_the_in_cluster_service_while_rerouting() {
        let internal = "http://gateway-storage.catalyst.svc.cluster.local:8081/values/k";
        // only a request the route rewrote, never one addressed to the service itself
        assert!(is_storage_request_with(
            INTERNAL,
            true,
            &url(internal),
            true
        ));
        assert!(!is_storage_request_with(
            INTERNAL,
            true,
            &url(internal),
            false
        ));
        // over https the storage origin keeps it either way
        assert!(is_storage_request_with(
            STORAGE,
            true,
            &url("https://storage.example/values/k"),
            false
        ));
        for raw in [
            "https://gateway-storage.catalyst.svc.cluster.local:8081/values/k",
            "http://gateway-storage.catalyst.svc.cluster.local/values/k",
            "http://gateway-storage.catalyst.svc.cluster.local:8082/values/k",
            "http://other.catalyst.svc.cluster.local:8081/values/k",
            "http://storage.decentraland.org/values/k",
            "https://storage.decentraland.org/values/k",
        ] {
            for rewritten in [false, true] {
                assert!(
                    !is_storage_request_with(INTERNAL, true, &url(raw), rewritten),
                    "{raw}"
                );
            }
        }
        // a client never delegates over http, whatever its storage service
        assert!(!is_storage_request_with(
            INTERNAL,
            false,
            &url(internal),
            true
        ));
        assert!(is_storage_request_with(
            INTERNAL,
            false,
            &url("https://storage.decentraland.org/values/k"),
            false
        ));
        // a hardcoded storage service keeps https only
        for storage in [
            "https://storage.decentraland.org",
            "http://storage.decentraland.org",
        ] {
            assert!(!is_storage_request_with(
                storage,
                true,
                &url("http://storage.decentraland.org/values/k"),
                false
            ));
        }
        // the rewritten request carries it
        let Route::Rewritten(target) = route_with(
            Some(INTERNAL),
            true,
            &url("https://storage.decentraland.org/values/k"),
        ) else {
            panic!("not rewritten");
        };
        assert!(is_storage_request_with(INTERNAL, true, &target, true));
    }

    #[test]
    fn scene_request_records_an_in_cluster_rewrite() {
        let routed = route_scene_request(
            Some(INTERNAL),
            true,
            &url("https://storage.decentraland.org/values/k"),
        )
        .unwrap();
        assert_eq!(
            routed.in_cluster.as_deref(),
            Some("gateway-storage.catalyst.svc.cluster.local")
        );
        assert!(routed.storage);
        // asked for directly, the internal service is not a rewrite
        let direct = route_scene_request(
            Some(INTERNAL),
            true,
            &url("http://gateway-storage.catalyst.svc.cluster.local:8081/values/k"),
        )
        .unwrap();
        assert_eq!(direct.rewritten, None);
        assert_eq!(direct.in_cluster, None);
        assert!(!direct.storage);
        // an https rewrite is not in-cluster
        let https = route_scene_request(
            Some(STORAGE),
            true,
            &url("https://storage.decentraland.org/values/k"),
        )
        .unwrap();
        assert!(https.rewritten.is_some());
        assert_eq!(https.in_cluster, None);
    }
}
