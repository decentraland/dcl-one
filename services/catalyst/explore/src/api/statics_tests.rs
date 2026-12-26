//! Explorer statics against PostgreSQL, a local blob store and a stub HTTP server.
//! Each test gets its own scratch database via CATALYST_TEST_DATABASE_URL.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{Request, State as AxState};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use parking_lot::Mutex;
use serde_json::{Value, json};
use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions};
use tiny_skia::Pixmap;
use tower::ServiceExt;

use super::*;
use crate::content::ContentState;
use crate::jobs::Jobs;
use crate::storage::Storage;

#[derive(Default)]
struct Stub {
    hits: Mutex<HashMap<String, usize>>,
    /// "poster/<file>" -> (bytes, content-type)
    posters: Mutex<HashMap<String, (Vec<u8>, String)>>,
    /// tokenURI answer per token id hex (eth_call data suffix)
    token_uris: Mutex<HashMap<String, String>>,
    rpc_down: Mutex<bool>,
    /// The JSON-RPC error /rpc answers every call with.
    rpc_error: Mutex<Option<Value>>,
    /// Holds every /rpc answer until it is closed.
    rpc_gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    metadata: Mutex<HashMap<String, Value>>,
    /// fallback answer per token id
    fallback: Mutex<HashMap<String, (u16, Value)>>,
    /// Holds the gateways' answer for a document they lack until it is closed.
    ipfs_gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    /// Holds the fallback's answer for any other id until it is closed.
    fallback_gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
}

impl Stub {
    fn hit(&self, what: impl Into<String>) {
        *self.hits.lock().entry(what.into()).or_default() += 1;
    }

    fn hits(&self, what: &str) -> usize {
        self.hits.lock().get(what).copied().unwrap_or(0)
    }

    fn hits_prefixed(&self, prefix: &str) -> usize {
        self.hits
            .lock()
            .iter()
            .filter(|(k, _)| k.starts_with(prefix))
            .map(|(_, v)| *v)
            .sum()
    }
}

fn abi_string(s: &str) -> String {
    let data = hex::encode(s.as_bytes());
    let padded = format!(
        "{data:0<width$}",
        width = data.len().div_ceil(64).max(1) * 64
    );
    format!("0x{:064x}{:064x}{padded}", 32, s.len())
}

async fn stub_handler(AxState(stub): AxState<Arc<Stub>>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let body = axum::body::to_bytes(req.into_body(), 1 << 20)
        .await
        .unwrap_or_default();
    stub.hit(path.clone());
    if let Some(rel) = path.strip_prefix("/bucket/") {
        return match stub.posters.lock().get(rel).cloned() {
            Some((bytes, ct)) => ([(header::CONTENT_TYPE, ct)], bytes).into_response(),
            None => (
                StatusCode::NOT_FOUND,
                [(header::CONTENT_TYPE, "application/xml")],
                "<Error/>",
            )
                .into_response(),
        };
    }
    if path == "/rpc" && method == axum::http::Method::POST {
        let gate = stub.rpc_gate.lock().clone();
        if let Some(gate) = gate {
            let _ = gate.acquire().await;
        }
        if *stub.rpc_down.lock() {
            return StatusCode::BAD_GATEWAY.into_response();
        }
        if let Some(error) = stub.rpc_error.lock().clone() {
            return axum::Json(json!({"jsonrpc": "2.0", "id": 1, "error": error})).into_response();
        }
        let call: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let data = call["params"][0]["data"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let result = match data.get(..10) {
            Some("0xc87b56dd") => stub
                .token_uris
                .lock()
                .get(&data[10..])
                .map(|u| abi_string(u))
                .unwrap_or_else(|| "0x".into()),
            _ => "0x".into(),
        };
        return axum::Json(json!({"jsonrpc": "2.0", "id": 1, "result": result})).into_response();
    }
    if path.starts_with("/down/") {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    if let Some(name) = path.strip_prefix("/meta/") {
        return match stub.metadata.lock().get(name).cloned() {
            Some(v) => axum::Json(v).into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        };
    }
    if let Some(document) = path.strip_prefix("/ipfs-") {
        let known = stub.metadata.lock().get(document).cloned();
        let gate = stub.ipfs_gate.lock().clone();
        if let (None, Some(gate)) = (&known, gate) {
            let _ = gate.acquire().await;
        }
        return match known {
            Some(v) => axum::Json(v).into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        };
    }
    if let Some(rest) = path.strip_prefix("/fallback/api/v2/chain/") {
        let id = rest.rsplit('/').next().unwrap_or_default().to_string();
        let known = stub.fallback.lock().get(&id).cloned();
        let gate = stub.fallback_gate.lock().clone();
        if let (None, Some(gate)) = (&known, gate) {
            let _ = gate.acquire().await;
        }
        return match known {
            Some((status, v)) => {
                (StatusCode::from_u16(status).unwrap(), axum::Json(v)).into_response()
            }
            None => (
                StatusCode::NOT_FOUND,
                axum::Json(json!({"errors": ["not found upstream"]})),
            )
                .into_response(),
        };
    }
    StatusCode::NOT_FOUND.into_response()
}

async fn serve_stub(stub: Arc<Stub>) -> SocketAddr {
    let app = Router::new().fallback(stub_handler).with_state(stub);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

fn settings_at(addr: SocketAddr) -> Settings {
    let base = format!("http://{addr}");
    let mut s = Settings::for_tests(Sources::defaults());
    s.poster_upstream = Some(format!("{base}/bucket"));
    s.opensea.fallback = Some(format!("{base}/fallback"));
    s.opensea.rpc_ethereum = format!("{base}/rpc");
    s.opensea.rpc_polygon = format!("{base}/rpc");
    s.opensea.cryptokitties_api = format!("{base}/kitties");
    s.opensea.ipfs_gateways = vec![format!("{base}/ipfs-a/"), format!("{base}/ipfs-b/")];
    s
}

struct TempDir(std::path::PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct ScratchDb {
    pool: PgPool,
    admin: PgPool,
    name: String,
}

async fn scratch_database() -> Option<ScratchDb> {
    let Ok(url) = std::env::var("CATALYST_TEST_DATABASE_URL") else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return None;
    };
    let base: PgConnectOptions = url
        .parse()
        .expect("CATALYST_TEST_DATABASE_URL must be a postgres DSN");
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(base.clone().database("postgres"))
        .await
        .unwrap();
    let name = format!("catalyst_test_{}", uuid::Uuid::new_v4().simple());
    crate::db::scratch::create_database_with_schema(&admin, &name).await;
    let pool = PgPoolOptions::new()
        .max_connections(6)
        .connect_with(base.database(&name).options([("TimeZone", "UTC")]))
        .await
        .unwrap();
    Some(ScratchDb { pool, admin, name })
}

impl ScratchDb {
    async fn teardown(self) {
        self.pool.close().await;
        let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP DATABASE \"{}\" WITH (FORCE)",
            self.name
        )))
        .execute(&self.admin)
        .await;
    }
}

/// A node over `pool` and a store under `dir` (shared by a restarted node).
async fn node_at(settings: Settings, pool: PgPool, dir: &std::path::Path) -> Shared {
    let storage = Arc::new(Storage::from_config(dir).await.unwrap());
    let content = Arc::new(ContentState::new(
        pool.clone(),
        crate::content::Settings::for_tests(),
        storage,
    ));
    State::new(settings, pool, crate::http::Outbound::for_tests(), content)
        .await
        .unwrap()
}

