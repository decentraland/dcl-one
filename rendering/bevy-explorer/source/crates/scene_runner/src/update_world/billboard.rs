// implements billboard transforms.
// NOTE: this implementation is not fully correct: we use the current global transform to set the billboard
// component's local transform, but global transforms are only upated at the end of the frame. so, a chain
// of X billboards parented together will have a latency of X frames (with no target movement) before the final
// member is guaranteed to be oriented correctly
use bevy::math::Vec3Swizzles;
use bevy::prelude::*;

use common::{sets::PostUpdateSets, structs::PrimaryCamera};
use dcl_component::{
    proto_components::sdk::components::PbBillboard, SceneComponentId, SceneEntityId,
};
use dcl_types::interface::ComponentPosition;

use crate::{RendererSceneContext, SceneEntity};

use super::AddCrdtInterfaceExt;

pub struct BillboardPlugin;

impl Plugin for BillboardPlugin {
    fn build(&self, app: &mut App) {
        app.add_crdt_lww_component::<PbBillboard, Billboard>(
            SceneComponentId::BILLBOARD,
            ComponentPosition::EntityOnly,
        );

        // a scene write to a billboarded entity's transform replaces the billboarded rotation, so
        // re-apply it (against the previous frame's camera) before the camera reads it. the final
        // pass faces this frame's camera.
        app.add_systems(
            PostUpdate,
            (
                update_billboards.in_set(PostUpdateSets::EarlyBillboard),
                update_billboards.in_set(PostUpdateSets::Billboard),
            ),
        );
    }
}

// bit flags matching the proto `BillboardMode`: X = pitch to the target, Y = yaw to the
// target, Z = copy the target's roll. unflagged axes keep the entity's current rotation.
#[derive(PartialEq, Eq, Clone, Copy)]
pub struct BillboardMode(u32);

impl BillboardMode {
    const X: u32 = 1;
    const Y: u32 = 2;
    const Z: u32 = 4;
    const ALL: u32 = 7;

    fn is_none(&self) -> bool {
        self.0 == 0
    }

    fn pitch(&self) -> bool {
        self.0 & Self::X != 0
    }

    fn yaw(&self) -> bool {
        self.0 & Self::Y != 0
    }

    fn roll(&self) -> bool {
        self.0 & Self::Z != 0
    }
}

impl From<Option<i32>> for BillboardMode {
    fn from(value: Option<i32>) -> Self {
        // unset defaults to BM_ALL
        Self(value.map_or(Self::ALL, |v| v as u32 & Self::ALL))
    }
}

#[derive(Component, PartialEq, Eq)]
pub struct Billboard {
    pub mode: BillboardMode,
    // scene entity to face instead of the camera; `None` (unset, or the camera reserved entity)
    // means face the main camera
    pub target: Option<SceneEntityId>,
}

impl From<PbBillboard> for Billboard {
    fn from(value: PbBillboard) -> Self {
        let target = value
            .target_entity
            .map(SceneEntityId::from_proto_u32)
            .filter(|target| *target != SceneEntityId::CAMERA);
        Billboard {
            mode: value.billboard_mode.into(),
            target,
        }
    }
}

/// Metres. Closer than this to what it faces, a billboard keeps its rotation: a small move of
/// either one there swings the direction between them.
const MINIMUM_DISTANCE_TO_ROTATE: f32 = 0.25;

fn rotations_equal(a: Quat, b: Quat) -> bool {
    const EPSILON: f32 = 1e-5;
    let aligned = if a.dot(b) < 0.0 { -b } else { b };
    a.abs_diff_eq(aligned, EPSILON)
}

