# Catalyst alerts

The repository structure check runs every rule suite with Prometheus 3.5.0
when a rule file, its tests or the check's workflow changes. Each `*.rules.yml` file
requires a corresponding `*.test.yml` file in this directory. The commands
below run each suite locally.

## Index alerts

Every `catalyst index` process binds
`127.0.0.1:5008` by default. Before deploying a second index process in the
same network namespace, set `INDEX_METRICS_BIND` to an available loopback
address for that instance. An occupied socket prevents startup. Scrape its `/metrics` endpoint every minute with
the Prometheus job name `catalyst-index`. Use a collector in the same
network namespace or a private scrape proxy. Keep each expected index
instance in target discovery across process restarts. When a target can
disappear with its collector, supply one independent recording rule on
the evaluating Prometheus per expected instance, with the scrape target's
`job`, `instance` and, when present, `cluster` labels.

```yaml
- record: catalyst_index_target_expected
  expr: vector(1)
  labels: {job: catalyst-index, instance: "<expected instance>"}
```

This deployment-owned inventory lets the missing-metrics rule identify a
removed instance while its peers still report.

Load `index.rules.yml` through Prometheus `rule_files`. Configure its
`alerting.alertmanagers` and add this child route under the deployment's
Alertmanager `route.routes`. Bind the receiver to the operators' channel
using the deployment's existing receiver credentials.

```yaml
- matchers: ['job="catalyst-index"', 'team="operators"']
  receiver: operators
```

Run the additive schema migration first. Deploy the rules, then roll the index
workers. Older workers do not populate `meta.index_head`. During mixed versions,
silence `CatalystIndexHeadUnavailable` until an upgraded lease holder has
recorded a verified head for every configured endpoint. A rollback can leave the new table in place.

Each scrape refreshes the configured shop projections, LAND cursor and mirrors
from PostgreSQL with a two-second deadline and a five-second cooldown. The
lag gauge compares the latest verified raw chain height with the persisted
last block. Indexers share observations only for the same endpoint and chain.
Check `catalyst_index_head_age_seconds` to see how recent that height is.
After the index interval plus three minutes without a fresh observation,
lag becomes unknown. If all writers stop, the live distance is unknown too.
If the head query fails or times out, cursor, quarantine and mirror metrics
still update. Lag and head age become unknown until the next successful read.
An unavailable comparison warns after five minutes. The critical alert after
15 minutes requires a cursor and, for LAND, a completed fold. A missing
cursor or an initial LAND replay remains visible through the warning. Inspect lease ownership, provider
identity, connectivity and observation writes. Held and quarantined cursors
are exempt from these two alerts.

The threshold includes the index's confirmation depth and publication
allowance. Rules use the most recent valid lag from the last four minutes, so a single
missing comparison preserves lag, stall and unpublished warning timers. A walk held at its configured stop block, or in quarantine, is
excluded from both. A stationary block alerts while an active walk exceeds
its lag threshold. A quarantine alerts even if the RPC is down. Publication warnings apply to full history outside a
configured stop and quarantine. They describe the published state of each
source and network. Check which consumers are enabled before inferring impact.

- `CatalystIndexPublicationStale` warns for Shop at 25 minutes. Readers
  requiring freshness can refuse the publication once it exceeds 30 minutes.
  LAND warns after 330 seconds, the scene reward role limit. Public LAND
  reads allow 10 minutes and general rights allow 30. A single warning stays
  active across these limits until renewal or withdrawal. The evaluation
  interval is one minute. Check the last successful fold and closing RPC
  calls even if the cursor is current or the head comparison is unavailable.
