//! What a bake of a scene's picture (`satellite_capture`, the imposters) asks of its files: which
//! failed to load, whatever asked for them, and how long to wait for the others.

use std::time::Duration;

use bevy::{
    asset::{AssetLoadFailedEvent, UntypedAssetLoadFailedEvent},
    ecs::system::SystemParam,
    gltf::Gltf,
    platform::time::Instant,
    prelude::*,
};

/// How long a scene's files are waited for; it is then baked with what it has, as degraded.
pub const SCENE_ASSET_TIMEOUT: Duration = Duration::from_secs(120);

/// The images and glTFs that failed to load since the system last ran. A repair may still load
/// one (`image_processing`, `ipfs::cache_heal`).
#[derive(SystemParam)]
pub struct AssetLoadFailures<'w, 's> {
    images: EventReader<'w, 's, AssetLoadFailedEvent<Image>>,
    gltfs: EventReader<'w, 's, AssetLoadFailedEvent<Gltf>>,
}

impl AssetLoadFailures<'_, '_> {
    pub fn read(&mut self) -> impl Iterator<Item = UntypedAssetLoadFailedEvent> + '_ {
        let images = self.images.read().map(AssetLoadFailedEvent::untyped);
        images.chain(self.gltfs.read().map(AssetLoadFailedEvent::untyped))
    }
}

/// A wait of at most [`SCENE_ASSET_TIMEOUT`], from the first time it is asked about.
#[derive(Default)]
pub struct AssetWait(Option<Instant>);

impl AssetWait {
    pub fn since(start: Instant) -> Self {
        Self(Some(start))
    }

    pub fn is_over(&mut self) -> bool {
        self.0.get_or_insert_with(Instant::now).elapsed() >= SCENE_ASSET_TIMEOUT
    }
}
