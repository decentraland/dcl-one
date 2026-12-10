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
    use bevy::math::DVec3;
    use common::partition::PARCEL_SIZE;
    use dcl_component::proto_components::sdk::components::ColliderLayer;

    use super::*;

    /// The avatar's radius, as the walls meet it.
    const RADIUS: f32 = common::dynamics::PLAYER_COLLIDER_RADIUS;
    const OUT: f32 = PlayerBounds::WALL_OFFSET + PlayerBounds::WALL_HALF_THICKNESS;

    fn colliders_of(bounds: &PlayerBounds) -> SceneColliderData {
        let mut colliders = SceneColliderData::default();
        for (index, (centre, half_extents)) in bounds.walls().iter().copied().enumerate() {
            let id = ColliderId::new(SceneEntityId::ROOT, None, index as u32);
            colliders.set_wall(&id, centre, half_extents, Quat::IDENTITY);
        }
        colliders
    }

    /// Where an avatar starting at `from` (x, z) and moving along `direction` stops against the walls.
    fn stop(colliders: &mut SceneColliderData, from: (f32, f32), direction: Vec3) -> Vec3 {
        let start = Vec3::new(from.0, 0.0, from.1);
        let direction = direction.normalize();
        let hit = colliders
            .cast_avatar_nearest_in_scene(
                start.as_dvec3(),
                direction.as_dvec3(),
                60.0,
                ColliderLayer::ClPhysics as u32,
                false,
                false,
                Default::default(),
                0.0,
            )
            .expect("a wall");
        start + direction * hit.toi
    }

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
    fn parcels_meeting_only_at_a_corner_keep_their_walls_off_each_other_and_close_both_gaps() {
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
            // a body pushing into either parcel left out, by the corner, gets a few centimetres past it at most
            let mut walls = colliders_of(&bounds);
            for p in &pair {
                let centre = Vec2::new(
                    p.x as f32 * PARCEL_SIZE + 8.0,
                    -(p.y as f32) * PARCEL_SIZE - 8.0,
                );
                let side = (centre - corner).signum();
                // along x and along z from inside the held parcel, 5 cm off the corner's lines
                for (from, dir) in [
                    (
                        corner + Vec2::new(side.x * 6.0, side.y * 0.05),
                        Vec3::new(-side.x, 0.0, 0.0),
                    ),
                    (
                        corner + Vec2::new(side.x * 0.05, side.y * 6.0),
                        Vec3::new(0.0, 0.0, -side.y),
                    ),
                ] {
                    let at = stop(&mut walls, (from.x, from.y), dir);
                    let past = if dir.x != 0.0 {
                        (at.x - corner.x) * dir.x
                    } else {
                        (at.z - corner.y) * dir.z
                    };
                    assert!(
                        past < 0.15,
                        "{pair:?}: from {from} along {dir} stopped at {at}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_straight_path_is_held_only_over_parcels_of_the_set() {
        let at = |x: f32, z: f32| Vec3::new(x, 0.0, z);
        // 0,0 and 2,0 apart: across 1,0 is not held, within either parcel it is
        let apart = PlayerBounds::new(vec![IVec2::ZERO, IVec2::new(2, 0)]);
        assert!(!apart.holds_line(at(8.0, -8.0), at(40.0, -8.0)));
        assert!(apart.holds_line(at(1.0, -1.0), at(15.0, -15.0)));
        assert!(apart.holds_line(at(8.0, -8.0), at(8.0, -8.0)));
        // the L of 0,0, 1,0 and 1,1, with 0,1 left out: round the corner leg by leg it is held; straight
        // across 0,1 it is not, and through the corner point both parcels beside it count
        let ell = PlayerBounds::new(vec![IVec2::ZERO, IVec2::X, IVec2::ONE]);
        assert!(ell.holds_line(at(8.0, -8.0), at(24.0, -8.0)));
        assert!(ell.holds_line(at(24.0, -8.0), at(24.0, -24.0)));
        assert!(!ell.holds_line(at(8.0, -12.0), at(20.0, -24.0)));
        assert!(!ell.holds_line(at(8.0, -8.0), at(24.0, -24.0)));
        // missing the corner by a hair, the path goes by 1,0 to reach 1,1
        assert!(ell.holds_line(at(8.0, -8.0), at(24.0, -23.9)));
        assert!(ell.holds_line(at(10.0, -2.0), at(30.0, -20.0)));
        // the same both ways, and far from the origin
        for offset in [IVec2::ZERO, IVec2::splat(-30_000)] {
            let set = PlayerBounds::new(vec![
                IVec2::ZERO + offset,
                IVec2::X + offset,
                IVec2::ONE + offset,
            ]);
            let shift = Vec3::new(
                offset.x as f32 * PARCEL_SIZE,
                0.0,
                -(offset.y as f32) * PARCEL_SIZE,
            );
            assert!(
                set.holds_line(at(10.0, -2.0) + shift, at(30.0, -20.0) + shift),
                "{offset}"
            );
            assert!(
                set.holds_line(at(30.0, -20.0) + shift, at(10.0, -2.0) + shift),
                "{offset}"
            );
            assert!(
                !set.holds_line(at(24.0, -24.0) + shift, at(8.0, -12.0) + shift),
                "{offset}"
            );
        }
        // a position that is not a number is never held
        assert!(!apart.holds_line(at(8.0, -8.0), at(f32::NAN, -8.0)));
    }

    /// The rectangle of parcels from (0, 0) to `to`, less `missing`.
    fn rect_less(to: IVec2, missing: &[IVec2]) -> PlayerBounds {
        let mut set = Vec::new();
        for y in 0..=to.y {
            for x in 0..=to.x {
                let p = IVec2::new(x, y);
                if !missing.contains(&p) {
                    set.push(p);
                }
            }
        }
        PlayerBounds::new(set)
    }

    #[test]
    fn a_path_grazing_a_parcel_off_the_set_is_refused_both_ways() {
        // (0,0) to (18,6) less (14,4): this move crosses x = 14 a hair before z = -80, so it passes
        // through (14,4); at 75% the interpolated avatar stands in it
        let bounds = rect_less(IVec2::new(18, 6), &[IVec2::new(14, 4)]);
        let (a, b) = (Vec3::new(8.0, 0.0, -8.0), Vec3::new(296.0, 0.0, -103.99999));
        assert!(!bounds.holds_point(a.lerp(b, 0.75)));
        assert!(!bounds.holds_line(a, b));
        assert!(!bounds.holds_line(b, a));
    }

    #[test]
    fn a_path_within_rounding_of_a_corner_beside_a_parcel_off_the_set_is_refused() {
        // (0,0), (0,1) and (1,1), (1,0) left out: from (0,0) to (1,1) a hair north of the corner, the
        // exact path crosses into (0,1) a few micrometres before x = 16, closer than the f32
        // interpolation can tell apart, so (1,0) beside the corner counts as crossed
        let bounds = PlayerBounds::new(vec![IVec2::ZERO, IVec2::Y, IVec2::ONE]);
        let (a, b) = (Vec3::new(8.0, 0.0, -8.0), Vec3::new(24.0, 0.0, -24.00001));
        assert!(!bounds.holds_line(a, b));
        assert!(!bounds.holds_line(b, a));
        // clear of the corner by far more than the rounding, the same leg by (0,1) is held
        let c = Vec3::new(20.0, 0.0, -28.0);
        assert!(bounds.holds_line(a, c));
    }

    #[test]
    fn a_shallow_path_along_a_row_crossing_a_parcel_off_the_set_is_refused_both_ways() {
        // (0,0)-(4,1) less (2,0): both ends in row 0, just under its north edge; the path stays in
        // row 0 and crosses (2,0)
        let bounds = rect_less(IVec2::new(4, 1), &[IVec2::new(2, 0)]);
        let (a, b) = (
            Vec3::new(8.0, 0.0, -15.99999),
            Vec3::new(72.0, 0.0, -15.999998),
        );
        assert!(!bounds.holds_point(a.lerp(b, 0.5)));
        assert!(!bounds.holds_line(a, b));
        assert!(!bounds.holds_line(b, a));
    }

    #[test]
    fn a_path_ending_on_a_corner_of_held_parcels_is_held_both_ways() {
        let square = rect_less(IVec2::ONE, &[]);
        let (a, b) = (Vec3::new(8.0, 0.0, -24.0), Vec3::new(16.0, 0.0, -16.0));
        assert!(square.holds_line(a, b));
        assert!(square.holds_line(b, a));
    }

    #[test]
    fn a_path_to_a_point_far_out_of_range_is_refused_without_overflow() {
        let square = rect_less(IVec2::ONE, &[]);
        let inside = Vec3::new(8.0, 0.0, -8.0);
        for far in [
            Vec3::new(3.0e10, 0.0, -8.0),
            Vec3::new(8.0, 0.0, 3.0e10),
            Vec3::new(-3.0e10, 0.0, 3.0e10),
        ] {
            assert!(!square.holds_line(inside, far));
            assert!(!square.holds_line(far, inside));
        }
    }

    #[test]
    fn a_held_path_keeps_every_interpolated_position_on_the_set() {
        // sets with holes, near the origin and far from it; endpoints on a lattice across each, every
        // pair the walk holds checked along the engine's own f32 interpolation
        for offset in [IVec2::ZERO, IVec2::splat(-20_000)] {
            for missing in [
                vec![IVec2::new(2, 2)],
                vec![IVec2::new(1, 3), IVec2::new(3, 1)],
                vec![IVec2::new(2, 1), IVec2::new(1, 2)],
            ] {
                let shifted: Vec<IVec2> = missing.iter().map(|p| *p + offset).collect();
                let mut set = Vec::new();
                for y in 0..5 {
                    for x in 0..5 {
                        let p = IVec2::new(x, y) + offset;
                        if !shifted.contains(&p) {
                            set.push(p);
                        }
                    }
                }
                let bounds = PlayerBounds::new(set);
                let base = Vec2::new(
                    offset.x as f32 * PARCEL_SIZE,
                    -(offset.y as f32) * PARCEL_SIZE,
                );
                let lattice: Vec<Vec3> = (0..9)
                    .flat_map(|i| (0..9).map(move |j| (i, j)))
                    .map(|(i, j)| {
                        Vec3::new(
                            base.x + 0.5 + i as f32 * 9.875,
                            0.0,
                            base.y - 0.5 - j as f32 * 9.875,
                        )
                    })
                    .collect();
                let mut held = 0;
                for &a in &lattice {
                    for &b in &lattice {
                        if !bounds.holds_line(a, b) {
                            continue;
                        }
                        held += 1;
                        // the engine's weighted lerp, and the bounded run's own step, at sampled
                        // fractions and at frame fractions
                        for t in (0..=256)
                            .map(|k| k as f32 / 256.0)
                            .chain((0..=60).map(|k| k as f32 / 60.0))
                        {
                            for at in [a.lerp(b, t), a + (b - a) * t] {
                                assert!(
                                    bounds.holds_point(at),
                                    "{offset} {missing:?}: {a} -> {b} at {t}: {at}"
                                );
                            }
                        }
                    }
                }
                assert!(held > 1000, "{offset} {missing:?}: only {held} paths held");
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
    fn the_walls_stop_the_avatar_with_its_centre_on_the_edge_and_close_every_corner() {
        let mut one = colliders_of(&PlayerBounds::new(vec![IVec2::ZERO]));
        // east and north from the middle: the centre stops on the edge
        let east = stop(&mut one, (8.0, -8.0), Vec3::X);
        assert!((east.x - 16.0).abs() < 1e-3, "{east}");
        let north = stop(&mut one, (8.0, -8.0), Vec3::NEG_Z);
        assert!((north.z + 16.0).abs() < 1e-3, "{north}");
        // into each outer corner: stopped on the parcel, the corner closed
        for direction in [
            Vec3::new(1.0, 0.0, 1.0),
            Vec3::new(-1.0, 0.0, 1.0),
            Vec3::new(1.0, 0.0, -1.0),
            Vec3::new(-1.0, 0.0, -1.0),
        ] {
            let at = stop(&mut one, (8.0, -8.0), direction);
            assert!(
                at.x > -1e-3 && at.x < 16.0 + 1e-3 && at.z < 1e-3 && at.z > -16.0 - 1e-3,
                "{direction}: {at}"
            );
        }
        // the L: towards the parcel left out at its inner corner, from either side of it
        let mut ell = colliders_of(&PlayerBounds::new(vec![IVec2::ZERO, IVec2::X, IVec2::ONE]));
        let up = stop(&mut ell, (8.0, -8.0), Vec3::NEG_Z);
        assert!((up.z + 16.0).abs() < 1e-3, "{up}");
        let left = stop(&mut ell, (24.0, -24.0), Vec3::NEG_X);
        assert!((left.x - 16.0).abs() < 1e-3, "{left}");
        // grazing the inner corner, a body gets a few centimetres past it (its walls stop short of the
        // set), never further
        let past_up = stop(&mut ell, (15.95, -8.0), Vec3::NEG_Z);
        assert!(past_up.z < -16.0 && past_up.z > -16.15, "{past_up}");
        let past_left = stop(&mut ell, (24.0, -16.05), Vec3::NEG_X);
        assert!(past_left.x < 16.0 && past_left.x > 15.85, "{past_left}");
    }

    #[test]
    fn a_body_resting_against_a_wall_can_be_carried_back_in_far_from_the_origin_and_at_an_inner_corner(
    ) {
        // LAND far from the origin, where the resting centre's f32 rounding lands on the edge itself
        for p in [
            IVec2::new(99, 5),
            IVec2::new(-151, 140),
            IVec2::new(2000, -3000),
        ] {
            let bounds = PlayerBounds::new(vec![p]);
            let mut walls = colliders_of(&bounds);
            let middle = Vec3::new(
                (p.x as f32 + 0.5) * PARCEL_SIZE,
                0.0,
                -(p.y as f32 + 0.5) * PARCEL_SIZE,
            );
            for direction in [Vec3::X, Vec3::NEG_Z, Vec3::NEG_X, Vec3::Z] {
                let rest = stop(&mut walls, (middle.x, middle.z), direction);
                // a timed move, or a platform, back to the middle from where the body rests
                assert!(bounds.holds_line(rest, middle), "{p} {direction}: {rest}");
                assert!(
                    bounds.holds_point(bounds.settle(rest)),
                    "{p} {direction}: {rest}"
                );
            }
            // a body further out than a wall lets it is no closer to the set than it was
            let out = middle + Vec3::X * (PARCEL_SIZE / 2.0 + RADIUS + 0.05);
            assert_eq!(bounds.settle(out), out);
            assert!(!bounds.holds_line(out, middle), "{p}: {out}");
        }
        // the L: a body that got a few centimetres past the inner corner, into the parcel left out
        let ell = PlayerBounds::new(vec![IVec2::ZERO, IVec2::X, IVec2::ONE]);
        let mut walls = colliders_of(&ell);
        let past_up = stop(&mut walls, (15.95, -8.0), Vec3::NEG_Z);
        let past_left = stop(&mut walls, (24.0, -16.05), Vec3::NEG_X);
        for rest in [past_up, past_left] {
            assert!(!ell.holds_point(rest), "{rest}");
            assert!(ell.holds_line(rest, Vec3::new(8.0, 0.0, -8.0)), "{rest}");
            assert!(ell.holds_line(rest, Vec3::new(24.0, 0.0, -24.0)), "{rest}");
        }
        // settling only moves the start: a path's far end off the set is still refused
        assert!(!ell.holds_line(Vec3::new(8.0, 0.0, -8.0), past_up));
    }

    #[test]
    fn the_walls_hold_the_avatar_at_any_height_a_scene_reaches() {
        let mut colliders = colliders_of(&PlayerBounds::new(vec![IVec2::ZERO]));
        // from the middle of parcel 0,0 walking east, on a platform at the edge of a 2048-parcel
        // scene (about 220 m) and far above it: the east wall stops the sweep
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
