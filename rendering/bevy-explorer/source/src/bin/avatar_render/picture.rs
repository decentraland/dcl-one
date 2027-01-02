//! What avatar_render and item_render share: the app's avatar plugins, the lens, light and target
//! of a shot, how large to render it, how to turn the render into the picture, and the
//! stdin channel, request IDs and frame pacing for persistent rendering.
//!
//! A shot renders to an `Rgba8UnormSrgb` target that starts transparent black, so the render holds
//! premultiplied colour: where a surface covers part of a pixel (the MSAA resolve at a silhouette)
//! or blends over the empty target (`AlphaMode::Blend`), the colour is the surface's times its
//! alpha. The picture is a straight-alpha PNG.

use std::{
    io::StdinLock,
    path::{Path, PathBuf},
    sync::{mpsc, Mutex},
};

use avatar::{AvatarFailedImages, AvatarLoadFailures};
use bevy::{
    app::HierarchyPropagatePlugin,
    asset::RenderAssetUsages,
    color::Srgba,
    prelude::*,
    render::{
        camera::{RenderTarget, ScalingMode},
        render_resource::{Extent3d, TextureDimension, TextureFormat, TextureUsages},
        view::RenderLayers,
    },
};
use common::structs::{AppConfig, SceneDrivenAnimationFeedback};
use image::{imageops::FilterType, Rgba32FImage};
use platform::default_camera_components;

/// The frame rate of a `--serve` process waiting for a job: enough to pick one up promptly.
pub const IDLE_FPS: usize = 20;

/// Keep blocking reads off the Bevy schedule. One job can wait in the channel and
/// the reader can hold one more. Each renderer handles its own wire format and errors.
pub fn stdin_jobs<T: Send + 'static>(
    read: impl FnOnce(StdinLock<'static>, mpsc::SyncSender<T>) + Send + 'static,
) -> Mutex<mpsc::Receiver<T>> {
    let (sender, receiver) = mpsc::sync_channel(1);
    std::thread::spawn(move || read(std::io::stdin().lock(), sender));
    Mutex::new(receiver)
}

pub fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id != "."
        && id != ".."
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Runs frames uncapped only while a job is active; the scene loop's limiter sleeps the rest.
pub fn pace(active: bool, mut config: ResMut<AppConfig>) {
    let fps = if active {
        common::structs::UNCAPPED_FPS
    } else {
        IDLE_FPS
    };
    // the scene loop reads the target every frame; systems that react to a changed config
    // (settings, caches) must not see a pacing change
    if config.graphics.fps_target != fps {
        config.bypass_change_detection().graphics.fps_target = fps;
    }
}

/// The pictures' flat ambient light, as a camera layer's ambient brightness override. Turned
/// into a brightness as `texture_camera` does for a scene's layer, it is far above one light
/// unit, so the toon shader lights the avatar flat.
pub const AMBIENT_OVERRIDE: f32 = 5.0;
/// The largest side of a picture, and of a render. It bounds the memory of the conversion
/// ([`picture_from_render`] holds about 49 bytes per pixel of the render beside the render
/// itself: 0.8 GB for a render of 4096 x 4096) and the render target, and is within every
/// device's texture size.
pub const MAX_SIDE: u32 = 4096;
/// A render is this many times its picture on a side, or less when its side would pass
/// [`MAX_SIDE`].
const SUPERSAMPLE: u32 = 4;

/// How many times its picture a render of `width` x `height` is on a side: [`SUPERSAMPLE`], or
/// the largest smaller number that keeps each side of the render within [`MAX_SIDE`]. Both sides
/// of a picture are within it, so the factor is at least one.
pub fn supersample_factor(width: u32, height: u32) -> u32 {
    (1..=SUPERSAMPLE)
        .rev()
        .find(|&f| width * f <= MAX_SIDE && height * f <= MAX_SIDE)
        .unwrap_or(1)
}

