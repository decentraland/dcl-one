//! The diagnostics event model.

use alloy_core::primitives::Address;
use clap::ValueEnum;
use serde::{Serialize, Serializer};

/// How an event is kept: lifecycle events are always recorded, detail events
/// only while detailed diagnostics are on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Tier {
    Lifecycle,
    Detail,
}

/// The part of the multiplayer layer an event comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ValueEnum)]
#[serde(rename_all = "camelCase")]
pub enum Layer {
    Pulse,
    Diagnostics,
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
        host: String,
        port: u16,
        transport: &'static str,
    },
    PulseStateChanged {
        from: &'static str,
        to: &'static str,
    },
    PulseDisconnected {
        code: u32,
        reason: String,
        accepted: bool,
    },
    PulseDriverFailed {
        error: String,
    },
    /// The handshake was sent; `role` is `"player"` or `"listener"`.
    PulseHandshakeSent {
        bytes: usize,
        role: &'static str,
    },
    PulseHandshakeAnswered {
        success: bool,
        error: Option<String>,
        features: u32,
    },
    PulseHandshakeTimedOut,
    PulseHandshakeNotBuilt {
        error: String,
    },
    PulseReconnectScheduled {
        wait_secs: f64,
    },
    /// Parked until the realm changes or the user resumes.
    PulseStopped,
    PulseSessionTakenOver,
    PulseGrantRefused,
    PulseConnectionToggled {
        enabled: bool,
    },
    /// The realm was announced; `by` is `"handshake"` or `"teleport"`.
    PulseRealmAnnounced {
        realm: String,
        by: &'static str,
    },
    PulseTeleportOwed {
        realm: String,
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
        note: String,
    },
    PeerJoined {
        subject_id: u32,
        realm: String,
        parcel: [i32; 2],
        profile_version: i32,
    },
    PeerLeft {
        subject_id: u32,
    },
    PeerTeleported {
        subject_id: u32,
        realm: String,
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
    ResyncAnswered {
        subject_id: u32,
        sequence: u32,
        waited_ms: u64,
        full: bool,
    },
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
        urn: String,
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
        error: String,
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
    UplinkInputHeld {
        holds: u64,
        held_ms: u64,
    },
}

impl EventKind {
    /// Whether the event is always recorded or only with detail on.
    pub fn tier(&self) -> Tier {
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
            | PulseTeleportOwed { .. }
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
            | UplinkStalled { .. }
            | UplinkResumed { .. }
            | UplinkHeld { .. }
            | UplinkInputHeld { .. } => Tier::Detail,
        }
    }

    /// The layer the event belongs to.
    pub fn layer(&self) -> Layer {
        match self {
            EventKind::DiagnosticsToggled { .. } | EventKind::Mark { .. } => Layer::Diagnostics,
            _ => Layer::Pulse,
        }
    }
}

fn serialize_wallet<S: Serializer>(wallet: &Option<Address>, s: S) -> Result<S::Ok, S::Error> {
    match wallet {
        Some(wallet) => s.serialize_str(&format!("{wallet:#x}")),
        None => s.serialize_none(),
    }
}

/// One recorded event.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticEvent {
    /// Position in the stream; starts at 1 and only grows.
    pub seq: u64,
    /// Milliseconds since the app started.
    pub at_ms: u64,
    /// Wall-clock milliseconds since the Unix epoch.
    pub unix_ms: u64,
    pub tier: Tier,
    pub layer: Layer,
    #[serde(
        serialize_with = "serialize_wallet",
        skip_serializing_if = "Option::is_none"
    )]
    pub wallet: Option<Address>,
    #[serde(flatten)]
    pub kind: EventKind,
}

/// Which events a read returns.
#[derive(Clone, Debug, Default)]
pub struct EventQuery {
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
pub struct EventPage {
    /// The seq of the newest event recorded so far (0 when none).
    pub latest_seq: u64,
    /// Events after `since` were already dropped, so the history is partial.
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
                    host: text(),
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
                    reason: text(),
                    accepted: true,
                },
                "pulseDisconnected",
            ),
            (PulseDriverFailed { error: text() }, "pulseDriverFailed"),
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
                    error: Some(text()),
                    features: 1,
                },
                "pulseHandshakeAnswered",
            ),
            (PulseHandshakeTimedOut, "pulseHandshakeTimedOut"),
            (
                PulseHandshakeNotBuilt { error: text() },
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
                    realm: text(),
                    by: "teleport",
                },
                "pulseRealmAnnounced",
            ),
            (PulseTeleportOwed { realm: text() }, "pulseTeleportOwed"),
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
            (Mark { note: text() }, "mark"),
            (
                PeerJoined {
                    subject_id: 1,
                    realm: text(),
                    parcel: [1, 2],
                    profile_version: 1,
                },
                "peerJoined",
            ),
            (PeerLeft { subject_id: 1 }, "peerLeft"),
            (
                PeerTeleported {
                    subject_id: 1,
                    realm: text(),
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
                    urn: text(),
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
            (UndecodableMessage { error: text() }, "undecodableMessage"),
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
                unix_ms: 3000 + index as u64,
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
