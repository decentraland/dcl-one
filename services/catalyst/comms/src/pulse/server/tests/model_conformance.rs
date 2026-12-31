//! The explorer's replication rig and self replica stand in for this server with a model of it
//! (`rendering/bevy-explorer/source/crates/avatar/src/self_replica/server.rs`). This test plays
//! scripted inputs of one subject through the server and keeps what one observer is sent at each
//! tick in `model_conformance.json`; the model's test plays the same inputs and expects the same
//! messages, byte for byte. A change to what the server sends fails here first: rewrite the file
//! with `PULSE_MODEL_CONFORMANCE_WRITE=1` and change the model to match.
//!
//! No case plays a scene animation, a scene file's registration, a pointing target, an emote or a
//! second subject, so a change to what the server sends of those does not fail here. The observer
//! stands at 16, 48, 128 and 272 m, so a tier's radius that moves between two of these does not
//! fail either.
//!
//! The subject's first input stands for its handshake's initial state, and a refused subject is
//! cleaned up as its disconnection cleans it up; what that cleanup sends the observer is listed
//! with the tick after it, as the model sends it. Every input carries the time the subject sampled
//! it (`sample_ms`, on a clock of its own that wraps during each case); the handshake's carries
//! none to the server, as a handshake's initial state does not.

use serde_json::{Value, json};

use super::*;
use crate::protocol::pulse::decentraland::pulse::{
    PlayerAnimationFlags, PlayerLeft, PlayerState, PlayerStateInput, ResyncRequest, TeleportRequest,
};
use crate::pulse::messages::spec;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/pulse/server/tests/model_conformance.json"
);

const OBSERVER: u32 = 3;
const SUBJECT: u32 = 7;
/// The model's subject: `Address::repeat_byte(0xcc)`.
const WALLET: &str = "0xcccccccccccccccccccccccccccccccccccccccc";
const REALM: &str = "rig";
const PROFILE_VERSION: i32 = 1;
/// The model's clock starts here, and so do the inputs.
const START: u32 = 1_000_000;
/// The server's first tick counts 1.
const FIRST_TICK: u32 = 1;
/// The subject's clock when the case starts, milliseconds: it wraps at 2^16 1.5 s in.
const SENDER_CLOCK: u32 = 64_000;

/// The subject's clock, as an input's `sample_ms` reads it, `sent` ms into the case.
fn sampled(sent: u32) -> u32 {
    (SENDER_CLOCK + sent) & 0xFFFF
}

enum Step {
    /// The observer stands at `local` (x, z) metres in parcel `parcel` (x, z).
    Observer {
        parcel: (i32, i32),
        local: (f32, f32),
    },
    Input {
        now: u32,
        state: PlayerState,
        sample_ms: u32,
    },
    Teleport {
        now: u32,
        request: TeleportRequest,
    },
    Resync {
        now: u32,
    },
    Tick {
        now: u32,
    },
}

impl Step {
    fn now(&self) -> u32 {
        match self {
            Step::Observer { .. } => START,
            Step::Input { now, .. }
            | Step::Teleport { now, .. }
            | Step::Resync { now }
            | Step::Tick { now } => *now,
        }
    }
}

fn parcel_index(x: i32, z: i32) -> i32 {
    ParcelEncoder::new(ParcelEncoderOptions::default()).encode(x, z)
}

/// The subject in parcel (0, 0) at `x` metres east and 8 north, running east at `speed` m/s:
/// standing at 0.
fn running(x: f32, speed: f32) -> PlayerState {
    PlayerState {
        parcel_index: parcel_index(0, 0),
        position_x: spec::POSITION_X.encode(x),
        position_y: spec::POSITION_Y.encode(0.0),
        position_z: spec::POSITION_Z.encode(8.0),
        velocity_x: spec::VELOCITY_X.encode(speed),
        velocity_y: spec::VELOCITY_Y.encode(0.0),
        velocity_z: spec::VELOCITY_Z.encode(0.0),
        rotation_y: spec::ROTATION_Y.encode(90.0),
        movement_blend: spec::MOVEMENT_BLEND.encode(if speed > 0.0 { 2.0 } else { 0.0 }),
        slide_blend: spec::SLIDE_BLEND.encode(0.0),
        head_yaw: Some(spec::HEAD_YAW.encode(10.0 * speed)),
        head_pitch: Some(spec::HEAD_PITCH.encode(0.0)),
        state_flags: PlayerAnimationFlags::Grounded as u32,
        ..Default::default()
    }
}