/// The plugins and assets an avatar wearing items needs in an offline app: the standing idle of
/// the frozen pose ships with these binaries, not with every build, and the booth's layer reaches
/// every wearable mesh under the avatar.
pub fn add_avatar_plugins(app: &mut App) {
    app.world_mut()
        .resource_mut::<bevy::asset::io::embedded::EmbeddedAssetRegistry>()
        .insert_asset(
            PathBuf::from("src/bin/avatar_render/idle_standing.glb"),
            Path::new(avatar::animate::STANDING_IDLE_ASSET),
            include_bytes!("idle_standing.glb").as_slice(),
        );
    app.add_plugins((
        bevy_kira_audio::AudioPlugin,
        livestream_manager::plugin::LivestreamManagerPlugin,
        media::plugin::MediaPlugin,
    ));
    app.add_plugins((
        collectibles::CollectiblesPlugin,
        av::plugin::AVPlayerPlugin,
        avatar::AvatarPlugin,
    ));
    app.init_resource::<SceneDrivenAnimationFeedback>();
    app.add_plugins(HierarchyPropagatePlugin::<RenderLayers>::default());
}

/// An orthographic lens whose frame is `height` metres tall, at the target's aspect, for an eye
/// `distance` metres from the subject's plane. The depth range is kept to `half_range` either side
/// of it: with an orthographic lens's default 0 to 1000 m the depth test no longer orders the
/// centimetres between an avatar's layers.
pub fn ortho(height: f32, distance: f32, half_range: f32) -> Projection {
    OrthographicProjection {
        scaling_mode: ScalingMode::FixedVertical {
            viewport_height: height,
        },
        near: distance - half_range,
        far: distance + half_range,
        ..OrthographicProjection::default_3d()
    }
    .into()
}

/// A transparent render target of `width` x `height` that a camera draws to and a screenshot
/// reads back.
pub fn target_image(images: &mut Assets<Image>, width: u32, height: u32) -> Handle<Image> {
    let mut image = Image::new_fill(
        Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        &[0, 0, 0, 0],
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::all(),
    );
    image.texture_descriptor.usage |= TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC;
    images.add(image)
}

/// A shot's camera: it draws `layer` to `target` as a texture camera does, with the engine's
/// tonemapping, grading and bloom and a flat ambient; no light is spawned. `ambient_brightness` is
/// the graphics settings' own. With `is_active` false the camera draws nothing until it is turned
/// on.
pub fn shot_camera(
    target: Handle<Image>,
    projection: Projection,
    transform: Transform,
    layer: RenderLayers,
    ambient_brightness: i32,
    is_active: bool,
) -> impl Bundle {
    (
        Camera3d::default(),
        Camera {
            hdr: true,
            is_active,
            clear_color: ClearColorConfig::Custom(Color::NONE),
            target: RenderTarget::Image(target.into()),
            ..default()
        },
        projection,
        default_camera_components(),
        // the colour is the global ambient colour, which a layer with no colour override takes
        // and which is white unless a scene tints it. At this brightness the toon and mask
        // shaders light every channel at one (`toon_light` saturates the ambient times 4 once a
        // channel is above 0.05), so the colour does not change the picture
        AmbientLight {
            color: Color::WHITE,
            brightness: texture_camera::layer_ambient_brightness(
                Some(AMBIENT_OVERRIDE),
                1.0,
                ambient_brightness,
            ),
            affects_lightmapped_meshes: false,
        },
        layer,
        transform,
    )
}

/// What the engine left out of an avatar because it failed to load: the failed bodies, wearables
/// and fetches (each sorted), then the failed images, and whether one failure is one a retry
/// cannot fix. `None` when nothing failed, so the avatar is complete.
pub fn load_failures(
    files: Option<&AvatarLoadFailures>,
    images: &[&AvatarFailedImages],
) -> Option<(Vec<String>, bool)> {
    let failed: Vec<String> = files
        .map(AvatarLoadFailures::sorted)
        .into_iter()
        .flatten()
        .flatten()
        .chain(
            images
                .iter()
                .flat_map(|images| images.paths.iter().cloned()),
        )
        .collect();
    if failed.is_empty() {
        return None;
    }
    let definitive = files.is_some_and(AvatarLoadFailures::definitive)
        || images.iter().any(|images| images.definitive);
    Some((failed, definitive))
}

fn srgb_to_linear(value: u8) -> f32 {
    Srgba::gamma_function(f32::from(value) / 255.0)
}

