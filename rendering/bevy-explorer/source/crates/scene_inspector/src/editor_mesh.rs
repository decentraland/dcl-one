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
//! supported". `put <id> <payload>` draws the id's mesh, replacing the one it held, and answers
//! `put <id>`; `remove <id>` and `clear` take meshes away.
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
//! The meshes held at once keep at most `MAX_STORED_VERTICES` vertices and
//! `MAX_STORED_INDICES` indices between them, counting each part's own: a part keeps only the
//! vertices its triangles use. A put past either is refused, and the mesh the id held before
//! stays.

use bevy::{
    asset::RenderAssetUsages,
    picking::Pickable,
    platform::collections::HashMap,
    prelude::*,
    render::mesh::{Indices, PrimitiveTopology},
};
use bevy_console::ConsoleCommand;
use console::DoAddConsoleCommand;
use dcl_component::{
    proto_components::common::{TextureFilterMode, TextureWrapMode},
    transform_and_parent::DclTranslation,
};
use ipfs::IpfsAssetServer;
use scene_material::{SceneMaterial, SceneMaterialExt};
use scene_runner::update_world::material::texture_image_settings;

use crate::{
    active_scene::SceneResolver,
    editor_wire::{
        decode_payload, forget_despawned, id_needed, valid_id, IndexedRoot, Reader, RootIndex,
    },
};

const EDITOR_MESH_VERSION: u8 = 1;
const MAX_VERTICES: u32 = 131_072;
const MAX_PARTS: u8 = 16;
/// Meshes held at once, over every id.
const MAX_MESHES: usize = 512;
/// Vertices the held meshes keep between them, each part's counted.
const MAX_STORED_VERTICES: u64 = 2_097_152;
/// Indices the held meshes keep between them: three a triangle.
const MAX_STORED_INDICES: u64 = 3 * MAX_STORED_VERTICES;

const OP_PUT: u8 = 1;
const HAS_NORMALS: u8 = 1;
const HAS_COLORS: u8 = 2;
const HAS_UVS: u8 = 4;
const LIT: u8 = 8;
const DOUBLE_SIDED: u8 = 1;
const PART_COLOR: u8 = 2;

pub(crate) struct EditorMeshPlugin;

impl Plugin for EditorMeshPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<RootIndex<EditorMeshRoot>>();
        app.add_preview_console_command::<EditorMeshCommand, _>(editor_mesh_cmd);
        app.add_observer(forget_despawned::<EditorMeshRoot>);
    }
}

/// Draw or remove an editor tool's mesh
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/editor_mesh")]
struct EditorMeshCommand {
    /// version | put | remove | clear
    op: String,
    /// The tool's id for the mesh
    id: Option<String>,
    /// Base64 of the binary payload (put)
    payload: Option<String>,
}

/// What a mesh's parts keep between them.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Stored {
    vertices: u64,
    indices: u64,
}

impl std::ops::Add for Stored {
    type Output = Stored;

    fn add(self, other: Stored) -> Stored {
        Stored {
            vertices: self.vertices + other.vertices,
            indices: self.indices + other.indices,
        }
    }
}

impl std::iter::Sum for Stored {
    fn sum<I: Iterator<Item = Stored>>(iter: I) -> Stored {
        iter.fold(Stored::default(), |a, b| a + b)
    }
}

impl Stored {
    /// Refuses `self` beside `others` past the budget.
    fn within_budget(self, others: Stored) -> Result<(), String> {
        let all = self + others;
        if all.vertices > MAX_STORED_VERTICES {
            return Err(format!(
                "{} vertices with the {} held is over {MAX_STORED_VERTICES}",
                self.vertices, others.vertices
            ));
        }
        if all.indices > MAX_STORED_INDICES {
            return Err(format!(
                "{} indices with the {} held is over {MAX_STORED_INDICES}",
                self.indices, others.indices
            ));
        }
        Ok(())
    }
}

/// The root of an editor mesh: its id and what its parts keep.
#[derive(Component)]
pub(crate) struct EditorMeshRoot {
    id: String,
    stored: Stored,
}

impl IndexedRoot for EditorMeshRoot {
    fn id(&self) -> &str {
        &self.id
    }
}

