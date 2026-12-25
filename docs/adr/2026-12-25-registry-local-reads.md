# The Registry's reads from the node's own rows

- Status: Accepted
- Date: 2026-12-25
- Supersedes: the reads without a metadata source in
  [2026-11-09](2026-11-09-registry-local-catalyst.md)

## Context

`asset-bundle-registry` was a cache in front of several content servers. A node
now holds the content, the Worlds scenes, the converted bundles with their
manifests and the conversion queue in one deployment, yet without an external
Registry it answered `/entities/active` with `[]`, and a client that reads its
scenes there saw an empty world.

## Decision

With no metadata source (`EXPLORER_REGISTRY_METADATA_SOURCE_URL`, else
`EXPLORER_REGISTRY_SOURCE_URL`, blank) Catalyst answers the Registry's contract
from its own tables. No setting, table or cache is added. A node with a source
forwards as before.

| Registry field | Read from |
| --- | --- |
| entity, `deployer`, `content`, `metadata` | `content.deployments`, or `worlds.world_scenes` with `world_name` |
| a platform `complete`, its `version` and `buildDate` | its live row in `ops.asset_bundle_manifests` |
| a platform `failed` | `ops.abgen_conversion`, else `pending` |
| `lods` | the three published levels in `ops.file_publications` |
| `/queues/status` | the unfinished rows of `ops.abgen_conversion` |

An entity is served when mac and windows are both stored. Until then the newest
complete deployment it replaced is served as `fallback`. The holding rule keeps
that deployment's bundles for up to seven days while its successor has not both
manifests. `GET /entities/status` verifies the signed request here.

A stored manifest means every file it lists is published, so the bundle store
must accept what the producer wrote. Two rules follow from the 25,974 files the
manifests of a test network's active entities list, all found under them:

- `dcl` is a directory the converter lists among the files; it is skipped.
- Bundles before v25 are at `v<n>/<file>`, not under `assets/` or the entity.
  They are recorded and retired as the shared bundles they are.

## Differences from the Registry

- `buildDate` is the manifest's `date`; the Registry used the time of the
  conversion event, seconds later.
- `webgl` always reads `pending` with an empty version. The Registry kept old
  values for a platform it no longer converts.
- A world's scene has no fallback: the Worlds catalogue keeps no replaced scene.
  A republished world shows its new scene once converted.
- The status of a replaced entity is `pending` once its bundles are retired.

## Consequences

A node must hold the manifests of its active entities before its source is
blanked, or those entities disappear for clients. Requesting
`/ab-cdn/manifest/<id>_<platform>.json` for a held entity stores the manifest
and its files; `/asset-bundle-registry/entities/status/<id>` then reads
`complete`. New deployments are stored by the conversion job.
