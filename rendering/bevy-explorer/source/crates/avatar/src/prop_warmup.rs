//! A scene's preloaded emote prop (`AssetLoad`) is drawn once, out of sight, as soon as its glb
//! has loaded, so its render pipelines are asked for then and not on the first play.
//!
//! The renderer asks for a mesh's pipelines only while some view draws it. A prop's material
//! variant can be one nothing else in the world uses (a skinned, double-sided glider), and on
//! web a pipeline nobody asked for before compiles asynchronously while the entity draws
//! nothing: the first play showed the avatar's clip without its prop for most of a second. The
//! pipelines stay cached once asked for, so the out-of-sight copy only has to be drawn until
//! its meshes and textures have reached the GPU.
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
use scene_runner::asset_preload::plugin::PreloadedGltf;

use crate::{animate::hidden_prop_part, upload_cpu_mesh};

/// Frames the out-of-sight copy is drawn for. The GPU upload budget (`gpu_bytes_per_frame`) can
/// hold its meshes and textures back for a while when a scene loads beside it, and its
/// pipelines are asked for on the first frame they are all there. The count starts when the
/// glb has loaded on the CPU, not when it reaches the GPU: an upload held back longer than this
/// leaves the copy gone before it is drawn, and the prop's pipelines are asked for on its first
/// play.
const PROP_WARMUP_FRAMES: u32 = 120;

pub struct PropWarmupPlugin;

impl Plugin for PropWarmupPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            Update,
            (spawn_prop_warmups, end_prop_warmups).run_if(not(resource_exists::<NoRenderApp>)),
        );
    }
}

