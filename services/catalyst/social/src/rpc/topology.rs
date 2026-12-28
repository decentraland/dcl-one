//! One coalescing notification worker per replica. Only four wallet operations may
//! be in flight, each paged and deadline bounded. No task/recipient queue per frame.
use super::State;
use super::context::{ConnectivityCursor, FanOut};
use crate::comms::topology::STATUS_DELIVERY_DEADLINE;
use crate::comms::topology::Topology;
use crate::jobs::Jobs;
use futures::{StreamExt, stream};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

const FANOUT_CONCURRENCY: usize = 4;

impl State {
    /// Called unconditionally for social replicas, separately from primary socket assignment.
    pub fn start_topology(self: &Arc<Self>, jobs: &Jobs, topology: Arc<Topology>) {
        let state = self.clone();
        if let Some(communities) = self.ctx.communities() {
            communities.set_topology(topology.clone());
        }
        self.ctx.set_topology(topology);
        jobs.spawn("social-pulse-topology", move |job| async move {
            tokio::select! {
                _ = job.cancel.cancelled() => {}
                _ = run(&state) => {}
            }
            Ok(())
        });
    }
}

async fn run(state: &State) {
    run_notifications(
        state.ctx.topology(),
        |wallet, online, generation, cursor| {
            let ctx = state.ctx.clone();
            async move {
                match ctx
                    .fan_topology_page(&wallet, online, generation, cursor.clone())
                    .await
                {
                    Ok(result) => result,
                    Err(error) => {
                        tracing::warn!(%error, "connectivity page failed; retaining cursor");
                        (cursor, FanOut::Retry)
                    }
                }
            }
        },
    )
    .await;
}

