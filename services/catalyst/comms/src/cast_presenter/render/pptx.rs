//! PresentationML uses an ordered list of relationship IDs. Resolve these
//! inside the in-memory package only. External links are playback metadata,
//! never inputs to the renderer. Each slide is rasterized on demand.
use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::sync::Arc;

use bytes::Bytes;
use roxmltree::{Document, Node, ParsingOptions};
use sha2::{Digest, Sha256};
use tiny_skia::{Color, Paint, Pixmap, Transform};
use zip::ZipArchive;

use super::{Frame, Geometry, SlideVideo, fit_render_size, is_media_url, paint_video_placeholders};

mod text;

const MIB: usize = 1024 * 1024;
const MAX_PARTS: usize = 8192;
const MAX_XML: usize = 4 * MIB;
const MAX_MEDIA: usize = 100 * MIB;
const MAX_EXPANDED: usize = 200 * MIB;
const MAX_SLIDES: usize = 2000;
const MAX_VIDEOS: usize = 32;

type Parts = HashMap<String, Bytes>;
type Links = HashMap<String, String>;

pub(super) struct Presentation {
    parts: Parts,
    slides: Vec<String>,
    videos: Parts,
    scale: f64,
    width: u32,
    height: u32,
}

/// Reject large directories before allocating the ZIP index. A presentation
/// under the upload cap needs neither multiple disks nor ZIP64 offsets.
fn unpack(data: Vec<u8>) -> Result<Parts, String> {
    let start = data.len().saturating_sub(65535 + 22);
    let end = data[start..]
        .windows(4)
        .rposition(|w| w == b"PK\x05\x06")
        .ok_or("Missing ZIP directory")?
        + start;
    let trailer = data.get(end..end + 22).ok_or("Invalid ZIP directory")?;
    let count = u16::from_le_bytes([trailer[10], trailer[11]]);
    let dir_size = u32::from_le_bytes([trailer[12], trailer[13], trailer[14], trailer[15]]);
    if usize::from(count) > MAX_PARTS
        || dir_size > 4_194_304
        || trailer[4..8] != [0; 4]
        || trailer[8..10] != trailer[10..12]
        || (end >= 20 && &data[end - 20..end - 16] == b"PK\x06\x07")
        || end + 22 + usize::from(u16::from_le_bytes([trailer[20], trailer[21]])) != data.len()
    {
        return Err("PPTX directory too large".into());
    }
    let invalid = |_| "Invalid ZIP archive";
    let mut archive = ZipArchive::new(Cursor::new(data)).map_err(invalid)?;
    if archive.len() > MAX_PARTS || archive.has_overlapping_entries().map_err(invalid)? {
        return Err("Invalid PPTX entries".into());
    }
    let mut parts = Parts::new();
    let mut remaining = MAX_EXPANDED;
    for i in 0..archive.len() {
        let part = archive.by_index(i).map_err(invalid)?;
        let name = part.name().map_err(invalid)?.into_owned();
        if !part.is_file() || !name.starts_with("ppt/") {
            continue;
        }
        if part.enclosed_name().is_none()
            || name.len() > 1024
            || name.contains('\\')
            || name.split('/').any(|s| matches!(s, "." | ".." | ""))
        {
            return Err("Invalid PPTX part path".into());
        }
        let limit = if name.starts_with("ppt/media/") {
            MAX_MEDIA
        } else if name.ends_with(".xml") || name.ends_with(".rels") {
            MAX_XML
        } else {
            continue;
        }
        .min(remaining);
        let declared = usize::try_from(part.size()).map_err(|_| "Part too large")?;
        if declared > limit {
            return Err("PPTX part exceeds storage limit".into());
        }
        let mut content = Vec::with_capacity(declared + 1);
        part.take((declared + 1) as u64)
            .read_to_end(&mut content)
            .map_err(|_| "Unreadable PPTX part")?;
        if content.len() != declared || parts.insert(name, Bytes::from(content)).is_some() {
            return Err("Invalid PPTX part".into());
        }
        remaining -= declared;
    }
    Ok(parts)
}

