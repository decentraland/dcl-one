use super::*;

#[test]
fn despawning_an_entity_keeps_the_collider_another_entity_has_taken_over() {
    let mut world = World::new();
    world.add_observer(on_collider_removed::<CtCollider>);
    let root = world.spawn(SceneColliderData::default()).id();
    let container = ContainerEntity {
        container: root,
        root,
        container_id: SceneEntityId::ROOT,
    };
    // a model's replacement registers its colliders under the same ids while the old one is
    // still shown
    let id = ColliderId::new(SceneEntityId::ROOT, Some("mesh".to_owned()), 0);
    let has_collider = || HasCollider::<CtCollider>(id.clone(), Default::default());
    let old = world.spawn((container, has_collider())).id();
    let new = world.spawn((container, has_collider())).id();
    let mut colliders = world.get_mut::<SceneColliderData>(root).unwrap();
    colliders.set_collider(&id, ColliderBuilder::ball(0.5).build(), Some(old));
    colliders.set_collider(&id, ColliderBuilder::ball(0.5).build(), Some(new));

    world.entity_mut(old).despawn();

    let colliders = world.get::<SceneColliderData>(root).unwrap();
    assert_eq!(colliders.get_collider_entity(&id), Some(new));
}

#[test]
fn a_collider_whose_index_changes_leaves_nothing_under_its_old_one() {
    use std::sync::Arc;

    use bevy::{
        asset::io::memory::{Dir, MemoryAssetReader},
        gltf::{Gltf, GltfMesh, GltfNode},
    };
    use ipfs::{IpfsIo, IpfsResource};

    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<Mesh>()
        .init_asset::<Gltf>()
        .init_asset::<GltfMesh>()
        .init_asset::<GltfNode>()
        .insert_resource(IpfsResource {
            inner: Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                Default::default(),
                1,
                tokio::sync::mpsc::unbounded_channel().0,
            )),
        })
        .add_systems(Update, update_colliders::<CtCollider>);
    let root = app.world_mut().spawn(SceneColliderData::default()).id();
    // a glTF node's collider: its index counts the colliders of the nodes before it
    let collider = |index| MeshCollider::<CtCollider> {
        shape: MeshColliderShape::Sphere,
        mesh_name: Some("hull_collider".to_owned()),
        index,
        ..Default::default()
    };
    let container = ContainerEntity {
        container: root,
        root,
        container_id: SceneEntityId::ROOT,
    };
    let node = app
        .world_mut()
        .spawn((container, GlobalTransform::default(), collider(1)))
        .id();
    app.update();
    let id = |index| ColliderId::new(SceneEntityId::ROOT, Some("hull_collider".to_owned()), index);
    let holder = |app: &App, index| {
        let colliders = app.world().get::<SceneColliderData>(root).unwrap();
        colliders.get_collider_entity(&id(index))
    };
    assert_eq!(holder(&app, 1), Some(node));

    // a node before it gets a collider: this one counts one further
    app.world_mut().entity_mut(node).insert(collider(2));
    app.update();

    assert_eq!(holder(&app, 1), None);
    assert_eq!(holder(&app, 2), Some(node));
}
