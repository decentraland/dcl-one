//! The session's most recent log lines in memory, for a bug report to attach: the web build has no
//! log file, and the desktop one shares a file with other writers. Each entry installs
//! [`layer`] beside its other log layers. The tail keeps INFO and above, with every credential the
//! engine's strings are known to carry redacted (`perf_output::scrub`), since a report takes it
//! off the device.

use std::{
    borrow::Cow,
    collections::VecDeque,
    io,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    },
};

use bevy::log::tracing_subscriber::{
    filter::LevelFilter,
    fmt::{self, format::Writer, time::FormatTime},
    registry::LookupSpan,
    Layer,
};
use common::sync::MutexExt;

/// The bytes kept: the newest lines of a long session, well under Sentry's attachment limit.
const TAIL_BYTES: usize = 1024 * 1024;

static TAIL: Mutex<Tail> = Mutex::new(Tail::new(TAIL_BYTES));
/// Lines not kept because the tail was busy (the web only, see [`append`]).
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

    fn push(&mut self, buf: &[u8]) {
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

    /// The held text from its first whole line on, after a note of any lines `dropped`.
    fn snapshot(&self, dropped: usize) -> String {
        let mut bytes: Vec<u8> = self.bytes.iter().copied().collect();
        if self.cut {
            let start = bytes
                .iter()
                .position(|b| *b == b'\n')
                .map_or(bytes.len(), |i| i + 1);
            bytes.drain(..start);
        }
        let text = String::from_utf8_lossy(&bytes);
        match dropped {
            0 => text.into_owned(),
            n => format!("[{n} log lines were not kept: the log was busy]\n{text}"),
        }
    }
}

/// The line without the credentials it may carry.
fn scrubbed(buf: &[u8]) -> Cow<'_, [u8]> {
    let text = String::from_utf8_lossy(buf);
    match perf_output::scrub::credentials(&text) {
        Cow::Borrowed(_) if matches!(text, Cow::Borrowed(_)) => Cow::Borrowed(buf),
        clean => Cow::Owned(clean.into_owned().into_bytes()),
    }
}

/// On the web a line from a thread that cannot take the lock at once is counted and dropped rather
/// than waited for: the browser's page thread may not block, and a thread cannot tell whether it is
/// that one.
#[cfg(target_arch = "wasm32")]
fn append(buf: &[u8]) {
    match TAIL.try_lock_ignore_poison() {
        Some(mut tail) => tail.push(&scrubbed(buf)),
        None => {
            DROPPED.fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn append(buf: &[u8]) {
    let line = scrubbed(buf);
    TAIL.lock_ignore_poison().push(&line);
}

/// One formatted event per write: the fmt layer writes each event whole.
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

/// The layer that keeps the tail: INFO and above, in the default text format without colour codes.
pub fn layer<S>() -> impl Layer<S>
where
    S: bevy::log::tracing::Subscriber + for<'a> LookupSpan<'a>,
{
    fmt::layer()
        .with_ansi(false)
        .with_timer(UtcTime)
        .with_writer(|| TailWriter)
        .with_filter(LevelFilter::INFO)
}

/// The newest [`TAIL_BYTES`] of the session's log, starting at a whole line.
pub(crate) fn log_tail() -> String {
    TAIL.lock_ignore_poison()
        .snapshot(DROPPED.load(Ordering::Relaxed))
}

/// The bytes held now, at most [`TAIL_BYTES`].
pub(crate) fn log_tail_len() -> usize {
    TAIL.lock_ignore_poison().bytes.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tail_keeps_the_newest_bytes_from_a_whole_line() {
        let mut tail = Tail::new(16);
        tail.push(b"one\ntwo\n");
        assert_eq!(tail.snapshot(0), "one\ntwo\n");
        tail.push(b"three\nfour\n");
        // 19 bytes written, 16 kept: "one" is dropped, and the newline that ended it with it
        assert_eq!(tail.snapshot(0), "two\nthree\nfour\n");
        tail.push(b"a line longer than the whole tail\n");
        assert_eq!(tail.bytes.len(), 16);
        assert_eq!(tail.snapshot(0), "");
        assert_eq!(
            tail.snapshot(2),
            "[2 log lines were not kept: the log was busy]\n"
        );
    }

    // Bytes dropped up to a newline leave a whole line at the front, which stays.
    #[test]
    fn a_drop_that_ends_a_line_keeps_the_next_one() {
        let mut tail = Tail::new(6);
        tail.push(b"ab\n");
        tail.push(b"cd\n");
        tail.push(b"ef\n");
        assert_eq!(tail.snapshot(0), "cd\nef\n");
        tail.push(b"ghijk\n");
        assert_eq!(tail.snapshot(0), "ghijk\n");
    }

    #[test]
    fn credentials_never_reach_the_tail() {
        let line = br#"INFO room livekit:wss://host/r?access_token=tok "privateKey":"0xkey" signature="0xsig""#;
        let clean = String::from_utf8(scrubbed(line).into_owned()).unwrap();
        for secret in ["tok", "0xkey", "0xsig"] {
            assert!(!clean.contains(secret), "{secret} in {clean}");
        }
        assert!(clean.contains(perf_output::scrub::REDACTED));
        assert!(matches!(
            scrubbed(b"INFO nothing to hide\n"),
            Cow::Borrowed(_)
        ));
    }
}
