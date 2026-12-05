//! Times the binding lookup behind `InputManager::is_down` and `handle_system_input_stream`, with
//! the default `InputMap`. Run in release:
//! `cargo test --release -p input_manager --lib -- --ignored --nocapture --test-threads=1 bench::`

use std::hint::black_box;

use bevy::platform::time::Instant;

use super::{tests::world, *};

const SCENE_ACTIONS: [CommonInputAction; 10] = [
    CommonInputAction::IaPointer,
    CommonInputAction::IaPrimary,
    CommonInputAction::IaSecondary,
    CommonInputAction::IaForward,
    CommonInputAction::IaBackward,
    CommonInputAction::IaRight,
    CommonInputAction::IaLeft,
    CommonInputAction::IaJump,
    CommonInputAction::IaWalk,
    CommonInputAction::IaAction3,
];

/// Holds `key` down as it is in the frames after the one that pressed it.
fn hold(world: &mut World, key: KeyCode) {
    let mut keys = world.resource_mut::<ButtonInput<KeyCode>>();
    keys.press(key);
    keys.clear();
}

/// 2,000 queries, each scene action 200 times.
fn query_scene_actions(input_manager: InputManager) {
    for _ in 0..200 {
        for action in SCENE_ACTIONS {
            black_box(input_manager.is_down(black_box(action), InputPriority::Scene));
        }
    }
}

/// 2,000 queries of `IaAny`, which reads every scene binding.
fn query_any_action(input_manager: InputManager) {
    for _ in 0..2000 {
        black_box(input_manager.is_down(black_box(CommonInputAction::IaAny), InputPriority::Scene));
    }
}

fn started<M>(
    world: &mut World,
    system: impl IntoSystem<(), (), M>,
) -> impl System<In = (), Out = ()> {
    let mut system = IntoSystem::into_system(system);
    system.initialize(world);
    system
}

/// Prints the mean time of one run of `system`, after a warm-up of a tenth of `runs`.
fn report(case: &str, world: &mut World, system: &mut impl System<In = (), Out = ()>, runs: u32) {
    for _ in 0..runs / 10 {
        system.run((), world);
    }
    let start = Instant::now();
    for _ in 0..runs {
        system.run((), world);
    }
    let nanos = start.elapsed().as_secs_f64() * 1e9 / f64::from(runs);
    println!("bench input_manager | {case} | {nanos:.1} ns per run");
}

#[test]
#[ignore = "benchmark"]
fn action_queries() {
    let (mut world, _receiver) = world();
    let mut scene_actions = started(&mut world, query_scene_actions);
    let mut any_action = started(&mut world, query_any_action);
    report(
        "2,000 is_down queries of 10 scene actions, no key held",
        &mut world,
        &mut scene_actions,
        20_000,
    );
    report(
        "2,000 is_down queries of IaAny, no key held",
        &mut world,
        &mut any_action,
        2_000,
    );
    hold(&mut world, KeyCode::KeyW);
    report(
        "2,000 is_down queries of 10 scene actions, W held",
        &mut world,
        &mut scene_actions,
        20_000,
    );
}

#[test]
#[ignore = "benchmark"]
fn system_input_stream() {
    let (mut world, mut receiver) = world();
    let mut stream = started(&mut world, handle_system_input_stream);
    report(
        "handle_system_input_stream, no key held",
        &mut world,
        &mut stream,
        2_000_000,
    );

    // B is the emote key: the frame that presses it puts the action in the stream's held set
    world
        .resource_mut::<ButtonInput<KeyCode>>()
        .press(KeyCode::KeyB);
    stream.run((), &mut world);
    hold(&mut world, KeyCode::KeyB);
    assert_eq!(
        receiver.try_recv().ok().map(|event| event.action),
        Some(SystemAction::Emote)
    );
    report(
        "handle_system_input_stream, a system action key held",
        &mut world,
        &mut stream,
        200_000,
    );
}
