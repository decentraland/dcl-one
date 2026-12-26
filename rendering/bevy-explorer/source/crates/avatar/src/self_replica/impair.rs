//! The network conditions of the self replica's loopback: the replication rig's conditions by
//! name, their non-reordering twins, and any of their parameters changed.

use bevy::prelude::*;
use comms::link_sim::{HostPath, Jitter, LinkSpec, Net, Stall, Tail, TRUNCATION_STD};
use serde_json::json;

/// The conditions by name: `clean`, the replication rig's N0 to N6, its very bad networks N7 to
/// N10 and its weak sender (`weak-sender`), and `custom`, which starts clean with the
/// non-reordering jitter for its parameters to change. The rig's jitter is uniform,
/// and its independent draws reorder sends, which the sequenced Pulse channel then drops as stale:
/// a loss the conditions do not name. [`NON_REORDERING`] gives each rig condition with jitter a
/// twin without it.
static PROFILES: [(&str, Net); 15] = [
    ("clean", Net::CLEAN),
    ("n0", Net::N0),
    ("n1", Net::N1),
    ("n2", Net::N2),
    ("n3", Net::N3),
    ("n4", Net::N4),
    ("n5-livekit-late", Net::N5_LIVEKIT_LATE),
    ("n5-pulse-late", Net::N5_PULSE_LATE),
    ("n6", Net::N6),
    ("n7", Net::N7),
    ("n8", Net::N8),
    ("n9", Net::N9),
    ("n10", Net::N10),
    ("weak-sender", Net::WEAK_SENDER),
    (
        "custom",
        Net::both(
            "custom",
            LinkSpec {
                jitter_shape: Jitter::NonReordering,
                ..LinkSpec::delay(0.0)
            },
        ),
    ),
];

/// The rig's conditions with jitter, each as its twin `<name>-nr` names it: RFC 8868's
/// non-reordering jitter of the same spread (a uniform draw within ±J has a standard deviation of
/// J/√3), so no send overtakes another but the reorder share a condition names itself (N2's).
const NON_REORDERING: [(&str, &str, &str); 6] = [
    ("n1", "n1-nr", "N1 40 ms, NR σ 5.8 ms"),
    (
        "n2",
        "n2-nr",
        "N2 80 ms, NR σ 23 ms, reorder, 2% burst loss",
    ),
    ("n4", "n4-nr", "N4 500 ms stall, NR"),
    (
        "n5-livekit-late",
        "n5-livekit-late-nr",
        "N5 LiveKit +150 ms, NR",
    ),
    ("n5-pulse-late", "n5-pulse-late-nr", "N5 Pulse +150 ms, NR"),
    ("n6", "n6-nr", "N6 150 ms, NR σ 17 ms"),
];

/// `spec` with its uniform jitter turned into a non-reordering one of the same spread.
fn non_reordering(spec: LinkSpec) -> LinkSpec {
    LinkSpec {
        jitter_shape: Jitter::NonReordering,
        jitter_ms: spec.jitter_ms / 3f64.sqrt(),
        ..spec
    }
}

/// Every profile by name: [`PROFILES`], then the twins of [`NON_REORDERING`].
pub(super) fn profiles() -> impl Iterator<Item = (&'static str, Net)> {
    PROFILES
        .into_iter()
        .chain(NON_REORDERING.map(|(base, profile, name)| {
            let (_, net) = PROFILES
                .into_iter()
                .find(|(known, _)| *known == base)
                .expect("a rig profile");
            let twin = Net {
                name,
                pulse: non_reordering(net.pulse),
                sender_pulse: net.sender_pulse.map(non_reordering),
                livekit: non_reordering(net.livekit),
                ..net
            };
            (profile, twin)
        }))
}

/// The tail's mean and maximum when only its share is given, milliseconds: a mean well past the
/// usual jitter, and no delay past a second.
const TAIL_MEAN_MS: f64 = 100.0;
const TAIL_MAX_MS: f64 = 1000.0;

/// The conditions the loopback runs under, with what set them.
#[derive(Resource, Debug, Clone, PartialEq)]
pub(super) struct Impairment {
    /// The profile named and the parameters changed, as given.
    pub(super) label: String,
    pub(super) net: Net,
}

