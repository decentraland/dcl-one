//! Read one verified prefix for a solo or grouped walk. The caller chooses
//! the target and supplies a checkpoint from durable history. A change of
//! branch requires recovery before any returned logs can be committed.

use std::collections::HashMap;

use anyhow::Context;

use crate::logs::{LogGroup, LogSource, Read, Window};
use crate::rpc::{BlockHeader, RpcLog, hex_to_i64};

/// The end hash is accepted only after the closing witness. A stable window
/// with a changed predecessor sets `diverged`. The caller must recover
/// before committing any returned logs.
pub struct VerifiedWindow {
    pub window: Window,
    pub times: HashMap<i64, i64>,
    pub header: BlockHeader,
    pub requests: usize,
    pub diverged: bool,
}

/// Logs at the window end can use the opening header's timestamp when
/// they name its hash. The closing check still has to confirm that header.
/// Keep the original logs intact for routing and shadow comparisons.
pub async fn window_times(
    source: &dyn LogSource,
    logs: &[RpcLog],
    opening: &BlockHeader,
) -> anyhow::Result<Read<HashMap<i64, i64>>> {
    let mut pending = logs;
    let height =
        i64::try_from(opening.number).context("window height exceeds the signed cursor range")?;
    while let Some((log, rest)) = pending.split_last() {
        if log.block_timestamp.is_some()
            || hex_to_i64(&log.block_number) != Some(height)
            || !log
                .block_hash
                .as_ref()
                .is_some_and(|hash| hash.eq_ignore_ascii_case(&opening.hash))
        {
            break;
        }
        pending = rest;
    }
    let mut times = source.block_times(pending).await?;
    if pending.len() < logs.len() {
        // A different log at this height may have supplied its own time.
        times.value.entry(height).or_insert(opening.timestamp);
    }
    Ok(times)
}

/// Validate the prefix and its ordered log positions before reading times or committing.
pub fn check_coverage(from: u64, to: u64, reached: u64, logs: &[RpcLog]) -> anyhow::Result<()> {
    anyhow::ensure!(
        super::coverage::fits(
            from <= reached,
            reached <= to,
            i64::try_from(reached).is_ok()
        ),
        "source ended at {reached} outside requested range [{from}..={to}] or signed cursor range"
    );
    let range = i64::try_from(from)?..=i64::try_from(reached)?;
    let mut previous = None;
    for log in logs {
        let position = (
            hex_to_i64(&log.block_number).context("invalid log height")?,
            hex_to_i64(&log.log_index).context("invalid log index")?,
        );
        anyhow::ensure!(
            range.contains(&position.0)
                && (0..=i64::from(i32::MAX)).contains(&position.1)
                && previous.is_none_or(|(block, index)| super::ordered::follows(
                    block < position.0,
                    block == position.0,
                    index < position.1
                )),
            "invalid or unordered log position {position:?}"
        );
        previous = Some(position);
    }
    Ok(())
}

