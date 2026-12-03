//! What an NFT's `image_url` holds, told by its `Content-Type`: a still image, an animated GIF
//! or WebP the engine decodes, or a video the av players play. `animation_url` is never read.
//! OpenSea's image CDN serves a GIF token's `.gif` as an animated WebP, so both formats animate.

use std::{
    io::Cursor,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use bevy::prelude::*;
use image::{
    codecs::{gif::GifDecoder, webp::WebPDecoder},
    imageops::FilterType,
    AnimationDecoder, Frames, ImageFormat, RgbaImage,
};

/// Where a probe sends an NFT.
pub enum NftMedia {
    /// A still image, or a probe that couldn't tell: the image loader reads the URL, as before.
    Image,
    /// An animated GIF or WebP, decoded: one frame when its frames didn't fit.
    Animated(AnimatedFrames),
    /// A `video/*` URL for an engine video player.
    Video(String),
}

/// The largest GIF or WebP the engine downloads to animate.
pub const MAX_ANIMATION_SOURCE_BYTES: usize = 32 * 1024 * 1024;
/// The decoded RGBA bytes one animation may keep.
pub const ANIMATION_FRAME_BUDGET: usize = 48 * 1024 * 1024;
/// The decoded RGBA bytes every animation together may keep.
pub const ANIMATION_TOTAL_BUDGET: usize = 256 * 1024 * 1024;
/// The longest side a decoded frame starts at; halved while the frames don't fit.
const ANIMATION_MAX_SIDE: u32 = 512;
/// The shortest longest-side a frame is halved to before an animation keeps its first frame.
const ANIMATION_MIN_SIDE: u32 = 64;
/// Browsers show a frame with a delay of 10 ms or less for 100 ms, and animations are made for
/// them.
const SHORT_FRAME_DELAY: Duration = Duration::from_millis(10);
const DEFAULT_FRAME_DELAY: Duration = Duration::from_millis(100);

pub struct AnimatedFrames {
    pub width: u32,
    pub height: u32,
    /// RGBA8 pixels and how long each frame shows.
    pub frames: Vec<(Vec<u8>, Duration)>,
}

impl AnimatedFrames {
    pub fn bytes(&self) -> usize {
        self.frames.iter().map(|(pixels, _)| pixels.len()).sum()
    }

    /// Keeps the first frame only.
    pub fn still(mut self) -> Self {
        self.frames.truncate(1);
        self
    }
}

/// The type a `Content-Type` names: image or video, with the formats that can animate apart.
#[derive(Debug, PartialEq, Eq)]
pub enum ContentKind {
    Animatable,
    Image,
    Video,
    Unknown,
}

pub fn content_kind(content_type: Option<&str>) -> ContentKind {
    let Some(content_type) = content_type else {
        return ContentKind::Unknown;
    };
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if mime == "image/gif" || mime == "image/webp" {
        ContentKind::Animatable
    } else if mime.starts_with("image/") {
        ContentKind::Image
    } else if mime.starts_with("video/") {
        ContentKind::Video
    } else {
        ContentKind::Unknown
    }
}

/// Asks the URL's type and fetches what may animate. Any failure, a still GIF or WebP, and a type
/// that is neither image nor video, keep the image loader's read of the URL.
pub async fn probe(client: reqwest::Client, url: String) -> NftMedia {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://")) {
        return NftMedia::Image;
    }

    let head = client
        .head(&url)
        .timeout(Duration::from_secs(30))
        .send()
        .await;
    let content_type = match head {
        Ok(response) if response.status().is_success() => response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned),
        Ok(response) => {
            debug!("nft media probe {url}: status {}", response.status());
            return NftMedia::Image;
        }
        Err(e) => {
            debug!("nft media probe {url}: {e}");
            return NftMedia::Image;
        }
    };

    match content_kind(content_type.as_deref()) {
        ContentKind::Video => NftMedia::Video(url),
        ContentKind::Animatable => match fetch_animation(&client, &url).await {
            Ok(Some(frames)) => NftMedia::Animated(frames),
            Ok(None) => NftMedia::Image,
            Err(e) => {
                debug!("nft animation {url}: {e}");
                NftMedia::Image
            }
        },
        ContentKind::Image | ContentKind::Unknown => NftMedia::Image,
    }
}

async fn fetch_animation(
    client: &reqwest::Client,
    url: &str,
) -> Result<Option<AnimatedFrames>, String> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("status {}", response.status()));
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_ANIMATION_SOURCE_BYTES as u64)
    {
        return Err("larger than the animation source limit".to_owned());
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > MAX_ANIMATION_SOURCE_BYTES {
        return Err("larger than the animation source limit".to_owned());
    }
    decode_animation(&bytes, ANIMATION_FRAME_BUDGET)
}

