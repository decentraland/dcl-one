//! The landscape's ground splat, ground and sand colours and cliff rock textures, embedded in the
//! build (sources in `crates/assets/LANDSCAPE_NOTICE.md`). They tile every few metres over ground
//! seen out to the horizon, so each gets a mip chain as it loads (the PNG and JPEG loaders build
//! none, and without one the distance shimmers) and a repeating, trilinear sampler.
//!
//! A material binds them as the layers of one array texture, the ground's three in one and the
//! cliff's two in another. A browser lets a pipeline's fragment stage bind 16 sampled textures
//! over all its bind groups; the mesh view and `StandardMaterial` take 15 of them, which leaves a
//! material extension one (see `pipeline_test::assert_web_binding_budget`).

use std::{ops::Range, sync::Arc};

use bevy::{
    asset::{LoadState, RenderAssetUsages},
    image::{
        ImageAddressMode, ImageFilterMode, ImageLoaderSettings, ImageSampler,
        ImageSamplerDescriptor,
    },
    prelude::*,
    render::render_resource::{
        Extent3d, ShaderDefVal, TextureDimension, TextureFormat, TextureViewDescriptor,
        TextureViewDimension,
    },
};

use crate::mips::{add_mips, TexelKind};

/// The splat covers this many metres of ground and repeats beyond them.
pub(crate) const GROUND_SPLAT_METRES: u32 = 1024;

/// The splat size and the ground array's layers, for the pipeline of every shader that imports
/// `landscape_ground.wgsl`.
pub(crate) fn ground_shader_defs() -> [ShaderDefVal; 4] {
    [
        ShaderDefVal::UInt("GROUND_SPLAT_METRES".to_owned(), GROUND_SPLAT_METRES),
        layer_def("GROUND_LAYER_SPLAT", &GROUND, SPLAT),
        layer_def("GROUND_LAYER_GROUND", &GROUND, GROUND_COLOUR),
        layer_def("GROUND_LAYER_SAND", &GROUND, SAND_COLOUR),
    ]
}

/// The cliff array's layers, for the pipeline of the cliff's shader.
pub(crate) fn cliff_shader_defs() -> [ShaderDefVal; 2] {
    [
        layer_def("CLIFF_LAYER_COLOUR", &CLIFF, CLIFF_COLOUR),
        layer_def("CLIFF_LAYER_NORMAL", &CLIFF, CLIFF_NORMAL),
    ]
}

fn layer_def(name: &str, array: &Range<usize>, source: usize) -> ShaderDefVal {
    ShaderDefVal::UInt(name.to_owned(), (source - array.start) as u32)
}

pub(crate) struct LandscapeTexturesPlugin;

impl Plugin for LandscapeTexturesPlugin {
    fn build(&self, app: &mut App) {
        // in Update, before the frame's asset events, so the first upload already has the mips
        app.init_resource::<LandscapeTextures>()
            .init_resource::<ScatterGround>()
            .add_event::<LandscapeTexturesReplaced>()
            .add_systems(Update, resolve_textures);
    }
}

/// Sent in a frame in which a file replaced its stand-in.
#[derive(Event)]
pub(crate) struct LandscapeTexturesReplaced;

/// A prepared material keeps the texture views it was prepared with, and a texture replaced
/// under the same handle does not prepare it again. So every material of type `M`, which binds
/// these textures, is touched in a frame in which one was replaced, which prepares it again.
pub(crate) fn rebind_on_replace<M: Asset>(app: &mut App) {
    app.add_systems(
        Update,
        touch_all::<M>
            .run_if(on_event::<LandscapeTexturesReplaced>)
            .after(resolve_textures),
    );
}

fn touch_all<M: Asset>(mut materials: ResMut<Assets<M>>) {
    // iter_mut marks each one modified
    for _ in materials.iter_mut() {}
}

/// The ground's stand-in: a flat green.
const FLAT_GROUND: [u8; 4] = [77, 115, 51, 255];
/// The cliff rock's stand-in: a plain grey.
const PLAIN_ROCK: [u8; 4] = [110, 105, 102, 255];

