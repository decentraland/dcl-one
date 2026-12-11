use super::*;
use crate::gatekeeper::bus::InProcessBus;
use crate::protocol::bus::statistics::{Change, Frames, SNAPSHOTS_SUBJECT, Update};
use crate::stats::Reader;

struct ManualClock {
    base: Instant,
    offset: Mutex<Duration>,
}
impl ManualClock {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            base: Instant::now(),
            offset: Mutex::new(Duration::ZERO),
        })
    }
    fn advance(&self, by: Duration) {
        *self.offset.lock() += by;
    }
}
impl Clock for ManualClock {
    fn now(&self) -> Instant {
        self.base + *self.offset.lock()
    }
}

fn wallet(n: u64) -> String {
    format!("0x{n:040x}")
}
fn member(n: u64, realm: Option<&str>, parcel: Option<(i32, i32)>) -> Member {
    Member {
        wallet: wallet(n),
        realm: realm.map(str::to_string),
        position: [0.0; 3],
        parcel,
        updated_ms: 1,
    }
}
fn snapshot(members: Vec<Member>, taken_at_ms: i64) -> Snapshot {
    Snapshot {
        members,
        taken_at_ms,
        ..Snapshot::default()
    }
}
fn world(name: &str) -> Realm {
    Realm::world(name).unwrap()
}

#[test]
fn classification_table() {
    let world_of = |key: &str| Some(Realm::World(key.to_string()));
    let table: &[(&str, &str, Option<Realm>)] = &[
        // Genesis is the node's realm name, matched exactly.
        ("main", "main", Some(Realm::Genesis)),
        ("alice", "alice", Some(Realm::Genesis)),
        // Without case, a shared name is not a World and not Genesis: Pulse keeps one
        // grid per exact realm string.
        ("MAIN", "main", None),
        ("Alice", "alice", None),
        // A World by its label (the stripped advertisement) or by its full name.
        ("foo", "main", world_of("foo.dcl.eth")),
        ("foo.dcl.eth", "main", world_of("foo.dcl.eth")),
        ("Foo.dcl.eth", "main", world_of("foo.dcl.eth")),
        ("FOO.DCL.ETH", "main", world_of("foo.dcl.eth")),
        ("FOO", "main", world_of("foo.dcl.eth")),
        ("alice.eth", "main", world_of("alice.eth")),
        ("Alice.ETH", "main", world_of("alice.eth")),
        // Collision: the bare spelling of a World named like Genesis is Genesis (not in this
        // table: it is the exact match above); its `.dcl.eth` spelling stays a World.
        ("main.dcl.eth", "main", world_of("main.dcl.eth")),
        ("alice", "main", world_of("alice.dcl.eth")),
        // Anything else is other.
        ("preview", "main", None),
        ("localpreview", "main", None),
        ("my-custom-realm", "main", None),
        ("localhost:8000", "main", None),
        ("two words", "main", None),
        ("", "main", None),
        // A bare `.eth` names no World, here and in `Realm::world`.
        (".eth", "main", None),
        (".ETH", "main", None),
        // Whitespace is never trimmed from a published name, so it makes it no World.
        (" foo", "main", None),
        ("foo ", "main", None),
        (" ", "main", None),
    ];
    for (raw, genesis, expected) in table {
        assert_eq!(classify(raw, genesis), *expected, "{raw:?} on {genesis:?}");
    }
}

#[test]
fn a_world_named_like_the_genesis_realm_counts_as_genesis() {
    let view = View::new("main");
    view.replace(&snapshot(
        vec![
            member(1, Some("main"), Some((0, 0))),
            member(2, Some("main.dcl.eth"), Some((0, 0))),
            member(3, Some("MAIN"), Some((0, 0))),
        ],
        1,
    ));
    let population = view.read();
    assert_eq!(population.total(), 3);
    assert_eq!(population.realm_count(&Realm::Genesis), 1);
    assert_eq!(population.realm_count(&world("main.dcl.eth")), 1);
    // Asking for the World `main` by its label names its suffixed spelling.
    assert_eq!(Realm::world("main"), Some(world("main.dcl.eth")));
    // The case variant is in the total and in no place.
    assert!(population.member(&wallet(3)).is_some());
}

