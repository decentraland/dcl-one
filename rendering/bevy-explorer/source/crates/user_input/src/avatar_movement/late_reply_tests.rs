use std::time::Duration;

use bevy::{
    diagnostic::FrameCountPlugin,
    ecs::{schedule::Schedules, system::RunSystemOnce},
    gizmos::{
        config::{DefaultGizmoConfigGroup, GizmoConfig, GizmoConfigStore},
        gizmos::GizmoStorage,
    },
    gltf::{Gltf, GltfMesh, GltfNode},
    input::{
        keyboard::{Key, KeyboardInput},
        ButtonState, InputPlugin,
    },
    state::app::StatesPlugin,
    time::TimePlugin,
};
use bevy_console::PrintConsoleLine;
use common::{
    inputs::InputMap,
    rpc::RpcCallEvent,
    structs::{CurrentRealm, CursorLocks, PreviewMode},
};
use comms::{
    global_crdt::{CrdtContexts, SceneMissedGlobalUpdates, SceneRealms},
    SceneRoomConnection, ServerSceneRooms,
};
use dcl_component::proto_components::sdk::components::{
    common::{InputAction, PointerEventType},
    pb_raycast, PbPointerEventsResult, PbRaycast,
};
use dcl_types::{
    interface::CrdtStore, RendererResponse, SceneCensus, SceneElapsedTime, SceneId, SceneResponse,
    SceneWake,
};
use input_manager::{CumulativeAxisData, InputManagerPlugin, InputPriorities};
use ipfs::IpfsIoPlugin;
use rapier3d_f64::prelude::ColliderBuilder;
use scene_runner::{
    initialize_scene::{LiveScenes, PortableKind, PortableSource},
    renderer_context::SceneState,
    update_scene::raycast_budget::RaycastStats,
    update_world::raycast::Raycast,
    DeletedSceneEntities, SceneRunnerPlugin, SceneThreadHandle,
};
use system_bridge::SystemApi;

use super::*;

const FRAME: u32 = 7;
const START: Vec3 = Vec3::new(8.0, 0.0, -8.0);

/// The scene runner and the movement plugin after a frame's `Update`: the movement scene has been
/// sent the frame's tick, and the player still has the reply to the one before. `PostUpdate` holds
/// what the movement plugin adds to it, and nothing else runs.
fn app() -> (App, Entity, Entity) {
    let mut app = App::new();
    app.add_plugins((
        IpfsIoPlugin {
            preview: false,
            starting_realm: None,
            content_server_override: None,
            num_slots: 1,
        },
        AssetPlugin::default(),
        StatesPlugin,
        FrameCountPlugin,
        TimePlugin,
    ))
    .init_asset::<Image>()
    .init_asset::<Shader>()
    .init_asset::<Mesh>()
    .add_plugins(SceneRunnerPlugin);
    app.world_mut()
        .resource_mut::<Schedules>()
        .remove(PostUpdate);
    app.add_plugins(AvatarMovementPlugin)
        .init_resource::<AppConfig>()
        .init_resource::<ButtonInput<KeyCode>>()
        .init_resource::<ButtonInput<MouseButton>>()
        .init_resource::<CumulativeAxisData>()
        .init_resource::<CurrentRealm>()
        .init_resource::<EngineMovementControl>()
        .init_resource::<InputMap>()
        .init_resource::<InputPriorities>()
        .init_resource::<PreviewMode>()
        .init_resource::<SceneRealms>()
        .init_resource::<SceneRoomConnection>()
        .init_resource::<ServerSceneRooms>()
        .insert_resource(FrameCount(FRAME))
        .add_event::<PrintConsoleLine>()
        .add_event::<RpcCallEvent>()
        .add_event::<SceneMissedGlobalUpdates>();
    let world = app.world_mut();
    world
        .resource_mut::<Time>()
        .advance_by(Duration::from_millis(20));

    let scene = world.spawn_empty().id();
    let mut context = RendererSceneContext::new(
        SceneId(scene),
        String::new(),
        String::new(),
        true,
        1,
        String::new(),
        IVec2::ZERO,
        default(),
        Vec::new(),
        default(),
        Vec::new(),
        scene,
        0.0,
        false,
        "",
        false,
        false,
    );
    context.state = SceneState::Live {
        handle: SceneThreadHandle {
            sender: tokio::sync::mpsc::unbounded_channel().0,
            kill_guard: None,
            wake: SceneWake::default(),
        },
        in_flight: true,
    };
    context.last_sent = 1.0;
    context.last_update_frame = FRAME - 1;
    let of_player = SceneEntity {
        root: scene,
        scene_id: SceneId(scene),
        id: SceneEntityId::PLAYER,
    };
    let entity = world.spawn((of_player, AvatarMovement::default())).id();
    context.associate_bevy_entity(SceneEntityId::PLAYER, entity);
    let deleted = DeletedSceneEntities::default();
    world.entity_mut(scene).insert((context, deleted));
    let mut live = world.resource_mut::<LiveScenes>();
    live.scenes.insert(String::new(), scene);
    let source = PortableSource {
        pid: String::new(),
        parent_scene: None,
        ens: None,
        super_user: false,
        kind: PortableKind::Startup,
        realm_name: None,
    };
    let mut portables = world.resource_mut::<PortableScenes>();
    portables.insert(String::new(), source);

    let player = world
        .spawn((
            PrimaryUser::default(),
            ActivePlayerComponent::<AvatarMovement> {
                scene,
                entity,
                scene_last_update: FRAME - 1,
                scene_start_tick: 1,
                scene_is_portable: true,
                initiated_at: 0.5,
                component: default(),
            },
            AvatarDynamicState::default(),
            GroundCollider::default(),
            Transform::from_translation(START),
            GlobalTransform::from_translation(START),
        ))
        .id();
    world.insert_resource(PrimaryPlayerRes(player));
    pick_movement(world);
    world.run_system_once(update_priority_scene).unwrap();
    let mut updates = world.resource_mut::<SceneUpdates>();
    assert_eq!(updates.movement_scene.entity, Some(scene));
    updates.jobs_in_flight.insert(scene);
    (app, scene, player)
}

