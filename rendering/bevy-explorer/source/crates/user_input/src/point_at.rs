use bevy::prelude::*;
use common::{
    inputs::SystemAction,
    sets::SceneSets,
    structs::{AvatarDynamicState, MoveKind, PointAtSync, PointerTargetType, PrimaryUser},
};
use dcl_component::{
    proto_components::sdk::components::ColliderLayer, transform_and_parent::DclTranslation,
};
use input_manager::{InputManager, InputPriority};
use scene_runner::{
    update_scene::pointer_results::{PointerRay, PointerTargetInfo, WorldPointerTarget},
    update_world::mesh_collider::{GlobalGroundCollider, SceneColliderData, GROUND_COLLISION_MASK},
};

/// Once latched, pointing persists for this many seconds (matches unity's
/// `CharacterControllerSettings.PointAtDuration`). Cancelled early by leaving
/// the idle move-state.
const POINT_AT_DURATION: f32 = 10.0;

/// Fallback distance when the cursor ray doesn't hit anything. Pushed past
/// unity's 100m marker-visibility threshold so receivers don't draw a billboard
/// for "pointing into the sky".
const NO_HIT_DISTANCE: f32 = 200.0;

/// On release, if the cursor ray has swung more than this many degrees from
/// where it was at press, treat the gesture as a drag (cursor manipulation)
/// rather than a click — drop the latch instead of holding for the full
/// duration.
const DRAG_CANCEL_DEG: f32 = 2.0;

/// Pointing at another player's avatar from within this radius is rejected
/// — the arm would have to bend around them and reads weirdly. Matches
/// unity's `HandPointAtSystem.cs:150-154`.
const MIN_AVATAR_TARGET_DISTANCE: f32 = 2.0;

pub struct PointAtPlugin;

impl Plugin for PointAtPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(Update, capture_point_at.in_set(SceneSets::Input));
    }
}

/// What the pointer target means for a point-at gesture.
enum PointAtTarget {
    /// The gesture is not made: the cursor is over UI, or over another player's avatar from up
    /// close.
    Rejected,
    /// The cursor ray hit something here.
    Hit(Vec3),
    /// The cursor ray hit the player's own avatar, whose collider hides what is behind it.
    OwnAvatar,
    /// Nothing to point at: the ray hit nothing.
    Nothing,
}

/// Reads the pointer target for a point-at gesture by the player `player` standing at
/// `player_position`.
///
/// The player's own avatar is no target: the pointer ray hits its collider, which is always
/// within [`MIN_AVATAR_TARGET_DISTANCE`] and would otherwise reject every gesture made with the
/// cursor over it; the gesture only targets other avatars.
fn point_at_target(
    target: Option<&PointerTargetInfo>,
    player: Entity,
    player_position: Vec3,
) -> PointAtTarget {
    let Some(target) = target else {
        return PointAtTarget::Nothing;
    };
    match target.ty {
        // If the cursor is over UI, the click belongs to that UI — don't hijack it for a
        // point-at gesture.
        PointerTargetType::Ui => PointAtTarget::Rejected,
        PointerTargetType::Avatar if target.container == player => PointAtTarget::OwnAvatar,
        // Pointing at a player avatar from up close looks bad — the arm has to bend around them.
        // Bail rather than produce that.
        PointerTargetType::Avatar
            if target
                .position
                .is_some_and(|at| (at - player_position).length() < MIN_AVATAR_TARGET_DISTANCE) =>
        {
            PointAtTarget::Rejected
        }
        _ => target
            .position
            .map_or(PointAtTarget::Nothing, PointAtTarget::Hit),
    }
}

