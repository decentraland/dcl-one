#![forbid(unsafe_code)]

pub mod asset_cache;
pub mod autopilot;
pub mod base_domain;
pub mod bounds_calc;
pub mod dynamics;
pub mod feature_flags;
pub mod frame;
pub mod gateway;
pub mod gpu_time;
pub mod inputs;
pub mod log_fields;
pub mod memory;
#[cfg(test)]
mod memory_tests;
pub mod movement_clip;
pub mod partition;
pub mod perf;
pub mod platform_ban;
pub mod profile;
pub mod rpc;
pub mod runtime_analytics;
#[cfg(not(target_arch = "wasm32"))]
pub mod scene_http;
pub mod scrub;
pub mod sets;
pub mod sky_preset;
pub mod structs;
pub mod sync;
pub mod terrain;
pub mod token_bucket;
pub mod trusted_realm;
pub mod util;

/// Asset URI prefix for on-demand bundled assets: `web-assets://` on `wasm32`
/// Explorer builds (fetched over HTTP from `engine/assets/`) and `embedded://`
/// on native and `avatar-preview` builds.
#[cfg(all(target_arch = "wasm32", not(feature = "avatar-preview")))]
const BUNDLED_ASSET_PREFIX: &str = "web-assets://";

/// Asset URI prefix for on-demand bundled assets: `embedded://` on native and
/// `avatar-preview` builds.
#[cfg(not(all(target_arch = "wasm32", not(feature = "avatar-preview"))))]
const BUNDLED_ASSET_PREFIX: &str = "embedded://";

/// Formats a runtime path to a bundled asset (`web-assets://<path>` on web
/// Explorer builds, `embedded://<path>` on native and `avatar-preview`).
pub fn bundled_path(relative_path: &str) -> String {
    format!("{BUNDLED_ASSET_PREFIX}{relative_path}")
}

/// Compile-time `&'static str` path to a bundled asset (`web-assets://<path>`
/// on web Explorer builds, `embedded://<path>` on native and `avatar-preview`).
#[cfg(all(target_arch = "wasm32", not(feature = "avatar-preview")))]
#[macro_export]
macro_rules! bundled_path {
    ($path:literal) => {
        concat!("web-assets://", $path)
    };
}

/// Compile-time `&'static str` path to a bundled asset (`embedded://<path>` on
/// native and `avatar-preview` builds).
#[cfg(not(all(target_arch = "wasm32", not(feature = "avatar-preview"))))]
#[macro_export]
macro_rules! bundled_path {
    ($path:literal) => {
        concat!("embedded://", $path)
    };
}

/// Panics on debug builds but only logs an error on release builds
#[macro_export]
macro_rules! debug_panic {
    ($($content:expr),+) => {
        debug_panic!(keyword: return, $($content),+);
    };
    (keyword: $branch:tt, $($content:expr),+) => {
        #[cfg(debug_assertions)]
        panic!($($content),+);
        #[cfg(not(debug_assertions))]
        {
            error!($($content),+);
            $branch;
        }
    };
}

pub mod client_login;
