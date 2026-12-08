use super::{EmotePlayback, Hold};
use bevy::{
    asset::LoadState,
    gltf::Gltf,
    platform::time::Instant,
    prelude::{Component, Handle},
};
use collectibles::EmoteUrn;
#[cfg(feature = "explorer")]
use scene_runner::asset_preload::plugin::PreloadedGltf;

#[cfg(feature = "explorer")]
use bevy::{
    ecs::system::SystemParam,
    prelude::{Entity, Query, Res, With},
};
#[cfg(feature = "explorer")]
use common::structs::{ForeignAvatar, SceneDrivenAnim, StartupScenes};

#[cfg(feature = "explorer")]
#[derive(SystemParam)]
pub(super) struct SceneClipPreloads<'w, 's> {
    clips: Query<'w, 's, &'static PreloadedGltf>,
    remote_anims: Query<'w, 's, &'static SceneDrivenAnim, With<ForeignAvatar>>,
    startup: Option<Res<'w, StartupScenes>>,
}

#[cfg(feature = "explorer")]
impl SceneClipPreloads<'_, '_> {
    pub(super) fn find(
        &self,
        avatar: Entity,
        scene: &str,
        content: &str,
    ) -> Option<&PreloadedGltf> {
        // Preview paths (b64) belong to their scene. A remote movement request may
        // also use the host's bundled clip when the CID identifies the same bytes.
        let remote_movement = ipfs::content_hash::is_cid_v1_sha256(content)
            && self
                .remote_anims
                .get(avatar)
                .ok()
                .and_then(|a| a.active.as_ref())
                .is_some_and(|r| r.scene_hash == scene && r.content_hash == content);
        let mut bundled = None;
        for clip in self
            .clips
            .iter()
            .filter(|clip| clip.content_hash == content)
        {
            if clip.scene_hash == scene {
                return Some(clip);
            }
            if remote_movement
                && bundled.is_none()
                && self.startup.as_ref().is_some_and(|startup| {
                    startup
                        .scenes
                        .iter()
                        .any(|s| s.bundled && s.hash.as_deref() == Some(&clip.scene_hash))
                })
            {
                bundled = Some(clip);
            }
        }
        bundled
    }
}

/// The scene clip held by one avatar playback slot.
#[derive(Component, Default)]
pub(super) struct SceneClipLoad(Option<PendingClip>);

struct PendingClip {
    urn: EmoteUrn,
    generation: i64,
    handle: Handle<Gltf>,
    retry_at: Option<Instant>,
}

impl SceneClipLoad {
    pub(super) fn retain_request(&mut self, playback: Option<&EmotePlayback>) {
        if let Some(held) = &self.0 {
            if playback.map(|p| (&p.urn, p.generation)) != Some((&held.urn, held.generation)) {
                self.0 = None;
            }
        }
    }

    pub(super) fn request(
        &mut self,
        playback: &EmotePlayback,
        now: Instant,
        preload: Option<Handle<Gltf>>,
        load: impl FnOnce() -> Handle<Gltf>,
    ) -> Handle<Gltf> {
        if let Some(preload) = preload {
            self.0 = None;
            return preload;
        }
        if self
            .0
            .as_ref()
            .and_then(|held| held.retry_at)
            .is_some_and(|at| now >= at)
        {
            self.0 = None;
        }
        self.0
            .get_or_insert_with(|| PendingClip {
                urn: playback.urn.clone(),
                generation: playback.generation,
                handle: load(),
                retry_at: None,
            })
            .handle
            .clone()
    }

    pub(super) fn unavailable(&mut self, state: LoadState, now: Instant) -> Hold {
        if let LoadState::Failed(error) = state {
            if !ipfs::may_pass_on_retry(&error) {
                return Hold::Failed;
            }
            if let Some(held) = &mut self.0 {
                // A sooner retry would read the same error from the IPFS download cache.
                held.retry_at
                    .get_or_insert_with(|| now + ipfs::DOWNLOAD_RETRY_AFTER);
            }
        }
        Hold::Loading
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
        use bevy::{ecs::system::SystemState, prelude::World};
        use common::structs::{SceneDrivenAnimationRequest, StartupScene};
        let mut world = World::new();
        let startup = |hash: &str, bundled| StartupScene {
            source: String::new(),
            bundled,
            super_user: false,
            preview: false,
            hot_reload: None,
            hash: Some(hash.to_owned()),
            failed: false,
            flagged: false,
        };
        world.insert_resource(StartupScenes {
            scenes: vec![
                startup("other-startup", false),
                startup("local-movement", true),
            ],
        });
        let request = |scene: &str, content: &str| SceneDrivenAnim {
            active: Some(SceneDrivenAnimationRequest {
                scene_hash: scene.to_owned(),
                content_hash: content.to_owned(),
                ..Default::default()
            }),
        };
        let local = world.spawn(request("other-build", IDLE)).id();
        let foreign = world
            .spawn((ForeignAvatar, request("other-build", IDLE)))
            .id();
        let exact = world
            .spawn((ForeignAvatar, request("peer-movement", IDLE)))
            .id();
        let preview = world
            .spawn((ForeignAvatar, request("other-build", "b64-idle")))
            .id();
        for p in [
            clip("parcel", IDLE),
            clip("other-startup", IDLE),
            clip("local-movement", IDLE),
            clip("peer-movement", IDLE),
            clip("local-movement", "b64-idle"),
        ] {
            world.spawn(p);
        }
        let mut state = SystemState::<SceneClipPreloads>::new(&mut world);
        let preloads = state.get(&world);
        let find = |avatar, scene, content| {
            preloads
                .find(avatar, scene, content)
                .map(|p| p.scene_hash.as_str())
        };
        assert_eq!(find(exact, "peer-movement", IDLE), Some("peer-movement"));
        assert_eq!(find(foreign, "other-build", IDLE), Some("local-movement"));
        assert_eq!(find(local, "other-build", IDLE), None);
        assert_eq!(find(foreign, "different-scene", IDLE), None);
        assert_eq!(find(foreign, "other-build", "different"), None);
        assert_eq!(find(preview, "other-build", "b64-idle"), None);
        assert_eq!(
            find(local, "local-movement", "b64-idle"),
            Some("local-movement")
        );
    }

