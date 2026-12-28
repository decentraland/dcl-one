use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use bevy::{
    asset::{
        io::{
            memory::{Dir, MemoryAssetReader},
            AssetSource, AssetSourceId, Reader,
        },
        AssetLoader, LoadContext,
    },
    ecs::schedule::ExecutorKind,
    gltf::{Gltf, GltfLoaderSettings, GltfMesh, GltfNode, GltfPrimitive},
    log::{
        tracing::{subscriber::with_default, Event, Level, Subscriber},
        tracing_subscriber::{
            layer::{Context, SubscriberExt},
            registry, Layer,
        },
    },
    platform::time::Instant,
};
use common::sync::MutexExt;
use dcl_types::SceneId;
use ipfs::{
    ipfs_path::{IpfsPath, IpfsType},
    IpfsIo, IpfsResource,
};
use scene_material::SceneBounds;

use super::*;

const SCENE: &str = "hash";
pub(crate) const MODEL: &str = "model.glb";
const MESH: &str = "box";

/// Bounds a wait for a load against the in-memory reader, which settles within a few frames;
/// generous so a slow runner does not fail the test.
const LOAD_SETTLE_DEADLINE: Duration = Duration::from_secs(60);

/// Loads any `.glb` as a glTF with one mesh, a box named [`MESH`], and counts its loads.
#[derive(Clone, Default)]
pub(crate) struct BoxGltfLoader {
    loads: Arc<AtomicUsize>,
    /// Each glTF also depends on [`MISSING_DEPENDENCY`], which no scene holds.
    failing_dependency: bool,
    /// The dependencies' handles, kept so their loads are not dropped.
    dependencies: Arc<Mutex<Vec<Handle<Gltf>>>>,
    /// The box has one morph target, its image in main-world memory only as the scene loader
    /// loads it.
    pub(crate) morph_targets: bool,
}

const MISSING_DEPENDENCY: &str = "missing-dependency.glb";

impl AssetLoader for BoxGltfLoader {
    type Asset = Gltf;
    type Settings = GltfLoaderSettings;
    type Error = std::io::Error;

    async fn load(
        &self,
        _reader: &mut dyn Reader,
        _settings: &GltfLoaderSettings,
        context: &mut LoadContext<'_>,
    ) -> Result<Gltf, Self::Error> {
        self.loads.fetch_add(1, Ordering::Relaxed);
        if self.failing_dependency {
            self.dependencies
                .lock_ignore_poison()
                .push(context.load(MISSING_DEPENDENCY));
        }
        let mut mesh = Mesh::from(bevy::math::primitives::Cuboid::default());
        if self.morph_targets {
            use bevy::{
                asset::{RenderAssetTransferPriority, RenderAssetUsages},
                render::mesh::morph::{MorphAttributes, MorphTargetImage},
            };
            let vertices = mesh.count_vertices();
            let target = MorphTargetImage::new(
                [(0..vertices).map(|_| MorphAttributes::new(Vec3::Y, Vec3::ZERO, Vec3::ZERO))]
                    .into_iter(),
                vertices,
                RenderAssetUsages::MAIN_WORLD,
                RenderAssetTransferPriority::default(),
            )
            .map_err(std::io::Error::other)?;
            let target =
                context.add_labeled_asset("Mesh0/Primitive0/MorphTargets".to_owned(), target.0);
            mesh.set_morph_targets(target);
            mesh.asset_usage = RenderAssetUsages::MAIN_WORLD;
        }
        let mesh = context.add_labeled_asset("Mesh0/Primitive0".to_owned(), mesh);
        let gltf_mesh = context.add_labeled_asset(
            "Mesh0".to_owned(),
            GltfMesh {
                index: 0,
                name: MESH.to_owned(),
                primitives: vec![GltfPrimitive {
                    index: 0,
                    parent_mesh_index: 0,
                    name: MESH.to_owned(),
                    mesh,
                    material: None,
                    extras: None,
                    material_extras: None,
                }],
                extras: None,
            },
        );
        Ok(Gltf {
            scenes: Vec::new(),
            named_scenes: HashMap::default(),
            meshes: vec![gltf_mesh.clone()],
            named_meshes: HashMap::from_iter([(MESH.into(), gltf_mesh)]),
            materials: Vec::new(),
            named_materials: HashMap::default(),
            nodes: Vec::new(),
            named_nodes: HashMap::default(),
            skins: Vec::new(),
            named_skins: HashMap::default(),
            default_scene: None,
            animations: Vec::new(),
            named_animations: HashMap::default(),
            source: None,
        })
    }