#[derive(Debug, Clone, PartialEq)]
struct MeshPart {
    indices: Vec<u32>,
    double_sided: bool,
    roughness: f32,
    /// Linear RGBA multiplied with the mesh's colour.
    color: [f32; 4],
    texture: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct MeshPut {
    lit: bool,
    vertices: u32,
    transform: Transform,
    color: [f32; 4],
    positions: Vec<f32>,
    normals: Option<Vec<f32>>,
    colors: Option<Vec<f32>>,
    uvs: Option<Vec<f32>>,
    parts: Vec<MeshPart>,
}

fn decode_put(bytes: &[u8]) -> Result<MeshPut, String> {
    let mut r = Reader::new(bytes);
    r.header(EDITOR_MESH_VERSION, OP_PUT)?;
    let flags = r.u8()?;
    let part_count = r.u8()?;
    if part_count == 0 || part_count > MAX_PARTS {
        return Err(format!("{part_count} parts; 1 to {MAX_PARTS} allowed"));
    }
    let vertices = r.u32()?;
    if vertices > MAX_VERTICES {
        return Err(format!("{vertices} vertices; at most {MAX_VERTICES}"));
    }
    let transform = r.transform()?;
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
        let texture = match texture_len {
            0 => None,
            _ => Some(
                std::str::from_utf8(r.take(texture_len)?)
                    .map_err(|_| "a texture path is not UTF-8")?
                    .to_owned(),
            ),
        };
        r.take((4 - texture_len % 4) % 4)?;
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
        transform,
        color: [color[0], color[1], color[2], color[3]],
        positions,
        normals,
        colors,
        uvs,
        parts,
    })
}

/// The vertices a part's triangles use, each once, in the order first used, and its indices
/// into that list.
fn used_vertices(part: &MeshPart, vertices: u32) -> (Vec<usize>, Vec<u32>) {
    let mut slot = vec![u32::MAX; vertices as usize];
    let mut used = Vec::new();
    let indices = part
        .indices
        .iter()
        .map(|&i| {
            let at = &mut slot[i as usize];
            if *at == u32::MAX {
                *at = used.len() as u32;
                used.push(i as usize);
            }
            *at
        })
        .collect();
    (used, indices)
}

/// What a put's parts keep between them.
fn stored(put: &MeshPut) -> Stored {
    put.parts
        .iter()
        .map(|part| Stored {
            vertices: used_vertices(part, put.vertices).0.len() as u64,
            indices: part.indices.len() as u64,
        })
        .sum()
}

/// The `N` values of each of `used`'s vertices.
fn gather<const N: usize>(values: &[f32], used: &[usize]) -> Vec<[f32; N]> {
    let all = values.as_chunks::<N>().0;
    used.iter().map(|&v| all[v]).collect()
}

/// Scene space is left-handed (+z north); Bevy's is right-handed (+z south).
fn to_bevy(values: Vec<[f32; 3]>) -> Vec<[f32; 3]> {
    values
        .into_iter()
        .map(|v| DclTranslation(v).to_bevy_translation().to_array())
        .collect()
}

/// A part's mesh: the vertices its triangles use, the triangles turned to face the same way
/// after the mirror into Bevy's space. Only the render world keeps it.
fn part_mesh(put: &MeshPut, part: &MeshPart) -> Mesh {
    let (used, mut indices) = used_vertices(part, put.vertices);
    let n = used.len();
    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    );
    mesh.insert_attribute(
        Mesh::ATTRIBUTE_POSITION,
        to_bevy(gather::<3>(&put.positions, &used)),
    );
    match &put.normals {
        Some(normals) => {
            mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, to_bevy(gather::<3>(normals, &used)))
        }
        None => mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, vec![[0.0, 1.0, 0.0]; n]),
    }
    if let Some(colors) = &put.colors {
        mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, gather::<4>(colors, &used));
    }
    match &put.uvs {
        Some(uvs) => mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, gather::<2>(uvs, &used)),
        None => mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, vec![[0.0, 0.0]; n]),
    }
    for triangle in indices.as_chunks_mut::<3>().0 {
        triangle.swap(1, 2);
    }
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

