//! The hard cases of remote avatar playback, each described once for every layer that measures
//! it: the replication rig's cells and the self replica here, and the live two-client tools, which
//! read the same file (`local-harness/replication/cases.json`). A case names the conditions of
//! each hop of the Pulse path on its own (the sender's uplink and the observer's downlink), of
//! LiveKit, a deterministic hold, the sender's frame rate, the movement script, the observer's tier
//! and distance, and the layers it is meant for. The sessions a layer compares with, and the path to
//! their server, are the file's references, apart from every case. [`Case::net`] turns a case into
//! the [`Net`] the link model runs, or names what the model lacks. Under the network of a case the
//! live tools play, the model also runs the timing of the live rig's own hosts ([`Case::hosts`],
//! [`Net::with_hosts`]); compared with a recorded session, it adds that session's path to every hop
//! ([`Case::net_live`]).
//!
//! The file's fields are closed: a field this module does not know fails the parse, so a case
//! cannot ask a layer for conditions it would silently ignore.

use std::{collections::BTreeMap, sync::LazyLock};

use serde::Deserialize;

use crate::{
    link_sim::{self, Bottleneck, Jitter, LinkSpec, Net, Tail},
    self_replica::server::Tier,
};

const SOURCE: &str = include_str!(concat!(
    env!("DCL_ONE_ROOT"),
    "/rendering/bevy-explorer/source/local-harness/replication/cases.json"
));

/// The `script` of a case the replication rig plays with its own scenarios and the self replica
/// with its recorder's, rather than one of the file's key scripts.
pub(crate) const SCENARIOS: &str = "scenarios";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Spec {
    /// The recorded sessions the layers compare their runs with, by name.
    pub references: BTreeMap<String, Reference>,
    /// How long a play records past the end of its script when its case holds a hop, milliseconds:
    /// what a held burst sets off in the observer's playback outlasts the script.
    #[serde(rename = "after_hold_ms")]
    pub _after_hold_ms: f64,
    /// How long the live drivers hold a key a step taps, milliseconds.
    #[serde(rename = "tap_ms")]
    pub _tap_ms: f64,
    /// Movement scripts by name, as the keys the sender presses.
    pub scripts: BTreeMap<String, Vec<Step>>,
    pub cases: Vec<Case>,
}

/// Where the sessions of a reference ran, and the network between their clients and the server that
/// no case names: a comparison with the reference adds it to the case's own, and nothing else does.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reference {
    #[serde(rename = "about")]
    pub _about: String,
    /// The one-way delay of the path to the server, milliseconds. On the way down the path comes
    /// before the observer's own network ([`LinkSpec::path_ms`]): a stall of that network holds a
    /// send once it has crossed the path and releases it after the hop's own delay, so the path
    /// lengthens no hole. On the way up it comes after the client's network and adds to the hop's
    /// delay.
    pub path_ms: f64,
    /// The realm the clients are in; absent, Genesis City.
    #[serde(rename = "realm")]
    pub _realm: Option<String>,
    #[serde(rename = "position")]
    pub _position: [i32; 2],
}

/// One step of a script: press `keys`, then wait `ms`, play `during` or move until the distance
/// to the observer crosses `until_*_m` (giving up after `max_ms`), and release them; or `tap` a
/// key; or have the engine move the player ([`MoveTo`]); or apply the case's [`Hold`] (`hold`); or
/// wait for a moment of a scene that runs on the wall clock ([`Clock`]).
/// `mark` labels the step's start in the recording.
// the keys, marks and the give-up time are the live tools' and the tests' to play, so outside the
// tests the parse only holds them to the schema (`_`)
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Step {
    #[serde(rename = "mark")]
    pub _mark: Option<String>,
    #[serde(default, rename = "keys")]
    pub _keys: Vec<String>,
    pub ms: Option<f64>,
    #[serde(default)]
    pub during: Vec<Step>,
    #[serde(rename = "tap")]
    pub _tap: Option<String>,
    pub move_to: Option<MoveTo>,
    #[serde(default)]
    pub hold: bool,
    pub until_farther_m: Option<f64>,
    pub until_closer_m: Option<f64>,
    #[serde(rename = "max_ms")]
    pub _max_ms: Option<f64>,
    pub until_clock: Option<Clock>,
}

/// The next moment `at_ms` into a period of `every_ms` of the wall clock, both counted from the unix
/// epoch: where a scene's moving platform is then, when the scene places it by that clock.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Clock {
    #[serde(rename = "every_ms")]
    pub _every_ms: f64,
    #[serde(rename = "at_ms")]
    pub _at_ms: f64,
}

/// The player moved in a straight line at one speed over `ms`, as `/move_player_to` moves it, to
/// `x` metres east and `z` metres north of where it stood when the script began; at once, a
/// teleport, when `ms` is 0.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MoveTo {
    pub x: f64,
    pub z: f64,
    pub ms: f64,
}

/// A layer a case is meant for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Layer {
    /// The replication rig, in `cargo test`.
    Ci,
    /// The self replica, in one running client.
    SelfReplica,
    /// Every live run of two clients.
    Live,
    /// A live run that asks for it by name.
    OnRequest,
}

