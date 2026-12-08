//! Place catalogue rebuilds on demand. A request is durable intent any
//! process accepts; the process holding the `places-derive` lease runs it
//! (`explore::places::derive_control`). An answer acknowledges the request,
//! and the status read shows when a pass completed it.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use serde::Deserialize;
use serde_json::{Value, json};

use super::SharedState;
use super::api::{AdminEnvelope, control_error, edit_audited, ops_refused};
use super::auth::AdminSession;
use crate::comms::world_identity::WorldName;
use crate::explore::places::derive;
use crate::explore::places::derive_control::{self, RebuildIntent, WorldRebuild};

/// `GET` reads the requests; `POST` asks for a full pass.
pub const REBUILD_PATH: &str = "/admin/api/places/rebuild";
pub const REBUILD_WORLD_PATH: &str = "/admin/api/places/rebuild-world";

const DOMAIN: &str = "explore";
const UNAVAILABLE: &str = "place-rebuild-control-unavailable";

fn report(intent: &RebuildIntent) -> Value {
    json!({
        "requestedGeneration": intent.requested_generation,
        "completedGeneration": intent.completed_generation,
        "requestedAt": intent.requested_at,
        "completedAt": intent.completed_at,
        "pending": intent.pending(),
        "worker": derive::JOB_NAME,
    })
}

/// `GET /admin/api/places/rebuild`: the requested and completed generations
/// and the worlds still queued (a read: open with writes off). The row does
/// not say why a request is pending: `/admin/api/jobs` shows the
/// leaseholder's report of a request that waits after a failed pass.
pub async fn status(_session: AdminSession, State(state): State<SharedState>) -> Response {
    let read = async {
        let intent = derive_control::read(&state.pool).await?;
        let queued_worlds = derive_control::queued_worlds(&state.pool).await?;
        Ok::<_, sqlx::Error>((intent, queued_worlds))
    };
    match read.await {
        Ok((intent, queued_worlds)) => {
            let mut body = report(&intent);
            body["queuedWorlds"] = json!(queued_worlds);
            AdminEnvelope::success(body)
        }
        Err(error) => AdminEnvelope::error(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": UNAVAILABLE, "message": error.to_string() }),
        ),
    }
}

/// `POST /admin/api/places/rebuild`: asks for a full derive pass now, the
/// pass the job runs on its interval. After a failed pass the request waits
/// for the job's own retry instead.
pub async fn rebuild(session: AdminSession, State(state): State<SharedState>) -> Response {
    if let Some(refused) = ops_refused(state.settings.writes_enabled) {
        return refused;
    }
    let outcome = edit_audited(&state, &session, DOMAIN, "places.rebuild", None, |conn| {
        Box::pin(async move {
            let intent = derive_control::request(conn).await?;
            let detail = json!({ "requestedGeneration": intent.requested_generation });
            Ok((intent, detail))
        })
    })
    .await;
    match outcome {
        Ok(intent) => {
            let mut body = report(&intent);
            body["rebuild"] = json!("queued");
            body["scope"] = json!("catalogue");
            body["statusPath"] = json!(REBUILD_PATH);
            AdminEnvelope::success(body)
        }
        Err(error) => control_error(UNAVAILABLE, error, REBUILD_PATH),
    }
}

#[derive(Deserialize)]
pub struct WorldReq {
    #[serde(default, alias = "worldName")]
    pub world_name: String,
}

