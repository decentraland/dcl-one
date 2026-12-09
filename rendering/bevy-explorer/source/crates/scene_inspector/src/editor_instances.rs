//! `/editor_instances`: many copies of one model file of the inspected scene, drawn while an
//! editor tool works (a scatter brush's trees, a level editor's repeated props), each at its own
//! transform.
//!
//! A set loads its model once and keeps one template of it: each mesh primitive with its node's
//! transform inside the model, its mesh made drawable and its material converted as a scene
//! model's is. Every copy is a plain Bevy entity under the set's root, under the scene's root,
//! whose children draw the template's meshes with the template's materials, so Bevy batches the
//! copies into instanced draws. Like `/editor_mesh`, a copy is not a scene entity: the scene's
//! CRDT store never holds it, so it is never saved, it carries no collider, and
//! `Pickable::IGNORE` keeps it out of pointer picking.
//!
//! The command is registered for preview and editor runs only. Its payload is base64 of the
//! little-endian binary layout below; `/editor_instances version` answers `editor_instances 1`,
//! and an engine without the command answers an unknown-command error, which an editor takes as
//! "not supported". `state <id>` answers `loading`, `ready <copies>` or `failed <reason>`.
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

use base64::{prelude::BASE64_STANDARD, Engine};
use bevy::{
    asset::{
        LoadState, RecursiveDependencyLoadState, RenderAssetTransferPriority, RenderAssetUsages,
    },
    gltf::{Gltf, GltfLoaderSettings, GltfMesh, GltfNode},
    pbr::NotShadowCaster,
    picking::Pickable,
    platform::collections::HashMap,
    prelude::*,
};
use bevy_console::ConsoleCommand;
use console::DoAddConsoleCommand;
use dcl_component::transform_and_parent::{DclQuat, DclTranslation};
use ipfs::IpfsAssetServer;
use scene_material::{gltf_scene_material, SceneBound, SceneMaterial};
use scene_runner::update_world::gltf_container::scene_gltf_loader_settings;

use crate::active_scene::SceneResolver;

pub const EDITOR_INSTANCES_VERSION: u8 = 1;
/// The largest decoded payload one command carries.
pub const MAX_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
/// Copies one set holds at most.
pub const MAX_COPIES: usize = 16_384;
/// Sets held at once.
pub const MAX_SETS: usize = 256;
pub const MAX_PATH_BYTES: usize = 512;
const MAX_ID_LEN: usize = 128;

const OP_PUT: u8 = 1;
const OP_PATCH: u8 = 2;

pub struct EditorInstancesPlugin;

impl Plugin for EditorInstancesPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<InstanceSets>();
        app.init_resource::<Templates>();
        app.add_preview_console_command::<EditorInstancesCommand, _>(editor_instances_cmd);
        app.add_systems(Update, realize_sets);
        app.add_observer(forget_despawned);
    }
}

/// Draw, move or remove copies of a scene model for an editor tool
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/editor_instances")]
struct EditorInstancesCommand {
    /// version | put | patch | remove | clear | state
    op: String,
    /// The tool's id for the set
    id: Option<String>,
    /// Base64 of the binary payload (put, patch)
    payload: Option<String>,
}

/// One copy, as decoded: a key the tool chose and a transform in scene space.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Copy {
    pub key: u32,
    pub translation: [f32; 3],
    pub rotation: [f32; 4],
    pub scale: [f32; 3],
}