fn xml<'a>(parts: &'a Parts, name: &str) -> Result<Document<'a>, String> {
    let bytes = parts.get(name).ok_or("Missing PPTX part")?;
    let source = std::str::from_utf8(bytes).map_err(|_| "Invalid OOXML text")?;
    Document::parse_with_options(
        source,
        ParsingOptions {
            allow_dtd: false,
            nodes_limit: 60_000,
        },
    )
    .map_err(|_| "Invalid OOXML document".into())
}

fn child<'a>(node: Node<'a, 'a>, name: &str) -> Option<Node<'a, 'a>> {
    node.children()
        .find(|n| n.is_element() && n.tag_name().name() == name)
}

fn rel<'a>(node: Node<'a, 'a>, name: &str) -> Option<&'a str> {
    node.attributes()
        .find(|a| {
            a.name() == name
                && a.namespace()
                    .is_some_and(|ns| ns.ends_with("/relationships"))
        })
        .map(|a| a.value())
}

fn number(node: Node<'_, '_>, attr: &str) -> Option<f64> {
    node.attribute(attr)?.parse::<i32>().ok().map(f64::from)
}

fn links(parts: &Parts, name: &str) -> Result<Links, String> {
    let (dir, base) = name.rsplit_once('/').ok_or("Invalid part location")?;
    let path = format!("{dir}/_rels/{base}.rels");
    let mut links = Links::new();
    if !parts.contains_key(&path) {
        return Ok(links);
    }
    let doc = xml(parts, &path)?;
    for entry in doc.root_element().children().filter(Node::is_element) {
        let (Some(id), Some(target)) = (entry.attribute("Id"), entry.attribute("Target")) else {
            continue;
        };
        if target.len() > 2048 || id.len() > 256 {
            continue;
        }
        let resolved = if entry.attribute("TargetMode") == Some("External") {
            if !target.starts_with("https://") && !target.starts_with("http://") {
                continue;
            }
            target.to_string()
        } else {
            let mut segments: Vec<_> = if target.starts_with('/') {
                vec![]
            } else {
                dir.split('/').collect()
            };
            for segment in target.split('/') {
                match segment {
                    "" | "." => {}
                    ".." => {
                        segments.pop().ok_or("Invalid package reference")?;
                    }
                    part => segments.push(part),
                }
            }
            let part = segments.join("/");
            if !part.starts_with("ppt/") {
                continue;
            }
            part
        };
        links.insert(id.to_owned(), resolved);
    }
    Ok(links)
}

impl Presentation {
    pub(super) fn load(data: Vec<u8>) -> Result<Self, String> {
        let parts = unpack(data)?;
        let presentation = "ppt/presentation.xml";
        let doc = xml(&parts, presentation)?;
        let root = doc.root_element();
        let size = child(root, "sldSz").ok_or("Missing slide size")?;
        let (scale, width, height) = fit_render_size(
            number(size, "cx").unwrap_or_default(),
            number(size, "cy").unwrap_or_default(),
        )?;
        let refs = links(&parts, presentation)?;
        let mut slides = Vec::new();
        for id in child(root, "sldIdLst")
            .ok_or("Missing slide order")?
            .children()
            .filter(|n| n.tag_name().name() == "sldId")
        {
            let name = rel(id, "id")
                .and_then(|r| refs.get(r))
                .filter(|r| {
                    r.starts_with("ppt/slides/") && r.ends_with(".xml") && parts.contains_key(*r)
                })
                .ok_or("Missing slide")?;
            if slides.len() >= MAX_SLIDES {
                return Err("Too many slides".into());
            }
            slides.push(name.clone());
        }
        if slides.is_empty() {
            return Err("No slides".into());
        }
        let videos = parts
            .iter()
            .filter(|(name, _)| video_part(name))
            .map(|(name, data)| (video_url(name), data.clone()))
            .collect();
        drop(doc);
        Ok(Self {
            parts,
            slides,
            videos,
            scale,
            width,
            height,
        })
    }

    pub(super) fn page_count(&self) -> usize {
        self.slides.len()
    }

    pub(super) fn embedded_video(&self, url: &str) -> Option<Bytes> {
        self.videos.get(url).cloned()
    }

