//! What the decoder can tell about each peer for diagnostics: per-wallet counters of what it made
//! of their messages, kept whether diagnostics is on or off, the connection's own counters, and a
//! snapshot of each peer held or lately departed.
//!
//! Counters follow the wallet, not the subject id: the server hands a freed id to another wallet,
//! and a newer session of a wallet comes under another id. A departed wallet keeps its counters for
//! [`DEPARTED_KEEP`], so one that rejoins resumes them, and at most [`MAX_DEPARTED`] departed
//! wallets are kept. They count what the decoder made of messages, not the messages, so they are
//! not comms-e2e's `PulseView` counters, even where a name is the same.
//!
//! While diagnostics detail is on, the decoder also observes what each peer went through (joins,
//! leaves, teleports, gaps, resyncs and probes and how long their answers took, emotes, profile
//! announcements) from the same decisions that count them, and buffers each observation until the
//! connection pump records it ([`PulseDecoder::take_observations`]). While off, nothing is built or
//! buffered.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use alloy_core::primitives::Address;
use bevy::math::Vec3;
use bevy::platform::time::Instant;
use dcl_component::proto_components::pulse;
use serde::Serialize;

use super::{PulseDecoder, PulseEvent, PulseSampleKind, Subject};
use crate::diagnostics::{EventKind, EventText};

/// How long a departed wallet keeps its counters.
const DEPARTED_KEEP: Duration = Duration::from_secs(600);
/// The most departed wallets whose counters are kept: past it, the oldest departure goes first.
const MAX_DEPARTED: usize = 1024;

/// What the decoder made of one wallet's messages. A movement state counts once, by the kind of
/// state it came out as ([`PulseSampleKind`]): a delta, a resync reply or a full state that lets a
/// held delta land counts as a replay alone.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerCounters {
    /// Joins the server announced, a newer session's included. A teleport into another realm,
    /// announced downstream like a join, counts as a teleport.
    pub joins: u32,
    /// Times the wallet stopped being held: its leave, or its subject id handed to another wallet.
    /// A newer session replacing its subject is no leave, nor is the end of the connection: a peer
    /// still there after a reconnect joins again without having left.
    pub leaves: u32,
    pub teleports: u32,
    pub emote_starts: u32,
    pub emote_stops: u32,
    /// Full states that replaced the baseline: refreshes, recoveries and emote events' states.
    /// Stale ones are left out, unlike comms-e2e's `fullStates`, which counts messages.
    pub full_states_applied: u32,
    /// Deltas applied in the regular stream: no resync replies, replays, duplicates or deltas
    /// held behind a gap, unlike comms-e2e's `deltas`, which counts messages.
    pub deltas_applied: u32,
    /// Deltas that answered a resync or a probe.
    pub resync_replies: u32,
    /// Held deltas that landed once their baseline came.
    pub replays: u32,
    /// Deltas whose baseline was ahead of the sequence held.
    pub sequence_gaps: u32,
    /// Resync requests, retries included.
    pub resyncs_requested: u32,
    pub probes_sent: u32,
    pub profile_announcements: u32,
}

/// What one connection brought, whoever it was about. Starts again with every connection
/// ([`PulseDecoder::reset`]).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionCounters {
    /// Every server message the decoder was handed.
    pub messages_received: u64,
    /// States, full or delta, for a subject not held; other messages for one are not counted.
    pub unknown_subject_states: u64,
    /// Frames that did not decode as a server message.
    pub undecodable: u64,
    pub sequence_gaps: u64,
}

/// A resync waiting on its answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingResync {
    /// Since the first request.
    pub waited_ms: u64,
    /// Requests sent, the first included.
    pub attempts: u32,
}

