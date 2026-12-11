use bevy::{
    platform::collections::{hash_map::Entry, HashMap, HashSet},
    prelude::*,
};

use crate::{
    permissions::Permission, renderer_context::RendererSceneContext, ContainingScene, SceneEntity,
    Toaster,
};
use common::{
    dynamics::{PLAYER_COLLIDER_HEIGHT, PLAYER_COLLIDER_RADIUS},
    sets::SceneSets,
    structs::{
        CameraHold, CameraOverride, CameraZoomLevel, CinematicSettings, PermissionState,
        PermissionType, PrimaryCamera, PrimaryUser, PLAYER_CAMERA_FOV,
    },
};
use dcl_component::{
    proto_components::sdk::components::{
        common::CameraType, PbCameraModeArea, PbMainCamera, PbVirtualCamera,
    },
    SceneComponentId, SceneEntityId,
};
use dcl_types::interface::ComponentPosition;

use super::AddCrdtInterfaceExt;

/// bounds for the scene-supplied `PBVirtualCamera.fov`, in degrees. 0 or negative gives a
/// degenerate projection matrix, 180 or more inverts it, and a non-finite value poisons it.
const MIN_FOV_DEGREES: f32 = 1.0;
const MAX_FOV_DEGREES: f32 = 179.0;

pub struct CameraModeAreaPlugin;

#[derive(Component, Debug)]
pub struct CameraModeArea(pub PbCameraModeArea);

impl From<PbCameraModeArea> for CameraModeArea {
    fn from(value: PbCameraModeArea) -> Self {
        Self(value)
    }
}

#[derive(Component, Debug)]
pub struct VirtualCamera(pub PbVirtualCamera);

impl From<PbVirtualCamera> for VirtualCamera {
    fn from(value: PbVirtualCamera) -> Self {
        Self(value)
    }
}

#[derive(Component, Debug)]
pub struct MainSceneCamera(pub PbMainCamera);

impl From<PbMainCamera> for MainSceneCamera {
    fn from(value: PbMainCamera) -> Self {
        Self(value)
    }
}

impl Plugin for CameraModeAreaPlugin {
    fn build(&self, app: &mut App) {
        app.add_crdt_lww_component::<PbCameraModeArea, CameraModeArea>(
            SceneComponentId::CAMERA_MODE_AREA,
            ComponentPosition::Any,
        );

        app.add_crdt_lww_component::<PbVirtualCamera, VirtualCamera>(
            SceneComponentId::VIRTUAL_CAMERA,
            ComponentPosition::EntityOnly,
        );

        app.add_crdt_lww_component::<PbMainCamera, MainSceneCamera>(
            SceneComponentId::MAIN_CAMERA,
            ComponentPosition::EntityOnly,
        );

        app.add_systems(Update, update_camera_mode_area.in_set(SceneSets::PostLoop));
    }
}

