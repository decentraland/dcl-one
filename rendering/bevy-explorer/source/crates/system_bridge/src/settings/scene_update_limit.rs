use common::structs::{AppConfig, SceneUpdateLimit};

use super::{AppSetting, EnumAppSetting, SettingCategory};

#[derive(Debug, PartialEq, Eq)]
pub struct SceneUpdateLimitSetting(SceneUpdateLimit);

impl EnumAppSetting for SceneUpdateLimitSetting {
    fn variants() -> Vec<Self> {
        vec![
            Self(SceneUpdateLimit::Off),
            Self(SceneUpdateLimit::Normal),
            Self(SceneUpdateLimit::High),
        ]
    }

    fn name(&self) -> String {
        match self.0 {
            SceneUpdateLimit::Off => "Off",
            SceneUpdateLimit::Normal => "Normal",
            SceneUpdateLimit::High => "High",
        }
        .to_owned()
    }
}

impl AppSetting for SceneUpdateLimitSetting {
    // saving and loading read only the config, so no world state is needed
    type Param = ();

    fn title() -> String {
        "Scene Update Limit".to_owned()
    }

    fn category() -> SettingCategory {
        SettingCategory::Performance
    }

    fn description(&self) -> String {
        format!(
            "Scene Update Limit\n\nUpdates the scenes around you less often, the farther away and behind the camera the less, to lower CPU usage. The scene you are in always updates at the full rate.\n\n{}",
            match self.0 {
                SceneUpdateLimit::Off => "Off: no limit.",
                SceneUpdateLimit::Normal => "Normal: Nearby scenes update up to 30 times a second at 60 FPS, distant ones at least twice a second when there is time for them.",
                SceneUpdateLimit::High => "High: Nearby scenes update up to 20 times a second at 60 FPS, and the rate falls faster with distance. Their animations may look choppy.",
            }
        )
    }

    fn save(&self, config: &mut AppConfig) {
        config.scene_update_limit = self.0;
    }

    fn load(config: &AppConfig) -> Self {
        Self(config.scene_update_limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::Settings;

    #[test]
    fn it_is_off_by_default_and_each_level_survives_the_saved_config() {
        let mut config = AppConfig::default();
        let mut settings = Settings {
            settings: Vec::new(),
        };
        settings.add_enum_setting::<SceneUpdateLimitSetting>(&config);
        let info = settings.get().remove(0);
        assert_eq!((info.value, info.default), (0.0, 0.0));
        assert_eq!(info.named_variants[0].name, "Off");
        assert_eq!(info.category, "Performance");

        for (index, level) in [
            SceneUpdateLimit::Off,
            SceneUpdateLimit::Normal,
            SceneUpdateLimit::High,
        ]
        .into_iter()
        .enumerate()
        {
            settings
                .set_value(&mut config, &SceneUpdateLimitSetting::title(), index as f32)
                .unwrap();
            let saved = serde_json::to_vec(&config.saved()).unwrap();
            assert_eq!(AppConfig::from_json(&saved).scene_update_limit, level);
        }
    }

    #[test]
    fn a_config_saved_without_the_field_loads_as_off() {
        let mut saved = serde_json::to_value(AppConfig {
            scene_threads: 7,
            scene_update_limit: SceneUpdateLimit::High,
            ..Default::default()
        })
        .unwrap();
        saved
            .as_object_mut()
            .unwrap()
            .remove("scene_update_limit")
            .unwrap();
        let config = AppConfig::from_json(&serde_json::to_vec(&saved).unwrap());
        assert_eq!(config.scene_threads, 7, "the config was read");
        assert_eq!(config.scene_update_limit, SceneUpdateLimit::Off);
    }
}
