# Creator Hub

## Project Overview

Decentraland Creator Hub is a monorepo (a pnpm workspace) with three packages:

- **`@dcl/asset-packs`** (`packages/asset-packs`) — Curated 3D assets and Smart Items for Decentraland scenes. Publishes to npm.
- **`@dcl/inspector`** (`packages/inspector`) — Web-based 3D scene inspector using Babylon.js and Redux/Redux-Saga. Publishes to npm.
- **`creator-hub`** (`packages/creator-hub`) — Electron desktop app (main/preload/renderer architecture) with React + Redux Toolkit frontend. The renderer builds its UI from its atoms (`renderer/src/atoms`, imported as `/@/atoms/*`) and CSS Modules.

Dependencies flow: `asset-packs` → `inspector` → `creator-hub` (each depends on the previous via `file:` links).

Install, run and test with pnpm, at the version the root `package.json` pins (`corepack enable` provides it). `pnpm-workspace.yaml` holds the workspace's install settings; `packages/inspector/agents/bevy` is a separate project with its own lock and settings. The two published manifests (`packages/asset-packs`, `packages/inspector`) carry no `packageManager` and no `workspace:` range, so the packed `package.json` is the one in the tree. Their own scripts chain with `pnpm run`.

A fourth, private package `@dcl/zip-extract` (`packages/zip-extract`) provides the zip reader (`index.js`) and writer (`write.js`). An `extract-zip` override in both `pnpm-workspace.yaml` files points `@dcl/sdk-commands` at the reader. The reader makes no link and writes only below the target folder.

## Common Commands

### Setup

```bash
make init          # Full setup: clean, install deps, protoc, build all
```

### Build

```bash
make build                # Build all packages (order: asset-packs → inspector → creator-hub)
make build-asset-packs    # Build only asset-packs
make build-inspector      # Build only inspector
make build-creator-hub    # Build only creator-hub
```

### Development

```bash
cd packages/creator-hub && pnpm run start    # Electron app in watch mode
cd packages/inspector && pnpm run start      # Inspector in watch mode
cd packages/asset-packs && pnpm run start    # Asset packs dev server (port 8001)
```

### Testing

```bash
VITEST_MAX_WORKERS=2 make test                                          # Unit tests for all packages (vitest)
make test-e2e                                                           # E2E tests (Playwright) for inspector + creator-hub

# Per-package tests
cd packages/creator-hub && VITEST_MAX_WORKERS=2 pnpm run test:unit      # All unit tests (main, preload, renderer, shared)
cd packages/creator-hub && VITEST_MAX_WORKERS=2 pnpm run test:main      # Main process tests only
cd packages/creator-hub && VITEST_MAX_WORKERS=2 pnpm run test:renderer  # Renderer tests only
cd packages/creator-hub && VITEST_MAX_WORKERS=2 pnpm run test:shared    # Shared tests only
cd packages/inspector && VITEST_MAX_WORKERS=2 pnpm run test             # Inspector unit tests
cd packages/inspector && pnpm run test:e2e                              # Inspector E2E tests
```

**Note:** run vitest through the package scripts, from inside the package, capped with `VITEST_MAX_WORKERS=2` and one run at a time, as the commands above do (`docs/testing-standards.md` → "Run vitest capped"). From the repo root, vitest sweeps up every workspace's specs without their per-package configs and reports mass failures that are cwd artifacts. For a direct call use the launcher: `node ../../scripts/rolldown.js vitest run …` (Creator Hub: `-r <layer>`, since its vitest configs live in each layer folder).

Test-run traps (type-check gaps in `.spec.ts`, mocking `os.homedir()`, the `atScale.spec.tsx` timeout, the missing `.electron-vendors.cache.json` in a fresh worktree, inspector Playwright setup, fake agent CLIs and screenshots of the built app): read `docs/testing-standards.md` → "Local run traps" before running or writing tests here.

### Code Quality

