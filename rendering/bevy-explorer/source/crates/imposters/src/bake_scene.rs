// scenes are saved by entity id
// cache/imposters/scenes (/specs | /textures)

use std::{
    io::{Read, Write},
    path::PathBuf,
    time::Duration,
};

use bevy::{
    asset::AssetPath,
    diagnostic::FrameCount,
    ecs::system::SystemParam,
    gltf::Gltf,
    math::FloatOrd,
    platform::collections::HashMap,
    prelude::*,
    render::{primitives::Aabb, view::RenderLayers},
};
use boimp::{
    bake::{BakeState, ImposterBakeBundle, ImposterBakeCamera},
    GridMode, ImposterBakePlugin,
};
use common::{
    sets::SceneSets,
    structs::{AppConfig, CurrentRealm, DebugInfo, PrimaryUser, SceneImposterBake},
};
use dcl_imposter_tiles::scene_key;
use ipfs::{cache_heal::names_repairable_extension, ipfs_path::IpfsPath, IpfsAssetServer};
use scene_material::{BoundRegion, SceneBounds, SceneMaterial};

use scene_runner::{
    capture_assets::{AssetLoadFailures, AssetWait},
    initialize_scene::{
        CurrentImposterScene, LiveScenes, PointerResult, ScenePointers, PARCEL_SIZE,
    },
    renderer_context::RendererSceneContext,
    update_world::{
        gltf_container::{GltfAssetFailed, GltfDefinition, GltfHandle, GltfProcessed},
        material::{
            BaseMaterial, MeshMaterial3dLoading, PbMaterialComponent, PendingMaterial,
            RetryMaterial,
        },
        mesh_renderer::{MeshDefinition, PendingPrimitive, RetryMeshDefinition},
    },
};
use zip::{write::SimpleFileOptions, ZipWriter};

use crate::{
    imposter_spec::{
        floor_path, spec_path, texture_path, write_imposter, zip_path, BakedScene, ImposterSpec,
    },
    render::{
        BakingIngredients, ImposterSpecManager, ImposterState, RetryImposter, SceneImposter,
        SpecStateReady,
    },
    DclImposterPlugin,
};
pub struct DclImposterBakeScenePlugin;

const GRID_SIZE: u32 = 9;
const TILE_SIZE: u32 = 104;

pub const IMPOSTERCEPTION_LAYER: RenderLayers = RenderLayers::layer(5);

impl Plugin for DclImposterBakeScenePlugin {
    fn build(&self, app: &mut App) {
        // the landscape's tree impostors may have added it already
        if !app.is_plugin_added::<ImposterBakePlugin>() {
            app.add_plugins(ImposterBakePlugin);
        }
        app.init_resource::<ImposterBakeList>()
            .init_resource::<CurrentImposterImposter>()
            .init_resource::<FailedFiles>()
            .add_systems(
                Update,
                (
                    track_failed_files.run_if(|config: Res<AppConfig>| {
                        config.scene_imposter_bake != SceneImposterBake::Off
                    }),
                    make_scene_oven,
                    bake_scene_imposters,
                    bake_imposter_imposter,
                    check_bake_state,
                    pick_imposter_to_bake,
                    output_progress,
                )
                    .chain()
                    .in_set(SceneSets::PostInit),
            );
    }
}

#[derive(Component)]
pub struct ImposterOven {
    /// When the region being baked was started.
    start_tick: u32,
    /// A camera was made to bake before all it sees could be drawn. No later one waits: the wait is
    /// for asset uploads and pipelines, which the scene's cameras share, so it has been had.
    forced: bool,
    hash: String,
    unbaked_parcels: Vec<BoundRegion>,
    /// Parcels we've consumed from `unbaked_parcels` so far. Includes empties
    /// — the post-bake write loop iterates this so every parcel gets a
    /// per-parcel spec on disk (empty ones with `imposters: {}`), preventing
    /// the runtime from spinning forever on "spec not found → re-bake →
    /// still empty → re-bake".
    processed_parcels: Vec<IVec2>,
    baked_scene: BakedScene,
}

/// Makes `cam` bake without what it still waits for. Whether it was waiting: one that has its
/// picture and is only being read back has missed nothing.
fn force(cam: &mut ImposterBakeCamera) -> bool {
    cam.wait_for_render = false;
    cam.state == BakeState::Rendering
}

const SCENE_BAKE_TICK: u32 = 200;
// Additional scene ticks to wait after all textures first complete loading,
// to let scripts / animations / dynamic state settle before capturing.
const SCENE_BAKE_SETTLE_TICKS: u32 = 60;

#[derive(Default)]
struct SceneBakeWait {
    hash: String,
    saw_context: bool,
    wait: AssetWait,
    settle_tick: Option<u32>,
}

impl SceneBakeWait {
    fn active_hash<'a>(&mut self, current: &'a CurrentImposterScene) -> Option<&'a String> {
        match &current.0 {
            Some((PointerResult::Exists { hash, .. }, false)) => Some(hash),
            _ => {
                // A later bake may use the same hash. A script retry, in
                // contrast, keeps the current bake active throughout.
                *self = default();
                None
            }
        }
    }

    fn timed_out(&mut self, hash: &str, has_context: bool) -> bool {
        // A context exists before the main script loads. Retrying that script
        // replaces the entity, but only the first context starts the asset wait.
        if self.hash != hash || (has_context && !self.saw_context) {
            hash.clone_into(&mut self.hash);
            self.saw_context = has_context;
            self.wait = AssetWait::default();
            self.settle_tick = None;
        }
        self.wait.is_over()
    }
}

fn bake_regions(bounds: &[BoundRegion], pointers: &ScenePointers, hash: &str) -> Vec<BoundRegion> {
    let mut regions = Vec::new();
    for region in bounds {
        let min = region.parcel_min();
        let max = region.parcel_max();
        for x in min.x..=max.x {
            for y in min.y..=max.y {
                let parcel = IVec2::new(x, y);
                // Only the owner in the clipped pointer table can write the parcel's files.
                if matches!(pointers.get(parcel), Some(PointerResult::Exists { hash: owner, .. }) if owner == hash)
                {
                    regions.push(
                        BoundRegion::new(parcel, parcel, region.parcel_count)
                            .with_height(region.height),
                    );
                }
            }
        }
    }
    regions
}

fn make_scene_oven(
    current_imposter: Res<CurrentImposterScene>,
    mut commands: Commands,
    baking: Query<&ImposterOven>,
    mut scenes: Query<(&mut RendererSceneContext, &mut Transform)>,
    live_scenes: Res<LiveScenes>,
    tick: Res<FrameCount>,
    mut wait: Local<SceneBakeWait>,
    pointers: Res<ScenePointers>,
    assets: SceneAssets,
    failed: Res<FailedFiles>,
) {
    if !baking.is_empty() {
        return;
    }

    let Some(hash) = wait.active_hash(&current_imposter) else {
        return;
    };

    let scene = live_scenes.scenes.get(hash);
    let has_context = scene.is_some_and(|entity| scenes.contains(*entity));
    let timed_out = wait.timed_out(hash, has_context);

    if let Some(entity) = scene {
        let Ok((mut context, mut transform)) = scenes.get_mut(*entity) else {
            if timed_out {
                warn!("scene load failed, spawning dummy oven");
                // The same failed scene would otherwise consume a full timeout
                // for every parcel. The pointer table already applies the clip.
                let unbaked_parcels = pointers
                    .scene_parcels(hash)
                    .map(|parcel| BoundRegion::new(parcel, parcel, 1))
                    .collect();
                commands.spawn(ImposterOven {
                    start_tick: tick.0,
                    forced: false,
                    hash: hash.clone(),
                    unbaked_parcels,
                    processed_parcels: Vec::new(),
                    baked_scene: BakedScene {
                        crc: scene_key(hash),
                        degraded: true,
                        ..Default::default()
                    },
                });
            }
            return;
        };

        transform.translation.y = -2000.0;

        if context.tick_number < SCENE_BAKE_TICK && !context.broken() && !timed_out {
            return;
        }

        // wait for what is loading, whose meshes and materials aren't all in the world yet, and
        // for models that failed to load but may yet be repaired
        if !timed_out && (assets.loading(*entity) || failed.any_repairable(hash)) {
            return;
        }

        // A broken scene no longer ticks. Its assets can still load, but it cannot settle.
        if !timed_out && !context.broken() {
            let ready_at = *wait.settle_tick.get_or_insert(context.tick_number);
            if context.tick_number < ready_at.saturating_add(SCENE_BAKE_SETTLE_TICKS) {
                return;
            }
        }

        context.blocked.insert("imposter_baking");
        if context.in_flight() && !timed_out {
            return;
        }

        debug!("baking scene {:?}", hash);

        // disable animations and tweens
        for child in assets.children.iter_descendants(*entity) {
            if let Ok(mut commands) = commands.get_entity(child) {
                commands
                    .remove::<AnimationPlayer>()
                    .remove::<tween::Tween>();
            }
        }

        // spawn oven
        commands.spawn(ImposterOven {
            start_tick: tick.0,
            forced: false,
            hash: hash.clone(),
            unbaked_parcels: bake_regions(&context.bounds, &pointers, hash),
            processed_parcels: Vec::new(),
            baked_scene: BakedScene {
                crc: scene_key(hash),
                degraded: context.broken()
                    || timed_out
                    || failed.any(hash)
                    || assets.has_fallback(*entity),
                ..Default::default()
            },
        });
    }
}