fn tmp_dir() -> TempDir {
    TempDir(std::env::temp_dir().join(format!(
        "catalyst-statics-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    )))
}

async fn call(
    app: &Router,
    path: &str,
    headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Bytes) {
    let mut req = axum::http::Request::builder().uri(path);
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let resp = app
        .clone()
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    (
        status,
        headers,
        axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap(),
    )
}

async fn job_ctx() -> (Jobs, crate::jobs::JobContext) {
    let jobs = Jobs::new();
    let (tx, rx) = tokio::sync::oneshot::channel();
    jobs.spawn("probe", move |ctx| async move {
        let _ = tx.send(ctx.clone());
        ctx.cancel.cancelled().await;
        Ok(())
    });
    let ctx = rx.await.unwrap();
    (jobs, ctx)
}

async fn leased_context(pool: &PgPool, name: &'static str) -> (Jobs, crate::jobs::JobContext) {
    let jobs = Jobs::with_leases(pool.clone(), Default::default());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut tx = Some(tx);
    jobs.spawn_leased(name, move |ctx| {
        let tx = tx.take();
        async move {
            if let Some(tx) = tx {
                let _ = tx.send(ctx.clone());
            }
            ctx.cancel.cancelled().await;
            Ok(())
        }
    });
    let ctx = tokio::time::timeout(Duration::from_secs(30), rx)
        .await
        .expect("the lease is taken")
        .unwrap();
    assert!(ctx.fence().is_some());
    (jobs, ctx)
}

async fn supersede(pool: &PgPool, name: &str) {
    let claimed =
        sqlx::query("UPDATE ops.job_lease_fence SET generation = generation + 1 WHERE name = $1")
            .bind(name)
            .execute(pool)
            .await
            .unwrap();
    assert_eq!(claimed.rows_affected(), 1);
}

async fn pass_row(
    pool: &PgPool,
    mirror: &str,
) -> (
    i64,
    Option<chrono::NaiveDateTime>,
    Option<chrono::NaiveDateTime>,
    Option<String>,
) {
    sqlx::query_as("SELECT passes, started_at, completed_at, last_error FROM explore_api.mirror_passes WHERE mirror = $1")
        .bind(mirror)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// The pass clock at the database's precision (microseconds), so a stamp
/// read back compares equal to the one written.
fn now() -> chrono::NaiveDateTime {
    let t = chrono::Utc::now().naive_utc();
    t - chrono::Duration::nanoseconds(i64::from(t.and_utc().timestamp_subsec_nanos() % 1000))
}

fn pixel(png: &[u8], x: u32, y: u32) -> [u8; 4] {
    let pm = Pixmap::decode_png(png).unwrap();
    assert_eq!((pm.width(), pm.height()), (256, 256));
    let i = ((y * pm.width() + x) * 4) as usize;
    pm.data()[i..i + 4].try_into().unwrap()
}

/// A region render: 4 px per parcel, one flat colour.
fn region_png(rgba: [u8; 4]) -> Vec<u8> {
    let mut pm = Pixmap::new(68, 68).unwrap();
    for p in pm.data_mut().as_chunks_mut::<4>().0 {
        p.copy_from_slice(&rgba);
    }
    pm.encode_png().unwrap()
}

/// A stored region has both a content-addressed blob and a row in the index.
async fn store_region(node: &Shared, cx: i32, variant: &str, rgba: [u8; 4]) -> String {
    let bytes = Bytes::from(region_png(rgba));
    let cid = crate::auth::hash::hash_bytes_v1(&bytes);
    let len = i64::try_from(bytes.len()).unwrap();
    node.content.storage.store(&cid, bytes).await.unwrap();
    sqlx::query(
        "INSERT INTO explore.satellite_region
            (cx, cy, variant, blob_cid, byte_size, width, height, fetched_at, checked_at)
         VALUES ($1, 0, $2, $3, $4, 68, 68, now(), now())
         ON CONFLICT (cx, cy, variant) DO UPDATE
         SET blob_cid = EXCLUDED.blob_cid, byte_size = EXCLUDED.byte_size",
    )
    .bind(cx)
    .bind(variant)
    .bind(&cid)
    .bind(len)
    .execute(&node.pool)
    .await
    .unwrap();
    cid
}

#[tokio::test]
async fn satellite_tiles_follow_local_regions_across_cache_hits_and_restart() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    // Point all Explorer sources, including the JPEG source, at a counting stub.
    let settings = || Settings::for_tests(super::tests::sources_at(addr));
    let dir = tmp_dir();
    let node = node_at(settings(), db.pool.clone(), &dir.0).await;
    node.content
        .storage
        .denylist()
        .bind_authority(db.pool.clone());
    let app = router(node.clone());

    let control = node
        .http
        .get(format!("http://{addr}/manifest.json"))
        .send()
        .await
        .unwrap();
    assert_eq!(control.status(), StatusCode::NOT_FOUND);
    assert_eq!(stub.hits("/manifest.json"), 1);

    let (status, headers, empty) = call(&app, "/satellite/9/256/255.png", &[]).await;
    assert_eq!(
        (status, headers["content-type"].to_str().unwrap()),
        (StatusCode::OK, "image/png")
    );
    assert_eq!(
        pixel(&empty, 128, 128)[3],
        0,
        "no region and no grid: a transparent tile"
    );

    let before = node.satellite.generation();
    store_region(&node, 0, "full", [200, 10, 10, 255]).await;
    store_region(&node, 0, "thumb", [10, 200, 10, 255]).await;
    store_region(&node, 17, "full", [10, 10, 200, 255]).await;
    node.satellite.load(&db.pool).await.unwrap();
    assert!(node.satellite.generation() > before);

    for path in [
        "/satellite/9/256/255.png",
        "/satellite/9/256/255.jpg",
        "/api/satellite/9/256/255",
    ] {
        let (status, headers, png) = call(&app, path, &[]).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(headers["content-type"], "image/png");
        assert_eq!(
            headers["cache-control"],
            "public, max-age=3600, stale-while-revalidate=3600"
        );
        assert_eq!(
            pixel(&png, 128, 128),
            [200, 10, 10, 255],
            "{path}: zoom 9 samples the full render"
        );
    }
    let (_, _, low) = call(&app, "/satellite/4/8/7", &[]).await;
    assert_eq!(
        pixel(&low, 0, 255),
        [10, 200, 10, 255],
        "zoom 4 samples the thumbnail"
    );
    let (_, _, east) = call(&app, "/satellite/9/273/255", &[]).await;
    assert_eq!(
        pixel(&east, 128, 128),
        [10, 10, 200, 255],
        "region 17,0 covers parcel 17,0"
    );
    assert_eq!(
        call(&app, "/satellite/10/0/0", &[]).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, "/satellite/3/0/nope.png", &[]).await.0,
        StatusCode::BAD_REQUEST
    );

    store_region(&node, 0, "full", [250, 250, 0, 255]).await;
    sqlx::query("DELETE FROM explore.satellite_region WHERE variant = 'thumb'")
        .execute(&db.pool)
        .await
        .unwrap();
    node.satellite.load(&db.pool).await.unwrap();
    let (_, _, updated) = call(&app, "/satellite/9/256/255.png", &[]).await;
    assert_eq!(pixel(&updated, 128, 128), [250, 250, 0, 255]);
    let (_, _, low) = call(&app, "/satellite/4/8/7", &[]).await;
    assert_eq!(
        pixel(&low, 0, 255),
        [250, 250, 0, 255],
        "low zoom falls back to the full render"
    );

    // A historical pass marker survives startup and cannot trigger an import.
    sqlx::query(
        "INSERT INTO explore_api.mirror_passes (mirror, passes, last_error)
         VALUES ('satellite', 7, 'obsolete source'), ('lists', 2, 'current error')",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    drop(app);
    drop(node);
    let restarted = node_at(settings(), db.pool.clone(), &dir.0).await;
    assert_eq!(restarted.satellite.region_count(), 2);
    let app = router(restarted);
    assert_eq!(call(&app, "/satellite/9/256/255.png", &[]).await.2, updated);
    assert_eq!(call(&app, "/satellite/9/273/255", &[]).await.2, east);
    assert_eq!(pass_row(&db.pool, "satellite").await.0, 7);
    let (status, _, body) = call(&app, "/mirrors", &[]).await;
    assert_eq!(status, StatusCode::OK);
    let report: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(report["satelliteRegions"], 2);
    let passes = report["mirrors"].as_array().unwrap();
    assert_eq!(passes.len(), 1);
    assert_eq!(passes[0]["mirror"], "lists");
    assert_eq!(passes[0]["lastError"], "current error");
    let admin = mirror::admin_rows(&db.pool).await.unwrap();
    assert_eq!(admin.len(), 1);
    assert_eq!(admin[0]["mirror"], "lists");
    assert_eq!(admin[0]["last_error"], "current error");
    assert_eq!(stub.hits_prefixed("/"), 1, "only the control request");

    db.teardown().await;
}

#[tokio::test]
async fn satellite_revisions_replace_cached_tiles_on_both_replicas_without_mirrors() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let mut replicas = Vec::new();
    for _ in 0..2 {
        let pool = PgPoolOptions::new()
            .max_connections(3)
            .connect_with((*db.pool.connect_options()).clone())
            .await
            .unwrap();
        let mut settings = Settings::for_tests(Sources::defaults());
        settings.mirrors_enabled = false;
        let node = node_at(settings, pool, &dir.0).await;
        let jobs = Jobs::new().with_fleet_jobs(false);
        node.spawn_projection_reload(&jobs, Duration::from_millis(20));
        replicas.push((node.clone(), router(node), jobs));
    }

    // Warm the same tile on each reader, then change its bytes at the same
    // coordinates and finally remove it. Only the SQL revision wakes readers.
    let path = "/satellite/9/256/255.png";
    for (_, app, _) in &replicas {
        assert_eq!(pixel(&call(app, path, &[]).await.2, 128, 128)[3], 0);
    }
    for color in [Some([200, 10, 10, 255]), Some([10, 200, 10, 255]), None] {
        let before = replicas
            .iter()
            .map(|(node, _, _)| node.satellite.generation())
            .collect::<Vec<_>>();
        if let Some(rgba) = color {
            store_region(&replicas[0].0, 0, "full", rgba).await;
        } else {
            sqlx::query("DELETE FROM explore.satellite_region")
                .execute(&db.pool)
                .await
                .unwrap();
        }
        for ((node, app, _), generation) in replicas.iter().zip(before) {
            tokio::time::timeout(Duration::from_secs(5), async {
                while node.satellite.generation() == generation {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("each replica follows the committed satellite revision");
            let (status, _, png) = call(app, path, &[]).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(pixel(&png, 128, 128), color.unwrap_or([0; 4]));
        }
    }
    for (node, _, jobs) in replicas {
        jobs.shutdown(Duration::from_secs(2)).await;
        node.pool.close().await;
    }
    db.teardown().await;
}

#[tokio::test]
async fn cold_satellite_tiles_skip_denied_regions_and_failed_moderation_reads() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let settings = Settings::for_tests(super::tests::sources_at("127.0.0.1:1".parse().unwrap()));
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    node.content
        .storage
        .denylist()
        .bind_authority(db.pool.clone());
    let denied = store_region(&node, 0, "full", [200, 10, 10, 255]).await;
    let other = store_region(&node, 17, "full", [10, 10, 200, 255]).await;
    node.satellite.load(&db.pool).await.unwrap();
    assert!(
        node.content
            .storage
            .retrieve(&other)
            .await
            .unwrap()
            .is_some()
    );
    crate::content::denylist::add(&db.pool, &denied, "0xoperator")
        .await
        .unwrap();
    let app = router(node);
    let (status, _, png) = call(&app, "/satellite/9/256/255", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pixel(&png, 128, 128)[3], 0);

    db.pool.close().await;
    let (status, _, png) = call(&app, "/satellite/9/273/255", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pixel(&png, 128, 128)[3], 0);
    db.teardown().await;
}

#[tokio::test]
async fn posters_read_through_once_detect_the_type_and_remember_misses() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let jpeg = [&[0xff, 0xd8, 0xff, 0xe0][..], b"....JFIF-body"].concat();
    let webp = b"RIFF\x10\x00\x00\x00WEBPVP8 body".to_vec();
    stub.posters.lock().insert(
        "poster/d2dfb36b6a012314.jpg".into(),
        (jpeg.clone(), "application/octet-stream".into()),
    );
    stub.posters.lock().insert(
        "poster-vertical/85c9f954-9529-453a-9777-90778bf46f94.webp".into(),
        (webp.clone(), "image/webp".into()),
    );
    stub.posters.lock().insert(
        "poster/evil.png".into(),
        (b"<html><script>".to_vec(), "text/html".into()),
    );
    let addr = serve_stub(stub.clone()).await;
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node.clone());

    for path in [
        "/events-assets-099ac00/poster/d2dfb36b6a012314.jpg",
        "/poster/d2dfb36b6a012314.jpg",
    ] {
        let (status, headers, body) = call(&app, path, &[]).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(body.as_ref(), jpeg.as_slice());
        assert_eq!(
            headers["content-type"], "image/jpeg",
            "the bytes determine the type when the bucket declares a generic one"
        );
        assert_eq!(
            headers["cache-control"],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(headers["x-content-type-options"], "nosniff");
    }
    assert_eq!(
        stub.hits("/bucket/poster/d2dfb36b6a012314.jpg"),
        1,
        "read through once, then the index answers"
    );
    let (status, headers, body) = call(
        &app,
        "/events-assets-099ac00/poster-vertical/85c9f954-9529-453a-9777-90778bf46f94.webp",
        &[],
    )
    .await;
    assert_eq!(
        (
            status,
            headers["content-type"].to_str().unwrap(),
            body.as_ref()
        ),
        (StatusCode::OK, "image/webp", webp.as_slice())
    );
    let rows: Vec<(String, String, String)> =
        sqlx::query_as("SELECT kind, content_type, origin FROM explore.poster ORDER BY kind")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(
        rows,
        vec![
            ("poster".into(), "image/jpeg".into(), "upstream".into()),
            (
                "poster-vertical".into(),
                "image/webp".into(),
                "upstream".into()
            )
        ]
    );

    // Not an image: refused, nothing indexed.
    assert_eq!(
        call(&app, "/poster/evil.png", &[]).await.0,
        StatusCode::BAD_GATEWAY
    );
    let evil: i64 =
        sqlx::query_scalar("SELECT count(*) FROM explore.poster WHERE file = 'evil.png'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(evil, 0);

    // An upstream miss is a 404, remembered: the second ask stays local.
    for _ in 0..2 {
        let (status, _, body) = call(&app, "/poster/absent.jpg", &[]).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({"ok": false, "error": "Not found"})
        );
    }
    assert_eq!(stub.hits("/bucket/poster/absent.jpg"), 1);
    for bad in [
        "/poster/..%2Fetc",
        "/poster/.hidden",
        "/events-assets-099ac00/poster/a%20b.jpg",
    ] {
        assert_eq!(call(&app, bad, &[]).await.0, StatusCode::NOT_FOUND, "{bad}");
    }
    assert_eq!(stub.hits_prefixed("/bucket/poster/."), 0);

    // Without an upstream (the events catalogue not mirrored) the index alone answers.
    let mut local_only = settings_at(addr);
    local_only.poster_upstream = None;
    let quiet = node_at(local_only, db.pool.clone(), &dir.0).await;
    let app2 = router(quiet);
    assert_eq!(
        call(&app2, "/poster/d2dfb36b6a012314.jpg", &[]).await.0,
        StatusCode::OK
    );
    assert_eq!(
        call(&app2, "/poster/other.jpg", &[]).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(stub.hits("/bucket/poster/other.jpg"), 0);

    db.teardown().await;
}

#[tokio::test]
async fn poster_read_through_validates_avif_brands_and_persists_detected_headers() {
    use base64::Engine as _;

    let Some(db) = scratch_database().await else {
        return;
    };
    // A generated 16 by 16 JPEG.
    let jpeg = base64::engine::general_purpose::STANDARD
        .decode(concat!(
            "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMAD/2wBDAAgEBAQEBAUFBQUF",
            "BQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/",
            "xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAA",
            "AAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEA",
            "PwCOAL+Kf//Z",
        ))
        .unwrap();
    let good: &[(&str, &[u8], &str, &str)] = &[
        ("original.jpg", &jpeg, "image/jpeg", "image/jpeg"),
        ("jpeg-as-png.png", &jpeg, "image/png", "image/jpeg"),
        (
            "png-as-jpeg.jpg",
            b"\x89PNG\r\n\x1a\n....",
            "image/jpeg",
            "image/png",
        ),
        (
            "webp-as-png.png",
            b"RIFF\0\0\0\0WEBPVP8 ",
            "image/png",
            "image/webp",
        ),
        (
            "wrong.jpg",
            b"\0\0\0\x10ftypavif\0\0\0\0",
            "image/jpeg",
            "image/avif",
        ),
        (
            "compatible.bin",
            b"\0\0\0\x14ftypmif1\0\0\0\0avis",
            "text/plain",
            "image/avif",
        ),
        (
            "extended.bin",
            b"\0\0\0\x01ftyp\0\0\0\0\0\0\0\x18avif\0\0\0\0",
            "application/octet-stream",
            "image/avif",
        ),
    ];
    let bad: &[(&str, &[u8])] = &[
        ("heic", b"\0\0\0\x10ftypheic\0\0\0\0"),
        ("mp4", b"\0\0\0\x10ftypmp42\0\0\0\0"),
        ("isom", b"\0\0\0\x10ftypisom\0\0\0\0"),
        ("short", b"\0\0\0\x0cftypavif"),
        ("truncated", b"\0\0\0\x10ftypavif\0\0"),
        ("overstated", b"\0\0\0\x20ftypavif\0\0\0\0"),
        ("unaligned", b"\0\0\0\x11ftypavif\0\0\0\0x"),
        ("misplaced", b"xxxx\0\0\0\x10ftypavif\0\0\0\0"),
        ("minor-version", b"\0\0\0\x10ftypisomavif"),
    ];
    let stub = Arc::new(Stub::default());
    for (name, bytes, declared, _) in good {
        stub.posters.lock().insert(
            format!("poster/{name}"),
            (bytes.to_vec(), (*declared).into()),
        );
    }
    for (name, bytes) in bad {
        stub.posters.lock().insert(
            format!("poster/{name}"),
            (bytes.to_vec(), "image/avif".into()),
        );
    }
    let addr = serve_stub(stub.clone()).await;
    let dir = tmp_dir();
    let app = router(node_at(settings_at(addr), db.pool.clone(), &dir.0).await);
    let mut local_only = settings_at(addr);
    local_only.poster_upstream = None;
    let cached = router(node_at(local_only, db.pool.clone(), &dir.0).await);
    for (name, bytes, _, expected_type) in good {
        let path = format!("/events-assets-099ac00/poster/{name}");
        let (first_status, first_headers, first_bytes) = call(&app, &path, &[]).await;
        let (cached_status, cached_headers, cached_bytes) = call(&cached, &path, &[]).await;
        assert_eq!(first_status, StatusCode::OK, "{name}");
        assert_eq!(cached_status, StatusCode::OK, "{name}");
        assert_eq!(first_bytes.as_ref(), *bytes);
        assert_eq!(first_bytes, cached_bytes);
        assert_eq!(
            first_headers[header::CONTENT_TYPE],
            *expected_type,
            "{name}"
        );
        assert_eq!(
            first_headers[header::CONTENT_LENGTH],
            bytes.len().to_string()
        );
        assert_eq!(first_headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        for header in [
            header::CONTENT_TYPE,
            header::CONTENT_LENGTH,
            header::ETAG,
            header::X_CONTENT_TYPE_OPTIONS,
        ] {
            assert_eq!(first_headers[&header], cached_headers[&header], "{name}");
        }
        let stored: (String, i64, String) = sqlx::query_as(
            "SELECT content_type, byte_size, origin FROM explore.poster WHERE kind='poster' AND file=$1",
        )
        .bind(name)
        .fetch_one(&db.pool)
        .await
        .unwrap();
        assert_eq!(
            stored,
            (
                (*expected_type).into(),
                i64::try_from(bytes.len()).unwrap(),
                "upstream".into()
            )
        );
        assert_eq!(stub.hits(&format!("/bucket/poster/{name}")), 1);
    }
    for (name, _) in bad {
        let path = format!("/poster/{name}");
        assert_eq!(
            call(&app, &path, &[]).await.0,
            StatusCode::BAD_GATEWAY,
            "{name}"
        );
        assert_eq!(
            call(&cached, &path, &[]).await.0,
            StatusCode::NOT_FOUND,
            "{name}"
        );
    }
    db.teardown().await;
}

const CONTRACT: &str = "0x1111111111111111111111111111111111111111";

#[tokio::test]
async fn opensea_resolves_on_chain_caches_falls_back_and_serves_stale() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    stub.token_uris.lock().insert(
        opensea::id_hex("7").unwrap(),
        format!("http://{addr}/meta/7.json"),
    );
    stub.token_uris
        .lock()
        .insert(opensea::id_hex("8").unwrap(), "ipfs://QmMeta8".into());
    stub.metadata.lock().insert("7.json".into(), json!({"name": "Seven", "description": "d", "image": "ipfs://QmImg7", "animation_url": "ar://anim"}));
    stub.fallback.lock().insert(
        "9".into(),
        (
            200,
            json!({"nft": {"identifier": "9", "name": "From OpenSea"}}),
        ),
    );
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node.clone());

    let (status, headers, body) = call(
        &app,
        &format!(
            "/opensea/api/v2/chain/ethereum/contract/{}/nfts/7",
            CONTRACT.to_uppercase().replace("0X", "0x")
        ),
        &[],
    )
    .await;
    assert_eq!(
        (status, headers["content-type"].to_str().unwrap()),
        (StatusCode::OK, "application/json")
    );
    let v: Value = serde_json::from_slice(&body).unwrap();
    let base = format!("http://{addr}");
    assert_eq!(v["nft"]["name"], "Seven");
    assert_eq!(v["nft"]["description"], "d");
    assert_eq!(v["nft"]["contract"], CONTRACT);
    assert_eq!(v["nft"]["token_standard"], "erc721");
    assert_eq!(
        v["nft"]["image_url"],
        format!("{base}/ipfs-a/QmImg7"),
        "an http metadata URL renders ipfs images through the first gateway"
    );
    assert_eq!(v["nft"]["animation_url"], "https://arweave.net/anim");
    assert_eq!(v["nft"]["metadata_url"], format!("{base}/meta/7.json"));
    let source: String =
        sqlx::query_scalar("SELECT source FROM explore.opensea_nft WHERE token_id = '7'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(source, "chain");
    let rpc_hits = stub.hits("/rpc");
    let (status, _, again) = call(
        &app,
        &format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/7"),
        &[],
    )
    .await;
    assert_eq!(
        (status, again),
        (StatusCode::OK, body.clone()),
        "the cached text, byte for byte"
    );
    assert_eq!(
        stub.hits("/rpc"),
        rpc_hits,
        "a fresh row asks nothing upstream"
    );

    // ipfs:// metadata walks the gateways in order; the one that answered
    // renders the images.
    let (status, _, body) = call(
        &app,
        &format!("/opensea/api/v2/chain/polygon/contract/{CONTRACT}/nfts/8"),
        &[],
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "neither stub gateway serves /ipfs-*/QmMeta8, and the fallback has no 8"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"errors": ["not found upstream"]}),
        "the fallback's 404 body"
    );
    assert_eq!(
        (stub.hits("/ipfs-a/QmMeta8"), stub.hits("/ipfs-b/QmMeta8")),
        (1, 1)
    );
    let fb = stub.hits_prefixed("/fallback/");
    assert_eq!(
        call(
            &app,
            &format!("/opensea/api/v2/chain/polygon/contract/{CONTRACT}/nfts/8"),
            &[]
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        stub.hits_prefixed("/fallback/"),
        fb,
        "the fallback's 404 is remembered"
    );

    // Not resolvable here: the fallback's 200 is served and cached as such.
    let (status, _, body) = call(
        &app,
        &format!("/opensea/api/v2/chain/matic/contract/{CONTRACT}/nfts/9"),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["nft"]["name"],
        "From OpenSea"
    );
    let source: String =
        sqlx::query_scalar("SELECT source FROM explore.opensea_nft WHERE token_id = '9'")
            .fetch_one(&db.pool)
            .await
            .unwrap();
    assert_eq!(source, "fallback");

    // A stale row whose refresh fails is served as it was.
    sqlx::query("UPDATE explore.opensea_nft SET resolved_at = resolved_at - interval '31 days' WHERE token_id = '7'").execute(&db.pool).await.unwrap();
    *stub.rpc_down.lock() = true;
    stub.fallback
        .lock()
        .insert("7".into(), (503, json!({"errors": ["busy"]})));
    let (status, _, stale) = call(
        &app,
        &format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/7"),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&stale).unwrap()["nft"]["name"],
        "Seven"
    );
    // ... and a stale row whose refresh succeeds is replaced.
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    *stub.rpc_down.lock() = false;
    stub.metadata
        .lock()
        .insert("7.json".into(), json!({"name": "Seven v2"}));
    let (_, _, fresh) = call(
        &app,
        &format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/7"),
        &[],
    )
    .await;
    assert_eq!(
        serde_json::from_slice::<Value>(&fresh).unwrap()["nft"]["name"],
        "Seven v2"
    );

    // The expiry job drops rows past twice the freshness window.
    sqlx::query("UPDATE explore.opensea_nft SET resolved_at = resolved_at - interval '61 days' WHERE token_id = '9'").execute(&db.pool).await.unwrap();
    let mut refresh = db.pool.begin().await.unwrap();
    sqlx::query("UPDATE explore.opensea_nft SET resolved_at = $1 WHERE token_id = '9'")
        .bind(now())
        .execute(&mut *refresh)
        .await
        .unwrap();
    assert_eq!(opensea::expire(&db.pool, now()).await.unwrap(), 0);
    refresh.commit().await.unwrap();
    assert_eq!(opensea::expire(&db.pool, now()).await.unwrap(), 0);
    sqlx::query("UPDATE explore.opensea_nft SET resolved_at = resolved_at - interval '61 days' WHERE token_id = '9'").execute(&db.pool).await.unwrap();
    assert_eq!(opensea::expire(&db.pool, now()).await.unwrap(), 1);
    let left: Vec<String> =
        sqlx::query_scalar("SELECT token_id FROM explore.opensea_nft ORDER BY token_id")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(left, vec!["7".to_string()]);

    // The probes and the old unknown-route answer.
    let (status, _, body) = call(&app, "/opensea/health", &[]).await;
    assert_eq!(
        (status, serde_json::from_slice::<Value>(&body).unwrap()),
        (StatusCode::OK, json!({"ok": true}))
    );
    for bad in [
        format!("/opensea/api/v2/chain/bsc/contract/{CONTRACT}/nfts/1"),
        format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/x1"),
        "/opensea/nope".to_string(),
    ] {
        let (status, _, body) = call(&app, &bad, &[]).await;
        assert_eq!(
            (status, serde_json::from_slice::<Value>(&body).unwrap()),
            (StatusCode::NOT_FOUND, json!({"errors": ["unknown route"]})),
            "{bad}"
        );
    }

    db.teardown().await;
}

#[tokio::test]
async fn opensea_answers_land_estates_and_items_from_this_node_first() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let tile = |x: i32, y: i32, estate: Option<&str>, name: Option<&str>| {
        let mut t = json!({"id": format!("{x},{y}"), "x": x, "y": y, "type": "owned", "top": false, "left": false, "topLeft": false, "updatedAt": 1});
        if let Some(e) = estate {
            t["estateId"] = json!(e);
        }
        if let Some(n) = name {
            t["name"] = json!(n);
        }
        (
            format!("{x},{y}"),
            serde_json::from_value::<map::tiles::Tile>(t).unwrap(),
        )
    };
    node.map.set(map::Grid::from_tiles_with_estates(
        [
            tile(-3, 7, None, Some("Corner")),
            tile(5, 5, Some("42"), Some("Parcel label")),
            tile(5, 6, Some("42"), None),
        ]
        .into_iter()
        .collect(),
        map::build::EstateDocuments {
            names: [("42".into(), "Estate Town".into())].into(),
            descriptions: [("42".into(), "Town square".into())].into(),
        },
        1,
        now(),
    ));
    let land_id = map::meta::encode_land_token_id(-3, 7);
    // A LAND is named by its own data document, read through Shop's reader.
    assert!(
        node.attach_land_authz(Arc::new(crate::land_authz::LandAuthzState::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::land_authz::Settings::for_tests(),
        )))
    );
    assert!(
        node.attach_land_market(crate::api::tests::ParcelDataStub::new(
            crate::api::tests::ParcelAnswers::Docs(
                [(
                    land_id.clone(),
                    map::ParcelData {
                        name: Some("Own corner".into()),
                        description: Some("By the plaza".into()),
                    },
                )]
                .into(),
            )
        ))
    );
    let app = router(node.clone());
    let land = node.settings.land_contract_address.clone();
    let estate = node.settings.estate_contract_address.clone();

    let (status, _, body) = call(
        &app,
        &format!("/opensea/api/v2/chain/ethereum/contract/{land}/nfts/{land_id}"),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        v["nft"]["name"], "Own corner",
        "the LAND's own data document"
    );
    assert_eq!(v["nft"]["description"], "By the plaza");
    assert!(
        v["nft"]["image_url"]
            .as_str()
            .unwrap()
            .ends_with("/parcels/-3/7/map.png?size=24&width=1024&height=1024")
    );
    assert_eq!(
        v["nft"]["metadata_url"],
        format!("http://localhost/api/v2/contracts/{land}/tokens/{land_id}")
    );
    let (_, _, body) = call(
        &app,
        &format!("/opensea/api/v2/chain/ethereum/contract/{estate}/nfts/42"),
        &[],
    )
    .await;
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["nft"]["name"], "Estate Town");
    assert_eq!(v["nft"]["description"], "Town square");

    sqlx::query(
        "INSERT INTO shop.items (network, contract_address, item_id, chain_id, item_type, urn, creator, rarity,
             total_supply, max_supply, available, price, image, name, category, created_at, updated_at, reviewed_at, mirrored_at)
         VALUES ('matic', $1, 3, 137, 'wearable_v2', 'urn:decentraland:matic:collections-v2:0x11:3', '0x00', 'rare',
             1, 10, 9, 0, 'https://peer.decentraland.org/lambdas/collections/contents/urn/thumbnail', 'Hat', 'hat', 0, 0, 0, timezone('UTC', now()))",
    )
    .bind(CONTRACT)
    .execute(&db.pool)
    .await
    .unwrap();
    let token = (alloy_primitives::U256::from(3u8) << 216) | alloy_primitives::U256::from(1u8);
    let (status, _, body) = call(
        &app,
        &format!("/opensea/api/v2/chain/matic/contract/{CONTRACT}/nfts/{token}"),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["nft"]["name"], "Hat");
    assert_eq!(
        v["nft"]["image_url"],
        "https://peer.decentraland.org/lambdas/collections/contents/urn/thumbnail"
    );
    assert_eq!(
        v["nft"]["metadata_url"],
        format!(
            "https://peer.decentraland.org/lambdas/collections/standard/erc721/137/{CONTRACT}/3/1"
        )
    );
    assert_eq!(
        v["nft"]["opensea_url"],
        format!("https://opensea.io/assets/matic/{CONTRACT}/{token}")
    );
    assert_eq!(stub.hits("/rpc"), 0, "the local legs ask no chain");
    let sources: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT source FROM explore.opensea_nft")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    assert_eq!(sources, vec!["local".to_string()]);

    db.teardown().await;
}

