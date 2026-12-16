//! Hold distant bone poses between samples. Players, transitions and root events run every frame.
use crate::remote_distance::{self, RemoteDistance};
use bevy::{
    animation::{animate_targets, AnimationTarget, AnimationTargetId},
    prelude::*,
};
use bevy_console::ConsoleCommand;
use common::{
    sets::SceneSets,
    structs::{ForeignAvatar, PreviewMode},
};
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};

use crate::pause_hidden::PausedAnimation;

pub(super) struct PoseLodPlugin;

impl Plugin for PoseLodPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<PoseLod>()
            .add_systems(
                Update,
                (
                    collect_bones
                        .before_ignore_deferred(crate::pause_hidden::pause_hidden_avatar_animation),
                    choose_poses
                        .after(crate::pause_hidden::pause_hidden_avatar_animation)
                        .after(remote_distance::measure),
                )
                    .in_set(SceneSets::PostLoop),
            )
            .add_systems(
                PostUpdate,
                (
                    hold_targets.before(animate_targets),
                    restore_targets.after(animate_targets),
                )
                    .in_set(bevy::app::Animation)
                    .run_if(|settings: Res<PoseLod>| settings.has_held_poses),
            )
            .add_console_command::<PoseCommand, _>(pose_command)
            .add_preview_debug_inputs(DebugSection {
                title: "Avatar pose frequency",
                query: "/avatar_pose_lod",
                fields: &[],
                actions: &[],
                inputs: &[DebugInput {
                    label: "Reduce distant pose updates",
                    field: "enabled",
                    command: "/avatar_pose_lod {value}",
                    kind: DebugInputKind::Toggle,
                }],
            });
    }
}

#[derive(Resource)]
struct PoseLod {
    enabled: bool,
    has_held_poses: bool,
}

impl Default for PoseLod {
    fn default() -> Self {
        Self {
            enabled: true,
            has_held_poses: false,
        }
    }
}

/// Read the distance policy or enable it in preview mode.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/avatar_pose_lod")]
struct PoseCommand {
    #[arg(action = clap::ArgAction::Set)]
    enabled: Option<bool>,
}

fn pose_command(
    mut command: ConsoleCommand<PoseCommand>,
    preview: Res<PreviewMode>,
    mut settings: ResMut<PoseLod>,
) {
    let Some(Ok(request)) = command.take() else {
        return;
    };
    if let Some(enabled) = request.enabled {
        if !preview.is_preview {
            command.reply_failed("pose overrides require preview mode");
            return;
        }
        settings.enabled = enabled;
    }
    command.reply_ok(serde_json::json!({"enabled": settings.enabled}).to_string());
}

#[derive(Component, Default)]
pub(super) struct PoseCadence {
    bones: Vec<Entity>,
    hz: u8,
    phase: f32,
    elapsed: f32,
    // None holds both the animation and the IK already applied to that pose.
    pub(super) delta: Option<f32>,
}

fn frequency(distance: f32, previous: u8) -> u8 {
    use remote_distance::{beyond, MID, NEAR};
    if beyond(distance, 50., previous == 8) {
        8
    } else if beyond(distance, MID, matches!(previous, 8 | 15)) {
        15
    } else if beyond(distance, NEAR, previous != 0) {
        30
    } else {
        0
    }
}

fn collect_bones(
    mut commands: Commands,
    builds: Query<(Entity, &ChildOf), Added<crate::AvatarProcessed>>,
    remotes: Query<(), With<ForeignAvatar>>,
    children: Query<&Children>,
    targets: Query<&AnimationTarget>,
) {
    let armature = AnimationTargetId::from_name(&Name::new("Armature"));
    for (build, parent) in &builds {
        let root = parent.parent();
        if !remotes.contains(root) {
            continue;
        }
        // The armature carries root motion and must follow prop emotes on every frame.
        let bones = crate::pause_hidden::animated_bones(build, root, &children, &targets)
            .into_iter()
            .filter_map(|(bone, target)| (target.id != armature).then_some(bone))
            .collect();
        commands
            .entity(root)
            .try_insert(PoseCadence { bones, ..default() });
    }
}

