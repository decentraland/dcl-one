//! The spec run: the cases of the shared case spec (`local-harness/replication/cases.json`, read
//! through [`crate::link_cases`]) played as the live tools play them, each with its own network on
//! each hop ([`Case::net_live`]), its key script, its length and its tier, so the rig's runs compare with
//! the live clients' case by case. The cells keep their own scenarios and are untouched by it.
//!
//! A key script's steps expand as the live drivers play them ([`timeline`]): a step marks its
//! start, applies the case's hold, taps a key, presses its keys, plays its `during` steps with
//! those keys held, waits its `ms` and releases them. The direction keys move the source at the
//! movement scene's speeds, with the camera facing north, or along `look_at` for a case with a
//! `start`, and it stops in the frame they are
//! released, under the movement scene's clips on Pulse ([`Scenario::keys`]); `ControlLeft` toggles
//! the walk, and `Space` jumps, jumps again in the air and, held after that, opens the glider. A
//! tap takes no time of the steps after it, where the live drivers release the key first, so the keys
//! of a step that follows a tap at once go down `tap_ms` later live, and up at the same moment. A
//! `move_to` over some time moves the source at one velocity; the rig sends no teleport, so one at
//! once does not expand. A step that waits for a moment of a scene's clock stands until the rig's
//! clock is there: it reads zero where every platform starts its loop. A case that starts at a place
//! of its own plays on the scenery of that place, the Locomotion Track's ([`super::scenery`]). A
//! case that holds a hop plays on past its script, the source standing, for the file's
//! `after_hold_ms`, as the live runner records it, and is played twice over on one connection, the
//! second play recorded ([`warmed`]). The rig places no observer, so a step
//! that lasts until the observer is at a distance (`aoi-exit`) does not expand, and the observer's
//! tier is the case's for the whole run.
//!
//! The run is opt-in: the ignored test [`tests::spec_run`], with `REPLICATION_SIM_DUMP` set, plays
//! every case that maps to the rig (`REPLICATION_SIM_CASES`, comma separated, for some of them)
//! over seeds 1 to `REPLICATION_SIM_SEEDS` (unset, as many as a comparison with the headed sessions
//! needs: 20, and 60 for `n3`) at 60 observer frames a second, writes each run as
//! `<case>__60fps_s<seed>.jsonl` ([`super::dump`]) and prints its report as
//! `spec <case> s<seed> | …`, or why a case is left out as `spec <case> | left out: …`.
//! `REPLICATION_SIM_SCRIPT` plays that key script in every case instead of the case's own, but in
//! those of the scenery, which play only theirs, for the
//! cases of the rig's scenarios that a live session ran with a key script, as that session ran
//! them: with the live rig's hosts, LiveKit as the live tools leave it and the observer's uplink
//! unimpaired ([`Case::net_live`]). `REPLICATION_SIM_REFERENCE=production` runs the cases as the
//! sessions of that reference of the spec ran, over the path to its server; unset, it is `local`,
//! which has none.
//!
//! `REPLICATION_SIM_SCRIPT=s62-genesis` plays `s62` over the ground the live sessions on a
//! deployed server play it on, from the centre of Genesis parcel -115,-122 ([`GENESIS`]): its
//! player moves along the path a production session's player took there
//! ([`Scenario::on_track`]), up and down its terrain at the speeds that gives, where the plain
//! `s62` moves on flat ground at the movement scene's speeds exactly.

use std::sync::{Arc, LazyLock};

use bevy::math::Vec3;

use super::{
    scenery::engine_place,
    source::{Held, Key, Moved, Scenario, Track},
};
use crate::{
    link_cases::{self, Case, Reference, Step, SCENARIOS},
    link_sim::{Net, Stall},
};

/// The key that toggles the walk, as the live drivers tap it.
const WALK_TOGGLE: &str = "ControlLeft";
/// The key that jumps, on the ground and once in the air, and then opens the glider while held.
const JUMP: &str = "Space";

/// A key script expanded: the keys held over each stretch, each mark's start and the hold step's,
/// milliseconds from the script's start.
#[derive(Debug, Default)]
pub(super) struct Timeline {
    pub held: Vec<Held>,
    /// When the jump key is tapped, seconds.
    pub jumps: Vec<f64>,
    /// The stretches over which the engine moves the player.
    pub moves: Vec<Moved>,
    /// Where the moves have brought the player, metres east and north of its start.
    moved_to: (f64, f64),
    pub marks: Vec<(String, f64)>,
    pub hold: Option<f64>,
    /// The script's length, milliseconds.
    pub length: f64,
}

impl Timeline {
    /// Leaves the player where the script has brought it for `ms` more, no key held.
    fn stand(&mut self, ms: f64) {
        let from = self.length / 1000.0;
        self.length += ms;
        self.held.push(Held {
            from,
            to: self.length / 1000.0,
            keys: Vec::new(),
            walk: self.held.last().is_some_and(|held| held.walk),
        });
    }
}

