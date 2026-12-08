use bevy::{
    asset::AssetPath,
    gltf::Gltf,
    platform::collections::HashMap,
    prelude::{Entity, Handle},
};
#[cfg(feature = "explorer")]
use scene_runner::asset_preload::plugin::PreloadedGltf;

#[cfg(feature = "explorer")]
pub(super) fn preload<'a>(
    clips: impl Iterator<Item = &'a PreloadedGltf>,
    scene: &str,
    content: &str,
    bundled_scene: impl Fn(&str) -> bool,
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
        if bundled.is_none() && exported_cid && bundled_scene(&clip.scene_hash) {
            bundled = Some(clip);
        }
    }
    bundled
}

#[derive(Default)]
pub(super) struct SceneClipLoads {
    handles: HashMap<(Entity, AssetPath<'static>), (Handle<Gltf>, bool)>,
}

impl SceneClipLoads {
    // A held request keeps its handle, including Bevy's terminal failure state. After
    // a frame without a requester, release it so a later play can try again.
    pub(super) fn begin_frame(&mut self) {
        self.handles.retain(|_, (_, used)| std::mem::take(used));
    }

    pub(super) fn request(
        &mut self,
        avatar: Entity,
        path: AssetPath<'static>,
        load: impl FnOnce(AssetPath<'static>) -> Handle<Gltf>,
    ) -> Handle<Gltf> {
        let (handle, used) = self
            .handles
            .entry((avatar, path.clone()))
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
            clip("scene-spawned", IDLE),
            clip("other-startup", IDLE),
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

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_failed_load_is_held_until_the_avatar_stops_requesting_it() {
        use bevy::{
            asset::{
                io::{memory::MemoryAssetReader, AssetSource, AssetSourceId},
                AssetApp, AssetPlugin, AssetServer, LoadState,
            },
            prelude::{App, MinimalPlugins},
        };
        use std::time::{Duration, Instant};

        let mut app = App::new();
        app.register_asset_source(
            AssetSourceId::Default,
            AssetSource::build().with_reader(|| {
                Box::new(MemoryAssetReader {
                    root: Default::default(),
                })
            }),
        )
        .add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<Gltf>();
        let server = app.world().resource::<AssetServer>().clone();
        let avatar = Entity::from_raw(1);
        let path = AssetPath::from("missing.glb");
        let mut loads = SceneClipLoads::default();
        let mut starts = 0;
        let mut load = |path| {
            starts += 1;
            server.load::<Gltf>(path)
        };
        let handle = loads.request(avatar, path.clone(), &mut load);
        let deadline = Instant::now() + Duration::from_secs(10);
        while !matches!(server.load_state(handle.id()), LoadState::Failed(_)) {
            assert!(Instant::now() < deadline, "the missing asset should fail");
            app.update();
            std::thread::yield_now();
        }
        for _ in 0..120 {
            loads.begin_frame();
            let held = loads.request(avatar, path.clone(), &mut load);
            assert!(matches!(server.load_state(held.id()), LoadState::Failed(_)));
        }
        loads.begin_frame(); // no request for this avatar in this frame
        loads.begin_frame();
        loads.request(avatar, path, &mut load);
        assert_eq!(starts, 2);
    }

    #[test]
    fn another_avatar_holding_the_clip_does_not_prevent_a_new_request() {
        let path = AssetPath::from("missing.glb");
        let (first, second) = (Entity::from_raw(1), Entity::from_raw(2));
        let mut loads = SceneClipLoads::default();
        let mut starts = Vec::new();
        for avatars in [&[first][..], &[first, second], &[second], &[first, second]] {
            loads.begin_frame();
            for &avatar in avatars {
                loads.request(avatar, path.clone(), |_| {
                    starts.push(avatar);
                    Handle::default()
                });
            }
        }
        assert_eq!(starts, [first, second, first]);
    }
}
