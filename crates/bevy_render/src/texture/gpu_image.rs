use crate::{
    render_asset::{PrepareAssetError, RenderAsset, RenderAssetUsages},
    render_resource::{DefaultImageSampler, Sampler, Texture, TextureView},
    renderer::{RenderDevice, RenderQueue},
};
use bevy_asset::{AssetId, RenderAssetTransferPriority};
use bevy_ecs::system::{lifetimeless::SRes, SystemParamItem};
use bevy_image::{Image, ImageSampler};
use bevy_math::{AspectRatio, UVec2};
use wgpu::{Extent3d, TexelCopyBufferLayout, TextureFormat, TextureUsages};
use wgpu_types::{TextureDescriptor, TextureViewDescriptor};

/// The GPU-representation of an [`Image`].
/// Consists of the [`Texture`], its [`TextureView`] and the corresponding [`Sampler`], and the texture's size.
#[derive(Debug, Clone)]
pub struct GpuImage {
    pub texture: Texture,
    pub texture_view: TextureView,
    pub texture_format: TextureFormat,
    pub sampler: Sampler,
    pub size: Extent3d,
    pub mip_level_count: u32,
    pub had_data: bool,
    pub texture_descriptor: TextureDescriptor<Option<&'static str>, &'static [TextureFormat]>,
    pub texture_view_descriptor: Option<TextureViewDescriptor<Option<&'static str>>>,
}

/// Cumulative reuse count shared by the render world and the main world's debug panel.
#[derive(bevy_ecs::resource::Resource, Clone, Default)]
pub struct SampledUploadStats(std::sync::Arc<std::sync::atomic::AtomicUsize>);

