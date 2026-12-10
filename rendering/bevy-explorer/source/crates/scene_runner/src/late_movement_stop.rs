//! A bounded receive pass for a stop that has already reached the scene reply queue.

use bevy::{ecs::schedule::Schedule, prelude::*};
use dcl_component::{
    proto_components::sdk::components::PbAvatarMovement, DclReader, FromDclReader,
    SceneComponentId, SceneCrdtTimestamp, SceneEntityId,
};
use dcl_types::{interface::CrdtStore, SceneId, SceneResponse, MAX_SCENE_DT};

use crate::{
    initialize_scene::PortableScenes, renderer_context::SCENE_FIRST_DISPATCH_TICK,
    RendererSceneContext, SceneUpdates,
};

const MOVEMENT_OWNER: &str = "movement_controller";
const MAX_STOP_WRITES: usize = 16;
const MAX_STOP_BYTES: usize = 4096;
const MAX_STOP_CENSUS: usize = 16;
const MAX_STOP_LOG_MESSAGES: usize = 16;
const MAX_STOP_LOG_MESSAGE_BYTES: usize = 1024;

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
pub(crate) struct LateMovementStop {
    pending: Option<MovementRequest>,
    front: Option<Reply>,
    applying: Option<Entity>,
}

impl LateMovementStop {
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

pub(crate) fn normal_scene_pass(late: Option<Res<LateMovementStop>>) -> bool {
    late.and_then(|late| late.applying()).is_none()
}

fn is_small(crdt: &CrdtStore) -> bool {
    // Bound the walk (including empty maps) as well as payload and ECS writes.
    if crdt.lww.len() + crdt.go.len() > MAX_STOP_WRITES
        || crdt
            .go
            .values()
            .any(|state| state.0.len() > MAX_STOP_WRITES)
    {
        return false;
    }
    let lww = crdt
        .lww
        .values()
        .flat_map(|state| state.last_write.values().map(|entry| entry.data.len()));
    let go = crdt
        .go
        .values()
        .flat_map(|state| state.0.values())
        .flat_map(|queue| queue.iter().map(|entry| entry.data.len()));
    let mut budget = MAX_STOP_BYTES;
    for (count, bytes) in lww.chain(go).enumerate() {
        if count == MAX_STOP_WRITES || bytes > budget {
            return false;
        }
        budget -= bytes;
    }
    true
}

fn is_small_fresh_stop(
    response: &SceneResponse,
    previous: SceneCrdtTimestamp,
    expected_runtime: f64,
) -> bool {
    let SceneResponse::Ok(census, crdt, runtime, logs, rpc) = response else {
        return false;
    };
    if census.born.len() + census.died.len() > MAX_STOP_CENSUS
        || !rpc.is_empty()
        || runtime.0 != expected_runtime
        || logs.len() > MAX_STOP_LOG_MESSAGES
        || logs
            .iter()
            .any(|log| log.message.len() > MAX_STOP_LOG_MESSAGE_BYTES)
        || !is_small(crdt)
    {
        return false;
    }
    let Some(component) = crdt.lww.get(&SceneComponentId::AVATAR_MOVEMENT) else {
        return false;
    };
    let Some(entry) = component.last_write.get(&SceneEntityId::PLAYER) else {
        return false;
    };
    if !entry.is_some || entry.timestamp <= previous {
        return false;
    }
    PbAvatarMovement::from_reader(&mut DclReader::new(&entry.data)).is_ok_and(|movement| {
        let velocity = movement.velocity.unwrap_or_default();
        velocity.x == 0.0 && velocity.y == 0.0 && velocity.z == 0.0
    })
}

fn is_ready_stop_for(
    reply: &Reply,
    request: MovementRequest,
    previous: SceneCrdtTimestamp,
) -> bool {
    reply.0 == request.scene && is_small_fresh_stop(&reply.1, previous, request.expected_runtime)
}

pub(crate) fn trace_movement(crdt: &CrdtStore) -> Option<(u32, [f32; 3])> {
    let entry = crdt
        .lww
        .get(&SceneComponentId::AVATAR_MOVEMENT)?
        .last_write
        .get(&SceneEntityId::PLAYER)?;
    if !entry.is_some || entry.data.len() > MAX_STOP_BYTES {
        return None;
    }
    let velocity = PbAvatarMovement::from_reader(&mut DclReader::new(&entry.data))
        .ok()?
        .velocity
        .unwrap_or_default();
    Some((entry.timestamp.0, [velocity.x, velocity.y, velocity.z]))
}

pub(crate) fn run(world: &mut World, schedule: &mut Schedule) {
    if !common::latency_probe::ready_stop_enabled() {
        return;
    }
    if !cfg!(target_arch = "wasm32") || !world.contains_resource::<PortableScenes>() {
        return;
    }
    let Some(request) = world.resource::<LateMovementStop>().pending else {
        return;
    };
    let owner = request.scene.0;
    let updates = world.resource::<SceneUpdates>();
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
    if world.resource::<LateMovementStop>().front.is_some() {
        return;
    }
    let tracing = common::latency_probe::is_enabled();
    let frame = world
        .get_resource::<bevy::diagnostic::FrameCount>()
        .map_or(0, |frame| frame.0);
    let poll_started = tracing.then(common::latency_probe::stamp);
    let result = world.resource_mut::<SceneUpdates>().receiver().try_recv();
    if let Some(started) = poll_started {
        let ended = common::latency_probe::stamp();
        common::latency_probe::mark_detail(
            "ReadyStopPoll",
            frame,
            request.scene_tick,
            [0.0; 3],
            serde_json::json!({
                "lower_ms": started, "upper_ms": ended, "late": true,
                "reply": result.as_ref().ok().map(|(id, _)| id.0.to_bits().to_string()),
            }),
        );
    }
    let Ok(reply) = result else { return };
    let accepted = is_ready_stop_for(&reply, request, previous);
    let mut late = world.resource_mut::<LateMovementStop>();
    late.front = Some(reply);
    if accepted {
        late.applying = Some(owner);
        // Same receiver, lifecycle and CRDT systems. Send is disabled and the
        // application systems are scoped to this owner in this pass.
        schedule.run(world);
        let mut late = world.resource_mut::<LateMovementStop>();
        late.applying = None;
        debug_assert!(late.front.is_none());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dcl_component::DclWriter;
    use dcl_types::{
        interface::{CrdtStore, CrdtType},
        SceneCensus, SceneElapsedTime,
    };

    fn response(time: f64, timestamp: u32) -> SceneResponse {
        let mut bytes = Vec::new();
        DclWriter::new(&mut bytes).write(&PbAvatarMovement::default());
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

    #[test]
    fn normal_ray_anchor_transform_is_allowed_but_unbounded_payload_is_not() {
        use dcl_component::transform_and_parent::DclTransformAndParent;
        let mut reply = response(4.0, 9);
        let SceneResponse::Ok(_, crdt, ..) = &mut reply else {
            panic!("expected scene tick")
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
            SceneEntityId {
                id: 512,
                generation: 0
            },
            SceneCrdtTimestamp(1),
            Some(&mut DclReader::new(&bytes))
        ));
        assert!(is_small_fresh_stop(&reply, SceneCrdtTimestamp(8), 4.0));
        let SceneResponse::Ok(_, crdt, ..) = &mut reply else {
            panic!("expected scene tick")
        };
        assert!(crdt.try_update(
            SceneComponentId::TRANSFORM,
            CrdtType::LWW_ENT,
            SceneEntityId {
                id: 513,
                generation: 0
            },
            SceneCrdtTimestamp(1),
            Some(&mut DclReader::new(&vec![0; MAX_STOP_BYTES + 1]))
        ));
        assert!(!is_small_fresh_stop(&reply, SceneCrdtTimestamp(8), 4.0));
    }

    #[test]
    fn only_a_fresh_stop_from_the_live_entity_generation_can_be_advanced() {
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
        assert!(is_ready_stop_for(
            &(owner, response(4.0, 9)),
            request,
            prior
        ));
        assert!(!is_ready_stop_for(
            &(SceneId(old_owner), response(4.0, 9)),
            request,
            prior
        ));
        assert!(!is_ready_stop_for(
            &(owner, response(4.0, 8)),
            request,
            prior
        ));
        assert!(!is_ready_stop_for(
            &(owner, response(3.9, 9)),
            request,
            prior
        ));
        assert!(!is_ready_stop_for(
            &(owner, response(4.2, 9)),
            request,
            prior
        ));
        assert!(!is_ready_stop_for(
            &(owner, SceneResponse::Error(String::new())),
            request,
            prior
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
        let mut stops = LateMovementStop {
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
}
