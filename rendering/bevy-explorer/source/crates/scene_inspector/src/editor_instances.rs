//! `/editor_instances`: many copies of one model file of the inspected scene, drawn while an
//! editor tool works (a scatter brush's trees, a level editor's repeated props), each at its own
//! transform.
//!
//! A set loads its model once, spawns it hidden under its root and reads its template from the
//! spawned entities: each drawn mesh primitive with its place inside the model, with the mesh
//! and the material the scene's own copies of the model draw with (`gltf_container`'s rules:
//! which primitives are colliders or triggers, the shared meshes, the material bevy gave the
//! entity, a mirrored node's or glTF's default one included, as a scene material clipped to the
//! scene's parcels, and the half turn of the model's root). A primitive of a skinned node is left
//! out: a copy has no skeleton to pose it. The template stays on the set's root, and a set of
//! the same model in the same scene takes it from there. Every copy is a plain Bevy entity under
//! the set's root, under the scene's root, holding its own transform; once the template is
//! there, its children draw the template's parts, so Bevy batches the copies into instanced
//! draws. A template's meshes and materials are the scene's: they stay in its lookup, shared
//! with its models, until the scene unloads. Like `/editor_mesh`, a copy is not a scene entity:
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
//!   timeout (`crate::waits`: 10 s unless given, 30 s at most, `MAX_WAITS` pending at once).
//!
//! The sets draw at most `MAX_DRAWN` entities between them, a copy and each of its parts
//! counted (a set not ready counts its copies alone). A put or patch past that is refused
//! before it loads anything and leaves the set as it was; a set whose template takes it past
//! that fails. A put to a failed set starts it again, and a set whose model failed to load
//! starts again once the model is loading again (repaired, as `gltf_container` retries it).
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
    gltf::{Gltf, GltfLoaderSettings},
    picking::Pickable,
    platform::collections::{HashMap, HashSet},
    prelude::*,
    render::mesh::{morph::MeshMorphWeights, skinning::SkinnedMesh},
    scene::{InstanceId, SceneSpawner},
};
use bevy_console::{ConsoleCommand, ConsoleSet};
use common::{structs::AppConfig, util::InsertOrWarnExt};
use console::{DoAddConsoleCommand, PendingConsoleResponses};
use ipfs::IpfsAssetServer;
use scene_material::{
    gltf_scene_material, insert_gltf_scene_material, SceneBound, SceneBounds, SceneMaterial,
};
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::gltf_container::{
        scene_gltf_loader_settings, scene_gltf_material, turned_model_root, ColliderMarks,
        SceneResourceLookup, SharedMeshes,
    },
};

use crate::{
    active_scene::SceneResolver,
    editor_wire::{
        decode_payload, forget_despawned, id_needed, valid_id, IndexedRoot, Reader, RootIndex,
    },
    waits::Waits,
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

const OP_PUT: u8 = 1;
const OP_PATCH: u8 = 2;

pub(crate) struct EditorInstancesPlugin;

impl Plugin for EditorInstancesPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<RootIndex<InstanceSet>>();
        app.init_resource::<Waits<String>>();
        app.add_preview_console_command::<EditorInstancesCommand, _>(editor_instances_cmd);
        app.add_systems(
            Update,
            (
                realize_sets
                    .run_if(|sets: Query<&InstanceSet>| sets.iter().any(InstanceSet::may_realize)),
                answer_set_waits.run_if(|waits: Res<Waits<String>>| !waits.is_empty()),
            )
                .chain()
                .in_set(ConsoleSet::PostCommands),
        );
        app.add_observer(forget_despawned::<InstanceSet>);
        app.add_observer(release_probe);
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
    /// Why; `true` when the model did not load, so a repaired model starts the set again.
    Failed(String, bool),
}

/// One drawn mesh primitive of a model, ready to draw in every copy.
struct Part {
    mesh: Handle<Mesh>,
    /// The weights the model gives a mesh with morph targets, which is not drawn without any.
    morph_weights: Option<MeshMorphWeights>,
    material: Handle<SceneMaterial>,
    /// Where the primitive sits in the model, under the copy.
    transform: Transform,
}

type Template = Arc<Vec<Part>>;

