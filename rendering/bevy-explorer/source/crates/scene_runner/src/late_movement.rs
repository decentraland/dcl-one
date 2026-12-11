//! A bounded receive pass for a changed movement request already on the reply queue.

use bevy::{ecs::schedule::Schedule, prelude::*};
use dcl_component::{
    proto_components::sdk::components::PbAvatarMovement, DclReader, FromDclReader,
    SceneComponentId, SceneCrdtTimestamp, SceneEntityId,
};
use dcl_types::{SceneId, SceneResponse, MAX_SCENE_DT};

use crate::{
    initialize_scene::PortableScenes, renderer_context::SCENE_FIRST_DISPATCH_TICK,
    RendererSceneContext, SceneUpdates,
};

pub(crate) const MOVEMENT_OWNER: &str = "movement_controller";
const MAX_MOVEMENT_BYTES: usize = 4096;
const MAX_MOVEMENT_LOG_MESSAGES: usize = 16;
const MAX_MOVEMENT_LOG_MESSAGE_BYTES: usize = 1024;

type Reply = (SceneId, SceneResponse);

#[derive(Clone, Copy, PartialEq, Debug)]
struct MovementRequest {
    scene: SceneId,
    scene_start: u32,
    scene_tick: u32,
    dispatched_at: f64,
    expected_runtime: f64,
}

impl MovementRequest {
    fn new(context: &RendererSceneContext, dt: f64) -> Self {
        Self {
            scene: context.scene_id,
            scene_start: context.start_tick,
            scene_tick: context.tick_number,
            dispatched_at: context.last_sent,
            // The runtime's begin_tick advances SceneElapsedTime by this exact dt.
            expected_runtime: context.total_runtime + dt.clamp(0.0, MAX_SCENE_DT),
        }
    }

    fn matches(self, context: &RendererSceneContext) -> bool {
        self.scene == context.scene_id
            && self.scene_start == context.start_tick
            && self.scene_tick == context.tick_number
            && self.dispatched_at == context.last_sent
    }
}

#[derive(Resource, Default)]
pub(crate) struct LateMovement {
    pending: Option<MovementRequest>,
    front: Option<Reply>,
    applying: Option<Entity>,
}

impl LateMovement {
    pub(crate) fn track_dispatch(
        &mut self,
        scene: Entity,
        context: &RendererSceneContext,
        updates: &SceneUpdates,
        dt: f64,
    ) {
        if updates.priority_scenes.get(MOVEMENT_OWNER) == Some(&scene) {
            let request = MovementRequest::new(context, dt);
            self.pending = (request.expected_runtime.is_finite()
                && request.expected_runtime > context.total_runtime)
                .then_some(request);
        }
    }

    pub(crate) fn settle(&mut self, completed: Entity) {
        if self
            .pending
            .is_some_and(|request| request.scene.0 == completed)
        {
            self.pending = None;
        }
    }

    pub(crate) fn take_front(&mut self) -> Option<Reply> {
        self.front.take()
    }

    pub(crate) fn applying(&self) -> Option<Entity> {
        self.applying
    }
}

pub(crate) fn normal_scene_pass(late: Option<Res<LateMovement>>) -> bool {
    late.and_then(|late| late.applying()).is_none()
}

