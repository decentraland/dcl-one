//! The hard cases of remote avatar playback, each described once for every layer that measures
//! it: the replication rig's cells and the self replica here, and the live two-client tools, which
//! read the same file (`local-harness/replication/cases.json`). A case names the conditions of
//! each hop of the Pulse path on its own (the sender's uplink and the observer's downlink), of
//! LiveKit, a deterministic hold, the sender's frame rate, the movement script, and the
//! observer's tier and distance. [`Case::net`] turns them into the [`Net`] the link model runs,
//! or names what the model lacks. Under the network of a case the live tools play, the model
//! also runs the timing of the live rig's own hosts ([`Case::hosts`], [`Net::with_hosts`]) and the
//! production path's delay on every hop the case sets one for ([`Case::path_ms`]).
//!
//! The file's fields are closed: a field this module does not know fails the parse, so a case
//! cannot ask a layer for conditions it would silently ignore.

use std::{collections::BTreeMap, sync::LazyLock};

use serde::Deserialize;

use crate::link_sim::{self, Jitter, LinkSpec, Net, Tail};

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
    /// Movement scripts by name, as the keys the sender presses.
    pub scripts: BTreeMap<String, Vec<Step>>,
    pub cases: Vec<Case>,
}

/// One step of a script: press `keys`, then wait `ms`, play `during` or move until the distance
/// to the observer crosses `until_*_m` (giving up after `max_ms`), and release them; or `tap` a
/// key; or apply the case's [`Hold`] (`hold`). `mark` labels the step's start in the recording.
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
    #[serde(default)]
    pub hold: bool,
    pub until_farther_m: Option<f64>,
    pub until_closer_m: Option<f64>,
    #[serde(rename = "max_ms")]
    pub _max_ms: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Tier {
    Near,
    Far,
}