/// Where a client stands before the script, and the point it faces: world metres, `z` north.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stand {
    #[serde(rename = "at")]
    pub _at: [f32; 3],
    #[serde(rename = "look_at")]
    pub _look_at: [f32; 3],
}

// the description, tier, distance, realm and gap are the layers' and the tests' to read, so outside
// the tests the parse only holds them to the schema (`_`)
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Case {
    pub name: String,
    #[serde(rename = "about")]
    pub _about: String,
    #[serde(rename = "layers")]
    pub _layers: Vec<Layer>,
    /// The sender's Pulse hop, up to the server.
    pub up: Hop,
    /// The observer's Pulse hop, down from the server.
    pub down: Hop,
    /// Both LiveKit hops; absent, they take the observer's Pulse hop without its stall in the
    /// rig's cells, and are unimpaired in a play as the live tools', which leave LiveKit alone.
    /// `{}` leaves LiveKit unimpaired in both.
    pub livekit: Option<Hop>,
    /// A sender that renders only between these frame rates and sends only on those frames.
    pub sender_fps: Option<[f64; 2]>,
    pub hold: Option<Hold>,
    /// The share of the ticks of the scene the sender stands in whose reply its client takes in a
    /// frame late, percent: a sender on a slowed machine. Absent, none, as in the live sessions of
    /// the platforms' cases. Only the rig can set it, and only on the scenery: a real client answers
    /// its scene as its machine lets it.
    #[serde(default)]
    pub late_replies_pct: f64,
    /// Absent, the sender starts where its layer places it.
    #[serde(rename = "start")]
    pub _start: Option<Stand>,
    /// Absent, the observer stands [`Self::_distance_m`] from the sender's start, where its layer
    /// places it.
    #[serde(rename = "observer")]
    pub _observer: Option<Stand>,
    #[serde(rename = "tier")]
    pub _tier: Tier,
    /// How far the observer stands from the sender's start, metres; absent for the scenarios'.
    #[serde(rename = "distance_m")]
    pub _distance_m: Option<f64>,
    /// A key of [`Spec::scripts`], or [`SCENARIOS`].
    pub script: String,
    /// Both clients on a deployed realm's own server and network rather than a local one.
    #[serde(default)]
    pub real_realm: bool,
    /// What the rig and the self replica cannot model of the case; absent when they model it all.
    #[serde(rename = "model_gap")]
    pub _model_gap: Option<String>,
    /// Whether the models run the live rig's sending browser under the case's network: its send
    /// path on the sender's uplink and the WebTransport connection on both Pulse hops
    /// ([`Net::with_hosts`]). Absent, on for a case the live tools play ([`Self::live`]) and off
    /// for the models' own ([`SCENARIOS`]).
    pub hosts: Option<bool>,
}

/// One hop's conditions, each absent for none.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Hop {
    #[serde(default)]
    pub delay_ms: f64,
    #[serde(default)]
    pub jitter_ms: f64,
    #[serde(default)]
    pub jitter: Jitter,
    #[serde(default)]
    pub loss_pct: f64,
    /// The mean length of a run of losses; absent or 1 for independent losses.
    pub burst: Option<f64>,
    #[serde(default)]
    pub reorder_pct: f64,
    pub reorder_ms: Option<f64>,
    /// The share of the sends that arrive that the path carries twice.
    #[serde(default)]
    pub duplicate_pct: f64,
    /// The rate of the hop's narrowest link, with the longest a send waits in its queue: both or
    /// neither.
    pub rate_kbps: Option<f64>,
    pub queue_ms: Option<f64>,
    pub tail: Option<TailSpec>,
    pub stall: Option<Stall>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TailSpec {
    pub pct: f64,
    pub mean_ms: f64,
    pub max_ms: f64,
}

/// The hop blocked for `ms`, from `at_ms` after the conditions take effect (a random point of
/// the first period when absent), again every `every_ms` (once when absent), each repeat off by up
/// to `spread_ms` either way from a period after the one before. The random points are the link
/// model's seeded draws ([`link_sim::Stall`]), as they are the live relay's own.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stall {
    pub ms: f64,
    pub at_ms: Option<f64>,
    pub every_ms: Option<f64>,
    #[serde(default)]
    pub spread_ms: f64,
}

/// A hop blocked once for `ms` from the script's `hold` step, then released: what it held leaves
/// one behind the other ([`crate::link_sim::STALL_DRAIN_MS`]).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Hold {
    pub hop: HoldHop,
    pub ms: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum HoldHop {
    Up,
    Down,
}

static SPEC: LazyLock<Spec> =
    LazyLock::new(|| serde_json::from_str(SOURCE).expect("cases.json is a case spec"));

#[cfg(test)]
pub(crate) fn spec() -> &'static Spec {
    &SPEC
}

/// The case named `name`, in any case.
pub(crate) fn find(name: &str) -> Option<&'static Case> {
    SPEC.cases
        .iter()
        .find(|case| case.name.eq_ignore_ascii_case(name))
}

