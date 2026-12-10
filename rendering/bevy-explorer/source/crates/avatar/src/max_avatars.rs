//! The Max Avatars cap: of the other players around the local one, only the nearest ones show.
//!
//! A remote player past the cap carries [`BeyondMaxAvatars`], which the player's visibility reads
//! as one more reason to hide (`scene_runner`'s `manage_foreign_player_visibility`, beside a block
//! or ban, a scene's modifier area and a missing Pulse transport). The player entity itself is
//! hidden, so everything hung from it goes: the body, an emote's props, the nametag, reactions.
//!
//! Scene avatars (an `AvatarShape` entity) are not counted and never capped. They are the scene's
//! content, like its models; the setting limits the crowd of other players.
//!
//! The local player takes the first slot, so `n` shows the player and the `n - 1` nearest others.
//! A player takes a slot unless something else hides them (see
//! `ForeignPlayer::is_shown_apart_from_cap`): a blocked player never pushes one who shows out of
//! the cap. The cap's own hide does not change the count, so it cannot feed back into it.

use bevy::prelude::*;
use common::structs::{AppConfig, BeyondMaxAvatars, PlayerModifiers, PrimaryUser};
use comms::{global_crdt::ForeignPlayer, BlockedOrBanned, Transport};

use crate::debug_avatars::DemoAvatar;

pub struct MaxAvatarsPlugin;

impl Plugin for MaxAvatarsPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(Update, cap_avatars);
    }
}

/// The squared distance beyond which an avatar is capped: that of the `cap`-th nearest of
/// `distances`, counting from zero (the local player's own slot is the nearest, at zero). Nothing
/// is capped while no more than `cap` avatars take a slot. Reorders `distances`.
fn cutoff(distances: &mut [f32], cap: usize) -> f32 {
    if distances.len() > cap {
        *distances
            .select_nth_unstable_by(cap, |a, b| {
                a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Less)
            })
            .1
    } else {
        f32::MAX
    }
}

