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

/// Cumulative reuse shared by the render world and the main world's diagnostic recorder.
#[derive(bevy_ecs::resource::Resource, Clone, Default)]
pub(crate) struct Bc7UploadStats(std::sync::Arc<Bc7Counters>);

#[derive(Default)]
struct Bc7Counters {
    uploads: std::sync::atomic::AtomicUsize,
    bytes: std::sync::atomic::AtomicU64,
}

impl Bc7UploadStats {
    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) fn uploads_avoided(&self) -> usize {
        self.0.uploads.load(std::sync::atomic::Ordering::Relaxed)
    }

    #[cfg(any(target_arch = "wasm32", test))]
    pub(crate) fn bytes_avoided(&self) -> u64 {
        self.0.bytes.load(std::sync::atomic::Ordering::Relaxed)
    }
}

const MAX_BC7_INDEX_ENTRIES: usize = 2048;
const MIN_BC7_BYTES: usize = 64 * 1024;

/// Per-render-world index of immutable uploads. Weak entries never pin a texture.
#[doc(hidden)]
pub struct Bc7TextureIndex {
    stats: Bc7UploadStats,
    entries: bevy_platform::collections::HashMap<
        (u32, u32, TextureFormat, [u8; 32]),
        crate::render_resource::WeakTexture,
    >,
}

impl bevy_ecs::world::FromWorld for Bc7TextureIndex {
    fn from_world(world: &mut bevy_ecs::world::World) -> Self {
        Self {
            stats: world.resource::<Bc7UploadStats>().clone(),
            entries: Default::default(),
        }
    }
}

impl Bc7TextureIndex {
    fn upload(
        &mut self,
        image: &Image,
        create: impl FnOnce() -> Texture,
    ) -> Texture {
        let Some(key) = upload_key(image) else {
            return create();
        };
        if let Some(texture) = self.entries.get(&key).and_then(|entry| entry.upgrade()) {
            use std::sync::atomic::Ordering::Relaxed;
            self.stats.0.uploads.fetch_add(1, Relaxed);
            // Single-level BC7 uses one byte per pixel for block-aligned images.
            let bytes = image.data.as_ref().map_or(0, Vec::len);
            self.stats.0.bytes.fetch_add(bytes as u64, Relaxed);
            return texture;
        }
        let texture = create();
        // Bound stale metadata even across repeated realm changes.
        if self.entries.len() >= MAX_BC7_INDEX_ENTRIES {
            self.entries.retain(|_, entry| entry.is_alive());
            if self.entries.len() >= MAX_BC7_INDEX_ENTRIES {
                return texture;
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
        bevy_ecs::system::Local<'static, Bc7TextureIndex>,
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
            bc7_digest: source.bc7_digest.take(),
            ..source.clone()
        })
    }

    /// Converts the extracted image into a [`GpuImage`].
    fn prepare_asset(
        image: Self::SourceAsset,
        _id: AssetId<Self::SourceAsset>,
        (render_device, render_queue, default_sampler, index): &mut SystemParamItem<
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
                index.upload(&image, create)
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
/// the loading task so release builds avoid hashing on the render worker.
pub fn prepare_bc7_upload(image: &mut Image) {
    if cfg!(target_arch = "wasm32") {
        mark_immutable_bc7(image);
    }
}

fn mark_immutable_bc7(image: &mut Image) {
    if image.asset_usage == RenderAssetUsages::RENDER_WORLD
        && image.texture_descriptor.usage
            == (TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST)
        && eligible_bc7(image)
        && let Some(data) = &image.data
    {
        image.bc7_digest = Some(Box::new(*blake3::hash(data).as_bytes()));
        image.texture_descriptor.usage = TextureUsages::TEXTURE_BINDING;
    }
}

fn upload_key(image: &Image) -> Option<(u32, u32, TextureFormat, [u8; 32])> {
    let digest = image.bc7_digest.as_deref()?;
    let desc = &image.texture_descriptor;
    // A stamped image can be modified before upload. Recheck its layout in every build.
    if desc.usage != TextureUsages::TEXTURE_BINDING || !eligible_bc7(image) {
        return None;
    }
    debug_assert_eq!(
        blake3::hash(image.data.as_deref()?).as_bytes(),
        digest,
        "clear bc7_digest before replacing pixels"
    );
    Some((desc.size.width, desc.size.height, desc.format, *digest))
}

fn eligible_bc7(image: &Image) -> bool {
    let Some(bytes) = image.data.as_ref().map(Vec::len) else {
        return false;
    };
    let desc = &image.texture_descriptor;
    let size = desc.size;
    let (width, height) = desc.format.block_dimensions();
    matches!(
        desc.format,
        TextureFormat::Bc7RgbaUnorm | TextureFormat::Bc7RgbaUnormSrgb
    ) && desc.dimension == wgpu::TextureDimension::D2
        && desc.sample_count == 1
        && desc.mip_level_count == 1
        && size.depth_or_array_layers == 1
        && desc.view_formats.is_empty()
        && bytes >= MIN_BC7_BYTES
        && size.width % width == 0
        && size.height % height == 0
        && u64::from(size.width) * u64::from(size.height) == bytes as u64
}

#[cfg(test)]
mod bc7_upload_tests {
    use super::*;

    fn candidate() -> Image {
        let mut image = Image::default();
        image.texture_descriptor.size = Extent3d {
            width: 256,
            height: 256,
            depth_or_array_layers: 1,
        };
        image.texture_descriptor.format = TextureFormat::Bc7RgbaUnormSrgb;
        image.texture_descriptor.usage = TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST;
        image.data = Some(vec![0; 65536]);
        image.asset_usage = RenderAssetUsages::RENDER_WORLD;
        image
    }

    #[test]
    fn only_render_only_sampled_images_are_stamped() {
        let image = candidate();
        let mut unstamped = image.clone();
        unstamped.texture_descriptor.usage = TextureUsages::TEXTURE_BINDING;
        assert!(upload_key(&unstamped).is_none());
        let mut retained = image.clone();
        retained.asset_usage |= RenderAssetUsages::MAIN_WORLD;
        mark_immutable_bc7(&mut retained);
        assert!(retained.bc7_digest.is_none());
        let mut writable = image.clone();
        writable.texture_descriptor.usage |= TextureUsages::STORAGE_BINDING;
        mark_immutable_bc7(&mut writable);
        assert!(writable.bc7_digest.is_none());
    }

    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "clear bc7_digest before replacing pixels")]
    fn same_size_edit_invalidates_a_stamp() {
        let mut image = candidate();
        mark_immutable_bc7(&mut image);
        image.data.as_mut().unwrap()[0] ^= 1;
        let _ = upload_key(&image);
    }

