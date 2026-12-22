//! Concurrent connections per observed source IP, owned by the server event loop.
use std::{
    collections::{HashMap, HashSet},
    net::IpAddr,
};

use super::hardening::IpWhitelist;
use super::metrics::capacity::BypassClass;
use super::metrics::tally::Tally;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IpLimiterOptions {
    pub enabled: bool,
    pub max_concurrency: usize,
    pub scene_listener_max_concurrency: usize,
    pub whitelist: IpWhitelist,
}

impl Default for IpLimiterOptions {
    fn default() -> Self {
        Self {
            enabled: false,
            max_concurrency: 10,
            scene_listener_max_concurrency: 2,
            whitelist: IpWhitelist::new(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Player,
    Listener,
}

#[derive(Default)]
pub struct IpLimiter {
    counts: HashMap<IpAddr, [usize; 2]>,
    reservations: HashMap<u32, (IpAddr, Class)>,
    /// Whitelisted connections admitted past a cap since the last [`IpLimiter::take_bypasses`].
    bypasses: Tally<2>,
    /// Peers whose player slot went past the cap and that the server has not admitted yet. They
    /// count as a bypass once [`IpLimiter::admitted`] confirms them; a refusal drops them.
    pending_bypasses: HashSet<u32>,
    /// Peers whose listener reclassification went past the listener cap and that the server has
    /// not applied as an admitted listener yet. [`IpLimiter::listener_admitted`] counts them.
    pending_listener_bypasses: HashSet<u32>,
}

impl IpLimiter {
    pub fn contains_peer(&self, peer: u32) -> bool {
        self.reservations.contains_key(&peer)
    }

    /// Source addresses holding at least one slot.
    pub fn tracked_ips(&self) -> usize {
        self.counts.len()
    }

    /// The bypasses counted since the last call, by [`BypassClass::index`].
    pub fn take_bypasses(&mut self) -> [u64; 2] {
        self.bypasses.take()
    }
    /// Acquire and bind together: the loop already has a transport ID and owns every rollback.
    /// Unidentified connections remain uncounted while enforcement is off, as in upstream.
    pub fn acquire(&mut self, peer: u32, ip: &str, options: &IpLimiterOptions) -> bool {
        if self.reservations.contains_key(&peer) {
            return false;
        }
        let enforcing = options.enabled && options.max_concurrency > 0;
        let Ok(ip) = ip.parse::<IpAddr>() else {
            return !enforcing;
        };
        let ip = ip.to_canonical();
        let count = self.counts.get(&ip).map_or(0, |counts| counts[0]);
        if enforcing && count >= options.max_concurrency {
            if !options.whitelist.contains(&ip.to_string()) {
                return false;
            }
            self.pending_bypasses.insert(peer);
        }
        self.counts.entry(ip).or_default()[0] += 1;
        self.reservations.insert(peer, (ip, Class::Player));
        true
    }

    /// Confirms that the server admitted `peer` after [`IpLimiter::acquire`] reserved its slot: a
    /// reservation that went past the cap counts as a bypass only now, not when a later check
    /// refuses the connection.
    pub fn admitted(&mut self, peer: u32) {
        if self.pending_bypasses.remove(&peer) {
            self.bypasses.add(BypassClass::Player.index(), 1);
        }
    }

    /// Confirms that the server applied the listener admission of `peer` after
    /// [`IpLimiter::reclassify_listener`]: a reclassification that went past the listener cap
    /// counts as a bypass only now, not when a held handshake is refused afterwards.
    pub fn listener_admitted(&mut self, peer: u32) {
        if self.pending_listener_bypasses.remove(&peer) {
            self.bypasses.add(BypassClass::SceneListener.index(), 1);
        }
    }

    /// Validate the target before changing either counter. Refusal preserves the player slot.
    pub fn reclassify_listener(&mut self, peer: u32, options: &IpLimiterOptions) -> bool {
        let Some(&(ip, class)) = self.reservations.get(&peer) else {
            return true;
        };
        if class == Class::Listener {
            return true;
        }
        let counts = self.counts.get_mut(&ip).expect("reservation has counts");
        let cap = options.scene_listener_max_concurrency;
        if options.enabled && cap > 0 && counts[1] >= cap {
            if !options.whitelist.contains(&ip.to_string()) {
                return false;
            }
            self.pending_listener_bypasses.insert(peer);
        }
        counts[0] -= 1;
        counts[1] += 1;
        self.reservations.insert(peer, (ip, Class::Listener));
        true
    }

    pub fn release(&mut self, peer: u32) {
        self.pending_bypasses.remove(&peer);
        self.pending_listener_bypasses.remove(&peer);
        let Some((ip, class)) = self.reservations.remove(&peer) else {
            return;
        };
        let counts = self.counts.get_mut(&ip).expect("reservation has counts");
        counts[usize::from(class == Class::Listener)] -= 1;
        if *counts == [0, 0] {
            self.counts.remove(&ip);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn enabled() -> IpLimiterOptions {
        IpLimiterOptions {
            enabled: true,
            max_concurrency: 2,
            scene_listener_max_concurrency: 1,
            ..Default::default()
        }
    }

    #[test]
    fn whitelisted_ips_at_the_cap_count_a_bypass() {
        let mut limiter = IpLimiter::default();
        let mut options = enabled();
        options.whitelist = IpWhitelist::parse("192.0.2.1").unwrap();
        // Under the caps nothing is bypassed.
        assert!(limiter.acquire(1, "192.0.2.1", &options));
        assert!(limiter.acquire(2, "192.0.2.1", &options));
        assert!(limiter.reclassify_listener(1, &options));
        assert_eq!(limiter.take_bypasses(), [0, 0]);

        // Peer 1 is a listener, so one player slot is free; the next player fills the cap and the
        // one after goes past it. The second listener goes past the listener cap.
        assert!(limiter.acquire(3, "192.0.2.1", &options));
        assert_eq!(limiter.take_bypasses(), [0, 0]);
        assert!(limiter.acquire(4, "192.0.2.1", &options));
        // The bypass counts once the server admits the peer, not when the slot is reserved.
        assert_eq!(limiter.take_bypasses(), [0, 0]);
        limiter.admitted(4);
        assert!(limiter.reclassify_listener(2, &options));
        // The listener bypass counts once the server applies the listener admission.
        assert_eq!(limiter.take_bypasses(), [1, 0]);
        limiter.listener_admitted(2);
        assert_eq!(limiter.take_bypasses(), [0, 1]);
        assert_eq!(limiter.take_bypasses(), [0, 0]);

        // An address that is not whitelisted is refused and counts nothing.
        assert!(limiter.acquire(5, "192.0.2.9", &options));
        assert!(limiter.acquire(6, "192.0.2.9", &options));
        assert!(!limiter.acquire(7, "192.0.2.9", &options));
        assert_eq!(limiter.take_bypasses(), [0, 0]);

        // With enforcement off no cap applies, so nothing is a bypass.
        options.enabled = false;
        assert!(limiter.acquire(8, "192.0.2.1", &options));
        assert_eq!(limiter.take_bypasses(), [0, 0]);
    }

    #[test]
    fn a_listener_bypass_that_is_refused_counts_nothing() {
        let mut limiter = IpLimiter::default();
        let mut options = enabled();
        options.whitelist = IpWhitelist::parse("192.0.2.1").unwrap();
        assert!(limiter.acquire(1, "192.0.2.1", &options));
        assert!(limiter.acquire(2, "192.0.2.1", &options));
        assert!(limiter.reclassify_listener(1, &options));
        assert!(limiter.reclassify_listener(2, &options));
        limiter.release(2);
        limiter.listener_admitted(2);
        assert_eq!(limiter.take_bypasses(), [0, 0]);
    }

    #[test]
    fn a_bypass_reservation_that_is_refused_counts_nothing() {
        let mut limiter = IpLimiter::default();
        let mut options = enabled();
        options.whitelist = IpWhitelist::parse("192.0.2.1").unwrap();
        assert!(limiter.acquire(1, "192.0.2.1", &options));
        assert!(limiter.acquire(2, "192.0.2.1", &options));
        assert!(limiter.acquire(3, "192.0.2.1", &options));
        limiter.release(3);
        limiter.admitted(3);
        assert_eq!(limiter.take_bypasses(), [0, 0]);
    }

    #[test]
    fn tracked_ips_follow_reservations() {
        let mut limiter = IpLimiter::default();
        let options = enabled();
        assert_eq!(limiter.tracked_ips(), 0);
        assert!(limiter.acquire(1, "192.0.2.1", &options));
        assert!(limiter.acquire(2, "192.0.2.1", &options));
        assert!(limiter.acquire(3, "192.0.2.2", &options));
        assert_eq!(limiter.tracked_ips(), 2);
        limiter.release(1);
        assert_eq!(limiter.tracked_ips(), 2);
        limiter.release(2);
        assert_eq!(limiter.tracked_ips(), 1);
        limiter.release(3);
        assert_eq!(limiter.tracked_ips(), 0);
    }

    #[test]
    fn shared_transport_ids_and_mapped_addresses_use_one_budget() {
        let mut limiter = IpLimiter::default();
        let options = enabled();
        assert!(limiter.acquire(1, "192.0.2.1", &options));
        assert!(limiter.acquire(4096, "::ffff:192.0.2.1", &options));
        assert!(!limiter.acquire(2, "192.0.2.1", &options));
        limiter.release(1);
        limiter.release(1);
        assert!(limiter.acquire(2, "192.0.2.1", &options));
        assert!(!limiter.acquire(3, "192.0.2.1", &options));
    }

    #[test]
    fn listener_move_is_atomic_and_failed_move_still_releases_player() {
        let mut limiter = IpLimiter::default();
        let options = enabled();
        assert!(limiter.acquire(1, "192.0.2.1", &options));
        assert!(limiter.reclassify_listener(1, &options));
        assert!(limiter.reclassify_listener(1, &options));
        assert!(limiter.acquire(2, "192.0.2.1", &options));
        assert!(!limiter.reclassify_listener(2, &options));
        assert!(limiter.acquire(3, "192.0.2.1", &options));
        assert!(!limiter.acquire(4, "192.0.2.1", &options));
        limiter.release(2);
        assert!(limiter.acquire(4, "192.0.2.1", &options));
        limiter.release(1);
        assert!(limiter.reclassify_listener(3, &options));
        limiter.release(3);
        limiter.release(4);
        assert!(limiter.counts.is_empty());
        assert!(limiter.reservations.is_empty());
    }

    #[test]
    fn enabling_removing_exemption_and_lowering_caps_use_existing_counts_without_eviction() {
        let mut limiter = IpLimiter::default();
        let mut options = enabled();
        options.enabled = false;
        for peer in 0..4 {
            assert!(limiter.acquire(peer, "192.0.2.1", &options));
        }
        options.enabled = true;
        assert!(!limiter.acquire(4, "192.0.2.1", &options));
        options.whitelist = IpWhitelist::parse("::ffff:192.0.2.1").unwrap();
        assert!(limiter.acquire(4, "192.0.2.1", &options));
        options.whitelist = IpWhitelist::new();
        options.max_concurrency = 1;
        assert!(!limiter.acquire(5, "192.0.2.1", &options));
        for peer in 0..4 {
            limiter.release(peer);
        }
        assert!(!limiter.acquire(5, "192.0.2.1", &options));
        limiter.release(4);
        assert!(limiter.acquire(5, "192.0.2.1", &options));
    }

    #[test]
    fn zero_caps_count_without_refusal_and_unknown_ip_is_refused_only_when_enforcing() {
        let mut limiter = IpLimiter::default();
        let mut options = enabled();
        assert!(!limiter.acquire(1, "", &options));
        assert!(!limiter.acquire(1, "not-an-ip", &options));
        options.max_concurrency = 0;
        assert!(limiter.acquire(1, "", &options));
        for peer in 2..6 {
            assert!(limiter.acquire(peer, "192.0.2.1", &options));
        }
        options.max_concurrency = 2;
        assert!(!limiter.acquire(6, "192.0.2.1", &options));
        options.scene_listener_max_concurrency = 0;
        for peer in 2..6 {
            assert!(limiter.reclassify_listener(peer, &options));
        }
        options.scene_listener_max_concurrency = 1;
        assert!(limiter.acquire(6, "192.0.2.1", &options));
        assert!(!limiter.reclassify_listener(6, &options));
    }
}
