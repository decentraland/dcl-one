#![forbid(unsafe_code)]

use bevy::{asset::io::embedded::EmbeddedAssetRegistry, prelude::*};

mod cleanup;
pub use cleanup::ImageCleanupPlugin;

/// Embedded screenshot references. Tests save captures under `assets/<this directory>`
/// relative to the working directory.
/// Keep this path in sync with the scene CI workflow.
pub const SCREENSHOT_REFERENCE_DIR: &str = "images/screenshots";

include!(concat!(env!("OUT_DIR"), "/generated_asset_embedding.rs"));

pub struct EmbedAssetsPlugin;

impl Plugin for EmbedAssetsPlugin {
    fn build(&self, app: &mut App) {
        let embedded = app.world_mut().resource_mut::<EmbeddedAssetRegistry>();
        embed_assets(embedded.into_inner());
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