/// One peer as the decoder holds it, or as it left it. Every field but `wallet`, `present` and
/// `counters` is `None` for a departed peer.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerSnapshot {
    /// Lowercase `0x` hex, as `/pulse_state` writes wallets.
    pub wallet: Address,
    pub present: bool,
    pub subject_id: Option<u32>,
    pub realm: Option<EventText>,
    /// The parcel the held state stands in, as `[x, z]`.
    pub parcel: Option<[i32; 2]>,
    pub profile_version: Option<i32>,
    pub sequence: Option<u32>,
    /// How far the held state's server tick lags the newest tick seen on the connection.
    pub tick_age_ms: Option<u64>,
    /// Since the transport read the message that brought the state held. One that brings nothing
    /// newer, as a probe's answer for a peer standing still, does not start it again.
    pub heard_ago_ms: Option<u64>,
    pub pending_resync: Option<PendingResync>,
    /// Since a probe went that no state has answered yet.
    pub probe_out_ms: Option<u64>,
    pub emote: Option<EventText>,
    pub counters: PeerCounters,
}

/// The counters of every wallet held or lately departed, and the connection's.
#[derive(Default)]
pub(super) struct PeerLedger {
    records: HashMap<Address, PeerRecord>,
    /// The departed wallets, oldest departure first: exactly those whose record has a
    /// `departed_at`.
    departed: VecDeque<Address>,
    pub(super) connection: ConnectionCounters,
    /// What was observed for each wallet since the pump last took it, oldest first: `None` while
    /// not observing.
    pub(super) observations: Option<Vec<(Address, EventKind)>>,
}

#[derive(Default)]
struct PeerRecord {
    counters: PeerCounters,
    departed_at: Option<Instant>,
}

impl PeerLedger {
    /// `wallet` is held from `now`: a departed one resumes its counters, unless they expired.
    pub(super) fn hold(&mut self, wallet: Address, now: Instant) {
        self.expire(now);
        let record = self.records.entry(wallet).or_default();
        let Some(departed_at) = record.departed_at.take() else {
            return;
        };
        if now.saturating_duration_since(departed_at) >= DEPARTED_KEEP {
            record.counters = PeerCounters::default();
        }
        self.departed.retain(|held| *held != wallet);
    }

    /// `wallet` stopped being held at `now`.
    pub(super) fn depart(&mut self, wallet: Address, now: Instant) {
        let Some(record) = self.records.get_mut(&wallet) else {
            return;
        };
        if record.departed_at.replace(now).is_some() {
            self.departed.retain(|held| *held != wallet);
        }
        self.departed.push_back(wallet);
        self.expire(now);
        while self.departed.len() > MAX_DEPARTED {
            if let Some(oldest) = self.departed.pop_front() {
                self.records.remove(&oldest);
            }
        }
    }

    /// Drop the oldest departures that expired by `now`. Departures are recorded in order of the
    /// clock they were given, so the first one not expired ends the search; any later one that
    /// expired is left out of every read until it goes.
    fn expire(&mut self, now: Instant) {
        while let Some(oldest) = self.departed.front() {
            let expired = self.records.get(oldest).is_none_or(|record| {
                record
                    .departed_at
                    .is_none_or(|at| now.saturating_duration_since(at) >= DEPARTED_KEEP)
            });
            if !expired {
                break;
            }
            let oldest = *oldest;
            self.departed.pop_front();
            self.records.remove(&oldest);
        }
    }

    pub(super) fn counters_mut(&mut self, wallet: Address) -> Option<&mut PeerCounters> {
        self.records
            .get_mut(&wallet)
            .map(|record| &mut record.counters)
    }

    /// `wallet`'s subject `subject_id` left, or its id went to another wallet, at `now`.
    pub(super) fn leave(&mut self, wallet: Address, subject_id: u32, now: Instant) {
        self.depart(wallet, now);
        self.note(wallet, || EventKind::PeerLeft { subject_id });
    }

