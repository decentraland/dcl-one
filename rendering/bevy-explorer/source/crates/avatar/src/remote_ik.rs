//! One camera ranking for remote foot placement, gaze and preview pose sampling.
#[cfg(feature = "explorer")]
use crate::pose_lod::{Band, PoseLod};
use bevy::prelude::*;

/// The camera as the last frame left it: the IK runs before this frame's camera is placed.
/// Spring bones use this pose for NPCs too.
#[derive(Resource, Default)]
pub(super) struct AvatarCamera(pub Option<GlobalTransform>);

#[cfg(feature = "explorer")]
/// Squared metres from the camera, independent of IK and visibility budgets.
#[derive(Component, Default, Clone, Copy, PartialEq)]
pub(super) struct RemoteDistance(pub Option<f32>);

// A flag avoids moving players between archetypes at the boundary.
#[derive(Component, Default, Clone, Copy, PartialEq, Debug)]
pub(super) struct RemoteIk {
    pub selected: bool,
    #[cfg(feature = "explorer")]
    pub band: Option<Band>,
}

#[cfg(feature = "explorer")]
use common::{
    sets::PostUpdateSets,
    structs::{AppConfig, ForeignAvatar, PrimaryCamera},
};

#[cfg(feature = "explorer")]
#[derive(Resource)]
pub(super) struct IkLimit(pub usize);

#[cfg(feature = "explorer")]
impl Default for IkLimit {
    fn default() -> Self {
        use system_bridge::settings::{max_avatars::MaxAvatarsSetting, IntAppSetting};
        Self(MaxAvatarsSetting::max() as usize)
    }
}

#[cfg(feature = "explorer")]
pub(super) struct RemoteIkPlugin;
#[cfg(feature = "explorer")]
impl Plugin for RemoteIkPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<IkLimit>()
            .init_resource::<AvatarCamera>()
            .register_required_components::<ForeignAvatar, RemoteDistance>()
            .register_required_components::<ForeignAvatar, RemoteIk>()
            .add_systems(
                PostUpdate,
                (
                    measure,
                    rank.after(crate::head_ik::cache_head_ik_rig)
                        .before(crate::head_ik::apply_head_ik),
                )
                    .chain()
                    .in_set(PostUpdateSets::InverseKinematics),
            );
    }
}

#[cfg(feature = "explorer")]
pub(super) fn measure(
    cameras: Query<(Entity, &Transform), With<PrimaryCamera>>,
    transforms: bevy::transform::helper::TransformHelper,
    mut camera: ResMut<AvatarCamera>,
    mut players: Query<(&GlobalTransform, &mut RemoteDistance)>,
) {
    // GlobalTransform replaces invalid local coordinates with zero.
    camera.0 = cameras
        .single()
        .ok()
        .filter(|(_, local)| local.is_finite())
        .and_then(|(entity, _)| transforms.compute_global_transform(entity).ok())
        .filter(|eye| eye.translation().is_finite());
    let eye = camera.0.map(|pose| pose.translation());
    for (root, mut distance) in &mut players {
        let squared = eye
            .map(|eye| root.translation().distance_squared(eye))
            .filter(|d| d.is_finite());
        distance.set_if_neq(RemoteDistance(squared));
    }
}

#[cfg(feature = "explorer")]
impl IkLimit {
    pub(super) fn active(&self, config: &AppConfig, camera: &AvatarCamera, sampling: bool) -> bool {
        self.0 != 0 && (sampling || config.avatar_cap() > self.0) && camera.0.is_some()
    }
}

#[cfg(feature = "explorer")]
type Slot = (f32, Entity);

#[cfg(feature = "explorer")]
struct Boundary {
    enter: Option<Slot>,
    leave: Option<Slot>,
}

#[cfg(feature = "explorer")]
impl Boundary {
    fn new(slots: &mut [Slot], count: usize) -> Self {
        use crate::max_avatars::cutoff;
        Self {
            enter: cutoff(slots, count),
            leave: cutoff(slots, count + count.div_ceil(10)),
        }
    }

    fn admits(&self, key: Slot, retained: bool) -> bool {
        let cutoff = if retained { self.leave } else { self.enter };
        cutoff.is_none_or(|first_out| key < first_out)
    }
}

#[cfg(feature = "explorer")]
pub(super) fn rank(
    limit: Res<IkLimit>,
    poses: Option<Res<PoseLod>>,
    config: Res<AppConfig>,
    camera: Res<AvatarCamera>,
    mut players: Query<
        (
            Entity,
            &mut RemoteIk,
            &RemoteDistance,
            Has<crate::foot_ik::FootIkRig>,
            Has<crate::head_ik::HeadIkRig>,
            Has<crate::pause_hidden::PausedAnimation>,
        ),
        With<ForeignAvatar>,
    >,
    mut slots: Local<Vec<Slot>>,
) {
    let sampling = poses.is_some_and(|poses| poses.active);
    let active = limit.active(&config, &camera, sampling);
    slots.clear();
    for (entity, mut state, distance, feet, head, paused) in &mut players {
        let eligible = !paused && (feet || head);
        if !eligible || !active {
            state.set_if_neq(RemoteIk {
                selected: eligible,
                band: None,
            });
        } else if let Some(squared) = distance.0 {
            slots.push((squared, entity));
        } else {
            state.set_if_neq(RemoteIk::default());
        }
    }
    if slots.is_empty() {
        return;
    }
    let full = Boundary::new(&mut slots, limit.0);
    // Partition the same eligible rigs at each cumulative cutoff. No ordering
    // within a band is needed, even when the camera moves.
    let bands = sampling.then(|| {
        const WIDTH: usize = 100;
        [
            Boundary::new(&mut slots, limit.0 + WIDTH),
            Boundary::new(&mut slots, limit.0 + 2 * WIDTH),
        ]
    });
    for &key in slots.iter() {
        let (_, mut state, ..) = players.get_mut(key.1).unwrap();
        let selected = full.admits(key, state.selected);
        let band = bands.as_ref().map(|[near, mid]| {
            if selected {
                Band::Full
            } else if near.admits(key, state.band.is_some_and(|band| band <= Band::Near)) {
                Band::Near
            } else if mid.admits(key, state.band.is_some_and(|band| band <= Band::Mid)) {
                Band::Mid
            } else {
                Band::Far
            }
        });
        state.set_if_neq(RemoteIk { selected, band });
    }
}

