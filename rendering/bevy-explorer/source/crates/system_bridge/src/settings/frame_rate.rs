use bevy::prelude::*;
use common::structs::{AppConfig, ConfigField, UNCAPPED_FPS};

use super::{AppSetting, EnumAppSetting};

#[derive(Debug, PartialEq, Eq)]
pub struct FpsTargetSetting(usize);

impl EnumAppSetting for FpsTargetSetting {
    fn variants() -> Vec<Self> {
        vec![Self(30), Self(60), Self(120), Self(144), Self(UNCAPPED_FPS)]
    }

    fn name(&self) -> String {
        if self.0 == UNCAPPED_FPS {
            "Max".to_owned()
        } else {
            format!("{} fps", self.0)
        }
    }
}

impl AppSetting for FpsTargetSetting {
    type Param = ();
    fn title() -> String {
        "Target Frame Rate".to_owned()
    }

    fn description(&self) -> String {
        "The target frame rate. Lower values may be uncomfortable or jerky, while higher values will result in a smoother experience but increased CPU and GPU load. With VSync on, the frame rate is also capped at the monitor's refresh rate.".to_owned()
    }

    fn save(&self, config: &mut AppConfig) {
        config.graphics.fps_target = self.0;
    }

    fn load(config: &AppConfig) -> Self {
        Self(config.graphics.fps_target)
    }

    /// Rests while a `--fps` launch flag, `/fps` or the host sets it for this run.
    fn is_disabled(config: &AppConfig) -> bool {
        config.is_overridden(ConfigField::Fps)
    }

    fn category() -> super::SettingCategory {
        super::SettingCategory::Performance
    }
}

#[cfg(any(target_arch = "wasm32", test))]
#[derive(Debug, PartialEq, Eq)]
pub(super) struct RunInBackground(bool);

#[cfg(any(target_arch = "wasm32", test))]
impl EnumAppSetting for RunInBackground {
    fn variants() -> Vec<Self> {
        vec![Self(false), Self(true)]
    }

    fn name(&self) -> String {
        if self.0 { "On" } else { "Off" }.to_owned()
    }
}

#[cfg(any(target_arch = "wasm32", test))]
impl AppSetting for RunInBackground {
    type Param = ();

    fn title() -> String {
        "Run in Background".to_owned()
    }

    fn description(&self) -> String {
        "Keep playing at up to 10 FPS when this tab is hidden. Uses more CPU, GPU and battery."
            .to_owned()
    }

    fn save(&self, config: &mut AppConfig) {
        config.graphics.run_in_background = self.0;
    }

    fn load(config: &AppConfig) -> Self {
        Self(config.graphics.run_in_background)
    }

    fn is_disabled(config: &AppConfig) -> bool {
        config.is_overridden(ConfigField::RunInBackground)
    }

    fn category() -> super::SettingCategory {
        super::SettingCategory::Performance
    }
}