/// The inputs of a subject running east across parcel (0, 0), sampled ten a second from `from` ms
/// on for `count`, each a little late by the uplink.
fn run_east(from: u32, count: u16) -> Vec<Step> {
    const LATE: [u32; 8] = [0, 7, 23, 3, 41, 12, 0, 30];
    (0..count)
        .map(|step| {
            let sent = from + u32::from(step) * 100;
            Step::Input {
                now: START + sent + LATE[usize::from(step) % LATE.len()],
                state: running(1.0 + 0.6 * f32::from(step % 24), 6.0),
                sample_ms: sampled(sent),
            }
        })
        .collect()
}

/// The server's ticks from `from` ms to before `to`, every 50 ms.
fn ticks(from: u32, to: u32) -> Vec<Step> {
    (from..to)
        .step_by(50)
        .map(|at| Step::Tick { now: START + at })
        .collect()
}

/// `steps` in time order; at the same time, in the order given.
fn in_order(mut steps: Vec<Step>) -> Vec<Step> {
    steps.sort_by_key(Step::now);
    steps
}

/// Moving, repeating itself, standing, a resync, and a teleport with an input behind it before
/// the tick, the observer 16 m away.
fn near() -> Vec<Step> {
    let mut steps = vec![Step::Observer {
        parcel: (0, 1),
        local: (8.0, 8.0),
    }];
    steps.extend(run_east(0, 20));
    // a repeat of an input changes nothing
    steps.push(Step::Input {
        now: START + 1_020,
        state: running(1.0 + 0.6 * 10.0, 6.0),
        sample_ms: sampled(1_010),
    });
    // standing, said again and again
    for step in 0..5 {
        steps.push(Step::Input {
            now: START + 2_000 + step * 100,
            state: running(13.0, 0.0),
            sample_ms: sampled(2_000 + step * 100),
        });
    }
    steps.push(Step::Resync { now: START + 1_510 });
    steps.push(Step::Teleport {
        now: START + 2_610,
        request: TeleportRequest {
            parcel_index: parcel_index(0, 0),
            position_x: spec::POSITION_X.encode(3.0),
            position_y: spec::POSITION_Y.encode(0.0),
            position_z: spec::POSITION_Z.encode(8.0),
            realm: REALM.into(),
        },
    });
    // before the tick that sends the teleport, which sends the teleport's own state
    steps.push(Step::Input {
        now: START + 2_620,
        state: running(3.5, 6.0),
        sample_ms: sampled(2_620),
    });
    steps.extend(ticks(25, 3_000));
    in_order(steps)
}

/// The observer walks away through the mid and far tiers, the subject stopping while it is far,
/// back near while the subject stands, out of sight long enough to be swept, and back.
fn tiers() -> Vec<Step> {
    let observer = |at: u32, parcel_z: i32| {
        (
            at,
            Step::Observer {
                parcel: (0, parcel_z),
                local: (8.0, 8.0),
            },
        )
    };
    let mut steps = run_east(0, 30);
    steps.extend((0..8).map(|step| Step::Input {
        now: START + 3_000 + step * 100,
        state: running(13.0, 0.0),
        sample_ms: sampled(3_000 + step * 100),
    }));
    steps.extend(run_east(3_800, 20));
    steps.extend(ticks(20, 9_000));
    // the observer's moves go before the tick at the same time
    let mut timed: Vec<(u32, Step)> = steps
        .into_iter()
        .map(|step| (step.now() - START, step))
        .collect();
    timed.extend([
        observer(0, 1),      // 16 m: near
        observer(1_000, 3),  // 48 m: mid
        observer(2_000, 8),  // 128 m: far
        observer(3_200, 1),  // near again, the subject standing: the full state
        observer(3_500, 17), // 272 m: out of sight, swept after 3 s
        observer(8_000, 1),
    ]);
    timed.sort_by_key(|(at, step)| (*at, !matches!(step, Step::Observer { .. })));
    timed.into_iter().map(|(_, step)| step).collect()
}