pub(crate) fn update_billboards(
    global_transforms: Query<&GlobalTransform>,
    mut q: Query<(
        &mut Transform,
        &GlobalTransform,
        &Billboard,
        &ChildOf,
        &SceneEntity,
    )>,
    contexts: Query<&RendererSceneContext>,
    cam: Query<&Transform, (With<PrimaryCamera>, Without<Billboard>)>,
) {
    // read the camera's local Transform rather than its GlobalTransform: the final pass runs after
    // CameraUpdate (which writes the camera's local Transform) but before the frame's transform
    // propagation, so the camera's GlobalTransform is still a frame stale. the camera is a root
    // entity, so its GlobalTransform is just its Transform.
    let cam_global_transform = cam.single().ok().map(|t| GlobalTransform::from(*t));

    for (mut local_transform, global_transform, billboard, parent, scene_entity) in q.iter_mut() {
        if billboard.mode.is_none() {
            continue;
        }

        // resolve the transform to face: the main camera by default, or the target entity if set.
        // if the target can't be resolved (missing / deleted), skip so the entity keeps its rotation.
        let target_global_transform = match billboard.target {
            None => cam_global_transform,
            Some(target) => contexts
                .get(scene_entity.root)
                .ok()
                .and_then(|ctx| ctx.bevy_entity(target))
                .and_then(|entity| global_transforms.get(entity).ok().copied()),
        };
        let Some(target_global_transform) = target_global_transform else {
            continue;
        };
        let (_, target_g_rotation, target_g_translation) =
            target_global_transform.to_scale_rotation_translation();

        let target_direction = target_g_translation - global_transform.translation();
        if target_direction.length_squared()
            < MINIMUM_DISTANCE_TO_ROTATE * MINIMUM_DISTANCE_TO_ROTATE
        {
            continue;
        }

        // get reference frame
        let frame = global_transforms.get(parent.parent()).unwrap();

        // use global frame of reference
        let (g_scale, g_rotation, g_translation) = global_transform.to_scale_rotation_translation();

        // overwrite only the requested axes
        let (mut yaw, mut pitch, mut roll) = g_rotation.to_euler(EulerRot::YXZ);
        if billboard.mode.yaw() {
            yaw = target_direction.x.atan2(target_direction.z);
        }
        if billboard.mode.pitch() {
            pitch = -target_direction.y.atan2(target_direction.xz().length());
        }
        if billboard.mode.roll() {
            roll = target_g_rotation.to_euler(EulerRot::YXZ).2;
        }

        let target_global_transform = Transform {
            translation: g_translation,
            rotation: Quat::from_euler(EulerRot::YXZ, yaw, pitch, roll),
            scale: g_scale,
        };
        let target_local_matrix =
            frame.compute_matrix().inverse() * target_global_transform.compute_matrix();
        let target_transform = Transform::from_matrix(target_local_matrix);

        // just update the rotation so that scale and translation don't drift, or change on first frame if GlobalTransform is not yet updated
        if !rotations_equal(local_transform.rotation, target_transform.rotation) {
            local_transform.rotation = target_transform.rotation;
        }
    }
}

#[cfg(test)]
mod tests {
    use bevy::transform::plugins::propagate_transforms;
    use dcl_component::ComponentNameRegistry;

    use crate::{
        update_world::{mesh_renderer::tests::give_context, CrdtExtractors, TrackComponents},
        SceneLoopSchedule,
    };

    use super::*;

    fn setup_billboard_app(
        parent_transform: Transform,
        child_transform: Transform,
        camera_transform: Transform,
        mode: BillboardMode,
    ) -> (App, Entity, Entity) {
        let mut app = App::new();
        app.add_plugins(TransformPlugin).add_systems(
            PostUpdate,
            update_billboards.before(TransformSystem::TransformPropagate),
        );
        let (camera, child) = spawn_billboard(
            &mut app,
            parent_transform,
            child_transform,
            camera_transform,
            mode,
        );
        (app, camera, child)
    }

    fn spawn_billboard(
        app: &mut App,
        parent_transform: Transform,
        child_transform: Transform,
        camera_transform: Transform,
        mode: BillboardMode,
    ) -> (Entity, Entity) {
        let camera = app
            .world_mut()
            .spawn((PrimaryCamera::default(), camera_transform))
            .id();

        let parent = app
            .world_mut()
            .spawn((parent_transform, GlobalTransform::from(parent_transform)))
            .id();

        let child_global = GlobalTransform::from(parent_transform) * child_transform;
        let child = app
            .world_mut()
            .spawn((
                child_transform,
                child_global,
                ChildOf(parent),
                Billboard { mode, target: None },
                SceneEntity {
                    root: parent,
                    scene_id: crate::SceneId(parent),
                    id: SceneEntityId::new(1, 0),
                },
            ))
            .id();

        (camera, child)
    }

