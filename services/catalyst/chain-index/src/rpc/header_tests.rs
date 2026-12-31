use super::*;
use axum::{Json, Router, http::StatusCode, routing::post};
use std::sync::atomic::{AtomicUsize, Ordering};

pub(super) async fn serve(
    answer: impl Fn(Value) -> (StatusCode, Value) + Send + Sync + Clone + 'static,
) -> String {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", socket.local_addr().unwrap());
    let app = Router::new().route(
        "/",
        post(move |Json(body): Json<Value>| async move {
            let (status, value) = answer(body);
            (status, Json(value))
        }),
    );
    tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    url
}

fn reply(id: u64, n: u64) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":{
        "number":format!("0x{n:x}"), "hash":format!("0x{n:064X}"), "timestamp":"0x10"
    }})
}

#[tokio::test]
async fn a_foreign_batch_cannot_supply_an_omitted_height_or_overwrite_a_prior_header() {
    let url = serve(|body| {
        let answer = if let Some(calls) = body.as_array() {
            if calls.len() == HEADER_BATCH {
                let mut items: Vec<_> = (0..100).rev().map(|n| reply(n, n)).collect();
                let mut foreign = reply(100, 100);
                foreign["result"]["timestamp"] = json!("0x21");
                items.push(foreign);
                Value::Array(items)
            } else {
                let mut wrong = reply(0, 3);
                wrong["result"]["timestamp"] = json!("0x22");
                json!([wrong])
            }
        } else {
            assert_eq!(body["params"][0], "0x64");
            reply(1, 100)
        };
        (StatusCode::OK, answer)
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let sent = AtomicUsize::new(0);
    let rpc = Rpc::at(&http, &url).counting(&sent);
    let heights: Vec<_> = (0..101).collect();
    let (headers, calls) = rpc.block_headers(&heights).await.unwrap();
    assert_eq!(headers.len(), 101);
    assert_eq!(headers[&3].timestamp, 16);
    assert_eq!(headers[&100].timestamp, 16);
    assert_eq!(headers[&10].hash, format!("0x{:064x}", 10));
    assert_eq!((calls, sent.load(Ordering::SeqCst)), (3, 3));
}

#[tokio::test]
async fn duplicate_batch_ids_cannot_choose_a_fork_by_response_order() {
    let url = serve(|_| {
        let good = reply(0, 10);
        let mut wrong = good.clone();
        wrong["result"]["hash"] = json!(format!("0x{:064x}", 42));
        (StatusCode::OK, json!([good, wrong, good]))
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    assert!(matches!(
        Rpc::at(&http, &url).block_headers(&[10]).await,
        Err(RpcError::Malformed(_))
    ));
}

#[tokio::test]
async fn an_exact_repeat_in_a_batch_changes_nothing() {
    let url = serve(|body| {
        let answer = if body.is_array() {
            // Height 11 is missing twice, and 12 fails twice.
            let (missing, mut failed) = (reply(1, 9), reply(2, 12));
            failed["error"] = json!({"code": -1});
            let first = [reply(0, 10), missing, failed];
            Value::Array(first.iter().chain(&first).cloned().collect())
        } else {
            let n = quantity_digits(body["params"][0].as_str().unwrap()).unwrap();
            reply(1, u64::from_str_radix(n, 16).unwrap())
        };
        (StatusCode::OK, answer)
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let rpc = Rpc::at(&http, &url);
    let headers = rpc.block_header_batch(&[10, 11, 12]).await.unwrap();
    assert_eq!(headers.iter().map(|h| h.number).collect::<Vec<_>>(), [10]);
    let (headers, calls) = rpc.block_headers(&[10, 11, 12]).await.unwrap();
    assert_eq!((headers.len(), calls), (3, 3));
}

#[tokio::test]
async fn a_non_success_status_cannot_prove_a_header_even_with_a_valid_array() {
    let url = serve(|_| (StatusCode::SERVICE_UNAVAILABLE, json!([reply(0, 10)]))).await;
    let http = crate::http::Outbound::for_tests();
    let holds = Cooldowns::default();
    let rpc = Rpc::at(&http, &url).with_cooldowns(&holds);
    assert!(rpc.block_header_batch(&[10]).await.is_err());
    assert!(holds.until(&url).is_some());
}

#[tokio::test]
async fn only_unambiguous_requested_results_are_evidence() {
    let url = serve(|_| {
        let mut items: Vec<_> = (0..10).map(|n| reply(n, n)).collect();
        items[0]["jsonrpc"] = json!("1.0");
        items[1]["error"] = json!({"code":-1});
        items[2]["id"] = json!("2");
        items[3]["result"]["hash"] = json!("0xAB");
        items[4]["result"]["timestamp"] = json!("0x-1");
        items[5]["result"] = Value::Null;
        items[6]["result"]["number"] = json!("0x7");
        items[7]["result"]["number"] = json!("0x6");
        items[8]["result"]["number"] = json!("0x0x8");
        (StatusCode::OK, Value::Array(items))
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let sent = AtomicUsize::new(0);
    let rpc = Rpc::at(&http, &url).counting(&sent);
    let headers = rpc
        .block_header_batch(&(0..10).collect::<Vec<_>>())
        .await
        .unwrap();
    assert_eq!(headers.iter().map(|h| h.number).collect::<Vec<_>>(), [9]);
    assert!(rpc.block_header_batch(&[]).await.unwrap().is_empty());
    assert!(
        rpc.block_header_batch(&[1; HEADER_BATCH + 1])
            .await
            .is_err()
    );
    assert_eq!(sent.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn repeated_heights_and_partial_recovery_charge_only_the_calls_actually_attempted() {
    let recorder = dcl_metrics::Registry::new(&[FAMILIES])
        .unwrap()
        .builder(dcl_metrics::PrometheusBuilder::new())
        .unwrap()
        .build_recorder();
    let handle = recorder.handle();
    let _recording = dcl_metrics::set_default_local_recorder(&recorder);
    let url = serve(|body| {
        let response = if let Some(calls) = body.as_array() {
            assert_eq!(calls.len(), HEADER_BATCH);
            let replies = (0..98).map(|n| reply(n, n)).collect();
            Value::Array(replies)
        } else {
            let number = hex_to_i64(body["params"][0].as_str().unwrap()).unwrap();
            reply(1, u64::try_from(number).unwrap())
        };
        (StatusCode::OK, response)
    })
    .await;
    let http = crate::http::Outbound::for_tests();
    let cost = RpcCost::group("matic");
    let rpc = Rpc::at(&http, &url).with_cost(&cost);
    let numbers: Vec<_> = (0..100).chain([0, 99, 98]).collect();
    drop(rpc.block_headers(&numbers));
    let (headers, sends) = rpc.block_headers(&numbers).await.unwrap();
    assert_eq!((headers.len(), sends), (100, 3));
    let scrape = handle.render();
    for line in [
        r#"catalyst_index_rpc_sends_total{indexer="shared",network="matic",phase="group"} 3"#,
        r#"catalyst_index_rpc_calls_total{indexer="shared",network="matic",phase="group"} 102"#,
    ] {
        assert!(scrape.lines().any(|s| s == line), "{scrape}");
    }
}
