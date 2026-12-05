//! Times `update_avatar_modifier_area` over players that stand still in a scene, with modifier
//! areas around them, away from them and in the scene next door. Run in release:
//! `cargo test --release -p scene_runner --lib -- --ignored --nocapture --test-threads=1 avatar_modifier_area::bench::`

use bevy::platform::time::Instant;

use bevy::platform::collections::HashSet;
use common::{
    rpc::RpcCallEvent,
    structs::{AppConfig, CurrentRealm, NoRenderApp, PermissionUsed, PreviewMode, PrimaryCamera},
};
use comms::{
    chat_reaction::ChatReactionEvent,
    global_crdt::{CrdtContexts, GlobalCrdtPlugin, GlobalCrdtState, PlayerMessage, PlayerUpdate},
    scene_messages::SceneMessageTraffic,
    SceneRoomConnection, ServerSceneRooms, TransportType,
};
use dcl_component::proto_components::{common::Vector3, kernel::comms::rfc4};
use dcl_types::SceneId;
use system_bridge::SystemApi;

use super::*;
use crate::{
    initialize_scene::{LiveScenes, PointerResult, PortableScenes, PARCEL_SIZE},
    permissions::PermissionManager,
};

#[derive(Clone, Copy)]
enum Areas {
    None,
    /// In the players' scene, around all of them.
    Around(usize),
    /// In the players' scene, 50 m above them.
    Away(usize),
    /// In the scene next door, which the local player is not in.
    NextDoor(usize),
}

fn centre_of(parcel: IVec2) -> Vec3 {
    Vec3::new(
        parcel.x as f32 * PARCEL_SIZE + 8.0,
        0.0,
        -(parcel.y as f32 * PARCEL_SIZE + 8.0),
    )
}

fn spawn_scene(app: &mut App, hash: &str, parcel: IVec2) -> Entity {
    let scene = app.world_mut().spawn_empty().id();
    let context = RendererSceneContext::new(
        SceneId::DUMMY,
        hash.to_owned(),
        "storage_root".to_owned(),
        false,
        0,
        "title".to_owned(),
        parcel,
        HashSet::from_iter([parcel]),
        vec![],
        Default::default(),
        vec![],
        scene,
        0.0,
        false,
        "sdk_version",
        false,
        false,
    );
    app.world_mut().entity_mut(scene).insert(context);
    app.world_mut()
        .resource_mut::<LiveScenes>()
        .scenes
        .insert(hash.to_owned(), scene);
    app.world_mut().resource_mut::<ScenePointers>().insert(
        parcel,
        PointerResult::Exists {
            hash: hash.to_owned(),
            urn: None,
        },
    );
    scene
}