async fn stored_opensea_ids(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT token_id FROM explore.opensea_nft ORDER BY token_id")
        .fetch_all(pool)
        .await
        .unwrap()
}

/// Only a token this node's own data holds is stored: another spelling of a
/// LAND id or an item past its supply reaches neither the table nor an
/// upstream, and one the mirror has not counted yet is served alone.
#[tokio::test]
async fn opensea_stores_only_the_tokens_its_own_data_holds() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let tile: map::tiles::Tile = serde_json::from_value(json!({
        "id": "42,7", "x": 42, "y": 7, "type": "owned", "top": false, "left": false,
        "topLeft": false, "updatedAt": 1, "estateId": "42", "name": "Label"
    }))
    .unwrap();
    node.map.set(map::Grid::from_tiles_with_estates(
        [("42,7".to_string(), tile)].into(),
        map::build::EstateDocuments {
            names: [("42".into(), "Estate Town".into())].into(),
            descriptions: [("42".into(), "Town square".into())].into(),
        },
        1,
        now(),
    ));
    sqlx::query(
        "INSERT INTO shop.items (network, contract_address, item_id, chain_id, item_type, urn, creator, rarity,
             total_supply, max_supply, available, price, image, name, category, created_at, updated_at, reviewed_at, mirrored_at)
         VALUES ('matic', $1, 3, 137, 'wearable_v2', 'urn:decentraland:matic:collections-v2:0x11:3', '0x00', 'rare',
             2, 10, 8, 0, 'https://peer.example/thumbnail', 'Hat', 'hat', 0, 0, 0, timezone('UTC', now()))",
    )
    .bind(CONTRACT)
    .execute(&db.pool)
    .await
    .unwrap();
    let app = router(node.clone());
    let land = node.settings.land_contract_address.clone();
    let estate = node.settings.estate_contract_address.clone();
    let get = async |chain: &str, contract: &str, id: &str| {
        let path = format!("/opensea/api/v2/chain/{chain}/contract/{contract}/nfts/{id}");
        let (status, headers, body) = call(&app, &path, &[]).await;
        (
            status,
            headers.contains_key("cache-control"),
            serde_json::from_slice::<Value>(&body).unwrap(),
        )
    };
    let item = |issued: u64| {
        let item_id: alloy_primitives::U256 = alloy_primitives::U256::from(3u8) << 216;
        (item_id | alloy_primitives::U256::from(issued)).to_string()
    };

    // Ids that are no parcel's.
    let parcel: alloy_primitives::U256 = map::meta::encode_land_token_id(42, 7).parse().unwrap();
    let unused_bit: alloy_primitives::U256 = alloy_primitives::U256::from(1u8) << 40;
    for id in [
        (parcel | unused_bit).to_string(),
        map::meta::encode_land_token_id(43, 7),
    ] {
        assert_eq!(
            get("ethereum", &land, &id).await.0,
            StatusCode::NOT_FOUND,
            "{id}"
        );
    }
    for issued in [0, 11] {
        assert_eq!(
            get("matic", CONTRACT, &item(issued)).await.0,
            StatusCode::NOT_FOUND,
            "issued id {issued} of a supply of 10"
        );
    }
    assert_eq!(
        (stub.hits("/rpc"), stub.hits_prefixed("/fallback/")),
        (0, 0),
        "this node's data settles them"
    );
    let (status, uncached, body) = get("matic", CONTRACT, &item(3)).await;
    assert_eq!(
        (status, uncached, body["nft"]["name"].clone()),
        (StatusCode::OK, true, json!("Hat")),
        "a mint the mirror has not counted"
    );
    assert_eq!(stored_opensea_ids(&db.pool).await, Vec::<String>::new());

    let (status, uncached, _) = get("matic", CONTRACT, &item(2)).await;
    assert_eq!((status, uncached), (StatusCode::OK, false));
    for id in ["42", "042"] {
        let (status, _, body) = get("ethereum", &estate, id).await;
        assert_eq!(
            (status, body["nft"]["identifier"].clone()),
            (StatusCode::OK, json!("42"))
        );
    }
    assert_eq!(
        stored_opensea_ids(&db.pool).await,
        vec![item(2), "42".to_string()]
    );

    db.teardown().await;
}

