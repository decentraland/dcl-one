//! The routes over a database of their own: the saved Segment checkpoints
//! and the account clusters. Each test skips without
//! `CATALYST_TEST_DATABASE_URL`.

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::{Settings, State, router};
use crate::auth::Wallet;
use crate::explore::api::onboarding::{CheckpointRequest, OnboardingState};

const SIGNING_KEY: &str = "test-signing-key";
const ADMIN_TOKEN: &str = "test-admin-token";

struct Harness {
    pool: sqlx::PgPool,
    app: Router,
    onboarding: Arc<OnboardingState>,
}

async fn harness() -> Option<Harness> {
    harness_with_denied(&[]).await
}

async fn harness_with_denied(ids: &[&str]) -> Option<Harness> {
    let pool = crate::db::scratch::isolated_pool(4).await?;
    let onboarding = Arc::new(OnboardingState::new(pool.clone()));
    let settings = Settings {
        signing_key: Some(SIGNING_KEY.into()),
        admin_token: Some(ADMIN_TOKEN.into()),
        web_project_id: "test-project".into(),
        denied_anonymous_ids: ids.iter().map(|id| (*id).to_string()).collect(),
        ..Default::default()
    };
    let state = Arc::new(State::new(pool.clone(), settings, onboarding.clone()));
    Some(Harness {
        pool,
        app: router(state),
        onboarding,
    })
}

impl Harness {
    async fn post(&self, path: &str, body: &Value) -> (StatusCode, Value) {
        let body = body.to_string();
        let signature =
            crate::shared::segment_signature::sign(SIGNING_KEY.as_bytes(), body.as_bytes());
        self.send(
            Request::post(path)
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-signature", signature)
                .body(Body::from(body))
                .unwrap(),
        )
        .await
    }

    async fn signed_post(&self, wallet: &Wallet, path: &str, body: &Value) -> (StatusCode, Value) {
        self.send(signed_checkpoint(wallet, path, body)).await
    }

