//! Pulse-owned statistics: the native member table, the island topology and the discovery
//! beacon. The member table comes only from Pulse's own sessions (see `Statistics::members`).
use crate::protocol::bus::statistics::{Change, Member, Snapshot, Update};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

/// What a wallet's last published `Members` record said: the two fields whose change is
/// worth a change record. `seen` is the pass that last listed the wallet.
struct Published {
    realm: Option<Arc<str>>,
    parcel: Option<(i32, i32)>,
    seen: u64,
}

/// The state Pulse publishes on the statistics stream, with its revisioned change backlog.
#[derive(Default)]
pub struct Statistics {
    islands: Vec<u8>,
    discovery: Vec<u8>,
    revision: u64,
    /// Each queued change with its accounted size, computed once when queued.
    changes: VecDeque<(Update, usize)>,
    checkpoint: Option<Update>,
    pending_bytes: usize,
    /// Whether the producer has sent its first update, so a later snapshot is a recovery.
    started: bool,
    recovery: bool,
    /// Every current member with its current position, as of the last member pass.
    members: Vec<Member>,
    members_taken_at_ms: i64,
    published: HashMap<Arc<str>, Published>,
    member_pass: u64,
}
impl Statistics {
    pub fn new() -> Self {
        crate::pulse::metrics::register_statistics_capacity_series();
        Self::default()
    }
    fn changed(&mut self, change: Change) {
        self.revision = self
            .revision
            .checked_add(1)
            .expect("statistics revision exhausted");
        if self.recovery {
            return;
        }
        let bytes = change_bytes(&change);
        if self.changes.len() >= 4096 || self.pending_bytes.saturating_add(bytes) > 8 * 1024 * 1024
        {
            self.require_recovery();
            crate::pulse::metrics::statistics_forced_recovery(
                crate::pulse::metrics::RECOVERY_BACKLOG,
            );
            tracing::warn!("statistics change backlog exceeded; complete recovery required");
            return;
        }
        self.pending_bytes += bytes;
        self.changes.push_back((
            Update::Change {
                revision: self.revision,
                change,
            },
            bytes,
        ));
    }
    /// Whether an update was produced before; the first snapshot is a cold start, not a
    /// recovery.
    pub fn has_started(&self) -> bool {
        self.started
    }
    pub fn mark_started(&mut self) {
        self.started = true;
    }
    pub fn require_recovery(&mut self) {
        self.changes.clear();
        self.checkpoint = None;
        self.pending_bytes = 0;
        self.recovery = true;
    }
    pub fn next_update(&mut self, full: bool) -> Option<Update> {
        if self.recovery {
            self.recovery = false;
            return Some(Update::Snapshot {
                revision: self.revision,
                state: self.snapshot(),
            });
        }
        if full && self.checkpoint.is_none() {
            self.checkpoint = Some(Update::Snapshot {
                revision: self.revision,
                state: self.snapshot(),
            });
        }
        // Capture once, drain its finite prefix, then publish that exact state.
        // Later arrivals cannot replace or postpone an outstanding checkpoint.
        if let Some(checkpoint) = &self.checkpoint
            && self
                .changes
                .front()
                .is_none_or(|(next, _)| next.revision() > checkpoint.revision())
        {
            return self.checkpoint.take();
        }
        let (update, bytes) = self.changes.pop_front()?;
        self.pending_bytes -= bytes;
        Some(update)
    }
    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            islands: self.islands.clone(),
            discovery: self.discovery.clone(),
            members: self.members.clone(),
            taken_at_ms: self.members_taken_at_ms,
        }
    }
    /// One member pass: `current` is every native member now, one record per wallet, each with
    /// its current position and `taken_at_ms` as `updated_ms`.
    ///
    /// Records at most one `Change::Members`. A wallet is an upsert when it is new or its realm
    /// or parcel differs from its last published record, and a remove when it was published and
    /// is no longer listed. Movement inside a parcel changes nothing here; the next snapshot
    /// carries the position. A pass with nothing to report records nothing, so a steady crowd
    /// never fills the change backlog.
    ///
    /// `current` is ordered by wallet here, one record per wallet (the first of a duplicate
    /// is kept), so a snapshot lists every wallet once and applying changes in any order gives
    /// one result. Returns whether a change was recorded.
    pub fn members(&mut self, taken_at_ms: i64, current: Vec<Member>) -> bool {
        let current = sorted_members(current);
        self.member_pass = self.member_pass.wrapping_add(1);
        let pass = self.member_pass;
        let mut upserts = Vec::new();
        for member in &current {
            let changed = match self.published.get_mut(&member.wallet) {
                Some(last) => {
                    last.seen = pass;
                    let changed = last.realm != member.realm || last.parcel != member.parcel;
                    if changed {
                        last.realm.clone_from(&member.realm);
                        last.parcel = member.parcel;
                    }
                    changed
                }
                None => {
                    self.published.insert(
                        member.wallet.clone(),
                        Published {
                            realm: member.realm.clone(),
                            parcel: member.parcel,
                            seen: pass,
                        },
                    );
                    true
                }
            };
            if changed {
                upserts.push(member.clone());
            }
        }
        let mut removes = Vec::new();
        self.published.retain(|wallet, last| {
            let kept = last.seen == pass;
            if !kept {
                removes.push(wallet.to_string());
            }
            kept
        });
        removes.sort_unstable();
        crate::pulse::metrics::statistics_members(current.len());
        self.members = current;
        self.members_taken_at_ms = taken_at_ms;
        if upserts.is_empty() && removes.is_empty() {
            return false;
        }
        self.changed(Change::Members {
            taken_at_ms,
            upserts,
            removes,
        });
        true
    }
    pub fn topology(&mut self, bytes: Vec<u8>) {
        if self.islands != bytes {
            self.islands = bytes.clone();
            self.changed(Change::Islands(bytes));
        }
    }
    pub fn discovery(&mut self, bytes: Vec<u8>) {
        if self.discovery != bytes {
            self.discovery = bytes.clone();
            self.changed(Change::Discovery(bytes));
        }
    }
}
/// Orders one pass's members by wallet and keeps the first record of each wallet.
fn sorted_members(mut members: Vec<Member>) -> Vec<Member> {
    members.sort_by(|a, b| a.wallet.cmp(&b.wallet));
    members.dedup_by(|a, b| a.wallet == b.wallet);
    members
}
/// The `Change::Members` wrapper: its tag, `taken_at_ms` and the two list brackets. A member is
/// counted at its encoded size, so the budget is not below what the readers receive
/// (`a_members_change_is_never_sized_below_its_encoding`).
const MEMBERS_CHANGE_OVERHEAD: usize = 96;