fn linear_to_srgb(linear: f32) -> u8 {
    (Srgba::gamma_function_inverse(linear.clamp(0.0, 1.0)) * 255.0 + 0.5) as u8
}

/// Writes `picture` (RGBA8, `size`) as a PNG at `path` through a temporary file beside it that is
/// renamed into place: a write that is cut short leaves no partial picture at `path`, and no
/// temporary file either.
pub fn save_png(picture: image::RgbaImage, path: &Path) -> Result<(), String> {
    let mut name = path.as_os_str().to_owned();
    name.push(".part");
    let temporary = PathBuf::from(name);
    let result = picture
        .save_with_format(&temporary, image::ImageFormat::Png)
        .map_err(|e| e.to_string())
        .and_then(|()| std::fs::rename(&temporary, path).map_err(|e| e.to_string()));
    if result.is_err() {
        // best effort: the error that matters is the one being returned
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

/// The picture from a render: straight-alpha RGBA8 (sRGB colour) of `size`, from a premultiplied
/// RGBA8 render (sRGB colour) of `render_size`. `size` is `render_size` divided by a whole
/// number, or equal to it.
///
/// - The colour of a pixel at a silhouette is restored first ([`coverage_colours`]).
/// - The filter is Lanczos-3, in linear light, on the premultiplied values: a bright pixel next
///   to a dark one averages to what the eye sees, the glow of a bright wearable keeps its energy,
///   and a transparent pixel adds nothing. Where alpha is 0 the render's colour is dropped:
///   bloom adds light to the empty target outside the silhouette without raising its alpha.
/// - The colour is divided by the alpha: straight out. Alpha of 254/255 and more is 1, so the
///   filter's ringing leaves no translucent ring inside a silhouette. Where alpha is 0 the colour
///   is black.
/// - The filter's ringing also tints the faint pixels outside a silhouette (they take colour
///   from the darker pixels behind it), so the silhouette's colour is restored once more on the
///   picture.
///
/// The tone mapper ran on the premultiplied colour, not on the surface's, so dividing by alpha
/// leaves a translucent surface away from a silhouette a few percent off its opaque colour (up
/// to 11 of 255 at alpha 0.25 and 7 at 0.5 and above, measured on blended swatches over the empty
/// target).
pub fn picture_from_render(render: &[u8], render_size: (u32, u32), size: (u32, u32)) -> Vec<u8> {
    let (rw, rh) = (render_size.0 as usize, render_size.1 as usize);
    assert_eq!(
        render.len(),
        rw * rh * 4,
        "render size does not match its data"
    );
    let linear = premultiplied_linear(render, render_size);
    let shrunk = if size == render_size {
        linear
    } else {
        image::imageops::resize(&linear, size.0, size.1, FilterType::Lanczos3)
    };
    let (w, h) = (size.0 as usize, size.1 as usize);
    let mut alpha = Vec::with_capacity(w * h);
    let mut colour = Vec::with_capacity(w * h);
    for px in shrunk.pixels() {
        let a = (px[3].clamp(0.0, 1.0) * 255.0 + 0.5) as u8;
        alpha.push(match a {
            254..=255 => 255,
            a => a,
        });
        colour.push(match a {
            0 => [0.0; 3],
            254..=255 => [px[0], px[1], px[2]],
            _ => [px[0] / px[3], px[1] / px[3], px[2] / px[3]],
        });
    }
    let restored = coverage_colours(&alpha, &colour, (w, h));
    let mut out = Vec::with_capacity(w * h * 4);
    for i in 0..w * h {
        let c = match (alpha[i], restored[i]) {
            (0, _) => [0.0; 3],
            (_, Some(surface)) => surface,
            (_, None) => colour[i],
        };
        out.extend_from_slice(&[
            linear_to_srgb(c[0]),
            linear_to_srgb(c[1]),
            linear_to_srgb(c[2]),
            alpha[i],
        ]);
    }
    out
}

/// How many pixels in from an opaque pixel the colour of a silhouette pixel is restored.
const COVERAGE_BAND: usize = 3;

/// The colour of the surface at each pixel, where it is known: the opaque pixels' (`colour`,
/// straight linear), and the silhouette's. A silhouette pixel is a partly transparent one beside
/// an empty pixel; its colour is the mean of the known colours of its neighbours, reached from an
/// opaque pixel through at most [`COVERAGE_BAND`] such pixels. A translucent surface elsewhere
/// (beside no empty pixel, or no known one) has none.
fn coverage_colours(
    alpha: &[u8],
    colour: &[[f32; 3]],
    (w, h): (usize, usize),
) -> Vec<Option<[f32; 3]>> {
    let mut surface: Vec<Option<[f32; 3]>> = (0..w * h)
        .map(|i| (alpha[i] == 255).then_some(colour[i]))
        .collect();
    let neighbours = |i: usize| {
        let (x, y) = (i % w, i / w);
        (y.saturating_sub(1)..=(y + 1).min(h - 1)).flat_map(move |ny| {
            (x.saturating_sub(1)..=(x + 1).min(w - 1)).map(move |nx| ny * w + nx)
        })
    };
    for _ in 0..COVERAGE_BAND {
        let mut restored = Vec::new();
        for i in 0..w * h {
            if surface[i].is_some() || alpha[i] == 0 || !neighbours(i).any(|n| alpha[n] == 0) {
                continue;
            }
            let known: Vec<[f32; 3]> = neighbours(i).filter_map(|n| surface[n]).collect();
            if known.is_empty() {
                continue;
            }
            let mean =
                [0, 1, 2].map(|c| known.iter().map(|k| k[c]).sum::<f32>() / known.len() as f32);
            restored.push((i, mean));
        }
        if restored.is_empty() {
            break;
        }
        for (i, colour) in restored {
            surface[i] = Some(colour);
        }
    }
    surface
}

/// The render as premultiplied linear floats, with the colour at a silhouette restored and the
/// colour at alpha 0 dropped.
///
/// The tone mapper ran on the premultiplied colour, the surface's colour times its coverage, so
/// the render's colour at a partly covered pixel is not the coverage times the colour the
/// surface has: dividing it by alpha leaves it brighter, by tens of percent on a dark surface. At
/// a silhouette the surface's colour is known, the opaque neighbours', so the pixel's
/// premultiplied colour is made theirs times its coverage ([`coverage_colours`]).
fn premultiplied_linear(render: &[u8], (w, h): (u32, u32)) -> Rgba32FImage {
    let (w, h) = (w as usize, h as usize);
    let lut: Vec<f32> = (0..=255u8).map(srgb_to_linear).collect();
    let alpha: Vec<u8> = (0..w * h).map(|i| render[i * 4 + 3]).collect();
    let linear_of = |i: usize| [0, 1, 2].map(|c| lut[render[i * 4 + c] as usize]);
    let colour: Vec<[f32; 3]> = (0..w * h).map(linear_of).collect();
    let surface = coverage_colours(&alpha, &colour, (w, h));
    let mut linear = Rgba32FImage::new(w as u32, h as u32);
    for i in 0..w * h {
        // where alpha is 0 the colour is light the bloom added outside the silhouette
        if alpha[i] == 0 {
            continue;
        }
        let a = f32::from(alpha[i]) / 255.0;
        let c = match surface[i] {
            Some(surface) => [0, 1, 2].map(|c| surface[c] * a),
            None => colour[i],
        };
        linear.get_pixel_mut((i % w) as u32, (i / w) as u32).0 = [c[0], c[1], c[2], a];
    }
    linear
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `render` of one colour and alpha, `w` x `h`
    fn solid(w: u32, h: u32, px: [u8; 4]) -> Vec<u8> {
        (0..w * h).flat_map(|_| px).collect()
    }

    /// the render's colour for a surface of `colour` covering `alpha` of a pixel: premultiplied
    /// in linear light
    fn premultiplied(colour: u8, alpha: f32) -> [u8; 4] {
        let c = linear_to_srgb(srgb_to_linear(colour) * alpha);
        [c, c, c, (alpha * 255.0 + 0.5) as u8]
    }

    fn pixel(picture: &[u8], width: usize, x: usize, y: usize) -> [u8; 4] {
        let i = (y * width + x) * 4;
        [picture[i], picture[i + 1], picture[i + 2], picture[i + 3]]
    }

    #[test]
    fn failures_keep_their_order_and_are_definitive_when_one_is() {
        assert_eq!(load_failures(None, &[]), None);
        assert_eq!(
            load_failures(Some(&AvatarLoadFailures::default()), &[]),
            None
        );
        let empty = AvatarFailedImages::default();
        assert_eq!(load_failures(None, &[&empty]), None);

        let may_pass = AvatarFailedImages {
            paths: vec!["b.png".into(), "a.png".into()],
            definitive: false,
        };
        let broken = AvatarFailedImages {
            paths: vec!["c.png".into()],
            definitive: true,
        };
        assert_eq!(
            load_failures(Some(&AvatarLoadFailures::default()), &[&may_pass]),
            Some((vec!["b.png".to_owned(), "a.png".to_owned()], false))
        );
        assert_eq!(
            load_failures(None, &[&may_pass, &broken]),
            Some((
                vec!["b.png".to_owned(), "a.png".to_owned(), "c.png".to_owned()],
                true
            ))
        );
    }

    #[test]
    fn a_render_is_larger_by_four_until_a_limit_says_otherwise() {
        assert_eq!(supersample_factor(256, 512), 4);
        assert_eq!(supersample_factor(1024, 1024), 4);
        // a side of the render would pass the limit, whatever the other side is
        assert_eq!(supersample_factor(2048, 2048), 2);
        assert_eq!(supersample_factor(2048, 256), 2);
        assert_eq!(supersample_factor(1024, 2048), 2);
        assert_eq!(supersample_factor(MAX_SIDE, 256), 1);
        assert_eq!(supersample_factor(256, MAX_SIDE), 1);
        // the largest picture is rendered at its own size, and no render passes the limit
        assert_eq!(supersample_factor(MAX_SIDE, MAX_SIDE), 1);
        for (w, h) in [(1, 1), (333, 4000), (4096, 1), (1500, 1500), (1025, 1025)] {
            let f = supersample_factor(w, h);
            assert!(w * f <= MAX_SIDE && h * f <= MAX_SIDE, "{w} x {h} at {f}");
        }
    }

    #[test]
    fn a_picture_is_saved_whole_or_not_at_all() {
        let dir = std::env::temp_dir().join(format!("avatar_render_save_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let picture = || image::RgbaImage::from_pixel(3, 2, image::Rgba([1, 2, 3, 4]));

        let path = dir.join("a.png");
        save_png(picture(), &path).unwrap();
        assert_eq!(image::open(&path).unwrap().to_rgba8(), picture());
        assert!(!dir.join("a.png.part").exists());

        // a destination that cannot be written: an error, nothing at it, no temporary file
        let blocked = dir.join("missing").join("b.png");
        assert!(save_png(picture(), &blocked).is_err());
        assert!(!blocked.exists());
        assert!(!dir.join("missing").join("b.png.part").exists());
        // a rename that fails: the destination is a directory
        let directory = dir.join("c.png");
        std::fs::create_dir(&directory).unwrap();
        assert!(save_png(picture(), &directory).is_err());
        assert!(!dir.join("c.png.part").exists());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_flat_opaque_render_keeps_its_colour() {
        let render = solid(16, 16, [200, 100, 50, 255]);
        let picture = picture_from_render(&render, (16, 16), (4, 4));
        assert_eq!(picture.len(), 4 * 4 * 4);
        for px in picture.as_chunks::<4>().0 {
            assert_eq!(px, &[200, 100, 50, 255]);
        }
    }

    #[test]
    fn colour_is_averaged_in_linear_light() {
        // a black and a white pixel average to half the light, sRGB 188, not sRGB 128
        let render = [0, 0, 0, 255, 255, 255, 255, 255];
        let picture = picture_from_render(&render, (2, 1), (1, 1));
        assert!(picture[0].abs_diff(188) <= 2, "{}", picture[0]);
        assert_eq!(picture[3], 255);
    }

    #[test]
    fn a_translucent_surface_is_not_darkened_by_its_alpha() {
        // a blended surface of sRGB 200 at alpha 0.5 alone on the empty target: the render holds
        // half its light. The picture holds the surface's colour at alpha 0.5, within what the
        // tone mapper's work on the half colour leaves (a few levels)
        let render = solid(8, 8, premultiplied(200, 0.5));
        let picture = picture_from_render(&render, (8, 8), (8, 8));
        let px = pixel(&picture, 8, 4, 4);
        assert_eq!(px[3], 128);
        assert!(px[0].abs_diff(200) <= 2, "{px:?}");
        // also when shrunk
        let picture = picture_from_render(&render, (8, 8), (2, 2));
        let px = pixel(&picture, 2, 1, 1);
        assert_eq!(px[3], 128);
        assert!(px[0].abs_diff(200) <= 2, "{px:?}");
    }

    #[test]
    fn a_silhouette_pixel_takes_the_surfaces_colour() {
        // opaque 180 on the left, a pixel half covered (the render's colour is darker: the tone
        // mapper saw half the light), then empty
        let mut render = Vec::new();
        for _ in 0..3 {
            render.extend_from_slice(&[180, 180, 180, 255]);
            render.extend_from_slice(&[100, 100, 100, 128]);
            render.extend_from_slice(&[0, 0, 0, 0]);
        }
        let picture = picture_from_render(&render, (3, 3), (3, 3));
        assert_eq!(pixel(&picture, 3, 1, 1), [180, 180, 180, 128]);
    }

    #[test]
    fn a_thin_feature_takes_the_surfaces_colour_along_its_length() {
        // a line one pixel thick: opaque 180, then two partly covered pixels with empty ones
        // above and below, then empty
        let empty = [0u8; 16];
        let mut render = Vec::new();
        render.extend_from_slice(&empty);
        render.extend_from_slice(&[
            180, 180, 180, 255, 120, 120, 120, 192, 80, 80, 80, 96, 0, 0, 0, 0,
        ]);
        render.extend_from_slice(&empty);
        let picture = picture_from_render(&render, (4, 3), (4, 3));
        assert_eq!(pixel(&picture, 4, 1, 1), [180, 180, 180, 192]);
        assert_eq!(pixel(&picture, 4, 2, 1), [180, 180, 180, 96]);
    }

    #[test]
    fn a_translucent_pixel_away_from_opaque_ones_is_not_overwritten() {
        // opaque, a gap of empty pixels, then a half translucent pixel with no opaque neighbour:
        // it is not at a silhouette, so its colour is not replaced by the opaque one's
        let mut render = Vec::new();
        render.extend_from_slice(&[180, 180, 180, 255]);
        render.extend_from_slice(&[0, 0, 0, 0]);
        render.extend_from_slice(&[0, 0, 0, 0]);
        render.extend_from_slice(&premultiplied(60, 0.5));
        let picture = picture_from_render(&render, (4, 1), (4, 1));
        let px = pixel(&picture, 4, 3, 0);
        assert!(px[0].abs_diff(60) <= 2, "{px:?}");
    }

    #[test]
    fn colour_where_alpha_is_zero_is_dropped_and_does_not_leak() {
        // a glow's light on the empty target (alpha 0) beside an opaque pixel
        let render = [180, 180, 180, 255, 255, 255, 255, 0];
        let picture = picture_from_render(&render, (2, 1), (2, 1));
        assert_eq!(pixel(&picture, 2, 0, 0), [180, 180, 180, 255]);
        assert_eq!(pixel(&picture, 2, 1, 0), [0, 0, 0, 0]);
        // shrunk, the glow's colour adds nothing to the pixel that has the silhouette
        let shrunk = picture_from_render(&render, (2, 1), (1, 1));
        assert!(shrunk[0].abs_diff(180) <= 2, "{shrunk:?}");
    }

    #[test]
    fn an_alpha_of_254_is_opaque() {
        // the filter's ringing leaves an alpha a step below 1 inside a silhouette, which would
        // count as translucent
        let c = linear_to_srgb(srgb_to_linear(150) * 254.0 / 255.0);
        let render = [c, c, c, 254];
        let picture = picture_from_render(&render, (1, 1), (1, 1));
        assert_eq!(picture[3], 255);
        assert!(picture[0].abs_diff(150) <= 2, "{picture:?}");
    }
}
