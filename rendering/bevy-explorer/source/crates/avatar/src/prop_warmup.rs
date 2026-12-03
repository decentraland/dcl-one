//! A preloaded emote prop (`AssetLoad`) of a startup portable, such as the movement scene, is
//! drawn once, out of sight, as soon as its glb has loaded, so its render pipelines are asked
//! for then and not on the first play.
//!
//! The renderer asks for a mesh's pipelines only while some view draws it. A prop's material
//! variant can be one nothing else in the world uses (a skinned, double-sided glider), and on
//! web a pipeline nobody asked for before compiles asynchronously while the entity draws
//! nothing. The pipelines stay cached once asked for, so the out-of-sight copy only has to be
//! drawn until its meshes and textures have reached the GPU, once per glb.
//!
//! The copy sits at the world origin, outside any scene, and draws in every view, so only the
//! glb of a startup portable (`PortableKind::Startup`) is drawn: a startup portable can already
//! draw in every view, and its copy lets it draw nothing it could not. Startup portables are the
//! scenes the launch names (the movement scene the build ships by default, a `?portables=`
//! link), the feature flags add or the console runs, a super-user scene's `/spawn` included; no
//! parcel scene or scene-spawned portable can start one. Any other scene's prop, a smart
//! wearable's included, asks for its pipelines on its first play.
//!
//! Only a glb with an avatar clip is drawn. The play path also plays a glb without one, by
//! taking its first clip as the avatar's, but that glb can as well be a scene model drawn by
//! `GltfContainer`, whose pipelines are its own: that prop's are asked for on its first play.

use bevy::{
    gltf::Gltf,
    platform::collections::HashSet,
    prelude::*,
    render::view::NoFrustumCulling,
    scene::{InstanceId, SceneInstanceReady},
};
use collectibles::ext::AvatarEmotesExt;
use common::{structs::NoRenderApp, util::DespawnWith};
use scene_runner::{
    asset_preload::plugin::PreloadedGltf,
    initialize_scene::{PortableScenes, PortableSource},
};

use crate::{animate::hidden_prop_part, upload_cpu_mesh};

/// Frames the out-of-sight copy is drawn for. The GPU upload budget (`gpu_bytes_per_frame`) can
/// hold its meshes and textures back for a while when a scene loads beside it, and its
/// pipelines are asked for on the first frame they are all there. The count starts when the
/// copy's scene instance is set up (`SceneInstanceReady`), not when its meshes reach the GPU: an
/// upload held back longer than this leaves the copy gone before it is drawn, and the prop's
/// pipelines are asked for on its first play.
const PROP_WARMUP_FRAMES: u32 = 120;

pub struct PropWarmupPlugin;

impl Plugin for PropWarmupPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<WarmedProps>().add_systems(
            Update,
            (spawn_prop_warmups, end_prop_warmups).run_if(not(resource_exists::<NoRenderApp>)),
        );
    }
}

/// The glbs whose copy has been drawn to the end of its warm-up, so that a later preload of one,
/// such as the one of a replaced `AssetLoad`, does not draw it again for nothing. A glb loaded
/// again is another asset.
#[derive(Resource, Default)]
struct WarmedProps(HashSet<AssetId<Gltf>>);

/// On a preloaded glb whose prop has its own copy, or gets none.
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

