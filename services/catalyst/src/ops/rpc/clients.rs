//! What each client holds of a limit, so that one leaves room for the others.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::Arc;

use axum::http::HeaderMap;
use parking_lot::Mutex;

use crate::shared::client_ip::{IPV6_SOURCE_PREFIX_BITS, client_ip, is_internal};

/// The first address of a network and its length in bits.
type Network = (IpAddr, u32);

/// One customer can hold a whole IPv6 network of this length.
const IPV6_SITE_PREFIX_BITS: u32 = 48;

/// The shares the clients of one IPv6 site hold together.
const SITE_SHARES: u32 = 2;

/// Who a request counts for: an IPv4 address, or an IPv6 /64 and its site.
/// The default is nobody, which has no limit of its own.
#[derive(Clone, Copy, Default)]
pub(super) struct Client {
    network: Option<Network>,
    site: Option<Network>,
}

impl Client {
    /// The server made the header the peer's address or a trusted proxy's
    /// word; an internal address names no client.
    pub(super) fn of(headers: &HeaderMap) -> Self {
        match client_ip(headers).parse::<IpAddr>() {
            Ok(ip) if !is_internal(ip) => Self::at(ip),
            _ => Self::default(),
        }
    }

    fn at(ip: IpAddr) -> Self {
        match ip.to_canonical() {
            ip @ IpAddr::V4(_) => Self {
                network: Some((ip, 32)),
                site: None,
            },
            IpAddr::V6(ip) => {
                let network = |bits| {
                    let first = u128::from(ip) & (u128::MAX << (128 - bits));
                    Some((Ipv6Addr::from(first).into(), bits))
                };
                Self {
                    network: network(IPV6_SOURCE_PREFIX_BITS),
                    site: network(IPV6_SITE_PREFIX_BITS),
                }
            }
        }
    }
}

/// How much of one limit each client holds.
pub(super) struct Shares {
    each: u32,
    held: Mutex<HashMap<Network, u32>>,
}

/// What one request or socket holds of its client's share, until dropped.
pub(super) struct Share {
    of: Arc<Shares>,
    client: Client,
    amount: u32,
}

impl Shares {
    pub(super) fn new(each: u32) -> Arc<Self> {
        Arc::new(Self {
            each,
            held: Mutex::default(),
        })
    }

    /// `None` while the client, or its site, holds too much to add `amount`.
    pub(super) fn take(self: &Arc<Self>, client: Client, amount: u32) -> Option<Share> {
        let mut held = self.held.lock();
        let fits = |network: Option<Network>, most: u32| {
            network.is_none_or(|network| {
                held.get(&network).copied().unwrap_or_default() + amount <= most
            })
        };
        if !fits(client.network, self.each) || !fits(client.site, self.each * SITE_SHARES) {
            return None;
        }
        for network in [client.network, client.site].into_iter().flatten() {
            *held.entry(network).or_default() += amount;
        }
        Some(Share {
            of: self.clone(),
            client,
            amount,
        })
    }
}

impl Drop for Share {
    fn drop(&mut self) {
        let mut held = self.of.held.lock();
        for network in [self.client.network, self.client.site]
            .into_iter()
            .flatten()
        {
            if let Some(holds) = held.get_mut(&network) {
                *holds -= self.amount;
                if *holds == 0 {
                    held.remove(&network);
                }
            }
        }
    }
}

#[cfg(test)]
impl Shares {
    /// Whether no client holds anything.
    pub(super) fn is_empty(&self) -> bool {
        self.held.lock().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(ip: &str) -> Client {
        Client::at(ip.parse().unwrap())
    }

    #[test]
    fn a_client_holds_at_most_its_share_and_gives_it_back() {
        let shares = Shares::new(10);
        let first = shares.take(at("203.0.113.7"), 6).unwrap();
        assert!(shares.take(at("203.0.113.7"), 5).is_none());
        assert!(shares.take(at("::ffff:203.0.113.7"), 5).is_none());
        let rest = shares.take(at("203.0.113.7"), 4).unwrap();
        let other = shares.take(at("203.0.113.8"), 10).unwrap();
        drop(first);
        assert!(shares.take(at("203.0.113.7"), 6).is_some());
        drop((rest, other));
        assert!(shares.is_empty());
    }

    #[test]
    fn an_ipv6_client_counts_by_its_64_and_a_48_holds_two_shares() {
        let shares = Shares::new(10);
        let first = shares.take(at("2001:db8:1:2::1"), 10).unwrap();
        assert!(shares.take(at("2001:db8:1:2:ffff::1"), 1).is_none());
        let _second = shares.take(at("2001:db8:1:3::1"), 10).unwrap();
        assert!(shares.take(at("2001:db8:1:4::1"), 1).is_none());
        assert!(shares.take(at("2001:db8:2:4::1"), 10).is_some());
        drop(first);
        assert!(shares.take(at("2001:db8:1:4::1"), 10).is_some());
    }

    #[test]
    fn an_internal_address_or_none_is_nobody() {
        let shares = Shares::new(1);
        for address in [None, Some("10.0.0.7"), Some("fd00::7"), Some("not one")] {
            let mut headers = HeaderMap::new();
            if let Some(address) = address {
                headers.insert("x-real-ip", address.parse().unwrap());
            }
            let nobody = Client::of(&headers);
            let held = [shares.take(nobody, 1), shares.take(nobody, 1)];
            assert!(held.iter().all(Option::is_some), "{address:?}");
            assert!(shares.is_empty(), "{address:?}");
        }
    }
}
