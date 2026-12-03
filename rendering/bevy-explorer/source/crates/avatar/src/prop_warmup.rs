//! A scene's preloaded emote prop (`AssetLoad`) is drawn once, out of sight, as soon as its glb
//! has loaded, so its render pipelines are asked for then and not on the first play.
//!
//! The renderer asks for a mesh's pipelines only while some view draws it. A prop's material
//! variant can be one nothing else in the world uses (a skinned, double-sided glider), and on
//! web a pipeline nobody asked for before compiles asynchronously while the entity draws
//! nothing. The pipelines stay cached once asked for, so the out-of-sight copy only has to be
//! drawn until its meshes and textures have reached the GPU, once per glb.
//!
//! Only a glb with an avatar clip is drawn. The play path also plays a glb without one, by
//! taking its first clip as the avatar's, but that glb can as well be a scene model drawn by
//! `GltfContainer`, whose pipelines are its own: that prop's are asked for on its first play.
//!
//! The copy sits at the world origin, outside any scene, and draws in every view, so the scene
//! that ships the glb must not be able to make it visible. Its meshes are uploaded and it is
//! shown only once every vertex of its meshes, those of the parts the prop hides too, is known
//! to stay within `PROP_WARMUP_REACH` of the origin along each axis, checked on each copy: the
//! scene's `GltfContainer` of the same glb shares its meshes and can change them in place. A glb
//! whose copy would reach further, or whose vertices cannot be followed, is not drawn at all,
//! and its meshes reach the GPU only if its prop is played.

use bevy::{
    asset::RenderAssetUsages,
    gltf::Gltf,
    pbr::MAX_JOINTS,
    platform::collections::{HashMap, HashSet},
    prelude::*,
    render::{
        mesh::{
            skinning::{SkinnedMesh, SkinnedMeshInverseBindposes},
            PrimitiveTopology, VertexAttributeValues,
        },
        view::NoFrustumCulling,
    },
    scene::{InstanceId, SceneInstanceReady},
};
use collectibles::ext::AvatarEmotesExt;
use common::{structs::NoRenderApp, util::DespawnWith};
use scene_runner::asset_preload::plugin::PreloadedGltf;

use crate::{animate::hidden_prop_part, upload_cpu_mesh};

/// Frames the out-of-sight copy is drawn for. The GPU upload budget (`gpu_bytes_per_frame`) can
/// hold its meshes and textures back for a while when a scene loads beside it, and its
/// pipelines are asked for on the first frame they are all there. The count starts when the
/// glb has loaded on the CPU, not when it reaches the GPU: an upload held back longer than this
/// leaves the copy gone before it is drawn, and the prop's pipelines are asked for on its first
/// play.
const PROP_WARMUP_FRAMES: u32 = 120;

/// How far from the world origin, along each axis, the copy may draw a vertex, in metres: a
/// tenth of a millimetre, about a pixel even seen from the near plane. A prop a few metres
/// across, at the copy's scale, reaches under a hundredth of it.
const PROP_WARMUP_REACH: f32 = 1e-4;

pub struct PropWarmupPlugin;

impl Plugin for PropWarmupPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<PropVerdicts>().add_systems(
            Update,
            (spawn_prop_warmups, end_prop_warmups).run_if(not(resource_exists::<NoRenderApp>)),
        );
    }
}

/// What the warm-up has settled about each glb, so that a later preload of it, such as the one of
/// a replaced `AssetLoad`, does not draw it again for nothing. A glb found within reach is not
/// settled: a copy that goes early with its preload leaves it to the next preload, whose copy is
/// checked again, since the scene's `GltfContainer` of the glb may have changed its meshes since.
/// A glb loaded again is another asset.
#[derive(Resource, Default)]
struct PropVerdicts(HashMap<AssetId<Gltf>, PropVerdict>);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PropVerdict {
    /// Its copy would reach further, or its vertices cannot be followed: it is never drawn.
    OutOfReach,
    /// A copy has been drawn to the end of its warm-up: its pipelines are cached.
    Warmed,
}

/// On a preloaded glb whose prop has its own copy, or needs none.
#[derive(Component)]
struct PropWarmupSpawned;

/// On the root of a prop's out-of-sight copy: its glb, and the frames it is still drawn for,
/// counted from when its scene instance is set up.
#[derive(Component)]
struct PropWarmup {
    gltf: AssetId<Gltf>,
    instance: InstanceId,
    frames_left: Option<u32>,
}

