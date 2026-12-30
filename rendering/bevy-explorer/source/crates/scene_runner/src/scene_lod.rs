//! A scene's stand-ins while it is in range but not live. Near: the scene's own glTF files,
//! placed from the asset pipeline's initial-scene-state descriptor. Far: the pipeline's one
//! simplified mesh for the scene, named by the Bevy variants client from the scene's hash and
//! placed at the base parcel the realm listed, with no entity definition. Each model is a glTF
//! container on the live container path (`gltf_container`), which loads it under the scene's
//! content path and processes it a slice a frame.
//!
//! A near LOD has two parts with their own rules:
//! - Colliders, for every scene within the start ring whatever the facing, so a player who
//!   reaches a loading scene, backing in or walking in, is stopped by it. Each model loads a
//!   second time under an asset path of its own with no textures (`GltfPart::Colliders`); its
//!   colliders block as soon as the model is processed, whether or not anything is drawn, and the
//!   glTF goes then, leaving the collider shapes in main-world memory. A colliders part is never
//!   interrupted by visual eviction. A partial redeployment retires it as a unit because its
//!   shapes cannot be clipped like the visuals.
//! - Visuals, for the scenes in view under the near LOD count (`AppConfig::near_lods_cap`,
//!   `GltfPart::Visuals`): the same asset the live scene loads, drawn once every model is
//!   processed. When the cap is full, one behind the camera makes way for one in view, then one
//!   in view at least two rings farther than the newcomer; dropping it frees its textures and
//!   meshes once nothing else holds the glTF, and coming back reloads from the disk cache the
//!   colliders part filled.
//!
//! A far LOD has visuals only, under the far LOD count (`AppConfig::far_lods_cap`) by the same
//! rule, and no colliders. When both sets are ready a renderer group selects between them.
//! Either set can cover the scene alone. Both go in the frame the live
//! scene's content is first on screen. The live scene's containers made before then name the
//! same files and share the loaded glTFs.

use std::sync::Arc;

use bevy::{
    asset::{io::Reader, AssetLoader, LoadContext, LoadState},
    diagnostic::{Diagnostic, DiagnosticPath, Diagnostics, DiagnosticsStore, RegisterDiagnostic},
    ecs::{component::HookContext, system::SystemParam, world::DeferredWorld},
    math::FloatOrd,
    platform::collections::{HashMap, HashSet},
    prelude::*,
    render::{primitives::Aabb, storage::ShaderStorageBuffer, view::ViewUserValue},
    transform::helper::TransformHelper,
};
use bevy_console::ConsoleCommand;
use common::{
    bounds_calc::scene_regions,
    lod::{
        self, projected_size, screen_height, Lod, LodGroup, LodHysteresis, LodSettings,
        LodState as GroupState, DEFAULT_LOD_BIAS,
    },
    partition::{LoadPriority, Tier},
    sets::{PostUpdateSets, SceneSets},
    structs::{
        AppConfig, PreviewMode, PrimaryCamera, Rings, SceneMeta, FAR_LOD_MAX_TILE_LEVEL,
        PLAYER_CAMERA_FOV,
    },
};
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use dcl_component::{
    proto_components::sdk::components::PbGltfContainer,
    transform_and_parent::{DclQuat, DclTransformAndParent, DclTranslation},
    SceneEntityId,
};
use dcl_types::SceneId;
use ipfs::{
    bevy_variants::{FarLodSource, VariantEntityKind},
    EntityDefinition, IpfsAssetServer, IpfsResource,
};
use scene_material::{BoundRegion, InvertedMaterials, SceneBounds, SceneMaterial};
use serde::Deserialize;
use serde_json::json;

use crate::{
    initialize_scene::{
        LiveScenes, NoParcelScene, PointerResult, SceneEntityDefinitionHandle, ScenePointers,
        PARCEL_SIZE,
    },
    renderer_context::RendererSceneContext,
    scene_partition::Partition,
    update_scene::synthetic_pointer::world_bounds,
    update_world::{
        gltf_container::{
            GltfDefinition, GltfPart, GltfProcessed, SceneResourceLookup, StandInBounds,
            StandInContent,
        },
        mesh_collider::SceneColliderData,
        transform_and_parent::{AvatarAttachStage, ParentPositionSync, SceneProxyStage},
        ComponentTracker,
    },
    vec3_to_parcel, PrimaryUser, SceneEntity,
};

/// The imposters' tile layout around the focus, which they write when it changes.
/// `SceneLodPlugin` registers it as `Off`, which only an app without the imposter plugin keeps;
/// the imposter plugin replaces it with `Pending` and owns it from then on, and never writes
/// `Off`: without imposter distances there are no far LODs (`AppConfig::far_lods_cap`).
#[derive(Resource, Default, PartialEq)]
pub enum ImposterTiling {
    /// no imposter plugin: only the far ring bounds a far LOD
    #[default]
    Off,
    /// the imposters run but have not laid their tiles out yet: no far LOD fits
    Pending,
    Known(Tiling),
}

/// The inputs of the imposters' choice of tile level. The imposters lay their tiles out with
/// `tile_distance` and `level_allowed`, and far LODs keep to the same rule through `level`.
#[derive(Clone, PartialEq, Debug)]
pub struct Tiling {
    /// the parcel whose centre the tile distances are measured from
    pub origin_parcel: IVec2,
    pub min_distance: f32,
    pub distance_scale: f32,
    /// the imposter distances setting: tiles of level `n` are drawn from `distances[n - 1]` on
    pub distances: Vec<f32>,
}

impl Tiling {
    /// How far away the imposters take a tile of `level` (2^level parcels a side, starting at
    /// `tile_origin_parcel`) to be: from the focus parcel's centre to the tile's closest point,
    /// scaled and offset as the imposter focus asks.
    pub fn tile_distance(&self, tile_origin_parcel: IVec2, level: usize) -> f32 {
        let origin = (self.origin_parcel.as_vec2() + 0.5) * PARCEL_SIZE;
        let tile_min = tile_origin_parcel.as_vec2() * PARCEL_SIZE;
        let tile_max = tile_min + (1 << level) as f32 * PARCEL_SIZE;
        let closest = origin.clamp(tile_min, tile_max);
        (closest - origin).length() * self.distance_scale + self.min_distance
    }

    /// Whether a tile of `level` at `distance` (`tile_distance`) is far enough away to be drawn
    /// at that level rather than split; single parcels always are.
    pub fn level_allowed(&self, level: usize, distance: f32) -> bool {
        level == 0 || distance >= self.distances[level - 1]
    }

    /// The level of the imposter tile that covers `parcel` when no live scene or stand-in is near
    /// it: the largest level whose tile around the parcel is far enough away for that level.
    pub(crate) fn level(&self, parcel: IVec2) -> usize {
        (1..self.distances.len())
            .rev()
            .find(|&level| {
                let tile_origin_parcel = (parcel >> level as u32) * (1 << level);
                self.level_allowed(level, self.tile_distance(tile_origin_parcel, level))
            })
            .unwrap_or(0)
    }
}

/// Whether a far LOD may cover these parcels: each lies in an imposter tile no larger than
/// `FAR_LOD_MAX_TILE_LEVEL`, so no larger tile is split around it. Without the imposter plugin
/// only the far ring bounds it; before the imposters publish a layout none fits.
fn far_lod_fits(tiling: &ImposterTiling, parcels: &[IVec2]) -> bool {
    match tiling {
        ImposterTiling::Off => true,
        ImposterTiling::Pending => false,
        ImposterTiling::Known(tiling) => parcels
            .iter()
            .all(|parcel| tiling.level(*parcel) <= FAR_LOD_MAX_TILE_LEVEL),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub(crate) enum LodLevel {
    /// the scene's own models, placed from the descriptor
    Near,
    /// the pipeline's one mesh for the scene
    Far,
}

/// The scene entity id of a stand-in's first container; the rest follow. A stand-in has no
/// scene, so any id is free: they only keep its containers' colliders apart.
const FIRST_CONTAINER_ID: u16 = 512;

/// Static draws left by a departing live scene until a stand-in can take over.
/// Imposters leave these parcels to the same geometry they saw on the previous frame.
#[derive(Component)]
pub struct SceneHandoff {
    hash: String,
    pub parcels: Vec<IVec2>,
}

// Unresolved parcels are common on a large footprint. A known change to
// any parcel invalidates the snapshot, which cannot be clipped again.
fn changed_parcel(pointers: &ScenePointers, hash: &str, parcel: IVec2) -> bool {
    match pointers.scene_hash(parcel) {
        Ok(other) => other != hash,
        // An empty answer beyond the current realm is provisional until the bounds grow.
        Err(NoParcelScene::Empty) => pointers.in_bounds(parcel),
        Err(_) => false,
    }
}

/// Queued immediately before the live root's despawn. Copy only drawing data. The
/// scene's entities, scripts and colliders still go away on the original frame.
pub(crate) fn keep_scene_draws(
    In(scene): In<Entity>,
    preview: Res<PreviewMode>,
    bans: comms::SceneBanGate,
    mut commands: Commands,
    contexts: Query<
        (&RendererSceneContext, &Partition, &Transform),
        Without<crate::initialize_scene::SuperUserScene>,
    >,
    children: Query<&Children>,
    attachments: Query<
        (),
        Or<(
            With<ParentPositionSync<AvatarAttachStage>>,
            With<ParentPositionSync<SceneProxyStage>>,
        )>,
    >,
    no_render: Option<Res<common::structs::NoRenderApp>>,
    draws: Query<
        (
            &Mesh3d,
            &MeshMaterial3d<SceneMaterial>,
            &GlobalTransform,
            &InheritedVisibility,
            bevy::render::mesh::ZeroScaleCull,
            Option<&bevy::render::view::RenderLayers>,
            Has<bevy::pbr::NotShadowCaster>,
        ),
        (
            Without<bevy::render::mesh::skinning::SkinnedMesh>,
            Without<bevy::render::mesh::morph::MeshMorphWeights>,
        ),
    >,
    existing: Query<(Entity, &SceneHandoff, &Partition)>,
    pointers: Res<ScenePointers>,
    config: Res<AppConfig>,
) {
    let Ok((ctx, incoming, root)) = contexts.get(scene) else {
        return;
    };
    // animate_ready_scene leaves a scene parked below the world while baking.
    if no_render.is_some()
        || ctx.is_portable
        || crate::initialize_scene::scene_is_parked(root)
        || !ctx.content_shown()
        || preview.is_preview
        || !in_draw_band(LodLevel::Near, incoming, false, &config.rings())
        || !ctx
            .parcels
            .iter()
            .any(|&p| pointers.admitted_hash(p, &bans) == Ok(ctx.hash.as_ref()))
        || ctx
            .parcels
            .iter()
            .any(|&p| changed_parcel(&pointers, &ctx.hash, p))
    {
        return;
    }
    // Rank the incoming scene before walking its hierarchy. Each queued departure
    // sees the copies left by the previous one. Refresh an older copy only when
    // the new live hierarchy has eligible draws.
    let cap = config.near_lods_cap();
    let previous = existing
        .iter()
        .find(|(_, h, _)| h.hash == ctx.hash.as_ref())
        .map(|(entity, _, _)| entity);
    let mut retire = Vec::new();
    if existing.iter().len() >= cap {
        let candidates = existing
            .iter()
            .filter(|(entity, _, _)| Some(*entity) != previous)
            .map(|(entity, _, partition)| (entity, partition))
            .chain([(scene, incoming)])
            .collect();
        retire.extend(handoff_evictions(candidates, cap));
        if retire.contains(&scene) {
            return;
        }
    }

    // Texture cameras can reuse their layers after despawn. Keep only main-layer
    // geometry and skip whole subtrees whose transforms follow another entity.
    let main = bevy::render::view::RenderLayers::default();
    let mut stack = vec![scene];
    let mut visible = Vec::new();
    while let Some(entity) = stack.pop() {
        if attachments.contains(entity) {
            continue;
        }
        if let Ok(children) = children.get(entity) {
            stack.extend(children.iter());
        }
        let Ok((mesh, material, transform, visibility, cull, layers, no_shadow)) =
            draws.get(entity)
        else {
            continue;
        };
        // Propagation marks fully collapsed hierarchies for culling. A directly
        // supplied world matrix can also be singular.
        let determinant = transform.affine().matrix3.determinant();
        if !visibility.get()
            || cull.culled()
            || layers.is_some_and(|layers| !layers.intersects(&main))
            || !determinant.is_finite()
            || determinant == 0.0
        {
            continue;
        }
        // Bound work by the stand-in placement limit, counting each primitive
        // separately. A partial copy would suppress imposters on uncovered land.
        if visible.len() == MAX_STAND_IN_MODELS {
            return;
        }
        visible.push((mesh, material, transform, no_shadow));
    }
    if visible.is_empty() {
        return;
    }
    for entity in retire.into_iter().chain(previous) {
        commands.entity(entity).despawn();
    }
    let parent = commands
        .spawn((
            SceneHandoff {
                hash: ctx.hash.to_string(),
                parcels: ctx.parcels.iter().copied().collect(),
            },
            // Seed the copy with the last sample until update_scene_partitions refreshes it.
            *incoming,
            Transform::IDENTITY,
            Visibility::Inherited,
        ))
        .id();
    for (mesh, material, transform, no_shadow) in visible {
        let mut draw = commands.spawn((
            ChildOf(parent),
            mesh.clone(),
            material.clone(),
            transform.compute_transform(),
        ));
        if no_shadow {
            draw.insert(bevy::pbr::NotShadowCaster);
        }
    }
}

/// One decision for both departures and a smaller near count. Copies cannot
/// take the slots needed to load their own replacements.
fn handoff_evictions(
    mut candidates: Vec<(Entity, &Partition)>,
    cap: usize,
) -> impl Iterator<Item = Entity> + '_ {
    let excess = candidates.len().saturating_sub(cap);
    candidates.sort_by_key(|(_, partition)| eviction_order(partition.0.load_priority(Tier::Lod)));
    candidates
        .into_iter()
        .take(excess)
        .map(|(entity, _)| entity)
}

pub struct SceneLodPlugin;

/// Optional partners held for first coverage in the last admission pass.
const HELD_PARTNERS: DiagnosticPath = DiagnosticPath::const_new("lod/held_partners");

impl Plugin for SceneLodPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<LodTint>()
            .register_diagnostic(Diagnostic::new(HELD_PARTNERS))
            .init_resource::<SceneLodHysteresis>()
            .init_resource::<ImposterTiling>()
            .init_asset::<Descriptor>()
            .register_asset_loader(DescriptorLoader)
            .add_console_command::<LodTintCommand, _>(set_lod_tint)
            .add_console_command::<LodStateCommand, _>(lod_state)
            .add_debug_section(DebugSection {
                title: "Scene stand-ins",
                query: "/scene_lod_state",
                fields: &[
                    ("Live scene ring", "rings.live"),
                    ("Live keep ring", "rings.live_keep"),
                    ("Near LOD ring", "rings.near"),
                    ("Near LOD keep ring", "rings.near_keep"),
                    ("Far LODs start at ring", "rings.far_start"),
                    ("Far LOD ring", "rings.far"),
                    ("Near LOD colliders", "near.colliders"),
                    ("Ready near LODs clipped", "near.clipped"),
                    ("Scenes awaiting visual handoff", "near.handoffs"),
                    ("Static meshes held for handoff", "near.handoff_draws"),
                    ("Near LODs ready to draw", "near.shown"),
                    ("Near LODs selected", "near.selected"),
                    ("Near LODs loading", "near.loading"),
                    (
                        "Near LODs not drawn (behind, out of range or over the limit)",
                        "near.waiting",
                    ),
                    ("Near LOD count (from the ring)", "near.max"),
                    ("Scenes without a near LOD", "near.none"),
                    ("Far LODs ready to draw", "far.shown"),
                    ("Far LODs selected", "far.selected"),
                    (
                        "Far partners held for first coverage",
                        "far.partners_waiting",
                    ),
                    ("Far LODs loading", "far.loading"),
                    (
                        "Far LODs not drawn (behind, out of range or over the limit)",
                        "far.waiting",
                    ),
                    ("Far LOD count (from the ring)", "far.max"),
                    ("Scenes without a far LOD", "far.none"),
                    ("Far LODs the server has none for", "far.missing"),
                    ("Far LOD requests failed in a row", "far.failures"),
                    ("Far LODs paused (seconds to the next try)", "far.paused_s"),
                ],
                actions: &[],
                inputs: &[
                    DebugInput {
                        label: "Tint stand-ins (near LOD green, far LOD blue)",
                        field: "tint",
                        command: "/lod_tint {value}",
                        kind: DebugInputKind::Toggle,
                    },
                    DebugInput {
                        label: "Minimum hysteresis (% each side)",
                        field: "hysteresis",
                        command: "/scene_lod_state --hysteresis {value}",
                        kind: DebugInputKind::Number {
                            min: 0.,
                            max: 99.,
                            step: 1.,
                        },
                    },
                ],
            });
        app.add_systems(Update, scene_lod_updates());
        app.add_systems(
            PostUpdate,
            position_scene_lod_groups.in_set(PostUpdateSets::CameraFit),
        );
    }
}

fn scene_lod_updates() -> bevy::ecs::schedule::ScheduleConfigs<bevy::ecs::system::ScheduleSystem> {
    (
        mark_shown_scenes,
        update_scene_lods,
        start_scene_lods,
        update_lod_visuals,
        show_scene_lods,
        update_scene_lod_groups,
        tint_scene_lods.run_if(resource_changed::<LodTint>),
    )
        .chain()
        .in_set(SceneSets::Init)
}

/// Debug view: stand-in models are drawn tinted, so a near LOD can be told from the live scene
/// and from an imposter tile. Set from the Scene stand-ins debug section (`/lod_tint`).
#[derive(Resource, Default)]
pub struct LodTint(pub bool);

/// The near LOD's debug tint, multiplied into each model's base colour.
const NEAR_LOD_TINT: LinearRgba = LinearRgba::new(0.3, 1.0, 0.3, 1.0);

/// The far LOD's debug tint.
const FAR_LOD_TINT: LinearRgba = LinearRgba::new(0.3, 0.5, 1.0, 1.0);

fn tinted(color: Color, level: LodLevel) -> Color {
    let color = color.to_linear();
    let tint = match level {
        LodLevel::Near => NEAR_LOD_TINT,
        LodLevel::Far => FAR_LOD_TINT,
    };
    Color::LinearRgba(LinearRgba::new(
        color.red * tint.red,
        color.green * tint.green,
        color.blue * tint.blue,
        color.alpha,
    ))
}

/// Sets the debug tint on a stand-in's materials, or takes it off. They are the stand-in's own
/// (its `SceneResourceLookup`), each made from a glTF material that keeps the untinted colour.
fn apply_tint(
    tint: bool,
    level: LodLevel,
    lookup: &SceneResourceLookup,
    base_materials: &Assets<StandardMaterial>,
    materials: &mut Assets<SceneMaterial>,
) {
    for (base, material) in &lookup.materials {
        let (Some(base), Some(material)) = (base_materials.get(base), materials.get_mut(material))
        else {
            continue;
        };
        material.base.base_color = if tint {
            tinted(base.base_color, level)
        } else {
            base.base_color
        };
    }
}

