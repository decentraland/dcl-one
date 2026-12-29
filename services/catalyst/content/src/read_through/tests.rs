//! Read-through against an in-process upstream (`/content/entities/active`, `/content/audit`,
//! `/content/contents`) serving entities signed with the sync tests' key, over the scratch
//! database and a temp blob store. Needs CATALYST_TEST_DATABASE_URL, except the [`Fills`]
//! and configuration tests.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{Request, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};
use tower::ServiceExt;

use super::*;
use crate::auth::hash_bytes_v1;
use crate::sync_test_support::{signed_chain, temp_storage, unique};
use crate::tests::support::require_test_db;
use crate::{ContentState, Settings, build_router};

/// A hang guard only: every wait below ends on an event. Also the readers' guard where a
/// test expects the fill's answer, so a slow run cannot turn it into the guard's miss.
const HANG_GUARD: Duration = Duration::from_secs(30);
/// Longer than any run, so no assertion depends on how long the run took.
const TEST_NEGATIVE_TTL: Duration = Duration::from_secs(24 * 3600);

#[derive(Default)]
struct Upstream {
    docs: Vec<Value>,
    chains: HashMap<String, Value>,
    blobs: HashMap<String, Vec<u8>>,
    /// `/entities/active` answers a 500.
    down: bool,
    total_calls: usize,
    active_calls: usize,
    audit_calls: usize,
    content_calls: usize,
}

#[derive(Clone)]
struct FakeState {
    upstream: Arc<parking_lot::Mutex<Upstream>>,
    entered: Arc<Notify>,
    /// `/entities/active` answers while this is open.
    gate: Arc<watch::Sender<bool>>,
}

struct Fake {
    state: FakeState,
    source: String,
}

