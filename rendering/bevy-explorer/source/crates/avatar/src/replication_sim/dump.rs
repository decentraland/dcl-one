//! A run's frames as a self replica recording (`dcl-self-replica/2`, `self_replica::record`), so
//! the analyzers that read that format read the rig's runs as they read the self replica's and two
//! live clients'. With `REPLICATION_SIM_DUMP=<dir>` set, each run of a cell writes
//! `<dir>/<cell>__<fps>fps_s<seed>.jsonl`, and each cell also prints its 60 fps run's report beside
//! the worst of its runs, as `fps60 <cell> | …`. Unset, nothing is written or printed.
//!
//! The rig's two clients write one recording:
//! - `header`: `format`, `clock` (`rig`: seconds on the rig's virtual clock), `tickMs`, `seed`,
//!   `tier`, `offsetEast` (0), `overPulse` (the source's clips go in its Pulse inputs), `net`
//!   (`name`; `pulse`, the observer's hop down, and `senderPulse`, the sender's up to the server,
//!   as the self replica names them, each `oneWayMs`, `pathMs` (the path to the server,
//!   [`LinkSpec::server_path_ms`]) and `jitterMs`) and `rig` (`cell`, `scenario`, `fps`, `warmUp`).
//! - `frame`, one at each of the source's frames and each of the observer's, in time order, one
//!   line where the two fall together: `player`, the source (`pos` in metres, `yaw` in degrees about
//!   up, zero facing north, as the self replica records them), on every line, straight between
//!   its own frames on a line of the observer's alone; `ghost`, the observer's avatar on its own
//!   frames only, with `play` as the self replica records it and `tSent` the source time its
//!   playhead plays ([`Sample::t_play`]); `dt`, the observer's frame time on its frames and the
//!   source's on the others.
//! - `footer`: `frames` and `rig`, the run's own measures ([`Metrics`]) as the rig computes them
//!   from the same frames, for a cross-check of an analyzer against the rig.
//!
//! Times keep six decimals, a microsecond, and positions six too, all the rig's single precision
//! holds a few hundred metres out, so a velocity change over a tenth of a second read from the
//! file stays within a few thousandths of the rig's.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use serde_json::{json, Value};

use super::{
    metrics::{source_pos, Metrics},
    rig::{Frames, Recording, Sample, TICK},
    source::{Scenario, SOURCE_FRAME},
    Net,
};
use crate::{
    link_sim::LinkSpec,
    self_replica::record::{playback_json, round, yaw_degrees, FORMAT},
};

/// The directory a cell's runs are written to, from `REPLICATION_SIM_DUMP`; `None` when unset.
pub(super) fn dir() -> Option<PathBuf> {
    dir_of(std::env::var_os("REPLICATION_SIM_DUMP"))
}

/// The explorer's workspace, where the readme's commands run; `cargo test` runs a crate's tests in
/// the crate's own directory.
const WORKSPACE: &str = concat!(env!("DCL_ONE_ROOT"), "/rendering/bevy-explorer/source");

/// `REPLICATION_SIM_DUMP`'s directory: a relative path from the explorer's workspace, so the
/// readme's commands read what they wrote.
fn dir_of(value: Option<std::ffi::OsString>) -> Option<PathBuf> {
    value
        .filter(|dir| !dir.is_empty())
        .map(|dir| Path::new(WORKSPACE).join(dir))
}

/// The places of a second a frame's time is written to: a microsecond.
const TIME_PLACES: i32 = 6;

/// A frame time as it is written, in whole microseconds: a source frame and an observer frame that
/// round to the same one are one instant, so no two lines of a dump share a time.
fn instant(t: f64) -> i64 {
    (t * 10f64.powi(TIME_PLACES)).round() as i64
}

fn hop(spec: &LinkSpec) -> Value {
    json!({ "oneWayMs": spec.one_way_ms, "pathMs": spec.server_path_ms(), "jitterMs": spec.jitter_ms })
}

fn vec3(v: bevy::math::Vec3) -> Value {
    json!([
        round(v.x as f64, 6),
        round(v.y as f64, 6),
        round(v.z as f64, 6)
    ])
}

fn degrees(radians: f32) -> Value {
    round(yaw_degrees(radians) as f64, 3)
}

fn side(pos: bevy::math::Vec3, yaw: f32) -> Value {
    json!({ "pos": vec3(pos), "yaw": degrees(yaw) })
}

/// The ghost of an observer frame.
fn ghost(o: &Sample) -> Value {
    let mut ghost = side(o.pos, o.yaw);
    ghost["play"] = match &o.playback {
        Some(probe) => playback_json(probe, None),
        None => json!({}),
    };
    // to a microsecond, as the frame's own time
    ghost["play"]["tSent"] = o.t_play.map_or(Value::Null, |t| round(t, 6));
    ghost
}

