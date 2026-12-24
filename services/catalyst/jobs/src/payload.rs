//! Bounded, per-consumer mailboxes for explicitly enabled PostgreSQL channels.
//! A missed hint requires a full read. Empty payloads are reserved for that signal.
use std::collections::BTreeSet;
use std::sync::Arc;

use parking_lot::Mutex;
use tokio::sync::Notify;

use super::Jobs;

#[derive(Default)]
pub(super) struct Channels {
    pub(super) names: &'static [&'static str],
    state: Mutex<Subscriptions>,
}

#[derive(Default)]
struct Subscriptions {
    started: bool,
    readers: Vec<Arc<Mailbox>>,
}

struct Mailbox {
    accepts: fn(&str) -> bool,
    pending: Mutex<BTreeSet<String>>,
    ready: Notify,
}

impl Mailbox {
    fn enqueue(&self, key: &str) {
        Jobs::coalesce_hint(&mut self.pending.lock(), key);
        self.ready.notify_one();
    }
}

impl Channels {
    pub(super) fn catch_up(&self) {
        let mut state = self.state.lock();
        state.started = true;
        for reader in &state.readers {
            reader.enqueue("");
        }
    }

    pub(super) fn dispatch(&self, channel: &str, payload: &str) {
        if !self.names.contains(&channel) || payload.is_empty() || payload.len() > 4096 {
            return;
        }
        for reader in &self.state.lock().readers {
            if (reader.accepts)(payload) {
                reader.enqueue(payload);
            }
        }
    }
}

impl Jobs {
    /// Coalesce channel hints in a listener or a downstream worker. An
    /// empty key or an overflow requests one full read covering every key.
    pub fn coalesce_hint(pending: &mut BTreeSet<String>, key: &str) {
        if key.is_empty() || pending.len() >= 1024 {
            pending.clear();
            pending.insert(String::new());
        } else if !pending.contains("") {
            pending.insert(key.to_owned());
        }
    }

    /// Signal a local handler after queuing payloads. No database notification
    /// is sent and a retained callback cannot extend the registry's lifetime.
    pub fn local_waker(&self, topic: &'static str) -> impl Fn() + Send + Sync + use<> {
        let subscribers = Arc::downgrade(&self.wakes.subscribers);
        move || {
            if let Some(subscribers) = subscribers.upgrade() {
                subscribers.signal(topic);
            }
        }
    }

    /// Enable named PostgreSQL channels before any observer starts listening.
    pub fn with_hint_channels(mut self, names: &'static [&'static str]) -> Self {
        self.assert_wake_setup_open();
        self.wakes.payloads = Arc::new(Channels {
            names,
            ..Channels::default()
        });
        self
    }

    /// Run a reader alongside the shared listener. The filter runs inline and
    /// must be cheap. Call the reader with an empty key on startup, reconnect
    /// and overflow so it can recover from its authoritative data.
    pub fn on_channel_hints<F, Fut>(
        &self,
        name: &'static str,
        accepts: fn(&str) -> bool,
        mut read: F,
    ) where
        F: FnMut(String) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let reader = Arc::new(Mailbox {
            accepts,
            pending: Mutex::default(),
            ready: Notify::new(),
        });
        {
            let mut state = self.wakes.payloads.state.lock();
            if state.started {
                reader.enqueue("");
            }
            state.readers.push(reader.clone());
        }
        let cancel = self.root_token();
        self.observe(name, async move {
            let run = async {
                loop {
                    reader.ready.notified().await;
                    let batch = std::mem::take(&mut *reader.pending.lock());
                    for payload in batch {
                        if let Err(error) = crate::catch_panic(async { read(payload).await }).await
                        {
                            tracing::warn!(name, %error, "channel hint reader panicked");
                        }
                        tokio::task::yield_now().await;
                    }
                }
            };
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {},
                () = run => {},
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(start_paused = true)]
    async fn local_hints_wake_only_their_handler_in_the_shared_media_dispatcher() {
        let jobs = Jobs::new();
        let signal = jobs.local_waker("key-change");
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let config = crate::PeriodicCfg::every(std::time::Duration::from_secs(600));
        jobs.register_media_with_handoff(
            "keys",
            config.clone().with_wake("key-change"),
            move |_| {
                tx.send(()).unwrap();
                std::future::ready(Ok(()))
            },
        );
        jobs.register_media("other", config, |_| std::future::ready(Ok(())));
        jobs.start_media_dispatcher();
        let wait = std::time::Duration::from_secs(2);
        tokio::time::timeout(wait, rx.recv())
            .await
            .unwrap()
            .unwrap();
        signal();
        signal();
        tokio::time::timeout(wait, rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(tokio::time::timeout(wait, rx.recv()).await.is_err());
        assert_eq!(jobs.media_reports()[1].passes, 1);
        assert!(jobs.shutdown(wait).await.is_empty());
    }

    #[tokio::test]
    async fn a_slow_reader_coalesces_and_overflow_requests_one_full_read() {
        let jobs = Jobs::new().with_hint_channels(&["source"]);
        let hints = &jobs.wakes.payloads;
        hints.catch_up();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        jobs.on_channel_hints(
            "reader",
            |s| s.starts_with("key:"),
            move |s| {
                tx.send(s).unwrap();
                std::future::ready(())
            },
        );
        assert_eq!(rx.recv().await.unwrap(), "");
        hints.dispatch("other", "key:unrelated");
        hints.dispatch("source", "other");
        hints.dispatch("source", "key:first");
        hints.dispatch("source", "key:first");
        hints.dispatch("source", "key:second");
        assert_eq!(rx.recv().await.unwrap(), "key:first");
        assert_eq!(rx.recv().await.unwrap(), "key:second");
        for i in 0..1100 {
            hints.dispatch("source", &format!("key:{i}"));
        }
        assert_eq!(rx.recv().await.unwrap(), "");
        hints.dispatch("source", "key:last");
        assert_eq!(rx.recv().await.unwrap(), "key:last");
        jobs.shutdown(std::time::Duration::from_secs(2)).await;
    }
}
