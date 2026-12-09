# Blob store directories

The node keeps public content and private Builder blobs in separate trees,
optionally binds restricted report evidence, and spools uploads in a scratch
root. `STORAGE_ROOT_FOLDER` places the default trees and scratch root:

| Directory | Default | Override |
| --- | --- | --- |
| Content tree (`<shard>/<cid>`) | `<STORAGE_ROOT_FOLDER>/contents` | `STORAGE_CONTENT_DIR` |
| Builder item-files tree (`<shard>/<cid>`) | `<STORAGE_ROOT_FOLDER>/item-files` | `STORAGE_ITEM_FILES_DIR` |
| Upload scratch root | `<STORAGE_ROOT_FOLDER>/tmp` | `STORAGE_SCRATCH_DIR` |
| Restricted report-evidence tree (`<shard>/<cid>`) | none | `STORAGE_REPORT_EVIDENCE_DIR` |

Each override is optional, takes an absolute path and selects only its own
directory; the others stay under `STORAGE_ROOT_FOLDER`. With none set, the node
opens the same paths it always has. The upload spools keep their names under
the scratch root: `content-uploads`, `worlds-uploads` and `item-videos`.
`UPLOAD_SPOOL_FOLDER` still overrides the content upload spool.

The report-evidence tree exists only when `STORAGE_REPORT_EVIDENCE_DIR` names
it. New player-report attachments then go there, and only the moderator
evidence route reads them, so knowing a CID reveals nothing through the
content routes or the gateway alias, which never alias this tree. Without it,
new attachments go to the content tree as before while that tree is
`<STORAGE_ROOT_FOLDER>/contents`; once `STORAGE_CONTENT_DIR` moves the content
tree, the intake refuses new attachments (503) instead of publishing them there.
Each evidence row records its tree, so stored attachments keep their reads.

The directories must not overlap: every command that opens the store
refuses two of them that are the same or one inside the other, so a content
route, the gateway alias or the collector cannot reach another tree's files. When
scratch is on another filesystem than a tree, storing a spooled part copies
it instead of hard-linking it.

## Commands that open the store

`serve`, `storage gc`, `storage migrate-report-evidence`, `camera-reel import`
and `content repair-profile-snapshots` read the same five settings, as
variables or as `--storage-root-folder`, `--storage-content-dir`,
`--storage-item-files-dir`, `--storage-report-evidence-dir` and
`--storage-scratch-dir`. Run maintenance with the environment `serve` uses, so
it opens the same trees.

## Moving existing report attachments

1. Stop old evidence writers and disable destructive collection. Apply the
   additive schema migration and bind `STORAGE_REPORT_EVIDENCE_DIR` to the same shared directory on every
   `serve` replica and on the maintenance environment. A replica without it
   keeps writing attachments to the content tree, and answers 503 for an
   attachment another replica stored in the restricted tree. Do not restart
   old binaries after rows name the restricted tree. For rollback, keep the
   upgraded authorized reader until a verified reverse migration is available;
   switching the directory setting alone does not move rows or bytes back.
2. Run `catalyst storage migrate-report-evidence` and review its counts; it
   writes nothing without `--apply`. With `--apply` it copies each attachment
   still in the content tree, checks that the copy hashes to the recorded CID,
   and only then switches the rows naming it to the restricted tree, under the
   store lock. A missing, withheld or mismatched file stays where it is.
   Repeat until `candidates` is 0.
3. Run `catalyst storage gc` without `--delete` and check that it would remove
   only the old public copies. Then run it with `--delete`. A copy that a
   public record also names, such as a poster with the same bytes, stays in
   the content tree.

The blob copy of `tooling/migration` writes into the directory
`--content-dir` or `STORAGE_CONTENT_DIR` names, which must already exist, and
otherwise below `<root>/contents` (`--to <root>` or `STORAGE_ROOT_FOLDER`). It
reads no item-files or scratch override
([importer](../../../tooling/migration/README.md)).

## Operational requirements

