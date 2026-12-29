//! WebGPU experiment for a fixed, fully drawn preview crowd.
//! Scan source parts, copy atlas tiles on the render thread, then dispatch
//! bounded batches to the compute pool. Keep the original parts visible
//! until the renderer acknowledges the replacement meshes.

use super::{AvatarProcessed, AvatarSelection, DemoAvatar};
use crate::mask_material::MaskMaterial;
use crate::{
    DynamicSkinnedMeshBounds, MeshTag, SceneMaterial, SkinnedMesh, SkinnedMeshBounds,
    SkinnedMeshInverseBindposes,
};
use anyhow::{ensure, Context, Result};
use bevy::platform::time::Instant;
use bevy::{
    asset::RenderAssetUsages,
    prelude::*,
    render::{
        mesh::{Indices, VertexAttributeValues as Values},
        render_resource::{Extent3d, PrimitiveTopology, TextureDimension, TextureFormat},
        storage::ShaderStorageBuffer,
    },
};
use bevy::{
    render::{
        mesh::RenderMesh,
        render_asset::RenderAssets,
        render_resource::{CommandEncoderDescriptor, Origin3d, TextureUsages},
        renderer::{RenderDevice, RenderQueue},
        texture::GpuImage,
        Render, RenderApp, RenderSet,
    },
    tasks::AsyncComputeTaskPool,
};
use common::{structs::ForeignAvatar, sync::MutexExt};
use scene_material::{SCENE_MATERIAL_FACIAL_FEATURE_MESH_TAG, SCENE_MERGED_AVATAR};
use serde_json::{json, Value};
use std::sync::atomic::Ordering::Relaxed;
use std::{collections::HashMap, sync::OnceLock};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{
            AtomicUsize,
            Ordering::{Acquire, Release},
        },
        Arc, Mutex,
    },
};
// The WGSL face lookup reserves three words for each of these slots.
const MAX_ACTORS: usize = 1000;

#[derive(Default)]
struct Vertices {
    pos: Vec<[f32; 3]>,
    normal: Vec<[f32; 3]>,
    uv: Vec<[f32; 2]>,
    meta: Vec<[f32; 2]>,
    ids: Vec<[u16; 4]>,
    weights: Vec<[f32; 4]>,
}

impl Vertices {
    fn mesh(self) -> Mesh {
        let mut m = Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::RENDER_WORLD,
        );
        m.insert_attribute(Mesh::ATTRIBUTE_POSITION, self.pos);
        m.insert_attribute(Mesh::ATTRIBUTE_NORMAL, self.normal);
        m.insert_attribute(Mesh::ATTRIBUTE_UV_0, self.uv);
        if !self.meta.is_empty() {
            m.insert_attribute(Mesh::ATTRIBUTE_UV_1, self.meta);
        }
        m.insert_attribute(Mesh::ATTRIBUTE_JOINT_INDEX, Values::Uint16x4(self.ids));
        m.insert_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT, self.weights);
        m
    }

    fn append(&mut self, m: &Mesh, offset: usize, material: i32, used: &[usize]) -> Result<u32> {
        let first = self.pos.len() as u32;
        macro_rules! attr {
            ($id:ident,$variant:ident) => {
                match m.attribute(Mesh::$id) {
                    Some(Values::$variant(v)) => v,
                    _ => anyhow::bail!("attribute {}", stringify!($id)),
                }
            };
        }
        let n = m.count_vertices();
        self.pos
            .extend_from_slice(attr!(ATTRIBUTE_POSITION, Float32x3));
        self.normal
            .extend_from_slice(attr!(ATTRIBUTE_NORMAL, Float32x3));
        self.uv.extend_from_slice(attr!(ATTRIBUTE_UV_0, Float32x2));
        self.meta
            .extend(std::iter::repeat_n([material as f32, 0.], n));
        let weights = attr!(ATTRIBUTE_JOINT_WEIGHT, Float32x4);
        self.weights.extend_from_slice(weights);
        let mut lut = [u16::MAX; 256];
        for (k, j) in used.iter().enumerate() {
            *lut.get_mut(*j).context("joint outside palette")? = (offset + k) as u16;
        }
        for (js, ws) in attr!(ATTRIBUTE_JOINT_INDEX, Uint16x4).iter().zip(weights) {
            let mut out = [0; 4];
            for j in 0..4 {
                if ws[j] > 0. {
                    out[j] = *lut
                        .get(js[j] as usize)
                        .context("joint index outside palette")?;
                    ensure!(out[j] != u16::MAX, "missing joint");
                }
            }
            self.ids.push(out);
        }
        Ok(first)
    }
}

type Img = AssetId<Image>;
#[derive(Default)]
struct Packing {
    pending_pages: VecDeque<(Img, Image)>,
    slots: HashMap<Img, i32>,
    sizes: [usize; 4],
    faces: Vec<[u32; 3]>,
    rows: Vec<[f32; 12]>,
    mats: HashMap<(Option<Img>, Option<Img>, [u32; 12]), i32>,
}
const SIDE: [usize; 4] = [256, 512, 1024, 128];
const COLS: [usize; 4] = [12, 16, 8, 64];

impl Packing {
    fn rollback(&mut self, (sizes, rows): ([usize; 4], usize)) {
        if self.sizes != sizes {
            self.slots.retain(|_, id| {
                let id = *id as usize;
                let group = (id / 1024).min(3);
                id - group * 1024 < sizes[group]
            });
            self.sizes = sizes;
        }
        if self.rows.len() != rows {
            self.mats.retain(|_, id| (*id as usize) < rows);
            self.rows.truncate(rows);
        }
    }

    fn texture(&mut self, w: &World, h: Option<&Handle<Image>>) -> Result<i32> {
        let Some(h) = h else { return Ok(-1) };
        if let Some(id) = self.slots.get(&h.id()) {
            return Ok(*id);
        }
        let im = w
            .resource::<Assets<Image>>()
            .get(h)
            .context("missing source image")?;
        let d = &im.texture_descriptor;

        let group = match (d.size.width, d.size.height, d.format) {
            (256, 256, TextureFormat::Bc7RgbaUnormSrgb) => 0,
            (512, 512, TextureFormat::Bc7RgbaUnormSrgb) => 1,
            (1024, 1024, TextureFormat::Bc7RgbaUnormSrgb) => 2,
            (128, 128, TextureFormat::Rgba8UnormSrgb) => 3,
            v => anyhow::bail!("image {v:?}"),
        };
        // The final RGBA sheet owns the remaining IDs and has 64 × 64 slots.
        let capacity = if group == 3 { 4096 } else { 1024 };
        ensure!(self.sizes[group] < capacity, "atlas index overflow");
        let id = (1024 * group + self.sizes[group]) as i32;
        self.sizes[group] += 1;
        self.slots.insert(h.id(), id);
        Ok(id)
    }

