//! When a final disconnect from the room connects again, as upstream's
//! `logic/connection-handlers/disconnected.ts` decides it, over LiveKit's `DisconnectReason`
//! numbers (livekit_models.proto) so the decision is testable without the SDK.

use std::time::Duration;

use reqwest::StatusCode;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Stage {
    Setup,
    Request,
    Validation,
    #[cfg(feature = "livekit")]
    LiveKitHandshake,
    #[cfg(feature = "livekit")]
    LiveKitValidation,
    #[cfg(feature = "livekit")]
    LiveKit,
}

impl Stage {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Setup => "token_setup",
            Self::Request => "token_request",
            Self::Validation => "token_validation",
            #[cfg(feature = "livekit")]
            Self::LiveKitHandshake => "livekit_handshake",
            #[cfg(feature = "livekit")]
            Self::LiveKitValidation => "livekit_validation",
            #[cfg(feature = "livekit")]
            Self::LiveKit => "livekit",
        }
    }
}

/// The router's connection diagnostics retain only safe fields. The original errors can
/// contain URLs, credentials or arbitrary response bodies, including in their source chains.
#[derive(Debug, thiserror::Error)]
#[error("{} failed ({cause}{})", .stage.label(), .status.map(|s| format!(", HTTP {s}")).unwrap_or_default())]
pub struct ConnectError {
    pub(crate) stage: Stage,
    pub(crate) cause: &'static str,
    pub(crate) status: Option<StatusCode>,
    pub(crate) transient: bool,
}

impl ConnectError {
    pub(crate) fn permanent(stage: Stage, cause: &'static str) -> Self {
        Self {
            stage,
            cause,
            status: None,
            transient: false,
        }
    }

    pub(crate) fn http(stage: Stage, cause: &'static str, status: StatusCode) -> Self {
        Self {
            stage,
            cause,
            status: Some(status),
            transient: status.is_server_error() || matches!(status.as_u16(), 408 | 429),
        }
    }
}

#[cfg(feature = "livekit")]
impl From<livekit::prelude::RoomError> for ConnectError {
    fn from(error: livekit::prelude::RoomError) -> Self {
        use livekit::prelude::RoomError;
        use livekit::rtc_engine::EngineError;
        use livekit_signaling::SignalError;

        let (cause, transient) = match error {
            RoomError::Engine(EngineError::Connection(_)) => ("engine connection", true),
            RoomError::Engine(EngineError::Signal(signal)) => match signal {
                // An upgrade can report 401/403 during an outage. The SDK's separate
                // validation request can confirm an authorization failure.
                SignalError::Handshake { status } => {
                    return Self {
                        stage: Stage::LiveKitHandshake,
                        cause: "handshake",
                        status: Some(status),
                        transient: true,
                    };
                }
                SignalError::Client(status, _) => {
                    return Self::http(Stage::LiveKitValidation, "validate client", status);
                }
                SignalError::Server(status, _) => {
                    return Self::http(Stage::LiveKitValidation, "validate server", status);
                }
                SignalError::Connection(_) => ("connection", true),
                SignalError::Timeout(_) => ("timeout", true),
                SignalError::Closed => ("closed", true),
                SignalError::SendError => ("send", true),
                SignalError::UrlParse(_) => ("invalid URL", false),
                SignalError::TokenFormat => ("invalid token format", false),
                SignalError::TransportNotConfigured => ("transport not configured", false),
                SignalError::ProtoParse(_) => ("protocol decode", false),
                SignalError::InvalidState(_) => ("invalid state", false),
                SignalError::RegionError(_) => ("region lookup", false),
                SignalError::LeaveRequest { .. } => ("leave request", false),
                _ => ("unknown signal error", false),
            },
            RoomError::Engine(EngineError::Internal(_)) => ("internal engine error", false),
            RoomError::Rtc(_) | RoomError::Engine(EngineError::Rtc(_)) => ("WebRTC", false),
            _ => ("room error", false),
        };
        Self {
            stage: Stage::LiveKit,
            cause,
            status: None,
            transient,
        }
    }
}