impl Default for Impairment {
    fn default() -> Self {
        Self {
            label: "clean".to_owned(),
            net: Net::CLEAN,
        }
    }
}

/// The parameters `/net_impair` changes, each on both paths unless `path` names one.
#[derive(Debug, Default, Clone, PartialEq)]
pub(super) struct Changes {
    pub(super) delay_ms: Option<f64>,
    pub(super) jitter_ms: Option<f64>,
    pub(super) jitter_shape: Option<String>,
    pub(super) tail: Option<f64>,
    pub(super) tail_mean_ms: Option<f64>,
    pub(super) tail_max_ms: Option<f64>,
    pub(super) loss: Option<f64>,
    pub(super) burst: Option<f64>,
    pub(super) reorder: Option<f64>,
    pub(super) reorder_ms: Option<f64>,
    pub(super) path: Option<String>,
    /// The live rig's sending browser under the sender's Pulse hop and its WebTransport
    /// connection under both, on or off ([`Net::with_hosts`]), whatever `path` names.
    pub(super) hosts: Option<bool>,
    /// A local Pulse server's default Windows timer under the observer's Pulse hop, on or off
    /// ([`Net::with_server_timer`]), whatever `path` names.
    pub(super) server_timer: Option<bool>,
    /// The reference of the case spec whose sessions a case plays as, over the path to its server
    /// (`local`, which has none, when absent).
    pub(super) reference: Option<String>,
}

fn share(name: &str, value: Option<f64>) -> Result<Option<f64>, String> {
    match value {
        Some(v) if !(0.0..=1.0).contains(&v) => {
            Err(format!("--{name} {v} is not a share between 0 and 1"))
        }
        other => Ok(other),
    }
}

fn millis(name: &str, value: Option<f64>) -> Result<Option<f64>, String> {
    match value {
        Some(v) if !(0.0..=60_000.0).contains(&v) => {
            Err(format!("--{name} {v} is not between 0 and 60000 ms"))
        }
        other => Ok(other),
    }
}

/// The jitter shape a name gives: `uniform`, `fifo` or `nr` (non-reordering).
pub(super) fn jitter_shape(name: &str) -> Result<Jitter, String> {
    match name.to_ascii_lowercase().as_str() {
        "uniform" => Ok(Jitter::Uniform),
        "fifo" => Ok(Jitter::Fifo),
        "nr" | "non-reordering" => Ok(Jitter::NonReordering),
        other => Err(format!(
            "jitter shape `{other}`: use uniform, fifo or nr (non-reordering)"
        )),
    }
}

/// The conditions `profile` names with `changes` made to them, checked: a profile, or else a case
/// of the shared case spec (`crate::link_cases`). With the hosts on, a case of the spec, the
/// rig's own among them, plays as the live tools play it ([`crate::link_cases::Case::net_live`]),
/// with LiveKit as they leave it; with a reference it does too, over the path to its server.
pub(super) fn impairment(profile: &str, changes: &Changes) -> Result<Impairment, String> {
    let name = profile.to_ascii_lowercase();
    let live = changes.hosts == Some(true) || changes.reference.is_some();
    let reference = changes.reference.as_deref().unwrap_or("local");
    let reference = crate::link_cases::reference(&reference.to_ascii_lowercase())?;
    let net = match (
        crate::link_cases::find(&name),
        profiles().find(|(known, _)| *known == name),
    ) {
        (Some(case), _) if live => case.net_live(reference)?,
        (None, _) if changes.reference.is_some() => {
            return Err(format!(
                "profile `{profile}` with --reference: use a case of cases.json"
            ))
        }
        (_, Some((_, net))) => net,
        (Some(case), None) => case.net()?,
        (None, None) => {
            let names: Vec<&str> = profiles().map(|(name, _)| name).collect();
            return Err(format!(
                "profile `{profile}`: use one of {}, a case of cases.json, or current",
                names.join(", ")
            ));
        }
    };
    Ok(Impairment {
        label: name,
        net: changed_net(net, changes)?,
    })
}

