//! What the tester sees while the ghost plays, apart from the ghost: the player's own avatar not
//! drawn, the ghost's trajectory drawn ([`super::gizmos`]) and the trails of the ghost and the
//! player ([`super::trails`]). Each is off until the debug panel or `/self_replica` turns it on,
//! and off again once `/self_replica stop` ends the run ([`release`]); the trails' width and length
//! stay for the next run. None changes anything else: input, movement, what is sent and the ghost
//! stay as they are.

use bevy::prelude::*;
use common::structs::HidePlayerAvatar;
use serde_json::{json, Value};

use super::trails::TrailStyle;

#[derive(Debug, Default)]
pub(super) struct View {
    pub(super) hide_avatar: bool,
    /// The ghost's trajectory is drawn.
    pub(super) gizmos: bool,
    /// The trails of the ghost and the player are drawn.
    pub(super) trails: bool,
    /// How wide and how long the trails are.
    pub(super) trail: TrailStyle,
}

impl View {
    pub(super) fn json(&self) -> Value {
        json!({
            "hideAvatar": self.hide_avatar,
            "gizmos": self.gizmos,
            "trails": self.trails,
            "trailWidth": self.trail.width_px,
            "trailSecs": self.trail.secs,
        })
    }
}

/// Draw the player's avatar again and stop drawing the ghost's trajectory and the trails.
pub(super) fn release(commands: &mut Commands, view: &mut View, player: Option<Entity>) {
    if let Some(player) = player.filter(|_| view.hide_avatar) {
        commands.entity(player).try_remove::<HidePlayerAvatar>();
    }
    *view = View {
        trail: view.trail,
        ..View::default()
    };
}

/// Stop drawing the player's avatar, or draw it again ([`HidePlayerAvatar`]).
pub(super) fn hide_avatar(
    commands: &mut Commands,
    view: &mut View,
    player: Option<Entity>,
    on: bool,
) -> Result<(), String> {
    let Some(player) = player else {
        return Err("there is no player to hide".to_owned());
    };
    if on {
        commands.entity(player).try_insert(HidePlayerAvatar);
    } else {
        commands.entity(player).try_remove::<HidePlayerAvatar>();
    }
    view.hide_avatar = on;
    Ok(())
}
