use std::time::Duration;

use bevy::{
    animation::{animated_field, AnimationPlugin, AnimationTarget, AnimationTargetId},
    scene::{ScenePlugin, SceneSpawner},
    time::TimeUpdateStrategy,
};
use console::ConsolePlugin;
use dcl_component::{ComponentNameRegistry, DclReader, SceneEntityId};
use dcl_types::{interface::CrdtStore, SceneId};
use prost::Message;

use super::*;
use crate::{
    update_world::{
        gltf_container::{GltfProcessed, RendererNodeLink},
        mesh_collider::{ColliderType, CtCollider, MeshCollider},
        trigger_area::CtTrigger,
        CrdtExtractors, CrdtStateComponent, TrackComponents,
    },
    ContainerEntity, DeletedSceneEntities, RendererSceneContext, SceneLoopSchedule,
};

/// The timestamp of the Animator in the scene's store.
fn stored_timestamp(app: &App, root: Entity, id: SceneEntityId) -> u32 {
    let context = app.world().get::<RendererSceneContext>(root).unwrap();
    context
        .crdt_store
        .lww
        .get(&SceneComponentId::ANIMATOR)
        .and_then(|state| state.last_write.get(&id))
        .map_or(0, |entry| entry.timestamp.0)
}

/// The scene's next tick starts: it reads what the engine wrote for it, as
/// `send_scene_updates` hands it over.
fn scene_reads(app: &mut App, root: Entity) {
    app.world_mut()
        .get_mut::<RendererSceneContext>(root)
        .unwrap()
        .crdt_store
        .take_updates();
}

/// A write by a scene that has read everything the engine wrote for it.
fn send_animator(app: &mut App, root: Entity, id: SceneEntityId, message: Option<&PbAnimator>) {
    scene_reads(app, root);
    let timestamp = stored_timestamp(app, root, id) + 1;
    send_animator_at(app, root, id, message, timestamp);
}

/// A write by a scene whose tick started before the engine's last write to it.
fn send_stale_animator(
    app: &mut App,
    root: Entity,
    id: SceneEntityId,
    message: Option<&PbAnimator>,
) {
    let timestamp = stored_timestamp(app, root, id);
    send_animator_at(app, root, id, message, timestamp);
}

/// A scene's reply as `receive_scene_updates` takes it: the write's timestamp reaches the
/// scene's store, then the write is applied.
fn send_animator_at(
    app: &mut App,
    root: Entity,
    id: SceneEntityId,
    message: Option<&PbAnimator>,
    timestamp: u32,
) {
    let bytes = message.map(Message::encode_to_vec);
    let mut store = CrdtStore::default();
    store.try_update(
        SceneComponentId::ANIMATOR,
        CrdtType::LWW_ANY,
        id,
        SceneCrdtTimestamp(timestamp),
        bytes.as_deref().map(DclReader::new).as_mut(),
    );
    app.world_mut()
        .get_mut::<RendererSceneContext>(root)
        .unwrap()
        .crdt_store
        .sync_lww_timestamps_from(&store);
    let updates = store.lww.remove(&SceneComponentId::ANIMATOR).unwrap();
    app.world_mut()
        .entity_mut(root)
        .insert(CrdtStateComponent::<_, PbAnimator>::new(updates));
    app.world_mut()
        .resource_scope(|world, mut scene_loop: Mut<SceneLoopSchedule>| {
            scene_loop.schedule.run(world);
        });
}

fn scene_fixture() -> (App, Entity, SceneEntityId, Entity) {
    scene_fixture_on(App::new())
}

fn scene_fixture_on(mut app: App) -> (App, Entity, SceneEntityId, Entity) {
    app.add_plugins((
        MinimalPlugins,
        AssetPlugin::default(),
        ScenePlugin,
        AnimationPlugin,
        ConsolePlugin {
            add_bevy_console: false,
        },
    ))
    .init_resource::<CrdtExtractors>()
    .init_resource::<ComponentNameRegistry>()
    .init_resource::<TrackComponents>()
    .init_resource::<SceneLoopSchedule>()
    .add_plugins(AnimatorPlugin)
    .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
        100,
    )));

    let root = app.world_mut().spawn_empty().id();
    let id = SceneEntityId::new(512, 0);
    let container = app
        .world_mut()
        .spawn(SceneEntity {
            root,
            scene_id: SceneId(root),
            id,
        })
        .id();
    let mut context = RendererSceneContext::new(
        SceneId(root),
        "scene".into(),
        String::new(),
        false,
        0,
        String::new(),
        IVec2::ZERO,
        Default::default(),
        vec![],
        Default::default(),
        vec![],
        root,
        0.0,
        false,
        "",
        false,
        false,
    );
    context.associate_bevy_entity(id, container);
    app.world_mut()
        .entity_mut(root)
        .insert((context, DeletedSceneEntities::default()));
    (app, root, id, container)
}

