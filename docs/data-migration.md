# Copying production data into another deployment

Use this guide to copy Decentraland production data into another deployment,
including dcl.dev. For `.zone` sources or destinations, see
[Using the .zone environment](#using-the-zone-environment). It lists what to keep, what to restart, and the order to run
the existing tools. Missing import paths are called out; a completed database
copy does not mean every feature has its data.

Commands run from the repository root using the `catalyst` binary from the same
checkout. Supply addresses, credentials, file paths and keys through private
operator configuration. Keep them out of git and public reports.

## Start here

**Replacing production?** Follow [Production cutover in one write freeze](production-cutover.md).
It orders this guide's steps so that users lose write access once.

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
Coverage below is checked against the repository mappings and named code paths,
not a production database or object-store inventory. Confirmed tool limits, open
implementation work and production checks are distinguished explicitly.

Start with the [parallel work and dependencies](#run-order). Use the same
[SQL groups](#4-import-nonfinancial-sources-in-dependency-order) for both networks
after applying the [zone exclusions](#zone-source-sequence) where applicable.
Use the [source table](#database-sources)
for each service and [known limits](#known-limits-and-data-to-check) for omissions.
The [tool inventory](#tools-and-when-to-use-them) also covers schema upgrades and
one-off repairs. See [repeat runs](#repeat-runs-deltas-and-full-reads) for each
source's catch-up support and [before public launch](#before-opening-dcldev-to-the-community)
for missing data tools, incomplete features and recoverable interruptions.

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

## Using the .zone environment

The destination's domain does not select the source data or blockchain. Choose
between these two cases before preparing the target:

| What you want to copy | Configuration and limits |
| --- | --- |
| Production `.org` data into a destination served under `.zone` | Follow this guide's production sequence, keep `ETH_NETWORK=mainnet` and the production source accounts/peers, and configure the destination's public URLs for its actual address. A `.zone` hostname does not convert contracts, balances or signed orders to testnet. The restricted-rehearsal and public-copy rules still apply. |
| Data from the `.zone` test environment into a separate DCL-One deployment | Use that environment's databases, files, content peers and chain settings throughout. Follow the preparation and copy order below, subject to each mapping's network limits; do not combine these rows with a target already holding mainnet data. |

### Copying from .zone

1. **Prepare a separate target.** Use a new database and separate storage,
   including private item files and badge art. Set `DATABASE_URL` and
   `TARGET_DATABASE_URL` to that same destination. Keep source connections
   read-only. The access restrictions, disabled external effects, file checks,
   cleanup restrictions and paired database/file recovery in this guide also
   apply to `.zone`; test data can still contain private records and secrets.
2. **Select the test chains and content peer.** For the Sepolia/Amoy environment,
   configure the target as follows before the
   [Run order content copy](#3-copy-genesis-content-before-dependent-database-imports):

   ```sh
   export ETH_NETWORK=sepolia
   export ETH_RPC_URL=https://rpc.decentraland.org/sepolia
   export RPC_ENDPOINT_POLYGON=https://rpc.decentraland.org/amoy
   export SYNC_SOURCE=https://peer.decentraland.zone/content
   export SYNC_FROM_DAO=false
   export COLLECTIONS_CHAIN_ID=80002
   export POLYGON_CHAIN_ID=80002
   export CONTRACT_ADDRESSES_CHAIN_KEY=amoy
   export MARKETPLACE_INDEX_CHAIN_ID_MATIC=80002
   export MARKETPLACE_INDEX_CHAIN_ID_ETHEREUM=11155111
   export TRADE_RPC_URLS=80002=https://rpc.decentraland.org/amoy,11155111=https://rpc.decentraland.org/sepolia
   export ETH_COLLECTIONS_SUBGRAPH_URL=https://subgraph.decentraland.org/collections-ethereum-sepolia
   export MATIC_COLLECTIONS_SUBGRAPH_URL=https://subgraph.decentraland.org/collections-matic-amoy
   export MARKETPLACE_SUBGRAPH_URL=https://subgraph.decentraland.org/marketplace-sepolia
   export TRADES_SYNC_UPSTREAM_URL=https://marketplace-api.decentraland.zone/v1/trades
   export VITE_SHOP_CHAIN_ID=80002
   ```

   These select Ethereum Sepolia (11155111) and Polygon Amoy (80002) for
   content/LAND authorization, Shop's catalogue, contract map, trade RPCs and
   marketplace indexers. `VITE_SHOP_CHAIN_ID` applies to the Sites build.
   `SYNC_FROM_DAO=false` keeps the copy on the explicitly selected peer rather
   than a discovered registry list. Apply the content copy's full-copy settings
   and completion checks as well. Before the
   [Run order rebuild](#6-rebuild-chain-data-and-generated-caches), verify each
   enabled indexer's reported chain and publication. These are read-source
   settings, not authorization to enable trading, payments or relays. Keep
   Credits jobs, signing and external effects disabled; do not copy the local
   testnet profile's signer keys, mock-card, relay or transaction-upstream settings.
3. **Point every source at the same environment.** Set each variable in the
   [source table](#database-sources), such as `PLACES_DATABASE_URL` and
   `SOCIAL_SERVICE_EA_DATABASE_URL`, to its `.zone` service database or restored
   snapshot. The variable names and service names are unchanged; the importer
   has no `.zone` switch. Obtain the actual database addresses, buckets, file
   exports, blocked-name list and encryption keys from that
   environment's operator configuration. Do not derive them by replacing
   `.org` in production settings. For badge art, community thumbnails and event
   posters, supply that environment's verified `blobs --from-url` base or
   `--from-dir` export; their copier defaults point to production CDNs.
4. **Check network compatibility.** Compare the selected mappings with the
   actual `.zone` schema and chain. The [Builder mapping](../tooling/migration/sources/builder-server/MAPPING.md)
   constructs Polygon mainnet `matic` URNs and requires `ETH_NETWORK=mainnet`.
   A successful SQL check cannot establish compatibility with Sepolia/Amoy.
5. **Verify the copy without production fallbacks.** Inspect all enabled
   upstreams, including places, events, Worlds, communities, lists, flags and
   denylists. Disable feeds for SQL-imported services as
   [target preparation](#1-prepare-the-target-and-source-snapshots) requires; for
   other required feeds, configure verified environment-specific sources or
   explicitly record a shared production source. `NODE_POSTURE=mirror` supplies
   production defaults; `ETH_NETWORK=sepolia` alone does not change them all.
   Use the [zone media commands](#zone-media-and-rebuild-sources) and feed policy
   below instead of the production media/rebuild examples. Check destination
   records and file bytes using the verification gates below.
   Keep the target restricted until omitted sources and failed checks are resolved.

### Zone source sequence

Use [Run order](#run-order) with these changes. Keep delivery and external
actions off throughout. Use the effective `.zone` blocked-name lists, object
exports and Camera MIME inventory, and `https://peer.decentraland.zone/content`
for Genesis.

- Select groups A–C in [the SQL instructions](#4-import-nonfinancial-sources-in-dependency-order).
  Include Camera only when private photos are in scope. Otherwise omit its
  copy, import and verification together and record the gap. Include legacy
  Referrals only with a distinct verified snapshot after Social.
- Omit Builder SQL and its private file import until the mapping supports the
  target network. Avoid `run all`, which selects Builder. The four
  [handover sources](#7-handle-explicit-handovers-separately) need separate
  approval and safeguards, including any Shop picture transfer.
- For step 5 use [zone media and rebuild sources](#zone-media-and-rebuild-sources)
  for the media commands. Rebuild in step 6 with the approved sources there.
  Keep the operator configuration, read-back, recovery and activation checks.

### Zone media and rebuild sources

Set `ZONE_BADGE_ART_DIR`, `ZONE_COMMUNITY_THUMBNAILS_DIR` and
`ZONE_EVENT_POSTERS_DIR` to verified offline exports from `.zone`, laid out as
required by the [file copier instructions](../tooling/migration/README.md).
These are operator shell variables, not service settings. Require all three so
an omitted path cannot select a production CDN. Use the target storage settings
from [Run order step 1](#1-prepare-the-target-and-source-snapshots) on every command.

```sh
: "${ZONE_BADGE_ART_DIR:?Set the zone badge art export directory}"
: "${ZONE_COMMUNITY_THUMBNAILS_DIR:?Set the zone community thumbnail export directory}"
: "${ZONE_EVENT_POSTERS_DIR:?Set the zone event poster export directory}"
python3 tooling/migration/migrate.py blobs badges --from-dir "$ZONE_BADGE_ART_DIR" --to "$BADGES_ASSETS_DIR"
python3 tooling/migration/migrate.py blobs social-service-ea --from-dir "$ZONE_COMMUNITY_THUMBNAILS_DIR"
python3 tooling/migration/migrate.py blobs events --from-dir "$ZONE_EVENT_POSTERS_DIR"
python3 tooling/migration/migrate.py blobs badges --verify --to "$BADGES_ASSETS_DIR"
# Retry missing community pictures against the same zone export, never the default CDN.
python3 tooling/migration/migrate.py blobs social-service-ea --from-dir "$ZONE_COMMUNITY_THUMBNAILS_DIR"
python3 tooling/migration/migrate.py blobs events --verify
python3 tooling/migration/migrate.py blobs worlds-content-server --verify
python3 tooling/migration/migrate.py blobs camera-reel-service --verify
```

For a verified `.zone` HTTP source, replace a copy command's `--from-dir` with
`--from-url "$ZONE_MEDIA_BASE_URL"`, using a separate verified base per source
and the same override on the community retry. Verification reads the destination;
do not pass source flags to `--verify`. The community retry has no `--verify`
and does not audit already stored thumbnails. Resolve failures and perform
the target API byte checks with `READ_THROUGH_ENABLED=false` and `SYNC_ENABLED=false`.

Apply this feed policy before starting the target. `NODE_POSTURE=mirror` supplies
production defaults, including for feeds not switched by the testnet exports.
An unset setting is not evidence that a feed is disabled.

| Feed | Zone copy policy |
| --- | --- |
| Places, events, World catalogue/content, communities | Set `PLACES_MIRROR_UPSTREAM=false`, `EVENTS_MIRROR_UPSTREAM=false`, `WORLDS_MIRROR_UPSTREAM=false`, `WORLDS_CONTENT_MIRROR_ENABLED=false` and `COMMUNITIES_MIRROR_UPSTREAM=false` before SQL imports. Keep `WORLDS_READ_THROUGH_TRUST_UPSTREAM_GRANTS=false` and `READ_THROUGH_ENABLED=false` during destination checks. Do not refill imported rows from production mirrors. |
| Scene/profile content | Use the explicit `.zone` peer above during Genesis preparation; afterward set `SYNC_ENABLED=false` for isolated verification. Re-enabling sync is a separate choice. |
| NFT/LAND ownership, collections/items, trades | Use Sepolia/Amoy RPCs, chain IDs, subgraphs and `.zone` trades from the exports above. Enable only required read-only rebuild workers. Do not use the generic production feeds. |
| Lists, flags, remote denylists | Keep `EXPLORER_MIRRORS_ENABLED=false` during the isolated copy. Before enabling it, replace `EXPLORER_LISTS_SOURCE_URL`, `EXPLORER_FEATURE_FLAGS_SOURCE_URL` and `EXPLORER_DENYLIST_SOURCE_URL` with operator-verified `.zone` documents, or record each intentionally shared production document and compare the stored values with it. Independently configure or explicitly empty `FF_URL`, `EVENTS_FEATURE_FLAGS_URL`, `SHOP_FEATURE_FLAGS_URL`, `CREDITS_FEATURE_FLAGS_URL`, `DENYLIST_URLS`, `DENY_LIST_URL` and `DENYLIST_JSON_URL`; these are not all stopped by that switch. Keep required admission/denylist policy in place before opening access. |
| Event poster read-through | Replace `EVENTS_POSTER_UPSTREAM_URL` with the verified `.zone` base or explicitly empty it; use the offline copy above for verification. |
| Map imagery, asset bundles, imposter archives and Registry | Audit the effective URLs against the [upstream inventory](development.md#production-apis-in-use). Disable an unverified fetch or replace it with an environment-specific source; a shared production source needs explicit operator acceptance and cannot prove `.zone` file coverage. Seed only a cache belonging to the intended test realm. |

Acceptance still requires a rehearsal against consistent `.zone` source snapshots.
Compare Places identities, Events and saved Going responses, every required World
file, and effective World admission (including community membership and bans).
Exercise both allowed and denied wallets. Record omitted Builder data, failed
checks and intentionally shared feeds; manifest validation alone does not accept
the copy.

For a local catalogue/trading test rather than a database transfer, use
`FOUNDATION_DEV_PROFILE=testnet` in a separate worktree as described in
[Development: data profiles](development.md#data-profiles). This profile selects
`.zone` Shop trades and content with Sepolia/Amoy, but keeps places, events,
Worlds and map sources on production. It is neither an all-`.zone` copy nor a
complete migration. The public-copy exclusions below apply to any public
destination, including `.zone`.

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

Choose the [copy mode](#choose-how-dcldev-will-be-used) first. For a restricted
rehearsal or replacement, use these dependencies to schedule steps 1–6.
Keep [financial handovers](#7-handle-explicit-handovers-separately) separate.

| Starting point | Work that can overlap | Dependencies and limits |
| --- | --- | --- |
| Consistent cutoff across databases and files | Export independent databases, inventory object versions and prepare the isolated target. | Freeze related writers or use coordinated snapshots. Pin each input before loading. |
| Snapshots pinned | Verify file checksums while rehearsing SQL groups on separate disposable databases with their own prerequisites. | Budget scratch, I/O and connection limits across workers. Give each rehearsal its own writable trees. |
| Target protected and storage tested in steps 1–2 | During Genesis sync, run group A and stage private Builder files on scratch storage. | Finish the public mount test with sync and read-through off first. Serialize copies to the same tree. |
| Each group's rows verified | Stage its media offline and compare source keys while the next group runs. | Wait for Places and Genesis scene bindings before Comms and World Storage. Join all results at [final verification](#resume-final-verification-and-activation). |

Schedule one importer at a time per target database. Even `blobs` can update
shared inventory. For earlier parallel checks, run `check` on each snapshot
with `TARGET_DATABASE_URL` unset. This checks extraction only. Repeat with
the target configured in step 1 to test the loads.

### 1. Prepare the target and source snapshots

Use Python 3.11+ and `psql`/libpq 16+; S3 copying additionally needs `boto3`.
The [importer README](../tooling/migration/README.md) documents TLS and credential
handling. Supply `DATABASE_URL` for the CLI, `TARGET_DATABASE_URL` for the importer
(both pointing to the same target), the source variables in the
[source table](#database-sources), and the target's storage settings below.
Reserve space for source snapshots, blob copies and staged extracts, including
whole-source dry runs.

Record the exact source revisions, snapshot times, target release, schema and
importer revision. Compare the selected manifests and SQL with the release.
A rehearsal on a different network or revision needs a fresh inventory before
production. Keep a private manifest of snapshot fingerprints and any reviewed
transformations. Reuse the same inputs on resume.

- Connect to sources read-only over verified TLS. Restore temporary copies
  under service roles, restrict access to the importer and account for backup
  retention. When source copies must stay out of managed database backups,
  restore them on encrypted scratch storage beside the importer.
- Use one designated service role for target imports and retries. Check
  `current_user`, ownership of `dcl_migration` and its objects, table and
  sequence privileges, and the backup role's access to new tables. Remove
  temporary access after use. Verify the next backup and restore before
  retiring the snapshots.
- Run bulk object copies inside the target network. For Kubernetes Jobs, pin
  the image digest, use a scoped service account, mount only the required
  trees and supply credentials through Secrets. Budget scratch and destination
  space separately and avoid overlap with restore drills.

**Select storage destinations once, for copies, imports and verification.**
Use the node's effective environment on every migration command. The examples
below omit destination flags so each command reads those settings:

| Tree | Explicitly named tree | Legacy root layout | Optional explicit flags |
| --- | --- | --- | --- |
| Public content (Worlds, Camera, Shop pictures, community pictures, event posters) | `STORAGE_CONTENT_DIR` is the existing absolute content directory. | With no named content tree, `STORAGE_ROOT_FOLDER` selects `<root>/contents`. | Named tree: `--content-dir "$STORAGE_CONTENT_DIR"` on copies, imports and verification. Legacy: `--to "$STORAGE_ROOT_FOLDER"` on copies/verification; `--storage-root "$STORAGE_ROOT_FOLDER"` on row imports. |
| Private Builder item files | `STORAGE_ITEM_FILES_DIR` is the existing absolute item-files directory. | With no named item-files tree, `STORAGE_ROOT_FOLDER` selects `<root>/item-files`. | Named tree: `--item-files-dir "$STORAGE_ITEM_FILES_DIR"` on copies, imports and verification. Legacy: `--to "$STORAGE_ROOT_FOLDER"` on Builder copies/verification; `--storage-root "$STORAGE_ROOT_FOLDER"` on Builder row imports. |
| Badge art | `BADGES_ASSETS_DIR` is the separate existing art directory. | No content-root fallback. | `--to "$BADGES_ASSETS_DIR"` on badge copies/verification; never pass `--content-dir` for badge art. |

Do not combine a named-tree setting or flag with its legacy root flag: the
importer rejects that combination. In particular, never add `--to` or
`--storage-root` to public-content commands while `STORAGE_CONTENT_DIR` is set,
or to Builder commands while `STORAGE_ITEM_FILES_DIR` is set. A root environment
variable may coexist with a named tree; the named tree takes precedence for
that tree. Keep content, private item files and badge art separate, with the
same mounts and backing storage the node uses.

Disable target user writes, jobs and external effects before loading. Also
disable scheduled and manual storage garbage collection and immediate reclaim
(deletion when a reference is removed) for every affected file tree.
Only the preparation workers explicitly required in steps 3 and 6 are exceptions
to the job shutdown; external effects and user writes remain disabled. Keep
`CREATE_WRITES_ENABLED=false` for both Builder and Camera Reel, and
`WORLDS_WRITES_ENABLED=false` for Worlds. Stop older replicas that schedule
Places, Worlds, Events or community imports. Current servers do not schedule
those imports. Pause competing imports and event adoption during the copy.
Check effective settings, including read-through and upstream grants, on every
replica. Retain the sources required for separate chain and catalogue rebuilds.

Apply the schema only on a **new** destination. On an existing one, start
with `catalyst schema status`. Check all selected sources together. The
example covers groups A–C. Add only the independent sources in scope.

```sh
catalyst schema apply
catalyst schema status
python3 tooling/migration/migrate.py list
python3 tooling/migration/migrate.py check social-service-ea events notifications-workers badges signatures-server places worlds-content-server comms-gatekeeper world-storage-service
```

Investigate every `skip` for an unset URL in this combined check.
`check` without URLs validates manifests only. With source URLs it checks extract
columns; with the target URL it compiles loads against empty staging tables and
rolls back. It does not prove real rows or files will load. Check source snapshots
against the pinned mappings before use. A populated target may reject an
empty reconciliation during `check`. Investigate the guard and rehearse the
selected steps with `run SOURCE --dry-run` against the real snapshot in isolation.
Never authorize an empty source just to make validation pass.

### 2. Copy files that must precede rows

**Check the destination before bulk copying.** Record the deployed API and
importer versions, effective paths, mounts and backing access points for content
and private `item-files`, plus the badge art directory `BADGES_ASSETS_DIR`.
The importer supports both destination forms in step 1. In the legacy form,
`--to` appends `contents`, giving `<root>/contents/<shard>/<cid>`; in the
named-tree form, `--content-dir` names the content directory itself, giving
`<content-dir>/<shard>/<cid>`. For the
[shared layout](adr/2026-11-24-node-volume-layout.md#rollout-and-recovery),
set `STORAGE_CONTENT_DIR` to the actual content mount (for example,
`/shared/content`), not `--to /shared`, which selects `/shared/contents`.
The private item-files tree is addressed independently through
`STORAGE_ITEM_FILES_DIR`. Supported paths do not establish that a deployed
mount points at the intended backing storage.

Verify that the importer's resolved content directory and the API's directory
reach the **same backing content access point**, including its bucket prefix
and shard layout. Copy one known content identifier (CID) with the deployed
importer, set `READ_THROUGH_ENABLED=false` on the target API and restart it with
that effective setting, then fetch the file through the target content API.
Mirror posture otherwise defaults this setting to true. Pause background sync
downloads during this check so they cannot fill a missing file. Compare the
returned bytes with the source checksum; record
the paths, mount identity and result privately. Do not let a peer download hide
a wrong destination. If the importer cannot address the API's actual mount,
stop before bulk copying and resolve that mismatch; a successful importer
verification against its own directory is insufficient.

With `STORAGE_X_ACCEL_BASE` configured, a direct API request can return HTTP 200
with an empty body and `X-Accel-Redirect`. Fetch the published URL through the
[gateway](../infra/gateway/README.md) and compare the actual body length and
digest. Check access restrictions on the same route.

Apply the same destination check to each independently served file tree:

| Files | Destination and read-back check |
| --- | --- |
| Public content | Verify the deployed content mount and shard layout, then read the known CID through the target content API as above. |
| Private Builder item files | Verify the transfer destination and API both use the same `item-files` backing access point and shard layout. In the isolated rehearsal, copy a known private file and prepare its required ownership/reference rows, then make an authorized `GET /v1/storage/contents/{hash}` and compare the response bytes with the source checksum. An unsigned request must not expose that private file. Do not bypass authorization to test storage. |
| Badge art | Verify the copier's `--to` and the API's `BADGES_ASSETS_DIR` reach the same backing directory. In the isolated rehearsal, prepare one catalogued asset and copy it at its relative path, then fetch `/badges/assets/{path}` from the target and compare bytes. Verify `BADGES_PUBLIC_ASSET_BASE_URL` points at the target route if the target will serve the art; an upstream CDN URL proves no local copy. |

Use the deployed versions and mounts for these rehearsals before each bulk file
transfer. Builder and badge reads need their supporting rows; prepare those
fixtures in the isolated rehearsal without changing the production import order.
Repeat the checks on the actual target after the corresponding rows and files
are imported (steps 4 and 5), before enabling writers. Bypass HTTP caches and
record the target URL, backing mount, source checksum and response checksum for
each tree. A presence-only check or a response from an old CDN is insufficient.

```sh
python3 tooling/migration/migrate.py blobs worlds-content-server --from-dir "$WORLDS_OBJECTS"
python3 tooling/migration/migrate.py blobs camera-reel-service --from-dir "$CAMERA_OBJECTS" --object-metadata "$CAMERA_OBJECT_METADATA"
```

- World blobs go **before places as well as worlds**. Export the source's
  effective `BLOCKED_WORLD_NAMES` as `WORLD_BLOCKED_NAMES_FILE`, a JSON array.
  Configure the target's `BLOCKED_WORLD_NAMES` with every source exact name,
  apply that setting to all target replicas, and export the running target's
  effective list as `TARGET_WORLD_BLOCKED_NAMES_FILE` (also a JSON array).
  Pass both exports to every dry and real World import. After trimming and
  lowercasing, every source name must appear in the target export; additional
  target blocks are allowed. A confirmed empty source list is supported, but
  never substitute `[]` for a nonempty source list. Export the whitelist and
  default `MAX_SIZE` for `worlds-limits` too.
- Camera needs an offline, consistent DB/object snapshot; `CAMERA_OBJECT_METADATA`
  is the original-object JSONL MIME inventory. Set `CAMERA_REEL_IMPORT_API_URL`
  exactly as the [Camera mapping](../tooling/migration/sources/camera-reel-service/MAPPING.md)
  requires for both source and target. Changed origins and historical direct links
  require a separate routing decision. Before copying, [reconcile the Camera
  snapshot](../tooling/migration/sources/camera-reel-service/MAPPING.md#reconcile-the-snapshot-before-cutover).
  Check owner and public gallery listings separately from reads by link.
  An unlisted photo can still be shared by URL. Keep the inventory private.
- **Builder item files.** Copy files and videos into the private item-files tree
  before `run builder-server`. The copier reads each required hash from the
  source's bucket `contents/` prefix (`--from-s3`), an export of that prefix
  (`--from-dir`), or its public file base (`--from-url`). It verifies the source
  bytes and records hash/size inventory. The commands below use an export:

  ```sh
  python3 tooling/migration/migrate.py blobs builder-server --from-dir "$BUILDER_OBJECTS"
  ```

  If a required key is missing, check approved backups from the same source
  environment. An object under another CID may contain the original bytes.
  In a separate export, place a copy of the candidate under the requested
  key and let the copier verify its bytes. Matching names, sizes or digest
  components alone cannot establish that the file belongs under that key.
  Preserve the original reference and check the stored bytes again from a
  read-only mount.

  Track absent objects, invalid references and objects that fail CID
  verification separately. A deployment row that mentions a CID can help
  locate a backup, but only the original file can satisfy the reference.
  Keep a private record of each affected item, its publication status and
  the source of any replacement candidate. Do not assign a new CID to a
  draft as part of recovery. A zero-byte file can be valid if the copier
  verifies its CID.

  Before the first real run, compare the exact set of required file keys with
  the verified inventory. Count affected items separately, since a single
  missing file can affect several drafts. Run the full Builder dry run. An
  earlier batch can commit items before a later batch discovers a missing file.
  [Reconcile skipped rows](../tooling/migration/sources/builder-server/MAPPING.md#reconcile-the-builder-dry-run)
  and review [skipped cheques](../tooling/migration/sources/builder-server/MAPPING.md#check-slot-cheques-before-cutover)
  separately, even when the dry run succeeds. Inventory skipped
  `review.approval_requested` events as history. An approval request and an
  appeal have different meanings. Preserve the original type and check the
  final decision without reopening reviews or sending notifications.

  After the Builder row import in step 4, run its byte verification:

  ```sh
  python3 tooling/migration/migrate.py blobs builder-server --verify
  ```

  Use the same source option with `--repair` to recheck and replace corrupt
  copied files. Resolve missing/corrupt files and repeat verification; neither
  inventory rows nor the row import's presence check proves byte integrity.
  Keep private-file read authorization intact as required above.
- **Shop outfit pictures.** The copier reads `outfit_thumbnails.bytes` directly
  from `SHOP_SERVER_DATABASE_URL`, checks SHA-256/size and records the files in
  the public content tree. No bucket export is needed. Copy and verify before
  the outfit-only import, then verify the imported rows too:

  ```sh
  python3 tooling/migration/migrate.py blobs shop-server
  python3 tooling/migration/migrate.py blobs shop-server --verify
  python3 tooling/migration/migrate.py run shop-server --step outfit_thumbnail --step outfit --dry-run
  python3 tooling/migration/migrate.py run shop-server --step outfit_thumbnail --step outfit
  python3 tooling/migration/migrate.py blobs shop-server --verify
  ```

  Selecting these two steps avoids treasury and its guard. Keep all target
  external effects disabled; a full Shop run still requires the separate
  financial handover in step 7.

Keep scheduled and manual garbage collection and immediate reclaim off throughout
the copy, including after rows reference the files, until the
[per-tree cleanup checks](#verify-cleanup-separately-for-each-file-tree) pass.
Rows alone do not establish safe deletion. Do not treat `blob_missing` records
or bypass flags as evidence of a complete copy.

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

**Later profiles and scenes:** content sync already follows new peer deployments
and persists per-peer positions in `content.server_sync_cursors`, alongside its
snapshot state. Keep the target database and storage to continue after restart;
there is no `migrate.py run profiles` command. `SYNC_FROM_TIMESTAMP_MS` is an
epoch-millisecond lower bound, not a timestamp to advance after each run: a
positive value excludes older entities from bootstrap. Start at `0` for the
initial full copy, then let sync manage its positions. A deliberately bounded
copy can start at a known timestamp, but cannot claim to contain older profiles.
See [repeat runs](#repeat-runs-deltas-and-full-reads).

For each catch-up, record the peer, starting cursor and an upper time bound
from that peer. Page through the interval with an overlap at the cursor.
Compare distinct entity IDs with `content.deployments` and
`content.failed_deployments`. Account separately for IDs already present,
newly stored, rejected and still missing. A retry can succeed without
advancing the cursor. Recheck the files and signing proofs after the worker
drains and repeat through the final freeze.

Save the full `content.failed_deployments` records in protected storage before
resuming fleet jobs. The retry worker prunes expired failures, including
rejections, and processes all due retryable records. Check what else is due
before starting it. While `FLEET_JOBS_ENABLED=false`, set
`RETRY_FAILED_PRUNE_TTL_DAYS` on every retry worker to exceed the age in days
of the oldest required `failure_time` plus the whole retry window. Verify the
setting before enabling fleet jobs. Pruning can start at bootstrap and
re-arming an ID does not reset its age.

For each rejection, verify the original document and every distinct referenced
file by CID on a read-only mount of the target store. Track missing or corrupt
files separately from unpublished entities. Group rejections by validation
reason and original chain. A replacement chain cannot prove historical ownership.
Preserve the signed payload and authentication chain. After a validator fix,
confirm fleet jobs are running with extended retention. For `Deployment rejected`,
re-arm one affected ID in the admin console. Check that its failure cleared, its deployment and
file map match the source, and the public document matches its CID. Retry only
the other affected IDs and confirm unrelated failures are unchanged. Extend
retention if needed and restore the previous value after verifying the last ID.

**Completion gate:** wait until the initial scene sync has finished, compare the
required Genesis scene records and files against the source, and resolve failed
or undecided scene downloads. The [sync metrics](../services/catalyst/docs/metrics/sync.md)
report bootstrap and failed-deployment state, but a ready status alone is not a
proof that every required scene is stored. Do not proceed to the dependent
imports with unresolved required scenes.

For HTTP 429 responses, identify which proxy or peer issued the response and
confirm the observed egress address. Respect retry delays. Record and remove
any temporary, narrowly scoped rate-limit exception after the last sync.
Check the failed and undecided records by entity type before acceptance.

After active profiles are present, repair their separately named avatar renders:

```sh
catalyst content repair-profile-snapshots
```

This uses the target's `DATABASE_URL`, `STORAGE_ROOT_FOLDER` and `SYNC_SOURCE`.

### 4. Import nonfinancial sources in dependency order

For a restricted rehearsal or replacement, run only the groups in scope.
Apply the [zone selection](#zone-source-sequence) for testnet. Public development
copies follow [their own exclusions](#public-development-copy-exclusions).

For each group, confirm its prerequisites and run the example. Reconcile counts
and skips before repeating it without `--dry-run`. Confirm the expected checkpoints
with `migrate.py status`. The importer orders the sources and commits in
batches. After a failure, check what committed before [resuming](#resume-final-verification-and-activation).

For groups A–C, a dry run stages whole extracts on disk, then loads them in
one transaction and rolls it back. Reducing `--batch-size` has no effect on
this path. After an import, add `--compare` to
[check the target against the source](../tooling/migration/README.md#checking-an-import).
Camera uses bounded batches even during rehearsal.

**Group A. Social, Events, Notifications, Badges and Signatures** can start after
step 1. Keep delivery disabled. If Social runs before Places, recheck community
place references after the catalogue loads using the
[Social mapping](../tooling/migration/sources/social-service-ea/MAPPING.md#community-places).
For [rentals](../tooling/migration/sources/signatures-server/MAPPING.md), compare
distinct signatures and listing states to account for duplicate source rows.

```sh
python3 tooling/migration/migrate.py run social-service-ea events notifications-workers badges signatures-server --dry-run
```

**Group B. Places and Worlds** need the verified Worlds files from step 2 and both
blocked-name lists. For a fresh destination use the following command.

```sh
python3 tooling/migration/migrate.py run places worlds-content-server --worlds-blocked-names "$WORLD_BLOCKED_NAMES_FILE" --target-worlds-blocked-names "$TARGET_WORLD_BLOCKED_NAMES_FILE" --dry-run
```

**Existing target with local Worlds**

Follow the [preservation procedure](../tooling/migration/README.md#preserving-local-worlds)
instead of running the fresh-target commands unchanged. Export the local World
names to `WORLD_PRESERVE_TARGET_NAMES_FILE` as a JSON array and pass
`--worlds-preserve-target-names "$WORLD_PRESERVE_TARGET_NAMES_FILE"` on every
Places and Worlds import, including dry runs, resumes and full walks. The option
is required once scoped checkpoints exist; use an explicit empty array only when
the target should import every World. If Places has only completed scoped walks,
select both sources in the same invocation on every Worlds import:

```sh
python3 tooling/migration/migrate.py run places worlds-content-server --worlds-preserve-target-names "$WORLD_PRESERVE_TARGET_NAMES_FILE" --worlds-blocked-names "$WORLD_BLOCKED_NAMES_FILE" --target-worlds-blocked-names "$TARGET_WORLD_BLOCKED_NAMES_FILE" --dry-run
```

**Group C. Comms and World Storage** require group B and the
[Genesis completion gate](#3-copy-genesis-content-before-dependent-database-imports).
Verify that the required Genesis scenes have their `content.deployments` records and `content.active_pointers` bindings
from step 3. Comms resolves each scene's admin/ban identity from those records and
aborts on missing or ambiguous bindings. Saved scene/player data uses those same
records to choose its scene namespace; importing it early can select a fallback
namespace instead. Stop and repair missing bindings before either import.

- **Comms.** Check both full extracts against their respective
  [identity rules](../tooling/migration/sources/comms-gatekeeper/MAPPING.md).
  World admins use scene identities and World bans use the World and effective
  base. Count active grants, revocations and bans separately. Keep the original
  rows and unresolved identities in a restricted archive for review. An old
  coordinate, a matching name or a partial overlap cannot establish continuity.
  Missing or ambiguous bindings block the affected whole step and cutover.
  Never filter out unresolved rows to obtain a completed checkpoint.
  Compare active and inactive grants by normalized wallet before choosing
  a row. An inactive grant created as late as, or later than, an active
  one needs review with the scene owner. Grant creation time alone cannot
  establish when the permission was revoked. For a missing Genesis binding,
  check the source deployment log against the exact deployment time, origin,
  base and complete set of parcels. Verify that the same entity still owns
  every pointer on the destination. Review and correct the catalogue before
  importing. To test replay, repeat the full load in an isolated rehearsal
  and compare the resulting identities, restrictions and revocations.
- **World Storage.** Check all three extracts against active deployments.
  An enabled Genesis place without a matching deployment can fall back to a
  parcel that a future scene could reuse. Disabled or unknown Genesis places
  use `legacy:<place_id>`. Any additional isolation needs a reviewed mapping,
  a repeatable replay and proof that live reads cannot reach the parked data.
  The [stock loader](../tooling/migration/sources/world-storage-service/MAPPING.md)
  copies `value_enc` unchanged. Verify key compatibility before loading secrets.
  If keys differ, stop and prepare a separately reviewed re-encryption process
  that authenticates each value and verifies it under the existing target key.
  Never replace a populated target's key or write plaintext to disk or logs.

```sh
python3 tooling/migration/migrate.py run comms-gatekeeper world-storage-service --dry-run
```

**Independent imports.** Schedule each as soon as its own prerequisites hold.
For Builder check network support, `FORUM_URL` and the private file inventory.
For Camera verify the matching export, MIME inventory and destination files.
Keep creator writes closed until all selected creator imports and file checks pass.

```sh
# Builder on mainnet only
python3 tooling/migration/migrate.py run builder-server --dry-run
# Camera when private photos are in scope
python3 tooling/migration/migrate.py run camera-reel-service --dry-run
```

**Optional legacy Referrals.** Social already imports progress, viewed counts
and emails. After Social, run `python3 tooling/migration/migrate.py run referral-server --dry-run`
only with a distinct verified historical source. Check retained snapshots even
if the service is retired. Document confirmed absence or flag unavailable
history as a gap. Never substitute the Social URL. Check Redis login days
separately per the [mapping](../tooling/migration/sources/referral-server/MAPPING.md).

Separate invocations still require completed dependency checkpoints.
`run all` selects Builder and excludes the four [handover sources](#7-handle-explicit-handovers-separately).
Avoid `--skip-unconfigured` when checking coverage.

After Events and Notifications, [check attendance and notice identities](../services/catalyst/docs/events.md#check-attendance-and-notice-identities)
with the frozen source keys and [the history query](../tooling/migration/check-event-history.sql).
Check `previous_place_id`, mirrored rows, attendance receipts and notice delivery
keys. Investigate changes and keyless notices before enabling delivery or jobs.

### 5. Copy row-dependent media and operator configuration

```sh
python3 tooling/migration/migrate.py blobs badges --to "$BADGES_ASSETS_DIR"
python3 tooling/migration/migrate.py blobs social-service-ea
python3 tooling/migration/migrate.py blobs events
python3 tooling/migration/migrate.py blobs badges --verify --to "$BADGES_ASSETS_DIR"
python3 tooling/migration/migrate.py blobs builder-server --verify
# Retry missing community pictures; this source has no --verify.
python3 tooling/migration/migrate.py blobs social-service-ea
python3 tooling/migration/migrate.py blobs events --verify
python3 tooling/migration/migrate.py blobs worlds-content-server --verify
python3 tooling/migration/migrate.py blobs camera-reel-service --verify
```

Community thumbnails do not support `--verify`. Their repeated copy command
retries only imported communities still without a thumbnail and keeps pictures
already held by the node. Check its report: resolve failed, invalid or corrupt
pictures, and distinguish genuinely absent upstream pictures from transfer
failures. This retry is not a full audit of bytes already stored. Builder and
Camera `--verify` rehash stored files; Worlds, badge art and event posters check
presence (and poster indexing), not a fresh checksum of every stored file.
Shop's byte verification is shown separately in step 2.

Disable poster fallback with an empty `EVENTS_POSTER_UPSTREAM_URL` during
verification. For each missing asset, check the stored reference, source host,
exact object key and available versions. Distinguish absent optional pictures
from missing required files. A similarly named directory or a successful fetch
from another environment cannot establish that the intended bytes were copied.

Repeat the [destination read-back checks](#2-copy-files-that-must-precede-rows)
for public content, private Builder files and locally served badge art now that
the supporting rows and files are present. Keep `READ_THROUGH_ENABLED=false` and
pause sync downloads for these checks; any later re-enabling of production
fetches is a separate operational choice.

Badge art, community pictures and event posters accept `--from-dir` or
`--from-url` instead of their default CDN. Worlds accepts `--from-dir` or
`--from-s3`; Camera requires the local folder and MIME inventory from step 2.

Seed World limits and events moderators from the actual source configuration (`EVENTS_MODERATOR_ADDRESSES` below is its `ADMIN_ADDRESSES`):

```sh
python3 tooling/migration/migrate.py worlds-limits "$WORLD_WHITELIST_FILE" --max-size-mb "$WORLD_DEFAULT_MAX_SIZE_MB"
catalyst explore moderators-add --addresses "$EVENTS_MODERATOR_ADDRESSES" --added-by "$OPERATOR_WALLET"
```

Import the content denylist using
the [README's command and zero-missing check](../tooling/migration/README.md#before-a-cutover-run).
See [events operations](../services/catalyst/docs/events.md) for moderator checks.
Transfer encryption keys only through deployment secret configuration.

### 6. Rebuild chain data and generated caches

Imposters are generated scene images used for distant views. Set
`IMPOSTER_ZIP_OUTPUT` to the directory passed to `impost --zip-output`.
It contains the `imposters/v<version>/<level>/` archive tree. With
`IMPOSTERS_DIR` set, supply the target `DATABASE_URL` for the publication ledger.

```sh
catalyst bvimposters seed "$IMPOSTER_ZIP_OUTPUT"
```

With `IMPOSTERS_DIR` unset, seed the evictable cache only.

```sh
catalyst bvimposters seed "$IMPOSTER_ZIP_OUTPUT" --store-root "$BVIMPOSTERS_STORE_ROOT"
```

Check the default store for `v1` coverage before releasing a native client,
serving a web client that uses the engine's default imposter source, or
enabling a mirror that points `BVIMPOSTERS_UPSTREAM_URL` there. Check the
node's own store for a web client using the gateway's `/bvimposters`.
Fetch a known occupied tile by its current key at each level in use and
verify that the ZIP contains the matching spec, floor and any declared
volume. An archive under an older path cannot satisfy that request.

Check the DCL NAME reader with a known registered World and its current
holder. When the local catalogue index is selected, a configured subgraph
does not take over while the index is empty. A World owner operation can
return 503 even when `/writes` reports `worlds` open. If the release uses
a subgraph, exercise its actual owner lookup. A successful subgraph status
query alone does not verify that lookup. Test both an authorized edit and
a denial with a different account. Keep ownership checks enabled.

Chain indexers and catalogue mirrors rebuild NFT ownership, collections/items,
sales, orders and registry state. Check chain IDs, processing/publication progress, delay, conflicting chain state
and completed catalogue copies. An imported Builder collection
still needs the catalogue's readiness to answer its published state. Follow the
[chain cursor ownership decision](adr/2026-11-20-chain-index-cursor-ownership.md)
and [catalogue mirror proof](adr/2026-11-25-mainnet-catalogue-mirror-proof.md).

Keep the catalogue writer running through the first native publication. Hold
releases that replace it. For each network taking ownership, require
`shop.collection_projection.owned_at`, `pending = 0` and
`projected_through = shop.chain_cursor.folded_block`. Check the expected chain
ID, full history, a fresh fold, no quarantine or divergence and no unprojected
catalogue events. Check `/shop-api/v1/items?first=1` and
`/shop-api/v1/collections?first=1` through the gateway with and without each
network filter. Even a filtered request can return 503 while another configured
network lacks a complete mirror pass. Check `nft.ethereum.ready` and
`nft.matic.ready` at `/shop-api/v1/indexes` and verify the chain IDs in
`shop.chain_cursor`.

Asset bundles, their manifests and imposter archives are outside the 16 SQL
sources. Check required generated-file URLs separately.
See [generated files and pending storage work](#generated-files-and-pending-storage-work)
before relying on an independent retained copy.

For `dcl-lists`, `feature-flags` and remote denylists, configure the production
sources and check the stored values against them. Follow the
[Development upstream inventory](development.md#production-apis-in-use). Decide
separately whether to keep those feeds updating after the initial copy.

For a write rehearsal on an isolated target, record the database and
storage recovery point and the test records first. On every replica, check
`GET /writes` against the intended planes before and after each change.
Opening `create` allows authorized writes to both Builder and Camera Reel.
Use a clone, never the target that will replace production: each opening there
forces another pause and a reconciliation before the next import.
Keep unrelated writers, jobs and external effects off. Before resuming
bulk imports, close the test planes, drain in-flight writes and reconcile
local edits. Closing a plane does not revert changes or reset checkpoints.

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
is included automatically. A full Shop run includes treasury as well as outfits. An outfit-only import
already supports `run shop-server --step outfit_thumbnail --step outfit`, without
treasury steps or their guard, once its files and inventory are ready.
Use `blobs shop-server` and `blobs shop-server --verify` as shown in
[step 2](#2-copy-files-that-must-precede-rows) before selecting those outfit steps;
verify again afterward. These file commands do not transfer treasury ownership.

The existing imports have these coverage limits:

| Limit | Reason and affected use case |
| --- | --- |
| MANA-denominated credits are not a node balance | They remain spendable on-chain until expiry; importing them as a second balance would allow double spending. A holder can use the original credit on-chain, but does not see it added to the node's USD credit balance. |
| Apple refunds depend on the original credit rail | Only USD purchases support chargeback. Stop all upstream App Store writers before taking one immutable snapshot for the ledger, `iap_transaction` and `iap_account_token`. Reconcile IDs, wallets, amounts and refund decisions before setting `APPLE_BUNDLE_ID`. Follow the [Credits mapping](../tooling/migration/sources/credits-server/MAPPING.md#known-limitations). |
| Held USD proceeds are not yet an available balance | Credits with a future `available_at` are excluded. The Credits mapping requires waiting until they are available; do not treat them as copied spendable funds. |
| Unsettled payment intents block handover | The Credits guard refuses every `PENDING` and `EXPIRED` intent, as well as unresolved payment states listed in its mapping. It cannot accept release proof; affected records need a separately reviewed release mechanism. Expiry alone is not proof that money is settled. |
| Transaction relay history is not imported | No source manifest imports old relay records. Preserving API history requires a verified mapping into the target's transaction identities, chains and contracts; copying on-chain receipts alone does not supply that history. |

These limits need resolution or explicit acceptance before a live handover;
a completed checkpoint does not resolve them.

## Queues: preserve results, not messages

Do not migrate SNS topics, SQS queues, dead-letter queues or old queue offsets.
Copy their saved results: content files, inbox notices, read/unread state, badge
progress and generated files. Before replacing production, let old consumers
finish or reconcile the outcomes against frozen source data. Replaying the
backlog can duplicate email, payments and rewards.

Before the [referral handover](../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state),
set `SOCIAL_WRITES_ENABLED=false` on the target and verify that `/writes` reports
Social closed on every API replica. Check which handlers share the legacy
login queue. The same consumer may also
process photos, event endings and community stream endings. Stop new login
deliveries and account for delayed and in-flight messages. One empty sample
cannot prove the writer has stopped. Include reads that update viewed counts
in the freeze. If both sides accepted writes, reconcile referrers, grant status,
grant times and pending rewards by invitee. Run all four Social referral steps
against the frozen source and check each checkpoint as described in the
[referral mapping](../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state).
After merging eligible Redis dates,
repeat the union and require zero changes. Verify that no reward requests were
created and that existing delivery state is intact.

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
python3 tooling/migration/migrate.py run events --since last --dry-run
```

Compare `status` with every selected source's `source.toml`, including steps
with no checkpoint at all. A successful `--step` run covers only its selection.
Keep status output private because cursors may contain source identifiers.
Record the last committed batch and any changed inputs before retrying.
A plain run resumes interrupted batches; completed runs re-read an overlap.

For an approved repair on a live target, rehearse the exact changed keys on
a fresh snapshot and prepare a rollback. Pause affected writers and recheck
for intervening edits before applying the repair. Verify the changed keys and write settings on each replica and the
gateway after reopening. Keep partial repairs separate from full checkpoints.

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
   and the paired restore rehearsal below. No migration performance is implied by this guide.
6. For live activation, the writer freeze, final reconciliation, provider transfer
   and controlled enabling of target jobs/writes. Verify no duplicate notices or
   payments. If activation fails, keep writers closed and restore the matched
   target DB/storage backup; reopening the source after target writes requires a
   reconciliation plan, not simply switching traffic back.

### Restore the database and files together before enabling writers

In an isolated rehearsal, choose and record a PostgreSQL recovery timestamp and
measure the maximum filesystem-to-object-store export lag. A file accepted by
S3 Files may not yet have been exported. Verify that recoverable file versions
extend through at least the database recovery timestamp **plus that lag**, and
that object-version retention covers the full database point-in-time recovery
window. Record the export backlog/failures, version-retention settings, backup
identifiers and how required credentials and keys will be restored, without
putting their values in the report.

Restore the database and matching files, including a referenced CID and a badge
overwritten at the same URL. For the badge, select the version belonging to the
chosen database recovery time, rather than the newest version. Fetch both from
the restored target with `READ_THROUGH_ENABLED=false` and sync downloads paused,
account for HTTP caches, and compare their bytes with the expected checksums at
that time. Record restore
duration and missing references. Keep writers closed if export coverage,
retention or either byte check fails. Follow the
[paired recovery procedure](adr/2026-11-24-node-volume-layout.md#rollout-and-recovery).

### Verify cleanup separately for each file tree

Rows referencing verified files are necessary but do not establish safe cleanup.
On an isolated rehearsal target using its own database and matching storage
configuration, the existing non-deleting collector preview is:

```sh
catalyst storage gc
```

It defaults to a dry run; do not add `--delete` or
`--allow-empty-reference-set`. Its report aggregates both CID trees, so a
successful preview alone cannot prove per-tree correctness. Record each
fixture's physical copy and expected outcome separately; if the deployed
collector cannot distinguish the copies, the cleanup gate has failed.

Before enabling deletion, run a dry run for each affected CID tree with a known
referenced file, an aged orphan, and one CID present in both public content and
private `item-files` but referenced in only one. Record which **copy** would be
kept or deleted: keep the referenced copy and collect only eligible unreferenced
copies, independently in each tree. Verify the actual mount, every reference
source and the pins that protect active reads or unfinished work. A missing or
unverifiable mount, reference source or pin set must prevent deletion there.

The current collector checks content and `item-files` against the same CID set;
it cannot establish those independent lifetimes. Keep scheduled GC, manual GC
and immediate reclaim disabled for affected trees until the deployed collector
passes these checks. Recheck references and pins under the writer/collector lock
when deletion runs. Use the
[collection rules](adr/2026-11-24-node-volume-layout.md#garbage-collection-and-active-use)
and [isolated acceptance cases](adr/2026-11-24-node-volume-layout.md#acceptance),
including the destructive rehearsal, before enabling cleanup on migrated data.

Retain migration checkpoints and inventories through final acceptance and the recovery window;
the importer README describes their eventual removal.

### Repeat runs: deltas and full reads

**Resume** means finish an interrupted copy. **Delta** means fetch records added
or changed after an earlier completed copy. The SQL engine supports both, but
date filtering exists only on steps that declare a timestamp column (a
`watermark`) in their `source.toml`. One service can mix delta and full-read
steps. The following table lists every timestamp-filtered step; **every other
step in that source reads its whole extract again after completion**.

| Source passed to `migrate.py run` | Steps supporting `--since` | Full reads and special handling |
| --- | --- | --- |
| `badges` | `user_progress` | Catalogue and visit rules read in full. Open visits are not imported. |
| `builder-server` | `collection`, `item`, `item_content`, `virtual_third_party`, `collection_event` | The five steps share a catch-up window. Both curation steps and slot cheques read in full. Keep creator writes closed. Follow the [Builder re-run procedure](../tooling/migration/sources/builder-server/MAPPING.md#re-runs) for the final pass. A restart alone leaves deleted rows and can miss URN swaps. |
| `camera-reel-service` | None | All image rows read again; use consistent offline DB/file exports. This is not a live incremental photo mirror. |
| `comms-gatekeeper` | `player_connection` | Other steps read in full; admin and scene-ban sets reconcile imported rows. |
| `credits-server` | None | All steps read in full, under financial guards. Repeat for held USD earnings once available. |
| `events` | `event` | Schedules, Going responses, settings and subscriptions read in full; the attendance reconciliation step handles imported responses absent from the source. |
| `marketplace-favorites-server` | `lists`, `picks` | Picks use creation time, not an edit timestamp. Explicit handover source; excluded from `run all`. |
| `marketplace-server` | `trades`, `coupons`, `coupon_state` | Trades/coupons use creation time; coupon state uses its check time. Chain changes require the indexes too. Explicit handover source. |
| `notifications-workers` | `subscription`, `unconfirmed_email`, `opt_out`, `notification`, `broadcast_read`, `broadcast` | Email-confirmation and opt-out reconciliation steps always read whole sets. |
| `places` | `user_favorite`, `user_like` | Places, explicit Genesis retirements (`retired_place`), World-scene identities and roads read in full. Favorites use creation time. On a [target with local Worlds](#4-import-nonfinancial-sources-in-dependency-order), pass `--worlds-preserve-target-names` on every Places and Worlds run. Include Places in each Worlds run while Places has only scoped walks. |
| `referral-server` | `referral_progress`, `referral_progress_viewed` | Separate Redis login-day merge still required; this source runs after Social. |
| `shop-server` | `outfit_thumbnail`, `outfit`, `notify_request`, `treasury_ledger`, `treasury_pending_refill` | Treasury guard reads in full. Thumbnail/ledger timestamps are creation times. Explicit handover source; outfit-only selection avoids treasury. |
| `signatures-server` | `rentals` | Rental assets and periods read in full. |
| `social-service-ea` | `friendships`, `friendship_actions`, `blocks`, `user_mutes`, `communities`, `community_requests`, `community_places`, `community_posts`, `community_post_likes`, `referral_progress`, `referral_progress_viewed`, `referral_emails`, `referral_reward_images` | Settings, ranking metrics and bans read in full. Memberships and the block/mute/post reconciliation sets read whole sets. Several delta steps use action/creation time; they do not track every subsequent edit. |
| `world-storage-service` | `world_storage`, `player_storage`, `env_variable` | Each has a whole-set reconciliation step for imported removals. |
| `worlds-content-server` | `world`, `world_scene`, `world_scene_place`, `quota_block` | Permissions reconcile as a whole set. Re-run file copying before the rows; pass the blocked-name export again. On a [target with local Worlds](#4-import-nonfinancial-sources-in-dependency-order), pass `--worlds-preserve-target-names` on every Places and Worlds run. Include Places in each Worlds run while Places has only scoped walks. |

Before replaying Worlds, compare source and target entrances. For loaders with
[spawn tracking](https://github.com/decentraland/dcl-one/blob/4478a4793eeffb309bb8cdf95d2a38bf7cd6f672/tooling/migration/sources/worlds-content-server/MAPPING.md),
check for a `dcl_migration.world_spawn_loaded` row with the same name and
creation time. Without a baseline, the first applicable replay can overwrite
a local entrance edit. A spawn-only edit does not advance `settings_version`.
To keep the entire World local, list it in the JSON file passed to
`--worlds-preserve-target-names`
on every Places or Worlds run. That excludes upstream settings, scenes and
grants. To take upstream changes, isolate the target before replay and save local
entrances, access settings, grants and revocations in protected storage. Check
the saved coordinates against the new footprint while writes are closed.
Reopen Worlds writes for operators only and reapply the edits and revocations
through the settings API. Verify the entrance, a revoked wallet's denial and an
invited wallet's access before general use. Compare wallet and
community allow-lists as sets and check the parcel scope of deployment and
streaming grants. Missing `show_in_places` and `single_player` values default
to true and false respectively.

For the initial approved SQL copy, run the source without a date. For later
passes, retain `dcl_migration.checkpoint` in the same target database:

```sh
python3 tooling/migration/migrate.py status
python3 tooling/migration/migrate.py run events --since last
# Deliberately re-read a known time range; only timestamped steps are filtered.
python3 tooling/migration/migrate.py run events --since 2026-12-01T00:00:00Z
```

A plain repeat `run` also catches up automatically. Interrupted steps resume
their committed batch cursor; completed timestamped steps re-read from the
earlier of the last walk's start and last timestamp, minus `--overlap` (default
`10m`). Set that overlap above the longest source transaction plus timestamp
clock lag. Finish an interrupted walk before changing its date, or deliberately
use `--restart`; restarting does not remove stale target rows. Whole-set steps
stage their entire extract in one transaction and restart that set after failure.

**Delta is not change replication.** A creation-time cursor cannot detect edits
to an older row, and ordinary steps do not propagate hard deletions. Only the
manifest's explicit `whole = true` reconciliation steps compare whole sets, with
ownership checks on what they may remove. Use the authoritative final snapshot
and deletion reconciliation described above before opening target writes. See
the [engine's exact resume rules](../tooling/migration/README.md#how-a-step-runs).

File-copy commands have no general `--since` date. Re-run them against the
matching source snapshot: their inventory avoids copying already recorded
objects where that copier supports it, and missing objects need the documented
retry option. Community-picture retries use a repeated command, not `--verify`.
`worlds-limits` re-reads its supplied configuration export. Mirrors of lists,
flags and deny lists refresh their configured documents; chain indexers keep
their own block positions. None uses the SQL importer's timestamp checkpoint.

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
| Saved outfits and Shop funds — [shop-server](../tooling/migration/sources/shop-server/MAPPING.md) | `SHOP_SERVER_DATABASE_URL` | Outfits, picture references, waitlist and treasury records. Copy outfit pictures first with `blobs shop-server` and check them with `--verify`; select only `outfit_thumbnail` and `outfit` to avoid treasury. **Full runs need the separate financial handover**; the source is excluded from `run all`. |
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
| Avatar profile pictures | Content sync downloads those a profile stores as files; `catalyst content repair-profile-snapshots` recovers missing active-profile renders. Pictures served by the separate `profile-images` service are not in content: copy them or let the [profile image worker](adr/2026-12-01-profile-image-worker.md) draw them again, then compare active profiles. |
| Asset bundles and registry | No importer. With `ASSET_BUNDLES_DIR` set, requesting an entity's manifest from the target's `/ab-cdn` stores its bundles. Compare every active entity with the source registry before stopping to read from it. |
| Bevy variants, distant views and satellite tiles | No importer, and `/ab-cdn` does not serve Bevy variants. Copy the converter's bucket. See [converted client files](#converted-client-files). |
| LAND/NFT ownership, sale catalogues and third-party wearable providers | Chain indexers and catalogue mirrors rebuild them. Offers, rentals and favorites use the database imports. See [step 6](#6-rebuild-chain-data-and-generated-caches). |
| Current MANA prices | The price feed fetches current quotes; this does not copy old quotes. |
| `dcl-lists`: `/pois` and `/banned-names` | The lists mirror downloads the values published by `dcl-lists.decentraland.org` and stores them in the target DB. |
| `feature-flags` | The configured mirror downloads production flag documents, including `feature-flags.decentraland.org/explorer.json`, into the target DB. |
| Explorer user blocks | The mirror downloads wallets from `config.decentraland.org/denylist.json`. This is separate from content-hash blocks. |
| Content blocks | Remote content-denylist feeds are fetched separately. The source content server's own denylist file uses `catalyst content import-denylist` in step 5. |
| Referral login days stored in Redis | The SQL import excludes these days. Use the [separate merge procedure](../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state) to keep accumulated reward progress. |

Profile pages and lookup APIs use the copied content and chain data; there is no
separate page database to import. Realm lists use configured peers.

DCL-One's `lists_local`, `feature_flags_local` and `denylist_users_local` tables
store admin changes made in that deployment. They are not evidence of missing
.org data. Only treat a production exception as missing if its source and the
values omitted by the copy have been identified.

#### Connection records already covered

Gatekeeper's `player_connection_info` is already imported into
`social.player_connections`: the newest observation per normalized wallet,
including saved IP/device values and dates. The load preserves newer target
observations and does not replace known values with nulls. Verify the selected
source records against the target with restricted operator access.

This is covered data, not a missing migration. No separate production store of
every login has been identified. The extract and load are linked in the
[Gatekeeper mapping](../tooling/migration/sources/comms-gatekeeper/MAPPING.md).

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
2. Configure the target's `BLOCKED_WORLD_NAMES` to include each source exact
   name, apply it to all replicas and export its effective value as another
   JSON array. Do not use the shared banned-name list as a substitute.
3. Pass the source file through `--worlds-blocked-names` and the target file
   through `--target-worlds-blocked-names` on both dry and real imports, as
   shown in [step 4](#4-import-nonfinancial-sources-in-dependency-order).
   The check accepts an empty source list and additional target blocks, but
   rejects a missing source export or any source name absent from the target.
4. Test a blocked name, its allowed sibling and a blocked name without a row
   on deployment, `/about` and room admission. Check `/permissions` for default
   access. Owners, stored grants and held scenes can still be visible, and
   content by CID follows its own denylist. Keep source restrictions until
   the target's effective configuration and behavior are verified; never pass
   a fabricated empty export to bypass the check. See the
   [Worlds mapping](../tooling/migration/sources/worlds-content-server/MAPPING.md#blocked-names-required-cutover-preflight).

#### Builder item files and Shop outfit pictures

**Use case and why:** a collection's item rows arrive, but its wearable files do
not; or a saved outfit arrives without its picture. Copying metadata alone leaves
an incomplete feature, even if the row counts match.

1. Use the [Builder](../tooling/migration/sources/builder-server/MAPPING.md)
   and [Shop](../tooling/migration/sources/shop-server/MAPPING.md) mappings to
   identify required files. Both built-in copiers are available; follow the
   copy and verification commands in [step 2](#2-copy-files-that-must-precede-rows).
   Builder reads the source bucket, local export or public file base into the
   private item-files tree; Shop reads picture bytes directly from its database
   into public content.
2. Copy exact bytes and record inventory before dependent rows. Keep automatic
   deletion of unreferenced files disabled through the cleanup acceptance gate.
3. Run `blobs builder-server --verify` after Builder rows are imported, and
   `blobs shop-server --verify` before and after outfit rows. Then perform the
   independent authorized/private and public URL read-back checks in step 2.
   Inventory alone does not prove file presence or integrity. Shop's full import
   still requires the financial handover; selecting only `outfit_thumbnail`
   and `outfit` avoids treasury.

#### Generated files and pending storage work

Check the deployed [storage configuration](../services/catalyst/docs/storage.md).
`ASSET_BUNDLES_DIR` and `IMPOSTERS_DIR` select durable storage for bundles and
realm-scoped publications. The gateway can serve mounted content directly.
Verify physical mount identity, scratch capacity and restore behavior separately.

Inventory required producer keys and realm names, transfer or seed those
objects, and compare target URLs and checksums with the source. Configuring
a mount does not promote existing bundle caches to durable publications. Test required
independent reads with target fallback/generation disabled. Do not infer an
additional historical archive or registry history from a missing SQL importer.

#### Converted client files

The converter publishes Unity bundles, Bevy variants and distant views to one
bucket, which can also hold the satellite tiles. Clients read it directly. No
importer covers it. If the target keeps reading the source's bucket, closing the
source account breaks the target.

1. Create a bucket and a public address in the target's account. Allow anonymous
   reads of objects only, never listing or writing. A missing file must answer 404,
   not 403: clients read 404 as "not converted". If the storage answers 403,
   translate it at the CDN. Browsers on other origins must be able to read it.
2. List the source bucket with sizes and checksums. A converter that publishes for
   several deployments can use one folder for each: compare them all, because a file
   converted for the source may be missing from the folder the target reads.
3. Copy inside the storage service, headers included (`Cache-Control`,
   `Content-Encoding`). Copy manifests after the files they name. Keep the target's
   file when both exist and the target's is newer.
4. List the target again and compare every key, size and checksum. A file uploaded in
   parts can change its storage checksum when copied: compare its bytes. The only
   accepted differences are the newer target files kept in step 3; list them. Read
   each active entity's Bevy manifest and check that every file it names exists.
5. Make the **target's** converter write to the new bucket. Leave the source's
   unchanged until the freeze. Copy again what was written to the old bucket in
   between. Then change every setting that names the old address together:
   `ABGEN_RESULT_CDN`, `ABGEN_UPSTREAM_AB_CDN` if it names the old bucket,
   `SATELLITE_MAPS_UPSTREAM_URL` and the Explorer's `PUBLIC_ABGEN_CDN`.
6. Move the clients that ignore `PUBLIC_ABGEN_CDN`: native clients, and `/play` on a
   subdomain of `decentraland.*`. They read `abgen-cdn.<base domain>`. Point that name
   at the new bucket's public address, not at the gateway, whose `/ab-cdn` refuses Bevy
   variants. If the target does not own that name, start native clients with
   `--abgen-cdn`. When the name still serves a live source, move it with the rest of
   the DNS, in the freeze.
7. Publish one scene and one item, and check that their files reach the new bucket. Do
   it on the rehearsal clone. On the target, only after its writes open.

An active entity without a Bevy manifest at the source is not a failed copy: the
Explorer loads the original files. Count those entities separately.

#### Requirements not established by the checked sources

The Social mapping explicitly excludes chat because its source database has no
chat-message tables. That establishes the SQL import's scope; it does not locate
a production conversation archive, prove one is missing, or provide an encryption
key transfer procedure.

No production source was established here for onboarding history, historical
price quotes, additional admin history or a
separate campaign-stock archive. These are not confirmed migration gaps and
must not become required implementation work on that basis. The Credits mapping
does explicitly omit past seasonal tables and the separate proceeds bookkeeping.
Held USD earnings are imported on a later pass once available. Review the
[accepted credits boundaries](adr/2026-12-05-credits-boundaries-at-cutover.md)
rather than assuming another campaign store.

Credits and transaction relay limits remain in the
[separate production handovers](#7-handle-explicit-handovers-separately).

</details>

### External service boundaries

These configured integrations are outside the PostgreSQL imports. Their presence
in code establishes a dependency, not the contents, retention or accessibility of
a production provider's store:

| Checked integration | What is established | Separate operational check |
| --- | --- | --- |
| [Scene insights](../services/catalyst/scene-insights/README.md#configuration) | Reads telemetry from configured ClickHouse using a read-only account. | If earlier charts are required, verify the actual store, retained dates and authorized queries; retain access or arrange its transfer. |
| [Social analytics](../services/catalyst/social/src/analytics.rs) | Sends events to the configured analytics HTTP endpoint. | Identify the actual provider and retained data before claiming any historical copy is needed. Isolate development measurements. |
| [Builder forum](../services/catalyst/builder/src/curation/forum.rs) | Uses Discourse; the SQL mapping retains supported forum links, not topic/reply bodies. | Use the source's actual `FORUM_URL` for import. Verify an existing topic remains accessible; transferring Discourse is separate if that service is replaced. |
| [Builder terms](../services/catalyst/builder/src/terms.rs) and [newsletter](../services/catalyst/builder/src/newsletter.rs) | Forward to configured warehouse/newsletter services; the source Builder mapping says it stores neither acceptances nor subscriptions locally. | Retain provider access or verify a separate transfer if replacing the provider. Keep test forwarding disabled. |

No production provider database was queried for this guide. It does not assert
that provider history is missing. Likewise, content peers can supply only the
records/files they still retain; required content coverage must be compared with
the actual source during the copy. Do not import `content.*` through SQL.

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
| `catalyst bvimposters seed` | Import archives from an `impost --zip-output` directory. Optional when the node receives these archives another way. |
| `catalyst shop notice-rewind` | Set where Shop resumes reading chain changes for notifications, using the stopped events-notifier's final SQL positions, after notification import and index catch-up, before enabling producers; follow [Shop notices](../services/catalyst/docs/shop-notices.md#cutover-from-events-notifier). |
| Content sync, catalogue mirrors and chain indexers | Rebuild peer/chain-derived data; not PostgreSQL service imports. Configure and verify these separately. |

Desktop Creator Hub migrations, asset-pack migration utilities and SDK conversion
tools transform local creator projects or assets; they do not populate backend
production databases. The `pulse-rust-migration` document concerns runtime
compatibility, not a production-data import.

</details>

## Before opening dcl.dev to the community

This is the launch checklist, checked against the available code and source
mappings on **2026-12-07**. It separates missing transfer tools, missing runtime
features and small interruptions. An imported record count is not a launch
approval. Resolve each applicable item, or explicitly withhold its affected
feature from the public offering until it is ready.

**Scope of the check:** the service catalogue was used to locate dependencies;
Unity Explorer's configured endpoints and their callers were checked at
[`ad6304ea4f31`](https://github.com/decentraland/unity-explorer/tree/ad6304ea4f315c5eeddcaf530388186aebc62cbe).
The source mappings cover 16 databases. A repository's presence in a catalogue,
or an endpoint in current source, does not establish which version is deployed
or which optional feature is enabled. Match this list with the actual launch
client, enabled flags and running services before declaring coverage complete.
No live production inventory or dcl.dev acceptance run is established here.

### 1. Saved data worth preserving whose transfer is incomplete

These items have an identified source or explicit mapping boundary. They are
not speculative histories inferred from empty target tables.

| Data / affected feature | What is missing in this checkout | Required action and completion check |
| --- | --- | --- |
| Builder wearable/emote item files and videos | `blobs builder-server` copies files; a completed deployment transfer remains to be verified. | Follow step 2: copy into the private item-files tree before rows, run `blobs builder-server --verify` afterward, and compare authorized target reads with source bytes. Do not infer file presence from inventory alone. |
| Shop saved-outfit pictures | `blobs shop-server` copies source database bytes; a completed deployment transfer remains to be verified. | Copy and run `blobs shop-server --verify` before importing outfits, then verify again and check target picture URLs. An outfit-only import selects `outfit_thumbnail` and `outfit`; it does not need treasury handover. |
| Accumulated referral login days in Redis | The SQL importer skips login days. Follow the [separate Redis merge procedure](../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state). | Before replacing the source, drain its login consumer, freeze writers, import final progress, check each Redis value type and merge the days. Compare days for unfinished eligible referrals before enabling target rewards. Skipping this loses accumulated reward progress. Future login coverage also requires the client integration check in section 2. |
| Generated bundles and distant-view pictures | Durable publication and gateway reads are supported. Their configuration alone cannot establish transfer completeness. | Inventory and transfer required objects, check target bytes with fallback and generation disabled, then test recovery with the publication ledger. |
| Historical Camera URLs and files outside canonical photo rows | The [Camera importer](../tooling/migration/sources/camera-reel-service/MAPPING.md) covers canonical rows and exact original/thumbnail bytes. It cannot represent arbitrary orphan filenames or guarantee old-origin links. | Inventory actual noncanonical/orphan objects and old links. Preserve required origins/routing or provide a verified transfer path for the identified objects. Check MIME, privacy, original bytes and representative old URLs; an empty exception inventory closes this item without new tooling. |
| Historical transaction-relay records | Transaction history exists in the source service, but no relay-history importer is among the 16 manifests. | If old transaction lookup is required, reconcile the source records and design/verify their target identity, chain and contract mapping before implementing an importer. Otherwise retain an accessible history service and document that boundary. Existing on-chain transaction receipts and live relay support do not establish an imported API history. |

Provider-held records are a separate boundary, not automatically a missing
importer. [External service boundaries](#external-service-boundaries) covers
Discourse topics, newsletter/terms providers, analytics and ClickHouse charts.
Retain authorized access or arrange a verified transfer when replacing that
provider. Do not commission a second copy tool merely because provider data is
outside PostgreSQL.

**Already covered:** latest saved Gatekeeper connection records, community
memberships/posts, saved Going responses, earned badges and saved progress have
existing imports. Profiles and published content have existing sync. The checked
Social database has no community message archive. Unity Explorer keeps chat
history on the user's device; these server imports do not move it to a different
client. That is a client-history continuity question, not a missing Social SQL
table or a reason to wipe the user's existing files.

### 2. Features and dependencies that a data import will not complete

The following are concrete implementation or client-routing limits. They are
not fixed by copying more rows. Applicability to the public launch depends on
the client/features actually offered.

| Feature | Checked limitation / user impact | Required action before offering it |
| --- | --- | --- |
| Exact-name World blocking | The target supports `BLOCKED_WORLD_NAMES`; imports require coverage of every source exact-name block. The shared name denylist has different matching rules. | Apply the target setting, export source and target effective lists, and pass both exports on dry and real World imports. Verify deployment, `/about` and room admission, including blocked names without DB rows and allowed sibling names. Never substitute an empty export to bypass coverage. See the [Worlds mapping](../tooling/migration/sources/worlds-content-server/MAPPING.md#blocked-names-required-cutover-preflight). |
| Apple in-app purchases and subsequent refunds | Imported USD purchases support refund handling. MANA purchases cannot be clawed back. | Follow the [App Store handover](../tooling/migration/sources/credits-server/MAPPING.md#known-limitations), reconcile historical refunds and verify the notification route before activation. |
| Seasonal credits program | No season runs here. The version 1 routes answer [an inactive program](../DATABASE.md#inactive-credits-program-workload), and `/shop-api/v2/credit-program/seasons` is explicitly pending and answers `503`. | Do not offer the program. Check which version the launch clients call, and that they accept its answer. |
| Unity Explorer's in-app bug/support ticket submission | The checked client calls `intercom-proxy.<domain>/intercom/tickets`. No matching ticket handler or gateway route was found in DCL-One. The Sites Intercom widget is a different integration. | Retain an explicitly configured working proxy or implement the signed ticket contract and origin checks. Submit a test report and verify receipt before advertising this client feature. Source use is confirmed; production enablement and the launch proxy remain to be verified. |
| Creator pages still calling .org services | The [production dependency inventory](development.md#production-apis-in-use) records creator Builder, marketplace, content, preview, social and campaign calls outside the node. Copying their data does not redirect those calls. | Configure each offered flow against the intended target and verify requests, reads and writes. A successful preview that still reads .org does not prove dcl.dev has the data; a creator save must not silently alter .org. Retain only explicitly intended external dependencies. |
| Invite-a-friend login progress and rewards for Unity/mobile clients | Unchanged Unity, mobile and other clients do not call the native signed login endpoint. The [native social events decision](adr/2026-11-04-native-social-events.md) records the producer gap; its [comms-handshake amendment](adr/2026-11-23-referral-logins-from-comms-handshake.md) credits completed `/ws` challenge handshakes. Worlds-only sessions and mobile sessions with Archipelago disabled still do not advance referral login days, grants or rewards unless they send native signed logins. Importing past progress and Redis day sets does not supply future login observations. | Integrate native signed login reporting for uncovered client/session paths, or withhold referral rewards for those paths until coverage is verified. For handshake coverage, verify the launch realm uses `/ws`, the primary has `SOCIAL_WRITES_ENABLED` on, and qualifying logins advance days and rewards end to end. Keep the final Redis day-set merge in section 1 as separate required data work. |
| Social compatibility at unusual request/configuration boundaries | The [compatibility inventory](../services/catalyst/tests/fixtures/conformance/social/parity.json) records seven `known_gap` entries: three referral-progress operations (`GET`, `PATCH`, `POST /v1/referral-progress`, with the client-producer limits above), the public `/metrics` scrape moved to the private process listener, and three cross-cutting differences (HTTP body-reading/rejection timing, unsupported zero/nonfinite WebSocket buffering configurations, and an early-startup subscription `503` where the old listener was not yet open). | Check login coverage as above, configure monitoring against the private metrics listener, and check the actual deployment configuration and launch client retry behavior. Resolve or explicitly accept the applicable differences; these are not proof that friends or communities as a whole are missing. The inventory's other `unverified` entries, including multi-replica recovery and live providers, still need deployment evidence. |

The endpoint check also found existing implementations for the following
service groups. **These are verification work, not newly discovered missing
services.** Confirm them end to end against the deployment before claiming the
corresponding features work:

| Service group used by clients | Existing DCL-One path / implementation | Launch check |
| --- | --- | --- |
| Profiles, content, registry, realm selection, Worlds | Content sync, Explore Registry/realms, Worlds routes | Required scenes/profiles/files load from the intended target; chain and access checks are ready. |
| Places, map, What's On, lists, flags, blocks | Explore routes and configured mirrors | Target discovery works with imported data; moderators/configuration are present and intended external feeds are identified. |
| Friends, communities, membership, chat relay, voice | Social HTTP/RPC, `catalyst-message-router`, gatekeeper, Pulse/Archipelago and LiveKit | Start separate target sessions; test two members exchanging messages, membership rejection and a fresh call. The relay must be deployed, not merely built. |
| Photos | Camera Reel | [Check gallery access and shared links](../tooling/migration/sources/camera-reel-service/MAPPING.md#verify-gallery-access-and-shared-links) for both listed and unlisted photos. Verify original and thumbnail bytes, MIME and historical routes. |
| Badges, notifications | Social badges and notification persistence/delivery | Achievements and inbox work. New test notices arrive once. Imported inbox history must not be emailed again. |
| Shop, rentals, favorites, credits, relay, chain RPC | Shop, chain indexes and RPC routes | Test the supported purchase/listing/rental flows on the intended chain; honor financial handover boundaries. |
| Image conversion, profile images, translation | Social media and profile-image routes | Verify representative image requests and translation with the configured provider. |
| Sign-in and wallet approvals | Sites authentication and Explore auth requests | Fresh sign-in, signed approvals, callback origins and provider access work on dcl.dev. Copying a profile is not an authentication test. |
| Wearable creation/review, scene authoring | Builder and the desktop Creator Hub/scene CLI | Verify supported creation/deployment flows. The web scene editor and old server-side scene-project catalogue are outside the accepted [desktop-only scope](adr/2026-11-19-creator-hub-desktop-only.md), not omitted backend migration work. |

External notification subscribers remain an explicit unknown in the
[Social compatibility inventory](../services/catalyst/tests/fixtures/conformance/social/parity.json).
Before retiring a producer, identify its actual consumers and verify the
replacement saves/delivers each required result. Do not migrate SNS/SQS itself,
and do not infer that local inbox tests cover every external consumer.

### 3. Small, recoverable temporary losses

For these cases, tell users how to retry rather than building a historical-data
importer. Populating dcl.dev does not itself terminate sessions still on .org.

| Temporary state not carried across | User impact | Recovery / check |
| --- | --- | --- |
| Pending sign-in, device pairing and unsubmitted wallet approval requests | A request begun on the old site cannot continue as a target request. | Start it again on dcl.dev; verify the new sign-in/pairing flow. Already submitted transactions require reconciliation before retrying. |
| Online markers, open sockets and live headcounts | Users reconnect and online counts rebuild. | Reconnect on the target and check the displayed presence. |
| Incomplete multipart World uploads | An unfinished upload is not a published scene and is not imported. | Upload again through the target and verify the completed deployment. |
| Process locks and transient worker ownership | Target workers take fresh ownership. | Start the target's jobs after applicable handover checks; never copy leases or replay queues as a shortcut. |

**Do not classify these as minor disposable data:** earned progress, referral
login days, pending membership requests, email-confirmation links, stream cleanup
intents, paid operations or unsettled rewards. Their saved records or outcomes
must be preserved/reconciled. Open badge visit timers can lose unfinished
qualification; live voice/streaming sessions and in-memory Cast slides need a
scheduled restart. Explain those interruptions using the
[session procedures](#temporary-requests-and-live-session-data).

### Other conditions before public activation

- **Choose the data exposure deliberately.** A public development deployment
  follows the [public-copy exclusions](#public-development-copy-exclusions).
  Full production imports include private records/secrets; do not turn a
  restricted full-copy rehearsal into a public site by opening its network.
- **Close financial obligations separately.** Held USD earnings require later
  import passes until available; all `PENDING`/`EXPIRED` intents block Credits
  handover. Uncredited seller proceeds and treasury-held funds require the
  reconciliation described in the [credits decision](adr/2026-12-05-credits-boundaries-at-cutover.md),
  which records that the reconciliation has no implementation or named owner.
  These are not minor session losses and do not require moving payment control
  just to offer a development site.
- **State accepted exclusions accurately.** Past seasons/goals and unfinished
  past-season progress are deliberately not imported under that same decision;
  no seasonal runtime exists here. Old signed MANA credits stay spendable on chain
  until expiry and must not become a second node balance. Published content is
  separate from retired web scene-project records.
- **Prove the final copy and intended independence.** Reconcile hard deletions,
  lifted quota blocks and final permissions; date deltas alone are insufficient.
  Check required files with old-store fallback disabled where independence is
  promised, preserve a matched DB/storage backup and rehearse restore. Use the
  [activation evidence list](#resume-final-verification-and-activation).
- **Record remaining unknowns before release.** Match the actual deployed
  service/client versions and feature flags to the checked scope above. Record
  each applicable gap, its responsible team, resolution or accepted exclusion,
  and verification result. Source inspection alone does not certify the public
  deployment or all integrations as ready.