fn change_bytes(change: &Change) -> usize {
    match change {
        Change::Islands(bytes) | Change::Discovery(bytes) => bytes.len(),
        Change::Members {
            upserts, removes, ..
        } => {
            MEMBERS_CHANGE_OVERHEAD
                + upserts
                    .iter()
                    .map(|member| {
                        // The size the record has on the wire (plus its separator), so the
                        // backlog budget tracks what the readers actually receive.
                        serde_json::to_vec(member).map_or_else(
                            |_| {
                                member.wallet.len()
                                    + member.realm.as_ref().map_or(0, |realm| realm.len())
                                    + 192
                            },
                            |encoded| encoded.len() + 1,
                        )
                    })
                    .sum::<usize>()
                // A removal is sized like an upsert: its encoding plus the separator.
                + removes
                    .iter()
                    .map(|wallet| serde_json::to_vec(wallet).map_or(wallet.len() + 3, |e| e.len() + 1))
                    .sum::<usize>()
        }
    }
}
#[cfg(test)]
#[allow(
    clippy::cast_possible_wrap,
    reason = "test fixtures use small literal values"
)]
mod tests {
    use super::*;
    #[test]
    fn a_members_change_is_never_sized_below_its_encoding() {
        let worst = |wallet: &str, realm: Option<&str>| crate::protocol::bus::statistics::Member {
            wallet: wallet.into(),
            realm: realm.map(Into::into),
            position: [f64::MIN, -1e300, f64::MAX],
            parcel: Some((i32::MIN, i32::MIN)),
            updated_ms: i64::MIN,
        };
        let wallet = "0x00000000000000000000000000000000000000a1";
        for realm in [None, Some("main"), Some("\u{1}\"\\\u{1F600}")] {
            let change = Change::Members {
                taken_at_ms: i64::MIN,
                upserts: vec![worst(wallet, realm)],
                removes: vec![wallet.into(), wallet.into()],
            };
            let encoded = serde_json::to_vec(&change).unwrap().len();
            assert!(change_bytes(&change) >= encoded, "{realm:?}");
        }
        let empty = Change::Members {
            taken_at_ms: i64::MIN,
            upserts: vec![],
            removes: vec![],
        };
        assert!(change_bytes(&empty) >= serde_json::to_vec(&empty).unwrap().len());
    }
    #[test]
    fn draining_changes_releases_bytes_while_the_backlog_stays_nonempty() {
        let mut stats = Statistics::default();
        let size = 1024 * 1024;
        stats.topology(vec![1; size]);
        stats.discovery(vec![2; size]);
        for value in 3..24 {
            assert!(matches!(
                stats.next_update(false),
                Some(Update::Change { .. })
            ));
            assert_eq!(stats.pending_bytes, size);
            stats.topology(vec![value; size]);
            assert!(
                !stats.recovery,
                "drained traffic must not exhaust the backlog budget"
            );
            assert_eq!(stats.pending_bytes, 2 * size);
        }
        while stats.next_update(false).is_some() {}
        assert_eq!(stats.pending_bytes, 0);
    }

