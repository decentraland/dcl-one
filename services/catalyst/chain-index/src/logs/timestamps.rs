//! Only coalesce concurrent, hash-pinned timestamp lookups. No header
//! used as a freshness or branch witness passes through this table.

use crate::rpc::{BlockHeader, HEADER_BATCH, RpcError, RpcLog, hex_to_i64};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

const FOLLOWER_WAIT: Duration = Duration::from_millis(250);

#[derive(Clone, Copy)]
pub(crate) enum Outcome {
    Leader,
    Shared,
    Timeout,
    Closed,
    Bypass,
}

impl Outcome {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Leader => "leader",
            Self::Shared => "shared",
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
    active: Mutex<HashMap<Key, broadcast::Sender<Headers>>>,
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
        if heights.is_empty() || heights.len() > HEADER_BATCH {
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

impl TimestampFlights {
    pub(super) async fn read(
        &self,
        url: &str,
        heights: &[u64],
        pins: &Pins<'_>,
        observe: impl FnOnce(Outcome),
        request: impl Future<Output = Reply>,
    ) -> Reply {
        let request = async { pins.checked(heights, request.await?) };
        let Some(key) = pins.key(url, heights) else {
            observe(Outcome::Bypass);
            return request.await;
        };
        let receiver = {
            let mut active = self
                .active
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(sender) = active.get(&key) {
                Some(sender.subscribe())
            } else {
                active.insert(key.clone(), broadcast::channel(1).0);
                None
            }
        };
        if let Some(mut receiver) = receiver {
            match tokio::time::timeout(FOLLOWER_WAIT, receiver.recv()).await {
                Ok(Ok(headers)) => {
                    observe(Outcome::Shared);
                    return Ok((headers, 0));
                }
                Ok(Err(_)) => observe(Outcome::Closed),
                Err(_) => observe(Outcome::Timeout),
            }
            return request.await;
        }
        let leader = Leader { table: self, key };
        observe(Outcome::Leader);
        let (headers, sends) = request.await?;
        let sender = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&leader.key)
            .cloned();
        // Avoid copying the batch on uncontended reads.
        if let Some(sender) = sender.filter(|s| s.receiver_count() > 0) {
            let _ = sender.send(headers.clone());
        }
        Ok((headers, sends))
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
                async {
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
                table.read("a", &[9], &logs, |_| {}, async {
                    tokio::task::yield_now().await;
                    Ok(reply(returned))
                }),
                table.read(url, &[9], peer, |_| {}, async { Ok(reply(C)) }),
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
            .read("a", &[9], &Pins::default(), observe, async { Ok(reply(A)) })
            .await
            .unwrap();
        for delay in [10, 500] {
            let leader = table.read("a", &[9], &pins, observe, std::future::pending());
            let follower = table.read("a", &[9], &pins, observe, async { Ok(reply(A)) });
            let (expired, retried) = tokio::join!(biased;
                tokio::time::timeout(Duration::from_millis(delay), leader), follower);
            assert!(expired.is_err());
            assert_eq!(retried.unwrap().1, 1);
        }
        let call = || {
            table.read("a", &[9], &pins, observe, async {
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
        let call = || table.read("a", &[9], &logs, |_| {}, async { Ok(reply(A)) });
        let (error, other) = tokio::join!(biased;
            table.read("a", &[9], &logs, |_| {}, async {
                tokio::task::yield_now().await;
                Err(RpcError::Rpc("unavailable".into()))
            }),
            call()
        );
        assert!(error.is_err());
        assert_eq!(other.unwrap().1, 1);
        for delay in [10, 500] {
            let stalled = table.read("a", &[9], &logs, |_| {}, std::future::pending());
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