    /// `delta`, for `wallet`'s subject, came ahead of `held_seq`, the sequence held.
    pub(super) fn count_gap(
        &mut self,
        wallet: Address,
        held_seq: u32,
        delta: &pulse::PlayerStateDeltaTier0,
    ) {
        self.connection.sequence_gaps += 1;
        if let Some(counters) = self.counters_mut(wallet) {
            bump(&mut counters.sequence_gaps);
        }
        self.note(wallet, || EventKind::SequenceGap {
            subject_id: delta.subject_id,
            held_seq,
            baseline_seq: delta.baseline_seq,
            new_seq: delta.new_seq,
        });
    }

    /// A probe went for `wallet`'s subject `subject_id`, asking from `known_seq`.
    pub(super) fn count_probe(&mut self, wallet: Address, subject_id: u32, known_seq: u32) {
        if let Some(counters) = self.counters_mut(wallet) {
            bump(&mut counters.probes_sent);
        }
        self.note(wallet, || EventKind::ProbeSent {
            subject_id,
            known_seq,
        });
    }

    /// While observing, buffer the observation `kind` builds for `wallet`: it is built only then.
    fn note(&mut self, wallet: Address, kind: impl FnOnce() -> EventKind) {
        if let Some(observations) = &mut self.observations {
            observations.push((wallet, kind()));
        }
    }

    fn counters(&self, wallet: Address) -> PeerCounters {
        self.records
            .get(&wallet)
            .map(|record| record.counters)
            .unwrap_or_default()
    }

    /// The counters of `wallet` if it departed less than [`DEPARTED_KEEP`] before `now`.
    fn departed_counters(&self, wallet: Address, now: Instant) -> Option<PeerCounters> {
        let record = self.records.get(&wallet)?;
        let at = record.departed_at?;
        (now.saturating_duration_since(at) < DEPARTED_KEEP).then_some(record.counters)
    }
}

fn bump(counter: &mut u32) {
    *counter = counter.saturating_add(1);
}

fn millis(duration: Duration) -> u64 {
    duration.as_millis().try_into().unwrap_or(u64::MAX)
}

impl PulseDecoder {
    /// Every peer held, ordered by wallet, then every peer departed within the last
    /// [`DEPARTED_KEEP`], ordered by wallet.
    pub(crate) fn peers(&self, now: Instant) -> Vec<PeerSnapshot> {
        let mut held: Vec<Address> = self.wallets.keys().copied().collect();
        held.sort_unstable();
        let mut departed: Vec<Address> = self.ledger.departed.iter().copied().collect();
        departed.sort_unstable();
        held.into_iter()
            .chain(departed)
            .filter_map(|wallet| self.peer(wallet, now))
            .collect()
    }

    /// `wallet` as held, or as it departed within the last [`DEPARTED_KEEP`].
    pub(crate) fn peer(&self, wallet: Address, now: Instant) -> Option<PeerSnapshot> {
        let held = self
            .wallets
            .get(&wallet)
            .and_then(|id| Some((*id, self.subjects.get(id)?)));
        let Some((subject_id, subject)) = held else {
            return Some(PeerSnapshot {
                wallet,
                present: false,
                subject_id: None,
                realm: None,
                parcel: None,
                profile_version: None,
                sequence: None,
                tick_age_ms: None,
                heard_ago_ms: None,
                pending_resync: None,
                probe_out_ms: None,
                emote: None,
                counters: self.ledger.departed_counters(wallet, now)?,
            });
        };
        Some(self.held_snapshot(subject_id, subject, now))
    }