/// The files of the ground array and of the cliff array, as indices of `SOURCES`, in layer order.
const GROUND: Range<usize> = 0..3;
const CLIFF: Range<usize> = 3..5;
const SPLAT: usize = 0;
const GROUND_COLOUR: usize = 1;
const SAND_COLOUR: usize = 2;
const CLIFF_COLOUR: usize = 3;
const CLIFF_NORMAL: usize = 4;

/// Each texture's file under `embedded://landscape/`, what it holds, and the one texel drawn in
/// its place until it loads, or for good if it fails to decode: together they give the ground and
/// cliffs flat colours.
const SOURCES: [(&str, TexelKind, [u8; 4]); 5] = [
    // all ground, no sand
    ("ground/splat.png", TexelKind::Data, [255, 0, 0, 0]),
    (
        "ground/ground_basecolor.jpg",
        TexelKind::Colour,
        FLAT_GROUND,
    ),
    ("ground/sand_basecolor.jpg", TexelKind::Colour, FLAT_GROUND),
    ("cliff/cliff_basecolor.jpg", TexelKind::Colour, PLAIN_ROCK),
    // straight up
    (
        "cliff/cliff_normal.png",
        TexelKind::Normal,
        [128, 128, 255, 255],
    ),
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TextureState {
    Loading,
    Ready,
    Failed,
}

/// One file's levels, as its layer of an array holds them.
#[derive(Clone)]
struct Layer {
    size: UVec2,
    levels: u32,
    bytes: Vec<u8>,
}

/// The handles materials bind. Each holds an array of one-texel stand-ins from the start, so the
/// ground and cliffs always draw, and is replaced in place by its files, with mips, once they have
/// all loaded or failed.
#[derive(Resource, Clone)]
pub(crate) struct LandscapeTextures {
    /// A layer each for the splat (ground weight in red, sand weight in green), the ground colour
    /// and the sand colour.
    pub(crate) ground: Handle<Image>,
    /// A layer each for the cliff rock's colour and its normal.
    pub(crate) cliff: Handle<Image>,
    /// The loading files, dropped once resolved.
    sources: [Option<Handle<Image>>; 5],
    states: [TextureState; 5],
    /// The loaded files, until their array is built.
    layers: [Option<Layer>; 5],
    /// What the flower and reed scatter reads of the splat, ground and sand files, taken as each
    /// loads: the drawn copies keep no main-world data.
    scatter_samples: [Option<Arc<[f32]>>; 3],
}

impl FromWorld for LandscapeTextures {
    fn from_world(world: &mut World) -> Self {
        Self::load(world, SOURCES.map(|(path, _, _)| path))
    }
}

impl LandscapeTextures {
    /// Starts loading `paths` (in `SOURCES` order) and gives each its stand-in.
    pub(crate) fn load(world: &mut World, paths: [&str; 5]) -> Self {
        let server = world.resource::<AssetServer>().clone();
        let sources = std::array::from_fn(|i| {
            let kind = SOURCES[i].1;
            Some(server.load_with_settings(
                format!("embedded://landscape/{}", paths[i]),
                move |settings: &mut ImageLoaderSettings| {
                    settings.is_srgb = kind == TexelKind::Colour;
                    settings.asset_usage = RenderAssetUsages::MAIN_WORLD;
                },
            ))
        });
        let mut images = world.resource_mut::<Assets<Image>>();
        let [ground, cliff] = [GROUND, CLIFF].map(|array| {
            let layers = array.len() as u32;
            let texels = SOURCES[array]
                .iter()
                .flat_map(|&(_, kind, texel)| stored(texel, kind))
                .collect();
            images.add(array_image(
                UVec2::ONE,
                1,
                layers,
                texels,
                RenderAssetUsages::default(),
            ))
        });
        Self {
            ground,
            cliff,
            sources,
            states: [TextureState::Loading; 5],
            layers: Default::default(),
            scatter_samples: Default::default(),
        }
    }
}

/// An array's one format is sRGB, as its colours need. A layer of data or normals holds each
/// colour channel through the inverse of the sRGB curve, so a sample returns the value the file
/// holds, to within 1.03 of its 255 steps.
fn stored(texel: [u8; 4], kind: TexelKind) -> [u8; 4] {
    let [r, g, b, a] = texel;
    match kind {
        TexelKind::Colour => texel,
        TexelKind::Data | TexelKind::Normal => {
            [srgb_encoded(r), srgb_encoded(g), srgb_encoded(b), a]
        }
    }
}

fn srgb_encoded(byte: u8) -> u8 {
    (Srgba::gamma_function_inverse(f32::from(byte) / 255.0) * 255.0).round() as u8
}

impl Layer {
    /// The levels of `image`, which `add_mips` gave its mips. None if it holds no data.
    fn new(image: Image, kind: TexelKind) -> Option<Self> {
        let size = image.size();
        let levels = image.texture_descriptor.mip_level_count;
        let mut bytes = image.data?;
        if kind != TexelKind::Colour {
            // worked out once a value, not once a texel
            let encoded: [u8; 256] = std::array::from_fn(|byte| srgb_encoded(byte as u8));
            for [r, g, b, _] in bytes.as_chunks_mut::<4>().0 {
                for channel in [r, g, b] {
                    *channel = encoded[usize::from(*channel)];
                }
            }
        }
        Some(Self {
            size,
            levels,
            bytes,
        })
    }
}

/// An array of `layers` layers `size` large, each holding `levels` levels: `data` holds every
/// level of the first layer, then of the next.
fn array_image(
    size: UVec2,
    levels: u32,
    layers: u32,
    data: Vec<u8>,
    usage: RenderAssetUsages,
) -> Image {
    debug_assert_eq!(data.len(), layer_bytes(size, levels) * layers as usize);
    let mut image = Image::new_uninit(
        Extent3d {
            width: size.x,
            height: size.y,
            depth_or_array_layers: layers,
        },
        TextureDimension::D2,
        TextureFormat::Rgba8UnormSrgb,
        usage,
    );
    image.data = Some(data);
    image.texture_descriptor.mip_level_count = levels;
    image.texture_view_descriptor = Some(TextureViewDescriptor {
        dimension: Some(TextureViewDimension::D2Array),
        ..default()
    });
    image.sampler = tiling_sampler();
    image
}

/// The bytes of one RGBA8 layer `size` large with `levels` levels.
fn layer_bytes(size: UVec2, levels: u32) -> usize {
    (0..levels)
        .map(|level| (size.x as usize >> level).max(1) * (size.y as usize >> level).max(1) * 4)
        .sum()
}

fn tiling_sampler() -> ImageSampler {
    ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: ImageAddressMode::Repeat,
        address_mode_v: ImageAddressMode::Repeat,
        mag_filter: ImageFilterMode::Linear,
        min_filter: ImageFilterMode::Linear,
        mipmap_filter: ImageFilterMode::Linear,
        ..default()
    })
}

