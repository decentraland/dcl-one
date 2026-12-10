#![forbid(unsafe_code)]

#[cfg(test)]
mod policy;
#[cfg(all(not(feature = "avatar-preview"), any(test, target_arch = "wasm32")))]
mod web_assets;

use bevy::{asset::io::embedded::EmbeddedAssetRegistry, prelude::*};

#[cfg(all(target_arch = "wasm32", not(feature = "avatar-preview")))]
pub use web_assets::{set_assets_base_url, WebAssetsSourcePlugin};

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

    /// Maximum raw byte budget allowed to stay embedded in the `wasm32`
    /// Explorer binary (shaders, boot-critical avatar/idle assets, small UI
    /// icons). Prevents accidental multi-MB binary regressions.
    const MAX_WASM_EMBEDDED_RAW_BYTES: u64 = 1_500_000;

    fn collect_asset_paths(dir: &Path, base: &Path, out: &mut Vec<(String, u64)>) {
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
                let len = fs::metadata(&path).expect("asset metadata").len();
                out.push((rel, len));
            }
        }
    }

    #[test]
    fn forbidden_prefix_policy_matches_removed_skybox_only() {
        assert!(policy::is_forbidden("images/skybox/skybox_cubemap.png"));
        assert!(!policy::is_forbidden("sky/horizon_noise.png"));
    }

    #[test]
    fn test_only_screenshots_are_excluded_from_wasm32() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/assets");
        let mut paths = Vec::new();
        collect_asset_paths(&base, &base, &mut paths);

        let screenshots: Vec<_> = paths
            .iter()
            .filter(|(p, _)| p.starts_with("images/screenshots/"))
            .collect();
        assert!(
            !screenshots.is_empty(),
            "expected golden screenshots for native automatic_testing"
        );

        for (path, _) in screenshots {
            assert!(
                !policy::embed_in_binary(path, true, false),
                "screenshot {path} must not be embedded in wasm32 builds"
            );
            assert!(
                !policy::is_web_external(path),
                "screenshot {path} must not be staged as a web external asset"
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
    fn wasm_embedded_asset_budget_and_boot_critical_set() {
        let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/assets");
        let mut paths = Vec::new();
        collect_asset_paths(&base, &base, &mut paths);

        let mut wasm_embedded_bytes = 0u64;
        for (path, len) in &paths {
            if policy::embed_in_binary(path, true, false) {
                wasm_embedded_bytes += len;
            }
        }
        assert!(
            wasm_embedded_bytes <= MAX_WASM_EMBEDDED_RAW_BYTES,
            "wasm32 embedded assets ({wasm_embedded_bytes} bytes) exceed budget ({MAX_WASM_EMBEDDED_RAW_BYTES} bytes)"
        );

        // Shaders, ghost body and idle animation must stay embedded on wasm32.
        assert!(policy::embed_in_binary(
            "shaders/bound_material.wgsl",
            true,
            false
        ));
        assert!(policy::embed_in_binary(
            "avatars/ghost_body.glb",
            true,
            false
        ));
        assert!(policy::embed_in_binary("animations/idle.glb", true, false));

        // Large on-demand assets must be externalized on wasm32 and embedded on native.
        for path in [
            "lobby_stage/podium.glb",
            "animations/glide.glb",
            "landscape/layout/landscape.trees",
            "sounds/ui/toggle_enable.wav",
            "nft_shapes/Classic.glb",
            "sky/horizon_noise.png",
        ] {
            assert!(
                policy::is_web_external(path),
                "{path} should be web external"
            );
            assert!(
                !policy::embed_in_binary(path, true, false),
                "{path} must not be embedded on wasm32"
            );
            assert!(
                policy::embed_in_binary(path, false, false),
                "{path} must stay embedded on native"
            );
        }
    }

    #[cfg(not(feature = "avatar-preview"))]
    #[test]
    fn web_external_manifest_is_sorted_complete_and_resolves_safely() {
        assert!(!WEB_EXTERNAL_ASSETS.is_empty());
        assert!(
            WEB_EXTERNAL_ASSETS.windows(2).all(|w| w[0].0 < w[1].0),
            "WEB_EXTERNAL_ASSETS must be strictly sorted for binary_search"
        );

        let url = web_assets::resolve_external_url(
            "https://decentraland.org/play/engine/assets/",
            Path::new("lobby_stage/podium.glb"),
        )
        .expect("podium.glb must resolve");
        assert!(
            url.starts_with(
                "https://decentraland.org/play/engine/assets/lobby_stage/podium.glb?v="
            ),
            "unexpected resolved URL: {url}"
        );
        let hash = url.split("?v=").nth(1).unwrap();
        assert_eq!(hash.len(), 16);
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));

        // Path traversal, unknown files, boot-embedded files, and screenshots are rejected.
        for rejected in [
            "../pkg/webgpu_build_bg.wasm",
            "/etc/passwd",
            "shaders/bound_material.wgsl",
            "animations/idle.glb",
            "animations/thumbnails/wave.png",
            "images/screenshots/screenshot%2Fbevy_snapshot_ui_text_2.png.png",
        ] {
            assert_eq!(
                web_assets::resolve_external_url(
                    "https://decentraland.org/play/engine/assets",
                    Path::new(rejected)
                ),
                None,
                "{rejected} must not resolve via web-assets"
            );
        }
        // Invalid base URLs (non-HTTP, relative, empty, credentials, query/fragment, whitespace) are rejected.
        for bad_base in [
            "",
            "/play/engine/assets",
            "relative/assets",
            "javascript:alert(1)",
            "data:text/plain,hi",
            "https://",
            "https://user:pass@decentraland.org/assets",
            "https://decentraland.org/assets?x=1",
            "https://decentraland.org/assets#frag",
            "https://decentraland.org/assets with space",
        ] {
            assert_eq!(
                web_assets::validate_base_url(bad_base),
                None,
                "{bad_base:?} must be rejected"
            );
            assert_eq!(
                web_assets::resolve_external_url(bad_base, Path::new("lobby_stage/podium.glb")),
                None,
                "{bad_base:?} must not resolve"
            );
        }
        assert_eq!(
            web_assets::validate_base_url("http://127.0.0.1:4173/engine/assets/"),
            Some("http://127.0.0.1:4173/engine/assets".to_owned())
        );
    }

    #[test]
    fn precomputed_shader_hash_is_nonzero() {
        assert_ne!(precomputed_shader_hash(), 0);
    }
}
