//! Benchmark of the parcel lookups of the map grid: the minimaps, the tile
//! filters and the parcel documents ask the grid for the tile at `(x, y)`.
//! A normal test run skips it. Run it with:
//!
//! ```text
//! cargo test --release --manifest-path services/catalyst/Cargo.toml -p catalyst-explore --lib -- --ignored --nocapture map::index_bench
//! ```

use std::collections::HashMap;
use std::hint::black_box;
use std::time::{Duration, Instant};

use super::Grid;
use super::tiles::{Tile, TileType, coords_to_id};

/// The tile at `(x, y)`, as the routes ask for it. To measure a tree from
/// before the coordinate index, this line is the lookup its routes made:
/// `grid.tiles.get(&coords_to_id(x, y))`.
fn tile_at(grid: &Grid, x: i32, y: i32) -> Option<&Tile> {
    grid.tiles.get_at(x, y)
}

/// A square grid of 90,000 parcels around the origin.
fn grid() -> Grid {
    let mut tiles = HashMap::with_capacity(90_000);
    for x in -150..150 {
        for y in -150..150 {
            let id = coords_to_id(x, y);
            let tile = Tile {
                id: id.clone(),
                x,
                y,
                nft_id: None,
                tile_type: TileType::Owned,
                top: false,
                left: false,
                top_left: false,
                updated_at: 0,
                name: None,
                owner: None,
                estate_id: None,
                token_id: None,
                price: None,
                expires_at: None,
                rental_listing: None,
            };
            tiles.insert(id, tile);
        }
    }
    Grid::from_tiles(tiles, 1, chrono::DateTime::UNIX_EPOCH.naive_utc())
}

/// Prints the median, the minimum and the maximum of `runs` timed calls,
/// after one call that is not timed.
fn report(case: &str, runs: usize, mut call: impl FnMut()) {
    call();
    let mut times: Vec<Duration> = (0..runs)
        .map(|_| {
            let start = Instant::now();
            call();
            start.elapsed()
        })
        .collect();
    times.sort_unstable();
    println!(
        "bench {case}: median_ns={} min_ns={} max_ns={} runs={runs}",
        times[runs / 2].as_nanos(),
        times[0].as_nanos(),
        times[runs - 1].as_nanos(),
    );
}

/// One timed call asks for each parcel of a 64 by 64 viewport, 100 times.
fn viewport(grid: &Grid, west: i32, south: i32) -> usize {
    let mut found = 0;
    for _ in 0..100 {
        for x in west..west + 64 {
            for y in south..south + 64 {
                found += usize::from(tile_at(grid, black_box(x), black_box(y)).is_some());
            }
        }
    }
    found
}

#[test]
#[ignore = "benchmark"]
fn parcel_lookups_over_a_viewport() {
    let grid = grid();
    report("lookups, 64x64 viewport inside the grid", 15, || {
        assert_eq!(black_box(viewport(&grid, -32, -32)), 409_600);
    });
    report("lookups, 64x64 viewport outside the grid", 15, || {
        assert_eq!(black_box(viewport(&grid, 160, 160)), 0);
    });
}

/// Upper bound on savings from one isolated, non-estate update. Measure
/// encoding and replica reload separately: a patch does not remove either.
#[test]
#[ignore = "release benchmark, synthetic Genesis City"]
fn projection_costs() {
    use super::build::{self, LandMarketSnapshot, LandRow, LandSnapshot};
    use crate::api::world_manifest::{native::Sets, universe};
    use sha2::{Digest, Sha256};
    use std::collections::BTreeSet;
    use std::io::Read;
    let runs = 7;
    let mut land = LandSnapshot {
        lands: universe::parcels()
            .enumerate()
            .map(|(n, (x, y))| LandRow {
                token_id: n.to_string(),
                x,
                y,
                owner: Some(format!("0x{n:040x}")),
                estate_id: None,
                updated_at: Some(1_700_000_000 + n as i64),
            })
            .collect(),
        ..Default::default()
    };
    let market = LandMarketSnapshot::default();
    let compose = |snapshot: &LandSnapshot| {
        build::compose("land", "estate", snapshot, &market, 1_800_000_000_000)
    };
    let original = compose(&land);
    let row = land
        .lands
        .iter_mut()
        .find(|r| original[&coords_to_id(r.x, r.y)].tile_type == TileType::Owned)
        .unwrap();
    row.owner = Some(format!("0x{:040x}", 999999));
    row.updated_at = Some(1_800_000_000);
    let id = coords_to_id(row.x, row.y);
    let isolated = LandSnapshot {
        lands: vec![row.clone()],
        ..Default::default()
    };
    let tiles = compose(&land);
    let body = build::canonical_body(&tiles);
    let compressed = super::gzip(&body).unwrap();
    let etag = hex::encode(Sha256::digest(&body));
    let patched = || {
        let mut next = original.clone();
        let mut delta = compose(&isolated);
        next.insert(id.clone(), delta.remove(&id).unwrap());
        next
    };
    assert_eq!(build::canonical_body(&patched()), body);
    println!(
        "bench tiles={} json={} gzip={} one_tile={}",
        tiles.len(),
        body.len(),
        compressed.len(),
        serde_json::to_vec(&tiles[&id]).unwrap().len()
    );
    report("grid-full-compose", runs, || {
        black_box(compose(&land));
    });
    report("grid-clone-patch", runs, || {
        black_box(patched());
    });
    report("grid-canonical-and-hash", runs, || {
        let data = build::canonical_body(&tiles);
        black_box(Sha256::digest(&data));
    });
    report("grid-gzip", runs, || {
        black_box(super::gzip(&body).unwrap());
    });
    report("replica-inflate-parse-index", runs, || {
        let mut data = Vec::new();
        flate2::read::GzDecoder::new(compressed.as_slice())
            .read_to_end(&mut data)
            .unwrap();
        black_box(
            Grid::from_json(
                &data,
                2,
                chrono::DateTime::UNIX_EPOCH.naive_utc(),
                Some(&etag),
            )
            .unwrap(),
        );
    });
    let roads: BTreeSet<_> = universe::parcels().step_by(8).collect();
    let mut occupied: BTreeSet<_> = universe::parcels().step_by(3).collect();
    occupied.insert((-222, 222));
    let previous = Sets::compose(occupied.clone(), roads.clone());
    let changed = *previous.empty.first().unwrap();
    occupied.insert(changed);
    let baseline = || Sets {
        empty: universe::parcels()
            .filter(|p| !roads.contains(p) && !occupied.contains(p))
            .collect(),
        occupied: occupied.clone(),
        roads: roads.clone(),
    };
    let merged = || Sets::compose(occupied.clone(), roads.clone());
    let patch = || {
        let mut updated = previous.clone();
        updated.empty.remove(&changed);
        updated.occupied.insert(changed);
        updated
    };
    let manifest = baseline().body();
    assert_eq!(manifest, merged().body());
    assert_eq!(manifest, patch().body());
    println!("bench manifest_bytes={}", manifest.len());
    report("manifest-contains", runs, || {
        black_box(baseline());
    });
    report("manifest-merge", runs, || {
        black_box(merged());
    });
    report("manifest-clone-patch", runs, || {
        black_box(patch());
    });
    report("manifest-body", runs, || {
        black_box(previous.body());
    });
}
