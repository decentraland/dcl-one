# Pulse to Rust migration guide

Preserve Pulse's conceptual structure while expressing ownership, concurrency and resource lifetime in Rust: a developer who knows `HandshakeHandler`, `PeerSnapshotPublisher`, `PeerSimulation` or `ClusterTracker` finds each Rust responsibility by name, along the same data flow.

Evolve the `catalyst-comms` crate's `pulse` module in place. Pulse keeps running as `catalyst pulse`, a separate process without the gatekeeper's responsibilities. The worker decomposition below is proposed migration work, not the current runtime or an implementation or deployment verdict.

Start with the [responsibility map](#functional-responsibility-map), [threading](#threading-and-scheduling), [shared state](#shared-state-and-rust-ownership), [accepted differences](#accepted-differences-that-a-mechanical-port-must-respect) and [migration sequence](#migration-sequence-and-evidence).

## Sources and scope

The source baseline is [decentraland/Pulse at `91e44f89dd5a857e4ebe08259bec5fc808ae797b`](https://github.com/decentraland/Pulse/tree/91e44f89dd5a857e4ebe08259bec5fc808ae797b); the gatekeeper reference is [decentraland/comms-gatekeeper at `edcaebbd9ff9cfa95d9a88d9b2cb76043eae9786`](https://github.com/decentraland/comms-gatekeeper/tree/edcaebbd9ff9cfa95d9a88d9b2cb76043eae9786). Client release pins, private fixtures and runtime acceptance evidence come from the task's current records; re-verify destination paths at the target revision. A source inspection is not runtime acceptance.

Keep three categories distinct:

- Upstream behavior (the pinned C# source): preserve it unless an accepted dcl-one decision differs.
- Existing Rust behavior: reuse it after checking the source contract; existing code does not prove parity.
- Proposed migration structure (below): reviewable steps; record architectural choices through the repository's design process before changing runtime ownership.

The primary source explanations are the [architecture guide][up-architecture], [interest consistency contract][up-interest], [clustering contract][up-clustering] and [assignment recovery contract][up-recovery]; check their claims against the linked code.

The pinned Pulse implements scene listeners and retained room takeover recovery; its HTTP service exposes `/health`, `/about` and `/metrics`, not `/realms`, parcel presence or `/comms` aliases. Proposed presence feeds and client-heartbeat retirement need their own approved contracts and consumer evidence; recheck actual consumer versions before rollout.

In scope: avatar synchronization, both transports, authentication and defenses, scene listeners, interest management, snapshots, clustering, feed/recovery integration, configuration, observability and verification. Scene simulation, LiveKit token issuance, room moderation and the connector's WebSocket delivery stay separate.

## Start here if you know the C# code

The Rust implementation is [`comms/src/pulse`](../../comms/src/pulse/mod.rs); [`PulseServer`](../../comms/src/pulse/server/mod.rs) combines several responsibilities. Reading order:

1. [`env.rs`](../../comms/src/pulse/env.rs) assembles the service (`Program.cs`).
2. [`server/mod.rs`](../../comms/src/pulse/server/mod.rs) owns lifecycle and dispatch (C# `PeersManager` and named handlers).
3. [`snapshot.rs`](../../comms/src/pulse/snapshot.rs) holds `PeerSnapshotPublisher` and the boards; [`interest.rs`](../../comms/src/pulse/interest.rs) and [`simulation/mod.rs`](../../comms/src/pulse/simulation/mod.rs) select interest and deliver to observers.
4. [`cluster/mod.rs`](../../comms/src/pulse/cluster/mod.rs), [`feed.rs`](../../comms/src/pulse/cluster/feed.rs) and [`nats.rs`](../../comms/src/pulse/cluster/nats.rs) derive clusters and hand off the feed.
5. [`transport`](../../comms/src/pulse/transport/mod.rs) owns transports; shared protobuf types live in [`comms::protocol::pulse`](../../comms/src/protocol/pulse/mod.rs).

Naming is mechanical: `PublishFromPlayerState` becomes `publish_from_player_state`; the type stays `PeerSnapshotPublisher`. An interface that still earns an abstraction becomes a trait without the `I` prefix; a stateful class becomes a `struct` plus `impl`; a stateless helper can be a function in its module.

Each module's `//!` documentation carries a short source-equivalence sentence, such as “Validates and publishes movement input; corresponds to Pulse's PlayerStateInputHandler.” Migration rationale belongs here; a runtime invariant belongs beside the code that enforces it.

## Functional responsibility map

C# paths are rooted at `src/DCLPulse/` and Rust paths at `comms/src/pulse/` unless qualified. Locations are navigation aids, not a claim of equivalent behavior.

| C# responsibility | Existing Rust location | Migration rule |
| --- | --- | --- |
| `Program.cs`, option binding, hosted-service lifetime | `env.rs`, `server/mod.rs` | Compose in `env`; the server becomes a supervisor as workers move out. |
| `Transport/ENetHostedService`, `DCLPulse.Transport` | `transport/host.rs`, `packet.rs`, `peer.rs` | One host owner; same channel semantics, service/flush order and disconnect reasons. |
| `WebTransportHostedService`, stream/datagram framing | `transport/webtransport/{host,quic,framing,config}.rs` | Second adapter into the same pipeline; same stream framing, datagram sequence rejection and size/TLS rules. |
| `MessagePipe`, `MessagePipeTransport`, `ITransport` | transport events plus dispatch/send paths in `server/mod.rs` and `transport/multi.rs` | A named seam: ordered incoming events, owner-routed sends/disconnects. C# `ITransport` only requests disconnect; build no transport framework for it. |
| `PeerIndexAllocator`, `PeerIndex`, `WorkerShard` | IDs and transport ranges in `server/mod.rs`, `transport/multi.rs` | Explicit slot allocation, transport routing and worker selection; a transport-local ID is not a global slot. |
| `PeersManager`, `PeerStateFactory`, `PeerState` | `server/mod.rs`, `simulation::PeerState` | Fixed workers own peer state and observer views; named connection-state transitions. |
| `DCLAuth`, `HandshakeHandlerBase`, `HandshakeHandler` | `handshake.rs`, `server/mod.rs`, shared `dcl-auth` | Shared auth primitives; verification apart from admission, duplicate-wallet handling and initial-state publication. |
| `SceneListenerHandshakeHandler`, `SceneListenerUpdateHandler`, listener state/cell mapper | listener paths in `server/mod.rs`, `interest.rs`, `simulation/mod.rs` | A distinct peer role ([scene listeners](#scene-listeners)). |
| `PlayerStateInputHandler`, `TeleportHandler` | `server/mod.rs` dispatch and publication helpers | Named handlers; same validation, rate-limit order and publication effects. |
| `EmoteStartHandler`, `EmoteStopHandler`, `EmoteCompleter` | `server/mod.rs`, `simulation/mod.rs` | Acceptance apart from timed completion; only the subject owner publishes completion and allocates its sequence. |
| `ProfileAnnouncementHandler`, `ResyncRequestHandler` | `server/mod.rs`, `simulation/mod.rs`, `snapshot.rs` | Recognizable handlers; resync resolves the same accepted target as delivery. |
| `PeerSnapshotPublisher` | `snapshot::PeerSnapshotPublisher`, called from `server/mod.rs` | Keep; adapt its board/grid borrows to worker-owned publication without duplicating snapshot construction. |
| `SnapshotBoard`, `IdentityBoard`, `ProfileBoard` | `snapshot.rs` | Three visible responsibilities and lifetimes; change synchronization before cross-thread sharing. |
| `RealmSpatialGrids`, `SpatialGrid`, `ParcelEncoder` | `realm_grids.rs`, `interest.rs`, `quantize.rs` | Same realm partitioning, cell membership and parcel coordinates; candidates do not prove visibility. |
| `IAreaOfInterest`, `IInterestCollector`, `InterestSnapshotReader` | `interest.rs`, simulation target reads | Deduplicate once, then resolve the exact accepted target ([board contract](#snapshot-publication)). |
| `PeerSimulation`, `PeerToPeerView`, `PeerViewDiff` | `simulation/mod.rs` | Same named phases, event collapse, tier pacing and resync ([flow](#input-to-observer-output)). |
| Transport admission, IP/corrupt-packet limits | `hardening.rs`, `ip_limiter.rs`, transport/server admission paths | Same trust boundary on both transports; release reservations exactly once. |
| Field/rate/replay validation, bans and polling | `hardening.rs`, `handshake.rs`, `bans.rs` | Named policies; immutable snapshots for readers, owner commands for active-peer eviction. |
| `ClusterTracker`, `ClusterBoard`, `ClusterSession` | `cluster/mod.rs`, `cluster/feed.rs` | Same [`run_pass`, sticky IDs and debounce](#clusters-and-assignments); CPU work off peer workers and the async executor. |
| `NatsPublisher`, `IClusterFeedPublisher` | `cluster/nats.rs`, `cluster/feed.rs`, `comms::protocol::bus` | Fast local feed handoff; the accepted dcl-one bus contract. |
| `RoomRecoveryLedger`, `RoomRecoveryInbox` | `cluster/feed.rs`: `CurrentAssignments`, `RecoveryRecord`; `cluster/nats.rs`: completion subscription | Pulse keeps unfinished takeovers and token floors until exact gatekeeper completion over dcl-one's internal change/lookup/completion subjects; lossy hints are never the recovery authority. |
| Recovery consumer in `comms-gatekeeper` | `comms::gatekeeper::admission::cluster::{subscriber, safety, fence}`; existing `gatekeeper::removal` | Gatekeeper owns shared PostgreSQL wallet fences, immutable RPC attempts, logical takeover receipts, LiveKit removal, exact completion and token signing ([recovery](#clusters-and-assignments)), approved destination extensions. Pulse must not import these modules or persist assignment state. |
| Feature flag provider/poller and configuration precedence | `flags.rs`, `env.rs`, `ip_limiter.rs` | Keep, with the four-setting remote override boundary. |
| `HttpService`, metrics collectors/formatter, console dashboard | `metrics.rs`, process metrics serving in `env.rs` | Loopback exporter and `pulse_*` series, no health/about/bearer surface; console/developer tooling counted separately. |
| `Protocol/Generated`, bitwise plugin | `comms::protocol::pulse`, `quantize.rs`, `messages.rs` | Generated wire types apart from domain snapshots; quantization and field presence proven by fixtures. |
| `DCLPulseTests`, test client, benchmarks and room recovery harness | module tests plus `services/catalyst/tests/pulse_*.rs` | Port behavioral cases, keep an external client/broker path, measure equivalent workloads; a familiar-named unit test is not evidence. |

Rust batching, dormant application-relay support and connector control-position paths are destination extensions, not translations of an upstream C# module.

## Abstractions and layering

A layer is a responsibility and dependency direction inside the crate, not a Cargo package ([layout ADR](../../../../docs/adr/2026-10-19-organizing-library-services-folders.md), [module ownership guide](comms-crate.md)). Existing modules break this target: simulation reads feature constants from `server`, batching reads WebTransport configuration, `cluster` implements a `PulseServer` method. Move shared constants/data and composition glue to their owner during extraction.

| Layer | Owns | May use | Must not own |
| --- | --- | --- | --- |
| Wire and adapters | Generated schemas, framing, socket/session handles, transport IDs | Shared protocol, metrics, admission policies, event/sender handles | Peer simulation, cluster policy, LiveKit credentials |
| Peer lifecycle and handlers | Authentication transition, per-peer ordering, validation and state mutation | Auth, policies, owner-local peer state, snapshot publisher | Direct mutation of another worker's peer |
| State and interest | Snapshot history, identity registration, profiles, realm grids and eligibility | Value types, clock and bounded storage primitives | Network I/O or token issuance |
| Simulation | Observer views, history scans, reliable events and deltas | Interest results, board read APIs, outgoing sender | Owning sockets, choosing cluster membership |
| Cluster and integrations | Cluster derivation, assignments, feed publication and operational readers | Published boards, protocol bus, clock, feed seam | Writing worker state or reading gatekeeper internals |
| Composition | Configuration, construction, task/thread supervision and shutdown | All of the above | Per-message business rules |

Data flows ENet/WebTransport adapters → `MessagePipe` → `PeersManager` router → worker handlers → `PeerSnapshotPublisher` → snapshot, identity, profile and realm boards. The boards feed `AreaOfInterest`, both feed `PeerSimulation` on the observer worker, which fills both adapters' outgoing queues, and the boards feed `ClusterTracker` → `ClusterFeedPublisher` → NATS. Data flow does not authorize reverse imports: define channel message types at the shared messaging boundary, so transport and worker modules never depend on each other's implementations.

Suggested final navigation within `pulse/`:

```text
env.rs                         composition and configuration
server/                        supervisor and existing relay integration
transport/                     existing ENet and WebTransport adapters
messaging/                     message_pipe and named message handlers
peers/                         peers_manager, worker_shard, peer_index, lifecycle
snapshot/                      boards and peer_snapshot_publisher
interest.rs, realm_grids.rs     existing spatial responsibilities
simulation/                    peer_simulation, observer views and diffs
cluster/                       tracker, board, feed and NATS integration
hardening.rs, ip_limiter.rs     policies and shared admission accounting
handshake.rs, bans.rs, flags.rs auth primitives and background configuration
metrics.rs, quantize.rs         existing operational and encoding primitives
```

Introduce it gradually, not in one commit: extract named functions/types into existing modules first, and create a folder once it has cohesive files. A folder/layout change requires the repository ADR and ownership updates. Add no forwarding module to imitate a C# namespace. Do not move shared protobuf/auth types back into Pulse.

Keep only abstractions with a concrete reason:

- `AreaOfInterest`: a trait for the spatial and deterministic test/null implementations.
- `ClusterFeedPublisher`: separates derivation from broker I/O; its handoff never blocks on the broker.
- A clock seam for deterministic expiry, rate-limit and tick tests; separate monotonic elapsed time from UTC/epoch timestamps.
- A transport command sender hides socket ownership: workers send commands and never borrow the host.
- A closed protobuf `oneof` dispatches through `match` to named handlers, with no dictionary of boxed handler objects unless runtime replacement is needed.
- A concrete `PeerSnapshotPublisher` takes a dependency bundle or direct references. Avoid a trait per helper, per-field closures, service locators and single-implementation generic parameters.

## Threading and scheduling

### What the source does

[`PeersManager`][up-peers] has one async router and fixed dedicated worker threads, routing by `PeerIndex.Value % workerCount`. Each worker owns its peer dictionary and `PeerSimulation` with observer views: it drains its FIFO events, completes expired emotes, runs a due tick, then waits for work or the next tick deadline.

[`MessagePipe`][up-pipe] queues lifecycle and parsed data together. Each transport writes a peer's connect event before its first data event, and the router keeps that order into one worker queue. Outgoing data and disconnect commands share the owning transport's FIFO, so rejection/control output precedes disconnect. `OnDataReceived` parses protobuf synchronously on the transport loop; despite the class summary, there is no parser task.

ENet and the C# WebTransport adapter have dedicated loops (WebTransport's Rust library does the async QUIC work). [`ClusterTracker`][up-tracker] runs a dedicated pass. NATS, HTTP and configuration polling do async I/O outside the workers.

### What the destination currently does

Rust `PulseServer` holds the peer map, boards, grid and simulation as plain mutable fields. One cooperative loop takes input from the async ENet service (`Host::service` waits for socket readiness or a poll timer), the WebTransport adapter thread (a QUIC runtime and session tasks), ban and flag tasks and relay authority jobs, and runs `PeerSimulation::simulate_tick` over the observers serially plus the cluster pass, which relies on this same owner. A separate task drains the NATS outbox. None of this shards peer processing. Measure the deployed loop at the intended workload ([#1554](https://github.com/decentraland/dcl-one/issues/1554)) before the worker stages.

The boards are safe only because access is serialized. Wrapping calls in `tokio::spawn` migrates nothing; the owner model and publication APIs change first.

### Target execution model

| Activity | Rust execution context | Owned state and communication |
| --- | --- | --- |
| ENet service and flush | Owner task for the current async adapter; dedicated `std::thread` only for a blocking host | Sole host owner, apart from peer CPU work; emits owned events, drains its outgoing FIFO. |
| QUIC/WebTransport I/O | Existing adapter thread and supervised Tokio session tasks | Sessions/streams stay with the adapter, which serializes each peer's lifecycle/data ingress before the router. |
| `PeersManager` router | One task or thread, chosen with the channel bridge | Sole dispatcher to worker queues; no peer business state. |
| `PeerWorker[i]` | One named dedicated `std::thread` per fixed shard | Plain structs/maps without locks: `PeerState`, throttle state, resync requests, `PeerSimulation`, observer views, reused scratch buffers; all writes for its slots. |
| `ClusterTracker` | One dedicated thread with a pass deadline | Cluster inheritance/debounce state in local collections; publishes immutable passes; reads boards, never worker maps. |
| NATS, bans, flags, operational HTTP, relay authority I/O | Tokio tasks | I/O state and immutable read projections; peer mutations return through the router. |
| Process supervisor | Async root plus retained thread handles | Startup readiness, cancellation, failure reporting and joins. |

Fix the worker count at startup: `maximum > 0 ? min(maximum, available parallelism) : available parallelism`; the source's default maximum, zero, means all CPUs. Fall back to a positive count when the CPU query fails. Never resize shards while peers are live. `available_parallelism()` may differ from .NET container quota behavior; record and test the effective count where deployed.

The essential symmetry is dedicated peer workers, independent transport ownership and independent cluster CPU work. A non-blocking async ENet owner is the Rust equivalent of the C# polling thread, never a place for simulation. Permanent CPU/blocking loops run on dedicated threads, I/O on async tasks: per Tokio's [`spawn_blocking` documentation](https://docs.rs/tokio/latest/tokio/task/fn.spawn_blocking.html), long-lived work belongs on threads and a started blocking task cannot be aborted.

Scheduling rules:

1. Serialize each peer's lifecycle, gameplay and owner-directed commands; a parser moved out of the adapter keeps connect-before-data and packet order.
2. The worker is the writer: async auth/authority results, bans and cross-worker replacement requests carry a connection/registration fence back to the owner. A resumed async operation must not mutate a replaced connection.
3. No tick catch-up burst: a due pass increments the tick counter once; the next deadline is the sampled `now + BaseTickMs`. Do not use Tokio interval's default catch-up or add skipped logical ticks. Simulation ticks are not elapsed time.
4. A handler or simulation pass must not `.await` while holding a peer borrow or board guard; do I/O separately and apply a typed outcome later.
5. Keep the source worker iteration: draining all available events lets continuous load delay ticks, and a drain budget is a deliberate overload-policy change.
6. Wakeups cannot be lost: prefer a channel receive with a timeout to the next deadline; a condition variable checks the queue/shutdown predicate in a loop. Do not hand-translate the reset/set event sequence without a race test.
7. An I/O task reports its own typed per-item result, with request association, for the owner to apply; never reconstruct success by comparing two collections afterwards.

### Queue policy

C# ingress, worker and transport queues are unbounded; the NATS assignment outbox is bounded and coalesces by wallet.

Start with the same ordering and delivery, recording queue depth, bytes, age and tick lag. Before production acceptance, specify every queue's capacity and overload action. A bounded replacement is a behavior change: it can block a transport loop, drop an event or alter disconnect timing.

Never silently drop connect/disconnect, authentication results, teleports, emote events or reliable control output. Never discard an old movement item without proving that snapshot sequences, discrete-event ordering and resync still work. A capacity refusal/disconnection defines its reason, metric and reservation cleanup. Reliable sends and disconnect share one ordering domain so disconnect cannot overtake the final response; a separate high-priority lifecycle queue is not automatically equivalent.

## Shared state and Rust ownership

Use `&mut` ownership for a worker's local state and a narrow shared publication API for readers. `Arc<T>` shares ownership; it does not make arbitrary mutation safe. A whole-service `Arc<Mutex<PulseServer>>` would serialize the work again and hide the ownership.

Worker-local state is in the [execution model](#target-execution-model). Shared state:

| State | Writer | Readers | Rust implementation direction |
| --- | --- | --- | --- |
| Snapshot history and active bit | Subject's worker | All workers and tracker | Per-slot publication boundary: safe ring, owned/copyable reads. |
| Identity registration and wallet binding | Registration/cleanup coordinated across owners | Interest, simulation, tracker, lookup | One immutable wallet/session/generation record; wallet index under atomic checked operations or a short lock. |
| Profile version | Subject's worker | Observer workers | Small synchronized value with the registration's lifetime. |
| Realm cell membership | Subject owners through grid API | Interest and tracker | Short mutation critical sections, immutable retained cell views; validate candidates against snapshots. |
| Completed cluster pass and configuration | Tracker/poller | Feed, operational APIs and workers | Immutable `Arc` snapshot behind an existing lock; atomic pointer publication only if measurements require it. |
| Admission allocation/accounting | Transport/lifecycle coordination | Both adapters and owner cleanup | One authority with idempotent reservations/releases; never separate pools claiming one slot. |

### Snapshot publication

Do not translate the C# seqlock into `UnsafeCell<PeerSnapshot>` plus volatile reads and a version counter: concurrent non-atomic payload access is a data race in Rust even if the reader retries on a changed version ([`UnsafeCell` and atomics do not exempt code from Rust's data-race rules](https://doc.rust-lang.org/nomicon/races.html)).

Start with a safe per-slot `RwLock` around the preallocated ring. Copy/clone the snapshot under a short guard, released before network work or iteration over other subjects. Never hold several slot locks while changing a peer. Share cheap immutable realm/emote identifier strings instead of allocating per read. Keep one writer per slot although the lock permits more.

The lock changes contention, not the observable contract: benchmark dense fan-out and a popular subject before release, and do not call it lock-free. If it misses the agreed budget, swap in a reviewed publication mechanism behind the same API and tests. [`ArcSwap`](https://docs.rs/arc-swap/latest/arc_swap/) suits read-mostly configuration or cluster passes and is not a required dependency; a new snapshot/ring per movement publication is no free hot-path optimization.

Preserve the whole board contract, not just “read latest”:

- Bounded history indexed by sequence; exact historical reads fail after eviction.
- Null/absent realm and emote intent inherit the previous ledger value; an emote stop marker is transient.
- Active-state and registration checks reject disconnect/reuse during resolution.
- An accepted `InterestEntry` holds subject, tier, sequence and registration from one acceptance; the first acceptance wins over duplicates from stale cell views.
- Normal resolution reads that exact sequence, not a later snapshot; history scans and resync stop at the resolved target.
- A target evicted while its registration is current takes the named hard fallback and its counter. Player fallback checks realm, not a fresh distance/tier calculation; listener fallback checks its announced realm/parcels. Resolve before aliasing and tier skipping.
- A realm-changing teleport removes the old grid placement before publication and destination placement. There is no global atomic snapshot; readers validate candidates.

### Identity and cleanup

Keep a recycled peer slot, an authenticated wallet/session and a registration of that connection separate. A same-wallet, same-session reconnect is a new registration; wallet equality or repeated sequence zero cannot establish continuity.

C# `PeerIndex` equality/hashing uses only the slot (its transport is a routing tag), so `derive(Eq, Hash)` over both fields would change the rule. Prefer a `PeerIndex(u32)` key with transport routing in the connection record, or deliberate slot-only equality. Convert transport-local IDs to this key at the adapter boundary.

Fence reads with an explicit registration generation or immutable registration identity; counter exhaustion is a checked invariant. Recheck the expected registration before applying delayed results. Pre-auth events that can outlive their slot need an allocation/connection fence, as no registration exists yet.

The C# reference separates loss of visibility from slot cleanup:

1. A requested disconnect stops gameplay handling and travels through the owning transport's ordered output.
2. The disconnect event reaches the owner behind queued input; the owner marks disconnecting, clears active visibility and removes grid membership.
3. After cleanup grace, the owner clears snapshot/identity/profile state and releases the allocator slot. Wallet removal is conditional on the expected binding, so old cleanup cannot erase its replacement.

In C# Pulse, tick overruns can put the stale-view sweep's `PlayerLeft` ([timing](#configuration-translation)) after slot cleanup's separate five-second wall-clock grace. [C# disconnect tests](https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/src/DCLPulseTests/PeerSimulationTests.TwoPhaseDisconnect.cs#L32-L53)

Release owned buffers and handles with RAII (`Drop`), never in place of the protocol-visible disconnect state machine: a dropped `Arc` tells no client that a player left.

#### PlayerLeft on disconnect

During disconnect cleanup, Rust Pulse sends one reliable `PlayerLeft` to each authenticated player or scene listener whose view still holds the departing subject. A never-authenticated connection, a disconnecting listener and a never-visible player produce no departure. An observer whose view already expired gets no second leave. A connected player moving out of range ages out through the stale-view sweep. [Server wire regression](../../comms/src/pulse/server/application.rs) · [Disconnect audit #1552](https://github.com/decentraland/dcl-one/issues/1552)

On same-wallet takeover, observers get the old subject's leave before the replacement becomes visible, and the old subject ID retires before its slot is reused. Bevy ignores a leave for an unknown subject; Unity Explorer leaves other avatars alone. For two subject IDs of one wallet in one realm, Unity keeps the replacement if the old leave arrives late; a replacement join cancels a pending wallet removal, and after a consumed removal the replacement restores the avatar from its fresh profile and movement. [Takeover review](https://github.com/decentraland/dcl-one/pull/201#pullrequestreview-5783854290) · [Unity takeover tests](https://github.com/decentraland/unity-explorer/blob/4c85b8603e969aad463b5779db73272242c17505/Explorer/Assets/DCL/Multiplayer/Movement/Tests/PulseMultiplayerBusRealmFilteringShould.cs#L372-L434) · [Unity post-removal test](https://github.com/decentraland/unity-explorer/blob/4c85b8603e969aad463b5779db73272242c17505/Explorer/Assets/DCL/Multiplayer/Movement/Tests/PulseMultiplayerBusRealmFilteringShould.cs#L765-L792)

## Preserve behavior through complete flows

### Connect and authenticate

Keep the path: transport admission, connected event, owning worker, handshake validation, identity registration, optional initial-state publication, authenticated response. Validate the chain, delegation/signing address, expiry and signed `connect:/` payload through the shared auth implementation. Replay/attempt policies and bans stay at their current boundaries. The baseline signs the timestamp but checks no freshness window; dcl-one adds a 60-second window and durable replay journal (`pulse-6`). The window is inclusive on both sides of the server's clock, in the verifier and journal alike: a handshake signed up to 60 s ahead by a fast client clock is admitted and consumed. Do not describe legacy auth as server-bound or conflate it with deferred V4 authentication.

Route duplicate-wallet handling to the incumbent owner through the coordination path. Never mutate another worker's peer map. Async authentication or authority checking keeps a pending state and fences its result against a replaced connection. Rejection output precedes disconnect.

The optional initial player state must hold a valid realm, or the player stays invisible until a teleport supplies one. Resumed emotes backdate their start from the elapsed offset without unsigned underflow. A listener has its own handshake and never becomes a player subject.

### Input to observer output

The movement handler validates fields, suppresses duplicate quantized input, then calls the snapshot publisher for an accepted change; the first movement after teleport still publishes. Pointing requires the flag and all three optional coordinates. Only the publisher allocates the next sequence, preserves quantized wire values, resolves the ledger and updates the spatial index. Profile announcements require a nonnegative version above the previous one and bypass the teleport/emote budget. Emote IDs have no separate 512-character cap; whole-packet and duration limits apply.

On the observer worker, interest selects the exact target; simulation resolves it, handles registration/realm lifecycle, scans retained events through it and sends reliable events, then permitted deltas. Collapse each discrete event type to its latest occurrence in the batch. Teleport and emote start suppress that pass's unreliable delta; emote stop permits it. State flags stay present because boolean transitions drive animation. Pulse relays movement during emotes and enforces no emote movement lock.

Keep the default full-state resync and the optional delta mode. A delta baseline must be retained and strictly precede the resolved target; equal, future or evicted baselines get full state. Unreliable state uses the last sent baseline, with no invented acknowledgement protocol. Self mirror bypasses spatial collection but requires a realm.

### Scene listeners

Validate unique realms and inclusive parcel rectangles within the cumulative realm/rectangle budget. A valid update replaces the whole subscription on the next tick; invalid input never applies partially. Re-evaluate the live whitelist; budget exemptions keep structural and authentication checks. After listener authentication, only resync and listener-update messages are accepted.

Listeners get positional/emote output without profile announcements and contribute no visible snapshot or cluster member. Subjects leaving the listener’s parcel set follow stale-view grace; a disconnecting subject follows the [disconnect delivery rule](#playerleft-on-disconnect). Apply and verify dcl-one's scoped listener authorization separately from this baseline.

### Clusters and assignments

Keep `ClusterTracker::run_pass` deterministic and independently testable. It reads realm grids and currently bound registrations and, per realm, unions occupied cells with their eight neighbors. Preserve transitive components, uncapped size, centroid/radius calculation, sticky-ID overlap/tie rules and the split of computed and published assignments. A cluster is not a visibility set.

Keep dwell debounce with its first-assignment, teleport, realm-change and deleted-old-cluster exceptions, and post-debounce assignment lookup. Later movement can overwrite a teleport marker; this best-effort bypass is no guarantee unless the contract changes. Boot-scoped IDs avoid room-name reuse but do not make recovery state durable.

Feed handoff never waits on the broker: topology is latest-wins, pending assignment changes latest-per-wallet, under the explicit distinct-wallet capacity policy. Core NATS delivers at most once, so local publication success does not prove receipt. Lookup silence is unknown, not proof that a wallet has no owner. Keep retries bounded; reconnect after recoverable broker failures.

Recovery state is separate from that lossy handoff. Pulse's `CurrentAssignments` keeps unfinished predecessor cleanup until exact completion and gives ready assignments a token-validity floor, all in memory. Gatekeeper commits a shared PostgreSQL wallet hazard and immutable removal attempt before the remote call, replays confirmed completion without removing again and keeps unknown admission closure across restart. It never retries or expires an unknown operation. Only the primary dispatches removal; every replica verifies Pulse/shared SQL for signed refresh. Incarnation, version, wallet, session and owner registration fence the round trip. After the final authority lookup, refresh and queued delivery check shared generation/floor, the original stamp and exact committed fence, post-lock database-clock owner freshness and policy, then local ownership and actual token `nbf`; an earlier check cannot authorize a later send. Durable gatekeeper safety neither settles uncertain remote effects nor reconstructs lost Pulse authority: arbitrary Pulse loss/unknown dispatch requires controlled maintenance.

Pulse owns its `async-nats` client. The accepted future shared-bus work has its own prerequisites and live-broker checks; shared protocol definitions do not mean it happened.

## Accepted differences that a mechanical port must respect

These come from the [ownership guide](comms-crate.md) and the supplied architecture decisions. Reopening one requires a new user verdict and a verified decision record update; never change one implicitly during naming or threading work.

| Responsibility | Source behavior | Destination instruction |
| --- | --- | --- |
| Crate boundary | Separate.NET projects and hosted services | One `catalyst-comms` crate; `catalyst pulse` a separate process. No parallel Rust Pulse implementation. |
| Internal protocols | Independently deployed feed producers and consumers | Preserve client-facing wire contracts. Internal bus changes update both ends atomically through `comms::protocol::bus`; no dual-publish compatibility paths by default. |
| Room recovery | Retained pending takeovers, exact completion and token floor | Pulse retains unfinished work; gatekeeper alone applies LiveKit cleanup, acknowledges it and mints credentials under the floor, over internal dcl-one subject names. |
| Durable admission safety | Pinned infrastructure retains Pulse recovery; shared SQL hazards and replica island-refresh are destination extensions | Pulse stays nonpersistent; gatekeeper persists wallet-wide admission fences, immutable attempts and logical receipts, so confirmed fenced cleanup can recover ([details](#clusters-and-assignments)). |
| Authentication | Baseline client authentication | Public Pulse V4 and native (`/ws/v4`) or negotiated Archipelago V4 authentication stay deferred until a separate activation verdict and reviewed field allocations; ordinary signed `/ws` and shared ownership/fencing stay active. |
| Profile and emote handling | Every authenticated profile announcement; no separate emote-ID length cap | [Nonnegative, strictly increasing profile versions](#input-to-observer-output) outside the teleport/emote budget; packet-bounded emote IDs, no 512-character cap. |
| Disconnect notification | The observer's stale-view sweep retires a disconnected subject. | [One reliable leave during cleanup](#playerleft-on-disconnect), before any same-wallet replacement. |
| Shared ENet | Native ENet channel 1 is sequenced unreliable with per-packet throttle bypass | Pulse and native Bevy share the pinned source in `library/vendor/rusty_enet`. Apply bypass explicitly to channel 1; never disable throttling globally. |
| Native receive limits | No pinned upstream 64 KiB/256 receive-allocation policy | Pulse-only 8192 payload/65536 charged queued bytes/256 commands, typed terminal early reason 16 for valid oversized declarations, exact accounting release, unchanged client/outgoing defaults; aggregate refusal is nonterminal. Approved destination resource policy; deterministic/source evidence does not establish full client/runtime, final-head CI or measured capacity. |
| Presence authority | Iteration-2 plans propose a separate parcel presence feed | Social online derives from complete Pulse wallet topology united with World room presence ([ADR](../../../../docs/adr/2026-11-21-world-presence-counts-as-online.md)); room occupancy/capacity keeps its LiveKit authority. No parcel presence feed to match a newer plan. |
| Bans | Upstream ban polling/enforcement | Conditional moderator HTTP snapshot and common policy; no ban bus. |
| Remote configuration | Broad upstream remote configuration/provider and operational representation | Only the four remote IP-limit settings are remotely writable; full-lifetime connection accounting. |
| Scene-listener authority | Verify against pinned source through private acceptance review | Listener authority scoped to the authoritative address and parcels. |

Also keep:

- The 60-second signed-timestamp window and durable consumed-handshake journal (the source has an in-memory TTL cache). The journal is distinct from avatar/room state; never remove it on a blanket claim that Pulse has no persistence.
- The internal loopback Prometheus exporter, `pulse_*` names and no upstream public health/about/bearer surface; the configuration contract defines the full IP limiter and bounded remote flags within that choice.
- Explicit capability negotiation and schema-number checks for retained destination wire extensions.

The application relay and its room-authority response are a dcl-one addition. Only the gatekeeper holds the LiveKit secret and mints/verifies the admission proof; Pulse neither imports gatekeeper internals nor persists room policy. Keep that isolation when extracting handlers or supervisors.

## Technology translation

Prefer dependencies already pinned in `services/catalyst/Cargo.toml` and `Cargo.lock`. Do not replace working network libraries or add an ECS.

| C#/.NET mechanism | Rust counterpart in this repository | Practical rule |
| --- | --- | --- |
| Generic Host, DI container, `BackgroundService` | `env` composition, explicit constructors, supervisor | Construct long-lived components once; retain task/thread handles; expose readiness/failure. |
| Dedicated `LongRunning` worker | `std::thread::Builder` and owner-local state | Named worker owning its state; wakeable deadline wait. |
| Channels and event unions | Existing Tokio channels or a synchronous channel bridge; Rust enums | The bridge never blocks the async executor; FIFO with specified full/closed behavior. |
| `Task` for I/O | Tokio futures/tasks | A future does nothing until polled; a spawned task is no dedicated OS thread and may change runtime threads. |
| `CancellationToken`, `Dispose` | `tokio_util` cancellation plus explicit thread stop/wakeup, `Drop` | Cancellation requests termination; it neither joins a task nor completes protocol cleanup. |
| `Google.Protobuf` and generated partial helpers | Existing `prost` types and `quantize`/message helpers | Preserve tags, `oneof`, enum values, optional presence, signedness and unknown-message handling. |
| ENet binding/native wrapper | Shared pinned [`rusty_enet`](../../../../library/vendor/rusty_enet/README.md) and separate native client/server adapters | Keep the reviewed per-packet bypass patch, license, provenance and both workspace resolutions; each consumer keeps its driver lifecycle and application admission. Prove behavior with real clients. |
| Rust WebTransport reached through .NET FFI | Existing `web-transport-quinn` adapter | The Rust API directly, same framing protocol and ownership seam. |
| RustEthereum signature verifier | Existing `dcl-auth` and crypto dependencies | Reuse verification logic; do not port the managed FFI wrapper back into Rust. |
| NATS .NET client | Existing `async-nats` | The application outbox contract stays apart from SDK buffering and broker delivery. |
| HTTP client/service and JSON | Existing `reqwest`, `axum`, `serde` | Named field shapes and error/status behavior of the selected destination contract. |
| ILogger, meters and Prometheus formatter | `tracing`, `metrics`, existing exporter | Same units, cardinality and meaning; no peer/wallet labels or hot-path string formatting. |
| NUnit and mocks | Rust unit/integration tests, small test doubles, `proptest` where useful | Test boundary behavior, not private class layout. |

A `T?` becomes `Option<T>`, not a sentinel. A failure that matters returns `Result<T, Error>`: a named enum when callers branch on the reason, `anyhow` at process/operational boundaries. The outgoing union `Send { ... }` or `Disconnect { ... }` replaces the C# null-message disconnect sentinel.

`&T` reads; `&mut T` mutates exclusively; `Arc<T>` shares ownership; `Bytes` or owned buffers cross tasks. Never enqueue a borrowed packet slice whose transport buffer is reused. Require `Send`/`Sync` only at real thread boundaries. Never add unsafe implementations to silence a compiler error.

Define integer behavior explicitly; sequence/tick arithmetic, the “no previous sequence” sentinel, elapsed emote offsets and epoch discovery timestamps differ. Wrap or saturate where the source contract does and test rollover; never rely on release-build overflow. Quantized codes stay integers until decoding. Ordinary Rust rounding must not replace the source quantizer's tie/clamp/sign rules without differential vectors.

### Configuration translation

The source layers JSON, environment, command line and remote overrides; the destination has a documented `PULSE_*` environment contract and restricted remote flags. Never copy values by position or assume similarly named defaults agree.

| C# configuration | Existing Rust setting or gap | Action |
| --- | --- | --- |
| `Transport:BindHost`, `Transport:Port` | `PULSE_BIND` | Translate host and port explicitly: checked-in C# configuration uses UDP 7777, Rust defaults to 9000. Keep deployment routing consistent with the advertised endpoint. |
| `WebTransport:Enabled`, host/port and size limits | `PULSE_WT_ENABLED`, `PULSE_WT_BIND`, `PULSE_WT_MAX_MESSAGE_BYTES`, `PULSE_WT_MAX_DATAGRAM_BYTES` | Preserve disabled-by-default behavior, TLS inputs and effective frame/datagram limits. |
| `Peers:MaxWorkerThreads` | One peer-processing loop | Expose worker count only if the deployed measurement calls for sharding. |
| `Peers:SnapshotHistoryCapacity` | `PULSE_SNAPSHOT_HISTORY_CAPACITY` (default 20) | Snapshots retained per peer slot, 1 to 256; event fallback covers an evicted exact target. |
| `Peers:SimulationSteps` | `PULSE_SIMULATION_STEPS_MS` (default `50,100,200`) | Three tier intervals in ms: the first drives the loop ticker, 1 to 1000 ms; the others are nondecreasing whole multiples of it. Missed-tick behavior needs separate verification. |
| `Peers:ResyncWithDelta` | `PULSE_RESYNC_WITH_DELTA` (default false) | Targeted delta while the client's baseline is retained, else full state. |
| `Peers:SelfMirrorEnabled`, `Peers:SelfMirrorTier` | No equivalent operator setting | Track self-mirror separately as a diagnostic feature; peer simulation and its capacity measurement do not depend on it. |
| `Transport:PeerTimeoutMs` | Fixed at 5000 ms for every connected ENet peer | Both server-side ENet timeout bounds are five seconds; the client controls its own loss detection. |
| `Transport:MaxPeers` | `PULSE_MAX_PEERS` (default and maximum 4095) | One post-connect admission ceiling counts pending and authenticated connections across ENet and WebTransport; transport-local slot ranges route connections and bound transport allocations. It tracks live reservations, not the C# allocator's post-disconnect recycling grace. |
| `Transport:MaxConcurrentConnections` | ENet's transport-local capacity stays fixed | The shared admission ceiling bounds the live peer population, after the transport allocates the connection. |
| `Transport:Hardening:PreAuth:*` | One pending-auth budget across ENet and WebTransport | Fixed at 512 pending connections and 32 per source IP for both transports; authentication or disconnect releases pending capacity. |
| `SpatialHashAreaOfInterest` radii, `SceneListener:MaxParcels` | `PULSE_AOI_*`, `PULSE_SCENE_LISTENER_MAX_PARCELS` | Verify units, allowed ranges and listener exemptions. |
| `Clusters:*`, `Nats:*` | `PULSE_CLUSTERS_*`, `PULSE_NATS_*` | Translate cadence, debounce, prefix and outbox capacity. Keep the retained recovery bounds and internal lookup/completion contract; an outbox limit cannot discard unfinished cleanup. |
| `Transport:Hardening:IpLimiter:*` | `PULSE_IP_LIMITER_*` and the restricted flag document | Preserve defaults, zero-as-unlimited, live accounting and last-good refresh under the reviewed configuration contract. |

The peer ceiling and simulation settings apply at startup. Either transport can fill the shared admission budgets. Pulse checks the 30-second authentication deadline on each base tick, so a longer base interval spaces the checks.

The stale-view sweep retires a connected subject that leaves an observer's interest set 61–80 base ticks after the last observation: 3.05–4.0 seconds at the default 50 ms base interval, 61–80 seconds at 1000 ms. [Disconnect cleanup](#playerleft-on-disconnect) is separate.

Pulse preallocates snapshot history for all 8,191 transport slots at startup, even with WebTransport disabled or `PULSE_MAX_PEERS` below default. `PULSE_SNAPSHOT_HISTORY_CAPACITY` 256 allocates 2,096,896 snapshot entries, 12.8 times the default ring storage; account for this memory when raising it.

Before release, give every remaining option a disposition (mapped, fixed by the destination, different under an accepted decision, or missing work), including metrics, replay persistence, ban polling, timeouts, self mirror and resync mode.

## Apply the bevy-explorer guidance selectively

From the [code style](../../../../rendering/bevy-explorer/docs/guidelines/code-style.md), [scheduling](../../../../rendering/bevy-explorer/docs/guidelines/scheduling.md), [contributing](../../../../rendering/bevy-explorer/docs/guidelines/contributing.md) and [security guidance](../../../../rendering/bevy-explorer/docs/guidelines/security.md), also apply:

- Peer state and views belong to their worker/registration, session tasks and channel ends to their session; none live in immortal caches.
- Do not import Bevy schedules, ECS components, marker entities or `IoTaskPool` into this server.
- Reuse schemas; declare no second wire model.
- Put cancellation around interruptible waits, never around a state mutation it could leave half-applied.
- Take privilege from verified wallet/session identity and adapter-stamped connection metadata. Never trust a claimed identity in a payload.
- Extract one responsibility at a time, with diagrams and a source-to-target map in the review and no unrelated restyling.
- Use `rustfmt`, clippy with warnings denied, workspace dependencies and locked validation. Avoid broad dependency updates; Bevy's lock-edit procedure belongs to its separate workspace.

Keep the source hot-path discipline: reuse buffers and collections, no per-observer allocation or boxing, no debug formatting in packet/tick loops. Measure allocation and contention; do not assume Rust is faster. Existing batching/caches need their own behavior and performance evidence after worker partitioning.

Preserve transport details through explicit fixtures:

- ENet channel 0 is reliable control/events; channel 1 is unreliable sequenced movement/deltas with explicit local sender-throttle bypass; channel 2 is declared unsequenced and unused by the baseline. The shared dependency keeps these packet properties without a wire flag.
- Pulse enforces its incoming-only native allocation policy before reassembly; keep the ordinary/connected local event adapters and stale-generation identity checks.
- The application envelope applies before decoding: up to 4096 bytes accepted, 4097–8192 dropped through the corruption budget, larger packets disconnected at once with reason 16 and lifecycle cleanup.
- WebTransport reliable frames carry a four-byte big-endian length, checked against the same envelope with the message cap (`PULSE_WT_MAX_MESSAGE_BYTES`, 4096 by default) in place of 4096. A frame up to twice the cap past it is charged to the corruption budget and its payload skipped unread, keeping the stream's framing; a longer one ends the session at once with reason 16. The baseline adapter charges every overrun to the budget and drops the bytes it holds, losing the framing.
- The QUIC host pings a connection silent for a third of its 30-second idle timeout, so Pulse can close an unauthenticated client with reason 2 on the first base tick that checks its expired 30-second authentication deadline; without pings the idle timeout usually closes it first, with no reason.
- Client-to-server datagrams carry a channel byte and big-endian sequence header; server-to-client datagrams carry the raw payload. Do not make the two directions symmetric as a cleanup.

## Shutdown and failure handling

The supervisor owns tasks, threads and connection resources and closes/joins them explicitly. A worker panic or unexpected exit must be observable; never leave a missing shard while the process looks healthy. Malformed input is a recoverable result: reject or ignore it per the protocol with a typed reason and metric. `unwrap`/`expect` must not turn client input into process failure. Do not turn C# catch-and-continue blocks into blanket `catch_unwind` around possibly inconsistent Rust state.

Shut down in this order:

1. Stop new admission and new background requests that can generate peer work.
2. Request connection closure while transport owners, the router and workers can still process the resulting events/output.
3. Allow a bounded cleanup/output window in per-peer FIFO order; report unfinished work. The source has no guaranteed graceful restart drain.
4. Stop producers, close ingress, wake blocked workers, stop the tracker and let the remaining bounded output complete.
5. Cancel/join I/O tasks, join dedicated threads, then release transport hosts and buffers.

Make each wait bounded or explicitly wakeable, so transport disposal never waits for workers that wait for transport disconnect events. Follow Tokio's [detect, signal and wait shutdown model](https://tokio.rs/tokio/topics/shutdown), adapted to the dedicated threads. Restart drops connections and in-memory avatar/cluster authority but keeps gatekeeper PostgreSQL safety facts and any separately owned replay journal; shutdown must not clear an unknown dispatch. Durable wallet hazards survive gatekeeper restart but [recover no Pulse state](#clusters-and-assignments). There is no zero-downtime handover guarantee.

## Migration sequence and evidence

Follow the [implementation pipeline](implementation-pipeline.md). Keep architectural choices distinct from accepted decisions; put proposed decision and change-request updates in the task report. Run the single-loop load check before stages 3 through 6.

| Stage | Change | Evidence before moving on |
| --- | --- | --- |
| 1. Freeze the contract | Pin upstream Pulse, its generated schemas/quantizer, destination, client fixtures and the accepted exception list; inventory effective config, not only class defaults. | Every functional row has an owner, target location and behavior cases; source-vs-target exceptions are explicit. |
| 2. Make responsibilities visible | Extract named handlers from `PulseServer`, keeping `snapshot::PeerSnapshotPublisher`, calls, recovery authority and shared legacy fences. | Existing focused Rust tests stay green; no new runtime/threading, wire or policy differences. |
| 3. Establish the owner boundary | Unified incoming/outgoing enums, logical peer identity and the router/worker API; one worker first, through the full transport-to-output path. | Connect/data/disconnect FIFO, mixed transports, rejection flush and slot reuse pass end to end. |
| 4. Make publication safe | Safe per-slot publication/read APIs replace exclusively borrowed boards, with registration and exact-sequence semantics. | Concurrent read/write/recycle and target-eviction tests pass; no unsound custom seqlock. |
| 5. Implement fixed worker shards if the load check establishes a need | Peer maps and observer views move to dedicated workers; all external mutations go through their queues. | Two peers on different workers exercise teleport, resync, disconnect and same-wallet reconnect under controlled scheduling; one-worker and multiworker traces agree within the documented concurrency semantics. |
| 6. Isolate cluster derivation | The tracker runs separately over published boards, keeping the feed seam and accepted lookup contract. | Sticky IDs/debounce/realm behavior and broker-disconnected operation pass; tracker load cannot stall peer processing. |
| 7. Complete operational mapping | Verify flags, bans, health/about/metrics ownership, limits, task supervision and shutdown; document translated environment/config keys. | Linux/Windows start/stop and effective configuration checks pass; output shapes/auth follow the chosen contract. |
| 8. Measure and release | Equivalent workload and client/broker tests; the repository's rollout gates. | Protocol parity/accepted exceptions, concurrency correctness, performance budget and operator readiness are evidenced at the final revision. |

Do not combine stage 2's file decomposition with an overload-policy change, a quantization change, a new batching format or a new transport.

To compare traces, control the clock, event order and peer allocation. Replace each boot UUID with one placeholder, distinct per UUID and aligned for corresponding boots across traces; keep the cluster counters. Compare per-peer behavior and defined subjects; protobuf map ordering and cross-peer thread scheduling can vary.

### Behavior coverage

Translate the source tests as scenarios, not line by line:

| Contract | C# scenarios to preserve | Rust starting point and additions |
| --- | --- | --- |
| Router/worker ownership | `WorkerAsyncTests`, `DrainPeerLifeCycleEventsTests`, `MessagePipeRoutingTests`, `MessagePipeDisconnectTests` | `server` and transport tests; with sharding, multiworker/FIFO/cross-worker command cases. |
| Identity and reuse | `PeerIndexTests`, `PeerIndexAllocatorTests`, `IdentityBoardSessionTests`, simulation lifecycle/realm race tests | `snapshot`, `server`, `simulation` tests; add same-wallet/session/sequence ABA and late async-result fencing across workers. |
| Interest target consistency | `InterestCollectorTests`, `SpatialHashAreaOfInterestTests`, `InterestSnapshots`, `InterestSequenceFallback`, `ReviewRegressions` | `interest` and simulation tests; cover retained target, eviction fallback, skipped tiers, disconnect and recycled registration. |
| Movement/events/resync | Snapshot realm/publisher tests, simulation emote/teleport/intermediate snapshot/resync tests | `snapshot`, `simulation`, `pulse_loopback`, `pulse_quantize_differential`; port missing source cases and byte/semantic fixtures. |
| Scene listeners | Handshake/update/policy/real-scene tests | `server/tests/scene_listener.rs`, `simulation/tests/scene_listener.rs`; verify the accepted authorization separately. |
| Transports and defenses | ENet shutdown, WebTransport hosted service, stream/datagram framing, limiter/admission lifecycle tests | `pulse_webtransport_wire`, `pulse_webtransport_loopback`, `pulse_application_transport`, transport and hardening unit tests. |
| Clusters and broker failure | `ClusterTrackerTests`, `NatsPublisherTests`, assignment recovery/ledger tests | `cluster/tests.rs`, `pulse_nats_live`, `pulse_cluster_lookup`, `archipelago_nats_recovery`; run real Pulse, isolated NATS, production gatekeeper and signed `/ws` through lost hints, exact completion, takeover and final credential delivery. |
| Operations | Configuration precedence, flag provider, metrics/RTT/loop timing tests | `env`, `flags`, `ip_limiter`, `metrics` tests; add route/body/auth cases for retained operational surfaces. |

Concurrency tests arrange the contested interleaving with barriers/channels or a controllable scheduler. Never use arbitrary sleeps as proof that a race is fixed. Custom synchronization may warrant a focused model-checking harness (a separate dependency choice). Stress tests supplement deterministic cases but prove no absence of races.

### Commands for implementation work

Run from `services/catalyst` with its pinned toolchain; passing them is not migration acceptance:

```sh
cargo fmt --all -- --check
cargo clippy --locked -p catalyst-comms --all-targets -- -D warnings
cargo test --locked -p catalyst-comms --lib pulse::
cargo test --locked -p catalyst --test sockets_1 -- pulse_quantize_differential:: pulse_loopback:: pulse_application_transport::
cargo test --locked -p catalyst --test sockets_2 -- pulse_webtransport_wire:: pulse_webtransport_loopback:: pulse_batch_bandwidth::
```

Each integration test file is a module of one grouped target (`services/catalyst/Cargo.toml`); filter by module name. `pulse_cluster_lookup` and broker restart cases need `PULSE_NATS_SERVER_BIN` set to an isolated broker executable. The cross-service `archipelago_nats_recovery` and `archipelago_control_extensions_websocket` cases also need `ARCHIPELAGO_NATS_SERVER_BIN` and a disposable `CATALYST_TEST_DATABASE_URL`; the real tracker fixture needs `--features catalyst-comms/test-support`. Basic `pulse_nats_live` cases accept `PULSE_NATS_TEST_URL` for a scratch broker. An environment-skipped case does not establish integration compatibility. Include `comms_v4_assignment_fence` when changing registration/assignment flow; it covers shared legacy ownership, not enabled public V4 authentication. Run the wider CI tiers and module-DAG checks when the change demands them. The upstream C# comparison runs `dotnet test src/DCLPulse/DCLPulse.sln -p:GenerateProto=false` in a separately pinned reference checkout; the destination build never depends on that sibling checkout.

At the repository root, `nix develop --command bash tooling/dev-test.sh rust` supplies disposable PostgreSQL and isolated NATS for the workspace suite; its [regression manifest](../../../../tooling/dev-regressions.json) and [guard](../../../../tooling/dev-regressions.py) check test inventories, prerequisites and the unfiltered runtime invocation. Shared ENet provenance and deterministic regressions run separately. Record the current workflows' exact commands, revisions, results and omitted scopes in the task report; historical CI results do not establish final-revision acceptance.

Generate protobuf from the pinned schema source through the documented Rust generation in `comms::protocol::pulse`; never hand-edit generated Rust or C#. Test optional zero versus absent, enum/oneof values, unknown fields/messages, framing and quantization boundaries. Assert bytes only where encoding is contractually fixed; elsewhere compare decoded semantic fields, so serialization order causes no false failures.

For performance, compare source and destination on the same hardware, release configuration, peer count, realm density, movement/event mix and transport, covering dense O(N²) fan-out, sparse/multi-realm loads, scene listeners, reconnect churn and broker outage. Record tick p50/p95/p99 and overruns, input-to-send latency, CPU, memory/allocation, queue age/depth, board contention and outbound bytes. Agree the acceptance budget from the source measurements before claiming the safe board or worker design is fast enough. Tracker-only microbenchmarks do not establish full synchronization capacity.

For [#1554](https://github.com/decentraland/dcl-one/issues/1554), collect the Rust process's Prometheus series in Grafana on a representative deployment with its revision, effective Pulse settings, peer and listener counts, ENet/WebTransport mix, movement rates, realm density and reconnect rate. Correlate `pulse_admitted_connections` and `pulse_pending_auth_connections` with the base-tier ticker. Compare the `pulse_simulation_tick_duration_seconds` (work inside the tick) and `pulse_simulation_tick_delay_seconds` (how late it begins, exposing interference such as clustering on the loop) histograms with the configured interval, alongside end-to-end state delivery, CPU, memory and network pressure. Consider worker sharding if the target workload exceeds the agreed delivery or tick budget with peer processing as the measured bottleneck. The capacity check stays pending until that measurement exists.

## Completion criteria for the migration

The migration is ready for a former Pulse developer to review when:

- Each functional map row leads to a named Rust responsibility or an accepted destination owner.
- Handshake, movement, resync, listener update, disconnect and cluster assignment follow the C# conceptual steps.
- Each state owner, reader and cross-thread message is visible without a global lock or implicit async mutation.
- The deployed peer loop meets its workload budget; any worker or tracker split has per-peer FIFO, generation fencing and cross-worker tests.
- Wire and behavior fixtures cover both transports, concurrency/lifetime cases and accepted deviations; operational surfaces and effective configuration are accounted for.
- Performance and failure evidence, including the shipped synchronization strategy, is from the final revision.

A Pulse maintainer with this guide and the Rust tree then finds the movement publisher, the accepted interest target, the owner of a disconnect, the cluster debounce state and the token issuer directly, without learning a new service architecture.

[up-architecture]: https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/docs/ai-agent-context.md
[up-interest]: https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/docs/interest-snapshot-consistency.md
[up-clustering]: https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/docs/clustering-on-aoi.md
[up-recovery]: https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/docs/cluster-assignment-recovery.md
[up-peers]: https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/src/DCLPulse/Peers/PeersManager.cs
[up-pipe]: https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/src/DCLPulse/Messaging/MessagePipe.cs
[up-tracker]: https://github.com/decentraland/Pulse/blob/91e44f89dd5a857e4ebe08259bec5fc808ae797b/src/DCLPulse/Clusters/ClusterTracker.cs
