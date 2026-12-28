use super::{config::MAX_SCENE_PARTICLES, scene_demand, ActiveScenes, ParticleEmitter};
use bevy::{platform::collections::HashMap, prelude::*};
use bevy_console::ConsoleCommand;
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};

pub(super) struct ParticleDebugPanelPlugin;

impl Plugin for ParticleDebugPanelPlugin {
    fn build(&self, app: &mut App) {
        app.add_console_command::<ParticleState, _>(particle_state)
            .add_debug_section(DebugSection {
                title: "SDK particles",
                query: "/particle_state",
                fields: &[
                    ("Live particles in active scenes", "live"),
                    ("Emitters", "emitters"),
                    ("Allocated slots", "capacity"),
                    (
                        "Fullest active scene's particles (asked for / limit)",
                        "scene_budget",
                    ),
                    ("Fullest active scene's emission scale", "rate_scale"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

/// Read live CPU particle rings for emitters in scenes containing the player, and how the
/// scene among them whose emitters ask for the most particles stands against its limit.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/particle_state")]
struct ParticleState;

fn particle_state(
    mut cmd: ConsoleCommand<ParticleState>,
    active: Res<ActiveScenes>,
    emitters: Query<&ParticleEmitter>,
) {
    if let Some(Ok(_)) = cmd.take() {
        let active_emitters = || {
            emitters
                .iter()
                .filter(|emitter| active.contains(&emitter.scene_root))
        };
        let mut live = 0_u64;
        let mut capacity = 0_u64;
        let mut count = 0;
        for emitter in active_emitters() {
            count += 1;
            live += u64::from(emitter.ring.alive());
            capacity += u64::from(emitter.capacity);
        }
        let mut scenes = HashMap::new();
        scene_demand(active_emitters(), &mut scenes);
        let fullest = scenes
            .values()
            .copied()
            .max_by(|a, b| a.total.total_cmp(&b.total))
            .unwrap_or_default();
        cmd.reply_ok(
            serde_json::json!({
                "live": live,
                "capacity": capacity,
                "emitters": count,
                "scene_budget": [fullest.total.round(), MAX_SCENE_PARTICLES],
                "rate_scale": fullest.scale().large,
            })
            .to_string(),
        );
    }
}