fn key(code: &str) -> Result<Key, String> {
    Ok(match code {
        "KeyW" => Key::Forward,
        "KeyS" => Key::Backward,
        "KeyA" => Key::Left,
        "KeyD" => Key::Right,
        "ShiftLeft" | "ShiftRight" => Key::Run,
        JUMP => Key::Jump,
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
        if step.until_farther_m.is_some() || step.until_closer_m.is_some() {
            return Err(
                "a step that lasts until the observer is at a distance: the rig places no \
                 observer"
                    .into(),
            );
        }
        if let Some(clock) = step.until_clock {
            let wait = (clock._at_ms - *at).rem_euclid(clock._every_ms);
            out.held.push(Held {
                from: *at / 1000.0,
                to: (*at + wait) / 1000.0,
                keys: keys.clone(),
                walk: *walk,
            });
            *at += wait;
        }
        match step._tap.as_deref() {
            Some(WALK_TOGGLE) => *walk = !*walk,
            Some(JUMP) => out.jumps.push(*at / 1000.0),
            Some(other) => {
                return Err(format!("a tap of `{other}`, which the rig has no move for"))
            }
            None => {}
        }
        let outer = keys.len();
        for code in &step._keys {
            keys.push(key(code)?);
        }
        if let Some(to) = step.move_to {
            if to.ms <= 0.0 {
                return Err("a teleport, which the rig's sender does not send".into());
            }
            // a move goes to a place set from the script's start, which the keys leave
            let keyed = |h: &Held| {
                h.keys
                    .iter()
                    .any(|key| !matches!(key, Key::Run | Key::Jump))
            };
            if !keys.is_empty() || out.held.iter().any(keyed) {
                return Err("a move of a player its keys have moved".into());
            }
            let (from, secs) = (out.moved_to, to.ms / 1000.0);
            let held = Held {
                from: *at / 1000.0,
                to: (*at + to.ms) / 1000.0,
                keys: Vec::new(),
                walk: *walk,
            };
            out.moves.push(Moved {
                from: held.from,
                to: held.to,
                // north is -Z
                vel: Vec3::new(
                    ((to.x - from.0) / secs) as f32,
                    0.0,
                    ((from.1 - to.z) / secs) as f32,
                ),
            });
            out.held.push(held);
            out.moved_to = (to.x, to.z);
            *at += to.ms;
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

/// The source that plays `s62` from the centre of Genesis parcel -115,-122, where the live
/// sessions on a deployed server play it: the key script's keys and clips, along the path its
/// player took there in a production session ([`GENESIS_TRACK`]).
pub(super) const GENESIS: &str = "s62-genesis";

/// The path of the moving player of a production session of `s62` from the centre of Genesis
/// parcel -115,-122, two headed web clients and no impairment: its own position on each of its
/// frames, on the key script's timeline, 30 points a second. Over its steady motion its velocity
/// changes by 0.48 m/s over a tenth of a second at the 90th percentile, where the flat `s62`
/// changes by none.
pub(super) static GENESIS_TRACK: LazyLock<Arc<Track>> = LazyLock::new(|| {
    const TRACK: &str = include_str!(concat!(
        env!("DCL_ONE_ROOT"),
        "/rendering/bevy-explorer/source/local-harness/replication/s62-genesis.txt"
    ));
    Arc::new(Track::parse(TRACK, 1.0 / 30.0).expect("the Genesis track parses"))
});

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
/// that a live session ran with a key script. The network is that of the sessions of `reference`,
/// their hosts, the path to their server and the observer's uplink for its resync requests
/// included ([`Case::net_live`]).
pub(super) fn scenario(
    case: &'static Case,
    script: Option<&str>,
    reference: &Reference,
) -> Result<(Scenario, Net), String> {
    let (script, track) = match script {
        Some(GENESIS) => (Some("s62"), Some(GENESIS_TRACK.clone())),
        script => (script, None),
    };
    let script = match script {
        Some(name) => link_cases::spec()
            .scripts
            .get_key_value(name)
            .map(|(name, _)| name.as_str())
            .ok_or_else(|| format!("no key script `{name}`"))?,
        None if case.script == SCENARIOS => {
            return Err("it plays the rig's own scenarios, which its cells run".into())
        }
        None => case.script.as_str(),
    };
    let on_scenery = link_cases::spec()
        .cases
        .iter()
        .any(|c| c._start.is_some() && c.script == script);
    if script != case.script && (case._start.is_some() || on_scenery) {
        return Err(format!(
            "`{script}` in place of `{}`: a case of the scenery plays its own script, and only it",
            case.script
        ));
    }
    if case.real_realm {
        return Err("it runs on a deployed realm's own server and network".into());
    }
    if case._start.is_some() && case.hold.is_some() {
        return Err("a hold on the scenery, whose script plays once".into());
    }
    let net = case.net_live(reference)?;
    let mut timeline = timeline(script)?;
    if case.hold.is_some() {
        if timeline.hold.is_none() {
            return Err(format!(
                "its hold is timed by the hold step of `{}`, and `{script}` has none",
                case.script
            ));
        }
        timeline.stand(link_cases::spec()._after_hold_ms);
    }
    let scenario = match track {
        Some(track) => Scenario::keys(GENESIS, timeline.held).on_track(track),
        None => {
            let walks = timeline.jumps.is_empty() && timeline.moves.is_empty();
            let keys = Scenario::timed(script, timeline.held, timeline.jumps, timeline.moves);
            match case._start {
                Some(_) if !walks => {
                    return Err("a jump or a move on the scenery, where the rig only walks".into())
                }
                Some(start) => {
                    keys.on_scenery(engine_place(start._at), engine_place(start._look_at))
                }
                None => keys,
            }
        }
    };
    let scenario = scenario
        .at_tier(case._tier)
        .with_late_replies(case.late_replies_pct / 100.0);
    Ok((scenario, net))
}

/// `case`'s play and network as its run plays them. The live sessions play a case with a hold
/// several times over on one connection, so the observer has measured how late the player's states
/// come well before the jog that the hold cuts, and its delay barely moves as that jog starts. A
/// run plays such a case twice, its hold in each play, and records the second
/// ([`Scenario::warm_up`]): an observer new to the player halves its delay on the jog's first
/// states and is still growing it back as the hold comes. A case without a hold plays once.
#[cfg(test)]
fn warmed(case: &Case, scenario: &Scenario, net: &Net) -> (Scenario, Net) {
    if case.hold.is_none() {
        return (scenario.repeated(1), *net);
    }
    let again = |stall: Stall| Stall {
        every_ms: Some(scenario.duration * 1000.0),
        ..stall
    };
    let mut net = *net;
    net.observer_stall = net.observer_stall.map(again);
    if let Some(up) = &mut net.sender_pulse {
        up.stall = up.stall.map(again);
    }
    (scenario.warmed(), net)
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use crate::link_sim::{HostPath, TRUNCATION_STD};
    use crate::replication_sim::{
        cells::report,
        current::CurrentReceiver,
        dump,
        metrics::measure,
        rig::{run, Frames, Recording, Sample, SOURCE_WALLET},
        source::{SourceFrame, SOURCE_FRAME},
    };
    use crate::self_replica::server::Tier;

    fn local() -> &'static Reference {
        link_cases::reference("local").unwrap()
    }

    /// What headed web sessions on a local server measured of `case` played with `s62`, its
    /// `metric` as `replication_metrics.py --write-reference` wrote it.
    fn recorded(case: &str, metric: &str) -> f64 {
        const RECORDED: &str = include_str!(concat!(
            env!("DCL_ONE_ROOT"),
            "/rendering/bevy-explorer/source/local-harness/replication/reference-local.json"
        ));
        let file: Value = serde_json::from_str(RECORDED).unwrap();
        assert_eq!(file["format"], "dcl-replication-reference/1");
        let case = &file["cases"][case];
        assert!(case["n"].as_u64().is_some_and(|n| n >= 5), "{case}");
        case["values"][metric].as_f64().unwrap()
    }

    /// How many seeds of `case` a comparison with the headed sessions plays, at least. The jumps of
    /// one build spread so much from seed to seed that over ten of them `dl-burst` left the
    /// agreement's tolerance by chance in one draw of ten, and `n3`, with a tenth lost each way, in
    /// three of ten; over sixty `n3` still does in one of ten.
    fn seeds(case: &str) -> u64 {
        match case {
            "n3" => 60,
            _ => 20,
        }
    }

    /// The deployed server's sessions, whose path to the server a play against them adds.
    fn production() -> &'static Reference {
        link_cases::reference("production").unwrap()
    }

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
            let (_, net) = scenario(case, None, local()).unwrap();
            let stall = net.sender_hop().stall.unwrap();
            assert_eq!(stall.at_ms, j4p.hold.unwrap(), "{}", case.name);
            assert_eq!(stall.ms, case.hold.as_ref().unwrap().ms);
            assert_eq!(stall.every_ms, None, "{}", case.name);
        }
        // a script without the step has no place for the hold
        let pause = link_cases::find("pause-1.0").unwrap();
        let why = scenario(pause, Some("s62"), local()).err().unwrap();
        assert!(why.contains("`s62` has none"), "{why}");
        let aoi = link_cases::find("aoi-exit").unwrap();
        let why = scenario(aoi, None, local()).err().unwrap();
        assert!(why.contains("distance"), "{why}");
        let far = scenario(link_cases::find("clean-far").unwrap(), None, local())
            .unwrap()
            .0;
        assert_eq!(far.tier, Tier::Far);
    }

    /// A case of the rig's scenarios played on a key script runs as the live session that played
    /// it: under the live rig's hosts and the path to its reference's server, LiveKit unimpaired
    /// but for the path, and its observer's resync requests up over the path alone whatever its
    /// downlink. Against the local reference there is no path: `clean` has no delay at all. A case
    /// the live tools play runs the same network with and without the script named.
    #[test]
    fn a_rig_case_on_a_key_script_runs_as_its_live_session() {
        use crate::link_sim::{HostPath, LinkSpec};
        for name in ["n3", "j30-both"] {
            let case = link_cases::find(name).unwrap();
            assert!(scenario(case, None, production()).is_err(), "{name}");
            let rig = case.net().unwrap();
            assert_eq!(rig.observer_up, None, "{name}");
            let (_, net) = scenario(case, Some("s62"), production()).unwrap();
            assert_eq!(net, case.net_live(production()).unwrap(), "{name}");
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
        for reference in [local(), production()] {
            let (_, net) = scenario(clean, None, reference).unwrap();
            assert_eq!(net, scenario(clean, Some("s62"), reference).unwrap().1);
            for hop in [net.sender_hop(), net.pulse, net.livekit] {
                assert_eq!(hop.delay_ms(), reference.path_ms);
            }
        }
        assert_eq!(
            scenario(clean, None, local()).unwrap().1,
            clean.net().unwrap()
        );
    }

    /// Every case that has to run in the rig on a key script plays there, or names in the spec what
    /// the rig lacks; and one with a gap of the script's own is left out with a reason.
    #[test]
    fn every_case_of_the_rig_plays_or_names_its_gap() {
        for case in &link_cases::spec().cases {
            if case.script == SCENARIOS {
                continue;
            }
            if let Err(why) = scenario(case, None, local()) {
                assert!(case._model_gap.is_some(), "{}: {why}", case.name);
            }
        }
        for (name, why) in [("teleport-run", "teleport"), ("aoi-exit", "distance")] {
            let error = scenario(link_cases::find(name).unwrap(), None, local()).err();
            assert!(error.is_some_and(|error| error.contains(why)), "{name}");
        }
        let mid = link_cases::find("clean-mid").unwrap();
        assert_eq!(scenario(mid, None, local()).unwrap().0.tier, Tier::Mid);
    }

    /// The jump scripts leave the ground where they press the key: once for each jump, with an air
    /// jump and a glider only in the scripts that press again in the air; and `shuttle-6` moves the
    /// source at 6 m/s exactly, back to where it began.
    #[test]
    fn the_rig_plays_the_jumps_the_glider_and_the_moved_shuttle() {
        use common::movement_clip::ClipMotion;
        let play = |name| {
            scenario(link_cases::find(name).unwrap(), None, local())
                .unwrap()
                .0
        };
        for (name, take_offs, air_jump, glide) in [
            ("jump-standing", 2, false, false),
            ("jump-running", 2, false, false),
            ("turn-into-jump", 1, false, false),
            ("double-jump", 1, true, false),
            ("glide", 1, true, true),
        ] {
            let source = play(name);
            let left = source
                .frames
                .windows(2)
                .filter(|pair| pair[0].grounded && !pair[1].grounded)
                .count();
            assert_eq!(left, take_offs, "{name}");
            let shows = |motion| source.frames.iter().any(|f| f.motion == motion);
            assert_eq!(shows(ClipMotion::DoubleJump), air_jump, "{name}");
            for motion in [
                ClipMotion::GlideOpening,
                ClipMotion::Gliding,
                ClipMotion::GlideClosing,
            ] {
                assert_eq!(shows(motion), glide, "{name}: {motion:?}");
            }
            assert!(source.frames.last().unwrap().grounded, "{name}");
        }
        let shuttle = play("shuttle-6");
        assert!((shuttle.duration - 38.0).abs() < 1e-9);
        for leg in 0..8 {
            let (speed, way) = source_speed(&shuttle, 3.0 + 4.0 * f64::from(leg) + 2.0);
            assert!((speed - 6.0).abs() < 1e-3, "leg {leg}: {speed} m/s");
            let north = if leg % 2 == 0 { 1.0 } else { -1.0 };
            assert!(way.dot(Vec3::NEG_Z) * north > 0.999, "leg {leg}: {way}");
        }
        let (first, last) = (&shuttle.frames[0], shuttle.frames.last().unwrap());
        assert!((last.pos - first.pos).length() < 0.01);
        let farthest = shuttle.frames.iter().map(|f| (f.pos - first.pos).length());
        assert!((farthest.fold(0.0, f32::max) - 24.0).abs() < 0.02);
    }

    /// The source's play of the case `name`, and its frame at `after` seconds past the start of the
    /// script's step `mark`.
    fn on_scenery(name: &str) -> (Scenario, impl Fn(&str, f64) -> usize) {
        let case = link_cases::find(name).unwrap();
        let played = scenario(case, None, local()).unwrap().0;
        assert!(played.has_scenery(), "{name}");
        let marks = timeline(&case.script).unwrap().marks;
        let at = move |mark: &str, after: f64| {
            let (_, ms) = marks.iter().find(|(m, _)| m == mark).unwrap();
            ((ms / 1000.0 + after) / SOURCE_FRAME).round() as usize
        };
        (played, at)
    }

    /// The highest the source stands from frame `from` to frame `to`.
    fn highest(source: &Scenario, from: usize, to: usize) -> f32 {
        let frames = source.frames[from..=to].iter();
        frames.map(|f| f.pos.y).fold(f32::NEG_INFINITY, f32::max)
    }

    /// The scripts of the platforms wait for a moment of a period a platform of the scene has.
    #[test]
    fn the_scripts_wait_for_the_platforms_own_periods() {
        fn periods(steps: &[Step], out: &mut Vec<f64>) {
            for step in steps {
                out.extend(step.until_clock.map(|clock| clock._every_ms));
                periods(&step.during, out);
            }
        }
        let mut waits = Vec::new();
        for steps in link_cases::spec().scripts.values() {
            periods(steps, &mut waits);
        }
        assert!(!waits.is_empty());
        let platforms = crate::replication_sim::scenery::platform_periods();
        for wait in waits {
            assert!(
                platforms.iter().any(|every| (every - wait).abs() < 0.1),
                "no platform comes round every {wait} ms: {platforms:?}"
            );
        }
    }

    /// A platform that waits between its legs stands exactly where it is, as the engine's tween
    /// holds a scene's, so the player on it is carried at no velocity at all: the lift, from the
    /// player's stop on it to its first leg up. A velocity of a few millimetres a second would go
    /// out as the wire's least nonzero one, and an observer would measure a delay of zero from it.
    #[test]
    fn a_waiting_platform_carries_its_rider_at_no_velocity() {
        let (lift, at) = on_scenery("platform-lift");
        let waits = &lift.frames[at("ride", 0.2)..at("ride", 1.2)];
        assert!(waits.iter().all(|f| f.ground.is_some()), "on the lift");
        for frame in waits {
            assert_eq!(frame.carry, Vec3::ZERO, "{frame:?}");
            assert_eq!(frame.vel, Vec3::ZERO, "{frame:?}");
        }
    }

    /// The source steps onto the platforms, goes where they take it with no velocity of its own,
    /// sends the velocity they carry it at, and steps off: the level one 20 m north and back, the
    /// lift 6 m up and down, the turning one a turn about its centre.
    #[test]
    fn the_platforms_of_the_scene_carry_the_source() {
        let (ride, at) = on_scenery("platform-ride");
        let on = &ride.frames[at("ride", 0.5)];
        assert!((on.pos.y - 0.3).abs() < 0.01, "{on:?}");
        let carried = &ride.frames[at("ride", 5.0)];
        assert_eq!(carried.vel, Vec3::ZERO);
        assert!(
            (carried.carry - Vec3::NEG_Z * 2.0).length() < 0.02,
            "{carried:?}"
        );
        assert!(carried.ground.is_some() && carried.grounded);
        let far = &ride.frames[at("ride", 10.0)];
        assert!((on.pos.z - far.pos.z - 19.0).abs() < 1.5, "{on:?} {far:?}");
        let end = ride.frames.last().unwrap();
        assert!(end.pos.y < 0.01 && end.ground.is_none(), "{end:?}");
        assert!((end.pos - ride.frames[0].pos).length() < 1.0, "{end:?}");

        let (lift, at) = on_scenery("platform-lift");
        let top = highest(&lift, at("ride", 0.0), at("wait-bottom", 0.0));
        assert!((top - 6.3).abs() < 0.01, "{top} m");
        let rising = &lift.frames[at("ride", 3.0)];
        assert!((rising.carry - Vec3::Y * 1.5).length() < 0.02, "{rising:?}");
        assert!(lift.frames.last().unwrap().pos.y < 0.01);

        let (turning, at) = on_scenery("platform-rotate");
        let (from, to) = (at("ride", 1.0), at("ride", 4.0));
        let turned = turning.frames[to].yaw - turning.frames[from].yaw;
        let turned = turned.to_degrees().rem_euclid(360.0);
        // a quarter turn in 3 s, clockwise from above
        assert!((turned - 270.0).abs() < 2.0, "{turned} degrees");
        assert!(turning.frames[from..to].iter().all(|f| f.ground.is_some()));
        assert!(turning.frames.last().unwrap().ground.is_none());
    }

    /// A player who sets out on a moving platform on its client's own clock, whose frames are of
    /// lengths of their own, is carried at the platform's own velocity over each of them.
    #[test]
    fn a_platform_keeps_its_velocity_as_the_player_sets_out() {
        let (walk, at) = on_scenery("platform-walk");
        let (from, to) = (at("walk-with", 0.0), at("walk-against2", 0.7));
        for seed in 1..=20 {
            let frames = &crate::replication_sim::rig::on_live_clock(&walk, seed).frames[from..=to];
            for frame in frames {
                assert!(
                    (frame.carry - Vec3::NEG_Z * 2.0).length() < 0.02,
                    "seed {seed}: {frame:?}"
                );
            }
            let [first, last] = [&frames[0], &frames[to - from]].map(|f| f.ground.unwrap());
            let secs = (to - from) as f32 * SOURCE_FRAME as f32;
            let moved = last - first;
            assert!(
                (moved - Vec3::NEG_Z * 2.0 * secs).length() < 0.05,
                "seed {seed}: {moved} in {secs} s"
            );
        }
    }

    /// A tap and a key pressed at the same moment take effect on the same frame of the client's
    /// own clock, as the live driver sends them both before that frame: `turn-into-jump` turns
    /// east as it jumps, in every run, and never leaves the ground still jogging north.
    #[test]
    fn a_turn_into_a_jump_turns_as_it_takes_off_on_every_clock() {
        let source = scenario(link_cases::find("turn-into-jump").unwrap(), None, local())
            .unwrap()
            .0;
        for seed in 1..=20 {
            let clocked = crate::replication_sim::rig::on_live_clock(&source, seed).clocked;
            let take_off = clocked
                .windows(2)
                .find(|pair| pair[0].grounded && !pair[1].grounded)
                .map(|pair| &pair[1])
                .expect("a take-off");
            // the north key is up, so the scene has stopped that axis
            assert!(
                take_off.vel.z.abs() < 0.01 && take_off.vel.x > 0.0,
                "seed {seed}: {take_off:?}"
            );
        }
    }

    /// The source climbs the scene's steps and slopes, crosses its ridges, stops at its wall and
    /// falls off its ledge, as the live clients' players do on the same scripts.
    #[test]
    fn the_source_moves_over_the_scenes_colliders() {
        let (stairs, at) = on_scenery("stairs");
        let landing = &stairs.frames[at("top1", 1.0)];
        assert!((landing.pos.y - 1.8).abs() < 0.01, "{landing:?}");
        let climbed: Vec<f32> = stairs.frames[at("walk-up", 0.0)..at("top1", 0.0)]
            .iter()
            .map(|f| f.pos.y)
            .collect();
        assert!(
            climbed.windows(2).all(|w| w[1] > w[0] - 0.02),
            "{climbed:?}"
        );
        assert!(stairs.frames[at("stop1", 1.0)].pos.y < 0.01);

        let (slopes, at) = on_scenery("slopes");
        let top = slopes.frames[at("top1", 0.5)].pos.y;
        assert!((2.9..=3.3).contains(&top), "{top} m");
        assert!(slopes.frames[at("stop1", 0.5)].pos.y < 0.01);
        // a jog of 8 m/s goes up 10 degrees at 7.5 and down 20 at 9
        let speed =
            |mark: &str, after: f64| slopes.frames[at(mark, after)].vel.with_y(0.0).length();
        assert!((speed("jog-up-10", 1.5) - 7.49).abs() < 0.05);
        assert!((speed("jog-down-20", 1.0) - 9.02).abs() < 0.05);
        assert!(slopes.frames[at("jog-down-20", 1.0)].vel.y < -2.0);

        let (bumps, at) = on_scenery("bumps");
        let over = highest(&bumps, at("jog-out", 0.0), at("stop1", 0.0));
        assert!((0.4..=0.75).contains(&over), "{over} m");
        assert!(bumps.frames.last().unwrap().pos.y < 0.5);

        let (wall, at) = on_scenery("wall");
        let held = &wall.frames[at("jog-in", 2.4)];
        assert!(held.vel.length() < 0.05, "{held:?}");
        assert!((held.pos.x - 469.7).abs() < 0.02, "{held:?}");
        let along = (wall.frames[at("end", 0.0)].pos.z - wall.frames[at("along", 0.0)].pos.z).abs();
        assert!((1.0..=4.0).contains(&along), "{along} m along the wall");

        let (ledge, at) = on_scenery("ledge");
        assert!((ledge.frames[0].pos.y - 4.7).abs() < 0.01);
        let fall: Vec<&SourceFrame> = ledge.frames[at("jog", 0.0)..]
            .iter()
            .filter(|f| !f.grounded)
            .collect();
        let secs = fall.len() as f64 * SOURCE_FRAME;
        // 4.7 m at 10 m/s²
        assert!((secs - 0.97).abs() < 0.05, "{secs} s in the air");
        assert!(
            fall.iter().any(|f| f.pos.y - f.terrain > 1.0),
            "in the air to the sender"
        );
        assert!(ledge.frames.last().unwrap().pos.y < 0.01);
    }

    /// An observer that hears nothing past the source's stop at a wall runs its avatar on by the
    /// client's own sweep, which stops it at the wall; over flat ground, without the wall's
    /// collider, it ran on into the wall.
    #[test]
    fn a_run_on_stops_at_the_scenes_wall() {
        use crate::link_sim::Stall;
        let (wall, at) = on_scenery("wall");
        let source = &wall.frames;
        // the frame the source reaches the wall on, and a hole from then: the last state before it
        // left within a send's 0.1 s before, while the source still jogged
        let face = source[at("jog-in", 2.4)].pos.x;
        let reached = source.iter().position(|f| f.pos.x > face - 0.02).unwrap();
        let from = source[reached].t * 1000.0;
        let net = Net {
            observer_stall: Some(Stall::once(from, from + 1200.0)),
            ..Net::N0
        };
        let farthest = |mut receiver: CurrentReceiver| {
            let recording = run(&wall, &net, Frames::at(60.0), 1, &mut receiver);
            let until = source[at("stop1", 0.0)].t;
            let drawn = recording.observer.iter().filter(|s| s.t < until);
            drawn.map(|s| s.pos.x).fold(f32::NEG_INFINITY, f32::max)
        };
        let swept = farthest(CurrentReceiver::of(SOURCE_WALLET, &wall));
        let through = farthest(CurrentReceiver::new(SOURCE_WALLET));
        assert!(swept <= face + 0.05, "{swept} past the wall at {face}");
        assert!(through > face + 0.3, "{through}: the hole draws no run-on");
    }

    /// A case on the scenery is not played with another's script, nor its script by a case on flat
    /// ground: either would be recorded under the name of a case it is not.
    #[test]
    fn the_scripts_of_the_scenery_stay_with_their_cases() {
        for (case, script) in [
            ("ledge", GENESIS),
            ("ledge", "s62"),
            ("clean", "platform-ride"),
        ] {
            let refused = scenario(link_cases::find(case).unwrap(), Some(script), local());
            assert!(refused.is_err(), "`{case}` with `{script}`");
        }
    }

    /// The rate of a spec run's observer, frames a second.
    const FPS: Frames = Frames::at(60.0);

    /// The run of `case` with `seed`, its `scenario` under `net` ([`warmed`]), from the start of
    /// the play it records.
    fn recorded_play(case: &Case, scenario: &Scenario, net: &Net, seed: u64) -> Recording {
        let (played, net) = warmed(case, scenario, net);
        let mut receiver = CurrentReceiver::of(SOURCE_WALLET, &played);
        run(&played, &net, FPS, seed, &mut receiver).from(played.warm_up)
    }

    fn spec_run_of(case: &'static Case, seed: u64) -> (Scenario, Net, Recording, Vec<String>) {
        let (scenario, net) = scenario(case, None, local()).unwrap();
        let recording = recorded_play(case, &scenario, &net, seed);
        let m = measure(&recording);
        let lines = dump::lines(&case.name, &scenario, &net, FPS, seed, &recording, &m);
        (scenario, net, recording, lines)
    }

    /// The live observers' delay behind the server's clock over the jog before the hold of
    /// `pause-1.0`, at the median, milliseconds: 177 ms over 39 plays in 13 sessions of two headed
    /// web clients on a local server over a path of 67.5 ms a hop, 173 ms over 9 plays in three
    /// sessions with no path.
    const LIVE_DELAY_MS: f64 = 177.0;

    /// The observer of a case with a hold has watched the player before, as a live one has: over
    /// ten seeds its delay from a quarter of a second into the jog up to the hold stands within
    /// 17 ms, the agreement's for a lag, of the live observers'. One new to the player plays that
    /// stretch at 146 ms, so it draws the jog's start further behind and the rest of it further
    /// ahead, and catches up after the hold later.
    #[test]
    fn a_hold_meets_an_observer_that_knows_the_player() {
        let case = link_cases::find("pause-1.0").unwrap();
        let hold = timeline("j4p").unwrap().hold.unwrap() / 1000.0;
        let mut delays: Vec<f64> = (1..=10)
            .flat_map(|seed| {
                let (_, _, recording, _) = spec_run_of(case, seed);
                let jog = hold - 0.75..hold;
                recording
                    .observer
                    .into_iter()
                    .filter(|sample| sample.t_play.is_some_and(|t| jog.contains(&t)))
                    .filter_map(|sample| Some(1000.0 * sample.playback?.target_delay))
                    .collect::<Vec<_>>()
            })
            .collect();
        delays.sort_by(f64::total_cmp);
        let median = delays[delays.len() / 2];
        assert!(
            (median - LIVE_DELAY_MS).abs() <= 17.0,
            "{median:.0} ms, the live observers {LIVE_DELAY_MS} ms"
        );
    }

    /// How long after the first input of the jog reaches it the live relay starts the hold of
    /// `pause-1.0`, a second into that jog, milliseconds: the mean of the live sessions' relay
    /// logs, their standard deviation, and how many holds of 1 s they have.
    const LIVE_HOLD_AFTER_FIRST_SEND_MS: f64 = 996.4;
    const LIVE_HOLD_SPREAD_MS: f64 = 10.0;
    const LIVE_HOLDS: f64 = 84.0;

    /// A pause case's hold, at its step, starts as long after the jog's first send reaches the
    /// sender's hop as the live relay's: over ten seeds, in the mean, within three standard errors
    /// of the live spread of [`LIVE_HOLD_AFTER_FIRST_SEND_MS`] (10 ms), as the shared metrics hold
    /// a measure to the spread of the headed runs. The send is taken at the time the observer draws
    /// its state at and the browser's send path at its mean ([`HostPath::BROWSER`]): 1002 ms on
    /// these seeds, 1001.8 on 200.
    /// The client's frames meet the key at a moment of their own in each run and step the player
    /// by whole frames ([`Scenario::on_clock`]), so its start goes out up to a frame before the
    /// key. A hold a frame before its step would start 984 ms after that send.
    #[test]
    fn a_hold_starts_after_the_first_send_of_the_jog_as_the_live_relays() {
        let case = link_cases::find("pause-1.0").unwrap();
        let j4p = timeline("j4p").unwrap();
        let press = j4p.marks.iter().find(|(mark, _)| mark == "jog").unwrap().1 / 1000.0;
        let path = HostPath::BROWSER;
        let browser = TRUNCATION_STD * path.jitter_ms
            + path.tail.map_or(0.0, |tail| tail.share * tail.mean_ms);
        let after: Vec<f64> = (1..=10)
            .map(|seed| {
                let (_, net, recording, _) = spec_run_of(case, seed);
                let hold = net.sender_hop().stall.unwrap().at_ms;
                // the sends of the start go out from a frame before the press on
                let first = recording
                    .observer
                    .iter()
                    .filter_map(|sample| sample.pair)
                    .flat_map(|pair| [pair.from, pair.to])
                    .filter(|&sent| sent > press - 2.0 * SOURCE_FRAME)
                    .fold(f64::INFINITY, f64::min);
                hold - 1000.0 * first - browser
            })
            .collect();
        let mean = after.iter().sum::<f64>() / after.len() as f64;
        let tolerance =
            3.0 * LIVE_HOLD_SPREAD_MS * (1.0 / LIVE_HOLDS + 1.0 / after.len() as f64).sqrt();
        assert!(
            (mean - LIVE_HOLD_AFTER_FIRST_SEND_MS).abs() <= tolerance,
            "{mean:.1} ms, live {LIVE_HOLD_AFTER_FIRST_SEND_MS} ms: {after:.1?}"
        );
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
        assert_eq!(header["net"]["senderPulse"]["oneWayMs"], 40.0);
        let stall = net.sender_hop().stall.unwrap();
        assert_eq!(
            (stall.at_ms, stall.ms, stall.every_ms),
            (3500.0, 1000.0, None)
        );
        // the script's 7.2 s, and the stand the live runner records after a hold
        assert!((scenario.duration - 16.2).abs() < 1e-9);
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
        // one line for each instant: a reader may divide by the time step
        let times: Vec<f64> = lines[1..lines.len() - 1]
            .iter()
            .map(|line| {
                serde_json::from_str::<Value>(line).unwrap()["t"]
                    .as_f64()
                    .unwrap()
            })
            .collect();
        assert!(
            times.windows(2).all(|pair| pair[1] > pair[0]),
            "the frames' times increase"
        );
    }

    /// A play with a hold runs on past its script for as long as the live runner records one, its
    /// source standing where the script left it, so both layers measure the freeze, the catch-up and
    /// the arrival over the same stretch; a play without a hold ends with its script.
    #[test]
    fn a_play_with_a_hold_records_the_catch_up_as_the_live_runner_does() {
        for case in &link_cases::spec().cases {
            let Ok((scenario, _)) = scenario(case, None, local()) else {
                continue;
            };
            let script = timeline(&case.script).unwrap().length / 1000.0;
            let after = if case.hold.is_some() { 9.0 } else { 0.0 };
            assert!(
                (scenario.duration - script - after).abs() < 1e-9,
                "{}: {} s of a script of {script} s",
                case.name,
                scenario.duration
            );
        }
        let case = link_cases::find("pause-3.0").unwrap();
        let (_, _, recording, _) = spec_run_of(case, 1);
        let rest = recording.source.last().unwrap().pos;
        let stood = recording.source.iter().rev();
        let stood = stood.take_while(|f| (f.pos - rest).length() < 1e-3).count();
        assert!(stood as f64 * SOURCE_FRAME > 9.0, "{stood} frames");
        // at the script's end the hold's catch-up is still on; by the run's the observer has arrived
        let off = |t: f64| {
            let drawn = recording.observer.iter().find(|s| s.t >= t).unwrap();
            (drawn.pos - rest).length()
        };
        assert!(off(7.2) > 1.0, "{} m at the script's end", off(7.2));
        assert!(off(16.0) < 0.15, "{} m at the run's end", off(16.0));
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

    /// A hole this long or longer, milliseconds, is a long one, the analyzers' `hole300_pm`.
    const LONG_HOLE_MS: f64 = 300.0;

    /// The long holes of the live observers under `wifi-spike`, and all their holes: 96 sessions
    /// of web clients on local and deployed servers. The longest lasts 338 ms.
    const LIVE_LONG_HOLES: Holes = Holes { long: 10, all: 413 };

    /// The rig's share of long holes differs from the live one when chance alone would bring as
    /// few of them, or as many, less often than this.
    const CHANCE: f64 = 0.01;

    #[derive(Clone, Copy, Debug)]
    struct Holes {
        long: usize,
        all: usize,
    }

    impl Holes {
        fn of(holes: &[(f64, f64)]) -> Self {
            Self {
                long: holes.iter().filter(|(ms, _)| *ms >= LONG_HOLE_MS).count(),
                all: holes.len(),
            }
        }

        /// The chances of a draw with as few long holes as these or fewer, and of one with as
        /// many or more, if these and `other` have one share of them: the long holes of both
        /// fall among all the holes of both at random (Fisher's exact test).
        fn chances(self, other: Self) -> (f64, f64) {
            let long = self.long + other.long;
            // the ways to choose `k` of `n`, as a logarithm
            let ways = |n: usize, k: usize| -> f64 {
                (0..k).map(|i| ((n - i) as f64 / (i + 1) as f64).ln()).sum()
            };
            let chance = |k: usize| {
                if k > self.all || long - k > other.all {
                    return 0.0;
                }
                (ways(self.all, k) + ways(other.all, long - k) - ways(self.all + other.all, long))
                    .exp()
            };
            (
                (0..=self.long).map(chance).sum(),
                (self.long..=long).map(chance).sum(),
            )
        }

        fn as_live(self) -> bool {
            let (as_few, as_many) = self.chances(LIVE_LONG_HOLES);
            as_few >= CHANCE && as_many >= CHANCE
        }
    }

    /// The [`holes`] of the web observer under `wifi-spike` over seeds 1 to `seeds`, its
    /// downlink's stalls `stall_ms` long or, with `None`, the case's.
    fn wifi_spike_holes(seeds: u64, stall_ms: Option<f64>) -> Vec<(f64, f64)> {
        let (scenario, mut net) =
            scenario(link_cases::find("wifi-spike").unwrap(), None, local()).unwrap();
        let stall = net.observer_stall.as_mut().unwrap();
        stall.ms = stall_ms.unwrap_or(stall.ms);
        let workers = std::thread::available_parallelism().map_or(1, |n| n.get() as u64);
        let (scenario, net) = (&scenario, &net);
        std::thread::scope(|scope| {
            let workers: Vec<_> = (1..=workers)
                .map(|first| {
                    scope.spawn(move || {
                        (first..=seeds)
                            .step_by(workers as usize)
                            .flat_map(|seed| {
                                let mut receiver = CurrentReceiver::of(SOURCE_WALLET, scenario);
                                holes(&run(scenario, net, FPS, seed, &mut receiver))
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            workers
                .into_iter()
                .flat_map(|worker| worker.join().unwrap())
                .collect()
        })
    }

    /// The observer's downlink under `wifi-spike` stalls 300 ms every 8 ± 4 s, and the playhead
    /// runs out of states before the stall ends. The live rig's web client stamps its receipts a
    /// frame or two after the datagrams arrive, so its receipts spread over a frame more, its
    /// target delay takes that spread in and the states it plays toward lead its playhead
    /// further. Its receipts also lead the clock its playback reads, by 12 ms (the live
    /// client's, 11.9 ms at the median), so its playhead plays that much further behind each
    /// state it reads. Over a hundred seeds the rig's web client keeps a margin of 140 ms or more
    /// at the median before each hole (152 ms on these seeds, the live client's 154 ms; it falls
    /// below 140 ms with its receipts on its playback's clock or stamped at their arrival). A few
    /// holes outlast the stall, live as in the rig; the rig has as large a share of them as the
    /// live observers, neither none nor clearly more ([`Holes::as_live`]), over 300 holes or more.
    #[test]
    fn a_web_observer_keeps_its_margin_before_a_wifi_spike_hole() {
        let found = wifi_spike_holes(100, None);
        assert!(
            found.len() >= 300,
            "{} holes (ms, margin ms): {found:.0?}",
            found.len()
        );
        let long = Holes::of(&found);
        assert!(
            long.as_live(),
            "{long:?}, the live observers {LIVE_LONG_HOLES:?}; chances of as few and as many \
             {:.4?}; holes (ms, margin ms): {found:.0?}",
            long.chances(LIVE_LONG_HOLES)
        );
        let mut margins: Vec<f64> = found.iter().map(|(_, margin)| *margin).collect();
        margins.sort_by(f64::total_cmp);
        let margin = margins[margins.len() / 2];
        assert!(
            margin >= 140.0,
            "margin {margin:.0} ms at the median (live {LIVE_MARGIN_MS} ms); holes (ms, margin \
             ms): {found:.0?}"
        );
    }

    /// The share of long holes tells a rig whose downlink stalls 350 ms from the live observers
    /// over a fifth of the seeds, and a rig without long holes, or with 6 % of them, over as many
    /// holes as a hundred seeds give.
    #[test]
    fn a_share_of_long_holes_unlike_the_live_one_is_told() {
        let longer = Holes::of(&wifi_spike_holes(20, Some(350.0)));
        let (_, as_many) = longer.chances(LIVE_LONG_HOLES);
        assert!(as_many < CHANCE, "{longer:?}: {as_many:.4}");
        for (long, as_live) in [(0, false), (5, true), (11, true), (26, false)] {
            let rig = Holes { long, all: 440 };
            assert_eq!(rig.as_live(), as_live, "{rig:?}");
        }
    }

    /// The analyzers' grid (`replication_metrics.py`): positions are read every 1/60 s, a velocity
    /// is the move over the last six points (0.1 s), and a velocity change the change over six.
    const GRID: f64 = 1.0 / 60.0;
    const VEL: usize = 6;

    /// Horizontal positions on the analyzers' grid from `t0`, `n` points, straight between the
    /// samples, held before the first and past the last.
    fn on_grid(samples: &[Sample], t0: f64, n: usize) -> Vec<[f64; 2]> {
        (0..n)
            .map(|k| {
                let q = t0 + k as f64 * GRID;
                let i = samples.partition_point(|s| s.t < q);
                let pos = match i {
                    0 => samples[0].pos,
                    i if i >= samples.len() => samples[samples.len() - 1].pos,
                    i => {
                        let (a, b) = (&samples[i - 1], &samples[i]);
                        a.pos.lerp(b.pos, ((q - a.t) / (b.t - a.t)) as f32)
                    }
                };
                [f64::from(pos.x), f64::from(pos.z)]
            })
            .collect()
    }

    fn velocities(pos: &[[f64; 2]]) -> Vec<Option<[f64; 2]>> {
        let span = VEL as f64 * GRID;
        (0..pos.len())
            .map(|k| {
                (k >= VEL).then(|| {
                    [
                        (pos[k][0] - pos[k - VEL][0]) / span,
                        (pos[k][1] - pos[k - VEL][1]) / span,
                    ]
                })
            })
            .collect()
    }

    /// The change of velocity over the six points before `k`, m/s.
    fn change(v: &[Option<[f64; 2]>], k: usize) -> Option<[f64; 2]> {
        let (now, then) = (v[k]?, v[k.checked_sub(VEL)?]?);
        Some([now[0] - then[0], now[1] - then[1]])
    }

    /// The source's steady motion as the analyzers take it, on the grid: it moves (0.5 m/s or
    /// more) and its own velocity changes by less than 1 m/s, for 0.3 s each way of each point.
    fn steady(va: &[Option<[f64; 2]>]) -> Vec<bool> {
        let span = 18;
        let speed: Vec<f64> = va
            .iter()
            .map(|v| v.map_or(0.0, |[x, z]| x.hypot(z)))
            .collect();
        (0..va.len())
            .map(|j| {
                j >= span + VEL
                    && j + span < va.len()
                    && (j - span..=j + span).all(|m| {
                        speed[m] >= 0.5 && change(va, m).is_some_and(|[x, z]| x.hypot(z) < 1.0)
                    })
            })
            .collect()
    }

    /// The source's own change of velocity over its steady motion, m/s, as the analyzers read
    /// it: one value a point of the grid.
    fn own_changes(scenario: &Scenario) -> Vec<f64> {
        let frames: Vec<Sample> = scenario
            .frames
            .iter()
            .map(|f| Sample {
                t: f.t,
                pos: f.pos,
                yaw: f.yaw,
                selection: None,
                clip_speed: 1.0,
                t_play: None,
                playback: None,
                ground: None,
                grounded: f.grounded,
                pair: None,
            })
            .collect();
        let va = velocities(&on_grid(&frames, 0.0, frames.len()));
        steady(&va)
            .iter()
            .enumerate()
            .filter(|(_, steady)| **steady)
            .map(|(j, _)| change(&va, j).map_or(0.0, |[x, z]| x.hypot(z)))
            .collect()
    }

    /// A run's window as the analyzers read it (`replication_metrics.py`): from 1 s after both
    /// sides start to 1 s before either ends, `n` points of the grid, the source's and the
    /// observer's velocities on it, and the lag `k`, in grid points, the one shift of the source's
    /// path that lies closest on average to the observer's drawing while the source moves, `lag` the
    /// same between the points of the grid; `off`, how far the drawing is from the path shifted by
    /// `lag` at each of those points, metres. A long window leaves out its start ([`START_WINDOW`]).
    struct Window {
        k: usize,
        lag: f64,
        n: usize,
        off: Vec<f64>,
        va: Vec<Option<[f64; 2]>>,
        vb: Vec<Option<[f64; 2]>>,
    }

    /// A window this long, seconds, is measured without its start, the first [`WARMUP`] seconds, which the
    /// references give apart (`START_WINDOW` and `WARMUP` of `replication_metrics.py`).
    const START_WINDOW: f64 = 50.0;
    const WARMUP: f64 = 25.0;

    /// `path` `shift` grid points before its point `i`, straight between its points.
    fn behind(path: &[[f64; 2]], i: usize, shift: f64) -> [f64; 2] {
        let (m, part) = (i - shift.floor() as usize, shift.fract());
        if part == 0.0 {
            return path[m];
        }
        [0, 1].map(|axis| path[m][axis] - part * (path[m][axis] - path[m - 1][axis]))
    }

    fn analyzer_window(recording: &Recording) -> Window {
        let (a, b) = (&recording.source, &recording.observer);
        let mut t0 = a[0].t.max(b[0].t) + 1.0;
        let t1 = a[a.len() - 1].t.min(b[b.len() - 1].t) - 1.0;
        let whole = t1 - t0;
        if whole >= START_WINDOW {
            t0 += WARMUP;
        }
        let n = ((t1 - t0) / GRID) as usize;
        let (pa, pb) = (on_grid(a, t0, n), on_grid(b, t0, n));
        let (va, vb) = (velocities(&pa), velocities(&pb));
        let moving: Vec<bool> = va
            .iter()
            .map(|v| v.is_some_and(|[x, z]| x.hypot(z) >= 0.5))
            .collect();
        let dist = |i: usize, lag: f64| {
            let [x, z] = behind(&pa, i, lag);
            (pb[i][0] - x).hypot(pb[i][1] - z)
        };
        let mut best: Option<(usize, f64)> = None;
        for k in 0..54 {
            let d: Vec<f64> = (k..n)
                .filter(|i| moving[i - k])
                .map(|i| dist(i, k as f64))
                .collect();
            let mean = d.iter().sum::<f64>() / d.len() as f64;
            if d.len() >= 30 && best.is_none_or(|(_, b)| mean < b) {
                best = Some((k, mean));
            }
        }
        let (k, _) = best.expect("the source moves");
        // finer than the grid, over the points the whole shift takes
        let sum = |lag: f64| -> f64 {
            (k + 1..n)
                .filter(|i| moving[i - k])
                .map(|i| dist(i, lag))
                .sum()
        };
        let lag = (-64..=64)
            .map(|step| k as f64 + f64::from(step) / 64.0)
            .filter(|lag| *lag >= 0.0)
            .min_by(|a, b| sum(*a).total_cmp(&sum(*b)))
            .unwrap();
        let off = (k.max(lag.ceil() as usize)..n)
            .filter(|i| moving[i - k])
            .map(|i| dist(i, lag))
            .collect();
        Window {
            k,
            lag,
            n,
            off,
            va,
            vb,
        }
    }

    /// A run is measured without its start, as the references are: an observer drawn 0.3 m off the
    /// player's path for the first 25 s of the window, and 5 ms behind it from there, lags by those
    /// 5 ms over `s62` and is off by nothing at the 95th percentile. Over a script too short to leave
    /// its start out it is off.
    #[test]
    fn a_run_is_measured_without_the_start_the_references_leave_out() {
        let clean = link_cases::find("clean").unwrap();
        let measured = |script: &str| {
            let (scenario, net) = scenario(clean, Some(script), local()).unwrap();
            let mut receiver = CurrentReceiver::of(SOURCE_WALLET, &scenario);
            let mut recording = run(&scenario, &net, Frames::at(60.0), 1, &mut receiver);
            recording.observer = recording.source.clone();
            let settled = recording.source[0].t + 1.0 + WARMUP;
            for sample in &mut recording.observer {
                if sample.t < settled {
                    sample.pos += bevy::math::Vec3::new(0.3, 0.0, 0.3) / 2f32.sqrt();
                } else {
                    sample.t += 0.005;
                }
            }
            let window = analyzer_window(&recording);
            let mut off = window.off;
            off.sort_by(f64::total_cmp);
            (window.lag * GRID * 1000.0, off[off.len() * 95 / 100])
        };
        let (lag, long) = measured("s62");
        assert!((lag - 5.0).abs() < 0.5, "s62: {lag:.1} ms");
        assert!(long < 0.01, "s62: {long:.3} m off");
        let (_, short) = measured("reverse");
        assert!(short > 0.1, "reverse: {short:.3} m off");
    }

    /// The velocity jumps of a run as the analyzers count them from a recording of the rig
    /// (`replication_metrics.py`, `jumps04_pm`): over a window from 1 s after both sides start to
    /// 1 s before either ends, at the one lag that lines the observer up with the moving source
    /// best, each run of points of the source's steady motion where the observer's change of
    /// velocity is off the source's own by more than 0.4 m/s. The rig's observer renders every
    /// frame on time, so the analyzers' hitches leave nothing out. The jumps, and the seconds of
    /// steady motion they are counted over.
    fn analyzer_jumps(recording: &Recording) -> (usize, f64) {
        let Window { k, n, va, vb, .. } = analyzer_window(recording);
        let steady = steady(&va);
        let (mut jumps, mut secs, mut inside) = (0, 0.0, false);
        for i in VEL.max(k)..n {
            let j = i - k;
            let (Some(own), Some(drawn), true) = (change(&va, j), change(&vb, i), steady[j]) else {
                inside = false;
                continue;
            };
            secs += GRID;
            let off = (drawn[0] - own[0]).hypot(drawn[1] - own[1]) > 0.4;
            if off && !inside {
                jumps += 1;
            }
            inside = off;
        }
        (jumps, secs)
    }

    fn p90(mut values: Vec<f64>) -> f64 {
        values.sort_by(f64::total_cmp);
        values[values.len() * 9 / 10]
    }

    /// `s62-genesis` plays `s62` along the path a production session's player took from the
    /// centre of Genesis parcel -115,-122: up and down its terrain its speed changes over its
    /// steady motion, by 0.4 m/s or more over a tenth of a second at the 90th percentile, where on
    /// the flat ground of `s62` it changes by none.
    /// Each moving stretch starts with the script's, and the player stands still between them.
    #[test]
    fn the_genesis_source_moves_over_the_parcels_terrain() {
        let clean = link_cases::find("clean").unwrap();
        let (genesis, _) = scenario(clean, Some(GENESIS), local()).unwrap();
        let (flat, _) = scenario(clean, None, local()).unwrap();
        assert_eq!(genesis.name, GENESIS);
        assert!((genesis.duration - flat.duration).abs() < 1e-9);
        assert!((GENESIS_TRACK.length() - flat.duration).abs() < 1e-9);
        let (rough, smooth) = (own_changes(&genesis), own_changes(&flat));
        assert!(rough.len() > 900 && smooth.len() > 900);
        let (rough, smooth) = (p90(rough), p90(smooth));
        assert!(rough >= 0.4, "{rough} m/s");
        assert!(smooth < 0.01, "{smooth} m/s");
        let speed = |s: &Scenario, t: f64| source_speed(s, t).0;
        for (stand, moving) in [
            (2.0, 3.5),
            (8.0, 10.0),
            (14.0, 16.0),
            (37.5, 40.0),
            (50.0, 52.0),
        ] {
            assert!(speed(&genesis, stand) < 0.01, "{stand} s");
            assert!(speed(&genesis, moving) > 1.0, "{moving} s");
        }
        // the track's ground is no air to the sender
        let top = genesis
            .frames
            .iter()
            .max_by(|a, b| a.pos.y.total_cmp(&b.pos.y))
            .unwrap();
        assert!(top.terrain > 3.0 && (top.pos.y - top.terrain).abs() < 1e-6);
    }

    /// Without impairment the rig's observer jumps on steady motion as often as the headed
    /// sessions' observers: over its [`seeds`] its jumps a minute stand within the agreement's 8
    /// (or a fifth, whichever is more) of theirs. It takes the player's position at the time its
    /// client rendered each frame, not on the exact frames.
    #[test]
    fn the_rig_on_clean_jumps_as_the_local_sessions_do() {
        let clean = link_cases::find("clean").unwrap();
        let (scenario, net) = scenario(clean, None, local()).unwrap();
        let (mut jumps, mut secs) = (0, 0.0);
        for seed in 1..=seeds("clean") {
            let recording = run(
                &scenario,
                &net,
                Frames::at(60.0),
                seed,
                &mut CurrentReceiver::of(SOURCE_WALLET, &scenario),
            );
            let (n, s) = analyzer_jumps(&recording);
            jumps += n;
            secs += s;
        }
        let rate = jumps as f64 / (secs / 60.0);
        let live = recorded("clean", "jumps04_pm");
        assert!(
            (rate - live).abs() <= (0.2 * live).max(8.0),
            "{rate:.1} jumps a minute, the local sessions {live}"
        );
    }

    /// Without impairment the rig's observer draws the player as far off its path as the headed
    /// sessions' observers do: over its [`seeds`] the median distance at the one lag (the analyzers'
    /// `pos_p50_cm`) stands within the agreement's 0.6 cm (or a fifth, whichever is more) of
    /// theirs. It takes a start midway between two points of the position grid: on a point, the
    /// player is sent exactly across its way.
    #[test]
    fn the_rig_on_clean_draws_the_player_as_far_off_as_the_local_sessions_do() {
        let clean = link_cases::find("clean").unwrap();
        let (scenario, net) = scenario(clean, None, local()).unwrap();
        let mut off: Vec<f64> = (1..=seeds("clean"))
            .flat_map(|seed| {
                let mut receiver = CurrentReceiver::of(SOURCE_WALLET, &scenario);
                analyzer_window(&run(&scenario, &net, Frames::at(60.0), seed, &mut receiver)).off
            })
            .collect();
        off.sort_by(f64::total_cmp);
        let median = 100.0 * off[off.len() / 2];
        let live = recorded("clean", "pos_p50_cm");
        assert!(
            (median - live).abs() <= (0.2 * live).max(0.6),
            "{median:.1} cm off, the local sessions {live}"
        );
    }

    /// The newest state's server time steps, milliseconds, between the observer's frames from 1 s
    /// after both sides start to 1 s before either ends, each step one of 70 to 130 ms: the sends
    /// of the source's steady motion, without the gaps of its stands and losses.
    fn stamp_steps(recording: &Recording) -> Vec<f64> {
        let (a, b) = (&recording.source, &recording.observer);
        let t0 = a[0].t.max(b[0].t) + 1.0;
        let t1 = a[a.len() - 1].t.min(b[b.len() - 1].t) - 1.0;
        let mut newest: Option<f64> = None;
        let mut steps = Vec::new();
        for sample in b.iter().filter(|s| (t0..=t1).contains(&s.t)) {
            let Some(stamp) = sample.playback.and_then(|p| p.newest_server_secs) else {
                continue;
            };
            if let Some(prev) = newest.filter(|prev| stamp > *prev) {
                let ms = (stamp - prev) * 1000.0;
                if (70.0..=130.0).contains(&ms) {
                    steps.push(ms);
                }
            }
            if newest.is_none_or(|prev| stamp > prev) {
                newest = Some(stamp);
            }
        }
        steps
    }

    /// The velocity jumps a minute of steady motion over the first `seeds` seeds of the case `name`.
    fn jumps_a_minute(name: &str, seeds: u64) -> f64 {
        let (scenario, net) = scenario(link_cases::find(name).unwrap(), None, local()).unwrap();
        let (mut jumps, mut secs) = (0, 0.0);
        for seed in 1..=seeds {
            let mut receiver = CurrentReceiver::of(SOURCE_WALLET, &scenario);
            let recording = run(&scenario, &net, Frames::at(60.0), seed, &mut receiver);
            let (n, s) = analyzer_jumps(&recording);
            jumps += n;
            secs += s;
        }
        let a_minute = jumps as f64 / secs * 60.0;
        println!("{name}: {a_minute:.1} jumps a minute");
        a_minute
    }

    /// The avatar of a player on a level or a turning platform jumps in speed at most the agreement's
    /// 8 jumps a minute more often than in the live sessions of the case: five of each, ten of
    /// `platform-walk`.
    #[test]
    fn the_rig_jumps_on_a_platform_as_the_live_sessions_do() {
        for (name, live) in [
            ("platform-ride", 5.8),
            ("platform-walk", 2.15),
            ("platform-rotate", 2.3),
        ] {
            let rate = jumps_a_minute(name, seeds(name));
            assert!(rate <= live + 8.0, "{name}: {rate:.1}, live {live}");
        }
    }

    /// A player that steps off a platform plays the scene's jump clip once it can no longer jump, and
    /// on the frame it touches down it still moves as in the air: a live sender sends that change of
    /// clip with the speed, and the stop a frame after it.
    #[test]
    fn a_step_off_plays_the_jump_and_lands_moving() {
        use crate::replication_sim::{source::SourceFrame, Clip};
        use bevy::math::Vec3Swizzles;
        use common::movement_clip::ClipMotion;

        let case = link_cases::find("platform-walk").unwrap();
        let frames = scenario(case, None, local()).unwrap().0.frames;
        let down = frames.iter().rposition(|f| !f.grounded).expect("a fall") + 1;
        let off = frames[..down].iter().rposition(|f| f.grounded).unwrap() + 1;
        let jump = off
            + frames[off..down]
                .iter()
                .position(|f| f.motion == ClipMotion::Jump)
                .expect("the jump clip");
        let aloft = frames[jump].t - frames[off].t;
        assert!((0.139..0.175).contains(&aloft), "{aloft}");
        assert!(frames[jump..down]
            .iter()
            .all(|f| f.clip == Clip::Air && f.motion == ClipMotion::Jump));
        let speed = |f: &SourceFrame| f.vel.xz().length();
        let (touch, after) = (&frames[down], &frames[down + 1]);
        assert_eq!(touch.motion, ClipMotion::None);
        assert!(
            speed(touch) > 4.0 && speed(after) < 0.1,
            "{touch:?} {after:?}"
        );
    }

    /// Where some of the ticks of the platform's scene are answered a frame late, the velocity sent
    /// for the platform is off with them, and the avatar jumps as in the live session of such a
    /// sender: 251 times a minute on the ride and 167 on the walk.
    #[test]
    fn the_rig_jumps_on_a_platform_with_a_slow_sender() {
        for name in ["platform-ride-slow-sender", "platform-walk-slow-sender"] {
            let rate = jumps_a_minute(name, 5);
            assert!((130.0..=320.0).contains(&rate), "{name}: {rate:.1}");
        }
    }

    /// A live client sends its movement on the first frame 0.1 s past its last send, and its frame
    /// clock strays around the display's refresh, 14 to 20 ms a frame at 60 fps: about half its
    /// sends wait for a seventh frame, so its sends step 100 or 117 ms apart: the frames of the
    /// local sessions space them 108 to 110 ms apart on average, 0.43 to 0.60 of them 108 ms or
    /// more. The rig's sender, on its frame clock, steps the same way: over ten seeds without
    /// impairment its steps average 104 to 112 ms, and 0.35 to 0.65 of them take 108 ms or more.
    /// On exact frames every send fell on the sixth, 99.4 ms on average.
    #[test]
    fn the_rig_spaces_its_sends_as_the_live_clients_do() {
        let clean = link_cases::find("clean").unwrap();
        let (scenario, net) = scenario(clean, None, local()).unwrap();
        let steps: Vec<f64> = (1..=10)
            .flat_map(|seed| {
                stamp_steps(&run(
                    &scenario,
                    &net,
                    Frames::at(60.0),
                    seed,
                    &mut CurrentReceiver::of(SOURCE_WALLET, &scenario),
                ))
            })
            .collect();
        assert!(steps.len() > 1000, "{} steps", steps.len());
        let mean = steps.iter().sum::<f64>() / steps.len() as f64;
        let late = steps.iter().filter(|ms| **ms >= 108.0).count() as f64 / steps.len() as f64;
        assert!(
            (104.0..=112.0).contains(&mean) && (0.35..=0.65).contains(&late),
            "mean step {mean:.1} ms, {late:.2} of the steps 108 ms or more"
        );
    }

    /// The median lag of the first `seeds` seeds of `scenario` over `net`, as the analyzers read a
    /// run's, milliseconds.
    fn median_lag(scenario: &Scenario, net: &Net, seeds: u64) -> f64 {
        let mut lags: Vec<f64> = (1..=seeds)
            .map(|seed| {
                let recording = run(
                    scenario,
                    net,
                    Frames::at(60.0),
                    seed,
                    &mut CurrentReceiver::of(SOURCE_WALLET, scenario),
                );
                analyzer_window(&recording).lag * GRID * 1000.0
            })
            .collect();
        lags.sort_by(f64::total_cmp);
        (lags[(lags.len() - 1) / 2] + lags[lags.len() / 2]) / 2.0
    }

    /// The rig lags as the headed sessions on a local server do, within the agreement's 17 ms, on
    /// `clean` and on `n3`, with no path to a server on either side and no shift of its own. It
    /// takes the sender's own frame clock, which sends about 9.3 states a second, not ten.
    #[test]
    fn the_rig_lags_as_the_local_sessions_do() {
        for name in ["clean", "n3"] {
            let case = link_cases::find(name).unwrap();
            let (scenario, net) = scenario(case, Some("s62"), local()).unwrap();
            let lag = median_lag(&scenario, &net, seeds(name));
            let live = recorded(name, "lag_ms_med");
            assert!(
                (lag - live).abs() <= 17.0,
                "{name}: {lag:.0} ms, the local sessions {live} ms"
            );
        }
    }

    /// The path to a deployed server, 64 ms each way, reaches the observer's lag: a play of
    /// `clean` against that reference lags more than 100 ms past one against the local.
    #[test]
    fn the_path_to_a_deployed_server_delays_the_observer() {
        let clean = link_cases::find("clean").unwrap();
        let lag = |reference| {
            let (scenario, net) = scenario(clean, None, reference).unwrap();
            median_lag(&scenario, &net, 10)
        };
        let (without, on_path) = (lag(local()), lag(production()));
        assert!(
            on_path - without > 100.0,
            "{on_path:.0} ms, {without:.0} ms without the path"
        );
    }

    fn env_list(name: &str) -> Option<Vec<String>> {
        std::env::var(name)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(|v| v.split(',').map(|s| s.trim().to_owned()).collect())
    }

    /// The spec run (see the module): every case that maps to the rig, or those of
    /// `REPLICATION_SIM_CASES`, over seeds 1 to `REPLICATION_SIM_SEEDS` or the case's [`seeds`],
    /// each run written to `REPLICATION_SIM_DUMP`.
    #[test]
    #[ignore = "the spec run: set REPLICATION_SIM_DUMP and run it by name"]
    fn spec_run() {
        let dir = dump::dir().expect("REPLICATION_SIM_DUMP names the directory to write to");
        let asked: Option<u64> = std::env::var("REPLICATION_SIM_SEEDS")
            .ok()
            .map(|s| s.parse().expect("REPLICATION_SIM_SEEDS is a count"));
        assert_ne!(asked, Some(0), "REPLICATION_SIM_SEEDS: no seed to run");
        let only = env_list("REPLICATION_SIM_CASES");
        for name in only.iter().flatten() {
            assert!(
                link_cases::find(name).is_some(),
                "REPLICATION_SIM_CASES: `{name}` is no case of cases.json"
            );
        }
        let script = std::env::var("REPLICATION_SIM_SCRIPT")
            .ok()
            .filter(|s| !s.is_empty());
        if let Some(script) = &script {
            assert!(
                script == GENESIS || link_cases::spec().scripts.contains_key(script),
                "REPLICATION_SIM_SCRIPT: `{script}` is no key script of cases.json"
            );
        }
        let reference = std::env::var("REPLICATION_SIM_REFERENCE")
            .ok()
            .filter(|s| !s.is_empty());
        let reference = link_cases::reference(reference.as_deref().unwrap_or("local")).unwrap();
        for case in &link_cases::spec().cases {
            if only.as_ref().is_some_and(|only| {
                !only
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(&case.name))
            }) {
                continue;
            }
            let (scenario, net) = match scenario(case, script.as_deref(), reference) {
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
            for seed in 1..=asked.unwrap_or_else(|| seeds(&case.name)) {
                let recording = recorded_play(case, &scenario, &net, seed);
                let m = measure(&recording);
                dump::write(&dir, &case.name, &scenario, &net, FPS, seed, &recording, &m);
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
