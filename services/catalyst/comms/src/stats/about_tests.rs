//! `/about`, `/realms` and `/lambdas/explore/realms` read the population view.
use super::*;
use crate::content::about_comms::CommsCore;
use crate::population::{Clock, STALE_WITHIN, View};
use std::time::{Duration, Instant};

struct ManualClock {
    base: Instant,
    offset: Mutex<Duration>,
}
impl Clock for ManualClock {
    fn now(&self) -> Instant {
        self.base + *self.offset.lock()
    }
}

fn member(wallet: &str, realm: Option<&str>, parcel: Option<(i32, i32)>) -> Member {
    Member {
        wallet: wallet.into(),
        realm: realm.map(Into::into),
        position: [0.0; 3],
        parcel,
        updated_ms: 1,
    }
}

fn reader(view: &Arc<View>) -> Reader {
    Reader::with_population(view.clone())
}

#[test]
fn users_count_is_the_view_total_and_parcels_are_the_genesis_realms() {
    let view = Arc::new(View::new("main"));
    let reader = reader(&view);
    view.replace_members_for_test(
        vec![
            member("0xa1", Some("main"), Some((0, 0))),
            member("0xa2", Some("main"), Some((0, 0))),
            member("0xa3", Some("main"), Some((5, -4))),
            member("0xa4", Some("foo.dcl.eth"), Some((0, 0))),
            member("0xa5", Some("custom-realm"), None),
            member("0xa6", None, None),
        ],
        1,
    );
    let (healthy, users) = reader.core_status();
    assert!(healthy);
    assert_eq!(
        users,
        view.total() as u64,
        "usersCount equals the view total"
    );
    assert_eq!(users, 6, "every member counts, in any realm or none");
    let (total, parcels) = reader.realm_view();
    assert_eq!(total, 6);
    assert_eq!(
        parcels,
        vec![((0, 0), 2), ((5, -4), 1)],
        "Genesis members only"
    );
    assert_eq!(reader.parcel_counts(), parcels);
}

#[test]
fn an_unavailable_view_counts_zero_with_no_parcels_and_is_unhealthy_only_after_ninety_seconds() {
    let clock = Arc::new(ManualClock {
        base: Instant::now(),
        offset: Mutex::new(Duration::ZERO),
    });
    let view = Arc::new(View::with_clock("main", clock.clone()));
    let reader = reader(&view);
    assert_eq!(
        reader.core_probe(),
        (false, 0, false),
        "nothing received yet"
    );
    view.replace_members_for_test(vec![member("0xa1", Some("main"), Some((0, 0)))], 1);
    assert_eq!(reader.core_probe(), (true, 1, true));
    // Stale still serves the last state.
    *clock.offset.lock() = Duration::from_secs(20);
    assert_eq!(reader.core_probe(), (true, 1, true));
    // Unavailable: unknown count, healthy until the age passes 90 s.
    *clock.offset.lock() = STALE_WITHIN + Duration::from_secs(1);
    assert_eq!(reader.core_probe(), (true, 0, false));
    assert_eq!(reader.core_status(), (true, 0));
    assert_eq!(
        reader.realm_view(),
        (0, Vec::new()),
        "total and parcels from one read"
    );
    *clock.offset.lock() = Duration::from_secs(90);
    assert_eq!(reader.core_probe(), (true, 0, false));
    *clock.offset.lock() = Duration::from_millis(90_001);
    assert_eq!(reader.core_probe(), (false, 0, false));
    view.replace_members_for_test(Vec::new(), 2);
    assert_eq!(reader.core_probe(), (true, 0, true));
}

#[test]
fn a_view_with_no_member_pass_yet_has_an_unknown_count() {
    let view = Arc::new(View::new("main"));
    let reader = reader(&view);
    // Pulse publishes a snapshot before its first member pass: no members, no member time.
    view.replace_members_for_test(Vec::new(), 0);
    assert_eq!(reader.core_probe(), (true, 0, false));
    assert_eq!(reader.realm_view(), (0, Vec::new()));
    view.replace_members_for_test(Vec::new(), 1_800_000_000_000);
    assert_eq!(reader.core_probe(), (true, 0, true), "a known empty node");
}
