//! Connection lifecycle and hardening metrics: why the server ended connections, how many are
//! open, and which messages and packets it dropped.

use dcl_metrics::{Descriptor, Unit, counter, gauge};

use std::sync::atomic::Ordering;

use super::labels::Transport;
use super::tally::{CumulativeDeltas, Tally};
use crate::pulse::hardening::DisconnectReason;
use crate::pulse::listener_grant::GrantError;
use crate::pulse::transport::webtransport::WtMetrics;

const DISCONNECTS: &str = "pulse_disconnects_total";
const CONNECTIONS_OPENED: &str = "pulse_connections_opened_total";
const CONNECTIONS_CLOSED: &str = "pulse_connections_closed_total";
const CONNECTIONS: &str = "pulse_connections";
const ADMISSION_CLOSED: &str = "pulse_admission_closed";
const JOURNAL_WAIT: &str = "pulse_replay_journal_wait_seconds";
const IGNORED: &str = "pulse_messages_ignored_total";
const CORRUPTED: &str = "pulse_corrupted_packets_total";
const WT_DROPS: &str = "pulse_webtransport_drops_total";

/// Why a message from a connected peer was dropped without a reply or a disconnect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IgnoredReason {
    Unauthenticated,
    PendingDisconnect,
    RelayNotEnabled,
    NotPendingAuth,
    AlreadyAuthenticated,
    WrongChannel,
    SceneContentRate,
    AvatarNotAdmitted,
    EmptyMessage,
    InputRate,
    ResyncRate,
}

impl IgnoredReason {
    pub const ALL: [IgnoredReason; 11] = [
        IgnoredReason::Unauthenticated,
        IgnoredReason::PendingDisconnect,
        IgnoredReason::RelayNotEnabled,
        IgnoredReason::NotPendingAuth,
        IgnoredReason::AlreadyAuthenticated,
        IgnoredReason::WrongChannel,
        IgnoredReason::SceneContentRate,
        IgnoredReason::AvatarNotAdmitted,
        IgnoredReason::EmptyMessage,
        IgnoredReason::InputRate,
        IgnoredReason::ResyncRate,
    ];

    pub fn label(self) -> &'static str {
        match self {
            IgnoredReason::Unauthenticated => "unauthenticated",
            IgnoredReason::PendingDisconnect => "pending_disconnect",
            IgnoredReason::RelayNotEnabled => "relay_not_enabled",
            IgnoredReason::NotPendingAuth => "not_pending_auth",
            IgnoredReason::AlreadyAuthenticated => "already_authenticated",
            IgnoredReason::WrongChannel => "wrong_channel",
            IgnoredReason::SceneContentRate => "scene_content_rate",
            IgnoredReason::AvatarNotAdmitted => "avatar_not_admitted",
            IgnoredReason::EmptyMessage => "empty_message",
            IgnoredReason::InputRate => "input_rate",
            IgnoredReason::ResyncRate => "resync_rate",
        }
    }

    /// Position in [`IgnoredReason::ALL`].
    fn index(self) -> usize {
        match self {
            IgnoredReason::Unauthenticated => 0,
            IgnoredReason::PendingDisconnect => 1,
            IgnoredReason::RelayNotEnabled => 2,
            IgnoredReason::NotPendingAuth => 3,
            IgnoredReason::AlreadyAuthenticated => 4,
            IgnoredReason::WrongChannel => 5,
            IgnoredReason::SceneContentRate => 6,
            IgnoredReason::AvatarNotAdmitted => 7,
            IgnoredReason::EmptyMessage => 8,
            IgnoredReason::InputRate => 9,
            IgnoredReason::ResyncRate => 10,
        }
    }
}

/// A step of the handshake path, the `outcome` label of `pulse_handshakes_total`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandshakeOutcome {
    PlayerAttempt,
    ListenerAttempt,
    PlayerAccepted,
    ListenerAccepted,
    VerifyFailed,
    ReplayForgotten,
    ReplayFutureDated,
    AttemptsExceeded,
    ReplayCapacity,
    ReplayStorage,
    ReplaySourceQuota,
    ReplayWhitelistedQuota,
    ReplayWalletQuota,
    ListenerBuildFailed,
    ListenerNotAllowed,
    GrantOutOfScope,
    GrantOverlapOverArea,
    GrantSessionExpired,
    HeldPacketsOverflow,
    GrantMalformed,
    GrantSignature,
    GrantSigner,
    GrantExpired,
    GrantSession,
}

