//! `/model_ready <entity> <src> [timeout_ms]`: answers once an entity of the inspected scene
//! shows the model `src`, so an editor tool drawing a live mesh over the entity can take it
//! away at the moment the saved model is there, not after a guessed delay. A model is shown
//! once its file has loaded and been processed; until then the entity keeps the model it had.
//! Fails when the model cannot load, when the scene unloads, or when it is not shown within the
//! timeout (`crate::waits`: 10 s unless given, 30 s at most, `MAX_WAITS` pending at once).

use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use console::{DoAddConsoleCommand, PendingConsoleResponses};
use dcl_component::SceneEntityId;
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::gltf_container::{GltfAssetFailed, GltfDefinition, GltfProcessed},
};

use crate::{active_scene::SceneResolver, read_commands::parse_entity_id, waits::Waits};

pub struct ModelReadyPlugin;

impl Plugin for ModelReadyPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<Waits<ModelWait>>();
        app.add_preview_console_command::<ModelReadyCommand, _>(model_ready_cmd);
        // after every schedule that loads, processes or replaces a model, with their commands
        // applied
        app.add_systems(
            Last,
            answer_model_waits.run_if(|waits: Res<Waits<ModelWait>>| !waits.is_empty()),
        );
    }
}

/// Answer once an entity shows a model
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/model_ready")]
struct ModelReadyCommand {
    /// Entity id
    entity: String,
    /// The model's scene-relative path, as its GltfContainer names it
    src: String,
    /// How long to wait, in milliseconds
    timeout_ms: Option<u64>,
}

struct ModelWait {
    scene: Entity,
    entity: SceneEntityId,
    src: String,
}

fn model_ready_cmd(
    mut input: ConsoleCommand<ModelReadyCommand>,
    resolver: SceneResolver,
    time: Res<Time<Real>>,
    mut waits: ResMut<Waits<ModelWait>>,
    mut pending: ResMut<PendingConsoleResponses>,
) {
    while let Some(Ok(cmd)) = input.take() {
        let pushed = parse_entity_id(&cmd.entity)
            .and_then(|entity| Ok((entity, resolver.resolve_entity()?)))
            .and_then(|(entity, scene)| {
                waits.push(
                    ModelWait {
                        scene,
                        entity,
                        src: cmd.src,
                    },
                    cmd.timeout_ms,
                    time.elapsed_secs_f64(),
                    &mut pending,
                    input.take_responder(),
                )
            });
        if let Err(e) = pushed {
            input.reply_failed(e);
        }
    }
}

/// What a container says about the model a caller waits for: `None` while it may still come.
fn verdict(
    wanted: &str,
    src: Option<&str>,
    changed: bool,
    processed: bool,
    failed: bool,
) -> Option<Result<String, String>> {
    // a value put since the last look may not have been acted on yet: the processed model
    // could still be the previous one
    if src != Some(wanted) || changed {
        return None;
    }
    if processed {
        Some(Ok(format!("shown {wanted}")))
    } else if failed {
        Some(Err(format!("{wanted} could not load")))
    } else {
        None
    }
}

fn answer_model_waits(
    mut waits: ResMut<Waits<ModelWait>>,
    time: Res<Time<Real>>,
    scenes: Query<&RendererSceneContext>,
    containers: Query<(
        Ref<GltfDefinition>,
        Has<GltfProcessed>,
        Has<GltfAssetFailed>,
    )>,
) {
    waits.answer(
        time.elapsed_secs_f64(),
        |wait| {
            let Ok(context) = scenes.get(wait.scene) else {
                return Some(Err(format!("the scene of {} unloaded", wait.src)));
            };
            let (definition, processed, failed) = context
                .bevy_entity(wait.entity)
                .and_then(|entity| containers.get(entity).ok())?;
            verdict(
                &wait.src,
                Some(definition.src()),
                definition.is_changed(),
                processed,
                failed,
            )
        },
        |wait| format!("{} not shown in time", wait.src),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_once_the_wanted_model_is_processed() {
        assert_eq!(
            verdict("a.glb", Some("a.glb"), false, true, false),
            Some(Ok("shown a.glb".into()))
        );
    }

    #[test]
    fn waits_while_the_entity_names_another_model() {
        // the previous model, processed, until the new value arrives
        assert_eq!(verdict("b.glb", Some("a.glb"), false, true, false), None);
        assert_eq!(verdict("b.glb", None, false, false, false), None);
    }

    #[test]
    fn waits_while_a_value_just_put_is_not_acted_on() {
        assert_eq!(verdict("b.glb", Some("b.glb"), true, true, false), None);
    }

    #[test]
    fn waits_while_the_model_loads() {
        assert_eq!(verdict("b.glb", Some("b.glb"), false, false, false), None);
    }

    #[test]
    fn fails_when_the_model_cannot_load() {
        assert!(matches!(
            verdict("b.glb", Some("b.glb"), false, false, true),
            Some(Err(_))
        ));
    }
}
