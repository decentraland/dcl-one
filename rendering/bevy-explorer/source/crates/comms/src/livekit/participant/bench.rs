//! Times the lookups of `ParticipantIndex` behind `find_by_address` (voice subscriptions),
//! `find_by_sid` (track events) and the DM presence check. Only the index is timed:
//! `LivekitParticipant` wraps an SDK object that exists only in a room, so the component read
//! that follows each lookup is not part of a run. Run in release:
//! `cargo test --release -p comms --features livekit --lib -- --ignored --nocapture --test-threads=1 participant::bench::`

use std::hint::black_box;

use bevy::platform::time::Instant;

use super::*;

fn address(index: usize) -> Address {
    Address::left_padding_from(&(index as u32 + 1).to_be_bytes())
}

/// An index of `members` participants, each under its `0x` identity.
fn index(members: usize) -> ParticipantIndex {
    let mut index = ParticipantIndex::default();
    for member in 0..members {
        let identity = format!("{:#x}", address(member));
        index.admit(&identity, Entity::from_raw(member as u32));
    }
    index
}

/// Prints the mean time of one run, after a warm-up of a tenth of `runs`.
fn report(case: &str, runs: u32, mut run: impl FnMut()) {
    for _ in 0..runs / 10 {
        run();
    }
    let start = Instant::now();
    for _ in 0..runs {
        run();
    }
    let nanos = start.elapsed().as_secs_f64() * 1e9 / f64::from(runs);
    println!("bench comms | {case} | {nanos:.1} ns per run");
}

#[test]
#[ignore = "benchmark"]
fn participant_lookups() {
    let large = index(200);
    let addresses: Vec<Address> = (0..200).map(address).collect();
    let identities: Vec<String> = (0..50)
        .map(|lookup| format!("{:#x}", address(lookup * 4)))
        .collect();

    report("200 participants, 200 lookups by address", 200_000, || {
        for &address in &addresses {
            let found = large.entities_by_address(black_box(address)).next();
            assert!(black_box(found).is_some());
        }
    });
    report(
        "200 participants, 50 lookups of the participant of a track",
        500_000,
        || {
            for identity in &identities {
                let found = large.entities_for_identity(black_box(identity));
                assert!(!black_box(found).is_empty());
            }
        },
    );
    report(
        "200 participants, 200 presence lookups by address",
        200_000,
        || {
            for &address in &addresses {
                let found = large.get_by_prefixed_address(black_box(address));
                assert!(black_box(found).is_some());
            }
        },
    );

    let small = index(2);
    let addresses: Vec<Address> = (0..200).map(|lookup| address(lookup % 2)).collect();
    report("2 participants, 200 lookups by address", 200_000, || {
        for &address in &addresses {
            let found = small.entities_by_address(black_box(address)).next();
            assert!(black_box(found).is_some());
        }
    });
}