// the description, tier, distance, realm and gap are the layers' and the tests' to read, so outside
// the tests the parse only holds them to the schema (`_`)
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Case {
    pub name: String,
    #[serde(rename = "about")]
    pub _about: String,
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
    #[serde(rename = "tier")]
    pub _tier: Tier,
    /// How far the observer stands from the sender's start, metres; absent for the scenarios'.
    #[serde(rename = "distance_m")]
    pub _distance_m: Option<f64>,
    /// A key of [`Spec::scripts`], or [`SCENARIOS`].
    pub script: String,
    /// Both clients on a deployed realm's own server and network rather than a local one.
    #[serde(default, rename = "real_realm")]
    pub _real_realm: bool,
    /// What the rig and the self replica cannot model of the case; absent when they model it all.
    #[serde(rename = "model_gap")]
    pub _model_gap: Option<String>,
    /// The one-way delay of the production path, milliseconds, that a case played as the live
    /// tools play it ([`Case::net_live`]) adds to every hop it crosses: the sender's Pulse uplink,
    /// the observer's downlink, the observer's uplink that its resync requests take, and both
    /// LiveKit hops. Absent, none. The rig's cells never take it. On the way down the path comes
    /// before the observer's own network ([`LinkSpec::path_ms`]): a stall of that network holds
    /// a send once it has crossed the path and releases it after the hop's own delay, so the
    /// path lengthens no hole. On the way up it comes after the client's network and adds to the
    /// hop's delay.
    pub path_ms: Option<f64>,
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

/// A hop blocked once for `ms` from the script's `hold` step, then released at once.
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
        Ok(LinkSpec {
            one_way_ms: self.delay_ms,
            path_ms: 0.0,
            jitter_ms: self.jitter_ms,
            jitter_shape: self.jitter,
            tail,
            loss: share("loss_pct", self.loss_pct)?,
            burst_len: self.burst.unwrap_or(1.0),
            reorder: share("reorder_pct", self.reorder_pct)?,
            reorder_ms: self.reorder_ms,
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
/// length depends on where the sender is.
fn hold_at(steps: &[Step], start: f64) -> Result<Option<f64>, f64> {
    let mut t = start;
    for step in steps {
        if step.hold {
            return Ok(Some(t));
        }
        if step.until_farther_m.is_some() || step.until_closer_m.is_some() {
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
    /// How long the step lasts, milliseconds, as its waits add up.
    pub fn length(&self) -> f64 {
        self.ms.unwrap_or(0.0) + self.during.iter().map(Step::length).sum::<f64>()
    }
}

impl Case {
    /// Whether the live tools play the case: it has a key script, not the models' own.
    pub(crate) fn live(&self) -> bool {
        self.script != SCENARIOS
    }

    /// Whether the models run the live rig's hosts under the case's network ([`Self::hosts`]).
    #[cfg(test)]
    pub(crate) fn hosts(&self) -> bool {
        self.hosts.unwrap_or(self.live())
    }

    /// The case's conditions as the link model runs them, or what the model lacks to: a case the
    /// live tools play as they play it ([`Self::net_live`]), a case of the models' own as the
    /// rig's cells run it.
    pub(crate) fn net(&'static self) -> Result<Net, String> {
        self.played(self.live())
    }

    /// The case's conditions as the live tools play them, a case of the models' own on a key
    /// script included: the live rig's hosts unless the case says otherwise, the production path
    /// ([`Self::path_ms`]) on every hop, and LiveKit as the case sets it, else unimpaired, as the
    /// live tools leave it. Their relay impairs only the way down to the observer, so its resync
    /// requests go up unstalled and without loss, over the path alone ([`Net::observer_up`]). A
    /// case the live tools play runs its own [`Self::net`].
    pub(crate) fn net_live(&'static self) -> Result<Net, String> {
        self.played(true)
    }

    /// The case's conditions as the rig's cells run them, a case the live tools play included:
    /// without the production path, the case's own [`Self::net`] for a case of the models' own.
    #[cfg(test)]
    pub(crate) fn net_cell(&'static self) -> Result<Net, String> {
        self.played(false)
    }

    /// The case's conditions, played as the live tools play it (`live`) or as the rig's cells run
    /// it.
    fn played(&'static self, live: bool) -> Result<Net, String> {
        let fail = |what: String| format!("case `{}`: {what}", self.name);
        let path = if live {
            self.path_ms.unwrap_or(0.0)
        } else {
            0.0
        };
        // up, the path comes after the client's own network and any stall of it; down, before
        // it, so a stall of the observer's network holds a send only once it has crossed the path
        // and releases it after the hop's own delay ([`LinkSpec::path_ms`])
        let up_over_path = |spec: LinkSpec| LinkSpec {
            one_way_ms: spec.one_way_ms + path,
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
                            hop.jitter_shape == Jitter::Uniform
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
        // 30 ms on the sender's uplink, and the production path's 64 ms
        let net = find("dl-burst").unwrap().net().unwrap().with_hosts(false);
        assert_eq!((net.pulse.loss, net.pulse.burst_len), (0.05, 3.0));
        assert_eq!(net.sender_hop(), LinkSpec::delay(94.0));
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
        assert!(clean.hosts());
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
        // LiveKit is left as the live tools leave it, over the production path alone
        let ahead = LinkSpec {
            path_ms: 64.0,
            ..LinkSpec::delay(0.0)
        };
        assert_eq!(net.livekit, ahead);
        assert_eq!(
            net.with_hosts(false),
            Net {
                name: "clean",
                pulse: ahead,
                livekit: ahead,
                sender_pulse: Some(LinkSpec::delay(64.0)),
                observer_up: Some(LinkSpec::delay(64.0)),
                ..Net::CLEAN
            }
        );
        let n1 = find("n1").unwrap();
        assert!(!n1.hosts());
        assert_eq!(n1.net().unwrap().pulse.host, None);
        assert!(!n1.net().unwrap().pulse.webtransport);
        for case in &spec().cases {
            assert_eq!(
                case.hosts(),
                case.hosts.unwrap_or(case.script != SCENARIOS),
                "{}",
                case.name
            );
        }
    }

    /// the live tools' relay impairs only the way down to the observer, so in a case they play
    /// its resync requests go up unstalled and without loss, over the production path alone,
    /// whatever its downlink; the models' own cases send them up a hop of the downlink's
    /// conditions, as the rig's cells do
    #[test]
    fn the_live_cases_send_the_observers_requests_over_the_path_alone() {
        for case in &spec().cases {
            let Ok(net) = case.net() else {
                continue;
            };
            let up = case
                .live()
                .then_some(LinkSpec::delay(case.path_ms.unwrap_or(0.0)));
            assert_eq!(net.observer_up, up, "{}", case.name);
        }
        let burst = find("dl-burst").unwrap().net().unwrap();
        assert_eq!((burst.pulse.loss, burst.pulse.burst_len), (0.05, 3.0));
        assert_eq!(burst.observer_up, Some(LinkSpec::delay(64.0)));
        let wifi = find("wifi-spike").unwrap().net().unwrap();
        assert!(wifi.observer_stall.is_some());
        assert_eq!(wifi.observer_up, Some(LinkSpec::delay(64.0)));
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

    /// a case of the models' own scenarios that a live session played, or that runs under the
    /// live rig's hosts, sends its resync requests up the live rig's uplink too, over the
    /// production path alone
    #[test]
    fn the_rigs_own_cases_played_live_send_the_observers_requests_over_the_path_alone() {
        for case in &spec().cases {
            let (Ok(net), Ok(live)) = (case.net(), case.net_live()) else {
                continue;
            };
            assert_eq!(
                live.observer_up,
                Some(LinkSpec::delay(case.path_ms.unwrap_or(0.0))),
                "{}",
                case.name
            );
            assert_eq!(live.sender_hop().host, Some(link_sim::HostPath::BROWSER));
            if case.live() {
                assert_eq!(live, net, "{}", case.name);
            }
        }
    }

    /// a case on the production path carries its delay on every hop when played as the live
    /// tools play it: the sender's uplink, the observer's downlink and uplink, and both LiveKit
    /// hops, which the live tools leave otherwise unimpaired; the rig's cells run the case
    /// without it, and a case that sets none plays without it
    #[test]
    fn a_case_on_the_production_path_carries_it_on_every_hop_played_live() {
        let n3 = find("n3").unwrap();
        assert_eq!(n3.path_ms, Some(64.0));
        assert_eq!(
            n3.net().unwrap(),
            Net {
                name: "n3",
                ..Net::N3
            }
        );
        let live = n3.net_live().unwrap();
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
        assert_eq!((up.path_ms, up.one_way_ms, up.loss), (0.0, 94.0, 0.1));
        assert_eq!(live.livekit, ahead(64.0));
        assert_eq!(live.observer_up, Some(LinkSpec::delay(64.0)));
        let mobile = find("mobile-4g-both").unwrap().net().unwrap();
        assert_eq!(mobile.pulse.delay_ms(), 164.0);
        assert_eq!(mobile.sender_hop().one_way_ms, 164.0);
        assert_eq!(mobile.livekit, ahead(64.0));
        for case in &spec().cases {
            let Ok(live) = case.net_live() else {
                continue;
            };
            let path = case.path_ms.unwrap_or(0.0);
            let down = live.pulse;
            assert_eq!(
                (down.path_ms, down.one_way_ms),
                (path, case.down.delay_ms),
                "{}",
                case.name
            );
            let up = live.sender_hop();
            assert_eq!(
                (up.path_ms, up.one_way_ms),
                (0.0, case.up.delay_ms + path),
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
        }
        // without losses or outages the path gives the lag alone, which `clean` takes so that its
        // lag compares with a deployed server's as it is; a stall's hole it leaves as it is, ahead
        // of the observer's network
        assert_eq!(find("clean").unwrap().path_ms, Some(64.0));
        let wifi = find("wifi-spike").unwrap().net().unwrap();
        assert_eq!((wifi.pulse.path_ms, wifi.pulse.one_way_ms), (64.0, 20.0));
        assert!(wifi.observer_stall.is_some());
    }

    /// the shuttle runs one 24 m straight back and forth at the 6 m/s run, in legs of 4 s that
    /// each turn straight into the next with no stop between, and a clean case plays it
    #[test]
    fn the_shuttle_turns_straight_round_on_a_24_m_straight() {
        const RUN_M_S: f64 = 6.0;
        let steps = &spec().scripts["shuttle"];
        let legs: Vec<usize> = (0..steps.len())
            .filter(|&i| !steps[i]._keys.is_empty())
            .collect();
        assert!(legs.len() >= 7, "{} turns", legs.len().saturating_sub(1));
        assert_eq!(
            legs[legs.len() - 1] - legs[0] + 1,
            legs.len(),
            "a stop between two legs"
        );
        for (n, &i) in legs.iter().enumerate() {
            let leg = &steps[i];
            let way = if n % 2 == 0 { "KeyW" } else { "KeyS" };
            assert_eq!(leg._keys, ["ShiftLeft", way], "leg {n}");
            assert!(
                leg.during.is_empty() && leg.until_farther_m.is_none(),
                "leg {n}"
            );
            assert_eq!(leg.length() / 1000.0 * RUN_M_S, 24.0, "leg {n}");
        }
        let case = find("shuttle").unwrap();
        assert_eq!(case.script, "shuttle");
        // a case the live tools play: clean but for the live rig's hosts
        assert!(case.hosts());
        let net = case.net().unwrap().with_hosts(false);
        assert_eq!(
            (net.pulse, net.sender_hop()),
            (LinkSpec::delay(0.0), LinkSpec::delay(0.0))
        );
    }
}
