#![forbid(unsafe_code)]

use bevy::{asset::io::embedded::EmbeddedAssetRegistry, prelude::*};

include!(concat!(env!("OUT_DIR"), "/generated_asset_embedding.rs"));

pub struct EmbedAssetsPlugin;

pub const LOD_NOISE: Handle<Image> =
    bevy::asset::weak_handle!("44de4ab1-21d0-4a3b-8820-2484bec100d6");

impl Plugin for EmbedAssetsPlugin {
    fn build(&self, app: &mut App) {
        let embedded = app.world_mut().resource_mut::<EmbeddedAssetRegistry>();
        embed_assets(embedded.into_inner());
    }

    fn finish(&self, app: &mut App) {
        use bevy::{
            asset::RenderAssetUsages,
            render::render_resource::{Extent3d, TextureDimension, TextureFormat},
        };
        let Some(mut images) = app.world_mut().get_resource_mut::<Assets<Image>>() else {
            return;
        };
        // Red channel, row-major, from Christoph Peters' CC0 blue noise (64_64/LDR_LLL1_0.png).
        // https://github.com/Calinou/free-blue-noise-textures
        images.insert(
            LOD_NOISE.id(),
            Image::new(
                Extent3d {
                    width: 64,
                    height: 64,
                    depth_or_array_layers: 1,
                },
                TextureDimension::D2,
                include_bytes!("lod_noise.r8").to_vec(),
                TextureFormat::R8Unorm,
                RenderAssetUsages::RENDER_WORLD,
            ),
        );
    }
}

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;
/// Salt for the GPU pipeline-cache key. `precomputed_shader_hash` only sees the
/// shader *files* under `crates/assets/src/assets/shaders/`, so a change that
/// alters generated shaders or shaders/bind-group layouts outside that directory
/// (e.g. `visuals` shaders) is invisible to it. Bump this to force every client
/// to drop its stale cached pipelines on next load.
#[cfg(target_arch = "wasm32")]
const GPU_CACHE_SALT: u32 = 2;

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn gpu_cache_hash() -> String {
    format!("{}-{}", precomputed_shader_hash(), GPU_CACHE_SALT)
}
