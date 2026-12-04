# ADR: A shared and a local volume root, namespaces named for their data, and access through the storage crate

- Status: Proposed
- Date: 2026-11-24

## Context

The node keeps files on local disk in several places, and each grew its own
name, setting and access code:

- **The blob store.** `STORAGE_ROOT_FOLDER` holds one hash-addressed tree,
  `contents/`, shared by every area that stores a blob (content, worlds,
  explore, social, comms, shop and the camera reel). A `tmp/` beside it
  holds `content-uploads` and `worlds-uploads`. The `storage` crate that
  owns it began as the content server's store and still carries that name
  in its layout.
- **Path-keyed stores outside it.** The asset-bundle cache
  (`AB_CDN_CACHE_DIR`), the imposter store (`BVIMPOSTERS_STORE_ROOT`), the
  profile-image render scratch (`PROFILE_IMAGES_CACHE_DIR`) and badge art
  (`BADGES_ASSETS_DIR`) are siblings of the blob root, each with its own
  temporary-file convention. Pulse keeps a replay journal at a path relative
  to its working directory.
- **Readers by path.** The gateway's nginx serves `contents/<shard>/<cid>`
  from the same mount, the snapshot writer and one worlds check resolve blob
  paths themselves, and the import tooling repeats the layout in Python.

Four problems follow:

- Directory names mix what the data is (`contents`, `profile-images`) with
  which service wrote it (`content-uploads`, `worlds-uploads`,
  `bvimposters`). A
  service name says nothing about how the files are served, backed up or
  collected, and it goes stale when a responsibility moves between areas.
- Settings that name a directory end in `_FOLDER`, `_DIR`, `_ROOT`,
  `_WORKDIR` or `_PATH`, and the roots are independent, so a deployment that
  mounts only the blob root silently loses the others.
- Nothing states which directories an operator must back up and which the
  node rebuilds.
- Nothing states which directories the replicas of one deployment share.
  Every replica must see the same blob store and the same badge art. The
  asset-bundle cache and the imposter store are each sized, evicted and
  filled by one process, and a root two processes share is not supported
  for either.

## Decision

- **Two roots, named for who shares them.** What every replica of a
  deployment must see lives under `STORAGE_ROOT_FOLDER`, the shared root.
  What one process keeps for itself lives under `NODE_LOCAL_DIR`, the local
  root, whose default is `<STORAGE_ROOT_FOLDER>/local`, so a single node
  still mounts one volume. A deployment that runs several replicas gives
  each its own local root. A setting that names another directory is an
  optional override whose default is a path under one of the two roots.
- **A local root has one process of a kind.** A local root holds a random
  id, written when the root is created. A `serve` process holds a
  PostgreSQL session advisory lock on the id of the local root it opened
  and does not start while another process holds it, so two replicas that
  were given one local root fail at startup instead of evicting each
  other's files. The replay journal keeps the lock file its owner takes
  beside it.
- **Four classes at the top level, named for how the files are kept.** The
  class decides backup, collection and who may read by path:

  | Class | Holds | Backed up | Removed by |
  | --- | --- | --- | --- |
  | `blobs/` | Hash-addressed files a database row names | Yes | The collector, when no row names them |
  | `files/` | Path-keyed files the node cannot rebuild | Yes | Their owner's own writes |
  | `cache/` | Files the node can fetch or render again | No | Eviction, or the operator at any time |
  | `tmp/` | Spools and scratch of work in flight | No | A sweep of anything older than its window |

  A `files/` namespace in the local root is kept across restarts and left
  out of backups: a restored copy would be older than the process it
  belongs to.

