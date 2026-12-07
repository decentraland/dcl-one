//! The transport of a scene request the storage route rewrote to an in-cluster http storage
//! service (`common::storage_route::is_in_cluster_service`). It has its own client: no redirects,
//! and a resolver that answers only for that service's host and only with private addresses, so
//! the plain HTTP request stays inside the cluster network. Every other scene request keeps the
//! public-only client.

use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
};

use deno_core::{
    anyhow::{anyhow, bail, Error},
    futures::future::BoxFuture,
};

/// Resolves a host name to its addresses.
pub(super) type Lookup =
    Arc<dyn Fn(String) -> BoxFuture<'static, std::io::Result<Vec<SocketAddr>>> + Send + Sync>;

/// The lookup the in-cluster transport resolves with: the system resolver unless one is put in
/// the scene's `OpState`.
#[derive(Clone)]
pub(super) struct StorageLookup(pub Lookup);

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
pub(super) struct InClusterTarget {
    pub host: String,
    pub lookup: Lookup,
}

/// A private address inside the cluster network: RFC 1918, or IPv6 unique-local except the
/// cloud metadata address. Loopback, link-local, shared address space, unspecified, IPv4-mapped
/// and public addresses are refused.
pub(super) fn is_cluster_private(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private(),
        IpAddr::V6(v6) => {
            let metadata = [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254];
            (v6.segments()[0] & 0xfe00) == 0xfc00 && v6.segments() != metadata
        }
    }
}

/// The addresses of `host`, which must be the target's host, refusing the whole answer unless it
/// is non-empty and every address is private. Errors never name the host.
pub(super) async fn resolve(
    target: &InClusterTarget,
    host: &str,
) -> Result<Vec<SocketAddr>, Error> {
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
pub(super) async fn assert_in_cluster_url(
    url: &str,
    target: &InClusterTarget,
) -> Result<(), Error> {
    let url = deno_core::url::Url::parse(url)?;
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
            let addrs = resolve(&target, &host).await.map_err(
                |e| -> Box<dyn std::error::Error + Send + Sync> { e.to_string().into() },
            )?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The client for requests to the target: the scene client's settings, no redirects, and its
/// own resolver and connection pool.
pub(super) fn client(target: InClusterTarget) -> reqwest::Client {
    super::scene_client_base()
        .redirect(reqwest::redirect::Policy::none())
        .dns_resolver(Arc::new(InClusterResolver(target)))
        .build()
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::dns::Resolve;
    use std::str::FromStr;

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
}
