//! Times the path of a LiveKit data packet from `participant_payload` to the channel of network
//! updates, with a local runtime and no room: 900 packets into a channel with space for all of
//! them, and 900 packets into a full channel. Run in release:
//! `cargo test --release -p comms --features livekit --lib -- --ignored --nocapture --test-threads=1 participant::plugin::bench::`

use std::{sync::Arc, time::Duration};

use bevy::platform::time::Instant;

use tokio::sync::mpsc;

use super::*;
use crate::{
    global_crdt::GlobalCrdtState,
    livekit::{plugin::PlayerUpdateTasks, LivekitRuntime},
    Transport, TransportType,
};

const PACKETS: usize = 900;
const SENDERS: usize = 100;

struct Rig {
    world: World,
    room: Entity,
    context: Entity,
    packet: Arc<Vec<u8>>,
}

impl Rig {
    /// A room whose transport feeds a context, and the observer under test.
    fn new() -> Self {
        let mut world = World::new();
        world.init_resource::<Time>();
        world.init_resource::<InboundRateLimiter>();
        world.init_resource::<PlayerUpdateTasks>();
        world.insert_resource(LivekitRuntime::new());
        world.add_observer(participant_payload);
        let context = world.spawn(GlobalCrdtState::new(None)).id();
        let (sender, _) = mpsc::channel(1);
        let room = world
            .spawn(Transport {
                transport_type: TransportType::Livekit,
                sender,
                control: None,
                context,
            })
            .id();
        let packet = rfc4::Packet {
            message: Some(rfc4::packet::Message::Movement(rfc4::Movement {
                position_x: 1.0,
                ..Default::default()
            })),
            protocol_version: 0,
        };
        Self {
            world,
            room,
            context,
            packet: Arc::new(packet.encode_to_vec()),
        }
    }

    fn sender(&self) -> mpsc::Sender<NetworkUpdate> {
        self.world
            .get::<GlobalCrdtState>(self.context)
            .unwrap()
            .get_sender()
    }

    /// A new channel and an empty task list, two seconds later, so the rate window of each
    /// sender is empty again.
    fn reset(&mut self) {
        self.world
            .entity_mut(self.context)
            .insert(GlobalCrdtState::new(None));
        self.world.insert_resource(PlayerUpdateTasks::default());
        self.world
            .resource_mut::<Time>()
            .advance_by(Duration::from_secs(2));
        // the tasks of the last batch end before the next one starts
        let runtime = self.world.resource::<LivekitRuntime>().clone();
        runtime.block_on(runtime.spawn(async {})).unwrap();
    }

    /// Sends `PACKETS` packets from `SENDERS` senders through the observer and returns the time
    /// of the sends.
    fn send_batch(&mut self) -> Duration {
        let events: Vec<ParticipantPayload> = (0..PACKETS)
            .map(|packet| ParticipantPayload {
                room: self.room,
                identity: format!("0x{:040x}", packet % SENDERS + 1).into(),
                payload: self.packet.clone(),
                topic: None,
            })
            .collect();
        let start = Instant::now();
        for event in events {
            self.world.trigger(event);
        }
        start.elapsed()
    }
}

fn report(case: &str, batches: u32, mut batch: impl FnMut() -> Duration) {
    let mut elapsed = Duration::ZERO;
    for run in 0..batches / 10 + batches {
        let time = batch();
        if run >= batches / 10 {
            elapsed += time;
        }
    }
    let nanos = elapsed.as_secs_f64() * 1e9 / f64::from(batches) / PACKETS as f64;
    println!("bench comms | {case} | {nanos:.1} ns per packet");
}

#[test]
#[ignore = "benchmark"]
fn participant_payload_packets() {
    let mut rig = Rig::new();
    report(
        "participant_payload, 900 packets into a channel with space for them",
        500,
        || {
            rig.reset();
            let sender = rig.sender();
            let space = sender.capacity();
            let time = rig.send_batch();
            // every packet is in the channel before the next batch starts
            while sender.capacity() != space - PACKETS {
                std::thread::yield_now();
            }
            time
        },
    );

    report(
        "participant_payload, 900 packets into a full channel",
        200,
        || {
            rig.reset();
            let sender = rig.sender();
            while let Ok(permit) = sender.try_reserve() {
                permit.send(NetworkUpdate::PlayerLeft {
                    transport_id: rig.room,
                    address: Default::default(),
                });
            }
            rig.send_batch()
        },
    );
}