    pub(super) fn render(&self, index: usize) -> Result<(Frame, Vec<SlideVideo>), String> {
        let name = self.slides.get(index).ok_or("No such slide")?;
        let doc = xml(&self.parts, name)?;
        let refs = links(&self.parts, name)?;
        let transform = Placement {
            x: 0.,
            y: 0.,
            sx: self.scale,
            sy: self.scale,
        };
        let mut placeholders = HashMap::new();
        if let Some(layout) = refs.values().find(|v| v.starts_with("ppt/slideLayouts/")) {
            // Layouts may inherit the coordinates of a master placeholder.
            let layout_refs = links(&self.parts, layout)?;
            for path in layout_refs
                .values()
                .find(|v| v.starts_with("ppt/slideMasters/"))
                .into_iter()
                .chain([layout])
            {
                let template = xml(&self.parts, path)?;
                for shape in template
                    .descendants()
                    .filter(|n| n.tag_name().name() == "sp")
                {
                    if let Some(ph) = placeholder(shape)
                        && let Some(bounds) =
                            shape_transform(shape).and_then(|x| transform.bounds(x))
                    {
                        placeholders.insert(ph.attribute("idx").unwrap_or("0").to_owned(), bounds);
                    }
                }
            }
        }
        let mut canvas = Pixmap::new(self.width, self.height).ok_or("Invalid slide dimensions")?;
        let common = child(doc.root_element(), "cSld").ok_or("Invalid slide")?;
        let background = child(common, "bg")
            .and_then(|bg| child(bg, "bgPr"))
            .and_then(fill_color);
        canvas.fill(background.unwrap_or(Color::WHITE));
        let mut slide = Slide {
            canvas,
            videos: Vec::new(),
            text_links: Vec::new(),
            budget: 64_000_000,
            decode_pixels: 128_000_000,
            parts: &self.parts,
            refs,
            points: self.scale * 12700.0,
        };
        let tree = child(common, "spTree").ok_or("Missing shapes")?;
        slide.paint(tree, transform, &placeholders, 0)?;
        let mut rgba = slide.canvas.take();
        let shape_count = slide.videos.len();
        slide.videos.extend(slide.text_links);
        super::limit_videos(&mut slide.videos);
        let boxes: Vec<_> = slide
            .videos
            .iter()
            .take(shape_count)
            .map(|v| v.geometry)
            .collect();
        paint_video_placeholders(&mut rgba, self.width, self.height, &boxes);
        Ok((
            Frame {
                rgba: Arc::new(rgba),
                width: self.width,
                height: self.height,
            },
            slide.videos,
        ))
    }
}

fn video_part(name: &str) -> bool {
    name.starts_with("ppt/media/")
        && name.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "mp4" | "mov" | "m4v" | "webm" | "mkv" | "avi" | "wmv" | "asf" | "gif"
            )
        })
}

fn video_url(name: &str) -> String {
    format!(
        "embedded:{}",
        hex::encode(&Sha256::digest(name.as_bytes())[..16])
    )
}

fn fill_color(style: Node<'_, '_>) -> Option<Color> {
    let fill = child(style, "solidFill")?;
    let rgb = if let Some(hex) = child(fill, "srgbClr").and_then(|c| c.attribute("val")) {
        u32::from_str_radix(hex, 16).ok()?
    } else {
        match child(fill, "schemeClr")?.attribute("val")? {
            "bg1" | "lt1" => 0xffffff,
            "tx1" | "dk1" => 0,
            "accent1" => 0x4472c4,
            "accent2" => 0xed7d31,
            "accent3" => 0xa5a5a5,
            "accent4" => 0xffc000,
            "accent5" => 0x5b9bd5,
            "accent6" => 0x70ad47,
            _ => return None,
        }
    };
    let [_, r, g, b] = rgb.to_be_bytes();
    Some(Color::from_rgba8(r, g, b, 255))
}

#[derive(Clone, Copy)]
struct Placement {
    x: f64,
    y: f64,
    sx: f64,
    sy: f64,
}

