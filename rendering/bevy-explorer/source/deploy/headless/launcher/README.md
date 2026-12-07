# @dcl-regenesislabs/bevy-headless-server

Decentraland authoritative scene server, powered by the [bevy explorer](https://github.com/decentraland/bevy-explorer)
engine. A drop-in replacement for `@dcl/hammurabi-server`: same CLI contract, native binary
instead of Node + Babylon.

```bash
npx @dcl-regenesislabs/bevy-headless-server --realm http://localhost:8000
```

The Decentraland SDK spawns this automatically for scenes with `authoritativeMultiplayer`
enabled; you rarely need to run it by hand.

## Options

| Flag | Meaning |
| --- | --- |
| `--realm <url>` | Realm to serve. Required. |
| `--position <x,y>` | Parcel to load. Defaults to `0,0`. |
| `--production` | Production mode; disables preview-only behaviour. |
| `--tick-hz <n>` | Scene tick rate. Defaults to 30. |
| `--pulse-realm <key>` | Pulse realm to announce verbatim — the key sdk-commands mints for a local preview. Standalone only; an orchestrated engine takes one per scene on `add-scene`. |
| `--pulse-server <host:port>` | Pulse server to join. Defaults to the production server; a zone deployment passes the zone one. |
| `--base-domain <domain>` | Deployment domain the backend hosts (comms gatekeeper, worlds, ...) are composed from. Defaults to `decentraland.org`; a zone deployment passes `decentraland.zone`. |
| `--timeout <secs>` | Exit cleanly after N seconds. |
| `--scene-hosts <shared\|per-scene>` | `shared` (default): one scene host process runs every scene. `per-scene`: each scene runs in its own scene host process, so losing one ends only that scene. |
| `--scene-host-spares <n>` | `per-scene` only: target count for idle scene hosts. The pool attempts a top-up at startup or when placing scenes. It can attempt one background top-up after a spare stops, then waits for scene placement to rearm it. Defaults to 1. |
| `--scene-host-memory-mb <n>` | `per-scene` only: a scene host running a scene whose resident memory goes over this many MiB is ended and reported with reason `memory` while the scene is active. The cap continues through removal of an assigned scene. Idle spares are exempt. Memory is sampled every 2 seconds. No cap by default. |

`--scene-id`, `--private-key` and `--env` are accepted for hammurabi compatibility and ignored.

## Orchestrated mode (multiplayer-server)

`--orchestrated` starts the engine in multi-scene worker mode: no realm needed, scenes are
added and removed over stdin (JSON lines) with pre-minted comms adapters, and control
events come back on stdout with the `@bevy-ctl ` prefix. Scene host processes get an empty
stdin, and their output goes to the engine's log (stderr) a line at a time, so stdout carries
only the engine's own lines.

With `--scene-hosts per-scene`, a lost scene host process (it exited, closed its connection, or
the engine ended it over a message it could not accept) ends only its scenes. The engine prints

```
@bevy-ctl {"type":"scene-host-exited","scenes":["<hash>"],"code":<int|null>,"signal":<int|null>,"reason":"exit"|"protocol"|"memory"|"spawn"}
```

before the `scene-broken` line of each of those scenes, and keeps running; a later `add-scene`
for the scene starts it in a new host. `reason` is `exit` when the process ended or closed its
connection, `protocol` when the engine ended it over a message or because it read nothing the
engine sent for 10 seconds, `memory` when it went over `--scene-host-memory-mb`, and `spawn` when
it could not be started. After three consecutive failed starts with no ready host, the engine cancels
outstanding starts and exits with status 1 after cleanup. The engine allows 10 seconds from scene
removal before ending its host, giving the host time to receive the removal and finish its own
5-second grace period. A normal removal emits no host-loss event. With the default `shared`,
losing the host exits the orchestrated engine with status 1. The `starting` event names the mode
in `sceneHosts`.

A per-scene host starts with an allowlisted environment covering logging, the scene log budget,
temporary files, TLS roots, time zone, locale and scene storage paths. Scene HTTP clients ignore
system proxy variables, so per-scene hosts omit them from their launch environment. On Linux the launcher sets
a parent-death signal for every host and raises the OOM score of per-scene hosts. These settings
help clean up after engine exits and reclaim memory from a runaway scene host.

Orchestrators that manage the process themselves can skip the CLI and resolve the engine
path programmatically:

```js
const { resolveBinary } = require('@dcl-regenesislabs/bevy-headless-server')
spawn(resolveBinary(), ['--orchestrated'], { stdio: ['pipe', 'pipe', 'inherit'] })
```

## How the binary is delivered

The engine ships as five platform packages (`darwin-arm64`, `darwin-x64`, `linux-arm64`,
`linux-x64`, `win32-x64`) listed under `optionalDependencies`; your package manager installs only the one
matching your machine. Each contains two files that **must stay in the same directory** —
the engine execs its scene-runtime sidecar from its own location.

Set `DCL_BEVY_SERVER_PATH` to an absolute path to use a pre-installed engine instead
(useful for Electron hosts that bundle their own copy).

Exit code `78` means the engine is permanently unavailable here — unsupported platform,
missing binary, or bad arguments — so a caller can fall back to another implementation
instead of retrying.

## Linux runtime dependencies

The engine links the graphics/audio stack even when running headless:

```bash
sudo apt install libasound2 libudev1 libgl1 libx11-6 libxext6
```

On Ubuntu 24.04 and later the ALSA package is `libasound2t64`. Both Linux engines are built on
Ubuntu 22.04 and need glibc 2.35. A `linux-arm64` package is published only for builds whose
ARM64 lane passed; a release without it exits with code `78` on that platform.