/// A model of a scene: whether it is one, what it became, its asset and whether that failed.
type ModelState = (
    Has<GltfDefinition>,
    Option<&'static GltfProcessed>,
    Option<&'static GltfHandle>,
    Has<GltfAssetFailed>,
);

/// A file that failed to load and has not loaded since.
struct FailedFile {
    /// The hash of the scene it is of.
    scene: String,
    /// `image_processing` may decode it and load it again.
    repairable: bool,
}

/// The scenes' files that failed to load: a bake lacks them, so its scene is marked degraded, as
/// the satellite capture marks a failed image or model.
#[derive(Resource, Default)]
struct FailedFiles(HashMap<AssetPath<'static>, FailedFile>);

impl FailedFiles {
    fn any(&self, scene: &str) -> bool {
        self.0.values().any(|file| file.scene == scene)
    }

    fn any_repairable(&self, scene: &str) -> bool {
        self.0
            .values()
            .any(|file| file.repairable && file.scene == scene)
    }
}

fn track_failed_files(
    mut failures: AssetLoadFailures,
    mut images: EventReader<AssetEvent<Image>>,
    mut gltfs: EventReader<AssetEvent<Gltf>>,
    mut failed: ResMut<FailedFiles>,
    current: Res<CurrentImposterScene>,
    asset_server: Res<AssetServer>,
) {
    for failure in failures.read() {
        let Ok(Some(path)) = IpfsPath::new_from_path(failure.path.path()) else {
            continue;
        };
        // an image a scene names by url is not known by its scene: it is the one being baked's
        let scene = match (path.scene_hash(), &current.0) {
            (Some(scene), _) => scene.to_owned(),
            (None, Some((PointerResult::Exists { hash, .. }, _))) => hash.clone(),
            _ => continue,
        };
        let repairable = names_repairable_extension(&failure.error.to_string());
        failed
            .0
            .insert(failure.path, FailedFile { scene, repairable });
    }

    if failed.0.is_empty() {
        images.clear();
        gltfs.clear();
        return;
    }
    let images = images.read().filter_map(|event| match event {
        AssetEvent::Added { id } | AssetEvent::Modified { id } => Some(id.untyped()),
        _ => None,
    });
    let gltfs = gltfs.read().filter_map(|event| match event {
        AssetEvent::Added { id } | AssetEvent::Modified { id } => Some(id.untyped()),
        _ => None,
    });
    for id in images.chain(gltfs) {
        if let Some(path) = asset_server.get_path(id) {
            failed.0.remove(&path.into_owned());
        }
    }
}

/// The textures a bake waits for.
fn textures(mat: &SceneMaterial) -> impl Iterator<Item = &Handle<Image>> {
    [
        &mat.base.base_color_texture,
        &mat.base.normal_map_texture,
        &mat.base.metallic_roughness_texture,
        &mat.base.emissive_texture,
        &mat.extension.alpha_texture,
    ]
    .into_iter()
    .flatten()
}

/// A material that is not made yet: what it asks for, and the glTF material it is based on.
type MaterialWaiting = (&'static PbMaterialComponent, Option<&'static BaseMaterial>);

/// The state of what a scene's entities draw.
#[derive(SystemParam)]
struct SceneAssets<'w, 's> {
    children: Query<'w, 's, &'static Children>,
    models: Query<'w, 's, ModelState>,
    /// A mesh not made yet (its glTF loads, or it waits its turn), or a material not on its
    /// mesh yet because a texture of it loads.
    waiting: Query<
        'w,
        's,
        (),
        Or<(
            With<PendingPrimitive>,
            // the marker outlives a `MeshRenderer` removed meanwhile
            (With<RetryMeshDefinition>, With<MeshDefinition>),
            With<MeshMaterial3dLoading>,
        )>,
    >,
    materials_waiting:
        Query<'w, 's, MaterialWaiting, Or<(With<PendingMaterial>, With<RetryMaterial>)>>,
    mat_handles: Query<'w, 's, &'static MeshMaterial3d<SceneMaterial>>,
    materials: Res<'w, Assets<SceneMaterial>>,
    asset_server: Res<'w, AssetServer>,
}

impl SceneAssets<'_, '_> {
    /// Whether an asset of `scene` is loading, or has loaded and is not all in the world yet: a
    /// `GltfDefinition` is, until it has a `GltfProcessed`, and again once a failed one is
    /// repaired.
    fn loading(&self, scene: Entity) -> bool {
        self.children.iter_descendants(scene).any(|child| {
            self.waiting.contains(child)
                || match self.models.get(child) {
                    Ok((true, None, ..)) => true,
                    Ok((true, _, Some(handle), true)) => {
                        !self.asset_server.load_state(handle.id()).is_failed()
                    }
                    _ => false,
                }
                // one waiting for its glTF, not for a video, which may never play here
                || self.materials_waiting.get(child).is_ok_and(|(mat, base)| {
                    mat.0.gltf.as_ref().is_some_and(|gltf| {
                        !base.is_some_and(|b| b.gltf == gltf.gltf_src && b.name == gltf.name)
                    })
                })
                // `NotLoaded` is an image made here (a UI canvas, a video), not one to wait for
                || self.any_texture_loads(child)
        })
    }

    // A repaired container can use the file again while another draw still
    // has the material built without it. Check the actual draws once at capture.
    fn has_fallback(&self, scene: Entity) -> bool {
        self.children.iter_descendants(scene).any(|child| {
            self.material(child)
                .is_some_and(|mat| mat.extension.missing_source)
        })
    }

    fn material(&self, entity: Entity) -> Option<&SceneMaterial> {
        self.mat_handles
            .get(entity)
            .ok()
            .and_then(|h_mat| self.materials.get(h_mat.id()))
    }

    fn any_texture_loads(&self, entity: Entity) -> bool {
        self.material(entity).is_some_and(|mat| {
            textures(mat).any(|h| self.asset_server.load_state(h.id()).is_loading())
        })
    }
}

fn bake_scene_imposters(
    mut commands: Commands,
    mut current_imposter: ResMut<CurrentImposterScene>,
    mut baking: Query<(Entity, &mut ImposterOven)>,
    mut all_baking_cams: Query<(Entity, &mut ImposterBakeCamera)>,
    mut live_scenes: ResMut<LiveScenes>,
    ipfas: IpfsAssetServer,
    current_realm: Res<CurrentRealm>,
    tick: Res<FrameCount>,
    children: Query<&Children>,
    meshes: Query<(&GlobalTransform, &Aabb, &Visibility), With<Mesh3d>>,
    bound_materials: Query<&MeshMaterial3d<SceneMaterial>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
    config: Res<AppConfig>,
    plugin: Res<DclImposterPlugin>,
) {
    let realm = &current_realm.about_url;
    if let Ok((baking_ent, mut oven)) = baking.single_mut() {
        let current_scene_ent = {
            let Some(entity) = live_scenes.scenes.get(&oven.hash) else {
                return;
            };
            *entity
        };

        let any_baking_cams = !all_baking_cams.is_empty();
        let all_cams_finished = all_baking_cams
            .iter()
            .all(|(_, cam)| cam.state == BakeState::Finished);

        if !any_baking_cams {
            let Some(region) = oven.unbaked_parcels.pop() else {
                debug!("no regions left");
                // Mip-0 layout: one parcel-keyed spec per parcel under
                // the local realm cache, sharing the scene's key. We iterate
                // every parcel we *processed* (not just those that ended up
                // in `baked_scene.imposters`) so empty parcels also get a
                // spec on disk. Without those, an empty parcel's runtime
                // load fails (PendingRemote → 404 → Missing) and
                // `pick_imposter_to_bake` re-queues the same scene every
                // frame — infinite re-bake.
                let scene_crc = oven.baked_scene.crc;
                for parcel in &oven.processed_parcels {
                    let imposter_spec = oven.baked_scene.imposters.get(parcel).copied();
                    let single = BakedScene {
                        imposters: imposter_spec
                            .map(|s| HashMap::from_iter([(*parcel, s)]))
                            .unwrap_or_default(),
                        crc: scene_crc,
                        degraded: oven.baked_scene.degraded,
                        ..Default::default()
                    };
                    write_imposter(ipfas.ipfs_cache_path(), realm, *parcel, 0, &single);
                    if let Some(output_path) = plugin.zip_output.clone() {
                        save_and_zip_callback::<()>(
                            |_| {},
                            spec_path(ipfas.ipfs_cache_path(), realm, *parcel, 0),
                            output_path,
                            *parcel,
                            0,
                            Some(scene_crc),
                        )(());
                    }
                }

                // delete the scene since we messed with it a lot to get it stable
                commands.entity(current_scene_ent).despawn();
                live_scenes.scenes.remove(&oven.hash);

                current_imposter.0.as_mut().unwrap().1 = true;
                commands.entity(baking_ent).despawn();
                return;
            };

            debug!("baking region: {:?}", region);
            oven.start_tick = tick.0;
            oven.processed_parcels.push(region.parcel_min());

            // region bounds
            let rmin = region.world_min();
            let rmax = region.world_max();

            // content bounds
            let mut points = Vec::default();
            for (gt, aabb, vis) in children
                .iter_descendants(current_scene_ent)
                .filter_map(|e| meshes.get(e).ok())
            {
                if matches!(vis, Visibility::Hidden) {
                    continue;
                };
                let corners = [
                    Vec3::new(-1.0, -1.0, -1.0),
                    Vec3::new(-1.0, -1.0, 1.0),
                    Vec3::new(-1.0, 1.0, -1.0),
                    Vec3::new(-1.0, 1.0, 1.0),
                    Vec3::new(1.0, -1.0, -1.0),
                    Vec3::new(1.0, -1.0, 1.0),
                    Vec3::new(1.0, 1.0, -1.0),
                    Vec3::new(1.0, 1.0, 1.0),
                ];
                let new_points = corners
                    .iter()
                    .map(|c| {
                        gt.transform_point(
                            Vec3::from(aabb.center) + (Vec3::from(aabb.half_extents) * *c),
                        ) + Vec3::Y
                    })
                    .collect::<Vec<_>>();

                // skip low things (max y < 1)
                // skip flat things that won't get rendered
                // skip things that don't intersect our rendered region
                let min = new_points.iter().fold(Vec3::MAX, |m, p| m.min(*p));
                let max = new_points.iter().fold(Vec3::MIN, |m, p| m.max(*p));
                let intersects = (max + Vec3::Y * 2000.0).cmpge(rmin).all()
                    && (min + Vec3::Y * 2000.0).cmple(rmax).all();
                if max.y > -1999.0 /* && max.y > min.y */ && intersects {
                    points.extend(new_points);
                }
            }

            // skip empty
            if points.is_empty() {
                warn!("skipping empty bake");
                // oven.baked_scene.imposters.insert(region.parcel_min(), None);
            } else {
                let mut content_aabb = Aabb::enclosing(points).unwrap();
                content_aabb.center.y += 2000.0;
                let clamped_min: Vec3 = rmin.max(content_aabb.min().into());
                let clamped_max: Vec3 = rmax.min(content_aabb.max().into());
                // Pull the bottom down to the world floor (y=0) so the
                // display cube rests on the ground. The "skip low things"
                // filter raises `content_aabb.min.y` above 0 for any scene
                // whose lowest meaningful content sits above it; without
                // this the imposter floats. Stay clamped to `rmin.y` for
                // safety. The extra V-range bakes mostly empty and is
                // covered at display by the floor imposter quad.
                let extended_min = Vec3::new(
                    clamped_min.x,
                    clamped_min.y.min(0.0).max(rmin.y),
                    clamped_min.z,
                );
                let aabb = Aabb::from_min_max(extended_min, clamped_max);
                let center = Vec3::from(aabb.center);
                let radius = aabb.half_extents.length();

                // Update materials' SceneBound to allow content past the
                // parcel boundary by the maximum parallax shift this
                // imposter will need at render time. The shift is bounded
                // by `2 × radius × tan(half_inter_tile_angle)` — a function
                // of both the imposter's radius (= bake-camera half-frustum)
                // and the grid resolution. Scaling per-imposter saves bake
                // size on short / flat content (e.g. ground patches at
                // radius ~8m want < 1m of tolerance) while still giving the
                // worst case (radius ~34m for tall cubes) the ~3m it needs.
                // Floored at 1m to match the live-render tolerance baseline
                // and avoid sub-pixel rounding artefacts.
                let half_inter_tile = std::f32::consts::FRAC_PI_2 / GRID_SIZE as f32;
                let bound_tolerance = (2.0 * radius * half_inter_tile.tan()).max(1.0);
                for h_mat in children
                    .iter_descendants(current_scene_ent)
                    .filter_map(|c| bound_materials.get(c).ok())
                {
                    let Some(mat) = materials.get_mut(h_mat) else {
                        continue;
                    };
                    mat.extension
                        .rebind(&SceneBounds::rect(&region), bound_tolerance);
                }

                debug!("region: {rmin}-{rmax}, snap: {}-{}", aabb.min(), aabb.max());
                let tile_size = (TILE_SIZE as f32
                    * aabb.half_extents.xz().length().max(aabb.half_extents.y)
                    / 16.0)
                    .clamp(2.0, TILE_SIZE as f32 * 2.0) as u32;
                debug!("tile size: {tile_size}");

                let max_tiles_per_frame = ((GRID_SIZE * GRID_SIZE) as f32
                    * config.scene_imposter_bake.as_mult())
                .ceil() as usize;

                let mut camera = ImposterBakeCamera {
                    radius,
                    grid_size: GRID_SIZE,
                    tile_size,
                    grid_mode: GridMode::Hemispherical,
                    max_tiles_per_frame,
                    ..Default::default()
                };

                let path = texture_path(ipfas.ipfs_cache_path(), realm, region.parcel_min(), 0);
                let _ = std::fs::create_dir_all(path.parent().unwrap());
                let save_asset_callback = make_save_callback(&camera, &path);

                if let Some(output_path) = plugin.zip_output.clone() {
                    camera.set_callback(save_and_zip_callback(
                        save_asset_callback,
                        path,
                        output_path,
                        region.parcel_min(),
                        0,
                        Some(oven.baked_scene.crc),
                    ));
                } else {
                    camera.set_callback(save_asset_callback);
                }

                commands.spawn(ImposterBakeBundle {
                    camera,
                    transform: Transform::from_translation(center + Vec3::Y * -2000.0),
                    ..Default::default()
                });

                oven.baked_scene.imposters.insert(
                    region.parcel_min(),
                    ImposterSpec {
                        scale: radius,
                        region_min: aabb.min().into(),
                        region_max: aabb.max().into(),
                        overhang: bound_tolerance,
                    },
                );
            }

            // always generate top-down
            let tile_mid = (rmin + rmax) * 0.5;
            let mut top_down = ImposterBakeCamera {
                grid_size: 1,
                radius: (rmax - rmin).xz().max_element() * 0.5 + 1.0,
                tile_size: ((rmax - rmin).xz().max_element() as u32 + 2) * 4,
                order: -98,
                manual_camera_transforms: Some(vec![Transform::from_translation(Vec3::new(
                    tile_mid.x,
                    -2000.0 + 2.0,
                    tile_mid.z,
                ))
                .looking_at(Vec3::new(tile_mid.x, -2000.0, tile_mid.z), Vec3::NEG_Z)
                .into()]),
                ..Default::default()
            };

            let path = floor_path(ipfas.ipfs_cache_path(), realm, region.parcel_min(), 0);
            let save_asset_callback = make_save_callback(&top_down, &path);

            if let Some(output_path) = plugin.zip_output.clone() {
                top_down.set_callback(save_and_zip_callback(
                    save_asset_callback,
                    path,
                    output_path,
                    region.parcel_min(),
                    0,
                    Some(oven.baked_scene.crc),
                ));
            } else {
                top_down.set_callback(save_asset_callback);
            }

            commands.spawn(ImposterBakeBundle {
                transform: Transform::from_translation(Vec3::new(tile_mid.x, -2000.0, tile_mid.z)),
                camera: top_down,
                ..Default::default()
            });
        } else {
            if tick.0.is_multiple_of(200) {
                debug!("waiting for bake ...");
            }

            // force failed
            if oven.forced || oven.start_tick + 200 < tick.0 {
                for (_, mut cam) in all_baking_cams.iter_mut() {
                    if cam.wait_for_render {
                        debug!("forcing failed bake ...");
                        if force(&mut cam) {
                            oven.forced = true;
                            oven.baked_scene.degraded = true;
                        }
                    }
                }
            }

            // despawn on complete
            if all_cams_finished {
                debug!("finished baking");

                for (cam_ent, _) in all_baking_cams.iter() {
                    commands.entity(cam_ent).despawn();
                }
            }
        }
    }
}

/// V3-format gating. Returns `Some(threshold)` if the V3 on-disk imposter
/// format should be emitted (the default — V3 is ON). Set `BOIMP_V1=1` to
/// fall back to the legacy callback (the cache won't be readable by current
/// runtimes that expect V3). `BOIMP_V2_THRESHOLD` overrides the default
/// threshold of 10 on the 0-255 RGB-RMSE scale.
fn v2_threshold() -> Option<f32> {
    if std::env::var("BOIMP_V1").is_ok() {
        return None;
    }
    if let Ok(s) = std::env::var("BOIMP_V2_THRESHOLD") {
        return s.parse::<f32>().ok();
    }
    Some(10.0)
}

type SaveCallback = Box<dyn FnOnce(bevy::prelude::Image) + Send + Sync + 'static>;

fn make_save_callback(cam: &ImposterBakeCamera, path: &std::path::Path) -> SaveCallback {
    match v2_threshold() {
        Some(t) => Box::new(cam.save_asset_callback_v2(path, true, t)),
        None => Box::new(cam.save_asset_callback(path, true, true)),
    }
}

fn save_and_zip_callback<T>(
    save_asset_callback: impl FnOnce(T) + Send + Sync + 'static,
    path: PathBuf,
    zip: PathBuf,
    parcel: IVec2,
    level: usize,
    crc: Option<u128>,
) -> impl FnOnce(T) + Send + Sync + 'static {
    move |arg: T| {
        save_asset_callback(arg);

        let output_path = zip_path(Some(&zip), parcel, level, crc);
        let target_file = path.file_name().unwrap().to_string_lossy().into_owned();

        // create folder if required
        std::fs::create_dir_all(output_path.parent().unwrap()).unwrap();

        // lock
        let touch = output_path.clone().with_extension("touch");
        while std::fs::File::create_new(&touch).is_err() {
            // wait
            std::thread::sleep(Duration::ZERO);
        }

        // move and read prev version
        let mut old_path = output_path.clone();
        old_path.set_extension(".old");
        let prev_archive = if std::fs::exists(&output_path).unwrap() {
            std::fs::rename(&output_path, &old_path).unwrap();
            let old_file = std::fs::File::open(&old_path).unwrap();
            Some(zip::ZipArchive::new(old_file).unwrap())
        } else {
            None
        };

        // create new
        let output = std::fs::File::create_new(&output_path).unwrap();
        let mut archive = ZipWriter::new(output);

        // copy contents (except current file)
        if let Some(mut prev_archive) = prev_archive {
            let file_names = prev_archive
                .file_names()
                .map(|name| name.map(|name| name.into_owned()))
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            for file in file_names {
                if file != target_file {
                    archive
                        .raw_copy_file(prev_archive.by_name(&file).unwrap())
                        .unwrap();
                }
            }

            // delete prev
            std::fs::remove_file(&old_path).unwrap();
        }

        // write
        let mut file = std::fs::File::open(&path).unwrap();
        let mut data = Vec::default();
        file.read_to_end(&mut data).unwrap();
        archive
            .start_file(
                &target_file,
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
            )
            .unwrap();
        archive.write_all(&data).unwrap();
        archive.finish().unwrap();
        debug!("added {target_file} to {output_path:?}");

        // unlock
        std::fs::remove_file(touch).unwrap();
    }
}

