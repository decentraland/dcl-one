//! A run held to its parcels (`--bounds` / `?bounds=`, a LAND or an estate the web Shop shows in
//! its scene view): the walls around the parcels, the curtain that shows them, and the per-frame
//! backstop that puts back a player something took off them.
//!
//! One wall per parcel edge that no other parcel of the set shares, standing the avatar's radius out
//! of it (PlayerBounds::walls), so an estate of any shape is closed along its outline and open
//! inside, and a body whose centre is on the set never touches a wall. A curtain rises from the
//! ground along the walls' inner faces (PlayerBounds::outline), tinted at the foot and clear at the
//! top, so the player sees where the parcels end before walking into a wall.

use bevy::{
    asset::RenderAssetUsages,
    pbr::{NotShadowCaster, NotShadowReceiver},
    prelude::*,
    render::mesh::{Indices, PrimitiveTopology},
};
use common::{
    sets::PostUpdateSets,
    structs::{AvatarDynamicState, PlayerBounds, PlayerTeleported, PrimaryUser},
};
use dcl_component::SceneEntityId;
use scene_runner::{
    update_world::mesh_collider::{ColliderId, SceneColliderData},
    OutOfWorld,
};

pub(crate) struct BoundsPlugin;

impl Plugin for BoundsPlugin {
    fn build(&self, app: &mut App) {
        app.add_event::<PlayerTeleported>()
            .add_systems(Startup, spawn_walls.run_if(resource_exists::<PlayerBounds>))
            .add_systems(
                Startup,
                spawn_curtain.run_if(
                    resource_exists::<PlayerBounds>
                        .and(resource_exists::<Assets<Mesh>>)
                        .and(resource_exists::<Assets<StandardMaterial>>),
                ),
            )
            .add_systems(
                PostUpdate,
                hold_on_set
                    .run_if(resource_exists::<PlayerBounds>)
                    .in_set(PostUpdateSets::PlayerHold),
            );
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

#[derive(Component)]
struct BoundCurtain;

/// How high the curtain rises from the ground, fading from its foot to clear at this height.
const CURTAIN_HEIGHT: f32 = 2.5;
/// The curtain's colour at its foot.
const CURTAIN_COLOR: Color = Color::srgba(0.16, 0.83, 1.0, 0.45);

fn spawn_curtain(
    mut commands: Commands,
    bounds: Res<PlayerBounds>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<StandardMaterial>>,
) {
    let material = StandardMaterial {
        base_color: CURTAIN_COLOR,
        unlit: true,
        alpha_mode: AlphaMode::Blend,
        double_sided: true,
        cull_mode: None,
        ..default()
    };
    commands.spawn((
        Name::new("Bound curtain"),
        BoundCurtain,
        Mesh3d(meshes.add(curtain_mesh(&bounds.outline()))),
        MeshMaterial3d(materials.add(material)),
        Transform::default(),
        NotShadowCaster,
        NotShadowReceiver,
    ));
}

/// One upright quad per outline run, from the ground to [`CURTAIN_HEIGHT`], opaque at its foot and
/// clear at its top (the vertex colours scale the material's).
fn curtain_mesh(outline: &[(Vec3, Vec3)]) -> Mesh {
    let mut positions = Vec::with_capacity(outline.len() * 4);
    let mut normals = Vec::with_capacity(outline.len() * 4);
    let mut colors = Vec::with_capacity(outline.len() * 4);
    let mut uvs = Vec::with_capacity(outline.len() * 4);
    let mut indices = Vec::with_capacity(outline.len() * 6);
    for &(centre, half) in outline {
        // the run's two ends on the ground: along x, or along z
        let along = if half.x > 0.0 {
            Vec3::new(half.x, 0.0, 0.0)
        } else {
            Vec3::new(0.0, 0.0, half.z)
        };
        let (start, end) = (centre - along, centre + along);
        let up = Vec3::Y * CURTAIN_HEIGHT;
        let normal = along.normalize_or_zero().cross(Vec3::Y);
        let first = positions.len() as u32;
        for (corner, foot) in [
            (start, true),
            (end, true),
            (end + up, false),
            (start + up, false),
        ] {
            positions.push(corner.to_array());
            normals.push(normal.to_array());
            colors.push([1.0, 1.0, 1.0, if foot { 1.0 } else { 0.0 }]);
            uvs.push([0.0, if foot { 1.0 } else { 0.0 }]);
        }
        indices.extend([first, first + 1, first + 2, first, first + 2, first + 3]);
    }
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    )
    .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, positions)
    .with_inserted_attribute(Mesh::ATTRIBUTE_NORMAL, normals)
    .with_inserted_attribute(Mesh::ATTRIBUTE_COLOR, colors)
    .with_inserted_attribute(Mesh::ATTRIBUTE_UV_0, uvs)
    .with_inserted_indices(Indices::U32(indices))
}