- `CatalystIndexPublicationLost` warns after two minutes without a previously
  observed publication. Both its block and age must be present. Check for
  a rewind, an expired backfill hold or missing metrics.
  Each one-minute evaluation remembers whether the target has published
  since it became eligible. This record survives changes in lag, loss of
  the head comparison and missed scrapes for less than five minutes. An
  explicit stop or quarantine clears it immediately. After a missed scrape
  the two-minute timer starts again when the target returns. A new target
  or a gap in evaluation history
  can leave the prior publication unknown. In that case the first-load
  rule, `CatalystIndexUnpublished`, warns after 30 minutes near the chain
  head without a publication. Check lag and source alerts during catch-up.

`CatalystIndexPassesFailing` warns when a Shop projection's passes fail and none
publishes, pauses at its budget or ends without an error. It takes about twelve
minutes from the last completed pass while passes fail at least every five
minutes, and about 22 when each takes longer to fail, such as a rentals fold
that meets its ten-minute statement timeout. A projection that has completed no
pass in that time, such as one just enabled, warns about seven minutes after its
first failure. Failures more than 15 minutes apart warn for only part of each
cycle. These are folds with a longer timeout and the Sepolia rentals history,
which can wait half an hour between retries. A single failure stays silent
unless no pass completes for about 15 minutes around it. The index process
exposes zero for these results when a pass starts. The first failure or
publication after a restart counts if a scrape came between that start and its
end.

The cursor can keep advancing while every fold fails, so the lag alerts stay
quiet. The index process's log carries the error. LAND reports its passes
through `dcl_job_runs_total`.

Mirror age measures seconds since the last complete pass, using the freshness budget
of the mirror's readers.

`CatalystIndexSalesReceiptsDeferred` warns when the ten-minute rate of
deferred individual receipt retries stays positive for 15 minutes across a
cluster's workers on one network. The window spans the five-minute retry
interval. Workers expose zero before competing for the sales lease, so a
scraped standby's first deferral counts immediately. If the first scrape
comes after a deferral, the next increase starts the timer, typically one
retry interval later. A handover that leaves a full window without a visible
increase resets the timer. A single burst clears before the warning fires.
Check provider batch refusals, provider latency and the oldest unread receipt
in `shop.sale_execution`. Receipt collection precedes the publication transaction.
The counter covers work from cancelled and rolled-back folds.

An unavailable height or age is `NaN`. A configured source with no row or
usable head, including an enabled index missing its RPC, sets
`catalyst_index_source_observed` to zero. LAND checks the configured
registry pair as well as the network. A failed database read leaves the
sampler's timestamp at the last successful read. Disabled
jobs have no expected series. The deployment owns target discovery, rule
loading and receiver configuration.

```sh
promtool check rules index.rules.yml
promtool test rules index.test.yml
```

## Read route alerts

Every `catalyst serve` process exposes `/metrics` on `SERVE_METRICS_BIND`,
`127.0.0.1:5006` by default. Scrape it every minute with the Prometheus job
name `catalyst-serve`, from a collector in the same network namespace or
through a private scrape proxy, as for the index. Keep the scrape target's
`job`, `instance` and, when present, `cluster` labels: every node reports the
loopback default as its `instance`, so `cluster` is what tells nodes of
different clusters apart, and the rules group by it. Load `reads.rules.yml`
through `rule_files` and add this child route beside the index one.

```yaml
- matchers: ['job="catalyst-serve"', 'team="operators"']
  receiver: operators
```

Every market read route (GET, HEAD, and the POSTs that only read) runs its
statements under a bound of the time the request has left, clamped between
100 ms and 10 s. `dcl_read_requests_total{route}` counts the read requests.
`dcl_read_statements_cancelled_total{route, statement, reason}` counts those
with at least one statement cancelled (SQLSTATE 57014: the bound ran out, or
a server-side cancel), or answered with another request's cut read
(`reason="shared"`: it waited on a cached read that request led, and that
read met a cut), once each, under the statement of the request's first cut,
which for a shared request is the cut its read met. A shared request
answered the bound's 503 too, so the ratio counts it;
`reason="statement_bound"` alone counts the requests whose own statement was
cut.
`CatalystReadStatementsCut` warns when more than 5 % of a route's read
requests in 5 minutes were cut, with at least 20 read requests in those 5
minutes, and that condition holds for 5 minutes. The hold counts from the
first evaluation over the ratio, and that ratio already covers the 5 minutes
before it. Write POSTs are in neither count, so they neither
dilute the ratio nor lift the floor. The first cut of a route and statement
after a restart starts that series, and `increase` may not count it;
sustained cuts are all counted.

