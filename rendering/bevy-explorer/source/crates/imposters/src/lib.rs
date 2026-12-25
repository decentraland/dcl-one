#![forbid(unsafe_code)]

pub mod bake_scene;
mod debug_imposters;
mod debug_panel;
pub mod floor_imposter;
pub mod imposter_mesh;
pub mod imposter_spec;
pub mod render;

use std::path::PathBuf;

use bake_scene::DclImposterBakeScenePlugin;
use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use common::structs::{AppConfig, ConfigValue, SceneLoadDistance};
use console::DoAddConsoleCommand;
use render::{DclImposterRenderPlugin, SceneImposter};

#[derive(Resource, Clone)]
pub struct DclImposterPlugin {
    pub zip_output: Option<PathBuf>,
    pub download: bool,
    /// The tile (its parcel and level) a run is asked to bake: never downloaded, even when a store
    /// has it by now, since the run ends once its archive is written.
    pub asked: Option<(IVec2, usize)>,
}

impl DclImposterPlugin {
    fn downloads(&self, parcel: IVec2, level: usize) -> bool {
        // Keys outside a clipped bake cannot be derived from its scene list.
        self.download
            && self
                .asked
                .is_none_or(|(origin, top)| level < top && (parcel & !((1 << top) - 1)) == origin)
    }
}

#[test]
fn a_clipped_bake_only_downloads_descendants() {
    let mut plugin = DclImposterPlugin {
        asked: Some((IVec2::splat(-4), 2)),
        download: true,
        zip_output: None,
    };
    assert!(plugin.downloads(IVec2::splat(-2), 1));
    assert!(!plugin.downloads(IVec2::splat(-4), 2));
    assert!(!plugin.downloads(IVec2::splat(-8), 3));
    assert!(!plugin.downloads(IVec2::ZERO, 1));
    plugin.asked = None;
    assert!(plugin.downloads(IVec2::splat(-8), 3));
}

impl Plugin for DclImposterPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins((DclImposterBakeScenePlugin, DclImposterRenderPlugin))
            .add_preview_console_command::<ImpostDistanceCommand, _>(set_impost_distance)
            .add_preview_console_command::<ImpostMultisampleCommand, _>(set_impost_multi);
        app.insert_resource(self.clone());
        app.add_plugins(debug_panel::LodDebugPanelPlugin);
    }
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/impost")]
struct ImpostDistanceCommand {
    distances: String,
}

fn set_impost_distance(
    mut input: ConsoleCommand<ImpostDistanceCommand>,
    mut config: ResMut<AppConfig>,
    mut scene_distance: ResMut<SceneLoadDistance>,
) {
    if let Some(Ok(command)) = input.take() {
        let distances = command
            .distances
            .split(|c: char| !c.is_numeric() && c != '.')
            .map(str::parse::<f32>)
            .flat_map(Result::ok)
            .collect::<Vec<_>>();
        input.reply_ok(format!("imposter distances set to {distances:?}"));
        config.override_for_run(ConfigValue::ImposterDistances(distances));
        // an empty list turns far LODs off, and the ring radius with them
        scene_distance.set_setting_ranges(&config);
    }
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/impost_multisample")]
struct ImpostMultisampleCommand {
    on: Option<u32>,
}

fn set_impost_multi(
    mut input: ConsoleCommand<ImpostMultisampleCommand>,
    mut config: ResMut<AppConfig>,
    mut commands: Commands,
    q: Query<Entity, With<SceneImposter>>,
) {
    if let Some(Ok(command)) = input.take() {
        let multisample = command
            .on
            .unwrap_or_else(|| {
                if config.scene_imposter_multisample {
                    0
                } else {
                    99
                }
            })
            .clamp(0, 99) as f32
            / 100.0;
        config.override_for_run(ConfigValue::ImposterMultisample {
            on: multisample != 0.0,
            amount: multisample,
        });
        input.reply_ok("imposter multisample set to {multisample}");
        for e in q.iter() {
            commands.entity(e).despawn();
        }
    }
}
