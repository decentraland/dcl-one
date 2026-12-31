//! The network conditions of the self replica's loopback: the cases of the shared spec by name
//! ([`crate::link_cases`]), non-reordering twins of some, and any of their parameters changed.

use bevy::prelude::*;
use comms::link_sim::{HostPath, Jitter, LinkSpec, Net, Stall, Tail, TRUNCATION_STD};
use serde_json::json;

use crate::link_cases::{find, net};

/// Clean, with the non-reordering jitter for its parameters to change.
const CUSTOM: Net = Net::both(
    "custom",
    LinkSpec {
        jitter_shape: Jitter::NonReordering,
        ..LinkSpec::delay(0.0)
    },
);

/// The cases of the rig with a uniform jitter, each with the name of its twin with RFC 8868's
/// non-reordering jitter of the same spread (a uniform draw within ±J has a standard deviation of
/// J/√3). The uniform jitter's independent draws reorder sends, which the sequenced Pulse channel
/// then drops as stale: a loss the conditions do not name. In a twin no send overtakes another but
/// the reorder share a case names itself (`n2`'s).
const NON_REORDERING: [(&str, &str); 4] = [
    ("n1", "n1-nr"),
    ("n2", "n2-nr"),
    ("n4", "n4-nr"),
    ("n6", "n6-nr"),
];

/// The value of the debug panel's select of conditions when no preset names them: `/net_impair
/// current`, which the select names Custom and which keeps the conditions as they are.
pub(super) const CURRENT: &str = "current";

/// The options of the debug panel's select of conditions: what each shows and the conditions it
/// sets.
pub(super) const PRESETS: &[(&str, &str)] = &[
    ("Custom: the numbers below", CURRENT),
    ("Clean", "clean"),
    ("N0: 5 ms", "n0"),
    ("N1: 40 ± 10 ms", "n1"),
    ("N1, non-reordering", "n1-nr"),
    ("N2: poor Wi-Fi", "n2"),
    ("N2, non-reordering", "n2-nr"),
    ("N3: 10% loss", "n3"),
    ("N4: 500 ms stall", "n4"),
    ("N4, non-reordering", "n4-nr"),
    ("Long path: 115 ± 10 ms", "long-path"),
    ("N6: 150 ± 30 ms", "n6"),
    ("N6, non-reordering", "n6-nr"),
    ("N7: bufferbloat, 250 ± 150 ms with a delay tail", "n7"),
    ("N8: congested Wi-Fi, 20% loss in bursts", "n8"),
    ("N9: mobile handover, 2 s out every 10 s", "n9"),
    ("N10: N7, N8 and N9 at once, from a weak sender", "n10"),
    (
        "Weak sender: 10-20 sends a second, N1 network",
        "weak-sender",
    ),
];

/// `spec` with its uniform jitter turned into a non-reordering one of the same spread.
fn non_reordering(spec: LinkSpec) -> LinkSpec {
    LinkSpec {
        jitter_shape: Jitter::NonReordering,
        jitter_ms: spec.jitter_ms / 3f64.sqrt(),
        ..spec
    }
}

/// The conditions named `name`: a case of the shared spec, a twin of [`NON_REORDERING`] or
/// `custom`.
fn named(name: &str) -> Result<Net, String> {
    if name == CUSTOM.name {
        return Ok(CUSTOM);
    }
    let twin_of = NON_REORDERING.into_iter().find(|(_, twin)| *twin == name);
    if let Some((base, twin)) = twin_of {
        let net = net(base);
        return Ok(Net {
            name: twin,
            pulse: non_reordering(net.pulse),
            sender_pulse: net.sender_pulse.map(non_reordering),
            ..net
        });
    }
    find(name)
        .ok_or_else(|| {
            let twins = NON_REORDERING.map(|(_, twin)| twin).join(", ");
            format!("profile `{name}`: use a case of cases.json, {twins}, custom or current")
        })?
        .net()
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
            net: named("clean").expect("`clean` is a case the model runs"),
        }
    }
}

/// The parameters `/net_impair` changes, each on both hops.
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
    /// The live rig's sending browser under the sender's hop and its WebTransport connection under
    /// both, on or off ([`Net::with_hosts`]).
    pub(super) hosts: Option<bool>,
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

