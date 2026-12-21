# Checking the published Polygon MANA history

Run [index-reconcile.py](../../../tooling/index-reconcile.py) to detect transfers
missing from the published Shop index even when its cursor is current. One run
compares a bounded sample of `shop.mana_transfer` with a separate Polygon
mainnet JSON-RPC provider. It creates no database objects, takes no index lease
and makes no repairs. It runs only when an operator invokes or schedules it.

## Configure one check

Use Python 3 on Linux or macOS with PostgreSQL 18's `psql` on `PATH`.
Supply the following through your scheduler's environment and secret store.

| Setting | Value |
| --- | --- |
| `PGHOST`, `PGDATABASE` | A single host or Unix socket directory and a database name. Remote connections use `verify-full` with `PGSSLROOTCERT` or the system trust store. |
| `PGUSER`, `PGPASSFILE` | A role with `USAGE` on `shop` and `SELECT` on `shop.chain_cursor` and `shop.mana_transfer`, and its libpq password file if needed. Set `PGPORT` for a custom port. |
| `INDEX_RECONCILE_RPC_URL` | An independent HTTPS endpoint serving chain 137 with `eth_chainId`, `eth_getBlockByNumber` including the `finalized` tag, and complete `eth_getLogs` coverage for the sample. Plain HTTP is limited to loopback for local tests. Redirects are refused. |

Use a provider with a separate data source from the walk and any portal it
uses. The tool rejects a host shared with a directly supplied
`TRADE_RPC_URLS` entry for chain 137 or `RPC_ENDPOINT_POLYGON`. It cannot
infer independence across host aliases, file-based settings, proxies or
shared upstreams. It never falls back to the walk's endpoint.

From the repository root run

```sh
python3 tooling/index-reconcile.py --blocks 32
```

## Schedule and replay

For example, schedule one invocation every minute with `--blocks 64`, prevent
overlap and retain the JSON output with the time of each run. The default
sample is 32 blocks. Each run ends at the current published height unless
given an inclusive `--to`. To replay blocks 70000001 through 70000032, run

```sh
python3 tooling/index-reconcile.py --to 70000032 --blocks 32
```

Monitor `from_block`, `to_block`, `indexed_through`, `finalized` and the age of
the last complete comparison. Alert on any discrepancy, repeated incomplete
checks, missing runs or a publication that stops advancing while finality
moves ahead. When a sample starts past the preceding complete sample's end
plus one, replay the gap in slices of at most 64 blocks. Sampling can miss
omissions outside the checked ranges. A provider returning a plausible but
incomplete result can also hide a shared omission or make a stored row look
extra. Agreement alone cannot establish consensus finality or prove history
complete.

## Interpret a report

| Exit | Outcome | Operator action |
| --- | --- | --- |
| 0 | `equal` | The complete sample agrees. Inspect `provider_transfers` and `indexed_transfers` to distinguish a sample with no events. |
| 1 | `different` | Investigate the listed block and log positions against another provider before acting. `missing` counts events absent from Shop, `extra` counts events only in Shop and `mismatch` counts changed values at matching positions. |
| 2 | Usage error | Fix the command arguments. No report is produced. |
| 3 | `incomplete` | Coverage is unknown. Check `reason`, [publication health](indexer-release-checks.md#diagnosing-a-stalled-publication) and provider access. Retry the same range, reducing its width on a size limit. |
| 4 | `refused` | Check configuration, provider separation and both chain IDs. |

Only a complete comparison reports `checked_blocks` equal to
`requested_blocks`. A missing report also leaves coverage unknown. Keep
the report for an investigation. It includes up to ten discrepancy
positions and the number of RPC attempts. It omits wallet addresses,
transaction hashes, amounts, connection strings and upstream error text.

## What the check reads

One read-only repeatable-read snapshot reads the `mana_transfers` cursor and
sample rows for `matic`. It requires full history from block zero, a published
fold through the cursor, a fold timestamp from 30 minutes ago to 10 minutes
ahead on the database clock, a stored hash and time, and no quarantine,
divergence or pending rebuild. The transaction ends before the RPC reads.

The reference must have finalized at least the cursor height, including for
a replay. The tool compares that height's hash and time with the stored
cursor before and after reading the sample. It requests the Polygon MANA
`Transfer` filter from the [writer](../shop/src/market/mana_transfers.rs)
and verifies the returned positions, emitting contract, topics, ABI data,
`removed: false`, block hashes and header times. For each block and log
index it compares transaction hash, sender, recipient, exact integer amount
and timestamp. This check covers only Polygon mainnet MANA transfers.

Each run uses one database connection and at most 69 sequential RPC attempts,
including one header per distinct block with logs other than the cursor.
It accepts 1 to 64 blocks, at most 1,024 transfers per side and 2 MiB per
RPC response. A run has a 45-second deadline, a 12-second limit for
`psql`, a five-second SQL statement timeout, a one-second lock timeout and
a five-second socket timeout. Exceeding a limit leaves the sample incomplete.