fn load_model(app: &mut App, container: Entity) -> Entity {
    load_model_of::<1>(app, container)[0]
}

/// A model of `NODES` nodes, the first of which is its one bone.
fn load_model_of<const NODES: usize>(app: &mut App, container: Entity) -> [Entity; NODES] {
    let mut world = World::new();
    world.spawn_batch([(); NODES]);
    let model = app
        .world_mut()
        .resource_mut::<Assets<Scene>>()
        .add(Scene::new(world));
    let instance = app
        .world_mut()
        .resource_mut::<SceneSpawner>()
        .spawn_as_child(model, container);
    app.update();
    let nodes: Vec<_> = app
        .world()
        .resource::<SceneSpawner>()
        .iter_instance_entities(instance)
        .collect();
    let nodes: [Entity; NODES] = nodes.try_into().unwrap();
    let owner = app.world().get::<SceneEntity>(container).unwrap();
    let owner = ContainerEntity {
        container,
        root: owner.root,
        container_id: owner.id,
    };
    for node in nodes {
        app.world_mut().entity_mut(node).insert(owner);
    }
    let target = AnimationTargetId::from_name(&Name::new("Bone"));
    app.world_mut().entity_mut(nodes[0]).insert((
        Transform::default(),
        AnimationTarget {
            id: target,
            player: container,
        },
    ));

    // The default and controlled clips drive different properties of the same bone.
    let curve = UnevenSampleAutoCurve::new([(0.0, Vec3::ONE), (1.0, Vec3::splat(2.0))]).unwrap();
    let mut first = AnimationClip::default();
    first.add_curve_to_target(
        target,
        AnimatableCurve::new(animated_field!(Transform::translation), curve.clone()),
    );
    let mut swim = AnimationClip::default();
    swim.add_curve_to_target(
        target,
        AnimatableCurve::new(animated_field!(Transform::scale), curve),
    );
    let mut assets = app.world_mut().resource_mut::<Assets<AnimationClip>>();
    let first = assets.add(first);
    let swim = assets.add(swim);
    let mut graph = AnimationGraph::new();
    let default = graph.add_clip(first.clone(), 1.0, graph.root);
    let bite = graph.add_clip(first, 1.0, graph.root);
    let swim = graph.add_clip(swim, 1.0, graph.root);
    let graph = app
        .world_mut()
        .resource_mut::<Assets<AnimationGraph>>()
        .add(graph);
    app.world_mut().entity_mut(container).insert((
        GltfReady(instance),
        GltfProcessed {
            instance_id: Some(instance),
            ..Default::default()
        },
        Clips {
            default: Some(default),
            named: HashMap::from_iter([
                ("first".to_owned(), (default, 1.0)),
                ("swim".to_owned(), (swim, 1.0)),
                ("bite".to_owned(), (bite, 1.0)),
            ]),
        },
        AnimationGraphHandle(graph),
        AnimationPlayer::default(),
    ));
    nodes
}

fn playing(clip: &str) -> PbAnimationState {
    PbAnimationState {
        clip: clip.into(),
        playing: Some(true),
        ..Default::default()
    }
}

fn swim_animator() -> PbAnimator {
    PbAnimator {
        states: vec![playing("swim")],
    }
}

fn swim_once() -> PbAnimator {
    PbAnimator {
        states: vec![PbAnimationState {
            r#loop: Some(false),
            ..playing("swim")
        }],
    }
}

/// What the engine has written for the scene to read: its timestamp, and the Animator or its
/// removal.
fn pending(app: &App, root: Entity, id: SceneEntityId) -> Option<(u32, Option<PbAnimator>)> {
    let context = app.world().get::<RendererSceneContext>(root).unwrap();
    let state = context.crdt_store.lww.get(&SceneComponentId::ANIMATOR)?;
    if !state.updates.contains(&id) {
        return None;
    }
    let entry = state.last_write.get(&id)?;
    Some((
        entry.timestamp.0,
        entry
            .is_some
            .then(|| PbAnimator::decode(entry.data.as_slice()).unwrap()),
    ))
}

