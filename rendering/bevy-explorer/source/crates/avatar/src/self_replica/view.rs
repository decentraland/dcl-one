//! What the tester sees while the ghost plays, apart from the ghost: the camera held where it was,
//! over any scene's camera, the player's own avatar not drawn, and the ghost's trajectory drawn
//! ([`super::gizmos`]). Each is off until the debug panel or `/self_replica` turns it on, and off
//! again once `/self_replica stop` ends the run ([`release`]). None changes anything else: input,
//! movement, what is sent and the ghost stay as they are.

use bevy::prelude::*;
use common::{
    structs::{CameraHold, CameraOverride, CinematicSettings, HidePlayerAvatar, PLAYER_CAMERA_FOV},
    util::DespawnWith,
};
use serde_json::{json, Value};

/// The camera held at a pose: an entity standing there, which a cinematic camera looks from.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct HeldCamera {
    /// The camera held.
    pub(super) camera: Entity,
    pub(super) anchor: Entity,
    /// vertical, radians
    pub(super) fov: f32,
}

impl HeldCamera {
    /// A cinematic camera at the anchor that the player cannot turn.
    fn cinematic(&self) -> CameraOverride {
        CameraOverride::Cinematic(CinematicSettings {
            origin: self.anchor,
            allow_manual_rotation: false,
            yaw_range: Some(0.0),
            pitch_range: Some(0.0),
            roll_range: Some(0.0),
            look_at_entity: None,
            transition: None,
            fov: self.fov,
        })
    }
}

#[derive(Debug, Default)]
pub(super) struct View {
    pub(super) camera: Option<HeldCamera>,
    pub(super) hide_avatar: bool,
    /// The ghost's trajectory is drawn.
    pub(super) gizmos: bool,
}

impl View {
    pub(super) fn json(&self) -> Value {
        json!({
            "freezeCamera": self.camera.is_some(),
            "hideAvatar": self.hide_avatar,
            "gizmos": self.gizmos,
        })
    }
}

/// Hold the camera where it is now, or let it go. A held camera stays at that pose over any scene's
/// camera until it is let go ([`CameraHold`]); letting it go hands the camera back to the player,
/// or to the scene whose camera it was.
pub(super) fn freeze_camera(
    commands: &mut Commands,
    view: &mut View,
    camera: Option<(Entity, &GlobalTransform, &Projection)>,
    on: bool,
) -> Result<(), String> {
    match (on, view.camera) {
        (true, Some(_)) | (false, None) => Ok(()),
        (true, None) => {
            let Some((camera, transform, projection)) = camera else {
                return Err("there is no camera to hold".to_owned());
            };
            let fov = match projection {
                Projection::Perspective(perspective) => perspective.fov,
                _ => PLAYER_CAMERA_FOV,
            };
            let anchor = commands
                .spawn((
                    Name::new("self replica held camera"),
                    transform.compute_transform(),
                    DespawnWith(camera),
                ))
                .id();
            let held = HeldCamera {
                camera,
                anchor,
                fov,
            };
            commands
                .entity(camera)
                .try_insert(CameraHold(held.cinematic()));
            view.camera = Some(held);
            Ok(())
        }
        (false, Some(held)) => {
            commands.entity(held.camera).try_remove::<CameraHold>();
            commands.entity(held.anchor).try_despawn();
            view.camera = None;
            Ok(())
        }
    }
}

/// Let the camera go, draw the player's avatar again and stop drawing the ghost's trajectory.
pub(super) fn release(commands: &mut Commands, view: &mut View, player: Option<Entity>) {
    if let Some(held) = view.camera {
        commands.entity(held.camera).try_remove::<CameraHold>();
        commands.entity(held.anchor).try_despawn();
    }
    if let Some(player) = player.filter(|_| view.hide_avatar) {
        commands.entity(player).try_remove::<HidePlayerAvatar>();
    }
    *view = View::default();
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
