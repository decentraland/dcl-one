//! A key script's player on the [`scenery`]: what moves it on a frame is the client's own step of
//! the local player (`user_input`'s [`player_step`]: the carry of a platform, the way out of a
//! collider, the sweep, the ground under it), run in a world with the scenery's colliders.
//!
//! What asks for its velocity in the client is the movement scene, TypeScript that runs in a scene
//! runtime of its own, which a test of this crate has none of. [`Walker`] stands in for its ground
//! half, by the scene's own constants and rules (`movement-scene/src/ground.ts`, `vertical.ts` and
//! `horizontal.ts`): what counts as ground, the speed by the slope, following the ground and
//! snapping down to it, the climb of a step, the stop at a wall and before a steep slope, leaving
//! an edge, the fall and the cut that ends it on the ground.
//!
//! Where it differs from a live client:
//! - the scene answers every frame, in that frame; a live scene misses some, and the engine then
//!   applies its last answer again, so a climb or a landing can run a frame long;
//! - the platforms' scene ticks every frame, for exactly the frame's length, so the carry is the
//!   platform's own velocity; [`super::scene_ticks`] then gives the sender what a live client reads
//!   of it, some of whose ticks are answered a frame late;
//! - there are no jumps, no slide down a face too steep to stand on and no landing stun: no case of
//!   the environment has one;
//! - the facing's turn and the clips are the rig's own for every key script
//!   ([`super::source`]).
//!
//! [`scenery`]: super::scenery

use std::time::Duration;

use bevy::{
    diagnostic::{DiagnosticsStore, FrameCount},
    ecs::schedule::ExecutorKind,
    prelude::*,
};
use common::{
    dynamics::{
        walkable, MAX_GROUND_INCLINE, PLAYER_COLLIDER_OVERLAP, PLAYER_COLLIDER_RADIUS as R,
    },
    structs::{
        AppConfig, AvatarDynamicState, EngineMovementControl, GroundCarry, PlayerTeleported,
        PrimaryPlayerRes, PrimaryUser,
    },
};
use dcl_component::proto_components::sdk::components::ColliderLayer;
use dcl_types::SceneId;
use scene_runner::{
    initialize_scene::{LiveScenes, PointerResult, PortableScenes, ScenePointers},
    renderer_context::RendererSceneContext,
    update_world::mesh_collider::SceneColliderData,
    vec3_to_parcel,
};
use user_input::avatar_movement::{
    init_player_step, player_step, ActivePlayerComponent, AvatarMovement, FromConfig,
    GroundCollider, MAX_SCENE_SPEED,
};

use super::{
    scenery::{self, Placed},
    source::{GRAVITY, SOURCE_FRAME},
};

// the movement scene's constants (`movement-scene/src/constants.ts`, `vertical.ts`)
const GROUNDED_HEIGHT: f32 = 0.05;
const SLOPE_SPEED_FACTOR: f32 = 0.35;
const SLOPE_SPEED_MAX_ANGLE: f32 = 55.0;
const MAX_STEP_HEIGHT: f32 = 0.45;
const MIN_STEP_HEIGHT: f32 = 0.05;
const STEP_UP_PLAN_SPEED: f32 = 5.5;
const STEP_UP_REACH_TIME: f32 = 0.1;
const STEP_UP_TIME: f32 = 0.1;
const GROUND_SNAP_STEP_DROP: f32 = 0.15;
const GROUND_CAST_RANGE: f32 = 3.6;
const FWD_CAST_LENGTH: f32 = 1.3;
const LANDING_CAST_INSET: f32 = 0.05;
const LANDING_CAST_SLACK: f32 = 0.4;
const LANDING_CAST_HEIGHT: f32 = MAX_STEP_HEIGHT + 0.1;
const WALL_CONTACT_DISTANCE: f32 = 0.02;
const SNAP_MIN: f32 = 1e-3;
const JUMP_COYOTE_TIME: f32 = 0.14;

/// The tangent of a face's angle, by the height of its unit normal.
fn slope_of(normal: Vec3) -> f32 {
    if normal.y > 0.0 {
        (1.0 - normal.y * normal.y).max(0.0).sqrt() / normal.y
    } else {
        f32::INFINITY
    }
}

