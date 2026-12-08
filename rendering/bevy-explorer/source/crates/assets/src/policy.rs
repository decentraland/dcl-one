//! Classification rules for assets under `crates/assets/src/assets/`.
//!
//! Shared between `build.rs` (which generates the compile-time embedding table)
//! and runtime code / tests so the target inclusion policy has a single source
//! of truth.

/// Directories whose assets are golden test fixtures used only by native
/// automated testing (`--test_scenes`). Never embedded in `wasm32` builds.
pub const NATIVE_ONLY_PREFIXES: &[&str] = &["images/screenshots/"];

/// Directories known to have held removed dead assets. Kept as a guard so
/// unreferenced files cannot be accidentally re-introduced.
pub const FORBIDDEN_PREFIXES: &[&str] = &["images/skybox/"];

/// The embedded files an avatar-only build (feature `avatar-preview`) keeps.
pub fn preview_asset(relative_path: &str) -> bool {
    relative_path.starts_with("shaders/")
        || relative_path.starts_with("avatars/")
        || relative_path == "animations/idle.glb"
}

/// Whether `relative_path` is a native-only test asset excluded from `wasm32`.
pub fn is_native_only(relative_path: &str) -> bool {
    NATIVE_ONLY_PREFIXES
        .iter()
        .any(|prefix| relative_path.starts_with(prefix))
}

/// Whether `relative_path` lies under a forbidden dead-asset directory.
pub fn is_forbidden(relative_path: &str) -> bool {
    FORBIDDEN_PREFIXES
        .iter()
        .any(|prefix| relative_path.starts_with(prefix))
}

/// Whether `relative_path` should be embedded via `include_bytes!` for the
/// given compilation target and feature flags.
pub fn embed_in_binary(relative_path: &str, is_wasm32: bool, avatar_preview: bool) -> bool {
    if avatar_preview {
        return preview_asset(relative_path);
    }
    if is_wasm32 && is_native_only(relative_path) {
        return false;
    }
    true
}
