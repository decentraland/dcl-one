# Catalyst tasks outside the job list

The running job report answers which named jobs this process owns. It cannot
tell an operator how many futures an upload, a subscriber or a scene started.
Use this inventory alongside the report when reviewing overlap between a
draining replica and its replacement. Paths below start at `services/catalyst`.

## What to change first

1. **Keep optional metrics off the indexing path.** A Shop walk launches
   a bounded write after verifying the endpoint's chain. Check that an
   unavailable table or exhausted pool leaves the walk free to progress.
   Verify that lag recovers on the next successful observation.
2. **Give the profile warmers an explicit owner.** The first warm request
   takes one receiver and launches four tasks for a queue of 1,024 entries.
   Each waiting task holds the state that owns the sender. Dropping the last
   external state reference alone therefore cannot close the channel. This
   creates a bounded set of potentially stranded tasks per initialized state.
   Pass a weak reference, upgrade for each item and cancel on shutdown.
   Stop accepting hints, discard speculative work and join the handles. Test dropping and recreating the state with
   an empty queue and with a render in progress.
3. **Own the three scene telemetry timers together.** Each detached task
   holds a strong reference and loops for the runtime's lifetime. A second
   call to `start` could install another set. Use one start guard, shutdown
   token and deadline scheduler. Keep log and metric exports independently
   bounded so a stalled exporter cannot delay the limiter sweep or final
   flush. Test two starts, one blocked export and a process stop. This
   could remove two timer tasks per enabled supervisor. It removes zero
   named Catalyst jobs.
4. **Verify subscriber counts under churn.** The exporter reads counters
   updated on wallet and stream lifecycle transitions. Compare with a
   quiescent full scan after concurrent opens and drops. Active voice
   membership still needs renewal even on a server without scrapes.
   `social/src/rpc/socket_presence.rs#maintain_voice_presence` renews
   one generation per active replica. Monitor `social_voice_presence_renewal_failures_total`
   and `social_voice_presence_closes_total`.
5. **Make remaining process tasks drainable before combining them.** Count
   starts, completions, cancellations, panics and running tasks by fixed
   role. Record queue age, full-queue drops and shutdown duration. Compare
   two overlapping replicas under the same traffic and verify that local
   listeners still receive updates and durable work completes once.

These are source findings. No production concurrency, CPU, queue depth or
failure rates are inferred. A discarded join handle alone does not establish
a leak. Weak owners, closed receivers, guards and cancellation tokens all
provide independent ways to stop.

## Measured scope and export

The baseline table predates the asynchronous head write in
`chain-index/src/observation.rs`. That change adds one spawn in one
additional file, for 613 sites across 209 files at the time of review.

Run from the repository root with Python 3.11 or later. The command reads the
working tree including local changes and writes JSON to standard output.

```sh
python3 -B tooling/catalyst-background-tasks.py
```

Run the exporter for exact counts at the current revision. The table gives approximate sizes.
The seven categories are mutually exclusive per call. One function can
contribute several calls. One spawn inside a loop may launch many tasks.

| JSON kind | Sites | What matches |
| --- | ---: | --- |
| spawn | ~140 | Direct Tokio, task helper, thread and read-scope launches, including the implementation of wrappers |
| method | ~60 | Receiver calls such as `.spawn`, including registered jobs, join sets, child processes and domain wrappers |
| interval | ~30 | Interval and delayed-start interval constructors |
| sleep | ~150 | Sleeps and absolute deadlines, including one-off retry waits and backpressure |
| join | 13 | JoinSet task completions, including shutdown drains |
| receive | ~160 | Receive, try-receive, watch-change and notification waits, including nonblocking checks |
| blocking | ~70 | Blocking pool calls for CPU or synchronous I/O |

The export contains counts, source file and line, nearest preceding function,
call spelling and kind. The review tables below supply the lifecycle, purpose
and recommendation keyed by file and function. The exporter flags interval
constructors outside those tables and review keys with no remaining match.
An unclassified call needs inspection before inclusion in a job count.

The scan covers the root crate's `src` and immediate child crates' `src`,
including separate binaries. It skips `testing`, `comms-e2e`, fixtures, test
paths and recognized test modules and items. It masks comments and literal
text. It does not expand macros, resolve aliases, types or feature choices,
trace callers through wrappers, or inspect dependencies outside Catalyst.
It can include inactive branches and miss custom runtime APIs, streams using
only `.next()`, timeout-only work or loops with no matching primitive.
Function names are lexical hints, including nested functions. Use the line
for review. The tables cover the reviewed interval constructors and selected
other sites. They are not a runtime trace or a replacement for job registration
and lease reports.