    #[test]
    fn overflow_and_failed_transfer_discard_pending_checkpoint_for_complete_recovery() {
        for overflow in [false, true] {
            let mut stats = Statistics::default();
            stats.topology(vec![1]);
            stats.discovery(vec![2]);
            assert!(matches!(
                stats.next_update(true),
                Some(Update::Change { revision: 1, .. })
            ));
            assert!(stats.checkpoint.is_some());
            let last = if overflow {
                for value in 3..=4100_u32 {
                    stats.topology(value.to_le_bytes().to_vec());
                }
                4100_u32.to_le_bytes().to_vec()
            } else {
                stats.require_recovery();
                stats.topology(vec![3]);
                vec![3]
            };
            assert!(stats.checkpoint.is_none());
            assert!(stats.changes.is_empty());
            let Some(Update::Snapshot { revision, state }) = stats.next_update(false) else {
                panic!("interrupted checkpoint must be replaced by complete recovery")
            };
            assert_eq!(revision, if overflow { 4100 } else { 3 });
            assert_eq!(state.islands, last);
            assert_eq!(state.discovery, vec![2]);
            assert!(stats.next_update(false).is_none());
        }
    }
    #[test]
    fn backlog_recovery_sends_the_complete_state_once() {
        let mut stats = Statistics::default();
        for value in 1..=5000_u32 {
            stats.topology(value.to_le_bytes().to_vec());
        }
        assert!(stats.recovery);
        assert!(stats.changes.is_empty());
        let state = stats.snapshot();
        assert!(
            matches!(stats.next_update(false), Some(Update::Snapshot { revision: 5000, state: recovered }) if recovered == state)
        );
        assert!(stats.next_update(false).is_none());
    }
    #[test]
    fn topology_and_discovery_do_not_enrich_population() {
        let mut stats = Statistics::default();
        stats.topology(vec![1, 2, 3]);
        stats.discovery(vec![4, 5]);
        assert_eq!(
            stats.snapshot(),
            Snapshot {
                islands: vec![1, 2, 3],
                discovery: vec![4, 5],
                ..Default::default()
            }
        );
    }