/// The scene's reply arrives: it walks, with the sound of a step.
fn reply(app: &mut App, scene: Entity) {
    let movement = PbAvatarMovement {
        velocity: Some(Vector3::world_vec_from_vec3(&Vec3::X)),
        animation: Some(MovementAnimation {
            transition_seconds: Some(0.4),
            ..walk(Some(0.5), "step")
        }),
        ..default()
    };
    let mut data = Vec::new();
    DclWriter::new(&mut data).write(&movement);
    let mut crdt = CrdtStore::default();
    crdt.force_update(
        SceneComponentId::AVATAR_MOVEMENT,
        CrdtType::LWW_ENT,
        SceneEntityId::PLAYER,
        Some(&mut DclReader::new(&data)),
    );
    send(app, scene, crdt);
}

fn send(app: &mut App, scene: Entity, crdt: CrdtStore) {
    let census = SceneCensus {
        born: default(),
        died: default(),
    };
    let time = SceneElapsedTime(1.0);
    let reply = SceneResponse::Ok(census, crdt, time, Vec::new(), default());
    let sender = app.world().resource::<SceneUpdates>().sender.clone();
    assert!(sender.try_send((SceneId(scene), reply)).is_ok());
}

fn walk(seek: Option<f32>, sound: &str) -> MovementAnimation {
    MovementAnimation {
        src: "Walk.glb".to_owned(),
        playback_time: seek,
        sounds: vec![sound.to_owned()],
        ..default()
    }
}

#[test]
fn a_reply_after_the_scene_loop_moves_the_player_in_its_frame() {
    let (mut app, scene, player) = app();
    reply(&mut app, scene);
    app.world_mut().run_schedule(PostUpdate);
    let moved = app.world().get::<Transform>(player).unwrap().translation - START;
    assert!(moved.abs_diff_eq(Vec3::X * 0.02, 1e-4), "{moved}");
}

#[test]
fn a_reply_without_a_movement_after_a_late_one_stops_the_player() {
    for late in [true, false] {
        let (mut app, scene, player) = app();
        reply(&mut app, scene);
        app.world_mut().run_schedule(PostUpdate);
        let position = app.world().get::<Transform>(player).unwrap().translation;

        app.world_mut().resource_mut::<FrameCount>().0 += 1;
        if late {
            pick_movement(app.world_mut());
            send(&mut app, scene, default());
        } else {
            send(&mut app, scene, default());
            // stands in for the scene loop
            take_late_reply(app.world_mut());
            pick_movement(app.world_mut());
        }
        app.world_mut().run_schedule(PostUpdate);
        let stopped = app.world().get::<Transform>(player).unwrap().translation;
        assert!(stopped.abs_diff_eq(position, 1e-4), "late: {late}");
    }
}

