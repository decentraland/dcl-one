//! Two `catalyst serve` processes over one database and one shared store.
//! To exercise a deployment, set both CATALYST_TEST_STORAGE_A and CATALYST_TEST_STORAGE_B
//! to absolute paths to the same disposable parent through independent writable mounts.
//! Each test creates a fresh child through A. Process homes and upload spools stay local.
//! With neither variable set the two processes share a local temporary directory.
//!
//! The writer is the camera-reel upload. The collector's age floor is at least an hour, so a
//! freshly written blob never is a candidate; each race reuses blobs that are already aged and
//! unreferenced, so the upload and the collector meet on the same keys under the store lock.
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant, SystemTime},
};

use crate::serve::FleetDb;
use alloy::signers::local::PrivateKeySigner;
use bytes::Bytes;
use catalyst::{
    auth::hash_bytes_v1,
    shared::{signed_fetch::test_support::signed_headers_by, test_wait::HANG_GUARD},
};
use catalyst_storage::{Storage, StorageLayout};
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::process::{Child, Command};

use crate::serve::{self, free_port, tail};

const ADMIN_TOKEN: &str = "storage-two-processes-admin-token";
const UPLOAD_PATH: &str = "/camera-reel-service/api/images";
const HOLDER_ROOT: &str = "STORAGE_TWO_PROCESSES_HOLDER_ROOT";
const HOLDER_HASH: &str = "STORAGE_TWO_PROCESSES_HOLDER_HASH";
const HOLDER_OUT: &str = "STORAGE_TWO_PROCESSES_HOLDER_OUT";

struct Node {
    /// Killed on drop.
    child: Child,
    url: String,
}

/// A serve process whose content directory is `content`, shared with the other process.
async fn start(
    db: &FleetDb,
    root: &Path,
    name: &str,
    content: &Path,
    extra: &[(&str, &str)],
) -> Node {
    start_on(db, root, name, content, extra, free_port()).await
}

async fn start_on(
    db: &FleetDb,
    root: &Path,
    name: &str,
    content: &Path,
    extra: &[(&str, &str)],
    port: u16,
) -> Node {
    let home = root.join(name);
    std::fs::create_dir_all(&home).unwrap();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_catalyst"));
    cmd.arg("serve")
        .env_clear()
        .current_dir(&home)
        .env("DATABASE_URL", &db.url)
        .env("HTTP_SERVER_HOST", "127.0.0.1")
        .env("SERVE_METRICS_BIND", "127.0.0.1:0")
        .env("FLEET_JOBS_ENABLED", "false")
        .env("LIVEKIT_ALLOW_DEV_CREDS", "true")
        .env("ENCRYPTION_KEY", "07".repeat(32))
        .env("SESSION_SECRET", uuid::Uuid::new_v4().simple().to_string())
        .env("SERVE_UNSYNCED", "true")
        // These two isolated processes are authoritative for their signed deployments.
        .env("SYNC_SOURCE", "")
        .env("NATS_URL", &db.nats_url)
        .env("ARCHIPELAGO_CONTROL_V4_AUDIENCE", db.name())
        .env("FLEET_API_PROCESSES", "2")
        .env("JOB_LEASE_NAMESPACE", db.name())
        .env("AB_CDN_CACHE_DIR", home.join("cdn"))
        .env("STORAGE_ROOT_FOLDER", content)
        .env("STORAGE_SCRATCH_DIR", home.join("scratch"))
        // The longest setting: a slow disk passes, and a missing tree still fails at once.
        .env("STORAGE_PROBE_TIMEOUT_MS", "10000")
        .env("BVIMPOSTERS_STORE_ROOT", home.join("imposters"))
        .env("PROFILE_IMAGES_CACHE_DIR", home.join("profiles"))
        .env("CATALYRST_WORLDS_ADMIN_TOKEN", ADMIN_TOKEN)
        .env("IGNORE_BLOCKCHAIN_ACCESS_CHECKS", "true")
        .env("TEMP", &home)
        .env("TMP", &home)
        .env("TMPDIR", &home);
    for plane in ["CONTENT", "CREATE", "DATA", "SOCIAL", "WORLDS", "OPS"] {
        cmd.env(format!("{plane}_WRITES_ENABLED"), "true");
    }
    for (key, value) in extra {
        cmd.env(key, value);
    }
    let (child, url) = serve::start(cmd, name, &home.join("serve.log"), port).await;
    Node { child, url }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .unwrap()
}

struct ScratchRoot(PathBuf);