/// The `current` conditions with `changes` made to them, checked: what the debug panel's numbers
/// set one at a time. The label keeps what set them, each option given once, at its last value.
/// The hosts and the reference choose how a case plays, LiveKit and the ways up with it, so they
/// go with its name.
pub(super) fn changed(current: &Impairment, changes: &Changes) -> Result<Impairment, String> {
    if changes.hosts.is_some() || changes.reference.is_some() {
        return Err(
            "--hosts and --reference choose how a case plays: name it, as in /net_impair n3 --hosts on"
                .to_owned(),
        );
    }
    Ok(Impairment {
        label: current.label.clone(),
        net: changed_net(current.net, changes)?,
    })
}

/// `net` with `changes` made to it, checked; renamed `custom` when anything changed.
fn changed_net(mut net: Net, changes: &Changes) -> Result<Net, String> {
    let delay_ms = millis("delay", changes.delay_ms)?;
    let jitter_ms = millis("jitter", changes.jitter_ms)?;
    let shape = changes
        .jitter_shape
        .as_deref()
        .map(jitter_shape)
        .transpose()?;
    let tail = share("tail", changes.tail)?;
    let tail_mean_ms = millis("tail-mean", changes.tail_mean_ms)?;
    let tail_max_ms = millis("tail-max", changes.tail_max_ms)?;
    let loss = share("loss", changes.loss)?;
    if loss.is_some_and(|loss| loss >= 1.0) {
        return Err("--loss 1 loses everything: use less than 1".to_owned());
    }
    let burst = match changes.burst {
        Some(b) if !(1.0..=100.0).contains(&b) => {
            return Err(format!("--burst {b} is not between 1 and 100 sends"))
        }
        other => other,
    };
    let reorder = share("reorder", changes.reorder)?;
    let reorder_ms = millis("reorder-ms", changes.reorder_ms)?;
    let (pulse, livekit) = match changes.path.as_deref().map(str::to_ascii_lowercase) {
        None => (true, true),
        Some(path) => match path.as_str() {
            "both" => (true, true),
            "pulse" => (true, false),
            "livekit" => (false, true),
            other => return Err(format!("path `{other}`: use both, pulse or livekit")),
        },
    };
    let change = |spec: &mut LinkSpec| {
        if let Some(v) = delay_ms {
            spec.one_way_ms = v;
        }
        if let Some(v) = jitter_ms {
            spec.jitter_ms = v;
        }
        if let Some(v) = shape {
            spec.jitter_shape = v;
        }
        if tail.is_some() || tail_mean_ms.is_some() || tail_max_ms.is_some() {
            let current = spec.tail.unwrap_or(Tail {
                share: 0.0,
                mean_ms: TAIL_MEAN_MS,
                max_ms: TAIL_MAX_MS,
            });
            spec.tail = Some(Tail {
                share: tail.unwrap_or(current.share),
                mean_ms: tail_mean_ms.unwrap_or(current.mean_ms),
                max_ms: tail_max_ms.unwrap_or(current.max_ms),
            });
        }
        if let Some(v) = loss {
            spec.loss = v;
        }
        if let Some(v) = burst {
            spec.burst_len = v;
        }
        if let Some(v) = reorder {
            spec.reorder = v;
        }
        if let Some(v) = reorder_ms {
            spec.reorder_ms = Some(v);
        }
    };
    if pulse {
        change(&mut net.pulse);
        if let Some(sender) = net.sender_pulse.as_mut() {
            change(sender);
        }
    }
    if livekit {
        change(&mut net.livekit);
    }
    if let Some(on) = changes.hosts {
        net = net.with_hosts(on);
    }
    if let Some(on) = changes.server_timer {
        net = net.with_server_timer(on);
    }
    for (path, spec) in [
        ("pulse", &net.pulse),
        ("sender's pulse", &net.sender_hop()),
        ("livekit", &net.livekit),
    ] {
        check_non_reordering(path, spec)?;
        if spec.loss > spec.most_loss() {
            return Err(format!(
                "the {path} path loses at most a share of {:.3} in runs of --burst {}: give less \
                 than --loss {}",
                spec.most_loss(),
                spec.burst_len,
                spec.loss
            ));
        }
    }
    // a reference is part of the case it plays, not a change to it
    let changed = Changes {
        reference: None,
        ..changes.clone()
    };
    if changed != Changes::default() {
        net.name = "custom";
    }
    Ok(net)
}

