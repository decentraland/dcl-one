//! The network between a sending client and an observing one, as both the replication rig and the
//! self replica run it: the sender's Pulse inputs cross its hop of the Pulse path to a model of the
//! Pulse server ([`Server`]), whose ticks cross the observer's hop to the Pulse decoder; its
//! scene-driven animation packets cross both hops of the LiveKit path; the observer's resync
//! requests go back up its own hop. Each hop is a [`Link`] of the [`Net`]'s conditions. What comes
//! out is what the observer's transports hand on ([`Arrival`]), each with its arrival time.
//!
//! The caller drives the clock: [`Loopback::send`] at each sent frame, [`Loopback::tick`] at each
//! server tick and [`Loopback::deliver`] at each observer frame, all in time order. Times are
//! milliseconds on the caller's clock; [`Loopback::new`]'s `clock` is the instant that clock reads
//! zero at, from which the decoder's receipts are stamped.

use std::time::Duration;

use alloy_core::primitives::Address;
use bevy::platform::time::Instant;
use comms::pulse::{PulseDecoder, PulseEvent, PulseParcelGrid, PulseReceipt};
use dcl_component::proto_components::{kernel::comms::rfc4, pulse};

use super::server::Server;
use crate::link_sim::{Delivery, Link, LinkSpec, LinkStats, Net};

/// What reaches the observer's avatar from the network. The transports have done their own
/// decoding (the Pulse decoder has rebuilt the state from its deltas); nothing of the avatar's
/// receive path has run.
#[derive(Debug, Clone)]
pub enum Arrival {
    /// A movement state of the source, as the Pulse decoder hands it on: `timestamp` is the server
    /// tick in seconds, and `teleport` marks a discontinuity.
    Movement {
        movement: Box<rfc4::Movement>,
        timestamp: f64,
        teleport: bool,
        /// How and when the decoder took the state in: its kind, sequence, clock epoch and the
        /// instant it was read.
        receipt: PulseReceipt,
    },
    /// A scene-driven animation packet of the source, as LiveKit delivers it.
    SceneAnim(rfc4::SceneDrivenAnimation),
}

/// What each hop did with its sends.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LoopbackStats {
    /// The sender's Pulse inputs, up to the server.
    pub pulse_up: LinkStats,
    /// The server's messages, down to the observer.
    pub pulse_down: LinkStats,
    /// The observer's resync requests, up to the server.
    pub resyncs_up: LinkStats,
    pub livekit_up: LinkStats,
    pub livekit_down: LinkStats,
}

/// `spec` as the observer's own connection has it: with its stall.
fn observer_hop(net: &Net, spec: LinkSpec) -> LinkSpec {
    LinkSpec {
        stall: net.observer_stall,
        ..spec
    }
}

/// What reaches the observer on one of its connections.
enum Delivered {
    Pulse(pulse::ServerMessage),
    LiveKit(rfc4::SceneDrivenAnimation),
}

pub struct Loopback {
    inputs: Link<pulse::PlayerState>,
    /// The server's messages on the observer's connection, whose channels share its losses.
    down: Link<pulse::ServerMessage>,
    /// The observer's resync requests, back up that same connection.
    resyncs: Link<pulse::ResyncRequest>,
    livekit_up: Link<rfc4::SceneDrivenAnimation>,
    livekit_down: Link<rfc4::SceneDrivenAnimation>,
    server: Server,
    decoder: PulseDecoder,
    clock: Instant,
}

impl Loopback {
    /// The network of `net` between the sender of wallet `wallet` and the observer, with its
    /// draws from `seed`.
    pub fn new(net: &Net, seed: u64, wallet: Address, clock: Instant) -> Self {
        let draws = seed.wrapping_mul(16);
        Self {
            inputs: Link::new(net.pulse, draws + 1),
            down: Link::new(observer_hop(net, net.pulse), draws + 2),
            resyncs: Link::new(observer_hop(net, net.pulse), draws + 4),
            livekit_up: Link::new(net.livekit, draws + 5),
            livekit_down: Link::new(observer_hop(net, net.livekit), (draws + 5) ^ 0x5555),
            server: Server::new(wallet),
            decoder: PulseDecoder::new(PulseParcelGrid::default()),
            clock,
        }
    }

    /// Change the network from the next transmission on; sends on their way keep their arrival.
    pub fn set_net(&mut self, net: &Net) {
        self.inputs.set_spec(net.pulse);
        self.down.set_spec(observer_hop(net, net.pulse));
        self.resyncs.set_spec(observer_hop(net, net.pulse));
        self.livekit_up.set_spec(net.livekit);
        self.livekit_down.set_spec(observer_hop(net, net.livekit));
    }

