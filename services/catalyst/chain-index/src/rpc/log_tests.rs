//! Log reads against endpoints of several nodes. Each fake node answers the
//! calls of a batch one after another, in the order the client sent them.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use axum::http::StatusCode;

use super::header_tests::serve;
use super::*;

const ADDRESS: &str = "0x00000000000000000000000000000000000000aa";
const TOPIC: &str = "0x00000000000000000000000000000000000000000000000000000000000000bb";

fn hash(number: u64) -> String {
    format!("0x{number:064x}")
}

fn header(number: u64, hash: String) -> BlockHeader {
    BlockHeader {
        number,
        hash,
        timestamp: 16,
    }
}

fn quantity(value: &Value) -> u64 {
    u64::try_from(hex_to_i64(value.as_str().unwrap()).unwrap()).unwrap()
}

fn result(call: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": call["id"], "result": result })
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// The answer of a node with the blocks through `head` and one log in each
/// block of `logs`: a range past its head is no error.
fn node(call: &Value, head: u64, logs: &[u64]) -> Value {
    if call["method"] == "eth_getBlockByNumber" {
        let number = quantity(&call["params"][0]);
        let block = (number <= head).then(
            || json!({ "number": format!("0x{number:x}"), "hash": hash(number), "timestamp": "0x10" }),
        );
        return result(call, json!(block));
    }
    let filter = &call["params"][0];
    let range = quantity(&filter["fromBlock"])..=quantity(&filter["toBlock"]).min(head);
    let found: Vec<Value> = logs
        .iter()
        .filter(|block| range.contains(block))
        .map(|block| json!({ "address": ADDRESS, "topics": [TOPIC], "data": "0x", "blockNumber": format!("0x{block:x}"), "logIndex": "0x0" }))
        .collect();
    result(call, json!(found))
}

/// The answer of a node on another branch, which has no log.
fn other_branch(call: &Value) -> Value {
    let mut answer = node(call, 1_000, &[]);
    if let Some(block) = answer["result"].as_object_mut() {
        block["hash"] = json!(hash(1 << 60));
    }
    answer
}

/// The width of the range a batch asks for.
fn width(batch: &Value) -> u64 {
    let logs = batch.as_array().unwrap().iter();
    let filter = logs
        .filter(|call| call["method"] == "eth_getLogs")
        .map(|call| &call["params"][0])
        .next()
        .unwrap();
    quantity(&filter["toBlock"]) - quantity(&filter["fromBlock"]) + 1
}

fn recorded() -> (
    dcl_metrics::PrometheusHandle,
    dcl_metrics::PrometheusRecorder,
) {
    let recorder = dcl_metrics::Registry::new(&[FAMILIES])
        .unwrap()
        .builder(dcl_metrics::PrometheusBuilder::new())
        .unwrap()
        .build_recorder();
    (recorder.handle(), recorder)
}

fn refusals(handle: &dcl_metrics::PrometheusHandle, reason: &str) -> u64 {
    let sample = format!(r#"catalyst_chain_rpc_refusals_total{{reason="{reason}"}} "#);
    let scrape = handle.render();
    scrape
        .lines()
        .find_map(|line| line.strip_prefix(&sample))
        .map_or(0, |count| count.parse().unwrap())
}

/// The node searches the logs before it has the last block, and has it by
/// the time it runs the next call.
#[tokio::test]
async fn a_block_that_arrives_during_the_batch_is_never_left_out() {
    let head = Arc::new(AtomicU64::new(199));
    let url = serve({
        let head = head.clone();
        move |body| {
            let answers = body.as_array().unwrap().iter().map(|call| {
                let answer = node(call, head.load(Ordering::SeqCst), &[150, 200]);
                head.store(200, Ordering::SeqCst);
                answer
            });
            (StatusCode::OK, answers.collect())
        }
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let (logs, upper, sent) = Rpc::at(&http, &url)
        .get_logs_matching(100, 200, &json!([ADDRESS]), &json!([TOPIC]))
        .await
        .unwrap();
    assert_eq!(upper, 200);
    assert_eq!(logs.len(), 2, "the log of block 200 is read");
    assert_eq!(sent, 2);
}

/// Another node answers the next request. The range is the same, so the
/// caller sees one read of the whole range, also when the lagging node
/// refuses a range past its head, or answers the missing block with an error.
#[tokio::test]
async fn a_lagging_node_costs_one_more_request() {
    let http = crate::http::Outbound::for_tests();
    for (refuses, no_block) in [
        (false, None),
        (true, None),
        (false, Some("header not found")),
        (true, Some("Unknown block")),
    ] {
        let (handle, recorder) = recorded();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let seen = Arc::new(AtomicUsize::new(0));
        let url = serve({
            let seen = seen.clone();
            move |body| {
                let head = [199, 200][seen.fetch_add(1, Ordering::SeqCst).min(1)];
                let answers = body.as_array().unwrap().iter().map(|call| {
                    if refuses && head < 200 && call["method"] == "eth_getLogs" {
                        let message = "block range extends beyond current head block";
                        return error(call["id"].clone(), -32602, message);
                    }
                    if let Some(message) = no_block
                        && head < 200
                        && call["method"] == "eth_getBlockByNumber"
                    {
                        return error(call["id"].clone(), -32000, message);
                    }
                    node(call, head, &[200])
                });
                (StatusCode::OK, answers.collect())
            }
        })
        .await;
        let holds = Cooldowns::default();
        let rpc = Rpc::at(&http, &url).with_cooldowns(&holds);
        let read = rpc
            .get_logs_bounded(100, 200, &json!([ADDRESS]), &json!([TOPIC]), 2)
            .await;
        let (logs, upper, sent) = read.unwrap();
        assert_eq!((logs.len(), upper, sent), (1, 200, 2));
        assert_eq!(seen.load(Ordering::SeqCst), 2);
        assert_eq!(refusals(&handle, "log_end"), 1);
        assert!(holds.until(&url).is_none(), "a lagging node holds nothing");
    }
}

/// The repeats end with the request budget, or after two.
#[tokio::test]
async fn an_endpoint_that_stays_behind_is_refused() {
    let (handle, recorder) = recorded();
    let _recording = dcl_metrics::set_default_local_recorder(&recorder);
    let http = crate::http::Outbound::for_tests();
    let mut refused = 0;
    for (budget, expected) in [(1, 1), (2, 2), (usize::MAX, 3)] {
        let sent = AtomicUsize::new(0);
        let url = serve(|body| {
            let answers = body.as_array().unwrap().iter();
            (
                StatusCode::OK,
                answers.map(|call| node(call, 199, &[])).collect(),
            )
        })
        .await;
        let read = Rpc::at(&http, &url)
            .counting(&sent)
            .get_logs_bounded(100, 200, &json!([ADDRESS]), &json!([TOPIC]), budget)
            .await;
        assert!(
            matches!(read, Err(RpcError::BlockUnavailable(200))),
            "{read:?}"
        );
        assert_eq!(sent.load(Ordering::SeqCst), expected);
        refused += u64::try_from(expected).unwrap();
        assert_eq!(refusals(&handle, "log_end"), refused);
    }
}

/// A node that stays behind, or is on another branch, once the range was
/// narrowed ends the read with the narrower range, for a caller that keeps it
/// for its next pass.
#[tokio::test]
async fn a_narrowed_range_outlives_a_node_without_the_callers_block() {
    let http = crate::http::Outbound::for_tests();
    for (strays, budget, sends) in [
        (false, 10, 4),
        (true, 10, 2),
        (false, usize::MAX, 4),
        (true, usize::MAX, 2),
    ] {
        let sent = AtomicUsize::new(0);
        let url = serve(move |body| {
            let wide = width(&body) > 60;
            let answers = body.as_array().unwrap().iter().map(|call| {
                if wide && call["method"] == "eth_getLogs" {
                    return error(call["id"].clone(), -32000, "block range is too wide");
                }
                match (wide, strays) {
                    (true, _) => node(call, 200, &[]),
                    (false, true) => other_branch(call),
                    (false, false) => node(call, 199, &[]),
                }
            });
            (StatusCode::OK, answers.collect())
        })
        .await;
        let trusted = header(200, hash(200));
        let read = Rpc::at(&http, &url)
            .on_branch(Some(&trusted))
            .counting(&sent)
            .get_logs_bounded(100, 200, &json!([ADDRESS]), &json!([TOPIC]), budget)
            .await;
        let kept = match (&read, budget, strays) {
            (Err(RpcError::BlockUnavailable(200)), usize::MAX, false)
            | (Err(RpcError::OtherBranch(200)), usize::MAX, true) => true,
            (Err(RpcError::Budget { upper, requests }), 10, _) => {
                (*upper, *requests) == (150, sends)
            }
            _ => false,
        };
        assert!(kept, "{strays} {budget} {read:?}");
        assert_eq!(sent.load(Ordering::SeqCst), sends);
    }
}

/// The first address narrows the range. The node that reads the second one
/// stays behind, or is on another branch.
#[tokio::test]
async fn a_range_narrowed_by_one_address_is_kept_at_the_next_one() {
    use crate::logs::LogSource;
    let http = crate::http::Outbound::for_tests();
    let second = format!("0x{:040x}", 0xbb);
    for (strays, sends) in [(false, 5), (true, 3)] {
        let url = serve({
            let second = second.clone();
            move |body| {
                let calls = body.as_array().unwrap();
                let bad = calls.iter().any(|c| c["params"][0]["address"] == second);
                let answers = calls.iter().map(|call| {
                    if width(&body) > 60 && call["method"] == "eth_getLogs" {
                        return error(call["id"].clone(), -32000, "block range is too wide");
                    }
                    match (bad, strays) {
                        (false, _) => node(call, 200, &[]),
                        (true, true) => other_branch(call),
                        (true, false) => node(call, 199, &[]),
                    }
                });
                (StatusCode::OK, answers.collect())
            }
        })
        .await;
        let groups = [crate::logs::LogGroup {
            addresses: vec![ADDRESS.into(), second.clone()],
            topics: json!([TOPIC]),
        }];
        let trusted = header(200, hash(200));
        let source = crate::logs::RpcSource::new(Rpc::at(&http, &url));
        let read = source
            .archive_window(Some(&trusted), 100, 200, &groups, &mut 1, 10)
            .await;
        assert!(
            matches!(read, Err(RpcError::Budget { upper: 150, requests }) if requests == sends),
            "{strays} {read:?}"
        );
        // Without a narrower range the error is the node's own.
        let read = source
            .archive_window(Some(&trusted), 100, 150, &groups, &mut 1, 10)
            .await;
        let Err(RpcError::Counted { source, requests }) = read else {
            panic!("{strays} {read:?}");
        };
        assert_eq!(requests, sends - 1);
        assert!(matches!(
            (*source, strays),
            (RpcError::OtherBranch(200), true) | (RpcError::BlockUnavailable(200), false)
        ));
    }
}

/// Lets the other tasks run until `done`. It never sleeps, so a paused clock
/// stays still while the answers travel.
async fn spin(done: impl Fn() -> bool) {
    let limit = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !done() {
        assert!(std::time::Instant::now() < limit, "nothing happened");
        tokio::task::yield_now().await;
    }
}

/// The last repeat waits half a second, for an endpoint whose nodes all lag.
/// The first one is sent at once.
#[tokio::test]
async fn only_the_last_repeat_waits() {
    let (handle, recorder) = recorded();
    let _recording = dcl_metrics::set_default_local_recorder(&recorder);
    let url = serve(|body| {
        let calls = body.as_array().unwrap().iter();
        (
            StatusCode::OK,
            calls.map(|call| node(call, 199, &[])).collect(),
        )
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let sent = AtomicUsize::new(0);
    let rpc = Rpc::at(&http, &url).counting(&sent);
    let (address, topics) = (json!([ADDRESS]), json!([TOPIC]));
    tokio::time::pause();
    let read = rpc.get_logs_matching(100, 200, &address, &topics);
    tokio::pin!(read);
    // The reader counts an answer and sends the repeat, or starts the wait, in
    // one poll.
    for answers in [1, 2] {
        tokio::select! {
            biased;
            result = &mut read => panic!("read ended early: {result:?}"),
            () = spin(|| refusals(&handle, "log_end") == answers) => {}
        }
        assert_eq!(sent.load(Ordering::SeqCst), 2, "after answer {answers}");
    }
    let tick = std::time::Duration::from_millis(1);
    tokio::time::advance(LAGGING_NODE_DELAY - tick).await;
    tokio::select! {
        biased;
        result = &mut read => panic!("read ended early: {result:?}"),
        () = tokio::task::yield_now() => {}
    }
    assert_eq!(sent.load(Ordering::SeqCst), 2, "the wait is not over");
    // A timer fires at the end of its millisecond.
    tokio::time::advance(2 * tick).await;
    tokio::select! {
        biased;
        result = &mut read => {
            assert!(matches!(result, Err(RpcError::BlockUnavailable(200))), "{result:?}");
        }
        () = spin(|| false) => {}
    }
    assert_eq!(sent.load(Ordering::SeqCst), 3);
}

/// The node has a block at the end of the range, but not the caller's. Its
/// empty answer says nothing about the caller's branch.
#[tokio::test]
async fn empty_logs_from_another_branch_are_refused() {
    let (handle, recorder) = recorded();
    let _recording = dcl_metrics::set_default_local_recorder(&recorder);
    let url = serve(|body| {
        let answers = body.as_array().unwrap().iter();
        (
            StatusCode::OK,
            answers.map(|call| node(call, 1_000, &[])).collect(),
        )
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let holds = Cooldowns::default();
    let rpc = Rpc::at(&http, &url).with_cooldowns(&holds);
    let sent = AtomicUsize::new(0);
    for height in [200, 210] {
        let trusted = header(height, hash(height + (1 << 60)));
        let read = rpc
            .on_branch(Some(&trusted))
            .counting(&sent)
            .get_logs_matching(100, 200, &json!([ADDRESS]), &json!([TOPIC]))
            .await;
        assert!(
            matches!(read, Err(RpcError::OtherBranch(n)) if n == height),
            "{read:?}"
        );
    }
    assert_eq!(sent.load(Ordering::SeqCst), 2, "no answer is asked again");
    assert_eq!(refusals(&handle, "log_branch"), 2);
    assert!(holds.until(&url).is_none(), "other walks keep the endpoint");

    let canonical = header(200, hash(200).to_uppercase().replace("0X", "0x"));
    let read = rpc.on_branch(Some(&canonical));
    let (logs, upper, _) = read
        .get_logs_matching(100, 200, &json!([ADDRESS]), &json!([TOPIC]))
        .await
        .unwrap();
    assert_eq!((logs.len(), upper), (0, 200));
}

/// Every request of a window names the caller's block, also after its range
/// narrows, so all of them agree on one branch. The block adds no request.
#[tokio::test]
async fn every_request_of_a_window_names_the_same_block() {
    let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let url = serve({
        let asked = asked.clone();
        move |body| {
            let calls = body.as_array().unwrap();
            asked
                .lock()
                .unwrap()
                .push((quantity(&calls[0]["params"][0]), width(&body)));
            let answers = calls.iter().map(|call| {
                if width(&body) > 60 && call["method"] == "eth_getLogs" {
                    return error(call["id"].clone(), -32000, "block range is too wide");
                }
                node(call, 1_000, &[120])
            });
            (StatusCode::OK, answers.collect())
        }
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let source = crate::logs::RpcSource::new(Rpc::at(&http, &url));
    let groups = [crate::logs::LogGroup {
        addresses: vec![ADDRESS.into(), format!("0x{:040x}", 0xbb)],
        topics: json!([TOPIC]),
    }];
    let trusted = header(300, hash(300));
    use crate::logs::LogSource;
    let window = source
        .window(Some(&trusted), 100, 200, &groups, &mut 1)
        .await
        .unwrap();
    assert_eq!((window.reached, window.requests), (150, 3));
    let archive = source
        .archive_window(Some(&trusted), 100, 150, &groups, &mut 2, 1)
        .await
        .unwrap();
    assert_eq!((archive.reached, archive.requests), (150, 1));
    assert_eq!(
        *asked.lock().unwrap(),
        [(300, 101), (300, 51), (300, 51), (300, 51)]
    );
}

/// A block below the end of the range proves nothing about its last blocks.
#[tokio::test]
async fn a_block_below_the_range_end_is_no_proof() {
    let http = crate::http::Outbound::for_tests();
    let sent = AtomicUsize::new(0);
    let trusted = header(199, hash(199));
    let read = Rpc::at(&http, "http://127.0.0.1:9")
        .on_branch(Some(&trusted))
        .counting(&sent)
        .get_logs_matching(100, 200, &json!([ADDRESS]), &json!([TOPIC]))
        .await;
    assert!(matches!(read, Err(RpcError::Rpc(_))), "{read:?}");
    assert_eq!(sent.load(Ordering::SeqCst), 0);
}

/// A limit on the whole batch can refuse the header and leave good logs. A
/// narrower range fits.
#[tokio::test]
async fn a_batch_limit_on_the_header_narrows_the_range() {
    let url = serve(|body| {
        let answers = body.as_array().unwrap().iter().map(|call| {
            if width(&body) > 60 && call["method"] == "eth_getBlockByNumber" {
                return error(call["id"].clone(), -32003, "response too large");
            }
            node(call, 1_000, &[120])
        });
        (StatusCode::OK, answers.collect())
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let holds = Cooldowns::default();
    let (logs, upper, sent) = Rpc::at(&http, &url)
        .with_cooldowns(&holds)
        .get_logs_matching(100, 200, &json!([ADDRESS]), &json!([TOPIC]))
        .await
        .unwrap();
    assert_eq!((logs.len(), upper, sent), (1, 150, 2));
    assert!(holds.until(&url).is_none());
}

/// A rate limit or a refused credential holds the endpoint and is counted,
/// whichever reply of the batch carries it.
#[tokio::test]
async fn an_endpoint_failure_on_any_reply_holds_the_endpoint() {
    let limited = "rate limit exceeded";
    let http = crate::http::Outbound::for_tests();
    for (status, reason, on_header, code, message) in [
        (200, "rate_limit", true, 429, limited),
        (200, "credentials", true, 401, "denied"),
        (200, "rate_limit", false, 429, limited),
        (429, "rate_limit", false, 429, limited),
        (429, "rate_limit", false, -32000, "slow down"),
        (401, "credentials", false, -32000, "denied"),
    ] {
        let (handle, recorder) = recorded();
        let _recording = dcl_metrics::set_default_local_recorder(&recorder);
        let url = serve(move |body| {
            let answer = if on_header {
                let calls = body.as_array().unwrap().iter();
                calls
                    .map(|call| match call["method"] == "eth_getLogs" {
                        true => node(call, 1_000, &[]),
                        false => error(call["id"].clone(), code, message),
                    })
                    .collect()
            } else {
                json!([error(Value::Null, code, message)])
            };
            (StatusCode::from_u16(status).unwrap(), answer)
        })
        .await;
        let holds = Cooldowns::default();
        let sent = AtomicUsize::new(0);
        let read = Rpc::at(&http, &url)
            .with_cooldowns(&holds)
            .counting(&sent)
            .get_logs_matching(100, 200, &json!([ADDRESS]), &json!([TOPIC]))
            .await;
        let case = format!("{status} {code} {message}, header {on_header}: {read:?}");
        assert!(read.is_err(), "{case}");
        assert!(holds.until(&url).is_some(), "{case}");
        assert_eq!(refusals(&handle, reason), 1, "{case}");
        assert_eq!(sent.load(Ordering::SeqCst), 1, "{case}");
    }
}

/// One error without an id refuses the whole batch, also inside an array, and
/// narrows the range as a gateway timeout does. Two are malformed.
#[tokio::test]
async fn a_refusal_of_the_whole_batch_narrows_the_range() {
    let http = crate::http::Outbound::for_tests();
    for (status, replies) in [(200, 1), (504, 1), (504, 2), (200, 2)] {
        let url = serve(move |body| {
            if width(&body) > 60 {
                let refusal = error(Value::Null, -32000, "no answer");
                let answer = json!(vec![refusal; replies]);
                return (StatusCode::from_u16(status).unwrap(), answer);
            }
            let answers = body.as_array().unwrap().iter();
            (
                StatusCode::OK,
                answers.map(|call| node(call, 1_000, &[])).collect(),
            )
        })
        .await;
        let read = Rpc::at(&http, &url)
            .get_logs_matching(100, 200, &json!([ADDRESS]), &json!([TOPIC]))
            .await;
        if (status, replies) == (200, 2) {
            assert!(matches!(read, Err(RpcError::Malformed(_))), "{read:?}");
        } else {
            assert_eq!(read.unwrap().1, 150);
        }
    }
}
