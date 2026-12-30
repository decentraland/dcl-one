use std::{hash::BuildHasher, path::PathBuf, time::Duration};

use bevy::{
    asset::{RenderAssetTransferPriority, RenderAssetUsages},
    diagnostic::FrameCount,
    ecs::system::SystemParam,
    math::FloatOrd,
    pbr::{NotShadowCaster, NotShadowReceiver},
    platform::collections::{hash_map::Entry, HashMap, HashSet},
    prelude::*,
    render::{
        mesh::{MeshAabb, VertexAttributeValues},
        primitives::Aabb,
        view::RenderLayers,
    },
    tasks::{IoTaskPool, Task},
};
use boimp::{bake::ImposterBakeMaterialPlugin, render::Imposter, ImposterLoaderSettings};
use common::{
    asset_cache::{clean_asset_cache, AssetCache},
    sets::SceneSets,
    structs::{AppConfig, CurrentRealm, PrimaryCamera, PrimaryUser, SceneImposterBake},
    util::{TaskCompat, TaskExt, TryPushChildrenEx},
};
use ipfs::IpfsAssetServer;
use scene_material::imposter_light::{add_lit_imposter_plugin, ImposterLight, LitImposter};

use scene_runner::{
    initialize_scene::{
        CurrentImposterScene, CurrentSceneLoading, LiveScenes, PointerResult, SceneLoading,
        ScenePointers, PARCEL_SIZE,
    },
    renderer_context::RendererSceneContext,
    scene_lod::{ImposterTiling, SceneHandoff, SceneLod, Tiling},
};

use crate::{
    bake_scene::IMPOSTERCEPTION_LAYER,
    floor_imposter::{FloorImposter, FloorImposterLoader},
    imposter_mesh::{ImposterMesh, ImposterProxy},
    imposter_spec::{floor_path, load_imposter, texture_path, BakedScene, ImposterSpec},
    DclImposterPlugin,
};

pub struct DclImposterRenderPlugin;

impl Plugin for DclImposterRenderPlugin {
    fn build(&self, app: &mut App) {
        add_lit_imposter_plugin(app);
        app.add_plugins((
            MaterialPlugin::<FloorImposter>::default(),
            ImposterBakeMaterialPlugin::<FloorImposter>::default(),
            ImposterBakeMaterialPlugin::<LitImposter>::default(),
        ))
        .init_resource::<BakingIngredients>()
        .init_resource::<AssetCache<AssetId<Imposter>, LitImposter>>()
        .insert_resource(ImposterTiling::Pending)
        .init_resource::<ImposterFocus>()
        .init_resource::<ImposterManagerData>()
        .init_asset_loader::<FloorImposterLoader>()
        .add_systems(Startup, setup)
        .add_systems(
            PostUpdate,
            clean_asset_cache::<AssetId<Imposter>, LitImposter>,
        )
        .add_systems(
            Update,
            (|mut manager: ImposterSpecManager| manager.start_tick()).in_set(SceneSets::Init),
        )
        .add_systems(
            Update,
            (focus_imposters, spawn_imposters, load_imposters)
                .chain()
                .in_set(SceneSets::PostLoop),
        )
        .add_systems(
            Update,
            (|mut manager: ImposterSpecManager| manager.end_tick())
                .in_set(SceneSets::RestrictedActions),
        );
    }
}

/// The imposter a mesh draws, held so it stays loaded while it is drawn: its lit material holds
/// a copy of it, not the asset, which would otherwise be loaded again from disk each time the
/// tile is asked for.
#[derive(Component)]
pub(crate) struct DrawnImposter {
    pub(crate) _imposter: Handle<Imposter>,
}

#[derive(Resource)]
struct ImposterMeshes {
    cube: Handle<Mesh>,
    aabb: Aabb,
    floor: Handle<Mesh>,
}

fn setup(mut commands: Commands, mut meshes: ResMut<Assets<Mesh>>) {
    let mut floor = Plane3d {
        normal: Dir3::Y,
        half_size: Vec2::splat(0.5),
    }
    .mesh()
    .build();

    let Some(VertexAttributeValues::Float32x2(uvs)) = floor.attribute_mut(Mesh::ATTRIBUTE_UV_0)
    else {
        panic!()
    };
    // The 72px floor tile is the 16m parcel as the central 64px with a 1m
    // (4px) bleed on every side (bake radius = 8m + 1m, tile = (16+2)*4). Map
    // the parcel quad to that central region [4/72, 68/72] — sampling the full
    // tile would draw the 1m overhang, which seams at scene edges (the
    // neighbour scene isn't in this bake).
    for uv in uvs.iter_mut() {
        uv[0] = 4.0 / 72.0 + 64.0 / 72.0 * uv[0];
        uv[1] = 4.0 / 72.0 + 64.0 / 72.0 * uv[1];
    }

    let cube: Mesh = ImposterMesh::default().build();
    let aabb = cube.compute_aabb().unwrap();

    debug!("base mesh: {:#?}", cube);

    commands.insert_resource(ImposterMeshes {
        cube: meshes.add(cube),
        aabb,
        floor: meshes.add(floor),
    });
}

#[derive(Component, Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SceneImposter {
    pub parcel: IVec2,
    pub level: usize,
    pub as_ingredient: bool,
}

impl SceneImposter {
    /// Split tiles can leave an empty child outside the realm. Its request
    /// survives a layout change even if growth makes the child nonempty.
    fn footprint(&self, min: IVec2, max: IVec2) -> Option<(IVec2, IVec2)> {
        let lo = self.parcel.max(min);
        let hi = (self.parcel + ((1 << self.level) - 1)).min(max);
        lo.cmple(hi).all().then_some((lo, hi))
    }

    fn invalidated_by(
        &self,
        drawn: Option<&ImposterTileSource>,
        tiles: &HashSet<(IVec2, usize)>,
    ) -> bool {
        tiles.contains(&(self.parcel, self.level))
            || drawn.is_some_and(|draw| tiles.contains(&(draw.tile.parcel, draw.tile.level)))
    }

    /// When children bridge a pending request, any substitute extending past
    /// this tile is an aligned ancestor. The largest contains all the others.
    fn inherited_substitute<'a>(
        &self,
        children: impl Iterator<Item = &'a ImposterTileSource>,
    ) -> Option<ImposterTileSource> {
        children
            .filter(|draw| draw.tile.level > self.level)
            .max_by_key(|draw| draw.tile.level)
            .copied()
    }
}

#[derive(Component)]
pub struct ImposterLoadTask(Task<Option<BakedScene>>);

impl ImposterLoadTask {
    pub fn new_mip(
        ipfas: &IpfsAssetServer,
        address: &str,
        parcel: IVec2,
        level: usize,
        crc: u128,
        download: bool,
    ) -> Self {
        let task = IoTaskPool::get().spawn_compat(load_imposter(
            ipfas.ipfs().clone(),
            address.to_string(),
            parcel,
            level,
            Some(crc),
            download,
        ));
        Self(task)
    }
}

#[derive(Resource, Default)]
pub struct BakingIngredients(pub Vec<(IVec2, usize)>);

#[derive(Resource, Default, Debug)]
pub struct ImposterFocus {
    pub origin: Vec2,
    pub min_distance: f32,
    pub distance_scale: f32,
}

pub fn focus_imposters(
    focus_player: Query<&GlobalTransform, With<PrimaryUser>>,
    focus_camera: Query<&GlobalTransform, With<PrimaryCamera>>,
    mut focus: ResMut<ImposterFocus>,
) {
    // check if looking at player
    let Some((_, cam_rot, cam_pos)) = focus_camera
        .single()
        .ok()
        .map(|gt| gt.to_scale_rotation_translation())
    else {
        return;
    };
    let Some(player_pos) = focus_player.single().ok().map(|gt| gt.translation()) else {
        return;
    };
    let focus_player = (cam_pos - player_pos).length() < 100.0;

    let origin = match focus_player {
        true => player_pos,
        false => {
            let cam_fwd = cam_rot * Vec3::NEG_Z;
            // A horizontal camera has no ground intersection. Non-finite
            // distances would prevent every pending texture from loading.
            let intersection = cam_pos - cam_fwd * cam_pos.y / cam_fwd.y;
            if intersection.is_finite() {
                intersection
            } else {
                cam_pos
            }
        }
    };

    focus.origin = origin.xz();
    (focus.min_distance, focus.distance_scale) = if focus_player {
        (0.0, 1.0)
    } else {
        (cam_pos.distance(origin) * 0.5, 0.5)
    };
    debug!("focus: {focus:?}");
}

#[test]
fn a_level_camera_far_from_the_player_keeps_a_finite_focus() {
    let mut app = App::new();
    app.init_resource::<ImposterFocus>()
        .add_systems(Update, focus_imposters);
    let camera = Vec3::new(264.0, 0.0, -264.0);
    app.world_mut().spawn((
        PrimaryCamera::default(),
        GlobalTransform::from_translation(camera),
    ));
    app.world_mut()
        .spawn((PrimaryUser::default(), GlobalTransform::IDENTITY));
    app.update();
    let focus = app.world().resource::<ImposterFocus>();
    assert_eq!(focus.origin, camera.xz());
    assert!(focus.min_distance.is_finite());
}

