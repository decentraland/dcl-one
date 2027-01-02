# dcl-one

`README.md` covers what this is and how to build, run and test it.

## Local tests

- Start with the regression for the behavior you changed. Use `make test-affected PLAN=1` to see the proposed tests and `make test-affected` to run them. Use `FILES='path/to/test'` for a focused run and `BASE=<PR base ref>` for committed changes. See [focused tests](docs/development.md#focused-tests).
- Check which consumers the selection misses, especially shared code, indirect imports, file readers, browser behavior and database contracts. Add focused tests for those paths and follow the area's required checks. Report what ran and what remains unverified.
- Limit local test workers and Cargo build jobs to two per invocation. Leave full suites to CI unless the user or a required check calls for one, or a specific investigation needs one. State the reason before running a full suite. Editing, committing or opening a PR alone requires no full local run.

## Agent work and commits

- Keep accepted architecture in `docs/adr/` and reusable instructions in this tree.
- This file holds only what every task needs. An area's contract goes in its `docs/ownership/` file, and a procedure in the doc or skill a pointer here names.
- Keep agent instructions and skills usable across LLM providers and models; omit provider-specific metadata files.
- Keep plans, briefs, handoffs, task reports and review evidence in ignored `.agent-work/`; follow `services/catalyst/docs/comms/README.md` for specialist reporting. `services/catalyst/docs/comms/plans/` and `.superpowers/` stay local too.
- Before committing, capture accepted public architectural choices in ADRs and check the staged paths for working documents and sensitive data.
- Never commit working documents unless the user asks.
- Tracked documentation must stand alone without local plans or private ledger exports.
- For tracked documentation, ADRs, agent instructions, comments and PR prose, apply the [public-prose rule](rendering/bevy-explorer/docs/guidelines/contributing.md#public-prose), including its pre-publication search.
- Make focused edits; preserve other agents' work. Leave `.github/workflows/` unchanged unless the request is about CI. If a change truly needs a workflow edit (for example a new build setting), put it in its own commit and name, in your summary and the PR description, each changed step and the request's need for it. When someone asks why a file outside the request changed, answer first: give that concrete need, or revert the file and say so.
- Before sending a behaviour change for review, and again before pushing a fix for a review finding, open and follow [change-ready](.claude/skills/change-ready/SKILL.md).
- When a change alters what a page, component or scene looks like, capture it yourself before you ask a question or finish: one pair of your branch and `main` at the same size for each view, look or window shape it changes, checked to show your change, attached to any question and included in the PR description. Build any mock data, fixtures or scripts needed only for those captures in a scratch worktree under `$TMPDIR`, and never commit them. If asked to remove capture-only files already added, remove them from the change and use scratch copies for the screenshots; complete that cleanup before unrelated investigation or scope questions. A preview link counts only when it serves your branch. If you cannot render it, say so and what you need; never promise captures later or leave them to someone else, and never ask someone to choose between visual options they cannot see.
- Top-level tool versions (toolchains and system tools) are pinned in `tooling/versions.toml`, per the [Windows tool versions ADR](docs/adr/2026-12-01-windows-tool-versions.md); library dependencies stay in each workspace's own manifest and lockfile. Consumers still repeat some of these versions; a version change updates those copies in the same change.
- When a build, test or tool fails because a tool is missing or at the wrong version: on Windows, run `make windoctor`, show the user the install commands it prints, and after the user approves them run `make windoctor-install DEPS=<tool> YES=1`; `YES=1` also runs the commands the wrapper prints for the Visual Studio C++ Build Tools, rustup and rust-script when one is missing; on Linux and macOS, use the Nix development shell (`nix develop`, [development](docs/development.md)).
- Before merging a PR or enabling auto-merge, follow [PR merge verification](docs/pr-merge-verification.md).

Open and follow the linked instructions when the case applies:

- Formal verification of LiveKit or networking decisions, or maintenance of their proof evidence:
  [verify-dcl-networking](.claude/skills/verify-dcl-networking/SKILL.md).
- Before writing a new Explorer engine feature or mechanism:
  [engine-design-note](.claude/skills/engine-design-note/SKILL.md). Before requesting the engine code
  owner's review: [engine-pr-ready](.claude/skills/engine-pr-ready/SKILL.md).
- An issue-based review of service availability or recovery across replicas:
  [service-reliability-reviewer](.claude/skills/service-reliability-reviewer/SKILL.md).
- Isolating `dcl-one` from upstream content, or an independent review of a proposed removal:
  [upstream-removal-specialist](services/catalyst/.claude/agents/upstream-removal-specialist.md), given to
  a fresh agent session (sessions started in `services/catalyst/` have the role registered).
- Proving or rejecting a claim about multiplayer behaviour against a running stack (a pull request that
  fixes a connection problem, a decision record, a bug report):
  [validate-multiplayer-claim](.claude/skills/validate-multiplayer-claim/SKILL.md).

## SDK test scenes

For every new public scene-facing Protocol or SDK feature, add or update a
[functional SDK test scene](tooling/sdk-scenes/README.md) in the same PR.
Exercise the public API, describe an action and its expected result, and add
assertions where the result is machine-readable. Run the example with the
changed SDK in Web Explorer. Link the scene and report what ran in the PR,
including any checks that could not run. For service-only protocol changes,
explain why a scene does not apply.

## Design feasibility

- Before planning or implementing runtime features, resource policies or architecture
  changes that depend on platform capabilities, external services or cross-subsystem
  ownership, apply [the design feasibility gate](docs/design-feasibility.md).
  Its outcome and platform coverage decision precedes implementation planning;
  unresolved design blockers remain visible in PR review.

## Agentic roles documentation

- README `Agentic roles` lists every agent role: name, goal, main functions, relative link to its tracked definition or workflow.
- Adding, renaming, changing or removing a role updates that table in the same change, verified against the definitions.
- Describe local-only roles only from tracked workflows; never link ignored files.

## Scope

Code that serves none of these deliverables is removed, not kept for reference:

1. landing page;
2. What's On and discovery (places, events, map);
3. `/play`: Explorer (`rendering/bevy-explorer`), HUD (`library/ui/apps/hud`, `library/explorer-core`), its Sites web host (`apps/bevy-explorer/src/play`), desktop packaging (`apps/bevy-explorer`);
4. `/shop`: Marketplace and Store merged;
5. `/create`: creators landing, collections and curation (the wearable and emote builder and the management of what is deployed; no scene editor, scene projects or scene publishing), with the wearable validator's rule book `library/wearable-validator` and its review job `services/wearable-validator`; the Creator Hub desktop app `apps/creator-hub` (Electron app, `@dcl/inspector`, `@dcl/asset-packs`), where scenes are authored, with no web Creator Hub ([ADR](docs/adr/2026-11-19-creator-hub-desktop-only.md), [ADR](docs/adr/2026-11-18-scenes-are-authored-locally.md));
6. `apps/dcl-scene-cli`: the `@dcl/sdk-commands` rewrite, working on local files;
7. `/docs`: the docs.decentraland.org rewrite;
8. page-coherence scripts (`apps/sites/scripts`);
9. one backend schema (`schemas/`);
10. the `catalyst` binary: every backend area behind one base domain;
11. the protocol (`library/protocol`): the `.proto` contract and the `@dcl/protocol` package;
12. the creator SDK (`library/js-sdk-toolchain`): the `@dcl/sdk` packages, built from the protocol beside it.

- Docs state current behavior, verified capabilities and next work; no transition histories or internal generation labels.
- Compare compatibility only against pinned `github.com/decentraland` repositories or dated Decentraland server captures.
- A recorded difference is not approval; identify unresolved gaps and their evidence in the review report.
- Check the current readiness evidence before claiming deployment or compatibility; missing evidence means the claim remains unverified.
- Write PR descriptions per `.github/PULL_REQUEST_TEMPLATE.md`, including captures and check results. When asked to post check results to a PR, post the results already available without waiting for unrelated checkout or validation work. If posting is blocked, explicitly name posting the results as the blocked action and explain what prevents it.
- For schema, SQL, ingestion, mirrors or caches, apply `DATABASE.md`; state workload and invariants before choosing tables or indexes.
- A change to a `schemas/` table that a step of the TS import (`tooling/migration/`) writes or reads (its `source.toml` `targets` and load SQL) updates that step's load SQL, `MAPPING.md` and tests in the same change.
- Record measured performance changes in the task report; follow-ups are candidates until measured.
- Preserve wire, authorization and crash/resume contracts.
- For changes affecting Explorer scene isolation, including web scene Fetch forwarding and shared
  V8/Deno build, packaging or CI inputs, apply the
  [scene sandbox review checks](rendering/bevy-explorer/docs/guidelines/security.md#reviewing-the-scene-sandbox).
- For a change to a worker service (a `catalyst` subcommand outside `serve` fed by a PostgreSQL job
  table: its feed, claims, retries, external process, image, workflows or documentation, and the
  `serve` paths that queue its work or answer for it), except a mechanical edit (rename, formatting,
  lint fix) that changes no behaviour, dependency, image content or documented behaviour, apply the
  [worker service review](services/catalyst/docs/worker-services.md#worker-service-review); build one
  as [worker-service-implementer](services/catalyst/.claude/agents/worker-service-implementer.md).
- Never reset an existing database to fit a changed schema.
- Never edit or delete a step under `schemas/migrations/` that the pull request's base already has (in CI), or the merge base with `origin/main` (locally); add a new one. `tooling/migration-immutable-check.py` fails on a step that is edited or gone.

## Code structure

- Read the [layout ADR](docs/adr/2026-10-19-organizing-library-services-folders.md) before adding, moving or renaming a folder or crate; record layout changes as a new ADR.
- `library/` depends only on library code.
- `library/protocol/proto` is the only `.proto` source ([ADR](docs/adr/2026-10-25-protocol-in-dcl-one.md)); `tooling/proto-source-check.py` fails on any other copy.
- JavaScript projects install with pnpm ([ADR](docs/adr/2026-11-13-pnpm-default-package-manager.md)); published `@dcl/*` packages carry nothing pnpm-specific.
- Reach other files through `env!("DCL_ONE_ROOT")`, never `../` chains.
- Domain crates follow `docs/module-layers.toml`; no upward dependency.
- A backend module names a table of another area's schema only through an edge in `docs/table-edges.toml`; `tooling/table-edge-check.py` fails on any other, and on a listed edge the code no longer has. Add or remove the edge in the change that adds or removes the SQL. The check also reads the fresh schema: a function's body is SQL of the area that owns the function, and a trigger that runs another area's function is listed under `[triggers]` with its row in `DATABASE.md` "Triggers across areas". A module that reaches the tables of a module `docs/module-layers.toml` does not put below it, or whose writes run that module's trigger functions, gives the pair one reason under `[upward]`; a new pair is a design decision, since the lower module cannot call the other.
- The chain index writes verified RPC observations to `meta.index_head` (`endpoint`, `chain_id`, `height`, `observed_at`). The index process reads those four columns for metrics only.
- Keep the fresh-schema bootstrap single.
- ops, presence, serve and main stay in the root crate. Presence owns latest scene visitors. Presence triggers update Explore totals for current places. Explore recounts expired totals on read ([place visits](docs/adr/2026-12-18-place-visits.md)).

## Ownership

The files in `docs/ownership/` hold the contracts between backend areas: what an area owns, the tables and columns it shares with other areas by SQL, and its triggers, jobs, leases and processes. Before changing a backend area's behaviour, module dependencies, SQL, triggers, jobs, leases, process placement or a `services/catalyst/src/serve_adapters.rs` edge, read that area's file and the file of every area whose tables the change names. Then search the folder for each table, trigger, job and adapter the change names, and read the paragraphs found: another area's file can hold the contract, and `content`, `camera_reel`, `land_authz`, `price` and `chain_index` have no file of their own. No match does not mean no contract: also check `docs/table-edges.toml` for table and trigger edges, and `serve_adapters.rs` for adapters. The change updates the paragraphs it affects and the `DATABASE.md` sections they name; a review checks the diff against them.

- [`explore`](docs/ownership/explore.md): discovery and explorer-facing APIs (places, their world-scene identities and removal feed, events, map, realms, flags, client config, the OpenSea metadata resolver), the feature flag publisher, the auth API's relay state, asset-bundle (`/ab-cdn`) and imposter publications, imposter bakes, the Registry.
- [`social`](docs/ownership/social.md): community ranking, badges, profile pictures, and `social.notifications`, written only through `shared::notifications`.
- [`builder`](docs/ownership/builder.md): collections and items, who may read or change them, their chain state, curation and review, the committee, third parties, rarities, terms acceptances, the newsletter, the wearable validator's requests, forum topics and Slack notices.
- [`shop`](docs/ownership/shop.md): Marketplace and Store, transaction publication checks, Credits (receipts, scene rewards, publication fees, the Camera upload rule), rentals; which audience sees each Marketplace feature and who pays in Credits or MANA. Read it before changing what the Shop shows, sells or settles, in the web UI or the backend.
- [`worlds`](docs/ownership/worlds.md): world catalogues, deployments, permissions, access rechecks, world/player storage, encrypted env values, SDK7 scene hosting with per-scene isolation, limits and cancellation.
- [`comms`](docs/ownership/comms.md) (layer 8): Pulse, the archipelago connector (`/ws`), referral login credit, the gatekeeper (sole custody of the LiveKit key, admission, the wallet deny list with Explore's operator entries, World player reservations, passwords and lobbies, internal request replay, moderation, player reports, voice, streaming, LiveKit webhook, room events, room presenter authority), place removal cleanup, the Cast presenter and broadcasts, presence, online status, island statistics and hot scenes, the message router, multiplayer, scene insights, the shared `job-wakes` listener, connector and fleet job leases; also the `social.*` tables for rooms, voice, streams, Pulse, player reports, scene admins and scene bans.
- [`storage`](docs/ownership/storage.md): the shared hash-addressed blob store, its trees, its denylist, withheld photos and hand-off pins.
- [Root crate](docs/ownership/root.md): delegated LAND publishing (`catalyst linker`), the asset-bundle conversion queue and the job lease fence.

In every area:

- Domain ownership is not a separate deployable; keep the shared SQL and process contracts.
- Prefer the smallest readable implementation: no forwarding layers, internal HTTP hops or per-service pools; direct SQL and a passed transaction for atomic writes.
- A new crate needs an independent consumer or a concrete build requirement.
- Preserve external API paths and room names when code moves.
- Guest code reaches storage through a scoped host API, never the shared pool.
- Service crates declare their own metrics and record through `library/dcl-metrics`. Each Catalyst process composes its declarations and exposes one canonical Prometheus scrape. See the [shared metrics ADR](docs/adr/2026-11-24-shared-service-metrics.md).
- Enforce eligibility in backend and settlement, including legacy routes; hiding a button is insufficient. The one exception is in [`shop`](docs/ownership/shop.md).

## Self-contained, public tree

- Never add a dependency on a sibling checkout.
- `rendering/bevy-explorer/source` is its own workspace; integration lives in `apps/bevy-explorer`, including the Sites `/play` web host (`src/play`), which Sites compiles.
- `rendering/avatar-preview` is its own workspace that links named Explorer crates by path and repeats the Explorer's patch table; it builds single-threaded wasm and never copies Explorer code ([ADR](docs/adr/2026-11-05-avatar-preview-renderer.md)).
- Keep component licenses and pins (`upstream.lock.json`, `abgen-release.lock`, `livekit-release.lock`, `tooling/uuav/ffmpeg-windows.json`).
- Do not edit `.github/CODEOWNERS` (generated from `ownership.json` by `tooling/owners.py`). If new code seems to need an owner, say so in the pull request description and leave the file unchanged.
- No machine names, private addresses, home paths, personal emails or the operator's domain; deployments supply them via gitignored config.
- Never set an upstream service URL in an image's environment: a set variable overrides every `NODE_POSTURE` default, so island and journey nodes would call it. When the user asks for a service address to be configurable or settings-only (such as `TRANSLATE_BACKEND_URL`), give it no default in the image, the posture table (`services/catalyst/config/src/posture.rs`, `mirror` included) or the code; leave it empty and document that the operator sets it in the deployment's environment (dcl-one-infra).
- Never delete the gitignored `credentials` and `data` directories.
- `/docs` data is `apps/sites/content/docs` (`pnpm gen:docs-content`); media is Git LFS.

## UI standards

Before changing web UI in `apps/` (including the Play HUD in
`apps/bevy-explorer/src/play/`), `library/ui/` (including the Explorer HUD UI in
`library/ui/apps/hud/`, shared by both HUD hosts) or
`rendering/bevy-explorer/source/react-web/`, read and follow
[`docs/ui-standards.md`](docs/ui-standards.md).
In the library-first paths its
[Composition](docs/ui-standards.md#composition) section lists, use the
components `@dcl/one-ui` exports before building or importing another; the
Explorer HUD and Creator Hub keep their own kits for now. The same section says
what to do when a component is missing, and the standard's
[review checklist](docs/ui-standards.md#review-checklist) is what a review of
UI changes checks.
To implement a Figma design, follow the `implement-figma-design` skill in
`.claude/skills/`; it resolves each component to the library instead of
recreating it. To port a capture into `library/ui`, follow
`maintain-figma-library`.

Shared UI is imported only from `@dcl/one-ui`, never from a subpath, except stylesheets and the subpaths the [UI standards review checklist](docs/ui-standards.md#review-checklist) allows, such as the Shop web preview entry `@dcl/one-ui/apps/shop/preview`.

State, data fetching and structure follow [`docs/web-app-standards.md`](docs/web-app-standards.md), and tests follow [`docs/frontend-testing.md`](docs/frontend-testing.md).

## Explorer native CI

For Explorer workflow or tooling changes that affect native Linux APT setup, follow
[the native Linux CI instructions](apps/bevy-explorer/AGENTS.md#native-linux-ci-dependencies).

## Explorer automation

The end-to-end suite in `apps/bevy-explorer/e2e` and the Explorer's console surface it drives
(`rendering/bevy-explorer/source`: `src/automation.rs`, `src/world_state.rs`,
`library/explorer-core/lib/hudAutomation.ts`, `local-harness/web-driver`, documented in the readme's
"Agents and tests") read the code they test, so a change to that code updates them in the same
change. That is any of: a HUD control's role, accessible name, placeholder, `aria-*` state or
visibility; a page's heading or tablist; a key binding; a console command's name, arguments or
reply; a launch option or the trusted-input contract; a visual scene, its parcels or the capture
window; a move of a path under `apps/bevy-explorer` (except under `apps/bevy-explorer/src/play`, which the
suite does not read), `tooling/bevy-e2e-*.py` or the workflow
`bevy-explorer-e2e.yml`; a rename of the CI workflow, its jobs or the web artifact.
`apps/bevy-explorer/e2e/README.md`, "Keeping the suite true", maps each change to what it touches
and the checks to run.

The comms end-to-end tool in `services/catalyst/comms-e2e` drives the same console and also
starts `harness-util join` (`rendering/bevy-explorer/source/local-harness/presence/harness-util`)
as its LiveKit client, so a change to either updates it in the same change: the reply of
`/world_state`, `/pulse_state`, `/connectivity_state` or `/transport_state` (read by
`src/explorer.rs`, `src/scenarios/explorer.rs` and `src/replication/`), a launch option it passes
(`src/explorer.rs`, `src/replication/load.rs`), what `replication` drives in the web client (the start
page's buttons, `/press_key`, `/live_record`, `/pulse_connection`, `/room_connection`,
`/room_diagnostics`, `/movement_profile`, `/foreign_movement`, `/session_graphics`, `/teleport`,
`/move_player_to`, the web driver's flags and JSON requests),
the replies to `/player_position`, `/movement_profile` and `/foreign_movement`
(`src/scenarios/explorer_replication.rs`),
or the `join` line protocol, its stdin commands and stdout JSON events (`src/livekit.rs`). Its
README, "What the explorer answers", lists the replies it reads; `cargo test -p
catalyst-comms-e2e` covers the parsers, and the explorer scenarios check them against a build.