async fn fake_active(
    State(f): State<FakeState>,
    Json(body): Json<Value>,
) -> axum::response::Response {
    f.upstream.lock().active_calls += 1;
    f.entered.notify_waiters();
    let _ = f.gate.subscribe().wait_for(|open| *open).await;
    let wanted: Vec<String> = ["ids", "pointers"]
        .iter()
        .flat_map(|k| body[k].as_array().cloned().unwrap_or_default())
        .filter_map(|v| v.as_str().map(str::to_lowercase))
        .collect();
    let st = f.upstream.lock();
    if st.down {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let docs: Vec<Value> = st
        .docs
        .iter()
        .filter(|doc| {
            let id = doc["id"].as_str().unwrap_or_default().to_lowercase();
            wanted.contains(&id) || entity_pointers(doc).iter().any(|p| wanted.contains(p))
        })
        .cloned()
        .collect();
    Json(Value::Array(docs)).into_response()
}

async fn fake_audit(
    State(f): State<FakeState>,
    Path((_, id)): Path<(String, String)>,
) -> axum::response::Response {
    let mut st = f.upstream.lock();
    st.audit_calls += 1;
    match st.chains.get(&id) {
        Some(chain) => Json(json!({"version": "v3", "authChain": chain})).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn fake_contents(
    State(f): State<FakeState>,
    Path(hash): Path<String>,
) -> axum::response::Response {
    let mut st = f.upstream.lock();
    st.content_calls += 1;
    match st.blobs.get(&hash) {
        Some(bytes) => (StatusCode::OK, bytes.clone()).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn start_fake() -> Fake {
    let state = FakeState {
        upstream: Default::default(),
        entered: Arc::new(Notify::new()),
        gate: Arc::new(watch::Sender::new(true)),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app =
        Router::new()
            .route("/content/entities/active", post(fake_active))
            .route("/content/audit/{type}/{id}", get(fake_audit))
            .route("/content/contents/{hash}", get(fake_contents))
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                |State(f): State<FakeState>,
                 request: Request<Body>,
                 next: axum::middleware::Next| async move {
                    f.upstream.lock().total_calls += 1;
                    next.run(request).await
                },
            ))
            .with_state(state.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Fake {
        state,
        source: format!("http://{addr}/content"),
    }
}

/// An entity with one content file, as a peer holds it.
struct Fixture {
    id: String,
    bytes: Vec<u8>,
    doc: Value,
    pointer: String,
    file_hash: String,
    file: Vec<u8>,
}

impl Fixture {
    fn new(entity_type: &str, pointer: &str, timestamp: i64) -> Self {
        Self::with_file(entity_type, pointer, timestamp, "model.glb")
    }

    fn with_file(entity_type: &str, pointer: &str, timestamp: i64, file_name: &str) -> Self {
        Self::on(entity_type, &[pointer], timestamp, file_name)
    }

    fn on(entity_type: &str, pointers: &[&str], timestamp: i64, file_name: &str) -> Self {
        let pointer = pointers[0];
        let file = format!("{file_name} of {pointer} {}", unique()).into_bytes();
        let file_hash = hash_bytes_v1(&file);
        let entity = json!({
            "version": "v3",
            "type": entity_type,
            "pointers": pointers,
            "timestamp": timestamp,
            "content": [{"file": file_name, "hash": file_hash}],
            "metadata": {"name": pointer}
        });
        let bytes = serde_json::to_vec(&entity).unwrap();
        let id = hash_bytes_v1(&bytes);
        let mut doc = entity;
        doc["id"] = json!(id);
        Self {
            id,
            bytes,
            doc,
            pointer: pointer.to_string(),
            file_hash,
            file,
        }
    }
}

fn pointer() -> String {
    format!("urn:decentraland:off-chain:read-through:{}", unique())
}

fn address() -> String {
    format!("0x{}{}", unique(), &unique()[..8])
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Fake {
    fn publish(&self, fx: &Fixture, chain: &AuthChain) {
        let mut st = self.state.upstream.lock();
        st.docs.push(fx.doc.clone());
        st.chains
            .insert(fx.id.clone(), serde_json::to_value(chain).unwrap());
        st.blobs.insert(fx.id.clone(), fx.bytes.clone());
        st.blobs.insert(fx.file_hash.clone(), fx.file.clone());
    }

    fn active_calls(&self) -> usize {
        self.state.upstream.lock().active_calls
    }

    fn total_calls(&self) -> usize {
        self.state.upstream.lock().total_calls
    }

    fn audit_calls(&self) -> usize {
        self.state.upstream.lock().audit_calls
    }

    fn content_calls(&self) -> usize {
        self.state.upstream.lock().content_calls
    }

    async fn until_active_calls(&self, n: usize) {
        tokio::time::timeout(HANG_GUARD, async {
            loop {
                let entered = self.state.entered.notified();
                if self.active_calls() >= n {
                    return;
                }
                entered.await;
            }
        })
        .await
        .expect("hang guard: upstream never asked");
    }
}

struct Node {
    state: Arc<ContentState>,
    read_through: Arc<ReadThrough>,
    storage: Arc<Storage>,
    pool: PgPool,
    tmp: std::path::PathBuf,
    /// Its own database: evictions wait at most a second for the exclusive store lock, which a
    /// deploy of another test in a shared database could hold.
    _db: crate::db::scratch::OwnedDatabase,
}

impl Node {
    /// `None` (skip) without CATALYST_TEST_DATABASE_URL. `wait` is the reader's guard.
    async fn new(tag: &str, fake: &Fake, wait: Duration, attach: bool) -> Option<Self> {
        Self::with_types(tag, fake, wait, attach, None).await
    }

    async fn with_types(
        tag: &str,
        fake: &Fake,
        wait: Duration,
        attach: bool,
        entity_types: Option<&[&str]>,
    ) -> Option<Self> {
        Self::with_sources(tag, fake, wait, attach, entity_types, Vec::new(), false).await
    }

    /// As [`Self::new`], with the content validator judging what is copied.
    async fn validated(tag: &str, fake: &Fake, wait: Duration, attach: bool) -> Option<Self> {
        Self::with_sources(tag, fake, wait, attach, None, Vec::new(), true).await
    }

    async fn with_sources(
        tag: &str,
        fake: &Fake,
        wait: Duration,
        attach: bool,
        entity_types: Option<&[&str]>,
        file_sources: Vec<String>,
        validated: bool,
    ) -> Option<Self> {
        let db = crate::db::scratch::OwnedDatabase::new(
            "read-through",
            crate::db::scratch::Schema::Full,
            8,
        )
        .await?;
        let pool = db.pool.clone();
        let (storage, tmp) = temp_storage(tag).await;
        let validation = if validated {
            SyncValidation::Content(Arc::new(crate::validator::Sources::new(
                storage.clone(),
                crate::http::Outbound::for_tests(),
                None,
                crate::validator::Settings::default(),
            )))
        } else {
            SyncValidation::AuthChainOnly
        };
        let state = Arc::new(ContentState::new(
            pool.clone(),
            Settings::for_tests(),
            storage.clone(),
        ));
        let read_through = Arc::new(
            ReadThrough::new(
                pool.clone(),
                storage.clone(),
                crate::sync::test_sync_client(reqwest::Client::new()),
                vec![fake.source.clone()],
                entity_types.map(|types| types.iter().map(|t| t.to_string()).collect()),
                Fills::with_negative_ttl(4, wait, TEST_NEGATIVE_TTL),
                validation,
            )
            .with_file_sources(file_sources),
        );
        if attach {
            assert!(state.attach_read_through(read_through.clone()));
        }
        Some(Self {
            state,
            read_through,
            storage,
            pool,
            tmp,
            _db: db,
        })
    }

    async fn post_active(&self, body: Value) -> axum::response::Response {
        build_router(self.state.clone())
            .oneshot(
                Request::post("/content/entities/active")
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    /// A lookup of an account's document that can't tell whether it exists.
    async fn assert_unknown(&self, body: Value) {
        let resp = self.post_active(body).await;
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(resp.headers().contains_key("retry-after"));
    }

    /// A reader with this node's fills and one connection, which goes in turn to whoever waits
    /// for it.
    async fn one_connection_reader(&self, fake: &Fake) -> (PgPool, ReadThrough) {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(self.pool.connect_options().as_ref().clone())
            .await
            .unwrap();
        let reader = ReadThrough::new(
            pool.clone(),
            self.storage.clone(),
            crate::sync::test_sync_client(reqwest::Client::new()),
            vec![fake.source.clone()],
            None,
            self.read_through.fills.clone(),
            SyncValidation::AuthChainOnly,
        );
        (pool, reader)
    }

    /// Lets what stands for [`FAILED_TTL`] be asked again now.
    fn forget_failed_fills(&self) {
        let mut negative = self.read_through.fills.inner.negative.lock();
        negative.retain(|_, filled| matches!(filled.found, Found::Held | Found::Nothing));
    }

    async fn active(&self, body: Value) -> Vec<String> {
        let resp = self.post_active(body).await;
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let docs: Vec<Value> = serde_json::from_slice(&bytes).unwrap();
        docs.iter()
            .map(|d| d["id"].as_str().unwrap().to_string())
            .collect()
    }

    async fn get(&self, path: &str) -> (StatusCode, Vec<u8>) {
        let resp = build_router(self.state.clone())
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, bytes.to_vec())
    }

    async fn deployments(&self, id: &str) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM content.deployments WHERE entity_id = $1")
            .bind(id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }

    async fn holds(&self, hash: &str) -> bool {
        self.storage.exist(hash).await.unwrap()
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.tmp);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_miss_is_copied_verified_as_a_synced_deployment_then_served_locally() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("hit", &fake, HANG_GUARD, true).await);
    let by_pointer = Fixture::new("wearable", &pointer(), now_ms());
    let by_id = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&by_pointer, &signed_chain(&by_pointer.id).await);
    fake.publish(&by_id, &signed_chain(&by_id.id).await);

    let ids = node
        .active(json!({"pointers": [by_pointer.pointer.to_uppercase()]}))
        .await;
    assert_eq!(ids, vec![by_pointer.id.clone()]);
    let ids = node.active(json!({"ids": [by_id.id]})).await;
    assert_eq!(ids, vec![by_id.id.clone()]);

    // Stored as sync stores it: the row, its pointer, the files; nothing marks it local.
    let (deployer, pointers, auth_chain): (String, Vec<String>, Value) = sqlx::query_as(
        "SELECT deployer_address, entity_pointers, auth_chain FROM content.deployments WHERE entity_id = $1",
    )
    .bind(&by_pointer.id)
    .fetch_one(&node.pool)
    .await
    .unwrap();
    let chain = signed_chain(&by_pointer.id).await;
    assert_eq!(deployer, chain[0].payload);
    assert_eq!(pointers, vec![by_pointer.pointer.clone()]);
    assert_eq!(auth_chain, serde_json::to_value(&chain).unwrap());
    let local: i64 =
        sqlx::query_scalar("SELECT count(*) FROM content.local_entities WHERE entity_id = $1")
            .bind(&by_pointer.id)
            .fetch_one(&node.pool)
            .await
            .unwrap();
    assert_eq!(local, 0);
    let active: String =
        sqlx::query_scalar("SELECT entity_id FROM content.active_pointers WHERE pointer = $1")
            .bind(&by_pointer.pointer)
            .fetch_one(&node.pool)
            .await
            .unwrap();
    assert_eq!(active, by_pointer.id);
    assert!(node.holds(&by_pointer.id).await && node.holds(&by_pointer.file_hash).await);

    // Served locally from now on: no further upstream call.
    let (calls, content_calls) = (fake.active_calls(), fake.content_calls());
    assert_eq!(calls, 2);
    let (status, body) = node
        .get(&format!(
            "/content/entities/wearable?pointer={}",
            urlencoding::encode(&by_pointer.pointer)
        ))
        .await;
    assert_eq!(status, StatusCode::OK);
    let docs: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(docs[0]["id"], by_pointer.id);
    assert_eq!(
        node.active(json!({"ids": [by_pointer.id, by_id.id]}))
            .await
            .len(),
        2
    );
    let (status, body) = node
        .get(&format!("/content/contents/{}", by_id.file_hash))
        .await;
    assert_eq!((status, body), (StatusCode::OK, by_id.file.clone()));
    assert_eq!(
        (fake.active_calls(), fake.content_calls()),
        (calls, content_calls)
    );
}

/// `fields` masks the answer; what this node lacks is still read from the sources.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_masked_lookup_reads_through() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("masked", &fake, HANG_GUARD, true).await);
    let entity = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&entity, &signed_chain(&entity.id).await);
    let request = Request::post("/content/entities/active?fields=metadata")
        .body(Body::from(
            json!({"pointers": [entity.pointer]}).to_string(),
        ))
        .unwrap();
    let response = build_router(node.state.clone())
        .oneshot(request)
        .await
        .unwrap();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let docs: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(docs[0]["id"], entity.id, "{docs}");
    assert_eq!(docs[0]["metadata"], entity.doc["metadata"]);
    assert_eq!(docs[0]["content"], json!([]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_profile_past_the_sync_age_limit_is_reachable_through_the_profile_lookup() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("profile", &fake, HANG_GUARD, false).await);
    let address = address();
    // 2020-01-01: older than any SYNC_PROFILE_MAX_AGE_DAYS a sync would have kept.
    let profile = Fixture::new("profile", &address, 1_577_836_800_000);
    fake.publish(&profile, &signed_chain(&profile.id).await);

    // The call `/lambdas/profiles` makes (the shop's profile reads).
    let docs = node
        .read_through
        .active_docs(false, std::slice::from_ref(&address))
        .await
        .unwrap();
    assert_eq!(docs.len(), 1);
    assert_eq!(docs[0].id, profile.id);
    assert_eq!(node.deployments(&profile.id).await, 1);

    // A listed entity is left out of the answer, and its pointer counts as
    // answered: hidden, never asked of the sources again.
    let calls = fake.active_calls();
    node.storage
        .denylist()
        .set_remote("https://registry.example/denylist", [profile.id.clone()]);
    let docs = node
        .read_through
        .active_docs(false, std::slice::from_ref(&address))
        .await
        .unwrap();
    assert!(docs.is_empty(), "{docs:?}");
    assert_eq!(fake.active_calls(), calls);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_type_outside_sync_entity_types_is_not_copied() {
    let fake = start_fake().await;
    require_test_db!(
        Some(node) = Node::with_types(
            "types",
            &fake,
            HANG_GUARD,
            true,
            Some(&["scene", "profile"]),
        )
        .await
    );
    let wearable = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&wearable, &signed_chain(&wearable.id).await);

    assert!(
        node.active(json!({"pointers": [wearable.pointer]}))
            .await
            .is_empty()
    );
    assert!(node.active(json!({"ids": [wearable.id]})).await.is_empty());
    assert_eq!(fake.active_calls(), 2);
    assert_eq!((fake.audit_calls(), fake.content_calls()), (0, 0));
    assert_eq!(node.deployments(&wearable.id).await, 0);
    assert!(!node.holds(&wearable.id).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_entity_file_that_does_not_hash_to_its_id_is_refused_and_nothing_is_stored() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("forged-hash", &fake, HANG_GUARD, true).await);
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&fx, &signed_chain(&fx.id).await);
    let mut forged = fx.doc.clone();
    forged["metadata"]["name"] = json!("forged");
    fake.state
        .upstream
        .lock()
        .blobs
        .insert(fx.id.clone(), serde_json::to_vec(&forged).unwrap());

    assert!(
        node.active(json!({"pointers": [fx.pointer]}))
            .await
            .is_empty()
    );
    assert_eq!(fake.active_calls(), 1);
    assert_eq!(node.deployments(&fx.id).await, 0);
    assert!(!node.holds(&fx.id).await);
    assert!(!node.holds(&fx.file_hash).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_entity_whose_signature_does_not_verify_is_refused_and_nothing_is_stored() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("forged-sig", &fake, HANG_GUARD, true).await);
    let other = Fixture::new("wearable", &pointer(), now_ms());
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    // A real signature, over another entity.
    fake.publish(&fx, &signed_chain(&other.id).await);

    assert!(node.active(json!({"ids": [fx.id]})).await.is_empty());
    assert_eq!(fake.active_calls(), 1);
    assert_eq!(node.deployments(&fx.id).await, 0);
    assert!(!node.holds(&fx.id).await);
    assert!(!node.holds(&fx.file_hash).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_entity_the_content_validator_refuses_is_not_copied_and_nothing_is_stored() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::validated("invalid", &fake, HANG_GUARD, true).await);
    // Correctly signed, but a wearable with no thumbnail on an off-chain pointer.
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&fx, &signed_chain(&fx.id).await);

    assert!(node.active(json!({"ids": [fx.id]})).await.is_empty());
    assert_eq!(fake.active_calls(), 1);
    assert_eq!(node.deployments(&fx.id).await, 0);
    assert!(!node.holds(&fx.id).await);
    assert!(!node.holds(&fx.file_hash).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_entity_refused_once_its_content_is_in_leaves_no_entity_file() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::validated("refused-late", &fake, HANG_GUARD, true).await);
    // Valid until its 1.1 MB file is downloaded: outfits allow 1 MB.
    let file = vec![b'x'; 1_100_000];
    let file_hash = hash_bytes_v1(&file);
    let entity = json!({
        "version": "v3", "type": "outfits",
        "pointers": ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266:outfits"],
        "timestamp": now_ms(),
        "content": [{"file": "big.png", "hash": file_hash}],
        "metadata": {"outfits": [], "namesForExtraSlots": [], "tag": unique()}
    });
    let bytes = serde_json::to_vec(&entity).unwrap();
    let id = hash_bytes_v1(&bytes);
    let mut doc = entity;
    doc["id"] = json!(id);
    let fx = Fixture {
        id: id.clone(),
        bytes,
        doc,
        pointer: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266:outfits".into(),
        file_hash,
        file,
    };
    fake.publish(&fx, &signed_chain(&fx.id).await);

    assert!(node.active(json!({"ids": [fx.id]})).await.is_empty());
    assert_eq!(fake.active_calls(), 1);
    assert_eq!(node.deployments(&fx.id).await, 0);
    assert!(
        node.holds(&fx.file_hash).await,
        "refused only after its content was in"
    );
    assert!(
        !node.holds(&fx.id).await,
        "the refused entity file is removed"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_entity_file_stays_while_a_row_or_a_sync_buffer_refers_to_it() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("refused-kept", &fake, HANG_GUARD, true).await);
    let deployed = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&deployed, &signed_chain(&deployed.id).await);
    assert_eq!(node.active(json!({"ids": [deployed.id]})).await.len(), 1);
    assert_eq!(node.deployments(&deployed.id).await, 1);
    node.read_through.upstream.evict_refused(&deployed.id).await;
    assert!(
        node.holds(&deployed.id).await,
        "a deployment row refers to it"
    );

    let buffered = Fixture::new("wearable", &pointer(), now_ms());
    node.storage
        .store(&buffered.id, buffered.bytes.clone().into())
        .await
        .unwrap();
    let held = crate::sync_deployer::hold_buffered(&buffered.id);
    node.read_through.upstream.evict_refused(&buffered.id).await;
    assert!(node.holds(&buffered.id).await, "sync holds it");
    drop(held);
    node.read_through.upstream.evict_refused(&buffered.id).await;
    assert!(!node.holds(&buffered.id).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sync_hold_taken_during_the_deployment_lookup_keeps_the_refused_file() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("refused-race", &fake, HANG_GUARD, true).await);
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    node.storage
        .store(&fx.id, fx.bytes.clone().into())
        .await
        .unwrap();
    // Every connection taken, so the eviction parks in its deployment lookup.
    let mut taken = Vec::new();
    for _ in 0..node.pool.options().get_max_connections() {
        taken.push(node.pool.acquire().await.unwrap());
    }
    let upstream = node.read_through.upstream.clone();
    let id = fx.id.clone();
    let evict = upstream.evict_refused(&id);
    tokio::pin!(evict);
    assert!(futures::poll!(&mut evict).is_pending());
    let held = crate::sync_deployer::hold_buffered(&fx.id);
    drop(taken);
    evict.await;
    assert!(node.holds(&fx.id).await, "sync took it during the lookup");
    drop(held);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_entity_undecided_once_its_content_is_in_is_recorded_and_its_file_removed() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("undecided-late", &fake, HANG_GUARD, true).await);
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    node.storage
        .store(&fx.id, fx.bytes.clone().into())
        .await
        .unwrap();
    let chain = signed_chain(&fx.id).await;
    node.read_through
        .upstream
        .settle_unvalidated(
            &fx.id,
            "wearable",
            &chain,
            &SyncError::ValidationUndecided("no RPC".into()),
        )
        .await;

    assert!(
        !node.holds(&fx.id).await,
        "no unvalidated entity file is served"
    );
    let (reason, retry_count): (String, i32) = sqlx::query_as(
        "SELECT reason, retry_count FROM content.failed_deployments WHERE entity_id = $1",
    )
    .bind(&fx.id)
    .fetch_one(&node.pool)
    .await
    .expect("the retry worker owns it");
    assert_eq!((reason.as_str(), retry_count), ("Validation undecided", 0));

    let other = Fixture::new("wearable", &pointer(), now_ms());
    node.storage
        .store(&other.id, other.bytes.clone().into())
        .await
        .unwrap();
    node.read_through
        .upstream
        .settle_unvalidated(
            &other.id,
            "wearable",
            &chain,
            &SyncError::Other("peer down".into()),
        )
        .await;
    assert!(
        node.holds(&other.id).await,
        "a verified file kept for the next read"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_content_file_that_does_not_hash_to_its_name_is_refused() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("forged-file", &fake, HANG_GUARD, true).await);
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&fx, &signed_chain(&fx.id).await);
    fake.state
        .upstream
        .lock()
        .blobs
        .insert(fx.file_hash.clone(), b"not the model".to_vec());

    assert!(
        node.active(json!({"pointers": [fx.pointer]}))
            .await
            .is_empty()
    );
    assert_eq!(node.deployments(&fx.id).await, 0);
    assert!(!node.holds(&fx.file_hash).await);
    let (status, _) = node
        .get(&format!("/content/contents/{}", fx.file_hash))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(!node.holds(&fx.file_hash).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_content_miss_is_fetched_verified_and_then_served_locally() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("blob", &fake, HANG_GUARD, true).await);
    let face = format!("face {}", unique()).into_bytes();
    let hash = hash_bytes_v1(&face);
    fake.state
        .upstream
        .lock()
        .blobs
        .insert(hash.clone(), face.clone());

    let (status, body) = node.get(&format!("/content/contents/{hash}")).await;
    assert_eq!((status, body), (StatusCode::OK, face.clone()));
    assert!(node.holds(&hash).await);
    let (status, body) = node.get(&format!("/content/contents/{hash}")).await;
    assert_eq!((status, body), (StatusCode::OK, face));
    assert_eq!(fake.content_calls(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_the_peers_lack_is_read_from_a_file_source_which_is_never_asked_for_entities() {
    let peers = start_fake().await;
    let worlds = start_fake().await;
    require_test_db!(
        Some(node) = Node::with_sources(
            "file-source",
            &peers,
            HANG_GUARD,
            true,
            None,
            vec![worlds.source.clone()],
            false
        )
        .await
    );
    let model = format!("world model {}", unique()).into_bytes();
    let hash = hash_bytes_v1(&model);
    worlds
        .state
        .upstream
        .lock()
        .blobs
        .insert(hash.clone(), model.clone());

    let (status, body) = node.get(&format!("/content/contents/{hash}")).await;
    assert_eq!((status, body), (StatusCode::OK, model));
    assert!(node.holds(&hash).await);
    assert_eq!((peers.content_calls(), worlds.content_calls()), (1, 1));

    // A file that does not hash to its name is refused from a file source as from a peer.
    let planted = hash_bytes_v1(format!("asked {}", unique()).as_bytes());
    worlds
        .state
        .upstream
        .lock()
        .blobs
        .insert(planted.clone(), b"something else".to_vec());
    let (status, _) = node.get(&format!("/content/contents/{planted}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(!node.holds(&planted).await);

    // Entities are asked of the peers alone.
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    worlds.publish(&fx, &signed_chain(&fx.id).await);
    assert!(
        node.active(json!({"pointers": [fx.pointer]}))
            .await
            .is_empty()
    );
    assert_eq!((worlds.active_calls(), worlds.audit_calls()), (0, 0));
}

/// A profile's avatar render is stored like any other content file, and one a node is missing
/// (a blob lost, or a node that once synced without renders) is fetched on its first read.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_profile_render_is_stored_and_a_missing_one_is_filled_on_read() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("render", &fake, HANG_GUARD, true).await);
    let address = address();
    let profile = Fixture::with_file("profile", &address, now_ms(), "face256.png");
    fake.publish(&profile, &signed_chain(&profile.id).await);
    let docs = node
        .read_through
        .active_docs(false, std::slice::from_ref(&address))
        .await
        .unwrap();
    assert_eq!(docs.len(), 1);
    assert!(
        node.holds(&profile.file_hash).await,
        "the render is stored with its entity"
    );

    node.storage.delete(&profile.file_hash).await.unwrap();
    assert!(!node.holds(&profile.file_hash).await);
    let content_calls = fake.content_calls();
    let (status, body) = node
        .get(&format!("/content/contents/{}", profile.file_hash))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(hash_bytes_v1(&body), profile.file_hash);
    assert_eq!(fake.content_calls(), content_calls + 1);
    assert!(node.holds(&profile.file_hash).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_content_fill_waits_for_a_shared_download_slot() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("slots", &fake, HANG_GUARD, true).await);
    let node = Arc::new(node);
    let file = format!("file {}", unique()).into_bytes();
    let hash = hash_bytes_v1(&file);
    fake.state
        .upstream
        .lock()
        .blobs
        .insert(hash.clone(), file.clone());
    let downloads = node.read_through.downloads().clone();
    let mut taken = Vec::new();
    for _ in 0..MAX_CONCURRENT_DOWNLOADS {
        taken.push(downloads.slot().await.unwrap());
    }

    let read = {
        let (node, hash) = (node.clone(), hash.clone());
        tokio::spawn(async move { node.get(&format!("/content/contents/{hash}")).await })
    };
    tokio::time::timeout(HANG_GUARD, downloads.until_waited(1))
        .await
        .expect("hang guard: the fill never waited for a slot");
    assert_eq!(fake.content_calls(), 0);
    drop(taken);
    assert_eq!(read.await.unwrap(), (StatusCode::OK, file));
    assert_eq!(fake.content_calls(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_miss_the_sources_cannot_fill_is_not_asked_again_while_cached() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("negative", &fake, HANG_GUARD, true).await);
    let fx = Fixture::new("wearable", &pointer(), now_ms());

    assert!(
        node.active(json!({"pointers": [fx.pointer]}))
            .await
            .is_empty()
    );
    assert_eq!(fake.active_calls(), 1);
    // The upstream gets it now; the cached miss still answers without asking.
    fake.publish(&fx, &signed_chain(&fx.id).await);
    assert!(
        node.active(json!({"pointers": [fx.pointer]}))
            .await
            .is_empty()
    );
    assert_eq!(fake.active_calls(), 1);

    let missing = hash_bytes_v1(format!("absent {}", unique()).as_bytes());
    for _ in 0..2 {
        let (status, _) = node.get(&format!("/content/contents/{missing}")).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    assert_eq!(fake.content_calls(), 1);
}

/// Only a source that answers can say that an account has no profile.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_lookup_of_one_profile_fails_while_the_source_cannot_tell() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("unknown", &fake, HANG_GUARD, true).await);
    let held = Fixture::new("profile", &address(), now_ms());
    let fx = Fixture::new("profile", &address(), now_ms());
    fake.publish(&held, &signed_chain(&held.id).await);
    assert_eq!(node.active(json!({"ids": [held.id]})).await.len(), 1);
    fake.publish(&fx, &signed_chain(&fx.id).await);
    fake.state.upstream.lock().down = true;

    node.assert_unknown(json!({"pointers": [fx.pointer]})).await;
    let outfits = format!("{}:outfits", fx.pointer);
    let store = format!(
        "urn:decentraland:off-chain:marketplace-stores:{}",
        fx.pointer
    );
    for own in [outfits, store] {
        node.assert_unknown(json!({"pointers": [own]})).await;
    }
    let by_pointer = format!("/content/entities/profile?pointer={}", fx.pointer);
    assert_eq!(
        node.get(&by_pointer).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // What this node holds is answered, also in a list with an entity that is unknown.
    assert_eq!(
        node.active(json!({"pointers": [held.pointer]})).await,
        vec![held.id.clone()]
    );
    assert_eq!(
        node.active(json!({"pointers": [held.pointer, fx.pointer]}))
            .await,
        vec![held.id.clone()]
    );
    // The Explorer asks for these again at once after an error.
    for one in [
        json!({"pointers": [pointer()]}),
        json!({"pointers": ["12,34"]}),
        json!({"ids": [fx.id]}),
    ] {
        assert!(node.active(one.clone()).await.is_empty(), "{one}");
    }

    // The source names the entity, but its file can't be had.
    fake.state.upstream.lock().down = false;
    let file = fake.state.upstream.lock().blobs.remove(&fx.id).unwrap();
    node.forget_failed_fills();
    node.assert_unknown(json!({"pointers": [fx.pointer]})).await;

    // Every slot is taken by other fills.
    fake.state.upstream.lock().blobs.insert(fx.id.clone(), file);
    node.forget_failed_fills();
    let slots = node.read_through.fills.inner.permits.clone();
    let taken = slots.acquire_many(4).await.unwrap();
    node.assert_unknown(json!({"pointers": [fx.pointer]})).await;
    drop(taken);

    // The database takes no new row.
    let deployments = |change: &str| format!("ALTER TABLE content.deployments {change}");
    let refuse = deployments("ADD CONSTRAINT no_new_row CHECK (false) NOT VALID");
    let accept = deployments("DROP CONSTRAINT no_new_row");
    let run = async |sql| {
        let ran = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&node.pool)
            .await;
        ran.unwrap();
    };
    run(refuse).await;
    node.assert_unknown(json!({"pointers": [fx.pointer]})).await;
    run(accept).await;
    node.forget_failed_fills();

    assert_eq!(
        node.active(json!({"pointers": [fx.pointer]})).await,
        vec![fx.id.clone()]
    );
}

/// An id this node holds as replaced is not active, whatever the source can tell.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replaced_entity_is_absent_and_not_unknown() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("replaced", &fake, HANG_GUARD, true).await);
    let pointer = pointer();
    let old = Fixture::new("wearable", &pointer, now_ms() - 1_000);
    let new = Fixture::new("wearable", &pointer, now_ms());
    fake.publish(&old, &signed_chain(&old.id).await);
    assert_eq!(node.active(json!({"ids": [old.id]})).await.len(), 1);
    fake.state.upstream.lock().docs.clear();
    fake.publish(&new, &signed_chain(&new.id).await);
    assert_eq!(node.active(json!({"ids": [new.id]})).await.len(), 1);

    // What the first fill learned is over, so this lookup starts another one.
    node.read_through.fills.inner.negative.lock().clear();
    fake.state.upstream.lock().down = true;
    let ids = [old.id.clone()];
    let (docs, unknown) = node
        .read_through
        .active_docs_or_unknown(true, &ids)
        .await
        .unwrap();
    assert_eq!((docs.len(), unknown), (0, false));
    assert_eq!(node.read_through.fills().counts().started, 3);
}

/// The source's entity is copied and is already replaced here on another of its pointers.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pointer_of_an_entity_that_is_replaced_once_copied_is_absent() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("replaced-copy", &fake, HANG_GUARD, true).await);
    let (both, only_old) = (pointer(), pointer());
    let new = Fixture::new("wearable", &both, now_ms());
    let old = Fixture::on(
        "wearable",
        &[&both, &only_old],
        now_ms() - 1_000,
        "model.glb",
    );
    fake.publish(&new, &signed_chain(&new.id).await);
    assert_eq!(node.active(json!({"ids": [new.id]})).await.len(), 1);
    fake.publish(&old, &signed_chain(&old.id).await);

    for _ in 0..2 {
        let docs = node.active(json!({"pointers": [only_old]})).await;
        assert!(docs.is_empty(), "{docs:?}");
    }
    assert_eq!(node.deployments(&old.id).await, 1);
    assert_eq!(
        node.active(json!({"pointers": [both]})).await,
        vec![new.id.clone()]
    );
}

/// One source of two does not answer: the other's "none" is the answer, and for a short while.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_absence_a_silent_source_could_deny_is_asked_again_soon() {
    let (silent, other) = (start_fake().await, start_fake().await);
    require_test_db!(Some(node) = Node::new("silent", &other, HANG_GUARD, false).await);
    let mut node = node;
    node.read_through = Arc::new(ReadThrough::new(
        node.pool.clone(),
        node.storage.clone(),
        crate::sync::test_sync_client(reqwest::Client::new()),
        vec![silent.source.clone(), other.source.clone()],
        None,
        Fills::with_negative_ttl(4, HANG_GUARD, TEST_NEGATIVE_TTL),
        SyncValidation::AuthChainOnly,
    ));
    assert!(node.state.attach_read_through(node.read_through.clone()));
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    silent.publish(&fx, &signed_chain(&fx.id).await);
    silent.state.upstream.lock().down = true;

    let of_fx = json!({"pointers": [fx.pointer]});
    assert!(node.active(of_fx.clone()).await.is_empty());
    let key = format!("{POINTER_KEY}{}", fx.pointer);
    assert_eq!(node.read_through.fills.found(&key), Some(Found::NothingYet));
    silent.state.upstream.lock().down = false;
    node.forget_failed_fills();
    assert_eq!(node.active(of_fx).await, vec![fx.id.clone()]);

    // Both answered.
    let absent = pointer();
    let of_absent = json!({"pointers": [absent]});
    assert!(node.active(of_absent).await.is_empty());
    let key = format!("{POINTER_KEY}{absent}");
    assert_eq!(node.read_through.fills.found(&key), Some(Found::Nothing));
}

/// Another reader's copy lands after this reader looked and before it asks for a fill.
#[tokio::test]
async fn a_copy_that_lands_after_the_first_look_is_read() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("meanwhile", &fake, HANG_GUARD, true).await);
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&fx, &signed_chain(&fx.id).await);
    let of_fx = json!({"pointers": [fx.pointer]});
    assert_eq!(node.active(of_fx).await.len(), 1);
    let hidden = sqlx::query("DELETE FROM content.active_pointers WHERE pointer = $1")
        .bind(&fx.pointer)
        .execute(&node.pool)
        .await;
    assert_eq!(hidden.unwrap().rows_affected(), 1);

    let (pool, reader) = node.one_connection_reader(&fake).await;
    let values = [fx.pointer.clone()];
    let taken = pool.acquire().await.unwrap();
    let mut read = std::pin::pin!(reader.active_docs_or_unknown(false, &values));
    assert!(futures::poll!(read.as_mut()).is_pending());
    let mut turn = std::pin::pin!(pool.acquire());
    assert!(futures::poll!(turn.as_mut()).is_pending());
    drop(taken);
    let lands = async {
        let mut conn = turn.await.unwrap();
        sqlx::query("INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ($1, $2, 'wearable')")
            .bind(&fx.pointer)
            .bind(&fx.id)
            .execute(&mut *conn)
            .await
            .unwrap();
    };
    let ((), read) = tokio::join!(lands, read);
    let (docs, unknown) = read.unwrap();
    assert_eq!((docs.len(), unknown), (1, false));
    assert_eq!(fake.active_calls(), 1);
}

