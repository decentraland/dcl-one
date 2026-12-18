//! Resolving collectible urns to entities through the catalyst's active-entities endpoint, in
//! requests of bounded size.

use bevy::{platform::collections::HashSet, prelude::*};
use ipfs::EntityDefinition;

use crate::{source_urns, urn::CollectibleUrn, CollectibleType, Collectibles, PointerResult};

/// The most pointers one active-entities request carries: the content server refuses a body
/// naming more than 1000 pointers with a 400 (its `maxItems`), which would leave every pointer of
/// the request unresolved. A round asking for more (the outfits of a large crowd arriving at once)
/// is split into several requests.
pub const MAX_POINTERS_PER_REQUEST: usize = 1000;

/// The urns one round of requests settles, and the requests that carry them.
pub(crate) struct PointerPlan<T: CollectibleType> {
    /// every urn the round settles, unknown-source names included
    pub requested: HashSet<CollectibleUrn<T>>,
    /// the pointers of each request, at most [`MAX_POINTERS_PER_REQUEST`] each, in the order
    /// their results are applied
    pub batches: Vec<Vec<CollectibleUrn<T>>>,
}

/// What one request of a round came to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct BatchOutcome {
    /// pointers the request carried
    pub count: usize,
    /// pointers no returned entity answered for, or all of them when the request failed
    pub failed_count: usize,
    pub success: bool,
}

/// Takes the urns waiting to be resolved and splits the pointers to ask for into requests of at
/// most [`MAX_POINTERS_PER_REQUEST`]. None when there is no pointer to ask for.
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
        .chunks(MAX_POINTERS_PER_REQUEST)
        .map(<[_]>::to_vec)
        .collect();
    Some(PointerPlan { requested, batches })
}

/// Applies the results of a round's requests, in the order of its batches, and reports each
/// request. A failed request settles none of its pointers, so they are asked for again the next
/// time they are wanted; the other requests' results stand. `on_entity` registers each returned
/// entity's files before its pointers resolve to it.
pub(crate) fn settle<T: CollectibleType>(
    collectibles: &mut Collectibles<T>,
    mut requested: HashSet<CollectibleUrn<T>>,
    results: Vec<(
        Vec<CollectibleUrn<T>>,
        Result<Vec<EntityDefinition>, anyhow::Error>,
    )>,
    mut on_entity: impl FnMut(&mut EntityDefinition),
) -> Vec<BatchOutcome> {
    let mut sent = Vec::with_capacity(results.len());
    let mut failed = HashSet::new();

    for (batch, result) in results {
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
                sent.push((batch, true));
            }
            Err(e) => {
                warn!("failed to resolve {} entities: {e}", batch.len());
                failed.extend(batch.iter().cloned());
                sent.push((batch, false));
            }
        }
    }

    let outcomes = sent
        .into_iter()
        .map(|(batch, success)| BatchOutcome {
            count: batch.len(),
            failed_count: if success {
                batch.iter().filter(|urn| requested.contains(*urn)).count()
            } else {
                batch.len()
            },
            success,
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

        // an unknown-source urn is never returned: resolve it to whichever source collection
        // has the name
        let found =
            source_urns::<T>(&urn).find_map(|source| match collectibles.pointers.get(&source) {
                Some(PointerResult::Hash(hash)) => Some((source, hash.clone())),
                _ => None,
            });
        if let Some((source, hash)) = found {
            debug!("{urn} -> {source}");
            collectibles
                .pointers
                .insert(urn.clone(), PointerResult::Hash(hash));
            collectibles.aliases.insert(urn, source);
        } else if source_urns::<T>(&urn).any(|source| failed.contains(&source)) {
            debug!("{urn} left to retry");
        } else {
            debug!("missing {urn}");
            collectibles.pointers.insert(urn, PointerResult::Missing);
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
                (batch, Ok(entities))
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
                success: true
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
                (batch, result)
            })
            .collect();
        let outcomes = settle(&mut collectibles, round.requested, results, |_| ());

        assert_eq!(
            outcomes,
            [
                BatchOutcome {
                    count: 1000,
                    failed_count: 1,
                    success: true
                },
                BatchOutcome {
                    count: 1000,
                    failed_count: 1000,
                    success: false
                },
                BatchOutcome {
                    count: 450,
                    failed_count: 0,
                    success: true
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
            .map(|batch| (batch, Err(anyhow!("timeout"))))
            .collect();
        settle(&mut collectibles, round.requested, results, |_| ());
        assert!(collectibles.pointers.get(&bare).is_none());

        request_all(&mut collectibles, [bare.clone()]);
        let round = plan(&mut collectibles).expect("its sources to ask for again");
        let source = "urn:decentraland:off-chain:base-emotes:wave";
        let results = round
            .batches
            .into_iter()
            .map(|batch| (batch, Ok(vec![entity("wave-hash", &[source])])))
            .collect();
        settle(&mut collectibles, round.requested, results, |_| ());
        assert_eq!(resolved(&collectibles, &bare).as_deref(), Some("wave-hash"));
        assert_eq!(collectibles.source_urn(&bare), source);
    }
}
