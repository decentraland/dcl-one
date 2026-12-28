//! Hands the host the memory the guest has free, so that it can give the pages back to the
//! system: a wasm memory never shrinks, and reading a scene's script leaves much of it free.

use std::{
    alloc::{alloc, dealloc, Layout},
    cell::RefCell,
};

// QuickJS's own allocator; `alloc` is another, with a heap of its own
extern "C" {
    fn malloc(size: usize) -> *mut u8;
    fn free(at: *mut u8);
}

const LARGEST: usize = 16 << 20;
const SMALLEST: usize = 64 << 10;
const MOST_BLOCKS: usize = 1024;

#[derive(Default)]
struct Held {
    // where each block is and its length, as the host reads them
    blocks: Vec<[u32; 2]>,
    // how many of them, the first ones, are QuickJS's
    from_quickjs: usize,
}

thread_local! {
    static HELD: RefCell<Held> = RefCell::default();
}

fn layout(len: usize) -> Layout {
    unsafe { Layout::from_size_align_unchecked(len, 8) }
}

fn hold(blocks: &mut Vec<[u32; 2]>, allocate: impl Fn(usize) -> *mut u8) {
    let mut len = LARGEST;
    while len >= SMALLEST && blocks.len() < blocks.capacity() {
        let at = allocate(len);
        if at.is_null() {
            len /= 2;
        } else {
            blocks.push([at as u32, len as u32]);
        }
    }
}

/// Holds what is free, in blocks of 64 KiB and more, until `dcl_release_free_memory`, and
/// answers with where the list of them is and, in the upper half, how many there are. The host
/// lets the memory grow no further meanwhile, or this would take all it may have.
#[no_mangle]
pub extern "C" fn dcl_hold_free_memory() -> u64 {
    HELD.with_borrow_mut(|held| {
        if held.blocks.try_reserve_exact(MOST_BLOCKS).is_err() {
            return 0;
        }
        hold(&mut held.blocks, |len| unsafe { malloc(len) });
        held.from_quickjs = held.blocks.len();
        hold(&mut held.blocks, |len| unsafe { alloc(layout(len)) });
        (held.blocks.len() as u64) << 32 | held.blocks.as_ptr() as u64
    })
}

#[no_mangle]
pub extern "C" fn dcl_release_free_memory() {
    let held = HELD.take();
    for (index, [at, len]) in held.blocks.into_iter().enumerate() {
        let at = at as *mut u8;
        if index < held.from_quickjs {
            unsafe { free(at) };
        } else {
            unsafe { dealloc(at, layout(len as usize)) };
        }
    }
}
