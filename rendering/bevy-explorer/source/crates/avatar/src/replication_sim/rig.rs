//! One run: a scenario played through the sender, the network, the Pulse server and decoder into a
//! [`Receiver`], on one virtual clock. Records the source's avatar at each of its frames and the
//! observer's at each of its own.

use std::collections::BTreeMap;
use std::time::Duration;

use alloy_core::primitives::Address;
use bevy::{math::Vec3, platform::time::Instant};
use comms::pulse::{PulseDecoder, PulseEvent, PulseParcelGrid};
use dcl_component::proto_components::{kernel::comms::rfc4, pulse};

use super::{
    link_sim::{Delivery, Link, LinkSpec},
    sender::Sender,
    server::Server,
    source::{Scenario, SOURCE_FRAME},
    Arrival, Clip, Crossfade, Net, Receiver,
};

/// The source player's wallet.
pub const SOURCE_WALLET: Address = Address::repeat_byte(0xaa);
/// The Pulse server's tick for the source's tier as the observer sees it, seconds.
pub(super) const TICK: f64 = 0.05;
/// How long the observer is recorded past the end of the scenario, seconds.
const TAIL: f64 = 1.0;

/// When the observer renders its frames.
#[derive(Debug, Clone, Copy)]
pub struct Frames {
    pub fps: f64,
    /// Every this many seconds one frame takes the second number of seconds instead.
    pub hiccup: Option<(f64, f64)>,
}

impl Frames {
    pub const fn at(fps: f64) -> Self {
        Self { fps, hiccup: None }
    }
}

/// One side's avatar at one frame.
#[derive(Debug, Clone)]
pub struct Sample {
    pub t: f64,
    pub pos: Vec3,
    pub yaw: f32,
    /// Each clip's share of the pose.
    pub weights: BTreeMap<Clip, f32>,
}

impl Sample {
    /// The clip with the largest share.
    pub fn dominant(&self) -> Option<Clip> {
        self.weights
            .iter()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(clip, _)| *clip)
    }
}

pub struct Recording {
    /// At the source's frames, `SOURCE_FRAME` apart.
    pub source: Vec<Sample>,
    /// At the observer's frames, from the first the avatar is placed in.
    pub observer: Vec<Sample>,
    /// The mean time the Pulse path takes, seconds.
    pub path_delay: f64,
}

/// What reaches the observer on one of its connections.
enum Delivered {
    Pulse(pulse::ServerMessage),
    LiveKit(rfc4::SceneDrivenAnimation),
}

/// One direction of one path, as two hops: the source's and the observer's.
struct Path<T> {
    up: Link<T>,
    down: Link<T>,
}

impl<T> Path<T> {
    fn new(up: LinkSpec, down: LinkSpec, delivery: Delivery, seed: u64) -> Self {
        Self {
            up: Link::new(up, delivery, seed),
            down: Link::new(down, delivery, seed ^ 0x5555),
        }
    }

    /// The relay forwards each send as it arrives.
    fn relay(&mut self, now_ms: f64) {
        for (at, payload) in self.up.deliver(now_ms) {
            self.down.send(at, payload);
        }
    }
}

