//! Combine compatible log filters and restore each member's input in source
//! order. Pass the same ordered filters to [`union`] and [`route`]. [`pack`]
//! may widen the combined read in between: [`route`] drops the rest.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::{Value, json};

use crate::logs::LogGroup;
use crate::rpc::RpcLog;

/// The first topics a filter takes: `None` when it takes any.
type TopicSet = Option<BTreeSet<String>>;

fn merge(entry: &mut TopicSet, more: &TopicSet) {
    match (entry, more) {
        (slot, None) => *slot = None,
        (Some(have), Some(extra)) => have.extend(extra.iter().cloned()),
        (None, Some(_)) => {}
    }
}

/// The first topics of `group`, when its `topics` constrain the first
/// position only, with a string or a non-empty list of strings; `None` when
/// it has no positions at all (any log, one without topics too). `Err` for
/// anything else, an open first position (`null`, an empty list) included:
/// it requires a first topic of any value, which a shared read does not tell
/// apart, so such a member walks alone.
fn first_topics(group: &LogGroup) -> Result<TopicSet, ()> {
    let topics = match &group.topics {
        Value::Null => return Ok(None),
        Value::Array(topics) => topics,
        _ => return Err(()),
    };
    match topics.as_slice() {
        [] => Ok(None),
        [Value::String(t)] => Ok(Some(BTreeSet::from([t.to_ascii_lowercase()]))),
        [Value::Array(list)] if list.is_empty() => Err(()),
        [Value::Array(list)] => list
            .iter()
            .map(|t| t.as_str().map(str::to_ascii_lowercase).ok_or(()))
            .collect::<Result<BTreeSet<_>, _>>()
            .map(Some),
        _ => Err(()),
    }
}

/// One member's filters, by lowercased address: the first topics each takes.
pub struct Filter(HashMap<String, TopicSet>);

/// The source must evaluate this filter separately to preserve its semantics.
#[derive(Debug, thiserror::Error)]
#[error("log filter requires a solo walk")]
pub struct RequiresSolo;

/// `groups` as a filter, or `Err` when one takes more than first topics.
pub fn filter_of(groups: &[LogGroup]) -> Result<Filter, RequiresSolo> {
    let mut filter: HashMap<String, TopicSet> = HashMap::new();
    for group in groups {
        let topics = first_topics(group).map_err(|_| RequiresSolo)?;
        for address in &group.addresses {
            let entry = filter
                .entry(address.to_ascii_lowercase())
                .or_insert_with(|| Some(BTreeSet::new()));
            merge(entry, &topics);
        }
    }
    Ok(Filter(filter))
}

/// Most endpoint strings are already lowercase. Normalize each key at most
/// once while preserving the original log for the projection decoders.
fn normalized(value: &str) -> std::borrow::Cow<'_, str> {
    if value.bytes().any(|b| b.is_ascii_uppercase()) {
        std::borrow::Cow::Owned(value.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(value)
    }
}

fn takes(filter: &Filter, address: &str, topic: Option<&str>) -> bool {
    match filter.0.get(address) {
        None => false,
        Some(None) => true,
        Some(Some(topics)) => topic.is_some_and(|t| topics.contains(t)),
    }
}

/// Route in input order. Keep a single payload until a member needs its
/// contiguous slice. The last recipient takes ownership, earlier ones copy
/// only the logs they share.
pub fn route(logs: Vec<RpcLog>, filters: &[&Filter]) -> impl Iterator<Item = Vec<RpcLog>> + use<> {
    let mut routes = vec![Vec::new(); filters.len()];
    let mut remaining = Vec::with_capacity(logs.len());
    for log in logs {
        let address = normalized(&log.address);
        let topic = log.topics.first().map(|t| normalized(t));
        let mut count = 0usize;
        for (filter, indices) in filters.iter().zip(&mut routes) {
            if takes(filter, &address, topic.as_deref()) {
                indices.push(remaining.len());
                count += 1;
            }
        }
        if count != 0 {
            remaining.push((Some(log), count));
        }
    }
    routes.into_iter().map(move |indices| {
        indices
            .into_iter()
            .map(|i| {
                let (payload, count) = &mut remaining[i];
                *count -= 1;
                if *count == 0 {
                    payload.take().expect("last recipient")
                } else {
                    payload.as_ref().expect("shared payload").clone()
                }
            })
            .collect()
    })
}