impl HandshakeOutcome {
    pub const ALL: [HandshakeOutcome; 24] = [
        HandshakeOutcome::PlayerAttempt,
        HandshakeOutcome::ListenerAttempt,
        HandshakeOutcome::PlayerAccepted,
        HandshakeOutcome::ListenerAccepted,
        HandshakeOutcome::VerifyFailed,
        HandshakeOutcome::ReplayForgotten,
        HandshakeOutcome::ReplayFutureDated,
        HandshakeOutcome::AttemptsExceeded,
        HandshakeOutcome::ReplayCapacity,
        HandshakeOutcome::ReplayStorage,
        HandshakeOutcome::ReplaySourceQuota,
        HandshakeOutcome::ReplayWhitelistedQuota,
        HandshakeOutcome::ReplayWalletQuota,
        HandshakeOutcome::ListenerBuildFailed,
        HandshakeOutcome::ListenerNotAllowed,
        HandshakeOutcome::GrantOutOfScope,
        HandshakeOutcome::GrantOverlapOverArea,
        HandshakeOutcome::GrantSessionExpired,
        HandshakeOutcome::HeldPacketsOverflow,
        HandshakeOutcome::GrantMalformed,
        HandshakeOutcome::GrantSignature,
        HandshakeOutcome::GrantSigner,
        HandshakeOutcome::GrantExpired,
        HandshakeOutcome::GrantSession,
    ];

    pub fn label(self) -> &'static str {
        match self {
            HandshakeOutcome::PlayerAttempt => "player_attempt",
            HandshakeOutcome::ListenerAttempt => "listener_attempt",
            HandshakeOutcome::PlayerAccepted => "player_accepted",
            HandshakeOutcome::ListenerAccepted => "listener_accepted",
            HandshakeOutcome::VerifyFailed => "verify_failed",
            HandshakeOutcome::ReplayForgotten => "replay_forgotten",
            HandshakeOutcome::ReplayFutureDated => "replay_future_dated",
            HandshakeOutcome::AttemptsExceeded => "attempts_exceeded",
            HandshakeOutcome::ReplayCapacity => "replay_capacity",
            HandshakeOutcome::ReplayStorage => "replay_storage",
            HandshakeOutcome::ReplaySourceQuota => "replay_source_quota",
            HandshakeOutcome::ReplayWhitelistedQuota => "replay_whitelisted_quota",
            HandshakeOutcome::ReplayWalletQuota => "replay_wallet_quota",
            HandshakeOutcome::ListenerBuildFailed => "listener_build_failed",
            HandshakeOutcome::ListenerNotAllowed => "listener_not_allowed",
            HandshakeOutcome::GrantOutOfScope => "grant_out_of_scope",
            HandshakeOutcome::GrantOverlapOverArea => "grant_overlap_over_area",
            HandshakeOutcome::GrantSessionExpired => "grant_session_expired",
            HandshakeOutcome::HeldPacketsOverflow => "held_packets_overflow",
            HandshakeOutcome::GrantMalformed => "grant_malformed",
            HandshakeOutcome::GrantSignature => "grant_signature",
            HandshakeOutcome::GrantSigner => "grant_signer",
            HandshakeOutcome::GrantExpired => "grant_expired",
            HandshakeOutcome::GrantSession => "grant_session",
        }
    }
}

impl From<GrantError> for HandshakeOutcome {
    fn from(error: GrantError) -> Self {
        match error {
            GrantError::Malformed => HandshakeOutcome::GrantMalformed,
            GrantError::Signature => HandshakeOutcome::GrantSignature,
            GrantError::Signer => HandshakeOutcome::GrantSigner,
            GrantError::Expired => HandshakeOutcome::GrantExpired,
            GrantError::Session => HandshakeOutcome::GrantSession,
        }
    }
}

/// What the WebTransport host dropped: stale inbound datagrams, outbound datagrams and messages
/// over their size cap, and sessions refused because the host was full.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WtDrop {
    DatagramStale,
    DatagramOversize,
    MessageOversize,
    RefusedFull,
}

impl WtDrop {
    pub const ALL: [WtDrop; 4] = [
        WtDrop::DatagramStale,
        WtDrop::DatagramOversize,
        WtDrop::MessageOversize,
        WtDrop::RefusedFull,
    ];

    pub fn label(self) -> &'static str {
        match self {
            WtDrop::DatagramStale => "datagram_stale",
            WtDrop::DatagramOversize => "datagram_oversize",
            WtDrop::MessageOversize => "message_oversize",
            WtDrop::RefusedFull => "refused_full",
        }
    }

    /// The host's cumulative count of this kind.
    fn total(self, host: &WtMetrics) -> u64 {
        match self {
            WtDrop::DatagramStale => host.datagrams_dropped_stale.load(Ordering::Relaxed),
            WtDrop::DatagramOversize => host.datagrams_dropped_oversize.load(Ordering::Relaxed),
            WtDrop::MessageOversize => host.messages_dropped_oversize.load(Ordering::Relaxed),
            WtDrop::RefusedFull => host.peers_refused_full.load(Ordering::Relaxed),
        }
    }
}

