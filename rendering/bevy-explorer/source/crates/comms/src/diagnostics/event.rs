//! The diagnostics event model.

use std::ops::Deref;

use alloy_core::primitives::Address;
use clap::ValueEnum;
use common::{
    scrub::credentials,
    text::{capped, unbroken},
};
use serde::Serialize;

/// How an event is kept: lifecycle events are always recorded, detail events
/// only while detailed diagnostics are on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Tier {
    Lifecycle,
    Detail,
}

/// The part of the multiplayer layer an event comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ValueEnum)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Layer {
    Pulse,
    Diagnostics,
}

/// The most characters an event keeps of text it did not word.
const MAX_TEXT_CHARS: usize = 256;

/// Text of an event or of a peer's entry that a peer, a server, a library or the user worded. It
/// comes at any length, and the rings bound how many events they keep, not their bytes, so it is
/// [`capped`]; and with anything in it, so its [`credentials`] are replaced first.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct EventText(String);

impl From<&str> for EventText {
    fn from(text: &str) -> Self {
        Self(capped(&credentials(text), MAX_TEXT_CHARS, unbroken))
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

/// What happened. Carries only the fields listed here: nothing that could hold a secret. The
/// fields are serialized beside the event's own keys (`seq`, `atMs`, `unixMs`, `tier`, `layer`,
/// `wallet`, `kind`), so none may take one of those names: a peer's sequence is `sequence`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EventKind {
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
    /// The handshake was sent; `role` is `"player"` or `"listener"`.
    PulseHandshakeSent {
        bytes: usize,
        role: &'static str,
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
    /// Parked: a player's session until the realm changes, a scene listener's until a restart.
    PulseStopped,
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
    DiagnosticsToggled {
        enabled: bool,
    },
    Mark {
        note: EventText,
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
    /// Whether the event is always recorded or only with detail on.
    pub(crate) fn tier(&self) -> Tier {
        use EventKind::*;
        match self {
            PulseSessionCreated { .. }
            | PulseStateChanged { .. }
            | PulseDisconnected { .. }
            | PulseDriverFailed { .. }
            | PulseHandshakeSent { .. }
            | PulseHandshakeAnswered { .. }
            | PulseHandshakeTimedOut
            | PulseHandshakeNotBuilt { .. }
            | PulseReconnectScheduled { .. }
            | PulseStopped
            | PulseSessionTakenOver
            | PulseGrantRefused
            | PulseConnectionToggled { .. }
            | PulseRealmAnnounced { .. }
            | PulseServerBudgetOverrun { .. }
            | PulsePeersHeldForRenewal { .. }
            | DiagnosticsToggled { .. }
            | Mark { .. } => Tier::Lifecycle,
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
            | UndecodableMessage { .. }
            | PulseTeleportOwed { .. }
            | UplinkStalled { .. }
            | UplinkResumed { .. }
            | UplinkHeld { .. }
            | UplinkInputHeld { .. } => Tier::Detail,
        }
    }

    /// The layer the event belongs to.
    pub(crate) fn layer(&self) -> Layer {
        match self {
            EventKind::DiagnosticsToggled { .. } | EventKind::Mark { .. } => Layer::Diagnostics,
            _ => Layer::Pulse,
        }
    }
}

/// One recorded event.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiagnosticEvent {
    /// Position in the stream; starts at 1 and only grows.
    pub seq: u64,
    /// Milliseconds since the app started.
    pub at_ms: u64,
    /// Wall-clock milliseconds since the Unix epoch.
    pub unix_ms: i64,
    pub tier: Tier,
    pub layer: Layer,
    /// Lowercase `0x` hex, as every console reply writes wallets.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wallet: Option<Address>,
    #[serde(flatten)]
    pub kind: EventKind,
}

/// Which events a read returns.
#[derive(Clone, Debug, Default)]
pub(crate) struct EventQuery {
    /// Only events with a seq above this.
    pub since: u64,
    pub wallet: Option<Address>,
    pub layer: Option<Layer>,
    /// At most this many events; 0 means the default, 500.
    pub limit: usize,
}

/// The answer to an [`EventQuery`].
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EventPage {
    /// The seq of the newest event recorded so far (0 when none).
    pub latest_seq: u64,
    /// Events after `since` were already evicted, so the history is partial.
    pub truncated: bool,
    /// More events match the query after the last one returned: read on from its seq.
    pub more: bool,
    pub events: Vec<DiagnosticEvent>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One instance of every kind, with the tag it serializes under.
    fn every_kind() -> Vec<(EventKind, &'static str)> {
        use EventKind::*;
        let text = || "x".to_owned();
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
                    role: "player",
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
            (PulseStopped, "pulseStopped"),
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
            (DiagnosticsToggled { enabled: true }, "diagnosticsToggled"),
            (
                Mark {
                    note: text().into(),
                },
                "mark",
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
            PulseStopped => "pulseStopped",
            PulseSessionTakenOver => "pulseSessionTakenOver",
            PulseGrantRefused => "pulseGrantRefused",
            PulseConnectionToggled { .. } => "pulseConnectionToggled",
            PulseRealmAnnounced { .. } => "pulseRealmAnnounced",
            PulseTeleportOwed { .. } => "pulseTeleportOwed",
            PulseServerBudgetOverrun { .. } => "pulseServerBudgetOverrun",
            PulsePeersHeldForRenewal { .. } => "pulsePeersHeldForRenewal",
            DiagnosticsToggled { .. } => "diagnosticsToggled",
            Mark { .. } => "mark",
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

    /// A peer's emote id and a server's error come at any length and with any characters, and the
    /// rings bound events, not bytes: such text is cut, shows that it was, and stays on its line.
    /// A credential in it is not kept.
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
    const KINDS: usize = 35;

    /// A kind's fields sit beside the event's own keys, so none may share a name with them:
    /// serialized, the later key would replace the event's own.
    #[test]
    fn no_kind_overwrites_the_events_own_keys() {
        let kinds = every_kind();
        let mut tags: Vec<&str> = kinds.iter().map(|(_, tag)| *tag).collect();
        tags.sort_unstable();
        tags.dedup();
        assert_eq!(tags.len(), KINDS, "every kind, once each");

        let wallet = Address::with_last_byte(0xab);
        for (index, (kind, tag)) in kinds.into_iter().enumerate() {
            assert_eq!(tag_of(&kind), tag);
            let seq = 1000 + index as u64;
            let event = DiagnosticEvent {
                seq,
                at_ms: 2000 + index as u64,
                unix_ms: 3000 + index as i64,
                tier: kind.tier(),
                layer: kind.layer(),
                wallet: Some(wallet),
                kind,
            };
            let value = serde_json::to_value(&event).unwrap();
            assert_eq!(value["seq"], seq, "{tag}");
            assert_eq!(value["kind"], tag, "{tag}");
            assert_eq!(value["atMs"], 2000 + index as u64, "{tag}");
            assert_eq!(value["unixMs"], 3000 + index as u64, "{tag}");
            assert_eq!(
                value["tier"],
                serde_json::to_value(event.tier).unwrap(),
                "{tag}"
            );
            assert_eq!(
                value["layer"],
                serde_json::to_value(event.layer).unwrap(),
                "{tag}"
            );
            assert_eq!(value["wallet"], format!("{wallet:#x}"), "{tag}");
        }
    }
}