    fn material(&mut self, w: &World, e: Entity) -> Result<i32> {
        let (tex, mask, tint, cut, em) = if let Some(h) = w.get::<MeshMaterial3d<MaskMaterial>>(e) {
            let m = w
                .resource::<Assets<MaskMaterial>>()
                .get(&h.0)
                .context("mask missing")?;
            (
                Some(&m.base_texture),
                Some(&m.mask_texture),
                m.mask_data.color.to_array(),
                -1.,
                [0.; 3],
            )
        } else {
            let h = w
                .get::<MeshMaterial3d<SceneMaterial>>(e)
                .context("material component")?;
            let m = &w
                .resource::<Assets<SceneMaterial>>()
                .get(&h.0)
                .context("material missing")?
                .base;
            ensure!(
                matches!(m.alpha_mode, AlphaMode::Opaque | AlphaMode::Mask(_))
                    || w.get::<MeshTag>(e)
                        .is_some_and(|t| t.0 & SCENE_MATERIAL_FACIAL_FEATURE_MESH_TAG != 0),
                "blended clothing"
            );
            ensure!(
                m.normal_map_texture.is_none()
                    && m.emissive_texture.is_none()
                    && m.occlusion_texture.is_none()
                    && m.metallic_roughness_texture.is_none(),
                "additional material maps"
            );
            let em = m.emissive;
            (
                m.base_color_texture.as_ref(),
                None,
                m.base_color.to_linear().to_vec4().to_array(),
                if let AlphaMode::Mask(v) = m.alpha_mode {
                    v
                } else {
                    -1.
                },
                [em.red / 12.5, em.green / 12.5, em.blue / 12.5],
            )
        };
        let mut row = [0f32; 12];
        row[0] = self.texture(w, tex)? as f32;
        row[1] = self.texture(w, mask)? as f32;
        row[2] = cut;
        if let Some(h) = tex {
            let im = w
                .resource::<Assets<Image>>()
                .get(h)
                .context("missing image")?;
            row[3] = match &im.sampler {
                bevy::image::ImageSampler::Descriptor(s)
                    if matches!(s.address_mode_u, bevy::image::ImageAddressMode::Repeat) =>
                {
                    0.
                }
                _ => 1.,
            };
        }
        row[4..8].copy_from_slice(&tint);
        row[8..11].copy_from_slice(&em);
        let key = (
            tex.map(Handle::id),
            mask.map(Handle::id),
            row.map(f32::to_bits),
        );
        Ok(*self.mats.entry(key).or_insert_with(|| {
            self.rows.push(row);
            self.rows.len() as i32 - 1
        }))
    }

    // One layout drives admission, allocation and the copy destinations.
    // The shaders decode the same four sheets in crowd_tex. BC7 overflow
    // shares the small sheet. Large tiles grow down from y=2048 and medium
    // tiles grow up from the bottom, six per row.
    fn layout(&self) -> Result<([usize; 4], usize)> {
        let [small, medium, large, rgba] = self.sizes;
        let top = if large > 64 {
            ensure!(small <= 96, "small sheet full");
            8 + 4 * (large - 64).div_ceil(3)
        } else {
            small.max(1).div_ceil(12)
        };
        let rows = [
            top + 2 * medium.saturating_sub(256).div_ceil(6),
            medium.clamp(1, 256).div_ceil(16),
            large.clamp(1, 64).div_ceil(8),
            rgba.max(1).div_ceil(64),
        ];
        let mut bytes = 0;
        for k in 0..4 {
            ensure!(rows[k] * SIDE[k] <= 8192, "atlas capacity {:?}", self.sizes);
            bytes += SIDE[k] * SIDE[k] * COLS[k] * rows[k] * if k == 3 { 4 } else { 1 };
        }
        Ok((rows, bytes))
    }

    fn build(
        &mut self,
        world: &mut World,
        rows_by_sheet: [usize; 4],
    ) -> (Vec<Handle<SceneMaterial>>, usize) {
        let mut table = vec![0u8; 4];
        for row in &self.faces {
            for id in row {
                table.extend_from_slice(&id.to_le_bytes());
            }
        }
        for row in &self.rows {
            for v in row {
                table.extend_from_slice(&v.to_le_bytes());
            }
        }
        let mut textures = Vec::new();
        let mut tiles = VecDeque::new();
        for (&src, &index) in &self.slots {
            let k = (index as usize / 1024).min(3);
            let t = index as usize - 1024 * k;
            let side = SIDE[k];
            let (page, x, y) = if k == 1 && t >= 256 {
                let j = t - 256;
                (0, j % 6 * 512, rows_by_sheet[0] * 256 - (1 + j / 6) * 512)
            } else if k == 2 && t >= 64 {
                let j = t - 64;
                (0, j % 3 * 1024, 2048 + j / 3 * 1024)
            } else {
                (k, t % COLS[k] * side, t / COLS[k] * side)
            };
            tiles.push_back(Tile {
                src,
                page,
                x: x as u32,
                y: y as u32,
                side: side as u32,
                bytes: side * side * if k == 3 { 4 } else { 1 },
            });
        }
        for k in 0..4 {
            let im = Image::new_uninit(
                Extent3d {
                    width: (COLS[k] * SIDE[k]) as u32,
                    height: (rows_by_sheet[k] * SIDE[k]) as u32,
                    depth_or_array_layers: 1,
                },
                TextureDimension::D2,
                if k == 3 {
                    TextureFormat::Rgba8UnormSrgb
                } else {
                    TextureFormat::Bc7RgbaUnormSrgb
                },
                RenderAssetUsages::RENDER_WORLD,
            );
            let page = world.resource::<Assets<Image>>().reserve_handle();
            self.pending_pages.push_back((page.id(), im));
            textures.push(page);
        }
        // Keep the first writes to different pages on separate render frames.
        tiles
            .make_contiguous()
            .sort_unstable_by_key(|tile| tile.page);
        let dst = textures.iter().map(Handle::id).collect();
        *world.resource::<Bridge>().copies.lock_ignore_poison() = Some(Copies { dst, tiles });
        let cells =
            world
                .resource_mut::<Assets<ShaderStorageBuffer>>()
                .add(ShaderStorageBuffer::new(
                    &table,
                    RenderAssetUsages::RENDER_WORLD,
                ));
        let mut mats = Vec::new();
        for kind in 0..3 {
            let mut extension = scene_material::SceneBound::new_unbounded()
                .with_base_opacity(crate::AVATAR_DITHER_BASE_OPACITY)
                .with_capsule_dither();
            extension.cells = cells.clone();
            extension.alpha_texture = Some(textures[3].clone());
            extension.data.flags |= SCENE_MERGED_AVATAR;
            let mat = SceneMaterial {
                base: StandardMaterial {
                    base_color_texture: Some(textures[0].clone()),
                    emissive_texture: Some(textures[1].clone()),
                    metallic_roughness_texture: Some(textures[2].clone()),
                    alpha_mode: if kind != 2 {
                        AlphaMode::Mask(0.)
                    } else {
                        AlphaMode::Blend
                    },
                    depth_bias: if kind == 2 { 10000. } else { 0. },
                    ..default()
                },
                extension,
            };
            mats.push(world.resource_mut::<Assets<SceneMaterial>>().add(mat));
        }
        (mats, table.len())
    }
}

