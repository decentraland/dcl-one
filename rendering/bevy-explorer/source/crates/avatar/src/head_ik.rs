use bevy::prelude::*;
use common::{
    sets::PostUpdateSets,
    structs::{AttachPoints, HeadSync, PointAtSync},
};
use dcl_component::transform_and_parent::DclTranslation;

use crate::{
    animate::{is_emoting, ActiveEmote, MaskedEmote},
    point_at_ik::apply_point_at_ik,
    AvatarShape,
};

pub struct HeadIkPlugin;

impl Plugin for HeadIkPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<HeadIkConfig>();
        // `apply_head_ik` runs after `apply_point_at_ik` so it reads the
        // post-point-at avatar yaw (point_at writes avatar.rotation inline
        // for the local player). Without this ordering, our per-frame
        // body-delta compensation reads a yaw that's stale by one
        // point_at write and the head jitters during a body rotation.
        app.add_systems(
            PostUpdate,
            (cache_head_ik_rig, apply_head_ik.after(apply_point_at_ik))
                .chain()
                .in_set(PostUpdateSets::InverseKinematics),
        );
        app.add_systems(PostUpdate, reset_head_ik_chain.before(bevy::app::Animation));
    }
}

#[derive(Component)]
pub struct HeadIkRig {
    /// The avatar's head bone, found via the `avatar_head` attach point's
    /// parent. The attach point is reparented onto the bone during avatar
    /// build (see `lib.rs::reparent_attach_point`).
    pub head: Entity,
    /// Bones that share the gaze swing, ordered root→tip (e.g.
    /// `[upper_chest, neck, head]`). Each entry is `(bone, yaw_weight,
    /// pitch_weight)`; weights per axis sum to ~1 across the chain so the
    /// total swing is preserved. Spine takes more yaw, head takes more
    /// pitch.
    chain: Vec<(Entity, f32, f32)>,
    /// Smoothed yaw stored as an offset from the avatar's body forward
    /// (DCL convention). Storing relative — not absolute world yaw — means
    /// body rotation propagates to the head instantly without the smoother
    /// having to chase a moving target.
    yaw_offset_deg: f32,
    pitch_deg: f32,
    /// Body yaw (DCL convention) at the end of the last frame. Used to
    /// subtract the per-frame body rotation from `yaw_offset_deg` before
    /// smoothing, so a fast turning body doesn't drag the head world
    /// direction along with it for a frame or two while the smoother
    /// catches up.
    prev_dcl_avatar_yaw: Option<f32>,
}

#[cfg(all(test, feature = "explorer"))]
pub(super) fn test_rig() -> HeadIkRig {
    HeadIkRig {
        head: Entity::PLACEHOLDER,
        chain: vec![],
        yaw_offset_deg: 0.,
        pitch_deg: 0.,
        prev_dcl_avatar_yaw: None,
    }
}

/// Exponential-smoothing time constant (seconds) — time for the smoothed
/// value to cover ~63% of the gap to target. Tuned to absorb 10Hz network
/// jitter on remotes while still feeling responsive on the local rig.
const SMOOTH_TAU: f32 = 0.12;

/// Pitch is a vertical look angle, not a wrap-around heading — clamp before
/// feeding into `from_euler` so values near or past ±90° (gimbal lock) don't
/// flip the head bone through a full revolution.
const PITCH_CLAMP_DEG: f32 = 50.0;

/// Maximum yaw deviation from the avatar's body forward — beyond this the
/// head holds at the limit (waiting for the body to catch up).
const YAW_CLAMP_DEG: f32 = 70.0;

/// Above this deviation the head IK is disabled entirely (caller is looking
/// well past anything the neck could plausibly reach).
const YAW_DISABLE_DEG: f32 = 110.0;

#[derive(Resource, serde::Serialize, serde::Deserialize)]
pub(crate) struct HeadIkConfig {
    enabled: bool,
    smooth_seconds: f32,
    pitch_limit: f32,
    yaw_limit: f32,
    yaw_reset: f32,
}

impl Default for HeadIkConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            smooth_seconds: SMOOTH_TAU,
            pitch_limit: PITCH_CLAMP_DEG,
            yaw_limit: YAW_CLAMP_DEG,
            yaw_reset: YAW_DISABLE_DEG,
        }
    }
}

