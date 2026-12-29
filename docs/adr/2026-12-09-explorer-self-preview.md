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

- A session whose launch lists name any value is a **self-preview session**, even when every value
  is invalid. Only the first 50 values of each list are read; a malformed UUID, or a URN that does
  not parse or holds characters outside `[A-Za-z0-9._-]` in a segment, is skipped with a warning and
  counted (`skipped`). The lists are checked once, at launch.
- **Builder collections list their unpublished items.** The HUD's bridge reads each collection's
  items from the builder service (`GET /v1/collections/{id}/items`, signed by the account) and
  hands the collection id and the complete item list to the engine
  (`BevyExplorerApi.setPreviewCollection`), which answers `registered` or `failed` with a reason. A
  repeated call replaces the item list: a draft it no longer holds is unregistered. The engine
  checks each collection again, failing closed: the session launched with its id, at most 500
  items, and per item 300 files, 64 KiB of metadata and 512-byte file names. Each item becomes an
  off-chain collectible, `urn:decentraland:off-chain:builder-preview:<item id>`. Each registration
  of an item gets an entity hash of its own, `builder-preview-<item id>-<random>`, never used
  before, so nothing loaded under an earlier one is reused. Ids with that prefix are the engine's:
  a scene or collectible entity a server names with one is refused, except a draft's own smart
  wearable scene, loaded from the draft's content, and so is a URN naming a draft's hash. That
  scene is resolved again whenever its draft is registered again, and keeps its stored permission
  answers under its id without the random part, so an "always" answer also holds after the item is
  edited, by any of its editors. The engine composes the entity
  document and serves it from memory, only to reads of that item's own collection:
  a scene whose content map names the document's hash gets nothing, and a scene shown the files'
  base gets it without the grant. A published item's URN is never overridden. The document has a
  store of its own, beside the `data:` and `blob:` URLs the avatar preview registers its items
  with: those are read only in that preview's web build, by the browser, and are the page's URLs,
  while this document is the engine's, is needed on the desktop too, and answers one collection
  only.
- **The engine holds the grant.** It reads the draft files under a
  [preview grant](2026-12-08-builder-preview-read-grants.md) it builds itself: it asks the builder
  whether the account may read the collection (`GET /v1/collections/{id}/preview-access`, signed),
  takes `Issued` from that answer's `Date` header (the local clock when the header is hidden),
  10 seconds back, signs a 600-second grant with the session's ephemeral key and reads the files
  under `/v1/storage/preview/<grant>/contents/`. No grant leaves the engine: the bridge, the
  page and scenes never see one (only the player's own developer tools, `/dump` and the opt-in
  native network inspector, can show its paths), and draft thumbnails reach the HUD as data URLs of at most
  256 pixels, a small PNG or JPEG as it is and any other as PNG (`getPreviewThumbnail`). The bridge
  reads the pictures the engine could not read again together 30 seconds later, up to four reads,
  outlasting the engine's own recovery, and sends the lists again once when any arrives. Pictures
  are decoded off the engine's own thread. A wallet whose delegation is not one ephemeral key
  fails the collection as `wallet-unsupported`; a login delegation that has expired fails it as
  `login-expired` before anything is signed. The engine also says which drafts are smart
  wearables (`smart` in its answer), by the rule the catalogue uses.
- **Draft files stay out of every cache.** Files under the builder's `/v1/storage/` are a private
  prefix: never written to the disk or web cache, never compressed or repaired into it, never
  joined to another read's download, never remembered as failed, and never played as a video or an
  audio stream, which would give a web media element the URL or write the file to disk. With no
  cache key their bytes are not checked against the hash either: the builder that answers the
  listing serves them. The credential scrub (`common::scrub`) replaces the grant segment of a URL
  in the console log, the benchmark log and the errors a failed read prints.
- **Grants are renewed and recovered.** The engine signs a new grant three minutes before the old
  one expires and moves the registered files to it. A failed renewal keeps the current grant and is
  tried again every 30 seconds until that grant expires. When a file read answers 401, it reads the
  node's reason once: an expired or invalid grant is signed again once, after the access check
  reads the builder's clock again (a renewal skips that check, so a corrected device clock is
  caught here); the new grant refused as expired while it should still hold fails as `clock`, and
  refused as invalid fails as `unavailable`. A reason the node does not answer is a recovery
  30 seconds later. The builder's `Date` moves a grant's times by an hour at most. A recovery that
  fails as unavailable (no answer, a timeout or a server error) is tried again 30 seconds later, up
  to three tries, before the collection fails, and a read refused meanwhile waits for it; a refusal
  fails it at once. After a recovery,
  or a renewal during which a read was refused, the drafts are registered again under new hashes
  and the avatars wearing them are rebuilt, so a file refused meanwhile is read again. A failure is reported on
  `getSelfPreviewEventStream` and the collection's files move to a base of its own that reads
  nothing. An account change drops every grant and unregisters every
  draft.
