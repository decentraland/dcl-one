//! `/editor_mesh`: meshes an editor tool draws in the inspected scene while it works (a terrain
//! brush's live ground, a level editor's box), handed over as raw arrays.
//!
//! An editor mesh is a plain Bevy entity under the scene's root, so it follows the scene's
//! origin and goes when the scene goes. It is not a scene entity: the scene's CRDT store never
//! holds it, so it is never saved, it carries no collider, so neither the player nor a scene
//! raycast meets it, and `Pickable::IGNORE` keeps it out of pointer picking.
//!
//! The command is registered for preview and editor runs only. Its payload is base64 of the
//! little-endian binary layout below; `/editor_mesh version` answers `editor_mesh 1`, and an
//! engine without the command answers an unknown-command error, which an editor takes as "not
//! supported".
//!
//! `put` payload (version 1):
//!
//! | offset | type | |
//! |---|---|---|
//! | 0 | u8 | version, 1 |
//! | 1 | u8 | op, 1 |
//! | 2 | u8 | flags: 1 normals, 2 colours, 4 uvs, 8 lit |
//! | 3 | u8 | parts, 1..=16 |
//! | 4 | u32 | vertices |
//! | 8 | f32 × 10 | transform in scene space: translation, rotation (x, y, z, w), scale |
//! | 48 | f32 × 4 | linear RGBA multiplied with every part |
//! | 64 | f32 × 3n | positions, scene space (+z north) |
//! | | f32 × 3n | normals, when flagged |
//! | | f32 × 4n | linear RGBA per vertex, when flagged |
//! | | f32 × 2n | texture coordinates, when flagged |
//!
//! then each part: u32 index count, u8 flags (1 double-sided, 2 colour), u8 0, u16 texture path
//! length, f32 roughness, when flagged f32 × 4 linear RGBA multiplied with the mesh's, the path's
//! UTF-8 bytes padded to 4, and u32 indices. A texture path is a file of the scene, drawn
//! repeating. A part's colour is its material's, as a glTF material's base colour factor: a
//! baked model and the live mesh drawn before it then look the same.
//!
//! `patch` payload: u8 version, u8 op 2, u8 attributes (1 positions, 2 normals, 4 colours,
//! 8 uvs), u8 0, u32 first vertex, u32 vertex count, then each flagged attribute's values for
//! those vertices, in that order. The mesh keeps its triangles.

use base64::{prelude::BASE64_STANDARD, Engine};
use bevy::{
    asset::RenderAssetUsages,
    gltf::GltfImageSettings,
    image::{ImageAddressMode, ImageFilterMode, ImageSamplerDescriptor},
    picking::Pickable,
    platform::collections::HashMap,
    prelude::*,
    render::mesh::{Indices, PrimitiveTopology, VertexAttributeValues},
};
use bevy_console::ConsoleCommand;
use console::DoAddConsoleCommand;
use dcl_component::transform_and_parent::{DclQuat, DclTranslation};
use ipfs::IpfsAssetServer;
use scene_material::{SceneMaterial, SceneMaterialExt};

use crate::active_scene::SceneResolver;

pub const EDITOR_MESH_VERSION: u8 = 1;
/// The largest decoded payload one command carries.
pub const MAX_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_VERTICES: u32 = 131_072;
pub const MAX_PARTS: u8 = 16;
/// Meshes held at once, over every id.
pub const MAX_MESHES: usize = 512;
const MAX_ID_LEN: usize = 128;

const OP_PUT: u8 = 1;
const OP_PATCH: u8 = 2;
const HAS_NORMALS: u8 = 1;
const HAS_COLORS: u8 = 2;
const HAS_UVS: u8 = 4;
const LIT: u8 = 8;
const DOUBLE_SIDED: u8 = 1;
const PART_COLOR: u8 = 2;

pub struct EditorMeshPlugin;

impl Plugin for EditorMeshPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<EditorMeshes>();
        app.add_preview_console_command::<EditorMeshCommand, _>(editor_mesh_cmd);
        app.add_observer(forget_despawned);
    }
}

/// Draw, change or remove an editor tool's mesh
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/editor_mesh")]
struct EditorMeshCommand {
    /// version | put | patch | remove | clear
    op: String,
    /// The tool's id for the mesh
    id: Option<String>,
    /// Base64 of the binary payload (put, patch)
    payload: Option<String>,
}

struct Held {
    root: Entity,
    vertices: u32,
    /// One mesh per part, each with every vertex.
    meshes: Vec<Handle<Mesh>>,
}

