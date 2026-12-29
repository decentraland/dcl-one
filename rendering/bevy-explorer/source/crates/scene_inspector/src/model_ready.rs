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

use crate::{
    active_scene::SceneResolver,
    read_commands::parse_entity_id,
    waits::{Answer, Waits},
};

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
        match parse_entity_id(&cmd.entity)
            .and_then(|entity| Ok((entity, resolver.resolve_entity()?)))
        {
            Ok((entity, scene)) => {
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
                );
            }
            Err(e) => input.reply_failed(e),
        }
    }
}

/// How far a container's model is.
#[derive(Debug, PartialEq, Clone, Copy)]
pub(crate) enum ModelState {
    Loading,
    Failed,
    Shown,
}

/// The state of a container whose `GltfDefinition` `changed` since the last look, with or without
/// `GltfProcessed` and `GltfAssetFailed`. A model that is repaired after it failed to load
/// (`retry_repaired_gltfs`) is `Failed` until then: whether a repair will come is not known here,
/// and none does for the local files of a scene being edited.
pub(crate) fn model_state(changed: bool, processed: bool, failed: bool) -> ModelState {
    if changed {
        // the value may not have been acted on yet: the processed model could still be the
        // previous one
        ModelState::Loading
    } else if failed {
        // before `processed`, which a model that failed gets too
        ModelState::Failed
    } else if processed {
        ModelState::Shown
    } else {
        ModelState::Loading
    }
}

/// What a container says about the model a caller waits for: `None` while it may still come.
fn verdict(wanted: &str, src: &str, state: ModelState) -> Option<Answer> {
    if src != wanted {
        return None;
    }
    match state {
        ModelState::Loading => None,
        ModelState::Failed => Some(Err(format!("{wanted} could not load"))),
        ModelState::Shown => Some(Ok(format!("shown {wanted}"))),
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
                definition.src(),
                model_state(definition.is_changed(), processed, failed),
            )
        },
        |wait| Err(format!("{} not shown in time", wait.src)),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_model_is_shown_once_it_is_processed_unless_it_failed() {
        for (changed, processed, failed, state) in [
            (false, false, false, ModelState::Loading),
            (false, true, false, ModelState::Shown),
            // cannot load, and the same once that is dealt with
            (false, false, true, ModelState::Failed),
            (false, true, true, ModelState::Failed),
            // a value just put, the previous model still there
            (true, true, false, ModelState::Loading),
            (true, true, true, ModelState::Loading),
        ] {
            assert_eq!(model_state(changed, processed, failed), state);
        }
    }

    #[test]
    fn answers_for_the_wanted_model_only() {
        let answer = |src, state| verdict("b.glb", src, state);
        assert_eq!(
            answer("b.glb", ModelState::Shown),
            Some(Ok("shown b.glb".into()))
        );
        assert!(matches!(answer("b.glb", ModelState::Failed), Some(Err(_))));
        assert_eq!(answer("b.glb", ModelState::Loading), None);
        // the previous model, until the new value arrives
        assert_eq!(answer("a.glb", ModelState::Shown), None);
        assert_eq!(answer("a.glb", ModelState::Failed), None);
    }
}
