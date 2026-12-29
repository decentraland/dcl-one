# Gotchas

Hard-won traps that reading the code does not reveal. Testing-specific ones live in [`testing-standards.md`](testing-standards.md).

## `packages/asset-packs/packs/**` is type-checked by nothing

`tsconfig.lib.json` includes only `src`, so the smart-item scene sources under `packs/` sit outside every type gate — `make typecheck` and `make build-asset-packs` both pass without looking at them, and the build's `Type checking completed without errors` refers to `src` alone (`tsc --listFiles` confirms zero `packs/` files in the program). Verify an edit there by other means: a repo-wide reference count for anything removed, plus a standalone `tsc --noEmit --noResolve --jsx react --jsxFactory 'ReactEcs.createElement' <file>` parse.

## A tab that loads several requests shows nothing from them until all settle

Coming back to a Redux-backed tab renders the data cached from the last visit while its requests run again. If the requests start one after another, or the tab renders each part as soon as its own state exists, that stale data flashes and then disappears (the Creator Fund Payouts email and wallet cards did exactly this before the error state). Start the requests together (`Promise.all`, or dispatch every thunk at once) and gate the dependent UI on all of them settling. A spec that only covers the first load misses it, so test leaving the tab and coming back.

## Changing a value in `DEFAULT_CONFIG` does nothing for existing installs

`mergeConfig(existingConfig, defaultConfig)` merges the stored config over the defaults, so **stored values win**, and `getConfigStorage` persists the *whole* default settings object on first launch. Every existing machine therefore already has a literal value on disk for every non-optional setting, and editing `DEFAULT_CONFIG` only reaches brand-new configs. To change a default for the installed base, add a one-time fix-up in `getConfigStorage` (`promoteAiAssistantSetting` is the worked example) plus a marker so it cannot re-run and silently revert the user's later choice — optional marker fields are declared on `AppSettings` but deliberately left **out** of `DEFAULT_CONFIG`, so "absent" means "not yet done" (`optimizerConsentAcknowledged`, `aiAssistantPromoted`).

Any such fix-up must mutate **`mergedConfig.settings`**, never `existingConfig.settings` — mutating it makes both sides of the `JSON.stringify` write guard agree, so nothing reaches disk and the fix-up re-runs every launch. Only a test asserting `setAll` was called can catch this; one asserting the returned object passes straight through it.

## The userData directory is `creator-hub`, not the product name

Electron derives `app.getPath('userData')` from the bundled `package.json`, which has a `name` (`creator-hub`) and no `productName`. `productName` in `electron-builder.cjs` names only the installer and app bundle; it never reaches that `package.json`. So dev runs and packaged builds alike use `creator-hub`:
- Settings: `~/Library/Application Support/creator-hub/Settings/config.json` on macOS, `%APPDATA%\creator-hub\…` on Windows.
- `electron-log`: `~/Library/Logs/creator-hub/main.log` on macOS, `%APPDATA%\creator-hub\logs\main.log` on Windows. Point Windows users there when asking for logs.

Looking in a `Decentraland Creator Hub` folder inspects a directory the app never touches.

## Redux state freeze + in-place mutating helpers

