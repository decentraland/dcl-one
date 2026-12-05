# Copying production data into another deployment

This is the entry point for populating a deployment from Decentraland production
data. It covers the existing import tools, their order, files outside PostgreSQL,
and the work that remains outside those tools. A successful SQL import alone does
not establish that a deployment has all production data or can take over a service.

Commands run from the repository root with the `catalyst` binary built from the
same checkout. Deployment addresses, credentials, paths and keys come from private
operator configuration; none belong in this document or a migration report in git.

## Choose the destination's role first

- **A copy for development or testing:** use read-only source accounts or restored
  source snapshots and a separate target database and storage. Keep target writes,
  mail delivery, payment/relay workers, validator callbacks, forum/Slack posting and
  other external effects disabled. Do not attach production signing credentials or
  transfer provider ownership. Copying signed orders or money records does not make
  them safe to execute from a second deployment. A public development site must not
  expose imported private photos, email addresses, moderation evidence or secrets.
  Use the public-copy exclusions below; the full import sequence is for a
  restricted rehearsal or an authoritative replacement.
- **An authoritative replacement:** rehearse on an isolated target, then arrange a
  service-by-service writer freeze, final snapshot, reconciliation and ownership
  transfer. Payment and treasury imports require their own handover. Do not leave
  two deployments issuing payments, sending notices or accepting competing writes.

Production Builder collections use Polygon mainnet URNs and contracts: the target
must use `ETH_NETWORK=mainnet`. Importing them into an Amoy/testnet deployment does
not translate their identity. Preserve each source's chain binding throughout.

For a catalogue-only local preview, the development environment's `mirror` profile
already copies public catalogues and reads content through on misses. Follow
[Development](development.md), including its upstream inventory. That profile is
not a complete database migration or an isolated production-data rehearsal.

## Tool inventory

