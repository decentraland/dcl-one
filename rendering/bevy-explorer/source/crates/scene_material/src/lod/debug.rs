use super::*;
use bevy_console::ConsoleCommand;
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use serde_json::json;

pub(super) fn register(app: &mut App) {
    app.add_console_command::<LodCommand, _>(debug_lod)
        .add_debug_section(DebugSection {
            title: "LOD groups",
            query: "/debug_lod",
            fields: &[
                ("Groups", "groups"),
                ("Blending", "blending"),
                ("Culled", "culled"),
            ],
            actions: &[("Restore defaults", "/debug_lod --reset")],
            inputs: &[
                DebugInput {
                    label: "Crossfade duration (seconds)",
                    field: "seconds",
                    command: "/debug_lod --seconds {value}",
                    kind: DebugInputKind::Number {
                        min: 0.0,
                        max: 60.,
                        step: 0.001,
                    },
                },
                DebugInput {
                    label: "LOD bias",
                    field: "bias",
                    command: "/debug_lod --bias {value}",
                    kind: DebugInputKind::Number {
                        min: 0.01,
                        max: 100.,
                        step: 0.01,
                    },
                },
            ],
        });
}

/// Inspect LOD groups or change their shared quality settings for this session.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/debug_lod")]
struct LodCommand {
    #[arg(long)]
    seconds: Option<f32>,
    #[arg(long)]
    bias: Option<f32>,
    #[arg(long)]
    reset: bool,
}

fn debug_lod(
    mut cmd: ConsoleCommand<LodCommand>,
    mut settings: ResMut<LodSettings>,
    groups: Query<(&LodGroup, &LodState)>,
) {
    let Some(Ok(args)) = cmd.take() else { return };
    if args.seconds.is_some_and(|x| !x.is_finite() || x < 0.)
        || args.bias.is_some_and(|x| !x.is_finite() || x <= 0.)
    {
        cmd.reply_failed("Use a finite nonnegative duration and a finite positive bias");
        return;
    }
    if args.reset {
        *settings = LodSettings::default();
    }
    if let Some(seconds) = args.seconds {
        settings.cross_fade_animation_duration = seconds;
    }
    if let Some(bias) = args.bias {
        settings.bias = bias;
    }
    let mut blending = 0;
    let mut culled = 0;
    for (group, state) in &groups {
        match state {
            LodState::Fading { .. } => blending += 1,
            LodState::Showing(i) if *i == group.levels.len() => culled += 1,
            _ => {}
        }
    }
    cmd.reply_ok(
        json!({"groups": groups.iter().len(), "blending": blending, "culled": culled,
        "seconds": settings.cross_fade_animation_duration, "bias":settings.bias})
        .to_string(),
    );
}