/// Events too frequent to record one by one: added per message, recorded once per base tick.
#[derive(Debug, Default)]
pub struct HardeningTallies {
    ignored: Tally<{ Transport::ALL.len() * IgnoredReason::ALL.len() }>,
    corrupted: Tally<{ Transport::ALL.len() }>,
    wt_seen: CumulativeDeltas<{ WtDrop::ALL.len() }>,
}

impl HardeningTallies {
    pub fn ignored(&mut self, transport: Transport, reason: IgnoredReason) {
        self.ignored.add(
            transport.index() * IgnoredReason::ALL.len() + reason.index(),
            1,
        );
    }

    pub fn corrupted(&mut self, transport: Transport) {
        self.corrupted.add(transport.index(), 1);
    }

    /// Records what was tallied since the last call, and the WebTransport host's drops since the
    /// last call. The host's counters are cumulative and read by others, so they are only read;
    /// the last reading is kept here and each call records the difference.
    pub fn flush(&mut self, wt: Option<&WtMetrics>) {
        let ignored = self.ignored.take();
        let corrupted = self.corrupted.take();
        for transport in Transport::ALL {
            for reason in IgnoredReason::ALL {
                let n = ignored[transport.index() * IgnoredReason::ALL.len() + reason.index()];
                if n > 0 {
                    counter!(IGNORED, "transport" => transport.label(), "reason" => reason.label())
                        .increment(n);
                }
            }
            let n = corrupted[transport.index()];
            if n > 0 {
                counter!(CORRUPTED, "transport" => transport.label()).increment(n);
            }
        }
        let Some(wt) = wt else {
            return;
        };
        let deltas = self.wt_seen.advance(WtDrop::ALL.map(|kind| kind.total(wt)));
        for (kind, delta) in WtDrop::ALL.into_iter().zip(deltas) {
            if delta == 0 {
                continue;
            }
            counter!(WT_DROPS, "kind" => kind.label()).increment(delta);
            if kind == WtDrop::RefusedFull {
                // Refused by the host before the server saw a connection, so no admitted
                // connection counts it.
                counter!(DISCONNECTS, "reason" => DisconnectReason::ServerFull.label())
                    .increment(delta);
            }
        }
    }
}

pub const FAMILIES: &[Descriptor] = &[
    Descriptor::counter(
        DISCONNECTS,
        "Connections the server ended or refused, by reason. Counted once per connection, when \
         the server first decides to end it.",
        Some(Unit::Count),
        &["reason"],
    ),
    Descriptor::counter(
        CONNECTIONS_OPENED,
        "Connections admitted, by transport.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::counter(
        CONNECTIONS_CLOSED,
        "Admitted connections released, by transport.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::gauge(
        CONNECTIONS,
        "Connections currently admitted, by transport.",
        None,
        &["transport"],
    ),
    Descriptor::gauge(
        ADMISSION_CLOSED,
        "1 when the replay journal failed, so every new player is refused until a restart; 0 \
         otherwise.",
        None,
        &[],
    ),
    Descriptor::gauge(
        JOURNAL_WAIT,
        "How long records have waited without the replay journal finishing a write; 0 when none \
         waits or the journal failed. New players wait with them.",
        Some(Unit::Seconds),
        &[],
    ),
    Descriptor::counter(
        IGNORED,
        "Messages from a connected peer dropped without a reply or a disconnect, by transport \
         and reason.",
        Some(Unit::Count),
        &["transport", "reason"],
    ),
    Descriptor::counter(
        CORRUPTED,
        "Packets that failed to decode or were malformed, and ENet packets over 4096 bytes, by \
         transport. Counted whether or not the packet ended the connection.",
        Some(Unit::Count),
        &["transport"],
    ),
    Descriptor::counter(
        WT_DROPS,
        "Datagrams, messages and sessions the WebTransport host dropped or refused, by kind.",
        Some(Unit::Count),
        &["kind"],
    ),
];

/// Makes every series of this module render at zero from process start.
pub fn register_series() {
    for reason in DisconnectReason::ALL {
        let _ = counter!(DISCONNECTS, "reason" => reason.label());
    }
    for transport in Transport::ALL {
        let _ = counter!(CONNECTIONS_OPENED, "transport" => transport.label());
        let _ = counter!(CONNECTIONS_CLOSED, "transport" => transport.label());
        connections(transport, 0);
        for reason in IgnoredReason::ALL {
            let _ = counter!(IGNORED, "transport" => transport.label(), "reason" => reason.label());
        }
        let _ = counter!(CORRUPTED, "transport" => transport.label());
    }
    admission_closed(false);
    journal_wait(std::time::Duration::ZERO);
    for kind in WtDrop::ALL {
        let _ = counter!(WT_DROPS, "kind" => kind.label());
    }
}

