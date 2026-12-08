# ADR: Gate shared scene host startup on its confinement report

- Status: Accepted
- Date: 2026-12-08

The native Explorer and headless server each run scenes in one shared sidecar. The guest
boundary limits individual Wasmtime scenes. Linux Landlock and seccomp also constrain the
process that holds those guests.

The sidecar loads its declared runtime assets, connects to the engine, and applies the OS
policy while it has one thread. It sends a readiness report before accepting scene messages.
V8 initializes before the report when selected. Wasmtime initializes on first use under the
applied policy. The engine captures the host's stdout and stderr and forwards bounded,
sanitized diagnostics in every mode. The engine bounds the startup wait and the first frame's
size, checks the reported policy
against the requested mode, and admits scene commands only after that check. A second readiness
report ends the connection. In orchestrated mode, shared-host loss still exits the engine so
the supervisor can recover the scene.

Linux orchestrated mode requires seccomp, `no_new_privs` and Landlock filesystem ABI 3 or
later by default. A refusal exits with EX_CONFIG (78). Standalone and desktop mode default to
confinement off. Desktop exposes its opt-in as `DCL_SCENE_HOST_SANDBOX`.

The required-mode fixture exercises scene Fetch and WebSocket on a confined shared host.
Headless Smoke checks the packaged sidecar's policy and starts the server with both the
explicit flag and the Linux orchestrated default. Managed releases verify the candidate image
and node configuration through the [scene-node preflight](../../apps/bevy-explorer/README.md#scene-node-preflight).