#[derive(Resource, Default)]
struct EditorMeshes(HashMap<String, Held>);

/// The root of an editor mesh, which its entry is forgotten with.
#[derive(Component)]
struct EditorMeshRoot;

#[derive(Debug, Clone, PartialEq)]
pub struct MeshPart {
    pub indices: Vec<u32>,
    pub double_sided: bool,
    pub roughness: f32,
    /// Linear RGBA multiplied with the mesh's colour.
    pub color: [f32; 4],
    pub texture: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MeshPut {
    pub lit: bool,
    pub vertices: u32,
    pub translation: [f32; 3],
    pub rotation: [f32; 4],
    pub scale: [f32; 3],
    pub color: [f32; 4],
    pub positions: Vec<f32>,
    pub normals: Option<Vec<f32>>,
    pub colors: Option<Vec<f32>>,
    pub uvs: Option<Vec<f32>>,
    pub parts: Vec<MeshPart>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MeshPatch {
    pub start: u32,
    pub count: u32,
    pub positions: Option<Vec<f32>>,
    pub normals: Option<Vec<f32>>,
    pub colors: Option<Vec<f32>>,
    pub uvs: Option<Vec<f32>>,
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
    fn f32s(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let bytes = self.take(n.checked_mul(4).ok_or("payload too long")?)?;
        let values: Vec<f32> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| f32::from_le_bytes(*b))
            .collect();
        if values.iter().any(|v| !v.is_finite()) {
            return Err("a value is not a finite number".into());
        }
        Ok(values)
    }
    fn u32s(&mut self, n: usize) -> Result<Vec<u32>, String> {
        let bytes = self.take(n.checked_mul(4).ok_or("payload too long")?)?;
        Ok(bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| u32::from_le_bytes(*b))
            .collect())
    }
    fn header(&mut self, op: u8) -> Result<(), String> {
        let version = self.u8()?;
        if version != EDITOR_MESH_VERSION {
            return Err(format!(
                "payload version {version}, this engine reads {EDITOR_MESH_VERSION}"
            ));
        }
        let found = self.u8()?;
        if found != op {
            return Err(format!("payload op {found}, expected {op}"));
        }
        Ok(())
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

pub fn decode_put(bytes: &[u8]) -> Result<MeshPut, String> {
    let mut r = Reader { bytes, at: 0 };
    r.header(OP_PUT)?;
    let flags = r.u8()?;
    let part_count = r.u8()?;
    if part_count == 0 || part_count > MAX_PARTS {
        return Err(format!("{part_count} parts; 1 to {MAX_PARTS} allowed"));
    }
    let vertices = r.u32()?;
    if vertices > MAX_VERTICES {
        return Err(format!("{vertices} vertices; at most {MAX_VERTICES}"));
    }
    let transform = r.f32s(10)?;
    let color = r.f32s(4)?;
    let n = vertices as usize;
    let positions = r.f32s(n * 3)?;
    let normals = (flags & HAS_NORMALS != 0)
        .then(|| r.f32s(n * 3))
        .transpose()?;
    let colors = (flags & HAS_COLORS != 0)
        .then(|| r.f32s(n * 4))
        .transpose()?;
    let uvs = (flags & HAS_UVS != 0).then(|| r.f32s(n * 2)).transpose()?;
    let mut parts = Vec::with_capacity(part_count as usize);
    for _ in 0..part_count {
        let index_count = r.u32()? as usize;
        if !index_count.is_multiple_of(3) {
            return Err(format!("{index_count} indices is not whole triangles"));
        }
        let part_flags = r.u8()?;
        r.u8()?;
        let texture_len = r.u16()? as usize;
        let roughness = r.f32s(1)?[0];
        let color = if part_flags & PART_COLOR != 0 {
            let c = r.f32s(4)?;
            [c[0], c[1], c[2], c[3]]
        } else {
            [1.0; 4]
        };
        let texture_bytes = r.take(texture_len)?;
        r.take((4 - texture_len % 4) % 4)?;
        let texture = if texture_len == 0 {
            None
        } else {
            Some(
                std::str::from_utf8(texture_bytes)
                    .map_err(|_| "a texture path is not UTF-8")?
                    .to_owned(),
            )
        };
        let indices = r.u32s(index_count)?;
        if let Some(bad) = indices.iter().find(|&&i| i >= vertices) {
            return Err(format!("index {bad} past the {vertices} vertices"));
        }
        parts.push(MeshPart {
            indices,
            double_sided: part_flags & DOUBLE_SIDED != 0,
            roughness: roughness.clamp(0.0, 1.0),
            color,
            texture,
        });
    }
    r.done()?;
    Ok(MeshPut {
        lit: flags & LIT != 0,
        vertices,
        translation: [transform[0], transform[1], transform[2]],
        rotation: [transform[3], transform[4], transform[5], transform[6]],
        scale: [transform[7], transform[8], transform[9]],
        color: [color[0], color[1], color[2], color[3]],
        positions,
        normals,
        colors,
        uvs,
        parts,
    })
}

pub fn decode_patch(bytes: &[u8]) -> Result<MeshPatch, String> {
    let mut r = Reader { bytes, at: 0 };
    r.header(OP_PATCH)?;
    let attributes = r.u8()?;
    r.u8()?;
    let start = r.u32()?;
    let count = r.u32()?;
    if count > MAX_VERTICES {
        return Err(format!("{count} vertices; at most {MAX_VERTICES}"));
    }
    let n = count as usize;
    let positions = (attributes & 1 != 0).then(|| r.f32s(n * 3)).transpose()?;
    let normals = (attributes & 2 != 0).then(|| r.f32s(n * 3)).transpose()?;
    let colors = (attributes & 4 != 0).then(|| r.f32s(n * 4)).transpose()?;
    let uvs = (attributes & 8 != 0).then(|| r.f32s(n * 2)).transpose()?;
    r.done()?;
    Ok(MeshPatch {
        start,
        count,
        positions,
        normals,
        colors,
        uvs,
    })
}

/// Scene space is left-handed (+z north); Bevy's is right-handed (+z south).
fn to_bevy_vec3s(values: &[f32]) -> Vec<[f32; 3]> {
    values
        .as_chunks::<3>()
        .0
        .iter()
        .map(|v| {
            DclTranslation([v[0], v[1], v[2]])
                .to_bevy_translation()
                .to_array()
        })
        .collect()
}

fn vec4s(values: &[f32]) -> Vec<[f32; 4]> {
    values.as_chunks::<4>().0.to_vec()
}

fn vec2s(values: &[f32]) -> Vec<[f32; 2]> {
    values.as_chunks::<2>().0.to_vec()
}

/// A part's mesh: every vertex, the part's triangles turned to face the same way after the
/// mirror into Bevy's space.
pub fn part_mesh(put: &MeshPut, part: &MeshPart) -> Mesh {
    let n = put.vertices as usize;
    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::default(),
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, to_bevy_vec3s(&put.positions));
    match &put.normals {
        Some(normals) => mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, to_bevy_vec3s(normals)),
        None => mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, vec![[0.0, 1.0, 0.0]; n]),
    }
    if let Some(colors) = &put.colors {
        mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, vec4s(colors));
    }
    match &put.uvs {
        Some(uvs) => mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, vec2s(uvs)),
        None => mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, vec![[0.0, 0.0]; n]),
    }
    let mut indices = part.indices.clone();
    for triangle in indices.as_chunks_mut::<3>().0 {
        triangle.swap(1, 2);
    }
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

