use std::thread;

use bevy::{diagnostic::FrameCount, time::TimePlugin};
use common::{rpc::RpcCallEvent, structs::AppConfig};
use dcl_types::{SceneCensus, SceneElapsedTime, SceneWake};

use super::*;
use crate::{
    loop_pacing::LoopPacingPlugin, receive_scene_updates, renderer_context::SceneState,
    run_scene_loop, scene_spawn_slice::tests::scene_updates, update_world::CrdtExtractors,
    CrdtSnapshotEvent, DeletedSceneEntities, EntityAllocatedEvent, SceneProfileEvent,
    SceneThreadHandle, Toasts,
};

/// A frame target whose wait is far longer than anything here takes, so that only a missing wake
/// reaches it: 1 fps, a wait of 250 ms.
const SLOW_FPS: usize = 1;

/// An app with the scene loop's receiving half, targeting `fps`, in `mode`. The loop of its first
/// frame ends 1 ms after it starts.
fn app(mode: LateReplyMode, fps: usize) -> App {
    let mut app = App::new();
    let mut config = AppConfig::default();
    config.graphics.fps_target = fps;
    app.add_plugins((TimePlugin, LoopPacingPlugin))
        .insert_resource(config)
        .insert_resource(scene_updates(Some(Duration::from_secs(1) / fps as u32)))
        .init_resource::<CrdtExtractors>()
        .init_resource::<FrameCount>()
        .init_resource::<Toasts>()
        .init_resource::<SceneLoopSchedule>()
        .add_event::<RpcCallEvent>()
        .add_event::<CrdtSnapshotEvent>()
        .add_event::<EntityAllocatedEvent>()
        .add_event::<SceneProfileEvent>()
        .add_event::<bevy_console::PrintConsoleLine>();
    let world = app.world_mut();
    world
        .resource_mut::<SceneLoopSchedule>()
        .add_systems(receive_scene_updates);
    world.resource_mut::<SceneUpdates>().late.mode = mode;
    app
}

/// A running scene.
fn scene(app: &mut App) -> Entity {
    let world = app.world_mut();
    let root = world.spawn(DeletedSceneEntities::default()).id();
    let mut context = RendererSceneContext::new(
        SceneId(root),
        String::new(),
        String::new(),
        true,
        0,
        String::new(),
        IVec2::ZERO,
        Default::default(),
        Vec::new(),
        Default::default(),
        Vec::new(),
        root,
        0.0,
        false,
        "",
        false,
        false,
    );
    context.state = SceneState::Live {
        handle: SceneThreadHandle {
            sender: tokio::sync::mpsc::unbounded_channel().0,
            kill_guard: None,
            wake: SceneWake::default(),
        },
        in_flight: false,
    };
    world.entity_mut(root).insert(context);
    root
}

/// The scene that moves the player.
fn movement_scene(app: &mut App) -> Entity {
    let scene = scene(app);
    app.world_mut()
        .resource_mut::<SceneUpdates>()
        .priority_scenes
        .insert("movement_controller", scene);
    scene
}

/// Sends `scene` a tick at `at`, the elapsed seconds; this frame's are 0.
fn send_tick(app: &mut App, scene: Entity, at: f64) {
    let world = app.world_mut();
    let mut context = world.get_mut::<RendererSceneContext>(scene).unwrap();
    context.set_in_flight(true);
    context.last_sent = at;
    world
        .resource_mut::<SceneUpdates>()
        .jobs_in_flight
        .insert(scene);
}

fn answer(app: &App, scene: Entity, after: Duration) -> thread::JoinHandle<()> {
    let sender = app.world().resource::<SceneUpdates>().sender.clone();
    thread::spawn(move || {
        thread::sleep(after);
        let reply = SceneResponse::Ok(
            SceneCensus {
                born: Default::default(),
                died: Default::default(),
            },
            Default::default(),
            SceneElapsedTime(1.0),
            Vec::new(),
            Default::default(),
        );
        assert!(sender.try_send((SceneId(scene), reply)).is_ok());
    })
}

