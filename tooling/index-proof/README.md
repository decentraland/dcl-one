# Catalyst chain index checks

Run from the repository root. See the [indexing contract](../../docs/adr/2026-12-12-catalyst-chain-indexers.md)
for walk, fold, publication and reader responsibilities.

The [workflow](../../.github/workflows/index-verification.yml) runs on
pull requests and pushes to main that change indexer or verification inputs.
[inputs.py](inputs.py) compares the PR merge tree to its first parent or the
push to the previous main tip, including both sides of renames. Each main
push gets its own concurrency group in both workflows so a later push cannot
replace its pending run.

Inputs include chain sources, the job fence, lease dispatcher and casts, LAND ingestion and
publication, the Credits and rental files that [the models below](#credits-rentals-land-rights-and-sources) mirror, Shop market modules (except specified routes and payment
integrations), oracle and replay fixtures, contract addresses, Cargo manifests
and lockfile, proof sources, checker scripts and the reusable workflow.
The selector covers the Shop, LAND, account listing and operations schemas.
It checks both versions of each changed migration for Shop, LAND, fence or
key table names. This text check can include comments and miss dynamically
constructed names. Replay uses the schema snapshot and does not execute
migration upgrades. Documentation and unrelated routes skip verification.

The required CI gate checks the selected job result. Both proof jobs require
the reviewed input manifest to match first. Each selected run includes the
large TLC bounds and a 100-round history seeded by the run ID. The jobs
upload fresh Anneal receipts and save diagnostics on replay failure.

## Production Rust checks