/// The Animator the scene has been sent, with its timestamp.
fn reported(app: &App, root: Entity, id: SceneEntityId) -> Option<(u32, PbAnimator)> {
    let (timestamp, animator) = pending(app, root, id)?;
    Some((timestamp, animator?))
}

/// Plays swim once to its end and returns the report's timestamp.
fn play_swim_to_its_end(app: &mut App, root: Entity, id: SceneEntityId) -> u32 {
    send_animator(app, root, id, Some(&swim_once()));
    // the clip lasts a second and each update advances 100 ms
    for _ in 0..13 {
        app.update();
    }
    let (timestamp, animator) = reported(app, root, id).expect("the end was not reported");
    assert_eq!(animator.states[0].playing, Some(false));
    timestamp
}

fn scale(app: &App, bone: Entity) -> f32 {
    app.world().get::<Transform>(bone).unwrap().scale.x
}

#[test]
fn sdk_animator_before_model_load_samples_the_default_pose_and_plays_swim() {
    let (mut app, root, id, container) = scene_fixture();
    send_animator(&mut app, root, id, Some(&swim_animator()));
    app.update();

    let bone = load_model(&mut app, container);
    assert_eq!(
        app.world().get::<Transform>(bone).unwrap().translation,
        Vec3::ZERO
    );
    app.update();
    let first = *app.world().get::<Transform>(bone).unwrap();
    assert_eq!(first.translation, Vec3::ONE);
    assert!(first.scale.x > 1.0);

    app.update();
    let next = app.world().get::<Transform>(bone).unwrap();
    assert_eq!(next.translation, Vec3::ONE);
    assert!(next.scale.x > first.scale.x);
}

#[test]
fn sdk_animator_controls_the_visible_model_during_a_source_swap() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();
    assert!(app.world().get::<Transform>(bone).unwrap().translation.x > 1.0);

    // The visible instance stays ready while the replacement source is loading.
    app.world_mut()
        .entity_mut(container)
        .remove::<GltfProcessed>();
    send_animator(&mut app, root, id, Some(&swim_animator()));
    app.update();
    let swimming = *app.world().get::<Transform>(bone).unwrap();
    assert_eq!(swimming.translation, Vec3::ONE);
    assert!(swimming.scale.x > 1.0);

    let mut both = swim_animator();
    both.states.push(playing("bite"));
    send_animator(&mut app, root, id, Some(&both));
    app.update();
    let moving = *app.world().get::<Transform>(bone).unwrap();
    assert!(moving.translation.x > 1.0);
    assert!(moving.scale.x > swimming.scale.x);

    send_animator(&mut app, root, id, None);
    app.update();
    assert!(app
        .world()
        .get::<AnimationPlayer>(container)
        .unwrap()
        .playing_animations()
        .next()
        .is_none());
    let stopped = app.world().get::<Transform>(bone).unwrap();
    assert_eq!(stopped.translation, Vec3::ONE);
    assert_eq!(stopped.scale, moving.scale);

    // Keep the SDK Animator attached as the new instance takes over.
    send_animator(&mut app, root, id, Some(&swim_animator()));
    app.update();
    let replacement_bone = load_model(&mut app, container);
    app.update();
    let first = *app.world().get::<Transform>(replacement_bone).unwrap();
    assert_eq!(first.translation, Vec3::ONE);
    assert!(first.scale.x > 1.0);
    app.update();
    assert!(
        app.world()
            .get::<Transform>(replacement_bone)
            .unwrap()
            .scale
            .x
            > first.scale.x
    );
}

#[test]
fn sdk_animator_transitions_sample_the_default_pose_and_release_playback() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();
    assert!(app.world().get::<Transform>(bone).unwrap().translation.x > 1.0);

    let control = swim_animator();
    send_animator(&mut app, root, id, Some(&control));
    app.update();
    let first_swim = *app.world().get::<Transform>(bone).unwrap();
    assert_eq!(
        first_swim.translation,
        Vec3::ONE,
        "attachment must reset the default clip's channels"
    );
    assert!(first_swim.scale.x > 1.0);

    send_animator(&mut app, root, id, Some(&control));
    app.update();
    let last_swim = *app.world().get::<Transform>(bone).unwrap();
    assert!(
        last_swim.scale.x > first_swim.scale.x,
        "an ordinary SDK update must preserve the clip clock"
    );

    // Make both properties move so deletion must rewind the bite and hold the swim.
    let mut both = control.clone();
    both.states.push(playing("bite"));
    send_animator(&mut app, root, id, Some(&both));
    app.update();
    let before_removal = *app.world().get::<Transform>(bone).unwrap();
    assert!(before_removal.translation.x > 1.0);
    send_animator(&mut app, root, id, None);
    for _ in 0..3 {
        app.update();
        assert_eq!(
            app.world()
                .get::<AnimationPlayer>(container)
                .unwrap()
                .playing_animations()
                .count(),
            0
        );
        let stopped = app.world().get::<Transform>(bone).unwrap();
        assert_eq!(stopped.translation, Vec3::ONE);
        assert_eq!(stopped.scale, before_removal.scale);
    }

    send_animator(&mut app, root, id, Some(&control));
    app.update();
    assert_eq!(*app.world().get::<Transform>(bone).unwrap(), first_swim);

    // A model-ready notification in the removal update must also leave playback stopped.
    app.world_mut()
        .get_mut::<GltfReady>(container)
        .unwrap()
        .set_changed();
    send_animator(&mut app, root, id, None);
    app.update();
    assert!(app
        .world()
        .get::<AnimationPlayer>(container)
        .unwrap()
        .playing_animations()
        .next()
        .is_none());
}