#[test]
fn realm_world_normalises_names() {
    for name in ["foo", "Foo", "foo.dcl.eth", " FOO.DCL.ETH "] {
        assert_eq!(Realm::world(name), Some(Realm::World("foo.dcl.eth".into())));
    }
    assert_eq!(Realm::world("a.eth"), Some(Realm::World("a.eth".into())));
    assert_eq!(Realm::world("a/b"), None);
    assert_eq!(Realm::world(".eth"), None);
    assert_eq!(Realm::world(" .ETH "), None);
    assert_eq!(Realm::world(""), None);
}

#[test]
fn state_boundaries_follow_the_injected_clock() {
    let clock = ManualClock::new();
    let view = View::with_clock("main", clock.clone());
    assert_eq!(view.state(), State::Unavailable);
    assert_eq!(view.received_age(), None);

    view.replace(&snapshot(vec![member(1, Some("main"), Some((0, 0)))], 42));
    assert_eq!(view.state(), State::Fresh);
    assert_eq!(view.as_of(), 42);
    clock.advance(FRESH_WITHIN);
    assert_eq!(view.state(), State::Fresh, "the bound itself is fresh");
    clock.advance(Duration::from_millis(1));
    assert_eq!(view.state(), State::Stale);
    clock.advance(STALE_WITHIN - FRESH_WITHIN - Duration::from_millis(1));
    assert_eq!(view.state(), State::Stale, "the bound itself is stale");
    assert_eq!(view.received_age(), Some(STALE_WITHIN));
    clock.advance(Duration::from_millis(1));
    assert_eq!(view.state(), State::Unavailable);
    // The last state is still there to read; consumers decide what to answer.
    assert_eq!(view.total(), 1);

    // Any applied update renews it, and a member change moves `as_of`.
    view.apply_members(43, &[], &[]);
    assert_eq!(view.state(), State::Fresh);
    assert_eq!(view.as_of(), 43);
    clock.advance(Duration::from_secs(20));
    view.touch();
    assert_eq!(view.state(), State::Fresh);
    assert_eq!(view.as_of(), 43, "a touch carries no members");
}

#[test]
fn an_open_gap_is_stale_until_a_snapshot_and_never_outlives_the_window() {
    let clock = ManualClock::new();
    let view = View::with_clock("main", clock.clone());
    view.replace(&snapshot(vec![], 1));
    view.open_gap();
    view.open_gap();
    assert!(view.read().gap());
    assert_eq!(view.state(), State::Stale, "fresh by age, stale by gap");
    clock.advance(STALE_WITHIN);
    assert_eq!(view.state(), State::Stale);
    clock.advance(Duration::from_millis(1));
    assert_eq!(view.state(), State::Unavailable);
    view.replace(&snapshot(vec![], 2));
    assert!(!view.read().gap());
    assert_eq!(view.state(), State::Fresh);
}

struct Feed {
    bus: Arc<InProcessBus>,
    reader: Arc<Reader>,
    producer: uuid::Uuid,
    sequence: u64,
    /// Delivers frames straight to the reader as if this long had passed, instead of over
    /// the bus: a new producer is taken only after the old one was quiet.
    skew: Duration,
}
impl Feed {
    fn new(bus: Arc<InProcessBus>, reader: &Arc<Reader>) -> Self {
        Self {
            bus,
            reader: reader.clone(),
            producer: uuid::Uuid::new_v4(),
            sequence: 0,
            skew: Duration::ZERO,
        }
    }
    fn send(&mut self, update: Update) {
        self.sequence += 1;
        for frame in Frames::new(&update, self.producer, self.sequence, 1024).unwrap() {
            if self.skew.is_zero() {
                self.bus.inject(SNAPSHOTS_SUBJECT, &frame);
            } else {
                self.reader.receive(&frame, Instant::now() + self.skew);
            }
        }
    }
    fn snapshot(&mut self, revision: u64, members: Vec<Member>, taken_at_ms: i64) {
        self.send(Update::Snapshot {
            revision,
            state: snapshot(members, taken_at_ms),
        });
    }
    fn members(&mut self, revision: u64, taken_at_ms: i64, upserts: Vec<Member>, removes: &[u64]) {
        self.send(Update::Change {
            revision,
            change: Change::Members {
                taken_at_ms,
                upserts,
                removes: removes.iter().map(|n| wallet(*n)).collect(),
            },
        });
    }
}

