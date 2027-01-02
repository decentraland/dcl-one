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
forwards as before, except for the status of an entity the source does not know
([2026-11-09](2026-11-09-registry-local-catalyst.md)). A read is bounded by a
slot, a short statement timeout and, without a world, 10,000 pointers.

| Registry field | Read from |
| --- | --- |
| entity, `deployer`, `content`, `metadata` | `content.deployments`, or `worlds.world_scenes` with `world_name` |
| a platform `complete`, its `version` and `buildDate` | its live row in `ops.asset_bundle_manifests` |
| a platform `failed` | `ops.abgen_conversion`, else `pending` |
| `lods` | the three published levels in `ops.file_publications` |
| `/queues/status` | the unfinished rows of `ops.abgen_conversion` |

An entity is served when mac and windows are both stored. Until then the newest
complete deployment it replaced is served as `fallback`, decided for each
deployment alone, so the answer for a parcel does not depend on the others in
the request. A scene unpublished here is never one and ends the search: its
parcels were left empty. The holding rule keeps that deployment's bundles for up
to seven days while its successor has not both manifests, or, where the content
history prune is on, until it removes the replaced row
(`CONTENT_HISTORY_PRUNE_GRACE_HOURS`), if sooner.

A world's scenes are the ones its manifest lists parcels of: the worlds core
decides both (its own scenes, an unblocked world, a name not on the deny list).
A world held only as a mirrored copy has an empty manifest and no scenes here.
`GET /entities/status` verifies the signed request here.

Clients learn of entities here, so nobody requests the manifests of one that is
missing. A leased job, `ab-cdn-store-active`, reads the manifests of active
entities that have not both from the sources `/ab-cdn` asks
(`ABGEN_UPSTREAM_AB_CDN`, then `ABGEN_RESULT_CDN`) and publishes them the same
way: the last day's every two minutes, all of them every six hours, one at a
time. It covers an entity synced from another node and a conversion of this one
whose publication failed. It runs only without a metadata source, and not with
`AB_CDN_STORE_ON_REQUEST=false`.

A stored manifest means every file it lists is published, so the bundle store
must accept what the producer wrote. Three rules follow. The last two come from
the 25,974 files the manifests of a test network's active entities list, all
found under them:

- A success that lists no files is stored. The producer writes it for an entity
  with nothing to convert, and the Registry serves that entity as converted.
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

A node stores the bundles of every active entity its sources have converted: 12
GB for the 2,485 of that test network. Until the job's first pass ends, the
entities without stored manifests are missing for clients, so a node that turns
its source off first requests `/ab-cdn/manifest/<id>_<platform>.json` for them;
`/asset-bundle-registry/entities/status/<id>` then reads `complete`.

The job converts nothing. An entity no source has converted is served only as
its `fallback`, then not at all. This node converts what it publishes itself,
with `ABGEN_LAMBDA_FUNCTION` and `ABGEN_RESULT_CDN` set; a scene synced from
another node needs one of the two sources to hold that node's conversions.