In `comms/src/archipelago/ws/legacy_fence.rs#new`, only legacy sockets
with a control audience allocate a fence timer.

## Recurring work and internal clocks

A row can cover multiple clocks in one function. The owner is the unit that
must stop or hand off the work. A per-process owner cannot safely be replaced
by one fleet leader when it holds local users, queues or sockets.

| Source and function | Owner | Purpose and lifetime | Recommendation |
| --- | --- | --- | --- |
| `scene-supervisor/src/telemetry/mod.rs#start` | process | Log flush, metric flush and limiter sweep run on three timers while telemetry is enabled. | Combine scheduling and add explicit stop as described above. |
| `scene-supervisor/src/supervisor.rs#run` | process | The heartbeat advances inside the supervisor loop until termination or shutdown. | Keep it independent of exporter stalls. |
| `cast-bot/src/main.rs#publish_video` | bot | A detached 500 ms heartbeat recaptures the current frame. The closure holds the source and frame until runtime exit. | Preserve the one-publication guard. Cancel on teardown if a bot ever hosts multiple tracks. |
| `comms/src/cast_presenter/session.rs#expire_when_idle` | connection | An empty scene room arms a five-minute deadline in the session task, which asks LiveKit once a minute for Cast link viewers; they restart it. Checks without an answer hold it for five more minutes. | Preserve intervening visits when notifications coalesce. |
| `comms/src/pulse/flags.rs#start` | process | Fetch IP limiter options at startup and every 60 seconds. Retain last good values and stop on receiver closure. | Share published values only after verifying the same source and fallback rules across Pulse deployments. |
| `comms/src/pulse/bans.rs#spawn` | process | Poll moderation snapshots with ETags every 30 seconds by default while receivers exist. | Keep authenticated inputs and stale-state handling separate from public flags. Preserve local enforcement. |
| `src/pulse_generation.rs#keepalive` | lease | Keep the generation lease alive until loss. | Preserve fencing and the configured cadence during handoff. |
| `comms/src/pulse/server/mod.rs#run_inspected` | process | Server, cluster and membership ticks share the main loop. | Keep three deadlines. Combining them would couple transport latency to membership updates. |
| `comms/src/pulse/cluster/nats.rs#publish_statistics_with` | link | Emit cluster statistics every five seconds for the active feed. | Preserve periodic freshness even with no traffic. |
| `comms/src/pulse/cluster/nats.rs#retry_takeovers` | link | A pending takeover arms a one-second retry. | Keep the retry state across reconnects. |
| `comms/src/pulse/cluster/nats.rs#drain` | link | Discovery ticks share the cluster drain with outbound events. | Keep discovery scoped to the connected feed. |
| `comms/src/gatekeeper/bus/broker.rs#run` | link | A request deadline runs alongside a periodic readiness probe. | Keep the probe independent of caller activity. |
| `comms/src/archipelago/feed.rs#run_legacy_producer` | registered | Only connector candidates run the 500 ms timer that publishes legacy positions. | Retire only after the last consumer migrates. This is inside the feed job. |
| `comms/src/archipelago/feed.rs#run` | registered | Only connector candidates run the feed job that polls readiness, reconciles sessions and drains the outbox. | Use link changes for fast recovery while retaining reconciliation after missed signals. |
| `comms/src/archipelago/ws.rs#handle_socket` | connection | Legacy ownership checks close stale connections. A settled socket reads nothing while the shared read below answers for it. | Keep the socket's own deadline: a late shared read or a complete check that is due makes it ask for itself. |
| `comms/src/archipelago/ws/legacy_fence.rs#start` | registered | Connector candidates read the rows of all settled sockets of the process every two seconds and wake those that changed. | Keep it in each process that holds sockets; it cannot move to a fleet leader. |
| `social/src/rpc/mod.rs#spawn_jobs` | process | Each RPC server maintains local socket state while serving connections. | Measure the cost per active socket and keep lifecycle work independent of metrics scrapes. |
| `worlds/src/scene_state/mod.rs#spawn_jobs` | registered | The scene authority job combines wakes with a one-second recheck. | Retain recovery on lost signals and stop with the local scene host. |
| `multiplayer/src/main.rs#main` | process | The controller reconciles rooms periodically alongside a reconnecting event consumer. Shutdown aborts the consumer and drains lifecycle work. | Keep reconciliation for missed events and idempotent overlap. |
| `src/abgen.rs#work` | registered | The conversion worker ticks while listening for work. | Keep recovery for pending conversions. Do not count its ticker as a second worker. |
| `content/src/sync/status_mirror.rs#spawn_publisher` | sync lease | The leader publishes state, holder and heartbeat together every five seconds, including during bootstrap. | Report liveness independently of frontier progress. |
| `content/src/sync/worker.rs#wait_to_start` | operation | Print reminders until bootstrap, delay expiry or cancellation. | Charge this wait to the blocked job. |
| `db/src/schema_migrate.rs#build_concurrently` | operation | Report progress while an index builds. | Keep scoped to the migration command. |
| `jobs/src/lib.rs#spawn_periodic_at` | framework | Create a timer for a registered periodic body. | Count the registration once, regardless of the framework call. |
| `jobs/src/shared_cache.rs#start` | framework | One observer batches recovery probes by database pool and period. | Add compatible expressions to the batch and preserve local refreshes. |

