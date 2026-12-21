//! When a final disconnect from the room connects again, as upstream's
//! `logic/connection-handlers/disconnected.ts` decides it, over LiveKit's `DisconnectReason`
//! numbers (livekit_models.proto) so the decision is testable without the SDK.

use std::time::Duration;

/// LiveKit's `DisconnectReason`, by its protocol number.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Unknown,
    ClientInitiated,
    DuplicateIdentity,
    ServerShutdown,
    ParticipantRemoved,
    RoomDeleted,
    StateMismatch,
    JoinFailure,
    Migration,
    SignalClose,
    RoomClosed,
    UserUnavailable,
    UserRejected,
    SipTrunkFailure,
    /// A reason newer than upstream's switch (connection timeout, media failure, agent error,
    /// or one this build does not know), which falls to its `default` branch.
    Other(i32),
}

impl Reason {
    pub fn from_code(code: i32) -> Self {
        match code {
            0 => Self::Unknown,
            1 => Self::ClientInitiated,
            2 => Self::DuplicateIdentity,
            3 => Self::ServerShutdown,
            4 => Self::ParticipantRemoved,
            5 => Self::RoomDeleted,
            6 => Self::StateMismatch,
            7 => Self::JoinFailure,
            8 => Self::Migration,
            9 => Self::SignalClose,
            10 => Self::RoomClosed,
            11 => Self::UserUnavailable,
            12 => Self::UserRejected,
            13 => Self::SipTrunkFailure,
            other => Self::Other(other),
        }
    }
}

/// Whether to connect again (with a fresh token) after `reason`. No for a disconnect this
/// process asked for, for another participant with this identity (a second replica holding the
/// same identity would otherwise take turns evicting this one), for a deleted room and for the
/// SIP reasons, which cannot happen here; yes for everything else. On a no the process exits
/// non-zero, so a supervisor that restarts on exit starts it again (after its own back-off).
pub fn reconnects(reason: Reason) -> bool {
    !matches!(
        reason,
        Reason::ClientInitiated
            | Reason::DuplicateIdentity
            | Reason::RoomDeleted
            | Reason::UserUnavailable
            | Reason::UserRejected
            | Reason::SipTrunkFailure
    )
}

/// Start with upstream's fast retries, then back off during a dependency outage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Retry {
    pub attempts: u32,
    pub delay: Duration,
}

impl Default for Retry {
    fn default() -> Self {
        Self {
            attempts: 5,
            delay: Duration::from_secs(1),
        }
    }
}

fn retry_status(status: reqwest::StatusCode) -> bool {
    status.is_server_error() || matches!(status.as_u16(), 408 | 429)
}

/// Only transport failures and temporary HTTP failures keep a disconnected router alive.
/// Unknown failures, malformed responses and bad credentials retain the finite budget.
fn transient(error: &anyhow::Error) -> bool {
    if let Some(e) = error.downcast_ref::<reqwest::Error>() {
        // In this client reqwest only sends the request and reads bytes. A reset
        // before headers is a request error and a short body can be a decode
        // error. Complete JSON is parsed separately by serde_json.
        return e.is_request()
            || e.is_decode()
            || e.is_timeout()
            || e.is_connect()
            || e.is_body()
            || e.status().is_some_and(retry_status);
    }
    #[cfg(feature = "livekit")]
    if let Some(livekit::prelude::RoomError::Engine(e)) = error.downcast_ref() {
        use livekit::rtc_engine::EngineError;
        use livekit_signaling::SignalError;
        return match e {
            EngineError::Connection(_) => true,
            EngineError::Signal(signal) => match signal {
                SignalError::Connection(_)
                | SignalError::Timeout(_)
                | SignalError::Closed
                | SignalError::SendError => true,
                SignalError::Client(status, _)
                | SignalError::Server(status, _)
                | SignalError::Handshake { status } => retry_status(*status),
                _ => false,
            },
            _ => false,
        };
    }
    false
}

// LiveKit validation errors can contain arbitrary response bodies.
fn failure_stage(error: &anyhow::Error) -> &'static str {
    #[cfg(feature = "livekit")]
    if error.is::<livekit::prelude::RoomError>() {
        return "LiveKit signaling";
    }
    if error.is::<reqwest::Error>() {
        "token request"
    } else {
        "token validation"
    }
}