- **Namespaces named for the data.** Under a class, a directory is named
  for what it holds, in lowercase words joined by hyphens, never for the
  crate, process or upstream service that writes it. Two areas that store
  the same kind of data use the same namespace.

  | Namespace | Root | Holds | Today |
  | --- | --- | --- | --- |
  | `blobs/contents` | Shared | Every area's public, content-addressed files | `contents` |
  | `blobs/item-files` | Shared | Wearable and emote files, private until published | `item-files` |
  | `files/badge-art` | Shared | Badge images and models | `BADGES_ASSETS_DIR` |
  | `tmp/entity-uploads` | Shared | Entity deployments being received | `tmp/content-uploads` |
  | `tmp/scene-uploads` | Shared | World scene deployments being received | `tmp/worlds-uploads` |
  | `tmp/item-videos` | Shared | Item videos being received | `tmp/item-videos` |
  | `cache/asset-bundles` | Local | Converted asset bundles | `AB_CDN_CACHE_DIR` |
  | `cache/imposters` | Local | Scene imposter archives | The archives under `BVIMPOSTERS_STORE_ROOT` |
  | `tmp/imposter-bakes` | Local | The imposter bake queue and the renderer's staging | `bake/` and the staging directories under `BVIMPOSTERS_STORE_ROOT` |
  | `files/imposter-quarantine` | Local | The tiles whose bakes keep failing | `quarantine.json` under `BVIMPOSTERS_STORE_ROOT` |
  | `tmp/avatar-renders` | Local | Profile-image render work | `PROFILE_IMAGES_CACHE_DIR`, `PROFILE_IMAGES_RENDER_WORKDIR` |
  | `files/replay-journal` | Local | Pulse's handshake replay journal | `PULSE_REPLAY_STATE_PATH` |

  An upload spool is in the shared root so that storing a received file is
  a hard link into the blob tree. On another filesystem the store copies
  the file instead, which is slower and holds the bytes twice until the
  spool entry is removed. Its entries carry a random name, so replicas
  never collide. The imposter store is
  three namespaces so that dropping the cache, which an operator may do at
  any time, loses neither the quarantine nor a bake in flight.

- **A new blob tree needs a reason the shared one cannot meet.**
  `blobs/contents` stays one shared, sharded tree that keeps its
  `<shard>/<cid>` layout, with ownership recorded only in the database
  columns the collector reads, so identical bytes are stored once.
  A separate tree exists only where files must not be reachable by the
  routes and the gateway alias that serve `contents`, as item files must
  not be.
- **Access through the storage crate.** The `storage` crate declares every
  namespace in one list, with its class and its root, and hands out the
  handle that reads and writes it: a blob tree, an upload spool or a keyed
  file cache. No other crate joins a path under either root, and none
  reads another namespace's files by path. A handle resolves every path
  from the root it was given, never from where a tree sits inside it. A
  test holds the list to the directories the code opens, as it holds the
  list of blob writers.
- **Readers outside the process are declared.** A namespace another
  container reads by path is marked so in that list. Today that is
  `blobs/contents` alone, which the gateway serves. Its
  `<shard>/<cid>` shape is a contract and changes only with the gateway and
  the import tooling in the same change.
- **Rules for a namespace's writers and readers.** Each holds for every
  namespace of its kind, present and new:
  - *A hash-addressed file is named by the node.* The node hashes the bytes
    it received and stores them under that hash; a name a client sent is
    only compared with it. Two writers that store the same name therefore
    store the same bytes, and neither can replace the other's.
  - *A blob never changes.* Under `blobs/`, nothing writes into, truncates
    or replaces a file under its final name. A changed model or image is a
    new file under a new name, and the old one stays until no row names it.
  - *A row gives a file its meaning.* A writer stores the bytes, then
    commits the row that names them, holding the store's shared lock so
    the collector can't remove them in between. Every column that names a
    blob is in the collector's list. Only the storage crate unlinks a blob:
    the collector when no row names it, and an eviction when the bytes on
    disk no longer hash to the name, so the file can be fetched again.
  - *Knowing a hash grants nothing.* A file goes into a tree every route
    serves only if anyone may read it. A file with readers goes into a tree
    of its own, is served only after an access decision on the row that
    names it, and its presence is never reported to a caller who may not
    read it, including by an upload that skips bytes the node already
    holds.
  - *Publishing copies through the destination's writer.* A file moves
    from one namespace to another only as an upload to the destination,
    which hashes, validates and bounds it as any other. No namespace links
    to, renames from or reads another's files.
  - *A path-keyed file has one owner and a checked key.* One area writes a
    `files/` or `cache/` namespace. The storage crate builds each path, and
    a segment that comes from a request, as a badge art path does, is
    validated by it before it is joined.
  - *A path-keyed file is replaced whole.* A write under `files/` or
    `cache/` lands under a temporary name and is renamed over its target,
    so a reader sees the old file or the new one, never part of either.
    `cache/` entries are also evicted. The replay journal is the one file
    written in place: its owner appends to it, and compacts it by renaming
    a replacement over it.
  - *Every writer is bounded.* A write is charged to a bound on its caller
    before its body is read. A `cache/` namespace has a size bound and
    evicts; a `tmp/` entry belongs to one request or job and is swept once
    older than its window.
  - *A directory's entries are bounded.* A blob tree spreads its files
    over `<shard>` directories. A `files/` or `cache/` namespace states
    the most entries one of its directories can hold: the imposter
    archives are bounded by the map's tiles for each level. A namespace
    with no such bound is stored by the storage crate as `<shard>/<key>`,
    with the blob trees' shard function, and its key and the route that
    serves it stay as they are. The asset-bundle cache is one: its keys
    are the origin's paths, which put every bundle of a version and every
    manifest in one directory. A `cache/` namespace is also bounded in
    entries as well as bytes, since many small files exhaust a
    filesystem's inodes before they reach a size bound.
  - *Names are stable and unknown files stay.* A namespace is never reused
    for other data, and no code deletes a directory or file it doesn't
    recognize.