    fn extensions(&self) -> &[&str] {
        &["glb"]
    }
}

pub(crate) fn model_path() -> PathBuf {
    PathBuf::from(&IpfsPath::new(IpfsType::new_content_file(
        SCENE.to_owned(),
        MODEL.to_owned(),
    )))
}

/// Reads `files` as the default asset source; call before `AssetPlugin` is added.
pub(crate) fn serve(app: &mut App, files: &Dir) {
    let served = files.clone();
    app.register_asset_source(
        AssetSourceId::Default,
        AssetSource::build().with_reader(move || {
            Box::new(MemoryAssetReader {
                root: served.clone(),
            })
        }),
    );
}

/// Counts the warnings logged on the thread it is the subscriber of.
#[derive(Clone, Default)]
struct Warnings(Arc<AtomicUsize>);

impl<S: Subscriber> Layer<S> for Warnings {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        if *event.metadata().level() == Level::WARN {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
    }
}

/// An app that registers colliders in `Update`, run in order on the calling thread as the
/// explorer runs it, with one scene.
struct Fixture {
    app: App,
    root: Entity,
    /// The scene's content; [`MODEL`] is read from it.
    files: Dir,
    /// How many times [`MODEL`] was loaded.
    loads: Arc<AtomicUsize>,
}

/// A scene whose content holds [`MODEL`], or lacks it.
fn scene(with_model: bool) -> Fixture {
    scene_loading_with(with_model, BoxGltfLoader::default())
}

fn scene_loading_with(with_model: bool, loader: BoxGltfLoader) -> Fixture {
    let files = Dir::default();
    if with_model {
        files.insert_asset(&model_path(), Vec::new());
    }
    let loads = loader.loads.clone();

    let mut app = App::new();
    serve(&mut app, &files);
    app.add_plugins((MinimalPlugins, AssetPlugin::default(), TransformPlugin))
        .init_asset::<Mesh>()
        .init_asset::<Gltf>()
        .init_asset::<GltfMesh>()
        .init_asset::<GltfNode>()
        .register_asset_loader(loader)
        .init_resource::<ColliderShapes>()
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
        .add_systems(Update, update_colliders::<CtCollider>)
        .edit_schedule(Update, |schedule| {
            schedule.set_executor_kind(ExecutorKind::SingleThreaded);
        });

    let root = app.world_mut().spawn_empty().id();
    app.world_mut().entity_mut(root).insert((
        SceneColliderData::default(),
        RendererSceneContext::new(
            SceneId(root),
            SCENE.to_owned(),
            String::new(),
            false,
            0,
            String::new(),
            IVec2::ZERO,
            HashSet::default(),
            Vec::new(),
            SceneBounds::default(),
            Vec::new(),
            root,
            0.0,
            false,
            "",
            false,
            false,
        ),
    ));
    Fixture {
        app,
        root,
        files,
        loads,
    }
}

impl Fixture {
    fn spawn_collider(&mut self, shape: MeshColliderShape) -> Entity {
        let entity = self.app.world_mut().spawn_empty().id();
        self.app.world_mut().entity_mut(entity).insert((
            ContainerEntity {
                container: entity,
                root: self.root,
                container_id: SceneEntityId {
                    id: 512,
                    generation: 0,
                },
            },
            Transform::default(),
            MeshCollider::<CtCollider> {
                shape,
                ..Default::default()
            },
        ));
        entity
    }

    fn built(&self, entity: Entity) -> bool {
        self.app
            .world()
            .get::<HasCollider<CtCollider>>(entity)
            .is_some()
    }

    fn failed(&self, entity: Entity) -> bool {
        self.app
            .world()
            .get::<ColliderBuildFailed<CtCollider>>(entity)
            .is_some()
    }

    /// Whether the entity's registered collider is a sphere.
    fn is_ball(&self, entity: Entity) -> bool {
        let world = self.app.world();
        let id = &world.get::<HasCollider<CtCollider>>(entity).unwrap().0;
        world
            .get::<SceneColliderData>(self.root)
            .unwrap()
            .get_collider(id)
            .is_some_and(|collider| collider.shape().as_ball().is_some())
    }