fn wrap_180(deg: f32) -> f32 {
    let mut d = deg % 360.0;
    if d > 180.0 {
        d -= 360.0;
    } else if d < -180.0 {
        d += 360.0;
    }
    d
}

/// Exponential approach toward `target`, treating both as degrees on a
/// circle: takes the short way around the ±180° wrap.
fn smooth_angle(current: f32, target: f32, alpha: f32) -> f32 {
    current + wrap_180(target - current) * alpha
}

pub(super) fn cache_head_ik_rig(
    mut commands: Commands,
    needs_rig: Query<(Entity, &AttachPoints), (With<AvatarShape>, Without<HeadIkRig>)>,
    has_rig: Query<(Entity, &HeadIkRig), With<AvatarShape>>,
    parents: Query<&ChildOf>,
    transforms: Query<&Transform>,
) {
    // Invalidate stale cache: bone entity got despawned by a wearable swap.
    for (avatar, rig) in &has_rig {
        if transforms.get(rig.head).is_err() {
            commands.entity(avatar).remove::<HeadIkRig>();
        }
    }

    for (avatar, ap) in &needs_rig {
        // The follower entity for the head was reparented onto the head bone, so
        // the bone is the follower's parent. Skip until the GLB has loaded and
        // reparenting has happened — until then the head follower is still a
        // direct child of the avatar entity itself.
        let Ok(head_bone) = parents.get(ap.head).map(|c| c.parent()) else {
            continue;
        };
        if head_bone == avatar {
            continue;
        }
        // Walk up to find neck (parent of head) and an upper-chest/spine bone
        // (grandparent). Bail out of the chain at any step that lands on the
        // avatar entity itself — that means we've run out of skeleton.
        let neck = parents
            .get(head_bone)
            .map(|c| c.parent())
            .ok()
            .filter(|e| *e != avatar);
        let chest = neck
            .and_then(|n| parents.get(n).map(|c| c.parent()).ok())
            .filter(|e| *e != avatar);

        let chain = match (chest, neck) {
            (Some(chest), Some(neck)) => {
                vec![(chest, 0.3, 0.2), (neck, 0.3, 0.3), (head_bone, 0.4, 0.5)]
            }
            (None, Some(neck)) => vec![(neck, 0.5, 0.4), (head_bone, 0.5, 0.6)],
            _ => vec![(head_bone, 1.0, 1.0)],
        };

        debug!(
            "head_ik: cached rig for {:?} (chain: {:?})",
            avatar,
            chain.iter().map(|(e, _, _)| e).collect::<Vec<_>>()
        );
        commands.entity(avatar).try_insert(HeadIkRig {
            head: head_bone,
            chain,
            yaw_offset_deg: 0.0,
            pitch_deg: 0.0,
            prev_dcl_avatar_yaw: None,
        });
    }
}

/// Rest the chain bones at identity (within a few degrees of the idle pose)
/// before animation runs, so a clip with no track for a bone leaves it at
/// rest instead of holding the previous frame's swing — the swing is only
/// ever applied once.
fn reset_head_ik_chain(
    rigs: Query<(Entity, &HeadIkRig)>,
    clock: crate::PoseClock,
    mut transforms: Query<&mut Transform>,
) {
    for (root, rig) in &rigs {
        if clock.delta(root).is_none() {
            continue;
        }
        for &(bone, _, _) in &rig.chain {
            if let Ok(mut t) = transforms.get_mut(bone) {
                t.rotation = Quat::IDENTITY;
            }
        }
    }
}