#[test]
fn a_state_plays_only_when_the_scene_sets_playing() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();

    let unset = PbAnimator {
        states: vec![PbAnimationState {
            clip: "swim".into(),
            ..Default::default()
        }],
    };
    send_animator(&mut app, root, id, Some(&unset));
    for _ in 0..3 {
        app.update();
        let held = app.world().get::<Transform>(bone).unwrap();
        assert_eq!(
            held.translation,
            Vec3::ONE,
            "the first clip no longer plays"
        );
        assert_eq!(held.scale, Vec3::ONE, "an unset `playing` must not play");
    }
}

#[test]
fn a_clip_played_once_tells_the_scene_when_it_ends() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();

    send_animator(&mut app, root, id, Some(&swim_once()));
    app.update();
    assert!(scale(&app, bone) > 1.0);
    assert!(reported(&app, root, id).is_none());

    // the clip lasts a second and each update advances 100 ms
    for _ in 0..12 {
        app.update();
    }
    let (timestamp, animator) = reported(&app, root, id).expect("the end was not reported");
    assert_eq!(animator.states.len(), 1);
    assert_eq!(animator.states[0].clip, "swim");
    assert_eq!(animator.states[0].playing, Some(false));
    assert_eq!(animator.states[0].r#loop, Some(false));
    assert_eq!(app.world().resource::<FinishReports>().0, 1);

    // told once, and the model holds the pose the clip ended on
    for _ in 0..3 {
        app.update();
        assert_eq!(reported(&app, root, id).unwrap().0, timestamp);
        assert!((scale(&app, bone) - 2.0).abs() < 1e-4);
    }

    // The scene now holds `playing: false` for the clip, so a write about another clip does
    // not play it again.
    let mut stopped = swim_once();
    stopped.states[0].playing = Some(false);
    stopped.states.push(playing("bite"));
    send_animator(&mut app, root, id, Some(&stopped));
    app.update();
    app.update();
    assert!((scale(&app, bone) - 2.0).abs() < 1e-4);

    // playing it again starts from the first frame, without shouldReset
    send_animator(&mut app, root, id, Some(&swim_once()));
    app.update();
    let replayed = scale(&app, bone);
    assert!(replayed > 1.0 && replayed < 1.5, "replayed at {replayed}");
    assert_eq!(app.world().resource::<FinishReports>().0, 1);
    assert!(app.world().get::<ReportedClips>(container).is_none());
}

#[test]
fn only_a_clip_that_ends_by_itself_is_reported() {
    let (mut app, root, id, container) = scene_fixture();
    load_model(&mut app, container);
    app.update();

    // a looping clip never ends
    send_animator(&mut app, root, id, Some(&swim_animator()));
    for _ in 0..15 {
        app.update();
    }
    assert!(reported(&app, root, id).is_none());

    // a clip its scene stops has not ended
    send_animator(&mut app, root, id, Some(&swim_once()));
    app.update();
    app.update();
    let mut stopped = swim_once();
    stopped.states[0].playing = Some(false);
    send_animator(&mut app, root, id, Some(&stopped));
    for _ in 0..15 {
        app.update();
    }
    assert!(reported(&app, root, id).is_none());
    assert_eq!(app.world().resource::<FinishReports>().0, 0);
}