/// A set, on its root entity, which is a child of its scene's root.
#[derive(Component)]
pub(crate) struct InstanceSet {
    id: String,
    path: String,
    gltf: Handle<Gltf>,
    state: SetState,
    /// The model's parts: once the model is read, or from a set of the same model.
    template: Option<Template>,
    /// The model spawned hidden under the set while its parts are read.
    probe: Option<(Entity, InstanceId)>,
    /// Each copy's entity, by its key. The entity holds the copy's transform.
    copies: HashMap<u32, Entity>,
}

impl IndexedRoot for InstanceSet {
    fn id(&self) -> &str {
        &self.id
    }
}

impl InstanceSet {
    /// The parts each copy draws: none until the set is ready.
    fn parts(&self) -> usize {
        match (&self.state, &self.template) {
            (SetState::Ready, Some(template)) => template.len(),
            _ => 0,
        }
    }

    /// The entities the set draws with.
    fn drawn(&self) -> usize {
        self.copies.len() * (1 + self.parts())
    }

    /// Whether `realize_sets` has work for it: it is loading, or its model failed and may load
    /// again.
    fn may_realize(&self) -> bool {
        matches!(self.state, SetState::Loading | SetState::Failed(_, true))
    }

    /// Answers `state` and `wait`: `None` while loading.
    fn settled(&self) -> Option<String> {
        match &self.state {
            SetState::Loading => None,
            SetState::Ready => Some(format!("ready {}", self.copies.len())),
            SetState::Failed(e, _) => Some(format!("failed {e}")),
        }
    }
}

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
        if let Some(morph_weights) = part.morph_weights.clone() {
            entity.try_insert(morph_weights);
        }
        insert_gltf_scene_material(&mut entity, part.material.clone(), materials);
    }
}

/// Set a held copy's transform, or add the copy, drawn once the set is ready.
fn place(
    commands: &mut Commands,
    root: Entity,
    set: &mut InstanceSet,
    materials: &Assets<SceneMaterial>,
    copy: &InstanceCopy,
) {
    if let Some(&entity) = set.copies.get(&copy.key) {
        if let Ok(mut e) = commands.get_entity(entity) {
            e.insert_or_warn(copy.transform);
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
    if let (SetState::Ready, Some(parts)) = (&set.state, &set.template) {
        spawn_parts(commands, entity, parts, materials);
    }
    set.copies.insert(copy.key, entity);
}

fn take_away(commands: &mut Commands, set: &mut InstanceSet, key: u32) {
    if let Some(entity) = set.copies.remove(&key) {
        commands.entity(entity).try_despawn();
    }
}

/// A put's copies on a set: the copies whose keys go are taken away, the rest moved or added.
fn put_copies(
    commands: &mut Commands,
    root: Entity,
    set: &mut InstanceSet,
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
        place(commands, root, set, materials, copy);
    }
}

/// A loading set takes its template and draws its parts in every copy, unless that takes the
/// sets past `MAX_DRAWN` (`others` being what the other sets draw).
fn finish_loading(
    commands: &mut Commands,
    set: &mut InstanceSet,
    template: Template,
    materials: &Assets<SceneMaterial>,
    others: usize,
) {
    if set.state != SetState::Loading {
        return;
    }
    let drawn = set.copies.len() * (1 + template.len());
    set.template = Some(template.clone());
    if others + drawn > MAX_DRAWN {
        set.state = SetState::Failed(
            format!("{drawn} entities with the {others} drawn is over {MAX_DRAWN}"),
            false,
        );
        return;
    }
    for &copy in set.copies.values() {
        spawn_parts(commands, copy, &template, materials);
    }
    set.state = SetState::Ready;
}

/// The sets a command run reaches: those in the world, and those it spawned, whose components
/// are added once its commands apply. Each with its scene.
struct Sets<'a, 'w, 's> {
    index: &'a mut RootIndex<InstanceSet>,
    world: Query<'w, 's, (&'static mut InstanceSet, &'static ChildOf)>,
    spawned: HashMap<Entity, (InstanceSet, Entity)>,
}