pub(super) fn apply_head_ik(
    clock: crate::PoseClock,
    config: Res<HeadIkConfig>,
    mut avatars: Query<
        (
            Entity,
            &mut HeadIkRig,
            &HeadSync,
            &PointAtSync,
            Option<(&ActiveEmote, &MaskedEmote)>,
            Option<&crate::remote_ik::RemoteIk>,
            Has<crate::pause_hidden::PausedAnimation>,
        ),
        With<AvatarShape>,
    >,
    parents: Query<&ChildOf>,
    mut tx: ParamSet<(Query<&mut Transform>, TransformHelper)>,
) {
    if !config.enabled {
        if config.is_changed() {
            for (_, mut rig, ..) in &mut avatars {
                rig.yaw_offset_deg = 0.0;
                rig.pitch_deg = 0.0;
                rig.prev_dcl_avatar_yaw = None;
            }
        }
        return;
    }
    let mut writes: Vec<(Entity, Quat)> = Vec::new();

    for (avatar_entity, mut rig, head_sync, point_at, emotes, remote, paused) in &mut avatars {
        let fading = remote.is_some_and(|r| !r.selected);
        if (paused && remote.is_some())
            || (fading && rig.yaw_offset_deg.abs() < 0.01 && rig.pitch_deg.abs() < 0.01)
        {
            rig.yaw_offset_deg = 0.;
            rig.pitch_deg = 0.;
            rig.prev_dcl_avatar_yaw = None;
            continue;
        }
        let Some(dt) = clock.delta(avatar_entity) else {
            continue;
        };

        // Avatar body forward (DCL convention: sign-flipped Y from bevy
        // world). Used as the constraint reference and as the neutral pose
        // we blend back to when the gaze input is off or out of range.
        let Ok(avatar_global) = tx.p1().compute_global_transform(avatar_entity) else {
            continue;
        };
        let bevy_yaw = avatar_global.rotation().to_euler(EulerRot::YXZ).0;
        let dcl_avatar_yaw = -bevy_yaw.to_degrees();

        let alpha = if dt > 0.0 {
            1.0 - (-dt / config.smooth_seconds).exp()
        } else {
            0.0
        };

        // Subtract the body's frame-to-frame rotation from the stored
        // yaw offset before smoothing. The offset is body-relative, so a
        // body rotation of Δ should appear in the offset as −Δ to keep the
        // head's world direction unchanged. Without this the smoother lags
        // by τ behind the body and the head briefly looks past the target
        // during a fast point-at body rotation.
        // Body turns must not keep adding yaw during a fade to neutral.
        if let Some(prev) = rig.prev_dcl_avatar_yaw.filter(|_| !fading) {
            let body_delta = wrap_180(dcl_avatar_yaw - prev);
            rig.yaw_offset_deg = wrap_180(rig.yaw_offset_deg - body_delta);
        }
        rig.prev_dcl_avatar_yaw = Some(dcl_avatar_yaw);

        // Gaze input: while pointing, override the head-sync angles so the
        // head tracks the point-at target — the wire still carries the raw
        // head-sync values, this is purely a display-time substitution.
        // Otherwise fall back to the head-sync angles. Distance is measured
        // from the head bone position so the gaze converges to the target
        // even at point-blank range.
        let (gaze_yaw_deg, gaze_pitch_deg, gaze_active) = if point_at.is_pointing {
            let target_bevy = DclTranslation([
                point_at.target_world.x,
                point_at.target_world.y,
                point_at.target_world.z,
            ])
            .to_bevy_translation();
            if let Ok(head_global) = tx.p1().compute_global_transform(rig.head) {
                let delta = target_bevy - head_global.translation();
                let h_dist = (delta.x * delta.x + delta.z * delta.z).sqrt();
                // DCL yaw of the bevy delta: DCL +Z = bevy -Z, so atan2(x, -z).
                // Pitch is sign-flipped to match the head-sync wire convention
                // (positive pitch_deg = looking down, captured from the
                // camera's rotation on the sender).
                let yaw_dcl = delta.x.atan2(-delta.z).to_degrees();
                let pitch_dcl = -delta.y.atan2(h_dist.max(1e-3)).to_degrees();
                (yaw_dcl, pitch_dcl, true)
            } else {
                (
                    head_sync.yaw_deg,
                    head_sync.pitch_deg,
                    head_sync.yaw_enabled || head_sync.pitch_enabled,
                )
            }
        } else {
            (
                head_sync.yaw_deg,
                head_sync.pitch_deg,
                head_sync.yaw_enabled || head_sync.pitch_enabled,
            )
        };

        // Gaze drives the head only while engaged and the requested yaw
        // stays within the reachable cone; otherwise the target is the
        // neutral (zero offset, level) pose. Both blend-in and blend-out
        // flow through the same smoothing path below. An emote (full or
        // upper body) owns the head, so it releases the gaze.
        let yaw_dev = wrap_180(gaze_yaw_deg - dcl_avatar_yaw);
        let active = !fading
            && gaze_active
            && yaw_dev.abs() <= config.yaw_reset
            && !emotes.is_some_and(|(active, masked)| is_emoting(active, masked));
        let (target_yaw_offset, target_pitch) = if active {
            (
                yaw_dev.clamp(-config.yaw_limit, config.yaw_limit),
                gaze_pitch_deg,
            )
        } else {
            (0.0, 0.0)
        };

        rig.yaw_offset_deg = smooth_angle(rig.yaw_offset_deg, target_yaw_offset, alpha);
        rig.pitch_deg = smooth_angle(rig.pitch_deg, target_pitch, alpha);

        // World-space swing applied as a delta to each bone's rest pose.
        // Yaw axis is world up; pitch axis is the avatar's right vector
        // (perpendicular to body forward in the horizontal plane). Sign on
        // yaw flips DCL → bevy handedness.
        let bevy_yaw_swing = -rig.yaw_offset_deg.to_radians();
        let pitch_swing = -rig
            .pitch_deg
            .clamp(-config.pitch_limit, config.pitch_limit)
            .to_radians();
        let avatar_world_rot = avatar_global.rotation();
        let avatar_right_world = avatar_world_rot * Vec3::X;

        for &(bone, w_yaw, w_pitch) in &rig.chain {
            // Each bone gets a fraction of the total swing applied in WORLD
            // space, then conjugated into its parent's local frame so writing
            // a local rotation gives the intended world delta. Computing all
            // contributions against the pre-IK parent globals (TransformHelper
            // sees no writes until after this loop) keeps the chain math
            // consistent: the cumulative world rotation at the head equals
            // the sum of weighted yaw/pitch around the same axes.
            let Ok(parent) = parents.get(bone).map(|c| c.parent()) else {
                continue;
            };
            let Ok(parent_global) = tx.p1().compute_global_transform(parent) else {
                continue;
            };
            let Ok(bone_global) = tx.p1().compute_global_transform(bone) else {
                continue;
            };
            let parent_world_rot = parent_global.rotation();
            let bone_local_rot = parent_world_rot.inverse() * bone_global.rotation();

            let delta_world = Quat::from_axis_angle(Vec3::Y, bevy_yaw_swing * w_yaw)
                * Quat::from_axis_angle(avatar_right_world, pitch_swing * w_pitch);
            let delta_local = parent_world_rot.inverse() * delta_world * parent_world_rot;
            writes.push((bone, delta_local * bone_local_rot));
        }
    }

    let mut transforms = tx.p0();
    for (bone, rot) in writes {
        if let Ok(mut t) = transforms.get_mut(bone) {
            t.rotation = rot;
        }
    }
}

