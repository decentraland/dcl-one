//! What the decoder's work costs for a crowd, with and without logging its detail. Ignored by
//! default: it times wall-clock work, so it is meaningful only in release on an otherwise idle
//! machine:
//! `cargo test --release -p comms --lib pulse::cost_tests -- --ignored --nocapture`.
//!
//! The lines go where `/scene_logs` reads them. What the desktop client's session log and the
//! browser's console add to each line is not in it.

use bevy::log::{
    tracing::subscriber::with_default,
    tracing_subscriber::{layer::SubscriberExt, registry, EnvFilter},
};
use console::log_ring::{next_seq, LogRingLayer};

use super::*;

const PEERS: u32 = 100;
const FIRST_SUBJECT: u32 = 1000;
const FRAMES_PER_SECOND: u32 = 60;
const SECONDS: u32 = 60;
const FRAMES: u32 = FRAMES_PER_SECOND * SECONDS;
/// Each peer sends a delta every third frame: 20 Hz.
const FRAMES_PER_DELTA: u32 = 3;
/// A peer's delta count between two sequence gaps: 5 s at 20 Hz.
const DELTAS_PER_GAP: u32 = 100;
/// The server answers a resync with a full state this many frames later.
const ANSWER_DELAY_FRAMES: u32 = 4;
const PARCEL_INDEX: i32 = 54858;
const RUNS: usize = 3;
const BUDGET_MS: f64 = 0.1;

fn wallet_of(peer: u32) -> String {
    format!("0x{:040x}", peer + 1)
}

fn state(x: f32) -> pulse::PlayerState {
    pulse::PlayerState {
        parcel_index: PARCEL_INDEX,
        position_x: pulse::PlayerState::position_x_quantized(x),
        position_y: pulse::PlayerState::position_y_quantized(2.0),
        position_z: pulse::PlayerState::position_z_quantized(3.0),
        ..Default::default()
    }
}

fn message(body: pulse::server_message::Message) -> pulse::ServerMessage {
    pulse::ServerMessage {
        message: Some(body),
    }
}

fn join(peer: u32) -> pulse::ServerMessage {
    message(pulse::server_message::Message::PlayerJoined(
        pulse::PlayerJoined {
            user_id: wallet_of(peer),
            profile_version: 1,
            state: Some(pulse::PlayerStateFull {
                subject_id: FIRST_SUBJECT + peer,
                sequence: 1,
                server_tick: 1000,
                state: Some(state(1.0)),
            }),
            realm: String::new(),
        },
    ))
}

fn full(peer: u32, sequence: u32, tick: u32) -> pulse::ServerMessage {
    message(pulse::server_message::Message::PlayerStateFull(
        pulse::PlayerStateFull {
            subject_id: FIRST_SUBJECT + peer,
            sequence,
            server_tick: tick,
            state: Some(state(2.0)),
        },
    ))
}

fn delta(peer: u32, baseline_seq: u32, new_seq: u32, tick: u32, x: f32) -> pulse::ServerMessage {
    message(pulse::server_message::Message::PlayerStateDelta(
        pulse::PlayerStateDeltaTier0 {
            subject_id: FIRST_SUBJECT + peer,
            baseline_seq,
            new_seq,
            server_tick: tick,
            position_x: Some(pulse::PlayerStateDeltaTier0::position_x_quantized(x)),
            ..Default::default()
        },
    ))
}

/// What the server sends in each frame: 20 Hz deltas from every peer, a skipped sequence every 5 s
/// per peer, and a full state answering the resync a few frames after the gap.
fn crowd_frames() -> Vec<Vec<pulse::ServerMessage>> {
    let mut frames: Vec<Vec<pulse::ServerMessage>> = (0..FRAMES).map(|_| Vec::new()).collect();
    let mut sequence = vec![1u32; PEERS as usize];
    let mut sent = vec![0u32; PEERS as usize];
    // the frame at which the server answers a peer's resync
    let mut answer_at: Vec<Option<u32>> = vec![None; PEERS as usize];
    for frame in 0..FRAMES {
        let tick = 1000 + frame * 16;
        for peer in 0..PEERS {
            let index = peer as usize;
            if answer_at[index] == Some(frame) {
                // the answer carries the newest state the server has, as a real one does
                answer_at[index] = None;
                frames[frame as usize].push(full(peer, sequence[index], tick));
            }
            if (frame + peer) % FRAMES_PER_DELTA != 0 {
                continue;
            }
            sent[index] += 1;
            let x = 1.0 + (sent[index] % 50) as f32 * 0.1;
            if (sent[index] + peer) % DELTAS_PER_GAP == DELTAS_PER_GAP - 1 {
                // One sequence never arrives: this delta's baseline is ahead of what the client holds.
                sequence[index] += 1;
                let baseline = sequence[index];
                sequence[index] += 1;
                frames[frame as usize].push(delta(peer, baseline, sequence[index], tick, x));
                answer_at[index] = Some(frame + ANSWER_DELAY_FRAMES);
            } else {
                let baseline = sequence[index];
                sequence[index] += 1;
                frames[frame as usize].push(delta(peer, baseline, sequence[index], tick, x));
            }
        }
    }
    frames
}

