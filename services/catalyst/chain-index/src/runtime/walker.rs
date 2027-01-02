//! Read one verified prefix for a solo or grouped walk. The caller chooses
//! the target and supplies a checkpoint from durable history. A change of
//! branch requires recovery before any returned logs can be committed.

use std::collections::HashMap;

use anyhow::Context;

use crate::logs::{LogGroup, LogSource, Read, Window};
use crate::rpc::{BlockHeader, RpcLog, hex_to_i64};

/// The end hash is accepted only after the closing witness. A stable window
/// with a changed predecessor sets `diverged`. The caller must recover
/// before committing any returned logs. When adding verification fields,
/// audit `shop::market::chain_walk`, `shop::market::chain_group` and
/// `land_authz::indexer`, which each read only the fields they know.
#[non_exhaustive]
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

/// Evidence supplied for one height. The ordered walker needs just one
/// accumulator. LAND checks one height at a time before filling its times. Callers
/// decide which timestamps are missing before merging observations.
#[derive(Default)]
pub struct BlockEvidence<'a> {
    height: Option<i64>,
    hash: Option<&'a str>,
    timestamp: Option<i64>,
}

impl<'a> BlockEvidence<'a> {
    pub fn observe(
        &mut self,
        height: i64,
        hash: Option<&'a str>,
        timestamp: Option<i64>,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.height.is_none_or(|n| n == height),
            "mixed block heights"
        );
        self.height = Some(height);
        if let Some(hash) = hash {
            anyhow::ensure!(
                self.hash
                    .is_none_or(|value| value.eq_ignore_ascii_case(hash)),
                "conflicting log hashes at {height}"
            );
            self.hash = Some(hash);
        }
        if let Some(timestamp) = timestamp {
            anyhow::ensure!(
                self.timestamp.is_none_or(|value| value == timestamp),
                "conflicting log timestamps at {height}"
            );
            self.timestamp = Some(timestamp);
        }
        Ok(())
    }

    pub fn matches(&self, header: &BlockHeader) -> bool {
        self.height
            .is_some_and(|height| u64::try_from(height) == Ok(header.number))
            && self
                .hash
                .is_none_or(|hash| hash.eq_ignore_ascii_case(&header.hash))
            && self.timestamp.is_none_or(|time| time == header.timestamp)
    }
}

/// Check ordering and block evidence before timestamp resolution combines logs by height.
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
    let mut evidence = BlockEvidence::default();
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
        // Logs at a height are contiguous. A missing field must not erase
        // evidence supplied by an earlier log in the same block.
        if previous.is_some_and(|(height, _)| height != position.0) {
            evidence = BlockEvidence::default();
        }
        let timestamp = log
            .block_timestamp
            .as_deref()
            .map(|s| hex_to_i64(s).context("invalid log timestamp"))
            .transpose()?;
        evidence.observe(position.0, log.block_hash.as_deref(), timestamp)?;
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
        let reached = if window.reached == to {
            None
        } else {
            let header = source.header(window.reached).await?;
            anyhow::ensure!(
                header.value.number == window.reached,
                "window end header mismatch"
            );
            Some(header)
        };
        let end = reached.as_ref().map_or(&before, |read| &read.value);
        let times = window_times(source, &window.logs, end)
            .await
            .context("block times")?;
        Ok::<_, anyhow::Error>((times, reached))
    };
    let predecessor = async {
        let Some((number, hash)) = checkpoint else {
            return Ok::<_, anyhow::Error>((false, 0));
        };
        let number = u64::try_from(number).context("negative checkpoint height")?;
        let read = source.header(number).await?;
        anyhow::ensure!(read.value.number == number, "checkpoint height mismatch");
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
    // The closing header says nothing about a shortened end, whose hash becomes
    // the cursor's. Read from one node on another branch, it would make the
    // chain's own hash look like a reorg.
    if let Some(end) = &reached {
        let again = source.header(end.number).await?;
        requests += again.requests;
        anyhow::ensure!(
            end.same_block(&again.value),
            "block {} answered two hashes or times",
            end.number
        );
    }
    // A fresh closing observation must follow every successful interior read.
    let after = source.header(to).await?;
    requests += after.requests;
    anyhow::ensure!(
        before.same_block(&after.value),
        "chain changed while fetching window"
    );
    let header = reached.unwrap_or(after.value);
    check_end_evidence(&window.logs, &times.value, &header)?;
    Ok(VerifiedWindow {
        window,
        times: times.value,
        header,
        requests,
        diverged,
    })
}

