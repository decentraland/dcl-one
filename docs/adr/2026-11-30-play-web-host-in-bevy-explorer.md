# ADR: The /play web host lives in `apps/bevy-explorer`

- Status: Accepted
- Date: 2026-11-30
- Amends: [Shared Explorer HUD UI](2026-11-10-shared-explorer-hud-ui.md), [library/ui is the single source of UI components](2026-11-24-library-ui-single-source.md) (its bullet that moves the `/play` host to the app that owns the route)

## Context

The Explorer's HUD has two hosts ([ADR](2026-11-10-shared-explorer-hud-ui.md)). `rendering/bevy-explorer/source/react-web` builds it for the desktop app and the CDN web Explorer. `apps/ui3/src/play` builds it for Sites under `/play`: the entry points (`App.tsx`, `mount.tsx`), the host modules behind `@hud-host` and `@shop-host` (`host.ts`, `shopHost.ts`), the engine launch and other libraries (`lib/`), the shell (`shell/`) and the global styles (`styles/`). Sites' route modules (`apps/sites/src/routes/routes/play.tsx` and `play_.app[.]html.tsx`) import the shell and the app document from it through `@ui/play/*`. The host keeps the compiler profile and test harness of `react-web` (`apps/ui3/tsconfig.play.json` and the `play` and `play-shared` Vitest projects of `apps/ui3/vitest.config.ts`), and `play-shared` runs the shared HUD's tests against this host.

`apps/ui3` is not a destination for code and is being emptied ([ADR](2026-11-24-library-ui-single-source.md), [web application standards](../web-app-standards.md#scope-and-relation-to-the-contributor-guides)), so the host has to move. The host is Explorer integration: it launches the engine and implements the HUD's host contract. The repository already places Explorer integration in `apps/bevy-explorer`.

## Decision

- The Sites Explorer host (`App.tsx`, `mount.tsx`, `host.ts`, `shopHost.ts`, `lib/`, `shell/`, `styles/` and its tests) moves as one folder to `apps/bevy-explorer/src/play`.
- The `/play` route modules stay in Sites. Sites compiles the host through aliases.
- The folder is a standalone pnpm package: its own `package.json` and lockfile, pinned to the versions Sites uses, with its own `tsconfig.json` and `vitest.config.ts`. It is not a member of the end-to-end suite's workspace. Its tests run against its own install; Sites compiles it with Sites' packages.
- `@hud-host` and `@shop-host` point to this folder. The package's `play` and `play-shared` Vitest projects replace those of `apps/ui3`, with the same compiler profile and harness.
- It reaches the Shop code it shares with the web Shop through `@ui/*` until that code moves to `library/`.
- It is not an input of the Explorer's end-to-end suite, which drives the web build of `react-web`. The end-to-end and scenes workflows exclude `apps/bevy-explorer/src/play/**` from their `apps/bevy-explorer/**` triggers.
- Ownership stays with `@decentraland/web-applications`, through an `ownership.json` area for this path. CODEOWNERS uses the last matching line and `tooling/owners.py` writes areas in file order, so the area comes after `explorer-client`, which covers `apps/bevy-explorer`.

## Consequences

- The [web application standards](../web-app-standards.md#scope-and-relation-to-the-contributor-guides) gain a named exception: this host's wiring lives outside the app that owns the route, while the route modules stay in Sites.
- `apps/` holds code that another app compiles: Sites builds `apps/bevy-explorer/src/play`, and `apps/bevy-explorer` does not build it.
- A change to the host alone still starts the Explorer CI workflow, which runs on every pull request and on `main` pushes under `apps/bevy-explorer/**`. Its selector picks no Explorer lane for the host path, and on `main` it selects the Sites image build. The end-to-end and scenes workflows do not start.
- When the move lands, it applies this text to the repository's agent instructions (`AGENTS.md`), so that they describe the tree as it is:
  - Scope, item 3: "`/play`: Explorer (`rendering/bevy-explorer`), HUD (`library/ui/apps/hud`, `library/explorer-core`), its Sites web host (`apps/bevy-explorer/src/play`), desktop packaging (`apps/bevy-explorer`);"
  - Self-contained, public tree: "`rendering/bevy-explorer/source` is its own workspace; integration lives in `apps/bevy-explorer`, including the Sites `/play` web host (`src/play`), which Sites compiles."
  - UI standards: "(including the Play HUD in `apps/bevy-explorer/src/play/`)".

### Design feasibility

Verdict: **READY**, on two conditions ([design feasibility gate](../design-feasibility.md)). The outcome is that `/play` serves, builds and tests the same host from its new path, with the same CI coverage.

| Scope | Platforms |
| --- | --- |
| Covered | Sites `/play` (dev server and the Nix image), the host's unit tests and the shared HUD tests against it, the CI selection of the Explorer, Sites, gateway and frontend jobs |
| Not affected | the `react-web` host, the desktop app, the CDN web Explorer |

Counterexamples if the folder moves before CI knows the path, each with CI green:

- `IMAGES_INPUTS` in `tooling/bevy-ci.py` lacks the path, so a change to the host alone on `main` does not rebuild the Sites image, and the deployed `/play` keeps the old host.
- The push paths and the install and test steps of `.github/workflows/development.yml` lack it, so the host's tests stop running.
- The selector in `tooling/bevy-ci.py` sends an unknown `apps/bevy-explorer/*` path to its fallback branch (every lane, the native matrix and the scenes), and `LINUX_ONLY` in `tooling/dev-ci.py` lacks it, so every host change also runs the macOS Rust job.
- `GATEWAY_HUD_INPUTS` in `tooling/bevy-ci.py` and `infra/gateway/tests/explorer_routes.py` name `apps/ui3/src/play/lib/baseDomain.ts`, so a change to the host's base domain no longer selects the gateway Test Suite.

Counterexamples if the move leaves a hardcoded `apps/ui3/src/play` behind: the Sites image's file set (`infra/packages/sites.nix`) holds `apps/ui3/src` and not the new folder, so the image lacks the host; the Sites aliases, `server.fs.allow` and `tsconfig.json` paths fail to resolve it.

Conditions to proceed:

1. A CI wiring change lands before the move. It adds the host path to `tooling/bevy-ci.py` (a branch that selects no lane, and `IMAGES_INPUTS`), to `LINUX_ONLY` and `FRONTEND_ROOTS` in `tooling/dev-ci.py`, to the frontend selection of `tooling/ci-local.py` (`UI3_SOURCES` covers it today through `apps/ui3/*`), to the push paths of `.github/workflows/development.yml`, and to the exclusions of the end-to-end and scenes workflows, plus the ownership area. Acceptance check: selector tests with a host path select no Explorer lane, no scenes and no macOS job, and select the Sites image on `main`; `tooling/owners.py --check` passes.
2. The move leaves no build, test or CI selection input on the old path, and keeps the same tests. Acceptance checks:
   - `rg 'apps/ui3/src/play'` over `apps/sites`, `infra`, `tooling` and `.github` finds nothing; this covers the Sites aliases and `tsconfig.json` paths, `server.fs.allow`, `infra/packages/sites.nix`, `GATEWAY_HUD_INPUTS` and the gateway route test.
   - The Sites build and `nix build .#sites` pass, with the same `/play` chunks.
   - `vitest list --filesOnly` for the `play` and `play-shared` projects on the base and the head, with the path prefix rewritten, gives an empty diff.