impl Retry {
    /// A fresh fast budget belongs to a new connection, never to another failed attempt.
    /// The caller races this future (including every sleep) against shutdown.
    pub async fn run<T, F, Fut>(&self, mut attempt: F) -> anyhow::Result<T>
    where
        F: FnMut(u32) -> Fut,
        Fut: std::future::Future<Output = Result<T, ConnectError>>,
    {
        let mut n = 1;
        let mut ceiling_ms = 2_000u64;
        loop {
            let error = match attempt(n).await {
                Ok(value) => return Ok(value),
                Err(e) => e,
            };
            crate::metrics::connect_failed(error.stage, error.status);
            let delay = if n < self.attempts {
                self.delay
            } else if error.transient {
                // Equal jitter keeps the wait positive even with a zero fast delay.
                let half = ceiling_ms / 2;
                let jitter = getrandom::u64().unwrap_or(0) % (half + 1);
                ceiling_ms = (ceiling_ms * 2).min(30_000);
                self.delay.max(Duration::from_millis(half + jitter))
            } else {
                return Err(error.into());
            };
            tracing::warn!(
                attempt = n,
                ?delay,
                stage = error.stage.label(),
                cause = error.cause,
                status = error.status.map(|s| s.as_u16()),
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

    fn http_error(status: u16) -> ConnectError {
        ConnectError::http(
            Stage::Request,
            "unexpected status",
            StatusCode::from_u16(status).unwrap(),
        )
    }

    #[test]
    fn only_temporary_token_statuses_keep_retrying() {
        for status in [302, 400, 401, 403, 404, 409, 422] {
            assert!(!http_error(status).transient);
        }
        for status in [408, 429, 500, 502, 503, 504] {
            assert!(http_error(status).transient);
        }
    }

    #[cfg(feature = "livekit")]
    #[test]
    fn signaling_failures_report_their_stage_status_and_retry_policy() {
        use livekit::prelude::RoomError;
        use livekit::rtc_engine::EngineError;
        use livekit_signaling::SignalError;
        let classify = |signal| ConnectError::from(RoomError::Engine(EngineError::Signal(signal)));
        for (signal, cause, transient) in [
            (SignalError::Connection("reset".into()), "connection", true),
            (SignalError::Closed, "closed", true),
            (
                SignalError::UrlParse("bad URL".into()),
                "invalid URL",
                false,
            ),
            (
                SignalError::TransportNotConfigured,
                "transport not configured",
                false,
            ),
        ] {
            let error = classify(signal);
            assert_eq!(
                (error.stage, error.cause, error.status, error.transient),
                (Stage::LiveKit, cause, None, transient)
            );
        }
        for (signal, cause, status) in [
            (
                SignalError::Client(StatusCode::TOO_MANY_REQUESTS, "busy".into()),
                "validate client",
                StatusCode::TOO_MANY_REQUESTS,
            ),
            (
                SignalError::Server(StatusCode::BAD_GATEWAY, "unavailable".into()),
                "validate server",
                StatusCode::BAD_GATEWAY,
            ),
        ] {
            let error = classify(signal);
            assert_eq!(
                (error.stage, error.cause, error.status, error.transient),
                (Stage::LiveKitValidation, cause, Some(status), true)
            );
        }
    }

    #[cfg(feature = "livekit")]
    #[tokio::test(start_paused = true)]
    async fn raw_upgrade_denials_retry_until_validate_rejects_the_grant() {
        use livekit::prelude::RoomError;
        use livekit::rtc_engine::EngineError;
        use livekit_signaling::SignalError;

        let retry = Retry {
            attempts: 1,
            delay: Duration::ZERO,
        };
        for status in [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN] {
            let recorder = crate::metrics::prometheus_builder().build_recorder();
            let _local = dcl_metrics::set_default_local_recorder(&recorder);
            let mut calls = 0;
            let result: anyhow::Result<()> = retry
                .run(|n| {
                    calls += 1;
                    async move {
                        let signal = match n {
                            1 | 2 => SignalError::Handshake { status },
                            3 => SignalError::Client(status, "denied".into()),
                            _ => panic!("validated denial was retried"),
                        };
                        Err(RoomError::Engine(EngineError::Signal(signal)).into())
                    }
                })
                .await;
            assert_eq!(calls, 3);
            let samples = recorder.handle().render();
            for (stage, count) in [("livekit_handshake", 2), ("livekit_validation", 1)] {
                let expected = format!(
                    r#"connect_failures_total{{stage="{stage}",status="{}"}} {count}"#,
                    status.as_u16()
                );
                assert!(samples.lines().any(|line| line == expected), "{samples}");
            }
            assert_eq!(
                result.unwrap_err().to_string(),
                format!("livekit_validation failed (validate client, HTTP {status})")
            );
        }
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
    async fn a_zero_fast_delay_cannot_spin() {
        let retry = Retry {
            attempts: 1,
            delay: Duration::ZERO,
        };
        let started = tokio::time::Instant::now();
        retry
            .run(|n| async move { if n == 1 { Err(http_error(429)) } else { Ok(()) } })
            .await
            .unwrap();
        assert!((Duration::from_secs(1)..=Duration::from_secs(2)).contains(&started.elapsed()));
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
                async move { if n == 3 { Ok(n) } else { Err(http_error(401)) } }
            })
            .await;
        assert_eq!((result.unwrap(), tried.as_slice()), (3, &[1, 2, 3][..]));

        let started = tokio::time::Instant::now();
        let mut count = 0;
        let result: anyhow::Result<()> = retry
            .run(|_| {
                count += 1;
                async { Err(http_error(401)) }
            })
            .await;
        assert_eq!(
            (result.unwrap_err().to_string(), count),
            (http_error(401).to_string(), 5)
        );
        // four sleeps of one second between five attempts
        assert_eq!(started.elapsed(), Duration::from_secs(4));
    }
}
