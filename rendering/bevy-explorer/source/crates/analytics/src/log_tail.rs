//! The session's most recent log events in memory, for a bug report to attach: the web build has
//! no log file, and the desktop one shares a file with other writers. Each entry installs [`layer`]
//! beside its other log layers. Logging an event only records it (INFO and above); its lines are
//! the benchmark log's (`perf_output::layer::RecordedEvent`), with every credential the engine's
//! strings are known to carry redacted and the player's home directory written as `~` (its path
//! names their OS account), and are written only when a report takes the tail, off the logging
//! threads' path.

use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, MutexGuard,
    },
};

use bevy::log::{
    tracing::{Event, Subscriber},
    tracing_subscriber::{filter::LevelFilter, layer::Context, registry::LookupSpan, Layer},
};
use common::sync::MutexExt;
use perf_output::layer::{unix_milliseconds, RecordedEvent};

/// The bytes of events kept: the newest of a long session, well under Sentry's attachment limit.
const TAIL_BYTES: usize = 1024 * 1024;

static TAIL: Mutex<Tail> = Mutex::new(Tail::new(TAIL_BYTES));
/// Events not kept because the tail was busy (the web only, see [`lock_tail`]), since the last
/// one that was.
static DROPPED: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Debug)]
enum Kept {
    Event(RecordedEvent),
    /// This many events were not kept here: the tail was busy, or one was larger than the tail.
    Missed(usize),
}

impl Kept {
    fn held_bytes(&self) -> usize {
        match self {
            Self::Event(event) => event.held_bytes(),
            Self::Missed(_) => 0,
        }
    }
}

struct Tail {
    kept: VecDeque<Kept>,
    held_bytes: usize,
    capacity: usize,
}

impl Tail {
    const fn new(capacity: usize) -> Self {
        Self {
            kept: VecDeque::new(),
            held_bytes: 0,
            capacity,
        }
    }

    /// Appends `event`, after a note of the `missed` events before it, dropping the oldest to stay
    /// within the capacity. An event larger than the whole tail is noted as missed instead.
    fn push(&mut self, event: RecordedEvent, missed: usize) {
        let bytes = event.held_bytes();
        let (missed, event) = match bytes > self.capacity {
            true => (missed + 1, None),
            false => (missed, Some(event)),
        };
        if missed > 0 {
            match self.kept.back_mut() {
                Some(Kept::Missed(n)) => *n += missed,
                _ => self.kept.push_back(Kept::Missed(missed)),
            }
        }
        let Some(event) = event else { return };
        self.held_bytes += bytes;
        self.kept.push_back(Kept::Event(event));
        while self.held_bytes > self.capacity {
            let Some(old) = self.kept.pop_front() else {
                break;
            };
            self.held_bytes -= old.held_bytes();
        }
    }

    /// A copy of what is held, so its text is written after the lock is released.
    fn snapshot(&self) -> TailSnapshot {
        TailSnapshot(self.kept.iter().cloned().collect())
    }
}

/// The tail's events when a report was made.
pub(crate) struct TailSnapshot(Vec<Kept>);

impl TailSnapshot {
    /// The events' lines, oldest first, credentials redacted and the home directory as `~`.
    pub(crate) fn text(&self) -> String {
        let mut out = String::with_capacity(self.0.iter().map(|k| k.held_bytes() + 64).sum());
        for kept in &self.0 {
            match kept {
                Kept::Event(event) => event.write_to(&mut out),
                Kept::Missed(n) => out.push_str(&format!("[{n} log events were not kept]\n")),
            }
        }
        match home_directory() {
            Some(home) => without_home(&out, &home),
            None => out,
        }
    }
}

/// The player's home directory, as a path the log can print.
#[cfg(not(target_arch = "wasm32"))]
fn home_directory() -> Option<String> {
    std::env::home_dir().and_then(|home| home.to_str().map(str::to_owned))
}

/// The web has no home directory to leak.
#[cfg(target_arch = "wasm32")]
fn home_directory() -> Option<String> {
    None
}

/// `text` with every path under `home`, printed as is or as `Debug` prints it (each backslash
/// doubled), starting with `~` instead. A longer name `home` is a prefix of stays whole.
fn without_home(text: &str, home: &str) -> String {
    let home = home.trim_end_matches(['/', '\\']);
    if home.is_empty() {
        return text.to_owned();
    }
    let plain = replace_home(text, home);
    let escaped = home.replace('\\', "\\\\");
    match escaped == home {
        true => plain,
        false => replace_home(&plain, &escaped),
    }
}