pub fn spawn_imposters(
    mut commands: Commands,
    config: Res<AppConfig>,
    focus: Res<ImposterFocus>,
    mut required: Local<HashMap<(IVec2, usize), bool>>,
    mut last_run_state: Local<
        Option<(
            IVec2,
            f32,
            f32,
            IVec2,
            IVec2,
            HashSet<IVec2>,
            Vec<(IVec2, usize)>,
        )>,
    >,
    current_imposters: Query<(Entity, &SceneImposter, Option<&ImposterTileSource>)>,
    current_realm: Res<CurrentRealm>,
    ingredients: Res<BakingIngredients>,
    live_scenes: Res<LiveScenes>,
    scenes: Query<&RendererSceneContext, Without<SceneLoading>>,
    (lods, handoffs): (Query<&SceneLod>, Query<&SceneHandoff>),
    current_imposter_scene: Res<CurrentImposterScene>,
    current_scene_loading: Res<CurrentSceneLoading>,
    mut manager: ImposterSpecManager,
    mut tiling: ResMut<ImposterTiling>,
) {
    if current_realm.is_changed() || config.scene_imposter_distances.is_empty() {
        // no far LOD fits until the layout around the new realm's focus is published. Without
        // imposter distances there are no far LODs either (`AppConfig::far_lods_cap`), and the
        // layout stays unpublished, so turning them back on starts none before it is known,
        // whichever of this system and the stand-ins' runs first
        tiling.set_if_neq(ImposterTiling::Pending);
        for (entity, _, _) in &current_imposters {
            if let Ok(mut commands) = commands.get_entity(entity) {
                commands.despawn();
            }
        }

        manager.clear();
        *last_run_state = None;

        debug!("purge");
        return;
    }

    let origin = focus.origin * Vec2::new(1.0, -1.0);

    // snap to the focused parcel's centre so tile selection is a deterministic function of the
    // parcel cell (matching the recompute gate below). using the raw focus position would let the
    // tile set drift up to a full parcel diagonal stale as the focus moves within one parcel, and
    // would make the result depend on which edge the parcel was entered from. (the bake-request
    // origin further down is intentionally left on the raw focus position.)
    let origin_parcel = (origin / PARCEL_SIZE).floor().as_ivec2();
    let origin = (origin_parcel.as_vec2() + 0.5) * PARCEL_SIZE;

    // the layout the tiles are chosen by, and the far LODs keep to, so no tile larger than they
    // allow is split around them. Once tiles are laid out it changes with them (below), so far
    // LODs never draw over tiles laid out for another focus; before that there are no tiles to
    // overlap, and it is published at once, so far LODs need not wait for the scene to load
    let layout = Tiling {
        origin_parcel,
        min_distance: focus.min_distance,
        distance_scale: focus.distance_scale,
        distances: config.scene_imposter_distances.clone(),
    };
    if *tiling == ImposterTiling::Pending {
        *tiling = ImposterTiling::Known(layout.clone());
    }

    // skip if no realm
    if manager.pointers.min() == IVec2::MAX {
        return;
    }

    // defer imposter loading while the scene the player is in is still loading,
    // so we don't contend with the active scene's asset loads (the scene
    // lifecycle defers all other scenes under the same condition). Realm-change
    // teardown above still runs; we only hold off requiring/loading new tiles.
    if current_scene_loading.0 {
        return;
    }

    // add baking requirements
    required.extend(ingredients.0.iter().map(|(p, l)| ((*p, *l), true)));

    // record live parcels
    let current_imposter_scene = match &current_imposter_scene.0 {
        Some((PointerResult::Exists { hash, .. }, _)) => Some(hash),
        _ => None,
    };
    let live_parcels = live_scenes
        .scenes
        .iter()
        .filter(|(hash, _)| Some(*hash) != current_imposter_scene)
        .flat_map(|(_, e)| {
            let Ok(ctx) = scenes.get(*e) else {
                return None;
            };
            if ctx.is_portable || !ctx.content_shown() {
                return None;
            }
            Some(&ctx.parcels)
        })
        .flatten()
        .copied()
        .chain(lods.iter().flat_map(SceneLod::covered_parcels).copied())
        .chain(handoffs.iter().flat_map(|h| h.parcels.iter().copied()))
        .collect::<HashSet<_>>();

    // skip the full tile recompute when nothing that affects the result has changed.
    // tile membership is parcel-granular, so we only need to recompute when the focus
    // crosses a parcel boundary (or scale/extents/live parcels/ingredients change).
    let run_state = (
        origin_parcel,
        focus.min_distance,
        focus.distance_scale,
        manager.pointers.min(),
        manager.pointers.max(),
        live_parcels,
        // a baked scene leaves them empty for a frame: its tile must go then, and come back to
        // find what was baked
        ingredients.0.clone(),
    );
    // A new deployment can reuse the same parcel. The layout then stays the same,
    // but a retained tile covering it must request its new spec.
    let pointers = manager.pointers.bypass_change_detection();
    let mut invalidated = pointers.take_invalidated_tiles();
    if let Some(previous) = last_run_state.as_ref() {
        manager
            .data
            .bypass_change_detection()
            .pending_edges
            .collect_ready(
                pointers,
                (previous.3, previous.4),
                current_imposters.iter().filter_map(|(_, _, drawn)| drawn),
                &mut invalidated,
            );
    }
    if let Some(tiles) = &invalidated {
        manager.data.invalidate_tiles(tiles);
    }
    if invalidated.is_none()
        && required.is_empty()
        && !config.is_changed()
        && last_run_state.as_ref() == Some(&run_state)
    {
        return;
    }
    let live_parcels = &run_state.5;
    tiling.set_if_neq(ImposterTiling::Known(layout.clone()));

    let live_min = live_parcels.iter().fold(IVec2::MAX, |x, y| x.min(*y));
    let live_max = live_parcels.iter().fold(IVec2::MIN, |x, y| x.max(*y));

    let max_distance = config
        .scene_imposter_distances
        .last()
        .copied()
        .unwrap_or(0.0);
    let mut level = config.scene_imposter_distances.len() - 1;

    let tile_size = 1 << level;

    let min_tile = ((origin - max_distance) / 16.0 / tile_size as f32)
        .floor()
        .as_ivec2();
    let max_tile = ((origin + max_distance) / 16.0 / tile_size as f32)
        .ceil()
        .as_ivec2();

    let min_tile = min_tile.max(manager.pointers.min() >> level as u32);
    let max_tile = max_tile.min(manager.pointers.max() >> level as u32);

    let mut required_tiles = (min_tile.x..=max_tile.x)
        .flat_map(|x| (min_tile.y..=max_tile.y).map(move |y| IVec2::new(x, y)))
        .collect::<HashSet<_>>();

    // take the largest permitted tile to fill the area
    while level > 0 {
        let tile_size = 1 << level;

        for tile in std::mem::take(&mut required_tiles).into_iter() {
            let tile_origin_parcel = tile * tile_size;
            let closest_distance = layout.tile_distance(tile_origin_parcel, level);

            // check it's not too far
            if closest_distance > max_distance {
                continue;
            }

            let mut render_tile = true;
            // check it's not too close
            render_tile &= layout.level_allowed(level, closest_distance);
            // ensure no live scenes intersect the tile
            render_tile &= {
                live_max.cmplt(tile_origin_parcel).any()
                    || live_min.cmpge(tile_origin_parcel + tile_size).any()
                    || live_parcels.iter().all(|p| {
                        p.cmplt(tile_origin_parcel).any()
                            || p.cmpge(tile_origin_parcel + tile_size).any()
                    })
            };

            if render_tile {
                trace!("adding {}:{} == {}", tile, level, tile_origin_parcel);
                required.entry((tile_origin_parcel, level)).or_default();
            } else {
                // add to next level requirements
                trace!(
                    "cant' add {}:{} == {} (distance = {} vs {}, live minmax = {},{})",
                    tile,
                    level,
                    tile_origin_parcel,
                    closest_distance,
                    config.scene_imposter_distances[level - 1],
                    live_min,
                    live_max
                );
                for offset in [IVec2::ZERO, IVec2::X, IVec2::Y, IVec2::ONE] {
                    trace!("maybe the child {}:{}", tile * 2 + offset, level - 1);
                    required_tiles.insert(tile * 2 + offset);
                }
            }
        }

        level -= 1;
    }

    for remaining_parcel in required_tiles {
        if !live_parcels.contains(&remaining_parcel) {
            required.entry((remaining_parcel, 0)).or_default();
        }
    }

    // remove old
    let mut old = HashMap::new();
    for (ent, scene_imposter, drawn) in current_imposters.iter() {
        if invalidated
            .as_ref()
            .is_some_and(|tiles| scene_imposter.invalidated_by(drawn, tiles))
        {
            // Keep the replacement request. Do not pass stale children on as a substitute.
            commands.entity(ent).despawn();
            continue;
        }
        let required_as_ingredient =
            required.remove(&(scene_imposter.parcel, scene_imposter.level));

        match required_as_ingredient {
            None => {
                commands.entity(ent).remove::<SceneImposter>();
                old.insert(scene_imposter, ent);
                debug!("remove {:?}", scene_imposter);
            }
            Some(as_ingredient) => {
                if scene_imposter.as_ingredient != as_ingredient {
                    commands.entity(ent).remove::<SceneImposter>();
                    old.insert(scene_imposter, ent);
                    required.insert((scene_imposter.parcel, scene_imposter.level), as_ingredient);
                }
            }
        }
    }

    // add new
    for ((parcel, level), as_ingredient) in required.drain() {
        let scene_imposter = SceneImposter {
            parcel,
            level,
            as_ingredient,
        };

        let max_parcel = parcel + (1 << level);
        old.retain(|k, v| {
            let is_child =
                k.parcel.cmpge(parcel).all() && (k.parcel + (1 << k.level)).cmple(max_parcel).all();
            if is_child {
                manager.store_removed(Some(scene_imposter), *v);
            }
            !is_child
        });

        commands.spawn((Transform::default(), Visibility::default(), scene_imposter));

        debug!("require {}: {} [{}]", level, parcel, as_ingredient);
    }

    // remove any not required non-children
    for (_, ent) in old.drain() {
        manager.store_removed(None, ent);
    }

    *last_run_state = Some(run_state);
}

