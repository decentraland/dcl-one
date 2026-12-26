//! The scenery of the shared spec's cases of the environment: the colliders of the Locomotion Track
//! and its moving platforms, in the clients' own collider set ([`SceneColliderData`]). The numbers
//! are the scene's: `local-harness/replication/track-geometry.mjs` runs the scene's set-up and
//! writes what it builds to `track-geometry.json`, which this module reads.
//!
//! A platform's loop starts at a multiple of its period on the wall clock, as in the scene, and
//! the rig's clock reads zero at such a multiple of every platform's.

use std::sync::LazyLock;

use bevy::{diagnostic::FrameCount, prelude::*};
use dcl_component::{
    proto_components::sdk::components::ColliderLayer,
    transform_and_parent::{DclQuat, DclTranslation},
    SceneEntityId,
};
use rapier3d_f64::prelude::{ColliderBuilder, Group, InteractionGroups, InteractionTestMode};
use scene_runner::{
    update_world::mesh_collider::{
        ColliderId, PreviousColliderTransform, SceneColliderData, GROUND_COLLISION_MASK,
    },
    ContainerEntity,
};
use serde::Deserialize;

const GEOMETRY: &str = include_str!(concat!(
    env!("DCL_ONE_ROOT"),
    "/rendering/bevy-explorer/source/local-harness/replication/track-geometry.json"
));

/// The scenery as the file has it: metres of the world with `z` north, rotations as `x y z w`,
/// milliseconds.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Geometry {
    #[serde(rename = "about")]
    _about: String,
    #[serde(rename = "scene")]
    _scene: Scene,
    boxes: Vec<Solid>,
    platforms: Vec<Platform>,
}

