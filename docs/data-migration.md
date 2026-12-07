# Copying production data into another deployment

Use this guide to copy Decentraland production data into another deployment,
including dcl.dev. It lists what to keep, what to restart, and the order to run
the existing tools. Missing import paths are called out; a completed database
copy does not mean every feature has its data.

Commands run from the repository root using the `catalyst` binary from the same
checkout. Supply addresses, credentials, file paths and keys through private
operator configuration. Keep them out of git and public reports.

## What to keep and what to restart

| Data group | Feature examples | What to do |
| --- | --- | --- |
| **History and data needed to keep features working** | Profiles and avatars; saved destinations; scheduled activities; friends; photos; scene files and permissions; badge achievements; balances and signed orders. | Preserve the saved records and files. Some come from database imports, others from content sync or chain reads. See the source and coverage tables below. |
| **Temporary requests and live session data** | A pending sign-in or wallet approval; who is online now; time still being counted toward a visit badge; a running voice call. | Finish outstanding work or let it expire, then start new sessions. Do not copy running sessions or replay requests. See the temporary-data table below. |
| **Copies that can be built again** | Map tiles, NFT ownership views, current price quotes and generated avatar images. | Rebuild from the original content, chain or feed, or copy verified result files. They still need a working source. |

Here, **scheduled activities** means the What's On feature: a concert, meetup or
other activity created by a person, with a title, time, location and poster.
The tool calls this source `events`. It is separate from service messages,
blockchain transaction records and analytics tracking (such as Segment).
**Places** means the destinations shown in discovery and on the map, including
names, locations, favorites and votes.

A saved **Going response (RSVP)** belongs with the scheduled activity and is
kept. A **live attendance count or unfinished visit timer** belongs to a session
and restarts. Earned badges and saved badge progress are kept; an open visit is
not. Being stored in a database does not make a record lasting data.

## Choose the destination's role first

- **A copy for development or testing:** use read-only source accounts or restored
  source snapshots and a separate target database and storage. Keep target writes,
  mail delivery, payment/relay workers, validator callbacks, forum/Slack posting and
  other external effects disabled. Do not attach production signing credentials or
  transfer provider ownership. Copying signed orders or money records does not make
  them safe to execute from a second deployment. A public development site must not
  expose imported private photos, email addresses, moderation evidence or secrets.
  Use the public-copy exclusions below; the full import sequence is for a
  test limited to migration operators or a replacement for production.
- **A replacement for production:** test the move on a separate target, then stop
  writes to each source, take its final snapshot, compare the results and transfer
  responsibility to the target. Payment and treasury imports need a separate
  handover. Do not leave two deployments issuing payments, sending notices or accepting competing writes.

Production Builder collections use Polygon mainnet URNs and contracts: the target
must use `ETH_NETWORK=mainnet`. Importing them into an Amoy/testnet deployment does
not translate their identity. Preserve each source's chain binding throughout.

For a catalogue-only local preview, the development environment's `mirror` profile
already copies public catalogues and reads content through on misses. Follow
[Development](development.md), including its upstream inventory. That profile is
not a complete database migration or an isolated production-data rehearsal.

## Tools and when to use them

