//! Opt-in HTTP journey through a separate Catalyst process, PostgreSQL and
//! LiveKit. No client-login call or archipelago socket supplies the logins.
use std::{path::Path, time::Duration};

use alloy::signers::local::PrivateKeySigner;
use catalyst::shared::signed_fetch::test_support::signed_headers_by;
use reqwest::{Client, Method, StatusCode, header::HeaderMap};
use serde_json::{Value, json};
use tokio::process::{Child, Command};

use crate::serve::FleetDb;

fn address(wallet: &PrivateKeySigner) -> String {
    format!("{:#x}", wallet.address())
}

async fn headers(wallet: &PrivateKeySigner, method: &str, path: &str, metadata: &str) -> HeaderMap {
    signed_headers_by(
        wallet,
        method,
        path,
        metadata,
        true,
        &chrono::Utc::now().timestamp_millis().to_string(),
    )
    .await
}

async fn request(
    http: &Client,
    base: &str,
    method: Method,
    path: &str,
    headers: HeaderMap,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = http
        .request(method, format!("{base}{path}"))
        .headers(headers);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.unwrap();
    let status = response.status();
    let text = response.text().await.unwrap();
    (
        status,
        serde_json::from_str(&text).unwrap_or(Value::String(text)),
    )
}

async fn start(
    db: &FleetDb,
    root: &Path,
    livekit: &str,
    key: &str,
    secret: &str,
    badges: bool,
) -> (Child, String) {
    let mut command = crate::node_readiness::serve_command(db, root);
    command
        .env("NATS_URL", &db.nats_url)
        .env("ARCHIPELAGO_CONTROL_V4_AUDIENCE", db.name())
        .env("CONNECTOR_ENABLED", "false")
        .env("FLEET_JOBS_ENABLED", "true")
        .env("JOB_LEASE_NAMESPACE", db.name())
        .env("JOBS_FIRST_PASS_NOW", "true")
        .env("SOCIAL_WRITES_ENABLED", "true")
        .env("REFERRAL_MAX_IP_MATCHES", "20")
        .env("FF_DAPPS_REFERRAL_REGISTRATION_DISABLED", "false")
        .env("LIVEKIT_HOST", livekit)
        .env("LIVEKIT_LIVE_PARTICIPANTS_API_URL", livekit)
        .env("LIVEKIT_API_KEY", key)
        .env("LIVEKIT_API_SECRET", secret)
        .env("BADGES_PROCESSOR_ENABLED", badges.to_string())
        .env(
            "ENCRYPTION_KEY",
            format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            ),
        );
    crate::serve::start(
        command,
        "referral",
        &root.join("serve.log"),
        crate::serve::free_port(),
    )
    .await
}

async fn login_days(db: &FleetDb, wallet: &PrivateKeySigner) -> Vec<chrono::NaiveDate> {
    sqlx::query_scalar("SELECT login_days FROM social.referral_progress WHERE invited_user=$1")
        .bind(address(wallet))
        .fetch_one(&db.pool)
        .await
        .unwrap()
}