    #[test]
    fn digest_moves_with_pixels() {
        let mut image = candidate();
        mark_immutable_bc7(&mut image);
        let key = upload_key(&image).unwrap();
        assert_eq!(
            key.3,
            *blake3::hash(image.data.as_ref().unwrap()).as_bytes()
        );
        let mut extracted = image.clone();
        let copy = GpuImage::take_gpu_copy(&mut extracted, None).unwrap();
        assert_eq!(upload_key(&copy), Some(key));
        assert!(extracted.bc7_digest.is_none());
        image.texture_descriptor.usage |= TextureUsages::COPY_DST;
        assert!(upload_key(&image).is_none());
    }

    #[test]
    fn rejects_incompatible_layouts() {
        let mut image = candidate();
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

    #[test]
    fn index_reuses_live_textures_and_bounds_metadata() {
        let instance = wgpu::Instance::default();
        let adapter = bevy_tasks::block_on(instance.request_adapter(&Default::default()))
            .expect("BC7 texture lifetime test requires a graphics adapter");
        let (device, _queue) =
            bevy_tasks::block_on(adapter.request_device(&Default::default(), None)).unwrap();
        let device = RenderDevice::from(device);
        // Only the lifetime of the GPU handle matters here, no BC7 adapter feature required.
        let create = || device.create_texture(&Image::default().texture_descriptor);
        let mut image = candidate();
        mark_immutable_bc7(&mut image);
        let stats = Bc7UploadStats::default();
        let mut index = Bc7TextureIndex {
            entries: Default::default(),
            stats: stats.clone(),
        };
        let first = index.upload(&image, create);
        assert_eq!(
            index.upload(&image, || unreachable!()).id(),
            first.id()
        );
        assert_eq!(stats.uploads_avoided(), 1);
        assert_eq!(stats.bytes_avoided(), 65536);
        drop(first);
        let live = index.upload(&image, create);
        assert_eq!(stats.uploads_avoided(), 1);
        let key = upload_key(&image).unwrap();
        index.entries.clear();
        for i in 0..MAX_BC7_INDEX_ENTRIES {
            index
                .entries
                .insert((i as u32, 0, key.2, key.3), live.downgrade());
        }
        index
            .entries
            .insert((0, 0, key.2, key.3), create().downgrade());
        let replacement = index.upload(&image, create);
        assert_eq!(index.entries.len(), MAX_BC7_INDEX_ENTRIES);
        let mut image = candidate();
        image.data.as_mut().unwrap()[0] = 1;
        mark_immutable_bc7(&mut image);
        index.upload(&image, create);
        assert_eq!(index.entries.len(), MAX_BC7_INDEX_ENTRIES);
        assert_eq!(index.entries[&key].upgrade().unwrap().id(), replacement.id());
        assert!(!index.entries.contains_key(&upload_key(&image).unwrap()));
    }
}
