//! Two `catalyst serve` API processes over one database, as the gateway's
//! round robin reaches them: a per-identity limit admits the same number of
//! requests over both as one process admits alone, and a limit divided by the
//! process count sums to its configured value.
//!
//! The leased flags fetch is not driven here: `serve` refuses a loopback
//! upstream, so a stub cannot stand for the flags service. Two job registries
//! over one database cover it in
//! `two_processes_fetch_the_dapps_document_once_per_interval_and_both_hold_it`.
use std::time::Duration;

use alloy::signers::local::PrivateKeySigner;
use catalyst::{
    db::scratch::{OwnedDatabase, Schema},
    shared::signed_fetch::test_support::signed_headers_by,
};
use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::node_readiness::{serve_command, wait_for};

/// One signed request, answered with its status and body.
async fn signed(
    client: &reqwest::Client,
    wallet: &PrivateKeySigner,
    method: Method,
    url: &str,
    signed_path: &str,
    metadata: &str,
    body: Option<String>,
) -> (StatusCode, String) {
    let timestamp = chrono::Utc::now().timestamp_millis().to_string();
    let headers = signed_headers_by(
        wallet,
        &method.as_str().to_lowercase(),
        signed_path,
        metadata,
        true,
        &timestamp,
    )
    .await;
    let mut request = client.request(method, url).headers(headers);
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(body);
    }
    let response = request.send().await.unwrap();
    (response.status(), response.text().await.unwrap())
}

/// How many of `answers` were not refused by a limit, each of them `past`:
/// the answer of the handler once the request is past its limit.
fn admitted(answers: &[(StatusCode, String)], past: StatusCode, what: &str) -> usize {
    for (status, body) in answers {
        assert!(
            *status == past || *status == StatusCode::TOO_MANY_REQUESTS,
            "{what}: {status}, expected {past} or 429: {body}"
        );
    }
    answers.iter().filter(|(status, _)| *status == past).count()
}

#[tokio::test]
async fn two_serve_processes_enforce_one_budget() {
    let Some(db) = OwnedDatabase::new("fleet_limits", Schema::Full, 4).await else {
        assert_ne!(
            std::env::var("GITHUB_ACTIONS").as_deref(),
            Ok("true"),
            "set CATALYST_TEST_DATABASE_URL"
        );
        eprintln!("SKIP: two serve processes need CATALYST_TEST_DATABASE_URL");
        return;
    };
    let root = std::env::temp_dir().join(format!("fleet-limits-{}", uuid::Uuid::new_v4()));
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let start = |name: &str| {
        let path = root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        let (mut cmd, url) = serve_command(&db, &path);
        // No broker: the limits reach both processes through the database
        // alone. Both are API replicas (`FLEET_JOBS_ENABLED=false`).
        cmd.env("SERVE_STANDALONE", "true")
            .env("FLEET_API_PROCESSES", "2")
            .env("SOCIAL_WRITES_ENABLED", "true")
            .env("DATA_WRITES_ENABLED", "true")
            .env("OPS_WRITES_ENABLED", "true")
            .env("JOB_LEASE_NAMESPACE", db.name());
        (cmd.spawn().unwrap(), url)
    };
    let (mut first, first_url) = start("first");
    wait_for(&mut first, &client, &format!("{first_url}/health"), None).await;
    let (mut second, second_url) = start("second");
    wait_for(&mut second, &client, &format!("{second_url}/health"), None).await;
    let bases = [first_url.as_str(), second_url.as_str()];

    // Social: direct message sends, 60 a minute per signer. An empty message
    // is refused with 400 after the limit is spent.
    let wallet = PrivateKeySigner::random();
    let peer = format!("{:#x}", PrivateKeySigner::random().address());
    let path = format!("/v1/friends/{peer}/messages");
    let mut statuses = Vec::new();
    for attempt in 0..80 {
        let url = format!("{}{path}", bases[attempt % 2]);
        let body = Some(json!({"body": ""}).to_string());
        statuses.push(signed(&client, &wallet, Method::POST, &url, &path, "{}", body).await);
    }
    let sends = admitted(&statuses, StatusCode::BAD_REQUEST, "direct messages");
    assert!((60..=64).contains(&sends), "direct messages: {sends}");

    // Shop: trade posts, 30 a minute per signer. A body that is no trade is
    // refused with 400 after the limit is spent.
    let wallet = PrivateKeySigner::random();
    let metadata = r#"{"signer":"dcl:marketplace","intent":"dcl:create-trade"}"#;
    let mut statuses = Vec::new();
    for attempt in 0..50 {
        let url = format!("{}/shop-api/v1/trades", bases[attempt % 2]);
        let body = Some("{}".to_string());
        statuses.push(
            signed(
                &client,
                &wallet,
                Method::POST,
                &url,
                "/v1/trades",
                metadata,
                body,
            )
            .await,
        );
    }
    let trades = admitted(&statuses, StatusCode::BAD_REQUEST, "trade posts");
    assert!((30..=33).contains(&trades), "trade posts: {trades}");

    // Player reports: 100 evidence slots a day per client address, whatever
    // wallet signs. Both processes see this client at one address.
    let path = "/report-user/api/reports/players/presign";
    let file = json!({"filename": "shot.png", "contentType": "image/png", "fileSize": 1});
    let mut statuses = Vec::new();
    for attempt in 0..26 {
        let url = format!("{}{path}", bases[attempt % 2]);
        let body = Some(json!({"files": vec![file.clone(); 5]}).to_string());
        let wallet = PrivateKeySigner::random();
        statuses.push(signed(&client, &wallet, Method::POST, &url, path, "{}", body).await);
    }
    let presigns = admitted(&statuses, StatusCode::OK, "evidence presigns");
    assert_eq!(presigns, 20, "evidence presigns of five slots");

    // Credits: charge lookups, 120 a minute per wallet, kept in memory and
    // divided by the process count. One process admits its half; the two
    // together admit the configured budget.
    let salt = format!("0x{}", "00".repeat(32));
    let path = format!("/shop-api/v1/credit-authorizations/{salt}");
    let lookups = |wallet: PrivateKeySigner, targets: &'static [usize], attempts: usize| {
        let (client, path) = (client.clone(), path.clone());
        let bases = bases.map(str::to_string);
        async move {
            let mut statuses = Vec::new();
            for attempt in 0..attempts {
                let base = &bases[targets[attempt % targets.len()]];
                let url = format!("{base}{path}");
                statuses.push(signed(&client, &wallet, Method::GET, &url, &path, "{}", None).await);
            }
            admitted(&statuses, StatusCode::NOT_FOUND, "charge lookups")
        }
    };
    assert_eq!(lookups(PrivateKeySigner::random(), &[0], 80).await, 60);
    assert_eq!(lookups(PrivateKeySigner::random(), &[0, 1], 150).await, 120);

    first.kill().await.unwrap();
    second.kill().await.unwrap();
    db.drop().await;
    std::fs::remove_dir_all(root).unwrap();
}
