/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

//! CSS Masking Level 1 (`mask-image`, `mask-origin`, `mask-clip`, `mask-size`,
//! `mask-position`, `mask-composite`) display-list lowering for WebRender.

use std::hash::{Hash, Hasher};

use app_units::Au;
use euclid::Size2D;
use paint_api::{CrossProcessPaintApi, SerializableImageData};
use rustc_hash::{FxHashMap, FxHashSet, FxHasher};
use servo_base::generic_channel::GenericSharedMemory;
use style::properties::longhands::mask_clip::single_value::computed_value::T as MaskClip;
use style::properties::longhands::mask_origin::single_value::computed_value::T as MaskOrigin;
use style::values::computed::background::BackgroundSize as MaskSize;
use style::values::specified::svg::MaskComposite;
use webrender_api::units::DeviceIntSize;
use webrender_api::{
    self as wr, BorderRadius, ClipChainId, ClipMode, ComplexClipRegion, SpatialId, units,
};

use crate::context::ResolvedImage;
use crate::display_list::{DisplayListBuilder, ToWebRender, gradient, offset_radii};
use crate::fragment_tree::BoxFragment;
use crate::geom::PhysicalPoint;

/// Per-document cache of WebRender [`wr::ImageKey`]s allocated for rasterized CSS gradient
/// `mask-image` layers.
///
/// Tracks which keys were referenced during each display-list build so unused masks are
/// evicted cleanly via [`CrossProcessPaintApi::delete_image`] instead of leaking GPU memory.
#[derive(Default)]
pub(crate) struct GradientMaskCache {
    entries: FxHashMap<u64, wr::ImageKey>,
    used_this_frame: FxHashSet<u64>,
}

impl GradientMaskCache {
    /// Mark the start of a new display-list build.
    pub(crate) fn begin_frame(&mut self) {
        self.used_this_frame.clear();
    }

    /// Look up or upload a rasterized BGRA8 gradient mask texture.
    fn get_or_upload(
        &mut self,
        paint_api: &CrossProcessPaintApi,
        webview_id: servo_base::id::WebViewId,
        width: i32,
        height: i32,
        bgra: &[u8],
    ) -> Option<wr::ImageKey> {
        let mut hasher = FxHasher::default();
        width.hash(&mut hasher);
        height.hash(&mut hasher);
        bgra.hash(&mut hasher);
        let cache_key = hasher.finish();

        self.used_this_frame.insert(cache_key);
        if let Some(&existing) = self.entries.get(&cache_key) {
            return Some(existing);
        }

        let image_key = paint_api.generate_image_key_blocking(webview_id)?;
        let descriptor = wr::ImageDescriptor::new(
            width,
            height,
            wr::ImageFormat::BGRA8,
            wr::ImageDescriptorFlags::empty(),
        );
        paint_api.add_image(
            image_key,
            descriptor,
            SerializableImageData::Raw(GenericSharedMemory::from_bytes(bgra)),
            false,
        );
        self.entries.insert(cache_key, image_key);
        Some(image_key)
    }

    /// Delete any cached gradient masks that were not referenced in the latest display list.
    pub(crate) fn prune_unused(&mut self, paint_api: &CrossProcessPaintApi) {
        let used = &self.used_this_frame;
        self.entries.retain(|hash, image_key| {
            if used.contains(hash) {
                true
            } else {
                paint_api.delete_image(*image_key);
                false
            }
        });
    }

    /// Delete all cached gradient masks (called when the owning `LayoutThread` is dropped).
    pub(crate) fn clear(&mut self, paint_api: &CrossProcessPaintApi) {
        for (_, image_key) in self.entries.drain() {
            paint_api.delete_image(image_key);
        }
        self.used_this_frame.clear();
    }
}