/// Compare the supplied and resolved times and hashes of a covered,
/// ordered prefix against its independently witnessed end.
pub fn check_end_evidence(
    logs: &[RpcLog],
    times: &HashMap<i64, i64>,
    header: &BlockHeader,
) -> anyhow::Result<()> {
    // Positions are ordered. Only the trailing logs can name the end
    // block. Check all supplied evidence before a caller can advance.
    let end = i64::try_from(header.number)?;
    for log in logs
        .iter()
        .rev()
        .take_while(|log| hex_to_i64(&log.block_number) == Some(end))
    {
        if let Some(hash) = &log.block_hash {
            anyhow::ensure!(
                hash.eq_ignore_ascii_case(&header.hash),
                "end log hash mismatch"
            );
        }
        if let Some(timestamp) = &log.block_timestamp {
            anyhow::ensure!(
                hex_to_i64(timestamp) == Some(header.timestamp),
                "end log timestamp mismatch"
            );
        }
    }
    if let Some(time) = times.get(&end) {
        anyhow::ensure!(*time == header.timestamp, "end time mismatch");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::RpcError;
    use std::{collections::VecDeque, sync::Mutex};

    fn at(number: u64, hash: &str) -> (u64, BlockHeader) {
        (number, header(number, hash))
    }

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
        headers: Mutex<VecDeque<(u64, BlockHeader)>>,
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
            let (requested, value) = self
                .headers
                .lock()
                .unwrap()
                .pop_front()
                .expect("extra header read");
            assert_eq!(number, requested);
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
            if self.delayed {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            if self.fail_times {
                return Err(RpcError::Rpc("times unavailable".into()));
            }
            let mut value = HashMap::new();
            let mut requests = self.time_requests;
            for log in logs {
                let timestamp = log
                    .block_timestamp
                    .as_deref()
                    .map(|s| hex_to_i64(s).unwrap())
                    .unwrap_or_else(|| {
                        requests += 1;
                        123
                    });
                value.insert(hex_to_i64(&log.block_number).unwrap(), timestamp);
            }
            Ok(Read { value, requests })
        }
    }

    #[tokio::test]
    async fn opening_time_only_fills_missing_times_for_the_same_block() {
        let source = Source::default();
        let opening = header(9, "0xab");
        let mut log = RpcLog {
            address: String::new(),
            topics: vec![],
            data: String::new(),
            block_number: "0x9".into(),
            log_index: "0x1".into(),
            block_timestamp: None,
            block_hash: Some("0xAB".into()),
            transaction_hash: None,
        };
        let read = window_times(&source, std::slice::from_ref(&log), &opening)
            .await
            .unwrap();
        assert_eq!((read.requests, read.value[&9]), (0, 42));

        let mut supplied = log.clone();
        supplied.log_index = "0x0".into();
        supplied.block_timestamp = Some("0x63".into());
        let read = window_times(&source, &[supplied, log.clone()], &opening)
            .await
            .unwrap();
        assert_eq!((read.requests, read.value[&9]), (0, 99));

        for (height, hash) in [(9, Some("0xac")), (8, Some("0xab")), (9, None)] {
            log.block_number = format!("0x{height:x}");
            log.block_hash = hash.map(str::to_owned);
            let read = window_times(&source, std::slice::from_ref(&log), &opening)
                .await
                .unwrap();
            assert_eq!(read.requests, 1);
            assert_eq!(read.value, HashMap::from([(height, 123)]));
        }
    }

    #[tokio::test]
    async fn rejects_wrong_opening_and_shortened_end_heights() {
        for (headers, expected) in [
            (
                vec![(9, header(8, "tip"))],
                "window opening header mismatch",
            ),
            (
                vec![at(9, "tip"), (6, header(7, "prefix")), at(9, "tip")],
                "window end header mismatch",
            ),
        ] {
            let source = Source {
                reached: 6,
                headers: Mutex::new(headers.into()),
                ..Default::default()
            };
            let result = read_window(&source, 2, 9, &[], &mut 1, &mut None, None).await;
            assert_eq!(result.err().unwrap().to_string(), expected);
        }
    }

    #[tokio::test]
    async fn rejects_prefix_outside_either_bound_before_reading_more_headers() {
        for reached in [1, 10] {
            let source = Source {
                reached,
                ..Default::default()
            };
            let result = read_window(
                &source,
                2,
                9,
                &[],
                &mut 1,
                &mut Some(header(9, "tip")),
                None,
            )
            .await;
            assert_eq!(
                result.err().unwrap().to_string(),
                format!(
                    "source ended at {reached} outside requested range [2..=9] or signed cursor range"
                )
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn checkpoint_overlaps_times_but_closing_header_waits_for_both() {
        let source = Source {
            reached: 9,
            delayed: true,
            time_requests: 1,
            headers: Mutex::new([at(1, "previous"), at(9, "tip")].into()),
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
                [
                    at(6, "prefix"),
                    at(1, "previous"),
                    at(6, "prefix"),
                    at(9, "tip"),
                ]
                .into(),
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
        for (predecessor_ms, expected) in [(100, 500), (500, 700)] {
            let source = shortened_source(predecessor_ms, false);
            let start = tokio::time::Instant::now();
            assert_eq!(shortened(&source).await.unwrap().requests, 8);
            assert!((expected..expected + 10).contains(&start.elapsed().as_millis()));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn failed_times_cancel_the_slow_predecessor_before_close() {
        let source = shortened_source(500, true);
        let start = tokio::time::Instant::now();
        let error = shortened(&source).await.err().unwrap();
        assert!(format!("{error:#}").contains("times unavailable"));
        assert!((300..310).contains(&start.elapsed().as_millis()));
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
            headers: Mutex::new([at(9, "tip")].into()),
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
            headers: Mutex::new([at(1, "0xAb"), at(9, "tip")].into()),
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
                    at(9, "tip"),
                    at(6, "prefix"),
                    at(1, "replacement"),
                    at(6, "prefix"),
                    at(9, "tip"),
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
        assert_eq!(read.requests, 8);
        assert!(read.diverged);
        assert_eq!(finalized, Some(header(10, "later")));
    }

    /// No log or closing header witnesses the end of a shortened range. One
    /// answer from another branch must not become a cursor's hash.
    #[tokio::test]
    async fn a_shortened_end_that_answers_two_hashes_rejects_the_window() {
        for hashes in [["stray", "prefix"], ["prefix", "stray"]] {
            let source = Source {
                reached: 6,
                headers: Mutex::new([at(6, hashes[0]), at(6, hashes[1]), at(9, "tip")].into()),
                ..Default::default()
            };
            let opening = &mut Some(header(9, "tip"));
            let result = read_window(&source, 2, 9, &[], &mut 1, opening, None).await;
            let error = result.err().expect("a hash of two answers").to_string();
            assert!(error.contains("two hashes"), "{error}");
        }
    }

    #[test]
    fn evidence_checks_the_height_and_each_supplied_field() {
        let mut evidence = BlockEvidence::default();
        evidence.observe(6, Some("0xaB"), None).unwrap();
        evidence.observe(6, None, Some(42)).unwrap();
        assert!(evidence.matches(&header(6, "0xAb")));
        assert!(!evidence.matches(&header(5, "0xab")));
        assert!(!evidence.matches(&header(6, "0xcd")));
        assert!(!evidence.matches(&BlockHeader {
            timestamp: 43,
            ..header(6, "0xab")
        }));
        assert!(evidence.observe(7, None, None).is_err());
    }

    #[test]
    fn block_evidence_survives_gaps_and_resets_at_the_next_height() {
        let first = RpcLog {
            address: String::new(),
            topics: vec![],
            data: String::new(),
            block_number: "0x5".into(),
            log_index: "0x0".into(),
            block_hash: Some("0xab".into()),
            block_timestamp: Some("0x2a".into()),
            transaction_hash: None,
        };
        let mut logs = [first.clone(), first.clone(), first.clone(), first];
        logs[1].log_index = "0x1".into();
        logs[1].block_hash = None;
        logs[1].block_timestamp = None;
        logs[2].log_index = "0x2".into();
        logs[2].block_hash = Some("0xAB".into());
        logs[2].block_timestamp = Some("0x02A".into());
        logs[3].block_number = "0x6".into();
        logs[3].block_hash = Some("0xcd".into());
        logs[3].block_timestamp = Some("0x2b".into());
        check_coverage(2, 9, 6, &logs).unwrap();

        logs[2].block_hash = Some("0xcd".into());
        assert!(check_coverage(2, 9, 6, &logs).is_err());
        logs[2].block_hash = None;
        logs[2].block_timestamp = Some("0x2b".into());
        assert!(check_coverage(2, 9, 6, &logs).is_err());
        logs[2].block_timestamp = Some("invalid".into());
        assert!(check_coverage(2, 9, 6, &logs).is_err());
    }

    #[test]
    fn every_end_log_and_the_resolved_time_must_agree_with_the_header() {
        let end = header(6, "0xab");
        let mut times = HashMap::from([(6, 42)]);
        let last = RpcLog {
            address: String::new(),
            topics: vec![],
            data: String::new(),
            block_number: "0x6".into(),
            log_index: "0x1".into(),
            block_hash: Some("0xAB".into()),
            block_timestamp: None,
            transaction_hash: None,
        };
        let mut first = last.clone();
        first.log_index = "0x0".into();
        first.block_timestamp = Some("0x2a".into());
        first.block_hash = Some("0xcd".into());
        assert!(check_end_evidence(&[first.clone(), last.clone()], &times, &end).is_err());
        first.block_number = "0x5".into();
        let logs = [first, last];
        check_end_evidence(&logs, &times, &end).unwrap();
        times.insert(6, 99);
        assert_eq!(
            check_end_evidence(&logs, &times, &end)
                .unwrap_err()
                .to_string(),
            "end time mismatch"
        );
    }

    #[tokio::test]
    async fn rejects_a_checkpoint_at_the_wrong_height_even_if_the_hash_matches() {
        let source = Source {
            reached: 9,
            headers: Mutex::new([at(9, "tip"), (1, header(2, "parent")), at(9, "tip")].into()),
            ..Default::default()
        };
        let result = read_window(&source, 2, 9, &[], &mut 1, &mut None, Some((1, "parent"))).await;
        assert_eq!(
            result.err().unwrap().to_string(),
            "checkpoint height mismatch"
        );
    }

    #[tokio::test]
    async fn changed_closing_header_rejects_the_entire_window() {
        let source = Source {
            reached: 9,
            headers: Mutex::new([at(9, "old"), at(9, "new")].into()),
            ..Default::default()
        };
        let result = read_window(&source, 2, 9, &[], &mut 1, &mut None, None).await;
        assert_eq!(
            result.err().unwrap().to_string(),
            "chain changed while fetching window"
        );
    }
}