#[derive(Debug)]
pub enum ImposterSpecResolveState {
    Missing,
    PendingRemote,
    Ready(BakedScene),
}

pub enum ImposterSpecLoadState {
    Local(ImposterLoadTask),
    PendingRemote(f32),
    Remote(ImposterLoadTask),
}

pub struct AssetLoadRequest {
    spec: SpecStateReady,
    benefit: f32,
    #[cfg(debug_assertions)]
    debug: Vec<(SceneImposter, Option<usize>, f32, usize)>,
}

impl AssetLoadRequest {
    pub fn new(spec: SpecStateReady) -> Self {
        Self {
            spec,
            benefit: 0.0,
            #[cfg(debug_assertions)]
            debug: Vec::default(),
        }
    }
}

/// A range-based realm may grow before it lists the new edge parcels. Keep
/// the previous draw until we can request a replacement for the larger tile.
#[derive(Default)]
struct PendingEdges {
    generation: u64,
    tiles: HashSet<(IVec2, usize)>,
}

impl PendingEdges {
    fn collect_ready<'a>(
        &mut self,
        pointers: &mut ScenePointers,
        previous: (IVec2, IVec2),
        drawn: impl Iterator<Item = &'a ImposterTileSource>,
        invalidated: &mut Option<HashSet<(IVec2, usize)>>,
    ) {
        let current = (pointers.min(), pointers.max());
        let resized = previous != current;
        if !resized && (self.tiles.is_empty() || self.generation == pointers.generation()) {
            return;
        }

        self.generation = pointers.generation();
        // Rebuild from current requests and substitutes so a departed tile
        // never holds a pending entry across successive expansions.
        let pending = std::mem::take(&mut self.tiles);
        for draw in drawn {
            let tile = draw.tile;
            let key = (tile.parcel, tile.level);
            let grew = resized
                && tile.footprint(previous.0, previous.1) != tile.footprint(current.0, current.1);
            if !grew && !pending.contains(&key) {
                continue;
            }
            // A confirmed ownership change takes priority even while other
            // parcels of the same tile are unknown.
            if invalidated
                .as_ref()
                .is_some_and(|tiles| tiles.contains(&key))
                || self.tiles.contains(&key)
            {
                continue;
            }
            match pointers.crc(tile.parcel, tile.level) {
                // An outside parcel and a known empty one both contribute zero.
                Some(current) if current == draw.key => (),
                Some(_) => {
                    invalidated.get_or_insert_default().insert(key);
                }
                None => {
                    self.tiles.insert(key);
                }
            }
        }
    }
}

#[derive(Resource, Default)]
pub struct ImposterManagerData {
    pending_edges: PendingEdges,
    pub mips: HashMap<(IVec2, usize, u128), ImposterSpecResolveState>,

    pub loading_mips: HashMap<(IVec2, usize, u128), ImposterSpecLoadState>,
    pub prev_loading_mips: HashMap<(IVec2, usize, u128), ImposterSpecLoadState>,

    pub requested_loading_handles: HashMap<SceneImposter, AssetLoadRequest>,
    pub loading_handles: HashMap<SceneImposter, (Option<UntypedHandle>, Option<UntypedHandle>)>,

    pub just_removed: HashMap<Option<SceneImposter>, Vec<Entity>>,
}

impl ImposterManagerData {
    // Texture paths are shared across revisions of a tile. Even an old CRC that
    // matches again after A -> B -> A must revalidate the files on disk.
    fn invalidate_tiles(&mut self, tiles: &HashSet<(IVec2, usize)>) {
        self.mips
            .retain(|&(p, level, _), _| !tiles.contains(&(p, level)));
        self.loading_mips
            .retain(|&(p, level, _), _| !tiles.contains(&(p, level)));
        self.prev_loading_mips
            .retain(|&(p, level, _), _| !tiles.contains(&(p, level)));
        self.requested_loading_handles
            .retain(|req, _| !tiles.contains(&(req.parcel, req.level)));
        self.loading_handles
            .retain(|req, _| !tiles.contains(&(req.parcel, req.level)));
    }
}

#[derive(PartialEq, Debug)]
pub struct SpecStateReady {
    pub imposter_data: Option<(ImposterSpec, PathBuf)>,
    pub floor_data: Option<PathBuf>,
    /// [`BakedScene::degraded`].
    pub degraded: bool,
}

#[derive(PartialEq, Debug)]
pub enum ImposterSpecState {
    Ready(SpecStateReady),
    Pending,
    Missing,
}

pub type LevelError = usize;

#[derive(Debug)]
pub enum ImposterState {
    Ready(
        Option<(Handle<Imposter>, ImposterSpec)>,
        Option<Handle<FloorImposter>>,
    ),
    PendingWithSubstitute(
        SceneImposter,
        Option<(Handle<Imposter>, ImposterSpec)>,
        Option<Handle<FloorImposter>>,
        LevelError,
    ),
    PendingWithPrevious(Vec<Entity>, LevelError),
    Pending(LevelError),
    Missing,
}

#[derive(SystemParam)]
pub struct ImposterSpecManager<'w, 's> {
    commands: Commands<'w, 's>,
    data: ResMut<'w, ImposterManagerData>,
    current_realm: Res<'w, CurrentRealm>,
    pub(crate) pointers: ResMut<'w, ScenePointers>,
    ipfas: IpfsAssetServer<'w, 's>,
    focus: Res<'w, ImposterFocus>,
    plugin: Res<'w, DclImposterPlugin>,
    current_scene_loading: Res<'w, CurrentSceneLoading>,
}

const MAX_ASSET_LOADS: usize = 20;
#[cfg(target_arch = "wasm32")]
const MAX_ASSET_DOWNLOADS: usize = 6;
#[cfg(not(target_arch = "wasm32"))]
const MAX_ASSET_DOWNLOADS: usize = 10;

impl<'w, 's> ImposterSpecManager<'w, 's> {
    fn clear(&mut self) {
        self.data.pending_edges = PendingEdges::default();
        self.data.mips.clear();
        self.data.loading_mips.clear();
        self.data.prev_loading_mips.clear();
    }

    pub(crate) fn clear_mip(&mut self, parcel: IVec2, level: usize, crc: u128) {
        self.data.mips.remove(&(parcel, level, crc));
    }

    /// Drop the cached level-0 resolution for every parcel belonging to
    /// `hash`. A scene bake writes a per-parcel mip-0 spec for its whole
    /// footprint, so the next `get_spec` for each of those parcels must
    /// re-read from disk rather than serving a pre-bake `Missing`.
    pub(crate) fn clear_scene_mips<'a>(
        &mut self,
        hash: &str,
        missing: impl IntoIterator<Item = (Entity, &'a SceneImposter)>,
    ) {
        let ImposterSpecManager {
            data,
            pointers,
            commands,
            ..
        } = self;
        let of_scene = |parcel: &IVec2| {
            matches!(
                pointers.get(parcel),
                Some(PointerResult::Exists { hash: h, .. }) if h == hash
            )
        };
        data.mips
            .retain(|(parcel, level, _crc), _| *level != 0 || !of_scene(parcel));
        // A sibling parcel may already have asked and found no spec. Wake
        // its loader before the picker sees it as another missing scene.
        for (entity, tile) in missing {
            if tile.level == 0 && of_scene(&tile.parcel) {
                commands.entity(entity).try_insert(tile.retry());
            }
        }
    }

