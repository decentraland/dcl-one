//! Invisible walls around the parcels the player is kept on (`--bounds` / `?bounds=`, a LAND or an
//! estate the web Shop shows in its scene view). One wall per parcel edge that no other parcel of
//! the set shares, so an estate of any shape is closed along its outline and open inside.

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
    use bevy::math::DVec3;
    use common::partition::PARCEL_SIZE;
    use dcl_component::proto_components::sdk::components::ColliderLayer;

    use super::*;

    #[test]
    fn one_parcel_is_closed_by_four_walls_on_its_edges() {
        let walls = PlayerBounds::new(vec![IVec2::new(2, 3)]).walls().to_vec();
        assert_eq!(walls.len(), 4);
        // parcel (2, 3): x from 32 to 48, z from -64 to -48
        let centres: Vec<(f32, f32)> = walls.iter().map(|(c, _)| (c.x, c.z)).collect();
        assert!(centres.contains(&(40.0, -64.0)), "north {centres:?}");
        assert!(centres.contains(&(40.0, -48.0)), "south {centres:?}");
        assert!(centres.contains(&(32.0, -56.0)), "west {centres:?}");
        assert!(centres.contains(&(48.0, -56.0)), "east {centres:?}");
        for (centre, half) in &walls {
            assert_eq!(centre.y - half.y, PlayerBounds::WALL_BOTTOM);
            assert_eq!(centre.y + half.y, PlayerBounds::WALL_TOP);
            assert_eq!(half.x.max(half.z), PARCEL_SIZE / 2.0);
        }
    }

    #[test]
    fn an_estate_is_walled_along_its_outline_and_open_inside() {
        // an L of three parcels: a perimeter of eight parcel edges
        let ell = [IVec2::new(0, 0), IVec2::new(0, 1), IVec2::new(1, 0)];
        let walls = PlayerBounds::new(ell.to_vec()).walls().to_vec();
        assert_eq!(walls.len(), 8);
        // no wall between (0, 0) and its neighbours in the set
        assert!(!walls.iter().any(|(c, _)| (c.x, c.z) == (8.0, -16.0)));
        assert!(!walls.iter().any(|(c, _)| (c.x, c.z) == (16.0, -8.0)));
    }

    #[test]
    fn the_walls_hold_the_avatar_at_any_height_a_scene_reaches() {
        let mut colliders = SceneColliderData::default();
        for (index, (centre, half_extents)) in PlayerBounds::new(vec![IVec2::ZERO])
            .walls()
            .iter()
            .copied()
            .enumerate()
        {
            let id = ColliderId::new(SceneEntityId::ROOT, None, index as u32);
            colliders.set_wall(&id, centre, half_extents, Quat::IDENTITY);
        }
        // from the middle of parcel 0,0 walking east, on a platform at the edge of a 2048-parcel
        // scene (about 220 m) and far above it: the east wall at x = 16 stops the sweep
        for height in [0.0, 210.0, 1000.0, 9000.0] {
            let hit = colliders.cast_avatar_nearest_in_scene(
                DVec3::new(8.0, height, -8.0),
                DVec3::X,
                20.0,
                ColliderLayer::ClPhysics as u32,
                false,
                false,
                Default::default(),
                0.0,
            );
            assert!(hit.is_some(), "no wall at {height} m");
        }
    }

    /// The avatar's radius, as the walls meet it.
    const RADIUS: f32 = common::dynamics::PLAYER_COLLIDER_RADIUS;

    /// x, z on the ground, as bevy lays out parcel (x, y): x east, z south.
    fn at(x: f32, z: f32) -> Vec3 {
        Vec3::new(x, 0.0, z)
    }

    #[test]
    fn a_timed_move_may_leave_the_wall_the_player_stands_against_but_not_close_in() {
        let one = PlayerBounds::new(vec![IVec2::ZERO]);
        // against parcel 0,0's west wall, as the collisions leave a body: its centre the wall's half
        // thickness and the radius from the wall's middle at x = 0, less the collider's overlap
        let beside = at(
            PlayerBounds::WALL_HALF_THICKNESS + RADIUS - common::dynamics::PLAYER_COLLIDER_OVERLAP,
            -8.0,
        );
        assert!(!one.holds_path(beside, beside, RADIUS));
        // away from it, to the middle: allowed, though a sweep that counts the start refuses it
        assert!(one.holds_sweep(beside, at(8.0, -8.0), RADIUS));
        assert!(!one.holds_path(beside, at(8.0, -8.0), RADIUS));
        // diagonally away, also allowed
        assert!(one.holds_sweep(beside, at(10.0, -3.0), RADIUS));
        // into it, or along it to a spot still against it: refused
        assert!(!one.holds_sweep(beside, at(0.1, -8.0), RADIUS));
        assert!(!one.holds_sweep(beside, beside + Vec3::Z * 4.0, RADIUS));
        // from the middle, a way that ends against a wall, or crosses another, is refused as before
        assert!(!one.holds_sweep(at(8.0, -8.0), beside, RADIUS));
        assert!(!one.holds_sweep(at(8.0, -8.0), at(20.0, -8.0), RADIUS));
        // from beside the west wall straight across into the east one: closes in on the east wall
        assert!(!one.holds_sweep(beside, at(16.0 - 0.1, -8.0), RADIUS));
        // at an L's inner corner, a centre that starts inside a wall's end may not cross out through it: from
        // (16, -16.125), both ends on the L of (0,0), (1,0), (1,1), a straight way to (8, -15) passes through (0,1)
        let ell = PlayerBounds::new(vec![IVec2::ZERO, IVec2::X, IVec2::ONE]);
        assert!(!ell.holds_sweep(at(16.0, -16.125), at(8.0, -15.0), RADIUS));
    }

    #[test]
    fn parcels_walled_apart_are_not_connected() {
        let apart = PlayerBounds::new(vec![IVec2::ZERO, IVec2::new(2, 0)]);
        assert!(!apart.connected(IVec2::ZERO, IVec2::new(2, 0)));
        assert!(apart.connected(IVec2::ZERO, IVec2::ZERO));
        // a parcel off the set is connected to nothing
        assert!(!apart.connected(IVec2::X, IVec2::ZERO));
        // an L joins edge to edge; a corner touch does not
        let ell = PlayerBounds::new(vec![IVec2::ZERO, IVec2::X, IVec2::ONE]);
        assert!(ell.connected(IVec2::ZERO, IVec2::ONE));
        let corners = PlayerBounds::new(vec![IVec2::ZERO, IVec2::ONE]);
        assert!(!corners.connected(IVec2::ZERO, IVec2::ONE));
    }

    #[test]
    fn a_move_across_an_estates_inner_corner_is_refused_both_ways() {
        // an L of (0,0), (1,0), (1,1) round the corner at x 16, z -16, with (0,1) left out
        let ell = PlayerBounds::new(vec![IVec2::ZERO, IVec2::X, IVec2::ONE]);
        // from (0,0)'s middle to just past (1,1)'s: the line crosses (0,1) for a moment, between
        // any two points 0.1 m apart
        assert!(!ell.holds_path(at(8.0, -8.0), at(24.0, -24.02), RADIUS));
        // to just short of it the middle stays on the L, but the body grazes the end of a wall
        assert!(!ell.holds_path(at(8.0, -8.0), at(24.0, -23.9), RADIUS));
        // and back
        assert!(!ell.holds_path(at(24.0, -23.9), at(8.0, -8.0), RADIUS));
        // the other diagonal: an L of (1,0), (0,0), (0,1), with (1,1) left out
        let mirrored = PlayerBounds::new(vec![IVec2::X, IVec2::ZERO, IVec2::Y]);
        assert!(!mirrored.holds_path(at(24.0, -8.0), at(8.0, -24.0), RADIUS));
        assert!(!mirrored.holds_path(at(8.0, -24.0), at(24.0, -8.0), RADIUS));
        // round the corner, leg by leg, over the edges the parcels share, which have no wall
        assert!(ell.holds_path(at(8.0, -8.0), at(24.0, -8.0), RADIUS));
        assert!(ell.holds_path(at(24.0, -8.0), at(24.0, -24.0), RADIUS));
        assert!(mirrored.holds_path(at(24.0, -8.0), at(8.0, -8.0), RADIUS));
        assert!(mirrored.holds_path(at(8.0, -8.0), at(8.0, -24.0), RADIUS));
    }

    #[test]
    fn a_move_is_judged_the_same_far_from_the_origin() {
        // the L again, and the same L at parcel 30000,30000, where a world position rounds to 1/32 m
        for offset in [IVec2::ZERO, IVec2::splat(30_000)] {
            let ell = PlayerBounds::new(
                [IVec2::ZERO, IVec2::X, IVec2::ONE]
                    .into_iter()
                    .map(|parcel| parcel + offset)
                    .collect(),
            );
            let shift = at(offset.x as f32 * 16.0, -(offset.y as f32) * 16.0);
            // 0.299 m from the end of a wall, a millimetre short of the body's 0.3 m
            assert!(
                !ell.holds_path(at(6.0, -8.0) + shift, at(24.0, -21.28125) + shift, RADIUS),
                "{offset}"
            );
            assert!(
                ell.holds_path(at(8.0, -8.0) + shift, at(24.0, -8.0) + shift, RADIUS),
                "{offset}"
            );
        }
    }

    #[test]
    fn a_move_keeps_the_body_clear_of_every_wall_on_the_way() {
        let one = PlayerBounds::new(vec![IVec2::ZERO]);
        // along the south wall, close enough for the body to touch it, though both ends are clear
        assert!(one.holds_path(at(4.0, -8.0), at(12.0, -8.0), RADIUS));
        assert!(!one.holds_path(at(4.0, -0.5), at(12.0, -0.5), RADIUS));
        assert!(one.holds_path(at(4.0, -0.7), at(12.0, -0.7), RADIUS));
        // out through a wall and back onto the set
        let apart = PlayerBounds::new(vec![IVec2::ZERO, IVec2::new(2, 0)]);
        assert!(!apart.holds_path(at(8.0, -8.0), at(40.0, -8.0), RADIUS));
        // standing still: whether the body fits there
        assert!(one.holds_path(at(8.0, -8.0), at(8.0, -8.0), RADIUS));
        assert!(!one.holds_path(at(0.4, -8.0), at(0.4, -8.0), RADIUS));
        // off the set at either end
        assert!(!one.holds_path(at(8.0, -8.0), at(24.0, -8.0), RADIUS));
        assert!(!one.holds_path(at(24.0, -8.0), at(8.0, -8.0), RADIUS));
        // a position that is not a number is never clear
        assert!(!one.holds_path(at(8.0, -8.0), at(f32::NAN, -8.0), RADIUS));
        assert!(!one.holds_path(at(f32::NAN, -8.0), at(f32::NAN, -8.0), RADIUS));
    }

    #[test]
    fn the_outermost_parcels_get_their_walls() {
        // the furthest coordinate `--bounds` takes (system_api_types' BOUNDS_MAX_COORD)
        let max = i16::MAX as i32 - 1;
        let corner = PlayerBounds::new(vec![IVec2::new(max, -max)])
            .walls()
            .to_vec();
        assert_eq!(corner.len(), 4);
        let east = (max + 1) as f32 * PARCEL_SIZE;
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
