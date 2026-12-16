//! A solo gate may need several bounded reads before it can admit a walk.
//! Shared gates keep their fixed deadline because peers wait for them.

use std::cell::Cell;
use std::time::Duration;
use tokio::time::{Instant, sleep_until};

#[derive(Clone, Copy)]
struct Progress {
    idle: Duration,
    expires: Instant,
    last: &'static str,
}

tokio::task_local! {
    // Scoped to the gate future, including its inline RPC helpers. No
    // spawned task, peer, or previous invocation can extend this deadline.
    static PROGRESS: Cell<Progress>;
}

/// Report a completed unit of work, never a send, retry or timer tick.
/// Outside a solo gate (including shared walks) this has no effect.
pub(crate) fn completed(step: &'static str) {
    let _ = PROGRESS.try_with(|state| {
        let now = Instant::now();
        let previous = state.get();
        if now < previous.expires {
            state.set(Progress {
                expires: now + previous.idle,
                last: step,
                ..previous
            });
        }
    });
}

pub(crate) async fn solo<T>(
    idle: Duration,
    gate: impl Future<Output = anyhow::Result<T>>,
) -> anyhow::Result<T> {
    let start = Instant::now();
    // Five minutes in production, even if successful reads continue.
    let limit = idle * 5;
    let stop = start + limit;
    let progress = Progress {
        idle,
        expires: start + idle,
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
                _ = sleep_until(wake) => {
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

#[cfg(test)]
pub(crate) fn last_step() -> &'static str {
    PROGRESS.with(|state| state.get().last)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::sleep;

    const IDLE: Duration = Duration::from_secs(60);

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
