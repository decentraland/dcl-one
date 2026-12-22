#![forbid(unsafe_code)]

pub mod client_login_store;
mod http_client;
pub use http_client::http_client_builder;

#[cfg(not(target_arch = "wasm32"))]
pub mod devtools;
#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(not(target_arch = "wasm32"))]
pub use native::*;

#[cfg(target_arch = "wasm32")]
mod wasm;
#[cfg(target_arch = "wasm32")]
pub use wasm::*;

use bevy::{
    core_pipeline::{
        bloom::{Bloom, BloomCompositeMode, BloomPrefilter},
        dof::DepthOfField,
        tonemapping::Tonemapping,
    },
    ecs::component::Component,
    render::view::{ColorGrading, ColorGradingGlobal, ColorGradingSection},
};
use std::{
    ops::Range,
    path::{Path, PathBuf},
};

/// A camera's own look, as the explorer sets it: the camera's spawn, the player's settings, the
/// console and the auto-focus. They edit this, not the camera's `Tonemapping`, `ColorGrading`,
/// `Bloom` and `DepthOfField`: `visuals::post_processing` writes those from it, with a scene's
/// settings over it.
#[derive(Component, Clone)]
pub struct CameraLook {
    pub tonemapping: Tonemapping,
    pub grading: ColorGrading,
    pub bloom: Option<Bloom>,
    pub dof: Option<DepthOfField>,
}

impl Default for CameraLook {
    fn default() -> Self {
        Self {
            tonemapping: Tonemapping::AcesFitted,
            grading: default_color_grading(),
            bloom: Some(scatter_bloom(BLOOM_SCATTER)),
            dof: None,
        }
    }
}

/// The shadows weight `w` of the grading: dark pixels are multiplied by `1 + 4w`, weighted by
/// `1 - smoothstep(0, 0.3, luma)`. It is a gain on dark pixels, not an additive lift.
pub const GRADING_SHADOWS_WEIGHT: f32 = 0.098987624;
/// The grading's shadows fade out from 0 to 0.3 and its highlights start at 0.55. bevy fades its
/// shadows section out in a straight line from 0.1 under the range's start to 0.1 over it
/// (`sectional_color_grading`), so the start is the middle of that fade: the two weights then
/// differ by under 0.08 at any brightness.
pub const GRADING_MIDTONES_RANGE: Range<f32> = 0.15..0.55;

pub fn default_color_grading() -> ColorGrading {
    ColorGrading {
        global: ColorGradingGlobal {
            midtones_range: GRADING_MIDTONES_RANGE,
            ..Default::default()
        },
        shadows: ColorGradingSection {
            gain: 1.0 + 4.0 * GRADING_SHADOWS_WEIGHT,
            ..Default::default()
        },
        midtones: ColorGradingSection::default(),
        highlights: ColorGradingSection::default(),
    }
}

/// The Explorer's bloom scatter setting, the one the Bloom setting turns on.
pub const BLOOM_SCATTER: f32 = 0.5;

/// A scatter setting as the lerp factor towards the coarser mip on each upsample:
/// `lerp(0.05, 0.95, scatter)`.
pub fn scatter_lerp(scatter: f32) -> f32 {
    0.05 + 0.9 * scatter
}

/// A bloom with threshold 1, intensity 1 and the given scatter setting.
///
/// A scatter bloom upsamples with `lerp(fine, coarse, s)` folded over the mip chain, where `s`
/// is `scatter_lerp(scatter)`, and adds the result once, so mip `i` weighs `(1 - s) s^i`. bevy's
/// `Additive` mode adds each mip with its own blend constant (`compute_blend_factor`):
/// `intensity` for mip 0 and `intensity + low_frequency_boost` for the rest (the boost curve is
/// a near-step at mip 1 with curvature 0.99), and the weights multiply down the chain. So
/// intensity is `1 - s` and the boost brings the other mips to `s`; bevy's intensity 1 would
/// instead sum eight mips at weights above 1 and wash the frame out. The prefilter knee is
/// `threshold * 0.5`.
pub fn scatter_bloom(scatter: f32) -> Bloom {
    let s = scatter_lerp(scatter);
    let intensity = 1.0 - s;
    Bloom {
        intensity,
        low_frequency_boost: s - intensity,
        low_frequency_boost_curvature: 0.99,
        high_pass_frequency: 1.0,
        prefilter: BloomPrefilter {
            threshold: 1.0,
            threshold_softness: 0.5,
        },
        composite_mode: BloomCompositeMode::Additive,
        ..Bloom::NATURAL
    }
}

