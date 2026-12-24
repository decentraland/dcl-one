//! Each review's thread in the curators' channel
//! (`builder.collection_slack_threads`) and the reactions on its first
//! message.
//!
//! A collection's current thread is its newest recorded row. A publication
//! (each third-party batch included) and changes submitted on an approved
//! collection post their notice as the root of a new thread; every other
//! notice replies in the current one, which starts with a short root when
//! there is none, when its root is gone or when it is in another channel
//! than the configured one. After every notice, report and sync the root's
//! reactions are set to the review's state ([`reactions`]) as it stands then
//! and diffed against the ones the bot set before, which the row keeps and
//! replicas store under a compare-and-set. The root shows
//! `review-pls` when the committee's queue listed the collection to review
//! at the last notice, report or sync; a change of the chain copy alone
//! triggers none.
//!
//! Every root is posted under a claim, a row with no `ts` that a partial
//! unique index keeps to one per collection, so replicas never open two
//! threads at once: the winner posts and records the root on its row, and
//! the others wait, holding no connection, for that thread and post in it.
//! A claim older than [`CLAIM_HOLDS`] is taken over.

use std::time::Duration;

use chrono::{NaiveDateTime, TimeDelta};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::slack::{Body, Bot, Posted, missing_message};
use crate::review::VALIDATOR;

/// A review thread's row.
pub(crate) struct Thread {
    id: Uuid,
    pub channel_id: String,
    pub ts: String,
}

/// How long a claim keeps other notices from posting a root: longer than
/// the one Slack call it covers ([`super::slack::TIMEOUT`]) with room for
/// the database around it.
pub(crate) const CLAIM_HOLDS: TimeDelta = TimeDelta::seconds(60);
const CLAIM_POLL: Duration = Duration::from_millis(100);
/// How many times one sync reads the state again after changing the root's reactions.
const SYNC_ROUNDS: usize = 4;

/// What opens a thread.
enum Root<'a> {
    /// A notice that starts a review, posted as the root.
    Notice(&'a str),
    /// A short root for a notice that found no thread.
    Short,
    /// A message Slack already put outside its thread.
    Posted(Posted),
}

/// The thread a start ended in, and whether its root is the caller's.
struct Opened {
    thread: Thread,
    ours: bool,
}

/// A row as a waiting start reads it: its channel and `ts` once recorded,
/// and whether its claim is older than [`CLAIM_HOLDS`].
type ClaimRow = (Option<String>, Option<String>, bool);

/// What a thread's root says of its collection.
pub(crate) struct Collection {
    pub id: Uuid,
    name: String,
    owner: String,
    third_party: bool,
}

type CollectionRow = (
    String,
    String,
    bool,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<Vec<String>>,
    Option<String>,
    Option<NaiveDateTime>,
    bool,
    Option<NaiveDateTime>,
);

/// The curator's side of a review: its status, whether it has an
/// assignee and whether the validator decided it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Curation<'a> {
    pub status: &'a str,
    pub assigned: bool,
    pub by_validator: bool,
}

/// The review's state the reactions show.
#[derive(Debug, Default)]
pub(crate) struct ReviewState<'a> {
    pub curation: Option<Curation<'a>>,
    /// The collection is in the committee's queue to review
    /// ([`crate::collections::listing::to_review`]).
    pub awaiting: bool,
    pub started_at: Option<NaiveDateTime>,
    /// The newest start's request is not settled.
    pub running: bool,
    /// The newest start's verdict: its event type and payload.
    pub verdict: Option<(String, Map<String, Value>)>,
    pub approved_at: Option<NaiveDateTime>,
}

pub(crate) const AWAITING_CURATOR: &str = "review-pls";
pub(crate) const ASSIGNED: &str = "eyes";
pub(crate) const APPROVED: &str = "white_check_mark";
pub(crate) const REJECTED: &str = "x";
pub(crate) const AUTOMATED_RUNNING: &str = "hourglass_flowing_sand";
pub(crate) const AUTOMATED_PASSED: &str = "large_green_circle";
pub(crate) const AUTOMATED_WARNINGS: &str = "large_yellow_circle";
pub(crate) const AUTOMATED_REJECTED: &str = "red_circle";
pub(crate) const AUTOMATED_UNDECIDED: &str = "white_circle";