impl PoseCadence {
    fn tick(&mut self, hz: u8, dt: f32, index: u32) {
        self.elapsed += dt;
        if self.hz != hz {
            // Refresh on crossing a boundary. Spread subsequent samples over the period.
            self.hz = hz;
            self.phase = (index.wrapping_mul(0x9e3779b9) >> 16) as f32 / 65536.;
        } else if hz != 0 {
            self.phase += dt * hz as f32;
            if self.phase < 1. {
                self.delta = None;
                return;
            }
            self.phase = self.phase.fract();
        }
        self.delta = Some(std::mem::take(&mut self.elapsed));
    }
}

fn choose_poses(
    time: Res<Time>,
    mut settings: ResMut<PoseLod>,
    mut avatars: Query<(
        Entity,
        &mut PoseCadence,
        Option<&RemoteDistance>,
        Has<PausedAnimation>,
    )>,
) {
    settings.has_held_poses = false;
    for (entity, mut pose, distance, paused) in &mut avatars {
        // Hidden builds already lack animation targets. Keep head tracking live so the
        // first visible frame does not compensate for the entire hidden body rotation.
        if paused {
            pose.hz = 0;
            pose.delta = Some(time.delta_secs());
            pose.elapsed = 0.;
            continue;
        }
        let hz = distance
            .filter(|_| settings.enabled)
            .map_or(0, |d| frequency(d.0, pose.hz));
        pose.tick(hz, time.delta_secs(), entity.index());
        settings.has_held_poses |= pose.delta.is_none();
    }
}

// Only detach targets owned by this build during Bevy's curve evaluation. The player and
// graph stay available to event dispatch. Explorer avatar clips put events on the player.
fn hold_targets(
    poses: Query<(Entity, &PoseCadence), Without<PausedAnimation>>,
    mut targets: Query<&mut AnimationTarget>,
) {
    for (root, pose) in &poses {
        if pose.delta.is_none() {
            redirect(&pose.bones, &mut targets, root, Entity::PLACEHOLDER);
        }
    }
}

fn restore_targets(
    poses: Query<(Entity, &PoseCadence), Without<PausedAnimation>>,
    mut targets: Query<&mut AnimationTarget>,
) {
    for (root, pose) in &poses {
        if pose.delta.is_none() {
            redirect(&pose.bones, &mut targets, Entity::PLACEHOLDER, root);
        }
    }
}