/// Spawn the prop of each newly loaded emote glb (what `Emote::prop_scene` plays: the default
/// scene of a glb with meshes) at zero scale, at the world origin, hidden until it is set up. A
/// glb without an avatar clip is no emote: a scene model drawn by `GltfContainer` with its own
/// materials. A glb that several preloads hold is drawn once: a preload whose glb another
/// preload's copy is drawing waits, and gets its own copy if that one goes early with its
/// preload. A glb whose copy has been drawn to the end, or that is out of reach, is not drawn
/// again.
fn spawn_prop_warmups(
    mut commands: Commands,
    preloads: Query<(Entity, &PreloadedGltf), Without<PropWarmupSpawned>>,
    live_preloads: Query<(), With<PreloadedGltf>>,
    warmups: Query<(&PropWarmup, &DespawnWith)>,
    verdicts: Res<PropVerdicts>,
    asset_server: Res<AssetServer>,
    gltfs: Res<Assets<Gltf>>,
    mut scene_spawner: ResMut<SceneSpawner>,
) {
    // a copy whose preload has gone is going too, before the end of its warm-up: a preload still
    // waiting on its glb, such as the one of an `AssetLoad` replaced by one with the same glb,
    // gets its own copy
    let mut warming: HashSet<AssetId<Gltf>> = warmups
        .iter()
        .filter(|(_, with)| live_preloads.contains(with.0))
        .map(|(warmup, _)| warmup.gltf)
        .collect();
    for (preload, preloaded) in &preloads {
        if let Some(PropVerdict::OutOfReach | PropVerdict::Warmed) =
            verdicts.0.get(&preloaded.handle.id())
        {
            commands.entity(preload).try_insert(PropWarmupSpawned);
            continue;
        }
        // with its textures, which its materials wait for
        if !asset_server.is_loaded_with_dependencies(&preloaded.handle) {
            continue;
        }
        let Some(gltf) = gltfs.get(preloaded.handle.id()) else {
            continue;
        };
        let scene = gltf
            .default_scene
            .clone()
            .filter(|_| !gltf.meshes.is_empty() && gltf.named_animations.any_avatar_emote());
        let Some(scene) = scene else {
            // the preload can go in the same command flush: a scene unloading, an `AssetLoad`
            // replaced
            commands.entity(preload).try_insert(PropWarmupSpawned);
            continue;
        };
        if !warming.insert(preloaded.handle.id()) {
            continue;
        }
        commands.entity(preload).try_insert(PropWarmupSpawned);
        // the derived global transform turns a zero scale into f32::EPSILON: every triangle
        // falls between pixel centres wherever it is
        let root = commands
            .spawn((
                Transform::from_scale(Vec3::ZERO),
                Visibility::Hidden,
                DespawnWith(preload),
            ))
            .id();
        let instance = scene_spawner.spawn_as_child(scene, root);
        commands
            .entity(root)
            .insert(PropWarmup {
                gltf: preloaded.handle.id(),
                instance,
                frames_left: None,
            })
            .observe(set_up_prop_warmup);
    }
}

/// Check that every mesh of the copy stays within reach, and drop the copy otherwise, before any
/// of them is uploaded. The meshes under the parts the prop hides are checked too, though they
/// are not drawn: the scene's `GltfContainer` of the glb shares them, and where a node draws a
/// mesh unskinned it strips the mesh's joint attributes in place, for every node that draws it.
/// Then make the drawn meshes drawable the way the played prop's are: uploaded, and drawn by
/// every view (camera, prepass, shadow cascades) wherever they are. The parts the prop hides are
/// hidden. The glb's lights go: they would light the world around the origin while the copy is
/// drawn.
fn set_up_prop_warmup(
    trigger: Trigger<SceneInstanceReady>,
    mut commands: Commands,
    mut warmups: Query<&mut PropWarmup>,
    mut verdicts: ResMut<PropVerdicts>,
    scene_spawner: Res<SceneSpawner>,
    names: Query<&Name>,
    parents: Query<&ChildOf>,
    entity_meshes: Query<(&Mesh3d, Option<&SkinnedMesh>)>,
    lights: Query<(), Or<(With<DirectionalLight>, With<PointLight>, With<SpotLight>)>>,
    transforms: Query<&Transform>,
    children: Query<&Children>,
    mut meshes: ResMut<Assets<Mesh>>,
    inverse_bindposes: Res<Assets<SkinnedMeshInverseBindposes>>,
) {
    let root = trigger.target();
    let Ok(mut warmup) = warmups.get_mut(root) else {
        return;
    };
    // a glb names its nodes, and the meshes a node draws are its children, named after the mesh
    let under_hidden_part = |entity: Entity| {
        std::iter::successors(Some(entity), |entity| {
            parents.get(*entity).ok().map(ChildOf::parent)
        })
        .take_while(|entity| *entity != root)
        .any(|entity| names.get(entity).is_ok_and(hidden_prop_part))
    };
    let mut copy_meshes = Vec::new();
    for entity in scene_spawner.iter_instance_entities(warmup.instance) {
        if lights.contains(entity) {
            commands.entity(entity).try_despawn();
            continue;
        }
        if names.get(entity).is_ok_and(hidden_prop_part) {
            commands.entity(entity).try_insert(Visibility::Hidden);
        }
        if let Ok((mesh, skin)) = entity_meshes.get(entity) {
            copy_meshes.push((entity, mesh.id(), skin));
        }
    }
    let globals = global_transforms(root, &transforms, &children);
    let within_reach = copy_meshes.iter().all(|(entity, mesh, skin)| {
        meshes.get(*mesh).is_some_and(|mesh| {
            drawn_within_reach(
                mesh,
                globals.get(entity),
                *skin,
                &globals,
                &inverse_bindposes,
            )
        })
    });
    if !within_reach {
        verdicts.0.insert(warmup.gltf, PropVerdict::OutOfReach);
        commands.entity(root).try_despawn();
        return;
    }
    for (entity, mesh, _) in copy_meshes {
        if !under_hidden_part(entity) {
            upload_cpu_mesh(&mut meshes, mesh);
            commands.entity(entity).try_insert(NoFrustumCulling);
        }
    }
    commands.entity(root).try_insert(Visibility::Inherited);
    warmup.frames_left = Some(PROP_WARMUP_FRAMES);
}

