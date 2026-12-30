// implements billboard transforms.
// NOTE: this implementation is not fully correct: we use the current global transform to set the billboard
// component's local transform, but global transforms are only upated at the end of the frame. so, a chain
// of X billboards parented together will have a latency of X frames (with no target movement) before the final
// member is guaranteed to be oriented correctly
use bevy::math::Vec3Swizzles;
use bevy::prelude::*;

use common::{
    sets::PostUpdateSets,
    structs::{CameraOverride, PrimaryCamera},
};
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
#[require(HeldFacing)]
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

/// The facing a billboard keeps while it carries the scene camera that has the view: turning to
/// that camera would turn the camera too. `None` while it carries no such camera.
#[derive(Component, Default)]
pub(crate) struct HeldFacing(Option<Facing>);

/// World angles in radians, of which a billboard takes the axes its mode flags.
#[derive(Clone, Copy)]
struct Facing {
    yaw: f32,
    pitch: f32,
    roll: f32,
}

pub(crate) fn rotations_equal(a: Quat, b: Quat) -> bool {
    const EPSILON: f32 = 1e-5;
    let aligned = if a.dot(b) < 0.0 { -b } else { b };
    a.abs_diff_eq(aligned, EPSILON)
}

pub(crate) fn update_billboards(
    global_transforms: Query<&GlobalTransform>,
    mut q: Query<(
        Entity,
        &mut Transform,
        &GlobalTransform,
        &Billboard,
        &mut HeldFacing,
        &ChildOf,
        &SceneEntity,
    )>,
    contexts: Query<&RendererSceneContext>,
    cam: Query<(&Transform, &PrimaryCamera), Without<Billboard>>,
    parents: Query<&ChildOf>,
) {
    // read the camera's local Transform rather than its GlobalTransform: the final pass runs after
    // CameraUpdate (which writes the camera's local Transform) but before the frame's transform
    // propagation, so the camera's GlobalTransform is still a frame stale. the camera is a root
    // entity, so its GlobalTransform is just its Transform.
    let cam = cam.single().ok();
    let cam_global_transform = cam.map(|(t, _)| GlobalTransform::from(*t));

    // the scene camera that has the view, and everything that moves it
    let camera_carriers: Vec<Entity> = match cam.and_then(|(_, cam)| cam.scene_override.as_ref()) {
        Some(CameraOverride::Cinematic(scene_camera)) => std::iter::once(scene_camera.origin)
            .chain(parents.iter_ancestors(scene_camera.origin))
            .collect(),
        _ => Vec::new(),
    };

    for (
        entity,
        mut local_transform,
        global_transform,
        billboard,
        mut held,
        parent,
        scene_entity,
    ) in q.iter_mut()
    {
        let carries_camera = billboard.target.is_none() && camera_carriers.contains(&entity);
        if !carries_camera && held.0.is_some() {
            held.0 = None;
        }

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

        // get reference frame
        let frame = global_transforms.get(parent.parent()).unwrap();

        // use global frame of reference
        let (g_scale, g_rotation, g_translation) = global_transform.to_scale_rotation_translation();

        let facing = held.0.unwrap_or_else(|| {
            let target_direction = target_g_translation - g_translation;
            Facing {
                yaw: target_direction.x.atan2(target_direction.z),
                pitch: -target_direction.y.atan2(target_direction.xz().length()),
                roll: target_g_rotation.to_euler(EulerRot::YXZ).2,
            }
        });
        // a scene camera takes over between frames, so the first step to see it is the early one,
        // where the camera is still where it was before
        if carries_camera && held.0.is_none() {
            held.0 = Some(facing);
        }

        // overwrite only the requested axes
        let (mut yaw, mut pitch, mut roll) = g_rotation.to_euler(EulerRot::YXZ);
        if billboard.mode.yaw() {
            yaw = facing.yaw;
        }
        if billboard.mode.pitch() {
            pitch = facing.pitch;
        }
        if billboard.mode.roll() {
            roll = facing.roll;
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
    use common::{
        structs::{CameraOverride, CinematicSettings},
        util::InsertOrWarnExt,
    };
    use dcl_component::ComponentNameRegistry;

    use crate::{
        update_world::{mesh_renderer::tests::give_context, CrdtExtractors, TrackComponents},
        SceneLoopSchedule,
    };

    use super::*;

    fn add_billboard_system(app: &mut App) {
        app.add_systems(
            PostUpdate,
            update_billboards.before(TransformSystem::TransformPropagate),
        );
    }

    fn setup_billboard_app(
        parent_transform: Transform,
        child_transform: Transform,
        camera_transform: Transform,
        mode: BillboardMode,
        add_billboards: impl FnOnce(&mut App),
    ) -> (App, Entity, Entity) {
        let mut app = App::new();
        app.add_plugins(TransformPlugin);
        add_billboards(&mut app);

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

        (app, camera, child)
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
                add_billboard_system,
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
            add_billboard_system,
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
            add_billboard_system,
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
            add_billboard_system,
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

    /// Where the player's own camera stands while no scene camera has the view.
    #[derive(Resource)]
    struct PlayerView(Transform);

    const BILLBOARD: Vec3 = Vec3::new(10.0, 2.0, 6.0);
    const YAW: u32 = BillboardMode::Y;
    const PITCH_AND_YAW: u32 = BillboardMode::X | BillboardMode::Y;

    fn view_from(offset: Vec3) -> Transform {
        Transform::from_translation(BILLBOARD + offset).looking_at(BILLBOARD, Vec3::Y)
    }

    /// The plugin's two steps with the camera's between them: at the scene camera that has the
    /// view, else at `PlayerView`. The billboard starts out facing the player's view.
    fn camera_app(mode: u32) -> (App, Entity) {
        fn move_camera(
            mut commands: Commands,
            player: Res<PlayerView>,
            transforms: TransformHelper,
            camera: Single<(Entity, &PrimaryCamera)>,
        ) {
            let (entity, camera) = *camera;
            let view = match &camera.scene_override {
                Some(CameraOverride::Cinematic(scene_camera)) => transforms
                    .compute_global_transform(scene_camera.origin)
                    .unwrap()
                    .compute_transform(),
                _ => player.0,
            };
            commands.entity(entity).insert_or_warn(view);
        }

        let view = view_from(Vec3::new(3.0, 1.0, -2.0));
        let (mut app, _, billboard) = setup_billboard_app(
            Transform::IDENTITY,
            Transform::from_translation(BILLBOARD),
            view,
            BillboardMode(mode),
            |app| {
                app.init_resource::<CrdtExtractors>()
                    .init_resource::<ComponentNameRegistry>()
                    .init_resource::<SceneLoopSchedule>()
                    .init_resource::<TrackComponents>()
                    .insert_resource(PlayerView(view))
                    .add_plugins(BillboardPlugin)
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
            },
        );
        app.update();
        (app, billboard)
    }

    fn child_of(app: &mut App, parent: Entity, transform: Transform) -> Entity {
        app.world_mut().spawn((transform, ChildOf(parent))).id()
    }

    fn give_view(app: &mut App, scene_camera: Option<Entity>) {
        let mut cameras = app.world_mut().query::<&mut PrimaryCamera>();
        cameras.single_mut(app.world_mut()).unwrap().scene_override = scene_camera.map(|origin| {
            CameraOverride::Cinematic(CinematicSettings {
                origin,
                allow_manual_rotation: false,
                yaw_range: None,
                pitch_range: None,
                roll_range: None,
                look_at_entity: None,
                transition: None,
                fov: 1.0,
            })
        });
    }

    fn rotation(app: &App, entity: Entity) -> Quat {
        app.world().get::<Transform>(entity).unwrap().rotation
    }

    fn camera_transform(app: &mut App) -> Transform {
        let mut cameras = app
            .world_mut()
            .query_filtered::<&Transform, With<PrimaryCamera>>();
        *cameras.single(app.world()).unwrap()
    }

    /// The rotation of a billboard at `BILLBOARD` that faces a camera there.
    fn facing(mode: u32, camera: Transform) -> Quat {
        let (mut app, _, billboard) = setup_billboard_app(
            Transform::IDENTITY,
            Transform::from_translation(BILLBOARD),
            camera,
            BillboardMode(mode),
            add_billboard_system,
        );
        app.update();
        rotation(&app, billboard)
    }

    #[test]
    fn billboard_with_the_scene_camera_on_it_holds_its_facing() {
        for mode in [YAW, PITCH_AND_YAW, BillboardMode::ALL] {
            let (mut app, billboard) = camera_app(mode);
            let before = rotation(&app, billboard);
            assert!(!rotations_equal(before, Quat::IDENTITY));

            give_view(&mut app, Some(billboard));
            for _ in 0..5 {
                app.update();
                assert!(rotations_equal(rotation(&app, billboard), before), "{mode}");
                assert!(
                    rotations_equal(camera_transform(&mut app).rotation, before),
                    "{mode}"
                );
            }
        }
    }

    #[test]
    fn billboard_with_the_scene_camera_below_it_holds_its_facing() {
        for mode in [YAW, PITCH_AND_YAW, BillboardMode::ALL] {
            let (mut app, billboard) = camera_app(mode);
            let before = rotation(&app, billboard);
            let arm = child_of(&mut app, billboard, Transform::from_xyz(1.0, 0.0, 0.0));
            let scene_camera = child_of(&mut app, arm, Transform::from_xyz(0.0, 0.5, 2.0));

            give_view(&mut app, Some(scene_camera));
            for _ in 0..5 {
                app.update();
                assert!(rotations_equal(rotation(&app, billboard), before), "{mode}");
                let expected = BILLBOARD + before * Vec3::new(1.0, 0.5, 2.0);
                let actual = camera_transform(&mut app).translation;
                assert!(actual.abs_diff_eq(expected, 1e-4), "{mode}: {actual}");
            }
        }
    }

    #[test]
    fn held_facing_replaces_scene_writes_before_the_camera_reads_them() {
        let (mut app, hinge) = camera_app(YAW);
        let yaw = rotation(&app, hinge).to_euler(EulerRot::YXZ).0;
        let scene_camera = child_of(&mut app, hinge, Transform::from_xyz(0.0, 0.0, 2.0));

        give_view(&mut app, Some(scene_camera));
        for tilt in [0.1, 0.2, 0.3] {
            app.world_mut()
                .get_mut::<Transform>(hinge)
                .unwrap()
                .rotation = Quat::from_rotation_x(tilt);
            app.update();
            let expected = Quat::from_euler(EulerRot::YXZ, yaw, tilt, 0.0);
            assert!(rotations_equal(rotation(&app, hinge), expected), "{tilt}");
            assert!(
                rotations_equal(camera_transform(&mut app).rotation, expected),
                "{tilt}"
            );
        }
    }

    #[test]
    fn held_facing_survives_the_scene_writing_the_billboard_again() {
        let (mut app, billboard) = camera_app(BillboardMode::ALL);
        let before = rotation(&app, billboard);
        let scene_camera = child_of(&mut app, billboard, Transform::from_xyz(1.0, 0.0, 0.0));

        give_view(&mut app, Some(scene_camera));
        for _ in 0..3 {
            app.world_mut().entity_mut(billboard).insert(Billboard {
                mode: BillboardMode(BillboardMode::ALL),
                target: None,
            });
            app.update();
            assert!(rotations_equal(rotation(&app, billboard), before));
        }
    }

    #[test]
    fn billboard_faces_the_camera_again_once_it_no_longer_carries_it() {
        let (mut app, billboard) = camera_app(BillboardMode::ALL);
        let beside = child_of(&mut app, billboard, Transform::from_xyz(1.0, 0.0, 0.0));
        give_view(&mut app, Some(beside));
        app.update();

        // the player's own camera has the view
        let player = view_from(Vec3::new(-4.0, 2.0, 1.0));
        app.world_mut().resource_mut::<PlayerView>().0 = player;
        give_view(&mut app, None);
        app.update();
        let before = facing(BillboardMode::ALL, player);
        assert!(rotations_equal(rotation(&app, billboard), before));

        // a second takeover holds the facing of its own moment, not the first one's
        give_view(&mut app, Some(beside));
        app.update();
        app.update();
        assert!(rotations_equal(rotation(&app, billboard), before));

        // a scene camera the billboard does not carry has the view
        let away = view_from(Vec3::new(0.0, 1.0, 5.0));
        let elsewhere = app.world_mut().spawn(away).id();
        give_view(&mut app, Some(elsewhere));
        app.update();
        assert!(rotations_equal(
            rotation(&app, billboard),
            facing(BillboardMode::ALL, away)
        ));
    }

    #[test]
    fn billboard_below_the_scene_camera_still_faces_it() {
        let (mut app, billboard) = camera_app(BillboardMode::ALL);
        let root = app.world().get::<ChildOf>(billboard).unwrap().parent();
        let view = view_from(Vec3::new(-4.0, 2.0, 1.0));
        let scene_camera = child_of(&mut app, root, view);
        let below = Transform::from_matrix(
            view.compute_matrix().inverse()
                * Transform::from_translation(BILLBOARD).compute_matrix(),
        );
        app.world_mut()
            .entity_mut(billboard)
            .insert((ChildOf(scene_camera), below));

        give_view(&mut app, Some(scene_camera));
        app.update();
        app.update();
        let actual = app.world().get::<GlobalTransform>(billboard).unwrap();
        assert!(rotations_equal(
            actual.rotation(),
            facing(BillboardMode::ALL, view)
        ));
    }

    #[test]
    fn billboard_that_carries_the_camera_still_faces_its_target_entity() {
        let (mut app, billboard) = camera_app(BillboardMode::ALL);
        let root = app.world().get::<ChildOf>(billboard).unwrap().parent();
        let target_id = SceneEntityId::new(2, 0);
        let target = child_of(&mut app, root, view_from(Vec3::X));
        give_context(&mut app, root);
        app.world_mut()
            .get_mut::<RendererSceneContext>(root)
            .unwrap()
            .associate_bevy_entity(target_id, target);
        app.world_mut()
            .get_mut::<Billboard>(billboard)
            .unwrap()
            .target = Some(target_id);
        give_view(&mut app, Some(billboard));

        for offset in [Vec3::X, Vec3::NEG_Z, Vec3::new(-1.0, 1.0, 1.0)] {
            let at = view_from(offset);
            *app.world_mut().get_mut::<Transform>(target).unwrap() = at;
            app.update();
            assert!(
                rotations_equal(rotation(&app, billboard), facing(BillboardMode::ALL, at)),
                "{offset}"
            );
        }
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "billboard_bench.rs"]
mod bench;
