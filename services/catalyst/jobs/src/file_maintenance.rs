//! One dispatcher per server for local caches and leased shared stores.
//! Each operation retains its own deadline, failure history and lease.
use std::time::Duration;

use crate::dispatch::Scope;
use crate::{JobBody, JobContext, Jobs, PeriodicCfg, boxed_body, fixed_periodic_body};

pub(super) const NAME: &str = "file-maintenance";

/// Failed passes in a row before another process gets a turn: the fault may be
/// this one's mount.
const HANDOFF_AFTER: u32 = 3;

/// Spread the first Content and Worlds walks on acquisition. Keep the
/// configured cadence and limit the extra delay for short custom intervals.
pub fn partial_upload_schedule(interval: Duration) -> PeriodicCfg {
    PeriodicCfg::every(interval).with_jitter((interval / 10).min(Duration::from_secs(15)))
}

fn shared(mut cfg: PeriodicCfg) -> PeriodicCfg {
    cfg.handoff_after = Some(HANDOFF_AFTER);
    cfg
}

#[derive(Default)]
pub struct FileMaintenance {
    work: Vec<Operation>,
}

struct Operation {
    name: &'static str,
    cfg: PeriodicCfg,
    scope: Scope,
    run: JobBody<String>,
}

impl Jobs {
    /// Register a fleet sweep before calling [`FileMaintenance::spawn`].
    /// Keep its existing lease name for rolling upgrades.
    pub fn register_file_sweep<F, Fut>(&self, name: &'static str, cfg: PeriodicCfg, run: F)
    where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let pass = fixed_periodic_body(cfg.interval, run);
        self.register_route(&self.files, Scope::Fleet, name.into(), shared(cfg), pass);
    }

    /// A successful walk can choose the next delay from durable store state.
    pub fn register_file_sweep_with_delay<F, Fut>(
        &self,
        name: &'static str,
        cfg: PeriodicCfg,
        run: F,
    ) where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<Duration>> + Send + 'static,
    {
        let pass = boxed_body(run);
        self.register_route(&self.files, Scope::Fleet, name.into(), shared(cfg), pass);
    }
}

