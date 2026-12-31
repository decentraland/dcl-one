//! One event loop per network. A domain supplies the work and decides
//! what a completion means for its checkpoints, retry policy and readers.

use futures::FutureExt;
use tokio::task::{Id, JoinError, JoinSet};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::schedule::{Phase, Slot};

pub type SlotFor<D> = Slot<
    <D as NetworkDriver>::Acquisition,
    <D as NetworkDriver>::Checkpoint,
    <D as NetworkDriver>::Budget,
>;

/// The lease reports loss independently of the driver's state.
pub trait Lease {
    fn lost(&self) -> &CancellationToken;
}

/// The driver binds a fixed, ordered list of projections to one network.
/// Drivers use the shared schedule::Slot model. Checkpoint and Budget
/// describe the grouping proof and remaining fallback allowance in each slot.
/// A task may own several slots. The driver records their IDs at dispatch
/// so it can recover them even if the task panics.
pub trait NetworkDriver: Sized + Send {
    type Acquisition: Lease + Send;
    type Checkpoint: Send;
    type Budget: Send;
    type Done: Send + 'static;

    fn projection_count(&self) -> usize;
    /// Optional edge-triggered scheduling. Hints carry no targets or lease authority.
    fn signal(&self) -> Option<std::sync::Arc<tokio::sync::Notify>> {
        None
    }
    fn on_signal(&mut self, _slots: &[SlotFor<Self>]) {}
    fn early_deadline(&self) -> Option<Instant> {
        None
    }
    fn start_early(&mut self, _slots: &mut [SlotFor<Self>], _tasks: &mut JoinSet<Self::Done>) {}
    /// Work started by dispatch or settle observes the loop's shutdown token.
    /// Lease requests may finish during shutdown so the driver can release
    /// any acquired lock. Return a stable token for the driver's lifetime.
    fn shutdown(&self) -> &CancellationToken;
    /// Remove the cancelled acquisition before returning.
    fn expire(&mut self, index: usize, slot: &mut SlotFor<Self>, now: Instant);

    /// Start acquisition, dispatch work or postpone the slot. Mark every
    /// participant busy before returning so a companion cannot run twice.
    /// An idle slot must be due in the future unless it just acquired a
    /// lease synchronously and can immediately start its first pass.
    fn dispatch(
        &mut self,
        index: usize,
        slots: &mut [SlotFor<Self>],
        tasks: &mut JoinSet<Self::Done>,
        now: Instant,
    );
    fn progress(&self, slots: &[SlotFor<Self>], standby: bool);

    /// Collect the task even during shutdown. In that case release any new
    /// acquisition and skip follow-up work such as closing a shared pass.
    fn settle(
        &mut self,
        slots: &mut [SlotFor<Self>],
        tasks: &mut JoinSet<Self::Done>,
        done: Result<(Id, Self::Done), JoinError>,
        stopping: bool,
    ) -> impl Future<Output = ()> + Send;
    fn release(&mut self, acquisition: Self::Acquisition) -> impl Future<Output = ()> + Send;
}

// A pending first request alone cannot establish standby.
fn in_standby<A, C, B>(slots: &[Slot<A, C, B>]) -> bool {
    !slots.iter().any(|s| s.acquisition.is_some()) && slots.iter().any(|s| s.stood_by)
}