struct Part {
    e: Entity,
    material: bevy::asset::UntypedAssetId,
    id: AssetId<Mesh>,
    skin: SkinnedMesh,
    tag: u32,
    mat: i32,
}
const MIB: usize = 1 << 20;
const RESERVED: usize = 16 * MIB;
const JOINT_ALLOWANCE: usize = 32 * 1024;
const BATCH: usize = 4;
const JOB_BYTES: usize = 2 * MIB;
const SLICE_MS: f64 = 1.25;
static TOKEN: AtomicUsize = AtomicUsize::new(1);
thread_local! {static THREAD:usize=TOKEN.fetch_add(1,Relaxed);}

fn thread() -> usize {
    THREAD.with(|v| *v)
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}
#[derive(Resource, Default)]
pub(super) struct Status(Option<Value>);

impl Status {
    pub(super) fn report(&self) -> Value {
        self.0.clone().unwrap_or_else(
            || json!({"phase":"idle","merged":0,"skipped":0,"charged":0,"elapsed":0}),
        )
    }
}

// Each preview owns one handoff. A render world may finish work after the
// original world has gone away, but it cannot acknowledge a later preview.
#[derive(Resource, Clone, Default, Deref)]
struct Bridge(Arc<RenderProgress>);

#[derive(Default)]
struct RenderProgress {
    // The web renderer owns the device. Publish its capabilities before
    // the command can allocate atlas pages in the simulation world.
    device: AtomicUsize,
    copies: Mutex<Option<Copies>>,
    tiles: AtomicUsize,
    finished: AtomicUsize,
    render: AtomicUsize,
    copy_us: AtomicUsize,
    copy_max_us: AtomicUsize,
    prep: Mutex<VecDeque<(usize, Vec<AssetId<Mesh>>)>>,
    ready: AtomicUsize,
}

struct Tile {
    src: Img,
    page: usize,
    x: u32,
    y: u32,
    side: u32,
    bytes: usize,
}

struct Copies {
    dst: Vec<Img>,
    tiles: VecDeque<Tile>,
}
pub(super) struct MergePlugin;

impl Plugin for MergePlugin {
    fn build(&self, app: &mut App) {
        let bridge = Bridge::default();
        app.insert_resource(bridge.clone())
            .init_resource::<Status>();
        use console::{AddDebugSection, DebugSection};
        app.add_debug_section(DebugSection {
            title: "Avatar mesh experiment",
            query: "/avatar_demo progress",
            fields: &[
                ("Phase", "phase"),
                ("Merged avatars", "merged"),
                ("Skipped avatars", "skipped"),
                ("Charged bytes", "charged"),
                ("Elapsed ms", "elapsed"),
            ],
            actions: &[
                ("Merge once (576 MiB)", "/avatar_demo combine 576"),
                ("Merge once (384 MiB)", "/avatar_demo combine 384"),
            ],
            inputs: &[],
        });

        // Replace the parts before transform propagation and visibility collection.
        // Last would leave the previous batch representatives in this frame's views.
        app.add_systems(PreUpdate, tick)
            .add_systems(Last, allow_copy);
        if let Some(render) = app.get_sub_app_mut(RenderApp) {
            render.insert_resource(bridge).add_systems(
                Render,
                copy_tiles
                    .in_set(RenderSet::PrepareResources)
                    .after(RenderSet::PrepareAssets),
            );
        }
    }
}

fn allow_copy(mut ev: EventReader<AssetEvent<Image>>, mut ims: ResMut<Assets<Image>>) {
    for e in ev.read() {
        if let AssetEvent::Added { id } | AssetEvent::Modified { id } = e {
            if let Some(im) = ims.get_mut_bypass_change_detection(*id) {
                if im.data.is_some()
                    && matches!(
                        im.texture_descriptor.format,
                        TextureFormat::Bc7RgbaUnormSrgb | TextureFormat::Rgba8UnormSrgb
                    )
                {
                    im.texture_descriptor.usage |= TextureUsages::COPY_SRC;
                }
            }
        }
    }
}

fn copy_tiles(
    bridge: Res<Bridge>,
    images: Res<RenderAssets<GpuImage>>,
    meshes: Res<RenderAssets<RenderMesh>>,
    dev: Res<RenderDevice>,
    queue: Res<RenderQueue>,
) {
    if bridge.device.load(Relaxed) == 0 {
        let supported = dev
            .features()
            .contains(bevy::render::settings::WgpuFeatures::TEXTURE_COMPRESSION_BC)
            && dev.limits().max_texture_dimension_2d >= 8192;
        bridge.device.store(if supported { 1 } else { 2 }, Release);
    }
    let start = Instant::now();
    if let Some(mut list) = bridge.prep.try_lock_ignore_poison() {
        while let Some((seq, ids)) = list.front() {
            if !ids.iter().all(|id| meshes.get(*id).is_some()) {
                break;
            }
            bridge.ready.store(*seq, Release);
            list.pop_front();
        }
    }
    if bridge.finished.load(Acquire) != 0 {
        return;
    }
    let Some(mut guard) = bridge.copies.try_lock_ignore_poison() else {
        return;
    };
    let Some(items) = guard.as_mut() else {
        return;
    };
    let mut encoder = dev.create_command_encoder(&CommandEncoderDescriptor {
        label: Some("wearable pages"),
    });
    let mut bytes = 0;
    let page = items.tiles.front().map(|tile| tile.page);
    while let Some(t) = items.tiles.front() {
        if Some(t.page) != page || bytes + t.bytes > 3 * MIB {
            break;
        }
        let Some(src) = images.get(t.src) else {
            break;
        };
        let Some(dst) = images.get(items.dst[t.page]) else {
            break;
        };
        if !src.texture.usage().contains(TextureUsages::COPY_SRC)
            || src.texture.format() != dst.texture.format()
            || src.texture.width() != t.side
            || src.texture.height() != t.side
        {
            bridge.finished.store(2, Release);
            return;
        }
        let mut out = dst.texture.as_image_copy();
        out.origin = Origin3d {
            x: t.x,
            y: t.y,
            z: 0,
        };
        encoder.copy_texture_to_texture(
            src.texture.as_image_copy(),
            out,
            Extent3d {
                width: t.side,
                height: t.side,
                depth_or_array_layers: 1,
            },
        );
        bytes += t.bytes;
        items.tiles.pop_front();
        bridge.tiles.fetch_add(1, Relaxed);
    }
    if bytes > 0 {
        queue.submit([encoder.finish()]);
    }
    let us = (ms(start) * 1000.) as usize;
    bridge.copy_us.fetch_add(us, Relaxed);
    bridge.copy_max_us.fetch_max(us, Relaxed);
    bridge.render.store(thread(), Relaxed);
    if items.tiles.is_empty() {
        bridge.finished.store(1, Release);
        *guard = None;
    }
}