fn bake_imposter_imposter(
    mut commands: Commands,
    mut current_imposter: ResMut<CurrentImposterImposter>,
    mut all_baking_cams: Query<(Entity, &mut ImposterBakeCamera)>,
    mut baking: Local<Option<(u32, BakedScene)>>,
    ipfas: IpfsAssetServer,
    current_realm: Res<CurrentRealm>,
    tick: Res<FrameCount>,
    config: Res<AppConfig>,
    plugin: Res<DclImposterPlugin>,
    mut manager: ImposterSpecManager,
) {
    if baking.is_some() {
        let all_cams_finished = all_baking_cams
            .iter()
            .all(|(_, cam)| cam.state == BakeState::Finished);

        if all_cams_finished {
            let (_, baking) = baking.take().unwrap();
            debug!("all cams done");
            let Some(CurrentImposterImposterDetail { parcel, level, .. }) = current_imposter.0
            else {
                return;
            };

            for (ent, _) in all_baking_cams.iter() {
                if let Ok(mut commands) = commands.get_entity(ent) {
                    commands.despawn();
                }
            }

            write_imposter(
                ipfas.ipfs_cache_path(),
                &current_realm.about_url,
                parcel,
                level,
                &baking,
            );
            if let Some(output_path) = plugin.zip_output.clone() {
                save_and_zip_callback::<()>(
                    |_| {},
                    spec_path(
                        ipfas.ipfs_cache_path(),
                        &current_realm.about_url,
                        parcel,
                        level,
                    ),
                    output_path,
                    parcel,
                    level,
                    Some(baking.crc),
                )(());
            }
            current_imposter.0.as_mut().unwrap().complete = true;
        } else if let Some((start_tick, baking)) = baking.as_mut() {
            if tick.0 > *start_tick + 100 {
                for (_, mut cam) in all_baking_cams.iter_mut() {
                    if cam.wait_for_render {
                        debug!("forcing failed imposter bake ...");
                        baking.degraded |= force(&mut cam);
                    }
                }
            }
        }

        return;
    }

    if let Some(CurrentImposterImposterDetail {
        parcel,
        level,
        complete: false,
        crc,
    }) = current_imposter.0.as_ref()
    {
        debug!("baking mip: {:?}-{}", parcel, level);
        let size = 1 << level;
        let next_size = 1 << (level - 1);
        let mut baked_scene = BakedScene {
            crc: *crc,
            ..Default::default()
        };

        let mut min = Vec3::MAX;
        let mut max = Vec3::MIN;
        // The bake camera includes each child's overhang as frustum padding.
        // This is a fixed world-space allowance inherited from level-0 content.
        let mut emin = Vec3::MAX;
        let mut emax = Vec3::MIN;
        let mut max_child_overhang = 0.0f32;
        let mut child_states: Vec<(IVec2, &'static str)> = Vec::new();
        for offset in [IVec2::ZERO, IVec2::X, IVec2::Y, IVec2::ONE] {
            let key = (*parcel + offset * next_size, level - 1, true);
            let spec_state = manager.get_spec(
                &SceneImposter {
                    parcel: key.0,
                    level: key.1,
                    as_ingredient: false,
                },
                1.0,
            );
            if let crate::render::ImposterSpecState::Ready(child) = &spec_state {
                baked_scene.degraded |= child.degraded;
            }
            match spec_state {
                crate::render::ImposterSpecState::Ready(SpecStateReady {
                    imposter_data: Some((imposter_spec, _)),
                    ..
                }) => {
                    min = min.min(imposter_spec.region_min);
                    max = max.max(imposter_spec.region_max);
                    max_child_overhang = max_child_overhang.max(imposter_spec.overhang);
                    let push = Vec3::splat(imposter_spec.overhang);
                    emin = emin.min(imposter_spec.region_min - push);
                    emax = emax.max(imposter_spec.region_max + push);
                    child_states.push((key.0, "Ready(data)"));
                }
                crate::render::ImposterSpecState::Pending => panic!(),
                crate::render::ImposterSpecState::Ready(_) => {
                    child_states.push((key.0, "Ready(no-data)"));
                    continue;
                }
                crate::render::ImposterSpecState::Missing => {
                    child_states.push((key.0, "Missing"));
                    continue;
                }
            }
        }

        // skip empty
        if min.cmpgt(max).any() {
            warn!(
                "skipping empty imposterception bake at {parcel:?} level {level}, children: {child_states:?}"
            );
            // oven.baked_scene.imposters.insert(region.parcel_min(), None);
        } else {
            let aabb = Aabb::from_min_max(min, max);
            let center = Vec3::from(aabb.center);
            // Radius reaches the furthest pushed-out corner from the (tight)
            // content centre, so the camera frustum captures the overhang.
            let radius_tight = aabb.half_extents.length();
            let radius = (emax - center).max(center - emin).length();

            // Scale tile resolution by the radius inflation so the block content
            // keeps the pixel density it would have without the overhang
            // headroom — the extra pixels cover the (mostly empty) overhang
            // margin. Otherwise the headroom silently lowers mip resolution.
            let tile_size = ((TILE_SIZE / size) as f32
                * aabb.half_extents.xz().length().max(aabb.half_extents.y)
                / 16.0
                * (radius / radius_tight.max(1e-4)))
            .clamp(2.0, 512.0) as u32;
            debug!("tile size: {tile_size}");

            let max_tiles_per_frame = ((GRID_SIZE * GRID_SIZE) as f32
                * config.scene_imposter_bake.as_mult())
            .ceil() as usize;

            let mut camera = ImposterBakeCamera {
                radius,
                grid_size: GRID_SIZE,
                tile_size,
                grid_mode: GridMode::Hemispherical,
                max_tiles_per_frame,
                multisample: 8,
                ..Default::default()
            };

            let path = texture_path(
                ipfas.ipfs_cache_path(),
                &current_realm.about_url,
                *parcel,
                *level,
            );
            let _ = std::fs::create_dir_all(path.parent().unwrap());
            let save_asset_callback = make_save_callback(&camera, &path);

            if let Some(output_path) = plugin.zip_output.clone() {
                camera.set_callback(save_and_zip_callback(
                    save_asset_callback,
                    path,
                    output_path,
                    *parcel,
                    *level,
                    Some(*crc),
                ));
            } else {
                camera.set_callback(save_asset_callback);
            }

            commands.spawn((
                ImposterBakeBundle {
                    camera,
                    transform: Transform::from_translation(center),
                    ..Default::default()
                },
                IMPOSTERCEPTION_LAYER,
            ));

            baked_scene.imposters.insert(
                *parcel,
                ImposterSpec {
                    scale: radius,
                    region_min: aabb.min().into(),
                    region_max: aabb.max().into(),
                    overhang: max_child_overhang,
                },
            );
        }

        // generate top-down unless crc == 0
        if *crc != 0 {
            let mid = (*parcel * IVec2::new(1, -1) * 16).as_vec2()
                + Vec2::new(size as f32, -(size as f32)) * 16.0 * 0.5;
            let mut top_down = ImposterBakeCamera {
                grid_size: 1,
                radius: (size as f32) * PARCEL_SIZE * 0.5 + size as f32,
                tile_size: (16 + 2) * 4,
                order: -98,
                multisample: 1,
                manual_camera_transforms: Some(vec![Transform::from_translation(Vec3::new(
                    mid.x, 2.0, mid.y,
                ))
                .looking_at(Vec3::new(mid.x, 0.0, mid.y), Vec3::NEG_Z)
                .into()]),
                ..Default::default()
            };

            let path = floor_path(
                ipfas.ipfs_cache_path(),
                &current_realm.about_url,
                *parcel,
                *level,
            );
            let save_asset_callback = make_save_callback(&top_down, &path);

            if let Some(output_path) = plugin.zip_output.clone() {
                top_down.set_callback(save_and_zip_callback(
                    save_asset_callback,
                    path,
                    output_path,
                    *parcel,
                    *level,
                    Some(*crc),
                ));
            } else {
                top_down.set_callback(save_asset_callback);
            }

            commands.spawn((
                ImposterBakeBundle {
                    transform: Transform::from_translation(Vec3::new(mid.x, 0.0, mid.y)),
                    camera: top_down,
                    ..Default::default()
                },
                IMPOSTERCEPTION_LAYER,
            ));
        }

        *baking = Some((tick.0, baked_scene));
    }
}

#[derive(Debug)]
pub enum ImposterToBake {
    Scene(IVec2, PointerResult),
    Mip(IVec2, usize),
}

#[derive(Resource, Default, Debug)]
pub struct ImposterBakeList(Vec<ImposterToBake>);

impl ImposterBakeList {
    /// Whether no bake is in progress.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

fn pick_imposter_to_bake(
    q: Query<&SceneImposter, (Without<RetryImposter>, Without<Children>)>,
    focus: Query<&GlobalTransform, With<PrimaryUser>>,
    mut scene_pointers: ResMut<ScenePointers>,
    live_scenes: Res<LiveScenes>,
    mut baking: ResMut<ImposterBakeList>,
    current_realm: Res<CurrentRealm>,
    config: Res<AppConfig>,
    plugin: Res<DclImposterPlugin>,
) {
    if config.scene_imposter_bake == SceneImposterBake::Off {
        return;
    }

    if current_realm.is_changed() {
        baking.0.clear();
        return;
    }

    if current_realm.address.is_empty() {
        return;
    }

    if !baking.0.is_empty() {
        return;
    }

    let focus = focus
        .single()
        .map(|gt| gt.translation())
        .unwrap_or_default();

    let mut missing = q
        .iter()
        // an ingredient is left over from the bake that just ended, and is baked already
        .filter(|imposter| !imposter.as_ingredient)
        .map(|imposter| {
            let midpoint = (imposter.parcel.as_vec2() + ((1 << imposter.level) as f32) * 0.5)
                * Vec2::new(1.0, -1.0)
                * PARCEL_SIZE;
            ((midpoint - focus.xz()).length_squared(), imposter)
        })
        .filter(|(_, imposter)| {
            imposter.level > 0 || {
                let Some(PointerResult::Exists { hash, .. }) = scene_pointers.get(imposter.parcel)
                else {
                    return false;
                };
                let is_live = live_scenes.scenes.contains_key(hash);
                !is_live
            }
        })
        .collect::<Vec<_>>();

    missing.sort_by_key(|(dist, ..)| FloatOrd(*dist));

    'imposter: for (_, imposter) in missing.into_iter() {
        if imposter.level == 0 {
            if let Some(pointer) = scene_pointers.get(imposter.parcel).cloned() {
                if matches!(pointer, PointerResult::Exists { .. }) {
                    info!("baking picked {imposter:?}");
                    baking
                        .0
                        .push(ImposterToBake::Scene(imposter.parcel, pointer));
                    break;
                }
            }
        } else {
            // skip empty regions: nothing to bake and get_spec resolves these
            // to Ready(empty) without a baked file, so picking them would
            // loop forever (the entity never gains children).
            if scene_pointers.crc(imposter.parcel, imposter.level) == Some(0) {
                continue 'imposter;
            }

            // check all scenes in the parcel
            let size = 1 << imposter.level;
            for x in imposter.parcel.x..imposter.parcel.x + size {
                for y in imposter.parcel.y..imposter.parcel.y + size {
                    if let Some(PointerResult::Exists { hash, .. }) =
                        scene_pointers.get(IVec2::new(x, y))
                    {
                        if live_scenes.scenes.get(hash).is_some() {
                            // skip due to live scene
                            continue 'imposter;
                        }
                    }
                }
            }

            info!("baking picked {imposter:?}");
            baking
                .0
                .push(ImposterToBake::Mip(imposter.parcel, imposter.level));

            // delete prev zip if exists
            if let Some(output_path) = plugin.zip_output.clone() {
                let path = zip_path(
                    Some(&output_path),
                    imposter.parcel,
                    imposter.level,
                    scene_pointers.crc(imposter.parcel, imposter.level),
                );
                let _ = std::fs::remove_file(path);
            }

            break;
        }
    }
}

#[derive(Resource, Default, Debug)]
pub struct CurrentImposterImposter(Option<CurrentImposterImposterDetail>);

#[derive(Debug)]
pub struct CurrentImposterImposterDetail {
    parcel: IVec2,
    level: usize,
    complete: bool,
    crc: u128,
}

fn check_bake_state(
    missing: Query<(Entity, &SceneImposter), (Without<RetryImposter>, Without<Children>)>,
    mut baking: ResMut<ImposterBakeList>,
    mut current_imposter_scene: ResMut<CurrentImposterScene>,
    mut current_imposter_imposter: ResMut<CurrentImposterImposter>,
    mut ingredients: ResMut<BakingIngredients>,
    mut manager: ImposterSpecManager,
    mut debug_info: ResMut<DebugInfo>,
) {
    if !baking.0.is_empty() {
        debug_info.info.insert(
            "Imposter Generation",
            format!(
                "{:?}",
                baking
                    .0
                    .iter()
                    .map(|p| format!("{p:?}"))
                    .collect::<Vec<_>>()
                    .join(" ")
            ),
        );
    } else {
        debug_info.info.remove("Imposter Generation");
    }

    ingredients.0.clear();

    if let Some(imposter) = baking.0.last() {
        debug!("bake: {:?}", imposter);
        match imposter {
            ImposterToBake::Scene(parcel, pointer_result) => {
                if current_imposter_scene
                    .0
                    .as_ref()
                    .is_some_and(|(_, done)| *done)
                {
                    // done
                    info!("scene done!");
                    current_imposter_scene.0 = None;
                    let PointerResult::Exists { hash, .. } = pointer_result else {
                        panic!()
                    };
                    // The scene-level bake wrote per-parcel mip-0 specs under
                    // the local realm cache for the scene's *whole* footprint
                    // (including empties), not just the representative
                    // `parcel` we picked. Drop the cached level-0 resolution
                    // for all of them so the next get_spec re-reads each
                    // freshly-written spec from disk — clearing only `parcel`
                    // would leave the siblings stuck on their pre-bake
                    // `Missing` and render as holes.
                    manager.clear_scene_mips(hash, missing);
                    baking.0.pop();
                } else {
                    // don't need to check for constituents, just go
                    debug!("scene running!");
                    if current_imposter_scene.0.is_none() {
                        current_imposter_scene.0 = Some((pointer_result.clone(), false));
                    }
                    // Keep the tile out of the picker until its new spec can be read.
                    ingredients.0.push((*parcel, 0));
                }
            }
            ImposterToBake::Mip(parcel, level) => {
                if current_imposter_imposter
                    .0
                    .as_ref()
                    .is_some_and(|detail| detail.complete)
                {
                    info!("mip done!");
                    let crc = manager.pointers.crc(parcel, *level).unwrap();
                    manager.clear_mip(*parcel, *level, crc);
                    current_imposter_imposter.0 = None;
                    // only this mip: a mip it was baked for goes on with its other children
                    baking.0.pop();
                    return;
                }

                let next_size = 1 << (level - 1);
                let min = (manager.pointers.min() >> (level - 1) as u32) << (level - 1) as u32;
                let max = (manager.pointers.max() >> (level - 1) as u32) << (level - 1) as u32;

                if ingredients.0.last() != Some(&(*parcel, *level)) {
                    for offset in [IVec2::ZERO, IVec2::X, IVec2::Y, IVec2::ONE] {
                        let key = (*parcel + offset * next_size, level - 1);
                        if key.0.clamp(min, max) != key.0 {
                            continue;
                        }
                        ingredients.0.push(key);
                    }
                    ingredients.0.push((*parcel, *level));
                }

                let mut any_pending = false;
                for offset in [IVec2::ZERO, IVec2::X, IVec2::Y, IVec2::ONE] {
                    let key = (*parcel + offset * next_size, level - 1);
                    let mut pointer = None;
                    if *level == 1 {
                        match manager.pointers.get(key.0) {
                            Some(p @ PointerResult::Exists { .. }) => pointer = Some(p.clone()),
                            Some(PointerResult::Nothing) => continue,
                            None => {
                                error!("missing scene pointer for {}, bailing", &key.0);
                                ingredients.0.clear();
                                baking.0.clear();
                                return;
                            }
                        }
                    } else if key.0.clamp(min, max) != key.0 {
                        continue;
                    }

                    match manager.get_imposter(
                        &SceneImposter {
                            parcel: key.0,
                            level: key.1,
                            as_ingredient: true,
                        },
                        None,
                    ) {
                        ImposterState::Ready(..) => (),
                        ImposterState::Missing => {
                            if *level == 1 {
                                baking
                                    .0
                                    .push(ImposterToBake::Scene(key.0, pointer.unwrap()));
                            } else {
                                baking.0.push(ImposterToBake::Mip(key.0, key.1));
                            }
                            return;
                        }
                        other => {
                            debug!("waiting for pending {key:?} ({other:?})");
                            any_pending = true;
                        }
                    }
                }

                if any_pending {
                    return;
                }

                let crc = manager.pointers.crc(parcel, *level).unwrap();

                // run the bake
                current_imposter_imposter.0 = Some(CurrentImposterImposterDetail {
                    parcel: *parcel,
                    level: *level,
                    complete: false,
                    crc,
                });
            }
        }
    }
}

fn output_progress(
    q: Query<&SceneImposter, (Without<Children>, Without<RetryImposter>)>,
    mut max_count: Local<usize>,
    config: Res<AppConfig>,
    time: Res<Time>,
    mut last_time: Local<f64>,
    plugin: Res<DclImposterPlugin>,
) {
    if plugin.zip_output.is_none() {
        return;
    }

    if time.elapsed_secs_f64() < *last_time + 5.0 {
        return;
    }
    *last_time = time.elapsed_secs_f64();

    let max_level = config.scene_imposter_distances.len() - 1;
    let count = q.iter().filter(|i| i.level == max_level).count();
    *max_count = count.max(*max_count);
    info!(
        "imposter bake progress: {}/{} [l{max_level}] = {}%",
        *max_count - count,
        *max_count,
        ((*max_count - count) as f32 / *max_count as f32 * 100.0).floor() as usize
    );
}

#[cfg(test)]
mod test {
    #[test]
    fn a_scene_bakes_only_its_own_parcels_inside_the_clip() {
        use super::*;

        let mut pointers = ScenePointers::default();
        pointers.set_bake_clip(IVec2::ZERO, IVec2::X);
        pointers.set_realm(IVec2::ZERO, IVec2::X * 2);
        for (x, owner) in [(0, "scene"), (1, "other"), (2, "scene")] {
            pointers.insert(
                IVec2::new(x, 0),
                PointerResult::Exists {
                    hash: owner.into(),
                    urn: None,
                },
            );
        }
        let bounds = [BoundRegion::new(IVec2::ZERO, IVec2::X * 2, 3).with_height(42.0)];
        let regions = bake_regions(&bounds, &pointers, "scene");
        assert_eq!(regions.len(), 1);
        assert_eq!(regions[0].parcel_min(), IVec2::ZERO);
        assert_eq!(regions[0].parcel_max(), IVec2::ZERO);
        assert_eq!(regions[0].height, 42.0);
        assert_eq!(regions[0].parcel_count, 3);
    }

    #[test]
    fn baking_the_same_hash_again_gets_a_fresh_wait_and_settle_tick() {
        use super::*;
        use bevy::platform::time::Instant;
        use scene_runner::capture_assets::SCENE_ASSET_TIMEOUT;

        let mut current = CurrentImposterScene(Some((
            PointerResult::Exists {
                hash: "again".into(),
                urn: None,
            },
            false,
        )));
        let mut wait = SceneBakeWait::default();
        let hash = wait.active_hash(&current).unwrap();
        assert!(!wait.timed_out(hash, true));
        wait.wait = AssetWait::since(Instant::now() - SCENE_ASSET_TIMEOUT);
        wait.settle_tick = Some(300);
        assert!(wait.timed_out(hash, true));
        current.0.as_mut().unwrap().1 = true;
        assert!(wait.active_hash(&current).is_none());
        current.0.as_mut().unwrap().1 = false;
        let hash = wait.active_hash(&current).unwrap();
        assert!(!wait.timed_out(hash, false));
        assert_eq!(wait.settle_tick, None);
        assert!(!wait.timed_out(hash, true));
        current.0 = None;
        assert!(wait.active_hash(&current).is_none());
        assert!(!wait.saw_context);
    }

    #[test]
    fn replacing_a_scene_after_a_script_failure_does_not_restart_its_wait() {
        use super::*;
        use bevy::platform::time::Instant;
        use scene_runner::capture_assets::SCENE_ASSET_TIMEOUT;

        let expired = || AssetWait::since(Instant::now() - SCENE_ASSET_TIMEOUT);
        let mut wait = SceneBakeWait::default();
        assert!(!wait.timed_out("scene", false));
        wait.wait = expired();
        // The first context gives scripts and assets their own wait.
        assert!(!wait.timed_out("scene", true));
        wait.wait = expired();
        // A failed script replaces the entity, then the replacement gets a context.
        assert!(wait.timed_out("scene", false));
        assert!(wait.timed_out("scene", true));
        assert!(!wait.timed_out("next scene", false));
    }

    #[test]
    fn a_direct_level_zero_bake_is_not_picked_again_when_it_finishes() {
        use super::*;
        use crate::render::{spawn_imposters, ImposterFocus, ImposterManagerData};
        use bevy::asset::io::memory::{Dir, MemoryAssetReader};
        use ipfs::{IpfsIo, IpfsResource};
        use scene_runner::{initialize_scene::CurrentSceneLoading, scene_lod::ImposterTiling};

        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::ZERO, IVec2::X);
        for parcel in [IVec2::ZERO, IVec2::X] {
            pointers.insert(
                parcel,
                PointerResult::Exists {
                    hash: "only".into(),
                    urn: None,
                },
            );
        }
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .insert_resource(IpfsResource {
                inner: std::sync::Arc::new(IpfsIo::new(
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
            .insert_resource(pointers)
            .insert_resource(CurrentRealm {
                address: "test".into(),
                ..default()
            })
            .insert_resource(AppConfig {
                scene_imposter_bake: SceneImposterBake::FullSpeed,
                scene_imposter_distances: vec![32.0],
                ..default()
            })
            .insert_resource(DclImposterPlugin {
                zip_output: None,
                download: false,
                asked: None,
            })
            .insert_resource(ImposterTiling::Pending)
            .init_resource::<CurrentSceneLoading>()
            .init_resource::<LiveScenes>()
            .init_resource::<ImposterFocus>()
            .init_resource::<ImposterManagerData>()
            .init_resource::<BakingIngredients>()
            .init_resource::<CurrentImposterScene>()
            .init_resource::<CurrentImposterImposter>()
            .init_resource::<ImposterBakeList>()
            .init_resource::<DebugInfo>()
            .add_systems(
                Update,
                (spawn_imposters, check_bake_state, pick_imposter_to_bake).chain(),
            );

        // Enter the realm, pick one of two missing parcels, start its bake and let it run.
        for _ in 0..4 {
            app.update();
        }
        assert!(!app.world().resource::<ImposterBakeList>().is_empty());
        // The oven has finished and removed the live scene. The picker
        // must skip both the picked tile and its sibling in the same frame.
        app.world_mut()
            .resource_mut::<CurrentImposterScene>()
            .0
            .as_mut()
            .unwrap()
            .1 = true;
        app.update();
        assert!(app.world().resource::<ImposterBakeList>().is_empty());
        crate::render::assert_sibling_loads(&mut app);
    }

    /// What a bake waits for. An image made here reads as not loaded for good.
    #[test]
    fn a_bake_waits_for_what_loads() {
        use super::*;
        use bevy::ecs::system::RunSystemOnce;
        use dcl_component::proto_components::sdk::components::{
            pb_material::GltfMaterial, PbGltfContainer, PbMaterial,
        };

        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<SceneMaterial>()
            .init_asset::<Image>();
        let world = app.world_mut();
        let made_here = world.resource_mut::<Assets<Image>>().add(Image::default());
        let bounds = SceneBounds::default();
        let mut material = SceneMaterial {
            base: StandardMaterial::default(),
            extension: scene_material::SceneBound::new(&bounds, 0.0),
        };
        material.base.base_color_texture = Some(made_here);
        let material = world.resource_mut::<Assets<SceneMaterial>>().add(material);

        let model = || GltfDefinition::from(PbGltfContainer::default());
        let of_gltf = || {
            PbMaterialComponent(PbMaterial {
                material: None,
                gltf: Some(GltfMaterial {
                    gltf_src: "a.glb".to_owned(),
                    name: "m".to_owned(),
                }),
            })
        };
        let base = BaseMaterial {
            material: StandardMaterial::default(),
            gltf: "a.glb".to_owned(),
            name: "m".to_owned(),
        };
        let retry = || RetryMaterial(Vec::new());

        for (name, child, loading) in [
            (
                "an image made here",
                world.spawn(MeshMaterial3d(material)).id(),
                false,
            ),
            (
                "a model in the world",
                world.spawn((model(), GltfProcessed::default())).id(),
                false,
            ),
            ("a loading model", world.spawn(model()).id(), true),
            (
                "a loading mesh",
                world
                    .spawn((MeshDefinition::Sphere, RetryMeshDefinition))
                    .id(),
                true,
            ),
            (
                "a mesh removed while loading",
                world.spawn(RetryMeshDefinition).id(),
                false,
            ),
            ("a mesh in turn", world.spawn(PendingPrimitive).id(), true),
            (
                "a loading material",
                world.spawn((of_gltf(), retry())).id(),
                true,
            ),
            // its glTF loaded: what it waits for is a video
            (
                "a video",
                world.spawn((of_gltf(), base, retry())).id(),
                false,
            ),
        ] {
            let scene = world.spawn_empty().add_child(child).id();
            let found = world
                .run_system_once(move |assets: SceneAssets| assets.loading(scene))
                .unwrap();
            assert_eq!(found, loading, "{name}");
        }
    }

    #[test]
    fn a_repaired_container_does_not_clear_a_material_fallback_on_the_same_file() {
        use super::*;
        use bevy::ecs::system::RunSystemOnce;
        use dcl_component::proto_components::sdk::components::{
            pb_material::GltfMaterial, PbGltfContainer, PbMaterial,
        };
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<SceneMaterial>()
            .init_asset::<Image>();
        let world = app.world_mut();
        let mut materials = world.resource_mut::<Assets<SceneMaterial>>();
        let make = |missing_source| {
            let mut extension = scene_material::SceneBound::new_unbounded();
            extension.missing_source = missing_source;
            SceneMaterial {
                base: StandardMaterial::default(),
                extension,
            }
        };
        let fallback = materials.add(make(true));
        let complete = materials.add(make(false));
        let model = world
            .spawn((
                GltfDefinition::from(PbGltfContainer {
                    src: "kit.glb".into(),
                    ..default()
                }),
                GltfProcessed::default(),
            ))
            .id();
        let draw = world
            .spawn((
                PbMaterialComponent(PbMaterial {
                    gltf: Some(GltfMaterial {
                        gltf_src: "kit.glb".into(),
                        name: "m".into(),
                    }),
                    material: None,
                }),
                MeshMaterial3d(fallback),
            ))
            .id();
        let root = world.spawn_empty().add_children(&[model, draw]).id();
        let state = move |assets: SceneAssets| (assets.loading(root), assets.has_fallback(root));
        assert_eq!(world.run_system_once(state).unwrap(), (false, true));
        world.entity_mut(draw).insert(MeshMaterial3d(complete));
        assert_eq!(world.run_system_once(state).unwrap(), (false, false));
    }

    /// A file that failed marks its own scene, whatever asked for it, until it loads after all.
    #[test]
    fn a_failed_file_marks_its_scene_until_it_loads() {
        use super::*;
        use bevy::asset::{
            io::{
                memory::{Dir, MemoryAssetReader},
                AssetSource, AssetSourceId, Reader,
            },
            AssetLoader, LoadContext,
        };
        use ipfs::ipfs_path::IpfsType;

        /// Refuses an empty file as the glTF loader does a Draco one.
        struct Loader;
        impl AssetLoader for Loader {
            type Asset = Image;
            type Settings = ();
            type Error = std::io::Error;

            async fn load(
                &self,
                reader: &mut dyn Reader,
                _: &(),
                _: &mut LoadContext<'_>,
            ) -> Result<Image, Self::Error> {
                let mut bytes = Vec::new();
                reader.read_to_end(&mut bytes).await?;
                if bytes.is_empty() {
                    return Err(std::io::Error::other("KHR_draco_mesh_compression"));
                }
                Ok(Image::default())
            }

            fn extensions(&self) -> &[&str] {
                &["png"]
            }
        }

        let files = Dir::default();
        let served = files.clone();
        let mut app = App::new();
        app.register_asset_source(
            AssetSourceId::Default,
            AssetSource::build().with_reader(move || {
                Box::new(MemoryAssetReader {
                    root: served.clone(),
                })
            }),
        )
        .add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<Image>()
        .init_asset::<Gltf>()
        .register_asset_loader(Loader)
        .init_resource::<FailedFiles>()
        .insert_resource(CurrentImposterScene(Some((
            PointerResult::Exists {
                hash: "baked".to_owned(),
                urn: None,
            },
            false,
        ))))
        .add_systems(Update, track_failed_files);
        let until = |app: &mut App, what: &str, done: &dyn Fn(&FailedFiles) -> bool| {
            for _ in 0..2_000 {
                app.update();
                if done(app.world().resource::<FailedFiles>()) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            panic!("{what}");
        };

        let file = |scene: &str, file: &str| {
            PathBuf::from(&IpfsPath::new(IpfsType::new_content_file(
                scene.to_owned(),
                file.to_owned(),
            )))
        };
        let (draco, missing) = (file("other", "draco.png"), file("other", "missing.png"));
        let url = PathBuf::from(&IpfsPath::new_from_url("https://a.test/b.png", "png"));
        files.insert_asset(&draco, Vec::new());
        let server = app.world().resource::<AssetServer>().clone();
        let _held: [Handle<Image>; 2] = [server.load(draco.clone()), server.load(missing)];

        until(&mut app, "neither failed", &|failed| failed.0.len() == 2);
        let failed = app.world().resource::<FailedFiles>();
        assert!(failed.any("other") && failed.any_repairable("other"));
        assert!(!failed.any("baked"));

        files.insert_asset(&draco, vec![1]);
        server.reload(draco);
        until(&mut app, "it was not repaired", &|failed| {
            !failed.any_repairable("other")
        });
        assert!(app.world().resource::<FailedFiles>().any("other"));

        // an image named by url is of the scene being baked
        let _url: Handle<Image> = server.load(url);
        until(&mut app, "the url did not fail", &|failed| {
            failed.any("baked")
        });
    }

    /// Forcing a camera that has its picture, and is only being read back, loses nothing.
    #[test]
    fn only_a_camera_still_waiting_bakes_incomplete_when_forced() {
        use super::{force, BakeState, ImposterBakeCamera};
        for (state, incomplete) in [
            (BakeState::Rendering, true),
            (BakeState::RunningCallback, false),
            (BakeState::Finished, false),
        ] {
            let mut cam = ImposterBakeCamera {
                state,
                ..Default::default()
            };
            assert_eq!(force(&mut cam), incomplete, "{state:?}");
            assert!(!cam.wait_for_render);
        }
    }

    /// A text shape's imposter bake (`text_sdf_baker.wgsl`, which draws through
    /// `bound_material_baker.wgsl`) compiles on this machine's adapter: a text quad in front of
    /// a bake camera. Needs a GPU, so `#[ignore]`d and skipped by CI:
    ///
    /// ```text
    /// cargo test -p imposters text_bake_pipeline_compiles -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "needs a GPU; run with --ignored"]
    fn text_bake_pipeline_compiles() {
        use bevy::{math::Vec4, prelude::*};
        use boimp::{
            bake::ImposterBakeMaterialPlugin, ImposterBakeBundle, ImposterBakeCamera,
            ImposterBakePlugin,
        };
        use pipeline_test::{
            assert_web_binding_budget, compile_pipelines, fragment_pipelines, headless_app,
        };
        use scene_material::{SceneBound, SceneMaterial};
        use scene_runner::update_world::text_shape::{TextSdf, TextSdfMaterial, TextSdfParams};

        let mut app = headless_app();
        app.add_plugins((
            ImposterBakePlugin,
            MaterialPlugin::<TextSdfMaterial>::default(),
            ImposterBakeMaterialPlugin::<TextSdfMaterial>::default(),
        ));
        app.finish();
        app.cleanup();

        let world = app.world_mut();
        scene_material::SceneBoundPlugin::init_buffers(world);
        // as a text shape's face layer
        let text = world
            .resource_mut::<Assets<TextSdfMaterial>>()
            .add(TextSdfMaterial {
                base: SceneMaterial {
                    base: StandardMaterial {
                        unlit: true,
                        alpha_mode: AlphaMode::Blend,
                        double_sided: true,
                        cull_mode: None,
                        ..Default::default()
                    },
                    extension: SceneBound::new_unbounded(),
                },
                extension: TextSdf {
                    params: TextSdfParams {
                        outline_color: Vec4::ZERO,
                        shadow_color: Vec4::ZERO,
                        outline_width: 0.0,
                        shadow_softness: 0.0,
                        spread: 1.0,
                        flags: 1,
                    },
                    depth_write: true,
                },
            });
        let quad = world
            .resource_mut::<Assets<Mesh>>()
            .add(Rectangle::new(1.0, 1.0));
        world.spawn((Mesh3d(quad), MeshMaterial3d(text)));
        world.spawn(ImposterBakeBundle {
            camera: ImposterBakeCamera {
                grid_size: 1,
                multisample: 1,
                ..Default::default()
            },
            ..Default::default()
        });

        compile_pipelines(&mut app);
        assert_web_binding_budget::<TextSdfMaterial>(&app);
        assert!(
            fragment_pipelines(&app, "embedded://shaders/text_sdf_baker.wgsl") >= 1,
            "no text_sdf_baker.wgsl pipeline compiled"
        );
    }
}
