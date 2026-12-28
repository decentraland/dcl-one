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

pub(super) const DEFAULT_TIMEOUT: Duration = Duration::from_secs(1);
const RECHECK: Duration = Duration::from_millis(250);
const PERIOD: Duration = Duration::from_secs(2);
const JITTER_MS: u32 = 500;

pub(super) const DURATION: dcl_metrics::HistogramFamily<1> = dcl_metrics::HistogramFamily::new(
    "storage_probe_duration_seconds",
    "Time to a shared storage probe verdict, counted once per probe.",
    Some(dcl_metrics::Unit::Seconds),
    &["outcome"],
    &[
        0.001, 0.005, 0.025, 0.1, 0.25, 0.5, 1.0, 2.0, 3.0, 5.0, 10.0,
    ],
);
pub(super) const TREE_DURATION: dcl_metrics::HistogramFamily<1> = dcl_metrics::HistogramFamily::new(
    "storage_tree_probe_duration_seconds",
    "Completed filesystem checks by tree, including late completions.",
    Some(dcl_metrics::Unit::Seconds),
    &["tree"],
    &[
        0.001, 0.005, 0.025, 0.1, 0.25, 0.5, 1.0, 2.0, 3.0, 5.0, 10.0,
    ],
);
pub(super) const AVAILABLE: dcl_metrics::GaugeFamily<0> = dcl_metrics::GaugeFamily::new(
    "storage_available",
    "Whether the latest guarded storage probe passed before its deadline.",
    None,
    &[],
);

struct Flight {
    recorded: bool,
    started: Instant,
    result: Shared<BoxFuture<'static, (Instant, bool)>>,
}

#[derive(Default)]
struct State {
    flight: Option<Flight>,
    last_pass: Option<Instant>,
    failures: u64,
}

pub(super) struct Availability {
    state: Mutex<State>,
    timeout: Duration,
}

impl Availability {
    pub(super) fn new(timeout: Duration) -> Self {
        Self {
            state: Mutex::default(),
            timeout,
        }
    }

    // A monitor never pins a retired layout's guard while asleep.
    pub(super) fn monitor(self: &Arc<Self>, layout: Arc<StorageLayout>) {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            while let Some(guard) = weak.upgrade() {
                guard.available(layout.clone()).await;
                drop(guard);
                let jitter = uuid::Uuid::new_v4().as_fields().0 % JITTER_MS;
                tokio::time::sleep(PERIOD + Duration::from_millis(jitter.into())).await;
            }
        });
    }

    // HTTP probes can use the last completed sample while the next runs.
    // Mutations always join a fresh flight or reuse at most RECHECK.
    pub(super) fn recent_pass(&self) -> bool {
        let state = self.state.lock();
        self.usable(&state)
            && state.last_pass.is_some_and(|at| {
                at.elapsed() < PERIOD + Duration::from_millis(JITTER_MS.into()) + self.timeout
            })
    }

    fn usable(&self, state: &State) -> bool {
        state.last_pass.is_some()
            && !state
                .flight
                .as_ref()
                .is_some_and(|f| !f.recorded && f.started.elapsed() >= self.timeout)
    }

    // A CLI collector has no monitor. Waiting for a store lock can outlast
    // the routing TTL without invalidating a successful admission.
    pub(super) fn batch_valid(&self, failures: u64) -> bool {
        let state = self.state.lock();
        state.failures == failures && self.usable(&state)
    }

    // A blob I/O error warrants another check even inside RECHECK. Leave
    // pending probes and negative results alone so callers cannot pile up.
    pub(super) fn forget_success(&self) {
        let mut state = self.state.lock();
        if state.last_pass.is_some() && state.flight.as_ref().is_some_and(|f| f.recorded) {
            state.flight = None;
        }
    }

    pub(super) fn failures(&self) -> u64 {
        self.state.lock().failures
    }

    pub(super) async fn available(&self, layout: Arc<StorageLayout>) -> bool {
        self.check(move || {
            for (name, tree) in [
                ("content", layout.content()),
                ("item-files", layout.item_files()),
            ]
            .into_iter()
            .chain(
                layout
                    .report_evidence()
                    .map(|tree| ("report-evidence", tree)),
            ) {
                let start = Instant::now();
                let result = probe(&tree.dir);
                TREE_DURATION
                    .handle([name])
                    .record(start.elapsed().as_secs_f64());
                if let Err(error) = result {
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
            let mut state = self.state.lock();
            let slot = &mut state.flight;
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
                    recorded: false,
                    result: async move { task.await.unwrap_or_else(|_| (Instant::now(), false)) }
                        .boxed()
                        .shared(),
                }
            });
            (flight.started, flight.result.clone())
        };
        // Poll even after timeout so a completed worker can be retired.
        let deadline = started + self.timeout;
        let (finished, available) = tokio::time::timeout_at(deadline, result)
            .await
            .unwrap_or((deadline, false));
        let timed_out = finished >= deadline;
        let mut state = self.state.lock();
        // Retired results cannot restore readiness or admit a mutation.
        let Some(flight) = state
            .flight
            .as_mut()
            .filter(|flight| flight.started == started)
        else {
            return false;
        };
        if !flight.recorded {
            flight.recorded = true;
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
            let pass = available && !timed_out;
            state.last_pass = pass.then_some(finished);
            if !pass {
                state.failures += 1;
            }
            AVAILABLE.handle([]).set(f64::from(pass));
        }
        available && !timed_out && state.last_pass == Some(finished) && finished.elapsed() < RECHECK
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

    #[tokio::test(start_paused = true)]
    async fn routing_does_not_extend_a_mutation_pass_and_never_serves_an_expired_snapshot() {
        let guard = Availability::new(Duration::from_millis(100));
        assert!(!guard.recent_pass());
        assert!(guard.check(|| true).await);
        tokio::time::sleep(RECHECK).await;
        assert!(guard.recent_pass());
        assert!(!guard.check(|| false).await);
        assert!(!guard.recent_pass());
        assert_eq!(guard.failures(), 1);
        tokio::time::sleep(RECHECK).await;
        assert!(guard.check(|| true).await);
        guard.state.lock().last_pass = Some(Instant::now() - Duration::from_secs(4));
        assert!(!guard.recent_pass());
        assert!(
            guard.batch_valid(1),
            "an admitted CLI batch survives TTL expiry"
        );
        assert!(
            !guard.batch_valid(0),
            "a recovered fault still revokes older batches"
        );
        guard.forget_success();
        assert!(!guard.check(|| false).await);
        assert!(!guard.batch_valid(1));
    }

    #[tokio::test]
    async fn a_timed_out_worker_keeps_its_slot_and_cannot_publish_a_late_pass() {
        let recorder = dcl_metrics::Registry::new(&[crate::FAMILIES])
            .and_then(|registry| registry.build_recorder(dcl_metrics::PrometheusBuilder::new()))
            .unwrap();
        let _metrics = dcl_metrics::set_default_local_recorder(&recorder);
        let guard = Availability::new(DEFAULT_TIMEOUT);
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
                let started = guard.state.lock().flight.as_ref().unwrap().started;
                assert!(!guard.check(|| false).await);
                if guard.state.lock().flight.as_ref().unwrap().started != started {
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