#[derive(Debug, Clone, PartialEq)]
pub struct InstancesPut {
    pub path: String,
    pub copies: Vec<Copy>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct InstancesPatch {
    pub set: Vec<Copy>,
    pub drop: Vec<u32>,
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.at.checked_add(n).ok_or("payload too long")?;
        let slice = self
            .bytes
            .get(self.at..end)
            .ok_or_else(|| format!("payload ends at byte {} of {end}", self.bytes.len()))?;
        self.at = end;
        Ok(slice)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn header(&mut self, op: u8) -> Result<(), String> {
        let version = self.u8()?;
        if version != EDITOR_INSTANCES_VERSION {
            return Err(format!(
                "payload version {version}, this engine reads {EDITOR_INSTANCES_VERSION}"
            ));
        }
        let found = self.u8()?;
        if found != op {
            return Err(format!("payload op {found}, expected {op}"));
        }
        Ok(())
    }
    fn copies(&mut self, n: usize) -> Result<Vec<Copy>, String> {
        let bytes = self.take(n.checked_mul(44).ok_or("payload too long")?)?;
        let mut copies = Vec::with_capacity(n);
        for chunk in bytes.as_chunks::<44>().0 {
            let key = u32::from_le_bytes(chunk[0..4].try_into().unwrap());
            let mut v = [0f32; 10];
            for (i, value) in v.iter_mut().enumerate() {
                let at = 4 + i * 4;
                *value = f32::from_le_bytes(chunk[at..at + 4].try_into().unwrap());
            }
            if v.iter().any(|v| !v.is_finite()) {
                return Err(format!(
                    "copy {key} has a value that is not a finite number"
                ));
            }
            copies.push(Copy {
                key,
                translation: [v[0], v[1], v[2]],
                rotation: [v[3], v[4], v[5], v[6]],
                scale: [v[7], v[8], v[9]],
            });
        }
        Ok(copies)
    }
    fn done(&self) -> Result<(), String> {
        if self.at != self.bytes.len() {
            return Err(format!(
                "{} bytes past the payload's end",
                self.bytes.len() - self.at
            ));
        }
        Ok(())
    }
}

pub fn decode_put(bytes: &[u8]) -> Result<InstancesPut, String> {
    let mut r = Reader { bytes, at: 0 };
    r.header(OP_PUT)?;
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
    let copies = r.copies(count)?;
    r.done()?;
    Ok(InstancesPut { path, copies })
}

pub fn decode_patch(bytes: &[u8]) -> Result<InstancesPatch, String> {
    let mut r = Reader { bytes, at: 0 };
    r.header(OP_PATCH)?;
    r.u16()?;
    let set_count = r.u32()? as usize;
    let drop_count = r.u32()? as usize;
    if set_count > MAX_COPIES || drop_count > MAX_COPIES {
        return Err(format!(
            "{set_count} copies to set and {drop_count} to drop; at most {MAX_COPIES} each"
        ));
    }
    let set = r.copies(set_count)?;
    let drop = r
        .take(drop_count * 4)?
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| u32::from_le_bytes(*b))
        .collect();
    r.done()?;
    Ok(InstancesPatch { set, drop })
}

/// A copy's transform in Bevy's space, as a `GltfContainer` entity's would be.
pub fn copy_transform(copy: &Copy) -> Transform {
    let rotation = DclQuat(copy.rotation).to_bevy_quat().normalize();
    Transform {
        translation: DclTranslation(copy.translation).to_bevy_translation(),
        rotation: if rotation.is_finite() {
            rotation
        } else {
            Quat::IDENTITY
        },
        scale: Vec3::from_array(copy.scale),
    }
}

#[derive(Debug, Clone, PartialEq)]
enum SetState {
    Loading,
    Ready,
    Failed(String),
}

struct Set {
    root: Entity,
    scene_hash: String,
    path: String,
    gltf: Handle<Gltf>,
    state: SetState,
    copies: HashMap<u32, Transform>,
    spawned: HashMap<u32, Entity>,
}

#[derive(Resource, Default)]
struct InstanceSets(HashMap<String, Set>);

/// One mesh primitive of a model, ready to draw in every copy.
struct Part {
    mesh: Handle<Mesh>,
    material: Handle<SceneMaterial>,
    unlit: bool,
    /// Where the primitive's node sits in the model, under the copy.
    transform: Transform,
}

/// Models' parts by model, shared by every set that draws the model.
#[derive(Resource, Default)]
struct Templates(HashMap<AssetId<Gltf>, Arc<Vec<Part>>>);

