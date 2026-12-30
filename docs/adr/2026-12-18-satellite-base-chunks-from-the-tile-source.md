# Satellite base chunks come from the tile source

- Status: Accepted
- Date: 2026-12-18

## Context

The map draws 64 base chunks, an 8 by 8 grid of 512 px JPEGs, under the satellite tiles at every zoom. The HUD's full map and minimap and the Shop's LAND map fetched them from a community repository on GitHub (`genesis-city/parcels`). Every other map image comes from the deployment: the tiles through Catalyst's `/satellite-maps`, the parcel layers from its own map service. So a deployment on its own tile source and bucket still depended on that host for the base layer. unity-explorer bundles the chunks in the player and fetches none.

## Decision

- The tile source publishes the chunks at `base/<version>/<col>,<row>.jpg` and names the set in its manifest as `"base": "<version>"`. The version names the content, so a changed set is a new version and every URL is immutable.
- Catalyst's `/satellite-maps/base/<version>/<col>,<row>.jpg` reads a chunk through, as it does a tile, but without a conversion: the upstream's JPEG as it is, in the same file cache, with the same read limits. It reads only the version the manifest names, and keeps nothing that is not a JPEG. `/satellite-maps/manifest.json` carries the upstream's `"base"`.
- The node can also hold a set of its own until the tile source names one: `SATELLITE_MAPS_BASE_SOURCE_URL`, a URL template with `{version}`, `{col}` and `{row}`, and `SATELLITE_MAPS_BASE_SOURCE_VERSION`, the set's version. While the tile source's manifest names no set, `manifest.json` advertises that version as `"base"` and the same route reads each chunk at the template's URL, into the same file cache. While the tile source's manifest names a set, the pinned one is not read; it is the fallback again whenever the held manifest names none (a restart while the tile source is down). The two must not share a version string, because both are kept under it. When the tile source is down and nothing is published on the node, the manifest answers 502 and clients keep the community's chunks, though the chunk route still serves the pinned set. The mirror posture names the community repository's chunks at one commit, `https://media.githubusercontent.com/media/genesis-city/parcels/{version}/maps/lod-0/3/{col}%2C{row}.jpg`, with that commit as the version; island and journey name none. The node refuses to start with a template that lacks the version or a place for the cell, or a template without a usable version.
- The HUD and the Shop read the manifest they already read for the tiles. A manifest that names a set puts the chunks at the node's route; one that names none, a tile source that is down, and a classic host without a node route keep the community's chunks. The first answer waits for the manifest, so a chunk never loads from the wrong place.
- Moving a deployment's tile source, or the PoC to a bucket of its own, changes the node's `SATELLITE_MAPS_UPSTREAM_URL` and publishes the staged folder there. No client changes.
- `tooling/satellite-base-chunks.py` stages the set from the community repository at a named commit and checks a node against it. Publishing the folder is the tile source owner's step.
- The pin is a commit, never a branch. The file cache keeps what it reads for a year and the manifest is the only signal that a set changed, so a branch that moves would show new images to nodes that had not cached them and old ones to the rest. The repository's history is unreviewed "Update" commits. A pin also gives a rollback, and it stays fetchable. Changing the pin is a deliberate edit of `SATELLITE_MAPS_BASE_SOURCE_VERSION`, which reads the new commit as a new set.

## Alternatives considered

- **Read them straight from the abgen CDN.** The Shop has no CDN base in its service table, and a classic host's CDN root has no such files, so each would need a fallback of its own. The node route is one place that both clients already know.
- **A chunk per image with an error fallback.** The Shop's imagery layer retries failed images by URL, so an image that changes its URL on failure fights that logic. Deciding from the manifest settles the URL before the image exists.
- **Derive them from the level-3 tiles.** A different capture at twice the bytes, and it would not remove a dependency a node does not already have.
- **Publish only, with no source on the node.** Every client keeps loading the 64 chunks from GitHub, 3.2 MB a session, until someone with bucket access publishes the set. A chunk that fails there stays blank until a reload, and the map has no other copy of it.
- **Follow the repository's branch.** The cache would hold the old image for a year, and the new one would appear only on nodes that had not read it yet.

## Consequences

- A node on the mirror posture serves the pinned set at once, so its clients stop reading the community repository from the browser once their manifest names it: the node reads each chunk once and every client gets it from the node's cache. The community repository is still a dependency of the node, at one request per chunk.
- A deployment on island or journey posture has no source, and gets its base layer from its own tile source once it publishes the set, and not before. Until then nothing changes for it.
- A manifest read adds a round trip before the first base chunk loads on a node-backed host. The tiles wait for the same manifest.
- `"base"` is a new optional key in a manifest that Unity reads from the CDN root. It reads `"sections"` only; the key is added to a deployment's own prefix.
