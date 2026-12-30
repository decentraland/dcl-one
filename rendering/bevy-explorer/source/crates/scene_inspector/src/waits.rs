//! Console answers that wait for something in the world: `/editor_instances wait`,
//! `/editor_isolate` and `/model_ready`. A wait is answered by its owner's check each frame, or at
//! its deadline with what its owner says then; the answer goes through
//! `console::PendingConsoleResponses`, so a caller that waits for it gets it, and a command typed
//! into the console prints it.

use bevy::prelude::*;
use bevy_console::ConsoleResponder;
use console::PendingConsoleResponses;
use tokio::sync::oneshot;

/// Waits pending at once, for each kind.
pub(crate) const MAX_WAITS: usize = 64;
pub(crate) const DEFAULT_WAIT_MS: u64 = 10_000;
pub(crate) const MAX_WAIT_MS: u64 = 30_000;

pub(crate) type Answer = Result<String, String>;

struct Wait<K> {
    key: K,
    deadline: f64,
    sender: oneshot::Sender<Answer>,
}

/// The pending waits of one kind, each for a `K`.
#[derive(Resource)]
pub(crate) struct Waits<K: Send + Sync + 'static>(Vec<Wait<K>>);

impl<K: Send + Sync + 'static> Default for Waits<K> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<K: Send + Sync + 'static> Waits<K> {
    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Waits for `key` until `timeout_ms` from `now` (`DEFAULT_WAIT_MS` unless given,
    /// `MAX_WAIT_MS` at most), answering through `responder`. While `MAX_WAITS` are pending the
    /// refusal is its answer, and this is false.
    pub(crate) fn push(
        &mut self,
        key: K,
        timeout_ms: Option<u64>,
        now: f64,
        pending: &mut PendingConsoleResponses,
        responder: Option<ConsoleResponder>,
    ) -> bool {
        let (sender, receiver) = oneshot::channel();
        pending.push_oneshot(receiver, |answer| answer, responder);
        if self.0.len() >= MAX_WAITS {
            let _ = sender.send(Err(format!("{MAX_WAITS} waits already")));
            return false;
        }
        let ms = timeout_ms.unwrap_or(DEFAULT_WAIT_MS).min(MAX_WAIT_MS);
        self.0.push(Wait {
            key,
            deadline: now + ms as f64 / 1000.0,
            sender,
        });
        true
    }

    /// Answers each wait `check` has an answer for (`None` while it may still come), and
    /// those past their deadline with `late`.
    pub(crate) fn answer(
        &mut self,
        now: f64,
        mut check: impl FnMut(&K) -> Option<Answer>,
        late: impl Fn(&K) -> Answer,
    ) {
        let waits = std::mem::take(&mut self.0);
        for wait in waits {
            let answer =
                check(&wait.key).or_else(|| (now >= wait.deadline).then(|| late(&wait.key)));
            match answer {
                Some(answer) => {
                    let _ = wait.sender.send(answer);
                }
                None => self.0.push(wait),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn received(receiver: &mut oneshot::Receiver<Answer>) -> Option<Answer> {
        receiver.try_recv().ok()
    }

    #[test]
    fn a_wait_is_answered_by_its_check_or_at_its_deadline() {
        let mut waits = Waits::<&'static str>::default();
        let (sender, mut a) = oneshot::channel();
        waits.0.push(Wait {
            key: "a",
            deadline: 1.0,
            sender,
        });
        let (sender, mut b) = oneshot::channel();
        waits.0.push(Wait {
            key: "b",
            deadline: 1.0,
            sender,
        });

        waits.answer(
            0.5,
            |k| (*k == "a").then(|| Ok("ready".into())),
            |k| Err(k.to_string()),
        );
        assert_eq!(received(&mut a), Some(Ok("ready".into())));
        assert_eq!(received(&mut b), None);

        waits.answer(1.0, |_| None, |k| Err(format!("{k} late")));
        assert_eq!(received(&mut b), Some(Err("b late".into())));
        assert!(waits.is_empty());
    }

    #[test]
    fn waits_are_bounded_and_their_timeouts_capped() {
        let mut waits = Waits::<u32>::default();
        let mut pending = PendingConsoleResponses::default();
        for key in 0..MAX_WAITS as u32 {
            assert!(waits.push(key, Some(u64::MAX), 0.0, &mut pending, None));
        }
        // a wait past the bound is answered with its refusal at once, not kept
        assert!(!waits.push(0, None, 0.0, &mut pending, None));
        assert_eq!(waits.0.len(), MAX_WAITS);
        assert!(waits
            .0
            .iter()
            .all(|w| w.deadline == MAX_WAIT_MS as f64 / 1000.0));
    }
}
