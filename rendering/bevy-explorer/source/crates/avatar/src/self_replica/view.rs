//! What the tester sees while the ghost plays, apart from the ghost: the camera held where it was,
//! over any scene's camera, the player's own avatar not drawn, and the ghost's trajectory drawn
//! ([`super::gizmos`]). Each is off until the debug panel or `/self_replica` turns it on, and
//! changes nothing else: input, movement, what is sent and the ghost stay as they are.

use bevy::prelude::*;
use common::structs::{
    CameraOverride, CinematicSettings, PrimaryCamera, PrimaryUser, PLAYER_CAMERA_FOV,
};
use serde_json::{json, Value};

use super::SelfReplica;

/// The camera held at a pose: an entity standing there, which a cinematic camera looks from.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct HeldCamera {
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
/// camera until it is let go; letting it go hands the camera back to the player, or to the scene
/// whose camera it was, from the next frame.
pub(super) fn freeze_camera(
    commands: &mut Commands,
    view: &mut View,
    camera: Option<(&GlobalTransform, &Projection, Mut<PrimaryCamera>)>,
    on: bool,
) -> Result<(), String> {
    match (on, view.camera) {
        (true, Some(_)) | (false, None) => Ok(()),
        (true, None) => {
            let Some((transform, projection, _)) = camera else {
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
                ))
                .id();
            view.camera = Some(HeldCamera { anchor, fov });
            Ok(())
        }
        (false, Some(held)) => {
            commands.entity(held.anchor).try_despawn();
            view.camera = None;
            // until the scenes write the override again, nobody's: the anchor is gone
            if let Some((_, _, mut camera)) = camera {
                if matches!(
                    &camera.scene_override,
                    Some(CameraOverride::Cinematic(cine)) if cine.origin == held.anchor
                ) {
                    camera.scene_override = None;
                }
            }
            Ok(())
        }
    }
}

/// Every frame, after the scenes set the camera and before it moves: the held camera over theirs,
/// and the player's avatar hidden while asked, after the player's own visibility is set.
pub(super) fn hold_view(
    replica: Res<SelfReplica>,
    mut cameras: Query<&mut PrimaryCamera>,
    mut players: Query<&mut Visibility, With<PrimaryUser>>,
) {
    let view = &replica.view;
    if let Some(held) = view.camera {
        for mut camera in cameras.iter_mut() {
            camera.scene_override = Some(held.cinematic());
        }
    }
    if view.hide_avatar {
        for mut visibility in players.iter_mut() {
            visibility.set_if_neq(Visibility::Hidden);
        }
    }
}
