use super::*;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse as _, Response};
use axum::routing::{get, post};
use parking_lot::Mutex;
use serde_json::{Value, json};

/// A realm that is its own content server.
#[derive(Default)]
pub(crate) struct Realm {
    /// The `configurations` of its about document.
    pub(crate) config: Value,
    /// Its scenes: the entity id and the parcels.
    pub(crate) scenes: Vec<(&'static str, Vec<&'static str>)>,
    /// Whether it has `GET /entities/active/scenes`.
    pub(crate) lists: bool,
    /// A content server without a complete scene index can still answer by pointer.
    pub(crate) list_unavailable: bool,
    /// What its `GET /scenes` answers, when it has the route.
    pub(crate) world: Option<Value>,
    /// What it answers for an entity's file in place of it.
    pub(crate) broken: HashMap<&'static str, (StatusCode, &'static str)>,
    /// Each request it answered.
    pub(crate) asked: Vec<String>,
}

pub(crate) type Shared = Arc<Mutex<Realm>>;

fn entity(id: &str, parcels: &[&str]) -> Value {
    json!({
        "id": id,
        "pointers": parcels,
        "content": [{ "file": "bin/index.js", "hash": "bafkreijs" }],
        "metadata": { "main": "bin/index.js", "scene": { "base": parcels[0], "parcels": parcels } },
    })
}