pub fn update_camera_mode_area(
    player: Query<(Entity, &GlobalTransform), With<PrimaryUser>>,
    containing_scene: ContainingScene,
    areas: Query<
        (
            Entity,
            &SceneEntity,
            Option<&CameraModeArea>,
            &GlobalTransform,
            Option<&VirtualCamera>,
        ),
        Or<(With<CameraModeArea>, With<VirtualCamera>)>,
    >,
    virtual_cameras: Query<&VirtualCamera>,
    main_scene_cameras: Query<&MainSceneCamera>,
    contexts: Query<&RendererSceneContext>,
    mut current_areas: Local<Vec<Entity>>,
    mut current_permissions: Local<HashMap<Entity, PermissionState>>,
    mut camera: Query<(&mut PrimaryCamera, Option<&CameraHold>)>,
    mut perms: Permission<Entity>,
    mut toaster: Toaster,
) {
    let Ok((mut camera, hold)) = camera.single_mut() else {
        return;
    };
    // a debug tool's hold has the view over every scene's camera
    if let Some(hold) = hold {
        camera.scene_override = Some(hold.0.clone());
        camera.scene_override_owner = None;
        return;
    }
    // a hold let go leaves its override, which no scene owns, until an area writes one: drop it,
    // or a pending or denied area would keep the camera at the hold's despawned anchor
    if camera.scene_override_owner.is_none() && camera.scene_override.is_some() {
        camera.scene_override = None;
    }

    let (scenes, player_position) = player
        .single()
        .map(|(player, player_transform)| {
            (
                containing_scene
                    .get_area(player, PLAYER_COLLIDER_RADIUS)
                    .into_iter()
                    .collect::<HashSet<_>>(),
                player_transform.translation(),
            )
        })
        .unwrap_or_default();

    // utility to check if player is within a camera area
    let player_in_area = |area: &CameraModeArea, transform: &GlobalTransform| -> bool {
        let (_, rotation, translation) = transform.to_scale_rotation_translation();
        let player_relative_position = rotation.inverse() * (player_position - translation);
        let area = area.0.area.unwrap_or_default().abs_vec_to_vec3() * 0.5
            + Vec3::new(
                PLAYER_COLLIDER_RADIUS,
                PLAYER_COLLIDER_HEIGHT,
                PLAYER_COLLIDER_RADIUS,
            ) * if area.0.use_collider_range.unwrap_or(true) {
                1.0
            } else {
                0.0
            };

        // check bounds
        player_relative_position.clamp(-area, area) == player_relative_position
    };

    // check areas
    for (ent, scene_ent, maybe_area, transform, _) in areas.iter() {
        let current_index = current_areas
            .iter()
            .enumerate()
            .find(|(_, e)| ent == **e)
            .map(|(ix, _)| ix);
        let in_area = scenes.contains(&scene_ent.root)
            && maybe_area.is_some_and(|area| player_in_area(area, transform));

        if in_area == current_index.is_some() {
            continue;
        }

        match current_index {
            // remove if no longer in area
            Some(index) => {
                current_areas.remove(index);
            }
            // add at end if newly entered
            None => current_areas.push(ent),
        }
    }

    // remove destroyed areas
    current_areas.retain(|area_ent| areas.get(*area_ent).is_ok());

    // apply last-entered
    let area = current_areas.iter().last().copied();

    let virtual_camera = scenes
        .iter()
        .flat_map(|scene| {
            let Ok(ctx) = contexts.get(*scene) else {
                return None;
            };

            ctx.bevy_entity(SceneEntityId::CAMERA)
                .and_then(|cam_ent| main_scene_cameras.get(cam_ent).ok())
                .and_then(|main_cam| main_cam.0.virtual_camera_entity)
                .and_then(|virtual_scene_ent| {
                    ctx.bevy_entity(SceneEntityId::from_proto_u32(virtual_scene_ent))
                })
                .filter(|virtual_bevy_ent| virtual_cameras.get(*virtual_bevy_ent).is_ok())
        })
        .next();

    // use virtual cam if specified, fall back to area
    let area_or_virtual = virtual_camera.or(area);

    // check requested permissions
    for ent in perms.drain_success(PermissionType::ForceCamera) {
        if let Some(state) = current_permissions.get_mut(&ent) {
            *state = PermissionState::Resolved(true);
        }
    }
    for ent in perms.drain_fail(PermissionType::ForceCamera) {
        if let Some(state) = current_permissions.get_mut(&ent) {
            *state = PermissionState::Resolved(false);
        }
    }
    current_permissions.retain(|scene, _| scenes.contains(scene));

    if let Some(area_or_virtual) = area_or_virtual {
        let (bevy_ent, scene_ent, maybe_area, _, maybe_virtual) =
            areas.get(area_or_virtual).unwrap();

        let permitted = match current_permissions.entry(scene_ent.root) {
            Entry::Occupied(occupied_entry) => {
                occupied_entry.get() == &PermissionState::Resolved(true)
            }
            Entry::Vacant(vacant_entry) => {
                perms.check_unique(
                    PermissionType::ForceCamera,
                    scene_ent.root,
                    scene_ent.root,
                    None,
                    false,
                );

                vacant_entry.insert(PermissionState::Pending);
                false
            }
        };

        if permitted {
            match maybe_area.map(|area| area.0.mode()) {
                Some(CameraType::CtFirstPerson) => {
                    camera.scene_override =
                        Some(CameraOverride::Level(CameraZoomLevel::FirstPerson))
                }
                Some(CameraType::CtThirdPerson) => {
                    camera.scene_override =
                        Some(CameraOverride::Level(CameraZoomLevel::ThirdPerson))
                }
                Some(CameraType::CtCinematic) => {
                    let Some(cinematic_settings) =
                        maybe_area.as_ref().unwrap().0.cinematic_settings.as_ref()
                    else {
                        warn!("no cinematic settings");
                        return;
                    };
                    let target_entity =
                        SceneEntityId::from_proto_u32(cinematic_settings.camera_entity);
                    let Ok(ctx) = contexts.get(scene_ent.root) else {
                        warn!("no scene");
                        return;
                    };
                    let Some(cam) = ctx.bevy_entity(target_entity) else {
                        warn!("no scene cam");
                        return;
                    };
                    camera.scene_override = Some(CameraOverride::Cinematic(CinematicSettings {
                        origin: cam,
                        allow_manual_rotation: cinematic_settings
                            .allow_manual_rotation
                            .unwrap_or_default(),
                        yaw_range: cinematic_settings.yaw_range,
                        pitch_range: cinematic_settings.pitch_range,
                        roll_range: cinematic_settings.roll_range,
                        look_at_entity: None,
                        transition: None,
                        fov: PLAYER_CAMERA_FOV,
                    }));
                }
                None => {
                    let Ok(ctx) = contexts.get(scene_ent.root) else {
                        warn!("no scene");
                        return;
                    };
                    camera.scene_override = Some(CameraOverride::Cinematic(CinematicSettings {
                        origin: bevy_ent,
                        allow_manual_rotation: false,
                        yaw_range: Some(0.0),
                        pitch_range: Some(0.0),
                        roll_range: Some(0.0),
                        look_at_entity: maybe_virtual
                            .as_ref()
                            .and_then(|v| v.0.look_at_entity)
                            .and_then(|look_at| {
                                ctx.bevy_entity(SceneEntityId::from_proto_u32(look_at))
                            }),
                        transition: maybe_virtual
                            .as_ref()
                            .and_then(|v| v.0.default_transition.clone()),
                        fov: maybe_virtual
                            .as_ref()
                            .and_then(|v| v.0.fov)
                            .filter(|fov| fov.is_finite())
                            .map(|fov| fov.clamp(MIN_FOV_DEGREES, MAX_FOV_DEGREES).to_radians())
                            .unwrap_or(PLAYER_CAMERA_FOV),
                    }));
                }
            }
            // every arm that gets here wrote the override; one that could not has returned
            camera.scene_override_owner = Some(scene_ent.root);
        }
    } else {
        // no camera areas
        camera.scene_override = None;
        camera.scene_override_owner = None;
    }

    if current_areas.is_empty() {
        toaster.clear_toast(format!("{:?}", PermissionType::ForceCamera).as_str());
    }
}