/// Start all slots together. Each driver applies its own jitter after
/// acquiring a lease. Drain pending acquisitions before releasing leases.
pub async fn run<D: NetworkDriver>(mut driver: D) {
    let stop = driver.shutdown().clone();
    let signal = driver.signal();
    let start = Instant::now();
    let mut slots: Vec<SlotFor<D>> = (0..driver.projection_count())
        .map(|_| Slot::new(start))
        .collect();
    let mut tasks = JoinSet::new();
    while !stop.is_cancelled() {
        for i in 0..slots.len() {
            if stop.is_cancelled() {
                break;
            }
            let slot = &mut slots[i];
            if slot.phase != Phase::Idle {
                continue;
            }
            let now = Instant::now();
            if slot
                .acquisition
                .as_ref()
                .is_some_and(|a| a.lost().is_cancelled())
            {
                driver.expire(i, slot, now);
                assert!(slot.acquisition.is_none(), "expired acquisition retained");
            }
            if now >= slot.due {
                let acquiring = slot.acquisition.is_none();
                driver.dispatch(i, &mut slots, &mut tasks, now);
                let slot = &slots[i];
                assert!(
                    slot.phase != Phase::Idle
                        || slot.due > now
                        || (acquiring && slot.acquisition.is_some()),
                    "dispatch made no progress"
                );
            }
        }

        driver.progress(&slots, in_standby(&slots));
        let idle = slots.iter().filter(|s| s.phase == Phase::Idle);
        let next = idle.clone().map(|s| s.due).min();
        let leases: Vec<_> = idle
            .filter_map(|s| s.acquisition.as_ref())
            .map(|a| a.lost().clone())
            .collect();
        let early = driver.early_deadline();
        tokio::select! {
            biased;
            _ = stop.cancelled() => break,
            Some(done) = tasks.join_next_with_id(), if !tasks.is_empty() => {
                // Make already completed peers visible to the same dispatch
                // scan. Snapshot before settling so follow-up tasks cannot
                // extend the drain and hold up a due slot.
                let mut ready = Vec::new();
                while let Some(other) = tasks.try_join_next_with_id() {
                    ready.push(other);
                }
                for result in std::iter::once(done).chain(ready) {
                    driver.settle(&mut slots, &mut tasks, result, stop.is_cancelled()).await;
                }
            }
            _ = any_cancelled(leases) => {}
            _ = sleep_until(next) => {}
            _ = sleep_until(early), if early.is_some() => driver.start_early(&mut slots,&mut tasks),
            _ = async { if let Some(s) = &signal { s.notified().await } }, if signal.is_some() => {
                driver.on_signal(&slots);
            }
        }
    }
    // In-flight lease requests must finish so their locks can be released.
    while let Some(done) = tasks.join_next_with_id().await {
        driver.settle(&mut slots, &mut tasks, done, true).await;
    }
    for slot in slots {
        if let Some(acquisition) = slot.acquisition {
            driver.release(acquisition).await;
        }
    }
}

