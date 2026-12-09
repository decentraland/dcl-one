//! Tells error reports (Sentry) which scene the player stands in.

use bevy::prelude::*;
use common::structs::PrimaryUser;

use crate::{renderer_context::RendererSceneContext, ContainingScene};

pub fn report_current_scene(
    player: Query<Entity, With<PrimaryUser>>,
    containing_scene: ContainingScene,
    scenes: Query<&RendererSceneContext>,
    mut reported: Local<Option<Entity>>,
) {
    let Ok(player) = player.single() else {
        return;
    };
    let current = containing_scene
        .get_parcel_oow(player)
        .filter(|scene| scenes.contains(*scene));
    if current == *reported {
        return;
    }
    *reported = current;
    analytics::error_reports::set_scene(current.and_then(|scene| scenes.get(scene).ok()).map(
        |context| analytics::error_reports::SceneTags {
            base_parcel: format!("{},{}", context.base.x, context.base.y),
            name: context.title.clone(),
            sdk_version: context.sdk_version.to_owned(),
        },
    ));
}
