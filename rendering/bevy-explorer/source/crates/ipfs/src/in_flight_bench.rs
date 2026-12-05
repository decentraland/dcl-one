//! Benchmark of `IpfsIo::share_download_with` for new URLs while other downloads are in flight.
//!
//! Run: `cargo test --release -p ipfs --lib -- --ignored --nocapture download::in_flight_bench`
//!
//! Each case prints one line: the time to start a burst of downloads of new URLs. The readers
//! of all earlier downloads are kept, so no entry of the map is dead. No download task runs.

use std::hint::black_box;

use bevy::platform::time::Instant;

use super::*;

const SAMPLES: usize = 15;

fn io() -> Arc<IpfsIo> {
    Arc::new(IpfsIo::new(
        false,
        Box::new(FileAssetReader::new("assets")),
        None,
        Default::default(),
        1,
        #[cfg(feature = "ipfs_debug")]
        tokio::sync::mpsc::unbounded_channel().0,
    ))
}

/// Starts one download for each new URL and keeps its reader. Returns the time it took.
fn start(io: &Arc<IpfsIo>, readers: &mut Vec<SharedReader>, count: usize) -> f64 {
    let first = readers.len();
    let requests: Vec<(CacheKey, String)> = (first..first + count)
        .map(|index| {
            (
                CacheKey::Url(format!("asset-{index}")),
                format!("http://127.0.0.1:9/asset-{index}"),
            )
        })
        .collect();
    let start = Instant::now();
    for (key, remote) in requests {
        let (reader, _task) = io.share_download_with(
            key,
            0,
            PathBuf::from("asset"),
            remote,
            None,
            FetchPolicy::CONTENT,
        );
        readers.push(reader);
    }
    start.elapsed().as_secs_f64() * 1e6
}

fn run(live: usize, burst: usize) {
    let mut micros: Vec<f64> = (0..SAMPLES)
        .map(|_| {
            let io = io();
            let mut readers = Vec::with_capacity(live + burst);
            start(&io, &mut readers, black_box(live));
            let elapsed = start(&io, &mut readers, black_box(burst));
            assert_eq!(readers.len(), live + burst);
            elapsed
        })
        .collect();
    micros.sort_by(f64::total_cmp);
    println!(
        "in_flight live_{live}_burst_{burst}: median {:.1} us, min {:.1}, max {:.1}, samples {SAMPLES}",
        micros[SAMPLES / 2],
        micros[0],
        micros[SAMPLES - 1],
    );
}

#[test]
#[ignore = "benchmark"]
fn bench_in_flight_map() {
    for live in [1024, 4096] {
        run(live, 128);
        run(live, live);
    }
}
