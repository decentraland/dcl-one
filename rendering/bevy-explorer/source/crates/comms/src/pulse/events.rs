//! What happens to the Pulse connection and its peers, as log lines: each event is one line of JSON
//! under [`TARGET`], `{"kind": …, its fields, "wallet": …}`, so whatever keeps the client's log
//! keeps the events too.
//!
//! The connection's own events are logged at `info` or `warn`, in place of a text line. What each
//! peer goes through is detail, logged at `debug`: the log filter switches it on, and while it is
//! off nothing is built for it.

use std::ops::Deref;

use alloy_core::primitives::Address;
use bevy::log::{debug, info, tracing::enabled, warn, Level};
use common::{
    scrub::credentials,
    text::{capped, unbroken},
};
use serde::Serialize;

/// The target every event is logged under, for the log filter and for whoever reads the lines.
pub(super) const TARGET: &str = "comms::pulse::events";

/// The most characters an event keeps of text it did not word.
const MAX_TEXT_CHARS: usize = 256;

/// Text of an event or of a peer's entry that a peer, a server or a library worded. It comes at any
/// length, and a line cut short is no JSON, so it is [`capped`]; and with anything in it, so its
/// [`credentials`] are replaced first: not every reader of the log does that.
///
/// The log's own reader does, over the whole line, where a credential's value runs from the quote
/// after its name to the next. So the text holds no quote or backslash, and does not end like a name
/// whose value the line's own quote would open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub(crate) struct EventText(String);

impl From<&str> for EventText {
    fn from(text: &str) -> Self {
        let text = capped(&credentials(text), MAX_TEXT_CHARS, |c| match c {
            '"' => '\'',
            '\\' => '/',
            c => unbroken(c),
        });
        let opens_a_value = |c: char| c.is_whitespace() || matches!(c, ':' | '=');
        Self(text.trim_end_matches(opens_a_value).to_owned())
    }
}

