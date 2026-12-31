# Checking a published index against another provider

Run [index-reconcile.py](../../../tooling/index-reconcile.py) to detect events
missing from a published index even when its cursor is current. One run
compares a bounded sample with a separate JSON-RPC provider. It creates no
database objects, takes no index lease and makes no repairs. It runs only
when an operator invokes or schedules it.

| `--index` | History | Chain | Sample: default, maximum |
| --- | --- | --- | --- |
| `mana` (default) | Polygon MANA transfers, `shop.mana_transfer` | 137 | 32, 64 blocks |
| `land` | LAND and Estate ownership, operators, approvals and Estate membership, `land_authz.authz_event` | 1 | 7,200 blocks, about a day |

## Configure one check

Use Python 3 on Linux or macOS with PostgreSQL 18's `psql` on `PATH`.
Supply the following through your scheduler's environment and secret store.

| Setting | Value |
| --- | --- |
| `PGHOST`, `PGDATABASE` | A single host or Unix socket directory and a database name. Remote connections use `verify-full` with `PGSSLROOTCERT` or the system trust store. |
| `PGUSER`, `PGPASSFILE` | A role that can only read, and its libpq password file if needed. `mana` needs `USAGE` on `shop` and `SELECT` on `shop.chain_cursor` and `shop.mana_transfer`. `land` needs `USAGE` on `land_authz` and `SELECT` on `land_authz.index_cursor` and `land_authz.authz_event`. Set `PGPORT` for a custom port. |
| `INDEX_RECONCILE_RPC_URL` | An independent HTTPS endpoint serving the index's chain, JSON-RPC batches, `eth_chainId`, `eth_getBlockByNumber` including the `finalized` tag, and complete `eth_getLogs` coverage for the sample. Plain HTTP is limited to loopback for local tests. Redirects are refused. |

Use a provider with a separate data source from the walk and any portal it
uses. The tool rejects a host shared with a directly supplied
`TRADE_RPC_URLS` entry for the chain, `RPC_ENDPOINT_POLYGON` for `mana` or
`ETH_RPC_URL` for `land`. While the index's own variable of those two is unset,
it also rejects `rpc.decentraland.org`, the node's default. If the walk reads
another host, for example through a `_FILE` setting, give the check that
variable with a full `https://` URL on the walk's host. Only the host is
compared, so leave out any key. An address without a scheme is refused as
`walk_endpoint`. The tool cannot infer independence across host aliases,
file-based settings, proxies or shared upstreams. It never falls back to the
walk's endpoint.

From the repository root run

```sh
python3 tooling/index-reconcile.py --index mana --blocks 32
python3 tooling/index-reconcile.py --index land
```

## Schedule and replay

For example, schedule `mana` every minute with `--blocks 64` and `land` every
hour with `--blocks 600`, prevent overlap and retain the JSON output with the
time of each run. A `mana` run ends at the published height and a `land` run at
the stored checkpoint, unless given an inclusive `--to`. To replay Polygon
blocks 70000001 through 70000032, run

```sh
python3 tooling/index-reconcile.py --to 70000032 --blocks 32
```

Monitor `from_block`, `to_block`, `indexed_through`, `finalized` and the age of
the last complete comparison. Alert on any discrepancy, repeated incomplete
checks, missing runs or a publication that stops advancing while finality
moves ahead. When a sample starts past the preceding complete sample's end
plus one, replay the gap in slices within the maximum sample. Sampling can miss
omissions outside the checked ranges. A provider returning a plausible but
incomplete result can also hide a shared omission or make a stored row look
extra. The tool reads a differing sample's logs again three seconds later on a new
connection and reports `unstable_logs` when the two answers disagree. A provider
that repeats the same omission still reads as `extra`. Agreement alone cannot establish consensus finality or prove history
complete.

## Interpret a report

