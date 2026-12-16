//! `/editor_instances`: many copies of one model file of the inspected scene, drawn while an
//! editor tool works (a scatter brush's trees, a level editor's repeated props), each at its own
//! transform.
//!
//! A set loads its model once and keeps one template of it for its scene: each drawn mesh
//! primitive with its node's transform inside the model, with the mesh and the material the
//! scene's own copies of the model draw with (`gltf_container`'s rules: which primitives are
//! colliders or triggers, the shared meshes, the scene materials clipped to the scene's
//! parcels). A primitive of a skinned node is left out: a copy has no skeleton to pose it.
//! Every copy is a plain Bevy entity under the set's root, under the scene's root, holding its
//! own transform; once the template is there, its children draw the template's parts, so Bevy
//! batches the copies into instanced draws. Like `/editor_mesh`, a copy is not a scene entity:
//! the scene's CRDT store never holds it, so it is never saved, it carries no collider, and
//! `Pickable::IGNORE` keeps it out of pointer picking.
//!
//! The command is registered for preview and editor runs only. Its payload is base64 of the
//! little-endian binary layout below; `/editor_instances version` answers `editor_instances 2`,
//! and an engine without the command answers an unknown-command error, which an editor takes as
//! "not supported".
//!
//! - `put <id> <payload>` answers `put <id> <copies>`; `patch <id> <payload>` answers
//!   `patched <id> <copies>`; `remove <id>` answers `removed <id>`; `clear` answers `cleared`.
//! - `state <id>` answers `loading`, `ready <copies>` or `failed <reason>`.
//! - `wait <id> [timeout_ms]` answers `ready <copies>` or `failed <reason>` once the set has
//!   settled, at once if it has. It fails when the set goes, or is still loading after the
//!   timeout (10 s unless given, 30 s at most). At most `MAX_WAITS` are pending at once. It
//!   needs a caller that waits for the answer: typed into the console, nothing comes back.
//!
//! The sets draw at most `MAX_DRAWN` entities between them, a copy and each of its parts
//! counted (a set still loading counts its copies alone). A put or patch past that is refused
//! and leaves the set as it was; a set whose template takes it past that fails.
//!
//! `put` payload (version 1): u8 version 1, u8 op 1, u16 model path bytes, u32 copies, the
//! path's UTF-8 bytes padded to 4, then each copy. A put replaces the set's copies; with the same
//! model it keeps the copies whose keys stay and moves them.
//!
//! `patch` payload: u8 version 1, u8 op 2, u16 0, u32 copies to set, u32 keys to drop, those
//! copies, then the u32 keys. A set copy whose key is held moves; a new key adds a copy.
//!
//! A copy: u32 key, f32 × 10 transform in scene space (translation, rotation x, y, z, w,
//! scale), as an entity's `Transform` holding the model in a `GltfContainer`.

use std::sync::Arc;

use bevy::{
    asset::{LoadState, RecursiveDependencyLoadState, RenderAssetTransferPriority},
    gltf::{Gltf, GltfLoaderSettings, GltfMesh, GltfNode},
    picking::Pickable,
    platform::collections::{HashMap, HashSet},
    prelude::*,
};
use bevy_console::{ConsoleCommand, ConsoleResponder};
use common::structs::AppConfig;
use console::DoAddConsoleCommand;
use ipfs::IpfsAssetServer;
use scene_material::{
    gltf_scene_material, insert_gltf_scene_material, SceneBound, SceneBounds, SceneMaterial,
};
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::gltf_container::{
        scene_gltf_loader_settings, scene_gltf_material, ColliderMarks, SceneResourceLookup,
        SharedMeshes,
    },
};

use crate::{
    active_scene::SceneResolver,
    editor_wire::{
        decode_payload, despawn, forget_despawned, id_needed, valid_id, IndexedRoot, Reader,
        RootIndex,
    },
};

/// What `version` answers: 2 has `wait`.
const EDITOR_INSTANCES_VERSION: u8 = 2;
const PAYLOAD_VERSION: u8 = 1;
/// Copies one set holds at most.
const MAX_COPIES: usize = 16_384;
/// Sets held at once.
const MAX_SETS: usize = 256;
const MAX_PATH_BYTES: usize = 512;
/// Entities the sets draw with between them: each copy, and each of its parts.
const MAX_DRAWN: usize = 262_144;
/// `wait`s pending at once.
const MAX_WAITS: usize = 64;
const DEFAULT_WAIT_MS: u64 = 10_000;
const MAX_WAIT_MS: u64 = 30_000;

const OP_PUT: u8 = 1;
const OP_PATCH: u8 = 2;

pub(crate) struct EditorInstancesPlugin;