#[derive(Clone, Copy)]
struct Hit {
    length: f32,
    normal: Vec3,
}

impl Hit {
    /// The hit of a cast down from the lower sphere's centre is ground to stand on.
    fn grounds(&self) -> bool {
        self.length < R + GROUNDED_HEIGHT && walkable(self.normal.as_dvec3())
    }
}

/// What the movement scene's casts find on a frame, before the player moves.
#[derive(Clone, Copy)]
struct Casts {
    /// The capsule, down.
    capsule: Option<Hit>,
    /// The feet above what the capsule meets, or above the floor.
    distance: f32,
    /// The normal of what the capsule stands on; zero in the air.
    normal: Vec3,
    /// The ray down from the centre: the feet above what it meets, and its normal.
    ray: Option<(f32, Vec3)>,
    /// The capsule, along the facing.
    ahead: Option<Hit>,
    /// The tread past the face ahead: its height above the feet, and whether it can be stood on.
    tread: Option<(f32, bool)>,
    /// The distance ahead the cast onto the tread was placed at.
    tread_from: f32,
}

impl Casts {
    fn walkable_ray(&self) -> Option<(f32, Vec3)> {
        self.ray.filter(|(_, normal)| walkable(normal.as_dvec3()))
    }

    /// The centre of the player is over the ground it stands on.
    fn centre_on_ground(&self) -> bool {
        self.walkable_ray()
            .is_some_and(|(below, _)| below - self.distance.max(0.0) <= GROUND_SNAP_STEP_DROP)
    }

    /// The step ahead to climb, by its height above the feet; `None` for no step.
    fn step(&self) -> Option<f32> {
        let ahead = self.ahead.filter(|hit| !walkable(hit.normal.as_dvec3()))?;
        let past = self.tread_from + LANDING_CAST_INSET - ahead.length;
        if past <= 0.0 || past > LANDING_CAST_INSET + LANDING_CAST_SLACK {
            return None;
        }
        let (height, _) = self.tread.filter(|(_, walkable)| *walkable)?;
        let rise = height + self.distance.max(0.0);
        (MIN_STEP_HEIGHT..=MAX_STEP_HEIGHT + 1e-3)
            .contains(&rise)
            .then_some(height)
    }

    /// The face ahead too steep to walk, no step: its unit normal across the ground and how far
    /// the capsule is from it.
    fn face(&self) -> Option<(Vec3, f32, f32)> {
        let ahead = self.ahead.filter(|hit| !walkable(hit.normal.as_dvec3()))?;
        if self.step().is_some() {
            return None;
        }
        let across = ahead.normal.with_y(0.0).try_normalize()?;
        Some((across, ahead.length, ahead.normal.y))
    }
}

/// A climb under way.
#[derive(Clone, Copy)]
struct Climb {
    /// The feet's height on the tread.
    to: f32,
    speed: f32,
    /// The feet's height on the frame before.
    was: f32,
    /// How many frames in a row it has not risen.
    stalls: u32,
}

/// Where a frame left the player, and what its client's components then hold.
pub(super) struct Stepped {
    pub pos: Vec3,
    pub yaw: f32,
    /// `AvatarDynamicState::velocity`.
    pub vel: Vec3,
    /// `GroundCarry::velocity`.
    pub carry: Vec3,
    /// `AvatarDynamicState::ground_height`.
    pub ground_height: f32,
    pub jump_in_flight: bool,
    /// The player stands on a platform.
    pub on_platform: bool,
    /// The speed across the ground the movement scene asked for, cut by what is ahead: its clips
    /// follow it.
    pub asked: f32,
    /// The scene plays the fall: it starts its jump clip once a player that left the ground can no
    /// longer jump off it, and plays the fall until the landing.
    pub falls: bool,
}

