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

Keep profiles, saved records and files. Restart live sessions and temporary
sign-in requests. Do not migrate SNS/SQS; preserve their saved results instead.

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
<summary>All 16 sources, existing copy paths, known limits and live sessions</summary>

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

### Known limits and data to check

This table separates known tool limits from production data still to identify.

| Production data or behavior | Limit and affected feature |
| --- | --- |
| Blocked World names | **Confirmed policy mismatch.** A nonempty source blocked-name list stops the Worlds import. DCL-One's shared rule would block both `example.eth` and `example.dcl`, rather than just the specified name. See the [required preflight](../tooling/migration/sources/worlds-content-server/MAPPING.md#blocked-names-required-cutover-preflight). |
| Builder item files and Shop outfit pictures | **External file copy required.** There is no built-in copier for these files. Their mappings specify the inventory needed before importing rows; see step 2. |
| Community chat history | **Not covered by the SQL importer.** Importing communities and memberships does not copy earlier messages or the encryption keys/group state needed to read them (MLS). |
| Rewards campaigns and remaining stock | **No source importer.** Existing rewards campaigns and their available stock need a separate transfer; target Credits goals do not supply them. |
| Complete generated-file archive | **Only specific copy/rebuild tools exist.** No general importer preserves every generated loading file, screenshot, imposter image and registry history. Identify the required archive before deciding whether rebuilding is sufficient. |
| Onboarding progress, old price quotes and admin history | **Production source needs checking.** The SQL tool has no importer for DCL-One's onboarding checkpoints, historical price snapshots or complete admin history. Identify the corresponding .org records and required use cases before calling these missing production data. |
| Complete historical connection records | **Only mapped records are copied.** Gatekeeper imports its documented moderation and saved IP/device records, not every possible presence archive. Identify any additional production archive that must be retained. |

Credits and transaction relay limits are listed with the
[separate production handovers](#7-handle-explicit-handovers-separately).

### Data retained by external services

The PostgreSQL importer does not copy these stores. Keeping access to the same
external service can preserve them without a new importer; moving them to a new
service requires a separate transfer.

| Data | Existing boundary and use case |
| --- | --- |
| Creator scene analytics | [Scene insights](../services/catalyst/scene-insights/README.md#configuration) reads ClickHouse; Social tracking goes to an external analytics service. No historical analytics-store copy exists in the SQL tool. Retain that store or transfer it to keep pre-move usage charts. These are usage records, not What's On activities. |
| Creator review discussions and subscriptions | Builder imports supported forum links, not Discourse posts. The review provider, warehouse and newsletter service retain their own data. Preserve those services or transfer their data to keep earlier discussions and subscriptions; configure target calls as part of handover. |
| Governance and externally managed pages | These remain external; the migration engine does not copy their stores. Retain access to the existing services or transfer their data separately if replacing them. |

This inventory does not establish the execution status of any destination.
The content copy can retrieve what its source peers still provide; it is not a
claim that every past version is retained there. No specific missing historical
version is established by this guide. Do not import `content.*` through SQL.

## Temporary requests and live session data

| Data | What to do |
| --- | --- |
| Pending sign-in, wallet approval and device pairing | Let requests finish or expire; users sign in or pair again. These are not profiles. See [auth requests](../DATABASE.md#auth-api-relay-state-workload) and [Sites pairing](../DATABASE.md#sites-pairing-sessions-workload). |
| Online players, multiplayer groups and running scenes | Reconnect players and start scene processes again. Pulse/Archipelago manages live connections; saved scene/player values use the database import. |
| Unfinished badge visits | Open visits are not copied. Move outside the badge attendance window to avoid losing a visit still being counted. |
| Voice, streaming and Cast | End and restart live sessions. LiveKit calls and Cast slides held in memory cannot move. Gatekeeper imports saved stream keys and cleanup work; check provider ownership before enabling them. |
| Worker locks and retries | Let the target create its own. Settle outstanding email, payment, reward and validation outcomes before enabling jobs, so work is not performed twice. |

The import commands do not filter out all unfinished work: they also preserve
email-confirmation links, community membership requests and stream cleanup work.
Follow each source mapping. Do not discard pending financial work or replay
SNS/SQS messages.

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