async fn sleep_until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// Return when any supplied token is cancelled. An empty set waits forever.
pub async fn any_cancelled(tokens: Vec<CancellationToken>) {
    if tokens.is_empty() {
        return std::future::pending().await;
    }
    futures::future::select_all(tokens.iter().map(|t| t.cancelled().boxed())).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::time::Duration;
    use tokio::sync::mpsc;

    #[test]
    fn standby_requires_a_negative_lease_reply_and_no_owned_slot() {
        let mut slots: [Slot<(), (), ()>; 2] = std::array::from_fn(|_| Slot::new(Instant::now()));
        slots[0].phase = Phase::Requesting;
        assert!(!in_standby(&slots));
        slots[1].stood_by = true;
        assert!(in_standby(&slots));
        slots[0].phase = Phase::Idle;
        slots[0].acquisition = Some(());
        assert!(!in_standby(&slots));
    }

    // Slot zero starts a two-member pass. Slot two holds an idle lease
    // whose cancellation must interrupt its hour-long polling interval.
    struct Driver {
        events: mpsc::UnboundedSender<&'static str>,
        stop: CancellationToken,
        idle: CancellationToken,
        finish: CancellationToken,
        fault: Option<Fault>,
        panic_once: bool,
        crashing: Option<Id>,
    }

    impl Lease for CancellationToken {
        fn lost(&self) -> &CancellationToken {
            self
        }
    }

    impl NetworkDriver for Driver {
        type Acquisition = CancellationToken;
        type Checkpoint = ();
        type Budget = ();
        type Done = ();

        fn projection_count(&self) -> usize {
            3
        }

        fn shutdown(&self) -> &CancellationToken {
            &self.stop
        }

        fn expire(&mut self, i: usize, slot: &mut SlotFor<Self>, now: Instant) {
            assert_eq!(i, 2);
            if matches!(self.fault, Some(Fault::RetainLease)) {
                return;
            }
            slot.lose_lease(now + Duration::from_secs(3600));
            self.events.send("expired").unwrap();
        }

        fn dispatch(
            &mut self,
            i: usize,
            slots: &mut [SlotFor<Self>],
            tasks: &mut JoinSet<()>,
            now: Instant,
        ) {
            if matches!(self.fault, Some(Fault::StopDuringRequest)) {
                assert_eq!(i, 0, "shutdown must interrupt the scan");
                slots[i].phase = Phase::Requesting;
                tasks.spawn(self.finish.clone().cancelled_owned());
                self.stop.cancel();
                return;
            }
            if matches!(self.fault, Some(Fault::NoDispatch)) {
                return;
            }
            if let Some(Fault::ReadyTogether { requests, .. }) = &mut self.fault {
                if i == 2 {
                    slots[i].phase = Phase::Requesting;
                    tasks.spawn(self.finish.clone().cancelled_owned());
                    return;
                }
                if slots[i].acquisition.is_none() {
                    slots[i].phase = Phase::Requesting;
                    let events = self.events.clone();
                    let task = tasks.spawn(async move { events.send("complete").unwrap() });
                    requests.insert(task.id(), i);
                    return;
                }
                assert_eq!(i, 0);
                assert!(slots[1].can_join(&(), now, |lease| !lease.is_cancelled()));
            }
            match i {
                0 => {
                    for slot in &mut slots[..2] {
                        slot.phase = Phase::Running;
                        slot.acquisition = Some(CancellationToken::new());
                    }
                    if std::mem::take(&mut self.panic_once) {
                        self.crashing = Some(tasks.spawn(async { panic!("failed group") }).id());
                    } else {
                        tasks.spawn(self.finish.clone().cancelled_owned());
                        self.events.send("running").unwrap();
                    }
                }
                2 => {
                    if slots[i].acquisition.is_none() {
                        // Synchronous acquisition with zero first delay must
                        // dispatch the newly owned slot without advancing time.
                        slots[i].acquisition = Some(self.idle.clone());
                        return;
                    }
                    slots[i].due = now + Duration::from_secs(3600);
                    self.events.send("ready").unwrap();
                }
                _ => panic!("a group member was dispatched twice"),
            }
        }

        fn progress(&self, _: &[SlotFor<Self>], standby: bool) {
            assert!(!standby);
        }

        async fn settle(
            &mut self,
            slots: &mut [SlotFor<Self>],
            _: &mut JoinSet<()>,
            result: Result<(Id, ()), JoinError>,
            stopping: bool,
        ) {
            if let Some(id) = self.crashing.take() {
                let error = result.unwrap_err();
                assert!(error.is_panic() && !stopping);
                assert_eq!(error.id(), id);
                for slot in &mut slots[..2] {
                    assert!(slot.phase == Phase::Running);
                    slot.phase = Phase::Idle;
                    slot.due = Instant::now();
                }
                self.events.send("recovered").unwrap();
                return;
            }
            let (id, ()) = result.unwrap();
            if let Some(Fault::ReadyTogether {
                requests,
                stop_after_first,
            }) = &mut self.fault
                && let Some(i) = requests.remove(&id)
            {
                let slot = &mut slots[i];
                assert!(slot.phase == Phase::Requesting);
                slot.phase = Phase::Idle;
                slot.acquisition = Some(CancellationToken::new());
                slot.checkpoint = Some(());
                slot.due = Instant::now();
                self.events
                    .send(if stopping { "stopping" } else { "settled" })
                    .unwrap();
                if *stop_after_first {
                    self.stop.cancel();
                }
                return;
            }
            assert!(stopping);
            if matches!(self.fault, Some(Fault::StopDuringRequest)) {
                assert!(slots[0].phase == Phase::Requesting);
                slots[0].acquisition = Some(CancellationToken::new());
            }
            self.events.send("drained").unwrap();
        }

        async fn release(&mut self, a: CancellationToken) {
            assert!(!a.is_cancelled());
            self.events.send("released").unwrap();
        }
    }

    enum Fault {
        StopDuringRequest,
        NoDispatch,
        RetainLease,
        ReadyTogether {
            requests: HashMap<Id, usize>,
            stop_after_first: bool,
        },
    }

    async fn run_faulty(fault: Fault) {
        let (events, _rx) = mpsc::unbounded_channel();
        let idle = CancellationToken::new();
        idle.cancel();
        let mut driver = std::pin::pin!(run(Driver {
            events,
            idle,
            stop: CancellationToken::new(),
            finish: CancellationToken::new(),
            fault: Some(fault),
            panic_once: false,
            crashing: None,
        }));
        for _ in 0..2 {
            let _ = futures::poll!(&mut driver);
        }
        panic!("driver contract violation went undetected");
    }

    #[tokio::test]
    #[should_panic(expected = "dispatch made no progress")]
    async fn dispatch_cannot_leave_an_idle_slot_due() {
        run_faulty(Fault::NoDispatch).await;
    }

    #[tokio::test]
    #[should_panic(expected = "expired acquisition retained")]
    async fn expire_must_drop_a_cancelled_lease() {
        run_faulty(Fault::RetainLease).await;
    }

    #[tokio::test(start_paused = true)]
    async fn finished_peers_share_one_dispatch_scan_without_waiting_for_a_pending_request() {
        for stop_after_first in [false, true] {
            let (events, mut rx) = mpsc::unbounded_channel();
            let stop = CancellationToken::new();
            let finish = CancellationToken::new();
            let start = Instant::now();
            let mut handle = std::pin::pin!(run(Driver {
                stop: stop.clone(),
                events,
                panic_once: false,
                fault: Some(Fault::ReadyTogether {
                    requests: HashMap::new(),
                    stop_after_first
                }),
                crashing: None,
                idle: CancellationToken::new(),
                finish: finish.clone(),
            }));
            // Keep the supervisor unpolled until two tasks have completed
            // on this thread. The third task stays pending through shutdown.
            assert!(futures::poll!(&mut handle).is_pending());
            for _ in 0..2 {
                assert_eq!(rx.recv().await, Some("complete"));
            }
            assert!(futures::poll!(&mut handle).is_pending());
            assert_eq!(rx.try_recv().unwrap(), "settled");
            if stop_after_first {
                assert_eq!(rx.try_recv().unwrap(), "stopping");
            } else {
                assert_eq!(rx.try_recv().unwrap(), "settled");
                assert_eq!(rx.try_recv().unwrap(), "running");
                stop.cancel();
            }
            assert!(rx.is_empty());
            assert_eq!(Instant::now(), start);
            finish.cancel();
            handle.await;
            assert_eq!(rx.recv().await, Some("drained"));
            if !stop_after_first {
                assert_eq!(rx.recv().await, Some("drained"));
            }
            assert_eq!(rx.recv().await, Some("released"));
            assert_eq!(rx.recv().await, Some("released"));
            assert_eq!(rx.recv().await, None);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn lease_loss_wakes_idle_slots_and_shutdown_drains_before_release() {
        let (events, mut rx) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let idle = CancellationToken::new();
        let finish = CancellationToken::new();
        let start = Instant::now();
        let mut handle = std::pin::pin!(run(Driver {
            stop: stop.clone(),
            events,
            panic_once: false,
            fault: None,
            crashing: None,
            idle: idle.clone(),
            finish: finish.clone(),
        },));
        assert!(futures::poll!(&mut handle).is_pending());
        assert_eq!(rx.recv().await, Some("running"));
        assert_eq!(rx.recv().await, Some("ready"));
        idle.cancel();
        assert!(futures::poll!(&mut handle).is_pending());
        assert_eq!(rx.recv().await, Some("expired"));
        assert_eq!(Instant::now(), start);
        stop.cancel();
        // Poll past the biased shutdown branch while the task is still held.
        // Without the drain loop this poll would release leases and return.
        assert!(futures::poll!(&mut handle).is_pending());
        assert!(rx.is_empty());
        finish.cancel();
        handle.await;
        assert_eq!(rx.recv().await, Some("drained"));
        assert_eq!(rx.recv().await, Some("released"));
        assert_eq!(rx.recv().await, Some("released"));
        assert_eq!(rx.recv().await, None);
    }

    #[tokio::test]
    async fn shutdown_interrupts_scan_and_releases_a_lease_received_during_drain() {
        let (events, mut rx) = mpsc::unbounded_channel();
        let finish = CancellationToken::new();
        let mut handle = std::pin::pin!(run(Driver {
            events,
            idle: CancellationToken::new(),
            stop: CancellationToken::new(),
            finish: finish.clone(),
            fault: Some(Fault::StopDuringRequest),
            panic_once: false,
            crashing: None,
        }));
        assert!(futures::poll!(&mut handle).is_pending());
        assert!(rx.is_empty());
        finish.cancel();
        handle.await;
        assert_eq!(rx.recv().await, Some("drained"));
        assert_eq!(rx.recv().await, Some("released"));
        assert_eq!(rx.recv().await, None);
    }

    #[tokio::test]
    async fn any_lease_can_wake_the_supervisor() {
        for i in 0..3 {
            let tokens = [
                CancellationToken::new(),
                CancellationToken::new(),
                CancellationToken::new(),
            ];
            let mut wait = std::pin::pin!(any_cancelled(tokens.to_vec()));
            assert!(futures::poll!(&mut wait).is_pending());
            tokens[i].cancel();
            assert!(futures::poll!(&mut wait).is_ready());
        }
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn panicked_group_is_identified_and_dispatched_again() {
        let (events, mut rx) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let finish = CancellationToken::new();
        let handle = tokio::spawn(run(Driver {
            stop: stop.clone(),
            events,
            idle: CancellationToken::new(),
            finish: finish.clone(),
            panic_once: true,
            fault: None,
            crashing: None,
        }));
        for event in ["ready", "recovered", "running"] {
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(1), rx.recv())
                    .await
                    .unwrap(),
                Some(event)
            );
        }
        stop.cancel();
        finish.cancel();
        handle.await.unwrap();
        assert_eq!(rx.recv().await, Some("drained"));
    }
}