/// The global transform of `root` and of each entity under it, derived as transform propagation
/// derives them, before it has run.
fn global_transforms(
    root: Entity,
    transforms: &Query<&Transform>,
    children: &Query<&Children>,
) -> HashMap<Entity, GlobalTransform> {
    let mut globals = HashMap::default();
    let Ok(transform) = transforms.get(root) else {
        return globals;
    };
    globals.insert(root, GlobalTransform::from(*transform));
    let mut parents = vec![root];
    while let Some(parent) = parents.pop() {
        let parent_global = globals[&parent];
        for child in children.get(parent).into_iter().flat_map(|c| c.iter()) {
            let Ok(transform) = transforms.get(child) else {
                continue;
            };
            if globals
                .insert(child, parent_global.mul_transform(*transform))
                .is_none()
            {
                parents.push(child);
            }
        }
    }
    globals
}

/// Whether every vertex of `mesh`, drawn by an entity with the global transform `global` (or
/// skinned by `skin`), stays within `PROP_WARMUP_REACH` of the origin along each axis.
///
/// Each vertex is bounded by its terms taken as absolute values: the absolute matrix (the joints'
/// absolute matrices times their absolute inverse bindposes, weighted by the absolute joint
/// weights) times the absolute position. That bounds the drawn position however the GPU orders
/// and rounds the sums, so large terms that cancel out on paper cannot reach past it. A mesh
/// whose vertices it cannot follow fails: morph targets, joint attributes without a skin or a
/// skin without them, a joint outside the copy, or a joint index past the skin's joints, their
/// inverse bindposes or the joints the renderer holds for a skin (`MAX_JOINTS`). The joint
/// weights are taken as the upload gives them to the GPU.
fn drawn_within_reach(
    mesh: &Mesh,
    global: Option<&GlobalTransform>,
    skin: Option<&SkinnedMesh>,
    globals: &HashMap<Entity, GlobalTransform>,
    inverse_bindposes: &Assets<SkinnedMeshInverseBindposes>,
) -> bool {
    let within = |matrix: Mat4, position: &[f32; 3]| {
        let reach = (matrix * Vec3::from(*position).abs().extend(1.0)).truncate();
        // false for a NaN
        reach.cmple(Vec3::splat(PROP_WARMUP_REACH)).all()
    };
    let Some(VertexAttributeValues::Float32x3(positions)) =
        mesh.attribute(Mesh::ATTRIBUTE_POSITION)
    else {
        return false;
    };
    if mesh.has_morph_targets() {
        return false;
    }
    match (
        skin,
        mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX),
        mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT),
    ) {
        (None, None, None) => {
            let Some(global) = global else {
                return false;
            };
            let matrix = global.compute_matrix().abs();
            positions.iter().all(|position| within(matrix, position))
        }
        (
            Some(skin),
            Some(VertexAttributeValues::Uint16x4(joint_indices)),
            Some(VertexAttributeValues::Float32x4(joint_weights)),
        ) => {
            let Some(skin_bindposes) = inverse_bindposes.get(&skin.inverse_bindposes) else {
                return false;
            };
            let joints: Option<Vec<Mat4>> = skin
                .joints
                .iter()
                .zip(skin_bindposes.iter())
                .take(MAX_JOINTS)
                .map(|(joint, bindpose)| {
                    Some(globals.get(joint)?.compute_matrix().abs() * bindpose.abs())
                })
                .collect();
            let Some(joints) = joints else {
                return false;
            };
            let joint_weights = uploaded_joint_weights(mesh, joint_weights);
            joint_indices.len() == positions.len()
                && joint_weights.len() == positions.len()
                && positions.iter().zip(joint_indices).zip(joint_weights).all(
                    |((position, indices), weights)| {
                        let mut matrix = Mat4::ZERO;
                        for (index, weight) in indices.iter().zip(weights) {
                            let Some(joint) = joints.get(usize::from(*index)) else {
                                return false;
                            };
                            matrix += *joint * weight.abs();
                        }
                        within(matrix, position)
                    },
                )
        }
        _ => false,
    }
}

/// The joint weights `upload_cpu_mesh` gives the GPU, without changing `mesh`: it normalises those
/// of a mesh that is not on the GPU yet.
fn uploaded_joint_weights(mesh: &Mesh, weights: &[[f32; 4]]) -> Vec<[f32; 4]> {
    if mesh.asset_usage != RenderAssetUsages::MAIN_WORLD {
        return weights.to_vec();
    }
    let mut uploaded = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::MAIN_WORLD,
    )
    .with_inserted_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT, weights.to_vec());
    uploaded.normalize_joint_weights();
    match uploaded.remove_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT) {
        Some(VertexAttributeValues::Float32x4(weights)) => weights,
        _ => unreachable!("inserted as Float32x4"),
    }
}

