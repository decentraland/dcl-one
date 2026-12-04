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
use futures_lite::StreamExt;
use image::{
    codecs::{gif::GifDecoder, webp::WebPDecoder},
    imageops::FilterType,
    AnimationDecoder, Frames, ImageDecoder, ImageError, ImageFormat, Limits, RgbaImage,
};
use reqwest::{StatusCode, Url};

/// What an NFT's `image_url` turned out to hold.
pub(crate) enum NftMedia {
    /// An image the image loader draws: any still format, including a GIF or WebP that doesn't
    /// animate.
    Still,
    /// An animated GIF or WebP, decoded.
    Animated(AnimatedFrames),
    /// A `video/*` URL for an engine video player.
    Video(Url),
}

/// The largest GIF or WebP the engine downloads to animate.
pub(crate) const MAX_ANIMATION_SOURCE_BYTES: usize = 32 * 1024 * 1024;
/// The largest canvas side an animation may declare. Its frames are composited at that size
/// before they are scaled down, so a larger one is drawn as a still image.
pub(crate) const MAX_ANIMATION_CANVAS: u32 = 4096;
/// The decoded RGBA bytes one animation may keep.
pub(crate) const ANIMATION_FRAME_BUDGET: usize = 48 * 1024 * 1024;
/// The decoded RGBA bytes every animation together may keep.
pub(crate) const ANIMATION_TOTAL_BUDGET: usize = 256 * 1024 * 1024;
/// What the decoder may allocate at once for one frame: the canvas, the previous frame it
/// composites over, and the frame's own rectangle.
const ANIMATION_DECODE_ALLOC: u64 = 3 * (MAX_ANIMATION_CANVAS as u64).pow(2) * 4;
/// The longest side a decoded frame starts at; halved while the frames don't fit.
const ANIMATION_MAX_SIDE: u32 = 512;
/// The shortest longest-side a frame is halved to before an animation is drawn as a still.
const ANIMATION_MIN_SIDE: u32 = 64;
/// Browsers show a frame with a delay of 10 ms or less for 100 ms, and animations are made for
/// them.
const SHORT_FRAME_DELAY: Duration = Duration::from_millis(10);
const DEFAULT_FRAME_DELAY: Duration = Duration::from_millis(100);

/// The frames of an animation, all the same size, in one immutable buffer. Built only by
/// [`decode_animation`], which guarantees at least two frames and one delay per frame.
pub(crate) struct AnimatedFrames {
    width: u32,
    height: u32,
    /// Every frame's RGBA8 pixels, one after the other.
    pixels: Box<[u8]>,
    /// How long each frame shows.
    delays: Box<[Duration]>,
}

impl AnimatedFrames {
    pub(crate) fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub(crate) fn len(&self) -> usize {
        self.delays.len()
    }

    pub(crate) fn bytes(&self) -> usize {
        self.pixels.len()
    }

    pub(crate) fn frame(&self, index: usize) -> &[u8] {
        let frame_len = self.pixels.len() / self.delays.len();
        &self.pixels[index * frame_len..(index + 1) * frame_len]
    }

    pub(crate) fn delay(&self, index: usize) -> Duration {
        self.delays[index]
    }
}

/// The type a `Content-Type` names: image or video, with the formats that can animate apart.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ContentKind {
    Animatable,
    Still,
    Video,
}

/// A `Content-Type` that is neither an image nor a video.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct UnrecognisedContentType(pub String);

impl TryFrom<&str> for ContentKind {
    type Error = UnrecognisedContentType;

    fn try_from(content_type: &str) -> Result<Self, Self::Error> {
        let mime = content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if mime == "image/gif" || mime == "image/webp" {
            Ok(ContentKind::Animatable)
        } else if mime.starts_with("image/") {
            Ok(ContentKind::Still)
        } else if mime.starts_with("video/") {
            Ok(ContentKind::Video)
        } else {
            Err(UnrecognisedContentType(content_type.to_owned()))
        }
    }
}

/// Why a probe couldn't tell what an `image_url` holds. The caller draws the URL as a still.
#[derive(Debug)]
pub(crate) enum ProbeError {
    Request(reqwest::Error),
    Status(StatusCode),
    NoContentType,
    Unrecognised(UnrecognisedContentType),
    SourceTooLarge,
    Decode(ImageError),
}

