#![forbid(unsafe_code)]

use bevy::{
    asset::RenderAssetTransferPriority,
    prelude::*,
    render::{
        camera::{CameraProjection, RenderTarget, RenderTargetInfo},
        render_asset::RenderAssetUsages,
        render_resource::{Extent3d, TextureDimension, TextureFormat, TextureUsages},
        view::RenderLayers,
    },
};

pub fn spawn_world_ui_view(
    commands: &mut Commands,
    images: &mut Assets<Image>,
    existing_image: Option<&Handle<Image>>,
) -> (Entity, Handle<Image>) {
    let image = existing_image.cloned().unwrap_or_else(|| {
        let mut image = Image::new_fill(
            Extent3d {
                width: 16,
                height: 16,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            &[0, 0, 0, 0],
            TextureFormat::Bgra8UnormSrgb,
            RenderAssetUsages::all(),
        );
        image.data = None;
        image.texture_descriptor.usage |= TextureUsages::RENDER_ATTACHMENT;
        image.transfer_priority = RenderAssetTransferPriority::Immediate;
        images.add(image)
    });

    let camera = commands
        .spawn((
            Camera2d,
            // this camera only renders ui; keep world entities out of its visibility pass
            RenderLayers::none(),
            Camera {
                target: RenderTarget::Image(image.clone().into()),
                order: -1,
                is_active: true,
                clear_color: bevy::render::camera::ClearColorConfig::Custom(Color::NONE),
                ..Default::default()
            },
        ))
        .id();
    debug!("spawn");

    (camera, image)
}

/// Point a camera's computed target at `size` now, as bevy's `camera_system` would next frame.
/// Render targets grow after ui layout, and `camera_system` runs before it, so without this
/// the frame that first renders into the grown image has its main texture, ui projection and
/// final blit sized to the old image, and everything sampling the image sees a stretched frame.
pub fn set_camera_target_size(camera: &mut Camera, projection: &mut Projection, size: UVec2) {
    let scale_factor = match &camera.target {
        RenderTarget::Image(target) => target.scale_factor.0,
        _ => 1.0,
    };
    camera.computed.target_info = Some(RenderTargetInfo {
        physical_size: size,
        scale_factor,
    });
    if let Some(size) = camera.logical_viewport_size() {
        if size.x != 0.0 && size.y != 0.0 {
            projection.update(size.x, size.y);
            camera.computed.clip_from_view = projection.get_clip_from_view();
        }
    }
}
