//! Login credit for completed `/ws` handshakes and signed player admissions.
//! The credit never delays or fails admission: it runs on a spawned task,
//! bounded in concurrency and backlog, and retries a transient failure with
//! the same login id. After socket teardown the server cancels pending
//! credits, counts them as dropped and waits for their permits to return.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use crate::interfaces::{LoginRecordError, LoginRecorder};
use crate::metrics::declarations;

/// Namespace of the login ids derived from a handshake's challenge.
const NAMESPACE: uuid::Uuid = uuid::uuid!("8c1f2b6e-4a7d-5e93-b0c2-71d5e4f8a6b3");

#[derive(Clone, Copy)]
struct Limits {
    /// Attempts running at once on the shared pool; a retry's wait holds no slot.
    concurrency: usize,
    /// Credits waiting or running; past it a credit is dropped (a later login that day counts).
    backlog: usize,
    attempts: u32,
    attempt_timeout: Duration,
    retry_delay: Duration,
}

const LIMITS: Limits = Limits {
    concurrency: 16,
    backlog: 4096,
    attempts: 3,
    attempt_timeout: Duration::from_secs(5),
    retry_delay: Duration::from_secs(2),
};

#[derive(Clone)]
pub struct LoginCredits {
    inner: Option<Arc<Inner>>,
}

struct Inner {
    recorder: Arc<dyn LoginRecorder>,
    limits: Limits,
    slots: Semaphore,
    backlog: Arc<Semaphore>,
    stop: CancellationToken,
}

impl LoginCredits {
    pub(super) fn disabled() -> Self {
        Self { inner: None }
    }

    pub fn start(recorder: Arc<dyn LoginRecorder>) -> Self {
        Self::with_limits(recorder, LIMITS)
    }

    fn with_limits(recorder: Arc<dyn LoginRecorder>, limits: Limits) -> Self {
        let inner = Arc::new(Inner {
            recorder,
            limits,
            slots: Semaphore::new(limits.concurrency),
            backlog: Arc::new(Semaphore::new(limits.backlog)),
            stop: CancellationToken::new(),
        });
        Self { inner: Some(inner) }
    }

    /// Cancel pending credits and wait for all admitted tasks to release their permits.
    pub async fn shutdown(&self) {
        let Some(inner) = &self.inner else { return };
        inner.stop.cancel();
        let _all = inner
            .backlog
            .acquire_many(u32::try_from(inner.limits.backlog).expect("login backlog fits in u32"))
            .await
            .expect("the login backlog stays open");
    }

    /// The login id of the handshake that signed `challenge`.
    pub fn login_id(challenge: &str) -> uuid::Uuid {
        uuid::Uuid::new_v5(&NAMESPACE, challenge.as_bytes())
    }

    /// Credits `wallet`'s login for the handshake that signed `challenge`.
    pub fn credit(&self, wallet: &str, challenge: &str) {
        self.credit_at(
            wallet,
            Self::login_id(challenge),
            chrono::Utc::now().timestamp_millis(),
        );
    }

    /// Call only after the request's signed fetch and player admission have
    /// succeeded. Retries of the same wallet/timestamp share an identity, and
    /// the signed timestamp fixes the login day independently of processing.
    /// `received_at` is captured at handler entry, before verification or minting.
    pub(crate) fn credit_signed_fetch(
        &self,
        wallet: &str,
        headers: &axum::http::HeaderMap,
        received_at: i64,
    ) {
        use crate::shared::signed_fetch::{AUTH_TIMESTAMP_HEADER, header_str};
        let Some(occurred_at) =
            header_str(headers, AUTH_TIMESTAMP_HEADER).and_then(|value| value.parse::<i64>().ok())
        else {
            return;
        };
        let id = Self::login_id(&format!("signed-fetch:{wallet}:{occurred_at}"));
        // The authentication window permits a slightly fast client clock;
        // it must not credit a UTC date the server had not reached at receipt.
        let observed_at = occurred_at.min(received_at);
        self.credit_at(wallet, id, observed_at);
    }

    fn credit_at(&self, wallet: &str, login_id: uuid::Uuid, occurred_at: i64) {
        let Some(inner) = &self.inner else { return };
        let Ok(permit) = inner.backlog.clone().try_acquire_owned() else {
            dropped(if inner.stop.is_cancelled() {
                "shutdown"
            } else {
                "backlog"
            });
            return;
        };
        // An admission racing shutdown either sees cancellation here or
        // holds a permit that shutdown must wait for.
        if inner.stop.is_cancelled() {
            dropped("shutdown");
            return;
        }
        let inner = inner.clone();
        let wallet = wallet.to_string();
        crate::shared::task::spawn(async move {
            let _permit = permit;
            tokio::select! {
                biased;
                _ = inner.stop.cancelled() => dropped("shutdown"),
                _ = inner.record(&wallet, login_id, occurred_at) => {}
            }
        });
    }
}

fn dropped(reason: &'static str) {
    declarations::LOGIN_CREDITS_DROPPED
        .handle([reason])
        .increment(1);
}