/// A stalled uplink that delivers two seconds of inputs at once, four past the input budget, each
/// placed at most the window before its arrival and after the one before: the server drops the
/// four, publishes nothing for them and keeps the sender.
fn burst() -> Vec<Step> {
    let mut steps = vec![Step::Observer {
        parcel: (0, 1),
        local: (8.0, 8.0),
    }];
    steps.extend(run_east(0, 10));
    for step in 0..20u16 {
        steps.push(Step::Input {
            now: START + 3_000,
            state: running(2.0 + 0.5 * f32::from(step), 6.0),
            sample_ms: sampled(1_000 + u32::from(step) * 100),
        });
    }
    steps.extend(run_east(3_100, 5));
    steps.extend(ticks(25, 4_000));
    in_order(steps)
}

/// A teleport out of the observer's sight and enough inputs after it for the server's history to
/// lose it, the observer back before the sweep: the teleport goes out as the newest state.
fn history() -> Vec<Step> {
    let observer = |at: u32, parcel_z: i32| {
        let step = Step::Observer {
            parcel: (0, parcel_z),
            local: (8.0, 8.0),
        };
        (at, step)
    };
    let mut steps = run_east(0, 10);
    steps.push(Step::Teleport {
        now: START + 1_110,
        request: TeleportRequest {
            parcel_index: parcel_index(0, 0),
            position_x: spec::POSITION_X.encode(3.0),
            position_y: spec::POSITION_Y.encode(0.0),
            position_z: spec::POSITION_Z.encode(8.0),
            realm: REALM.into(),
        },
    });
    steps.extend(run_east(1_200, 28));
    steps.extend(ticks(20, 4_200));
    let mut timed: Vec<(u32, Step)> = steps
        .into_iter()
        .map(|step| (step.now() - START, step))
        .collect();
    timed.extend([observer(0, 1), observer(1_050, 17), observer(3_700, 1)]);
    timed.sort_by_key(|(at, step)| (*at, !matches!(step, Step::Observer { .. })));
    timed.into_iter().map(|(_, step)| step).collect()
}

/// An uplink that delivers more than the budget again and again, each burst within a second of the
/// one before: the server drops what is past the budget, and after five seconds of it disconnects
/// the sender, which leaves the observer.
fn overflow() -> Vec<Step> {
    let mut steps = vec![Step::Observer {
        parcel: (0, 1),
        local: (8.0, 8.0),
    }];
    steps.extend(run_east(0, 2));
    for burst in 0..7u32 {
        let at = 1_000 + burst * 900;
        steps.extend((0..19u16).map(|step| Step::Input {
            now: START + at,
            state: running(1.0 + 0.5 * f32::from(step), 6.0),
            sample_ms: sampled(at + u32::from(step)),
        }));
    }
    steps.extend(run_east(6_600, 2));
    steps.extend(
        (25..7_000)
            .step_by(450)
            .map(|at| Step::Tick { now: START + at }),
    );
    in_order(steps)
}

/// An uplink that turns more than two seconds slower than the fastest it has been: the first input
/// that late starts the sender's clock afresh, so it and the ones after it go out at their arrival,
/// not at most the window before it.
fn slower_route() -> Vec<Step> {
    let mut steps = vec![Step::Observer {
        parcel: (0, 1),
        local: (8.0, 8.0),
    }];
    steps.extend(run_east(0, 10));
    steps.extend((10..20u16).map(|step| {
        let sent = u32::from(step) * 100;
        Step::Input {
            now: START + sent + 2_100,
            state: running(1.0 + 0.6 * f32::from(step), 6.0),
            sample_ms: sampled(sent),
        }
    }));
    steps.extend(ticks(25, 4_200));
    in_order(steps)
}

fn hex_message(message: &ServerMessage, mode: PacketMode) -> Value {
    json!({
        "reliable": mode == PacketMode::Reliable,
        "message": hex::encode(message.encode_to_vec()),
    })
}