/// `bloom` with its whole glow multiplied by `scale`, capped where the composite reaches full
/// weight (or at `bloom` itself, if it is past that). bevy multiplies the blend factors down the
/// mip chain, so the scale goes on the composite (mip 0, which the low-frequency boost never
/// reaches) and the boost keeps every other mip's factor. For an additive bloom.
pub fn scaled_bloom(bloom: &Bloom, scale: f32) -> Bloom {
    let cap = bloom.intensity.recip().max(1.0);
    let intensity = bloom.intensity * scale.min(cap).max(0.0);
    Bloom {
        intensity,
        low_frequency_boost: bloom.intensity + bloom.low_frequency_boost - intensity,
        ..bloom.clone()
    }
}

/// One stored DM, or a reaction to one. `from` is the sender's wallet (the account or the
/// partner).
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct DmHistoryEntry {
    pub from: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
    /// Unix seconds when the local client stored it.
    pub received_at: f64,
    /// The sender's rfc4 timestamp, which names the DM for reactions. Missing on DMs stored
    /// before reactions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<f64>,
    /// Set when this record is a reaction by `from` to an earlier DM rather than a DM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reaction: Option<DmHistoryReaction>,
}

/// A reaction added to or removed from a stored DM.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct DmHistoryReaction {
    pub message_id: String,
    pub emoji: String,
    pub remove: bool,
}

pub mod http;
pub use http::{fetch, within, FetchError, FetchedResponse, TracedJsonResponse};

/// Join a path fragment that came from outside, keeping the result under the base.
pub trait JoinRelativeExt {
    /// `self.join(rhs)`, or `None` if `rhs` would escape `self`.
    ///
    /// [`Path::join`] and [`PathBuf::push`] discard the base entirely when the right side is
    /// absolute, so any fragment whose contents we do not control has to be checked first.
    ///
    /// Tests the components rather than [`Path::is_absolute`], which on windows demands both a
    /// prefix and a root and so answers `false` for `C:x` and `\\windows\\x` - both of which still
    /// replace all or part of the base. Ordinary separators are fine; only escapes are rejected.
    fn join_relative(&self, rhs: impl AsRef<Path>) -> Option<PathBuf>;
}

impl JoinRelativeExt for Path {
    fn join_relative(&self, rhs: impl AsRef<Path>) -> Option<PathBuf> {
        let rhs = rhs.as_ref();
        use std::path::Component;
        let escapes = rhs.components().any(|c| {
            matches!(
                c,
                Component::Prefix(_) | Component::RootDir | Component::ParentDir
            )
        });
        (!escapes).then(|| self.join(rhs))
    }
}

/// Whether `rel_path` is a scene file's path, and why not when it isn't: the syntax a path inside
/// a scene's project folder has on every platform, checked before the path is joined (natively
/// through [`JoinRelativeExt::join_relative`]). It is relative to the project root and made of
/// `/`-separated names, since the web save walks the project folder by `/` segments; so it refuses
/// what `join_relative` refuses on any host (a `..` segment, a leading `/`) and also a `\`
/// (Windows' other separator, which could carry either), a `:` (a drive prefix such as `C:`, or a
/// Windows file stream) and an empty or `.` segment, which names no file or folder of its own. A
/// control character and a Windows device name (`NUL`, `COM1`, also with an extension) are
/// refused too: Windows opens the device in place of a file, so a write there makes no file.
pub fn check_scene_path(rel_path: &str) -> Result<(), &'static str> {
    if rel_path.is_empty() {
        Err("the path is empty")
    } else if rel_path.contains('\\') {
        Err("a `\\` is a separator on Windows; scene paths use `/` alone")
    } else if rel_path.contains(':') {
        Err("a `:` names a drive or a Windows file stream")
    } else if rel_path.starts_with('/') {
        Err("an absolute path is outside the scene folder")
    } else if rel_path.split('/').any(|segment| segment == "..") {
        Err("a `..` segment climbs out of the scene folder")
    } else if rel_path
        .split('/')
        .any(|segment| segment.is_empty() || segment == ".")
    {
        Err("an empty or `.` segment names no file or folder")
    } else if rel_path.chars().any(char::is_control) {
        Err("a control character names no file on Windows")
    } else if rel_path.split('/').any(is_windows_device_name) {
        Err("a Windows device name (such as `NUL` or `COM1`) is no file")
    } else {
        Ok(())
    }
}

