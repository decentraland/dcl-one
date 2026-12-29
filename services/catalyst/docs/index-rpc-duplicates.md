# Measuring duplicate indexer RPC reads

Use a short, opt-in capture to find repeated work across replicas before
changing processor placement or introducing a cache. Observation does
not trigger chain reads, store payloads, change cursors or serve responses.

## Capture

1. Enable these settings on `index` only. The `serve` process warns and
   ignores them. Choose processes that use the same deployment, chain bindings and
   source policy. Set `CHAIN_RPC_OBSERVE_SCOPE` to the same opaque experiment
   label on all of them. Give each concurrent process a distinct opaque
   `CHAIN_RPC_OBSERVE_REPLICA` label. Use 1–64 ASCII letters, digits,
   hyphens or underscores. Keep hosts, credentials and personal identifiers
   out of both labels. Leave both empty to disable collection. One missing
   label or an invalid label fails configuration at index startup.
2. Enable info logs for `catalyst_chain_index::observe` in `RUST_LOG`.
   Verify clocks agree to well within the intended comparison interval.
   Start with a short sample on two processes. Bound the capture period
   and monitor collector volume, CPU and publication lag. Disable both
   settings and restart if resource use is unacceptable.
3. Export lines containing `index_rpc_observation ` from both processes.
   Unwrap any collector envelope first and remove any suffix it adds.
   Text after a record's JSON rejects the whole capture. Check for increases in
   `catalyst_index_rpc_observation_drops_total{reason="queue"}` and
   the other reasons (`oversized`, `unsupported` and `filtered`). A full or closed
   channel drops records. If info logs are disabled at startup, the observer
   stays off. Filtering later drops records.
   The bounded channel holds 1,024 metadata records. A dedicated thread
   writes them to tracing. A process exit can lose the tail. Lost or
   filtered records and missing replicas make coverage incomplete.
4. Run from the repository root. Use at most 250,000 unique records per
   export. Segment larger exports by time and expect missed matches
   across segment boundaries.

```sh
python3 tooling/index-rpc-duplicates.py --ttl-ms 5000 capture.log
python3 tooling/index-rpc-duplicates.py --ttl-ms 30000 capture.log
python3 tooling/tests/test_index_rpc_duplicates.py
```

## Interpret the results

Reports are grouped by scope and the literal network label used for
[RPC cost attribution](../../../METRICS.md). Only calls with an
`RpcCost` attribution through `get_logs_bounded` generate attempt records.
Headers, heads, batches and direct calls elsewhere are excluded.
A SHA-256 fingerprint covers normalized address sets and topic positions,
including sorted alternatives within a position. An empty alternative list
and a null wildcard each require a topic at that position. Trailing
wildcards therefore affect the minimum number of topics. Grouped windows also
preserve which topics applied to each address set. A fingerprint contains
no URL, addresses, topics, log data or provider error text. These digests
are linkable and small known filter sets may be guessed. Restrict log access.

- **Attempts.** Count each attempted log call once, including retries and
  cancelled or failed calls. A null log count indicates no decoded result.
  A count of zero is a successful empty response. `retries` counts later
  calls within the same bounded read, including narrowing and probes.
  `elapsed_ms` includes decoding and measures the attempt through completion
  or cancellation. A retry can also fail. Outer fallback or a new pass starts a new read.
- **Exact matches.** Divide `cross_replica_exact` by
  `successful_first_attempts` to estimate the fraction of successful
  initial requests with the same filter and inclusive block bounds on
  another replica within the interval. Compare request start times.
  A successful retry may serve as the earlier match. Each later initial
  request counts once, even if many peers match.
  `cross_replica_overlap_only` counts intersecting ranges without an
  exact match on a peer. `same_replica_exact` counts local repeats
  when there was no matching or overlapping peer.
- **Accepted windows.** Shop emits a separate observation after checking
  the branch and before commits. `cross_replica_same_branch_windows`
  counts repeated coverage matching the chain ID, end hash digest,
  filters and bounds within the interval between acceptance times. A
  window may combine many RPC calls or use an admitted Portal source.
  LAND has its own validation path. Never add windows to attempt counts.

The settings also capture LAND requests with RPC cost labels. The analyzer
keeps LAND's `ethereum-mainnet` and Shop's `ethereum` separate, so it does
not count their shared L1 reads as duplicates.

Empty windows without filter groups are outside the capture. The producer
keys filters inline and skips unsupported or oversized inputs. The 1,024
strings per request include addresses and topic alternatives together.
The default `MARKETPLACE_INDEX_ADDRESS_CHUNK` of 1,000 leaves 24 topic
strings for a full chunk. Larger chunks may suppress every attempt.
An accepted window allows 16,384 across up to 128 groups. Each string is
limited to 66 bytes and each filter to four topic positions. Large shared
Collections windows can therefore show zero accepted windows. Check
`oversized` before interpreting a zero count.

`process_sequence_gaps` counts missing IDs between the first and last
observed IDs per process across all networks. Queue drops, filtering or
partial exports can cause gaps. Missing tails and pre-enqueue size
rejections are invisible here. Networks sharing a process report the
same gaps, so do not sum them across networks. The analyzer removes duplicate
delivery by scope, replica, observer start time (`boot` in Unix milliseconds)
and sequence. A restart can reuse a replica label. Reports count distinct
process lifetimes, so a cross-replica match can span a restart. Older exports
without `boot` need unique labels per start. Unmarked JSON objects with `kind`,
`scope`, `replica`, `filter` and `seq` are observations. Other unmarked
lines are ignored. Invalid observations (marked or identified by those
fields) and conflicting sequence numbers within one lifetime invalidate
the capture. The analyzer reports the line number of a malformed record.

A request match is an opportunity to investigate. It can include simultaneous
work, divergent branches, uncommitted results or responses that cannot be
reused safely. The label does not prove endpoint equivalence. Neither
observed overlap nor accepted coverage measures avoidable provider charges.
