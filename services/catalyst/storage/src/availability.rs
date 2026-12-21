//! A single filesystem check shared by readiness, writers and collectors.
//! Slow filesystems can strand a blocking syscall even after caller cancellation.
//! Keep the task until it finishes so retries never stack up behind a stuck mount.

use std::io::{self, Write};
use std::sync::{Arc, Once};
use std::time::Duration;

use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use parking_lot::Mutex;
use tokio::time::Instant;

use crate::StorageLayout;

const DEADLINE: Duration = Duration::from_secs(1);
const RECHECK: Duration = Duration::from_millis(250);

pub(super) const DURATION: dcl_metrics::HistogramFamily<1> = dcl_metrics::HistogramFamily::new(
    "storage_probe_duration_seconds",
    "Time to a shared storage probe verdict, counted once per probe.",
    Some(dcl_metrics::Unit::Seconds),
    &["outcome"],
    &[0.001, 0.005, 0.025, 0.1, 0.25, 0.5, 1.0],
);
pub(super) const AVAILABLE: dcl_metrics::GaugeFamily<0> = dcl_metrics::GaugeFamily::new(
    "storage_available",
    "Whether the latest guarded storage probe passed before its deadline.",
    None,
    &[],
);

struct Flight {
    recorded: Arc<Once>,
    started: Instant,
    result: Shared<BoxFuture<'static, (Instant, bool)>>,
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
        let (started, result, recorded) = {
            let mut slot = self.0.lock();
            if slot.as_ref().is_some_and(|old| {
                old.result
                    .peek()
                    .is_some_and(|(finished, _)| finished.elapsed() >= RECHECK)
            }) {
                *slot = None;
            }
            let flight = slot.get_or_insert_with(|| {
                let started = Instant::now();
                let task = tokio::task::spawn_blocking(move || {
                    let available = probe();
                    (Instant::now(), available)
                });
                Flight {
                    started,
                    recorded: Arc::new(Once::new()),
                    result: async move { task.await.unwrap_or_else(|_| (Instant::now(), false)) }
                        .boxed()
                        .shared(),
                }
            });
            (
                flight.started,
                flight.result.clone(),
                flight.recorded.clone(),
            )
        };
        // Poll even after timeout so a completed worker can be retired.
        let deadline = started + DEADLINE;
        let (finished, available) = tokio::time::timeout_at(deadline, result)
            .await
            .unwrap_or((deadline, false));
        let timed_out = finished >= deadline;
        recorded.call_once(|| {
            let outcome = if timed_out {
                "timeout"
            } else if available {
                "ok"
            } else {
                "error"
            };
            DURATION
                .handle([outcome])
                .record((finished.min(deadline) - started).as_secs_f64());
            // A delayed waiter on a retired flight must never overwrite a
            // newer verdict. A hung probe keeps its zero until recovery.
            let slot = self.0.lock();
            if slot
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(&recorded, &current.recorded))
            {
                AVAILABLE.handle([]).set(f64::from(available && !timed_out));
            }
        });
        available && !timed_out && finished.elapsed() < RECHECK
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
        let recorder = dcl_metrics::Registry::new(&[crate::FAMILIES])
            .and_then(|registry| registry.build_recorder(dcl_metrics::PrometheusBuilder::new()))
            .unwrap();
        let _metrics = dcl_metrics::set_default_local_recorder(&recorder);
        let guard = Availability::default();
        let (release, paused) = std::sync::mpsc::channel();
        let stalled = guard.check(move || paused.recv_timeout(Duration::from_secs(10)).is_ok());
        assert!(!stalled.await);
        assert!(!guard.check(|| true).await);
        let text = recorder.handle().render();
        assert!(text.contains("storage_available 0"), "{text}");
        assert!(
            text.contains(r#"storage_probe_duration_seconds_count{outcome="timeout"} 1"#),
            "{text}"
        );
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
        assert!(recorder.handle().render().contains("storage_available 0"));
        tokio::time::sleep(RECHECK).await;
        assert!(guard.check(|| true).await);
        assert!(recorder.handle().render().contains("storage_available 1"));
    }
}
