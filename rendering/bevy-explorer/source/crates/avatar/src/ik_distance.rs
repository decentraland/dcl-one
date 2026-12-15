use bevy::{ecs::system::SystemParam, prelude::*};
use common::structs::{ForeignAvatar, PrimaryCamera, PrimaryUser};

/// Use the last propagated world positions. A scene camera can be far from the local player.
#[derive(SystemParam)]
pub(super) struct IkDistance<'w, 's> {
    camera: Option<Single<'w, &'static GlobalTransform, With<PrimaryCamera>>>,
    remotes: Query<'w, 's, &'static GlobalTransform, (With<ForeignAvatar>, Without<PrimaryUser>)>,
    #[cfg(feature = "explorer")]
    layers: Query<'w, 's, &'static texture_camera::CameraLayers>,
}

impl IkDistance<'_, '_> {
    pub fn beyond(&self, avatar: Entity, limit: f32) -> bool {
        if limit <= 0.0 {
            return false;
        }
        let (Some(camera), Ok(root)) = (self.camera.as_ref(), self.remotes.get(avatar)) else {
            return false;
        };
        #[cfg(feature = "explorer")]
        if crate::foot_ik::is_display_only(self.layers.get(avatar).ok()) {
            return false;
        }
        let distance = camera.translation().distance_squared(root.translation());
        distance.is_finite() && distance >= limit * limit
    }
}