fn cap_avatars(
    mut commands: Commands,
    config: Res<AppConfig>,
    primary: Query<&GlobalTransform, With<PrimaryUser>>,
    players: Query<(
        Entity,
        &GlobalTransform,
        &ForeignPlayer,
        &PlayerModifiers,
        Has<BlockedOrBanned>,
        Has<BeyondMaxAvatars>,
    )>,
    mut demos: Query<
        (
            Entity,
            &GlobalTransform,
            &mut Visibility,
            Has<BeyondMaxAvatars>,
        ),
        With<DemoAvatar>,
    >,
    transports: Query<&Transport>,
) {
    let Ok(origin) = primary.single().map(GlobalTransform::translation) else {
        return;
    };
    let distance = |at: &GlobalTransform| (at.translation() - origin).length_squared();

    // the local player's slot, then each other player who is not hidden for another reason, then
    // the preview's demo avatars, which stand in for players
    let mut slots = vec![0.0];
    slots.extend(
        players
            .iter()
            .filter(|(_, _, player, modifiers, moderated, _)| {
                player.is_shown_apart_from_cap(*moderated, modifiers, &transports)
            })
            .map(|(_, at, ..)| distance(at)),
    );
    slots.extend(demos.iter().map(|(_, at, ..)| distance(at)));
    let cutoff = cutoff(&mut slots, config.avatar_cap());

    let mut mark = |entity: Entity, capped: bool, marked: bool| {
        // untouched when unchanged, so nothing downstream sees a change it did not get
        if capped != marked {
            let mut entity = commands.entity(entity);
            if capped {
                entity.try_insert(BeyondMaxAvatars);
            } else {
                entity.try_remove::<BeyondMaxAvatars>();
            }
        }
    };
    for (entity, at, _, _, _, marked) in &players {
        mark(entity, distance(at) >= cutoff, marked);
    }
    // a demo avatar has no player visibility system above it: the cap hides it directly
    for (entity, at, mut visibility, marked) in &mut demos {
        let capped = distance(at) >= cutoff;
        mark(entity, capped, marked);
        visibility.set_if_neq(if capped {
            Visibility::Hidden
        } else {
            Visibility::Inherited
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn capped_beyond(distances: &[f32], cap: usize) -> Vec<f32> {
        let mut slots = distances.to_vec();
        let cutoff = cutoff(&mut slots, cap);
        let mut capped: Vec<f32> = distances.iter().copied().filter(|d| *d >= cutoff).collect();
        capped.sort_by(f32::total_cmp);
        capped
    }

    #[test]
    fn nothing_is_capped_while_the_slots_are_not_more_than_the_cap() {
        assert!(capped_beyond(&[0.0, 4.0, 9.0], 3).is_empty());
        assert!(capped_beyond(&[0.0, 4.0, 9.0], 20).is_empty());
        assert!(capped_beyond(&[0.0, 4.0, 9.0], usize::MAX).is_empty());
    }

    #[test]
    fn the_nearest_cap_slots_stay_and_the_player_holds_the_first() {
        // the player (0), then the others by distance
        assert_eq!(capped_beyond(&[0.0, 9.0, 4.0, 16.0], 2), vec![9.0, 16.0]);
        assert_eq!(
            capped_beyond(&[0.0, 9.0, 4.0, 16.0], 1),
            vec![4.0, 9.0, 16.0]
        );
    }

    #[test]
    fn avatars_as_far_as_the_cutoff_are_capped_with_it() {
        assert_eq!(capped_beyond(&[0.0, 4.0, 4.0, 9.0], 2), vec![4.0, 4.0, 9.0]);
    }

    fn app(cap: usize) -> App {
        let mut app = App::new();
        let mut config = AppConfig::default();
        config.max_avatars = cap;
        app.insert_resource(config).add_systems(Update, cap_avatars);
        app.world_mut()
            .spawn((PrimaryUser::default(), GlobalTransform::default()));
        app
    }

    fn demo(app: &mut App, at: f32) -> Entity {
        app.world_mut()
            .spawn((
                DemoAvatar,
                GlobalTransform::from_xyz(at, 0.0, 0.0),
                Visibility::Inherited,
            ))
            .id()
    }

    fn capped(app: &App, entity: Entity) -> bool {
        app.world().get::<BeyondMaxAvatars>(entity).is_some()
    }

    #[test]
    fn demo_avatars_beyond_the_cap_are_hidden_and_come_back_with_it() {
        let mut app = app(3);
        let near = demo(&mut app, 1.0);
        let middle = demo(&mut app, 2.0);
        let far = demo(&mut app, 3.0);
        app.update();

        // the player and the two nearest
        assert!(!capped(&app, near) && !capped(&app, middle));
        assert!(capped(&app, far));
        assert_eq!(
            app.world().get::<Visibility>(far),
            Some(&Visibility::Hidden)
        );
        assert_eq!(
            app.world().get::<Visibility>(near),
            Some(&Visibility::Inherited)
        );

        // a nearer avatar takes the slot of the one that was shown last
        let nearest = demo(&mut app, 0.5);
        app.update();
        assert!(!capped(&app, nearest) && !capped(&app, near));
        assert!(capped(&app, middle) && capped(&app, far));

        // and a cap that lifts shows them all
        app.world_mut().resource_mut::<AppConfig>().max_avatars = 20;
        app.update();
        for avatar in [nearest, near, middle, far] {
            assert!(!capped(&app, avatar));
            assert_eq!(
                app.world().get::<Visibility>(avatar),
                Some(&Visibility::Inherited)
            );
        }
    }

    #[test]
    fn scene_avatars_are_neither_capped_nor_count() {
        let mut app = app(2);
        // a scene's avatar next to the player, and a scene with several of them
        let npcs: Vec<_> = (0..5)
            .map(|i| {
                app.world_mut()
                    .spawn((
                        GlobalTransform::from_xyz(0.1 * i as f32, 0.0, 0.0),
                        Visibility::Inherited,
                    ))
                    .id()
            })
            .collect();
        let near = demo(&mut app, 1.0);
        let far = demo(&mut app, 2.0);
        app.update();

        // the scene's avatars took no slot from the player's neighbour and are not hidden
        assert!(!capped(&app, near));
        assert!(capped(&app, far));
        for npc in npcs {
            assert!(!capped(&app, npc));
            assert_eq!(
                app.world().get::<Visibility>(npc),
                Some(&Visibility::Inherited)
            );
        }
    }
}