/// The reference named `name`, or the names there are.
pub(crate) fn reference(name: &str) -> Result<&'static Reference, String> {
    SPEC.references.get(name).ok_or_else(|| {
        let names: Vec<&str> = SPEC.references.keys().map(String::as_str).collect();
        format!("reference `{name}`: use one of {}", names.join(", "))
    })
}

impl Hop {
    fn spec(&self) -> Result<LinkSpec, String> {
        let share = |name: &str, pct: f64| {
            if (0.0..100.0).contains(&pct) {
                Ok(pct / 100.0)
            } else {
                Err(format!("{name} {pct} is not a percentage below 100"))
            }
        };
        let tail = self
            .tail
            .as_ref()
            .map(|tail| {
                Ok::<_, String>(Tail {
                    share: share("tail pct", tail.pct)?,
                    mean_ms: tail.mean_ms,
                    max_ms: tail.max_ms,
                })
            })
            .transpose()?;
        let bottleneck = match (self.rate_kbps, self.queue_ms) {
            (None, None) => None,
            (Some(rate_kbps), Some(queue_ms)) if rate_kbps > 0.0 && queue_ms >= 0.0 => {
                Some(Bottleneck {
                    rate_kbps,
                    queue_ms,
                })
            }
            (rate, queue) => {
                return Err(format!(
                    "a rate of {rate:?} kbit/s and a queue of {queue:?} ms"
                ))
            }
        };
        Ok(LinkSpec {
            one_way_ms: self.delay_ms,
            path_ms: 0.0,
            onward_ms: 0.0,
            jitter_ms: self.jitter_ms,
            jitter_shape: self.jitter,
            tail,
            loss: share("loss_pct", self.loss_pct)?,
            burst_len: self.burst.unwrap_or(1.0),
            reorder: share("reorder_pct", self.reorder_pct)?,
            reorder_ms: self.reorder_ms,
            duplicate: share("duplicate_pct", self.duplicate_pct)?,
            bottleneck,
            stall: None,
            host: None,
            webtransport: false,
        })
    }

    /// The stall as the link model sets it, from the start of the run.
    fn stall(&self) -> Result<Option<link_sim::Stall>, String> {
        let Some(stall) = &self.stall else {
            return Ok(None);
        };
        let (at_ms, start_spread_ms) = match (stall.at_ms, stall.every_ms) {
            (Some(at), _) => (at, 0.0),
            (None, Some(every)) => (0.0, every),
            (None, None) => return Err("a stall at a random point of no period".into()),
        };
        if stall.spread_ms < 0.0 {
            return Err(format!("a stall spread of {} ms", stall.spread_ms));
        }
        Ok(Some(link_sim::Stall {
            at_ms,
            ms: stall.ms,
            every_ms: stall.every_ms,
            start_spread_ms,
            spread_ms: stall.spread_ms,
            seed: 0,
        }))
    }
}

/// When `steps` from `start` reach their `hold` step, milliseconds; an error past a step whose
/// length depends on where the sender is or on the clock.
fn hold_at(steps: &[Step], start: f64) -> Result<Option<f64>, f64> {
    let mut t = start;
    for step in steps {
        if step.hold {
            return Ok(Some(t));
        }
        if step.until_farther_m.is_some()
            || step.until_closer_m.is_some()
            || step.until_clock.is_some()
        {
            return Err(t);
        }
        if let Some(at) = hold_at(&step.during, t)? {
            return Ok(Some(at));
        }
        t += step.length();
    }
    Ok(None)
}

impl Step {
    /// How long the step lasts, milliseconds, as its set waits add up.
    pub fn length(&self) -> f64 {
        self.ms.unwrap_or(0.0)
            + self.move_to.map_or(0.0, |to| to.ms)
            + self.during.iter().map(Step::length).sum::<f64>()
    }
}

impl Case {
    /// Whether the live tools play the case: it has a key script, not the models' own.
    pub(crate) fn live(&self) -> bool {
        self.script != SCENARIOS
    }

    /// The case's conditions as the link model runs them, or what the model lacks to: a case the
    /// live tools play as they play it ([`Self::net_live`]) on a server of no path, a case of the
    /// models' own as the rig's cells run it.
    pub(crate) fn net(&'static self) -> Result<Net, String> {
        self.played(self.live(), 0.0)
    }

    /// The case's conditions as the live tools play them in the sessions of `reference`, a case of
    /// the models' own on a key script included: the live rig's hosts unless the case says
    /// otherwise, the path to the reference's server ([`Reference::path_ms`]) on every hop, and
    /// LiveKit as the case sets it, else unimpaired, as the
    /// live tools leave it. Their relay impairs only the way down to the observer, so its resync
    /// requests go up unstalled and without loss, over the path alone ([`Net::observer_up`]). A
    /// case the live tools play runs its own [`Self::net`].
    pub(crate) fn net_live(&'static self, reference: &Reference) -> Result<Net, String> {
        self.played(true, reference.path_ms)
    }

