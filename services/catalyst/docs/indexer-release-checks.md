# Testing a Catalyst indexer release

Use the [indexer handbook](../../../docs/adr/2026-12-12-catalyst-chain-indexers.md#maintaining-an-index)
for the failure cases specific to a writer. These checks answer three
different questions. Does each build recover on its own? Do both produce
the same reader answers? Can one resume from the other's durable state?

## Check each build independently

Run the following in a shell script from `services/catalyst` on each
revision. Use a disposable PostgreSQL cluster where the test role can
create databases. The Shop tests use a local fake chain. The guard catches
missing tests, ignored tests and database skips even when Cargo exits
successfully. If a test was renamed, locate its equivalent on that revision.

```sh
set -eu
: "${CATALYST_TEST_DATABASE_URL:?Set a disposable PostgreSQL URL}"
set -- polygon_committee_replay_matches_a_single_window \
       amoy_committee_replay_matches_a_single_window \
       invalid_window_evidence_never_advances_the_cursor \
       a_shared_window_extending_a_checkpoint_on_another_branch_recovers_each_alone \
       a_lost_lease_interrupts_a_blocked_fold_and_a_successor_takes_over \
       two_networks_walk_and_hand_over_between_processes \
       a_writer_that_lost_the_projection_cannot_record_withdraw_or_recover \
       a_failed_polygon_head_read_after_the_fold_publishes_nothing \
       a_backfill_lane_that_writes_rows_withdraws_the_publication \
       a_pass_that_admits_a_late_collection_holds_its_fold_and_the_next_publishes_it
log=$(mktemp)
trap 'rm -f "$log"' EXIT
cargo test --locked -p catalyst-shop --lib -- "$@" --test-threads=1 --nocapture >"$log" 2>&1 || { cat "$log"; exit 1; }
cat "$log"
if grep -Fq 'skipping:' "$log"; then exit 1; fi
for name do
  grep -F "::$name ... " "$log" >/dev/null || exit 1
done
grep -F "test result: ok. $# passed; 0 failed; 0 ignored;" "$log" >/dev/null
```

These cases cover Committee replay on Polygon and Amoy, invalid ranges,
branch changes, lost leases, stale writers, failed publication and delayed
coverage. The two supervisors in the handoff test run the same build.
A pass here leaves compatibility between versions unproven.

## Run the shared recovery cases

From `services/catalyst`, run the following against the disposable cluster.

```sh
INDEX_CONFORMANCE_REQUIRED=1 cargo test --locked -p catalyst-shop --lib market::index_tests::conformance:: -- --nocapture --test-threads=1
```

Expect five passing tests (one generator check and four projections) and
twelve seed reports. Committee runs on
Polygon and Amoy. MANA runs on Ethereum and Polygon. Each case generates
a reproducible history and compares recovery with a fresh single-window
replay. Use the printed chain and seed to reproduce failures. The seeds are fixed.
When extending the set, retain any seed that exposes a regression. When adding an event projection,
implement `Fixture` in [conformance.rs](../shop/src/market/index_tests/conformance.rs)
with a log generator, stable rows and a consumer answer. Register a test
for each network and update the expected coverage. Include domain tests
for dependencies such as ownership or backfill that the shared cases
cannot represent.

## Compare results against a clean replay

Run the released and candidate builds on **separate disposable databases**
with the same network, deployment, start block, filters and deterministic
chain history. Keep a clean replay of the final branch as the reference.
For a changed projection, exercise both a normal pass and a restart with
work still pending. Include a matching event before the prior cursor
when widening a filter. Reusing the cursor is unsafe until the writer
has covered that history.

| Observation point | Required result |
| --- | --- |
| Empty or shortened range | The cursor reaches only the proven prefix and has the hash for that block. |
| Capture committed, fold interrupted | A reader sees the prior eligible publication or an unavailable answer according to its contract. It never sees an uncommitted grant. |
| Branch replacement | Recovery agrees with a clean replay of the replacement branch. Test a fork within retained checkpoints and one beyond them. |
| Repair or backfill complete | No required work disappeared. Compare event identities, derived rows and consumer answers at the same published height. |

Use the [cursor query](#diagnosing-a-stalled-publication)
and a domain read in the same database snapshot. For Committee distinguish
unavailable membership from a published empty list. For NFT and Sales
compare ownership and the seller inferred from it. Compare freshness and
owner generations as invariants because timestamps and lease acquisitions
can differ across runs.

## Rehearse a handoff on one database

For Committee on Polygon and Amoy, run the automated rehearsal from
the repository root. Set `BASELINE` to a trusted previous commit and
`CATALYST_TEST_DATABASE_URL` to a disposable PostgreSQL cluster. Use a
clean checkout and a new output directory outside the checkout.

```sh
PAIR=$(mktemp -d)
python3 tooling/index-runtime-versions.py --baseline-ref "$BASELINE" --bin-dir "$PAIR"
```

The runner adds the same test fixture to a temporary baseline checkout
and builds both Shop test executables. Use `--debug` for a local smoke
test. Omit `--baseline-ref` to reuse that pair. Separate processes run the
baseline alone, candidate alone and baseline → candidate → baseline. The
mixed run preserves the database through both handoffs. It checks a
paused prefix, publication, fork withdrawal and recovery on the replacement
branch. The runner requires a compatible replay fixture and rejects changes
under `schemas/` or in `services/catalyst/db/build.rs`. Choose a recent
baseline even for unrelated schema edits. The check deliberately excludes
migration changes. It does not exercise schema upgrades, live providers or
the deployed service entrypoint.

### Rehearse a pending Polygon seller correction

Use the same pair built with the seller fixture. To build and run only the
seller scenario, add `--seller-rollback` to the build command above. To
reuse the executables, run

```sh
python3 tooling/index-runtime-versions.py --bin-dir "$PAIR" --seller-rollback
```

The test runs each build alone and the previous → candidate → previous
sequence on separate disposable databases. Each sequence keeps one
database across all three processes. Sales sees the replacement branch
first. NFT then rewinds to a retained checkpoint and leaves a pending
seller correction. The returning writer must recover without another
sale event. It checks the unavailable response during recovery, the
seller shown by `/v1/bids` after NFT republishes, and the stored seller
and empty correction queue after Sales runs. The open bid uses the
owner at creation even when the NFT later changes hands. An accepted
bid keeps the seller named by its acceptance.

The test compares recovery with a database that saw only the final
branch, repeats a pass with no new events and checks a handoff without
a fork. It covers Polygon with a retained checkpoint. A fork beyond
retained history requires a separate exercise.

### Rehearse the deployed service

Use a separate staging exercise with two actual builds and **one disposable
database**. Stop the active writer before starting its successor. Follow
the [version-specific deployment rules](../../../docs/adr/2026-11-20-chain-index-cursor-ownership.md#decision)
for lease names, generation fences and checkpoint compatibility.

1. Start the released build. Record its chain ID, deployment, lease key,
   cursor and hash, publication, pending work and reader answer. Stop it
   after a committed prefix. Keep a snapshot for repeating the exercise.
2. Start the candidate against that history. Check the new owner, resume
   point and first published answer. Advance the fixture, interrupt a fold
   and restart. Confirm the next publication matches the clean replay.
3. Stop the candidate. Only if the previous build understands the updated
   schema, event encoding, coverage and checkpoints, start it against the
   candidate's state. Supply another block and verify it can advance and
   publish. Restoring the original snapshot would bypass this check.
4. Stop promotion on divergent hashes, missing work, stale writes or
   incorrect reader answers. Keep affected reads unavailable if evidence
   is uncertain. If rollback is incompatible, rehearse a forward repair or
   rebuild before deployment.

## Compare operating cost

Repeat matched idle, catch-up and steady traffic runs. Record physical RPC
sends per idle hour, sends and WAL bytes per committed block, blocks per
second, peak process memory and p95 time to publication. Set acceptable
limits before comparing runs. Track unavailable reads and publication age
alongside [publication lag](../../../METRICS.md). A writer that stops
publishing can stop emitting lag samples. A lower request count alone
cannot establish a performance improvement.

## Gate capacity and rollout

Creation reads and curation repair can each hold one database connection.
For capacity planning, include both borrowers per concurrent Collections
gate when checking pool waits. They share the existing `PG_POOL_SIZE`
(default 60) and do not increase the configured connection limit. Check
the sum of replica pools and other clients against PostgreSQL
`max_connections` before changing that limit.

Before rollout, measure gaps between completed steps and total gate time
on `collections-index-matic`. Check the last completed step in timeout
logs, publication age and the number of finalized factory hints saved
across retries. Repeated timeouts without new hints or cursor progress
warrant pausing rollout and checking RPC latency, batch support and
database timing.

For example, a cold Polygon gate with one populated factory can need
four setup requests and two batches of 100 addresses before its first
commit. At 13 seconds per response that takes at least 78 seconds.
A shared timeout can therefore leave no rows even when every request
succeeds. Check the subsequent solo attempt for new finalized rows in
`shop.collection_hint`. In a solo gate, checked sizes and committed hints
extend the idle timer within the five-minute cap. Only committed rows
survive cancellation.

On a provider that refuses batches of this size, 200 individual reads at 1.6
seconds each need at least 320 seconds. The early commits let the next attempt
resume from the saved finalized positions. Check for new rows even if
the gate reaches its five-minute limit. Repeatedly seeing the same
positions can indicate invalid replies or a rewind.

A provider must take a batch of two calls. Every log read of an index sends
`eth_getBlockByNumber` and `eth_getLogs` in one, so an endpoint that refuses it
serves no index, and no retry or shorter range helps. Before a rollout, and
before an index gets another endpoint, send this batch to each endpoint an
index reads, including the Credits usage index and LAND rights. Use a recent
block and a contract of that chain:

```sh
curl -sS -H 'content-type: application/json' "$RPC_URL" --data '[
  {"jsonrpc":"2.0","id":2,"method":"eth_getBlockByNumber","params":["<block>",false]},
  {"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"<block>","toBlock":"<block>","address":["<contract>"]}]}]'
```

The answer must be an array with a `result` for both ids, and the block must
have a hash. Keep the previous endpoint if it is a single error.

For rollout, apply the schema upgrade before enabling a writer that depends
on it. Compare the new reader with the existing answer at the same block
before switching consumers. Verify the old binary understands the new
leases, fences and recovery points before rolling back. Follow the
[cursor deployment rules](../../../docs/adr/2026-11-20-chain-index-cursor-ownership.md#decision)
when versions differ.

## Local replay and measurements

For a local starting point, set `CATALYST_TEST_DATABASE_URL` to a disposable
PostgreSQL cluster where the test user can create databases. Database tests
can return early when it is unset. Run from `services/catalyst` and confirm
the expected tests ran and created scratch databases.

```sh
cargo test --locked -p catalyst-shop --features test-support --lib -- committee_index --nocapture
cargo test --locked -p catalyst-shop --features test-support --lib -- chain_walk chain_jobs index_tests --nocapture
cargo test --locked -p catalyst-chain-index --lib
```

Run the replay commands below in a shell script. Cargo can report success
with zero matching tests, so check for both chains and the benchmark
before running them. Use a quiet, disposable cluster with
`pg_stat_statements` preloaded and a scratch superuser to install the
extension.

```sh
set -eu
: "${CATALYST_TEST_DATABASE_URL:?Set a disposable PostgreSQL URL}"
tests=$(cargo test --locked -p catalyst-shop --features test-support --lib -- --list)
for name in polygon_committee_replay_matches_a_single_window \
            amoy_committee_replay_matches_a_single_window \
            benchmark_committee_replay; do
  printf '%s\n' "$tests" | grep -F "::$name: test" >/dev/null || {
    echo "Missing $name. Check that the replay fixture is present." >&2
    exit 1
  }
done
cargo test --locked -p catalyst-shop --features test-support --lib committee_replay_matches
cargo test --locked -p catalyst-shop --features test-support --lib benchmark_committee_replay -- --ignored --nocapture
```

Compare cold and warm samples separately. For source investigations use
`catalyst shop compare-sources` on the same network, range, index and filter
fingerprints. The committee comparison selects Polygon mainnet. Use
the replay tests for Amoy. Inspect coverage and equality first.
Compare `sends` for HTTP requests. When the report includes
`totals.rpc_reads` and `totals.portal_reads`, compare the elapsed time
and call count for each source. Short pages can trigger alignment retries.
See the [measurement guide](../../../METRICS.md) for loopback measurements.
Neither source timings nor HTTP counts establish a provider's bill.

## Diagnosing a stalled publication

Start with the [index metrics](../src/index/metrics.rs)
for the affected source and network. Check sample time, source observation,
whether publication is expected and whether the cursor is held at its configured stop.
A partial history started for measurement cannot serve a full-history
reader. Inspect the durable state with this read-only query.

```sql
SELECT indexer, network, chain_id, full_history, owner_generation,
       last_block, fold_through, folded_block, folded_at,
       diverged_at, quarantined_at, quarantine_reason, rebuild_requested_at
FROM shop.chain_cursor
ORDER BY indexer, network;
```

- **Walk behind the head.** Check the endpoint's chain ID, lease holder,
  provider errors, request budget and last committed checkpoint.
- **Walk advancing, publication behind.** Compare `last_block`,
  `fold_through`, `folded_block` and fold age. Inspect pending work,
  transaction waits and the closing head check before increasing RPC capacity.
- **Diverged or quarantined.** Divergence withdraws publication while the
  worker looks for a common checkpoint. Quarantine blocks progress until
  the history can be trusted. Follow the [operator procedures](../../../DATABASE.md#market-chain-index-cursors)
  for revalidation or a fenced rebuild. Never advance a cursor by hand to
  make a reader ready.