/// A remote document is always served; it is stored while it is small and
/// the day's share of the table lasts.
#[tokio::test]
async fn opensea_serves_the_remote_documents_it_does_not_store() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let art = format!("data:image/svg+xml;base64,{}", "A".repeat(300_000));
    for (id, image) in [
        ("1", art.as_str()),
        ("2", "https://x.example/2.png"),
        ("3", "https://x.example/3.png"),
    ] {
        stub.token_uris.lock().insert(
            opensea::id_hex(id).unwrap(),
            format!("http://{addr}/meta/{id}.json"),
        );
        stub.metadata
            .lock()
            .insert(format!("{id}.json"), json!({"name": id, "image": image}));
    }
    stub.fallback.lock().insert(
        "4".into(),
        (200, json!({"nft": {"name": "4", "image_url": art}})),
    );
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    let name = async |id: &str| {
        let path = format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/{id}");
        let (status, _, body) = call(&app, &path, &[]).await;
        assert_eq!(status, StatusCode::OK, "{id}");
        serde_json::from_slice::<Value>(&body).unwrap()["nft"]["name"].clone()
    };
    for id in ["1", "2", "4"] {
        assert_eq!(name(id).await, json!(id));
    }
    assert_eq!(stored_opensea_ids(&db.pool).await, vec!["2"]);

    sqlx::query(
        "INSERT INTO ops.rate_limit_buckets (scope, key, full_at)
         VALUES ('explore.opensea_kib', 'node', timezone('UTC', now()) + interval '1 day')
         ON CONFLICT (scope, key) DO UPDATE SET full_at = EXCLUDED.full_at",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    assert_eq!(name("3").await, json!("3"));
    assert_eq!(stored_opensea_ids(&db.pool).await, vec!["2"]);

    db.teardown().await;
}

/// A client network past its share of what the node stores in a day gets its
/// documents all the same. The share is that of an IPv4 address or an IPv6
/// /48, and a client whose address is not known has none.
#[tokio::test]
async fn opensea_stores_within_the_share_of_a_network() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    for id in 1..=6 {
        let document = (200, json!({"nft": {"name": id}}));
        stub.fallback.lock().insert(id.to_string(), document);
    }
    let mut settings = settings_at(addr);
    settings.trusted_proxy_cidrs = vec!["10.0.0.0/8".parse().unwrap()];
    let dir = tmp_dir();
    let app = router(node_at(settings, db.pool.clone(), &dir.0).await);
    let spend = async |scope: &str, key: &str| {
        sqlx::query(
            "INSERT INTO ops.rate_limit_buckets (scope, key, full_at)
             VALUES ($1, $2, timezone('UTC', now()) + interval '1 day')
             ON CONFLICT (scope, key) DO UPDATE SET full_at = EXCLUDED.full_at",
        )
        .bind(scope)
        .bind(key)
        .execute(&db.pool)
        .await
        .unwrap();
    };
    for spent in ["2001:db8:7::/48", "203.0.113.77", "10.9.9.9"] {
        spend("explore.opensea_network_kib", spent).await;
    }
    let ask = async |id: u32, peer: Option<&str>, real_ip: Option<&str>| {
        let mut request = axum::http::Request::builder().uri(format!(
            "/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/{id}"
        ));
        if let Some(real_ip) = real_ip {
            request = request.header("x-real-ip", real_ip);
        }
        let mut request = request.body(Body::empty()).unwrap();
        if let Some(peer) = peer {
            let peer = SocketAddr::new(peer.parse().unwrap(), 1);
            request
                .extensions_mut()
                .insert(axum::extract::ConnectInfo(peer));
        }
        app.clone().oneshot(request).await.unwrap().status()
    };
    let mut statuses = vec![
        ask(1, Some("2001:db8:7:1::1"), None).await,
        ask(2, Some("203.0.113.77"), None).await,
        ask(3, Some("2001:db8:8:1::1"), None).await,
        ask(4, None, None).await,
        ask(5, Some("10.0.0.2"), Some("10.9.9.9")).await,
    ];
    let stored = stored_opensea_ids(&db.pool).await;

    // What the node's own budget refuses costs the network nothing.
    spend("explore.opensea_kib", "node").await;
    statuses.push(ask(6, Some("2001:db8:9:1::1"), None).await);
    let stored_past_it = stored_opensea_ids(&db.pool).await;
    let owed: Option<bool> = sqlx::query_scalar(
        "SELECT full_at > timezone('UTC', clock_timestamp()) FROM ops.rate_limit_buckets
         WHERE scope = 'explore.opensea_network_kib' AND key = '2001:db8:9::/48'",
    )
    .fetch_optional(&db.pool)
    .await
    .unwrap();
    db.teardown().await;
    assert_eq!(statuses, [StatusCode::OK; 6]);
    assert_eq!(stored, ["3", "4", "5"]);
    assert_eq!((stored_past_it, owed), (stored, Some(false)));
}

/// At most 64 remote resolutions run at once; the next request answers 503
/// after its wait, and the stored and local answers wait for none.
#[tokio::test]
async fn opensea_bounds_the_remote_resolutions_in_flight() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.rpc_gate.lock() = Some(gate.clone());
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    let path = |id: u32| {
        let contract = format!("0x{:040x}", id % 3 + 1);
        format!("/opensea/api/v2/chain/ethereum/contract/{contract}/nfts/{id}")
    };
    for id in 0..65 {
        let document = (200, json!({"nft": {"name": id}}));
        stub.fallback.lock().insert(id.to_string(), document);
    }
    let started: Vec<_> = (0..65)
        .map(|id| {
            let (app, path) = (app.clone(), path(id));
            tokio::spawn(async move { call(&app, &path, &[]).await.0 })
        })
        .collect();
    let first = async {
        while !started.iter().any(|t| t.is_finished()) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    // Under the 6 s RPC timeout, so only a refused request ends here.
    let _ = tokio::time::timeout(Duration::from_millis(4_500), first).await;
    let refused = started.iter().filter(|t| t.is_finished()).count();
    assert_eq!((stub.hits("/rpc"), refused), (64, 1));
    gate.close();
    let mut statuses = Vec::new();
    for t in started {
        statuses.push(t.await.unwrap());
    }
    statuses.sort();
    assert_eq!(statuses[..64], [StatusCode::OK; 64]);
    assert_eq!(statuses[64], StatusCode::SERVICE_UNAVAILABLE);

    db.teardown().await;
}

/// Of the 64 slots a client network takes at most 21, the networks of an IPv6
/// /48 at most 32 together, and a contract at most 32.
/// A client that leaves gives its slot back, and a request that waits for its
/// network's share holds up no other network's request of the same token.
#[tokio::test]
async fn opensea_shares_its_slots_between_networks_and_contracts() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.rpc_gate.lock() = Some(gate.clone());
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    let ask_from = |peer: std::net::IpAddr, contract: u32, id: u32| {
        let mut request = axum::http::Request::builder()
            .uri(format!(
                "/opensea/api/v2/chain/ethereum/contract/0x{contract:040x}/nfts/{id}"
            ))
            .body(Body::empty())
            .unwrap();
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo(SocketAddr::new(peer, 1)));
        tokio::spawn(app.clone().oneshot(request))
    };
    let ask = |network: u8, contract, id| ask_from([203, 0, 113, network].into(), contract, id);
    // The requests outside once `expected` are, and none follows.
    let outside = async |expected: usize| {
        let reached = async {
            while stub.hits("/rpc") < expected {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), reached).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        stub.hits("/rpc")
    };
    let mut asked: Vec<_> = (0..21).map(|id| ask(1, id % 4 + 1, id)).collect();
    let mut seen = vec![outside(21).await];
    // In two groups, so that the last token still waits when the first ones leave.
    for group in [21..42, 42..63] {
        asked.extend(group.map(|id| ask(1, id % 4 + 1, id)));
        seen.push(outside(21).await);
    }
    for left in asked.drain(..21) {
        left.abort();
    }
    seen.push(outside(42).await);
    asked.push(ask(2, 62 % 4 + 1, 62));
    seen.push(outside(43).await);
    asked.extend((3..39).map(|network| ask(network, 9, 100 + u32::from(network))));
    seen.push(outside(75).await);
    gate.close();
    for request in asked {
        let _ = request.await.unwrap();
    }
    assert_eq!(seen, [21, 21, 21, 42, 43, 75]);

    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.rpc_gate.lock() = Some(gate.clone());
    stub.hits.lock().clear();
    // Eight requests of each of five /64s, the last ones past the share, then
    // one of another /48 for a token that waits.
    let ask = |block: u16, id: u32| {
        let network = u16::try_from(id % 5).unwrap();
        let peer = [0x2001, 0xdb8, block, network, 0, 0, 0, 1];
        ask_from(peer.into(), id % 4 + 20, 200 + id)
    };
    let mut asked: Vec<_> = (0..32).map(|id| ask(1, id)).collect();
    let mut seen = vec![outside(32).await];
    asked.extend((32..40).map(|id| ask(1, id)));
    seen.push(outside(32).await);
    asked.push(ask(2, 39));
    seen.push(outside(33).await);
    gate.close();
    for request in asked {
        let _ = request.await.unwrap();
    }
    db.teardown().await;
    assert_eq!(seen, [32, 32, 33]);
}

/// With nothing answering outside, a request ends by its deadline, also one
/// that waits for another of the same token: with the stored copy, or 503.
/// Slow remote legs leave the fallback the time to answer, but its 404 then
/// does not say that nobody has the token.
#[tokio::test]
async fn opensea_answers_within_its_deadline() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.rpc_gate.lock() = Some(gate.clone());
    *stub.fallback_gate.lock() = Some(gate.clone());
    stub.fallback
        .lock()
        .insert("3".into(), (200, json!({"nft": {"name": "3"}})));
    for id in ["4", "5"] {
        let missing = (404, json!({"errors": ["not found upstream"]}));
        stub.fallback.lock().insert(id.into(), missing);
    }
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    sqlx::query(
        "INSERT INTO explore.opensea_nft (chain, contract_address, token_id, document, source, resolved_at)
         SELECT 'ethereum', $1, id, json_build_object('nft', json_build_object('name', id)), 'chain', timezone('UTC', now()) - interval '40 days'
         FROM unnest(ARRAY['2', '5']) AS id",
    )
    .bind(CONTRACT)
    .execute(&db.pool)
    .await
    .unwrap();
    let ask = async |id: &str| {
        let path = format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/{id}");
        let answered = tokio::time::timeout(Duration::from_secs(11), call(&app, &path, &[])).await;
        answered.ok().map(|(status, _, body)| {
            let body: Value = serde_json::from_slice(&body).unwrap();
            (status.as_u16(), body["nft"]["name"].clone())
        })
    };
    let answers = tokio::join!(ask("1"), ask("1"), ask("2"), ask("3"), ask("4"), ask("5"));
    gate.close();
    db.teardown().await;
    assert_eq!(
        answers,
        (
            Some((503, Value::Null)),
            Some((503, Value::Null)),
            Some((200, json!("2"))),
            Some((200, json!("3"))),
            Some((503, Value::Null)),
            Some((200, json!("5"))),
        )
    );
}