fn material_id(w: &World, e: Entity) -> Option<bevy::asset::UntypedAssetId> {
    w.get::<MeshMaterial3d<MaskMaterial>>(e)
        .map(|m| m.0.id().untyped())
        .or_else(|| {
            w.get::<MeshMaterial3d<SceneMaterial>>(e)
                .map(|m| m.0.id().untyped())
        })
}

struct Group {
    kind: usize,
    parts: Vec<Part>,
}

struct Actor {
    root: Entity,
    selection: bevy::ecs::component::Tick,
    build: Entity,
    idx: usize,
    groups: Vec<Group>,
}

fn inspect(w: &World, packing: &mut Packing, i: usize, root: Entity) -> Result<Actor> {
    ensure!(
        w.get::<AvatarSelection>(root)
            .is_some_and(|s| s.scene.is_none()),
        "scene override"
    );
    let build = w
        .get::<Children>(root)
        .context("children")?
        .iter()
        .find(|e| w.get::<AvatarProcessed>(*e).is_some())
        .context("not ready")?;
    let mut stack = vec![build];
    let mut groups: Vec<_> = (0..3)
        .map(|kind| Group {
            kind,
            parts: vec![],
        })
        .collect();
    while let Some(e) = stack.pop() {
        if let Some(kids) = w.get::<Children>(e) {
            stack.extend(kids.iter())
        }
        let Some(h) = w.get::<Mesh3d>(e) else {
            continue;
        };
        if !w.get::<ViewVisibility>(e).is_some_and(|v| v.get()) {
            continue;
        }
        let tag = w.get::<MeshTag>(e).context("tag")?.0;
        let face = tag & SCENE_MATERIAL_FACIAL_FEATURE_MESH_TAG != 0;
        let role = if face {
            2
        } else if w.get::<crate::AvatarBodyMesh>(e).is_some() {
            0
        } else {
            1
        };
        ensure!(groups[role].parts.len() < 256, "too many source parts");
        let mut mat = packing.material(w, e)?;
        if face {
            let name = w
                .get::<Name>(w.get::<ChildOf>(e).context("parent")?.parent())
                .context("name")?
                .to_lowercase();
            let idx = if name.ends_with("mask_eyebrows") {
                0
            } else if name.ends_with("mask_eyes") {
                1
            } else {
                2
            };
            packing.faces[i][idx] = mat as u32;
            mat = -(idx as i32) - 1;
        }
        groups[role].parts.push(Part {
            e,
            id: h.id(),
            material: material_id(w, e).context("material removed")?,
            skin: w.get::<SkinnedMesh>(e).context("skin")?.clone(),
            tag,
            mat,
        });
    }
    for g in &mut groups {
        ensure!(!g.parts.is_empty(), "empty group {i}");
        g.parts.sort_unstable_by_key(|p| (p.mat, p.id));
    }
    packing.layout()?;
    let selection = w
        .get_entity(root)
        .ok()
        .and_then(|e| e.get_ref::<AvatarSelection>())
        .context("selection removed")?
        .last_changed();
    Ok(Actor {
        root,
        selection,
        build,
        idx: i,
        groups,
    })
}
type Key = Vec<(AssetId<Mesh>, i32, AssetId<SkinnedMeshInverseBindposes>)>;
type Handles = (Handle<Mesh>, Handle<SkinnedMeshInverseBindposes>);
struct Swap {
    anchor: Entity,
    rest: Vec<Entity>,
    joints: Vec<Entity>,
    tag: u32,
    kind: usize,
    id: usize,
}
// A job can outlive the outfit. Preflight every group before mutating the
// first part, so a disappearing face cannot leave a partially merged body.
struct Replacement {
    actor: Actor,
    groups: Vec<Swap>,
}

