# Copying production data into another deployment

Use this guide to copy Decentraland production data into another deployment,
including dcl.dev. It lists what to keep, what to restart, and the order to run
the existing tools. Missing import paths are called out; a completed database
copy does not mean every feature has its data.

Commands run from the repository root using the `catalyst` binary from the same
checkout. Supply addresses, credentials, file paths and keys through private
operator configuration. Keep them out of git and public reports.

## Start here

The goal is to populate dcl.dev with production (.org) data. There are three
ways to obtain it:

| Method | Examples | What it does |
| --- | --- | --- |
| Database and file import | Friends, photos, collections, Worlds, What's On | Copies saved records and files using the scripts below. |
| Download from production services | Profiles, Genesis scenes, `dcl-lists`, `feature-flags`, `denylist.json` | Existing background workers fetch and store the data. Verify the initial copy. Keeping it updated afterward is a separate decision. |
| Read the blockchain or rebuild | LAND/NFT ownership, map tiles, current prices | Recreates the target's view from the chain or another configured source. |

A database import is not continuous syncing. A working sync is not proof of a
complete initial copy. Check the records and files required by each feature.
This guide describes available tools; it does not say what has run on dcl.dev.

**Order:** prepare the target → copy required files → copy Genesis content →
import databases → copy remaining media/configuration → rebuild and verify.
Start with [Run order](#run-order). Use the [source table](#database-sources)
for each service and [known limits](#known-limits-and-data-to-check) for omissions.
The [tool inventory](#tools-and-when-to-use-them) also covers schema upgrades and
one-off repairs.

| Data group | Examples | Action |
| --- | --- | --- |
| Keep | Profiles, files, saved Going responses, earned badges and saved progress | Use the [source copy paths](#production-data-and-transfer-methods). |
| Restart | Sign-in requests, live calls, online counts and unfinished visit timers | Follow [temporary requests and live sessions](#temporary-requests-and-live-session-data). |
| Rebuild | Ownership views, map tiles and current prices | Follow [step 6](#6-rebuild-chain-data-and-generated-caches). |

Do not migrate SNS/SQS; preserve their saved results instead.

In this guide, `events` means What's On listings, such as concerts and meetups,
not service messages or analytics. Saved Going responses (RSVPs) are copied;
live attendance counts restart. Earned badges and saved progress are copied;
unfinished visit timers are not.

## Choose how dcl.dev will be used

- **Full production-data test:** restrict access to migration operators. Use
  read-only source accounts or restored snapshots, and separate target DB/storage.
  Keep target user writes, email, payments, transaction relays, validator callbacks
  and forum/Slack posts disabled. Do not supply production signing credentials or
  transfer provider ownership. Copied orders and balances must not execute twice.
- **Public development site:** use public catalogues and synthetic test users.
  The full imports also contain private photos, emails, moderation evidence and
  secrets. Follow [public-copy exclusions](#public-development-copy-exclusions).
- **Production replacement:** first rehearse on a separate target. Then stop
  source writes, take final snapshots, verify the copy and transfer responsibility.
  Money-related services need the separate handover in step 7. Never leave two
  deployments sending payments/notices or accepting competing writes.

Production Builder data requires `ETH_NETWORK=mainnet`: Amoy/testnet does not
translate Polygon mainnet contracts or URNs. Preserve each source's chain.

For public catalogues, the development `mirror` profile already downloads data
and fetches content on request. Follow [Development](development.md). It is not
an isolated or complete production-data copy.

## Public development copy exclusions

A public dcl.dev must use public feeds and synthetic test data. Do not run the
production `run` or `blobs` commands below on it: the full imports contain private
data and the tools have no general anonymization step. Use a separate restricted
target for the full copy.

<details>
<summary>Which production data must stay out of a public copy?</summary>

| Omitted production source | Data that must stay out |
| --- | --- |
| `notifications-workers` | Subscription/unconfirmed email addresses and codes, opt-outs, inboxes and read state. |
| `camera-reel-service` | Private photos, their metadata and original/thumbnail files; the importer is not a public-photo filter. |
| `comms-gatekeeper` | Moderation records, bans, warnings, player connections and stream credentials. |
| `social-service-ea`, `referral-server` | Private relationships/settings, membership requests, blocks/mutes, referral emails and progress. Public communities can come from the configured public mirror. |
| `world-storage-service`, `worlds-content-server` | Player/world stored data, encrypted environment values, access secrets, permissions and private World content. Do not supply production encryption keys. |
| `builder-server` | Unpublished collections/items, curations, private file contents and internal timeline records. |
| `events`, `places`, `badges`, `signatures-server` | Full imports also carry user-specific subscriptions/Going responses, likes/favorites, progress or signed actions; use public feeds and synthetic cases instead. |
| The four explicit handover sources | Financial records, signed orders, private outfits/lists and personal notification requests; keep all four out. |

The tools provide no general anonymization or redaction pass. Do not assume that
disabling jobs or hiding a page scrubs imported data. If a restricted rehearsal
must later become public, populate a separate clean target from public feeds and
synthetic data rather than exposing its production database or storage.

</details>

## Run order

### 1. Prepare the target and source snapshots

Use Python 3.11+ and `psql`/libpq 16+; S3 copying additionally needs `boto3`.
The [importer README](../tooling/migration/README.md) documents TLS and credential
handling. Supply `DATABASE_URL` for the CLI, `TARGET_DATABASE_URL` for the importer
(both pointing to the same target), the source variables in the
[source table](#database-sources), and `STORAGE_ROOT_FOLDER`. Reserve space for source snapshots, blob copies and staged
extracts, including whole-source dry runs.

For a **new** destination:

```sh
catalyst schema apply
catalyst schema status
python3 tooling/migration/migrate.py list
python3 tooling/migration/migrate.py check
```

`check` without URLs validates manifests only. With source URLs it checks extract
columns; with the target URL it compiles loads against empty staging tables and
rolls back. It does not prove real rows or files will load. Check source snapshots
against the pinned mappings before use.

Disable target user writes, jobs and external effects before loading. Also
disable storage garbage collection, which automatically deletes unreferenced files.
Only the preparation workers explicitly required in steps 3 and 6 are exceptions
to the job shutdown; external effects and user writes remain disabled. Keep
`CREATE_WRITES_ENABLED=false` for Builder. Disable mirrors of imported services
before their loads (`PLACES_MIRROR_UPSTREAM`, `WORLDS_MIRROR_UPSTREAM`,
`COMMUNITIES_MIRROR_UPSTREAM`, and each mapping's other switches). An events
mirror may coexist during repeated imports, but must stop at authoritative
cutover. Do not simply disable all mirrors: chain/catalogue rebuilds still need
their configured sources. `NODE_POSTURE=mirror` supplies defaults; verify the
effective configuration rather than assuming an unset variable disables a feed.

### 2. Copy files that must precede rows

```sh
python3 tooling/migration/migrate.py blobs worlds-content-server --from-dir "$WORLDS_OBJECTS" --to "$STORAGE_ROOT_FOLDER"
python3 tooling/migration/migrate.py blobs camera-reel-service --from-dir "$CAMERA_OBJECTS" --object-metadata "$CAMERA_OBJECT_METADATA" --to "$STORAGE_ROOT_FOLDER"
```

- World blobs go **before places as well as worlds**. Export the source's
  effective `BLOCKED_WORLD_NAMES` as `WORLD_BLOCKED_NAMES_FILE`, a JSON array.
  A nonempty array currently stops the World import: do not replace it with `[]`
  to bypass the missing exact-name policy. Export the whitelist and default
  `MAX_SIZE` for `worlds-limits` too.
- Camera needs an offline, consistent DB/object snapshot; `CAMERA_OBJECT_METADATA`
  is the original-object JSONL MIME inventory. Set `CAMERA_REEL_IMPORT_API_URL`
  exactly as the [Camera mapping](../tooling/migration/sources/camera-reel-service/MAPPING.md)
  requires for both source and target. Changed origins and historical direct links
  require a separate routing decision. Missing thumbnails cannot be regenerated
  as substitutes.
- **Builder has no built-in blob copier.** Transfer exact bytes into the target's
  `item-files` tree, verify hashes/sizes and populate
  `dcl_migration.blob_inventory` as its mapping requires before `item_content`.
  Verify actual stored bytes independently: the row import does not do that check.
- **Shop outfit thumbnails also need an external copier** and inventory entries,
  as the Shop mapping specifies. Do this before the explicit Shop handover.

Keep garbage collection off until rows reference the copied files; otherwise
the files can be deleted. Do not treat `blob_missing` records or bypass flags
as evidence of a complete copy.

### 3. Copy Genesis content before dependent database imports

Catalyst downloads scene/profile records, signing proofs (auth chains) and files
from production peers. It can also fetch missing content when requested
(read-through); this alone does not produce a complete copy. Do not import
`content.*` through SQL. Run the content-sync and retry workers for this step;
keep target user writes, unrelated jobs, external effects, storage collection and content-history
pruning disabled. The sync process needs `FLEET_JOBS_ENABLED=true`; setting it
false also disables sync. This does not replace the individual safeguards on
other jobs and imported-service mirrors.

To copy all content still available from peers, enable `SYNC_ENABLED`, configure
production peers through `SYNC_SOURCE`
(or DAO discovery through `SYNC_FROM_DAO`), use `SYNC_FROM_TIMESTAMP_MS=0`, and
include `profile` and `scene` in `SYNC_ENTITY_TYPES` (empty selects all types).
Set `SYNC_PROFILE_MAX_AGE_DAYS=0` to include older profiles; the default is 365 days.
Compare the required source records and files with the target and inspect failed downloads. A working
fetch-on-request alone does not prove a complete stored copy.

**Completion gate:** wait until the initial scene sync has finished, compare the
required Genesis scene records and files against the source, and resolve failed
or undecided scene downloads. The [sync metrics](../services/catalyst/docs/metrics/sync.md)
report bootstrap and failed-deployment state, but a ready status alone is not a
proof that every required scene is stored. Do not proceed to the dependent
imports with unresolved required scenes.

After active profiles are present, repair their separately named avatar renders:

```sh
catalyst content repair-profile-snapshots
```

This uses the target's `DATABASE_URL`, `STORAGE_ROOT_FOLDER` and `SYNC_SOURCE`.

### 4. Import nonfinancial sources in dependency order

For each command below, first execute the same command with `--dry-run`, inspect
its counts/skips, then execute it without that flag. All other prerequisites must
already hold, including completed Genesis content preparation in
[step 3](#3-copy-genesis-content-before-dependent-database-imports), Builder's external file transfer and `FORUM_URL`.
This is the full sequence for a restricted rehearsal or authoritative replacement;
public development copies use the exclusions above and do not run this block.

```sh
python3 tooling/migration/migrate.py run places
python3 tooling/migration/migrate.py run worlds-content-server --worlds-blocked-names "$WORLD_BLOCKED_NAMES_FILE"
```

Before the next commands, verify the imported catalogue's required Genesis scenes
have their `content.deployments` records and `content.active_pointers` bindings
from step 3. Comms resolves each scene's admin/ban identity from those records and
aborts on missing or ambiguous bindings. Saved scene/player data uses those same
records to choose its scene namespace; importing it early can select a fallback
namespace instead. Stop and repair missing bindings before either import.

```sh
python3 tooling/migration/migrate.py run comms-gatekeeper
python3 tooling/migration/migrate.py run world-storage-service
python3 tooling/migration/migrate.py run social-service-ea
python3 tooling/migration/migrate.py run referral-server
python3 tooling/migration/migrate.py run events
python3 tooling/migration/migrate.py run notifications-workers
python3 tooling/migration/migrate.py run badges
python3 tooling/migration/migrate.py run builder-server
python3 tooling/migration/migrate.py run camera-reel-service
python3 tooling/migration/migrate.py run signatures-server
```

The engine checks dependencies against completed target checkpoints; separate
commands do not remove those checks. The shorter `run all` computes an order but
excludes the four [handover sources](#7-handle-explicit-handovers-separately)
and still needs every file/configuration prerequisite. `--skip-unconfigured` deliberately omits sources; it cannot establish
that all data was copied. Do not use it to hide an unavailable required source.

### 5. Copy row-dependent media and operator configuration

```sh
python3 tooling/migration/migrate.py blobs badges --to "$BADGES_ASSETS_DIR"
python3 tooling/migration/migrate.py blobs social-service-ea --to "$STORAGE_ROOT_FOLDER"
python3 tooling/migration/migrate.py blobs events --to "$STORAGE_ROOT_FOLDER"
python3 tooling/migration/migrate.py blobs badges --verify --to "$BADGES_ASSETS_DIR"
# Retry missing community pictures; this source has no --verify.
python3 tooling/migration/migrate.py blobs social-service-ea --to "$STORAGE_ROOT_FOLDER"
python3 tooling/migration/migrate.py blobs events --verify --to "$STORAGE_ROOT_FOLDER"
python3 tooling/migration/migrate.py blobs worlds-content-server --verify --to "$STORAGE_ROOT_FOLDER"
python3 tooling/migration/migrate.py blobs camera-reel-service --verify --to "$STORAGE_ROOT_FOLDER"
```

Community thumbnails do not support `--verify`. Their repeated copy command
retries only imported communities still without a thumbnail and keeps pictures
already held by the node. Check its report: resolve failed, invalid or corrupt
pictures, and distinguish genuinely absent upstream pictures from transfer
failures. This retry is not a full audit of bytes already stored. The other four
media sources above retain their supported `--verify` checks.

Use `--from-dir` or `--from-url` for those media commands when the documented CDN
is not the export source. Seed World limits and events moderators from the actual
source configuration (`EVENTS_MODERATOR_ADDRESSES` below is its `ADMIN_ADDRESSES`):

```sh
python3 tooling/migration/migrate.py worlds-limits "$WORLD_WHITELIST_FILE" --max-size-mb "$WORLD_DEFAULT_MAX_SIZE_MB"
catalyst explore moderators-add --addresses "$EVENTS_MODERATOR_ADDRESSES" --added-by "$OPERATOR_WALLET"
```

Import the content denylist using
the [README's command and zero-missing check](../tooling/migration/README.md#before-a-cutover-run).
See [events operations](../services/catalyst/docs/events.md) for moderator checks.
Transfer encryption keys only through deployment secret configuration.

### 6. Rebuild chain data and generated caches

Imposters are generated scene images used for distant views. To copy an existing
renderer imposter cache:

```sh
catalyst bvimposters seed "$IMPOSTER_REALM_CACHE" --store-root "$BVIMPOSTERS_STORE_ROOT"
```

Chain indexers and catalogue mirrors rebuild NFT ownership, collections/items,
sales, orders and registry state. Check chain IDs, processing/publication progress, delay, conflicting chain state
and completed catalogue copies. An imported Builder collection
still needs the catalogue's readiness to answer its published state. Follow the
[chain cursor ownership decision](adr/2026-11-20-chain-index-cursor-ownership.md)
and [catalogue mirror proof](adr/2026-11-25-mainnet-catalogue-mirror-proof.md).

Asset bundles, manifests, screenshots and imposter/CDN objects are a separate
result set: check fetching on request, or copy/rebuild the required objects
and test the target's URLs. They are not included in the 16 SQL sources.

For `dcl-lists`, `feature-flags` and remote denylists, configure the production
sources and check the stored values against them. Follow the
[Development upstream inventory](development.md#production-apis-in-use). Decide
separately whether to keep those feeds updating after the initial copy.

### 7. Handle explicit handovers separately

Only after the source writer freeze, settled in-flight operations, verified
backup restore, file preparation and disabled target money-moving jobs:

```sh
python3 tooling/migration/migrate.py run credits-server --dry-run
python3 tooling/migration/migrate.py run shop-server --dry-run
python3 tooling/migration/migrate.py run marketplace-server --dry-run
python3 tooling/migration/migrate.py run marketplace-favorites-server --dry-run
```

Resolve every guard failure, reconcile balances/treasury and signed-order state,
then run each approved handover command without `--dry-run`. These are not part of
the development-copy sequence. For treasury only, the documented selection is
`run shop-server --step treasury_ledger --step treasury_pending_refill`; its guard
is included automatically. A full Shop run includes treasury as well as outfits.

The existing imports have these coverage limits:

| Limit | Reason and affected use case |
| --- | --- |
| MANA-denominated credits are not a node balance | They remain spendable on-chain until expiry; importing them as a second balance would allow double spending. A holder can use the original credit on-chain, but does not see it added to the node's USD credit balance. |
| Later Apple refunds do not reverse imported credits automatically | Apple purchases import as grants, but the node has no App Store refund integration. If a buyer receives a refund after handover, the imported credits are not automatically removed. |
| Transaction relay history is not imported | The source history lacks the chain/contract mapping the target requires. Looking up an older relayed transaction in the target cannot rely on this migration to supply its record. |

These limits need resolution or explicit acceptance before a live handover;
a completed checkpoint does not resolve them.

## Queues: preserve results, not messages

Do not migrate SNS topics, SQS queues, dead-letter queues or old queue offsets.
Copy their saved results: content files, inbox notices, read/unread state, badge
progress and generated files. Before replacing production, let old consumers
finish or reconcile the outcomes against frozen source data. Replaying the
backlog can duplicate email, payments and rewards.

Before enabling notification producers:

- Follow **Cutover and duplicate events** in the notifications mapping, including
  its final pass and full `notification` and `broadcast` step restarts. An
  incremental pass alone misses changes outside its timestamp range.
- Follow [Events activation](../services/catalyst/docs/events.md#activation-with-imported-event-history).
- After chain indexes catch up, use the stopped events-notifier's final SQL
  positions with `catalyst shop notice-rewind`, first with `--dry-run`. Follow
  [Shop notices](../services/catalyst/docs/shop-notices.md#cutover-from-events-notifier)
  for duplicate risks and checks. These positions are not SQS offsets.

Imported inbox state does not imply that old email-delivery work was copied.
The [notification decision](adr/2026-11-01-event-notification-delivery.md) describes
how DCL-One saves and delivers new notices.

## Resume, final verification and activation

```sh
python3 tooling/migration/migrate.py status
python3 tooling/migration/migrate.py run events --since last
```

A plain run resumes interrupted batches; completed runs re-read an overlap.
Do not edit checkpoints to skip failures. Dry runs roll back target rows, but may
advance sequences and lock rows; run them off serving traffic. Imports are not a
continuous replication system: most steps do not detect upstream deletions.
`whole` reconciliation steps are the explicit exceptions. Before activation, use
a fresh separate destination for the authoritative frozen snapshot, or reconcile
deletions explicitly. Never clear an existing authoritative database to fit it.
For Builder's guarded final refresh use its mapping's **Start over** procedure,
only while the target has taken no creator writes; `--restart` alone is not that
procedure. Repeat file checks after the final row pass.

Record the following in a private operator report, without source row values or
credentials in public documentation:

1. Source revisions/snapshot times, target binary/schema version, enabled sources
   and the service coverage classification; list every omission.
2. Completed steps, row counts and explained skips/conflicts; compare source and
   target identities, deletes, memberships, moderation and permissions, not only
   totals. Missing required records fail acceptance.
3. Blob verification, actual Builder/Shop file checks and successful target URLs
   for representative media, content, scenes and historical photos.
4. Chain/catalogue/content readiness and permissions checks; money reconciliation
   where applicable. HTTP health alone is insufficient.
5. Measured run duration, rows/bytes transferred, storage use, outstanding retries
   and restore rehearsal. No migration performance is implied by this guide.
6. For live activation, the writer freeze, final reconciliation, provider transfer
   and controlled enabling of target jobs/writes. Verify no duplicate notices or
   payments. If activation fails, keep writers closed and restore the matched
   target DB/storage backup; reopening the source after target writes requires a
   reconciliation plan, not simply switching traffic back.

Only enable garbage collection after imported rows reference the verified files.
Retain migration checkpoints and inventories through final acceptance and the recovery window;
the importer README describes their eventual removal.

## Reference: sources, coverage and temporary data

<details>
<summary>All 16 sources and existing copy paths</summary>

## Production data and transfer methods

### Database sources

The engine currently has 16 source manifests. Each link below is the authoritative
mapping, including omissions, source revision, skips and additional prerequisites.
`list` prints every step and table; use it rather than maintaining a second SQL list.

| Feature / source mapping | Connection variable | Saved data and required preparation |
| --- | --- | --- |
| Badges — [badges](../tooling/migration/sources/badges/MAPPING.md) | `BADGES_DATABASE_URL` | Badge definitions, visit rules, saved progress and earned tiers, so achievements remain visible. Copy badge pictures after rows. Open visit timers are excluded. |
| Wearable/emote creation — [builder-server](../tooling/migration/sources/builder-server/MAPPING.md) | `BUILDER_SERVER_DATABASE_URL` | Collections, items, review decisions/history and signed item-slot approvals. Copy item files and record their inventory first; set `FORUM_URL`; keep creator writes closed. |
| Photo gallery — [camera-reel-service](../tooling/migration/sources/camera-reel-service/MAPPING.md) | `CAMERA_REEL_DATABASE_URL` | Saved photos and their details. First stop source changes and copy original/thumbnail files with their file-type inventory. |
| Discovery and map destinations — [places](../tooling/migration/sources/places/MAPPING.md) | `PLACES_DATABASE_URL` | Destination records, World scene identities, moderation, rankings, favorites, likes and roads. Copy World thumbnails first. |
| Published Worlds — [worlds-content-server](../tooling/migration/sources/worlds-content-server/MAPPING.md) | `WORLDS_CONTENT_SERVER_DATABASE_URL` | Worlds, scenes, access permissions and size-limit blocks, so scenes load with the same access rules. **After places**; files and the source's blocked-name export are required. |
| Scene safety and streaming — [comms-gatekeeper](../tooling/migration/sources/comms-gatekeeper/MAPPING.md) | `COMMS_GATEKEEPER_DATABASE_URL` | Admin grants, bans, warnings, saved stream credentials and connection records used for moderation. **After places and worlds-content-server**, with Genesis content already synced. Live calls are separate. |
| What's On scheduled activities — [events](../tooling/migration/sources/events/MAPPING.md) | `EVENTS_DATABASE_URL` | Activity listings, repeat schedules, saved Going responses, notification subscriptions and settings. Copy posters after rows; seed moderators from configuration. No live headcount is transferred. |
| Notification inbox and email preferences — [notifications-workers](../tooling/migration/sources/notifications-workers/MAPPING.md) | `NOTIFICATIONS_DATABASE_URL` | Saved notices, read/unread state, broadcast notices, subscriptions and opt-outs. Also carries outstanding email-confirmation links; it does not replay email queues. |
| Friends and communities — [social-service-ea](../tooling/migration/sources/social-service-ea/MAPPING.md) | `SOCIAL_SERVICE_EA_DATABASE_URL` | Settings, friends, blocks, communities, membership/posts and referral records. Saved membership requests also carry over. Copy community pictures after rows. |
| Invite-a-friend progress — [referral-server](../tooling/migration/sources/referral-server/MAPPING.md) | `REFERRAL_SERVER_DATABASE_URL` | Signup/reward progress and what the user has already viewed. **After social-service-ea**. Recorded login days in Redis need a separate merge to preserve reward progress. |
| LAND rentals — [signatures-server](../tooling/migration/sources/signatures-server/MAPPING.md) | `SIGNATURES_SERVER_DATABASE_URL` | Rental assets, signed rental listings/agreements and rental periods. Check current ownership and cancellations against the chain. |
| Saved scene/player data — [world-storage-service](../tooling/migration/sources/world-storage-service/MAPPING.md) | `WORLD_STORAGE_DATABASE_URL` | Values a scene saves for a World or player, plus encrypted scene configuration. **After places and worlds-content-server, with Genesis content already synced**; encrypted values need the original key. |
| Credits and budgets — [credits-server](../tooling/migration/sources/credits-server/MAPPING.md) | `CREDITS_SERVER_DATABASE_URL` | Balances, purchases, money history, studio budgets and grant records. **Separate production handover only**, excluded from `run all`. |
| Saved outfits and Shop funds — [shop-server](../tooling/migration/sources/shop-server/MAPPING.md) | `SHOP_SERVER_DATABASE_URL` | Outfits, picture references, waitlist and treasury records. Copy outfit pictures first. **Separate production handover only**, excluded from `run all`. |
| Marketplace offers — [marketplace-server](../tooling/migration/sources/marketplace-server/MAPPING.md) | `MARKETPLACE_SERVER_DATABASE_URL` | Signed buy/sell offers, their assets and coupons. **Separate production handover only**, excluded from `run all`; a second deployment must not execute these offers. |
| Saved Marketplace lists — [marketplace-favorites-server](../tooling/migration/sources/marketplace-favorites-server/MAPPING.md) | `MARKETPLACE_FAVORITES_SERVER_DATABASE_URL` | Lists, selected items and who can access them. **Separate production handover only**, excluded from `run all`. |

Sources not joined by the bold dependencies can be imported independently once
their file and configuration prerequisites hold. Within each source, let the
engine execute the steps in manifest order. `--step` is for deliberate partial
work; it is not a shortcut to a complete import.

### Data copied without the SQL importer

These paths already exist. Running and checking them is part of populating the
target, not missing development work.

| Production data | How DCL-One obtains it |
| --- | --- |
| Profiles, saved avatar appearance and Genesis scenes | Catalyst downloads records, signing proofs and files from production Catalyst peers. See [step 3](#3-copy-genesis-content-before-dependent-database-imports). World scenes use `worlds-content-server` instead. |
| Avatar profile pictures | Content sync downloads them; `catalyst content repair-profile-snapshots` recovers missing active-profile renders. |
| LAND/NFT ownership, sale catalogues and third-party wearable providers | Chain indexers and catalogue mirrors rebuild them. Offers, rentals and favorites use the database imports. See [step 6](#6-rebuild-chain-data-and-generated-caches). |
| Current MANA prices | The price feed fetches current quotes; this does not copy old quotes. |
| `dcl-lists`: `/pois` and `/banned-names` | The lists mirror downloads the values published by `dcl-lists.decentraland.org` and stores them in the target DB. |
| `feature-flags` | The configured mirror downloads production flag documents, including `feature-flags.decentraland.org/explorer.json`, into the target DB. |
| Explorer user blocks | The mirror downloads wallets from `config.decentraland.org/denylist.json`. This is separate from content-hash blocks. |
| Content blocks | Remote content-denylist feeds are fetched separately. The source content server's own denylist file uses `catalyst content import-denylist` in step 5. |
| Referral login days stored in Redis | The SQL import excludes these sets. Use the [separate merge procedure](../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state) to keep accumulated reward progress. |

Profile pages and lookup APIs use the copied content and chain data; there is no
separate page database to import. Realm lists use configured peers.

DCL-One's `lists_local`, `feature_flags_local` and `denylist_users_local` tables
store admin changes made in that deployment. They are not evidence of missing
.org data. Only treat a production exception as missing if its source and the
values omitted by the copy have been identified.

</details>

### Known limits and data to check

These cases explain what can be lost, why it matters, and what to check before
calling the copy complete. Examples are illustrative, not reports of production
records. A missing DCL-One importer alone does not prove .org has data to move.

<details>
<summary>Examples and steps for each limit</summary>

#### Blocked World names

**Use case and why:** .org blocks `example.eth`, but allows `example.dcl`.
Copying that name into DCL-One's shared banned-name list would block both.
Ignoring the restriction would instead allow a World that .org deliberately
blocks. Neither result preserves the production rule.

1. Export the source deployment's actual `BLOCKED_WORLD_NAMES` setting as a JSON
   array, including blocked names that have no World database row.
2. Pass it through `--worlds-blocked-names` as the
   [Worlds mapping](../tooling/migration/sources/worlds-content-server/MAPPING.md#blocked-names-required-cutover-preflight)
   requires. A confirmed empty array is accepted; a nonempty array stops the import.
3. For a nonempty list, keep this gap open until equivalent exact-name checks are
   implemented and verified for both deployment and read routes. Test the blocked
   name, its allowed sibling and a blocked name without a row. Do not substitute
   `[]` to get past the check or transfer production responsibility early.

#### Builder item files and Shop outfit pictures

**Use case and why:** a collection's item rows arrive, but its wearable files do
not; or a saved outfit arrives without its picture. Copying metadata alone leaves
an incomplete feature, even if the row counts match.

1. Identify every required file using the
   [Builder](../tooling/migration/sources/builder-server/MAPPING.md) or
   [Shop](../tooling/migration/sources/shop-server/MAPPING.md) mapping. These two
   sources have no built-in file copier.
2. Transfer the exact bytes and record the required hash/size inventory before
   loading the rows. Keep automatic deletion of unreferenced files disabled.
3. Independently verify stored bytes, then test representative item files and
   outfit picture URLs. An inventory entry does not prove the file is present.
   Shop's full import still requires the separate financial handover in step 7.

#### Community chat history

**Use case and why:** a member opens a copied community and expects to read an
older conversation. Community membership is copied by Social; earlier messages
and the encryption state needed to read them are not supplied by that import.
A community appearing in the UI does not prove its conversations were preserved.

1. Identify the production message store, history to retain, and encryption
   dependencies, including MLS (the group-message encryption system) and any
   required state held by clients. Keep access restricted to authorized members.
2. Plan a separate supported transfer or continued access to that history. The
   SQL importer provides no chat-history/key transfer procedure; copying member
   rows or encrypted message bytes alone is insufficient.
3. Verify an authorized member can read an older message and a nonmember cannot.
   Until that works, record historical chat as uncovered; do not label a working
   new conversation as proof of history migration.

#### Rewards campaigns and remaining stock

**Use case and why:** a campaign has already issued some rewards and still has
stock left. Copying users or Credits goals does not carry the campaign's rules,
remaining stock or issued-reward history. Recreating it with its initial stock
could offer rewards twice or make promises it cannot fulfill.

1. Identify the production campaign service and the records needed: rules,
   remaining stock, completed grants and unresolved claims. Confirm which
   campaigns actually need to continue in the target.
2. Define a separate transfer or retain the original service. There is no campaign
   source importer here. Keep target reward delivery disabled during the test.
3. Before a live handover, reconcile completed and unresolved claims with the
   provider, then verify eligibility and remaining stock without issuing a second
   reward. A populated Credits table is not this verification.

#### Complete generated-file archive

**Use case and why:** a scene loads only because .dev fetches a generated file
from the old server. Removing access to that server later breaks it. Rebuilding
current files may be sufficient for a test, but does not preserve an archive of
older outputs or registry history.

1. List the required loading bundles, manifests, screenshots, imposter images
   (scene images for distant views) and any historical outputs. Identify which
   can be rebuilt and which must be retained exactly.
2. Use the specific existing copy/repair tools where supported. Plan a separate
   transfer for the remaining archive; no general archive importer exists.
3. Verify the required target files and URLs. Where an independent copy is
   required, test with target-side fallback to the old store disabled, without
   interrupting .org. Record historical files still dependent on the old store.

#### Onboarding progress, old price quotes and admin history

**Use cases and why:** a returning user should not need to repeat completed setup;
a support investigation may need an old quote or who changed a setting. These
are different needs. None is established merely by finding DCL-One tables for them.

1. Find the corresponding .org source and actual records, if any. Specify the
   user or operator workflow to preserve, its identifiers and required dates.
2. Check whether an existing import, external store or existing read path already
   supplies them. Current prices cannot stand in for historical quotes; target
   defaults cannot prove a user completed setup.
3. Only if required source records remain uncovered, document the precise gap
   and plan their transfer or retention. Test a known completed setup or known
   historical record afterward. If no source is identified, label it unverified,
   not confirmed missing production data.

#### Complete historical connection records

**Use case and why:** an authorized moderator investigates a connection made
before the copy. Gatekeeper imports mapped IP/device and moderation records,
not every possible presence archive. A new connection working says nothing
about that investigation; these records also contain private information.

1. Compare the required dates and fields with the
   [Gatekeeper mapping](../tooling/migration/sources/comms-gatekeeper/MAPPING.md).
2. Identify any additional production archive that the investigation needs.
   Retain authorized access or plan its transfer separately; do not copy live
   player positions merely to preserve historical evidence.
3. Check a known historical case and the target's access restrictions. State the
   time range and fields preserved, rather than claiming all connection history.

Credits and transaction relay limits remain in the
[separate production handovers](#7-handle-explicit-handovers-separately).

</details>

### Data retained by external services

The SQL importer copies neither these providers nor their entire stores. For
an initial .dev copy, decide whether authorized read access to the existing
service is enough or a separate copy is required. Keep test writes and deliveries
disabled: pointing .dev at a production provider must not create production work.

<details>
<summary>Examples and steps for external data</summary>

#### Creator scene analytics

**Use case and why:** a creator opens a scene's earlier usage charts or logs.
Copying the scene does not copy its telemetry. New measurements collected after
the move cannot reconstruct missing older measurements.

1. Identify the production analytics store and required time range. Scene insights
   reads ClickHouse; Social tracking uses an external analytics service. Confirm
   that the requested history is still retained, rather than assuming it exists.
2. For Scene insights, configure authorized read-only access to the retained
   ClickHouse store, or arrange a separate data-store transfer and configure the
   new store. Follow [Scene insights configuration](../services/catalyst/scene-insights/README.md#configuration).
   Treat Social's analytics provider separately; the PostgreSQL import does not
   transfer either provider's historical store.
3. Compare the same scene and time range before/after, including access controls.
   A chart of newly collected data is not proof of historical coverage. Keep
   development tracking separate from production measurements.

#### Creator review discussions and subscriptions

**Use cases and why:** a creator follows an imported collection's forum link to
read its review; an operator needs an existing newsletter subscription or review
provider result. A saved link is not a copy of the discussion, and a collection
record is not a copy of the newsletter or review provider's database.

1. Inventory the external records and who owns them: Discourse topics/replies,
   review provider state, warehouse records and newsletter subscriptions. Builder
   imports supported forum links, not Discourse posts or those providers' stores.
2. Decide separately for each provider whether to retain access or transfer its
   data. For forum links, use the source's actual `FORUM_URL` during import, as the
   [Builder mapping](../tooling/migration/sources/builder-server/MAPPING.md) requires.
   A new forum address alone does not transfer old topics. Keep .dev's forum posts,
   review callbacks, warehouse forwarding and newsletter submissions disabled or
   routed to a separate test service.
3. Verify an earlier topic and its replies, or a known provider record, through
   authorized reads. For subscriptions, compare retained subscription status
   without sending a test mailing to production users. Record unsupported links
   or absent provider history explicitly.

#### Governance and externally managed pages

**Use case and why:** a person follows a governance link from dcl.dev and expects
an earlier proposal or page. Moving DCL-One does not transfer that external
application or its saved decisions; a new homepage working proves little.

1. Identify the actual external application, its operator, the links used by
   dcl.dev and the older records that must remain available. This is an inventory
   task, not a claim that every external page has a database requiring import.
2. Retain authorized access to the existing application, or plan a separate move
   with its operator if it is being replaced. Do not assume `migrate.py` copies it.
3. Open representative older records as the intended user and check permissions
   and link destinations. Keep production voting or other writes out of the
   development-copy test.

Content peers are another availability boundary: Catalyst can copy only records
and files its peers still provide. Verify required history; do not infer every
past version exists. Do not import `content.*` through SQL.

</details>

## Temporary requests and live session data

These are ongoing actions or connections, not saved user history. For a .dev
data-copy test, leave .org sessions running and start separate test sessions in
.dev. Ending production calls, stopping writers and transferring provider control
apply only to an approved production replacement, not to populating a test site.

<details>
<summary>Examples, restart steps and why they matter</summary>

#### Pending sign-in, wallet approval and device pairing

**Use case and why:** someone starts signing in or approving a wallet action on
.org just before the snapshot. Copying their profile must not replay that pending
authorization from .dev, submit the action twice or treat a temporary request as
a permanent identity.

1. Keep the profile and other saved data through their supported copy paths.
   Do not transfer active auth requests, transaction-send claims or pairing sessions.
2. In .dev, initiate a new sign-in/pairing flow with a test user. For production
   replacement, let source requests finish or expire and reconcile any transaction
   already submitted before allowing a new attempt.
3. Check that the new session works and the action is not performed twice. See
   [auth requests](../DATABASE.md#auth-api-relay-state-workload) and
   [Sites pairing](../DATABASE.md#sites-pairing-sessions-workload).

#### Online players, multiplayer groups and running scenes

**Use case and why:** a player is inside a scene on .org. A database snapshot does
not move their network connection or the scene's running process. Copying online
markers could show players who are not actually connected to .dev.

1. Import saved scene/player values with `world-storage-service`, after the content
   prerequisites. Do not treat those values as a copy of running scene memory.
2. Connect test players to .dev. Pulse/Archipelago creates the live multiplayer
   groups for those new connections; scene processes start on the target.
3. Verify the saved state the scene uses, that test players see each other, and
   that live counts reflect target connections. Saved Going responses for What's
   On remain saved records; they are not these live attendance counts.

#### Unfinished badge visits

**Use case and why:** a badge needs a qualifying visit, and the snapshot happens
while the user's visit timer is still open. Earned tiers and saved progress are
copied, but the open timer is not. Copying saved progress does not guarantee that
an unfinished visit receives credit.

1. Check the [Badges mapping](../tooling/migration/sources/badges/MAPPING.md) and
   identify whether a required attendance window overlaps a planned live move.
2. For production replacement, schedule outside that window and let the source
   record completed visits before the final snapshot. Do not invent timer values
   in the target. A .dev rehearsal should not interrupt .org visits.
3. Verify earned tiers and saved progress, then test a fresh visit separately.
   Document unfinished visits that cannot be preserved rather than claiming
   every minute of live attendance was copied.

#### Voice, streaming and Cast

**Use case and why:** a presenter is sharing slides while viewers are in a
LiveKit call. Gatekeeper can import saved stream credentials and unfinished
cleanup work; it cannot move the active call or Cast slides held in memory.
Reusing production provider control in .dev can also affect the real session.

1. Preserve saved keys and cleanup work through the Gatekeeper mapping, keeping
   target provider-changing jobs disabled during the data-copy test.
2. Start separate test calls/streams using isolated test provider configuration.
   For a live production replacement, coordinate ending/restarting sessions and
   transfer provider responsibility before enabling target operations.
3. Verify stream permissions, the new call and presentation, and any outstanding
   cleanup. Imported keys alone do not prove a call or presentation survived.

#### Worker locks, retries and work in progress

**Use case and why:** an email, reward, payment or creator validation is pending
when data is copied. A new worker could repeat an effect already performed by the
old service, while dropping all pending work could lose an outcome owed to a user.

1. Keep target jobs and deliveries disabled for the .dev copy. Let the target
   create its own worker locks and retry ownership; do not copy live locks or
   replay SNS/SQS messages.
2. Before a live handover, check final outcomes against the provider/source and
   follow the relevant notification, validation or financial procedure. Saved
   email-confirmation links, membership requests and stream cleanup intents are
   deliberately imported; being unfinished does not make them disposable.
3. Verify existing outcomes and any approved continuation before enabling jobs.
   Use the [notification reconciliation instructions](#queues-preserve-results-not-messages)
   and the separate financial handovers to prevent duplicate email, grants or
   payments. Do not claim pending financial work is settled merely because a
   database import completed.

</details>

<details>
<summary>Tool inventory, schema upgrades and one-off repairs</summary>

## Tools and when to use them

| Tool or path | Purpose and order |
| --- | --- |
| `catalyst schema apply` | Create the tables for a new target from the binary's single rendered schema, before data loads. Never apply upstream service migrations to it. |
| `catalyst schema status`, `catalyst schema migrate` | Inspect and upgrade an existing compatible target; numbered `schemas/migrations/*.sql` are embedded, ordered and recorded by the binary. Do not execute them as a shell loop. |
| `schemas/releases/*.sql`, `schemas/releases/v3/` | Individually reviewed schema releases, not a list to execute in filename order. Follow the [database contract](../DATABASE.md#bootstrap-schema-versions-and-local-writes) for the actual starting version and required releases. Version 2 to 3 uses `catalyst schema migrate --release` with all other sessions stopped; version 1 first needs the documented version-2 preparation. Never reset an existing database. |
| [`tooling/migration/migrate.py`](../tooling/migration/README.md) | One PostgreSQL import engine; per-service `source.toml`, extract/load SQL and `MAPPING.md` live under `tooling/migration/sources/`. The manifest orders steps and declares dependencies. |
| `migrate.py blobs` | Copy scene files, saved photos, badge art, community pictures and scheduled-activity posters. File order differs by source; see the numbered run order. |
| `migrate.py worlds-limits` | Set per-World storage limits from the source whitelist export and its actual default limit. |
| `migrate.py worlds-unban-quota-blocks` | Repair only targets affected by the former quota-block import; not a normal first-import step. Read the Worlds mapping before use. |
| [`rebind-legacy-catalogue-to-testnet.sql`](../tooling/migration/rebind-legacy-catalogue-to-testnet.sql), [`rebuild-quarantined-legacy-sepolia-trades.sql`](../tooling/migration/rebuild-quarantined-legacy-sepolia-trades.sql) | One-off Sepolia/Amoy repairs, **never part of a mainnet production import**. With the relevant writers stopped, follow [Market chain index cursors](../DATABASE.md#market-chain-index-cursors) for prerequisites, explicit confirmations and restart/rebuild checks. The first clears a misbound catalogue; the second schedules a trade-history rebuild with conflicting writers stopped. Do not run either on a mainnet target. |
| `tooling/migration/sources/builder-server/start_over.sql` | Guarded Builder-only final refresh while target creator writes remain closed. Not a general reset or a way to discard local edits. |
| `catalyst content import-denylist` | Import the content server's operator denylist file before serving content; remote denylist feeds are fetched separately. |
| `catalyst content repair-profile-snapshots` | After content sync, fetch missing active-profile avatar renders from `SYNC_SOURCE` into referenced content storage. |
| `catalyst explore import-likes` | Alternate likes-only JSONL import for settling mirrored vote totals; use the [Places procedure](../services/catalyst/docs/places.md), after the source stops taking votes and before target votes open. Each entity is settled once, so it is not a repeating catch-up tool. |
| `catalyst camera-reel import` | Separate Camera ingestion route; historical SQL migration must precede it. It does not replace the source photo/filename/MIME migration. |
| `catalyst bvimposters seed` | Import a renderer cache's existing imposter results; optional when those results are supplied another way. |
| `catalyst shop notice-rewind` | Set where Shop resumes reading chain changes for notifications, using the stopped events-notifier's final SQL positions, after notification import and index catch-up, before enabling producers; follow [Shop notices](../services/catalyst/docs/shop-notices.md#cutover-from-events-notifier). |
| Content sync, catalogue mirrors and chain indexers | Rebuild peer/chain-derived data; not PostgreSQL service imports. Configure and verify these separately. |

Desktop Creator Hub migrations, asset-pack migration utilities and SDK conversion
tools transform local creator projects or assets; they do not populate backend
production databases. The `pulse-rust-migration` document concerns runtime
compatibility, not a production-data import.

</details>
