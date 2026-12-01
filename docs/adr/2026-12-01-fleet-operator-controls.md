# Fleet operator controls and observations

- Status: Accepted
- Date: 2026-12-01

## Decision

Content owns typed PostgreSQL singleton rows for sync intent, snapshot rebuild
generations and the deployment-cache epoch. Operator mutations and their audit
records commit in one transaction. Starting a process or repeating migration
does not reset these rows. Missing or unavailable authority refuses new requests
and new controlled work.

Any API replica can persist pause, resume, force or snapshot rebuild intent,
including one without a local worker. Responses acknowledge queued intent and
identify local observations separately; they do not claim that a worker has
already applied it. Sync and snapshot controls retain their exemption from the
operator data-write switch. Cache flush remains gated by that switch.

Sync reads current intent before admitting each new pointer-changes fetch and
snapshot pass. A successful read authorizes that work; previously admitted work
may finish, including the remaining queued downloads of an admitted snapshot
pass. Pause and force survive leader changes. Force resumes sync and wakes
its backoff through revision polling; it does not request a separate full rebuild.
Waiting controls poll at one-second intervals, with bounded SQL reads and
cancellation. No notification connection is required for this authority path.

Snapshot requests increment a generation. A successful pass acknowledges only
the generation it captured, through the current lease connection when leased.
Failure, cancellation or lease loss leaves the request pending; a request arriving
during a pass remains pending for a later pass. The existing generator tick and
readiness gate determine when work starts.

Content response-cache keys include a freshly read SQL epoch. A flush commits a
new epoch, so subsequent reads on every process use new keys. A read already in
flight may finish under its old epoch but cannot populate the new epoch's keys.
Existing cache size and lifetime bounds remain in force.

The root operator plane publishes one bounded job snapshot per process
incarnation every five seconds, including API-only processes. API and HTML read
these shared observations and show process identity, sample time and staleness.
Job state is separate from lease evidence: sampled backend identity and exact
advisory-lock keys are compared with PostgreSQL's current lock view. A recent
heartbeat does not grant ownership, and a matching lock is only a point-in-time
observation. Missing visibility is reported as unknown or unavailable.

Worlds records the latest partial-upload cleanup attempt, its outcome and the
last successful completion separately. Database time and the runner's recorded
interval determine retry estimates across replicas. Older attempts cannot
replace newer attempt status; failed or deferred work does not advance success.
`Retry-After` remains an estimate, including after manual cleanup or failover.

## Consequences

The changes use existing PostgreSQL pools, workers and leases. There is no new
service, scheduler, transport or pool. Jobs observations become eligible for
pruning after 24 hours; each publication deletes at most 128 eligible rows, so
older rows may remain while publishers are stopped or catching up. Responses
and individual snapshots have explicit limits and report truncation. Samples
become stale after 30 seconds. These
intervals are configured behavior, not measured availability guarantees.

Authorization reads add database work to peer-fetch and content-response paths.
Production latency, throughput and database load require measurement. New
tables are installed by the additive schema pass. Older binaries continue to
use local controls, so drain them before relying on shared behavior. A previous
process's unpersisted intent cannot be recovered automatically.
