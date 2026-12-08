//! Invisible walls around the parcels the player is kept on (`--bounds` / `?bounds=`, a LAND or an
//! estate the web Shop shows in its scene view). One wall per parcel edge that no other parcel of
//! the set shares, so an estate of any shape is closed along its outline and open inside.

use bevy::prelude::*;
use common::structs::PlayerBounds;
use dcl_component::SceneEntityId;
use scene_runner::update_world::mesh_collider::{ColliderId, SceneColliderData};

use common::partition::PARCEL_SIZE;

/// Tall enough that no jump clears it, and from under the ground so no slope runs beneath it.
const WALL_BOTTOM: f32 = -20.0;
const WALL_TOP: f32 = 200.0;
/// Thin, so the walls of an estate's inner corner don't stand out of its outline.
const WALL_HALF_THICKNESS: f32 = 0.25;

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
    for (index, (centre, half_extents)) in walls(&bounds.0).into_iter().enumerate() {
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

/// The centre and half extents (bevy: x east, y up, z south) of one wall per open parcel edge.
/// Parcel (x, y) spans x from 16x to 16(x + 1) and z from -16(y + 1) to -16y.
pub(crate) fn walls(parcels: &[IVec2]) -> Vec<(Vec3, Vec3)> {
    let has = |p: IVec2| parcels.contains(&p);
    let mid_y = (WALL_BOTTOM + WALL_TOP) / 2.0;
    let half_y = (WALL_TOP - WALL_BOTTOM) / 2.0;
    let half = PARCEL_SIZE / 2.0;
    let mut out = Vec::new();
    for &p in parcels {
        let (west, east) = (p.x as f32 * PARCEL_SIZE, (p.x + 1) as f32 * PARCEL_SIZE);
        let (north, south) = (-(p.y + 1) as f32 * PARCEL_SIZE, -p.y as f32 * PARCEL_SIZE);
        if !has(p + IVec2::Y) {
            out.push((
                Vec3::new(west + half, mid_y, north),
                Vec3::new(half, half_y, WALL_HALF_THICKNESS),
            ));
        }
        if !has(p - IVec2::Y) {
            out.push((
                Vec3::new(west + half, mid_y, south),
                Vec3::new(half, half_y, WALL_HALF_THICKNESS),
            ));
        }
        if !has(p - IVec2::X) {
            out.push((
                Vec3::new(west, mid_y, north + half),
                Vec3::new(WALL_HALF_THICKNESS, half_y, half),
            ));
        }
        if !has(p + IVec2::X) {
            out.push((
                Vec3::new(east, mid_y, north + half),
                Vec3::new(WALL_HALF_THICKNESS, half_y, half),
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_parcel_is_closed_by_four_walls_on_its_edges() {
        let walls = walls(&[IVec2::new(2, 3)]);
        assert_eq!(walls.len(), 4);
        // parcel (2, 3): x from 32 to 48, z from -64 to -48
        let centres: Vec<(f32, f32)> = walls.iter().map(|(c, _)| (c.x, c.z)).collect();
        assert!(centres.contains(&(40.0, -64.0)), "north {centres:?}");
        assert!(centres.contains(&(40.0, -48.0)), "south {centres:?}");
        assert!(centres.contains(&(32.0, -56.0)), "west {centres:?}");
        assert!(centres.contains(&(48.0, -56.0)), "east {centres:?}");
        for (centre, half) in &walls {
            assert_eq!(centre.y - half.y, WALL_BOTTOM);
            assert_eq!(centre.y + half.y, WALL_TOP);
            assert_eq!(half.x.max(half.z), PARCEL_SIZE / 2.0);
        }
    }

    #[test]
    fn an_estate_is_walled_along_its_outline_and_open_inside() {
        // an L of three parcels: a perimeter of eight parcel edges
        let ell = [IVec2::new(0, 0), IVec2::new(0, 1), IVec2::new(1, 0)];
        let walls = walls(&ell);
        assert_eq!(walls.len(), 8);
        // no wall between (0, 0) and its neighbours in the set
        assert!(!walls.iter().any(|(c, _)| (c.x, c.z) == (8.0, -16.0)));
        assert!(!walls.iter().any(|(c, _)| (c.x, c.z) == (16.0, -8.0)));
    }

    #[test]
    fn walls_rise_from_the_options_parcels() {
        let mut app = App::new();
        app.insert_resource(PlayerBounds(vec![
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
