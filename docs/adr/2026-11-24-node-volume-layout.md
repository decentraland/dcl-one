# ADR: Shared files, pod-local work and retained node state

- Status: Proposed
- Date: 2026-11-24
- Revised: 2026-12-06

## Context

The Catalyst API image sets `STORAGE_ROOT_FOLDER=/data/content`. In the
Kubernetes deployment, a pod-local gp3 volume backs `/data`. Two nested
mounts, `/data/content/contents` and `/data/content/item-files`, use separate
access points on Amazon S3 Files. A pod replacement preserves files under
those two mounts and discards its local upload spools and caches. Pulse runs
separately and needs its replay history when its pod is replaced.
[API image](../../infra/containers/images.nix) · [Deployment and mount layout](https://github.com/decentraland/dcl-one-infra/blob/118d8a9b61e2a0c829d1479ff3f89dc9fbae7030/README.md#L790-L800)

## Decision

The node uses two top-level path prefixes. Choose the prefix by who needs
access to the same files.

| Top-level prefix | Who uses it | Storage |
| --- | --- | --- |
| `/shared` | Multiple replicas need the same published files. Each domain authorizes its readers. | Each child namespace has a durable shared mount. Include authoritative files in point-in-time recovery. |
| `/local` | One pod or process owns the files at a time. | The child directory determines whether the files can be discarded or must follow the owner to a replacement pod. |

Under `/local`, choose the directory by how long its contents must live.

| Local directory | Placement | Lifetime |
| --- | --- | --- |
| `/local/scratch` | Pod-local EBS; image generation uses separate bounded volumes from uploads | Protect work in progress. Reclaim abandoned files after the request or job's recovery window. |
| `/local/cache` | Upload volume and capacity budget, excluding image-generation work | Create only when a workload needs disposable copies. Each pod may evict completed entries. |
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
| Catalyst entities and files, world scene assets, published snapshots and content-route media | `/data/content/contents/<shard>/<cid>` | `/shared/content/<shard>/<cid>` | Entities refer to assets by CID. A world scene and a Catalyst deployment can share the same texture and its lifetime follows the references to that CID. |
| Private Builder wearable and emote assets, including accepted item videos | `/data/content/item-files/<shard>/<cid>` | `/shared/item-files/<shard>/<cid>` | A draft has a CID before publication. Reads require Builder authorization, and a draft must stay outside the content routes and gateway alias. |
| Badge images and models | `BADGES_ASSETS_DIR/<catalog-path>` when configured | `/shared/badge-art/<catalog-path>` | The catalog names a stable path. An admin can replace the image at that path and every replica must serve the replacement at the same URL. |
| Player-report attachments | Common content store, referenced by the evidence row | `/shared/report-evidence/<shard>/<cid>`, with moderator-authorized reads | A moderator reads an attachment through its report. Keeping evidence in a separate tree preserves that access decision even when a caller knows the CID. |
| Asset bundles and their publication manifests | `AB_CDN_CACHE_DIR` | `/shared/asset-bundles/<producer-key>` | Preserve the converter’s versioned bundle keys and manifest lookups across pod replacement. |
| Completed imposter archives | `BVIMPOSTERS_STORE_ROOT` | `/shared/imposters/realms/<encoded-realm>/<level>/<x>,<y>.<crc>.zip` | Realms can have different tiles at identical coordinates. The baker and CDN preserve realm, level, coordinates and CRC. |
| Incoming entity, world scene and item video uploads | `/data/content/tmp/{content-uploads,worlds-uploads,item-videos}` by default | `/local/scratch/entity-uploads`, `/local/scratch/world-scene-uploads`, `/local/scratch/item-video-uploads` | A request owns its incomplete parts. Once a resumable batch is acknowledged, another pod needs the accepted bytes and their SQL receipt. |
| Peer snapshot download in progress | Staging file in the shared content shard | `/local/scratch/peer-snapshots` | The sync worker verifies and processes this input locally. A failed download can restart from the peer. |
| Avatar render work | `PROFILE_IMAGES_RENDER_WORKDIR`, defaulting under `PROFILE_IMAGES_CACHE_DIR` | `/local/scratch/avatar-renders` | The renderer owns its intermediate files. Only the finished image referenced by the profile needs shared storage. |
| Imposter bake work, markers and locks | Under `BVIMPOSTERS_STORE_ROOT/bake` | `/local/scratch/imposter-bakes`, retaining the baker's local ownership and recovery rules | A local worker owns the in-flight render and locks. The worker publishes a completed archive to shared content. |
| Pulse handshake replay journal, lock and compaction files | `PULSE_REPLAY_STATE_PATH`, currently `/tmp/pulse-replay.tsv` in Kubernetes | `/local/state/pulse-replay/journal.tsv` and its siblings on a retained single-writer EBS claim | Admission after restart depends on earlier handshakes. One fenced writer must recover the same journal and its time floor. |

World permissions, player storage, catalog records and upload receipts stay in
PostgreSQL. Preserve domain-specific read policies for derived media, including
moderation on content delivery. Determine the intended delivery scope of each
MLS payload with its owner before assigning it to a restricted tree.

### Write and read contracts

- **Content-addressed files.** Hash and validate incoming bytes and compare any
  supplied CID. Preserve the four-hex shard derived from the CID string.
  Spool request parts locally. To publish a file from EBS, copy it to a unique
  staging name in the destination shard, sync it, then publish the complete file
  within that filesystem. Concurrent writers of the same CID converge on verified
  bytes. An ordinary publish preserves an existing valid blob. A corrupt-file
  repair verifies the replacement and coordinates with the collector.
  [Blob writer](../../services/catalyst/storage/src/content.rs)
- **References and collection.** Use the shared PostgreSQL advisory lock when
  confirming bytes and committing a reference. A resumable upload acknowledges
  a batch only once another replica can find its bytes and pending receipt.
  Reservations carry their own pending state until publication completes. The
  collector rechecks age and reachability under the exclusive lock, including
  pending rows, embedded content lists and configured scene pins. Resolve
  references by namespace and CID so each copy has its own lifetime. Publish
  between namespaces through the destination writer, including its validation
  and limits. Restricted routes authorize the owning record before revealing
  bytes or existence. The optional gateway alias gets read-only access to the
  content tree and serves only after the application's delivery decision.
  [Collector](../../services/catalyst/storage/src/gc.rs)
- **Asset bundles.** Give `/shared/asset-bundles` a durable mount and resolve
  validated keys directly beneath it. The abgen Lambda publishes scene
  bundles at `<version>/assets/<bundleName>`, wearable and emote bundles at
  `<version>/<entityId>/<bundleName>`, selected scene sources at
  `<version>/<entityId>/<file>`, and manifests at
  `manifest/<entityId>_<platform>.json`. Preserve the version lane chosen
  by the producer and the platform in its names. Preserve optional output
  families when enabled, including `LOD/<level>/…` and Bevy variant keys.
  Keep each route's allowed key families explicit. For example, the current
  bundle route accepts numeric version prefixes, LOD and manifest keys;
  additional producer lanes require explicit reader support. Verify required
  files before replacing the successful publication manifest. Preserve the
  producer's failure-manifest and HTTP cache semantics.
  [Lambda key layout](https://github.com/decentraland/abgen/blob/2ffe9780367b51922de428f7395ca4d38950e960/lambda/README.md#cdn-key-layout-mirrors-prod-exactly) ·
  [Bundle writer](https://github.com/decentraland/abgen/blob/2ffe9780367b51922de428f7395ca4d38950e960/crate/src/live.rs#L1133-L1166) ·
  [Node route](../../services/catalyst/explore/src/api/ab_cdn.rs)
- **Imposters.** Give `/shared/imposters` its own durable mount. The baker
  writes `realms/<encoded-realm>/<level>/<x>,<y>.<crc>.zip` beneath the
  imposter root. The realm is percent-encoded once on disk. When forming
  the remote URL the reader escapes the literal percent signs again. Preserve
  the realm on import, even though the current node cache drops it from its
  local key. Serve the spec from the verified ZIP. Keep the renderer’s
  partially assembled ZIPs, locks and temporary files in its local workspace.
  [Baker](../../rendering/bevy-explorer/source/crates/imposters/src/bake_scene.rs) ·
  [Archive path and URL](../../rendering/bevy-explorer/source/crates/imposters/src/imposter_spec.rs) ·
  [Node routes](../../services/catalyst/explore/src/imposters/mod.rs)
- **Publishing generated files.** Fetch, seed or generate on local scratch;
  verify, copy to a temporary sibling on the destination mount, sync and
  publish the whole file under its producer key. Handle concurrent publishes
  to the same key and retain the producer’s directory structure, including
  any producer-defined shard. Each domain owns retirement of its published
  keys and manifest dependencies. Include both mounts in backup and restore.
  Pod eviction and CID garbage collection have no deletion authority there.
- **Badge art.** Give `/shared/badge-art` its own access point. For example,
  `/badges/assets/traveler/starter/2d/normal.png` resolves directly to
  `/shared/badge-art/traveler/starter/2d/normal.png`. Preserve admin
  authorization, catalog-path checks and upload format limits. The keyed
  writer validates each segment, creates the parent directories, writes
  and syncs a temporary sibling, then renames it over the target. Readers
  keep the stable URL. The importer uses the same key and replacement rules.
  [Badge writer](../../services/catalyst/social/src/badges/assets.rs)
- **Local work.** Charge incoming writes to caller limits before reading the
  body. Bound cache and spool usage on each pod, leaving room for concurrent
  uploads. Avatar rendering and imposter baking use separately bounded volumes
  and child-process write confinement so generation cannot fill the upload
  volume. Before enabling a generator, verify that its work volume is separate
  from uploads and that confinement is supported and enforced. Refuse generation
  when either check fails. This separation is an accepted placement choice;
  deployment validation remains a prerequisite for activation. The node offers
  `GENERATOR_CONFINEMENT=strict` for the Bevy avatar renderer and the direct
  imposter baker; it preserves the callers' work claims and refuses unsupported
  work mounts or confinement. The default is `off`; see the
  [generator work requirements](../../services/catalyst/docs/storage.md#generator-work-volumes).
  Evict completed cache files before refusing new
  work. Each pod sweeps its recognized abandoned work while protecting active
  owners. Keep imposter bake demand, locks and quarantine under the existing
  process-local ownership policy. A leased collector sweeps destination
  staging on each shared tree. Preserve unknown files and stable namespace names.
- **Replay state.** Fence the old Pulse instance before its successor opens
  the same retained journal. Preserve exclusive locking, append, sync and
  whole-file compaction. When journal continuity is uncertain, keep admission
  closed until recovery accounts for previously accepted timestamps. A retained
  single-AZ volume covers pod replacement. Cross-AZ or multi-active replay
  authority requires a separate design.
  [Journal](../../services/catalyst/comms/src/pulse/hardening.rs)

### Garbage collection and active use

Blob GC may unlink only from registered CID trees. Each tree declares the
rows, embedded references and pins that keep its own copy alive. This applies
to scheduled and operator-triggered collection and to immediate reclaim paths.
Bundle and imposter keys belong to their publishers. Badge art belongs to
the badge writer, cache eviction and scratch cleanup to
their local owners, and replay compaction to Pulse.

Before a writer can publish a new kind of reference, upgrade or disable every
deletion path that can touch its tree. Keep destructive collection disabled
for the affected trees through the migration until a dry run against verified
mounts and the complete reference catalog agrees with known live and orphan
fixtures. Fail closed if a required mount, reference source or pin set cannot
be verified. Recheck reachability under the writer/collector lock on the
actual deletion pass even after a successful dry run.

A download may outlive the last database reference. Serve an active response
from an opened handle whose lifetime covers the transfer. If a consumer must
open the path later, as with a gateway handoff or a promised resume window,
retain a reference or bounded pin through that window. An ordinary CID lookup
after the last reference is collected may return 404. For in-flight uploads
and renders, the sweeper must check ownership or use an enforced maximum
lifetime shorter than its stale threshold, including processing after receipt.

The storage registry binds the content and item-files CID trees and an optional
report-evidence tree. Their collector uses separate reference catalogs and visits
each bound tree for staging cleanup. Evidence rows record their tree; only the
moderator route resolves restricted evidence. The migration command copies and
verifies legacy attachments before switching their rows, without deleting public
copies that other records still name. Stop old evidence writers and collectors
before switching rows, and bind the restricted tree on every replacement.

Upload spools, Builder videos and peer snapshots hold local ownership locks
through processing and publication. The gateway handoff uses a bounded database
pin. Destination staging holds a separate owner-file lock before its data name
exists and through publication. Cleanup takes the same lock and preserves
markerless legacy files. Stop old age-only sweepers before relying on this
protocol. The target shared filesystem must preserve the ownership guarantee
across client failures; local lock tests do not establish that property. Directory
settings do not verify expected backing-volume identity. Complete backing
verification and capacity protection before enabling mounted-layout cleanup.
[Collector](../../services/catalyst/storage/src/gc.rs) ·
[Staging sweep](../../services/catalyst/src/serve.rs) ·
[Upload spool cleanup](../../services/catalyst/storage/src/upload_spool.rs)

## Rollout and recovery

1. Inventory actual mounts and directory overrides on each writer. Preserve
   existing settings and standalone filesystem layouts during rollout. Keep
   `STORAGE_ROOT_FOLDER` as a compatibility input. Bind scratch independently
   of a blob tree's parent. Keep directory overrides ending in `_DIR`, file
   overrides in `_PATH`, and `_FILE` for file-backed secrets. In the mounted
   deployment verify expected durable mount identity before enabling writes.
2. Mount the **existing** content and item-files claims at the new paths.
   Preserve their access points, bucket prefixes, shard function and CSI
   options. Coordinate the image settings, init container, importer and any
   accelerated gateway. Change direct path consumers to the storage handles
   and test the namespace registry against those consumers. A physical rename
   of a directory in S3 Files rewrites backing objects.
   [S3 Files synchronization](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-synchronization.html)
3. Provision badge art before its first publication. Point the API and any
   importer at the new mount. Nodes serving upstream badge URLs can keep that
   setting. For an installation with locally authored art, copy and verify it
   before switching the route. Migrate existing report attachments separately:
   copy and verify, switch authorized readers and writers, then retire old
   copies with the collector after checking for independent public references.
4. Inventory completed bundle and imposter keys on existing pods and seed
   sources before eviction or replacement. Publish and verify those artifacts
   under the producer keys, recovering the realm from the seed or deployment
   configuration before importing tiles. Reconcile conflicting bytes for a key.
   Generated-file reads must leave corrupt bytes in place. A repair takes an
   exclusive no-clobber claim before checking the occupied key and never replaces
   healthy bytes. Never reclaim a repair claim by age: after a crashed holder,
   stop every writer of the store, inspect the key and any retained corrupt copy,
   then remove the claim before retrying repair. Switch
   fetch, seed and bake writers and route readers before retiring local copies.
   Drain or retry active local work. Transfer the latest Pulse journal with
   the writer stopped, before the old pod loses its temporary volume. For any
   copied authoritative data, keep a rollback source and account for writes
   made after cutover before switching back.
5. Align database recovery with restorable file versions. Monitor S3 Files
   export lag and failures. A successful filesystem write can precede export.
   Protect referenced bytes through the database recovery window, including
   short-lived blobs. For mutable badge paths recover the version visible at
   the chosen cutoff. Record how to restore the required credentials and keys.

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
  last reference during a download, and delay the gateway open. Verify the
  transfer and any promised reopen succeed, the orphan is collected, and each
  copy follows its own references. Run cleanup during a slow upload and render
  and verify both finish. Include a missing mount and an unavailable reference
  source and verify deletion is refused for the affected tree.
- Publish a bundle and an imposter archive on pod A and record their serving
  keys and byte checksums. Include the same tile coordinates in two realms.
  Replace A, disable upstream fetching and generation, run local
  eviction and shared GC, then fetch both original URLs and the imposter spec
  on pod B. Verify the expected bytes and that serving required no rebuild.
- Upload and replace a badge at one URL, read it on another pod, and restore
  the earlier file version alongside the database. Account for the URL's HTTP
  cache lifetime when checking a replacement.
- Replace Pulse while a previously accepted handshake is still in its freshness
  window and verify its replay is refused. Exercise the missing-volume case.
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