#[cfg(all(test, feature = "explorer"))]
mod tests {
    use super::*;
    use common::structs::{ForeignAvatar, PrimaryCamera};

    #[test]
    fn held_head_waits_for_the_accumulated_pose_time() {
        use crate::pose_lod::PoseCadence;
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<HeadIkConfig>()
            .add_systems(Update, (reset_head_ik_chain, apply_head_ik).chain());
        let root = app
            .world_mut()
            .spawn((
                AvatarShape(default()),
                Transform::default(),
                HeadSync::default(),
                PointAtSync::default(),
                PoseCadence::held(),
            ))
            .id();
        let rotation = Quat::from_rotation_y(0.5);
        let head = app
            .world_mut()
            .spawn((Transform::from_rotation(rotation), ChildOf(root)))
            .id();
        app.world_mut().entity_mut(root).insert(HeadIkRig {
            head,
            chain: vec![(head, 1., 1.)],
            yaw_offset_deg: 20.,
            pitch_deg: 0.,
            prev_dcl_avatar_yaw: None,
        });
        app.update();
        assert_eq!(
            app.world().get::<Transform>(head).unwrap().rotation,
            rotation
        );
        assert_eq!(
            app.world().get::<HeadIkRig>(root).unwrap().yaw_offset_deg,
            20.
        );
        app.world_mut().get_mut::<PoseCadence>(root).unwrap().delta = Some(SMOOTH_TAU);
        app.update();
        assert!(
            (app.world().get::<HeadIkRig>(root).unwrap().yaw_offset_deg
                - 20. / std::f32::consts::E)
                .abs()
                < 0.001
        );
    }