/// `POST /admin/api/places/rebuild-world`: queues one world this node
/// publishes for the refresh a committed Worlds edit asks for. A world this
/// node only mirrors, or does not know, is refused and nothing is queued: the
/// queue rebuilds a listing from this node's own world and scene rows.
pub async fn rebuild_world(
    session: AdminSession,
    State(state): State<SharedState>,
    Json(req): Json<WorldReq>,
) -> Response {
    if let Some(refused) = ops_refused(state.settings.writes_enabled) {
        return refused;
    }
    let Ok(world) = WorldName::parse(&req.world_name) else {
        return AdminEnvelope::error(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid-world-name" }),
        );
    };
    let name = world.key().to_string();
    let outcome = edit_audited(
        &state,
        &session,
        DOMAIN,
        "places.rebuild.world",
        Some(world.key()),
        move |conn| {
            Box::pin(async move {
                let found = derive_control::request_world(conn, &name).await?;
                let (outcome, result) = match &found {
                    WorldRebuild::Queued => ("queued", "ok"),
                    WorldRebuild::Mirrored(_) => ("mirrored", "refused"),
                    WorldRebuild::Unknown => ("unknown", "not-found"),
                };
                let detail = json!({ "world": name, "outcome": outcome });
                Ok((found, (detail, result)))
            })
        },
    )
    .await;
    let world = world.key();
    match outcome {
        Ok(WorldRebuild::Queued) => AdminEnvelope::success(json!({
            "rebuild": "queued", "scope": "world", "world": world,
            "covers": "worlds-this-node-publishes",
            "worker": derive::JOB_NAME, "statusPath": REBUILD_PATH,
        })),
        Ok(WorldRebuild::Mirrored(source)) => AdminEnvelope::error(
            StatusCode::CONFLICT,
            json!({
                "error": "world-not-published-here", "world": world, "mirrorSource": source,
                "message": "This node mirrors the world, so its listing comes from the places mirror. A world rebuild covers the worlds this node publishes.",
            }),
        ),
        Ok(WorldRebuild::Unknown) => AdminEnvelope::error(
            StatusCode::NOT_FOUND,
            json!({
                "error": "world-not-found", "world": world,
                "message": "This node holds no world of that name. A world rebuild covers the worlds this node publishes.",
            }),
        ),
        Err(error) => control_error(UNAVAILABLE, error, REBUILD_PATH),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::explore::places::derive::DeriveScope;
    use crate::jobs::Jobs;
    use crate::ops::admin::router;
    use crate::ops::admin::tests::{admin_state, audit_rows, lazy_pool, minted_cookie, send};
    use axum::Router;
    use sqlx::PgPool;
    use std::time::Duration;

    const ADMIN: &str = "0x00000000000000000000000000000000000000aa";
    const STRANGER: &str = "0x00000000000000000000000000000000000000bb";

    /// The console of one process: its router, an operator's cookie and the
    /// cookie of a wallet outside the allowlist.
    async fn console(pool: PgPool, writes_enabled: bool) -> (Router, String, String) {
        let state = admin_state(pool, writes_enabled, ADMIN, None).await;
        let (cookie, stranger) = (
            minted_cookie(&state, ADMIN),
            minted_cookie(&state, STRANGER),
        );
        (router(SharedState::from(state)), cookie, stranger)
    }

    async fn call(
        app: &Router,
        method: &str,
        path: &str,
        cookie: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let (status, _, body) = send(app, method, path, &[("cookie", cookie)], body).await;
        (status, body)
    }

    async fn queued(pool: &PgPool) -> Vec<String> {
        sqlx::query_scalar("SELECT world_name FROM explore.world_place_updates ORDER BY world_name")
            .fetch_all(pool)
            .await
            .unwrap()
    }

    const ROUTES: [(&str, &str); 3] = [
        ("GET", REBUILD_PATH),
        ("POST", REBUILD_PATH),
        ("POST", REBUILD_WORLD_PATH),
    ];

    #[tokio::test]
    async fn the_rebuild_routes_are_403_without_an_allowlisted_session() {
        let (app, _, stranger) = console(lazy_pool(), true).await;
        let body = json!({ "world_name": "held.dcl.eth" });
        for (method, path) in ROUTES {
            let (status, _, _) = send(&app, method, path, &[], Some(body.clone())).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{method} {path} without a cookie"
            );
            let (status, _) = call(&app, method, path, &stranger, Some(body.clone())).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "{method} {path} outside the allowlist"
            );
        }
    }

    #[tokio::test]
    async fn requests_are_refused_while_operator_writes_are_off_and_the_status_stays_readable() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        sqlx::query("INSERT INTO worlds.worlds (name) VALUES ('held.dcl.eth')")
            .execute(&pool)
            .await
            .unwrap();
        let (app, cookie, _) = console(pool.clone(), false).await;
        let body = json!({ "world_name": "held.dcl.eth" });
        for path in [REBUILD_PATH, REBUILD_WORLD_PATH] {
            let (status, answer) = call(&app, "POST", path, &cookie, Some(body.clone())).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{path}: {answer}");
            assert_eq!(answer["body"]["error"], "writes-disabled", "{path}");
        }
        let (status, answer) = call(&app, "GET", REBUILD_PATH, &cookie, None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["body"]["requestedGeneration"], 0);
        assert_eq!(answer["body"]["pending"], false);
        assert_eq!(answer["body"]["queuedWorlds"], 0);
        assert!(queued(&pool).await.is_empty());
        assert!(audit_rows(&pool, ADMIN).await.is_empty());
    }

    /// Asked of one process and read from another; the status shows the
    /// request pending until the derive job's pass completes it.
    #[tokio::test]
    async fn a_rebuild_request_is_audited_and_reported_until_a_pass_completes_it() {
        let Some(pool) = crate::db::scratch::isolated_pool(6).await else {
            return;
        };
        let other = PgPool::connect_with((*pool.connect_options()).clone())
            .await
            .unwrap();
        let (app, cookie, _) = console(pool.clone(), true).await;
        let (replica, replica_cookie, _) = console(other.clone(), true).await;

        let (status, answer) = call(&app, "POST", REBUILD_PATH, &cookie, None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["ok"], true);
        let body = &answer["body"];
        assert_eq!(body["rebuild"], "queued");
        assert_eq!(body["scope"], "catalogue");
        assert_eq!(body["requestedGeneration"], 1);
        assert_eq!(body["completedGeneration"], 0);
        assert_eq!(body["pending"], true);
        assert_eq!(body["worker"], "places-derive");
        assert_eq!(body["statusPath"], REBUILD_PATH);

        let (status, answer) = call(&replica, "GET", REBUILD_PATH, &replica_cookie, None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["body"]["requestedGeneration"], 1);
        assert_eq!(answer["body"]["pending"], true);
        assert!(answer["body"]["requestedAt"].is_string());
        assert!(answer["body"]["completedAt"].is_null());
        let rows = audit_rows(&pool, ADMIN).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (
                rows[0].domain.as_str(),
                rows[0].action.as_str(),
                rows[0].result.as_str()
            ),
            ("explore", "places.rebuild", "ok")
        );
        assert_eq!(rows[0].detail["requestedGeneration"], 1);

        let jobs = Jobs::new().with_first_pass_now(true);
        crate::explore::places::derive::spawn_job(
            &jobs,
            other.clone(),
            DeriveScope::Local,
            Duration::from_secs(3600),
            "/content".into(),
            None,
            None,
        );
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let (_, answer) = call(&app, "GET", REBUILD_PATH, &cookie, None).await;
                if answer["body"]["pending"] == false {
                    assert_eq!(answer["body"]["completedGeneration"], 1);
                    assert!(answer["body"]["completedAt"].is_string());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the derive job's pass completes the request");
        jobs.shutdown(Duration::from_secs(3)).await;
        other.close().await;
    }

    #[tokio::test]
    async fn a_world_rebuild_queues_exactly_that_world_and_refuses_one_it_cannot_rebuild() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        sqlx::query(
            "INSERT INTO worlds.worlds (name, mirror_source) VALUES ('held.dcl.eth', NULL),
                 ('other.dcl.eth', NULL), ('copied.dcl.eth', 'https://worlds.example.com')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (app, cookie, _) = console(pool.clone(), true).await;
        let ask = |name: &'static str| {
            let (app, cookie) = (app.clone(), cookie.clone());
            async move {
                let body = json!({ "world_name": name });
                call(&app, "POST", REBUILD_WORLD_PATH, &cookie, Some(body)).await
            }
        };

        let (status, answer) = ask(" Held.DCL.eth ").await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["body"]["rebuild"], "queued");
        assert_eq!(answer["body"]["scope"], "world");
        assert_eq!(answer["body"]["world"], "held.dcl.eth");
        assert_eq!(answer["body"]["covers"], "worlds-this-node-publishes");
        assert_eq!(queued(&pool).await, ["held.dcl.eth"]);

        let (status, answer) = ask("copied.dcl.eth").await;
        assert_eq!(status, StatusCode::CONFLICT, "{answer}");
        assert_eq!(answer["ok"], false);
        assert_eq!(answer["body"]["error"], "world-not-published-here");
        assert_eq!(answer["body"]["mirrorSource"], "https://worlds.example.com");
        let (status, answer) = ask("absent.dcl.eth").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{answer}");
        assert_eq!(answer["body"]["error"], "world-not-found");
        for invalid in ["", "two words.dcl.eth"] {
            let (status, answer) = ask(invalid).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{invalid:?}: {answer}");
            assert_eq!(answer["body"]["error"], "invalid-world-name");
        }
        assert_eq!(
            queued(&pool).await,
            ["held.dcl.eth"],
            "a refusal queues nothing"
        );

        let (_, answer) = call(&app, "GET", REBUILD_PATH, &cookie, None).await;
        assert_eq!(answer["body"]["queuedWorlds"], 1);
        assert_eq!(answer["body"]["pending"], false, "no full pass was asked");
        let rows = audit_rows(&pool, ADMIN).await;
        assert_eq!(
            rows.iter()
                .map(|r| (r.target.as_deref(), r.action.as_str(), r.result.as_str()))
                .collect::<Vec<_>>(),
            [
                (Some("absent.dcl.eth"), "places.rebuild.world", "not-found"),
                (Some("copied.dcl.eth"), "places.rebuild.world", "refused"),
                (Some("held.dcl.eth"), "places.rebuild.world", "ok"),
            ]
        );
    }
}
