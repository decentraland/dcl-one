//! One selection for remote foot placement and gaze.
use bevy::prelude::*;

#[derive(SystemSet, Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct RankRemoteIk;

#[derive(Component, Default, Clone, Copy, PartialEq, Debug)]
pub(super) struct RemoteIk {
    pub selected: bool,
}

#[cfg(feature = "explorer")]
use common::{
    sets::PostUpdateSets,
    structs::{AppConfig, ForeignAvatar, PrimaryCamera, PrimaryUser},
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
            .register_required_components::<ForeignAvatar, RemoteIk>()
            .add_systems(
                PostUpdate,
                rank.in_set(RankRemoteIk)
                    .in_set(PostUpdateSets::InverseKinematics),
            );
    }
}

// The early propagation has placed the players. CameraUpdate moved the camera
// since then, so read its current transform before either IK solver runs.
#[cfg(feature = "explorer")]
pub(super) fn rank(
    limit: Res<IkLimit>,
    config: Res<AppConfig>,
    cameras: Query<(Entity, &Transform), With<PrimaryCamera>>,
    transforms: bevy::transform::helper::TransformHelper,
    mut players: Query<
        (
            Entity,
            &mut RemoteIk,
            &GlobalTransform,
            Has<PrimaryUser>,
            Has<crate::foot_ik::FootIkRig>,
            Has<crate::head_ik::HeadIkRig>,
            Has<crate::pause_hidden::PausedAnimation>,
        ),
        With<ForeignAvatar>,
    >,
    mut slots: Local<Vec<(f32, Entity)>>,
) {
    // Skip distance collection and partitioning at every finite slider setting
    // with the default budget. Clear previous selections on a settings change.
    let camera = (limit.0 != 0 && config.avatar_cap() > limit.0)
        .then(|| {
            let (camera, local) = cameras.single().ok()?;
            // GlobalTransform replaces invalid local coordinates with zero.
            if !local.is_finite() {
                return None;
            }
            transforms.compute_global_transform(camera).ok()
        })
        .flatten()
        .map(|eye| eye.translation())
        .filter(|eye| eye.is_finite());
    slots.clear();
    for (entity, mut state, root, local, feet, head, paused) in &mut players {
        let eligible = !paused && (feet || head);
        let Some(eye) = camera.filter(|_| eligible && !local) else {
            state.set_if_neq(RemoteIk {
                selected: local || eligible,
            });
            continue;
        };
        let squared = root.translation().distance_squared(eye);
        if squared.is_finite() {
            slots.push((squared, entity));
        } else {
            state.set_if_neq(RemoteIk::default());
        }
    }
    if slots.is_empty() {
        return;
    }
    let enter = crate::max_avatars::cutoff(&mut slots, limit.0);
    let leave = crate::max_avatars::cutoff(&mut slots, limit.0 + limit.0.div_ceil(10));
    for &key in slots.iter() {
        let (_, mut state, ..) = players.get_mut(key.1).unwrap();
        let boundary = if state.selected { leave } else { enter };
        state.set_if_neq(RemoteIk {
            selected: boundary.is_none_or(|first_out| key < first_out),
        });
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
        let local = w
            .spawn((
                ForeignAvatar,
                PrimaryUser::default(),
                GlobalTransform::default(),
            ))
            .id();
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
        assert!(state(&app, local));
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
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::default());
        app.update();
        assert!(!state(&app, ids[2]).selected);
        app.insert_resource(IkLimit::default());
        app.update();
        for id in ids {
            assert!(state(&app, id).selected);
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
