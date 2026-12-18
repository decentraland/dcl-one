//! Distance from the primary camera for remote avatar pose and IK decisions.
use bevy::prelude::*;
use common::structs::{ForeignAvatar, PrimaryCamera, PrimaryUser};

pub(super) const NEAR: f32 = 10.;
pub(super) const MID: f32 = 25.;

#[derive(Component, Default)]
pub(super) struct RemoteDistance(pub f32);

pub(super) struct RemoteDistancePlugin;

impl Plugin for RemoteDistancePlugin {
    fn build(&self, app: &mut App) {
        app.register_required_components::<ForeignAvatar, RemoteDistance>()
            .add_systems(Update, measure.in_set(common::sets::SceneSets::PostLoop));
    }
}

/// Use the previous propagated transforms. Missing or ambiguous data keeps full detail.
pub(super) fn measure(
    cameras: Query<&GlobalTransform, With<PrimaryCamera>>,
    layers: Query<&texture_camera::CameraLayers>,
    mut avatars: Query<(
        Entity,
        &mut RemoteDistance,
        Option<&GlobalTransform>,
        Has<ForeignAvatar>,
        Has<PrimaryUser>,
    )>,
) {
    let eye = cameras.single().ok().map(GlobalTransform::translation);
    for (entity, mut distance, root, remote, local) in &mut avatars {
        let remote = remote && !crate::foot_ik::is_display_only(layers.get(entity).ok());
        distance.0 = eye
            .zip(root)
            .filter(|_| remote && !local)
            .map(|(eye, root)| eye.distance(root.translation()))
            .filter(|d| d.is_finite())
            .unwrap_or_default();
    }
}

/// Re-enter at 90% of the cutoff so camera bob cannot restart a fade every frame.
pub(super) fn beyond(distance: f32, limit: f32, distant: bool) -> bool {
    limit > 0.
        && if distant {
            distance > limit * 0.9
        } else {
            distance >= limit
        }
}
