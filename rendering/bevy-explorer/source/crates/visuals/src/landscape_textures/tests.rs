use bevy::{
    asset::io::embedded::EmbeddedAssetRegistry,
    ecs::event::EventCursor,
    image::{ImageAddressMode, ImageFilterMode, ImageSampler},
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
};

use super::*;
use pipeline_test::update_until;

fn app() -> App {
    let mut app = App::new();
    app.add_plugins((
        MinimalPlugins,
        AssetPlugin::default(),
        ImagePlugin::default(),
        assets::EmbedAssetsPlugin,
        LandscapeTexturesPlugin,
    ));
    app.finish();
    app.cleanup();
    app
}

/// The files of the textures still loading.
fn loading(app: &App) -> Vec<String> {
    let textures = app.world().resource::<LandscapeTextures>();
    textures
        .states
        .iter()
        .zip(&textures.sources)
        .filter(|(state, _)| **state == TextureState::Loading)
        .map(|(_, source)| format!("{:?}", source.as_ref().and_then(Handle::path)))
        .collect()
}

/// Updates until every texture has loaded or failed.
fn settle(app: &mut App) -> LandscapeTextures {
    update_until(app, |app| loading(app));
    app.world().resource::<LandscapeTextures>().clone()
}

/// The bytes of every level of one layer.
fn full_layer_bytes() -> usize {
    layer_bytes(LAYER_SIZE, 11)
}

/// What a sample of a stored texel returns, in steps of 255.
fn sampled(texel: &[u8]) -> Vec3 {
    Vec3::from_array(
        [0, 1, 2].map(|channel| Srgba::gamma_function(f32::from(texel[channel]) / 255.0) * 255.0),
    )
}

/// Every texture loads from the embedded assets into its layer of the array materials bind, with
/// a full mip chain; the arrays have the colours' format and the tiling sampler.
#[test]
fn ground_assets_load_embedded() {
    let mut app = app();
    let textures = settle(&mut app);
    assert_eq!(load_state(&textures), "loaded");
    let images = app.world().resource::<Assets<Image>>();
    for (handle, array) in [(&textures.ground, GROUND), (&textures.cliff, CLIFF)] {
        let image = images.get(handle).unwrap();
        assert_eq!(image.size(), LAYER_SIZE, "{array:?}");
        assert_eq!(
            image.texture_descriptor.size.depth_or_array_layers as usize,
            array.len()
        );
        assert_eq!(image.texture_descriptor.mip_level_count, 11, "{array:?}");
        assert_eq!(
            image.data.as_ref().unwrap().len(),
            full_layer_bytes() * array.len(),
            "{array:?}"
        );
        assert_eq!(
            image.texture_descriptor.format,
            TextureFormat::Rgba8UnormSrgb,
            "{array:?}"
        );
        let ImageSampler::Descriptor(sampler) = &image.sampler else {
            panic!("{array:?}: default sampler");
        };
        assert!(
            matches!(
                (
                    sampler.address_mode_u,
                    sampler.address_mode_v,
                    sampler.mag_filter,
                    sampler.min_filter,
                    sampler.mipmap_filter
                ),
                (
                    ImageAddressMode::Repeat,
                    ImageAddressMode::Repeat,
                    ImageFilterMode::Linear,
                    ImageFilterMode::Linear,
                    ImageFilterMode::Linear
                )
            ),
            "{array:?}: {sampler:?}"
        );
    }
    // the last level of each layer is its file's mean: the cliff's normal points out of the rock,
    // and the splat's blue and alpha are empty
    let last_texel = |handle: &Handle<Image>, layer: usize| {
        let data = images.get(handle).unwrap().data.as_ref().unwrap();
        data[(layer + 1) * full_layer_bytes() - 4..(layer + 1) * full_layer_bytes()].to_vec()
    };
    let normal =
        sampled(&last_texel(&textures.cliff, CLIFF_NORMAL - CLIFF.start)) / 255.0 * 2.0 - Vec3::ONE;
    assert!(normal.z > 0.9 && normal.xy().length() < 0.2, "{normal}");
    let splat = last_texel(&textures.ground, SPLAT - GROUND.start);
    assert_eq!(splat[2..], [0, 0]);
    assert!(splat[0] > splat[1], "{splat:?}");
}

