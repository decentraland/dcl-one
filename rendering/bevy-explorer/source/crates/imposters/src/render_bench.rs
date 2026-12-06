//! Benchmark of the end of an imposter tick (`ImposterSpecManager::end_tick`) with many live mip
//! tasks and a queue of pending remote mips.
//!
//! Run: `cargo test --release -p imposters --lib -- --ignored --nocapture render::bench`
//!
//! Each case prints one line: the time of one call. Before each call the queue holds `PENDING`
//! pending remote mips again. The pending mips are of empty areas, so a download that starts
//! ends with no request and no file read.

use std::{hint::black_box, sync::Arc};

use bevy::{
    asset::io::memory::{Dir, MemoryAssetReader},
    platform::time::Instant,
    tasks::TaskPool,
};
use ipfs::{IpfsIo, IpfsResource};

use super::*;

const PENDING: usize = 256;
const WARMUP_CALLS: usize = 50;
const CALLS: usize = 1000;

type MipKey = (IVec2, usize, u32);

fn live_key(index: usize) -> MipKey {
    (
        IVec2::new(index as i32 % 64, 1000 + index as i32 / 64),
        0,
        1 + index as u32,
    )
}

/// A pending mip of an empty area (crc 0), away from the live mips and from each other.
fn pending_key(index: usize) -> MipKey {
    (IVec2::new(index as i32 * 4, -1000), 0, 0)
}

fn app() -> App {
    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_resource::<ImposterManagerData>()
        .init_resource::<CurrentRealm>()
        .init_resource::<ScenePointers>()
        .init_resource::<ImposterFocus>()
        .init_resource::<CurrentSceneLoading>()
        .insert_resource(DclImposterPlugin {
            zip_output: None,
            download: true,
        })
        .insert_resource(IpfsResource {
            inner: Arc::new(IpfsIo::new(
                false,
                Box::new(MemoryAssetReader {
                    root: Dir::default(),
                }),
                None,
                Default::default(),
                1,
                tokio::sync::mpsc::unbounded_channel().0,
            )),
        });
    app
}

/// `live` tasks that never end, `remote` of them downloads, and `PENDING` pending remote mips.
fn run(name: &str, live: usize, remote: usize) {
    let pool = IoTaskPool::get_or_init(TaskPool::new);
    let mut app = app();
    {
        let mut data = app.world_mut().resource_mut::<ImposterManagerData>();
        for index in 0..black_box(live) {
            let task = ImposterLoadTask(pool.spawn(std::future::pending()));
            let state = if index < remote {
                ImposterSpecLoadState::Remote(task)
            } else {
                ImposterSpecLoadState::Local(task)
            };
            data.loading_mips.insert(live_key(index), state);
        }
    }
    let end_tick = app
        .world_mut()
        .register_system(|mut manager: ImposterSpecManager| manager.end_tick());
    let call = |app: &mut App| {
        let mut data = app.world_mut().resource_mut::<ImposterManagerData>();
        for index in 0..PENDING {
            let key = pending_key(index);
            // a download the call before started
            data.loading_mips.remove(&key);
            data.loading_mips.insert(
                key,
                ImposterSpecLoadState::PendingRemote(1.0 + index as f32),
            );
        }
        let start = Instant::now();
        app.world_mut().run_system(end_tick).unwrap();
        start.elapsed().as_secs_f64() * 1e6
    };
    for _ in 0..WARMUP_CALLS {
        call(&mut app);
    }
    let mut micros: Vec<f64> = (0..CALLS).map(|_| call(&mut app)).collect();
    micros.sort_by(f64::total_cmp);

    let data = app.world().resource::<ImposterManagerData>();
    let started = data.loading_mips.len() - live;
    println!(
        "imposter_mips {name}: median {:.2} us/call, min {:.2}, max {:.2}, calls {CALLS}, downloads started per call {started}",
        micros[CALLS / 2],
        micros[0],
        micros[CALLS - 1],
    );
}

#[test]
#[ignore = "benchmark"]
fn bench_pending_remote_mips() {
    for live in [500, 2000] {
        run(
            &format!("live_{live}_one_free_slot"),
            live,
            MAX_ASSET_DOWNLOADS - 1,
        );
        run(
            &format!("live_{live}_no_free_slot"),
            live,
            MAX_ASSET_DOWNLOADS,
        );
    }
}