/// The fill ends once the reader's last look has begun, so that look may miss its row.
#[tokio::test]
async fn a_fill_that_ends_during_the_last_look_leaves_the_value_unknown() {
    let fake = start_fake().await;
    require_test_db!(
        Some(node) = Node::new("last-look", &fake, Duration::from_millis(50), true).await
    );
    fake.state.gate.send_replace(false);
    let (pool, reader) = node.one_connection_reader(&fake).await;
    let values = [address()];
    let taken = pool.acquire().await.unwrap();
    let mut read = std::pin::pin!(reader.active_docs_or_unknown(false, &values));
    assert!(futures::poll!(read.as_mut()).is_pending());
    let mut turn = std::pin::pin!(pool.acquire());
    assert!(futures::poll!(turn.as_mut()).is_pending());
    drop(taken);

    // The first look hands the connection over, and past its guard the reader waits for it.
    let conn = tokio::select! {
        conn = turn => conn.unwrap(),
        _ = read.as_mut() => panic!("the reader had no second look"),
    };
    let waiting = tokio::time::timeout(Duration::from_millis(500), read.as_mut()).await;
    assert!(waiting.is_err());
    let key = negative_key(&format!("{POINTER_KEY}{}", values[0]));
    let held = Filled {
        at: Instant::now(),
        found: Found::Held,
    };
    node.read_through
        .fills
        .inner
        .negative
        .lock()
        .insert(key, held);
    drop(conn);

    let (docs, unknown) = read.await.unwrap();
    assert_eq!((docs.len(), unknown), (0, true));
}

