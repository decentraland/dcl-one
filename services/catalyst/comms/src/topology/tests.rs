//! Online status against a hand-built population view and a manual clock.
use super::*;
use crate::population::Clock;
use crate::protocol::bus::statistics::{Member, Snapshot};

struct ManualClock {
    base: std::time::Instant,
    offset: Mutex<Duration>,
}
impl ManualClock {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            base: std::time::Instant::now(),
            offset: Mutex::new(Duration::ZERO),
        })
    }
    /// Moves the view's clock and tokio's together, as one wall of time.
    async fn advance(&self, by: Duration) {
        *self.offset.lock() += by;
        tokio::time::advance(by).await;
    }
}
impl Clock for ManualClock {
    fn now(&self) -> std::time::Instant {
        self.base + *self.offset.lock()
    }
}

fn wallet(n: u64) -> String {
    format!("0x{n:040x}")
}
fn member(n: u64, realm: Option<&str>, parcel: Option<(i32, i32)>) -> Member {
    Member {
        wallet: wallet(n).into(),
        realm: realm.map(Into::into),
        position: [0.0; 3],
        parcel,
        updated_ms: 0,
    }
}
fn snapshot(members: Vec<Member>) -> Snapshot {
    Snapshot {
        members,
        ..Snapshot::default()
    }
}
struct Rig {
    clock: Arc<ManualClock>,
    view: Arc<View>,
    topology: Topology,
}
fn rig() -> Rig {
    let clock = ManualClock::new();
    let view = Arc::new(View::with_clock("main", clock.clone()));
    Rig {
        topology: Topology::new(view.clone()),
        clock,
        view,
    }
}
fn online(topology: &Topology, n: u64) -> bool {
    topology.snapshot().is_online(&wallet(n))
}

#[tokio::test(start_paused = true)]
async fn nobody_is_online_before_the_view_has_received_anything() {
    let rig = rig();
    assert!(rig.topology.snapshot().wallets.is_empty());
    assert!(!online(&rig.topology, 1));
    assert_eq!(rig.topology.snapshot().expires_at(), None);
}

#[tokio::test(start_paused = true)]
async fn a_genesis_a_world_and_an_unplaced_member_are_online() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![
            member(1, Some("main"), Some((0, 0))),
            member(2, Some("foo.dcl.eth"), Some((3, 4))),
            member(3, Some("foo.dcl.eth"), None),
            member(4, None, None),
            member(5, Some("some-preview-realm"), None),
        ]),
        rig.clock.now(),
    );
    for n in 1..=5 {
        assert!(online(&rig.topology, n), "member {n}");
    }
    assert!(
        rig.topology
            .snapshot()
            .is_online(&wallet(2).to_ascii_uppercase().replace("0X", "0x")),
        "the lookup is case-insensitive"
    );
}

#[tokio::test(start_paused = true)]
async fn a_wallet_that_left_is_offline_and_the_others_stay() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![
            member(1, Some("main"), Some((0, 0))),
            member(2, Some("foo.dcl.eth"), None),
        ]),
        rig.clock.now(),
    );
    let before = rig.topology.snapshot();
    assert!(before.is_online(&wallet(1)) && before.is_online(&wallet(2)));

    rig.view
        .apply_members(1, &[], &[wallet(1)], rig.clock.now());
    let after = rig.topology.snapshot();
    assert!(!after.is_online(&wallet(1)));
    assert!(after.is_online(&wallet(2)));
    assert!(after.generation > before.generation);
    assert!(
        !rig.topology
            .queued_status_is_current(before.generation, &wallet(1), true)
    );
    assert!(
        rig.topology
            .queued_status_is_current(before.generation, &wallet(2), true)
    );
}

#[tokio::test(start_paused = true)]
async fn a_participant_the_view_does_not_hold_is_not_online() {
    // A LiveKit participant (a Cast watcher, a voice-only identity, a World visitor that
    // never opened a Pulse session) is not in the view, whatever any room says.
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), Some((0, 0)))]),
        rig.clock.now(),
    );
    let snapshot = rig.topology.snapshot();
    assert!(!snapshot.is_online(&wallet(9)));
    for identity in [
        "authoritative-server",
        "stream:room:1",
        "watch:room:1",
        "",
        "0x",
    ] {
        assert!(!snapshot.is_online(identity), "{identity:?}");
    }
    assert_eq!(snapshot.wallets.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_repeated_checkpoint_changes_nothing_and_wakes_nobody_twice_for_one_set() {
    let rig = rig();
    let members = vec![member(1, Some("main"), Some((0, 0)))];
    rig.view
        .replace(&snapshot(members.clone()), rig.clock.now());
    let first = rig.topology.snapshot();
    rig.view.replace(&snapshot(members), rig.clock.now());
    let second = rig.topology.snapshot();
    assert_eq!(second.generation, first.generation);
    assert!(Arc::ptr_eq(&first.wallets, &second.wallets));
    // Moving inside the member record (same wallet) is no change of the set either.
    rig.view.apply_members(
        2,
        &[member(1, Some("main"), Some((5, 5)))],
        &[],
        rig.clock.now(),
    );
    assert_eq!(rig.topology.snapshot().generation, first.generation);
}

#[tokio::test(start_paused = true)]
async fn a_member_change_wakes_the_worker_and_a_bare_receipt_does_not() {
    let rig = rig();
    let mut changes = rig.topology.changes();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), None)]),
        rig.clock.now(),
    );
    assert!(changes.has_changed().unwrap());
    changes.mark_unchanged();
    rig.view.touch(rig.clock.now());
    assert!(!changes.has_changed().unwrap());
    rig.view
        .apply_members(1, &[member(2, Some("main"), None)], &[], rig.clock.now());
    assert!(changes.has_changed().unwrap());
}