#[test]
fn should_reset_rewinds_a_stopped_clip_and_restarts_a_playing_one() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();

    send_animator(&mut app, root, id, Some(&swim_animator()));
    app.update();
    app.update();
    let paused_at = scale(&app, bone);

    // stopped without shouldReset, as `Animator.stopAllAnimations(entity, false)` writes it:
    // the clip keeps its position and the next play goes on from there
    let mut stopped = swim_animator();
    stopped.states[0].playing = Some(false);
    send_animator(&mut app, root, id, Some(&stopped));
    app.update();
    assert_eq!(scale(&app, bone), paused_at);
    send_animator(&mut app, root, id, Some(&swim_animator()));
    app.update();
    let resumed = scale(&app, bone);
    assert!(
        resumed > paused_at,
        "a clip stopped without shouldReset must resume: {resumed} after {paused_at}"
    );

    // stopped with shouldReset, as `Animator.stopAllAnimations(entity)` writes it and as
    // `Animator.playSingleAnimation` writes every other state: the next play starts from the
    // first frame
    stopped.states[0].should_reset = Some(true);
    send_animator(&mut app, root, id, Some(&stopped));
    app.update();
    send_animator(&mut app, root, id, Some(&swim_animator()));
    app.update();
    let rewound = scale(&app, bone);
    assert!(
        rewound < paused_at,
        "a clip stopped with shouldReset must start over: {rewound}, paused at {paused_at}"
    );

    // a playing state with shouldReset restarts on the write
    app.update();
    app.update();
    let mut restart = swim_animator();
    restart.states[0].should_reset = Some(true);
    send_animator(&mut app, root, id, Some(&restart));
    app.update();
    assert!(
        scale(&app, bone) < paused_at,
        "shouldReset must restart a playing clip"
    );
}

#[test]
fn a_write_made_before_the_scene_read_the_report_does_not_replay_the_clip() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();
    let report = play_swim_to_its_end(&mut app, root, id);

    // the scene's tick was running when the clip ended: it plays another clip and still
    // holds swim as playing
    let mut crossing = swim_once();
    crossing.states.push(playing("bite"));
    send_stale_animator(&mut app, root, id, Some(&crossing));
    for _ in 0..3 {
        app.update();
        assert!((scale(&app, bone) - 2.0).abs() < 1e-4, "swim played again");
    }
    assert!(
        app.world().get::<Transform>(bone).unwrap().translation.x > 1.0,
        "the write's other change must apply"
    );
    assert_eq!(app.world().resource::<FinishReports>().0, 1);

    // the scene's next tick starts from the settled Animator, which passes its own write
    let (timestamp, animator) = reported(&app, root, id).unwrap();
    assert!(timestamp > report);
    assert_eq!(animator.states[0].clip, "swim");
    assert_eq!(animator.states[0].playing, Some(false));
    assert_eq!(animator.states[1].clip, "bite");
    assert_eq!(animator.states[1].playing, Some(true));
}

#[test]
fn a_clip_that_ends_in_the_frame_of_a_scene_write_is_reported_in_that_frame() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();

    // a scene that writes its Animator every tick
    let mut frames = 0;
    while reported(&app, root, id).is_none() {
        send_animator(&mut app, root, id, Some(&swim_once()));
        app.update();
        frames += 1;
        assert!(frames < 15, "the end was never reported");
    }
    assert!((scale(&app, bone) - 2.0).abs() < 1e-4);
    assert_eq!(app.world().resource::<FinishReports>().0, 1);

    // its next write was made before it read the report
    send_stale_animator(&mut app, root, id, Some(&swim_once()));
    app.update();
    assert!((scale(&app, bone) - 2.0).abs() < 1e-4, "swim played again");
    assert_eq!(app.world().resource::<FinishReports>().0, 1);
}

#[test]
fn a_removal_made_before_the_scene_read_the_report_is_sent_again() {
    let (mut app, root, id, container) = scene_fixture();
    load_model(&mut app, container);
    app.update();
    let report = play_swim_to_its_end(&mut app, root, id);

    send_stale_animator(&mut app, root, id, None);
    app.update();
    let (timestamp, animator) = pending(&app, root, id).unwrap();
    assert!(timestamp > report);
    assert!(
        animator.is_none(),
        "the report would give the scene its Animator back"
    );
    assert!(app.world().get::<ReportedClips>(container).is_none());
    assert!(app.world().get::<PlaysOnce>(container).is_none());
}

#[test]
fn a_removal_made_after_the_scene_read_the_report_is_not_answered() {
    let (mut app, root, id, container) = scene_fixture();
    load_model(&mut app, container);
    app.update();
    let report = play_swim_to_its_end(&mut app, root, id);

    send_animator(&mut app, root, id, None);
    app.update();
    assert!(pending(&app, root, id).is_none());
    assert_eq!(stored_timestamp(&app, root, id), report + 1);
    assert!(app.world().get::<ReportedClips>(container).is_none());
}