struct Run {
    median: Duration,
    mean: Duration,
    longest: Duration,
    /// Lines the run logged.
    lines: u64,
}

/// One 60 s run with detail on or off. Only the decoder's work of each frame is timed, logging
/// included; the frame's messages are generated beforehand.
fn run(detail: bool, frames: &[Vec<pulse::ServerMessage>]) -> Run {
    let filter = if detail {
        format!("info,{}=debug", events::TARGET)
    } else {
        "info".to_owned()
    };
    let subscriber = registry()
        .with(LogRingLayer::new())
        .with(EnvFilter::new(filter));
    with_default(subscriber, || timed(frames))
}

fn timed(frames: &[Vec<pulse::ServerMessage>]) -> Run {
    let first = next_seq();
    let base = Instant::now();
    let mut decoder = PulseDecoder::new(PulseParcelGrid::default());
    for peer in 0..PEERS {
        decoder.handle_at(join(peer), base);
    }

    let mut inbound: Vec<Vec<pulse::ServerMessage>> = frames.to_vec();
    let mut times = Vec::with_capacity(frames.len());
    let mut sum = Duration::ZERO;
    let mut panel_rows = 0usize;
    for (index, messages) in inbound.iter_mut().enumerate() {
        let messages = std::mem::take(messages);
        let now = base + Duration::from_micros(index as u64 * 1_000_000 / FRAMES_PER_SECOND as u64);
        let started = Instant::now();

        for message in messages {
            for event in decoder.handle_at(message, now) {
                if let PulseEvent::Resync(request) = event {
                    decoder.resync_sent(request.subject_id);
                }
            }
        }
        for event in decoder.retry_resyncs(now) {
            if let PulseEvent::Resync(request) = event {
                decoder.resync_sent(request.subject_id);
            }
        }
        if (index as u32).is_multiple_of(FRAMES_PER_SECOND) {
            panel_rows += decoder.peers(now).len();
        }

        let elapsed = started.elapsed();
        sum += elapsed;
        times.push(elapsed);
    }
    assert_eq!(panel_rows, PEERS as usize * SECONDS as usize);
    times.sort_unstable();
    Run {
        median: times[times.len() / 2],
        mean: sum / times.len() as u32,
        longest: *times.last().unwrap(),
        lines: next_seq() - first - 1,
    }
}

fn milliseconds(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

fn median_of(mut values: Vec<Duration>) -> Duration {
    values.sort_unstable();
    values[values.len() / 2]
}

#[test]
#[ignore = "times wall-clock work: run in release on an idle machine"]
fn a_crowd_of_a_hundred_costs_under_a_tenth_of_a_millisecond_a_frame() {
    let frames = crowd_frames();
    let messages: usize = frames.iter().map(Vec::len).sum();
    println!(
        "{PEERS} peers, {SECONDS} s at {FRAMES_PER_SECOND} fps, {messages} messages ({:.1} a frame)",
        messages as f64 / FRAMES as f64
    );

    // a throwaway pass warms code and allocator before anything is timed
    run(true, &frames);

    let mut off = Vec::new();
    let mut on = Vec::new();
    for index in 0..RUNS {
        let without = run(false, &frames);
        let with = run(true, &frames);
        println!(
            "run {index}: off median {:.4} ms mean {:.4} ms max {:.3} ms | on median {:.4} ms mean {:.4} ms max {:.3} ms, {} lines",
            milliseconds(without.median),
            milliseconds(without.mean),
            milliseconds(without.longest),
            milliseconds(with.median),
            milliseconds(with.mean),
            milliseconds(with.longest),
            with.lines,
        );
        // or the timings compared nothing
        assert_eq!(without.lines, 0, "the off run logged detail");
        assert!(with.lines > 0, "the on run logged no detail");
        off.push(without);
        on.push(with);
    }
    // Frames differ in how much they log, a third of them nothing: the mean takes in every line.
    let of_runs = |runs: &[Run], time: fn(&Run) -> Duration| {
        milliseconds(median_of(runs.iter().map(time).collect()))
    };
    println!(
        "median frame: off {:.4} ms, on {:.4} ms; {RUNS} runs each",
        of_runs(&off, |run| run.median),
        of_runs(&on, |run| run.median),
    );
    let off = of_runs(&off, |run| run.mean);
    let on = of_runs(&on, |run| run.mean);
    println!("mean frame: off {off:.4} ms, on {on:.4} ms; {RUNS} runs each");

    assert!(
        on - off < BUDGET_MS,
        "detail costs {:.4} ms a frame",
        on - off
    );
}
