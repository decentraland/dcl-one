//! Only coalesce concurrent, hash-pinned timestamp lookups. No header
//! used as a freshness or branch witness passes through this table.

use crate::rpc::{BlockHeader, HEADER_BATCH, RpcError, RpcLog, hex_to_i64};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;
use tokio::time::{Instant, timeout_at};

const FOLLOWER_WAIT: Duration = Duration::from_millis(250);

#[derive(Clone, Copy)]
pub(crate) enum Outcome {
    Leader,
    Shared,
    Partial,
    Timeout,
    Closed,
    Bypass,
}

impl Outcome {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Leader => "leader",
            Self::Shared => "shared",
            Self::Partial => "partial",
            Self::Timeout => "timeout",
            Self::Closed => "closed",
            Self::Bypass => "bypass",
        }
    }
}

type Headers = HashMap<u64, BlockHeader>;
type Key = Arc<(String, Vec<(u64, String)>)>;
type Reply = Result<(Headers, usize), RpcError>;

/// One table per network supervisor. Endpoint strings remain private.
#[derive(Default)]
pub struct TimestampFlights {
    active: Mutex<HashMap<Key, broadcast::Sender<Arc<Headers>>>>,
}

#[derive(Default)]
pub(super) struct Pins<'a> {
    hashes: HashMap<u64, &'a str>,
}

impl<'a> Pins<'a> {
    pub(super) fn collect(logs: &'a [RpcLog], wanted: &[u64]) -> Result<Self, RpcError> {
        let mut pins = Self::default();
        for log in logs {
            let Some(hash) = log.block_hash.as_deref() else {
                continue;
            };
            let Some(number) = hex_to_i64(&log.block_number).and_then(|n| u64::try_from(n).ok())
            else {
                continue;
            };
            if wanted.binary_search(&number).is_ok()
                && pins
                    .hashes
                    .insert(number, hash)
                    .is_some_and(|old| !old.eq_ignore_ascii_case(hash))
            {
                return Err(RpcError::Rpc(format!("conflicting log hashes at {number}")));
            }
        }
        Ok(pins)
    }

    fn key(&self, url: &str, heights: &[u64]) -> Option<Key> {
        if heights.is_empty()
            || heights.len() > HEADER_BATCH
            || !heights.windows(2).all(|pair| pair[0] < pair[1])
        {
            return None;
        }
        let blocks = heights
            .iter()
            .map(|&n| {
                let hash = self.hashes.get(&n)?;
                let hex = hash.strip_prefix("0x")?;
                (hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
                    .then(|| (n, hash.to_ascii_lowercase()))
            })
            .collect::<Option<_>>()?;
        Some(Arc::new((url.to_owned(), blocks)))
    }

    pub(super) fn checked(&self, heights: &[u64], (headers, sends): (Headers, usize)) -> Reply {
        if headers.len() != heights.len()
            || heights.iter().any(|n| {
                headers.get(n).is_none_or(|h| {
                    h.number != *n
                        || self
                            .hashes
                            .get(n)
                            .is_some_and(|hash| !h.hash.eq_ignore_ascii_case(hash))
                })
            })
        {
            return Err(RpcError::Rpc(
                "timestamp header height or hash mismatch".into(),
            ));
        }
        Ok((headers, sends))
    }
}

// A dropped leader (including a lease cancellation) closes the channel.
// Waiters use their own transport on error, cancellation or a slow peer.
struct Leader<'a> {
    table: &'a TimestampFlights,
    key: Key,
    sender: broadcast::Sender<Arc<Headers>>,
}

impl Drop for Leader<'_> {
    fn drop(&mut self) {
        self.table
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.key);
    }
}

impl Leader<'_> {
    /// Stop accepting subscribers before sending the only reply.
    fn publish(self, headers: &Headers) {
        let sender = self.sender.clone();
        drop(self);
        if sender.receiver_count() > 0 {
            let _ = sender.send(Arc::new(headers.clone()));
        }
    }
}

struct Follower {
    heights: Vec<u64>,
    receiver: broadcast::Receiver<Arc<Headers>>,
}

