use bevy::{asset::AssetPath, gltf::Gltf, platform::collections::HashMap, prelude::Handle};
#[cfg(feature = "explorer")]
use scene_runner::asset_preload::plugin::PreloadedGltf;

#[cfg(feature = "explorer")]
pub(super) fn preload<'a>(
    clips: impl Iterator<Item = &'a PreloadedGltf>,
    scene: &str,
    content: &str,
    movement_scene: impl Fn(&str) -> bool,
) -> Option<&'a PreloadedGltf> {
    // The static movement export uses CIDv1. Preview names such as b64 paths are
    // relative to their owning scene, even when two scenes use the same name.
    let exported_cid =
        content.len() == 59 && (content.starts_with("bafkrei") || content.starts_with("bafybei"));
    let mut bundled = None;
    for clip in clips.filter(|clip| clip.content_hash == content) {
        if clip.scene_hash == scene {
            return Some(clip);
        }
        if bundled.is_none() && exported_cid && movement_scene(&clip.scene_hash) {
            bundled = Some(clip);
        }
    }
    bundled
}

#[derive(Default)]
pub(super) struct SceneClipLoads {
    handles: HashMap<AssetPath<'static>, (Handle<Gltf>, bool)>,
}

impl SceneClipLoads {
    // A held request keeps its handle, including Bevy's terminal failure state. After
    // a frame without a requester, release it so a later play can try again.
    pub(super) fn begin_frame(&mut self) {
        self.handles.retain(|_, (_, used)| std::mem::take(used));
    }

    pub(super) fn request(
        &mut self,
        path: AssetPath<'static>,
        load: impl FnOnce(AssetPath<'static>) -> Handle<Gltf>,
    ) -> Handle<Gltf> {
        let (handle, used) = self
            .handles
            .entry(path.clone())
            .or_insert_with(|| (load(path), true));
        *used = true;
        handle.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "explorer")]
    #[test]
    fn foreign_movement_clip_prefers_its_scene_then_the_local_movement_export() {
        const IDLE: &str = "bafkreid2qz2innwf6pyz7uphv2pwhvych35vnbwbzpjvfp5hdhobjgbbca";
        let clip = |scene: &str, content: &str| PreloadedGltf {
            scene_hash: scene.to_owned(),
            content_hash: content.to_owned(),
            handle: Handle::default(),
        };
        let clips = [
            clip("parcel", IDLE),
            clip("local-movement", IDLE),
            clip("peer-movement", IDLE),
            clip("local-movement", "b64-idle"),
        ];
        let find = |scene, content| {
            preload(clips.iter(), scene, content, |s| s == "local-movement")
                .map(|p| p.scene_hash.as_str())
        };
        assert_eq!(find("peer-movement", IDLE), Some("peer-movement"));
        assert_eq!(find("other-build", IDLE), Some("local-movement"));
        assert_eq!(find("other-build", "different"), None);
        assert_eq!(find("other-build", "b64-idle"), None);
        assert_eq!(find("local-movement", "b64-idle"), Some("local-movement"));
        assert!(preload(clips.iter(), "other-build", IDLE, |_| false).is_none());
    }

    #[test]
    fn a_continuous_request_only_starts_one_load_and_a_later_request_can_retry() {
        let path = AssetPath::from("missing.glb");
        let mut loads = SceneClipLoads::default();
        let mut starts = 0;
        for _ in 0..120 {
            loads.begin_frame();
            loads.request(path.clone(), |_| {
                starts += 1;
                Handle::default()
            });
        }
        assert_eq!(starts, 1);
        loads.begin_frame(); // no avatar requests this clip in this frame
        loads.begin_frame();
        loads.request(path, |_| {
            starts += 1;
            Handle::default()
        });
        assert_eq!(starts, 2);
    }
}