/// Apply all CSS `mask-*` layers on `fragment`, returning an updated WebRender clip chain.
///
/// Supports:
/// - 2-layer solid-rect `mask-composite: exclude` / `subtract` lowered directly to GPU
///   [`ClipMode::ClipOut`] rounded-rect clips (gradient borders and transparent cutouts).
/// - `mask-image: url(...)` SVG and raster images lowered to `define_clip_image_mask`.
/// - `mask-image: linear-gradient(...)` / `radial-gradient(...)` rasterized into cached
///   WebRender `ImageMask` textures.
pub(super) fn apply_css_masks(
    builder: &mut DisplayListBuilder<'_>,
    fragment: &BoxFragment,
    containing_block_origin: PhysicalPoint<Au>,
    spatial_id: SpatialId,
    mut clip_chain_id: Option<ClipChainId>,
) -> Option<ClipChainId> {
    let style = fragment.style();
    let svg = style.get_svg();
    let origin_vec = containing_block_origin.to_vector();

    let border_rect = fragment.border_rect().translate(origin_vec).to_webrender();
    if border_rect.width() <= 0.0 || border_rect.height() <= 0.0 {
        return clip_chain_id;
    }
    let padding_rect = fragment.padding_rect().translate(origin_vec).to_webrender();
    let content_rect = fragment.content_rect().translate(origin_vec).to_webrender();

    let border_radii = fragment.border_radius();
    let border_offsets = fragment.border.to_webrender();
    let padding_offsets = fragment.padding.to_webrender();
    let padding_radii = offset_radii(border_radii, -border_offsets);
    let content_radii = offset_radii(border_radii, -(border_offsets + padding_offsets));

    let origin_box_for = |layer_index: usize| -> units::LayoutRect {
        if svg.mask_origin.0.is_empty() {
            return border_rect;
        }
        match svg.mask_origin.0[layer_index % svg.mask_origin.0.len()] {
            MaskOrigin::BorderBox => border_rect,
            MaskOrigin::PaddingBox => padding_rect,
            MaskOrigin::ContentBox => content_rect,
        }
    };

    let clip_box_for = |layer_index: usize| -> (units::LayoutRect, BorderRadius) {
        if svg.mask_clip.0.is_empty() {
            return (border_rect, border_radii);
        }
        match svg.mask_clip.0[layer_index % svg.mask_clip.0.len()] {
            MaskClip::BorderBox => (border_rect, border_radii),
            MaskClip::PaddingBox => (padding_rect, padding_radii),
            MaskClip::ContentBox => (content_rect, content_radii),
            _ => (border_rect, border_radii),
        }
    };

    let compute_mask_rect = |layer_index: usize,
                             origin_rect: units::LayoutRect,
                             nat_size: Option<(f32, f32)>|
     -> Option<units::LayoutRect> {
        let area_size = origin_rect.size();
        if area_size.width <= 0.0 || area_size.height <= 0.0 {
            return None;
        }
        let nat_ratio = nat_size.and_then(|(w, h)| (w > 0.0 && h > 0.0).then_some(w / h));
        let fit_box = |is_contain: bool| -> units::LayoutSize {
            let mut s = area_size;
            if let Some(nr) = nat_ratio {
                let pr = area_size.width / area_size.height;
                let fit_width = if is_contain { pr <= nr } else { pr > nr };
                if fit_width {
                    s.height = s.width / nr;
                } else {
                    s.width = s.height * nr;
                }
            }
            s
        };
        let mask_size = if svg.mask_size.0.is_empty() {
            area_size
        } else {
            match &svg.mask_size.0[layer_index % svg.mask_size.0.len()] {
                MaskSize::Contain => fit_box(true),
                MaskSize::Cover => fit_box(false),
                MaskSize::ExplicitSize { width, height } => {
                    let w = width.non_auto().map(|lp| {
                        lp.0.to_used_value(Au::from_f32_px(area_size.width))
                            .to_f32_px()
                    });
                    let h = height.non_auto().map(|lp| {
                        lp.0.to_used_value(Au::from_f32_px(area_size.height))
                            .to_f32_px()
                    });
                    match (w, h) {
                        (Some(w), Some(h)) => units::LayoutSize::new(w, h),
                        (Some(w), None) => {
                            units::LayoutSize::new(w, nat_ratio.map_or(area_size.height, |r| w / r))
                        }
                        (None, Some(h)) => {
                            units::LayoutSize::new(nat_ratio.map_or(area_size.width, |r| h * r), h)
                        }
                        (None, None) => {
                            if let Some((nw, nh)) = nat_size {
                                if nw > 0.0 && nh > 0.0 {
                                    units::LayoutSize::new(nw, nh)
                                } else {
                                    fit_box(true)
                                }
                            } else {
                                area_size
                            }
                        }
                    }
                }
            }
        };
        if mask_size.width <= 0.0 || mask_size.height <= 0.0 {
            return None;
        }
        let pos_x = if svg.mask_position_x.0.is_empty() {
            0.0
        } else {
            svg.mask_position_x.0[layer_index % svg.mask_position_x.0.len()]
                .to_used_value(Au::from_f32_px(area_size.width - mask_size.width))
                .to_f32_px()
        };
        let pos_y = if svg.mask_position_y.0.is_empty() {
            0.0
        } else {
            svg.mask_position_y.0[layer_index % svg.mask_position_y.0.len()]
                .to_used_value(Au::from_f32_px(area_size.height - mask_size.height))
                .to_f32_px()
        };
        Some(units::LayoutRect::from_origin_and_size(
            units::LayoutPoint::new(origin_rect.min.x + pos_x, origin_rect.min.y + pos_y),
            mask_size,
        ))
    };

    let node = fragment.base.tag.map(|tag| tag.node);

    // Fast GPU path for 2-layer solid-rect `mask-composite: exclude` / `subtract`.
    let has_exclude = svg
        .mask_composite
        .0
        .iter()
        .any(|c| matches!(c, MaskComposite::Exclude | MaskComposite::Subtract));
    if svg.mask_image.0.len() == 2 && has_exclude {
        let r0 = builder
            .image_resolver
            .resolve_image(node, &svg.mask_image.0[0]);
        let r1 = builder
            .image_resolver
            .resolve_image(node, &svg.mask_image.0[1]);
        if let (Ok(ResolvedImage::Gradient(g0)), Ok(ResolvedImage::Gradient(g1))) = (r0, r1) {
            if gradient::is_solid_opaque_gradient(&style, g0)
                && gradient::is_solid_opaque_gradient(&style, g1)
            {
                let layer_shape = |idx: usize| -> Option<(units::LayoutRect, BorderRadius)> {
                    let origin_rect = origin_box_for(idx);
                    let mask_rect = compute_mask_rect(idx, origin_rect, None)?;
                    let (clip_rect, clip_radii) = clip_box_for(idx);
                    let covers_clip = mask_rect.min.x <= clip_rect.min.x + 0.5
                        && mask_rect.min.y <= clip_rect.min.y + 0.5
                        && mask_rect.max.x >= clip_rect.max.x - 0.5
                        && mask_rect.max.y >= clip_rect.max.y - 0.5;
                    if covers_clip {
                        Some((clip_rect, clip_radii))
                    } else {
                        Some((mask_rect, BorderRadius::zero()))
                    }
                };
                if let (Some((rect0, radii0)), Some((rect1, radii1))) =
                    (layer_shape(0), layer_shape(1))
                {
                    let (outer_rect, outer_radii, hole_rect, hole_radii) =
                        select_outer_and_hole(border_rect, rect0, radii0, rect1, radii1);
                    let mut clips = Vec::with_capacity(2);
                    if outer_rect != border_rect || !outer_radii.is_zero() {
                        clips.push(builder.wr().define_clip_rounded_rect(
                            spatial_id,
                            ComplexClipRegion {
                                rect: outer_rect,
                                radii: outer_radii,
                                mode: ClipMode::Clip,
                            },
                        ));
                    }
                    if hole_rect.width() > 0.0 && hole_rect.height() > 0.0 {
                        clips.push(builder.wr().define_clip_rounded_rect(
                            spatial_id,
                            ComplexClipRegion {
                                rect: hole_rect,
                                radii: hole_radii,
                                mode: ClipMode::ClipOut,
                            },
                        ));
                    }
                    if !clips.is_empty() {
                        clip_chain_id = Some(builder.wr().define_clip_chain(clip_chain_id, clips));
                    }
                    return clip_chain_id;
                }
            }
        }
    }

    // Per-layer mask application: `url(...)` images and CSS linear/radial gradient fades.
    let scale = builder.device_pixel_ratio.get();
    for (layer_index, image) in svg.mask_image.0.iter().enumerate() {
        let origin_rect = origin_box_for(layer_index);
        match builder.image_resolver.resolve_image(node, image) {
            Ok(ResolvedImage::Image { image, size, .. }) => {
                let Some(mask_rect) =
                    compute_mask_rect(layer_index, origin_rect, Some((size.width, size.height)))
                else {
                    continue;
                };
                let preferred_size: DeviceIntSize = Size2D::new(
                    (mask_rect.width() * scale).ceil().max(1.0),
                    (mask_rect.height() * scale).ceil().max(1.0),
                )
                .to_i32();
                let Some(image_key) = builder.image_resolver.image_key_from_cached_image(
                    &image,
                    preferred_size,
                    node,
                ) else {
                    continue;
                };
                let mask_clip_id = builder.wr().define_clip_image_mask(
                    spatial_id,
                    wr::ImageMask {
                        image: image_key,
                        rect: mask_rect,
                    },
                    &[],
                    wr::FillRule::Nonzero,
                );
                clip_chain_id = Some(
                    builder
                        .wr()
                        .define_clip_chain(clip_chain_id, [mask_clip_id]),
                );
            }
            Ok(ResolvedImage::Gradient(gradient)) => {
                if gradient::is_solid_opaque_gradient(&style, gradient) {
                    continue;
                }
                let Some(mask_rect) = compute_mask_rect(layer_index, origin_rect, None) else {
                    continue;
                };
                let Some((tex_w, tex_h, bgra)) =
                    gradient::rasterize_gradient_alpha_mask(&style, gradient, mask_rect.size())
                else {
                    continue;
                };
                let Some(image_key) = builder.gradient_mask_cache.get_or_upload(
                    builder.paint_api,
                    builder.webview_id,
                    tex_w,
                    tex_h,
                    &bgra,
                ) else {
                    continue;
                };
                let mask_clip_id = builder.wr().define_clip_image_mask(
                    spatial_id,
                    wr::ImageMask {
                        image: image_key,
                        rect: mask_rect,
                    },
                    &[],
                    wr::FillRule::Nonzero,
                );
                clip_chain_id = Some(
                    builder
                        .wr()
                        .define_clip_chain(clip_chain_id, [mask_clip_id]),
                );
            }
            _ => {}
        }
    }

    clip_chain_id
}

