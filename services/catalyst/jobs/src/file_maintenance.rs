//! One local job for Explore's cache and publication stores. Each operation
//! owns its deadline while idle and leaves the schedule while it runs.
//! A slow mount cannot queue a second pass or delay a different store.
use std::time::Duration;

use futures::stream::{FuturesUnordered, StreamExt};
use tokio::time::Instant;

use crate::{JobContext, Jobs, catch_panic, instrumentation::PeriodicJob};

#[derive(Default)]
pub struct FileMaintenance {
    work: Vec<Operation>,
}

struct Operation {
    name: &'static str,
    every: Duration,
    run: Box<dyn FnMut() -> crate::JobFuture<String> + Send>,
    metrics: PeriodicJob,
}

impl FileMaintenance {
    /// Register only configured stores. Names also identify the per-operation metrics.
    pub fn register<F, Fut>(&mut self, name: &'static str, every: Duration, mut run: F)
    where
        F: FnMut() -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<String>> + Send + 'static,
    {
        self.work.push(Operation {
            name,
            every,
            run: Box::new(move || Box::pin(run())),
            metrics: PeriodicJob::new(name),
        });
    }

    pub fn spawn(self, jobs: &Jobs) {
        if self.work.is_empty() {
            return;
        }
        let start = Instant::now();
        let immediate = jobs.first_pass_now();
        jobs.spawn("file-maintenance", move |ctx| async move {
            let mut waiting: Vec<_> = self
                .work
                .into_iter()
                .map(|op| {
                    let due = if immediate { start } else { start + op.every };
                    (due, op)
                })
                .collect();
            let mut running = FuturesUnordered::new();
            loop {
                let (index, deadline) = waiting
                    .iter()
                    .enumerate()
                    .min_by_key(|(_, (due, _))| *due)
                    .map(|(i, (due, _))| (i, *due))
                    .unwrap_or((0, start));
                tokio::select! {
                    biased;
                    _ = ctx.cancel.cancelled() => break,
                    Some(op) = running.next(), if !running.is_empty() => {
                        let op: Operation = op;
                        waiting.push((Instant::now() + op.every, op));
                    }
                    _ = tokio::time::sleep_until(deadline), if !waiting.is_empty() => {
                        let (_, op) = waiting.swap_remove(index);
                        running.push(op.pass(ctx.clone()));
                    }
                }
            }
            // The registry's shutdown deadline still bounds outstanding work.
            while running.next().await.is_some() {}
            Ok(())
        });
    }
}

impl Operation {
    async fn pass(mut self, ctx: JobContext) -> Self {
        let started = Instant::now();
        let observation = self.metrics.begin();
        let outcome = catch_panic(async { (self.run)().await }).await;
        let (status, detail) = match outcome {
            Ok(Ok(detail)) => ("success", detail),
            Ok(Err(error)) => ("error", format!("{error:#}")),
            Err(message) => ("panic", message),
        };
        observation.finish(status, started.elapsed());
        let report = format!("{} {status}: {detail}", self.name);
        if status != "success" {
            tracing::warn!(operation = self.name, %status, %detail, "file maintenance failed");
            ctx.error(&report);
        }
        ctx.progress(report);
        ctx.pass_done();
        self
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

    #[tokio::test(start_paused = true)]
    async fn one_job_on_each_replica_keeps_both_cadences_and_skips_empty_plans() {
        let jobs = Jobs::new().with_fleet_jobs(false);
        FileMaintenance::default().spawn(&jobs);
        assert!(jobs.report().is_empty());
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
        assert!(jobs.shutdown(CACHE).await.is_empty());
    }
}
