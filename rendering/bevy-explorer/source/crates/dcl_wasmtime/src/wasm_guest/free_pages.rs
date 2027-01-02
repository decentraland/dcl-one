//! Gives the pages a server's scene has free back to the system. A wasm memory cannot shrink,
//! but the pages of it that nothing is in need not be the process's. Which those are only the
//! guest's allocators know: the guest takes all they have free, the host discards the pages of
//! it, and the guest frees it again (`js-guest/src/memory.rs`).

use std::time::{Duration, Instant};

use dcl_js::State;
use dcl_types::interface::crdt_context::CrdtContext;
use wasmtime::{bail, format_err, Instance, Store, TypedFunc};

use super::{limits, range, read, Guest, Host, MAX_GUEST_MEMORY_BYTES};

// When the pages are due: once the guest's memory has grown by this much and then this long
// has passed. A script is read by then, and what reading it took is free.
const GROWTH: usize = 1024 * 1024;
const AFTER: Duration = Duration::from_secs(10);
// The most blocks a guest may name at once.
const MAX_BLOCKS: u32 = 1024;

pub(super) struct FreePages {
    // answers with where its list of blocks is and, in the upper half, how many there are
    hold: TypedFunc<u32, u64>,
    release: TypedFunc<(), ()>,
    // what the guest's memory starts with, some of it mapped from its module's file
    initial_bytes: usize,
    // the memory's size when it last grew enough, and when its free pages are due since
    grown_to: usize,
    due: Option<Instant>,
}

impl FreePages {
    /// For a scene on a server, whose guest can say what it has free.
    pub(super) fn of(instance: &Instance, store: &mut Store<Host>) -> Option<Self> {
        let state = store.data().state.clone();
        if !state.borrow().borrow::<CrdtContext>().is_server {
            return None;
        }
        let memory = instance.get_memory(&mut *store, "memory")?;
        Some(Self {
            hold: instance
                .get_typed_func(&mut *store, "dcl_hold_free_memory")
                .ok()?,
            release: instance
                .get_typed_func(&mut *store, "dcl_release_free_memory")
                .ok()?,
            initial_bytes: memory.data_size(&*store),
            grown_to: 0,
            due: None,
        })
    }
}

/// Gives the pages wholly inside `block` back to the system. The guest, whose block it is,
/// finds zeros there. Answers with their size.
fn discard(block: &mut [u8]) -> usize {
    let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).unwrap_or(65_536);
    let skipped = block.as_ptr().align_offset(page).min(block.len());
    let whole = (block.len() - skipped) / page * page;
    // the range is the borrowed block's own, and anonymous memory: reads after this find
    // zeros, which any byte may be
    let done = whole > 0
        && unsafe {
            libc::madvise(
                block[skipped..].as_mut_ptr().cast(),
                whole,
                libc::MADV_DONTNEED,
            )
        } == 0;
    whole * usize::from(done)
}

impl Guest {
    /// Between two updates: gives the pages the guest has free back when they are due, and then
    /// answers with their size.
    pub(super) fn give_back_when_due(&mut self) -> wasmtime::Result<Option<usize>> {
        let (Some(free_pages), Some(memory)) = (&mut self.free_pages, self.memory) else {
            return Ok(None);
        };
        let size = memory.data_size(&self.store);
        if size >= free_pages.grown_to + GROWTH {
            free_pages.grown_to = size;
            free_pages.due = Some(Instant::now() + AFTER);
        }
        if free_pages.due.is_none_or(|due| due > Instant::now()) {
            return Ok(None);
        }
        free_pages.due = None;
        self.give_back().map(Some)
    }

    fn give_back(&mut self) -> wasmtime::Result<usize> {
        let (Some(free_pages), Some(memory)) = (&self.free_pages, self.memory) else {
            return Ok(0);
        };
        // What is free now is what fits without growing. QuickJS's allocator does not forget the
        // refusal: from then on it grows the memory by the whole of a request that does not fit,
        // where it took off what was free at the end of its heap (`platforms.md`)
        self.store.data_mut().limits = limits(memory.data_size(&self.store));
        let held = free_pages.hold.call(&mut self.store, MAX_BLOCKS);
        self.store.data_mut().limits = limits(MAX_GUEST_MEMORY_BYTES);
        let held = held?;
        let (list, count) = (held as u32 as i32, (held >> 32) as u32);
        if count > MAX_BLOCKS {
            bail!("the guest named {count} free blocks");
        }
        let data = memory.data_mut(&mut self.store);
        let list = read(data, list, count as i32 * 8)?
            .as_chunks()
            .0
            .iter()
            .map(|word| i32::from_le_bytes(*word))
            .collect::<Vec<_>>();
        // no two blocks share a byte, so together they are no larger than the memory
        let mut left = data.len();
        let mut bytes = 0;
        for &[at, len] in list.as_chunks().0 {
            let block = range(at, len);
            left = left
                .checked_sub(block.len())
                .ok_or_else(|| format_err!("the guest named more free memory than it has"))?;
            // discarding a page mapped from the module's file would bring back what is there
            let block = block.start.max(free_pages.initial_bytes)..block.end;
            if !block.is_empty() {
                let block = data
                    .get_mut(block)
                    .ok_or_else(|| format_err!("guest pointer out of bounds"))?;
                bytes += discard(block);
            }
        }
        free_pages.release.call(&mut self.store, ())?;
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests;