/// The steps of a case with what the observer is sent at each tick.
fn play(steps: &[Step]) -> Vec<Value> {
    let mut srv = PulseServer::new();
    authed(&mut srv, OBSERVER, "0x0b5e7e70");
    srv.peers
        .get_mut(&OBSERVER)
        .expect("the observer is connected")
        .features = FEATURE_SCENE_ANIMATION;
    authed(&mut srv, SUBJECT, WALLET);
    srv.profiles.set(SUBJECT, PROFILE_VERSION);
    srv.tick_counter = FIRST_TICK - 1;
    let initial = |state: PlayerState| PlayerInitialState {
        state: Some(state),
        realm: REALM.into(),
        ..Default::default()
    };
    let (mut joined, mut gone) = (false, false);
    let mut between: Vec<Value> = Vec::new();
    let mut out = Vec::new();
    for step in steps {
        match step {
            Step::Observer { parcel, local } => {
                let mut state = PlayerState {
                    parcel_index: parcel_index(parcel.0, parcel.1),
                    ..Default::default()
                };
                state.set_position_x_f(local.0);
                state.set_position_z_f(local.1);
                srv.seed_initial_state(OBSERVER, START, &initial(state));
                let at = srv
                    .board
                    .try_read(OBSERVER)
                    .expect("the observer stands")
                    .global_position;
                out.push(json!({
                    "kind": "observer",
                    "x": f64::from(at.x),
                    "z": f64::from(at.z),
                }));
            }
            Step::Input {
                now,
                state,
                sample_ms,
            } => {
                out.push(json!({
                    "kind": "input",
                    "now": now,
                    "sample_ms": sample_ms,
                    "state": hex::encode(state.encode_to_vec()),
                }));
                if gone {
                    continue;
                }
                if !joined {
                    srv.seed_initial_state(SUBJECT, *now, &initial(state.clone()));
                    joined = true;
                    continue;
                }
                let input = client_msg(client_message::Message::Input(PlayerStateInput {
                    state: Some(state.clone()),
                    sample_ms: Some(*sample_ms),
                }));
                let action = srv.dispatch(SUBJECT, channel::UNRELIABLE_SEQUENCED, &input, 0, *now);
                if matches!(action, Action::Reject { .. }) {
                    gone = true;
                    let left = ServerMessage {
                        message: Some(server_message::Message::PlayerLeft(PlayerLeft {
                            subject_id: SUBJECT,
                        })),
                    };
                    between.extend(
                        srv.remove_peer_state(SUBJECT)
                            .into_iter()
                            .filter(|observer| *observer == OBSERVER)
                            .map(|_| hex_message(&left, PacketMode::Reliable)),
                    );
                }
            }
            Step::Teleport { now, request } => {
                out.push(json!({
                    "kind": "teleport",
                    "now": now,
                    "request": hex::encode(request.encode_to_vec()),
                }));
                let teleport = client_msg(client_message::Message::Teleport(request.clone()));
                assert_eq!(
                    srv.dispatch(SUBJECT, channel::RELIABLE, &teleport, 0, *now),
                    Action::Applied
                );
            }
            Step::Resync { now } => {
                out.push(json!({ "kind": "resync", "now": now }));
                let resync = client_msg(client_message::Message::Resync(ResyncRequest {
                    subject_id: SUBJECT,
                    known_seq: 0,
                }));
                srv.dispatch(OBSERVER, channel::RELIABLE, &resync, 0, *now);
            }
            Step::Tick { now } => {
                let mut sent = std::mem::take(&mut between);
                sent.extend(
                    srv.simulate(*now)
                        .into_iter()
                        .filter(|out| out.target == OBSERVER)
                        .map(|out| hex_message(&out.message, out.mode)),
                );
                out.push(json!({ "kind": "tick", "now": now, "sent": sent }));
            }
        }
    }
    out
}