fn reader_with_clock(clock: Arc<ManualClock>) -> (Arc<Reader>, Arc<InProcessBus>) {
    let bus = Arc::new(InProcessBus::new());
    let reader = Arc::new(Reader::with_population(Arc::new(View::with_clock(
        "main", clock,
    ))));
    std::mem::forget(reader.subscribe(&*bus));
    (reader, bus)
}

#[test]
fn a_revision_gap_gives_stale_until_the_next_snapshot() {
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock);
    let view = reader.population();
    let mut feed = Feed::new(bus, &reader);
    feed.snapshot(0, vec![member(1, Some("main"), Some((0, 0)))], 10);
    feed.members(1, 11, vec![member(2, Some("main"), Some((0, 0)))], &[]);
    assert_eq!(view.state(), State::Fresh);
    assert_eq!(view.total(), 2);

    // Revision 2 is lost; revision 3 opens the gap and is not applied.
    feed.members(3, 13, vec![member(3, Some("main"), Some((0, 0)))], &[]);
    assert_eq!(view.state(), State::Stale);
    assert!(view.read().gap());
    assert_eq!(view.total(), 2, "the last state is served");
    // Later changes stay ignored until a snapshot repairs it.
    feed.members(4, 14, vec![member(4, Some("main"), Some((0, 0)))], &[]);
    assert_eq!(view.total(), 2);

    feed.snapshot(
        5,
        vec![
            member(1, Some("main"), Some((0, 0))),
            member(2, Some("main"), Some((0, 0))),
            member(3, Some("main"), Some((0, 0))),
            member(4, Some("main"), Some((0, 0))),
        ],
        15,
    );
    assert_eq!(view.state(), State::Fresh);
    assert!(!view.read().gap());
    assert_eq!(view.total(), 4);
    assert_eq!(view.as_of(), 15);
}

#[test]
fn a_new_producer_replaces_the_members_and_the_old_one_is_ignored() {
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock);
    let view = reader.population();
    let mut old = Feed::new(bus.clone(), &reader);
    old.snapshot(7, vec![member(1, Some("main"), Some((0, 0)))], 10);
    assert!(view.member(&wallet(1)).is_some());

    // A restarted Pulse publishes under a new producer, from revision zero.
    let mut new = Feed::new(bus, &reader);
    new.skew = crate::protocol::bus::statistics::PRODUCER_QUIET;
    new.snapshot(0, vec![member(2, Some("main"), Some((5, 5)))], 20);
    new.skew = Duration::ZERO;
    assert!(view.member(&wallet(1)).is_none());
    assert!(view.member(&wallet(2)).is_some());
    assert_eq!(view.as_of(), 20);

    old.members(8, 30, vec![member(3, Some("main"), Some((0, 0)))], &[]);
    assert!(view.member(&wallet(3)).is_none());
    new.members(1, 21, vec![member(4, Some("main"), Some((5, 5)))], &[2]);
    assert_eq!(view.total(), 1);
    assert_eq!(view.parcel_counts(&Realm::Genesis), vec![((5, 5), 1)]);
}

/// Takes a new producer's snapshot of `members` into `view` through `reader`, as a Pulse
/// restart does after the old producer went quiet.
fn restart(bus: &Arc<InProcessBus>, reader: &Arc<Reader>, members: Vec<Member>) -> Feed {
    // Each restart is quiet for longer than the one before, so that it follows the previous
    // producer's last frame by more than the quiet window.
    static RESTARTS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
    let nth = RESTARTS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut feed = Feed::new(bus.clone(), reader);
    feed.skew = crate::protocol::bus::statistics::PRODUCER_QUIET * (2 * nth);
    feed.snapshot(0, members, 20);
    feed.skew = Duration::ZERO;
    feed
}
fn held(view: &View) -> Option<Vec<String>> {
    view.read()
        .replacement()
        .map(|(_, previous)| previous.iter().cloned().collect())
}