/// Before any file has loaded, every bound array already holds a one-texel stand-in for each of
/// its layers, so the ground and cliffs draw from the first frame.
#[test]
fn stand_ins_are_bound_from_the_start() {
    let app = app();
    let textures = app.world().resource::<LandscapeTextures>();
    assert_eq!(load_state(textures), "loading");
    let images = app.world().resource::<Assets<Image>>();
    for (handle, array) in [(&textures.ground, GROUND), (&textures.cliff, CLIFF)] {
        let image = images.get(handle).unwrap();
        assert_eq!(image.size(), UVec2::ONE);
        let texels = image.data.as_ref().unwrap().chunks(4);
        assert_eq!(texels.len(), array.len());
        for (stored, (path, kind, texel)) in texels.zip(&SOURCES[array]) {
            if *kind == TexelKind::Colour {
                assert_eq!(stored, texel, "{path}");
            } else {
                let error = (sampled(stored) - sampled_as_stored(texel)).abs();
                assert!(error.max_element() < 1.03, "{path}: {error}");
                assert_eq!(stored[3], texel[3], "{path}");
            }
        }
    }
}

/// The value a texel of data stands for, in steps of 255.
fn sampled_as_stored(texel: &[u8; 4]) -> Vec3 {
    Vec3::new(texel[0].into(), texel[1].into(), texel[2].into())
}

/// Data and normals are stored so that a sample of the sRGB array returns the value the file
/// holds; colours and every alpha are stored as the file holds them.
#[test]
fn data_layers_sample_as_their_files_hold_them() {
    for byte in 0..=255u8 {
        let texel = [byte, 255 - byte, byte / 2, byte];
        for kind in [TexelKind::Data, TexelKind::Normal] {
            let stored = stored(texel, kind);
            let error = (sampled(&stored) - sampled_as_stored(&texel))
                .abs()
                .max_element();
            assert!(error < 1.03, "{texel:?} {kind:?}: {error}");
            assert_eq!(stored[3], byte);
        }
        assert_eq!(stored(texel, TexelKind::Colour), texel);
    }
    let file = image(1, &[[128, 128, 255, 7]], TextureFormat::Rgba8Unorm);
    let layer = Layer::new(file, TexelKind::Normal).unwrap();
    assert_eq!(layer.bytes, stored([128, 128, 255, 7], TexelKind::Normal));
}

/// An app whose texture `index` loads from `path` instead of its own file, once every texture has
/// loaded or failed.
fn settled_with(index: usize, path: &'static str) -> (App, LandscapeTextures) {
    let mut app = App::new();
    app.add_plugins((
        MinimalPlugins,
        AssetPlugin::default(),
        ImagePlugin::default(),
        assets::EmbedAssetsPlugin,
    ));
    app.world_mut()
        .resource_mut::<EmbeddedAssetRegistry>()
        .insert_asset(
            "broken.jpg".into(),
            std::path::Path::new("landscape/test/broken.jpg"),
            b"not an image".as_slice(),
        );
    let mut paths = SOURCES.map(|(path, _, _)| path);
    paths[index] = path;
    let textures = LandscapeTextures::load(app.world_mut(), paths);
    app.insert_resource(textures)
        .add_plugins(LandscapeTexturesPlugin);
    app.finish();
    app.cleanup();
    let textures = settle(&mut app);
    (app, textures)
}

/// The layers of the ground array, each with every level.
fn ground_layers<'a>(app: &'a App, textures: &LandscapeTextures) -> Vec<&'a [u8]> {
    let images = app.world().resource::<Assets<Image>>();
    let array = images.get(&textures.ground).unwrap();
    assert_eq!(array.size(), LAYER_SIZE);
    let layers: Vec<&[u8]> = array
        .data
        .as_ref()
        .unwrap()
        .chunks(full_layer_bytes())
        .collect();
    assert_eq!(layers.len(), GROUND.len());
    layers
}

/// A file that is not `LAYER_SIZE` large cannot be a layer: whichever layer of the array it is,
/// it alone is its flat stand-in and the other layers keep their files, `ScatterGround` stays
/// unset, and the debug reading says so.
#[test]
fn a_texture_of_another_size_is_a_flat_layer() {
    for odd in GROUND {
        // 512 texels a side
        let (app, textures) = settled_with(odd, "trees/terrain_color.jpg");
        assert_eq!(load_state(&textures), "failed");
        assert!(app.world().resource::<ScatterGround>().0.is_none());
        let layers = ground_layers(&app, &textures);
        let (path, kind, texel) = SOURCES[odd];
        let stand_in = stored(texel, kind);
        assert!(
            layers[odd].chunks(4).all(|texel| texel == stand_in),
            "{path}"
        );
        for loaded in GROUND.filter(|&layer| layer != odd) {
            let first = &layers[loaded][..4];
            assert!(
                layers[loaded].chunks(4).any(|texel| texel != first),
                "{} is flat beside a {path} of another size",
                SOURCES[loaded].0
            );
        }
    }
}