Redux Toolkit auto-freezes state via Immer (the `createSlice` default). Helpers that mutate objects in place (e.g. asset-packs' `deepReplaceAssetPath` / `substituteAssetPathInComposite`) throw `TypeError: Cannot assign to read only property` — or fail silently — when passed payloads read from Redux. Deep-clone (`structuredClone(x)`) at the boundary before passing Redux-sourced data to any mutating helper. Symptoms when missed: writes silently no-op, original placeholder tokens (e.g. `{assetPath}/...`) survive into the engine.

## Asset-pack composite placeholders must resolve before the engine serializes

Asset-pack `composite.json` files encode references as portable placeholders: paths as `{assetPath}/...`, ids as `{self}` / `{self:Component}` / `{N:Component}`, and `SyncComponents.componentIds` as component-**name** strings (e.g. `"asset-packs::States"`). Each must be resolved to a concrete value before the runtime engine serializes the component. The runtime `core-schema::Sync-Components` `componentIds` schema is `Array(Int64)`, so an unresolved name reaching it makes the CRDT serializer throw `SyntaxError: Cannot convert <name> to a BigInt` every tick. Resolution lives in two places: the Inspector resolves names→ids on ingest (`add-asset`'s `parseSyncComponents`); the SPAWN_ENTITY runtime path resolves post-`Composite.instance` in `add-child.ts` (`remapSyncComponentIds`, beside the `{self}` id/trigger remap). When adding a placeholder-bearing field — or debugging a `Cannot convert … to a BigInt` serialize crash — ensure both paths resolve it.

## Trying an unpublished Bevy engine in the editor

The inspector serves the engine from the pinned `@dcl-regenesislabs/bevy-explorer-web` package, copied into `public/bevy-engine/` by `scripts/copy-bevy-engine.ts` on every build. To try engine changes no package has yet, build the web engine in `rendering/bevy-explorer/source` with `just wasm`, which writes `deploy/web/engine/` (a bare `wasm-pack build` leaves out the scene runtime's `pkg-guest` and `pkg-rewrite`; the copy refuses a build missing any file its engine loads) and point the copy at it: set `BEVY_ENGINE_DIR`, or write the folder's path into `packages/inspector/bevy-engine.local` (gitignored; a relative path is read from `packages/inspector`). The copy then lays that folder's `engine/` over the package's, keeping the package's other files, and prints a warning on every build. Delete the file to go back to the pinned engine. QA and everyone else still get the pinned package, so an editor feature that needs a new engine command must ask whether the engine has it. Without it, everything that can work without the command keeps working, and what can't is refused with a message that says so, as opening a blueprint is (`canShowStage` in `lib/renderer/bevy/forward-edits.ts`). A second way to do the same thing is not required.

## GLB image URIs with `..` need bevy-explorer ≥ `7546497`

The optimizer's shared sidecar folder makes GLBs reference textures through `../` URIs. Bevy explorer builds before decentraland/bevy-explorer commit `7546497` ("Resolve glTF texture and buffer uris against the content map", engine package `0.1.0-34847389052.commit-7546497`) joined such a uri onto the gltf's parent with `Path::join`, which keeps `..`, so the content-map lookup missed and models rendered with only their emissive map; Unity always normalized. The inspector pins the engine in `packages/inspector/package.json`; if that symptom reappears, the pin is stale — the fix belongs in the explorer, not in relocating textures beside each model (that was tried, and it forfeits cross-folder dedup).

## `~system/CommsApi` `consumeMessages` returns a bare array

`consumeMessages({ topic })` resolves to a **bare array** of `{ sender, data }`, not the `{ messages: [...] }` wrapper its TypeScript type implies (the explorer's `CommsApiWrap.ConsumeMessages` serializes a raw JSON array). Destructuring `const { messages } = await consumeMessages(...)` yields `undefined` and throws on `.length` — and inside a `try/catch` that silently drops every message with no error. Read it as an array, tolerating both shapes: `Array.isArray(res) ? res : (res?.messages ?? [])`.

## A branch can track `origin/main`, so `git push` needs an explicit refspec

If `git status -sb` shows `## <branch>...origin/main`, the branch's upstream is main, and a bare `git push` — especially `git push --force-with-lease` — targets **main**. Push with `git push origin <branch>`, and pin a lease to a known SHA (`--force-with-lease=<branch>:<sha>`): the bare form trusts a remote-tracking ref that a background fetch can silently advance.

## The inspector's Node bundle must not `require` dev-only packages

`dist/tooling-entrypoint.js` (the package `main`) is loaded by `@dcl/sdk-commands`, which installs only the inspector's `dependencies`. `build-externals.js` leaves every package in the inspector's dependency tree external — dev dependencies included — so a value import of a devDependency reachable from `src/tooling-entrypoint.ts` becomes a runtime `require` that fails downstream (js-sdk-toolchain's playground build: `ERR_MODULE_NOT_FOUND …/@dcl/ecs-math/dist/Quaternion`). Code reachable from that entrypoint (e.g. `lib/renderer/reverse-channel.ts` → `snap-manager.ts`) imports Babylon by subpath (`@babylonjs/core/Maths/math.vector`, ~68 KB) — the package root drags the whole engine (~5 MB) into the bundle — and any ESM devDependency it needs goes on `esmModulesToBundle`. `src/tooling-entrypoint.spec.ts` guards `@babylonjs/*` and `@dcl/ecs-math`. Every package that stays external in a published file (`dist/tooling-entrypoint.js`, `dist/ansi-entrypoint.js`) is in the inspector's `dependencies`. `src/tooling-entrypoint.spec.ts` checks this for the tooling entry: a new external import needs its `dependencies` entry, or its package in `esmModulesToBundle` (as `mitt` and `fp-future`, which the bundled `@dcl/mini-rpc` requires). A package that has ES modules only (as `@noble/hashes`) is also in `esmModulesToBundle`: the entry is CommonJS, and Node 22 before 22.12 cannot `require` an ES module. The same spec checks this.

## Electron response headers must be overridden case-insensitively

`session.webRequest.onHeadersReceived` rebuilds the whole response header block from the object the handler returns, writing one line per key with **no case-insensitive de-duplication** — and it keys `details.responseHeaders` by the _wire_ casing, which is lowercase over HTTP/2 (what every CDN in front of `decentraland.org` speaks). So `{ ...details.responseHeaders, 'Cross-Origin-Embedder-Policy': [...] }` does not replace the response's own header, it **appends a second one**. Chromium joins duplicates (`credentialless, credentialless`), fails to parse the structured field and falls back to `unsafe-none` — an injection that reads correctly while having no effect at all. A duplicated `Access-Control-Allow-Origin` is rejected outright. Drop every casing of a name before setting it (`setHeader` in `main/src/security-restrictions.ts`), and assert header counts **case-insensitively** in tests — a same-case lookup cannot see the duplicate, which is why the #1456 suite passed while the bug shipped. Symptom when missed: #1485, the GLB import spinner never resolving with no error in the UI or Sentry.

## Weekly D7 retention publishes cohorts that are still settling

creators-data's export has no maturity gate on `d7_retention_rate_weekly`: a cohort less than 14 days old (measured against the snapshot's `exportedAt`, never `Date.now()`) shows the returns counted so far, often 0. The adapter flags those points `settling`, and `TimeSeriesChart` draws them dotted. D3 weekly and churn weekly are gated upstream and never settle.