    /// What the sender sends at `now_ms`: its Pulse input (`None` off the Pulse grid, where the
    /// sender drops it) and its scene-driven animation packet, if any.
    pub fn send(
        &mut self,
        now_ms: f64,
        state: Option<pulse::PlayerState>,
        anim: Option<rfc4::SceneDrivenAnimation>,
    ) {
        if let Some(state) = state {
            self.inputs
                .send(now_ms, Delivery::UnreliableSequenced, state);
        }
        if let Some(anim) = anim {
            self.livekit_up.send(now_ms, Delivery::Unreliable, anim);
        }
    }

    /// One server tick at `now_ms`: the server takes the inputs and resync requests that arrived,
    /// and sends the observer what changed.
    pub fn tick(&mut self, now_ms: f64) {
        for (at, state) in self.inputs.deliver(now_ms) {
            self.server.input(at, state);
        }
        for (_, request) in self.resyncs.deliver(now_ms) {
            self.server.resync(request);
        }
        if let Some((message, reliable)) = self.server.tick() {
            let delivery = if reliable {
                Delivery::ReliableOrdered
            } else {
                Delivery::UnreliableSequenced
            };
            self.down.send(now_ms, delivery, message);
        }
    }

    /// Everything that has reached the observer by `now_ms`, in arrival order, each with its
    /// arrival in milliseconds. The Pulse decoder reads each message at its arrival; the resync
    /// requests it makes go back up at `now_ms`, the observer's frame.
    pub fn deliver(&mut self, now_ms: f64) -> Vec<(f64, Arrival)> {
        // the relay forwards each send as it arrives
        for (at, anim) in self.livekit_up.deliver(now_ms) {
            self.livekit_down.send(at, Delivery::Unreliable, anim);
        }
        let mut arrived: Vec<(f64, Delivered)> = self
            .down
            .deliver(now_ms)
            .into_iter()
            .map(|(at, message)| (at, Delivered::Pulse(message)))
            .chain(
                self.livekit_down
                    .deliver(now_ms)
                    .into_iter()
                    .map(|(at, anim)| (at, Delivered::LiveKit(anim))),
            )
            .collect();
        arrived.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut arrivals = Vec::with_capacity(arrived.len());
        for (at_ms, delivered) in arrived {
            let message = match delivered {
                Delivered::LiveKit(anim) => {
                    arrivals.push((at_ms, Arrival::SceneAnim(anim)));
                    continue;
                }
                Delivered::Pulse(message) => message,
            };
            for event in self.decoder.handle_at(message, self.instant(at_ms)) {
                match event {
                    PulseEvent::Movement {
                        movement,
                        timestamp,
                        teleport,
                        receipt,
                        ..
                    } => arrivals.push((
                        at_ms,
                        Arrival::Movement {
                            movement,
                            timestamp,
                            teleport,
                            receipt,
                        },
                    )),
                    // the observer sends what it handles this frame, in time order with the
                    // retries below
                    PulseEvent::Resync(request) => {
                        self.resyncs
                            .send(now_ms, Delivery::ReliableOrdered, request)
                    }
                    _ => {}
                }
            }
        }
        for event in self.decoder.retry_resyncs(self.instant(now_ms)) {
            if let PulseEvent::Resync(request) = event {
                self.resyncs
                    .send(now_ms, Delivery::ReliableOrdered, request);
            }
        }
        arrivals
    }

    pub fn stats(&self) -> LoopbackStats {
        LoopbackStats {
            pulse_up: self.inputs.stats(),
            pulse_down: self.down.stats(),
            resyncs_up: self.resyncs.stats(),
            livekit_up: self.livekit_up.stats(),
            livekit_down: self.livekit_down.stats(),
        }
    }

