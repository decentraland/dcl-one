//! A solo gate may need several bounded reads before it can admit a walk.
//! Shared gates keep their fixed deadline because peers wait for them.

use std::cell::Cell;
use std::time::Duration;
use tokio::time::Instant;

#[derive(Clone, Copy)]
struct Progress {
    idle: Duration,
    expires: Instant,
    stop: Instant,
    last: &'static str,
}

tokio::task_local! {
    // Scoped to the gate future, including its inline RPC helpers. No
    // spawned task, peer, or previous invocation can extend this deadline.
    static PROGRESS: Cell<Progress>;
}

/// Whether this future runs inside a solo admission deadline.
pub fn is_solo() -> bool {
    PROGRESS.try_with(|_| ()).is_ok()
}

/// Leave the same write reserve as optional work when deciding whether
/// another read can fit before the next durable checkpoint.
pub fn flush_deadline(target: Instant) -> Instant {
    PROGRESS
        .try_with(|state| target.min(state.get().expires - Duration::from_secs(1)))
        .unwrap_or(target)
}

/// Report a completed unit of work, never a send, retry or timer tick.
/// Outside a solo gate (including shared walks) this has no effect.
pub fn completed(step: &'static str) {
    let _ = PROGRESS.try_with(|state| {
        let now = Instant::now();
        let previous = state.get();
        if now < previous.expires {
            state.set(Progress {
                expires: (now + previous.idle).min(previous.stop),
                last: step,
                ..previous
            });
        }
    });
}

/// Leave time to split a stalled batch. No progress is recorded here.
/// Shared attempts and readers outside admission retain the RPC timeout.
pub async fn splittable<T>(child: bool, request: impl Future<Output = T>) -> Option<T> {
    let Ok(progress) = PROGRESS.try_with(Cell::get) else {
        return Some(request.await);
    };
    // Two healthy size reads run back to back before the first checkpoint.
    // Give each the same allowance even when the first took most of its half.
    // After a split leave room for both a smaller retry and its sibling.
    // Recompute against the original deadline until a validated commit.
    let budget = if child {
        progress.expires.saturating_duration_since(Instant::now()) / 3
    } else {
        progress.idle / 2
    };
    // Skip sub-second attempts without polling the transport.
    if child && budget < Duration::from_secs(1) {
        return None;
    }
    tokio::time::timeout(budget, request).await.ok()
}

/// Give optional work a fixed budget within the solo limit. Recheck the
/// moving idle deadline after each wake so only completed steps extend it.
/// Shared gates remain subject to their existing outer deadline.
pub async fn optional<T>(
    budget: Duration,
    reserve: Duration,
    work: impl Future<Output = T>,
) -> Option<T> {
    let now = Instant::now();
    let end = PROGRESS
        .try_with(|state| state.get().stop)
        .map_or(now + budget, |stop| (now + budget).min(stop - reserve));
    tokio::pin!(work);
    loop {
        let until = flush_deadline(end);
        if Instant::now() >= until {
            return None;
        }
        if let Ok(result) = tokio::time::timeout_at(until, &mut work).await {
            return Some(result);
        }
    }
}

/// Bound a solo admission by its idle allowance and five times that
/// allowance overall. Only validated completions renew the idle timer.
/// The caller owns admission criteria and the retry policy after expiry.
pub async fn solo<T>(
    idle: Duration,
    gate: impl Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    let start = Instant::now();
    // Five idle allowances bound the attempt even if successful reads continue.
    let limit = idle * 5;
    let stop = start + limit;
    let progress = Progress {
        idle,
        expires: start + idle,
        stop,
        last: "start",
    };
    PROGRESS.scope(Cell::new(progress), async {
        tokio::pin!(gate);
        loop {
            // Check progress only when the previous timer fires. No timer
            // allocation or wakeup per RPC, even on single-call fallback.
            let wake = PROGRESS.with(Cell::get).expires.min(stop);
            tokio::select! {
                // Match timeout(): an already-ready verdict wins a tie.
                biased;
                result = &mut gate => return result,
                _ = tokio::time::sleep_until(wake) => {
                    let now = Instant::now();
                    let Progress { expires, last, .. } = PROGRESS.with(Cell::get);
                    if now >= stop {
                        anyhow::bail!("solo gate reached its total limit of {limit:?}; last completed: {last}");
                    }
                    if now >= expires {
                        anyhow::bail!("solo gate made no progress for {idle:?}; last completed: {last}");
                    }
                }
            }
        }
    }).await
}

