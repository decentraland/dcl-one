# ADR: Shared files, pod-local work and retained node state

- Status: Proposed
- Date: 2026-11-24
- Revised: 2026-12-08

## Context

The Catalyst API image sets `STORAGE_ROOT_FOLDER=/data/content`, together with
`HOME=/data` and a working directory of `/data`. In the Kubernetes deployment,
`/data` is a generic ephemeral gp3 volume that is deleted with its pod. Two
nested mounts, `/data/content/contents` and `/data/content/item-files`, use
separate access points on Amazon S3 Files. A pod replacement preserves files
under those two mounts and discards everything else under `/data`, including
upload spools, the asset-bundle cache and the imposter store. The API runs one
replica with the `Recreate` strategy, so the old pod and its volume are gone
before the new pod starts. Pulse runs in the comms pod and keeps its replay
journal at `/tmp/pulse-replay.tsv` on an `emptyDir`.
[API image](../../infra/containers/images.nix) · [Deployment and mount layout](https://github.com/decentraland/dcl-one-infra/blob/118d8a9b61e2a0c829d1479ff3f89dc9fbae7030/README.md#L790-L800) (§ Blob store pilot)

Upload spools belong on pod-local scratch. Asset bundles and imposter
archives belong on shared mounts: every replica serves the same file for a
key, so one copy serves the fleet, and converted assets stay usable when
conversion moves into the node. Pods read those mounts through a read-only handle and add files
only through a publish path. The current keyed file caches assume one process
per root and keep that limit wherever a pod-local cache remains.

This record does not enable more than one API replica. The two-pod checks in
Acceptance run in a separate environment.

Profile pictures are drawn by the separate `catalyst profile-images` worker
([ADR](2026-12-01-profile-image-worker.md)), which runs as its own deployment
and scales by its job backlog, outside the API's single replica. It opens the
blob store from the same `STORAGE_*` settings as `serve`, so its pictures land
in the content tree `serve` reads. Its render work stays in its own container.
This record does not confine the worker's renderer; that is a follow-up.

## Decision

The node uses two top-level path prefixes. Choose the prefix by who needs
access to the same files.

| Top-level prefix | Who uses it | Storage |
| --- | --- | --- |
| `/shared` | Every replica needs the same files. Each domain authorizes its readers. | Each child namespace has a durable shared mount. Backup and restore cover the namespaces the table marks as authoritative. |
| `/local` | One pod or process owns the files at a time. | The child directory determines whether the files can be discarded or must follow the owner to a replacement pod. |

Under `/local`, choose the directory by how long its contents must live.

| Local directory | Placement | Lifetime |
| --- | --- | --- |
| `/local/scratch` | Pod-local EBS | Protect work in progress. Reclaim abandoned files after the request or job's recovery window. |
| `/local/cache` | Same EBS volume and capacity budget as scratch | Create only when a workload needs disposable copies. Each pod may evict completed entries. |
| `/local/state` | A separate retained volume bound to the logical owner | Survives replacement of its single writer. Pulse mounts its replay journal here and follows its own recovery protocol. |

Name each namespace for its data. The storage crate declares its owner,
key format, readers, writers, required filesystem operations, cleanup policy
and backing store. Callers receive a handle for the namespace.

### Where the bytes go

Use `/shared/content` for immutable bytes that Catalyst may deliver by
content identifier (CID) under its content-serving and moderation rules.
Changing the bytes gives them a new CID. For a new writer, check how a reader
finds the file, who may read it, and what must survive a pod replacement.

| Data | Current path or setting | Proposed container path | Why it belongs there |
| --- | --- | --- | --- |
| Catalyst entities and files, world scene assets, published snapshots and content-route media. Authoritative. | `<STORAGE_ROOT_FOLDER>/contents/<shard>/<cid>` | `/shared/content/<shard>/<cid>` | Entities refer to assets by CID. A world scene and a Catalyst deployment can share the same texture and its lifetime follows the references to that CID. |
| Builder wearable and emote assets, draft and published, including accepted item videos. Authoritative. | `<STORAGE_ROOT_FOLDER>/item-files/<shard>/<cid>` | `/shared/item-files/<shard>/<cid>` | The Builder decides every read: a draft's files are readable by its signers and managers, and the files of a published or curated item by anyone, through `/v1/storage/contents/{hash}`. The content routes and gateway alias never read this tree. |
| Badge images and models. Authoritative. | `BADGES_ASSETS_DIR/<catalog-path>` when configured | `/shared/badge-art/<catalog-path>` | The catalog names a stable path. An admin can replace the image at that path and every replica must serve the replacement at the same URL. |
| Player-report attachments. Authoritative. | Common content store, referenced by the evidence row | `/shared/report-evidence/<shard>/<cid>`, with moderator-authorized reads | A moderator reads an attachment through its report. Keeping evidence in a separate tree preserves that access decision even when a caller knows the CID. |
| Asset bundles, their manifests and LOD outputs | `<AB_CDN_CACHE_DIR>/store/<upstream key>`, a per-pod read-through cache (code default `/var/lib/catalyst/ab-cdn`, image `/data/ab-cdn`) | `ASSET_BUNDLES_DIR=/shared/asset-bundles`, keyed `<producer key>`; `AB_CDN_CACHE_DIR` is unset | Every replica serves the same bytes for a key. Keeping the producer's keys lets conversion move into the node without migrating the files. |
| Completed imposter archives | `<BVIMPOSTERS_STORE_ROOT>/store/<level>/<x>,<y>.<crc>.zip` (code default `/var/lib/catalyst/bvimposters`, image `/data/imposters`) | `IMPOSTERS_DIR=/shared/imposters`, keyed `realms/<realm>/<level>/<x>,<y>.<crc>.zip` by canonical realm name, such as `realms/main/…`; `BVIMPOSTERS_STORE_ROOT` is unset | Every replica serves the same archive for a tile of a realm. Realms can hold different tiles at the same coordinates, and the CRC changes when the tile's scenes change. |
| Imposter archives set aside by the operator | `<BVIMPOSTERS_STORE_ROOT>/quarantined/` | `/shared/imposters/.quarantined/<key>.<sha256>`, with the quarantine recorded on the key's publication row | Setting an archive aside is a rename within one filesystem, under the same row lock that publishers take. |
| Imposter bake queue and bake failures | `bake/wanted` and `bake/inflight` markers and `quarantine.json` under `BVIMPOSTERS_STORE_ROOT` | PostgreSQL | A miss on any replica must reach the baker, and a tile that keeps failing must stay refused after the baker moves. |
| Incoming entity, world scene and item video uploads | `<STORAGE_ROOT_FOLDER>/tmp/{content-uploads,worlds-uploads,item-videos}`; only `content-uploads` honours `UPLOAD_SPOOL_FOLDER` | `/local/scratch/entity-uploads`, `/local/scratch/world-scene-uploads`, `/local/scratch/item-video-uploads` | A request owns only its incomplete parts. An accepted resumable batch is already in `/shared/content` with its pending receipt before it is acknowledged. |
| Peer snapshot download in progress | `peer-snapshot.<token>.<seq>.tmp` in the CID's content shard | `/local/scratch/peer-snapshots` | The sync worker verifies and processes this input locally. A failed download can restart from the peer. |
| Avatar render work, including the renderer's log and its XDG data, cache and config | In the profile-images worker's container: `PROFILE_IMAGES_RENDER_WORKDIR`, defaulting to `.render-tmp` under `PROFILE_IMAGES_CACHE_DIR` (image `/tmp/profile-images`) | Unchanged: the worker's own container | `serve` runs no renderer and never reads this work. Only the finished pictures, stored in the content tree, outlive a render. |
| Imposter render work: the staged ZIPs, log and engine XDG directories of one bake | `<BVIMPOSTERS_STORE_ROOT>/tmp/bake-<uuid>` | `IMPOSTER_BAKES_DIR=/local/scratch/imposter-bakes`, one `<uuid>` directory per bake | The baker owns the in-flight render. It publishes a completed archive to `/shared/imposters`. |
| Pulse handshake replay journal, lock and compaction files | `PULSE_REPLAY_STATE_PATH`: code default `data/pulse-replay.tsv` relative to the working directory, set to `/tmp/pulse-replay.tsv` in Kubernetes | `/local/state/pulse-replay/journal.tsv` and its siblings on the retained claim `comms-pulse-state` | Pulse refuses handshakes signed before it started. The journal covers handshakes signed after a restart within the clock-skew window, which only the previous journal remembers. |

World permissions, player storage, catalog records and upload receipts stay in
PostgreSQL. Preserve domain-specific read policies for derived media, including
moderation on content delivery. Determine the intended delivery scope of each
MLS payload with its owner before assigning it to a restricted tree.

### Write and read contracts

- **Content-addressed files.** Hash and validate incoming bytes and compare any
  supplied CID. Preserve the four-hex shard, the first two bytes of the SHA-1
  of the CID string. Spool request parts locally. S3 Files refuses hard links,
  so publishing a file from EBS copies it to a unique staging name in the
  destination shard, syncs it, then renames it into place within that
  filesystem. A CID names its bytes, so concurrent writers of one CID place
  the same bytes. An ordinary publish keeps an existing file of the same length and refreshes its modification
  time, and fails rather than replace it when the refresh fails; it does not re-verify the
  existing bytes. A new file is placed by `link(2)` where the filesystem has links, so a copy
  another writer placed first is kept, and otherwise by a rename right after a second probe.
  Only a file of another length is replaced. A corrupt-file repair
  verifies the replacement and coordinates with the collector. The
  remote-deploy eviction of a corrupt entity file, which renames it aside and
  unlinks it today, moves to the storage handle.
  [Blob writer](../../services/catalyst/storage/src/content.rs)
- **References and collection.** A writer that commits a reference to bytes it
  did not just store holds the shared PostgreSQL advisory lock while it checks
  the bytes and commits. A resumable batch instead writes its pending receipts
  before its bytes and takes no store lock; the collector reads those receipts.
  On a shared tree, the existence check opens the file: an NFS client can
  answer a `stat` from its attribute cache after another pod deleted the file,
  while an open revalidates with the server. The collector rechecks age and
  reachability under the exclusive lock, including pending rows, embedded
  content lists and configured scene pins. Resolve references by namespace and
  CID so each copy has its own lifetime. Publish between namespaces through the
  destination writer, including its validation and limits. Restricted routes
  authorize the owning record before revealing bytes or existence. The
  optional gateway alias reads the content tree through a `readOnly` volume
  mount; the node's IAM role can write, so the mount flag is the only
  restriction. It serves only after the application's delivery decision. The
  `<shard>/<cid>` shape it reads is a contract shared with the import tooling
  and changes only together with both.
  [Collector](../../services/catalyst/storage/src/gc.rs) ·
  [Partial deployments](../../services/catalyst/content/src/partial_deployments.rs)
- **Asset bundles.** Give `/shared/asset-bundles` a durable mount and resolve
  validated keys directly beneath it. The producer's version is the first
  directory of a bundle key: scene bundles at `<version>/assets/<bundleName>`
  under the scene lane, wearable and emote bundles at
  `<version>/<entityId>/<bundleName>` under their own lane, and selected scene
  sources at `<version>/<entityId>/<file>`. A version bump publishes under a new
  directory, and older versions stay valid for clients until their entities
  are converted again. Keys outside a version directory are the producer's:
  `manifest/<entityId>_<platform>.json`, `LOD/…`, `bevy/…` and
  `SatelliteMaps/…`. Keep each route's allowed key families explicit: the
  current route accepts `v<n>/…` (with an optional `assets/` segment), `LOD/…`
  and `manifest/…`, and other families require reader support first.
  - Most keys are immutable: the bytes behind a key never change. The producer
    rewrites a few keys in place and marks them `no-cache`:
    `manifest/…`, `bevy/manifest/…`, `LOD/lod-reuse/…` and
    `SatelliteMaps/rebuild/…`. A manifest is also where a failed conversion
    is recorded. The node keeps the producer's `Cache-Control` for every key,
    never serves a rewritten key as `immutable`, and revalidates a rewritten
    key against its source before serving a stored copy older than a short
    lifetime. Rewritten keys are ordered through the publication ledger
    below, so only a newer copy replaces the old one.
  - Today the read-through cache serves every key as immutable for a year and
    keeps the first copy it fetched, so a stale or failed manifest would never
    be refreshed on a mount that pods do not evict.
  [Lambda key layout](https://github.com/decentraland/abgen/blob/2ffe9780367b51922de428f7395ca4d38950e960/lambda/README.md#cdn-key-layout-mirrors-prod-exactly) ·
  [Bundle writer](https://github.com/decentraland/abgen/blob/2ffe9780367b51922de428f7395ca4d38950e960/crate/src/live.rs#L1133-L1166) ·
  [Node route](../../services/catalyst/explore/src/api/ab_cdn.rs)
- **Imposters.** Give `/shared/imposters` its own durable mount, keyed
  `realms/<realm>/<level>/<x>,<y>.<crc>.zip` by canonical realm name. One
  logical realm can be named several ways: the public URL the Explorer
  requests, the address the renderer loads (`BVIMPOSTERS_IMPOST_SERVER`), the
  upstream's realm (`BVIMPOSTERS_UPSTREAM_REALM`) and a seed argument. A
  configured alias table maps each of those names to one canonical name, for
  example `main`, which is the storage key, the bake queue key, the bake
  failure key and the quarantine key. The existing Explorer URLs keep
  working: a request names its realm as today and is resolved through the
  table. A realm the table does not know answers 404 and is never queued,
  baked or stored. Serve the spec from the verified ZIP.
  - The bake queue moves to PostgreSQL: a miss on any replica records the
    tile, and the holder of the `imposters-bake` lease takes queued tiles.
    Only the lease holder bakes, so no tile is baked twice at once.
  - Bake failures are rows in PostgreSQL, one per realm and tile with its
    failure count and the time before which it is not baked again, so a new
    lease holder does not bake a failing tile again. A successful bake clears
    its row.
  - Quarantining a bad archive is a state of its publication row (below).
    The operator's list (`BVIMPOSTERS_QUARANTINE_LIST`) stays an input to
    `catalyst bvimposters quarantine`; each line names the realm with the
    tile key. `catalyst bvimposters quarantine release` clears the state.
  [Baker](../../rendering/bevy-explorer/source/crates/imposters/src/bake_scene.rs) ·
  [Archive path and URL](../../rendering/bevy-explorer/source/crates/imposters/src/imposter_spec.rs) ·
  [Node routes](../../services/catalyst/explore/src/imposters/mod.rs) ·
  [Bake queue](../../services/catalyst/explore/src/imposters/bake.rs)
- **Reading and publishing generated files.** A pod reads the bundle and
  imposter mounts through a read-only handle. It does not touch modification
  times, evict after read failures, discard on bad bytes, scan, or evict for
  size there. A file that fails verification is reported, and a bad imposter
  archive is set aside through the quarantine command. A pod adds a file
  through the publish path: fetch, convert or bake, verify, write to a unique
  name under the mount's `.staging/` directory, sync, and rename into place
  under the publication ledger below. Only the newer copy of a rewritten key
  may replace the old one. Each publisher sweeps its own
  `.staging/` directory. Sweeps and removal jobs leave `.quarantined/` to the
  quarantine commands. CID garbage collection has no deletion authority on
  these mounts.
- **Upstream and conversion results go straight to the shared mounts.** No
  pod keeps a local disk copy of a bundle or an imposter archive; the memory
  cache stays.
  - On a miss for a key with no ledger row, the pod streams an asset-bundle
    body to the client and into a staging file on the destination mount,
    hashing as it writes, and checks the size against `Content-Length`. An
    imposter archive is read whole and passes its ZIP and spec check before
    any byte is served. A key that has a published or quarantined row is
    fetched whole and hashed before any byte is served. The pod then hands
    the staged file to the ledger in a task of its own; the client does not
    wait for the publication.
  - Each outcome has one answer. A storage or database outage serves the
    fetched bytes and keeps nothing, and the next miss tries again. A failed
    ZIP or spec check serves nothing and answers 502. A conflict with an
    immutable key's recorded bytes serves the published copy. A quarantined
    digest answers 404.
  - The asset-bundle conversion job reads a finished conversion's manifest
    from `ABGEN_RESULT_CDN`. After that check it publishes the manifest and
    the files it lists through the same path, so the node's own conversions
    are kept beside the upstream copies under the producer's keys.
  - Only entities this node holds are published: an entity deployed in its
    content or Worlds catalogue. A manifest, the files it lists and the LOD
    keys of a scene are published when their entity is held. A miss for
    anything else is streamed to the client and not stored. Imposter tiles are
    published only under the configured realms.
  - An upstream removal is honoured. When the upstream answers 404 or 403 for
    a manifest or LOD key that was published, or the entity is on the
    content denylist, the node answers 404 and retires the publication
    through the ledger. A bundle file listed by no published manifest is left
    to the removal job, because other entities can share it. Upstream errors
    and timeouts keep serving the published copy.
- **Publication ledger.** PostgreSQL decides which bytes an immutable key on
  the bundle and imposter mounts holds: S3 Files refuses hard links, so the
  filesystem cannot refuse a second writer by itself. `ops.file_publications`
  keeps one row per namespace and key with the body's SHA-256, its size, a
  generation that every placement, quarantine and retirement increments, and,
  for a rewritten key, the producer's revision.
  - A writer stages and syncs its bytes first. Outside a transaction it reads
    the key's row and hashes any file already on the mount at that key,
    noting the file's inode, size and modification time; a missing file is a
    hash value of its own. In one short transaction it reserves the row,
    locks it `FOR UPDATE`, and compares the recorded digest with the hash it
    took, without reading the file again.
  - A change since the hash restarts the publication, at most a few times
    before the key is reported as busy. The generation detects it: a
    generation that differs from the one read means another writer acted.
    The file is also reopened and checked for the inode, size and
    modification time noted with the hash, and any difference restarts too.
    That check only adds a cheap early signal: attribute caching on the
    mount can hide another pod's rename from it, so it never proves the file
    unchanged.
  - With the generation unchanged, a hash equal to the recorded digest keeps
    the file, or reports a conflict for other bytes, and a different hash
    means the file differs from its record and is replaced.
  - When it places the file, the writer writes the new digest and generation
    into the row before it renames, syncs the directory and commits. When a
    rename reports failure, the writer checks the target before it rolls
    back, because a retried NFS rename can report failure after it took
    effect.
  - The transaction outlives the slowest file step: it raises its own idle
    timeout above the pool's, and a writer whose hold is older than a fixed
    limit renames nothing. A publication runs as a task of its own, so a
    client that goes away does not end it half way.
  - The row is authoritative. A writer that renamed and then failed to
    commit, because its process died or its connection dropped, leaves a
    file the row does not describe. Readers serve the file on the mount
    meanwhile. The next publication of the key repairs it: with no row, a
    file that passes the key's check is adopted with a new row; with a row,
    the file differs from its record and is replaced with bytes that match
    the writer's own. A missing file is refilled.
  - Quarantine locks the row, records the quarantined digest, the reason and
    the time, and renames the file to `.quarantined/<key>.<sha256>` on the
    same mount in one transaction, so a later quarantine of the same key keeps
    the earlier file. While the row is quarantined, a publish, refill or
    read-through that offers the quarantined digest is refused and the key
    answers as missing. Bytes with another digest, such as a fresh bake,
    replace it and end the quarantine. A release clears the state.
  - Retirement locks the row, removes the file and deletes the row in one
    transaction. Reads never touch the table.
  - Rewritten keys, such as manifests, are recorded too. Revalidation and
    publication of one key run under its row lock, one at a time on every
    replica. A fetched copy replaces the stored one only when its producer
    revision is newer: the manifest's `date`, or the upstream's
    `Last-Modified` where a key has none. Retiring a rewritten key, as on an
    upstream 404, keeps the row as a tombstone with the revision it had, so a
    delayed response with that revision or an older one cannot bring it
    back. A response with no revision never replaces a stored copy.
  - A body fetched from upstream that cannot be published is served without
    being kept.
- **Badge art.** Give `/shared/badge-art` its own access point. For example,
  `/badges/assets/traveler/starter/2d/normal.png` resolves directly to
  `/shared/badge-art/traveler/starter/2d/normal.png`. Preserve admin
  authorization, catalog-path checks and upload format limits. The keyed
  writer validates each segment, creates the parent directories, writes
  and syncs a temporary sibling, then renames it over the target. Readers
  keep the stable URL. The importer uses the same key and replacement rules.
  [Badge writer](../../services/catalyst/social/src/badges/assets.rs)
- **Local work.** Charge incoming writes to caller limits before reading the
  body. Bound combined cache, spool and renderer usage on each pod, leaving
  room for concurrent uploads. Evict completed cache files before refusing new
  work. Each pod sweeps its recognized abandoned work while protecting active
  owners. Today the content and worlds spools are swept once at startup, by
  their `<pid>-<32 hex>` directory names and an age of at least the upload and
  processing windows plus an hour; item videos are swept by file age after an
  hour. Neither sweep checks whether the owner is alive. Preserve unknown files
  and stable namespace names.
- **Replay state.** Pulse keeps its journal on the retained `ReadWriteOncePod`
  claim `comms-pulse-state`, so a second pod cannot mount it even on the same
  node. Pulse takes its deployment session lease before it opens the journal.
  Preserve exclusive locking, append, sync and whole-file compaction. The
  claim carries a marker written when the journal is first created. When the
  marker exists and the journal is missing or unreadable, Pulse refuses to
  start. When neither exists, as on a new or re-created volume, Pulse creates
  both and keeps admission closed until one clock-skew window (60 seconds)
  after its start, so no handshake the lost journal could have recorded is
  accepted. Today opening a missing journal creates an empty one and admission
  opens at once. A retained single-AZ volume covers pod replacement. Cross-AZ or
  multi-active replay authority requires a separate design.
  [Journal](../../services/catalyst/comms/src/pulse/hardening.rs)

### Measured mount semantics

Two pods on different nodes ran one probe against the content claim and the
item-files claim, each mounted by the EFS CSI driver as NFS 4.2 with
`local_lock=none`. On both claims:

- **Rename.** A rename over an existing target is atomic for a reader on the
  other pod: it reads the old file or the whole new one, never a torn one.
- **Exclusive create.** A create that must not find the file (`O_EXCL`)
  succeeds on exactly one pod.
- **File locks.** An exclusive `flock` excludes the other pod and is released
  when its holder dies.
- **Hard links.** `link(2)` is refused with `EMLINK`.
- **Durability calls.** `fsync` of a file and of a directory both succeed. A
  file staged, synced and renamed on one pod is read on the other with a
  matching checksum.
- **Visibility.** A delete and an attribute change made on one pod are seen by
  the other pod's first check. Those checks ran up to about 4 s after the
  change, so an attribute or lookup cache shorter than that is not ruled out.
  No lookup answered from a cached miss was observed, so the rule that a
  directory listing is fresh when a lookup is stale was not exercised.
- **Open descriptors.** A descriptor one pod holds on a file the other pod
  deletes fails its next read with `ESTALE`. Only the client that unlinks a
  file it holds open keeps reading it. A descriptor fails its next read with
  `ESTALE` also when the other pod renames a new file over the path, with the
  same bytes or other ones; setting the file's times by path does not disturb
  it. An unlink takes about 5 ms (200 files with one `rm`: 931 ms at 4 KiB,
  1,076 ms at 1 MiB), and a directory `fsync` 3 ms.

The asset-bundle and imposter mounts are not deployed and are not measured.

### Garbage collection and active use

Blob GC may unlink only from registered CID trees. Each tree declares the
rows, embedded references and pins that keep its own copy alive. This applies
to scheduled and operator-triggered collection and to immediate reclaim paths.
The staging sweep covers every CID tree, including item-files, and only CID
trees.

Badge art belongs to the badge writer, cache eviction and scratch cleanup to
their local owners, and replay compaction to Pulse. Bundle and imposter files
stay until a removal job retires them. A version directory stays valid while
clients may still request it, and an imposter archive is superseded once its
tile is baked under a new CRC. The removal job is a separate change; until
then, report the size and file count of each mount and alert before its
capacity limit.

Before a writer can publish a new kind of reference, upgrade or disable every
deletion path that can touch its tree. Keep destructive collection disabled
for the affected trees through the migration until a dry run against verified
mounts and the complete reference catalog agrees with known live and orphan
fixtures. Fail closed if a required mount, reference source or pin set cannot
be verified. Recheck reachability under the writer/collector lock on the
actual deletion pass even after a successful dry run.

A download may outlive the last database reference. An opened handle does
not cover the transfer on a shared tree: a read on one pod fails with
`ESTALE` once another pod deletes the file or renames a new file over it
([Measured mount semantics](#measured-mount-semantics)). So a blob is
pinned for the whole transfer, and every unlink under the exclusive store
lock keeps a pinned file
([pins](../../services/catalyst/storage/src/gc/handoff.rs)):

- A body of at most 256 KiB is read whole before the response starts. No
  descriptor outlives the read, so it needs no pin.
- A larger body the node streams holds a stream pin: taken under the shared
  store lock before the first byte, with the file opened again under it,
  renewed every 60 s while the body lives and left to expire, within 5
  minutes, once the body ends, the client drops it or the pod dies. A renewal
  extends only a row with 30 s of life left and is cut after 10 s, so an
  unlink check reads the renewed row or the old one while it is still live.
  A failed renewal is tried again every 15 s; a pod that cannot renew for
  105 s or less lapses no pin. A lapsed key is counted and logged once, and
  every renewal that reaches the database writes its row again until that
  write succeeds.
- An unlink never makes a pin wait while it is itself waiting: its exclusive
  lock is tried every 10 to 50 ms up to its wait and never queued, since a
  queued exclusive request holds every later shared request behind it while
  a writer holds the shared side. A taker that runs out defers.
- A path handed to the gateway is pinned for 60 s plus the file's size at
  64 KiB/s, since the node cannot see the gateway finish. A file that would
  need more than 1 hour is streamed by the node under a stream pin instead.
- Without a pin a body over 256 KiB is not served: the route answers 503.
  The database a pod cannot reach may be reachable from the collector's pod,
  and a collector past its reference read unlinks without the database. A
  pin whose check finds the file already gone answers 404. `serve` refuses to
  start when its database sessions are read-only, where no pin can be taken.
- A store keeps a blob already there and restarts its age, which needs the
  blob's ownership, so every process writing a tree runs as the uid that owns
  its blobs. A store whose restart fails is refused as retryable: the route
  answers 503 with `Retry-After: 5`, and peer sync retries the deployment. A tree whose root another uid owns (a volume root owned by root
  with an `fsGroup`) opens with a startup warning. A deployment runs every
  process that mounts a tree as one uid, and an S3 Files access point that
  sets `posixUser` gives every file written through it that uid; whose a
  file the file system imports again from the bucket after its copy expired
  is not measured.

Every expiry is set and compared on the database clock. What the pins leave
is listed under [Blob pins: tests and open items](#blob-pins-tests-and-open-items). A promised
resume window needs a reference or a bounded pin through that window. An
ordinary CID lookup after the last reference is collected may return 404. For
in-flight uploads and renders, the sweeper must check ownership or use an
enforced maximum lifetime shorter than its stale threshold, including
processing after receipt.

The current collector enumerates the content and item-files trees and tests
both against the same set of CIDs. A private reference can therefore keep a
public copy alive. A new evidence tree would be skipped. The periodic staging
sweep currently visits only the primary content root and removes any `*.tmp`
file older than an hour. The CLI and admin GC, immediate reclaim and staging
sweep must all use the namespace bindings before enabling the corresponding
cleanup in the new layout.
[Collector](../../services/catalyst/storage/src/gc.rs) ·
[Staging sweep](../../services/catalyst/src/serve.rs) ·
[Upload spool cleanup](../../services/catalyst/storage/src/upload_spool.rs)

### Blob pins: tests and open items

These tests exercise the pin rules of
[Garbage collection and active use](#garbage-collection-and-active-use). They
run against a local filesystem; the ones that use PostgreSQL run against a
scratch database and are skipped without `CATALYST_TEST_DATABASE_URL`.

| Rule | Tests |
| --- | --- |
| A blob stays stored while a body of it is streamed: a collection on another process keeps it, the client reads every byte, and the pin goes when the body ends or is dropped | `a_collection_on_another_process_leaves_a_blob_being_streamed`, `a_dropped_body_lets_its_pin_expire`, `a_download_on_one_process_outlives_a_collection_on_the_other`, `a_large_file_is_streamed_under_a_pin_of_its_tree`, `a_file_past_the_longest_window_is_streamed_under_a_pin` |
| A dead reader's pin expires; a renewal extends only a row with its margin left; a lapse is counted once and not for a failed pass, and its row is written again by every pass that reaches the database until a write succeeds, after an outage too | `a_dead_readers_pin_expires`, `a_renewal_extends_only_a_row_with_its_margin_left`, `a_lapse_is_counted_once_and_written_until_a_write_counts`, `a_key_lapsed_in_an_outage_is_written_again_by_the_next_good_pass`, `a_failed_rewrite_of_a_lapsed_key_is_tried_again` |
| A handoff pin follows the file's size | `a_handoff_window_grows_with_the_file_up_to_its_cap`, `a_large_handoff_is_pinned_for_its_transfer`, `a_redirected_file_outlives_a_collection_until_its_pin_expires`, `a_handoff_pin_on_one_process_holds_off_collection_on_the_other` |
| No pin, no stream: a small body is read whole, a larger one answers 503, a file gone answers 404 | `without_a_pin_only_a_body_read_whole_is_served` (storage and content), `a_body_whose_file_is_gone_is_a_miss`, `a_blob_gone_by_its_handoff_pin_is_a_miss`, `a_stream_pin_waits_behind_an_unlink_batch` |
| A pass over more than one batch unlinks every orphan hold by hold; an exclusive taker that is only trying holds no pin back, and every hold re-reads the pins and keeps the pinned blob; on a slow disk a hold, the collector's or a writer's reclaim, ends after its time bound | `a_pass_over_more_than_one_batch_unlinks_them_all_hold_by_hold`, `a_stream_pin_is_not_held_up_by_an_exclusive_taker_waiting_on_a_writer`, `a_stream_pin_is_not_queued_behind_a_pass_and_holds_its_blob_against_it`, `a_pin_asked_for_mid_hold_on_a_slow_disk_waits_one_short_hold`, `a_reclaim_on_a_slow_disk_settles_in_short_holds_and_a_pin_gets_in` |
| The server ends a renewal past its cut and a pin given up, so neither keeps a lock; a queued pin past its wait is a lock timeout | `a_renewal_held_past_its_cut_ends_in_the_server`, `a_pin_given_up_holds_no_store_lock`, `a_queued_pin_past_its_lock_wait_is_a_lock_timeout` |
| A store, a re-key and a put-back never replace an intact blob: a failed time refresh fails the store, a copy published meanwhile is kept with links and without, only a corrupt file is replaced; a tree another uid owns opens with a warning | `a_kept_blob_whose_age_cannot_be_restarted_fails_the_store_and_stays`, `a_copy_published_meanwhile_is_kept_unless_corrupt`, `a_publication_replaces_only_when_told_or_without_links`, `a_rekey_keeps_an_intact_file_under_the_new_key`, `a_tree_of_another_uid_is_reported` |
| A store whose kept blob's age cannot be restarted answers 503 with `Retry-After` on every route that stores, and peer sync retries it | `a_store_that_could_not_keep_its_blob_is_retried_later` (content, builder, worlds), `an_upload_whose_stored_image_cannot_be_kept_is_retried_later` (camera reel), `evidence_whose_stored_copy_cannot_be_kept_is_retried_later`, `a_retry_later_answers_its_own_wait` (player reports), `a_stored_blob_that_could_not_be_kept_is_retried` (peer sync) |
| `serve` refuses read-only database sessions | `a_pool_whose_sessions_start_read_only_is_told` |
| The pins keep no index on `expires_at`: the step drops one a database holds, and the sweep takes expired rows without it | `the_expiry_index_step_drops_the_index_and_keeps_the_rows`, `the_sweep_deletes_expired_pins_only`, `sweep_without_expiry_index` (measurement, ignored) |

| Parameter | Value | Held by |
| --- | --- | --- |
| Blob body read whole instead of pinned | at most 256 KiB | `INLINE_LIMIT` |
| Stream pin: row life, renewal interval, life a renewal requires; renewal cut by the server after, retried after | 5 minutes, 60 s, 30 s; 10 s, 15 s | `STREAM_LIFETIME`, `STREAM_RENEW_INTERVAL`, `STREAM_RENEW_MARGIN`, `StreamTiming` |
| Handoff pin window: fixed part, assumed slowest transfer, cap | 60 s, 64 KiB/s, 1 hour (a file of about 221 MiB); the row lives twice its window | `HANDOFF_WINDOW`, `HANDOFF_MIN_RATE`, `HANDOFF_MAX_WINDOW` |
| Wait for a pin: a body over the inline limit, a smaller file | 5 s, 1 s with the lock tried once | `BODY_PIN_WAIT`, `PIN_WAIT` |
| Pins one process takes at once; one hold of the exclusive store lock by any taker that unlinks: files at most, time spent | 8; 200, 250 ms from the lock's grant | `PIN_CONCURRENCY`, `UNLINK_BATCH`, `UNLINK_HOLD` |
| Expired-pin sweep: interval, rows a batch, batches a pass; index on `expires_at` | 10 minutes, 5,000, 20; none | `SWEEP_INTERVAL`, `SWEEP_BATCH`, `MAX_BATCHES` |
| Pin table fillfactor | 70 | `ops.blob_handoff_pins` in `schemas/60_ops.sql`; an existing table by the operator's `ALTER TABLE` (`DATABASE.md` "Blob handoff pins workload") |
| `Retry-After` of a store whose kept blob's age could not be restarted | 5 s | `REFRESH_RETRY_AFTER_SECS` |
| Exclusive store lock: tried every, up to (the collector's) | 10 ms doubling to 50 ms, 30 s | `EXCLUSIVE_RETRY`, `EXCLUSIVE_RETRY_MAX`, `STORE_LOCK_TIMEOUT` |

Not yet verified:

- **Caches shorter than about 4 s.** The probe's cross-pod checks ran up to
  about 4 s after each change. Whether a lookup or attribute is served from a
  cache for a shorter time is not measured.
- **A descriptor across a replacement.** On the content and item-files claims
  a descriptor fails with `ESTALE` across a rename of a new file over the path,
  as across a delete ([Measured mount semantics](#measured-mount-semantics)),
  and the code treats both alike. On any other mount neither is measured.
- **Read faults of other origins.** The measured fault is a read on a
  descriptor of a file another pod deleted. Whether an open on the shared trees
  returns `ESTALE`, how often, and whether reads of a healthy file fail
  transiently are not measured; the tests inject the error.
- **Owner of a re-imported blob.** On S3 Files a file's copy expires a day
  after its last access and is imported again from the bucket on the next
  one; whether the imported file keeps the uid it was written with is not
  measured. A blob imported under another uid fails every store that keeps
  it.
- **Unlinks under steady writes.** An exclusive taker of the store lock tries
  for it and never queues, so writers that keep the shared side held without
  a gap defer every unlink; collection then waits for a quiet moment. No
  measurement yet shows how often a deferral happens.

Open:

- **A blob transfer cut on another pod: what the pins leave.** The pins of
  [Garbage collection and active use](#garbage-collection-and-active-use)
  keep a blob for its transfer except in these cases: a gateway transfer
  slower than 64 KiB/s on average that is still running when its row expires
  (twice its window); a body whose pod could not renew its pin for more than
  105 s while another pod's unlink ran; a gateway that opens the path after its window. A descriptor on a blob
  another pod replaces by renaming a new file over it fails the same way
  (measured), and no pin addresses it: a store replaces only a file of another
  length (corrupt), and on a filesystem without links two writers of one CID
  can still replace each other's copy in the instant between a probe and a
  rename. In each case
  the client sees a transfer that ends before its `Content-Length`, never a
  short complete body.
- **The pins on the deployed mount.** The pin tests run on a local
  filesystem, where an unlinked file stays readable: they assert that the
  collector keeps the file, not that a read on another pod succeeds. Behind an
  unlink hold a pin waits about the hold's 250 ms bound plus one file
  (measured locally at 270 ms with 20 ms unlinks).
- **The write load of the pins.** Every gateway handoff and every body over
  256 KiB takes a row of `ops.blob_handoff_pins`, and answers 503 without
  one; the load this puts on the production database is not measured
  (DATABASE.md, "Blob handoff pins workload", has the local figures).
- **Mount enforcement.** `TreeBinding::mounted` and
  `StorageLayout::shared_mounts` refuse a tree whose directory is not a
  mount point, but only tests use them: the settings bind every tree with
  `TreeBinding::any`, so a forgotten mount makes a pod-local tree at the path
  instead of refusing to start.

## Rollout and recovery

1. Inventory actual mounts, the image's `/data` defaults and directory
   overrides on each writer. Preserve existing settings and standalone
   filesystem layouts during rollout. Keep `STORAGE_ROOT_FOLDER` as a
   compatibility input. Bind scratch independently of a blob tree's parent.
   Keep directory overrides ending in `_DIR`, file overrides in `_PATH`, and
   `_FILE` for file-backed secrets. In the mounted deployment, each access
   point holds a marker file written once by an admin job; a writer checks its
   marker at startup and refuses writes when the mount or the marker is
   missing or names another namespace.
2. Mount the **existing** content and item-files claims at the new paths.
   Access point roots do not depend on the container path, so this moves no
   data. Preserve their access points, bucket prefixes, shard function and CSI
   options. Coordinate the image settings, init container and importer.
   Change direct path consumers to the storage handles and test the namespace
   registry against those consumers. A physical rename of a directory in S3
   Files rewrites backing objects.
   [S3 Files synchronization](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-synchronization.html)
3. Create the new access points before the application change that mounts
   them; otherwise the single API pod stays pending and the node is down. Each
   needs the access point, its ARN in the file-system policy, a static
   persistent volume and claim, and `rsize=65536` where a directory grows
   wide. Keep them on the same file system and bucket, so they inherit
   versioning, Object Lock and the existing export alarms.
4. Provision badge art before its first publication. Point the API and any
   importer at the new mount. Nodes serving upstream badge URLs can keep that
   setting. For an installation with locally authored art, copy and verify it
   before switching the route. Migrate existing report attachments only after
   collection is scoped by namespace: copy and verify, switch authorized
   readers and writers, then retire old copies with the collector after
   checking for independent public references.
5. The pod-local caches are not migrated. The change that mounts the new
   paths replaces the API pod, which deletes its `/data` volume, including
   the asset-bundle cache and the imposter store. The shared bundle and
   imposter mounts start empty and fill from the upstream CDNs, conversions
   and bakes. The cutover sets `ASSET_BUNDLES_DIR`, `IMPOSTERS_DIR` and
   `IMPOSTER_BAKES_DIR` and removes `AB_CDN_CACHE_DIR` and
   `BVIMPOSTERS_STORE_ROOT`, which the catalyst image sets
   (`infra/containers/images.nix`), so the deployment overrides them. Move the imposter bake queue and bake failures to PostgreSQL in
   the same change; the old markers are lost with the volume.
6. Pulse moves to `comms-pulse-state` in a change of its own. Its current
   journal is on an `emptyDir` and is lost when the comms pod is replaced.
   The first start on the new claim runs with `PULSE_REPLAY_STATE_INITIALIZE=true`,
   which creates the journal and its floor and keeps admission closed for one
   skew window; without it a missing journal fails startup. Every later start,
   with the setting unset again, requires them.
7. Align database recovery with restorable file versions. A successful
   filesystem write can precede its export to S3. A file restore point must
   be at least the database restore point plus the maximum export lag, and
   old object versions must be kept for at least the database's
   point-in-time window. For mutable badge paths, restore the object version
   paired with the database restore point. The existing export-age,
   export-failure, pending-export and lost-and-found alarms watch the file
   system, including new access points on it. Record how to restore the
   required credentials and keys.
8. Record these consequences of the bucket's settings. Every object version is
   locked for 14 days, so rewritten manifests and badges, leftover staging
   files and replaced bundles keep 14 days of versions, and report evidence
   cannot be deleted sooner. Only files under 128 KiB are imported into the
   file system on access, so most bundles and imposter archives are read from
   S3 directly.

## Acceptance

- Upload the first batch of a deployment on pod A. Replace it and complete the
  deployment on pod B. Verify an existing CID and a new CID through both the
  API and any configured gateway.
- Exercise interrupted publication, concurrent same-CID writes and GC on each
  tree. Verify authorized private reads, independent lifetimes for identical
  public and private bytes, and cleanup on both local and shared volumes.
- Run the dry run and destructive pass in a disposable two-pod environment.
  Start with an aged orphan, a referenced blob and a CID present in two trees
  with a reference in only one. Race publication against deletion, remove the
  last reference during a download on another pod, and delay the gateway
  open. Verify the transfer and any promised reopen succeed, the orphan is
  collected, and each copy follows its own references. The download is one
  the pins cover: a body the node streams, or a gateway transfer that keeps
  at least 64 KiB/s. Run cleanup during a
  slow upload and render and verify both finish. Include a missing mount and
  an unavailable reference source and verify deletion is refused for the
  affected tree.
- Delete a blob on pod A and check for it on pod B within one second. Verify
  that pod B does not commit a reference to it.
- Publish a bundle and an imposter archive on pod A and record their serving
  keys and byte checksums. Include the same tile coordinates in two realms.
  Replace A, disable upstream fetching and
  generation, then fetch both URLs and the imposter spec on pod B. Verify the
  expected bytes and that serving required no rebuild.
- Rewrite a manifest at its source after pod A has served it. Verify that pod
  B serves the new manifest once its lifetime ends, and that no response for
  a rewritten key is marked `immutable`.
- Bake a tile on pod A through the renderer's internal address. Disable A
  and the upstream, then fetch the ZIP and the spec on pod B through the
  public URL of the same realm, and verify both are served from the
  canonical realm's key. Request a realm the alias table does not know and
  verify a 404 with nothing queued or stored.
- Quarantine a published imposter archive while another pod publishes the
  same key. Verify the key answers as missing on every pod, that read-through
  and refill refuse the quarantined bytes, and that a bake with other bytes
  replaces it.
- Kill a publisher between its rename and its commit while a second pod
  reads and publishes the same key. Verify that readers get the placed file,
  that the next publication adopts or replaces it as the row requires, and
  that a retried rename reported as failed is not rolled back over the
  bytes it placed.
- Stream a bundle miss and make the ledger report a conflict, and fetch a
  key whose recorded digest is quarantined. Verify the conflict serves the
  published copy and the quarantined key answers 404 without sending the
  quarantined bytes.
- Deliver manifest revisions v1 and v2 to two pods with the responses in
  reverse order, and verify v2 stays. Retire a manifest on an upstream 404
  while a delayed 200 for the older revision arrives on another pod, and
  verify the manifest stays retired.
- Request the manifest of an entity this node holds and one it does not.
  Verify that only the held entity's manifest, files and LOD keys are
  published and that the other is served without being stored. Make the
  upstream answer 404 for the held entity's manifest and verify the node
  answers 404 and retires it. Make the upstream time out and verify the
  published copy is served.
- Miss an imposter tile on a pod that does not hold the bake lease. Verify the
  lease holder bakes it, and that a tile refused after repeated failures stays
  refused after the lease moves.
- Upload and replace a badge at one URL, read it on another pod, and restore
  the earlier file version alongside the database. Account for the URL's HTTP
  cache lifetime when checking a replacement.
- Replace Pulse and replay a handshake that the old process accepted after the
  new process's start time, within the skew window. Verify it is refused.
  Remove the journal while its marker exists and verify Pulse does not start.
  Start Pulse on an empty volume and verify admission stays closed for one
  skew window.
- Verify an absent required mount disables its writer and that bounded scratch
  growth preserves active work. Measure recovery time and missing references
  in an isolated database-and-files restore before enabling migrated writers.

## Alternatives considered

- **One volume for the whole node.** A single mount simplifies standalone
  setup. Across replicas, pod-local storage loses acknowledged files on
  replacement, while a shared volume exposes local work queues and eviction
  to competing processes.
- **Flat namespaces with placement recorded only in code.** Shorter paths
  hide which directories operators must restore and which they can rebuild.
- **One directory per service.** Separating Worlds and Catalyst duplicates
  identical assets and requires readers to know which service wrote a CID.
- **Independent directory settings for every writer.** Overrides support
  self-hosted layouts. Without a declared backing store, a missing mount can
  still leave a writable local directory that disappears with the pod.
- **File handling in each domain.** Separate implementations repeat staging,
  cleanup and collector coordination. Namespace handles let domains keep
  their authorization rules and use the same publication guarantees.
- **A per-pod cache for asset bundles and imposters, or one in front of the
  shared mounts.** Each replica would hold and refetch its own copy of the
  same files, promotion to the shared mount would add a second store with its
  own eviction races, and converted assets would have to be migrated when
  conversion moves into the node.
- **File locks or hard links for publication.** A hard link refuses a second
  writer, but S3 Files answers every link with EMLINK. A file lock with a
  check and a rename works across pods, but records nothing to verify bytes
  against or to retire by, and a client cut off from the server can lose its
  lock and still finish the rename.
- **Imposter bake markers on the shared mount.** File locks work across pods
  on S3 Files, but a table keeps the queue and the failures visible and
  durable without depending on directory listings.
- **Opening the Pulse journal fresh at every start.** With the admission floor
  moved one skew window past the start, no volume would be needed, at the cost
  of refusing every handshake for that window on each restart.