impl Plugin for EditorInstancesPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<RootIndex<InstanceSet>>();
        app.init_resource::<Templates>();
        app.init_resource::<SetWaits>();
        app.add_preview_console_command::<EditorInstancesCommand, _>(editor_instances_cmd);
        app.add_systems(Update, (realize_sets, answer_set_waits).chain());
        app.add_observer(forget_despawned::<InstanceSet>);
    }
}

/// Draw, move or remove copies of a scene model for an editor tool
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/editor_instances")]
struct EditorInstancesCommand {
    /// version | put | patch | remove | clear | state | wait
    op: String,
    /// The tool's id for the set
    id: Option<String>,
    /// Base64 of the binary payload (put, patch), or the timeout in milliseconds (wait)
    payload: Option<String>,
}

/// One copy, as decoded: a key the tool chose and its transform in Bevy's space.
#[derive(Debug, Clone, PartialEq)]
struct InstanceCopy {
    key: u32,
    transform: Transform,
}

#[derive(Debug, Clone, PartialEq)]
struct InstancesPut {
    path: String,
    copies: Vec<InstanceCopy>,
}

#[derive(Debug, Clone, PartialEq)]
struct InstancesPatch {
    set: Vec<InstanceCopy>,
    drop: Vec<u32>,
}

fn read_copies(r: &mut Reader, n: usize) -> Result<Vec<InstanceCopy>, String> {
    (0..n)
        .map(|_| {
            let key = r.u32()?;
            let transform = r.transform().map_err(|e| format!("copy {key}: {e}"))?;
            Ok(InstanceCopy { key, transform })
        })
        .collect()
}

fn decode_put(bytes: &[u8]) -> Result<InstancesPut, String> {
    let mut r = Reader::new(bytes);
    r.header(PAYLOAD_VERSION, OP_PUT)?;
    let path_len = r.u16()? as usize;
    if path_len == 0 || path_len > MAX_PATH_BYTES {
        return Err(format!(
            "a model path of {path_len} bytes; 1 to {MAX_PATH_BYTES}"
        ));
    }
    let count = r.u32()? as usize;
    if count > MAX_COPIES {
        return Err(format!("{count} copies; at most {MAX_COPIES}"));
    }
    let path = std::str::from_utf8(r.take(path_len)?)
        .map_err(|_| "the model path is not UTF-8")?
        .to_owned();
    r.take((4 - path_len % 4) % 4)?;
    let copies = read_copies(&mut r, count)?;
    r.done()?;
    Ok(InstancesPut { path, copies })
}

fn decode_patch(bytes: &[u8]) -> Result<InstancesPatch, String> {
    let mut r = Reader::new(bytes);
    r.header(PAYLOAD_VERSION, OP_PATCH)?;
    r.u16()?;
    let set_count = r.u32()? as usize;
    let drop_count = r.u32()? as usize;
    if set_count > MAX_COPIES || drop_count > MAX_COPIES {
        return Err(format!(
            "{set_count} copies to set and {drop_count} to drop; at most {MAX_COPIES} each"
        ));
    }
    let set = read_copies(&mut r, set_count)?;
    let drop = r.u32s(drop_count)?;
    r.done()?;
    Ok(InstancesPatch { set, drop })
}

#[derive(Debug, Clone, PartialEq)]
enum SetState {
    Loading,
    Ready,
    Failed(String),
}

/// A set, on its root entity.
#[derive(Component)]
struct InstanceSet {
    id: String,
    scene: Entity,
    scene_hash: String,
    path: String,
    gltf: Handle<Gltf>,
    state: SetState,
    /// The parts each copy draws: none until the set is ready.
    parts: usize,
    /// Each copy's entity, by its key. The entity holds the copy's transform.
    copies: HashMap<u32, Entity>,
}

impl IndexedRoot for InstanceSet {
    fn id(&self) -> &str {
        &self.id
    }
}

impl InstanceSet {
    /// The entities the set draws with.
    fn drawn(&self) -> usize {
        self.copies.len() * (1 + self.parts)
    }

    fn template_key(&self) -> (Entity, AssetId<Gltf>) {
        (self.scene, self.gltf.id())
    }

    /// Answers `state` and `wait`: `None` while loading.
    fn settled(&self) -> Option<String> {
        match &self.state {
            SetState::Loading => None,
            SetState::Ready => Some(format!("ready {}", self.copies.len())),
            SetState::Failed(e) => Some(format!("failed {e}")),
        }
    }
}

/// One drawn mesh primitive of a model, ready to draw in every copy.
struct Part {
    mesh: Handle<Mesh>,
    material: Handle<SceneMaterial>,
    /// Where the primitive's node sits in the model, under the copy.
    transform: Transform,
}

