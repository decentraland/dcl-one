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

struct Held {
    // where each block is and its length, as the host reads them. Their room is there from the
    // start: when it is needed the memory cannot grow
    blocks: [[u32; 2]; 1024],
    count: usize,
    // how many of them, the first ones, are QuickJS's
    from_quickjs: usize,
}

thread_local! {
    static HELD: RefCell<Held> = const {
        RefCell::new(Held {
            blocks: [[0; 2]; 1024],
            count: 0,
            from_quickjs: 0,
        })
    };
}

fn layout(len: usize) -> Layout {
    unsafe { Layout::from_size_align_unchecked(len, 8) }
}

impl Held {
    fn hold(&mut self, most: u32, allocate: impl Fn(usize) -> *mut u8) {
        let most = self.blocks.len().min(most as usize);
        let mut len = LARGEST;
        while len >= SMALLEST && self.count < most {
            let at = allocate(len);
            if at.is_null() {
                len /= 2;
            } else {
                self.blocks[self.count] = [at as u32, len as u32];
                self.count += 1;
            }
        }
    }
}

/// Holds what is free, in at most `most` blocks of 64 KiB and more, until
/// `dcl_release_free_memory`, and answers with where the list of them is and, in the upper
/// half, how many there are. The host lets the memory grow no further meanwhile, or this would
/// take all it may have.
#[no_mangle]
pub extern "C" fn dcl_hold_free_memory(most: u32) -> u64 {
    HELD.with_borrow_mut(|held| {
        held.hold(most, |len| unsafe { malloc(len) });
        held.from_quickjs = held.count;
        held.hold(most, |len| unsafe { alloc(layout(len)) });
        (held.count as u64) << 32 | held.blocks.as_ptr() as u64
    })
}

#[no_mangle]
pub extern "C" fn dcl_release_free_memory() {
    HELD.with_borrow_mut(|held| {
        for (index, &[at, len]) in held.blocks[..held.count].iter().enumerate() {
            let at = at as *mut u8;
            if index < held.from_quickjs {
                unsafe { free(at) };
            } else {
                unsafe { dealloc(at, layout(len as usize)) };
            }
        }
        held.count = 0;
    })
}