#[derive(Clone, Copy)]
struct Bounds {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl Placement {
    fn bounds(self, transform: Node<'_, '_>) -> Option<Bounds> {
        let pos = child(transform, "off")?;
        let extent = child(transform, "ext")?;
        let b = Bounds {
            x: self.x + self.sx * number(pos, "x")?,
            y: self.y + self.sy * number(pos, "y")?,
            w: self.sx * number(extent, "cx")?,
            h: self.sy * number(extent, "cy")?,
        };
        (b.w > 0.
            && b.h > 0.
            && b.w <= 16_384.
            && b.h <= 16_384.
            && b.x.abs() < 16_384.
            && b.y.abs() < 16_384.)
            .then_some(b)
    }
}

fn shape_transform<'a>(shape: Node<'a, 'a>) -> Option<Node<'a, 'a>> {
    child(shape, "spPr")
        .or_else(|| child(shape, "grpSpPr"))
        .and_then(|p| child(p, "xfrm"))
        .or_else(|| child(shape, "xfrm"))
}

fn placeholder<'a>(shape: Node<'a, 'a>) -> Option<Node<'a, 'a>> {
    child(shape, "nvSpPr")
        .and_then(|n| child(n, "nvPr"))
        .and_then(|n| child(n, "ph"))
}

struct Slide<'a> {
    canvas: Pixmap,
    parts: &'a Parts,
    videos: Vec<SlideVideo>,
    text_links: Vec<SlideVideo>,
    refs: Links,
    budget: u64,
    decode_pixels: u64,
    points: f64,
}