    #[test]
    fn a_temporary_download_failure_keeps_the_request_playable() {
        let now = Instant::now();
        let playback = EmotePlayback::default();
        for may_pass in [true, false] {
            let mut slot = SceneClipLoad::default();
            let mut starts = 0;
            let mut load = || {
                starts += 1;
                Handle::default()
            };
            slot.request(&playback, now, None, &mut load);
            for second in 0..ipfs::DOWNLOAD_RETRY_AFTER.as_secs() {
                let t = now + std::time::Duration::from_secs(second);
                let error = ipfs::DownloadFailed::reader_error("download failed".into(), may_pass);
                let state = LoadState::Failed(std::sync::Arc::new(error.into()));
                assert_eq!(
                    matches!(slot.unavailable(state, t), Hold::Loading),
                    may_pass
                );
                slot.request(&playback, t, None, &mut load);
            }
            slot.request(&playback, now + ipfs::DOWNLOAD_RETRY_AFTER, None, &mut load);
            assert_eq!(starts, if may_pass { 2 } else { 1 });
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_failed_load_is_held_until_the_avatar_stops_requesting_it() {
        use bevy::{
            asset::{
                io::{memory::MemoryAssetReader, AssetSource, AssetSourceId},
                AssetApp, AssetLoadError, AssetPlugin, AssetServer, LoadState,
            },
            prelude::{App, MinimalPlugins},
        };
        use std::time::Duration;

        let mut app = App::new();
        app.register_asset_source(
            AssetSourceId::Default,
            AssetSource::build().with_reader(|| {
                Box::new(MemoryAssetReader {
                    root: Default::default(),
                })
            }),
        )
        .add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            bevy::gltf::GltfPlugin::default(),
        ));
        app.finish();
        app.cleanup();
        let server = app.world().resource::<AssetServer>().clone();
        let playback = EmotePlayback::default();
        let mut slot = SceneClipLoad::default();
        let mut starts = 0;
        let mut load = || {
            starts += 1;
            server.load::<Gltf>("missing.glb")
        };
        let handle = slot.request(&playback, Instant::now(), None, &mut load);
        let deadline = Instant::now() + Duration::from_secs(10);
        while !matches!(server.load_state(handle.id()), LoadState::Failed(_)) {
            assert!(Instant::now() < deadline, "the missing asset should fail");
            app.update();
            std::thread::yield_now();
        }
        assert!(
            matches!(server.load_state(handle.id()), LoadState::Failed(e)
            if matches!(e.as_ref(), AssetLoadError::AssetReaderError(bevy::asset::io::AssetReaderError::NotFound(_))))
        );
        for _ in 0..120 {
            app.update();
            slot.retain_request(Some(&playback));
            let held = slot.request(&playback, Instant::now(), None, &mut load);
            assert!(matches!(
                slot.unavailable(server.load_state(held.id()), Instant::now()),
                Hold::Failed
            ));
        }
        // A second avatar can start a fresh read of the same path while this slot
        // still holds its failed handle. Bevy shares the asset ID across the two.
        let mut other = SceneClipLoad::default();
        let other_handle = other.request(&playback, Instant::now(), None, &mut load);
        assert_eq!(handle.id(), other_handle.id());
        assert!(matches!(
            server.load_state(other_handle.id()),
            LoadState::Loading
        ));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !matches!(server.load_state(other_handle.id()), LoadState::Failed(_)) {
            assert!(Instant::now() < deadline);
            app.update();
            std::thread::yield_now();
        }
        slot.retain_request(None);
        slot.request(&playback, Instant::now(), None, &mut load);
        assert_eq!(starts, 3);
    }

    #[test]
    fn a_late_preload_replaces_the_by_hash_request() {
        let mut slot = SceneClipLoad::default();
        let now = Instant::now();
        let play = EmotePlayback::default();
        let mut starts = 0;
        let mut load = || {
            starts += 1;
            Handle::default()
        };
        slot.request(&play, now, None, &mut load);
        slot.request(&play, now, Some(Handle::default()), &mut load);
        slot.request(&play, now, None, &mut load);
        assert_eq!(starts, 2);
    }
}