#[cfg(any(test, feature = "test-support"))]
pub fn last_step() -> &'static str {
    PROGRESS.with(|state| state.get().last)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::sleep;

    const IDLE: Duration = Duration::from_secs(60);

    #[tokio::test(start_paused = true)]
    async fn progress_keeps_the_total_deadline_for_flush_and_split_children() {
        let start = Instant::now();
        solo(IDLE, async {
            for _ in 0..5 {
                sleep(Duration::from_secs(50)).await;
                completed("factory chunk commit");
            }
            let stop = start + IDLE * 5;
            assert_eq!(flush_deadline(stop), stop - Duration::from_secs(1));
            sleep(Duration::from_millis(49_500)).await;
            completed("factory chunk commit");
            assert!(
                splittable(true, async { panic!("late child send") })
                    .await
                    .is_none()
            );
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_child_with_less_than_one_second_never_sends() {
        solo(IDLE, async {
            sleep(Duration::from_secs(58)).await;
            assert!(
                splittable(true, async { panic!("unexpected send") })
                    .await
                    .is_none()
            );
            assert_eq!(last_step(), "start");
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn two_slow_batches_can_fit_before_progress_and_a_timeout_never_renews_idle() {
        solo(IDLE, async {
            for _ in 0..2 {
                assert!(
                    splittable(false, sleep(Duration::from_secs(25)))
                        .await
                        .is_some()
                );
            }
            assert_eq!(last_step(), "start");
            Ok(())
        })
        .await
        .unwrap();
        solo(IDLE, async {
            assert!(splittable(false, sleep(IDLE)).await.is_none());
            assert_eq!(last_step(), "start");
            Ok(())
        })
        .await
        .unwrap();
        assert!(splittable(false, sleep(IDLE)).await.is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn optional_stalls_leave_admission_time_after_a_failed_read() {
        let start = Instant::now();
        solo(IDLE, async {
            sleep(Duration::from_secs(45)).await;
            let stalled = optional(
                Duration::from_secs(30),
                Duration::from_secs(1),
                std::future::pending::<()>(),
            )
            .await;
            assert!(stalled.is_none());
            assert_eq!(start.elapsed(), Duration::from_secs(59));
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn optional_work_cannot_spend_the_total_reserve() {
        let start = Instant::now();
        solo(IDLE, async {
            for _ in 0..5 {
                sleep(Duration::from_secs(50)).await;
                completed("factory chunk commit");
            }
            let waited = optional(
                Duration::from_secs(120),
                Duration::from_secs(30),
                std::future::pending::<()>(),
            )
            .await;
            assert!(waited.is_none());
            assert_eq!(start.elapsed(), Duration::from_secs(270));
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn a_ready_verdict_wins_a_tie_with_the_idle_deadline() {
        solo(IDLE, async {
            sleep(IDLE).await;
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn progress_buys_time_only_for_the_reporting_gate() {
        let start = Instant::now();
        let slow = solo(IDLE, async {
            for _ in 0..14 {
                sleep(Duration::from_secs(13)).await;
                completed("factory batch");
            }
            Ok(Instant::now() - start)
        });
        let stuck = async {
            let result = solo::<()>(IDLE, std::future::pending()).await;
            assert!(result.unwrap_err().to_string().contains("no progress"));
            assert_eq!(Instant::now() - start, IDLE);
        };
        let (elapsed, ()) = tokio::join!(slow, stuck);
        assert_eq!(elapsed.unwrap(), Duration::from_secs(182));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stall_after_progress_expires_from_the_last_completed_step() {
        let start = Instant::now();
        let error = solo::<()>(IDLE, async {
            sleep(Duration::from_secs(45)).await;
            completed("chain identity");
            std::future::pending().await
        })
        .await
        .unwrap_err();
        assert_eq!(Instant::now() - start, Duration::from_secs(105));
        assert!(error.to_string().contains("chain identity"));
    }

    #[tokio::test(start_paused = true)]
    async fn continuous_progress_cannot_extend_the_total_limit() {
        let start = Instant::now();
        let error = solo::<()>(IDLE, async {
            loop {
                sleep(Duration::from_secs(10)).await;
                completed("factory batch");
            }
        })
        .await
        .unwrap_err();
        assert_eq!(Instant::now() - start, Duration::from_secs(300));
        assert!(error.to_string().contains("total limit"));
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_a_solo_gate_drops_the_work_and_its_progress() {
        let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            solo(IDLE, async {
                completed("first attempt");
                receiver.await?;
                Ok(())
            }),
        )
        .await;
        assert!(result.is_err());
        assert!(sender.is_closed());
        let error = solo::<()>(IDLE, std::future::pending()).await.unwrap_err();
        assert!(error.to_string().contains("last completed: start"));
    }
}
