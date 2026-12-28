# Retain stored satellite PNGs when retiring region downloads

- Status: Accepted
- Date: 2026-12-21

## Context

The HUD and Shop use [JPEG tiles](2026-12-18-satellite-base-chunks-from-the-tile-source.md)
at `/satellite-maps`. The public `/satellite/{z}/{x}/{y}` and
`/api/satellite/{z}/{x}/{y}` routes serve a different PNG pyramid.
The gateway routes requests and the web client defines a `satellite`
base URL. No active caller of the PNG pyramid was identified in the
repository or the Decentraland clients checked. External use and the
contents of custom stores remain unverified.

## Decision

Retire the optional downloader. Keep both PNG routes, the region index
and its blob references readable so operators can still serve stored
regions and roll back without restoring lost images. Preserve replica
reloads for restores. No job updates this index.

## Follow-up

Check route traffic and ask operators whether they still serve stored
regions. If no client needs the pyramid, retire both routes, the gateway
and client entries, the renderer and its caches together. Schedule removal
of the table and its blob references separately after the rollback period
and a backup check. Until then, the store must keep those blobs.
