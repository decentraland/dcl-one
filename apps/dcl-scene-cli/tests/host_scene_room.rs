//! A client meets a scene's server the way an explorer does, end to end
//! against a running `start`: it asks the preview for the scene's room
//! (`/get-scene-adapter`), joins the room it is given, finds the server
//! there, and exchanges a scene message in an explorer's framing.
//!
//! Wire facts pinned here: an explorer wraps a scene message as rfc4
//! `Packet { scene: Scene { scene_id, data }, protocol_version: 100 }`
//! (`comms.proto`: `Packet.scene = 6`, `protocol_version = 11`), and
//! `Scene.data` opens with one byte for what follows, `2` for the binary
//! frame of `sendBinary`. A message for the server names
//! `authoritative-server` in `WsPeerUpdate.recipients`.
#![allow(clippy::unwrap_used, reason = "test support")]

mod common {
    pub mod preview;
    pub mod testgate;
    pub mod wait;
    pub mod wallet;
    pub mod ws;
}

use dcl_scene_cli::comms::proto::{WsPacket, WsPeerUpdate, ws_packet};
use futures::{SinkExt, StreamExt};
use prost::Message as _;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

const BIN: &str = env!("CARGO_BIN_EXE_dcl-scene-cli");

/// The address the relay gives the scene's server.
const SERVER_ADDRESS: &str = "0x0000000000000000000000000000000000000000";
const SCENE_BINARY: u8 = 2;
const REQ_CRDT_STATE: u8 = 8;
const RES_CRDT_STATE: u8 = 9;

/// One synced cube, so the server has state to answer a request with.
const SCENE: &str = r#"import { engine, Transform, MeshRenderer } from '@dcl/sdk/ecs'
import { Vector3 } from '@dcl/sdk/math'
import { isServer, syncEntity } from '@dcl/sdk/network'

export function main() {
  const cube = engine.addEntity()
  Transform.create(cube, { position: Vector3.create(8, 1, 8) })
  MeshRenderer.setBox(cube)
  if (isServer()) syncEntity(cube, [Transform.componentId], 1)
}
"#;