/// Each gateway has its time, the last one too. A token whose gateways all
/// hang is not asked for again at once: its stored copy answers, or 503, and
/// not the fallback's 404.
#[tokio::test]
async fn opensea_remembers_a_token_that_ran_out_of_time() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.ipfs_gate.lock() = Some(gate.clone());
    for id in ["1", "2", "3"] {
        let uri = format!("ipfs://QmMeta{id}");
        stub.token_uris
            .lock()
            .insert(opensea::id_hex(id).unwrap(), uri);
    }
    stub.metadata
        .lock()
        .insert("d/QmMeta3".into(), json!({"name": "3"}));
    let mut settings = settings_at(addr);
    settings.opensea.ipfs_gateways = ["a", "b", "c", "d"]
        .map(|gateway| format!("http://{addr}/ipfs-{gateway}/"))
        .into();
    let dir = tmp_dir();
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node);
    sqlx::query(
        "INSERT INTO explore.opensea_nft (chain, contract_address, token_id, document, source, resolved_at)
         VALUES ('ethereum', $1, '2', '{\"nft\": {\"name\": \"2\"}}', 'chain', timezone('UTC', now()) - interval '40 days')",
    )
    .bind(CONTRACT)
    .execute(&db.pool)
    .await
    .unwrap();
    let ask = async |id: &str| {
        let path = format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/{id}");
        let (status, _, body) = call(&app, &path, &[]).await;
        let body: Value = serde_json::from_slice(&body).unwrap();
        (status.as_u16(), body["nft"]["name"].clone())
    };
    let asked = || ["/rpc", "/ipfs-", "/fallback/"].map(|leg| stub.hits_prefixed(leg));
    let first = tokio::join!(ask("1"), ask("2"), ask("3"));
    let once = asked();
    let again = tokio::join!(ask("1"), ask("2"));
    let twice = asked();
    gate.close();
    db.teardown().await;
    let (nothing, stored) = ((503, Value::Null), (200, json!("2")));
    assert_eq!(first, (nothing.clone(), stored.clone(), (200, json!("3"))));
    assert_eq!((again, twice), ((nothing, stored), once));
}

/// A database that does not answer holds no request past its deadline, and no
/// document that was found.
#[tokio::test]
async fn opensea_answers_while_the_database_does_not() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.rpc_gate.lock() = Some(gate.clone());
    stub.fallback
        .lock()
        .insert("1".into(), (200, json!({"nft": {"name": "1"}})));
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    sqlx::query(
        "INSERT INTO explore.opensea_nft (chain, contract_address, token_id, document, source, resolved_at)
         VALUES ('matic', $1, '2', '{\"nft\": {\"name\": \"2\"}}', 'chain', timezone('UTC', now()) - interval '40 days')",
    )
    .bind(CONTRACT)
    .execute(&db.pool)
    .await
    .unwrap();
    let ask = |chain: &str, id: &str| {
        let path = format!("/opensea/api/v2/chain/{chain}/contract/{CONTRACT}/nfts/{id}");
        let app = app.clone();
        tokio::spawn(async move {
            let asked = call(&app, &path, &[]);
            let answered = tokio::time::timeout(Duration::from_secs(11), asked).await;
            answered.ok().map(|(status, _, body)| {
                let body: Value = serde_json::from_slice(&body).unwrap();
                (status.as_u16(), body["nft"]["name"].clone())
            })
        })
    };
    let mut items = db.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE shop.items IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *items)
        .await
        .unwrap();
    let found = ask("ethereum", "1");
    while stub.hits("/rpc") == 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let (waits_for_it, own_data) = (ask("ethereum", "1"), ask("matic", "2"));
    // Both read the table of documents meanwhile.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut documents = db.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE explore.opensea_nft IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *documents)
        .await
        .unwrap();
    let unread = ask("ethereum", "3");
    gate.close();
    let answers = [
        found.await.unwrap(),
        waits_for_it.await.unwrap(),
        own_data.await.unwrap(),
        unread.await.unwrap(),
    ];
    documents.rollback().await.unwrap();
    items.rollback().await.unwrap();
    db.teardown().await;
    assert_eq!(
        answers,
        [
            Some((200, json!("1"))),
            Some((503, Value::Null)),
            Some((200, json!("2"))),
            Some((503, Value::Null)),
        ]
    );
}

/// While the node can't read its own data, nothing outside says that a token
/// does not exist, nor that it is slow: it is resolved once the data is back.
#[tokio::test]
async fn opensea_resolves_a_token_once_its_own_data_is_read_again() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.fallback_gate.lock() = Some(gate.clone());
    let missing = (404, json!({"errors": ["not found upstream"]}));
    stub.fallback.lock().insert("2".into(), missing);
    for id in ["1", "2"] {
        stub.token_uris.lock().insert(
            opensea::id_hex(id).unwrap(),
            format!("http://{addr}/meta/{id}.json"),
        );
        stub.metadata
            .lock()
            .insert(format!("{id}.json"), json!({"name": id}));
    }
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    let ask = async |id: &str| {
        let path = format!("/opensea/api/v2/chain/matic/contract/{CONTRACT}/nfts/{id}");
        call(&app, &path, &[]).await.0.as_u16()
    };
    let run = async |sql: &'static str| {
        sqlx::query(sql).execute(&db.pool).await.unwrap();
    };
    run("ALTER TABLE shop.items RENAME TO items_away").await;
    let unread = tokio::join!(ask("1"), ask("2"));
    run("ALTER TABLE shop.items_away RENAME TO items").await;
    let read = tokio::join!(ask("1"), ask("2"));
    gate.close();
    db.teardown().await;
    assert_eq!((unread, read), ((503, 503), (200, 200)));
}

/// A token nobody has is asked for once, however long the chain takes to say
/// so: a request that waited for the first one takes its answer.
#[tokio::test]
async fn opensea_asks_once_for_a_token_nobody_has() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.rpc_gate.lock() = Some(gate.clone());
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    let path = format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/6");
    let release = async {
        while stub.hits("/rpc") == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // The other request reaches the key meanwhile. Longer than a gateway has.
        tokio::time::sleep(Duration::from_millis(1_700)).await;
        gate.close();
    };
    let (first, second, ()) = tokio::join!(call(&app, &path, &[]), call(&app, &path, &[]), release);
    db.teardown().await;
    assert_eq!(
        (first.0, second.0, stub.hits_prefixed("/fallback/")),
        (StatusCode::NOT_FOUND, StatusCode::NOT_FOUND, 1)
    );
}

/// A token whose remote legs are cut off because its slot came late is not
/// remembered as slow: it is resolved when it is asked for again.
#[tokio::test]
async fn opensea_asks_again_for_a_token_whose_slot_came_late() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *stub.rpc_gate.lock() = Some(gate.clone());
    let uri = format!("http://{addr}/meta/99.json");
    stub.token_uris
        .lock()
        .insert(opensea::id_hex("99").unwrap(), uri);
    stub.metadata
        .lock()
        .insert("99.json".into(), json!({"name": "99"}));
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node);
    let ask = |id: u32| {
        let path = format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/{id}");
        let app = app.clone();
        tokio::spawn(async move {
            let (status, headers, _) = call(&app, &path, &[]).await;
            let again = headers.get(header::RETRY_AFTER);
            (
                status.as_u16(),
                again.map(|s| s.to_str().unwrap().to_owned()),
            )
        })
    };
    // They hold every slot of the contract.
    let holders: Vec<_> = (0..32).map(ask).collect();
    while stub.hits("/rpc") < 32 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let late = ask(99);
    tokio::time::sleep(Duration::from_secs(2)).await;
    for holder in holders {
        holder.abort();
    }
    let late = late.await.unwrap();
    gate.close();
    let again = ask(99).await.unwrap();
    db.teardown().await;
    assert_eq!((late, again), ((503, Some("1".into())), (200, None)));
}

/// The fallback's 404 counts, and is kept, only when every other source says
/// too that there is no such token. After one that failed, the stored copy
/// answers, or 503, and no source is asked again for a moment.
#[tokio::test]
async fn opensea_tells_a_failed_source_from_a_token_nobody_has() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    for id in ["1", "2"] {
        let uri = format!("http://{addr}/meta/{id}.json");
        stub.token_uris
            .lock()
            .insert(opensea::id_hex(id).unwrap(), uri);
        stub.metadata
            .lock()
            .insert(format!("{id}.json"), json!({"name": id}));
    }
    stub.token_uris
        .lock()
        .insert(opensea::id_hex("3").unwrap(), "ipfs://QmMeta3".into());
    let mut settings = settings_at(addr);
    settings.opensea.ipfs_gateways = ["ipfs-a", "down", "ipfs-b"]
        .map(|g| format!("http://{addr}/{g}/"))
        .into();
    let mut alone = settings.clone();
    alone.opensea.fallback = None;
    let dir = tmp_dir();
    let app = router(node_at(settings, db.pool.clone(), &dir.0).await);
    let alone = router(node_at(alone, db.pool.clone(), &dir.0).await);
    sqlx::query(
        "INSERT INTO explore.opensea_nft (chain, contract_address, token_id, document, source, resolved_at)
         VALUES ('ethereum', $1, '2', '{\"nft\": {\"name\": \"old\"}}', 'chain', timezone('UTC', now()) - interval '40 days')",
    )
    .bind(CONTRACT)
    .execute(&db.pool)
    .await
    .unwrap();
    let ask = async |app: &Router, id: &str| {
        let path = format!("/opensea/api/v2/chain/ethereum/contract/{CONTRACT}/nfts/{id}");
        let (status, _, body) = call(app, &path, &[]).await;
        let body: Value = serde_json::from_slice(&body).unwrap();
        (status.as_u16(), body["nft"]["name"].clone())
    };
    let fails = |code: i64, message: &str| {
        *stub.rpc_error.lock() = Some(json!({"code": code, "message": message}));
    };
    let mut failed = vec![ask(&app, "3").await];
    *stub.rpc_down.lock() = true;
    for (app, id) in [(&app, "1"), (&app, "2"), (&alone, "1")] {
        failed.push(ask(app, id).await);
    }
    let asked = stub.hits("/rpc");
    failed.extend([ask(&app, "1").await, ask(&app, "2").await]);
    let held_off = stub.hits("/rpc") == asked;
    let pause = async || tokio::time::sleep(Duration::from_millis(1_100)).await;
    pause().await;
    *stub.rpc_down.lock() = false;
    fails(-32005, "limit exceeded");
    failed.push(ask(&app, "1").await);
    fails(3, "execution reverted: ERC721: invalid token ID");
    let mut absent = vec![ask(&app, "4").await, ask(&alone, "4").await];
    fails(-32000, "Invalid opcode: 0xfe");
    absent.push(ask(&app, "5").await);
    *stub.rpc_error.lock() = None;
    let asked = stub.hits_prefixed("/fallback/");
    absent.extend([ask(&app, "4").await, ask(&app, "5").await]);
    let asked_again = stub.hits_prefixed("/fallback/") - asked;
    pause().await;
    let back = [ask(&app, "1").await, ask(&app, "2").await];
    db.teardown().await;
    let nothing = (503, Value::Null);
    assert_eq!(
        failed,
        [
            nothing.clone(),
            nothing.clone(),
            (200, json!("old")),
            nothing.clone(),
            nothing.clone(),
            (200, json!("old")),
            nothing,
        ]
    );
    assert!(held_off, "a source was asked again at once");
    assert_eq!((absent, asked_again), (vec![(404, Value::Null); 5], 0));
    assert_eq!(back, [(200, json!("1")), (200, json!("2"))]);
}

/// A legacy grid must not seed the 30-day cache with a temporary empty name.
#[tokio::test]
async fn opensea_waits_for_estate_names_before_caching() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let path = format!(
        "/opensea/api/v2/chain/ethereum/contract/{}/nfts/42",
        node.settings.estate_contract_address
    );
    let mut grid = json!({"ok": true, "data": {"5,5": {
        "id": "5,5", "x": 5, "y": 5, "type": "owned", "top": false, "left": false,
        "topLeft": false, "updatedAt": 1, "estateId": "42", "name": "Parcel label"
    }}, "estateDescriptions": {"42": "Town square"}});
    for (revision, expected, stored) in [(1, "", 0_i64), (2, "Estate Town", 1)] {
        if revision == 2 {
            grid["estateNames"] = json!({"42": expected});
        }
        node.map.set(
            map::Grid::from_json(&serde_json::to_vec(&grid).unwrap(), revision, now(), None)
                .unwrap(),
        );
        let (status, headers, body) = call(&app, &path, &[]).await;
        if revision == 1 {
            assert_eq!(headers["cache-control"], "no-store");
        }
        assert_eq!(status, StatusCode::OK);
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["nft"]["name"], expected);
        assert_eq!(v["nft"]["description"], "Town square");
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM explore.opensea_nft WHERE token_id = '42'")
                .fetch_one(&db.pool)
                .await
                .unwrap();
        assert_eq!(count, stored);
    }
    assert_eq!(stub.hits("/rpc"), 0);
    db.teardown().await;
}

/// A LAND whose data document cannot be read (the nft index not published)
/// is answered from the tile's name but never stored: the next request
/// resolves again, and a stored answer, even stale, is preferred to it.
/// Before the map grid is loaded this node can't tell whether a LAND exists:
/// nothing outside makes it a 404, and it is answered once the grid is there.
#[tokio::test]
async fn opensea_denies_no_land_before_the_grid_is_loaded() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let mut settings = settings_at(addr);
    settings.opensea.rpc_ethereum = String::new();
    let mut alone = settings.clone();
    alone.opensea.fallback = None;
    let dir = tmp_dir();
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let land = node.settings.land_contract_address.clone();
    let land_id = map::meta::encode_land_token_id(-3, 7);
    let path = format!("/opensea/api/v2/chain/ethereum/contract/{land}/nfts/{land_id}");
    let alone = router(node_at(alone, db.pool.clone(), &dir.0).await);
    let app = router(node.clone());
    let before = [
        call(&app, &path, &[]).await.0.as_u16(),
        call(&alone, &path, &[]).await.0.as_u16(),
    ];
    let tile: map::tiles::Tile = serde_json::from_value(json!({
        "id": "-3,7", "x": -3, "y": 7, "type": "owned", "top": false, "left": false,
        "topLeft": false, "updatedAt": 1, "name": "Corner"
    }))
    .unwrap();
    node.map.set(map::Grid::from_tiles(
        [("-3,7".to_string(), tile)].into_iter().collect(),
        1,
        now(),
    ));
    let after = call(&app, &path, &[]).await.0.as_u16();
    db.teardown().await;
    assert_eq!((before, after), ([503, 503], 200));
}