/// Write a patch's values into a mesh made by `part_mesh`.
pub fn apply_patch(mesh: &mut Mesh, patch: &MeshPatch) -> Result<(), String> {
    let start = patch.start as usize;
    let end = start + patch.count as usize;
    let vertices = mesh.count_vertices();
    if end > vertices {
        return Err(format!(
            "vertices {start}..{end} past the mesh's {vertices}"
        ));
    }
    if let Some(values) = &patch.positions {
        write_vec3s(mesh, Mesh::ATTRIBUTE_POSITION, start, to_bevy_vec3s(values));
    }
    if let Some(values) = &patch.normals {
        write_vec3s(mesh, Mesh::ATTRIBUTE_NORMAL, start, to_bevy_vec3s(values));
    }
    if let Some(values) = &patch.colors {
        match mesh.attribute_mut(Mesh::ATTRIBUTE_COLOR) {
            Some(VertexAttributeValues::Float32x4(colors)) => {
                colors[start..end].copy_from_slice(&vec4s(values));
            }
            _ => return Err("the mesh has no vertex colours to patch".into()),
        }
    }
    if let Some(values) = &patch.uvs {
        if let Some(VertexAttributeValues::Float32x2(uvs)) =
            mesh.attribute_mut(Mesh::ATTRIBUTE_UV_0)
        {
            uvs[start..end].copy_from_slice(&vec2s(values));
        }
    }
    Ok(())
}

