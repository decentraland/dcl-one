//! Moves an avatar's flight past its newest state
//! ([`Flight`](crate::remote_timeline::flight::Flight)) through the scenes' colliders.

use bevy::{ecs::entity::EntityHashMap, math::DVec3, platform::collections::HashSet, prelude::*};
use scene_runner::update_world::mesh_collider::{slide_avatar, ColliderId, SceneColliderData};

/// How far the capsule is tried along the flight's acceleration, m, to see whether what it met
/// holds it.
const HOLD_PROBE: f32 = 0.01;
/// A collider holds the avatar when it leaves no more than this share of a move along its
/// acceleration: one that faces it within 45°. A steeper one turns the flight along itself.
const HOLD_SHARE: f32 = 0.5;

/// Moves the capsule of a flight at `acceleration` by `by` from `from`. Returns how far it got
/// and whether it is held there.
///
/// What it meets turns the move, as it turns the local player's. A flight ends against a collider
/// that keeps it from going where it accelerates to: that is the ground of a jump, whichever way
/// the scene pulls, and a wall is not. One that does not accelerate ends at the first collider it
/// meets.
///
/// `started_in` are the colliders the flight started in. They are not in its way until it has
/// left them, but can hold it: a position off the wire can be inside the floor the avatar was
/// about to land on.
pub(super) fn fly(
    scenes: &mut Query<(Entity, &mut SceneColliderData)>,
    from: DVec3,
    by: Vec3,
    acceleration: Vec3,
    started_in: &mut EntityHashMap<HashSet<ColliderId>>,
) -> (Vec3, bool) {
    started_in.retain(|scene, ids| {
        let Ok((_, mut colliders)) = scenes.get_mut(*scene) else {
            return false;
        };
        let overlapped = colliders.avatar_overlaps(from);
        ids.retain(|id| overlapped.contains(id));
        !ids.is_empty()
    });
    let left_out = &*started_in;
    let (end, _, sweeps) = slide_avatar(scenes, from, by.as_dvec3(), 1.0, |scene| {
        left_out.get(&scene).into_iter().flatten().collect()
    });
    let mut moved = (end - from).as_vec3();
    // The world's floor stops an avatar where no collider does, as it stops the local player.
    let world_floor = -from.y as f32;
    let on_world_floor = by.y < 0.0 && moved.y <= world_floor;
    if on_world_floor {
        moved.y = world_floor;
    }
    let met = sweeps > 1 || on_world_floor;
    let Some(along) = acceleration.try_normalize() else {
        return (moved, met);
    };
    if !(met || !started_in.is_empty()) || by.dot(along) < 0.0 {
        return (moved, false);
    }
    let probe = along * HOLD_PROBE;
    let (_, left, _) = slide_avatar(
        scenes,
        from + moved.as_dvec3(),
        probe.as_dvec3(),
        1.0,
        |_| HashSet::new(),
    );
    let mut left = left.as_vec3();
    if on_world_floor {
        left.y = left.y.max(0.0);
    }
    (moved, left.dot(along) <= HOLD_SHARE * HOLD_PROBE)
}