#[tokio::test]
async fn opensea_serves_an_unread_land_document_without_storing_it() {
    let Some(db) = scratch_database().await else {
        return;
    };
    let stub = Arc::new(Stub::default());
    let addr = serve_stub(stub.clone()).await;
    let dir = tmp_dir();
    let node = node_at(settings_at(addr), db.pool.clone(), &dir.0).await;
    let tile: map::tiles::Tile = serde_json::from_value(json!({
        "id": "-3,7", "x": -3, "y": 7, "type": "owned", "top": false, "left": false,
        "topLeft": false, "updatedAt": 1, "name": "Corner"
    }))
    .unwrap();
    node.map.set(map::Grid::from_tiles(
        [("-3,7".to_string(), tile)].into_iter().collect(),
        1,
        now(),
    ));
    assert!(
        node.attach_land_authz(Arc::new(crate::land_authz::LandAuthzState::new(
            db.pool.clone(),
            crate::http::Outbound::for_tests(),
            crate::land_authz::Settings::for_tests(),
        )))
    );
    assert!(
        node.attach_land_market(crate::api::tests::ParcelDataStub::new(
            crate::api::tests::ParcelAnswers::Unready
        ))
    );
    let app = router(node.clone());
    let land = node.settings.land_contract_address.clone();
    let land_id = map::meta::encode_land_token_id(-3, 7);
    let path = format!("/opensea/api/v2/chain/ethereum/contract/{land}/nfts/{land_id}");
    let stored = || async {
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM explore.opensea_nft")
            .fetch_one(&db.pool)
            .await
            .unwrap()
    };

    let (status, _, body) = call(&app, &path, &[]).await;
    assert_eq!(status, StatusCode::OK);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["nft"]["name"], "Corner", "the tile's name");
    assert_eq!(stored().await, 0, "nothing stored");
    assert_eq!(stub.hits("/rpc"), 0, "no other leg asked");

    // A stored answer is served instead of the unread one.
    sqlx::query(
        "INSERT INTO explore.opensea_nft (chain, contract_address, token_id, document, source, resolved_at) \
         VALUES ('ethereum', $1, $2, '{\"nft\":{\"name\":\"Stored\"}}', 'local', \
                 timezone('UTC', now()) - interval '60 days')",
    )
    .bind(&land)
    .bind(&land_id)
    .execute(&db.pool)
    .await
    .unwrap();
    let (status, _, body) = call(&app, &path, &[]).await;
    assert_eq!(status, StatusCode::OK);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["nft"]["name"], "Stored");
    db.teardown().await;
}

/// A scene's parcels become its active pointers, taking each from the scene
/// that held it, as a deployment's transaction does.
async fn deploy_scene(pool: &PgPool, entity: &str, parcels: &[&str]) {
    let parcels: Vec<String> = parcels.iter().map(|p| p.to_string()).collect();
    sqlx::query(
        "DELETE FROM content.active_pointers WHERE entity_id IN
             (SELECT entity_id FROM content.active_pointers WHERE pointer = ANY($1))",
    )
    .bind(&parcels)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO content.active_pointers (pointer, entity_id, entity_type)
         SELECT pointer, $2, 'scene' FROM unnest($1::text[]) AS pointer",
    )
    .bind(&parcels)
    .bind(entity)
    .execute(pool)
    .await
    .unwrap();
}

async fn unpublish_scene(pool: &PgPool, entity: &str) {
    sqlx::query("DELETE FROM content.active_pointers WHERE entity_id = $1")
        .bind(entity)
        .execute(pool)
        .await
        .unwrap();
}

/// `GET /world-manifest.json` as its ETag and lists.
async fn served_manifest(app: &Router) -> (String, Vec<String>, usize, usize) {
    let (status, headers, body) = call(app, "/world-manifest.json", &[]).await;
    assert_eq!(status, StatusCode::OK);
    let doc: Value = serde_json::from_slice(&body).unwrap();
    let list = |key: &str| -> Vec<String> {
        doc[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap().to_string())
            .collect()
    };
    (
        headers["etag"].to_str().unwrap().to_string(),
        list("occupied"),
        list("roads").len(),
        list("empty").len(),
    )
}