impl Actor {
    fn estimate(&self, w: &World, cache: &HashMap<Key, usize>) -> Result<(Vec<Key>, usize, usize)> {
        ensure!(self.current(w), "outfit changed");
        let meshes = w.resource::<Assets<Mesh>>();
        let binds = w.resource::<Assets<SkinnedMeshInverseBindposes>>();
        let mut keys = Vec::new();
        let mut bytes = 0;
        let mut gpu = 0;
        for g in &self.groups {
            let key: Key = g
                .parts
                .iter()
                .map(|p| (p.id, p.mat, p.skin.inverse_bindposes.id()))
                .collect();
            let mut vertices = 0;
            let mut indices = 0;
            let mut joints = 0;
            for p in &g.parts {
                let mesh = meshes.get(p.id).context("missing mesh")?;
                ensure!(
                    mesh.primitive_topology() == PrimitiveTopology::TriangleList
                        && !mesh.has_morph_targets(),
                    "mesh type"
                );
                // Extraction moves the attributes out of render-only meshes.
                // Even count_vertices would panic on the empty source.
                ensure!(
                    mesh.asset_usage.contains(RenderAssetUsages::MAIN_WORLD),
                    "render-only mesh"
                );
                let n = mesh.count_vertices();
                ensure!(
                    n > 0
                        && matches!(mesh.attribute(Mesh::ATTRIBUTE_POSITION), Some(Values::Float32x3(v)) if v.len()==n)
                        && matches!(mesh.attribute(Mesh::ATTRIBUTE_NORMAL), Some(Values::Float32x3(v)) if v.len()==n)
                        && matches!(mesh.attribute(Mesh::ATTRIBUTE_UV_0), Some(Values::Float32x2(v)) if v.len()==n)
                        && matches!(mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX), Some(Values::Uint16x4(v)) if v.len()==n)
                        && matches!(mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT), Some(Values::Float32x4(v)) if v.len()==n),
                    "unsupported vertex format"
                );
                let bounds = mesh.skinned_mesh_bounds().context("bounds")?;
                ensure!(
                    bounds.aabb_index_to_joint_index.len() == bounds.aabbs.len(),
                    "invalid bounds"
                );
                let ib = binds.get(&p.skin.inverse_bindposes).context("bind poses")?;
                for j in &bounds.aabb_index_to_joint_index {
                    ensure!(
                        j.0 < 256
                            && (j.0 as usize) < ib.len()
                            && (j.0 as usize) < p.skin.joints.len(),
                        "missing joint"
                    );
                }
                joints += bounds.aabb_index_to_joint_index.len();
                vertices += n;
                let count = mesh.indices().context("indices")?.len();
                ensure!(
                    count > 0 && count <= JOB_BYTES / 4 && count.is_multiple_of(3),
                    "invalid index count"
                );
                indices += count;
                ensure!(indices <= JOB_BYTES / 4, "index budget");
                ensure!(vertices < 65536 && joints <= 256, "geometry limits");
            }
            if !cache.contains_key(&key) {
                bytes += vertices * 64 + indices * 4;
                gpu += vertices * 64 + indices * 2;
            }
            keys.push(key);
        }
        Ok((keys, bytes, gpu))
    }

    fn current(&self, w: &World) -> bool {
        w.get_entity(self.root)
            .ok()
            .and_then(|e| e.get_ref::<AvatarSelection>())
            .is_some_and(|a| a.last_changed() == self.selection)
            && w.get::<AvatarProcessed>(self.build).is_some()
            && w.get::<ChildOf>(self.build)
                .is_some_and(|c| c.parent() == self.root)
            && self.groups.iter().flat_map(|g| &g.parts).all(|p| {
                material_id(w, p.e) == Some(p.material)
                    && w.get::<Mesh3d>(p.e).is_some_and(|m| m.id() == p.id)
                    && w.get::<MeshTag>(p.e).is_some_and(|tag| tag.0 == p.tag)
                    && w.get::<SkinnedMesh>(p.e).is_some_and(|skin| {
                        skin.inverse_bindposes == p.skin.inverse_bindposes
                            && skin.joints == p.skin.joints
                    })
            })
    }
}

struct Source {
    mesh: Mesh,
    mat: i32,
    used: Vec<usize>,
    poses: Vec<Mat4>,
}

struct Work {
    sources: Vec<Source>,
    id: usize,
}

struct Made {
    mesh: Mesh,
    poses: Vec<Mat4>,
    id: usize,
}

struct Output {
    made: Vec<Made>,
    swaps: Vec<Replacement>,
    worker: usize,
    wall: f64,
}

fn compute(tasks: Vec<Work>, swaps: Vec<Replacement>) -> Result<Output> {
    let start = Instant::now();
    let mut made = vec![];
    for work in tasks {
        let mut v = Vertices::default();
        let mut poses = vec![];
        let mut indices = vec![];
        let mut bounds = SkinnedMeshBounds::default();
        for src in work.sources {
            let m = &src.mesh;
            let off = poses.len();
            let base = v.append(m, off, src.mat, &src.used)?;
            let b = m.skinned_mesh_bounds().context("bounds")?;
            for (k, ix) in b.aabb_index_to_joint_index.iter().enumerate() {
                let mut j = *ix;
                j.0 = (off + k) as u16;
                bounds.aabb_index_to_joint_index.push(j);
                bounds.aabbs.push(b.aabbs[k]);
            }
            poses.extend(src.poses);
            let vertices = m.count_vertices();
            for j in m.indices().context("missing indices")?.iter() {
                ensure!(j < vertices, "index outside source mesh");
                indices.push((base + j as u32) as u16);
            }
        }
        let mut mesh = v.mesh();
        mesh.insert_indices(Indices::U16(indices));
        mesh.set_skinned_mesh_bounds(Some(bounds));
        made.push(Made {
            id: work.id,
            mesh,
            poses,
        });
    }
    Ok(Output {
        made,
        swaps,
        worker: thread(),
        wall: ms(start),
    })
}

struct Batch {
    seq: usize,
    swaps: Vec<Replacement>,
}
type Response = Arc<OnceLock<Result<Output>>>;
#[derive(Resource)]
struct State {
    start: Instant,
    limit: usize,
    credit: usize,
    engine: usize,
    roots: VecDeque<(usize, Entity)>,
    actors: VecDeque<Actor>,
    packing: Packing,
    mats: Vec<Handle<SceneMaterial>>,
    cache: HashMap<Key, usize>,
    assets: Vec<Handles>,
    pending: Option<Response>,
    waiting: VecDeque<Batch>,
    seq: usize,
    admitted: usize,
    swapped: usize,
    parts: usize,
    skipped: usize,
    first_skip: Option<String>,
    sheet: usize,
    mesh: usize,
    lookup: usize,
    workers: usize,
    times: Vec<f64>,
    worker_ms: f64,
    worker_max: f64,
    first: f64,
    last_worker: usize,
    same_thread: usize,
    scan_ms: f64,
    atlas_ms: f64,
    work_ms: f64,
    mark: Instant,
    invoked: usize,
}
pub(super) fn apply(w: &mut World, budget_mib: usize) {
    let start = Instant::now();
    if w.contains_resource::<State>() || w.resource::<Status>().0.is_some() {
        warn!("Reload the preview before starting a second merge");
        return;
    }
    match w.resource::<Bridge>().device.load(Acquire) {
        1 => {}
        0 => {
            w.resource_mut::<Status>().0 =
                Some(json!({"phase":"error","error":"waiting for the renderer"}));
            return;
        }
        _ => {
            w.resource_mut::<Status>().0 =
                Some(json!({"phase":"error","error":"requires BC7 and 8192 px textures"}));
            return;
        }
    }
    let limit = budget_mib.saturating_mul(MIB);
    let mut cast: Vec<_> = w
        .query_filtered::<(Entity, &AvatarSelection), Or<(With<ForeignAvatar>, With<DemoAvatar>)>>()
        .iter(w)
        .take(MAX_ACTORS + 1)
        .map(|(e, s)| (s.shape.0.id.clone(), e))
        .collect();
    cast.sort_unstable();
    if !(1..=MAX_ACTORS).contains(&cast.len()) || !(1..=1024).contains(&budget_mib) {
        w.resource_mut::<Status>().0 = Some(
            json!({"phase":"error","error":"Expected a fresh crowd of 1–1000 and a budget of 1–1024 MiB"}),
        );
        return;
    }
    let roots = cast.into_iter().map(|(_, e)| e).enumerate().collect();
    w.insert_resource(State::new(start, limit, roots));
}