    #[test]
    fn steady_state_and_antipodal_rotation_do_not_dirty_transform() {
        let (mut app, _camera, child) =
            setup_billboard_app(
                Transform::IDENTITY,
                Transform::from_translation(Vec3::new(0.0, 2.0, 5.0)),
                Transform::from_translation(Vec3::new(3.0, 4.0, -2.0))
                    .with_rotation(Quat::from_euler(EulerRot::YXZ, 0.3, -0.2, 0.4)),
                BillboardMode(BillboardMode::ALL),
            );

        // First frame aligns the billboard to face the camera.
        app.update();
        let aligned_rot = app.world().get::<Transform>(child).unwrap().rotation;

        // Second frame is steady state: Transform must not be marked changed.
        app.world_mut().increment_change_tick();
        let before_tick = app.world().read_change_tick();
        app.update();
        let after_tick = app.world().read_change_tick();
        let transform_ref = app.world().entity(child).get_ref::<Transform>().unwrap();
        assert!(
            !transform_ref
                .last_changed()
                .is_newer_than(before_tick, after_tick),
            "steady-state billboard should not mark Transform changed"
        );

        // Negating the quaternion yields the same rotation (antipodal -q); billboard must not rewrite it.
        app.world_mut()
            .get_mut::<Transform>(child)
            .unwrap()
            .rotation = -aligned_rot;
        app.world_mut().increment_change_tick();
        let before_antipodal = app.world().read_change_tick();
        app.update();
        let after_antipodal = app.world().read_change_tick();
        let transform_ref = app.world().entity(child).get_ref::<Transform>().unwrap();
        assert!(
            !transform_ref
                .last_changed()
                .is_newer_than(before_antipodal, after_antipodal),
            "antipodal quaternion should not mark Transform changed"
        );
    }

    #[test]
    fn camera_movement_updates_billboard_rotation() {
        let (mut app, camera, child) = setup_billboard_app(
            Transform::IDENTITY,
            Transform::from_translation(Vec3::new(0.0, 0.0, 5.0)),
            Transform::from_translation(Vec3::new(0.0, 0.0, 0.0)),
            BillboardMode(BillboardMode::ALL),
        );

        app.update();
        let rot_before = app.world().get::<Transform>(child).unwrap().rotation;

        // Move camera to the side so yaw must change.
        app.world_mut()
            .get_mut::<Transform>(camera)
            .unwrap()
            .translation = Vec3::new(10.0, 0.0, 5.0);
        app.world_mut().increment_change_tick();
        let before_move = app.world().read_change_tick();
        app.update();
        let after_move = app.world().read_change_tick();

        let transform_ref = app.world().entity(child).get_ref::<Transform>().unwrap();
        assert!(
            transform_ref
                .last_changed()
                .is_newer_than(before_move, after_move),
            "moving camera should update billboard Transform"
        );
        assert!(!rotations_equal(rot_before, transform_ref.rotation));
    }

    #[test]
    fn slow_sub_epsilon_camera_motion_stays_bounded_without_drift() {
        let parent_tf = Transform::from_translation(Vec3::new(0.0, 0.0, 0.0));
        let child_tf = Transform::from_translation(Vec3::new(0.0, 0.0, 0.0));
        let mut angle = 0.0_f32;
        let radius = 10.0_f32;
        let camera_tf = Transform::from_translation(Vec3::new(radius, 0.0, 0.0));

        let (mut app, camera, child) = setup_billboard_app(
            parent_tf,
            child_tf,
            camera_tf,
            BillboardMode(BillboardMode::ALL),
        );
        app.update();

        // Advance camera in sub-epsilon angular steps (4e-6 rad/frame) over 1,000 frames.
        for _ in 0..1000 {
            angle += 4e-6;
            let pos = Vec3::new(radius * angle.cos(), 0.0, radius * angle.sin());
            app.world_mut()
                .get_mut::<Transform>(camera)
                .unwrap()
                .translation = pos;
            app.update();
        }

        // A billboard that starts at the final camera position has no skipped writes.
        let final_cam_tf = *app.world().get::<Transform>(camera).unwrap();
        let (mut fresh_app, _camera, fresh_child) = setup_billboard_app(
            parent_tf,
            child_tf,
            final_cam_tf,
            BillboardMode(BillboardMode::ALL),
        );
        fresh_app.update();
        let expected = fresh_app
            .world()
            .get::<Transform>(fresh_child)
            .unwrap()
            .rotation;
        let actual = app.world().get::<Transform>(child).unwrap().rotation;
        let dot = actual.dot(expected).abs().min(1.0);
        let angular_err = 2.0 * dot.acos();
        assert!(
            angular_err < 1e-4,
            "slow camera drift exceeded tolerance: angular_err={angular_err}"
        );
    }