    fn instant(&self, ms: f64) -> Instant {
        self.clock + Duration::try_from_secs_f64(ms / 1000.0).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use comms::pulse::PulseSampleKind;

    use super::*;

    const WALLET: Address = Address::repeat_byte(0xbb);

    /// A Pulse input at `x` metres east of the grid's origin parcel, moving east.
    fn state(x: f32) -> pulse::PlayerState {
        let movement = rfc4::Movement {
            position_x: x,
            position_y: 0.0,
            position_z: 8.0,
            velocity_x: 2.0,
            is_grounded: true,
            ..Default::default()
        };
        comms::pulse::from_movement(&movement, &PulseParcelGrid::default())
            .expect("on the Pulse grid")
    }

    fn anim(sequence: u32) -> rfc4::SceneDrivenAnimation {
        rfc4::SceneDrivenAnimation {
            scene_hash: Some("scene".into()),
            content_hash: Some("Walk".into()),
            speed: Some(1.0),
            origin_address: Some(format!("{WALLET:#x}")),
            sequence: Some(sequence),
            ..Default::default()
        }
    }

    /// Run the loopback for `secs`, sending an input every 100 ms and an animation packet with the
    /// first one, ticking every 50 ms and delivering every 10 ms.
    fn run(net: &Net, secs: f64) -> (Loopback, Vec<(f64, Arrival)>) {
        let mut loopback = Loopback::new(net, 1, WALLET, Instant::now());
        let mut arrivals = Vec::new();
        let mut t = 0.0;
        while t <= secs * 1000.0 {
            if t % 50.0 == 0.0 {
                loopback.tick(t);
            }
            arrivals.extend(loopback.deliver(t));
            if t % 100.0 == 0.0 {
                let sent = t / 100.0;
                loopback.send(
                    t,
                    Some(state(sent as f32 * 0.2)),
                    (sent == 0.0).then(|| anim(1)),
                );
            }
            t += 10.0;
        }
        (loopback, arrivals)
    }

    /// what the player sends comes back as another player's movement and animation, the first
    /// state as a join, the rest as deltas, after both hops and the wait for the server's tick
    #[test]
    fn what_the_sender_sends_reaches_the_observer_as_a_remote_players() {
        let (loopback, arrivals) = run(&Net::N0, 1.0);
        let movements: Vec<(f64, &PulseReceipt, f32)> = arrivals
            .iter()
            .filter_map(|(at, arrival)| match arrival {
                Arrival::Movement {
                    receipt, movement, ..
                } => Some((*at, receipt, movement.position_x)),
                _ => None,
            })
            .collect();
        assert!(movements.len() >= 8, "{} movements", movements.len());
        assert_eq!(movements[0].1.kind, PulseSampleKind::Join);
        assert!(movements[1..]
            .iter()
            .all(|(_, receipt, _)| receipt.kind == PulseSampleKind::Delta));
        // positions come back in order, quantized to the grid
        assert!(movements.windows(2).all(|w| w[0].2 < w[1].2));
        // the first input, sent at 0, reaches the server at 5 ms, waits for the tick at 50 ms and
        // takes 5 ms more down
        assert_eq!(movements[0].0, 55.0);
        let anims: Vec<f64> = arrivals
            .iter()
            .filter_map(|(at, arrival)| matches!(arrival, Arrival::SceneAnim(_)).then_some(*at))
            .collect();
        assert_eq!(anims, vec![10.0]);
        let stats = loopback.stats();
        assert_eq!(stats.pulse_up.sent, 11);
        assert_eq!(stats.livekit_down.delivered, 1);
        assert_eq!(stats.resyncs_up.sent, 0);
    }

    /// an impaired path delays what comes back by its delay, and a later change of conditions
    /// applies from the next send on
    #[test]
    fn a_new_net_applies_from_the_next_send() {
        let mut loopback = Loopback::new(&Net::CLEAN, 1, WALLET, Instant::now());
        loopback.send(0.0, None, Some(anim(1)));
        loopback.set_net(&Net::both("slow", LinkSpec::delay(100.0)));
        loopback.send(1.0, None, Some(anim(2)));
        let at: Vec<f64> = loopback
            .deliver(10_000.0)
            .into_iter()
            .map(|(at, _)| at)
            .collect();
        // the first packet crossed the sender's hop before the change and the observer's after it;
        // the second crossed both slow hops
        assert_eq!(at, vec![100.0, 201.0]);
    }

    /// A resync request crosses the observer's connection, so the observer's stall holds it.
    #[test]
    fn the_observers_stall_holds_its_resync_requests() {
        let net = Net::N4;
        let (stall_start, stall_end) = net.observer_stall.expect("N4 stalls");
        let mut loopback = Loopback::new(&net, 0, WALLET, Instant::now());
        loopback.resyncs.send(
            stall_start + 100.0,
            Delivery::ReliableOrdered,
            pulse::ResyncRequest::default(),
        );
        assert!(loopback.resyncs.deliver(stall_end - 1.0).is_empty());
        let delivered = loopback.resyncs.deliver(f64::INFINITY);
        assert_eq!(delivered.len(), 1);
        assert!(delivered[0].0 >= stall_end, "{}", delivered[0].0);
    }
}