/// The server ended or refused a connection for `reason`. Rare, so the label lookup per call is
/// fine.
pub fn disconnect(reason: DisconnectReason) {
    counter!(DISCONNECTS, "reason" => reason.label()).increment(1);
}

pub fn connection_opened(transport: Transport) {
    counter!(CONNECTIONS_OPENED, "transport" => transport.label()).increment(1);
}

pub fn connection_closed(transport: Transport) {
    counter!(CONNECTIONS_CLOSED, "transport" => transport.label()).increment(1);
}

/// Whether the server refuses every new player because its replay journal failed.
pub fn admission_closed(closed: bool) {
    gauge!(ADMISSION_CLOSED).set(if closed { 1.0 } else { 0.0 });
}

/// How long replay records have waited without the journal finishing a write.
pub fn journal_wait(wait: std::time::Duration) {
    gauge!(JOURNAL_WAIT).set(wait.as_secs_f64());
}

pub fn connections(transport: Transport, open: usize) {
    gauge!(CONNECTIONS, "transport" => transport.label()).set(crate::casts::usize_f64(open));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pulse::metrics::render_recorded;

    #[test]
    fn lifecycle_series_render_at_zero_before_any_event() {
        let rendered = render_recorded(register_series);
        for reason in DisconnectReason::ALL {
            let series = format!("pulse_disconnects_total{{reason=\"{}\"}} 0", reason.label());
            assert!(
                rendered.contains(&series),
                "{series} missing in `{rendered}`"
            );
        }
        for transport in Transport::ALL {
            for family in [CONNECTIONS_OPENED, CONNECTIONS_CLOSED, CONNECTIONS] {
                let series = format!("{family}{{transport=\"{}\"}} 0", transport.label());
                assert!(
                    rendered.contains(&series),
                    "{series} missing in `{rendered}`"
                );
            }
        }
    }

    #[test]
    fn disconnect_reason_labels_are_unique_snake_case() {
        let mut labels: Vec<&str> = DisconnectReason::ALL
            .into_iter()
            .map(|r| r.label())
            .collect();
        assert_eq!(labels.len(), 20);
        assert!(
            labels
                .iter()
                .all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        );
        labels.sort_unstable();
        labels.dedup();
        assert_eq!(labels.len(), 20);
    }

    #[test]
    fn every_grant_error_maps_to_its_outcome() {
        for (error, label) in [
            (GrantError::Malformed, "grant_malformed"),
            (GrantError::Signature, "grant_signature"),
            (GrantError::Signer, "grant_signer"),
            (GrantError::Expired, "grant_expired"),
            (GrantError::Session, "grant_session"),
        ] {
            assert_eq!(HandshakeOutcome::from(error).label(), label);
        }
    }

    #[test]
    fn handshake_outcome_labels_are_unique_snake_case() {
        let mut labels = HandshakeOutcome::ALL.map(HandshakeOutcome::label).to_vec();
        assert!(
            labels
                .iter()
                .all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        );
        labels.sort_unstable();
        labels.dedup();
        assert_eq!(labels.len(), HandshakeOutcome::ALL.len());
    }

    #[test]
    fn ignored_reason_indices_follow_the_all_order() {
        for (position, reason) in IgnoredReason::ALL.into_iter().enumerate() {
            assert_eq!(reason.index(), position, "{reason:?}");
        }
    }

    #[test]
    fn hardening_series_render_at_zero_before_any_event() {
        let rendered = render_recorded(crate::pulse::metrics::register_all_series);
        let mut expected = Vec::new();
        for transport in Transport::ALL {
            for reason in IgnoredReason::ALL {
                expected.push(format!(
                    "{IGNORED}{{transport=\"{}\",reason=\"{}\"}} 0",
                    transport.label(),
                    reason.label()
                ));
            }
            expected.push(format!(
                "{CORRUPTED}{{transport=\"{}\"}} 0",
                transport.label()
            ));
        }
        for kind in WtDrop::ALL {
            expected.push(format!("{WT_DROPS}{{kind=\"{}\"}} 0", kind.label()));
        }
        for outcome in HandshakeOutcome::ALL {
            expected.push(format!(
                "pulse_handshakes_total{{protocol=\"legacy\",outcome=\"{}\"}} 0",
                outcome.label()
            ));
        }
        for series in expected {
            assert!(
                rendered.contains(&series),
                "{series} missing in `{rendered}`"
            );
        }
    }
}