/// The frames of an animated GIF or WebP, told by its bytes; `None` for one that doesn't
/// animate (a single-frame GIF, a still WebP or another format), which the image loader draws.
pub fn decode_animation(bytes: &[u8], budget: usize) -> Result<Option<AnimatedFrames>, String> {
    let frames = match image::guess_format(bytes) {
        Ok(ImageFormat::Gif) => GifDecoder::new(Cursor::new(bytes))
            .map_err(|e| e.to_string())?
            .into_frames(),
        Ok(ImageFormat::WebP) => {
            let decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
            if !decoder.has_animation() {
                return Ok(None);
            }
            decoder.into_frames()
        }
        _ => return Ok(None),
    };
    let frames = decode_frames(frames, budget)?;
    Ok((frames.frames.len() > 1).then_some(frames))
}

/// Decodes every frame, composited to the full canvas, at a size where all of them fit in
/// `budget` bytes. Frames start with their longest side at most [`ANIMATION_MAX_SIDE`] and are
/// halved while they don't fit; below [`ANIMATION_MIN_SIDE`] only the first frame is kept.
fn decode_frames(decoded: Frames, budget: usize) -> Result<AnimatedFrames, String> {
    let mut side = ANIMATION_MAX_SIDE;
    let mut canvas: Option<(u32, u32)> = None;
    let mut size: Option<(u32, u32)> = None;
    let mut frames: Vec<(RgbaImage, Duration)> = Vec::new();
    let mut total = 0usize;

    for frame in decoded {
        let frame = frame.map_err(|e| e.to_string())?;
        let (numer, denom) = frame.delay().numer_denom_ms();
        let delay = Duration::from_secs_f64(numer as f64 / denom.max(1) as f64 / 1000.0);
        let delay = if delay <= SHORT_FRAME_DELAY {
            DEFAULT_FRAME_DELAY
        } else {
            delay
        };

        let buffer = frame.into_buffer();
        let original = *canvas.get_or_insert(buffer.dimensions());
        let (width, height) = *size.get_or_insert_with(|| fit(original, side));
        let pixels = scale(buffer, width, height);
        total += pixels.as_raw().len();
        frames.push((pixels, delay));

        while total > budget {
            if side / 2 < ANIMATION_MIN_SIDE {
                frames.truncate(1);
                return Ok(into_frames(frames, size));
            }
            side /= 2;
            let (width, height) = fit(original, side);
            size = Some((width, height));
            total = 0;
            for (pixels, _) in frames.iter_mut() {
                *pixels = scale(std::mem::take(pixels), width, height);
                total += pixels.as_raw().len();
            }
        }
    }

    if frames.is_empty() {
        return Err("no frames".to_owned());
    }
    Ok(into_frames(frames, size))
}

fn into_frames(frames: Vec<(RgbaImage, Duration)>, size: Option<(u32, u32)>) -> AnimatedFrames {
    let (width, height) = size.unwrap_or((1, 1));
    AnimatedFrames {
        width,
        height,
        frames: frames
            .into_iter()
            .map(|(pixels, delay)| (pixels.into_raw(), delay))
            .collect(),
    }
}

/// `dims` scaled so its longest side is at most `side`, keeping the aspect ratio.
fn fit((width, height): (u32, u32), side: u32) -> (u32, u32) {
    let longest = width.max(height).max(1);
    if longest <= side {
        return (width.max(1), height.max(1));
    }
    let scale = side as f64 / longest as f64;
    (
        ((width as f64 * scale).round() as u32).max(1),
        ((height as f64 * scale).round() as u32).max(1),
    )
}

fn scale(image: RgbaImage, width: u32, height: u32) -> RgbaImage {
    if image.dimensions() == (width, height) {
        image
    } else {
        image::imageops::resize(&image, width, height, FilterType::Triangle)
    }
}

/// The decoded bytes the animated GIFs hold, against [`ANIMATION_TOTAL_BUDGET`].
#[derive(Resource, Clone, Default)]
pub struct AnimationBudget(Arc<AtomicUsize>);

impl AnimationBudget {
    /// Holds `bytes` while the returned guard lives, or `None` when they would pass the budget.
    pub fn reserve(&self, bytes: usize) -> Option<AnimationReservation> {
        self.0
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |held| {
                held.checked_add(bytes)
                    .filter(|total| *total <= ANIMATION_TOTAL_BUDGET)
            })
            .ok()
            .map(|_| AnimationReservation {
                budget: self.0.clone(),
                bytes,
            })
    }

    pub fn held(&self) -> usize {
        self.0.load(Ordering::SeqCst)
    }
}

pub struct AnimationReservation {
    budget: Arc<AtomicUsize>,
    bytes: usize,
}