async fn import_days(db: &FleetDb, export: &Path, dry_run: bool) {
    let mut command = Command::new("python3");
    command
        .arg(Path::new(env!("DCL_ONE_ROOT")).join("tooling/migration/migrate.py"))
        .arg("referral-login-days")
        .arg(export)
        .arg("--writers-stopped")
        .env("TARGET_DATABASE_URL", &db.url)
        .env("PYTHONDONTWRITEBYTECODE", "1");
    if dry_run {
        command.arg("--dry-run");
    }
    let output = command.output().await.unwrap();
    assert!(
        output.status.success(),
        "import failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
#[ignore = "starts livekit-server and nats-server from the default Nix development shell"]
async fn signed_admissions_credit_referrals_over_http_and_survive_cutover_and_restart() {
    let db = FleetDb::new("referral_http_journey", 8)
        .await
        .expect("disposable PostgreSQL and NATS are required");
    let root = std::env::temp_dir().join(format!("referral-http-journey-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let http = Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let livekit_port = crate::serve::free_port();
    let livekit = format!("http://127.0.0.1:{livekit_port}");
    let key = uuid::Uuid::new_v4().simple().to_string();
    let secret = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let config = format!(
        "port: {livekit_port}\nbind_addresses: [127.0.0.1]\nrtc:\n  tcp_port: {}\n  udp_port: {}\n  use_external_ip: false\nkeys:\n  {key}: {secret}\n",
        crate::serve::free_port(),
        crate::serve::free_port()
    );
    let log = std::fs::File::create(root.join("livekit.log")).unwrap();
    let mut livekit_process = Command::new("livekit-server")
        .env("LIVEKIT_CONFIG", config)
        .stdout(log.try_clone().unwrap())
        .stderr(log)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            assert!(
                livekit_process.try_wait().unwrap().is_none(),
                "LiveKit exited: {}",
                crate::serve::tail(&root.join("livekit.log"))
            );
            if http
                .get(&livekit)
                .send()
                .await
                .is_ok_and(|response| response.status().is_success())
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let world = format!("journey-{}.dcl.eth", uuid::Uuid::new_v4().simple());
    let scene = "bafkreiscene";
    sqlx::query("INSERT INTO worlds.worlds(name) VALUES($1)")
        .bind(&world)
        .execute(&db.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO worlds.world_scenes(world_name,entity_id,deployment_auth_chain,entity,deployer,parcels,size) VALUES($1,$2,'[]','{}',$3,ARRAY['0,0'],1)")
        .bind(&world).bind(scene).bind(address(&PrivateKeySigner::random())).execute(&db.pool).await.unwrap();
    let (mut server, mut base) = start(&db, &root, &livekit, &key, &secret, false).await;
    let referrer = PrivateKeySigner::random();
    let invited: Vec<_> = (0..5).map(|_| PrivateKeySigner::random()).collect();
    for wallet in &invited {
        let path = "/v1/referral-progress";
        let response = request(
            &http,
            &base,
            Method::POST,
            path,
            headers(wallet, "post", path, "{}").await,
            Some(json!({"referrer":address(&referrer)})),
        )
        .await;
        assert_eq!(response.0, StatusCode::NO_CONTENT, "create: {response:?}");
    }
    let paths = [
        format!("/worlds/{world}/comms"),
        format!("/worlds/{world}/scenes/{scene}/comms"),
        format!("/get-comms-adapter/world-{world}"),
        "/comms-gatekeeper/get-scene-adapter".into(),
    ];
    let metadata = json!({"signer":"dcl:explorer","intent":"dcl:explorer:comms-handshake","realmName":world,"sceneId":scene}).to_string();
    let today = chrono::Utc::now().date_naive();
    for (wallet, path) in invited.iter().zip(&paths) {
        let signed = headers(wallet, "post", path, &metadata).await;
        for _ in 0..2 {
            let response = request(&http, &base, Method::POST, path, signed.clone(), None).await;
            assert_eq!(response.0, StatusCode::OK, "admission {path}: {response:?}");
        }
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let count:i64=sqlx::query_scalar("SELECT count(*) FROM social.referral_progress WHERE cardinality(login_days)=1 AND NOT tier_granted").fetch_one(&db.pool).await.unwrap();
            if count==4 { break; }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap_or_else(|_| panic!("each admission source must record one pending login day: {}", crate::serve::tail(&root.join("serve.log"))));
    let receipts: i64 = sqlx::query_scalar("SELECT count(*) FROM social.referral_login_receipts")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_eq!(receipts, 4, "identical HTTP replays add no receipts");
    let banned = &invited[4];
    sqlx::query("INSERT INTO social.user_bans(banned_address,banned_by,reason) VALUES($1,$1,'journey refusal')").bind(address(banned)).execute(&db.pool).await.unwrap();
    for path in &paths {
        let response = request(
            &http,
            &base,
            Method::POST,
            path,
            headers(banned, "post", path, &metadata).await,
            None,
        )
        .await;
        assert!(
            matches!(response.0, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN),
            "ban: {response:?}"
        );
    }
    server.kill().await.unwrap();
    server.wait().await.unwrap();
    assert!(login_days(&db, banned).await.is_empty());
    let historical: Vec<_> = (1..=3)
        .map(|days| today - chrono::Duration::days(days))
        .collect();
    let export = root.join("login-days.jsonl");
    let records = invited[..4]
        .iter()
        .map(|wallet| json!({"invited_user":address(wallet),"login_days":historical}).to_string())
        .collect::<Vec<_>>()
        .join("\n");
    std::fs::write(&export, records).unwrap();
    import_days(&db, &export, true).await;
    for wallet in &invited[..4] {
        assert_eq!(login_days(&db, wallet).await, vec![today]);
    }
    import_days(&db, &export, false).await;
    import_days(&db, &export, false).await;
    for wallet in &invited[..4] {
        assert_eq!(login_days(&db, wallet).await.len(), 4);
    }
    (server, base) = start(&db, &root, &livekit, &key, &secret, false).await;
    for (wallet, path) in invited.iter().zip(&paths) {
        let signed = headers(wallet, "post", path, &metadata).await;
        for _ in 0..2 {
            assert_eq!(
                request(&http, &base, Method::POST, path, signed.clone(), None)
                    .await
                    .0,
                StatusCode::OK
            );
        }
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let path = "/v1/referral-progress";
            let response = request(
                &http,
                &base,
                Method::GET,
                path,
                headers(&referrer, "get", path, "{}").await,
                None,
            )
            .await;
            assert_eq!(response.0, StatusCode::OK, "stats: {response:?}");
            if response.1["invitedUsersAccepted"] == 4 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("new admissions must finalize all imported referrals");
    server.kill().await.unwrap();
    server.wait().await.unwrap();
    // Starting the actual badge worker after the grants makes its first recount
    // observe them immediately, without waiting five minutes for its next tick.
    (server, base) = start(&db, &root, &livekit, &key, &secret, true).await;
    tokio::time::timeout(Duration::from_secs(30),async {
        loop {
            let steps:Option<i32>=sqlx::query_scalar("SELECT steps_done FROM social.user_badge_progress WHERE address=$1 AND badge_id='referral'")
                .bind(address(&referrer)).fetch_optional(&db.pool).await.unwrap();
            if steps==Some(4) { break; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }).await.unwrap_or_else(|_| panic!("the real badge worker must count the four admission grants: {}", crate::serve::tail(&root.join("serve.log"))));
    let path = "/v1/referral-progress";
    let response = request(
        &http,
        &base,
        Method::GET,
        path,
        headers(&referrer, "get", path, "{}").await,
        None,
    )
    .await;
    assert_eq!(
        response.1["invitedUsersAccepted"], 4,
        "grants survive process restart"
    );
    let notices:i64=sqlx::query_scalar("SELECT count(*) FROM social.notifications WHERE address=$1 AND type='referral_invited_users_accepted'").bind(address(&referrer)).fetch_one(&db.pool).await.unwrap();
    assert_eq!(
        notices, 4,
        "replays and restarts never duplicate accepted notices"
    );
    let path = "/notifications/notifications";
    let response = request(
        &http,
        &base,
        Method::GET,
        path,
        headers(&referrer, "get", path, "{}").await,
        None,
    )
    .await;
    assert_eq!(
        response.0,
        StatusCode::OK,
        "notification reader: {response:?}"
    );
    let accepted = response.1["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|notice| notice["type"] == "referral_invited_users_accepted")
        .count();
    assert_eq!(
        accepted, 4,
        "the referrer can read each accepted notification"
    );
    let path = format!(
        "/badges/users/{}/badges?includeNotAchieved=true",
        address(&referrer)
    );
    let response = request(&http, &base, Method::GET, &path, HeaderMap::new(), None).await;
    assert_eq!(response.0, StatusCode::OK, "badge reader: {response:?}");
    let badge = response.1["data"]["notAchieved"]
        .as_array()
        .unwrap()
        .iter()
        .chain(response.1["data"]["achieved"].as_array().unwrap())
        .find(|badge| badge["id"] == "referral")
        .expect("referral badge is readable");
    assert_eq!(badge["progress"]["stepsDone"], 4);

    assert!(login_days(&db, banned).await.is_empty());
    assert_eq!(
        chrono::Utc::now().date_naive(),
        today,
        "rerun if the journey crossed UTC midnight"
    );
    server.kill().await.unwrap();
    server.wait().await.unwrap();
    livekit_process.kill().await.unwrap();
    livekit_process.wait().await.unwrap();
    db.drop().await;
    std::fs::remove_dir_all(root).unwrap();
}