/// Models' parts by scene and model, shared by every set of the scene that draws the model.
#[derive(Resource, Default)]
struct Templates(HashMap<(Entity, AssetId<Gltf>), Arc<Vec<Part>>>);

struct SetWait {
    id: String,
    deadline: f64,
    responder: ConsoleResponder,
}

#[derive(Resource, Default)]
struct SetWaits(Vec<SetWait>);

fn spawn_parts(
    commands: &mut Commands,
    copy: Entity,
    parts: &[Part],
    materials: &Assets<SceneMaterial>,
) {
    for part in parts {
        let mut entity = commands.spawn((
            Mesh3d(part.mesh.clone()),
            part.transform,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(copy),
        ));
        insert_gltf_scene_material(&mut entity, part.material.clone(), materials);
    }
}

/// Set a held copy's transform, or add the copy, drawn once the set is ready.
fn place(
    commands: &mut Commands,
    root: Entity,
    set: &mut InstanceSet,
    template: Option<&[Part]>,
    materials: &Assets<SceneMaterial>,
    copy: &InstanceCopy,
) {
    if let Some(&entity) = set.copies.get(&copy.key) {
        if let Ok(mut e) = commands.get_entity(entity) {
            e.insert(copy.transform);
        }
        return;
    }
    let entity = commands
        .spawn((
            copy.transform,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(root),
        ))
        .id();
    if set.state == SetState::Ready {
        if let Some(parts) = template {
            spawn_parts(commands, entity, parts, materials);
        }
    }
    set.copies.insert(copy.key, entity);
}

fn take_away(commands: &mut Commands, set: &mut InstanceSet, key: u32) {
    if let Some(entity) = set.copies.remove(&key) {
        despawn(commands, entity);
    }
}

/// A put's copies on a set: the copies whose keys go are taken away, the rest moved or added.
fn put_copies(
    commands: &mut Commands,
    root: Entity,
    set: &mut InstanceSet,
    template: Option<&[Part]>,
    materials: &Assets<SceneMaterial>,
    copies: &[InstanceCopy],
) {
    let keep: HashSet<u32> = copies.iter().map(|c| c.key).collect();
    let gone: Vec<u32> = set
        .copies
        .keys()
        .filter(|k| !keep.contains(*k))
        .copied()
        .collect();
    for key in gone {
        take_away(commands, set, key);
    }
    for copy in copies {
        place(commands, root, set, template, materials, copy);
    }
}

/// A loading set whose template is there gets its parts drawn in every copy, unless that takes
/// the sets past `MAX_DRAWN` (`others` being what the other sets draw).
fn finish_loading(
    commands: &mut Commands,
    set: &mut InstanceSet,
    parts: &[Part],
    materials: &Assets<SceneMaterial>,
    others: usize,
) {
    if set.state != SetState::Loading {
        return;
    }
    let drawn = set.copies.len() * (1 + parts.len());
    if others + drawn > MAX_DRAWN {
        set.state = SetState::Failed(format!(
            "{drawn} entities with the {others} drawn is over {MAX_DRAWN}"
        ));
        return;
    }
    for &copy in set.copies.values() {
        spawn_parts(commands, copy, parts, materials);
    }
    set.parts = parts.len();
    set.state = SetState::Ready;
}

/// The sets a command run reaches: those in the world, and those it spawned, whose components
/// are added once its commands apply.
struct Sets<'a, 'w, 's> {
    index: &'a mut RootIndex<InstanceSet>,
    world: Query<'w, 's, &'static mut InstanceSet>,
    spawned: HashMap<Entity, InstanceSet>,
}

