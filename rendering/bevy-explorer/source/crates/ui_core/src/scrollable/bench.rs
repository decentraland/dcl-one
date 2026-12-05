//! Times `update_scrollables` with no scrollable and with 20 scrollables whose content fits, and
//! counts the `Node` and `Scrollable` writes of the steady frames. Run in release:
//! `cargo test --release -p ui_core --lib -- --ignored --nocapture --test-threads=1 scrollable::bench::`

use bevy::platform::time::Instant;

use common::inputs::InputMap;
use input_manager::{CumulativeAxisData, InputPriorities};

use super::*;

/// What `update_scrollables` reads when no scrollable exists: the input resources, the event
/// queues and the primary window.
fn world() -> World {
    let mut world = World::new();
    world.init_resource::<InputMap>();
    world.init_resource::<ButtonInput<MouseButton>>();
    world.init_resource::<ButtonInput<KeyCode>>();
    world.init_resource::<CumulativeAxisData>();
    world.init_resource::<InputPriorities>();
    world.init_resource::<Events<WindowResized>>();
    world.init_resource::<Events<ScrollTargetEvent>>();
    world.init_resource::<Writes>();
    world.spawn((Window::default(), PrimaryWindow));
    world
}

/// A scrollable as large as its content, so it needs no bar.
fn spawn_scrollable(world: &mut World, index: usize) {
    let computed = ComputedNode {
        size: Vec2::new(300.0, 200.0),
        ..Default::default()
    };
    let content = world.spawn((Node::default(), computed)).id();
    world.spawn((
        Scrollable::new(),
        ScrollContent(content),
        computed,
        GlobalTransform::from_xyz(320.0 * index as f32, 100.0, 0.0),
        Interaction::None,
        ComputedNodeTarget::default(),
    ));
}

#[derive(Resource, Default)]
struct Writes(usize);

/// Adds the `Node` and `Scrollable` components written since its last run.
fn count_writes(
    nodes: Query<(), Changed<Node>>,
    scrollables: Query<(), Changed<Scrollable>>,
    mut writes: ResMut<Writes>,
) {
    writes.0 += nodes.iter().count() + scrollables.iter().count();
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
    println!("bench ui_core | {case} | {nanos:.1} ns per run");
}

#[test]
#[ignore = "benchmark"]
fn update_scrollables_frames() {
    let mut empty = world();
    let mut update = started(&mut empty, update_scrollables);
    report(
        "update_scrollables, no scrollable",
        &mut empty,
        &mut update,
        2_000_000,
    );

    let mut world = world();
    for index in 0..20 {
        spawn_scrollable(&mut world, index);
    }
    let mut update = started(&mut world, update_scrollables);
    report(
        "update_scrollables, 20 scrollables, content fits",
        &mut world,
        &mut update,
        1_000_000,
    );

    let mut count = started(&mut world, count_writes);
    count.run((), &mut world);
    world.resource_mut::<Writes>().0 = 0;
    for _ in 0..100 {
        update.run((), &mut world);
        count.run((), &mut world);
    }
    println!(
        "bench ui_core | update_scrollables, 20 scrollables, content fits, 100 runs | {} Node and Scrollable writes",
        world.resource::<Writes>().0
    );
}