/// Whether Windows takes `segment` for a device: its part before the first `.`, without trailing
/// spaces, is a reserved device name, whatever its case. The benchmark harness, which depends on
/// no engine crate, keeps the same rule for its archives (`local-harness/benchmark`).
fn is_windows_device_name(segment: &str) -> bool {
    let stem = segment
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|digit| {
            // Windows also reserves the superscripts `¹`, `²` and `³`
            let mut chars = digit.chars();
            matches!(
                (chars.next(), chars.next()),
                (Some('0'..='9' | '¹' | '²' | '³'), None)
            )
        })
    })
}

#[cfg(test)]
mod tests {
    use super::check_scene_path;

    #[test]
    fn a_path_inside_the_scene_folder_passes() {
        for path in [
            "assets/imported/2f9c/model.glb",
            "assets/scene/main.composite",
            "thumbnail.png",
            "assets/imported/a b/file.with.dots..png",
        ] {
            assert_eq!(check_scene_path(path), Ok(()), "{path}");
        }
    }

    #[test]
    fn a_path_that_leaves_the_scene_folder_is_refused_with_why() {
        let climbs = "a `..` segment climbs out of the scene folder";
        let absolute = "an absolute path is outside the scene folder";
        let backslash = "a `\\` is a separator on Windows; scene paths use `/` alone";
        let colon = "a `:` names a drive or a Windows file stream";
        let unnamed = "an empty or `.` segment names no file or folder";
        let control = "a control character names no file on Windows";
        for (path, why) in [
            ("../escape.glb", climbs),
            ("assets/imported/../../../escape.glb", climbs),
            ("assets/..", climbs),
            ("/etc/escape.glb", absolute),
            ("//server/share/escape.glb", absolute),
            ("C:/Windows/escape.glb", colon),
            ("C:escape.glb", colon),
            ("assets/model.glb:stream", colon),
            ("assets\\..\\..\\escape.glb", backslash),
            ("\\\\server\\share\\escape.glb", backslash),
            ("", "the path is empty"),
            ("assets/props//model.glb", unnamed),
            ("assets/props/", unnamed),
            ("./assets/model.glb", unnamed),
            ("assets/./model.glb", unnamed),
            ("assets/model\n.glb", control),
            ("assets/\u{7f}.glb", control),
        ] {
            assert_eq!(check_scene_path(path), Err(why), "{path}");
        }
    }

    #[test]
    fn a_windows_device_name_is_refused_as_a_file_or_folder() {
        let device = "a Windows device name (such as `NUL` or `COM1`) is no file";
        for path in [
            "assets/NUL",
            "assets/nul.glb",
            "con/model.glb",
            "assets/Aux .txt",
            "assets/COM1",
            "assets/lpt9.bin",
            "assets/CONIN$",
            "conout$.log",
            "assets/prn",
            "assets/COM¹.glb",
            "assets/lpt³",
        ] {
            assert_eq!(check_scene_path(path), Err(device), "{path}");
        }
        for path in [
            "assets/console.glb",
            "assets/com/model.glb",
            "assets/com10.glb",
            "assets/lpt",
            "assets/a.con",
            "assets/nullable.glb",
            "assets/com⁴.glb",
            "assets/com¹¹",
        ] {
            assert_eq!(check_scene_path(path), Ok(()), "{path}");
        }
    }
}

#[cfg(test)]
mod join_relative_tests {
    use super::*;

    #[test]
    fn only_escapes_are_rejected() {
        let base = Path::new("/cache");
        for ok in ["abc", "b64-aGVsbG8/d29ybGQ", "a/b", "./a"] {
            assert!(base.join_relative(ok).is_some(), "{ok} should be allowed");
        }
        // a `b64-` id is standard base64, so `/` is expected and must stay allowed
        assert_eq!(
            base.join_relative("b64-aGVsbG8/d29ybGQ"),
            Some(PathBuf::from("/cache/b64-aGVsbG8/d29ybGQ"))
        );
        for bad in ["/etc/x", "../x", "a/../../x"] {
            assert!(
                base.join_relative(bad).is_none(),
                "{bad} should be rejected"
            );
        }
        // these are only prefix/root components on windows; elsewhere they are ordinary names,
        // which is the correct platform answer - `Component` decides, not a hand-rolled rule
        #[cfg(windows)]
        for bad in [r"\\host\share", r"C:\x", "C:x", r"\windows\x"] {
            assert!(
                base.join_relative(bad).is_none(),
                "{bad} should be rejected"
            );
        }
    }
}
