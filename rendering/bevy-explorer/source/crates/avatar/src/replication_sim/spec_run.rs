//! The spec run: the cases of the shared case spec (`local-harness/replication/cases.json`, read
//! through [`crate::link_cases`]) played as the live tools play them, each with its own network on
//! each hop ([`Case::net`]), its key script, its length and its tier, so the rig's runs compare with
//! the live clients' case by case. The cells keep their own scenarios and are untouched by it.
//!
//! A key script's steps expand as the live drivers play them ([`timeline`]): a step marks its
//! start, applies the case's hold, taps a key, presses its keys, plays its `during` steps with
//! those keys held, waits its `ms` and releases them. The direction keys move the source at the
//! movement scene's speeds, with the camera facing north, and it stops in the frame they are
//! released, under the movement scene's clips on Pulse ([`Scenario::keys`]); `ControlLeft` toggles
//! the walk. The rig places no observer, so a step that lasts until the observer is at a distance
//! (`aoi-exit`) does not expand, and the observer's tier is the case's for the whole run.
//!
//! The run is opt-in: the ignored test [`tests::spec_run`], with `REPLICATION_SIM_DUMP` set, plays
//! every case that maps to the rig (`REPLICATION_SIM_CASES`, comma separated, for some of them)
//! over seeds 1 to `REPLICATION_SIM_SEEDS` (5 when unset) at 60 observer frames a second, writes
//! each run as `<case>__60fps_s<seed>.jsonl` ([`super::dump`]) and prints its report as
//! `spec <case> s<seed> | …`, or why a case is left out as `spec <case> | left out: …`.
//! `REPLICATION_SIM_SCRIPT` plays that key script in every case instead of the case's own, for the
//! cases of the rig's scenarios that a live session ran with a key script, as that session ran
//! them: with the live rig's hosts, the production path the case sets, LiveKit as the live tools
//! leave it and the observer's uplink over the path alone ([`Case::net_live`]).

use super::source::{Held, Key, Scenario};
use crate::{
    link_cases::{self, Case, Step, Tier as CaseTier, SCENARIOS},
    link_sim::Net,
    self_replica::server::Tier,
};

/// The key that toggles the walk, as the live drivers tap it.
const WALK_TOGGLE: &str = "ControlLeft";

/// A key script expanded: the keys held over each stretch, each mark's start and the hold step's,
/// milliseconds from the script's start.
#[derive(Debug, Default)]
pub(super) struct Timeline {
    pub held: Vec<Held>,
    pub marks: Vec<(String, f64)>,
    pub hold: Option<f64>,
    /// The script's length, milliseconds.
    pub length: f64,
}

fn key(code: &str) -> Result<Key, String> {
    Ok(match code {
        "KeyW" => Key::Forward,
        "KeyS" => Key::Backward,
        "KeyA" => Key::Left,
        "KeyD" => Key::Right,
        "ShiftLeft" | "ShiftRight" => Key::Run,
        other => return Err(format!("the key `{other}`, which moves nothing in the rig")),
    })
}

fn expand(
    steps: &[Step],
    keys: &mut Vec<Key>,
    walk: &mut bool,
    at: &mut f64,
    out: &mut Timeline,
) -> Result<(), String> {
    for step in steps {
        if let Some(mark) = &step._mark {
            out.marks.push((mark.clone(), *at));
        }
        if step.hold {
            if out.hold.is_some() {
                return Err("two hold steps".into());
            }
            out.hold = Some(*at);
        }
        match step._tap.as_deref() {
            Some(WALK_TOGGLE) => *walk = !*walk,
            Some(other) => {
                return Err(format!("a tap of `{other}`, which the rig has no move for"))
            }
            None => {}
        }
        if step.until_farther_m.is_some() || step.until_closer_m.is_some() {
            return Err(
                "a step that lasts until the observer is at a distance: the rig places no \
                 observer"
                    .into(),
            );
        }
        let outer = keys.len();
        for code in &step._keys {
            keys.push(key(code)?);
        }
        expand(&step.during, keys, walk, at, out)?;
        if let Some(ms) = step.ms.filter(|ms| *ms > 0.0) {
            out.held.push(Held {
                from: *at / 1000.0,
                to: (*at + ms) / 1000.0,
                keys: keys.clone(),
                walk: *walk,
            });
            *at += ms;
        }
        keys.truncate(outer);
    }
    Ok(())
}