/// The reasons of an automated error after which nothing re-sends the
/// validation.
const FINAL_ERRORS: [&str; 2] = ["sweep_exhausted", "too_large"];

/// The reactions a review thread's root carries: at most one for the
/// curator and one for the automated review.
pub(crate) fn reactions(state: &ReviewState<'_>) -> Vec<&'static str> {
    let automated = automated(state);
    // The queue lists a third-party collection by its request, whatever its items' curations say.
    let curator = state
        .awaiting
        .then_some(AWAITING_CURATOR)
        .or(match state.curation {
            Some(Curation {
                status: "approved", ..
            }) => Some(APPROVED),
            // The validator's rejection is the automated review's reaction.
            Some(Curation {
                status: "rejected",
                by_validator,
                ..
            }) => (!by_validator).then_some(REJECTED),
            Some(Curation {
                status: "pending",
                assigned: true,
                ..
            }) => Some(ASSIGNED),
            _ => None,
        });
    curator.into_iter().chain(automated).collect()
}

fn automated(state: &ReviewState<'_>) -> Option<&'static str> {
    let started = state.started_at?;
    let approved = state.curation.is_some_and(|c| c.status == "approved");
    // A run older than the last approval belongs to the previous review.
    if !approved && state.approved_at.is_some_and(|at| started < at) {
        return None;
    }
    let Some((kind, payload)) = &state.verdict else {
        // A request settled with no verdict was superseded: nothing reviews it.
        return state.running.then_some(AUTOMATED_RUNNING);
    };
    Some(match kind.as_str() {
        "review.automated_passed" if warned(payload) => AUTOMATED_WARNINGS,
        "review.automated_passed" => AUTOMATED_PASSED,
        "review.automated_rejected" => AUTOMATED_REJECTED,
        "review.automated_error"
            if !FINAL_ERRORS.contains(
                &payload
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            ) =>
        {
            AUTOMATED_RUNNING
        }
        _ => AUTOMATED_UNDECIDED,
    })
}

fn warned(payload: &Map<String, Value>) -> bool {
    payload
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("findings").and_then(Value::as_array))
        .flatten()
        .any(|finding| finding.get("severity").and_then(Value::as_str) == Some("warning"))
}

/// A third-party collection's request only holds its assignee; its
/// decisions are its items' newest curations: pending while any waits,
/// rejected once none waits and any was rejected, approved otherwise.
fn summarized(statuses: &[String]) -> &'static str {
    if statuses.is_empty() || statuses.iter().any(|s| s == "pending") {
        "pending"
    } else if statuses.iter().any(|s| s == "rejected") {
        "rejected"
    } else {
        "approved"
    }
}

const CHANNEL_ID_LEN: std::ops::RangeInclusive<usize> = 7..=32;