```bash
make lint          # oxlint across all packages
make lint-fix      # oxlint autofix
make lint-packages # One version of each dependency across the workspace manifests
make format        # Prettier check
make format-fix    # Prettier write
make typecheck     # TypeScript type checking across all workspaces
```

**Note:** `lint`, `lint:fix`, `format` and `format:fix` are root-only scripts: run them **from the repo ROOT**; running them inside `packages/inspector` fails with a missing-script error (the package defines no lint or format script). `make lint-packages` runs `scripts/check-dep-versions.js`, which fails when two workspace manifests give one dependency different versions in `dependencies` or `devDependencies`; it does not compare peer ranges, and no creator-hub workflow runs it.

**Note:** formatting and lint run only when you run them and in CI. Before committing, run `make format-fix` and `pnpm run lint:fix` from the repo root, or the `lint` workflow fails the PR. Stage explicitly (`git add -- <paths>`, never `git add .`/`-A`) and confirm with `git show --name-only --format="" HEAD`, which matters most when two agents share one working tree.

**Note:** `make typecheck` covers only what a tsconfig's `include` names, so a new top-level source directory is typechecked by nothing until it gets its own tsconfig plus a `typecheck:*` script chained into the package's `typecheck`. Details and traps: `docs/testing-standards.md` → "Typecheck coverage".

### Protocol Buffers

Proto files live at `packages/inspector/src/lib/data-layer/proto/`. After modifying `.proto` files:

```bash
make protoc        # Regenerate TypeScript from .proto files
```

## Architecture Notes

### Creator Hub (Electron)