impl FileMaintenance {
    /// Disposable caches belong to the serving process, including API-only nodes.
    pub fn register<F, Fut>(&mut self, name: &'static str, every: Duration, mut run: F)
    where
        F: FnMut() -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<String>> + Send + 'static,
    {
        self.work.push(Operation {
            name,
            cfg: PeriodicCfg::every(every).after_first_interval(),
            scope: Scope::Local,
            run: boxed_body(move |_| run()),
        });
    }

    /// The operation name identifies one shared resource in the lease namespace.
    pub fn register_shared<F, Fut>(&mut self, name: &'static str, every: Duration, run: F)
    where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<String>> + Send + 'static,
    {
        self.work.push(Operation {
            name,
            cfg: shared(PeriodicCfg::every(every)),
            scope: Scope::Fleet,
            run: boxed_body(run),
        });
    }

    /// A database-only operation that API replicas can also own.
    /// With leases disabled every configured process, including an API-only
    /// replica, runs on startup and after each interval. The operation must
    /// tolerate concurrent passes without fencing.
    pub fn register_shared_on_any_replica<F, Fut>(
        &mut self,
        name: &'static str,
        every: Duration,
        run: F,
    ) where
        F: FnMut(JobContext) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<String>> + Send + 'static,
    {
        self.work.push(Operation {
            name,
            cfg: PeriodicCfg::every(every),
            scope: Scope::AnyReplica,
            run: boxed_body(run),
        });
    }

    /// Start both the collected operations and sweeps registered directly on Jobs.
    pub fn spawn(self, jobs: &Jobs) {
        for Operation {
            name,
            cfg,
            scope,
            mut run,
        } in self.work
        {
            let interval = cfg.interval;
            let body = boxed_body(move |ctx: JobContext| {
                let fut = run(ctx.clone());
                async move {
                    ctx.progress(fut.await?);
                    Ok(interval)
                }
            });
            jobs.register_route(&jobs.files, scope, name.into(), cfg, body);
        }
        // Seal registration on every replica, including those with no eligible work.
        jobs.files.lock().report_operations();
        jobs.start_dispatcher(NAME, &jobs.files);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use tokio::sync::Notify;
    use tokio::time::advance;

    use super::*;

    const CACHE: Duration = Duration::from_secs(600);
    const HOUR: Duration = Duration::from_secs(3600);

    async fn tick(duration: Duration) {
        advance(duration).await;
        tokio::task::yield_now().await;
    }

    #[test]
    fn partial_upload_jitter_is_bounded_and_leaves_cadence_unchanged() {
        for (seconds, maximum) in [(10, 1), (300, 15), (3600, 15)] {
            let interval = Duration::from_secs(seconds);
            let cfg = partial_upload_schedule(interval);
            assert_eq!(cfg.interval, interval);
            assert_eq!(cfg.jitter, Duration::from_secs(maximum));
            assert!(cfg.first_delay("partial") <= cfg.jitter);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn registered_sweeps_share_one_task_and_keep_independent_delays() {
        let jobs = Jobs::new();
        let cfg = PeriodicCfg::every(HOUR);
        jobs.register_file_sweep_with_delay("adaptive", cfg.clone(), |_| async { Ok(CACHE) });
        jobs.register_file_sweep("hourly", cfg.after_first_interval(), |_| async { Ok(()) });
        FileMaintenance::default().spawn(&jobs);
        tick(Duration::ZERO).await;
        let passes = || {
            jobs.file_maintenance_reports()
                .iter()
                .map(|r| r.passes)
                .collect::<Vec<_>>()
        };
        assert_eq!(jobs.report().len(), 1);
        assert_eq!(jobs.report()[0].name, NAME);
        assert_eq!(passes(), [1, 0]);
        tick(CACHE).await;
        assert_eq!(passes(), [2, 0]);
        tick(HOUR - CACHE).await;
        assert_eq!(passes(), [3, 1]);
        assert!(jobs.shutdown(CACHE).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn api_only_maintains_local_and_database_work_but_skips_shared_files() {
        let jobs = Jobs::new().with_fleet_jobs(false).with_first_pass_now(true);
        let mut files = FileMaintenance::default();
        files.register("cache", CACHE, || async { Ok("local".into()) });
        files.register_shared("staging", HOUR, |_| async { panic!("ineligible") });
        files.register_shared_on_any_replica("rows", HOUR, |ctx| async move {
            assert!(ctx.fence().is_none());
            Ok("swept".into())
        });
        files.spawn(&jobs);
        tick(Duration::ZERO).await;
        let reports = jobs.file_maintenance_reports();
        let report = |name: &str| reports.iter().find(|r| r.name == name).unwrap();
        assert_eq!(report("cache").progress.as_deref(), Some("local"));
        assert!(!report("cache").fleet_wide);
        assert_eq!(report("staging").state, crate::JobState::StoodDown);
        assert!(report("staging").fleet_wide);
        assert!(report("rows").fleet_wide);
        assert_eq!(report("rows").progress.as_deref(), Some("swept"));
        assert_eq!(jobs.report()[0].passes, 2);
        assert!(jobs.shutdown(CACHE).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn row_only_api_replicas_without_leases_each_sweep_on_start_and_hourly() {
        let replicas = [
            Jobs::new().with_fleet_jobs(false),
            Jobs::new().with_fleet_jobs(false),
        ];
        for jobs in &replicas {
            let mut files = FileMaintenance::default();
            files.register_shared_on_any_replica("rows", HOUR, |ctx| async move {
                assert!(ctx.fence().is_none());
                Ok("done".into())
            });
            files.spawn(jobs);
        }
        for (elapsed, expected) in [(Duration::ZERO, 1), (HOUR - CACHE, 1), (CACHE, 2)] {
            tick(elapsed).await;
            for jobs in &replicas {
                let report = jobs
                    .file_maintenance_reports()
                    .into_iter()
                    .find(|r| r.name == "rows")
                    .unwrap();
                assert_eq!(report.passes, expected);
                assert!(report.fleet_wide);
            }
        }
        for jobs in replicas {
            assert!(jobs.shutdown(CACHE).await.is_empty());
        }
    }

    #[tokio::test]
    async fn two_replicas_maintain_both_local_caches_and_transfer_each_shared_lease() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let settings = crate::LeaseSettings {
            namespace: format!("files-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(50),
            ..Default::default()
        };
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let start = |replica| {
            let jobs = Jobs::with_leases(pool.clone(), settings.clone()).with_first_pass_now(true);
            let mut files = FileMaintenance::default();
            let local = tx.clone();
            files.register("cache", CACHE, move || {
                local.send((replica, "cache")).unwrap();
                async { Ok("local".into()) }
            });
            for name in ["bundles", "imposters", "tombstones"] {
                let tx = tx.clone();
                files.register_shared(name, HOUR, move |ctx| {
                    assert!(ctx.fence().is_some());
                    tx.send((replica, name)).unwrap();
                    async { Ok("shared".into()) }
                });
            }
            files.spawn(&jobs);
            jobs
        };
        tokio::time::timeout(Duration::from_secs(15), async {
            let owner = start(1);
            for _ in 0..4 {
                assert_eq!(rx.recv().await.unwrap().0, 1);
            }
            let standby = start(2);
            assert_eq!(rx.recv().await.unwrap(), (2, "cache"));
            tokio::time::sleep(Duration::from_millis(250)).await;
            assert!(rx.try_recv().is_err());
            assert_eq!(
                standby
                    .file_maintenance_reports()
                    .iter()
                    .filter(|r| r.state == crate::JobState::Standby)
                    .count(),
                3
            );
            assert!(owner.shutdown(Duration::from_secs(3)).await.is_empty());
            let mut acquired = Vec::new();
            for _ in 0..3 {
                acquired.push(rx.recv().await.unwrap());
            }
            acquired.sort();
            assert_eq!(
                acquired,
                [(2, "bundles"), (2, "imposters"), (2, "tombstones")]
            );
            assert!(standby.shutdown(Duration::from_secs(3)).await.is_empty());
        })
        .await
        .unwrap();
    }

    #[tokio::test(start_paused = true)]
    #[should_panic(expected = "dispatcher already started")]
    async fn empty_plans_spawn_no_task_and_reject_late_registration() {
        let jobs = Jobs::new();
        FileMaintenance::default().spawn(&jobs);
        assert!(jobs.report().is_empty());
        jobs.register_file_sweep("late", PeriodicCfg::every(CACHE), |_| async { Ok(()) });
    }

    #[tokio::test]
    async fn api_only_reports_all_fleet_sweeps_as_stood_down() {
        let jobs = Jobs::new().with_fleet_jobs(false);
        jobs.register_file_sweep_with_delay(
            "storage-staging-sweep",
            PeriodicCfg::every(HOUR),
            |_| async { panic!("ineligible") },
        );
        for name in [
            "content-partial-uploads-cleanup",
            "community-content-gc",
            "ab-cdn-holding-sweep",
            "worlds-partial-upload-cleanup",
        ] {
            jobs.register_file_sweep(name, PeriodicCfg::every(HOUR), |_| async {
                panic!("ineligible")
            });
        }
        FileMaintenance::default().spawn(&jobs);
        assert!(jobs.report().is_empty());
        let reports = jobs.file_maintenance_reports();
        assert_eq!(reports.len(), 5);
        assert!(
            reports
                .iter()
                .all(|r| r.fleet_wide && r.state == crate::JobState::StoodDown)
        );
    }

    #[tokio::test]
    async fn a_shared_sweep_that_keeps_failing_gives_its_lease_to_another_process() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let settings = crate::LeaseSettings {
            namespace: format!("files-{}", uuid::Uuid::new_v4()),
            ..Default::default()
        };
        let jobs = Jobs::with_leases(pool.clone(), settings.clone());
        let (tx, mut passes) = tokio::sync::mpsc::unbounded_channel();
        jobs.register_file_sweep(
            "failing-file-sweep",
            PeriodicCfg::every(Duration::from_millis(20)),
            move |ctx| {
                let _ = tx.send(ctx.lease().unwrap().acquisition());
                async { anyhow::bail!("this mount is gone") }
            },
        );
        FileMaintenance::default().spawn(&jobs);
        let first = tokio::time::timeout(Duration::from_secs(10), passes.recv())
            .await
            .expect("a first pass")
            .unwrap();
        let peer = Arc::new(crate::Leases::new(pool, settings));
        let taken = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(taken) = peer.try_acquire("failing-file-sweep").await.unwrap() {
                    break taken;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the lease is handed over");
        for _ in 1..3 {
            assert_eq!(passes.recv().await, Some(first), "two failures keep it");
        }
        assert!(passes.is_empty(), "the third failure gives it back");
        taken.release().await;
        assert!(jobs.shutdown(Duration::from_secs(3)).await.is_empty());
    }

    /// No peer took the lease, so the sweep that yielded it is the next holder.
    #[tokio::test]
    async fn a_failed_sweep_that_takes_its_lease_back_runs_without_the_first_delay() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let settings = crate::LeaseSettings {
            namespace: format!("files-{}", uuid::Uuid::new_v4()),
            poll: Duration::from_millis(50),
            ..Default::default()
        };
        let interval = Duration::from_secs(2);
        let jobs = Jobs::with_leases(pool, settings.clone());
        let (tx, mut passes) = tokio::sync::mpsc::unbounded_channel();
        jobs.register_file_sweep(
            "delayed-failing-sweep",
            PeriodicCfg::every(interval).after_first_interval(),
            move |ctx| {
                let _ = tx.send((
                    ctx.lease().unwrap().acquisition(),
                    tokio::time::Instant::now(),
                ));
                async { anyhow::bail!("this mount is gone") }
            },
        );
        FileMaintenance::default().spawn(&jobs);
        let mut seen = Vec::new();
        for _ in 0..4 {
            let pass = tokio::time::timeout(Duration::from_secs(60), passes.recv())
                .await
                .expect("a pass");
            seen.push(pass.unwrap());
        }
        assert_ne!(seen[2].0, seen[3].0, "the third failure gave the lease up");
        assert!(settings.handoff_wait(3) < interval);
        let took = seen[3].1 - seen[2].1;
        assert!(took >= interval && took < 2 * interval, "{took:?}");
        assert!(jobs.shutdown(Duration::from_secs(3)).await.is_empty());
    }

    #[tokio::test]
    async fn delayed_file_sweep_waits_for_first_interval_with_a_real_lease() {
        let Some(pool) = catalyst_db::scratch::pool(4).await else {
            return;
        };
        let settings = crate::LeaseSettings {
            namespace: format!("files-{}", uuid::Uuid::new_v4()),
            ..Default::default()
        };
        let jobs = Jobs::with_leases(pool, settings);
        let interval = Duration::from_millis(250);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        jobs.register_file_sweep(
            "delayed-file-sweep",
            PeriodicCfg::every(interval).after_first_interval(),
            move |ctx| {
                let tx = tx.clone();
                async move {
                    assert!(ctx.fence().is_some());
                    tx.send(tokio::time::Instant::now()).unwrap();
                    Ok(())
                }
            },
        );
        let started = tokio::time::Instant::now();
        FileMaintenance::default().spawn(&jobs);
        let first = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(first.duration_since(started) >= interval);
        assert!(jobs.shutdown(Duration::from_secs(3)).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn one_job_on_each_replica_keeps_both_cadences() {
        let jobs = Jobs::new().with_fleet_jobs(false);
        let mut files = FileMaintenance::default();
        let cache = Arc::new(AtomicUsize::new(0));
        let staging = Arc::new(AtomicUsize::new(0));
        for (name, every, calls) in [
            ("cache", CACHE, cache.clone()),
            ("staging", HOUR, staging.clone()),
        ] {
            files.register(name, every, move || {
                calls.fetch_add(1, SeqCst);
                async { Ok("done".into()) }
            });
        }
        files.spawn(&jobs);
        tokio::task::yield_now().await;
        assert_eq!(jobs.report().len(), 1);
        assert!(!jobs.report()[0].fleet_wide);
        assert_eq!(jobs.report()[0].passes, 0);
        for n in 1..=7 {
            tick(CACHE).await;
            assert_eq!(cache.load(SeqCst), n);
            assert_eq!(staging.load(SeqCst), n / 6);
        }
        assert!(jobs.shutdown(CACHE).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn unleased_shared_cleanup_runs_on_start_and_then_hourly() {
        let jobs = Jobs::new();
        let mut files = FileMaintenance::default();
        files.register_shared("staging", HOUR, |ctx| async move {
            assert!(ctx.fence().is_none());
            Ok("swept".into())
        });
        files.spawn(&jobs);
        tick(Duration::ZERO).await;
        assert_eq!(jobs.report()[0].passes, 1);
        tick(HOUR - CACHE).await;
        assert_eq!(jobs.report()[0].passes, 1);
        tick(CACHE).await;
        assert_eq!(jobs.report()[0].passes, 2);
        assert!(jobs.shutdown(CACHE).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_a_shared_sweep_does_not_report_a_completed_pass() {
        let jobs = Jobs::new();
        let mut files = FileMaintenance::default();
        let started = Arc::new(Notify::new());
        let signal = started.clone();
        files.register_shared("tombstones", HOUR, move |ctx| {
            let signal = signal.clone();
            async move {
                signal.notify_one();
                ctx.cancel.cancelled().await;
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted).into())
            }
        });
        files.spawn(&jobs);
        started.notified().await;
        assert!(jobs.shutdown(CACHE).await.is_empty());
        let report = jobs
            .file_maintenance_reports()
            .into_iter()
            .find(|r| r.name == "tombstones")
            .unwrap();
        assert_eq!(report.passes, 0);
        assert!(report.last_error.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_mount_does_not_overlap_or_block_peers_and_drains_at_shutdown() {
        let jobs = Jobs::new().with_first_pass_now(true);
        let mut files = FileMaintenance::default();
        let gate = Arc::new(Notify::new());
        let busy = Arc::new(AtomicUsize::new(0));
        let (release, starts) = (gate.clone(), busy.clone());
        files.register("slow", CACHE, move || {
            starts.fetch_add(1, SeqCst);
            let gate = release.clone();
            async move {
                gate.notified().await;
                Ok("drained".into())
            }
        });
        files.register("healthy", HOUR, || async { Ok("done".into()) });
        files.spawn(&jobs);
        tick(Duration::ZERO).await;
        tick(HOUR).await;
        assert_eq!(busy.load(SeqCst), 1);
        assert_eq!(jobs.report()[0].passes, 2);
        jobs.root_token().cancel();
        tick(HOUR).await;
        assert_eq!(jobs.report()[0].passes, 2);
        gate.notify_one();
        tokio::task::yield_now().await;
        assert_eq!(jobs.report()[0].passes, 3);
        assert!(jobs.shutdown(CACHE).await.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn failure_and_panic_are_reported_and_the_next_pass_can_succeed() {
        let jobs = Jobs::new().with_first_pass_now(true);
        let mut files = FileMaintenance::default();
        let mut attempts = 0;
        files.register("unreliable", CACHE, move || {
            attempts += 1;
            let pass = attempts;
            async move {
                match pass {
                    1 => anyhow::bail!("failed sweep"),
                    2 => panic!("broken mount"),
                    _ => Ok("recovered".to_owned()),
                }
            }
        });
        files.register("other", CACHE, || async { Ok("done".into()) });
        files.spawn(&jobs);
        tick(Duration::ZERO).await;
        assert!(
            jobs.report()[0]
                .last_error
                .as_ref()
                .unwrap()
                .contains("failed sweep")
        );
        tick(CACHE).await;
        assert!(
            jobs.report()[0]
                .last_error
                .as_ref()
                .unwrap()
                .contains("broken mount")
        );
        tick(CACHE).await;
        assert_eq!(jobs.report()[0].passes, 6);
        assert!(jobs.report()[0].last_error.is_none());
        assert!(jobs.shutdown(CACHE).await.is_empty());
    }
}