impl TimestampFlights {
    // Claim only the pins no earlier batch owns. One critical section keeps the
    // claims disjoint and prevents cycles between partially overlapping reads.
    fn claim(&self, mut key: Key) -> (Option<Leader<'_>>, Vec<Follower>) {
        let mut active = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (url, blocks) = Arc::make_mut(&mut key);
        let mut followers = Vec::new();
        for (peer, sender) in active.iter() {
            if peer.0 != *url {
                continue;
            }
            let mut heights = Vec::new();
            blocks.retain(|block| {
                if peer.1.binary_search(block).is_ok() {
                    heights.push(block.0);
                    return false;
                }
                true
            });
            if !heights.is_empty() {
                followers.push(Follower {
                    heights,
                    receiver: sender.subscribe(),
                });
            }
            if blocks.is_empty() {
                return (None, followers);
            }
        }
        let sender = broadcast::channel(1).0;
        active.insert(key.clone(), sender.clone());
        (
            Some(Leader {
                table: self,
                key,
                sender,
            }),
            followers,
        )
    }

    pub(super) async fn read<F: Future<Output = Reply>>(
        &self,
        url: &str,
        heights: &[u64],
        pins: &Pins<'_>,
        observe: impl FnOnce(Outcome),
        request: impl Fn(Vec<u64>) -> F,
    ) -> Reply {
        let Some(key) = pins.key(url, heights) else {
            observe(Outcome::Bypass);
            return pins.checked(heights, request(heights.to_vec()).await?);
        };
        let (leader, followers) = self.claim(key);
        let mut outcome = match (&leader, followers.is_empty()) {
            (Some(_), true) => Outcome::Leader,
            (Some(_), false) => Outcome::Partial,
            (None, _) => Outcome::Shared,
        };
        // Read and publish the pins no peer owns while waiting for the rest,
        // so a batch that waits for them does not also wait for this one's peers.
        let own = async {
            let Some(leader) = leader else {
                return Ok((Headers::new(), 0));
            };
            let claimed: Vec<_> = leader.key.1.iter().map(|(n, _)| *n).collect();
            let reply = pins.checked(&claimed, request(claimed.clone()).await?)?;
            leader.publish(&reply.0);
            Ok::<_, RpcError>(reply)
        };
        let peers = async {
            // Wait concurrently against one deadline. Keep successful replies
            // even when another owner stalls, fails or loses its lease.
            let deadline = Instant::now() + FOLLOWER_WAIT;
            let replies =
                futures::future::join_all(followers.into_iter().map(|mut follower| async move {
                    let received = timeout_at(deadline, follower.receiver.recv()).await;
                    (follower.heights, received)
                }))
                .await;
            let mut headers = Headers::new();
            for (matched, received) in replies {
                match received {
                    Ok(Ok(batch)) => {
                        for n in matched {
                            headers.insert(n, batch[&n].clone());
                        }
                    }
                    Ok(Err(_)) if !matches!(outcome, Outcome::Timeout) => outcome = Outcome::Closed,
                    Ok(Err(_)) => {}
                    Err(_) => outcome = Outcome::Timeout,
                }
            }
            observe(outcome);
            headers
        };
        let (own, shared) = tokio::join!(biased; own, peers);
        let (mut headers, mut sends) = own?;
        headers.extend(shared);
        // Failed subscriptions fit in one more batch.
        let missing: Vec<_> = heights
            .iter()
            .copied()
            .filter(|n| !headers.contains_key(n))
            .collect();
        if !missing.is_empty() {
            let (fresh, more) = pins.checked(&missing, request(missing.clone()).await?)?;
            headers.extend(fresh);
            sends += more;
        }
        pins.checked(heights, (headers, sends))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const C: &str = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

    fn log(hash: &str) -> RpcLog {
        RpcLog {
            block_number: "0x9".into(),
            block_hash: Some(hash.into()),
            block_timestamp: None,
            ..super::super::tests::observed_log()
        }
    }

    fn reply(hash: &str) -> (Headers, usize) {
        (
            HashMap::from([(
                9,
                BlockHeader {
                    number: 9,
                    hash: hash.into(),
                    timestamp: 42,
                },
            )]),
            1,
        )
    }

    fn batch(heights: &[u64], pins: &Pins<'_>) -> (Headers, usize) {
        let headers = heights
            .iter()
            .map(|&number| {
                let header = BlockHeader {
                    number,
                    hash: pins.hashes[&number].into(),
                    timestamp: i64::try_from(number).unwrap() + 42,
                };
                (number, header)
            })
            .collect();
        (headers, 1)
    }

    #[test]
    fn direct_reads_require_the_exact_heights_and_available_hashes() {
        let logs = [log(A)];
        let pins = Pins::collect(&logs, &[9]).unwrap();
        assert!(pins.checked(&[9], reply(B)).is_err());
        assert!(pins.checked(&[9, 10], reply(A)).is_err());
        assert!(pins.checked(&[], reply(A)).is_err());
        let mut wrong = reply(A);
        wrong.0.get_mut(&9).unwrap().number = 8;
        assert!(pins.checked(&[9], wrong).is_err());
        let legacy = Pins::default();
        assert!(legacy.key("a", &[9]).is_none());
        assert!(legacy.checked(&[9], reply(A)).is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn matching_batches_send_once_then_read_fresh() {
        let table = TimestampFlights::default();
        let logs = Pins {
            hashes: HashMap::from([(9, A)]),
        };
        let outcomes = Mutex::new(Vec::new());
        let call = || {
            table.read(
                "a",
                &[9],
                &logs,
                |outcome| outcomes.lock().unwrap().push(outcome.label()),
                async |_| {
                    tokio::task::yield_now().await;
                    Ok(reply(A))
                },
            )
        };
        let (a, b, c) = tokio::join!(biased; call(), call(), call());
        let (headers, sends) = a.unwrap();
        assert_eq!(sends, 1);
        for other in [b, c] {
            assert_eq!(other.unwrap(), (headers.clone(), 0));
        }
        assert_eq!(*outcomes.lock().unwrap(), ["leader", "shared", "shared"]);
        assert_eq!(call().await.unwrap().1, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn overlapping_batches_share_only_matching_pins_across_multiple_owners() {
        let table = TimestampFlights::default();
        let pins = Pins {
            hashes: HashMap::from([(9, A), (10, B), (11, C)]),
        };
        let (first, second, third) = tokio::join!(biased;
            table.read("a", &[9, 10], &pins, |o| assert_eq!(o.label(), "leader"), async |missing| {
                assert_eq!(missing, [9, 10]);
                tokio::task::yield_now().await;
                Ok(batch(&missing, &pins))
            }),
            table.read("a", &[10, 11], &pins, |o| assert_eq!(o.label(), "partial"), async |missing| {
                assert_eq!(missing, [11]);
                tokio::task::yield_now().await;
                Ok(batch(&missing, &pins))
            }),
            table.read("a", &[9, 11], &pins, |o| assert_eq!(o.label(), "shared"), async |_| {
                panic!("both owners supplied their pins")
            })
        );
        assert_eq!(first.unwrap(), batch(&[9, 10], &pins));
        assert_eq!(second.unwrap(), batch(&[10, 11], &pins));
        assert_eq!(third.unwrap(), (batch(&[9, 11], &pins).0, 0));
        assert!(table.active.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn the_residual_read_must_return_exactly_the_requested_heights_and_hashes() {
        let table = TimestampFlights::default();
        let pins = Pins {
            hashes: HashMap::from([(9, A), (10, B)]),
        };
        let fork = Pins {
            hashes: HashMap::from([(9, A), (10, C)]),
        };
        for extra in [false, true] {
            let (first, second) = tokio::join!(biased;
                table.read("a", &[9, 10], &pins, |_| {}, async |missing| {
                    tokio::task::yield_now().await;
                    Ok(batch(&missing, &pins))
                }),
                table.read("a", &[9, 10], &fork, |_| {}, async |missing| {
                    assert_eq!(missing, [10]);
                    if extra {
                        Ok(batch(&[9, 10], &fork))
                    } else {
                        Ok(batch(&missing, &pins))
                    }
                })
            );
            assert!(first.is_ok());
            assert!(second.is_err());
            assert!(table.active.lock().unwrap().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_owners_share_one_deadline_and_one_fallback() {
        let table = TimestampFlights::default();
        let pins = Pins {
            hashes: HashMap::from([(9, A), (10, B), (11, C), (12, A)]),
        };
        let mut slow = Box::pin(table.read(
            "a",
            &[9],
            &pins,
            |_| {},
            async |_| std::future::pending().await,
        ));
        let mut slower = Box::pin(table.read(
            "a",
            &[11],
            &pins,
            |_| {},
            async |_| std::future::pending().await,
        ));
        assert!(futures::poll!(&mut slow).is_pending());
        assert!(futures::poll!(&mut slower).is_pending());
        let start = Instant::now();
        let asked = Mutex::new(Vec::new());
        let (fast, follower) = tokio::join!(biased;
            table.read("a", &[10], &pins, |_| {}, async |missing| {
                tokio::task::yield_now().await;
                Ok(batch(&missing, &pins))
            }),
            table.read("a", &[9, 10, 11, 12], &pins, |o| assert_eq!(o.label(), "timeout"), async |missing| {
                asked.lock().unwrap().push((missing.clone(), start.elapsed() < FOLLOWER_WAIT));
                Ok(batch(&missing, &pins))
            })
        );
        assert!(
            (FOLLOWER_WAIT..=FOLLOWER_WAIT + Duration::from_millis(2)).contains(&start.elapsed())
        );
        assert_eq!(fast.unwrap(), batch(&[10], &pins));
        assert_eq!(
            follower.unwrap(),
            (batch(&[9, 10, 11, 12], &pins).0, 2),
            "its own height, then the two its peers never sent"
        );
        assert_eq!(
            *asked.lock().unwrap(),
            [(vec![12], true), (vec![9, 11], false)]
        );
        drop((slow, slower));
        assert!(table.active.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_waiting_batch_reads_and_publishes_its_own_pins_at_once() {
        let table = TimestampFlights::default();
        let pins = Pins {
            hashes: HashMap::from([(9, A), (10, B), (11, C)]),
        };
        let mut stalled = Box::pin(table.read(
            "a",
            &[9, 10],
            &pins,
            |_| {},
            async |_| std::future::pending().await,
        ));
        assert!(futures::poll!(&mut stalled).is_pending());
        let start = Instant::now();
        let (waiting, (third, elapsed)) = tokio::join!(biased;
            table.read("a", &[10, 11], &pins, |o| assert_eq!(o.label(), "timeout"), async |missing| {
                tokio::task::yield_now().await;
                Ok(batch(&missing, &pins))
            }),
            async {
                let third = table.read("a", &[11], &pins, |o| assert_eq!(o.label(), "shared"), async |_| {
                    panic!("the second batch supplied its own pin")
                }).await;
                (third, start.elapsed())
            }
        );
        assert_eq!(third.unwrap(), (batch(&[11], &pins).0, 0));
        assert!(elapsed < FOLLOWER_WAIT, "{elapsed:?}");
        assert_eq!(waiting.unwrap(), (batch(&[10, 11], &pins).0, 2));

        // A failed read of its own pins fails the batch and frees them.
        let failed = table
            .read(
                "a",
                &[10, 11],
                &pins,
                |_| {},
                async |missing| {
                    assert_eq!(missing, [11]);
                    Err(RpcError::Rpc("unavailable".into()))
                },
            )
            .await;
        assert!(failed.is_err());
        drop(stalled);
        assert!(table.active.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn different_endpoints_hashes_or_wrong_branch_never_supply_a_result() {
        let table = TimestampFlights::default();
        let logs = Pins {
            hashes: HashMap::from([(9, A)]),
        };
        let different = Pins {
            hashes: HashMap::from([(9, B)]),
        };
        assert!(Pins::collect(&[log(A), log(B)], &[9]).is_err());
        assert!(
            Pins::collect(&[log("")], &[9])
                .unwrap()
                .key("a", &[9])
                .is_none()
        );
        assert!(logs.key("a", &[9, 10]).is_none());
        for (url, peer, returned) in [("b", &logs, A), ("a", &different, A), ("a", &logs, B)] {
            let (first, second) = tokio::join!(biased;
                table.read("a", &[9], &logs, |_| {}, async |_| {
                    tokio::task::yield_now().await;
                    Ok(reply(returned))
                }),
                table.read(url, &[9], peer, |_| {}, async |_| { Ok(reply(C)) }),
            );
            assert_eq!(first.is_ok(), returned == A);
            assert!(second.is_err());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn grouped_timestamp_metrics_distinguish_bypass_timeout_and_closed_channels() {
        use crate::rpc::{Rpc, RpcCost};
        let recorder = dcl_metrics::Registry::new(&[crate::rpc::FAMILIES])
            .unwrap()
            .builder(dcl_metrics::PrometheusBuilder::new())
            .unwrap()
            .build_recorder();
        let handle = recorder.handle();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let http = crate::http::Outbound::for_tests();
        let cost = RpcCost::group("matic");
        let rpc = Rpc::at(&http, "unused").with_cost(&cost);
        let table = TimestampFlights::default();
        let pins = Pins {
            hashes: HashMap::from([(9, A)]),
        };
        let observe = |outcome| rpc.timestamp_outcome(outcome);
        table
            .read("a", &[9], &Pins::default(), observe, async |_| Ok(reply(A)))
            .await
            .unwrap();
        for delay in [10, 500] {
            let leader = table.read("a", &[9], &pins, observe, async |_| {
                std::future::pending().await
            });
            let follower = table.read("a", &[9], &pins, observe, async |_| Ok(reply(A)));
            let (expired, retried) = tokio::join!(biased;
                tokio::time::timeout(Duration::from_millis(delay), leader), follower);
            assert!(expired.is_err());
            assert_eq!(retried.unwrap().1, 1);
        }
        let call = || {
            table.read("a", &[9], &pins, observe, async |_| {
                tokio::task::yield_now().await;
                Ok(reply(A))
            })
        };
        let (leader, follower) = tokio::join!(biased; call(), call());
        assert_eq!(leader.unwrap().1, 1);
        assert_eq!(follower.unwrap().1, 0);
        let scrape = handle.render();
        for (label, count) in [
            ("leader", 3),
            ("shared", 1),
            ("bypass", 1),
            ("timeout", 1),
            ("closed", 1),
        ] {
            let sample = format!(
                r#"catalyst_index_shared_timestamps_total{{indexer="shared",network="matic",outcome="{label}"}} {count}"#
            );
            assert!(
                scrape.lines().any(|line| line == sample),
                "{sample} missing from {scrape}"
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn failure_cancellation_and_delay_leave_followers_independent() {
        let table = TimestampFlights::default();
        let logs = Pins {
            hashes: HashMap::from([(9, A)]),
        };
        let call = || table.read("a", &[9], &logs, |_| {}, async |_| Ok(reply(A)));
        let (error, other) = tokio::join!(biased;
            table.read("a", &[9], &logs, |_| {}, async |_| {
                tokio::task::yield_now().await;
                Err(RpcError::Rpc("unavailable".into()))
            }),
            call()
        );
        assert!(error.is_err());
        assert_eq!(other.unwrap().1, 1);
        for delay in [10, 500] {
            let stalled = table.read(
                "a",
                &[9],
                &logs,
                |_| {},
                async |_| std::future::pending().await,
            );
            let start = tokio::time::Instant::now();
            let (timeout, elapsed) = tokio::join!(biased;
                tokio::time::timeout(Duration::from_millis(delay), stalled),
                async {
                    assert_eq!(call().await.unwrap().1, 1);
                    start.elapsed().as_millis()
                }
            );
            assert!(timeout.is_err());
            assert!(
                (u128::from(delay.min(250))..=u128::from(delay.min(250)) + 2).contains(&elapsed)
            );
            assert!(table.active.lock().unwrap().is_empty());
        }
    }
}
