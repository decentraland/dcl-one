# Places and worlds: like rates, visits, moderation and ingestion notices, browser origins, the world manifest

The places routes answer the old places service (`decentraland/places@e660fbc2`) for the Explorer and its website; `tests/fixtures/explore_parity/README.md` describes the fixtures that pin them. This page covers what a node operator configures or runs for them.

## Catalogue sources

Genesis Places and Worlds use the node's held catalogue by default in every
posture and development profile. Places and Worlds list mirrors require an
explicit upstream URL and their own enable switch. An enabled mirror with no
source URL refuses startup. Stored rows remain readable when the jobs are
disabled. The catalogue stops receiving upstream additions and updates. If
a previous pass completed, its `as_of` timestamp stays at that pass, and the
response is marked stale once twice the configured refresh interval has elapsed.
Missing details return 404, and lists exclude missing rows.

The default derive scope covers this node's own Genesis deployments. A new
peer-synced scene can appear as occupied in the native manifest while its Places
record is absent. It then stays out of catalogue-backed discovery, and its place
detail and signed `/comms-gatekeeper/scene-stream-access` return 404. Import
wanted Places records and verify discovery, detail, and stream access as an
authorized user on the isolated node. An operator can instead set
`PLACES_DERIVE_FROM_CONTENT=true` to derive Places from all held Genesis scenes.
A scene published on this node continues the imported place on its base parcel,
else the one with its exact footprint: it keeps that id, and stays disabled if
the place was. Any other enabled import on its parcels ends as `overwritten`. Nobody is told of
one that the scene replaced more than a day ago.
While the stored `scene.json` of a scene cannot be read, the imports on its
parcels stay as they are. When a scene that continues a place is unpublished, the
place is disabled as `undeployment`, and the next scene there continues it again.
A later Places import changes only the moderation of a continued place.
A synced scene does none of this.
Reconcile existing catalogue IDs first if they differ from the derived parcel IDs
to avoid duplicate listings.

With the Worlds catalogue follower disabled, a copied world needs an eligible
held parent catalogue row for scene discovery, even on a new node. Its world
scene listing and canonical scene detail return 404 without that row. Import
the wanted parent listing and verify both routes. Existing catalogue denials,
world blocks, and operator moderation still apply. Local deployments can be
listed without a copied parent row.