/// How far the player's centre may stand off the set before [`hold_on_set`] moves it back: the
/// avatar's radius. Against a wall the centre is on the set's edge, a few centimetres past it at
/// most, at a corner.
const OFF_SET_TOLERANCE: f32 = PlayerBounds::WALL_OFFSET;

/// The last position on the set of a run held to its parcels (`--bounds`) where [`hold_on_set`]
/// saw the player: where it puts back a player that leaves the set. Kept on the player, from its
/// first frame on the set.
#[derive(Component, Debug, Clone, Copy, PartialEq)]
pub(crate) struct LastHeldPosition(pub(crate) Vec3);

/// Belt and braces for a run held to its parcels (`--bounds`): whatever moved the player (a scene's
/// push, a platform, a path no check knows of), a centre more than [`OFF_SET_TOLERANCE`] off the set
/// goes back to its [`LastHeldPosition`], at rest, announced as a teleport so peers see a jump, not
/// a slide. With none yet, the landing runs again, which puts the player on the set. A landing under
/// way is left to place the player.
fn hold_on_set(
    mut commands: Commands,
    bounds: Res<PlayerBounds>,
    mut teleported: EventWriter<PlayerTeleported>,
    mut player: Query<
        (
            Entity,
            &mut Transform,
            &mut AvatarDynamicState,
            Option<&mut LastHeldPosition>,
            Has<OutOfWorld>,
        ),
        With<PrimaryUser>,
    >,
) {
    let Ok((entity, mut transform, mut dynamics, last_held, landing)) = player.single_mut() else {
        return;
    };
    if landing {
        return;
    }
    let at = transform.translation;
    if bounds.holds_point(at) {
        match last_held {
            Some(mut held) => {
                held.set_if_neq(LastHeldPosition(at));
            }
            None => {
                commands.entity(entity).try_insert(LastHeldPosition(at));
            }
        }
        return;
    }
    if near_set(&bounds, at) {
        return;
    }
    match last_held {
        Some(held) => {
            transform.translation = held.0;
            dynamics.velocity = Vec3::ZERO;
            teleported.write(PlayerTeleported { position: held.0 });
        }
        None => {
            commands.entity(entity).try_insert(OutOfWorld::default());
        }
    }
}

