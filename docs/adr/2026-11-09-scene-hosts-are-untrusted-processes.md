# ADR: Scene hosts are untrusted processes

- Status: Accepted
- Date: 2026-11-09

## Context

On native platforms the Explorer engine runs scene code in a separate process, the scene host
(`dcl_deno_ipc`), which talks to the engine over a local socket. In the default shared placement, each scene has its own Wasmtime store in one
host. A sidecar built for V8 debugging uses V8 isolates for JavaScript scenes when started
with `--v8`. Losing that process ends every scene it runs. The orchestrated headless server exits on
shared-host loss so its orchestrator can restart the engine and re-add the scenes.

## Decision

- **The engine trusts no scene host.** It validates every frame a host sends, ends a host whose
  frame it cannot read, and accepts from a host only responses for the scenes it gave that host
  and `SystemApi` messages from a host it gave a system scene
  (`rendering/bevy-explorer/docs/guidelines/security.md`). It takes a host's connection only from
  the process it started by checking the peer PID supplied by the operating system. Every host's responses
  share one bounded renderer queue. A per-scene host waits for room. If the shared queue fills,
  shared headless drops the affected response and desktop ends the connection. Readers
  also share a budget charged at twice each inbound frame’s wire size. Smaller frames can use
  available capacity for 10 s before a waiting reader takes a FIFO place. Progress depends on
  earlier holders releasing their frames. The charge estimates decoding cost and does not cap
  process RSS. A host that takes over 10 s to read an engine frame is ended.
- **The host and the orchestrator have separate standard streams.** The server receives
  orchestrator commands on stdin and sends events on stdout. A host inherits an empty stdin.
  The engine logs its stdout and stderr separately, with the host PID, up to 4 KiB per line,
  200 lines per second per stream and 1,000 per second across hosts. On Linux the launcher
  closes inherited engine descriptors. The host shares the engine's OS identity. Where OS policy allows it,
  native code running as that identity can signal the engine or access its open descriptors.
  Containing native code requires an OS sandbox.
- **The server can place each scene in its own host.** The engine starts scene hosts through a
  pool (`crates/dcl_deno_ipc/src/pool.rs`). The placement is `shared`, one host for every scene,
  or `per-scene`, a host for each scene that is never given another one. The headless server
  chooses it with `--scene-hosts`; `shared` is the default everywhere, and the desktop client
  always uses it.
- **A lost host ends only its scenes.** With `per-scene`, each scene of a lost host is sent an
  error, so it becomes broken, and the headless server reports the loss on its control channel
  (`scene-host-exited`) and keeps running. A later `add-scene` starts the scene in a new host.
  After three consecutive failed starts with no ready host, the engine cancels any outstanding
  starts and exits after cleanup. The retirement window for a removed scene includes the host's
  kill grace period and a margin for message delivery.
- **A per-scene host receives a filtered environment.** It inherits only allowlisted variables,
  including scene storage paths. Scene HTTP clients ignore system proxies, so the launch
  environment omits their settings. The pool can start host processes before any scene is
  assigned. A lost spare can trigger one background top-up between scene placements.
  It can end a host assigned a scene when its sampled resident memory exceeds
  `--scene-host-memory-mb`. This cap covers the whole host process.
- **Linux launch settings assist process cleanup.** The launcher sets a parent-death signal on
  every host and raises the OOM score of per-scene hosts. These settings address process exits and
  memory exhaustion. The sandbox is responsible for constraining hostile native code.

## Rejected options

- **A scene runtime in the engine process:** a process boundary keeps the engine and its
  signing key separate from native code running in the host.
- **One engine per scene:** the engine is the expensive part of the server; a scene host carries
  the scene runtime and its guest backend.
- **More stores in one process:** a host process failure would still end all of its scenes.

## Verification

- `crates/dcl_deno_ipc/src/engine_ipc_tests.rs` plays a scene host against the engine side of the
  connection. `src/pool_tests.rs` drives placement, loss, removal, failed starts, spare
  replacement and the sampled memory cap with in-memory hosts. It also checks the inherited
  environment of a real child process. `tests/scene_host_pool.rs` checks that one real host keeps
  running when another ends. These run in the Test Suite job of
  `.github/workflows/bevy-explorer-ci.yml`.
- The Headless Smoke job runs the headless reporting tests. They check that a host loss precedes
  the failed scene report and that standalone preview drains losses without emitting control events.

## Consequences

Each `per-scene` host brings its own runtime, so memory and start-up cost grow with the number
of scenes. Per-scene placement targets one idle host by default. The orchestrator uses
`scene-host-exited` and `scene-broken` to replace lost scenes. With `shared`, losing the host exits
the orchestrated engine.