/// The solo and shared walks require the same chain evidence. An endpoint
/// must answer from one branch between equal headers at `to`. The finalized
/// header can open that bracket only at the very same height. A narrowed
/// range needs its own end header inside the original bracket.
pub async fn read_window(
    source: &dyn LogSource,
    from: u64,
    to: u64,
    groups: &[LogGroup],
    chunk: &mut usize,
    finalized: &mut Option<BlockHeader>,
    checkpoint: Option<(i64, &str)>,
) -> anyhow::Result<VerifiedWindow> {
    anyhow::ensure!(from <= to, "inverted scan range");
    let mut requests = 0;
    // A shortened window can ask for the same upper bound again after
    // committing a prefix. Open the next bracket with a fresh header.
    let before = match finalized.take_if(|f| f.number == to) {
        Some(f) => f,
        None => {
            let read = source.header(to).await?;
            requests += read.requests;
            read.value
        }
    };
    anyhow::ensure!(before.number == to, "window opening header mismatch");
    let window = source
        .window(from, to, groups, chunk)
        .await
        .with_context(|| format!("eth_getLogs [{from}, {to}]"))?;
    requests += window.requests;
    check_coverage(from, to, window.reached, &window.logs)?;
    // Keep at most two reads in flight. Timestamp batches and the prefix
    // header share one lane. The predecessor depends only on the opening
    // checkpoint. Both lanes must finish inside the original bracket.
    let prefix = async {
        let times = window_times(source, &window.logs, &before)
            .await
            .context("block times")?;
        let reached = if window.reached == to {
            None
        } else {
            Some(source.header(window.reached).await?)
        };
        Ok::<_, anyhow::Error>((times, reached))
    };
    let predecessor = async {
        let Some((number, hash)) = checkpoint else {
            return Ok::<_, anyhow::Error>((false, 0));
        };
        let read = source
            .header(u64::try_from(number).context("negative checkpoint height")?)
            .await?;
        Ok((!read.value.hash.eq_ignore_ascii_case(hash), read.requests))
    };
    // Poll the prefix first for deterministic scripted header queues.
    // Production correctness depends only on both lanes finishing before close.
    let ((times, reached), (diverged, checked)) = tokio::try_join!(biased; prefix, predecessor)?;
    requests += times.requests + checked;
    let reached = reached.map(|read| {
        requests += read.requests;
        read.value
    });
    // A fresh closing observation must follow every successful interior read.
    let after = source.header(to).await?;
    requests += after.requests;
    anyhow::ensure!(
        before.same_block(&after.value),
        "chain changed while fetching window"
    );
    let header = reached.unwrap_or(after.value);
    anyhow::ensure!(
        header.number == window.reached,
        "window end header mismatch"
    );
    Ok(VerifiedWindow {
        window,
        times: times.value,
        header,
        requests,
        diverged,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::RpcError;
    use std::{collections::VecDeque, sync::Mutex};

    fn header(number: u64, hash: &str) -> BlockHeader {
        BlockHeader {
            number,
            hash: hash.into(),
            timestamp: 42,
        }
    }

    #[derive(Default)]
    struct Source {
        reached: u64,
        headers: Mutex<VecDeque<BlockHeader>>,
        delayed: bool,
        time_requests: usize,
        fail_times: bool,
        predecessor_ms: Option<u64>,
    }

    #[async_trait::async_trait]
    impl LogSource for Source {
        async fn chain_id(&self) -> Result<Read<u64>, RpcError> {
            panic!("unexpected chain id")
        }
        async fn head(&self) -> Result<Read<u64>, RpcError> {
            panic!("unexpected head")
        }
        async fn finalized(&self) -> Result<Read<BlockHeader>, RpcError> {
            panic!("unexpected finalized read")
        }
        async fn header(&self, number: u64) -> Result<Read<BlockHeader>, RpcError> {
            let value = self
                .headers
                .lock()
                .unwrap()
                .pop_front()
                .expect("extra header read");
            assert_eq!(number, value.number);
            if self.delayed {
                let ms = if number == 1 {
                    self.predecessor_ms.unwrap_or(100)
                } else {
                    100
                };
                tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
            }
            Ok(Read { value, requests: 1 })
        }
        async fn window(
            &self,
            from: u64,
            to: u64,
            _groups: &[LogGroup],
            _chunk: &mut usize,
        ) -> Result<Window, RpcError> {
            assert_eq!((from, to), (2, 9));
            Ok(Window {
                reached: self.reached,
                requests: 3,
                ..Default::default()
            })
        }
        async fn block_times(&self, logs: &[RpcLog]) -> Result<Read<HashMap<i64, i64>>, RpcError> {
            assert!(logs.is_empty());
            if self.delayed {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            if self.fail_times {
                return Err(RpcError::Rpc("times unavailable".into()));
            }
            Ok(Read {
                value: HashMap::new(),
                requests: self.time_requests,
            })
        }
    }

    #[tokio::test(start_paused = true)]
    async fn checkpoint_overlaps_times_but_closing_header_waits_for_both() {
        let source = Source {
            reached: 9,
            delayed: true,
            time_requests: 1,
            headers: Mutex::new([header(1, "previous"), header(9, "tip")].into()),
            ..Default::default()
        };
        let start = tokio::time::Instant::now();
        let read = read_window(
            &source,
            2,
            9,
            &[],
            &mut 1,
            &mut Some(header(9, "tip")),
            Some((1, "previous")),
        )
        .await
        .unwrap();
        // The 200 ms timestamp lane overlaps the 100 ms predecessor, then close takes 100 ms.
        assert!((300..310).contains(&start.elapsed().as_millis()));
        assert_eq!(read.requests, 6);
        assert!(!read.diverged);
    }

    fn shortened_source(predecessor_ms: u64, fail_times: bool) -> Source {
        Source {
            reached: 6,
            delayed: true,
            time_requests: 1,
            fail_times,
            predecessor_ms: Some(predecessor_ms),
            headers: Mutex::new(
                [header(1, "previous"), header(6, "prefix"), header(9, "tip")].into(),
            ),
        }
    }

    async fn shortened(source: &Source) -> anyhow::Result<VerifiedWindow> {
        read_window(
            source,
            2,
            9,
            &[],
            &mut 1,
            &mut Some(header(9, "tip")),
            Some((1, "previous")),
        )
        .await
    }

    #[tokio::test(start_paused = true)]
    async fn shortened_window_closes_after_the_slower_lane() {
        for (predecessor_ms, expected) in [(100, 400), (500, 600)] {
            let source = shortened_source(predecessor_ms, false);
            let start = tokio::time::Instant::now();
            assert_eq!(shortened(&source).await.unwrap().requests, 7);
            assert!((expected..expected + 10).contains(&start.elapsed().as_millis()));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn failed_times_cancel_the_slow_predecessor_before_prefix_or_close() {
        let source = shortened_source(500, true);
        let start = tokio::time::Instant::now();
        let error = shortened(&source).await.err().unwrap();
        assert!(format!("{error:#}").contains("times unavailable"));
        assert!((200..210).contains(&start.elapsed().as_millis()));
        assert_eq!(source.headers.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn inverted_range_is_rejected_before_any_read() {
        let result = read_window(&Source::default(), 9, 2, &[], &mut 1, &mut None, None).await;
        assert_eq!(result.err().unwrap().to_string(), "inverted scan range");
    }

    #[tokio::test]
    async fn matching_finalized_header_opens_once_but_still_requires_a_closing_read() {
        let source = Source {
            reached: 9,
            headers: Mutex::new([header(9, "tip")].into()),
            ..Default::default()
        };
        let mut finalized = Some(header(9, "tip"));
        let read = read_window(&source, 2, 9, &[], &mut 1, &mut finalized, None)
            .await
            .unwrap();
        assert!(finalized.is_none());
        assert_eq!(read.requests, 4);
        assert_eq!(read.header, header(9, "tip"));
        assert!(!read.diverged);
    }

    #[test]
    fn header_witness_ignores_only_hex_case() {
        let a = header(1, "0xab");
        let mut b = header(1, "0xAB");
        assert!(a.same_block(&b));
        b.timestamp += 1;
        assert!(!a.same_block(&b));
        assert!(!a.same_block(&header(2, "0xab")));
        assert!(!a.same_block(&header(1, "0xac")));
    }

    #[tokio::test]
    async fn checkpoint_hash_casing_does_not_require_recovery() {
        // Model a source without normalization. RPC decoding and the database
        // schema both enforce lowercase hashes for production checkpoints.
        let source = Source {
            reached: 9,
            headers: Mutex::new([header(1, "0xAb"), header(9, "tip")].into()),
            ..Default::default()
        };
        let read = read_window(
            &source,
            2,
            9,
            &[],
            &mut 1,
            &mut Some(header(9, "tip")),
            Some((1, "0xaB")),
        )
        .await
        .unwrap();
        assert!(!read.diverged);
    }

    #[tokio::test]
    async fn shorter_prefix_uses_its_own_header_and_reports_a_changed_checkpoint() {
        let source = Source {
            reached: 6,
            headers: Mutex::new(
                [
                    header(9, "tip"),
                    header(6, "prefix"),
                    header(1, "replacement"),
                    header(9, "tip"),
                ]
                .into(),
            ),
            ..Default::default()
        };
        let mut finalized = Some(header(10, "later"));
        let read = read_window(
            &source,
            2,
            9,
            &[],
            &mut 1,
            &mut finalized,
            Some((1, "previous")),
        )
        .await
        .unwrap();
        assert_eq!(read.header, header(6, "prefix"));
        assert_eq!(read.requests, 7);
        assert!(read.diverged);
        assert_eq!(finalized, Some(header(10, "later")));
    }

    #[tokio::test]
    async fn changed_closing_header_rejects_the_entire_window() {
        let source = Source {
            reached: 9,
            headers: Mutex::new([header(9, "old"), header(9, "new")].into()),
            ..Default::default()
        };
        let result = read_window(&source, 2, 9, &[], &mut 1, &mut None, None).await;
        assert_eq!(
            result.err().unwrap().to_string(),
            "chain changed while fetching window"
        );
    }
}