#[test]
fn the_reader_records_a_restart_with_the_members_held_before_it() {
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock);
    let view = reader.population();
    let mut first = Feed::new(bus.clone(), &reader);
    first.snapshot(
        0,
        vec![
            member(1, Some("main"), Some((0, 0))),
            member(2, Some("main"), Some((0, 0))),
        ],
        10,
    );
    assert!(
        held(&view).is_none(),
        "the first producer is no replacement"
    );
    restart(&bus, &reader, vec![member(2, Some("main"), Some((0, 0)))]);
    assert_eq!(held(&view), Some(vec![wallet(1), wallet(2)]));
    assert_eq!(view.total(), 1, "the members are the new producer's");
}

#[test]
fn a_restart_long_after_the_last_one_holds_only_who_was_a_member_then() {
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock.clone());
    let view = reader.population();
    let mut first = Feed::new(bus.clone(), &reader);
    first.snapshot(0, vec![member(1, Some("main"), Some((0, 0)))], 10);
    restart(&bus, &reader, vec![member(2, Some("main"), Some((0, 0)))]);
    assert_eq!(held(&view), Some(vec![wallet(1)]));
    // Wallet 1 left long ago; a later restart must not bring it back.
    clock.advance(PRODUCER_GRACE + Duration::from_secs(1));
    restart(&bus, &reader, vec![member(3, Some("main"), Some((0, 0)))]);
    assert_eq!(held(&view), Some(vec![wallet(2)]));
    // A restart inside the grace of the previous one keeps what that one held.
    clock.advance(Duration::from_secs(5));
    restart(&bus, &reader, vec![member(4, Some("main"), Some((0, 0)))]);
    assert_eq!(held(&view), Some(vec![wallet(2), wallet(3)]));
}

#[test]
fn a_restart_after_the_hold_ended_holds_nobody() {
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock.clone());
    let view = reader.population();
    let mut first = Feed::new(bus.clone(), &reader);
    first.snapshot(0, vec![member(1, Some("main"), Some((0, 0)))], 10);
    clock.advance(STALE_WITHIN + UNAVAILABLE_HOLD + Duration::from_secs(1));
    restart(&bus, &reader, vec![member(2, Some("main"), Some((0, 0)))]);
    assert!(
        held(&view).is_none(),
        "a state that consumers already stopped serving does not come back"
    );
    assert_eq!(view.total(), 1);
}

fn hand_built() -> View {
    let view = View::new("main");
    view.replace(&snapshot(
        vec![
            member(1, Some("main"), Some((0, 0))),
            member(2, Some("main"), Some((0, 0))),
            member(3, Some("main"), Some((1, 1))),
            member(4, Some("main"), None),
            member(5, Some("foo"), Some((0, 0))),
            member(6, Some("bar.dcl.eth"), None),
            member(7, Some("my-custom-realm"), Some((0, 0))),
            member(8, None, None),
        ],
        1,
    ));
    view
}

#[test]
fn parcel_counts_and_wallets_in_over_a_hand_built_population() {
    let view = hand_built();
    let population = view.read();
    assert_eq!(population.total(), 8);
    assert_eq!(population.realm_count(&Realm::Genesis), 4);
    assert_eq!(population.realm_count(&world("foo")), 1);
    assert_eq!(population.realm_count(&world("bar")), 1);
    assert_eq!(population.realm_count(&world("nobody")), 0);

    let mut counts = population.parcel_counts(&Realm::Genesis);
    counts.sort_unstable();
    assert_eq!(counts, vec![((0, 0), 2), ((1, 1), 1)]);
    assert_eq!(population.parcel_counts(&world("foo")), vec![((0, 0), 1)]);
    assert!(population.parcel_counts(&world("bar")).is_empty());

    assert_eq!(
        population.wallets_in(&Realm::Genesis, &[(0, 0)]),
        vec![wallet(1), wallet(2)]
    );
    // Parcels listed twice and unoccupied parcels change nothing; the answer is sorted.
    assert_eq!(
        population.wallets_in(&Realm::Genesis, &[(1, 1), (0, 0), (0, 0), (9, 9)]),
        vec![wallet(1), wallet(2), wallet(3)]
    );
    assert_eq!(
        population.wallets_in(&world("foo"), &[(0, 0)]),
        vec![wallet(5)]
    );
    assert!(population.wallets_in(&world("foo"), &[(1, 1)]).is_empty());
    assert!(population.wallets_in(&Realm::Genesis, &[]).is_empty());

    // A member with no realm or an unclassified realm is in the total and in no place.
    assert_eq!(population.member(&wallet(7)).unwrap().parcel, Some((0, 0)));
    assert!(population.member(&wallet(8)).is_some());
    let in_places: usize = [Realm::Genesis, world("foo"), world("bar")]
        .iter()
        .map(|realm| population.realm_count(realm))
        .sum();
    assert_eq!(in_places, 6);
}