pub(super) struct Walker {
    world: World,
    step: Schedule,
    player: Entity,
    placed: Placed,
    pos: Vec3,
    before: Vec3,
    casts: Option<Casts>,
    grounded: bool,
    was_grounded: bool,
    /// The height of the ground the player stood on on the frame before, and the slope under it.
    stood_on: Option<f32>,
    stood_slope: f32,
    slope_factor: f32,
    climb: Option<Climb>,
    snap: f32,
    /// The scene's own speed of the fall, and how long before this frame the player left the
    /// ground, seconds.
    fall: f32,
    aloft: Option<f32>,
    /// The velocity the scene asked for on the frame before.
    asked: Vec3,
    /// How far ahead the cast onto the tread is placed for the next frame.
    tread_at: f32,
    /// When the platforms were placed last, seconds.
    placed_at: f64,
}

impl Walker {
    /// A player standing at `pos` as the platforms are at `t`.
    pub fn new(pos: Vec3, t: f64) -> Self {
        let mut world = World::new();
        world.init_resource::<Time>();
        world.init_resource::<FrameCount>();
        world.init_resource::<DiagnosticsStore>();
        world.init_resource::<PortableScenes>();
        world.init_resource::<Events<PlayerTeleported>>();
        world.insert_resource(EngineMovementControl {
            // the player's movement answers from before the first frame
            accept_movement_after: -1.0,
            ..Default::default()
        });
        init_player_step(&mut world);
        let placed = scenery::place(&mut world, t);
        Self::register(&mut world, placed.scene, pos);
        let player = world
            .spawn((
                Transform::from_translation(pos),
                GlobalTransform::from_translation(pos),
                AvatarDynamicState::default(),
                PrimaryUser::default(),
                GroundCollider::default(),
                ActivePlayerComponent::<AvatarMovement>::from_config(&AppConfig::default()),
            ))
            .id();
        world.insert_resource(PrimaryPlayerRes(player));
        let mut step = Schedule::default();
        step.set_executor_kind(ExecutorKind::SingleThreaded);
        step.add_systems(player_step());
        Self {
            world,
            step,
            player,
            placed,
            pos,
            before: pos,
            casts: None,
            grounded: true,
            was_grounded: true,
            stood_on: None,
            stood_slope: 0.0,
            slope_factor: 1.0,
            climb: None,
            snap: 0.0,
            fall: 0.0,
            aloft: None,
            asked: Vec3::ZERO,
            tread_at: 0.0,
            placed_at: t,
        }
    }

    /// Makes `scene` the live scene of the parcels around `pos`: the player is carried only by the
    /// ground of a scene it is in.
    fn register(world: &mut World, scene: Entity, pos: Vec3) {
        const HASH: &str = "track";
        let base = vec3_to_parcel(pos);
        let mut pointers = ScenePointers::default();
        let around = -10..=10;
        let parcels: Vec<IVec2> = around
            .clone()
            .flat_map(|x| around.clone().map(move |y| base + IVec2::new(x, y)))
            .collect();
        for parcel in &parcels {
            pointers.insert(
                *parcel,
                PointerResult::Exists {
                    hash: HASH.to_owned(),
                    urn: None,
                },
            );
        }
        let mut live = LiveScenes::default();
        live.scenes.insert(HASH.to_owned(), scene);
        world.insert_resource(pointers);
        world.insert_resource(live);
        world.entity_mut(scene).insert(RendererSceneContext::new(
            SceneId(scene),
            HASH.to_owned(),
            String::new(),
            false,
            0,
            String::new(),
            base,
            parcels.into_iter().collect(),
            Vec::new(),
            Default::default(),
            Vec::new(),
            scene,
            0.0,
            false,
            "",
            false,
            false,
        ));
    }

