//! `AvatarMovementInfo.hidden`: what the scenes are told of the player's avatar, against the
//! player's visibility.

use bevy::{app::Propagate, render::view::RenderLayers};
use common::structs::{CurrentRealm, HidePlayerAvatar, PermissionUsed, PreviewMode, PrimaryCamera};
use dcl_component::proto_components::sdk::components::{AvatarModifierType, PbAvatarModifierArea};
use dcl_types::SceneId;
use scene_runner::{
    initialize_scene::{LiveScenes, PointerResult, PortableScenes, ScenePointers},
    permissions::PermissionManager,
    update_world::avatar_modifier_area::{update_avatar_modifier_area, AvatarModifierArea},
};

use super::*;

/// Where the area that hides avatars stands, in the scene's parcel (0, 0).
const IN_THE_AREA: Vec3 = Vec3::new(8.0, 0.0, -8.0);
/// In the same parcel, clear of the area.
const OUTSIDE_THE_AREA: Vec3 = Vec3::new(2.0, 0.0, -2.0);

/// The scene's areas, the player's visibility and the movement info of each frame, in that order,
/// with the player at `at` in a scene whose area hides avatars around [`IN_THE_AREA`]. Returns
/// the app, the player and the scene.
fn app_with_a_hiding_area(at: Vec3) -> (App, Entity, Entity) {
    let mut app = App::new();
    app.init_resource::<ScenePointers>()
        .init_resource::<LiveScenes>()
        .init_resource::<PortableScenes>()
        .init_resource::<AppConfig>()
        .init_resource::<CurrentRealm>()
        .init_resource::<PreviewMode>()
        .init_resource::<comms::SceneAdmission>()
        .init_resource::<wallet::Wallet>()
        .init_resource::<PermissionManager>()
        .init_resource::<Time>()
        .init_resource::<AvatarMovementInfo>()
        .init_resource::<SceneDrivenAnimationFeedback>()
        .init_resource::<EngineMovementControl>()
        .add_event::<PermissionUsed>()
        .add_systems(
            Update,
            (
                update_avatar_modifier_area,
                crate::manage_player_visibility,
                broadcast_movement_info,
            )
                .chain(),
        );

    let player = app
        .world_mut()
        .spawn((
            PrimaryUser::default(),
            GlobalTransform::from_translation(at),
            Visibility::Inherited,
            Propagate(RenderLayers::default()),
        ))
        .id();
    app.insert_resource(PrimaryPlayerRes(player));
    app.world_mut().spawn((
        PrimaryCamera::default(),
        GlobalTransform::from_translation(at + Vec3::new(0.0, 2.0, 4.0)),
    ));

    let scene = app.world_mut().spawn(MovementPeriod::default()).id();
    let context = RendererSceneContext::new(
        SceneId::DUMMY,
        "scene".to_owned(),
        "storage_root".to_owned(),
        false,
        0,
        "title".to_owned(),
        IVec2::ZERO,
        HashSet::from_iter([IVec2::ZERO]),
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
        .insert("scene".to_owned(), scene);
    app.world_mut().resource_mut::<ScenePointers>().insert(
        IVec2::ZERO,
        PointerResult::Exists {
            hash: "scene".to_owned(),
            urn: None,
        },
    );
    app.world_mut().spawn((
        SceneEntity {
            root: scene,
            scene_id: SceneId::DUMMY,
            id: SceneEntityId::from_proto_u32(600),
        },
        AvatarModifierArea(PbAvatarModifierArea {
            area: Some(Vector3 {
                x: 4.0,
                y: 4.0,
                z: 4.0,
            }),
            modifiers: vec![AvatarModifierType::AmtHideAvatars as i32],
            ..Default::default()
        }),
        GlobalTransform::from_translation(IN_THE_AREA),
    ));

    // the player's modifiers, the area's permission and the area itself each take a frame
    for _ in 0..4 {
        app.update();
    }
    (app, player, scene)
}

/// What the scene was last told: whether the player's avatar is hidden.
fn told_hidden(app: &App, scene: Entity) -> bool {
    let context = app.world().get::<RendererSceneContext>(scene).unwrap();
    let entry = context
        .crdt_store
        .lww
        .get(&SceneComponentId::AVATAR_MOVEMENT_INFO)
        .and_then(|state| state.last_write.get(&SceneEntityId::PLAYER))
        .expect("the scene was sent the movement info");
    DclReader::new(entry.data.as_slice())
        .read::<PbAvatarMovementInfo>()
        .unwrap()
        .hidden
}

fn drawn(app: &App, player: Entity) -> bool {
    *app.world().get::<Visibility>(player).unwrap() != Visibility::Hidden
}

fn move_player(app: &mut App, player: Entity, to: Vec3) {
    *app.world_mut().get_mut::<GlobalTransform>(player).unwrap() =
        GlobalTransform::from_translation(to);
    app.update();
    app.update();
}

#[test]
fn the_scenes_are_told_the_avatar_is_hidden_while_an_area_hides_it() {
    let (mut app, player, scene) = app_with_a_hiding_area(IN_THE_AREA);
    assert!(!drawn(&app, player));
    assert!(told_hidden(&app, scene));

    move_player(&mut app, player, OUTSIDE_THE_AREA);
    assert!(drawn(&app, player));
    assert!(!told_hidden(&app, scene));

    move_player(&mut app, player, IN_THE_AREA);
    assert!(!drawn(&app, player));
    assert!(told_hidden(&app, scene));
}

#[test]
fn the_scenes_are_told_the_avatar_is_hidden_out_of_the_world() {
    let (mut app, player, scene) = app_with_a_hiding_area(OUTSIDE_THE_AREA);
    assert!(drawn(&app, player));
    assert!(!told_hidden(&app, scene));

    app.world_mut()
        .entity_mut(player)
        .insert(OutOfWorld::default());
    app.update();
    assert!(!drawn(&app, player));
    assert!(told_hidden(&app, scene));

    app.world_mut().entity_mut(player).remove::<OutOfWorld>();
    app.update();
    assert!(drawn(&app, player));
    assert!(!told_hidden(&app, scene));
}

/// The debug view changes only what is drawn: the scenes, and so the sounds sent to other players,
/// go on as without it. An area that hides the avatar is told all the same under the view.
#[test]
fn a_debug_view_does_not_tell_the_scenes_the_avatar_is_hidden() {
    let (mut app, player, scene) = app_with_a_hiding_area(OUTSIDE_THE_AREA);
    app.world_mut().entity_mut(player).insert(HidePlayerAvatar);
    app.update();
    assert!(!drawn(&app, player));
    assert!(!told_hidden(&app, scene));

    move_player(&mut app, player, IN_THE_AREA);
    assert!(!drawn(&app, player));
    assert!(told_hidden(&app, scene));
}

/// Puts the camera where a first-person view takes it, at the avatar's head.
fn camera_at_the_head(app: &mut App, player: Entity) {
    let head = app
        .world()
        .get::<GlobalTransform>(player)
        .unwrap()
        .translation()
        + Vec3::Y * crate::camera_zoom::FOCUS_HEIGHT;
    let world = app.world_mut();
    let mut cameras = world.query_filtered::<&mut GlobalTransform, With<PrimaryCamera>>();
    *cameras.single_mut(world).unwrap() = GlobalTransform::from_translation(head);
    app.update();
}

#[test]
fn a_first_person_view_does_not_tell_the_scenes_the_avatar_is_hidden() {
    let (mut app, player, scene) = app_with_a_hiding_area(OUTSIDE_THE_AREA);
    camera_at_the_head(&mut app, player);

    // the view leaves the avatar's model out of the camera's render layer instead
    let layers = &app
        .world()
        .get::<Propagate<RenderLayers>>(player)
        .unwrap()
        .0;
    assert!(!layers.intersects(&RenderLayers::layer(0)));
    assert!(drawn(&app, player));
    assert!(!told_hidden(&app, scene));
}