impl Sets<'_, '_, '_> {
    fn get(&self, root: Entity) -> Option<&InstanceSet> {
        self.spawned
            .get(&root)
            .or_else(|| self.world.get(root).ok())
    }

    fn get_mut(&mut self, root: Entity) -> Option<&mut InstanceSet> {
        if self.spawned.contains_key(&root) {
            return self.spawned.get_mut(&root);
        }
        self.world.get_mut(root).ok().map(Mut::into_inner)
    }

    /// What the sets other than `id` draw.
    fn drawn_by_others(&self, id: &str) -> usize {
        self.index
            .roots
            .iter()
            .filter(|(other, _)| other.as_str() != id)
            .filter_map(|(_, root)| self.get(*root))
            .map(InstanceSet::drawn)
            .sum()
    }

    fn within_budget(&self, id: &str, drawn: usize) -> Result<(), String> {
        let others = self.drawn_by_others(id);
        if others + drawn > MAX_DRAWN {
            return Err(format!(
                "{drawn} entities with the {others} drawn is over {MAX_DRAWN}"
            ));
        }
        Ok(())
    }

    fn remove(&mut self, commands: &mut Commands, id: &str) {
        if let Some(root) = self.index.roots.remove(id) {
            self.spawned.remove(&root);
            despawn(commands, root);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn editor_instances_cmd(
    mut input: ConsoleCommand<EditorInstancesCommand>,
    resolver: SceneResolver,
    mut index: ResMut<RootIndex<InstanceSet>>,
    world_sets: Query<&'static mut InstanceSet>,
    templates: Res<Templates>,
    materials: Res<Assets<SceneMaterial>>,
    mut waits: ResMut<SetWaits>,
    time: Res<Time<Real>>,
    mut commands: Commands,
    ipfas: IpfsAssetServer,
) {
    let mut sets = Sets {
        index: &mut index,
        world: world_sets,
        spawned: HashMap::new(),
    };
    while let Some(Ok(cmd)) = input.take() {
        let reply = match cmd.op.as_str() {
            "version" => Ok(format!("editor_instances {EDITOR_INSTANCES_VERSION}")),
            "clear" => {
                let ids: Vec<String> = sets.index.roots.keys().cloned().collect();
                for id in ids {
                    sets.remove(&mut commands, &id);
                }
                Ok("cleared".to_owned())
            }
            op @ ("put" | "patch" | "remove" | "state" | "wait") => match cmd.id.as_deref() {
                Some(id) if valid_id(id) => {
                    let root = sets.index.roots.get(id).copied();
                    match op {
                        "remove" => {
                            sets.remove(&mut commands, id);
                            Ok(format!("removed {id}"))
                        }
                        "state" => match root.and_then(|root| sets.get(root)) {
                            None => Err(format!("no set {id}")),
                            Some(set) => Ok(set.settled().unwrap_or_else(|| "loading".to_owned())),
                        },
                        "wait" => {
                            let timeout_ms = match cmd.payload.as_deref().map(str::parse::<u64>) {
                                None => Ok(DEFAULT_WAIT_MS),
                                Some(Ok(ms)) => Ok(ms.min(MAX_WAIT_MS)),
                                Some(Err(_)) => Err("the timeout is milliseconds".to_owned()),
                            };
                            match (timeout_ms, root.and_then(|root| sets.get(root))) {
                                (Err(e), _) => Err(e),
                                (_, None) => Err(format!("no set {id}")),
                                (_, Some(set)) if set.settled().is_some() => {
                                    Ok(set.settled().unwrap_or_default())
                                }
                                _ if waits.0.len() >= MAX_WAITS => {
                                    Err(format!("{MAX_WAITS} waits already"))
                                }
                                (Ok(ms), Some(_)) => match input.take_responder() {
                                    None => Err(
                                        "wait needs a caller that waits for its answer".to_owned()
                                    ),
                                    Some(responder) => {
                                        waits.0.push(SetWait {
                                            id: id.to_owned(),
                                            deadline: time.elapsed_secs_f64() + ms as f64 / 1000.0,
                                            responder,
                                        });
                                        continue;
                                    }
                                },
                            }
                        }
                        "put" => decode_payload(cmd.payload.as_deref())
                            .and_then(|bytes| decode_put(&bytes))
                            .and_then(|put| {
                                let (scene, context) = resolver.resolve()?;
                                // the parts of the set the id holds, when it draws the same model
                                let same = root
                                    .and_then(|root| sets.get(root))
                                    .filter(|set| {
                                        set.path == put.path && *set.scene_hash == *context.hash
                                    })
                                    .map(|set| set.parts);
                                let root = match (root, same) {
                                    (Some(root), Some(parts)) => {
                                        sets.within_budget(id, put.copies.len() * (1 + parts))?;
                                        root
                                    }
                                    _ => {
                                        if root.is_none() && sets.index.roots.len() >= MAX_SETS {
                                            return Err(format!("{MAX_SETS} instance sets already"));
                                        }
                                        let gltf = ipfas
                                            .load_content_file_with_settings::<Gltf, GltfLoaderSettings>(
                                                &put.path,
                                                &context.hash,
                                                scene_gltf_loader_settings(
                                                    RenderAssetTransferPriority::Priority(1),
                                                    false,
                                                ),
                                            )
                                            .map_err(|e| format!("no model {}: {e}", put.path))?;
                                        let template = templates.0.get(&(scene, gltf.id()));
                                        let parts = template.map_or(0, |parts| parts.len());
                                        sets.within_budget(id, put.copies.len() * (1 + parts))?;
                                        sets.remove(&mut commands, id);
                                        let root = commands
                                            .spawn((
                                                Name::new(format!("editor instances {id}")),
                                                Transform::IDENTITY,
                                                Visibility::default(),
                                                Pickable::IGNORE,
                                                ChildOf(scene),
                                            ))
                                            .id();
                                        // a model this scene's sets drew before is ready at once
                                        let (state, parts) = match template {
                                            Some(parts) => (SetState::Ready, parts.len()),
                                            None => (SetState::Loading, 0),
                                        };
                                        sets.spawned.insert(
                                            root,
                                            InstanceSet {
                                                id: id.to_owned(),
                                                scene,
                                                scene_hash: context.hash.to_string(),
                                                path: put.path.clone(),
                                                gltf,
                                                state,
                                                parts,
                                                copies: HashMap::new(),
                                            },
                                        );
                                        sets.index.roots.insert(id.to_owned(), root);
                                        root
                                    }
                                };
                                let set = sets.get_mut(root).ok_or("the set went")?;
                                let template = templates.0.get(&set.template_key()).cloned();
                                put_copies(
                                    &mut commands,
                                    root,
                                    set,
                                    template.as_deref().map(Vec::as_slice),
                                    &materials,
                                    &put.copies,
                                );
                                Ok(format!("put {id} {}", set.copies.len()))
                            }),
                        _ => decode_payload(cmd.payload.as_deref())
                            .and_then(|bytes| decode_patch(&bytes))
                            .and_then(|patch| {
                                let root = root.ok_or_else(|| format!("no set {id}"))?;
                                let set = sets.get(root).ok_or_else(|| format!("no set {id}"))?;
                                let dropped: HashSet<u32> = patch.drop.iter().copied().collect();
                                let kept = set
                                    .copies
                                    .keys()
                                    .filter(|k| !dropped.contains(*k))
                                    .count();
                                let added = patch
                                    .set
                                    .iter()
                                    .map(|c| c.key)
                                    .collect::<HashSet<u32>>()
                                    .into_iter()
                                    .filter(|k| !set.copies.contains_key(k) || dropped.contains(k))
                                    .count();
                                if kept + added > MAX_COPIES {
                                    return Err(format!("over {MAX_COPIES} copies"));
                                }
                                sets.within_budget(id, (kept + added) * (1 + set.parts))?;
                                let set = sets.get_mut(root).ok_or("the set went")?;
                                let template = templates.0.get(&set.template_key()).cloned();
                                for key in patch.drop {
                                    take_away(&mut commands, set, key);
                                }
                                for copy in &patch.set {
                                    place(
                                        &mut commands,
                                        root,
                                        set,
                                        template.as_deref().map(Vec::as_slice),
                                        &materials,
                                        copy,
                                    );
                                }
                                Ok(format!("patched {id} {}", set.copies.len()))
                            }),
                    }
                }
                _ => Err(id_needed()),
            },
            other => Err(format!(
                "unknown op '{other}': version, put, patch, remove, clear, state or wait"
            )),
        };
        match reply {
            Ok(text) => input.reply_ok(text),
            Err(e) => input.reply_failed(e),
        }
    }
    for (root, set) in sets.spawned {
        if let Ok(mut e) = commands.get_entity(root) {
            e.insert(set);
        }
    }
}

/// The scene roots of a model: its default scene's nodes, else every node no other node holds.
fn root_nodes(gltf: &Gltf) -> Vec<Handle<GltfNode>> {
    if let Some(source) = &gltf.source {
        if let Some(scene) = source.default_scene().or_else(|| source.scenes().next()) {
            return scene
                .nodes()
                .filter_map(|node| gltf.nodes.get(node.index()).cloned())
                .collect();
        }
    }
    gltf.nodes.clone()
}

/// What a template is made from and into.
struct TemplateInputs<'a> {
    nodes: &'a Assets<GltfNode>,
    gltf_meshes: &'a Assets<GltfMesh>,
    meshes: &'a mut Assets<Mesh>,
    base_materials: &'a Assets<StandardMaterial>,
    materials: &'a mut Assets<SceneMaterial>,
    shared_meshes: &'a mut SharedMeshes,
    asset_server: &'a AssetServer,
    lookup: &'a mut SceneResourceLookup,
    bounds: &'a SceneBounds,
    oob: f32,
}

/// A model's parts in a scene: each primitive a scene draws, with the scene's mesh and
/// material for it, at its node's place in the model. The model's root nodes turn half a turn,
/// as a `GltfContainer` turns them. `None` while a material is not loaded and may still load
/// (`settled_with_failure` says the model's loading ended with a failure, and a material that
/// is not there then draws as the default one).
fn build_template(
    gltf: &Gltf,
    inputs: TemplateInputs,
    settled_with_failure: bool,
) -> Option<Vec<Part>> {
    let mut parts = Vec::new();
    let mut fallback: Option<Handle<SceneMaterial>> = None;
    let turn = Transform::from_rotation(Quat::from_rotation_y(std::f32::consts::PI));
    let mut stack: Vec<(Handle<GltfNode>, Transform)> = root_nodes(gltf)
        .into_iter()
        .map(|node| (node, turn))
        .collect();
    // a node can be reached more than once only in a malformed model; this bounds the walk
    let mut budget = gltf.nodes.len() * 4 + 16;
    while let Some((handle, parent)) = stack.pop() {
        if budget == 0 {
            break;
        }
        budget -= 1;
        let Some(node) = inputs.nodes.get(&handle) else {
            continue;
        };
        let at = parent.mul_transform(node.transform);
        for child in &node.children {
            stack.push((child.clone(), at));
        }
        if node.skin.is_some() {
            continue;
        }
        let Some(gltf_mesh) = node.mesh.as_ref().and_then(|m| inputs.gltf_meshes.get(m)) else {
            continue;
        };
        for primitive in &gltf_mesh.primitives {
            if !ColliderMarks::of(Some(&primitive.name), Some(&node.name)).drawn() {
                continue;
            }
            if inputs
                .meshes
                .get(&primitive.mesh)
                .is_none_or(|mesh| mesh.count_vertices() == 0)
            {
                continue;
            }
            let Some(mesh) = inputs.shared_meshes.drawn_unskinned(
                &primitive.mesh,
                inputs.lookup,
                inputs.meshes,
                inputs.asset_server,
            ) else {
                continue;
            };
            let material = primitive.material.as_ref().and_then(|material| {
                scene_gltf_material(
                    inputs.lookup,
                    inputs.base_materials,
                    inputs.materials,
                    material,
                    inputs.bounds,
                    inputs.oob,
                )
            });
            let material = match (material, primitive.material.is_some()) {
                (Some((material, _)), _) => material,
                (None, true) if !settled_with_failure => return None,
                _ => fallback
                    .get_or_insert_with(|| {
                        inputs.materials.add(gltf_scene_material(
                            &StandardMaterial::default(),
                            SceneBound::new(inputs.bounds, inputs.oob),
                        ))
                    })
                    .clone(),
            };
            parts.push(Part {
                mesh,
                material,
                transform: at,
            });
        }
    }
    Some(parts)
}

/// Sets whose model finished loading get their template and their copies' parts; a model that
/// cannot load leaves its set without them, and `state` says why.
#[allow(clippy::too_many_arguments)]
fn realize_sets(
    mut sets: Query<&mut InstanceSet>,
    mut templates: ResMut<Templates>,
    mut commands: Commands,
    ipfas: IpfsAssetServer,
    mut scenes: Query<(&RendererSceneContext, Option<&mut SceneResourceLookup>)>,
    config: Res<AppConfig>,
    gltfs: Res<Assets<Gltf>>,
    nodes: Res<Assets<GltfNode>>,
    gltf_meshes: Res<Assets<GltfMesh>>,
    mut meshes: ResMut<Assets<Mesh>>,
    base_materials: Res<Assets<StandardMaterial>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
    mut shared_meshes: ResMut<SharedMeshes>,
) {
    let mut drawn: usize = sets.iter().map(|set| set.drawn()).sum();
    for mut set in sets.iter_mut() {
        if set.state != SetState::Loading {
            continue;
        }
        let key = set.template_key();
        if !templates.0.contains_key(&key) {
            let gltf_id = key.1;
            if let LoadState::Failed(e) = ipfas.load_state(gltf_id) {
                warn!(
                    "editor instances {}: {} did not load: {e}",
                    set.id, set.path
                );
                set.state = SetState::Failed(e.to_string());
                continue;
            }
            let failed = match ipfas
                .asset_server()
                .get_recursive_dependency_load_state(gltf_id)
            {
                Some(RecursiveDependencyLoadState::Loaded) => false,
                Some(RecursiveDependencyLoadState::Failed(_)) => true,
                _ => continue,
            };
            let Some(gltf) = gltfs.get(gltf_id) else {
                continue;
            };
            let Ok((context, lookup)) = scenes.get_mut(set.scene) else {
                continue;
            };
            let Some(mut lookup) = lookup else {
                // a scene that has drawn no model yet has no lookup; models make the same one
                commands
                    .entity(set.scene)
                    .try_insert(SceneResourceLookup::default());
                continue;
            };
            let Some(parts) = build_template(
                gltf,
                TemplateInputs {
                    nodes: &nodes,
                    gltf_meshes: &gltf_meshes,
                    meshes: &mut meshes,
                    base_materials: &base_materials,
                    materials: &mut materials,
                    shared_meshes: &mut shared_meshes,
                    asset_server: ipfas.asset_server(),
                    lookup: &mut lookup,
                    bounds: &context.scene_bounds,
                    oob: config.graphics.oob,
                },
                failed,
            ) else {
                continue;
            };
            templates.0.insert(key, Arc::new(parts));
        }
        let parts = templates.0[&key].clone();
        let before = set.drawn();
        finish_loading(&mut commands, &mut set, &parts, &materials, drawn - before);
        drawn = drawn - before + set.drawn();
    }
    // a template no set draws any more is let go, with its meshes and materials
    templates
        .0
        .retain(|key, _| sets.iter().any(|set| set.template_key() == *key));
}

fn answer_set_waits(
    mut waits: ResMut<SetWaits>,
    time: Res<Time<Real>>,
    index: Res<RootIndex<InstanceSet>>,
    sets: Query<&InstanceSet>,
) {
    if waits.0.is_empty() {
        return;
    }
    let now = time.elapsed_secs_f64();
    waits.0.retain(|wait| {
        let set = index.roots.get(&wait.id).map(|&root| sets.get(root).ok());
        let answer = match set {
            None => Some(Err(format!("no set {}", wait.id))),
            // spawned this frame, not in the world yet
            Some(None) => None,
            Some(Some(set)) => set.settled().map(Ok),
        };
        let answer = answer.or_else(|| {
            (now >= wait.deadline).then(|| Err(format!("{} not ready in time", wait.id)))
        });
        match answer {
            Some(result) => {
                (wait.responder)(result);
                false
            }
            None => true,
        }
    });
}

#[cfg(test)]
mod tests {
    use bevy::ecs::system::RunSystemOnce;

    use super::*;

    fn copy_bytes(key: u32, x: f32) -> Vec<u8> {
        let mut b = key.to_le_bytes().to_vec();
        for v in [x, 2.0, 3.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0f32] {
            b.extend(v.to_le_bytes());
        }
        b
    }

    fn put_bytes(path: &str, copies: &[(u32, f32)]) -> Vec<u8> {
        let mut b = vec![PAYLOAD_VERSION, OP_PUT];
        b.extend((path.len() as u16).to_le_bytes());
        b.extend((copies.len() as u32).to_le_bytes());
        b.extend(path.as_bytes());
        b.extend(vec![0; (4 - path.len() % 4) % 4]);
        for &(key, x) in copies {
            b.extend(copy_bytes(key, x));
        }
        b
    }

    #[test]
    fn decodes_a_put() {
        let put = decode_put(&put_bytes("models/pine.glb", &[(7, 1.5), (9, -2.0)])).unwrap();
        assert_eq!(put.path, "models/pine.glb");
        assert_eq!(put.copies.len(), 2);
        assert_eq!(put.copies[0].key, 7);
        assert_eq!(
            put.copies[0].transform.translation,
            Vec3::new(1.5, 2.0, -3.0)
        );
        assert!(
            put.copies[1]
                .transform
                .rotation
                .angle_between(Quat::IDENTITY)
                < 1e-6
        );
        assert_eq!(put.copies[1].transform.scale, Vec3::ONE);
    }

    #[test]
    fn decodes_a_patch() {
        let mut b = vec![PAYLOAD_VERSION, OP_PATCH, 0, 0];
        b.extend(1u32.to_le_bytes());
        b.extend(2u32.to_le_bytes());
        b.extend(copy_bytes(3, 4.0));
        b.extend(5u32.to_le_bytes());
        b.extend(6u32.to_le_bytes());
        let patch = decode_patch(&b).unwrap();
        assert_eq!(patch.set.len(), 1);
        assert_eq!(patch.set[0].transform.translation.x, 4.0);
        assert_eq!(patch.drop, vec![5, 6]);
    }

    #[test]
    fn refuses_bad_payloads() {
        let good = put_bytes("a.glb", &[(1, 0.0)]);
        let mut wrong_version = good.clone();
        wrong_version[0] = 2;
        assert!(decode_put(&wrong_version).is_err());
        assert!(decode_patch(&good).is_err(), "a put is not a patch");
        assert!(decode_put(&good[..good.len() - 1]).is_err(), "short");
        let mut long = good.clone();
        long.push(0);
        assert!(decode_put(&long).is_err(), "trailing bytes");
        assert!(decode_put(&put_bytes("", &[])).is_err(), "no path");
        let mut nan = put_bytes("a.glb", &[(1, f32::NAN)]);
        assert!(decode_put(&nan).is_err());
        nan.truncate(4);
        nan.extend(((MAX_COPIES + 1) as u32).to_le_bytes());
        assert!(decode_put(&nan).is_err(), "too many copies");
    }

    fn set(state: SetState) -> InstanceSet {
        InstanceSet {
            id: "a".into(),
            scene: Entity::PLACEHOLDER,
            scene_hash: String::new(),
            path: "a.glb".into(),
            gltf: Handle::default(),
            state,
            parts: 0,
            copies: HashMap::new(),
        }
    }

    fn two_parts() -> Vec<Part> {
        (0..2)
            .map(|_| Part {
                mesh: Handle::default(),
                material: Handle::default(),
                transform: Transform::IDENTITY,
            })
            .collect()
    }

    fn copies(keys: &[u32]) -> Vec<InstanceCopy> {
        keys.iter()
            .map(|&key| InstanceCopy {
                key,
                transform: Transform::from_xyz(key as f32, 0.0, 0.0),
            })
            .collect()
    }

    fn app() -> App {
        let mut app = App::new();
        app.init_resource::<Assets<SceneMaterial>>();
        app
    }

    fn drawn_parts(app: &mut App) -> usize {
        let world = app.world_mut();
        world.query::<&Mesh3d>().iter(world).count()
    }

    /// The set a put made, once the frame's loading pass has run over it, as `realize_sets`
    /// does every frame.
    fn put_then_realize(template_held: bool) -> (App, InstanceSet) {
        let mut app = app();
        let parts = two_parts();
        let set = app
            .world_mut()
            .run_system_once(
                move |mut commands: Commands, materials: Res<Assets<SceneMaterial>>| {
                    let root = commands.spawn_empty().id();
                    let template = template_held.then_some(parts.as_slice());
                    let mut set = set(if template_held {
                        SetState::Ready
                    } else {
                        SetState::Loading
                    });
                    if template_held {
                        set.parts = parts.len();
                    }
                    put_copies(
                        &mut commands,
                        root,
                        &mut set,
                        template,
                        &materials,
                        &copies(&[1, 2, 3]),
                    );
                    finish_loading(&mut commands, &mut set, &parts, &materials, 0);
                    set
                },
            )
            .unwrap();
        (app, set)
    }

    #[test]
    fn a_put_of_a_model_already_held_draws_each_copy_once() {
        let (mut app, set) = put_then_realize(true);
        assert_eq!(set.state, SetState::Ready);
        assert_eq!(drawn_parts(&mut app), 3 * 2);
    }

    #[test]
    fn a_loading_set_draws_its_copies_once_its_template_is_there() {
        let (mut app, set) = put_then_realize(false);
        assert_eq!(set.state, SetState::Ready);
        assert_eq!(set.drawn(), 3 * 3);
        assert_eq!(drawn_parts(&mut app), 3 * 2);
    }

    #[test]
    fn a_put_moves_kept_copies_and_takes_the_rest_away() {
        let mut app = app();
        let parts = two_parts();
        let set = app
            .world_mut()
            .run_system_once(
                move |mut commands: Commands, materials: Res<Assets<SceneMaterial>>| {
                    let root = commands.spawn_empty().id();
                    let mut set = set(SetState::Ready);
                    set.parts = 2;
                    put_copies(
                        &mut commands,
                        root,
                        &mut set,
                        Some(&parts),
                        &materials,
                        &copies(&[1, 2]),
                    );
                    let first = set.copies[&2];
                    put_copies(
                        &mut commands,
                        root,
                        &mut set,
                        Some(&parts),
                        &materials,
                        &copies(&[2, 3]),
                    );
                    assert_eq!(
                        set.copies[&2], first,
                        "a kept copy is moved, not spawned again"
                    );
                    set
                },
            )
            .unwrap();
        assert_eq!(set.copies.len(), 2);
        assert_eq!(drawn_parts(&mut app), 2 * 2);
    }

    #[test]
    fn a_set_past_the_budget_fails_once_its_template_is_there() {
        let mut app = app();
        let parts = two_parts();
        let set = app
            .world_mut()
            .run_system_once(
                move |mut commands: Commands, materials: Res<Assets<SceneMaterial>>| {
                    let root = commands.spawn_empty().id();
                    let mut set = set(SetState::Loading);
                    put_copies(
                        &mut commands,
                        root,
                        &mut set,
                        None,
                        &materials,
                        &copies(&[1, 2]),
                    );
                    finish_loading(&mut commands, &mut set, &parts, &materials, MAX_DRAWN - 3);
                    set
                },
            )
            .unwrap();
        assert!(matches!(set.state, SetState::Failed(_)));
        assert_eq!(drawn_parts(&mut app), 0);
    }
}