    /// The casts of the movement scene, which ask the world: each gives the nearest of what it
    /// meets of the scene's physics colliders and of the floor.
    fn cast(&mut self, facing: Vec3) -> Casts {
        let (pos, tread_from) = (self.pos, self.tread_at);
        let mut sets = self.world.query::<&mut SceneColliderData>();
        let [mut scene, mut floor] = sets
            .get_many_mut(&mut self.world, [self.placed.scene, self.placed.floor])
            .expect("the colliders of the scene and of the floor");
        let mask = ColliderLayer::ClPhysics as u32;
        let centre = pos + Vec3::Y * R;
        let mut capsule = |from: Vec3, way: Vec3, reach: f32| {
            [&mut scene, &mut floor]
                .into_iter()
                .filter_map(|colliders| {
                    colliders.cast_avatar_nearest(
                        from.as_dvec3(),
                        way.as_dvec3(),
                        f64::from(reach),
                        mask,
                        false,
                        false,
                        Default::default(),
                        -PLAYER_COLLIDER_OVERLAP,
                    )
                })
                .min_by(|a, b| a.toi.total_cmp(&b.toi))
                .map(|hit| Hit {
                    length: hit.toi,
                    normal: hit.normal,
                })
        };
        let down = capsule(centre, Vec3::NEG_Y, R + GROUND_CAST_RANGE);
        let ahead = capsule(pos, facing, FWD_CAST_LENGTH);
        let mut ray = |from: Vec3, reach: f32| {
            [&mut scene, &mut floor]
                .into_iter()
                .filter_map(|colliders| {
                    colliders.cast_ray_nearest(from, Vec3::NEG_Y, reach, mask, true, false, None)
                })
                .min_by(|a, b| a.toi.total_cmp(&b.toi))
                .map(|hit| (hit.toi, hit.normal))
        };
        let below = ray(centre, R + GROUND_CAST_RANGE);
        let tread = ray(
            pos + Vec3::Y * LANDING_CAST_HEIGHT + facing * (R + LANDING_CAST_INSET + tread_from),
            LANDING_CAST_HEIGHT + FWD_CAST_LENGTH * MAX_GROUND_INCLINE.tan(),
        );
        Casts {
            capsule: down,
            distance: down.map_or(pos.y, |hit| (hit.length - R).min(pos.y)),
            normal: down.map_or(Vec3::ZERO, |hit| hit.normal),
            ray: below.map(|(length, normal)| (length - R, normal)),
            ahead,
            tread: tread.map(|(length, normal)| {
                (
                    LANDING_CAST_HEIGHT - length,
                    length > 1e-4 && walkable(normal.as_dvec3()),
                )
            }),
            tread_from,
        }
    }

    /// The first half of the movement scene's answer to a frame of `dt` seconds, for the player
    /// facing `yaw` with its keys asking for the direction `way` (zero for none): whether it is on
    /// the ground, and the share of its gait's speed the slope leaves it.
    pub fn sense(&mut self, yaw: f32, way: Vec3, dt: f32) -> (bool, f32) {
        let facing = Quat::from_rotation_y(yaw) * Vec3::NEG_Z;
        let mut casts = self.cast(facing);
        self.tread_at = casts.ahead.map_or(0.0, |hit| hit.length);
        self.was_grounded = self.grounded;
        let on_floor = self.pos.y < 0.01;
        self.grounded = on_floor
            || casts.capsule.is_some_and(|hit| hit.grounds())
            || casts.ray.is_some_and(|(below, normal)| {
                Hit {
                    length: below + R,
                    normal,
                }
                .grounds()
            });
        if on_floor {
            casts.normal = Vec3::Y;
        } else if !self.grounded {
            casts.normal = Vec3::ZERO;
        }

        self.step_up(&casts, facing, way, dt);
        let supported = casts.centre_on_ground() && self.drop_is_no_step(&casts);
        self.leave_edge(&casts, supported, dt);
        self.snap = 0.0;
        if self.climb.is_none() && self.was_grounded && supported {
            let to = if walkable(casts.normal.as_dvec3()) {
                casts.distance
            } else {
                casts.ray.map_or(0.0, |(below, _)| below)
            };
            if to > SNAP_MIN {
                self.snap = to;
                self.grounded = true;
            }
        }
        if !self.grounded {
            self.climb = None;
        }
        self.aloft = (!self.grounded).then(|| self.aloft.map_or(0.0, |secs| secs + dt));

        // the slope along the move, by the ground the capsule stands on, else under the centre
        let ground = if walkable(casts.normal.as_dvec3()) {
            Some(casts.normal)
        } else {
            casts.walkable_ray().map(|(_, normal)| normal)
        };
        if let Some(n) = ground.filter(|_| self.grounded && way != Vec3::ZERO) {
            let along = way.x * n.x + way.z * n.z;
            let across = Vec2::new(way.x - along * n.x, way.z - along * n.z).length();
            let angle = (-along * n.y).atan2(across).to_degrees();
            self.slope_factor = 1.0
                - SLOPE_SPEED_FACTOR * angle.clamp(-SLOPE_SPEED_MAX_ANGLE, SLOPE_SPEED_MAX_ANGLE)
                    / SLOPE_SPEED_MAX_ANGLE;
        }
        self.casts = Some(casts);
        (self.grounded, self.slope_factor)
    }