fn fixture() -> Value {
    let cases: Vec<Value> = [
        ("near", near()),
        ("tiers", tiers()),
        ("burst", burst()),
        ("history", history()),
        ("overflow", overflow()),
        ("slower route", slower_route()),
    ]
    .into_iter()
    .map(|(name, steps)| {
        json!({
            "name": name,
            "first_tick": FIRST_TICK,
            "steps": play(&steps),
        })
    })
    .collect();
    json!({
        "about": "Written by model_conformance.rs; read by the explorer's Pulse server model.",
        "wallet": WALLET,
        "subject": SUBJECT,
        "realm": REALM,
        "profile_version": PROFILE_VERSION,
        "clock_start_ms": START,
        "cases": cases,
    })
}

/// `fixture` as the file keeps it: a line per step, so a change to what the server sends shows as
/// the steps it changes.
fn written(mut fixture: Value) -> String {
    let cases: Vec<String> = fixture["cases"]
        .take()
        .as_array()
        .expect("cases")
        .iter()
        .map(|case| {
            let steps = case["steps"].as_array().expect("steps");
            let steps: Vec<String> = steps.iter().map(Value::to_string).collect();
            format!(
                "{{\"name\":{},\"first_tick\":{},\"steps\":[\n{}\n]}}",
                case["name"],
                case["first_tick"],
                steps.join(",\n")
            )
        })
        .collect();
    let about = fixture.as_object_mut().expect("an object");
    about.remove("cases");
    let about = fixture.to_string();
    let about = about.trim_end_matches('}');
    format!("{about},\n\"cases\":[\n{}\n]}}\n", cases.join(",\n"))
}

/// the server sends the observer what `model_conformance.json` says it does, which the
/// explorer's model of the server is held to
#[test]
fn the_server_sends_what_the_model_is_held_to() {
    let played = fixture();
    if std::env::var_os("PULSE_MODEL_CONFORMANCE_WRITE").is_some() {
        std::fs::write(FIXTURE, written(played.clone())).expect("the fixture is written");
    }
    let kept: Value = serde_json::from_str(
        &std::fs::read_to_string(FIXTURE).expect("the fixture is kept beside this test"),
    )
    .expect("json");
    if kept == played {
        return;
    }
    // the first step that differs, to read without a local rewrite
    let cases = played["cases"].as_array().map_or(0, Vec::len);
    let first = (0..cases).find_map(|case| {
        let (was, now) = (
            &kept["cases"][case]["steps"],
            &played["cases"][case]["steps"],
        );
        let len = |steps: &Value| steps.as_array().map_or(0, Vec::len);
        (0..len(was).max(len(now)))
            .find(|&at| was[at] != now[at])
            .map(|at| {
                let name = played["cases"][case]["name"].clone();
                (name, at, was[at].clone(), now[at].clone())
            })
    });
    panic!(
        "the server no longer sends what model_conformance.json holds: rewrite it with \
         PULSE_MODEL_CONFORMANCE_WRITE=1 and change the explorer's model to match; first \
         difference (case, step, kept, played): {first:?}"
    );
}