impl Deref for EventText {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

impl From<String> for EventText {
    fn from(text: String) -> Self {
        text.as_str().into()
    }
}

/// What happened. Carries only the fields listed here: nothing that could hold a secret. They stand
/// beside the line's `kind` and `wallet`, so none may take one of those names.
#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum EventKind {
    /// A Pulse session was created; `transport` is `"enet"` or `"webtransport"`.
    PulseSessionCreated {
        host: EventText,
        port: u16,
        transport: &'static str,
    },
    PulseStateChanged {
        from: &'static str,
        to: &'static str,
    },
    PulseDisconnected {
        code: u32,
        reason: EventText,
        accepted: bool,
    },
    PulseDriverFailed {
        error: EventText,
    },
    /// The driver took the handshake; `role` is `"player"` or `"listener"`, and `area` what a
    /// listener asked to hear.
    PulseHandshakeSent {
        bytes: usize,
        role: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        area: Option<EventText>,
    },
    PulseHandshakeAnswered {
        success: bool,
        error: Option<EventText>,
        features: u32,
    },
    PulseHandshakeTimedOut,
    PulseHandshakeNotBuilt {
        error: EventText,
    },
    PulseReconnectScheduled {
        wait_secs: f64,
    },
    /// Parked `until` the `"realm change"` that revives a player's session, or a `"restart"`.
    PulseStopped {
        until: &'static str,
    },
    PulseSessionTakenOver,
    PulseGrantRefused,
    PulseConnectionToggled {
        enabled: bool,
    },
    /// The server was told the player's realm: `by` a `"handshake"` or a `"teleport"`, once the
    /// message went to the driver.
    PulseRealmAnnounced {
        realm: EventText,
        by: &'static str,
    },
    /// A server budget was overrun; `budget` is `"input"` or `"discrete"`.
    PulseServerBudgetOverrun {
        budget: &'static str,
        overruns: u64,
    },
    PulsePeersHeldForRenewal {
        count: usize,
    },
    PeerJoined {
        subject_id: u32,
        realm: EventText,
        parcel: [i32; 2],
        profile_version: i32,
    },
    PeerLeft {
        subject_id: u32,
    },
    PeerTeleported {
        subject_id: u32,
        realm: EventText,
    },
    SequenceGap {
        subject_id: u32,
        held_seq: u32,
        baseline_seq: u32,
        new_seq: u32,
    },
    /// The driver took a resync request. `attempt` counts those it did not take too.
    ResyncRequested {
        subject_id: u32,
        known_seq: u32,
        attempt: u32,
    },
    /// The state held moved on while a resync was out: with the server's answer, a delta or a
    /// `full` state, or with a late datagram that came before it. When a gap remains, a new
    /// `ResyncRequested` follows.
    ResyncAnswered {
        subject_id: u32,
        sequence: u32,
        waited_ms: u64,
        full: bool,
    },
    /// A peer gone silent was asked for. Its wait ends with no `ProbeAnswered` when a state from
    /// the regular stream comes first, so a probe without one does not show a silent server.
    ProbeSent {
        subject_id: u32,
        known_seq: u32,
    },
    ProbeAnswered {
        subject_id: u32,
        sequence: u32,
        waited_ms: u64,
    },
    EmoteStarted {
        subject_id: u32,
        urn: EventText,
    },
    EmoteStopped {
        subject_id: u32,
        completed: bool,
    },
    ProfileVersionAnnounced {
        subject_id: u32,
        version: i32,
    },
    UndecodableMessage {
        error: EventText,
    },
    /// The player stands outside the parcel grid, so the teleport to where they stand waits for
    /// their return. A realm the server was not told of yet is still announced at once, from the
    /// grid's nearest edge.
    PulseTeleportOwed {
        realm: EventText,
    },
    UplinkStalled {
        unacknowledged: usize,
        round_trip_ms: u64,
    },
    UplinkResumed {
        stalled_ms: u64,
    },
    UplinkHeld {
        teleport: bool,
        emote: bool,
        input: bool,
    },
    /// No input is held any more, or the connection ended: how many were since this was last
    /// recorded, and for how long in all, as the driver measured.
    UplinkInputHeld {
        holds: u64,
        held_ms: u64,
    },
}

impl EventKind {
    /// The level the event is logged at: `debug` for detail.
    fn level(&self) -> Level {
        use EventKind::*;
        match self {
            PulseDisconnected { .. }
            | PulseDriverFailed { .. }
            | PulseHandshakeAnswered { success: false, .. }
            | PulseHandshakeTimedOut
            | PulseHandshakeNotBuilt { .. }
            | PulseStopped { .. }
            | PulseSessionTakenOver
            | PulseServerBudgetOverrun { .. }
            | UndecodableMessage { .. } => Level::WARN,
            PulseSessionCreated { .. }
            | PulseStateChanged { .. }
            | PulseHandshakeSent { .. }
            | PulseHandshakeAnswered { success: true, .. }
            | PulseReconnectScheduled { .. }
            | PulseGrantRefused
            | PulseConnectionToggled { .. }
            | PulseRealmAnnounced { .. }
            | PulsePeersHeldForRenewal { .. } => Level::INFO,
            PeerJoined { .. }
            | PeerLeft { .. }
            | PeerTeleported { .. }
            | SequenceGap { .. }
            | ResyncRequested { .. }
            | ResyncAnswered { .. }
            | ProbeSent { .. }
            | ProbeAnswered { .. }
            | EmoteStarted { .. }
            | EmoteStopped { .. }
            | ProfileVersionAnnounced { .. }
            | PulseTeleportOwed { .. }
            | UplinkStalled { .. }
            | UplinkResumed { .. }
            | UplinkHeld { .. }
            | UplinkInputHeld { .. } => Level::DEBUG,
        }
    }
}

/// An event as its line's text.
#[derive(Serialize)]
struct Line {
    #[serde(flatten)]
    kind: EventKind,
    /// The peer it is about, if it is about one: lowercase `0x` hex, as every console reply writes
    /// wallets.
    #[serde(skip_serializing_if = "Option::is_none")]
    wallet: Option<Address>,
}

