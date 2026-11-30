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
- `@hud-host` and `@shop-host` point to this folder. Its own `play` and `play-shared` Vitest projects replace those of `apps/ui3`, with the same compiler profile and harness.
- It reaches the Shop code it shares with the web Shop through `@ui/*` until that code moves to `library/`.
- It is not an input of the Explorer's end-to-end suite, which drives the web build of `react-web`.
- Ownership stays with `@decentraland/web-applications`, through an `ownership.json` area for this path that takes precedence over the Explorer client area that covers `apps/bevy-explorer`.

## Consequences

- The [web application standards](../web-app-standards.md#scope-and-relation-to-the-contributor-guides) gain a named exception: this host's wiring lives outside the app that owns the route, while the route modules stay in Sites.
- `apps/` holds code that another app compiles: Sites builds `apps/bevy-explorer/src/play`, and `apps/bevy-explorer` does not build it.
- A change to the host alone does not select the Explorer's CI lanes. It does rebuild the Sites image.
- When the move lands, it applies this text to the repository's agent instructions (`AGENTS.md`), so that they describe the tree as it is:
  - Scope, item 3: "`/play`: Explorer (`rendering/bevy-explorer`), HUD (`library/ui/apps/hud`, `library/explorer-core`), its Sites web host (`apps/bevy-explorer/src/play`), desktop packaging (`apps/bevy-explorer`);"
  - Self-contained, public tree: "`rendering/bevy-explorer/source` is its own workspace; integration lives in `apps/bevy-explorer`, including the Sites `/play` web host (`src/play`), which Sites compiles."
  - UI standards: "(including the Play HUD in `apps/bevy-explorer/src/play/`)".

### Design feasibility

Verdict: **READY**, on two conditions ([design feasibility gate](../design-feasibility.md)). The outcome is that `/play` serves, builds and tests the same host from its new path, with the same CI coverage.

| Scope | Platforms |
| --- | --- |
| Covered | Sites `/play` (dev server and the Nix image), the host's unit tests and the shared HUD tests against it, the Explorer's CI selection |
| Not affected | the `react-web` host, the desktop app, the CDN web Explorer |

Counterexamples if the folder moves before CI knows the path, each with CI green:

- `IMAGES_INPUTS` in `tooling/bevy-ci.py` lacks the path, so a change to the host alone on `main` does not rebuild the Sites image, and the deployed `/play` keeps the old host.
- The push paths and the install and test steps of `.github/workflows/development.yml` lack it, so the host's tests stop running.
- The selector in `tooling/bevy-ci.py` sends an unknown `apps/bevy-explorer/*` path to its fallback branch (every lane, the native matrix and the scenes), and `LINUX_ONLY` in `tooling/dev-ci.py` lacks it, so every host change also runs the macOS Rust job.

Conditions to proceed:

1. A CI wiring change lands before the move: the path in the selectors, the Sites image inputs, the development workflow and the ownership area, with selector tests for a host path.
2. The move's test-file set is unchanged: `vitest list --filesOnly` for the `play` and `play-shared` projects on the base and the head, with the path prefix rewritten, gives an empty diff.
