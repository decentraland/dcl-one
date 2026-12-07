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
    fetch_transport::{read_body, scene_client_base, scene_request},
    http::{HttpClient, HttpRequest, HttpResponse},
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
    /// Dials this address in place of the checked answer.
    #[cfg(test)]
    dial: Option<IpAddr>,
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
            #[cfg(test)]
            dial: None,
        }
    }

    /// The scene's in-cluster storage service, if its storage service is one, on a server.
    fn of_scene(state: &impl State) -> Option<Self> {
        let context = state.try_borrow::<CrdtContext>()?;
        let storage = context
            .storage_service
            .as_deref()
            .filter(|_| context.is_server)?;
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

struct InClusterResolver(InClusterTarget);

impl reqwest::dns::Resolve for InClusterResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let target = self.0.clone();
        let host = name.as_str().to_owned();
        Box::pin(async move {
            #[allow(unused_mut)]
            let mut addrs = resolve(&target, &host).await.map_err(
                |e| -> Box<dyn std::error::Error + Send + Sync> { e.to_string().into() },
            )?;
            #[cfg(test)]
            if let Some(ip) = target.dial {
                addrs.iter_mut().for_each(|addr| addr.set_ip(ip));
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The client for requests to the target: the scene client's settings, no redirects, and its
/// own resolver and connection pool.
pub fn client(target: InClusterTarget) -> reqwest::Client {
    scene_client_base()
        .redirect(reqwest::redirect::Policy::none())
        .dns_resolver(Arc::new(InClusterResolver(target)))
        .build()
        .unwrap()
}

/// What sends a scene's requests the route rewrote to its in-cluster storage service, for a
/// scene in a guest (`request_policy::StorageNetwork`); `None` unless the scene's server has
/// one.
pub fn network(state: &impl State) -> Option<HttpClient> {
    network_to(InClusterTarget::of_scene(state)?, state)
}

fn network_to(target: InClusterTarget, state: &impl State) -> Option<HttpClient> {
    let is_server = state.borrow::<CrdtContext>().is_server;
    // built at the first request
    let client = OnceCell::new();
    Some(HttpClient::new(move |request: HttpRequest| {
        let client = client.get_or_init(|| self::client(target.clone())).clone();
        let target = target.clone();
        async move {
            send(&client, &target, request, is_server)
                .await
                .map_err(|error| error.to_string())
        }
    }))
}

async fn send(
    client: &reqwest::Client,
    target: &InClusterTarget,
    request: HttpRequest,
    is_server: bool,
) -> Result<HttpResponse, Error> {
    let (builder, range_request) = scene_request(
        client,
        &request.method,
        &request.url,
        request.headers,
        request.body.is_some(),
        None,
    )?;
    assert_in_cluster_url(&request.url, target).await?;
    let builder = match request.body {
        Some(body) => builder.body(body),
        None => builder,
    };
    let res = builder
        .send()
        .await
        .map_err(|err| anyhow!(err.without_url().to_string()))?;
    let status = res.status();
    // header values are bytes; a JavaScript scene gets them a byte to a character
    let headers = res
        .headers()
        .iter()
        .map(|(name, value)| {
            let value = value.as_bytes().iter().map(|&byte| byte as char).collect();
            (name.as_str().to_owned(), value)
        })
        .collect();
    let body = read_body(res, is_server, range_request, "storage service").await?;
    Ok(HttpResponse {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_owned(),
        headers,
        url: request.url,
        body: body.to_vec(),
    })
}

#[cfg(test)]
mod tests;