/// One read for all of `filters`: every address once, with the union of the
/// first topics the members take on it, addresses grouped by that union.
pub fn union(filters: &[&Filter]) -> Vec<LogGroup> {
    let mut by_address: BTreeMap<String, TopicSet> = BTreeMap::new();
    for filter in filters {
        for (address, topics) in filter.0.iter() {
            let entry = by_address
                .entry(address.clone())
                .or_insert_with(|| Some(BTreeSet::new()));
            merge(entry, topics);
        }
    }
    let mut by_topics: BTreeMap<Option<Vec<String>>, Vec<String>> = BTreeMap::new();
    for (address, topics) in by_address {
        by_topics
            .entry(topics.map(|t| t.into_iter().collect()))
            .or_default()
            .push(address);
    }
    by_topics
        .into_iter()
        .map(|(topics, addresses)| LogGroup {
            addresses,
            topics: match topics {
                None => json!([]),
                Some(topics) => json!([topics]),
            },
        })
        .collect()
}

/// The read of `groups` with at most one packed request: what is left of each
/// group after its full requests of `chunk` addresses goes into it with the
/// topics of them all, smallest first, while it fits. What does not fit stays
/// apart, also where a second packed request would save one, and so does a
/// read of any topic, since it would widen every address beside it. The
/// packed group is read first: it is the one most likely to narrow the
/// window, which cuts the answers read before it.
///
/// The packed read also returns logs no member asked for, when a contract
/// emits a topic another one is read for. A busy contract beside a common
/// topic makes that expensive.
pub fn pack(groups: Vec<LogGroup>, chunk: usize) -> Vec<LogGroup> {
    let chunk = chunk.max(1);
    let mut rests: Vec<(usize, usize)> = groups
        .iter()
        .enumerate()
        .map(|(i, group)| (group.addresses.len() % chunk, i))
        .filter(|&(rest, i)| rest != 0 && matches!(first_topics(&groups[i]), Ok(Some(_))))
        .collect();
    rests.sort_unstable();
    let mut room = chunk;
    let packed = rests
        .iter()
        .take_while(|(rest, _)| {
            let fits = *rest <= room;
            room -= if fits { *rest } else { 0 };
            fits
        })
        .count();
    if packed < 2 {
        return groups;
    }
    let packed: BTreeSet<usize> = rests[..packed].iter().map(|&(_, i)| i).collect();
    let (mut addresses, mut topics) = (Vec::new(), BTreeSet::new());
    let mut read = Vec::with_capacity(groups.len());
    for (i, mut group) in groups.into_iter().enumerate() {
        if packed.contains(&i)
            && let Ok(Some(first)) = first_topics(&group)
        {
            let full = group.addresses.len() / chunk * chunk;
            addresses.extend(group.addresses.split_off(full));
            topics.extend(first);
        }
        if !group.addresses.is_empty() {
            read.push(group);
        }
    }
    read.insert(
        0,
        LogGroup {
            addresses,
            topics: json!([topics]),
        },
    );
    read
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(address: &str, topic0: &str, n: u64) -> RpcLog {
        RpcLog {
            address: address.to_string(),
            topics: vec![topic0.to_string()],
            data: "0x".into(),
            block_number: format!("0x{n:x}"),
            log_index: "0x0".into(),
            block_timestamp: None,
            block_hash: None,
            transaction_hash: None,
        }
    }

    fn group(addresses: &[&str], topics: Value) -> LogGroup {
        LogGroup {
            addresses: addresses.iter().map(|a| a.to_string()).collect(),
            topics,
        }
    }

    /// The reference: what `eth_getLogs` with `groups` returns, read off the
    /// filter's definition (an address of a group, compared without case;
    /// its first topic one the group lists, any when it lists none).
    fn reference(groups: &[LogGroup], log: &RpcLog) -> bool {
        groups.iter().any(|g| {
            let address = g
                .addresses
                .iter()
                .any(|a| a.eq_ignore_ascii_case(&log.address));
            // As Geth reads it: no positions take any log, one without
            // topics too; a first position requires a first topic.
            let positions = g.topics.as_array().unwrap();
            let topic = positions.is_empty()
                || log.topics.first().is_some_and(|t0| match &positions[0] {
                    Value::String(t) => t0.eq_ignore_ascii_case(t),
                    Value::Array(list) => list
                        .iter()
                        .any(|t| t0.eq_ignore_ascii_case(t.as_str().unwrap())),
                    _ => unreachable!("filters a shared read takes"),
                });
            address && topic
        })
    }

    #[test]
    fn historical_routing_matches_lean() {
        let mut cases = include_str!("historical_cases.txt").lines();
        for raw in [
            include_str!("../../../tests/fixtures/shop/collections-ethereum-v1-logs.json"),
            include_str!("../../../tests/fixtures/shop/collections-polygon-logs.json"),
        ] {
            let capture: Value = serde_json::from_str(raw).unwrap();
            let logs: Vec<RpcLog> =
                serde_json::from_value(capture.get("logs").unwrap_or(&capture).clone()).unwrap();
            assert!(!logs.is_empty());
            for (i, seed) in logs.iter().enumerate() {
                let line = cases.next().unwrap();
                let mut fields = line.split_whitespace();
                let height = fields.next().unwrap().parse::<i64>().unwrap();
                let index = fields.next().unwrap().parse::<i64>().unwrap();
                assert_eq!(crate::logs::log_position(seed), (height, index));
                let next = logs.get(i + 1).unwrap_or(seed);
                let address = seed.address.to_ascii_uppercase();
                let topic = seed.topics[0].to_ascii_uppercase();
                let single = group(&[&address], json!([topic]));
                let wildcard = group(&[&address], json!([]));
                let pair = group(&[&next.address], json!([[topic, next.topics[0]]]));
                let filters = [
                    filter_of(std::slice::from_ref(&single)).unwrap(),
                    filter_of(&[wildcard]).unwrap(),
                    filter_of(&[pair, single]).unwrap(),
                ];
                let filters: Vec<_> = filters.iter().collect();
                let request = union(&filters);
                let batch: Vec<_> = logs
                    .iter()
                    .filter(|l| reference(&request, l))
                    .cloned()
                    .collect();
                let mut expected = fields.map(|ids| {
                    ids.split(',')
                        .map(|id| logs[id.parse::<usize>().unwrap()].clone())
                        .collect::<Vec<_>>()
                });
                assert_eq!(batch, expected.next().unwrap(), "{line}");
                assert_eq!(
                    route(batch, &filters).collect::<Vec<_>>(),
                    expected.collect::<Vec<_>>(),
                    "{line}"
                );
            }
        }
        assert_eq!(cases.next(), None);
    }

    #[test]
    fn the_shared_read_and_its_split_give_each_projection_what_its_own_filter_takes() {
        let (a, b, c) = (
            "0x00000000000000000000000000000000000000aa",
            "0x00000000000000000000000000000000000000bb",
            "0x00000000000000000000000000000000000000cc",
        );
        let (t1, t2, t3) = ("0xt1", "0xt2", "0xt3");
        // One projection reads a and b for t1 or t2 (a list) and c for t3
        // (a string); the other reads b (in other case) for t2 and c for
        // any topic.
        let first = vec![group(&[a, b], json!([[t1, t2]])), group(&[c], json!([t3]))];
        let second = vec![
            group(
                &[&b.to_ascii_uppercase().replace("0X", "0x")],
                json!([[t2]]),
            ),
            group(&[c], json!([])),
        ];
        let logs = [
            log(a, t1, 1),
            log(a, t3, 2), // the right address with a topic no one asks there
            log(b, t2, 3), // a log both projections take
            log(&b.to_ascii_uppercase().replace("0X", "0x"), t1, 4),
            log(c, t3, 5),
            log(c, "0xt9", 6), // the second takes any topic on c
            RpcLog {
                topics: vec![],
                ..log(c, "-", 8) // no topics: only the one with no positions takes it
            },
            log("0x00000000000000000000000000000000000000dd", t1, 7),
        ];
        let (f1, f2) = (filter_of(&first).unwrap(), filter_of(&second).unwrap());
        let shared = union(&[&f1, &f2]);
        // Every address once across the shared read's groups.
        let mut seen: Vec<&String> = shared.iter().flat_map(|g| &g.addresses).collect();
        let total = seen.len();
        seen.sort();
        seen.dedup();
        assert_eq!(seen.len(), total, "{shared:?}");
        // What the shared read returns, as the endpoint answers it.
        let read: Vec<_> = logs
            .iter()
            .filter(|l| reference(&shared, l))
            .cloned()
            .collect();
        let mut shares = route(read, &[&f1, &f2]);
        for groups in [&first, &second] {
            let split = shares.next().unwrap();
            let key = |l: &RpcLog| (l.block_number.clone(), l.address.clone(), l.topics.clone());
            assert_eq!(
                split.iter().map(key).collect::<Vec<_>>(),
                logs.iter()
                    .filter(|l| reference(groups, l))
                    .map(key)
                    .collect::<Vec<_>>(),
                "{groups:?}"
            );
        }
        assert!(shares.next().is_none());
    }

    /// Packing saves the requests of the small groups, reads every address
    /// once, returns at least what the exact read does, and routes the same.
    #[test]
    fn a_packed_read_takes_fewer_requests_and_routes_the_same_logs() {
        let name = |n: usize| format!("0x{n:040x}");
        let names: Vec<String> = (0..30).map(name).collect();
        let pick = |range: std::ops::Range<usize>| -> Vec<&str> {
            names[range].iter().map(String::as_str).collect()
        };
        let members = [
            vec![group(&pick(0..23), json!([["0xt1", "0xt2"]]))],
            vec![
                group(&pick(0..23), json!([["0xt3"]])),
                group(&pick(23..24), json!([["0xt4"]])),
            ],
            vec![group(&pick(24..26), json!(["0xt1"]))],
            vec![group(&pick(26..29), json!([["0xt5"]]))],
            vec![group(&pick(29..30), json!([]))],
        ];
        let filters: Vec<Filter> = members.iter().map(|m| filter_of(m).unwrap()).collect();
        let filters: Vec<&Filter> = filters.iter().collect();
        let mut logs = Vec::new();
        for (n, address) in names.iter().enumerate() {
            for topic in ["0xt1", "0xt2", "0xt3", "0xt4", "0xt5", "0xt6"] {
                logs.push(log(address, topic, n as u64));
            }
        }
        let read = |groups: &[LogGroup]| -> Vec<RpcLog> {
            let taken = logs.iter().filter(|l| reference(groups, l));
            taken.cloned().collect()
        };
        let exact = union(&filters);
        for (chunk, before, after) in [
            (1_000, 5, 2),
            (10, 7, 4),
            (4, 10, 9),
            (3, 12, 11),
            (1, 30, 30),
        ] {
            let packed = pack(union(&filters), chunk);
            let requests = |g: &[LogGroup]| crate::logs::requests_for(g, chunk);
            assert_eq!(
                (requests(&exact), requests(&packed)),
                (before, after),
                "{chunk}"
            );
            let mut seen: Vec<&String> = packed.iter().flat_map(|g| &g.addresses).collect();
            seen.sort();
            assert_eq!(seen, names.iter().collect::<Vec<_>>(), "{chunk}");
            assert_eq!(
                route(read(&packed), &filters).collect::<Vec<_>>(),
                route(read(&exact), &filters).collect::<Vec<_>>(),
                "{chunk}"
            );
            // The address read for any topic is still the only such one.
            let open = packed.iter().filter(|g| g.topics == json!([]));
            assert_eq!(open.map(|g| g.addresses.len()).sum::<usize>(), 1);
        }
    }

    /// When the packed request narrows the window, the full requests after it
    /// ask for the narrower range, so none of their answers is cut and read
    /// again.
    #[tokio::test]
    async fn a_packed_request_narrows_the_window_before_the_full_ones() {
        use axum::{Json, Router, routing::post};
        use std::sync::{Arc, Mutex, atomic::AtomicUsize};

        let asked = Arc::new(Mutex::new(Vec::new()));
        let answer = {
            let asked = asked.clone();
            move |call: &Value| {
                let filter = &call["params"][0];
                if call["method"] == "eth_getBlockByNumber" {
                    let hash = format!("0x{:064x}", 1);
                    return json!({ "id": call["id"], "result": { "number": filter, "hash": hash, "timestamp": "0x1" } });
                }
                let (topics, to) = (
                    filter["topics"][0].as_array().unwrap().len(),
                    filter["toBlock"].as_str().unwrap().to_string(),
                );
                asked.lock().unwrap().push((topics, to.clone()));
                if topics > 1 && to == "0x10" {
                    let error = json!({ "code": -32005, "message": "too many results" });
                    return json!({ "id": call["id"], "error": error });
                }
                json!({ "id": call["id"], "result": [] })
            }
        };
        let app = Router::new().route(
            "/",
            post(move |Json(body): Json<Value>| async move {
                Json(match body.as_array() {
                    Some(calls) => calls.iter().map(&answer).collect(),
                    None => answer(&body),
                })
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", socket.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });

        let filter = filter_of(&[
            group(&["0xa1", "0xa2", "0xa3", "0xa4"], json!([["0xt1"]])),
            group(&["0xb1"], json!([["0xt2"]])),
            group(&["0xb2"], json!([["0xt3"]])),
        ])
        .unwrap();
        let (http, mut chunk) = (crate::http::Outbound::for_tests(), 2);
        let window = crate::logs::fetch_window(
            &crate::rpc::Rpc::at(&http, &url),
            1,
            16,
            &pack(union(&[&filter]), chunk),
            &mut chunk,
            &AtomicUsize::new(0),
            usize::MAX,
        )
        .await
        .unwrap();
        assert_eq!((window.reached, window.requests), (8, 4));
        let expected = [(2, "0x10"), (2, "0x8"), (1, "0x8"), (1, "0x8")];
        assert_eq!(
            *asked.lock().unwrap(),
            expected.map(|(topics, to)| (topics, to.to_string()))
        );
    }

    #[test]
    fn each_routed_log_moves_to_its_last_recipient() {
        let only_a = filter_of(&[group(&["0xaa"], json!([["0xt1"]]))]).unwrap();
        let both = filter_of(&[group(&["0xaa", "0xbb"], json!([]))]).unwrap();
        let input = vec![
            log("0xAA", "0xT1", 1),
            log("0xcc", "0xt1", 2), // No recipient, between two routed payloads.
            log("0xbb", "0xt2", 3),
        ];
        let pointers = [input[0].address.as_ptr(), input[2].address.as_ptr()];
        let mut shares = route(input, &[&only_a, &only_a, &both]);
        for _ in 0..2 {
            let copy = shares.next().unwrap();
            assert_eq!(copy.len(), 1);
            assert_eq!(copy[0].address, "0xAA");
            assert_ne!(copy[0].address.as_ptr(), pointers[0]);
        }
        let last = shares.next().unwrap();
        assert_eq!(
            last.iter().map(|l| l.address.as_ptr()).collect::<Vec<_>>(),
            pointers
        );
        assert!(shares.next().is_none());
    }

    #[test]
    fn filters_beyond_the_first_topic_walk_alone() {
        assert!(filter_of(&[group(&["0xaa"], json!(["0xt1", "0xt2"]))]).is_err());
        assert!(filter_of(&[group(&["0xaa"], json!([["0xt1"], null, ["0xt2"]]))]).is_err());
        assert!(filter_of(&[group(&["0xaa"], json!([[1]]))]).is_err());
        // An open first position requires a first topic of any value, which
        // a shared read does not tell apart from no positions: alone.
        assert!(filter_of(&[group(&["0xaa"], json!([null]))]).is_err());
        assert!(filter_of(&[group(&["0xaa"], json!([[]]))]).is_err());
        // No positions take any log, one without topics too.
        let any = filter_of(&[group(&["0xaa"], json!([]))]).unwrap();
        let bare = RpcLog {
            topics: vec![],
            ..log("0xaa", "-", 1)
        };
        assert!(takes(&any, &bare.address, None));
        let first = filter_of(&[group(&["0xaa"], json!([["0xt1"]]))]).unwrap();
        assert!(
            !takes(&first, &bare.address, None),
            "a first topic is required"
        );
    }
}