pub(crate) fn abort_failed_capture(
    textures: Res<LandscapeTextures>,
    mut exit: EventWriter<AppExit>,
) {
    if textures.states.contains(&TextureState::Failed) {
        error!("Cannot capture the landscape with missing ground textures");
        exit.write(AppExit::error());
    }
}

pub(crate) fn all_ready(textures: &LandscapeTextures) -> bool {
    textures
        .states
        .iter()
        .all(|state| *state == TextureState::Ready)
}

/// "loaded", "loading", or "failed" when any texture failed, for the debug panel.
pub(crate) fn load_state(textures: &LandscapeTextures) -> &'static str {
    if textures.states.contains(&TextureState::Failed) {
        "failed"
    } else if textures.states.contains(&TextureState::Loading) {
        "loading"
    } else {
        "loaded"
    }
}

/// Takes each file once it has loaded, with the mips it is given, and builds each array once every
/// file of it has loaded or failed: a file that failed is a layer of its stand-in texel. Each file
/// is handled once, so a failure or an unsupported image is reported once.
fn resolve_textures(
    mut textures: ResMut<LandscapeTextures>,
    server: Res<AssetServer>,
    mut images: ResMut<Assets<Image>>,
    mut replaced: EventWriter<LandscapeTexturesReplaced>,
    mut scatter: ResMut<ScatterGround>,
) {
    if !textures.states.contains(&TextureState::Loading) {
        return;
    }
    let textures = &mut *textures;
    for (i, (_, kind, _)) in SOURCES.into_iter().enumerate() {
        let Some(source) = textures.sources[i].as_ref() else {
            continue;
        };
        let path = source.path().map(ToString::to_string).unwrap_or_default();
        textures.states[i] = match server.load_state(source) {
            LoadState::Loaded => {
                let Some(mut image) = images.remove(source) else {
                    continue;
                };
                if add_mips(&mut image, kind) {
                    if let Some(samples) = textures.scatter_samples.get_mut(i) {
                        *samples = scatter_samples(&image, i);
                    }
                    textures.layers[i] = Layer::new(image, kind);
                    TextureState::Ready
                } else {
                    error!("landscape texture {path} is not plain RGBA8, drawing a flat colour");
                    TextureState::Failed
                }
            }
            LoadState::Failed(error) => {
                error!("landscape texture {path} failed to load, drawing a flat colour: {error}");
                TextureState::Failed
            }
            _ => continue,
        };
        textures.sources[i] = None;
    }
    for (array, target) in [(GROUND, textures.ground.id()), (CLIFF, textures.cliff.id())] {
        if textures.states[array.clone()].contains(&TextureState::Loading) {
            continue;
        }
        // the layers are taken, so each array is built once
        let Some((size, levels)) = textures.layers[array.clone()]
            .iter()
            .flatten()
            .map(|layer| (layer.size, layer.levels))
            .next()
        else {
            continue;
        };
        for i in array.clone() {
            let layer = &mut textures.layers[i];
            if layer.as_ref().is_some_and(|layer| layer.size != size) {
                error!(
                    "landscape texture {} is not {size} texels like its array's other layers, drawing a flat colour",
                    SOURCES[i].0
                );
                *layer = None;
                textures.states[i] = TextureState::Failed;
                if let Some(samples) = textures.scatter_samples.get_mut(i) {
                    *samples = None;
                }
            }
        }
        let layers = array.len() as u32;
        let texels = layer_bytes(size, levels) / 4;
        let data = array
            .flat_map(|i| match textures.layers[i].take() {
                Some(layer) => layer.bytes,
                None => {
                    let (_, kind, texel) = SOURCES[i];
                    std::iter::repeat_n(stored(texel, kind), texels)
                        .flatten()
                        .collect()
                }
            })
            .collect();
        // drawn only, never read back: no main-world copy once uploaded
        let image = array_image(size, levels, layers, data, RenderAssetUsages::RENDER_WORLD);
        images.insert(target, image);
        replaced.write(LandscapeTexturesReplaced);
    }
    if scatter.0.is_none() {
        if let [Some(splat), Some(ground), Some(sand)] = &textures.scatter_samples {
            scatter.0 = Some(Arc::new(GroundGreen::from_samples(splat, ground, sand)));
            textures.scatter_samples = Default::default();
        }
    }
}

