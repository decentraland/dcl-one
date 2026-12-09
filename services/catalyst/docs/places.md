# Places and worlds: like rates, visits, moderation and ingestion notices, browser origins

The places routes answer the old places service (`decentraland/places@e660fbc2`) for the Explorer and its website; `tests/fixtures/explore_parity/README.md` describes the fixtures that pin them. This page covers what a node operator configures or runs for them.

## Places derived from scene deployments

A Genesis City place this node derives from scene deployments differs from the old places service in two fields, an accepted difference: the old service takes `creator_address` from the creator the scene's `scene.json` names (else the entity metadata's `creator`) and `owner` from `metadata.owner`, while a derived place serves the signed deployer as both, so the served `creator_address` and `owner` of a derived place, and the curation and tips that follow them, never name a wallet that scene metadata claims. The derived document keeps those scene-authored values as `metadata_creator` and `metadata_owner`.

The `creator_address` filter of `/api/places`, `/api/map/places` and `/api/destinations` matches, case-insensitively, any of three values: the row's `creator_address` column, `metadata_creator`, and the document's own `creator_address`. On a derived place these are the deployer and the creator its `scene.json` names. On a mirrored place the column holds the old service's `owner` when it has one, else its `creator_address`, so the filter matches both the owner and the creator. Because a deployer can write any wallet into `scene.json`, the filter returns a derived place under a wallet that neither deployed it nor receives its tips; that place's served `creator_address` is still its deployer. Three indexes, `place_creator_idx`, `place_metadata_creator_idx` and `place_raw_creator_idx`, serve the filter.

`GET /api/places` also reads `only_served_creator`, a parameter of this node's own. As `true` beside `creator_address`, it narrows the filter to the column alone, so every row answered serves that wallet as its `creator_address`, and the page and `total` count nothing else; any other value, or the flag without `creator_address`, changes nothing. It reads `place_creator_idx` only. The tip screen in `apps/sites` (`fetchCreatorPlace`) asks with it, so the creator a derived place's `scene.json` names never selects the place it shows and cannot crowd the wallet's own place off the page. The screen applies the same comparison to the rows it receives, which covers a node that does not read the parameter.

## Comparing a derived catalogue with the mirrored one

A node that mirrors the old places service holds its Genesis catalogue as mirrored rows. Turning the mirror off with `PLACES_DERIVE_FROM_CONTENT` on makes the `places-derive` job derive a place from every active scene deployment the node holds. The job neither updates nor removes a Genesis row the mirror wrote, so those rows stay beside the derived ones. Before doing so, measure how the two catalogues differ:

```sh
catalyst explore compare-places --database-url "$DATABASE_URL" --samples 5 | jq .
```

The command is read-only. It derives, in memory, the places a whole-catalogue pass would hold from every active scene deployment, whatever `PLACES_DERIVE_FROM_CONTENT` and `PLACES_MIRROR_UPSTREAM` say on the node, and compares them with the mirrored Genesis rows. Every read shares one read-only transaction, so the scenes and the places come from one instant and no row is written, stamped or pruned; it can run beside a serving node. That transaction holds an `ACCESS SHARE` lock on each table it reads (`content.deployments`, `content.local_entities`, `content.content_files`, `explore.place`) until it ends: a migration that needs an `ACCESS EXCLUSIVE` lock on one of them waits behind it, and the node's traffic on that table queues behind the migration. Do not run it beside `catalyst schema migrate`. It reads every active scene deployment and every mirrored Genesis place once. Logs go to standard error and the report, one JSON object, to standard output. `--samples` (0 to 100, 5 by default) bounds every list of rows in the report; a sampled text is cut to 200 characters and a list to 20 items.

Each derived place is matched to one mirrored row, at most, in three steps:

1. By id: the mirrored row whose id is the UUIDv5 (URL namespace) of the derived place's deployment entity id. That is the id a place takes from the deployment that creates it ([decision](../../../docs/adr/2026-12-02-place-ids-from-the-creating-deployment.md)), wherever its parcels are. A place the old service created with a random id, or one redeployed since it was created, which keeps the id of the deployment that created it (the command does not follow a place back through its redeployments), is matched in the next steps. A disabled row is matched by id only where no enabled row is left on the derived place's base parcel once the enabled rows are matched by id: the old service lists that enabled row there, so the derived place is matched to it in the next step. The disabled row is left to the later steps: another derived place that shares one of its parcels, with no enabled row there, can still be matched to it, and otherwise it ends in `only_mirrored`. That is the case of a place replaced by another scene's place, whose scene was then undeployed so the first scene is active again.
2. By base parcel: among the rows left, the one with the same base parcel; an enabled row first, then the newest deployment, then the smallest id.
3. By a shared parcel: among the rows left, an enabled row first, then the row sharing the most parcels, then as on a base parcel. A disabled row is matched only where no enabled row shares a parcel, so a derived place whose only neighbour is a disabled row left by a replaced scene is matched to it rather than counted in `only_derived`. The derived places are taken in base parcel order, each to its best row still free.