Without a scrape these rules alert nobody. Each cut request also logs one
warn line with the fixed message `read statement cancelled` and the fields
`route`, `statement`, `reason`, `elapsed_ms`, `bound_ms` and `request_id`.
A `shared` line has `shared_from`, the id of the request that led the read,
in place of `bound_ms`.
In Postgres, a read route's backends carry
`application_name = 'read <route template>'`.

```sh
promtool check rules reads.rules.yml
promtool test rules reads.test.yml
```

## Pulse admission alerts

Scrape `catalyst pulse` on `PULSE_METRICS_BIND`, `127.0.0.1:5005` by default,
every minute with the Prometheus job name `catalyst-pulse`, from a collector in
the same network namespace or through a private scrape proxy. Keep the scrape
target's `job`, `instance` and, when present, `cluster` labels: every node
reports the loopback default as its `instance`, so `cluster` is what tells which
node an alert is about. Load `pulse.rules.yml` through `rule_files` and add this
child route beside the others.

```yaml
- matchers: ['job="catalyst-pulse"', 'team="operators"']
  receiver: operators
```

Both alerts are critical: new players cannot join, while connected ones keep
playing. [Pulse replay state](../../services/catalyst/docs/comms/pulse-replay-state.md#a-write-fails-while-pulse-runs)
describes both states and what to do.

- `CatalystPulseAdmissionClosed` fires on the first scrape after a write to the
  replay journal failed. Only a restart of Pulse clears it.
- `CatalystPulseReplayJournalStalled` fires when the journal has finished no
  write for more than 10 s while records wait, for one minute. A write that hangs
  reports no error, so the first alert stays quiet. It clears when the write
  finishes. After startup, which writes a record itself, it needs a new player to
  notice: without one, no record waits.

A stopped Pulse exports neither series. Alert on the scrape target for that.

```sh
promtool check rules pulse.rules.yml
promtool test rules pulse.test.yml
```

## Camera upload failures

Load `camera.rules.yml` through `rule_files` before rolling out Camera writers.
Use the `catalyst-serve` scrape and operator receiver described above. Check
that a POST to each upload endpoint emits `dcl_http_requests_total` for
`component="camera-reel"` and the expected route. The rule accepts either
the component route or its mounted path.

`CatalystCameraUploadFailures` evaluates multipart and JSON uploads separately
on each instance. It warns when HTTP 500 responses exceed 5% of the combined
2xx and 500 outcomes, with at least three estimated failures in five minutes,
for two minutes. These starting thresholds exclude client errors and retryable
503s. Tune them to local traffic. Check individual failures during low-volume
canaries because the warning has a volume floor.

`CatalystCameraUploadsUnavailable` warns if 503 responses exceed half of
the combined 2xx, 500 and 503 outcomes for ten consecutive minutes. It
checks a rolling five-minute window on each route and instance. A blocked
route can trigger this warning even if it has never served a successful
upload. A window without attempts interrupts the ten-minute period, so
check individual responses on quiet routes. Check that writes reach an
enabled writer, then inspect store
collection and database lock waits during moderation. Clients may stop
retrying even when the response includes `Retry-After`.

Pause the rollout and inspect upload errors. Check storage failures, ranking
writes and photo event errors. A 500 alone cannot identify the
failing dependency. Confirm both routes accept a new photo and its event
commits before resuming.

```sh
promtool check rules camera.rules.yml
promtool test rules camera.test.yml
```