    fn held_snapshot(&self, subject_id: u32, subject: &Subject, now: Instant) -> PeerSnapshot {
        let state = &subject.baseline;
        let parcel = self.grid.parcel_coords(
            self.grid
                .decode_to_world(state.parcel_index, state.position),
        );
        // Whole milliseconds, exact in an `f64` at any tick a server reaches.
        let whole_ms = |secs: f64| (secs * 1000.0).round().max(0.0) as u64;
        let newest_ms = self.connection_newest_secs.map(whole_ms);
        PeerSnapshot {
            wallet: subject.wallet,
            present: true,
            subject_id: Some(subject_id),
            realm: Some((&*subject.realm).into()),
            parcel: Some([parcel.x, parcel.y]),
            profile_version: Some(subject.profile_version),
            sequence: Some(subject.last_seq),
            tick_age_ms: newest_ms.map(|newest| newest.saturating_sub(whole_ms(subject.tick_secs))),
            heard_ago_ms: Some(millis(now.saturating_duration_since(subject.heard_at))),
            pending_resync: self
                .pending_resync
                .get(&subject_id)
                .map(|retry| PendingResync {
                    waited_ms: millis(now.saturating_duration_since(retry.requested_at)),
                    attempts: retry.attempts,
                }),
            probe_out_ms: subject
                .probed_at
                .map(|at| millis(now.saturating_duration_since(at))),
            emote: subject
                .emote
                .active
                .as_ref()
                .map(|(urn, _)| urn.as_str().into()),
            counters: self.ledger.counters(subject.wallet),
        }
    }

    pub(crate) fn connection_counters(&self) -> ConnectionCounters {
        self.ledger.connection
    }

    /// A frame from the server did not decode.
    pub(crate) fn count_undecodable(&mut self) {
        self.ledger.connection.undecodable += 1;
    }

    /// Start or stop observing what each peer goes through, for the diagnostics stream. Stopping
    /// drops whatever was buffered and frees the buffer; starting again keeps what is buffered.
    pub(crate) fn observe(&mut self, on: bool) {
        if on != self.ledger.observations.is_some() {
            self.ledger.observations = on.then(Vec::new);
        }
    }

    /// What was observed since the last call, oldest first, each with the wallet it is about.
    /// Empty while not observing.
    pub(crate) fn take_observations(&mut self) -> Vec<(Address, EventKind)> {
        self.ledger
            .observations
            .as_mut()
            .map(std::mem::take)
            .unwrap_or_default()
    }

    /// A state that came in took `subject_id` to `seq`, which released the resync requested at
    /// `requested_at`: it is observed as answered, `full` for a full state. The wait runs to when
    /// the transport read the state.
    pub(super) fn resync_answered(
        &mut self,
        subject_id: u32,
        seq: u32,
        requested_at: Instant,
        full: bool,
    ) {
        let Some(subject) = self.subjects.get(&subject_id) else {
            return;
        };
        let waited = self.received_at.saturating_duration_since(requested_at);
        self.ledger
            .note(subject.wallet, || EventKind::ResyncAnswered {
                subject_id,
                sequence: seq,
                waited_ms: millis(waited),
                full,
            });
    }

    /// A state that came in while no resync waited answered the probe sent at `sent_at`, with
    /// `subject_id` at `seq`: a delta, or a full state, newer than the one held or not. The wait
    /// runs to when the transport read the state.
    pub(super) fn probe_answered(&mut self, subject_id: u32, seq: u32, sent_at: Instant) {
        let Some(subject) = self.subjects.get(&subject_id) else {
            return;
        };
        let waited = self.received_at.saturating_duration_since(sent_at);
        self.ledger
            .note(subject.wallet, || EventKind::ProbeAnswered {
                subject_id,
                sequence: seq,
                waited_ms: millis(waited),
            });
    }

