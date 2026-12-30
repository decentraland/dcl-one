use std::time::Duration;

use bevy::{
    diagnostic::{update_frame_count, FrameCountPlugin},
    time::{TimePlugin, TimeUpdateStrategy},
};
use bevy_console::PrintConsoleLine;
use common::{
    inputs::InputMap,
    rpc::RpcCallEvent,
    sets::SceneLoopSets,
    structs::{AppConfig, CurrentRealm, CursorLocks, NoRenderApp, PreviewMode, PrimaryUser},
};
use comms::{global_crdt::SceneRealms, SceneRoomConnection, ServerSceneRooms};
use dcl_component::{
    proto_components::sdk::components::{
        common::{InputAction, PointerEventType},
        PbPointerEventsResult,
    },
    SceneComponentId, SceneEntityId,
};
use dcl_types::{interface::CrdtStore, RendererResponse, SceneCensus, SceneElapsedTime, SceneWake};
use input_manager::{CumulativeAxisData, InputPriorities, WalkToggle};
use prost::Message;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

use super::*;
use crate::{
    initialize_scene::{LiveScenes, PortableKind, PortableScenes, PortableSource, ScenePointers},
    loop_pacing::LoopPacingPlugin,
    receive_scene_updates,
    renderer_context::{SceneState, FROZEN_BLOCK},
    run_scene_loop,
    scene_spawn_slice::tests::scene_updates,
    update_scene::pointer_results::add_scene_events,
    update_scene_priority,
    update_world::CrdtExtractors,
    CrdtSnapshotEvent, EntityAllocatedEvent, HudFullscreen, InteractableArea, MobileUiEmulation,
    SceneProfileEvent, SceneThreadHandle, Toasts,
};

/// When in a frame the movement scene answers the ticks it was sent.
#[derive(Clone, Copy, PartialEq)]
enum Answers {
    BeforeTheLoop,
    InTheLoop,
    AfterTheLoop,
    AfterTheMovementStep,
    /// In the next frame, before the loop.
    BeforeTheNextLoop,
    Never,
}

/// The movement scene's runtime.
#[derive(Resource)]
struct Runtime {
    scene: Entity,
    ticks: UnboundedReceiver<RendererResponse>,
    answers: Answers,
    unanswered: usize,
    /// Each tick it was sent: the frame, what it was told and the time since the tick before.
    sent: Vec<(u32, CrdtStore, f64)>,
    /// What the movement step of each frame finds: the scene's tick number, one more for each
    /// reply received, and the frame its last reply counts to.
    steps: Vec<(u32, u32)>,
}

impl Runtime {
    fn frames_sent(&self) -> Vec<u32> {
        self.sent.iter().map(|(frame, ..)| *frame).collect()
    }
}

/// The scene's tick number before the first frame.
const TICK: u32 = 10;
const FRAME: Duration = Duration::from_millis(5);

fn reply() -> SceneResponse {
    SceneResponse::Ok(
        SceneCensus {
            born: Default::default(),
            died: Default::default(),
        },
        Default::default(),
        SceneElapsedTime(1.0),
        Vec::new(),
        Default::default(),
    )
}

fn answer(updates: &SceneUpdates, scene: Entity) {
    let sender = updates.sender.clone();
    assert!(sender.try_send((SceneId(scene), reply())).is_ok());
}

fn run_runtime(
    now: Answers,
) -> impl FnMut(ResMut<Runtime>, Res<SceneUpdates>, Res<FrameCount>) + Send + Sync + 'static {
    move |mut runtime, updates, frame| {
        let earlier = runtime.unanswered;
        while let Ok(RendererResponse::Ok(crdt, _, dt)) = runtime.ticks.try_recv() {
            runtime.sent.push((frame.0, crdt, dt));
            runtime.unanswered += 1;
        }
        let answered = match runtime.answers {
            answers if answers == now => runtime.unanswered,
            Answers::BeforeTheNextLoop if now == Answers::BeforeTheLoop => earlier,
            _ => 0,
        };
        runtime.unanswered -= answered;
        for _ in 0..answered {
            answer(&updates, runtime.scene);
        }
    }
}

/// A running portable experience, last sent before the first frame.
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
    context.tick_number = TICK;
    context.last_sent = -FRAME.as_secs_f64();
    world.entity_mut(scene).insert(context);
    (scene, ticks)
}

