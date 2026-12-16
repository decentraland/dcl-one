//! The live presence's two routes as `serve` mounts them
//! (`serve::live_presence_routes`): comms' router at the root and under
//! `/worlds-content-server`, each behind the worlds writes gate, as the
//! worlds core routers that served them before were.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use serde_json::json;
use tower::ServiceExt;

use crate::comms::presence::Presence;
use crate::serve::live_presence_routes;

/// With `WORLDS_WRITES_ENABLED` off, a GET at either mount reads the map and
/// a POST answers the gate's 503 envelope with its `Retry-After`, not
/// axum's 405.
#[tokio::test]
async fn the_presence_routes_answer_at_both_mounts_behind_the_worlds_writes_gate() {
    let presence = Arc::new(Presence::new());
    let view = Arc::new(crate::comms::population::View::new("main"));
    presence.attach_population(view.clone());
    view.replace_members_for_test(
        vec![crate::comms::protocol::bus::statistics::Member {
            wallet: "0xaaa".into(),
            realm: Some("foo.dcl.eth".into()),
            position: [0.0; 3],
            parcel: Some((0, 0)),
            updated_ms: 1,
        }],
        1,
    );
    let app = live_presence_routes(presence, false);
    let call = |method: &str, uri: String| {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(req)
    };

    for prefix in ["", "/worlds-content-server"] {
        let resp = call("GET", format!("{prefix}/wallet/0xaaa/connected-world"))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{prefix}");
        let resp = call("GET", format!("{prefix}/live-data")).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{prefix}");

        let resp = call("POST", format!("{prefix}/live-data")).await.unwrap();
        assert_eq!(
            (
                resp.status(),
                resp.headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok())
            ),
            (StatusCode::SERVICE_UNAVAILABLE, Some("3600")),
            "{prefix}"
        );
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 16)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            (&body["ok"], &body["error"]),
            (&json!(false), &json!("Service Unavailable")),
            "{prefix}: {body}"
        );
    }
}

async fn mounted_read(
    app: &axum::Router,
    path: &str,
) -> (StatusCode, axum::http::HeaderMap, serde_json::Value) {
    let response = app
        .clone()
        .oneshot(Request::get(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, headers, serde_json::from_slice(&bytes).unwrap())
}

fn world_member(wallet: &str, realm: &str) -> crate::comms::protocol::bus::statistics::Member {
    crate::comms::protocol::bus::statistics::Member {
        wallet: wallet.into(),
        realm: Some(realm.into()),
        position: [0.0; 3],
        parcel: Some((0, 0)),
        updated_ms: 1,
    }
}

/// Both mounts answer from the population view: unavailable before it has anything,
/// then the members' Worlds, then empty (a known empty, never an invented zero before).
#[tokio::test]
async fn both_public_mounts_follow_the_population_view() {
    let presence = Arc::new(Presence::new());
    let view = Arc::new(crate::comms::population::View::new("main"));
    let app = live_presence_routes(presence.clone(), false);
    for prefix in ["", "/worlds-content-server"] {
        for path in ["/live-data", "/wallet/0xabc/connected-world"] {
            let (status, headers, body) = mounted_read(&app, &format!("{prefix}{path}")).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(headers[header::RETRY_AFTER], "1");
            assert_eq!(
                body,
                json!({"error":"Service Unavailable","message":"World presence is unavailable. Retry shortly."})
            );
        }
    }
    presence.attach_population(view.clone());
    view.replace_members_for_test(
        vec![
            world_member("0xabc", "foo.dcl.eth"),
            world_member("0xdef", "bar.dcl.eth"),
        ],
        1_800_000_000_000,
    );
    for prefix in ["", "/worlds-content-server"] {
        let (status, _, body) = mounted_read(&app, &format!("{prefix}/live-data")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body["data"],
            json!({"totalUsers":2,"perWorld":[{"worldName":"bar.dcl.eth","users":1},{"worldName":"foo.dcl.eth","users":1}]})
        );
        let (status, _, connected) =
            mounted_read(&app, &format!("{prefix}/wallet/0xABC/connected-world")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(connected, json!({"wallet":"0xABC","world":"foo.dcl.eth"}));
    }
    view.replace_members_for_test(vec![], 1_800_000_001_000);
    for prefix in ["", "/worlds-content-server"] {
        let (status, _, body) = mounted_read(&app, &format!("{prefix}/live-data")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["data"], json!({"totalUsers":0,"perWorld":[]}));
        let (status, _, absent) =
            mounted_read(&app, &format!("{prefix}/wallet/0xabc/connected-world")).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            absent,
            json!({"error":"Not Found","message":"Wallet 0xabc is not connected to any world"})
        );
    }
}