They bind directories and nothing else:

- No file is moved, copied or migrated. Pointing an override at a new
  directory opens that directory as it is; an empty one serves no existing
  blob. Copy and verify the files before switching.
- The settings do not verify that a directory is a mount point, durable or
  shared between replicas. A missing directory is created, as
  `STORAGE_ROOT_FOLDER`'s are. Verify the backing mounts before enabling writes.
- These settings bind content, item files and upload scratch. They do not
  configure other durable stores or establish recovery guarantees.
- A gateway serving `/contents` from disk must mount the directory
  `STORAGE_CONTENT_DIR` names. Use `GATEWAY_CONTENT_DIR` on gateway versions
  supporting it; otherwise expose the tree as `<GATEWAY_STORAGE_ROOT>/contents`
  ([gateway settings](../../../infra/gateway/README.md)).

## Collection and file use

Content, Builder item files and bound report evidence have separate reference
catalogs. A private draft keeps its item-file copy; a public reference keeps
its content copy; an evidence row keeps the copy in its recorded tree. Missing
catalog columns refuse deletion. The periodic destination-staging sweep visits
every bound CID tree.

Before returning an internal gateway redirect, a content route records a
database pin that retains the file for at least 60 seconds. Scheduled and
immediate reference-based deletion honor the pin. If the pin cannot be
recorded within one second, the route sends the file through its open handle.
A gateway that first opens the path after the promised window can receive a
missing-file response. The pin does not promise indefinite reopening.

Run `catalyst schema migrate` before starting the new binary. The additive
object pass creates `ops.blob_handoff_pins`; no database reset is required.
Disable destructive collection during the upgrade until every process that
can delete files honors the new pins. An older process does not read them.

Peer snapshot downloads use `peer-snapshots` below the scratch root through
parsing and deployment. Their ownership locks, and those of entity uploads,
Worlds uploads and Builder videos, protect active work even when a process
pauses beyond the stale threshold. Cleanup preserves unrecognized entries and
uncertain ownership. Destination-staging ownership and total scratch capacity
remain requirements for the mounted-layout rollout.

## Generator work volumes

`GENERATOR_CONFINEMENT=off` (the default) preserves the configured baker
behavior. `GENERATOR_CONFINEMENT=strict` requires Linux Landlock ABI 3 or
newer, a supported ext4 or XFS block filesystem and a separate work volume for
the imposter baker. Set `IMPOSTER_BAKES_DIR` to an existing absolute directory
on that volume. Strict mode refuses a baker display wrapper. It refuses startup
when the work mount shares its filesystem with the configured blob trees,
uploads, caches or publications. Missing protected directories are checked
using their nearest existing ancestor; mount all final storage before starting
the node.

Profile pictures are drawn by the separate `catalyst profile-images` worker,
not by `serve`; it scales by its job backlog and keeps its render work in its
own container. It opens the blob store from the same `STORAGE_*` settings as
`serve` and stores pictures through the same store lock, so set the same
`STORAGE_*_DIR` values on both. `GENERATOR_CONFINEMENT` does not apply to the
worker's renderer; confining it is a follow-up.

Each caller keeps its existing ownership lock through execution, reading the
result and publication. The child and its descendants receive write access only
inside that claimed job directory (plus the selected GPU character devices).
HOME, TMPDIR and XDG paths point inside the job. Standard output and error are
drained continuously with at most 64 KiB retained per stream. A timeout or
cancellation kills the child process group; the abandoned-work collector cannot
claim the work while its owner holds the lock.

The mount-table and filesystem checks establish local separation, not the cloud
volume's configured capacity or expected physical identity. Before activation,
verify a fixed-size backing volume, production kernel support and replacement
behavior. These checks do not reserve capacity for uploads or bound the combined
use of upload spools, peer snapshots and caches. That admission policy and
shared-filesystem lock recovery remain deployment blockers under the
[node-volume decision](../../../docs/adr/2026-11-24-node-volume-layout.md).