#[tokio::test(start_paused = true)]
async fn a_bare_receipt_after_the_cutoff_wakes_the_worker_and_serves_the_last_state_again() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), None)]),
        rig.clock.now(),
    );
    rig.clock
        .advance(STALE_WITHIN + UNAVAILABLE_HOLD + Duration::from_secs(1))
        .await;
    assert!(!online(&rig.topology, 1), "cut off: nobody is online");
    let mut changes = rig.topology.changes();
    changes.mark_unchanged();
    // The stream returns with a checkpoint-less receipt (a heartbeat): the members are the
    // ones the view still holds, and the worker, parked with no deadline, must hear of it.
    rig.view.touch(rig.clock.now());
    assert!(changes.has_changed().unwrap());
    assert!(online(&rig.topology, 1));
}

#[tokio::test(start_paused = true)]
async fn a_stale_view_serves_the_last_state() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), Some((0, 0)))]),
        rig.clock.now(),
    );
    // A gap makes the view stale, however recent the update.
    rig.view.open_gap();
    assert_eq!(rig.view.state(), crate::population::State::Stale);
    assert!(online(&rig.topology, 1));
    rig.clock.advance(STALE_WITHIN).await;
    assert_eq!(rig.view.state(), crate::population::State::Stale);
    assert!(online(&rig.topology, 1));
}

#[tokio::test(start_paused = true)]
async fn an_unavailable_view_holds_the_last_state_for_five_minutes_then_nobody_is_online() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), Some((0, 0)))]),
        rig.clock.now(),
    );
    let live = rig.topology.snapshot();
    assert!(live.is_online(&wallet(1)));
    assert_eq!(
        live.expires_at(),
        Some(Instant::now() + STALE_WITHIN + UNAVAILABLE_HOLD + Duration::from_millis(1)),
        "the hold ends five minutes after the view turns unavailable"
    );

    // Unavailable from just past the stale window: the last state still stands.
    rig.clock
        .advance(STALE_WITHIN + Duration::from_secs(1))
        .await;
    assert_eq!(rig.view.state(), crate::population::State::Unavailable);
    let outage = rig.topology.snapshot();
    assert!(outage.is_online(&wallet(1)), "nobody is flipped offline");
    assert_eq!(outage.generation, live.generation, "and no event is owed");

    rig.clock
        .advance(UNAVAILABLE_HOLD - Duration::from_secs(1))
        .await;
    assert!(online(&rig.topology, 1), "the hold's own bound still holds");
    rig.clock.advance(Duration::from_millis(1)).await;
    let cut = rig.topology.snapshot();
    assert!(!cut.is_online(&wallet(1)), "too old to call anyone online");
    assert!(cut.generation > live.generation);
    assert_eq!(cut.expires_at(), None);

    // The stream coming back restores the members through ordinary transitions.
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), Some((0, 0)))]),
        rig.clock.now(),
    );
    assert!(online(&rig.topology, 1));
}

#[tokio::test(start_paused = true)]
async fn a_recovery_inside_the_hold_changes_only_what_differs() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![
            member(1, Some("main"), None),
            member(2, Some("main"), None),
        ]),
        rig.clock.now(),
    );
    let before = rig.topology.snapshot();
    rig.clock.advance(Duration::from_secs(120)).await;
    assert!(online(&rig.topology, 1) && online(&rig.topology, 2));
    rig.view.replace(
        &snapshot(vec![
            member(2, Some("main"), None),
            member(3, Some("main"), None),
        ]),
        rig.clock.now(),
    );
    let after = rig.topology.snapshot();
    assert!(!after.is_online(&wallet(1)));
    assert!(after.is_online(&wallet(2)) && after.is_online(&wallet(3)));
    assert!(after.generation > before.generation);
}

