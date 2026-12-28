use bevy::prelude::*;
use common::memory::MemoryStatus;
use std::alloc::{GlobalAlloc, Layout, System};

use crate::memory::{MemoryStatusPlugin, RefusalRecorder};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen_test::wasm_bindgen_test]
fn web_reading_falls_after_an_engine_allocation_is_freed() {
    use bevy::time::{TimePlugin, TimeUpdateStrategy};
    use std::time::Duration;

    let mut app = App::new();
    app.add_plugins((TimePlugin, MemoryStatusPlugin));
    app.insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_millis(
        125,
    )));
    app.update();
    let initial = app.world().resource::<MemoryStatus>().reading().unwrap();
    let allocation = vec![0u8; 8 << 20];
    std::hint::black_box(&allocation);
    app.update();
    assert_eq!(
        app.world()
            .resource::<MemoryStatus>()
            .reading()
            .unwrap()
            .used_bytes,
        initial.used_bytes
    );
    app.update();
    let held = app.world().resource::<MemoryStatus>().reading().unwrap();
    assert_eq!(held.capacity_mib, 4096);
    drop(allocation);
    app.update();
    app.update();
    let freed = app.world().resource::<MemoryStatus>().reading().unwrap();
    assert!(held.used_bytes >= freed.used_bytes + (7 << 20));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn client_plugin_publishes_a_native_process_sample() {
    use std::time::{Duration, Instant};

    let mut app = App::new();
    app.add_plugins(MemoryStatusPlugin);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        app.update();
        if let Some(reading) = app.world().resource::<MemoryStatus>().reading() {
            assert!(reading.used_bytes > 0);
            assert!(reading.capacity_mib > 0);
            assert_eq!(reading.cap_mib, reading.capacity_mib);
            #[cfg(target_os = "linux")]
            for path in [
                "/sys/fs/cgroup/memory.max",
                "/sys/fs/cgroup/memory/memory.limit_in_bytes",
            ] {
                if let Some(limit) = std::fs::read_to_string(path)
                    .ok()
                    .and_then(|text| text.trim().parse::<u64>().ok())
                {
                    assert!(reading.capacity_mib <= limit / (1 << 20));
                }
            }
            break;
        }
        assert!(Instant::now() < deadline, "no native process measurement");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Refuses what is larger than 1 KiB.
struct SmallOnly;

// SAFETY: a call either forwards to the system's allocator or refuses with a null pointer.
unsafe impl GlobalAlloc for SmallOnly {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() > 1024 {
            return std::ptr::null_mut();
        }
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

#[test]
fn a_refused_allocation_is_kept_after_smaller_ones_succeed() {
    let heap = RefusalRecorder::new(SmallOnly);
    let small = Layout::from_size_align(64, 8).unwrap();
    let grown = Layout::from_size_align(128, 8).unwrap();
    let large = Layout::from_size_align(4096, 8).unwrap();
    // SAFETY: the layouts are valid, each pointer is freed once with its layout
    unsafe {
        let kept = heap.alloc(small);
        let kept = heap.realloc(kept, small, grown.size());
        assert!(!kept.is_null());
        assert_eq!(heap.refused_bytes(), 0);
        assert_eq!(heap.refused_at(), 0);

        let before = unix_ms();
        assert!(heap.alloc(large).is_null());
        assert_eq!(heap.refused_bytes(), 4096);
        assert!((before..=unix_ms()).contains(&heap.refused_at()));
        assert!(heap
            .alloc_zeroed(Layout::from_size_align(2048, 8).unwrap())
            .is_null());
        assert_eq!(heap.refused_bytes(), 2048);
        assert!(heap.realloc(kept, grown, 8192).is_null());
        assert_eq!(heap.refused_bytes(), 8192);

        // a refused reallocation leaves the block it was to grow
        heap.dealloc(kept, grown);
        let after = heap.alloc_zeroed(small);
        assert!(!after.is_null());
        heap.dealloc(after, small);
    }
    assert_eq!(heap.refused_bytes(), 8192);
}