/// Where the file's numbers come from.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scene {
    #[serde(rename = "repository")]
    _repository: String,
    #[serde(rename = "commit")]
    _commit: String,
    #[serde(rename = "path")]
    _path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Solid {
    at: [f32; 3],
    size: [f32; 3],
    turn: [f32; 4],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Platform {
    size: [f32; 3],
    every_ms: f64,
    legs: Vec<Leg>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Leg {
    ms: f64,
    from: [f32; 3],
    to: [f32; 3],
    turn_from: [f32; 4],
    turn_to: [f32; 4],
}

static TRACK: LazyLock<Geometry> =
    LazyLock::new(|| serde_json::from_str(GEOMETRY).expect("track-geometry.json parses"));

/// A place of the spec (`z` north) in the engine's world (`-z` north).
pub(super) fn engine_place([x, y, z]: [f32; 3]) -> Vec3 {
    DclTranslation([x, y, z]).to_bevy_translation()
}

/// A rotation of the spec's world in the engine's.
fn engine_turn(turn: [f32; 4]) -> Quat {
    DclQuat(turn).to_bevy_quat().normalize()
}

impl Platform {
    /// Where the platform's box is `t` seconds past the start of a loop, as the engine's tween of
    /// the scene moves it along each leg.
    fn at(&self, t: f64) -> Transform {
        let mut ms = (t * 1000.0).rem_euclid(self.every_ms);
        let mut legs = self.legs.iter().peekable();
        while let Some(leg) = legs.next() {
            if ms <= leg.ms || legs.peek().is_none() {
                let share = (ms / leg.ms).min(1.0) as f32;
                let turn = engine_turn(leg.turn_from).slerp(engine_turn(leg.turn_to), share);
                return Transform {
                    translation: tween::moved_to(
                        engine_place(leg.from),
                        engine_place(leg.to),
                        share,
                    ),
                    rotation: turn,
                    scale: Vec3::from(self.size),
                };
            }
            ms -= leg.ms;
        }
        unreachable!("a platform has a leg")
    }
}

/// The periods of the platforms, milliseconds.
#[cfg(test)]
pub(super) fn platform_periods() -> Vec<f64> {
    TRACK.platforms.iter().map(|p| p.every_ms).collect()
}

/// The scenery in a world: the scene's colliders under one entity, and the floor of its parcels,
/// which belongs to no scene, under another.
pub(super) struct Placed {
    pub scene: Entity,
    pub floor: Entity,
    platforms: Vec<(Entity, ColliderId)>,
}

fn id(index: usize) -> ColliderId {
    ColliderId::new(
        SceneEntityId {
            id: 512 + index as u16,
            generation: 0,
        },
        None,
        0,
    )
}

fn add_box(
    colliders: &mut SceneColliderData,
    id: &ColliderId,
    owner: Entity,
    at: Transform,
    layers: u32,
) {
    let layers = Group::from_bits_truncate(layers);
    let solid = ColliderBuilder::cuboid(0.5, 0.5, 0.5)
        .collision_groups(InteractionGroups::new(
            layers,
            layers,
            InteractionTestMode::And,
        ))
        .build();
    colliders.set_collider(id, solid, Some(owner));
    colliders.update_collider_transform(id, &at.into());
}

/// Puts the scenery in `world` with its platforms where they are at `t`.
pub(super) fn place(world: &mut World, t: f64) -> Placed {
    let physics = ColliderLayer::ClPhysics as u32;
    let scene = world.spawn_empty().id();
    let mut colliders = SceneColliderData::default();
    for (i, solid) in TRACK.boxes.iter().enumerate() {
        let at = Transform {
            translation: engine_place(solid.at),
            rotation: engine_turn(solid.turn),
            scale: Vec3::from(solid.size),
        };
        add_box(&mut colliders, &id(i), scene, at, physics);
    }
    let platforms = TRACK
        .platforms
        .iter()
        .enumerate()
        .map(|(i, platform)| {
            let id = id(TRACK.boxes.len() + i);
            let at = platform.at(t);
            let entity = world
                .spawn((
                    at,
                    GlobalTransform::from(at),
                    ContainerEntity {
                        container: scene,
                        root: scene,
                        container_id: SceneEntityId::ROOT,
                    },
                ))
                .id();
            add_box(&mut colliders, &id, entity, at, physics);
            (entity, id)
        })
        .collect();
    colliders.forget_appeared();
    world.entity_mut(scene).insert(colliders);

    // the floor of the parcels, the client's terrain at height 0 under a scene: the player stands
    // on it, and a scene's casts that ask the world meet it as they meet the scenes' colliders
    // (`SceneColliderData::set_ground_heightfield`)
    let floor = world.spawn_empty().id();
    let mut colliders = SceneColliderData::default();
    let at = Transform::from_xyz(400.0, -0.5, -704.0).with_scale(Vec3::new(400.0, 1.0, 400.0));
    add_box(
        &mut colliders,
        &id(0),
        floor,
        at,
        physics | GROUND_COLLISION_MASK,
    );
    colliders.forget_appeared();
    world.entity_mut(floor).insert(colliders);
    Placed {
        scene,
        floor,
        platforms,
    }
}

impl Placed {
    /// Moves the platforms to where they are at `t`, as `update_collider_transforms` moves the
    /// colliders whose entities moved: a platform that moved keeps where it was on the frame
    /// before, for what stands on it.
    pub fn move_platforms(&self, world: &mut World, t: f64) {
        let frame = world.resource::<FrameCount>().0;
        for ((entity, id), platform) in self.platforms.iter().zip(&TRACK.platforms) {
            let at = platform.at(t);
            if *world.get::<Transform>(*entity).expect("a platform") == at {
                continue;
            }
            let moved = GlobalTransform::from(at);
            let was = world
                .get_mut::<SceneColliderData>(self.scene)
                .expect("the scene's colliders")
                .update_collider_transform(id, &moved);
            let mut platform = world.entity_mut(*entity);
            platform.insert((at, moved));
            if let Some(was) = was {
                platform.insert(PreviousColliderTransform {
                    prev_transform: was.into(),
                    updated: frame,
                });
            }
        }
    }

    /// Whether `entity` is one of the platforms.
    pub fn is_platform(&self, entity: Entity) -> bool {
        self.platforms
            .iter()
            .any(|(platform, _)| *platform == entity)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// a platform runs its legs end to end and starts again where it began, with no jump between
    /// two moments of its loop
    #[test]
    fn a_platform_runs_its_loop_without_a_jump() {
        assert!(TRACK.boxes.len() > 50 && TRACK.platforms.len() == 6);
        for platform in &TRACK.platforms {
            let length: f64 = platform.legs.iter().map(|leg| leg.ms).sum();
            assert!((length - platform.every_ms).abs() < 0.1, "{length} ms");
            let secs = platform.every_ms / 1000.0;
            let fastest = platform
                .legs
                .iter()
                .map(|leg| {
                    f64::from(engine_place(leg.from).distance(engine_place(leg.to))) / leg.ms
                        * 1000.0
                })
                .fold(0.0, f64::max);
            assert!(fastest <= 5.01, "{fastest} m/s");
            let steps = 2000;
            let step = secs / f64::from(steps);
            for i in 0..=steps {
                let (a, b) = (
                    platform.at(f64::from(i) * step),
                    platform.at(f64::from(i + 1) * step),
                );
                let moved = (b.translation - a.translation).length();
                assert!(
                    f64::from(moved) <= fastest * step + 1e-3,
                    "{moved} m at {i}"
                );
                let turned = a.rotation.angle_between(b.rotation);
                assert!(
                    f64::from(turned) <= 2.0 * step + 2e-3,
                    "{turned} rad at {i}"
                );
            }
        }
    }

    /// the first platform of the track stands a second at its south end, takes ten to the north,
    /// 20 m on, and comes back, as the case of the ride counts on
    #[test]
    fn the_ride_goes_north_and_back() {
        let ride = &TRACK.platforms[0];
        let z = |t: f64| ride.at(t).translation.z;
        assert_eq!((z(0.5), z(11.5)), (-644.0, -664.0));
        assert!((z(6.0) + 654.0).abs() < 1e-3 && (z(17.0) + 654.0).abs() < 1e-3);
        assert_eq!(z(22.5), z(0.5));
    }
}