fn footer(frames: usize, m: &Metrics) -> Value {
    json!({
        "type": "footer",
        "frames": frames,
        "dropped": 0,
        "rig": {
            "latencyMs": round(m.latency_ms, 3),
            "posP50Cm": round(m.pos_p50_cm as f64, 4),
            "posP95Cm": round(m.pos_p95_cm as f64, 4),
            "posP95AtLatencyCm": round(m.pos_p95_at_latency_cm as f64, 4),
            "velocityJumpP99": round(m.velocity_jump_p99 as f64, 5),
            "extrapolating": round(m.extrapolating as f64, 5),
            "hardResets": m.hard_resets,
        },
    })
}

/// The lines of one run's recording: `recording` of `scenario` under `net`, the cell `cell`'s run
/// at `frames` with the network's draws from `seed`, and its measures `m`.
pub(super) fn lines(
    cell: &str,
    scenario: &Scenario,
    net: &Net,
    frames: Frames,
    seed: u64,
    recording: &Recording,
    m: &Metrics,
) -> Vec<String> {
    let mut lines = vec![json!({
        "type": "header",
        "format": FORMAT,
        "clock": "rig",
        "tickMs": TICK * 1000.0,
        "seed": seed,
        "tier": scenario.tier.name(),
        "offsetEast": 0,
        "overPulse": scenario.clips_over_pulse,
        "net": {
            "name": net.name,
            "pulse": hop(&net.pulse),
            "senderPulse": hop(&net.sender_hop()),
        },
        "rig": {
            "cell": cell,
            "scenario": scenario.name,
            "fps": frames.fps,
            "warmUp": scenario.warm_up,
        },
    })
    .to_string()];

    let (source, observer) = (&recording.source, &recording.observer);
    let (mut s, mut o) = (0, 0);
    let mut last_observer = None;
    while s < source.len() || o < observer.len() {
        let st = source.get(s).map_or(f64::INFINITY, |x| x.t);
        let ot = observer.get(o).map_or(f64::INFINITY, |x| x.t);
        let (t, player, ghost_side, dt) = if st.is_finite() && instant(st) == instant(ot) {
            let dt = ot - last_observer.unwrap_or(ot - 1.0 / frames.fps);
            let line = (
                ot,
                side(source[s].pos, source[s].yaw),
                Some(&observer[o]),
                dt,
            );
            (s, o) = (s + 1, o + 1);
            line
        } else if st < ot {
            s += 1;
            (
                st,
                side(source[s - 1].pos, source[s - 1].yaw),
                None,
                SOURCE_FRAME,
            )
        } else {
            // between the source's frames: its position straight between them, its facing the
            // earlier one's
            let yaw = source[s.saturating_sub(1).min(source.len() - 1)].yaw;
            let dt = ot - last_observer.unwrap_or(ot - 1.0 / frames.fps);
            o += 1;
            (
                ot,
                side(source_pos(source, ot), yaw),
                Some(&observer[o - 1]),
                dt,
            )
        };
        if ghost_side.is_some() {
            last_observer = Some(t);
        }
        lines.push(
            json!({
                "type": "frame",
                "i": lines.len() - 1,
                "t": round(t, TIME_PLACES),
                "dt": round(dt, 6),
                "player": player,
                "ghost": ghost_side.map(ghost),
            })
            .to_string(),
        );
    }
    let frames_written = lines.len() - 1;
    lines.push(footer(frames_written, m).to_string());
    lines
}

/// The file of the run of `cell` at `frames` with `seed`, in `dir`.
pub(super) fn path(dir: &Path, cell: &str, frames: Frames, seed: u64) -> PathBuf {
    dir.join(format!("{cell}__{}fps_s{seed}.jsonl", frames.fps))
}

