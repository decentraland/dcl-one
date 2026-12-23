# @dcl/sdk-commands

CLI tools for Decentraland scene development.

## Overview

This package provides command-line tools for creating, developing, and deploying Decentraland scenes. It includes commands for:

- Initializing new scene projects
- Starting a local development server
- Building scenes
- Testing and validating scenes
- Managing scene deployments

## Installation

```bash
npm install @dcl/sdk-commands
```

## Usage

The SDK commands are used via `npx` to run the version installed in your project:

### Create a New Scene

```bash
npx @dcl/sdk-commands init
```

### Start Development Server

```bash
npx @dcl/sdk-commands start
```

### Build Scene

```bash
npx @dcl/sdk-commands build
```

### Deploy Scene

```bash
npx @dcl/sdk-commands deploy
```

Large scenes upload in batches when the target server supports it. While deploying, the linker server exposes the deployment at `/api/deploy`: `GET` returns its state (JSON, or server-sent events with `Accept: text/event-stream`) and `DELETE` cancels it. Cancelling needs the `X-Deploy-Token` header, set with `--deploy-token <token>` (16+ characters) or random per run; the browser gets it in the linker URL fragment (`/#token=...`).

### Export Static Content

```bash
npx @dcl/sdk-commands export-static
```

### Pack Smart Wearable

```bash
npx @dcl/sdk-commands pack-smart-wearable
```

## Development

### Building the Package

```bash
# Build all packages in the monorepo
make build
```

### Testing

```bash
# Run all tests in the monorepo
make test

# Run tests for a specific file
make test FILES="--watch packages/@dcl/sdk-commands/src/path/to/test.spec.ts"
```

### Development Commands

For local development:

```bash
# Clean all build artifacts and reinstall dependencies
make clean && make install

# Format and fix linting issues
make lint-fix

# Update dependencies across packages
make sync-deps
```

## Documentation

For detailed documentation on using the CLI tools, visit:

- [CLI Documentation](https://docs.decentraland.org/creator/development-guide/sdk7/cli/)

### Multiplayer server flag

`authoritativeMultiplayer` in `scene.json` tells the preview and the deployed infrastructure to run
a multiplayer server for the scene. Every full project build sets it when it writes the bundle,
from what the bundle holds after tree shaking, so a value set by hand does not last:

| The bundle holds | Flag |
| --- | --- |
| `@dcl/sdk/network` (`syncEntity`, `isServer`, …) or `@dcl/sdk/server` (`Storage`, `EnvVar`) | turned on |
| scene code that takes `isServer` from `~system/EngineApi` | turned on |
| none of these | removed |

An editor scene pulls in `@dcl/sdk/network` when its own code or scripts use it, or when one of its
`.composite` files, or a composite that an action spawns, has synced entities or the Admin Toolkit.
A spawned composite that the build cannot read counts as having them. The build prints the decision
and what caused it (`Multiplayer server: needed (src/index.ts → @dcl/sdk/network)`). The flag follows
the bundle on disk, so it is also updated when the type checker then fails. A build that writes no
bundle and a single-file build leave `scene.json` alone; a build with `--ignoreComposite` can turn
the flag on and never removes it, because its bundle leaves out the scripts of the composite. The
same goes for a build that finds a `.composite` file it cannot read.

`sdk-commands start` spawns the Multiplayer Server only for a scene that has the flag on, and
starts it later if a rebuild turns the flag on. If the server did not come up, the next rebuild
tries again. When the server cannot run on the machine, a preview that is starting stops and says how
to use the other server; one that already runs says so and goes on without a server. When a rebuild turns the flag off, the server keeps running until the preview is
restarted, and the preview says so. `sdk-commands deploy` sends the value of the build
it has just run.

`MessageBus` does not turn the flag on: its messages go from player to player, with or without a
server. It is deprecated, and each player's scene sends at most 30 of them a second, 60 at once. The
scene's server has the same allowance, for all the players together. The rest are dropped, and the
sender's own listeners do not get them either. The build warns when a scene's own code uses it. Use `room.send` from
`@dcl/sdk/network` for messages that go through the server.

### Server logs package script

Full project builds (including previews unless `--skip-build` is set, and
`code-to-composite`) add `scripts.server-logs: "sdk-commands scene-insights tail"`
to `package.json` when missing. An existing script equal to
`"sdk-commands sdk-server-logs"` is migrated on the next build; custom commands
and commands with additional arguments are preserved. Single-file builds do not
change package scripts.

Run `npm run server-logs -- --for 30s --lines 20 --json` for a bounded tail.
Without `--for`, the tail follows until interrupted. Insights uses the scoped
session described below and requires access to the deployed scene. Migrated scripts
read persisted Insights logs; `--target` now names the Insights service, not the
multiplayer server. Custom targets require an explicit `--trust-target` decision.

### Scene Insights scoped sessions

`scene-insights login` requests a 12-hour scoped login with only `insights:logs-read`,
`insights:metrics-read`, and `insights:executions-read`. Browser and `DCL_PRIVATE_KEY`
sessions use these same explicit grants. They cover scenes the wallet already has
permission to read; the credential is not restricted to a single scene. No wildcard
or write operation is granted. Environments sharing the `insights` service identifier
(including `.org` and `.zone`) accept the same credential when the wallet signatures
verify on the selected network. The signed headers don't
name the host, so `--target` only accepts https hosts under `decentraland.org` or
`decentraland.zone` unless `--trust-target` is passed.

Previously saved full-login sessions require signing in again. A saved scoped
session expires no later than its parent delegation. Deploy the scoped-login
Insights server before using this command version.

Smart-contract wallets can sign through the browser linker. Contract signatures are
validated via Ethereum RPC during login and whenever a saved session is loaded.
The target selects Mainnet for `.org` and Sepolia for `.zone`; pass the same
`--target` to `login`, `session`, and read commands. For a custom target, set
`DCL_SCENE_INSIGHTS_RPC_URL` to its trusted Ethereum RPC endpoint. The endpoint is
local configuration, never taken from the wallet response, and is ignored for
`.org`/`.zone` targets so their network mapping stays fixed. Normal EOA sessions
remain offline during local validation.

Deploy the Insights server with `ETH_RPC_URL` before releasing this CLI version.
The server independently verifies every request against its configured network,
read-operation grants, and scene permissions. RPC outages return exit 6, including during browser login, without
removing the saved session or requesting another login. A new browser delegation is
validated once, then saved with its validated expiration. Invalid or revoked saved
sessions, including ones that exceed the RPC-call budget, require a new login. Validation is limited to
10 chain links, 16 RPC calls and 15 seconds; each RPC request has a 5-second timeout.