fn redirect(bones: &[Entity], targets: &mut Query<&mut AnimationTarget>, from: Entity, to: Entity) {
    for &bone in bones {
        if let Ok(mut target) = targets.get_mut(bone) {
            if target.player == from {
                target.bypass_change_detection().player = to;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::{
        animation::{animated_field, AnimationTargetId},
        time::TimeUpdateStrategy,
    };
    use common::structs::PrimaryCamera;
    use std::time::Duration;

    #[test]
    fn staggered_samples_keep_elapsed_time_across_frame_rates() {
        for (distance, hz) in [(9., 0), (10., 30), (25., 15), (50., 8)] {
            assert_eq!(frequency(distance, 0), hz);
            for fps in [20, 60, 144] {
                let mut pose = PoseCadence::default();
                pose.tick(hz, 0., 0);
                let mut count = 0usize;
                let mut elapsed = 0.;
                for _ in 0..fps {
                    pose.tick(hz, 1. / fps as f32, 0);
                    if let Some(dt) = pose.delta {
                        count += 1;
                        elapsed += dt;
                    }
                }
                let expected = if hz == 0 { fps } else { fps.min(hz as usize) };
                assert!(count.abs_diff(expected) <= 1);
                assert!((elapsed + pose.elapsed - 1.).abs() < 1e-5);
            }
        }
    }

    #[test]
    fn a_thousand_remote_players_stagger_updates_and_respect_overrides() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<PoseLod>()
            .add_plugins(remote_distance::RemoteDistancePlugin)
            .add_systems(Update, choose_poses.after(remote_distance::measure));
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_secs_f32(1. / 60.));
        let camera = app
            .world_mut()
            .spawn((PrimaryCamera::default(), GlobalTransform::default()))
            .id();
        let players: Vec<_> = (0..1000)
            .map(|_| {
                app.world_mut()
                    .spawn((
                        ForeignAvatar,
                        GlobalTransform::from_xyz(60., 0., 0.),
                        PoseCadence::default(),
                    ))
                    .id()
            })
            .collect();
        let sampled = |app: &App| {
            players
                .iter()
                .filter(|&&entity| {
                    app.world()
                        .get::<PoseCadence>(entity)
                        .unwrap()
                        .delta
                        .is_some()
                })
                .count()
        };
        app.update();
        assert_eq!(sampled(&app), 1000);
        for _ in 0..60 {
            app.update();
            assert!((125..=142).contains(&sampled(&app)));
        }
        app.world_mut().resource_mut::<PoseLod>().enabled = false;
        app.update();
        assert_eq!(sampled(&app), 1000);
        app.world_mut().resource_mut::<PoseLod>().enabled = true;
        app.update();
        app.world_mut().despawn(camera);
        app.update();
        assert_eq!(sampled(&app), 1000);
    }

    #[derive(Component)]
    struct Fired;

    #[test]
    fn held_pose_keeps_playback_and_events_and_catches_up_on_approach() {
        let mut app = App::new();
        app.init_resource::<PreviewMode>()
            .init_resource::<bevy_console::ConsoleConfiguration>()
            .add_event::<bevy_console::ConsoleCommandEntered>()
            .add_event::<bevy_console::PrintConsoleLine>()
            .add_plugins((
                MinimalPlugins,
                AssetPlugin::default(),
                AnimationPlugin,
                remote_distance::RemoteDistancePlugin,
                PoseLodPlugin,
            ))
            .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
                10,
            )));
        app.update();
        let world = app.world_mut();
        let camera = world
            .spawn((
                PrimaryCamera::default(),
                GlobalTransform::from_xyz(60., 0., 0.),
            ))
            .id();
        let id = AnimationTargetId::from_name(&Name::new("hips"));
        let mut clip = AnimationClip::default();
        clip.add_curve_to_target(
            id,
            AnimatableCurve::new(
                animated_field!(Transform::translation),
                AnimatableKeyframeCurve::new([(0., Vec3::ZERO), (1., Vec3::X)]).unwrap(),
            ),
        );
        for frame in 0..5 {
            clip.add_event_fn(0.005 + frame as f32 * 0.01, |commands, root, _, _| {
                commands.entity(root).insert(Fired);
            });
        }
        let (graph, node) =
            AnimationGraph::from_clip(world.resource_mut::<Assets<AnimationClip>>().add(clip));
        let graph = world.resource_mut::<Assets<AnimationGraph>>().add(graph);
        let mut player = AnimationPlayer::default();
        player.play(node).repeat();
        let root = world
            .spawn((
                ForeignAvatar,
                GlobalTransform::default(),
                player,
                AnimationGraphHandle(graph),
            ))
            .id();
        let bone = world
            .spawn((Transform::default(), AnimationTarget { player: root, id }))
            .id();
        world.entity_mut(root).insert(PoseCadence {
            bones: vec![bone],
            ..default()
        });
        app.update();
        let x = |app: &App| app.world().get::<Transform>(bone).unwrap().translation.x;
        let clock = |app: &App| {
            app.world()
                .get::<AnimationPlayer>(root)
                .unwrap()
                .animation(node)
                .unwrap()
                .seek_time()
        };
        let mut first = x(&app);
        assert!(first > 0.);
        for _ in 0..3 {
            app.world_mut().entity_mut(root).remove::<Fired>();
            app.update();
            if app
                .world()
                .get::<PoseCadence>(root)
                .unwrap()
                .delta
                .is_none()
            {
                break;
            }
            first = x(&app);
        }
        assert!(app
            .world()
            .get::<PoseCadence>(root)
            .unwrap()
            .delta
            .is_none());
        assert_eq!(x(&app), first);
        assert!(clock(&app) > first);
        assert!(app.world().get::<Fired>(root).is_some());
        assert_eq!(
            app.world().get::<AnimationTarget>(bone).unwrap().player,
            root
        );
        app.world_mut()
            .entity_mut(camera)
            .insert(GlobalTransform::default());
        app.update();
        assert!((x(&app) - clock(&app)).abs() < 1e-5);
        assert!(x(&app) > first);
    }

    #[test]
    fn held_build_can_hide_resume_and_rebuild_without_holding_the_armature() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .init_resource::<PoseLod>()
            .register_required_components::<ForeignAvatar, RemoteDistance>()
            .add_systems(
                Update,
                (
                    remote_distance::measure,
                    collect_bones,
                    crate::pause_hidden::pause_hidden_avatar_animation,
                    choose_poses,
                )
                    .chain(),
            );
        let root = app
            .world_mut()
            .spawn((ForeignAvatar, GlobalTransform::from_xyz(60., 0., 0.)))
            .id();
        app.world_mut()
            .spawn((PrimaryCamera::default(), GlobalTransform::default()));
        let build = |app: &mut App| {
            let parent = app
                .world_mut()
                .spawn((
                    crate::AvatarProcessed,
                    InheritedVisibility::VISIBLE,
                    ChildOf(root),
                ))
                .id();
            let mut target = |name: &'static str| {
                app.world_mut()
                    .spawn((
                        ChildOf(parent),
                        AnimationTarget {
                            id: AnimationTargetId::from_name(&Name::new(name)),
                            player: root,
                        },
                    ))
                    .id()
            };
            let _armature = target("Armature");
            (parent, target("hips"))
        };
        let (old, bone) = build(&mut app);
        let pose = |app: &App| app.world().get::<PoseCadence>(root).unwrap().delta;
        app.update();
        assert_eq!(app.world().get::<PoseCadence>(root).unwrap().bones, [bone]);
        app.update();
        assert!(pose(&app).is_none());
        app.world_mut()
            .entity_mut(old)
            .insert(InheritedVisibility::HIDDEN);
        app.update();
        assert!(app.world().get::<AnimationTarget>(bone).is_none());
        assert!(
            pose(&app).is_some(),
            "head yaw keeps tracking on hidden frames"
        );
        assert!(!app.world().resource::<PoseLod>().has_held_poses);
        app.world_mut()
            .entity_mut(old)
            .insert(InheritedVisibility::VISIBLE);
        app.update();
        assert!(pose(&app).is_some());
        assert_eq!(
            app.world().get::<AnimationTarget>(bone).unwrap().player,
            root
        );
        app.update();
        assert!(pose(&app).is_none());
        app.world_mut().despawn(old);
        let (_, next) = build(&mut app);
        app.update();
        assert!(pose(&app).is_some());
        assert_eq!(app.world().get::<PoseCadence>(root).unwrap().bones, [next]);
    }

    #[test]
    fn despawn_during_a_hold_does_not_lose_other_targets() {
        use bevy::ecs::system::RunSystemOnce;
        let mut world = World::new();
        let root = world.spawn_empty().id();
        let mut target = || {
            world
                .spawn(AnimationTarget {
                    id: AnimationTargetId::from_name(&Name::new("hips")),
                    player: root,
                })
                .id()
        };
        let (gone, kept) = (target(), target());
        world.entity_mut(root).insert(PoseCadence {
            bones: vec![gone, kept],
            ..default()
        });
        world.run_system_once(hold_targets).unwrap();
        assert_eq!(
            world.get::<AnimationTarget>(kept).unwrap().player,
            Entity::PLACEHOLDER
        );
        world.despawn(gone);
        world.run_system_once(restore_targets).unwrap();
        assert_eq!(world.get::<AnimationTarget>(kept).unwrap().player, root);
    }
}