impl State {
    fn new(start: Instant, limit: usize, roots: VecDeque<(usize, Entity)>) -> Self {
        Self {
            start,
            limit,
            credit: 0,
            engine: thread(),
            roots,
            actors: VecDeque::new(),
            packing: Packing {
                faces: vec![[0; 3]; MAX_ACTORS],
                ..default()
            },
            mats: vec![],
            cache: HashMap::new(),
            assets: vec![],
            pending: None,
            waiting: VecDeque::new(),
            seq: 0,
            admitted: 0,
            swapped: 0,
            parts: 0,
            skipped: 0,
            first_skip: None,
            sheet: 0,
            mesh: 0,
            lookup: 0,
            workers: 0,
            times: vec![],
            worker_ms: 0.,
            worker_max: 0.,
            first: 0.,
            last_worker: 0,
            same_thread: 0,
            scan_ms: 0.,
            atlas_ms: 0.,
            work_ms: 0.,
            mark: start,
            invoked: 0,
        }
    }

    fn skip(&mut self, reason: impl std::fmt::Display) {
        self.skipped += 1;
        self.first_skip.get_or_insert_with(|| reason.to_string());
    }

    fn swap_ready(&mut self, w: &mut World, ready: usize) -> Result<()> {
        if self.waiting.front().is_some_and(|b| b.seq <= ready) {
            let b = self.waiting.pop_front().context("missing prepared batch")?;
            for replacement in b.swaps {
                if !replacement.actor.current(w) {
                    self.skip("outfit changed");
                    continue;
                }
                for swap in replacement.groups {
                    self.parts += 1 + swap.rest.len();
                    let (m, ib) = &self.assets[swap.id];
                    // A shared source mesh may still represent a batch in the render world.
                    // Give the replacement its own identity and inherit the anchor's pose.
                    w.spawn((
                        ChildOf(swap.anchor),
                        Transform::IDENTITY,
                        MeshMaterial3d(self.mats[swap.kind].clone()),
                        Mesh3d(m.clone()),
                        MeshTag(swap.tag),
                        SkinnedMesh {
                            inverse_bindposes: ib.clone(),
                            joints: swap.joints,
                        },
                        DynamicSkinnedMeshBounds,
                    ));
                    for other in std::iter::once(swap.anchor).chain(swap.rest) {
                        w.get_entity_mut(other).context("part removed")?.remove::<(
                            Mesh3d,
                            SkinnedMesh,
                            bevy::render::view::VisibilityClass,
                        )>(
                        );
                    }
                }
                if self.swapped == 0 {
                    self.first = ms(self.start);
                }
                self.swapped += 1;
            }
        }
        Ok(())
    }

    fn collect_worker(&mut self, w: &mut World, bridge: &Bridge) -> Result<()> {
        if let Some(result) = &self.pending {
            if result.get().is_none() || Arc::strong_count(result) > 1 {
                return Ok(());
            }
            let output = self.pending.take().context("missing output")?;
            let Some(result) = Arc::into_inner(output) else {
                anyhow::bail!("worker still holds output")
            };
            let output = result.into_inner().context("missing result")??;
            self.workers += 1;
            self.last_worker = output.worker;
            self.same_thread += usize::from(output.worker == self.engine);
            self.worker_ms += output.wall;
            self.worker_max = self.worker_max.max(output.wall);
            let mut ids = vec![];
            for item in output.made {
                ensure!(item.id == self.assets.len(), "asset order");
                let mh = w.resource_mut::<Assets<Mesh>>().add(item.mesh);
                ids.push(mh.id());
                let ib = w
                    .resource_mut::<Assets<SkinnedMeshInverseBindposes>>()
                    .add(item.poses);
                self.assets.push((mh, ib));
            }
            self.seq += 1;
            bridge.prep.lock_ignore_poison().push_back((self.seq, ids));
            self.waiting.push_back(Batch {
                seq: self.seq,
                swaps: output.swaps,
            });
        }
        Ok(())
    }