#[tokio::test(start_paused = true)]
async fn a_producer_replacement_holds_the_previous_members_for_thirty_seconds() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![
            member(1, Some("main"), None),
            member(2, Some("main"), None),
        ]),
        rig.clock.now(),
    );
    let before = rig.topology.snapshot();
    rig.clock.advance(Duration::from_secs(3)).await;

    // Pulse restarts: the new producer's first snapshot holds one early reconnector.
    rig.view.producer_replaced();
    rig.view.replace(
        &snapshot(vec![member(2, Some("main"), None)]),
        rig.clock.now(),
    );
    let grace = rig.topology.snapshot();
    assert!(
        grace.is_online(&wallet(1)),
        "still reconnecting, not flipped"
    );
    assert!(grace.is_online(&wallet(2)));
    assert_eq!(grace.generation, before.generation, "no transition at all");
    assert_eq!(
        grace.expires_at(),
        Some(Instant::now() + PRODUCER_GRACE + Duration::from_millis(1))
    );

    // A newcomer appears at once.
    rig.clock.advance(Duration::from_secs(10)).await;
    rig.view.replace(
        &snapshot(vec![
            member(2, Some("main"), None),
            member(3, Some("main"), None),
        ]),
        rig.clock.now(),
    );
    assert!(online(&rig.topology, 3) && online(&rig.topology, 1));

    // The grace ends: whoever has not come back goes offline.
    rig.clock
        .advance(PRODUCER_GRACE - Duration::from_secs(10))
        .await;
    assert!(
        online(&rig.topology, 1),
        "the grace's own bound still holds"
    );
    rig.clock.advance(Duration::from_millis(1)).await;
    let after = rig.topology.snapshot();
    assert!(!after.is_online(&wallet(1)));
    assert!(after.is_online(&wallet(2)) && after.is_online(&wallet(3)));
    assert!(after.generation > grace.generation);
}

#[tokio::test(start_paused = true)]
async fn the_first_producer_is_no_replacement() {
    let rig = rig();
    rig.view.producer_replaced();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), None)]),
        rig.clock.now(),
    );
    rig.view.replace(&snapshot(vec![]), rig.clock.now());
    assert!(!online(&rig.topology, 1), "no previous members to hold");
}

#[tokio::test(start_paused = true)]
async fn the_deadline_moves_later_with_each_update() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), Some((0, 0)))]),
        rig.clock.now(),
    );
    let first = rig.topology.snapshot().expires_at().unwrap();
    rig.clock.advance(Duration::from_secs(20)).await;
    rig.view.touch(rig.clock.now());
    let later = rig.topology.snapshot().expires_at().unwrap();
    assert_eq!(later, first + Duration::from_secs(20));

    let held = rig.topology.snapshot();
    rig.clock
        .advance(STALE_WITHIN + UNAVAILABLE_HOLD + Duration::from_secs(1))
        .await;
    assert!(
        held.is_online(&wallet(1)),
        "a held snapshot does not change"
    );
    assert!(!online(&rig.topology, 1));
}

#[tokio::test(start_paused = true)]
async fn publication_uses_the_wallet_status_after_unrelated_changes() {
    let rig = rig();
    rig.view.replace(
        &snapshot(vec![member(1, Some("main"), None)]),
        rig.clock.now(),
    );
    let generation = rig.topology.snapshot().generation;
    rig.view.apply_members(
        1,
        &[member(2, Some("foo.dcl.eth"), None)],
        &[],
        rig.clock.now(),
    );
    let current = rig.topology.snapshot().generation;
    assert!(current > generation);

    let mut delivered = false;
    assert!(
        rig.topology
            .deliver_if_current(generation, &wallet(1), true, || delivered = true)
    );
    assert!(delivered);
    assert!(
        !rig.topology
            .deliver_if_current(current + 1, &wallet(1), true, || panic!("future delivery"))
    );

    rig.view
        .apply_members(2, &[], &[wallet(1)], rig.clock.now());
    assert!(
        !rig.topology
            .deliver_if_current(generation, &wallet(1), true, || panic!("stale delivery"))
    );
}

#[tokio::test(start_paused = true)]
async fn the_test_helper_replaces_the_member_set() {
    let topology = Topology::default();
    let (a, b) = (wallet(1), wallet(2));
    topology.set_members_for_tests([a.as_str(), b.as_str(), "not-a-wallet"]);
    assert_eq!(topology.snapshot().wallets.len(), 2);
    topology.set_members_for_tests([b.as_str()]);
    let snapshot = topology.snapshot();
    assert!(!snapshot.is_online(&a) && snapshot.is_online(&b));
}

#[tokio::test(start_paused = true)]
async fn the_wallets_that_left_are_taken_once_also_when_they_came_back() {
    let topology = Topology::on_tokio_clock_for_tests();
    let present = |ns: &[u64]| {
        let wallets: Vec<_> = ns.iter().map(|n| wallet(*n)).collect();
        topology.set_members_for_tests(wallets.iter().map(String::as_str));
        topology.snapshot()
    };
    present(&[1, 2]);
    present(&[1, 3]);
    present(&[1, 2]);
    let (now, left) = topology.take_changes();
    assert_eq!(*now.wallets, BTreeSet::from([wallet(1), wallet(2)]));
    assert_eq!(left, BTreeSet::from([wallet(2), wallet(3)]));
    assert!(topology.take_changes().1.is_empty());
}