/// Frames of 5 ms with the scene loop and a movement scene that `answers` its ticks.
fn app(answers: Answers) -> App {
    let mut app = App::new();
    let mut config = AppConfig::default();
    config.graphics.fps_target = 200;
    app.insert_resource(NoRenderApp)
        .add_plugins((
            TimePlugin,
            FrameCountPlugin,
            LoopPacingPlugin,
            MovementScenePlugin,
        ))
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
        .add_event::<SceneProfileEvent>()
        .configure_sets(
            PostUpdate,
            (PostUpdateSets::ColliderUpdate, PostUpdateSets::PlayerUpdate).chain(),
        )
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
        .add_systems(PostUpdate, note_step.in_set(PostUpdateSets::PlayerUpdate))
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
    let step = (context.tick_number, context.last_update_frame);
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
fn a_reply_in_time_is_received_in_the_loop() {
    // the tick is sent before the loop, and not again in it
    for answers in [Answers::BeforeTheLoop, Answers::InTheLoop] {
        let mut app = app(answers);
        let runtime = run(&mut app, 3);
        assert_eq!(runtime.frames_sent(), [0, 1, 2]);
        assert_eq!(runtime.steps, [(TICK + 1, 0), (TICK + 2, 1), (TICK + 3, 2)]);
        let since_the_last: Vec<_> = runtime.sent.iter().map(|(.., dt)| *dt).collect();
        assert!(since_the_last
            .iter()
            .all(|dt| (dt - FRAME.as_secs_f64()).abs() < 1e-6));
        let updates = app.world().resource::<SceneUpdates>();
        assert_eq!(
            updates.skipped_in_flight, 0,
            "no frame of the scene is lost"
        );
    }
}

#[test]
fn a_reply_that_comes_after_the_early_send_was_due_is_left_to_the_loop() {
    let mut app = app(Answers::BeforeTheNextLoop);
    let runtime = run(&mut app, 4);
    assert_eq!(runtime.frames_sent(), [0, 2], "never two ticks in flight");
    let steps = [(TICK, 0), (TICK + 1, 1), (TICK + 1, 1), (TICK + 2, 3)];
    assert_eq!(runtime.steps, steps);
}

/// What the tests above find without each part, as `/late_reply` switches them.
#[test]
fn without_a_part_the_scene_misses_every_other_frame() {
    use measure::Mode;
    let late = [(TICK, 0), (TICK + 1, 1), (TICK + 1, 1), (TICK + 2, 3)];
    for (mode, answers) in [
        (Mode::Off, Answers::BeforeTheLoop),
        (Mode::Off, Answers::AfterTheLoop),
        (Mode::Off, Answers::AfterTheMovementStep),
        (Mode::PollEarly, Answers::BeforeTheLoop),
    ] {
        let mut app = app(answers);
        let mut updates = app.world_mut().resource_mut::<SceneUpdates>();
        updates.movement_scene.measure.next_mode = mode;
        let runtime = run(&mut app, 4);
        assert_eq!(runtime.frames_sent(), [0, 2]);
        assert_eq!(runtime.steps, late);
    }

    let mut app = app(Answers::AfterTheLoop);
    let mut updates = app.world_mut().resource_mut::<SceneUpdates>();
    updates.movement_scene.measure.next_mode = Mode::PollEarly;
    assert_eq!(run(&mut app, 3).frames_sent(), [0, 1, 2]);
}

#[test]
fn a_frozen_scene_is_not_sent_a_tick() {
    let mut app = app(Answers::InTheLoop);
    let scene = app.world().resource::<Runtime>().scene;
    let mut context = app
        .world_mut()
        .get_mut::<RendererSceneContext>(scene)
        .unwrap();
    context.blocked.insert(FROZEN_BLOCK);
    assert!(run(&mut app, 2).sent.is_empty());
}

#[test]
fn a_parcel_scene_that_moves_the_player_is_sent_its_tick_in_the_loop() {
    // an early tick would be answered in its frame's loop
    let mut app = app(Answers::BeforeTheLoop);
    app.world_mut()
        .resource_mut::<SceneUpdates>()
        .movement_scene
        .entity = None;
    let runtime = run(&mut app, 2);
    assert_eq!(runtime.frames_sent(), [0]);
    assert_eq!(runtime.steps, [(TICK, 0), (TICK + 1, 1)]);
}

#[test]
fn the_other_scenes_are_sent_their_ticks_in_the_loop() {
    let mut app = app(Answers::BeforeTheLoop);
    let (other, mut ticks) = running_scene(app.world_mut());
    run(&mut app, 1);
    assert!(ticks.try_recv().is_ok() && ticks.try_recv().is_err());
    assert!(in_flight(app.world(), other));
}

/// The buttons a tick tells the scene went down or up.
fn buttons(tick: &CrdtStore) -> Vec<(PointerEventType, InputAction)> {
    let results = tick.go.get(&SceneComponentId::POINTER_RESULT);
    results
        .and_then(|results| results.0.get(&SceneEntityId::ROOT))
        .into_iter()
        .flatten()
        .map(|entry| {
            let result = PbPointerEventsResult::decode(entry.data.as_slice()).unwrap();
            (result.state(), result.button())
        })
        .collect()
}

#[test]
fn a_key_is_in_the_tick_of_its_frame() {
    let mut app = app(Answers::BeforeTheLoop);
    app.init_resource::<ButtonInput<KeyCode>>()
        .init_resource::<ButtonInput<MouseButton>>()
        .init_resource::<CumulativeAxisData>()
        .init_resource::<CursorLocks>()
        .init_resource::<InputMap>()
        .init_resource::<InputPriorities>()
        .init_resource::<WalkToggle>();
    add_scene_events(&mut app);
    let world = app.world_mut();
    world.spawn((PrimaryUser::default(), GlobalTransform::default()));
    let scene = world.resource::<Runtime>().scene;
    let mut live = world.resource_mut::<LiveScenes>();
    live.scenes.insert(String::new(), scene);
    let source = PortableSource {
        pid: String::new(),
        parent_scene: None,
        ens: None,
        super_user: false,
        kind: PortableKind::Startup,
        realm_name: None,
    };
    let mut portables = world.resource_mut::<PortableScenes>();
    portables.insert(String::new(), source);

    run(&mut app, 1);
    let mut keys = app.world_mut().resource_mut::<ButtonInput<KeyCode>>();
    keys.press(KeyCode::KeyW);
    let runtime = run(&mut app, 1);
    let [(0, first, _), (1, second, _)] = &runtime.sent[..] else {
        panic!("one tick a frame: {:?}", runtime.frames_sent());
    };
    assert!(buttons(first).is_empty());
    let forward = (PointerEventType::PetDown, InputAction::IaForward);
    assert_eq!(buttons(second), [forward]);
    assert_eq!(
        runtime.steps[1],
        (TICK + 2, 1),
        "it moves the player at once"
    );
}

#[test]
fn a_reply_after_the_loop_moves_the_player_in_its_frame() {
    let mut app = app(Answers::AfterTheLoop);
    let runtime = run(&mut app, 3);
    assert_eq!(runtime.frames_sent(), [0, 1, 2]);
    assert_eq!(runtime.steps, [(TICK + 1, 0), (TICK + 2, 1), (TICK + 3, 2)]);
}

#[test]
fn a_reply_that_missed_its_frame_is_taken_before_the_next_ones_queue() {
    let mut app = app(Answers::AfterTheMovementStep);
    let runtime = run(&mut app, 4);
    // the scene is sent every frame's tick, and each reply is received once, for the frame it missed
    assert_eq!(runtime.frames_sent(), [0, 1, 2, 3]);
    let steps = [(TICK, 0), (TICK + 1, 0), (TICK + 2, 1), (TICK + 3, 2)];
    assert_eq!(runtime.steps, steps);
}

#[test]
fn a_scene_that_does_not_answer_is_sent_nothing_more() {
    let mut app = app(Answers::Never);
    let runtime = run(&mut app, 3);
    assert_eq!(runtime.frames_sent(), [0]);
    assert_eq!(runtime.steps, [(TICK, 0); 3]);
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
fn a_parcel_scene_or_one_that_is_gone_leaves_its_reply_to_the_loop() {
    let mut app = app(Answers::Never);
    let world = app.world_mut();
    let scene = world.resource::<Runtime>().scene;
    put_in_flight(world, scene);
    answer(world.resource::<SceneUpdates>(), scene);
    // what `SceneUpdates::movement_scene` holds while a parcel scene moves the player
    world.resource_mut::<SceneUpdates>().movement_scene.entity = None;
    take_late_reply(world);
    assert!(in_flight(world, scene));

    // a reload or a world change: the reply of the old instance only frees its slot
    world.resource_mut::<SceneUpdates>().movement_scene.entity = Some(scene);
    world.despawn(scene);
    take_missed_reply(world);
    assert!(!in_flight(world, scene));
}
