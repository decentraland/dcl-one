//! The public World answers read the population view: members, not LiveKit rosters.
use super::*;
use crate::population::View;
use crate::protocol::bus::statistics::Member;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::ServiceExt;

const ALICE: &str = "0x00000000000000000000000000000000000000a1";
const BOB: &str = "0x00000000000000000000000000000000000000b2";

fn member(wallet: &str, realm: &str) -> Member {
    Member {
        wallet: wallet.into(),
        realm: Some(realm.into()),
        position: [0.0; 3],
        parcel: Some((1, 2)),
        updated_ms: 1,
    }
}

fn presence_with(members: Vec<Member>) -> (Arc<Presence>, Arc<View>) {
    let presence = Arc::new(Presence::new());
    let view = Arc::new(View::new("main"));
    assert!(presence.attach_population(view.clone()));
    view.replace_members_for_test(members, 1_800_000_000_000);
    (presence, view)
}

async fn get(presence: &Arc<Presence>, uri: &str) -> (StatusCode, Value) {
    let response = router(presence.clone())
        .oneshot(Request::get(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 16)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn a_world_member_is_in_live_data_and_connected_world() {
    let (presence, _view) = presence_with(vec![member(ALICE, "foo.dcl.eth"), member(BOB, "main")]);
    let (status, live) = get(&presence, "/live-data").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        live["data"]["totalUsers"], 1,
        "a Genesis member is no World user"
    );
    assert_eq!(live["data"]["perWorld"][0]["worldName"], "foo.dcl.eth");
    assert_eq!(live["data"]["perWorld"][0]["users"], 1);
    assert_eq!(live["lastUpdated"], "2027-01-15T08:00:00.000Z");

    let (status, body) = get(
        &presence,
        &format!(
            "/wallet/{}/connected-world",
            ALICE.to_uppercase().replace("0X", "0x")
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["world"], "foo.dcl.eth");
    let (status, _) = get(&presence, &format!("/wallet/{BOB}/connected-world")).await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "a Genesis member is in no World"
    );
    let (status, _) = get(&presence, "/wallet/authoritative-server/connected-world").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_wallet_is_one_player_and_livekit_rosters_do_not_count() {
    let (presence, _view) = presence_with(vec![member(ALICE, "foo.dcl.eth")]);
    // A LiveKit roster that spells the same wallet two ways and holds the host.
    presence.complete_empty_fixture();
    for identity in [
        ALICE,
        "0X00000000000000000000000000000000000000A1",
        "authoritative-server",
    ] {
        presence.peer_joined(identity, "bar.dcl.eth", "world-bar.dcl.eth", false);
    }
    assert_eq!(
        presence.world_realm_counts().unwrap(),
        vec![("foo.dcl.eth".to_string(), 1)]
    );
    let (_, live) = get(&presence, "/live-data").await;
    assert_eq!(live["data"]["totalUsers"], 1);
    assert_eq!(live["data"]["perWorld"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn an_unavailable_view_answers_service_unavailable_never_zero() {
    let presence = Arc::new(Presence::new());
    // No view attached.
    let (status, _) = get(&presence, "/live-data").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let (status, _) = get(&presence, &format!("/wallet/{ALICE}/connected-world")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    // A view that never received anything.
    assert!(presence.attach_population(Arc::new(View::new("main"))));
    let (status, _) = get(&presence, "/live-data").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(presence.world_realm_counts().is_err());
}

#[tokio::test]
async fn a_view_that_holds_no_member_pass_yet_answers_service_unavailable() {
    // Pulse publishes a snapshot before its first member pass: no members, no `taken_at`.
    let (presence, view) = presence_with(Vec::new());
    view.replace_members_for_test(Vec::new(), 0);
    let (status, _) = get(&presence, "/live-data").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let (status, _) = get(&presence, &format!("/wallet/{ALICE}/connected-world")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(presence.world_realm_counts().is_err());
    // The first member pass makes an empty view a known zero.
    view.replace_members_for_test(Vec::new(), 1_800_000_000_000);
    let (status, live) = get(&presence, "/live-data").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(live["data"]["totalUsers"], 0);
}