/// On a preloaded glb whose prop has been sent to warm up, or that has no prop.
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
/// scene of a glb with meshes) at zero scale, at the world origin. A glb without an avatar
/// clip is no emote: a scene model drawn by `GltfContainer` with its own materials. A glb that
/// several preloads hold is drawn once.
fn spawn_prop_warmups(
    mut commands: Commands,
    preloads: Query<(Entity, &PreloadedGltf), Without<PropWarmupSpawned>>,
    live_preloads: Query<(), With<PreloadedGltf>>,
    warmups: Query<(&PropWarmup, &DespawnWith)>,
    asset_server: Res<AssetServer>,
    gltfs: Res<Assets<Gltf>>,
    mut scene_spawner: ResMut<SceneSpawner>,
) {
    // a copy whose preload has gone is going too: an `AssetLoad` replaced by one with the same
    // glb has its glb drawn again
    let mut warming: HashSet<AssetId<Gltf>> = warmups
        .iter()
        .filter(|(_, with)| live_preloads.contains(with.0))
        .map(|(warmup, _)| warmup.gltf)
        .collect();
    for (preload, preloaded) in &preloads {
        // with its textures, which its materials wait for
        if !asset_server.is_loaded_with_dependencies(&preloaded.handle) {
            continue;
        }
        let Some(gltf) = gltfs.get(preloaded.handle.id()) else {
            continue;
        };
        // the preload can go in the same command flush: a scene unloading, an `AssetLoad` replaced
        commands.entity(preload).try_insert(PropWarmupSpawned);
        let Some(scene) = gltf.default_scene.clone() else {
            continue;
        };
        if gltf.meshes.is_empty() || !gltf.named_animations.any_avatar_emote() {
            continue;
        }
        if !warming.insert(preloaded.handle.id()) {
            continue;
        }
        // the derived global transform turns a zero scale into f32::EPSILON: every triangle
        // falls between pixel centres wherever it is
        let root = commands
            .spawn((
                Transform::from_scale(Vec3::ZERO),
                Visibility::default(),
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
/// view (camera, prepass, shadow cascades) wherever they are, except the parts the prop hides.
/// The glb's lights go: they would light the world around the origin while the copy is drawn.
fn set_up_prop_warmup(
    trigger: Trigger<SceneInstanceReady>,
    mut commands: Commands,
    mut warmups: Query<&mut PropWarmup>,
    scene_spawner: Res<SceneSpawner>,
    names: Query<&Name>,
    entity_meshes: Query<&Mesh3d>,
    lights: Query<(), Or<(With<DirectionalLight>, With<PointLight>, With<SpotLight>)>>,
    mut meshes: ResMut<Assets<Mesh>>,
) {
    let Ok(mut warmup) = warmups.get_mut(trigger.target()) else {
        return;
    };
    for entity in scene_spawner.iter_instance_entities(warmup.instance) {
        if lights.contains(entity) {
            commands.entity(entity).try_despawn();
        } else if names.get(entity).is_ok_and(hidden_prop_part) {
            commands.entity(entity).try_insert(Visibility::Hidden);
        } else if let Ok(mesh) = entity_meshes.get(entity) {
            upload_cpu_mesh(&mut meshes, mesh);
            commands.entity(entity).try_insert(NoFrustumCulling);
        }
    }
    warmup.frames_left = Some(PROP_WARMUP_FRAMES);
}

/// Despawning the root takes the instance with it.
fn end_prop_warmups(mut commands: Commands, mut warmups: Query<(Entity, &mut PropWarmup)>) {
    for (root, mut warmup) in &mut warmups {
        let Some(frames_left) = warmup.frames_left.as_mut() else {
            continue;
        };
        if *frames_left > 0 {
            *frames_left -= 1;
            continue;
        }
        commands.entity(root).despawn();
    }
}

#[cfg(test)]
mod tests {
    use bevy::{
        asset::RenderAssetUsages,
        pbr::{CascadeShadowConfig, Cascades, CascadesVisibleEntities},
        render::{mesh::PrimitiveTopology, primitives::CascadesFrusta, view::VisibilityClass},
    };

    use common::util::UtilsPlugin;

    use super::*;
    use crate::tests::{avatar_scenes_app, gltf_with_scene};

    /// An emote glb as a scene ships one: a prop mesh, a base mesh the prop hides, a directional
    /// light, an avatar clip. Loaded and held by an `AssetLoad`.
    fn preloaded_emote(app: &mut App, avatar_clip: &str) -> (Entity, Handle<Mesh>, Handle<Mesh>) {
        let mesh = |app: &mut App| {
            app.world_mut().resource_mut::<Assets<Mesh>>().add(
                Mesh::new(
                    PrimitiveTopology::TriangleList,
                    RenderAssetUsages::MAIN_WORLD,
                )
                .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, vec![[0.0f32; 3]; 3]),
            )
        };
        let prop_mesh = mesh(app);
        let base_mesh = mesh(app);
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
        scene.spawn((
            Name::new("Avatar_BaseMesh"),
            Mesh3d(base_mesh.clone()),
            ChildOf(armature),
        ));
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
        let mut app = App::new();
        app.add_plugins((PropWarmupPlugin, UtilsPlugin));
        let mut app = avatar_scenes_app(app);
        // the scene spawner fails an instance whose component types are not registered
        app.register_type::<Mesh3d>()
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

    #[test]
    fn a_prop_warming_up_goes_with_its_preload() {
        let mut app = app();
        let (preload, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();
        assert!(named(&mut app, "Glider").is_some());

        app.world_mut().despawn(preload);
        app.update();
        app.update();
        assert!(named(&mut app, "Glider").is_none());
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

        // never set up, so never counted down: an empty root, which draws nothing
        for _ in 0..PROP_WARMUP_FRAMES + 2 {
            app.update();
        }
        assert_eq!(warmups(&mut app).len(), 1);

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
    fn the_scene_spawner_forgets_a_copy_that_goes_with_its_preload() {
        let mut app = app();
        let (preload, _, _) = preloaded_emote(&mut app, "Glide_Avatar");
        app.update();
        app.update();
        let [(instance, _)] = warmups(&mut app)[..] else {
            panic!("one copy");
        };

        app.world_mut().despawn(preload);
        app.update();
        app.update();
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
}
