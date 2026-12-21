//! Resolving collectible urns to entities through the catalyst's active-entities endpoint, in
//! requests of bounded size.

use std::time::Duration;

use bevy::{
    platform::{collections::HashSet, time::Instant},
    prelude::*,
};
use common::util::TaskExt;
use ipfs::{ActiveEntityTask, EntityDefinition, MAX_ACTIVE_ENTITY_POINTERS};

use crate::{source_urns, urn::CollectibleUrn, CollectibleType, Collectibles, PointerResult};

/// The urns one round of requests settles, and the requests that carry them.
pub(crate) struct PointerPlan<T: CollectibleType> {
    /// every urn the round settles, unknown-source names included
    pub requested: HashSet<CollectibleUrn<T>>,
    /// the pointers of each request, at most [`MAX_ACTIVE_ENTITY_POINTERS`] each, in the order
    /// their results are applied
    pub batches: Vec<Vec<CollectibleUrn<T>>>,
}

/// One request's answer: the pointers it carried, what came back, and how long after the round
/// started it came.
pub(crate) type Answer<T> = (
    Vec<CollectibleUrn<T>>,
    Result<Vec<EntityDefinition>, anyhow::Error>,
    Duration,
);

/// What one request of a round came to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct BatchOutcome {
    /// pointers the request carried
    pub count: usize,
    /// pointers no returned entity answered for, or all of them when the request failed
    pub failed_count: usize,
    pub success: bool,
    /// from the round's start to this request's answer
    pub elapsed: Duration,
}

/// A round of active-entities requests in flight, one per batch of its [`plan`], all sent at
/// once and settled together once every one has answered.
pub struct PointerRound<T: CollectibleType> {
    requested: HashSet<CollectibleUrn<T>>,
    started: Instant,
    /// requests still waiting, by their batch's place in the plan
    waiting: Vec<(usize, Vec<CollectibleUrn<T>>, ActiveEntityTask)>,
    /// answers in, by their batch's place in the plan
    answered: Vec<(usize, Answer<T>)>,
}

impl<T: CollectibleType> PointerRound<T> {
    /// Sends one request per batch of `plan` through `send`.
    pub(crate) fn send(
        plan: PointerPlan<T>,
        mut send: impl FnMut(&[CollectibleUrn<T>]) -> ActiveEntityTask,
    ) -> Self {
        let waiting = plan
            .batches
            .into_iter()
            .enumerate()
            .map(|(index, batch)| {
                let task = send(&batch);
                (index, batch, task)
            })
            .collect::<Vec<_>>();
        Self {
            requested: plan.requested,
            started: Instant::now(),
            answered: Vec::with_capacity(waiting.len()),
            waiting,
        }
    }

    /// Collects the answers that have come in; true once every request has answered.
    pub(crate) fn poll(&mut self) -> bool {
        let started = self.started;
        let answered = &mut self.answered;
        self.waiting
            .retain_mut(|(index, batch, task)| match task.complete() {
                Some(result) => {
                    answered.push((*index, (std::mem::take(batch), result, started.elapsed())));
                    false
                }
                None => true,
            });
        self.waiting.is_empty()
    }

    /// The urns the round settles and its answers in the order of its batches, once [`poll`]
    /// has answered true.
    ///
    /// [`poll`]: Self::poll
    pub(crate) fn into_answers(mut self) -> (HashSet<CollectibleUrn<T>>, Vec<Answer<T>>) {
        self.answered.sort_unstable_by_key(|(index, _)| *index);
        let answers = self
            .answered
            .into_iter()
            .map(|(_, answer)| answer)
            .collect();
        (self.requested, answers)
    }
}

