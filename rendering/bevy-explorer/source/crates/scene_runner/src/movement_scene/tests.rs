use std::time::Duration;

use bevy::{
    diagnostic::{update_frame_count, FrameCount, FrameCountPlugin},
    time::{TimePlugin, TimeUpdateStrategy},
};
use bevy_console::PrintConsoleLine;
use common::{
    rpc::RpcCallEvent,
    sets::SceneLoopSets,
    structs::{AppConfig, CurrentRealm, NoRenderApp, PreviewMode},
};
use comms::{
    global_crdt::{SceneMissedGlobalUpdates, SceneRealms},
    SceneRoomConnection, ServerSceneRooms,
};
use dcl_types::{RendererResponse, SceneCensus, SceneElapsedTime, SceneWake};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

use super::*;
use crate::{
    initialize_scene::{LiveScenes, PortableScenes, ScenePointers},
    loop_pacing::LoopPacingPlugin,
    receive_scene_updates,
    renderer_context::{RendererSceneContext, SceneState},
    run_scene_loop,
    scene_spawn_slice::tests::scene_updates,
    send_scene_updates, update_scene_priority,
    update_world::CrdtExtractors,
    CrdtSnapshotEvent, EntityAllocatedEvent, HudFullscreen, InteractableArea, MobileUiEmulation,
    SceneLoopTiming, SceneProfileEvent, SceneThreadHandle, Toasts,
};

/// When in a frame the movement scene answers the ticks it was sent.
#[derive(Clone, Copy, PartialEq)]
enum Answers {
    BeforeTheLoop,
    InTheLoop,
    AfterTheLoop,
    AfterTheMovementStep,
    Never,
}

/// The movement scene's runtime.
#[derive(Resource)]
struct Runtime {
    scene: Entity,
    ticks: UnboundedReceiver<RendererResponse>,
    answers: Answers,
    unanswered: usize,
    /// The frames it was sent a tick in.
    sent: Vec<u32>,
    /// What the movement step of each frame finds: how many replies were received, and the frame
    /// the last one was.
    steps: Vec<(u32, u32)>,
}

const FRAME: Duration = Duration::from_millis(5);

fn answer(updates: &SceneUpdates, scene: Entity) {
    let census = SceneCensus {
        born: default(),
        died: default(),
    };
    let time = SceneElapsedTime(1.0);
    let reply = SceneResponse::Ok(census, default(), time, Vec::new(), default());
    let sender = updates.sender.clone();
    assert!(sender.try_send((SceneId(scene), reply)).is_ok());
}

fn run_runtime(
    now: Answers,
) -> impl FnMut(ResMut<Runtime>, Res<SceneUpdates>, Res<FrameCount>) + Send + Sync + 'static {
    move |mut runtime, updates, frame| {
        while runtime.ticks.try_recv().is_ok() {
            runtime.sent.push(frame.0);
            runtime.unanswered += 1;
        }
        if runtime.answers == now {
            for _ in 0..std::mem::take(&mut runtime.unanswered) {
                answer(&updates, runtime.scene);
            }
        }
    }
}

/// A running portable experience, last sent a tick before the first frame.
fn running_scene(world: &mut World) -> (Entity, UnboundedReceiver<RendererResponse>) {
    let (sender, ticks) = unbounded_channel();
    let scene = world.spawn(GlobalTransform::default()).id();
    let mut context = RendererSceneContext::new(
        SceneId(scene),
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
        scene,
        0.0,
        false,
        "",
        false,
        false,
    );
    context.state = SceneState::Live {
        handle: SceneThreadHandle {
            sender,
            kill_guard: None,
            wake: SceneWake::default(),
        },
        in_flight: false,
    };
    // past the first ticks, which the engine times apart
    context.tick_number = 10;
    context.last_sent = -FRAME.as_secs_f64();
    world.entity_mut(scene).insert(context);
    (scene, ticks)
}

