# Retire five scheduled catalogue imports

## Decision

Catalyst stops scheduling `places-mirror`, `worlds-mirror`, `events-mirror`,
`communities-mirror` and `worlds-content-mirror`. They periodically copied
external data into local catalogues or storage. A new node can start with
empty catalogues. Existing records and import checkpoints stay in place,
but upstream edits and deletions no longer propagate through these jobs.

Local place derivation, event recurrence, community federation and the
Worlds index watcher keep running. A request for a missing world can still
fetch verified content when read-through and a source are configured.
This does not refresh the Worlds directory. Manual imports remain explicit.
A completed Worlds listing still controls the visibility of imported scenes.
A first pass interrupted before completion does not become a live catalogue.
Review incomplete imports before draining old workers. Finish or reconcile
them before relying on their listings.

Historical posters can still load on request from `EVENTS_POSTER_UPSTREAM_URL`.
The default is empty in every posture. Only an explicit URL enables this fallback.

## Read the sync leader's status on demand

Remove the per-process `sync-status-mirror` timer. The leader keeps publishing
its state and heartbeat every five seconds. A follower reads the state,
holder, frontier and heartbeat together when a consumer needs them. Health,
metrics, API reads, deploy checks and background consumers use the same
five-second cache. An idle replica makes no status queries.

The first request waits for a bounded lookup. Once cached, a reader starts
one background refresh after expiry and concurrent callers use the last
observation without waiting. A change of
authority invalidates the cache and discards any earlier query in flight.
A missing or invalid state returns the replica to bootstrapping. A query
error or a 500 ms timeout retains the last observation for another five
seconds without extending the heartbeat. The status endpoint still marks
an old heartbeat down. The published format is unchanged, so old and new
replicas can run together.

## Rollout

The old switches cannot register the five jobs on a new binary. Clear them
on older instances or drain those instances to stop all scheduled imports.
Rolling back to a binary with the switches enabled resumes the imports.

Stopping imports leaves historical event ownership unchanged. If ownership
should transfer, stop old event importers first, then enable
`EVENTS_MIRROR_ADOPT` on one fleet worker with `EVENTS_MIRROR_UPSTREAM`
off. The one-time task uses the old job lease when configured and checks the
durable adoption marker. A busy lease delays adoption while the API starts. The transaction records
the transfer once. Clear the opt-in after success. Rolling back the binary
does not undo the transfer.
