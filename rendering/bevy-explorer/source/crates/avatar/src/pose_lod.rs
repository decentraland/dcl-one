//! Hold distant bone poses between samples. Players, transitions and root events run every frame.
use bevy::{
    animation::{advance_animations, animate_targets, AnimationTarget},
    prelude::*,
};
use bevy_console::ConsoleCommand;
use common::structs::{ForeignAvatar, PreviewMode, PrimaryCamera, PrimaryUser};
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};

use crate::pause_hidden::PausedAnimation;

pub struct PoseLodPlugin;

impl Plugin for PoseLodPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<PoseLod>()
            .init_resource::<HeldTargets>()
            .add_systems(
                PostUpdate,
                choose_poses
                    .before(bevy::app::Animation)
                    .before(crate::head_ik::reset_head_ik_chain),
            )
            .add_systems(
                PostUpdate,
                (
                    hold_targets
                        .after(advance_animations)
                        .before(animate_targets),
                    restore_targets.after(animate_targets),
                )
                    .in_set(bevy::app::Animation),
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
struct PoseLod(bool);

impl Default for PoseLod {
    fn default() -> Self {
        Self(true)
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
    preview: Option<Res<PreviewMode>>,
    mut settings: ResMut<PoseLod>,
) {
    let Some(Ok(request)) = command.take() else {
        return;
    };
    if let Some(enabled) = request.enabled {
        if !preview.is_some_and(|mode| mode.is_preview) {
            command.reply_failed("pose overrides require preview mode");
            return;
        }
        settings.0 = enabled;
    }
    command.reply_ok(serde_json::json!({"enabled": settings.0}).to_string());
}

#[derive(Component, Default)]
pub(super) struct PoseCadence {
    bones: Vec<Entity>,
    hz: u8,
    phase: f32,
    elapsed: f32,
    // None holds both the animation and the IK already applied to that pose.
    pub delta: Option<f32>,
}

fn frequency(distance_squared: f32) -> u8 {
    if distance_squared >= 50. * 50. {
        8
    } else if distance_squared >= 25. * 25. {
        15
    } else if distance_squared >= 10. * 10. {
        30
    } else {
        0
    }
}

impl PoseCadence {
    #[cfg(any(feature = "explorer", test))]
    pub(super) fn new(bones: Vec<Entity>) -> Self {
        Self {
            bones,
            delta: Some(0.),
            ..default()
        }
    }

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
    settings: Res<PoseLod>,
    cameras: Query<&GlobalTransform, With<PrimaryCamera>>,
    #[cfg(feature = "explorer")] layers: Query<&texture_camera::CameraLayers>,
    mut avatars: Query<(
        Entity,
        &mut PoseCadence,
        &GlobalTransform,
        Has<ForeignAvatar>,
        Has<PrimaryUser>,
        Has<PausedAnimation>,
    )>,
) {
    let camera = cameras.single().ok().map(GlobalTransform::translation);
    for (entity, mut pose, root, remote, local, paused) in &mut avatars {
        #[cfg(feature = "explorer")]
        let remote = remote
            && !layers
                .get(entity)
                .is_ok_and(|layers| !layers.0.contains(&0));
        let hz = camera
            .filter(|_| settings.0 && remote && !local && !paused)
            .map_or(0, |eye| frequency(eye.distance_squared(root.translation())));
        pose.tick(hz, time.delta_secs(), entity.index());
    }
}

// Only detach targets owned by this build during Bevy's curve evaluation. The player and
// graph stay available to event dispatch. Explorer avatar clips put events on the player.
#[derive(Resource, Default)]
struct HeldTargets(Vec<(Entity, Entity)>);

fn hold_targets(
    mut held: ResMut<HeldTargets>,
    poses: Query<(Entity, &PoseCadence)>,
    mut targets: Query<&mut AnimationTarget>,
) {
    for (root, pose) in &poses {
        if pose.delta.is_some() {
            continue;
        }
        for &bone in &pose.bones {
            if let Ok(mut target) = targets.get_mut(bone) {
                if target.player == root {
                    held.0.push((bone, root));
                    target.bypass_change_detection().player = Entity::PLACEHOLDER;
                }
            }
        }
    }
}

fn restore_targets(mut held: ResMut<HeldTargets>, mut targets: Query<&mut AnimationTarget>) {
    for (bone, root) in held.0.drain(..) {
        if let Ok(mut target) = targets.get_mut(bone) {
            if target.player == Entity::PLACEHOLDER {
                target.bypass_change_detection().player = root;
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
    use std::time::Duration;

    #[test]
    fn staggered_samples_keep_elapsed_time_across_frame_rates() {
        for (distance, hz) in [(9., 0), (10., 30), (25., 15), (50., 8)] {
            assert_eq!(frequency(distance * distance), hz);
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
            .add_systems(Update, choose_poses);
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
                        PoseCadence::new(vec![]),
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
        app.world_mut().resource_mut::<PoseLod>().0 = false;
        app.update();
        assert_eq!(sampled(&app), 1000);
        app.world_mut().resource_mut::<PoseLod>().0 = true;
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
        app.init_resource::<bevy_console::ConsoleConfiguration>()
            .add_event::<bevy_console::ConsoleCommandEntered>()
            .add_event::<bevy_console::PrintConsoleLine>()
            .add_plugins((
                MinimalPlugins,
                AssetPlugin::default(),
                AnimationPlugin,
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
        clip.add_event_fn(0.015, |commands, root, _, _| {
            commands.entity(root).insert(Fired);
        });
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
        let first = x(&app);
        assert!(first > 0.);
        app.world_mut().get_mut::<PoseCadence>(root).unwrap().phase = 0.;
        app.update();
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
}