fn is_small_fresh_movement(
    response: &SceneResponse,
    previous: SceneCrdtTimestamp,
    expected_runtime: f64,
    previous_velocity: Vec3,
) -> bool {
    let SceneResponse::Ok(census, crdt, runtime, logs, rpc) = response else {
        return false;
    };
    if !census.born.is_empty()
        || !census.died.is_empty()
        || !rpc.is_empty()
        || !crdt.go.is_empty()
        || crdt.lww.len() != 1
        || runtime.0 != expected_runtime
        || logs.len() > MAX_MOVEMENT_LOG_MESSAGES
        || logs
            .iter()
            .any(|log| log.message.len() > MAX_MOVEMENT_LOG_MESSAGE_BYTES)
    {
        return false;
    }
    let Some(component) = crdt.lww.get(&SceneComponentId::AVATAR_MOVEMENT) else {
        return false;
    };
    if component.last_write.len() != 1 {
        return false;
    }
    let Some(entry) = component.last_write.get(&SceneEntityId::PLAYER) else {
        return false;
    };
    if !entry.is_some || entry.timestamp <= previous || entry.data.len() > MAX_MOVEMENT_BYTES {
        return false;
    }
    PbAvatarMovement::from_reader(&mut DclReader::new(&entry.data)).is_ok_and(|movement| {
        let velocity = movement.velocity.unwrap_or_default();
        velocity.x.is_finite()
            && velocity.y.is_finite()
            && velocity.z.is_finite()
            && velocity.world_vec_to_vec3() != previous_velocity
    })
}

fn is_ready_movement_for(
    reply: &Reply,
    request: MovementRequest,
    previous: SceneCrdtTimestamp,
    previous_velocity: Vec3,
) -> bool {
    reply.0 == request.scene
        && is_small_fresh_movement(
            &reply.1,
            previous,
            request.expected_runtime,
            previous_velocity,
        )
}