/// Takes the urns waiting to be resolved and splits the pointers to ask for into requests of at
/// most [`MAX_ACTIVE_ENTITY_POINTERS`]. None when there is no pointer to ask for.
pub(crate) fn plan<T: CollectibleType>(
    collectibles: &mut Collectibles<T>,
) -> Option<PointerPlan<T>> {
    let requested = std::mem::take(&mut collectibles.pointer_request);

    let mut requested = requested
        .into_iter()
        .filter(|r| !collectibles.pointers.contains_key(r))
        .collect::<HashSet<_>>();

    // fetch an unknown-source name under every source collection, in the same round
    let sources = requested
        .iter()
        .flat_map(source_urns::<T>)
        .filter(|s| !collectibles.pointers.contains_key(s))
        .collect::<Vec<_>>();
    requested.extend(sources);

    // an unknown-source urn stays in the set (to be resolved from the results) but isn't a
    // pointer any server knows
    let mut pointers = requested
        .iter()
        .filter(|urn| urn.unknown_source_name().is_none())
        .cloned()
        .collect::<Vec<_>>();
    if pointers.is_empty() {
        return None;
    }
    pointers.sort_unstable_by(|a, b| a.as_str().cmp(b.as_str()));

    let batches = pointers
        .chunks(MAX_ACTIVE_ENTITY_POINTERS)
        .map(<[_]>::to_vec)
        .collect();
    Some(PointerPlan { requested, batches })
}

/// How an unknown-source name settles from its source collections, taken in priority order: the
/// first that has the name, unless one before it is still unknown because its request failed,
/// in which case the name waits for the retry rather than settle on a lower-priority source.
enum SourceResolution<T: CollectibleType> {
    Found(CollectibleUrn<T>, String),
    Retry,
    Missing,
}

fn resolve_from_sources<T: CollectibleType>(
    collectibles: &Collectibles<T>,
    failed: &HashSet<CollectibleUrn<T>>,
    urn: &CollectibleUrn<T>,
) -> SourceResolution<T> {
    for source in source_urns::<T>(urn) {
        if let Some(PointerResult::Hash(hash)) = collectibles.pointers.get(&source) {
            let hash = hash.clone();
            return SourceResolution::Found(source, hash);
        }
        if failed.contains(&source) {
            return SourceResolution::Retry;
        }
    }
    SourceResolution::Missing
}

/// Applies the answers of a round's requests, in the order of its batches, and reports each
/// request. A failed request settles none of its pointers, so they are asked for again the next
/// time they are wanted; the other requests' results stand. `on_entity` registers each returned
/// entity's files before its pointers resolve to it.
pub(crate) fn settle<T: CollectibleType>(
    collectibles: &mut Collectibles<T>,
    mut requested: HashSet<CollectibleUrn<T>>,
    answers: Vec<Answer<T>>,
    mut on_entity: impl FnMut(&mut EntityDefinition),
) -> Vec<BatchOutcome> {
    let mut sent = Vec::with_capacity(answers.len());
    let mut failed = HashSet::new();

    for (batch, result, elapsed) in answers {
        match result {
            Ok(entities) => {
                for mut entity in entities {
                    on_entity(&mut entity);

                    if entity.metadata.is_none() {
                        warn!("no metadata on {}", entity.id);
                        continue;
                    }
                    for pointer in entity.pointers {
                        let Ok(pointer) = CollectibleUrn::<T>::try_from(pointer.as_str()) else {
                            warn!("bad pointer: {}", pointer);
                            continue;
                        };

                        debug!("{} -> {}", pointer, entity.id);
                        requested.remove(&pointer);
                        collectibles
                            .pointers
                            .insert(pointer, PointerResult::Hash(entity.id.clone()));
                    }
                }
                sent.push((batch, true, elapsed));
            }
            Err(e) => {
                warn!("failed to resolve {} pointers: {e}", batch.len());
                failed.extend(batch.iter().cloned());
                sent.push((batch, false, elapsed));
            }
        }
    }

    let outcomes = sent
        .into_iter()
        .map(|(batch, success, elapsed)| BatchOutcome {
            count: batch.len(),
            failed_count: if success {
                batch.iter().filter(|urn| requested.contains(*urn)).count()
            } else {
                batch.len()
            },
            success,
            elapsed,
        })
        .collect();

    // a failed request's pointers stay unsettled, to be asked for again
    requested.retain(|urn| !failed.contains(urn));

    for urn in requested {
        if urn.unknown_source_name().is_none() {
            // requested but not returned
            debug!("missing {urn}");
            collectibles.pointers.insert(urn, PointerResult::Missing);
            continue;
        }

        // an unknown-source urn is never returned: resolve it from its source collections
        match resolve_from_sources(collectibles, &failed, &urn) {
            SourceResolution::Found(source, hash) => {
                debug!("{urn} -> {source}");
                collectibles
                    .pointers
                    .insert(urn.clone(), PointerResult::Hash(hash));
                collectibles.aliases.insert(urn, source);
            }
            SourceResolution::Retry => debug!("{urn} left to retry"),
            SourceResolution::Missing => {
                debug!("missing {urn}");
                collectibles.pointers.insert(urn, PointerResult::Missing);
            }
        }
    }

    outcomes
}