/// The conditions `profile` names ([`named`]) with `changes` made to them, checked. With the hosts
/// on, a case of the shared spec, the rig's own among them, plays as the live tools play it
/// ([`crate::link_cases::Case::net_live`]); with a reference it does too, over the path to its server.
pub(super) fn impairment(profile: &str, changes: &Changes) -> Result<Impairment, String> {
    let label = profile.to_ascii_lowercase();
    let live = changes.hosts == Some(true) || changes.reference.is_some();
    let reference = changes.reference.as_deref().unwrap_or("local");
    let reference = crate::link_cases::reference(&reference.to_ascii_lowercase())?;
    let net = match find(&label) {
        Some(case) if live => case.net_live(reference)?,
        None if changes.reference.is_some() => {
            return Err(format!(
                "profile `{profile}` with --reference: use a case of cases.json"
            ))
        }
        _ => named(&label)?,
    };
    Ok(Impairment {
        label,
        net: changed_net(net, changes)?,
    })
}

/// The `current` conditions with `changes` made to them, checked: what the debug panel's numbers
/// set one at a time. The label keeps what set them, each option given once, at its last value.
/// The hosts and the reference choose how a case plays, the ways up with it, so they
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
    change(&mut net.pulse);
    if let Some(sender) = net.sender_pulse.as_mut() {
        change(sender);
    }
    if let Some(on) = changes.hosts {
        net = net.with_hosts(on);
    }
    for (path, spec) in [("observer's", &net.pulse), ("sender's", &net.sender_hop())] {
        check_non_reordering(path, spec)?;
        if spec.loss > spec.most_loss() {
            return Err(format!(
                "the {path} hop loses at most a share of {:.3} in runs of --burst {}: give less \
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
fn check_non_reordering(hop: &str, spec: &LinkSpec) -> Result<(), String> {
    let reach = TRUNCATION_STD * spec.jitter_ms;
    if spec.jitter_shape == Jitter::NonReordering && reach > spec.one_way_ms {
        return Err(format!(
            "the {hop} hop's nr jitter of {} ms reaches {reach} ms either way, past its delay of \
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
        })),
        "webtransport": spec.webtransport,
    })
}

/// A share as a percentage, to four places: a share set from a percentage reads back as it.
fn percent(share: f64) -> f64 {
    (share * 1e6).round() / 1e4
}

/// What the debug panel's select of conditions shows for `impairment`: the preset that set them
/// while nothing changed them since, else [`CURRENT`].
fn preset(impairment: &Impairment) -> &str {
    let label = impairment.label.as_str();
    if PRESETS.iter().any(|(_, value)| *value == label) {
        label
    } else {
        CURRENT
    }
}

/// The conditions as `/net_impair` and the recording report them: `profile` (the profile and the
/// options that set them), `preset` ([`preset`]), `name` (the conditions', `custom`
/// once an option changed them). `pulse` is the observer's hop, `senderPulse` the sender's when the
/// conditions set it apart (else null) and `observerUp` the observer's way up for its resync requests
/// when it is its own (else null). `stall` is the observer's stall in milliseconds after the
/// conditions took effect, `stallEveryMs` how often it comes back and `senderFps` a weak sender's
/// frame rates.
pub(super) fn impairment_json(impairment: &Impairment) -> serde_json::Value {
    let net = &impairment.net;
    json!({
        "profile": impairment.label,
        "preset": preset(impairment),
        "name": net.name,
        "pulse": spec_json(&net.pulse),
        "senderPulse": net.sender_pulse.as_ref().map(spec_json),
        "observerUp": net.observer_up.as_ref().map(spec_json),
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

    /// a profile is a case of the shared spec, a twin or `custom`, in any letter case; a case the
    /// link model cannot run says why, and an unknown name what there is
    #[test]
    fn profiles_are_the_cases_of_the_spec_by_name() {
        let none = Changes::default();
        assert_eq!(impairment("N1", &none).unwrap().net, net("n1"));
        assert_eq!(Impairment::default(), impairment("clean", &none).unwrap());
        let custom = impairment("custom", &none).unwrap().net;
        assert_eq!(custom.pulse.jitter_shape, Jitter::NonReordering);
        assert!(impairment("n99", &none).unwrap_err().contains("n6-nr"));
    }

    /// a repeating stall and a weak sender's frame rates are reported, and the outage repeats from
    /// when the conditions take effect
    #[test]
    fn the_worst_network_reports_its_outages_and_its_sender() {
        let n10 = impairment("n10", &Changes::default()).unwrap();
        let reported = impairment_json(&n10);
        assert_eq!(reported["name"], "n10");
        assert_eq!(reported["stallEveryMs"], 10_000.0);
        assert_eq!(reported["senderFps"], json!([10.0, 20.0]));
        let n9 = from_now(&net("n9"), 5000.0);
        assert_eq!(
            n9.observer_stall,
            Some(Stall::every(7000.0, 9000.0, 10_000.0))
        );
    }

    #[test]
    fn changes_apply_to_what_they_name_and_rename_the_conditions() {
        let changes = Changes {
            delay_ms: Some(60.0),
            jitter_shape: Some("nr".into()),
            tail: Some(0.02),
            ..Default::default()
        };
        let changed = impairment("n1", &changes).unwrap().net;
        assert_eq!(
            changed,
            Net::both(
                "custom",
                LinkSpec {
                    jitter_ms: 10.0,
                    jitter_shape: Jitter::NonReordering,
                    tail: Some(Tail {
                        share: 0.02,
                        mean_ms: TAIL_MEAN_MS,
                        max_ms: TAIL_MAX_MS
                    }),
                    ..LinkSpec::delay(60.0)
                }
            )
        );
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
        assert_eq!(jitter_shape("NR"), Ok(Jitter::NonReordering));
        assert_eq!(jitter_shape("uniform"), Ok(Jitter::Uniform));
        assert_eq!(jitter_shape("fifo"), Ok(Jitter::Fifo));
    }

    /// each twin has its case's delays, loss, stall and reorder share, and a jitter that keeps the
    /// order at the same spread, within the delay it is cut at
    #[test]
    fn the_non_reordering_twins_differ_from_their_cases_in_the_jitter_alone() {
        for (base, name) in NON_REORDERING {
            let base = net(base);
            let twin = impairment(name, &Changes::default()).unwrap().net;
            assert!(base.pulse.jitter_ms > 0.0 && base.pulse.jitter_shape == Jitter::Uniform);
            assert_eq!(twin.pulse.jitter_shape, Jitter::NonReordering, "{name}");
            // the same standard deviation as the uniform draw's
            let uniform_deviation = base.pulse.jitter_ms / 3f64.sqrt();
            assert!(
                (twin.pulse.jitter_ms - uniform_deviation).abs() < 1e-9,
                "{name}"
            );
            assert!(
                TRUNCATION_STD * twin.pulse.jitter_ms <= twin.pulse.one_way_ms,
                "{name}"
            );
            assert_eq!(
                Net {
                    name: base.name,
                    pulse: LinkSpec {
                        jitter_ms: base.pulse.jitter_ms,
                        jitter_shape: Jitter::Uniform,
                        ..twin.pulse
                    },
                    ..twin
                },
                base,
                "{name}"
            );
        }
    }

    /// a change applies to the sender's own hop too, and the report shows it apart from the
    /// observer's
    #[test]
    fn the_senders_own_hop_takes_the_changes_and_is_reported() {
        let uplink = impairment("u150-up", &Changes::default()).unwrap();
        let lose = Changes {
            loss: Some(0.1),
            ..Changes::default()
        };
        let lossy = changed(&uplink, &lose).unwrap().net;
        assert_eq!((lossy.sender_hop().loss, lossy.pulse.loss), (0.1, 0.1));
        assert_eq!(lossy.sender_hop().one_way_ms, 150.0);
        let reported = impairment_json(&uplink);
        assert_eq!(reported["senderPulse"]["oneWayMs"], 150.0);
        assert_eq!(reported["pulse"]["oneWayMs"], 0.0);
        let n0 = impairment("n0", &Changes::default()).unwrap();
        assert!(impairment_json(&n0)["senderPulse"].is_null());
    }

    /// a non-reordering jitter cut below a zero delay is refused
    #[test]
    fn a_non_reordering_jitter_past_a_third_of_the_delay_is_refused() {
        let jittery = |delay_ms, jitter_ms, shape: Option<&str>| {
            impairment(
                "custom",
                &Changes {
                    delay_ms: Some(delay_ms),
                    jitter_ms: Some(jitter_ms),
                    jitter_shape: shape.map(str::to_owned),
                    ..Default::default()
                },
            )
        };
        assert!(jittery(60.0, 20.0, None).is_ok());
        let refused = jittery(50.0, 20.0, None).unwrap_err();
        assert!(
            refused.contains("observer's hop") && refused.contains("a third"),
            "{refused}"
        );
        // a uniform jitter can reach past it: the rig's conditions do
        assert!(jittery(10.0, 20.0, Some("uniform")).is_ok());
    }

    #[test]
    fn a_stall_starts_after_the_conditions_take_effect() {
        let n4 = from_now(&net("n4"), 10_000.0);
        assert_eq!(n4.observer_stall, Some(Stall::once(12_000.0, 12_500.0)));
        assert_eq!(from_now(&net("n1"), 10_000.0), net("n1"));
        // a hold on the sender's hop too
        let pause = from_now(&net("pause-1.0"), 10_000.0);
        assert_eq!(
            pause.sender_hop().stall,
            Some(Stall::hold(13_500.0, 14_500.0))
        );
    }

    /// a case of the shared spec sets its hops on their own, with the live rig's hosts under those
    /// the live tools play
    #[test]
    fn the_cases_of_the_spec_are_conditions_by_name() {
        let none = Changes::default();
        let net = impairment("mobile-4g-both", &none).unwrap().net;
        assert_eq!(net.name, "mobile-4g-both");
        assert_eq!((net.pulse.loss, net.pulse.burst_len), (0.04, 2.0));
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
        let path = crate::link_cases::reference("production").unwrap().path_ms;
        for name in ["clean", "n3", "wifi-spike"] {
            let production = impairment(name, &on("production")).unwrap().net;
            assert_eq!(production.name, name);
            assert_eq!(production.pulse.path_ms, path, "{name}");
            assert_eq!(production.observer_up, Some(LinkSpec::delay(path)));
            for net in [
                impairment(name, &on("local")).unwrap().net,
                impairment(name, &Changes::default()).unwrap().net,
            ] {
                assert_eq!(net.pulse.path_ms, 0.0, "{name}");
            }
        }
        // a delay changes the client's networks, not the path past them
        let slower = Changes {
            delay_ms: Some(50.0),
            ..on("production")
        };
        let slower = impairment("n3", &slower).unwrap();
        for hop in [slower.net.sender_hop(), slower.net.pulse] {
            assert_eq!((hop.one_way_ms, hop.delay_ms()), (50.0, 50.0 + path));
        }
        let running = impairment("n3", &on("production")).unwrap();
        let delay = Changes {
            delay_ms: Some(50.0),
            ..Default::default()
        };
        assert_eq!(changed(&running, &delay).unwrap().net, slower.net);
        let reported = impairment_json(&slower);
        assert_eq!(reported["senderPulse"]["pathMs"], path);
        assert_eq!(reported["pulse"]["pathMs"], path);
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

    /// `--hosts` puts the live rig's sending browser under any conditions' sender's hop, or takes it
    /// away
    #[test]
    fn hosts_go_on_and_off_by_name() {
        let on = Changes {
            hosts: Some(true),
            ..Default::default()
        };
        let changed = impairment("n0", &on).unwrap().net;
        assert_eq!(changed.name, "custom");
        assert_eq!(
            Net {
                name: "n0",
                ..changed
            },
            net("n0").with_hosts(true)
        );
        assert_eq!(changed.pulse.host, None);
        assert_eq!(changed.sender_hop().host, Some(HostPath::BROWSER));
        assert!(changed.pulse.webtransport && changed.sender_hop().webtransport);
        // the rig's own cases played as the live tools play them send their resync requests up the
        // live rig's uplink, whatever their downlink
        for name in ["n3", "j30-both"] {
            let rig = impairment(name, &Changes::default()).unwrap().net;
            assert_eq!(rig.observer_up, None, "{name}");
            let live = impairment(name, &on).unwrap().net;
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
            assert_eq!(live.pulse.loss, rig.pulse.loss, "{name}");
        }
        let reported = impairment_json(&Impairment {
            label: "n0 --hosts on".into(),
            net: changed,
        });
        assert!(reported["pulse"]["host"].is_null());
        assert_eq!(reported["senderPulse"]["host"]["jitterMs"], 1.6);
        let off = Changes {
            hosts: Some(false),
            ..Default::default()
        };
        let case = impairment("u150-up", &off).unwrap().net;
        assert_eq!(case.pulse.host, None);
        assert_eq!(case.sender_hop().host, None);
        assert!(!case.pulse.webtransport && !case.sender_hop().webtransport);
        assert_eq!(case.sender_hop().one_way_ms, 150.0);
        // off takes the hosts' timing away, not the live rig's clean uplink
        assert_eq!(case.observer_up, Some(LinkSpec::delay(0.0)));
    }
}