## Other work that can look like a job

| Source and function | Owner | Purpose and lifetime | Recommendation |
| --- | --- | --- | --- |
| `social/src/profile_images/produce.rs#start_warm_workers` | process | Four workers wait for speculative face image reads after the first warm request. | Break the state and sender retention cycle before tuning concurrency. |
| `src/profile_images.rs#run` | process | The separate image worker command launches a render worker and optional DAO peer refresh. Both receive cancellation, only the worker is joined here. | Join peer refresh on shutdown. Keep render capacity separate from API pods. |
| `social/src/profile_images/worker.rs#run` | process | Poll for due retries and expired claims alongside queue signals. | Keep recovery and bounded claims across replicas. |
| `shop/src/credits/stream.rs#ensure_listening` | process | The first balance stream opens a local listener with reconnect and shutdown handling. It can outlive the last stream. | Consider idle stop only with atomic resubscription and catch-up for missed changes. |
| `comms/src/gatekeeper/bus/broker.rs#connect` | link | A single supervisor takes the receiver and reconnects to NATS. | Track disconnect age locally. Do not lease the socket across replicas. |
| `comms/src/gatekeeper/bus/broker.rs#activate` | subscription | Subscriber tasks forward messages for one active link. | Check task counts return to baseline after repeated reconnects. |
| `comms/src/stats/mod.rs#subscribe` | subscription | One deadline watcher expires incomplete transfers and exits when the owner disappears. | Keep the event deadline independent of scrape frequency. |
| `scene-insights/src/tail.rs#tail` | connection | A follower sends updates to one open tail. | Verify cancellation on disconnect and enforce admission limits. |
| `shared/src/rpc/ws.rs#spawn_with_ordinary_queue` | connection | WebSocket transport work belongs to an individual socket. | Bound queues and close both sides on disconnect. |
| `worlds/src/scene_state/jsruntime/handle.rs#spawn` | scene | A dedicated thread runs scene code. | Preserve isolation and join on teardown. |
| `worlds/src/scene_state/jsruntime/scene_thread.rs#run_scene_thread` | scene | A watchdog monitors script execution. | Keep it independent so blocked scripts can still be interrupted. |
| `content/src/sync/orchestrator.rs#start_steady_state_sync` | peer | Sync starts per-peer work under the orchestrator. | Stop removed peers and drain on lease handoff. |
| `shop/src/credits/metrics.rs#arm` | lease | A cancellation waiter clears gauges after the lease session ends. | Retain session-local cleanup. It does no periodic sampling. |
| `src/serve.rs#serve` | startup | One detached pass removes stale Content upload spools on boot. | Share cleanup logic with Worlds while retaining both roots and age limits. |
| `worlds/src/core/mod.rs#spawn_jobs` | startup | A separate startup pass removes stale Worlds upload spools. | Do not classify a boot sweep as a periodic job. |
| `comms/src/metrics.rs#refresh` | request | Scrapes trigger a bounded budget sample. Cold scrapes wait and warm scrapes return during refresh. | Keep the single in-flight guard and track sample failures. |
| `content/src/sync/status_mirror.rs#refresh` | request | Refresh replica status on demand. | Preserve fallback on leader failure and bounded freshness. |
| `worlds/src/rooms.rs#refresh_avatar_realms` | request | A guarded lookup refreshes cached labels after demand. | Keep the timeout and retry gate. |
| `explore/src/api/satellite_maps.rs#subscribe` | request | Concurrent tile readers share a fill by key until the result is delivered. | Keep caps on keys and waiters. |
| `camera-reel/src/handlers/images.rs#decode_with` | operation | Image processing can leave the async executor for blocking work. | Bound parallel work by memory and CPU. |
| `shared/src/task.rs#spawn_boxed` | framework | The helper starts the future supplied by the caller. | Do not count both the helper and its callers as additional jobs. |