When isolating an existing deployment, set `PLACES_MIRROR_UPSTREAM=false` and
`WORLDS_MIRROR_UPSTREAM=false`, and remove any overrides of the two catalogue
URLs. Follow the [manifest handoff](#switching-manifest-writers) for nodes
configured to copy the Genesis City manifest. Use the
[manual Places import](../../../tooling/migration/sources/places/MAPPING.md)
for wanted catalogue rows, interactions and curation. Worlds content and
permissions use their own [migration](../../../tooling/migration/sources/worlds-content-server/MAPPING.md).

## World visibility

A published world can appear in discovery without LAND or an active rental.
The owner can opt out with `show_in_places`. Existing scene, blocking and
moderation checks still apply. Storage allowance governs deployment size.
Places removed the `/should-index` check in
[Make All Worlds Discoverable](https://github.com/decentraland/places/pull/361).

A World whose name the Worlds area refuses (on the `banned-names` list, or in
`BLOCKED_WORLD_NAMES`) is left out too, by the same rule as its `/about`: the
lists, the search, `/api/world_names`, its scene list and its own page, card,
categories and scenes. Nothing about it is deleted, so its scene admins, bans and stream
keys stay, and it is shown again once its name is allowed. While it answers
lists, each process asks for the refused names again every 10 seconds, and a
request waits for that answer when the last one is over a minute old; the
Worlds area sees a change of the list in about 5.

## Places derived from scene deployments

A Genesis City place this node derives from scene deployments serves the `owner` and `creator_address` its scene names, as the scene writes them: `owner` is the scene's `metadata.owner`, and `creator_address` is the creator the scene's `scene.json` names, else the entity metadata's `creator`. Where the scene names none (a missing, empty or blank value, or one longer than 256 bytes), the place serves the address that signed the deployment, lowercased; a deployment with no signer on record serves null. The 256-byte cap is a margin, not the limit: both values reach btree indexes whose entries cannot exceed about 2.7 KB, and one row over that fails its whole page and with it the derive pass. An address is 42 bytes and a name far shorter than 256, and the margin leaves room for lowercasing to grow a multibyte value. What a scene names is unauthenticated: any deployer can name any wallet. The derive pass recomputes both for every derived place on each pass, reading a `scene.json` again only when the deployment or its hash changed ([decision](../../../docs/adr/2026-12-04-place-served-and-signed-identities.md)).

A listing this node derives, of a Genesis City place, a world or a world's scene, keeps the first 512 characters of its title and the first 4,096 of its description.

The derived document also records the address that signed the deployment, lowercased, as `deployer`, and what the scene names as `metadata_owner` and `metadata_creator`, null where it names none (an overlong value is not kept), so a reader can tell a named value from the signer standing in for it. No route serves the `deployer` key and no filter reads it. It is the only identity with authority over a derived place: a new place inherits the curation (highlight, ranking, ranking exclusion) of the one curated place it overlaps only when the same deployer deployed both, whatever creator either scene names, and the removal feed records the deployer of a removed derived place, never the owner its scene names. A Genesis City removal notice goes to the base parcel's LAND owner and permission holders and to the place's admins, not to either value. The derive pass is the only writer of `deployer`: the places mirror drops the key from an upstream document.

The served values differ from the old service's where a scene names none: the old service serves null there, as `owner` or as `creator_address`, and this node serves the signer. Every row serves `owner` as its document's `owner`, else its `creator_address`, lowercased; a derived place's document holds an owner unless its deployment has no signer on record. The `owner` filter and the text search read the same value, so they find a derived place under its signer when its scene names no owner.

The content check of the `/api/destinations` feed asks that somebody stands behind a Genesis City place: a non-empty `owner` in its document, or a contact name other than the SDK template's `sdk`. A derived place's document holds the owner its scene names, else its signer, so every derived place with a signer on record passes this part of the check. The old service leaves out a place whose scene names neither an owner nor such a contact; this node lists it. A derived place with no signer on record is listed only for such a contact name. A lookup (`positions`, `search`, `owner`, `creator_address`, ids, `only_highlighted`) answers a place the feed leaves out. The old service also stores no contact name for the scene template's `author-name`; this node keeps that name.

A `GET /api/places` request with `names` includes visible scenes of the named worlds.
World names match case-insensitively. The Discovery contract gives `names`
precedence over `positions` for every row. Once a world has active scene
identities, those bindings replace its older catalogue scenes in named searches.
A named lookup observes the scene and parent listing rules of the world scenes
endpoint. A world aggregate remains a separate destination.

The `creator_address` filter of `/api/places`, `/api/map/places` and `/api/destinations` matches, case-insensitively, any of three values: the row's `creator_address` column, `metadata_creator`, and the document's own `creator_address`. On a derived place the column and the document's `creator_address` are the creator its scene names, else its signer, and `metadata_creator` is the named creator alone: the filter finds a derived place under the creator its scene names, and under its signer only when the scene names none. On a mirrored place the column holds the old service's `owner` when it has one, else its `creator_address`, so the filter matches both the owner and the creator. Three indexes, `place_creator_idx`, `place_metadata_creator_idx` and `place_raw_creator_idx`, serve the filter.

`GET /api/places` also reads `only_served_creator`, a parameter of this node's own. As `true` beside `creator_address`, it narrows the filter to the column alone, so every row answered serves that wallet as its `creator_address`, and the page and `total` count nothing else; any other value, or the flag without `creator_address`, changes nothing. It reads `place_creator_idx` only. The tip screen in `apps/sites` (`fetchCreatorPlace`) asks with it, so a mirrored document's own creator never selects the place it shows. The flag does not tell a place a wallet deployed from one whose scene names that wallet: a deployer who names a wallet as creator makes their place a candidate for that wallet's tip screen, which shows a place only when exactly one is answered, so a second place naming the wallet leaves the screen without one. The screen applies the same comparison to the rows it receives, which covers a node that does not read the parameter.

## Rebuilding on demand

The `places-derive` job checks eligible scene deployments every
`PLACES_DERIVE_INTERVAL_SECS` (300 s by default). It skips matching rows
and restores missing ranking and moderation metadata. The first pass
of a new owner and an operator rebuild rewrite every derived scene.
Both keep unchanged local world listings at their last write time.
A busy or failed POI sync requires a category repair only.

After a successful walk the job can process small scene changes on a
deployment signal, at most once every 30 s. A place whose base parcel is
empty stays until the regular walk, so a quick redeploy there keeps the
scene's admins, bans and stream keys. A missed signal, a large batch, an
ambiguous change or an unreadable scene file can also wait for the regular
walk. These deferrals leave the job's last error and POI repair schedule
unchanged. Database and lease errors still appear in the job report.
Committed world edits normally reach the catalogue within two seconds.

`GET /api/status` reports the newest stamp of an upstream-origin place
or world in `catalogue.places_fetched_at`. This includes derived scenes
from nonlocal deployments. The stamp can remain unchanged across many
successful walks. Check the `places-derive` pass count and errors to
monitor reconciliation.

An operator can request an earlier rebuild through the operator console
(`/admin`). The following routes take the console session, require
`OPS_WRITES_ENABLED` for both requests, return the console envelope
`{ok, status, body}` and audit each request under the signed-in wallet.

| Route | What it does |
| --- | --- |
| `POST /admin/api/places/rebuild` | Asks for a full pass now, or once the gap below has passed, or after the job's own retry when its last pass failed: the same pass the interval runs, over the same scope, with the same prune. Answers `requestedGeneration`, `completedGeneration`, `pending`, `leaseHeld`. |
| `GET /admin/api/places/rebuild` | Reads the request state: `requestedGeneration`, `completedGeneration`, `requestedAt`, `completedAt`, `pending`, `queuedWorlds`, the worlds whose listing still waits for its refresh, and `leaseHeld`. Open with writes off. |
| `POST /admin/api/places/rebuild-world` | Body `{"world_name": "name.dcl.eth"}` with `Content-Type: application/json`. Queues that one world for the refresh a committed edit to it asks for. |

`leaseHeld` says whether a process holds the `places-derive` lease at the moment of the read, from PostgreSQL's lock view: `true`, `false`, or `null` when the answering process takes no leases (`JOB_LEASES_ENABLED=false`) or the read failed. It is an observation, not a promise that the pass will run. The requested and completed generations also appear in `/admin/api/jobs` as `placeRebuildIntent`, and on the console's jobs page.

Any process of the node accepts a request, unless no process runs the job (below); the one that holds the `places-derive` lease runs it, and looks for a request every two seconds. The answer to a request means it is recorded, not that the pass ran. The pass is complete when the status read shows `pending: false` and a `completedGeneration` at or past the `requestedGeneration` the request answered. Each request raises the generation by one, and a pass acknowledges the generation it read before it started, so:

- a request made while a pass is running is not covered by that pass and gets the next one;
- several requests waiting together are answered by one pass;
- a requested pass starts no sooner than `PLACES_DERIVE_INTERVAL_SECS` or 60 s, whichever is shorter, after the previous full pass ended, whether that pass succeeded or not. A request made inside that gap waits for its end, so asking in a loop does not keep passes running back to back;
- a failed pass leaves the request pending, and no request brings a pass forward after a failure. The job retries on its failure backoff, which starts at the interval and grows to an hour, and the retry answers every request waiting then, the ones made during the backoff included: asking again does not rerun a failing pass. The same holds after a pass that succeeded but could not record its acknowledgement: the requests wait for the next interval pass. Requests bring passes forward again, after the gap, once a pass succeeds and acknowledges. The wait is the leaseholder's own memory, so a process that takes the lease runs a pending request with its first pass.
- the request row does not record a failure. While a request waits for one, the status read shows `pending: true`, and `/admin/api/jobs` shows the `places-derive` job's last error and, until the job reports other progress, the line `rebuild request N waits for the next scheduled pass after a failure`.
- a world refresh that is due runs before the job looks for a request, so a batch of queued worlds is refreshed between two requested passes.
- a pass whose points-of-interest sync fails still counts as complete: the catalogue was rebuilt, and the job reports the sync's error.

Both requests are refused with 503 `place-derive-not-running`, and nothing is queued or audited, when no process holds the `places-derive` lease and the answering process does not run the job itself (it has `FLEET_JOBS_ENABLED` off): no process would answer the request. This happens during a deploy too, between the leaseholder stopping and the next process taking the lease, which a waiting process does within about one lease poll (`JOB_LEASE_POLL_MS`, 15 s by default): retry in a few seconds. A process that waits for the lease, or a lease that cannot be read, refuses nothing. A request still stays pending while the leaseholder runs an older version, or when the leaseholder stops before it ran the pass.

A body the world route cannot read answers the envelope too, after the writes check: `invalid-body` with 400 for malformed JSON, 422 for a `world_name` that is not a string, and 415 without `Content-Type: application/json`. With writes off both answer 503 `writes-disabled`.

The world route refreshes one world published on this node. It updates
the listing when the world's settings or newest local scene change the
projected values. It removes the listing when the world is blocked or has
no local scene. `queuedWorlds` returns to its previous value once the
refresh runs.

| Answer | Meaning |
| --- | --- |
| 200, `rebuild: "queued"` | The world is queued. |
| 404, `world-not-found` | This node holds no world of that name. Nothing is queued. |
| 409, `world-not-published-here` | This node mirrors the world from `mirrorSource`. Its listing, when it has one, is a row the places mirror writes on its own passes. Nothing is queued. |
| 400, `invalid-world-name` | The name is empty after trimming, contains inner whitespace, a slash or a control character, or is longer than 255 bytes once lowercased. |

A full pass also reconciles every world this node publishes, so it covers a world whose listing should have been removed.

## Player counts

A row's `user_count` is the number of players this deployment sees there, and nothing else. A mirrored row keeps the `user_count` the old places service stored in its document, but that figure is never shown, ordered on or filtered on; this is a stated difference from the old service, whose figure counts the players of its own network.

The players come from the population: the wallets with a live native Pulse session, each with the realm it stated and the parcel it stands on, which every `serve` holds in process (`comms::population`). Places reads it on every request and keeps no count of its own.

- A Genesis City place counts the wallets standing on its parcels, each parcel once, so a place of several parcels adds them up and a wallet is counted once. There is no cut to the busiest scenes and no lag behind the collector.
- A world counts the wallets in its realm, whether they stand on a parcel or not. A world scene counts the wallets on its own parcels inside its world.
- `most_active` orders on the same numbers, and `GET /api/places` pages the places that have players first.

With `with_connected_users` (destinations and events) the wallets that make up the count are listed. `connected_addresses` is `null` only while the population is unavailable: nothing has been received from Pulse, or nothing for 30 s. Then `user_count` reads `null` on the routes dcl-one owns and 0 on the pinned ones (see Unknown counts), and `connected_addresses: null` tells that apart from a place known to be empty, which lists `[]`. An event lists the wallets on the parcels of the place it names, or on its own parcel, or in its world. LiveKit rooms are not read for any count or list: a room roster tells who is in a media room, not who is online. The counts cover this deployment only; counting across several instances is later work. The catalogue’s `as_of` marks the catalogue mirror’s last pass.

### Unknown counts

While the population is unknown (nothing received for 30 seconds, or no Pulse on this node) a count cannot tell nobody from nobody known. The routes dcl-one owns say so with `user_count: null`; the routes the Explorer and the places website pin keep the integer they parse, so they answer `0`. `connected_addresses` is `null` on every route that lists wallets. A place known to be empty answers `user_count: 0` and `connected_addresses: []` everywhere.

| Route | `user_count` when unknown | `connected_addresses` when unknown |
|---|---|---|
| `GET /api/places`, `GET /api/places/{id}`, `POST /api/places`, `POST /api/places/status`, `GET /api/worlds`, `GET /api/worlds/{world}`, `GET /api/map`, `GET /api/map/places` | `0` | not listed |
| `GET /api/destinations`, `POST /api/destinations` | `0` | `null` with `with_connected_users` |
| `GET /api/events` and the other `/api/events` reads | none | `null` with `with_connected_users` |
| `GET /v1/destinations`, `POST /v1/destinations`, `GET /v1/destinations/{id}` | `null` | `null` with `with_connected_users` |
| `GET /v1/events/{id}` (the destination embedded in the event, when the event resolves to one) | `null` | none |
| `GET /api/worlds/{world}/scenes` | `null` | not listed |
| the console's place and world answers after a moderation write | `null` | not listed |

Every answer of the explore router that reads the population also says how current the population was when it was read, once per answer and with no change to the body: `X-Population-State: fresh` (an update in the last 10 seconds and no gap), `stale` (a gap is open, or the last update is up to 30 seconds old; the last state is served) or `unavailable` (nothing received for 30 seconds, or no Pulse on this node). It is taken from the same reading that fills the counts, so it describes them exactly. The pinned `/api` clients keep their integers and read the header to tell `0` from unknown; `/api/map` has no other marker. The routes that carry it are `GET` and `POST /api/places`, `GET /api/places/{id}`, `GET /api/map`, `GET /api/map/places`, `GET /api/worlds`, `GET /api/worlds/{world}`, `GET /api/worlds/{world}/scenes`, `GET` and `POST /api/destinations`, `GET /api/events` and `POST /api/events/search` with `with_connected_users`, `GET /v1/destinations`, `POST /v1/destinations`, `GET /v1/destinations/{id}`, `GET /v1/events` with `with_connected_users` and `GET /v1/events/{id}`; a route that reads no population (`/api/categories`, an events list without `with_connected_users`, an event that names no place) sends none, and neither does a read made outside the router, such as the in-process batch the communities use (`destinations_by_ids`), which answers the pinned integer. Browsers can read it: it is in `Access-Control-Expose-Headers` on `/api` answers for an allowed origin and on `/v1` answers.

`most_active` ordering and the `GET /api/places` paging of the places with players read the same unknown population as nothing: no place leads, and the stored order stands.

## Like rates

A place or world carries `likes`, `dislikes`, `like_rate` and `like_score` (the Wilson lower bound over the voters whose activity reaches 100). The mirror brings the old places service's aggregates, not its voters. A vote on this node is a fact in `explore.user_likes` with the wallet's voting power when it was scored (asked of the Snapshot score API `SNAPSHOT_SCORE_URL` names: `NODE_POSTURE=mirror` sets `https://score.snapshot.org/`, island, journey and a node with no posture leave it empty; empty, every vote carries 0 and none qualifies: with user writes on, `catalyst serve` on a mirror refuses to start and any other node logs a startup warning), and the served rate is computed over the old service's qualified votes reconstructed from the mirrored aggregates plus this node's; it is stored on `explore.place_interaction_counts` once a local vote qualifies. In that reconstruction a wallet that voted there and here counts twice. A vote is stored first and its voting power asked for after, only for a new or changed vote; the power is stored only while that vote stands, so a wallet's requests apply in the order they arrive. Until then its `user_activity` is -1, which weighs nothing, and the same vote sent again asks for the power again: that scores a vote whose score request failed or whose power could not be stored (the old places service stores 0 after a failed request). The votes still at -1 a minute after they were cast are scored by the leased `place-vote-power` job, every ten minutes, or two minutes after a pass that read all it may and scored some: at most 100 votes a pass, one request a voter, four at a time, going on after the last voter asked for. A pass Snapshot answers for nobody in fails, and the wait doubles to at most an hour. The job runs on a fleet worker with `DATA_WRITES_ENABLED` and a score API. A favorite asks for no voting power.

Only a node with `DATA_WRITES_ENABLED` records local votes: without it every favorite and like write answers the writes-disabled error before Snapshot is asked. The mirror posture leaves `DATA_WRITES_ENABLED` off by default, so a stock mirror serves the held aggregates and asks Snapshot for nothing; its `SNAPSHOT_SCORE_URL` default takes effect once the operator turns user writes on. A mirror started with `DATA_WRITES_ENABLED=true` and `SNAPSHOT_SCORE_URL` set empty is refused at startup, since every local vote would be stored unweighted: unset the variable to ask the default, or name another score API that answers. A placeholder URL passes the check, but a vote whose score request fails has no voting power, so it brings back unweighted votes. Turning `DATA_WRITES_ENABLED` off also starts the node, at a cost: it is the node's whole data-plane write switch, so besides favorites and likes it closes RSVPs, signed trades and rentals, among others. `catalyst serve --help` lists everything it gates under `DATA_WRITES_ENABLED` (its source is the switch's comment in [`config/src/node.rs`](../config/src/node.rs)). `catalyst index` records no vote and starts either way.

The old places service's own vote rows are the ground truth. Export them from the old places database and import them once:

```sh
psql "$OLD_PLACES_DATABASE_URL" -Atc "COPY (SELECT row_to_json(l) FROM user_likes l) TO STDOUT" > user_likes.jsonl
catalyst explore import-likes --database-url "$DATABASE_URL" --file user_likes.jsonl
```

Each row becomes a fact marked as imported in its `source` column, with its voting power at vote time (an export names the entity `entity_id` or `place_id`; both are read). A wallet that already voted here keeps its local fact, so nobody counts twice, and a later local vote replaces the imported one. Each entity is settled and recounted in its own transaction: a vote on a settled entity waits for that entity alone, and a stopped import keeps what it settled. A malformed line imports nothing and names itself. The import settles an entity once; a fresher export adds nothing to a settled entity, so export the rows after the old service stops taking votes. An entity the import covered takes its likes, dislikes, like rate and like score from the fact table alone, even after its imported voters withdraw; the mirrored totals, which count the same voters, stay out of its answer. The command prints the outcome as JSON (`read`, `imported`, `kept_local`, `settled`, `entities`); a later import leaves an entity it already covered alone, so importing the same export again changes nothing and a vote a wallet withdrew here stays withdrawn. Run the import before the likes routes of this node take votes: until the import covers an entity, a vote by a wallet the export already counts adds to the mirrored totals, a vote that wallet withdrew here returns with the export, and a vote re-cast with its exported value keeps the fresh voting power where the old service kept the stored one.

## Points of interest

A place derived from this node's scene deployments carries the `poi` category when one of its parcels is on the effective list served by `POST /dcl-lists/pois`. That list combines stored parcels and the operator's additions and removals. After each full `places-derive` pass and on an independent daily deadline in the same job, the node adds `poi` to enabled derived Genesis places with a listed parcel and removes it from places without one. A successful empty list clears stale tags from those places. A database read failure aborts the reconciliation. Scene tags do not supply `poi`. Disabled places and worlds keep their categories. A mirrored place takes its categories from the upstream Places catalogue.

The daily repair can run alongside catalogue I/O and still runs if derivation
fails. Within one process, only the two POI syncs exclude each other. If the
post-derive sync is active, the daily repair retries in one minute. If the
daily sync is active, derivation finishes without waiting, schedules another
repair in one minute and checks all places on its next full pass.

During a rolling upgrade, an older server can hold `places-poi-category`
for its lifetime and continue doing the daily repair. The new derive owner
retries that lease after a minute. Its ordinary derive passes can overlap
the older server’s repair. Lease acquisition and release leave the local
POI writer free.

Only the daily sync has a 30-second client deadline and a transaction-local
30-second PostgreSQL statement timeout. A successful unrestricted repair sets
the deadline 24 hours ahead without startup jitter. A failed daily repair
retries after an hour unless a derive pass set a new deadline while the
repair ran. That deadline can bring the retry forward or postpone it.
Daily repair metrics use the `places-poi-category` worker label and leave
the derive report intact.

## Visits

A place's `user_visits` is the mirrored, network-wide figure when the place carries one. A place without one, such as a Genesis place derived from this node's content, answers the number of distinct wallets this node's presence archive saw in it over the last 30 days, or 0 when the archive never saw it. The `user_visits` order sorts on the same value. Each presence observation updates the latest sighting for each pointer and wallet. The archive refreshes totals for the affected places. Changes to parcel assignments refresh the previous and current owners. Reads join the totals and count distinct wallets again when the earliest possible expiry passes, even if the collector stops. Sorting applies the same deadline before pagination. Each occupancy pointer counts for one enabled place: the place whose base position it is, or else one whose positions hold it. Ties go to the newest deployment, then to the smallest id. The mapping does not look at whether a place carries a mirrored figure: when a pointer maps to a mirrored place, that place keeps answering the mirrored figure and the local count is not shown, and a derived place on the same parcels gets no count and answers 0.

The local count covers the 100 busiest Genesis City scenes on this node at each collector pass. The collector reads the Pulse population view and records the wallets on each scene’s parcels. A pass runs every `PRESENCE_SNAPSHOT_INTERVAL_SECS`, 60 s by default, so a visit shorter than the interval can fall between two passes. Worlds keep the mirrored figure, which is 0 upstream.

The archive is written only while the presence collector runs: `DATA_WRITES_ENABLED`, or `PRESENCE_COLLECTOR_ENABLED` when set. No posture turns it on for a mirror or an island, so by default a derived place answers 0. A mirror can run the collector without changing the figure of any mirrored place. Keep `PRESENCE_RETENTION_DAYS` unset or at 30 or more; a shorter retention shortens the window.

The old places service computed `user_visits` differently:

- It took a single scene-statistics entry per place: the entry for the base position, else the first of the place's positions that had one. This node merges the wallets of every pointer that maps to the place, so a wallet seen at two parcels of a place counts once.
- It answered 0 for a place without a statistics entry. This node answers the mirrored figure when the place carries one.

Live counts (`user_count`, `most_active`) read the population (see Player counts), not the collector pass: the two describe the same players, but the archive samples them every `PRESENCE_SNAPSHOT_INTERVAL_SECS` and live counts do not wait for it.

## Moderation notices

A disable or a rating upgrade posts a Slack-compatible notice to `PLACES_MODERATION_WEBHOOK`; the events notices post to `SLACK_WEBHOOK` ([events](events.md)). Both are captured in the writing transaction as rows of one outbox, `explore.moderation_hooks` (`channel` is `events`, `places` or `places_ingestion`), and posted by the `moderation-hook` handler on a signal or every minute. It makes six attempts with exponential backoff, rows kept thirty days, nothing posted before the node's first capture. The `events` and `places` channels are posted only with `OPS_WRITES_ENABLED`; the `places_ingestion` channel needs only its webhook ([ingestion notices](#ingestion-notices)). While the database has the table `explore.event_moderation_hooks`, every pass of the job first moves its pending rows into the outbox ([events](events.md)).

## Ingestion notices

`PLACES_INGESTION_WEBHOOK` (or `PLACES_INGESTION_WEBHOOK_FILE`) names a Slack-compatible webhook for what the `places-derive` job does to the catalogue it derives from this node's scenes and local worlds. Unset, the default, the job queues nothing and nothing is posted. Set, the job queues its notices on the `places_ingestion` channel of `explore.moderation_hooks` in the transaction that writes the change, and the `moderation-hook` handler posts them, also on a node without `OPS_WRITES_ENABLED` (the moderation channels still need it). Set it on every replica that can hold the `places-derive` or `moderation-hook` lease. A notice is posted only within 24 hours of being queued: rows still undelivered when the webhook is unset are posted if it is set again within that time, and never after. Slack refuses a message whose thumbnail it cannot fetch; such a message is sent again without the image.

The notices:

- `:tada: New place added` (or `world`): a derived row that did not exist, or an imported or unpublished place that a scene continues, with its What's On link (`PLACES_BASE_URL` with path `/whats-on`), title, description, id, the entity on the content server and the thumbnail.
- `:white_check_mark: Place updated` (or `World`): a derived row now built from another entity, a redeployment. The same body.
- `:x: N places overwritten in: <parcels>`: the derived places a pass removed because a new or updated place of the same pass covers one of their parcels, one notice per pass. A place removed with nothing in its parcels (an undeployment, an unpublish) has no notice.
- `:exclamation: There was an error`, once per entity and at most once per place per hour:
  - a scene whose stored `scene.json` cannot be read (a storage fault). The place keeps its last state and the read is retried every pass; more than 20 in one pass is one notice per hour while it lasts;
  - a scene whose stored `scene.json` is not a JSON object or exceeds 2 MiB. The place is derived from the deployment's metadata alone;
  - a scene deployment whose metadata names no scene or no base parcel, from which no place is derived.

  The last two notify only for deployments signed in the last 24 hours, so enabling the webhook, or syncing old content, does not report every malformed scene the node already holds; at most 20 are queued per pass, the rest on the next passes. Also: three failed full passes in a row.

Not notified: a `scene.json` that is withheld or missing from storage (it may become readable without a redeployment), and local worlds, whose listing is derived in SQL and never rejects a world scene.

The job tells these apart by the entity each derived row records (`raw.entity_id`, written whether the webhook is set or not), so a pass that changes nothing queues nothing, and a row written before that key existed takes it without a notice. Each notice carries a key naming its change (`dedupe_key`, unique per channel while the row is kept), so seeing the same change again queues nothing. One place or world posts at most one new and one updated notice per hour: a world redeployed in a loop posts its first change of each hour, not every redeployment. A pass, a fresh node's first included, queues at most 20 new and updated notices; the rest are counted in one summary. Rows the places mirror writes never notify.

## Content ratings

`PUT /api/places/{id}/rating` and `PUT /api/worlds/{id}/rating` take the old places service's rating codes. The stored code `RP`, which its PUT schema refuses, is accepted as well as `PR`; the code is answered verbatim. A disabled genesis place takes no rating or highlight, as the old service's update matched no such row; the rating audit row is written either way, and the route echoes the sent code as the old one did.

## Disabled reason

The read routes answer `disabled_reason` as one of four codes: `moderation`, `opt_out`, `undeployment` or `overwritten`. An operator who disables a place with a reason in their own words (`PATCH /api/places/{id}/disable`, or the console's place-disable form) makes a moderation disable: the reads answer `moderation`, and the wording is kept in `explore.place_moderation.reason`.

## Highlight images

`PUT /api/places/{id}/highlight` and `PUT /api/worlds/{id}/highlight` (an admin wallet's signed fetch) take an optional `highlighted_image` beside `highlighted`: an `https://` URL or a root-relative path such as `/images/places/banner.jpg`, in printable ASCII (percent-encode anything else), at most 2048 characters. The character after `https://` or `/` may be neither `/` nor `\`, so a protocol-relative value (`//host`, or `/\host`, which browsers read the same way) is refused. `null` clears the image, and a body without the key leaves it as it is. A malformed image answers the body's 400 before the admin check.

The console's `places/place-highlight` and `places/world-highlight` take the same `highlighted_image` and also `clear_highlighted_image`. The console form leaves a blank field out of the body, which keeps the image, so its "Clear image" option sends `clear_highlighted_image: true` to clear it. A clear with an image beside it is refused.

Root-relative paths are accepted because curated values already in the catalogue, such as `/images/places/...`, use them. The routes serve the value verbatim, so a client resolves such a path against the places site's origin, the only origin that serves those files.

The image is kept with the operator's ranking decisions in `explore.place_ranking`, so a places mirror pass or a re-derivation of the row keeps it, and a cleared image stays cleared even when the old places service still lists one. As with the highlight itself, a disabled place records nothing and the route echoes the requested image.

A world-scene place takes its world's image while its own overlay has none, as it takes its world's highlight. Its own image, or its own clear, wins.

The image shares its `explore.place_ranking` row, and that row's single `set_by`, with the ranking:

- A later ranking write, including the data team's daily replace, sets `set_by` to its own actor, so `set_by` no longer names who set the image. The highlight written in the same transaction records the operator in `explore.place_moderation.set_by` until the next moderation decision on the row.
- An image write marks the row as an operator decision, so the TS import of the old places service stops refreshing it (`tooling/migration/sources/places/MAPPING.md`). A ranking or ranking exclusion the row already held keeps that value; set it with the ranking routes to change it.

## Browser origins

The `/api` routes answer CORS for the old services' origin lists (decentraland.org and its subdomains, the places and events sites, local development ports). `EXPLORE_CORS_ORIGINS` appends patterns to every list: comma-separated regular expressions matched against the `Origin` header, for example `^https://explore\.example\.org$`. Each entry is a Rust regular expression anchored with `^` and `$`; `\d` means ASCII digits, and lookaheads and backreferences are not accepted. An entry without both anchors, or one that does not compile, refuses to start.

## Dates

Place and world records carry their dates as node's `Date#toJSON` writes them (`2026-01-01T00:00:00.000Z`), like the old service.

## Stored read columns

Both catalogue legs (`explore.place`, `explore.place_world_local`) store the guarded reads of the raw document that the lists order, filter and project: `like_score_num`, `like_rate_num`, `ranking_num`, `skybox_time_num`, `user_count_num`, `user_visits_num`, `settings_version_num`, `created_at_ts`, `updated_at_ts`, `disabled_at_ts` and the `textsearch` vector. They are generated columns, so the mirror and the local writers do not write them; a row pays the parse once at write time and a page comes from an index (`place_like_score_*_idx`, `place_textsearch_gin`, `place_owner_idx` and their local-leg twins) instead of parsing every row. the hash-named `utc_timestamp` function holds the date guard; `query.rs` pins every expression against the schema. A canonical world scene, which is not a table row, computes the same columns in its SELECT (`typed_columns_sql`). A list sorts, counts and cuts its keys in a `page` CTE and reads the columns of the page alone; the `like_score` order sorts each leg on the score the row answers, the recount's over the mirrored one, reading the sort keys from the leg's partial index.

The content check of the destinations feed is stored too, as the condition of `place_feed_idx` and `place_world_local_feed_idx`: the hash-named `feed_content_ok` function decides on the picture, the title and the creator when the row is written, and a page reads the rows that passed. The key of both is whether the scene is SDK 7, the filter the Explorer sends; `place_sdk7_idx` serves that filter on the other lists that do not name their rows ([workload](../../../DATABASE.md#places-feed-workload)).

## Genesis City world manifest

Every posture serves `GET /world-manifest.json` from the node's blob store.
The leased `explorer-world-manifest` job computes the document from active
Genesis scene pointers and roads, independent of `EXPLORER_MIRRORS_ENABLED`.
A deployment, overwrite, unpublish or pointer repair is visible on the next
15-second check, subject to the publication limits below. Unchanged inputs
allow the job to reuse its last settled result for up to five minutes.

The document contains three lists of `"x,y"` parcels, each sorted by `x`,
then `y`, so equal sets produce the same bytes and ETag.

- `roads` contains the seeded road positions.
- `occupied` includes every active Genesis scene parcel, including roads
  and parcels outside the city. World scenes are separate. Denying a scene
  does not remove its occupied parcels or grant access to its content.
- `empty` contains the rest of the city's 92,598 parcels.

The [desktop client](../../../docs/adr/2026-12-04-world-manifest-computed-natively.md)
still reads the separate Places upload in its two Decentraland environments.

### What a computing node will not publish

A list that is too short hides scenes from every explorer that reads it, so the job holds back in three cases:

- **Content is incomplete.** A syncing node waits for scene readiness.
  With `READ_THROUGH_ENABLED=true` and `SYNC_ENABLED=false`, the node
  never computes a manifest from its partial set. In both cases readers
  keep the last stored document, potentially indefinitely, or receive 503
  with `Retry-After: 60` without one. With both switches off, the job
  publishes the scenes the node holds.
- **The city shrank drastically.** A manifest with under half the held one's occupied parcels is kept back for one hour of unbroken computation, then accepted. The job logs an error when it starts holding (`the computed world manifest has under half the held one's occupied parcels`) and a warning when it accepts. `worldManifestNative.heldSince` tells when the hour began. A restart or a change of the job's holder goes on with it unless more than five minutes passed without a computation. Any pass that did not compute the smaller manifest starts it again: one that waited for content, one that failed, or one whose manifest was no longer under half. On a node that syncs content, a pass waits for content after every takeover of the sync lease, by any process, so a release that restarts the syncing process starts the hour again.
- **No Genesis scene is active.** There is no manifest without an occupied parcel. Nothing is written, a held one is removed after the same hour, and the route answers 503 (`source: world-manifest`).

A change is also published at most once a minute.

### Checking publication

`GET /mirrors` reports the document this replica holds in `worldManifest`.
The shared `world-manifest-native` marker provides `worldManifestNative`.
New reports have `mode` set to `serve`. Check `state` for `published`,
`current`, `heldBack` (the one-minute minimum), `shrinkHeld`, `withdrawn`,
`empty`, `waiting` or `overtaken` (another process wrote the row first).
On failure the marker's `lastError` records the error and the last
successful publisher report remains visible. The public and admin reports
omit the retired `world-manifest` copy job. Its pass row stays in the database
for rollback. If the native marker still holds a comparison from before
the upgrade, `worldManifestNative` is null until a publisher records a pass.

Each committed change wakes the replicas, which also check the row every
five seconds. `Cache-Control: no-cache` asks the client to revalidate on
every use. The blob id is the `ETag`. A matching `If-None-Match`, including
a weak tag, returns 304.

### Switching manifest writers

A fleet already using native publication can roll between versions under
the same `explorer-world-manifest` lease. Keep sync and read-through settings
consistent across all eligible publishers.

For a fleet configured to copy a manifest, use the following sequence.
The old downloader and the native publisher have independent leases and
can overwrite each other's work.

1. Check which Genesis scenes the node holds. Publish wanted scenes through
   the normal signed deployment path. Importing Places catalogue rows alone
   does not populate active scene pointers.
2. Stop and drain all old downloader instances, including standbys, before
   starting a native writer. Remove `WORLD_MANIFEST_UPSTREAM_URL`,
   `WORLD_MANIFEST_MIRROR_INTERVAL_SECS`, their `_FILE` variants and the
   corresponding CLI flags. `serve` rejects nonblank values even with the
   mirrors disabled. Empty environment entries are harmless. The retired
   CLI flags fail argument parsing on every subcommand.
3. Start the native publishers. Keep the stored row and blob. The same
   readiness and shrink checks apply to a previous copy. Clients may keep
   an earlier `max-age=86400` response for a day. Check `GET /mirrors` and
   verify the expected occupied parcels on `GET /world-manifest.json`.

To roll back to a copy, first stop and drain all native publishers and
standbys. Restore the previous binary and settings together, then verify
the next successful download. The nullable `etag` and `last_modified`
columns remain available to the previous writer. Native publication
clears those validators. No schema changes are needed.