#[test]
fn member_changes_keep_the_indexes_consistent() {
    let view = hand_built();
    // Moves within the realm, changes realm, leaves, and a new wallet joins.
    view.apply_members(
        2,
        &[
            member(1, Some("main"), Some((1, 1))),
            member(2, Some("foo"), Some((3, 3))),
            member(9, Some("main"), Some((1, 1))),
        ],
        &[wallet(5), wallet(3), wallet(404)],
    );
    let population = view.read();
    assert_eq!(population.total(), 7);
    assert_eq!(population.as_of(), 2);
    assert_eq!(population.realm_count(&Realm::Genesis), 3);
    assert_eq!(
        population.wallets_in(&Realm::Genesis, &[(1, 1)]),
        vec![wallet(1), wallet(9)]
    );
    assert_eq!(population.realm_count(&world("foo")), 1);
    assert!(population.wallets_in(&world("foo"), &[(0, 0)]).is_empty());
    assert_eq!(
        population.wallets_in(&world("foo"), &[(3, 3)]),
        vec![wallet(2)]
    );
    view.apply_members(3, &[], &[wallet(2)]);
    assert_eq!(view.realm_count(&world("foo")), 0);
    assert!(view.parcel_counts(&world("foo")).is_empty());
    assert_eq!(view.total(), 6);
}

#[test]
fn changing_the_genesis_realm_reclassifies() {
    let view = View::new("main");
    view.replace(&snapshot(
        vec![
            member(1, Some("main"), Some((0, 0))),
            member(2, Some("alice"), Some((0, 0))),
        ],
        1,
    ));
    assert_eq!(view.realm_count(&Realm::Genesis), 1);
    assert_eq!(view.realm_count(&world("alice")), 1);
    view.set_genesis_realm("alice");
    assert_eq!(view.read().genesis_realm(), "alice");
    assert_eq!(view.wallets_in(&Realm::Genesis, &[(0, 0)]), vec![wallet(2)]);
    assert_eq!(view.realm_count(&world("alice")), 0);
    assert_eq!(view.total(), 2);
    assert_eq!(view.as_of(), 1);
}

#[test]
fn a_reader_sees_the_old_state_or_the_new_one_never_a_mix() {
    // Every change moves all 200 members between two parcels at once. A mixed read would
    // show members on both parcels, a wrong total, or indexes that disagree.
    let view = Arc::new(View::new("main"));
    let at = |parcel: (i32, i32)| -> Vec<Member> {
        (0..200)
            .map(|n| member(n, Some("main"), Some(parcel)))
            .collect()
    };
    view.replace(&snapshot(at((0, 0)), 0));
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let readers: Vec<_> = (0..3)
        .map(|_| {
            let (view, stop) = (view.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut reads = 0_u64;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let population = view.read();
                    let counts = population.parcel_counts(&Realm::Genesis);
                    assert_eq!(counts.len(), 1, "members on two parcels: {counts:?}");
                    let (parcel, count) = counts[0];
                    assert_eq!(count, 200);
                    assert_eq!(population.total(), 200);
                    assert_eq!(population.realm_count(&Realm::Genesis), 200);
                    assert_eq!(population.wallets_in(&Realm::Genesis, &[parcel]).len(), 200);
                    assert_eq!(population.as_of() % 2 == 0, parcel == (0, 0));
                    reads += 1;
                }
                reads
            })
        })
        .collect();
    for step in 1..=300_i64 {
        let parcel = if step % 2 == 0 { (0, 0) } else { (1, 1) };
        view.apply_members(step, &at(parcel), &[]);
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    for reader in readers {
        assert!(reader.join().unwrap() > 0);
    }
}

