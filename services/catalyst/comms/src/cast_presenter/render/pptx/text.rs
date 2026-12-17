//! DrawingML text runs, measured with the same fonts used to rasterize them.
use std::sync::LazyLock;

use ab_glyph::{Font, FontRef, ScaleFont, point};
use roxmltree::Node;
use tiny_skia::{Color, PremultipliedColorU8};

use super::{
    Bounds, Geometry, MAX_VIDEOS, Slide, SlideVideo, child, fill_color, is_media_url, number, rel,
};

static REGULAR: LazyLock<FontRef<'static>> = LazyLock::new(|| {
    FontRef::try_from_slice(include_bytes!(concat!(
        env!("DCL_ONE_ROOT"),
        "/rendering/bevy-explorer/source/crates/ui_core/src/fonts/NotoSans-Regular.ttf"
    )))
    .expect("Noto Sans")
});
static BOLD: LazyLock<FontRef<'static>> = LazyLock::new(|| {
    FontRef::try_from_slice(include_bytes!(concat!(
        env!("DCL_ONE_ROOT"),
        "/rendering/bevy-explorer/source/crates/ui_core/src/fonts/NotoSans-Bold.ttf"
    )))
    .expect("Noto Sans Bold")
});

struct Glyph {
    font: &'static FontRef<'static>,
    glyph: ab_glyph::Glyph,
    color: Color,
    link: Option<usize>,
}

#[derive(Default)]
struct Line {
    glyphs: Vec<Glyph>,
    width: f32,
    height: f32,
}

impl Slide<'_> {
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "font scales, slide coordinates and clipped pixel colors are bounded before conversion"
    )]
    pub(super) fn text(
        &mut self,
        body: Node<'_, '_>,
        bounds: Bounds,
        kind: Option<&str>,
    ) -> Result<(), String> {
        let title = matches!(kind, Some("title" | "ctrTitle"));
        let centered = matches!(kind, Some("ctrTitle" | "subTitle"));
        let inset = (self.points * 7.2).min(bounds.w / 4.) as f32;
        let available = bounds.w as f32 - 2. * inset;
        let mut lines = Vec::new();
        let mut links: Vec<(String, Option<ab_glyph::Rect>)> = Vec::new();
        let mut total = 0.;
        for para in body.children().filter(|n| n.tag_name().name() == "p") {
            let props = child(para, "pPr");
            let default = props.and_then(|p| child(p, "defRPr"));
            let align = props
                .and_then(|p| p.attribute("algn"))
                .unwrap_or(if centered { "ctr" } else { "l" });
            let mut line = Line::default();
            let mut finish = |line: &mut Line| {
                total += line.height;
                lines.push((align, std::mem::take(line)));
            };
            for run in para.children().filter(Node::is_element) {
                if run.tag_name().name() == "br" {
                    finish(&mut line);
                    continue;
                }
                let Some(value) = child(run, "t").and_then(|t| t.text()) else {
                    continue;
                };
                let style = child(run, "rPr");
                let target = style
                    .and_then(|s| child(s, "hlinkClick"))
                    .and_then(|node| rel(node, "id"))
                    .and_then(|id| self.refs.get(id))
                    .filter(|v| {
                        (v.starts_with("https://") || v.starts_with("http://")) && is_media_url(v)
                    });
                let link = if let Some(url) = target {
                    if self.videos.len() + self.text_links.len() + links.len() >= MAX_VIDEOS {
                        return Err("Too many slide videos".into());
                    }
                    links.push((url.clone(), None));
                    Some(links.len() - 1)
                } else {
                    None
                };
                let bold = style
                    .or(default)
                    .and_then(|s| s.attribute("b"))
                    .is_some_and(|v| matches!(v, "1" | "true"));
                let face = if bold { &*BOLD } else { &*REGULAR };
                let color = style
                    .and_then(fill_color)
                    .or_else(|| default.and_then(fill_color))
                    .unwrap_or(Color::BLACK);
                let size = style
                    .and_then(|s| number(s, "sz"))
                    .or_else(|| default.and_then(|s| number(s, "sz")))
                    .unwrap_or(if title { 3600. } else { 1800. });
                let px = (size * 0.01 * self.points).clamp(2., 256.) as f32;
                let font = face
                    .as_scaled(px * face.height_unscaled() / face.units_per_em().unwrap_or(1000.));
                for token in value.split_inclusive(char::is_whitespace) {
                    let width: f32 = token
                        .chars()
                        .map(|ch| font.h_advance(font.glyph_id(ch)))
                        .sum();
                    if line.width > 0. && line.width + width > available {
                        finish(&mut line);
                    }
                    for ch in token.chars() {
                        self.charge((px * px) as u64 + 256)?;
                        let mut glyph = font.scaled_glyph(ch);
                        glyph.position = point(line.width, font.ascent());
                        line.width += font.h_advance(glyph.id);
                        line.height = line.height.max(font.height());
                        line.glyphs.push(Glyph {
                            font: face,
                            glyph,
                            color,
                            link,
                        });
                    }
                }
            }
            finish(&mut line);
        }
        let anchor = child(body, "bodyPr")
            .and_then(|n| n.attribute("anchor"))
            .or_else(|| title.then_some("ctr"));
        let spare = (bounds.h as f32 - total).max(0.);
        let mut top = bounds.y as f32
            + match anchor {
                Some("ctr") => spare / 2.,
                Some("b") => spare,
                _ => 0.,
            };
        let width = self.canvas.width();
        let height = self.canvas.height();
        let pixels = self.canvas.pixels_mut();
        for (align, line) in lines {
            let extra = available - line.width;
            let left = bounds.x as f32
                + inset
                + match align {
                    "ctr" => extra / 2.,
                    "r" => extra,
                    _ => 0.,
                };
            for mut g in line.glyphs {
                g.glyph.position += point(left, top);
                let Some(outline) = g.font.outline_glyph(g.glyph) else {
                    continue;
                };
                let rect = outline.px_bounds();
                if let Some(index) = g.link {
                    let area = links[index].1.get_or_insert(rect);
                    area.min.x = area.min.x.min(rect.min.x);
                    area.min.y = area.min.y.min(rect.min.y);
                    area.max.x = area.max.x.max(rect.max.x);
                    area.max.y = area.max.y.max(rect.max.y);
                }
                let origin = rect.min;
                let color = g.color.to_color_u8();
                outline.draw(|x, y, coverage| {
                    let Ok(x) = u32::try_from(origin.x as i64 + i64::from(x)) else {
                        return;
                    };
                    let Ok(y) = u32::try_from(origin.y as i64 + i64::from(y)) else {
                        return;
                    };
                    if x >= width || y >= height {
                        return;
                    }
                    let pixel = &mut pixels[(y * width + x) as usize];
                    let blend = |src: u8, dst: u8| {
                        (f32::from(src) * coverage + f32::from(dst) * (1. - coverage)).round() as u8
                    };
                    if let Some(result) = PremultipliedColorU8::from_rgba(
                        blend(color.red(), pixel.red()),
                        blend(color.green(), pixel.green()),
                        blend(color.blue(), pixel.blue()),
                        255,
                    ) {
                        *pixel = result;
                    }
                });
            }
            top += line.height;
        }
        for (url, area) in links {
            if let Some(b) = area {
                self.text_links.push(SlideVideo {
                    url,
                    geometry: Geometry {
                        x: b.min.x as i64,
                        y: b.min.y as i64,
                        width: b.width().max(1.) as i64,
                        height: b.height().max(1.) as i64,
                    },
                });
            }
        }
        Ok(())
    }
}
