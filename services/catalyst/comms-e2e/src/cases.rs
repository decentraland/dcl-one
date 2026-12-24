//! The shared case file: the networks, movement scripts and references that every layer measuring
//! a remote avatar's playback plays, each under one name. The file is the explorer's
//! (`local-harness/replication/cases.json`); this tool takes its path and keeps no networks of its
//! own.
//!
//! The fields are closed: one this module does not know fails the parse, so a case cannot ask for
//! conditions the tool would silently leave out. A field that only the simulated layers act on is
//! declared too, as [`Simulated`]: it is read past knowingly, and a case it changes is not played.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};

use crate::fault::{Direction, LinkProfile};

/// The `script` of a case the simulated layers play with scenarios of their own: it has no script
/// here.
pub const SCENARIOS: &str = "scenarios";

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cases {
    /// The places recordings of the cases are compared with, by name.
    pub references: BTreeMap<String, Reference>,
    /// How long a play records past the end of its script when its case holds a hop: what a held
    /// burst sets off in the observer's playback lasts up to several seconds.
    pub after_hold_ms: f64,
    /// How long a key a step taps stays down.
    pub tap_ms: f64,
    /// Absent, the file leaves the rule to the tools that measure.
    pub settle: Option<Settle>,
    /// Movement scripts by name.
    pub scripts: BTreeMap<String, Vec<Step>>,
    pub cases: Vec<Case>,
}

/// The start of a window that the measures of position leave out, while the observer's delay still
/// settles: `ms` of a window of `window_ms` or longer. A play records the whole window whatever this
/// says; the tools that measure the recording apply it.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settle {
    pub ms: f64,
    pub window_ms: f64,
}

/// Where a set of recordings was made.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reference {
    pub about: String,
    /// The one-way delay of the path to its server, which no case includes.
    pub path_ms: f64,
    /// The realm the clients are in; absent, Genesis City.
    pub realm: Option<String>,
    /// Their parcel.
    pub position: [i32; 2],
}

/// One step of a script: press `keys` and wait `ms`, play `during`, or move until the distance to
/// the observer crosses `until_*_m` (giving up after `max_ms`), then release them; or `tap` a key;
/// or move to a point (`move_to`); or start the case's [`Hold`] (`hold`); or wait for the clock
/// (`until_clock`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Step {
    /// Labels the step's start in the recording.
    pub mark: Option<String>,
    pub keys: Vec<String>,
    pub ms: Option<f64>,
    pub during: Vec<Step>,
    pub tap: Option<String>,
    pub hold: bool,
    pub until_farther_m: Option<f64>,
    pub until_closer_m: Option<f64>,
    pub max_ms: Option<f64>,
    pub move_to: Option<MoveTo>,
    pub until_clock: Option<Clock>,
}

/// The next moment `at_ms` into a period of `every_ms` of the wall clock, unix milliseconds: where
/// a scene that moves its platforms by that clock has them at one place.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Clock {
    pub every_ms: f64,
    pub at_ms: f64,
}

impl Clock {
    /// How long after `wall` it is, milliseconds.
    pub fn wait_ms(self, wall: f64) -> f64 {
        (self.at_ms - wall).rem_euclid(self.every_ms)
    }
}

/// A straight move at one speed over `ms`, to `x` metres east and `z` metres north of where the
/// script began; at once, a teleport, when `ms` is 0.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MoveTo {
    pub x: f64,
    pub z: f64,
    pub ms: f64,
}

/// How often the server sends the sender's state to the observer, by their distance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Near,
    Mid,
    Far,
}

/// Where a case is meant to run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Layer {
    Ci,
    SelfReplica,
    Live,
    OnRequest,
}

/// The value of a field that only the layers simulating a case act on, the replication rig and
/// the self replica. Nothing here acts on it.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(transparent)]
pub struct Simulated<T>(pub T);

/// Where a client stands before the script, and the point it faces: world metres.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    pub at: [f64; 3],
    pub look_at: [f64; 3],
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Case {
    pub name: String,
    pub about: String,
    pub layers: Vec<Layer>,
    /// The sender's Pulse hop, up to the server.
    pub up: LinkProfile,
    /// The observer's Pulse hop, down from the server.
    pub down: LinkProfile,
    /// Both LiveKit hops; absent, a live run leaves them alone.
    pub livekit: Option<LinkProfile>,
    /// A sender that renders only between these frame rates.
    pub sender_fps: Option<[f64; 2]>,
    pub hold: Option<Hold>,
    /// Absent, the sender starts where the runner places it.
    pub start: Option<Start>,
    /// Absent, the observer stands `distance_m` from the sender's start, where the runner places it.
    pub observer: Option<Start>,
    pub tier: Tier,
    /// How far the observer stands from the sender's start, metres.
    pub distance_m: Option<f64>,
    /// A key of [`Cases::scripts`], or [`SCENARIOS`].
    pub script: String,
    /// Both clients on a deployed realm's own server and network.
    #[serde(default)]
    pub real_realm: bool,
    /// What the simulated layers cannot model of the case.
    pub model_gap: Option<Simulated<String>>,
    /// Whether the simulated layers also model the live clients' own send timing.
    pub hosts: Option<Simulated<bool>>,
    /// The share of its scene's replies that the simulated sender takes in a frame late, percent.
    /// A live client has no command for it.
    pub late_replies_pct: Option<Simulated<f64>>,
}