/// Refuse a non-reordering jitter whose cut reaches below a zero delay: the link would then hold
/// the short draws at zero and lengthen the mean delay past the one asked for.
fn check_non_reordering(path: &str, spec: &LinkSpec) -> Result<(), String> {
    let reach = TRUNCATION_STD * spec.jitter_ms;
    if spec.jitter_shape == Jitter::NonReordering && reach > spec.one_way_ms {
        return Err(format!(
            "the {path} path's nr jitter of {} ms reaches {reach} ms either way, past its delay of \
             {} ms: give a jitter of at most a third of the delay",
            spec.jitter_ms, spec.one_way_ms
        ));
    }
    Ok(())
}

/// `net` with its stalls, the observer's and the sender's, moved to start that long after
/// `now_ms`, when the conditions take effect; a repeating stall repeats from there.
pub(super) fn from_now(net: &Net, now_ms: f64) -> Net {
    let shift = |stall: Option<Stall>| stall.map(|stall| stall.shifted(now_ms));
    Net {
        observer_stall: shift(net.observer_stall),
        sender_pulse: net.sender_pulse.map(|spec| LinkSpec {
            stall: shift(spec.stall),
            ..spec
        }),
        observer_up: net.observer_up.map(|spec| LinkSpec {
            stall: shift(spec.stall),
            ..spec
        }),
        ..*net
    }
}

fn spec_json(spec: &LinkSpec) -> serde_json::Value {
    json!({
        "oneWayMs": spec.one_way_ms,
        "pathMs": spec.server_path_ms(),
        "jitterMs": spec.jitter_ms,
        "jitterShape": match spec.jitter_shape {
            Jitter::Uniform => "uniform",
            Jitter::Fifo => "fifo",
            Jitter::NonReordering => "nr",
        },
        "tail": spec.tail.map(|tail| json!({
            "share": tail.share,
            "meanMs": tail.mean_ms,
            "maxMs": tail.max_ms,
        })),
        "loss": spec.loss,
        "burst": spec.burst_len,
        "reorder": spec.reorder,
        "reorderMs": spec.reorder_delay_ms(),
        "duplicate": spec.duplicate,
        "bottleneck": spec.bottleneck.map(|bottleneck| json!({
            "rateKbps": bottleneck.rate_kbps,
            "queueMs": bottleneck.queue_ms,
        })),
        // the shares as percentages, as the debug panel shows and sets them
        "lossPct": percent(spec.loss),
        "tailPct": percent(spec.tail.map_or(0.0, |tail| tail.share)),
        "reorderPct": percent(spec.reorder),
        "host": spec.host.map(|host: HostPath| json!({
            "jitterMs": host.jitter_ms,
            "tail": host.tail.map(|tail| json!({
                "share": tail.share,
                "meanMs": tail.mean_ms,
                "maxMs": tail.max_ms,
            })),
            "timerMs": host.timer_ms,
        })),
        "webtransport": spec.webtransport,
    })
}

/// A share as a percentage, to four places: a share set from a percentage reads back as it.
fn percent(share: f64) -> f64 {
    (share * 1e6).round() / 1e4
}

/// The value of the debug panel's select of conditions when no profile names them: `/net_impair
/// current`, which the select names Custom and which keeps the conditions as they are.
pub(super) const CURRENT: &str = "current";

/// What the debug panel's select of conditions shows for `impairment`: the profile that set them
/// while nothing changed them since, else [`CURRENT`]. The `custom` profile, set from the
/// console, shows as Custom too.
fn preset(impairment: &Impairment) -> &str {
    let label = impairment.label.as_str();
    if label != "custom" && profiles().any(|(name, _)| name == label) {
        label
    } else {
        CURRENT
    }
}

