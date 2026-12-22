use super::{
    config::{scene_rate_multiplier, MAX_SCENE_PARTICLES},
    scene_live_particles, ActiveScenes, ParticleEmitter,
};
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
                        "Fullest active scene's particles (live / budget)",
                        "scene_budget",
                    ),
                    ("Fullest active scene's emission rate scale", "rate_scale"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

/// Read live CPU particle rings for emitters in scenes containing the player, and how the
/// fullest of those scenes stands against its particle budget.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/particle_state")]
struct ParticleState;

fn particle_state(
    mut cmd: ConsoleCommand<ParticleState>,
    active: Res<ActiveScenes>,
    emitters: Query<&ParticleEmitter>,
) {
    if let Some(Ok(_)) = cmd.take() {
        let mut live = 0_u64;
        let mut capacity = 0_u64;
        let mut count = 0;
        for emitter in emitters
            .iter()
            .filter(|emitter| active.contains(&emitter.scene_root))
        {
            count += 1;
            live += u64::from(emitter.ring.alive());
            capacity += u64::from(emitter.capacity);
        }
        let mut scene_live = HashMap::new();
        scene_live_particles(
            emitters
                .iter()
                .filter(|emitter| active.contains(&emitter.scene_root)),
            &mut scene_live,
        );
        let fullest = scene_live.values().copied().max().unwrap_or(0);
        cmd.reply_ok(
            serde_json::json!({
                "live": live,
                "capacity": capacity,
                "emitters": count,
                "scene_budget": [fullest, MAX_SCENE_PARTICLES],
                "rate_scale": scene_rate_multiplier(fullest),
            })
            .to_string(),
        );
    }
}