fn write_vec3s(
    mesh: &mut Mesh,
    attribute: bevy::render::mesh::MeshVertexAttribute,
    start: usize,
    values: Vec<[f32; 3]>,
) {
    if let Some(VertexAttributeValues::Float32x3(target)) = mesh.attribute_mut(attribute) {
        target[start..start + values.len()].copy_from_slice(&values);
    }
}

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

#[allow(clippy::too_many_arguments)]
fn editor_mesh_cmd(
    mut input: ConsoleCommand<EditorMeshCommand>,
    resolver: SceneResolver,
    mut held: ResMut<EditorMeshes>,
    mut commands: Commands,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
    ipfas: IpfsAssetServer,
) {
    while let Some(Ok(cmd)) = input.take() {
        let reply = match cmd.op.as_str() {
            "version" => Ok(format!("editor_mesh {EDITOR_MESH_VERSION}")),
            "clear" => {
                for (_, mesh) in held.0.drain() {
                    if let Ok(mut root) = commands.get_entity(mesh.root) {
                        root.despawn();
                    }
                }
                Ok("cleared".to_owned())
            }
            op @ ("put" | "patch" | "remove") => match cmd.id.as_deref() {
                Some(id) if valid_id(id) => match op {
                    "remove" => {
                        if let Some(mesh) = held.0.remove(id) {
                            if let Ok(mut root) = commands.get_entity(mesh.root) {
                                root.despawn();
                            }
                        }
                        Ok(format!("removed {id}"))
                    }
                    "put" => decode_payload(cmd.payload.as_deref())
                        .and_then(|bytes| decode_put(&bytes))
                        .and_then(|put| {
                            if !held.0.contains_key(id) && held.0.len() >= MAX_MESHES {
                                return Err(format!("{MAX_MESHES} editor meshes already"));
                            }
                            let (scene, context) = resolver.resolve()?;
                            if let Some(old) = held.0.remove(id) {
                                if let Ok(mut root) = commands.get_entity(old.root) {
                                    root.despawn();
                                }
                            }
                            let root = spawn_mesh(
                                &mut commands,
                                &mut meshes,
                                &mut materials,
                                &ipfas,
                                &context.hash,
                                scene,
                                &put,
                            );
                            held.0.insert(id.to_owned(), root);
                            Ok(format!("put {id}"))
                        }),
                    _ => decode_payload(cmd.payload.as_deref())
                        .and_then(|bytes| decode_patch(&bytes))
                        .and_then(|patch| {
                            let target = held.0.get(id).ok_or_else(|| format!("no mesh {id}"))?;
                            if patch.start + patch.count > target.vertices {
                                return Err(format!(
                                    "vertices past the mesh's {}",
                                    target.vertices
                                ));
                            }
                            for handle in &target.meshes {
                                if let Some(mesh) = meshes.get_mut(handle) {
                                    apply_patch(mesh, &patch)?;
                                }
                            }
                            Ok(format!("patched {id}"))
                        }),
                },
                _ => Err(format!(
                    "an id of 1 to {MAX_ID_LEN} letters, digits or :_-.,/ is needed"
                )),
            },
            other => Err(format!(
                "unknown op '{other}': version, put, patch, remove or clear"
            )),
        };
        match reply {
            Ok(text) => input.reply_ok(text),
            Err(e) => input.reply_failed(e),
        }
    }
}

fn spawn_mesh(
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    materials: &mut Assets<SceneMaterial>,
    ipfas: &IpfsAssetServer,
    scene_hash: &str,
    scene: Entity,
    put: &MeshPut,
) -> Held {
    let transform = Transform {
        translation: DclTranslation(put.translation).to_bevy_translation(),
        rotation: {
            let q = DclQuat(put.rotation).to_bevy_quat().normalize();
            if q.is_finite() {
                q
            } else {
                Quat::IDENTITY
            }
        },
        scale: Vec3::from_array(put.scale),
    };
    let root = commands
        .spawn((
            Name::new("editor mesh"),
            EditorMeshRoot,
            transform,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(scene),
        ))
        .id();
    let mut handles = Vec::with_capacity(put.parts.len());
    for part in &put.parts {
        let mesh = meshes.add(part_mesh(put, part));
        let texture = part.texture.as_deref().and_then(|path| {
            ipfas
                .load_image_variant(path, scene_hash, repeating_texture())
                .ok()
        });
        let material = materials.add(SceneMaterial::new_unbounded(StandardMaterial {
            base_color: {
                let [r, g, b, a] = std::array::from_fn(|i| put.color[i] * part.color[i]);
                Color::linear_rgba(r, g, b, a)
            },
            base_color_texture: texture,
            perceptual_roughness: part.roughness,
            metallic: 0.0,
            unlit: !put.lit,
            double_sided: part.double_sided,
            cull_mode: (!part.double_sided).then_some(bevy::render::render_resource::Face::Back),
            ..default()
        }));
        commands.spawn((
            Mesh3d(mesh.clone()),
            MeshMaterial3d(material),
            Transform::IDENTITY,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(root),
        ));
        handles.push(mesh);
    }
    Held {
        root,
        vertices: put.vertices,
        meshes: handles,
    }
}