`totals`:

- `scenes`: active scene deployments read; `scenes_without_a_place` of them name no scene or no base parcel, and no place is derived from them.
- `derived`: the places the pass would hold, one per base parcel (a later deployment on a base parcel replaces an earlier one); `mirrored`: the mirrored Genesis rows, disabled ones included.
- `matched_by_id`: pairs on the id; `matched`: pairs on the base parcel; `matched_by_overlap`: pairs on a shared parcel alone.
- `only_derived`: derived places with no mirrored row. A scene this node accepted itself and the old service does not list is among them only when no mirrored row is left for it in the steps above: a disabled row can be, by its id, on its base parcel, or by a parcel no enabled row shares.
- `only_mirrored`: mirrored rows with no derived place; `only_mirrored_disabled` of them are disabled.

`derived` is `matched_by_id` + `matched` + `matched_by_overlap` + `only_derived`, and `mirrored` is `matched_by_id` + `matched` + `matched_by_overlap` + `only_mirrored`. `only_derived` and `only_mirrored` list sample rows of each.

`fields` has one entry per compared field, over the pairs matched on their base parcel, except `base_position`, on which those pairs agree by construction. `matched_by_id.fields` and `matched_by_overlap.fields` have every field, `base_position` included, for the pairs matched by id and by a shared parcel; `matched_by_id.samples` names those pairs with both base parcels, and `matched_by_overlap.samples` also says how many parcels they share. Each entry carries:

- `differing`: the pairs whose values differ;
- `following_legacy_rule`: how many of those hold, on the mirrored side, exactly what the old service's rule gives for the same scene. The rest are differences the rule does not account for: a mirrored row that is stale, edited, or built from another deployment. A field with no such rule omits the key;
- `legacy_rule_note`, on `image` only: how its `following_legacy_rule` is decided, since the command does not rebuild the old service's image (below);
- `order_only`, on `positions` only: the pairs that cover the same parcels and store the list differently (another order, or a parcel repeated). They are not in `differing`;
- `expected_to_differ` and `reason`, on `owner` and `creator_address`: a pair may differ by design (below);
- `differing_as_expected`, on the same two: how many of `differing` are such pairs. A pair can count both here and in `following_legacy_rule` (a scene that names no owner, whose mirrored row stores none, and whose derived place serves the signer), so the two do not add up;
- `unexplained`, on every field: the pairs of `differing` that neither `following_legacy_rule` nor `differing_as_expected` counts, each pair once. On a field with neither rule it equals `differing`;
- `samples`: rows with both values, the ones neither a legacy rule nor an expected difference accounts for first. On `owner` and `creator_address` each sample says whether it differs as expected (`as_expected`).

The values are compared as stored, apart from representation: an empty text counts as none, wallets compare in lowercase, `deployed_at` to the millisecond, `image` by the content hash after `/contents/`, since each catalogue names its own content server, and `positions` as a set of parcels, since the map and the derive job's overlap check read them without order. The compared fields and the old service's rule for each:

