# A node computes the Genesis City manifest from its own rows

- Status: Accepted
- Date: 2026-12-04

## Context

The Genesis City manifest is one JSON document of three parcel lists, `roads`,
`occupied` and `empty`. An explorer that reads it treats `occupied` as the
whole city: it decides the terrain and which parcels wait for a scene. Places
(`decentraland/places`) computes it after every deployment and uploads it to
a storage bucket.

A daily copy can hide a newly occupied parcel for a day and assumes that
the node holds the same scenes as Places. Every posture needs a manifest
that reflects the scenes available here.

## Decision

A node computes the manifest from its own rows, in a leased job
(`explorer-world-manifest`) that runs every 15 seconds on one snapshot of the
database. A pass recomputes when the digest of its inputs changes, after a
pass that did not end current or empty, and at least every 5 minutes.

| List | Source |
| --- | --- |
| `occupied` | every parcel an active scene of the node's content points at (`content.active_pointers`, the scene pointers) |
| `roads` | `explore.road_positions` |
| `empty` | the city's fixed 92,598 parcels, less both |

The lists follow Places: a road scene's parcels are in both `roads` and
`occupied`, an occupied parcel outside the city is still listed, and no
denylist is read. Each list is sorted, which Places does not do, so equal
sets give equal bytes and the document's validator changes only when a
parcel does.

**Active scene pointers.** A Places import can add listings for scenes
this node does not hold. The catalogue may also lack a listing for a scene
the node holds. Sync and local deployments maintain active pointers for
every active Genesis scene parcel and an unpublish clears them.

**One owner of the row.** `explore.world_manifest` names the document
every process serves at `GET /world-manifest.json`. Only the leased
publisher writes that row. A second writer copying the Places upload
could replace a local deployment with another city's occupied set.
The node neither downloads that upload nor compares it with local data.

**A partial city is not published.** A list that is too short hides scenes,
so the job holds back:

- A node that syncs content computes nothing until its sync reports scenes
  ready.
- A node that reads content through from its peers on demand, with no sync,
  computes nothing: it holds only the scenes someone read.
- A manifest with under half the held one's occupied parcels is kept back
  for one hour of unbroken computation, then accepted. A pass that waits for
  content or fails breaks the hour, and it starts again.
- No occupied parcel is no manifest: nothing is written, a held one is
  removed after the same hour, and the route answers unavailable.

A node with no sync and no read-through publishes what it holds, since
nothing more is coming.

**Cache policy.** Each document is served with `Cache-Control: no-cache`
and its blob id as the `ETag`. A client asks before each use and an
unchanged manifest costs a 304. Any `max-age` would hide a newly occupied
parcel for as long as it lasted.

### Readers

| Reader | Reads it from | In this decision | Consequence | Approved by |
| --- | --- | --- | --- | --- |
| A client that resolves the manifest through the node | `GET /world-manifest.json` | Covered | The document reflects the scenes the node holds once publication is ready | |
| Decentraland's desktop explorer client, in its two Decentraland environments | A fixed storage location for each environment, which Places uploads to | Excluded: the node uploads nothing there | These clients keep the manifest Places computes. That part of Places cannot be retired, and #1605 stays open | Repository owner, 2026-12-04: the Places upload keeps running for now |
| The same client on a custom base domain | Nowhere: it skips the Genesis manifest | Not applicable | Unchanged: it asks for the scenes of every parcel in range and draws no terrain from a manifest | |
| This repository's explorer (`rendering/bevy-explorer`) | Nowhere: it only asks a world for its spawn parcel | Not applicable | None | |

The exclusion ends in two later steps, in this order: the node uploads its
computed manifest to the storage location, then the desktop client reads the
node.

## Consequences

- Every posture publishes the document independently of the explorer
  mirrors. A deployment, overwrite or unpublish reaches it at the next
  pass, or a minute after the previous change when that is later.
- A node waiting for scene readiness or operating with read-through alone
  can serve an existing document indefinitely. Without one it answers 503.
- The lists are in a different order from Places' document. A reader that
  depends on the order would differ; none is known.
- The shrink hold is counted in the memory of the process that holds the
  job's lease. A restart, a lease change, a pass that waits for content or a
  pass that fails starts the hour again. That includes a failure of the
  write that would accept the smaller manifest.
- The sync guard reads the configuration of the process that runs the job. In
  a fleet where that process does not sync while another one does, the job
  can publish before the sync finishes.
- A fleet with a configured downloader must stop all such writers before
  allowing native publication. Their leases are independent. A stored copy
  remains readable until the native publisher replaces or withdraws it.

See [World manifest workload](../../DATABASE.md#world-manifest-workload)
and the [publication and rollout guide](../../services/catalyst/docs/places.md#genesis-city-world-manifest).