/// Whether `channel` is a channel id rather than a name.
fn is_channel_id(channel: &str) -> bool {
    CHANNEL_ID_LEN.contains(&channel.len())
        && channel.starts_with(['C', 'G'])
        && channel
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

impl Bot {
    /// Posts `text` as the root of a new thread when `new_review`, else in
    /// the current one, then sets its reactions.
    pub(crate) async fn notice(
        &self,
        collection: Uuid,
        text: &str,
        new_review: bool,
    ) -> sqlx::Result<()> {
        let Some((collection, _)) = self.collection(collection).await? else {
            return Ok(());
        };
        let thread = if new_review {
            match self.open(&collection, Root::Notice(text)).await? {
                Some(Opened { thread, ours: true }) => Some(thread),
                // Another start of this collection won: the notice joins its thread.
                Some(_) => self.reply(&collection, text).await?,
                None => None,
            }
        } else {
            self.reply(&collection, text).await?
        };
        if let Some(thread) = thread {
            self.sync_thread(&collection, thread).await?;
        }
        Ok(())
    }

    /// Sets the reactions of the collection's current thread.
    pub(crate) async fn sync(&self, collection: Uuid) -> sqlx::Result<()> {
        let Some((collection, _)) = self.collection(collection).await? else {
            return Ok(());
        };
        if let Some(thread) = self.latest(collection.id).await? {
            self.sync_thread(&collection, thread).await?;
        }
        Ok(())
    }

    /// The collection and the state of its review; `None` once it is gone.
    pub(crate) async fn collection(
        &self,
        collection: Uuid,
    ) -> sqlx::Result<Option<(Collection, OwnedState)>> {
        let mut conn = self.pool.acquire().await?;
        let flow = crate::review::enabled_with(&mut conn, self.validator)
            .await
            .map_err(|e| sqlx::Error::Protocol(e.to_string()))?;
        // The condition is NULL for a collection with no curation that the chain already approved or reviewed.
        let awaiting = sqlx::query_scalar::<_, Option<bool>>(sqlx::AssertSqlSafe(
            crate::collections::listing::to_review(flow),
        ))
        .bind(collection)
        .fetch_optional(&mut *conn)
        .await?
        .flatten()
        .unwrap_or(false);
        let row: Option<CollectionRow> = sqlx::query_as(
            "SELECT c.name, c.eth_address, c.third_party_id IS NOT NULL, \
               k.status, k.assignee, k.reviewed_by, \
               (SELECT array_agg(n.status) FROM ( \
                  SELECT DISTINCT ON (ic.item_id) ic.status FROM builder.item_curations ic \
                  JOIN builder.items i ON i.id = ic.item_id \
                  WHERE i.collection_id = c.id AND c.third_party_id IS NOT NULL \
                  ORDER BY ic.item_id, ic.created_at DESC) n), \
               s.payload->>'validationId', s.created_at, \
               EXISTS (SELECT 1 FROM builder.validation_requests r WHERE r.collection_id = c.id \
                 AND r.id::text = s.payload->>'validationId' AND r.settled_at IS NULL), \
               (SELECT max(a.created_at) FROM builder.collection_events a \
                  WHERE a.collection_id = c.id AND a.type = 'review.approved') \
             FROM builder.collections c \
             LEFT JOIN LATERAL (SELECT status, assignee, reviewed_by FROM builder.collection_curations \
               WHERE collection_id = c.id ORDER BY created_at DESC LIMIT 1) k ON true \
             LEFT JOIN LATERAL (SELECT payload, created_at FROM builder.collection_events \
               WHERE collection_id = c.id AND type = 'review.automated_started' \
               ORDER BY created_at DESC, id DESC LIMIT 1) s ON true \
             WHERE c.id = $1",
        )
        .bind(collection)
        .fetch_optional(&mut *conn)
        .await?;
        let Some((
            name,
            owner,
            third_party,
            status,
            assignee,
            reviewed_by,
            item_statuses,
            validation,
            started_at,
            running,
            approved_at,
        )) = row
        else {
            return Ok(None);
        };
        let verdict = match &validation {
            Some(validation) => super::events::verdict_of(&mut conn, collection, validation)
                .await
                .map_err(|e| sqlx::Error::Protocol(e.to_string()))?,
            None => None,
        };
        let item_statuses = item_statuses.unwrap_or_default();
        let status = if third_party {
            (status.is_some() || !item_statuses.is_empty())
                .then(|| summarized(&item_statuses).to_string())
        } else {
            status
        };
        Ok(Some((
            Collection {
                id: collection,
                name,
                owner,
                third_party,
            },
            OwnedState {
                status,
                awaiting,
                assigned: assignee.is_some(),
                by_validator: !third_party && reviewed_by.as_deref() == Some(VALIDATOR),
                started_at,
                running,
                verdict,
                approved_at,
            },
        )))
    }

    async fn latest(&self, collection: Uuid) -> sqlx::Result<Option<Thread>> {
        let row: Option<(Uuid, String, String)> = sqlx::query_as(
            "SELECT id, channel_id, ts FROM builder.collection_slack_threads \
             WHERE collection_id = $1 AND ts IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .bind(collection)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|(id, channel_id, ts)| Thread { id, channel_id, ts }))
    }

    /// The newest thread, unless it is known to be in another channel than
    /// the configured one.
    async fn current(&self, collection: Uuid) -> sqlx::Result<Option<Thread>> {
        let channel = if is_channel_id(&self.slack.channel) {
            Some(self.slack.channel.clone())
        } else {
            self.channel_id.lock().expect("channel id").clone()
        };
        Ok(self
            .latest(collection)
            .await?
            .filter(|thread| channel.as_ref().is_none_or(|c| *c == thread.channel_id)))
    }

    /// Opens the collection's next thread under a claim; `None` when Slack
    /// refused the root, the collection is gone or no thread appeared in
    /// time.
    async fn open(&self, collection: &Collection, root: Root<'_>) -> sqlx::Result<Option<Opened>> {
        let deadline =
            tokio::time::Instant::now() + CLAIM_HOLDS.to_std().expect("positive hold") * 2;
        loop {
            sqlx::query(
                "DELETE FROM builder.collection_slack_threads \
                 WHERE collection_id = $1 AND ts IS NULL \
                   AND claimed_at < timezone('UTC', clock_timestamp()) - $2::interval",
            )
            .bind(collection.id)
            .bind(CLAIM_HOLDS)
            .execute(&self.pool)
            .await?;
            let mine = Uuid::new_v4();
            // The no-op update returns the claim that holds the collection when it is not ours.
            let held: Option<Uuid> = sqlx::query_scalar(
                "INSERT INTO builder.collection_slack_threads (id, collection_id, claimed_at) \
                 SELECT $1, id, timezone('UTC', clock_timestamp()) FROM builder.collections WHERE id = $2 \
                 ON CONFLICT (collection_id) WHERE ts IS NULL \
                 DO UPDATE SET claimed_at = builder.collection_slack_threads.claimed_at \
                 RETURNING id",
            )
            .bind(mine)
            .bind(collection.id)
            .fetch_optional(&self.pool)
            .await?;
            let Some(held) = held else {
                return Ok(None);
            };
            if held == mine {
                return self.post_root(collection, mine, root).await;
            }
            if let Some(thread) = self.await_claim(held).await? {
                return Ok(Some(Opened {
                    thread,
                    ours: false,
                }));
            }
            if tokio::time::Instant::now() >= deadline {
                tracing::warn!(collection = %collection.id, "no curation thread was opened in time");
                return Ok(None);
            }
        }
    }

    /// Posts the root of the claim `claim` holds and records it on its row.
    async fn post_root(
        &self,
        collection: &Collection,
        claim: Uuid,
        root: Root<'_>,
    ) -> sqlx::Result<Option<Opened>> {
        if !matches!(root, Root::Notice(_))
            && let Some(thread) = self.current(collection.id).await?
        {
            // Another replica recorded a thread since this notice looked.
            self.release(claim).await?;
            return Ok(Some(Opened {
                thread,
                ours: false,
            }));
        }
        let posted = match root {
            Root::Notice(text) => self.post(text, None).await,
            Root::Short => self.post(&self.root_text(collection), None).await,
            Root::Posted(posted) => Ok(posted),
        };
        let Ok(posted) = posted else {
            self.release(claim).await?;
            return Ok(None);
        };
        let recorded = sqlx::query(
            "UPDATE builder.collection_slack_threads \
             SET channel_id = $2, ts = $3, claimed_at = NULL WHERE id = $1 AND ts IS NULL",
        )
        .bind(claim)
        .bind(&posted.channel)
        .bind(&posted.ts)
        .execute(&self.pool)
        .await?
        .rows_affected();
        if recorded == 0 {
            tracing::warn!(collection = %collection.id, ts = %posted.ts, "a curation thread's claim was taken over or its collection deleted before its root was recorded");
            return Ok(None);
        }
        Ok(Some(Opened {
            thread: Thread {
                id: claim,
                channel_id: posted.channel,
                ts: posted.ts,
            },
            ours: true,
        }))
    }

    async fn release(&self, claim: Uuid) -> sqlx::Result<()> {
        sqlx::query("DELETE FROM builder.collection_slack_threads WHERE id = $1 AND ts IS NULL")
            .bind(claim)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// The thread the claim `claim` recorded; `None` once it is released,
    /// gone or older than [`CLAIM_HOLDS`].
    async fn await_claim(&self, claim: Uuid) -> sqlx::Result<Option<Thread>> {
        loop {
            let row: Option<ClaimRow> = sqlx::query_as(
                "SELECT channel_id, ts, \
                   COALESCE(claimed_at < timezone('UTC', clock_timestamp()) - $2::interval, false) \
                 FROM builder.collection_slack_threads WHERE id = $1",
            )
            .bind(claim)
            .bind(CLAIM_HOLDS)
            .fetch_optional(&self.pool)
            .await?;
            match row {
                Some((Some(channel_id), Some(ts), _)) => {
                    return Ok(Some(Thread {
                        id: claim,
                        channel_id,
                        ts,
                    }));
                }
                Some((_, _, false)) => tokio::time::sleep(CLAIM_POLL).await,
                _ => return Ok(None),
            }
        }
    }

    /// Forgets the thread and the collection's older ones, so the next
    /// notice starts a new thread instead of joining a previous review's.
    async fn drop_thread(
        &self,
        collection: &Collection,
        thread: &Thread,
        error: &str,
    ) -> sqlx::Result<()> {
        tracing::info!(collection = %collection.id, ts = %thread.ts, %error, "a curation thread's root is gone: dropping it");
        sqlx::query(
            "DELETE FROM builder.collection_slack_threads t USING builder.collection_slack_threads gone \
             WHERE gone.id = $1 AND t.collection_id = gone.collection_id AND t.ts IS NOT NULL \
               AND (t.created_at, t.id) <= (gone.created_at, gone.id)",
        )
        .bind(thread.id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    fn root_text(&self, collection: &Collection) -> String {
        format!(
            "{} Review of {} by {}",
            if collection.third_party {
                "📦"
            } else {
                "🎨"
            },
            self.links.collection(collection.id, &collection.name),
            self.links.person(&collection.owner, false)
        )
    }

    /// Posts `text` in the collection's current thread, starting one when
    /// there is none or its root is gone; the thread it went to.
    pub(crate) async fn reply(
        &self,
        collection: &Collection,
        text: &str,
    ) -> sqlx::Result<Option<Thread>> {
        let thread = match self.current(collection.id).await? {
            Some(thread) => Some(thread),
            None => self.open(collection, Root::Short).await?.map(|o| o.thread),
        };
        let Some(mut thread) = thread else {
            return Ok(None);
        };
        let mut posted = self.post(text, Some(&thread.ts)).await;
        if let Err(error) = &posted
            && missing_message(error)
        {
            self.drop_thread(collection, &thread, error).await?;
            let Some(started) = self.open(collection, Root::Short).await? else {
                return Ok(None);
            };
            thread = started.thread;
            posted = self.post(text, Some(&thread.ts)).await;
        }
        match posted {
            // Replies go to the configured channel: when it moved since the thread started, the message landed
            // there without its thread, and becomes the root of the next one.
            Ok(posted) if posted.channel != thread.channel_id => Ok(self
                .open(collection, Root::Posted(posted))
                .await?
                .map(|o| o.thread)),
            _ => Ok(Some(thread)),
        }
    }

    /// Sets the root's reactions to the review's state as it stands now,
    /// and stores what Slack took.
    ///
    /// Replicas sync the same root at once, and a caller may have waited on
    /// a claim or on uploads: each round reads the state and the stored
    /// reactions again, stores under a compare-and-set, and a round that
    /// changed anything, on the row or on Slack, is followed by another. A round whose store lost
    /// hands what it did on Slack to the next one ([`on_slack`]).
    pub(crate) async fn sync_thread(
        &self,
        collection: &Collection,
        thread: Thread,
    ) -> sqlx::Result<()> {
        let mut unstored: Option<Unstored> = None;
        for _ in 0..SYNC_ROUNDS {
            let Some((_, state)) = self.collection(collection.id).await? else {
                return Ok(());
            };
            let stored: Option<Vec<String>> = sqlx::query_scalar(
                "SELECT reactions FROM builder.collection_slack_threads WHERE id = $1",
            )
            .bind(thread.id)
            .fetch_optional(&self.pool)
            .await?;
            let Some(stored) = stored else {
                return Ok(());
            };
            let current = on_slack(&stored, unstored.as_ref());
            let mut removed = Vec::new();
            let mut added = false;
            let wanted = reactions(&state.borrowed());
            let mut kept: Vec<String> = current
                .iter()
                .filter(|name| wanted.contains(&name.as_str()))
                .cloned()
                .collect();
            let target = |name: &str| json!({ "channel": thread.channel_id, "timestamp": thread.ts, "name": name });
            for name in current
                .iter()
                .filter(|name| !wanted.contains(&name.as_str()))
            {
                match self
                    .call(
                        "reactions.remove",
                        Body::Json(target(name)),
                        &["no_reaction"],
                    )
                    .await
                {
                    Ok(_) => removed.push(name.clone()),
                    Err(error) if missing_message(&error) => {
                        return self.drop_thread(collection, &thread, &error).await;
                    }
                    Err(_) => kept.push(name.clone()),
                }
            }
            for name in wanted
                .iter()
                .filter(|name| !current.iter().any(|c| c == *name))
            {
                match self
                    .call(
                        "reactions.add",
                        Body::Json(target(name)),
                        &["already_reacted"],
                    )
                    .await
                {
                    Ok(_) => {
                        added = true;
                        kept.push((*name).to_string());
                    }
                    Err(error) if missing_message(&error) => {
                        return self.drop_thread(collection, &thread, &error).await;
                    }
                    Err(_) => {}
                }
            }
            let changed =
                kept.len() != stored.len() || kept.iter().any(|name| !stored.contains(name));
            // A round that only touched Slack still stores, so the compare-and-set tells it of another replica's write.
            if !changed && removed.is_empty() && !added {
                return Ok(());
            }
            let won = sqlx::query(
                "UPDATE builder.collection_slack_threads SET reactions = $2 \
                 WHERE id = $1 AND reactions = $3",
            )
            .bind(thread.id)
            .bind(&kept)
            .bind(&stored)
            .execute(&self.pool)
            .await?
            .rows_affected()
                > 0;
            unstored = (!won).then_some(Unstored { kept, removed });
        }
        tracing::warn!(collection = %collection.id, ts = %thread.ts, "a curation thread's reactions did not settle");
        Ok(())
    }
}

/// What a round whose store lost left on the root: the reactions it holds
/// there and the ones it took off.
struct Unstored {
    kept: Vec<String>,
    removed: Vec<String>,
}

/// The root's reactions as the next round must diff them: the stored ones,
/// which another replica wrote, corrected by what this sync did on Slack
/// and could not store.
fn on_slack(stored: &[String], unstored: Option<&Unstored>) -> Vec<String> {
    let Some(Unstored { kept, removed }) = unstored else {
        return stored.to_vec();
    };
    stored
        .iter()
        .filter(|name| !removed.contains(name))
        .chain(kept.iter().filter(|name| !stored.contains(name)))
        .cloned()
        .collect()
}

/// [`ReviewState`] as read.
#[derive(Debug, Default)]
pub(crate) struct OwnedState {
    status: Option<String>,
    awaiting: bool,
    assigned: bool,
    by_validator: bool,
    started_at: Option<NaiveDateTime>,
    running: bool,
    verdict: Option<(String, Map<String, Value>)>,
    approved_at: Option<NaiveDateTime>,
}

impl OwnedState {
    fn borrowed(&self) -> ReviewState<'_> {
        ReviewState {
            curation: self.status.as_deref().map(|status| Curation {
                status,
                assigned: self.assigned,
                by_validator: self.by_validator,
            }),
            awaiting: self.awaiting,
            started_at: self.started_at,
            running: self.running,
            verdict: self.verdict.clone(),
            approved_at: self.approved_at,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(minute: u32) -> Option<NaiveDateTime> {
        chrono::NaiveDate::from_ymd_opt(2026, 12, 1)
            .unwrap()
            .and_hms_opt(12, minute, 0)
    }

    fn curation(status: &str) -> Option<Curation<'_>> {
        Some(Curation {
            status,
            assigned: false,
            by_validator: false,
        })
    }

    fn verdict(kind: &str, payload: Value) -> Option<(String, Map<String, Value>)> {
        Some((kind.into(), payload.as_object().cloned().unwrap()))
    }

    #[test]
    fn a_review_shows_the_curator_and_the_automated_review() {
        let none: Vec<&str> = Vec::new();
        assert_eq!(reactions(&ReviewState::default()), none);
        assert_eq!(
            reactions(&ReviewState {
                awaiting: true,
                ..Default::default()
            }),
            [AWAITING_CURATOR],
            "a published collection no curation was opened for yet is in the queue"
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: curation("pending"),
                started_at: at(1),
                running: true,
                ..Default::default()
            }),
            [AUTOMATED_RUNNING],
            "a running review is not in the curators' queue yet"
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: curation("pending"),
                awaiting: true,
                started_at: at(1),
                ..Default::default()
            }),
            [AWAITING_CURATOR],
            "a request settled with no verdict is not running"
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: Some(Curation {
                    status: "pending",
                    assigned: true,
                    by_validator: false
                }),
                started_at: at(1),
                verdict: verdict("review.automated_passed", json!({ "items": [] })),
                ..Default::default()
            }),
            [ASSIGNED, AUTOMATED_PASSED]
        );
        assert_eq!(
            reactions(&ReviewState {
                awaiting: true,
                started_at: at(1),
                verdict: verdict("review.automated_passed", json!({ "items": [] })),
                ..Default::default()
            }),
            [AWAITING_CURATOR, AUTOMATED_PASSED],
            "a pass with no curation yet waits for a curator"
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: curation("pending"),
                awaiting: true,
                started_at: at(1),
                verdict: verdict(
                    "review.automated_passed",
                    json!({ "items": [{ "findings": [{ "severity": "warning" }] }] })
                ),
                ..Default::default()
            }),
            [AWAITING_CURATOR, AUTOMATED_WARNINGS]
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: Some(Curation {
                    status: "rejected",
                    assigned: false,
                    by_validator: true
                }),
                started_at: at(1),
                verdict: verdict("review.automated_rejected", json!({})),
                ..Default::default()
            }),
            [AUTOMATED_REJECTED],
            "the validator's rejection is not a curator's"
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: curation("rejected"),
                ..Default::default()
            }),
            [REJECTED]
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: curation("approved"),
                ..Default::default()
            }),
            [APPROVED]
        );
    }

    #[test]
    fn an_error_runs_until_it_is_final_and_an_old_run_belongs_to_its_review() {
        let error = |reason: &str, awaiting: bool| ReviewState {
            curation: curation("pending"),
            awaiting,
            started_at: at(1),
            verdict: verdict("review.automated_error", json!({ "reason": reason })),
            ..Default::default()
        };
        assert_eq!(reactions(&error("timeout", false)), [AUTOMATED_RUNNING]);
        assert_eq!(
            reactions(&error("sweep_exhausted", true)),
            [AWAITING_CURATOR, AUTOMATED_UNDECIDED]
        );
        assert_eq!(
            reactions(&ReviewState {
                curation: curation("pending"),
                awaiting: true,
                started_at: at(1),
                verdict: verdict("review.human_required", json!({})),
                ..Default::default()
            }),
            [AWAITING_CURATOR, AUTOMATED_UNDECIDED]
        );
        let old_run = ReviewState {
            curation: curation("pending"),
            awaiting: true,
            started_at: at(1),
            running: false,
            verdict: verdict("review.automated_passed", json!({})),
            approved_at: at(2),
        };
        assert_eq!(reactions(&old_run), [AWAITING_CURATOR]);
        let approved = ReviewState {
            curation: curation("approved"),
            awaiting: false,
            ..old_run
        };
        assert_eq!(reactions(&approved), [APPROVED, AUTOMATED_PASSED]);
    }

    #[test]
    fn a_third_party_review_is_its_items_curations() {
        let statuses = |s: &[&str]| s.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(summarized(&statuses(&[])), "pending");
        assert_eq!(summarized(&statuses(&["approved", "pending"])), "pending");
        assert_eq!(summarized(&statuses(&["approved", "rejected"])), "rejected");
        assert_eq!(summarized(&statuses(&["approved"])), "approved");
        assert_eq!(
            reactions(&ReviewState {
                curation: curation("approved"),
                awaiting: true,
                ..Default::default()
            }),
            [AWAITING_CURATOR],
            "its request keeps it in the queue once every item is approved"
        );
    }

    #[test]
    fn a_round_that_lost_its_store_diffs_against_what_it_left_on_slack() {
        let names = |s: &[&str]| s.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(on_slack(&names(&[ASSIGNED]), None), [ASSIGNED]);
        assert_eq!(
            on_slack(
                &names(&[ASSIGNED]),
                Some(&Unstored {
                    kept: names(&[AWAITING_CURATOR]),
                    removed: Vec::new(),
                })
            ),
            [ASSIGNED, AWAITING_CURATOR],
            "the reaction it added is still there for the next round to take off"
        );
        assert_eq!(
            on_slack(
                &names(&[APPROVED, AUTOMATED_PASSED]),
                Some(&Unstored {
                    kept: Vec::new(),
                    removed: names(&[APPROVED]),
                })
            ),
            [AUTOMATED_PASSED],
            "the reaction it took off is gone, whatever the winner stored"
        );
    }

    #[test]
    fn a_channel_id_is_told_from_a_name() {
        assert!(is_channel_id("C0EXAMPLE1"));
        assert!(is_channel_id("G0123456"));
        assert!(!is_channel_id("curation-example"));
        assert!(!is_channel_id("C01"));
    }
}