#[test]
fn a_late_reply_replaced_before_its_animation_plays_leaves_its_sounds_seek_and_fade() {
    // whether a newer reply is played next, its clip and sound, and what plays of the two
    for (newer, src, sound, seek, fade, sounds) in [
        (true, "Walk.glb", "land", Some(0.5), 0.4, "step land"),
        (true, "Jump.glb", "land", None, 0.1, "step land"),
        (true, "Walk.glb", "step", Some(0.5), 0.4, "step"),
        (false, "Walk.glb", "land", None, 0.1, "land"),
    ] {
        let (mut app, scene, player) = app();
        reply(&mut app, scene);
        app.world_mut().run_schedule(PostUpdate);

        let world = app.world_mut();
        world.resource_mut::<FrameCount>().0 += 1;
        let mut active = world
            .get_mut::<ActivePlayerComponent<AvatarMovement>>(player)
            .unwrap();
        active.scene_last_update += u32::from(newer);
        active.component.animation = Some(MovementAnimation {
            src: src.to_owned(),
            transition_seconds: Some(0.1),
            ..walk(None, sound)
        });
        world.run_system_once(add_unplayed_animation).unwrap();
        let active = world.get::<ActivePlayerComponent<AvatarMovement>>(player);
        let played = active.unwrap().component.animation.as_ref().unwrap();
        assert_eq!(played.playback_time, seek);
        assert_eq!(played.transition_seconds, Some(fade));
        assert_eq!(played.sounds.join(" "), sounds);
    }
}

#[test]
fn a_reply_plays_no_more_sounds_than_the_limit() {
    let mut animation = walk(None, "step");
    animation.sounds = (0..=MAX_SOUNDS).map(|sound| sound.to_string()).collect();
    let first = animation.sounds[..MAX_SOUNDS].to_vec();
    let movement = AvatarMovement::from(PbAvatarMovement {
        animation: Some(animation),
        ..default()
    });
    assert_eq!(movement.animation.unwrap().sounds, first);
}

#[test]
fn a_scene_whose_entities_have_colliders_keeps_to_the_loop() {
    let (mut app, scene, _) = app();
    let world = app.world_mut();
    let entity = world.spawn_empty().id();
    world.entity_mut(scene).insert(SceneColliderData::default());
    // the floor of a scene's parcel, which a portable has too, belongs to no entity
    for (index, owner, late) in [(0, None, Some(scene)), (1, Some(entity), None)] {
        let id = ColliderId::new(SceneEntityId::ROOT, None, index);
        let collider = ColliderBuilder::cuboid(1.0, 1.0, 1.0).build();
        let mut colliders = world.get_mut::<SceneColliderData>(scene).unwrap();
        colliders.set_collider(&id, collider, owner);
        world.run_system_once(update_priority_scene).unwrap();
        let updates = world.resource::<SceneUpdates>();
        assert_eq!(updates.movement_scene.entity, late);
    }
}

