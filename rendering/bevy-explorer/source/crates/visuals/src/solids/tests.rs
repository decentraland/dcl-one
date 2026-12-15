use bevy::math::primitives::Cuboid;
use dcl_component::proto_components::sdk::components::ColliderLayer;
use scene_runner::update_world::mesh_collider::{ColliderLayers, GROUND_COLLISION_MASK};

use super::*;

/// The avatar's layers: physics and the ground.
const AVATAR: u32 = ColliderLayer::ClPhysics as u32 | GROUND_COLLISION_MASK;

static TRUNK: [Capsule; 1] = [Capsule {
    base: Vec3::new(0.0, -1.0, 0.0),
    top: Vec3::new(0.0, 1.0, 0.0),
    radius: 0.1,
}];

fn nearest(
    data: &SceneColliderData,
    layers: impl Into<ColliderLayers>,
) -> Option<(ColliderId, f32)> {
    data.cast_ray_nearest_in_scene_flushed(Vec3::ZERO, Vec3::NEG_Z, 20.0, layers, true, false, None)
        .map(|hit| (hit.id, hit.toi))
}

/// A tree's capsules stop the camera and the avatar; the hull of its leaves, at the tree's scale,
/// only the camera.
#[test]
fn a_trees_leaves_stop_only_the_camera() {
    let mut meshes = Assets::<Mesh>::default();
    // leaves filling a cube 2 m across, drawn at twice the size 5 m ahead
    let leaves = meshes.add(Mesh::from(Cuboid::from_size(Vec3::splat(2.0))));
    let entity = Entity::from_raw(7);
    let transform = Transform::from_xyz(0.0, 0.0, -5.0).with_scale(Vec3::splat(2.0));
    let solid = Solid::Tree {
        capsules: &TRUNK,
        leaves,
        reach: 2.0,
    };
    let mut data = SceneColliderData::default();
    let mut shapes = MeshShapes::default();

    assert!(build_colliders(
        &mut data,
        entity,
        &solid,
        &transform,
        &meshes,
        &mut shapes
    ));
    data.update_bvh();

    let (id, toi) = nearest(&data, ColliderLayers::CAMERA).expect("the camera meets the leaves");
    assert_eq!(id, collider_id(entity, LEAVES));
    assert!((toi - 3.0).abs() < 1e-3, "{toi}");
    let (id, toi) = nearest(&data, AVATAR).expect("the avatar meets the trunk");
    assert_eq!(id, collider_id(entity, 0));
    assert!((toi - 4.8).abs() < 1e-3, "{toi}");

    remove_colliders(&mut data, entity);
    data.update_bvh();
    assert_eq!(nearest(&data, ColliderLayers::CAMERA), None);
}

/// A model's shape is made once: at another scale it comes from that one, the mesh no longer
/// needed, and instances at one scale share it.
#[test]
fn a_models_shape_is_made_once_and_scaled() {
    for make in [mesh_to_convex_hull, mesh_to_parry_shape] {
        let mut meshes = Assets::<Mesh>::default();
        let mesh = meshes.add(Mesh::from(Cuboid::from_size(Vec3::splat(2.0))));
        let mut shapes = MeshShapes::default();
        let mut at = |meshes: &Assets<Mesh>, scale| {
            let transform = Transform::from_scale(Vec3::splat(scale));
            scaled_shape(&mesh, &transform, meshes, &mut shapes, make)
                .flatten()
                .expect("a shape")
        };
        at(&meshes, 1.0);
        meshes.remove(&mesh);

        let shape = at(&meshes, 1.5);
        let half = shape.compute_local_aabb().half_extents();
        for side in [half.x, half.y, half.z] {
            assert!((side - 1.5).abs() < 1e-6, "{half:?}");
        }
        assert!(std::sync::Arc::ptr_eq(&shape.0, &at(&meshes, 1.51).0));
    }
}

/// A tree whose leaves have not loaded has no colliders yet, so one that goes while it waits
/// leaves nothing behind.
#[test]
fn a_tree_waits_for_its_leaves_to_load() {
    let solid = Solid::Tree {
        capsules: &TRUNK,
        leaves: Handle::default(),
        reach: 1.0,
    };
    let mut data = SceneColliderData::default();
    assert!(!build_colliders(
        &mut data,
        Entity::from_raw(7),
        &solid,
        &Transform::from_xyz(0.0, 0.0, -5.0),
        &Assets::<Mesh>::default(),
        &mut MeshShapes::default(),
    ));
    data.update_bvh();

    assert_eq!(nearest(&data, AVATAR), None);
}

/// A tree beside the patch whose leaves reach over it has its colliders; one out of reach, and a
/// bush at the same place, do not.
#[test]
fn a_tree_whose_leaves_reach_the_patch_has_its_colliders() {
    let mut app = App::new();
    app.init_resource::<Assets<Mesh>>()
        .add_systems(Update, update_colliders);
    let leaves = app
        .world_mut()
        .resource_mut::<Assets<Mesh>>()
        .add(Mesh::from(Cuboid::from_size(Vec3::splat(2.0))));
    let ground = app
        .world_mut()
        .spawn((
            TerrainCollider::at(IVec2::ZERO),
            SceneColliderData::default(),
        ))
        .id();
    let (_, edge) = TerrainCollider::at(IVec2::ZERO).patch().unwrap();
    let mut spawn = |solid: Solid, beyond: f32| {
        app.world_mut()
            .spawn((
                solid,
                Transform::from_xyz(edge.x + beyond, 0.0, 0.0).with_scale(Vec3::splat(2.0)),
            ))
            .id()
    };
    let tree = Solid::Tree {
        capsules: &TRUNK,
        leaves,
        reach: 5.0,
    };
    let reaching = spawn(tree.clone(), 9.0);
    let beyond = spawn(tree, 11.0);
    let bush = spawn(Solid::Capsules(&TRUNK), 9.0);
    app.update();

    let data = app.world().get::<SceneColliderData>(ground).unwrap();
    let has = |entity, index| data.get_collider(&collider_id(entity, index)).is_some();
    assert!(has(reaching, 0) && has(reaching, LEAVES));
    assert!(!has(beyond, 0) && !has(beyond, LEAVES));
    assert!(!has(bush, 0));
}

#[test]
fn a_bush_stops_the_avatar_and_not_the_camera() {
    let mut data = SceneColliderData::default();
    assert!(build_colliders(
        &mut data,
        Entity::from_raw(7),
        &Solid::Capsules(&TRUNK),
        &Transform::from_xyz(0.0, 0.0, -5.0),
        &Assets::<Mesh>::default(),
        &mut MeshShapes::default(),
    ));
    data.update_bvh();

    assert_eq!(nearest(&data, ColliderLayers::CAMERA), None);
    assert!(nearest(&data, AVATAR).is_some());
}
