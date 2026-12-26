//! `GET /scene-admin/places`: the signer's own active admin grants, signed
//! by the wallet itself as a creator tool.
use super::*;
use crate::gatekeeper::auth::CREATOR_TOOL_SIGNER;
use crate::gatekeeper::auth::test_support::signed_delegated;
use serde_json::{Value, json};

const PATH: &str = "/scene-admin/places";

fn app(pool: PgPool) -> axum::Router {
    super::super::router(state_with(pool, Settings::for_tests()))
}

async fn closed_app() -> axum::Router {
    let pool = lazy_pool();
    pool.close().await;
    app(pool)
}

async fn get(app: &axum::Router, headers: HeaderMap) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method("GET")
        .uri(PATH)
        .body(Body::empty())
        .unwrap();
    request.headers_mut().extend(headers);
    body_json(app.clone().oneshot(request).await.unwrap()).await
}

fn metadata(signer: &str) -> String {
    json!({ "signer": signer }).to_string()
}

async fn grant(pool: &PgPool, place: &str, admin: &str, by: &str, added_at: &str, active: bool) {
    sqlx::query(
        "INSERT INTO social.scene_admins (place_id, admin_address, added_by, added_at, active, removed_at) \
         VALUES ($1, $2, $3, $4::timestamp, $5, CASE WHEN $5 THEN NULL ELSE $4::timestamp END)",
    )
    .bind(place)
    .bind(admin)
    .bind(by)
    .bind(added_at)
    .bind(active)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn a_creator_tool_lists_only_the_signers_own_active_grants() {
    let Some(pool) = scratch().await else { return };
    let (key, other) = (random_key(), random_key());
    let (me, them) = (address_of(&key), address_of(&other));
    let granter = address_of(&random_key());
    let n = Uuid::new_v4().as_u128() % 1_000_000;
    let genesis = format!("{n},-{n}");
    let retired = format!("{n},{n}");
    let identity = Uuid::new_v4();
    let world = format!("w{}.dcl.eth", tag());
    sqlx::query(
        "INSERT INTO explore.world_scene_place (world_name, identity, entity_id, parcels, active) \
         VALUES ($1, $2, 'bafkreiworldscene', ARRAY['0,0','0,1'], true)",
    )
    .bind(&world)
    .bind(identity)
    .execute(&pool)
    .await
    .unwrap();
    grant(&pool, &genesis, &me, &granter, "2026-01-01 10:00:00", true).await;
    grant(
        &pool,
        &identity.to_string(),
        &me,
        &granter,
        "2026-02-01 10:00:00",
        true,
    )
    .await;
    grant(&pool, &retired, &me, &granter, "2026-03-01 10:00:00", false).await;
    // Still active, on a world scene identity with no active scene: left out.
    let gone = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO explore.world_scene_place (world_name, identity, entity_id, parcels, active) \
         VALUES ($1, $2, NULL, ARRAY['5,5'], false)",
    )
    .bind(&world)
    .bind(gone)
    .execute(&pool)
    .await
    .unwrap();
    grant(
        &pool,
        &gone.to_string(),
        &me,
        &granter,
        "2026-03-15 10:00:00",
        true,
    )
    .await;
    grant(
        &pool,
        &Uuid::new_v4().to_string(),
        &me,
        &granter,
        "2026-03-20 10:00:00",
        true,
    )
    .await;
    grant(
        &pool,
        &format!("{n},0"),
        &them,
        &granter,
        "2026-04-01 10:00:00",
        true,
    )
    .await;

    let app = app(pool);
    let headers = signed_delegated(&key, "get", PATH, &metadata(CREATOR_TOOL_SIGNER)).await;
    let (status, body) = get(&app, headers).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({"places": [
            {
                "place_id": identity.to_string(),
                "added_by": granter,
                "created_at": 1_769_940_000_000_i64,
                "world": world,
                "entity_id": "bafkreiworldscene",
                "parcels": ["0,0", "0,1"],
            },
            {"place_id": genesis, "added_by": granter, "created_at": 1_767_261_600_000_i64},
        ]})
    );

    let headers = signed_delegated(&other, "get", PATH, &metadata(CREATOR_TOOL_SIGNER)).await;
    let (status, body) = get(&app, headers).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["places"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(body["places"][0]["place_id"], format!("{n},0"));
}

#[tokio::test]
async fn a_guest_creator_tool_is_refused() {
    let headers = signed(KEY, "get", PATH, &metadata(CREATOR_TOOL_SIGNER)).await;
    let (status, body) = get(&closed_app().await, headers).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
}

#[tokio::test]
async fn any_signer_but_the_creator_tool_is_refused() {
    let app = closed_app().await;
    for signer in [
        "decentraland-kernel-scene",
        "dcl:authoritative-server",
        "dcl:explorer",
    ] {
        let headers = signed_delegated(KEY, "get", PATH, &metadata(signer)).await;
        let (status, body) = get(&app, headers).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{signer}: {body}");
        assert_eq!(body["message"], "Invalid metadata content", "{signer}");
    }
    let headers = signed_delegated(KEY, "get", PATH, "{}").await;
    let (status, _) = get(&app, headers).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = get(&app, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}