#[cfg(all(test, feature = "explorer"))]
mod tests {
    use super::*;
    #[test]
    fn ranks_visible_remotes_and_keeps_the_buffer_until_exit() {
        let mut app = App::new();
        app.insert_resource(AppConfig {
            max_avatars_unlimited: true,
            ..default()
        })
        .add_plugins(RemoteIkPlugin);
        app.add_plugins(crate::pause_hidden::PauseHiddenAvatarsPlugin);
        let w = app.world_mut();
        w.spawn((PrimaryCamera::default(), Transform::default()));
        let loading = w.spawn((ForeignAvatar, GlobalTransform::default())).id();
        let hidden = w
            .spawn((
                ForeignAvatar,
                crate::head_ik::test_rig(),
                InheritedVisibility::HIDDEN,
                GlobalTransform::default(),
            ))
            .id();
        let ids: Vec<_> = (1..=111)
            .map(|i| {
                w.spawn((
                    ForeignAvatar,
                    crate::head_ik::test_rig(),
                    GlobalTransform::from_xyz(0., 0., i as f32),
                ))
                .id()
            })
            .collect();
        crate::pause_hidden::tests::spawn_build(&mut app, hidden, InheritedVisibility::HIDDEN);
        let state = |a: &App, id| a.world().get::<RemoteIk>(id).unwrap().selected;
        app.update();
        assert!(!state(&app, loading));
        assert!(!state(&app, hidden));
        assert!(state(&app, ids[99]));
        assert!(!state(&app, ids[100]));
        for (z, expected) in [(110.5, true), (112., false), (110.5, false), (100., true)] {
            app.world_mut()
                .entity_mut(ids[99])
                .insert(GlobalTransform::from_xyz(0., 0., z));
            app.update();
            assert_eq!(state(&app, ids[99]), expected);
        }
    }

    #[test]
    fn camera_move_and_switch_to_finite_visibility_apply_immediately() {
        let mut app = App::new();
        app.init_resource::<AppConfig>()
            .add_plugins(RemoteIkPlugin)
            .insert_resource(IkLimit(1));
        let camera = app
            .world_mut()
            .spawn((PrimaryCamera::default(), Transform::default()))
            .id();
        let ids = [1., 2., 3.].map(|x| {
            app.world_mut()
                .spawn((
                    ForeignAvatar,
                    crate::head_ik::test_rig(),
                    GlobalTransform::from_xyz(x, 0., 0.),
                ))
                .id()
        });
        let state = |a: &App, id| *a.world().get::<RemoteIk>(id).unwrap();
        app.update();
        assert!(state(&app, ids[0]).selected);
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::from_xyz(4., 0., 0.));
        app.update();
        assert!(!state(&app, ids[0]).selected);
        assert!(state(&app, ids[2]).selected);
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::from_xyz(f32::NAN, 0., 0.));
        app.update();
        assert!(ids.iter().all(|&id| state(&app, id).selected));
        assert!(app
            .world()
            .get::<RemoteDistance>(ids[0])
            .unwrap()
            .0
            .is_none());
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::default());
        app.update();
        assert!(!state(&app, ids[2]).selected);
        app.insert_resource(IkLimit::default());
        app.update();
        for (id, expected) in ids.into_iter().zip([1., 4., 9.]) {
            assert!(state(&app, id).selected);
            assert_eq!(
                app.world().get::<RemoteDistance>(id).unwrap().0,
                Some(expected)
            );
        }
    }

    #[test]
    fn equal_distances_keep_a_stable_selection() {
        let mut app = App::new();
        app.insert_resource(AppConfig {
            max_avatars_unlimited: true,
            ..default()
        })
        .add_plugins(RemoteIkPlugin)
        .insert_resource(IkLimit(1));
        app.world_mut()
            .spawn((PrimaryCamera::default(), Transform::default()));
        let ids = [0, 1, 2].map(|_| {
            app.world_mut()
                .spawn((
                    ForeignAvatar,
                    crate::head_ik::test_rig(),
                    GlobalTransform::default(),
                ))
                .id()
        });
        let selection = |app: &App| ids.map(|e| app.world().get::<RemoteIk>(e).unwrap().selected);
        app.update();
        let selected = selection(&app);
        assert_eq!(selected.iter().filter(|x| **x).count(), 1);
        app.update();
        assert_eq!(selection(&app), selected);
    }
}
