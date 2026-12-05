//! Times `retain_wearables` over avatars that keep their wearables, with every cached wearable
//! past its expiry and still in use. Run in release:
//! `cargo test --release -p collectibles --lib -- --ignored --nocapture --test-threads=1 wearables::bench::`

use std::time::Duration;

use bevy::platform::time::Instant;

use super::*;

fn urn(index: usize) -> CollectibleUrn<Wearable> {
    CollectibleUrn::new(&format!(
        "urn:decentraland:matic:collections-v2:0x{index:040x}:0"
    ))
    .unwrap()
}

/// `avatars` avatars with 10 wearables each out of `cached` cached ones, at a frame after the
/// expiry of every cache entry. Returns the first avatar.
fn world(avatars: usize, cached: usize) -> (World, Entity) {
    let mut world = World::new();
    world.insert_resource(FrameCount(1000));
    let mut collectibles = Collectibles::<Wearable>::default();
    for index in 0..cached {
        collectibles
            .cache
            .insert(urn(index), (500, Handle::default()));
    }
    world.insert_resource(collectibles);
    let spawned: Vec<Entity> = (0..avatars)
        .map(|avatar| {
            let used = (0..10).map(|slot| urn((avatar * 5 + slot) % cached));
            world.spawn(UsedWearables(used.collect())).id()
        })
        .collect();
    (world, spawned[0])
}

/// Runs `retain_wearables` `runs` times after a warm-up of a tenth of them, with `before` ahead
/// of each run and outside the measured time, and prints the mean time of one run.
fn report(
    case: &str,
    world: &mut World,
    cached: usize,
    runs: u32,
    mut before: impl FnMut(&mut World),
) {
    let mut system = IntoSystem::into_system(retain_wearables);
    system.initialize(world);
    let mut elapsed = Duration::ZERO;
    for run in 0..runs / 10 + runs {
        before(world);
        let start = Instant::now();
        system.run((), world);
        if run >= runs / 10 {
            elapsed += start.elapsed();
        }
    }
    assert_eq!(
        world.resource::<Collectibles<Wearable>>().cache.len(),
        cached
    );
    let nanos = elapsed.as_secs_f64() * 1e9 / f64::from(runs);
    println!("bench collectibles | {case} | {nanos:.1} ns per run");
}

#[test]
#[ignore = "benchmark"]
fn retain_wearables_frames() {
    let (mut crowd, first) = world(100, 500);
    report(
        "retain_wearables, 100 avatars of 10 wearables, 500 cached, steady",
        &mut crowd,
        500,
        200_000,
        |_| {},
    );
    report(
        "retain_wearables, 100 avatars of 10 wearables, 500 cached, one avatar changes in each frame",
        &mut crowd,
        500,
        50_000,
        |world| {
            world
                .get_mut::<UsedWearables>(first)
                .unwrap()
                .set_changed();
        },
    );

    let (mut solo, _) = world(1, 10);
    report(
        "retain_wearables, 1 avatar of 10 wearables, 10 cached, steady",
        &mut solo,
        10,
        2_000_000,
        |_| {},
    );
}
