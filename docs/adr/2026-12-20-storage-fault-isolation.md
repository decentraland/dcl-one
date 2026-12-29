# Isolate shared blob storage failures during rolling deployments

**Accepted on 2026-12-20.** This extends the [storage readiness decision](2026-12-18-storage-readiness.md)
for Catalyst fleets using active gateway readiness.

## Context

Two API replicas and a replacement can all wait on the same filesystem.
During a disk-backed rolling deployment, every process missed the storage
deadline. The gateway withdrew all three. A Places query returned 503 even
though PostgreSQL could serve it. A longer deadline alone leaves a shared
outage capable of taking down the same routes.

The PoC mounts separate S3 Files directories for content, item files
and report evidence over NFS. Separate mount paths can share the same
failure. The local incident demonstrates the effect of a missed deadline.
It gives no estimate of latency or failure rates on S3 Files.

We want to keep serving requests that can complete without the blob
trees. A pod that cannot publish or safely collect files must never qualify
as a healthy replacement. A worker can also reach the filesystem without
passing through the gateway.

## Decision

Keep full readiness strict. Give the active gateway a separate, explicit
signal for the few routes we know can run without blob storage.

| Condition | Gateway behavior | Write and collection behavior |
| --- | --- | --- |
| At least one fully ready API | Use the fully ready APIs for ordinary traffic. | Each operation still checks storage locally. |
| All full APIs withdrawn for storage | Keep selected requests on previously ready peers that explicitly permit them. Return 503 for other ordinary API routes. | Refuse new mutations and stop destructive work on a failed check. |
| Starting, draining, another required check failing, or no positive signal | No fallback through that peer. | Storage protection remains in force. |
| Storage restored | Admit full traffic after two consecutive full samples. Resume rollout when all its checks pass. | A fresh pass permits new work. A revoked delete batch stays revoked. |

### Admission

A guarded process periodically lists each configured blob root, creates a
unique file, writes and syncs a byte, then unlinks the file. This covers
content, item files and optional report evidence. Use one worker across
all three trees. Start immediately and resample after two seconds plus up
to 499 ms of jitter. Keep a timed-out worker in its slot until it exits.
A late success cannot restore health.

The whole check has one deadline, set by `STORAGE_PROBE_TIMEOUT_MS`
(100–10000 ms, default 1000). The HTTP checks read the last verdict in
memory. A pass expires after 2.5 seconds plus the deadline at the latest.
An explicit failure or timeout invalidates it immediately.

- `/health/storage` reports storage health. `/health/live` stays independent.
- `/health/ready` returns 503 on storage failure. Only a process that has
  already passed full API readiness and still passes the listener and
  other required checks can include `X-Catalyst-Core-Ready: 1` on that
  response. A timeout, an ordinary 503 or an old server cannot grant it.
- `/health/rollout` and `/_gateway/rollout` require full health. Keep the
  ordinary Kubernetes Service strict. Discover individual pods through
  the headless Service, including unready addresses. An already running
  gateway stays reachable through its own process health check.
- In dev and the PoC, Kubernetes takes two consecutive readiness failures
  or successes, three seconds apart, to change pod readiness. This lets
  one missed sample pass without resetting the 45-second availability
  window. A direct Service client can reach a failing pod for one extra
  interval. The gateway still withdraws a peer on the first explicit
  refusal. Startup, write and collection checks have no such grace period.
- The gateway fallback covers selected Places queries, content status and
  deployment listings, auth requests, auth Socket.IO, the LiveKit webhook,
  server scene adapters and the scene room listing. Match the method
  and normalized path at dispatch, including after buffering a request.
  New routes default to full readiness. Check their storage dependencies
  and add routing tests before extending the list.
- `/_gateway/ready` returns 200 while the gateway has a full or a fallback
  peer. Removing every gateway from a load balancer during a shared storage
  outage would also stop the routes this decision keeps. A gateway that
  alone cannot reach any process has neither and returns 503.
- WebSocket upgrades on `/ws` still require the connector lease and broker.
  A client may have to reconnect when that owner is replaced. Cast stays
  on its designated process.

### Callers of the ordinary Service

