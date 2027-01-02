//! The rewrite as a wasm module: what `deploy/web/engine/scene_rewrite.js` and the native host
//! (`dcl_wasmtime/src/wasm_guest.rs`) call. Text goes in and comes out through the module's
//! memory, at the places `alloc` gives. What goes in is the module's from then on: its memory
//! never shrinks, so a copy would add to it for good.

use std::cell::RefCell;

use crate::{core, Rewriter};

thread_local! {
    static REWRITER: RefCell<Option<Rewriter>> = const { RefCell::new(None) };
    // what the last call has to say: the rewritten bundle, or why there is none
    static SAID: RefCell<String> = const { RefCell::new(String::new()) };
    // the SDKs the last bundle rewritten was found to be of: none for one that keeps its engine
    static VERSIONS: RefCell<String> = const { RefCell::new(String::new()) };
    // what of the last bundle's components the engine cannot read: empty for none
    static UNSUPPORTED: RefCell<String> = const { RefCell::new(String::new()) };
}

const DONE: i32 = 0;
/// The bundle is to be run as it is: `said` is why.
const LEFT: i32 = 1;
const FAILED: i32 = 2;

/// The text at a place `alloc` gave, taken: none where it is not UTF-8.
///
/// # Safety
/// `ptr` is what `alloc` answered for this `len`, and is not used again.
unsafe fn text(ptr: *mut u8, len: usize) -> String {
    let bytes = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    String::from_utf8(bytes.into_vec()).unwrap_or_default()
}

fn say(text: String) {
    SAID.with(|said| *said.borrow_mut() = text);
}

/// Room for `len` bytes of text, to be handed over once, whole.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}

/// Take the tables, as one text, and the library.
///
/// # Safety
/// Each pointer is what `alloc` answered for the length with it, and is not used again.
#[no_mangle]
pub unsafe extern "C" fn open(
    tables: *mut u8,
    tables_len: usize,
    library: *mut u8,
    library_len: usize,
) -> i32 {
    match Rewriter::of(&text(tables, tables_len), text(library, library_len)) {
        Ok(rewriter) => {
            REWRITER.with(|slot| *slot.borrow_mut() = Some(rewriter));
            DONE
        }
        Err(error) => {
            say(error);
            FAILED
        }
    }
}

/// Rewrite a bundle: `said` is then the bundle rewritten, or why it is left as it is, and
/// `unsupported` what of its components the engine cannot read, which does not stop it running.
///
/// # Safety
/// The pointer is what `alloc` answered for this length, and is not used again.
#[no_mangle]
pub unsafe extern "C" fn rewrite(bundle: *mut u8, len: usize) -> i32 {
    let bundle = text(bundle, len);
    let crate::Rewrite { done, unsupported } =
        REWRITER.with(|rewriter| match rewriter.borrow().as_ref() {
            Some(rewriter) => rewriter.rewrite(bundle),
            None => crate::Rewrite {
                done: Err("nothing was opened".to_owned()),
                unsupported: None,
            },
        });
    UNSUPPORTED.with(|said| *said.borrow_mut() = unsupported.unwrap_or_default());
    match done {
        Ok(rewritten) => {
            let mut found = rewritten.versions;
            found.extend(rewritten.carried);
            VERSIONS.with(|versions| *versions.borrow_mut() = found.join(", "));
            say(rewritten.text);
            DONE
        }
        Err(error) => {
            let status = if error.starts_with(core::LEFT) {
                LEFT
            } else {
                FAILED
            };
            say(error);
            status
        }
    }
}

#[no_mangle]
pub extern "C" fn said_ptr() -> *const u8 {
    SAID.with(|said| said.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn said_len() -> usize {
    SAID.with(|said| said.borrow().len())
}

#[no_mangle]
pub extern "C" fn versions_ptr() -> *const u8 {
    VERSIONS.with(|versions| versions.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn versions_len() -> usize {
    VERSIONS.with(|versions| versions.borrow().len())
}

#[no_mangle]
pub extern "C" fn unsupported_ptr() -> *const u8 {
    UNSUPPORTED.with(|said| said.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn unsupported_len() -> usize {
    UNSUPPORTED.with(|said| said.borrow().len())
}