/// Play `scenario` under `net` into `receiver`, with the observer's frames at `frames` and the
/// network's draws from `seed`.
pub fn run(
    scenario: &Scenario,
    net: &Net,
    frames: Frames,
    seed: u64,
    receiver: &mut impl Receiver,
) -> Recording {
    let grid = PulseParcelGrid::default();
    let observer_hop = |spec: LinkSpec| LinkSpec {
        stall: net.observer_stall,
        ..spec
    };
    let seed = seed.wrapping_mul(16);
    // Pulse: inputs up, then the server's ticks down on two channels; resync requests go back up
    let mut inputs = Link::new(net.pulse, Delivery::UnreliableSequenced, seed + 1);
    let mut down_unreliable = Link::new(
        observer_hop(net.pulse),
        Delivery::UnreliableSequenced,
        seed + 2,
    );
    let mut down_reliable = Link::new(observer_hop(net.pulse), Delivery::ReliableOrdered, seed + 3);
    let mut resyncs = Link::new(net.pulse, Delivery::ReliableOrdered, seed + 4);
    let mut livekit = Path::new(
        net.livekit,
        observer_hop(net.livekit),
        Delivery::Unreliable,
        seed + 5,
    );

    let mut sender = Sender::new(SOURCE_WALLET, grid);
    let mut server = Server::new(SOURCE_WALLET);
    let mut decoder = PulseDecoder::new(grid);
    let clock = Instant::now();
    let instant = |t: f64| clock + Duration::from_secs_f64(t);

    let mut source_fade = Crossfade::default();
    let mut source = Vec::with_capacity(scenario.frames.len());
    let mut observer_fade = Crossfade::default();
    let mut observer = Vec::new();

    let end = scenario.duration + TAIL;
    let mut source_i = 0usize;
    // the server's ticks fall where they will against the source's frames
    let mut tick_t = TICK * (seed % 50) as f64 / 50.0;
    let mut frame_t = 1.0 / frames.fps;
    let mut last_frame_t = 0.0;
    loop {
        let source_t = source_i as f64 * SOURCE_FRAME;
        let now = source_t.min(tick_t).min(frame_t);
        if now > end {
            break;
        }
        let now_ms = now * 1000.0;
        if now == source_t {
            // past its script the source stands as it ended
            let mut frame = scenario.frames[source_i.min(scenario.frames.len() - 1)].clone();
            frame.t = source_t;
            if let Some(sent) = sender.frame(&frame) {
                if let Some(state) = sent.state {
                    inputs.send(now_ms, state);
                }
                if let Some(anim) = sent.anim {
                    livekit.up.send(now_ms, anim);
                }
            }
            source_fade.play(frame.clip, frame.transition);
            source_fade.advance(SOURCE_FRAME as f32);
            source.push(Sample {
                t: source_t,
                pos: frame.pos,
                yaw: frame.yaw,
                weights: source_fade.weights(),
            });
            source_i += 1;
        } else if now == tick_t {
            for (at, state) in inputs.deliver(now_ms) {
                server.input(at, state);
            }
            for (_, request) in resyncs.deliver(now_ms) {
                server.resync(request);
            }
            if let Some((message, reliable)) = server.tick() {
                if reliable {
                    down_reliable.send(now_ms, message);
                } else {
                    down_unreliable.send(now_ms, message);
                }
            }
            tick_t += TICK;
        } else {
            livekit.relay(now_ms);
            let mut arrived: Vec<(f64, Delivered)> = down_unreliable
                .deliver(now_ms)
                .into_iter()
                .chain(down_reliable.deliver(now_ms))
                .map(|(at, message)| (at, Delivered::Pulse(message)))
                .chain(
                    livekit
                        .down
                        .deliver(now_ms)
                        .into_iter()
                        .map(|(at, anim)| (at, Delivered::LiveKit(anim))),
                )
                .collect();
            arrived.sort_by(|a, b| a.0.total_cmp(&b.0));
            for (at_ms, delivered) in arrived {
                let at = at_ms / 1000.0;
                let message = match delivered {
                    Delivered::LiveKit(anim) => {
                        receiver.receive(at, Arrival::SceneAnim(anim));
                        continue;
                    }
                    Delivered::Pulse(message) => message,
                };
                for event in decoder.handle_at(message, instant(at)) {
                    match event {
                        PulseEvent::Movement {
                            movement,
                            timestamp,
                            teleport,
                            ..
                        } => receiver.receive(
                            at,
                            Arrival::Movement {
                                movement,
                                timestamp,
                                teleport,
                            },
                        ),
                        PulseEvent::Resync(request) => resyncs.send(at_ms, request),
                        _ => {}
                    }
                }
            }
            for event in decoder.retry_resyncs(instant(now)) {
                if let PulseEvent::Resync(request) = event {
                    resyncs.send(now_ms, request);
                }
            }

            if let Some(pose) = receiver.frame(now) {
                if let Some((clip, transition)) = pose.anim {
                    observer_fade.play(clip, transition);
                }
                observer_fade.advance((now - last_frame_t) as f32);
                observer.push(Sample {
                    t: now,
                    pos: pose.pos,
                    yaw: pose.yaw,
                    weights: observer_fade.weights(),
                });
            }
            last_frame_t = now;
            frame_t = match frames.hiccup {
                Some((every, long))
                    if ((frame_t + 1.0 / frames.fps) / every).floor()
                        > (frame_t / every).floor() =>
                {
                    frame_t + long
                }
                _ => frame_t + 1.0 / frames.fps,
            };
        }
    }
    Recording {
        source,
        observer,
        path_delay: net.pulse_delay(),
    }
}
