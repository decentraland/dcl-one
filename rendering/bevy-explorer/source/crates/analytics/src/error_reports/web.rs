//! Sentry reports from the web build: the log layer and the panic hook queue them, and the page
//! takes them to send with the browser SDK. Nothing is sent from here.

use std::{collections::BTreeMap, sync::atomic::Ordering, sync::Mutex};

use bevy::log::Level;
use common::{scrub, sync::MutexExt};

use super::{
    queue::{to_json, Entry, Queue},
    routing::{self, category, clip, CONSENT, ENABLED, FACTS, MAX_CHARS},
    Settings,
};

// One build-time value, like the Segment write key; unset, nothing here runs.
const DSN: Option<&str> = option_env!("BEVY_SENTRY_DSN");
const MAX_STACK_CHARS: usize = 8000;

static QUEUE: Mutex<Queue> = Mutex::new(Queue::new());

/// The DSN the build was made with, for the page's SDK.
pub fn dsn() -> Option<&'static str> {
    DSN.filter(|dsn| !dsn.is_empty())
}

/// Starts queueing when the build has a DSN; false, and nothing queued, otherwise.
pub fn init(settings: Settings) -> bool {
    if dsn().is_none() {
        return false;
    }
    routing::load(&settings);
    ENABLED.store(true, Ordering::Relaxed);
    consent_changed(settings.consent);
    tags_changed();
    true
}

fn push(entry: Entry) {
    if let Some(mut queue) = routing::lock(&QUEUE) {
        queue.push(entry);
    }
}

pub(super) fn consent_changed(consent: bool) {
    if ENABLED.load(Ordering::Relaxed) {
        push(Entry::Consent { consent });
    }
}

pub(super) fn tags_changed() {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let tags: BTreeMap<String, String> = FACTS
        .lock_ignore_poison()
        .tags()
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    if let Some(mut queue) = routing::lock(&QUEUE) {
        queue.set_tags(tags);
    }
}

pub(super) fn event(target: &str, message: String) {
    push(Entry::Event {
        category: category(target).to_owned(),
        logger: target.to_owned(),
        message,
    });
}

pub(super) fn breadcrumb(level: Level, target: &str, message: String) {
    push(Entry::Breadcrumb {
        level: if level == Level::ERROR {
            "error"
        } else if level == Level::WARN {
            "warning"
        } else {
            "info"
        },
        category: category(target).to_owned(),
        message,
        timestamp: js_sys::Date::now() / 1000.0,
    });
}

/// Queues a panic, from the panic hook of the thread that panicked: never waits, drops it before the terms.
pub fn report_panic(message: &str, stack: &str) {
    if !ENABLED.load(Ordering::Relaxed) || !CONSENT.load(Ordering::Relaxed) {
        return;
    }
    push(Entry::Panic {
        message: clip(&scrub::credentials(message), MAX_CHARS),
        stack: clip(&scrub::credentials(stack), MAX_STACK_CHARS),
    });
}

/// What was queued since the last call, as a JSON array; for the page's thread, which cannot wait.
/// None when there is nothing or the engine holds the queue.
pub fn take() -> Option<String> {
    let entries = QUEUE.try_lock_ignore_poison()?.take();
    to_json(&entries)
}
