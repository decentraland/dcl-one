//! WebGPU experiment for a fixed, fully drawn preview crowd.
//! Scan source parts, copy atlas tiles on the render thread, then dispatch
//! bounded batches to the compute pool. Keep the original parts visible
//! until the renderer acknowledges the replacement meshes.

use super::{AvatarProcessed, AvatarSelection, DemoAvatar};
use crate::{
    DynamicSkinnedMeshBounds, MeshTag, SceneMaterial, SkinnedMesh, SkinnedMeshBounds,
    SkinnedMeshInverseBindposes,
};
use anyhow::{ensure, Context, Result};
use bevy::{
    asset::RenderAssetUsages,
    prelude::*,
    render::{
        mesh::{Indices, VertexAttributeValues as Values},
        render_resource::{Extent3d, PrimitiveTopology, TextureDimension, TextureFormat},
        storage::ShaderStorageBuffer,
    },
};
use common::sync::MutexExt;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::OnceLock};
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
        let n = m.count_vertices();
        macro_rules! attr {
            ($id:ident,$variant:ident) => {
                match m.attribute(Mesh::$id) {
                    Some(Values::$variant(v)) => v,
                    _ => anyhow::bail!("attribute {}", stringify!($id)),
                }
            };
        }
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

use crate::mask_material::MaskMaterial;
use bevy::platform::time::Instant;
use std::sync::atomic::Ordering::Relaxed;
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
            let im = w.resource::<Assets<Image>>().get(h).unwrap();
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
        *COPIES.lock_ignore_poison() = Some(Copies { dst, tiles });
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
            extension.data.flags |= 0x1000;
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
    id: AssetId<Mesh>,
    skin: SkinnedMesh,
    tag: u32,
    mat: i32,
}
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
static STATUS: Mutex<Option<Value>> = Mutex::new(None);
pub(super) fn report() -> Value {
    STATUS
        .lock_ignore_poison()
        .clone()
        .unwrap_or_else(|| json!({"phase":"idle","merged":0,"skipped":0,"charged":0,"elapsed":0}))
}
static COPIES: Mutex<Option<Copies>> = Mutex::new(None);
static TILES: AtomicUsize = AtomicUsize::new(0);
static FINISHED: AtomicUsize = AtomicUsize::new(0);
static RENDER: AtomicUsize = AtomicUsize::new(0);
static COPY_US: AtomicUsize = AtomicUsize::new(0);
static COPY_MAX_US: AtomicUsize = AtomicUsize::new(0);
static PREP: Mutex<VecDeque<(usize, Vec<AssetId<Mesh>>)>> = Mutex::new(VecDeque::new());
static READY: AtomicUsize = AtomicUsize::new(0);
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
pub(super) fn init(app: &mut App) {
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
        render.add_systems(
            Render,
            copy_tiles
                .in_set(RenderSet::PrepareResources)
                .after(RenderSet::PrepareAssets),
        );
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
    images: Res<RenderAssets<GpuImage>>,
    meshes: Res<RenderAssets<RenderMesh>>,
    dev: Res<RenderDevice>,
    queue: Res<RenderQueue>,
) {
    let start = Instant::now();
    if let Some(mut list) = PREP.try_lock_ignore_poison() {
        while let Some((seq, ids)) = list.front() {
            if !ids.iter().all(|id| meshes.get(*id).is_some()) {
                break;
            }
            READY.store(*seq, Release);
            list.pop_front();
        }
    }
    if FINISHED.load(Acquire) != 0 {
        return;
    }
    let Some(mut guard) = COPIES.try_lock_ignore_poison() else {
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
        if !src.texture.usage().contains(TextureUsages::COPY_SRC) {
            FINISHED.store(2, Release);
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
        TILES.fetch_add(1, Relaxed);
    }
    if bytes > 0 {
        queue.submit([encoder.finish()]);
    }
    let us = (ms(start) * 1000.) as usize;
    COPY_US.fetch_add(us, Relaxed);
    COPY_MAX_US.fetch_max(us, Relaxed);
    RENDER.store(thread(), Relaxed);
    if items.tiles.is_empty() {
        FINISHED.store(1, Release);
        *guard = None;
    }
}
struct Group {
    kind: usize,
    parts: Vec<Part>,
}
struct Actor {
    idx: usize,
    groups: Vec<Group>,
}
fn inspect(w: &World, packing: &mut Packing, i: usize, root: Entity) -> Result<Actor> {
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
        let face = tag & 0x2000_0000 != 0;
        let role = if face {
            2
        } else if w.get::<crate::AvatarBodyMesh>(e).is_some() {
            0
        } else {
            1
        };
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
            skin: w.get::<SkinnedMesh>(e).context("skin")?.clone(),
            tag,
            mat,
        });
    }
    for g in &mut groups {
        ensure!(!g.parts.is_empty(), "empty group {i}");
        g.parts.sort_unstable_by_key(|p| (p.mat, p.id));
    }
    Ok(Actor { idx: i, groups })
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
    swaps: Vec<Swap>,
    worker: usize,
    wall: f64,
}
fn compute(tasks: Vec<Work>, swaps: Vec<Swap>) -> Result<Output> {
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
            indices.extend(
                m.indices()
                    .unwrap()
                    .iter()
                    .map(|j| (base + j as u32) as u16),
            );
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
    swaps: Vec<Swap>,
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
    skipped: usize,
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
    if w.contains_resource::<State>() || STATUS.lock_ignore_poison().is_some() {
        warn!("Reload the preview before starting a second merge");
        return;
    }
    let limit = budget_mib.saturating_mul(MIB);
    let mut roots: Vec<_> = w
        .query_filtered::<(Entity, &AvatarSelection), With<DemoAvatar>>()
        .iter(w)
        .map(|(e, s)| {
            let index = s
                .shape
                .0
                .id
                .strip_prefix("debug-avatar-")
                .and_then(|id| id.parse::<usize>().ok())
                .unwrap_or(usize::MAX);
            (index, e)
        })
        .collect();
    if roots.is_empty()
        || roots.iter().any(|(i, _)| *i >= 1000)
        || !(1..=1024).contains(&budget_mib)
    {
        *STATUS.lock_ignore_poison() = Some(
            json!({"phase":"error","error":"Expected a fresh crowd of 1–1000 and a budget of 1–1024 MiB"}),
        );
        return;
    }
    roots.sort_unstable();
    let s = State {
        start,
        limit,
        credit: 0,
        engine: thread(),
        roots: roots.into(),
        actors: VecDeque::new(),
        packing: Packing {
            faces: vec![[0; 3]; 1000],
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
        skipped: 0,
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
    };
    w.insert_resource(s);
}
impl State {
    fn step(&mut self, w: &mut World, clock: Instant) -> Result<&'static str> {
        ensure!(ms(self.start) < 90000., "merge timed out");
        self.invoked += 1;
        if !self.roots.is_empty() {
            for _ in 0..16 {
                let Some((i, root)) = self.roots.pop_front() else {
                    break;
                };
                self.actors
                    .push_back(inspect(w, &mut self.packing, i, root)?);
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
            if RESERVED + sheet + 12004 + 48 * self.packing.rows.len() > self.limit {
                self.skipped = self.actors.len();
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
        match FINISHED.load(Acquire) {
            0 => return Ok("atlas"),
            1 => {}
            _ => anyhow::bail!("copy source unavailable"),
        }
        if self.atlas_ms == 0. {
            self.atlas_ms = ms(self.mark);
            self.mark = Instant::now();
        }
        if self
            .waiting
            .front()
            .is_some_and(|b| b.seq <= READY.load(Acquire))
        {
            let b = self.waiting.pop_front().unwrap();
            let n = b.swaps.len() / 3;
            for swap in b.swaps {
                let (m, ib) = &self.assets[swap.id];
                // A shared source mesh may still represent a batch in the render world.
                // Give the replacement its own identity and inherit the anchor's pose.
                ensure!(w.get::<Mesh3d>(swap.anchor).is_some(), "avatar removed");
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
                    )>();
                }
            }
            if self.swapped == 0 {
                self.first = ms(self.start);
            }
            self.swapped += n;
        }
        if let Some(result) = &self.pending {
            if result.get().is_none() || Arc::strong_count(result) > 1 {
                return Ok("merge");
            }
            let output = self.pending.take().unwrap();
            let Some(result) = Arc::into_inner(output) else {
                anyhow::bail!("worker still holds output")
            };
            let output = result.into_inner().unwrap()?;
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
            PREP.lock_ignore_poison().push_back((self.seq, ids));
            self.waiting.push_back(Batch {
                seq: self.seq,
                swaps: output.swaps,
            });
        }
        if self.waiting.len() >= 2 || ms(clock) >= SLICE_MS {
            return Ok("merge");
        }
        let meshes = w.resource::<Assets<Mesh>>();
        let binds = w.resource::<Assets<SkinnedMeshInverseBindposes>>();
        let mut tasks = vec![];
        let mut swaps = vec![];
        let mut batch_bytes = 0;
        for _ in 0..BATCH {
            let Some(a) = self.actors.front() else {
                break;
            };
            let mut keys = vec![];
            let mut bytes = 0;
            let mut gpu = 0;
            for g in &a.groups {
                let key: Key = g
                    .parts
                    .iter()
                    .map(|p| (p.id, p.mat, p.skin.inverse_bindposes.id()))
                    .collect();
                if !self.cache.contains_key(&key) {
                    let mut nv = 0;
                    let mut ni = 0;
                    for p in &g.parts {
                        let m = meshes.get(p.id).context("mesh")?;
                        nv += m.count_vertices();
                        ni += m.indices().context("indices")?.len();
                    }
                    ensure!(nv < 65536, "index range");
                    bytes += nv * 64 + ni * 4;
                    gpu += nv * 64 + ni * 2;
                }
                keys.push(key);
            }
            if batch_bytes + bytes > JOB_BYTES && !swaps.is_empty() {
                break;
            }
            let actor = self.actors.pop_front().unwrap();
            if bytes > JOB_BYTES || self.credit + bytes + JOINT_ALLOWANCE > self.limit {
                self.skipped += 1;
                if ms(clock) >= SLICE_MS {
                    break;
                }
                continue;
            }
            self.credit += bytes + JOINT_ALLOWANCE;
            batch_bytes += bytes;
            self.mesh += gpu;
            self.admitted += 1;
            for (g, key) in actor.groups.into_iter().zip(keys) {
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
                swaps.push(Swap {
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
        let mut data = json!({
            "phase": name, "elapsed": ms(s.start), "admitted": s.admitted,
            "merged": s.swapped, "skipped": s.skipped, "tiles": TILES.load(Relaxed),
            "remaining": s.roots.len(), "charged": s.credit
        });
        if done {
            if phase.is_err() {
                *COPIES.lock_ignore_poison() = None;
                PREP.lock_ignore_poison().clear();
            }
            let mut times = s.times.clone();
            times.sort_by(f64::total_cmp);
            data["stats"] = json!({
                "error": phase.err().map(|e| format!("{e:#}")),
                "workerMs": s.worker_ms, "workerMax": s.worker_max,
                "thread": [s.engine, s.last_worker, RENDER.load(Relaxed)],
                "sameThread": s.same_thread, "jobs": s.workers, "frames": s.invoked,
                "sheet": s.sheet, "mesh": s.mesh, "table": s.lookup, "limit": s.limit,
                "assets": s.assets.len(), "projected": s.credit,
                "scanMs": s.scan_ms, "sheetMs": s.atlas_ms,
                "mergeMs": s.work_ms, "firstMs": s.first,
                "engineMs": times.iter().sum::<f64>(), "engineMax": times.last(),
                "engineP95": times[times.len() * 95 / 100],
                "copyMs": COPY_US.load(Relaxed) as f64 / 1000.,
                "copyMax": COPY_MAX_US.load(Relaxed) as f64 / 1000.
            });
        }
        *STATUS.lock_ignore_poison() = Some(data);
    }
    if !done {
        w.insert_resource(s);
    }
}