    fn start_tick(&mut self) {
        self.data.prev_loading_mips = std::mem::take(&mut self.data.loading_mips);
    }

    fn store_removed(&mut self, child_of: Option<SceneImposter>, entity: Entity) {
        self.data
            .just_removed
            .entry(child_of)
            .or_default()
            .push(entity);
    }

    pub fn get_spec(&mut self, req: &SceneImposter, benefit: f32) -> ImposterSpecState {
        let ImposterManagerData {
            mips,
            loading_mips,
            prev_loading_mips,
            ..
        } = &mut *self.data;

        let resolve = |spec: Option<&ImposterSpecResolveState>,
                       path: &str,
                       has_floor: bool|
         -> ImposterSpecState {
            match spec {
                Some(ImposterSpecResolveState::Missing) => ImposterSpecState::Missing,
                Some(ImposterSpecResolveState::PendingRemote) | None => ImposterSpecState::Pending,
                Some(ImposterSpecResolveState::Ready(baked_scene)) => {
                    let spec = baked_scene.imposters.get(&req.parcel).copied();
                    let imposter_data = spec.map(|s| {
                        (
                            s,
                            texture_path(self.ipfas.ipfs_cache_path(), path, req.parcel, req.level),
                        )
                    });
                    let floor_data = has_floor.then(|| {
                        floor_path(self.ipfas.ipfs_cache_path(), path, req.parcel, req.level)
                    });

                    ImposterSpecState::Ready(SpecStateReady {
                        imposter_data,
                        floor_data,
                        degraded: baked_scene.degraded,
                    })
                }
            }
        };

        {
            let Some(crc) = self.pointers.crc(req.parcel, req.level) else {
                return ImposterSpecState::Pending;
            };

            // Empty region: no scenes contribute, so the mip is trivially
            // empty. Short-circuit to Ready(no data) so callers (notably
            // `bake_imposter_imposter`'s child-compose loop) don't race the
            // async load machinery and observe Pending on first request.
            if crc == 0 {
                return ImposterSpecState::Ready(SpecStateReady {
                    imposter_data: None,
                    floor_data: None,
                    degraded: false,
                });
            }

            // An unpacked cache hit cannot satisfy a run asked to write a ZIP.
            // Its ingredients still use the cache as usual.
            if self.plugin.asked == Some((req.parcel, req.level))
                && self.plugin.zip_output.as_deref().is_some_and(|root| {
                    let path = crate::imposter_spec::zip_path(
                        Some(root),
                        req.parcel,
                        req.level,
                        Some(crc),
                    );
                    !crate::imposter_spec::complete_archive(&path, req.parcel, crc)
                })
            {
                return ImposterSpecState::Missing;
            }

            let key = (req.parcel, req.level, crc);

            let resolve_state = mips.get(&key);
            let state = resolve(resolve_state, &self.current_realm.about_url, crc != 0);
            if state != ImposterSpecState::Pending {
                return state;
            }

            if let Some(mut load_state) = prev_loading_mips.remove(&key) {
                match load_state {
                    ImposterSpecLoadState::Local(ref mut imposter_load_task) => {
                        if let Some(maybe_baked_scene) = imposter_load_task.0.complete() {
                            let new_state = match maybe_baked_scene {
                                Some(baked_scene) => ImposterSpecResolveState::Ready(baked_scene),
                                None => ImposterSpecResolveState::PendingRemote,
                            };
                            mips.insert(key, new_state);
                        } else {
                            loading_mips.insert(key, load_state);
                        }
                    }
                    ImposterSpecLoadState::Remote(ref mut imposter_load_task) => {
                        if let Some(maybe_baked_scene) = imposter_load_task.0.complete() {
                            let new_state = match maybe_baked_scene {
                                Some(baked_scene) => ImposterSpecResolveState::Ready(baked_scene),
                                None => ImposterSpecResolveState::Missing,
                            };
                            mips.insert(key, new_state);
                        } else {
                            loading_mips.insert(key, load_state);
                        }
                    }
                    ImposterSpecLoadState::PendingRemote(_) => {
                        loading_mips.insert(key, ImposterSpecLoadState::PendingRemote(benefit));
                    }
                }
            } else {
                match loading_mips.entry(key) {
                    Entry::Vacant(v) => match resolve_state {
                        None => {
                            debug!("start local fetch {req:?}");
                            v.insert(ImposterSpecLoadState::Local(ImposterLoadTask::new_mip(
                                &self.ipfas,
                                &self.current_realm.about_url,
                                req.parcel,
                                req.level,
                                crc,
                                false,
                            )));
                        }
                        Some(ImposterSpecResolveState::PendingRemote) => {
                            debug!("requesting remote fetch {req:?}");
                            v.insert(ImposterSpecLoadState::PendingRemote(benefit));
                        }
                        _ => panic!(),
                    },
                    Entry::Occupied(mut o) => {
                        if let ImposterSpecLoadState::PendingRemote(ref mut prev_benefit) =
                            o.get_mut()
                        {
                            *prev_benefit += benefit
                        }
                    }
                }
            }

            resolve(mips.get(&key), &self.current_realm.about_url, crc != 0)
        }
    }

    pub fn get_imposter(
        &mut self,
        req: &SceneImposter,
        current_error: Option<LevelError>,
    ) -> ImposterState {
        let parcel_count = req.parcel_count();

        // subtract in float space: the ground-intersect focus origin can sit kilometres away or at
        // infinity (camera far from the player, looking at the horizon), and the i32 conversion
        // saturates and overflows the subtraction (panics in debug builds)
        let origin = self.focus.origin * Vec2::new(1.0, -1.0);
        let closest_point = origin.clamp(
            (req.parcel * 16).as_vec2(),
            ((req.parcel + (1 << req.level)) * 16).as_vec2(),
        );
        let distance = (closest_point - origin).length() * self.focus.distance_scale
            + self.focus.min_distance
            + 1.0;
        let parcel_benefit = current_error.unwrap_or(0);
        let benefit = parcel_benefit as f32 / (distance * distance);

        let spec_state = self.get_spec(req, benefit);

        match spec_state {
            ImposterSpecState::Pending => (),
            ImposterSpecState::Missing => return ImposterState::Missing,
            ImposterSpecState::Ready(ready) => {
                let ImposterManagerData {
                    requested_loading_handles,
                    ..
                } = &mut *self.data;

                // request loading if required
                let mut needs_load = false;
                let imposter_data = ready.imposter_data.as_ref().and_then(|(spec, path)| {
                    let Some(handle) = self.ipfas.asset_server().get_handle(path.as_path()) else {
                        needs_load = true;
                        return None;
                    };
                    Some((handle, *spec))
                });

                let floor_data = ready.floor_data.as_ref().and_then(|path| {
                    let Some(handle) = self.ipfas.asset_server().get_handle(path.as_path()) else {
                        needs_load = true;
                        return None;
                    };
                    Some(handle)
                });

                needs_load |= imposter_data.as_ref().is_some_and(|(handle, _)| {
                    !self
                        .ipfas
                        .asset_server()
                        .is_loaded_with_dependencies(handle.id())
                });

                needs_load |= floor_data.as_ref().is_some_and(|handle| {
                    !self
                        .ipfas
                        .asset_server()
                        .is_loaded_with_dependencies(handle.id())
                });

                if needs_load {
                    debug!("req {req:?}");
                    let load_request = requested_loading_handles
                        .entry(*req)
                        .or_insert_with(|| AssetLoadRequest::new(ready));
                    load_request.benefit += benefit;
                    #[cfg(debug_assertions)]
                    load_request
                        .debug
                        .push((*req, current_error, distance, parcel_benefit));
                } else {
                    return ImposterState::Ready(imposter_data, floor_data);
                }
            }
        };

        // not downloaded or not spawned, fallback to best available
        if req.as_ingredient {
            return ImposterState::Pending(req.retry().error);
        }

        // check for previously despawned lower mip entities first
        if let Some(entities) = self.data.just_removed.remove(&Some(*req)) {
            return ImposterState::PendingWithPrevious(entities, 1);
        }

        // check for larger mips — capped at +2 levels above the request so a
        // small-parcel request can't be substituted with a dramatically larger
        // mip that's much more likely to overlap nearby live parcels.
        for level in req.level + 1..=(req.level + 2).min(5) {
            let parcel_err = level - req.level;
            let new_error = parcel_err * parcel_count;
            if let Some(ce) = current_error {
                if ce <= new_error {
                    return ImposterState::Pending(ce);
                }
            }
            let parcel_benefit = current_error.map(|ce| ce - new_error).unwrap_or(0);
            let benefit = parcel_benefit as f32 / (distance * distance);

            // use mask to knock out the lower bits, this works for negative numbers too
            let origin = req.parcel & !((1 << level) - 1);

            let substitute_imposter = SceneImposter {
                parcel: origin,
                level,
                as_ingredient: false,
            };

            if let ImposterSpecState::Ready(ready) = self.get_spec(&substitute_imposter, benefit) {
                let mut needs_load = false;
                let imposter_data = match ready.imposter_data.as_ref() {
                    Some((spec, path)) => {
                        if let Some(handle) = self.ipfas.asset_server().get_handle(path.as_path()) {
                            Some((handle, *spec))
                        } else {
                            needs_load = true;
                            None
                        }
                    }
                    None => None,
                };

                let floor_data = match ready.floor_data.as_ref() {
                    Some(path) => {
                        if let Some(handle) = self.ipfas.asset_server().get_handle(path.as_path()) {
                            Some(handle)
                        } else {
                            needs_load = true;
                            None
                        }
                    }
                    None => None,
                };

                needs_load |= imposter_data.as_ref().is_some_and(|(handle, _)| {
                    !self
                        .ipfas
                        .asset_server()
                        .is_loaded_with_dependencies(handle.id())
                });

                needs_load |= floor_data.as_ref().is_some_and(|handle| {
                    !self
                        .ipfas
                        .asset_server()
                        .is_loaded_with_dependencies(handle.id())
                });

                if needs_load {
                    debug!("checking fallback {req:?} -> {substitute_imposter:?} failed");
                    let load_request = self
                        .data
                        .requested_loading_handles
                        .entry(substitute_imposter)
                        .or_insert_with(|| AssetLoadRequest::new(ready));
                    load_request.benefit += benefit;
                    #[cfg(debug_assertions)]
                    load_request
                        .debug
                        .push((*req, current_error, distance, parcel_benefit));
                } else {
                    debug!("checking fallback {req:?} -> {substitute_imposter:?} -> ok!",);
                    return ImposterState::PendingWithSubstitute(
                        substitute_imposter,
                        imposter_data,
                        floor_data,
                        parcel_err,
                    );
                }
            }
        }
        ImposterState::Pending(req.retry().error)
    }