/// The root of a set, which its entry is forgotten with.
#[derive(Component)]
struct InstanceSetRoot;

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ":_-.,/".contains(c))
}

fn decode_payload(payload: Option<&str>) -> Result<Vec<u8>, String> {
    let text = payload.ok_or("no payload")?;
    if text.len() > MAX_PAYLOAD_BYTES / 3 * 4 + 4 {
        return Err(format!("payload over {MAX_PAYLOAD_BYTES} bytes"));
    }
    BASE64_STANDARD
        .decode(text)
        .map_err(|e| format!("payload is not base64: {e}"))
}

fn despawn(commands: &mut Commands, entity: Entity) {
    if let Ok(mut e) = commands.get_entity(entity) {
        e.despawn();
    }
}

fn spawn_copy(
    commands: &mut Commands,
    root: Entity,
    transform: Transform,
    parts: &[Part],
) -> Entity {
    let copy = commands
        .spawn((
            transform,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(root),
        ))
        .id();
    for part in parts {
        let mut entity = commands.spawn((
            Mesh3d(part.mesh.clone()),
            MeshMaterial3d(part.material.clone()),
            part.transform,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(copy),
        ));
        if part.unlit {
            entity.insert(NotShadowCaster);
        }
    }
    copy
}

/// Set a held copy's transform, or add the copy.
fn place(commands: &mut Commands, set: &mut Set, parts: Option<&[Part]>, key: u32, t: Transform) {
    set.copies.insert(key, t);
    let Some(parts) = parts else { return };
    match set.spawned.get(&key) {
        Some(&entity) => {
            if let Ok(mut e) = commands.get_entity(entity) {
                e.insert(t);
            }
        }
        None => {
            let entity = spawn_copy(commands, set.root, t, parts);
            set.spawned.insert(key, entity);
        }
    }
}

fn take_away(commands: &mut Commands, set: &mut Set, key: u32) {
    set.copies.remove(&key);
    if let Some(entity) = set.spawned.remove(&key) {
        despawn(commands, entity);
    }
}