/// Write the run's recording ([`lines`]) to its file in `dir` ([`path`]).
#[allow(clippy::too_many_arguments)]
pub(super) fn write(
    dir: &Path,
    cell: &str,
    scenario: &Scenario,
    net: &Net,
    frames: Frames,
    seed: u64,
    recording: &Recording,
    m: &Metrics,
) {
    fs::create_dir_all(dir).expect("the dump directory");
    let file = path(dir, cell, frames, seed);
    let mut out = std::io::BufWriter::new(fs::File::create(&file).expect("the dump file"));
    for line in lines(cell, scenario, net, frames, seed, recording, m) {
        writeln!(out, "{line}").expect("the dump file");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::replication_sim::{
        current::CurrentReceiver,
        metrics::measure_from,
        rig::{run, SOURCE_WALLET},
    };

    /// a relative `REPLICATION_SIM_DUMP` names a directory of the explorer's workspace, where the
    /// readme's commands read it back, not of this crate's; an absolute one is kept as it is
    #[test]
    fn a_relative_dump_directory_is_the_workspaces() {
        let workspace = Path::new(env!("DCL_ONE_ROOT")).join("rendering/bevy-explorer/source");
        assert_eq!(
            dir_of(Some("rig-spec".into())),
            Some(workspace.join("rig-spec"))
        );
        let absolute = std::env::temp_dir().join("rig-spec");
        assert_eq!(
            dir_of(Some(absolute.clone().into_os_string())),
            Some(absolute)
        );
        assert_eq!(dir_of(Some("".into())), None);
        assert_eq!(dir_of(None), None);
    }

    /// The cell of the analyzers' cross-check (`tooling/tests/test_bevy_rig_dump.py`): a jog
    /// started and stopped twice under N1 at 60 fps, long enough for a window of the analyzers'.
    fn cross_check_cell() -> (Scenario, Net, Frames, u64) {
        (
            Scenario::jog_start_stop(false).repeated(2),
            Net::N1,
            Frames::at(60.0),
            1,
        )
    }

    fn dumped(cell: &(Scenario, Net, Frames, u64)) -> (Recording, Metrics, Vec<String>) {
        let (scenario, net, frames, seed) = cell;
        let recording = run(
            scenario,
            net,
            *frames,
            *seed,
            &mut CurrentReceiver::of(SOURCE_WALLET, scenario),
        );
        let m = measure_from(&recording, scenario.warm_up);
        let lines = lines("jog_n1_x2", scenario, net, *frames, *seed, &recording, &m);
        (recording, m, lines)
    }

    /// The recording is the self replica's format: a header, then every frame of both clients in
    /// time order, the source on each and the observer on its own with its playhead, then the
    /// rig's own measures of the run.
    #[test]
    fn a_runs_dump_reads_as_a_self_replica_recording() {
        let cell = cross_check_cell();
        let (recording, m, lines) = dumped(&cell);
        let parsed: Vec<Value> = lines
            .iter()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let header = &parsed[0];
        assert_eq!(header["type"], "header");
        assert_eq!(header["format"], FORMAT);
        assert_eq!(header["net"]["pulse"]["oneWayMs"], 40.0);
        let footer = parsed.last().unwrap();
        assert_eq!(footer["type"], "footer");
        assert_eq!(footer["rig"]["hardResets"], m.hard_resets);

        let frames = &parsed[1..parsed.len() - 1];
        assert_eq!(footer["frames"], frames.len());
        let mut last = f64::NEG_INFINITY;
        let mut ghosts = Vec::new();
        for frame in frames {
            assert_eq!(frame["type"], "frame");
            let t = frame["t"].as_f64().unwrap();
            assert!(t > last, "frames in time order: {t} after {last}");
            last = t;
            assert!(frame["player"]["pos"].is_array());
            if !frame["ghost"].is_null() {
                ghosts.push(frame);
            }
        }
        // at 60 fps every frame of the observer falls on one of the source's
        assert_eq!(frames.len(), recording.source.len());
        assert_eq!(ghosts.len(), recording.observer.len());
        for (frame, o) in ghosts.iter().zip(&recording.observer) {
            assert!((frame["t"].as_f64().unwrap() - o.t).abs() < 1e-6);
            let sent = frame["ghost"]["play"]["tSent"].as_f64().unwrap();
            assert!((sent - o.t_play.unwrap()).abs() < 1e-6);
            let x = frame["ghost"]["pos"][0].as_f64().unwrap();
            assert!((x - o.pos.x as f64).abs() < 1e-6);
        }
    }

    /// A frame of the observer between two of the source's carries the source straight between
    /// them, so the source's path read from the file is the rig's.
    #[test]
    fn an_observer_frame_between_the_sources_carries_the_source_between_them() {
        let (scenario, net, _, seed) = cross_check_cell();
        let cell = (scenario, net, Frames::at(144.0), seed);
        let (recording, _, lines) = dumped(&cell);
        let parsed: Vec<Value> = lines[1..lines.len() - 1]
            .iter()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert!(parsed.len() > recording.source.len());
        for frame in parsed.iter().filter(|f| !f["ghost"].is_null()) {
            let t = frame["t"].as_f64().unwrap();
            let x = frame["player"]["pos"][2].as_f64().unwrap();
            let want = source_pos(&recording.source, t).z as f64;
            // the file's time keeps six decimals; a position a few hundred metres out holds a tenth
            // of a millimetre in single precision
            assert!((x - want).abs() < 1e-4, "{t}: {x} against {want}");
        }
    }

    /// Writes the cross-check cell's recording to `REPLICATION_SIM_DUMP` as
    /// `rig-jog-n1-x2.jsonl`: gzipped, the fixture of `tooling/tests/test_bevy_rig_dump.py`.
    #[test]
    #[ignore = "writes the analyzers' cross-check fixture: run it by name"]
    fn write_the_cross_check_fixture() {
        let dir = dir().expect("REPLICATION_SIM_DUMP names the directory to write to");
        let (_, _, lines) = dumped(&cross_check_cell());
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("rig-jog-n1-x2.jsonl"), lines.join("\n") + "\n").unwrap();
    }
}
