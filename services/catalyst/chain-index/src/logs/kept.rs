//! Whether an endpoint still serves the logs of old blocks. One that dropped
//! them answers an old range with no log and no error.

use alloy_primitives::{Address, B256, Bloom};
use serde_json::{Value, json};

use super::Read;
use crate::rpc::{BlockHeader, HEADER_BATCH, Rpc, RpcError, RpcLog};

/// True when the endpoint answers every log of the oldest block of
/// `[from, to]` that has any. Logs are dropped by height, so it then has the
/// later blocks' too. Only the first [`HEADER_BATCH`] blocks are looked at:
/// when none of them has a log, nothing is known to be missing. An endpoint
/// that refuses a batch, or answers a part of it, is asked for fewer headers,
/// in the end one at a time.
pub async fn keeps_logs(rpc: &Rpc<'_>, from: u64, to: u64) -> Result<Read<bool>, RpcError> {
    let mut left: Vec<u64> = (from..=to).take(HEADER_BATCH).collect();
    let mut page = HEADER_BATCH;
    let mut requests = 0;
    while let Some(&first) = left.first() {
        requests += 1;
        let mut blocks = if page == 1 {
            vec![rpc.block_bloom(first).await?]
        } else {
            match rpc.block_bloom_batch(&left[..page.min(left.len())]).await {
                Ok(blocks) if !blocks.is_empty() => blocks,
                _ => {
                    page /= 10;
                    continue;
                }
            }
        };
        blocks.sort_by_key(|(header, _)| header.number);
        for (header, bloom) in &blocks {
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
                let logs = block_logs(rpc, header).await?;
                return Ok(Read {
                    value: logs.is_some_and(|(_, held)| held == bloom),
                    requests: requests + 1,
                });
            }
        }
        left.retain(|number| blocks.iter().all(|(header, _)| header.number != *number));
    }
    Ok(Read {
        value: true,
        requests,
    })
}

/// The logs the endpoint answers for the block of `header`, by its hash, and
/// the bloom they make up; `None` when they cannot be read as that block's.
pub async fn block_logs(
    rpc: &Rpc<'_>,
    header: &BlockHeader,
) -> Result<Option<(Vec<RpcLog>, Bloom)>, RpcError> {
    let filter = json!([{ "blockHash": header.hash }]);
    let mut answer = rpc.call("eth_getLogs", filter).await?;
    let logs: Result<Vec<RpcLog>, _> =
        serde_json::from_value(answer.get_mut("result").map_or(Value::Null, Value::take));
    let Ok(logs) = logs else {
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
    use axum::{Json, Router, routing::post};
    use std::sync::Arc;

    const EMITTER: &str = "0x00000000000000000000000000000000000000aa";

    /// A chain with a log at each block of `logs`, asked through an endpoint
    /// that serves those from `kept` on, answers the first `batch` calls of a
    /// batch, and names `blooms`, when set, as every block's.
    async fn endpoint(
        logs: &'static [u64],
        kept: u64,
        batch: usize,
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
        let answer = Arc::new(answer);
        let app = Router::new().route(
            "/",
            post(move |Json(body): Json<Value>| async move {
                Json(match body.as_array() {
                    Some(_) if batch == 0 => json!({"jsonrpc": "2.0", "id": null,
                        "error": {"code": -32600, "message": "no batches"}}),
                    Some(calls) => calls.iter().take(batch).map(|call| answer(call)).collect(),
                    None => answer(&body),
                })
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", socket.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        url
    }

    #[tokio::test]
    async fn an_endpoint_without_the_oldest_logs_is_told_apart() {
        let http = crate::http::Outbound::for_tests();
        for (logs, kept, to, value, requests) in [
            (&[12_u64, 15][..], 0, 500, true, 2),
            (&[12, 15], 12, 500, true, 2),
            (&[12, 15], 13, 500, false, 2),
            // No log up to `to`, nor in the blocks looked at.
            (&[12, 15], 13, 11, true, 1),
            (&[300], 400, 500, true, 1),
        ] {
            let url = endpoint(logs, kept, HEADER_BATCH, None).await;
            let read = keeps_logs(&Rpc::at(&http, &url), 10, to).await.unwrap();
            assert_eq!(read, Read { value, requests }, "{logs:?} from {kept}");
        }
    }

    /// The log is at block 30 and the walk starts at 10.
    #[tokio::test]
    async fn an_endpoint_that_limits_its_batches_is_asked_for_fewer_headers() {
        let http = crate::http::Outbound::for_tests();
        for (batch, requests) in [(HEADER_BATCH, 2), (5, 6), (1, 22), (0, 24)] {
            for (kept, value) in [(0, true), (31, false)] {
                let url = endpoint(&[30], kept, batch, None).await;
                let read = keeps_logs(&Rpc::at(&http, &url), 10, 500).await.unwrap();
                assert_eq!(read, Read { value, requests }, "{batch} a batch");
            }
        }
    }

    #[tokio::test]
    async fn a_header_without_a_bloom_decides_nothing() {
        let http = crate::http::Outbound::for_tests();
        for bloom in [Value::Null, json!("0x00")] {
            let url = endpoint(&[12], 0, HEADER_BATCH, Some(bloom)).await;
            let read = keeps_logs(&Rpc::at(&http, &url), 10, 20).await;
            assert!(matches!(read, Err(RpcError::Malformed(_))), "{read:?}");
        }
    }
}
