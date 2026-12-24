//! Hold remote bone poses between samples. Players, transitions and root events run every frame.
use crate::remote_ik::RemoteIk;
use bevy::{
    animation::{animate_targets, AnimationTarget, AnimationTargetId},
    prelude::*,
};
use bevy_console::ConsoleCommand;
use common::{
    sets::SceneSets,
    structs::{CameraView, ForeignAvatar, PhotoMode, PreviewMode, PrimaryCamera, PrimaryUser},
};
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};

use crate::pause_hidden::PausedAnimation;

pub(super) struct PoseLodPlugin;

impl Plugin for PoseLodPlugin {
    fn build(&self, app: &mut App) {
        if !app
            .world()
            .get_resource::<PreviewMode>()
            .is_some_and(|preview| preview.is_preview)
        {
            return;
        }
        app.add_preview_console_command::<PoseCommand, _>(pose_command)
            .init_resource::<PoseLod>()
            .add_systems(
                Update,
                (
                    collect_bones
                        .before_ignore_deferred(crate::pause_hidden::pause_hidden_avatar_animation),
                    choose_poses.after(crate::pause_hidden::pause_hidden_avatar_animation),
                )
                    .in_set(SceneSets::PostLoop),
            )
            .add_systems(
                PostUpdate,
                (
                    hold_targets.before(animate_targets),
                    // Pair every redirect with restoration before the final animation
                    // system. Later pose consumers, including IK, must see real owners.
                    restore_targets
                        .after(animate_targets)
                        .before(common::anim_last_system!()),
                )
                    .in_set(bevy::app::Animation)
                    .run_if(|settings: Res<PoseLod>| settings.held != 0),
            )
            .add_preview_debug_inputs(DebugSection {
                title: "Avatar pose frequency",
                query: "/avatar_pose_lod",
                fields: &[("Sampling active", "active"), ("Held poses", "held")],
                actions: &[],
                inputs: &[DebugInput {
                    label: "Reduce crowd pose updates",
                    field: "enabled",
                    command: "/avatar_pose_lod {value}",
                    kind: DebugInputKind::Toggle,
                }],
            });
    }
}

#[derive(Resource, Default, serde::Serialize)]
pub(super) struct PoseLod {
    enabled: bool,
    // The camera guards can suspend an enabled preview for the frame.
    pub(super) active: bool,
    held: usize,
}

/// Read the crowd policy or enable it in preview mode.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/avatar_pose_lod")]
struct PoseCommand {
    #[arg(action = clap::ArgAction::Set)]
    enabled: Option<bool>,
}

fn pose_command(mut command: ConsoleCommand<PoseCommand>, mut settings: ResMut<PoseLod>) {
    let Some(Ok(request)) = command.take() else {
        return;
    };
    if let Some(enabled) = request.enabled {
        settings.enabled = enabled;
    }
    command.reply_ok(serde_json::json!(&*settings).to_string());
}

#[derive(Component)]
pub(super) struct PoseCadence {
    bones: Vec<Entity>,
    band: Band,
    phase: f32,
    elapsed: f32,
    // None holds both the animation and the IK already applied to that pose.
    pub(super) delta: Option<f32>,
}