    /// The ground under the centre is no further below the ground of the frame before than its
    /// slope explains: not the edge of a step.
    fn drop_is_no_step(&self, casts: &Casts) -> bool {
        let Some(stood_on) = self.stood_on else {
            return true;
        };
        let Some((below, normal)) = casts.ray else {
            return false;
        };
        let slope = slope_of(normal).max(self.stood_slope);
        let travelled = (self.pos - self.before).xz().length();
        stood_on - (self.pos.y - below) <= GROUND_SNAP_STEP_DROP + travelled * slope
    }

    fn step_up(&mut self, casts: &Casts, facing: Vec3, way: Vec3, dt: f32) {
        let along = self.asked.dot(facing);
        let plans = along > 0.1
            && facing.dot(way) > 0.9
            && (self.grounded || self.was_grounded || self.climb.is_some());
        let plan = casts.step().filter(|_| plans).and_then(|height| {
            let distance = casts.ahead?.length;
            let over = if along >= STEP_UP_PLAN_SPEED {
                let reach = distance / along;
                (reach <= STEP_UP_REACH_TIME).then_some(reach.max(dt))
            } else {
                (distance <= WALL_CONTACT_DISTANCE).then_some(STEP_UP_TIME)
            }?;
            Some((self.pos.y + height, height.max(0.0) / over))
        });
        if let Some(climb) = &mut self.climb {
            climb.stalls = if self.pos.y <= climb.was + 1e-4 {
                climb.stalls + 1
            } else {
                0
            };
        }
        if let Some((to, speed)) = plan {
            let climb = self.climb.get_or_insert(Climb {
                to,
                speed,
                was: f32::NEG_INFINITY,
                stalls: 0,
            });
            climb.to = climb.to.max(to);
            climb.speed = climb.speed.max(speed);
        }
        let Some(climb) = &mut self.climb else {
            return;
        };
        let on_tread = self.pos.y >= climb.to - 1e-3 && casts.distance <= GROUNDED_HEIGHT;
        if way == Vec3::ZERO || on_tread || climb.stalls > 1 {
            self.climb = None;
            return;
        }
        climb.was = self.pos.y;
        self.grounded = true;
    }

    /// On an edge only the capsule's rim stands on the corner: a move that takes the centre past
    /// what the rim can hold leaves the ground at once.
    fn leave_edge(&mut self, casts: &Casts, supported: bool, dt: f32) {
        if !self.grounded || self.climb.is_some() || supported {
            return;
        }
        let h = casts.normal.xz().length();
        if h < 1e-3 {
            return;
        }
        let out = self.asked.xz().dot(casts.normal.xz()) / h;
        if out > 0.0 && R * h + out * dt > R * MAX_GROUND_INCLINE.sin() {
            self.grounded = false;
        }
    }

    /// `velocity` across the ground cut by what is ahead of the player on it.
    fn cut(&self, casts: &Casts, velocity: Vec3, dt: f32) -> Vec3 {
        let mut cut = velocity.with_y(0.0);
        if !self.grounded || self.climb.is_some() {
            return cut;
        }
        let Some((away, distance, up)) = casts.face() else {
            return cut;
        };
        // it reaches a steep slope no sooner than on the next frame
        if up >= 0.05 {
            let over = -cut.dot(away) - distance / dt;
            if over > 0.0 {
                cut += away * over;
            }
        }
        // and against a wall it keeps the share of its move that goes along it
        if distance <= WALL_CONTACT_DISTANCE {
            let into = -cut.normalize_or_zero().dot(away);
            if into > 0.0 {
                cut *= 1.0 - into;
            }
        }
        cut
    }

