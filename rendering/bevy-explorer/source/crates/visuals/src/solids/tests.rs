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

#[test]
fn a_tree_waits_for_its_leaves_to_load() {
    let meshes = Assets::<Mesh>::default();
    let solid = Solid::Tree {
        capsules: &TRUNK,
        leaves: Handle::default(),
    };
    let mut data = SceneColliderData::default();
    assert!(!build_colliders(
        &mut data,
        Entity::from_raw(7),
        &solid,
        &Transform::default(),
        &meshes,
        &mut MeshShapes::default(),
    ));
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