    fn wallet(number: usize) -> String {
        format!("0x{number:040x}")
    }
    fn member(
        number: usize,
        realm: Option<&str>,
        parcel: Option<(i32, i32)>,
        x: f64,
        updated_ms: i64,
    ) -> Member {
        Member {
            wallet: wallet(number).into(),
            realm: realm.map(Into::into),
            position: [x, 0.0, 0.0],
            parcel,
            updated_ms,
        }
    }
    /// The one `Members` change the next update carries, as (upserted, removed) wallets.
    fn members_change(stats: &mut Statistics) -> Option<(Vec<String>, Vec<String>)> {
        match stats.next_update(false)? {
            Update::Change {
                change: Change::Members {
                    upserts, removes, ..
                },
                ..
            } => Some((
                upserts.into_iter().map(|m| m.wallet.to_string()).collect(),
                removes,
            )),
            other => panic!("expected a members change: {other:?}"),
        }
    }
    #[test]
    fn a_walk_inside_one_parcel_makes_no_change_and_a_crossing_makes_one_upsert() {
        let mut stats = Statistics::default();
        stats.members(1_000, vec![member(1, Some("r"), Some((0, 0)), 1.0, 1_000)]);
        assert_eq!(
            members_change(&mut stats),
            Some((vec![wallet(1)], vec![])),
            "a join is an upsert"
        );
        let revision = stats.revision;
        for step in 2..40_i32 {
            let at = f64::from(step) * 0.25;
            let now = i64::from(step) * 1_000;
            stats.members(now, vec![member(1, Some("r"), Some((0, 0)), at, now)]);
        }
        assert_eq!(
            stats.revision, revision,
            "walking inside a parcel records nothing"
        );
        assert!(stats.next_update(false).is_none());
        let walked = stats.snapshot();
        assert_eq!(walked.members[0].position, [9.75, 0.0, 0.0]);
        assert_eq!(walked.taken_at_ms, 39_000);
        stats.members(
            40_000,
            vec![member(1, Some("r"), Some((1, 0)), 16.5, 40_000)],
        );
        assert_eq!(members_change(&mut stats), Some((vec![wallet(1)], vec![])));
        assert!(stats.next_update(false).is_none(), "one change, not two");
        assert_eq!(stats.revision, revision + 1);
    }
    #[test]
    fn a_realm_change_and_a_leave_each_make_one_change() {
        let mut stats = Statistics::default();
        stats.members(
            1,
            vec![
                member(1, Some("a"), Some((0, 0)), 1.0, 1),
                member(2, Some("a"), Some((0, 0)), 1.0, 1),
            ],
        );
        assert_eq!(
            members_change(&mut stats),
            Some((vec![wallet(1), wallet(2)], vec![]))
        );
        stats.members(
            2,
            vec![
                member(1, Some("b"), Some((0, 0)), 1.0, 2),
                member(2, Some("a"), Some((0, 0)), 1.0, 2),
            ],
        );
        assert_eq!(
            members_change(&mut stats),
            Some((vec![wallet(1)], vec![])),
            "only the wallet that changed realm"
        );
        stats.members(3, vec![member(1, Some("b"), Some((0, 0)), 1.0, 3)]);
        assert_eq!(
            members_change(&mut stats),
            Some((vec![], vec![wallet(2)])),
            "a leave is one remove"
        );
        assert!(stats.next_update(false).is_none());
        assert_eq!(stats.snapshot().members.len(), 1);
        stats.members(4, vec![]);
        assert_eq!(members_change(&mut stats), Some((vec![], vec![wallet(1)])));
        stats.members(5, vec![]);
        assert!(
            stats.next_update(false).is_none(),
            "an empty pass after an empty pass records nothing"
        );
    }
    #[test]
    fn a_wallet_listed_twice_is_one_member() {
        let mut stats = Statistics::default();
        stats.members(
            1,
            vec![
                member(1, Some("r"), Some((0, 0)), 1.0, 1),
                member(1, Some("r"), Some((0, 0)), 2.0, 1),
            ],
        );
        assert_eq!(members_change(&mut stats), Some((vec![wallet(1)], vec![])));
        assert_eq!(stats.snapshot().members.len(), 1);
    }
    #[test]
    fn members_arriving_in_any_order_are_listed_by_wallet() {
        let mut stats = Statistics::default();
        stats.members(
            1,
            vec![
                member(3, Some("r"), Some((0, 0)), 0.0, 1),
                member(1, Some("r"), Some((0, 0)), 0.0, 1),
                member(2, Some("r"), Some((0, 0)), 0.0, 1),
            ],
        );
        let listed: Vec<String> = stats
            .snapshot()
            .members
            .iter()
            .map(|m| m.wallet.to_string())
            .collect();
        assert_eq!(listed, [wallet(1), wallet(2), wallet(3)]);
        assert_eq!(
            members_change(&mut stats),
            Some((vec![wallet(1), wallet(2), wallet(3)], vec![]))
        );
    }
    #[test]
    fn a_session_without_a_realm_is_present_with_none_and_the_snapshot_is_valid() {
        let mut stats = Statistics::default();
        stats.members(7, vec![member(3, None, None, 0.0, 7)]);
        let snapshot = stats.snapshot();
        assert_eq!(snapshot.members.len(), 1);
        assert_eq!(snapshot.members[0].realm, None);
        assert_eq!(snapshot.members[0].parcel, None);
        assert_eq!(snapshot.taken_at_ms, 7);
        let frames = crate::protocol::bus::statistics::frames(
            &snapshot,
            uuid::Uuid::nil(),
            1,
            crate::protocol::bus::statistics::MAX_FRAME_BYTES,
        )
        .unwrap();
        let mut assembler = crate::protocol::bus::statistics::Assembler::default();
        let received = frames
            .iter()
            .find_map(|frame| assembler.receive(frame))
            .expect("a snapshot with members passes the reader's validation");
        assert_eq!(received, snapshot);
    }
    #[test]
    fn four_thousand_passes_of_steady_movement_never_force_a_recovery() {
        let mut stats = Statistics::default();
        for pass in 0..4_200_i32 {
            let members = (0..50)
                .map(|number| {
                    member(
                        number,
                        Some("r"),
                        Some((i32::try_from(number).unwrap(), 0)),
                        // Always inside the same parcel: 0..16 m, moving every pass.
                        f64::from(pass % 16),
                        i64::from(pass),
                    )
                })
                .collect();
            stats.members(i64::from(pass), members);
            if pass == 0 {
                assert_eq!(members_change(&mut stats).unwrap().0.len(), 50);
            }
        }
        assert!(!stats.recovery);
        assert!(stats.changes.is_empty());
        assert_eq!(stats.pending_bytes, 0);
        assert_eq!(stats.revision, 1, "one change, for the joins");
        assert_eq!(stats.snapshot().members.len(), 50);
    }
    #[test]
    fn members_changes_count_in_the_backlog_and_a_parcel_flip_every_pass_forces_recovery() {
        let mut stats = Statistics::default();
        stats.members(0, vec![member(1, Some("r"), Some((0, 0)), 1.0, 0)]);
        let one = stats.pending_bytes;
        assert!(
            one > 0,
            "a members change is accounted in the backlog bytes"
        );
        for pass in 1..4_096_i32 {
            stats.members(
                i64::from(pass),
                vec![member(
                    1,
                    Some("r"),
                    Some((pass % 2, 0)),
                    1.0,
                    i64::from(pass),
                )],
            );
        }
        assert!(!stats.recovery);
        assert_eq!(stats.changes.len(), 4_096);
        stats.members(4_096, vec![member(1, Some("r"), Some((0, 0)), 1.0, 4_096)]);
        assert!(stats.recovery, "the 4097th queued change forces a recovery");
        assert!(stats.changes.is_empty());
        let Some(Update::Snapshot { state, .. }) = stats.next_update(false) else {
            panic!("recovery is a complete snapshot");
        };
        assert_eq!(
            state.members.len(),
            1,
            "the snapshot still carries the members"
        );
    }
    #[test]
    fn a_members_change_is_counted_at_its_encoded_size() {
        let mut stats = Statistics::default();
        let members: Vec<Member> = (0..20)
            .map(|number| {
                member(
                    number,
                    Some("realm.example"),
                    Some((-12, 34)),
                    1234.5679,
                    1_700_000_000_000,
                )
            })
            .collect();
        stats.members(1_700_000_000_000, members);
        let Some(Update::Change { change, .. }) = stats.changes.front().map(|(update, _)| update)
        else {
            panic!("one members change");
        };
        let encoded = serde_json::to_vec(change).unwrap().len();
        let counted = stats.pending_bytes;
        assert!(
            counted >= encoded * 9 / 10 && counted <= encoded * 11 / 10,
            "counted {counted} bytes against {encoded} encoded"
        );
    }
    #[test]
    fn a_checkpoint_carries_the_whole_member_table() {
        let mut stats = Statistics::default();
        stats.members(
            1,
            vec![
                member(1, Some("r"), Some((0, 0)), 1.0, 1),
                member(2, None, None, 0.0, 1),
            ],
        );
        // A steady pass records no change, yet a checkpoint must still list everyone.
        stats.members(
            2,
            vec![
                member(1, Some("r"), Some((0, 0)), 2.0, 2),
                member(2, None, None, 0.0, 2),
            ],
        );
        // The checkpoint follows the changes that were queued before it.
        let state = loop {
            match stats.next_update(true).expect("a checkpoint arrives") {
                Update::Snapshot { state, .. } => break state,
                Update::Change { .. } => {}
            }
        };
        assert_eq!(state.members.len(), 2);
        assert_eq!(state.members[0].position, [2.0, 0.0, 0.0]);
        assert_eq!(state.taken_at_ms, 2);
    }
    #[test]
    fn only_a_pass_that_records_a_change_reports_one() {
        let mut stats = Statistics::default();
        let one = || vec![member(1, Some("r"), Some((0, 0)), 1.0, 1)];
        assert!(stats.members(1, one()), "a join is a change");
        assert!(!stats.members(2, one()), "a steady pass records nothing");
        assert!(
            !stats.members(3, vec![member(1, Some("r"), Some((0, 0)), 9.0, 3)]),
            "movement inside a parcel records nothing"
        );
        assert!(stats.members(4, vec![]), "a leave is a change");
        assert!(!stats.members(5, vec![]));
    }
    #[test]
    fn sorted_members_orders_by_wallet_and_keeps_one_record_each() {
        let sorted = sorted_members(vec![
            member(3, Some("first"), None, 0.0, 1),
            member(1, None, None, 0.0, 1),
            member(3, Some("second"), None, 0.0, 1),
        ]);
        assert_eq!(
            sorted[1].realm.as_deref(),
            Some("first"),
            "the first record of a wallet is kept"
        );
        assert_eq!(
            sorted
                .iter()
                .map(|m| m.wallet.to_string())
                .collect::<Vec<_>>(),
            [wallet(1), wallet(3)]
        );
    }
    #[test]
    fn members_metrics_report_the_count_and_the_forced_recovery() {
        let rendered = crate::pulse::metrics::render_recorded(|| {
            let mut stats = Statistics::new();
            stats.members(
                0,
                vec![
                    member(1, Some("r"), Some((0, 0)), 0.0, 0),
                    member(2, None, None, 0.0, 0),
                ],
            );
            for pass in 1..=4_097_i32 {
                stats.members(
                    i64::from(pass),
                    vec![member(
                        1,
                        Some("r"),
                        Some((pass % 2, 0)),
                        0.0,
                        i64::from(pass),
                    )],
                );
            }
        });
        assert!(
            rendered.contains("pulse_statistics_members 1"),
            "{rendered}"
        );
        assert!(
            rendered.contains("pulse_statistics_forced_recoveries_total{reason=\"backlog\"} 1"),
            "{rendered}"
        );
    }
}
