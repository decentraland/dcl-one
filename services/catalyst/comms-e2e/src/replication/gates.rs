//! What a load must meet to count: a quiet machine before it, and two clients that drew at full
//! rate over one connection each while it ran.

use serde::Serialize;
use serde_json::Value;

use super::play::Held;
use crate::fault::WireBandwidth;

pub const PROCESSOR_MAX: f64 = 35.0;
pub const GRAPHICS_MAX: f64 = 20.0;
pub const FPS_MIN: f64 = 58.0;
/// The longest the observer may go without drawing the sender, past what the case stops.
pub const UNSEEN_MAX_MS: f64 = 1000.0;
/// The least a held direction key must move the sender, metres a second. A sender that the key did
/// not reach stands still; one that walks against a moving platform makes half a metre a second.
pub const HELD_MIN: f64 = 0.25;
/// Each stretch of the sender's way that [`followed`] judges, milliseconds; one begins every half
/// of it.
pub const FOLLOW_SPAN_MS: f64 = 2000.0;
/// How much later than the sender the observer may draw a stretch of its way, past what the case
/// itself delays and stops, milliseconds.
pub const FOLLOW_LAG_MS: f64 = 1000.0;
/// How much shorter the way the observer drew may be than the sender's own, as a share of it. On
/// live loads the drawn way was never shorter: playback smooths the sender's turns without cutting
/// its path.
pub const FOLLOW_SHORTFALL: f64 = 0.25;
/// The least way a stretch must have to be judged, metres: a sender that stands has none to follow.
pub const FOLLOW_MIN_M: f64 = 1.0;

/// How busy the machine is before a load, percent.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct Machine {
    pub processor: Option<f64>,
    pub graphics: Option<f64>,
}

impl Machine {
    pub fn refusals(&self) -> Vec<String> {
        let over = |what: &str, busy: Option<f64>, most: f64| {
            busy.filter(|busy| *busy > most)
                .map(|busy| format!("the {what} is {busy:.0} % busy, over {most:.0} %"))
        };
        [
            over("processor", self.processor, PROCESSOR_MAX),
            over("graphics card", self.graphics, GRAPHICS_MAX),
        ]
        .into_iter()
        .flatten()
        .collect()
    }

    /// What could not be read, and so was not checked.
    pub fn warnings(&self) -> Vec<String> {
        [
            (self.processor, "the processor's load is unknown here"),
            (
                self.graphics,
                "no nvidia-smi: the graphics card's load is not checked",
            ),
        ]
        .into_iter()
        .filter(|(busy, _)| busy.is_none())
        .map(|(_, warning)| warning.to_owned())
        .collect()
    }
}

/// The client flows a Pulse link saw begin in one part of a load. Each part has a connection of
/// its own, and a client that connects again within it opens another flow.
#[derive(Debug, Clone, Serialize)]
pub struct Flows {
    /// The case, or the start of the load.
    pub during: String,
    pub seen: u64,
    /// Whether the case stopped the traffic for so long that the client may have connected again.
    pub may_reconnect: bool,
}

/// What one client's recording and link say of the load.
#[derive(Debug, Clone, Serialize)]
pub struct Client {
    /// `sender` or `observer`.
    pub name: &'static str,
    pub frames: u64,
    /// Frames the client says it recorded, from the footer.
    pub recorded: Option<u64>,
    /// Frames per second outside idle samples and scripted slowdowns. At least a second must count.
    pub fps: Option<f64>,
    /// Whether a case slowed the client down.
    pub slowed: bool,
    /// Lines the recorder dropped because nobody drained them; absent, it wrote no footer.
    pub dropped: Option<u64>,
    pub flows: Vec<Flows>,
    /// Its Pulse traffic during each idle interval and script.
    pub wire: Vec<(String, WireBandwidth)>,
}