/// Spacing in metres of the corners at which the flower and reed scatter reads the ground.
const SCATTER_CELL: u32 = 4;
/// Scatter corners along each side of the splat's tile.
const SCATTER_CORNERS: usize = (GROUND_SPLAT_METRES / SCATTER_CELL) as usize;
/// The splat level the scatter reads: one texel per scatter cell.
const SCATTER_SPLAT_LEVEL: u32 = 2;

/// What the flower and reed scatter reads of the ground. None until the splat and both colours
/// have loaded, and for good if one fails: their one-texel stand-ins would read as sand
/// everywhere.
#[derive(Resource, Default, Clone)]
pub(crate) struct ScatterGround(pub(crate) Option<Arc<GroundGreen>>);

/// The green of the splat-weighted ground and sand colour at every 4 m corner of the splat's
/// tile, as the flower and reed scatter reads it: the splat at its 4 m level, the
/// ground and sand colours at their full level and laid at the splat's tiling, not the ground's.
/// The scatter tests that green against its flower and reed limits.
#[derive(Debug, PartialEq)]
pub(crate) struct GroundGreen {
    /// Rows along bevy +z (unity -z), as the textures are laid.
    values: Vec<f32>,
}

impl GroundGreen {
    /// The green at each corner, given its Unity x/z in metres within the first tile.
    #[cfg(test)]
    pub(crate) fn from_fn(green: impl Fn(IVec2) -> f32) -> Self {
        let cell = SCATTER_CELL as i32;
        Self {
            values: (0..SCATTER_CORNERS * SCATTER_CORNERS)
                .map(|i| {
                    let (x, row) = ((i % SCATTER_CORNERS) as i32, (i / SCATTER_CORNERS) as i32);
                    green(IVec2::new(x * cell, -row * cell))
                })
                .collect(),
        }
    }