/// Logs what happened, about `wallet` if it is about one peer. Detail goes through [`log_detail`].
pub(super) fn log(wallet: Option<Address>, kind: EventKind) {
    let level = kind.level();
    let line = match serde_json::to_string(&Line { kind, wallet }) {
        Ok(line) => line,
        Err(error) => return warn!("pulse: an event does not serialize: {error}"),
    };
    match level {
        Level::WARN => warn!(target: TARGET, "{line}"),
        Level::INFO => info!(target: TARGET, "{line}"),
        _ => debug!(target: TARGET, "{line}"),
    }
}

/// Whether the log filter lets detail through.
pub(super) fn detail_on() -> bool {
    enabled!(target: TARGET, Level::DEBUG)
}

/// Logs the detail event `kind` builds, which it does only while detail is on.
pub(super) fn log_detail(wallet: Option<Address>, kind: impl FnOnce() -> EventKind) {
    if detail_on() {
        log(wallet, kind());
    }
}

/// The events logged on one thread, for tests.
#[cfg(test)]
pub(super) mod capture {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    };

    use bevy::log::{
        tracing::{
            subscriber::{set_default, DefaultGuard, Interest},
            Event, Metadata, Subscriber,
        },
        tracing_subscriber::{
            layer::{Context, SubscriberExt},
            registry, Layer,
        },
    };
    use common::log_fields::Fields;
    use serde_json::Value;

    use super::*;

    #[derive(Clone, Default)]
    struct Lines {
        detail: Arc<AtomicBool>,
        kept: Arc<Mutex<Vec<(Level, String)>>>,
    }

    impl<S: Subscriber> Layer<S> for Lines {
        /// Asked at every event: detail goes on and off, and each test's thread has its own log.
        fn register_callsite(&self, _: &'static Metadata<'static>) -> Interest {
            Interest::sometimes()
        }

        fn enabled(&self, metadata: &Metadata<'_>, _: Context<'_, S>) -> bool {
            metadata.target() == TARGET
                && (*metadata.level() <= Level::INFO || self.detail.load(Ordering::Relaxed))
        }

        fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
            let mut fields = Fields::default();
            event.record(&mut fields);
            let line = (*event.metadata().level(), fields.message());
            self.kept.lock().unwrap().push(line);
        }
    }

    /// The events logged on this thread since it was made.
    pub(in crate::pulse) struct EventLog {
        lines: Lines,
        _guard: DefaultGuard,
    }

    impl EventLog {
        /// Detail is off, as it is by default.
        pub(in crate::pulse) fn new() -> Self {
            let lines = Lines::default();
            let guard = set_default(registry().with(lines.clone()));
            Self {
                lines,
                _guard: guard,
            }
        }

        pub(in crate::pulse) fn with_detail() -> Self {
            let log = Self::new();
            log.set_detail(true);
            log
        }

        pub(in crate::pulse) fn set_detail(&self, on: bool) {
            self.lines.detail.store(on, Ordering::Relaxed);
        }

        /// Every line so far, with its level, as a reader parses it.
        pub(in crate::pulse) fn lines(&self) -> Vec<(Level, Value)> {
            let kept = self.lines.kept.lock().unwrap();
            kept.iter()
                .map(|(level, line)| (*level, serde_json::from_str(line).unwrap()))
                .collect()
        }

        pub(in crate::pulse) fn events(&self) -> Vec<Value> {
            self.lines().into_iter().map(|(_, event)| event).collect()
        }

        /// The events so far, which are then forgotten.
        pub(in crate::pulse) fn take(&self) -> Vec<Value> {
            let events = self.events();
            self.lines.kept.lock().unwrap().clear();
            events
        }
    }

    /// The detail events `kinds`, each about its wallet, as [`EventLog`] gives them.
    pub(in crate::pulse) fn logged<const N: usize>(kinds: [(Address, EventKind); N]) -> Vec<Value> {
        kinds
            .into_iter()
            .map(|(wallet, kind)| {
                assert_eq!(kind.level(), Level::DEBUG);
                let wallet = Some(wallet);
                serde_json::to_value(Line { kind, wallet }).unwrap()
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use bevy::log::{
        tracing::subscriber::with_default,
        tracing_subscriber::{layer::SubscriberExt, registry},
    };
    use console::log_ring::{self, LogQuery, LogRingLayer};
    use serde_json::Value;

    use super::{capture::EventLog, *};

    /// One instance of every kind, with the tag it serializes under. `worded` is the text of every
    /// field an event does not word itself.
    fn every_kind(worded: &str) -> Vec<(EventKind, &'static str)> {
        use EventKind::*;
        let text = || worded.to_owned();
        vec![
            (
                PulseSessionCreated {
                    host: text().into(),
                    port: 1,
                    transport: "enet",
                },
                "pulseSessionCreated",
            ),
            (
                PulseStateChanged {
                    from: "waiting",
                    to: "connecting",
                },
                "pulseStateChanged",
            ),
            (
                PulseDisconnected {
                    code: 1,
                    reason: text().into(),
                    accepted: true,
                },
                "pulseDisconnected",
            ),
            (
                PulseDriverFailed {
                    error: text().into(),
                },
                "pulseDriverFailed",
            ),
            (
                PulseHandshakeSent {
                    bytes: 1,
                    role: "listener",
                    area: Some(text().into()),
                },
                "pulseHandshakeSent",
            ),
            (
                PulseHandshakeAnswered {
                    success: true,
                    error: Some(text().into()),
                    features: 1,
                },
                "pulseHandshakeAnswered",
            ),
            (PulseHandshakeTimedOut, "pulseHandshakeTimedOut"),
            (
                PulseHandshakeNotBuilt {
                    error: text().into(),
                },
                "pulseHandshakeNotBuilt",
            ),
            (
                PulseReconnectScheduled { wait_secs: 1.0 },
                "pulseReconnectScheduled",
            ),
            (PulseStopped { until: "restart" }, "pulseStopped"),
            (PulseSessionTakenOver, "pulseSessionTakenOver"),
            (PulseGrantRefused, "pulseGrantRefused"),
            (
                PulseConnectionToggled { enabled: true },
                "pulseConnectionToggled",
            ),
            (
                PulseRealmAnnounced {
                    realm: text().into(),
                    by: "teleport",
                },
                "pulseRealmAnnounced",
            ),
            (
                PulseTeleportOwed {
                    realm: text().into(),
                },
                "pulseTeleportOwed",
            ),
            (
                PulseServerBudgetOverrun {
                    budget: "input",
                    overruns: 1,
                },
                "pulseServerBudgetOverrun",
            ),
            (
                PulsePeersHeldForRenewal { count: 1 },
                "pulsePeersHeldForRenewal",
            ),
            (
                PeerJoined {
                    subject_id: 1,
                    realm: text().into(),
                    parcel: [1, 2],
                    profile_version: 1,
                },
                "peerJoined",
            ),
            (PeerLeft { subject_id: 1 }, "peerLeft"),
            (
                PeerTeleported {
                    subject_id: 1,
                    realm: text().into(),
                },
                "peerTeleported",
            ),
            (
                SequenceGap {
                    subject_id: 1,
                    held_seq: 2,
                    baseline_seq: 3,
                    new_seq: 4,
                },
                "sequenceGap",
            ),
            (
                ResyncRequested {
                    subject_id: 1,
                    known_seq: 2,
                    attempt: 1,
                },
                "resyncRequested",
            ),
            (
                ResyncAnswered {
                    subject_id: 1,
                    sequence: 8,
                    waited_ms: 1,
                    full: true,
                },
                "resyncAnswered",
            ),
            (
                ProbeSent {
                    subject_id: 1,
                    known_seq: 2,
                },
                "probeSent",
            ),
            (
                ProbeAnswered {
                    subject_id: 1,
                    sequence: 8,
                    waited_ms: 1,
                },
                "probeAnswered",
            ),
            (
                EmoteStarted {
                    subject_id: 1,
                    urn: text().into(),
                },
                "emoteStarted",
            ),
            (
                EmoteStopped {
                    subject_id: 1,
                    completed: true,
                },
                "emoteStopped",
            ),
            (
                ProfileVersionAnnounced {
                    subject_id: 1,
                    version: 2,
                },
                "profileVersionAnnounced",
            ),
            (
                UndecodableMessage {
                    error: text().into(),
                },
                "undecodableMessage",
            ),
            (
                UplinkStalled {
                    unacknowledged: 1,
                    round_trip_ms: 1,
                },
                "uplinkStalled",
            ),
            (UplinkResumed { stalled_ms: 1 }, "uplinkResumed"),
            (
                UplinkHeld {
                    teleport: true,
                    emote: true,
                    input: true,
                },
                "uplinkHeld",
            ),
            (
                UplinkInputHeld {
                    holds: 1,
                    held_ms: 1,
                },
                "uplinkInputHeld",
            ),
        ]
    }

    /// The tag of each kind. Exhaustive, so a new kind is not compiled until it is listed here,
    /// next to [`every_kind`], which must then build it too.
    fn tag_of(kind: &EventKind) -> &'static str {
        use EventKind::*;
        match kind {
            PulseSessionCreated { .. } => "pulseSessionCreated",
            PulseStateChanged { .. } => "pulseStateChanged",
            PulseDisconnected { .. } => "pulseDisconnected",
            PulseDriverFailed { .. } => "pulseDriverFailed",
            PulseHandshakeSent { .. } => "pulseHandshakeSent",
            PulseHandshakeAnswered { .. } => "pulseHandshakeAnswered",
            PulseHandshakeTimedOut => "pulseHandshakeTimedOut",
            PulseHandshakeNotBuilt { .. } => "pulseHandshakeNotBuilt",
            PulseReconnectScheduled { .. } => "pulseReconnectScheduled",
            PulseStopped { .. } => "pulseStopped",
            PulseSessionTakenOver => "pulseSessionTakenOver",
            PulseGrantRefused => "pulseGrantRefused",
            PulseConnectionToggled { .. } => "pulseConnectionToggled",
            PulseRealmAnnounced { .. } => "pulseRealmAnnounced",
            PulseTeleportOwed { .. } => "pulseTeleportOwed",
            PulseServerBudgetOverrun { .. } => "pulseServerBudgetOverrun",
            PulsePeersHeldForRenewal { .. } => "pulsePeersHeldForRenewal",
            PeerJoined { .. } => "peerJoined",
            PeerLeft { .. } => "peerLeft",
            PeerTeleported { .. } => "peerTeleported",
            SequenceGap { .. } => "sequenceGap",
            ResyncRequested { .. } => "resyncRequested",
            ResyncAnswered { .. } => "resyncAnswered",
            ProbeSent { .. } => "probeSent",
            ProbeAnswered { .. } => "probeAnswered",
            EmoteStarted { .. } => "emoteStarted",
            EmoteStopped { .. } => "emoteStopped",
            ProfileVersionAnnounced { .. } => "profileVersionAnnounced",
            UndecodableMessage { .. } => "undecodableMessage",
            UplinkStalled { .. } => "uplinkStalled",
            UplinkResumed { .. } => "uplinkResumed",
            UplinkHeld { .. } => "uplinkHeld",
            UplinkInputHeld { .. } => "uplinkInputHeld",
        }
    }

    /// A peer's emote id and a server's error come at any length and with any characters: such text
    /// is cut, shows that it was, and stays on its line. A credential in it is not kept.
    #[test]
    fn foreign_text_is_cut_scrubbed_and_kept_on_one_line() {
        let urn = |text: &str| {
            let kind = EventKind::EmoteStarted {
                subject_id: 1,
                urn: text.into(),
            };
            serde_json::to_value(kind).unwrap()["urn"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let longest = "\u{44f}".repeat(256);
        assert_eq!(urn(&longest), longest);
        assert_eq!(urn(&"\u{44f}".repeat(5000)), format!("{longest}\u{2026}"));
        assert_eq!(urn("a\u{202E}b\nc"), "a b c");
        assert_eq!(
            urn("wss://example.com/room?access_token=sk-example123&x=1"),
            "wss://example.com/room?access_token=REDACTED&x=1"
        );
    }

    /// The arms of [`tag_of`].
    const KINDS: usize = 33;

    /// A kind's fields sit beside `kind` and `wallet`, so none may share a name with them:
    /// serialized, the later key would replace the event's own.
    #[test]
    fn no_kind_overwrites_the_lines_own_keys() {
        let kinds = every_kind("x");
        let mut tags: Vec<&str> = kinds.iter().map(|(_, tag)| *tag).collect();
        tags.sort_unstable();
        tags.dedup();
        assert_eq!(tags.len(), KINDS, "every kind, once each");

        let wallet = Address::with_last_byte(0xab);
        for (kind, tag) in kinds {
            assert_eq!(tag_of(&kind), tag);
            let value = serde_json::to_value(Line {
                kind,
                wallet: Some(wallet),
            })
            .unwrap();
            assert_eq!(value["kind"], tag, "{tag}");
            assert_eq!(value["wallet"], format!("{wallet:#x}"), "{tag}");
        }
    }

    /// Whatever a peer, a server or a library worded, every event is read back from the client's log
    /// whole: the log cuts a long line, and scrubs the line again as it is read, where a text that
    /// ends like the start of a credential must not take the rest of the line for its value.
    #[test]
    fn every_event_can_be_read_back_from_the_clients_log() {
        let worded = [
            &"\u{10ffff}\"\\".repeat(200),
            "signature: \"",
            "signature: \"sk-example123",
            "\"signature\": \"sk-example123\"",
            "signature:",
            "signature = ",
            "signature=\\",
            "access_token=",
            "wss://example.com/room?access_token=sk-example123",
        ];
        let wallet = Address::with_last_byte(0xab);
        let mut written = Vec::new();
        with_default(registry().with(LogRingLayer::new()), || {
            for (kind, _) in worded.into_iter().flat_map(every_kind) {
                let mut event = serde_json::to_value(&kind).unwrap();
                event["wallet"] = format!("{wallet:#x}").into();
                written.push(event);
                log(Some(wallet), kind);
            }
        });
        let query = LogQuery {
            client: true,
            client_info: true,
            since: None,
            min: Level::TRACE,
            count: Some(1000),
            max_bytes: None,
        };
        let page = log_ring::read_many(Vec::new(), &query).render();
        let read: Vec<Value> = page
            .lines()
            .filter(|line| line.contains(&format!("[client:{TARGET}]")))
            .map(|line| {
                let event = &line[line.find('{').unwrap()..];
                serde_json::from_str(event).unwrap_or_else(|error| panic!("{error}: {event}"))
            })
            .collect();
        assert_eq!(read, written);
    }

    /// Detail costs a check while it is off: the event is not even built.
    #[test]
    fn detail_is_built_and_logged_only_while_it_is_on() {
        let log = EventLog::new();
        log_detail(None, || unreachable!("detail is off"));
        assert!(!detail_on());

        log.set_detail(true);
        log_detail(None, || EventKind::PeerLeft { subject_id: 1 });
        let left = serde_json::json!({"kind": "peerLeft", "subjectId": 1});
        assert_eq!(log.lines(), [(Level::DEBUG, left)]);
    }

    /// A refused handshake is a failure, an accepted one is news.
    #[test]
    fn a_handshakes_answer_is_logged_at_the_level_it_deserves() {
        let log = EventLog::new();
        for success in [true, false] {
            super::log(
                None,
                EventKind::PulseHandshakeAnswered {
                    success,
                    error: None,
                    features: 0,
                },
            );
        }
        let levels: Vec<_> = log.lines().into_iter().map(|(level, _)| level).collect();
        assert_eq!(levels, [Level::INFO, Level::WARN]);
    }
}