impl Default for PoseCadence {
    fn default() -> Self {
        // Newly collected targets can reach IK before the first ranking.
        Self {
            bones: Vec::new(),
            band: Band::Full,
            phase: 0.,
            elapsed: 0.,
            delta: Some(0.),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Band {
    #[default]
    Full,
    Near,
    Mid,
    Far,
}

impl Band {
    fn hz(self) -> u8 {
        match self {
            Self::Full => 0,
            Self::Near => 30,
            Self::Mid => 15,
            Self::Far => 8,
        }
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
    #[cfg(test)]
    pub(super) fn held() -> Self {
        Self {
            delta: None,
            ..default()
        }
    }

    fn tick(&mut self, band: Band, dt: f32, index: u32) {
        let hz = band.hz();
        self.elapsed += dt;
        if self.band != band {
            // Refresh on crossing a boundary. Spread subsequent samples over the period.
            self.band = band;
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
    preview: Res<PreviewMode>,
    mut settings: ResMut<PoseLod>,
    primary: Query<&PrimaryCamera>,
    photos: Query<(), With<PhotoMode>>,
    textures: Query<(), With<texture_camera::TextureCamera>>,
    cameras: Query<(&Camera, &ChildOf)>,
    mut avatars: Query<(
        Entity,
        &mut PoseCadence,
        Option<&RemoteIk>,
        Has<crate::head_ik::HeadIkRig>,
        Has<crate::foot_ik::FootIkRig>,
        Has<PausedAnimation>,
        Has<ForeignAvatar>,
        Has<PrimaryUser>,
        Option<&texture_camera::CameraLayers>,
    )>,
) {
    if !preview.is_preview {
        settings.enabled = false;
    }
    // A narrow field of view or a second camera can frame a distant avatar up close.
    // The texture renderer puts its Camera on a child and deactivates it outside the scene.
    settings.active = settings.enabled
        && photos.is_empty()
        && !primary
            .iter()
            .any(|camera| camera.view() == CameraView::Cinematic)
        && (textures.is_empty()
            || !cameras
                .iter()
                .any(|(camera, parent)| camera.is_active && textures.contains(parent.parent())));
    settings.held = 0;
    for (entity, mut pose, rank, head, feet, paused, remote, local, layers) in &mut avatars {
        // Hidden builds have no targets. Let head IK clear its remembered gaze.
        if paused {
            pose.band = Band::Full;
            pose.delta = Some(time.delta_secs());
            pose.elapsed = 0.;
            continue;
        }
        // The last completed IK pass sets the band. A missing rank or a
        // camera override must refresh any held pose immediately.
        let band = rank
            .filter(|_| {
                settings.active
                    && remote
                    && !local
                    && (head || feet)
                    && !crate::foot_ik::is_display_only(layers)
            })
            .and_then(|ik| ik.band)
            .unwrap_or_default();
        pose.tick(band, time.delta_secs(), entity.index());
        settings.held += usize::from(pose.delta.is_none());
    }
}

// The pinned evaluator skips missing players. Redirect only held bones, leaving
// the armature and player events live. Events on held bones are skipped.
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
    use crate::{head_ik::test_rig, remote_ik::IkLimit};
    use bevy::{
        animation::{animated_field, AnimationTargetId},
        time::TimeUpdateStrategy,
    };
    use common::{
        structs::{AppConfig, CameraOverride, CinematicSettings},
        util::InsertOrWarnExt,
    };
    use std::time::Duration;

    #[test]
    fn new_targets_are_not_held_before_the_first_tick() {
        assert_eq!(PoseCadence::default().delta, Some(0.));
    }

    #[test]
    fn staggered_samples_keep_elapsed_time_across_frame_rates() {
        use Band::*;
        for (band, hz) in [(Full, 0), (Near, 30), (Mid, 15), (Far, 8)] {
            assert_eq!(band.hz(), hz);
            for fps in [20, 60, 144] {
                let mut pose = PoseCadence::default();
                pose.tick(band, 0., 0);
                let mut count = 0usize;
                let mut elapsed = 0.;
                for _ in 0..fps {
                    pose.tick(band, 1. / fps as f32, 0);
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

    fn crowd() -> (App, Entity) {
        let mut app = App::new();
        app.init_resource::<Time>()
            .insert_resource(PoseLod {
                enabled: true,
                ..default()
            })
            .insert_resource(PreviewMode {
                is_preview: true,
                ..default()
            })
            .insert_resource(AppConfig {
                max_avatars_unlimited: true,
                ..default()
            })
            .add_plugins(crate::remote_ik::RemoteIkPlugin)
            .add_systems(Update, choose_poses);
        app.world_mut()
            .resource_mut::<Time>()
            .advance_by(Duration::from_secs_f32(1. / 60.));
        let camera = app
            .world_mut()
            .spawn((PrimaryCamera::default(), Transform::default()))
            .id();
        (app, camera)
    }

    #[test]
    fn poses_follow_ik_admission_and_retention_even_beyond_fifty_metres() {
        let (mut app, _) = crowd();
        let spawn = |app: &mut App, z| {
            app.world_mut()
                .spawn((
                    ForeignAvatar,
                    test_rig(),
                    GlobalTransform::from_xyz(0., 0., z),
                    PoseCadence::default(),
                ))
                .id()
        };
        let players: Vec<_> = (1..=100).map(|i| spawn(&mut app, 60. + i as f32)).collect();
        let loading = app
            .world_mut()
            .spawn((
                ForeignAvatar,
                GlobalTransform::from_xyz(0., 0., 300.),
                PoseCadence::default(),
            ))
            .id();
        for _ in 0..12 {
            app.update();
            assert_eq!(app.world().resource::<PoseLod>().held, 0);
        }
        let last = players[99];
        let extra: Vec<_> = (101..=111)
            .map(|i| spawn(&mut app, 60. + i as f32))
            .collect();
        for (z, protected) in [
            (160., true),
            (170.5, true),
            (172., false),
            (170.5, false),
            (160., true),
        ] {
            app.world_mut()
                .entity_mut(last)
                .insert(GlobalTransform::from_xyz(0., 0., z));
            app.update();
            let mut held = 0;
            for _ in 0..12 {
                app.update();
                let tick = |id| app.world().get::<PoseCadence>(id).unwrap().delta;
                assert!(tick(loading).is_some());
                held += usize::from(tick(last).is_none());
            }
            assert_eq!(held == 0, protected);
        }
        for id in extra {
            app.world_mut().despawn(id);
        }
        app.update();
        for _ in 0..12 {
            app.update();
            assert_eq!(app.world().resource::<PoseLod>().held, 0);
        }
    }

    #[test]
    fn preview_ranks_even_when_the_visibility_cap_would_skip_ik_ranking() {
        let (mut app, _) = crowd();
        app.insert_resource(AppConfig::default());
        let id = app
            .world_mut()
            .spawn((
                ForeignAvatar,
                test_rig(),
                GlobalTransform::default(),
                PoseCadence::default(),
            ))
            .id();
        app.update();
        assert_eq!(
            app.world().get::<RemoteIk>(id).unwrap().band,
            Some(Band::Full)
        );
        app.world_mut().resource_mut::<PoseLod>().enabled = false;
        app.update();
        let state = app.world().get::<RemoteIk>(id).unwrap();
        assert!(state.selected);
        assert_eq!(state.band, None);
    }

    #[test]
    fn packed_crowd_uses_the_lowered_limit_and_retains_each_band() {
        let (mut app, _) = crowd();
        app.insert_resource(IkLimit(10));
        app.world_mut()
            .resource_mut::<AppConfig>()
            .max_avatars_unlimited = false;
        let at = |rank: f32| GlobalTransform::from_xyz(rank / 100., 0., 0.);
        let players: Vec<_> = (1..=240)
            .map(|i| {
                app.world_mut()
                    .spawn((
                        ForeignAvatar,
                        test_rig(),
                        at(i as f32),
                        PoseCadence::default(),
                    ))
                    .id()
            })
            .collect();
        app.update();
        app.update();
        let band = |app: &App, id| app.world().get::<PoseCadence>(id).unwrap().band;
        for (cut, faster, slower) in [
            (10_usize, Band::Full, Band::Near),
            (110, Band::Near, Band::Mid),
            (210, Band::Mid, Band::Far),
        ] {
            let id = players[cut - 1];
            assert_eq!(band(&app, id), faster);
            assert_eq!(band(&app, players[cut]), slower);
            let exit = (cut + cut.div_ceil(10)) as f32;
            for (position, expected) in [
                (exit + 0.5, faster),
                (exit + 1.5, slower),
                (exit + 0.5, slower),
                (cut as f32, faster),
            ] {
                app.world_mut().entity_mut(id).insert(at(position));
                app.update();
                app.update();
                assert_eq!(band(&app, id), expected);
            }
        }
    }

    #[test]
    fn a_thousand_remote_players_stagger_updates_and_respect_overrides() {
        let (mut app, camera) = crowd();
        let players: Vec<_> = (0..1000)
            .map(|_| {
                app.world_mut()
                    .spawn((
                        ForeignAvatar,
                        test_rig(),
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
        app.update();
        assert_eq!(sampled(&app), 1000);
        for _ in 0..60 {
            app.update();
            let count = sampled(&app);
            // 100 full, 50 near, 25 mid and roughly 8/60 of the remaining 700.
            assert!((258..=278).contains(&count));
            assert_eq!(
                serde_json::json!(app.world().resource::<PoseLod>()),
                serde_json::json!({"enabled":true,"active":true,"held":1000-count})
            );
        }
        app.world_mut().resource_mut::<PoseLod>().enabled = false;
        app.update();
        assert_eq!(sampled(&app), 1000);
        app.world_mut().resource_mut::<PoseLod>().enabled = true;
        app.update();
        app.world_mut().despawn(camera);
        app.update();
        app.update();
        assert_eq!(sampled(&app), 1000);
    }

    #[derive(Component)]
    struct Fired;

    struct HeldScene {
        app: App,
        root: Entity,
        camera: Entity,
        bone: Entity,
        node: AnimationNodeIndex,
        next: AnimationNodeIndex,
    }

    fn held_scene() -> HeldScene {
        let mut app = App::new();
        app.insert_resource(PreviewMode {
            is_preview: true,
            ..default()
        })
        .insert_resource(AppConfig {
            max_avatars_unlimited: true,
            ..default()
        })
        .insert_resource(IkLimit(1))
        .init_resource::<bevy_console::ConsoleConfiguration>()
        .init_resource::<scene_runner::initialize_scene::ScenePointers>()
        .init_resource::<scene_runner::initialize_scene::LiveScenes>()
        .init_resource::<scene_runner::initialize_scene::PortableScenes>()
        .add_event::<bevy_console::ConsoleCommandEntered>()
        .add_event::<bevy_console::PrintConsoleLine>()
        .add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            AnimationPlugin,
            crate::remote_ik::RemoteIkPlugin,
            PoseLodPlugin,
            crate::head_ik::HeadIkPlugin,
            crate::point_at_ik::PointAtIkPlugin,
            crate::foot_ik::FootIkPlugin,
        ))
        .configure_sets(
            PostUpdate,
            common::sets::PostUpdateSets::InverseKinematics.after(bevy::app::Animation),
        )
        .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
            10,
        )));
        app.update();
        assert!(!app.world().resource::<PoseLod>().enabled);
        app.world_mut().resource_mut::<PoseLod>().enabled = true;
        let world = app.world_mut();
        let camera = world
            .spawn((PrimaryCamera::default(), Transform::from_xyz(60., 0., 0.)))
            .id();
        // Keep the animated root outside the protected slot.
        world.spawn((
            ForeignAvatar,
            test_rig(),
            GlobalTransform::from_xyz(59., 0., 0.),
        ));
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
                commands.entity(root).insert_or_warn(Fired);
            });
        }
        let (mut graph, node) =
            AnimationGraph::from_clip(world.resource_mut::<Assets<AnimationClip>>().add(clip));
        let mut other = AnimationClip::default();
        other.add_curve_to_target(
            id,
            AnimatableCurve::new(
                animated_field!(Transform::translation),
                AnimatableKeyframeCurve::new([(0., Vec3::Y), (1., Vec3::Y * 2.)]).unwrap(),
            ),
        );
        let next = graph.add_clip(
            world.resource_mut::<Assets<AnimationClip>>().add(other),
            1.,
            graph.root,
        );
        let graph = world.resource_mut::<Assets<AnimationGraph>>().add(graph);
        let mut player = AnimationPlayer::default();
        let mut transitions = AnimationTransitions::new();
        transitions.play(&mut player, node, Duration::ZERO).repeat();
        let root = world
            .spawn((
                ForeignAvatar,
                test_rig(),
                GlobalTransform::default(),
                player,
                transitions,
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
        HeldScene {
            app,
            root,
            camera,
            bone,
            node,
            next,
        }
    }

    #[test]
    fn held_pose_keeps_playback_and_events_and_catches_up_on_approach() {
        let HeldScene {
            mut app,
            root,
            camera,
            bone,
            node,
            ..
        } = held_scene();
        let first = app.world().get::<Transform>(bone).unwrap().translation.x;
        app.world_mut()
            .entity_mut(camera)
            .insert(Transform::default());
        app.update();
        app.update();
        let x = app.world().get::<Transform>(bone).unwrap().translation.x;
        let clock = app
            .world()
            .get::<AnimationPlayer>(root)
            .unwrap()
            .animation(node)
            .unwrap()
            .seek_time();
        assert!((x - clock).abs() < 1e-5);
        assert!(x > first);
    }

    fn assert_refreshed(mut scene: HeldScene) {
        let HeldScene {
            ref mut app,
            root,
            bone,
            ..
        } = scene;
        let before = app.world().get::<Transform>(bone).unwrap().translation.x;
        let elapsed = app.world().get::<PoseCadence>(root).unwrap().elapsed;
        assert!(elapsed > 0.);
        app.update();
        assert_eq!(
            app.world().get::<AnimationTarget>(bone).unwrap().player,
            root
        );
        assert!(app.world().get::<Transform>(bone).unwrap().translation.x > before);
        let pose = app.world().get::<PoseCadence>(root).unwrap();
        assert!((pose.delta.unwrap() - (elapsed + 0.01)).abs() < 1e-5);
        assert_eq!(pose.elapsed, 0.);
        assert_eq!(app.world().resource::<PoseLod>().held, 0);
    }

    #[test]
    fn returning_to_the_ik_selection_flushes_held_time() {
        let mut scene = held_scene();
        scene.app.world_mut().resource_mut::<IkLimit>().0 = 0;
        // IK admission completes in PostUpdate, after animation.
        scene.app.update();
        assert_refreshed(scene);
    }

    #[test]
    fn cinematic_zoom_refreshes_a_held_pose() {
        let mut scene = held_scene();
        let mut camera = scene
            .app
            .world_mut()
            .get_mut::<PrimaryCamera>(scene.camera)
            .unwrap();
        camera.scene_override = Some(CameraOverride::Cinematic(CinematicSettings {
            origin: scene.camera,
            allow_manual_rotation: false,
            yaw_range: None,
            pitch_range: None,
            roll_range: None,
            look_at_entity: None,
            transition: None,
            fov: 10_f32.to_radians(),
        }));
        assert_refreshed(scene);
    }

    #[test]
    fn photo_mode_refreshes_a_held_pose() {
        let mut scene = held_scene();
        scene
            .app
            .world_mut()
            .entity_mut(scene.camera)
            .insert(PhotoMode);
        assert_refreshed(scene);
    }

    fn texture_camera(scene: &mut HeldScene, is_active: bool) {
        let world = scene.app.world_mut();
        let parent = world.spawn(texture_camera::TextureCamera(default())).id();
        world.spawn((
            Camera {
                is_active,
                ..default()
            },
            ChildOf(parent),
        ));
    }

    #[test]
    fn active_texture_camera_refreshes_a_held_pose() {
        let mut scene = held_scene();
        texture_camera(&mut scene, true);
        assert_refreshed(scene);
    }

    #[test]
    fn inactive_texture_camera_keeps_sampling_enabled() {
        let mut scene = held_scene();
        texture_camera(&mut scene, false);
        scene.app.update();
        assert!(scene.app.world().resource::<PoseLod>().active);
    }

    #[test]
    fn leaving_preview_during_hold_restores_full_rate() {
        let mut scene = held_scene();
        scene
            .app
            .world_mut()
            .resource_mut::<PreviewMode>()
            .is_preview = false;
        assert_refreshed(scene);
    }

    #[test]
    fn disabling_during_hold_refreshes_on_next_frame() {
        let mut scene = held_scene();
        scene.app.world_mut().resource_mut::<PoseLod>().enabled = false;
        assert_refreshed(scene);
    }

    #[test]
    fn local_and_display_only_avatars_resume_full_rate() {
        let mut local = held_scene();
        local
            .app
            .world_mut()
            .entity_mut(local.root)
            .insert(PrimaryUser::default());
        assert_refreshed(local);

        let mut display = held_scene();
        display
            .app
            .world_mut()
            .entity_mut(display.root)
            .insert(texture_camera::CameraLayers(vec![1]));
        assert_refreshed(display);
    }

    #[test]
    fn removing_remote_marker_during_hold_refreshes_on_next_frame() {
        let mut scene = held_scene();
        scene
            .app
            .world_mut()
            .entity_mut(scene.root)
            .remove::<ForeignAvatar>();
        assert_refreshed(scene);
    }

    #[test]
    fn transition_started_during_hold_reaches_the_next_pose() {
        let HeldScene {
            mut app,
            root,
            bone,
            next,
            ..
        } = held_scene();
        let world = app.world_mut();
        let (mut player, mut transitions) = world
            .query::<(&mut AnimationPlayer, &mut AnimationTransitions)>()
            .get_mut(world, root)
            .unwrap();
        transitions
            .play(&mut player, next, Duration::from_millis(200))
            .repeat();
        for _ in 0..14 {
            app.update();
            assert_eq!(
                app.world().get::<AnimationTarget>(bone).unwrap().player,
                root
            );
            if app
                .world()
                .get::<PoseCadence>(root)
                .unwrap()
                .delta
                .is_some()
            {
                break;
            }
        }
        assert!(app.world().get::<Transform>(bone).unwrap().translation.y > 0.);
    }

    #[test]
    fn held_build_can_hide_resume_and_rebuild_without_holding_the_armature() {
        let mut app = App::new();
        app.init_resource::<Time>()
            .insert_resource(PoseLod {
                enabled: true,
                ..default()
            })
            .insert_resource(PreviewMode {
                is_preview: true,
                ..default()
            })
            .add_systems(
                Update,
                (
                    collect_bones,
                    crate::pause_hidden::pause_hidden_avatar_animation,
                    choose_poses,
                )
                    .chain(),
            );
        let root = app
            .world_mut()
            .spawn((
                ForeignAvatar,
                test_rig(),
                RemoteIk {
                    selected: false,
                    band: Some(Band::Far),
                },
            ))
            .id();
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
        assert!(pose(&app).is_some(), "hidden gaze must be reset");
        assert_eq!(app.world().resource::<PoseLod>().held, 0);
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
            ..PoseCadence::held()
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