#[test]
fn a_model_replaced_after_the_report_does_not_play_the_ended_clip() {
    let (mut app, root, id, container) = scene_fixture();
    load_model(&mut app, container);
    app.update();
    play_swim_to_its_end(&mut app, root, id);

    let replacement = load_model(&mut app, container);
    for _ in 0..3 {
        app.update();
        assert_eq!(scale(&app, replacement), 1.0);
    }
    assert_eq!(app.world().resource::<FinishReports>().0, 1);
}

#[test]
fn a_model_is_watched_only_while_it_plays_a_clip_once() {
    let (mut app, root, id, container) = scene_fixture();
    load_model(&mut app, container);
    app.update();
    let watched = |app: &App| app.world().get::<PlaysOnce>(container).is_some();
    assert!(!watched(&app), "no Animator");

    send_animator(&mut app, root, id, Some(&swim_animator()));
    app.update();
    assert!(!watched(&app), "a looping clip");

    send_animator(&mut app, root, id, Some(&swim_once()));
    app.update();
    assert!(watched(&app));

    let mut stopped = swim_once();
    stopped.states[0].playing = Some(false);
    send_animator(&mut app, root, id, Some(&stopped));
    app.update();
    assert!(!watched(&app), "stopped by its scene");

    let unknown = PbAnimator {
        states: vec![PbAnimationState {
            r#loop: Some(false),
            ..playing("fly")
        }],
    };
    send_animator(&mut app, root, id, Some(&unknown));
    app.update();
    assert!(!watched(&app), "a clip the model does not have");

    play_swim_to_its_end(&mut app, root, id);
    app.update();
    assert!(!watched(&app), "ended and reported");

    send_animator(&mut app, root, id, Some(&swim_once()));
    app.update();
    assert!(watched(&app));
    send_animator(&mut app, root, id, None);
    app.update();
    assert!(!watched(&app), "Animator removed");
}

#[test]
fn a_replay_made_after_reading_one_end_plays_while_another_clip_ends() {
    let (mut app, root, id, container) = scene_fixture();
    let bone = load_model(&mut app, container);
    app.update();
    let translation = |app: &App| app.world().get::<Transform>(bone).unwrap().translation.x;

    // swim starts half a second before bite, and both play once
    let once = |clip: &str| PbAnimationState {
        r#loop: Some(false),
        ..playing(clip)
    };
    send_animator(
        &mut app,
        root,
        id,
        Some(&PbAnimator {
            states: vec![once("swim")],
        }),
    );
    for _ in 0..5 {
        app.update();
    }
    let both = PbAnimator {
        states: vec![once("swim"), once("bite")],
    };
    send_animator(&mut app, root, id, Some(&both));
    while app.world().resource::<FinishReports>().0 == 0 {
        app.update();
    }
    let swim_ended = reported(&app, root, id).unwrap().0;
    assert!(translation(&app) < 2.0, "bite is still playing");

    // the scene reads swim's end and writes nothing; bite ends while its next tick runs
    scene_reads(&mut app, root);
    while app.world().resource::<FinishReports>().0 == 1 {
        app.update();
    }
    let (bite_ended, animator) = reported(&app, root, id).unwrap();
    assert_eq!(bite_ended, swim_ended + 1);
    assert_eq!(animator.states[1].playing, Some(false));

    // that tick plays swim again and still holds bite as playing
    send_animator_at(&mut app, root, id, Some(&both), bite_ended);
    app.update();
    let replayed = scale(&app, bone);
    assert!(replayed > 1.0 && replayed < 1.5, "swim at {replayed}");
    assert!((translation(&app) - 2.0).abs() < 1e-4, "bite played again");
    app.update();
    assert!(scale(&app, bone) > replayed);
    assert!((translation(&app) - 2.0).abs() < 1e-4, "bite played again");

    // the scene is sent swim playing and bite ended, past its own write
    let (timestamp, animator) = reported(&app, root, id).unwrap();
    assert!(timestamp > bite_ended);
    assert_eq!(animator.states[0].playing, Some(true));
    assert_eq!(animator.states[1].playing, Some(false));
    assert_eq!(app.world().resource::<FinishReports>().0, 2);
}

fn server_fixture() -> (App, Entity, SceneEntityId, Entity) {
    let mut app = App::new();
    app.insert_resource(NoRenderApp);
    scene_fixture_on(app)
}

