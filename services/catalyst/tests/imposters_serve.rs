//! Imposter publications on real `catalyst serve` processes sharing one
//! `IMPOSTERS_DIR` and one database, with no upstream: tiles imported with
//! `catalyst bvimposters seed`, then tiles one process bakes (a fake
//! renderer) and another serves. An archive belongs to no realm, so every
//! realm a request names is answered from the same one.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use crate::serve::FleetDb;
use catalyst::explore::imposters::key::ImposterKey;
use catalyst::explore::imposters::zips;
use reqwest::StatusCode;
use tokio::process::{Child, Command};

/// The realm Genesis City clients name.
const MAIN_REALM: &str = "https://realm-provider.decentraland.org/main";

/// The key of the scene a test's small number stands for.
fn k(n: u64) -> u128 {
    dcl_imposter_tiles::scene_key(&format!("scene-{n}"))
}

/// The level-0 archive of `x`,`y` keyed by [`k`]`(n)`.
fn archive(x: i32, y: i32, n: u64) -> ImposterKey {
    ImposterKey::new(1, 0, x, y, k(n)).unwrap()
}

/// An archive's bytes as the engine writes them.
fn archive_bytes(key: &ImposterKey, fill: u8) -> Vec<u8> {
    let (x, y) = (key.tile.x, key.tile.y);
    let spec = dcl_imposter_tiles::Spec {
        version: key.version,
        imposters: Default::default(),
        crc: key.key,
        degraded: false,
    };
    zips::stored_zip_bytes(&[
        (
            format!("{x},{y}-spec.json"),
            serde_json::to_vec(&spec).unwrap(),
        ),
        (format!("{x},{y}.boimp"), vec![fill; 64]),
        (format!("{x},{y}-floor.boimp"), vec![fill; 32]),
    ])
    .unwrap()
}

/// Every file of the publications, relative to their root, leaving out the
/// store's own dot directories.
fn published_files(shared: &Path) -> Vec<String> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            if entry.path().is_dir() {
                walk(root, &entry.path(), out);
            } else {
                let rel = entry.path().strip_prefix(root).unwrap().to_path_buf();
                out.push(rel.to_string_lossy().into_owned());
            }
        }
    }
    let mut out = Vec::new();
    walk(shared, shared, &mut out);
    out.sort();
    out
}

struct Node {
    child: Child,
    url: String,
}

fn free_port() -> u16 {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
}

fn tail(log: &Path) -> String {
    let text = std::fs::read_to_string(log).unwrap_or_default();
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(20)..].join("\n")
}

/// A serve process over `shared`, its own state under `root/name`.
async fn start(
    db: &FleetDb,
    root: &Path,
    name: &str,
    shared: &Path,
    extra: &[(&str, String)],
) -> Node {
    let home = root.join(name);
    std::fs::create_dir_all(&home).unwrap();
    let port = free_port();
    crate::serve::provision_store(&home.join("content"));
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_catalyst"));
    cmd.arg("serve")
        .env_clear()
        .current_dir(&home)
        .env("DATABASE_URL", &db.url)
        .env("HTTP_SERVER_HOST", "127.0.0.1")
        .env("HTTP_SERVER_PORT", port.to_string())
        .env("SERVE_METRICS_BIND", "127.0.0.1:0")
        .env("FLEET_JOBS_ENABLED", "false")
        .env("LIVEKIT_ALLOW_DEV_CREDS", "true")
        .env("ENCRYPTION_KEY", "07".repeat(32))
        .env("SESSION_SECRET", uuid::Uuid::new_v4().simple().to_string())
        .env("SERVE_UNSYNCED", "true")
        .env("NATS_URL", &db.nats_url)
        .env("ARCHIPELAGO_CONTROL_V4_AUDIENCE", db.name())
        .env("FLEET_API_PROCESSES", "2")
        .env("JOB_LEASE_NAMESPACE", db.name())
        .env("AB_CDN_CACHE_DIR", home.join("cdn"))
        .env("STORAGE_ROOT_FOLDER", home.join("content"))
        .env("BVIMPOSTERS_STORE_ROOT", home.join("imposters"))
        .env("PROFILE_IMAGES_CACHE_DIR", home.join("profiles"))
        .env("IMPOSTERS_DIR", shared)
        .env("TEMP", &home)
        .env("TMP", &home)
        .env("TMPDIR", &home)
        .kill_on_drop(true)
        .stdout(Stdio::null())
        .stderr(std::fs::File::create(home.join("serve.log")).unwrap());
    for (key, value) in extra {
        cmd.env(key, value);
    }
    let mut child = cmd.spawn().unwrap();
    let url = format!("http://127.0.0.1:{port}");
    let client = client();
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            assert!(
                child.try_wait().unwrap().is_none(),
                "serve {name} exited during startup: {}",
                tail(&home.join("serve.log"))
            );
            if let Ok(resp) = client.get(format!("{url}/health")).send().await
                && resp.status() == StatusCode::OK
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("serve did not become healthy");
    Node { child, url }
}