The fallback exists only at an active gateway. The ordinary Service has no
ready pod while every API fails storage, so its callers lose routes that need
no storage too. The LiveKit webhook and the multiplayer controller's room
and adapter calls use only PostgreSQL, LiveKit and the broker. A deployment can point them
at the gateway's `/comms-gatekeeper` paths. Do that with at least two
gateways, or each gateway replacement interrupts them.

We accept the outage for the other callers:

- Community chat tokens. `/internal/message-router` stays off the public
  gateway, and the router retries.
- Sites server rendering. It mixes routes with and without storage. Through
  the gateway, all visitors would share the rate limit of one Sites address.
- Scene insights access checks, which read content, Worlds and Lambdas routes
  outside the fallback list.
- Scene storage for hosted scenes. Its gateway has no active readiness.

### Mutation safety

Writers, jobs and collectors share the underlying check. They can reuse a
result for at most 250 ms from completion. Check existing file reuse as
well as new writes. Recheck before publishing staged bytes. Propagate file
errors and, on guarded Unix stores, directory sync errors. A failed
confirmation may leave bytes behind. Preserve quota accounting, abort the
referencing write and verify the outcome before retrying.

Probe before each exclusive garbage collection hold. Under the PostgreSQL
lock, retain the reference and age checks. Validate the batch before each
delete or eviction. A failed probe revokes outstanding grants even across
recovery. Expiration of an HTTP readiness sample leaves an admitted
batch valid unless a probe failed or exceeded its deadline. This also
works for command-line collectors that have no background monitor.

For a file-specific I/O error, keep the key and count a failure. A guarded
collector ends that hold and probes again outside the lock before continuing.
Staged cleanup returns the failed key and any unsettled tail to the caller
for a new admission. A failed mount check stops collection. An operation
already inside the kernel may still finish. No health check makes filesystem and database changes atomic.

### File downloads at the gateway

The gateway serves handed-over files from its own mount, which can hang while
every API stays healthy. Nginx opens and reads files on its event loop. As many
stuck downloads as it has workers would then stop every route, including the
gateway's health check.

An active gateway therefore reads files in a second nginx behind a private
socket, with a deadline and a limit on downloads in flight. A hung mount
fails only file downloads. The API still authorizes, pins and describes every
file, and answers ranges itself. The extra copy costs gateway CPU.

- `aio threads` moves reads off the event loop but still opens files on it.
- Streaming every file through the API removes the gateway's mount. It also
  sends all file traffic through the API processes and needs a renewed
  pin for each large transfer.

A hung mount at one gateway leaves its downloads failing until the mount
recovers. The gateway stays ready, because its other routes work.

## Operations and trade-offs

Treating a failed probe as a full readiness pass would let Kubernetes
replace a working replica with one that cannot accept uploads. Retrying a
failed write at the gateway risks repeating a committed operation.
Keeping separate admission signals lets the gateway preserve useful
traffic while clients retain control over retries. The cost is a short
list of routes that must be reviewed whenever their dependencies change.

Use identical settings and the same storage topology on every replica
behind one load balancer. Monitor `storage_available`, probe outcomes
and per-tree duration. Tune the deadline using measurements during a surge.
A three-second deadline in dev and the PoC is a starting point.
A longer deadline also increases the time a writer may wait. An unfinished
tree check has no duration observation until the call returns.

Deploy the gateway and API in either order. Older components continue to
enforce full readiness. Fallback requires both new components. Rolling
either one back can restore fleet-wide 503 responses during a storage
outage. Leave the storage guard enabled. Repair the mount and wait for
both replicas and the gateway rollout check to recover.

This design cannot prove mount identity, repair divergent replicas or
guarantee uninterrupted requests while a gateway reloads. It does not
cover a simultaneous database or broker outage. Test a missing tree at
startup, a stalled probe, loss of write access on every peer, recovery
without restarting and a rolling replacement. Repeat the deployment test
on the target multi-node filesystem before relying on its latency.

See the [gateway contract](../../infra/gateway/README.md#rolling-pods-with-a-headless-service)
and [storage operations](../../services/catalyst/docs/storage.md#runtime-availability-checks).