    fn loads(&self) -> usize {
        self.loads.load(Ordering::Relaxed)
    }

    /// Runs frames until `done`, giving a load the time to settle.
    fn update_until(&mut self, what: &str, done: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + LOAD_SETTLE_DEADLINE;
        loop {
            self.app.update();
            if done(self) {
                return;
            }
            assert!(Instant::now() < deadline, "{what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Runs `frames` frames, a load's time apart.
    fn update_for(&mut self, frames: usize) {
        for _ in 0..frames {
            self.app.update();
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

fn degenerate_cylinder() -> MeshColliderShape {
    MeshColliderShape::Cylinder {
        radius_top: 0.0,
        radius_bottom: 0.0,
    }
}

fn gltf_mesh(name: &str) -> MeshColliderShape {
    MeshColliderShape::GltfShape {
        gltf_src: MODEL.to_owned(),
        name: name.to_owned(),
    }
}

#[test]
fn a_degenerate_cylinder_is_tried_once_and_warns_once() {
    let mut scene = scene(false);
    let cylinder = scene.spawn_collider(degenerate_cylinder());
    let warnings = Warnings::default();

    with_default(registry().with(warnings.clone()), || {
        for _ in 0..5 {
            scene.app.update();
        }
    });

    assert_eq!(warnings.0.load(Ordering::Relaxed), 1);
    assert!(!scene.built(cylinder));
    assert!(scene.failed(cylinder));
}

#[test]
fn a_collider_that_failed_is_built_once_its_definition_changes() {
    let mut scene = scene(false);
    let cylinder = scene.spawn_collider(degenerate_cylinder());
    scene.update_for(2);
    assert!(!scene.built(cylinder));

    scene
        .app
        .world_mut()
        .get_mut::<MeshCollider<CtCollider>>(cylinder)
        .unwrap()
        .shape = MeshColliderShape::Cylinder {
        radius_top: 0.5,
        radius_bottom: 0.5,
    };
    scene.update_for(2);

    assert!(scene.built(cylinder));
    assert!(!scene.failed(cylinder));
}

#[test]
fn a_definition_that_changes_and_still_fails_warns_again() {
    let mut scene = scene(false);
    let cylinder = scene.spawn_collider(degenerate_cylinder());
    let warnings = Warnings::default();

    with_default(registry().with(warnings.clone()), || {
        scene.update_for(2);
        scene
            .app
            .world_mut()
            .get_mut::<MeshCollider<CtCollider>>(cylinder)
            .unwrap()
            .collision_mask = ColliderLayer::ClPhysics as u32;
        scene.update_for(3);
    });

    assert_eq!(warnings.0.load(Ordering::Relaxed), 2);
    assert!(scene.failed(cylinder));
}

#[test]
fn a_collider_waiting_on_a_gltf_is_built_once_the_gltf_loads() {
    let mut scene = scene(true);
    let collider = scene.spawn_collider(gltf_mesh(MESH));

    // a load's result is applied at the start of a later frame
    scene.app.update();
    assert!(!scene.built(collider));
    assert!(!scene.failed(collider));

    scene.update_until("the collider was never built", |scene| {
        scene.built(collider)
    });
    assert!(!scene.failed(collider));
    assert_eq!(scene.loads(), 1);
}

#[test]
fn a_missing_mesh_name_warns_once() {
    let mut scene = scene(true);
    let collider = scene.spawn_collider(gltf_mesh("missing"));
    let warnings = Warnings::default();

    with_default(registry().with(warnings.clone()), || {
        scene.update_until("the build never failed", |scene| scene.failed(collider));
        scene.update_for(10);
    });

    assert_eq!(warnings.0.load(Ordering::Relaxed), 1);
}

#[test]
fn a_gltf_that_fails_to_load_warns_once() {
    let mut scene = scene(false);
    let collider = scene.spawn_collider(gltf_mesh(MESH));
    let warnings = Warnings::default();

    with_default(registry().with(warnings.clone()), || {
        scene.update_until("the build never failed", |scene| scene.failed(collider));
        scene.update_for(10);
    });

    assert_eq!(warnings.0.load(Ordering::Relaxed), 1);
}

/// `/debug_colliders` on glTF meshes loaded for collision only: a mesh with morph targets, and one
/// with joints too.
#[test]
fn the_debug_view_draws_morph_and_skinned_meshes_as_static_copies() {
    let mut scene = scene_loading_with(
        true,
        BoxGltfLoader {
            morph_targets: true,
            ..Default::default()
        },
    );
    scene
        .app
        .init_asset::<Image>()
        .init_asset::<StandardMaterial>()
        .insert_resource(DebugColliders(u32::MAX))
        .add_systems(PostUpdate, render_debug_colliders::<CtCollider>);
    let named = scene.spawn_collider(gltf_mesh(MESH));
    scene.update_until("the collider was never shown", |scene| {
        scene.app.world().get::<Children>(named).is_some()
    });

    let world = scene.app.world_mut();
    let gltf_meshes = world.resource::<Assets<GltfMesh>>();
    let morphed = gltf_meshes.iter().next().unwrap().1.primitives[0]
        .mesh
        .clone();
    let mut meshes = world.resource_mut::<Assets<Mesh>>();
    let mut skinned = meshes.get(&morphed).unwrap().clone();
    assert!(skinned.has_morph_targets());
    let vertices = skinned.count_vertices();
    skinned.insert_attribute(
        Mesh::ATTRIBUTE_JOINT_INDEX,
        bevy::render::mesh::VertexAttributeValues::Uint16x4(vec![[0; 4]; vertices]),
    );
    skinned.insert_attribute(
        Mesh::ATTRIBUTE_JOINT_WEIGHT,
        vec![[1.0, 0.0, 0.0, 0.0]; vertices],
    );
    let skinned = meshes.add(skinned);
    let shape = |mesh| MeshColliderShape::Shape(MeshShape::Strong(SharedShape::ball(0.5)), mesh);
    let of_node = scene.spawn_collider(shape(morphed));
    let of_skinned_node = scene.spawn_collider(shape(skinned));
    scene.update_for(3);

    let world = scene.app.world();
    let shown = [named, of_node, of_skinned_node].map(|collider| {
        let view = world.get::<Children>(collider).expect("a debug view")[0];
        let handle = &world.get::<Mesh3d>(view).unwrap().0;
        let mesh = world.resource::<Assets<Mesh>>().get(handle).unwrap();
        assert!(!mesh.has_morph_targets());
        assert!(mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX).is_none());
        assert!(mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT).is_none());
        assert_eq!(mesh.count_vertices(), vertices);
        assert!(mesh.asset_usage.contains(RenderAssetUsages::RENDER_WORLD));
        handle.id()
    });
    assert_eq!(shown[0], shown[1], "colliders of one mesh share its copy");
}

#[test]
fn a_mesh_shape_that_cannot_be_rebuilt_is_tried_once_and_warns_once() {
    let mut scene = scene(false);
    // its shape is gone and the mesh keeps no main-world data to build it again from
    let mut mesh = Mesh::new(
        bevy::render::mesh::PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    );
    mesh.insert_attribute(
        Mesh::ATTRIBUTE_POSITION,
        vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
    );
    let mesh = scene
        .app
        .world_mut()
        .resource_mut::<Assets<Mesh>>()
        .add(mesh);
    let shape = SharedShape::ball(0.5);
    let gone = std::sync::Arc::downgrade(&shape.0);
    drop(shape);
    let collider = scene.spawn_collider(MeshColliderShape::Shape(MeshShape::Weak(gone), mesh));
    let warnings = Warnings::default();

    with_default(registry().with(warnings.clone()), || scene.update_for(5));

    assert!(scene.failed(collider));
    assert_eq!(warnings.0.load(Ordering::Relaxed), 1);
}

#[test]
fn a_failed_build_is_forgotten_once_its_definition_is_removed() {
    let mut scene = scene(false);
    let cylinder = scene.spawn_collider(degenerate_cylinder());
    scene.update_for(2);
    assert!(scene.failed(cylinder));

    scene
        .app
        .world_mut()
        .entity_mut(cylinder)
        .remove::<MeshCollider<CtCollider>>();
    scene.update_for(2);

    assert!(!scene.failed(cylinder));
}

#[test]
fn a_gltf_without_the_named_mesh_is_loaded_once() {
    let mut scene = scene(true);
    let collider = scene.spawn_collider(gltf_mesh("missing"));

    scene.update_until("the build never failed", |scene| scene.failed(collider));
    scene.update_for(20);
    assert_eq!(scene.loads(), 1);

    // the same definition put again builds again, from the glTF the failed build holds
    for _ in 0..5 {
        scene
            .app
            .world_mut()
            .get_mut::<MeshCollider<CtCollider>>(collider)
            .unwrap()
            .set_changed();
        scene.update_for(4);
    }
    assert_eq!(scene.loads(), 1);
    assert!(scene.failed(collider));
    assert!(!scene.built(collider));
}

#[test]
fn a_collider_whose_gltf_failed_is_built_once_the_gltf_loads() {
    let mut scene = scene(false);
    let collider = scene.spawn_collider(gltf_mesh(MESH));
    scene.update_until("the build never failed", |scene| scene.failed(collider));
    assert_eq!(scene.loads(), 0);

    // the file arrives and something else loads it
    scene.files.insert_asset(&model_path(), Vec::new());
    let _model: Handle<Gltf> = scene
        .app
        .world()
        .resource::<AssetServer>()
        .load(model_path());

    scene.update_until("the collider was never built", |scene| {
        scene.built(collider)
    });
    assert!(!scene.failed(collider));
    assert_eq!(scene.loads(), 1);
}

#[test]
fn a_collider_whose_gltf_failed_is_built_once_a_reload_loads_it_with_a_failing_dependency() {
    let mut scene = scene_loading_with(
        false,
        BoxGltfLoader {
            failing_dependency: true,
            ..Default::default()
        },
    );
    let collider = scene.spawn_collider(gltf_mesh(MESH));
    scene.update_until("the build never failed", |scene| scene.failed(collider));
    let model = scene
        .app
        .world()
        .get::<ColliderBuildFailed<CtCollider>>(collider)
        .unwrap()
        .gltf
        .as_ref()
        .unwrap()
        .handle
        .clone();

    // the file is repaired and reloaded
    scene.files.insert_asset(&model_path(), Vec::new());
    scene
        .app
        .world()
        .resource::<AssetServer>()
        .reload(model_path());

    scene.update_until("the collider was never built", |scene| {
        scene.built(collider)
    });
    assert!(!scene.failed(collider));
    // its dependencies never all loaded, so no `LoadedWithDependencies` was sent for it
    scene.update_until("the dependency never failed", |scene| {
        let server = scene.app.world().resource::<AssetServer>();
        matches!(
            server.recursive_dependency_load_state(&model),
            bevy::asset::RecursiveDependencyLoadState::Failed(_)
        )
    });
    assert!(scene
        .app
        .world()
        .resource::<AssetServer>()
        .is_loaded(&model));
    assert_eq!(scene.loads(), 1);
}

#[test]
fn a_registered_collider_takes_its_new_mesh_once_the_gltf_it_failed_on_changes() {
    let mut scene = scene(true);
    let model: Handle<Gltf> = scene
        .app
        .world()
        .resource::<AssetServer>()
        .load(model_path());
    let collider = scene.spawn_collider(MeshColliderShape::Sphere);
    scene.update_until("the model never loaded", |scene| {
        scene
            .app
            .world()
            .resource::<Assets<Gltf>>()
            .contains(&model)
    });
    assert!(scene.is_ball(collider));

    scene
        .app
        .world_mut()
        .get_mut::<MeshCollider<CtCollider>>(collider)
        .unwrap()
        .shape = gltf_mesh("renamed");
    scene.update_for(2);
    assert!(scene.failed(collider));
    // the collider it had stays registered
    assert!(scene.is_ball(collider));

    let mut gltfs = scene.app.world_mut().resource_mut::<Assets<Gltf>>();
    let gltf = gltfs.get_mut(&model).unwrap();
    let mesh = gltf.meshes[0].clone();
    gltf.named_meshes.insert("renamed".into(), mesh);
    scene.update_for(3);

    assert!(!scene.is_ball(collider));
    assert!(!scene.failed(collider));
    assert_eq!(scene.loads(), 1);
}
