# Blob store directories

The node keeps blobs in two trees and spools uploads in a scratch root.
`STORAGE_ROOT_FOLDER` places all three by default:

| Directory | Default | Override |
| --- | --- | --- |
| Content tree (`<shard>/<cid>`) | `<STORAGE_ROOT_FOLDER>/contents` | `STORAGE_CONTENT_DIR` |
| Builder item-files tree (`<shard>/<cid>`) | `<STORAGE_ROOT_FOLDER>/item-files` | `STORAGE_ITEM_FILES_DIR` |
| Upload scratch root | `<STORAGE_ROOT_FOLDER>/tmp` | `STORAGE_SCRATCH_DIR` |

Each override is optional, takes an absolute path and selects only its own
directory; the others stay under `STORAGE_ROOT_FOLDER`. With none set, the node
opens the same paths it always has. The upload spools keep their names under
the scratch root: `content-uploads`, `worlds-uploads` and `item-videos`.
`UPLOAD_SPOOL_FOLDER` still overrides the content upload spool.

The three directories must not overlap: every command that opens the store
refuses two of them that are the same or one inside the other, so a content
route, the gateway alias or the collector cannot reach another tree's files. When
scratch is on another filesystem than a tree, storing a spooled part copies
it instead of hard-linking it.

## Commands that open the store

`serve`, `storage gc`, `camera-reel import` and
`content repair-profile-snapshots` read the same four settings, as
variables or as `--storage-root-folder`, `--storage-content-dir`,
`--storage-item-files-dir` and `--storage-scratch-dir`. Run maintenance
with the environment `serve` uses, so it opens the same trees.

The blob copy of `tooling/migration` (`blobs … --to <root>`) writes
below `<root>/contents` and reads no override. Import into that layout, then
copy and verify its content tree at the configured destination before switching
the serving node to it.

## Operational requirements

They bind directories and nothing else:

- No file is moved, copied or migrated. Pointing an override at a new
  directory opens that directory as it is; an empty one serves no existing
  blob. Copy and verify the files before switching.
- The settings do not verify that a directory is a mount point, durable or
  shared between replicas. A missing directory is created, as
  `STORAGE_ROOT_FOLDER`'s are. Verify the backing mounts before enabling writes.
- These settings bind content, item files and upload scratch. They do not
  configure other stores, change collection references or establish recovery
  guarantees.
- A gateway serving `/contents` from disk must mount the directory
  `STORAGE_CONTENT_DIR` names. Use `GATEWAY_CONTENT_DIR` on gateway versions
  supporting it; otherwise expose the tree as `<GATEWAY_STORAGE_ROOT>/contents`
  ([gateway settings](../../../infra/gateway/README.md)).