pub(crate) fn run(world: &mut World, schedule: &mut Schedule) {
    if !cfg!(target_arch = "wasm32") || !world.contains_resource::<PortableScenes>() {
        return;
    }
    let Some(request) = world.resource::<LateMovement>().pending else {
        return;
    };
    let owner = request.scene.0;
    let updates = world.resource::<SceneUpdates>();
    let Some((selected_owner, previous_velocity)) = updates.last_controller_request else {
        return;
    };
    if selected_owner != owner || !previous_velocity.is_finite() {
        return;
    }
    let Some(context) = world.get::<RendererSceneContext>(owner) else {
        return;
    };
    // The host gives a live scene one outstanding tick at a time. The channel
    // stamps its sender's Entity, including its generation, outside the guest.
    if updates.priority_scenes.get(MOVEMENT_OWNER) != Some(&owner)
        || !updates.jobs_in_flight.contains(&owner)
        || !context.in_flight()
        || !request.matches(context)
        || request.scene_tick <= SCENE_FIRST_DISPATCH_TICK
        || !context.is_portable
        || !world
            .resource::<PortableScenes>()
            .get(&context.hash)
            .is_some_and(|scene| scene.is_startup())
        || !context.nascent.is_empty()
        || !context.death_row.is_empty()
        || context.bevy_entity(SceneEntityId::PLAYER).is_none()
    {
        return;
    }
    let previous = context
        .crdt_store
        .lww
        .get(&SceneComponentId::AVATAR_MOVEMENT)
        .and_then(|component| component.last_write.get(&SceneEntityId::PLAYER))
        .map_or(SceneCrdtTimestamp(0), |entry| entry.timestamp);
    if world.resource::<LateMovement>().front.is_some() {
        return;
    }
    let Ok(reply) = world.resource_mut::<SceneUpdates>().receiver().try_recv() else {
        return;
    };
    let accepted = is_ready_movement_for(&reply, request, previous, previous_velocity);
    let mut late = world.resource_mut::<LateMovement>();
    late.front = Some(reply);
    if accepted {
        late.applying = Some(owner);
        // Same receiver, lifecycle and CRDT systems. Send is disabled and the
        // application systems are scoped to this owner in this pass.
        schedule.run(world);
        let mut late = world.resource_mut::<LateMovement>();
        late.applying = None;
        debug_assert!(late.front.is_none());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dcl_component::{proto_components::common::Vector3, DclWriter};
    use dcl_types::{
        interface::{CrdtStore, CrdtType},
        SceneCensus, SceneElapsedTime,
    };

    fn response_with_velocity(
        time: f64,
        timestamp: u32,
        velocity: Option<Vector3>,
    ) -> SceneResponse {
        let mut bytes = Vec::new();
        DclWriter::new(&mut bytes).write(&PbAvatarMovement {
            velocity,
            ..Default::default()
        });
        let mut crdt = CrdtStore::default();
        assert!(crdt.try_update(
            SceneComponentId::AVATAR_MOVEMENT,
            CrdtType::LWW_ENT,
            SceneEntityId::PLAYER,
            SceneCrdtTimestamp(timestamp),
            Some(&mut DclReader::new(&bytes))
        ));
        SceneResponse::Ok(
            SceneCensus {
                born: Default::default(),
                died: Default::default(),
            },
            crdt,
            SceneElapsedTime(time),
            Vec::new(),
            Default::default(),
        )
    }

    fn response(time: f64, timestamp: u32) -> SceneResponse {
        response_with_velocity(time, timestamp, None)
    }

    #[test]
    fn moving_and_idle_replies_advance_only_when_the_velocity_changes() {
        for (prior, next) in [
            (Vec3::new(4.0, 0.0, -4.0), Vec3::ZERO),
            (Vec3::ZERO, Vec3::NEG_X * 3.0),
            (Vec3::new(4.0, 0.0, 4.0), Vec3::new(2.0, 0.0, 2.0)),
            (Vec3::Z, Vec3::NEG_Z),
            (Vec3::new(4.0, 0.0, 4.0), Vec3::new(4.0, 0.0, 0.0)),
            (Vec3::new(4.0, -2.0, 4.0), Vec3::new(4.0, -2.0, 0.0)),
            (Vec3::new(4.0, -2.0, 4.0), Vec3::new(4.0, -3.0, 4.0)),
        ] {
            let reply = response_with_velocity(4.0, 9, Some(Vector3::world_vec_from_vec3(&next)));
            assert!(
                is_small_fresh_movement(&reply, SceneCrdtTimestamp(8), 4.0, prior),
                "{prior:?} -> {next:?}"
            );
            assert!(!is_small_fresh_movement(
                &reply,
                SceneCrdtTimestamp(8),
                4.0,
                next
            ));
        }
        assert!(!is_small_fresh_movement(
            &response(4.0, 9),
            SceneCrdtTimestamp(8),
            4.0,
            Vec3::ZERO
        ));
        let invalid = response_with_velocity(
            4.0,
            9,
            Some(Vector3::world_vec_from_vec3(&Vec3::splat(f32::NAN))),
        );
        assert!(!is_small_fresh_movement(
            &invalid,
            SceneCrdtTimestamp(8),
            4.0,
            Vec3::X
        ));
    }

    #[test]
    fn a_movement_with_a_second_component_stays_on_the_ordinary_path() {
        use dcl_component::transform_and_parent::DclTransformAndParent;
        let mut reply = response(4.0, 9);
        let SceneResponse::Ok(_, crdt, ..) = &mut reply else {
            panic!("expected scene tick");
        };
        let transform = DclTransformAndParent::from_bevy_transform_and_parent(
            &Transform::IDENTITY,
            SceneEntityId::PLAYER,
        );
        let mut bytes = Vec::new();
        DclWriter::new(&mut bytes).write(&transform);
        assert!(crdt.try_update(
            SceneComponentId::TRANSFORM,
            CrdtType::LWW_ENT,
            SceneEntityId::new(512, 0),
            SceneCrdtTimestamp(1),
            Some(&mut DclReader::new(&bytes)),
        ));
        assert!(!is_small_fresh_movement(
            &reply,
            SceneCrdtTimestamp(8),
            4.0,
            Vec3::X
        ));
    }

    #[test]
    fn a_movement_with_a_scene_birth_stays_on_the_ordinary_path() {
        let mut reply = response(4.0, 9);
        let SceneResponse::Ok(census, ..) = &mut reply else {
            panic!("expected scene tick");
        };
        census.born.insert(SceneEntityId::new(512, 0));
        assert!(!is_small_fresh_movement(
            &reply,
            SceneCrdtTimestamp(8),
            4.0,
            Vec3::X
        ));
    }

    #[test]
    fn only_a_fresh_request_from_the_live_entity_generation_can_be_advanced() {
        let mut world = World::new();
        let old_owner = world.spawn_empty().id();
        assert!(world.despawn(old_owner));
        let owner = SceneId(world.spawn_empty().id());
        let request = MovementRequest {
            scene: owner,
            scene_start: 7,
            scene_tick: 10,
            dispatched_at: 4.0,
            expected_runtime: 4.0,
        };
        let prior = SceneCrdtTimestamp(8);
        assert!(is_ready_movement_for(
            &(owner, response(4.0, 9)),
            request,
            prior,
            Vec3::X,
        ));
        assert!(!is_ready_movement_for(
            &(SceneId(old_owner), response(4.0, 9)),
            request,
            prior,
            Vec3::X,
        ));
        assert!(!is_ready_movement_for(
            &(owner, response(4.0, 8)),
            request,
            prior,
            Vec3::X,
        ));
        assert!(!is_ready_movement_for(
            &(owner, response(3.9, 9)),
            request,
            prior,
            Vec3::X,
        ));
        assert!(!is_ready_movement_for(
            &(owner, response(4.2, 9)),
            request,
            prior,
            Vec3::X,
        ));
        assert!(!is_ready_movement_for(
            &(owner, SceneResponse::Error(String::new())),
            request,
            prior,
            Vec3::X,
        ));
    }

    #[test]
    fn settling_the_pending_tick_keeps_a_prefetched_other_reply_in_order() {
        let mut world = World::new();
        let owner = SceneId(world.spawn_empty().id());
        let other = SceneId(world.spawn_empty().id());
        let request = MovementRequest {
            scene: owner,
            scene_start: 3,
            scene_tick: 7,
            dispatched_at: 1.0,
            expected_runtime: 1.0,
        };
        let mut stops = LateMovement {
            pending: Some(request),
            front: Some((other, response(1.0, 2))),
            applying: None,
        };
        stops.settle(other.0);
        assert_eq!(stops.pending, Some(request));
        assert_eq!(stops.take_front().map(|reply| reply.0), Some(other));
        stops.settle(owner.0);
        assert!(stops.pending.is_none());
        assert!(stops.take_front().is_none());
    }

    #[test]
    fn late_movement_does_not_drain_outgoing_scene_messages() {
        #[derive(Resource, Default)]
        struct Outgoing {
            scene: Vec<u8>,
            transport: Vec<u8>,
            published: Vec<u8>,
        }

        fn send(mut outgoing: ResMut<Outgoing>) {
            let Outgoing {
                scene, transport, ..
            } = &mut *outgoing;
            transport.append(scene);
        }

        fn publish(mut outgoing: ResMut<Outgoing>) {
            let Outgoing {
                transport,
                published,
                ..
            } = &mut *outgoing;
            published.append(transport);
        }

        let mut world = World::new();
        let owner = world.spawn_empty().id();
        world.init_resource::<LateMovement>();
        world.insert_resource(Outgoing {
            scene: vec![1],
            ..default()
        });
        let mut scene_loop = crate::SceneLoopSchedule::default();
        scene_loop.add_systems((send, publish).chain());

        scene_loop.schedule.run(&mut world);
        {
            let mut outgoing = world.resource_mut::<Outgoing>();
            assert_eq!(outgoing.published, [1]);
            outgoing.transport.push(2);
            outgoing.scene.push(3);
        }

        world.resource_mut::<LateMovement>().applying = Some(owner);
        scene_loop.schedule.run(&mut world);
        {
            let outgoing = world.resource::<Outgoing>();
            assert_eq!(outgoing.published, [1]);
            assert_eq!(outgoing.transport, [2]);
            assert_eq!(outgoing.scene, [3]);
        }

        world.resource_mut::<LateMovement>().applying = None;
        scene_loop.schedule.run(&mut world);
        assert_eq!(world.resource::<Outgoing>().published, [1, 2, 3]);
    }
}
