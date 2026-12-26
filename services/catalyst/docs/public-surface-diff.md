# Public-surface before/after proof

A change to what a public surface reads (the statistics stream and its readers, a shared index, a
route's inputs) is shown to leave that surface unchanged by running the base and the head of the
change on the same input and comparing real responses. `scripts/public-surface-diff.py` does
that on one machine; this page is the procedure around it.

## When a PR needs it

Any PR that changes an input of a public surface without meaning to change the surface, and any
PR that says "no routes, bus subjects or rendered output change":

- the statistics reader (`comms/src/stats/`), its subscription, or what feeds it;
- a view, index or cache that a route, `/about`, the presence archive or a metric reads;
- startup wiring in `src/serve_states.rs` or `src/serve_routes.rs` that builds the above;
- a refactor of a handler, a renderer or a bus payload type.

A PR that changes a surface on purpose runs it too: the table then shows the intended
difference, and only that.

## Pick the affected surfaces from the diff

The script lists the files that changed (`changed-files.txt` in the capture folder) and warns
when they touch something it does not drive. From the diff, name the readers of what changed and
follow each to its public output:

1. `rg` the changed type, function or field across `services/catalyst`; list each reader with its
   `file:line`.
2. Follow every reader to a route, a database row, a bus subject or a metric series.
3. Look the surface up in the table below. A surface the script drives needs no more work. One it
   does not drive needs its own proof in the same PR description (a test run, or a capture by
   hand with the same rows: status, headers, body digest).

| Surface | Driven by the script | Handler or source |
|---|---|---|
| Statistics routes at the root, under `/comms`, `/stats` and `/archipelago-ea-stats` (also `/archipelago-ea-stats/comms`): `parcels`, `peers`, `islands` (and by id), `hot-scenes`, `core-status`, `status`, `ping`, `stats/health` | yes: GET, HEAD, an `Origin` request, a CORS preflight | `comms/src/stats/http.rs` (`structural_route`, `dispatch`) |
| `/ws` without an upgrade; an upgrade's response headers and the server's answer to a challenge request for a fixture wallet (the challenge, decoded) | yes | `comms/src/stats/http.rs` (`socket_alias`), `comms/src/archipelago/ws.rs` |
| `/about`, `/lambdas/explore/realms` and the provider's `/about`, `/main`, `/main/about` and `/realms` | yes | `content/src/about_comms.rs`, `explore/src/api/realm_provider.rs`, `comms/src/stats/mod.rs` (`CommsCore`) |
| `/realm-provider-ea/hot-scenes` | GET with and without `Origin` | `src/serve_routes.rs`, `comms/src/stats/http.rs` (`hot_scenes_router`) |
| `/realm-provider-ea/health/live`, `/realm-provider-ea/health/ready`, `/realm-provider-ea/health/startup` | GET | `explore/src/api/realm_provider.rs`, `shared/src/health.rs` |
| `/presence/current*`, `/presence/scenes/history` and `/presence/worlds/history` (the latest pass), the presence archive tables | yes: the collector runs every 2 s | `src/presence/collector.rs`, `src/presence/sources.rs` |
| `/health`, `/live-data`, `/wallet/{wallet}/connected-world` (at the root and under `/worlds-content-server`) | yes | `src/serve_routes.rs`, `comms/src/presence/mod.rs` |
| Subjects `serve` publishes on the bus | yes: the set of subjects after startup and seeding (the watcher subscribes then), payloads not compared | `comms/src/gatekeeper/bus.rs` |
| Metric series | the `/metrics` scrape (Linux mode, or a native Linux run); on a native Windows run, the families declared in the sources of the crates `catalyst` links | `registry()` in `src/serve_lifecycle.rs` |
| Pulse server and client protocol, `/ws` messages after the challenge, gatekeeper and social RPC | no | needs its own proof |

The realm provider adds an alias for the root `/hot-scenes` route described in the
[Pulse ADR](../../../docs/adr/2026-12-10-pulse-is-the-online-authority.md).
Both return Genesis activity and answer 503 when the population view is unavailable.
The provider's service probes remain independent of that view.

## Command

From the repository root, with Python 3.11 or newer, the build environment of the machine set (`CARGO_TARGET_DIR`,
`PROTOC` and the rest), a NATS server binary and Docker for the throwaway PostgreSQL:

```
ARCHIPELAGO_NATS_SERVER_BIN=<nats-server> \
python services/catalyst/scripts/public-surface-diff.py --head <head SHA> \
    [--base <base SHA>] [--expect-metrics <regex>] [--work <short dir>] [--out <dir>]
```

- `--base` defaults to the merge base of `origin/main` (`--base-ref`) and the head: what the PR
  would be applied onto.
- The script makes a detached worktree per revision under `--work` (default `.agent-work/public-surface-diff/work`; keep the path short on
  Windows; stale registrations are pruned first), builds `catalyst` in each (`cargo build -p catalyst --bin catalyst`; later runs
  reuse the binary stored for that SHA, `--rebuild` forces a build), starts `nats-server` and a
  PostgreSQL container (`postgres:18` on a tmpfs), applies the schema, and runs `catalyst serve`
  for the base, the head and the base a second time.
- `python -I tooling/tests/test_public_surface_diff.py` checks the offline parts (wire encoding,
  normalization, the comparison verdicts); the `Repository structure` workflow runs it.
- It stays on the machine: every listener is published on `127.0.0.1` only (inside the Linux containers the API listens on
  all interfaces of its own namespace), and nothing connects to a deployed
  or shared environment. `serve` gets an allowlisted environment, and so does a native build (the
  tool chain, its caches and the Windows basics; no token or database URL). The head's build scripts
  and proc macros still run: on this machine in a native build, and in a container with network
  access, a root `serve` and the cargo home and target shared across revisions and runs in
  `--linux-container` mode. Neither mode is a sandbox: read a PR from outside the team before
  running it.
- `--expect-metrics` is a regex the new metric family names must match; a family that does not
  match makes the row differ.
- `--no-noise-check` skips the second base run. A table made with it is not a proof: exit status 1
  depends on that run.
- The run needs about two minutes once the binaries exist; the first builds take as long as a
  catalyst build does.
- On Windows the script raises the stack reserve of its copy of the debug binary (a debug
  `catalyst serve` overflows the 1 MiB default). The `/metrics` listener of a Windows build does
  not answer, so a native Windows run reads "not captured" for that row and adds a row that
  compares the metric families declared in the sources of the two revisions: the crates `catalyst`
  links, their tests excluded, in every declaration form (`XFamily::new`, the `counter`, `gauge`
  and `histogram` helpers and the `counter!`, `gauge!` and `histogram!` macros).

### Linux mode: the real `/metrics` scrape

`--linux-container` builds and runs everything in Docker containers (on Windows, Docker
Desktop's WSL2 backend), so the metrics listener answers and `/metrics` is captured and diffed:

```
python services/catalyst/scripts/public-surface-diff.py --linux-container --head <head SHA> \
    --linux-target <host dir for the cargo target> --linux-cargo-home <host dir for the cargo home> \
    --expect-metrics <regex>
```

- Images: `rust:<channel>` builds and runs the binary (`--linux-image`; the channel is read from
  `services/catalyst/rust-toolchain.toml`, and the build runs that toolchain only, so the components
  the file lists for other builds are not downloaded), `nats:2.10-alpine`
  (`--nats-image`) and `postgres:18` (`--pg-image`) serve it. The sources are mounted read-only;
  the target and cargo home are host directories you name, so keep them on the disk with room.
  No NATS binary is needed on the host.
- The scrape runs inside the `serve` container (the listener is loopback only).
- Compared exactly: series names, label sets, HELP and TYPE lines, and the values of every series
  not listed below. Replaced, each reported when it fires (`VOLATILE_METRICS` and
  `TIMING_FAMILIES` in the script): values of process and runtime gauges (`process_*`, `tokio_*`,
  `jemalloc_*`, `allocator_*`); histogram sums, counts and buckets; ages, uptimes and timestamps;
  `dcl_http_requests_total` (the driver polls until a server answers) and
  `comms_presence_recovery_passes_total` (a periodic pass); and the series of
  every `dcl_job_*` family and `dcl_content_server_snapshot_generation_time*`, whose set depends
  on which periodic job has run yet (their HELP and TYPE lines stay), and the HTTP request series
  of 503 answers (`POLLED_STATUS_SERIES`), which exist only in the runs whose polling or gap case
  saw a 503; each route's status is compared in its own capture. The scrape waits until the
  connector's island gauge shows the fed stream. As with the other surfaces, the base is scraped twice and
  must match itself; a series that differs between the two runs belongs in those lists.
- Expected result for a PR that adds metrics: the same series plus the families `--expect-metrics`
  matches. Anything else (a removed series, a changed value or HELP line) is a difference.

The script drives only the routes listed in its `HTTP_SURFACES` and the checks above. A route added
to `stats/http.rs` or `serve_routes.rs` is not captured until it is added to that list, and
`VOLATILE_*` and the changed-file markers are hand-kept lists: a PR that changes routes or
normalized fields updates them. The images are floating tags (`rust:<channel>`, `nats:2.10-alpine`,
`postgres:18`); both sides of a run use whatever was pulled, so a run is comparable with itself.

## The input

A producer thread plays Pulse on the bus (`archipelago.statistics.snapshots.v1`) through the whole
update protocol, so the incremental path shows in the responses and not only the snapshot path:

1. a snapshot of an earlier state (seven members), then changes that bring it to the final one
   (members, the islands, discovery); only discovery changes follow, as the keepalive. None of the
   final counts occurs in the earlier state, so the run waits for one of them;
2. after the first captures, a change that skips a revision opens a gap, so the reader must ignore
   the member changes sent during it (they would move listed Genesis members); a snapshot ends it
   and moves a Genesis member; one more change moves it back. `/peers`,
   `/parcels`, `/islands` and `/core-status` are captured after each of the three steps: the first
   after a fixed two seconds (there is nothing to wait for), the others once `/peers` has changed.
   A base that does not get there stops the run (exit 3); a head that does not is captured as it is.

Every snapshot carries an empty `peers` list: a base from before the heartbeat population was
deleted needs the field, and later revisions ignore it. The final state holds two islands and
eight Pulse sessions in a Genesis realm (`main`), two World realms (one with the `.dcl.eth` suffix, one without), a custom realm, a session with no
realm and one that is not placed, and two scenes seeded in `content.deployments`. Both builds
receive the same bytes. To cover another case (a second producer, a stale stream) add it to the
`Feeder` and to the fixture lists at the top of the script. A head that changes the bus wire stops
the run at the fixed-stream wait (exit 3): the script sends the wire it encodes, not the head's.

## Normalization

Only volatile fields are replaced; a body is otherwise compared exactly as served (field order,
spacing and number spelling included). The run prints every replacement it used (also
`normalized-fields.txt` in the capture folder): the `date`, `x-request-id`, `x-trace-id` and `traceparent` headers, listener ports in bodies and
header values (`:<port>` after `127.0.0.1`, `localhost`, `0.0.0.0` or `[::1]`, never a bare
number), the nonce of the `/ws` challenge to sign (`dcl-<nonce>`, or `dcl-archipelago:<host>:<nonce>` when the node names its host; the host is compared), the `content-length` of a body that was
rewritten (a port or a volatile value changed its length), the scalar values of the body fields in `VOLATILE_KEYS` (clock values,
including `lastPing`, the receipt time the statistics routes report, and snapshot ids; the replacement keeps the value's type, `<volatile:int>`), `_INBOX.*` bus subjects and, in Linux mode, the metric values and series
named above.
Presence tables are compared as the rows of the latest complete collector pass (a table without a
`snapshot_id` column, such as `daily_stats`, in full), without ids, timestamps (`last_ping`
included) and `date`, because the number of passes differs between runs and a run may cross
midnight UTC.

The base is captured twice and the two captures must match after normalizing. That catches a
field that varies between runs and is not listed; it does not catch a rule that also hides a
change only the head makes (a listed key whose meaning changes). Read the lists above against
the diff: a PR that touches a listed field needs its own check of it. If the two base captures
differ, the script names the surfaces and exits 1: add the field to the lists (and say so in the
PR) or fix the fixture.

## Reading the result

- The terminal and `table-compact.md` hold the table with route aliases that have equal digests
  joined into one row; `table.md` has one row per surface; `diff.txt` holds a unified diff of every
  surface that differs; `result.json` has the SHAs, the differing and noisy surfaces and the run
  time. The raw captures (status, headers, body, per surface and per side) are under the
  capture folder, `base/`, `head/` and `base2/`.
- "identical" in the table: status, headers and normalized body are byte for byte equal.
- A row that differs is a finding. Read `diff.txt`, decide whether the change is intended, and
  either fix it or mark the row intended with the reference that rules it (an ADR, or the PR's
  stated change). Do not widen the normalization to make a row pass.
- Exit status 3 means the run did not complete (a crash, a setup failure, a usage error, an interrupt, a `serve` that exited during the capture, or a request or a required scrape that failed on both sides, `FAILED` in the table: no verdict), 1 that the base was not equal to itself, 2 that the base and the head differ on a surface (including a surface only one side captured, a removed or new label set in an existing metric family, or a request or scrape that failed on one side only), 0 that every difference is an expected addition. A scrape is required everywhere but on a native Windows run.
- Check the "Notes" the script prints for files it does not drive.

## The PR description table

Add one section titled "Public surface before/after" to the PR description with:

- the table, columns `Surface | Before (base SHA) | After (head SHA) | Same? | Notes`, each cell
  a short digest or excerpt (status, size, hash, the first bytes). Unchanged rows say
  "identical". An intended change says "intended" and cites its ruling or ADR. A surface the
  script does not drive gets a row with how it was checked;
- the base and head SHAs and the exact command;
- one line naming the normalized fields.

Paste `table-compact.md`. Use `table.md` when a row differs and the aliases need to be told
apart.

## Raw captures

Do not commit them. Attach the capture folder to the PR as a gist (secret, or public when it has
no private data: the captures hold only fixture wallets and local ports) or keep it as a
workflow artifact. Link it from the section.
