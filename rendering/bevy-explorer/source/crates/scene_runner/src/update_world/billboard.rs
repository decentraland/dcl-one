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

fn rotations_equal(a: Quat, b: Quat) -> bool {
    const EPSILON: f32 = 1e-5;
    let aligned = if a.dot(b) < 0.0 { -b } else { b };
    a.abs_diff_eq(aligned, EPSILON)
}

#[derive(Clone, Copy)]
enum ParentInv {
    /// Parent has uniform positive scale: when the child's global matrix also has positive
    /// determinant, `inv_rot * target_global_rot` equals `Transform::from_matrix(...).rotation`
    /// without building or decomposing any matrix.
    Rotation(Quat),
    /// General 3x3 inverse for non-uniform or negative-scale parents.
    Matrix(Mat3),
}

fn parent_inv_for(frame: &GlobalTransform) -> ParentInv {
    let m = frame.affine().matrix3;
    let det = m.determinant();
    let x2 = m.x_axis.length_squared();
    if det > 0.0 && x2 > 1e-12 {
        let y2 = m.y_axis.length_squared();
        let z2 = m.z_axis.length_squared();
        let tol = 1e-5 * x2;
        if (x2 - y2).abs() <= tol
            && (x2 - z2).abs() <= tol
            && m.x_axis.dot(m.y_axis).abs() <= tol
            && m.x_axis.dot(m.z_axis).abs() <= tol
            && m.y_axis.dot(m.z_axis).abs() <= tol
        {
            let inv_scale = x2.sqrt().recip();
            let rot = Quat::from_mat3a(&(m * inv_scale));
            return ParentInv::Rotation(rot.conjugate());
        }
    }
    ParentInv::Matrix(Mat3::from(m.inverse()))
}

/// Extracts the rotation of a 3x3 linear transform with the same determinant-sign rule as
/// `Transform::from_matrix` (`glam::Mat4::to_scale_rotation_translation`).
#[inline]
fn mat3_rotation(m: Mat3) -> Quat {
    let det = m.determinant();
    let sx = m.x_axis.length() * det.signum();
    let sy = m.y_axis.length();
    let sz = m.z_axis.length();
    Quat::from_mat3(&Mat3::from_cols(
        m.x_axis / sx,
        m.y_axis / sy,
        m.z_axis / sz,
    ))
}

/// The roll that a billboard takes from its target: the angle, and the rotation about Z by it.
#[derive(Clone, Copy)]
struct TargetRoll {
    angle: f32,
    rotation: Quat,
}

impl TargetRoll {
    fn new(angle: f32) -> Self {
        Self {
            angle,
            rotation: Quat::from_rotation_z(angle),
        }
    }
}

/// Builds `Quat::from_euler(EulerRot::YXZ, atan2(d.x, d.z), -atan2(d.y, d.xz().length()), roll)`
/// directly from an orthonormal basis without `atan2`/`sin`/`cos` when `d` is not vertical.
#[inline]
fn look_rotation_yxz(d: Vec3, roll: TargetRoll) -> Quat {
    let xz_sq = d.x * d.x + d.z * d.z;
    if xz_sq > 1e-12 {
        let len_sq = xz_sq + d.y * d.y;
        let inv_xz = xz_sq.sqrt().recip();
        let inv_len = len_sq.sqrt().recip();
        let z_axis = d * inv_len;
        let x_axis = Vec3::new(d.z * inv_xz, 0.0, -d.x * inv_xz);
        let y_axis = z_axis.cross(x_axis);
        Quat::from_mat3(&Mat3::from_cols(x_axis, y_axis, z_axis)) * roll.rotation
    } else {
        let yaw = d.x.atan2(d.z);
        let pitch = -d.y.atan2(xz_sq.sqrt());
        Quat::from_euler(EulerRot::YXZ, yaw, pitch, roll.angle)
    }
}