- **main/** — Electron main process (Node.js). Manages scenes, runs local servers, handles IPC.
- **preload/** — Preload scripts bridging main↔renderer via contextBridge.
- **renderer/** — React SPA with Redux Toolkit, `react-router`, `react-intl` for i18n. Tokens are in `renderer/src/themes` (`theme.css`, `ui3-bridge.css`). The app root has no theme provider.
- **shared/** — Shared types and utilities used across main/preload/renderer.
- Build tool: Vite for all three layers.
- **Every inspector-iframe RPC channel must share `initRpc`'s transport.** `AuthenticatedMessageTransport` (`renderer/src/modules/rpc/transport.ts`) is what checks sender and origin on inbound messages — `@dcl/mini-rpc`'s own `MessageTransport` uses its `origin` argument only as the `postMessage` target, not as a filter. `initRpc` builds ONE instance and hands it to every channel (`StorageRPC`, `SceneRpc*`, `CodeParserRPC`), so a new channel inherits the check for free. Constructing a fresh transport for a new channel silently opens an unauthenticated path beside the hardened ones.
- **`AuthServerProvider`'s chain id is virtual** (`renderer/src/lib/auth.ts`). `wallet_switchEthereumChain` only stores it. It picks the RPC for `eth_call` and the other read-only methods, which go straight to a public client without opening the auth dapp, and it is what `eth_chainId` and `net_version` return. Relay requests (`eth_sendTransaction`, signatures) carry no chain id, because the auth server doesn't accept one yet; see the `@todo` on `createRequest`.

### Inspector

- **A new data-layer RPC method is missing on the host until `@dcl/inspector` ships.** Under a WS realm (the Bevy editor, `sdk-commands start --data-layer`) the host side of `rpc-methods.ts` is the PUBLISHED inspector bundled in `@dcl/sdk-commands`, not the one in this tree; only the in-iframe local data layer runs the current code. A client call to a method the old host lacks rejects, so give it a fallback onto methods every host has (`lib/data-layer/remove-assets.ts` → `removeAsset` per file is the worked example) rather than assuming it exists.
- **Codegen safety (UI Designer splices):** when emitting author-controlled strings into generated/spliced TS source, escape BOTH positions — _values_ via proper string-literal escaping and _identifiers_ (variable/prop/callback names) via the `isValidIdentifier` gate (`lib/sdk/operations/validators.ts`). Raw `"${name}"` interpolation is an injection / build-break vector.
- **Bevy editor hot-reload is decided by file names, not by timing.** Creator Hub main relays the bundler's per-file log lines and the inspector reloads only when a cycle names a source file it did not write itself (exceptions: an edit of a component the scene uses but the forward bridge doesn't send, such as a script, a smart item component or a tag, which waits for Run while the scene is stopped, and the undo of a delete). Do not reintroduce a "recent local edit" quiet window: the autosave→rebuild→notify chain races any window.

`docs/inspector-gotchas.md` covers the data layer (old-host fallbacks, the undo window), what the standalone inspector can and cannot show, the UI Designer (code-as-source parser and splices, state convention, canvas commits and CSS defaults, MobileHUD, platform checks, driving it from browser automation), where editor state persists (`inspector::` components, `.editor/project.json`), the Bevy editor (reload, input, mute, engine state on a frozen scene) and tree rows. Read it before touching or testing any of these, `agents/bevy` or `build.js`. The Node bundle (`build-externals.js`, `src/tooling-entrypoint.ts`) is in `docs/gotchas.md`.

### Asset Packs

- Runtime built with `@dcl/sdk-commands` (SDK7 scene).
- **Give each `git worktree` its own `pnpm install --frozen-lockfile`; never symlink `node_modules` or its entries.** `make build-asset-packs` does not install: its `build:js` is `sdk-commands build --skip-install`. Without the flag, `sdk-commands build` runs `npm install` when `packages/asset-packs/node_modules` is missing or empty, which a clean pnpm install leaves it. A symlinked tree resolves the workspace links (`@dcl/inspector -> ../../packages/inspector`) into the main checkout's packages, so tests silently run against the wrong code.
- TypeScript library (`dist/`) + catalog.json + binary assets (`bin/`).
- Scripts for validating, uploading to S3, and downloading assets.
- Public API is exported via `src/definitions.ts` (built to `dist/definitions.js`, the package `main`). Cross-package VALUE imports from `@dcl/asset-packs` in the inspector only resolve after rebuilding asset-packs (`make build-asset-packs`). This also affects the inspector's **vitest unit tests**, which import the built `@dcl/asset-packs` — a source edit in asset-packs won't be seen (in imports, typecheck, or tests) until rebuilt. `pnpm run build:lib` (in `packages/asset-packs`) is the minimal/fast rebuild to refresh `dist/`.
- **Raise a smart item's version whenever you change anything in its folder** (`packages/asset-packs/packs/smart_items/assets/<item>`: script, model, sound, thumbnail or JSON). Set `version` in both `data.json` and `composite.json` to one more than `main` has, once per pull request; a new item starts at 1. `python3 tooling/smart-item-version-check.py`, run from the dcl-one root, checks it against `origin/main`; CI runs it (`smart item versions`) on a pull request that changes a smart item's files, and on every push to `main`.

Smart-item details (`minSdkVersion`, update offers and how script params carry over, `// DO NOT REMOVE` comments, shared helpers in `@dcl/asset-packs`, type-checking and testing scripts): `docs/smart-items.md`. Read it before editing a smart item or moving asset-packs exports.

## CI / GitHub Actions

Workflows are `.github/workflows/creator-hub-*.yml`, entered through `creator-hub-ci.yml`. Rules that always apply:

- **A reusable workflow's `needs:` can only reference jobs in the same file.** Cross-workflow ordering is expressed in `ci.yml` (e.g. `tests: needs: [build]`).
- **Do NOT add `e2e` to `drop_pre_release`'s `needs`.** `ci.yml`'s `result` job (check name `Creator Hub CI`, the required status check) needs every job and fails if any failed or was cancelled; don't drop a job from its `needs`, or that job silently becomes optional. On a pull request it leaves out e2e, which reports only through the `Creator Hub e2e` status.
- **Pin every action to a full commit SHA**, first-party `actions/*` included, with a trailing `# vX.Y.Z` comment (dcl-one's convention; reuse the SHAs other dcl-one workflows already pin). A third-party action also needs a line in `tooling/repo-actions-policy.sh` before it can run. `upload-artifact` (v7) and `download-artifact` (v8) are independently versioned but artifact-format-compatible across v4+.
- **Lint workflows with `actionlint`, not the JS toolchain.** `make format`/`make lint`/`make test` do not cover `.github/**` YAML. `actionlint` mis-lints composite `action.yml` files: validate those with a YAML parser.
- **Don't re-add dmg to the dry-run path.** `mac.target` in `electron-builder.cjs` is `DRY_RUN`-gated (zip-only on a dry run, `dmg + zip` on a release); PR builds are unsigned.

The rest — build-once caching, e2e selection and the `Creator Hub e2e` status, the `ci:*` labels, `[e2e-diag]` logs, mac signing paths, releases and promotion, AWS roles and secrets, LFS, build-target self-provisioning — is in `docs/ci.md`. Read it before editing a `creator-hub-*` workflow, a `.github/actions/creator-hub-*` action, `e2e-selection.json`, `tooling/creator-hub-ci.py`, `electron-builder.cjs`, a `Makefile` build target or an S3 upload script, before debugging a failed CI or e2e job, and before releasing or promoting a build.

## Code Style

- **oxlint**: the rules are in `.oxlintrc.json`. `typescript/consistent-type-imports` is enforced (use `import type` for type-only imports). To turn a rule off for one line, write an `oxlint-disable-next-line <rule>` comment with the rule name that `.oxlintrc.json` uses.
- **Lint scope**: `make lint` / `pnpm run lint` runs `oxlint --deny-warnings .` through the launcher (`scripts/rolldown.js`) over every `.js`, `.cjs`, `.ts` and `.tsx` file outside dot folders. Seven rules that oxlint enables by default are off in `.oxlintrc.json` because the tree has findings for them; turning one on surfaces a backlog. Before you "fix" an apparent violation: smart-item sources under `packages/asset-packs/packs/` use an `@jsx ReactEcs.createElement` pragma the linter cannot see, so the factory import reads as unused (deleting it breaks the build); the React hooks rules are off, so a `react-hooks/*` disable directive suppresses nothing; oxlint ignores `/* eslint-env */`, so a file that needs other globals gets an `env` override in `.oxlintrc.json`. Semicolons, quotes and trailing commas are Prettier's alone.
- **Prettier**: `.prettierrc` is the contract — follow it, don't infer style from surrounding code. The `pnpm run format` glob is only `**/*.{js,ts,tsx,json}`: CSS is configured (double quotes) but never checked, so stylesheets drift and a passing `pnpm run format` says nothing about them.
- **Import order**: a convention that no lint rule checks. React first, then `@dcl/*`, then internal, then relative.
- **Component-directory barrels**: inspector component directories use a per-directory `index.ts` barrel (`export { X } from './X'`) — nearly all of them follow this. Add one when creating a component; don't strip these barrels for file-count reduction — it breaks the established convention.
- **Unused vars**: prefix with `_` (e.g., `_unused`).
- **Comments**: code must be self-explanatory (clear names, small functions). Do NOT write comments that only restate what the next line does — delete them. Keep only comments that add value the code can't convey: the non-obvious _why_ (rationale, trade-off, gotcha, bug/constraint reference), invariants, or warnings.
- **Module type**: the root and `packages/creator-hub` are ESM (`"type": "module"`). `packages/asset-packs` and `packages/inspector` set no `type` and `packages/zip-extract` is `commonjs`, so a plain `.js` Node script there uses `require`.
- **Node version**: >=24 (`engines` in the root `package.json`).

## Component styles

Component styles in dcl-one are CSS Modules (`Component.module.css`), per [`docs/ui-standards.md`](../../docs/ui-standards.md); `tooling/ui_standards.py` rejects a `styled` import. No package in this workspace installs a CSS-in-JS library.

## Gotchas

Guardrails that always apply; the rest is in `docs/gotchas.md`.

- **`DEFAULT_CONFIG` changes reach only new installs.** `mergeConfig` lets stored values win. To change a default for the installed base, add a one-time fix-up in `getConfigStorage` (`promoteAiAssistantSetting` is the example) plus a marker that stops it from re-running and reverting the user's later choice. Declare the marker as an optional field on `AppSettings`, leave it out of `DEFAULT_CONFIG`, and mutate `mergedConfig.settings`, never `existingConfig.settings`.
- **Redux state is frozen.** `structuredClone` Redux-sourced data before passing it to a helper that mutates in place (`deepReplaceAssetPath`, `substituteAssetPathInComposite`).
- **Asset-pack placeholders must resolve before the engine serializes** (`{assetPath}/…`, `{self}`, `{self:Component}`, `{N:Component}`, and `SyncComponents.componentIds` as component names): in the inspector on ingest (`add-asset`'s `parseSyncComponents`) and in the SPAWN_ENTITY runtime path (`add-child.ts`'s `remapSyncComponentIds`). A new placeholder-bearing field needs both.
- **Override Electron response headers case-insensitively:** drop every casing of a name before setting it (`setHeader` in `main/src/security-restrictions.ts`), and assert header counts case-insensitively in tests.
- **A branch can track `origin/main`:** a bare `git push` then targets main. Push with `git push origin <branch>` and pin a lease to a SHA (`--force-with-lease=<branch>:<sha>`).

`docs/gotchas.md` also covers: `packs/**` type-checking, tabs that load several requests, the `userData` folder name (`creator-hub`), the unpublished Bevy engine in the editor, GLB `..` image URIs, `~system/CommsApi` `consumeMessages`, the inspector Node bundle and weekly D7 retention. Read it before touching those areas.

## Design handoff

- The UI is moving to dcl-one's [`library/ui`](../../library/ui) (`@dcl/one-ui`), a plain-CSS React UI. Today the renderer can import what `library/ui/apps/creatorHub.ts` exports (the tooltip and the LAND maps), and the inspector the icons and the tooltip. The rest builds on the atoms in `packages/creator-hub/renderer/src/atoms`; the inspector imports Button, Spinner and DclLogomark from there through its `@atoms` alias. Only our mapped tokens use ui3's names (`docs/DESIGN.md` → "Token naming"): many ui3 names are not defined here, and some shared ones carry different values (`--brand-dark`, `--r-card`, `--text`); ui3's values win when the UI moves. Until the move, `docs/DESIGN.md` documents the current inspector and Creator Hub.
- Owner: `dcl-designer-specialist` pulls frames into specs, syncs `docs/DESIGN.md` and the token blocks, and validates the render against Figma.
- On any Figma cue (a `figma.com` URL or the word "figma"), read [`.ai/skills/figma/SKILL.md`](.ai/skills/figma/SKILL.md) FIRST: it holds the design loop, the Figma MCP budget and the browser fallback. A `UserPromptSubmit` hook (`.ai/hooks/figma/hook.py`; its docstring says why `.claude/settings.json` wraps it in a shell `case`) fires the reminder when the session starts in `apps/creator-hub`.

## Skills

Read the relevant `.ai/skills/*/SKILL.md` when a task matches its domain: `figma` (above), `local-package-chain` (see Agents), `beautify-release-changelog` (release changelogs), `scene-template-repos` (batch edits across the 12 scene template repos). Only `web-design-guidelines` and the skills pinned in `skills-lock.json` are registered with Claude Code: on a fresh clone run `make install-skills` (the `skills` CLI version is pinned in the `Makefile`; bump it deliberately), which restores the lock into `.agents/skills/` (a folder Claude Code does not read), symlinks each skill into `.claude/skills/`, and links the vendored `web-design-guidelines` over any installed copy. Both folders are gitignored. To add a skill, run `pnpm dlx skills@1.7.0 add <source> --skill <name…> -a claude-code` (names space-separated; a comma-joined `a,b` matches nothing) and commit the updated lock. Install personal skills with `-g` so they stay out of the lock.

## Standards

Read the relevant standards doc when the task touches its domain:

- [`docs/coding-standards.md`](docs/coding-standards.md) — React patterns and antipatterns. Read when touching `TextField`, the tree `<Input>`, or building any component with a buffered value.
- [`docs/testing-standards.md`](docs/testing-standards.md) — how to write a test here, every testing gotcha (Vitest mocking, E2E patterns) and the local run traps. Read before writing or debugging any test. It names e2e scripts, helper files, exported functions and `data-testid` locators verbatim and nothing lints it against code, so changing a `test:e2e*` script, `e2e.yml`, or an `e2e/helpers/*` export updates this doc in the SAME commit.
- [`docs/DESIGN.md`](docs/DESIGN.md) — the design system for both UIs (Figma source, inspector `vars.css`, renderer `theme.css` and `ui3-bridge.css`). Read when writing or reviewing inspector or Creator Hub CSS/`.tsx` styling.
- [`docs/UIDesigner.md`](docs/UIDesigner.md) — the UI Designer (2D) mode: SDK gate and iframe params, testing it, UI files outside `src/ui/`, toolbar and tool modes, scene-run sync, multi-node move, mode persistence, screen inset and mobile preview, MobileHUD, canvas framing, codegen gotchas. Read when touching any of these or the 2D/3D switch.
- [`docs/session-recorder.md`](docs/session-recorder.md) — the AI assistant's session recorder (event contract, untrusted scene text and secrets, retention). Read when touching `lib/recorder/`, `main/src/modules/recording/`, or the recording controller.
- [`docs/translations.md`](docs/translations.md) — the languages of the Creator Hub and the scene editor. Read when adding or changing a text of either UI (a key in `en.json`; `t('…')` from `lib/i18n` in the inspector): run `pnpm run translate` in `packages/creator-hub` (or its `--export`/`--import`) in the same change, or a `locales.spec.ts` fails.
- [`docs/ci.md`](docs/ci.md), [`docs/gotchas.md`](docs/gotchas.md), [`docs/inspector-gotchas.md`](docs/inspector-gotchas.md), [`docs/smart-items.md`](docs/smart-items.md) — see the pointers in their sections above.

## Agents

Cross-package work has a dedicated agent per layer in `.claude/agents/`, loaded when the session starts in `apps/creator-hub`. `dcl-ch-feature-architect` orchestrates a change that spans layers; start it from `apps/creator-hub` as the session agent (`claude --agent dcl-ch-feature-architect`), since an @-mention leaves the parent session in control. The specialists — `dcl-asset-packs-specialist`, `dcl-inspector-specialist`, `dcl-creator-hub-specialist`, `dcl-sdk-toolchain-specialist`, `dcl-designer-specialist`, `dcl-creators-data-specialist` — also take single-layer work directly. The creators-data specialist owns the Analytics metrics backend, a separate repo: a metric name must be admitted there (`VALID_METRICS`) before Creator Hub's `METRIC_NAMES` can rely on it. The designer owns `docs/DESIGN.md` and the token blocks of `vars.css` and `theme.css`, and it brackets Figma-driven UI work: it writes the spec before the inspector or Creator Hub specialist implements, and it validates the render against Figma afterwards. Getting a local asset-packs/inspector build into js-sdk-toolchain and a Creator Hub-previewed scene follows one runbook, [`.ai/skills/local-package-chain/SKILL.md`](.ai/skills/local-package-chain/SKILL.md); change the procedure there, never inside an agent file. Each agent's "Traps" list is one-line reminders of gotchas documented in full in the docs above; when you change a gotcha, update its reminder line in the agent file too. A committed `PostToolUse` hook (`.ai/hooks/heartbeat/hook.py`) logs `dcl-*` agent tool calls to `~/.claude/heartbeats/creator-hub.log`; the architect uses it to check liveness.