impl SampledUploadStats {
    /// Number of texture uploads avoided since startup.
    pub fn hits(&self) -> usize {
        self.0.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// Per-render-world index of immutable uploads. Weak entries never pin a texture.
#[derive(Default)]
pub struct SampledTextureIndex {
    entries: bevy_platform::collections::HashMap<
        (u32, u32, TextureFormat, [u8; 32]),
        crate::render_resource::WeakTexture,
    >,
}

impl SampledTextureIndex {
    fn upload(
        &mut self,
        image: &Image,
        stats: &SampledUploadStats,
        create: impl FnOnce() -> Texture,
    ) -> Texture {
        let Some(key) = upload_key(image) else {
            return create();
        };
        if let Some(texture) = self.entries.get(&key).and_then(|entry| entry.upgrade()) {
            stats.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            return texture;
        }
        let texture = create();
        // Bound stale metadata even across repeated realm changes.
        if self.entries.len() == 2048 {
            self.entries.retain(|_, entry| entry.is_alive());
            if self.entries.len() == 2048 {
                self.entries.clear();
            }
        }
        self.entries.insert(key, texture.downgrade());
        texture
    }
}

impl RenderAsset for GpuImage {
    type SourceAsset = Image;
    type Param = (
        SRes<RenderDevice>,
        SRes<RenderQueue>,
        SRes<DefaultImageSampler>,
        SRes<SampledUploadStats>,
        bevy_ecs::system::Local<'static, SampledTextureIndex>,
    );

    #[inline]
    fn asset_usage(image: &Self::SourceAsset) -> RenderAssetUsages {
        image.asset_usage
    }

    #[inline]
    fn transfer_priority(
        image: &Self::SourceAsset,
    ) -> (RenderAssetTransferPriority, Option<usize>) {
        (image.transfer_priority, image.data.as_ref().map(Vec::len))
    }

    fn take_gpu_copy(
        source: &mut Self::SourceAsset,
        previous_gpu_asset: Option<&Self>,
    ) -> Option<Self::SourceAsset> {
        let data = source.data.take();

        let upload = data.is_some() || previous_gpu_asset.is_none_or(|prev| !prev.had_data);

        upload.then(|| Image {
            data,
            sampled_digest: source.sampled_digest.take(),
            ..source.clone()
        })
    }

    /// Converts the extracted image into a [`GpuImage`].
    fn prepare_asset(
        image: Self::SourceAsset,
        _id: AssetId<Self::SourceAsset>,
        (render_device, render_queue, default_sampler, stats, index): &mut SystemParamItem<
            Self::Param,
        >,
        previous_gpu_asset: Option<&Self>,
    ) -> Result<Self, PrepareAssetError<Self::SourceAsset>> {
        let had_data = image.data.is_some();
        let texture = if let Some(prev) = previous_gpu_asset
            && prev.texture_descriptor == image.texture_descriptor
            && prev
                .texture_descriptor
                .usage
                .contains(TextureUsages::COPY_DST)
            && let Some(block_bytes) = image.texture_descriptor.format.block_copy_size(None)
        {
            if let Some(ref data) = image.data {
                let (block_width, block_height) =
                    image.texture_descriptor.format.block_dimensions();

                // queue copy
                render_queue.write_texture(
                    prev.texture.as_image_copy(),
                    data,
                    TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(image.width() / block_width * block_bytes),
                        rows_per_image: Some(image.height() / block_height),
                    },
                    image.texture_descriptor.size,
                );
            }

            // TODO else could clear here? probably not necessary as textures without data are only useful as render
            // targets and will normally be overwritten immediately anyway

            // reuse previous texture
            prev.texture.clone()
        } else {
            if let Some(ref data) = image.data {
                let create = || {
                    render_device.create_texture_with_data(
                        render_queue,
                        &image.texture_descriptor,
                        // TODO: Is this correct? Do we need to use `MipMajor` if it's a ktx2 file?
                        wgpu::util::TextureDataOrder::default(),
                        data,
                    )
                };
                index.upload(&image, stats, create)
            } else {
                render_device.create_texture(&image.texture_descriptor)
            }
        };

        // Reuse a view only on the same texture. An immutable upload can resolve
        // to the same shared texture even without COPY_DST.
        let texture_view = if let Some(prev) = previous_gpu_asset.as_ref()
            && prev.texture.id() == texture.id()
            && prev.texture_view_descriptor == image.texture_view_descriptor
        {
            prev.texture_view.clone()
        } else {
            image
                .texture_view_descriptor
                .as_ref()
                .map(|desc| texture.create_view(desc))
                .unwrap_or_else(|| texture.create_view(&TextureViewDescriptor::default()))
        };
        let sampler = match image.sampler {
            ImageSampler::Default => (***default_sampler).clone(),
            ImageSampler::Descriptor(descriptor) => {
                render_device.create_sampler(&descriptor.as_wgpu())
            }
        };

        Ok(GpuImage {
            texture,
            texture_view,
            texture_format: image.texture_descriptor.format,
            sampler,
            size: image.texture_descriptor.size,
            mip_level_count: image.texture_descriptor.mip_level_count,
            had_data,
            texture_descriptor: image.texture_descriptor,
            texture_view_descriptor: image.texture_view_descriptor,
        })
    }
}

impl GpuImage {
    /// Returns the aspect ratio (width / height) of a 2D image.
    #[inline]
    pub fn aspect_ratio(&self) -> AspectRatio {
        AspectRatio::try_from_pixels(
            self.texture_descriptor.size.width,
            self.texture_descriptor.size.height,
        )
        .expect(
            "Failed to calculate aspect ratio: Image dimensions must be positive, non-zero values",
        )
    }

