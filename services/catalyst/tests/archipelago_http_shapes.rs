// from: catalyrst/crates/catalyrst-archipelago/tests/http_shapes.rs
use crate::archipelago;
use crate::db;
use catalyst::comms::archipelago::AppState;
use serde_json::Value;

const A: &str = "0x000000000000000000000000000000000000aaaa";
const B: &str = "0x000000000000000000000000000000000000bbbb";
const C: &str = "0x000000000000000000000000000000000000cccc";

async fn start_server() -> (u16, AppState) {
    let state = archipelago::state(archipelago::settings()).await;
    let port = archipelago::serve(state.clone()).await;
    (port, state)
}

async fn get_json(port: u16, path: &str) -> (u16, Value) {
    let resp = reqwest::get(format!("http://127.0.0.1:{port}{path}"))
        .await
        .expect("request");
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.expect("json body");
    (status, body)
}

fn assert_peer_shape(peer: &Value, address: &str) {
    let obj = peer.as_object().expect("peer object");

    let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["address", "id", "lastPing", "parcel", "position"]);
    assert_eq!(peer["id"], address);
    assert_eq!(peer["address"], address);
    assert!(peer["lastPing"].is_i64(), "lastPing must be a millis int");
    assert_eq!(peer["parcel"].as_array().unwrap().len(), 2);
    assert_eq!(peer["position"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn peers_shape_and_comms_alias_match() {
    let (port, state) = start_server().await;
    archipelago::member(&state, A, "main", [16.0, 0.0, 32.0]).await;

    for path in ["/peers", "/comms/peers"] {
        let (status, body) = get_json(port, path).await;
        assert_eq!(status, 200, "{path}");
        assert_eq!(body["ok"], true, "{path} ok flag");
        let peers = body["peers"].as_array().expect("peers array");
        assert_eq!(peers.len(), 1, "{path}");
        assert_peer_shape(&peers[0], A);

        assert_eq!(peers[0]["parcel"], serde_json::json!([1, 2]), "{path}");
        assert_eq!(
            peers[0]["position"],
            serde_json::json!([16, 0, 32]),
            "{path}"
        );
    }
}

#[tokio::test]
async fn parcels_count_peers_per_tile_on_every_prefix() {
    let (port, state) = start_server().await;
    archipelago::member(&state, A, "main", [16.0, 0.0, 32.0]).await;
    archipelago::member(&state, B, "main", [31.0, 3.0, 47.0]).await;
    archipelago::member(&state, C, "main", [-1.0, 0.0, 0.0]).await;

    for path in ["/parcels", "/comms/parcels", "/stats/parcels"] {
        let (status, body) = get_json(port, path).await;
        assert_eq!(status, 200, "{path}");
        let obj = body.as_object().expect("parcels object");
        assert_eq!(obj.keys().collect::<Vec<_>>(), ["parcels"], "{path}");
        let mut parcels = body["parcels"].as_array().expect("parcels array").clone();
        parcels.sort_by_key(|p| (p["parcel"]["x"].as_i64(), p["parcel"]["y"].as_i64()));
        assert_eq!(
            parcels,
            vec![
                serde_json::json!({"peersCount": 1, "parcel": {"x": -1, "y": 0}}),
                serde_json::json!({"peersCount": 2, "parcel": {"x": 1, "y": 2}}),
            ],
            "{path}"
        );
    }

    archipelago::member_leaves(&state, A).await;
    archipelago::member_leaves(&state, B).await;
    archipelago::member_leaves(&state, C).await;
    let (status, body) = get_json(port, "/stats/parcels").await;
    assert_eq!(status, 200);
    assert_eq!(body, serde_json::json!({"parcels": []}));
}

#[tokio::test]
async fn stats_prefix_serves_peers_and_islands() {
    let (port, state) = start_server().await;
    archipelago::member(&state, A, "main", [16.0, 0.0, 32.0]).await;

    let (status, body) = get_json(port, "/stats/peers").await;
    assert_eq!(status, 200);
    assert_eq!(body["ok"], true);
    let peers = body["peers"].as_array().expect("peers array");
    assert_eq!(peers.len(), 1);
    assert_peer_shape(&peers[0], A);

    let (status, body) = get_json(port, &format!("/stats/peers/{A}")).await;
    assert_eq!(status, 200);
    assert_peer_shape(&body["peer"], A);

    let (status, body) = get_json(port, "/stats/islands").await;
    assert_eq!(status, 200);
    assert_eq!(body["ok"], true);
    assert!(body["islands"].is_array());

    let resp = reqwest::get(format!("http://127.0.0.1:{port}/stats/islands/nope"))
        .await
        .expect("request");
    assert_eq!(resp.status().as_u16(), 404);
}

#[tokio::test]
async fn peers_id_filter_matches_lower_case_wallets() {
    let (port, state) = start_server().await;
    archipelago::member(&state, A, "main", [0.0, 0.0, 0.0]).await;
    archipelago::member(&state, B, "main", [0.0, 0.0, 0.0]).await;

    // Peer ids are lower-cased wallets, so a caller's spelling is folded before matching.
    let upper = format!("0x{}", A[2..].to_ascii_uppercase());
    let (status, body) = get_json(port, &format!("/peers?id={upper}")).await;
    assert_eq!(status, 200);
    assert_eq!(body["peers"].as_array().unwrap().len(), 1);
    assert_eq!(body["peers"][0]["id"], A);
    assert_eq!(get_json(port, &format!("/peers/{upper}")).await.0, 200);
    let (_, body) = get_json(port, &format!("/peers?id={B}")).await;
    assert_eq!(body["peers"].as_array().unwrap().len(), 1);
    assert_eq!(body["peers"][0]["id"], B);
}

#[tokio::test]
async fn peer_by_id_found_and_not_found() {
    let (port, state) = start_server().await;
    archipelago::member(&state, A, "main", [0.0, 0.0, 0.0]).await;

    for path in [format!("/peers/{A}"), format!("/comms/peers/{A}")] {
        let (status, body) = get_json(port, &path).await;
        assert_eq!(status, 200, "{path}");
        assert_eq!(body["ok"], true, "{path}");
        assert_peer_shape(&body["peer"], A);
    }

    let (status, body) = get_json(port, "/peers/0xdoesnotexist").await;
    assert_eq!(status, 404);
    assert_eq!(body["ok"], false);
    assert!(body["peer"].is_null());
}

/// `/hot-scenes` reads `content.active_pointers` + `content.deployments`, so this one runs on
/// a scratch database (skips without `CATALYST_TEST_DATABASE_URL`); with the store unreachable
/// it answers 500, as the old service did when its content database failed.
#[tokio::test]
async fn hot_scenes_is_json_array() {
    let Some(scratch) = db::scratch_database().await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let state = archipelago::state_with(
        archipelago::settings(),
        scratch.pool.clone(),
        archipelago::gatekeeper(None),
    )
    .await;
    let port = archipelago::serve(state.clone()).await;
    archipelago::member(&state, A, "main", [0.0, 0.0, 0.0]).await;

    let (status, body) = get_json(port, "/hot-scenes").await;
    assert_eq!(status, 200);
    assert!(body.is_array(), "hot-scenes body must be a JSON array");
    assert_eq!(body.as_array().unwrap().len(), 0);

    let (unreachable, offline) = start_server().await;
    archipelago::member(&offline, A, "main", [0.; 3]).await;
    let resp = reqwest::get(format!("http://127.0.0.1:{unreachable}/hot-scenes"))
        .await
        .expect("request");
    assert_eq!(
        resp.status().as_u16(),
        500,
        "an unreachable content store is an error, not an empty answer"
    );
    scratch.teardown().await;
}

#[tokio::test]
async fn status_uses_camelcase_fields() {
    let (port, _state) = start_server().await;
    let (status, body) = get_json(port, "/status").await;
    assert_eq!(status, 200);
    let obj = body.as_object().unwrap();

    assert!(obj.contains_key("version"));
    assert!(obj.contains_key("currentTime"));
    assert_eq!(
        body["commitHash"],
        std::env::var("COMMIT_HASH").unwrap_or_default()
    );
}