    /// Count what the decoder emitted against the wallets it is about: every movement state by
    /// its kind, and every emote, profile, leave and resync request. While observing, what is
    /// counted is observed too ([`Self::observation`]).
    pub(super) fn tally(&mut self, events: &[PulseEvent]) {
        for event in events {
            let wallet = match event {
                PulseEvent::Movement { address, .. }
                | PulseEvent::Left { address }
                | PulseEvent::ProfileVersion { address, .. }
                | PulseEvent::EmoteStart { address, .. }
                | PulseEvent::EmoteStop { address, .. } => *address,
                PulseEvent::Resync(request) => match self.subjects.get(&request.subject_id) {
                    Some(subject) => subject.wallet,
                    None => continue,
                },
                // A join is counted from its movement (`PulseSampleKind::Join`): a `Joined` also
                // announces a held subject's teleport into another realm.
                PulseEvent::Joined { .. } | PulseEvent::Connected { .. } => continue,
            };
            // A newer session that joined in another realm takes the wallet out of the realm it
            // left, and the wallet is still held: no departure.
            if matches!(event, PulseEvent::Left { .. }) && self.wallets.contains_key(&wallet) {
                continue;
            }
            let Some(counters) = self.ledger.counters_mut(wallet) else {
                continue;
            };
            let counter = match event {
                PulseEvent::Movement { receipt, .. } => match receipt.kind {
                    PulseSampleKind::Delta => &mut counters.deltas_applied,
                    PulseSampleKind::ResyncReply => &mut counters.resync_replies,
                    PulseSampleKind::Full => &mut counters.full_states_applied,
                    PulseSampleKind::Teleport => &mut counters.teleports,
                    PulseSampleKind::Join => &mut counters.joins,
                    PulseSampleKind::Replay => &mut counters.replays,
                    // A scene-animation change's own movement, out of a state already counted.
                    PulseSampleKind::Change => continue,
                },
                PulseEvent::Left { .. } => &mut counters.leaves,
                PulseEvent::ProfileVersion { .. } => &mut counters.profile_announcements,
                PulseEvent::EmoteStart { .. } => &mut counters.emote_starts,
                PulseEvent::EmoteStop { .. } => &mut counters.emote_stops,
                PulseEvent::Resync(_) => &mut counters.resyncs_requested,
                PulseEvent::Joined { .. } | PulseEvent::Connected { .. } => continue,
            };
            bump(counter);
            if let Some(kind) = self.observation(event) {
                self.ledger.note(wallet, || kind);
            }
        }
    }

    /// What a counted `event` shows the diagnostics stream, while observing: a join, a teleport,
    /// a resync request (with the attempt it is), an emote's start or stop, a profile
    /// announcement. A leave is observed where its subject is removed, as its id is gone here.
    fn observation(&self, event: &PulseEvent) -> Option<EventKind> {
        self.ledger.observations.as_ref()?;
        let subject_of = |address: &Address| self.wallets.get(address).copied();
        Some(match event {
            PulseEvent::Movement {
                address,
                movement,
                realm,
                receipt,
                ..
            } => match receipt.kind {
                PulseSampleKind::Join => {
                    let subject_id = subject_of(address)?;
                    let parcel = self.grid.parcel_coords(Vec3::new(
                        movement.position_x,
                        movement.position_y,
                        movement.position_z,
                    ));
                    EventKind::PeerJoined {
                        subject_id,
                        realm: (**realm).into(),
                        parcel: [parcel.x, parcel.y],
                        profile_version: self.subjects.get(&subject_id)?.profile_version,
                    }
                }
                PulseSampleKind::Teleport => EventKind::PeerTeleported {
                    subject_id: subject_of(address)?,
                    realm: (**realm).into(),
                },
                _ => return None,
            },
            PulseEvent::Resync(request) => EventKind::ResyncRequested {
                subject_id: request.subject_id,
                known_seq: request.known_seq,
                attempt: self
                    .pending_resync
                    .get(&request.subject_id)
                    .map_or(1, |retry| retry.attempts),
            },
            PulseEvent::EmoteStart { address, urn, .. } => EventKind::EmoteStarted {
                subject_id: subject_of(address)?,
                urn: urn.as_str().into(),
            },
            PulseEvent::EmoteStop {
                address, completed, ..
            } => EventKind::EmoteStopped {
                subject_id: subject_of(address)?,
                completed: *completed,
            },
            PulseEvent::ProfileVersion {
                address, version, ..
            } => EventKind::ProfileVersionAnnounced {
                subject_id: subject_of(address)?,
                version: *version,
            },
            PulseEvent::Left { .. } | PulseEvent::Joined { .. } | PulseEvent::Connected { .. } => {
                return None
            }
        })
    }
}