    /// Returns the size of a 2D image.
    #[inline]
    pub fn size_2d(&self) -> UVec2 {
        UVec2::new(
            self.texture_descriptor.size.width,
            self.texture_descriptor.size.height,
        )
    }
}

/// Called by the glTF loader before publishing an embedded image. Hash on
/// the loading task so preparing a frame never scans the payload.
pub fn prepare_sampled_upload(image: &mut Image) {
    if cfg!(target_arch = "wasm32") {
        mark_immutable_bc7(image);
    }
}

fn mark_immutable_bc7(image: &mut Image) {
    if image.texture_descriptor.usage == (TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST)
        && eligible_bc7(image)
        && let Some(data) = &image.data
    {
        image.sampled_digest = Some(Box::new(*blake3::hash(data).as_bytes()));
        image.texture_descriptor.usage = TextureUsages::TEXTURE_BINDING;
    }
}

fn upload_key(image: &Image) -> Option<(u32, u32, TextureFormat, [u8; 32])> {
    let digest = image.sampled_digest.as_deref()?;
    let desc = &image.texture_descriptor;
    if desc.usage != TextureUsages::TEXTURE_BINDING || !eligible_bc7(image) {
        return None;
    }
    Some((desc.size.width, desc.size.height, desc.format, *digest))
}

fn eligible_bc7(image: &Image) -> bool {
    let Some(bytes) = image.data.as_ref().map(Vec::len) else {
        return false;
    };
    let desc = &image.texture_descriptor;
    let size = desc.size;
    matches!(
        desc.format,
        TextureFormat::Bc7RgbaUnorm | TextureFormat::Bc7RgbaUnormSrgb
    ) && desc.dimension == wgpu::TextureDimension::D2
        && desc.sample_count == 1
        && desc.mip_level_count == 1
        && size.depth_or_array_layers == 1
        && desc.view_formats.is_empty()
        && bytes >= 64 * 1024
        && size.width % 4 == 0
        && size.height % 4 == 0
        && u64::from(size.width) * u64::from(size.height) == bytes as u64
}

#[cfg(test)]
mod sharing_tests {
    use super::*;

    #[test]
    fn sharing_requires_exact_immutable_single_level_bc7_data() {
        let mut image = Image::default();
        image.texture_descriptor.size = Extent3d {
            width: 256,
            height: 256,
            depth_or_array_layers: 1,
        };
        image.texture_descriptor.format = TextureFormat::Bc7RgbaUnormSrgb;
        image.texture_descriptor.usage = TextureUsages::TEXTURE_BINDING;
        image.data = Some(vec![0; 65536]);
        assert!(upload_key(&image).is_none());
        image.texture_descriptor.usage |= TextureUsages::COPY_DST;
        let mut writable = image.clone();
        writable.texture_descriptor.usage |= TextureUsages::STORAGE_BINDING;
        mark_immutable_bc7(&mut writable);
        assert!(writable.sampled_digest.is_none());
        let mut platform = image.clone();
        prepare_sampled_upload(&mut platform);
        assert_eq!(
            upload_key(&platform).is_some(),
            cfg!(target_arch = "wasm32")
        );
        mark_immutable_bc7(&mut image);
        let key = upload_key(&image).unwrap();
        assert_eq!(
            key.3,
            *blake3::hash(image.data.as_ref().unwrap()).as_bytes()
        );
        let mut extracted = image.clone();
        let copy = GpuImage::take_gpu_copy(&mut extracted, None).unwrap();
        assert_eq!(upload_key(&copy), Some(key));
        assert!(extracted.sampled_digest.is_none());
        image.texture_descriptor.usage |= TextureUsages::COPY_DST;
        assert!(upload_key(&image).is_none());
        image.texture_descriptor.mip_level_count = 2;
        assert!(!eligible_bc7(&image));
        image.texture_descriptor.mip_level_count = 1;
        image.texture_descriptor.size.depth_or_array_layers = 2;
        assert!(!eligible_bc7(&image));
        image.texture_descriptor.size.depth_or_array_layers = 1;
        image.texture_descriptor.format = TextureFormat::Rgba8Unorm;
        assert!(!eligible_bc7(&image));
        image.texture_descriptor.format = TextureFormat::Bc7RgbaUnorm;
        for bytes in [65535, 65537] {
            image.data = Some(vec![0; bytes]);
            assert!(!eligible_bc7(&image));
        }
        image.texture_descriptor.size.width = 257;
        image.data = Some(vec![0; 257 * 256]);
        assert!(!eligible_bc7(&image));
    }
}
