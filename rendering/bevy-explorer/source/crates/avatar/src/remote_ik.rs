//! One camera ranking for remote foot placement and head tracking.
use crate::pause_hidden::PausedAnimation;
use bevy::prelude::*;
use common::structs::{ForeignAvatar, PrimaryCamera, PrimaryUser};

#[derive(Resource)]
pub(super) struct IkLimit(pub usize);
impl Default for IkLimit {
    fn default() -> Self {
        Self(100)
    }
}

#[derive(Component, Default, Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum RemoteIk {
    #[default]
    Fading,
    Active,
    Hidden,
}

pub(super) type Selection<'w, 's> =
    Query<'w, 's, &'static RemoteIk, (With<ForeignAvatar>, Without<PrimaryUser>)>;

pub(super) struct RemoteIkPlugin;
impl Plugin for RemoteIkPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<IkLimit>()
            .register_required_components::<ForeignAvatar, RemoteIk>()
            .add_systems(PostUpdate, rank.before(bevy::app::Animation));
    }
}

// Rank after visibility and pause commands in Update. Keep players behind the
// camera eligible so a turn in place cannot change the selection.
pub(super) fn rank(
    limit: Res<IkLimit>,
    cameras: Query<&GlobalTransform, With<PrimaryCamera>>,
    mut players: Query<
        (
            Entity,
            &mut RemoteIk,
            Option<&GlobalTransform>,
            Option<&Visibility>,
            Option<&InheritedVisibility>,
            Has<PausedAnimation>,
        ),
        (With<ForeignAvatar>, Without<PrimaryUser>),
    >,
    mut slots: Local<Vec<(f32, Entity)>>,
) {
    let eye = cameras.single().ok().map(GlobalTransform::translation);
    slots.clear();
    for (entity, mut state, root, visibility, inherited, paused) in &mut players {
        if paused || visibility == Some(&Visibility::Hidden) || inherited.is_some_and(|v| !v.get())
        {
            state.set_if_neq(RemoteIk::Hidden);
            continue;
        }
        let distance = eye
            .zip(root)
            .map(|(pos, t)| pos.distance_squared(t.translation()));
        if let Some(d) = distance.filter(|d| limit.0 != 0 && d.is_finite()) {
            // Break ties at the boundary without changing the visibility cap's tie policy.
            slots.push((d, entity));
        } else {
            state.set_if_neq(RemoteIk::Active);
        }
    }
    // Newcomers enter at the limit. Keep incumbents for another 10% of ranks.
    let enter = crate::max_avatars::cutoff(&mut slots, limit.0);
    let leave = crate::max_avatars::cutoff(&mut slots, limit.0 + limit.0 / 10);
    for &key in slots.iter() {
        let (_, mut state, ..) = players.get_mut(key.1).unwrap();
        let boundary = if *state == RemoteIk::Active {
            leave
        } else {
            enter
        };
        state.set_if_neq(if boundary.is_none_or(|first_out| key < first_out) {
            RemoteIk::Active
        } else {
            RemoteIk::Fading
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ranks_visible_remotes_and_keeps_the_buffer_until_exit() {
        let mut app = App::new();
        app.add_plugins(RemoteIkPlugin);
        let w = app.world_mut();
        w.spawn((PrimaryCamera::default(), GlobalTransform::default()));
        w.spawn((
            ForeignAvatar,
            PrimaryUser::default(),
            GlobalTransform::default(),
        ));
        let hidden = w
            .spawn((
                ForeignAvatar,
                Visibility::Hidden,
                GlobalTransform::default(),
            ))
            .id();
        let ids: Vec<_> = (1..=111)
            .map(|i| {
                w.spawn((ForeignAvatar, GlobalTransform::from_xyz(0., 0., i as f32)))
                    .id()
            })
            .collect();
        let state = |a: &App, id| *a.world().get::<RemoteIk>(id).unwrap();
        app.update();
        assert_eq!(state(&app, hidden), RemoteIk::Hidden);
        assert_eq!(state(&app, ids[99]), RemoteIk::Active);
        assert_eq!(state(&app, ids[100]), RemoteIk::Fading);
        for (z, expected) in [
            (110.5, RemoteIk::Active),
            (112., RemoteIk::Fading),
            (110.5, RemoteIk::Fading),
            (100., RemoteIk::Active),
        ] {
            app.world_mut()
                .entity_mut(ids[99])
                .insert(GlobalTransform::from_xyz(0., 0., z));
            app.update();
            assert_eq!(state(&app, ids[99]), expected);
        }
    }

    #[test]
    fn equal_distances_keep_a_stable_selection() {
        let mut app = App::new();
        app.add_plugins(RemoteIkPlugin).insert_resource(IkLimit(1));
        app.world_mut()
            .spawn((PrimaryCamera::default(), GlobalTransform::default()));
        let ids = [0, 1, 2].map(|_| {
            app.world_mut()
                .spawn((ForeignAvatar, GlobalTransform::default()))
                .id()
        });
        let selection =
            |app: &App| ids.map(|e| *app.world().get::<RemoteIk>(e).unwrap() == RemoteIk::Active);
        app.update();
        let selected = selection(&app);
        assert_eq!(selected.iter().filter(|x| **x).count(), 1);
        app.update();
        assert_eq!(selection(&app), selected);
    }
}