/// Frames of 5 ms with the scene loop and a movement scene that `answers` its ticks.
fn app(answers: Answers) -> App {
    let mut app = App::new();
    let mut config = AppConfig::default();
    config.graphics.fps_target = 200;
    app.add_plugins((TimePlugin, FrameCountPlugin, LoopPacingPlugin))
        .insert_resource(NoRenderApp)
        .add_plugins(MovementScenePlugin)
        .insert_resource(TimeUpdateStrategy::ManualDuration(FRAME))
        .insert_resource(config)
        .insert_resource(scene_updates(Some(FRAME)))
        .init_resource::<CrdtExtractors>()
        .init_resource::<CurrentRealm>()
        .init_resource::<HudFullscreen>()
        .init_resource::<InteractableArea>()
        .init_resource::<LiveScenes>()
        .init_resource::<MobileUiEmulation>()
        .init_resource::<PortableScenes>()
        .init_resource::<PreviewMode>()
        .init_resource::<SceneLoopSchedule>()
        .init_resource::<ScenePointers>()
        .init_resource::<SceneRealms>()
        .init_resource::<SceneRoomConnection>()
        .init_resource::<ServerSceneRooms>()
        .init_resource::<Toasts>()
        .add_event::<CrdtSnapshotEvent>()
        .add_event::<EntityAllocatedEvent>()
        .add_event::<PrintConsoleLine>()
        .add_event::<RpcCallEvent>()
        .add_event::<SceneMissedGlobalUpdates>()
        .add_event::<SceneProfileEvent>()
        .add_systems(
            Update,
            (
                run_runtime(Answers::BeforeTheLoop),
                update_scene_priority,
                run_scene_loop,
                run_runtime(Answers::AfterTheLoop),
            )
                .chain(),
        )
        .add_systems(
            PostUpdate,
            (take_late_reply.run_if(measure::takes_replies), note_step).chain(),
        )
        .add_systems(
            Last,
            run_runtime(Answers::AfterTheMovementStep).before(update_frame_count),
        );

    let world = app.world_mut();
    let (scene, ticks) = running_scene(world);
    world.insert_resource(Runtime {
        scene,
        ticks,
        answers,
        unanswered: 0,
        sent: Vec::new(),
        steps: Vec::new(),
    });
    world.resource_mut::<SceneLoopSchedule>().add_systems(
        (
            send_scene_updates.in_set(SceneLoopSets::SendToScene),
            run_runtime(Answers::InTheLoop),
            receive_scene_updates.in_set(SceneLoopSets::ReceiveFromScene),
        )
            .chain(),
    );
    let mut updates = world.resource_mut::<SceneUpdates>();
    updates.movement_scene.entity = Some(scene);
    updates.priority_scenes.insert("movement_controller", scene);
    app
}

fn note_step(mut runtime: ResMut<Runtime>, contexts: Query<&RendererSceneContext>) {
    let context = contexts.get(runtime.scene).unwrap();
    let step = (context.tick_number - 10, context.last_update_frame);
    runtime.steps.push(step);
}

fn run(app: &mut App, frames: usize) -> &Runtime {
    for _ in 0..frames {
        app.update();
    }
    app.world().resource::<Runtime>()
}

/// Puts a tick in flight, sent in an earlier frame.
fn put_in_flight(world: &mut World, scene: Entity) {
    let mut context = world.get_mut::<RendererSceneContext>(scene).unwrap();
    context.set_in_flight(true);
    let mut updates = world.resource_mut::<SceneUpdates>();
    updates.jobs_in_flight.insert(scene);
}

fn in_flight(world: &World, scene: Entity) -> bool {
    let updates = world.resource::<SceneUpdates>();
    updates.jobs_in_flight.contains(&scene)
}

#[test]
fn a_tick_is_sent_before_the_loop_and_not_again_in_it() {
    let mut app = app(Answers::BeforeTheLoop);
    let runtime = run(&mut app, 3);
    assert_eq!(runtime.sent, [0, 1, 2]);
    assert_eq!(runtime.steps, [(1, 0), (2, 1), (3, 2)]);
    let updates = app.world().resource::<SceneUpdates>();
    assert_eq!(updates.skipped_in_flight, 0, "no frame of it is lost");
}

#[test]
fn a_scene_that_keeps_to_the_loop_is_sent_its_tick_there() {
    let mut app = app(Answers::BeforeTheLoop);
    let mut updates = app.world_mut().resource_mut::<SceneUpdates>();
    updates.movement_scene.entity = None;
    let runtime = run(&mut app, 2);
    assert_eq!(runtime.sent, [0]);
    assert_eq!(runtime.steps, [(0, 0), (1, 1)], "too late to be answered");
}

#[test]
fn a_tick_that_is_slow_to_send_leaves_the_loop_one_pass() {
    let mut app = app(Answers::Never);
    let world = app.world_mut();
    let movement_scene = world.resource::<Runtime>().scene;
    // two scenes are due a tick, and a third has replied to its last
    let mut due = [(); 2].map(|_| running_scene(world).1);
    let (owing, _ticks) = running_scene(world);
    put_in_flight(world, owing);
    answer(world.resource::<SceneUpdates>(), owing);
    world.resource_mut::<SceneLoopSchedule>().add_systems(
        (|updates: Res<SceneUpdates>| {
            let deadline = updates.loop_end_time;
            assert!(Instant::now() > deadline, "the send took the whole floor");
        })
        .before(SceneLoopSets::SendToScene),
    );

    world.run_schedule(PreUpdate);
    assert!(in_flight(world, movement_scene));
    let mut updates = world.resource_mut::<SceneUpdates>();
    let early_send = &mut updates.movement_scene.early_send;
    assert!(*early_send > Duration::ZERO);
    *early_send = FRAME;
    world.run_schedule(Update);

    let timing = world.resource::<SceneLoopTiming>();
    assert_eq!(timing.scene_schedule_run_count, 1);
    let sent = due.iter_mut().filter_map(|ticks| ticks.try_recv().ok());
    assert_eq!(sent.count(), 1);
    assert!(!in_flight(world, owing));
    let updates = world.resource::<SceneUpdates>();
    assert_eq!(updates.movement_scene.early_send, Duration::ZERO);
}