| Exit | Outcome | Operator action |
| --- | --- | --- |
| 0 | `equal` | The complete sample agrees. Inspect `provider_events` and `indexed_events` to distinguish a sample with no events. |
| 1 | `different` | Investigate the listed block and log positions against another provider before acting. `missing` counts events absent from the index, `extra` counts events only in the index and `mismatch` counts changed values at matching positions. |
| 2 | Usage error | Fix the command arguments. No report is produced. |
| 3 | `incomplete` | Coverage is unknown. Check `reason`, [publication health](indexer-release-checks.md#diagnosing-a-stalled-publication) and provider access. Retry the same range, reducing its width on a size limit or a provider timeout. `unrepaired_transfers` ends once the LAND index has reread its older transfers. `unstable_logs` means the provider gave two different answers for the sample. `reference_behind` means the reference has not finalized the height that identifies the index's branch, or that the backend that read the logs does not have it. If it persists, the reference trails the walk's provider: neither a retry nor an earlier `--to` helps, so use one that keeps up. For `land` it can also mean that Ethereum finality has stalled: see [What the LAND check reads](#what-the-land-check-reads). |
| 4 | `refused` | Check configuration, provider separation, both chain IDs and, for `land`, that the index follows the mainnet registries. |

Only a complete comparison reports `checked_blocks` equal to
`requested_blocks`. A missing report also leaves coverage unknown. Keep
the report for an investigation. It includes up to ten discrepancy
positions and the number of RPC requests. It omits wallet addresses,
transaction hashes, amounts, connection strings and upstream error text.

## What the MANA check reads

One read-only repeatable-read snapshot reads the `mana_transfers` cursor and
sample rows for `matic`. It requires full history from block zero, a published
fold through the cursor, a fold timestamp from 30 minutes ago to 10 minutes
ahead on the database clock, a stored hash and time, and no quarantine,
divergence or pending rebuild. The transaction ends before the RPC reads.

The reference must have finalized at least the cursor height, including for
a replay. The tool compares that height's hash and time with the stored
cursor before and after reading the sample. The log request also asks for that
height's header, first in the same batch. The logs count only if the backend
that read them has the block with the same hash. It requests the Polygon MANA
`Transfer` filter from the [writer](../shop/src/market/mana_transfers.rs)
and verifies the returned positions, emitting contract, topics, ABI data,
`removed: false`, block hashes and header times. For each block and log
index it compares transaction hash, sender, recipient, exact integer amount
and timestamp.

## What the LAND check reads

The snapshot reads the `ethereum-mainnet` cursor and the two mainnet
registries' sample rows. It requires a completed replay with every block time
known, a published fold that reaches the checkpoint within the same age bounds,
and an index that follows those registries.

The LAND index follows Ethereum 12 blocks behind the head, ahead of finality.
The check therefore uses the index's checkpoint, an indexed block 128 or more
blocks below its cursor. The checkpoint ends the default sample and bounds
`--to`, and the reference must have finalized it with the stored hash. An event
is checked once the checkpoint passes it.

The walk does not wait for finality. If finality falls further behind than the
checkpoint, every correct provider returns `reference_behind`. Changing provider
does not help. Retry once finality recovers.

The filter is the [writer's](../land-authz/src/events.rs) nine rights events,
including the LAND registry's two older transfer forms. For each block and log
index the tool compares kind, registry, token, Estate, account, operator, grant
and timestamp, and a transfer's sender and transaction hash. It does not check
Estate names and descriptions, nor the rights folded from the events.

## Limits

Each run uses one database connection and at most 70 sequential RPC requests,
including up to 64 headers for distinct blocks with logs and one repeated log
request when the sample differs. The requests share one provider connection. A request
on a connection the provider has closed is sent once more on a new one. It accepts at most
1,024 events per side and 2 MiB per RPC response. A run has a 45-second
deadline, a 12-second limit for `psql`, a five-second SQL statement timeout, a
one-second lock timeout and a 15-second socket timeout. Exceeding a limit
leaves the sample incomplete, and so does an unexpected error or a report that
cannot be written. Many providers also cap the block range of a
log request, so choose a `land` sample the reference accepts.