fn in_flight(app: &App, scene: Entity) -> bool {
    app.world()
        .resource::<SceneUpdates>()
        .jobs_in_flight
        .contains(&scene)
}

fn waited(app: &App) -> f64 {
    let updates = app.world().resource::<SceneUpdates>();
    updates.late.trace.row[Field::Waited as usize]
}

const LATE: Duration = Duration::from_millis(30);

#[test]
fn a_reply_in_time_is_received_in_the_loop_and_nothing_waits() {
    for (mode, _) in LateReplyMode::ALL {
        let mut app = app(mode, SLOW_FPS);
        let scene = movement_scene(&mut app);
        send_tick(&mut app, scene, 0.0);
        answer(&app, scene, Duration::ZERO).join().unwrap();
        run_scene_loop(app.world_mut());
        assert!(!in_flight(&app, scene), "{mode:?}");
        collect_late_reply(app.world_mut());
        assert_eq!(waited(&app), 0.0, "{mode:?}");
        assert!(
            !app.world()
                .resource::<SceneUpdates>()
                .late
                .received_after_pick
        );
    }
}

#[test]
fn off_and_poll_leave_a_late_reply_to_the_next_frame() {
    for mode in [LateReplyMode::Off, LateReplyMode::Poll] {
        let mut app = app(mode, SLOW_FPS);
        let scene = movement_scene(&mut app);
        send_tick(&mut app, scene, 0.0);
        run_scene_loop(app.world_mut());
        if mode == LateReplyMode::Poll {
            collect_late_reply(app.world_mut());
        }
        assert!(in_flight(&app, scene), "{mode:?}");
        assert!(waited(&app) < 1.0, "{mode:?}");
    }
}

#[test]
fn a_late_reply_ends_the_wait_in_the_frame_of_its_tick() {
    for mode in [LateReplyMode::Collect, LateReplyMode::Step] {
        let mut app = app(mode, SLOW_FPS);
        let scene = movement_scene(&mut app);
        send_tick(&mut app, scene, 0.0);
        let reply = answer(&app, scene, LATE);
        run_scene_loop(app.world_mut());
        assert!(in_flight(&app, scene));
        collect_late_reply(app.world_mut());
        assert!(!in_flight(&app, scene));
        assert!(waited(&app) < 250.0);
        let updates = app.world().resource::<SceneUpdates>();
        assert!(updates.late.received_after_pick);
        reply.join().unwrap();
    }
}

#[test]
fn poll_takes_a_reply_that_came_after_the_loop() {
    let mut app = app(LateReplyMode::Poll, SLOW_FPS);
    let scene = movement_scene(&mut app);
    send_tick(&mut app, scene, 0.0);
    run_scene_loop(app.world_mut());
    answer(&app, scene, Duration::ZERO).join().unwrap();
    collect_late_reply(app.world_mut());
    assert!(!in_flight(&app, scene));
}

#[test]
fn an_answer_that_missed_its_frame_is_taken_before_the_next_ones_queue() {
    let mut app = app(LateReplyMode::PollEarly, SLOW_FPS);
    let scene = movement_scene(&mut app);
    // nothing in flight, and a tick not answered yet: nothing changes and nothing waits
    receive_earlier_reply(app.world_mut());
    send_tick(&mut app, scene, -1.0);
    receive_earlier_reply(app.world_mut());
    assert!(in_flight(&app, scene));
    answer(&app, scene, Duration::ZERO).join().unwrap();
    receive_earlier_reply(app.world_mut());
    assert!(!in_flight(&app, scene));
    assert_eq!(waited(&app), 0.0);
}