/// A file that does not decode leaves its flat stand-in as its layer of the array the materials
/// bind, and the debug reading says so; the other textures still load.
#[test]
fn a_texture_that_fails_keeps_its_flat_stand_in() {
    let (mut app, textures) = settled_with(GROUND_COLOUR, "test/broken.jpg");
    assert_eq!(load_state(&textures), "failed");
    let ground = crate::terrain::TerrainExtension::new(&textures).ground_textures;
    assert_eq!(ground, textures.ground);
    let layers = ground_layers(&app, &textures);
    assert!(layers[GROUND_COLOUR]
        .chunks(4)
        .all(|texel| texel == FLAT_GROUND));
    for loaded in [SPLAT, SAND_COLOUR] {
        let first = &layers[loaded][..4];
        assert!(layers[loaded].chunks(4).any(|texel| texel != first));
    }
    // resolved once: later frames leave it alone
    let changed = app
        .world()
        .resource::<Assets<Image>>()
        .get(&ground)
        .cloned();
    app.update();
    assert_eq!(
        app.world()
            .resource::<Assets<Image>>()
            .get(&ground)
            .map(|image| image.data.clone()),
        changed.map(|image| image.data)
    );
}

fn image(size: u32, texels: &[[u8; 4]], format: TextureFormat) -> Image {
    Image::new(
        Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        texels.iter().flatten().copied().collect(),
        format,
        RenderAssetUsages::all(),
    )
}

/// The level after the top one, as RGBA bytes.
fn second_level(image: &Image) -> &[u8] {
    let top = (image.width() * image.height() * 4) as usize;
    let next = ((image.width() / 2) * (image.height() / 2) * 4) as usize;
    &image.data.as_ref().unwrap()[top..top + next]
}

/// A black and white checker averages to half the light, not half the sRGB code value.
#[test]
fn colour_mips_average_in_linear_light() {
    let black = [0, 0, 0, 255];
    let white = [255, 255, 255, 255];
    let mut checker = image(
        2,
        &[black, white, white, black],
        TextureFormat::Rgba8UnormSrgb,
    );
    add_mips(&mut checker, TexelKind::Colour);
    assert_eq!(checker.texture_descriptor.mip_level_count, 2);
    let half = (Srgba::gamma_function_inverse(0.5) * 255.0).round() as u8;
    assert_eq!(second_level(&checker), &[half, half, half, 255]);
}

/// Data such as the splat weights averages as stored.
#[test]
fn data_mips_average_as_stored() {
    let mut splat = image(
        2,
        &[
            [255, 0, 0, 0],
            [0, 255, 0, 0],
            [255, 0, 0, 0],
            [255, 0, 0, 0],
        ],
        TextureFormat::Rgba8Unorm,
    );
    add_mips(&mut splat, TexelKind::Data);
    assert_eq!(second_level(&splat), &[191, 64, 0, 0]);
}

/// Opposed tilts average to a straight-up normal of unit length rather than a short one.
#[test]
fn normal_mips_stay_unit_length() {
    let encode = |v: Vec3| {
        let v = (v.normalize() * 0.5 + Vec3::splat(0.5)) * 255.0;
        [v.x.round() as u8, v.y.round() as u8, v.z.round() as u8, 255]
    };
    let east = encode(Vec3::new(0.6, 0.0, 0.8));
    let west = encode(Vec3::new(-0.6, 0.0, 0.8));
    let mut normals = image(2, &[east, west, west, east], TextureFormat::Rgba8Unorm);
    add_mips(&mut normals, TexelKind::Normal);
    let texel = second_level(&normals);
    let decoded =
        Vec3::new(texel[0] as f32, texel[1] as f32, texel[2] as f32) / 255.0 * 2.0 - Vec3::ONE;
    assert!((decoded.length() - 1.0).abs() < 0.01, "{decoded}");
    assert!(decoded.z > 0.99, "{decoded}");
}

