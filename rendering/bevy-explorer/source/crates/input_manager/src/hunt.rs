//! Measurement only, never merged: what the page's catch overlay (`local-harness/edge-hunt`)
//! reads. One line of JSON for each engine frame goes through the shared memory to the page.
//! Nothing here changes input.

use std::{
    collections::VecDeque,
    fmt::{Debug, Write},
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
};

use common::sync::MutexExt;

/// About a minute at 60 frames a second. Older lines are dropped when the page does not read.
const MAX_LINES: usize = 4000;

static LINES: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
static BINDINGS: Mutex<String> = Mutex::new(String::new());
static SENT: Mutex<(String, usize)> = Mutex::new((String::new(), 0));
static HITCH_MS: AtomicU32 = AtomicU32::new(0);

/// The edges the scene roots got this frame, in the order they were sent, and how many scenes
/// got them. An edge an entity consumed is marked.
pub fn record_sent<A: Debug>(edges: impl Iterator<Item = (A, bool, bool)>, scenes: usize) {
    let mut text = String::new();
    for (action, down, consumed) in edges {
        let comma = if text.is_empty() { "" } else { "," };
        let _ = write!(
            text,
            r#"{comma}["{action:?}",{},{}]"#,
            down as u8, consumed as u8
        );
    }
    *SENT.lock_ignore_poison() = (text, scenes);
}

/// This frame's sent edges as a JSON list's items, and the number of scenes. Clears them.
pub fn take_sent() -> (String, usize) {
    std::mem::take(&mut *SENT.lock_ignore_poison())
}

pub fn push_line(line: String) {
    let mut lines = LINES.lock_ignore_poison();
    if lines.len() >= MAX_LINES {
        lines.pop_front();
    }
    lines.push_back(line);
}

pub fn set_bindings(json: String) {
    *BINDINGS.lock_ignore_poison() = json;
}

/// The page's read: a JSON list of frames, empty while the engine holds the lock.
pub fn take_lines() -> String {
    let lines = LINES
        .try_lock_ignore_poison()
        .map(|mut lines| std::mem::take(&mut *lines))
        .unwrap_or_default();
    let mut text = String::from("[");
    for (i, line) in lines.iter().enumerate() {
        if i > 0 {
            text.push(',');
        }
        text.push_str(line);
    }
    text.push(']');
    text
}

/// The page's read: scene action to its inputs, or an empty string while there is none.
pub fn bindings() -> String {
    BINDINGS
        .try_lock_ignore_poison()
        .map(|text| text.clone())
        .unwrap_or_default()
}

/// Ask the engine for one artificial hitch.
pub fn request_hitch(ms: u32) {
    HITCH_MS.store(ms.min(2000), Ordering::Relaxed);
}

pub fn take_hitch() -> u32 {
    HITCH_MS.swap(0, Ordering::Relaxed)
}