impl std::fmt::Display for ProbeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProbeError::Request(e) => write!(f, "{e}"),
            ProbeError::Status(status) => write!(f, "status {status}"),
            ProbeError::NoContentType => write!(f, "no content type"),
            ProbeError::Unrecognised(UnrecognisedContentType(t)) => {
                write!(f, "neither an image nor a video: {t}")
            }
            ProbeError::SourceTooLarge => write!(f, "larger than the animation source limit"),
            ProbeError::Decode(e) => write!(f, "{e}"),
        }
    }
}

/// Asks what `url` holds and fetches what may animate. A URL that isn't `http` or `https` is a
/// still image: there is nothing to ask.
pub(crate) async fn probe(client: reqwest::Client, url: Url) -> Result<NftMedia, ProbeError> {
    if !matches!(url.scheme(), "http" | "https") {
        return Ok(NftMedia::Still);
    }

    let head = client
        .head(url.clone())
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(ProbeError::Request)?;
    if !head.status().is_success() {
        return Err(ProbeError::Status(head.status()));
    }
    let content_type = head
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .ok_or(ProbeError::NoContentType)?;

    match ContentKind::try_from(content_type).map_err(ProbeError::Unrecognised)? {
        ContentKind::Video => Ok(NftMedia::Video(url)),
        ContentKind::Still => Ok(NftMedia::Still),
        ContentKind::Animatable => {
            let source = fetch_source(&client, url).await?;
            match decode_animation(&source, ANIMATION_FRAME_BUDGET) {
                Ok(frames) => Ok(NftMedia::Animated(frames)),
                Err(NotAnimated::Invalid(e)) => Err(ProbeError::Decode(e)),
                Err(_) => Ok(NftMedia::Still),
            }
        }
    }
}

/// The body of `url`, read until [`MAX_ANIMATION_SOURCE_BYTES`] whether or not the host says
/// how long it is.
async fn fetch_source(client: &reqwest::Client, url: Url) -> Result<Vec<u8>, ProbeError> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(ProbeError::Request)?;
    if !response.status().is_success() {
        return Err(ProbeError::Status(response.status()));
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_ANIMATION_SOURCE_BYTES as u64)
    {
        return Err(ProbeError::SourceTooLarge);
    }
    let mut body = Vec::new();
    let mut chunks = response.bytes_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(ProbeError::Request)?;
        if body.len() + chunk.len() > MAX_ANIMATION_SOURCE_BYTES {
            return Err(ProbeError::SourceTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Why bytes don't make an animation; every case is drawn as a still image.
#[derive(Debug)]
pub(crate) enum NotAnimated {
    /// Neither a GIF nor a WebP.
    UnrecognisedFormat,
    /// A GIF or WebP with one frame.
    SingleFrame,
    /// A canvas side above [`MAX_ANIMATION_CANVAS`].
    CanvasTooLarge,
    /// Frames that don't fit the budget even at [`ANIMATION_MIN_SIDE`].
    OverBudget,
    Invalid(ImageError),
}

/// The frames of an animated GIF or WebP, told by its bytes.
pub(crate) fn decode_animation(bytes: &[u8], budget: usize) -> Result<AnimatedFrames, NotAnimated> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_ANIMATION_CANVAS);
    limits.max_image_height = Some(MAX_ANIMATION_CANVAS);
    limits.max_alloc = Some(ANIMATION_DECODE_ALLOC);

    let frames = match image::guess_format(bytes) {
        Ok(ImageFormat::Gif) => {
            let mut decoder = GifDecoder::new(Cursor::new(bytes)).map_err(NotAnimated::Invalid)?;
            check_canvas(decoder.dimensions())?;
            decoder.set_limits(limits).map_err(NotAnimated::Invalid)?;
            decoder.into_frames()
        }
        Ok(ImageFormat::WebP) => {
            let mut decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(NotAnimated::Invalid)?;
            if !decoder.has_animation() {
                return Err(NotAnimated::SingleFrame);
            }
            check_canvas(decoder.dimensions())?;
            decoder.set_limits(limits).map_err(NotAnimated::Invalid)?;
            decoder.into_frames()
        }
        _ => return Err(NotAnimated::UnrecognisedFormat),
    };
    decode_frames(frames, budget)
}