| Tool or path | Purpose and order |
| --- | --- |
| `catalyst schema apply` | Create the tables for a new target from the binary's single rendered schema, before data loads. Never apply upstream service migrations to it. |
| `catalyst schema status`, `catalyst schema migrate` | Inspect and upgrade an existing compatible target; numbered `schemas/migrations/*.sql` are embedded, ordered and receipted by the binary. Do not execute them as a shell loop. |
| `schemas/releases/*.sql`, `schemas/releases/v3/` | Individually reviewed schema releases, not a list to execute in filename order. Follow the [database contract](../DATABASE.md#bootstrap-schema-versions-and-local-writes) for the actual starting version and required releases. Version 2 to 3 uses `catalyst schema migrate --release` with all other sessions stopped; version 1 first needs the documented version-2 preparation. Never reset an existing database. |
| [`tooling/migration/migrate.py`](../tooling/migration/README.md) | One PostgreSQL import engine; per-service `source.toml`, extract/load SQL and `MAPPING.md` live under `tooling/migration/sources/`. The manifest orders steps and declares dependencies. |
| `migrate.py blobs` | Copy scene files, saved photos, badge art, community pictures and scheduled-activity posters. File order differs by source; see below. |
| `migrate.py worlds-limits` | Set per-World storage limits from the source whitelist export and its actual default limit. |
| `migrate.py worlds-unban-quota-blocks` | Repair only targets affected by the former quota-block import; not a normal first-import step. Read the Worlds mapping before use. |
| [`rebind-legacy-catalogue-to-testnet.sql`](../tooling/migration/rebind-legacy-catalogue-to-testnet.sql), [`rebuild-quarantined-legacy-sepolia-trades.sql`](../tooling/migration/rebuild-quarantined-legacy-sepolia-trades.sql) | One-off Sepolia/Amoy repairs, **never part of a mainnet production import**. With the relevant writers stopped, follow [Market chain index cursors](../DATABASE.md#market-chain-index-cursors) for prerequisites, explicit confirmations and restart/rebuild checks. The first clears a misbound catalogue; the second schedules a fenced trade-history rebuild. Do not run either on a mainnet target. |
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

## History and data needed to keep features working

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

### Existing coverage outside the database imports

Coverage describes the tools' implemented capabilities, not whether anyone has
run them on dcl.dev. Configuration, execution and verification belong to the
[run order](#run-order); they are not missing migration logic. The following
features already have a supported path outside the SQL import engine.

| Feature | Existing support |
| --- | --- |
| Profiles and saved avatar appearance | **Copy logic exists.** Catalyst's built-in background sync downloads profile records, signing proofs and referenced files from production Catalyst peers into the target database and storage. No separate SQL importer is needed. |
| Published Genesis scenes | **Copy logic exists.** The same sync downloads scene records, signing proofs and content files. World scenes instead use the Worlds database/file import above. |
| Avatar profile pictures | **Copy and repair logic exist.** Sync fetches referenced avatar renders; `catalyst content repair-profile-snapshots` recovers missing images for active profiles from `SYNC_SOURCE`. |
| Profile pages, profile/content lookup APIs and realm lists | **No separate page database is required.** Pages and lookup APIs use synced content and chain ownership; realm lists use configured peers. |
| LAND/NFT ownership, sale catalogues and third-party wearable providers | **Rebuild logic exists.** Chain indexers and catalogue mirrors populate ownership and contract state, and the map rebuilds from those inputs. Off-chain offers, rentals and favorites use the database imports above. |
| Current MANA prices | **Fetch logic exists.** The price feed supplies current quotes; preserving historical quotes is a different case below. |
| Public Explorer lists, feature switches and content blocks | **Feed/import paths exist.** Public lists and switches use configured mirrors, remote content block lists use feeds, and the operator content-denylist file has an import command. Operator-local changes have separate gaps below. |
| Saved referral login days | **A separate merge procedure is documented.** The SQL import alone excludes the Redis sets of already credited days; the [Social mapping](../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state) describes the set union into saved referral progress. This preserves an invitee's accumulated days toward a reward. |

### Missing coverage and affected use cases

A gap here means the current tools do not preserve the named data or behavior.
It does not mean data is known to be absent from a running destination. Each row
states why a separate transfer, reapplication or implementation is needed.

| Feature | Missing coverage and reason | Affected use case |
| --- | --- | --- |
| First-time user setup | No import path for `explore_api.onboarding_checkpoints`, which records completed setup steps and their times. See [Onboarding checkpoints](../DATABASE.md#onboarding-checkpoints-workload). | Preserve that a returning user already completed setup and retain the progress used to decide reminders. |
| Operator-local lists and feature switches | No import path for `lists_local` or `feature_flags_local`; public mirrors do not carry local overrides. Intended changes can be reapplied through operator APIs. | Keep an operator's local list exception or feature setting in addition to the public defaults. |
| Operator-local user blocks | No import path for `explore_api.denylist_users_local`. Content-hash denylist imports and public feeds do not transfer these user records; intended entries can be reapplied. | Keep a local user block rather than only the public content block list. |
| Exact blocked World names | The Worlds import refuses a nonempty source blocked-name list: the target's shared name rule also matches a sibling suffix, so it cannot preserve the source's exact-name policy. Equivalent deployment/read enforcement is missing; see the [Worlds mapping](../tooling/migration/sources/worlds-content-server/MAPPING.md#blocked-names-required-cutover-preflight). | Block `example.eth` without also blocking `example.dcl`, including a blocked name with no World database row. |
| Historical prices and operator price changes | No import path for historical `economy.price_snapshots` or operator price changes/audit. Fetching today's quote does not preserve those records. | Inspect a quote or operator price decision recorded before the move. |
| Complete generated-result archive | Specific recovery/rebuild paths exist for loading bundles, manifests, screenshots and imposters, including `bvimposters seed` and profile-render repair. No general result-bucket or registry-history importer exists. | Retain the full supplied result archive and registry history without depending on regeneration or the original server. |
| Community chat history | No import path for `chat.*` history or MLS encryption keys/group state. Social imports relationships and communities, not the messages or the state needed to decrypt them. | Open a migrated community and read earlier conversations. |
| Rewards campaigns and stock | No campaign, reward-stock or rewards database source exists. Seasonal Credits goals are target-owned records, not imported campaign state. | Continue an existing campaign with its saved configuration and remaining stock. |
| Complete presence and operations history | Gatekeeper imports its mapped moderation and saved IP/device records, but no import path covers complete upstream presence archives or operations/audit history. | Investigate a past connection or operator action outside the explicitly imported records. |

Credits also has behavior gaps, detailed in [the separate handover](#7-handle-explicit-handovers-separately):
MANA-denominated credits are not a node balance, later Apple refunds cannot
reverse imported credits automatically, and transaction relay history is not
imported. These are coverage limits, not instructions to run an existing tool.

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

These records describe unfinished requests or current connections. They are
separate from profiles, saved activity listings and earned progress.

| Feature / temporary data | What happens when moving |
| --- | --- |
| Pending sign-in, wallet approval and device pairing | Let requests finish or expire; users sign in or pair again. **No import path** for outstanding auth requests, transaction-send claims, parked login identities, their short-lived completion records or pairing sessions. A parked login identity is a temporary sign-in package, not the user's profile. Configure identity providers separately. See [Auth requests](../DATABASE.md#auth-api-relay-state-workload) and [Sites pairing](../DATABASE.md#sites-pairing-sessions-workload). |
| Who is online and in which multiplayer group | Pulse/Archipelago room assignments, live attendance counts and running SDK scene processes start again from new connections. Saved World/player values use the database import; the running process is not copied. |
| Visit time still being counted for a badge | Open visits and pending leave tracking are not imported. Move outside a badge's attendance window to avoid losing an unfinished visit. Saved badge progress and earned tiers do carry over. |
| Voice, video streams and Cast presentations | Drain active calls/streams and restart sessions. Check provider ownership, saved stream keys and unfinished stream cleanup before enabling the target. The gatekeeper imports saved keys and cleanup work; it cannot move a running LiveKit call or Cast slides held in memory. |
| Jobs, locks, retries and request replay protection | The target creates its own worker claims, rate limits and replay guards. Do not copy live locks or old scheduler state. Finish or reconcile outstanding effects before starting target jobs. |
| Email, payments, reward grants and creator-validation work in progress | Settle or check each outcome before switching, so a retry cannot send mail, pay or grant twice. Do not simply discard pending financial work. SNS/SQS backlog is excluded; preserve the final saved results and follow the notification and money handover procedures below. |

**The full-source tools are not a “lasting data only” filter.** For example,
notification imports retain pending email-confirmation links, Social imports
retain saved community membership requests, and gatekeeper imports retain stream
cleanup work. Those workflows must be reviewed with their source mapping; being
pending does not make them safe to delete. This grouping explains what to keep
and what to restart; it does not change what the existing commands copy.

## Public development copy exclusions

For a site open to development users, use the public catalogue `mirror` profile
described above and synthetic test accounts/data. **Leave out every production
`run` and `blobs` command in steps 2–7 below, including `run all`.** Do not feed
production snapshots or storage into that public target. This deliberately does
not reproduce all production state. A full rehearsal needs a separate restricted
destination, with access limited to the migration operators.

In particular, keep these full-source imports and their media copies out of a
public copy; selecting just one private step would still bring its data across:

| Omitted production source | Data that must stay out |
| --- | --- |
| `notifications-workers` | Subscription/unconfirmed email addresses and codes, opt-outs, inboxes and read state. |
| `camera-reel-service` | Private photos, their metadata and original/thumbnail files; the importer is not a public-photo filter. |
| `comms-gatekeeper` | Moderation records, bans, warnings, player connections and stream credentials. |
| `social-service-ea`, `referral-server` | Private relationships/settings, membership requests, blocks/mutes, referral emails and progress. Public communities can come from the configured public mirror. |
| `world-storage-service`, `worlds-content-server` | Player/world stored data, encrypted environment values, access secrets, permissions and private World content. Do not supply production encryption keys. |
| `builder-server` | Unpublished collections/items, curations, private file contents and internal timeline records. |
| `events`, `places`, `badges`, `signatures-server` | Full imports also carry user-specific subscriptions/attendance, likes/favorites, progress or signed actions; use public feeds and synthetic cases instead. |
| The four explicit handover sources | Financial records, signed orders, private outfits/lists and personal notification requests; keep all four out. |

The tools provide no general anonymization or redaction pass. Do not assume that
disabling jobs or hiding a page scrubs imported data. If a restricted rehearsal
must later become public, populate a separate clean target from public feeds and
synthetic data rather than exposing its production database or storage.

## Run order

### 1. Prepare the target and source snapshots

Use Python 3.11+ and `psql`/libpq 16+; S3 copying additionally needs `boto3`.
The [importer README](../tooling/migration/README.md) documents TLS and credential
handling. Supply `DATABASE_URL` for the CLI, `TARGET_DATABASE_URL` for the importer
(both pointing to the same target), the connection variables above, and
`STORAGE_ROOT_FOLDER`. Reserve space for source snapshots, blob copies and staged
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
rolls back. It does not prove real rows or files will load. Source snapshots must
match the pinned mappings or be checked for differences before use.

Disable target user writes, jobs, external effects and storage GC before loading.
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

Keep GC off between file transfer and row publication: unreferenced copied files
can otherwise be collected. Do not treat `blob_missing` records or bypass flags
as evidence of a complete copy.

### 3. Copy Genesis content before dependent database imports

Content deployments, auth chains, profiles and hash-addressed content files come
from Catalyst peer sync/read-through; the SQL engine does not import `content.*`.
This is existing runtime copy logic, not a missing importer. Run the required
content-sync and retry workers for this preparation only; keep target user
writes, unrelated jobs, external effects, storage collection and content-history
pruning disabled. The sync process needs `FLEET_JOBS_ENABLED=true`; setting it
false also disables sync. This does not replace the individual safeguards on
other jobs and imported-service mirrors.

For a full available bootstrap, enable `SYNC_ENABLED`, configure production peers through `SYNC_SOURCE`
(or DAO discovery through `SYNC_FROM_DAO`), use `SYNC_FROM_TIMESTAMP_MS=0`, and
include `profile` and `scene` in `SYNC_ENTITY_TYPES` (empty selects all types).
Set `SYNC_PROFILE_MAX_AGE_DAYS=0` to include older profiles; the default is 365 days.
These are usage settings, not development gaps or evidence about a destination's
current settings. When checking an actual copy, compare the required source
records and files with the target and inspect failed downloads. A working
read-through request alone proves only that request, not a complete offline copy.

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
excludes all four handover sources above and still needs every file/configuration
prerequisite. `--skip-unconfigured` deliberately omits sources; it cannot establish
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

For an existing renderer imposter cache, the separate result importer is:

```sh
catalyst bvimposters seed "$IMPOSTER_REALM_CACHE" --store-root "$BVIMPOSTERS_STORE_ROOT"
```

Chain indexers and catalogue mirrors rebuild NFT ownership, collections/items,
sales, orders and registry state. Check chain IDs, published cursors, lag,
quarantine/divergence and complete mirror passes. An imported Builder collection
still needs the catalogue's readiness to answer its published state. Follow the
[chain cursor ownership decision](adr/2026-11-20-chain-index-cursor-ownership.md)
and [catalogue mirror proof](adr/2026-11-25-mainnet-catalogue-mirror-proof.md).

Asset bundles, manifests, screenshots and imposter/CDN objects are a separate
result set: verify configured read-through or copy/rebuild the required objects
and test the target's URLs. They are not included in the 16 SQL sources. Explorer
flags/lists, remote denylists and other upstream-fed documents likewise require
the configuration and completeness checks in Development's upstream inventory.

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

Do **not** migrate SNS topics, SQS queues, dead-letter queues, delivery receipts or
old consumer cursors. For each service, list its saved results: published
scene/profile files, discovery destinations, inbox notices and read/unread state,
badge progress or generated loading files/images. Copy or rebuild those results
using the paths above.
Before a live handover, let old consumers settle or reconcile their final results
against the frozen inputs. Do not replay an old backlog into the new deployment:
it can duplicate mail, grants and other effects.

Notification history also needs producer-specific reconciliation before target
jobs start. Follow the notifications mapping's **Cutover and duplicate events**
procedure and [Events: Activation with imported event history](../services/catalyst/docs/events.md#activation-with-imported-event-history).
That includes the final notification pass and full `notification` step restart
and `broadcast` step restart required by that mapping; an incremental pass alone
does not repair rows outside its watermark. Imported inbox state does not imply
that old email-delivery state or pending queue work was transferred.
The events-notifier's final SQL producer cursors are an explicit handover input:
use [Shop notices](../services/catalyst/docs/shop-notices.md#cutover-from-events-notifier)
to seed each target producer with `catalyst shop notice-rewind`, first with
`--dry-run`, after the chain indexes have caught up. These are not SQS offsets.
Some source notice types do not share the target's identity; the linked procedure
documents possible duplicates when legacy producer times differ.

The [event notification decision](adr/2026-11-01-event-notification-delivery.md)
describes the target's transactional notification intents and delivery ownership.
LiveKit sessions, active voice/streaming provider ownership, Pulse assignments and
referral Redis login-day state have no general SQL transfer here; drain or
reconcile them separately. Operational configuration, feature overrides and
moderator lists are not implied by an upstream DB snapshot.

Use the source and service coverage tables above to record what the destination
includes and excludes. The missing-coverage table identifies lasting data and
behavior not preserved by the current tools; temporary sessions restart as described above.
A service list helps find sources; it does not prove the tool can import them.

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

Only enable GC after imported rows reference the verified files. Retain migration
checkpoints and inventories through final acceptance and the recovery window;
the importer README describes their eventual removal.
