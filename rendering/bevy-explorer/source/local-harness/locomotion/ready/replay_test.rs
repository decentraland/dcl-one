use super::*;
use bevy::{ecs::schedule::ExecutorKind, math::Vec3Swizzles};
use dcl_component::{FromDclReader, SceneCrdtTimestamp};
use dcl_types::{
    interface::CrdtStore, SceneCensus, SceneElapsedTime, SceneId, SceneLogLevel, SceneLogMessage,
    SceneResponse, SceneResponseSender,
};
use scene_material::SceneBounds;
use scene_runner::{
    initialize_scene::{LiveScenes, PointerResult, PortableSource, ScenePointers},
    ready_replay_probe as probe,
    DeletedSceneEntities,
};
use std::time::Duration;

const REPLY_SHA256: &str = "cd64a8e85cc9bc8f1c852ac49a0d746eb63f968cd8e19a19d6795e76c96c5cf3";
const PREVIOUS_SHA256: &str = "ca74775a7d51d1b0387dbeea9fb8d9d6bc87bde4632095e7899f6952300066be";
const FRAME: u32 = 1302;
const SCENE_TICK: u32 = 1159;
const PRIOR_STAMP: SceneCrdtTimestamp = SceneCrdtTimestamp(1157);
const STEP_SECONDS: f64 = 0.018_859_863;
const OWNER: &str = "fixture-controller";
const FLOOR: &str = "fixture-floor";
const LIMIT_MM: f32 = 0.1;

fn bytes(text: &str) -> Vec<u8> {
    text.split_whitespace()
        .map(|pair| {
            assert_eq!(pair.len(), 2);
            u8::from_str_radix(pair, 16).unwrap()
        })
        .collect()
}

fn movement_store(movement: &[u8], stamp: SceneCrdtTimestamp) -> CrdtStore {
    let mut store = CrdtStore::default();
    assert!(store.try_update(
        SceneComponentId::AVATAR_MOVEMENT,
        CrdtType::LWW_ENT,
        SceneEntityId::PLAYER,
        stamp,
        Some(&mut DclReader::new(movement))
    ));
    store
}

fn read_capture(packet: &[u8]) -> (SceneResponse, f64, SceneCrdtTimestamp) {
    // The pinned capture is the relay's MessagePack {Response: {Ok: [...]}}.
    // Verify its fixed structure before copying the captured CRDT and log into
    // the same typed response the relay ordinarily puts on the engine queue.
    assert_eq!(packet.len(), 320);
    assert_eq!(&packet[..15], b"\x81\xa8Response\x81\xa2Ok\x95");
    assert_eq!(
        &packet[15..30],
        &[0x92, 0x90, 0x90, 0x92, 0x81, 0xcd, 0x05, 0xdd, 0x92, 0x81, 0x92, 1, 0, 0x93, 0xcd]
    );
    let stamp = SceneCrdtTimestamp(u16::from_be_bytes(packet[30..32].try_into().unwrap()).into());
    assert_eq!(stamp, SceneCrdtTimestamp(1158));
    assert_eq!(&packet[32..35], &[0xc3, 0xc4, 55]);
    let encoded_movement = &packet[35..90];
    let movement = PbAvatarMovement::from_reader(&mut DclReader::new(encoded_movement)).unwrap();
    assert_eq!(AvatarMovement::from(movement).requested_velocity(), Vec3::ZERO);
    assert_eq!(&packet[90..96], &[0x91, 0x92, 1, 0, 0x80, 0xcb]);
    let runtime = f64::from_be_bytes(packet[96..104].try_into().unwrap());
    assert!(runtime.is_finite() && runtime > STEP_SECONDS);
    assert_eq!(&packet[104..107], &[0x91, 0x93, 0xcb]);
    let log_time = f64::from_be_bytes(packet[107..115].try_into().unwrap());
    assert_eq!(log_time, runtime);
    assert_eq!(&packet[115..121], b"\xa3Log\xd9\xc6");
    let log = std::str::from_utf8(&packet[121..319]).unwrap();
    assert!(log.starts_with("LOG \"LOCOMOTION_RELEASE_PROBE target_ms=10"));
    assert_eq!(packet[319], 0x90);
    let response = SceneResponse::Ok(
        SceneCensus {
            born: Default::default(),
            died: Default::default(),
        },
        movement_store(encoded_movement, stamp),
        SceneElapsedTime(runtime),
        vec![SceneLogMessage {
            level: SceneLogLevel::Log,
            timestamp: log_time,
            message: log.to_owned(),
        }],
        Default::default(),
    );
    (response, runtime, stamp)
}