/// A model on a server, long enough after it loaded for its unread bones to rest. Its default
/// clip moves its bone.
fn settled_server_model() -> (App, Entity, SceneEntityId, Entity, Entity) {
    let (mut app, root, id, container) = server_fixture();
    let bone = load_model(&mut app, container);
    updates(&mut app, 15);
    (app, root, id, container, bone)
}

fn updates(app: &mut App, count: usize) {
    for _ in 0..count {
        app.update();
    }
}

/// Something in the model's node reads where it is.
type Reader = fn(&mut App, Entity);

fn add_link(app: &mut App, node: Entity) {
    let linked = app.world_mut().spawn_empty().id();
    app.world_mut()
        .entity_mut(node)
        .insert(RendererNodeLink::to(linked));
}

fn add_collider<T: ColliderType>(app: &mut App, node: Entity) {
    let MeshCollider {
        shape,
        collision_mask,
        mesh_name,
        index,
        ..
    } = MeshCollider::<CtCollider>::default();
    app.world_mut().entity_mut(node).insert(MeshCollider::<T> {
        shape,
        collision_mask,
        mesh_name,
        index,
        _p: Default::default(),
    });
}

fn height(app: &App, bone: Entity) -> f32 {
    app.world().get::<Transform>(bone).unwrap().translation.y
}

fn moves(app: &mut App, bone: Entity) -> bool {
    let before = *app.world().get::<Transform>(bone).unwrap();
    app.update();
    *app.world().get::<Transform>(bone).unwrap() != before
}

#[test]
fn a_server_poses_a_bone_again_in_the_frame_something_reads_it() {
    // a model drawn all along, to compare with
    let (mut drawn, _, _, drawn_container) = scene_fixture();
    let drawn_bone = load_model(&mut drawn, drawn_container);
    updates(&mut drawn, 17);

    let readers: [(&str, Reader); 3] = [
        ("link", add_link),
        ("collider", add_collider::<CtCollider>),
        ("trigger", add_collider::<CtTrigger>),
    ];
    for (reader, add_reader) in readers {
        let (mut app, _, _, container, bone) = settled_server_model();
        assert!(!moves(&mut app, bone), "{reader}: nothing reads the bone");
        let rested = height(&app, bone);

        add_reader(&mut app, bone);
        app.update();
        assert_ne!(height(&app, bone), rested, "{reader}");
        assert_eq!(height(&app, bone), height(&drawn, drawn_bone), "{reader}");
        updates(&mut app, 15);
        assert!(moves(&mut app, bone), "the {reader} still reads it");

        // the player never stopped
        let player = app.world().get::<AnimationPlayer>(container).unwrap();
        assert_eq!(player.playing_animations().count(), 1);
    }
}

#[test]
fn a_model_that_replaces_one_at_rest_on_a_server_is_animated_as_its_own() {
    let (mut app, _, _, container, replaced) = settled_server_model();
    let bone = load_model(&mut app, container);
    app.world_mut().despawn(replaced);
    assert!(moves(&mut app, bone), "it has not settled");
    updates(&mut app, 15);
    assert!(!moves(&mut app, bone), "nothing reads its bone");

    add_collider::<CtCollider>(&mut app, bone);
    app.update();
    assert!(moves(&mut app, bone));
}

#[test]
fn a_model_that_is_ready_after_its_containers_second_is_up_can_be_read_later() {
    let (mut app, _, _, container) = server_fixture();
    let replaced = load_model(&mut app, container);
    app.update();
    // a source that takes longer to load than a model animates whole
    let bone = load_model(&mut app, container);
    app.world_mut().despawn(replaced);
    let GltfReady(instance) = app
        .world_mut()
        .entity_mut(container)
        .take::<GltfReady>()
        .unwrap();
    updates(&mut app, 15);

    // models become ready after `Update`, so its bones rest before the change is seen
    let mut ready = Some(GltfReady(instance));
    app.add_systems(SpawnScene, move |mut commands: Commands| {
        if let Some(ready) = ready.take() {
            commands.entity(container).insert(ready);
        }
    });
    updates(&mut app, 15);
    assert!(!moves(&mut app, bone), "nothing reads its bone");
    add_link(&mut app, bone);
    app.update();
    assert!(moves(&mut app, bone));
}

