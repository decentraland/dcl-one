//! Detail recording while diagnostics are off costs nothing: no lock, no allocation.
//!
//! The counting allocator counts only the allocations of the thread that
//! measures, so the test harness's other threads stay out of the count.

use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
};

use comms::diagnostics::{DiagnosticsSink, EventKind};

thread_local! {
    // `const` initialization: the thread-local itself never allocates.
    static ALLOCATIONS: Cell<usize> = const { Cell::new(0) };
}

struct Counting;

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.with(|count| count.set(count.get() + 1));
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCATIONS.with(|count| count.set(count.get() + 1));
        System.realloc(ptr, layout, new_size)
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.with(|count| count.set(count.get() + 1));
        System.alloc_zeroed(layout)
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn allocations() -> usize {
    ALLOCATIONS.with(Cell::get)
}

#[test]
fn a_detail_record_while_off_allocates_nothing() {
    let sink = DiagnosticsSink::default();
    let kind = EventKind::PeerLeft { subject_id: 1 };

    let before = allocations();
    sink.record(None, kind);
    let after = allocations();

    assert_eq!(after, before);
}