/// Whether `at` is within [`OFF_SET_TOLERANCE`] of a parcel of the set on each axis: a parcel is
/// far wider than the tolerance, so then one of the nine points around `at` lies on it.
fn near_set(bounds: &PlayerBounds, at: Vec3) -> bool {
    let reach = [-OFF_SET_TOLERANCE, 0.0, OFF_SET_TOLERANCE];
    reach.iter().any(|&dx| {
        reach
            .iter()
            .any(|&dz| bounds.holds_point(at + Vec3::new(dx, 0.0, dz)))
    })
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
    fn the_plugin_raises_one_wall_per_outline_edge_of_the_held_parcels() {
        // two parcels side by side: two walls on each long side, one at each end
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
        let walls: Vec<usize> = query
            .iter(app.world())
            .map(|colliders| colliders.iter().count())
            .collect();
        assert_eq!(walls, [6]);
        // without bounds, none
        let mut none = App::new();
        none.add_plugins(BoundsPlugin);
        none.update();
        let mut query = none
            .world_mut()
            .query_filtered::<&SceneColliderData, With<BoundWalls>>();
        assert_eq!(query.iter(none.world()).count(), 0);
    }

    /// The shapes the curtain tests close: one parcel, two side by side, an L (an inner corner) and
    /// a ring of eight around a hole (inner corners facing in).
    fn shapes() -> Vec<Vec<IVec2>> {
        let ring = (-1..=1)
            .flat_map(|x| (-1..=1).map(move |y| IVec2::new(x, y)))
            .filter(|p| *p != IVec2::ZERO)
            .collect();
        vec![
            vec![IVec2::new(2, 3)],
            vec![IVec2::new(-37, -108), IVec2::new(-36, -108)],
            vec![IVec2::new(0, 0), IVec2::new(1, 0), IVec2::new(0, 1)],
            ring,
        ]
    }

    #[test]
    fn the_curtain_runs_along_the_walls_inner_faces_and_closes_at_every_corner() {
        for set in shapes() {
            let bounds = PlayerBounds::new(set.clone());
            let outline = bounds.outline();
            assert_eq!(outline.len(), bounds.walls().len(), "{set:?}");
            let mut ends: Vec<Vec2> = Vec::new();
            for &(centre, half) in &outline {
                // flat on the ground, with no thickness: along x or along z
                assert_eq!((centre.y, half.y), (0.0, 0.0), "{set:?}");
                assert!((half.x == 0.0) != (half.z == 0.0), "{set:?} {half}");
                let along = Vec2::new(half.x, half.z);
                for at in [centre.xz() - along, centre.xz(), centre.xz() + along] {
                    // on a wall's inner face: touching it, the avatar's radius off the set
                    let touching = bounds
                        .walls()
                        .iter()
                        .map(|wall| to_wall(at.x, at.y, *wall))
                        .fold(f32::MAX, f32::min);
                    assert!(touching < 1e-4, "{set:?} {at} is {touching} off the walls");
                    assert!(
                        !bounds.holds_point(Vec3::new(at.x, 0.0, at.y)),
                        "{set:?} {at}"
                    );
                }
                ends.extend([centre.xz() - along, centre.xz() + along]);
            }
            // closed: each end meets exactly one other run's end
            for end in &ends {
                let meeting = ends.iter().filter(|e| e.distance(*end) < 1e-4).count();
                assert_eq!(meeting, 2, "{set:?}: {end} meets {meeting} ends");
            }
        }
    }

    #[test]
    fn the_curtain_is_one_upright_quad_per_run_tinted_at_its_foot_and_clear_at_its_top() {
        let outline = PlayerBounds::new(vec![IVec2::new(2, 3)]).outline();
        let mesh = curtain_mesh(&outline);
        assert_eq!(mesh.count_vertices(), 4 * outline.len());
        assert_eq!(mesh.indices().map(Indices::len), Some(6 * outline.len()));
        let Some(bevy::render::mesh::VertexAttributeValues::Float32x3(positions)) =
            mesh.attribute(Mesh::ATTRIBUTE_POSITION)
        else {
            panic!("no positions")
        };
        let Some(bevy::render::mesh::VertexAttributeValues::Float32x4(colors)) =
            mesh.attribute(Mesh::ATTRIBUTE_COLOR)
        else {
            panic!("no colours")
        };
        for (position, color) in positions.iter().zip(colors) {
            match position[1] {
                0.0 => assert_eq!(color[3], 1.0),
                CURTAIN_HEIGHT => assert_eq!(color[3], 0.0),
                y => panic!("a vertex at {y}"),
            }
        }
        // each quad's foot is its run, end to end, whichever way the run goes
        for (i, &(centre, half)) in outline.iter().enumerate() {
            let (start, end) = (
                Vec3::from(positions[4 * i]),
                Vec3::from(positions[4 * i + 1]),
            );
            assert!(((start + end) / 2.0).distance(centre) < 1e-4, "run {i}");
            let length = 2.0 * half.x.max(half.z);
            assert!((start.distance(end) - length).abs() < 1e-4, "run {i}");
        }
    }

    #[test]
    fn the_plugin_hangs_one_curtain_where_meshes_are_drawn() {
        let parcels = vec![IVec2::new(-37, -108), IVec2::new(-36, -108)];
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Mesh>()
            .init_asset::<StandardMaterial>()
            .insert_resource(PlayerBounds::new(parcels.clone()))
            .add_plugins(BoundsPlugin);
        app.update();
        let mut query = app
            .world_mut()
            .query_filtered::<&Mesh3d, With<BoundCurtain>>();
        let curtains: Vec<Handle<Mesh>> = query.iter(app.world()).map(|m| m.0.clone()).collect();
        assert_eq!(curtains.len(), 1);
        let meshes = app.world().resource::<Assets<Mesh>>();
        assert_eq!(meshes.get(&curtains[0]).unwrap().count_vertices(), 4 * 6);
        // an app that draws no meshes (a server, these tests' others) raises the walls alone
        let mut bare = App::new();
        bare.insert_resource(PlayerBounds::new(parcels))
            .add_plugins(BoundsPlugin);
        bare.update();
        let mut query = bare.world_mut().query_filtered::<(), With<BoundCurtain>>();
        assert_eq!(query.iter(bare.world()).count(), 0);
        let mut query = bare.world_mut().query_filtered::<(), With<BoundWalls>>();
        assert_eq!(query.iter(bare.world()).count(), 1);
    }

    /// An app running only [`hold_on_set`], held to 0,0, with the player at `at`.
    fn holding(at: Vec3) -> (App, Entity) {
        let mut app = App::new();
        app.insert_resource(PlayerBounds::new(vec![IVec2::ZERO]))
            .add_event::<PlayerTeleported>()
            .add_systems(Update, hold_on_set);
        let player = app
            .world_mut()
            .spawn((
                PrimaryUser::default(),
                Transform::from_translation(at),
                AvatarDynamicState::default(),
            ))
            .id();
        app.update();
        (app, player)
    }

    /// The teleports announced in the last update.
    fn teleports(app: &App) -> Vec<Vec3> {
        app.world()
            .resource::<Events<PlayerTeleported>>()
            .iter_current_update_events()
            .map(|teleport| teleport.position)
            .collect()
    }

    fn place(app: &mut App, player: Entity, at: Vec3, velocity: Vec3) {
        app.world_mut()
            .get_mut::<Transform>(player)
            .unwrap()
            .translation = at;
        app.world_mut()
            .get_mut::<AvatarDynamicState>(player)
            .unwrap()
            .velocity = velocity;
        app.update();
    }

    #[test]
    fn a_bounded_player_pushed_off_the_set_goes_back_to_where_it_last_stood_on_it() {
        let held = Vec3::new(8.0, 0.0, -8.0);
        let (mut app, player) = holding(held);
        let at = |app: &App| app.world().get::<Transform>(player).unwrap().translation;
        // the place is kept on the player itself
        let kept = |app: &App| app.world().get::<LastHeldPosition>(player).copied();
        assert_eq!(kept(&app), Some(LastHeldPosition(held)));
        assert_eq!(teleports(&app), []);
        // over the wall tops and off the set, as a scene's push could take it: back, at rest
        place(
            &mut app,
            player,
            Vec3::new(-6.0, 12_000.0, -8.0),
            Vec3::Y * 1e6,
        );
        assert_eq!(at(&app), held);
        let rest = app.world().get::<AvatarDynamicState>(player).unwrap();
        assert_eq!(rest.velocity, Vec3::ZERO);
        // announced as a teleport, so peers see the jump
        assert_eq!(teleports(&app), [held]);
        // through a wall at its own height, as a platform could carry it
        place(&mut app, player, Vec3::new(17.2, 0.0, -8.0), Vec3::ZERO);
        assert_eq!(at(&app), held);
        // a position that is not a number goes back too
        place(&mut app, player, Vec3::NAN, Vec3::ZERO);
        assert_eq!(at(&app), held);
        // anywhere on the set, at any height, is where it last stood
        let high = Vec3::new(15.9, 9_000.0, -0.1);
        place(&mut app, player, high, Vec3::ZERO);
        assert_eq!(kept(&app), Some(LastHeldPosition(high)));
        assert_eq!(teleports(&app), []);
        place(&mut app, player, Vec3::new(30.0, 0.0, -8.0), Vec3::ZERO);
        assert_eq!(at(&app), high);
    }

    #[test]
    fn a_bounded_player_at_the_sets_edge_stays_where_it_is() {
        // a body against a wall has its centre on the edge, a few centimetres past it at a corner
        let (mut app, player) = holding(Vec3::new(8.0, 0.0, -8.0));
        let edge = Vec3::new(16.0 + OFF_SET_TOLERANCE * 0.9, 0.0, 0.05);
        place(&mut app, player, edge, Vec3::X);
        let world = app.world();
        assert_eq!(world.get::<Transform>(player).unwrap().translation, edge);
        assert_eq!(teleports(&app), []);
        assert_eq!(
            world.get::<AvatarDynamicState>(player).unwrap().velocity,
            Vec3::X
        );
    }

    #[test]
    fn a_bounded_player_off_the_set_with_no_place_held_lands_again() {
        let off = Vec3::new(40.0, 0.0, -8.0);
        let (app, player) = holding(off);
        assert!(app.world().get::<OutOfWorld>(player).is_some());
    }

    #[test]
    fn a_bounded_landing_under_way_places_the_player_itself() {
        let (mut app, player) = holding(Vec3::new(8.0, 0.0, -8.0));
        app.world_mut()
            .entity_mut(player)
            .insert(OutOfWorld::at_spawn_point(Some("door".to_owned())));
        let off = Vec3::new(40.0, 0.0, -8.0);
        place(&mut app, player, off, Vec3::ZERO);
        let world = app.world();
        assert_eq!(world.get::<Transform>(player).unwrap().translation, off);
        let landing = world.get::<OutOfWorld>(player).unwrap();
        assert_eq!(landing.spawn_point().map(String::as_str), Some("door"));
    }
}