/// Despawning the root takes the instance with it. The preloads that waited on the glb are done
/// with it, and so is a later preload of it.
fn end_prop_warmups(
    mut commands: Commands,
    mut warmups: Query<(Entity, &mut PropWarmup)>,
    mut verdicts: ResMut<PropVerdicts>,
) {
    for (root, mut warmup) in &mut warmups {
        let Some(frames_left) = warmup.frames_left.as_mut() else {
            continue;
        };
        if *frames_left > 0 {
            *frames_left -= 1;
            continue;
        }
        // `DespawnWith` may have taken it in the same command flush
        commands.entity(root).try_despawn();
        verdicts.0.insert(warmup.gltf, PropVerdict::Warmed);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use bevy::{
        ecs::schedule::ExecutorKind,
        log::{
            tracing::{Event, Subscriber},
            tracing_subscriber::{layer::Context, Layer},
            Level, LogPlugin,
        },
        pbr::{CascadeShadowConfig, Cascades, CascadesVisibleEntities},
        render::{primitives::CascadesFrusta, view::VisibilityClass},
    };

    use common::util::UtilsPlugin;

    use super::*;
    use crate::tests::{avatar_scenes_app, gltf_with_scene};

    /// The prop of a test emote glb: a triangle under an armature, skinned to one bone with
    /// `joint_weights` when it has an inverse bindpose.
    struct TestProp {
        armature: Transform,
        triangle: [[f32; 3]; 3],
        inverse_bindpose: Option<Mat4>,
        joint_weights: [f32; 4],
        /// joint attributes on a mesh no skin binds
        joints_without_skin: bool,
        morph_targets: bool,
        /// the mesh of the base the prop hides
        base_triangle: [[f32; 3]; 3],
        /// the base draws the prop's mesh, unskinned, instead of its own
        base_draws_prop_mesh: bool,
    }

    impl Default for TestProp {
        fn default() -> Self {
            Self {
                armature: Transform::default(),
                triangle: [[0.0; 3]; 3],
                base_triangle: [[0.0; 3]; 3],
                inverse_bindpose: None,
                joint_weights: [1.0, 0.0, 0.0, 0.0],
                joints_without_skin: false,
                morph_targets: false,
                base_draws_prop_mesh: false,
            }
        }
    }

    /// An emote glb as a scene ships one: a prop mesh, a base mesh the prop hides, a directional
    /// light, an avatar clip. Loaded and held by an `AssetLoad`.
    fn preloaded_emote(app: &mut App, avatar_clip: &str) -> (Entity, Handle<Mesh>, Handle<Mesh>) {
        preloaded_prop(app, avatar_clip, TestProp::default())
    }

    fn preloaded_prop(
        app: &mut App,
        avatar_clip: &str,
        prop: TestProp,
    ) -> (Entity, Handle<Mesh>, Handle<Mesh>) {
        let triangle = |triangle: [[f32; 3]; 3]| {
            Mesh::new(
                PrimitiveTopology::TriangleList,
                RenderAssetUsages::MAIN_WORLD,
            )
            .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, triangle.to_vec())
        };
        let mut prop_mesh = triangle(prop.triangle);
        if prop.inverse_bindpose.is_some() || prop.joints_without_skin {
            prop_mesh = prop_mesh
                .with_inserted_attribute(
                    Mesh::ATTRIBUTE_JOINT_INDEX,
                    VertexAttributeValues::Uint16x4(vec![[0; 4]; 3]),
                )
                .with_inserted_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT, vec![prop.joint_weights; 3]);
        }
        if prop.morph_targets {
            prop_mesh.set_morph_targets(Handle::default());
        }
        let mut meshes = app.world_mut().resource_mut::<Assets<Mesh>>();
        let prop_mesh = meshes.add(prop_mesh);
        let base_mesh = meshes.add(triangle(prop.base_triangle));
        let skin = prop.inverse_bindpose.map(|inverse_bindpose| {
            app.world_mut()
                .resource_mut::<Assets<SkinnedMeshInverseBindposes>>()
                .add(SkinnedMeshInverseBindposes::from(vec![inverse_bindpose]))
        });
        let mut scene = World::new();
        let armature = scene
            .spawn((Name::new("Armature"), prop.armature, Visibility::default()))
            .id();
        let bone = scene
            .spawn((Name::new("Bone"), Transform::default(), ChildOf(armature)))
            .id();
        let glider = scene
            .spawn((
                Name::new("Glider"),
                Mesh3d(prop_mesh.clone()),
                ChildOf(armature),
            ))
            .id();
        if let Some(inverse_bindposes) = skin {
            scene.entity_mut(glider).insert(SkinnedMesh {
                inverse_bindposes,
                joints: vec![bone],
            });
        }
        // as a glb is spawned: the node carries the name, its mesh is a child named after the mesh
        let base = scene
            .spawn((
                Name::new("Avatar_BaseMesh"),
                Transform::default(),
                ChildOf(armature),
            ))
            .id();
        let body_mesh = if prop.base_draws_prop_mesh {
            prop_mesh.clone()
        } else {
            base_mesh.clone()
        };
        scene.spawn((Name::new("Body"), Mesh3d(body_mesh), ChildOf(base)));
        scene.spawn((DirectionalLight::default(), ChildOf(armature)));
        let scene = app
            .world_mut()
            .resource_mut::<Assets<Scene>>()
            .add(Scene::new(scene));
        let mut gltf = gltf_with_scene(Some(scene));
        gltf.meshes.push(Handle::default());
        gltf.named_animations
            .insert(avatar_clip.into(), Handle::default());
        gltf.named_animations
            .insert("Glider_Prop".into(), Handle::default());
        let handle = app.world().resource::<AssetServer>().add(gltf);
        let preload = app
            .world_mut()
            .spawn(PreloadedGltf {
                scene_hash: "scene".to_owned(),
                content_hash: "glb".to_owned(),
                handle,
            })
            .id();
        (preload, prop_mesh, base_mesh)
    }

    /// With `DespawnWith`'s cleanup.
    fn app() -> App {
        app_with(App::new())
    }

    fn app_with(mut app: App) -> App {
        app.add_plugins((PropWarmupPlugin, UtilsPlugin));
        let mut app = avatar_scenes_app(app);
        // the scene spawner fails an instance whose component types are not registered
        app.register_type::<Mesh3d>()
            .register_type::<SkinnedMesh>()
            .register_type::<VisibilityClass>()
            .register_type::<DirectionalLight>()
            .register_type::<Cascades>()
            .register_type::<CascadesFrusta>()
            .register_type::<CascadeShadowConfig>()
            .register_type::<CascadesVisibleEntities>();
        app
    }

    /// Another `AssetLoad` holding the same glb.
    fn preload_again(app: &mut App, preload: Entity) -> Entity {
        let preloaded = app.world().get::<PreloadedGltf>(preload).unwrap();
        let again = PreloadedGltf {
            scene_hash: preloaded.scene_hash.clone(),
            content_hash: preloaded.content_hash.clone(),
            handle: preloaded.handle.clone(),
        };
        app.world_mut().spawn(again).id()
    }

    /// The live copies: their scene instance and the preload each goes with.
    fn warmups(app: &mut App) -> Vec<(InstanceId, Entity)> {
        app.world_mut()
            .query::<(&PropWarmup, &DespawnWith)>()
            .iter(app.world())
            .map(|(warmup, with)| (warmup.instance, with.0))
            .collect()
    }

    fn props(app: &mut App) -> usize {
        app.world_mut()
            .query::<&Name>()
            .iter(app.world())
            .filter(|name| name.as_str() == "Glider")
            .count()
    }

    fn named(app: &mut App, name: &str) -> Option<Entity> {
        app.world_mut()
            .query::<(Entity, &Name)>()
            .iter(app.world())
            .find(|(_, n)| n.as_str() == name)
            .map(|(entity, _)| entity)
    }

    fn uploaded(app: &App, mesh: &Handle<Mesh>) -> bool {
        let meshes = app.world().resource::<Assets<Mesh>>();
        meshes
            .get(mesh)
            .unwrap()
            .asset_usage
            .contains(RenderAssetUsages::RENDER_WORLD)
    }

    #[test]
    fn a_preloaded_emote_prop_is_drawn_out_of_sight_before_its_clip_plays() {
        let mut app = app();
        let (_, prop_mesh, base_mesh) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();

        // no clip was played; the prop is already up, uploaded and drawn by every view
        let prop = named(&mut app, "Glider").expect("the prop is spawned at preload");
        let world = app.world();
        assert!(uploaded(&app, &prop_mesh));
        assert!(world.get::<NoFrustumCulling>(prop).is_some());
        let mut ancestor = Some(prop);
        while let Some(entity) = ancestor {
            assert_ne!(world.get::<Visibility>(entity), Some(&Visibility::Hidden));
            ancestor = world.get::<ChildOf>(entity).map(ChildOf::parent);
        }
        let scale = world.get::<GlobalTransform>(prop).unwrap().scale();
        assert!(scale.max_element() < 1e-6, "{scale}");

        // the glb's light would light the world around the origin while the copy is drawn
        let lights = app
            .world_mut()
            .query::<&DirectionalLight>()
            .iter(app.world())
            .count();
        assert_eq!(lights, 0);

        // the part the played prop hides is hidden and never reaches the GPU
        let base = named(&mut app, "Avatar_BaseMesh").unwrap();
        assert_eq!(
            app.world().get::<Visibility>(base),
            Some(&Visibility::Hidden)
        );
        assert!(!uploaded(&app, &base_mesh));

        // drawn for a while, then gone; the mesh stays on the GPU for the play
        for _ in 0..PROP_WARMUP_FRAMES + 2 {
            app.update();
        }
        assert!(named(&mut app, "Glider").is_none());
        assert!(uploaded(&app, &prop_mesh));
    }

    #[test]
    fn a_preloaded_glb_with_no_avatar_clip_is_not_drawn() {
        let mut app = app();
        let (_, prop_mesh, _) = preloaded_emote(&mut app, "Door_Open");
        app.update();
        app.update();

        assert!(named(&mut app, "Glider").is_none());
        assert!(!uploaded(&app, &prop_mesh));
    }

    /// Despawns each preload in the frame its glb has loaded, its command applied before the
    /// warm-up's: a scene unloading, or an `AssetLoad` replaced, in the same command flush.
    fn despawn_loaded_preloads(
        mut commands: Commands,
        preloads: Query<(Entity, &PreloadedGltf)>,
        asset_server: Res<AssetServer>,
    ) {
        for (preload, preloaded) in &preloads {
            if asset_server.is_loaded_with_dependencies(&preloaded.handle) {
                commands.entity(preload).despawn();
            }
        }
    }

    #[test]
    fn a_preload_that_goes_as_its_prop_is_sent_to_warm_up_takes_the_copy_with_it() {
        let mut app = app();
        app.add_systems(
            Update,
            despawn_loaded_preloads.before_ignore_deferred(spawn_prop_warmups),
        );
        let (preload, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        assert!(app.world().get_entity(preload).is_err());

        app.update();
        app.update();
        assert!(warmups(&mut app).is_empty());
        assert_eq!(props(&mut app), 0);
    }

    #[test]
    fn a_copy_whose_scene_never_spawns_stays_until_its_preload_goes() {
        let mut app = app();
        let (preload, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        // its default scene is not there: the instance waits for it
        let mut scenes = app.world_mut().resource_mut::<Assets<Scene>>();
        let ids: Vec<_> = scenes.ids().collect();
        for id in ids {
            scenes.remove(id);
        }

        // never set up, so never counted down or shown: a hidden, empty root
        for _ in 0..PROP_WARMUP_FRAMES + 2 {
            app.update();
        }
        assert_eq!(warmups(&mut app).len(), 1);
        let root = app
            .world_mut()
            .query_filtered::<Entity, With<PropWarmup>>()
            .single(app.world())
            .unwrap();
        assert_eq!(
            app.world().get::<Visibility>(root),
            Some(&Visibility::Hidden)
        );

        app.world_mut().despawn(preload);
        app.update();
        app.update();
        assert!(warmups(&mut app).is_empty());
    }

    fn instance_is_ready(app: &App, instance: InstanceId) -> bool {
        app.world()
            .resource::<SceneSpawner>()
            .instance_is_ready(instance)
    }

    #[test]
    fn the_scene_spawner_forgets_a_copy_at_the_end_of_its_warm_up() {
        let mut app = app();
        preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();
        let [(instance, _)] = warmups(&mut app)[..] else {
            panic!("one copy");
        };
        assert!(instance_is_ready(&app, instance));

        for _ in 0..PROP_WARMUP_FRAMES + 2 {
            app.update();
        }
        assert!(!instance_is_ready(&app, instance));
    }

    #[test]
    fn a_prop_warming_up_goes_with_its_preload_and_the_scene_spawner_forgets_it() {
        let mut app = app();
        let (preload, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();
        assert!(named(&mut app, "Glider").is_some());
        let [(instance, _)] = warmups(&mut app)[..] else {
            panic!("one copy");
        };

        app.world_mut().despawn(preload);
        app.update();
        app.update();
        assert!(named(&mut app, "Glider").is_none());
        assert!(!instance_is_ready(&app, instance));
    }

    #[test]
    fn a_glb_held_by_two_preloads_is_drawn_once() {
        let mut app = app();
        let (preload, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        preload_again(&mut app, preload);
        app.update();
        app.update();
        assert_eq!(warmups(&mut app).len(), 1);
        assert_eq!(props(&mut app), 1);

        // and not again once that copy has warmed it up
        for _ in 0..PROP_WARMUP_FRAMES + 4 {
            app.update();
            assert!(warmups(&mut app).len() <= 1);
        }
        assert!(warmups(&mut app).is_empty());
    }

    #[test]
    fn a_glb_preloaded_again_as_its_first_preload_goes_is_still_drawn() {
        let mut app = app();
        let (first, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();

        // an `AssetLoad` replaced by one with the same glb
        let second = preload_again(&mut app, first);
        app.world_mut().despawn(first);
        app.update();
        app.update();
        app.update();
        let copies = warmups(&mut app);
        assert_eq!(copies.len(), 1);
        assert_eq!(copies[0].1, second);
        assert_eq!(props(&mut app), 1);
    }

    #[test]
    fn a_glb_preloaded_again_after_its_warm_up_is_not_drawn_again() {
        let mut app = app();
        let (first, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        for _ in 0..PROP_WARMUP_FRAMES + 4 {
            app.update();
        }
        assert!(warmups(&mut app).is_empty());

        // an `AssetLoad` replaced by one with the same glb
        let second = preload_again(&mut app, first);
        app.world_mut().despawn(first);
        for _ in 0..4 {
            app.update();
            assert!(warmups(&mut app).is_empty());
            assert_eq!(props(&mut app), 0);
        }
        assert!(app.world().get::<PropWarmupSpawned>(second).is_some());
    }

    #[test]
    fn a_preload_whose_glb_was_warming_with_a_copy_that_goes_early_gets_its_own() {
        let mut app = app();
        let (first, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();

        // a second `AssetLoad` of the same glb, while the first's copy is drawn
        let second = preload_again(&mut app, first);
        app.update();
        app.update();
        assert_eq!(warmups(&mut app).len(), 1);

        // the first goes before its copy has counted down
        app.world_mut().despawn(first);
        app.update();
        app.update();
        app.update();
        let copies = warmups(&mut app);
        assert_eq!(copies.len(), 1);
        assert_eq!(copies[0].1, second);
        assert_eq!(props(&mut app), 1);
    }

    /// The copy's props that would be drawn: none of their ancestors hides them.
    fn drawn_props(app: &mut App) -> usize {
        let props: Vec<_> = app
            .world_mut()
            .query::<(Entity, &Name)>()
            .iter(app.world())
            .filter(|(_, name)| name.as_str() == "Glider")
            .map(|(entity, _)| entity)
            .collect();
        let world = app.world();
        props
            .into_iter()
            .filter(|prop| {
                let mut ancestor = Some(*prop);
                while let Some(entity) = ancestor {
                    if world.get::<Visibility>(entity) == Some(&Visibility::Hidden) {
                        return false;
                    }
                    ancestor = world.get::<ChildOf>(entity).map(ChildOf::parent);
                }
                true
            })
            .count()
    }

    /// Runs a glb's warm-up through: its prop is never shown nor uploaded, and no copy is left or
    /// comes back.
    fn assert_never_drawn(app: &mut App, prop_mesh: &Handle<Mesh>) {
        for _ in 0..6 {
            app.update();
            assert_eq!(drawn_props(app), 0);
        }
        assert!(warmups(app).is_empty());
        assert_eq!(props(app), 0);
        assert!(!uploaded(app, prop_mesh));
    }

    const UNIT_TRIANGLE: [[f32; 3]; 3] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];

    #[test]
    fn a_prop_whose_nodes_scale_it_past_the_reach_is_never_drawn() {
        let mut app = app();
        // at the copy's scale, a triangle about a metre wide
        let prop = TestProp {
            armature: Transform::from_scale(Vec3::splat(1e7)),
            triangle: UNIT_TRIANGLE,
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
    }

    #[test]
    fn a_prop_whose_vertices_lie_past_the_reach_is_never_drawn() {
        let mut app = app();
        let prop = TestProp {
            triangle: UNIT_TRIANGLE.map(|vertex| vertex.map(|axis| axis * 1e7)),
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
    }

    #[test]
    fn a_skinned_prop_whose_joints_scale_it_past_the_reach_is_never_drawn() {
        let mut app = app();
        let prop = TestProp {
            triangle: UNIT_TRIANGLE,
            inverse_bindpose: Some(Mat4::from_scale(Vec3::splat(1e7))),
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
    }

    #[test]
    fn a_prop_with_morph_targets_is_never_drawn() {
        let mut app = app();
        let prop = TestProp {
            triangle: UNIT_TRIANGLE,
            morph_targets: true,
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
    }

    #[test]
    fn a_skinned_prop_whose_joint_weights_are_all_zero_is_bounded_as_it_is_skinned() {
        let mut app = app();
        // the upload gives the first joint all the weight
        let prop = TestProp {
            triangle: UNIT_TRIANGLE,
            inverse_bindpose: Some(Mat4::from_scale(Vec3::splat(1e7))),
            joint_weights: [0.0; 4],
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
    }

    #[test]
    fn a_prop_with_joints_but_no_skin_is_never_drawn() {
        let mut app = app();
        // the renderer's layouts would not match: its pipeline is skinned, its bind group not
        let prop = TestProp {
            joints_without_skin: true,
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
    }

    #[test]
    fn a_skinned_prop_of_ordinary_size_is_drawn() {
        let mut app = app();
        // three metres wide, modelled in centimetres
        let prop = TestProp {
            armature: Transform::from_scale(Vec3::splat(0.01)),
            triangle: [[-150.0, 100.0, 0.0], [150.0, 100.0, 0.0], [0.0, 250.0, 0.0]],
            inverse_bindpose: Some(Mat4::from_translation(Vec3::new(0.0, -100.0, 0.0))),
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        app.update();
        app.update();
        assert_eq!(drawn_props(&mut app), 1);
        assert!(uploaded(&app, &prop_mesh));
    }

    #[test]
    fn a_hidden_part_past_the_reach_keeps_its_prop_from_being_drawn() {
        let mut app = app();
        // its meshes are checked as the drawn ones are: one of them may be a drawn part's too
        let prop = TestProp {
            base_triangle: UNIT_TRIANGLE.map(|vertex| vertex.map(|axis| axis * 1e7)),
            ..default()
        };
        let (_, prop_mesh, base_mesh) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
        assert!(!uploaded(&app, &base_mesh));
    }

    #[test]
    fn a_skinned_prop_whose_mesh_a_hidden_part_draws_unskinned_is_never_drawn() {
        let mut app = app();
        // the scene's `GltfContainer` of the same glb strips the joint attributes of a mesh a
        // node draws unskinned, in place, while the copy draws it skinned
        let prop = TestProp {
            triangle: UNIT_TRIANGLE,
            inverse_bindpose: Some(Mat4::IDENTITY),
            base_draws_prop_mesh: true,
            ..default()
        };
        let (_, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
    }

    #[derive(Resource, Default)]
    struct CopiesSpawned(usize);

    fn count_copies(app: &mut App) {
        app.init_resource::<CopiesSpawned>().add_observer(
            |_: Trigger<OnAdd, PropWarmup>, mut spawned: ResMut<CopiesSpawned>| spawned.0 += 1,
        );
    }

    #[test]
    fn a_glb_out_of_reach_preloaded_again_is_not_spawned_again() {
        let mut app = app();
        count_copies(&mut app);
        let prop = TestProp {
            triangle: UNIT_TRIANGLE.map(|vertex| vertex.map(|axis| axis * 1e7)),
            ..default()
        };
        let (first, prop_mesh, _) = preloaded_prop(&mut app, "Glide_Avatar", prop);
        assert_never_drawn(&mut app, &prop_mesh);
        assert_eq!(app.world().resource::<CopiesSpawned>().0, 1);

        // an `AssetLoad` replaced by one with the same glb: its vertices are not checked again
        let second = preload_again(&mut app, first);
        app.world_mut().despawn(first);
        assert_never_drawn(&mut app, &prop_mesh);
        assert_eq!(app.world().resource::<CopiesSpawned>().0, 1);
        assert!(app.world().get::<PropWarmupSpawned>(second).is_some());
    }

    /// Draws a glb's copy, then replaces its `AssetLoad` by one with the same glb before the copy
    /// has counted down, after `change` has had its way with the glb's meshes. Returns the new
    /// preload.
    fn preload_again_as_the_copy_is_drawn(
        app: &mut App,
        change: impl FnOnce(&mut Assets<Mesh>, &Handle<Mesh>),
    ) -> Entity {
        let (first, prop_mesh, _) = preloaded_emote(app, "Glide_Avatar");
        app.update();
        app.update();
        assert_eq!(drawn_props(app), 1);

        change(
            &mut app.world_mut().resource_mut::<Assets<Mesh>>(),
            &prop_mesh,
        );
        let second = preload_again(app, first);
        app.world_mut().despawn(first);
        second
    }

    #[test]
    fn a_glb_whose_copy_goes_early_is_drawn_again() {
        let mut app = app();
        let second = preload_again_as_the_copy_is_drawn(&mut app, |_, _| {});
        app.update();
        app.update();
        app.update();
        let copies = warmups(&mut app);
        assert_eq!(copies.len(), 1);
        assert_eq!(copies[0].1, second);
        assert_eq!(drawn_props(&mut app), 1);
    }

    #[test]
    fn a_glb_whose_vertices_moved_past_the_reach_is_not_drawn_again() {
        let mut app = app();
        // as the scene's `GltfContainer` of the same glb edits a mesh in place
        let second = preload_again_as_the_copy_is_drawn(&mut app, |meshes, prop_mesh| {
            let far = UNIT_TRIANGLE
                .map(|vertex| vertex.map(|axis| axis * 1e7))
                .to_vec();
            meshes
                .get_mut(prop_mesh)
                .unwrap()
                .insert_attribute(Mesh::ATTRIBUTE_POSITION, far);
        });
        for _ in 0..6 {
            app.update();
            assert_eq!(drawn_props(&mut app), 0);
        }
        assert!(warmups(&mut app).is_empty());
        assert_eq!(props(&mut app), 0);
        assert!(app.world().get::<PropWarmupSpawned>(second).is_some());
    }

    thread_local! {
        static WARNINGS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    /// Records the warnings logged on the thread that logs them.
    struct ThreadWarnings;

    impl<S: Subscriber> Layer<S> for ThreadWarnings {
        fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
            if *event.metadata().level() == Level::WARN {
                let target = event.metadata().target().to_owned();
                WARNINGS.with(|warnings| warnings.borrow_mut().push(target));
            }
        }
    }

    fn take_warnings() -> Vec<String> {
        WARNINGS.with(|warnings| warnings.take())
    }

    /// Despawns each copy in the frame its warm-up ends, its command applied before the
    /// warm-up's: a copy that goes with its preload in the same command flush.
    fn despawn_ending_copies(mut commands: Commands, warmups: Query<(Entity, &PropWarmup)>) {
        for (root, warmup) in &warmups {
            if warmup.frames_left == Some(0) {
                commands.entity(root).despawn();
            }
        }
    }

    #[test]
    fn a_copy_that_goes_with_its_preload_as_its_warm_up_ends_goes_without_a_warning() {
        let mut log = App::new();
        log.add_plugins(LogPlugin {
            level: Level::WARN,
            custom_layer: |_| Some(Box::new(ThreadWarnings)),
            ..default()
        });
        let mut app = app_with(log);
        // the commands are applied on this thread
        app.edit_schedule(Update, |schedule| {
            schedule.set_executor_kind(ExecutorKind::SingleThreaded);
        });
        app.add_systems(
            Update,
            despawn_ending_copies.before_ignore_deferred(end_prop_warmups),
        );
        preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();
        assert_eq!(warmups(&mut app).len(), 1);

        // the warning is seen: despawning an entity that is gone
        let gone = app.world_mut().spawn_empty().id();
        app.world_mut().despawn(gone);
        app.world_mut().commands().entity(gone).despawn();
        app.world_mut().flush();
        assert!(!take_warnings().is_empty());

        for mut warmup in app
            .world_mut()
            .query::<&mut PropWarmup>()
            .iter_mut(app.world_mut())
        {
            warmup.frames_left = Some(0);
        }
        app.update();
        assert!(warmups(&mut app).is_empty());
        assert_eq!(take_warnings(), Vec::<String>::new());
    }
}