/// The fill of another of the entity's pointers stores it while this one asks its source.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pointer_that_another_fill_stored_meanwhile_is_held() {
    let (slow, quick) = (start_fake().await, start_fake().await);
    require_test_db!(Some(node) = Node::new("overtaken", &slow, HANG_GUARD, true).await);
    let node = Arc::new(node);
    let (one, two) = (pointer(), pointer());
    let fx = Fixture::on("wearable", &[&one, &two], now_ms(), "model.glb");
    let chain = signed_chain(&fx.id).await;
    slow.publish(&fx, &chain);
    quick.publish(&fx, &chain);
    slow.state.gate.send_replace(false);

    let read = {
        let (node, two) = (node.clone(), two.clone());
        tokio::spawn(async move { node.active(json!({"pointers": [two]})).await })
    };
    slow.until_active_calls(1).await;
    let other = ReadThrough::new(
        node.pool.clone(),
        node.storage.clone(),
        crate::sync::test_sync_client(reqwest::Client::new()),
        vec![quick.source.clone()],
        None,
        Fills::with_negative_ttl(4, HANG_GUARD, TEST_NEGATIVE_TTL),
        SyncValidation::AuthChainOnly,
    );
    assert_eq!(other.active_docs(false, &[one]).await.unwrap().len(), 1);
    slow.state.gate.send_replace(true);

    assert_eq!(read.await.unwrap(), vec![fx.id.clone()]);
    let key = format!("{POINTER_KEY}{two}");
    assert_eq!(node.read_through.fills.found(&key), Some(Found::Held));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_read_through_a_miss_answers_as_before_and_nothing_is_asked() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("island", &fake, HANG_GUARD, false).await);
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&fx, &signed_chain(&fx.id).await);

    assert!(
        node.active(json!({"pointers": [fx.pointer]}))
            .await
            .is_empty()
    );
    assert!(node.active(json!({"ids": [fx.id]})).await.is_empty());
    let (status, _) = node
        .get(&format!("/content/contents/{}", fx.file_hash))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!((fake.active_calls(), fake.content_calls()), (0, 0));
    assert_eq!(node.deployments(&fx.id).await, 0);
}