impl Sets<'_, '_, '_> {
    fn get(&self, root: Entity) -> Option<(&InstanceSet, Entity)> {
        match self.spawned.get(&root) {
            Some((set, scene)) => Some((set, *scene)),
            None => self
                .world
                .get(root)
                .ok()
                .map(|(set, child_of)| (set, child_of.parent())),
        }
    }

    fn get_mut(&mut self, root: Entity) -> Option<&mut InstanceSet> {
        if self.spawned.contains_key(&root) {
            return self.spawned.get_mut(&root).map(|(set, _)| set);
        }
        self.world
            .get_mut(root)
            .ok()
            .map(|(set, _)| set.into_inner())
    }

    fn all(&self) -> impl Iterator<Item = (&InstanceSet, Entity)> {
        self.index.roots.values().filter_map(|root| self.get(*root))
    }

    /// The template a set of the scene holds for the model at `path`.
    fn template_of(&self, scene: Entity, path: &str) -> Option<Template> {
        self.all()
            .find(|(set, of)| *of == scene && set.path == path && set.template.is_some())
            .and_then(|(set, _)| set.template.clone())
    }

    /// What the sets other than `id` draw.
    fn drawn_by_others(&self, id: &str) -> usize {
        self.all()
            .filter(|(set, _)| set.id != id)
            .map(|(set, _)| set.drawn())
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
            commands.entity(root).try_despawn();
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn editor_instances_cmd(
    mut input: ConsoleCommand<EditorInstancesCommand>,
    resolver: SceneResolver,
    mut index: ResMut<RootIndex<InstanceSet>>,
    world_sets: Query<(&'static mut InstanceSet, &'static ChildOf)>,
    materials: Res<Assets<SceneMaterial>>,
    mut waits: ResMut<Waits<String>>,
    mut pending: ResMut<PendingConsoleResponses>,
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
                            Some((set, _)) => {
                                Ok(set.settled().unwrap_or_else(|| "loading".to_owned()))
                            }
                        },
                        "wait" => {
                            let timeout_ms = cmd
                                .payload
                                .as_deref()
                                .map(str::parse::<u64>)
                                .transpose()
                                .map_err(|_| "the timeout is milliseconds".to_owned());
                            match (timeout_ms, root.and_then(|root| sets.get(root))) {
                                (Err(e), _) => Err(e),
                                (_, None) => Err(format!("no set {id}")),
                                (Ok(timeout_ms), Some((set, _))) => match set.settled() {
                                    Some(settled) => Ok(settled),
                                    None => {
                                        waits.push(
                                            id.to_owned(),
                                            timeout_ms,
                                            time.elapsed_secs_f64(),
                                            &mut pending,
                                            input.take_responder(),
                                        );
                                        continue;
                                    }
                                },
                            }
                        }
                        "put" => decode_payload(cmd.payload.as_deref())
                            .and_then(|bytes| decode_put(&bytes))
                            .and_then(|put| {
                                let (scene, context) = resolver.resolve()?;
                                // the set the id holds, when it draws the same model and has not
                                // failed: a failed one starts again
                                let same = root.and_then(|root| sets.get(root)).is_some_and(
                                    |(set, of)| {
                                        set.path == put.path
                                            && of == scene
                                            && !matches!(set.state, SetState::Failed(..))
                                    },
                                );
                                let root = match root.filter(|_| same) {
                                    Some(root) => {
                                        let parts = sets.get(root).map_or(0, |(set, _)| set.parts());
                                        sets.within_budget(id, put.copies.len() * (1 + parts))?;
                                        root
                                    }
                                    None => {
                                        if root.is_none() && sets.index.roots.len() >= MAX_SETS {
                                            return Err(format!("{MAX_SETS} instance sets already"));
                                        }
                                        // a model this scene's sets drew before is ready at once
                                        let template = sets.template_of(scene, &put.path);
                                        let parts = template.as_ref().map_or(0, |parts| parts.len());
                                        sets.within_budget(id, put.copies.len() * (1 + parts))?;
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
                                        let state = match template {
                                            Some(_) => SetState::Ready,
                                            None => SetState::Loading,
                                        };
                                        sets.spawned.insert(
                                            root,
                                            (
                                                InstanceSet {
                                                    id: id.to_owned(),
                                                    path: put.path.clone(),
                                                    gltf,
                                                    state,
                                                    template,
                                                    probe: None,
                                                    copies: HashMap::new(),
                                                },
                                                scene,
                                            ),
                                        );
                                        sets.index.roots.insert(id.to_owned(), root);
                                        root
                                    }
                                };
                                let set = sets.get_mut(root).ok_or("the set went")?;
                                put_copies(&mut commands, root, set, &materials, &put.copies);
                                Ok(format!("put {id} {}", set.copies.len()))
                            }),
                        _ => decode_payload(cmd.payload.as_deref())
                            .and_then(|bytes| decode_patch(&bytes))
                            .and_then(|patch| {
                                let root = root.ok_or_else(|| format!("no set {id}"))?;
                                let (set, _) =
                                    sets.get(root).ok_or_else(|| format!("no set {id}"))?;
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
                                sets.within_budget(id, (kept + added) * (1 + set.parts()))?;
                                let set = sets.get_mut(root).ok_or("the set went")?;
                                for key in patch.drop {
                                    take_away(&mut commands, set, key);
                                }
                                for copy in &patch.set {
                                    place(&mut commands, root, set, &materials, copy);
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
    for (root, (set, _)) in sets.spawned {
        if let Ok(mut e) = commands.get_entity(root) {
            e.try_insert(set);
        }
    }
}

/// A set that goes while its model is being read lets the spawner forget the model's instance.
fn release_probe(
    trigger: Trigger<OnRemove, InstanceSet>,
    sets: Query<&InstanceSet>,
    mut spawner: ResMut<SceneSpawner>,
) {
    if let Some((_, instance)) = sets.get(trigger.target()).ok().and_then(|set| set.probe) {
        spawner.unregister_instance(instance);
    }
}

/// A spawned model's node, as reading its parts sees it.
type ModelNode = (
    &'static Transform,
    Option<&'static ChildOf>,
    Option<&'static Name>,
);

/// A spawned model's mesh entity.
type ModelMesh = (
    &'static Mesh3d,
    Option<&'static MeshMaterial3d<StandardMaterial>>,
    Has<SkinnedMesh>,
    Option<&'static MeshMorphWeights>,
);

/// What a template is made from and into.
struct TemplateInputs<'a, 'w, 's> {
    nodes: &'a Query<'w, 's, ModelNode>,
    model_meshes: &'a Query<'w, 's, ModelMesh>,
    meshes: &'a mut Assets<Mesh>,
    base_materials: &'a Assets<StandardMaterial>,
    images: &'a mut Assets<Image>,
    materials: &'a mut Assets<SceneMaterial>,
    shared_meshes: &'a mut SharedMeshes,
    asset_server: &'a AssetServer,
    lookup: &'a mut SceneResourceLookup,
    bounds: &'a SceneBounds,
    oob: f32,
}

/// Where `entity` sits under `holder`, the entity the model spawned under: its nodes'
/// transforms, the model's root nodes turned as `gltf_container` turns them.
fn place_in_model(nodes: &Query<ModelNode>, holder: Entity, entity: Entity) -> Option<Transform> {
    let mut at = Transform::IDENTITY;
    let mut node = entity;
    // a model's nodes form a tree; this bounds the walk if one does not
    for _ in 0..1024 {
        let (transform, child_of, _) = nodes.get(node).ok()?;
        let parent = child_of?.parent();
        let transform = if parent == holder {
            turned_model_root(transform)
        } else {
            *transform
        };
        at = transform.mul_transform(at);
        if parent == holder {
            return Some(at);
        }
        node = parent;
    }
    None
}

/// A model's parts in a scene, read from its spawned `entities` under `holder`: each mesh a
/// scene draws, with the scene's mesh, and the material bevy gave the entity as the scene's
/// material, at its place in the model. `None` while a material is not loaded and may still
/// load (`settled_with_failure` says the model's loading ended with a failure, and a material
/// that is not there then draws as the default one).
fn build_template(
    holder: Entity,
    entities: impl Iterator<Item = Entity>,
    inputs: TemplateInputs,
    settled_with_failure: bool,
) -> Option<Vec<Part>> {
    let mut parts = Vec::new();
    let mut fallback: Option<Handle<SceneMaterial>> = None;
    for entity in entities {
        let Ok((mesh, material, skinned, morph_weights)) = inputs.model_meshes.get(entity) else {
            continue;
        };
        if skinned {
            continue;
        }
        let Ok((_, child_of, name)) = inputs.nodes.get(entity) else {
            continue;
        };
        let parent_name = child_of
            .and_then(|c| inputs.nodes.get(c.parent()).ok())
            .and_then(|(_, _, name)| name);
        if !ColliderMarks::of(name.map(Name::as_str), parent_name.map(Name::as_str)).drawn() {
            continue;
        }
        if inputs
            .meshes
            .get(&mesh.0)
            .is_none_or(|mesh| mesh.count_vertices() == 0)
        {
            continue;
        }
        let Some(transform) = place_in_model(inputs.nodes, holder, entity) else {
            continue;
        };
        let Some(mesh) = inputs.shared_meshes.drawn_unskinned(
            &mesh.0,
            inputs.lookup,
            inputs.meshes,
            inputs.images,
            inputs.asset_server,
        ) else {
            continue;
        };
        let morph_weights = inputs
            .meshes
            .get(&mesh)
            .is_some_and(Mesh::has_morph_targets)
            .then(|| morph_weights.cloned().unwrap_or_default());
        let scene_material = material.and_then(|material| {
            scene_gltf_material(
                inputs.lookup,
                inputs.base_materials,
                inputs.images,
                inputs.materials,
                &material.0,
                inputs.bounds,
                inputs.oob,
            )
        });
        let material = match (scene_material, material.is_some()) {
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
            morph_weights,
            material,
            transform,
        });
    }
    Some(parts)
}

/// Spawns `set`'s model hidden under a child of `root`, to read its parts once it is there.
fn spawn_probe(
    commands: &mut Commands,
    spawner: &mut SceneSpawner,
    root: Entity,
    set: &mut InstanceSet,
    gltf: &Gltf,
) -> Result<(), String> {
    let scene = gltf
        .default_scene
        .clone()
        .or_else(|| gltf.scenes.first().cloned())
        .ok_or("the model has no scene")?;
    let holder = commands
        .spawn((
            Transform::IDENTITY,
            Visibility::Hidden,
            Pickable::IGNORE,
            ChildOf(root),
        ))
        .id();
    let instance = spawner.spawn_as_child_hidden(scene, holder);
    set.probe = Some((holder, instance));
    Ok(())
}

fn drop_probe(commands: &mut Commands, spawner: &mut SceneSpawner, set: &mut InstanceSet) {
    if let Some((holder, instance)) = set.probe.take() {
        spawner.unregister_instance(instance);
        commands.entity(holder).try_despawn();
    }
}

/// Sets whose model finished loading get their template and their copies' parts; a model that
/// cannot load leaves its set without them, and `state` says why. A set whose model failed and
/// is loading again starts again.
#[allow(clippy::too_many_arguments)]
fn realize_sets(
    mut sets: Query<(Entity, &mut InstanceSet, &ChildOf)>,
    mut commands: Commands,
    ipfas: IpfsAssetServer,
    mut spawner: ResMut<SceneSpawner>,
    mut scenes: Query<(&RendererSceneContext, Option<&mut SceneResourceLookup>)>,
    config: Res<AppConfig>,
    gltfs: Res<Assets<Gltf>>,
    nodes: Query<ModelNode>,
    model_meshes: Query<ModelMesh>,
    mut meshes: ResMut<Assets<Mesh>>,
    (base_materials, mut images): (Res<Assets<StandardMaterial>>, ResMut<Assets<Image>>),
    mut materials: ResMut<Assets<SceneMaterial>>,
    mut shared_meshes: ResMut<SharedMeshes>,
) {
    let mut drawn: usize = sets.iter().map(|(_, set, _)| set.drawn()).sum();
    let mut templates: HashMap<(Entity, String), Template> = sets
        .iter()
        .filter_map(|(_, set, child_of)| {
            let template = set.template.clone()?;
            Some(((child_of.parent(), set.path.clone()), template))
        })
        .collect();
    for (root, mut set, child_of) in sets.iter_mut() {
        let scene = child_of.parent();
        if let SetState::Failed(_, true) = set.state {
            if matches!(
                ipfas.load_state(set.gltf.id()),
                LoadState::Loading | LoadState::Loaded
            ) {
                set.state = SetState::Loading;
            }
        }
        if set.state != SetState::Loading {
            continue;
        }
        let key = (scene, set.path.clone());
        if !templates.contains_key(&key) {
            let gltf_id = set.gltf.id();
            if let LoadState::Failed(e) = ipfas.load_state(gltf_id) {
                warn!(
                    "editor instances {}: {} did not load: {e}",
                    set.id, set.path
                );
                drop_probe(&mut commands, &mut spawner, &mut set);
                set.state = SetState::Failed(e.to_string(), true);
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
            let Some((holder, instance)) = set.probe else {
                if let Err(e) = spawn_probe(&mut commands, &mut spawner, root, &mut set, gltf) {
                    set.state = SetState::Failed(e, false);
                }
                continue;
            };
            if !spawner.instance_is_ready(instance) {
                continue;
            }
            let Ok((context, lookup)) = scenes.get_mut(scene) else {
                continue;
            };
            let Some(mut lookup) = lookup else {
                // a scene that has drawn no model yet has no lookup; models make the same one
                commands
                    .entity(scene)
                    .try_insert(SceneResourceLookup::default());
                continue;
            };
            let Some(parts) = build_template(
                holder,
                spawner.iter_instance_entities(instance),
                TemplateInputs {
                    nodes: &nodes,
                    model_meshes: &model_meshes,
                    meshes: &mut meshes,
                    base_materials: &base_materials,
                    images: &mut images,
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
            templates.insert(key.clone(), Arc::new(parts));
        }
        // another set of the model may have built the template while this one's copy loaded
        drop_probe(&mut commands, &mut spawner, &mut set);
        let template = templates[&key].clone();
        let before = set.drawn();
        finish_loading(
            &mut commands,
            &mut set,
            template,
            &materials,
            drawn - before,
        );
        drawn = drawn - before + set.drawn();
    }
}

fn answer_set_waits(
    mut waits: ResMut<Waits<String>>,
    time: Res<Time<Real>>,
    index: Res<RootIndex<InstanceSet>>,
    sets: Query<&InstanceSet>,
) {
    waits.answer(
        time.elapsed_secs_f64(),
        |id| match index.roots.get(id).map(|&root| sets.get(root).ok()) {
            None => Some(Err(format!("no set {id}"))),
            // spawned this frame, not in the world yet
            Some(None) => None,
            Some(Some(set)) => set.settled().map(Ok),
        },
        |id| Err(format!("{id} not ready in time")),
    );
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

    fn set(state: SetState, template: Option<Template>) -> InstanceSet {
        InstanceSet {
            id: "a".into(),
            path: "a.glb".into(),
            gltf: Handle::default(),
            state,
            template,
            probe: None,
            copies: HashMap::new(),
        }
    }

    fn two_parts() -> Template {
        Arc::new(
            (0..2)
                .map(|_| Part {
                    mesh: Handle::default(),
                    morph_weights: None,
                    material: Handle::default(),
                    transform: Transform::IDENTITY,
                })
                .collect(),
        )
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
                    let mut set = if template_held {
                        set(SetState::Ready, Some(parts.clone()))
                    } else {
                        set(SetState::Loading, None)
                    };
                    put_copies(
                        &mut commands,
                        root,
                        &mut set,
                        &materials,
                        &copies(&[1, 2, 3]),
                    );
                    finish_loading(&mut commands, &mut set, parts.clone(), &materials, 0);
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
                    let mut set = set(SetState::Ready, Some(parts.clone()));
                    put_copies(&mut commands, root, &mut set, &materials, &copies(&[1, 2]));
                    let first = set.copies[&2];
                    put_copies(&mut commands, root, &mut set, &materials, &copies(&[2, 3]));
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
                    let mut set = set(SetState::Loading, None);
                    put_copies(&mut commands, root, &mut set, &materials, &copies(&[1, 2]));
                    finish_loading(
                        &mut commands,
                        &mut set,
                        parts.clone(),
                        &materials,
                        MAX_DRAWN - 3,
                    );
                    set
                },
            )
            .unwrap();
        assert!(matches!(set.state, SetState::Failed(_, false)));
        assert_eq!(set.drawn(), 2, "a failed set draws its copies alone");
        assert!(set.template.is_some(), "a later put of the model takes it");
        assert_eq!(drawn_parts(&mut app), 0);
    }

    #[test]
    fn a_part_sits_under_its_nodes_with_the_root_turned() {
        let mut app = App::new();
        let world = app.world_mut();
        let holder = world.spawn(Transform::IDENTITY).id();
        let node = world
            .spawn((Transform::from_xyz(1.0, 0.0, 0.0), ChildOf(holder)))
            .id();
        let mesh = world
            .spawn((Transform::from_xyz(0.0, 2.0, 0.0), ChildOf(node)))
            .id();
        let at = world
            .run_system_once(move |nodes: Query<ModelNode>| place_in_model(&nodes, holder, mesh))
            .unwrap()
            .unwrap();
        let expected = turned_model_root(&Transform::from_xyz(1.0, 0.0, 0.0))
            .mul_transform(Transform::from_xyz(0.0, 2.0, 0.0));
        assert!(at.translation.abs_diff_eq(expected.translation, 1e-6));
        assert!(at.translation.abs_diff_eq(Vec3::new(-1.0, 2.0, 0.0), 1e-6));
    }

    /// A model with an unskinned mesh that has a morph target, loaded cpu-side as scenes load
    /// theirs, and a mesh without: each copy draws the first with the model's weights.
    #[test]
    fn copies_draw_a_morph_mesh_with_the_models_weights() {
        use bevy::{
            asset::RenderAssetUsages,
            render::mesh::morph::{MorphAttributes, MorphTargetImage},
        };

        let mut app = app();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Mesh>()
            .init_asset::<Image>()
            .init_asset::<StandardMaterial>()
            .init_resource::<SharedMeshes>();
        let mut plain = Mesh::from(Cuboid::default());
        plain.asset_usage = RenderAssetUsages::MAIN_WORLD;
        let vertices = plain.count_vertices();
        let target = MorphTargetImage::new(
            [(0..vertices).map(|_| MorphAttributes::new(Vec3::Y, Vec3::ZERO, Vec3::ZERO))]
                .into_iter(),
            vertices,
            RenderAssetUsages::MAIN_WORLD,
            RenderAssetTransferPriority::default(),
        )
        .unwrap();
        let server = app.world().resource::<AssetServer>().clone();
        let target = server.add(target.0);
        let mut morphed = plain.clone();
        morphed.set_morph_targets(target.clone());
        let (plain, morphed) = (server.add(plain), server.add(morphed));
        // the server's assets arrive in the next frame
        app.update();

        let world = app.world_mut();
        let holder = world.spawn(Transform::IDENTITY).id();
        let mut spawn = |mesh| {
            world
                .spawn((Mesh3d(mesh), Transform::IDENTITY, ChildOf(holder)))
                .id()
        };
        let (morphed, plain) = (spawn(morphed), spawn(plain));
        world
            .entity_mut(morphed)
            .insert(MeshMorphWeights::new(vec![0.25]).unwrap());

        world
            .run_system_once(
                move |mut commands: Commands,
                      nodes: Query<ModelNode>,
                      model_meshes: Query<ModelMesh>,
                      mut meshes: ResMut<Assets<Mesh>>,
                      base_materials: Res<Assets<StandardMaterial>>,
                      mut images: ResMut<Assets<Image>>,
                      mut materials: ResMut<Assets<SceneMaterial>>,
                      mut shared_meshes: ResMut<SharedMeshes>,
                      asset_server: Res<AssetServer>| {
                    let parts = build_template(
                        holder,
                        [morphed, plain].into_iter(),
                        TemplateInputs {
                            nodes: &nodes,
                            model_meshes: &model_meshes,
                            meshes: &mut meshes,
                            base_materials: &base_materials,
                            images: &mut images,
                            materials: &mut materials,
                            shared_meshes: &mut shared_meshes,
                            asset_server: &asset_server,
                            lookup: &mut SceneResourceLookup::default(),
                            bounds: &SceneBounds::default(),
                            oob: 0.0,
                        },
                        false,
                    )
                    .expect("a template");
                    for _ in 0..2 {
                        let copy = commands.spawn_empty().id();
                        spawn_parts(&mut commands, copy, &parts, &materials);
                    }
                    commands.entity(holder).despawn();
                },
            )
            .unwrap();

        let world = app.world_mut();
        let mut drawn = world.query::<(&Mesh3d, Option<&MeshMorphWeights>)>();
        let meshes = world.resource::<Assets<Mesh>>();
        let mut weights = Vec::new();
        for (mesh, morph_weights) in drawn.iter(world) {
            let mesh = meshes.get(&mesh.0).unwrap();
            assert_eq!(mesh.has_morph_targets(), morph_weights.is_some());
            weights.extend(morph_weights.map(|weights| weights.weights().to_vec()));
        }
        assert_eq!(drawn.iter(world).count(), 2 * 2);
        assert_eq!(weights, [[0.25], [0.25]]);
        let image = world.resource::<Assets<Image>>().get(&target).unwrap();
        assert_eq!(image.asset_usage, RenderAssetUsages::RENDER_WORLD);
    }
}