impl Slide<'_> {
    /// Bound total work even for repeated references and overlapping shapes.
    fn charge(&mut self, pixels: u64) -> bool {
        let Some(remaining) = self.budget.checked_sub(pixels) else {
            return false;
        };
        self.budget = remaining;
        true
    }

    fn media(&self, shape: Node<'_, '_>) -> Option<String> {
        for n in shape.descendants().filter(Node::is_element) {
            let keys: &[&str] = match n.tag_name().name() {
                "videoFile" | "media" => &["embed", "link"],
                "hlinkClick"
                    if n.parent_element()
                        .is_some_and(|p| p.tag_name().name() == "cNvPr") =>
                {
                    &["id"]
                }
                _ => continue,
            };
            for key in keys {
                let Some(path) = rel(n, key).and_then(|key| self.refs.get(key)) else {
                    continue;
                };
                if video_part(path) && self.parts.contains_key(path) {
                    return Some(video_url(path));
                }
                if (path.starts_with("https://") || path.starts_with("http://"))
                    && is_media_url(path)
                {
                    return Some(path.clone());
                }
            }
        }
        None
    }

    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "bounds() accepts finite dimensions of at most 16384 pixels"
    )]
    fn paint(
        &mut self,
        tree: Node<'_, '_>,
        placement: Placement,
        placeholders: &HashMap<String, Bounds>,
        depth: u8,
    ) -> Result<(), String> {
        if depth > 16 {
            return Err("Nested PPTX groups too deep".into());
        }
        for shape in tree.children().filter(Node::is_element) {
            let kind = shape.tag_name().name();
            if !matches!(kind, "sp" | "pic" | "grpSp" | "graphicFrame") {
                continue;
            }
            if !self.charge(65536) {
                break;
            }
            let placeholder = placeholder(shape);
            let transform = shape_transform(shape);
            let Some(bounds) = transform.and_then(|t| placement.bounds(t)).or_else(|| {
                let hint = placeholder?;
                placeholders
                    .get(hint.attribute("idx").unwrap_or("0"))
                    .copied()
            }) else {
                continue;
            };
            if kind == "grpSp" {
                let Some(transform) = transform else {
                    continue;
                };
                if let (Some(origin), Some(extent)) =
                    (child(transform, "chOff"), child(transform, "chExt"))
                {
                    let sx = bounds.w / number(extent, "cx").unwrap_or_default().max(1.);
                    let sy = bounds.h / number(extent, "cy").unwrap_or_default().max(1.);
                    let group = Placement {
                        x: bounds.x - sx * number(origin, "x").unwrap_or_default(),
                        y: bounds.y - sy * number(origin, "y").unwrap_or_default(),
                        sx,
                        sy,
                    };
                    self.paint(shape, group, placeholders, depth + 1)?;
                }
                continue;
            }
            let Bounds { x, y, w, h } = bounds;
            let visible_w = ((x + w).min(f64::from(self.canvas.width())) - x.max(0.)).max(0.);
            let visible_h = ((y + h).min(f64::from(self.canvas.height())) - y.max(0.)).max(0.);
            if visible_w == 0.
                || visible_h == 0.
                || !self.charge((visible_w * visible_h).ceil() as u64)
            {
                continue;
            }
            if let Some(url) = self.media(shape) {
                if self.videos.len() + self.text_links.len() >= MAX_VIDEOS {
                    continue;
                }
                self.videos.push(SlideVideo {
                    url,
                    geometry: Geometry {
                        x: x.round() as i64,
                        y: y.round() as i64,
                        width: w.round().max(1.) as i64,
                        height: h.round().max(1.) as i64,
                    },
                });
                continue;
            }
            if let Some(props) = child(shape, "spPr")
                && let Some(color) = fill_color(props)
                && let Some(rect) =
                    tiny_skia::Rect::from_xywh(x as f32, y as f32, w as f32, h as f32)
            {
                let mut paint = Paint::default();
                paint.set_color(color);
                if child(props, "prstGeom").and_then(|s| s.attribute("prst")) == Some("ellipse") {
                    let Some(path) = tiny_skia::PathBuilder::from_oval(rect) else {
                        continue;
                    };
                    self.canvas.fill_path(
                        &path,
                        &paint,
                        tiny_skia::FillRule::Winding,
                        Transform::identity(),
                        None,
                    );
                } else {
                    self.canvas
                        .fill_rect(rect, &paint, Transform::identity(), None);
                }
            }
            if let Some(image) = child(shape, "blipFill")
                .and_then(|f| child(f, "blip"))
                .and_then(|b| rel(b, "embed"))
                .and_then(|id| self.refs.get(id))
                .filter(|v| v.starts_with("ppt/media/"))
                .and_then(|path| self.parts.get(path))
                .cloned()
            {
                self.picture(&image, bounds);
            }
            if let Some(body) = child(shape, "txBody") {
                self.text(body, bounds, placeholder.and_then(|n| n.attribute("type")));
            }
        }
        Ok(())
    }

    #[allow(
        clippy::cast_possible_truncation,
        reason = "geometry and image dimensions are bounded in pixels"
    )]
    fn picture(&mut self, bytes: &[u8], b: Bounds) {
        let Ok(format @ (image::ImageFormat::Png | image::ImageFormat::Jpeg)) =
            image::guess_format(bytes)
        else {
            return;
        };
        let reader = || image::ImageReader::with_format(Cursor::new(bytes), format);
        let Ok((width, height)) = reader().into_dimensions() else {
            return;
        };
        if width == 0
            || height == 0
            || width > 8192
            || height > 8192
            || u64::from(width) * u64::from(height) > 16_777_216
        {
            return;
        }
        // Painting charges the visible destination above. Independently cap
        // repeated decodes of large compressed sources, even for tiny thumbnails.
        let Some(remaining) = self
            .decode_pixels
            .checked_sub(u64::from(width) * u64::from(height))
        else {
            return;
        };
        self.decode_pixels = remaining;
        let mut decoder = reader();
        let mut limits = image::Limits::default();
        limits.max_alloc = Some(128 * 1024 * 1024);
        decoder.limits(limits);
        let Ok(image) = decoder.decode() else {
            return;
        };
        let mut rgba = image.into_rgba8().into_raw();
        for pixel in rgba.as_chunks_mut::<4>().0 {
            let alpha = u16::from(pixel[3]);
            for c in &mut pixel[..3] {
                *c = ((u16::from(*c) * alpha + 127) / 255) as u8;
            }
        }
        let Some(source) = tiny_skia::PixmapRef::from_bytes(&rgba, width, height) else {
            return;
        };
        let transform = Transform::from_row(
            (b.w / f64::from(width)) as f32,
            0.,
            0.,
            (b.h / f64::from(height)) as f32,
            b.x as f32,
            b.y as f32,
        );
        self.canvas.draw_pixmap(
            0,
            0,
            source,
            &tiny_skia::PixmapPaint {
                quality: tiny_skia::FilterQuality::Bilinear,
                ..Default::default()
            },
            transform,
            None,
        );
    }
}
