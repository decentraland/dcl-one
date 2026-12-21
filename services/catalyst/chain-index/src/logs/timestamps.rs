//! Only coalesce concurrent, hash-pinned timestamp lookups. No header
//! used as a freshness or branch witness passes through this table.

use crate::rpc::{BlockHeader, HEADER_BATCH, RpcError, RpcLog, hex_to_i64};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

type Headers = HashMap<u64, BlockHeader>;
type Key = Arc<(String, Vec<(u64, String)>)>;
type Reply = Result<(Headers, usize), RpcError>;

/// One table per network supervisor. Endpoint strings remain private.
#[derive(Default)]
pub struct TimestampFlights {
    active: Mutex<HashMap<Key, broadcast::Sender<Headers>>>,
}

fn key(url: &str, heights: &[u64], logs: &[RpcLog]) -> Option<Key> {
    if heights.is_empty() || heights.len() > HEADER_BATCH {
        return None;
    }
    let mut hashes = vec![None; heights.len()];
    for log in logs {
        let number = u64::try_from(hex_to_i64(&log.block_number)?).ok()?;
        if let Ok(i) = heights.binary_search(&number) {
            let hash = log.block_hash.as_deref()?;
            let hex = hash.strip_prefix("0x")?;
            if hex.len() != 64
                || !hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                || hashes[i].is_some_and(|previous| previous != hash)
            {
                return None;
            }
            hashes[i] = Some(hash);
        }
    }
    let blocks = heights
        .iter()
        .zip(hashes)
        .map(|(&n, hash)| Some((n, hash?.to_owned())))
        .collect::<Option<_>>()?;
    Some(Arc::new((url.to_owned(), blocks)))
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
            .expect("timestamp flights")
            .remove(&self.key);
    }
}

impl TimestampFlights {
    pub(super) async fn read(
        &self,
        url: &str,
        heights: &[u64],
        logs: &[RpcLog],
        request: impl Future<Output = Reply>,
    ) -> Reply {
        let Some(key) = key(url, heights, logs) else {
            return request.await;
        };
        let receiver = {
            let mut active = self.active.lock().expect("timestamp flights");
            if let Some(sender) = active.get(&key) {
                Some(sender.subscribe())
            } else {
                active.insert(key.clone(), broadcast::channel(1).0);
                None
            }
        };
        if let Some(mut receiver) = receiver {
            if let Ok(Ok(headers)) =
                tokio::time::timeout(Duration::from_millis(250), receiver.recv()).await
            {
                return Ok((headers, 0));
            }
            return request.await;
        }
        let leader = Leader { table: self, key };
        let (headers, sends) = request.await?;
        if headers.len() == heights.len()
            && leader.key.1.iter().all(|(height, hash)| {
                headers
                    .get(height)
                    .is_some_and(|h| h.number == *height && h.hash.eq_ignore_ascii_case(hash))
            })
        {
            let active = self.active.lock().expect("timestamp flights");
            if let Some(sender) = active.get(&leader.key)
                && sender.receiver_count() != 0
            {
                let _ = sender.send(headers.clone());
            }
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

    #[tokio::test(start_paused = true)]
    async fn matching_batches_send_once_then_read_fresh() {
        let table = TimestampFlights::default();
        let logs = [log(A)];
        let call = || {
            table.read("a", &[9], &logs, async {
                tokio::task::yield_now().await;
                Ok(reply(A))
            })
        };
        let (a, b, c) = tokio::join!(biased; call(), call(), call());
        let (headers, sends) = a.unwrap();
        assert_eq!(sends, 1);
        for other in [b, c] {
            assert_eq!(other.unwrap(), (headers.clone(), 0));
        }
        assert_eq!(call().await.unwrap().1, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn different_endpoints_hashes_or_wrong_branch_never_supply_a_result() {
        let table = TimestampFlights::default();
        let logs = [log(A)];
        let different = [log(B)];
        assert!(key("a", &[9], &[log(A), log(B)]).is_none());
        assert!(key("a", &[9], &[log("")]).is_none());
        assert!(key("a", &[9, 10], &logs).is_none());
        for (url, peer, returned) in [("b", &logs, A), ("a", &different, A), ("a", &logs, B)] {
            let (first, second) = tokio::join!(biased;
                table.read("a", &[9], &logs, async {
                    tokio::task::yield_now().await;
                    Ok(reply(returned))
                }),
                table.read(url, &[9], peer, async { Ok(reply(C)) }),
            );
            assert_eq!(first.unwrap().1, 1);
            assert_eq!(second.unwrap(), reply(C));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn failure_cancellation_and_delay_leave_followers_independent() {
        let table = TimestampFlights::default();
        let logs = [log(A)];
        let call = || table.read("a", &[9], &logs, async { Ok(reply(A)) });
        let (error, other) = tokio::join!(biased;
            table.read("a", &[9], &logs, async {
                tokio::task::yield_now().await;
                Err(RpcError::Rpc("unavailable".into()))
            }),
            call()
        );
        assert!(error.is_err());
        assert_eq!(other.unwrap().1, 1);
        for delay in [10, 500] {
            let stalled = table.read("a", &[9], &logs, std::future::pending());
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