| Field | Derived place | Old service's rule |
| --- | --- | --- |
| `title` | the scene's title, trimmed; none when empty | the first 50 characters, or `Untitled` |
| `description` | the scene's description, trimmed | the description with its markup stripped, safe links kept |
| `positions` | the scene's parcels in the order it lists them | the deployment's pointers, sorted; compared as a set, and a difference of order alone is counted in `order_only` |
| `base_position` | the scene's base parcel, else the deployment's first pointer | the scene's base parcel, else the first sorted pointer |
| `owner` | what the derive job serves ([above](#places-derived-from-scene-deployments)) | the scene metadata's `owner` |
| `creator_address` | what the derive job serves, from the deployment's metadata (the command does not read `scene.json`) | the creator the scene names |
| `contact_name` | the scene's contact name | the same, none when it is the template's `author-name` |
| `content_rating` | the scene's rating, none when it names none | the scene's rating in the stored codes (`E` reads `T`, `M` reads `A`, none or unknown reads `RP`); on a redeployment the old service keeps a place's stricter earlier rating, which counts here as not following the rule |
| `categories` | at most three known categories from the scene's tags | none; compared as a set, without `poi` and `featured` |
| `image` | the scene's navmap thumbnail among its files | without a thumbnail the old service stores a generated map image, and a derived place none. The command does not rebuild that image's URL: a differing pair follows the rule when the derived image is none and the mirrored one is not a content file (no `/contents/` hash). With a thumbnail on either side, a differing pair does not follow it |
| `sdk` | the scene's `runtimeVersion` | none |
| `deployed_at` | the deployment's timestamp | none |
| `disabled` | never | none; an operator's or the old service's disable |

Expected differences:

- `owner` and `creator_address`: a derived place can serve the address that signed its deployment ([above](#places-derived-from-scene-deployments)), and the old service stores what the scene names. The command decides each pair by the value it observes, not by the derive rule: a differing pair counts in `differing_as_expected` when the derived value is the deployment's signer, in lowercase, and the mirrored value is another. A differing pair whose derived value is not the signer is not expected. Their `following_legacy_rule` counts the rows where the mirrored value is the one the scene names.
- `not_compared` lists what differs by construction and is not compared row by row: the id (the derive job decides a place's id when it writes the row and the command does not evaluate it: the `id` of an `only_derived` row is the base parcel id the derivation computes, which the job may replace; a mirrored row is matched on its id only in the first step above, and the command does not evaluate what is recorded under the old id, such as this node's likes and favorites and an operator's moderation and ranking decisions), the counters and rates (`likes`, `dislikes`, `favorites`, `like_rate`, `like_score`, `user_visits`), curation (`highlighted`, `highlighted_image`, `ranking`, `exclude_from_ranking`, the `poi` and `featured` categories), `created_at` and `updated_at`, and the world flag (only Genesis rows are read).

Two things the job does are outside the comparison. It reads each scene's stored `scene.json` for `sdk` and the scene's creator, where the command reads the deployment's metadata alone. And it applies the moderation and ranking decisions an operator recorded for a place id to the row it writes under that id; the command applies none.

## Player counts

Genesis City cards and the most-active sort use the player count recorded for each hot scene’s base parcel. World cards use the recorded world population. Both come from the latest presence snapshot, collected every five minutes by default and cached by Places for 30 seconds. The optional connected-wallet list comes from the scene or world room. The catalogue’s `as_of` marks the catalogue mirror’s last pass.

## Like rates

A place or world carries `likes`, `dislikes`, `like_rate` and `like_score` (the Wilson lower bound over the voters whose activity reaches 100). The mirror brings the old places service's aggregates, not its voters. A vote on this node is a fact in `explore.user_likes` with the wallet's voting power at vote time (asked of the Snapshot score API `SNAPSHOT_SCORE_URL` names: `NODE_POSTURE=mirror` sets `https://score.snapshot.org/`, island, journey and a node with no posture leave it empty; empty, every vote carries 0 and none qualifies, and a node with user writes on logs a startup warning), and the served rate is computed over the old service's qualified votes reconstructed from the mirrored aggregates plus this node's; it is stored on `explore.place_interaction_counts` once a local vote qualifies. In that reconstruction a wallet that voted there and here counts twice.

Only a node with `DATA_WRITES_ENABLED` records local votes: without it every favorite and like write answers the writes-disabled error before Snapshot is asked. The mirror posture leaves `DATA_WRITES_ENABLED` off by default, so a stock mirror serves the mirrored aggregates and asks Snapshot for nothing; its `SNAPSHOT_SCORE_URL` default takes effect once the operator turns user writes on.

The old places service's own vote rows are the ground truth. Export them from the old places database and import them once:

```sh
psql "$OLD_PLACES_DATABASE_URL" -Atc "COPY (SELECT row_to_json(l) FROM user_likes l) TO STDOUT" > user_likes.jsonl
catalyst explore import-likes --database-url "$DATABASE_URL" --file user_likes.jsonl
```

Each row becomes a fact marked as imported in its `source` column, with its voting power at vote time (an export names the entity `entity_id` or `place_id`; both are read). A wallet that already voted here keeps its local fact, so nobody counts twice, and a later local vote replaces the imported one. Each entity is settled and recounted in its own transaction: a vote on a settled entity waits for that entity alone, and a stopped import keeps what it settled. A malformed line imports nothing and names itself. The import settles an entity once; a fresher export adds nothing to a settled entity, so export the rows after the old service stops taking votes. An entity the import covered takes its likes, dislikes, like rate and like score from the fact table alone, even after its imported voters withdraw; the mirrored totals, which count the same voters, stay out of its answer. The command prints the outcome as JSON (`read`, `imported`, `kept_local`, `settled`, `entities`); a later import leaves an entity it already covered alone, so importing the same export again changes nothing and a vote a wallet withdrew here stays withdrawn. Run the import before the likes routes of this node take votes: until the import covers an entity, a vote by a wallet the export already counts adds to the mirrored totals, a vote that wallet withdrew here returns with the export, and a vote re-cast with its exported value keeps the fresh voting power where the old service kept the stored one.

## Points of interest

A place derived from this node's scene deployments carries the `poi` category when one of its parcels is on the points-of-interest list that `POST /pois` serves: the lists mirror's copy (`EXPLORER_LISTS_SOURCE_URL`) plus the parcels an operator adds or hides through the admin POI routes. The list is applied after every full pass of `places-derive` and once a day by the `places-poi-category` job (first a day after boot), adding `poi` to an enabled Genesis place whose parcels are listed and removing it once none is. A scene's own `poi` tag counts for nothing. Disabled places and worlds keep their categories, and a mirrored place takes its categories from the upstream catalogue. Nothing is removed until the lists mirror holds the list, so a node without a lists source keeps the categories its places already hold, and parcels an operator adds there only add `poi`.

## Visits

A place's `user_visits` is the mirrored, network-wide figure when the place carries one. A place without one, such as a Genesis place derived from this node's content, answers the number of distinct wallets this node's presence archive saw in it over the last 30 days, or 0 when the archive never saw it. The `user_visits` order sorts on the same value. The `place-visits` job computes the local count every hour from `presence.scene_occupancy` into `explore.place_visits`. Each occupancy pointer counts for one enabled place: the place whose base position it is, or else one whose positions hold it. Ties go to the newest deployment, then to the smallest id. The mapping does not look at whether a place carries a mirrored figure: when a pointer maps to a mirrored place, that place keeps answering the mirrored figure and the local count is not shown, and a derived place on the same parcels gets no count and answers 0.

The local count covers only the population this node observes, not the whole network. That population is the scene rooms of this node's comms in the realm `PRESENCE_GENESIS_REALM` (`main`), for the 100 busiest scenes of each collector pass. A pass runs every `PRESENCE_SNAPSHOT_INTERVAL_SECS`, 300 s by default, so a visit shorter than the interval can fall between two passes. Worlds keep the mirrored figure, which is 0 upstream.

The archive is written only while the presence collector runs: `DATA_WRITES_ENABLED`, or `PRESENCE_COLLECTOR_ENABLED` when set. No posture turns it on for a mirror or an island, so by default a derived place answers 0. A mirror can run the collector without changing the figure of any mirrored place. Keep `PRESENCE_RETENTION_DAYS` unset or at 30 or more; a shorter retention shortens the window.

The old places service computed `user_visits` differently:

- It took a single scene-statistics entry per place: the entry for the base position, else the first of the place's positions that had one. This node merges the wallets of every pointer that maps to the place, so a wallet seen at two parcels of a place counts once.
- It answered 0 for a place without a statistics entry. This node answers the mirrored figure when the place carries one.

Live counts (`user_count`, `most_active`) read the latest collector pass in the same way and describe the same population.

## Moderation notices

A disable or a rating upgrade posts a Slack-compatible notice to `PLACES_MODERATION_WEBHOOK`; the events notices post to `SLACK_WEBHOOK` ([events](events.md)). Both are captured in the writing transaction as rows of one outbox, `explore.moderation_hooks` (`channel` is `events`, `places` or `places_ingestion`), and posted by the `moderation-hook` job every minute: six attempts with exponential backoff, rows kept thirty days, nothing posted before the node's first capture. The `events` and `places` channels are posted only with `OPS_WRITES_ENABLED`; the `places_ingestion` channel needs only its webhook ([ingestion notices](#ingestion-notices)). While the database has the table `explore.event_moderation_hooks`, every pass of the job first moves its pending rows into the outbox ([events](events.md)).

## Ingestion notices

`PLACES_INGESTION_WEBHOOK` (or `PLACES_INGESTION_WEBHOOK_FILE`) names a Slack-compatible webhook for what the `places-derive` job does to the catalogue it derives from this node's scenes and local worlds. Unset, the default, the job queues nothing and nothing is posted. Set, the job queues its notices on the `places_ingestion` channel of `explore.moderation_hooks` in the transaction that writes the change, and the `moderation-hook` job posts them, also on a node without `OPS_WRITES_ENABLED` (the moderation channels still need it). Set it on every replica that can hold the `places-derive` or `moderation-hook` lease. A notice is posted only within 24 hours of being queued: rows still undelivered when the webhook is unset are posted if it is set again within that time, and never after. Slack refuses a message whose thumbnail it cannot fetch; such a message is sent again without the image.

The notices:

- `:tada: New place added` (or `world`): a derived row that did not exist, with its What's On link (`PLACES_BASE_URL` with path `/whats-on`), title, description, id, the entity on the content server and the thumbnail.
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