#[allow(clippy::too_many_arguments)]
fn editor_instances_cmd(
    mut input: ConsoleCommand<EditorInstancesCommand>,
    resolver: SceneResolver,
    mut sets: ResMut<InstanceSets>,
    templates: Res<Templates>,
    mut commands: Commands,
    ipfas: IpfsAssetServer,
) {
    while let Some(Ok(cmd)) = input.take() {
        let reply = match cmd.op.as_str() {
            "version" => Ok(format!("editor_instances {EDITOR_INSTANCES_VERSION}")),
            "clear" => {
                for (_, set) in sets.0.drain() {
                    despawn(&mut commands, set.root);
                }
                Ok("cleared".to_owned())
            }
            op @ ("put" | "patch" | "remove" | "state") => match cmd.id.as_deref() {
                Some(id) if valid_id(id) => match op {
                    "remove" => {
                        if let Some(set) = sets.0.remove(id) {
                            despawn(&mut commands, set.root);
                        }
                        Ok(format!("removed {id}"))
                    }
                    "state" => match sets.0.get(id).map(|set| &set.state) {
                        None => Err(format!("no set {id}")),
                        Some(SetState::Loading) => Ok("loading".to_owned()),
                        Some(SetState::Ready) => Ok(format!("ready {}", sets.0[id].spawned.len())),
                        Some(SetState::Failed(e)) => Ok(format!("failed {e}")),
                    },
                    "put" => decode_payload(cmd.payload.as_deref())
                        .and_then(|bytes| decode_put(&bytes))
                        .and_then(|put| {
                            let (scene, context) = resolver.resolve()?;
                            let same = sets.0.get(id).is_some_and(|set| {
                                set.path == put.path && *set.scene_hash == *context.hash
                            });
                            if !same {
                                if !sets.0.contains_key(id) && sets.0.len() >= MAX_SETS {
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
                                let root = commands
                                    .spawn((
                                        Name::new(format!("editor instances {id}")),
                                        InstanceSetRoot,
                                        Transform::IDENTITY,
                                        Visibility::default(),
                                        Pickable::IGNORE,
                                        ChildOf(scene),
                                    ))
                                    .id();
                                if let Some(old) = sets.0.insert(
                                    id.to_owned(),
                                    Set {
                                        root,
                                        scene_hash: context.hash.to_string(),
                                        path: put.path.clone(),
                                        gltf,
                                        state: SetState::Loading,
                                        copies: HashMap::new(),
                                        spawned: HashMap::new(),
                                    },
                                ) {
                                    despawn(&mut commands, old.root);
                                }
                            }
                            let set = sets.0.get_mut(id).unwrap();
                            let parts = templates.0.get(&set.gltf.id()).cloned();
                            let parts = parts.as_deref().map(Vec::as_slice);
                            let keep: std::collections::HashSet<u32> =
                                put.copies.iter().map(|c| c.key).collect();
                            let gone: Vec<u32> = set
                                .copies
                                .keys()
                                .filter(|k| !keep.contains(k))
                                .copied()
                                .collect();
                            for key in gone {
                                take_away(&mut commands, set, key);
                            }
                            for copy in &put.copies {
                                place(&mut commands, set, parts, copy.key, copy_transform(copy));
                            }
                            Ok(format!("put {id} {}", set.copies.len()))
                        }),
                    _ => decode_payload(cmd.payload.as_deref())
                        .and_then(|bytes| decode_patch(&bytes))
                        .and_then(|patch| {
                            let set = sets.0.get_mut(id).ok_or_else(|| format!("no set {id}"))?;
                            let added = patch
                                .set
                                .iter()
                                .filter(|c| !set.copies.contains_key(&c.key))
                                .count();
                            if set.copies.len() + added > MAX_COPIES {
                                return Err(format!("over {MAX_COPIES} copies"));
                            }
                            let parts = templates.0.get(&set.gltf.id()).cloned();
                            let parts = parts.as_deref().map(Vec::as_slice);
                            for key in patch.drop {
                                take_away(&mut commands, set, key);
                            }
                            for copy in &patch.set {
                                place(&mut commands, set, parts, copy.key, copy_transform(copy));
                            }
                            Ok(format!("patched {id} {}", set.copies.len()))
                        }),
                },
                _ => Err(format!(
                    "an id of 1 to {MAX_ID_LEN} letters, digits or :_-.,/ is needed"
                )),
            },
            other => Err(format!(
                "unknown op '{other}': version, put, patch, remove, clear or state"
            )),
        };
        match reply {
            Ok(text) => input.reply_ok(text),
            Err(e) => input.reply_failed(e),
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

/// A model's parts: each visible mesh primitive, its mesh a drawable copy without skin data and
/// its material a scene material, at its node's place in the model. Collider and trigger nodes
/// draw nothing in a scene model, so not here either. The model's root nodes turn half a turn,
/// as a `GltfContainer` turns them.
#[allow(clippy::too_many_arguments)]
fn build_template(
    gltf: &Gltf,
    nodes: &Assets<GltfNode>,
    gltf_meshes: &Assets<GltfMesh>,
    meshes: &mut Assets<Mesh>,
    base_materials: &Assets<StandardMaterial>,
    materials: &mut Assets<SceneMaterial>,
) -> Vec<Part> {
    let mut parts = Vec::new();
    let mut converted_materials: HashMap<AssetId<StandardMaterial>, Handle<SceneMaterial>> =
        HashMap::new();
    let mut converted_meshes: HashMap<AssetId<Mesh>, Handle<Mesh>> = HashMap::new();
    let turn = Transform::from_rotation(Quat::from_rotation_y(std::f32::consts::PI));
    let mut stack: Vec<(Handle<GltfNode>, Transform, bool)> = root_nodes(gltf)
        .into_iter()
        .map(|node| (node, turn, false))
        .collect();
    // a node can be reached more than once only in a malformed model; this bounds the walk
    let mut budget = gltf.nodes.len() * 4 + 16;
    while let Some((handle, parent, parent_hidden)) = stack.pop() {
        if budget == 0 {
            break;
        }
        budget -= 1;
        let Some(node) = nodes.get(&handle) else {
            continue;
        };
        let name = node.name.to_ascii_lowercase();
        let hidden = parent_hidden || name.contains("_collider") || name.contains("_trigger");
        let at = parent.mul_transform(node.transform);
        for child in &node.children {
            stack.push((child.clone(), at, hidden));
        }
        if hidden {
            continue;
        }
        let Some(gltf_mesh) = node.mesh.as_ref().and_then(|m| gltf_meshes.get(m)) else {
            continue;
        };
        for primitive in &gltf_mesh.primitives {
            let mesh = match converted_meshes.get(&primitive.mesh.id()) {
                Some(mesh) => mesh.clone(),
                None => {
                    let Some(source) = meshes.get(&primitive.mesh) else {
                        continue;
                    };
                    if source.count_vertices() == 0 {
                        continue;
                    }
                    let mut copy = source.clone();
                    copy.asset_usage = RenderAssetUsages::default();
                    copy.remove_attribute(Mesh::ATTRIBUTE_JOINT_INDEX);
                    copy.remove_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT);
                    let mesh = meshes.add(copy);
                    converted_meshes.insert(primitive.mesh.id(), mesh.clone());
                    mesh
                }
            };
            let base = primitive
                .material
                .as_ref()
                .and_then(|m| base_materials.get(m).map(|base| (m.id(), base)));
            let unlit = base.is_some_and(|(_, base)| base.unlit);
            let material = match base {
                Some((id, base)) => converted_materials
                    .entry(id)
                    .or_insert_with(|| {
                        materials.add(gltf_scene_material(base, SceneBound::new_unbounded()))
                    })
                    .clone(),
                None => materials.add(gltf_scene_material(
                    &StandardMaterial::default(),
                    SceneBound::new_unbounded(),
                )),
            };
            parts.push(Part {
                mesh,
                material,
                unlit,
                transform: at,
            });
        }
    }
    parts
}

/// Sets whose model finished loading get their template and their copies; a model that cannot
/// load leaves its set empty, and `state` says why.
#[allow(clippy::too_many_arguments)]
fn realize_sets(
    mut sets: ResMut<InstanceSets>,
    mut templates: ResMut<Templates>,
    mut commands: Commands,
    ipfas: IpfsAssetServer,
    gltfs: Res<Assets<Gltf>>,
    nodes: Res<Assets<GltfNode>>,
    gltf_meshes: Res<Assets<GltfMesh>>,
    mut meshes: ResMut<Assets<Mesh>>,
    base_materials: Res<Assets<StandardMaterial>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
) {
    for (id, set) in sets.0.iter_mut() {
        if set.state != SetState::Loading {
            continue;
        }
        let gltf_id = set.gltf.id();
        if let Some(parts) = templates.0.get(&gltf_id).cloned() {
            for (&key, &t) in &set.copies {
                let entity = spawn_copy(&mut commands, set.root, t, &parts);
                set.spawned.insert(key, entity);
            }
            set.state = SetState::Ready;
            continue;
        }
        if let LoadState::Failed(e) = ipfas.load_state(gltf_id) {
            warn!("editor instances {id}: {} did not load: {e}", set.path);
            set.state = SetState::Failed(e.to_string());
            continue;
        }
        let settled = matches!(
            ipfas
                .asset_server()
                .get_recursive_dependency_load_state(gltf_id),
            Some(RecursiveDependencyLoadState::Loaded | RecursiveDependencyLoadState::Failed(_))
        );
        let Some(gltf) = gltfs.get(gltf_id).filter(|_| settled) else {
            continue;
        };
        let parts = Arc::new(build_template(
            gltf,
            &nodes,
            &gltf_meshes,
            &mut meshes,
            &base_materials,
            &mut materials,
        ));
        templates.0.insert(gltf_id, parts);
        // the copies spawn next frame, from the template just kept
    }
    // a template no set draws any more is let go, with its meshes and materials
    templates
        .0
        .retain(|gltf, _| sets.0.values().any(|set| set.gltf.id() == *gltf));
}

/// A set whose scene went (and took it along) is forgotten. Only a despawn says so, as for
/// `/editor_mesh`: a root spawned this frame is not in the world until its commands apply.
fn forget_despawned(trigger: Trigger<OnRemove, InstanceSetRoot>, mut sets: ResMut<InstanceSets>) {
    let root = trigger.target();
    sets.0.retain(|_, set| set.root != root);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy_bytes(key: u32, x: f32) -> Vec<u8> {
        let mut b = key.to_le_bytes().to_vec();
        for v in [x, 2.0, 3.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0f32] {
            b.extend(v.to_le_bytes());
        }
        b
    }

    fn put_bytes(path: &str, copies: &[(u32, f32)]) -> Vec<u8> {
        let mut b = vec![EDITOR_INSTANCES_VERSION, OP_PUT];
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
        assert_eq!(put.copies[0].translation, [1.5, 2.0, 3.0]);
        assert_eq!(put.copies[1].rotation, [0.0, 0.0, 0.0, 1.0]);
        assert_eq!(put.copies[1].scale, [1.0, 1.0, 1.0]);
    }

    #[test]
    fn decodes_a_patch() {
        let mut b = vec![EDITOR_INSTANCES_VERSION, OP_PATCH, 0, 0];
        b.extend(1u32.to_le_bytes());
        b.extend(2u32.to_le_bytes());
        b.extend(copy_bytes(3, 4.0));
        b.extend(5u32.to_le_bytes());
        b.extend(6u32.to_le_bytes());
        let patch = decode_patch(&b).unwrap();
        assert_eq!(patch.set.len(), 1);
        assert_eq!(patch.set[0].translation[0], 4.0);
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

    #[test]
    fn a_copy_turns_into_bevy_space_as_an_entity_does() {
        let t = copy_transform(&Copy {
            key: 0,
            translation: [1.0, 2.0, 3.0],
            rotation: [0.0, 0.0, 0.0, 1.0],
            scale: [2.0, 2.0, 2.0],
        });
        assert_eq!(
            t.translation,
            DclTranslation([1.0, 2.0, 3.0]).to_bevy_translation()
        );
        assert_eq!(t.scale, Vec3::splat(2.0));
        let zero = copy_transform(&Copy {
            key: 0,
            translation: [0.0; 3],
            rotation: [0.0; 4],
            scale: [1.0; 3],
        });
        assert_eq!(
            zero.rotation,
            Quat::IDENTITY,
            "a zero rotation stays usable"
        );
    }

    #[test]
    fn ids_are_checked() {
        assert!(valid_id("scatter:1,2:pine"));
        assert!(!valid_id(""));
        assert!(!valid_id("a b"));
        assert!(!valid_id(&"a".repeat(MAX_ID_LEN + 1)));
    }

    #[test]
    fn a_set_is_forgotten_once_its_root_is_despawned() {
        let mut app = App::new();
        app.init_resource::<InstanceSets>();
        app.add_observer(forget_despawned);
        let world = app.world_mut();
        let scene = world.spawn_empty().id();
        let root = world.spawn((InstanceSetRoot, ChildOf(scene))).id();
        world.resource_mut::<InstanceSets>().0.insert(
            "a".into(),
            Set {
                root,
                scene_hash: String::new(),
                path: "a.glb".into(),
                gltf: Handle::default(),
                state: SetState::Loading,
                copies: HashMap::new(),
                spawned: HashMap::new(),
            },
        );
        world.entity_mut(scene).despawn();
        assert!(app.world().resource::<InstanceSets>().0.is_empty());
    }
}