fn replace_home(text: &str, home: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(home) {
        let after = &rest[at + home.len()..];
        out.push_str(&rest[..at]);
        match after.chars().next() {
            Some(c) if c.is_alphanumeric() || matches!(c, '_' | '-' | '.') => out.push_str(home),
            _ => out.push('~'),
        }
        rest = after;
    }
    out.push_str(rest);
    out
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

/// Records each event into the tail; an event [`lock_tail`] cannot place is counted, and the count
/// noted before the next.
struct TailLayer;

impl<S: Subscriber> Layer<S> for TailLayer {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        let event = RecordedEvent::record(event, unix_milliseconds());
        match lock_tail() {
            Some(mut tail) => tail.push(event, DROPPED.swap(0, Ordering::Relaxed)),
            None => {
                DROPPED.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

/// The layer that keeps the tail, INFO and above; none in a build with no bug report destination,
/// which would never send it. Its level is a per-layer filter, which needs a span registry.
pub fn layer<S: Subscriber + for<'a> LookupSpan<'a>>() -> Option<impl Layer<S>> {
    crate::bug_report::destination_configured().then(|| TailLayer.with_filter(LevelFilter::INFO))
}

/// The newest [`TAIL_BYTES`] of the session's events, to be written with [`TailSnapshot::text`];
/// none when [`lock_tail`] cannot have it.
pub(crate) fn log_tail() -> Option<TailSnapshot> {
    lock_tail().map(|tail| tail.snapshot())
}

/// The bytes held now, at most [`TAIL_BYTES`]; none when [`lock_tail`] cannot have it.
pub(crate) fn log_tail_len() -> Option<usize> {
    lock_tail().map(|tail| tail.held_bytes)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use bevy::log::{
        info, tracing,
        tracing_subscriber::{layer::SubscriberExt, Registry},
    };

    use super::*;

    /// The events `log` records, as the tail would keep them.
    fn recorded(log: impl FnOnce()) -> Vec<RecordedEvent> {
        struct Capture(Arc<Mutex<Vec<RecordedEvent>>>);
        impl<S: Subscriber> Layer<S> for Capture {
            fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
                self.0
                    .lock_ignore_poison()
                    .push(RecordedEvent::record(event, 0));
            }
        }
        let events = Arc::new(Mutex::new(Vec::new()));
        let subscriber = Registry::default().with(Capture(events.clone()));
        tracing::subscriber::with_default(subscriber, log);
        let events = events.lock_ignore_poison().clone();
        events
    }

    #[test]
    fn the_tail_keeps_the_newest_events_within_its_bytes() {
        let events = recorded(|| {
            info!(target: "t", "one");
            info!(target: "t", "two");
            info!(target: "t", "six");
        });
        let mut tail = Tail::new(events[1].held_bytes() * 2);
        for event in events {
            tail.push(event, 0);
        }
        let text = tail.snapshot().text();
        assert!(!text.contains(": one"), "{text}");
        assert!(text.contains(": two") && text.contains(": six"), "{text}");
        assert!(tail.held_bytes <= tail.capacity);
    }

    // The note of missed events sits where they were; an event larger than the whole tail is
    // missed rather than kept.
    #[test]
    fn missed_events_are_noted_in_place() {
        let events = recorded(|| {
            info!(target: "t", "a");
            info!(target: "t", "b");
            info!(target: "t", "{}", "x".repeat(200));
        });
        // room for `a` and `b`, not for the third
        let mut tail = Tail::new(events[0].held_bytes() + events[1].held_bytes());
        tail.push(events[0].clone(), 0);
        tail.push(events[1].clone(), 2);
        let text = tail.snapshot().text();
        let a = text.find(": a").unwrap();
        let note = text.find("[2 log events were not kept]").unwrap();
        let b = text.find(": b").unwrap();
        assert!(a < note && note < b, "{text}");
        tail.push(events[2].clone(), 0);
        let text = tail.snapshot().text();
        assert!(text.ends_with("[1 log events were not kept]\n"), "{text}");
        assert!(!text.contains("xxx"), "{text}");
    }

    // The raw event is kept; the text a report attaches is the benchmark log's line, with the
    // credential redacted.
    #[test]
    fn credentials_never_reach_the_report() {
        let subscriber = Registry::default().with(TailLayer);
        tracing::subscriber::with_default(subscriber, || {
            info!(r#"room livekit:wss://host/r?access_token=tok "privateKey":"0xkey""#);
        });
        let text = log_tail().unwrap().text();
        assert!(text.contains("livekit:wss://host/r"), "{text}");
        for secret in ["=tok", "0xkey"] {
            assert!(!text.contains(secret), "{secret} in {text}");
        }
        assert!(text.contains("REDACTED"), "{text}");
    }

    // The home directory names the player's OS account: a path under it starts with `~`, as
    // printed plainly or by `Debug` on Windows, while a sibling whose name it prefixes stays.
    #[test]
    fn the_home_directory_never_reaches_the_report() {
        let text = "cache folder \"/home/jane/.cache/dcl\"\nhome /home/jane\nother /home/janet/x\n";
        assert_eq!(
            without_home(text, "/home/jane/"),
            "cache folder \"~/.cache/dcl\"\nhome ~\nother /home/janet/x\n"
        );
        let windows =
            r#"cache folder "C:\\Users\\jane\\AppData" downloaded C:\Users\jane\Downloads\a.zip"#;
        assert_eq!(
            without_home(windows, r"C:\Users\jane"),
            r#"cache folder "~\\AppData" downloaded ~\Downloads\a.zip"#
        );
        assert_eq!(without_home(text, "/"), text);
    }
}
