#![forbid(unsafe_code)]

pub mod policy;

use bevy::{asset::io::embedded::EmbeddedAssetRegistry, prelude::*};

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
/// shader *files*, so a change that alters generated shaders without touching
/// them (e.g. the naga_oil override-emit-order fix) is invisible to it. Bump
/// this to force every client to drop its stale cached pipelines on next load.
#[cfg(target_arch = "wasm32")]
const GPU_CACHE_SALT: u32 = 1;

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn gpu_cache_hash() -> String {
    format!("{}-{}", precomputed_shader_hash(), GPU_CACHE_SALT)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;

    fn collect_asset_paths(dir: &Path, base: &Path, out: &mut Vec<String>) {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .expect("read assets dir")
            .map(|e| e.expect("dir entry").path())
            .collect();
        entries.sort();
        for path in entries {
            if path.is_dir() {
                collect_asset_paths(&path, base, out);
            } else if path.is_file() {
                let rel = path
                    .strip_prefix(base)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push(rel);
            }
        }
    }

    #[test]
    fn no_forbidden_dead_assets_exist_in_tree() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/assets");
        let mut paths = Vec::new();
        collect_asset_paths(&base, &base, &mut paths);
        assert!(!paths.is_empty(), "expected embedded assets in src/assets");

        let forbidden: Vec<_> = paths
            .iter()
            .filter(|p| policy::is_forbidden(p))
            .cloned()
            .collect();
        assert!(
            forbidden.is_empty(),
            "dead/forbidden assets found under src/assets: {forbidden:?}"
        );
    }

    #[test]
    fn test_only_screenshots_are_excluded_from_wasm32() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/assets");
        let mut paths = Vec::new();
        collect_asset_paths(&base, &base, &mut paths);

        let screenshots: Vec<_> = paths
            .iter()
            .filter(|p| p.starts_with("images/screenshots/"))
            .collect();
        assert!(
            !screenshots.is_empty(),
            "expected golden screenshots for native automatic_testing"
        );

        for path in screenshots {
            assert!(
                !policy::embed_in_binary(path, true, false),
                "screenshot {path} must not be embedded in wasm32 builds"
            );
            assert!(
                !policy::embed_in_binary(path, true, true),
                "screenshot {path} must not be embedded in avatar-preview builds"
            );
            assert!(
                policy::embed_in_binary(path, false, false),
                "screenshot {path} must remain embedded in native builds for automatic_testing"
            );
        }
    }

    #[test]
    fn precomputed_shader_hash_is_nonzero() {
        assert_ne!(precomputed_shader_hash(), 0);
    }
}