/// One hop held for `ms` from the script's `hold` step ([`crate::fault::FaultLink::hold`]).
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hold {
    pub hop: Hop,
    pub ms: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Hop {
    /// The sender's uplink.
    Up,
    /// The observer's downlink.
    Down,
}

impl Hop {
    /// The direction to hold, on the link of the client whose hop it is.
    pub fn direction(self) -> Direction {
        match self {
            Hop::Up => Direction::Uplink,
            Hop::Down => Direction::Downlink,
        }
    }
}

impl Cases {
    pub fn load(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("cannot read the case file {}", path.display()))?;
        Self::parse(&text).with_context(|| format!("the case file {}", path.display()))
    }

    pub fn parse(text: &str) -> Result<Self> {
        let cases: Self = serde_json::from_str(text)?;
        cases.validate()?;
        Ok(cases)
    }

    /// The case named `name`, in any letter case.
    pub fn case(&self, name: &str) -> Result<&Case> {
        let found = self
            .cases
            .iter()
            .find(|case| case.name.eq_ignore_ascii_case(name));
        let Some(case) = found else {
            let names: Vec<&str> = self.cases.iter().map(|case| case.name.as_str()).collect();
            bail!("no case `{name}`; the file has {}", names.join(", "));
        };
        Ok(case)
    }

    fn validate(&self) -> Result<()> {
        ensure!(
            self.after_hold_ms.is_finite() && self.after_hold_ms >= 0.0,
            "after_hold_ms {} is not a length",
            self.after_hold_ms
        );
        ensure!(
            self.tap_ms.is_finite() && self.tap_ms > 0.0,
            "tap_ms {} is not a length",
            self.tap_ms
        );
        if let Some(Settle { ms, window_ms }) = self.settle {
            ensure!(
                window_ms.is_finite() && (0.0..window_ms).contains(&ms),
                "settle leaves out {ms} ms of a window of {window_ms} ms"
            );
        }
        for (name, steps) in &self.scripts {
            check_steps(steps).with_context(|| format!("script `{name}`"))?;
        }
        let mut names = BTreeSet::new();
        for case in &self.cases {
            ensure!(
                names.insert(case.name.to_ascii_lowercase()),
                "two cases are named `{}`",
                case.name
            );
            self.check(case)
                .with_context(|| format!("case `{}`", case.name))?;
        }
        Ok(())
    }

    fn check(&self, case: &Case) -> Result<()> {
        case.up.validate().context("up")?;
        case.down.validate().context("down")?;
        if let Some(livekit) = &case.livekit {
            livekit.validate().context("livekit")?;
        }
        let steps = self.scripts.get(&case.script);
        ensure!(
            steps.is_some() || case.script == SCENARIOS,
            "no script `{}`",
            case.script
        );
        let holds = steps.is_some_and(|steps| any_hold(steps));
        let Some(hold) = case.hold else {
            ensure!(!holds, "its script holds a hop and the case names none");
            return Ok(());
        };
        ensure!(holds, "a hold its script has no step for");
        ensure!(
            hold.ms.is_finite() && hold.ms > 0.0,
            "hold ms {} is not a length",
            hold.ms
        );
        let held = match hold.hop {
            Hop::Up => &case.up,
            Hop::Down => &case.down,
        };
        ensure!(held.stall.is_none(), "a hold on a hop that stalls already");
        Ok(())
    }
}

/// Whether a step of a script holds the case's hop.
pub(crate) fn any_hold(steps: &[Step]) -> bool {
    steps.iter().any(|step| step.hold || any_hold(&step.during))
}

fn check_steps(steps: &[Step]) -> Result<()> {
    for step in steps {
        let times = [step.ms, step.max_ms, step.move_to.map(|to| to.ms)];
        for ms in times.into_iter().flatten() {
            ensure!(ms.is_finite() && ms >= 0.0, "a step of {ms} ms");
        }
        if let Some(Clock { every_ms, at_ms }) = step.until_clock {
            ensure!(
                every_ms.is_finite() && (0.0..every_ms).contains(&at_ms),
                "a wait for {at_ms} ms into a period of {every_ms} ms"
            );
        }
        check_steps(&step.during)?;
    }
    Ok(())
}