/// The local player and `players - 1` remote ones on a grid inside parcel 0,0 of the scene
/// "parcel", the scene "next door" on parcel 1,0, and `areas`.
fn app(players: usize, areas: Areas) -> App {
    let mut app = App::new();
    app.insert_resource(NoRenderApp)
        .init_resource::<Time>()
        .init_resource::<CurrentRealm>()
        .init_resource::<PreviewMode>()
        .init_resource::<SceneRoomConnection>()
        .init_resource::<ServerSceneRooms>()
        .init_resource::<SceneMessageTraffic>()
        .init_resource::<comms::SceneAdmission>()
        .init_resource::<ScenePointers>()
        .init_resource::<LiveScenes>()
        .init_resource::<PortableScenes>()
        .init_resource::<AppConfig>()
        .init_resource::<PermissionManager>()
        .init_resource::<wallet::Wallet>()
        .add_event::<RpcCallEvent>()
        .add_event::<ChatReactionEvent>()
        .add_event::<SystemApi>()
        .add_event::<PermissionUsed>()
        .add_plugins(GlobalCrdtPlugin);

    let parcel = spawn_scene(&mut app, "parcel", IVec2::ZERO);
    let next_door = spawn_scene(&mut app, "next door", IVec2::new(1, 0));

    // the remote players arrive as they do from a transport, which makes their entities
    let context = app.world().resource::<CrdtContexts>().shared();
    let sender = app
        .world()
        .get::<GlobalCrdtState>(context)
        .unwrap()
        .get_sender();
    let (transport_sender, _) = tokio::sync::mpsc::channel(1);
    let transport = app
        .world_mut()
        .spawn(Transport {
            transport_type: TransportType::Pulse,
            sender: transport_sender,
            control: None,
            context,
        })
        .id();
    for remote in 1..players {
        let arrival = PlayerMessage::Movement {
            movement: Box::new(rfc4::Movement {
                position_x: 1.0,
                ..Default::default()
            }),
            teleport: true,
            timestamp: 1.0,
        };
        for message in [PlayerMessage::Joined, arrival] {
            let update = PlayerUpdate {
                transport_id: transport,
                address: format!("0x{remote:040x}").parse().unwrap(),
                message,
            };
            sender.try_send(update.into()).unwrap();
        }
    }
    app.update();

    let world = app.world_mut();
    let local = world.spawn(PrimaryUser::default()).id();
    world.insert_resource(PrimaryPlayerRes(local));
    world.spawn(PrimaryCamera::default());
    let mut all = vec![local];
    all.extend(
        world
            .query_filtered::<Entity, With<ForeignPlayer>>()
            .iter(world),
    );
    assert_eq!(all.len(), players);
    for (index, player) in all.into_iter().enumerate() {
        let at = centre_of(IVec2::ZERO)
            + Vec3::new(
                (index % 10) as f32 * 1.2 - 5.4,
                0.0,
                (index / 10) as f32 * 1.2 - 5.4,
            );
        world.entity_mut(player).insert((
            PlayerModifiers::default(),
            GlobalTransform::from_translation(at),
        ));
    }

    let (count, scene, at, size) = match areas {
        Areas::None => (0, parcel, Vec3::ZERO, 0.0),
        Areas::Around(count) => (count, parcel, centre_of(IVec2::ZERO), 16.0),
        Areas::Away(count) => (count, parcel, centre_of(IVec2::ZERO) + Vec3::Y * 50.0, 2.0),
        Areas::NextDoor(count) => (count, next_door, centre_of(IVec2::new(1, 0)), 4.0),
    };
    for area in 0..count {
        world.spawn((
            SceneEntity {
                root: scene,
                scene_id: SceneId::DUMMY,
                id: SceneEntityId::from_proto_u32(700 + area as u32),
            },
            AvatarModifierArea(PbAvatarModifierArea {
                area: Some(Vector3 {
                    x: size,
                    y: size,
                    z: size,
                }),
                modifiers: vec![
                    AvatarModifierType::AmtHideAvatars as i32,
                    AvatarModifierType::AmtDisablePassports as i32,
                ],
                ..Default::default()
            }),
            GlobalTransform::from_translation(at),
        ));
    }
    app
}

fn measure(case: &str, players: usize, areas: Areas, runs: u32) {
    let mut app = app(players, areas);
    let world = app.world_mut();
    let mut update = IntoSystem::into_system(update_avatar_modifier_area);
    update.initialize(world);
    for _ in 0..runs / 10 {
        update.run((), world);
    }
    let start = Instant::now();
    for _ in 0..runs {
        update.run((), world);
    }
    let nanos = start.elapsed().as_secs_f64() * 1e9 / f64::from(runs);
    println!(
        "bench scene_runner | update_avatar_modifier_area, {case}, steady | {nanos:.1} ns per run"
    );

    let hidden = world
        .query::<&PlayerModifiers>()
        .iter(world)
        .filter(|modifiers| modifiers.hide)
        .count();
    let expected = if matches!(areas, Areas::Around(_)) {
        players
    } else {
        0
    };
    assert_eq!(hidden, expected);
}

#[test]
#[ignore = "benchmark"]
fn update_avatar_modifier_area_frames() {
    measure("1 player, no area", 1, Areas::None, 300_000);
    measure(
        "1 player, 1 area away from the player",
        1,
        Areas::Away(1),
        300_000,
    );
    measure(
        "1 player, 30 areas around the player",
        1,
        Areas::Around(30),
        200_000,
    );
    measure("100 players, no area", 100, Areas::None, 100_000);
    measure(
        "100 players, 30 areas away from the players",
        100,
        Areas::Away(30),
        20_000,
    );
    measure(
        "100 players, 30 areas around the players",
        100,
        Areas::Around(30),
        10_000,
    );
    measure(
        "100 players, 50 areas in the scene next door",
        100,
        Areas::NextDoor(50),
        50_000,
    );
}