/// What the movement scene is sent in the next frame's `PreUpdate`, which W goes down in, with a
/// HUD surface that takes the keys if `hud_focus`.
fn sent_before_the_loop(hud_focus: bool) -> (App, CrdtStore) {
    let (mut app, scene, _) = app();
    app.add_plugins((InputPlugin, InputManagerPlugin))
        .init_resource::<Assets<Gltf>>()
        .init_resource::<Assets<GltfMesh>>()
        .init_resource::<Assets<GltfNode>>()
        .init_resource::<CrdtContexts>()
        .init_resource::<CursorLocks>()
        .init_resource::<GizmoStorage<DefaultGizmoConfigGroup, ()>>()
        .add_event::<SystemApi>();
    let world = app.world_mut();
    let mut gizmos = GizmoConfigStore::default();
    gizmos.insert(GizmoConfig::default(), DefaultGizmoConfigGroup);
    world.insert_resource(gizmos);

    let (sender, mut ticks) = tokio::sync::mpsc::unbounded_channel();
    let mut context = world.get_mut::<RendererSceneContext>(scene).unwrap();
    context.state = SceneState::Live {
        handle: SceneThreadHandle {
            sender,
            kill_guard: None,
            wake: SceneWake::default(),
        },
        in_flight: false,
    };
    context.last_sent = 0.0;
    world.entity_mut(scene).insert((
        GlobalTransform::default(),
        SceneColliderData::default(),
        MovementPeriod {
            requested_velocity: Some(Vector3::world_vec_from_vec3(&Vec3::X)),
            ..default()
        },
    ));
    world
        .resource_mut::<SceneUpdates>()
        .jobs_in_flight
        .remove(&scene);
    let down = pb_raycast::Direction::GlobalDirection(Vector3::world_vec_from_vec3(&Vec3::NEG_Y));
    world.spawn((
        SceneEntity {
            root: scene,
            scene_id: SceneId(scene),
            id: RAY,
        },
        Raycast::from(PbRaycast {
            direction: Some(down),
            max_distance: 1.0,
            ..default()
        }),
        GlobalTransform::default(),
    ));

    world.send_event(KeyboardInput {
        key_code: KeyCode::KeyW,
        logical_key: Key::Character("w".into()),
        state: ButtonState::Pressed,
        text: None,
        repeat: false,
        window: Entity::PLACEHOLDER,
    });
    if hud_focus {
        world.send_event(SystemApi::SetUiFocus {
            ui: true,
            text: false,
            scroll: false,
            covered: false,
            menu: None,
        });
    }
    world.run_schedule(PreUpdate);
    let Ok(RendererResponse::Ok(tick, ..)) = ticks.try_recv() else {
        panic!("no tick was sent before the loop");
    };
    (app, tick)
}

const RAY: SceneEntityId = SceneEntityId {
    id: 512,
    generation: 0,
};

/// The buttons a tick tells the scene went down.
fn pressed(tick: &CrdtStore) -> Vec<InputAction> {
    let results = tick.go.get(&SceneComponentId::POINTER_RESULT);
    let results = results.and_then(|results| results.0.get(&SceneEntityId::ROOT));
    let results = results.into_iter().flatten().map(|entry| {
        let mut data = DclReader::new(&entry.data);
        data.read::<PbPointerEventsResult>().unwrap()
    });
    results
        .filter(|result| result.state() == PointerEventType::PetDown)
        .map(|result| result.button())
        .collect()
}

#[test]
fn the_tick_before_the_loop_has_the_frames_keys_and_what_the_scene_moves_by() {
    let (app, tick) = sent_before_the_loop(false);
    assert_eq!(pressed(&tick), [InputAction::IaForward]);

    let info = &tick.lww[&SceneComponentId::AVATAR_MOVEMENT_INFO].last_write;
    let info = DclReader::new(&info[&SceneEntityId::PLAYER].data)
        .read::<PbAvatarMovementInfo>()
        .unwrap();
    assert!(info.controlled);
    let applied = info.requested_velocity.unwrap().world_vec_to_vec3();
    assert_eq!(applied, Vec3::X);

    let rays = &tick.lww[&SceneComponentId::RAYCAST_RESULT].last_write;
    assert!(rays.contains_key(&RAY));
    assert_eq!(app.world().resource::<RaycastStats>().uncapped.ran, 1);
}

#[test]
fn a_key_the_hud_takes_in_its_frame_is_not_in_the_tick() {
    let (app, tick) = sent_before_the_loop(true);
    assert!(pressed(&tick).is_empty());

    // by the schedule, not by chance: what takes the keys and what sends them are ordered
    let schedules = app.world().resource::<Schedules>();
    let schedule = schedules.get(PreUpdate).unwrap();
    let ids = ["handle_set_ui_focus", "send_action_events"].map(|name| {
        let mut systems = schedule.systems().unwrap();
        let found = systems.find(|(_, system)| system.name().contains(name));
        let (id, _) = found.unwrap();
        id
    });
    let unordered = schedule.graph().conflicting_systems();
    assert!(!unordered
        .iter()
        .any(|(a, b, _)| ids.contains(a) && ids.contains(b)));
}

/// `/late_reply off`: the reply waits for the next loop.
#[test]
fn without_the_late_replies_the_player_stays_in_the_frame() {
    let (mut app, scene, player) = app();
    let mut updates = app.world_mut().resource_mut::<SceneUpdates>();
    updates.movement_scene.measure.mode = scene_runner::movement_scene::measure::Mode::Off;
    reply(&mut app, scene);
    app.world_mut().run_schedule(PostUpdate);
    let at = app.world().get::<Transform>(player).unwrap().translation;
    assert_eq!(at, START);
}