#[test]
fn a_linked_bone_stays_as_its_scene_puts_it_when_its_clip_is_stopped() {
    let mut stopped = playing("swim");
    stopped.playing = Some(false);
    let stopped = PbAnimator {
        states: vec![stopped],
    };
    let put = Transform::from_scale(Vec3::splat(9.0));
    for (mut app, root, id, container) in [scene_fixture(), server_fixture()] {
        let bone = load_model(&mut app, container);
        add_link(&mut app, bone);
        send_animator(&mut app, root, id, Some(&swim_animator()));
        updates(&mut app, 15);
        app.world_mut().entity_mut(bone).insert(put);
        send_animator(&mut app, root, id, Some(&stopped));
        app.update();
        assert_eq!(scale(&app, bone), 9.0);
    }
}

#[test]
fn a_scene_entity_under_a_model_does_not_read_its_bones() {
    let (mut app, root, id, container, bone) = settled_server_model();
    let child = app.world_mut().spawn(ChildOf(container)).id();
    let child_id = SceneEntityId {
        id: id.id + 1,
        ..id
    };
    // under the model, and the model's own entity
    for (entity, container_id) in [(child, child_id), (container, id)] {
        app.world_mut().entity_mut(entity).insert(ContainerEntity {
            container: entity,
            root,
            container_id,
        });
        add_collider::<CtCollider>(&mut app, entity);
        assert!(!moves(&mut app, bone), "{container_id}");
    }
}

#[test]
fn a_server_model_rests_in_the_pose_a_drawn_one_does_when_its_clip_is_stopped() {
    let mut stopped = playing("swim");
    stopped.playing = Some(false);
    let without = PbAnimator { states: Vec::new() };
    let stopped = PbAnimator {
        states: vec![stopped],
    };
    let swim = swim_animator();
    // both move the bone, in different phases
    let part = |clip: &str, weight, speed| PbAnimationState {
        weight: Some(weight),
        speed: Some(speed),
        ..playing(clip)
    };
    let blended = PbAnimator {
        states: vec![
            part("first", 0.25, 0.3),
            part("bite", 0.75, 0.7),
            playing("swim"),
        ],
    };
    for (played, stop) in [(&swim, &stopped), (&swim, &without), (&blended, &without)] {
        let rest = |(mut app, root, id, container): (App, _, _, _)| {
            let bone = load_model(&mut app, container);
            send_animator(&mut app, root, id, Some(played));
            // the clip is in another phase than when a server's bone left the evaluation
            updates(&mut app, 17);
            send_animator(&mut app, root, id, Some(stop));
            updates(&mut app, 15);
            add_link(&mut app, bone);
            updates(&mut app, 2);
            (height(&app, bone), scale(&app, bone))
        };
        assert_eq!(rest(server_fixture()), rest(scene_fixture()), "{stop:?}");
    }
}

#[test]
fn a_server_animates_the_bones_above_a_collider_and_no_others() {
    let (mut app, _, _, container) = server_fixture();
    let [unread, read, node] = load_model_of(&mut app, container);
    let world = app.world_mut();
    let target = *world.get::<AnimationTarget>(unread).unwrap();
    world
        .entity_mut(read)
        .insert((Transform::default(), target));
    world
        .entity_mut(node)
        .insert((MeshCollider::<CtCollider>::default(), ChildOf(read)));
    updates(&mut app, 15);

    assert!(moves(&mut app, read));
    assert!(!moves(&mut app, unread));
}

#[test]
fn a_server_model_rests_in_the_pose_its_finished_clip_ended_on() {
    let (mut app, root, id, _, bone) = settled_server_model();

    // two seconds long, more than a model takes to settle
    let mut slow = swim_once();
    slow.states[0].speed = Some(0.5);
    send_animator(&mut app, root, id, Some(&slow));
    updates(&mut app, 25);
    let (_, told) = reported(&app, root, id).expect("the scene is told the clip ended");
    assert_eq!(told.states[0].playing, Some(false));
    assert_eq!(scale(&app, bone), 2.0);

    add_link(&mut app, bone);
    app.update();
    assert_eq!(scale(&app, bone), 2.0);
}

#[test]
fn a_server_model_takes_the_default_pose_when_its_animator_goes() {
    let (mut app, root, id, _, bone) = settled_server_model();
    let bite = PbAnimator {
        states: vec![playing("bite")],
    };
    send_animator(&mut app, root, id, Some(&bite));
    updates(&mut app, 15);
    assert!(!moves(&mut app, bone));
    assert_ne!(height(&app, bone), 1.0);

    send_animator(&mut app, root, id, None);
    app.update();
    assert_eq!(height(&app, bone), 1.0);
}