    // the dead zone is measured in the world, so the parent moves and scales the billboard
    const PARENT: Transform = Transform {
        translation: Vec3::new(8.0, 1.0, 8.0),
        rotation: Quat::IDENTITY,
        scale: Vec3::splat(4.0),
    };
    const BILLBOARD_LOCAL: Vec3 = Vec3::new(0.5, 0.25, -0.5);
    const BILLBOARD_WORLD: Vec3 = Vec3::new(10.0, 2.0, 6.0);

    fn scene_rotation() -> Quat {
        Quat::from_euler(EulerRot::YXZ, 0.9, 0.3, -0.2)
    }

    fn camera_near_billboard(direction: Vec3, distance: f32) -> Transform {
        Transform::from_translation(BILLBOARD_WORLD + direction.normalize() * distance)
            .with_rotation(Quat::from_euler(EulerRot::YXZ, 0.3, -0.2, 0.4))
    }

    fn dead_zone_app(camera_transform: Transform, mode: u32) -> (App, Entity, Entity) {
        setup_billboard_app(
            PARENT,
            Transform::from_translation(BILLBOARD_LOCAL).with_rotation(scene_rotation()),
            camera_transform,
            BillboardMode(mode),
        )
    }

    fn rotation(app: &App, entity: Entity) -> Quat {
        app.world().get::<Transform>(entity).unwrap().rotation
    }

    /// Runs a frame and returns whether it wrote the billboard's transform.
    fn frame_writes(app: &mut App, billboard: Entity) -> bool {
        app.world_mut().increment_change_tick();
        let before = app.world().read_change_tick();
        app.update();
        let after = app.world().read_change_tick();
        app.world()
            .entity(billboard)
            .get_ref::<Transform>()
            .unwrap()
            .last_changed()
            .is_newer_than(before, after)
    }

    #[test]
    fn every_mode_turns_outside_the_dead_zone() {
        for mode in 1..=BillboardMode::ALL {
            let camera = camera_near_billboard(Vec3::new(1.0, 2.0, -2.0), 0.26);
            let (mut app, _, billboard) = dead_zone_app(camera, mode);
            assert!(frame_writes(&mut app, billboard), "mode {mode}");
            assert!(
                !rotations_equal(rotation(&app, billboard), scene_rotation()),
                "mode {mode}"
            );
        }
    }

    #[test]
    fn billboard_turns_at_exactly_the_dead_zone_distance() {
        let camera = camera_near_billboard(Vec3::X, 0.25);
        let (mut app, _, billboard) = dead_zone_app(camera, BillboardMode::ALL);
        assert!(frame_writes(&mut app, billboard));
    }

    #[test]
    fn billboard_created_in_the_dead_zone_keeps_the_scene_rotation() {
        for mode in 1..=BillboardMode::ALL {
            let camera = camera_near_billboard(Vec3::new(1.0, 2.0, -2.0), 0.24);
            let (mut app, _, billboard) = dead_zone_app(camera, mode);
            assert!(!frame_writes(&mut app, billboard), "mode {mode}");
            assert_eq!(rotation(&app, billboard), scene_rotation(), "mode {mode}");
        }
    }

    #[test]
    fn billboard_keeps_its_last_facing_while_the_camera_moves_in_the_dead_zone() {
        for mode in 1..=BillboardMode::ALL {
            let outside = camera_near_billboard(Vec3::new(1.0, 2.0, -2.0), 3.0);
            let (mut app, camera, billboard) = dead_zone_app(outside, mode);
            app.update();
            let last_facing = rotation(&app, billboard);
            assert!(!rotations_equal(last_facing, scene_rotation()));

            for direction in [Vec3::X, Vec3::NEG_X, Vec3::Y, Vec3::new(-1.0, -1.0, 1.0)] {
                *app.world_mut().get_mut::<Transform>(camera).unwrap() =
                    camera_near_billboard(direction, 0.24).with_rotation(Quat::IDENTITY);
                assert!(!frame_writes(&mut app, billboard), "mode {mode}");
                assert_eq!(rotation(&app, billboard), last_facing, "mode {mode}");
            }

            *app.world_mut().get_mut::<Transform>(camera).unwrap() =
                camera_near_billboard(Vec3::new(-1.0, -1.0, 1.0), 0.26)
                    .with_rotation(Quat::IDENTITY);
            assert!(frame_writes(&mut app, billboard), "mode {mode}");
        }
    }