/// Given two solid mask shapes under `mask-composite: exclude`, pick the shape with the larger
/// visible area inside `border_rect` as the outer clip and the smaller shape as the `ClipOut` hole.
fn select_outer_and_hole(
    border_rect: units::LayoutRect,
    rect0: units::LayoutRect,
    radii0: BorderRadius,
    rect1: units::LayoutRect,
    radii1: BorderRadius,
) -> (
    units::LayoutRect,
    BorderRadius,
    units::LayoutRect,
    BorderRadius,
) {
    let visible_area = |r: units::LayoutRect| -> f32 {
        r.intersection(&border_rect)
            .map_or(0.0, |i| i.width().max(0.0) * i.height().max(0.0))
    };
    if visible_area(rect0) >= visible_area(rect1) {
        (rect0, radii0, rect1, radii1)
    } else {
        (rect1, radii1, rect0, radii0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f32, y: f32, w: f32, h: f32) -> units::LayoutRect {
        units::LayoutRect::from_origin_and_size(
            units::LayoutPoint::new(x, y),
            units::LayoutSize::new(w, h),
        )
    }

    #[test]
    fn exclude_selects_border_box_as_outer_and_content_box_as_hole() {
        let border = rect(0.0, 0.0, 200.0, 80.0);
        let content = rect(3.0, 3.0, 194.0, 74.0);
        let r_outer = BorderRadius::uniform(12.0);
        let r_inner = BorderRadius::uniform(9.0);

        let (outer, outer_r, hole, hole_r) =
            select_outer_and_hole(border, content, r_inner, border, r_outer);
        assert_eq!(outer, border);
        assert_eq!(outer_r, r_outer);
        assert_eq!(hole, content);
        assert_eq!(hole_r, r_inner);
    }

    #[test]
    fn exclude_handles_partially_offscreen_cutout_rect() {
        let border = rect(0.0, 0.0, 1280.0, 720.0);
        let hole_in = rect(-200.0, 80.0, 560.0, 640.0);
        let (outer, _, hole, _) = select_outer_and_hole(
            border,
            border,
            BorderRadius::zero(),
            hole_in,
            BorderRadius::zero(),
        );
        assert_eq!(outer, border);
        assert_eq!(hole, hole_in);
    }
}