- **The engine signs only for builders it trusts.** It signs for the builder of the session's
  Decentraland deployment, for the builder route of the node that serves the page on the web, and
  for a loopback builder on the desktop; any other builder, another deployment's included, fails as
  unavailable, since a grant is not tied to a node. The bridge sends its signed item listing only
  to a builder the engine trusts. The session's Decentraland builder answers the access check with
  404 or 405 and serves draft files unsigned, so its collections are read through
  `/v1/storage/contents/` and never renewed. The bridge lists a collection's items before the
  engine checks access, so a 404 from that builder means it lacks the route, not the collection;
  from any other builder a 404 means the collection is not found.
- **Draft changes are applied while the session runs.** The bridge lists each loaded collection
  again every 10 seconds (30 above 100 items; a 429 doubles that, or waits as long as its
  `Retry-After` asks, up to 60, and holds back a nudge
  until it runs out, then lists as that nudge, as it does after a nudge whose own listing failed), on
  the wall clock, so the first frame of a tab shown again lists at once, and a clock set back lists
  at once too.
  Refreshes run one at a time across collections. When /create refetches a collection's items
  after a write it posts the collection id on the `dcl-builder-preview` `BroadcastChannel`; the
  `/play` shell, a top-level page of the same origin, relays it to the app, which asks the bridge
  to list that collection now. The note is only a hint: it carries no item data, and an id the
  session did not launch with is ignored. Each item is compared with the version last handed over;
  nothing changed tells the page nothing. A poll holds back an item naming a file hash no collection was
  handed before until a second poll lists it the same way, since a save stores the item before its
  files; a nudge, sent once the files are stored, applies at once, and one that comes before the
  first load ends runs once it has. Every refresh hands the list to the engine, even when nothing
  changed (a nudge also reads again a picture that could not be read): the engine registers again an unchanged item one of whose files answered 404 under the
  collection's base, or the base it held before a grant renewal (read before its upload ended,
  recorded by the same private-read tracker that records refused reads), at most three times per
  version, so a healthy draft is not restarted or rebuilt and a file the builder never stored does
  not rebuild its wearer on every poll. A change is handed to
  the engine as the complete list again. The engine registers an
  edited item under a new entity hash, as every registration, so every file gets a new asset path
  and is read again, and keeps the previous version's files until the next registration, for a build still
  reading them; a smart wearable whose hash changed restarts, unless the player stopped it, and
  keeps its stored permission answers, which are kept under its scene id without the random part.
- **An edited emote plays its new version.** The engine finds it by the clip on the urn's graph
  node, so an emote edited while nothing plays it plays the new clip the next time. One playing
  when its draft is registered again runs on its old clip, with its sound stopped, until the new
  version and its sound are in, then restarts from the top on the new clip, prop and sound. A
  full-body emote keeps its old prop up until the new one shows; an upper-body one drops it at
  once.
- **The engine decides which drafts come off.** The engine alone decides which drafts it takes out, and names their urns in its answer or its
  failed event; the bridge takes exactly those off the look: off the open Backpack's unsaved look
  and off the player, so Revert or a save in progress does not put them back. A deleted item, or one the engine no
  longer keeps, is unregistered, unless another collection holds it, then taken off the look. A
  refresh that drops an item first hands the engine its own additions, still holding what it drops,
  then lists the other collections, so an item moved or swapped between two previewed collections
  stays registered and worn; while one of them cannot be listed (in a backoff, or its listing
  failed), the item stays until it can.