    fn end_tick(&mut self) {
        // while the scene the player is in is still loading, hold off starting
        // new imposter downloads/loads so they don't contend with the active
        // scene's asset fetches. In-flight tasks finish and the pending queue
        // stays intact, resuming once the current scene is ready.
        let defer = self.current_scene_loading.0;

        let ImposterManagerData {
            loading_mips,
            just_removed,
            mips,
            loading_handles,
            requested_loading_handles,
            ..
        } = &mut *self.data;

        // clear unused imposter entities
        for ent in just_removed.drain().flat_map(|(_, ents)| ents.into_iter()) {
            if let Ok(mut commands) = self.commands.get_entity(ent) {
                commands.despawn();
            }
        }

        debug!("{} requested", requested_loading_handles.len());

        // start loading available local assets
        let mut new_loading_handles = HashMap::default();
        // keep prior loads that are still required
        for (imposter, loading_handle) in loading_handles.drain() {
            if requested_loading_handles.contains_key(&imposter) {
                new_loading_handles.insert(imposter, loading_handle);
            }
        }

        // then start new loads up to MAX_ASSET_LOADS by priority
        let count = new_loading_handles.len();

        let mut requests = requested_loading_handles.drain().collect::<Vec<_>>();
        requests.sort_by_key(|(_, req)| FloatOrd(-req.benefit));

        #[cfg(debug_assertions)]
        debug!(
            "candidates: {:?}",
            requests
                .iter()
                .map(|(k, req)| { format!("{k:?}: {} ({:?})", req.benefit, req.debug) })
                .collect::<Vec<_>>()
        );

        new_loading_handles.extend(
            requests
                .into_iter()
                .take(if defer {
                    0
                } else {
                    MAX_ASSET_LOADS - new_loading_handles.len()
                })
                .take_while(|(_, req)| req.benefit > 0.0)
                .map(|(imposter, req)| {
                    let imposter_handle = req.spec.imposter_data.map(|(_, path)| {
                        self.ipfas
                            .asset_server()
                            .load_with_settings::<Imposter, ImposterLoaderSettings>(
                                path.as_path(),
                                move |s| {
                                    *s = ImposterLoaderSettings {
                                        multisample: false,
                                        alpha: 1.0,
                                        alpha_blend: 0.0, // blend
                                        multisample_amount: 0.0,
                                        transfer_priority: RenderAssetTransferPriority::Immediate,
                                        asset_usages: RenderAssetUsages::RENDER_WORLD,
                                    }
                                },
                            )
                            .untyped()
                    });

                    let floor_handle = req.spec.floor_data.map(|path| {
                        self.ipfas
                            .asset_server()
                            .load::<FloorImposter>(path.as_path())
                            .untyped()
                    });

                    (imposter, (imposter_handle, floor_handle))
                }),
        );
        let count2 = new_loading_handles.len();
        *loading_handles = std::mem::take(&mut new_loading_handles);
        debug!("loading {} / {}", count, count2);

        if defer {
            // current scene still loading: leave loading_mips untouched so the
            // pending-remote queue (and any in-flight fetches) survives intact,
            // and start no new downloads this tick.
            return;
        }

        // quickly fail everything remote that is not to be downloaded
        loading_mips.retain(|key, v| {
            let fail = matches!(v, ImposterSpecLoadState::PendingRemote(_))
                && !self.plugin.downloads(key.0, key.1);
            if fail {
                debug!("auto-failing remote for mip {key:?}");
                mips.insert(*key, ImposterSpecResolveState::Missing);
            }
            !fail
        });

        if self.plugin.download {
            // count current downloads
            let active = loading_mips
                .values()
                .filter(|v| matches!(v, ImposterSpecLoadState::Remote(_)))
                .count();
            let mut free = MAX_ASSET_DOWNLOADS - active;

            // take all pending remotes, gather and sort those with positive benefit
            let (pending, mut loading): (HashMap<_, _>, HashMap<_, _>) = loading_mips
                .drain()
                .partition(|kv| matches!(kv.1, ImposterSpecLoadState::PendingRemote(_)));
            *loading_mips = std::mem::take(&mut loading);
            let mut pending_remotes: Vec<((IVec2, usize, u128), f32)> = pending
                .into_iter()
                .filter_map(|(k, v)| {
                    let ImposterSpecLoadState::PendingRemote(benefit) = v else {
                        panic!()
                    };
                    (benefit > 0.0).then_some((k, benefit))
                })
                .collect();

            pending_remotes.sort_by_key(|(_, b)| -FloatOrd(*b));

            // start new remote fetches
            let mut active_regions: Vec<(IVec2, IVec2)> = Vec::default();
            for ((parcel, level, crc), _benefit) in pending_remotes.into_iter() {
                if free == 0 {
                    break;
                }

                let parcel_upper = parcel + (1 << level);
                if active_regions.iter().any(|(prev, prev_upper)| {
                    (parcel.cmpge(*prev).all() && parcel_upper.cmple(*prev_upper).all())
                        || (prev.cmpge(parcel).all() && prev_upper.cmple(parcel_upper).all())
                }) {
                    debug!("skipping {parcel}, {level} due to existing");
                    continue;
                }

                loading_mips.insert(
                    (parcel, level, crc),
                    ImposterSpecLoadState::Remote(ImposterLoadTask::new_mip(
                        &self.ipfas,
                        &self.current_realm.about_url,
                        parcel,
                        level,
                        crc,
                        true,
                    )),
                );

                active_regions.push((parcel, parcel_upper));
                debug!("took mip {:?}, benefit {}", (parcel, level, crc), _benefit);

                free -= 1;
            }
        }
    }
}

#[derive(Component, Clone, Copy, Default)]
pub struct RetryImposter {
    error: LevelError,
    // A remote miss can queue a bake. Keep its wait on the visible tile so
    // leaving the area or changing realm cancels it alongside the tile.
    missed_key: u128,
    misses: u32,
    retry_at: Duration,
}

impl RetryImposter {
    fn defer(&mut self, key: u128, now: Duration, entropy: u64) {
        if self.missed_key != key {
            self.missed_key = key;
            self.misses = 0;
        }
        // Spread a cold store's misses over 10–20s, then double to 80–160s.
        let delay = ipfs::DOWNLOAD_RETRY_AFTER * (1 << self.misses.min(3));
        self.retry_at = now + delay + delay * (entropy % 1000) as u32 / 1000;
        self.misses = self.misses.saturating_add(1);
    }
}

impl SceneImposter {
    fn parcel_count(&self) -> usize {
        1 << (2 * self.level)
    }

    /// A tile without a substitute starts with the full error for its footprint.
    pub fn retry(&self) -> RetryImposter {
        RetryImposter {
            error: (6 - self.level).pow(2) * self.parcel_count(),
            ..default()
        }
    }
}

