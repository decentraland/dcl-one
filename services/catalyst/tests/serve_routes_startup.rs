//! `catalyst serve` joins every area's routes into one table before it binds
//! its port, and axum refuses a path two areas register. This starts the
//! binary on the scratch database and waits for routes of several areas to
//! answer, so a collision fails here instead of when a node starts.
#![cfg(unix)]
use tokio::process::Command;

#[tokio::test]
async fn serve_joins_every_areas_routes_and_answers() {
    let Some(url) = catalyst::db::scratch::url().await else {
        return;
    };
    let root = std::env::temp_dir().join(format!("catalyst-serve-routes-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let log = root.join("serve.log");
    let dir = |name: &str| root.join(name).display().to_string();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_catalyst"));
    cmd.arg("serve")
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("NODE_POSTURE", "journey")
        .env("SERVE_STANDALONE", "true")
        .env("DATABASE_URL", &url)
        .env("PG_POOL_SIZE", "4")
        .env("HTTP_SERVER_HOST", "127.0.0.1")
        .env("SERVE_METRICS_BIND", "127.0.0.1:0")
        .env("STORAGE_ROOT_FOLDER", dir("content"))
        .env("AB_CDN_CACHE_DIR", dir("ab-cdn"))
        .env("PROFILE_IMAGES_CACHE_DIR", dir("profile-images"))
        .env("BVIMPOSTERS_STORE_ROOT", dir("imposters"))
        .env("SESSION_SECRET", "a".repeat(64))
        .env("ENCRYPTION_KEY", "b".repeat(64))
        .env("RUST_LOG", "info");
    let (mut child, base) =
        crate::serve::start(cmd, "every area", &log, crate::serve::free_port()).await;
    let client = reqwest::Client::new();
    for path in [
        "/builder-api/ping",
        "/builder-api/v1/info",
        "/v1/info",
        "/builder-api/v1/addresses",
        "/v1/addresses",
        "/shop-api/v1/campaign-collections?tag=x",
    ] {
        let response = client
            .get(format!("{base}{path}"))
            .send()
            .await
            .unwrap_or_else(|e| panic!("{path}: {e}\n{}", crate::serve::tail(&log)));
        assert_ne!(response.status(), 404, "{path}");
    }
    child.kill().await.unwrap();
    std::fs::remove_dir_all(&root).unwrap();
}