- **Failures.** A listing answered 401, 403 or 404 again at least
  one refresh interval after a first such answer, with no other answer between them, is handed to the
  engine as the collection's failure, and no access and not found take the drafts out; a clock step
  or a node outage also answers 401, so a single one is listed again. A listing that has not answered within 10 seconds counts as a failed
  one, and that collection's deadline then doubles, up to 60 seconds, so a slow builder's answers
  still apply, and halves again, down to 10, with each answer in time. A listing outage keeps refreshing; a collection the engine fails as unavailable keeps its drafts
  and is no longer refreshed until the next Backpack or emote query loads it again, which loads
  only the collections not loaded and leaves the others' refreshes as they are. Each applied change shows a 5-second HUD toast
  naming the items ("Preview updated: …", "Removed from the preview: …", or "N items changed in the
  preview" for both); three failed listings in
  a row show a sticky error toast until a listing succeeds; it stays up when such a collection then
  fails on an outage, and comes down when it is refused, since the builder answered. A changed or once-failed picture of an applied item is read at once, and the lists and the
  equipped set are sent again when it arrives. Outside one browser (another profile or
  device, or the native client) the poll alone applies changes, within 10 to 20 seconds, or 30 to 60
  above 100 items.
- A collection that cannot be listed or read is left out and the Backpack's notice adds a line
  saying so: no access, not found, the Builder could not be reached, the device's clock is off,
  the login has expired, or the wallet type cannot preview. The others still load. One the
  Builder could not be reached for is listed again 30 s later; one the engine failed that way
  comes back at most three times, since each load signs grants and rebuilds the avatars wearing
  its drafts.
- In builder mode the wearables grid lists the drafts first, then the launch wearable list or, when
  there is none, the owned items; one entry per URN. The Emotes tab lists the base emotes, the
  drafts and the launch emote list.
- In URN mode the Backpack's wearables grid and emotes list show the named items, resolved from
  the catalyst, instead of the account's owned items. The grid's category and search filter them;
  smart-only shows none. Base emotes stay listed. A list that was not given leaves its tab on the
  owned items; one whose values were all invalid shows none. A wearables page with an item that could
  not be looked up fails with Retry, unless it lists drafts; the Emotes tab lists the rest and asks
  again when reopened.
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
- **Peers are not told of a draft emote.** Nobody else can resolve a builder item's URN, so neither
  its start nor its stop is sent. A published preview emote goes out like any emote, and a peer
  that can resolve its URN plays it.
- **Scenes see the previewed look.** `getUserData` and the player's avatar components name what the
  own avatar wears, drafts included. From a draft's URN a scene learns the builder item id, never
  the item's files.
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
  `BevyExplorerApi.getSelfPreview()` (`SelfPreviewOptions`); `setPreviewCollection` and
  `getSelfPreviewEventStream` and `getPreviewThumbnail` are answered to the system scene only.
  `/self_preview_state` and the debug panel's "Self preview" section report the session, each
  collection's state and grant time left, the drafts changed or dropped after their first
  registration (`draftUpdates`), the builder clock offset and private read counts, with
  no grant or full URL; `/self_preview renew` signs every held grant again now.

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

Builder collections need the builder service's access check
(`GET /v1/collections/{id}/preview-access`) and its granted file route. On a node whose builder
does not serve them, a builder collection fails as not found (the access check answers 404) or
unavailable; the builder of the session's own Decentraland deployment is read through its unsigned
contents route, with no renewal. The
builder exposes `Date` to the page, which the engine on the web follows; where a proxy or an older
node hides it the engine uses the device's clock.

| Environment | Builder collections covered by |
| --- | --- |
| Web and native | `cargo test -p wallet -p ipfs -p restricted_actions -p collectibles -p common`; the bridge tests (`bridgeBuilderPreview.test.ts`); the HUD tests (`hosted/selfPreview.test.tsx`); e2e `builder-preview` scenarios on native |

Draft changes during a session:

| Environment | Detection | Covered by |
| --- | --- | --- |
| Web `/play` under Sites, /create in the same browser | poll; the `BroadcastChannel` note relayed by the shell | the bridge tests; the play host's relay test (`builderPreviewRelay.test.ts`); the HUD tests (`hosted/builderPreviewNudge.test.tsx`, `hosted/selfPreview.test.tsx`); the /create sender's tests |
| Web with `/play` on another origin, another profile or device | poll | the bridge tests |
| Native desktop | poll, focused or not | `cargo test -p restricted_actions`; e2e `builder-preview` on native |
| Headless scene server | not applicable: it registers no draft | |

## Alternatives

- **Block only the Backpack's commit.** Scenes, the emote wheel and outfits save through other
  callers; holding edits back in the profile queue and refusing the outfits save covers them all.
- **Let peers see the previewed look.** It would publish an unowned or unpublished item's look to
  every client, which is the deploy this session exists to avoid.
- **Give each draft a per-collection cache rule.** A smart wearable's scene copies its item's base
  URL into a derived collection, which a flag on the item's collection would not reach; a private
  URL prefix covers every read under it.
- **Take the draft's URN from the builder.** A draft keyed by its published URN would replace that
  item for every other avatar wearing it in the session.
- **A push stream from the builder.** It would need a new server route and a connection per tab;
  a poll of the existing listing plus a same-browser note covers the creator's loop.
- **A separate unregister call.** The complete list already says what left; one call keeps the
  engine's reconcile in one place.
- **Reach the `/play` tab through `window.opener`.** /create opens it with `noopener`, and a note
  through the shell needs no handle on another page.
- **Apply a new file on its first sighting.** A poll can list an item between its save and its
  files' upload; reading a file not stored yet would fail the item until its next edit.
- **Accept the lists from a runtime link.** The session's guarantees are set at start; other
  lists mid-session would mix owned and preview state in one Backpack.

## Consequences

- A tester sees their own look change while others keep seeing the published profile.
- Outfit saves fail while previewing, through the existing outfit error.
- Scenes that read the own profile see the local look; those that read it through the catalyst see
  the published one.
