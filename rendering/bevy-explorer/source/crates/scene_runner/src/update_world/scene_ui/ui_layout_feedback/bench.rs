//! Times `write_ui_layout_feedback` over scenes whose named UI nodes stay in place, and with one
//! node that moves in every frame. Run in release:
//! `cargo test --release -p scene_runner --lib -- --ignored --nocapture --test-threads=1 ui_layout_feedback::bench::`

use std::time::Duration;

use bevy::platform::time::Instant;

use bevy::platform::collections::HashSet;
use dcl_component::proto_components::sdk::components::PbUiTransform;
use dcl_types::SceneId;

use super::{tests::ui_node, *};

const NODE_SIZE: Vec2 = Vec2::new(100.0, 40.0);

/// A scene with `nodes` named UI nodes under its UI root. Returns the UI entity of its first node.
fn spawn_scene(world: &mut World, index: usize, nodes: usize) -> Entity {
    let root_node = ui_node(world, Vec2::new(1000.0, 600.0), NODE_SIZE, None);
    let root = world.spawn_empty().id();
    let mut scene = RendererSceneContext::new(
        SceneId::DUMMY,
        format!("hash-{index}"),
        "storage_root".to_owned(),
        false,
        0,
        "title".to_owned(),
        IVec2::new(index as i32, 0),
        HashSet::from_iter([IVec2::new(index as i32, 0)]),
        vec![],
        Default::default(),
        vec![],
        root,
        0.0,
        false,
        "sdk_version",
        false,
        false,
    );
    let mut first = None;
    for node in 0..nodes {
        let id = SceneEntityId::new(512 + node as u16, 0);
        let center = Vec2::new(
            60.0 + 110.0 * (node % 10) as f32,
            30.0 + 50.0 * (node / 10) as f32,
        );
        let ui_entity = ui_node(world, center, NODE_SIZE, Some(root_node));
        first.get_or_insert(ui_entity);
        let named = world
            .spawn((
                SceneEntity {
                    root,
                    scene_id: SceneId::DUMMY,
                    id,
                },
                UiLink {
                    ui_entity,
                    ..Default::default()
                },
                UiTransform::from(PbUiTransform {
                    element_id: Some(format!("node-{node}")),
                    ..Default::default()
                }),
            ))
            .id();
        scene.associate_bevy_entity(id, named);
    }
    world.entity_mut(root).insert((
        UiLink {
            ui_entity: root_node,
            ..Default::default()
        },
        scene,
    ));
    first.unwrap_or(root_node)
}

/// Runs `system` `runs` times after a warm-up of a tenth of them, with `before` ahead of each run
/// and outside the measured time, and prints the mean time of one run.
fn report(
    case: &str,
    world: &mut World,
    system: &mut impl System<In = (), Out = ()>,
    runs: u32,
    mut before: impl FnMut(&mut World, u32),
) {
    let mut elapsed = Duration::ZERO;
    for run in 0..runs / 10 + runs {
        before(world, run);
        let start = Instant::now();
        system.run((), world);
        if run >= runs / 10 {
            elapsed += start.elapsed();
        }
    }
    let nanos = elapsed.as_secs_f64() * 1e9 / f64::from(runs);
    println!("bench scene_runner | {case} | {nanos:.1} ns per run");
}

fn measure(label: &str, scenes: usize, nodes: usize, runs: u32) {
    let mut world = World::new();
    let mut moved = None;
    for scene in 0..scenes {
        moved = Some(spawn_scene(&mut world, scene, nodes));
    }
    let mut system = IntoSystem::into_system(write_ui_layout_feedback);
    system.initialize(&mut world);
    report(
        &format!("{label}, steady"),
        &mut world,
        &mut system,
        runs,
        |_, _| {},
    );
    let Some(moved) = moved else {
        return;
    };
    report(
        &format!("{label}, one node moves in each frame"),
        &mut world,
        &mut system,
        runs,
        |world, run| {
            let x = if run % 2 == 0 { 70.0 } else { 80.0 };
            *world.get_mut::<GlobalTransform>(moved).unwrap() =
                GlobalTransform::from_xyz(x, 30.0, 0.0);
        },
    );
    let reported = world
        .query::<&RendererSceneContext>()
        .iter(&world)
        .filter(|context| {
            context
                .crdt_store
                .get(
                    SceneComponentId::UI_LAYOUT_FEEDBACK,
                    CrdtType::LWW_ENT,
                    SceneEntityId::new(512, 0),
                )
                .is_some()
        })
        .count();
    assert_eq!(reported, scenes);
}

#[test]
#[ignore = "benchmark"]
fn write_ui_layout_feedback_frames() {
    measure("write_ui_layout_feedback, no named node", 0, 0, 2_000_000);
    measure(
        "write_ui_layout_feedback, 1 scene of 5 named nodes",
        1,
        5,
        500_000,
    );
    measure(
        "write_ui_layout_feedback, 10 scenes of 100 named nodes",
        10,
        100,
        5_000,
    );
}