## Recovery, deadlines and retry loops

| Source and function | Owner | Purpose and lifetime | Recommendation |
| --- | --- | --- | --- |
| `storage/src/gc/handoff.rs#streaming_pin` | process | The first active stream starts one renewal loop for local pins. | Preserve renewals during long downloads and test that the loop exits after the last body closes. |
| `worlds/src/scene_state/delegation.rs#renewal_loop` | scene | Renew scoped credentials for a running scene. | Preserve per-scene expiry, cancellation and refresh isolation. |
| `jobs/src/wake.rs#listen` | framework | A shared PostgreSQL listener reconnects and signals local consumers. | Keep one listener per process with catch-up after reconnect. |
| `shop/src/credits/wallet_flags.rs#run_fenced` | registered | The leased listener retries eligible failures in order. Notifications are commands, so collapsing them could drop decisions. | Keep fencing until all producers can replay durable commands. |
| `shop/src/mana/feed_rate.rs#spawn_refresher` | registered | Each serving replica keeps a local exchange rate with adaptive delay. | Share published observations only with a bounded stale-price policy. |
| `chain-index/src/runtime/admission.rs#solo` | operation | A timer bounds each solo admission attempt. | Keep the idle deadline and total cap independent. |
| `shop/src/market/chain_jobs.rs#dispatch` | registered | ShopDriver issues lease requests and dispatches independent chain attempts. | Preserve per-projection failure isolation. |
| `chain-index/src/runtime/supervisor.rs#run` | registered | The network supervisor schedules due slots, processes lease loss and drains its JoinSet before releasing leases. | Count the loop separately from its in-flight lease operations and attempts. |
| `land-authz/src/indexer.rs#run_job_pass` | operation | A pass records an observed chain head alongside publication within a deadline. | Keep cancellation and the pass budget. This has no independent schedule. |
| `explore/src/api/map/mod.rs#watch` | registered | Refresh the published map on changes to watched inputs. | Preserve revision checks even with producer hints. |
| `explore/src/api/world_manifest/native.rs#watch` | registered | Watch manifest publication with adaptive delay. | Preserve independent readiness and retry deadlines. |
| `explore/src/imposters/bake.rs#worker` | registered | File-backed baking checks for queued work. | Count one configured backend and bound subprocess concurrency. |
| `explore/src/imposters/bake_rows.rs#worker` | registered | The alternative database queue checks for due work. | Keep claim recovery even if enqueuing wakes the worker. |
| `content/src/sync/worker.rs#spawn_dao_refresh` | registered | Re-read sync peer membership on the DAO refresh cadence. | Keep peer removal and cancellation local to the owning process. |
| `social/src/rpc/topology.rs#run_notifications` | registered | Listen for topology changes and retry on disconnection. | Retain per-process topology repair for local subscriptions. |
| `shop/src/market/search.rs#refresh_in_background` | request | Demand starts background creator directory refresh. | Bound concurrent fills and measure duplicate work across replicas. |

## Replica verification

For each candidate, first identify the state that must survive a restart.
For database-backed work, stop the owner after claim and before commit,
then retry on a second process. Verify row ownership, stale-write rejection
and one durable outcome. For ephemeral work, disconnect a client or drop
the owner, wait through its deadline and assert zero outstanding handles.
For recovery, drop a notification, pause the source and reconnect. Check
that replay restores state within the original freshness bound. Keep the
old lease name through mixed-version rollouts.

See [worker services](worker-services.md) for separate process ownership and
[database responsibilities](../../../DATABASE.md) for persisted work.