impl Retry {
    /// A fresh fast budget belongs to a new connection, never to another failed attempt.
    /// The caller races this future (including every sleep) against shutdown.
    pub async fn run<T, F, Fut>(&self, mut attempt: F) -> anyhow::Result<T>
    where
        F: FnMut(u32) -> Fut,
        Fut: std::future::Future<Output = anyhow::Result<T>>,
    {
        let mut n = 1;
        let mut ceiling_ms = 2_000u64;
        loop {
            let error = match attempt(n).await {
                Ok(value) => return Ok(value),
                Err(e) => e,
            };
            let delay = if n < self.attempts {
                self.delay
            } else if transient(&error) {
                // Equal jitter keeps the wait positive even with a zero fast delay.
                let half = ceiling_ms / 2;
                let jitter = getrandom::u64().unwrap_or(0) % (half + 1);
                ceiling_ms = (ceiling_ms * 2).min(30_000);
                self.delay.max(Duration::from_millis(half + jitter))
            } else {
                anyhow::bail!("{} failed after {n} attempts", failure_stage(&error));
            };
            tracing::warn!(
                attempt = n,
                ?delay,
                stage = failure_stage(&error),
                status = error
                    .downcast_ref::<reqwest::Error>()
                    .and_then(|e| e.status())
                    .map(|s| s.as_u16()),
                "router connection failed, retrying"
            );
            tokio::time::sleep(delay).await;
            n = n.saturating_add(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnects_as_upstream_disconnected_handler() {
        let no = [1, 2, 5, 11, 12, 13];
        for code in 0..=20 {
            assert_eq!(
                reconnects(Reason::from_code(code)),
                !no.contains(&code),
                "code {code}: {:?}",
                Reason::from_code(code)
            );
        }
    }

    fn http_error(status: u16) -> anyhow::Error {
        let response = axum::http::Response::builder()
            .status(status)
            .body("")
            .unwrap();
        reqwest::Response::from(response)
            .error_for_status_ref()
            .unwrap_err()
            .into()
    }

    #[test]
    fn only_temporary_statuses_keep_retrying() {
        for status in [400, 401, 403, 404, 409, 422] {
            assert!(!transient(&http_error(status)));
        }
        for status in [408, 429, 500, 502, 503, 504] {
            assert!(transient(&http_error(status)));
        }
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn signaling_transport_failures_retry_but_auth_and_configuration_failures_do_not() {
        use livekit::prelude::RoomError;
        use livekit::rtc_engine::EngineError;
        use livekit_signaling::SignalError;
        let retry = |signal| transient(&RoomError::Engine(EngineError::Signal(signal)).into());
        assert!(retry(SignalError::Connection("unreachable".into())));
        assert!(retry(SignalError::Closed));
        assert!(retry(SignalError::Handshake {
            status: reqwest::StatusCode::BAD_GATEWAY
        }));
        assert!(!retry(SignalError::Client(
            reqwest::StatusCode::UNAUTHORIZED,
            String::new()
        )));
        assert!(!retry(SignalError::TransportNotConfigured));
    }

    #[tokio::test(start_paused = true)]
    async fn recovers_after_a_long_outage_without_restarting_the_fast_budget() {
        let retry = Retry {
            attempts: 60,
            delay: Duration::from_secs(1),
        };
        let started = tokio::time::Instant::now();
        let mut last = started;
        let count = retry
            .run(|n| {
                let elapsed = last.elapsed();
                last = tokio::time::Instant::now();
                if (2..=60).contains(&n) {
                    assert_eq!(elapsed, Duration::from_secs(1));
                } else if n >= 65 {
                    assert!((Duration::from_secs(15)..=Duration::from_secs(30)).contains(&elapsed));
                }
                async move {
                    if started.elapsed() >= Duration::from_secs(12 * 60) {
                        Ok(n)
                    } else {
                        Err(http_error(503))
                    }
                }
            })
            .await
            .unwrap();
        assert!((65..110).contains(&count));
        assert!(started.elapsed() < Duration::from_secs(12 * 60 + 30));
    }

    #[tokio::test(start_paused = true)]
    async fn a_zero_fast_delay_cannot_spin_and_shutdown_cancels_the_backoff() {
        let retry = Retry {
            attempts: 1,
            delay: Duration::ZERO,
        };
        let mut calls = 0;
        tokio::select! {
            _ = retry.run(|_| {
                calls += 1;
                async { Err::<(), _>(http_error(429)) }
            }) => panic!("temporary outage ended the process"),
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
        assert_eq!(calls, 1);
    }

    #[test]
    fn codes_map_to_livekit_names() {
        assert_eq!(Reason::from_code(2), Reason::DuplicateIdentity);
        assert_eq!(Reason::from_code(9), Reason::SignalClose);
        assert_eq!(Reason::from_code(14), Reason::Other(14));
    }

    #[tokio::test(start_paused = true)]
    async fn retry_stops_at_the_first_success_or_after_the_last_attempt() {
        let retry = Retry::default();
        let mut tried = Vec::new();
        let result = retry
            .run(|n| {
                tried.push(n);
                async move {
                    if n == 3 {
                        Ok(n)
                    } else {
                        Err(anyhow::anyhow!("down"))
                    }
                }
            })
            .await;
        assert_eq!((result.unwrap(), tried.as_slice()), (3, &[1, 2, 3][..]));

        let started = tokio::time::Instant::now();
        let mut count = 0;
        let result: anyhow::Result<()> = retry
            .run(|_| {
                count += 1;
                async { Err(anyhow::anyhow!("down")) }
            })
            .await;
        assert_eq!(
            (result.unwrap_err().to_string(), count),
            ("token validation failed after 5 attempts".to_owned(), 5)
        );
        // four sleeps of one second between five attempts
        assert_eq!(started.elapsed(), Duration::from_secs(4));
    }
}
