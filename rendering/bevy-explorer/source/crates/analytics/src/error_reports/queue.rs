//! What the web build hands the page: reports in the order they happened, as JSON.

use std::collections::{BTreeMap, VecDeque};

use serde::Serialize;

// A page that stops taking reports keeps the newest.
const MAX_QUEUED: usize = 500;

/// One report for the page's SDK; `kind` tells the page what to do with it.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum Entry {
    Event {
        category: String,
        logger: String,
        message: String,
    },
    Breadcrumb {
        level: &'static str,
        category: String,
        message: String,
        /// Seconds since the epoch.
        timestamp: f64,
    },
    /// An engine panic, the crash.
    Panic {
        message: String,
        stack: String,
    },
    /// Every tag now in force; the page drops those no longer here.
    Tags {
        tags: BTreeMap<String, String>,
    },
    Consent {
        consent: bool,
    },
}

pub(super) struct Queue {
    entries: VecDeque<Entry>,
    tags: BTreeMap<String, String>,
}

impl Queue {
    pub(super) const fn new() -> Self {
        Self {
            entries: VecDeque::new(),
            tags: BTreeMap::new(),
        }
    }

    pub(super) fn push(&mut self, entry: Entry) {
        if self.entries.len() == MAX_QUEUED {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
    }

    /// Queues the tags in force, unless they are the ones the page already has.
    pub(super) fn set_tags(&mut self, tags: BTreeMap<String, String>) {
        if tags != self.tags {
            self.tags = tags.clone();
            self.push(Entry::Tags { tags });
        }
    }

    /// Everything queued, emptied; serialize it after letting go of the lock.
    pub(super) fn take(&mut self) -> VecDeque<Entry> {
        std::mem::take(&mut self.entries)
    }
}

/// The JSON array of `entries`; none when there is nothing.
pub(super) fn to_json(entries: &VecDeque<Entry>) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    serde_json::to_string(entries).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn consent(consent: bool) -> Entry {
        Entry::Consent { consent }
    }

    #[test]
    fn entries_keep_their_order_and_are_taken_once() {
        let mut queue = Queue::new();
        queue.push(consent(true));
        queue.push(Entry::Panic {
            message: "panicked".into(),
            stack: "Error".into(),
        });
        let taken = queue.take();
        assert_eq!(taken.len(), 2);
        assert_eq!(taken[0], consent(true));
        assert!(queue.take().is_empty());
        assert_eq!(to_json(&queue.take()), None);
    }

    #[test]
    fn a_page_that_does_not_take_keeps_the_newest() {
        let mut queue = Queue::new();
        for i in 0..=MAX_QUEUED {
            queue.push(Entry::Event {
                category: "ipfs".into(),
                logger: "ipfs".into(),
                message: i.to_string(),
            });
        }
        let taken = queue.take();
        assert_eq!(taken.len(), MAX_QUEUED);
        let Entry::Event { message, .. } = &taken[0] else {
            panic!("not an event")
        };
        assert_eq!(message, "1");
    }

    #[test]
    fn tags_are_queued_only_when_they_change() {
        let mut queue = Queue::new();
        let tags = |wallet: &str| BTreeMap::from([("wallet".to_owned(), wallet.to_owned())]);
        queue.set_tags(tags("0xabc"));
        queue.set_tags(tags("0xabc"));
        assert_eq!(queue.take().len(), 1);
        queue.set_tags(tags("0xabc"));
        assert!(queue.take().is_empty());
        queue.set_tags(BTreeMap::new());
        assert_eq!(queue.take().len(), 1);
    }

    #[test]
    fn the_page_reads_each_kind_by_name() {
        let mut queue = Queue::new();
        queue.push(Entry::Event {
            category: "ipfs".into(),
            logger: "ipfs::loader".into(),
            message: "boom".into(),
        });
        queue.push(Entry::Breadcrumb {
            level: "warning",
            category: "ipfs".into(),
            message: "slow".into(),
            timestamp: 12.5,
        });
        queue.push(Entry::Panic {
            message: "panicked".into(),
            stack: "Error\n    at f".into(),
        });
        queue.set_tags(BTreeMap::from([("session_id".to_owned(), "s".to_owned())]));
        queue.push(consent(false));
        let json: serde_json::Value =
            serde_json::from_str(&to_json(&queue.take()).unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!([
                { "kind": "event", "category": "ipfs", "logger": "ipfs::loader", "message": "boom" },
                { "kind": "breadcrumb", "level": "warning", "category": "ipfs", "message": "slow", "timestamp": 12.5 },
                { "kind": "panic", "message": "panicked", "stack": "Error\n    at f" },
                { "kind": "tags", "tags": { "session_id": "s" } },
                { "kind": "consent", "consent": false },
            ])
        );
    }
}
