//! Whether an endpoint still serves the logs of old blocks. One that dropped
//! them answers an old range with no log and no error.

use alloy_primitives::{Address, B256, Bloom};
use serde_json::{Value, json};

use super::Read;
use crate::rpc::{BlockHeader, HEADER_BATCH, Rpc, RpcError, RpcLog, refusal};

/// What an endpoint shows about the logs of old blocks.
#[derive(Debug, PartialEq, Eq)]
pub enum Kept {
    Yes,
    No,
    /// It takes no log filter with a block's hash and no address, in its own
    /// words. That says nothing about the logs it keeps.
    Refused(String),
}

impl Kept {
    /// Whether it showed that it keeps them; a refused filter is an error.
    pub fn shown(self) -> Result<bool, RpcError> {
        match self {
            Self::Yes => Ok(true),
            Self::No => Ok(false),
            Self::Refused(words) => Err(RpcError::Rpc(format!(
                "the endpoint refuses eth_getLogs by block hash without an address, \
                 which shows whether it keeps old logs: {words}"
            ))),
        }
    }
}

/// [`Kept::Yes`] when the endpoint answers every log of the oldest block of
/// `[from, to]` that has any. Logs are dropped by height, so it then has the
/// later blocks' too. Only the first [`HEADER_BATCH`] blocks are looked at:
/// when none of them has a log, nothing is known to be missing. Of an endpoint
/// with several nodes, this says what the one that answered keeps.
///
/// An endpoint that refuses a batch, or leaves the oldest header out of it, is
/// asked for that header alone. When it refuses that too, as at a rate limit,
/// its own error is answered. Otherwise the batch was too large for it, and
/// the next ones are smaller. Only the single header's failure holds back the
/// other readers of the endpoint.
pub async fn keeps_logs(rpc: &Rpc<'_>, from: u64, to: u64) -> Result<Read<Kept>, RpcError> {
    let numbers: Vec<u64> = (from..=to).take(HEADER_BATCH).collect();
    let (mut left, mut page, mut requests) = (numbers.as_slice(), HEADER_BATCH, 0);
    while let Some(&oldest) = left.first() {
        let mut blocks = Vec::new();
        if page > 1 {
            requests += 1;
            let batch = &left[..page.min(left.len())];
            let batch = rpc.without_cooldowns().block_bloom_batch(batch).await;
            blocks = batch.unwrap_or_default();
            blocks.sort_by_key(|(header, _)| header.number);
        }
        if blocks.first().is_none_or(|(h, _)| h.number != oldest) {
            page = (page / 10).max(1);
            requests += 1;
            blocks = vec![rpc.block_bloom(oldest).await?];
        }
        // Up to the first block left out: an older log is never passed over.
        for (header, bloom) in &blocks {
            if left.first() != Some(&header.number) {
                break;
            }
            left = &left[1..];
            let bloom: Bloom = bloom
                .as_deref()
                .and_then(|bloom| bloom.parse().ok())
                .ok_or_else(|| {
                    RpcError::Malformed(format!(
                        "block {} has no readable logsBloom",
                        header.number
                    ))
                })?;
            if bloom != Bloom::ZERO {
                let answer = ask_block_logs(rpc, header).await?;
                let value = match refused_filter(&answer) {
                    Some(words) => Kept::Refused(words),
                    // Polygon answers more logs than the bloom covers.
                    None => match read_block_logs(answer, header)? {
                        Some((_, held)) if held.contains(&bloom) => Kept::Yes,
                        _ => Kept::No,
                    },
                };
                return Ok(Read {
                    value,
                    requests: requests + 1,
                });
            }
        }
    }
    Ok(Read {
        value: Kept::Yes,
        requests,
    })
}

/// The endpoint's words when it takes no block filter without an address. Any
/// other error may be gone with the next request, so it stays an error.
fn refused_filter(answer: &Value) -> Option<String> {
    const INVALID_PARAMS: i64 = -32602;
    let error = answer.get("error")?;
    let words = error["message"].as_str().unwrap_or_default();
    let lower = words.to_ascii_lowercase();
    let refused = error["code"] == INVALID_PARAMS
        || lower.contains("address") && !lower.contains("ip address");
    refused.then(|| words.to_owned())
}

/// The logs the endpoint answers for the block of `header`, by its hash, and
/// the bloom they make up; `None` when they cannot be read as that block's.
/// A refusal is an error with the endpoint's words: it says nothing about the
/// logs it keeps.
pub async fn block_logs(
    rpc: &Rpc<'_>,
    header: &BlockHeader,
) -> Result<Option<(Vec<RpcLog>, Bloom)>, RpcError> {
    read_block_logs(ask_block_logs(rpc, header).await?, header)
}