impl Inner {
    async fn record(&self, wallet: &str, login_id: uuid::Uuid, occurred_at: i64) {
        let limits = self.limits;
        for attempt in 1..=limits.attempts {
            let outcome = {
                let Ok(_slot) = self.slots.acquire().await else {
                    return;
                };
                tokio::time::timeout(
                    limits.attempt_timeout,
                    self.recorder.record_login_at(wallet, login_id, occurred_at),
                )
                .await
            };
            match outcome {
                Ok(Ok(())) => return,
                Ok(Err(LoginRecordError::Refused(reason))) => {
                    declarations::LOGIN_CREDITS_REFUSED.handle([]).increment(1);
                    tracing::info!(wallet, reason, "login not credited");
                    return;
                }
                Ok(Err(LoginRecordError::Transient(reason))) => {
                    tracing::debug!(wallet, attempt, reason, "login credit failed");
                }
                Err(_) => tracing::debug!(wallet, attempt, "login credit timed out"),
            }
            if attempt < limits.attempts {
                tokio::time::sleep(limits.retry_delay * attempt).await;
            }
        }
        declarations::LOGIN_CREDITS_FAILED.handle([]).increment(1);
        tracing::warn!(
            wallet,
            "login not credited after {} attempts",
            limits.attempts
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    enum Step {
        Transient,
        Refused,
        Hang,
    }

    /// Plays `steps` in order, one per call, then records.
    #[derive(Default)]
    struct Scripted {
        steps: Mutex<VecDeque<Step>>,
        calls: Mutex<Vec<uuid::Uuid>>,
        occurrences: Mutex<Vec<i64>>,
    }

    impl Scripted {
        fn new(steps: impl IntoIterator<Item = Step>) -> Arc<Self> {
            Arc::new(Self {
                steps: Mutex::new(steps.into_iter().collect()),
                ..Default::default()
            })
        }

        fn calls(&self) -> Vec<uuid::Uuid> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl LoginRecorder for Scripted {
        async fn record_login_at(
            &self,
            _: &str,
            login_id: uuid::Uuid,
            occurred_at: i64,
        ) -> Result<(), LoginRecordError> {
            self.calls.lock().unwrap().push(login_id);
            self.occurrences.lock().unwrap().push(occurred_at);
            let step = self.steps.lock().unwrap().pop_front();
            match step {
                None => Ok(()),
                Some(Step::Transient) => Err(LoginRecordError::Transient("busy".into())),
                Some(Step::Refused) => Err(LoginRecordError::Refused("quota".into())),
                Some(Step::Hang) => std::future::pending().await,
            }
        }
    }

    const WALLET: &str = "0x0000000000000000000000000000000000000001";

    fn id(challenge: &str) -> uuid::Uuid {
        LoginCredits::login_id(challenge)
    }

    fn backlog(credits: &LoginCredits) -> usize {
        let inner = credits.inner.as_ref().unwrap();
        inner.limits.backlog - inner.backlog.available_permits()
    }

    #[tokio::test(start_paused = true)]
    async fn signed_admissions_preserve_the_identity_and_day_across_retries() {
        let recorder = Scripted::new([Step::Transient]);
        let credits = LoginCredits::start(recorder.clone());
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("x-identity-timestamp", "1700000000000".parse().unwrap());
        credits.credit_signed_fetch(WALLET, &headers, chrono::Utc::now().timestamp_millis());
        tokio::time::sleep(Duration::from_secs(10)).await;
        credits.credit_signed_fetch(WALLET, &headers, chrono::Utc::now().timestamp_millis());
        tokio::time::sleep(Duration::from_secs(1)).await;
        let calls = recorder.calls();
        assert_eq!(calls.len(), 3);
        assert!(calls.iter().all(|id| *id == calls[0]));
        assert_eq!(
            *recorder.occurrences.lock().unwrap(),
            vec![1_700_000_000_000; 3]
        );
        headers.insert("x-identity-timestamp", "1700086400000".parse().unwrap());
        credits.credit_signed_fetch(WALLET, &headers, chrono::Utc::now().timestamp_millis());
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_ne!(recorder.calls()[3], calls[0]);
    }

    #[tokio::test(start_paused = true)]
    async fn future_signed_admissions_are_capped_at_server_time() {
        let recorder = Scripted::new([]);
        let credits = LoginCredits::start(recorder.clone());
        let mut headers = axum::http::HeaderMap::new();
        let received_at = chrono::NaiveDate::from_ymd_opt(2026, 12, 21)
            .unwrap()
            .and_hms_milli_opt(23, 59, 59, 900)
            .unwrap()
            .and_utc()
            .timestamp_millis();
        let current = received_at;
        headers.insert("x-identity-timestamp", current.to_string().parse().unwrap());
        credits.credit_signed_fetch(WALLET, &headers, received_at);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(recorder.calls().len(), 1);
        assert_eq!(*recorder.occurrences.lock().unwrap(), vec![current]);

        // Both fast clocks cross midnight; processing must keep the receipt date.
        for offset in [200, 3 * 60 * 1_000] {
            let future = received_at + offset;
            headers.insert("x-identity-timestamp", future.to_string().parse().unwrap());
            credits.credit_signed_fetch(WALLET, &headers, received_at);
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(recorder.calls().len(), 3);
        assert_eq!(
            *recorder.occurrences.lock().unwrap(),
            vec![current, received_at, received_at]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_transient_failure_retries_with_the_same_login_id() {
        let recorder = Scripted::new([Step::Transient]);
        let credits = LoginCredits::start(recorder.clone());
        credits.credit(WALLET, "dcl-abc");
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert_eq!(recorder.calls(), vec![id("dcl-abc"); 2]);
        assert_eq!(backlog(&credits), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_login_is_not_retried() {
        let recorder = Scripted::new([Step::Refused]);
        let credits = LoginCredits::start(recorder.clone());
        credits.credit(WALLET, "dcl-abc");
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert_eq!(recorder.calls(), vec![id("dcl-abc")]);
        assert_eq!(backlog(&credits), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn an_attempt_that_times_out_is_retried() {
        let recorder = Scripted::new([Step::Hang]);
        let credits = LoginCredits::start(recorder.clone());
        credits.credit(WALLET, "dcl-abc");
        tokio::time::sleep(LIMITS.attempt_timeout + LIMITS.retry_delay / 2).await;
        assert_eq!(recorder.calls(), vec![id("dcl-abc")]);
        tokio::time::sleep(LIMITS.retry_delay).await;
        assert_eq!(recorder.calls(), vec![id("dcl-abc"); 2]);
        assert_eq!(backlog(&credits), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_credit_waiting_to_retry_holds_no_slot() {
        let recorder = Scripted::new([Step::Transient]);
        let limits = Limits {
            concurrency: 1,
            ..LIMITS
        };
        let credits = LoginCredits::with_limits(recorder.clone(), limits);
        credits.credit(WALLET, "dcl-a");
        tokio::time::sleep(Duration::from_millis(10)).await;
        credits.credit(WALLET, "dcl-b");
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(recorder.calls(), vec![id("dcl-a"), id("dcl-b")]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_credit_past_the_backlog_is_dropped() {
        let recorder = Scripted::new([Step::Hang, Step::Hang, Step::Hang]);
        let limits = Limits {
            backlog: 2,
            ..LIMITS
        };
        let credits = LoginCredits::with_limits(recorder.clone(), limits);
        for challenge in ["dcl-a", "dcl-b", "dcl-c"] {
            credits.credit(WALLET, challenge);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(backlog(&credits), 2);
        assert_eq!(recorder.calls(), vec![id("dcl-a"), id("dcl-b")]);
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_ends_the_pending_credits() {
        let recorder = Scripted::new([Step::Hang, Step::Hang]);
        let credits = LoginCredits::start(recorder.clone());
        credits.credit(WALLET, "dcl-a");
        credits.credit(WALLET, "dcl-b");
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(backlog(&credits), 2);
        tokio::time::timeout(Duration::from_secs(1), credits.shutdown())
            .await
            .unwrap();
        assert_eq!(backlog(&credits), 0);
        credits.credit(WALLET, "dcl-c");
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(backlog(&credits), 0);
        assert_eq!(recorder.calls().len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_cancels_backoff_active_and_queued_credits() {
        let recorder = Scripted::new([Step::Transient, Step::Hang]);
        let credits = LoginCredits::with_limits(
            recorder.clone(),
            Limits {
                concurrency: 1,
                ..LIMITS
            },
        );
        for challenge in ["retry", "active", "queued"] {
            credits.credit(WALLET, challenge);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(backlog(&credits), 3);
        tokio::time::timeout(Duration::from_secs(1), credits.shutdown())
            .await
            .unwrap();
        assert_eq!(backlog(&credits), 0);
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert_eq!(recorder.calls(), vec![id("retry"), id("active")]);
    }

    #[tokio::test(start_paused = true)]
    async fn shutdown_waits_for_an_admitted_permit_and_rejects_late_work() {
        let recorder = Scripted::new([Step::Hang]);
        let credits = LoginCredits::start(recorder.clone());
        let inner = credits.inner.as_ref().unwrap();
        let permit = inner.backlog.clone().try_acquire_owned().unwrap();
        let drain = credits.shutdown();
        tokio::pin!(drain);
        tokio::select! {
            biased;
            _ = &mut drain => panic!("shutdown returned before the permit"),
            _ = inner.stop.cancelled() => {}
        }
        credits.credit(WALLET, "during-drain");
        drop(permit);
        tokio::time::timeout(Duration::from_secs(1), drain)
            .await
            .unwrap();
        credits.credit(WALLET, "after-drain");
        assert_eq!(backlog(&credits), 0);
        assert!(recorder.calls().is_empty());
    }

    #[test]
    fn each_challenge_is_its_own_login() {
        assert_ne!(id("dcl-a"), id("dcl-b"));
    }
}