    /// Where `PostUpdateSets::CameraUpdate` puts the camera.
    #[derive(Resource)]
    struct NextCamera(Vec3);

    /// The plugin's two steps, with a camera that moves between them.
    fn plugin_app(camera_transform: Transform) -> (App, Entity) {
        fn move_camera(
            next: Res<NextCamera>,
            mut camera: Single<&mut Transform, With<PrimaryCamera>>,
        ) {
            camera.translation = next.0;
        }

        let mut app = App::new();
        app.init_resource::<CrdtExtractors>()
            .init_resource::<ComponentNameRegistry>()
            .init_resource::<SceneLoopSchedule>()
            .init_resource::<TrackComponents>()
            .insert_resource(NextCamera(camera_transform.translation))
            .add_plugins((TransformPlugin, BillboardPlugin))
            .configure_sets(
                PostUpdate,
                (
                    PostUpdateSets::EarlyTransformPropagate,
                    PostUpdateSets::EarlyBillboard,
                    PostUpdateSets::CameraUpdate,
                    PostUpdateSets::Billboard,
                )
                    .chain()
                    .before(TransformSystem::TransformPropagate),
            )
            .add_systems(
                PostUpdate,
                (
                    propagate_transforms.in_set(PostUpdateSets::EarlyTransformPropagate),
                    move_camera.in_set(PostUpdateSets::CameraUpdate),
                ),
            );
        let (_, billboard) = spawn_billboard(
            &mut app,
            PARENT,
            Transform::from_translation(BILLBOARD_LOCAL),
            camera_transform,
            BillboardMode(BillboardMode::ALL),
        );
        app.update();
        (app, billboard)
    }

    fn write_scene_rotation(app: &mut App, billboard: Entity) {
        app.world_mut()
            .get_mut::<Transform>(billboard)
            .unwrap()
            .rotation = scene_rotation();
    }

    #[test]
    fn scene_write_in_the_dead_zone_survives_both_billboard_steps() {
        let (mut app, billboard) = plugin_app(camera_near_billboard(Vec3::X, 0.24));
        app.world_mut().resource_mut::<NextCamera>().0 =
            camera_near_billboard(Vec3::NEG_X, 0.24).translation;
        write_scene_rotation(&mut app, billboard);
        app.update();
        assert_eq!(rotation(&app, billboard), scene_rotation());

        // the early step still sees the camera inside
        app.world_mut().resource_mut::<NextCamera>().0 =
            camera_near_billboard(Vec3::X, 3.0).translation;
        assert!(frame_writes(&mut app, billboard));
    }

    #[test]
    fn scene_write_as_the_camera_enters_the_dead_zone_keeps_the_last_facing() {
        let (mut app, billboard) = plugin_app(camera_near_billboard(Vec3::X, 3.0));
        let last_facing = rotation(&app, billboard);
        app.world_mut().resource_mut::<NextCamera>().0 =
            camera_near_billboard(Vec3::Z, 0.24).translation;
        write_scene_rotation(&mut app, billboard);
        app.update();
        assert!(rotations_equal(rotation(&app, billboard), last_facing));
    }

    #[test]
    fn dead_zone_is_measured_to_the_target_entity() {
        let target_id = SceneEntityId::new(2, 0);
        let far = camera_near_billboard(Vec3::Z, 5.0);
        let near = camera_near_billboard(Vec3::new(1.0, 2.0, -2.0), 0.24);

        for (camera, target, turns) in [(far, near, false), (near, far, true)] {
            let (mut app, _, billboard) = dead_zone_app(camera, BillboardMode::ALL);
            let target = app
                .world_mut()
                .spawn((target, GlobalTransform::from(target)))
                .id();
            let root = app.world().get::<SceneEntity>(billboard).unwrap().root;
            give_context(&mut app, root);
            app.world_mut()
                .get_mut::<RendererSceneContext>(root)
                .unwrap()
                .associate_bevy_entity(target_id, target);
            app.world_mut()
                .get_mut::<Billboard>(billboard)
                .unwrap()
                .target = Some(target_id);

            assert_eq!(frame_writes(&mut app, billboard), turns);
        }
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "billboard_bench.rs"]
mod bench;