/// the cases reach what they are for: a delta dropped for a repeat, a resync and a teleport
/// answered, every tier, the full state on a nearer tier, a sweep, inputs past the budget dropped
/// with the sender kept, a velocity sent at the far tier, a late input sent at its sample time, the
/// sender's clock started afresh, a teleport the history has lost and a sender disconnected for its
/// overflow
#[test]
fn the_cases_reach_what_they_are_for() {
    let kinds = |steps: &[Step]| -> Vec<String> {
        play(steps)
            .iter()
            .filter(|step| step["kind"] == "tick")
            .flat_map(|step| step["sent"].as_array().cloned().unwrap_or_default())
            .map(|sent| {
                let bytes = hex::decode(sent["message"].as_str().expect("hex")).expect("hex");
                let message = ServerMessage::decode(&*bytes).expect("a message");
                match message.message.expect("a message") {
                    server_message::Message::PlayerJoined(_) => "joined",
                    server_message::Message::PlayerLeft(_) => "left",
                    server_message::Message::PlayerStateFull(_) => "full",
                    server_message::Message::PlayerStateDelta(_) => "delta",
                    server_message::Message::Teleported(_) => "teleported",
                    _ => "other",
                }
                .to_owned()
            })
            .collect()
    };
    let count = |kinds: &[String], kind: &str| kinds.iter().filter(|k| *k == kind).count();
    let near = kinds(&near());
    assert_eq!(count(&near, "joined"), 1, "{near:?}");
    assert_eq!(count(&near, "full"), 1, "{near:?}");
    assert_eq!(count(&near, "teleported"), 1, "{near:?}");
    assert!(count(&near, "delta") > 20, "{near:?}");
    let tiers = kinds(&tiers());
    assert_eq!(count(&tiers, "joined"), 2, "{tiers:?}");
    assert_eq!(count(&tiers, "left"), 1, "{tiers:?}");
    assert_eq!(count(&tiers, "full"), 1, "{tiers:?}");
    let burst = kinds(&burst());
    assert_eq!(count(&burst, "left"), 0, "{burst:?}");
    let overflow = kinds(&overflow());
    assert_eq!(count(&overflow, "left"), 1, "{overflow:?}");
    assert_eq!(overflow.last().map(String::as_str), Some("left"));

    // the teleport is the eleventh state, and goes out as one the history still holds
    let teleported: Vec<u32> = play(&history())
        .iter()
        .filter_map(|step| step["sent"].as_array().cloned())
        .flatten()
        .filter_map(|sent| {
            let bytes = hex::decode(sent["message"].as_str().expect("hex")).expect("hex");
            match ServerMessage::decode(&*bytes).expect("a message").message {
                Some(server_message::Message::Teleported(teleported)) => Some(teleported.sequence),
                _ => None,
            }
        })
        .collect();
    assert_eq!(teleported.len(), 1, "{teleported:?}");
    assert!(teleported[0] >= 10 + 20, "{teleported:?}");

    // each delta a case sends: the tick that sends it, its time, whether it carries a velocity and
    // how many states it moves the observer on
    let deltas = |steps: &[Step]| -> Vec<(u32, u32, bool, u32)> {
        play(steps)
            .iter()
            .filter(|step| step["kind"] == "tick")
            .flat_map(|step| {
                let now = u32::try_from(step["now"].as_u64().expect("a time")).expect("a tick");
                let sent = step["sent"].as_array().cloned().unwrap_or_default();
                sent.into_iter().map(move |sent| (now, sent))
            })
            .filter_map(|(now, sent)| {
                let bytes = hex::decode(sent["message"].as_str().expect("hex")).expect("hex");
                match ServerMessage::decode(&*bytes).expect("a message").message {
                    Some(server_message::Message::PlayerStateDelta(delta)) => Some((
                        now,
                        delta.server_tick,
                        delta.velocity_x.is_some(),
                        delta.new_seq.wrapping_sub(delta.baseline_seq),
                    )),
                    _ => None,
                }
            })
            .collect()
    };
    // the subject stops while the observer is far: the far tier sends the new velocity
    let far = START + 2_000..START + 3_200;
    assert!(
        deltas(&self::tiers())
            .iter()
            .any(|(now, _, velocity, _)| far.contains(now) && *velocity),
        "no far delta with a velocity"
    );
    // the input sampled 1.2 s in came 41 ms late, and goes out at its sample time
    let times: Vec<u32> = deltas(&self::near()).iter().map(|delta| delta.1).collect();
    assert!(
        times.contains(&(START + 1_200)) && !times.contains(&(START + 1_241)),
        "{times:?}"
    );

    // past the reset each input goes out at its arrival, the first included
    let times: Vec<u32> = deltas(&self::slower_route())
        .iter()
        .map(|delta| delta.1)
        .filter(|time| *time > START + 1_000)
        .collect();
    let arrivals: Vec<u32> = (0..10).map(|step| START + 3_100 + step * 100).collect();
    assert_eq!(times, arrivals);

    // the tick after the burst moves the observer on by the 16 inputs the budget held, not the
    // 20 that came, and the inputs after it are still sent
    let burst = deltas(&self::burst());
    let after = burst
        .iter()
        .find(|delta| delta.0 > START + 3_000)
        .expect("a delta after the burst");
    assert_eq!(after.3, 16, "{burst:?}");
    assert!(
        burst.iter().any(|delta| delta.0 > START + 3_100),
        "{burst:?}"
    );
}
