//! The session's most recent log lines in memory, for a bug report to attach: the web build has no
//! log file, and the desktop one shares a file with other writers. Each entry installs
//! [`layer`] beside its other log layers; [`log_tail`] copies what it holds.

use std::{collections::VecDeque, io, sync::Mutex};

use bevy::log::tracing_subscriber::{
    fmt::{self, format::Writer, time::FormatTime},
    registry::LookupSpan,
    Layer,
};
use common::sync::MutexExt;

/// The bytes kept: the newest lines of a long session, well under Sentry's attachment limit.
pub const TAIL_BYTES: usize = 1024 * 1024;

static TAIL: Mutex<Tail> = Mutex::new(Tail::new(TAIL_BYTES));

struct Tail {
    bytes: VecDeque<u8>,
    capacity: usize,
    /// older bytes were dropped, so the first line held may be cut
    truncated: bool,
}

impl Tail {
    const fn new(capacity: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            capacity,
            truncated: false,
        }
    }

    fn push(&mut self, buf: &[u8]) {
        let buf = &buf[buf.len().saturating_sub(self.capacity)..];
        let overflow = (self.bytes.len() + buf.len()).saturating_sub(self.capacity);
        if overflow > 0 {
            self.bytes.drain(..overflow);
            self.truncated = true;
        }
        self.bytes.extend(buf);
    }

    /// The held text from its first whole line on.
    fn snapshot(&self) -> String {
        let mut bytes: Vec<u8> = self.bytes.iter().copied().collect();
        if self.truncated {
            let start = bytes.iter().position(|b| *b == b'\n').map_or(0, |i| i + 1);
            bytes.drain(..start);
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

/// On the web a line from a thread that cannot take the lock at once is dropped rather than
/// waited for: the browser's page thread may not block.
#[cfg(target_arch = "wasm32")]
fn append(buf: &[u8]) {
    if let Some(mut tail) = TAIL.try_lock_ignore_poison() {
        tail.push(buf);
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn append(buf: &[u8]) {
    TAIL.lock_ignore_poison().push(buf);
}

struct TailWriter;

impl io::Write for TailWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        append(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// UTC wall-clock time from chrono, which reads the clock on the web as well.
struct UtcTime;

impl FormatTime for UtcTime {
    fn format_time(&self, w: &mut Writer<'_>) -> std::fmt::Result {
        write!(w, "{}", chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ"))
    }
}

/// The layer that keeps the tail: the default text format, without colour codes.
pub fn layer<S>() -> impl Layer<S>
where
    S: bevy::log::tracing::Subscriber + for<'a> LookupSpan<'a>,
{
    fmt::layer()
        .with_ansi(false)
        .with_timer(UtcTime)
        .with_writer(|| TailWriter)
}

/// The newest [`TAIL_BYTES`] of the session's log, starting at a whole line.
pub fn log_tail() -> String {
    TAIL.lock_ignore_poison().snapshot()
}

/// The bytes held now, at most [`TAIL_BYTES`].
pub fn log_tail_len() -> usize {
    TAIL.lock_ignore_poison().bytes.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tail_keeps_the_newest_bytes_from_a_whole_line() {
        let mut tail = Tail::new(16);
        tail.push(b"one\ntwo\n");
        assert_eq!(tail.snapshot(), "one\ntwo\n");
        tail.push(b"three\nfour\n");
        // 19 bytes written, 16 kept: "one" is dropped, and the newline that ended it with it
        assert_eq!(tail.snapshot(), "two\nthree\nfour\n");
        tail.push(b"a line longer than the whole tail\n");
        assert_eq!(tail.bytes.len(), 16);
        assert_eq!(tail.snapshot(), "");
    }
}