/// Applies or removes the debug tint on every stand-in already shown; one shown later takes the
/// tint as it shows (`show_scene_lods`).
fn tint_scene_lods(
    tint: Res<LodTint>,
    lods: Query<(&SceneLod, &SceneResourceLookup)>,
    base_materials: Res<Assets<StandardMaterial>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
) {
    for (lod, lookup) in lods.iter().filter(|(lod, _)| lod.shown()) {
        apply_tint(tint.0, lod.level, lookup, &base_materials, &mut materials);
    }
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/lod_tint")]
struct LodTintCommand {
    #[arg(action = clap::ArgAction::Set)]
    enabled: bool,
}

fn set_lod_tint(mut input: ConsoleCommand<LodTintCommand>, mut tint: ResMut<LodTint>) {
    if let Some(Ok(command)) = input.take() {
        tint.0 = command.enabled;
        input.reply_ok(format!(
            "Stand-in tint {}",
            if tint.0 { "on" } else { "off" }
        ));
    }
}

#[derive(Resource)]
struct SceneLodHysteresis(f32);

impl Default for SceneLodHysteresis {
    fn default() -> Self {
        Self(5.)
    }
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/scene_lod_state")]
struct LodStateCommand {
    /// Minimum percentage on each side of the switch. Zero also disables the orbit floor.
    #[arg(long)]
    hysteresis: Option<f32>,
}

/// The active rings and the stand-ins by state, for the Scene stand-ins debug section, with the
/// far LODs' missing meshes and breaker (`IpfsIo::bevy_far_lod`): `paused_s` is null unless far LODs are paused.
/// `colliders` counts near LODs whose colliders part has started.
/// `clipped` counts ready near LODs without colliders due to partial reassignment.
fn lod_state(
    mut input: ConsoleCommand<LodStateCommand>,
    mut margin: ResMut<SceneLodHysteresis>,
    tint: Res<LodTint>,
    config: Res<AppConfig>,
    ipfs: Res<IpfsResource>,
    lods: Query<&SceneLod>,
    handoffs: Query<&Children, With<SceneHandoff>>,
    pairs: Query<(&GroupState, &scene_material::lod::Selection), With<SceneLodPair>>,
    diagnostics: Res<DiagnosticsStore>,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    if let Some(percent) = command.hysteresis {
        if !(0.0..=99.).contains(&percent) {
            input.reply_failed("Use a hysteresis between 0 and 99 percent");
            return;
        }
        margin.0 = percent;
    }
    // waiting, loading, shown, none, colliders; per level
    let mut counts = [[0u32; 5]; 2];
    let mut clipped = 0;
    for lod in &lods {
        let level = match lod.level {
            LodLevel::Near => 0,
            LodLevel::Far => 1,
        };
        let state = match (&lod.state, &lod.visuals) {
            (LodState::Ready(_), Visuals::Off) => 0,
            (LodState::Ready(_), Visuals::Loading) => 1,
            (LodState::Ready(_), Visuals::Shown) => 2,
            (LodState::Ready(_), Visuals::Nothing) | (LodState::Nothing, _) => 3,
            _ => 0,
        };
        counts[level][state] += 1;
        if lod.level == LodLevel::Near && matches!(lod.state, LodState::Ready(_)) {
            if lod.unclipped.is_some() {
                clipped += 1;
            } else {
                counts[level][4] += 1;
            }
        }
    }
    // A shown single level is already selected. Paired levels count once, by destination.
    let mut selected = [counts[0][2], counts[1][2]];
    for (state, selection) in &pairs {
        if matches!(state, GroupState::Inactive) {
            continue;
        }
        let other = usize::from(selection.target() == 0);
        selected[other] = selected[other].saturating_sub(1);
    }
    let mut near = level_counts(counts[0]);
    near["selected"] = json!(selected[0]);
    near["max"] = json!(config.near_lods_cap());
    near["handoffs"] = json!(handoffs.iter().len());
    near["handoff_draws"] = json!(handoffs.iter().map(|draws| draws.len()).sum::<usize>());
    near["colliders"] = json!(counts[0][4]);
    near["clipped"] = json!(clipped);
    let mut far = level_counts(counts[1]);
    far["selected"] = json!(selected[1]);
    let held = diagnostics
        .get(&HELD_PARTNERS)
        .and_then(Diagnostic::value)
        .unwrap_or_default() as usize;
    far["partners_waiting"] = json!(held);
    far["max"] = json!(config.far_lods_cap());
    let health = ipfs.far_lod_status();
    far["missing"] = json!(health.missing);
    far["failures"] = json!(health.failures);
    far["paused_s"] = json!(health.paused_for.map(|left| left.as_secs()));
    let rings = config.rings();
    let rings = json!({
        "live": rings.live,
        "live_keep": rings.live_keep,
        "near": rings.near_start,
        "near_keep": rings.near_keep,
        "far_start": rings.far_start,
        "far": rings.far,
    });
    input.reply_ok(
        json!({"tint": tint.0, "hysteresis": margin.0, "rings": rings, "near": near, "far": far})
            .to_string(),
    );
}

fn level_counts([waiting, loading, shown, none, _]: [u32; 5]) -> serde_json::Value {
    json!({"waiting": waiting, "loading": loading, "shown": shown, "none": none})
}

/// One stand-in of one scene: the root its visual containers and, for a near LOD, its colliders
/// root ([`StandInColliders`]) hang from, at the scene's base parcel (a near LOD's once its
/// entity definition is loaded, a far LOD's as the realm listed it). While it exists the scene's
/// hash ranks its downloads in the LOD tier (the hooks), below every live scene's; once the scene
/// spawns, its own registration takes the hash to the scene tier. A scene may have a near and a
/// far one at once; the priority registrations are counted.
#[derive(Component)]
#[component(on_insert = register_lod_hash, on_replace = release_lod_hash)]
pub struct SceneLod {
    pub hash: String,
    pub(crate) level: LodLevel,
    /// the realm's urn for the scene, when it gave one: a city loader's carries the content base
    /// url. The near LOD loads the entity definition by it
    urn: Option<String>,
    /// the base parcel the realm listed for the scene (`ScenePointers::base`), which a far LOD is
    /// placed at: its mesh is relative to it
    base: Option<IVec2>,
    /// the scene's parcels: those the realm's pointers name within the level's ring (the near
    /// LOD's keep ring, the scan ring), which are all its partition needs; a near LOD's become all
    /// of them except confirmed conflicts once its entity definition is loaded. A far LOD's track the scan ring
    /// (`Rings::scan`) and change together with its material clip.
    pub parcels: Vec<IVec2>,
    /// Original near definition or far listing while clipped. Its connected regions
    /// determine height even when a parcel is out of range or changes hands.
    unclipped: Option<Arc<[IVec2]>>,
    /// A pair has a single tile owner, the originals with their current clip.
    paired_far: bool,
    pub state: LodState,
    pub visuals: Visuals,
}

impl SceneLod {
    /// Only a resolved contradiction can shrink a definition. A missing scan entry,
    /// unknown pointer or parcel beyond the currently known realm bounds cannot.
    fn reconcile_near(&mut self, pointers: &ScenePointers) -> bool {
        let keep = |parcel: &IVec2| !changed_parcel(pointers, &self.hash, *parcel);
        if let Some(full) = &self.unclipped {
            let mut retained = full.iter().copied().filter(keep);
            if retained.clone().eq(self.parcels.iter().copied()) {
                return false;
            }
            self.parcels.clear();
            self.parcels.extend(&mut retained);
            if full.len() == self.parcels.len() {
                self.unclipped = None;
            }
        } else {
            if self.parcels.iter().all(keep) {
                return false;
            }
            let clipped = self.parcels.iter().copied().filter(keep).collect();
            self.unclipped = Some(std::mem::replace(&mut self.parcels, clipped).into());
        }
        true
    }

    /// Its visuals cover the scene's parcels, alone or as part of a group.
    pub fn shown(&self) -> bool {
        matches!(self.visuals, Visuals::Shown)
    }

    /// Committed tile exclusion. Loading and hidden far partners reserve no extra tiles.
    /// A pair can switch levels only if their footprints match.
    pub fn covered_parcels(&self) -> &[IVec2] {
        if self.shown() && !self.paired_far {
            &self.parcels
        } else {
            &[]
        }
    }
}

pub enum LodState {
    /// not started: no partition yet, (near) the scene past the start ring, or (far) no mesh
    /// offered yet (the GPU's BC support not reported)
    Pending,
    /// (near) the scene's entity definition is loading, as the live scene loads it; the root holds
    /// the handle too (`SceneEntityDefinitionHandle`), which the containers' loads read
    Definition(Handle<EntityDefinition>),
    /// (near) the descriptor is loading
    Descriptor {
        definition: Handle<EntityDefinition>,
        descriptor: Handle<Descriptor>,
    },
    /// the models are known: a near LOD's colliders part is loading or built, a far LOD's one
    /// model is its mesh. The visuals follow their own rule ([`Visuals`])
    Ready(Vec<StandInModel>),
    /// nothing to stand in: no descriptor, a definition or descriptor that could not load, no
    /// model the scene deployed, no retained parcels, or (far) no mesh offered. Within the
    /// level's band only a return of disputed parcels retries the definition.
    Nothing,
}

/// A model the descriptor places, by the scene's file name for it; a far LOD's mesh, by its url.
#[derive(Clone)]
pub struct StandInModel {
    file: String,
    transform: Transform,
}

/// The visuals of a stand-in whose models are known ([`LodState::Ready`]).
#[derive(Clone, Copy)]
pub enum Visuals {
    /// not drawn: not in view, outside the level's band, or no free place
    Off,
    /// the visual containers are loading and processing; the root stays hidden until each is
    /// done
    Loading,
    Shown,
    /// No drawable mesh, including completed containers without a scene material.
    /// After a service outage a far LOD retries in place unless the server
    /// is known to lack its mesh. A near LOD retries when it spawns again
    /// after leaving the keep ring.
    Nothing,
}

impl Visuals {
    /// Takes a place under the near LOD count.
    fn started(&self) -> bool {
        matches!(self, Visuals::Loading | Visuals::Shown)
    }
}

/// The root of a stand-in's colliders part: a hidden child of the stand-in's root, with the
/// collider data its models' colliders join and a resource lookup of its own. Its meshes, held in
/// main-world memory only, are never handed to a visual container, because the shared mesh cache
/// keys them as not drawn.
#[derive(Component)]
pub struct StandInColliders;

/// `{sceneId}_InitialSceneState.json`: the scene's models by content hash, each at its transform
/// relative to the base parcel, in SDK coordinates. It lists only glTFs the scene deployed: a
/// model the scene loads from a url, a primitive mesh, text and materials the scene's code sets
/// are not in it.
#[derive(Asset, TypePath, Deserialize)]
pub struct Descriptor {
    assets: Vec<DescriptorAsset>,
}

#[derive(Deserialize)]
struct DescriptorAsset {
    hash: String,
    position: Xyz,
    rotation: Xyzw,
    scale: Xyz,
}

#[derive(Deserialize, Clone, Copy)]
struct Xyz {
    x: f32,
    y: f32,
    z: f32,
}

#[derive(Deserialize, Clone, Copy)]
struct Xyzw {
    x: f32,
    y: f32,
    z: f32,
    w: f32,
}

impl DescriptorAsset {
    /// The conversion a scene's `Transform` component gets, its guards included: a value that
    /// is not finite (an out-of-range number reads as infinity) falls back as it does there.
    fn transform(&self) -> Transform {
        DclTransformAndParent {
            translation: DclTranslation([self.position.x, self.position.y, self.position.z]),
            rotation: DclQuat([
                self.rotation.x,
                self.rotation.y,
                self.rotation.z,
                self.rotation.w,
            ]),
            scale: Vec3::new(self.scale.x, self.scale.y, self.scale.z),
            parent: SceneEntityId::ROOT,
        }
        .to_bevy_transform()
    }
}

/// Reads a descriptor; picked by the asset type, whatever the url's extension.
#[derive(Default)]
struct DescriptorLoader;

impl AssetLoader for DescriptorLoader {
    type Asset = Descriptor;
    type Settings = ();
    type Error = anyhow::Error;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &Self::Settings,
        _load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        Ok(serde_json::from_slice(&bytes)?)
    }
}

fn register_lod_hash(world: DeferredWorld, context: HookContext) {
    let (Some(ipfs), Some(lod)) = (
        world.get_resource::<IpfsResource>(),
        world.get::<SceneLod>(context.entity),
    ) else {
        return;
    };
    let key = world
        .get::<Partition>(context.entity)
        .map_or(LoadPriority::LOD_PENDING, |partition| {
            partition.0.load_priority(Tier::Lod)
        });
    ipfs.register_download_priority(&lod.hash, key);
}

fn release_lod_hash(world: DeferredWorld, context: HookContext) {
    let (Some(ipfs), Some(lod)) = (
        world.get_resource::<IpfsResource>(),
        world.get::<SceneLod>(context.entity),
    ) else {
        return;
    };
    ipfs.release_download_priority(&lod.hash);
}

/// A live scene whose content has been on screen. Its stand-in is not wanted again even if the
/// content stops showing for a while (an in-client imposter bake, say): a stand-in would then
/// draw over the live content.
#[derive(Component)]
pub struct ContentWasShown;

fn mark_shown_scenes(
    mut commands: Commands,
    scenes: Query<(Entity, &RendererSceneContext), Without<ContentWasShown>>,
) {
    for (entity, context) in &scenes {
        if context.content_shown() {
            commands.entity(entity).try_insert(ContentWasShown);
        }
    }
}

/// Desired coverage within the scan ring of the player's parcel (`Rings::scan`), by hash, from the
/// realm's pointers: the urn, the base parcel, the ring of the nearest parcel (the ring
/// `scene_partition` measures), the parcels within the scan ring and whether a far LOD fits
/// them. Read again only when the player's parcel, the scan ring, the pointers, the preview state
/// or the imposters' tile layout changes.
#[derive(Default)]
struct ScenesInRange {
    /// what the scenes were read for: the player's parcel, the scan ring, the pointers'
    /// generation and preview
    read_for: Option<(IVec2, u16, u64, bool)>,
    scenes: HashMap<String, InRange>,
}

struct InRange {
    urn: Option<String>,
    base: Option<IVec2>,
    ring: u16,
    parcels: Vec<IVec2>,
    /// a far LOD may stand in: the base parcel is known, which places its mesh, and the parcels
    /// within the ring fit the imposter tiles (`far_lod_fits`)
    far_fits: bool,
}

impl ScenesInRange {
    fn read(
        &mut self,
        center: IVec2,
        scan: u16,
        is_preview: bool,
        pointers: &ScenePointers,
        tiling: &ImposterTiling,
    ) {
        self.read_for = Some((center, scan, pointers.generation(), is_preview));
        self.scenes.clear();
        if is_preview || pointers.min() == IVec2::MAX {
            return;
        }
        let ring = IVec2::splat(scan as i32);
        let min = (center - ring).max(pointers.min());
        let max = (center + ring).min(pointers.max());
        for x in min.x..=max.x {
            for y in min.y..=max.y {
                let parcel = IVec2::new(x, y);
                if let Some(PointerResult::Exists { hash, urn }) = pointers.get(parcel) {
                    let distance = (parcel - center).abs().max_element() as u16;
                    let scene = self.scenes.entry(hash.clone()).or_insert_with(|| InRange {
                        urn: urn.clone(),
                        base: pointers.base(hash),
                        ring: u16::MAX,
                        parcels: Vec::new(),
                        far_fits: false,
                    });
                    scene.ring = scene.ring.min(distance);
                    scene.parcels.push(parcel);
                }
            }
        }
        for scene in self.scenes.values_mut() {
            scene.far_fits = scene.base.is_some() && far_lod_fits(tiling, &scene.parcels);
        }
    }
}

/// Which scenes have which stand-in, in a realm (never in preview), for a scene whose content
/// has not been on screen. A near LOD while a parcel of it is within the near keep ring; only one
/// within the start ring starts (`start_scene_lods`), and one between the two rings is kept, or
/// waits. A far LOD while its scene is within the far ring, the realm listed its base parcel and
/// its parcels within the scan ring fit the imposter tiles, whether or not a near LOD of the scene
/// shows. A stand-in goes when its scene's content is first shown, when the scene leaves its
/// band, or when the realm's pointers no longer name it. A far LOD follows the scan ring.
/// Its edge follows the imposter tiles with no hysteresis: see `FAR_LOD_MAX_TILE_LEVEL`.
/// A scene that refuses the local player as banned (`bans`) has no stand-in, near or far: it is
/// never live, so a stand-in would show the place, and block the player, for as long as the ban
/// stands. One it has goes with the refusal and comes back with a fresh admission.
fn update_scene_lods(
    mut commands: Commands,
    preview: Res<PreviewMode>,
    bans: comms::SceneBanGate,
    focus: Query<&GlobalTransform, With<PrimaryUser>>,
    pointers: Res<ScenePointers>,
    live_scenes: Res<LiveScenes>,
    contexts: Query<(&RendererSceneContext, Has<ContentWasShown>)>,
    mut lods: Query<(Entity, &mut SceneLod)>,
    tiling: Res<ImposterTiling>,
    ipfs: Res<IpfsResource>,
    config: Res<AppConfig>,
    mut in_range: Local<ScenesInRange>,
    handoffs: Query<(Entity, Ref<SceneHandoff>, &Partition)>,
    realm: Res<common::structs::CurrentRealm>,
    mut clips: StandInClips,
) {
    let Ok(focus) = focus.single() else {
        return;
    };
    let rings = config.rings();
    let center = vec3_to_parcel(focus.translation());
    let ownership_changed = in_range.read_for.map(|key| key.2) != Some(pointers.generation());
    let rescan = in_range.read_for
        != Some((
            center,
            rings.scan(),
            pointers.generation(),
            preview.is_preview,
        ))
        || tiling.is_changed();
    if rescan {
        in_range.read(center, rings.scan(), preview.is_preview, &pointers, &tiling);
    }
    let scenes = &in_range.scenes;
    // no far LOD can be offered this session, or none may show (Distant Scene Rendering off or
    // a far LOD count of 0): none is kept or spawned
    let far_off = ipfs.far_lods_off() || config.far_lods_cap() == 0;

    let shown = |hash: &str| {
        live_scenes
            .scenes
            .get(hash)
            .and_then(|entity| contexts.get(*entity).ok())
            .is_some_and(|(context, was_shown)| was_shown || context.content_shown())
    };
    let handoffs_changed = handoffs.iter().any(|(_, h, _)| h.is_changed());
    // A far mesh is clipped to its current parcels. A partial mesh cannot
    // replace the handoff, so don't reserve a download or visual slot for it.
    let covers_handoff = |hash: &str, parcels: &[IVec2]| {
        handoffs
            .iter()
            .all(|(_, h, _)| h.hash != hash || h.parcels.iter().all(|p| parcels.contains(p)))
    };
    // Record whether each level could still supply geometry. When both
    // fail, return the parcels to imposters instead of freezing them forever.
    let mut existing: HashMap<(&str, LodLevel), Visuals> = HashMap::new();
    for (entity, mut lod) in &mut lods {
        let scene = scenes.get_key_value(lod.hash.as_str());
        let keep = !shown(&lod.hash)
            && !bans.is_banned(&lod.hash)
            && match lod.level {
                LodLevel::Near => scene.is_some_and(|(_, scene)| scene.ring <= rings.near_keep),
                LodLevel::Far => {
                    !far_off
                        && scene.is_some_and(|(_, scene)| {
                            scene.ring <= rings.far
                                && scene.far_fits
                                && (!rescan || scene.base == lod.base)
                                // The current draw and its refreshed clip must both cover the
                                // handoff before this slot can be kept across a rescan.
                                && ((!handoffs_changed && !lod.is_changed())
                                    || covers_handoff(&lod.hash, &lod.parcels))
                                && (!rescan || covers_handoff(&lod.hash, &scene.parcels))
                        })
                }
            };
        if let (true, Some((hash, scene))) = (keep, scene) {
            // until its entity definition gives all of them, a near LOD's parcels are those
            // within the keep ring now: its partition, and so whether it starts, reads them
            let unknown = matches!(lod.state, LodState::Pending | LodState::Definition(_));
            if lod.level == LodLevel::Near && unknown {
                let parcels = near_parcels(&scene.parcels, center, rings.near_keep);
                if lod.parcels != parcels {
                    lod.parcels = parcels;
                }
            } else if ownership_changed && lod.level == LodLevel::Near {
                let was_clipped = lod.unclipped.is_some();
                if matches!(lod.state, LodState::Nothing) {
                    // Only a fully disputed definition can recover on a pointer change.
                    if was_clipped && lod.parcels.is_empty() && lod.reconcile_near(&pointers) {
                        lod.unclipped = None;
                        lod.state = LodState::Pending;
                    }
                } else if lod.reconcile_near(&pointers) {
                    if lod.parcels.is_empty() {
                        // No regions means unbounded drawing. A stale listing can still name
                        // the scene outside its definition, so retire both parts until it agrees.
                        lod.state = LodState::Nothing;
                        lod.visuals = Visuals::Off;
                        commands
                            .entity(entity)
                            .despawn_related::<Children>()
                            .remove::<StandInBounds>()
                            .try_insert((
                                Visibility::Hidden,
                                SceneResourceLookup::default(),
                                ComponentTracker::default(),
                            ));
                    } else {
                        clips.refresh(entity, &lod);
                        if was_clipped != lod.unclipped.is_some() {
                            clips.sync_colliders(&mut commands, entity, &lod);
                        }
                    }
                }
            } else if rescan && lod.level == LodLevel::Far {
                let full = pointers.full_footprint(hash, scene.parcels.len());
                if lod.parcels != scene.parcels || lod.unclipped != full {
                    lod.parcels.clone_from(&scene.parcels);
                    lod.unclipped = full;
                    clips.refresh(entity, &lod);
                }
            }
            let visuals = if matches!(lod.state, LodState::Nothing) {
                Visuals::Nothing
            } else {
                lod.visuals
            };
            existing.insert((hash.as_str(), lod.level), visuals);
            continue;
        }
        // its containers go with it, and release their models (`gltf_container`'s observers)
        commands.entity(entity).despawn();
    }

    for (hash, scene) in scenes {
        if shown(hash) || bans.is_banned(hash) {
            continue;
        }
        let near = scene.ring <= rings.near_keep;
        let far = !far_off && scene.ring <= rings.far && scene.far_fits;
        for (level, wanted) in [(LodLevel::Near, near), (LodLevel::Far, far)] {
            if !wanted || existing.contains_key(&(hash.as_str(), level)) {
                continue;
            }
            let parcels = match level {
                LodLevel::Near => near_parcels(&scene.parcels, center, rings.near_keep),
                LodLevel::Far if !covers_handoff(hash, &scene.parcels) => continue,
                LodLevel::Far => scene.parcels.clone(),
            };
            existing.insert((hash.as_str(), level), Visuals::Off);
            let unclipped = match level {
                LodLevel::Near => None,
                LodLevel::Far => pointers.full_footprint(hash, parcels.len()),
            };
            commands.spawn((
                SceneLod {
                    hash: hash.clone(),
                    level,
                    urn: scene.urn.clone(),
                    base: scene.base,
                    parcels,
                    unclipped,
                    paired_far: false,
                    state: LodState::Pending,
                    visuals: Visuals::Off,
                },
                Transform::default(),
                Visibility::Hidden,
                // what the live container systems keep on a scene root
                SceneResourceLookup::default(),
                ComponentTracker::default(),
            ));
        }
    }

    let cap = config.near_lods_cap();
    let over_cap = handoffs.iter().len() > cap;
    let mut retained = Vec::new();
    for (entity, handoff, partition) in &handoffs {
        let hash = handoff.hash.as_str();
        let near = existing.get(&(hash, LodLevel::Near));
        let far = existing.get(&(hash, LodLevel::Far));
        // in_draw_band prevents new starts behind the camera. A started
        // load can still finish there, so cover a quick turn back.
        let waiting_behind = partition.0.is_behind
            && !near.is_some_and(Visuals::started)
            && !far.is_some_and(Visuals::started);
        if realm.is_changed()
            || waiting_behind
            || near.is_none()
            || (matches!(near, Some(Visuals::Nothing))
                && matches!(far, None | Some(Visuals::Nothing)))
            || (pointers.is_changed()
                && handoff
                    .parcels
                    .iter()
                    .any(|&p| changed_parcel(&pointers, hash, p)))
        {
            commands.entity(entity).despawn();
        } else if over_cap {
            retained.push((entity, partition));
        }
    }
    for entity in handoff_evictions(retained, cap) {
        commands.entity(entity).despawn();
    }
}

/// A scene's parcels within the near keep ring of `center`: a near LOD's until its entity
/// definition gives all of them.
fn near_parcels(parcels: &[IVec2], center: IVec2, near_keep: u16) -> Vec<IVec2> {
    parcels
        .iter()
        .copied()
        .filter(|parcel| (*parcel - center).abs().max_element() <= near_keep as i32)
        .collect()
}

type LodRow<'a> = (Entity, &'a SceneLod, Option<&'a Partition>);

/// Whether a stand-in that has not started may start. A near LOD within the start ring,
/// whatever the facing: the ring bounds how many start, and each loads its colliders part and
/// nothing drawn. A far LOD wherever it exists (`update_scene_lods` keeps it to its band): starting
/// only names its mesh.
fn may_start(level: LodLevel, partition: Option<&Partition>, rings: &Rings) -> bool {
    partition.is_some_and(|partition| match level {
        LodLevel::Near => partition.0.parcel_distance <= rings.near_start,
        LodLevel::Far => true,
    })
}

/// Whether a stand-in's visuals may start where its scene is, not wholly behind the camera: a
/// near LOD within its start ring, a far LOD in its own band, as a fallback or for a pair.
fn in_draw_band(level: LodLevel, partition: &Partition, needs_far: bool, rings: &Rings) -> bool {
    !partition.0.is_behind
        && match level {
            LodLevel::Near => partition.0.parcel_distance <= rings.near_start,
            LodLevel::Far => partition.0.parcel_distance >= rings.far_start || needs_far,
        }
}

/// How many rings farther than a newcomer a started stand-in in view must be to make way for it
/// when every place is taken. More than one, so a step across a parcel edge, which moves each
/// scene's ring by at most one, never reverses a swap: the stand-in that made way is still no
/// nearer than the one that took its place. The margin is against parcel steps only, not facing:
/// when the nearer one goes behind the camera the farther one takes the place back, and gives it
/// up again once the nearer one is in view, each a reload from the cache.
const IN_VIEW_MAKE_WAY_RINGS: u16 = 2;

/// Retire scenes behind the camera first, then the farthest in each group.
fn eviction_order(key: LoadPriority) -> (bool, std::cmp::Reverse<LoadPriority>) {
    (!key.is_behind, std::cmp::Reverse(key))
}

struct VisualChanges {
    start: Vec<Entity>,
    stop: Vec<Entity>,
    held_partners: usize,
}

/// The visuals of `level` to start and to stop this frame, keeping at most `max` started. Those
/// whose models are known and that are in the level's band (`in_draw_band`) start, nearest first
/// (by the download key: ring, then distance), while there is a free place. With none free, one
/// started behind the camera makes way for each in view, then one in view at least two rings
/// farther than the newcomer ([`IN_VIEW_MAKE_WAY_RINGS`]), the farthest first. Once the count is
/// lowered, the farthest over it stop, those behind the camera first.
/// A far partner for a scene in `covered` comes after any scene without near coverage.
/// Apply the distance and facing rules within each class. Visuals with no partition yet
/// are kept. At most `max_starts` start.
fn visual_changes(
    lods: &[LodRow<'_>],
    level: LodLevel,
    max: usize,
    needs_far: &HashSet<&str>,
    covered: &HashSet<&str>,
    rings: &Rings,
    max_starts: usize,
) -> VisualChanges {
    // Evict a redundant far level before sacrificing a scene's only coverage.
    let mut started = lods
        .iter()
        .filter(|(_, lod, _)| lod.level == level && lod.visuals.started())
        .map(|(entity, lod, partition)| {
            let key = partition.map(|partition| partition.0.load_priority(Tier::Lod));
            (covered.contains(lod.hash.as_str()), key, *entity)
        })
        .collect::<Vec<_>>();
    let mut count = started.len();
    started.retain(|(_, key, _)| key.is_some());
    started.sort_by_key(|(partner, key, _)| {
        (
            level == LodLevel::Far && !*partner,
            key.is_some_and(|key| !key.is_behind),
            std::cmp::Reverse(*key),
            // A ready far mesh breaks ties only. It must not keep near detail
            // from a closer scene or defeat the two-ring eviction margin.
            !*partner,
        )
    });
    let mut evictable = started.into_iter().peekable();

    let mut candidates = lods
        .iter()
        .filter(|(_, lod, _)| {
            lod.level == level
                && matches!(lod.state, LodState::Ready(_))
                && matches!(lod.visuals, Visuals::Off)
        })
        .filter_map(|(entity, lod, partition)| {
            partition
                .filter(|partition| {
                    in_draw_band(
                        level,
                        partition,
                        needs_far.contains(lod.hash.as_str()),
                        rings,
                    )
                })
                .map(|partition| {
                    (
                        level == LodLevel::Far && covered.contains(lod.hash.as_str()),
                        partition.0.load_priority(Tier::Lod),
                        *entity,
                    )
                })
        })
        .collect::<Vec<_>>();
    candidates.sort_by_key(|(partner, key, _)| (*partner, *key));

    // Both levels share the scene's download key. The queue would admit a
    // nearby partner ahead of a distant scene's only mesh, even with spare
    // visual slots. Wait for first coverage, including starts in this batch.
    let mut waiting = 0;
    if let Some(first_partner) = candidates.iter().position(|(partner, ..)| *partner) {
        if first_partner != 0
            || lods.iter().any(|(_, lod, _)| {
                lod.level == LodLevel::Far
                    && matches!(lod.visuals, Visuals::Loading)
                    && !covered.contains(lod.hash.as_str())
            })
        {
            waiting = candidates.len() - first_partner;
            candidates.truncate(first_partner);
        }
    }

    let mut stop = Vec::new();
    while count > max {
        let Some((_, _, entity)) = evictable.next() else {
            break;
        };
        stop.push(entity);
        count -= 1;
    }
    let mut start = Vec::new();
    for (candidate_partner, candidate_key, entity) in candidates.into_iter().take(max_starts) {
        if count < max {
            start.push(entity);
            count += 1;
            continue;
        }
        match evictable.next_if(|(partner, key, _)| {
            if level == LodLevel::Far && *partner != candidate_partner {
                return *partner;
            }
            key.is_some_and(|key| {
                key.is_behind
                    || key.parcel_distance
                        >= candidate_key
                            .parcel_distance
                            .saturating_add(IN_VIEW_MAKE_WAY_RINGS)
            })
        }) {
            Some((_, _, made_way)) => {
                stop.push(made_way);
                start.push(entity);
            }
            None => break,
        }
    }
    VisualChanges {
        start,
        stop,
        held_partners: waiting,
    }
}

/// The visuals to start and to stop this frame: near LODs under the near LOD count, then far LODs
/// under the far LOD count, at most `far_max_starts` of them starting. A far LOD can stand in
/// for missing near visuals or join a ready set outside the live ring. Only a near set
/// that survives this frame can cover the scene if its far partner yields its place.
fn lod_visual_changes(
    lods: &[LodRow<'_>],
    rings: &Rings,
    (near_cap, far_cap): (usize, usize),
    far_max_starts: usize,
) -> VisualChanges {
    let far_shown = lods
        .iter()
        .filter(|(_, lod, _)| lod.level == LodLevel::Far && lod.shown())
        .map(|(_, lod, _)| lod.hash.as_str())
        .collect();
    let mut changes = visual_changes(
        lods,
        LodLevel::Near,
        near_cap,
        &HashSet::new(),
        &far_shown,
        rings,
        usize::MAX,
    );
    let covered: HashSet<_> = lods
        .iter()
        .filter(|(entity, lod, _)| {
            lod.level == LodLevel::Near && lod.shown() && !changes.stop.contains(entity)
        })
        .map(|(_, lod, _)| lod.hash.as_str())
        .collect();
    let needs_far: HashSet<&str> = lods
        .iter()
        .filter(|(entity, lod, partition)| {
            let Some(partition) =
                partition.filter(|p| lod.level == LodLevel::Near && !p.0.is_behind)
            else {
                return false;
            };
            if partition.0.parcel_distance > rings.near_start {
                return partition.0.parcel_distance <= rings.near_keep;
            }
            match (&lod.state, &lod.visuals) {
                (LodState::Ready(_), Visuals::Off) => !changes.start.contains(entity),
                (LodState::Ready(_), Visuals::Loading) => changes.stop.contains(entity),
                (LodState::Ready(_), Visuals::Shown) => {
                    partition.0.parcel_distance > rings.live || changes.stop.contains(entity)
                }
                (LodState::Ready(_), Visuals::Nothing) | (LodState::Nothing, _) => true,
                _ => false,
            }
        })
        .map(|(_, lod, _)| lod.hash.as_str())
        .collect();
    let far = visual_changes(
        lods,
        LodLevel::Far,
        far_cap,
        &needs_far,
        &covered,
        rings,
        far_max_starts,
    );
    changes.start.extend(far.start);
    changes.stop.extend(far.stop);
    changes.held_partners = far.held_partners;
    changes
}

/// Starts a stand-in once it may (`may_start`). A far LOD names the mesh the variants client
/// offers for the scene's hash and goes at the base parcel the realm listed, under the scene's
/// hash so its download ranks with the scene's: one request, with no entity definition. One the
/// client does not offer (none on the server this session, BC support or the content context not
/// known yet, ...) waits or has nothing to show; while one is not known yet, the others wait
/// for the next frame without asking. The download itself starts with the visuals
/// (`update_lod_visuals`). A near LOD loads the scene's entity definition as the live scene does, then
/// the descriptor, then gives each model the descriptor names among the scene's deployed files a
/// colliders-part container under a colliders root ([`StandInColliders`]). The visuals start
/// apart (`update_lod_visuals`).
fn start_scene_lods(
    mut commands: Commands,
    mut lods: Query<(Entity, &mut SceneLod, Option<&Partition>)>,
    definitions: Res<Assets<EntityDefinition>>,
    mut pointers: ResMut<ScenePointers>,
    descriptors: Res<Assets<Descriptor>>,
    live_scenes: Res<LiveScenes>,
    contexts: Query<(), With<RendererSceneContext>>,
    ipfas: IpfsAssetServer,
    config: Res<AppConfig>,
    // absent without the render storage-buffer assets (tests), as for the live scene's bounds
    mut storage_buffers: Option<ResMut<Assets<ShaderStorageBuffer>>>,
) {
    let rings = config.rings();
    // set once a far LOD's source is not known yet: the answer is the same for every scene
    let mut far_not_yet = false;
    for (root, lod, partition) in lods.iter_mut() {
        let lod = lod.into_inner();
        match &lod.state {
            LodState::Pending => {
                if !may_start(lod.level, partition, &rings) {
                    continue;
                }
                // a near LOD's descriptor is under the variants base, known once it settles
                if lod.level == LodLevel::Near && ipfas.ipfs().bevy_variants_pending() {
                    continue;
                }
                if lod.level == LodLevel::Far {
                    // `update_scene_lods` makes a far LOD only for a scene with a listed base
                    let Some(base) = lod.base else {
                        lod.state = LodState::Nothing;
                        continue;
                    };
                    if far_not_yet {
                        continue;
                    }
                    let url = match ipfas.ipfs().bevy_far_lod(&lod.hash) {
                        FarLodSource::Url(url) => url,
                        FarLodSource::NotYet => {
                            far_not_yet = true;
                            continue;
                        }
                        FarLodSource::Unavailable(reason) => {
                            debug!("{}: no far LOD: {reason}", lod.hash);
                            lod.state = LodState::Nothing;
                            continue;
                        }
                    };
                    // the one mesh, a url loaded under the scene's hash so its download ranks
                    // under it. Nothing walks on a far LOD: it has no colliders part
                    commands.entity(root).insert((
                        placement(base, lod, storage_buffers.as_deref_mut()),
                        StandInContent(lod.hash.clone()),
                    ));
                    lod.state = LodState::Ready(vec![StandInModel {
                        file: url,
                        transform: Transform::IDENTITY,
                    }]);
                    continue;
                }
                // the live scene loads the same handle: the entity file is fetched once
                let definition = match &lod.urn {
                    Some(urn) => match ipfas.load_urn::<EntityDefinition>(urn) {
                        Ok(definition) => definition,
                        Err(e) => {
                            debug!("{}: no near LOD: {e}", lod.hash);
                            lod.state = LodState::Nothing;
                            continue;
                        }
                    },
                    None => ipfas.load_hash::<EntityDefinition>(&lod.hash),
                };
                // the scene's Bevy variants manifest, alongside its entity file: the stand-in
                // loads the same converted files the live scene will
                ipfas
                    .ipfs()
                    .request_bevy_variants(&lod.hash, VariantEntityKind::Scene);
                commands
                    .entity(root)
                    .insert(SceneEntityDefinitionHandle(definition.clone()));
                lod.state = LodState::Definition(definition);
            }
            LodState::Definition(handle) => {
                let handle = handle.clone();
                match ipfas.load_state(handle.id()) {
                    LoadState::Loaded => (),
                    LoadState::Failed(e) => {
                        debug!("{}: no near LOD: entity definition: {e}", lod.hash);
                        lod.state = LodState::Nothing;
                        continue;
                    }
                    _ => continue,
                }
                let Some((definition, (base, parcels))) = definitions
                    .get(handle.id())
                    .and_then(|definition| Some((definition, scene_placement(definition)?)))
                else {
                    debug!(
                        "{}: no near LOD: no scene in its entity definition",
                        lod.hash
                    );
                    lod.state = LodState::Nothing;
                    continue;
                };
                // The definition can precede or follow a partial listing. Only the
                // realm can supply the base that admits a far mesh.
                pointers.set_placement(&lod.hash, None, &parcels);
                // The pointer change may predate the definition download.
                lod.parcels = parcels;
                lod.reconcile_near(&pointers);
                if lod.parcels.is_empty() {
                    lod.state = LodState::Nothing;
                    continue;
                }
                // the scene's files resolve through its content collection. A live scene has
                // registered it already (`load_scene_json`) and may have added files to it while
                // running, which registering it again would drop
                let live = live_scenes
                    .scenes
                    .get(&lod.hash)
                    .is_some_and(|scene| contexts.contains(*scene));
                if !live {
                    ipfas.ipfs().add_collection(
                        definition.id.clone(),
                        definition.content.clone(),
                        None,
                        definition.metadata.as_ref().map(ToString::to_string),
                    );
                }
                commands
                    .entity(root)
                    .insert(placement(base, lod, storage_buffers.as_deref_mut()));
                // a url the scene does not deploy, loaded under the scene's content path so it
                // ranks with the stand-in's other downloads
                let Some(url) = ipfas.ipfs().bevy_lod_descriptor(&lod.hash) else {
                    debug!("{}: no near LOD: bevy variants off", lod.hash);
                    lod.state = LodState::Nothing;
                    continue;
                };
                lod.state = match ipfas.load_content_file::<Descriptor>(&url, &lod.hash) {
                    Ok(descriptor) => LodState::Descriptor {
                        definition: handle,
                        descriptor,
                    },
                    Err(e) => {
                        debug!("{}: no near LOD: {e}", lod.hash);
                        LodState::Nothing
                    }
                };
            }
            LodState::Descriptor {
                definition,
                descriptor,
            } => {
                match ipfas.load_state(descriptor.id()) {
                    LoadState::Loaded => (),
                    LoadState::Failed(e) => {
                        // most often the pipeline has none for the scene
                        debug!("{}: no near LOD: descriptor: {e}", lod.hash);
                        lod.state = LodState::Nothing;
                        continue;
                    }
                    _ => continue,
                }
                let definition_handle = definition.clone();
                let (Some(definition), Some(descriptor)) = (
                    definitions.get(definition.id()),
                    descriptors.get(descriptor.id()),
                ) else {
                    lod.state = LodState::Nothing;
                    continue;
                };
                let models = stand_in_models(&lod.hash, definition, descriptor);
                if models.is_empty() {
                    lod.state = LodState::Nothing;
                    continue;
                }
                if lod.unclipped.is_none() {
                    spawn_colliders(&mut commands, root, definition_handle, &models);
                }
                lod.state = LodState::Ready(models);
            }
            _ => (),
        }
    }
}

fn spawn_colliders(
    commands: &mut Commands,
    root: Entity,
    definition: Handle<EntityDefinition>,
    models: &[StandInModel],
) {
    let colliders = commands
        .spawn((
            StandInColliders,
            Transform::default(),
            Visibility::Hidden,
            SceneEntityDefinitionHandle(definition),
            SceneResourceLookup::default(),
            ComponentTracker::default(),
            SceneColliderData::default(),
            ChildOf(root),
        ))
        .id();
    spawn_containers(commands, colliders, models, GltfPart::Colliders);
}

/// The most models a stand-in places; past it the rest are skipped, with a warning. Each model
/// is a container in each part.
const MAX_STAND_IN_MODELS: usize = 2048;

/// The models a descriptor places among the files the scene deployed. The descriptor names each
/// by its content hash; a hash the scene deployed under several names is taken under the first in
/// name order. An entry the scene did not deploy is skipped (a model it loads from a url), as is
/// one repeated at the same transform.
fn stand_in_models(
    scene: &str,
    definition: &EntityDefinition,
    descriptor: &Descriptor,
) -> Vec<StandInModel> {
    let mut files: HashMap<&str, &str> = HashMap::new();
    for (file, hash) in definition.content.values() {
        files
            .entry(hash.as_str())
            .and_modify(|first| *first = (*first).min(file.as_str()))
            .or_insert(file.as_str());
    }
    let mut placed = HashSet::new();
    let mut models = Vec::new();
    for asset in &descriptor.assets {
        let Some(file) = files.get(asset.hash.as_str()) else {
            debug!(
                "{scene}: near LOD skips {}: not a file the scene deployed",
                asset.hash
            );
            continue;
        };
        let transform = asset.transform();
        let bits = [
            transform.translation.to_array(),
            transform.scale.to_array(),
            transform.rotation.xyz().to_array(),
        ]
        .map(|v| v.map(f32::to_bits));
        if !placed.insert((asset.hash.as_str(), bits, transform.rotation.w.to_bits())) {
            continue;
        }
        if models.len() == MAX_STAND_IN_MODELS {
            warn!(
                "{scene}: near LOD places its first {MAX_STAND_IN_MODELS} models and skips the rest"
            );
            break;
        }
        models.push(StandInModel {
            file: (*file).to_owned(),
            transform,
        });
    }
    models
}

/// One container per model under `root`, each taking `part` of its model.
fn spawn_containers(
    commands: &mut Commands,
    root: Entity,
    models: &[StandInModel],
    part: GltfPart,
) {
    for (model, id) in models.iter().zip(FIRST_CONTAINER_ID..=u16::MAX) {
        commands.spawn((
            SceneEntity {
                root,
                scene_id: SceneId(root),
                id: SceneEntityId::new(id, 0),
            },
            GltfDefinition::from(PbGltfContainer {
                src: model.file.clone(),
                ..Default::default()
            }),
            part,
            model.transform,
            Visibility::default(),
            ChildOf(root),
        ));
    }
}

/// Starts and stops stand-ins' visuals by `lod_visual_changes`. Starting gives each model a visuals
/// container under the stand-in's root; stopping despawns them, hides the root and empties its
/// resource lookup, so the scene materials go and, once no live scene holds them, the glTFs with
/// their textures and meshes. The colliders part stays. While far LODs are paused (the breaker of
/// `IpfsIo::far_lod_may_request`) none start, and none stops to make way, except for the probe once
/// per cool-down: then one far LOD may start, so at most one makes way for it. Those waiting keep
/// their imposters and those shown stay.
fn update_lod_visuals(
    mut commands: Commands,
    mut lods: Query<(
        Entity,
        &mut SceneLod,
        Option<&Partition>,
        Option<&Children>,
        &mut SceneResourceLookup,
    )>,
    parts: Query<&GltfPart>,
    config: Res<AppConfig>,
    ipfs: Res<IpfsResource>,
    mut seen_recoveries: Local<u32>,
    mut diagnostics: Diagnostics,
) {
    let far_status = ipfs.far_lod_status();
    if far_status.recoveries != *seen_recoveries {
        *seen_recoveries = far_status.recoveries;
        retry_failed_far_lods(
            lods.iter_mut()
                .filter(|(_, lod, ..)| matches!(lod.visuals, Visuals::Nothing))
                .map(|(_, lod, ..)| lod.into_inner()),
            |hash| ipfs.far_lod_missing(hash),
        );
    }
    // while paused no far LOD starts; once the cool-down has run out, one: the probe
    let far_max_starts = match far_status.paused_for {
        None => usize::MAX,
        Some(left) if left.is_zero() => 1,
        Some(_) => 0,
    };
    let changes = lod_visual_changes(
        &lods
            .iter()
            .map(|(entity, lod, partition, ..)| (entity, lod, partition))
            .collect::<Vec<_>>(),
        &config.rings(),
        (config.near_lods_cap(), config.far_lods_cap()),
        far_max_starts,
    );
    diagnostics.add_measurement(&HELD_PARTNERS, || changes.held_partners as f64);
    for root in changes.stop {
        let Ok((_, mut lod, _, children, mut lookup)) = lods.get_mut(root) else {
            continue;
        };
        lod.visuals = Visuals::Off;
        despawn_visuals(&mut commands, children, &parts);
        *lookup = SceneResourceLookup::default();
        commands.entity(root).insert(Visibility::Hidden);
    }
    for root in changes.start {
        let Ok((_, mut lod, ..)) = lods.get_mut(root) else {
            continue;
        };
        let LodState::Ready(models) = &lod.state else {
            continue;
        };
        // the download starts here: the breaker's probe is spent only by one that does
        if lod.level == LodLevel::Far && !ipfs.far_lod_may_request() {
            continue;
        }
        spawn_containers(&mut commands, root, models, GltfPart::Visuals);
        lod.visuals = Visuals::Loading;
    }
}

/// Once far LODs resume after an outage, the far LODs whose mesh did not load meanwhile
/// ([`Visuals::Nothing`]) wait to start again, so the scenes that failed while the LOD service was
/// down are asked for again where the player is, not only after leaving the band. A scene the
/// server has no mesh for stays as it is.
fn retry_failed_far_lods<'a>(
    lods: impl Iterator<Item = &'a mut SceneLod>,
    is_missing: impl Fn(&str) -> bool,
) {
    for lod in lods {
        if lod.level == LodLevel::Far
            && matches!(lod.state, LodState::Ready(_))
            && matches!(lod.visuals, Visuals::Nothing)
            && !is_missing(&lod.hash)
        {
            lod.visuals = Visuals::Off;
        }
    }
}

/// Despawns a stand-in root's visuals containers, leaving its colliders root.
fn despawn_visuals(commands: &mut Commands, children: Option<&Children>, parts: &Query<&GltfPart>) {
    for child in children.into_iter().flat_map(|children| children.iter()) {
        if matches!(parts.get(child), Ok(GltfPart::Visuals)) {
            commands.entity(child).despawn();
        }
    }
}

#[derive(SystemParam)]
struct StandInClips<'w, 's> {
    children: Query<'w, 's, &'static Children>,
    colliders: Query<'w, 's, (), With<StandInColliders>>,
    definitions: Query<'w, 's, &'static SceneEntityDefinitionHandle>,
    roots: Query<'w, 's, (&'static mut StandInBounds, &'static SceneResourceLookup)>,
    buffers: Option<ResMut<'w, Assets<ShaderStorageBuffer>>>,
    materials: Option<ResMut<'w, Assets<SceneMaterial>>>,
    inverted: Option<Res<'w, InvertedMaterials>>,
}

impl StandInClips<'_, '_> {
    fn sync_colliders(&self, commands: &mut Commands, root: Entity, lod: &SceneLod) {
        let LodState::Ready(models) = &lod.state else {
            return;
        };
        if lod.unclipped.is_some() {
            if let Ok(children) = self.children.get(root) {
                for child in children
                    .iter()
                    .filter(|&child| self.colliders.contains(child))
                {
                    commands.entity(child).despawn();
                }
            }
        } else if let Ok(definition) = self.definitions.get(root) {
            spawn_colliders(commands, root, definition.0.clone(), models);
        }
    }

    /// Publish one clip for materials already drawn, their negative-scale copies and any
    /// containers still loading. The caller updates tile exclusion in the same system.
    fn refresh(&mut self, root: Entity, lod: &SceneLod) {
        let Ok((mut bounds, lookup)) = self.roots.get_mut(root) else {
            // Pending roots first get their clip in start_scene_lods.
            return;
        };
        *bounds = lod.clip_bounds(self.buffers.as_deref_mut());
        if let Some(materials) = self.materials.as_deref_mut() {
            for handle in lookup.materials.values() {
                let inverted = self.inverted.as_ref().and_then(|copies| copies.get(handle));
                for handle in std::iter::once(handle).chain(inverted) {
                    if let Some(material) = materials.get_mut(handle) {
                        let ext = &mut material.extension;
                        ext.rebind(&bounds.0, ext.data.distance);
                    }
                }
            }
        }
    }
}

/// Place the root at the base parcel and clip its models to its current footprint.
fn placement(
    base: IVec2,
    lod: &SceneLod,
    storage_buffers: Option<&mut Assets<ShaderStorageBuffer>>,
) -> (Transform, StandInBounds) {
    let origin = base.as_vec2() * PARCEL_SIZE;
    (
        Transform::from_translation(Vec3::new(origin.x, 0.0, -origin.y)),
        lod.clip_bounds(storage_buffers),
    )
}

impl SceneLod {
    fn clip_bounds(
        &self,
        storage_buffers: Option<&mut Assets<ShaderStorageBuffer>>,
    ) -> StandInBounds {
        // Losing a parcel can split a building's region. Keep its original
        // height on both sides of the gap. Disconnected regions may differ.
        let mut counts = HashMap::new();
        if let Some(full) = &self.unclipped {
            for region in scene_regions(full.iter().copied()) {
                for x in region.min.x..=region.max.x {
                    for y in region.min.y..=region.max.y {
                        counts.insert(IVec2::new(x, y), region.count);
                    }
                }
            }
        }
        let regions = scene_regions(self.parcels.iter().copied())
            .into_iter()
            .map(|region| {
                let count = counts.get(&region.min).copied().unwrap_or(region.count);
                BoundRegion::new(region.min, region.max, count)
            })
            .collect::<Vec<_>>();
        StandInBounds(SceneBounds::new(&regions, storage_buffers))
    }
}

/// The scene's base parcel and parcels, read from its `scene.json` as the live scene reads them.
fn scene_placement(definition: &EntityDefinition) -> Option<(IVec2, Vec<IVec2>)> {
    let meta = serde_json::from_value::<SceneMeta>(definition.metadata.clone()?).ok()?;
    let parcel = |pointer: &str| {
        let (x, y) = pointer.split_once(',')?;
        Some(IVec2::new(x.parse().ok()?, y.parse().ok()?))
    };
    let base = parcel(&meta.scene.base)?;
    let parcels = meta
        .scene
        .parcels
        .iter()
        .map(|pointer| parcel(pointer))
        .collect::<Option<Vec<_>>>()?;
    Some((base, parcels))
}

/// Show the visuals together once their containers finish and at least one mesh can draw.
/// If none can, the imposters keep the parcels and the colliders stay.
fn show_scene_lods(
    mut commands: Commands,
    mut lods: Query<(
        Entity,
        &mut SceneLod,
        Option<&Children>,
        &SceneResourceLookup,
    )>,
    containers: Query<(&GltfPart, Option<&GltfProcessed>)>,
    children: Query<&Children>,
    meshes: Query<(), (With<Mesh3d>, With<MeshMaterial3d<SceneMaterial>>)>,
    handoffs: Query<(Entity, &SceneHandoff)>,
    bounds: Query<(&Aabb, &GlobalTransform)>,
    parts: Query<&GltfPart>,
    tint: Res<LodTint>,
    base_materials: Res<Assets<StandardMaterial>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
) {
    let mut ready = HashSet::new();
    let renderers = |root| {
        children
            .get(root)
            .into_iter()
            .flat_map(|list| list.iter())
            .filter(|&entity| matches!(parts.get(entity), Ok(GltfPart::Visuals)))
            .flat_map(|container| children.iter_descendants(container))
            .filter(|&entity| meshes.contains(entity))
    };
    for (root, mut lod, children, lookup) in lods.iter_mut() {
        if !matches!(lod.visuals, Visuals::Loading) {
            continue;
        }
        let Some(children) = children else {
            continue;
        };
        let mut processed = true;
        let mut any_model = false;
        for (part, done) in containers.iter_many(children.collection()) {
            if *part != GltfPart::Visuals {
                continue;
            }
            match done {
                Some(done) => any_model |= done.instance_id.is_some(),
                None => processed = false,
            }
        }
        if !processed {
            continue;
        }
        if any_model && renderers(root).next().is_some() {
            // Both levels may finish in the same command flush.
            if let Some((entity, _)) = handoffs.iter().find(|(_, h)| h.hash == lod.hash) {
                commands.entity(entity).try_despawn();
            }
            lod.visuals = Visuals::Shown;
            ready.insert(root);
            commands.entity(root).insert(Visibility::Inherited);
            if tint.0 {
                apply_tint(true, lod.level, lookup, &base_materials, &mut materials);
            }
        } else {
            lod.visuals = Visuals::Nothing;
            despawn_visuals(&mut commands, Some(children), &parts);
        }
    }
    if ready.is_empty() {
        return;
    }

    let near: HashMap<_, _> = lods
        .iter()
        .filter(|(_, lod, ..)| lod.level == LodLevel::Near && lod.shown())
        .map(|(root, lod, ..)| (lod.hash.as_str(), root))
        .collect();
    for (far, lod, ..) in &lods {
        if lod.level != LodLevel::Far || !lod.shown() {
            continue;
        }
        let Some(&near) = near.get(lod.hash.as_str()) else {
            continue;
        };
        // Start from the side already on screen. If both arrived this frame the
        // camera can select the first draw without a transition.
        let state = match (ready.contains(&near), ready.contains(&far)) {
            (false, false) => continue,
            (true, false) => GroupState::Showing(1),
            (false, true) => GroupState::Showing(0),
            (true, true) => GroupState::Inactive,
        };
        let coarse = renderers(far).collect::<Vec<_>>();
        // Measure only the far mesh so load order cannot change the switch height.
        let height = world_bounds(
            bounds
                .iter_many(&coarse)
                .map(|(aabb, transform)| (*aabb, transform.affine())),
        )
        .map_or(PARCEL_SIZE, |(min, max)| max.y - min.y);
        let fine = renderers(near).collect::<Vec<_>>();
        debug!(
            "{}: pairing {} near and {} far meshes, height {} m",
            lod.hash,
            fine.len(),
            coarse.len(),
            height
        );
        commands.spawn((
            ChildOf(near),
            SceneLodPair { far, height },
            LodHysteresis::default(),
            // The shortest switch distance is half a parcel. At the player's 60°
            // field of view a reference this tall still fits within the screen there.
            LodGroup {
                reference_fov: None,
                ..LodGroup::new(
                    PARCEL_SIZE * 0.5,
                    [Lod::new(1., fine), Lod::new(0., coarse)],
                )
            },
            state,
        ));
    }
}

/// A child of the near root. The roots keep independent streaming lifetimes.
#[derive(Component)]
#[component(on_insert = claim_pair_coverage, on_replace = release_pair_coverage)]
struct SceneLodPair {
    far: Entity,
    height: f32,
}

fn claim_pair_coverage(mut world: DeferredWorld, context: HookContext) {
    let far = world.get::<SceneLodPair>(context.entity).unwrap().far;
    if let Some(mut lod) = world.get_mut::<SceneLod>(far) {
        lod.paired_far = true;
    }
}

// Also runs when the near root leaves range and takes the group with it.
fn release_pair_coverage(mut world: DeferredWorld, context: HookContext) {
    let far = world.get::<SceneLodPair>(context.entity).unwrap().far;
    if let Some(mut lod) = world.get_mut::<SceneLod>(far) {
        lod.paired_far = false;
    }
}

/// Use the screen height of the merged mesh, with a lower threshold for small
/// scenes. Keep the switch inside the residency overlap at the normal FOV:
/// even a flat road needs a near draw and a tower must yield before eviction.
fn switch_distance(height: f32, parcels: usize, rings: &Rings) -> f32 {
    let height = if height.is_finite() && height >= 0. {
        height
    } else {
        PARCEL_SIZE
    };
    let projected = projected_size(height, PLAYER_CAMERA_FOV, DEFAULT_LOD_BIAS);
    let edge = f32::from(rings.far - 1) * PARCEL_SIZE + height * 0.5;
    // Use 25% of the screen height above the cull threshold for one parcel,
    // rising linearly to 50% for eleven or more.
    let cull = (projected / edge).clamp(0.02, 0.999);
    let fraction = 0.25 + 0.25 * (parcels.saturating_sub(1).min(10) as f32 / 10.);
    let distance = lod::switch_distance(projected, cull + (1. - cull) * fraction);
    let outer = f32::from(rings.near_start) * PARCEL_SIZE;
    let inner = (f32::from(rings.live) + 0.5) * PARCEL_SIZE;
    distance.clamp(inner.min(outer), outer)
}

fn update_scene_lod_groups(
    mut commands: Commands,
    config: Res<AppConfig>,
    lods: Query<(&SceneLod, Option<Ref<StandInBounds>>)>,
    mut groups: Query<(Entity, &ChildOf, &mut SceneLodPair, &mut LodGroup)>,
) {
    for (entity, parent, mut pair, mut group) in &mut groups {
        let Ok([(near, near_clip), (far, far_clip)]) = lods.get_many([parent.parent(), pair.far])
        else {
            commands.entity(entity).despawn();
            continue;
        };
        if !near.shown() || !far.shown() {
            commands.entity(entity).despawn();
            continue;
        }
        // A changed pointer can also shrink the originals outside the scan ring.
        let recheck = group.is_added()
            || near_clip.is_some_and(|clip| clip.is_changed())
            || far_clip.is_some_and(|clip| clip.is_changed());
        if recheck {
            // Far parcels come from a unique grid scan. An extra parcel could overlap
            // an imposter on a stale deployment just as a missing one could leave a hole.
            let required: HashSet<_> = near.parcels.iter().copied().collect();
            let complete = required.len() == far.parcels.len()
                && far.parcels.iter().all(|p| required.contains(p));
            let forced = (!complete).then_some(0);
            if group.forced_level != forced {
                group.forced_level = forced;
            }
        }
        if group.forced_level.is_some() {
            continue;
        }
        if recheck {
            // The nearest parcel can move while the switch threshold stays clamped.
            // Refit the pair without rebinding the group's renderers.
            pair.set_changed();
        }
        if recheck || config.is_changed() {
            let distance = switch_distance(pair.height, near.parcels.len(), &config.rings());
            let threshold =
                screen_height(group.size, distance, PLAYER_CAMERA_FOV, DEFAULT_LOD_BIAS);
            if group.levels[0].screen_relative_transition_height != threshold {
                group.levels[0].screen_relative_transition_height = threshold;
            }
        }
    }
}

/// Fit the reference to the camera's final pose before Bevy propagates both
/// transforms. The camera's stored global still describes the previous pose here.
fn position_scene_lod_groups(
    camera: Query<(Entity, &Projection, Option<&ViewUserValue>), With<PrimaryCamera>>,
    settings: Res<LodSettings>,
    margin: Res<SceneLodHysteresis>,
    lods: Query<(&SceneLod, &Transform), Without<SceneLodPair>>,
    mut transforms: ParamSet<(
        TransformHelper,
        Query<(
            &ChildOf,
            Ref<SceneLodPair>,
            &LodGroup,
            &mut LodHysteresis,
            &mut Transform,
        )>,
    )>,
    mut previous: Local<Option<Vec2>>,
) {
    let Ok((view, projection, focus)) = camera.single() else {
        *previous = None;
        return;
    };
    let Ok(camera) = transforms.p0().compute_global_transform(view) else {
        *previous = None;
        return;
    };
    let position = camera.translation().xz();
    let moved = previous.replace(position) != Some(position);
    // The player camera publishes its world-space focus alongside the resolved pose.
    // Yaw moves the eye on a horizontal circle, including pitch and shoulder offsets.
    let orbit = focus
        .filter(|f| f.0.w > 0.)
        .map_or(0., |f| position.distance(f.0.xz()));
    for (parent, pair, group, mut band, mut transform) in &mut transforms.p1() {
        if group.forced_level.is_some() {
            continue;
        }
        let mut fraction = margin.0 / 100.;
        if fraction > 0. && orbit > 0. {
            if let Projection::Perspective(p) = projection {
                let switch = lod::switch_distance(
                    projected_size(group.size, p.fov, settings.bias),
                    group.levels[0].screen_relative_transition_height,
                );
                // On short rings leave at least one metre inside the orbit floor.
                fraction = fraction.max(orbit.min(switch - 1.) / switch);
            }
        }
        band.set_if_neq(LodHysteresis(fraction));
        if !moved && !transform.is_added() && !pair.is_changed() {
            continue;
        }
        let Ok((near, root)) = lods.get(parent.parent()) else {
            continue;
        };
        // Move only the reference so a long scene is equally close at either end.
        let half = Vec2::splat(PARCEL_SIZE * 0.5);
        if let Some(point) = near
            .parcels
            .iter()
            .map(|&parcel| {
                let center = crate::parcel_to_vec3(parcel).xz();
                position.clamp(center - half, center + half)
            })
            .min_by_key(|point| FloatOrd(point.distance_squared(position)))
        {
            transform.set_if_neq(Transform::from_translation(
                Vec3::new(point.x, 0., point.y) - root.translation,
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use bevy::{ecs::system::RunSystemOnce, math::Vec3A};
    use common::partition::PartitionData;

    use super::*;

    impl VisualChanges {
        fn actions(self) -> (Vec<Entity>, Vec<Entity>) {
            (self.start, self.stop)
        }
    }

    fn at_ring(parcel_distance: u16, is_behind: bool) -> Partition {
        Partition(PartitionData {
            sqr_distance: (parcel_distance as f32 * PARCEL_SIZE).powi(2),
            parcel_distance,
            is_behind,
        })
    }

    fn lod(state: LodState, visuals: Visuals) -> SceneLod {
        SceneLod {
            hash: "scene".to_owned(),
            level: LodLevel::Near,
            urn: None,
            base: None,
            parcels: Vec::new(),
            unclipped: None,
            paired_far: false,
            state,
            visuals,
        }
    }

    /// An ipfs client with no realm and nothing to read.
    fn ipfs_resource() -> IpfsResource {
        use bevy::asset::io::memory::{Dir, MemoryAssetReader};
        use ipfs::IpfsIo;

        IpfsResource {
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
        }
    }

    /// An ipfs client with a variants base, so far LODs can be offered.
    fn ipfs_resource_with_base() -> IpfsResource {
        let ipfs = ipfs_resource();
        ipfs.set_bevy_variants_base(Some("https://abgen.example"), "test");
        ipfs
    }

    /// Stand-ins with their models known at the given rings, `true` behind the camera, their
    /// visuals `started` or not drawn; their entities in the same order.
    fn rows(
        world: &mut World,
        stand_ins: &[(u16, bool, bool)],
    ) -> Vec<(Entity, SceneLod, Partition)> {
        stand_ins
            .iter()
            .map(|&(ring, behind, started)| {
                let visuals = if started {
                    Visuals::Loading
                } else {
                    Visuals::Off
                };
                (
                    world.spawn_empty().id(),
                    lod(LodState::Ready(Vec::new()), visuals),
                    at_ring(ring, behind),
                )
            })
            .collect()
    }

    fn as_rows(rows: &[(Entity, SceneLod, Partition)]) -> Vec<LodRow<'_>> {
        rows.iter()
            .map(|(entity, lod, partition)| (*entity, lod, Some(partition)))
            .collect()
    }

    fn near_changes(
        rows: &[(Entity, SceneLod, Partition)],
        max: usize,
    ) -> (Vec<Entity>, Vec<Entity>) {
        let rings = AppConfig::default().rings();
        visual_changes(
            &as_rows(rows),
            LodLevel::Near,
            max,
            &HashSet::new(),
            &HashSet::new(),
            &rings,
            usize::MAX,
        )
        .actions()
    }

    /// A near LOD starts its colliders part whatever the facing, within the start ring only; a
    /// far LOD starts wherever it exists.
    #[test]
    fn colliders_start_by_distance_alone() {
        let rings = AppConfig::default().rings();
        let near = LodLevel::Near;
        assert!(may_start(near, Some(&at_ring(1, true)), &rings));
        assert!(may_start(
            near,
            Some(&at_ring(rings.near_start, false)),
            &rings
        ));
        assert!(!may_start(
            near,
            Some(&at_ring(rings.near_keep, false)),
            &rings
        ));
        assert!(!may_start(near, None, &rings));
        assert!(may_start(LodLevel::Far, Some(&at_ring(9, true)), &rings));
    }

    fn from_settings(live_scene_ring: u16, near_lod_ring: u16, far_lod_ring: u16) -> Rings {
        AppConfig {
            live_scene_ring,
            near_lod_ring,
            far_lod_ring,
            ..Default::default()
        }
        .rings()
    }

    /// At the default rings near visuals draw within ring 3; far visuals past ring 4, or nearer
    /// only when the scene's near LOD is not drawn; neither when the scene is wholly behind the
    /// camera.
    #[test]
    fn visuals_draw_in_their_bands() {
        let rings = AppConfig::default().rings();
        assert_eq!(rings, rings_of(1, 2, 3, 4, 5, 20));
        let band =
            |level, ring, behind, over| in_draw_band(level, &at_ring(ring, behind), over, &rings);
        assert!(band(LodLevel::Near, 3, false, false));
        assert!(!band(LodLevel::Near, 4, false, false));
        assert!(!band(LodLevel::Near, 2, true, false));
        assert!(band(LodLevel::Far, 5, false, false));
        assert!(!band(LodLevel::Far, 3, false, false));
        assert!(band(LodLevel::Far, 3, false, true));
        assert!(!band(LodLevel::Far, 6, true, false));
    }

    fn rings_of(
        live: u16,
        live_keep: u16,
        near_start: u16,
        near_keep: u16,
        far_start: u16,
        far: u16,
    ) -> Rings {
        Rings {
            live,
            live_keep,
            near_start,
            near_keep,
            far_start,
            far,
        }
    }

    /// The bands follow the ring settings: a wider near ring pushes the far LODs out with it.
    #[test]
    fn stand_ins_follow_the_ring_settings() {
        let rings = from_settings(1, 6, 30);
        assert_eq!(rings, rings_of(1, 2, 6, 7, 8, 30));
        let band = |level, ring| in_draw_band(level, &at_ring(ring, false), false, &rings);
        assert!(band(LodLevel::Near, 6));
        assert!(!band(LodLevel::Near, 7));
        assert!(!band(LodLevel::Far, 7));
        assert!(band(LodLevel::Far, 8));
        assert_eq!(rings.scan(), 30);
    }

    /// A near ring at or inside the live ring leaves no near band of its own, and the far LODs
    /// start past the live keep ring; a far ring inside the near keep ring leaves no normal
    /// far-start band (far LODs may still stand in for near LODs not drawn), and the
    /// scan still covers the near one.
    #[test]
    fn overlapping_rings_stay_ordered() {
        let rings = from_settings(3, 1, 20);
        assert_eq!(rings, rings_of(3, 4, 1, 2, 5, 20));
        assert!(!in_draw_band(
            LodLevel::Far,
            &at_ring(4, false),
            false,
            &rings
        ));
        assert!(in_draw_band(
            LodLevel::Far,
            &at_ring(5, false),
            false,
            &rings
        ));

        let rings = from_settings(1, 8, 5);
        assert_eq!(rings, rings_of(1, 2, 8, 9, 10, 5));
        assert_eq!(rings.scan(), 9);
    }

    /// Values past a setting's range, as a hand-edited config could hold, are clamped to it.
    #[test]
    fn rings_are_clamped_to_their_settings() {
        assert_eq!(
            from_settings(u16::MAX, 0, u16::MAX),
            rings_of(4, 5, 1, 2, 6, 30)
        );
        assert_eq!(from_settings(0, u16::MAX, 0), rings_of(0, 1, 8, 9, 10, 5));
    }

    /// A scene whose near visuals find no place draws its far LOD in their stead, under the far
    /// cap; one whose near visuals start does not.
    #[test]
    fn a_far_lod_stands_in_for_near_visuals_without_a_place() {
        let mut world = World::new();
        let mut rows = rows(&mut world, &[(1, false, false), (2, false, false)]);
        rows[0].1.hash = "first".to_owned();
        rows[1].1.hash = "second".to_owned();
        let far = |world: &mut World, hash: &str| {
            let mut lod = lod(LodState::Ready(Vec::new()), Visuals::Off);
            lod.level = LodLevel::Far;
            lod.hash = hash.to_owned();
            (world.spawn_empty().id(), lod, at_ring(2, false))
        };
        rows.push(far(&mut world, "first"));
        rows.push(far(&mut world, "second"));
        let (rings, caps) = (AppConfig::default().rings(), (1, 5));
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, usize::MAX).actions(),
            (vec![rows[0].0, rows[3].0], vec![])
        );
    }

    /// While far LODs are paused none start; near LODs are unaffected.
    #[test]
    fn paused_far_lods_do_not_start() {
        let mut world = World::new();
        let mut lod = lod(LodState::Ready(Vec::new()), Visuals::Off);
        lod.level = LodLevel::Far;
        let rows = [(world.spawn_empty().id(), lod, at_ring(8, false))];
        let (rings, caps) = (AppConfig::default().rings(), (1, 5));
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, 0).actions(),
            (vec![], vec![])
        );
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, usize::MAX).actions(),
            (vec![rows[0].0], vec![])
        );
    }

    /// A far LOD can cover the keep ring alone or join an already shown near LOD.
    #[test]
    fn a_far_lod_stands_in_between_the_near_rings() {
        let mut world = World::new();
        let ring = AppConfig::default().rings().near_keep;
        let near = |world: &mut World, state, visuals| {
            (
                world.spawn_empty().id(),
                lod(state, visuals),
                at_ring(ring, false),
            )
        };
        let far = |world: &mut World| {
            let mut lod = lod(LodState::Ready(Vec::new()), Visuals::Off);
            lod.level = LodLevel::Far;
            (world.spawn_empty().id(), lod, at_ring(ring, false))
        };
        let (rings, caps) = (AppConfig::default().rings(), (1, 5));
        // a near LOD that never started (after a teleport) or whose visuals are off
        for (state, visuals) in [
            (LodState::Pending, Visuals::Off),
            (LodState::Ready(Vec::new()), Visuals::Off),
        ] {
            let rows = [near(&mut world, state, visuals), far(&mut world)];
            assert_eq!(
                lod_visual_changes(&as_rows(&rows), &rings, caps, usize::MAX).actions(),
                (vec![rows[1].0], vec![])
            );
        }
        // Leaving the near band starts the far mesh before the originals go.
        let rows = [
            near(&mut world, LodState::Ready(Vec::new()), Visuals::Shown),
            far(&mut world),
        ];
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, usize::MAX).actions(),
            (vec![rows[1].0], vec![])
        );
    }

    /// At the probe one far LOD starts, so with every place taken one behind the camera makes way
    /// for it, not one for each far LOD waiting in view.
    #[test]
    fn the_probe_starts_one_far_lod() {
        let mut world = World::new();
        let mut far = |visuals, ring, behind| {
            let mut lod = lod(LodState::Ready(Vec::new()), visuals);
            lod.level = LodLevel::Far;
            (world.spawn_empty().id(), lod, at_ring(ring, behind))
        };
        let rows = [
            far(Visuals::Shown, 8, true),
            far(Visuals::Shown, 9, true),
            far(Visuals::Off, 6, false),
            far(Visuals::Off, 7, false),
        ];
        let (rings, caps) = (AppConfig::default().rings(), (1, 2));
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, 1).actions(),
            (vec![rows[2].0], vec![rows[1].0])
        );
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, usize::MAX).actions(),
            (vec![rows[2].0, rows[3].0], vec![rows[1].0, rows[0].0])
        );
    }

    #[test]
    fn a_pair_keeps_both_places_and_releases_the_far_one_at_the_cap() {
        let mut world = World::new();
        let far = |world: &mut World, visuals| {
            let mut lod = lod(LodState::Ready(Vec::new()), visuals);
            lod.level = LodLevel::Far;
            (world.spawn_empty().id(), lod, at_ring(2, false))
        };
        let rows = [
            (
                world.spawn_empty().id(),
                lod(LodState::Ready(Vec::new()), Visuals::Shown),
                at_ring(2, false),
            ),
            far(&mut world, Visuals::Shown),
        ];
        let (rings, caps) = (AppConfig::default().rings(), (1, 5));
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, usize::MAX).actions(),
            (vec![], vec![])
        );
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, (1, 0), usize::MAX).actions(),
            (vec![], vec![rows[1].0])
        );
        let rows = [
            rows.into_iter().next().unwrap(),
            far(&mut world, Visuals::Off),
        ];
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, caps, usize::MAX).actions(),
            (vec![rows[1].0], vec![])
        );
    }

    #[test]
    fn a_far_partner_never_displaces_another_scenes_only_level() {
        let mut world = World::new();
        let mut rows = rows(
            &mut world,
            &[(2, false, true), (2, false, false), (5, false, true)],
        );
        rows[0].1.visuals = Visuals::Shown;
        rows[1].1.level = LodLevel::Far;
        rows[2].1.level = LodLevel::Far;
        rows[2].1.hash = "other".into();
        rows[2].1.visuals = Visuals::Shown;
        let rings = AppConfig::default().rings();
        let changes =
            |rows: &[_], cap| lod_visual_changes(&as_rows(rows), &rings, (1, cap), 1).actions();
        assert_eq!(changes(&rows, 1), (vec![], vec![]));

        // A sole level has first claim on a free slot and can reclaim a partner's slot.
        rows[2].1.visuals = Visuals::Off;
        assert_eq!(changes(&rows, 1), (vec![rows[2].0], vec![]));
        rows[1].1.visuals = Visuals::Shown;
        assert_eq!(changes(&rows, 1), (vec![rows[2].0], vec![rows[1].0]));
        rows[2].1.visuals = Visuals::Shown;
        assert_eq!(changes(&rows, 1), (vec![], vec![rows[1].0]));
    }

    #[test]
    fn a_far_partner_waits_for_the_only_mesh_of_another_scene() {
        let mut world = World::new();
        let mut rows = rows(
            &mut world,
            &[(2, false, true), (2, false, false), (8, false, false)],
        );
        rows[0].1.visuals = Visuals::Shown;
        rows[1].1.level = LodLevel::Far;
        rows[2].1.level = LodLevel::Far;
        rows[2].1.hash = "distant".into();
        let rings = AppConfig::default().rings();
        let changes = |rows: &[_]| {
            let plan = lod_visual_changes(&as_rows(rows), &rings, (1, 2), usize::MAX);
            (plan.start, plan.stop, plan.held_partners)
        };

        // Two free slots. Enqueuing both would let the closer partner download first.
        assert_eq!(changes(&rows), (vec![rows[2].0], vec![], 1));
        rows[2].1.visuals = Visuals::Loading;
        assert_eq!(changes(&rows), (vec![], vec![], 1));
        for finished in [Visuals::Shown, Visuals::Nothing] {
            rows[2].1.visuals = finished;
            assert_eq!(changes(&rows), (vec![rows[1].0], vec![], 0));
        }
    }

    #[test]
    fn tied_near_evictions_prefer_a_scene_with_a_ready_far_mesh() {
        let mut world = World::new();
        let mut rows = rows(
            &mut world,
            &[
                (3, false, true),
                (3, false, true),
                (3, false, true),
                (1, false, false),
            ],
        );
        // Two single parcels mirrored across the player's line of sight.
        let origin = Vec3::new(8., 0., -8.);
        let partition = |y| {
            Partition(common::partition::scene_partition(
                origin,
                Some((origin, Vec3::X)),
                [IVec2::new(3, y)],
            ))
        };
        rows[0].2 = partition(1);
        rows[1].2 = partition(-1);
        assert_eq!(rows[0].2 .0.sqr_distance, 1664.);
        assert_eq!(
            rows[0].2 .0.load_priority(Tier::Lod),
            rows[1].2 .0.load_priority(Tier::Lod)
        );
        rows[0].1.hash = "only".into();
        rows[0].1.visuals = Visuals::Shown;
        rows[1].1.visuals = Visuals::Shown;
        rows[2].1.level = LodLevel::Far;
        rows[2].1.visuals = Visuals::Shown;
        rows[3].1.hash = "incoming".into();
        let rings = AppConfig::default().rings();
        let expected = (vec![rows[3].0], vec![rows[1].0]);
        for _ in 0..2 {
            assert_eq!(
                lod_visual_changes(&as_rows(&rows), &rings, (2, 1), usize::MAX).actions(),
                expected
            );
            rows.swap(0, 1);
        }
        // One parcel farther sideways breaks the tie. Distance takes priority.
        rows[0].2 = partition(2);
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, (2, 1), usize::MAX).actions(),
            (vec![rows[3].0], vec![rows[0].0])
        );
    }

    #[test]
    fn losing_near_coverage_makes_its_far_level_essential_this_frame() {
        let mut world = World::new();
        let mut rows = rows(
            &mut world,
            &[(2, false, true), (2, false, true), (5, false, false)],
        );
        rows[0].1.visuals = Visuals::Shown;
        rows[1].1.level = LodLevel::Far;
        rows[1].1.visuals = Visuals::Shown;
        rows[2].1.level = LodLevel::Far;
        rows[2].1.hash = "other".into();
        let rings = AppConfig::default().rings();
        assert_eq!(
            lod_visual_changes(&as_rows(&rows), &rings, (0, 1), usize::MAX).actions(),
            (vec![], vec![rows[0].0])
        );
    }

    /// Visuals start in view, nearest first, while a place is free; every started one takes a
    /// place, behind the camera or not, and none behind the camera starts. With one place left,
    /// the nearest in view takes it and the started one behind the camera makes way for the next.
    #[test]
    fn visuals_start_in_view_nearest_first_within_the_cap() {
        let mut world = World::new();
        let rows = rows(
            &mut world,
            &[
                (1, false, true),
                (3, false, false),
                (2, false, false),
                (1, true, false),
                (1, true, true),
            ],
        );
        assert_eq!(near_changes(&rows, 4), (vec![rows[2].0, rows[1].0], vec![]));
        assert_eq!(
            near_changes(&rows, 3),
            (vec![rows[2].0, rows[1].0], vec![rows[4].0])
        );
        assert_eq!(near_changes(&rows, 2), (vec![rows[2].0], vec![rows[4].0]));
    }

    /// With every place taken, one started behind the camera makes way for one in view, the
    /// farthest first.
    #[test]
    fn one_behind_makes_way_for_one_in_view() {
        let mut world = World::new();
        let rows = rows(
            &mut world,
            &[
                (3, false, true),
                (1, true, true),
                (3, true, true),
                (2, false, false),
                (1, false, false),
                (3, false, false),
            ],
        );
        assert_eq!(
            near_changes(&rows, 3),
            (vec![rows[4].0, rows[3].0], vec![rows[2].0, rows[1].0])
        );
    }

    /// [`near_changes`] for far LODs: the same rows, each made a far LOD.
    fn far_changes(
        rows: &mut [(Entity, SceneLod, Partition)],
        max: usize,
    ) -> (Vec<Entity>, Vec<Entity>) {
        for (_, lod, _) in rows.iter_mut() {
            lod.level = LodLevel::Far;
        }
        let rings = AppConfig::default().rings();
        visual_changes(
            &as_rows(rows),
            LodLevel::Far,
            max,
            &HashSet::new(),
            &HashSet::new(),
            &rings,
            usize::MAX,
        )
        .actions()
    }

    /// With every place taken by far LODs in view (those of a place the player left), one in a
    /// nearer ring takes the place of the farthest started one, the nearest first.
    #[test]
    fn a_nearer_one_in_view_takes_the_place_of_a_farther_one() {
        let mut world = World::new();
        let mut rows = rows(
            &mut world,
            &[
                (15, false, true),
                (16, false, true),
                (15, false, true),
                (6, false, false),
                (5, false, false),
            ],
        );
        let changes = far_changes(&mut rows, 3);
        assert_eq!(
            changes,
            (vec![rows[4].0, rows[3].0], vec![rows[1].0, rows[0].0])
        );
    }

    /// In view, one in the same ring as a started one, or a farther one, never takes its place.
    #[test]
    fn in_view_stand_ins_in_the_same_ring_never_swap() {
        let mut world = World::new();
        let mut rows = rows(
            &mut world,
            &[
                (8, false, true),
                (8, false, true),
                (8, false, false),
                (8, false, false),
                (9, false, false),
            ],
        );
        assert_eq!(far_changes(&mut rows, 2), (vec![], vec![]));
    }

    /// One ring nearer is not enough: a step across a parcel edge moves rings by one, and must not
    /// swap two stand-ins in view back and forth.
    #[test]
    fn one_ring_nearer_does_not_take_a_place_in_view() {
        let mut world = World::new();
        let mut one_apart = rows(&mut world, &[(9, false, true), (8, false, false)]);
        assert_eq!(far_changes(&mut one_apart, 1), (vec![], vec![]));
        // two rings nearer takes the place
        let mut two_apart = rows(&mut world, &[(10, false, true), (8, false, false)]);
        assert_eq!(
            far_changes(&mut two_apart, 1),
            (vec![two_apart[1].0], vec![two_apart[0].0])
        );
    }

    /// The margin does not cover facing: a nearer stand-in that took a place gives it back once
    /// it is behind the camera, and takes it again when it returns to view.
    #[test]
    fn a_swap_in_view_reverses_while_the_nearer_one_is_behind() {
        let mut world = World::new();
        let (nearer, farther) = (world.spawn_empty().id(), world.spawn_empty().id());
        let far = |visuals| {
            let mut lod = lod(LodState::Ready(Vec::new()), visuals);
            lod.level = LodLevel::Far;
            lod
        };
        let changes = |nearer_behind, nearer_drawn: bool| {
            let (near_visuals, far_visuals) = if nearer_drawn {
                (Visuals::Shown, Visuals::Off)
            } else {
                (Visuals::Off, Visuals::Shown)
            };
            let mut rows = [
                (nearer, far(near_visuals), at_ring(8, nearer_behind)),
                (farther, far(far_visuals), at_ring(10, false)),
            ];
            far_changes(&mut rows, 1)
        };
        // both in view, the nearer one drawn: nothing changes
        assert_eq!(changes(false, true), (vec![], vec![]));
        // the nearer one goes behind the camera: the farther one takes the place
        assert_eq!(changes(true, true), (vec![farther], vec![nearer]));
        // while it stays behind, the farther one keeps it
        assert_eq!(changes(true, false), (vec![], vec![]));
        // back in view, the nearer one takes it again
        assert_eq!(changes(false, false), (vec![nearer], vec![farther]));
    }

    /// Near LODs follow the same rule: with every place taken by one in view, a near LOD in view at
    /// least two rings nearer takes its place.
    #[test]
    fn a_nearer_near_lod_in_view_takes_the_place_of_a_farther_one() {
        let mut world = World::new();
        let rows = rows(&mut world, &[(3, false, true), (1, false, false)]);
        assert_eq!(near_changes(&rows, 1), (vec![rows[1].0], vec![rows[0].0]));
    }

    /// Lowering the near LOD count stops the farthest over it, those behind the camera first.
    #[test]
    fn lowering_the_cap_stops_behind_then_in_view() {
        let mut world = World::new();
        let rows = rows(
            &mut world,
            &[
                (1, false, true),
                (3, false, true),
                (1, true, true),
                (3, true, true),
            ],
        );
        assert_eq!(
            near_changes(&rows, 1),
            (vec![], vec![rows[3].0, rows[2].0, rows[1].0])
        );
    }

    fn container(world: &mut World, root: Entity, processed: Option<GltfProcessed>) -> Entity {
        let mut container = world.spawn((
            GltfDefinition::from(PbGltfContainer {
                src: "model.glb".to_owned(),
                ..Default::default()
            }),
            GltfPart::Visuals,
            ChildOf(root),
        ));
        if let Some(processed) = processed {
            container.insert(processed);
        }
        container.id()
    }

    /// Once far LODs resume, those whose mesh did not load wait to start again; a scene the
    /// server has no mesh for, a near LOD and one drawn are left as they are.
    #[test]
    fn failed_far_lods_are_asked_for_again_on_recovery() {
        let far = |visuals, hash: &str| {
            let mut lod = lod(LodState::Ready(Vec::new()), visuals);
            lod.level = LodLevel::Far;
            lod.hash = hash.to_owned();
            lod
        };
        let mut failed = far(Visuals::Nothing, "failed");
        let mut missing = far(Visuals::Nothing, "missing");
        let mut shown = far(Visuals::Shown, "shown");
        let mut near = lod(LodState::Ready(Vec::new()), Visuals::Nothing);
        let mut no_mesh = far(Visuals::Off, "no-mesh");
        no_mesh.state = LodState::Nothing;
        retry_failed_far_lods(
            [
                &mut failed,
                &mut missing,
                &mut shown,
                &mut near,
                &mut no_mesh,
            ]
            .into_iter(),
            |hash| hash == "missing",
        );
        assert!(matches!(failed.visuals, Visuals::Off));
        assert!(matches!(missing.visuals, Visuals::Nothing));
        assert!(matches!(shown.visuals, Visuals::Shown));
        assert!(matches!(near.visuals, Visuals::Nothing));
        assert!(matches!(no_mesh.visuals, Visuals::Off));
    }

    /// Visuals whose every model failed show nothing: they wait for the last container, then
    /// become `Nothing`, drop their containers and stay hidden. The colliders root stays.
    #[test]
    fn visuals_whose_models_all_fail_show_nothing() {
        let mut world = World::new();
        world.init_resource::<LodTint>();
        world.init_resource::<Assets<StandardMaterial>>();
        world.init_resource::<Assets<SceneMaterial>>();
        let root = world
            .spawn((
                lod(LodState::Ready(Vec::new()), Visuals::Loading),
                Visibility::Hidden,
                SceneResourceLookup::default(),
            ))
            .id();
        let colliders = world.spawn((StandInColliders, ChildOf(root))).id();
        container(&mut world, root, Some(GltfProcessed::default()));
        let last = container(&mut world, root, None);

        world.run_system_once(show_scene_lods).unwrap();
        assert!(matches!(
            world.get::<SceneLod>(root).unwrap().visuals,
            Visuals::Loading
        ));

        world.entity_mut(last).insert(GltfProcessed::default());
        world.run_system_once(show_scene_lods).unwrap();
        assert!(matches!(
            world.get::<SceneLod>(root).unwrap().visuals,
            Visuals::Nothing
        ));
        assert_eq!(
            world
                .get::<Children>(root)
                .unwrap()
                .iter()
                .collect::<Vec<_>>(),
            vec![colliders]
        );
        assert_eq!(world.get::<Visibility>(root), Some(&Visibility::Hidden));
    }

    #[test]
    fn a_processed_scene_without_renderers_cannot_take_over() {
        let mut world = World::new();
        world.init_resource::<LodTint>();
        world.init_resource::<Assets<StandardMaterial>>();
        world.init_resource::<Assets<SceneMaterial>>();
        let root = world
            .spawn((
                lod(LodState::Ready(Vec::new()), Visuals::Loading),
                Visibility::Hidden,
                SceneResourceLookup::default(),
            ))
            .id();
        container(
            &mut world,
            root,
            Some(GltfProcessed {
                instance_id: Some(SceneSpawner::default().spawn(Handle::default())),
                ..default()
            }),
        );
        world.run_system_once(show_scene_lods).unwrap();
        assert!(matches!(
            world.get::<SceneLod>(root).unwrap().visuals,
            Visuals::Nothing
        ));
        assert_eq!(world.get::<Visibility>(root), Some(&Visibility::Hidden));
    }

    #[test]
    fn switch_fits_the_rings_for_flat_tall_and_multi_parcel_scenes() {
        let rings = from_settings(1, 3, 20);
        assert_eq!(switch_distance(0., 11, &rings), 24.);
        assert_eq!(switch_distance(200., 1, &rings), 48.);
        assert!(switch_distance(14., 1, &rings) > switch_distance(14., 11, &rings));
        assert!(switch_distance(f32::INFINITY, 1, &from_settings(4, 1, 5)).is_finite());
    }

    fn group_app() -> App {
        use bevy::time::TimeUpdateStrategy;
        use std::time::Duration;

        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            TransformPlugin,
            scene_material::lod::LodPlugin,
        ))
        .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
            125,
        )))
        .init_resource::<AppConfig>()
        .init_resource::<SceneLodHysteresis>()
        .init_resource::<LodTint>()
        .init_resource::<Assets<StandardMaterial>>()
        .init_resource::<Assets<SceneMaterial>>()
        // The scene runner normally orders these sets in TransformAndParentPlugin.
        .configure_sets(
            PostUpdate,
            (PostUpdateSets::CameraUpdate, PostUpdateSets::CameraFit)
                .chain()
                .before(bevy::transform::TransformSystem::TransformPropagate),
        )
        .add_systems(Update, (show_scene_lods, update_scene_lod_groups).chain())
        .add_systems(
            PostUpdate,
            position_scene_lod_groups.in_set(PostUpdateSets::CameraFit),
        );
        app
    }

    fn spawn_visual(world: &mut World, level: LodLevel) -> (Entity, Entity, Entity) {
        use bevy::render::mesh::MeshTag;
        let mut stand_in = lod(LodState::Ready(vec![]), Visuals::Loading);
        stand_in.level = level;
        stand_in.parcels = vec![IVec2::ZERO, IVec2::new(9, 0)];
        let root = world
            .spawn((
                stand_in,
                Transform::IDENTITY,
                Visibility::Hidden,
                SceneResourceLookup::default(),
            ))
            .id();
        let model = container(world, root, None);
        let draw = world
            .spawn((
                ChildOf(model),
                Mesh3d::default(),
                MeshTag(7),
                MeshMaterial3d::<SceneMaterial>::default(),
                Visibility::Inherited,
            ))
            .id();
        (root, model, draw)
    }

    fn processed_model() -> GltfProcessed {
        GltfProcessed {
            instance_id: Some(SceneSpawner::default().spawn(Handle::default())),
            ..default()
        }
    }

    #[test]
    fn a_camera_cut_uses_the_new_end_of_the_scene_on_the_first_draw() {
        let mut app = group_app();
        let rig = app.world_mut().spawn(Transform::from_xyz(8., 1., -8.)).id();
        app.world_mut()
            .spawn((ChildOf(rig), Camera3d::default(), PrimaryCamera::default()));
        app.update();

        // Both levels finish as the camera jumps 144 m along the same scene.
        // It is still only one metre above the nearest parcel.
        app.add_systems(
            PostUpdate,
            (move |mut transforms: Query<&mut Transform>| {
                transforms.get_mut(rig).unwrap().translation.x = 152.;
            })
            .in_set(PostUpdateSets::CameraUpdate),
        );
        let world = app.world_mut();
        let (near, near_model, fine) = spawn_visual(world, LodLevel::Near);
        let (far, far_model, coarse) = spawn_visual(world, LodLevel::Far);
        for root in [near, far] {
            world.get_mut::<SceneLod>(root).unwrap().parcels =
                (0..10).map(|x| IVec2::new(x, 0)).collect();
        }
        world.entity_mut(near_model).insert(processed_model());
        world.entity_mut(far_model).insert(processed_model());
        app.update();

        assert_eq!(group_state(&mut app), GroupState::Showing(0));
        assert_eq!(
            app.world().get::<Visibility>(fine),
            Some(&Visibility::Inherited)
        );
        assert_eq!(
            app.world().get::<Visibility>(coarse),
            Some(&Visibility::Hidden)
        );
    }

    #[test]
    fn a_pair_created_without_a_camera_is_positioned_when_the_camera_returns() {
        let mut app = group_app();
        let view = app
            .world_mut()
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Transform::from_xyz(152., 1., -8.),
            ))
            .id();
        app.update();
        let world = app.world_mut();
        world.entity_mut(view).remove::<PrimaryCamera>();
        for level in [LodLevel::Near, LodLevel::Far] {
            let (_, model, _) = spawn_visual(world, level);
            world.entity_mut(model).insert(processed_model());
        }
        app.update();
        app.world_mut()
            .entity_mut(view)
            .insert(PrimaryCamera::default());
        app.update();
        assert_eq!(group_state(&mut app), GroupState::Showing(0));
    }

    #[test]
    fn a_low_scene_fades_to_a_late_far_mesh_at_the_minimum_ring() {
        let mut app = group_app();
        let world = app.world_mut();
        world
            .resource_mut::<AppConfig>()
            .set_scene_ring(common::structs::SceneRing::Near, 1);
        // The nearest parcel ends at x = 160. The switch for this road is 8 m.
        let view = world
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Projection::Perspective(PerspectiveProjection {
                    fov: PLAYER_CAMERA_FOV,
                    ..default()
                }),
                Transform::from_xyz(169., 0., -8.),
            ))
            .id();
        let (_, near_model, fine) = spawn_visual(world, LodLevel::Near);
        let (_, far_model, coarse) = spawn_visual(world, LodLevel::Far);
        world.entity_mut(coarse).insert(Aabb {
            center: Vec3A::ZERO,
            half_extents: Vec3A::new(8., 0.5, 8.),
        });
        world.entity_mut(near_model).insert(processed_model());
        app.update();
        app.world_mut()
            .entity_mut(far_model)
            .insert(processed_model());
        app.update();
        assert_eq!(
            group_state(&mut app),
            GroupState::Fading {
                fine: 0,
                fine_weight: 1.
            }
        );
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(
            app.world().get::<Visibility>(fine),
            Some(&Visibility::Hidden)
        );
        assert_eq!(
            app.world().get::<Visibility>(coarse),
            Some(&Visibility::Inherited)
        );

        app.world_mut()
            .entity_mut(view)
            .insert(Transform::from_xyz(167., 0., -8.));
        for _ in 0..5 {
            app.update();
        }
        assert_eq!(
            app.world().get::<Visibility>(fine),
            Some(&Visibility::Inherited)
        );
        assert_eq!(
            app.world().get::<Visibility>(coarse),
            Some(&Visibility::Hidden)
        );
    }

    fn group_state(app: &mut App) -> GroupState {
        let world = app.world_mut();
        *world.query::<&GroupState>().single(world).unwrap()
    }

    #[test]
    fn a_hidden_far_partner_cannot_reserve_an_extra_or_reassigned_parcel() {
        for parcels in [
            vec![IVec2::ZERO, IVec2::new(9, 0), IVec2::X],
            vec![IVec2::ZERO, IVec2::X],
        ] {
            let mut app = group_app();
            let world = app.world_mut();
            world.spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Transform::from_xyz(250., 1., -8.),
            ));
            let (near, original, _) = spawn_visual(world, LodLevel::Near);
            let (far, reduced, _) = spawn_visual(world, LodLevel::Far);
            world.get_mut::<SceneLod>(far).unwrap().parcels = parcels.clone();
            world.entity_mut(original).insert(processed_model());
            world.entity_mut(reduced).insert(processed_model());
            app.update();
            assert_eq!(group_state(&mut app), GroupState::Showing(0));
            assert!(app
                .world()
                .get::<SceneLod>(far)
                .unwrap()
                .covered_parcels()
                .is_empty());
            let world = app.world_mut();
            let excluded = world
                .query::<&SceneLod>()
                .iter(world)
                .flat_map(SceneLod::covered_parcels)
                .copied()
                .collect::<Vec<_>>();
            assert_eq!(excluded, [IVec2::ZERO, IVec2::new(9, 0)]);
            app.world_mut().entity_mut(near).despawn();
            app.update();
            assert_eq!(
                app.world().get::<SceneLod>(far).unwrap().covered_parcels(),
                parcels
            );
        }
    }

    #[test]
    fn matching_clips_refit_a_flat_pair_when_the_nearest_parcel_changes() {
        let mut app = group_app();
        let world = app.world_mut();
        world.spawn((
            Camera3d::default(),
            PrimaryCamera::default(),
            Transform::from_xyz(152., 1., -8.),
        ));
        let (near, near_model, _) = spawn_visual(world, LodLevel::Near);
        let (far, far_model, coarse) = spawn_visual(world, LodLevel::Far);
        world.entity_mut(coarse).insert(Aabb {
            center: Vec3A::ZERO,
            half_extents: Vec3A::new(8., 0.5, 8.),
        });
        world.entity_mut(near_model).insert(processed_model());
        world.entity_mut(far_model).insert(processed_model());
        app.update();
        assert_eq!(group_state(&mut app), GroupState::Showing(0));

        // Both footprints keep matching. The camera and the minimum switch distance stay put.
        for (parcels, level) in [
            (vec![IVec2::ZERO], 1),
            (vec![IVec2::ZERO, IVec2::new(9, 0)], 0),
        ] {
            for root in [near, far] {
                let world = app.world_mut();
                let mut lod = world.get_mut::<SceneLod>(root).unwrap();
                lod.parcels.clone_from(&parcels);
                let bounds = lod.clip_bounds(None);
                world.entity_mut(root).insert(bounds);
            }
            for _ in 0..5 {
                app.update();
            }
            assert_eq!(group_state(&mut app), GroupState::Showing(level));
        }
    }

    #[test]
    fn a_changed_clip_releases_and_restores_the_originals_during_a_fade() {
        let mut app = group_app();
        let world = app.world_mut();
        let view = world
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Transform::from_xyz(152., 1., -8.),
            ))
            .id();
        let (near, near_model, fine) = spawn_visual(world, LodLevel::Near);
        let (far, far_model, coarse) = spawn_visual(world, LodLevel::Far);
        world.entity_mut(near_model).insert(processed_model());
        world.entity_mut(far_model).insert(processed_model());
        let set_clip = |world: &mut World, parcels: Vec<IVec2>| {
            let mut lod = world.get_mut::<SceneLod>(far).unwrap();
            lod.parcels = parcels;
            let bounds = lod.clip_bounds(None);
            world.entity_mut(far).insert(bounds);
        };
        set_clip(world, vec![IVec2::ZERO]);
        app.update();
        assert_eq!(group_state(&mut app), GroupState::Showing(0));

        // The camera is on the second parcel and has not moved since the group was pinned.
        set_clip(app.world_mut(), vec![IVec2::ZERO, IVec2::new(9, 0)]);
        app.update();
        let world = app.world_mut();
        let (group, reference) = world
            .query::<(&LodGroup, &Transform)>()
            .single(world)
            .unwrap();
        assert_eq!(group.forced_level, None);
        assert_eq!(reference.translation.x, 152.);
        world.get_mut::<Transform>(view).unwrap().translation.x = 250.;
        app.update();
        assert!(matches!(group_state(&mut app), GroupState::Fading { .. }));

        set_clip(app.world_mut(), vec![IVec2::ZERO]);
        app.update();
        assert_eq!(group_state(&mut app), GroupState::Showing(0));
        assert_eq!(
            app.world().get::<Visibility>(fine),
            Some(&Visibility::Inherited)
        );
        assert_eq!(
            app.world().get::<Visibility>(coarse),
            Some(&Visibility::Hidden)
        );

        // With the originals gone only the clipped parcel stays excluded from tiles.
        app.world_mut().entity_mut(near).despawn();
        app.update();
        assert_eq!(
            app.world().get::<Visibility>(coarse),
            Some(&Visibility::Inherited)
        );
        assert_eq!(
            app.world().get::<SceneLod>(far).unwrap().covered_parcels(),
            &[IVec2::ZERO]
        );
    }

    fn orbit_scene(fov: f32) -> (App, Entity) {
        let mut app = group_app();
        let world = app.world_mut();
        let view = world
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Projection::Perspective(PerspectiveProjection { fov, ..default() }),
            ))
            .id();
        for level in [LodLevel::Near, LodLevel::Far] {
            let (root, model, draw) = spawn_visual(world, level);
            // A long edge at x = 160 and enough height for a 48 m switch at 60 degrees.
            world.get_mut::<SceneLod>(root).unwrap().parcels =
                (-3..=3).map(|y| IVec2::new(9, y)).collect();
            world.entity_mut(draw).insert(Aabb {
                center: Vec3A::ZERO,
                half_extents: Vec3A::splat(40.),
            });
            world.entity_mut(model).insert(processed_model());
        }
        (app, view)
    }

    #[test]
    fn a_full_player_camera_orbit_holds_either_level() {
        // Third person, drone and pitched drone. The pitched camera travels
        // farther horizontally than the nominal 12 m arm.
        for (fov, offset, height, radius) in [
            (60_f32, 47.92, 2.75, 4.5),
            (70., 39.115, 5.75, 12.),
            (70., 39.2898, 4.52878, 12.36734),
        ] {
            for initial in [0, 1] {
                let (mut app, view) = orbit_scene(fov.to_radians());
                let pivot = Vec3::new(160. + offset, 1.75, -8.);
                app.world_mut()
                    .entity_mut(view)
                    .insert(ViewUserValue(pivot.extend(1.)));
                for step in 0..=72 {
                    let angle = ((step * 5) as f32).to_radians();
                    let arm = if initial == 0 { -radius } else { radius };
                    app.world_mut().entity_mut(view).insert(Transform::from_xyz(
                        pivot.x + arm * angle.cos(),
                        height,
                        pivot.z + arm * angle.sin(),
                    ));
                    app.update();
                    assert_eq!(
                        group_state(&mut app),
                        GroupState::Showing(initial),
                        "radius {radius}, step {step}"
                    );
                }
            }
        }
    }

    #[test]
    fn changing_the_orbit_rechecks_a_stationary_view_without_rebinding() {
        let (mut app, view) = orbit_scene(PLAYER_CAMERA_FOV);
        let pose = |eye, radius| {
            (
                Transform::from_xyz(eye, 0., -8.),
                ViewUserValue(Vec4::new(eye - radius, 1.75, -8., 1.)),
            )
        };
        app.world_mut().entity_mut(view).insert(pose(200., 4.5));
        app.update();
        assert_eq!(group_state(&mut app), GroupState::Showing(0));
        let world = app.world_mut();
        let group = world
            .query_filtered::<Entity, With<LodGroup>>()
            .single(world)
            .unwrap();
        let bound = world
            .entity(group)
            .get_ref::<LodGroup>()
            .unwrap()
            .last_changed();
        // Six metres beyond the nominal switch. A longer arm must keep the
        // original target even though a fresh selection would choose level 1.
        app.world_mut().entity_mut(view).insert(pose(214., 12.));
        app.update();
        assert_eq!(group_state(&mut app), GroupState::Showing(0));
        assert_eq!(app.world().get::<LodHysteresis>(group).unwrap().0, 0.25);
        // A reduced orbit must invalidate the previously safe travel distance.
        app.world_mut().entity_mut(view).insert(pose(214., 4.5));
        app.update();
        assert!(matches!(group_state(&mut app), GroupState::Fading { .. }));
        assert_eq!(
            app.world()
                .entity(group)
                .get_ref::<LodGroup>()
                .unwrap()
                .last_changed(),
            bound
        );
    }

    #[test]
    fn a_short_ring_keeps_a_positive_inner_edge_and_zero_disables_the_floor() {
        let (mut app, view) = orbit_scene(70_f32.to_radians());
        app.world_mut()
            .resource_mut::<AppConfig>()
            .set_scene_ring(common::structs::SceneRing::Near, 1);
        app.world_mut().resource_mut::<LodSettings>().bias = 0.75;
        app.world_mut().entity_mut(view).insert((
            Transform::from_xyz(168., 5., -8.),
            ViewUserValue(Vec4::new(156., 1.75, -8., 1.)),
        ));
        app.update();
        let world = app.world_mut();
        let (group, margin) = world
            .query::<(&LodGroup, &LodHysteresis)>()
            .single(world)
            .unwrap();
        let switch = projected_size(group.size, 70_f32.to_radians(), 0.75)
            / group.levels[0].screen_relative_transition_height;
        assert!((switch * (1. - margin.0) - 1.).abs() < 1e-5);
        world.resource_mut::<SceneLodHysteresis>().0 = 0.;
        app.update();
        let world = app.world_mut();
        assert_eq!(world.query::<&LodHysteresis>().single(world).unwrap().0, 0.);
    }

    #[test]
    fn scene_hysteresis_holds_the_target_even_while_fading() {
        let mut app = group_app();
        let world = app.world_mut();
        let view = world
            .spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Projection::Perspective(PerspectiveProjection {
                    fov: PLAYER_CAMERA_FOV,
                    ..default()
                }),
                Transform::from_xyz(170., 0., -8.),
            ))
            .id();
        for level in [LodLevel::Near, LodLevel::Far] {
            let (_, model, _) = spawn_visual(world, level);
            world.entity_mut(model).insert(processed_model());
        }
        app.update();
        let world = app.world_mut();
        let group = world.query::<&LodGroup>().single(world).unwrap();
        let distance = projected_size(group.size, PLAYER_CAMERA_FOV, DEFAULT_LOD_BIAS)
            / group.levels[0].screen_relative_transition_height;
        // The nearest parcel ends at x = 160. Move around the measured switch.
        let move_to = |app: &mut App, ratio: f32| {
            app.world_mut()
                .get_mut::<Transform>(view)
                .unwrap()
                .translation
                .x = 160. + distance * ratio;
            app.update();
            group_state(app)
        };
        assert_eq!(move_to(&mut app, 1.01), GroupState::Showing(0));
        assert_eq!(
            move_to(&mut app, 1.06),
            GroupState::Fading {
                fine: 0,
                fine_weight: 1.
            }
        );
        assert_eq!(
            move_to(&mut app, 0.99),
            GroupState::Fading {
                fine: 0,
                fine_weight: 0.75
            }
        );
        for _ in 0..4 {
            app.update();
        }
        assert_eq!(move_to(&mut app, 0.96), GroupState::Showing(1));
        assert_eq!(
            move_to(&mut app, 0.94),
            GroupState::Fading {
                fine: 0,
                fine_weight: 0.
            }
        );

        for _ in 0..4 {
            app.update();
        }
        app.world_mut().resource_mut::<SceneLodHysteresis>().0 = 10.;
        assert_eq!(move_to(&mut app, 0.94), GroupState::Showing(0));
        assert_eq!(move_to(&mut app, 1.06), GroupState::Showing(0));
        // Disabling the margin re-evaluates even if the camera stays put.
        app.world_mut().resource_mut::<SceneLodHysteresis>().0 = 0.;
        assert!(matches!(move_to(&mut app, 1.06), GroupState::Fading { .. }));
    }

    #[test]
    fn losing_the_far_root_mid_fade_restores_the_original_draw_that_frame() {
        use bevy::render::mesh::MeshTag;

        let (mut app, view) = orbit_scene(PLAYER_CAMERA_FOV);
        app.world_mut()
            .entity_mut(view)
            .insert(Transform::from_xyz(170., 0., -8.));
        app.update();
        app.world_mut()
            .entity_mut(view)
            .insert(Transform::from_xyz(214., 0., -8.));
        app.update();
        app.update();
        assert!(matches!(group_state(&mut app), GroupState::Fading { .. }));
        let world = app.world_mut();
        let (pair, group) = world
            .query::<(&SceneLodPair, &LodGroup)>()
            .single(world)
            .unwrap();
        let fine = group.levels[0].renderers[0];
        let far = pair.far;
        assert_ne!(world.get::<MeshTag>(fine).unwrap().0, 7);
        world.entity_mut(far).despawn();
        app.update();
        let world = app.world_mut();
        assert!(world.query::<&LodGroup>().iter(world).next().is_none());
        assert_eq!(world.get::<Visibility>(fine), Some(&Visibility::Inherited));
        assert_eq!(world.get::<MeshTag>(fine).unwrap().0, 7);
    }

    #[test]
    fn widening_the_near_ring_mid_fade_reverses_from_the_current_weight() {
        let (mut app, view) = orbit_scene(PLAYER_CAMERA_FOV);
        app.world_mut()
            .entity_mut(view)
            .insert(Transform::from_xyz(170., 0., -8.));
        app.update();
        // At 54 m the far side wins with a 48 m switch. A 64 m switch
        // brings back the originals without a camera move.
        app.world_mut()
            .entity_mut(view)
            .insert(Transform::from_xyz(214., 0., -8.));
        for _ in 0..3 {
            app.update();
        }
        assert_eq!(
            group_state(&mut app),
            GroupState::Fading {
                fine: 0,
                fine_weight: 0.5
            }
        );
        app.world_mut()
            .resource_mut::<AppConfig>()
            .set_scene_ring(common::structs::SceneRing::Near, 4);
        app.update();
        assert_eq!(
            group_state(&mut app),
            GroupState::Fading {
                fine: 0,
                fine_weight: 0.75
            }
        );
        app.update();
        assert_eq!(group_state(&mut app), GroupState::Showing(0));
    }

    #[test]
    fn ready_models_fade_together_until_either_side_leaves() {
        use bevy::render::mesh::MeshTag;

        for (first, partial) in [
            (Some(LodLevel::Far), false),
            (Some(LodLevel::Near), false),
            (None, false),
            (None, true),
        ] {
            let mut app = group_app();
            let world = app.world_mut();
            let camera = world.spawn((
                Camera3d::default(),
                PrimaryCamera::default(),
                Transform::from_xyz(170., 1., -8.),
            ));
            let view = camera.id();
            let (near, fine_model, fine) = spawn_visual(world, LodLevel::Near);
            let (far, coarse_model, coarse) = spawn_visual(world, LodLevel::Far);
            if partial {
                world.get_mut::<SceneLod>(far).unwrap().parcels.pop();
            }
            let late = match first {
                Some(LodLevel::Near) => coarse_model,
                _ => fine_model,
            };
            for model in [fine_model, coarse_model] {
                if first.is_none() || model != late {
                    world.entity_mut(model).insert(processed_model());
                }
            }
            app.update();
            if first.is_some() {
                let world = app.world_mut();
                assert!(world.query::<&LodGroup>().iter(world).next().is_none());
                world.entity_mut(late).insert(processed_model());
                app.update();
            }

            if first == Some(LodLevel::Far) {
                assert_eq!(
                    group_state(&mut app),
                    GroupState::Fading {
                        fine: 0,
                        fine_weight: 0.
                    }
                );
                for _ in 0..4 {
                    app.update();
                }
            }
            assert_eq!(group_state(&mut app), GroupState::Showing(0));
            assert_eq!(
                app.world().get::<Visibility>(coarse),
                Some(&Visibility::Hidden)
            );
            let move_camera = |app: &mut App, x| {
                app.world_mut()
                    .get_mut::<Transform>(view)
                    .unwrap()
                    .translation
                    .x = x;
                app.update();
            };
            move_camera(&mut app, 230.);
            app.update();
            if partial {
                assert_eq!(group_state(&mut app), GroupState::Showing(0));
                assert_eq!(
                    app.world().get::<Visibility>(coarse),
                    Some(&Visibility::Hidden)
                );
                continue;
            }
            assert_eq!(
                group_state(&mut app),
                GroupState::Fading {
                    fine: 0,
                    fine_weight: 0.75
                }
            );
            for draw in [fine, coarse] {
                assert_ne!(app.world().get::<MeshTag>(draw).unwrap().0, 7);
                assert_eq!(
                    app.world().get::<Visibility>(draw),
                    Some(&Visibility::Inherited)
                );
            }
            move_camera(&mut app, 170.);
            assert_eq!(group_state(&mut app), GroupState::Showing(0));
            move_camera(&mut app, 230.);
            app.update();
            let survivor = if first == Some(LodLevel::Near) {
                app.world_mut().entity_mut(near).despawn();
                coarse
            } else {
                app.world_mut().get_mut::<SceneLod>(far).unwrap().visuals = Visuals::Off;
                app.world_mut().entity_mut(coarse_model).despawn();
                fine
            };
            app.update();
            let world = app.world_mut();
            assert!(world.query::<&LodGroup>().iter(world).next().is_none());
            assert_eq!(
                world.get::<Visibility>(survivor),
                Some(&Visibility::Inherited)
            );
            assert_eq!(world.get::<MeshTag>(survivor).unwrap().0, 7);
        }
    }

    /// The player standing in `parcel`.
    fn player_at(parcel: IVec2) -> GlobalTransform {
        GlobalTransform::from_translation(Vec3::new(
            parcel.x as f32 * PARCEL_SIZE + 8.0,
            0.0,
            -(parcel.y as f32 * PARCEL_SIZE + 8.0),
        ))
    }

    /// A waiting stand-in follows the parcels within the keep ring as the player moves, so a
    /// long scene first seen at one end starts once its nearest parcel is in range, however the
    /// player came at it.
    #[test]
    fn a_waiting_stand_in_follows_its_parcels_in_range() {
        let mut world = World::new();
        world.init_resource::<PreviewMode>();
        init_ban_gate(&mut world);
        world.init_resource::<LiveScenes>();
        world.init_resource::<ImposterTiling>();
        world.insert_resource(ipfs_resource_with_base());
        world.init_resource::<AppConfig>();
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::splat(-20), IVec2::splat(20));
        for x in 0..=10 {
            pointers.insert(
                IVec2::new(x, 0),
                PointerResult::Exists {
                    hash: "long".to_owned(),
                    urn: None,
                },
            );
        }
        world.insert_resource(pointers);
        let player = world
            .spawn((PrimaryUser::default(), player_at(IVec2::new(-4, 0))))
            .id();
        let parcels = |world: &mut World| {
            let mut parcels = world
                .query::<&SceneLod>()
                .single(world)
                .unwrap()
                .parcels
                .clone();
            parcels.sort_by_key(|parcel| parcel.x);
            parcels
        };

        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(parcels(&mut world), vec![IVec2::ZERO]);

        world
            .entity_mut(player)
            .insert(player_at(IVec2::new(6, -3)));
        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(
            parcels(&mut world),
            (2..=10).map(|x| IVec2::new(x, 0)).collect::<Vec<_>>()
        );
    }

    fn asset(hash: &str, x: f32) -> DescriptorAsset {
        DescriptorAsset {
            hash: hash.to_owned(),
            position: Xyz { x, y: 0.0, z: 0.0 },
            rotation: Xyzw {
                x: 0.0,
                y: 0.0,
                z: 0.0,
                w: 1.0,
            },
            scale: Xyz {
                x: 1.0,
                y: 1.0,
                z: 1.0,
            },
        }
    }

    /// The descriptor's entries become models by the files the scene deployed: an entry the
    /// scene did not deploy and one repeated at the same transform are skipped, a file deployed
    /// under two names takes the first, and a non-finite translation falls back to the origin.
    #[test]
    fn descriptor_entries_become_the_scenes_models() {
        let definition = EntityDefinition {
            content: ipfs::ContentMap::from_content(
                [
                    ("models/b.glb", "tree"),
                    ("models/a.glb", "tree"),
                    ("models/rock.glb", "rock"),
                ]
                .map(|(file, hash)| (file.to_owned(), hash.to_owned())),
            ),
            ..Default::default()
        };
        let descriptor = Descriptor {
            assets: vec![
                asset("tree", 1.0),
                asset("tree", 1.0),
                asset("tree", 2.0),
                asset("url-model", 3.0),
                asset("rock", f32::INFINITY),
            ],
        };
        let models = stand_in_models("scene", &definition, &descriptor);
        let placed = models
            .iter()
            .map(|model| (model.file.as_str(), model.transform.translation))
            .collect::<Vec<_>>();
        assert_eq!(
            placed,
            vec![
                ("models/a.glb", Vec3::X),
                ("models/a.glb", Vec3::X * 2.0),
                ("models/rock.glb", Vec3::ZERO),
            ]
        );
    }

    /// A world with the player in parcel (0,0) and one scene there, based there, live but not
    /// yet shown.
    /// What `SceneBanGate` reads beside the preview mode: a realm, a wallet and no refusal.
    fn init_ban_gate(world: &mut World) {
        world.init_resource::<common::structs::CurrentRealm>();
        world.init_resource::<wallet::Wallet>();
        world.init_resource::<comms::SceneAdmission>();
    }

    fn world_with_live_scene() -> (World, Entity) {
        let mut world = World::new();
        let scene = setup_live_scene(&mut world);
        (world, scene)
    }

    fn setup_live_scene(world: &mut World) -> Entity {
        world.init_resource::<PreviewMode>();
        init_ban_gate(world);
        world.init_resource::<ImposterTiling>();
        world.insert_resource(ipfs_resource_with_base());
        world.init_resource::<AppConfig>();
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::splat(-10), IVec2::splat(10));
        pointers.insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "scene".to_owned(),
                urn: None,
            },
        );
        pointers.set_placement("scene", Some(IVec2::ZERO), &[IVec2::ZERO]);
        world.insert_resource(pointers);
        world.spawn((
            PrimaryUser::default(),
            GlobalTransform::from_translation(Vec3::new(8.0, 0.0, -8.0)),
        ));
        let scene = world.spawn_empty().id();
        let context = live_context(scene);
        world.entity_mut(scene).insert(context);
        let mut live_scenes = LiveScenes::default();
        live_scenes.scenes.insert("scene".to_owned(), scene);
        world.insert_resource(live_scenes);
        scene
    }

    fn live_context(scene: Entity) -> RendererSceneContext {
        RendererSceneContext::new(
            SceneId(scene),
            "scene".to_owned(),
            String::new(),
            false,
            0,
            String::new(),
            IVec2::ZERO,
            [IVec2::ZERO].into_iter().collect(),
            Vec::new(),
            SceneBounds::default(),
            Vec::new(),
            scene,
            0.0,
            false,
            "",
            false,
            false,
        )
    }

    fn handoff_app() -> (App, Entity) {
        use crate::initialize_scene::{
            realm_lifecycle_systems, CurrentImposterScene, CurrentSceneLoading, PortableScenes,
            RequiredScenes, SceneHash,
        };
        use common::structs::SceneLoadDistance;

        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            TransformPlugin,
            bevy::render::view::VisibilityPlugin,
        ))
        .init_asset::<EntityDefinition>()
        .init_asset::<Descriptor>()
        .init_resource::<Assets<Mesh>>()
        .init_resource::<Assets<bevy::render::mesh::skinning::SkinnedMeshInverseBindposes>>()
        .init_resource::<Assets<StandardMaterial>>()
        .init_resource::<Assets<SceneMaterial>>()
        .init_resource::<LodTint>()
        .register_diagnostic(Diagnostic::new(HELD_PARTNERS))
        .init_resource::<CurrentImposterScene>()
        .init_resource::<CurrentSceneLoading>()
        .init_resource::<PortableScenes>()
        .init_resource::<RequiredScenes>()
        .init_resource::<crate::initialize_scene::SceneLoadRetry>()
        .add_event::<crate::LoadSceneEvent>()
        .insert_resource(SceneLoadDistance {
            load: 0.,
            unload: 0.,
            ring: 80.,
            stand_ins: true,
            load_imposter: 0.,
        })
        .add_systems(
            Update,
            (
                scene_lod_updates(),
                crate::scene_partition::update_scene_partitions,
            )
                .chain(),
        )
        .insert_resource(common::structs::WorldHold)
        .insert_resource(ipfs::RealmInitialLocation::None)
        .add_systems(PostUpdate, realm_lifecycle_systems());
        let world = app.world_mut();
        let scene = setup_live_scene(world);
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::X, PointerResult::Nothing);
        world
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .tick_number = 6;
        world.entity_mut(scene).insert((
            SceneHash("scene".into()),
            Transform::from_xyz(2., 0., 0.),
            Visibility::Inherited,
            SceneColliderData::default(),
        ));
        for visible in [Visibility::Inherited, Visibility::Hidden] {
            world.spawn((
                ChildOf(scene),
                Transform::from_xyz(3., 1., -2.),
                visible,
                Mesh3d::default(),
                MeshMaterial3d::<SceneMaterial>::default(),
            ));
        }
        app.update();
        // Simulate a completed landing after the initial realm change.
        let world = app.world_mut();
        let player = world
            .query_filtered::<Entity, With<PrimaryUser>>()
            .single(world)
            .unwrap();
        world.entity_mut(player).remove::<crate::OutOfWorld>();
        (app, scene)
    }

    fn visible_buildings(app: &mut App) -> Vec<Vec3> {
        let world = app.world_mut();
        world.query_filtered::<(&GlobalTransform, &InheritedVisibility), (With<Mesh3d>, With<MeshMaterial3d<SceneMaterial>>)>()
            .iter(world)
            .filter(|(_, vis)| vis.get())
            .map(|(transform, _)| transform.translation())
            .collect()
    }

    fn walk_to(app: &mut App, x: i32) {
        let world = app.world_mut();
        *world
            .query_filtered::<&mut GlobalTransform, With<PrimaryUser>>()
            .single_mut(world)
            .unwrap() = player_at(IVec2::new(x, 0));
        app.update();
    }

    fn finished_lod(world: &mut World, level: LodLevel) -> (Entity, Entity) {
        let (near, mut lod) = world
            .query::<(Entity, &mut SceneLod)>()
            .iter_mut(world)
            .find(|(_, lod)| lod.hash == "scene" && lod.level == level)
            .unwrap();
        lod.state = LodState::Ready(Vec::new());
        lod.visuals = Visuals::Loading;
        let model = container(
            world,
            near,
            Some(GltfProcessed {
                instance_id: Some(SceneSpawner::default().spawn(Handle::default())),
                ..default()
            }),
        );
        world
            .entity_mut(model)
            .insert((Transform::IDENTITY, Visibility::Inherited));
        let draw = world
            .spawn((
                ChildOf(model),
                Mesh3d::default(),
                MeshMaterial3d::<SceneMaterial>::default(),
                Transform::from_xyz(6., 1., -2.),
            ))
            .id();
        (near, draw)
    }

    #[test]
    fn handoff_gate_also_rejects_empty_instances_without_a_handoff() {
        let mut world = World::new();
        world.init_resource::<LodTint>();
        world.init_resource::<Assets<StandardMaterial>>();
        world.init_resource::<Assets<SceneMaterial>>();
        let root = world
            .spawn((
                lod(LodState::Ready(Vec::new()), Visuals::Loading),
                Visibility::Hidden,
                SceneResourceLookup::default(),
            ))
            .id();
        container(
            &mut world,
            root,
            Some(GltfProcessed {
                instance_id: Some(SceneSpawner::default().spawn(Handle::default())),
                ..default()
            }),
        );
        world.run_system_once(show_scene_lods).unwrap();
        assert!(matches!(
            world.get::<SceneLod>(root).unwrap().visuals,
            Visuals::Nothing
        ));
        assert_eq!(world.get::<Visibility>(root), Some(&Visibility::Hidden));
    }

    #[test]
    fn handoff_survives_a_glance_away_during_an_active_load() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        app.update();
        let world = app.world_mut();
        let (root, mut near) = world
            .query::<(Entity, &mut SceneLod)>()
            .iter_mut(world)
            .find(|(_, lod)| lod.level == LodLevel::Near)
            .unwrap();
        near.state = LodState::Ready(Vec::new());
        near.visuals = Visuals::Loading;
        let pending = container(world, root, None);
        let view = |direction| {
            GlobalTransform::from(Transform::from_xyz(-40., 1., -8.).looking_to(direction, Vec3::Y))
        };
        let camera = world
            .spawn((
                common::structs::PrimaryCamera::default(),
                Camera::default(),
                view(Vec3::NEG_X),
            ))
            .id();
        for direction in [Vec3::NEG_X, Vec3::X] {
            app.world_mut().entity_mut(camera).insert(view(direction));
            app.update();
            app.update();
            assert_eq!(visible_buildings(&mut app), [Vec3::new(5., 1., -2.)]);
        }
        app.world_mut().entity_mut(pending).despawn();
        finished_lod(app.world_mut(), LodLevel::Near);
        app.update();
        assert_eq!(visible_buildings(&mut app), [Vec3::new(6., 1., -2.)]);
    }

    #[test]
    fn handoff_keeps_draws_during_an_in_place_reload() {
        let (mut app, _) = handoff_app();
        let world = app.world_mut();
        let player = world
            .query_filtered::<Entity, With<PrimaryUser>>()
            .single(world)
            .unwrap();
        world.entity_mut(player).insert(crate::OutOfWorld {
            landing: common::structs::Landing::Stay(Vec3::ZERO),
        });
        walk_to(&mut app, -3);
        assert_eq!(visible_buildings(&mut app), [Vec3::new(5., 1., -2.)]);
    }

    #[test]
    fn handoff_skips_departures_during_teleport() {
        let (mut app, scene) = handoff_app();
        let world = app.world_mut();
        let player = world
            .query_filtered::<Entity, With<PrimaryUser>>()
            .single(world)
            .unwrap();
        // Teleport after Update sampled the old partition.
        world
            .entity_mut(player)
            .insert((player_at(IVec2::new(100, 0)), crate::OutOfWorld::default()));
        world.run_schedule(PostUpdate);
        assert!(world.get_entity(scene).is_err());
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_ignores_zero_scale_draws() {
        let (mut app, scene) = handoff_app();
        let world = app.world_mut();
        let primitive = world.get::<Children>(scene).unwrap()[0];
        world.get_mut::<Transform>(primitive).unwrap().scale = Vec3::ZERO;
        app.update();
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_skips_a_singular_world_matrix() {
        let (mut app, scene) = handoff_app();
        let world = app.world_mut();
        let primitive = world.get::<Children>(scene).unwrap()[0];
        world
            .entity_mut(primitive)
            .insert(GlobalTransform::from_scale(Vec3::new(1., 0., 1.)));
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_skips_a_scene_parked_for_imposter_baking() {
        let (mut app, scene) = handoff_app();
        app.world_mut()
            .get_mut::<Transform>(scene)
            .unwrap()
            .translation
            .y = -2000.;
        app.update();
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_omits_subtrees_synced_to_the_player_or_scene_proxy() {
        for avatar in [true, false] {
            let (mut app, scene) = handoff_app();
            let world = app.world_mut();
            let mesh = world.get::<Children>(scene).unwrap()[0];
            let mut attachment =
                world.spawn((Transform::IDENTITY, Visibility::Inherited, ChildOf(scene)));
            if avatar {
                attachment.insert(ParentPositionSync::<AvatarAttachStage>::new(scene));
            } else {
                attachment.insert(ParentPositionSync::<SceneProxyStage>::new(scene));
            }
            attachment.add_child(mesh);
            app.update();
            assert_eq!(visible_buildings(&mut app).len(), 1);
            walk_to(&mut app, -3);
            assert!(visible_buildings(&mut app).is_empty());
        }
    }

    #[test]
    fn handoff_rejects_an_oversized_copy_instead_of_masking_imposters() {
        for count in [MAX_STAND_IN_MODELS, MAX_STAND_IN_MODELS + 1] {
            let (mut app, scene) = handoff_app();
            for _ in 1..count {
                app.world_mut().spawn((
                    ChildOf(scene),
                    Transform::IDENTITY,
                    Visibility::Inherited,
                    Mesh3d::default(),
                    MeshMaterial3d::<SceneMaterial>::default(),
                ));
            }
            app.update();
            assert_eq!(visible_buildings(&mut app).len(), count);
            walk_to(&mut app, -3);
            if count == MAX_STAND_IN_MODELS {
                assert_eq!(visible_buildings(&mut app).len(), count);
            } else {
                let world = app.world_mut();
                assert!(world.query::<&SceneHandoff>().iter(world).next().is_none());
            }
        }
    }

    #[test]
    fn handoff_skips_a_client_without_rendering() {
        let (mut app, _) = handoff_app();
        app.insert_resource(common::structs::NoRenderApp);
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_omits_skinned_meshes() {
        let (mut app, scene) = handoff_app();
        let world = app.world_mut();
        let primitive = world.get::<Children>(scene).unwrap()[0];
        world
            .entity_mut(primitive)
            .insert(bevy::render::mesh::skinning::SkinnedMesh {
                inverse_bindposes: Handle::default(),
                joints: vec![scene],
            });
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_is_skipped_for_a_preview() {
        let (mut app, _) = handoff_app();
        app.world_mut().resource_mut::<PreviewMode>().is_preview = true;
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_is_skipped_for_a_portable_scene() {
        let (mut app, scene) = handoff_app();
        app.world_mut()
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .is_portable = true;
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_omits_meshes_with_morph_targets() {
        let (mut app, scene) = handoff_app();
        let world = app.world_mut();
        let primitive = world.get::<Children>(scene).unwrap()[0];
        world
            .entity_mut(primitive)
            .insert(bevy::render::mesh::morph::MeshMorphWeights::new(vec![0.5]).unwrap());
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
        assert_eq!(
            app.world_mut()
                .query::<&SceneHandoff>()
                .iter(app.world())
                .count(),
            0
        );
    }

    #[test]
    fn handoff_skips_and_releases_an_idle_scene_behind_the_camera() {
        for facing_away in [true, false] {
            let (mut app, _) = handoff_app();
            let view = |direction| {
                GlobalTransform::from(
                    Transform::from_xyz(-40., 1., -8.).looking_to(direction, Vec3::Y),
                )
            };
            let camera = app
                .world_mut()
                .spawn((
                    common::structs::PrimaryCamera::default(),
                    Camera::default(),
                    view(if facing_away { Vec3::NEG_X } else { Vec3::X }),
                ))
                .id();
            walk_to(&mut app, -3);
            assert_eq!(visible_buildings(&mut app).is_empty(), facing_away);
            if !facing_away {
                app.world_mut().entity_mut(camera).insert(view(Vec3::NEG_X));
                app.update(); // refresh partitions after the LOD update
                app.update();
                assert!(visible_buildings(&mut app).is_empty());
            }
        }
    }

    #[test]
    fn handoff_keeps_only_main_camera_draws_and_drops_texture_layers() {
        use bevy::render::view::RenderLayers;
        let (mut app, scene) = handoff_app();
        let world = app.world_mut();
        let mixed = world.get::<Children>(scene).unwrap()[0];
        world
            .entity_mut(mixed)
            .insert(RenderLayers::from_layers(&[0, 9]));
        world.spawn((
            ChildOf(scene),
            Transform::from_xyz(8., 0., 0.),
            Mesh3d::default(),
            MeshMaterial3d::<SceneMaterial>::default(),
            RenderLayers::layer(9),
        ));
        app.update();
        walk_to(&mut app, -3);
        assert_eq!(visible_buildings(&mut app), [Vec3::new(5., 1., -2.)]);
        let world = app.world_mut();
        assert!(world
            .query_filtered::<&RenderLayers, With<Mesh3d>>()
            .iter(world)
            .all(|layers| layers == &RenderLayers::default()));
    }

    #[test]
    fn handoff_uses_the_player_position_even_if_lifecycle_focus_is_overridden() {
        let (mut app, _) = handoff_app();
        app.world_mut().resource_mut::<PreviewMode>().preview_parcel = Some(IVec2::new(-3, 0));
        walk_to(&mut app, -8);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_releases_the_parcels_when_both_levels_have_failed() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        app.update();
        for level in [LodLevel::Near, LodLevel::Far] {
            let world = app.world_mut();
            let mut lod = world
                .query::<&mut SceneLod>()
                .iter_mut(world)
                .find(|lod| lod.level == level)
                .unwrap();
            lod.state = LodState::Nothing;
            app.update();
            assert_eq!(
                visible_buildings(&mut app).is_empty(),
                level == LodLevel::Far
            );
        }
    }

    #[test]
    fn handoff_budget_evicts_behind_before_farther_in_view() {
        let (mut app, _) = handoff_app();
        let world = app.world_mut();
        let cap = world.resource::<AppConfig>().near_lods_cap();
        for i in 0..cap {
            world.spawn((
                SceneHandoff {
                    hash: format!("slot-{i}"),
                    parcels: vec![IVec2::X],
                },
                if i == 0 {
                    at_ring(1, true)
                } else {
                    at_ring(3, false)
                },
            ));
        }
        *world
            .query_filtered::<&mut GlobalTransform, With<PrimaryUser>>()
            .single_mut(world)
            .unwrap() = player_at(IVec2::new(-3, 0));
        world.run_schedule(PostUpdate);
        let mut handoffs = world.query_filtered::<&Partition, With<SceneHandoff>>();
        assert_eq!(handoffs.iter(world).count(), cap);
        assert!(handoffs.iter(world).all(|p| !p.0.is_behind));
    }

    #[test]
    fn handoff_trims_the_farthest_scene_when_the_near_count_drops() {
        let (mut app, _) = handoff_app();
        let world = app.world_mut();
        world.resource_mut::<AppConfig>().near_lod_ring = 2;
        let cap = world.resource::<AppConfig>().near_lods_cap();
        let far = IVec2::new(3, 0);
        // Both listed parcels are three rings out, but the second scene
        // also has a nearer parcel whose pointer hasn't arrived.
        let partial = IVec2::new(0, 3);
        for (i, p) in [far, partial]
            .into_iter()
            .chain(crate::ring_parcels(IVec2::ZERO, 2).filter(|p| *p != IVec2::ZERO))
            .take(cap + 1)
            .enumerate()
        {
            let hash = format!("slot-{i}");
            world.resource_mut::<ScenePointers>().insert(
                p,
                PointerResult::Exists {
                    hash: hash.clone(),
                    urn: None,
                },
            );
            world.spawn(SceneHandoff {
                hash,
                parcels: if p == partial {
                    vec![p, IVec2::Y]
                } else {
                    vec![p]
                },
            });
        }
        world
            .run_system_once(crate::scene_partition::update_scene_partitions)
            .unwrap();
        app.update();
        let world = app.world_mut();
        let mut handoffs = world.query::<&SceneHandoff>();
        assert_eq!(handoffs.iter(world).count(), cap);
        assert!(!handoffs.iter(world).any(|h| h.parcels.contains(&far)));
        assert!(handoffs.iter(world).any(|h| h.parcels.contains(&partial)));
    }

    #[test]
    fn handoff_waits_for_geometry_even_if_the_instance_finished() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        app.update();
        let (_, draw) = finished_lod(app.world_mut(), LodLevel::Near);
        app.world_mut().entity_mut(draw).despawn();
        app.update();
        assert_eq!(visible_buildings(&mut app), [Vec3::new(5., 1., -2.)]);
    }

    #[test]
    fn handoff_partial_far_mesh_leaves_the_slot_for_another_scene() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        app.update();
        let world = app.world_mut();
        let (far, _) = finished_lod(world, LodLevel::Far);
        world.get_mut::<SceneLod>(far).unwrap().parcels.clear();
        let parcel = IVec2::new(5, 0);
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.insert(
            parcel,
            PointerResult::Exists {
                hash: "other".into(),
                urn: None,
            },
        );
        pointers.set_placement("other", Some(parcel), &[parcel]);
        let other = world
            .spawn((
                SceneLod {
                    hash: "other".into(),
                    level: LodLevel::Far,
                    base: Some(parcel),
                    parcels: vec![parcel],
                    ..lod(
                        LodState::Ready(vec![StandInModel {
                            file: "other.glb".into(),
                            transform: Transform::IDENTITY,
                        }]),
                        Visuals::Off,
                    )
                },
                at_ring(8, false),
                SceneResourceLookup::default(),
                Visibility::Hidden,
            ))
            .id();
        app.update();
        assert!(app.world().get_entity(far).is_err());
        assert!(matches!(
            app.world().get::<SceneLod>(other).unwrap().visuals,
            Visuals::Loading
        ));
        assert_eq!(visible_buildings(&mut app), [Vec3::new(5., 1., -2.)]);

        // The far mesh is clipped to the parcels it covers. Once
        // a complete one is available it can take over in a single frame.
        finished_lod(app.world_mut(), LodLevel::Far);
        app.update();
        assert_eq!(visible_buildings(&mut app), [Vec3::new(6., 1., -2.)]);
    }

    #[test]
    fn handoff_waits_for_missing_parcels_before_starting_a_far_mesh() {
        let (mut app, scene) = handoff_app();
        app.world_mut()
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .parcels
            .insert(IVec2::Y);
        walk_to(&mut app, -3);
        app.update();
        assert_eq!(visible_buildings(&mut app), [Vec3::new(5., 1., -2.)]);
        let world = app.world_mut();
        assert!(world
            .query::<&SceneLod>()
            .iter(world)
            .all(|lod| lod.level != LodLevel::Far));
        world.resource_mut::<ScenePointers>().insert(
            IVec2::Y,
            PointerResult::Exists {
                hash: "scene".into(),
                urn: None,
            },
        );
        app.update();
        finished_lod(app.world_mut(), LodLevel::Far);
        app.update();
        assert_eq!(visible_buildings(&mut app), [Vec3::new(6., 1., -2.)]);
    }

    #[test]
    fn handoff_does_not_retain_a_superseded_parcel_on_unload() {
        let (mut app, scene) = handoff_app();
        let world = app.world_mut();
        world
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .parcels
            .insert(IVec2::X);
        // The scene used to span two parcels. The east one has been cleared.
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_is_cleared_on_realm_change() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        app.world_mut()
            .resource_mut::<common::structs::CurrentRealm>()
            .address = "other".into();
        app.update();
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_yields_to_returning_live_content() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        walk_to(&mut app, -1);
        let world = app.world_mut();
        let scene = world.resource::<LiveScenes>().scenes["scene"];
        world
            .entity_mut(scene)
            .remove::<crate::initialize_scene::SceneLoading>()
            .insert(live_context(scene));
        app.update();
        assert_eq!(visible_buildings(&mut app).len(), 1);
        app.world_mut()
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .tick_number = 6;
        app.update();
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_keeps_visible_geometry_until_the_near_models_draw() {
        let (mut app, scene) = handoff_app();
        let building = [Vec3::new(5., 1., -2.)];
        assert_eq!(visible_buildings(&mut app), building);
        walk_to(&mut app, -2);
        assert!(app.world().get::<SceneColliderData>(scene).is_some());

        walk_to(&mut app, -3);
        assert!(app.world().get_entity(scene).is_err());
        assert!(app.world().resource::<LiveScenes>().scenes.is_empty());
        assert_eq!(
            app.world_mut()
                .query::<&SceneColliderData>()
                .iter(app.world())
                .count(),
            0
        );
        assert_eq!(visible_buildings(&mut app), building, "unload frame");
        for frame in 0..120 {
            app.update();
            assert_eq!(
                visible_buildings(&mut app),
                building,
                "waiting frame {frame}"
            );
        }

        finished_lod(app.world_mut(), LodLevel::Near);
        app.update();
        assert_eq!(visible_buildings(&mut app), [Vec3::new(6., 1., -2.)]);
        assert_eq!(
            app.world_mut().query::<&Mesh3d>().iter(app.world()).count(),
            1
        );
    }

    #[test]
    fn handoff_drops_the_draws_when_the_player_leaves_near_coverage() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        assert_eq!(visible_buildings(&mut app).len(), 1);
        walk_to(&mut app, -5);
        assert!(visible_buildings(&mut app).is_empty());
    }

    fn refuse_scene(app: &mut App) {
        let mut wallet = wallet::Wallet::default();
        wallet.finalize_as_guest_with_seed([1; 32]);
        let address = wallet.address().unwrap();
        app.insert_resource(wallet);
        app.insert_resource(
            comms::SceneAdmission::from_refusal(
                403,
                Some("User is banned from this scene"),
                false,
                "scene",
            )
            .for_session("", address),
        );
    }

    #[test]
    fn handoff_is_skipped_for_a_refused_scene() {
        let (mut app, _) = handoff_app();
        refuse_scene(&mut app);
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_respects_a_refusal_while_models_load() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        assert_eq!(visible_buildings(&mut app).len(), 1);
        refuse_scene(&mut app);
        app.update();
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_is_discarded_when_the_parcel_changes_deployment() {
        let (mut app, _) = handoff_app();
        walk_to(&mut app, -3);
        assert_eq!(visible_buildings(&mut app).len(), 1);
        app.world_mut().resource_mut::<ScenePointers>().insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "other".into(),
                urn: None,
            },
        );
        app.update();
        assert!(visible_buildings(&mut app).is_empty());
    }

    #[test]
    fn handoff_prefers_a_nearer_departure_when_full() {
        let (mut app, _) = handoff_app();
        let world = app.world_mut();
        let cap = world.resource::<AppConfig>().near_lods_cap();
        // From (-3, 0) the far edge is at x = -7. Populate the other
        // slots with scenes closer than the building at the origin.
        let far = IVec2::new(-7, 0);
        for (i, p) in std::iter::once(far)
            .chain(crate::ring_parcels(IVec2::new(-3, 0), 2))
            .take(cap)
            .enumerate()
        {
            let hash = format!("other-{i}");
            world.resource_mut::<ScenePointers>().insert(
                p,
                PointerResult::Exists {
                    hash: hash.clone(),
                    urn: None,
                },
            );
            world.spawn(SceneHandoff {
                hash,
                parcels: vec![p],
            });
        }
        walk_to(&mut app, -3);
        assert_eq!(visible_buildings(&mut app).len(), 1);
        let world = app.world_mut();
        let mut handoffs = world.query::<&SceneHandoff>();
        assert_eq!(handoffs.iter(world).count(), cap);
        assert!(!handoffs.iter(world).any(|h| h.parcels.contains(&far)));
    }

    #[test]
    fn handoff_is_skipped_when_stand_ins_are_disabled() {
        let (mut app, _) = handoff_app();
        app.world_mut()
            .resource_mut::<common::structs::SceneLoadDistance>()
            .stand_ins = false;
        walk_to(&mut app, -3);
        assert!(visible_buildings(&mut app).is_empty());
    }

    fn stand_ins(world: &mut World) -> usize {
        world.query::<&SceneLod>().iter(world).count()
    }

    /// A scene whose content has been on screen gets no stand-in again, even when its content
    /// stops showing (its tick count is wound back here to stand for that).
    #[test]
    fn a_scene_once_shown_never_restarts_its_stand_in() {
        let (mut world, scene) = world_with_live_scene();
        world.run_system_once(update_scene_lods).unwrap();
        // a near LOD, and a far LOD, which without imposters fits anywhere in the far ring
        assert_eq!(stand_ins(&mut world), 2);

        world
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .tick_number = 6;
        world.run_system_once(mark_shown_scenes).unwrap();
        assert!(world.get::<ContentWasShown>(scene).is_some());
        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(stand_ins(&mut world), 0);

        world
            .get_mut::<RendererSceneContext>(scene)
            .unwrap()
            .tick_number = 0;
        assert!(!world
            .get::<RendererSceneContext>(scene)
            .unwrap()
            .content_shown());
        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(stand_ins(&mut world), 0);
    }

    /// A scene that refuses the local player as banned is never live, so it must not be shown or
    /// made solid by a stand-in: the ones it has go with the refusal, none starts while it
    /// stands, and they come back once the refusal is gone.
    #[test]
    fn a_refused_scene_has_no_stand_in() {
        let (mut world, _) = world_with_live_scene();
        // a refused scene is unloaded
        world.resource_mut::<LiveScenes>().scenes.clear();
        let mut wallet = wallet::Wallet::default();
        wallet.finalize_as_guest_with_seed([1; 32]);
        let address = wallet.address().unwrap();
        world.insert_resource(wallet);

        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(stand_ins(&mut world), 2);

        world.insert_resource(
            comms::SceneAdmission::from_refusal(
                403,
                Some("User is banned from this scene"),
                false,
                "scene",
            )
            .for_session("", address),
        );
        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(stand_ins(&mut world), 0);
        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(stand_ins(&mut world), 0);

        world.insert_resource(comms::SceneAdmission::allowed("scene").for_session("", address));
        world.run_system_once(update_scene_lods).unwrap();
        assert_eq!(stand_ins(&mut world), 2);
    }

    /// A stand-in's colliders block as soon as its colliders part registers them, while nothing
    /// of the stand-in is drawn: a player backing into a loading scene is stopped by it.
    #[test]
    fn a_stand_in_collides_while_nothing_is_drawn() {
        use bevy::{
            diagnostic::FrameCount,
            gltf::{Gltf, GltfMesh, GltfNode},
        };
        use dcl_component::proto_components::sdk::components::ColliderLayer;

        use crate::{
            update_world::mesh_collider::{
                update_colliders, ColliderShapes, CtCollider, MeshCollider,
            },
            ContainerEntity,
        };

        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Mesh>()
            .init_asset::<Gltf>()
            .init_asset::<GltfMesh>()
            .init_asset::<GltfNode>()
            .init_resource::<FrameCount>()
            .init_resource::<ColliderShapes>()
            .insert_resource(ipfs_resource())
            .add_systems(Update, update_colliders::<CtCollider>);

        let stand_in = app
            .world_mut()
            .spawn((
                lod(LodState::Ready(Vec::new()), Visuals::Off),
                Visibility::Hidden,
            ))
            .id();
        let root = app
            .world_mut()
            .spawn((
                StandInColliders,
                Visibility::Hidden,
                SceneColliderData::default(),
                ChildOf(stand_in),
            ))
            .id();
        let node = app.world_mut().spawn_empty().id();
        app.world_mut().entity_mut(node).insert((
            ContainerEntity {
                container: node,
                root,
                container_id: SceneEntityId::new(FIRST_CONTAINER_ID, 0),
            },
            GlobalTransform::IDENTITY,
            MeshCollider::<CtCollider>::default(),
        ));
        let blocks = |app: &mut App| {
            app.world_mut()
                .get_mut::<SceneColliderData>(root)
                .unwrap()
                .cast_ray_nearest(
                    Vec3::new(0.0, 5.0, 0.0),
                    Vec3::NEG_Y,
                    10.0,
                    ColliderLayer::ClPhysics as u32,
                    true,
                    false,
                    None,
                )
                .is_some()
        };

        assert!(!blocks(&mut app));
        app.update();
        assert!(blocks(&mut app));
    }

    /// the default imposter distances, focused on parcel (0,0)
    fn default_tiling() -> Tiling {
        Tiling {
            origin_parcel: IVec2::ZERO,
            min_distance: 0.0,
            distance_scale: 1.0,
            distances: vec![100.0, 200.0, 400.0, 800.0, 1600.0, 99999.0],
        }
    }

    /// The imposters' distance to a tile: from the focus parcel's centre (8, 8) to the tile's
    /// closest point, here a 4x4 tile west of the focus, at negative coordinates.
    #[test]
    fn tile_distance_is_to_the_closest_point() {
        let tiling = default_tiling();
        assert_eq!(tiling.tile_distance(IVec2::new(-16, 0), 2), 200.0);
        assert!(tiling.level_allowed(2, 200.0));
        assert!(!tiling.level_allowed(2, 199.0));
        assert!(tiling.level_allowed(0, 0.0));
    }

    #[test]
    fn tile_level_follows_the_imposter_distances() {
        let tiling = default_tiling();
        // the 2x2 tile around the focus is too close for level 1
        assert_eq!(tiling.level(IVec2::new(1, 0)), 0);
        // 152 m: its 4x4 tile starts 120 m away, too close for level 2; its 2x2 tile is level 1
        assert_eq!(tiling.level(IVec2::new(10, 0)), 1);
        assert_eq!(tiling.level(IVec2::new(-10, 0)), 1);
        // 248 m: its 4x4 tile is far enough for level 2
        assert_eq!(tiling.level(IVec2::new(16, 0)), 2);
    }

    #[test]
    fn far_lod_stays_out_of_larger_tiles() {
        let tiling = ImposterTiling::Known(default_tiling());
        assert!(far_lod_fits(
            &tiling,
            &[IVec2::new(10, 0), IVec2::new(12, 0)]
        ));
        // one parcel in a level-2 tile keeps the whole scene to the imposters
        assert!(!far_lod_fits(
            &tiling,
            &[IVec2::new(12, 0), IVec2::new(16, 0)]
        ));
        // without imposters only the far ring bounds it
        assert!(far_lod_fits(&ImposterTiling::Off, &[IVec2::new(16, 0)]));
        // before they publish a layout nothing fits
        assert!(!far_lod_fits(&ImposterTiling::Pending, &[IVec2::new(1, 0)]));
        assert!(!far_lod_fits(&ImposterTiling::Pending, &[]));
    }

    /// A far LOD is placed from the base parcel the realm listed for its scene: a scene listed
    /// without one gets only its near LOD. The far LOD keeps the parcels the pointers name.
    #[test]
    fn a_far_lod_needs_the_listed_base() {
        let (mut world, _) = world_with_live_scene();
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.insert(
            IVec2::new(1, 0),
            PointerResult::Exists {
                hash: "scene".to_owned(),
                urn: None,
            },
        );
        world.run_system_once(update_scene_lods).unwrap();
        let far = world
            .query::<&SceneLod>()
            .iter(&world)
            .find(|lod| lod.level == LodLevel::Far)
            .unwrap();
        assert_eq!(far.base, Some(IVec2::ZERO));
        let mut parcels = far.parcels.clone();
        parcels.sort_by_key(|parcel| (parcel.x, parcel.y));
        assert_eq!(parcels, vec![IVec2::ZERO, IVec2::new(1, 0)]);

        // a new realm forgets the bases with the pointers
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.set_realm(IVec2::splat(-10), IVec2::splat(10));
        assert_eq!(pointers.base("scene"), None);
        pointers.insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "scene".to_owned(),
                urn: None,
            },
        );
        world.run_system_once(update_scene_lods).unwrap();
        let levels = world
            .query::<&SceneLod>()
            .iter(&world)
            .map(|lod| lod.level)
            .collect::<Vec<_>>();
        assert_eq!(levels, vec![LodLevel::Near]);
    }

    #[test]
    fn reassigning_a_stationary_parcel_invalidates_only_its_cached_tiles() {
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::splat(-4), IVec2::splat(3));
        pointers.set_all_scenes_known();
        let at = IVec2::new(-1, 0);
        let deployment = |hash: &str| PointerResult::Exists {
            hash: hash.into(),
            urn: None,
        };
        pointers.insert(at, deployment("first"));
        let before = pointers.crc(at, 2).unwrap();
        let neighbour = pointers.crc(IVec2::ZERO, 2);
        pointers.insert(at, deployment("first"));
        assert!(pointers.take_invalidated_tiles().is_none());

        pointers.insert(at, deployment("second"));
        let changed = pointers.take_invalidated_tiles().unwrap();
        assert_eq!(changed.len(), 3);
        assert!(changed.contains(&(at, 0)));
        assert!(changed.contains(&(IVec2::new(-2, 0), 1)));
        assert!(changed.contains(&(IVec2::new(-4, 0), 2)));
        assert_ne!(pointers.crc(at, 2), Some(before));
        assert_eq!(pointers.crc(IVec2::ZERO, 2), neighbour);
        assert!(pointers.take_invalidated_tiles().is_none());

        pointers.insert(at, PointerResult::Nothing);
        assert_eq!(pointers.crc(at, 2), Some(0));
        pointers.set_realm(IVec2::splat(-4), IVec2::splat(3));
        assert!(pointers.take_invalidated_tiles().is_none());
    }

    #[test]
    fn replacing_a_deployment_or_learning_its_base_invalidates_a_stationary_scan() {
        let (mut world, _) = world_with_live_scene();
        let mut schedule = Schedule::default();
        schedule.add_systems(update_scene_lods);
        schedule.run(&mut world);
        let mut lods = world.query::<(Entity, &SceneLod)>();
        let old = lods
            .iter(&world)
            .map(|(entity, _)| entity)
            .collect::<Vec<_>>();
        assert_eq!(old.len(), 2);

        world.resource_mut::<ScenePointers>().insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "new".into(),
                urn: None,
            },
        );
        schedule.run(&mut world);
        assert!(old.iter().all(|&entity| world.get_entity(entity).is_err()));
        let (_, pending) = lods.single(&world).unwrap();
        assert_eq!(pending.hash, "new");
        assert_eq!(pending.level, LodLevel::Near);
        assert!(pending.covered_parcels().is_empty());

        world.resource_mut::<ScenePointers>().set_placement(
            "new",
            Some(IVec2::ZERO),
            &[IVec2::ZERO],
        );
        schedule.run(&mut world);
        let (_, far) = lods
            .iter(&world)
            .find(|(_, lod)| lod.level == LodLevel::Far)
            .unwrap();
        assert_eq!(far.hash, "new");
        assert!(far.covered_parcels().is_empty());
        world.insert_resource(ImposterTiling::Pending);
        schedule.run(&mut world);
        assert_eq!(lods.single(&world).unwrap().1.level, LodLevel::Near);
    }

    #[test]
    fn partial_reassignment_preserves_near_draw_and_rebuilds_only_stand_in_colliders() {
        let (mut world, live) = world_with_live_scene();
        world.insert_resource(ImposterTiling::Pending);
        let owner = |hash: &str| PointerResult::Exists {
            hash: hash.into(),
            urn: None,
        };
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::X, owner("scene"));
        let mut schedule = Schedule::default();
        schedule.add_systems(update_scene_lods);
        schedule.run(&mut world);
        let root = world
            .query_filtered::<Entity, With<SceneLod>>()
            .single(&world)
            .unwrap();
        let mut lod = world.get_mut::<SceneLod>(root).unwrap();
        lod.state = LodState::Ready(Vec::new());
        lod.visuals = Visuals::Shown;
        let bounds = lod.clip_bounds(None);
        world
            .entity_mut(root)
            .insert((bounds, SceneEntityDefinitionHandle(Handle::default())));
        let colliders = world.spawn((StandInColliders, ChildOf(root))).id();
        let model = world.spawn((GltfPart::Visuals, ChildOf(root))).id();

        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::X, owner("next"));
        schedule.run(&mut world);
        let check = |world: &World, parcels: &[IVec2]| {
            let lod = world.get::<SceneLod>(root).unwrap();
            assert_eq!(lod.covered_parcels(), parcels);
            // The horizontal clip changes, but both parcels belong to the same
            // two-parcel definition. Retained buildings must keep their tops.
            assert_eq!(
                world.get::<StandInBounds>(root).unwrap().0,
                SceneBounds::rect(&BoundRegion::new(IVec2::ZERO, *parcels.last().unwrap(), 2))
            );
            assert!(world.get::<GltfPart>(model).is_some());
            assert!(world.get::<RendererSceneContext>(live).is_some());
        };
        check(&world, &[IVec2::ZERO]);
        assert!(world.get::<StandInColliders>(colliders).is_none());
        schedule.run(&mut world);
        check(&world, &[IVec2::ZERO]);

        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::X, owner("scene"));
        schedule.run(&mut world);
        check(&world, &[IVec2::ZERO, IVec2::X]);
        let mut roots = world.query_filtered::<Entity, With<StandInColliders>>();
        let replacement = roots.single(&world).unwrap();
        assert_eq!(world.get::<ChildOf>(replacement).unwrap().parent(), root);
        schedule.run(&mut world);
        assert_eq!(roots.single(&world).unwrap(), replacement);
    }

    #[test]
    fn losing_every_defined_parcel_retires_both_parts_until_ownership_returns() {
        let (mut world, _) = world_with_live_scene();
        world.insert_resource(ImposterTiling::Pending);
        let owner = PointerResult::Exists {
            hash: "scene".into(),
            urn: None,
        };
        // The listing also names X, which the loaded definition does not cover.
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::X, owner.clone());
        let mut schedule = Schedule::default();
        schedule.add_systems(update_scene_lods);
        schedule.run(&mut world);
        let root = world
            .query_filtered::<Entity, With<SceneLod>>()
            .single(&world)
            .unwrap();
        let mut lod = world.get_mut::<SceneLod>(root).unwrap();
        lod.parcels = vec![IVec2::ZERO];
        lod.state = LodState::Ready(Vec::new());
        lod.visuals = Visuals::Shown;
        let bounds = lod.clip_bounds(None);
        world
            .entity_mut(root)
            .insert((bounds, Visibility::Inherited));
        let colliders = world.spawn((StandInColliders, ChildOf(root))).id();
        let model = world.spawn((GltfPart::Visuals, ChildOf(root))).id();

        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::ZERO, PointerResult::Nothing);
        schedule.run(&mut world);
        assert!(world.get_entity(colliders).is_err());
        assert!(world.get_entity(model).is_err());
        assert!(world.get::<StandInBounds>(root).is_none());
        assert_eq!(world.get::<Visibility>(root), Some(&Visibility::Hidden));
        assert!(!world.get::<SceneLod>(root).unwrap().shown());

        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::Y, PointerResult::Nothing);
        schedule.run(&mut world);
        assert!(matches!(
            world.get::<SceneLod>(root).unwrap().state,
            LodState::Nothing
        ));
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::ZERO, owner);
        schedule.run(&mut world);
        let lod = world.get::<SceneLod>(root).unwrap();
        assert!(matches!(lod.state, LodState::Pending));
        assert_eq!(lod.parcels, [IVec2::ZERO]);
    }

    #[test]
    fn handoffs_and_near_clips_agree_beyond_the_known_realm() {
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::ZERO, IVec2::ZERO);
        let mut near = lod(LodState::Definition(Handle::default()), Visuals::Off);
        near.parcels = vec![IVec2::X];
        assert!(!near.reconcile_near(&pointers));
        assert!(!changed_parcel(&pointers, &near.hash, IVec2::X));
        pointers.insert(
            IVec2::X * 2,
            PointerResult::Exists {
                hash: "other".into(),
                urn: None,
            },
        );
        pointers.insert(IVec2::X, PointerResult::Nothing);
        assert!(changed_parcel(&pointers, &near.hash, IVec2::X));
        assert!(near.reconcile_near(&pointers));
        assert!(near.parcels.is_empty());
    }

    #[test]
    fn late_definition_keeps_unresolved_and_unscanned_parcels_only_dropping_conflicts() {
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::splat(-50), IVec2::splat(50));
        let distant = IVec2::new(40, 0);
        for (parcel, hash) in [
            (IVec2::ZERO, "scene"),
            (distant, "scene"),
            (IVec2::X, "next"),
        ] {
            pointers.insert(
                parcel,
                PointerResult::Exists {
                    hash: hash.into(),
                    urn: None,
                },
            );
        }
        pointers.insert(IVec2::Y, PointerResult::Nothing);
        let mut near = lod(LodState::Definition(Handle::default()), Visuals::Off);
        near.parcels = vec![IVec2::ZERO, IVec2::X, IVec2::Y, IVec2::ONE, distant];
        assert!(near.reconcile_near(&pointers));
        assert_eq!(near.parcels, [IVec2::ZERO, IVec2::ONE, distant]);
        assert!(!near.reconcile_near(&pointers));
    }

    #[test]
    fn far_height_survives_walking_away_and_reassigning_the_middle_parcel() {
        use scene_material::SceneBound;

        let (mut world, _) = world_with_live_scene();
        world.resource_mut::<AppConfig>().far_lod_ring = 12;
        let player = world
            .query_filtered::<Entity, With<PrimaryUser>>()
            .single(&world)
            .unwrap();
        let strip = [IVec2::new(10, 0), IVec2::new(11, 0), IVec2::new(12, 0)];
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.set_realm(IVec2::splat(-20), IVec2::splat(20));
        for &parcel in &strip {
            pointers.insert(
                parcel,
                PointerResult::Exists {
                    hash: "scene".into(),
                    urn: None,
                },
            );
        }
        pointers.set_placement("scene", Some(strip[0]), &strip);
        let mut schedule = Schedule::default();
        schedule.add_systems(update_scene_lods);
        schedule.run(&mut world);
        let (far, lod) = world.query::<(Entity, &SceneLod)>().single(&world).unwrap();
        assert_eq!(lod.level, LodLevel::Far);
        let bounds = lod.clip_bounds(None);
        world.entity_mut(far).insert(bounds);
        let mut lod = world.get_mut::<SceneLod>(far).unwrap();
        lod.state = LodState::Ready(Vec::new());
        lod.visuals = Visuals::Shown;
        let check = |world: &World, parcels: &[IVec2]| {
            assert_eq!(
                world.get::<SceneLod>(far).unwrap().covered_parcels(),
                parcels
            );
            let bounds = &world.get::<StandInBounds>(far).unwrap().0;
            assert_eq!(
                SceneBound::new(bounds, 0.).data.rect_height,
                BoundRegion::height_for_parcels(3)
            );
        };
        check(&world, &strip);
        world
            .entity_mut(player)
            .insert(player_at(IVec2::new(-2, 0)));
        schedule.run(&mut world);
        check(&world, &strip[..1]);
        world.entity_mut(player).insert(player_at(IVec2::ZERO));
        world
            .resource_mut::<ScenePointers>()
            .insert(strip[1], PointerResult::Nothing);
        world.resource_mut::<ScenePointers>().set_placement(
            "scene",
            Some(strip[0]),
            &[strip[0], strip[2]],
        );
        schedule.run(&mut world);
        check(&world, &[strip[0], strip[2]]);
    }

    #[test]
    fn low_plaza_reclips_loaded_materials_and_tile_exclusion_together() {
        use scene_material::{gltf_scene_material, SceneBound};

        let (mut world, _) = world_with_live_scene();
        world.resource_mut::<AppConfig>().far_lod_ring = 12;
        world.init_resource::<Assets<ShaderStorageBuffer>>();
        world.init_resource::<Assets<SceneMaterial>>();
        let player = world
            .query_filtered::<Entity, With<PrimaryUser>>()
            .single(&world)
            .unwrap();
        world
            .entity_mut(player)
            .insert(player_at(IVec2::new(-10, 0)));
        let plaza: Vec<_> = (-3..=3)
            .flat_map(|x| (-4..=9).map(move |y| IVec2::new(x, y)))
            .filter(|p| match p.y {
                -4 | -3 => p.x.abs() <= 1,
                -2..=1 => true,
                2..=8 => p.x.abs() <= 2,
                _ => p.x == 0,
            })
            .collect();
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.set_realm(IVec2::splat(-20), IVec2::splat(20));
        for &parcel in &plaza {
            pointers.insert(
                parcel,
                PointerResult::Exists {
                    hash: "scene".into(),
                    urn: None,
                },
            );
        }
        let base = IVec2::new(-3, -2);
        pointers.set_placement("scene", Some(base), &plaza);
        let mut schedule = Schedule::default();
        schedule.add_systems(update_scene_lods);
        schedule.run(&mut world);
        let (far, lod) = world.query::<(Entity, &SceneLod)>().single(&world).unwrap();
        assert_eq!(lod.level, LodLevel::Far);
        assert!(lod.covered_parcels().is_empty());
        assert_eq!(plaza.len(), 70);
        assert_eq!(lod.parcels, &plaza[..66]);

        let partial = &plaza[..66];
        let (transform, bounds) =
            world.resource_scope(|world, mut buffers: Mut<Assets<ShaderStorageBuffer>>| {
                placement(
                    base,
                    world.get::<SceneLod>(far).unwrap(),
                    Some(&mut buffers),
                )
            });
        let original = SceneBound::new(&bounds.0, 1.25);
        let old_table = original.cells.clone();
        let mut material = gltf_scene_material(&StandardMaterial::default(), original);
        let mut materials = world.resource_mut::<Assets<SceneMaterial>>();
        let normal = materials.add(material.clone());
        material.extension.inverted_scale = true;
        let inverted = materials.add(material);
        world.init_resource::<InvertedMaterials>();
        world
            .resource_mut::<InvertedMaterials>()
            .insert(normal.clone(), inverted.clone());
        world
            .get_mut::<SceneResourceLookup>(far)
            .unwrap()
            .materials
            .insert(Handle::default(), normal.clone());
        world.entity_mut(far).insert((transform, bounds));
        let mut lod = world.get_mut::<SceneLod>(far).unwrap();
        lod.state = LodState::Ready(vec![]);
        lod.visuals = Visuals::Shown;

        let check = |world: &World, parcels: &[IVec2]| {
            assert_eq!(
                world.get::<SceneLod>(far).unwrap().covered_parcels(),
                parcels
            );
            let clip = SceneBound::new(&world.get::<StandInBounds>(far).unwrap().0, 1.25);
            assert_eq!(clip.data.rect_height, BoundRegion::height_for_parcels(70));
            for (handle, flipped) in [(&normal, false), (&inverted, true)] {
                let ext = &world
                    .resource::<Assets<SceneMaterial>>()
                    .get(handle)
                    .unwrap()
                    .extension;
                assert_eq!(ext.data, clip.data);
                assert_eq!(ext.cells, clip.cells);
                assert_eq!(ext.inverted_scale, flipped);
            }
            clip.cells
        };
        assert_eq!(check(&world, partial), old_table);
        world
            .entity_mut(player)
            .insert(player_at(IVec2::new(-9, 0)));
        schedule.run(&mut world);
        let full_table = check(&world, &plaza);
        assert_ne!(full_table, old_table);
        // Neither a steady frame nor an equal rescan touches the materials or cell table.
        let changed = world.resource_ref::<Assets<SceneMaterial>>().last_changed();
        schedule.run(&mut world);
        assert_eq!(check(&world, &plaza), full_table);
        world
            .entity_mut(player)
            .insert(player_at(IVec2::new(-8, 0)));
        schedule.run(&mut world);
        assert_eq!(check(&world, &plaza), full_table);
        assert_eq!(
            world.resource_ref::<Assets<SceneMaterial>>().last_changed(),
            changed
        );
        world
            .entity_mut(player)
            .insert(player_at(IVec2::new(-10, 0)));
        schedule.run(&mut world);
        assert_ne!(check(&world, partial), full_table);
    }

    fn start_app() -> App {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<EntityDefinition>()
            .init_asset::<Descriptor>()
            .init_resource::<LiveScenes>()
            .init_resource::<ScenePointers>()
            .init_resource::<AppConfig>()
            .insert_resource(ipfs_resource());
        app
    }

    #[test]
    fn definition_and_listing_can_arrive_in_either_order_without_changing_ownership() {
        for listed in [false, true] {
            let mut app = start_app();
            let mut pointers = app.world_mut().resource_mut::<ScenePointers>();
            pointers.set_realm(IVec2::ZERO, IVec2::ONE);
            pointers.insert(IVec2::X, PointerResult::Nothing);
            if listed {
                pointers.set_placement("scene", Some(IVec2::ZERO), &[IVec2::ZERO]);
            }
            let before = pointers.generation();
            let definition = app.world().resource::<AssetServer>().add(EntityDefinition {
                id: "scene".into(),
                metadata: Some(
                    json!({"main": "game.js", "scene": {"base": "0,0", "parcels": ["0,0", "1,0"]}}),
                ),
                ..default()
            });
            app.update();
            let world = app.world_mut();
            let root = world
                .spawn(lod(LodState::Definition(definition), Visuals::Off))
                .id();
            world.run_system_once(start_scene_lods).unwrap();
            assert_eq!(world.get::<SceneLod>(root).unwrap().parcels, [IVec2::ZERO]);
            let mut pointers = world.resource_mut::<ScenePointers>();
            assert_ne!(pointers.generation(), before);
            if !listed {
                assert_eq!(pointers.base("scene"), None);
                pointers.set_placement("scene", Some(IVec2::ZERO), &[IVec2::ZERO]);
            }
            assert_eq!(pointers.base("scene"), Some(IVec2::ZERO));
            assert_eq!(
                pointers.full_footprint("scene", 1).as_deref(),
                Some(&[IVec2::ZERO, IVec2::X][..])
            );
            assert!(matches!(
                pointers.get(IVec2::X),
                Some(PointerResult::Nothing)
            ));
        }
    }

    #[test]
    fn a_definition_with_no_retained_parcels_never_publishes_unbounded_materials() {
        let mut app = start_app();
        let mut pointers = app.world_mut().resource_mut::<ScenePointers>();
        pointers.set_realm(IVec2::ZERO, IVec2::ONE);
        pointers.insert(IVec2::ZERO, PointerResult::Nothing);
        for parcels in [vec![], vec!["0,0"]] {
            let definition = app.world().resource::<AssetServer>().add(EntityDefinition {
                id: "scene".into(),
                metadata: Some(
                    json!({"main": "game.js", "scene": {"base": "0,0", "parcels": parcels}}),
                ),
                ..default()
            });
            app.update();
            let world = app.world_mut();
            let root = world
                .spawn(lod(LodState::Definition(definition), Visuals::Off))
                .id();
            world.run_system_once(start_scene_lods).unwrap();
            assert!(matches!(
                world.get::<SceneLod>(root).unwrap().state,
                LodState::Nothing
            ));
            assert!(world.get::<StandInBounds>(root).is_none());
        }
    }

    /// A far LOD starts from its scene's hash alone and never loads the entity definition. With
    /// no mesh offered (variants off) it has nothing to show; while none can be offered yet (the
    /// GPU not reported) it waits.
    #[test]
    fn a_far_lod_never_loads_the_entity_definition() {
        let mut app = start_app();
        let far = |app: &mut App| {
            app.world_mut()
                .spawn((
                    SceneLod {
                        level: LodLevel::Far,
                        base: Some(IVec2::new(2, 3)),
                        ..lod(LodState::Pending, Visuals::Off)
                    },
                    at_ring(6, false),
                ))
                .id()
        };
        let untouched = |app: &mut App, root: Entity| {
            let root = app.world().entity(root);
            !root.contains::<SceneEntityDefinitionHandle>()
                && !root.contains::<StandInContent>()
                && !root.contains::<Children>()
        };

        let off = far(&mut app);
        app.world_mut().run_system_once(start_scene_lods).unwrap();
        assert!(matches!(
            app.world().get::<SceneLod>(off).unwrap().state,
            LodState::Nothing
        ));
        assert!(untouched(&mut app, off));

        app.world()
            .resource::<IpfsResource>()
            .set_bevy_variants_base(Some("https://abgen.example"), "test");
        let waiting = far(&mut app);
        app.world_mut().run_system_once(start_scene_lods).unwrap();
        assert!(matches!(
            app.world().get::<SceneLod>(waiting).unwrap().state,
            LodState::Pending
        ));
        assert!(untouched(&mut app, waiting));
    }
}
