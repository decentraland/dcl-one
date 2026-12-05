//! Times the proximity lookup `closest_point_to_entity` over entities with two 64-triangle mesh
//! colliders each, and the insert and remove of colliders. Run in release:
//! `cargo test --release -p scene_runner --lib -- --ignored --nocapture --test-threads=1 mesh_collider::bench::`

use std::hint::black_box;

use bevy::platform::time::Instant;

use super::*;

const POINTER: u32 = ColliderLayer::ClPointer as u32;
/// The reach of the lookup, in metres.
const REACH: f32 = 10.0;

fn entity_id(index: usize) -> SceneEntityId {
    SceneEntityId::new(512 + index as u16, 0)
}

/// Where entity `index` stands: a grid with 4 m between entities.
fn position(index: usize) -> Vec3 {
    Vec3::new((index % 20) as f32 * 4.0, 0.0, (index / 20) as f32 * 4.0)
}

/// A 2 m by 2 m sheet of 4 by 8 quads, 64 triangles, with a small ripple.
fn mesh(centre: Vec3) -> Collider {
    let mut vertices = Vec::new();
    for z in 0..=8u32 {
        for x in 0..=4u32 {
            let ripple = if (x + z) % 2 == 0 { 0.0 } else { 0.05 };
            vertices.push(Point::new(
                f64::from(x) * 0.5 - 1.0,
                ripple,
                f64::from(z) * 0.25 - 1.0,
            ));
        }
    }
    let mut triangles = Vec::new();
    for z in 0..8u32 {
        for x in 0..4u32 {
            let corner = z * 5 + x;
            triangles.push([corner, corner + 1, corner + 5]);
            triangles.push([corner + 1, corner + 6, corner + 5]);
        }
    }
    assert_eq!(triangles.len(), 64);
    let group = Group::from_bits_truncate(POINTER);
    ColliderBuilder::new(SharedShape::trimesh(vertices, triangles).unwrap())
        .translation(centre.as_dvec3().into())
        .collision_groups(InteractionGroups::new(
            group,
            group,
            InteractionTestMode::And,
        ))
        .build()
}

/// `entities` entities with two mesh colliders each, the second 1 m above the first.
fn scene(entities: usize) -> SceneColliderData {
    let mut colliders = SceneColliderData::default();
    for entity in 0..entities {
        for (index, lift) in [(0, 0.0), (1, 1.0)] {
            colliders.set_collider(
                &ColliderId::new(entity_id(entity), None, index),
                mesh(position(entity) + Vec3::Y * lift),
                None,
            );
        }
    }
    colliders
}

/// The closest point of `entity` to `origin` when it is within `REACH`.
fn nearest(
    colliders: &SceneColliderData,
    origin: Vec3,
    entity: SceneEntityId,
) -> Option<(Vec3, ColliderId)> {
    colliders.closest_point_to_entity(origin, entity, POINTER, REACH)
}

/// Prints the mean time of one run of `run`, after a warm-up of a tenth of `runs`.
fn report(case: &str, runs: u32, mut run: impl FnMut()) {
    for _ in 0..runs / 10 {
        run();
    }
    let start = Instant::now();
    for _ in 0..runs {
        run();
    }
    let nanos = start.elapsed().as_secs_f64() * 1e9 / f64::from(runs);
    println!("bench scene_runner | {case} | {nanos:.1} ns per run");
}

/// One lookup for each entity, from a point `offset` away from it.
fn lookups(colliders: &SceneColliderData, entities: usize, offset: Vec3, expect_hit: bool) {
    for entity in 0..entities {
        let found = nearest(
            black_box(colliders),
            position(entity) + offset,
            entity_id(entity),
        );
        assert_eq!(black_box(found).is_some(), expect_hit);
    }
}

#[test]
#[ignore = "benchmark"]
fn proximity_lookups() {
    let near = Vec3::new(0.0, 2.5, 0.0);
    let far = Vec3::new(0.0, 50.0, 0.0);

    let large = scene(200);
    report(
        "closest_point_to_entity, 200 entities of 2 mesh colliders, 200 lookups 1.5 m away",
        20_000,
        || lookups(&large, 200, near, true),
    );
    report(
        "closest_point_to_entity, 200 entities of 2 mesh colliders, 200 lookups out of reach",
        20_000,
        || lookups(&large, 200, far, false),
    );

    let small = scene(2);
    report(
        "closest_point_to_entity, 2 entities of 2 mesh colliders, 2 lookups out of reach",
        2_000_000,
        || lookups(&small, 2, far, false),
    );
}

#[test]
#[ignore = "benchmark"]
fn collider_insert_and_remove() {
    let mut colliders = SceneColliderData::default();
    let meshes: Vec<Collider> = (0..100).map(|index| mesh(position(index))).collect();
    report("100 mesh colliders inserted and removed", 5_000, || {
        for (index, mesh) in meshes.iter().enumerate() {
            colliders.set_collider(
                &ColliderId::new(entity_id(index), None, 0),
                mesh.clone(),
                None,
            );
        }
        for index in 0..meshes.len() {
            colliders.remove_collider(&ColliderId::new(entity_id(index), None, 0));
        }
    });
}