    /// `splat` holds red and green per corner, `ground` and `sand` their colour's green.
    fn from_samples(splat: &[f32], ground: &[f32], sand: &[f32]) -> Self {
        Self {
            values: (0..SCATTER_CORNERS * SCATTER_CORNERS)
                .map(|i| ground[i] * splat[2 * i] + sand[i] * splat[2 * i + 1])
                .collect(),
        }
    }

    /// The green at a corner, given its Unity x/z in metres (a multiple of 4).
    pub(crate) fn at(&self, unity: IVec2) -> f32 {
        let cell = SCATTER_CELL as i32;
        let corners = SCATTER_CORNERS as i32;
        let x = (unity.x / cell).rem_euclid(corners);
        let row = (-unity.y / cell).rem_euclid(corners);
        self.values[(row * corners + x) as usize]
    }
}

/// What the scatter reads of the splat (`index` 0: red and green per corner) or of the ground or
/// sand colour (1, 2: green per corner). None if the image has too few levels or is not RGBA8.
fn scatter_samples(image: &Image, index: usize) -> Option<Arc<[f32]>> {
    let format = image.texture_descriptor.format;
    if !matches!(
        format,
        TextureFormat::Rgba8Unorm | TextureFormat::Rgba8UnormSrgb
    ) {
        return None;
    }
    let corner = |i: usize| {
        let (x, row) = (i % SCATTER_CORNERS, i / SCATTER_CORNERS);
        Vec2::new(x as f32, row as f32) * (SCATTER_CELL as f32 / GROUND_SPLAT_METRES as f32)
    };
    let corners = 0..SCATTER_CORNERS * SCATTER_CORNERS;
    Some(if index == 0 {
        let level = level_texels(image, SCATTER_SPLAT_LEVEL)?;
        corners
            .flat_map(|i| {
                let uv = corner(i);
                [0, 1].map(|channel| level.bilinear(uv, channel, |texel| texel as f32 / 255.0))
            })
            .collect()
    } else {
        let level = level_texels(image, 0)?;
        let linear = |texel: u8| Srgba::gamma_function(texel as f32 / 255.0);
        corners
            .map(|i| level.bilinear(corner(i), 1, linear))
            .collect()
    })
}

/// One mip level of an RGBA8 image.
struct LevelTexels<'a> {
    texels: &'a [u8],
    width: usize,
    height: usize,
}

fn level_texels(image: &Image, level: u32) -> Option<LevelTexels<'_>> {
    if level >= image.texture_descriptor.mip_level_count {
        return None;
    }
    let data = image.data.as_ref()?;
    let start = layer_bytes(image.size(), level);
    let width = (image.width() as usize >> level).max(1);
    let height = (image.height() as usize >> level).max(1);
    let texels = data.get(start..start + width * height * 4)?;
    Some(LevelTexels {
        texels,
        width,
        height,
    })
}

impl LevelTexels<'_> {
    /// A repeating bilinear sample of one channel at `uv`, as a GPU sampler takes it.
    fn bilinear(&self, uv: Vec2, channel: usize, decode: impl Fn(u8) -> f32) -> f32 {
        let size = Vec2::new(self.width as f32, self.height as f32);
        let position = uv * size - 0.5;
        let base = position.floor();
        let fraction = position - base;
        let texel = |dx: i32, dy: i32| {
            let x = (base.x as i32 + dx).rem_euclid(self.width as i32) as usize;
            let y = (base.y as i32 + dy).rem_euclid(self.height as i32) as usize;
            decode(self.texels[(y * self.width + x) * 4 + channel])
        };
        let top = texel(0, 0) + (texel(1, 0) - texel(0, 0)) * fraction.x;
        let bottom = texel(0, 1) + (texel(1, 1) - texel(0, 1)) * fraction.x;
        top + (bottom - top) * fraction.y
    }
}
#[cfg(test)]
mod tests;
