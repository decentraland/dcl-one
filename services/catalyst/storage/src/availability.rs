//! A single filesystem check shared by readiness, writers and collectors.
//! Slow filesystems can strand a blocking syscall even after caller cancellation.
//! Keep the task until it finishes so retries never stack up behind a stuck mount.

use std::io::{self, Write};
use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use parking_lot::Mutex;
use tokio::time::Instant;

use crate::StorageLayout;

const DEADLINE: Duration = Duration::from_secs(1);
const RECHECK: Duration = Duration::from_millis(250);

struct Flight {
    started: Instant,
    result: Shared<BoxFuture<'static, bool>>,
}

#[derive(Default)]
pub(super) struct Availability(Mutex<Option<Flight>>);

impl Availability {
    pub(super) async fn available(&self, layout: Arc<StorageLayout>) -> bool {
        self.check(move || {
            for tree in [layout.content(), layout.item_files()]
                .into_iter()
                .chain(layout.report_evidence())
            {
                if let Err(error) = probe(&tree.dir) {
                    tracing::warn!(path = %tree.dir.display(), %error, "blob tree unavailable");
                    return false;
                }
            }
            true
        })
        .await
    }

    async fn check(&self, probe: impl FnOnce() -> bool + Send + 'static) -> bool {
        let (started, result) = {
            let mut slot = self.0.lock();
            if slot
                .as_ref()
                .is_some_and(|old| old.started.elapsed() >= RECHECK && old.result.peek().is_some())
            {
                *slot = None;
            }
            let flight = slot.get_or_insert_with(|| {
                let task = tokio::task::spawn_blocking(probe);
                Flight {
                    started: Instant::now(),
                    result: async move { task.await.unwrap_or(false) }.boxed().shared(),
                }
            });
            (flight.started, flight.result.clone())
        };
        // Poll even after timeout so a completed worker can be retired.
        tokio::time::timeout_at(started + DEADLINE, result)
            .await
            .unwrap_or(false)
            && started.elapsed() < DEADLINE
    }
}

fn probe(root: &std::path::Path) -> io::Result<()> {
    let _ = std::fs::read_dir(root)?.next().transpose()?;
    let path = root.join(format!(".storage-probe-{}", uuid::Uuid::new_v4()));
    let mut file = std::fs::File::create_new(&path)?;
    let written = file.write_all(&[1]).and_then(|()| file.sync_all());
    drop(file);
    let removed = std::fs::remove_file(path);
    written.and(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_timed_out_worker_keeps_its_slot_and_cannot_publish_a_late_pass() {
        let guard = Availability::default();
        let (release, paused) = std::sync::mpsc::channel();
        let stalled = guard.check(move || paused.recv_timeout(Duration::from_secs(10)).is_ok());
        assert!(!stalled.await);
        assert!(!guard.check(|| true).await);
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            // A late successful result must be discarded. The next fresh
            // check is deliberately negative and must be the cached verdict.
            loop {
                let started = guard.0.lock().as_ref().unwrap().started;
                assert!(!guard.check(|| false).await);
                if guard.0.lock().as_ref().unwrap().started != started {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(RECHECK).await;
        assert!(guard.check(|| true).await);
    }
}