/// Recreate Content API state over the same database and storage. Active entity reads and
/// both blob mounts continue serving local data and leave upstream-only data absent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disabled_read_through_keeps_active_entity_and_blob_reads_local() {
    let peer = start_fake().await;
    let worlds = start_fake().await;
    require_test_db!(Some(node) = Node::new("isolated", &peer, HANG_GUARD, false).await);
    let published = Fixture::new("scene", "123,456", now_ms());
    let published_chain = signed_chain(&published.id).await;
    crate::write_deployer::WriteDeployer::with_partial_validation_for_tests(
        node.pool.clone(),
        node.storage.clone(),
        None,
    )
    .deploy_entity(
        vec![
            bytes::Bytes::from(published.bytes.clone()),
            bytes::Bytes::from(published.file.clone()),
        ],
        &published.id,
        serde_json::to_value(&published_chain).unwrap(),
        "LOCAL",
    )
    .await
    .unwrap();

    let selected = Fixture::new("wearable", &pointer(), now_ms());
    let selected_chain = signed_chain(&selected.id).await;
    peer.publish(&selected, &selected_chain);
    // Keep the selected file available from both sources when the local copy is removed.
    worlds.publish(&selected, &selected_chain);
    assert_eq!(
        node.read_through
            .active_docs(false, std::slice::from_ref(&selected.pointer))
            .await
            .unwrap()[0]
            .id,
        selected.id
    );
    let upstream_only = Fixture::new(
        "profile",
        &format!("0x{}{}", unique(), &unique()[..8]),
        1_577_836_800_000,
    );
    peer.publish(&upstream_only, &signed_chain(&upstream_only.id).await);
    worlds.publish(&upstream_only, &signed_chain(&upstream_only.id).await);
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(HANG_GUARD)
        .build()
        .unwrap();
    for source in [&peer, &worlds] {
        let before = source.total_calls();
        let response = http
            .get(format!(
                "{}/contents/{}",
                source.source, upstream_only.file_hash
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.bytes().await.unwrap().as_ref(), upstream_only.file);
        let unrecognized = http
            .get(format!("{}/probe", source.source))
            .send()
            .await
            .unwrap();
        assert_eq!(unrecognized.status(), StatusCode::NOT_FOUND);
        assert_eq!(source.total_calls(), before + 2);
    }
    let observed = (peer.total_calls(), worlds.total_calls());
    let config = crate::config::Config::parse_env_for_tests([
        ("DATABASE_URL", "postgres:///fixture"),
        ("READ_THROUGH_ENABLED", "false"),
        ("SYNC_SOURCE", peer.source.as_str()),
        ("WORLDS_CONTENT_MIRROR_SOURCE", worlds.source.as_str()),
    ])
    .unwrap();
    for restarted in [false, true] {
        let storage = Arc::new(Storage::from_config(&node.tmp).await.unwrap());
        let state = Arc::new(ContentState::new(
            node.pool.clone(),
            Settings::from_config(&config),
            storage.clone(),
        ));
        if let Some(read_through) = ReadThrough::from_config(
            &config,
            &[],
            node.pool.clone(),
            storage.clone(),
            crate::sync::test_sync_client(http.clone()),
            Arc::new(crate::validator::Sources::new(
                storage.clone(),
                crate::http::Outbound::for_tests(),
                None,
                crate::validator::Settings::default(),
            )),
        )
        .unwrap()
        {
            assert!(state.attach_read_through(Arc::new(read_through)));
        }
        let app = build_router(state.clone()).route(
            "/worlds-content-server/contents/{hash}",
            get(crate::get_content::get_world_content).with_state(state),
        );
        let active = Request::post("/content/entities/active")
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"ids": [&published.id, &selected.id, &upstream_only.id]}).to_string(),
            ))
            .unwrap();
        let response = app.clone().oneshot(active).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 1_000_000)
            .await
            .unwrap();
        let docs: Vec<Value> = serde_json::from_slice(&body).unwrap();
        let ids: HashSet<_> = docs.iter().map(|doc| doc["id"].as_str().unwrap()).collect();
        assert_eq!(
            ids,
            HashSet::from([published.id.as_str(), selected.id.as_str()])
        );

        let mounts = ["/content", "/worlds-content-server"];
        for mount in mounts {
            for fixture in [&published, &selected, &upstream_only] {
                let request = Request::get(format!("{mount}/contents/{}", fixture.file_hash))
                    .body(Body::empty())
                    .unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                if fixture.id == upstream_only.id {
                    assert_eq!(response.status(), StatusCode::NOT_FOUND);
                } else {
                    assert_eq!(response.status(), StatusCode::OK);
                    let body = axum::body::to_bytes(response.into_body(), 1_000_000)
                        .await
                        .unwrap();
                    assert_eq!(body.as_ref(), fixture.file);
                }
            }
        }
        // Cover local denial independently of the read-through switch. This fixture's
        // in-memory denylist must be repopulated after opening a new Storage.
        storage.denylist().add(&published.file_hash);
        let mut unavailable = vec![&published.file_hash];
        if restarted {
            // An entity row can outlive its local file. The read still misses even
            // when the file is available from either upstream source.
            storage.delete_strict(&selected.file_hash).await.unwrap();
            unavailable.push(&selected.file_hash);
        }
        for mount in mounts {
            for hash in &unavailable {
                let request = Request::get(format!("{mount}/contents/{hash}"))
                    .body(Body::empty())
                    .unwrap();
                assert_eq!(
                    app.clone().oneshot(request).await.unwrap().status(),
                    StatusCode::NOT_FOUND,
                    "{mount}/contents/{hash}"
                );
            }
        }
    }
    assert_eq!((peer.total_calls(), worlds.total_calls()), observed);
    assert_eq!(node.deployments(&upstream_only.id).await, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_readers_of_one_miss_make_one_upstream_call_and_store_once() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("race", &fake, HANG_GUARD, true).await);
    let node = Arc::new(node);
    let fx = Fixture::new("wearable", &pointer(), now_ms());
    fake.publish(&fx, &signed_chain(&fx.id).await);
    fake.state.gate.send_replace(false);

    let read = |node: Arc<Node>, pointer: String| {
        tokio::spawn(async move { node.active(json!({"pointers": [pointer]})).await })
    };
    let first = read(node.clone(), fx.pointer.clone());
    fake.until_active_calls(1).await;
    let second = read(node.clone(), fx.pointer.clone());
    tokio::time::timeout(
        HANG_GUARD,
        node.read_through.fills().until(|c| c.joined >= 1),
    )
    .await
    .expect("hang guard: the second reader never joined");
    fake.state.gate.send_replace(true);

    assert_eq!(first.await.unwrap(), vec![fx.id.clone()]);
    assert_eq!(second.await.unwrap(), vec![fx.id.clone()]);
    assert_eq!(fake.active_calls(), 1);
    assert_eq!(node.read_through.fills().counts().started, 1);
    assert_eq!(node.deployments(&fx.id).await, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reader_does_not_wait_past_the_guard_and_the_fill_still_lands() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("guard", &fake, Duration::from_millis(50), true).await);
    let fx = Fixture::new("profile", &address(), now_ms());
    fake.publish(&fx, &signed_chain(&fx.id).await);
    fake.state.gate.send_replace(false);

    // The upstream holds until after this answer, so the answer is the guard's.
    node.assert_unknown(json!({"pointers": [fx.pointer]})).await;
    fake.state.gate.send_replace(true);
    tokio::time::timeout(
        HANG_GUARD,
        node.read_through.fills().until(|c| c.finished >= 1),
    )
    .await
    .expect("hang guard: the fill never finished");

    assert_eq!(
        node.active(json!({"pointers": [fx.pointer]})).await,
        vec![fx.id.clone()]
    );
    assert_eq!(fake.active_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_negative_entry_expires_after_its_ttl() {
    let fills = Fills::new(1, Duration::from_secs(1));
    let runs = Arc::new(AtomicU64::new(0));
    let fill = |runs: Arc<AtomicU64>| {
        move |_: Vec<String>| async move {
            runs.fetch_add(1, Ordering::SeqCst);
        }
    };

    assert!(fills.fill(vec!["k".into()], fill(runs.clone())).await);
    fills.until(|c| c.finished == 1).await;
    assert!(!fills.fill(vec!["k".into()], fill(runs.clone())).await);
    tokio::time::advance(NEGATIVE_TTL - Duration::from_secs(1)).await;
    assert!(!fills.fill(vec!["k".into()], fill(runs.clone())).await);
    tokio::time::advance(Duration::from_secs(2)).await;
    assert!(fills.fill(vec!["k".into()], fill(runs.clone())).await);
    fills.until(|c| c.finished == 2).await;
    assert_eq!(runs.load(Ordering::SeqCst), 2);
}

#[tokio::test(start_paused = true)]
async fn a_failed_fill_is_tried_again_sooner_than_an_empty_one() {
    let fills = Fills::new(1, Duration::from_secs(1));
    let ask = |found: Found| {
        fills.fill_within(
            vec!["k".into()],
            Duration::from_secs(1),
            move |own| async move { own.into_iter().map(|key| (key, found)).collect() },
        )
    };

    for found in [Found::Unknown, Found::NothingYet] {
        assert!(ask(found).await);
        assert_eq!(fills.found("k"), Some(found));
        assert!(!ask(found).await, "not asked again at once");
        tokio::time::advance(FAILED_TTL).await;
    }
    assert!(ask(Found::Nothing).await);
    assert_eq!(fills.found("k"), Some(Found::Nothing));
    tokio::time::advance(FAILED_TTL).await;
    assert!(!ask(Found::Nothing).await);
    tokio::time::advance(NEGATIVE_TTL).await;
    assert_eq!(fills.found("k"), None);
}

#[tokio::test(start_paused = true)]
async fn a_fill_that_panics_or_never_ends_says_nothing_about_its_key() {
    let fills = Fills::new(2, Duration::from_secs(1));
    let wait = Duration::from_secs(1);
    let panics = |_| async { panic!("the fill failed") };
    assert!(fills.fill_within(vec!["a".into()], wait, panics).await);
    let hangs = |_| std::future::pending();
    assert!(fills.fill_within(vec!["b".into()], wait, hangs).await);
    assert_eq!(fills.found("a"), Some(Found::Unknown));
    assert_eq!(fills.found("b"), None, "still running");
    tokio::time::advance(FILL_DEADLINE).await;
    fills.until(|c| c.finished == 2).await;
    assert_eq!(fills.found("b"), Some(Found::Unknown));
}

#[tokio::test]
async fn fills_beyond_the_bound_answer_the_miss_without_starting() {
    let fills = Fills::new(1, Duration::from_secs(1));
    let (open, mut held) = watch::channel(false);
    let first = {
        let fills = fills.clone();
        tokio::spawn(async move {
            fills
                .fill(vec!["a".into()], move |_| async move {
                    let _ = held.wait_for(|open| *open).await;
                })
                .await
        })
    };
    fills.until(|c| c.started == 1).await;
    assert!(!fills.fill(vec!["b".into()], |_| async {}).await);
    assert_eq!(fills.counts().saturated, 1);
    open.send_replace(true);
    assert!(first.await.unwrap());
}

#[tokio::test]
async fn read_through_is_off_by_default_and_needs_a_source() {
    let (storage, tmp) = temp_storage("config").await;
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://nobody@127.0.0.1:1/nowhere")
        .unwrap();
    let build = |args: &[&str]| {
        let mut argv = vec!["x", "--database-url", "postgres:///c"];
        argv.extend_from_slice(args);
        let config = crate::config::Config::parse_for_tests(&argv).unwrap();
        ReadThrough::from_config(
            &config,
            &["https://this.node.example".to_string()],
            pool.clone(),
            storage.clone(),
            crate::sync::test_sync_client(reqwest::Client::new()),
            Arc::new(crate::validator::Sources::new(
                storage.clone(),
                crate::http::Outbound::for_tests(),
                None,
                crate::validator::Settings::default(),
            )),
        )
    };

    assert!(build(&[]).unwrap().is_none());
    assert!(
        build(&[
            "--read-through-enabled",
            "false",
            "--sync-source",
            "https://peer.example/content",
            "--worlds-content-mirror-source",
            "https://worlds.example",
        ])
        .unwrap()
        .is_none()
    );
    assert!(
        build(&["--read-through-enabled", "true", "--sync-source", ""]).is_err(),
        "on without a source is refused"
    );
    assert!(
        build(&[
            "--read-through-enabled",
            "true",
            "--sync-source",
            "https://this.node.example/content"
        ])
        .is_err(),
        "a source naming this node is refused"
    );
    let on = build(&[
        "--read-through-enabled",
        "true",
        "--sync-source",
        "https://peer.example/content,http://127.0.0.1:5140",
    ])
    .unwrap()
    .expect("on");
    assert_eq!(
        on.upstream.sources,
        vec![
            "https://peer.example/content".to_string(),
            "http://127.0.0.1:5140".to_string()
        ]
    );
    assert!(on.upstream.file_sources.is_empty());
    let peer = [
        "--read-through-enabled",
        "true",
        "--sync-source",
        "https://peer.example/content",
    ];
    let with_worlds = |worlds: &str| {
        let mut args = peer.to_vec();
        args.extend(["--worlds-content-mirror-source", worlds]);
        build(&args)
    };
    let on = with_worlds("https://worlds.example/").unwrap().expect("on");
    assert_eq!(
        on.upstream.file_sources,
        vec!["https://worlds.example".to_string()]
    );
    assert!(
        with_worlds("https://this.node.example").is_err(),
        "a worlds source naming this node is refused"
    );
    let _ = std::fs::remove_dir_all(tmp);
}

#[test]
fn missing_values_reads_doc_pointers_without_parsing_json() {
    let docs = vec![EntityDoc {
        id: "bafkreiabc".into(),
        pointers: vec!["0,0".into(), "URN:DeCeNtRaLaNd:Off-Chain:Test".into()],
        json: bytes::Bytes::from_static(b"not-valid-json"),
    }];
    let missing = missing_values(
        false,
        &[
            "0,0".into(),
            "urn:decentraland:off-chain:test".into(),
            "1,1".into(),
            "1,1".into(),
        ],
        &docs,
        &Denylist::default(),
    );
    assert_eq!(missing, vec!["1,1"]);
}

#[test]
fn a_long_key_enters_the_negative_cache_as_its_digest() {
    assert_eq!(negative_key("bafkreiabc"), "bafkreiabc");
    let long = "a".repeat(10_000);
    let key = negative_key(&long);
    assert!(key.starts_with("sha256:") && key.len() == 71, "{key}");
    assert_eq!(key, negative_key(&long));
    assert_ne!(key, negative_key(&"b".repeat(10_000)));
}

#[tokio::test]
async fn upstream_json_reads_refuse_a_redirect() {
    let (storage, tmp) = temp_storage("redirect").await;
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://nobody@127.0.0.1:1/nowhere")
        .unwrap();
    for path in ["/entities/active", "/audit/scene/{id}"] {
        // A same-origin target on a configured source: only the refusal stops it.
        let (port, hits) = crate::sync_test_support::redirecting_peer(path, |port| {
            format!("http://localhost:{port}/target")
        })
        .await;
        let server = format!("http://localhost:{port}");
        let config = crate::config::Config::parse_for_tests(&[
            "x",
            "--database-url",
            "postgres:///catalyst",
            "--sync-source",
            &server,
        ])
        .unwrap();
        let read_through = ReadThrough::new(
            pool.clone(),
            storage.clone(),
            crate::sync::sync_http_client(&config).unwrap(),
            vec![server.clone()],
            None,
            Fills::new(1, Duration::from_secs(1)),
            SyncValidation::AuthChainOnly,
        );
        let upstream = &read_through.upstream;
        let err = if path == "/entities/active" {
            upstream
                .active_upstream(&server, true, &["bafy".to_string()])
                .await
                .unwrap_err()
        } else {
            upstream
                .audit_chain(std::slice::from_ref(&server), "scene", "bafy")
                .await
                .unwrap_err()
        };
        assert!(
            matches!(&err, SyncError::Other(e) if e.contains("refusing to follow")),
            "{path}: {err:?}"
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0, "{path}");
    }
    let _ = std::fs::remove_dir_all(tmp);
}

/// [`active_entity_docs`]: local or read through, each with and without the caller's denylist.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn active_entity_docs_reads_local_or_through_without_the_callers_denylist() {
    let fake = start_fake().await;
    require_test_db!(Some(node) = Node::new("shared-lookup", &fake, HANG_GUARD, false).await);
    for (through, denied) in [(false, false), (false, true), (true, false), (true, true)] {
        let case = format!("through={through} denied={denied}");
        let fx = Fixture::new("wearable", &pointer(), now_ms());
        fake.publish(&fx, &signed_chain(&fx.id).await);
        let pointers = [fx.pointer.clone()];
        let held = active_entity_docs(&node.pool, None, false, &pointers, None)
            .await
            .unwrap();
        assert!(held.is_empty(), "{case}: not held yet");
        if !through {
            node.read_through
                .active_docs(false, &pointers)
                .await
                .unwrap();
        }
        let denylist = Denylist::default();
        if denied {
            denylist.add(&fx.id);
        }
        let calls = fake.active_calls();
        for (use_ids, value) in [(false, &fx.pointer), (true, &fx.id)] {
            let docs = active_entity_docs(
                &node.pool,
                through.then_some(node.read_through.as_ref()),
                use_ids,
                std::slice::from_ref(value),
                denied.then_some(&denylist),
            )
            .await
            .unwrap();
            let ids: Vec<&str> = docs.iter().map(|d| d.id.as_str()).collect();
            let want: Vec<&str> = if denied { vec![] } else { vec![&fx.id] };
            assert_eq!(ids, want, "{case} use_ids={use_ids}");
        }
        assert_eq!(fake.active_calls() - calls, usize::from(through), "{case}");
    }
}

