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

/// What happened. Carries only the fields listed here: nothing that could hold a secret.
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
        seq: u32,
        waited_ms: u64,
        full: bool,
    },
    ProbeSent {
        subject_id: u32,
        known_seq: u32,
    },
    ProbeAnswered {
        subject_id: u32,
        seq: u32,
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
    pub events: Vec<DiagnosticEvent>,
}
