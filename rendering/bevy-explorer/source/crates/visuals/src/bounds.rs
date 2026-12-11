//! Invisible walls around the parcels the player is kept on (`--bounds` / `?bounds=`, a LAND or an
//! estate the web Shop shows in its scene view). One wall per parcel edge that no other parcel of
//! the set shares, standing the avatar's radius out of it (PlayerBounds::walls), so an estate of
//! any shape is closed along its outline and open inside, and a body whose centre is on the set
//! never touches a wall.

use bevy::prelude::*;
use common::structs::PlayerBounds;
use dcl_component::SceneEntityId;
use scene_runner::update_world::mesh_collider::{ColliderId, SceneColliderData};

pub(crate) struct BoundsPlugin;

impl Plugin for BoundsPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(Startup, spawn_walls.run_if(resource_exists::<PlayerBounds>));
    }
}

#[derive(Component)]
struct BoundWalls;

fn spawn_walls(mut commands: Commands, bounds: Res<PlayerBounds>) {
    let mut colliders = SceneColliderData::default();
    for (index, (centre, half_extents)) in bounds.walls().iter().copied().enumerate() {
        let id = ColliderId::new(
            SceneEntityId::ROOT,
            Some("bounds wall".to_owned()),
            index as u32,
        );
        colliders.set_wall(&id, centre, half_extents, Quat::IDENTITY);
    }
    commands.spawn((
        Name::new("Bound walls"),
        BoundWalls,
        colliders,
        Transform::default(),
    ));
}

#[cfg(test)]
mod tests {
    use common::partition::PARCEL_SIZE;

    use super::*;

    /// The avatar's radius, as the walls meet it.
    const RADIUS: f32 = common::dynamics::PLAYER_COLLIDER_RADIUS;
    const OUT: f32 = PlayerBounds::WALL_OFFSET + PlayerBounds::WALL_HALF_THICKNESS;

    /// The distance on the ground from (x, z) to a wall's box.
    fn to_wall(x: f32, z: f32, (centre, half): (Vec3, Vec3)) -> f32 {
        let gap = (Vec2::new(x, z) - centre.xz()).abs() - half.xz();
        gap.max(Vec2::ZERO).length()
    }

    /// Points over the parcels of `set`: corners, edges' middles and points 1 cm in from each edge.
    fn points_on(set: &[IVec2]) -> Vec<(f32, f32)> {
        let mut out = Vec::new();
        for p in set {
            let (west, north) = (p.x as f32 * PARCEL_SIZE, -(p.y + 1) as f32 * PARCEL_SIZE);
            for fx in [0.0, 0.01, 0.5, 0.99, 1.0] {
                for fz in [0.0, 0.01, 0.5, 0.99, 1.0] {
                    out.push((west + fx * PARCEL_SIZE, north + fz * PARCEL_SIZE));
                }
            }
        }
        out
    }

    #[test]
    fn one_parcel_is_closed_by_four_walls_standing_the_avatars_radius_out_of_its_edges() {
        let walls = PlayerBounds::new(vec![IVec2::new(2, 3)]).walls().to_vec();
        assert_eq!(walls.len(), 4);
        // parcel (2, 3): x from 32 to 48, z from -64 to -48; each wall out by the radius plus its half thickness
        let centres: Vec<(f32, f32)> = walls.iter().map(|(c, _)| (c.x, c.z)).collect();
        assert!(centres.contains(&(40.0, -64.0 - OUT)), "north {centres:?}");
        assert!(centres.contains(&(40.0, -48.0 + OUT)), "south {centres:?}");
        assert!(centres.contains(&(32.0 - OUT, -56.0)), "west {centres:?}");
        assert!(centres.contains(&(48.0 + OUT, -56.0)), "east {centres:?}");
        for (centre, half) in &walls {
            assert_eq!(centre.y - half.y, PlayerBounds::WALL_BOTTOM);
            assert_eq!(centre.y + half.y, PlayerBounds::WALL_TOP);
            // run on past both corners, so they close
            let run_on = PlayerBounds::WALL_OFFSET + 2.0 * PlayerBounds::WALL_HALF_THICKNESS;
            assert!(
                (half.x.max(half.z) - (PARCEL_SIZE / 2.0 + run_on)).abs() < 1e-4,
                "{half}"
            );
        }
    }