    fn step(&mut self, w: &mut World, clock: Instant) -> Result<&'static str> {
        let bridge = w.resource::<Bridge>().clone();
        ensure!(ms(self.start) < 90000., "merge timed out");
        self.invoked += 1;
        if !self.roots.is_empty() {
            for _ in 0..16 {
                let Some((i, root)) = self.roots.pop_front() else {
                    break;
                };
                let checkpoint = (self.packing.sizes, self.packing.rows.len());
                match inspect(w, &mut self.packing, i, root) {
                    Ok(actor) => self.actors.push_back(actor),
                    Err(error) => {
                        // Roll back only this actor's additions. Keeping an unavailable
                        // source tile in the queue would block every later copy.
                        self.packing.rollback(checkpoint);
                        self.skip(error);
                    }
                }
                if ms(clock) >= SLICE_MS {
                    break;
                }
            }
            self.scan_ms = ms(self.start);
            self.mark = Instant::now();
            return Ok("scan");
        }
        if self.mats.is_empty() {
            // Reserve the exact sheet layout before allocating any pages.
            let (rows, sheet) = self.packing.layout()?;
            if self.actors.is_empty()
                || RESERVED + sheet + 4 + MAX_ACTORS * 12 + 48 * self.packing.rows.len()
                    > self.limit
            {
                if !self.actors.is_empty() {
                    self.first_skip.get_or_insert_with(|| "atlas budget".into());
                }
                self.skipped += self.actors.len();
                return Ok("done");
            }
            let (mats, table) = self.packing.build(w, rows);
            self.credit = RESERVED + sheet + table;
            self.sheet = sheet;
            self.lookup = table;
            self.mats = mats;
            return Ok("atlas");
        }
        // Give each atlas allocation its own asset preparation frame.
        if let Some((id, image)) = self.packing.pending_pages.pop_front() {
            w.resource_mut::<Assets<Image>>().insert(id, image);
            return Ok("atlas");
        }
        match bridge.finished.load(Acquire) {
            0 => return Ok("atlas"),
            1 => {}
            _ => anyhow::bail!("copy source unavailable"),
        }
        if self.atlas_ms == 0. {
            self.atlas_ms = ms(self.mark);
            self.mark = Instant::now();
        }
        self.swap_ready(w, bridge.ready.load(Acquire))?;
        self.collect_worker(w, &bridge)?;
        if self.pending.is_some() || self.waiting.len() >= 2 || ms(clock) >= SLICE_MS {
            return Ok("merge");
        }
        self.dispatch(w, clock)
    }

    fn dispatch(&mut self, w: &World, clock: Instant) -> Result<&'static str> {
        let meshes = w.resource::<Assets<Mesh>>();
        let binds = w.resource::<Assets<SkinnedMeshInverseBindposes>>();
        let mut tasks = vec![];
        let mut swaps = vec![];
        let mut batch_bytes = 0;
        for _ in 0..BATCH {
            let Some(a) = self.actors.front() else {
                break;
            };
            let (keys, bytes, gpu) = match a.estimate(w, &self.cache) {
                Ok(cost) => cost,
                Err(e) => {
                    self.actors.pop_front();
                    self.skip(e);
                    if ms(clock) >= SLICE_MS {
                        break;
                    }
                    continue;
                }
            };
            if batch_bytes + bytes > JOB_BYTES && !swaps.is_empty() {
                break;
            }
            let actor = self.actors.pop_front().context("missing actor")?;
            if bytes > JOB_BYTES || self.credit + bytes + JOINT_ALLOWANCE > self.limit {
                self.skip("geometry budget");
                if ms(clock) >= SLICE_MS {
                    break;
                }
                continue;
            }
            self.credit += bytes + JOINT_ALLOWANCE;
            batch_bytes += bytes;
            self.mesh += gpu;
            self.admitted += 1;
            let mut groups = Vec::with_capacity(actor.groups.len());
            for (g, key) in actor.groups.iter().zip(keys) {
                let head = &g.parts[0];
                let mut joints = vec![];
                let mut sources = vec![];
                let existing = self.cache.get(&key).copied();
                for p in &g.parts {
                    let m = meshes.get(p.id).context("source removed")?;
                    let b = m.skinned_mesh_bounds().context("bounds")?;
                    let ib = binds.get(&p.skin.inverse_bindposes).context("bind poses")?;
                    let mut used = vec![];
                    let mut poses = vec![];
                    for v in &b.aabb_index_to_joint_index {
                        let j = v.0 as usize;
                        joints.push(*p.skin.joints.get(j).context("joint missing")?);
                        if existing.is_none() {
                            used.push(j);
                            poses.push(*ib.get(j).context("bind pose missing")?);
                        }
                    }
                    if existing.is_none() {
                        sources.push(Source {
                            mesh: m.clone(),
                            mat: p.mat,
                            used,
                            poses,
                        });
                    }
                }
                ensure!(joints.len() <= 256, "joint limit");
                let id = if let Some(id) = existing {
                    id
                } else {
                    let id = self.cache.len();
                    self.cache.insert(key, id);
                    tasks.push(Work { sources, id });
                    id
                };
                groups.push(Swap {
                    anchor: head.e,
                    rest: g.parts.iter().skip(1).map(|p| p.e).collect(),
                    joints,
                    tag: head.tag
                        | if g.kind == 2 {
                            (actor.idx as u32) << 8
                        } else {
                            0
                        },
                    kind: g.kind,
                    id,
                });
            }
            swaps.push(Replacement { actor, groups });
            if ms(clock) >= SLICE_MS {
                break;
            }
        }
        if !swaps.is_empty() {
            let result = Arc::new(OnceLock::new());
            self.pending = Some(result.clone());
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    let _ = result.set(compute(tasks, swaps));
                })
                .detach();
        }
        self.work_ms = ms(self.mark);
        if self.actors.is_empty() && self.pending.is_none() && self.waiting.is_empty() {
            return Ok("done");
        }
        Ok("merge")
    }
}