    fn fading_gaze() -> (App, Entity, Entity, f32) {
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<common::structs::AppConfig>()
            .add_plugins((
                crate::remote_ik::RemoteIkPlugin,
                HeadIkPlugin,
                crate::pause_hidden::PauseHiddenAvatarsPlugin,
            ))
            .insert_resource(crate::remote_ik::IkLimit(1));
        for x in [47., 48.] {
            app.world_mut().spawn((
                ForeignAvatar,
                crate::head_ik::test_rig(),
                GlobalTransform::from_xyz(x, 0., 0.),
            ));
        }
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(std::time::Duration::from_millis(100));
        let root = app
            .world_mut()
            .spawn((
                ForeignAvatar,
                AvatarShape(Default::default()),
                Transform::default(),
                HeadSync {
                    yaw_enabled: true,
                    yaw_deg: 30.,
                    ..default()
                },
                PointAtSync::default(),
            ))
            .id();
        let head = app
            .world_mut()
            .spawn((Transform::default(), ChildOf(root)))
            .id();
        app.world_mut().entity_mut(root).insert(HeadIkRig {
            head,
            chain: vec![(head, 1., 1.)],
            yaw_offset_deg: 0.,
            pitch_deg: 0.,
            prev_dcl_avatar_yaw: None,
        });
        let camera = app
            .world_mut()
            .spawn((PrimaryCamera::default(), Transform::from_xyz(23., 0., 0.)))
            .id();
        app.update();
        let yaw = |app: &App| app.world().get::<HeadIkRig>(root).unwrap().yaw_offset_deg;
        let initial = yaw(&app);
        assert!(initial.abs() > 1.);
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::from_xyz(25., 0., 0.));
        app.update();
        let fading = yaw(&app);
        assert!(fading.abs() > 0. && fading.abs() < initial.abs());
        (app, root, camera, fading.abs())
    }

    fn gaze(app: &App, root: Entity) -> f32 {
        app.world()
            .get::<HeadIkRig>(root)
            .unwrap()
            .yaw_offset_deg
            .abs()
    }

    #[test]
    fn gaze_resets_when_hidden_mid_fade() {
        let (mut app, root, camera, _) = fading_gaze();
        let (build, _) =
            crate::pause_hidden::tests::spawn_build(&mut app, root, InheritedVisibility::HIDDEN);
        app.update();
        assert!(app
            .world()
            .get::<crate::pause_hidden::PausedAnimation>(root)
            .is_some());
        assert_eq!(gaze(&app, root), 0.);
        app.world_mut()
            .entity_mut(build)
            .insert(InheritedVisibility::VISIBLE);
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::default());
        app.update();
        assert!(gaze(&app, root) > 1.);
    }

    #[test]
    fn gaze_recovers_on_camera_loss_mid_fade() {
        let (mut app, root, camera, fading) = fading_gaze();
        app.world_mut().despawn(camera);
        app.update();
        assert!(gaze(&app, root) > fading);
    }

    #[test]
    fn gaze_recovers_on_return_and_override_then_resets_on_rebuild() {
        let (mut app, root, camera, fading) = fading_gaze();
        let yaw = |app: &App| gaze(app, root);
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::from_xyz(22.5, 0., 0.));
        app.update();
        assert!(yaw(&app).abs() > fading.abs());
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::from_xyz(26., 0., 0.));
        app.update();
        let before_override = yaw(&app).abs();
        assert!(before_override > 0.);
        app.world_mut()
            .resource_mut::<crate::remote_ik::IkLimit>()
            .0 = 0;
        app.update();
        assert!(yaw(&app).abs() > before_override);
        app.world_mut()
            .resource_mut::<crate::remote_ik::IkLimit>()
            .0 = 1;
        app.update();
        assert!(yaw(&app).abs() > 0.);
        let replacement = app
            .world_mut()
            .spawn((Transform::default(), ChildOf(root)))
            .id();
        app.world_mut().entity_mut(root).insert(HeadIkRig {
            head: replacement,
            chain: vec![(replacement, 1., 1.)],
            yaw_offset_deg: 0.,
            pitch_deg: 0.,
            prev_dcl_avatar_yaw: None,
        });
        app.update();
        assert_eq!(yaw(&app), 0.);
        let head = replacement;
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::from_xyz(24., 0., 0.));
        for _ in 0..15 {
            app.update();
        }
        assert_eq!(yaw(&app), 0.);
        assert_eq!(
            app.world().get::<Transform>(head).unwrap().rotation,
            Quat::IDENTITY
        );
    }
}
