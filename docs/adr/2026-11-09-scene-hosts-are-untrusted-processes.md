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
  The engine exits only after three host starts in a row fail while no other host is running:
  starts run concurrently, so the run alone says nothing about the hosts that work. A removed
  scene's host is ended after the scene's kill grace period plus a delivery margin.

## Rejected options

- **A scene runtime in the engine process:** a process boundary keeps the engine and its
  signing key separate from native code running in the host.
- **One engine per scene:** the engine is the expensive part of the server; a scene host carries
  the scene runtime and its guest backend.
- **More stores in one process:** a host process failure would still end all of its scenes.

## Verification

- `crates/dcl_deno_ipc/src/engine_ipc_tests.rs` plays a scene host against the engine side of the
  connection; `src/pool_tests.rs` drives the pool with in-memory hosts (placement, loss, removal,
  failed starts); `tests/scene_host_pool.rs` kills a real scene host and checks the other one
  keeps running. All run in the "Test Suite" job of `.github/workflows/bevy-explorer-ci.yml`.
- The Headless Smoke job runs the headless reporting tests. They check that a host loss precedes
  the failed scene report and that standalone preview drains losses without emitting control events.

## Consequences

Each `per-scene` host brings its own runtime, so memory and start-up cost grow with
the number of scenes. The orchestrator handles `scene-host-exited` and `scene-broken` as it
handles a broken scene. With `shared`, losing the host exits the orchestrated engine.