fn tick(w: &mut World) {
    let Some(mut s) = w.remove_resource::<State>() else {
        return;
    };
    let time = Instant::now();
    let phase = s.step(w, time);
    let name = phase.as_ref().copied().unwrap_or("error");
    let done = name == "done" || name == "error";
    s.times.push(ms(time));
    if done || s.invoked % 5 == 1 {
        let bridge = w.resource::<Bridge>();
        let mut data = json!({
            "phase": name, "elapsed": ms(s.start), "admitted": s.admitted,
            "firstSkip": s.first_skip,
            "beforeParts": s.parts, "afterParts": s.swapped * 3, "merged": s.swapped, "skipped": s.skipped, "tiles": bridge.tiles.load(Relaxed),
            "remaining": s.roots.len(), "charged": s.credit
        });
        if done {
            if phase.is_err() {
                *bridge.copies.lock_ignore_poison() = None;
                bridge.prep.lock_ignore_poison().clear();
            }
            let mut times = s.times.clone();
            times.sort_by(f64::total_cmp);
            data["stats"] = json!({
                "error": phase.err().map(|e| format!("{e:#}")),
                "workerMs": s.worker_ms, "workerMax": s.worker_max,
                "thread": [s.engine, s.last_worker, bridge.render.load(Relaxed)],
                "sameThread": s.same_thread, "jobs": s.workers, "frames": s.invoked,
                "sheet": s.sheet, "mesh": s.mesh, "table": s.lookup, "limit": s.limit,
                "assets": s.assets.len(), "projected": s.credit,
                "scanMs": s.scan_ms, "sheetMs": s.atlas_ms,
                "mergeMs": s.work_ms, "firstMs": s.first,
                "engineMs": times.iter().sum::<f64>(), "engineMax": times.last(),
                "engineP95": times[times.len() * 95 / 100],
                "copyMs": bridge.copy_us.load(Relaxed) as f64 / 1000.,
                "copyMax": bridge.copy_max_us.load(Relaxed) as f64 / 1000.
            });
        }
        w.resource_mut::<Status>().0 = Some(data);
    }
    if !done {
        w.insert_resource(s);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actor(w: &mut World) -> Actor {
        let root = w
            .spawn(AvatarSelection {
                scene: None,
                shape: crate::AvatarShape(default()),
                automatic_delete: false,
                disable_dither: false,
            })
            .id();
        let build = w.spawn((AvatarProcessed, ChildOf(root))).id();
        let groups = (0..3)
            .map(|kind| {
                let e = w
                    .spawn((
                        Mesh3d(Handle::default()),
                        MeshMaterial3d::<SceneMaterial>(Handle::default()),
                        MeshTag(0),
                        SkinnedMesh::default(),
                        ChildOf(build),
                    ))
                    .id();
                Group {
                    kind,
                    parts: vec![Part {
                        e,
                        material: material_id(w, e).unwrap(),
                        id: w.get::<Mesh3d>(e).unwrap().id(),
                        skin: SkinnedMesh::default(),
                        tag: 0,
                        mat: 0,
                    }],
                }
            })
            .collect();
        Actor {
            root,
            build,
            groups,
            idx: 0,
            selection: w
                .entity(root)
                .get_ref::<AvatarSelection>()
                .unwrap()
                .last_changed(),
        }
    }

    #[test]
    fn missing_render_device_leaves_preview_inactive() {
        let mut app = App::new();
        app.add_plugins(MergePlugin);
        let w = app.world_mut();
        assert_eq!(w.resource::<Status>().report()["phase"], "idle");
        apply(w, 576);
        assert_eq!(w.resource::<Status>().report()["phase"], "error");
        assert!(!w.contains_resource::<State>());
    }

    #[test]
    fn command_reads_device_capabilities_from_the_render_world() {
        let mut app = App::new();
        app.insert_sub_app(RenderApp, bevy::app::SubApp::new());
        app.add_plugins(MergePlugin);
        let root = actor(app.world_mut()).root;
        app.world_mut().entity_mut(root).insert(DemoAvatar);
        app.sub_app(RenderApp)
            .world()
            .resource::<Bridge>()
            .device
            .store(1, Release);
        let w = app.world_mut();
        assert!(!w.contains_resource::<RenderDevice>());
        apply(w, 576);
        assert_eq!(w.resource::<State>().roots[0].1, root);
    }

    #[test]
    fn insufficient_budget_keeps_sources_without_allocating_pages() {
        let mut w = World::new();
        w.init_resource::<Bridge>();
        let mut state = State::new(Instant::now(), MIB, default());
        state.actors.push_back(actor(&mut w));
        assert_eq!(state.step(&mut w, Instant::now()).unwrap(), "done");
        assert_eq!(state.skipped, 1);
        assert_eq!(state.credit, 0);
        assert!(state.packing.pending_pages.is_empty());
        assert!(state.actors[0].current(&w));
    }

    fn staged(actor: Actor) -> State {
        let groups = actor
            .groups
            .iter()
            .map(|g| Swap {
                anchor: g.parts[0].e,
                rest: vec![],
                joints: vec![],
                tag: 0,
                kind: g.kind,
                id: 0,
            })
            .collect();
        let mut state = State::new(Instant::now(), 576 * MIB, default());
        state.waiting.push_back(Batch {
            seq: 3,
            swaps: vec![Replacement { actor, groups }],
        });
        state.mats = vec![Handle::default(); 3];
        state.assets.push((Handle::default(), Handle::default()));
        state
    }

    #[test]
    fn render_confirmation_replaces_all_three_groups() {
        let mut w = World::new();
        let actor = actor(&mut w);
        let anchors: Vec<_> = actor.groups.iter().map(|g| g.parts[0].e).collect();
        let mut state = staged(actor);
        state.swap_ready(&mut w, 2).unwrap();
        assert!(anchors.iter().all(|&e| w.get::<Mesh3d>(e).is_some()));
        state.swap_ready(&mut w, 3).unwrap();
        assert_eq!((state.skipped, state.swapped, state.parts), (0, 1, 3));
        for anchor in anchors {
            assert!(w.get::<Mesh3d>(anchor).is_none());
            let merged = w.get::<Children>(anchor).unwrap()[0];
            assert!(w.get::<SkinnedMesh>(merged).is_some());
            assert!(w.get::<Mesh3d>(merged).is_some());
        }
    }

    #[test]
    fn weighted_joints_must_belong_to_the_palette() {
        let mesh = Vertices {
            pos: vec![[0.; 3]],
            normal: vec![[0.; 3]],
            uv: vec![[0.; 2]],
            meta: vec![],
            ids: vec![[4, 2, 999, 0]],
            weights: vec![[0.2, 0.8, 0., 0.]],
        }
        .mesh();
        let mut vertices = Vertices::default();
        vertices.append(&mesh, 8, -3, &[2, 4]).unwrap();
        assert_eq!(vertices.ids, [[9, 8, 0, 0]]);
        assert_eq!(vertices.meta, [[-3., 0.]]);
        assert!(vertices.append(&mesh, 8, -3, &[2]).is_err());
    }

    #[test]
    fn stale_face_rejects_the_whole_actor_after_preparation() {
        let mut w = World::new();
        let actor = actor(&mut w);
        let body = actor.groups[0].parts[0].e;
        let face = actor.groups[2].parts[0].e;
        let mut state = staged(actor);
        state.swap_ready(&mut w, 2).unwrap();
        assert_eq!(state.waiting.len(), 1);
        w.entity_mut(face).remove::<MeshMaterial3d<SceneMaterial>>();
        state.swap_ready(&mut w, 3).unwrap();
        assert_eq!((state.skipped, state.swapped), (1, 0));
        assert!(w.get::<Mesh3d>(body).is_some());
        assert!(w.get::<SkinnedMesh>(body).is_some());
    }

    #[test]
    fn render_only_mesh_is_rejected_before_reading_vertices() {
        let mut w = World::new();
        w.init_resource::<Assets<Mesh>>();
        w.init_resource::<Assets<SkinnedMeshInverseBindposes>>();
        let mut a = actor(&mut w);
        let part = &mut a.groups[0].parts[0];
        let mut mesh = Mesh::from(Cuboid::default());
        mesh.asset_usage = RenderAssetUsages::RENDER_WORLD;
        let _ = mesh.take_gpu_copy();
        let handle = w.resource_mut::<Assets<Mesh>>().add(mesh);
        part.id = handle.id();
        w.entity_mut(part.e).insert(Mesh3d(handle));
        assert_eq!(
            a.estimate(&w, &default()).unwrap_err().to_string(),
            "render-only mesh"
        );
    }

    #[test]
    fn unsupported_attributes_and_selection_changes_fail_preflight() {
        let mut w = World::new();
        w.init_resource::<Assets<Mesh>>();
        w.init_resource::<Assets<SkinnedMeshInverseBindposes>>();
        let mut a = actor(&mut w);
        let part = &mut a.groups[0].parts[0];
        let mesh = w.resource_mut::<Assets<Mesh>>().add(Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::default(),
        ));
        part.id = mesh.id();
        w.entity_mut(part.e).insert(Mesh3d(mesh));
        assert_eq!(
            a.estimate(&w, &default()).unwrap_err().to_string(),
            "unsupported vertex format"
        );
        w.increment_change_tick();
        w.get_mut::<AvatarSelection>(a.root).unwrap().disable_dither = true;
        assert!(!a.current(&w));
    }

    #[test]
    fn rollback_keeps_shared_slots_in_the_large_rgba_sheet() {
        let images = Assets::<Image>::default();
        let old = images.reserve_handle();
        let new = images.reserve_handle();
        let mut packing = Packing::default();
        packing.sizes[3] = 1101;
        packing.slots.insert(old.id(), 3072 + 1099);
        packing.slots.insert(new.id(), 3072 + 1100);
        packing.rollback(([0, 0, 0, 1100], 0));
        assert!(packing.slots.contains_key(&old.id()));
        assert!(!packing.slots.contains_key(&new.id()));
        packing.sizes = [96, 257, 65, 4096];
        assert_eq!(packing.layout().unwrap().0, [14, 16, 8, 64]);
        packing.sizes[0] += 1;
        assert!(packing.layout().is_err());
    }
}