impl Client {
    pub fn refusals(&self) -> Vec<String> {
        let name = self.name;
        let mut refusals = Vec::new();
        match self.fps {
            Some(fps) if fps < FPS_MIN => refusals.push(format!(
                "the {name} drew {fps:.1} frames a second, under {FPS_MIN}"
            )),
            None if !self.slowed => {
                refusals.push(format!("the {name} drew less than a second of frames"));
            }
            _ => {}
        }
        match self.dropped {
            Some(0) => {}
            Some(lines) => refusals.push(format!("the {name}'s recorder dropped {lines} lines")),
            None => refusals.push(format!("the {name}'s recording has no footer")),
        }
        match self.recorded {
            Some(recorded) if recorded != self.frames => refusals.push(format!(
                "the {name} recorded {recorded} frames and {} arrived",
                self.frames
            )),
            None if self.dropped.is_some() => {
                refusals.push(format!("the {name}'s footer does not count its frames"));
            }
            _ => {}
        }
        for Flows {
            during,
            seen,
            may_reconnect,
        } in &self.flows
        {
            if *seen == 0 || (*seen > 1 && !may_reconnect) {
                refusals.push(format!(
                    "the {name}'s Pulse link saw {seen} client flows in {during}, not one"
                ));
            }
        }
        for (case, wire) in &self.wire {
            for (direction, packets) in [
                ("uplink", wire.uplink.packets),
                ("downlink", wire.downlink.packets),
            ] {
                if packets == 0 {
                    refusals.push(format!("the {name} had no {direction} packets in {case}"));
                }
            }
        }
        refusals
    }
}

/// Why a client's `/pulse_state` as a case ended refuses it.
pub fn session(name: &str, state: &Value) -> Option<String> {
    let state = &state["state"];
    (state != "authenticated").then(|| format!("the {name}'s Pulse session ended {state}"))
}

/// Why the longest the observer went without drawing the sender refuses a case that stops a hop
/// for `stopped_ms` at most.
pub fn drawn(unseen_ms: f64, stopped_ms: f64) -> Option<String> {
    (unseen_ms > stopped_ms + UNSEEN_MAX_MS).then(|| {
        let unseen = unseen_ms / 1000.0;
        format!("the observer did not draw the sender for {unseen:.1} s")
    })
}

/// Why the way the observer drew the sender refuses a case that ran from `from_ms` to `to_ms` and
/// itself makes the observer `late_ms` late: over a stretch of the sender's way, `went`, the player
/// the observer drew in that stretch and the lag after it, `drew`, went less. A drawn player that
/// stands while the sender walks changes no velocity, so it would otherwise count as smooth.
pub fn followed(
    from_ms: f64,
    to_ms: f64,
    late_ms: f64,
    went: impl Fn(f64, f64) -> f64,
    drew: impl Fn(f64, f64) -> f64,
) -> Option<String> {
    let mut short = Vec::new();
    let mut at = from_ms;
    while at + FOLLOW_SPAN_MS <= to_ms {
        let sent = went(at, at + FOLLOW_SPAN_MS);
        if sent >= FOLLOW_MIN_M {
            let seen = drew(at, at + FOLLOW_SPAN_MS + FOLLOW_LAG_MS + late_ms);
            if seen < sent * (1.0 - FOLLOW_SHORTFALL) {
                short.push((at, sent, seen));
            }
        }
        at += FOLLOW_SPAN_MS / 2.0;
    }
    let (first, sent, seen) = *short.first()?;
    Some(format!(
        "the observer drew the sender go {seen:.1} m while it went {sent:.1} m, {:.1} s into the case, in {} stretches of {:.0} s",
        (first - from_ms) / 1000.0,
        short.len(),
        FOLLOW_SPAN_MS / 1000.0
    ))
}