fn repeating_texture() -> GltfImageSettings {
    GltfImageSettings {
        is_srgb: true,
        sampler: ImageSamplerDescriptor {
            address_mode_u: ImageAddressMode::Repeat,
            address_mode_v: ImageAddressMode::Repeat,
            mag_filter: ImageFilterMode::Linear,
            min_filter: ImageFilterMode::Linear,
            mipmap_filter: ImageFilterMode::Linear,
            ..default()
        },
        asset_usage: RenderAssetUsages::RENDER_WORLD,
    }
}

/// A mesh whose scene went (and took it along) is forgotten. Only a despawn says so: a root the
/// command spawned this frame is not in the world until its commands apply, and forgetting it
/// then left a mesh that no remove or clear could reach.
fn forget_despawned(trigger: Trigger<OnRemove, EditorMeshRoot>, mut held: ResMut<EditorMeshes>) {
    let root = trigger.target();
    held.0.retain(|_, mesh| mesh.root != root);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put_bytes(vertices: u32, indices: &[u32], texture: &str) -> Vec<u8> {
        put_bytes_with(vertices, indices, texture, None)
    }

    fn put_bytes_with(
        vertices: u32,
        indices: &[u32],
        texture: &str,
        part_color: Option<[f32; 4]>,
    ) -> Vec<u8> {
        let mut b = vec![EDITOR_MESH_VERSION, OP_PUT, HAS_NORMALS | LIT, 1];
        b.extend(vertices.to_le_bytes());
        for v in [
            1.0f32, 2.0, 3.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0,
        ] {
            b.extend(v.to_le_bytes());
        }
        for i in 0..vertices {
            for v in [i as f32, 0.0, i as f32 * 2.0] {
                b.extend(v.to_le_bytes());
            }
        }
        for _ in 0..vertices {
            for v in [0.0f32, 1.0, 0.0] {
                b.extend(v.to_le_bytes());
            }
        }
        b.extend((indices.len() as u32).to_le_bytes());
        let flags = DOUBLE_SIDED | if part_color.is_some() { PART_COLOR } else { 0 };
        b.extend([flags, 0]);
        b.extend((texture.len() as u16).to_le_bytes());
        b.extend(0.5f32.to_le_bytes());
        for v in part_color.into_iter().flatten() {
            b.extend(v.to_le_bytes());
        }
        b.extend(texture.as_bytes());
        b.extend(vec![0; (4 - texture.len() % 4) % 4]);
        for i in indices {
            b.extend(i.to_le_bytes());
        }
        b
    }

    fn held(root: Entity) -> Held {
        Held {
            root,
            vertices: 0,
            meshes: Vec::new(),
        }
    }

    #[test]
    fn a_mesh_is_forgotten_only_once_its_root_is_despawned() {
        let mut app = App::new();
        app.init_resource::<EditorMeshes>();
        app.add_observer(forget_despawned);
        let world = app.world_mut();
        let scene = world.spawn_empty().id();
        let old = world.spawn((EditorMeshRoot, ChildOf(scene))).id();
        let new = world.spawn((EditorMeshRoot, ChildOf(scene))).id();
        let other = world.spawn((EditorMeshRoot, ChildOf(scene))).id();
        // a root reserved by a command that has not applied yet
        let pending = world.entities().reserve_entity();
        let mut meshes = world.resource_mut::<EditorMeshes>();
        meshes.0.insert("a".into(), held(new));
        meshes.0.insert("b".into(), held(other));
        meshes.0.insert("c".into(), held(pending));
        app.update();
        let world = app.world_mut();
        assert_eq!(world.resource::<EditorMeshes>().0.len(), 3);

        // "a" was put again: its old root going leaves the new one held
        world.entity_mut(old).despawn();
        assert!(world.resource::<EditorMeshes>().0.contains_key("a"));

        world.entity_mut(scene).despawn();
        let meshes = &world.resource::<EditorMeshes>().0;
        assert_eq!(meshes.keys().collect::<Vec<_>>(), vec!["c"]);
    }

    #[test]
    fn decodes_a_put() {
        let put = decode_put(&put_bytes(3, &[0, 1, 2], "tex/a.png")).unwrap();
        assert_eq!(put.vertices, 3);
        assert!(put.lit);
        assert_eq!(put.translation, [1.0, 2.0, 3.0]);
        assert_eq!(put.positions[6..9], [2.0, 0.0, 4.0]);
        assert!(put.colors.is_none());
        assert_eq!(put.parts[0].texture.as_deref(), Some("tex/a.png"));
        assert!(put.parts[0].double_sided);
        assert_eq!(put.parts[0].indices, vec![0, 1, 2]);
    }

    #[test]
    fn a_part_carries_its_colour() {
        let plain = decode_put(&put_bytes(3, &[0, 1, 2], "t.png")).unwrap();
        assert_eq!(plain.parts[0].color, [1.0; 4]);
        let tinted = decode_put(&put_bytes_with(
            3,
            &[0, 1, 2],
            "t.png",
            Some([0.55, 0.5, 0.45, 1.0]),
        ))
        .unwrap();
        assert_eq!(tinted.parts[0].color, [0.55, 0.5, 0.45, 1.0]);
        assert_eq!(tinted.parts[0].texture.as_deref(), Some("t.png"));
        assert_eq!(tinted.parts[0].indices, vec![0, 1, 2]);
    }

    #[test]
    fn refuses_bad_payloads() {
        let good = put_bytes(3, &[0, 1, 2], "");
        assert!(decode_put(&good[..good.len() - 1]).is_err());
        let mut extra = good.clone();
        extra.push(0);
        assert!(decode_put(&extra).is_err());
        assert!(decode_put(&put_bytes(3, &[0, 1, 3], "")).is_err());
        assert!(decode_put(&put_bytes(3, &[0, 1], "")).is_err());
        let mut version = good.clone();
        version[0] = 2;
        assert!(decode_put(&version).unwrap_err().contains("version"));
        let mut too_many = good.clone();
        too_many[4..8].copy_from_slice(&(MAX_VERTICES + 1).to_le_bytes());
        assert!(decode_put(&too_many).is_err());
        let mut nan = good;
        nan[64..68].copy_from_slice(&f32::NAN.to_le_bytes());
        assert!(decode_put(&nan).is_err());
    }

    #[test]
    fn mirrors_into_bevy_space_and_keeps_facing() {
        let put = decode_put(&put_bytes(3, &[0, 1, 2], "")).unwrap();
        let mesh = part_mesh(&put, &put.parts[0]);
        let Some(VertexAttributeValues::Float32x3(positions)) =
            mesh.attribute(Mesh::ATTRIBUTE_POSITION)
        else {
            panic!("positions")
        };
        assert_eq!(positions[2], [2.0, 0.0, -4.0]);
        let Some(Indices::U32(indices)) = mesh.indices() else {
            panic!("indices")
        };
        assert_eq!(indices, &vec![0, 2, 1]);
    }

    #[test]
    fn patches_a_vertex_range() {
        let put = decode_put(&put_bytes(3, &[0, 1, 2], "")).unwrap();
        let mut mesh = part_mesh(&put, &put.parts[0]);
        let mut b = vec![EDITOR_MESH_VERSION, OP_PATCH, 1, 0];
        b.extend(1u32.to_le_bytes());
        b.extend(1u32.to_le_bytes());
        for v in [5.0f32, 6.0, 7.0] {
            b.extend(v.to_le_bytes());
        }
        let patch = decode_patch(&b).unwrap();
        apply_patch(&mut mesh, &patch).unwrap();
        let Some(VertexAttributeValues::Float32x3(positions)) =
            mesh.attribute(Mesh::ATTRIBUTE_POSITION)
        else {
            panic!("positions")
        };
        assert_eq!(positions[1], [5.0, 6.0, -7.0]);
        let past = MeshPatch {
            start: 2,
            count: 2,
            ..patch
        };
        assert!(apply_patch(&mut mesh, &past).is_err());
    }

    #[test]
    fn ids_are_plain() {
        assert!(valid_id("terrain:3,4"));
        assert!(!valid_id(""));
        assert!(!valid_id("a b"));
        assert!(!valid_id(&"x".repeat(MAX_ID_LEN + 1)));
    }
}
