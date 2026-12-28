//! A world's read-through against an in-process worlds content server (`/world/{name}/about`,
//! `/world/{name}/scenes`, `/world/{name}/settings`, `/world/{name}/permissions`, `/contents/{hash}`) and marketplace subgraph (`POST /subgraph`, the
//! NAMEs each address holds) on a scratch database and a temp blob store: a world held with no
//! scene is mirrored on its first read through the mirror's single-world path, with the chain
//! and signer it was published with and only the files the scene host reads (the rest are left to
//! the content read-through), then served locally; a world of many scenes is filled whole, each
//! scene by the chain its listing row carries; a world the upstream lacks is asked
//! once; a file that does not hash to its name, a chain that does not sign its scene and a
//! signer who may not publish the world each store nothing; a malformed name or an ENS world is
//! never asked about; a local or blocked world is left alone, even one that turns so mid-fill;
//! without read-through a miss stays a miss. Needs CATALYST_TEST_DATABASE_URL; skipped without
//! it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use alloy::signers::{Signer, local::PrivateKeySigner};
use axum::body::Body;
use axum::extract::{Path, Query, RawQuery, State};
use axum::http::{Request, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tower::ServiceExt;

use catalyst::auth::hash::hash_bytes_v1;
use catalyst::chain_index::{ChainIndex, IndexSettings};
use catalyst::comms::access::{Access, AccessGrant};
use catalyst::comms::world_identity::WorldName;
use catalyst::config::Config;
use catalyst::content::ContentState;
use catalyst::content::deploy_remote_entity::ByteBudget;
use catalyst::content::read_through::{Downloads, Fills, MAX_CONCURRENT_DOWNLOADS, ReadThrough};
use catalyst::content::{get_content, sync, validator};
use catalyst::jobs::Jobs;
use catalyst::shared::identity::Address;
use catalyst::storage::Storage;
use catalyst::worlds;
use catalyst::worlds::mirror::MirrorSettings;
use catalyst::worlds::policy::{PersonalWorldsPolicy, Policy};
use catalyst::worlds::{Settings, WorldReadThrough, WorldsState};
use catalyst_config::posture;

use crate::db;

/// The readers' guard: longer than any fill here, so the answer is the fill's.
const WAIT: Duration = Duration::from_secs(30);
/// Longer than any run, so no assertion depends on how long the run took.
const NEGATIVE_TTL: Duration = Duration::from_secs(24 * 3600);
/// The NAME holder every world here is published by.
const OWNER_KEY: &str = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
/// A signer who holds no NAME.
const INTRUDER_KEY: &str = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

fn address(key: &str) -> String {
    format!("{:#x}", key.parse::<PrivateKeySigner>().unwrap().address())
}

/// A SIGNER + ECDSA_SIGNED_ENTITY chain naming `entity_id`, its signature by `key` over
/// `signed_id` (the entity id itself unless the chain is forged).
async fn chain(key: &str, entity_id: &str, signed_id: &str) -> Value {
    let key: PrivateKeySigner = key.parse().unwrap();
    let signature = key.sign_message(signed_id.as_bytes()).await.unwrap();
    json!([
        {"type": "SIGNER", "payload": format!("{:#x}", key.address())},
        {"type": "ECDSA_SIGNED_ENTITY", "payload": entity_id, "signature": signature.to_string()}
    ])
}

#[derive(Default)]
struct Upstream {
    /// world -> scene entity ids.
    worlds: HashMap<String, Vec<String>>,
    blobs: HashMap<String, Vec<u8>>,
    about_calls: HashMap<String, usize>,
    spawn_coordinates: HashMap<String, String>,
    /// entity id -> the deployment auth chain `/scenes` lists.
    chains: HashMap<String, Value>,
    /// address -> the NAME labels the subgraph says it holds.
    names: HashMap<String, Vec<String>>,
    content_calls: HashMap<String, usize>,
    /// The query string of every `/scenes` request.
    scenes_queries: Vec<String>,
    /// Holds the next `/scenes` request until the test releases it.
    gate: Option<Arc<Gate>>,
    /// Every request, including 503s counted before the per-path handlers.
    requests: usize,
    /// Simulate an unavailable origin while recording attempted requests.
    unavailable: bool,
    /// Requests to a path the fake does not route (the catalogue `/index` among them).
    unrouted: usize,
    /// world -> its `/permissions` answer; `null` answers 500, and a world without one answers
    /// the default (unrestricted, no grants), as upstream does for any name.
    permissions: HashMap<String, Value>,
    permissions_calls: usize,
}

type Shared = Arc<Mutex<Upstream>>;

#[derive(Default)]
struct Gate {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

async fn fake_about(
    State((s, base)): State<(Shared, String)>,
    Path(name): Path<String>,
) -> axum::response::Response {
    let mut st = s.lock();
    st.requests += 1;
    *st.about_calls.entry(name.clone()).or_default() += 1;
    let Some(scenes) = st.worlds.get(&name).filter(|s| !s.is_empty()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // The newest scene only, as upstream's /about answers.
    let urns: Vec<String> = scenes
        .last()
        .map(|id| format!("urn:decentraland:entity:{id}?=&baseUrl={base}/contents/"))
        .into_iter()
        .collect();
    let spawn = st
        .spawn_coordinates
        .get(&name)
        .map_or("0,0", String::as_str);
    Json(json!({
        "healthy": true, "acceptingUsers": true, "spawnCoordinates": spawn,
        "configurations": {"scenesUrn": urns},
        "comms": {"adapter": "fixed-adapter:signed-login:https://x/comms"}
    }))
    .into_response()
}

#[derive(serde::Deserialize)]
struct Page {
    limit: Option<usize>,
    offset: Option<usize>,
    entity_id: Option<String>,
}

async fn fake_scenes(
    State((s, _)): State<(Shared, String)>,
    Path(name): Path<String>,
    Query(page): Query<Page>,
    RawQuery(raw): RawQuery,
) -> axum::response::Response {
    let gate = s.lock().gate.take();
    if let Some(gate) = gate {
        gate.entered.notify_one();
        gate.release.notified().await;
    }
    let mut st = s.lock();
    st.requests += 1;
    st.scenes_queries.push(raw.unwrap_or_default());
    let ids: Vec<String> = st
        .worlds
        .get(&name)
        .into_iter()
        .flatten()
        .filter(|id| page.entity_id.as_ref().is_none_or(|wanted| wanted == *id))
        .cloned()
        .collect();
    let scenes: Vec<Value> = ids
        .iter()
        .skip(page.offset.unwrap_or(0))
        .take(page.limit.unwrap_or(100))
        .map(|id| {
            json!({
                "worldName": name, "entityId": id,
                "deploymentAuthChain": st.chains.get(id).cloned().unwrap_or(json!([])),
                "size": LISTED_SIZE,
            })
        })
        .collect();
    Json(json!({"scenes": scenes, "total": ids.len()})).into_response()
}

async fn fake_subgraph(
    State((s, _)): State<(Shared, String)>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let mut st = s.lock();
    st.requests += 1;
    // The NAME's holder by label (worlds asks who holds a world's NAME).
    if let Some(label) = body["variables"]["name"].as_str() {
        let nfts: Vec<Value> = st
            .names
            .iter()
            .filter(|(_, names)| names.iter().any(|n| n.to_lowercase() == label))
            .map(|(owner, _)| json!({"id": format!("name-{label}"), "owner": {"id": owner}}))
            .collect();
        return Json(json!({"data": {"nfts": nfts}}));
    }
    let owner = body["variables"]["owner"].as_str().unwrap_or_default();
    let first_page = body["variables"]["idFrom"]
        .as_str()
        .unwrap_or_default()
        .is_empty();
    let nfts: Vec<Value> = match st.names.get(owner) {
        Some(names) if first_page => names
            .iter()
            .map(|n| json!({"id": format!("name-{n}"), "name": n}))
            .collect(),
        _ => Vec::new(),
    };
    Json(json!({"data": {"nfts": nfts}}))
}

async fn fake_contents(
    State((s, _)): State<(Shared, String)>,
    Path(hash): Path<String>,
) -> axum::response::Response {
    let mut st = s.lock();
    st.requests += 1;
    *st.content_calls.entry(hash.clone()).or_default() += 1;
    match st.blobs.get(&hash) {
        Some(bytes) => (StatusCode::OK, bytes.clone()).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn fake_permissions(
    State((s, _)): State<(Shared, String)>,
    Path(name): Path<String>,
) -> axum::response::Response {
    let mut st = s.lock();
    st.requests += 1;
    st.permissions_calls += 1;
    match st.permissions.get(&name) {
        Some(Value::Null) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        Some(body) => Json(body.clone()).into_response(),
        None => Json(permissions(ZERO_OWNER, &[])).into_response(),
    }
}

const ZERO_OWNER: &str = "0x0000000000000000000000000000000000000000";

/// The upstream's `/permissions` for a world: `owner` and the deployment allow-list.
fn permissions(owner: &str, deployers: &[&str]) -> Value {
    json!({
        "permissions": {
            "deployment": {"type": "allow-list", "wallets": deployers},
            "access": {"type": "unrestricted"}
        },
        "owner": owner
    })
}

/// No world here has settings upstream: a fill keeps the defaults.
async fn fake_settings(State((s, _)): State<(Shared, String)>) -> StatusCode {
    s.lock().requests += 1;
    StatusCode::NOT_FOUND
}

async fn fake_other(State((s, _)): State<(Shared, String)>) -> StatusCode {
    let mut st = s.lock();
    st.requests += 1;
    st.unrouted += 1;
    StatusCode::NOT_FOUND
}

async fn start_fake() -> (Shared, String) {
    let state: Shared = Arc::new(Mutex::new(Upstream::default()));
    let observer = state.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let app = Router::new()
        .route("/world/{name}/about", get(fake_about))
        .route("/world/{name}/scenes", get(fake_scenes))
        .route("/world/{name}/permissions", get(fake_permissions))
        .route("/world/{name}/settings", get(fake_settings))
        .route("/subgraph", post(fake_subgraph))
        .route("/contents/{hash}", get(fake_contents))
        .fallback(fake_other)
        .layer(axum::middleware::from_fn(
            move |request, next: axum::middleware::Next| {
                let state = observer.clone();
                async move {
                    {
                        let mut state = state.lock();
                        if state.unavailable {
                            state.requests += 1;
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                    }
                    next.run(request).await
                }
            },
        ))
        .with_state((state.clone(), base.clone()));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (state, base)
}

/// The size the fake `/scenes` lists for every scene, as the upstream does (a string).
const LISTED_SIZE: &str = "4242";

/// The bytes of the asset every [`add_world`] scene carries beside its main file.
fn asset_of(world: &str) -> Vec<u8> {
    format!("model.glb of {world}").into_bytes()
}

/// One scene with a main file and one asset, signed by the holder of the world's NAME (the personal world's
/// own address); returns (entity id, file hash).
async fn add_world(fake: &Shared, world: &str) -> (String, String) {
    let owner = world
        .strip_suffix(".dcl.eth")
        .filter(|label| label.starts_with("0x"))
        .map_or(OWNER_KEY, |_| INTRUDER_KEY);
    let file = format!("main.js of {world}").into_bytes();
    let file_hash = hash_bytes_v1(&file);
    let asset = asset_of(world);
    let asset_hash = hash_bytes_v1(&asset);
    let entity = json!({
        "version": "v3",
        "type": "scene",
        "pointers": ["0,0"],
        "timestamp": 1_700_000_000_000i64,
        "content": [
            {"file": "main.js", "hash": file_hash},
            {"file": "model.glb", "hash": asset_hash}
        ],
        "metadata": {
            "main": "main.js",
            "display": {"title": world},
            "scene": {"base": "0,0", "parcels": ["0,0"]},
            "worldConfiguration": {"name": world}
        }
    });
    let bytes = serde_json::to_vec(&entity).unwrap();
    let id = hash_bytes_v1(&bytes);
    let signed = chain(owner, &id, &id).await;
    let mut st = fake.lock();
    st.blobs.insert(file_hash.clone(), file);
    st.blobs.insert(asset_hash, asset);
    st.blobs.insert(id.clone(), bytes);
    st.worlds.insert(world.to_string(), vec![id.clone()]);
    st.chains.insert(id.clone(), signed);
    if let Some(label) = world.strip_suffix(".dcl.eth") {
        st.names
            .entry(address(OWNER_KEY))
            .or_default()
            .push(label.to_string());
    }
    (id, file_hash)
}

/// `count` scenes of `world` on parcels `0,0`, `1,0`, ..., deployed oldest first, each with its
/// own main file and signed by the holder of the world's NAME; returns their entity ids, oldest
/// first.
async fn add_scenes(fake: &Shared, world: &str, count: usize) -> Vec<String> {
    let mut ids = Vec::with_capacity(count);
    for i in 0..count {
        let file = format!("main.js of {world} #{i}").into_bytes();
        let file_hash = hash_bytes_v1(&file);
        let parcel = format!("{i},0");
        let entity = json!({
            "version": "v3",
            "type": "scene",
            "pointers": [parcel],
            "timestamp": 1_700_000_000_000i64 + i64::try_from(i).unwrap(),
            "content": [{"file": "main.js", "hash": file_hash}],
            "metadata": {
                "main": "main.js",
                "display": {"title": format!("{world} #{i}")},
                "scene": {"base": parcel, "parcels": [parcel]},
                "worldConfiguration": {"name": world}
            }
        });
        let bytes = serde_json::to_vec(&entity).unwrap();
        let id = hash_bytes_v1(&bytes);
        let signed = chain(OWNER_KEY, &id, &id).await;
        let mut st = fake.lock();
        st.blobs.insert(file_hash, file);
        st.blobs.insert(id.clone(), bytes);
        st.chains.insert(id.clone(), signed);
        ids.push(id);
    }
    let mut st = fake.lock();
    st.worlds.insert(world.to_string(), ids.clone());
    let label = world.strip_suffix(".dcl.eth").unwrap();
    st.names
        .entry(address(OWNER_KEY))
        .or_default()
        .push(label.to_string());
    ids
}

struct Node {
    state: Arc<WorldsState>,
    storage: Arc<Storage>,
    tmp: std::path::PathBuf,
}

impl Node {
    async fn new(pool: sqlx::PgPool, source: &str, tag: &str, read_through: bool) -> Self {
        let downloads = Downloads::new(
            MAX_CONCURRENT_DOWNLOADS,
            Arc::new(ByteBudget::new(1024 * 1024 * 1024)),
        );
        Self::with_downloads(pool, source, tag, read_through.then_some(downloads)).await
    }

    /// A read-through node under `WORLDS_READ_THROUGH_TRUST_UPSTREAM_GRANTS`.
    async fn trusting_grants(pool: sqlx::PgPool, source: &str, tag: &str) -> Self {
        let downloads = Downloads::new(
            MAX_CONCURRENT_DOWNLOADS,
            Arc::new(ByteBudget::new(1024 * 1024 * 1024)),
        );
        let settings = MirrorSettings::for_tests(source).trusting_upstream_grants(true);
        Self::with_settings(pool, settings, source, tag, Some(downloads)).await
    }

    async fn with_downloads(
        pool: sqlx::PgPool,
        source: &str,
        tag: &str,
        downloads: Option<Downloads>,
    ) -> Self {
        // The read-through alone, as a node without WORLDS_CONTENT_MIRROR_ENABLED runs it.
        let settings = MirrorSettings::for_tests(source);
        Self::with_settings(pool, settings, source, tag, downloads).await
    }

    async fn with_settings(
        pool: sqlx::PgPool,
        settings: MirrorSettings,
        source: &str,
        tag: &str,
        downloads: Option<Downloads>,
    ) -> Self {
        let tmp = std::env::temp_dir().join(format!(
            "catalyst-worlds-rt-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let storage = Arc::new(Storage::from_config(&tmp).await.unwrap());
        let index = Arc::new(ChainIndex::new(
            catalyst::http::Outbound::for_tests(),
            IndexSettings {
                marketplace_subgraph_url: Some(format!("{source}/subgraph")),
                ..IndexSettings::for_tests()
            },
        ));
        index.allow_loopback_for_tests();
        let policy = Arc::new(
            Policy::new(pool.clone(), PersonalWorldsPolicy::disabled(), Some(index))
                .with_subgraph_names(),
        );
        let state = Arc::new(WorldsState::new(
            pool,
            storage.clone(),
            Settings::for_tests("http://127.0.0.1:5210"),
            Some(settings),
            catalyst::http::Outbound::for_tests(),
        ));
        if let Some(downloads) = downloads {
            assert!(state.attach_read_through(WorldReadThrough {
                fills: Fills::with_negative_ttl(4, WAIT, NEGATIVE_TTL),
                downloads,
                policy,
            }));
        }
        Self {
            state,
            storage,
            tmp,
        }
    }

    async fn get(&self, path: &str) -> (StatusCode, Value) {
        let resp = catalyst::worlds::router(self.state.clone())
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// (chain, deployer) of each scene row.
    async fn signatures(&self, world: &str) -> Vec<(Value, String)> {
        sqlx::query_as(
            "SELECT deployment_auth_chain::jsonb, deployer FROM worlds.world_scenes WHERE world_name = lower($1) ORDER BY entity_id",
        )
        .bind(world)
        .fetch_all(&self.state.pool)
        .await
        .unwrap()
    }

    async fn scene_rows(&self, world: &str) -> Vec<(String, Option<String>)> {
        sqlx::query_as(
            "SELECT entity_id, mirror_source FROM worlds.world_scenes WHERE world_name = lower($1) ORDER BY entity_id",
        )
        .bind(world)
        .fetch_all(&self.state.pool)
        .await
        .unwrap()
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.tmp);
    }
}

fn about_calls(fake: &Shared, world: &str) -> usize {
    fake.lock().about_calls.get(world).copied().unwrap_or(0)
}

fn content_calls(fake: &Shared, hash: &str) -> usize {
    fake.lock().content_calls.get(hash).copied().unwrap_or(0)
}

async fn world_rows(pool: &sqlx::PgPool) -> (i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM worlds.worlds), (SELECT count(*) FROM worlds.world_scenes)",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn public_only_read_through_checks_access_and_about_independently_of_scheduled_names() {
    let Some(scratch) = db::scratch_database().await else {
        return;
    };
    let (fake, base) = start_fake().await;
    let mut settings = MirrorSettings::for_tests(&base);
    settings.public_only = true;
    settings.scheduled_names = vec!["scheduled.dcl.eth".to_owned()];
    let downloads = Downloads::new(
        MAX_CONCURRENT_DOWNLOADS,
        Arc::new(ByteBudget::new(1024 * 1024 * 1024)),
    );
    let node = Node::with_settings(
        scratch.pool.clone(),
        settings,
        &base,
        "public-only",
        Some(downloads),
    )
    .await;
    let (restricted_id, restricted_file) = add_world(&fake, "restricted.dcl.eth").await;
    let (blocked_id, blocked_file) = add_world(&fake, "blocked.dcl.eth").await;
    add_world(&fake, "open.dcl.eth").await;
    {
        let mut st = fake.lock();
        let mut body = permissions(&address(OWNER_KEY), &[]);
        body["permissions"]["access"] = json!({"type": "allow-list", "wallets": []});
        st.permissions.insert("restricted.dcl.eth".to_owned(), body);
        st.worlds.remove("blocked.dcl.eth");
    }
    for world in ["restricted.dcl.eth", "blocked.dcl.eth"] {
        assert_eq!(
            node.get(&format!("/world/{world}/about")).await.0,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));
    for hash in [restricted_id, restricted_file, blocked_id, blocked_file] {
        assert_eq!(content_calls(&fake, &hash), 0);
    }
    assert_eq!(
        node.get("/world/open.dcl.eth/about").await.0,
        StatusCode::OK
    );
    assert_eq!(world_rows(&scratch.pool).await, (1, 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_not_held_is_mirrored_on_first_read_then_served_locally() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "hit", true).await;
    let (id, file_hash) = add_world(&fake, "rt.dcl.eth").await;

    let (status, about) = node.get("/world/RT.dcl.eth/about").await;
    assert_eq!(status, StatusCode::OK, "{about}");
    let urns = about["configurations"]["scenesUrn"].to_string();
    assert!(urns.contains(&id), "{urns}");
    assert_eq!(
        node.scene_rows("rt.dcl.eth").await,
        vec![(id.clone(), Some(base.clone()))]
    );
    assert!(node.storage.exist(&id).await.unwrap());
    assert!(node.storage.exist(&file_hash).await.unwrap());
    // Only the scene host's files are stored; an asset is read through when first asked for.
    let asset_hash = hash_bytes_v1(&asset_of("rt.dcl.eth"));
    assert!(!node.storage.exist(&asset_hash).await.unwrap());
    assert_eq!(content_calls(&fake, &asset_hash), 0);
    let published = fake.lock().chains[&id].clone();
    assert_eq!(
        node.signatures("rt.dcl.eth").await,
        vec![(published.clone(), address(OWNER_KEY))]
    );

    let (status, scenes) = node.get("/world/rt.dcl.eth/scenes").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(scenes["total"], 1);
    assert_eq!(scenes["scenes"][0]["entityId"], id);
    assert_eq!(scenes["scenes"][0]["deploymentAuthChain"], published);
    assert_eq!(scenes["scenes"][0]["deployer"], json!(address(OWNER_KEY)));
    assert_eq!(scenes["scenes"][0]["size"], LISTED_SIZE);
    assert_eq!(about_calls(&fake, "rt.dcl.eth"), 1);

    // A personal world is its own address's to publish, NAME or none.
    let personal = format!("{}.dcl.eth", address(INTRUDER_KEY));
    add_world(&fake, &personal).await;
    let (status, about) = node.get(&format!("/world/{personal}/about")).await;
    assert_eq!(status, StatusCode::OK, "{about}");
    assert_eq!(node.signatures(&personal).await[0].1, address(INTRUDER_KEY));

    // A world the upstream does not have: asked once, then the cached miss answers.
    for _ in 0..2 {
        let (status, _) = node.get("/world/nope.dcl.eth/about").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, scenes) = node.get("/world/nope.dcl.eth/scenes").await;
        assert_eq!(
            (status, scenes["total"].clone()),
            (StatusCode::OK, json!(0))
        );
    }
    assert_eq!(about_calls(&fake, "nope.dcl.eth"), 1);

    drop(node);
    scratch.teardown().await;
}

/// A fill stores the access setting the upstream's `/permissions` reports, in the same
/// transaction as the scenes, so a world restricted upstream is never served open here; an
/// access type this node does not know fails the fill and stores nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fill_stores_the_upstream_access_setting() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "access", true).await;
    let listed = address(INTRUDER_KEY);
    let community = "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f";
    let (guarded, odd) = ("guarded.dcl.eth", "odd.dcl.eth");
    add_world(&fake, guarded).await;
    add_world(&fake, odd).await;
    {
        let mut st = fake.lock();
        let mut body = permissions(&address(OWNER_KEY), &[]);
        body["permissions"]["access"] = json!({"type": "allow-list", "wallets": [listed.to_uppercase().replace("0X", "0x")],
                   "communities": [community]});
        st.permissions.insert(guarded.to_string(), body);
        let mut body = permissions(&address(OWNER_KEY), &[]);
        body["permissions"]["access"] = json!({"type": "members-only"});
        st.permissions.insert(odd.to_string(), body);
    }

    let (status, about) = node.get(&format!("/world/{guarded}/about")).await;
    assert_eq!(status, StatusCode::OK, "{about}");
    let access_type: String =
        sqlx::query_scalar("SELECT access_type FROM worlds.worlds WHERE name = $1")
            .bind(guarded)
            .fetch_one(&scratch.pool)
            .await
            .unwrap();
    assert_eq!(access_type, "allow-list");
    let wallets: Vec<String> = sqlx::query_scalar(
        "SELECT address FROM worlds.world_permissions WHERE world_name = $1 AND permission = 'access'",
    )
    .bind(guarded)
    .fetch_all(&scratch.pool)
    .await
    .unwrap();
    assert_eq!(wallets, vec![listed]);
    let communities: Vec<String> = sqlx::query_scalar(
        "SELECT community_id::text FROM worlds.world_access_communities WHERE world_name = $1",
    )
    .bind(guarded)
    .fetch_all(&scratch.pool)
    .await
    .unwrap();
    assert_eq!(communities, vec![community.to_string()]);

    let (status, _) = node.get(&format!("/world/{odd}/about")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(node.scene_rows(odd).await.is_empty());
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM worlds.worlds WHERE name = $1")
        .bind(odd)
        .fetch_one(&scratch.pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_read_through_alone_reads_only_the_world_asked_for_and_runs_no_pass() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "alone", true).await;
    let (id, file_hash) = add_world(&fake, "basiccontroller.dcl.eth").await;
    add_world(&fake, "other.dcl.eth").await;

    let (status, about) = node.get("/world/basiccontroller.dcl.eth/about").await;
    assert_eq!(status, StatusCode::OK, "{about}");
    assert!(node.storage.exist(&id).await.unwrap());
    assert!(node.storage.exist(&file_hash).await.unwrap());
    assert_eq!(about_calls(&fake, "other.dcl.eth"), 0);
    assert!(node.scene_rows("other.dcl.eth").await.is_empty());
    assert_eq!(fake.lock().unrouted, 0, "no catalogue /index was asked");

    let (status, report) = node.get("/worlds/status").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(report["mirror"]["enabled"], false);
    assert_eq!(report["mirror"]["source"], json!(base));
    assert_eq!(report["mirror"]["intervalSeconds"], Value::Null);

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_file_that_does_not_hash_to_its_name_stores_nothing() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "forged", true).await;
    let (_, file_hash) = add_world(&fake, "forged.dcl.eth").await;
    fake.lock()
        .blobs
        .insert(file_hash.clone(), b"planted".to_vec());

    let (status, _) = node.get("/world/forged.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(node.scene_rows("forged.dcl.eth").await.is_empty());
    assert!(!node.storage.exist(&file_hash).await.unwrap());

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_read_through_a_world_not_held_stays_a_miss() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "island", false).await;
    add_world(&fake, "island.dcl.eth").await;

    let (status, _) = node.get("/world/island.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, scenes) = node.get("/world/island.dcl.eth/scenes").await;
    assert_eq!(
        (status, scenes["total"].clone()),
        (StatusCode::OK, json!(0))
    );
    assert_eq!(about_calls(&fake, "island.dcl.eth"), 0);
    assert!(node.scene_rows("island.dcl.eth").await.is_empty());

    drop(node);
    scratch.teardown().await;
}

/// A local publish and an imported scene have the same durable holding: SQL names
/// the original entity and files in the store, with no mirror source on the rows.
async fn hold_local_scene(
    pool: &sqlx::PgPool,
    storage: &Storage,
    fixture: &Shared,
    name: &str,
    access: &str,
) -> (String, [String; 2]) {
    let (entity_id, main) = add_world(fixture, name).await;
    let model = hash_bytes_v1(&asset_of(name));
    let (entity, chain) = {
        let fixture = fixture.lock();
        (
            fixture.blobs[&entity_id].clone(),
            fixture.chains[&entity_id].clone(),
        )
    };
    let owner = address(OWNER_KEY);
    let size = i64::try_from(entity.len()).unwrap();
    storage
        .store(&entity_id, entity.clone().into())
        .await
        .unwrap();
    storage
        .store(&main, format!("main.js of {name}").into_bytes().into())
        .await
        .unwrap();
    storage.store(&model, asset_of(name).into()).await.unwrap();
    sqlx::query("INSERT INTO worlds.worlds (name, owner, access_type) VALUES ($1, $2, $3)")
        .bind(name)
        .bind(&owner)
        .bind(access)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO worlds.world_scenes (world_name, entity_id, deployment_auth_chain, entity, deployer, parcels, size) \
         VALUES ($1, $2, $3, $4, $5, ARRAY['0,0'], $6)",
    )
    .bind(name)
    .bind(&entity_id)
    .bind(sqlx::types::Json(chain))
    .bind(sqlx::types::Json(serde_json::from_slice::<Value>(&entity).unwrap()))
    .bind(owner)
    .bind(size)
    .execute(pool)
    .await
    .unwrap();
    (entity_id, [main, model])
}

struct CutoverDirectory(PathBuf);

impl Drop for CutoverDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn worlds_cutover_serves_local_data_and_never_asks_the_retired_source() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let pool = &scratch.pool;
    let (retired, former_source) = start_fake().await;
    let (peer, peer_source) = start_fake().await;
    let config_for = |worlds_source: &str| {
        let mut env: HashMap<_, _> = [
            ("DATABASE_URL", "postgres:///fixture"),
            ("PUBLIC_URL", "https://node.example.org"),
            ("SYNC_SOURCE", peer_source.as_str()),
            ("READ_THROUGH_ENABLED", "true"),
            ("WORLDS_CONTENT_MIRROR_ENABLED", "false"),
            ("WORLDS_CONTENT_MIRROR_SOURCE", worlds_source),
            ("WORLDS_READ_THROUGH_TRUST_UPSTREAM_GRANTS", "false"),
            ("BLOCKED_WORLD_NAMES", "blocked.dcl.eth"),
        ]
        .map(|(key, value)| (key, value.to_owned()))
        .into_iter()
        .collect();
        let defaults = posture::expand(posture::Posture::Mirror, &|key| env.get(key).cloned());
        env.extend(defaults);
        Config::parse_env_for_tests(env).unwrap()
    };
    let config = config_for("");
    let folder = CutoverDirectory(
        std::env::temp_dir().join(format!("catalyst-worlds-cutover-{}", uuid::Uuid::new_v4())),
    );
    let storage = Arc::new(Storage::from_config(&folder.0).await.unwrap());
    let local = "published.dcl.eth";
    let selected = "selected.dcl.eth";
    let outside = "outside.dcl.eth";
    let (local_id, local_files) =
        hold_local_scene(pool, &storage, &retired, local, "unrestricted").await;
    let (selected_id, selected_files) =
        hold_local_scene(pool, &storage, &retired, selected, "allow-list").await;
    hold_local_scene(pool, &storage, &retired, "blocked.dcl.eth", "unrestricted").await;
    let (outside_id, _) = add_world(&retired, outside).await;
    let visitor = Address::parse(&address(INTRUDER_KEY)).unwrap();
    for permission in ["access", "deployment"] {
        sqlx::query("INSERT INTO worlds.world_permissions (world_name, permission, address) VALUES ($1, $2, $3)")
            .bind(selected)
            .bind(permission)
            .bind(visitor.as_str())
            .execute(pool)
            .await
            .unwrap();
    }
    // Observe non-fixture hosts for initial Content requests. The Worlds fill
    // and scheduled refresh are guarded separately by the absent mirror settings.
    let unexpected_host = Arc::new(AtomicBool::new(false));
    let probe = unexpected_host.clone();
    let proxy_target = former_source.clone();
    let client = reqwest::Client::builder()
        .no_proxy()
        .proxy(reqwest::Proxy::custom(move |url| {
            if url.host_str() == Some("127.0.0.1") {
                return None;
            }
            probe.store(true, Ordering::Relaxed);
            Some(proxy_target.clone())
        }))
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let _ = client
        .get("https://worlds-proxy-control.invalid")
        .send()
        .await;
    assert!(unexpected_host.swap(false, Ordering::Relaxed));
    let before_controls = retired.lock().requests;

    let make_reads = |config: &Config, storage: &Arc<Storage>| {
        ReadThrough::from_config(
            config,
            &[],
            pool.clone(),
            storage.clone(),
            sync::test_sync_client(client.clone()),
            Arc::new(validator::Sources::new(
                storage.clone(),
                catalyst::http::Outbound::for_tests(),
                None,
                validator::Settings::default(),
            )),
        )
        .unwrap()
        .unwrap()
    };

    // The excluded world exists at the former source. With its address still
    // configured, a missing CID also reaches that source, even during an outage.
    let control_url = format!("{former_source}/world/{outside}/about");
    let reply = client.get(control_url).send().await.unwrap();
    assert_eq!(reply.status(), StatusCode::OK);
    retired.lock().unavailable = true;
    let control_cid = hash_bytes_v1(b"missing file for the pre-cutover control");
    make_reads(&config_for(&former_source), &storage)
        .fill_content(&control_cid)
        .await;
    assert_eq!(content_calls(&peer, &control_cid), 1);
    assert_eq!(retired.lock().requests, before_controls + 2);
    let retired_calls = retired.lock().requests;
    drop(storage);

    // Rebuild the serving states and job registry over the same persisted inputs.
    for admitted in [true, false] {
        let peer_calls = peer.lock().requests;
        let storage = Arc::new(Storage::from_config(&folder.0).await.unwrap());
        let http = catalyst::http::Outbound::for_tests();
        let mirror = MirrorSettings::from_config(&config, &[]).unwrap();
        assert!(mirror.is_none());
        let worlds = Arc::new(WorldsState::new(
            pool.clone(),
            storage.clone(),
            Settings::from_config(&config),
            mirror,
            http,
        ));
        let policy = Arc::new(
            Policy::new(pool.clone(), PersonalWorldsPolicy::disabled(), None)
                .with_name_deny_list(worlds.names.clone()),
        );
        assert!(worlds.attach_policy(policy.clone()));
        let reads = Arc::new(make_reads(&config, &storage));
        assert!(worlds.attach_read_through(WorldReadThrough {
            fills: Fills::with_negative_ttl(4, WAIT, NEGATIVE_TTL),
            downloads: reads.downloads().clone(),
            policy: policy.clone(),
        }));
        let jobs = Jobs::new().with_first_pass_now(true);
        worlds.spawn_jobs(&jobs);
        assert!(
            jobs.report()
                .iter()
                .all(|job| job.name != "worlds-content-mirror")
        );

        let core = Arc::new(worlds::core::CoreState::new(
            pool.clone(),
            storage.clone(),
            policy.clone(),
            worlds::core::Settings::for_tests(None),
            None,
        ));
        let blobs = Arc::new(ContentState::new(
            pool.clone(),
            catalyst::content::Settings::for_tests(),
            storage.clone(),
        ));
        assert!(blobs.attach_read_through(reads));
        let routes = worlds::router(worlds)
            .merge(worlds::core::router(core))
            .merge(
                Router::new()
                    .route("/contents/{hash}", get(get_content::get_world_content))
                    .with_state(blobs.clone()),
            );
        let app = Router::new().nest("/worlds-content-server", routes).merge(
            Router::new()
                .route("/content/contents/{hash}", get(get_content::get_content))
                .with_state(blobs.clone()),
        );
        let get = |path: String| {
            app.clone().oneshot(
                Request::get(format!("/worlds-content-server{path}"))
                    .body(Body::empty())
                    .unwrap(),
            )
        };
        for (name, id, files) in [
            (local, &local_id, &local_files),
            (selected, &selected_id, &selected_files),
        ] {
            let about = get(format!("/world/{name}/about")).await.unwrap();
            assert_eq!(about.status(), StatusCode::OK);
            let body = axum::body::to_bytes(about.into_body(), usize::MAX)
                .await
                .unwrap();
            let document: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                document["configurations"]["scenesUrn"],
                json!([format!(
                    "urn:decentraland:entity:{id}?=&baseUrl=https://node.example.org/worlds-content-server/contents/"
                )])
            );
            for key in [id, &files[0], &files[1]] {
                let file = get(format!("/contents/{key}")).await.unwrap();
                assert_eq!(file.status(), StatusCode::OK);
                let bytes = axum::body::to_bytes(file.into_body(), usize::MAX)
                    .await
                    .unwrap();
                assert_eq!(hash_bytes_v1(&bytes), *key);
            }
        }
        for name in [outside, "blocked.dcl.eth"] {
            assert_eq!(
                get(format!("/world/{name}/about")).await.unwrap().status(),
                StatusCode::NOT_FOUND
            );
        }
        let miss = get(format!("/world/{outside}/scenes")).await.unwrap();
        assert_eq!(miss.status(), StatusCode::OK);
        let body = axum::body::to_bytes(miss.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({"scenes": [], "total": 0})
        );
        assert_eq!(world_rows(pool).await, (3, 3));
        let permissions = get(format!("/world/{selected}/permissions")).await.unwrap();
        assert_eq!(permissions.status(), StatusCode::OK);
        let body = axum::body::to_bytes(permissions.into_body(), usize::MAX)
            .await
            .unwrap();
        let permissions: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            permissions["permissions"]["deployment"]["wallets"],
            if admitted {
                json!([visitor.as_str()])
            } else {
                json!([])
            }
        );
        let world = WorldName::parse(selected).unwrap();
        let can_access = || {
            policy.can_access(
                &world,
                &visitor,
                None,
                None,
                None,
                chrono::Utc::now().naive_utc(),
            )
        };
        assert_eq!(
            can_access().await.unwrap(),
            if admitted {
                Access::Allowed(AccessGrant::AllowListed)
            } else {
                Access::NotAllowed
            }
        );

        assert_eq!(
            peer.lock().requests,
            peer_calls,
            "held files and excluded world lookups must not ask peers"
        );
        if admitted {
            sqlx::query(
                "DELETE FROM worlds.world_permissions WHERE world_name = $1 AND address = $2",
            )
            .bind(selected)
            .bind(visitor.as_str())
            .execute(pool)
            .await
            .unwrap();
            assert_eq!(can_access().await.unwrap(), Access::NotAllowed);
        } else {
            // An arbitrary missing CID can still ask the Content peer.
            assert_eq!(
                get(format!("/contents/{outside_id}"))
                    .await
                    .unwrap()
                    .status(),
                StatusCode::NOT_FOUND
            );
            assert_eq!(content_calls(&peer, &outside_id), 1);
            let [main, model] = &selected_files;
            // The missing blob may reach the peer only after the denial is lifted.
            storage.delete_strict(main).await.unwrap();
            // The fixture uses the in-memory denylist in place of SQL moderation.
            blobs.denylist.add(main);
            assert_eq!(
                get(format!("/contents/{main}")).await.unwrap().status(),
                StatusCode::NOT_FOUND
            );
            assert_eq!(content_calls(&peer, main), 0);
            blobs.denylist.remove(main);
            assert_eq!(
                get(format!("/contents/{main}")).await.unwrap().status(),
                StatusCode::NOT_FOUND
            );
            assert_eq!(content_calls(&peer, main), 1);
            storage
                .store(main, format!("main.js of {selected}").into_bytes().into())
                .await
                .unwrap();
            assert_eq!(
                get(format!("/contents/{main}")).await.unwrap().status(),
                StatusCode::OK
            );
            peer.lock().blobs.insert(model.clone(), asset_of(selected));
            storage.delete_strict(model).await.unwrap();
            let through_content = app
                .clone()
                .oneshot(
                    Request::get(format!("/content/contents/{model}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(through_content.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(through_content.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(hash_bytes_v1(&bytes), *model);
            assert_eq!(content_calls(&peer, model), 1);
        }
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
        assert_eq!(
            retired.lock().requests,
            retired_calls,
            "only the controls reached the retired origin"
        );
        assert!(!unexpected_host.load(Ordering::Relaxed));
    }
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_no_worlds_server_can_hold_is_never_asked_about() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "probe", true).await;
    add_world(&fake, "rt.dcl.eth").await;

    for probe in [
        "rt.dcl.eth%5Cabout%3F0",
        "rt.dcl.eth%5Cabout%3F1",
        "rt.dcl.eth%5Cabout%3F2",
        "rt.dcl.eth%3Fx",
        "rt.dcl.eth%23x",
        "rt..eth",
        "..",
        "my-world.dcl.eth",
    ] {
        for route in ["about", "scenes"] {
            let (status, body) = node.get(&format!("/world/{probe}/{route}")).await;
            match route {
                "about" => assert_eq!(status, StatusCode::NOT_FOUND, "{probe}: {body}"),
                _ => assert_eq!((status, body["total"].clone()), (StatusCode::OK, json!(0))),
            }
        }
    }
    assert_eq!(fake.lock().requests, 0);
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_scene_whose_chain_does_not_sign_it_stores_nothing() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "unsigned", true).await;
    let (id, file_hash) = add_world(&fake, "unsigned.dcl.eth").await;
    // The owner's signature, but over another entity: the chain names this scene and does not
    // sign it.
    let forged = chain(OWNER_KEY, &id, &file_hash).await;
    fake.lock().chains.insert(id.clone(), forged);

    let (status, _) = node.get("/world/unsigned.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(node.scene_rows("unsigned.dcl.eth").await.is_empty());
    assert!(!node.storage.exist(&id).await.unwrap());
    assert!(!node.storage.exist(&file_hash).await.unwrap());
    assert_eq!(content_calls(&fake, &file_hash), 0);
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_scene_signed_by_one_who_may_not_publish_the_world_stores_nothing() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "intruder", true).await;
    let (id, file_hash) = add_world(&fake, "taken.dcl.eth").await;
    // A valid signature by an address that holds no NAME.
    let intruder = chain(INTRUDER_KEY, &id, &id).await;
    fake.lock().chains.insert(id.clone(), intruder);

    let (status, _) = node.get("/world/taken.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, scenes) = node.get("/world/taken.dcl.eth/scenes").await;
    assert_eq!(
        (status, scenes["total"].clone()),
        (StatusCode::OK, json!(0))
    );
    assert!(node.scene_rows("taken.dcl.eth").await.is_empty());
    assert!(!node.storage.exist(&id).await.unwrap());
    // Refused before the entity is fetched.
    assert_eq!(content_calls(&fake, &id), 0);
    assert_eq!(content_calls(&fake, &file_hash), 0);
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));
    // Upstream grants are not trusted unless asked to be.
    assert_eq!(fake.lock().permissions_calls, 0);

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_grantee_signed_world_is_taken_on_the_upstream_grant_only_when_its_owner_holds_the_name()
{
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::trusting_grants(scratch.pool.clone(), &base, "grants").await;
    let (owner, grantee) = (address(OWNER_KEY), address(INTRUDER_KEY));
    let stranger = "0x00000000000000000000000000000000000000dd";
    // Each world's one scene signed by the grantee, who holds no NAME; OWNER holds every label.
    let grantee_world = |world: &'static str, perms: Option<Value>| {
        let fake = fake.clone();
        async move {
            let (id, file_hash) = add_world(&fake, world).await;
            let signed = chain(INTRUDER_KEY, &id, &id).await;
            let mut st = fake.lock();
            st.chains.insert(id.clone(), signed);
            st.permissions
                .insert(world.to_string(), perms.unwrap_or(Value::Null));
            (id, file_hash)
        }
    };

    // The owner the upstream names holds the NAME here and lists the signer: accepted.
    let (id, _) = grantee_world(
        "granted.dcl.eth",
        Some(permissions(
            &owner,
            &[stranger, &grantee.to_uppercase().replace("0X", "0x")],
        )),
    )
    .await;
    let (status, about) = node.get("/world/granted.dcl.eth/about").await;
    assert_eq!(status, StatusCode::OK, "{about}");
    assert!(node.storage.exist(&id).await.unwrap());
    let published = fake.lock().chains[&id].clone();
    assert_eq!(
        node.signatures("granted.dcl.eth").await,
        vec![(published, grantee.clone())]
    );

    // The upstream names an owner this node's NAME authority does not.
    let (id, _) = grantee_world(
        "otherowner.dcl.eth",
        Some(permissions(stranger, &[&grantee])),
    )
    .await;
    // The signer is not on the list.
    let (id2, _) = grantee_world("unlisted.dcl.eth", Some(permissions(&owner, &[stranger]))).await;
    // The permissions cannot be read.
    let (id3, _) = grantee_world("unreadable.dcl.eth", None).await;
    for (world, id) in [
        ("otherowner.dcl.eth", id),
        ("unlisted.dcl.eth", id2),
        ("unreadable.dcl.eth", id3),
    ] {
        let (status, _) = node.get(&format!("/world/{world}/about")).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{world}");
        assert!(node.scene_rows(world).await.is_empty(), "{world}");
        assert!(!node.storage.exist(&id).await.unwrap(), "{world}");
        assert_eq!(content_calls(&fake, &id), 0, "{world}");
    }
    // Asked once per fill for the grant, once more by the accepted fill for its access setting,
    // and a refused world is not asked again while its miss is remembered.
    let calls = fake.lock().permissions_calls;
    assert_eq!(calls, 5);
    let (status, _) = node.get("/world/unreadable.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(fake.lock().permissions_calls, calls);

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_fill_downloads_under_the_bound_content_fills_share() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    // One file in flight across every fill; the test holds it.
    let downloads = Downloads::new(1, Arc::new(ByteBudget::new(1024 * 1024 * 1024)));
    let node = Arc::new(
        Node::with_downloads(
            scratch.pool.clone(),
            &base,
            "bound",
            Some(downloads.clone()),
        )
        .await,
    );
    let (id, file_hash) = add_world(&fake, "bound.dcl.eth").await;
    let held = downloads.slot().await.unwrap();

    let read = {
        let node = node.clone();
        tokio::spawn(async move { node.get("/world/bound.dcl.eth/about").await })
    };
    tokio::time::timeout(WAIT, downloads.until_waited(1))
        .await
        .expect("hang guard: the world fill never waited for a download slot");
    assert_eq!(content_calls(&fake, &id), 0);
    drop(held);
    let (status, about) = read.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{about}");
    // Fetched once: the bytes checked are the bytes stored.
    assert_eq!(content_calls(&fake, &id), 1);
    assert!(node.storage.exist(&file_hash).await.unwrap());

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_local_or_blocked_world_with_no_scene_is_never_filled() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "kept", true).await;
    add_world(&fake, "local.dcl.eth").await;
    add_world(&fake, "blocked.dcl.eth").await;
    // A local world with settings and no scene yet, and a mirrored world an admin blocked.
    sqlx::query(
        "INSERT INTO worlds.worlds (name, owner, title) VALUES ('local.dcl.eth', $1, 'mine')",
    )
    .bind(address(OWNER_KEY))
    .execute(&scratch.pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO worlds.worlds (name, mirror_source, blocked_since) \
         VALUES ('blocked.dcl.eth', $1, timezone('UTC', now()))",
    )
    .bind(&base)
    .execute(&scratch.pool)
    .await
    .unwrap();
    let before: Vec<(String, Option<String>, Option<String>, bool)> = sqlx::query_as(
        "SELECT name, mirror_source, title, blocked_since IS NOT NULL FROM worlds.worlds ORDER BY name",
    )
    .fetch_all(&scratch.pool)
    .await
    .unwrap();

    for world in ["local.dcl.eth", "blocked.dcl.eth"] {
        let (status, _) = node.get(&format!("/world/{world}/scenes")).await;
        assert_eq!(status, StatusCode::OK);
        node.get(&format!("/world/{world}/about")).await;
        assert!(node.scene_rows(world).await.is_empty());
    }
    assert_eq!(fake.lock().requests, 0);
    let after: Vec<(String, Option<String>, Option<String>, bool)> = sqlx::query_as(
        "SELECT name, mirror_source, title, blocked_since IS NOT NULL FROM worlds.worlds ORDER BY name",
    )
    .fetch_all(&scratch.pool)
    .await
    .unwrap();
    assert_eq!(after, before);

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_scene_signed_through_a_contract_wallet_link_stores_nothing() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "eip1654", true).await;
    let (id, file_hash) = add_world(&fake, "wallet.dcl.eth").await;
    // The NAME holder as signer and an EIP-1654 link no contract was asked about.
    fake.lock().chains.insert(
        id.clone(),
        json!([
            {"type": "SIGNER", "payload": address(OWNER_KEY)},
            {"type": "ECDSA_EIP_1654_SIGNED_ENTITY", "payload": id, "signature": "0x00"}
        ]),
    );

    let (status, _) = node.get("/world/wallet.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(node.scene_rows("wallet.dcl.eth").await.is_empty());
    assert!(!node.storage.exist(&id).await.unwrap());
    assert!(!node.storage.exist(&file_hash).await.unwrap());
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_ens_world_is_never_asked_about() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "ens", true).await;
    add_world(&fake, "rtens.eth").await;

    for _ in 0..2 {
        let (status, _) = node.get("/world/rtens.eth/about").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, scenes) = node.get("/world/rtens.eth/scenes").await;
        assert_eq!(
            (status, scenes["total"].clone()),
            (StatusCode::OK, json!(0))
        );
    }
    assert_eq!(fake.lock().requests, 0);
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_oversized_scene_chain_is_refused_before_anything_of_the_scene_is_fetched() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "oversized", true).await;
    let (id, file_hash) = add_world(&fake, "heavy.dcl.eth").await;
    // The owner's valid chain, padded past any real one by a link the verifier never reaches.
    let mut padded = chain(OWNER_KEY, &id, &id).await;
    padded.as_array_mut().unwrap().push(json!({
        "type": "ECDSA_SIGNED_ENTITY", "payload": "x".repeat(64 * 1024), "signature": "0x00"
    }));
    fake.lock().chains.insert(id.clone(), padded);

    let (status, _) = node.get("/world/heavy.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // The chain is read from the world's listing, and the entity never fetched.
    assert_eq!(fake.lock().scenes_queries, vec!["limit=20&offset=0"]);
    assert_eq!(content_calls(&fake, &id), 0);
    assert_eq!(content_calls(&fake, &file_hash), 0);
    assert!(node.scene_rows("heavy.dcl.eth").await.is_empty());
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_of_many_scenes_is_filled_whole_on_a_miss_from_its_listing_chains() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "many", true).await;
    // Past one page of the listing.
    let ids = add_scenes(&fake, "many.dcl.eth", 23).await;
    // Settings are unavailable. The entrance from /about is on an older scene,
    // distinct from both ends of the listing and the centroid.
    fake.lock()
        .spawn_coordinates
        .insert("many.dcl.eth".into(), "5,0".into());

    let (status, about) = node.get("/world/many.dcl.eth/about").await;
    assert_eq!(status, StatusCode::OK, "{about}");
    assert_eq!(about["spawnCoordinates"], "5,0");
    // Every scene, not only the newest that `/about` lists, each with the chain it was published
    // with and its signer.
    let mut sorted = ids.clone();
    sorted.sort();
    let rows: Vec<String> = node
        .scene_rows("many.dcl.eth")
        .await
        .into_iter()
        .map(|(id, source)| {
            assert_eq!(source.as_deref(), Some(base.as_str()));
            id
        })
        .collect();
    assert_eq!(rows, sorted);
    let published: Vec<(Value, String)> = {
        let st = fake.lock();
        sorted
            .iter()
            .map(|id| (st.chains[id].clone(), address(OWNER_KEY)))
            .collect()
    };
    assert_eq!(node.signatures("many.dcl.eth").await, published);
    for id in &ids {
        assert!(node.storage.exist(id).await.unwrap(), "{id}");
    }
    // The chains come with the listing's two pages: no scene is asked for again by its id.
    assert_eq!(
        fake.lock().scenes_queries,
        vec!["limit=20&offset=0", "limit=20&offset=20"]
    );

    let (status, scenes) = node.get("/world/many.dcl.eth/scenes?limit=100").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(scenes["total"], 23);
    let (status, held) = node.get("/world/many.dcl.eth/about").await;
    assert_eq!(status, StatusCode::OK, "{held}");
    assert_eq!(held["spawnCoordinates"], "5,0");
    assert_eq!(about_calls(&fake, "many.dcl.eth"), 1);

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_older_scene_signed_by_one_who_may_not_publish_is_left_out_of_the_fill() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "older", true).await;
    let ids = add_scenes(&fake, "older.dcl.eth", 3).await;
    // The source pages oldest first, so `ids[0]` is the oldest scene. It carries a valid
    // signature by an address that holds no NAME, as a former owner's or a collaborator's would.
    let (newest, older) = (&ids[2], &ids[0]);
    let intruder = chain(INTRUDER_KEY, older, older).await;
    fake.lock().chains.insert(older.clone(), intruder);

    let (status, about) = node.get("/world/older.dcl.eth/about").await;
    assert_eq!(status, StatusCode::OK, "{about}");
    let mut kept = vec![ids[1].clone(), ids[2].clone()];
    kept.sort();
    let rows: Vec<String> = node
        .scene_rows("older.dcl.eth")
        .await
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(rows, kept);
    // Nothing of the scene left out is fetched or stored.
    assert_eq!(content_calls(&fake, older), 0);
    assert!(!node.storage.exist(older).await.unwrap());
    assert!(node.storage.exist(newest).await.unwrap());

    // The newest scene still decides: signed by the same address, the world is not filled.
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "newest", true).await;
    let ids = add_scenes(&fake, "newest.dcl.eth", 3).await;
    let intruder = chain(INTRUDER_KEY, &ids[2], &ids[2]).await;
    fake.lock().chains.insert(ids[2].clone(), intruder);
    let (status, _) = node.get("/world/newest.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(node.scene_rows("newest.dcl.eth").await.is_empty());

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn older_scenes_with_an_over_size_malformed_or_empty_chain_are_left_out_of_the_fill() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "badchains", true).await;
    // Oldest first: three older scenes with chains this node refuses, then the newest, signed.
    let ids = add_scenes(&fake, "badchains.dcl.eth", 4).await;
    let mut padded = chain(OWNER_KEY, &ids[0], &ids[0]).await;
    padded.as_array_mut().unwrap().push(json!({
        "type": "ECDSA_SIGNED_ENTITY", "payload": "x".repeat(64 * 1024), "signature": "0x00"
    }));
    {
        let mut st = fake.lock();
        st.chains.insert(ids[0].clone(), padded);
        st.chains.insert(
            ids[1].clone(),
            json!({"type": "SIGNER", "payload": "not a chain"}),
        );
        st.chains.insert(ids[2].clone(), json!([]));
    }

    let (status, about) = node.get("/world/badchains.dcl.eth/about").await;
    assert_eq!(status, StatusCode::OK, "{about}");
    let rows: Vec<String> = node
        .scene_rows("badchains.dcl.eth")
        .await
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(rows, vec![ids[3].clone()]);
    for left_out in &ids[..3] {
        assert_eq!(content_calls(&fake, left_out), 0, "{left_out}");
        assert!(!node.storage.exist(left_out).await.unwrap(), "{left_out}");
    }

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_older_scene_whose_grant_cannot_be_read_fails_the_whole_fill() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::trusting_grants(scratch.pool.clone(), &base, "grantfault").await;
    // The newest scene is the NAME holder's. The oldest is signed by an address that holds no
    // NAME, so only an upstream grant could take it, and the world's `/permissions` answers 500:
    // a fault, not a refusal, so no scene of the world is stored.
    let ids = add_scenes(&fake, "grantfault.dcl.eth", 3).await;
    let intruder = chain(INTRUDER_KEY, &ids[0], &ids[0]).await;
    {
        let mut st = fake.lock();
        st.chains.insert(ids[0].clone(), intruder);
        st.permissions
            .insert("grantfault.dcl.eth".to_string(), Value::Null);
    }

    let (status, _) = node.get("/world/grantfault.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // Only the grant was asked: the fill stops there, before the access setting it asks for once
    // its scenes check (a skipped older scene would reach that second `/permissions` call).
    assert_eq!(fake.lock().permissions_calls, 1);
    assert!(node.scene_rows("grantfault.dcl.eth").await.is_empty());
    for id in &ids {
        assert!(!node.storage.exist(id).await.unwrap(), "{id}");
    }
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_older_scene_whose_chain_does_not_sign_it_fails_the_whole_fill() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Node::new(scratch.pool.clone(), &base, "forgedolder", true).await;
    // The oldest scene's chain names the NAME holder as signer but signs another entity: the
    // signer may publish, the signature is wrong, and that fails the fill instead of a skip.
    let ids = add_scenes(&fake, "forgedolder.dcl.eth", 3).await;
    let forged = chain(OWNER_KEY, &ids[0], &ids[1]).await;
    fake.lock().chains.insert(ids[0].clone(), forged);

    let (status, _) = node.get("/world/forgedolder.dcl.eth/about").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(node.scene_rows("forgedolder.dcl.eth").await.is_empty());
    for id in &ids {
        assert!(!node.storage.exist(id).await.unwrap(), "{id}");
    }
    assert_eq!(world_rows(&scratch.pool).await, (0, 0));

    drop(node);
    scratch.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_world_that_becomes_local_or_blocked_mid_fill_is_left_alone() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let (fake, base) = start_fake().await;
    let node = Arc::new(Node::new(scratch.pool.clone(), &base, "race", true).await);
    let local = format!(
        "INSERT INTO worlds.worlds (name, owner, title) VALUES ($1, '{}', 'mine')",
        address(OWNER_KEY)
    );
    let blocked = "INSERT INTO worlds.worlds (name, mirror_source, blocked_since) \
                   VALUES ($1, 'elsewhere', timezone('UTC', now()))"
        .to_string();

    // Both upstream before the first fill: the names reader memoizes what the owner holds.
    add_world(&fake, "race.dcl.eth").await;
    add_world(&fake, "raced.dcl.eth").await;

    for (world, row) in [("race.dcl.eth", local), ("raced.dcl.eth", blocked)] {
        let gate = Arc::new(Gate::default());
        fake.lock().gate = Some(gate.clone());
        let read = {
            let node = node.clone();
            tokio::spawn(async move { node.get(&format!("/world/{world}/about")).await })
        };
        // The fill has passed its up-front check and waits on the scene listing: the row lands
        // now.
        tokio::time::timeout(WAIT, gate.entered.notified())
            .await
            .expect("hang guard: the fill never asked for its scene");
        sqlx::query(sqlx::AssertSqlSafe(row))
            .bind(world)
            .execute(&scratch.pool)
            .await
            .unwrap();
        let snapshot = || async {
            sqlx::query_as::<_, (Option<String>, Option<String>, bool, Option<String>)>(
                "SELECT mirror_source, title, blocked_since IS NOT NULL, owner \
                   FROM worlds.worlds WHERE name = $1",
            )
            .bind(world)
            .fetch_one(&scratch.pool)
            .await
            .unwrap()
        };
        let before = snapshot().await;
        gate.release.notify_one();
        read.await.unwrap();

        assert_eq!(snapshot().await, before, "{world}");
        assert!(node.scene_rows(world).await.is_empty(), "{world}");
        // The fill got as far as storing the files: only the row guard stopped it.
        let id = fake.lock().worlds[world][0].clone();
        assert!(node.storage.exist(&id).await.unwrap(), "{world}");
    }

    drop(node);
    scratch.teardown().await;
}