#[allow(clippy::too_many_arguments)]
fn editor_mesh_cmd(
    mut input: ConsoleCommand<EditorMeshCommand>,
    resolver: SceneResolver,
    mut index: ResMut<RootIndex<EditorMeshRoot>>,
    roots: Query<&EditorMeshRoot>,
    mut commands: Commands,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
    ipfas: IpfsAssetServer,
) {
    // what the roots spawned by this run keep, whose components are not in the world yet
    let mut spawned: HashMap<Entity, Stored> = HashMap::new();
    while let Some(Ok(cmd)) = input.take() {
        let reply = match cmd.op.as_str() {
            "version" => Ok(format!("editor_mesh {EDITOR_MESH_VERSION}")),
            "clear" => {
                for (_, root) in index.roots.drain() {
                    commands.entity(root).try_despawn();
                }
                Ok("cleared".to_owned())
            }
            op @ ("put" | "remove") => match cmd.id.as_deref() {
                Some(id) if valid_id(id) => match op {
                    "remove" => {
                        if let Some(root) = index.roots.remove(id) {
                            commands.entity(root).try_despawn();
                        }
                        Ok(format!("removed {id}"))
                    }
                    _ => decode_payload(cmd.payload.as_deref())
                        .and_then(|bytes| decode_put(&bytes))
                        .and_then(|put| {
                            if !index.roots.contains_key(id) && index.roots.len() >= MAX_MESHES {
                                return Err(format!("{MAX_MESHES} editor meshes already"));
                            }
                            let stored = stored(&put);
                            let others: Stored = index
                                .roots
                                .iter()
                                .filter(|(other, _)| other.as_str() != id)
                                .map(|(_, root)| match roots.get(*root) {
                                    Ok(held) => held.stored,
                                    Err(_) => spawned.get(root).copied().unwrap_or_default(),
                                })
                                .sum();
                            stored.within_budget(others)?;
                            let (scene, context) = resolver.resolve()?;
                            let root = spawn_mesh(
                                &mut commands,
                                &mut meshes,
                                &mut materials,
                                &ipfas,
                                &context.hash,
                                scene,
                                EditorMeshRoot {
                                    id: id.to_owned(),
                                    stored,
                                },
                                &put,
                            );
                            spawned.insert(root, stored);
                            if let Some(old) = index.roots.insert(id.to_owned(), root) {
                                commands.entity(old).try_despawn();
                            }
                            Ok(format!("put {id}"))
                        }),
                },
                _ => Err(id_needed()),
            },
            other => Err(format!(
                "unknown op '{other}': version, put, remove or clear"
            )),
        };
        match reply {
            Ok(text) => input.reply_ok(text),
            Err(e) => input.reply_failed(e),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_mesh(
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    materials: &mut Assets<SceneMaterial>,
    ipfas: &IpfsAssetServer,
    scene_hash: &str,
    scene: Entity,
    state: EditorMeshRoot,
    put: &MeshPut,
) -> Entity {
    let root = commands
        .spawn((
            Name::new(format!("editor mesh {}", state.id)),
            state,
            put.transform,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(scene),
        ))
        .id();
    for part in &put.parts {
        let mesh = meshes.add(part_mesh(put, part));
        let texture = part.texture.as_deref().and_then(|path| {
            ipfas
                .load_image_variant(
                    path,
                    scene_hash,
                    texture_image_settings(
                        Some(TextureWrapMode::TwmRepeat as i32),
                        Some(TextureFilterMode::TfmBilinear as i32),
                        true,
                    ),
                )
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
            Mesh3d(mesh),
            MeshMaterial3d(material),
            Transform::IDENTITY,
            Visibility::default(),
            Pickable::IGNORE,
            ChildOf(root),
        ));
    }
    root
}

#[cfg(test)]
mod tests {
    use bevy::render::mesh::VertexAttributeValues;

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

    #[test]
    fn decodes_a_put() {
        let put = decode_put(&put_bytes(3, &[0, 1, 2], "tex/a.png")).unwrap();
        assert_eq!(put.vertices, 3);
        assert!(put.lit);
        assert_eq!(put.transform.translation, Vec3::new(1.0, 2.0, -3.0));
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
        let mut op = good.clone();
        op[1] = 2;
        assert!(decode_put(&op).is_err(), "there is no patch op");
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
    fn a_part_keeps_only_the_vertices_it_uses() {
        let put = decode_put(&put_bytes(6, &[4, 2, 5], "")).unwrap();
        assert_eq!(
            stored(&put),
            Stored {
                vertices: 3,
                indices: 3
            }
        );
        let mesh = part_mesh(&put, &put.parts[0]);
        assert_eq!(mesh.count_vertices(), 3);
        let Some(VertexAttributeValues::Float32x3(positions)) =
            mesh.attribute(Mesh::ATTRIBUTE_POSITION)
        else {
            panic!("positions")
        };
        assert_eq!(positions[0], [4.0, 0.0, -8.0]);
        assert_eq!(positions[1], [2.0, 0.0, -4.0]);
        let Some(Indices::U32(indices)) = mesh.indices() else {
            panic!("indices")
        };
        assert_eq!(indices, &vec![0, 2, 1]);
    }

    #[test]
    fn the_budget_counts_indices_too() {
        let held = Stored {
            vertices: 3,
            indices: MAX_STORED_INDICES - 2,
        };
        let put = Stored {
            vertices: 3,
            indices: 3,
        };
        assert!(put.within_budget(held).is_err());
        assert!(put.within_budget(Stored::default()).is_ok());
        let many_vertices = Stored {
            vertices: MAX_STORED_VERTICES + 1,
            indices: 0,
        };
        assert!(many_vertices.within_budget(Stored::default()).is_err());
    }
}
