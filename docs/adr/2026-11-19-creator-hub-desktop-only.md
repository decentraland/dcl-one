# ADR: The Creator Hub ships as the desktop app only

- Status: Accepted
- Date: 2026-11-19

## Context

Sites served a web Creator Hub under `/create/*`: home, templates, a browser scene editor with
its scene list and drafts, publishing, World admissions, settings and storage, LAND and NAME
lists, metrics and scene analytics, tutorials, a data-sources ledger and a flow map. The desktop
app in `apps/creator-hub` ([ADR](2026-11-09-creator-hub-in-dcl-one.md)) covers the same scene,
World and LAND work, and scenes are no longer created or edited on the web.

## Decision

The Creator Hub is the desktop app. Sites keeps, under `/create`:

- the creators landing (`/create`) and its blog rail (`/create/latest-posts`);
- the wearable and emote collection pages and curation (`/create/collections/*`, `/create/curation`);
- `/create/preview`, the multiplayer preview other teams test with;
- the `/create/about` and `/create/claim-name` redirects.

Every other web Creator Hub page is removed, with the code, data readers, telemetry events,
public assets and APIs only it used (`/api/creator-hub/*`, `/api/screens/v1/create`).

- **Old links.** A `/create/*` path with no page, a removed one included, redirects to the `/create` landing. `/creator-hub/*` maps to the same `/create` path. The older `/create?projectUrl=` entry goes to `/download/creator-hub`. The current `dcl-scene-cli start` serves its companion page locally.
- **Builder links.** `/builder/scenes`, `/builder/worlds`, `/builder/pool`, `/builder/create-scene`
  and the scene editor go to `/create`; `/builder/land` and `/builder/names` go to the account's
  assets (`/profile/me/assets`), and `/builder/land/:id` to that LAND's Shop manage page.
- **Site links.** Links that sent people to build or publish a scene, or to manage a World, go to
  `/download/creator-hub`: the navigation's Publish LAND, the profile's Manage World, the Shop's
  LAND, rental and NAME pages and, outside the mobile app, the NAME purchase's "Use it for your
  World". A NAME in the profile's assets opens its Shop token page.

## Consequences

- Sites has no web Creator Hub page for scene authoring or publishing. The Explorer still offers its experimental editor through [its editor host](../../library/explorer-core/features/editorHost/config.ts). That host loads the editor package and serves the companion scene through the Explorer. Changes to that contract involve the Explorer owners.
- Sites serves `/auth/native` for desktop Shell sign-in and the [scene CLI's deploy authorization](../../apps/dcl-scene-cli/src/start/deploy_rights.rs). The CLI polls `/internal/native-auth-relay` and verifies the browser's signed response.
- The `/create` pages use the Sites account. The in-world Shop retains its own host contract.