async fn manifest_row(pool: &PgPool) -> Option<(String, i32, Option<String>)> {
    sqlx::query_as("SELECT blob_cid, occupied_count, etag FROM explore.world_manifest")
        .fetch_optional(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn the_computed_world_manifest_follows_deploys_overwrites_and_unpublishes() {
    use world_manifest::native::{Outcome, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    // With no sync or read-through the node publishes what it holds.
    let settings = || Settings::for_tests(Sources::defaults());
    let node = node_at(settings(), db.pool.clone(), &dir.0).await;
    assert_eq!(
        node.content.sync.state(),
        crate::content::SyncState::Bootstrapping
    );
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let mut watcher = Watcher::default();
    let now = std::time::Instant::now();

    // No Genesis scene: no manifest, and the answer does not send the
    // operator to the mirrors switch.
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Empty);
    assert_eq!(manifest_row(&db.pool).await, None);
    let (status, _, body) = call(&app, "/world-manifest.json", &[]).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["source"], "world-manifest");
    assert!(v.get("configure").is_none(), "{v}");
    assert!(
        v["message"]
            .as_str()
            .unwrap()
            .contains("active Genesis scenes"),
        "{v}"
    );

    // A deployment: its parcels are occupied, out of `empty`.
    deploy_scene(&db.pool, "bafy-a", &["0,0", "0,1"]).await;
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    let (status, headers, _) = call(&app, "/world-manifest.json", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (
            headers["content-type"].to_str().unwrap(),
            headers["cache-control"].to_str().unwrap()
        ),
        ("application/json", "no-cache")
    );
    assert!(!headers.contains_key("expires") && headers.contains_key("last-modified"));
    let (etag_a, occupied, roads, empty) = served_manifest(&app).await;
    assert_eq!(occupied, ["0,0", "0,1"]);
    assert_eq!((roads, empty), (9_434, 92_598 - 9_434 - 2));
    assert_eq!(
        call(&app, "/world-manifest.json", &[("if-none-match", &etag_a)])
            .await
            .0,
        StatusCode::NOT_MODIFIED
    );
    let (cid_a, occupied_count, etag) = manifest_row(&db.pool).await.unwrap();
    assert_eq!(etag_a, format!("\"{cid_a}\""));
    assert_eq!((occupied_count, etag), (2, None), "no upstream validators");

    // Other entity types leave it alone, even one whose pointer reads as a parcel.
    for (pointer, entity, kind) in [
        ("0xabc", "bafy-profile", "profile"),
        (
            "urn:decentraland:off-chain:base-avatars:example",
            "bafy-wearable",
            "wearable",
        ),
        ("5,5", "bafy-odd", "emote"),
    ] {
        sqlx::query("INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ($1, $2, $3)")
            .bind(pointer)
            .bind(entity)
            .bind(kind)
            .execute(&db.pool)
            .await
            .unwrap();
    }
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Current);
    assert_eq!(manifest_row(&db.pool).await.unwrap().0, cid_a);

    // An overwrite: the replaced scene's other parcel is free again.
    deploy_scene(&db.pool, "bafy-b", &["0,1", "0,2"]).await;
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    let (etag_b, occupied, _, empty) = served_manifest(&app).await;
    assert_eq!(occupied, ["0,1", "0,2"]);
    assert_eq!(empty, 92_598 - 9_434 - 2);
    assert_ne!(etag_b, etag_a);

    // Another scene on the same parcels: equal sets, equal bytes, one blob id.
    deploy_scene(&db.pool, "bafy-c", &["0,2", "0,1"]).await;
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Current);
    assert_eq!(served_manifest(&app).await.0, etag_b);

    // A road scene and a parcel outside the city: both occupied, as the
    // places server lists them, and `empty` loses neither a second time.
    deploy_scene(&db.pool, "bafy-road", &["-150,62", "500,500"]).await;
    watcher.tick(&node, &ctx, now).await.unwrap();
    let (etag_road, occupied, roads, empty) = served_manifest(&app).await;
    assert_eq!(occupied, ["-150,62", "0,1", "0,2", "500,500"]);
    assert_eq!((roads, empty), (9_434, 92_598 - 9_434 - 2));

    // An unpublish frees its parcels: the earlier set, the earlier blob id.
    unpublish_scene(&db.pool, "bafy-road").await;
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    assert_ne!(etag_road, etag_b);
    assert_eq!(served_manifest(&app).await.0, etag_b);

    // The held manifest is not replaced before it is old enough.
    let mut slow = settings();
    slow.world_manifest_min_publish_interval = Duration::from_secs(3600);
    let slow = node_at(slow, db.pool.clone(), &dir.0).await;
    deploy_scene(&db.pool, "bafy-d", &["7,7"]).await;
    let report = Watcher::default().tick(&slow, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::HeldBack);
    assert_eq!(served_manifest(&router(slow)).await.0, etag_b);
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Published);

    // An old copy failure stays in the database for rollback. Both reports
    // expose the publisher alongside other active jobs only.
    sqlx::query(
        "INSERT INTO explore_api.mirror_passes (mirror, passes, last_error)
         VALUES ('world-manifest', 4, 'retired upstream')",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let (status, _, body) = call(&app, "/mirrors", &[]).await;
    assert_eq!(status, StatusCode::OK);
    let v: Value = serde_json::from_slice(&body).unwrap();
    let cid = manifest_row(&db.pool).await.unwrap().0;
    assert_eq!(
        v["worldManifestNative"],
        json!({
            "mode": "serve", "state": "published",
            "native": {"blob": cid, "occupied": 3, "roads": 9_434, "empty": 92_598 - 9_434 - 3}
        })
    );
    assert_eq!(v["worldManifest"]["blob"], cid);
    let admin = mirror::admin_rows(&db.pool).await.unwrap();
    for rows in [v["mirrors"].as_array().unwrap(), &admin] {
        assert!(
            rows.iter()
                .any(|row| row["mirror"] == "world-manifest-native")
        );
        assert!(rows.iter().all(|row| row["mirror"] != "world-manifest"));
    }
    assert_eq!(pass_row(&db.pool, "world-manifest").await.0, 4);

    // A restarted node serves it before its first pass, and a pass brings
    // back bytes the store lost.
    let restarted = node_at(settings(), db.pool.clone(), &dir.0).await;
    assert_eq!(
        served_manifest(&router(restarted)).await.0,
        format!("\"{cid}\"")
    );
    let path = node.content.storage.file_path(&cid).await.unwrap().unwrap();
    tokio::fs::remove_file(path).await.unwrap();
    let restarted = node_at(settings(), db.pool.clone(), &dir.0).await;
    assert!(restarted.world_manifest.snapshot().is_none());
    let report = Watcher::default()
        .tick(&restarted, &ctx, now)
        .await
        .unwrap();
    assert_eq!(report.state, Outcome::Current);
    assert_eq!(
        served_manifest(&router(restarted)).await.0,
        format!("\"{cid}\"")
    );

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn world_manifest_read_through_waits_and_a_native_publisher_takes_over_a_held_copy() {
    use world_manifest::native::{JOB, Outcome, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let settings = || Settings::for_tests(Sources::defaults());
    let mut partial = settings();
    partial.content_read_through = true;
    let reader = node_at(partial.clone(), db.pool.clone(), &dir.0).await;
    let (jobs, ctx) = leased_context(&db.pool, JOB).await;
    let now = std::time::Instant::now();
    deploy_scene(&db.pool, "bafy-a", &["1,1"]).await;

    // Read-through with no sync cannot establish the full set of scenes.
    let report = Watcher::default().tick(&reader, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Waiting);
    assert_eq!(manifest_row(&db.pool).await, None);
    let (status, headers, body) = call(&router(reader.clone()), "/world-manifest.json", &[]).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers["retry-after"], "60");
    let error: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(error["source"], "world-manifest");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("cannot publish one with sync disabled"),
        "{error}"
    );
    assert!(error.get("configure").is_none());

    // An upgrade may inherit a document with validators from the previous writer.
    let copy = br#"{"occupied":["7,7","8,8","9,9"],"roads":[],"empty":[]}"#;
    let cid = crate::auth::hash::hash_bytes_v1(copy);
    reader
        .content
        .storage
        .store(&cid, Bytes::from_static(copy))
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO explore.world_manifest
          (id, blob_cid, byte_size, occupied_count, roads_count, empty_count, etag, last_modified, fetched_at, checked_at)
         VALUES (1, $1, $2, 3, 0, 0, 'previous', 'previous', now(), now())",
    )
    .bind(&cid)
    .bind(crate::casts::len_i64(copy.len()))
    .execute(&db.pool)
    .await
    .unwrap();
    let restarted = node_at(partial, db.pool.clone(), &dir.0).await;
    let report = Watcher::default()
        .tick(&restarted, &ctx, now)
        .await
        .unwrap();
    assert_eq!(report.state, Outcome::Waiting);
    let (status, headers, body) = call(&router(restarted), "/world-manifest.json", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body.as_ref(), copy);
    assert_eq!(headers["cache-control"], "no-cache");
    assert!(!headers.contains_key("expires"));
    assert_eq!(headers["etag"], format!("\"{cid}\""));

    // The same shrink guard covers an inherited row. Two occupied parcels
    // allow replacement, invalidating both old validators.
    let publisher = node_at(settings(), db.pool.clone(), &dir.0).await;
    let mut watcher = Watcher::default();
    let report = watcher.tick(&publisher, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::ShrinkHeld);
    assert_eq!(
        manifest_row(&db.pool).await,
        Some((cid, 3, Some("previous".into())))
    );
    deploy_scene(&db.pool, "bafy-b", &["2,2"]).await;
    let report = watcher.tick(&publisher, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    let cleared: bool = sqlx::query_scalar(
        "SELECT etag IS NULL AND last_modified IS NULL FROM explore.world_manifest WHERE id = 1",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert!(cleared);
    let app = router(publisher);
    let (etag, occupied, _, _) = served_manifest(&app).await;
    assert_eq!(occupied, ["1,1", "2,2"]);
    let (status, headers, body) =
        call(&app, "/world-manifest.json", &[("if-none-match", &etag)]).await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    assert_eq!(headers["cache-control"], "no-cache");
    assert!(body.is_empty());
    jobs.shutdown(Duration::from_secs(2)).await;
    db.teardown().await;
}

#[tokio::test]
async fn a_syncing_node_computes_no_world_manifest_until_its_scenes_are_ready() {
    use crate::content::SyncState;
    use world_manifest::native::{Outcome, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let mut settings = Settings::for_tests(Sources::defaults());
    settings.content_sync_enabled = true;
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let mut watcher = Watcher::default();
    let now = std::time::Instant::now();
    // What a bootstrap has brought so far: a corner of the city.
    deploy_scene(&db.pool, "bafy-a", &["0,0"]).await;

    for state in [
        SyncState::Bootstrapping,
        SyncState::PartiallySynced {
            ready_types: vec!["profile".into()],
        },
        SyncState::Failed,
    ] {
        node.content.sync.set_state(state.clone());
        let report = watcher.tick(&node, &ctx, now).await.unwrap();
        assert_eq!(report.state, Outcome::Waiting, "{state:?}");
        assert!(report.native.is_none());
        assert_eq!(manifest_row(&db.pool).await, None);
        assert_eq!(
            call(&app, "/world-manifest.json", &[]).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
    let (_, _, body) = call(&app, "/mirrors", &[]).await;
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["worldManifestNative"]["state"], "waiting");

    // Scenes are ready while profiles still bootstrap: that is enough.
    node.content.sync.set_state(SyncState::PartiallySynced {
        ready_types: vec!["scene".into(), "wearable".into()],
    });
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    assert_eq!(served_manifest(&app).await.1, ["0,0"]);

    // A sync that falls back keeps the held manifest.
    node.content.sync.set_state(SyncState::Bootstrapping);
    deploy_scene(&db.pool, "bafy-b", &["1,1"]).await;
    let report = watcher.tick(&node, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Waiting);
    assert_eq!(served_manifest(&app).await.1, ["0,0"]);

    // Content read through on demand, with no sync, is a part of the peers'
    // city for good: that node computes none either.
    let mut settings = Settings::for_tests(Sources::defaults());
    settings.content_read_through = true;
    let reader = node_at(settings, db.pool.clone(), &dir.0).await;
    let report = Watcher::default().tick(&reader, &ctx, now).await.unwrap();
    assert_eq!(report.state, Outcome::Waiting);
    assert!(report.detail.unwrap().contains("READ_THROUGH_ENABLED"));
    assert_eq!(served_manifest(&app).await.1, ["0,0"]);

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn a_world_manifest_with_under_half_the_occupied_parcels_is_held_then_accepted() {
    use world_manifest::native::{Outcome, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let hold = Duration::from_secs(600);
    let mut settings = Settings::for_tests(Sources::defaults());
    settings.world_manifest_shrink_hold = hold;
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let mut watcher = Watcher::default();
    let t0 = std::time::Instant::now();
    let parcels: Vec<String> = (20..30).map(|y| format!("20,{y}")).collect();
    for (i, parcel) in parcels.iter().enumerate() {
        deploy_scene(&db.pool, &format!("bafy-{i}"), &[parcel]).await;
    }
    let report = watcher.tick(&node, &ctx, t0).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    let (etag_ten, occupied, ..) = served_manifest(&app).await;
    assert_eq!(occupied.len(), 10);

    // Half is not a drastic shrink.
    for i in 0..5 {
        unpublish_scene(&db.pool, &format!("bafy-{i}")).await;
    }
    let report = watcher.tick(&node, &ctx, t0).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    for (i, parcel) in parcels.iter().enumerate().take(5) {
        deploy_scene(&db.pool, &format!("bafy-{i}"), &[parcel]).await;
    }
    watcher.tick(&node, &ctx, t0).await.unwrap();
    assert_eq!(served_manifest(&app).await.0, etag_ten);

    // Under half is: the held manifest stays, for the whole hold.
    for i in 0..6 {
        unpublish_scene(&db.pool, &format!("bafy-{i}")).await;
    }
    for at in [t0, t0 + hold - Duration::from_secs(1)] {
        let report = watcher.tick(&node, &ctx, at).await.unwrap();
        assert_eq!(report.state, Outcome::ShrinkHeld);
        assert_eq!(report.native.unwrap().occupied, 4);
        assert_eq!(served_manifest(&app).await.0, etag_ten);
    }
    assert_eq!(manifest_row(&db.pool).await.unwrap().1, 10);

    // A pass that no longer shrinks ends the count: the next shrink starts its own.
    deploy_scene(&db.pool, "bafy-0", &[&parcels[0]]).await;
    let report = watcher
        .tick(&node, &ctx, t0 + hold - Duration::from_secs(1))
        .await
        .unwrap();
    assert_eq!(report.state, Outcome::Published);
    assert_eq!(served_manifest(&app).await.1.len(), 5);
    for i in [0, 6, 7, 8] {
        unpublish_scene(&db.pool, &format!("bafy-{i}")).await;
    }
    let again = t0 + hold;
    let report = watcher.tick(&node, &ctx, again).await.unwrap();
    assert_eq!(
        report.state,
        Outcome::ShrinkHeld,
        "1 of 5, counted from here"
    );
    let report = watcher
        .tick(&node, &ctx, again + hold - Duration::from_secs(1))
        .await
        .unwrap();
    assert_eq!(report.state, Outcome::ShrinkHeld);

    // It persisted for the hold: the city did shrink, and the node is not stuck.
    let report = watcher.tick(&node, &ctx, again + hold).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    assert_eq!(served_manifest(&app).await.1, ["20,29"]);

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn a_pass_that_waits_or_fails_starts_the_world_manifest_shrink_hold_again() {
    use crate::content::SyncState;
    use world_manifest::native::{Outcome, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let hold = Duration::from_secs(600);
    let second = Duration::from_secs(1);
    let mut settings = Settings::for_tests(Sources::defaults());
    settings.world_manifest_shrink_hold = hold;
    settings.content_sync_enabled = true;
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let mut watcher = Watcher::default();
    let ready = SyncState::PartiallySynced {
        ready_types: vec!["scene".into()],
    };
    node.content.sync.set_state(ready.clone());
    let t0 = std::time::Instant::now();
    for i in 0..10 {
        deploy_scene(&db.pool, &format!("bafy-{i}"), &[&format!("20,{}", 20 + i)]).await;
    }
    let report = watcher.tick(&node, &ctx, t0).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    let etag_ten = served_manifest(&app).await.0;

    // The smaller manifest is computed once, then the sync falls back for
    // the rest of the hold.
    for i in 0..6 {
        unpublish_scene(&db.pool, &format!("bafy-{i}")).await;
    }
    let report = watcher.tick(&node, &ctx, t0).await.unwrap();
    assert_eq!(report.state, Outcome::ShrinkHeld);
    node.content.sync.set_state(SyncState::Failed);
    let report = watcher.tick(&node, &ctx, t0 + hold - second).await.unwrap();
    assert_eq!(report.state, Outcome::Waiting);

    // It was not computed for the hold: the first pass back counts from here.
    node.content.sync.set_state(ready);
    let back = t0 + hold;
    let report = watcher.tick(&node, &ctx, back).await.unwrap();
    assert_eq!(report.state, Outcome::ShrinkHeld, "after a waiting pass");
    assert_eq!(served_manifest(&app).await.0, etag_ten);

    // A pass that fails breaks the count the same way.
    sqlx::query("ALTER TABLE explore.road_positions RENAME TO road_positions_away")
        .execute(&db.pool)
        .await
        .unwrap();
    let failed = watcher.tick(&node, &ctx, back + hold - second).await;
    assert!(failed.is_err(), "{failed:?}");
    sqlx::query("ALTER TABLE explore.road_positions_away RENAME TO road_positions")
        .execute(&db.pool)
        .await
        .unwrap();
    let again = back + hold;
    let report = watcher.tick(&node, &ctx, again).await.unwrap();
    assert_eq!(report.state, Outcome::ShrinkHeld, "after a failed pass");
    assert_eq!(manifest_row(&db.pool).await.unwrap().1, 10);

    // Unbroken from there, it is held to the end of the hold and accepted.
    let report = watcher
        .tick(&node, &ctx, again + hold - second)
        .await
        .unwrap();
    assert_eq!(report.state, Outcome::ShrinkHeld);
    let report = watcher.tick(&node, &ctx, again + hold).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    assert_eq!(served_manifest(&app).await.1.len(), 4);

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

/// The marker carries the hold to the next holder of the lease, unless the
/// passes before it failed or stopped.
#[tokio::test]
async fn the_next_lease_holder_goes_on_with_the_world_manifest_shrink_hold() {
    use world_manifest::native::{Outcome, RETRY_MAX, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let hold = Duration::from_secs(600);
    let mut settings = Settings::for_tests(Sources::defaults());
    settings.world_manifest_shrink_hold = hold;
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let now = std::time::Instant::now();
    for i in 0..10 {
        deploy_scene(&db.pool, &format!("bafy-{i}"), &[&format!("20,{}", 20 + i)]).await;
    }
    Watcher::default().tick(&node, &ctx, now).await.unwrap();
    let published = |by: Duration| {
        sqlx::query(
            "UPDATE explore.world_manifest
             SET fetched_at = timezone('UTC', now()) - make_interval(secs => $1)",
        )
        .bind(by.as_secs_f64())
        .execute(&db.pool)
    };
    published(hold * 2).await.unwrap();
    for i in 0..6 {
        unpublish_scene(&db.pool, &format!("bafy-{i}")).await;
    }
    let first = Watcher::default().tick(&node, &ctx, now).await.unwrap();
    assert_eq!(first.state, Outcome::ShrinkHeld);
    let began = first.held_since.unwrap();
    // Each tick below is the first of a new holder.
    let next = || async {
        let mut watcher = Watcher::default();
        watcher.tick(&node, &ctx, now).await.unwrap()
    };
    assert_eq!(next().await.held_since, Some(began));
    let earlier = |by: Duration| {
        sqlx::query(
            "UPDATE explore_api.mirror_passes SET last_error = NULL,
                 cursor = jsonb_set(cursor::jsonb, '{heldSince}',
                     to_jsonb(timezone('UTC', now()) - make_interval(secs => $1)))::text
             WHERE mirror = 'world-manifest-native'",
        )
        .bind(by.as_secs_f64())
        .execute(&db.pool)
    };
    earlier(hold / 2).await.unwrap();
    let report = next().await;
    assert_eq!(report.state, Outcome::ShrinkHeld);
    assert!(report.held_since.unwrap() < began);

    for broken in [
        "last_error = 'failed'",
        "completed_at = completed_at - make_interval(secs => $1)",
    ] {
        earlier(hold).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE explore_api.mirror_passes SET {broken}
             WHERE mirror = 'world-manifest-native' AND $1::float8 > 0"
        )))
        .bind(RETRY_MAX.as_secs_f64() + 1.0)
        .execute(&db.pool)
        .await
        .unwrap();
        let report = next().await;
        assert_eq!(report.state, Outcome::ShrinkHeld, "{broken}");
        assert!(report.held_since.unwrap() > began, "{broken}");
    }

    // A pass that a stop cut short leaves the hold to the next holder.
    earlier(hold / 2).await.unwrap();
    let (stopped, stopping) = job_ctx().await;
    stopping.cancel.cancel();
    Watcher::default()
        .tick(&node, &stopping, now)
        .await
        .unwrap_err();
    stopped.shutdown(Duration::from_secs(1)).await;
    assert!(next().await.held_since.unwrap() < began);

    // A hold begun before the served manifest was published guarded an earlier one.
    earlier(hold).await.unwrap();
    published(Duration::ZERO).await.unwrap();
    let report = next().await;
    assert_eq!(report.state, Outcome::ShrinkHeld);
    assert!(report.held_since.unwrap() > began);

    published(hold * 2).await.unwrap();
    earlier(hold).await.unwrap();
    assert_eq!(next().await.state, Outcome::Published);
    assert_eq!(served_manifest(&app).await.1.len(), 4);

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn a_node_whose_last_genesis_scene_is_unpublished_withdraws_its_world_manifest() {
    use world_manifest::native::{Outcome, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let hold = Duration::from_secs(600);
    let mut settings = Settings::for_tests(Sources::defaults());
    settings.world_manifest_shrink_hold = hold;
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let mut watcher = Watcher::default();
    let t0 = std::time::Instant::now();

    deploy_scene(&db.pool, "bafy-a", &["0,0"]).await;
    assert_eq!(
        watcher.tick(&node, &ctx, t0).await.unwrap().state,
        Outcome::Published
    );
    let (etag, ..) = served_manifest(&app).await;

    // No occupied parcel is under half of any: the guard holds it first.
    unpublish_scene(&db.pool, "bafy-a").await;
    let report = watcher.tick(&node, &ctx, t0).await.unwrap();
    assert_eq!(report.state, Outcome::ShrinkHeld);
    assert_eq!(served_manifest(&app).await.0, etag);

    // Then the manifest goes: the table admits none without an occupied
    // parcel, and the route says there is none.
    let report = watcher.tick(&node, &ctx, t0 + hold).await.unwrap();
    assert_eq!(report.state, Outcome::Withdrawn);
    assert_eq!(manifest_row(&db.pool).await, None);
    let (status, _, body) = call(&app, "/world-manifest.json", &[]).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert!(v.get("configure").is_none(), "{v}");
    let report = watcher.tick(&node, &ctx, t0 + hold).await.unwrap();
    assert_eq!(report.state, Outcome::Empty);

    // A scene deployed later is published at once: nothing is held to guard.
    deploy_scene(&db.pool, "bafy-b", &["1,1"]).await;
    let report = watcher.tick(&node, &ctx, t0 + hold).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    assert_eq!(served_manifest(&app).await.1, ["1,1"]);

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn a_weak_or_listed_if_none_match_gets_the_world_manifests_304() {
    use world_manifest::native::Watcher;
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let node = node_at(
        Settings::for_tests(Sources::defaults()),
        db.pool.clone(),
        &dir.0,
    )
    .await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    deploy_scene(&db.pool, "bafy-a", &["0,0"]).await;
    Watcher::default()
        .tick(&node, &ctx, std::time::Instant::now())
        .await
        .unwrap();
    let (etag, ..) = served_manifest(&app).await;

    // A CDN that compresses on the fly weakens the tag it revalidates with.
    let weak = format!("W/{etag}");
    let listed = format!("\"other\", {weak}");
    for inm in [etag.as_str(), &weak, &listed, "*"] {
        let (status, headers, body) =
            call(&app, "/world-manifest.json", &[("if-none-match", inm)]).await;
        assert_eq!(status, StatusCode::NOT_MODIFIED, "{inm}");
        assert!(body.is_empty(), "{inm}");
        assert_eq!(headers["etag"], etag.as_str());
        assert_eq!(headers["cache-control"], "no-cache");
    }
    for inm in ["W/\"other\"", "\"other\", W/\"another\""] {
        assert_eq!(
            call(&app, "/world-manifest.json", &[("if-none-match", inm)])
                .await
                .0,
            StatusCode::OK,
            "{inm}"
        );
    }

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn an_unchanged_city_repeats_the_last_world_manifest_pass_until_the_recompute_interval() {
    use world_manifest::native::{Outcome, RECOMPUTE_INTERVAL, WATCH_INTERVAL, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let node = node_at(
        Settings::for_tests(Sources::defaults()),
        db.pool.clone(),
        &dir.0,
    )
    .await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let mut watcher = Watcher::default();
    let t0 = std::time::Instant::now();
    deploy_scene(&db.pool, "bafy-a", &["0,0", "0,1"]).await;

    // A published manifest is checked once more, then left alone.
    assert_eq!(
        watcher.tick(&node, &ctx, t0).await.unwrap().state,
        Outcome::Published
    );
    assert_eq!(watcher.next_check(t0), WATCH_INTERVAL);
    let current = watcher.tick(&node, &ctx, t0).await.unwrap();
    assert_eq!(current.state, Outcome::Current);
    let signal = tokio::sync::Notify::new();
    tokio::time::pause();
    let start = tokio::time::Instant::now();
    assert!(watcher.wait(&ctx, Some(&signal), 0, t0).await);
    assert_eq!(
        start.elapsed().as_secs(),
        world_manifest::native::RECORD_INTERVAL.as_secs()
    );
    let start = tokio::time::Instant::now();
    signal.notify_one();
    assert!(watcher.wait(&ctx, Some(&signal), 0, t0).await);
    assert_eq!(start.elapsed().as_secs(), WATCH_INTERVAL.as_secs());
    let start = tokio::time::Instant::now();
    signal.notify_one();
    assert!(watcher.wait(&ctx, Some(&signal), 1, t0).await);
    assert_eq!(start.elapsed().as_secs(), (WATCH_INTERVAL * 2).as_secs());
    tokio::time::resume();
    assert_eq!(watcher.computations(), 2);
    let mut at = t0;
    for _ in 0..3 {
        at += WATCH_INTERVAL;
        assert_eq!(watcher.tick(&node, &ctx, at).await.unwrap(), current);
    }
    // Pointers of other entity types are not inputs.
    sqlx::query("INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ('0xabc', 'bafy-profile', 'profile')")
        .execute(&db.pool)
        .await
        .unwrap();
    at += WATCH_INTERVAL;
    assert_eq!(watcher.tick(&node, &ctx, at).await.unwrap(), current);
    assert_eq!(
        watcher.computations(),
        2,
        "nothing changed: nothing composed"
    );

    // Each input, however it changes, is picked up on the next pass: a
    // deployment, an unpublish (no deployment row), a pointer rewritten in
    // place, the road list.
    let changes: [&str; 4] = [
        "INSERT INTO content.active_pointers (pointer, entity_id, entity_type) VALUES ('5,5', 'bafy-b', 'scene')",
        "DELETE FROM content.active_pointers WHERE entity_id = 'bafy-b'",
        "UPDATE content.active_pointers SET pointer = '0,2' WHERE pointer = '0,1'",
        "DELETE FROM explore.road_positions WHERE position = '-150,62'",
    ];
    for (i, change) in changes.into_iter().enumerate() {
        let before = served_manifest(&app).await.0;
        sqlx::query(change).execute(&db.pool).await.unwrap();
        at += WATCH_INTERVAL;
        let report = watcher.tick(&node, &ctx, at).await.unwrap();
        assert_eq!(report.state, Outcome::Published, "{change}");
        assert_ne!(served_manifest(&app).await.0, before, "{change}");
        assert_eq!(watcher.computations(), 3 + 2 * i as u64, "{change}");
        assert_eq!(
            watcher.tick(&node, &ctx, at).await.unwrap().state,
            Outcome::Current
        );
    }
    let (_, occupied, roads, _) = served_manifest(&app).await;
    assert_eq!((occupied, roads), (vec!["0,0".into(), "0,2".into()], 9_433));

    // A row written by someone else is a changed input too.
    let computed = watcher.computations();
    sqlx::query("UPDATE explore.world_manifest SET blob_cid = 'bafy-elsewhere'")
        .execute(&db.pool)
        .await
        .unwrap();
    at += WATCH_INTERVAL;
    assert_eq!(
        watcher.tick(&node, &ctx, at).await.unwrap().state,
        Outcome::Published
    );
    assert_eq!(watcher.computations(), computed + 1);

    // Unchanged for the recompute interval, it is computed again anyway.
    let steady_at = at + WATCH_INTERVAL;
    watcher.tick(&node, &ctx, steady_at).await.unwrap();
    let computed = watcher.computations();
    watcher
        .tick(
            &node,
            &ctx,
            steady_at + RECOMPUTE_INTERVAL - Duration::from_secs(1),
        )
        .await
        .unwrap();
    assert_eq!(watcher.computations(), computed);
    let report = watcher
        .tick(&node, &ctx, steady_at + RECOMPUTE_INTERVAL)
        .await
        .unwrap();
    assert_eq!(report.state, Outcome::Current);
    assert_eq!(watcher.computations(), computed + 1);

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn a_held_world_manifest_shrink_over_an_unchanged_city_is_still_accepted_after_the_hold() {
    use world_manifest::native::{Outcome, RECOMPUTE_INTERVAL, WATCH_INTERVAL, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    // Shorter than the recompute interval, so a repeated pass could not
    // reach the end of the hold by recomputing.
    let hold = Duration::from_secs(120);
    assert!(hold < RECOMPUTE_INTERVAL);
    let mut settings = Settings::for_tests(Sources::defaults());
    settings.world_manifest_shrink_hold = hold;
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let mut watcher = Watcher::default();
    let t0 = std::time::Instant::now();
    for i in 0..10 {
        deploy_scene(&db.pool, &format!("bafy-{i}"), &[&format!("20,{}", 20 + i)]).await;
    }
    watcher.tick(&node, &ctx, t0).await.unwrap();
    watcher.tick(&node, &ctx, t0).await.unwrap();
    let etag_ten = served_manifest(&app).await.0;
    for i in 0..6 {
        unpublish_scene(&db.pool, &format!("bafy-{i}")).await;
    }

    // Nothing changes during the hold; every pass computes and counts.
    let mut at = t0;
    while at < t0 + hold {
        let computed = watcher.computations();
        let report = watcher.tick(&node, &ctx, at).await.unwrap();
        assert_eq!(report.state, Outcome::ShrinkHeld);
        assert_eq!(watcher.computations(), computed + 1);
        assert_eq!(served_manifest(&app).await.0, etag_ten);
        at += WATCH_INTERVAL;
    }
    let report = watcher.tick(&node, &ctx, t0 + hold).await.unwrap();
    assert_eq!(report.state, Outcome::Published);
    assert_eq!(served_manifest(&app).await.1.len(), 4);

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

/// Starts a pass while another writer holds the manifest row with another
/// blob id, waits until the pass's guarded `write` waits on that row, then
/// commits it: the write meets a row its snapshot never saw. Returns the
/// other blob id and the pass.
async fn a_pass_overtaken_at(
    node: &Shared,
    ctx: &crate::jobs::JobContext,
    write: &str,
) -> (String, anyhow::Result<world_manifest::native::Report>) {
    let other = br#"{"roads":[],"occupied":["40,40"],"empty":[]}"#;
    let cid = crate::auth::hash::hash_bytes_v1(other);
    node.content
        .storage
        .store(&cid, Bytes::from_static(other))
        .await
        .unwrap();
    let mut locker = node.pool.begin().await.unwrap();
    sqlx::query("UPDATE explore.world_manifest SET blob_cid = $1, occupied_count = 1 WHERE id = 1")
        .bind(&cid)
        .execute(&mut *locker)
        .await
        .unwrap();
    let pass = {
        let (node, ctx) = (node.clone(), ctx.clone());
        tokio::spawn(async move {
            world_manifest::native::Watcher::default()
                .tick(&node, &ctx, std::time::Instant::now())
                .await
        })
    };
    let pattern = format!("{write}%");
    let mut waiting = false;
    for _ in 0..600 {
        waiting = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND ltrim(query) LIKE $1)",
        )
        .bind(&pattern)
        .fetch_one(&node.pool)
        .await
        .unwrap();
        if waiting {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(waiting, "the pass's {write} waits on the row");
    locker.commit().await.unwrap();
    (cid, pass.await.unwrap())
}

#[tokio::test]
async fn a_world_manifest_pass_whose_row_changed_after_its_snapshot_is_overtaken() {
    use world_manifest::native::{Outcome, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let mut settings = Settings::for_tests(Sources::defaults());
    // The withdrawal below is not held back.
    settings.world_manifest_shrink_hold = Duration::ZERO;
    let node = node_at(settings, db.pool.clone(), &dir.0).await;
    let app = router(node.clone());
    let (jobs, ctx) = job_ctx().await;
    let now = std::time::Instant::now();
    deploy_scene(&db.pool, "bafy-a", &["0,0", "0,1"]).await;
    Watcher::default().tick(&node, &ctx, now).await.unwrap();

    // A replacement: the upsert is guarded on the row the snapshot saw.
    deploy_scene(&db.pool, "bafy-b", &["0,2"]).await;
    let (other, report) =
        a_pass_overtaken_at(&node, &ctx, "INSERT INTO explore.world_manifest").await;
    let report = report.unwrap();
    assert_eq!(report.state, Outcome::Overtaken);
    assert_eq!(manifest_row(&db.pool).await.unwrap().0, other);
    assert_eq!(served_manifest(&app).await.0, format!("\"{other}\""));

    // A withdrawal: the delete is guarded the same way.
    Watcher::default().tick(&node, &ctx, now).await.unwrap();
    let published = manifest_row(&db.pool).await.unwrap().0;
    assert_ne!(published, other);
    for entity in ["bafy-a", "bafy-b"] {
        unpublish_scene(&db.pool, entity).await;
    }
    let (other, report) =
        a_pass_overtaken_at(&node, &ctx, "DELETE FROM explore.world_manifest").await;
    let report = report.unwrap();
    assert_eq!(report.state, Outcome::Overtaken);
    assert_eq!(manifest_row(&db.pool).await.unwrap().0, other);
    assert_eq!(served_manifest(&app).await.0, format!("\"{other}\""));

    jobs.shutdown(Duration::from_secs(1)).await;
    db.teardown().await;
}

#[tokio::test]
async fn a_world_manifest_pass_that_lost_its_lease_writes_nothing_and_fails() {
    use world_manifest::native::{JOB, Watcher};
    let Some(db) = scratch_database().await else {
        return;
    };
    let dir = tmp_dir();
    let node = node_at(
        Settings::for_tests(Sources::defaults()),
        db.pool.clone(),
        &dir.0,
    )
    .await;
    let (leased, ctx) = leased_context(&db.pool, JOB).await;
    let now = std::time::Instant::now();
    deploy_scene(&db.pool, "bafy-a", &["0,0"]).await;
    Watcher::default().tick(&node, &ctx, now).await.unwrap();
    let held = manifest_row(&db.pool).await.unwrap();

    let marker = pass_row(&db.pool, world_manifest::native::MIRROR).await;
    let version = || {
        sqlx::query_scalar::<_, String>("SELECT xmin::text FROM explore.world_manifest")
            .fetch_one(&db.pool)
    };
    let baseline = version().await.unwrap();
    supersede(&db.pool, JOB).await;
    // A stale success cannot restamp this row or replace the marker.
    Watcher::default().tick(&node, &ctx, now).await.unwrap();
    assert_eq!(version().await.unwrap(), baseline);
    assert_eq!(
        pass_row(&db.pool, world_manifest::native::MIRROR).await,
        marker
    );

    deploy_scene(&db.pool, "bafy-b", &["0,1"]).await;
    let refused = Watcher::default().tick(&node, &ctx, now).await.unwrap_err();
    assert!(
        format!("{refused:#}").contains("was taken again"),
        "{refused:#}"
    );
    assert_eq!(manifest_row(&db.pool).await.unwrap(), held);

    assert_eq!(
        pass_row(&db.pool, world_manifest::native::MIRROR).await,
        marker
    );
    leased.shutdown(Duration::from_secs(2)).await;
    db.teardown().await;
}