/// Why the metres the sender went while each direction key was held refuse a case: a key that
/// something else on the page took, or that never came, leaves it standing.
pub fn keys_moved(held: &[Held], travelled: impl Fn(&Held) -> f64) -> Option<String> {
    let seconds = |held: &Held| (held.to - held.from) / 1000.0;
    let mut still = held
        .iter()
        .filter(|held| travelled(held) < HELD_MIN * seconds(held));
    let first = still.next()?;
    Some(format!(
        "{} of {} direction keys did not move the sender, first {} held for {:.1} s",
        still.count() + 1,
        held.len(),
        first.code,
        seconds(first)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fault::WireRate;

    #[test]
    fn a_busy_machine_is_refused_and_an_unread_one_is_a_warning() {
        let quiet = Machine {
            processor: Some(35.0),
            graphics: Some(20.0),
        };
        assert!(quiet.refusals().is_empty() && quiet.warnings().is_empty());
        let busy = Machine {
            processor: Some(36.0),
            graphics: Some(21.0),
        };
        let refusals = busy.refusals().join("; ");
        assert_eq!(busy.refusals().len(), 2, "{refusals}");
        assert!(refusals.contains("processor") && refusals.contains("graphics card"));
        let unread = Machine {
            processor: None,
            graphics: None,
        };
        assert!(unread.refusals().is_empty());
        assert_eq!(unread.warnings().len(), 2);
    }

    fn wire(up: u64, down: u64) -> WireBandwidth {
        let rate = |packets| WireRate {
            packets,
            udp_payload_bytes: 32,
            ip_bytes: 60,
            kbit_s: 0.5,
        };
        WireBandwidth {
            duration_seconds: 1.0,
            uplink: rate(up),
            downlink: rate(down),
        }
    }

    fn flows(during: &str, seen: u64, may_reconnect: bool) -> Flows {
        Flows {
            during: during.to_owned(),
            seen,
            may_reconnect,
        }
    }

    fn good() -> Client {
        Client {
            name: "observer",
            frames: 600,
            recorded: Some(600),
            fps: Some(59.9),
            slowed: false,
            dropped: Some(0),
            flows: vec![flows("the start", 1, false), flows("clean", 1, false)],
            wire: vec![("clean".into(), wire(1, 1))],
        }
    }

    #[test]
    fn each_reason_refuses_a_load_on_its_own() {
        assert!(good().refusals().is_empty());
        let reason = |client: Client| {
            let refusals = client.refusals();
            assert_eq!(refusals.len(), 1, "{refusals:?}");
            refusals[0].clone()
        };
        assert!(
            reason(Client {
                fps: Some(57.9),
                ..good()
            })
            .contains("57.9 frames")
        );
        assert!(
            reason(Client {
                fps: None,
                ..good()
            })
            .contains("less than a second")
        );
        assert!(
            reason(Client {
                recorded: Some(720),
                ..good()
            })
            .contains("720 frames and 600 arrived")
        );
        assert!(
            reason(Client {
                recorded: None,
                ..good()
            })
            .contains("does not count its frames")
        );
        assert!(
            reason(Client {
                dropped: Some(3),
                ..good()
            })
            .contains("dropped 3")
        );
        assert!(
            reason(Client {
                dropped: None,
                recorded: None,
                ..good()
            })
            .contains("no footer")
        );
        for seen in [0, 2] {
            let client = Client {
                flows: vec![flows("n3", seen, false)],
                ..good()
            };
            assert!(reason(client).contains(&format!("{seen} client flows in n3")));
        }
        for (up, down, direction) in [(0, 1, "uplink"), (1, 0, "downlink")] {
            let silent = Client {
                wire: vec![("n3".into(), wire(up, down))],
                ..good()
            };
            assert!(reason(silent).contains(&format!("no {direction} packets in n3")));
        }
    }

    #[test]
    fn a_client_slowed_all_along_is_not_judged_by_its_rate() {
        let slowed = Client {
            fps: None,
            slowed: true,
            ..good()
        };
        assert!(slowed.refusals().is_empty());
    }

    #[test]
    fn a_case_is_refused_when_a_session_did_not_last() {
        let state = |state| serde_json::json!({ "state": state, "resyncs": 0 });
        assert_eq!(session("sender", &state("authenticated")), None);
        let refused = session("sender", &state("terminal disconnect")).unwrap();
        assert!(refused.contains("terminal disconnect"), "{refused}");
        assert!(session("observer", &serde_json::json!({})).is_some());
    }

    #[test]
    fn a_case_is_refused_when_the_observer_lost_the_sender_for_longer_than_its_stop() {
        assert_eq!(drawn(110.0, 0.0), None);
        assert!(drawn(1500.0, 0.0).unwrap().contains("1.5 s"));
        assert_eq!(drawn(2900.0, 2000.0), None);
        assert!(drawn(3100.0, 2000.0).is_some());
    }

    #[test]
    fn a_reconnect_is_accepted_only_in_a_case_that_stops_the_traffic() {
        let with = |flows| Client { flows, ..good() }.refusals().len();
        assert_eq!(with(vec![flows("pause", 2, true)]), 0);
        assert_eq!(with(vec![flows("pause", 0, true)]), 1);
        assert_eq!(
            with(vec![flows("pause", 2, true), flows("clean", 2, false)]),
            1
        );
    }
}
