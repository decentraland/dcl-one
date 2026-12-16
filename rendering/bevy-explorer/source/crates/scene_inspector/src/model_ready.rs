//! `/model_ready <entity> <src> [timeout_ms]`: answers once an entity of the inspected scene
//! shows the model `src`, so an editor tool drawing a live mesh over the entity can take it
//! away at the moment the saved model is there, not after a guessed delay. A model is shown
//! once its file has loaded and been processed; until then the entity keeps the model it had.
//! Fails when the model cannot load, or when it is not shown within the timeout (10 s unless
//! given, 30 s at most). At most `MAX_WAITS` are pending at once. It needs a caller that waits for the answer: typed into the console, nothing
//! comes back.

use bevy::prelude::*;
use bevy_console::{ConsoleCommand, ConsoleResponder};
use console::DoAddConsoleCommand;
use dcl_component::SceneEntityId;
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::gltf_container::{GltfAssetFailed, GltfDefinition, GltfProcessed},
};

use crate::{active_scene::SceneResolver, read_commands::parse_entity_id};

const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const MAX_TIMEOUT_MS: u64 = 30_000;
/// Waits pending at once.
const MAX_WAITS: usize = 64;

pub struct ModelReadyPlugin;

impl Plugin for ModelReadyPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<ModelWaits>();
        app.add_preview_console_command::<ModelReadyCommand, _>(model_ready_cmd);
        // after every schedule that loads, processes or replaces a model, with their commands
        // applied
        app.add_systems(Last, answer_model_waits);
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
    deadline: f64,
    responder: ConsoleResponder,
}

#[derive(Resource, Default)]
struct ModelWaits(Vec<ModelWait>);

fn model_ready_cmd(
    mut input: ConsoleCommand<ModelReadyCommand>,
    resolver: SceneResolver,
    time: Res<Time<Real>>,
    mut waits: ResMut<ModelWaits>,
) {
    while let Some(Ok(cmd)) = input.take() {
        let entity = match parse_entity_id(&cmd.entity) {
            Ok(e) => e,
            Err(e) => {
                input.reply_failed(e);
                continue;
            }
        };
        let scene = match resolver.resolve_entity() {
            Ok(scene) => scene,
            Err(e) => {
                input.reply_failed(e);
                continue;
            }
        };
        if waits.0.len() >= MAX_WAITS {
            input.reply_failed(format!("{MAX_WAITS} waits already"));
            continue;
        }
        let Some(responder) = input.take_responder() else {
            input.reply_failed("/model_ready needs a caller that waits for its answer");
            continue;
        };
        let timeout = cmd
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .min(MAX_TIMEOUT_MS) as f64
            / 1000.0;
        waits.0.push(ModelWait {
            scene,
            entity,
            src: cmd.src,
            deadline: time.elapsed_secs_f64() + timeout,
            responder,
        });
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
    mut waits: ResMut<ModelWaits>,
    time: Res<Time<Real>>,
    scenes: Query<&RendererSceneContext>,
    containers: Query<(
        Ref<GltfDefinition>,
        Has<GltfProcessed>,
        Has<GltfAssetFailed>,
    )>,
) {
    if waits.0.is_empty() {
        return;
    }
    let now = time.elapsed_secs_f64();
    waits.0.retain(|wait| {
        let container = scenes
            .get(wait.scene)
            .ok()
            .and_then(|context| context.bevy_entity(wait.entity))
            .and_then(|entity| containers.get(entity).ok());
        let answer = match container {
            Some((definition, processed, failed)) => verdict(
                &wait.src,
                Some(definition.src()),
                definition.is_changed(),
                processed,
                failed,
            ),
            None => None,
        };
        let answer = answer.or_else(|| {
            (now >= wait.deadline).then(|| Err(format!("{} not shown in time", wait.src)))
        });
        match answer {
            Some(result) => {
                (wait.responder)(result);
                false
            }
            None => true,
        }
    });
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