/// The global rotation of a billboard at `global_transform` that faces `target_translation`:
/// the requested axes come from the target, the others stay.
#[inline]
fn billboard_target_rotation(
    mode: BillboardMode,
    global_transform: &GlobalTransform,
    target_translation: Vec3,
    target_roll: TargetRoll,
) -> Quat {
    let target_direction = target_translation - global_transform.translation();
    if mode.0 == BillboardMode::ALL {
        return look_rotation_yxz(target_direction, target_roll);
    }
    let (mut yaw, mut pitch, mut roll) = global_transform.rotation().to_euler(EulerRot::YXZ);
    if mode.yaw() {
        yaw = target_direction.x.atan2(target_direction.z);
    }
    if mode.pitch() {
        pitch = -target_direction.y.atan2(target_direction.xz().length());
    }
    if mode.roll() {
        roll = target_roll.angle;
    }
    Quat::from_euler(EulerRot::YXZ, yaw, pitch, roll)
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
    let cam_target = cam.single().ok().map(|t| {
        let roll = TargetRoll::new(t.rotation.to_euler(EulerRot::YXZ).2);
        (t.translation, roll)
    });

    let mut cached_parent_inv: Option<(Entity, ParentInv)> = None;

    for (mut local_transform, global_transform, billboard, parent, scene_entity) in q.iter_mut() {
        if billboard.mode.is_none() {
            continue;
        }

        // resolve the transform to face: the main camera by default, or the target entity if set.
        // if the target can't be resolved (missing / deleted), skip so the entity keeps its rotation.
        let (target_g_translation, target_roll) = match billboard.target {
            None => {
                let Some(cam_target) = cam_target else {
                    continue;
                };
                cam_target
            }
            Some(target) => {
                let Some(target_gt) = contexts
                    .get(scene_entity.root)
                    .ok()
                    .and_then(|ctx| ctx.bevy_entity(target))
                    .and_then(|entity| global_transforms.get(entity).ok())
                else {
                    continue;
                };
                let roll = if billboard.mode.roll() {
                    target_gt.rotation().to_euler(EulerRot::YXZ).2
                } else {
                    0.0
                };
                (target_gt.translation(), TargetRoll::new(roll))
            }
        };

        // get reference frame inverse (reused across siblings sharing the same parent)
        let parent_entity = parent.parent();
        let parent_inv = match cached_parent_inv {
            Some((cached, inv)) if cached == parent_entity => inv,
            _ => {
                let frame = global_transforms.get(parent_entity).unwrap();
                let inv = parent_inv_for(frame);
                cached_parent_inv = Some((parent_entity, inv));
                inv
            }
        };

        let target_global_rot = billboard_target_rotation(
            billboard.mode,
            global_transform,
            target_g_translation,
            target_roll,
        );
        let target_local_rotation = match parent_inv {
            ParentInv::Rotation(parent_inv_rot)
                if global_transform.affine().matrix3.determinant() > 0.0 =>
            {
                parent_inv_rot * target_global_rot
            }
            _ => {
                let parent_inv_3x3 = match parent_inv {
                    ParentInv::Rotation(parent_inv_rot) => Mat3::from_quat(parent_inv_rot),
                    ParentInv::Matrix(parent_inv_3x3) => parent_inv_3x3,
                };
                mat3_rotation(
                    parent_inv_3x3
                        * (Mat3::from_quat(target_global_rot)
                            * Mat3::from_diagonal(global_transform.scale())),
                )
            }
        };

        // just update the rotation so that scale and translation don't drift, or change on first frame if GlobalTransform is not yet updated
        if !rotations_equal(local_transform.rotation, target_local_rotation) {
            local_transform.rotation = target_local_rotation;
        }
    }
}

#[cfg(test)]
mod tests {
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
    fn negative_scale_preserves_orientation_and_stabilizes() {
        let parent_transform = Transform {
            translation: Vec3::new(1.0, 2.0, -3.0),
            rotation: Quat::from_rotation_y(0.5),
            scale: Vec3::new(-1.0, 1.0, 1.0),
        };
        let child_transform = Transform {
            translation: Vec3::new(2.0, 1.0, 3.0),
            rotation: Quat::IDENTITY,
            scale: Vec3::new(1.0, -1.0, 1.0),
        };
        let camera_transform = Transform::from_translation(Vec3::new(-4.0, 5.0, 6.0))
            .with_rotation(Quat::from_euler(EulerRot::YXZ, 0.2, 0.1, 0.35));

        let (mut app, _camera, child) = setup_billboard_app(
            parent_transform,
            child_transform,
            camera_transform,
            BillboardMode(BillboardMode::ALL),
        );

        app.update();

        let parent_gt = GlobalTransform::from(parent_transform);
        let expected_rot = reference_local_rotation(
            parent_gt,
            parent_gt * child_transform,
            GlobalTransform::from(camera_transform),
            BillboardMode(BillboardMode::ALL),
        );
        let actual_rot = app.world().get::<Transform>(child).unwrap().rotation;
        assert!(
            rotations_equal(actual_rot, expected_rot),
            "expected {expected_rot:?}, got {actual_rot:?}"
        );

        // Next steady-state frame should stabilize without marking Transform changed.
        app.world_mut().increment_change_tick();
        let before_steady = app.world().read_change_tick();
        app.update();
        let after_steady = app.world().read_change_tick();
        let transform_ref = app.world().entity(child).get_ref::<Transform>().unwrap();
        assert!(
            !transform_ref
                .last_changed()
                .is_newer_than(before_steady, after_steady),
            "negative-scale billboard should stabilize without dirtying Transform"
        );
    }