async fn run_notifications<F, Fut>(topology: &Topology, fan: F)
where
    F: Fn(String, bool, u64, ConnectivityCursor) -> Fut,
    Fut: std::future::Future<Output = (ConnectivityCursor, FanOut)>,
{
    let mut changes = topology.changes();
    let mut retry = std::time::Duration::from_millis(250);
    // Every wallet the topology held, announced yet or not: a subscriber's first list may
    // have shown it as online. Kept until an offline fan-out completes; never lose an
    // owed offline.
    let mut shown = BTreeSet::<String>::new();
    // Whose current status may have reached only some recipients, or none.
    let mut incomplete = BTreeSet::<String>::new();
    let mut progress = BTreeMap::<String, ConnectivityCursor>::new();
    // The status whose last page answered `Retry`: it waits until every other wallet had
    // its turn.
    let mut failed = BTreeMap::<String, bool>::new();
    loop {
        let (snapshot, left) = topology.take_changes();
        // A wallet whose status changed since is not behind the others.
        failed.retain(|wallet, online| snapshot.wallets.contains(wallet) == *online);
        // A first list read while a wallet was away, or before it left, may differ from its
        // status now, so that status goes to everyone again, from the first page.
        for wallet in left {
            progress.remove(&wallet);
            incomplete.insert(wallet.clone());
            shown.insert(wallet);
        }
        let new: Vec<_> = snapshot.wallets.difference(&shown).cloned().collect();
        incomplete.extend(new.iter().cloned());
        shown.extend(new);
        let offline: Vec<_> = shown
            .difference(&snapshot.wallets)
            .filter(|wallet| !failed.contains_key(*wallet))
            .take(FANOUT_CONCURRENCY)
            .cloned()
            .collect();
        // Finish old offline work before starting new online work, so that `shown` falls
        // back to the snapshot's own wallets.
        let online = offline.is_empty();
        let batch = if online {
            snapshot
                .wallets
                .iter()
                .filter(|wallet| incomplete.contains(*wallet) && !failed.contains_key(*wallet))
                .take(FANOUT_CONCURRENCY)
                .cloned()
                .collect::<Vec<_>>()
        } else {
            offline
        };
        let (generation, expiry) = (snapshot.generation, snapshot.expires_at());
        // Hold no snapshot across waits: it is a copy, and the next loop takes a fresh one.
        drop(snapshot);
        if batch.is_empty() {
            if !failed.is_empty() {
                failed.clear();
                continue;
            }
            tokio::select! {
                result = changes.changed() => { if result.is_err() { return; } }
                _ = async { match expiry {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending::<()>().await,
                }} => {}
            }
            continue;
        }
        let mut results = stream::iter(batch.into_iter().map(|wallet| {
            let mut cursor = progress.remove(&wallet).unwrap_or_default();
            if cursor.online != Some(online) {
                cursor = ConnectivityCursor {
                    online: Some(online),
                    ..Default::default()
                };
            }
            let operation = fan(wallet.clone(), online, generation, cursor.clone());
            async move {
                let outcome = tokio::time::timeout(STATUS_DELIVERY_DEADLINE, operation).await;
                let (cursor, outcome) = outcome.unwrap_or((cursor, FanOut::Retry));
                (wallet, cursor, outcome)
            }
        }))
        .buffer_unordered(FANOUT_CONCURRENCY);
        let mut advanced = false;
        let mut next_progress = Vec::new();
        while let Some((wallet, cursor, outcome)) = results.next().await {
            if outcome == FanOut::Retry {
                failed.insert(wallet.clone(), online);
            } else {
                advanced = true;
            }
            if outcome == FanOut::Done {
                incomplete.remove(&wallet);
                if !online {
                    shown.remove(&wallet);
                }
            } else {
                next_progress.push((wallet, cursor));
            }
        }
        drop(results);
        progress.extend(next_progress);
        if advanced {
            retry = std::time::Duration::from_millis(250);
        } else {
            // No tight loop while SQL/profile operations are failing. A change ends the wait
            // early, but not its first half: on a busy server there is always one.
            let until = tokio::time::Instant::now() + retry;
            tokio::time::sleep(retry / 2).await;
            tokio::select! {
                _ = changes.changed() => {}
                _ = tokio::time::sleep_until(until) => {}
            }
            retry = retry
                .saturating_mul(2)
                .min(std::time::Duration::from_secs(5));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    /// Exactly `wallets` are the population's members now.
    fn present(topology: &Topology, wallets: &[String]) {
        topology.set_members_for_tests(wallets.iter().map(String::as_str));
    }
    async fn settle() {
        for _ in 0..40 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn partial_offline_then_reappearance_replays_online_to_every_recipient() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let wallet = format!("0x{:040x}", 7);
        let recipients = Arc::new(Mutex::new([false, false]));
        let partial = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());
        let online_rounds = Arc::new(AtomicUsize::new(0));
        let task = {
            let topology = topology.clone();
            let recipients = recipients.clone();
            let partial = partial.clone();
            let resume = resume.clone();
            let rounds = online_rounds.clone();
            tokio::spawn(async move {
                run_notifications(&topology, |_, online, _, cursor| {
                    let recipients = recipients.clone();
                    let partial = partial.clone();
                    let resume = resume.clone();
                    let rounds = rounds.clone();
                    async move {
                        if online {
                            *recipients.lock().unwrap() = [true, true];
                            rounds.fetch_add(1, Ordering::SeqCst);
                            (cursor, FanOut::Done)
                        } else {
                            recipients.lock().unwrap()[0] = false;
                            partial.notify_one();
                            resume.notified().await;
                            (cursor, FanOut::Retry)
                        }
                    }
                })
                .await;
            })
        };
        present(&topology, std::slice::from_ref(&wallet));
        settle().await;
        assert_eq!(*recipients.lock().unwrap(), [true, true]);
        present(&topology, &[]);
        partial.notified().await;
        assert_eq!(*recipients.lock().unwrap(), [false, true]);
        present(&topology, std::slice::from_ref(&wallet));
        resume.notify_one();
        settle().await;
        tokio::time::advance(std::time::Duration::from_millis(250)).await;
        settle().await;
        assert_eq!(*recipients.lock().unwrap(), [true, true]);
        assert_eq!(online_rounds.load(Ordering::SeqCst), 2);
        present(&topology, &[wallet]);
        settle().await;
        assert_eq!(online_rounds.load(Ordering::SeqCst), 2);
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn bounded_page_progress_survives_retry_rounds_without_restarting_first_page() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let pages = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let topology = topology.clone();
            let pages = pages.clone();
            tokio::spawn(async move {
                run_notifications(&topology, |_, _, _, mut cursor| {
                    let pages = pages.clone();
                    async move {
                        let page = cursor.friend_after.parse::<usize>().unwrap_or(0);
                        pages.lock().unwrap().push(page);
                        cursor.friend_after = (page + 1).to_string();
                        let outcome = if page == 2 {
                            FanOut::Done
                        } else {
                            FanOut::Retry
                        };
                        (cursor, outcome)
                    }
                })
                .await;
            })
        };
        present(&topology, &[format!("0x{:040x}", 7)]);
        settle().await;
        for _ in 0..4 {
            tokio::time::advance(std::time::Duration::from_millis(250)).await;
            settle().await;
        }
        assert_eq!(*pages.lock().unwrap(), vec![0, 1, 2]);
        task.abort();
    }

    /// While one batch is busy, `brief` comes and leaves, and `back` leaves and comes
    /// back. A first list read in between shows either the other way round.
    #[tokio::test(start_paused = true)]
    async fn what_changed_twice_during_a_batch_is_announced_after_it() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let [back, busy, brief] = [1, 2, 3].map(|n| format!("0x{n:040x}"));
        let events = Arc::new(Mutex::new(Vec::new()));
        let release = Arc::new(tokio::sync::Notify::new());
        let task = {
            let (topology, events) = (topology.clone(), events.clone());
            let (release, busy) = (release.clone(), busy.clone());
            tokio::spawn(async move {
                run_notifications(&topology, |wallet, online, _, cursor| {
                    let (events, release) = (events.clone(), release.clone());
                    let waits = wallet == busy;
                    async move {
                        if waits {
                            release.notified().await;
                        }
                        events.lock().unwrap().push((wallet, online));
                        (cursor, FanOut::Done)
                    }
                })
                .await;
            })
        };
        present(&topology, std::slice::from_ref(&back));
        settle().await;
        present(&topology, &[back.clone(), busy.clone()]);
        settle().await;
        present(&topology, &[busy.clone(), brief.clone()]);
        assert!(topology.snapshot().is_online(&brief));
        present(&topology, &[back.clone(), busy.clone()]);
        assert!(topology.snapshot().is_online(&back));
        assert_eq!(*events.lock().unwrap(), [(back.clone(), true)]);
        release.notify_one();
        settle().await;
        assert_eq!(
            events.lock().unwrap()[1..],
            [(busy, true), (brief, false), (back, true)]
        );
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn a_wallet_that_came_and_left_again_is_told_offline_from_the_first_page() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let wallet = format!("0x{:040x}", 7);
        let pages = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let (topology, pages) = (topology.clone(), pages.clone());
            let wallet = wallet.clone();
            tokio::spawn(async move {
                run_notifications(&topology, |_, online, _, mut cursor| {
                    if !online {
                        pages.lock().unwrap().push(cursor.friend_after.clone());
                    }
                    let first = !online && pages.lock().unwrap().len() == 1;
                    if first {
                        for wallets in [std::slice::from_ref(&wallet), &[]] {
                            present(&topology, wallets);
                            topology.snapshot();
                        }
                        cursor.friend_after = "1".into();
                    }
                    let outcome = if first { FanOut::More } else { FanOut::Done };
                    async move { (cursor, outcome) }
                })
                .await;
            })
        };
        present(&topology, &[wallet]);
        settle().await;
        present(&topology, &[]);
        settle().await;
        assert_eq!(*pages.lock().unwrap(), ["", ""]);
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn the_pages_of_a_wallet_follow_each_other_at_once() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let pages = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let (topology, pages) = (topology.clone(), pages.clone());
            tokio::spawn(async move {
                run_notifications(&topology, |_, _, _, mut cursor| {
                    let pages = pages.clone();
                    async move {
                        let page = cursor.friend_after.parse::<usize>().unwrap_or(0);
                        pages.lock().unwrap().push(page);
                        cursor.friend_after = (page + 1).to_string();
                        let outcome = if page == 2 {
                            FanOut::Done
                        } else {
                            FanOut::More
                        };
                        (cursor, outcome)
                    }
                })
                .await;
            })
        };
        present(&topology, &[format!("0x{:040x}", 7)]);
        settle().await;
        assert_eq!(*pages.lock().unwrap(), [0, 1, 2], "no time has passed");
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn wallets_that_keep_failing_let_every_other_status_through() {
        // Fewer than a batch, a whole batch, and more than one.
        for failing in [1, FANOUT_CONCURRENCY, FANOUT_CONCURRENCY + 2] {
            let topology = Arc::new(Topology::on_tokio_clock_for_tests());
            let wallets: Vec<_> = (0..failing + 2).map(|n| format!("0x{n:040x}")).collect();
            let (leaver, newcomer) = (wallets[failing].clone(), wallets[failing + 1].clone());
            let stuck = Arc::new(Mutex::new(BTreeSet::from_iter(
                wallets[..failing].iter().cloned(),
            )));
            let offline_or_new = Arc::new(Mutex::new(Vec::new()));
            let task = {
                let (topology, stuck) = (topology.clone(), stuck.clone());
                let (sent, newcomer) = (offline_or_new.clone(), newcomer.clone());
                tokio::spawn(async move {
                    run_notifications(&topology, |wallet, online, _, cursor| {
                        let outcome = if !online && stuck.lock().unwrap().contains(&wallet) {
                            FanOut::Retry
                        } else {
                            if !online || wallet == newcomer {
                                sent.lock().unwrap().push((wallet, online));
                            }
                            FanOut::Done
                        };
                        async move { (cursor, outcome) }
                    })
                    .await;
                })
            };
            present(&topology, &wallets[..=failing]);
            settle().await;
            present(&topology, std::slice::from_ref(&newcomer));
            for _ in 0..4 {
                settle().await;
                tokio::time::advance(std::time::Duration::from_secs(5)).await;
            }
            assert_eq!(
                *offline_or_new.lock().unwrap(),
                [(leaver, false), (newcomer, true)],
                "{failing} wallets keep failing"
            );
            let recovered = std::mem::take(&mut *stuck.lock().unwrap());
            settle().await;
            let told: BTreeSet<_> = offline_or_new.lock().unwrap().drain(2..).collect();
            assert_eq!(told, recovered.into_iter().map(|w| (w, false)).collect());
            task.abort();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_status_that_changed_during_its_page_keeps_its_turn() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let wallets: Vec<_> = (0..12).map(|n| format!("0x{n:040x}")).collect();
        let sent = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let (topology, sent, wallets) = (topology.clone(), sent.clone(), wallets.clone());
            tokio::spawn(async move {
                run_notifications(&topology, |wallet, online, generation, cursor| {
                    // The first wallet leaves while its first page is on its way.
                    if online && wallet == wallets[0] {
                        present(&topology, &wallets[1..]);
                    }
                    let told = topology.deliver_if_current(generation, &wallet, online, || {
                        sent.lock().unwrap().push((wallet.clone(), online));
                    });
                    let outcome = if told { FanOut::Done } else { FanOut::Retry };
                    async move { (cursor, outcome) }
                })
                .await;
            })
        };
        present(&topology, &wallets);
        settle().await;
        let sent = sent.lock().unwrap().clone();
        assert_eq!(sent.len(), wallets.len());
        let offline = (wallets[0].clone(), false);
        assert_eq!(sent[FANOUT_CONCURRENCY - 1], offline, "{sent:?}");
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn changes_do_not_end_the_first_half_of_the_wait_after_a_failure() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let rounds = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let (topology, rounds) = (topology.clone(), rounds.clone());
            tokio::spawn(async move {
                let start = tokio::time::Instant::now();
                run_notifications(&topology, |_, _, _, cursor| {
                    rounds.lock().unwrap().push(start.elapsed().as_millis());
                    async move { (cursor, FanOut::Retry) }
                })
                .await;
            })
        };
        let wallet = format!("0x{:040x}", 7);
        // The wallets change every 5 ms while every page fails.
        for n in 0..2_000 {
            let other = format!("0x{:040x}", 8 + n % 2);
            present(&topology, &[wallet.clone(), other]);
            settle().await;
            tokio::time::advance(std::time::Duration::from_millis(5)).await;
        }
        settle().await;
        let mut rounds = rounds.lock().unwrap().clone();
        rounds.dedup();
        let waits: Vec<_> = rounds.windows(2).map(|pair| pair[1] - pair[0]).collect();
        assert_eq!(waits, [125, 250, 500, 1_000, 2_000, 2_500, 2_500]);
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn an_unchanged_checkpoint_announces_nothing_a_leaver_goes_offline_and_a_silent_stream_holds_the_state()
     {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let wallet = format!("0x{:040x}", 1);
        let events = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let topology = topology.clone();
            let events = events.clone();
            tokio::spawn(async move {
                run_notifications(&topology, |wallet, online, generation, cursor| {
                    let events = events.clone();
                    async move {
                        events.lock().unwrap().push((wallet, online, generation));
                        (cursor, FanOut::Done)
                    }
                })
                .await;
            })
        };
        present(&topology, std::slice::from_ref(&wallet));
        settle().await;
        present(&topology, std::slice::from_ref(&wallet));
        settle().await;
        assert_eq!(events.lock().unwrap().len(), 1);
        present(&topology, &[]);
        settle().await;
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .map(|(_, status, _)| *status)
                .collect::<Vec<_>>(),
            vec![true, false]
        );
        present(&topology, &[wallet]);
        settle().await;
        // The stream going silent holds the last state: nothing is announced.
        tokio::time::advance(
            crate::comms::population::STALE_WITHIN + std::time::Duration::from_secs(1),
        )
        .await;
        settle().await;
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .map(|(_, status, _)| *status)
                .collect::<Vec<_>>(),
            vec![true, false, true]
        );
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_fanout_is_bounded_and_latest_generation_converges() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let delivered = Arc::new(Mutex::new(Vec::new()));
        struct Active(Arc<AtomicUsize>);
        impl Drop for Active {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let task = {
            let topology = topology.clone();
            let active = active.clone();
            let peak = peak.clone();
            let delivered = delivered.clone();
            tokio::spawn(async move {
                run_notifications(&topology, |wallet, online, generation, cursor| {
                    let active = active.clone();
                    let peak = peak.clone();
                    let delivered = delivered.clone();
                    let topology = topology.clone();
                    async move {
                        let _guard = Active(active.clone());
                        let count = active.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(count, Ordering::SeqCst);
                        if online {
                            tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                        }
                        let complete =
                            topology.deliver_if_current(generation, &wallet, online, || {
                                delivered.lock().unwrap().push((wallet.clone(), online))
                            });
                        let outcome = if complete {
                            FanOut::Done
                        } else {
                            FanOut::Retry
                        };
                        (cursor, outcome)
                    }
                })
                .await;
            })
        };
        let wallets: Vec<_> = (0..12).map(|n| format!("0x{n:040x}")).collect();
        present(&topology, &wallets);
        settle().await;
        assert_eq!(active.load(Ordering::SeqCst), 4);
        // Many newer complete snapshots coalesce while the same four operations stall.
        for n in 12..100 {
            present(&topology, &[format!("0x{n:040x}")]);
        }
        present(&topology, &[]);
        tokio::time::advance(STATUS_DELIVERY_DEADLINE).await;
        settle().await;
        tokio::time::advance(std::time::Duration::from_millis(250)).await;
        settle().await;
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert_eq!(peak.load(Ordering::SeqCst), 4);
        assert!(delivered.lock().unwrap().iter().all(|(_, online)| !online));
        let told: BTreeSet<_> = delivered.lock().unwrap().iter().cloned().collect();
        assert_eq!(told.len(), 12, "each wallet that left, announced or not");
        assert!(topology.snapshot().wallets.is_empty());
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn an_outage_notifies_nobody_until_the_five_minute_cutoff() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let wallet = format!("0x{:040x}", 9);
        let events = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let topology = topology.clone();
            let events = events.clone();
            tokio::spawn(async move {
                run_notifications(&topology, |_, online, _, cursor| {
                    let events = events.clone();
                    async move {
                        events.lock().unwrap().push(online);
                        (cursor, FanOut::Done)
                    }
                })
                .await;
            })
        };
        present(&topology, std::slice::from_ref(&wallet));
        settle().await;
        assert_eq!(*events.lock().unwrap(), [true]);
        // Silent past the stale window, inside the hold: nobody is flipped.
        let silent = crate::comms::population::STALE_WITHIN;
        tokio::time::advance(silent + crate::comms::topology::UNAVAILABLE_HOLD / 2).await;
        settle().await;
        assert_eq!(*events.lock().unwrap(), [true], "the last state stands");
        // The stream returns with the same member: nothing to announce.
        present(&topology, std::slice::from_ref(&wallet));
        settle().await;
        assert_eq!(*events.lock().unwrap(), [true], "no flapping");
        // Silent past the hold: too old to call anyone online.
        tokio::time::advance(
            silent + crate::comms::topology::UNAVAILABLE_HOLD + std::time::Duration::from_secs(1),
        )
        .await;
        settle().await;
        assert_eq!(*events.lock().unwrap(), [true, false]);
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn a_pulse_restart_flips_nobody_inside_the_grace_window() {
        let topology = Arc::new(Topology::on_tokio_clock_for_tests());
        let (a, b) = (format!("0x{:040x}", 1), format!("0x{:040x}", 2));
        let events = Arc::new(Mutex::new(Vec::new()));
        let task = {
            let topology = topology.clone();
            let events = events.clone();
            tokio::spawn(async move {
                run_notifications(&topology, |wallet, online, _, cursor| {
                    let events = events.clone();
                    async move {
                        events.lock().unwrap().push((wallet, online));
                        (cursor, FanOut::Done)
                    }
                })
                .await;
            })
        };
        present(&topology, &[a.clone(), b.clone()]);
        settle().await;
        assert_eq!(events.lock().unwrap().len(), 2);
        // Pulse restarts: the new producer starts with one member.
        topology.replace_producer_for_tests([b.as_str()]);
        settle().await;
        assert_eq!(events.lock().unwrap().len(), 2, "nobody is flipped yet");
        tokio::time::advance(
            crate::comms::topology::PRODUCER_GRACE + std::time::Duration::from_secs(1),
        )
        .await;
        settle().await;
        assert_eq!(events.lock().unwrap().last(), Some(&(a, false)));
        assert_eq!(events.lock().unwrap().len(), 3);
        task.abort();
    }
}
