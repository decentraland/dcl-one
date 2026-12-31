//! Times `apply_foot_ik` over rigged avatars on a floor of 30 colliders: avatars that walk (no
//! idle emote, so the IK weight is zero) and avatars that stand idle. Remote cases include camera measurement and selection.
//! At 20 rigs both budgets skip partitioning. Run in release:
//! `cargo test --release -p avatar --lib -- --ignored --nocapture --test-threads=1 foot_ik::bench::`

use std::time::Duration;

use bevy::platform::time::Instant;

use rapier3d_f64::prelude::{ColliderBuilder, Group, InteractionGroups, InteractionTestMode};
use scene_runner::{
    initialize_scene::{LiveScenes, PortableScenes, ScenePointers},
    update_world::mesh_collider::ColliderId,
};

use super::{tests::idle_emote, *};

/// A floor of 30 tiles of 10 m, 6 by 5, with its top at y = 0.15 so the idle IK bends the legs.
fn spawn_floor(world: &mut World) {
    let mut colliders = SceneColliderData::default();
    let group = Group::from_bits_truncate(GROUND_COLLISION_MASK);
    for tile in 0..30u32 {
        let centre = Vec3::new(
            (tile % 6) as f32 * 10.0 - 25.0,
            -0.35,
            (tile / 6) as f32 * 10.0 - 20.0,
        );
        let floor = ColliderBuilder::cuboid(5.0, 0.5, 5.0)
            .translation(centre.as_dvec3().into())
            .collision_groups(InteractionGroups::new(
                group,
                group,
                InteractionTestMode::And,
            ))
            .build();
        colliders.set_collider(
            &ColliderId::new(dcl_component::SceneEntityId::new(10, 0), None, tile),
            floor,
            None,
        );
    }
    world.spawn((GlobalGroundCollider::default(), colliders));
}

fn bone(world: &mut World, name: &str, at: Vec3, parent: Entity) -> Entity {
    world
        .spawn((
            Name::new(name.to_owned()),
            Transform::from_translation(at),
            GlobalTransform::default(),
            ChildOf(parent),
        ))
        .id()
}

/// An avatar at `at` with its hips and two legs of three bones.
fn spawn_avatar(world: &mut World, at: Vec3, idle: bool) -> Entity {
    let avatar = world
        .spawn((
            AvatarShape(Default::default()),
            Transform::from_translation(at),
            GlobalTransform::from_translation(at),
        ))
        .id();
    if idle {
        world.entity_mut(avatar).insert(idle_emote());
    }
    let hips = bone(world, "Avatar_Hips", Vec3::new(0.0, 0.9, 0.0), avatar);
    for (side, x) in [("Left", -0.1), ("Right", 0.1)] {
        let upper = bone(
            world,
            &format!("Avatar_{side}UpLeg"),
            Vec3::new(x, 0.0, 0.0),
            hips,
        );
        let lower = bone(
            world,
            &format!("Avatar_{side}Leg"),
            Vec3::new(0.0, -0.45, -0.05),
            upper,
        );
        bone(
            world,
            &format!("Avatar_{side}Foot"),
            Vec3::new(0.0, -0.35, 0.05),
            lower,
        );
    }
    avatar
}

fn measure(case: &str, avatars: usize, idle: bool, runs: u32, limit: Option<usize>) {
    let mut world = World::new();
    world.init_resource::<FootIkConfig>();
    world.init_resource::<crate::remote_ik::AvatarCamera>();
    world.insert_resource(crate::remote_ik::IkLimit(limit.unwrap_or_default()));
    world.init_resource::<common::structs::AppConfig>();
    world
        .resource_mut::<common::structs::AppConfig>()
        .max_avatars_unlimited = avatars >= crate::remote_ik::IkLimit::default().0;
    world.init_resource::<Time>();
    world.init_resource::<ScenePointers>();
    world.init_resource::<LiveScenes>();
    world.init_resource::<PortableScenes>();
    world
        .resource_mut::<Time>()
        .advance_by(Duration::from_millis(16));
    spawn_floor(&mut world);
    if limit.is_some() {
        world.register_required_components::<common::structs::ForeignAvatar, crate::remote_ik::RemoteDistance>();
        world.register_required_components::<common::structs::ForeignAvatar, crate::remote_ik::RemoteIk>();
        world.spawn((
            common::structs::PrimaryCamera::default(),
            Transform::default(),
        ));
    }
    let columns = if limit.is_some() {
        avatars.isqrt().max(1)
    } else {
        10
    };
    let rows = if limit.is_some() {
        avatars.div_ceil(columns)
    } else {
        10
    };
    let spacing = if limit.is_some() { 1. } else { 2. };
    let spawned: Vec<Entity> = (0..avatars)
        .map(|index| {
            let at = Vec3::new(
                ((index % columns) as f32 - (columns - 1) as f32 * 0.5) * spacing,
                0.0,
                ((index / columns) as f32 - (rows - 1) as f32 * 0.5) * spacing,
            );
            let root = spawn_avatar(&mut world, at, idle);
            if limit.is_some() {
                world
                    .entity_mut(root)
                    .insert(common::structs::ForeignAvatar);
            }
            root
        })
        .collect();

    let mut cache = IntoSystem::into_system(cache_foot_ik_rig);
    cache.initialize(&mut world);
    cache.run((), &mut world);
    assert!(spawned
        .iter()
        .all(|&avatar| world.entity(avatar).contains::<FootIkRig>()));

    let mut distance = IntoSystem::into_system(crate::remote_ik::measure);
    distance.initialize(&mut world);
    let mut ranking = IntoSystem::into_system(crate::remote_ik::rank);
    ranking.initialize(&mut world);
    let mut apply = IntoSystem::into_system(apply_foot_ik);
    apply.initialize(&mut world);
    for _ in 0..runs / 10 {
        if limit.is_some() {
            distance.run((), &mut world);
            ranking.run((), &mut world);
        }
        apply.run((), &mut world);
    }
    let start = Instant::now();
    for _ in 0..runs {
        if limit.is_some() {
            distance.run((), &mut world);
            ranking.run((), &mut world);
        }
        apply.run((), &mut world);
    }
    let nanos = start.elapsed().as_secs_f64() * 1e9 / f64::from(runs);
    println!("bench avatar | apply_foot_ik, {case} | {nanos:.1} ns per run");
}

#[test]
#[ignore = "benchmark"]
fn apply_foot_ik_frames() {
    measure("100 rigged avatars that walk", 100, false, 20_000, None);
    measure("1 rigged avatar that walks", 1, false, 300_000, None);
    measure("100 rigged avatars that stand idle", 100, true, 3_000, None);
}

#[test]
#[ignore = "benchmark"]
fn remote_feet_by_count() {
    for count in [20, 100, 1000] {
        for limit in [0, crate::remote_ik::IkLimit::default().0] {
            measure(
                &format!("{count} remote idle avatars, limit {limit}"),
                count,
                true,
                1000,
                Some(limit),
            );
        }
    }
}