#[test]
fn a_reply_after_the_loop_is_taken_in_its_frame() {
    for answers in [Answers::InTheLoop, Answers::AfterTheLoop] {
        let mut app = app(answers);
        let runtime = run(&mut app, 3);
        assert_eq!(runtime.sent, [0, 1, 2], "a tick in every frame");
        assert_eq!(runtime.steps, [(1, 0), (2, 1), (3, 2)]);
    }
}

#[test]
fn a_reply_after_the_movement_step_waits_for_the_next_loop() {
    let mut app = app(Answers::AfterTheMovementStep);
    let runtime = run(&mut app, 4);
    assert_eq!(runtime.sent, [0, 2]);
    assert_eq!(runtime.steps, [(0, 0), (1, 1), (1, 1), (2, 3)]);
}

#[test]
fn another_scenes_reply_stays_for_the_next_loop() {
    let mut app = app(Answers::Never);
    let world = app.world_mut();
    let scene = world.resource::<Runtime>().scene;
    let (other, _ticks) = running_scene(world);
    for scene in [other, scene] {
        put_in_flight(world, scene);
        answer(world.resource::<SceneUpdates>(), scene);
    }
    take_late_reply(world);
    assert!(!in_flight(world, scene));
    assert!(in_flight(world, other));
    run_scene_loop(world);
    assert!(!in_flight(world, other));
}

#[test]
fn a_late_look_takes_one_reply_and_leaves_the_rest_in_order() {
    let mut app = app(Answers::Never);
    let world = app.world_mut();
    let scene = world.resource::<Runtime>().scene;
    let (other, _ticks) = running_scene(world);
    // the scene has sent its tick in parts, with another scene's reply among them
    for scene in [scene, other, scene, scene] {
        answer(world.resource::<SceneUpdates>(), scene);
    }
    let ticks = |world: &World, scene: Entity| {
        let context = world.get::<RendererSceneContext>(scene).unwrap();
        context.tick_number - 10
    };
    take_late_reply(world);
    assert_eq!((ticks(world, scene), ticks(world, other)), (1, 0));
    let held = &world.resource::<SceneUpdates>().movement_scene.held;
    let held: Vec<_> = held.iter().map(|(id, _)| id.0).collect();
    assert_eq!(held, [other, scene, scene]);
    take_late_reply(world);
    assert_eq!((ticks(world, scene), ticks(world, other)), (2, 0));
}

#[test]
fn no_more_replies_are_held_than_the_channel_takes() {
    let mut app = app(Answers::Never);
    let world = app.world_mut();
    let (other, _ticks) = running_scene(world);
    for _ in 0..2 {
        for _ in 0..SCENE_RESPONSE_CAPACITY {
            answer(world.resource::<SceneUpdates>(), other);
        }
        take_late_reply(world);
        let held = &world.resource::<SceneUpdates>().movement_scene.held;
        assert_eq!(held.len(), SCENE_RESPONSE_CAPACITY);
    }
}

#[test]
fn a_movement_scene_that_always_answers_late_does_not_stop_the_others() {
    let mut app = app(Answers::AfterTheLoop);
    app.world_mut().resource_mut::<AppConfig>().scene_threads = 1;
    let (_, mut ticks) = running_scene(app.world_mut());
    assert_eq!(run(&mut app, 3).sent, [0, 1, 2]);
    assert!(ticks.try_recv().is_ok());
}

/// What the tests above find without each part, as `/late_reply` switches them.
#[test]
fn without_a_part_the_scene_misses_every_other_tick() {
    use measure::Mode;
    for (mode, answers, sent) in [
        (Mode::Off, Answers::BeforeTheLoop, vec![0, 2]),
        (Mode::Off, Answers::InTheLoop, vec![0, 1, 2, 3]),
        (Mode::Off, Answers::AfterTheLoop, vec![0, 2]),
        (Mode::PollEarly, Answers::BeforeTheLoop, vec![0, 2]),
        (Mode::PollEarly, Answers::AfterTheLoop, vec![0, 1, 2, 3]),
    ] {
        let mut app = app(answers);
        let mut updates = app.world_mut().resource_mut::<SceneUpdates>();
        updates.movement_scene.measure.next_mode = mode;
        assert_eq!(run(&mut app, 4).sent, sent, "{mode:?}");
    }
}
