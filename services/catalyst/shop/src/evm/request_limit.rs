//! The relay's per-client fixed minute windows, shared by all route mounts.
use crate::shared::limits::RateLimiter;
use parking_lot::Mutex;
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(60);

pub(super) struct RequestLimiter {
    buckets: RateLimiter,
    // Serialize reading the window clock with charging its bucket. A request
    // delayed across a boundary must never charge an earlier window afterward.
    origin: Mutex<Instant>,
}

impl RequestLimiter {
    pub(super) fn new() -> Self {
        Self {
            buckets: RateLimiter::new(30, WINDOW),
            origin: Mutex::new(Instant::now()),
        }
    }

    pub(super) fn check(&self, key: &str) -> Result<(), Duration> {
        self.check_with_clock(key, Instant::now)
    }

    fn check_with_clock(&self, key: &str, clock: impl FnOnce() -> Instant) -> Result<(), Duration> {
        let origin = self.origin.lock();
        let now = clock();
        let elapsed = now.saturating_duration_since(*origin).as_secs();
        let start = *origin + Duration::from_secs(elapsed / 60 * 60);
        // Quantizing the bucket's clock prevents partial refill inside a window;
        // the shared limiter retains its bounded exact and overflow storage.
        self.buckets
            .take_at(key, 1, start)
            .map_err(|_| (start + WINDOW).saturating_duration_since(now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thirty_requests_use_the_whole_window_without_partial_refills() {
        let limiter = RequestLimiter::new();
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
                    .check_with_clock("client", || origin + WINDOW)
                    .is_ok()
            );
        }
        assert_eq!(
            limiter.check_with_clock("client", || origin + WINDOW),
            Err(WINDOW)
        );
    }
}