On x86-64 Linux with glibc, use a non-root user with working bubblewrap
or Landlock and seccomp. Install [Anneal](https://github.com/google/anneal)
and run its verifier with containment enabled.

```sh
cargo install --locked cargo-anneal --version 0.2.0-alpha.19
cargo anneal setup
mkdir -p .agent-work/index-proof
for unit in land shop ordered coverage checkpoint normalization; do
  request=tooling/index-proof/$unit/request.json
  if [ "$unit" = land ]; then request=tooling/index-proof/request.json; fi
  cargo anneal verify --request "$request" --receipt-out ".agent-work/index-proof/$unit.json"
  python3 tooling/index-proof/verify.py --receipt "$unit" ".agent-work/index-proof/$unit.json"
done
```

Review the selected body, specification, assumptions, containment and taint
in the receipt. A tainted run is diagnostic only. The alpha verifier is
experimental. The checker compares the selected function, source hashes,
proof, specification and audit results with this checkout. Use freshly
generated receipts. Metadata checks alone cannot authenticate a supplied
receipt or establish correspondence to a deployed binary.

The request compiles the production [publication.rs](../../services/catalyst/land-authz/src/publication.rs)
as a standalone crate. [Spec.lean](Spec.lean) enumerates refusal conditions.
[Proof.lean](Proof.lean) checks termination, safety and the exact return
value of `may_read` for all 16 combinations of its four inputs.
A fresh fold can answer while the walk is ahead only if there are no later
authorization events and both registries match.

The caller computes those inputs. The proof assumes an accurate observation
in one database snapshot. It does not check timestamps, registry identities,
event coverage, the database query or the resulting parcel permissions.

The [Shop request](shop/request.json) similarly verifies the production
[eligible](../../services/catalyst/shop/src/market/publication.rs) decision
for all 32 combinations. It requires full history, a fold within the walk,
a matching chain, no quarantine and a timely publication. The caller derives
these facts. Materialized readers also need projection acknowledgements.

The remaining requests check two shared walker decisions and one Shop decision on all eight Boolean
input combinations each. [Coverage](coverage/Spec.lean) requires an
inclusive prefix whose end fits the signed database cursor.
[Ordering](ordered/Spec.lean) requires a later block or a later index in
the same block. [Checkpoint selection](checkpoint/Spec.lean) requires a
matching hash (ignoring hex case) inside the indexed history below the divergent tip. The
caller validates header height, iterates candidates newest first and
stops on the first match.

[Kani harnesses](Arithmetic.rs) compile the production `ScanRange::after`
and decision modules directly. They use arbitrary 64-bit inputs and
compare against a widened signed reference calculation, tuple order and
half-open range membership. The checks are loop-free. The checkpoint
harness receives hash equality as a Boolean. Neither tool establishes
that the provider returned a truthful header.

```sh
cargo install --locked kani-verifier --version 0.68.0
cargo kani setup
python3 tooling/index-proof/extract.py
RUSTFLAGS=--edition=2024 kani tooling/index-proof/Arithmetic.rs
RUSTFLAGS=--edition=2024 kani .agent-work/index-proof/Bounds.rs
python3 tooling/index-proof/verify.py --evidence
python3 tooling/index-proof/controls.py
```

The [normalization transition](normalization/Spec.lean) returns one of
three actions. Anneal checks the selected Rust body, including terminal
rejection. The Lean build imports the transition definition extracted
from this same specification into [Normalization.lean](Normalization.lean).
It proves preservation and strict order for accepted lists, rejection
exactly on conflicting positions and agreement with Ingestion.accept.
Anneal records KEEP, REPEAT and REJECT as unselected constants.
The checker verifies their values separately and rejects any further
unselected required definitions. [Decisions.lean](Decisions.lean) connects
the same specification functions to position order, coverage, checkpoint
membership and LAND readiness. The connection assumes the standard library sorting and deduplication
contracts, faithful decoding, equality and the callback's argument binding.
Strictly increasing positions already satisfy this order and contain no
duplicates. The RPC reader checks each chunk against the retained prefix
before skipping the sort and callback. Otherwise it uses a stable sort
with cached position keys. A Rust test checks both paths against a position
map on 5,461 histories at every chunk boundary.

[extract.py](extract.py) copies the two production time functions and
network rates verbatim. Kani checks both against widened formulas for
all timestamps and heights. Walker.rates proves the reductions for both
networks. The rates are integral in the chosen units. A new network or
rate must re-establish that property.

The development workflow calls this workflow on relevant PRs and main pushes and
requires success through CI gate. A missing plan or skipped required result
fails the gate. The evidence manifest records hashes of the reviewed
sources, generated Rust harness, workflows, proofs and all six receipts.
It records correspondence to files, with no claim of binary attestation.

## Replay and progress models

Install Python 3.10+, Rust, Java and elan. Use the pinned TLC release jar.
The verifier checks its SHA-256 before invoking Java. Run the models before
the oracle so the imported Lean modules are available.

```sh
elan toolchain install leanprover/lean4:v4.36.0
python3 tooling/index-proof/verify.py --drift
python3 tooling/index-proof/verify.py --models
curl -fL https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar -o .agent-work/tla2tools.jar
python3 tooling/index-proof/verify.py --tlc .agent-work/tla2tools.jar
python3 tooling/index-proof/mutations.py
```

[Indexer.lean](Indexer.lean) proves properties of mathematical models.
Review their correspondence when the walker, committee query or schema changes.

* Committee membership uses one chain's complete, contract-filtered log in
  ascending block and log-index order with unique positions. Reading the
  latest event per wallet agrees with a forward fold. Resuming a fold and
  replacing an orphaned suffix after rewind agree with clean replay.
  Publication availability and contract filtering are assumptions here.
* The walker model checks the stop cap, the minimum retreat before genesis
  clipping, and intermediate arithmetic bounds for the configured block
  intervals. Chain timing assumptions require separate evidence.
* Cursor progress assumes atomic commits for one persistent row. From an
  ordered initial state, a publication stays at or below folded progress,
  which stays at or below the walked height. A generation held before a
  takeover cannot match again. This assumes successful claims increment
  without reuse. Review generation checks, transaction boundaries, row
  recreation, same-height repairs and projection acknowledgements separately.

[Market.lean](Market.lean) assumes a complete, ordered log with unique
positions for one chain and contract. A fork removes whole blocks. The
proofs compare the following modeled queries with forward replay.

* [NFT ownership](../../services/catalyst/shop/src/market/nft_index.rs)
  uses the latest transfer for a token. Refolding the keys touched by
  removed transfers and retaining the others gives the same owner as a
  clean replay. A burn leaves a row with a null owner. Removing the only
  mint leaves no row.
* [Latest public sale](../../services/catalyst/shop/src/market/sale_fold/last_sale.rs)
  restores an earlier qualifying sale or removes the row when the latest
  sale is orphaned. A multi-asset trade cannot replace the last public
  sale. The model assumes accurate token, currency, price and trade-leg
  information in the sale ledger.
* [Bid status](../../services/catalyst/shop/src/market/bid_fold_rows.sql)
  starts after the bidder's latest creation for one token. The latest
  acceptance or cancellation for this bidder takes precedence over
  invalidation by another bidder's acceptance. The theorem assumes the
  correct creation was selected and affected bids are reconsidered.
  Seller lookup, payment allocation and fee accounting are outside it.

[Lifecycle.lean](Lifecycle.lean) proves that selecting the latest creation
and querying its suffix agrees with updating each bidder's status as each
event arrives. This covers replacement, acceptance by a competitor,
cancellation and a bidder who has never created a bid.

[Protocol.lean](Protocol.lean) composes the market models for a single
cursor and chain identity. For every reachable state, `published_index_correct`
says acknowledged rows equal forward replay at the published height, even
if the walk has advanced. `canPublish` constructs a successful fold and
publication from every reachable state. An interrupted transaction has no
effect. A rewind keeps a common prefix and resets the projection for replay.

The model of [ScanRange.after](../../services/catalyst/chain-index/src/runtime/range.rs)
checks the signed increment, conversion and target guard. A cursor of -1
starts at block zero and the maximum signed height has no successor.
The interval proof allows a provider to narrow a request. It checks clipping
at the unsigned 64-bit limit and contiguous extension. Merging complete
log groups preserves their union through the smaller upper bound. Strictly
ordered streams with the same events are equal. `Protocol.conflict` proves
that two distinct events at one position cannot both survive normalization
to strict order. The [RPC source](../../services/catalyst/chain-index/src/logs.rs)
compares numeric positions and timestamps by value and hexadecimal byte
strings without regard to case. Padding a byte string changes its value.
At one position, the required payload must agree. Missing timestamps and
hashes can be filled by another response. Different supplied values reject
the window and increment the RPC refusal counter with reason `log_conflict`.

The ordering proof treats the event payload as a canonical identity.
`Normalize.fieldExact` applies the shared transition to each decoded
optional field and proves that a successful merge retains exactly the
observed values. The Rust comparison and decoding that produce these
inputs are exercised by regression tests. The proof assumes faithful
decoding and concerns only the events supplied by the provider.

Recovery selects the
highest matching checkpoint from a descending list or starts over. This
assumes a matching header identifies a common prefix. The production walker
checks the returned bounds, end height and strict order of normalized log
positions. A provider can still omit events. Decoding, complete coverage,
correct key routing and atomic database operations remain assumptions.

[Ingestion.lean](Ingestion.lean) proves that every supplied event appears
exactly once in an accepted response. Under complete, sound responses for
two adjacent intervals, concatenation equals the corresponding slice of
the canonical stream. The model uses one payload identifier per distinct
decoded payload and a nonnegative signed 32-bit index. The production
deduplicator only collapses adjacent repeats after sorting. A remaining
collision rejects the response.

[Recovery.lean](Recovery.lean) constructs the replay after checkpoint
selection and proves equality with a fresh replay of the replacement
branch. The image comprises the canonical log, ownership, bids, latest
sale, published height and pending flag for the modeled keys. The SQL
test independently compares ten logical tables between the recovered
and fresh databases, including payments, payouts, daily and account
totals, first purchases and last sales. It excludes attempt timestamps
and checks the earlier synthetic execution separately.

[Reader.lean](Reader.lean) models a missing, pending or acknowledged marker
for each requested projection. A required projection must have an explicit
acknowledgement. `Reader.safeRead` connects that check to the replay theorem
under the single-snapshot assumption. Freshness and chain identity remain
separate caller checks. [ReadCases.lean](ReadCases.lean) enumerates 162 cases
for two projections, requiring either one or neither. They include a missing
cursor and an unpublished cursor.
The PostgreSQL test exercises both reader queries with distracting rows from
other networks and indexers. The combined cursor query applies to the 54
cases without a required marker. The test checks the automatic acknowledgement of an empty order book
before seeding marker states directly.
The takeover test separately exercises real trigger changes.

The model check compares generated cases with the Rust test fixture.
After reviewing changes to the reader contract, regenerate it from the
repository root using the modules built by `--models`.

```sh
(
  cd tooling/index-proof
  LEAN_PATH=../../.agent-work/index-proof lean +leanprover/lean4:v4.36.0 --run ReadCases.lean
) > services/catalyst/shop/src/market/index_tests/reader_cases.txt
```

[Publication.tla](Publication.tla) explores one projection with a delayed
worker, a current worker, crashes, takeovers, rewinds and same-height repairs.
A reader opens a repeatable-read snapshot and can return after intervening
writer commits. TLC checks that stale writes cannot commit, acknowledged
revisions agree and every result comes from its original snapshot.
Recovery to a fixed head assumes weak fairness for walking, folding and
publishing, with a finite budget for takeovers, repairs and rewinds. The
default head and budget are 3 and 2. Append `--large` for 6 and 3. These
are bounded checks. Reading current rows against an older acknowledgement,
removing the fence or skipping the pending mark on repair must each produce
a safety counterexample. The database regression holds real snapshots
across a same-height rollback, commit and later acknowledgement.

## Accounting

[Accounting.lean](Accounting.lean) proves that splitting the multiplication
into quotient and remainder yields the exact floor of the parts-per-million
cut and bounds the intermediates for a 256-bit gross amount. The seller,
collector, royalty recipients and remainder retained by the payer account
for the entire gross. The checked sum accepts precisely the balanced
payments. Per-payment conservation implies conservation per currency.

The [settlement writer](../../services/catalyst/shop/src/market/sale_fold/settlements.rs)
requires a complete allocation and checks each payout against the amount
and currency being settled. Lean checks that each rate used in a successful
allocation lies between zero and one million ppm inclusive. Rust and Lean
skip the royalty rate when there are no recipients and skip the fee rate
when recipients exist and the collector is disabled. The test compares
504 cases across both collector settings, including negative and excessive
rates and the maximum unsigned 256-bit amount. It persists the accepted
cases in PostgreSQL. Each attempted unbalanced write must leave its
payment unsettled. The write theorem requires a payment without payouts,
as the fold only settles executions whose receipt is unread. The model
assumes the correct receipt, rates, parties and currency have been
selected. The refund proofs cover a single return and a list of partial returns. Each debit must fit its corresponding balance. This ledger records retained
rounding. It has no explicit refund event. Card refunds and disputes are
outside the chain index.

Regenerate the fixture after reviewing the accounting model and running
`--models` to build its imports.

```sh
(
  cd tooling/index-proof
  LEAN_PATH=../../.agent-work/index-proof lean +leanprover/lean4:v4.36.0 --run PayoutCases.lean
) > services/catalyst/shop/src/market/sale_fold/payout_cases.txt
```

## Credits, rentals, LAND rights and sources

These models mirror SQL and Rust by hand. Each file starts with its theorems
in one sentence each, followed by its assumptions. The theorems speak about
the model. The case tables tie it to the code: Lean generates a table, and a
Rust test runs its rows through the production functions, on PostgreSQL where
they are SQL. Counterexamples show the main weaker rules failing. A model
without a table is not compared with the code by a test.

Part of these models describes open pull requests. Each file names the part,
and the last column here names the pull request, until `main` has its code.

| Model | What it proves | Waiting for |
|---|---|---|
| [Price.lean](Price.lean) | The price of each use of a signed credit at the share its terms had then, and that the total does not depend on the order in which uses are found when each has a price | #6384, #6414 |
| [Debt.lean](Debt.lean) | A settlement keeps `balance - held - owed`, so what a wallet owes is what later passes debit | #6384, #6414 |
| [Wallet.lean](Wallet.lean) | A pledge is granted only within the balance less holds and debts, and the balance never goes below zero. Once the index has read every use up to its block, every use is settled and no headroom is unpaid, the uses cost at most what was topped up, money charged back later included | #6384, #6414 |
| [WalletPasses.lean](WalletPasses.lean) | No pass of the usage index leaves an unsettled use up to its block out of what it reads, if a use found late is within the last 128 blocks up to the cursor | #6384 |
| [Rentals.lean](Rentals.lean) | For a listing whose status agrees with the log before a window, the fold of the window writes what a full fold writes, and a refresh leaves that status alone. A rent that the index has yet to reach stays. A listing created during a fold is refused or followed | #6269, #6385, #6399 |
| [Land.lean](Land.lean) | Incremental and full folds agree with the registries' rule. A replay that no rewind interrupts refuses an answer that leaves out a stored event of the chain. It returns no token to an earlier owner if the stored log outside the replayed blocks matches the chain | #6253 |
| [Sources.lean](Sources.lean) | A cursor moves only past blocks whose matching logs are stored. A published full history holds every log of the filter its row names, if no release with a smaller filter wrote to it since | #6252, #6271 |
| [Repairs.lean](Repairs.lean) | A repair of old bids and Estates completes only after every old block was read, and the registry repair only after a log matched each row | #6259, #6268 |

The Rust tests assert these counts, except those of a refresh and a new listing,
which no test reads yet. A row waits when its inputs need the code of an open
pull request.

| Table | Rows | Run | Waiting |
|---|---|---|---|
| [price_cases.txt](../../services/catalyst/shop/src/credits/price_cases.txt) | 340 | 337 | 3 for #6414 |
| [wallet_cases.txt](../../services/catalyst/shop/src/credits/wallet_cases.txt), for Wallet, Debt and WalletPasses | 671 | 380 | 289 for #6384, 2 for #6414 |
| [verdict_cases.txt](../../services/catalyst/shop/src/rentals/verdict_cases.txt), full and incremental folds | 734 | 539 | 195 for #6399 |
| The same, the log of one listing | 734 | 481 | 253 for #6399 |
| The same, a refresh, and a new listing | 734 | 0 | 734 for #6385 and for #6269 |
| [land_cases.txt](../../services/catalyst/land-authz/src/tests/land_cases.txt), folds and rewinds without replays | 311 | 311 | |
| [archive_marker_cases.txt](../../services/catalyst/shop/src/market/archive_marker_cases.txt), the marker of the bid history | 137 | 137 | |

No test compares the marker of the Estate repair, the registry repair, a
replay of LAND or anything in Sources with its model.

What they take for granted:

* A node returns every matching log of the blocks it has, on one branch
  during a batch.
* The locks and snapshots of PostgreSQL are stated as steps of the models.
* A credit's value, expiry and contract never change after it is signed. Its
  share can only rise, and each use has the share of its time.
* Rental prices, LAND coordinates and mint records, and the marketplace
  contracts are outside them.

Regenerate a table after reviewing its model and running `--models`:

```sh
(
  cd tooling/index-proof
  LEAN_PATH=../../.agent-work/index-proof lean +leanprover/lean4:v4.36.0 --run WalletCases.lean
) > services/catalyst/shop/src/credits/wallet_cases.txt
```

## Implementation tests

Set `CATALYST_TEST_DATABASE_URL` to a disposable PostgreSQL 18 cluster
where the test role can create databases. Ordinary tests can skip without
it. The differential runner requires it.

```sh
(
  cd services/catalyst
  cargo test --locked -p catalyst-chain-index --lib -- --test-threads 3
  cargo test --locked -p catalyst-land-authz --lib -- --test-threads 3
  cargo test --locked -p catalyst-shop --lib -- --test-threads 3 \
    market::chain_walk::tests market::index_tests:: market::nft_index::tests market::committee_index::tests \
    market::sale_fold::settlements::tests
)
python3 tooling/index-proof/differential.py
python3 tooling/index-proof/differential.py --seed 20261218 --rounds 100
```

[Oracle.lean](Oracle.lean) evaluates one operation per line. Each round has
41 transitions with fixed examples and seeded variations. Two Rust tests
consume the trace and compare PostgreSQL results after each operation.
They check ownership including burns, two bidders and the latest eligible
sale, with retries, empty blocks, rollback and branch replacement. Sales
start from decoded ledger rows. Generated histories exercise the folds
independently of RPC ingestion. On an oracle mismatch the runner tries
deleting chunks and recomputing expected values. Replay the reduced case
with `python3 tooling/index-proof/differential.py --input .agent-work/index-proof/counterexample.txt`.

The readiness test compares Rust with PostgreSQL on 768 combinations of
canonical network, chain ID, published height, timestamp, history and
quarantine. The committee test reuses a log position after rewind, retries
the replacement and compares the published members with a fresh replay.

The NFT and sales reorg tests walk the replacement branch in separate
empty databases and compare ownership and bid rows with the recovered
databases. The fixtures include same-block transfers, a burn, an orphaned
mint and a competing bid that reopens when an acceptance disappears.

The takeover test exercises rollback of a stale fold and its trigger.
Negative controls include an inverted SQL event order and sixteen isolated
Rust mutations covering publication, scan arithmetic, order and recovery.

## Routing, locks and writes

[Routing.lean](Routing.lean) proves that clipping and splitting a shared
response preserves each member's ordered results, including overlapping
members, duplicate logs and first-topic wildcards. Folding topic sets by
address accepts exactly the union of the member predicates. This assumes
the provider returns the complete filtered response.

The quantity proofs cover hexadecimal accumulation, zero padding and the
signed database bound. [QuantityCases.lean](QuantityCases.lean) generates
21 cases checked against Rust's `hex_to_i64`. Quantities require one lowercase
`0x` prefix and at least one unsigned hexadecimal digit. The decoder accepts
zero padding and either case for hexadecimal digits. Regenerate the cases
after compiling Routing with `verify.py --models`.

```sh
(
  cd tooling/index-proof
  LEAN_PATH=../../.agent-work/index-proof lean +leanprover/lean4:v4.36.0 --run QuantityCases.lean
) > services/catalyst/chain-index/src/quantity_cases.txt
```

Changes to `jobs/src/dispatch.rs` trigger index verification. CI runs the
leased group takeover and failure isolation tests alongside the indexers.

[history.py](history.py) runs the Lean oracle on 87 Ethereum and Polygon
collection logs during every index verification. The chain-index test
`historical_routing_matches_lean` checks positions, batches and individual
outputs against the same fixtures. These are fixed captures.

[guards.py](guards.py) translates two restricted Rust expressions into
Lean and rejects unsupported shapes. [Runtime.rs](Runtime.rs) checks
the extracted lease comparison and the production Budget implementation
with Kani. Run `python3 tooling/index-proof/extract.py` followed by
`RUSTFLAGS=--edition=2024 kani .agent-work/index-proof/Runtime.rs`.
[Persistence.lean](Persistence.lean) relates the comparison to cursor
ownership, proves strict admission bounds and models both lock orders.
A reader uses one committed snapshot. Candidate updates must be legal
protocol steps. Under these assumptions a failed transaction preserves
the state, and a visible snapshot agrees with replay. The rewind proof
preserves other networks and compares the retained prefix plus replacement
branch with clean lifecycle replay, assuming the fork separates the two
parts of the original history.

[write_bridge.py](write_bridge.py) checks statement structure and translates
the cursor, payment and NFT deletion predicates into Lean. It also requires
three weakened predicates to fail. Parameter binding, PostgreSQL semantics
and transaction boundaries remain assumptions. [transactions.py](transactions.py)
uses the extracted SQL on minimal tables in a temporary database. It exercises
lock conflicts across sessions, rollback, repeatable reads, fork replacement
and migration 0055 applied twice with existing cursor data. The migration
proof covers adding the nullable divergence timestamp and preserving its
existing value on reapplication. Set `CATALYST_TEST_DATABASE_URL` to a test
cluster with database creation privileges and install the PostgreSQL client.

[cursor_bridge.py](cursor_bridge.py) checks Rust parameter ordering, expands
the owner and publication macros, parses the SQL and checks the cursor
assignments against expected PostgreSQL syntax trees. Lean checks the
translated conditions for advance, rewind, touch, divergence, fold recording,
publication, reuse, checkpoint pruning and sale deletion. Reuse requires
a publication age in [0, 60) seconds, no pending writes and the NFT order
marker for NFT cursors. Marker existence and the standing row are Boolean
inputs. The bridge assumes faithful string extraction, representable
arithmetic and the SQL semantics of each recognized atom.

[cursor_transactions.py](cursor_transactions.py) creates six tables from
`schemas/30_shop.sql` in a temporary database. It checks foreign key
columns and cascade actions, stale writes, checkpoint retention, rollback,
repeatable reads and replacing a sale at the same position. This isolates
the table definitions and constraints. The production trigger tests run
separately. [Reversal.lean](Reversal.lean) proves that deleting balanced
settled payments removes exactly the corresponding payouts per network
and currency. A sale removed by a fork disappears with its payouts.
The indexer has no event for a card refund or dispute.

## Reviewing changes

The Lean models are separate from the SQL and transaction code. Tests
sample their correspondence. When `--drift` reports changes, review the
affected code, update assumptions, models and tests, stage new inputs, then run
`python3 tooling/index-proof/verify.py --record` and inspect the diff of
[sources.sha256](sources.sha256). Extend the selector in `inputs.py`
when moving implementation logic. The manifest includes tracked files only.
The review hash ignores ordinary standalone Rust comment text only before
the first token, doc comment or block comment in Catalyst sources. After
that point even a line beginning with `//` may belong to a string. Exact
file hashes still bind the evidence and path changes still select CI.
The Catalyst API owners review the manifest and checker together. Refreshing hashes records review and
provides no evidence of equivalence by itself.

## Independent RPC and SQL checks

These additional local checks run after `verify.py --models`. Install the
Python packages in an isolated environment from the repository root.

```sh
uv venv .agent-work/rpc-env --python 3.12
uv pip install --python .agent-work/rpc-env/bin/python --require-hashes --only-binary :all: -r tooling/index-proof/requirements.txt -r tooling/index-proof/rpc-requirements.txt
py=.agent-work/rpc-env/bin/python
dir=tooling/index-proof
"$py" "$dir/rpc_replay.py"
anchor=0xd24fd73f794058a3807db926d8898c6481e902b7edb91ce0d479d6760f276183
"$py" "$dir/rpc_audit.py" 20000000 "$anchor" .agent-work/eth.json --rpc https://eth.drpc.org
"$py" "$dir/rpc_audit.py" 20000000 "$anchor" .agent-work/range.json --first 19999999 --rpc https://eth.drpc.org
"$py" "$dir/rpc_controls.py" 20000000 "$anchor" .agent-work/eth.json
(cd "$dir" && LEAN_PATH=../../.agent-work/index-proof lean +leanprover/lean4:v4.36.0 -DwarningAsError=true Authenticated.lean)
"$py" "$dir/sql_bridge.py"
"$py" "$dir/write_bridge.py"
"$py" "$dir/transactions.py"
"$py" "$dir/cursor_bridge.py"
"$py" "$dir/cursor_transactions.py"
```

CI runs [rpc_replay.py](rpc_replay.py) offline. The compressed JSON files
contain lists of block, receipt and log triples from eth.drpc.org (Ethereum
26,665,835) and polygon.drpc.org (Polygon 97,012,159–97,012,160). The last
hash of each capture was cross-checked against ethereum-rpc.publicnode.com
and polygon.gateway.tenderly.co respectively. The Polygon replay also checks
the routing fixture entries at the final block. To replace a capture,
review a new pin independently, fetch each block with the single-block
command above and gzip the ordered JSON list of triples. Review the
decompressed changes and corresponding pin before updating the manifest.

Supply an independently authenticated finalized hash for the last block.
Alternatively, use a trusted node that exposes canonical finalized history.
For example, with two independently operated Polygon endpoints, run

```sh
"$py" "$dir/rpc_audit.py" 97012160 finalized .agent-work/bor.json --chain-id 137 --first 97012159 --reference "$TRUSTED_NODE" --rpc "$PROVIDER"
```

The checker requests the reference node's chain ID, finalized height and
canonical header at the requested height. A supplied pin must agree with
the reference when both are configured. Different hostnames alone cannot
guarantee independence. Use chain ID 1 for Ethereum.

Range mode walks parent hashes backwards, checks the requested block count
and compares one ordered log response across all blocks. To exercise the
range controls, append a separate single-block capture of the preceding
height to the controls command.
The example uses a historical Ethereum block cross-checked between two
public RPC endpoints. Agreement alone cannot establish consensus finality.
The verifier reconstructs the header, transaction trie and receipt trie
and compares every ordered log with the receipts. It handles legacy and
typed transactions through [type 4](https://eips.ethereum.org/EIPS/eip-7702),
the [requests hash](https://eips.ethereum.org/EIPS/eip-7685) and the
[Polygon Bor header layout](https://github.com/0xPolygon/bor/blob/develop/core/types/block.go).
This checks post-Byzantium status receipts. A response containing synthetic
Bor transactions or logs outside the committed tries fails the audit.
The tool runs separately from the production indexer. Omit `--rpc` to
replay a capture.
The Lean theorem derives the coverage premise of Ingestion.resume for
a checked range given a trusted anchor, binding commitment and faithful
decoding. Encoding, trie implementation, hashing and consensus remain trusted.

The SQL bridge parses the Shop readiness and row-publication expressions
using pglast. It recognizes a fixed set of atoms, translates positive AND
and OR using PostgreSQL WHERE truth and rejects unsupported syntax.
The readiness theorem equates the translated predicate with `allowed`
extracted from the Shop Anneal specification. The generated Lean theorems range over arbitrary finite times in microseconds
with representable interval arithmetic, canonical networks, nullable
heights, chain IDs and publication times, and arbitrary projection lists.
The translation assumes the two configured chain IDs, 600 seconds of
clock skew, a unique projection row per key, non-null pending flags and
a single snapshot. SQL atom interpretation and Rust string extraction
remain trusted. [sql_queries.py](sql_queries.py) also checks the exact parsed
latest-transfer query and burn expression, and the item-day aggregation.
[SqlOperators.lean](SqlOperators.lean) proves the retained truth sets for
nullable AND and OR, descending lookup within an ordered contract history
and count and sum within an arbitrary item group. The query boundaries
assume canonical unique positions, correct touched and priced inputs,
nonnegative integral prices and faithful grouping of the composite key.
Unsupported forms of these fragments fail closed. Other joins, writes,
triggers and the PostgreSQL engine remain outside these proofs.

With CATALYST_TEST_DATABASE_URL set to a disposable empty PostgreSQL
database, the bridge also executes the extracted queries in a rolled-back
transaction, using 162 marker cases and 768 timestamp and cursor combinations generated by Lean, plus burn and aggregate cases.
It requires permission to create a schema named shop.


## Admission and staged sales

[Admission.lean](Admission.lean) proves that the reverse scan checks every
end-height log given ordered, bounded positions. Missing optional evidence
does not establish a header and a matching end does not excuse a divergent
checkpoint. A stable opening and closing bracket and an honest source for
the intervening blocks remain assumptions.

[staged.py](staged.py) translates the five history comparisons in the
sales pass into Lean and checks the sequence of Rust guards. The serial
publication result assumes that the locked inputs fully identify the
deterministic fold for the staged evidence, and that rollback discards
uncommitted writes. Under these assumptions a successful publication agrees
with the locked snapshot. For classified payments the split list must pair
exactly and each sum must match. Creator updates require a single matched
row. This does not prove receipt classification or remote creator identity.

The guard check ignores Rust comments. Text in string literals still counts.

Interrupted lock changes invalidate the shared session. Cancellation while
waiting for its mutex leaves sibling leases intact. A later generation
fences earlier holders. This model assumes that the local cancellation check
and the database fence run before commit. An interruption after the final
check does not itself revoke a transaction already holding the database lock.
A connector candidate that defers to a planned handoff returns the advisory
lock within the same change, before claiming a generation. Its owners and
generation stay the same, so the model has no separate step for it. If that
unlock fails, the shared session is invalidated like an interrupted change.
Index leases never take part in a handoff.

### Scheduling and generation changes

`Scheduling.lean` models the interval between collecting a task and dispatching
follow-up work. Task IDs must be unique while outstanding and each assigned slot
must be recorded exactly once. For a returned result (including a panic), every
assigned slot leaves that task. Disjoint task settlements commute. Loss removes
the lease and prevents an invitation from bypassing acquisition. Shutdown models
the state after draining and releasing. These claims assume collection and
release complete. They give no time bound on a blocked worker.

The fallback model carries the charged budget into the solo remainder and then
requires another solo attempt before rejoining. The strict bound assumes charges
match the admitted estimates. A fresh first paid window may exceed its budget.
Each completed step renews the idle deadline only before expiry. The new
deadline is capped at the original five-interval limit even for retry helpers
that inspect the stored deadline directly. An
already-ready verdict wins the tie. The bound concerns the next poll, assuming
representable durations and cooperative scheduling.

`staged.py` translates the generation predicate and checks its SQL bindings and
ordered scheduler fragments. The proof assumes distinct fresh UUIDs on conflict
updates. The source checks and chain job tests complement the abstraction. They
do not provide a semantics for Rust futures or the PostgreSQL executor.

### Adaptive scan widths

`Adaptive.lean` models the per-pass estimate in `runtime/range.rs`. The first
short window cannot narrow it. A matching explicit limit can shrink it
after confirmation. Other confirmed reductions retain at least half the
requested width, rounded up. A fourth full window probes a wider range.
The model proves positivity and the maximum bound for the update, first
short retention, the probe rule and adjacency to a representable durable
cursor. Width estimates carry no evidence of coverage. Ordered source checks
cover committed receipts, portal bypass and resetting on group membership
changes. Production mutation tests exercise the reduction and rounding rules.

### Collections pages and concurrent verified reads

`VerifiedReads.lean` treats the eligible heights as distinct and sorted,
split after the last checked height. The two bounded seeks return the same
prefix as a full rotation. With a representable page size plus one, the
lookahead tells whether any work remains after the contiguous checked prefix.
For a stable set of N heights, N successful turns with a nonempty checked
prefix suffice to visit all heights. This assumes the fenced writes succeed
in order. No bound applies to retries, changing membership or an unavailable
first header. Run `python3 tooling/index-proof/pages.py` in the replay
environment after building the models. It executes the production query and
height function against a disposable fixture with duplicate, legacy, foreign
network, verified and unfinalized rows, comparing 100 cases to Lean.

A timestamp flight is keyed by endpoint and the ordered list of normalized
height/hash pins. A follower takes from each flight only the pins both hold
and requests the rest at once, then retries the pins a peer failed to send.
`VerifiedReads.partition` gives every pin exactly one
source, `isolated` ties each reused height to the same endpoint and hash,
and `merged` shows that any mix of peer replies and the follower's own
requests satisfies all its pins, even if some peers never reply. Sharing
assumes distinct heights, exact pin lookup and validation by the leader
before broadcast. Missing pins bypass sharing. Either interior lane
may finish first, and the closing header must follow both. Sequence checks in
`staged.py` and the chain-index tests cover the Rust implementation of these
assumptions. The model does not establish that an RPC server tells the truth.

The selector compares the clap declarations and runtime assignments for
idle backoff, adaptive windows and shared timestamps, so unrelated settings
edits alone do not trigger a proof run. Each file must declare each switch exactly once
in the supported form, outside comments. In the files that declare the tests of the
tables, only those `mod` lines count. CI exercises the default-off test and the
Collections test suite in addition to the chain-index tests.

### Progress, observations and rolling upgrades

`Progress.converge` quantifies over reachable states of one projection after
the chain stabilizes. From every point behind the tip, some later successful
pass must extend the prefix. At the tip a fold and acknowledgement must
eventually complete there. The remaining block count decreases between such
passes, even with unbounded retries. The result is eventual equality with
clean replay. It supplies neither a wall-clock bound nor a guarantee that an
unavailable provider or an unfair scheduler will recover.

Committee idle delay returns to base on shared completion, a solo hint,
ineligibility or a new head. The repeat counter saturates at 255. The bound
uses the larger of the base and the configured cap, with a maximum factor of
four. Durations are modeled in integer ticks within the representable range.

For a fixed input stream including RPC failures, timeouts and budget decisions,
erasing observer events preserves the application result. The queue may drop
events. The theorem abstracts sequence numbers as naturals and does not
predict the effect of logging overhead on the timing of RPC responses.

The rolling upgrade checks assume all writer versions use the installed
triggers. They cover a required marker missing before first publication,
a same-height renewal, an unchanged cursor, and arbitrary writes and
acknowledgements while the legacy rebuild gate is active. The SQL replay
installs production trigger bodies on production cursor and marker tables
with minimal order and rebuild fixtures. It checks network isolation and
release at cleanup. Acknowledgement relies on the writer completing its
fold and readers using a consistent snapshot, as in `Reader.safeRead`.

### Idle Collections checkpoints

`Idle.lean` compares the optimized write to the logical result of an
unconditional checkpoint upsert after a matching token. The skip predicate
is translated from `apply_revalidation`. An absent row still needs its first
insert. A change of pivot alone preserves the token. Undoing one or more
rows increments the epoch once and invalidates an existing owner's token.
A stale token leaves the checkpoint unchanged. The model assumes the
under-lock state, an accurate undo count and representable epoch arithmetic.
It does not use the pivot as a generation fence.

`pages.py` also runs the extracted upsert with a RETURNING count against the
production walk table. It compares 36 cases to the Lean reference result
and skip decision. The Collections Rust suite separately checks the physical
row and the advisory lock path. RPC observations preserve the shortening
cause as part of the application result. The compatibility wrapper drops only
that field.