/// The archive actually on screen, which may belong to a larger substitute.
/// A resolved empty tile also has a key, so it can become occupied on growth.
#[derive(Component, Clone, Copy, PartialEq, Eq)]
pub struct ImposterTileSource {
    tile: SceneImposter,
    key: u128,
}

#[cfg(test)]
fn init_test_loader(app: &mut App) {
    use bevy::ecs::system::RunSystemOnce;

    app.init_asset::<Mesh>()
        .init_asset::<Imposter>()
        .init_asset::<LitImposter>()
        .init_asset::<FloorImposter>()
        .init_resource::<FrameCount>()
        .init_resource::<AssetCache<AssetId<Imposter>, LitImposter>>();
    let world = app.world_mut();
    world.run_system_once(setup).unwrap();
}

#[cfg(test)]
pub(crate) fn test_imposter_app(download: bool) -> App {
    use bevy::asset::io::memory::{Dir, MemoryAssetReader};
    use ipfs::{IpfsIo, IpfsResource};

    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .insert_resource(IpfsResource {
            inner: std::sync::Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                default(),
                1,
                tokio::sync::mpsc::unbounded_channel().0,
            )),
        })
        .insert_resource(DclImposterPlugin {
            zip_output: None,
            download,
            asked: None,
        })
        .init_resource::<CurrentSceneLoading>()
        .init_resource::<ImposterFocus>()
        .init_resource::<ImposterManagerData>();
    app
}

#[test]
fn a_visible_miss_retries_through_the_download_queue() {
    let mut app = test_imposter_app(true);
    app.init_resource::<AppConfig>()
        .init_resource::<CurrentRealm>()
        .init_resource::<ScenePointers>()
        .add_systems(Update, load_imposters);
    init_test_loader(&mut app);
    let world = app.world_mut();
    let tile = SceneImposter {
        parcel: IVec2::ZERO,
        level: 5,
        as_ingredient: false,
    };
    let entity = world.spawn(tile).id();
    let mut pointers = world.resource_mut::<ScenePointers>();
    pointers.set_realm(tile.parcel, tile.parcel);
    pointers.insert(
        tile.parcel,
        PointerResult::Exists {
            hash: "first".into(),
            urn: None,
        },
    );
    let key = (
        tile.parcel,
        tile.level,
        pointers.crc(tile.parcel, tile.level).unwrap(),
    );

    for minimum in [10, 20, 40, 80, 80] {
        let mut data = world.resource_mut::<ImposterManagerData>();
        data.loading_mips.clear();
        data.mips.insert(key, ImposterSpecResolveState::Missing);
        world.run_schedule(Update);
        let wake = world.get::<RetryImposter>(entity).unwrap().retry_at;
        let wait = wake - world.resource::<Time<Real>>().elapsed();
        assert!((minimum..2 * minimum).contains(&wait.as_secs()));
        world
            .resource_mut::<Time<Real>>()
            .advance_to(wake - Duration::from_millis(1));
        world.run_schedule(Update);
        assert!(world
            .resource::<ImposterManagerData>()
            .loading_mips
            .is_empty());
        world.resource_mut::<Time<Real>>().advance_to(wake);
        world.resource_mut::<CurrentSceneLoading>().0 = true;
        world.run_schedule(Update);
        assert!(world
            .resource::<ImposterManagerData>()
            .loading_mips
            .is_empty());
        world.resource_mut::<CurrentSceneLoading>().0 = false;
        world.run_schedule(Update);
        assert!(matches!(
            world.resource::<ImposterManagerData>().loading_mips.get(&key),
            Some(ImposterSpecLoadState::PendingRemote(priority)) if *priority > 0.0
        ));
    }

    // A successful download enters the normal texture loader with positive priority.
    let mut data = world.resource_mut::<ImposterManagerData>();
    data.loading_mips.clear();
    data.mips.insert(
        key,
        ImposterSpecResolveState::Ready(BakedScene {
            crc: key.2,
            ..default()
        }),
    );
    world.run_schedule(Update);
    assert!(
        world
            .resource::<ImposterManagerData>()
            .requested_loading_handles[&tile]
            .benefit
            > 0.0
    );

    // A changed key wakes the tile early. A newly empty tile needs no download at all.
    world
        .resource_mut::<ImposterManagerData>()
        .mips
        .insert(key, ImposterSpecResolveState::Missing);
    world.run_schedule(Update);
    assert!(
        world.get::<RetryImposter>(entity).unwrap().retry_at
            > world.resource::<Time<Real>>().elapsed()
    );
    world
        .resource_mut::<ScenePointers>()
        .insert(tile.parcel, PointerResult::Nothing);
    world.run_schedule(Update);
    assert!(world.get::<RetryImposter>(entity).is_none());
    let draw = world.get::<ImposterTileSource>(entity).unwrap();
    assert_eq!(draw.tile, tile);
    assert_eq!(draw.key, 0);
    assert!(world
        .resource::<ImposterManagerData>()
        .loading_mips
        .is_empty());

    // Bakers must see missing tiles immediately, and disabled downloads stay disabled.
    world.resource_mut::<ScenePointers>().insert(
        tile.parcel,
        PointerResult::Exists {
            hash: "first".into(),
            urn: None,
        },
    );
    for (download, bake) in [
        (true, SceneImposterBake::FullSpeed),
        (false, SceneImposterBake::Off),
    ] {
        world.resource_mut::<DclImposterPlugin>().download = download;
        world.resource_mut::<AppConfig>().scene_imposter_bake = bake;
        world.entity_mut(entity).insert(tile.retry());
        world.run_schedule(Update);
        assert!(world.get::<RetryImposter>(entity).is_none());
    }
}

/// Feed the sibling a finished floor-only spec and run the real loader.
#[cfg(test)]
pub(crate) fn assert_sibling_loads(app: &mut App) {
    use bevy::ecs::system::RunSystemOnce;

    init_test_loader(app);
    let world = app.world_mut();
    let tile = *world
        .query_filtered::<&SceneImposter, With<RetryImposter>>()
        .iter(world)
        .find(|tile| !tile.as_ingredient)
        .expect("the sibling must ask again");
    let key = world
        .resource_mut::<ScenePointers>()
        .crc(tile.parcel, 0)
        .unwrap();
    world.resource_mut::<ImposterManagerData>().mips.insert(
        (tile.parcel, 0, key),
        ImposterSpecResolveState::Ready(BakedScene {
            crc: key,
            ..default()
        }),
    );
    world.run_system_once(load_imposters).unwrap();
    let requests = &world
        .resource::<ImposterManagerData>()
        .requested_loading_handles;
    assert!(
        requests[&tile].benefit > 0.0,
        "end_tick skips zero-priority textures"
    );

    // A second, keyed run with an empty output directory must bake this
    // very same cached tile again to produce the requested archive.
    let mut plugin = world.resource_mut::<DclImposterPlugin>();
    plugin.asked = Some((tile.parcel, tile.level));
    plugin.zip_output = Some(std::env::temp_dir().join("missing-imposter-output"));
    let state = world
        .run_system_once(move |mut manager: ImposterSpecManager| manager.get_spec(&tile, 1.0))
        .unwrap();
    assert_eq!(state, ImposterSpecState::Missing);
}