async fn ask_block_logs(rpc: &Rpc<'_>, header: &BlockHeader) -> Result<Value, RpcError> {
    let filter = json!([{ "blockHash": header.hash }]);
    rpc.call("eth_getLogs", filter).await
}

fn read_block_logs(
    mut answer: Value,
    header: &BlockHeader,
) -> Result<Option<(Vec<RpcLog>, Bloom)>, RpcError> {
    let logs = answer.get_mut("result").map_or(Value::Null, Value::take);
    if logs.is_null() {
        return Err(refusal(&answer));
    }
    let Ok(logs) = serde_json::from_value::<Vec<RpcLog>>(logs) else {
        return Ok(None);
    };
    let mut bloom = Bloom::ZERO;
    for log in &logs {
        let of_block = log
            .block_hash
            .as_ref()
            .is_some_and(|hash| hash.eq_ignore_ascii_case(&header.hash));
        if !of_block || !accrue(&mut bloom, log) {
            return Ok(None);
        }
    }
    Ok(Some((logs, bloom)))
}

/// Adds `log` to `bloom`; false when its address or a topic cannot be read.
pub fn accrue(bloom: &mut Bloom, log: &RpcLog) -> bool {
    let topics: Result<Vec<B256>, _> = log.topics.iter().map(|t| t.parse()).collect();
    let (Ok(address), Ok(topics)) = (log.address.parse::<Address>(), topics) else {
        return false;
    };
    bloom.accrue_raw_log(address, &topics);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::{Json, Router, routing::post};
    use std::ops::Range;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const EMITTER: &str = "0x00000000000000000000000000000000000000aa";

    async fn serve(
        answer: impl Fn(Value) -> (StatusCode, Value) + Clone + Send + Sync + 'static,
    ) -> String {
        let app = Router::new().route(
            "/",
            post(move |Json(body): Json<Value>| async move {
                let (status, answer) = answer(body);
                (status, Json(answer))
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", socket.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        url
    }

    fn refusal_of(id: &Value, code: i64, message: &str) -> Value {
        json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
    }

    /// A header whose bloom matches every log.
    fn full_header(call: &Value) -> Value {
        json!({"jsonrpc": "2.0", "id": call["id"], "result": {
            "number": call["params"][0], "hash": format!("0x{:064x}", 7), "timestamp": "0x10",
            "logsBloom": format!("0x{}", "ff".repeat(256))}})
    }

    /// A chain with a log at each block of `logs`, asked through an endpoint
    /// that serves those from `kept` on, answers the calls `batch` of a
    /// batch, and names `blooms`, when set, as every block's.
    async fn endpoint(
        logs: &'static [u64],
        kept: u64,
        batch: Range<usize>,
        blooms: Option<Value>,
    ) -> String {
        let topic = |block: u64| format!("0x{block:064x}");
        let answer = move |call: &Value| {
            let result = if call["method"] == "eth_getLogs" {
                let hash = call["params"][0]["blockHash"].as_str().unwrap();
                let block = u64::from_str_radix(&hash[2..], 16).unwrap();
                let served: Vec<Value> = logs
                    .iter()
                    .filter(|&&log| log == block && block >= kept)
                    .map(|&log| {
                        json!({"address": EMITTER, "topics": [topic(log)], "data": "0x",
                               "blockNumber": format!("0x{log:x}"), "logIndex": "0x7", "blockHash": hash})
                    })
                    .collect();
                json!(served)
            } else {
                let number = call["params"][0].as_str().unwrap();
                let block = u64::from_str_radix(&number[2..], 16).unwrap();
                let mut bloom = Bloom::ZERO;
                if logs.contains(&block) {
                    let topics = [topic(block).parse().unwrap()];
                    bloom.accrue_raw_log(EMITTER.parse().unwrap(), &topics);
                }
                json!({"number": number, "hash": topic(block), "timestamp": "0x10",
                       "logsBloom": blooms.clone().unwrap_or_else(|| json!(bloom))})
            };
            json!({"jsonrpc": "2.0", "id": call["id"], "result": result})
        };
        serve(move |body| {
            let answers = match body.as_array() {
                Some(_) if batch.is_empty() => refusal_of(&Value::Null, -32600, "no batches"),
                Some(calls) => {
                    let answered = calls.iter().skip(batch.start).take(batch.len());
                    answered.map(&answer).collect()
                }
                None => answer(&body),
            };
            (StatusCode::OK, answers)
        })
        .await
    }

    #[tokio::test]
    async fn an_endpoint_without_the_oldest_logs_is_told_apart() {
        let http = crate::http::Outbound::for_tests();
        for (logs, kept, to, value, requests) in [
            (&[12_u64, 15][..], 0, 500, Kept::Yes, 2),
            (&[12, 15], 12, 500, Kept::Yes, 2),
            (&[12, 15], 13, 500, Kept::No, 2),
            // No log up to `to`, nor in the blocks looked at.
            (&[12, 15], 13, 11, Kept::Yes, 1),
            (&[300], 400, 500, Kept::Yes, 1),
        ] {
            let url = endpoint(logs, kept, 0..HEADER_BATCH, None).await;
            let read = keeps_logs(&Rpc::at(&http, &url), 10, to).await.unwrap();
            assert_eq!(read, Read { value, requests }, "{logs:?} from {kept}");
        }
    }

    /// The log is at block 30 and the walk starts at 10.
    #[tokio::test]
    async fn an_endpoint_that_limits_its_batches_is_asked_for_fewer_headers() {
        let http = crate::http::Outbound::for_tests();
        for (batch, requests) in [(HEADER_BATCH, 2), (5, 6), (1, 22), (0, 24)] {
            for (kept, value) in [(0, Kept::Yes), (31, Kept::No)] {
                let url = endpoint(&[30], kept, 0..batch, None).await;
                let read = keeps_logs(&Rpc::at(&http, &url), 10, 500).await.unwrap();
                assert_eq!(read, Read { value, requests }, "{batch} a batch");
            }
        }
    }

    #[tokio::test]
    async fn a_header_without_a_bloom_decides_nothing() {
        let http = crate::http::Outbound::for_tests();
        for bloom in [Value::Null, json!("0x00")] {
            let url = endpoint(&[12], 0, 0..HEADER_BATCH, Some(bloom)).await;
            let read = keeps_logs(&Rpc::at(&http, &url), 10, 20).await;
            assert!(matches!(read, Err(RpcError::Malformed(_))), "{read:?}");
        }
    }

    /// Bor answers a query by block hash with its state-sync logs too, which
    /// the header's bloom leaves out. A log missing of those it covers is gone.
    #[tokio::test]
    async fn logs_outside_the_bloom_do_not_hide_the_ones_it_covers() {
        let http = crate::http::Outbound::for_tests();
        let topic = |n: u64| format!("0x{n:064x}");
        for (answered, value) in [(vec![1, 2], Kept::Yes), (vec![2], Kept::No)] {
            let url = serve(move |body| {
                let header = |call: &Value| {
                    let mut bloom = Bloom::ZERO;
                    bloom.accrue_raw_log(EMITTER.parse().unwrap(), &[topic(1).parse().unwrap()]);
                    let mut header = full_header(call);
                    header["result"]["logsBloom"] = json!(bloom);
                    header
                };
                let answer = match body.as_array() {
                    Some(calls) => calls.iter().map(header).collect(),
                    None => {
                        let hash = &body["params"][0]["blockHash"];
                        let logs: Vec<Value> = answered
                            .iter()
                            .map(|&n| {
                                json!({"address": EMITTER, "topics": [topic(n)], "data": "0x",
                                       "blockNumber": "0xa", "logIndex": "0x0", "blockHash": hash})
                            })
                            .collect();
                        json!({"jsonrpc": "2.0", "id": body["id"], "result": logs})
                    }
                };
                (StatusCode::OK, answer)
            })
            .await;
            let read = keeps_logs(&Rpc::at(&http, &url), 10, 500).await.unwrap();
            assert_eq!(read, Read { value, requests: 2 });
        }
    }

    /// A refused filter says nothing about the logs the endpoint keeps, and it
    /// is told apart from every error that another request may not get.
    #[tokio::test]
    async fn a_refused_block_filter_keeps_the_endpoints_words() {
        let http = crate::http::Outbound::for_tests();
        for (status, code, message, refused) in [
            (200, -32701, "Please specify an address", true),
            (400, -32602, "invalid params", true),
            (429, -32602, "specify an address", false),
            (200, 429, "too many requests", false),
            (200, -32000, "unknown block", false),
            (200, -32000, "pruned history unavailable", false),
            (200, -32005, "your IP address sent too much", false),
        ] {
            let url = serve(move |body| {
                let answer = match body.as_array() {
                    Some(calls) => calls.iter().map(full_header).collect(),
                    None => {
                        let status = StatusCode::from_u16(status).unwrap();
                        return (status, refusal_of(&body["id"], code, message));
                    }
                };
                (StatusCode::OK, answer)
            })
            .await;
            let read = keeps_logs(&Rpc::at(&http, &url), 10, 500).await;
            if refused {
                let value = Kept::Refused(message.into());
                assert_eq!(read.unwrap(), Read { value, requests: 2 });
            } else {
                assert!(matches!(read, Err(RpcError::Rpc(_))), "{message}: {read:?}");
            }
        }
    }

    /// The endpoint answers a large batch as a rate limit. That holds nobody
    /// back while it still answers one header.
    #[tokio::test]
    async fn only_a_refused_single_header_holds_the_endpoint_back() {
        let http = crate::http::Outbound::for_tests();
        for limited in [false, true] {
            let url = serve(move |body| {
                let refuse = |id: &Value| {
                    let answer = refusal_of(id, 429, "too many requests");
                    (StatusCode::TOO_MANY_REQUESTS, answer)
                };
                match body.as_array() {
                    Some(calls) if calls.len() > 10 => refuse(&Value::Null),
                    Some(calls) => (StatusCode::OK, calls.iter().map(full_header).collect()),
                    None if limited => refuse(&body["id"]),
                    None if body["method"] == "eth_getLogs" => {
                        let answer = json!({"jsonrpc": "2.0", "id": body["id"], "result": []});
                        (StatusCode::OK, answer)
                    }
                    None => (StatusCode::OK, full_header(&body)),
                }
            })
            .await;
            let holds = crate::rpc::Cooldowns::default();
            let rpc = Rpc::at(&http, &url).with_cooldowns(&holds);
            let read = keeps_logs(&rpc, 10, 500).await;
            assert_eq!(read.is_err(), limited, "{read:?}");
            assert_eq!(holds.until(&url).is_some(), limited);
        }
    }

    /// An endpoint at its rate limit refuses one header too, in any of three
    /// shapes. One that refuses only a large batch is asked for smaller ones.
    #[tokio::test]
    async fn a_rate_limit_is_told_apart_from_a_batch_limit() {
        let http = crate::http::Outbound::for_tests();
        let limited = |id: &Value| refusal_of(id, 429, "too many requests");
        for shape in ["status", "envelope", "entries"] {
            for whole in [true, false] {
                let url = serve(move |body| {
                    let calls = body.as_array();
                    if !whole && calls.is_none_or(|calls| calls.len() <= 10) {
                        let answer = match calls {
                            Some(calls) => calls.iter().map(full_header).collect(),
                            None if body["method"] == "eth_getLogs" => {
                                json!({"jsonrpc": "2.0", "id": body["id"], "result": []})
                            }
                            None => full_header(&body),
                        };
                        return (StatusCode::OK, answer);
                    }
                    match (shape, calls) {
                        ("status", _) => (StatusCode::TOO_MANY_REQUESTS, limited(&Value::Null)),
                        ("entries", Some(calls)) => {
                            let entries = calls.iter().map(|call| limited(&call["id"]));
                            (StatusCode::OK, entries.collect())
                        }
                        _ => (StatusCode::OK, limited(&body["id"])),
                    }
                })
                .await;
                let sent = AtomicUsize::new(0);
                let rpc = Rpc::at(&http, &url).counting(&sent);
                let read = keeps_logs(&rpc, 10, 500).await;
                if whole {
                    let error = read.unwrap_err().to_string();
                    assert!(error.contains("429") || error.contains("many"), "{error}");
                    assert_eq!(sent.load(Ordering::SeqCst), 2, "{shape}");
                } else {
                    assert_eq!(read.unwrap().value, Kept::No, "{shape}");
                }
            }
        }
    }

    /// The log of block 12 is gone and the one of 15 is kept. A batch answered
    /// without its first headers must not make 15 the oldest.
    #[tokio::test]
    async fn a_block_left_out_of_a_batch_is_not_passed_over() {
        let http = crate::http::Outbound::for_tests();
        let url = endpoint(&[12, 15], 13, 5..HEADER_BATCH, None).await;
        let read = keeps_logs(&Rpc::at(&http, &url), 10, 500).await.unwrap();
        assert_eq!(read.value, Kept::No);
    }
}