impl Drop for AnimationReservation {
    fn drop(&mut self) {
        self.budget.fetch_sub(self.bytes, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::gif::GifEncoder, Delay, Frame, Rgba};

    fn gif(frames: usize, side: u32, delay_ms: u32) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = GifEncoder::new(&mut out);
            encoder
                .encode_frames((0..frames).map(|i| {
                    let shade = (i * 40 % 255) as u8;
                    Frame::from_parts(
                        RgbaImage::from_pixel(side, side, Rgba([shade, 0, 0, 255])),
                        0,
                        0,
                        Delay::from_numer_denom_ms(delay_ms, 1),
                    )
                }))
                .unwrap();
        }
        out
    }

    #[test]
    fn content_types_route_images_videos_and_what_may_animate() {
        assert_eq!(content_kind(Some("image/gif")), ContentKind::Animatable);
        assert_eq!(
            content_kind(Some("IMAGE/GIF; charset=x")),
            ContentKind::Animatable
        );
        assert_eq!(content_kind(Some("image/webp")), ContentKind::Animatable);
        assert_eq!(content_kind(Some("image/png")), ContentKind::Image);
        assert_eq!(content_kind(Some("image/ktx2")), ContentKind::Image);
        assert_eq!(content_kind(Some("video/mp4")), ContentKind::Video);
        assert_eq!(
            content_kind(Some("application/octet-stream")),
            ContentKind::Unknown
        );
        assert_eq!(content_kind(None), ContentKind::Unknown);
    }

    #[test]
    fn decodes_every_frame_with_its_delay() {
        let frames = decode_animation(&gif(3, 32, 200), ANIMATION_FRAME_BUDGET)
            .unwrap()
            .unwrap();
        assert_eq!((frames.width, frames.height), (32, 32));
        assert_eq!(frames.frames.len(), 3);
        assert!(frames
            .frames
            .iter()
            .all(|(pixels, delay)| pixels.len() == 32 * 32 * 4
                && *delay == Duration::from_millis(200)));
    }

    #[test]
    fn short_delays_show_for_100_ms() {
        let frames = decode_animation(&gif(2, 8, 0), ANIMATION_FRAME_BUDGET)
            .unwrap()
            .unwrap();
        assert!(frames
            .frames
            .iter()
            .all(|(_, delay)| *delay == Duration::from_millis(100)));
    }

    #[test]
    fn large_frames_start_at_the_longest_side_limit() {
        let frames = decode_animation(&gif(2, 1024, 100), ANIMATION_FRAME_BUDGET)
            .unwrap()
            .unwrap();
        assert_eq!((frames.width, frames.height), (512, 512));
    }

    #[test]
    fn frames_halve_until_they_fit_the_budget() {
        // 10 frames of 256x256 are 2.5 MiB; a 1 MiB budget fits them at 128x128 (640 KiB)
        let frames = decode_animation(&gif(10, 256, 100), 1024 * 1024)
            .unwrap()
            .unwrap();
        assert_eq!((frames.width, frames.height), (128, 128));
        assert_eq!(frames.frames.len(), 10);
        assert!(frames.bytes() <= 1024 * 1024);
    }

    #[test]
    fn an_animation_that_never_fits_is_drawn_as_an_image() {
        // even at 64x64 (16 KiB a frame) 10 frames pass a 100 KiB budget
        assert!(decode_animation(&gif(10, 256, 100), 100 * 1024)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_single_frame_gif_is_drawn_as_an_image() {
        assert!(decode_animation(&gif(1, 32, 100), ANIMATION_FRAME_BUDGET)
            .unwrap()
            .is_none());
    }

    #[test]
    fn an_animated_webp_animates_and_a_still_one_is_an_image() {
        let animated = include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/testdata/animated.webp"
        ));
        let still = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/still.webp"));
        let frames = decode_animation(animated, ANIMATION_FRAME_BUDGET)
            .unwrap()
            .unwrap();
        assert_eq!((frames.width, frames.height), (48, 32));
        assert!(frames.frames.len() > 1);
        assert!(decode_animation(still, ANIMATION_FRAME_BUDGET)
            .unwrap()
            .is_none());
    }

    #[test]
    fn other_formats_are_drawn_as_images() {
        assert!(
            decode_animation(b"\x89PNG\r\n\x1a\n", ANIMATION_FRAME_BUDGET)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn the_total_budget_is_held_while_a_reservation_lives() {
        let budget = AnimationBudget::default();
        let first = budget.reserve(ANIMATION_TOTAL_BUDGET - 10).unwrap();
        assert!(budget.reserve(11).is_none());
        let second = budget.reserve(10).unwrap();
        drop(first);
        drop(second);
        assert_eq!(budget.held(), 0);
    }
}