#[derive(Clone, PartialEq, prost::Message)]
struct Scene {
    #[prost(string, tag = "1")]
    scene_id: String,
    #[prost(bytes = "vec", tag = "2")]
    data: Vec<u8>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Packet {
    #[prost(message, optional, tag = "6")]
    scene: Option<Scene>,
    #[prost(uint32, tag = "11")]
    protocol_version: u32,
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

async fn wait_until(what: &str, log: &Path, mut done: impl FnMut() -> bool) {
    let seen = common::wait::until(Duration::from_secs(120), async || done().then_some(())).await;
    assert!(
        seen.is_some(),
        "timed out waiting for {what}:\n{}",
        std::fs::read_to_string(log).unwrap_or_default()
    );
}

fn logged(log: &Path, needle: &str) -> bool {
    std::fs::read_to_string(log).is_ok_and(|text| text.contains(needle))
}

/// The id of the scene the preview serves at the scaffold's parcel.
async fn scene_id(client: &reqwest::Client, base: &str) -> String {
    let entities: Value = client
        .post(format!("{base}/content/entities/active"))
        .json(&json!({ "pointers": ["0,0"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    entities[0]["id"]
        .as_str()
        .expect("the scene's entity id")
        .to_string()
}

/// The room the preview sends a client standing in the scene to, as a
/// websocket url.
async fn scene_room_url(client: &reqwest::Client, base: &str, scene_id: &str) -> String {
    let answer: Value = client
        .post(format!("{base}/get-scene-adapter"))
        .json(&json!({ "sceneId": scene_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    answer["adapter"]
        .as_str()
        .and_then(|adapter| adapter.strip_prefix("ws-room:"))
        .expect("a ws-room adapter")
        .to_string()
}

/// The next scene message on the socket, skipping presence and anything that
/// is not an rfc4 scene packet.
async fn next_scene_message(socket: &mut common::ws::Socket) -> Scene {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(90), socket.next())
            .await
            .expect("timed out waiting for the server's answer")
            .expect("the room closed")
            .expect("ws frame error");
        let Message::Binary(bytes) = msg else {
            continue;
        };
        let packet = WsPacket::decode(bytes.as_ref()).expect("valid WsPacket");
        let Some(ws_packet::Message::PeerUpdateMessage(update)) = packet.message else {
            continue;
        };
        if let Ok(Packet {
            scene: Some(scene), ..
        }) = Packet::decode(update.body.as_slice())
        {
            return scene;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_meets_the_scenes_server_in_the_room_the_preview_names() {
    if dcl_scene_cli::build::find_node().is_none() {
        let _: Option<()> = common::testgate::unavailable(
            "node",
            "install node; the authoritative host runs the scene under it",
        );
        return;
    }
    let tmp = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "dcl-scene-cli-host-scene-room-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp);
    let scene = tmp.join("scene");
    let init = Command::new(BIN)
        .args(["init", "--yes", "--dir", &scene.display().to_string()])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(
        init.status.success(),
        "init failed:\n{}",
        String::from_utf8_lossy(&init.stderr)
    );
    std::fs::write(scene.join("src/index.ts"), SCENE).unwrap();
    let scene_json = scene.join("scene.json");
    let mut manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(&scene_json).unwrap()).unwrap();
    manifest["authoritativeMultiplayer"] = Value::Bool(true);
    std::fs::write(
        &scene_json,
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();

    let log = tmp.join("start.log");
    let out = std::fs::File::create(&log).unwrap();
    let child = Command::new(BIN)
        .args([
            "start",
            "--dir",
            &scene.display().to_string(),
            "--port",
            "0",
            "--no-livekit",
            "--no-asset-bundles",
            "--no-mcp",
            "--skip-type-check",
        ])
        .env_remove("RUST_LOG")
        .stdin(Stdio::null())
        .stdout(out.try_clone().unwrap())
        .stderr(out)
        .spawn()
        .unwrap();
    let mut guard = ChildGuard(child);

    let port = common::preview::wait_for_port(&log, &mut guard.0, Duration::from_secs(120)).await;
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    wait_until("the server in its room", &log, || {
        logged(&log, "host joined the room")
    })
    .await;

    let scene_id = scene_id(&client, &base).await;
    let room = scene_room_url(&client, &base, &scene_id).await;
    let mut visitor = common::ws::connect_ws(&room, "rfc5").await;
    let (_alias, present) =
        common::ws::handshake(&mut visitor, &common::wallet::random_wallet()).await;
    assert!(
        present.values().any(|address| address == SERVER_ADDRESS),
        "the scene's room holds its server, got {present:?}"
    );

    // an explorer's state request: the binary type byte, then the sdk frame,
    // addressed to the server
    let request = Packet {
        scene: Some(Scene {
            scene_id: scene_id.clone(),
            data: vec![SCENE_BINARY, REQ_CRDT_STATE],
        }),
        protocol_version: 100,
    };
    let update = WsPacket {
        message: Some(ws_packet::Message::PeerUpdateMessage(WsPeerUpdate {
            from_alias: 0,
            body: request.encode_to_vec(),
            unreliable: false,
            recipients: vec!["authoritative-server".to_string()],
        })),
    };
    visitor
        .send(Message::Binary(update.encode_to_vec().into()))
        .await
        .unwrap();

    let answer = next_scene_message(&mut visitor).await;
    assert_eq!(answer.scene_id, scene_id);
    assert_eq!(
        answer.data.first(),
        Some(&SCENE_BINARY),
        "the server's frame opens with the binary type byte an explorer reads"
    );
    assert_eq!(
        answer.data.get(1),
        Some(&RES_CRDT_STATE),
        "the server answers a state request with its state"
    );
    assert!(
        answer.data.len() > 2,
        "the synced cube gives the state a body"
    );
}