/// A level-0 tile as the Explorer asks for it, naming `realm` in its query.
async fn get(
    node: &Node,
    realm: Option<&str>,
    file: &str,
) -> (StatusCode, Option<String>, Vec<u8>) {
    let query = realm.map_or(String::new(), |realm| {
        format!("?realm={}", urlencoding::encode(realm))
    });
    let resp = client()
        .get(format!(
            "{}/bvimposters/imposters/v1/0/{file}{query}",
            node.url
        ))
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let source = resp
        .headers()
        .get("x-bvi-source")
        .map(|v| v.to_str().unwrap().to_string());
    (status, source, resp.bytes().await.unwrap().to_vec())
}

/// An `impost --zip-output` tree of `archives` under `dir`.
fn zip_output(dir: &Path, archives: &[ImposterKey]) {
    let level = dir.join("imposters/v1/0");
    std::fs::create_dir_all(&level).unwrap();
    for key in archives {
        std::fs::write(level.join(key.zip_name()), archive_bytes(key, 7)).unwrap();
    }
}

fn fixture(name: &str) -> Option<PathBuf> {
    std::env::var("CATALYST_TEST_DATABASE_URL").ok()?;
    let root = std::env::temp_dir().join(format!("catalyst-{name}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("shared")).unwrap();
    Some(root)
}

/// Tiles imported with the seed command land under their keys and are
/// served by two processes whatever realm a request names, and by a process
/// that replaces one of them; another key of the tile is a 404.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn seeded_tiles_are_served_by_every_process_to_every_realm() {
    let Some(root) = fixture("imposters-serve-seed") else {
        return;
    };
    let Some(db) = FleetDb::new("imposters_serve_seed", 2).await else {
        return;
    };
    let shared = root.join("shared");
    let tiles = [archive(2, 4, 777), archive(6, 8, 555)];
    let output = root.join("zip-output");
    zip_output(&output, &tiles);
    let seeded = Command::new(env!("CARGO_BIN_EXE_catalyst"))
        .args(["bvimposters", "seed"])
        .arg(&output)
        .arg("--imposters-dir")
        .arg(&shared)
        .args(["--database-url", &db.url])
        .env_clear()
        .current_dir(&root)
        .output()
        .await
        .unwrap();
    assert!(
        seeded.status.success(),
        "seed failed: {}",
        String::from_utf8_lossy(&seeded.stderr)
    );
    assert!(
        String::from_utf8_lossy(&seeded.stdout).contains("imported 2 skipped 0 invalid 0"),
        "{}",
        String::from_utf8_lossy(&seeded.stdout)
    );
    assert_eq!(
        published_files(&shared),
        tiles.iter().map(ImposterKey::rel).collect::<Vec<_>>()
    );
    // The quarantine command works on the local store a publishing node lacks.
    let quarantine = Command::new(env!("CARGO_BIN_EXE_catalyst"))
        .args(["bvimposters", "quarantine", "--store-root"])
        .arg(root.join("no-store"))
        .env_clear()
        .env("IMPOSTERS_DIR", &shared)
        .current_dir(&root)
        .output()
        .await
        .unwrap();
    assert!(!quarantine.status.success());
    assert!(
        String::from_utf8_lossy(&quarantine.stderr).contains("IMPOSTERS_DIR"),
        "{}",
        String::from_utf8_lossy(&quarantine.stderr)
    );
    assert!(
        !root.join("no-store").exists(),
        "refused before the store opens"
    );

    let a = start(&db, &root, "a", &shared, &[]).await;
    let mut b = start(&db, &root, "b", &shared, &[]).await;
    let about = format!("{MAIN_REALM}/about");
    let realms = [
        Some(about.as_str()),
        Some("https://worlds.example.test/world/a.dcl.eth/about"),
        None,
    ];
    let mut served = std::collections::HashMap::new();
    for realm in realms {
        for node in [&a, &b] {
            for key in &tiles {
                let (status, source, body) = get(node, realm, &key.zip_name()).await;
                assert_eq!(
                    (status, source.as_deref()),
                    (StatusCode::OK, Some("published")),
                    "{realm:?}"
                );
                zips::verify_zip(&body, key).unwrap();
                assert_eq!(served.entry(key.key).or_insert_with(|| body.clone()), &body);
            }
        }
    }

    b.child.kill().await.unwrap();
    let c = start(&db, &root, "c", &shared, &[]).await;
    let (status, _, body) = get(&c, Some(&about), &tiles[0].zip_name()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(Some(&body), served.get(&tiles[0].key));
    for node in [&a, &c] {
        let (status, _, _) = get(node, Some(&about), &archive(2, 4, 778).zip_name()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "another key of the tile");
    }
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ops.file_publications WHERE namespace = 'imposters'",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!(rows, 2);
    drop((a, c));
    db.drop().await;
    let _ = std::fs::remove_dir_all(&root);
}

/// The process that holds the bake lease bakes a tile missed on the process
/// with no baker under a URL of a realm in its table, with the renderer (a
/// fake one writing a fixed zip) told to load that URL, the key asked for and
/// this node's store to download from, and publishes it under its key; then
/// both processes serve it to every realm. A miss naming a realm only by its
/// name, an unknown realm or none queues no bake.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tile_one_process_bakes_another_serves() {
    use std::os::unix::fs::PermissionsExt;
    let Some(root) = fixture("imposters-serve-bake") else {
        return;
    };
    let Some(db) = FleetDb::new("imposters_serve_bake", 2).await else {
        return;
    };
    let shared = root.join("shared");
    let bakes = root.join("bakes");
    std::fs::create_dir_all(&bakes).unwrap();

    // The realm requests name and the renderer loads: its about document and
    // its one scene are read.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server = format!("http://{}", listener.local_addr().unwrap());
    let about = serde_json::json!({ "content": { "publicUrl": server } });
    let scenes = serde_json::json!([{ "id": "scene-4242", "pointers": ["10,20"] }]);
    let realm = axum::Router::new()
        .route(
            "/about",
            axum::routing::get(async move || axum::Json(about)),
        )
        .route(
            "/entities/active/scenes",
            axum::routing::get(async move || axum::Json(scenes)),
        );
    tokio::spawn(async move { axum::serve(listener, realm).await });

    // What requests name the node by; never dialed.
    let public = "https://play.example.test";
    let key = archive(10, 20, 4242);
    let zip = archive_bytes(&key, 1);
    let fixture = root.join(key.zip_name());
    std::fs::write(&fixture, &zip).unwrap();
    let ran = root.join("ran");
    let bin = root.join("impost.sh");
    std::fs::write(
        &bin,
        format!(
            "#!/bin/sh\necho \"$@\" >> '{ran}'\nout=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--zip-output\" ]; then out=\"$2\"; fi\n  shift\ndone\nmkdir -p \"$out/imposters/v1/0\"\ncp '{fixture}' \"$out/imposters/v1/0/\"\n",
            ran = ran.display(),
            fixture = fixture.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    let baker = start(
        &db,
        &root,
        "baker",
        &shared,
        &[
            ("FLEET_JOBS_ENABLED", "true".into()),
            ("BVIMPOSTERS_BAKE_ENABLED", "true".into()),
            ("IMPOSTER_BAKES_DIR", bakes.display().to_string()),
            ("BVIMPOSTERS_BAKE_WRAPPER", "/bin/sh".into()),
            ("BVIMPOSTERS_IMPOST_BIN", bin.display().to_string()),
            ("PUBLIC_URL", public.into()),
        ],
    )
    .await;
    let reader = start(
        &db,
        &root,
        "reader",
        &shared,
        &[("BVIMPOSTERS_REALMS", format!("main={server}"))],
    )
    .await;
    let file = key.zip_name();
    for realm in [Some("main"), Some("https://unknown.example.test"), None] {
        for node in [&baker, &reader] {
            let (status, _, _) = get(node, realm, &file).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{realm:?}");
        }
    }
    let status: serde_json::Value = client()
        .get(format!("{}/bvimposters/status", baker.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        (&status["bake_queue"], &status["bake_inflight"]),
        (&serde_json::json!([]), &serde_json::Value::Null),
        "no miss of another realm queues a bake: {status}"
    );
    // Missed on the process without a baker: the queue is the database's.
    let asking = format!("{server}/about");
    let (status, _, _) = get(&reader, Some(&asking), &file).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a miss queues the bake");

    let served = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let (status, source, body) = get(&reader, Some(&asking), &file).await;
            if status == StatusCode::OK {
                assert_eq!(source.as_deref(), Some("published"));
                return body;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "the baked tile was never served; baker log:\n{}",
            tail(&root.join("baker/serve.log"))
        )
    });
    assert_eq!(served, zip);
    assert_eq!(published_files(&shared), [key.rel()]);
    for realm in [
        Some(asking.as_str()),
        Some("main"),
        Some("https://unknown.example.test"),
        None,
    ] {
        for node in [&baker, &reader] {
            let (status, _, body) = get(node, realm, &file).await;
            assert_eq!(status, StatusCode::OK, "{realm:?}");
            assert_eq!(body, zip);
        }
    }
    let runs = std::fs::read_to_string(&ran).unwrap();
    assert_eq!(runs.lines().count(), 1, "baked once");
    assert!(
        runs.contains(&format!("--server {server} ")),
        "the renderer loads the realm the request named: {runs}"
    );
    assert!(
        runs.contains(&format!("--expect-key {}", key.expect_arg())),
        "the renderer is told the key asked for: {runs}"
    );
    assert!(
        runs.contains(&format!("--imposter-source {public}/bvimposters")),
        "and downloads what this node holds: {runs}"
    );
    let (version, asked): (i16, String) = sqlx::query_as(
        "SELECT version, key FROM ops.imposter_bakes WHERE level = 0 AND x = 10 AND y = 20",
    )
    .fetch_one(&db.pool)
    .await
    .unwrap();
    assert_eq!((version, asked), (1, key.hex()));
    drop((baker, reader));
    db.drop().await;
    let _ = std::fs::remove_dir_all(&root);
}