#[cfg(test)]
mod tests {
    use common::structs::{
        AppConfig, CurrentRealm, PermissionUsed, PermissionValue, PrimaryPlayerRes,
    };
    use dcl_component::proto_components::common::Vector3;
    use dcl_types::SceneId;

    use super::*;
    use crate::{
        initialize_scene::{LiveScenes, PointerResult, PortableScenes, ScenePointers},
        permissions::PermissionManager,
        Toasts,
    };

    /// A player standing in a scene's camera mode area at the origin, with the camera permission
    /// denied, and the primary camera.
    fn app_in_an_area() -> (App, Entity) {
        let mut config = AppConfig::default();
        config
            .default_permissions
            .insert(PermissionType::ForceCamera, PermissionValue::Deny);
        let mut app = App::new();
        app.add_event::<PermissionUsed>()
            .init_resource::<PermissionManager>()
            .insert_resource(config)
            .init_resource::<CurrentRealm>()
            .init_resource::<PortableScenes>()
            .init_resource::<Toasts>()
            .init_resource::<Time>()
            .add_systems(Update, update_camera_mode_area);
        let scene = app
            .world_mut()
            .spawn(RendererSceneContext::new(
                SceneId::DUMMY,
                "scene".to_owned(),
                String::new(),
                false,
                0,
                String::new(),
                IVec2::ZERO,
                HashSet::from_iter([IVec2::ZERO]),
                vec![],
                Default::default(),
                vec![],
                Entity::PLACEHOLDER,
                0.0,
                false,
                "",
                false,
                false,
            ))
            .id();
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::splat(-1), IVec2::splat(1));
        pointers.insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "scene".to_owned(),
                urn: None,
            },
        );
        let mut live_scenes = LiveScenes::default();
        live_scenes.scenes.insert("scene".to_owned(), scene);
        app.insert_resource(pointers).insert_resource(live_scenes);
        let middle = Vec3::new(8.0, 0.0, -8.0);
        app.world_mut().spawn((
            SceneEntity {
                root: scene,
                scene_id: SceneId::DUMMY,
                id: SceneEntityId::new(512, 0),
            },
            CameraModeArea(PbCameraModeArea {
                area: Some(Vector3 {
                    x: 16.0,
                    y: 16.0,
                    z: 16.0,
                }),
                mode: CameraType::CtFirstPerson as i32,
                ..Default::default()
            }),
            GlobalTransform::from_translation(middle),
        ));
        let player = app
            .world_mut()
            .spawn((
                PrimaryUser::default(),
                GlobalTransform::from_translation(middle),
            ))
            .id();
        app.insert_resource(PrimaryPlayerRes(player));
        let camera = app.world_mut().spawn(PrimaryCamera::default()).id();
        (app, camera)
    }

    /// a debug tool's hold let go inside an area whose permission is pending, then denied, leaves
    /// the camera to the player, not at the hold's anchor
    #[test]
    fn a_hold_let_go_in_an_area_not_granted_leaves_no_override() {
        let (mut app, camera) = app_in_an_area();
        let anchor = app.world_mut().spawn(Transform::default()).id();
        let hold = CameraOverride::Cinematic(CinematicSettings {
            origin: anchor,
            allow_manual_rotation: false,
            yaw_range: Some(0.0),
            pitch_range: Some(0.0),
            roll_range: Some(0.0),
            look_at_entity: None,
            transition: None,
            fov: PLAYER_CAMERA_FOV,
        });
        app.world_mut().entity_mut(camera).insert(CameraHold(hold));
        app.update();
        let primary = app.world().get::<PrimaryCamera>(camera).unwrap();
        let Some(CameraOverride::Cinematic(held)) = &primary.scene_override else {
            panic!("not held: {:?}", primary.scene_override);
        };
        assert_eq!(held.origin, anchor);

        app.world_mut().entity_mut(camera).remove::<CameraHold>();
        app.world_mut().despawn(anchor);
        for _ in 0..3 {
            app.update();
            let primary = app.world().get::<PrimaryCamera>(camera).unwrap();
            assert!(
                primary.scene_override.is_none(),
                "{:?}",
                primary.scene_override
            );
            assert_eq!(primary.scene_override_owner, None);
        }
    }
}