    /// The second half of the scene's answer and the engine's step of the frame at `t`, `dt`
    /// seconds long: the player's move asks for `velocity` across the ground, and the player turns
    /// to `yaw`.
    pub fn advance(&mut self, velocity: Vec3, yaw: f32, t: f64, dt: f32) -> Stepped {
        let casts = self.casts.take().expect("a frame senses before it moves");
        let mut ask = self.cut(&casts, velocity, dt);
        let across = ask.xz().length();
        if !self.grounded {
            let was = self.fall;
            self.fall = (was - GRAVITY * dt).max(-MAX_SCENE_SPEED);
            ask.y = (was + self.fall) / 2.0;
            // the fall ends on the ground it reaches within the frame, wherever the move takes it
            if let Some(hit) = casts.capsule.filter(|hit| walkable(hit.normal.as_dvec3())) {
                let follow = -(hit.normal.x * ask.x + hit.normal.z * ask.z) / hit.normal.y;
                let stop = (follow - (hit.length - R).max(0.0) / dt).min(0.0);
                ask.y = ask.y.max(stop);
            }
        } else {
            self.fall = 0.0;
            if let Some(climb) = self.climb {
                ask.y = climb.speed.min((climb.to - self.pos.y) / dt);
            } else {
                if let Some((_, n)) = casts.walkable_ray().filter(|_| casts.centre_on_ground()) {
                    ask.y = -(n.x * ask.x + n.z * ask.z) / n.y;
                }
                ask.y -= self.snap / dt;
            }
        }
        ask.y = ask.y.clamp(-MAX_SCENE_SPEED, MAX_SCENE_SPEED);
        if ask.length() < 0.01 {
            ask = Vec3::ZERO;
        }
        self.stood_on = self.grounded.then(|| match casts.ray {
            Some((below, _)) if casts.centre_on_ground() => self.pos.y - below,
            _ => {
                let rim = if walkable(casts.normal.as_dvec3()) {
                    R * (1.0 - casts.normal.y)
                } else {
                    0.0
                };
                self.pos.y - casts.distance.max(0.0) + rim
            }
        });
        self.stood_slope = casts
            .ray
            .map_or(f32::INFINITY, |(_, normal)| slope_of(normal));
        self.asked = ask;
        self.before = self.pos;
        self.run(ask, yaw, t, dt, across)
    }