fn scene(root: Entity, hash: &str, portable: bool) -> RendererSceneContext {
    RendererSceneContext::new(
        SceneId(root),
        hash.into(),
        String::new(),
        portable,
        1,
        "Ready movement replay".into(),
        IVec2::new(24, 44),
        Default::default(),
        Vec::new(),
        SceneBounds::new(&[], None),
        Vec::new(),
        root,
        1.0,
        false,
        "sdk7",
        false,
        false,
    )
}

fn current_stamp(context: &RendererSceneContext) -> SceneCrdtTimestamp {
    context.crdt_store.lww[&SceneComponentId::AVATAR_MOVEMENT].last_write[&SceneEntityId::PLAYER]
        .timestamp
}

#[test]
fn captured_stop_is_selected_before_the_first_kcc_step() {
    let packet = bytes(include_str!("captured_ready_p10.hex"));
    let previous = bytes(include_str!("captured_ready_previous.hex"));
    let (response, runtime, reply_stamp) = read_capture(&packet);
    let previous_velocity =
        AvatarMovement::from(PbAvatarMovement::from_reader(&mut DclReader::new(&previous)).unwrap());
    let prior_request = previous_velocity.requested_velocity();
    assert_eq!(prior_request, Vec3::NEG_Z * 8.0);

    let mut app = App::new();
    probe::install(&mut app);
    app.add_crdt_lww_component::<PbAvatarMovement, AvatarMovement>(
        SceneComponentId::AVATAR_MOVEMENT,
        ComponentPosition::EntityOnly,
    );
    app.init_resource::<AppConfig>()
        .init_resource::<Time>()
        .init_resource::<AvatarMovementInfo>()
        .init_resource::<LastMovementStep>()
        .init_resource::<CentralCollisions>()
        .init_resource::<PenetrationBounds>()
        .init_resource::<LiveScenes>()
        .init_resource::<PortableScenes>()
        .init_resource::<ScenePointers>()
        .insert_resource(FrameCount(FRAME))
        .insert_resource(EngineMovementControl {
            accept_movement_after: -1.0,
            ..default()
        });

    let world = app.world_mut();
    let start = Vec3::new(384.0, 0.0, -710.0);
    let floor = world.spawn_empty().id();
    let mut colliders = SceneColliderData::default();
    colliders.set_wall(
        &ColliderId::new(SceneEntityId::ROOT, None, 0),
        Vec3::new(start.x, -0.5, start.z),
        Vec3::new(50.0, 0.5, 50.0),
        Quat::IDENTITY,
    );
    world.entity_mut(floor).insert((scene(floor, FLOOR, false), colliders));
    world.resource_mut::<LiveScenes>().scenes.insert(FLOOR.into(), floor);
    let parcel = scene_runner::vec3_to_parcel(start);
    let mut pointers = world.resource_mut::<ScenePointers>();
    pointers.set_realm(parcel, parcel);
    pointers.insert(parcel, PointerResult::Exists { hash: FLOOR.into(), urn: None });

    let owner = world.spawn_empty().id();
    let scene_player = world.spawn((
        previous_velocity.clone(),
        SceneEntity { root: owner, scene_id: SceneId(owner), id: SceneEntityId::PLAYER },
    )).id();
    let mut controller = scene(owner, OWNER, true);
    controller.tick_number = SCENE_TICK;
    controller.last_update_frame = FRAME - 1;
    controller.last_sent = 1.0;
    controller.total_runtime = runtime - STEP_SECONDS;
    assert_eq!(controller.total_runtime + STEP_SECONDS, runtime);
    controller.crdt_store = movement_store(&previous, PRIOR_STAMP);
    controller.associate_bevy_entity(SceneEntityId::PLAYER, scene_player);
    world.entity_mut(owner).insert((controller, DeletedSceneEntities::default()));
    world.resource_mut::<LiveScenes>().scenes.insert(OWNER.into(), owner);
    world.resource_mut::<PortableScenes>()
        .insert(OWNER.into(), PortableSource::new(OWNER.into(), None, None, false));

    let player = world.spawn((
        PrimaryUser::default(),
        AvatarDynamicState::default(),
        GroundCollider::default(),
        Transform::from_translation(start),
        GlobalTransform::from_translation(start),
        ActivePlayerComponent {
            scene: owner,
            entity: scene_player,
            scene_last_update: FRAME - 1,
            scene_start_tick: 1,
            scene_is_portable: true,
            initiated_at: 1.0,
            component: previous_velocity,
        },
    )).id();
    world.insert_resource(PrimaryPlayerRes(player));

    let mut priority = Schedule::default();
    priority.set_executor_kind(ExecutorKind::SingleThreaded);
    priority.add_systems(update_priority_scene);
    priority.run(world);
    assert_eq!(world.resource::<SceneUpdates>().priority_scenes.get("movement_controller"), Some(&owner));
    probe::mark_dispatched(world, owner, STEP_SECONDS);
    let mut kcc = Schedule::default();
    kcc.set_executor_kind(ExecutorKind::SingleThreaded);
    kcc.add_systems((
        ActivePlayerComponent::<AvatarMovement>::pick_latest_frame_only_by_priority,
        apply_movement,
    ).chain());

    probe::receive_ordinary(world);
    let waiting = world.get::<RendererSceneContext>(owner).unwrap();
    assert_eq!(current_stamp(waiting), PRIOR_STAMP);
    assert!(waiting.in_flight());
    assert_eq!(waiting.tick_number, SCENE_TICK);
    let sender = SceneResponseSender::new(SceneId(owner), world.resource::<SceneUpdates>().sender.clone());
    sender.try_send(response).unwrap();
    probe::receive_before_picker(world);

    world.resource_mut::<Time>().advance_by(Duration::from_secs_f64(STEP_SECONDS));
    kcc.run(world);
    let first = world.get::<Transform>(player).unwrap().translation;
    let first_request = world.resource::<LastMovementStep>().requested_velocity.unwrap().world_vec_to_vec3();
    let first_mm = (first - start).xz().length() * 1000.0;
    let first_stamp = current_stamp(world.get::<RendererSceneContext>(owner).unwrap());

    world.resource_mut::<FrameCount>().0 += 1;
    world.resource_mut::<Time>().advance_by(Duration::from_secs_f64(STEP_SECONDS));
    probe::receive_ordinary(world);
    kcc.run(world);
    let second = world.get::<Transform>(player).unwrap().translation;
    let second_mm = (second - first).xz().length() * 1000.0;
    let second_request = world.resource::<LastMovementStep>().requested_velocity.unwrap().world_vec_to_vec3();
    let finished = world.get::<RendererSceneContext>(owner).unwrap();
    let received_frame = finished.last_update_frame;

    // Verify the fixture and both executions before classifying a result.
    assert_eq!(finished.tick_number, SCENE_TICK + 1);
    assert_eq!(finished.total_runtime, runtime);
    assert_eq!(current_stamp(finished), reply_stamp);
    assert!(!finished.in_flight());
    assert!(!world.resource::<SceneUpdates>().jobs_in_flight.contains(&owner));
    assert_eq!(world.get::<ActivePlayerComponent<AvatarMovement>>(player).unwrap().scene(), owner);
    assert!(second_mm <= LIMIT_MM && second_request == Vec3::ZERO);
    assert!(first.y.abs() < 0.001 && second.y.abs() < 0.001);
    if probe::ARM == "base" {
        assert_eq!(received_frame, FRAME + 1);
        assert_eq!(first_stamp, PRIOR_STAMP);
        assert_eq!(first_request, prior_request);
        assert!((first_mm - prior_request.length() * STEP_SECONDS as f32 * 1000.0).abs() < 0.25);
    } else {
        assert_eq!(received_frame, FRAME);
        assert_eq!(first_stamp, reply_stamp);
        assert_eq!(first_request, Vec3::ZERO);
    }

    let passed = first_mm <= LIMIT_MM && received_frame == FRAME;
    println!("READY_MOVEMENT_JSON {}", serde_json::json!({
        "schema": 1,
        "scenario": "captured-p10-stop",
        "arm": probe::ARM,
        "result": if passed { "green" } else { "red" },
        "reply_sha256": REPLY_SHA256,
        "previous_sha256": PREVIOUS_SHA256,
        "step_ms": STEP_SECONDS * 1000.0,
        "first_frame": FRAME,
        "received_frame": received_frame,
        "previous_stamp": PRIOR_STAMP.0,
        "first_stamp": first_stamp.0,
        "reply_stamp": reply_stamp.0,
        "first_request_mps": first_request.to_array(),
        "second_request_mps": second_request.to_array(),
        "first_horizontal_mm": first_mm,
        "second_horizontal_mm": second_mm,
    }));
    assert!(passed, "READY_MOVEMENT_ASSERTION: captured stop must reach the first KCC step");
}