/// Two processes over one store root and one database: the sync leader (`a`) holds an entity it
/// downloaded and has not flushed; a replica (`b`) runs the refused read-through's locked unlink
/// (past the in-process `is_buffered` check, which cannot see another process). The unlink
/// removes the stored copy, but the leader's flush stores it again under the shared store lock,
/// so its row commits with the file. Once that row is committed, the replica's unlink keeps it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_sync_leaders_held_entity_commits_with_its_file_despite_another_process() {
    use crate::db::scratch::{OwnedDatabase, Schema};
    // Its own database: the store lock is per database, and no other test may hold it.
    require_test_db!(Some(db) = OwnedDatabase::new("refused-two", Schema::Full, 4).await);
    let other = crate::db::connect_pool(
        &db.url,
        &crate::db::PoolSettings {
            max_connections: 4,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let (a_storage, root) = temp_storage("refused-two").await;
    let _root = crate::sync_test_support::RemoveOnDrop(root.clone());
    let b_storage = Storage::from_config(&root).await.unwrap();
    let leader = LiveSyncDeployer::new(
        db.pool.clone(),
        a_storage.clone(),
        1,
        SyncValidation::AuthChainOnly,
    );
    let rows = async |id: &str| -> (i64, i64) {
        sqlx::query_as(
            "SELECT (SELECT count(*) FROM content.deployments WHERE entity_id = $1),
                    (SELECT count(*) FROM content.failed_deployments WHERE entity_id = $1)",
        )
        .bind(id)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    };

    let held = Fixture::new("wearable", &pointer(), now_ms());
    a_storage
        .store(&held.file_hash, held.file.clone().into())
        .await
        .unwrap();
    a_storage
        .store(&held.id, held.bytes.clone().into())
        .await
        .unwrap();
    leader
        .deploy_entity(
            &held.bytes,
            &held.id,
            &signed_chain(&held.id).await,
            DeploymentContext::Synced,
            None,
            None,
        )
        .await
        .unwrap();
    unlink_refused(&other, &b_storage, &held.id).await.unwrap();
    assert!(
        !a_storage.exist(&held.id).await.unwrap(),
        "no row names it yet"
    );
    leader.flush().await.unwrap();
    assert_eq!(rows(&held.id).await, (1, 0), "flushed, not sent to retry");
    assert_eq!(
        b_storage.retrieve(&held.id).await.unwrap().as_deref(),
        Some(held.bytes.as_slice()),
        "stored again before the row committed"
    );

    unlink_refused(&other, &b_storage, &held.id).await.unwrap();
    assert!(
        b_storage.exist(&held.id).await.unwrap(),
        "a committed deployment keeps it"
    );
}