    /// The engine's frame of `dt` seconds: the platforms move to where they are at `t`, their
    /// scene's tick taking the time since they moved last, then the player.
    fn run(&mut self, ask: Vec3, yaw: f32, t: f64, dt: f32, asked: f32) -> Stepped {
        let world = &mut self.world;
        world
            .resource_mut::<Time>()
            .advance_by(Duration::from_secs_f32(dt));
        world.resource_mut::<FrameCount>().0 += 1;
        let frame = world.resource::<FrameCount>().0;
        self.placed.move_platforms(world, t);
        let mut context = world
            .get_mut::<RendererSceneContext>(self.placed.scene)
            .expect("the scene's context");
        context.last_update_frame = frame;
        context.last_update_dt = if t > self.placed_at {
            t - self.placed_at
        } else {
            SOURCE_FRAME
        };
        self.placed_at = t;
        let mut movement = world
            .get_mut::<ActivePlayerComponent<AvatarMovement>>(self.player)
            .expect("the player's movement");
        movement.component.velocity = ask;
        movement.component.orientation = yaw.to_degrees();
        self.step.run(world);
        world.clear_trackers();

        let transform = *world.get::<Transform>(self.player).expect("the player");
        world
            .entity_mut(self.player)
            .insert(GlobalTransform::from(transform));
        self.pos = transform.translation;
        let state = world
            .get::<AvatarDynamicState>(self.player)
            .expect("the player's state");
        let ground = world
            .get::<GroundCollider>(self.player)
            .expect("the player's ground");
        Stepped {
            pos: transform.translation,
            yaw: transform.rotation.to_euler(EulerRot::YXZ).0,
            vel: state.velocity,
            carry: world
                .get::<GroundCarry>(self.player)
                .expect("the player's carry")
                .velocity,
            ground_height: state.ground_height,
            jump_in_flight: state.jump_time > 0.0,
            on_platform: ground
                .0
                .as_ref()
                .is_some_and(|(entity, ..)| self.placed.is_platform(*entity)),
            asked,
            falls: self
                .aloft
                .is_some_and(|secs| secs >= JUMP_COYOTE_TIME - 1e-4),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::replication_sim::source::{SOURCE_FRAME, START};

    /// A fall ends within the grounded reach of the floor: the player holds that height for a frame
    /// and goes the rest of the way down on the next, as in the live sessions on the scenery.
    #[test]
    fn a_fall_holds_a_frame_over_the_floor() {
        let dt = SOURCE_FRAME as f32;
        for step in 0..40 {
            let from = START + Vec3::Y * (0.25 + 0.005 * step as f32);
            let mut walker = Walker::new(from, 0.0);
            (walker.grounded, walker.was_grounded) = (false, false);
            let heights: Vec<f32> = (0..60)
                .map(|i| {
                    walker.sense(0.0, Vec3::ZERO, dt);
                    let t = f64::from(i) * SOURCE_FRAME;
                    walker.advance(Vec3::ZERO, 0.0, t, dt).pos.y
                })
                .collect();
            let landed = heights.iter().position(|y| *y < 1e-3).expect("it lands");
            let (before, last) = (heights[landed - 2], heights[landed - 1]);
            assert!(last < GROUNDED_HEIGHT, "{heights:?}");
            assert!((before - last).abs() < 1e-3, "{heights:?}");
        }
    }

    /// the walker's constants are the movement scene's
    #[test]
    fn the_walker_takes_the_movement_scenes_constants() {
        const CONSTANTS: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/movement-scene/src/constants.ts"
        ));
        const VERTICAL: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/movement-scene/src/vertical.ts"
        ));
        // the number `source` gives the constant `name`
        let of = |source: &str, name: &str| -> f32 {
            let start = format!("const {name} = ");
            let at = source.find(&start).unwrap_or_else(|| panic!("no {name}")) + start.len();
            let number: String = source[at..]
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            number.parse().unwrap_or_else(|e| panic!("{name}: {e}"))
        };
        for (name, value) in [
            ("MAX_SPEED", MAX_SCENE_SPEED),
            ("GROUNDED_HEIGHT", GROUNDED_HEIGHT),
            ("GROUNDED_ANGLE", MAX_GROUND_INCLINE.to_degrees()),
            ("SLOPE_SPEED_FACTOR", SLOPE_SPEED_FACTOR),
            ("SLOPE_SPEED_MAX_ANGLE", SLOPE_SPEED_MAX_ANGLE),
            ("MAX_STEP_HEIGHT", MAX_STEP_HEIGHT),
            ("MIN_STEP_HEIGHT", MIN_STEP_HEIGHT),
            ("STEP_UP_PLAN_SPEED", STEP_UP_PLAN_SPEED),
            ("STEP_UP_REACH_TIME", STEP_UP_REACH_TIME),
            ("STEP_UP_TIME", STEP_UP_TIME),
            ("GROUND_SNAP_STEP_DROP", GROUND_SNAP_STEP_DROP),
            ("GROUND_CAST_RANGE", GROUND_CAST_RANGE),
            ("PLAYER_COLLIDER_RADIUS", R),
            ("JUMP_COYOTE_TIME", JUMP_COYOTE_TIME),
        ] {
            assert_eq!(of(CONSTANTS, name), value, "{name}");
        }
        for (name, value) in [
            ("FWD_CAST_LENGTH", FWD_CAST_LENGTH),
            ("LANDING_CAST_INSET", LANDING_CAST_INSET),
            ("LANDING_CAST_SLACK", LANDING_CAST_SLACK),
            ("WALL_CONTACT_DISTANCE", WALL_CONTACT_DISTANCE),
        ] {
            assert_eq!(of(VERTICAL, name), value, "{name}");
        }
        assert!(VERTICAL.contains("const SNAP_MIN = 1e-3;"));
        assert!(
            VERTICAL.contains("if (!onGround && !coyote) s.jumpCount = Math.max(s.jumpCount, 1);")
        );
        assert_eq!(SNAP_MIN, 1e-3);
        assert!(VERTICAL.contains("LANDING_CAST_HEIGHT = MAX_STEP_HEIGHT + 0.1;"));
    }
}