#[test]
fn a_read_taken_before_an_update_keeps_its_state() {
    let view = hand_built();
    let before = view.read();
    view.apply_members(2, &[], &[wallet(1)]);
    assert_eq!(before.total(), 8);
    assert!(before.member(&wallet(1)).is_some());
    assert_eq!(view.total(), 7);
}

/// Index rebuild from a complete snapshot at 8,000 members, and the copy a member change
/// makes. Run with `CARGO_PROFILE_DEV_OPT_LEVEL=3 cargo test -p catalyst-comms --lib
/// population::tests::bench -- --ignored --nocapture`; the target is well under 10 ms.
#[test]
#[ignore = "timing measurement; run with optimisation"]
fn bench_rebuild_of_eight_thousand_members() {
    let members: Vec<Member> = (0..8_000_u64)
        .map(|n| {
            let realm = match n % 10 {
                0 => "some-world.dcl.eth",
                1 => "my-custom-realm",
                _ => "main",
            };
            let n32 = i32::try_from(n).unwrap();
            member(n, Some(realm), Some((n32 % 90 - 45, n32 / 90 - 45)))
        })
        .collect();
    let snapshot = snapshot(members.clone(), 1);
    let view = View::new("main");
    let median = |mut samples: Vec<Duration>| {
        samples.sort_unstable();
        samples[samples.len() / 2]
    };
    let rebuild = median(
        (0..25)
            .map(|_| {
                let started = Instant::now();
                view.replace(&snapshot);
                started.elapsed()
            })
            .collect(),
    );
    let change = median(
        (0..25)
            .map(|step| {
                let started = Instant::now();
                view.apply_members(step, &members[..200], &[]);
                started.elapsed()
            })
            .collect(),
    );
    eprintln!("rebuild at 8000 members: {rebuild:?}; 200-member change: {change:?}");
    assert_eq!(view.total(), 8_000);
    assert!(
        rebuild < Duration::from_millis(10),
        "rebuild took {rebuild:?}"
    );
}

/// A realm string `classify` accepts as a World is one `Realm::world` names the same way,
/// and a name `Realm::world` refuses is no World to `classify`.
#[test]
fn classify_and_realm_world_agree() {
    for name in [".eth", ".ETH", "alice.eth", "Foo.dcl.eth", "foo", "a/b", ""] {
        assert_eq!(classify(name, "main"), Realm::world(name), "{name:?}");
    }
}

#[test]
fn a_checkpoint_without_moves_reuses_the_place_indexes() {
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock.clone());
    let view = reader.population();
    let mut feed = Feed::new(bus, &reader);
    let at = |n: u64, parcel: (i32, i32), updated_ms: i64| Member {
        position: [f64::from(i32::try_from(updated_ms).unwrap()), 0.0, 0.0],
        updated_ms,
        ..member(n, Some("main"), Some(parcel))
    };
    feed.snapshot(4, vec![at(1, (0, 0), 10), at(2, (1, 1), 10)], 10);
    let before = view.read();
    clock.advance(Duration::from_secs(8));

    // Pulse re-stamps every record on each pass: same places, new positions and times.
    feed.snapshot(4, vec![at(2, (1, 1), 15), at(1, (0, 0), 15)], 15);
    let after = view.read();
    assert!(
        Arc::ptr_eq(&before.index.realms, &after.index.realms),
        "the place indexes were rebuilt"
    );
    assert_eq!(after.member(&wallet(1)).unwrap().updated_ms, 15);
    assert_eq!(after.as_of(), 15);
    assert_eq!(after.received_age(), Some(Duration::ZERO));
    assert_eq!(reader.snapshot().taken_at_ms, 15);
    assert_eq!(before.member(&wallet(1)).unwrap().updated_ms, 10);

    // A member that moved parcel is a different placement: everything is rebuilt.
    feed.snapshot(4, vec![at(1, (5, 5), 20), at(2, (1, 1), 20)], 20);
    let moved = view.read();
    assert!(!Arc::ptr_eq(&after.index.realms, &moved.index.realms));
    assert_eq!(
        moved.wallets_in(&Realm::Genesis, &[(5, 5)]),
        vec![wallet(1)]
    );
    assert!(moved.wallets_in(&Realm::Genesis, &[(0, 0)]).is_empty());

    // Changes continue from that revision.
    feed.members(5, 21, vec![member(3, Some("main"), None)], &[]);
    assert_eq!(view.total(), 3);
}