    async fn clusters(&self, query: &str, token: Option<&str>) -> (StatusCode, Value) {
        let mut request = Request::get(format!("/admin/clusters?{query}"));
        if let Some(token) = token {
            request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        self.send(request.body(Body::empty()).unwrap()).await
    }

    async fn send(&self, request: Request<Body>) -> (StatusCode, Value) {
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// Checkpoint 1 of `email`, bound to `wallet`, as the auth server records it.
    async fn bind(&self, email: &str, wallet: &str) {
        self.onboarding
            .record_checkpoint(CheckpointRequest {
                checkpoint_id: 1,
                action: "reached".into(),
                user_identifier: email.into(),
                identifier_type: "email".into(),
                email: Some(email.into()),
                wallet: Some(wallet.into()),
                source: Some("auth-server".into()),
                metadata: None,
            })
            .await
            .unwrap();
    }
}

/// A context signed now by a fresh owner, as the explorer's: the owner, lower-cased.
fn signed_context() -> (String, Value) {
    let owner = Wallet::random().unwrap();
    let ephemeral = Wallet::random().unwrap();
    let expiration = (chrono::Utc::now() + chrono::Duration::days(1))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let payload = format!(
        "Decentraland Login\nEphemeral address: {}\nExpiration: {expiration}",
        ephemeral.address()
    );
    let signature = owner.sign_message(payload.as_bytes()).unwrap();
    let chain = json!([
        { "payload": owner.address(), "signature": "", "type": "SIGNER" },
        { "payload": payload, "signature": signature, "type": "ECDSA_EPHEMERAL" },
    ]);
    let context = json!({
        "dcl_eth_address": owner.address(),
        "auth_chain": chain.to_string(),
    });
    (owner.address().to_lowercase(), context)
}

/// An `Onboarding Checkpoint` naming another user in every field a client chooses.
fn checkpoint_event(checkpoint_id: Value, action: &str, context: Option<Value>) -> Value {
    let mut event = json!({
        "event": "Onboarding Checkpoint",
        "properties": {
            "checkpointId": checkpoint_id,
            "action": action,
            "userIdentifier": "victim@example.com",
            "identifierType": "email",
            "email": "victim@example.com",
            "wallet": "0x749dfcd93da457fdb4b31017c48550982ae70546",
            "metadata": { "step": "profile" },
        },
    });
    if let Some(context) = context {
        event["context"] = context;
    }
    event
}

#[tokio::test]
async fn fresh_body_bound_checkpoints_ignore_forged_body_identity_and_work_on_both_mounts() {
    let Some(mut h) = harness().await else { return };
    let wallet = Wallet::random().unwrap();
    let owner = wallet.address().to_lowercase();
    h.bind("bound@example.com", &owner).await;
    let (_, stolen_context) = signed_context();
    let event = checkpoint_event(json!(3), "reached", Some(stolen_context));
    let path = "/forward-onboarding-checkpoint";
    assert_eq!(h.signed_post(&wallet, path, &event).await.0, StatusCode::OK);
    let saved = h
        .onboarding
        .checkpoint_state("bound@example.com", 3)
        .await
        .unwrap();
    assert_eq!(saved.wallet.as_deref(), Some(owner.as_str()));
    assert_eq!(saved.metadata, None);
    assert!(
        h.onboarding
            .checkpoint_state("victim@example.com", 3)
            .await
            .is_none()
    );
    assert_eq!(h.signed_post(&wallet, path, &event).await.0, StatusCode::OK);
    assert_eq!(
        h.onboarding.checkpoint_state("bound@example.com", 3).await,
        Some(saved)
    );
    h.app = Router::new().nest("/events-notifier", h.app);
    let completed = checkpoint_event(json!("3"), "completed", None);
    assert_eq!(
        h.signed_post(
            &wallet,
            "/events-notifier/forward-onboarding-checkpoint",
            &completed
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(
        h.onboarding
            .checkpoint_state("bound@example.com", 3)
            .await
            .unwrap()
            .completed
    );
    // The proxy explicitly supplies the route-local alias.
    let mut request = signed_checkpoint(&wallet, path, &completed);
    request
        .headers_mut()
        .insert("x-original-path", path.parse().unwrap());
    *request.uri_mut() = "/events-notifier/forward-onboarding-checkpoint"
        .parse()
        .unwrap();
    assert_eq!(h.send(request).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_stolen_login_chain_and_valid_segment_hmac_cannot_advance_the_victim() {
    let Some(h) = harness().await else { return };
    let (owner, context) = signed_context();
    h.bind("bound@example.com", &owner).await;
    let event = checkpoint_event(json!(4), "completed", Some(context));
    assert_eq!(
        h.post("/forward-onboarding-checkpoint", &event).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert!(
        h.onboarding
            .checkpoint_state("bound@example.com", 4)
            .await
            .is_none()
    );
    assert_eq!(
        h.post(
            "/forward-onboarding-checkpoint",
            &checkpoint_event(json!(2), "reached", None)
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn a_checkpoint_signature_must_commit_the_exact_body_and_be_fresh() {
    let Some(h) = harness().await else { return };
    let wallet = Wallet::random().unwrap();
    h.bind("bound@example.com", &wallet.address().to_lowercase())
        .await;
    let event = checkpoint_event(json!(4), "reached", None);
    let path = "/forward-onboarding-checkpoint";
    let mut request = signed_checkpoint(&wallet, path, &event);
    *request.body_mut() = Body::from(checkpoint_event(json!(4), "completed", None).to_string());
    assert_eq!(h.send(request).await.0, StatusCode::UNAUTHORIZED);
    let request = signed_checkpoint_metadata(&wallet, path, &event, json!({}));
    assert_eq!(h.send(request).await.0, StatusCode::UNAUTHORIZED);
    let mut request = signed_checkpoint(&wallet, path, &event);
    request
        .headers_mut()
        .insert("x-identity-timestamp", "1".parse().unwrap());
    assert_eq!(h.send(request).await.0, StatusCode::UNAUTHORIZED);
    assert!(
        h.onboarding
            .checkpoint_state("bound@example.com", 4)
            .await
            .is_none()
    );
}

#[tokio::test]
async fn a_signed_checkpoint_needs_a_whole_number_and_known_action() {
    let Some(h) = harness().await else { return };
    let wallet = Wallet::random().unwrap();
    for (id, action) in [
        (json!(2.5), "reached"),
        (json!(8), "reached"),
        (json!(2), "skipped"),
    ] {
        assert_eq!(
            h.signed_post(
                &wallet,
                "/forward-onboarding-checkpoint",
                &checkpoint_event(id, action, None)
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
    }
}

#[tokio::test]
async fn a_checkpoint_storage_failure_is_retryable_and_does_not_report_success() {
    let Some(h) = harness().await else { return };
    let wallet = Wallet::random().unwrap();
    h.bind("bound@example.com", &wallet.address().to_lowercase())
        .await;
    sqlx::query("CREATE FUNCTION explore_api.refuse_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test storage failure'; END $$")
        .execute(&h.pool).await.unwrap();
    sqlx::query("CREATE TRIGGER refuse_checkpoint BEFORE INSERT OR UPDATE ON explore_api.onboarding_checkpoints FOR EACH ROW EXECUTE FUNCTION explore_api.refuse_checkpoint()")
        .execute(&h.pool).await.unwrap();
    let event = checkpoint_event(json!(3), "reached", None);
    assert_eq!(
        h.signed_post(&wallet, "/forward-onboarding-checkpoint", &event)
            .await
            .0,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    sqlx::query("DROP TRIGGER refuse_checkpoint ON explore_api.onboarding_checkpoints")
        .execute(&h.pool)
        .await
        .unwrap();
    assert_eq!(
        h.signed_post(&wallet, "/forward-onboarding-checkpoint", &event)
            .await
            .0,
        StatusCode::OK
    );
}

fn signed_checkpoint(wallet: &Wallet, path: &str, body: &Value) -> Request<Body> {
    use sha2::{Digest, Sha256};
    let metadata = json!({"bodySha256": hex::encode(Sha256::digest(body.to_string().as_bytes()))});
    signed_checkpoint_metadata(wallet, path, body, metadata)
}

fn signed_checkpoint_metadata(
    wallet: &Wallet,
    path: &str,
    body: &Value,
    metadata: Value,
) -> Request<Body> {
    use crate::shared::signed_fetch::{
        AUTH_CHAIN_HEADER_PREFIX, AUTH_METADATA_HEADER, AUTH_TIMESTAMP_HEADER, build_payload_v6,
    };
    let body = body.to_string();
    let metadata = metadata.to_string();
    let timestamp = chrono::Utc::now().timestamp_millis().to_string();
    let payload = build_payload_v6("post", path, &timestamp, &metadata);
    let chain = [
        json!({"type": "SIGNER", "payload": wallet.address(), "signature": ""}),
        json!({"type": "ECDSA_SIGNED_ENTITY", "payload": payload, "signature": wallet.sign_message(payload.as_bytes()).unwrap()}),
    ];
    let mut request = Request::post(path)
        .header(header::CONTENT_TYPE, "application/json")
        .header(AUTH_METADATA_HEADER, metadata)
        .header(AUTH_TIMESTAMP_HEADER, timestamp);
    for (i, link) in chain.iter().enumerate() {
        request = request.header(format!("{AUTH_CHAIN_HEADER_PREFIX}{i}"), link.to_string());
    }
    request.body(Body::from(body)).unwrap()
}

const INSTALLATION: &str = "F83D3FBB-79BE-46C3-85CE-BC05B4DC4A32";

/// A Bevy `logged_in` (or another event) signed by a fresh owner from `ip`.
fn bevy_event(name: &str, key: &str, ip: &str) -> (String, Value) {
    let (owner, mut context) = signed_context();
    context["dcl_renderer_type"] = json!("dao-bevy-linux");
    context["ip"] = json!(ip);
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let event = json!({
        "type": "track",
        "event": name,
        "userId": INSTALLATION,
        "messageId": key,
        "receivedAt": now,
        "timestamp": now,
        "properties": { "new_parcel": "(1, 1)", "old_parcel": "(1, 0)" },
        "context": context,
    });
    (owner, event)
}

#[tokio::test]
async fn verified_logins_sharing_an_installation_or_an_ip_form_a_cluster_for_the_operator() {
    let Some(h) = harness().await else { return };
    let installation = INSTALLATION.to_lowercase();
    let mut wallets = Vec::new();
    for n in 0..4 {
        let (owner, event) = bevy_event("logged_in", &format!("login-{n}"), "192.0.2.10");
        assert_eq!(h.post("/forward", &event).await.0, StatusCode::OK);
        // A redelivery adds no row and no wallet.
        assert_eq!(h.post("/forward", &event).await.0, StatusCode::OK);
        wallets.push(owner);
    }
    // Other events from the same IP and installation are not logins.
    let (mover, event) = bevy_event("move_to_parcel", "move-0", "192.0.2.10");
    assert_eq!(h.post("/forward", &event).await.0, StatusCode::OK);
    wallets.sort();

    let (status, body) = h
        .clusters(
            &format!("address={}", wallets[0].to_uppercase().replace("0X", "0x")),
            Some(ADMIN_TOKEN),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["clusterWallets"], 3);
    let identifiers = body["identifiers"].as_array().unwrap();
    assert_eq!(identifiers.len(), 2, "{body}");
    for (kind, value) in [
        ("ip", "192.0.2.10"),
        ("anonymous_id", installation.as_str()),
    ] {
        let entry = identifiers
            .iter()
            .find(|entry| entry["kind"] == kind)
            .unwrap_or_else(|| panic!("{kind} in {body}"));
        assert_eq!(entry["value"], value);
        assert_eq!(entry["cluster"], true);
        assert_eq!(entry["truncated"], false);
        assert_eq!(entry["wallets"], json!(wallets));
        assert!(!entry["wallets"].as_array().unwrap().contains(&json!(mover)));
    }

    let (status, body) = h.clusters("ip=192.0.2.10", Some(ADMIN_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["identifiers"][0]["wallets"], json!(wallets));
    let (status, body) = h.clusters("ip=198.51.100.1", Some(ADMIN_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["identifiers"][0]["cluster"], false);
    assert_eq!(body["identifiers"][0]["wallets"], json!([]));
}

#[tokio::test]
async fn the_cluster_inspection_is_the_operators_alone() {
    let Some(h) = harness().await else { return };
    let address = "address=0x749dfcd93da457fdb4b31017c48550982ae70546";
    assert_eq!(h.clusters(address, None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        h.clusters(address, Some("wrong")).await.0,
        StatusCode::UNAUTHORIZED
    );
    // The Segment signing key is not the admin's.
    assert_eq!(
        h.clusters(address, Some(SIGNING_KEY)).await.0,
        StatusCode::UNAUTHORIZED
    );
    for query in [
        "address=not-an-address",
        "ip=192.0.2.1&address=0x749dfcd93da457fdb4b31017c48550982ae70546",
        "",
        "ip=",
    ] {
        assert_eq!(
            h.clusters(query, Some(ADMIN_TOKEN)).await.0,
            StatusCode::BAD_REQUEST,
            "{query}"
        );
    }
}

#[tokio::test]
async fn without_an_admin_token_the_inspection_refuses_everyone() {
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    let onboarding = Arc::new(OnboardingState::new(pool.clone()));
    let settings = Settings {
        signing_key: Some(SIGNING_KEY.into()),
        ..Default::default()
    };
    let h = Harness {
        pool: pool.clone(),
        app: router(Arc::new(State::new(
            pool.clone(),
            settings,
            onboarding.clone(),
        ))),
        onboarding,
    };
    let query = "ip=192.0.2.1";
    assert_eq!(
        h.clusters(query, Some("")).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        h.clusters(query, Some(ADMIN_TOKEN)).await.0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn cluster_reads_walk_the_login_indexes() {
    let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
        return;
    };
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET enable_seqscan = off")
        .execute(&mut *conn)
        .await
        .unwrap();
    for (kind, index) in [
        (super::clusters::Kind::Ip, "client_events_login_ip_idx"),
        (
            super::clusters::Kind::AnonymousId,
            "client_events_login_anonymous_idx",
        ),
    ] {
        let plan: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "EXPLAIN {}",
            kind.wallets_sql()
        )))
        .bind("192.0.2.1")
        .bind(4_i64)
        .fetch_all(&mut *conn)
        .await
        .unwrap();
        assert!(
            plan.iter().any(|line| line.contains(index)),
            "{kind:?}: {plan:#?}"
        );
    }
    let plan: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN {}",
        super::clusters::IDENTIFIERS
    )))
    .bind("0x749dfcd93da457fdb4b31017c48550982ae70546")
    .bind(500_i64)
    .bind(20_i64)
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    assert!(
        plan.iter()
            .any(|line| line.contains("client_events_login_address_idx")),
        "{plan:#?}"
    );
}

/// The `client_events` rows a plan node and its children read: returned,
/// times their loops, plus those a filter dropped.
fn client_event_rows_read(node: &Value) -> f64 {
    let own = if node["Relation Name"] == "client_events" {
        let loops = node["Actual Loops"].as_f64().unwrap_or(1.0);
        (node["Actual Rows"].as_f64().unwrap_or(0.0)
            + node["Rows Removed by Filter"].as_f64().unwrap_or(0.0)
            + node["Rows Removed by Index Recheck"]
                .as_f64()
                .unwrap_or(0.0))
            * loops
    } else {
        0.0
    };
    own + node["Plans"]
        .as_array()
        .map_or(0.0, |plans| plans.iter().map(client_event_rows_read).sum())
}

/// A wallet that logs in thousands of times from one IP or installation
/// costs one index seek, not a walk of its history: the wallet lookup reads
/// at most one row a wallet (and one past the last), the fourth distinct
/// wallet after three heavily repeated ones is still found, and an
/// identifier with fewer wallets than the limit stops at its last one.
#[tokio::test]
async fn cluster_wallet_reads_seek_past_repeated_logins() {
    use super::clusters::{Kind, wallets};
    const REPEATS: i32 = 5_000;
    let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
        return;
    };
    // Three wallets behind the heavy identifiers, each logging in REPEATS
    // times, then a fourth that sorts after them with a single login; two
    // wallets behind the sparse ones, each REPEATS times.
    sqlx::query(
        "INSERT INTO social.client_events \
           (key, source, sub_type, address, anonymous_id, ip, reported_at, received_at) \
         SELECT 'login-' || w || '-' || n, 'client', \
                CASE WHEN n % 2 = 0 THEN 'logged-in' ELSE 'logged-in-cached' END, \
                '0x' || lpad(to_hex(w), 40, '0'), \
                CASE WHEN w < 10 THEN 'heavy-installation' ELSE 'sparse-installation' END, \
                CASE WHEN w < 10 THEN '192.0.2.77' ELSE '192.0.2.78' END, \
                now(), now() \
         FROM generate_series(1, 12) w, generate_series(1, $1) n \
         WHERE w IN (1, 2, 3, 11, 12) OR (w = 9 AND n = 1)",
    )
    .bind(REPEATS)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::raw_sql("VACUUM ANALYZE social.client_events")
        .execute(&pool)
        .await
        .unwrap();
    let wallet = |n: u32| format!("0x{n:040x}");

    let cases = [
        (Kind::Ip, "192.0.2.77", "192.0.2.78"),
        (
            Kind::AnonymousId,
            "heavy-installation",
            "sparse-installation",
        ),
    ];
    for (kind, heavy, sparse) in cases {
        assert_eq!(
            wallets(&pool, kind, heavy, 4).await.unwrap(),
            vec![wallet(1), wallet(2), wallet(3), wallet(9)],
            "{kind:?}: the fourth wallet is observed past three repeated ones"
        );
        assert_eq!(
            wallets(&pool, kind, sparse, 51).await.unwrap(),
            vec![wallet(11), wallet(12)],
            "{kind:?}"
        );

        let mut conn = pool.acquire().await.unwrap();
        for (value, limit, found) in [(heavy, 4_i64, 4.0), (sparse, 51, 2.0)] {
            let plan: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "EXPLAIN (ANALYZE, FORMAT JSON) {}",
                kind.wallets_sql()
            )))
            .bind(value)
            .bind(limit)
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            let plan = &plan[0]["Plan"];
            assert!(
                !plan.to_string().contains("Seq Scan"),
                "{kind:?} {value}: {plan}"
            );
            let read = client_event_rows_read(plan);
            assert!(
                read <= found + 1.0,
                "{kind:?} {value}: read {read} rows for {found} wallets: {plan}"
            );
        }
        // The fixture is heavy: a plain DISTINCT walks every repeated login.
        let column = if kind == Kind::Ip {
            "ip"
        } else {
            "anonymous_id"
        };
        let plan: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "EXPLAIN (ANALYZE, FORMAT JSON) SELECT DISTINCT address FROM social.client_events \
             WHERE {column} = $1 AND {column} IS NOT NULL \
             AND sub_type IN ('logged-in', 'logged-in-cached') ORDER BY address LIMIT 4"
        )))
        .bind(heavy)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        assert!(
            client_event_rows_read(&plan[0]["Plan"]) >= f64::from(3 * REPEATS),
            "{kind:?}: {plan}"
        );
    }
}

#[tokio::test]
async fn denied_resolved_identifiers_write_neither_events_nor_progress() {
    let installation = INSTALLATION.to_lowercase();
    let Some(h) = harness_with_denied(&[&installation, "denied-launcher", "denied-web"]).await
    else {
        return;
    };
    let (owner, event) = bevy_event("logged_in", "denied-installation", "192.0.2.1");
    h.bind("bound@example.com", &owner).await;
    assert_eq!(h.post("/forward", &event).await.0, StatusCode::FORBIDDEN);
    assert!(
        h.onboarding
            .checkpoint_state("bound@example.com", 7)
            .await
            .is_none()
    );
    let (_, mut launcher) = bevy_event("logged_in", "denied-launcher", "192.0.2.1");
    launcher["context"]["launcher_anonymous_id"] = json!("denied-launcher");
    launcher["userId"] = json!("37c7003a-f4bc-48bc-bd3d-253ae0d9e839");
    assert_eq!(h.post("/forward", &launcher).await.0, StatusCode::FORBIDDEN);
    let now = chrono::Utc::now().to_rfc3339();
    let web = json!({"event": "identify", "type": "identify", "projectId": "test-project", "messageId": "denied-web", "receivedAt": now, "timestamp": now,
        "anonymousId": "denied-web", "context": {"page": {}}, "traits": {"ethAddress": owner}});
    assert_eq!(
        h.post("/forward-web", &web).await,
        (StatusCode::OK, json!({"ok": true, "validationPassed": 0}))
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM social.client_events")
        .fetch_one(&h.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);
    // An unlisted resolved launcher remains allowed even if userId names a denied installation.
    let (_, mut allowed) = bevy_event("logged_in", "allowed-launcher", "192.0.2.1");
    allowed["context"]["launcher_anonymous_id"] = json!("allowed-launcher");
    assert_eq!(h.post("/forward", &allowed).await.0, StatusCode::OK);
}