    /// The case's conditions as the rig's cells run them, a case the live tools play included:
    /// without the live rig's hosts, the case's own [`Self::net`] for a case of the models' own.
    #[cfg(test)]
    pub(crate) fn net_cell(&'static self) -> Result<Net, String> {
        self.played(false, 0.0)
    }

    /// The case's conditions, played as the live tools play it (`live`) or as the rig's cells run
    /// it, over `path` milliseconds to the server.
    fn played(&'static self, live: bool, path: f64) -> Result<Net, String> {
        let fail = |what: String| format!("case `{}`: {what}", self.name);
        if self.real_realm {
            return Err(fail("a deployed realm's own network and server".into()));
        }
        // up, the path comes after the client's own network and any stall of it; down, before
        // it, so a stall of the observer's network holds a send only once it has crossed the path
        // and releases it after the hop's own delay ([`LinkSpec::path_ms`], [`LinkSpec::onward_ms`])
        let up_over_path = |spec: LinkSpec| LinkSpec {
            onward_ms: path,
            ..spec
        };
        let down_over_path = |spec: LinkSpec| LinkSpec {
            path_ms: path,
            ..spec
        };
        let mut up = up_over_path(self.up.spec().map_err(fail)?);
        up.stall = self.up.stall().map_err(fail)?;
        let down = down_over_path(self.down.spec().map_err(fail)?);
        let mut observer = self.down.stall().map_err(fail)?;
        if let Some(hold) = &self.hold {
            let steps = SPEC
                .scripts
                .get(&self.script)
                .ok_or_else(|| fail(format!("a hold in the script `{}`", self.script)))?;
            let at = match hold_at(steps, 0.0) {
                Ok(Some(at)) => at,
                Ok(None) => return Err(fail("a hold its script has no step for".into())),
                Err(_) => return Err(fail("a hold after a step of no set length".into())),
            };
            let window = Some(link_sim::Stall::once(at, at + hold.ms));
            match hold.hop {
                HoldHop::Up if up.stall.is_none() => up.stall = window,
                HoldHop::Down if observer.is_none() => observer = window,
                _ => return Err(fail("a hold on a hop that stalls already".into())),
            }
        }
        let livekit = match &self.livekit {
            Some(hop) if hop.stall.is_some() => {
                return Err(fail(
                    "a LiveKit stall: the observer's stall holds LiveKit with Pulse".into(),
                ))
            }
            Some(hop) => down_over_path(hop.spec().map_err(fail)?),
            None if live => down_over_path(LinkSpec::delay(0.0)),
            None => down,
        };
        Ok(Net {
            name: self.name.as_str(),
            pulse: down,
            livekit,
            observer_stall: observer,
            sender_fps: self.sender_fps.map(|[low, high]| (low, high)),
            sender_pulse: (up != down).then_some(up),
            observer_up: live.then_some(LinkSpec::delay(path)),
        }
        .with_hosts(self.hosts.unwrap_or(live)))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    /// every case parses, has a name of its own and a script there is, and runs in the link model
    /// unless it says what the models lack
    #[test]
    fn every_case_maps_to_the_link_model_or_names_its_gap() {
        let spec = spec();
        let mut names = BTreeSet::new();
        for case in &spec.cases {
            assert!(
                names.insert(case.name.to_ascii_lowercase()),
                "two cases named `{}`",
                case.name
            );
            assert!(!case._about.is_empty(), "{}", case.name);
            assert!(
                case.script == SCENARIOS || spec.scripts.contains_key(&case.script),
                "case `{}`: no script `{}`",
                case.name,
                case.script
            );
            match case.net() {
                Ok(net) => {
                    assert_eq!(net.name, case.name);
                    // the self replica's loopback refuses a non-reordering jitter cut below zero
                    for hop in [net.pulse, net.sender_hop(), net.livekit] {
                        assert!(
                            hop.jitter_shape != Jitter::NonReordering
                                || 3.0 * hop.jitter_ms <= hop.one_way_ms,
                            "{}",
                            case.name
                        );
                    }
                }
                Err(error) => assert!(
                    case._model_gap.is_some(),
                    "{error}, and the case names no model gap"
                ),
            }
        }
        for (name, steps) in &spec.scripts {
            let length: f64 = steps.iter().map(Step::length).sum();
            assert!(length > 0.0, "script `{name}` waits for nothing");
        }
    }

    /// the cases set each hop on its own: a case that impairs only the sender's uplink leaves
    /// the observer's hop clean, and a hold lands on the script's hold step
    #[test]
    fn a_case_sets_each_hop_on_its_own() {
        let net = find("u150-up").unwrap().net().unwrap().with_hosts(false);
        assert_eq!(net.pulse, LinkSpec::delay(0.0));
        assert_eq!(net.livekit, LinkSpec::delay(0.0));
        assert_eq!(
            net.sender_hop(),
            LinkSpec {
                jitter_ms: 30.0,
                ..LinkSpec::delay(150.0)
            }
        );
        let net = find("pause-2.0").unwrap().net().unwrap();
        assert_eq!(
            net.sender_hop().stall,
            Some(link_sim::Stall::once(3500.0, 5500.0))
        );
        assert_eq!(net.observer_stall, None);
        let net = find("dl-burst").unwrap().net().unwrap().with_hosts(false);
        assert_eq!((net.pulse.loss, net.pulse.burst_len), (0.05, 3.0));
        assert_eq!(net.sender_hop(), LinkSpec::delay(30.0));
        assert!(find("real-realm").unwrap().net().is_err());
        assert!(find("N9").is_some());
    }

    /// a stall from a random point of its period, repeated a spread off it, is the link model's
    /// seeded stall: the observer's for a Wi-Fi spike and a handover, the sender's for its outage
    #[test]
    fn a_stall_of_random_times_is_the_link_models_seeded_stall() {
        let stall = |at_ms, ms, every_ms, start_spread_ms, spread_ms| link_sim::Stall {
            at_ms,
            ms,
            every_ms: Some(every_ms),
            start_spread_ms,
            spread_ms,
            seed: 0,
        };
        let wifi = find("wifi-spike").unwrap().net().unwrap();
        assert_eq!(
            wifi.observer_stall,
            Some(stall(0.0, 300.0, 8000.0, 8000.0, 4000.0))
        );
        let handover = find("handover-obs").unwrap().net().unwrap();
        assert_eq!(
            handover.observer_stall,
            Some(stall(0.0, 1500.0, 15_000.0, 15_000.0, 3000.0))
        );
        let outage = find("sender-stall-2s").unwrap().net().unwrap();
        assert_eq!(
            outage.sender_hop().stall,
            Some(stall(0.0, 2000.0, 15_000.0, 15_000.0, 3000.0))
        );
        assert_eq!(outage.observer_stall, None);
        // the rig's own stalls stay at set times
        let n9 = find("n9").unwrap().net().unwrap();
        assert_eq!(n9.observer_stall, Net::N9.observer_stall);
    }

    /// the cases the live tools play run the live rig's hosts under their network, the models'
    /// own cases none, and a case can say otherwise
    #[test]
    fn the_live_cases_run_the_live_hosts() {
        let clean = find("clean").unwrap();
        let net = clean.net().unwrap();
        assert_eq!(net.sender_hop().host, Some(link_sim::HostPath::BROWSER));
        assert!(net.sender_hop().webtransport && net.pulse.webtransport);
        // the server's timer only for recordings of a server on the default Windows timer
        assert_eq!(net.pulse.host, None);
        let timer = net.with_server_timer(true);
        assert_eq!(timer.pulse.host, Some(link_sim::HostPath::SERVER_TIMER));
        assert!(timer.pulse.webtransport);
        assert_eq!(timer.sender_hop(), net.sender_hop());
        assert_eq!(timer.with_server_timer(false), net);
        // LiveKit is left as the live tools leave it
        assert_eq!(net.livekit, LinkSpec::delay(0.0));
        assert_eq!(
            net.with_hosts(false),
            Net {
                name: "clean",
                observer_up: Some(LinkSpec::delay(0.0)),
                ..Net::CLEAN
            }
        );
        let n1 = find("n1").unwrap();
        assert_eq!(n1.net().unwrap().pulse.host, None);
        assert!(!n1.net().unwrap().pulse.webtransport);
        for case in &spec().cases {
            let Ok(net) = case.net() else {
                continue;
            };
            let hosts = case.hosts.unwrap_or(case.script != SCENARIOS);
            assert_eq!(net.pulse.webtransport, hosts, "{}", case.name);
            assert_eq!(net.sender_hop().host.is_some(), hosts, "{}", case.name);
        }
    }

    /// the live tools' relay impairs only the way down to the observer, so in a case they play
    /// its resync requests go up unstalled and without loss, over the path to the server alone,
    /// whatever its downlink; the models' own cases send them up a hop of the downlink's
    /// conditions, as the rig's cells do
    #[test]
    fn the_live_cases_send_the_observers_requests_over_the_path_alone() {
        for case in &spec().cases {
            let Ok(net) = case.net() else {
                continue;
            };
            let up = case.live().then_some(LinkSpec::delay(0.0));
            assert_eq!(net.observer_up, up, "{}", case.name);
        }
        let burst = find("dl-burst").unwrap().net().unwrap();
        assert_eq!((burst.pulse.loss, burst.pulse.burst_len), (0.05, 3.0));
        assert_eq!(burst.observer_up, Some(LinkSpec::delay(0.0)));
        let wifi = find("wifi-spike").unwrap().net().unwrap();
        assert!(wifi.observer_stall.is_some());
        assert_eq!(wifi.observer_up, Some(LinkSpec::delay(0.0)));
        assert_eq!(find("n9").unwrap().net().unwrap().observer_up, None);
    }

    /// under the live rig's hosts the observer's resync requests go up the live rig's clean
    /// uplink too, whatever the case's downlink; without the hosts the rig's conditions are left
    /// as they are
    #[test]
    fn the_hosts_leave_the_observers_uplink_clean() {
        for name in ["n3", "j30-both"] {
            let net = find(name).unwrap().net().unwrap();
            assert_eq!(net.observer_up, None, "{name}");
            assert_eq!(
                net.with_hosts(true).observer_up,
                Some(LinkSpec::delay(0.0)),
                "{name}"
            );
        }
        for net in [Net::CLEAN, Net::N3, Net::N9] {
            assert_eq!(net.with_hosts(false), net, "{}", net.name);
        }
    }

    /// the networks that share their numbers and differ in the order of the sends keep their
    /// difference: `fifo` holds the order, `uniform` does not
    #[test]
    fn the_fifo_cases_keep_the_order_their_uniform_twins_do_not() {
        use crate::link_sim::{Delivery, Link};
        let net = |name: &str| find(name).unwrap().net().unwrap().with_hosts(false);
        // the sender's inputs, ten a second, and how many arrive before one sent earlier
        let overtaken = |spec: LinkSpec, every_ms: f64| {
            let mut link = Link::new(spec, 7);
            for n in 0..5000u32 {
                link.send(f64::from(n) * every_ms, Delivery::Unreliable, n);
            }
            let delivered = link.deliver(f64::INFINITY);
            delivered.windows(2).filter(|w| w[0].1 > w[1].1).count()
        };
        for (uniform, fifo) in [("u100-up", "fifo100-up"), ("u150-up", "fifo150-up")] {
            let (uniform, fifo) = (net(uniform), net(fifo));
            assert_eq!(fifo.pulse, uniform.pulse);
            let (uniform, fifo) = (uniform.sender_hop(), fifo.sender_hop());
            assert_eq!(
                LinkSpec {
                    jitter_shape: Jitter::Fifo,
                    ..uniform
                },
                fifo
            );
            assert!(overtaken(uniform, 25.0) > 50);
            assert_eq!(overtaken(fifo, 25.0), 0);
        }
        // `j30-nr-both` is `j30-both` in order, on every hop and in all else
        let in_order = |spec: LinkSpec| LinkSpec {
            jitter_shape: Jitter::Fifo,
            ..spec
        };
        let (both, ordered) = (net("j30-both"), net("j30-nr-both"));
        assert_eq!(
            ordered,
            Net {
                name: ordered.name,
                pulse: in_order(both.pulse),
                livekit: in_order(both.livekit),
                ..both
            }
        );
        let (case, twin) = (find("j30-both").unwrap(), find("j30-nr-both").unwrap());
        assert_eq!(
            (&case.script, case._tier, case._distance_m),
            (&twin.script, twin._tier, twin._distance_m)
        );
        assert!(overtaken(both.pulse, 25.0) > 50);
        assert_eq!(overtaken(ordered.pulse, 25.0), 0);
        // the reordered share of the ten sends a second does come behind the next one
        assert!(overtaken(net("dup-reorder").sender_hop(), 100.0) > 100);
        // a rate without a queue, or a queue without a rate, is no bottleneck
        for hop in [
            r#"{"rate_kbps": 64}"#,
            r#"{"queue_ms": 500}"#,
            r#"{"rate_kbps": 0, "queue_ms": 5}"#,
        ] {
            let hop: Hop = serde_json::from_str(hop).unwrap();
            assert!(hop.spec().is_err(), "{hop:?}");
        }
    }

    /// every case names the layers it is meant for, each once
    #[test]
    fn every_case_names_its_layers() {
        for case in &spec().cases {
            let layers: std::collections::HashSet<Layer> = case._layers.iter().copied().collect();
            assert!(!layers.is_empty(), "{}", case.name);
            assert_eq!(layers.len(), case._layers.len(), "{}", case.name);
            assert!(
                !(layers.contains(&Layer::Live) && layers.contains(&Layer::OnRequest)),
                "{}: in every live run and only on request",
                case.name
            );
            let live = layers.contains(&Layer::Live) || layers.contains(&Layer::OnRequest);
            assert!(
                !case.real_realm || live && !layers.contains(&Layer::Ci),
                "{}: a deployed realm in the rig",
                case.name
            );
        }
    }

    /// the references hold the path to their server, and no case does: `clean` has no delay at all
    #[test]
    fn the_path_belongs_to_the_reference_not_to_the_case() {
        let paths: Vec<(&str, f64)> = spec()
            .references
            .iter()
            .map(|(name, reference)| (name.as_str(), reference.path_ms))
            .collect();
        assert_eq!(paths, [("local", 0.0), ("production", 64.0)]);
        let clean = find("clean").unwrap().net().unwrap();
        for hop in [clean.sender_hop(), clean.pulse, clean.livekit] {
            assert_eq!(hop.one_way_ms, 0.0);
        }
        let with_path = SOURCE.replacen(
            "\"name\": \"clean\",",
            "\"name\": \"clean\", \"path_ms\": 64,",
            1,
        );
        assert_ne!(with_path, SOURCE);
        let refused = serde_json::from_str::<Spec>(&with_path).unwrap_err();
        assert!(refused.to_string().contains("path_ms"), "{refused}");
    }

    /// a case played against the production reference carries that session's path on every hop:
    /// the sender's uplink, the observer's downlink and uplink, and both LiveKit hops, which the
    /// live tools leave otherwise unimpaired; against the local one, as without a reference, none
    #[test]
    fn a_case_played_against_production_carries_its_path_on_every_hop() {
        let (local, production) = (
            reference("local").unwrap(),
            reference("production").unwrap(),
        );
        assert!(reference("nowhere")
            .unwrap_err()
            .contains("local, production"));
        let n3 = find("n3").unwrap();
        assert_eq!(
            n3.net().unwrap(),
            Net {
                name: "n3",
                ..Net::N3
            }
        );
        let live = n3.net_live(production).unwrap();
        // down, ahead of the observer's network; up, after the sender's
        let ahead = |path_ms| LinkSpec {
            path_ms,
            ..LinkSpec::delay(0.0)
        };
        assert_eq!(
            (live.pulse.path_ms, live.pulse.one_way_ms, live.pulse.loss),
            (64.0, 30.0, 0.1)
        );
        let up = live.sender_hop();
        assert_eq!((up.onward_ms, up.one_way_ms, up.loss), (64.0, 30.0, 0.1));
        assert_eq!(live.livekit, ahead(64.0));
        assert_eq!(live.observer_up, Some(LinkSpec::delay(64.0)));
        for case in &spec().cases {
            for (played_against, path) in [(local, 0.0), (production, 64.0)] {
                let Ok(live) = case.net_live(played_against) else {
                    continue;
                };
                let (down, up) = (live.pulse, live.sender_hop());
                assert_eq!(
                    (down.path_ms, down.one_way_ms),
                    (path, case.down.delay_ms),
                    "{}",
                    case.name
                );
                assert_eq!(
                    (up.onward_ms, up.one_way_ms),
                    (path, case.up.delay_ms),
                    "{}",
                    case.name
                );
                let livekit = case.livekit.as_ref().map_or(0.0, |hop| hop.delay_ms);
                assert_eq!(
                    (live.livekit.path_ms, live.livekit.one_way_ms),
                    (path, livekit),
                    "{}",
                    case.name
                );
                assert_eq!(
                    live.observer_up,
                    Some(LinkSpec::delay(path)),
                    "{}",
                    case.name
                );
                assert_eq!(live.sender_hop().host, Some(link_sim::HostPath::BROWSER));
            }
            if let (true, Ok(net)) = (case.live(), case.net()) {
                assert_eq!(net, case.net_live(local).unwrap(), "{}", case.name);
            }
        }
    }

    /// `shuttle-6` moves the player 24 m back and forth in legs of 4 s, at 6 m/s exactly and without
    /// a key
    #[test]
    fn the_moved_shuttle_goes_at_six_metres_a_second() {
        let legs: Vec<MoveTo> = spec().scripts["shuttle-6"]
            .iter()
            .inspect(|step| assert!(step._keys.is_empty() && step.during.is_empty()))
            .filter_map(|step| step.move_to)
            .collect();
        assert_eq!(legs.len(), 8);
        let mut z = 0.0;
        for leg in legs {
            assert_eq!(leg.x, 0.0);
            assert_eq!((leg.z - z).abs() / (leg.ms / 1000.0), 6.0);
            z = leg.z;
        }
        assert_eq!(z, 0.0);
    }

    /// what the sender meets in a case of the environment is there: each stands both clients on the
    /// scene of the `local` reference, the observer in its tier and as far off as the case says, and
    /// runs with a real client and in the rig, which has the scene's colliders
    #[test]
    fn the_environment_cases_run_on_the_local_scene_with_a_real_client() {
        use crate::self_replica::server::Tier as ServedTier;
        // the Locomotion Track, 10 by 8 parcels of 16 m
        let on_track = |[x, y, z]: [f32; 3]| {
            (320.0..480.0).contains(&x) && (640.0..768.0).contains(&z) && (0.0..=10.0).contains(&y)
        };
        assert_eq!(spec().references["local"]._position, [20, 40]);
        for name in [
            "platform-ride",
            "platform-walk",
            "platform-lift",
            "platform-rotate",
            "stairs",
            "slopes",
            "bumps",
            "wall",
        ] {
            let case = find(name).unwrap_or_else(|| panic!("no case `{name}`"));
            assert_eq!(case.script, name);
            for layer in [Layer::Ci, Layer::SelfReplica, Layer::Live] {
                assert!(case._layers.contains(&layer), "{name}: {layer:?}");
            }
            assert_eq!(case._model_gap, None, "{name}");
            assert_eq!(case._tier, Tier::Near, "{name}");
            let sender = case._start.as_ref().unwrap();
            let observer = case._observer.as_ref().unwrap();
            for stand in [sender, observer] {
                assert!(on_track(stand._at), "{name}: {:?}", stand._at);
                assert_ne!(stand._at, stand._look_at, "{name}");
            }
            let [x, _, z] = sender._at;
            let away = (x - observer._at[0]).hypot(z - observer._at[2]);
            let says = case._distance_m.unwrap() as f32;
            assert!((away - says).abs() < 0.1, "{name}: {away} m, not {says}");
            assert_eq!(
                ServedTier::at_distance(away),
                Some(ServedTier::Near),
                "{name}: {away} m"
            );
        }
    }

    /// late replies are the rig's alone to play and only a platform shows them: such a case differs
    /// from the one of its script in nothing else
    #[test]
    fn a_slow_sender_differs_from_its_twin_in_the_late_replies_alone() {
        let slow: Vec<&Case> = spec()
            .cases
            .iter()
            .filter(|case| case.late_replies_pct != 0.0)
            .collect();
        let names: Vec<&str> = slow.iter().map(|case| case.name.as_str()).collect();
        assert_eq!(
            names,
            ["platform-ride-slow-sender", "platform-walk-slow-sender"]
        );
        for case in slow {
            let twin = find(&case.script).unwrap();
            assert!((0.0..100.0).contains(&case.late_replies_pct));
            assert_eq!(case.name, format!("{}-slow-sender", twin.name));
            assert_eq!(case._layers, [Layer::Ci], "{}", case.name);
            let place = |case: &Case| {
                let stands = [case._start.unwrap(), case._observer.unwrap()];
                (stands.map(|s| (s._at, s._look_at)), case._tier)
            };
            assert_eq!(place(case), place(twin), "{}", case.name);
            assert_eq!(
                case.net().unwrap(),
                Net {
                    name: &case.name,
                    ..twin.net().unwrap()
                }
            );
        }
    }

    /// a wait for the clock names a moment inside its period, and only the platforms need one: they
    /// alone move by themselves
    #[test]
    fn only_the_platform_scripts_wait_for_the_clock() {
        fn clocks(steps: &[Step]) -> Vec<Clock> {
            let own = steps.iter().filter_map(|step| step.until_clock);
            own.chain(steps.iter().flat_map(|step| clocks(&step.during)))
                .collect()
        }
        for (name, steps) in &spec().scripts {
            let clocks = clocks(steps);
            assert_eq!(
                !clocks.is_empty(),
                name.starts_with("platform-"),
                "script `{name}`"
            );
            for clock in clocks {
                assert!(
                    (0.0..clock._every_ms).contains(&clock._at_ms),
                    "script `{name}`: {clock:?}"
                );
            }
        }
    }

    /// a step that waits for the sender to come near the observer ends: the live runner stands the
    /// observer to the side of the sender's way, so the sender never comes closer than that, and it
    /// has to be within the distance for a second of its sprint for the runner to see it there
    #[test]
    fn a_sender_that_comes_back_gets_as_close_as_its_step_waits_for() {
        /// `ASIDE_M` of the live runner.
        const ASIDE_M: f64 = 12.0;
        const SPRINT_M_S: f64 = 10.0;
        let mut waits = 0;
        for (name, script) in &spec().scripts {
            let mut steps: Vec<&Step> = script.iter().collect();
            while let Some(step) = steps.pop() {
                steps.extend(&step.during);
                let Some(close) = step.until_closer_m else {
                    continue;
                };
                waits += 1;
                assert!(close > ASIDE_M, "{name}: never closer than {close} m");
                let within = 2.0 * (close * close - ASIDE_M * ASIDE_M).sqrt() / SPRINT_M_S;
                assert!(within >= 1.0, "{name}: {within} s within {close} m");
            }
        }
        assert_eq!(waits, 1, "`aoi-exit` comes back to the observer");
    }

    /// the shuttle sprints one 40 m straight back and forth at the 10 m/s sprint, in legs of 4 s
    /// that each turn straight into the next with no stop between and the sprint held throughout,
    /// and a clean case plays it
    #[test]
    fn the_shuttle_turns_straight_round_on_a_40_m_straight() {
        const SPRINT_M_S: f64 = 10.0;
        let steps = &spec().scripts["shuttle"];
        let [_, sprint, _] = &steps[..] else {
            panic!("{} steps: not a stand, the legs and a stand", steps.len());
        };
        assert_eq!(sprint._keys, ["ShiftLeft"]);
        assert_eq!(sprint.during.len(), 8);
        for (n, leg) in sprint.during.iter().enumerate() {
            let way = if n % 2 == 0 { "KeyW" } else { "KeyS" };
            assert_eq!(leg._keys, [way], "leg {n}");
            assert!(
                leg.during.is_empty() && leg.until_farther_m.is_none(),
                "leg {n}"
            );
            assert_eq!(leg.length() / 1000.0 * SPRINT_M_S, 40.0, "leg {n}");
        }
        let case = find("shuttle").unwrap();
        assert_eq!(case.script, "shuttle");
        // a case the live tools play: clean but for the live rig's hosts
        let net = case.net().unwrap();
        assert_eq!(net.sender_hop().host, Some(link_sim::HostPath::BROWSER));
        let net = net.with_hosts(false);
        assert_eq!(
            (net.pulse, net.sender_hop()),
            (LinkSpec::delay(0.0), LinkSpec::delay(0.0))
        );
    }
}