#[test]
fn a_checkpoint_closes_a_gap() {
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock);
    let view = reader.population();
    let mut feed = Feed::new(bus, &reader);
    feed.snapshot(0, vec![member(1, Some("main"), None)], 10);
    feed.members(2, 12, vec![member(2, Some("main"), None)], &[]);
    assert!(view.read().gap());
    feed.snapshot(
        2,
        vec![member(1, Some("main"), None), member(2, Some("main"), None)],
        13,
    );
    assert!(!view.read().gap());
    assert_eq!(view.total(), 2);
}

#[test]
fn peer_islands_and_discovery_changes_refresh_the_receipt_time() {
    use crate::protocol::bus::statistics::Peer;
    let clock = ManualClock::new();
    let (reader, bus) = reader_with_clock(clock.clone());
    let view = reader.population();
    let mut feed = Feed::new(bus, &reader);
    feed.snapshot(0, vec![member(1, Some("main"), None)], 10);
    let changes = [
        Change::Peer(Peer {
            address: wallet(1),
            position: [0.0; 3],
            time: 1,
        }),
        Change::Islands(vec![]),
        Change::Discovery(vec![]),
    ];
    for (revision, change) in (1_u64..).zip(changes) {
        clock.advance(Duration::from_secs(9));
        assert_eq!(view.received_age(), Some(Duration::from_secs(9)));
        feed.send(Update::Change { revision, change });
        assert_eq!(view.received_age(), Some(Duration::ZERO));
        assert_eq!(view.state(), State::Fresh);
    }
    // None of them touches the members.
    assert_eq!(view.total(), 1);
    assert_eq!(view.as_of(), 10);
}

#[test]
fn publish_metrics_sets_state_age_and_member_classes() {
    use dcl_metrics::PrometheusBuilder;
    let clock = ManualClock::new();
    let view = View::with_clock("main", clock.clone());
    let render = |view: &View| {
        let recorder = PrometheusBuilder::new().build_recorder();
        let handle = recorder.handle();
        dcl_metrics::with_local_recorder(&recorder, || view.publish_metrics());
        handle.render()
    };

    let before_any = render(&view);
    assert!(
        before_any.contains("comms_population_state{state=\"unavailable\"} 1"),
        "{before_any}"
    );
    assert!(before_any.contains("comms_population_state{state=\"fresh\"} 0"));
    assert!(
        !before_any.contains("comms_population_age_seconds "),
        "{before_any}"
    );

    view.replace(&snapshot(
        vec![
            member(1, Some("main"), None),
            member(2, Some("foo"), None),
            member(3, Some("bar.dcl.eth"), None),
            member(4, Some("my-custom-realm"), None),
            member(5, None, None),
        ],
        1,
    ));
    clock.advance(Duration::from_secs(12));
    let out = render(&view);
    assert!(
        out.contains("comms_population_state{state=\"stale\"} 1"),
        "{out}"
    );
    assert!(out.contains("comms_population_state{state=\"fresh\"} 0"));
    assert!(out.contains("comms_population_age_seconds 12"), "{out}");
    assert!(
        out.contains("comms_population_members{realm_class=\"genesis\"} 1"),
        "{out}"
    );
    assert!(
        out.contains("comms_population_members{realm_class=\"world\"} 2"),
        "{out}"
    );
    assert!(
        out.contains("comms_population_members{realm_class=\"other\"} 2"),
        "{out}"
    );
}