#[test]
fn a_frame_with_an_earlier_answer_and_its_own_tells_them_apart() {
    let mut app = app(LateReplyMode::PollEarly, SLOW_FPS);
    let scene = movement_scene(&mut app);
    app.world_mut().resource_mut::<FrameCount>().0 = 7;
    let last = |app: &App| {
        let context = app.world().get::<RendererSceneContext>(scene).unwrap();
        (context.last_update_frame, context.last_answered)
    };
    send_tick(&mut app, scene, -1.0);
    answer(&app, scene, Duration::ZERO).join().unwrap();
    receive_earlier_reply(app.world_mut());
    assert_eq!(last(&app), (6, -1.0));
    // this frame's tick is sent: the movement picked so far is still the earlier one's
    send_tick(&mut app, scene, 0.0);
    assert_eq!(last(&app), (6, -1.0));
    answer(&app, scene, Duration::ZERO).join().unwrap();
    collect_late_reply(app.world_mut());
    assert_eq!(last(&app), (7, 0.0));
}

#[test]
fn a_scene_that_never_answers_holds_one_frame_for_the_bound() {
    // 50 fps: 5 ms
    let mut app = app(LateReplyMode::Step, 50);
    let scene = movement_scene(&mut app);
    send_tick(&mut app, scene, 0.0);
    collect_late_reply(app.world_mut());
    assert!(in_flight(&app, scene));
    assert!(waited(&app) >= 5.0, "{}", waited(&app));

    // the next frame does not wait for the old tick
    app.world_mut()
        .resource_mut::<SceneUpdates>()
        .late
        .trace
        .row = [0.0; FIELDS];
    send_tick(&mut app, scene, -1.0);
    collect_late_reply(app.world_mut());
    assert_eq!(waited(&app), 0.0);
}

#[test]
fn a_scene_that_is_gone_or_broken_is_not_waited_for() {
    let mut app = app(LateReplyMode::Step, SLOW_FPS);
    let scene = movement_scene(&mut app);
    send_tick(&mut app, scene, 0.0);
    assert_eq!(missing_reply(app.world()), Some(scene));
    app.world_mut()
        .get_mut::<RendererSceneContext>(scene)
        .unwrap()
        .state = SceneState::Broken;
    assert_eq!(missing_reply(app.world()), None);
    app.world_mut().entity_mut(scene).despawn();
    assert_eq!(missing_reply(app.world()), None);
    // no movement scene
    app.world_mut()
        .resource_mut::<SceneUpdates>()
        .priority_scenes
        .clear();
    assert_eq!(missing_reply(app.world()), None);
}

#[test]
fn another_scenes_reply_waits_for_the_next_loop() {
    let mut app = app(LateReplyMode::Collect, SLOW_FPS);
    let scene_that_moves = movement_scene(&mut app);
    let other = scene(&mut app);
    run_scene_loop(app.world_mut());
    send_tick(&mut app, scene_that_moves, 0.0);
    send_tick(&mut app, other, 0.0);
    answer(&app, other, Duration::ZERO).join().unwrap();
    let reply = answer(&app, scene_that_moves, LATE);
    collect_late_reply(app.world_mut());
    assert!(!in_flight(&app, scene_that_moves) && in_flight(&app, other));
    run_scene_loop(app.world_mut());
    assert!(!in_flight(&app, other));
    reply.join().unwrap();
}

#[test]
fn the_wait_is_a_quarter_of_the_frame_target() {
    let frame = Some(Duration::from_millis(16));
    let quarter = Duration::from_millis(4);
    assert_eq!(LateReplyMode::Step.limit(frame), quarter);
    assert_eq!(LateReplyMode::Collect.limit(frame), quarter);
    assert_eq!(LateReplyMode::Poll.limit(frame), Duration::ZERO);
    assert_eq!(LateReplyMode::Step.limit(None), Duration::ZERO);
    assert_eq!(
        LateReplyMode::parse("collect"),
        Some(LateReplyMode::Collect)
    );
    assert_eq!(LateReplyMode::parse("grace"), None);
}