    #[test]
    fn a_body_whose_centre_is_on_the_set_touches_no_wall() {
        // one parcel, an L, two parcels apart, a zig-zag, and two touching only at a corner, both ways
        for set in [
            vec![IVec2::ZERO],
            vec![IVec2::ZERO, IVec2::X, IVec2::ONE],
            vec![IVec2::ZERO, IVec2::new(2, 0)],
            vec![IVec2::ZERO, IVec2::Y, IVec2::new(1, 1), IVec2::new(1, 2)],
            vec![IVec2::ZERO, IVec2::ONE],
            vec![IVec2::X, IVec2::Y],
        ] {
            let bounds = PlayerBounds::new(set.clone());
            for (x, z) in points_on(&set) {
                for wall in bounds.walls() {
                    assert!(
                        to_wall(x, z, *wall) >= RADIUS - 1e-4,
                        "{set:?}: ({x}, {z}) is {} from {wall:?}",
                        to_wall(x, z, *wall)
                    );
                }
            }
        }
    }

    #[test]
    fn parcels_meeting_only_at_a_corner_keep_their_walls_off_each_other() {
        for (pair, corner) in [
            (vec![IVec2::ZERO, IVec2::ONE], Vec2::new(16.0, -16.0)),
            (vec![IVec2::X, IVec2::Y], Vec2::new(16.0, -16.0)),
        ] {
            let bounds = PlayerBounds::new(pair.clone());
            // half a metre into each held parcel from the corner: clear of every wall
            for p in &pair {
                let into = Vec2::new(
                    p.x as f32 * PARCEL_SIZE + 8.0,
                    -(p.y as f32) * PARCEL_SIZE - 8.0,
                ) - corner;
                let point = corner + into.signum() * 0.5;
                for wall in bounds.walls() {
                    assert!(
                        to_wall(point.x, point.y, *wall) >= RADIUS - 1e-4,
                        "{pair:?}: {point} by {wall:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn no_wall_stands_over_the_set_at_an_inner_corner() {
        // the L's inner corner at x 16, z -16: (0,1) is left out, and the walls of (0,0)'s north edge and of
        // (1,1)'s west edge cross inside it rather than running on over (0,0) or (1,1)
        for ell in [
            vec![IVec2::ZERO, IVec2::X, IVec2::ONE],
            vec![IVec2::X, IVec2::ZERO, IVec2::Y],
        ] {
            let bounds = PlayerBounds::new(ell.clone());
            assert_eq!(bounds.walls().len(), 8);
            for p in &ell {
                let (west, north) = (p.x as f32 * PARCEL_SIZE, -(p.y + 1) as f32 * PARCEL_SIZE);
                for (centre, half) in bounds.walls() {
                    let overlap = (centre.xz() - Vec2::new(west + 8.0, north + 8.0)).abs()
                        - (half.xz() + Vec2::splat(8.0));
                    assert!(
                        overlap.x >= -1e-4 || overlap.y >= -1e-4,
                        "{ell:?}: a wall over {p}: {centre} {half}"
                    );
                }
            }
        }
    }

    #[test]
    fn the_outermost_parcels_get_their_walls() {
        // the furthest coordinate `--bounds` takes (system_api_types' BOUNDS_MAX_COORD)
        let max = i16::MAX as i32 - 1;
        let corner = PlayerBounds::new(vec![IVec2::new(max, -max)])
            .walls()
            .to_vec();
        assert_eq!(corner.len(), 4);
        let east = (max + 1) as f32 * PARCEL_SIZE + OUT;
        assert!(corner.iter().any(|(c, _)| c.x == east), "{corner:?}");
        assert!(corner.iter().all(|(c, h)| c.is_finite() && h.is_finite()));
    }

    #[test]
    fn walls_rise_from_the_options_parcels() {
        let mut app = App::new();
        app.insert_resource(PlayerBounds::new(vec![
            IVec2::new(-37, -108),
            IVec2::new(-36, -108),
        ]))
        .add_plugins(BoundsPlugin);
        app.update();
        let mut query = app
            .world_mut()
            .query_filtered::<&SceneColliderData, With<BoundWalls>>();
        assert_eq!(query.iter(app.world()).count(), 1);
        let mut none = App::new();
        none.add_plugins(BoundsPlugin);
        none.update();
        let mut query = none
            .world_mut()
            .query_filtered::<&SceneColliderData, With<BoundWalls>>();
        assert_eq!(query.iter(none.world()).count(), 0);
    }
}
