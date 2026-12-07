//! The transport of a scene request the storage route rewrote to an in-cluster http storage
//! service (`common::storage_route::parse`). It has its own client: no redirects, its own
//! connections, and a resolver that answers only for that service's host and only with private
//! addresses, so the plain HTTP request stays inside the cluster network. Every other scene
//! request keeps the public-only client. Its errors name no URL: the scene's side names the one
//! the scene requested.

use std::{
    cell::OnceCell,
    future::Future,
    net::{IpAddr, SocketAddr},
    pin::Pin,
    sync::Arc,
};

use anyhow::{anyhow, bail, Error};
use dcl_types::interface::crdt_context::CrdtContext;

use crate::{
    fetch_transport::{scene_client_base, send_buffered},
    http::{HttpClient, HttpRequest},
    State,
};

/// Resolves a host name to its addresses.
pub type Lookup = Arc<
    dyn Fn(String) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<SocketAddr>>> + Send>>
        + Send
        + Sync,
>;

/// The lookup the in-cluster transport resolves with: the system resolver unless one is put in
/// the scene's state.
#[derive(Clone)]
pub struct StorageLookup(pub Lookup);

impl Default for StorageLookup {
    fn default() -> Self {
        Self(Arc::new(|host| {
            Box::pin(async move {
                // port 0: reqwest fills in the real port after resolution
                Ok(tokio::net::lookup_host((host.as_str(), 0)).await?.collect())
            })
        }))
    }
}

/// Where a rewritten request goes: the storage service's host and how it is resolved.
#[derive(Clone)]
pub struct InClusterTarget {
    pub host: String,
    lookup: Lookup,
}

impl InClusterTarget {
    /// The target `host`, resolved with the scene's [`StorageLookup`].
    pub fn new(state: &impl State, host: String) -> Self {
        Self {
            host,
            lookup: state
                .try_borrow::<StorageLookup>()
                .cloned()
                .unwrap_or_default()
                .0,
        }
    }

    /// The scene's in-cluster storage service, if the engine's route has one.
    fn of_scene(state: &impl State) -> Option<Self> {
        let context = state.try_borrow::<CrdtContext>()?;
        let storage = context.storage_route.as_ref()?.service.as_deref()?;
        let service = common::storage_route::parse(storage).ok()??;
        let host = service
            .host_str()
            .filter(|_| service.scheme() == "http")?
            .to_owned();
        Some(Self::new(state, host))
    }
}

fn is_v4_mapped(ip: &IpAddr) -> bool {
    matches!(ip, IpAddr::V6(v6) if v6.to_ipv4_mapped().is_some())
}

/// A private address inside the cluster network: the local network of
/// `common::util::is_private_lan` (RFC 1918, IPv6 unique-local except the cloud metadata
/// address) without loopback or IPv4-mapped addresses.
pub(crate) fn is_cluster_private(ip: &IpAddr) -> bool {
    common::util::is_private_lan(ip) && !ip.is_loopback() && !is_v4_mapped(ip)
}

/// The addresses of `host`, which must be the target's host, refusing the whole answer unless it
/// is non-empty and every address is private. Errors never name the host.
async fn resolve(target: &InClusterTarget, host: &str) -> Result<Vec<SocketAddr>, Error> {
    if host != target.host {
        bail!("only the storage service is resolved");
    }
    let addrs = (target.lookup)(host.to_owned())
        .await
        .map_err(|_| anyhow!("the storage service did not resolve"))?;
    if addrs.is_empty() || !addrs.iter().all(|addr| is_cluster_private(&addr.ip())) {
        bail!("the storage service did not resolve to a private address");
    }
    Ok(addrs)
}

/// The pre-flight check of the in-cluster transport, in place of `assert_public_url`: the URL is
/// http at the target's host and the host resolves only to private addresses.
pub async fn assert_in_cluster_url(url: &str, target: &InClusterTarget) -> Result<(), Error> {
    let url = url::Url::parse(url).map_err(|_| anyhow!("not a request to the storage service"))?;
    let Some(host) = url.host_str().filter(|_| url.scheme() == "http") else {
        bail!("not a request to the storage service");
    };
    resolve(target, host).await?;
    Ok(())
}

/// The connect-time resolver of the in-cluster client: the target's host only, and only to
/// private addresses ([`assert_in_cluster_url`]'s rule), so the address checked is the address
/// dialled.
pub struct InClusterResolver(InClusterTarget);

impl InClusterResolver {
    pub fn new(target: InClusterTarget) -> Self {
        Self(target)
    }
}

impl reqwest::dns::Resolve for InClusterResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let target = self.0.clone();
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addrs = resolve(&target, &host).await.map_err(
                |e| -> Box<dyn std::error::Error + Send + Sync> { e.to_string().into() },
            )?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The client for requests to the in-cluster storage service: the scene client's settings, no
/// redirects, and its own connection pool, resolved by `resolver` (an [`InClusterResolver`]).
pub fn client<R: reqwest::dns::Resolve + 'static>(resolver: Arc<R>) -> reqwest::Client {
    scene_client_base()
        .redirect(reqwest::redirect::Policy::none())
        .dns_resolver(resolver)
        .build()
        .unwrap()
}

/// What sends a scene's requests the route rewrote to its in-cluster storage service, for a
/// scene in a guest (`request_policy::StorageNetwork`); `None` unless the engine's route has
/// one.
pub fn network(state: &impl State) -> Option<HttpClient> {
    let target = InClusterTarget::of_scene(state)?;
    let resolver = Arc::new(InClusterResolver::new(target.clone()));
    Some(network_with(target, resolver, state))
}

/// [`network`] to `target`, its connections resolved by `resolver`.
pub fn network_with<R: reqwest::dns::Resolve + 'static>(
    target: InClusterTarget,
    resolver: Arc<R>,
    state: &impl State,
) -> HttpClient {
    let is_server = state.borrow::<CrdtContext>().is_server;
    // built at the first request
    let client = OnceCell::new();
    HttpClient::new(move |request: HttpRequest| {
        let client = client
            .get_or_init(|| self::client(resolver.clone()))
            .clone();
        let target = target.clone();
        let check = move |url: String| async move { assert_in_cluster_url(&url, &target).await };
        async move {
            send_buffered(&client, request, is_server, check, false)
                .await
                .map_err(|error| error.to_string())
        }
    })
}

#[cfg(test)]
mod tests;