fn load_imposters(
    mut commands: Commands,
    pending_imposters: Query<
        (
            Entity,
            &SceneImposter,
            Option<&ImposterTileSource>,
            Option<&RetryImposter>,
        ),
        Or<(Changed<SceneImposter>, With<RetryImposter>)>,
    >,
    mut manager: ImposterSpecManager,
    imposter_meshes: Res<ImposterMeshes>,
    mut meshes: ResMut<Assets<Mesh>>,
    tick: Res<FrameCount>,
    time: Res<Time<Real>>,
    config: Res<AppConfig>,
    mut generation: Local<u64>,
    draws: Query<&ImposterTileSource>,
    (imposters, mut lit, mut lit_imposters): (
        Res<Assets<Imposter>>,
        ResMut<Assets<LitImposter>>,
        ResMut<AssetCache<AssetId<Imposter>, LitImposter>>,
    ),
) {
    // Bakers rely on a terminal miss to pick their next job.
    let retry_downloads = manager.plugin.download
        && manager.plugin.asked.is_none()
        && config.scene_imposter_bake == SceneImposterBake::Off;
    let pointers_changed = *generation != manager.pointers.generation();
    *generation = manager.pointers.generation();
    let now = time.elapsed();
    // Let the usual download scheduler prioritize new tiles. After a stall,
    // at most one missed archive re-enters it per frame.
    let mut can_wake = !manager.current_scene_loading.0;
    for (entity, base_imposter, previous_draw, maybe_retry) in pending_imposters.iter() {
        let mut retry = maybe_retry.copied().unwrap_or_default();
        let SceneImposter {
            parcel,
            level,
            as_ingredient,
        } = *base_imposter;
        if retry_downloads && retry.retry_at != Duration::ZERO {
            if pointers_changed && manager.pointers.crc(parcel, level) != Some(retry.missed_key) {
                retry = base_imposter.retry();
            } else {
                if !can_wake || now < retry.retry_at {
                    continue;
                }
                retry.retry_at = Duration::ZERO;
                if let Some(state @ ImposterSpecResolveState::Missing) = manager
                    .data
                    .mips
                    .get_mut(&(parcel, level, retry.missed_key))
                {
                    *state = ImposterSpecResolveState::PendingRemote;
                    can_wake = false;
                }
            }
        }
        let state = manager.get_imposter(base_imposter, maybe_retry.map(|_| retry.error));
        let (scene_imposter, maybe_imposter, maybe_floor, error) = match state {
            ImposterState::Missing => {
                commands
                    .entity(entity)
                    .remove::<ImposterTileSource>()
                    .despawn_related::<Children>();
                let key = (retry_downloads && !as_ingredient)
                    .then(|| manager.pointers.crc(parcel, level))
                    .flatten();
                if let Some(key) = key.filter(|key| *key != 0) {
                    retry.error = base_imposter.retry().error;
                    retry.defer(key, now, manager.data.mips.hasher().hash_one((entity, now)));
                    commands.entity(entity).try_insert(retry);
                } else {
                    commands.entity(entity).remove::<RetryImposter>();
                }
                continue;
            }
            ImposterState::Pending(error) => {
                commands
                    .entity(entity)
                    .try_insert(RetryImposter { error, ..retry });
                continue;
            }
            ImposterState::Ready(imposter, floor) => {
                commands.entity(entity).remove::<RetryImposter>();
                (*base_imposter, imposter, floor, 0)
            }
            ImposterState::PendingWithSubstitute(scene_imposter, imposter, floor, error) => {
                // debug!("wanted {base_imposter:?}, got {scene_imposter:?}");
                (scene_imposter, imposter, floor, error)
            }
            ImposterState::PendingWithPrevious(ents, error) => {
                if let Some(sub) = base_imposter.inherited_substitute(draws.iter_many(&ents)) {
                    commands.entity(entity).try_insert(sub);
                }
                for prev_child in ents {
                    commands.entity(prev_child).try_insert(ChildOf(entity));
                }
                commands
                    .entity(entity)
                    .try_insert(RetryImposter { error, ..retry });
                continue;
            }
        };

        // get_spec has just resolved this tile and cached its key.
        let Some(key) = manager
            .pointers
            .crc(scene_imposter.parcel, scene_imposter.level)
        else {
            continue;
        };
        let draw = ImposterTileSource {
            tile: scene_imposter,
            key,
        };
        if error != 0 {
            if previous_draw == Some(&draw) {
                continue;
            }
            commands
                .entity(entity)
                .try_insert(RetryImposter { error, ..retry });
        }

        commands
            .entity(entity)
            .try_insert(draw)
            .despawn_related::<Children>();

        let layer = if base_imposter.as_ingredient {
            IMPOSTERCEPTION_LAYER
        } else {
            RenderLayers::default()
        };
        debug!(
            "[{}] spawn imposter: {:?} {:?} {:?}",
            tick.0, base_imposter, error, scene_imposter
        );

        // let color = if error == 0 {
        //     Some(Color::linear_rgba(0.0, 0.0, 1.0, 0.4))
        // } else {
        //     Some(Color::linear_rgba(1.0, 0.0, 0.0, 0.4))
        // };

        commands
            .entity(entity)
            .despawn_related::<Children>()
            .try_with_children(|c| {
                let volume = maybe_imposter.and_then(|(imposter, spec)| {
                    let (transform, proxy) =
                        ImposterMesh::render_proxy(&spec, scene_imposter.level, base_imposter)?;
                    let source = imposters.get(&imposter)?;
                    let material = lit_imposters.get_or_add(imposter.id(), &mut lit, || {
                        let mut material = ImposterLight::material(source.clone());
                        material.extension.far_focus = 1;
                        material
                    });
                    Some((imposter, material, transform, proxy))
                });
                if let Some((imposter, material, transform, proxy)) = volume {
                    let (mesh, aabb) = match proxy {
                        ImposterProxy::SharedCube => {
                            (imposter_meshes.cube.clone(), imposter_meshes.aabb)
                        }
                        ImposterProxy::Clipped(proxy) => (
                            meshes.add(proxy.build()),
                            Aabb::from_min_max(proxy.min, proxy.max),
                        ),
                    };

                    c.spawn((
                        Mesh3d(mesh),
                        MeshMaterial3d(material),
                        DrawnImposter {
                            _imposter: imposter,
                        },
                        transform,
                        // ShowAabbGizmo { color },
                        aabb,
                        NotShadowCaster,
                        layer.clone(),
                    ));
                }

                if let Some(floor) = maybe_floor {
                    //spawn floor
                    let base_size = (1i32 << base_imposter.level) as f32 * PARCEL_SIZE;
                    let mid = (base_imposter.parcel * IVec2::new(1, -1)).as_vec2() * PARCEL_SIZE
                        + Vec2::new(base_size, -base_size) * 0.5;

                    let mesh = if error == 0 {
                        imposter_meshes.floor.clone()
                    } else {
                        let mut floor = Plane3d {
                            normal: Dir3::Y,
                            half_size: Vec2::splat(0.5),
                        }
                        .mesh()
                        .build();

                        let Some(VertexAttributeValues::Float32x2(uvs)) =
                            floor.attribute_mut(Mesh::ATTRIBUTE_UV_0)
                        else {
                            panic!()
                        };

                        let base_size = 1i32 << base_imposter.level;
                        let scene_size = 1i32 << scene_imposter.level;
                        let parcel_size = base_size as f32 / scene_size as f32;
                        // subtract in float space: parcels can momentarily carry
                        // sentinel/degenerate values (e.g. an empty realm) that
                        // overflow the i32 subtraction (panics in debug builds)
                        let bottomleft = (base_imposter.parcel.as_vec2()
                            - scene_imposter.parcel.as_vec2())
                            / scene_size as f32;

                        for uv in uvs.iter_mut() {
                            uv[0] = 4.0 / 72.0 + 64.0 / 72.0 * (bottomleft.x + uv[0] * parcel_size);
                            uv[1] = 4.0 / 72.0
                                + 64.0 / 72.0 * (1.0 - bottomleft.y - (1.0 - uv[1]) * parcel_size);
                        }
                        floor.transfer_priority = RenderAssetTransferPriority::Immediate;

                        meshes.add(floor)
                    };

                    c.spawn((
                        Transform::from_translation(Vec3::new(mid.x, -0.01, mid.y))
                            .with_scale(Vec3::new(base_size, 1.0, base_size)),
                        Mesh3d(mesh),
                        Aabb::from_min_max(Vec3::NEG_ONE * 0.49, Vec3::ONE * 0.49),
                        // ShowAabbGizmo { color },
                        MeshMaterial3d(floor),
                        NotShadowCaster,
                        NotShadowReceiver,
                        layer,
                    ));
                }
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deployment(hash: &str) -> PointerResult {
        PointerResult::Exists {
            hash: hash.into(),
            urn: None,
        }
    }

    fn displayed_edge_tile() -> (App, Entity) {
        let mut app = test_imposter_app(false);
        app.insert_resource(AppConfig {
            scene_imposter_distances: vec![0.0, 128.0],
            ..default()
        })
        .init_resource::<CurrentRealm>()
        .init_resource::<ScenePointers>()
        .init_resource::<LiveScenes>()
        .init_resource::<BakingIngredients>()
        .init_resource::<CurrentImposterScene>()
        .init_resource::<ImposterTiling>()
        .add_systems(Update, spawn_imposters);
        let world = app.world_mut();
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.set_realm(IVec2::ZERO, IVec2::new(0, 3));
        pointers.insert(IVec2::ZERO, deployment("first"));
        pointers.insert(IVec2::Y, PointerResult::Nothing);
        let key = pointers.crc(IVec2::ZERO, 1).unwrap();
        world.run_schedule(Update); // realm change
        world.run_schedule(Update); // first layout
        let entity = world
            .query::<(Entity, &SceneImposter)>()
            .iter(world)
            .find(|(_, tile)| tile.parcel == IVec2::ZERO && tile.level == 1)
            .unwrap()
            .0;
        let tile = *world.get::<SceneImposter>(entity).unwrap();
        world
            .entity_mut(entity)
            .insert(ImposterTileSource { tile, key });
        (app, entity)
    }

    #[test]
    fn empty_growth_preserves_the_draw_and_cached_spec_for_the_same_key() {
        for known in [false, true] {
            let (mut app, old) = displayed_edge_tile();
            let world = app.world_mut();
            let key = world
                .resource_mut::<ScenePointers>()
                .crc(IVec2::ZERO, 1)
                .unwrap();
            let cache = (IVec2::ZERO, 1, key);
            world.resource_mut::<ImposterManagerData>().mips.insert(
                cache,
                ImposterSpecResolveState::Ready(BakedScene {
                    crc: key,
                    ..default()
                }),
            );
            let mut pointers = world.resource_mut::<ScenePointers>();
            if known {
                pointers.set_all_scenes_known();
            }
            pointers.insert(IVec2::new(1, 3), deployment("other"));
            world.run_schedule(Update);
            if !known {
                let mut pointers = world.resource_mut::<ScenePointers>();
                pointers.insert(IVec2::X, PointerResult::Nothing);
                pointers.insert(IVec2::ONE, PointerResult::Nothing);
                world.run_schedule(Update);
            }
            assert_eq!(
                world.resource_mut::<ScenePointers>().crc(IVec2::ZERO, 1),
                Some(key)
            );
            assert!(world.get::<SceneImposter>(old).is_some());
            assert!(world
                .resource::<ImposterManagerData>()
                .mips
                .contains_key(&cache));
        }
    }

    #[test]
    fn growth_rechecks_the_borrowed_archive_even_when_the_child_key_stays_equal() {
        let (mut app, old) = displayed_edge_tile();
        let world = app.world_mut();
        let tile = SceneImposter {
            level: 2,
            ..*world.get::<SceneImposter>(old).unwrap()
        };
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.set_all_scenes_known();
        let key = pointers.crc(tile.parcel, tile.level).unwrap();
        let child = pointers.crc(IVec2::ZERO, 1);
        world
            .entity_mut(old)
            .insert(ImposterTileSource { tile, key });
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::new(1, 3), deployment("other"));
        world.run_schedule(Update);
        assert_eq!(
            world.resource_mut::<ScenePointers>().crc(IVec2::ZERO, 1),
            child
        );
        assert!(world.get_entity(old).is_err());
    }

    #[test]
    fn deferred_layout_does_not_lose_a_replacement_during_scene_loading() {
        let (mut app, old) = displayed_edge_tile();
        let world = app.world_mut();
        world.resource_mut::<CurrentSceneLoading>().0 = true;
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::ZERO, deployment("replacement"));
        world.run_schedule(Update);
        assert!(world.get::<SceneImposter>(old).is_some());
        world.resource_mut::<CurrentSceneLoading>().0 = false;
        world.run_schedule(Update);
        assert!(world.get_entity(old).is_err());
    }

    #[test]
    fn growth_keeps_an_edge_draw_until_its_new_parcels_resolve_without_moving() {
        let (mut app, old) = displayed_edge_tile();
        let world = app.world_mut();
        // Another tile extends the realm. Neither new parcel of our tile is known yet.
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::new(1, 3), deployment("other"));
        world.run_schedule(Update);
        assert!(world.get::<SceneImposter>(old).is_some());
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::X, deployment("new"));
        world.run_schedule(Update);
        assert!(world.get::<SceneImposter>(old).is_some());
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::ONE, PointerResult::Nothing);
        world.run_schedule(Update);
        assert!(world.get_entity(old).is_err());
        assert_eq!(
            world
                .query::<&SceneImposter>()
                .iter(world)
                .filter(|tile| tile.parcel == IVec2::ZERO && tile.level == 1)
                .count(),
            1
        );
    }

    #[test]
    fn discovering_a_new_edge_parcel_is_not_a_redeployment() {
        let (mut app, old) = displayed_edge_tile();
        let world = app.world_mut();
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::X, deployment("new"));
        world.run_schedule(Update);
        assert!(world.get::<SceneImposter>(old).is_some());
        world.resource_mut::<ScenePointers>().set_all_scenes_known();
        world.run_schedule(Update);
        assert!(world.get_entity(old).is_err());
    }

    #[test]
    fn a_changed_deployment_retires_the_draw_even_at_an_unresolved_edge() {
        let (mut app, old) = displayed_edge_tile();
        let world = app.world_mut();
        let mut pointers = world.resource_mut::<ScenePointers>();
        pointers.insert(IVec2::new(1, 3), deployment("other"));
        pointers.insert(IVec2::ZERO, deployment("replacement"));
        assert_eq!(pointers.crc(IVec2::ZERO, 1), None);
        world.run_schedule(Update);
        assert!(world.get_entity(old).is_err());
    }

    #[test]
    fn a_new_deployment_replaces_the_draw_with_an_unchanged_layout() {
        let (mut app, old) = displayed_edge_tile();
        let world = app.world_mut();
        world
            .resource_mut::<ScenePointers>()
            .insert(IVec2::ZERO, deployment("replacement"));
        world.run_schedule(Update);
        assert!(world.get_entity(old).is_err());
        assert!(world
            .query::<&SceneImposter>()
            .iter(world)
            .any(|tile| tile.parcel == IVec2::ZERO && tile.level == 1));
    }

    #[test]
    fn realm_growth_changes_empty_children_and_partial_parents_only() {
        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::ZERO, IVec2::ZERO);
        pointers.set_all_scenes_known();
        let old = (pointers.min(), pointers.max());
        let child = SceneImposter {
            parcel: IVec2::X,
            level: 0,
            as_ingredient: false,
        };
        let parent = SceneImposter {
            parcel: IVec2::ZERO,
            level: 1,
            ..child
        };
        let neighbour = SceneImposter {
            parcel: IVec2::ZERO,
            ..child
        };
        assert_eq!(pointers.crc(child.parcel, child.level), Some(0));
        pointers.insert(
            IVec2::X,
            PointerResult::Exists {
                hash: "new".into(),
                urn: None,
            },
        );
        assert_ne!(pointers.crc(child.parcel, child.level).unwrap(), 0);
        for tile in [child, parent] {
            assert_ne!(
                tile.footprint(old.0, old.1),
                tile.footprint(pointers.min(), pointers.max())
            );
        }
        assert_eq!(
            neighbour.footprint(old.0, old.1),
            neighbour.footprint(pointers.min(), pointers.max())
        );
    }

    #[test]
    fn previous_children_keep_their_largest_borrowed_tile_visible_to_invalidation() {
        let request = SceneImposter {
            parcel: IVec2::ZERO,
            level: 1,
            as_ingredient: false,
        };
        let local = ImposterTileSource {
            tile: request,
            key: 11,
        };
        let outer = ImposterTileSource {
            tile: SceneImposter {
                level: 2,
                ..request
            },
            key: 22,
        };
        let inherited = request.inherited_substitute([&outer, &local].into_iter());
        assert_eq!(inherited.unwrap().key, outer.key);
        let dirty = HashSet::from_iter([(IVec2::new(3, 0), 0), (IVec2::ZERO, 2)]);
        assert!(request.invalidated_by(inherited.as_ref(), &dirty));
        assert!(request.inherited_substitute([&local].into_iter()).is_none());
    }

    #[test]
    fn changing_a_neighbour_invalidates_a_shared_substitute_but_not_the_real_child() {
        let child = SceneImposter {
            parcel: IVec2::ZERO,
            level: 0,
            as_ingredient: false,
        };
        let parent = ImposterTileSource {
            tile: SceneImposter { level: 1, ..child },
            key: 42,
        };
        let dirty = HashSet::from_iter([(IVec2::X, 0), (IVec2::ZERO, 1)]);
        assert!(child.invalidated_by(Some(&parent), &dirty));
        assert!(!child.invalidated_by(None, &dirty));
    }

    #[test]
    fn replacement_discards_all_revisions_and_inflight_work_only_for_dirty_tiles() {
        let mut data = ImposterManagerData::default();
        for parcel in [IVec2::ZERO, IVec2::X] {
            let tile = SceneImposter {
                parcel,
                level: 0,
                as_ingredient: false,
            };
            for crc in [1, 2] {
                let key = (parcel, 0, crc);
                data.mips.insert(key, ImposterSpecResolveState::Missing);
                data.loading_mips
                    .insert(key, ImposterSpecLoadState::PendingRemote(1.0));
                data.prev_loading_mips
                    .insert(key, ImposterSpecLoadState::PendingRemote(1.0));
            }
            data.loading_handles.insert(tile, (None, None));
            data.requested_loading_handles.insert(
                tile,
                AssetLoadRequest::new(SpecStateReady {
                    imposter_data: None,
                    floor_data: None,
                    degraded: false,
                }),
            );
        }
        data.invalidate_tiles(&HashSet::from_iter([(IVec2::ZERO, 0)]));
        for keys in [
            data.mips.keys().collect::<HashSet<_>>(),
            data.loading_mips.keys().collect(),
            data.prev_loading_mips.keys().collect(),
        ] {
            assert_eq!(keys.len(), 2);
            assert!(keys.iter().all(|key| key.0 == IVec2::X));
        }
        for keys in [
            data.loading_handles.keys().collect::<Vec<_>>(),
            data.requested_loading_handles.keys().collect(),
        ] {
            assert_eq!(keys.len(), 1);
            assert_eq!(keys[0].parcel, IVec2::X);
        }
    }
}
