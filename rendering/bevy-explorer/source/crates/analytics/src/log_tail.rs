//! The session's most recent log lines in memory, for a bug report to attach: the web build has no
//! log file, and the desktop one shares a file with other writers. Each entry installs [`layer`]
//! beside its other log layers. The lines are the benchmark log's (`perf_output::PerfLogLayer`):
//! INFO and above, with every credential the engine's strings are known to carry redacted, since a
//! report takes them off the device.

use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, MutexGuard,
    },
};

use bevy::log::tracing_subscriber::{filter::LevelFilter, registry::LookupSpan, Layer};
use common::sync::MutexExt;
use perf_output::{layer::PerfLogLayer, sink::LogSink};

/// The bytes kept: the newest lines of a long session, well under Sentry's attachment limit.
const TAIL_BYTES: usize = 1024 * 1024;

static TAIL: Mutex<Tail> = Mutex::new(Tail::new(TAIL_BYTES));
/// Lines not kept because the tail was busy (the web only, see [`lock_tail`]), since the last line
/// that was.
static DROPPED: AtomicUsize = AtomicUsize::new(0);

struct Tail {
    bytes: VecDeque<u8>,
    capacity: usize,
    /// the first byte held is not the start of a line: older bytes of it were dropped
    cut: bool,
}

impl Tail {
    const fn new(capacity: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            capacity,
            cut: false,
        }
    }

    /// Appends `buf`, after a note of the `dropped` lines before it, so the note leaves the tail
    /// with the lines around it.
    fn push(&mut self, buf: &[u8], dropped: usize) {
        if dropped > 0 {
            self.push_bytes(
                format!("[{dropped} log lines were not kept: the log was busy]\n").as_bytes(),
            );
        }
        self.push_bytes(buf);
    }

    fn push_bytes(&mut self, buf: &[u8]) {
        if buf.len() >= self.capacity {
            let start = buf.len() - self.capacity;
            let before = match start {
                0 => self.bytes.back().copied(),
                _ => Some(buf[start - 1]),
            };
            self.bytes.clear();
            self.bytes.extend(&buf[start..]);
            self.cut = before.is_some_and(|b| b != b'\n');
            return;
        }
        let overflow = (self.bytes.len() + buf.len()).saturating_sub(self.capacity);
        if overflow > 0 {
            self.cut = self.bytes[overflow - 1] != b'\n';
            self.bytes.drain(..overflow);
        }
        self.bytes.extend(buf);
    }

    /// The held bytes and whether their first line is cut: a copy of at most two slices, so the
    /// lock is held briefly and the text is made after it is released.
    fn raw(&self) -> (Vec<u8>, bool) {
        let (front, back) = self.bytes.as_slices();
        ([front, back].concat(), self.cut)
    }

    /// The held text from its first whole line on.
    fn snapshot(&self) -> String {
        let (bytes, cut) = self.raw();
        text_of(bytes, cut)
    }
}

/// `bytes` as text from its first whole line on, when its first line is `cut`.
fn text_of(mut bytes: Vec<u8>, cut: bool) -> String {
    if cut {
        let start = bytes
            .iter()
            .position(|b| *b == b'\n')
            .map_or(bytes.len(), |i| i + 1);
        bytes.drain(..start);
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The tail, or none on the web when another thread holds it: the browser's page thread may not
/// block, and a thread cannot tell whether it is that one.
#[cfg(target_arch = "wasm32")]
fn lock_tail() -> Option<MutexGuard<'static, Tail>> {
    TAIL.try_lock_ignore_poison()
}

#[cfg(not(target_arch = "wasm32"))]
fn lock_tail() -> Option<MutexGuard<'static, Tail>> {
    Some(TAIL.lock_ignore_poison())
}

/// The tail as the benchmark layer's sink: it hands over each event's lines, already scrubbed, in
/// one write. A line [`lock_tail`] cannot place is counted, and the count noted before the next.
struct TailSink;

impl LogSink for TailSink {
    fn write(&self, bytes: &[u8]) {
        match lock_tail() {
            Some(mut tail) => tail.push(bytes, DROPPED.swap(0, Ordering::Relaxed)),
            None => {
                DROPPED.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

/// The layer that keeps the tail, INFO and above; none in a build with no bug report destination,
/// which would never send it.
pub fn layer<S>() -> Option<impl Layer<S>>
where
    S: bevy::log::tracing::Subscriber + for<'a> LookupSpan<'a>,
{
    crate::bug_report::destination_configured()
        .then(|| PerfLogLayer::new(TailSink).with_filter(LevelFilter::INFO))
}

/// The newest [`TAIL_BYTES`] of the session's log, starting at a whole line; a note instead when
/// [`lock_tail`] cannot have it.
pub(crate) fn log_tail() -> String {
    let Some(tail) = lock_tail() else {
        return "[the log was busy when the report was made: none attached]\n".to_owned();
    };
    let (bytes, cut) = tail.raw();
    drop(tail);
    text_of(bytes, cut)
}

/// The bytes held now, at most [`TAIL_BYTES`]; none when [`lock_tail`] cannot have it.
pub(crate) fn log_tail_len() -> Option<usize> {
    lock_tail().map(|tail| tail.bytes.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tail_keeps_the_newest_bytes_from_a_whole_line() {
        let mut tail = Tail::new(16);
        tail.push(b"one\ntwo\n", 0);
        assert_eq!(tail.snapshot(), "one\ntwo\n");
        tail.push(b"three\nfour\n", 0);
        // 19 bytes written, 16 kept: "one" is dropped, and the newline that ended it with it
        assert_eq!(tail.snapshot(), "two\nthree\nfour\n");
        tail.push(b"a line longer than the whole tail\n", 0);
        assert_eq!(tail.bytes.len(), 16);
        assert_eq!(tail.snapshot(), "");
    }

    // Bytes dropped up to a newline leave a whole line at the front, which stays.
    #[test]
    fn a_drop_that_ends_a_line_keeps_the_next_one() {
        let mut tail = Tail::new(6);
        tail.push(b"ab\n", 0);
        tail.push(b"cd\n", 0);
        tail.push(b"ef\n", 0);
        assert_eq!(tail.snapshot(), "cd\nef\n");
        tail.push(b"ghijk\n", 0);
        assert_eq!(tail.snapshot(), "ghijk\n");
    }

    // The note of dropped lines sits where they were, and leaves with the lines around it.
    #[test]
    fn dropped_lines_are_noted_in_place() {
        let mut tail = Tail::new(64);
        tail.push(b"a\n", 0);
        tail.push(b"b\n", 2);
        assert_eq!(
            tail.snapshot(),
            "a\n[2 log lines were not kept: the log was busy]\nb\n"
        );
        tail.push(&[b'x'; 63], 0);
        assert!(!tail.snapshot().contains("not kept"));
    }

    // What the layer hands the sink: the benchmark log's line, with the credential redacted.
    #[test]
    fn credentials_never_reach_the_tail() {
        use bevy::log::tracing_subscriber::{layer::SubscriberExt, Registry};

        let subscriber = Registry::default().with(PerfLogLayer::new(TailSink));
        bevy::log::tracing::subscriber::with_default(subscriber, || {
            bevy::log::info!(r#"room livekit:wss://host/r?access_token=tok "privateKey":"0xkey""#);
        });
        let tail = log_tail();
        assert!(tail.contains("livekit:wss://host/r"), "{tail}");
        for secret in ["=tok", "0xkey"] {
            assert!(!tail.contains(secret), "{secret} in {tail}");
        }
        assert!(tail.contains(perf_output::scrub::REDACTED));
    }
}
