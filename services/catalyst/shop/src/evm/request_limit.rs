//! The relay's per-client fixed windows (`RATE_LIMIT_MAX_REQUESTS` per
//! `RATE_LIMIT_WINDOW_MS`), shared by all route mounts.
use crate::shared::client_ip::{limit_source, source_key};
use crate::shared::limits::RateLimiter;
use axum::http::HeaderMap;
use parking_lot::Mutex;
use std::num::NonZeroU32;
use std::time::{Duration, Instant};

pub(super) struct RequestLimiter {
    buckets: RateLimiter,
    window: Duration,
    // Serialize reading the window clock with charging its bucket. A request
    // delayed across a boundary must never charge an earlier window afterward.
    origin: Mutex<Instant>,
}

impl RequestLimiter {
    pub(super) fn new(max_requests: NonZeroU32, window: Duration) -> Self {
        let window = window.max(Duration::from_millis(1));
        Self {
            buckets: RateLimiter::new(max_requests.get(), window),
            window,
            origin: Mutex::new(Instant::now()),
        }
    }

    pub(super) fn check(&self, key: &str) -> Result<(), Duration> {
        self.check_with_clock(key, Instant::now)
    }

    fn check_with_clock(&self, key: &str, clock: impl FnOnce() -> Instant) -> Result<(), Duration> {
        let origin = self.origin.lock();
        let now = clock();
        let window_ms = self.window.as_millis();
        let elapsed_ms = now.saturating_duration_since(*origin).as_millis();
        let start_ms = u64::try_from(elapsed_ms / window_ms * window_ms).unwrap_or(u64::MAX);
        let start = *origin + Duration::from_millis(start_ms);
        // Quantizing the bucket's clock prevents partial refill inside a window;
        // the shared limiter retains its bounded exact and overflow storage.
        self.buckets
            .take_at(key, 1, start)
            .map_err(|_| (start + self.window).saturating_duration_since(now))
    }
}

/// The client a relay request is charged to, IPv6 by its /64, when its address
/// names one client. Any other address would put every caller behind it in one
/// bucket, so such a request is not burst-limited; the wallet quota still
/// applies.
pub(super) fn client_source(
    headers: &HeaderMap,
    peer: Option<std::net::SocketAddr>,
    trusted_proxies: &[ipnet::IpNet],
) -> Option<String> {
    let client = limit_source(headers, peer, trusted_proxies)?.client()?;
    Some(source_key(&client.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    fn limiter(max: u32, window: Duration) -> RequestLimiter {
        RequestLimiter::new(NonZeroU32::new(max).unwrap(), window)
    }

    #[test]
    fn thirty_requests_use_the_whole_window_without_partial_refills() {
        let limiter = limiter(30, MINUTE);
        let origin = *limiter.origin.lock();
        assert!(limiter.check_with_clock("client", || origin).is_ok());
        for _ in 0..29 {
            assert!(
                limiter
                    .check_with_clock("client", || origin + Duration::from_secs(59))
                    .is_ok()
            );
        }
        assert_eq!(
            limiter.check_with_clock("client", || origin + Duration::from_secs(59)),
            Err(Duration::from_secs(1))
        );
        assert!(
            limiter
                .check_with_clock("other", || origin + Duration::from_secs(59))
                .is_ok()
        );
        for _ in 0..30 {
            assert!(
                limiter
                    .check_with_clock("client", || origin + MINUTE)
                    .is_ok()
            );
        }
        assert_eq!(
            limiter.check_with_clock("client", || origin + MINUTE),
            Err(MINUTE)
        );
    }

    #[test]
    fn configured_windows_are_quantized_in_milliseconds() {
        let window = Duration::from_millis(1_500);
        let limiter = limiter(2, window);
        let origin = *limiter.origin.lock();
        let at = |ms| origin + Duration::from_millis(ms);
        assert!(limiter.check_with_clock("client", || at(0)).is_ok());
        assert!(limiter.check_with_clock("client", || at(1_000)).is_ok());
        assert_eq!(
            limiter.check_with_clock("client", || at(1_499)),
            Err(Duration::from_millis(1)),
            "no partial refill inside the window"
        );
        assert!(limiter.check_with_clock("client", || at(1_500)).is_ok());
        assert!(limiter.check_with_clock("client", || at(2_999)).is_ok());
        assert_eq!(
            limiter.check_with_clock("client", || at(2_999)),
            Err(Duration::from_millis(1))
        );
        assert!(limiter.check_with_clock("client", || at(3_000)).is_ok());
    }

    #[test]
    fn relay_shares_a_window_within_each_ipv6_64_and_separates_neighbouring_networks() {
        let limiter = limiter(30, MINUTE);
        let now = *limiter.origin.lock();
        let proxies = ["10.0.0.0/8".parse().unwrap()];
        let gateway = Some("10.0.0.5:443".parse().unwrap());
        // Five networks in one /48 can each spend their full allowance.
        for network in 1..=5 {
            let mut headers = HeaderMap::new();
            for host in 1..=30 {
                let ip = format!("2001:db8:1:{network}::{host}");
                headers.insert("x-real-ip", ip.parse().unwrap());
                let key = client_source(&headers, gateway, &proxies).unwrap();
                assert!(limiter.check_with_clock(&key, || now).is_ok());
            }
            let peer = format!("[2001:db8:1:{network}::ff]:443").parse().unwrap();
            let key = client_source(&HeaderMap::new(), Some(peer), &[]).unwrap();
            assert_eq!(limiter.check_with_clock(&key, || now), Err(MINUTE));
        }
    }

    #[test]
    fn only_a_distinct_public_client_is_burst_limited() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "198.51.100.7".parse().unwrap());
        let peer = |s: &str| Some(s.parse::<std::net::SocketAddr>().unwrap());
        let source = client_source;
        let proxies = ["10.0.0.0/8".parse().unwrap()];
        assert_eq!(
            source(&headers, peer("203.0.113.5:1"), &[]).as_deref(),
            Some("203.0.113.5"),
            "an untrusted public peer counts, never its header"
        );
        assert_eq!(
            source(&headers, peer("10.0.0.5:1"), &proxies).as_deref(),
            Some("198.51.100.7")
        );
        assert_eq!(
            source(&HeaderMap::new(), peer("10.0.0.5:1"), &[]),
            None,
            "an unlisted private peer names no client"
        );
        assert_eq!(source(&headers, peer("10.0.0.5:1"), &[]), None);
        assert_eq!(
            source(&HeaderMap::new(), peer("10.0.0.5:1"), &proxies),
            None,
            "a trusted proxy without X-Real-IP names no client"
        );
        let mut internal = HeaderMap::new();
        internal.insert("x-real-ip", "172.17.0.3".parse().unwrap());
        assert_eq!(
            source(&internal, peer("10.0.0.5:1"), &proxies),
            None,
            "a forwarded private address names no client"
        );
        assert_eq!(
            source(&headers, peer("[2001:db8:1:2::9]:1"), &[]).as_deref(),
            Some("2001:db8:1:2::/64")
        );
        assert_eq!(source(&headers, None, &[]), None);
    }
}
