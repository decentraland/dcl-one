//! What the tester sees while the ghost plays, apart from the ghost: the player's own avatar not
//! drawn, the ghost's trajectory drawn ([`super::gizmos`]), the trails of the ghost and the
//! player ([`super::trails`]) and the two standing in their idle's first frame, animations off
//! ([`super::held_pose`]). Each is off until the debug panel or `/self_replica` turns it on, and
//! off again once `/self_replica stop` ends the run ([`release`]); the trails' width and length
//! stay for the next run. None changes anything else: input, movement, what is sent and the ghost
//! stay as they are.

use bevy::prelude::*;
use common::structs::HidePlayerAvatar;
use serde_json::{json, Value};

use super::{held_pose::HeldPose, trails::TrailStyle};

#[derive(Debug, Default)]
pub(super) struct View {
    pub(super) hide_avatar: bool,
    /// The ghost's trajectory is drawn.
    pub(super) gizmos: bool,
    /// The trails of the ghost and the player are drawn.
    pub(super) trails: bool,
    /// How wide and how long the trails are.
    pub(super) trail: TrailStyle,
    /// Animations off: the player's avatar and the ghost stand in their idle's first frame.
    pub(super) held: bool,
}

impl View {
    pub(super) fn json(&self) -> Value {
        json!({
            "hideAvatar": self.hide_avatar,
            "gizmos": self.gizmos,
            "trails": self.trails,
            "trailWidth": self.trail.width_px,
            "trailSecs": self.trail.secs,
            "animations": !self.held,
        })
    }
}

/// Draw the player's avatar again, animated, and stop drawing the ghost's trajectory and the
/// trails.
pub(super) fn release(commands: &mut Commands, view: &mut View, player: Option<Entity>) {
    if let Some(player) = player.filter(|_| view.hide_avatar) {
        commands.entity(player).try_remove::<HidePlayerAvatar>();
    }
    if let Some(player) = player.filter(|_| view.held) {
        commands.entity(player).try_remove::<HeldPose>();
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

/// Turn the animations of the player's avatar and the ghost off, each standing in its idle's
/// first frame ([`HeldPose`]), or on again.
pub(super) fn animate(
    commands: &mut Commands,
    view: &mut View,
    player: Option<Entity>,
    ghost: Option<Entity>,
    on: bool,
) -> Result<(), String> {
    let Some(player) = player else {
        return Err("there is no player to hold".to_owned());
    };
    for avatar in [player].into_iter().chain(ghost) {
        if on {
            commands.entity(avatar).try_remove::<HeldPose>();
        } else {
            commands
                .entity(avatar)
                .try_insert_if_new(HeldPose::default());
        }
    }
    view.held = !on;
    Ok(())
}
