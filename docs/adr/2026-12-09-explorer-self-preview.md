# ADR: Explorer self-preview sessions

- Status: Proposed
- Date: 2026-12-09

## Context

Creators and QA need to see wearables and emotes on their own avatar before they own them: items
published on Ethereum or Polygon that the account does not hold, and, later, items still in the
builder. Outside such a session the Explorer's Backpack lists only owned items, and every look
change is deployed as the account's profile.

The options must stay compatible with the links already sent: the existing desktop client accepts
`--self-preview-wearables`, `--self-preview-emotes`, `--self-preview-builder-collections` and
`--force-open-backpack`, and the `decentraland://` links that the desktop client and `/create`
open carry the same keys.

## Decision

The Explorer takes four launch options, read once at start and fixed for the session:

| Flag | Web param | Deep link key | Value |
| --- | --- | --- | --- |
| `--self-preview-builder-collections` | `selfPreviewBuilderCollections` | `self-preview-builder-collections` | builder collection UUIDs, comma separated |
| `--self-preview-wearables` | `selfPreviewWearables` | `self-preview-wearables` | wearable URNs, comma separated |
| `--self-preview-emotes` | `selfPreviewEmotes` | `self-preview-emotes` | emote URNs, comma separated |
| `--force-open-backpack` | `forceOpenBackpack` | `force-open-backpack=true` | flag |

- A session whose wearable or emote list names any value is a **self-preview session**, even when
  every value is invalid. Only the first 50 values of each list are read; a malformed UUID, or a URN
  that does not parse or holds characters outside `[A-Za-z0-9._-]` in a segment, is skipped with a
  warning and counted (`skipped`). The lists are checked once, at launch.
- Builder collections are checked and reported but do not make a session: their items are not
  listed yet, so a `/create` link that names only collections saves as usual.
- In URN mode the Backpack's wearables grid and emotes list show the named items, resolved from
  the catalyst, instead of the account's owned items. The grid's category and search filter them;
  smart-only shows none. Base emotes stay listed. A list that was not given leaves its tab on the
  owned items; one whose values were all invalid shows none. A wearables page with an item that could
  not be looked up fails with Retry; the Emotes tab lists the rest and asks again when reopened.
- **Nothing is published.** Every profile edit, whatever the caller, goes through the engine's one
  profile queue, which applies it locally and submits nothing while the session is active; outfits
  are refused at their save with "Outfits are not saved while previewing unpublished items.", which the
  Backpack shows through its outfit error. A guest's outfits are never published, in any session, so
  they are kept for the session as usual. A look change applies locally (`apply_local_edit`): the
  own avatar and the scene's own `getUserData` show it, and the version grows.
- **Peers see the published profile.** For a signed-in account or a guest, comms keeps
  announcing the profile it held when the session's first edit was made; a realm read during the
  session replaces that profile and keeps the local look. Signing in with another account ends the
  local view.
- **Photos record the published profile.** A photo can be taken and uploaded as usual; its metadata
  names the local player and their wearables from the profile peers see, as a photo by another
  player would. The picture itself shows the previewed look. An account that has never published a
  profile is recorded as `Unknown`, with no wearables.
- An account that has never published a profile stays unpublished: its first deploy is held back
  like any other, and comms announces no profile for it during the session.
- Emotes are not filtered: playing a preview emote sends its URN to peers like any emote, and a
  peer that can resolve the URN plays it.
- A previewed smart wearable follows the existing desktop client's rule: once equipped it runs its
  scene as a portable experience, behind the usual permission prompts, like an owned one. The
  catalyst definition the grid reads lists no files, so the grid does not mark it as smart.
- The Backpack randomizer still draws from the owned and base catalogs; what it rolls stays local.
- The HUD says so twice: a sticky, dismissible toast on landing, and a notice inside the Backpack
  while it is open ("You are previewing unpublished items. Changes to your avatar and profile are
  not saved.").
- `forceOpenBackpack` opens the Backpack once, when a HUD that listens for system actions first
  reports the world shown with nothing over it. It takes the route of a scene's `openExplorerUi`,
  so the two never toggle each other's page off.
- A running client receives no place link: on desktop the OS starts a new client for one. The
  test command `/open_deep_link` applies a link to the running client; it refuses one whose
  named lists differ from the running ones ("fixed when the client starts"), routes one naming the same
  lists, and ignores `force-open-backpack`.
- The engine answers the session to scenes with SystemApi rights through
  `BevyExplorerApi.getSelfPreview()` (`SelfPreviewOptions`); `/self_preview_state` and the debug
  panel's "Self preview" section report it.

Listing the builder collections' items (draft URNs, the builder server's files and their caching,
access renewal) is next work, and makes collections start a session.

## Feasibility and platform coverage

The outcome is "equip an item the account does not own and see it on the own avatar, with nothing
saved". The URN slice needs no new capability: the catalyst already serves any published item's
definition, the avatar renderer resolves any URN, and the deploy, outfits and profile paths are one
code path on every platform.

| Environment | Delivery | Covered by |
| --- | --- | --- |
| Web `/play` (Sites host) | entry-url params (launch table, no gate: the options only narrow what the session saves) | `system_api_types` web param tests and the generated `webParamTable.ts`; e2e `test/session.test.ts`; the HUD tests (`hosted/selfPreview.test.tsx`) |
| Web explorer (react-web host) | entry-url params | the bridge tests (`bridgeSelfPreview.test.ts`); e2e `self-preview` |
| Native desktop | flags and the `decentraland://` link | `cargo test` (deeplink, main, deep_link, profile, outfits); e2e `self-preview` with `DCL_E2E_TRANSPORT=native` |
| Headless scene server | not accepted | it has no profile or HUD |

Any web page can open such a link, so it can start a session that saves nothing with items it chose.
The session lasts until the client closes, shows its notice throughout, and can't publish.

A session that fails to resolve an item shows fewer items; it never saves.

## Alternatives

- **Block only the Backpack's commit.** Scenes, the emote wheel and outfits save through other
  callers; holding edits back in the profile queue and refusing the outfits save covers them all.
- **Let peers see the previewed look.** It would publish an unowned or unpublished item's look to
  every client, which is the deploy this session exists to avoid.
- **Accept the lists from a runtime link.** The session's guarantees are set at start; other
  lists mid-session would mix owned and preview state in one Backpack.

## Consequences

- A tester sees their own look change while others keep seeing the published profile.
- Outfit saves fail while previewing, through the existing outfit error.
- Scenes that read the own profile see the local look; those that read it through the catalyst see
  the published one.
