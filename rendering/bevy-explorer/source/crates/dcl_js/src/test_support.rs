//! Test support other crates' tests share (feature `test-utils`): the engine's answer to a
//! signing request, and a resolver that dials the in-cluster client's checked answer at loopback.

use dcl_types::interface::crdt_context::CrdtContext;

use crate::in_cluster::InClusterResolver;

/// What the engine answers a scene asking it to sign `uri`, through the check
/// `restricted_actions` signs with: the URI it signs and the headers, with the storage scope
/// when the storage delegation signs it; or why it refuses.
pub fn engine_signs(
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
        headers.push(scope());
    }
    Ok((url.to_string(), headers))
}

/// The storage scope header [`engine_signs`] adds for a delegated signature.
pub fn scope() -> (String, String) {
    ("x-authoritative-scope".to_owned(), "scope".to_owned())
}

/// The real in-cluster resolver, its checked answer then dialled at loopback, where a test
/// listener is.
pub struct DialLoopback(pub InClusterResolver);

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