| Tool or path | Purpose and order |
| --- | --- |
| `catalyst schema apply` | Bootstrap a new target from the binary's single rendered schema, before data loads. Never apply upstream service migrations to it. |
| `catalyst schema status`, `catalyst schema migrate` | Inspect and upgrade an existing compatible target; numbered `schemas/migrations/*.sql` are embedded, ordered and receipted by the binary. Do not execute them as a shell loop. |
| `schemas/releases/*.sql`, `schemas/releases/v3/` | Individually reviewed schema releases, not a list to execute in filename order. Follow the [database contract](../DATABASE.md#bootstrap-schema-versions-and-local-writes) for the actual starting version and required releases. Version 2 to 3 uses `catalyst schema migrate --release` with all other sessions stopped; version 1 first needs the documented version-2 preparation. Never reset an existing database. |
| [`tooling/migration/migrate.py`](../tooling/migration/README.md) | One PostgreSQL import engine; per-service `source.toml`, extract/load SQL and `MAPPING.md` live under `tooling/migration/sources/`. The manifest orders steps and declares dependencies. |
| `migrate.py blobs` | File transfers for worlds, Camera, badges, community thumbnails and event posters. File order differs by source; see below. |
| `migrate.py worlds-limits` | Seed World size overrides from the source whitelist export and its actual default limit. |
| `migrate.py worlds-unban-quota-blocks` | Repair only targets affected by the former quota-block import; not a normal first-import step. Read the Worlds mapping before use. |
| [`rebind-legacy-catalogue-to-testnet.sql`](../tooling/migration/rebind-legacy-catalogue-to-testnet.sql), [`rebuild-quarantined-legacy-sepolia-trades.sql`](../tooling/migration/rebuild-quarantined-legacy-sepolia-trades.sql) | One-off Sepolia/Amoy repairs, **never part of a mainnet production import**. With the relevant writers stopped, follow [Market chain index cursors](../DATABASE.md#market-chain-index-cursors) for prerequisites, explicit confirmations and restart/rebuild checks. The first clears a misbound catalogue; the second schedules a fenced trade-history rebuild. Do not run either on a mainnet target. |
| `tooling/migration/sources/builder-server/start_over.sql` | Guarded Builder-only final refresh while target creator writes remain closed. Not a general reset or a way to discard local edits. |
| `catalyst content import-denylist` | Import the content server's operator denylist file before serving content; remote denylist feeds are fetched separately. |
| `catalyst content repair-profile-snapshots` | After content sync, fetch missing active-profile avatar renders from `SYNC_SOURCE` into referenced content storage. |
| `catalyst explore import-likes` | Alternate likes-only JSONL import for settling mirrored vote totals; use the [Places procedure](../services/catalyst/docs/places.md), after the source stops taking votes and before target votes open. Each entity is settled once, so it is not a repeating catch-up tool. |
| `catalyst camera-reel import` | Separate Camera ingestion route; historical SQL migration must precede it. It does not replace the source photo/filename/MIME migration. |
| `catalyst bvimposters seed` | Import a renderer cache's existing imposter results; optional when those results are supplied another way. |
| `catalyst shop notice-rewind` | Seed chain notification producers from the stopped events-notifier's final SQL cursors, after notification import and index catch-up, before enabling producers; follow [Shop notices](../services/catalyst/docs/shop-notices.md#cutover-from-events-notifier). |
| Content sync, catalogue mirrors and chain indexers | Rebuild peer/chain-derived data; not PostgreSQL service imports. Configure and verify these separately. |

Desktop Creator Hub migrations, asset-pack migration utilities and SDK conversion
tools transform local creator projects or assets; they do not populate backend
production databases. The `pulse-rust-migration` document concerns runtime
compatibility, not a production-data import.

## All PostgreSQL sources

The engine currently has 16 source manifests. Each link below is the authoritative
mapping, including omissions, source revision, skips and additional prerequisites.
`list` prints every step and table; use it rather than maintaining a second SQL list.

| Source and mapping | Connection variable | Imported state / prerequisite |
| --- | --- | --- |
| [badges](../tooling/migration/sources/badges/MAPPING.md) | `BADGES_DATABASE_URL` | Catalog, presence badges, progress and achievements; badge art follows rows. |
| [builder-server](../tooling/migration/sources/builder-server/MAPPING.md) | `BUILDER_SERVER_DATABASE_URL` | Collections, items, curations, timeline and slot cheques; external item-file copy and inventory first; `FORUM_URL` required; creator writes closed. |
| [camera-reel-service](../tooling/migration/sources/camera-reel-service/MAPPING.md) | `CAMERA_REEL_DATABASE_URL` | Canonical historical photos; quiescent DB and original/thumbnail files with MIME inventory first. |
| [places](../tooling/migration/sources/places/MAPPING.md) | `PLACES_DATABASE_URL` | Places, World scene identities, moderation, rankings, favorites, likes and roads; World thumbnails copied first. |
| [worlds-content-server](../tooling/migration/sources/worlds-content-server/MAPPING.md) | `WORLDS_CONTENT_SERVER_DATABASE_URL` | Worlds, scenes, permissions and quota blocks; **after places**; blobs and effective blocked-name export required. |
| [comms-gatekeeper](../tooling/migration/sources/comms-gatekeeper/MAPPING.md) | `COMMS_GATEKEEPER_DATABASE_URL` | Scene admins/bans, stream state, user bans/warnings and connection facts; **after places and worlds-content-server**. |
| [events](../tooling/migration/sources/events/MAPPING.md) | `EVENTS_DATABASE_URL` | Schedules, events, attendance and profile settings/subscriptions; poster copy follows rows; moderators come from configuration. |
| [notifications-workers](../tooling/migration/sources/notifications-workers/MAPPING.md) | `NOTIFICATIONS_DATABASE_URL` | Subscriptions, opt-outs, notification inboxes, broadcasts and read state; no queue replay. |
| [social-service-ea](../tooling/migration/sources/social-service-ea/MAPPING.md) | `SOCIAL_SERVICE_EA_DATABASE_URL` | Social settings, friendships, blocks, communities, members/posts and referral facts; community pictures follow rows. |
| [referral-server](../tooling/migration/sources/referral-server/MAPPING.md) | `REFERRAL_SERVER_DATABASE_URL` | Referral progress/viewed state; **after social-service-ea**; Redis login-day state is separate. |
| [signatures-server](../tooling/migration/sources/signatures-server/MAPPING.md) | `SIGNATURES_SERVER_DATABASE_URL` | Rental assets, signed rentals/listings and periods; verify chain-derived cancellation and ownership state. |
| [world-storage-service](../tooling/migration/sources/world-storage-service/MAPPING.md) | `WORLD_STORAGE_DATABASE_URL` | World/player key-value data and encrypted env values; **after worlds-content-server**; ciphertext needs the original encryption key. |
| [credits-server](../tooling/migration/sources/credits-server/MAPPING.md) | `CREDITS_SERVER_DATABASE_URL` | Wallets, purchases, ledger, studios/budgets and grant audit; **explicit handover only**, excluded from `run all`. |
| [shop-server](../tooling/migration/sources/shop-server/MAPPING.md) | `SHOP_SERVER_DATABASE_URL` | Outfits, thumbnail references, waitlist and treasury; external thumbnail copy first; **explicit handover only**, excluded from `run all`. |
| [marketplace-server](../tooling/migration/sources/marketplace-server/MAPPING.md) | `MARKETPLACE_SERVER_DATABASE_URL` | Signed trades, assets and coupons; **explicit handover only**, excluded from `run all`. |
| [marketplace-favorites-server](../tooling/migration/sources/marketplace-favorites-server/MAPPING.md) | `MARKETPLACE_FAVORITES_SERVER_DATABASE_URL` | Lists, access rules and picks from the Marketplace DB; **explicit handover only**, excluded from `run all`. |

Sources not joined by the bold dependencies can be imported independently once
their file and configuration prerequisites hold. Within each source, let the
engine execute the steps in manifest order. `--step` is for deliberate partial
work; it is not a shortcut to a complete import.

## Stateful service coverage beyond the SQL manifests

The 16 services in the preceding table have the stated SQL route, subject to
their mapping's omissions. The remaining stateful backend areas and upstream
dependencies are classified here. **No import path** means these tools do not
preserve that production state; it remains a handover gap, rather than an
instruction to copy an upstream table directly into the target.

| Service or state | Route and remaining gap |
| --- | --- |
| Catalyst content servers, content storage and profile entities | Peer sync/read-through plus hash-addressed files; operator denylist file import and profile-render repair are separate. No SQL dump import of `content.*`. |
| Lambdas, profile pages and realm-provider catalogue | Derived from content, chain ownership and configured realms/peers. No separate profile-page database import; verify the underlying content and chain coverage. |
| Auth-server onboarding | **No import path** for `explore_api.onboarding_checkpoints`; the 16 manifests do not carry checkpoints, email resolution or nudge completion history. A separate mapping and handover is needed before claiming preserved onboarding progress; see [Onboarding checkpoints](../DATABASE.md#onboarding-checkpoints-workload). |
| Auth-server wallet requests and identities; Sites pairing | **No import path** for outstanding auth requests, relay claims, auth identities/tombstones or pairing sessions. Drain pending calls, let users sign in/pair again, and arrange identity/provider configuration separately; copying pending calls could execute them twice. See [Auth relay state](../DATABASE.md#auth-api-relay-state-workload) and [Sites pairing](../DATABASE.md#sites-pairing-sessions-workload). |
| dcl-lists and Explorer feature flags | Mirror public lists/documents into `explore_api.lists` and `explore_api.feature_flags` using the sources in [Development](development.md#production-apis-in-use). **No import path** for operator overlays in `lists_local` and `feature_flags_local`; inventory and reapply intended overrides through the operator APIs. |
| Config/user denylists and moderation configuration | Remote feeds rebuild mirrored denials; operator content denylist uses the file importer. **No import path** for Explorer user-denylist local overlays (`explore_api.denylist_users_local`). Moderator/admin lists come from configuration and explicit operator seeding, not copied service users. |
| LAND ownership, Marketplace subgraphs/catalogues and third-party registry | Chain indexers and catalogue mirrors rebuild published state, bound to the source chain. Signed off-chain trades, rentals and favorites instead use their SQL sources above. Derived map grids and ownership projections rebuild from those inputs. |
| MANA price service | Configured price pollers rebuild current quotes and chain inputs rebuild their derived prices. **No import path** for prior `economy.price_snapshots` or operator overrides/audit; review and reapply intended overrides separately. |
| Deployments-to-SQS and events-notifier | Content sync, Places ingestion and chain indexers rebuild facts; notification SQL import preserves supported inbox/read results. Final events-notifier SQL cursors seed Shop producers with `notice-rewind`; SNS/SQS and their delivery state are excluded. |
| Asset-bundle registry/converter, profile-images and imposters | Copy/rebuild generated result files, or retain verified read-through to their configured origin. Imposters have `bvimposters seed`; profile snapshots have a repair command. **No general result-bucket or registry-history importer** is supplied. |
| Archipelago/Pulse, presence and SDK multiplayer hosting | Rebuild live topology and presence from new connections; drain/restart sessions. **No import path** for upstream presence archives, in-memory room assignments or running scene executions. World/player persistence uses `world-storage-service`, not a live process snapshot. |
| Comms voice, streaming and Cast provider state | Gatekeeper SQL source covers its listed durable records only. Live LiveKit sessions, ingress/provider ownership, presentation memory and active credentials need a separate drain/reconciliation; no general live-session import. |
| Social community chat and MLS | Social relationships/community data use the SQL source above. **No import path** in these tools for `chat.*` history, MLS key packages/group state or private voice state; do not infer coverage from a successful Social checkpoint. |
| Scene insights / creators analytics | The [scene-insights API](../services/catalyst/scene-insights/README.md#configuration) reads its configured ClickHouse store; Social analytics forwards to its configured external service. **No historical analytics/telemetry store copy** is implemented by the PostgreSQL importer. Preserve external store access or plan its own transfer. |
| Builder forum, validator, warehouse and newsletter integrations | SQL imports carry the Builder rows listed in its mapping, including supported forum references; they do not copy Discourse posts, validator in-flight work or the external warehouse/newsletter datasets. Configure those providers separately and settle outstanding work before enabling target effects. |
| Rewards campaigns and other services outside the repository's deliverables | **Not migrated** by these tools: there is no campaign/stock/rewards database source. Seasonal Credits goals are target-owned state, not an import of a rewards service. External governance/CMS/provider datasets likewise remain external; a reference from a migrated UI does not provide a data transfer. |
| Target operations and audit | Target leases, rate limits, retry claims, replay guards and new audit rows are created by the target. **No import path** for a complete upstream operations/audit history; only the specific audit facts named in a mapping are carried. Do not copy live locks or worker claims. |

## Public development copy exclusions

For a site open to development users, use the public catalogue `mirror` profile
described above and synthetic test accounts/data. **Leave out every production
`run` and `blobs` command in steps 2–6 below, including `run all`.** Do not feed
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

Disable target jobs, external effects and storage GC before loading. Keep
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

### 3. Import nonfinancial sources in dependency order

For each command below, first execute the same command with `--dry-run`, inspect
its counts/skips, then execute it without that flag. All other prerequisites must
already hold, including Builder's external file transfer and `FORUM_URL`.
This is the full sequence for a restricted rehearsal or authoritative replacement;
public development copies use the exclusions above and do not run this block.

```sh
python3 tooling/migration/migrate.py run places
python3 tooling/migration/migrate.py run worlds-content-server --worlds-blocked-names "$WORLD_BLOCKED_NAMES_FILE"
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

### 4. Copy row-dependent media and operator configuration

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

### 5. Rebuild data that has another authority

Content deployments, auth chains, profiles and hash-addressed content files come
from Catalyst peer sync/read-through; the SQL engine does not import `content.*`.
Configure production peers, let initial sync complete, and verify historical as
well as active content coverage. A working read-through request alone proves only
that request, not a complete offline copy.

After active profiles are present, repair their separately named avatar renders:

```sh
catalyst content repair-profile-snapshots
```

This uses the target's `DATABASE_URL`, `STORAGE_ROOT_FOLDER` and `SYNC_SOURCE`.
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

### 6. Handle explicit handovers separately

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

Credits still have documented limitations: MANA-denominated credits are not a node
balance, and imported Apple purchases cannot be clawed back by a later Apple
refund. Transaction relay history has no compatible chain/contract mapping and
is not imported. These gaps need resolution or explicit acceptance before a live
handover; a completed checkpoint does not resolve them.

## Queues and service coverage

Do **not** migrate SNS topics, SQS queues, dead-letter queues, delivery receipts or
old consumer cursors. For each producer, inventory its durable result: content
deployments, indexed places, notification inbox/read state, badge progress or
conversion/CDN objects. Copy or rebuild that result with its owning path above.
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
includes and excludes. Their **No import path** entries remain explicit gaps in
an all-data handover. A service catalogue is a discovery aid, not evidence that
an importer supports a source schema.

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