/// A non-square image halves each side until both reach one texel.
#[test]
fn mips_run_down_to_one_texel() {
    let mut wide = Image::new_fill(
        Extent3d {
            width: 8,
            height: 2,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        &[10, 20, 30, 40],
        TextureFormat::Rgba8Unorm,
        RenderAssetUsages::all(),
    );
    add_mips(&mut wide, TexelKind::Data);
    assert_eq!(wide.texture_descriptor.mip_level_count, 4);
    // 8x2, 4x1, 2x1, 1x1
    assert_eq!(wide.data.as_ref().unwrap().len(), (16 + 4 + 2 + 1) * 4);
    assert!(wide
        .data
        .as_ref()
        .unwrap()
        .chunks(4)
        .all(|texel| texel == [10, 20, 30, 40]));
}

/// Frames since the last call in which `Events<E>` gained an event matching `keep`.
fn read_new<E: Event>(app: &App, cursor: &mut EventCursor<E>, keep: impl Fn(&E) -> bool) -> bool {
    let events = app.world().resource::<Events<E>>();
    cursor.read(events).filter(|event| keep(event)).count() > 0
}

fn modified<M: Asset>(event: &AssetEvent<M>) -> bool {
    matches!(event, AssetEvent::Modified { .. })
}

/// A prepared material keeps the texture views it was prepared with, so every material that binds
/// the landscape textures is touched (modified) in each frame in which a texture replaced its
/// stand-in, and in no other frame.
#[test]
fn materials_are_touched_when_a_texture_is_replaced() {
    use crate::{
        coast::{self, CliffMaterial},
        grass::{grass_base, GrassExtension, GrassMaterial},
        terrain::{TerrainExtension, TerrainFlatMaterial, TerrainParams},
    };

    let mut app = app();
    app.init_asset::<TerrainFlatMaterial>()
        .init_asset::<GrassMaterial>()
        .init_asset::<CliffMaterial>();
    rebind_on_replace::<GrassMaterial>(&mut app);
    rebind_on_replace::<TerrainFlatMaterial>(&mut app);
    rebind_on_replace::<CliffMaterial>(&mut app);
    let textures = app.world().resource::<LandscapeTextures>().clone();
    let world = app.world_mut();
    // held, so the materials stay alive
    let _flat = world
        .resource_mut::<Assets<TerrainFlatMaterial>>()
        .add(TerrainFlatMaterial {
            base: StandardMaterial {
                alpha_mode: AlphaMode::Mask(0.5),
                ..default()
            },
            extension: TerrainExtension::new(&textures),
        });
    let _grass = world
        .resource_mut::<Assets<GrassMaterial>>()
        .add(GrassMaterial {
            base: grass_base(),
            extension: GrassExtension::new(&textures, TerrainParams::default(), true),
        });
    let _cliff = world
        .resource_mut::<Assets<CliffMaterial>>()
        .add(coast::cliff_material(&textures));

    let mut replaced = EventCursor::<LandscapeTexturesReplaced>::default();
    let mut flat = EventCursor::<AssetEvent<TerrainFlatMaterial>>::default();
    let mut grass = EventCursor::<AssetEvent<GrassMaterial>>::default();
    let mut cliff = EventCursor::<AssetEvent<CliffMaterial>>::default();
    // quiet frames are counted once every texture has loaded, when nothing is left to replace
    let (mut frames_replaced, mut frames_quiet) = (0, 0);
    update_until(&mut app, |app| {
        let was_replaced = read_new(app, &mut replaced, |_| true);
        let touched = [
            read_new(app, &mut flat, modified),
            read_new(app, &mut grass, modified),
            read_new(app, &mut cliff, modified),
        ];
        assert_eq!(touched, [was_replaced; 3]);
        let still_loading = loading(app);
        if was_replaced {
            frames_replaced += 1;
        } else if still_loading.is_empty() {
            frames_quiet += 1;
        }
        if still_loading.is_empty() && frames_quiet <= 3 {
            vec![format!("quiet frames after loading: {frames_quiet} of 4")]
        } else {
            still_loading
        }
    });
    assert_eq!(
        load_state(app.world().resource::<LandscapeTextures>()),
        "loaded"
    );
    assert!(frames_replaced > 0 && frames_quiet > 3);
}

/// The scatter's ground repeats with the splat, every 1024 m, and its rows run along Unity -z as
/// the textures are laid.
#[test]
fn scatter_ground_repeats_with_the_splat() {
    let green = GroundGreen::from_fn(|corner| (corner.x + 1000 * corner.y) as f32);
    assert_eq!(green.at(IVec2::new(8, -12)), (8 - 12_000) as f32);
    for corner in [IVec2::new(8, -12), IVec2::new(-516, 1000), IVec2::new(4, 4)] {
        for tiles in [IVec2::new(1, 0), IVec2::new(-3, 2), IVec2::new(0, -7)] {
            assert_eq!(
                green.at(corner + tiles * 1024),
                green.at(corner),
                "{corner} {tiles}"
            );
        }
    }
}

/// The scatter's ground is read from the loaded files: no stand-in is ever read, and on the real
/// ground most corners grow flowers and some, on the sand, reeds.
#[test]
fn scatter_ground_is_read_from_the_loaded_files() {
    let mut app = app();
    assert!(app.world().resource::<ScatterGround>().0.is_none());
    settle(&mut app);
    let ground = app.world().resource::<ScatterGround>().0.clone().unwrap();
    let corners: Vec<f32> = (0..256)
        .flat_map(|row| (0..256).map(move |x| IVec2::new(x * 4, -row * 4)))
        .map(|corner| ground.at(corner))
        .collect();
    let flowers = corners.iter().filter(|green| **green < 0.08).count();
    let reeds = corners.iter().filter(|green| **green > 0.1).count();
    assert!(flowers > corners.len() / 2, "{flowers} flower corners");
    assert!(
        reeds > 0 && reeds < corners.len() / 4,
        "{reeds} reed corners"
    );
}