pub(crate) async fn serve(realm: Realm) -> (String, Shared) {
    let realm = Arc::new(Mutex::new(realm));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let content = address.clone();
    let about = move |State(realm): State<Shared>| async move {
        let mut realm = realm.lock();
        realm.asked.push("about".into());
        // catalysts serve the url with a trailing slash
        axum::Json(json!({
            "content": { "publicUrl": format!("{content}/content/") },
            "configurations": realm.config,
        }))
    };
    let world = |State(realm): State<Shared>| async move {
        let mut realm = realm.lock();
        realm.asked.push("scenes".into());
        match &realm.world {
            Some(scenes) => axum::Json(scenes.clone()).into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        }
    };
    let list = |State(realm): State<Shared>, headers: HeaderMap| async move {
        let mut realm = realm.lock();
        if realm.list_unavailable {
            realm.asked.push("unavailable".into());
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        if !realm.lists {
            return StatusCode::NOT_FOUND.into_response();
        }
        let scenes: Vec<Value> = realm
            .scenes
            .iter()
            .map(|(id, parcels)| json!({ "id": id, "pointers": parcels, "base": parcels[0] }))
            .collect();
        let etag = format!("\"{}\"", scenes.len());
        if headers.get("if-none-match").is_some_and(|had| had == &etag) {
            realm.asked.push("unchanged".into());
            return StatusCode::NOT_MODIFIED.into_response();
        }
        realm.asked.push("list".into());
        ([("etag", etag)], axum::Json(scenes)).into_response()
    };
    let active = |State(realm): State<Shared>, axum::Json(body): axum::Json<Value>| async move {
        let pointers: Vec<String> = serde_json::from_value(body["pointers"].clone()).unwrap();
        let mut realm = realm.lock();
        realm.asked.push(format!("active {}", pointers.len()));
        let found: Vec<Value> = realm
            .scenes
            .iter()
            .filter(|(_, parcels)| {
                parcels
                    .iter()
                    .any(|p| pointers.iter().any(|asked| asked == p))
            })
            .map(|(id, parcels)| entity(id, parcels))
            .collect();
        axum::Json(found)
    };
    let contents = |State(realm): State<Shared>, Path(id): Path<String>| async move {
        if id == "slow" {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let mut realm = realm.lock();
        realm.asked.push(format!("contents {id}"));
        if let Some(broken) = realm.broken.get(id.as_str()) {
            return broken.into_response();
        }
        let found = realm.scenes.iter().find(|(scene, _)| *scene == id);
        let response: Response = match found {
            Some((id, parcels)) => {
                let mut file = entity(id, parcels);
                file.as_object_mut().unwrap().remove("id");
                axum::Json(file).into_response()
            }
            None => StatusCode::NOT_FOUND.into_response(),
        };
        response
    };
    let app = Router::new()
        .route("/about", get(about))
        .route("/scenes", get(world))
        .route("/content/entities/active/scenes", get(list))
        .route("/content/entities/active", post(active))
        .route("/content/contents/{id}", get(contents))
        .with_state(realm.clone());
    tokio::spawn(async move { axum::serve(listener, app).await });
    (address, realm)
}

fn parent_of(children: [u128; 4]) -> u128 {
    let mut children = children.into_iter();
    parent_key(1, 0, 0, |_, _| children.next()).unwrap()
}

fn archive(level: u8, x: i32, y: i32, key: u128) -> ImposterKey {
    ImposterKey::new(1, level, x, y, key).unwrap()
}

/// The realm's scenes: `a` on two parcels, `b` on one, and `c` apart.
fn scenes() -> Vec<(&'static str, Vec<&'static str>)> {
    vec![
        ("a", vec!["0,0", "1,0"]),
        ("b", vec!["0,1"]),
        ("c", vec!["-3,5"]),
    ]
}

/// What [`scenes`] give tiles, and that no other key is taken.
async fn gives_the_keys_of_its_scenes(address: &str) {
    let realm = RealmScenes::new();
    let (a, b, c) = (scene_key("a"), scene_key("b"), scene_key("c"));
    let parent = parent_of([a, a, b, 0]);
    for (tile, gives) in [
        (archive(0, 1, 0, a), true),
        (archive(0, 1, 0, b), false),
        (archive(0, -3, 5, c), true),
        (archive(0, 7, 7, a), false),
        (archive(1, 0, 0, parent), true),
        (archive(1, 0, 0, parent_of([a, a, 0, b])), false),
        (archive(2, 0, 0, parent_of([parent, 0, 0, 0])), true),
        (archive(2, 4, 4, a), false),
    ] {
        assert_eq!(realm.give(address, &tile).await.unwrap(), gives, "{tile:?}");
    }
}

#[tokio::test]
async fn a_content_server_that_lists_its_scenes_is_asked_once() {
    let (address, realm) = serve(Realm {
        scenes: scenes(),
        lists: true,
        ..Default::default()
    })
    .await;
    gives_the_keys_of_its_scenes(&address).await;
    assert_eq!(realm.lock().asked, ["about", "list"]);
}

#[tokio::test]
async fn an_unavailable_scene_index_falls_back_to_pointers() {
    let (address, realm) = serve(Realm {
        config: json!({ "map": { "sizes": [{ "left": -4, "right": 1, "top": 5, "bottom": -4 }] } }),
        scenes: scenes(),
        list_unavailable: true,
        ..Default::default()
    })
    .await;
    gives_the_keys_of_its_scenes(&address).await;
    let realm = realm.lock();
    assert!(realm.asked.contains(&"unavailable".into()));
    assert!(realm.asked.iter().any(|ask| ask.starts_with("active ")));
}

#[tokio::test]
async fn a_content_server_without_the_list_is_asked_for_each_tile() {
    let sizes = json!([{ "left": -4, "right": 1, "top": 5, "bottom": -4 }]);
    let (address, realm) = serve(Realm {
        config: json!({ "map": { "sizes": sizes } }),
        scenes: scenes(),
        ..Default::default()
    })
    .await;
    gives_the_keys_of_its_scenes(&address).await;
    realm.lock().asked.clear();

    let held = RealmScenes::new();
    let forged = archive(5, 0, 0, 9);
    assert!(!held.give(&address, &forged).await.unwrap());
    assert!(!held.give(&address, &forged).await.unwrap());
    assert_eq!(
        realm.lock().asked,
        ["about", "active 12"],
        "only the parcels in the map, and once"
    );
}

/// A World lists its scenes: each is read from its own urn's server, or the
/// realm's, and its content server's other scenes are none of it.
#[tokio::test]
async fn a_world_has_the_scenes_its_about_lists() {
    let (elsewhere, _) = serve(Realm {
        scenes: vec![("c", vec!["-3,5"])],
        ..Default::default()
    })
    .await;
    let mut all = scenes();
    all[2].1 = vec!["7,7"];
    let (address, realm) = serve(Realm {
        config: json!({ "scenesUrn": [
            "urn:decentraland:entity:a",
            "urn:decentraland:entity:b",
            format!("urn:decentraland:entity:c?=&baseUrl={elsewhere}/content/contents/"),
        ] }),
        scenes: all,
        lists: true,
        ..Default::default()
    })
    .await;
    gives_the_keys_of_its_scenes(&address).await;
    assert!(!realm.lock().asked.contains(&"list".to_string()));
}

/// The Explorer goes without a listed scene it can't read, so a World with one
/// still has its others. A server that fails may have the scene after all.
#[tokio::test]
async fn a_world_goes_without_the_scenes_that_are_not_there() {
    let (address, realm) = serve(Realm {
        config: json!({ "scenesUrn": [
            "urn:decentraland:entity:a",
            "urn:decentraland:entity:../b",
            "urn:decentraland:entity:gone",
            "urn:decentraland:entity:text",
            "urn:decentraland:entity:removed",
            "urn:decentraland:entity:nomain",
            "urn:decentraland:entity:nocontent",
            "urn:decentraland:entity:badversion",
            "urn:decentraland:entity:b",
            "urn:decentraland:entity:c",
        ] }),
        scenes: scenes(),
        broken: HashMap::from([
            ("text", (StatusCode::OK, "no entity")),
            ("removed", (StatusCode::GONE, "")),
            (
                "nomain",
                (
                    StatusCode::OK,
                    r#"{"pointers":["1,1"],"content":[],"metadata":{"scene":{"base":"1,1","parcels":["1,1"]}}}"#,
                ),
            ),
            (
                "badversion",
                (
                    StatusCode::OK,
                    r#"{"pointers":["1,1"],"content":[],"metadata":{"main":"a.js","runtimeVersion":7,"scene":{"base":"1,1","parcels":["1,1"]}}}"#,
                ),
            ),
            (
                "nocontent",
                (
                    StatusCode::OK,
                    r#"{"pointers":["1,1"],"metadata":{"main":"a.js","scene":{"base":"1,1","parcels":["1,1"]}}}"#,
                ),
            ),
        ]),
        ..Default::default()
    })
    .await;
    gives_the_keys_of_its_scenes(&address).await;

    realm
        .lock()
        .broken
        .insert("gone", (StatusCode::BAD_GATEWAY, ""));
    assert!(
        RealmScenes::new()
            .give(&address, &archive(0, 1, 0, scene_key("a")))
            .await
            .is_err()
    );
}

/// This repo's Worlds name only their newest scene in the about document; the
/// Explorer takes the others from `GET /scenes`, on the same server.
#[tokio::test]
async fn a_world_has_the_scenes_its_list_counts() {
    let (elsewhere, _) = serve(Realm {
        scenes: scenes(),
        ..Default::default()
    })
    .await;
    let urn = format!("urn:decentraland:entity:c?=&baseUrl={elsewhere}/content/contents/");
    let all = json!([{ "entityId": "c" }, { "entityId": "b" }, { "entityId": "a" }]);
    let (address, _) = serve(Realm {
        config: json!({ "scenesUrn": [&urn] }),
        world: Some(json!({ "scenes": all, "total": 3 })),
        ..Default::default()
    })
    .await;
    gives_the_keys_of_its_scenes(&address).await;

    // as many as the about document has: that one is kept
    let (address, _) = serve(Realm {
        config: json!({ "scenesUrn": [&urn] }),
        world: Some(json!({ "scenes": [{ "entityId": "a" }], "total": 1 })),
        ..Default::default()
    })
    .await;
    let realm = RealmScenes::new();
    let c = archive(0, -3, 5, scene_key("c"));
    assert!(realm.give(&address, &c).await.unwrap());
}

/// The Explorer places listed scenes in order, however fast each answers.
#[tokio::test]
async fn the_later_of_two_listed_scenes_has_their_shared_parcel() {
    let (address, realm) = serve(Realm {
        config: json!({ "scenesUrn": ["urn:decentraland:entity:slow", "urn:decentraland:entity:b"] }),
        scenes: vec![("slow", vec!["0,0"]), ("b", vec!["0,0"])],
        ..Default::default()
    })
    .await;
    let key = |id| archive(0, 0, 0, scene_key(id));
    assert!(RealmScenes::new().give(&address, &key("b")).await.unwrap());
    assert!(realm.lock().asked.contains(&"contents slow".to_string()));
    assert!(
        !RealmScenes::new()
            .give(&address, &key("slow"))
            .await
            .unwrap()
    );
}

/// A scene deployed since is found for a key the held scenes don't give, but
/// not by asking the realm for each such key.
#[tokio::test]
async fn an_unknown_key_reads_the_scenes_again_once_they_are_old_enough() {
    let (address, realm) = serve(Realm {
        scenes: scenes(),
        lists: true,
        ..Default::default()
    })
    .await;
    let mut held = RealmScenes::new();
    let new = archive(0, 9, 9, scene_key("d"));
    for _ in 0..3 {
        assert!(!held.give(&address, &new).await.unwrap());
    }
    assert_eq!(realm.lock().asked, ["about", "list"]);

    held.mismatch_age = Duration::ZERO;
    assert!(!held.give(&address, &new).await.unwrap());
    assert_eq!(realm.lock().asked[2..], ["about", "unchanged"]);
    realm.lock().scenes.push(("d", vec!["9,9"]));
    assert!(held.give(&address, &new).await.unwrap());
}

#[tokio::test]
async fn a_realm_that_cannot_be_read_gives_no_key() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let realm = RealmScenes::new();
    let tile = archive(0, 0, 0, 1);
    assert!(realm.give(&address, &tile).await.is_err());
    // A different tile at the same unavailable server shares its cooldown.
    assert!(!realm.give(&address, &archive(0, 1, 0, 2)).await.unwrap());
}

/// The urns Worlds list, as the Explorer reads them.
#[test]
fn a_scene_urn_names_an_entity_and_its_server() {
    let base = "https://worlds.example.test/contents/";
    for (urn, scene) in [
        ("urn:decentraland:entity:bafkreia", Some(("bafkreia", None))),
        (
            "urn:decentraland:entity:bafkreia?=&baseUrl=https://worlds.example.test/contents/",
            Some(("bafkreia", Some(base))),
        ),
        ("urn:decentraland:entity:", None),
        ("urn:decentraland:entity:../secret", None),
        ("bafkreia", None),
    ] {
        let parsed = parse_scene_urn(urn);
        let parsed = parsed
            .as_ref()
            .map(|(id, base)| (id.as_str(), base.as_deref()));
        assert_eq!(parsed, scene, "{urn}");
    }
}