fn capture_point_at(
    input_manager: InputManager,
    world_target: Res<WorldPointerTarget>,
    pointer_ray: Res<PointerRay>,
    time: Res<Time>,
    mut player: Query<
        (
            Entity,
            &mut PointAtSync,
            &AvatarDynamicState,
            &GlobalTransform,
        ),
        With<PrimaryUser>,
    >,
    mut latch_until: Local<f64>,
    mut press_origin_dir: Local<Option<Vec3>>,
    mut colliders: Query<(&mut SceneColliderData, Has<GlobalGroundCollider>)>,
) {
    let Ok((player_entity, mut sync, dynamics, player_global)) = player.single_mut() else {
        return;
    };
    let now = time.elapsed_secs_f64();
    let idle = dynamics.move_kind == MoveKind::Idle;

    // Drop the latch the moment we leave idle — pointing while running looks
    // wrong and unity gates the same way.
    if !idle {
        *latch_until = 0.0;
        *press_origin_dir = None;
        sync.is_pointing = false;
        return;
    }

    let action = SystemAction::PointAt;

    // Stash the ray direction at press so we can decide on release whether
    // this was a click or a drag.
    if input_manager.just_down(action, InputPriority::None) {
        *press_origin_dir = pointer_ray.0.as_ref().map(|r| *r.direction);
    }

    // On release, compare the ray direction now to where it was at press.
    // If the cursor swung past the threshold, drop the latch — the user was
    // manipulating the camera/cursor, not pointing.
    if input_manager.just_up(action) {
        if let (Some(origin_dir), Some(ray)) = (*press_origin_dir, pointer_ray.0.as_ref()) {
            let dot = origin_dir.dot(*ray.direction).clamp(-1.0, 1.0);
            if dot.acos().to_degrees() > DRAG_CANCEL_DEG {
                *latch_until = 0.0;
                *press_origin_dir = None;
                sync.is_pointing = false;
                return;
            }
        }
        *press_origin_dir = None;
    }

    // While the button is held, keep re-sampling the target so the user can
    // re-aim by dragging. On release the latch counts down with `target_world`
    // frozen at the last sample — point and walk away rather than tracking.
    if input_manager.is_down(action, InputPriority::None) {
        let (scene_hit, behind_own_avatar) = match point_at_target(
            world_target.0.as_ref(),
            player_entity,
            player_global.translation(),
        ) {
            PointAtTarget::Rejected => return,
            PointAtTarget::Hit(at) => (Some(at), false),
            PointAtTarget::OwnAvatar => (None, true),
            PointAtTarget::Nothing => (None, false),
        };

        // Prefer a real hit (scene/avatar collider, or the terrain outside
        // scenes when it is nearer). The player's own avatar hides the scene
        // collider behind it from the pointer target, so then the scenes are
        // cast here too. If the cursor is over empty space, project
        // the ray to the fallback distance — but if the ray would dip below the
        // ground plane before then, clamp to y=0 so we point at a sensible
        // piece of ground rather than under the world.
        let terrain_hit = pointer_ray.0.and_then(|r| {
            colliders
                .iter_mut()
                .filter_map(|(mut colliders, is_ground)| {
                    let (mask, skip_inside) = if is_ground {
                        (
                            ColliderLayer::ClPhysics as u32 | GROUND_COLLISION_MASK,
                            false,
                        )
                    } else if behind_own_avatar {
                        (ColliderLayer::ClPointer as u32, true)
                    } else {
                        return None;
                    };
                    colliders.cast_ray_nearest(
                        r.origin,
                        *r.direction,
                        NO_HIT_DISTANCE,
                        mask,
                        skip_inside,
                        false,
                        None,
                    )
                })
                .map(|hit| r.origin + *r.direction * hit.toi)
                .min_by(|a, b| {
                    a.distance_squared(r.origin)
                        .total_cmp(&b.distance_squared(r.origin))
                })
        });
        let hit = match (scene_hit, terrain_hit, pointer_ray.0) {
            (Some(scene), Some(terrain), Some(r))
                if terrain.distance_squared(r.origin) < scene.distance_squared(r.origin) =>
            {
                Some(terrain)
            }
            (scene, terrain, _) => scene.or(terrain),
        };
        let target_bevy = hit.or_else(|| {
            pointer_ray.0.map(|r| {
                let mut t = NO_HIT_DISTANCE;
                if r.direction.y < 0.0 {
                    let to_ground = -r.origin.y / r.direction.y;
                    if to_ground > 0.0 && to_ground < t {
                        t = to_ground;
                    }
                }
                r.origin + *r.direction * t
            })
        });
        if let Some(target_bevy) = target_bevy {
            let dcl = DclTranslation::from_bevy_translation(target_bevy);
            sync.target_world = Vec3::new(dcl.0[0], dcl.0[1], dcl.0[2]);
            sync.is_pointing = true;
            *latch_until = now + POINT_AT_DURATION as f64;
            return;
        }
    }

    if now >= *latch_until {
        sync.is_pointing = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::math::FloatOrd;
    use common::inputs::InputMap;
    use dcl_component::SceneEntityId;
    use input_manager::{CumulativeAxisData, InputPriorities};
    use rapier3d_f64::prelude::{ColliderBuilder, Group, InteractionGroups, InteractionTestMode};
    use scene_runner::update_world::mesh_collider::ColliderId;

    /// An app running only `capture_point_at`, with a primary player idle at the origin.
    fn app() -> (App, Entity) {
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<InputMap>()
            .init_resource::<ButtonInput<KeyCode>>()
            .init_resource::<ButtonInput<MouseButton>>()
            .init_resource::<CumulativeAxisData>()
            .init_resource::<InputPriorities>()
            .init_resource::<WorldPointerTarget>()
            .init_resource::<PointerRay>()
            .add_systems(Update, capture_point_at);
        let player = app
            .world_mut()
            .spawn((
                PrimaryUser::default(),
                PointAtSync::default(),
                AvatarDynamicState::default(),
                GlobalTransform::default(),
            ))
            .id();
        (app, player)
    }

    /// A third-person camera behind the player, looking along -z over the player's shoulder.
    fn aim_over_the_shoulder(app: &mut App) {
        app.world_mut().resource_mut::<PointerRay>().0 =
            Some(Ray3d::new(Vec3::new(0.0, 2.0, 4.0), Dir3::NEG_Z));
    }

    fn avatar_hit(app: &mut App, container: Entity, position: Vec3) {
        app.world_mut().resource_mut::<WorldPointerTarget>().0 = Some(PointerTargetInfo {
            container,
            mesh_name: None,
            distance: FloatOrd(position.length()),
            camera_distance: FloatOrd(1.0),
            in_scene: true,
            position: Some(position),
            normal: None,
            face: None,
            ty: PointerTargetType::Avatar,
            screen_space: false,
        });
    }

    fn press_q_and_update(app: &mut App) -> PointAtSync {
        app.world_mut()
            .resource_mut::<ButtonInput<KeyCode>>()
            .press(KeyCode::KeyQ);
        app.update();
        *app.world_mut()
            .query_filtered::<&PointAtSync, With<PrimaryUser>>()
            .single(app.world())
            .unwrap()
    }

    #[test]
    fn q_points_at_what_the_cursor_ray_reaches() {
        let (mut app, _) = app();
        aim_over_the_shoulder(&mut app);

        let sync = press_q_and_update(&mut app);

        assert!(sync.is_pointing);
        // no hit: the target is the far point of the ray (in dcl's mirrored z)
        assert!(sync.target_world.z > 100.0, "{:?}", sync.target_world);
    }

    #[test]
    fn q_over_the_players_own_avatar_points() {
        let (mut app, player) = app();
        // a ray at chest height, so the hit lies within MIN_AVATAR_TARGET_DISTANCE of the feet
        app.world_mut().resource_mut::<PointerRay>().0 =
            Some(Ray3d::new(Vec3::new(0.0, 1.2, 4.0), Dir3::NEG_Z));
        // the pointer ray meets the player's own capsule about 1.2 m from its feet
        avatar_hit(&mut app, player, Vec3::new(0.0, 1.2, 0.3));

        let sync = press_q_and_update(&mut app);

        assert!(sync.is_pointing);
    }

    #[test]
    fn q_over_the_players_own_avatar_points_at_the_scene_behind_it() {
        let (mut app, player) = app();
        aim_over_the_shoulder(&mut app);
        avatar_hit(&mut app, player, Vec3::new(0.0, 2.0, 1.0));
        // a wall 10 m behind the player, across the ray
        let id = ColliderId::new(SceneEntityId::new(600, 0), None, 0);
        let layers = Group::from_bits_truncate(ColliderLayer::ClPointer as u32);
        let wall = ColliderBuilder::cuboid(5.0, 5.0, 0.5)
            .collision_groups(InteractionGroups::new(
                layers,
                layers,
                InteractionTestMode::And,
            ))
            .build();
        let mut scene = SceneColliderData::default();
        scene.set_collider(&id, wall, None);
        scene.update_collider_transform(&id, &GlobalTransform::from_xyz(0.0, 2.0, -10.0));
        app.world_mut().spawn(scene);

        let sync = press_q_and_update(&mut app);

        assert!(sync.is_pointing);
        // the wall's near face, in dcl's mirrored z
        assert!(
            (sync.target_world.z - 9.5).abs() < 1e-3,
            "{:?}",
            sync.target_world
        );
    }

    #[test]
    fn q_over_another_avatar_within_two_metres_does_not_point() {
        let (mut app, _) = app();
        aim_over_the_shoulder(&mut app);
        let other = app.world_mut().spawn_empty().id();
        avatar_hit(&mut app, other, Vec3::new(0.5, 1.0, -1.5));

        let sync = press_q_and_update(&mut app);

        assert!(!sync.is_pointing);
    }

    #[test]
    fn q_over_a_distant_avatar_points_at_it() {
        let (mut app, _) = app();
        aim_over_the_shoulder(&mut app);
        let other = app.world_mut().spawn_empty().id();
        avatar_hit(&mut app, other, Vec3::new(0.0, 1.0, -5.0));

        let sync = press_q_and_update(&mut app);

        assert!(sync.is_pointing);
        assert_eq!(sync.target_world, Vec3::new(0.0, 1.0, 5.0));
    }

    #[test]
    fn q_while_moving_does_not_point() {
        let (mut app, player) = app();
        aim_over_the_shoulder(&mut app);
        app.world_mut()
            .get_mut::<AvatarDynamicState>(player)
            .unwrap()
            .move_kind = MoveKind::Walk;

        let sync = press_q_and_update(&mut app);

        assert!(!sync.is_pointing);
    }
}