fn check_canvas((width, height): (u32, u32)) -> Result<(), NotAnimated> {
    if width > MAX_ANIMATION_CANVAS || height > MAX_ANIMATION_CANVAS {
        Err(NotAnimated::CanvasTooLarge)
    } else {
        Ok(())
    }
}

/// Decodes every frame, composited to the full canvas, at a size where all of them fit in
/// `budget` bytes. Frames start with their longest side at most [`ANIMATION_MAX_SIDE`] and are
/// halved while they don't fit.
fn decode_frames(decoded: Frames, budget: usize) -> Result<AnimatedFrames, NotAnimated> {
    let mut side = ANIMATION_MAX_SIDE;
    let mut canvas: Option<(u32, u32)> = None;
    let mut frames: Vec<RgbaImage> = Vec::new();
    let mut delays: Vec<Duration> = Vec::new();
    let mut total = 0usize;

    for frame in decoded {
        let frame = frame.map_err(NotAnimated::Invalid)?;
        let (numer, denom) = frame.delay().numer_denom_ms();
        let delay = Duration::from_secs_f64(numer as f64 / denom.max(1) as f64 / 1000.0);
        delays.push(if delay <= SHORT_FRAME_DELAY {
            DEFAULT_FRAME_DELAY
        } else {
            delay
        });

        let buffer = frame.into_buffer();
        let original = *canvas.get_or_insert(buffer.dimensions());
        let (width, height) = fit(original, side);
        let pixels = scale(buffer, width, height);
        total += pixels.as_raw().len();
        frames.push(pixels);

        while total > budget {
            if side / 2 < ANIMATION_MIN_SIDE {
                return Err(NotAnimated::OverBudget);
            }
            side /= 2;
            let (width, height) = fit(original, side);
            total = 0;
            for pixels in frames.iter_mut() {
                *pixels = scale(std::mem::take(pixels), width, height);
                total += pixels.as_raw().len();
            }
        }
    }

    let (Some(first), true) = (frames.first(), frames.len() > 1) else {
        return Err(NotAnimated::SingleFrame);
    };
    let (width, height) = first.dimensions();
    let mut pixels = Vec::with_capacity(total);
    for frame in frames {
        pixels.extend_from_slice(frame.as_raw());
    }
    Ok(AnimatedFrames {
        width,
        height,
        pixels: pixels.into_boxed_slice(),
        delays: delays.into_boxed_slice(),
    })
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

/// The decoded bytes the animations hold, against [`ANIMATION_TOTAL_BUDGET`].
#[derive(Resource, Clone, Default)]
pub(crate) struct AnimationBudget(Arc<AtomicUsize>);

impl AnimationBudget {
    /// Holds `bytes` while the returned guard lives, or `None` when they would pass the budget.
    pub(crate) fn reserve(&self, bytes: usize) -> Option<AnimationReservation> {
        let mut held = self.0.load(Ordering::SeqCst);
        loop {
            let total = held
                .checked_add(bytes)
                .filter(|total| *total <= ANIMATION_TOTAL_BUDGET)?;
            match self
                .0
                .compare_exchange_weak(held, total, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => break,
                Err(now) => held = now,
            }
        }
        Some(AnimationReservation {
            budget: self.0.clone(),
            bytes,
        })
    }

    pub(crate) fn held(&self) -> usize {
        self.0.load(Ordering::SeqCst)
    }
}

pub(crate) struct AnimationReservation {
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

    /// A GIF whose logical screen declares `width`x`height`, with one 1x1 frame.
    fn gif_declaring(width: u16, height: u16) -> Vec<u8> {
        let mut out = b"GIF89a".to_vec();
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        out.extend_from_slice(&[0x80, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff]);
        out.extend_from_slice(&[0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0]);
        out.push(0x3b);
        out
    }

    #[test]
    fn content_types_route_images_videos_and_what_may_animate() {
        let kind = |t: &str| ContentKind::try_from(t);
        assert_eq!(kind("image/gif"), Ok(ContentKind::Animatable));
        assert_eq!(kind("IMAGE/GIF; charset=x"), Ok(ContentKind::Animatable));
        assert_eq!(kind("image/webp"), Ok(ContentKind::Animatable));
        assert_eq!(kind("image/png"), Ok(ContentKind::Still));
        assert_eq!(kind("image/ktx2"), Ok(ContentKind::Still));
        assert_eq!(kind("video/mp4"), Ok(ContentKind::Video));
        assert_eq!(
            kind("application/octet-stream"),
            Err(UnrecognisedContentType(
                "application/octet-stream".to_owned()
            ))
        );
    }

    #[test]
    fn decodes_every_frame_with_its_delay() {
        let frames = decode_animation(&gif(3, 32, 200), ANIMATION_FRAME_BUDGET).unwrap();
        assert_eq!(frames.size(), (32, 32));
        assert_eq!(frames.len(), 3);
        assert!((0..3).all(|i| frames.frame(i).len() == 32 * 32 * 4
            && frames.delay(i) == Duration::from_millis(200)));
    }

    #[test]
    fn short_delays_show_for_100_ms() {
        let frames = decode_animation(&gif(2, 8, 0), ANIMATION_FRAME_BUDGET).unwrap();
        assert!((0..2).all(|i| frames.delay(i) == Duration::from_millis(100)));
    }

    #[test]
    fn large_frames_start_at_the_longest_side_limit() {
        let frames = decode_animation(&gif(2, 1024, 100), ANIMATION_FRAME_BUDGET).unwrap();
        assert_eq!(frames.size(), (512, 512));
    }

    #[test]
    fn frames_halve_until_they_fit_the_budget() {
        // 10 frames of 256x256 are 2.5 MiB; a 1 MiB budget fits them at 128x128 (640 KiB)
        let frames = decode_animation(&gif(10, 256, 100), 1024 * 1024).unwrap();
        assert_eq!(frames.size(), (128, 128));
        assert_eq!(frames.len(), 10);
        assert!(frames.bytes() <= 1024 * 1024);
    }

    #[test]
    fn an_animation_that_never_fits_is_over_budget() {
        // even at 64x64 (16 KiB a frame) 10 frames pass a 100 KiB budget
        assert!(matches!(
            decode_animation(&gif(10, 256, 100), 100 * 1024),
            Err(NotAnimated::OverBudget)
        ));
    }

    #[test]
    fn a_single_frame_gif_is_not_animated() {
        assert!(matches!(
            decode_animation(&gif(1, 32, 100), ANIMATION_FRAME_BUDGET),
            Err(NotAnimated::SingleFrame)
        ));
    }

    #[test]
    fn a_huge_declared_canvas_is_refused_before_decoding() {
        assert!(matches!(
            decode_animation(&gif_declaring(65535, 65535), ANIMATION_FRAME_BUDGET),
            Err(NotAnimated::CanvasTooLarge)
        ));
        // a canvas within the limit reads as before
        assert!(matches!(
            decode_animation(&gif_declaring(4, 4), ANIMATION_FRAME_BUDGET),
            Err(NotAnimated::SingleFrame)
        ));
    }

    #[test]
    fn a_huge_declared_webp_canvas_is_refused_before_decoding() {
        // the fixture with its canvas (VP8X bytes 24..30, width-1 and height-1) set to 16383
        let mut webp = include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/testdata/animated.webp"
        ))
        .to_vec();
        webp[24..30].copy_from_slice(&[0xfe, 0x3f, 0x00, 0xfe, 0x3f, 0x00]);
        assert!(matches!(
            decode_animation(&webp, ANIMATION_FRAME_BUDGET),
            Err(NotAnimated::CanvasTooLarge)
        ));
    }

    #[test]
    fn an_animated_webp_animates_and_a_still_one_is_not_animated() {
        let animated = include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/testdata/animated.webp"
        ));
        let still = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/still.webp"));
        let frames = decode_animation(animated, ANIMATION_FRAME_BUDGET).unwrap();
        assert_eq!(frames.size(), (48, 32));
        assert!(frames.len() > 1);
        assert!(matches!(
            decode_animation(still, ANIMATION_FRAME_BUDGET),
            Err(NotAnimated::SingleFrame)
        ));
    }

    #[test]
    fn other_formats_are_unrecognised() {
        assert!(matches!(
            decode_animation(b"\x89PNG\r\n\x1a\n", ANIMATION_FRAME_BUDGET),
            Err(NotAnimated::UnrecognisedFormat)
        ));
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