- **Setting names.** A setting that names a directory ends in `_DIR` and
  one that names a file in `_PATH`; `_FILE` stays reserved for a secret
  read from a file. `STORAGE_ROOT_FOLDER` keeps its name and its value, which
  deployments already set: the classes are created inside the directory it
  names today.
- **Existing nodes move by a recorded step.** A node that holds data under
  a current name keeps reading it there until an operator command moves
  each directory to its namespace. The move is a rename where the source
  and the namespace share a filesystem. Where they do not, a `blobs/` or
  `files/` directory is copied and compared before the source is removed,
  and a `cache/` or `tmp/` namespace starts empty. A deployment with
  several replicas runs the move with all of them stopped. No startup
  moves files on its own, and none deletes a directory it does not
  recognize.

## Consequences

- The snapshot writer, the worlds partial-upload check and the removal of
  a corrupt entity file move to the storage crate's handles. The keyed
  file cache moves from `explore` into `storage`.
- The gateway's alias, the import tooling's layout and `DATABASE.md`'s
  backup sections change with `blobs/contents` and `blobs/item-files`.
- `AB_CDN_CACHE_DIR`, `BVIMPOSTERS_STORE_ROOT`, `PROFILE_IMAGES_CACHE_DIR`,
  `PROFILE_IMAGES_RENDER_WORKDIR`, `BADGES_ASSETS_DIR`,
  `UPLOAD_SPOOL_FOLDER` and `PULSE_REPLAY_STATE_PATH` become overrides with
  defaults under one of the two roots, renamed to the suffix rule.
- The imposter store's queue, staging and quarantine leave the directory
  that holds its archives.
- The asset-bundle cache is stored in shards and gains a bound on its
  entries. It starts empty in its namespace, as any cache may.
- Pulse runs as its own process with a local root of its own, which holds
  its journal.
- Deployments that mount several volumes mount one, or keep the overrides.
  A deployment with several replicas sets `NODE_LOCAL_DIR` for each.
- Adding a directory to the node means adding a namespace to the list, with
  its class and its root, in the same change.

## Alternatives

- **Flat namespaces with the class recorded only in code.** Shorter paths,
  but an operator can't tell from the volume what to back up, and a cleanup
  by path can't spare what the node cannot rebuild.
- **A directory for each area.** It names the writer, not the data: it says
  nothing about how the files are served or collected, it goes stale when a
  responsibility moves, and under `contents` it stores identical bytes once
  for each area and breaks the shape the gateway serves.
- **One root for everything.** One setting and one mount, but replicas
  that share the blob store would then share the caches too, which neither
  cache supports, and nothing would report it.
- **Independent roots, one setting each.** A deployment that mounts only
  some of them leaves the others on the container's own disk without an
  error.
- **Each area keeps its own file code.** Staging names, sweeps, the
  collector's lock and the write switches then have to be repeated, and a
  new store can skip them.