/// The key script `name` of the spec, expanded; an error names what the rig cannot play of it.
pub(super) fn timeline(name: &str) -> Result<Timeline, String> {
    let steps = link_cases::spec()
        .scripts
        .get(name)
        .ok_or_else(|| format!("no key script `{name}`"))?;
    let mut out = Timeline::default();
    let mut at = 0.0;
    expand(steps, &mut Vec::new(), &mut false, &mut at, &mut out)
        .map_err(|why| format!("script `{name}`: {why}"))?;
    out.length = at;
    Ok(out)
}

/// The source's play of `case` and its network, or why the rig cannot run it as the live tools do.
/// `script` plays that key script in place of the case's own, for a case of the rig's scenarios
/// that a live session ran with a key script: under that session's network, its hosts, its
/// production path and its uplink for the observer's resync requests included
/// ([`Case::net_live`]).
pub(super) fn scenario(
    case: &'static Case,
    script: Option<&str>,
) -> Result<(Scenario, Net), String> {
    let (script, net) = match script {
        Some(name) => (
            link_cases::spec()
                .scripts
                .get_key_value(name)
                .map(|(name, _)| name.as_str())
                .ok_or_else(|| format!("no key script `{name}`"))?,
            case.net_live(),
        ),
        None if case.script == SCENARIOS => {
            return Err("it plays the rig's own scenarios, which its cells run".into())
        }
        None => (case.script.as_str(), case.net()),
    };
    if case._real_realm {
        return Err("it runs on a deployed realm's own server and network".into());
    }
    let net = net?;
    let timeline = timeline(script)?;
    let tier = match case._tier {
        CaseTier::Near => Tier::Near,
        CaseTier::Far => Tier::Far,
    };
    Ok((Scenario::keys(script, timeline.held).at_tier(tier), net))
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::replication_sim::{
        cells::report,
        current::CurrentReceiver,
        dump,
        metrics::measure_from,
        rig::{run, Frames, Recording, SOURCE_WALLET},
        source::SOURCE_FRAME,
    };

    const SPEC: &str = include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/rendering/bevy-explorer/source/local-harness/replication/cases.json"
    ));

    /// The marks of raw script steps and their starts, and the steps' length, ms: the live
    /// drivers' reading of the file, which knows only `mark`, `during` and `ms` for the timing.
    fn raw_marks(steps: &[Value], at: &mut f64, out: &mut Vec<(String, f64)>) {
        for step in steps {
            if let Some(mark) = step["mark"].as_str() {
                out.push((mark.to_owned(), *at));
            }
            if let Some(during) = step["during"].as_array() {
                raw_marks(during, at, out);
            }
            *at += step["ms"].as_f64().unwrap_or(0.0);
        }
    }

    fn source_speed(scenario: &Scenario, t: f64) -> (f32, bevy::math::Vec3) {
        let f = &scenario.frames[(t / SOURCE_FRAME).round() as usize];
        (f.vel.length(), f.vel.normalize_or_zero())
    }

    /// The rig plays `s62` and `j4p` as the file has them: every mark at the start the live
    /// drivers reach it, the same length, the keys each stretch holds, and the source at the
    /// movement scene's gait for them.
    #[test]
    fn the_rig_plays_the_specs_key_scripts() {
        let raw: Value = serde_json::from_str(SPEC).unwrap();
        for name in ["s62", "j4p"] {
            let mut want = Vec::new();
            let mut length = 0.0;
            raw_marks(
                raw["scripts"][name].as_array().unwrap(),
                &mut length,
                &mut want,
            );
            let got = timeline(name).unwrap();
            assert_eq!(got.marks, want, "{name}");
            assert_eq!(got.length, length, "{name}");
            // the stretches tile the script from its start
            let mut at = 0.0;
            for held in &got.held {
                assert!((held.from - at).abs() < 1e-9, "{name}: {held:?}");
                at = held.to;
            }
            assert!((at * 1000.0 - length).abs() < 1e-6, "{name}");
        }

        let s62 = timeline("s62").unwrap();
        assert_eq!(s62.length, 57_200.0);
        assert_eq!(link_cases::spec().scripts["s62"].len(), 22);
        assert_eq!(s62.marks.len(), 21);
        assert_eq!(s62.held.len(), 30);
        let at = |mark: &str| s62.marks.iter().find(|(m, _)| m == mark).unwrap().1 / 1000.0;
        let held_at = |t: f64| {
            s62.held
                .iter()
                .find(|h| (h.from..h.to).contains(&t))
                .unwrap()
        };
        let run_out = held_at(at("run-out"));
        assert_eq!(
            (run_out.keys.as_slice(), run_out.walk),
            (&[Key::Run, Key::Forward][..], false)
        );
        let walk_out = held_at(at("walk-out"));
        assert_eq!(
            (walk_out.keys.as_slice(), walk_out.walk),
            (&[Key::Forward][..], true)
        );
        assert!(
            !held_at(at("reverse")).walk,
            "the walk is toggled off again"
        );
        let zigzag = held_at(at("zigzag"));
        assert_eq!(zigzag.keys, [Key::Forward, Key::Left]);
        assert!((zigzag.to - zigzag.from - 0.6).abs() < 1e-9);

        let scenario = Scenario::keys("s62", s62.held);
        assert!((scenario.duration - 57.2).abs() < 1e-9);
        let north = bevy::math::Vec3::NEG_Z;
        for (mark, speed, way) in [
            ("jog-out", 8.0, north),
            ("jog-back", 8.0, -north),
            ("run-out", 10.0, north),
            ("walk-out", 1.5, north),
            ("walk-back", 1.5, -north),
        ] {
            let (v, dir) = source_speed(&scenario, at(mark) + 2.0);
            assert!((v - speed).abs() < 0.01, "{mark}: {v} m/s");
            assert!(dir.dot(way) > 0.999, "{mark}: {dir}");
        }
        assert!(source_speed(&scenario, at("stop1") + 1.5).0 < 0.01);
        assert!(source_speed(&scenario, at("end") + 2.9).0 < 0.01);
    }

    /// The hold step of `j4p` falls where the link model stalls a pause case's uplink, and the
    /// script that needs an observer at a distance is left out with the reason.
    #[test]
    fn a_hold_falls_where_the_case_stalls_the_hop() {
        let j4p = timeline("j4p").unwrap();
        assert_eq!(j4p.hold, Some(3500.0));
        for case in link_cases::spec()
            .cases
            .iter()
            .filter(|case| case.hold.is_some())
        {
            let (_, net) = scenario(case, None).unwrap();
            let stall = net.sender_hop().stall.unwrap();
            assert_eq!(stall.at_ms, j4p.hold.unwrap(), "{}", case.name);
            assert_eq!(stall.ms, case.hold.as_ref().unwrap().ms);
            assert_eq!(stall.every_ms, None, "{}", case.name);
        }
        let aoi = link_cases::find("aoi-exit").unwrap();
        let why = scenario(aoi, None).err().unwrap();
        assert!(why.contains("distance"), "{why}");
        let far = scenario(link_cases::find("clean-far").unwrap(), None)
            .unwrap()
            .0;
        assert_eq!(far.tier, Tier::Far);
    }

    /// A case of the rig's scenarios played on a key script runs as the live session that played
    /// it: under the live rig's hosts and the production path, LiveKit unimpaired but for the
    /// path, and its observer's resync requests up over the path alone whatever its downlink. A
    /// case the live tools play runs its own network either way.
    #[test]
    fn a_rig_case_on_a_key_script_runs_as_its_live_session() {
        use crate::link_sim::{HostPath, LinkSpec};
        for name in ["n3", "j30-both"] {
            let case = link_cases::find(name).unwrap();
            assert!(scenario(case, None).is_err(), "{name}");
            let rig = case.net().unwrap();
            assert_eq!(rig.observer_up, None, "{name}");
            let (_, net) = scenario(case, Some("s62")).unwrap();
            assert_eq!(net, case.net_live().unwrap(), "{name}");
            assert_eq!(net.observer_up, Some(LinkSpec::delay(64.0)), "{name}");
            assert_eq!(
                (net.livekit.path_ms, net.livekit.one_way_ms),
                (64.0, 0.0),
                "{name}"
            );
            assert_eq!(
                (net.pulse.path_ms, net.pulse.one_way_ms),
                (64.0, rig.pulse.one_way_ms),
                "{name}"
            );
            assert_eq!(net.sender_hop().host, Some(HostPath::BROWSER), "{name}");
            assert!(net.pulse.webtransport, "{name}");
            assert_eq!(
                (net.pulse.loss, net.pulse.jitter_ms),
                (rig.pulse.loss, rig.pulse.jitter_ms),
                "{name}"
            );
        }
        let clean = link_cases::find("clean").unwrap();
        assert_eq!(scenario(clean, None).unwrap().1, clean.net().unwrap());
        assert_eq!(
            scenario(clean, Some("s62")).unwrap().1,
            clean.net().unwrap()
        );
    }

    fn spec_run_of(case: &'static Case, seed: u64) -> (Scenario, Net, Recording, Vec<String>) {
        let (scenario, net) = scenario(case, None).unwrap();
        let frames = Frames::at(60.0);
        let recording = run(
            &scenario,
            &net,
            frames,
            seed,
            &mut CurrentReceiver::new(SOURCE_WALLET),
        );
        let m = measure_from(&recording, scenario.warm_up);
        let lines = dump::lines(&case.name, &scenario, &net, frames, seed, &recording, &m);
        (scenario, net, recording, lines)
    }

    /// The case of the spec run's fixture (`tooling/tests/test_bevy_rig_dump.py`): the shortest
    /// key script, with a hold on the sender's uplink.
    const FIXTURE_CASE: &str = "pause-1.0";

    /// A spec run of one case is a recording of the case's network and script: the header names
    /// the case, its script and its hops, and the observer follows the source through the hold.
    #[test]
    fn a_spec_run_records_its_case() {
        let case = link_cases::find(FIXTURE_CASE).unwrap();
        let (scenario, net, recording, lines) = spec_run_of(case, 1);
        let header: Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(header["net"]["name"], FIXTURE_CASE);
        assert_eq!(header["rig"]["cell"], FIXTURE_CASE);
        assert_eq!(header["rig"]["scenario"], "j4p");
        assert_eq!(header["rig"]["fps"], 60.0);
        assert_eq!(header["net"]["pulse"]["oneWayMs"], 40.0);
        assert_eq!(header["net"]["observer"]["oneWayMs"], 40.0);
        let stall = net.sender_hop().stall.unwrap();
        assert_eq!(
            (stall.at_ms, stall.ms, stall.every_ms),
            (3500.0, 1000.0, None)
        );
        assert!((scenario.duration - 7.2).abs() < 1e-9);
        // the observer draws the source through the jog and ends where it stopped
        let (source, observer) = (
            recording.source.last().unwrap(),
            recording.observer.last().unwrap(),
        );
        assert!(
            (source.pos - observer.pos).length() < 0.15,
            "{source:?} {observer:?}"
        );
        let travelled = (source.pos - recording.source[0].pos).length();
        assert!(travelled > 25.0, "{travelled} m");
        let footer: Value = serde_json::from_str(lines.last().unwrap()).unwrap();
        assert_eq!(footer["frames"], lines.len() - 2);
    }

    /// The observer's holes in a run, as the live tools count them: each run of frames, 100 ms or
    /// longer, on which its playhead extrapolates past the newest state while the source moves at
    /// 1 m/s or more at the time the playhead plays. Each with its length and the playhead's
    /// margin before it: how far the newest state led the playhead on the frame that state came
    /// in, both milliseconds.
    fn holes(recording: &Recording) -> Vec<(f64, f64)> {
        let source = &recording.source;
        // the source's speed over the 0.1 s up to `t`, m/s
        let moving = |t: f64| {
            let i = ((t / SOURCE_FRAME).round().max(6.0) as usize).min(source.len() - 1);
            f64::from((source[i].pos - source[i - 6].pos).length()) / (6.0 * SOURCE_FRAME) >= 1.0
        };
        let observer = &recording.observer;
        let mut holes = Vec::new();
        let (mut newest, mut margin, mut start) = (None, None, None::<(f64, Option<f64>)>);
        for sample in observer {
            let Some(probe) = sample.playback else {
                continue;
            };
            let hole = probe.extrapolating == Some(true) && sample.t_play.is_some_and(moving);
            if hole {
                start.get_or_insert((sample.t, margin));
            } else if let Some((from, margin)) = start.take() {
                let length = sample.t - from;
                if let (true, Some(margin)) = (length >= 0.1, margin) {
                    holes.push((length * 1000.0, margin));
                }
            }
            if probe.newest_server_secs != newest {
                newest = probe.newest_server_secs;
                margin = newest
                    .zip(probe.t_play)
                    .map(|(newest, t_play)| (newest - t_play) * 1000.0);
            }
        }
        holes
    }

    /// The playhead's margin before a hole in the live rig's web client under `wifi-spike`, at
    /// the median, milliseconds: 154 ms over 23 holes of five headless sessions (10th
    /// percentile 121 ms), measured as [`holes`] measures it.
    const LIVE_MARGIN_MS: f64 = 154.0;

    /// The observer's downlink under `wifi-spike` stalls 300 ms every 8 ± 4 s, and the playhead
    /// runs out of states before the stall ends. The live rig's web client stamps its receipts a
    /// frame or two after the datagrams arrive, so its receipts spread over a frame more, its
    /// target delay takes that spread in and the states it plays toward lead its playhead
    /// further. Its receipts also lead the clock its playback reads, by 12 ms (the live
    /// client's, 11.9 ms at the median), so its playhead plays that much further behind each
    /// state it reads. Over ten seeds the rig's web client keeps a margin of 140 ms or more at
    /// the median before each hole (146 ms on these seeds, 143 ms without the production path
    /// ahead of the stall; 130 ms with its receipts on its playback's clock, 122 ms stamped at
    /// their arrival; the live client's 154 ms), and no hole outlasts the stall: the path delays
    /// the states, not the stall's release (holes of 217 and 267 ms at the median and the 90th
    /// percentile, 233 and 267 ms without it).
    #[test]
    fn a_web_observer_keeps_its_margin_before_a_wifi_spike_hole() {
        let (scenario, net) = scenario(link_cases::find("wifi-spike").unwrap(), None).unwrap();
        let mut found = Vec::new();
        for seed in 1..=10 {
            let recording = run(
                &scenario,
                &net,
                Frames::at(60.0),
                seed,
                &mut CurrentReceiver::new(SOURCE_WALLET),
            );
            found.extend(holes(&recording).into_iter().map(|hole| (seed, hole)));
        }
        let report = found
            .iter()
            .map(|(seed, (length, margin))| format!("s{seed} {length:.0}/{margin:.0}"))
            .collect::<Vec<_>>()
            .join(", ");
        assert!(found.len() >= 30, "holes (ms/margin ms): {report}");
        let longest = found
            .iter()
            .map(|(_, (length, _))| *length)
            .fold(0.0, f64::max);
        let mut margins: Vec<f64> = found.iter().map(|(_, (_, margin))| *margin).collect();
        margins.sort_by(f64::total_cmp);
        let margin = margins[margins.len() / 2];
        assert!(
            longest < 301.0 && margin >= 140.0,
            "longest hole {longest:.0} ms, margin {margin:.0} ms at the median (live \
             {LIVE_MARGIN_MS} ms); holes (ms/margin ms): {report}"
        );
    }

    fn env_list(name: &str) -> Option<Vec<String>> {
        std::env::var(name)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| v.split(',').map(|s| s.trim().to_owned()).collect())
    }

    /// The spec run (see the module): every case that maps to the rig, or those of
    /// `REPLICATION_SIM_CASES`, over seeds 1 to `REPLICATION_SIM_SEEDS`, each run written to
    /// `REPLICATION_SIM_DUMP`.
    #[test]
    #[ignore = "the spec run: set REPLICATION_SIM_DUMP and run it by name"]
    fn spec_run() {
        let dir = dump::dir().expect("REPLICATION_SIM_DUMP names the directory to write to");
        let seeds: u64 = std::env::var("REPLICATION_SIM_SEEDS")
            .ok()
            .map(|s| s.parse().expect("REPLICATION_SIM_SEEDS is a count"))
            .unwrap_or(5);
        let only = env_list("REPLICATION_SIM_CASES");
        let script = std::env::var("REPLICATION_SIM_SCRIPT")
            .ok()
            .filter(|s| !s.is_empty());
        let frames = Frames::at(60.0);
        for case in &link_cases::spec().cases {
            if only.as_ref().is_some_and(|only| {
                !only
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(&case.name))
            }) {
                continue;
            }
            let (scenario, net) = match scenario(case, script.as_deref()) {
                Ok(run) => run,
                Err(why) => {
                    println!("spec {} | left out: {why}", case.name);
                    continue;
                }
            };
            let gap = case
                ._model_gap
                .as_deref()
                .map_or(String::new(), |gap| format!(" | model gap: {gap}"));
            for seed in 1..=seeds {
                let recording = run(
                    &scenario,
                    &net,
                    frames,
                    seed,
                    &mut CurrentReceiver::new(SOURCE_WALLET),
                );
                let m = measure_from(&recording, scenario.warm_up);
                dump::write(
                    &dir, &case.name, &scenario, &net, frames, seed, &recording, &m,
                );
                println!("spec {} s{seed}{gap} | {}", case.name, report(&m));
            }
        }
    }

    /// Writes the spec run's fixture to `REPLICATION_SIM_DUMP` as `rig-spec-pause-1.0.jsonl`:
    /// gzipped, the fixture of `tooling/tests/test_bevy_rig_dump.py`.
    #[test]
    #[ignore = "writes the analyzers' spec run fixture: run it by name"]
    fn write_the_spec_run_fixture() {
        let dir = dump::dir().expect("REPLICATION_SIM_DUMP names the directory to write to");
        let (_, _, _, lines) = spec_run_of(link_cases::find(FIXTURE_CASE).unwrap(), 1);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("rig-spec-{FIXTURE_CASE}.jsonl")),
            lines.join("\n") + "\n",
        )
        .unwrap();
    }
}