#[cfg(test)]
mod tests {
    use anyhow::anyhow;

    use super::*;
    use crate::{wearables::Wearable, Emote};

    fn wearable(i: usize) -> CollectibleUrn<Wearable> {
        CollectibleUrn::new(&format!("urn:decentraland:matic:collections-v2:0xabc:{i}")).unwrap()
    }

    fn entity(id: &str, pointers: &[&str]) -> EntityDefinition {
        EntityDefinition {
            id: id.to_owned(),
            pointers: pointers.iter().map(|p| (*p).to_owned()).collect(),
            metadata: Some(serde_json::json!({})),
            ..Default::default()
        }
    }

    /// One entity per pointer, its id named after the pointer.
    fn answer<T: CollectibleType>(batch: &[CollectibleUrn<T>]) -> Vec<EntityDefinition> {
        batch
            .iter()
            .map(|urn| entity(&format!("hash-{urn}"), &[urn.as_str()]))
            .collect()
    }

    fn resolved<T: CollectibleType>(
        collectibles: &Collectibles<T>,
        urn: &CollectibleUrn<T>,
    ) -> Option<String> {
        match collectibles.pointers.get(urn) {
            Some(PointerResult::Hash(hash)) => Some(hash.clone()),
            _ => None,
        }
    }

    fn request_all<T: CollectibleType>(
        collectibles: &mut Collectibles<T>,
        urns: impl IntoIterator<Item = CollectibleUrn<T>>,
    ) {
        collectibles.pointer_request.extend(urns);
    }

    #[test]
    fn more_pointers_than_the_limit_go_out_in_bounded_requests_and_all_resolve() {
        let mut collectibles = Collectibles::<Wearable>::default();
        let urns = (0..2450).map(wearable).collect::<Vec<_>>();
        request_all(&mut collectibles, urns.clone());

        let round = plan(&mut collectibles).expect("pointers to ask for");
        assert!(collectibles.pointer_request.is_empty());
        let sizes = round.batches.iter().map(Vec::len).collect::<Vec<_>>();
        assert_eq!(sizes, [1000, 1000, 450]);
        let carried = round.batches.iter().flatten().collect::<HashSet<_>>();
        assert_eq!(carried.len(), urns.len());
        assert!(urns.iter().all(|urn| carried.contains(urn)));
        drop(carried);

        let results = round
            .batches
            .into_iter()
            .map(|batch| {
                let entities = answer(&batch);
                (batch, Ok(entities), Duration::ZERO)
            })
            .collect();
        let mut registered = 0;
        let outcomes = settle(&mut collectibles, round.requested, results, |_| {
            registered += 1
        });

        assert_eq!(registered, 2450);
        assert_eq!(
            outcomes,
            [1000, 1000, 450].map(|count| BatchOutcome {
                count,
                failed_count: 0,
                success: true,
                elapsed: Duration::ZERO,
            })
        );
        for urn in &urns {
            assert_eq!(
                resolved(&collectibles, urn),
                Some(format!("hash-{urn}")),
                "{urn}"
            );
        }
    }

