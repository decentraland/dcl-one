use std::ops::RangeInclusive;

use bevy::ecs::system::lifetimeless::{SRes, SResMut};
use bevy::prelude::*;
use common::structs::{
    AppConfig, SceneLoadDistance, SceneRing, FAR_LOD_RINGS, IMPOSTER_RINGS, LIVE_SCENE_RINGS,
    NEAR_LOD_RINGS,
};

use super::{AppSetting, IntAppSetting};

fn ring_min(range: RangeInclusive<u16>) -> i32 {
    *range.start() as i32
}

fn ring_max(range: RangeInclusive<u16>) -> i32 {
    *range.end() as i32
}

/// A value clamped to its slider's range, so a hand-edited config or a `SetSetting` outside it
/// shows and saves what the engine uses (`AppConfig::rings` clamps the same way).
fn clamp_ring(value: i32, range: RangeInclusive<u16>) -> i32 {
    value.clamp(ring_min(range.clone()), ring_max(range))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct LiveSceneRingSetting(i32);

impl IntAppSetting for LiveSceneRingSetting {
    fn from_int(value: i32) -> Self {
        Self(value)
    }

    fn value(&self) -> i32 {
        self.0
    }

    fn min() -> i32 {
        ring_min(LIVE_SCENE_RINGS)
    }

    fn max() -> i32 {
        ring_max(LIVE_SCENE_RINGS)
    }
}

impl AppSetting for LiveSceneRingSetting {
    type Param = (SResMut<SceneLoadDistance>, SRes<AppConfig>);

    fn title() -> String {
        "Running Scenes".to_owned()
    }

    fn description(&self) -> String {
        "Running Scenes\n\nScenes this many parcels around you run in full: scripts, animations and video. 0 runs only the one you are in.\n\n1 is your parcel and the eight around it. A scene keeps running until it is one parcel further. Scenes past this distance still show their models (Full-Detail Scenes); they do not run. The Graphics Preset sets it; a larger value runs more scenes at once and uses more memory and CPU. Moving it moves the other distances along where they would cross.".to_string()
    }

    fn save(&self, config: &mut AppConfig) {
        config.set_scene_ring(SceneRing::Live, clamp_ring(self.0, LIVE_SCENE_RINGS) as u16);
    }

    fn load(config: &AppConfig) -> Self {
        Self(clamp_ring(config.live_scene_ring as i32, LIVE_SCENE_RINGS))
    }

    fn apply(
        &self,
        (mut distance, config): bevy::ecs::system::SystemParamItem<Self::Param>,
        _: Commands,
        _: &bevy::platform::collections::HashSet<Entity>,
    ) {
        distance.set_setting_ranges(&config);
    }

    fn category() -> super::SettingCategory {
        super::SettingCategory::Performance
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct NearLodRingSetting(i32);

impl IntAppSetting for NearLodRingSetting {
    fn from_int(value: i32) -> Self {
        Self(value)
    }

    fn value(&self) -> i32 {
        self.0
    }

    fn min() -> i32 {
        ring_min(NEAR_LOD_RINGS)
    }

    fn max() -> i32 {
        ring_max(NEAR_LOD_RINGS)
    }
}

impl AppSetting for NearLodRingSetting {
    type Param = (SResMut<SceneLoadDistance>, SRes<AppConfig>);

    fn title() -> String {
        "Full-Detail Scenes".to_owned()
    }

    fn description(&self) -> String {
        "Full-Detail Scenes\n\nScenes up to this many parcels away show their own models without running, and you can walk on them.\n\nThey are kept one parcel further. A wider distance draws more of them at once (6, 12 and 20 at 2, 3 and 4), the nearest in view first. The Graphics Preset sets it. Moving it moves the other distances along where they would cross.".to_string()
    }

    fn save(&self, config: &mut AppConfig) {
        config.set_scene_ring(SceneRing::Near, clamp_ring(self.0, NEAR_LOD_RINGS) as u16);
    }

    fn load(config: &AppConfig) -> Self {
        Self(clamp_ring(config.near_lod_ring as i32, NEAR_LOD_RINGS))
    }

    fn apply(
        &self,
        (mut distance, config): bevy::ecs::system::SystemParamItem<Self::Param>,
        _: Commands,
        _: &bevy::platform::collections::HashSet<Entity>,
    ) {
        distance.set_setting_ranges(&config);
    }

    fn category() -> super::SettingCategory {
        super::SettingCategory::Performance
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct FarLodRingSetting(i32);

impl IntAppSetting for FarLodRingSetting {
    fn from_int(value: i32) -> Self {
        Self(value)
    }

    fn value(&self) -> i32 {
        self.0
    }

    fn min() -> i32 {
        ring_min(FAR_LOD_RINGS)
    }

    fn max() -> i32 {
        ring_max(FAR_LOD_RINGS)
    }
}

impl AppSetting for FarLodRingSetting {
    type Param = (SResMut<SceneLoadDistance>, SRes<AppConfig>);

    fn title() -> String {
        "Simplified Scenes".to_owned()
    }

    fn description(&self) -> String {
        "Simplified Scenes\n\nScenes up to this many parcels away show one simplified mesh each.\n\nThe flat backdrop takes over first where its tiles are nearer: about 13 to 18 parcels away on Normal, so a value above 18 changes nothing there, and about 25 to 30 on Ultra. A wider distance shows more of them at once, up to where they end (100 at 12 parcels, 200 at 18, 400 at 30), the nearest in view first. The Graphics Preset sets it. While Distant Scene Rendering is off there are none and this value is kept. Moving it moves the other distances along where they would cross.".to_string()
    }

    fn save(&self, config: &mut AppConfig) {
        config.set_scene_ring(SceneRing::Far, clamp_ring(self.0, FAR_LOD_RINGS) as u16);
    }

    fn load(config: &AppConfig) -> Self {
        Self(clamp_ring(config.far_lod_ring as i32, FAR_LOD_RINGS))
    }

    fn is_disabled(config: &AppConfig) -> bool {
        config.distant_scenes_off()
    }

    fn apply(
        &self,
        (mut distance, config): bevy::ecs::system::SystemParamItem<Self::Param>,
        _: Commands,
        _: &bevy::platform::collections::HashSet<Entity>,
    ) {
        distance.set_setting_ranges(&config);
    }

    fn category() -> super::SettingCategory {
        super::SettingCategory::Performance
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ImposterRingSetting(i32);

impl IntAppSetting for ImposterRingSetting {
    fn from_int(value: i32) -> Self {
        Self(value)
    }

    fn value(&self) -> i32 {
        self.0
    }

    fn min() -> i32 {
        ring_min(IMPOSTER_RINGS)
    }

    fn max() -> i32 {
        ring_max(IMPOSTER_RINGS)
    }
}

impl AppSetting for ImposterRingSetting {
    type Param = (SResMut<SceneLoadDistance>, SRes<AppConfig>);

    fn title() -> String {
        "Flat Backdrop".to_owned()
    }

    fn description(&self) -> String {
        "Flat Backdrop\n\nPast the simplified scenes, flat pictures of the scenes are drawn up to this many parcels away. The highest value has no limit.\n\nThe Graphics Preset sets it. While Distant Scene Rendering is off there is no backdrop and this value is kept. It is also inactive while the imposter distances were set by a launch option or console command; set Distant Scene Rendering again to give them back to this setting.".to_string()
    }

    fn save(&self, config: &mut AppConfig) {
        config.set_scene_ring(
            SceneRing::Imposter,
            clamp_ring(self.0, IMPOSTER_RINGS) as u16,
        );
    }

    fn load(config: &AppConfig) -> Self {
        Self(clamp_ring(config.imposter_ring as i32, IMPOSTER_RINGS))
    }

    fn is_disabled(config: &AppConfig) -> bool {
        // a custom distance list is not the ring's to cut
        config.distant_scenes_off() || !config.imposters_from_settings()
    }

    fn apply(
        &self,
        (mut distance, config): bevy::ecs::system::SystemParamItem<Self::Param>,
        _: Commands,
        _: &bevy::platform::collections::HashSet<Entity>,
    ) {
        distance.set_setting_ranges(&config);
    }

    fn category() -> super::SettingCategory {
        super::SettingCategory::Performance
    }
}