/// The conditions as `/net_impair` and the recording report them: `profile` (the profile and the
/// options that set them), `preset` ([`preset`]), `name` (what the conditions are). `pulse` is the
/// observer's Pulse hop, `senderPulse` the sender's when the conditions set it apart (else null)
/// and `observerUp` the observer's way up for its resync requests when it is its own (else null).
/// `stall` is the observer's stall in milliseconds after the conditions took effect,
/// `stallEveryMs` how often it comes back and `senderFps` a weak sender's frame rates.
pub(super) fn impairment_json(impairment: &Impairment) -> serde_json::Value {
    let net = &impairment.net;
    json!({
        "profile": impairment.label,
        "preset": preset(impairment),
        "name": net.name,
        "pulse": spec_json(&net.pulse),
        "senderPulse": net.sender_pulse.as_ref().map(spec_json),
        "observerUp": net.observer_up.as_ref().map(spec_json),
        "livekit": spec_json(&net.livekit),
        "stall": net.observer_stall.map(|stall| [stall.at_ms, stall.at_ms + stall.ms]),
        "stallEveryMs": net.observer_stall.and_then(|stall| stall.every_ms),
        "stallStartSpreadMs": net.observer_stall.map(|stall| stall.start_spread_ms),
        "stallSpreadMs": net.observer_stall.map(|stall| stall.spread_ms),
        "senderFps": net.sender_fps.map(|(low, high)| [low, high]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_are_the_rigs_conditions_by_name() {
        let none = Changes::default();
        assert_eq!(impairment("N1", &none).unwrap().net, Net::N1);
        assert_eq!(impairment("clean", &none).unwrap().net, Net::CLEAN);
        assert_eq!(
            impairment("n5-pulse-late", &none).unwrap().net,
            Net::N5_PULSE_LATE
        );
        assert_eq!(Impairment::default().net, Net::CLEAN);
        let custom = impairment("custom", &none).unwrap().net;
        assert_eq!(custom.pulse.jitter_shape, Jitter::NonReordering);
        // the rig's own conditions are left as they are
        assert_eq!(
            impairment("n2", &none).unwrap().net.pulse.jitter_shape,
            Jitter::Uniform
        );
        assert!(impairment("n99", &none)
            .unwrap_err()
            .contains("n5-livekit-late"));
    }

    /// the very bad networks and the weak sender are named as the rig names them, and report
    /// their repeating stall and the sender's frame rates
    #[test]
    fn the_very_bad_networks_are_named() {
        let none = Changes::default();
        for (name, net) in [
            ("n7", Net::N7),
            ("n8", Net::N8),
            ("n9", Net::N9),
            ("N10", Net::N10),
            ("weak-sender", Net::WEAK_SENDER),
        ] {
            assert_eq!(impairment(name, &none).unwrap().net, net, "{name}");
        }
        let n10 = impairment("n10", &none).unwrap();
        let reported = impairment_json(&n10);
        assert_eq!(reported["stallEveryMs"], 10_000.0);
        assert_eq!(reported["senderFps"], json!([10.0, 20.0]));
        assert!(reported["name"].as_str().unwrap().contains("N10"));
        // a handover's outage repeats from when the conditions take effect
        let n9 = from_now(&Net::N9, 5000.0);
        assert_eq!(
            n9.observer_stall,
            Some(Stall::every(7000.0, 9000.0, 10_000.0))
        );
    }

    #[test]
    fn changes_apply_to_the_paths_named_and_rename_the_conditions() {
        let changes = Changes {
            delay_ms: Some(60.0),
            jitter_shape: Some("nr".into()),
            tail: Some(0.02),
            path: Some("livekit".into()),
            ..Default::default()
        };
        let net = impairment("n1", &changes).unwrap().net;
        assert_eq!(net.name, "custom");
        assert_eq!(net.pulse, Net::N1.pulse);
        assert_eq!(net.livekit.one_way_ms, 60.0);
        assert_eq!(net.livekit.jitter_ms, 10.0);
        assert_eq!(net.livekit.jitter_shape, Jitter::NonReordering);
        assert_eq!(
            net.livekit.tail,
            Some(Tail {
                share: 0.02,
                mean_ms: TAIL_MEAN_MS,
                max_ms: TAIL_MAX_MS
            })
        );
        let both = impairment(
            "custom",
            &Changes {
                loss: Some(0.1),
                ..Default::default()
            },
        )
        .unwrap()
        .net;
        assert_eq!((both.pulse.loss, both.livekit.loss), (0.1, 0.1));
    }

    #[test]
    fn values_out_of_range_are_refused() {
        let refused = |changes: Changes| impairment("clean", &changes).unwrap_err();
        assert!(refused(Changes {
            loss: Some(1.0),
            ..Default::default()
        })
        .contains("--loss"));
        assert!(refused(Changes {
            reorder: Some(-0.1),
            ..Default::default()
        })
        .contains("--reorder"));
        assert!(refused(Changes {
            delay_ms: Some(f64::NAN),
            ..Default::default()
        })
        .contains("--delay"));
        assert!(refused(Changes {
            burst: Some(0.5),
            ..Default::default()
        })
        .contains("--burst"));
        // one send in ten passes, but runs of 2 pass at least one in three
        assert!(refused(Changes {
            loss: Some(0.9),
            burst: Some(2.0),
            ..Default::default()
        })
        .contains("--burst"));
        assert!(refused(Changes {
            jitter_shape: Some("gauss".into()),
            ..Default::default()
        })
        .contains("uniform, fifo or nr"));
        assert!(refused(Changes {
            path: Some("websocket".into()),
            ..Default::default()
        })
        .contains("both, pulse or livekit"));
        assert_eq!(jitter_shape("NR"), Ok(Jitter::NonReordering));
        assert_eq!(jitter_shape("uniform"), Ok(Jitter::Uniform));
        assert_eq!(jitter_shape("fifo"), Ok(Jitter::Fifo));
    }

    /// each rig condition with jitter has a twin of the same delays, loss, stall and reorder
    /// share whose jitter keeps the order at the same spread, within the delay it is cut at
    #[test]
    fn the_rigs_jittery_conditions_have_non_reordering_twins() {
        let none = Changes::default();
        for (base, profile, _) in NON_REORDERING {
            let base = impairment(base, &none).unwrap().net;
            let twin = impairment(profile, &none).unwrap().net;
            for (base, twin) in [(base.pulse, twin.pulse), (base.livekit, twin.livekit)] {
                assert!(base.jitter_ms > 0.0 && base.jitter_shape == Jitter::Uniform);
                assert_eq!(twin.jitter_shape, Jitter::NonReordering, "{profile}");
                // the same standard deviation as the uniform draw's
                let uniform_deviation = base.jitter_ms / 3f64.sqrt();
                assert!(
                    (twin.jitter_ms - uniform_deviation).abs() < 1e-9,
                    "{profile}"
                );
                assert_eq!(
                    LinkSpec {
                        jitter_ms: base.jitter_ms,
                        jitter_shape: Jitter::Uniform,
                        ..twin
                    },
                    base,
                    "{profile}"
                );
                assert!(
                    TRUNCATION_STD * twin.jitter_ms <= twin.one_way_ms,
                    "{profile}"
                );
            }
            assert_eq!(twin.observer_stall, base.observer_stall);
        }
        assert!(profiles().any(|(name, _)| name == "n2-nr"));
    }

    /// the sender's own Pulse hop takes the Pulse path's edits and none of LiveKit's, and the
    /// report shows it apart from the observer's
    #[test]
    fn the_senders_own_hop_takes_the_pulse_edits_and_is_reported() {
        let uplink = Impairment {
            label: "uplink".to_owned(),
            net: Net {
                sender_pulse: Some(LinkSpec::delay(150.0)),
                ..Net::N0
            },
        };
        let lose = |path: &str| Changes {
            loss: Some(0.1),
            path: Some(path.to_owned()),
            ..Changes::default()
        };
        let pulse = changed(&uplink, &lose("pulse")).unwrap().net;
        assert_eq!(
            pulse.sender_hop(),
            LinkSpec {
                loss: 0.1,
                ..LinkSpec::delay(150.0)
            }
        );
        let livekit = changed(&uplink, &lose("livekit")).unwrap().net;
        assert_eq!(livekit.sender_hop(), LinkSpec::delay(150.0));
        let reported = impairment_json(&uplink);
        assert_eq!(reported["senderPulse"]["oneWayMs"], 150.0);
        assert_eq!(reported["pulse"]["oneWayMs"], 5.0);
        assert!(impairment_json(&Impairment::default())["senderPulse"].is_null());
    }

    /// a non-reordering jitter cut below a zero delay is refused, on the path it is asked of
    #[test]
    fn a_non_reordering_jitter_past_a_third_of_the_delay_is_refused() {
        let nr = |delay_ms, jitter_ms, path: Option<&str>| {
            impairment(
                "custom",
                &Changes {
                    delay_ms: Some(delay_ms),
                    jitter_ms: Some(jitter_ms),
                    path: path.map(str::to_owned),
                    ..Default::default()
                },
            )
        };
        assert!(nr(60.0, 20.0, None).is_ok());
        let refused = nr(50.0, 20.0, None).unwrap_err();
        assert!(
            refused.contains("pulse path") && refused.contains("a third"),
            "{refused}"
        );
        assert!(nr(50.0, 20.0, Some("livekit"))
            .unwrap_err()
            .contains("livekit path"));
        // a uniform jitter can reach past it: the rig's conditions do
        assert!(impairment(
            "custom",
            &Changes {
                delay_ms: Some(10.0),
                jitter_ms: Some(20.0),
                jitter_shape: Some("uniform".into()),
                ..Default::default()
            }
        )
        .is_ok());
    }

    #[test]
    fn a_stall_starts_after_the_conditions_take_effect() {
        let net = from_now(&Net::N4, 10_000.0);
        assert_eq!(net.observer_stall, Some(Stall::once(12_000.0, 12_500.0)));
        assert_eq!(from_now(&Net::N1, 10_000.0), Net::N1);
        // a hold on the sender's hop too
        let none = Changes::default();
        let pause = impairment("pause-1.0", &none).unwrap().net;
        let net = from_now(&pause, 10_000.0);
        assert_eq!(
            net.sender_hop().stall,
            Some(Stall::hold(13_500.0, 14_500.0))
        );
    }

    /// a name no profile has is a case of the shared spec, its hops set on their own; a case the
    /// link model cannot run says why
    #[test]
    fn the_cases_of_the_spec_are_conditions_by_name() {
        let none = Changes::default();
        let net = impairment("mobile-4g-both", &none).unwrap().net;
        assert_eq!(net.name, "mobile-4g-both");
        assert_eq!((net.pulse.loss, net.pulse.burst_len), (0.04, 2.0));
        // the live tools leave LiveKit unimpaired
        assert_eq!(net.livekit, LinkSpec::delay(0.0));
        let net = impairment("bloat-up", &none).unwrap().net;
        assert_eq!(
            net.pulse,
            LinkSpec {
                webtransport: true,
                ..LinkSpec::delay(5.0)
            }
        );
        assert_eq!(net.sender_hop().one_way_ms, 250.0);
        assert_eq!(net.sender_hop().host, Some(HostPath::BROWSER));
        assert_eq!(net.observer_up, Some(LinkSpec::delay(0.0)));
        // a stall at random times, placed from the run's seed, and reported with its spreads
        let wifi = impairment("wifi-spike", &none).unwrap();
        let reported = impairment_json(&wifi);
        assert_eq!(reported["stall"], json!([0.0, 300.0]));
        assert_eq!(reported["stallStartSpreadMs"], 8000.0);
        assert_eq!(reported["stallSpreadMs"], 4000.0);
        assert_eq!(reported["observerUp"]["oneWayMs"], 0.0);
        assert_eq!(reported["pulse"]["pathMs"], 0.0);
        assert_eq!(reported["pulse"]["webtransport"], true);
        let net = from_now(&wifi.net, 10_000.0);
        assert_eq!(net.observer_stall.unwrap().at_ms, 10_000.0);
    }

    /// `--reference` plays a case over the path to that reference's server, under the case's own
    /// name; nothing else adds the path, and a condition that is no case has no reference
    #[test]
    fn a_reference_brings_its_path_to_a_case() {
        let on = |reference: &str| Changes {
            reference: Some(reference.to_owned()),
            ..Default::default()
        };
        for name in ["clean", "n3", "wifi-spike"] {
            let production = impairment(name, &on("production")).unwrap().net;
            assert_eq!(production.name, name);
            assert_eq!(production.pulse.path_ms, 64.0, "{name}");
            assert_eq!(production.observer_up, Some(LinkSpec::delay(64.0)));
            for net in [
                impairment(name, &on("local")).unwrap().net,
                impairment(name, &Changes::default()).unwrap().net,
            ] {
                assert_eq!(net.pulse.path_ms, 0.0, "{name}");
                assert_eq!(net.livekit.path_ms, 0.0, "{name}");
            }
        }
        // a delay changes the client's networks, not the path past them
        let slower = Changes {
            delay_ms: Some(50.0),
            ..on("production")
        };
        let slower = impairment("n3", &slower).unwrap();
        for hop in [slower.net.sender_hop(), slower.net.pulse] {
            assert_eq!((hop.one_way_ms, hop.delay_ms()), (50.0, 114.0));
        }
        let running = impairment("n3", &on("production")).unwrap();
        let delay = Changes {
            delay_ms: Some(50.0),
            ..Default::default()
        };
        assert_eq!(changed(&running, &delay).unwrap().net, slower.net);
        let reported = impairment_json(&slower);
        assert_eq!(reported["senderPulse"]["pathMs"], 64.0);
        assert_eq!(reported["pulse"]["pathMs"], 64.0);
        // how a case plays is chosen with its name, not on conditions that run
        for refused in [
            on("production"),
            on("nowhere"),
            Changes {
                hosts: Some(true),
                ..Default::default()
            },
            Changes {
                hosts: Some(false),
                ..Default::default()
            },
        ] {
            let error = changed(&running, &refused).unwrap_err();
            assert!(error.contains("name it"), "{error}");
        }
        let error = impairment("clean", &on("nowhere")).unwrap_err();
        assert!(error.contains("local, production"), "{error}");
        let error = impairment("n1-nr", &on("production")).unwrap_err();
        assert!(error.contains("a case of cases.json"), "{error}");
    }

    /// `--hosts` puts the live rig's sending browser under any conditions' sender's hop, and
    /// `--server-timer` the old server timer under the observer's, or takes them away
    #[test]
    fn hosts_go_on_and_off_by_name() {
        let on = Changes {
            hosts: Some(true),
            server_timer: Some(true),
            ..Default::default()
        };
        let net = impairment("clean", &on).unwrap().net;
        assert_eq!(net.name, "custom");
        // the case `clean` with the hosts on plays as the live tools play it
        let live = Net {
            observer_up: Some(LinkSpec::delay(0.0)),
            ..Net::CLEAN
        };
        assert_eq!(
            Net {
                name: Net::CLEAN.name,
                ..net
            },
            live.with_hosts(true).with_server_timer(true)
        );
        let browser = Changes {
            hosts: Some(true),
            ..Default::default()
        };
        let browser = impairment("clean", &browser).unwrap().net;
        assert_eq!(browser.pulse.host, None);
        assert_eq!(browser.sender_hop().host, Some(HostPath::BROWSER));
        assert!(browser.pulse.webtransport && browser.sender_hop().webtransport);
        // the rig's own cases played as the live tools play them send their resync requests up the
        // live rig's uplink, whatever their downlink, and leave LiveKit as the live tools leave it
        for name in ["n3", "j30-both"] {
            let rig = impairment(name, &Changes::default()).unwrap().net;
            assert_eq!(rig.observer_up, None, "{name}");
            let hosts = Changes {
                hosts: Some(true),
                ..Default::default()
            };
            let live = impairment(name, &hosts).unwrap().net;
            let case = crate::link_cases::find(name)
                .unwrap()
                .net_live(crate::link_cases::reference("local").unwrap())
                .unwrap();
            assert_eq!(
                live,
                Net {
                    name: "custom",
                    ..case
                },
                "{name}"
            );
            assert_eq!(live.observer_up, Some(LinkSpec::delay(0.0)), "{name}");
            assert_eq!(live.livekit.delay_ms(), 0.0, "{name}");
            assert_eq!(live.pulse.loss, rig.pulse.loss, "{name}");
        }
        let reported = impairment_json(&Impairment {
            label: "clean --hosts true".into(),
            net,
        });
        assert_eq!(reported["pulse"]["host"]["timerMs"], 15.625);
        assert_eq!(reported["senderPulse"]["host"]["jitterMs"], 1.6);
        let off = Changes {
            hosts: Some(false),
            ..Default::default()
        };
        let live = impairment("clean", &Changes::default()).unwrap().net;
        assert_eq!(live.pulse.host, None);
        let case = impairment("u150-up", &off).unwrap().net;
        assert_eq!(case.pulse.host, None);
        assert_eq!(case.sender_hop().host, None);
        assert!(!case.pulse.webtransport && !case.sender_hop().webtransport);
        assert_eq!(case.sender_hop().one_way_ms, 150.0);
        // off takes the hosts' timing away, not the live rig's clean uplink
        assert_eq!(case.observer_up, Some(LinkSpec::delay(0.0)));
    }
}