    #[test]
    fn a_failed_request_leaves_its_pointers_to_retry_and_the_others_resolved() {
        let mut collectibles = Collectibles::<Wearable>::default();
        let urns = (0..2450).map(wearable).collect::<Vec<_>>();
        request_all(&mut collectibles, urns.clone());
        let round = plan(&mut collectibles).expect("pointers to ask for");

        // the first request omits one of its pointers, the second fails outright
        let unanswered = round.batches[0][0].clone();
        let failed = round.batches[1].clone();
        let results = round
            .batches
            .into_iter()
            .enumerate()
            .map(|(i, batch)| {
                let result = match i {
                    0 => Ok(answer(&batch[1..])),
                    1 => Err(anyhow!("503")),
                    _ => Ok(answer(&batch)),
                };
                (batch, result, Duration::ZERO)
            })
            .collect();
        let outcomes = settle(&mut collectibles, round.requested, results, |_| ());

        assert_eq!(
            outcomes,
            [
                BatchOutcome {
                    count: 1000,
                    failed_count: 1,
                    success: true,
                    elapsed: Duration::ZERO,
                },
                BatchOutcome {
                    count: 1000,
                    failed_count: 1000,
                    success: false,
                    elapsed: Duration::ZERO,
                },
                BatchOutcome {
                    count: 450,
                    failed_count: 0,
                    success: true,
                    elapsed: Duration::ZERO,
                },
            ]
        );
        assert!(matches!(
            collectibles.pointers.get(&unanswered),
            Some(PointerResult::Missing)
        ));
        for urn in &failed {
            assert!(collectibles.pointers.get(urn).is_none(), "{urn} settled");
        }
        let resolved_count = urns
            .iter()
            .filter(|urn| resolved(&collectibles, urn).is_some())
            .count();
        assert_eq!(resolved_count, 2450 - 1000 - 1);
    }

    #[test]
    fn an_unknown_source_name_waits_for_a_retry_when_its_sources_failed() {
        let mut collectibles = Collectibles::<Emote>::default();
        let bare = CollectibleUrn::<Emote>::new("wave").unwrap();
        request_all(&mut collectibles, [bare.clone()]);
        let round = plan(&mut collectibles).expect("its sources to ask for");
        assert_eq!(round.batches.len(), 1);
        assert_eq!(round.batches[0].len(), 2);

        let results = round
            .batches
            .into_iter()
            .map(|batch| (batch, Err(anyhow!("timeout")), Duration::ZERO))
            .collect();
        settle(&mut collectibles, round.requested, results, |_| ());
        assert!(collectibles.pointers.get(&bare).is_none());

        request_all(&mut collectibles, [bare.clone()]);
        let round = plan(&mut collectibles).expect("its sources to ask for again");
        let source = "urn:decentraland:off-chain:base-emotes:wave";
        let results = round
            .batches
            .into_iter()
            .map(|batch| {
                (
                    batch,
                    Ok(vec![entity("wave-hash", &[source])]),
                    Duration::ZERO,
                )
            })
            .collect();
        settle(&mut collectibles, round.requested, results, |_| ());
        assert_eq!(resolved(&collectibles, &bare).as_deref(), Some("wave-hash"));
        assert_eq!(collectibles.source_urn(&bare), source);
    }

    #[test]
    fn an_unknown_source_name_keeps_its_source_priority_across_requests() {
        let bare = CollectibleUrn::<Emote>::new("wave").unwrap();
        let first =
            CollectibleUrn::<Emote>::new("urn:decentraland:off-chain:base-emotes:wave").unwrap();
        let second =
            CollectibleUrn::<Emote>::new("urn:decentraland:off-chain:base-scene-emotes:wave")
                .unwrap();
        let requested = || HashSet::from_iter([bare.clone(), first.clone(), second.clone()]);
        let second_answer = || {
            (
                vec![second.clone()],
                Ok(vec![entity("scene-wave", &[second.as_str()])]),
                Duration::ZERO,
            )
        };

        // the higher-priority source's request failed: the name waits for it
        let mut collectibles = Collectibles::<Emote>::default();
        let answers = vec![
            (vec![first.clone()], Err(anyhow!("503")), Duration::ZERO),
            second_answer(),
        ];
        settle(&mut collectibles, requested(), answers, |_| ());
        assert!(collectibles.pointers.get(&bare).is_none());
        assert!(collectibles.pointers.get(&first).is_none());

        // the higher-priority source answered without the name: the next one has it
        let mut collectibles = Collectibles::<Emote>::default();
        let answers = vec![
            (vec![first.clone()], Ok(vec![]), Duration::ZERO),
            second_answer(),
        ];
        settle(&mut collectibles, requested(), answers, |_| ());
        assert_eq!(
            resolved(&collectibles, &bare).as_deref(),
            Some("scene-wave")
        );
        assert_eq!(collectibles.source_urn(&bare), second.as_str());
    }
}