    fn reference_local_rotation(
        parent_gt: GlobalTransform,
        child_gt: GlobalTransform,
        target_gt: GlobalTransform,
        mode: BillboardMode,
    ) -> Quat {
        let (_, target_g_rotation, target_g_translation) =
            target_gt.to_scale_rotation_translation();
        let (g_scale, g_rotation, g_translation) = child_gt.to_scale_rotation_translation();
        let (mut yaw, mut pitch, mut roll) = g_rotation.to_euler(EulerRot::YXZ);
        let target_direction = target_g_translation - g_translation;
        if mode.yaw() {
            yaw = target_direction.x.atan2(target_direction.z);
        }
        if mode.pitch() {
            pitch = -target_direction.y.atan2(target_direction.xz().length());
        }
        if mode.roll() {
            roll = target_g_rotation.to_euler(EulerRot::YXZ).2;
        }
        let target_global = Transform {
            translation: g_translation,
            rotation: Quat::from_euler(EulerRot::YXZ, yaw, pitch, roll),
            scale: g_scale,
        };
        let target_local = Transform::from_matrix(
            parent_gt.compute_matrix().inverse() * target_global.compute_matrix(),
        );
        target_local.rotation
    }

    #[test]
    fn all_modes_match_reference_for_camera_and_distinct_parents() {
        let parents = [
            Transform {
                translation: Vec3::new(3.0, -1.0, 2.0),
                rotation: Quat::from_euler(EulerRot::YXZ, 0.7, -0.3, 0.2),
                scale: Vec3::splat(2.5),
            },
            Transform {
                translation: Vec3::new(3.0, -1.0, 2.0),
                rotation: Quat::from_euler(EulerRot::YXZ, 0.7, -0.3, 0.2),
                scale: Vec3::new(1.5, 0.75, 2.0),
            },
            Transform {
                translation: Vec3::new(-4.0, 2.5, -1.5),
                rotation: Quat::from_euler(EulerRot::YXZ, -1.1, 0.4, -0.5),
                scale: Vec3::new(-1.0, 1.0, 1.0),
            },
        ];
        let children = [
            Transform {
                translation: Vec3::new(1.2, -0.8, 2.4),
                rotation: Quat::from_euler(EulerRot::YXZ, 0.3, 0.4, -0.2),
                scale: Vec3::new(1.2, 0.8, 2.0),
            },
            Transform {
                translation: Vec3::new(1.2, -0.8, 2.4),
                rotation: Quat::from_euler(EulerRot::YXZ, 0.3, 0.4, -0.2),
                scale: Vec3::new(1.0, -1.0, 1.0),
            },
        ];
        let cameras =
            [
                Transform::from_translation(Vec3::new(7.0, 4.0, -9.0))
                    .with_rotation(Quat::from_euler(EulerRot::YXZ, 0.6, -0.25, 0.45)),
                // Directly overhead (degenerate horizontal direction, xz_sq == 0).
                Transform::from_translation(Vec3::new(0.0, 20.0, 0.0))
                    .with_rotation(Quat::from_euler(EulerRot::YXZ, 0.0, 0.0, 0.3)),
            ];

        for mode_bits in 0..=BillboardMode::ALL {
            for parent_tf in parents {
                for child_init in children {
                    for camera_transform in cameras {
                        let mode = BillboardMode(mode_bits);
                        let (mut app, _cam, child) =
                            setup_billboard_app(parent_tf, child_init, camera_transform, mode);
                        let initial_child_gt = GlobalTransform::from(parent_tf) * child_init;
                        let expected = if mode.is_none() {
                            child_init.rotation
                        } else {
                            reference_local_rotation(
                                GlobalTransform::from(parent_tf),
                                initial_child_gt,
                                GlobalTransform::from(camera_transform),
                                mode,
                            )
                        };

                        app.update();
                        let actual = app.world().get::<Transform>(child).unwrap().rotation;
                        assert!(
                            rotations_equal(actual, expected),
                            "mode={mode_bits} parent={parent_tf:?} child={child_init:?}: expected {expected:?}, got {actual:?}"
                        );
                    }
                }
            }
        }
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

        let final_cam_tf = *app.world().get::<Transform>(camera).unwrap();
        let expected = reference_local_rotation(
            GlobalTransform::from(parent_tf),
            GlobalTransform::from(child_tf),
            GlobalTransform::from(final_cam_tf),
            BillboardMode(BillboardMode::ALL),
        );
        let actual = app.world().get::<Transform>(child).unwrap().rotation;
        let dot = actual.dot(expected).abs().min(1.0);
        let angular_err = 2.0 * dot.acos();
        assert!(
            angular_err < 1e-4,
            "slow camera drift exceeded tolerance: angular_err={angular_err}"
        );
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "billboard_bench.rs"]
mod bench;