impl ScratchRoot {
    fn new(parent: &Path, tag: &str) -> Self {
        let path = parent.join(format!("{tag}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl std::ops::Deref for ScratchRoot {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for ScratchRoot {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0) {
            eprintln!("removing {}: {error}", self.0.display());
            assert!(std::thread::panicking(), "scratch cleanup failed");
        }
    }
}

struct Views {
    a: ScratchRoot,
    b: PathBuf,
}

fn mount_parents() -> Option<(PathBuf, PathBuf)> {
    let a = std::env::var_os("CATALYST_TEST_STORAGE_A").map(PathBuf::from);
    let b = std::env::var_os("CATALYST_TEST_STORAGE_B").map(PathBuf::from);
    match (a, b) {
        (None, None) => None,
        (Some(a), Some(b)) => {
            for path in [&a, &b] {
                assert!(
                    path.is_absolute() && path.is_dir(),
                    "expected an existing absolute directory: {}",
                    path.display()
                );
            }
            assert_ne!(
                a.canonicalize().unwrap(),
                b.canonicalize().unwrap(),
                "use two distinct mount paths"
            );
            Some((a, b))
        }
        _ => panic!("set both CATALYST_TEST_STORAGE_A and CATALYST_TEST_STORAGE_B"),
    }
}

async fn fixture(tag: &str) -> Option<(FleetDb, ScratchRoot, Views, Storage)> {
    let mounts = mount_parents();
    let Some(db) = FleetDb::new(tag, 4).await else {
        assert!(
            mounts.is_none(),
            "mount tests require CATALYST_TEST_DATABASE_URL and an isolated NATS broker"
        );
        assert_ne!(
            std::env::var("GITHUB_ACTIONS").as_deref(),
            Ok("true"),
            "set CATALYST_TEST_DATABASE_URL"
        );
        eprintln!("SKIP: two serve processes need CATALYST_TEST_DATABASE_URL");
        return None;
    };
    let root = ScratchRoot::new(&std::env::temp_dir(), tag);
    let (a, b) = mounts.unwrap_or_else(|| (std::env::temp_dir(), std::env::temp_dir()));
    let a = ScratchRoot::new(&a, tag);
    let b = b.join(a.file_name().unwrap());
    for tree in ["contents", "item-files", "evidence"] {
        std::fs::create_dir(a.join(tree)).unwrap();
        assert!(
            b.join(tree).is_dir(),
            "B cannot see the fresh {tree} directory created through A"
        );
    }
    let storage = Storage::open_with_probe_timeout(StorageLayout::legacy(&a), true, HANG_GUARD)
        .await
        .unwrap();
    Some((db, root, Views { a, b }, storage))
}

/// A metrics listener can take the selected port before serve binds its HTTP
/// listener. Its health check succeeds even though it has no upload route.
#[tokio::test]
async fn a_healthy_listener_on_the_chosen_port_cannot_satisfy_startup() {
    let Some((db, root, views, _)) = fixture("storage-port-race").await else {
        return;
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let metrics = tokio::spawn(async move {
        let app = axum::Router::new().route("/health", axum::routing::get(|| async { "OK" }));
        axum::serve(listener, app).await.unwrap();
    });
    let node = start_on(&db, &root, "a", &views.a, &[], addr.port()).await;
    assert_ne!(node.url, format!("http://{addr}"));
    upload(&node.url, &PrivateKeySigner::random(), &png(51, 14, 6)).await;
    drop(node);
    metrics.abort();
    db.drop().await;
}

fn png(width: u32, height: u32, seed: u8) -> Vec<u8> {
    let img = image::RgbaImage::from_fn(width, height, |x, y| {
        image::Rgba([
            u8::try_from(x % 256).unwrap().wrapping_mul(seed),
            u8::try_from(y % 256).unwrap(),
            seed,
            255,
        ])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(img)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

fn multipart(image: &[u8], owner: &str) -> (Vec<u8>, String) {
    let boundary = format!("----two-processes-{}", uuid::Uuid::new_v4().simple());
    let metadata = json!({
        "userName": "tester",
        "userAddress": owner,
        "dateTime": "1700000000",
        "realm": "main",
        "scene": { "name": "Genesis Plaza", "location": { "x": "0", "y": "0" } },
        "visiblePeople": [],
        "placeId": ""
    })
    .to_string();
    let mut body = Vec::new();
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"shot.png\"\r\nContent-Type: image/png\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(image);
    body.extend_from_slice(
        format!(
            "\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n{metadata}\r\n--{boundary}--\r\n"
        )
        .as_bytes(),
    );
    (body, format!("multipart/form-data; boundary={boundary}"))
}

async fn upload_once(base: &str, wallet: &PrivateKeySigner, image: &[u8]) -> reqwest::Response {
    let owner = format!("{:#x}", wallet.address());
    let timestamp = chrono::Utc::now().timestamp_millis().to_string();
    let headers = signed_headers_by(wallet, "post", UPLOAD_PATH, "{}", true, &timestamp).await;
    let (body, content_type) = multipart(image, &owner);
    client()
        .post(format!("{base}{UPLOAD_PATH}"))
        .headers(headers)
        .header("content-type", content_type)
        .body(body)
        .send()
        .await
        .unwrap()
}

/// One camera-reel upload, retried while it answers 503: the store lock busy past its wait, or a
/// storage check that did not pass, whose verdict later requests share for a moment.
async fn upload(base: &str, wallet: &PrivateKeySigner, image: &[u8]) -> Value {
    let started = Instant::now();
    loop {
        let resp = upload_once(base, wallet, image).await;
        let status = resp.status();
        let text = resp.text().await.unwrap();
        if status == StatusCode::SERVICE_UNAVAILABLE {
            assert!(
                started.elapsed() < HANG_GUARD,
                "the upload kept answering 503: {text}"
            );
            tokio::time::sleep(Duration::from_millis(250)).await;
            continue;
        }
        assert_eq!(status, StatusCode::OK, "{text}");
        return serde_json::from_str(&text).unwrap();
    }
}

/// `POST /worlds-content-server/gc` with `query`, retried while another run holds the run lock.
async fn gc(base: &str, query: &str) -> Value {
    for _ in 0..60 {
        let resp = client()
            .post(format!("{base}/worlds-content-server/gc{query}"))
            .bearer_auth(ADMIN_TOKEN)
            .send()
            .await
            .unwrap();
        let status = resp.status();
        let text = resp.text().await.unwrap();
        if status == StatusCode::SERVICE_UNAVAILABLE {
            tokio::time::sleep(Duration::from_millis(250)).await;
            continue;
        }
        assert_eq!(status, StatusCode::OK, "{text}");
        return serde_json::from_str(&text).unwrap();
    }
    panic!("/gc kept answering 503");
}

/// `catalyst storage gc` over the shared directory; its report is the last JSON line.
async fn gc_cli(db: &FleetDb, content: &Path, delete: bool) -> Value {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_catalyst"));
    cmd.args(["storage", "gc"])
        .env_clear()
        .env("DATABASE_URL", &db.url)
        .env("STORAGE_ROOT_FOLDER", content)
        .env("TMPDIR", std::env::temp_dir());
    if delete {
        cmd.arg("--delete");
    }
    let out = cmd.output().await.unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .unwrap_or_else(|| panic!("no report in {stdout}"));
    serde_json::from_str(line).unwrap()
}

/// Moves `path`'s modification time three days back, past any age floor.
fn age(path: &Path) {
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(3 * 86_400))
        .unwrap();
}

async fn aged_orphan(storage: &Storage, bytes: &[u8]) -> String {
    let hash = catalyst::auth::hash_bytes_v1(bytes);
    storage
        .store(&hash, Bytes::from(bytes.to_vec()))
        .await
        .unwrap();
    age(&storage.file_path(&hash).await.unwrap().unwrap());
    hash
}

async fn row_hashes(db: &FleetDb, id: &str) -> (String, String) {
    sqlx::query_as("SELECT image_hash, thumbnail_hash FROM camera_reel.images WHERE id = $1::uuid")
        .bind(id)
        .fetch_one(&db.pool)
        .await
        .unwrap()
}

/// Every key a committed camera-reel row names is stored.
async fn every_row_is_stored(db: &FleetDb, storage: &Storage) {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT image_hash, thumbnail_hash FROM camera_reel.images")
            .fetch_all(&db.pool)
            .await
            .unwrap();
    for (image, thumbnail) in rows {
        for hash in [image, thumbnail] {
            assert!(storage.exist(&hash).await.unwrap(), "{hash} is missing");
        }
    }
}

/// The fleet size alone must activate the storage check. Each process
/// receives the same pre-provisioned trees, even after a replacement.
async fn start_guarded(db: &FleetDb, root: &Path, name: &str, content: &Path) -> Node {
    start(
        db,
        root,
        name,
        content,
        &[(
            "STORAGE_REPORT_EVIDENCE_DIR",
            content.join("evidence").to_str().unwrap(),
        )],
    )
    .await
}

/// Read both objects through the public HTTP path and verify the bytes against the
/// committed hashes, including the thumbnail generated by the uploading process.
async fn check_photo(db: &FleetDb, node: &Node, receipt: &Value, original: &[u8]) {
    let id = receipt["image"]["id"].as_str().unwrap();
    let (image, thumbnail) = row_hashes(db, id).await;
    assert_eq!(image, catalyst::auth::hash_bytes_v1(original));
    for hash in [image, thumbnail] {
        let response = client()
            .get(format!("{}/camera-reel-service/api/files/{hash}", node.url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = response.bytes().await.unwrap();
        assert_eq!(catalyst::auth::hash_bytes_v1(&bytes), hash);
    }
}

/// Read once immediately after killing each writer. The local default shares
/// a page cache and cannot establish durability across host or power loss.
#[tokio::test]
async fn guarded_upload_failover_smoke_test() {
    let Some((db, root, views, _)) = fixture("storage-replacement").await else {
        return;
    };
    let mut writer = start_guarded(&db, &root, "writer", &views.a).await;
    let mut survivor = start_guarded(&db, &root, "survivor", &views.b).await;
    let wallet = PrivateKeySigner::random();
    let first = png(43, 27, 5);
    let receipt = upload(&writer.url, &wallet, &first).await;
    writer.child.kill().await.unwrap();
    check_photo(&db, &survivor, &receipt, &first).await;

    let mut replacement = start_guarded(&db, &root, "replacement", &views.a).await;
    wait_for_storage(&replacement, true).await;
    let second = png(41, 25, 7);
    let next = upload(&survivor.url, &wallet, &second).await;
    survivor.child.kill().await.unwrap();
    check_photo(&db, &replacement, &next, &second).await;
    check_photo(&db, &replacement, &receipt, &first).await;
    replacement.child.kill().await.unwrap();
    db.drop().await;
}

async fn partial_batch(node: &Node, id: &str, file: &[u8], expected: StatusCode) -> Value {
    let chain = serde_json::to_string(&crate::auth::signed_chain(id).await).unwrap();
    let boundary = format!("partial-{}", uuid::Uuid::new_v4());
    let mut body = Vec::new();
    for (name, value) in [("entityId", id), ("authChain", &chain), ("partial", "true")] {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }
    let hash = hash_bytes_v1(file);
    body.extend_from_slice(format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"{hash}\"; filename=\"{hash}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
    ).as_bytes());
    body.extend_from_slice(file);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let response = client()
        .post(format!("{}/content/entities?partial=true", node.url))
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .unwrap();
    let status = response.status();
    let text = response.text().await.unwrap();
    assert_eq!(status, expected, "{text}");
    serde_json::from_str(&text).unwrap()
}

/// Only the first process sees the manifest in its request body. Each later
/// batch must find the signed upload despite the private spools.
#[tokio::test]
async fn signed_partial_upload_alternates_replicas_and_survives_the_final_writer() {
    let Some((db, root, views, _)) = fixture("storage-partial").await else {
        return;
    };
    let mut a = start_guarded(&db, &root, "a", &views.a).await;
    let mut b = start_guarded(&db, &root, "b", &views.b).await;
    let main = b"export function main() {}";
    let data = b"shared scene data";
    let code_hash = hash_bytes_v1(main);
    let data_hash = hash_bytes_v1(data);
    let manifest = serde_json::to_vec(&json!({
        "version": "v3",
        "type": "scene",
        "pointers": ["41,27"],
        "timestamp": chrono::Utc::now().timestamp_millis(),
        "content": [
            { "file": "bin/index.js", "hash": code_hash },
            { "file": "data.bin", "hash": data_hash }
        ],
        "metadata": {
            "display": { "title": "Replica upload" },
            "main": "bin/index.js",
            "scene": { "base": "41,27", "parcels": ["41,27"] }
        }
    }))
    .unwrap();
    let id = hash_bytes_v1(&manifest);
    let first = partial_batch(&a, &id, &manifest, StatusCode::ACCEPTED).await;
    assert_eq!(first["missing"], json!([code_hash, data_hash]));
    let second = partial_batch(&b, &id, main, StatusCode::ACCEPTED).await;
    assert_eq!(second["missing"], json!([data_hash]));
    let receipt = partial_batch(&a, &id, data, StatusCode::OK).await;
    assert!(receipt["creationTimestamp"].is_number());
    a.child.kill().await.unwrap();
    for bytes in [data.as_slice(), main.as_slice(), manifest.as_slice()] {
        let hash = hash_bytes_v1(bytes);
        let response = client()
            .get(format!("{}/content/contents/{hash}", b.url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{hash}");
        assert_eq!(response.bytes().await.unwrap().as_ref(), bytes);
    }
    let replay = partial_batch(&b, &id, data, StatusCode::OK).await;
    assert_eq!(replay, receipt);
    b.child.kill().await.unwrap();
    db.drop().await;
}

/// An independent reader sees the original and thumbnail at different times.
/// A retry can find both files locally before the read view has caught up.
#[tokio::test]
async fn camera_upload_waits_for_matching_bytes_in_the_read_view() {
    let Some((db, root, views, storage)) = fixture("storage-lag").await else {
        return;
    };
    let replica = root.join("replica");
    serve::provision_store(&replica);
    let contents = replica.join("contents");
    let mut reader = start(
        &db,
        &root,
        "reader",
        &replica,
        &[(
            "STORAGE_CONTENT_READ_VIEWS",
            storage.root().to_str().unwrap(),
        )],
    )
    .await;
    let mut writer = start(
        &db,
        &root,
        "writer",
        &views.a,
        &[("STORAGE_CONTENT_READ_VIEWS", contents.to_str().unwrap())],
    )
    .await;
    let wallet = PrivateKeySigner::random();
    let image = png(57, 31, 13);
    let hash = catalyst::auth::hash_bytes_v1(&image);
    let original = catalyst_storage::resolve_file_path(&contents, &hash).unwrap();
    let blocked = || async {
        let response = upload_once(&writer.url, &wallet, &image).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()["retry-after"], "5");
        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM camera_reel.images")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(rows, 0, "a lagging reader must prevent publication");
    };

    blocked().await;
    std::fs::create_dir_all(original.parent().unwrap()).unwrap();
    std::fs::copy(storage.file_path(&hash).await.unwrap().unwrap(), &original).unwrap();
    blocked().await;

    let mut files = storage.all_file_ids(None);
    let mut copied = 0;
    while let Some(id) = files.next().await.unwrap() {
        if id != hash {
            let thumb = catalyst_storage::resolve_file_path(&contents, &id).unwrap();
            std::fs::create_dir_all(thumb.parent().unwrap()).unwrap();
            std::fs::copy(storage.file_path(&id).await.unwrap().unwrap(), &thumb).unwrap();
            copied += 1;
        }
    }
    assert_eq!(copied, 1, "the writer also stored the thumbnail");
    let mut stale = image.clone();
    stale[0] ^= 1;
    std::fs::write(&original, stale).unwrap();
    blocked().await;

    std::fs::write(&original, &image).unwrap();
    let response = upload_once(&writer.url, &wallet, &image).await;
    assert_eq!(response.status(), StatusCode::OK);
    let receipt = response.json().await.unwrap();
    check_photo(&db, &writer, &receipt, &image).await;
    writer.child.kill().await.unwrap();
    check_photo(&db, &reader, &receipt, &image).await;
    // The survivor must enforce the same publication policy in reverse.
    // A duplicate upload cannot acknowledge an absent thumbnail on A.
    let (_, thumb) = row_hashes(&db, receipt["image"]["id"].as_str().unwrap()).await;
    let path = storage.file_path(&thumb).await.unwrap().unwrap();
    let hidden = path.with_extension("offline");
    std::fs::rename(&path, &hidden).unwrap();
    let refused = upload_once(&reader.url, &wallet, &image).await;
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    std::fs::rename(&hidden, &path).unwrap();
    age(&original);
    let report = gc(&reader.url, "").await;
    assert_eq!(report["failed"], 0);
    check_photo(&db, &reader, &receipt, &image).await;
    let accepted = upload_once(&reader.url, &wallet, &image).await;
    assert_eq!(accepted.status(), StatusCode::OK);
    reader.child.kill().await.unwrap();
    db.drop().await;
}

async fn wait_for_storage(node: &Node, available: bool) {
    let http = client();
    let expected = if available {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let verdict = if available { "pass" } else { "fail" };
    tokio::time::timeout(HANG_GUARD, async {
        loop {
            let health = http
                .get(format!("{}/health", node.url))
                .send()
                .await
                .unwrap();
            let code = health.status();
            let report: Value = health.json().await.unwrap();
            let ready = http
                .get(format!("{}/health/ready", node.url))
                .send()
                .await
                .unwrap();
            if report["details"]["storage"]["status"] == verdict
                && ready.status() == expected
                && code == expected
            {
                assert_eq!(report["details"]["storage"]["required"], true);
                assert_eq!(ready.headers()["x-catalyst-core-ready"], "1");
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("storage readiness did not converge");
    assert_eq!(
        http.get(format!("{}/health/storage", node.url))
            .send()
            .await
            .unwrap()
            .status(),
        expected
    );
    assert_eq!(
        http.get(format!("{}/health/live", node.url))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
}

/// Move away each required tree while both listeners keep running. No
/// writer may silently create a private replacement under the vacated path.
#[tokio::test]
async fn running_replicas_withdraw_and_recover_when_each_required_tree_returns() {
    let Some((db, root, views, _)) = fixture("storage-recovery").await else {
        return;
    };
    let mut a = start_guarded(&db, &root, "a", &views.a).await;
    let mut b = start_guarded(&db, &root, "b", &views.b).await;
    let wallet = PrivateKeySigner::random();
    let first = png(40, 24, 9);
    let receipt = upload(&a.url, &wallet, &first).await;
    tokio::join!(wait_for_storage(&a, true), wait_for_storage(&b, true));
    let offline = views.a.join("offline");
    let second = png(42, 26, 11);
    for tree in ["contents", "item-files", "evidence"] {
        let path = views.a.join(tree);
        std::fs::rename(&path, &offline).unwrap();
        tokio::join!(wait_for_storage(&a, false), wait_for_storage(&b, false));

        for node in [&a, &b] {
            let response = upload_once(&node.url, &wallet, &second).await;
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            let gc = client()
                .post(format!("{}/worlds-content-server/gc", node.url))
                .bearer_auth(ADMIN_TOKEN)
                .send()
                .await
                .unwrap();
            assert_eq!(gc.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert!(gc.headers().contains_key("retry-after"));
            assert!(!path.try_exists().unwrap());
        }
        let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM camera_reel.images")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(rows, 1, "a failed upload must not commit metadata");

        std::fs::rename(&offline, &path).unwrap();
        tokio::join!(wait_for_storage(&a, true), wait_for_storage(&b, true));
        check_photo(&db, &b, &receipt, &first).await;
    }
    let next = upload(&b.url, &wallet, &second).await;
    check_photo(&db, &a, &next, &second).await;
    a.child.kill().await.unwrap();
    b.child.kill().await.unwrap();
    db.drop().await;
}

/// Remove only A's local path to the store, leaving the actual mounts untouched.
#[cfg(unix)]
#[tokio::test]
async fn losing_one_mount_path_withdraws_only_its_replica() {
    let Some((db, root, views, _)) = fixture("storage-one-path").await else {
        return;
    };
    let alias = root.join("a-mount");
    std::os::unix::fs::symlink(&views.a.0, &alias).unwrap();
    let mut a = start_guarded(&db, &root, "a", &alias).await;
    let mut b = start_guarded(&db, &root, "b", &views.b).await;
    tokio::join!(wait_for_storage(&a, true), wait_for_storage(&b, true));
    let wallet = PrivateKeySigner::random();
    let first = png(44, 24, 9);
    let receipt = upload(&a.url, &wallet, &first).await;
    std::fs::remove_file(&alias).unwrap();
    wait_for_storage(&a, false).await;
    wait_for_storage(&b, true).await;
    check_photo(&db, &b, &receipt, &first).await;

    let second = png(45, 26, 11);
    let refused = upload_once(&a.url, &wallet, &second).await;
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(!alias.try_exists().unwrap());
    let next = upload(&b.url, &wallet, &second).await;
    wait_for_storage(&b, true).await;
    std::os::unix::fs::symlink(&views.a.0, &alias).unwrap();
    wait_for_storage(&a, true).await;
    check_photo(&db, &a, &next, &second).await;
    a.child.kill().await.unwrap();
    b.child.kill().await.unwrap();
    db.drop().await;
}

/// Uploads on A race destructive collections on B over keys that are aged and unreferenced
/// when each round starts: every committed row keeps its blobs, an aged referenced blob stays
/// and an aged orphan goes.
#[tokio::test]
async fn gc_on_one_process_keeps_what_the_other_uploads() {
    let Some((db, root, views, storage)) = fixture("storage-two-gc-race").await else {
        return;
    };
    let a = start(&db, &root, "a", &views.a, &[]).await;
    let b = start(&db, &root, "b", &views.b, &[]).await;
    let wallet = PrivateKeySigner::random();

    let kept = upload(&a.url, &wallet, &png(21, 11, 3)).await;
    let (kept_image, kept_thumbnail) = row_hashes(&db, kept["image"]["id"].as_str().unwrap()).await;
    for hash in [&kept_image, &kept_thumbnail] {
        age(&storage.file_path(hash).await.unwrap().unwrap());
    }

    for round in 0..6u8 {
        let bytes = png(22 + u32::from(round), 11, 40 + round);
        let first = upload(&a.url, &wallet, &bytes).await;
        let id = first["image"]["id"].as_str().unwrap().to_owned();
        let (image, thumbnail) = row_hashes(&db, &id).await;
        // By SQL: the API's delete would withhold the bytes.
        sqlx::query("DELETE FROM camera_reel.images WHERE id = $1::uuid")
            .bind(&id)
            .execute(&db.pool)
            .await
            .unwrap();
        for hash in [&image, &thumbnail] {
            age(&storage.file_path(hash).await.unwrap().unwrap());
        }
        let orphan = aged_orphan(&storage, format!("orphan of round {round}").as_bytes()).await;

        let (again, report) = tokio::join!(upload(&a.url, &wallet, &bytes), gc(&b.url, ""));
        assert_eq!(report["dryRun"], false);
        assert_eq!(report["failed"], 0, "{report}");
        let (image_again, thumbnail_again) =
            row_hashes(&db, again["image"]["id"].as_str().unwrap()).await;
        assert_eq!((&image_again, &thumbnail_again), (&image, &thumbnail));
        for hash in [&image, &thumbnail] {
            assert!(
                storage.exist(hash).await.unwrap(),
                "round {round}: the re-uploaded {hash} survives ({report})"
            );
        }
        assert!(
            !storage.exist(&orphan).await.unwrap(),
            "round {round}: the orphan goes"
        );
        for hash in [&kept_image, &kept_thumbnail] {
            assert!(
                storage.exist(hash).await.unwrap(),
                "the referenced blob stays"
            );
        }
        every_row_is_stored(&db, &storage).await;
    }
    drop((a, b));
    db.drop().await;
}

/// Camera-reel uploads on both processes while each runs destructive collections: every row
/// that commits names stored blobs.
#[tokio::test]
async fn uploads_on_both_processes_survive_collections_on_both() {
    let Some((db, root, views, storage)) = fixture("storage-two-gc-burst").await else {
        return;
    };
    let a = start(&db, &root, "a", &views.a, &[]).await;
    let b = start(&db, &root, "b", &views.b, &[]).await;
    let wallets = [PrivateKeySigner::random(), PrivateKeySigner::random()];
    upload(&a.url, &wallets[0], &png(30, 12, 9)).await;

    let images: Vec<Vec<u8>> = (0..8u8)
        .map(|i| png(31 + u32::from(i), 12, 90 + i))
        .collect();
    // Aged and unreferenced before the burst, so the collections see them as candidates.
    for bytes in &images {
        let first = upload(&a.url, &wallets[1], bytes).await;
        sqlx::query("DELETE FROM camera_reel.images WHERE id = $1::uuid")
            .bind(first["image"]["id"].as_str().unwrap())
            .execute(&db.pool)
            .await
            .unwrap();
    }
    let mut ids = storage.all_file_ids(None);
    while let Some(id) = ids.next().await.unwrap() {
        age(&storage.file_path(&id).await.unwrap().unwrap());
    }

    let nodes = [a.url.as_str(), b.url.as_str()];
    let uploads = futures::future::join_all(
        images
            .iter()
            .enumerate()
            .map(|(i, bytes)| upload(nodes[i % 2], &wallets[i % 2], bytes)),
    );
    let collections = futures::future::join_all((0..4).map(|i| gc(nodes[(i + 1) % 2], "")));
    let (uploaded, reports) = tokio::join!(uploads, collections);
    assert_eq!(uploaded.len(), images.len());
    for report in &reports {
        assert_eq!(report["failed"], 0, "{report}");
    }
    every_row_is_stored(&db, &storage).await;
    drop((a, b));
    db.drop().await;
}

/// `catalyst storage gc` is a dry run unless `--delete`; `POST /gc` deletes unless
/// `dry_run=true`.
#[tokio::test]
async fn gc_dry_run_defaults_of_the_cli_and_the_endpoint() {
    let Some((db, root, views, storage)) = fixture("storage-two-gc-dry").await else {
        return;
    };
    let a = start(&db, &root, "a", &views.a, &[]).await;
    // A reference, so the collector does not refuse an empty reference set.
    upload(&a.url, &PrivateKeySigner::random(), &png(40, 13, 7)).await;
    let orphan = aged_orphan(&storage, b"the dry-run orphan").await;

    let cli = gc_cli(&db, &views.b, false).await;
    assert_eq!(cli["dryRun"], true, "{cli}");
    assert_eq!(
        (cli["candidates"].as_u64(), cli["removed"].as_u64()),
        (Some(1), Some(0))
    );
    assert!(storage.exist(&orphan).await.unwrap());

    let dry = gc(&a.url, "?dry_run=true").await;
    assert_eq!(dry["dryRun"], true, "{dry}");
    assert_eq!(
        (dry["candidates"].as_u64(), dry["removed"].as_u64()),
        (Some(1), Some(0))
    );
    assert!(storage.exist(&orphan).await.unwrap());

    let default = gc(&a.url, "").await;
    assert_eq!(
        default["dryRun"], false,
        "destructive by default: {default}"
    );
    assert_eq!(default["removed"].as_u64(), Some(1));
    assert!(!storage.exist(&orphan).await.unwrap());

    let second = aged_orphan(&storage, b"the second orphan").await;
    let deleting = gc_cli(&db, &views.b, true).await;
    assert_eq!(deleting["dryRun"], false, "{deleting}");
    assert_eq!(deleting["removed"].as_u64(), Some(1));
    assert!(!storage.exist(&second).await.unwrap());
    drop(a);
    db.drop().await;
}

/// Spawns this test binary as a process that claims a staging name for `hash` and holds it
/// until killed. Answers the process and its staging and owner paths.
async fn hold_staging(content: &Path, hash: &str, scratch: &Path) -> (Child, PathBuf, PathBuf) {
    let out = scratch.join(format!("holder-{}", uuid::Uuid::new_v4().simple()));
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "storage_two_processes::staging_claim_holder",
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(HOLDER_ROOT, content)
        .env(HOLDER_HASH, hash)
        .env(HOLDER_OUT, &out)
        .kill_on_drop(true)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let staging = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(path) = std::fs::read_to_string(&out)
                && !path.is_empty()
            {
                return PathBuf::from(path);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the holder never claimed its staging name");
    let owner = staging.with_extension("own");
    assert!(staging.exists() && owner.exists());
    age(&staging);
    age(&owner);
    (child, staging, owner)
}

/// Run by [`hold_staging`] in its own process, never directly.
#[tokio::test]
#[ignore = "a helper process of the staging sweep test"]
async fn staging_claim_holder() {
    let (Ok(root), Ok(hash), Ok(out)) = (
        std::env::var(HOLDER_ROOT),
        std::env::var(HOLDER_HASH),
        std::env::var(HOLDER_OUT),
    ) else {
        return;
    };
    let storage = Storage::from_config(Path::new(&root)).await.unwrap();
    let target = catalyst_storage::resolve_file_path(storage.root(), &hash).unwrap();
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    let staging = storage.staging_path(&target, "content");
    let (mut file, guard) = catalyst_storage::create_staging_file(staging)
        .await
        .unwrap();
    tokio::io::AsyncWriteExt::write_all(&mut file, b"half written")
        .await
        .unwrap();
    std::fs::write(&out, guard.path().to_string_lossy().as_bytes()).unwrap();
    loop {
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

/// The leased staging sweep of a serve process removes a staging file whose writer died, and
/// keeps one another live process holds, however old. Once that writer dies too, a sweep from
/// a third process takes it.
#[tokio::test]
async fn the_staging_sweep_of_one_process_keeps_the_live_staging_of_another() {
    let Some((db, root, views, storage)) = fixture("storage-two-staging").await else {
        return;
    };
    let live_hash = catalyst::auth::hash_bytes_v1(b"live staging");
    let dead_hash = catalyst::auth::hash_bytes_v1(b"dead staging");
    let (mut live, live_staging, live_owner) = hold_staging(&views.a, &live_hash, &root).await;
    let (mut dead, dead_staging, dead_owner) = hold_staging(&views.a, &dead_hash, &root).await;
    dead.kill().await.unwrap();
    dead.wait().await.unwrap();

    // The sweep job is leased; a process that runs fleet jobs takes its first pass at startup.
    let mut b = start(&db, &root, "b", &views.b, &[("FLEET_JOBS_ENABLED", "true")]).await;
    // The whole pass, not only the dead writer's shard: the job logs its first pass.
    let log = root.join("b/serve.log");
    let passed = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let text = std::fs::read_to_string(&log).unwrap_or_default();
            if text.lines().any(|line| {
                line.contains("first pass done")
                    && line.contains(catalyst_storage::STAGING_SWEEP_JOB)
            }) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    assert!(
        passed.is_ok(),
        "the serve sweep never finished a pass: {}",
        tail(&log)
    );
    assert!(
        !dead_owner.exists() && !dead_staging.exists(),
        "the serve sweep left the dead writer's staging"
    );
    assert!(live_staging.exists(), "the live writer's staging stays");
    assert!(live_owner.exists());
    // Gone before the live writer dies, so only the sweep below can take its staging.
    b.child.kill().await.unwrap();
    b.child.wait().await.unwrap();

    live.kill().await.unwrap();
    live.wait().await.unwrap();
    assert_eq!(storage.sweep_stale_staging().await, 1);
    assert!(!live_staging.exists() && !live_owner.exists());
    db.drop().await;
}

/// A handoff pin taken by A for an `X-Accel-Redirect` answer keeps an aged orphan from B's
/// collection until the pin expires.
#[tokio::test]
async fn a_handoff_pin_on_one_process_holds_off_collection_on_the_other() {
    let Some((db, root, views, storage)) = fixture("storage-two-pins").await else {
        return;
    };
    let a = start(
        &db,
        &root,
        "a",
        &views.a,
        &[("STORAGE_X_ACCEL_BASE", "/x-accel/")],
    )
    .await;
    let b = start(&db, &root, "b", &views.b, &[]).await;
    upload(&a.url, &PrivateKeySigner::random(), &png(50, 14, 5)).await;
    let pinned = aged_orphan(&storage, b"a pinned orphan").await;

    let resp = client()
        .get(format!("{}/content/contents/{pinned}", a.url))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(
        resp.headers().get("x-accel-redirect").is_some(),
        "{:?}",
        resp.headers()
    );
    let pins: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ops.blob_handoff_pins WHERE cid = $1 AND expires_at > timezone('UTC', now())",
    )
    .bind(&pinned)
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(pins, 1);

    let held = gc(&b.url, "").await;
    assert_eq!(held["removed"].as_u64(), Some(0), "{held}");
    assert!(storage.exist(&pinned).await.unwrap(), "the pin keeps it");

    sqlx::query(
        "UPDATE ops.blob_handoff_pins SET expires_at = timezone('UTC', now()) - interval '1 hour'
         WHERE cid = $1",
    )
    .bind(&pinned)
    .execute(&db.pool)
    .await
    .unwrap();
    let taken = gc(&b.url, "").await;
    assert_eq!(taken["removed"].as_u64(), Some(1), "{taken}");
    assert!(!storage.exist(&pinned).await.unwrap());
    drop((a, b));
    db.drop().await;
}

async fn resume_interrupted_download(a: &mut Node, b: &Node, hash: &str, blob: &[u8]) {
    let http = client();
    let mut response = http
        .get(format!("{}/content/contents/{hash}", a.url))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let prefix = response.chunk().await.unwrap().unwrap();
    let offset = prefix.len();
    assert!(offset > 0 && offset < blob.len());
    assert!(prefix.as_ref() == &blob[..offset]);
    a.child.kill().await.unwrap();
    assert!(
        response.bytes().await.is_err(),
        "the initial download must be interrupted"
    );

    let mut resumed = http
        .get(format!("{}/content/contents/{hash}", b.url))
        .header("range", format!("bytes={offset}-"))
        .send()
        .await
        .unwrap();
    assert_eq!(resumed.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        resumed.headers()["content-range"],
        format!("bytes {offset}-{}/{}", blob.len() - 1, blob.len())
    );
    let mut remaining = &blob[offset..];
    while let Some(chunk) = resumed.chunk().await.unwrap() {
        remaining = remaining
            .strip_prefix(chunk.as_ref())
            .expect("range bytes changed after failover");
    }
    assert!(remaining.is_empty(), "the resumed body was truncated");
}

/// A slow download from A, which streams the file itself, while B collects: the stream pin A
/// holds for the body keeps an aged orphan through B's collection, the client reads every
/// byte, and once the body has ended and its row expired B takes the file.
#[tokio::test]
async fn a_download_on_one_process_outlives_a_collection_on_the_other() {
    let Some((db, root, views, storage)) = fixture("storage-two-stream").await else {
        return;
    };
    let mut a = start(&db, &root, "a", &views.a, &[]).await;
    let b = start(&db, &root, "b", &views.b, &[]).await;
    upload(&a.url, &PrivateKeySigner::random(), &png(51, 14, 6)).await;
    // Far past what the sockets between A and the client buffer, so A still holds the body.
    let mut blob = format!("a streamed orphan {}", uuid::Uuid::new_v4()).into_bytes();
    blob.resize(48 * 1024 * 1024, 11);
    let streamed = aged_orphan(&storage, &blob).await;
    let live_pins = || async {
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM ops.blob_handoff_pins \
             WHERE namespace = 'content' AND cid = $1 AND expires_at > timezone('UTC', now())",
        )
        .bind(&streamed)
        .fetch_one(&db.pool)
        .await
        .unwrap()
    };

    let mut resp = client()
        .get(format!("{}/content/contents/{streamed}", a.url))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp.headers().get("x-accel-redirect").is_none());
    let mut read = resp.chunk().await.unwrap().unwrap().to_vec();
    assert_eq!(live_pins().await, 1, "the body is streamed under a pin");

    let held = gc(&b.url, "").await;
    assert_eq!(
        (held["candidates"].as_u64(), held["removed"].as_u64()),
        (Some(1), Some(0)),
        "{held}"
    );
    assert!(storage.exist(&streamed).await.unwrap(), "the pin keeps it");

    while let Some(chunk) = resp.chunk().await.unwrap() {
        read.extend_from_slice(&chunk);
    }
    assert!(read == blob, "the whole body, {} bytes", read.len());
    drop(read);
    resume_interrupted_download(&mut a, &b, &streamed, &blob).await;

    sqlx::query(
        "UPDATE ops.blob_handoff_pins SET expires_at = timezone('UTC', now()) - interval '1 hour'
         WHERE cid = $1",
    )
    .bind(&streamed)
    .execute(&db.pool)
    .await
    .unwrap();
    let taken = gc(&b.url, "").await;
    assert_eq!(taken["removed"].as_u64(), Some(1), "{taken}");
    assert!(!storage.exist(&streamed).await.unwrap());
    drop((a, b));
    db.drop().await;
}