/// Spawn the prop of each newly loaded emote glb of a startup portable (what `Emote::prop_scene`
/// plays: the default scene of a glb with meshes) at zero scale, at the world origin, hidden
/// until it is set up. A glb without an avatar clip is no emote: a scene model drawn by
/// `GltfContainer` with its own materials. A glb that several preloads hold is drawn once: a
/// preload whose glb another preload's copy is drawing waits, and gets its own copy if that one
/// goes early with its preload. A glb whose copy has been drawn to the end is not drawn again.
fn spawn_prop_warmups(
    mut commands: Commands,
    preloads: Query<(Entity, &PreloadedGltf), Without<PropWarmupSpawned>>,
    live_preloads: Query<(), With<PreloadedGltf>>,
    warmups: Query<(&PropWarmup, &DespawnWith)>,
    warmed: Res<WarmedProps>,
    portables: Res<PortableScenes>,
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
        // a startup portable is known before it runs, so before any of its preloads
        let startup = portables
            .get(&preloaded.scene_hash)
            .is_some_and(PortableSource::is_startup);
        if !startup || warmed.0.contains(&preloaded.handle.id()) {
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
        // the derived global transform turns a zero scale into f32::EPSILON: every triangle of
        // a prop of ordinary size falls between pixel centres, and a startup portable can
        // already draw anywhere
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

/// Make the copy's meshes drawable the way the played prop's are: uploaded, and drawn by every
/// view (camera, prepass, shadow cascades) wherever they are. The parts the prop hides are
/// hidden, and their meshes are left off the GPU. The glb's lights go: they would light the
/// world around the origin while the copy is drawn.
fn set_up_prop_warmup(
    trigger: Trigger<SceneInstanceReady>,
    mut commands: Commands,
    mut warmups: Query<&mut PropWarmup>,
    scene_spawner: Res<SceneSpawner>,
    names: Query<&Name>,
    parents: Query<&ChildOf>,
    entity_meshes: Query<&Mesh3d>,
    lights: Query<(), Or<(With<DirectionalLight>, With<PointLight>, With<SpotLight>)>>,
    mut meshes: ResMut<Assets<Mesh>>,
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
    for entity in scene_spawner.iter_instance_entities(warmup.instance) {
        if lights.contains(entity) {
            commands.entity(entity).try_despawn();
            continue;
        }
        if names.get(entity).is_ok_and(hidden_prop_part) {
            commands.entity(entity).try_insert(Visibility::Hidden);
        }
        if let Ok(mesh) = entity_meshes.get(entity) {
            if !under_hidden_part(entity) {
                upload_cpu_mesh(&mut meshes, mesh.id());
                commands.entity(entity).try_insert(NoFrustumCulling);
            }
        }
    }
    commands.entity(root).try_insert(Visibility::Inherited);
    warmup.frames_left = Some(PROP_WARMUP_FRAMES);
}

/// Despawning the root takes the instance with it. The preloads that waited on the glb are done
/// with it, and so is a later preload of it.
fn end_prop_warmups(
    mut commands: Commands,
    mut warmups: Query<(Entity, &mut PropWarmup)>,
    mut warmed: ResMut<WarmedProps>,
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
        warmed.0.insert(warmup.gltf);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use bevy::{
        asset::RenderAssetUsages,
        ecs::schedule::ExecutorKind,
        log::{
            tracing::{Event, Subscriber},
            tracing_subscriber::{layer::Context, Layer},
            Level, LogPlugin,
        },
        pbr::{CascadeShadowConfig, Cascades, CascadesVisibleEntities},
        render::{mesh::PrimitiveTopology, primitives::CascadesFrusta, view::VisibilityClass},
    };

    use common::util::UtilsPlugin;
    use ipfs::SceneIpfsLocation;
    use scene_runner::initialize_scene::PortableKind;

    use super::*;
    use crate::tests::{avatar_scenes_app, gltf_with_scene};

    /// The hash of the movement scene the launch runs, a startup portable.
    const MOVEMENT_SCENE: &str = "movement-scene";

    /// An emote glb as the movement scene ships one: a prop mesh, a base mesh the prop hides, a
    /// directional light, an avatar clip. Loaded and held by an `AssetLoad`.
    fn preloaded_emote(app: &mut App, avatar_clip: &str) -> (Entity, Handle<Mesh>, Handle<Mesh>) {
        preloaded_emote_of(app, MOVEMENT_SCENE, avatar_clip)
    }

    /// The same, held by an `AssetLoad` of the scene `scene_hash`.
    fn preloaded_emote_of(
        app: &mut App,
        scene_hash: &str,
        avatar_clip: &str,
    ) -> (Entity, Handle<Mesh>, Handle<Mesh>) {
        let triangle = || {
            Mesh::new(
                PrimitiveTopology::TriangleList,
                RenderAssetUsages::MAIN_WORLD,
            )
            .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, vec![[0.0f32; 3]; 3])
        };
        let mut meshes = app.world_mut().resource_mut::<Assets<Mesh>>();
        let prop_mesh = meshes.add(triangle());
        let base_mesh = meshes.add(triangle());
        let mut scene = World::new();
        let armature = scene
            .spawn((
                Name::new("Armature"),
                Transform::default(),
                Visibility::default(),
            ))
            .id();
        scene.spawn((
            Name::new("Glider"),
            Mesh3d(prop_mesh.clone()),
            ChildOf(armature),
        ));
        // as a glb is spawned: the node carries the name, its mesh is a child named after the mesh
        let base = scene
            .spawn((
                Name::new("Avatar_BaseMesh"),
                Transform::default(),
                ChildOf(armature),
            ))
            .id();
        scene.spawn((Name::new("Body"), Mesh3d(base_mesh.clone()), ChildOf(base)));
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
                scene_hash: scene_hash.to_owned(),
                content_hash: "glb".to_owned(),
                handle,
            })
            .id();
        (preload, prop_mesh, base_mesh)
    }

    /// With `DespawnWith`'s cleanup, running the movement scene.
    fn app() -> App {
        app_with(App::new())
    }

    fn app_with(mut app: App) -> App {
        app.add_plugins((PropWarmupPlugin, UtilsPlugin))
            .init_resource::<PortableScenes>();
        let mut app = avatar_scenes_app(app);
        // the scene spawner fails an instance whose component types are not registered
        app.register_type::<Mesh3d>()
            .register_type::<VisibilityClass>()
            .register_type::<DirectionalLight>()
            .register_type::<Cascades>()
            .register_type::<CascadesFrusta>()
            .register_type::<CascadeShadowConfig>()
            .register_type::<CascadesVisibleEntities>();
        // as the launch's startup scenes are added
        app.world_mut().resource_mut::<PortableScenes>().insert(
            MOVEMENT_SCENE.to_owned(),
            PortableSource::new("movement-scene-urn".to_owned(), None, None, false),
        );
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

    #[test]
    fn the_movement_scenes_preloaded_emote_prop_is_drawn_out_of_sight_before_its_clip_plays() {
        let mut app = app();
        let (_, prop_mesh, base_mesh) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();

        // no clip was played; the prop is already up, uploaded and drawn by every view
        let prop = named(&mut app, "Glider").expect("the prop is spawned at preload");
        assert_eq!(drawn_props(&mut app), 1);
        let world = app.world();
        assert!(uploaded(&app, &prop_mesh));
        assert!(world.get::<NoFrustumCulling>(prop).is_some());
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
    fn a_preloaded_emote_prop_of_any_other_scene_is_never_drawn() {
        let mut app = app();
        // a parcel scene's, a portable's that a scene spawned, and a smart wearable's: a portable
        // with no parent scene that is not a startup one
        let mut portables = app.world_mut().resource_mut::<PortableScenes>();
        portables.insert(
            "spawned-portable".to_owned(),
            PortableSource::new(
                "spawned-portable-urn".to_owned(),
                Some("parcel-scene".to_owned()),
                None,
                false,
            ),
        );
        portables.insert(
            "wearable-sw-male".to_owned(),
            PortableSource {
                pid: "wearable-urn".to_owned(),
                parent_scene: None,
                ens: None,
                super_user: false,
                kind: PortableKind::SmartWearable {
                    name: "wearable".to_owned(),
                    location: SceneIpfsLocation::ContentFile {
                        hash: "wearable".to_owned(),
                        file: "male.smart_wearable".to_owned(),
                    },
                },
                realm_name: None,
            },
        );
        let (_, parcel_mesh, _) = preloaded_emote_of(&mut app, "parcel-scene", "Glide_Avatar");
        let (_, spawned_mesh, _) = preloaded_emote_of(&mut app, "spawned-portable", "Glide_Avatar");
        let (_, wearable_mesh, _) =
            preloaded_emote_of(&mut app, "wearable-sw-male", "Glide_Avatar");

        for _ in 0..6 {
            app.update();
            assert_eq!(drawn_props(&mut app), 0);
        }
        assert!(warmups(&mut app).is_empty());
        assert_eq!(props(&mut app), 0);
        assert!(!uploaded(&app, &parcel_mesh));
        assert!(!uploaded(&app, &spawned_mesh));
        assert!(!uploaded(&app, &wearable_mesh));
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
        assert_eq!(drawn_props(&mut app), 1);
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
