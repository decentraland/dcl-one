# ADR: Editor tools in the Creator Hub, starting with terrain

- Status: Accepted
- Date: 2026-12-07

## Context

Creators want to sculpt the ground of their scenes. Terrain is the first of several advanced
editing tools the Creator Hub's scene editor (`@dcl/inspector`) will gain; a level editor that
draws and bevels blocks is the next. Each needs pointer input in the viewport, previews while
editing, its own source data and saving with undo. A scene must keep working in every
Decentraland client (Bevy, Unity and the asset-bundle conversion), and the editor must work on
the older data-layer host that `@dcl/sdk-commands` bundles for the Bevy viewport.

A terrain component in the protocol, rendered by each client, would give clients a native
heightfield, but it needs a protocol change, an implementation in every client and a migration
for scenes already deployed. Baking to models needs none of that.

## Decision

Editor tools are a small framework in the inspector (`packages/inspector/src/lib/tools/`), and
terrain is its first tool.

1. **Tools bake to standard content.** A tool's output is files plus standard components
   (`GltfContainer`, `Transform`). It adds no runtime code and no protocol component, so a
   deployed scene never needs the tool. A tool that cannot meet this needs its own decision.
2. **A tool keeps its source data in the scene folder**, under `assets/<tool>/`. The baked
   models derive from it and can always be rebuilt.
3. **Viewports provide generic pieces only.** `IRenderer.tools` (`RendererToolSurface`) offers
   pointer rays, overlays, editor-only preview meshes and hiding entities. A tool works out its
   own hits against its own data.
4. **Built-in tools use a plugin-ready API.** A tool reaches the editor only through
   `ToolContext`: asynchronous, plain data, checked against a manifest (`id`, `version`,
   `apiVersion` and the files and components it may touch). Built-in panels are React
   components; everything else a tool does could run in a sandbox unchanged.
5. **A viewport that cannot host a tool says so.** Babylon implements the tool surface first. In
   Bevy the baked result shows and the tool's panel says sculpting needs the Babylon viewport.
6. **One edit is one undo step.** `ToolContext.commit` writes every file in one `importAsset`
   and then applies the component edits in one dispatch, inside the host's window that merges a
   file entry with the following CRDT changes.

A tool can be marked experimental. The editor then shows it only when the host lists its id in
the `experimentalTools` config parameter. Creator Hub passes `dcl.terrain` when the creator
turns on "Terrain tool" in the Experimental tab of its settings. Like the rest of that tab, the
toggle is shown and honoured only in non-production builds. A change reloads the open editor.

### Terrain

- **Source:** one file per parcel, `assets/terrain/src/<x>_<y>.bin`: a 33 × 33 grid of 16-bit
  heights at 0.5 m spacing and 1 cm steps (edge rows shared with the neighbour and kept equal),
  plus a 32 × 32 paint layer for later use. About 3 KB per parcel.
- **Settings:** `assets/terrain/terrain.json` (edge lock, edge slope, colour). It is a file and
  not an editor component, because older hosts drop components they do not know from the
  composite.
- **Output:** one model per parcel, `assets/terrain/chunks/<x>_<y>.<hash>.glb`, holding the
  visible ground (2,048 triangles) and an invisible collider named `terrain_collider` (512
  triangles). The visible mesh does not collide; the collider takes physics and pointer
  collisions. The name carries a hash of the content, so a changed chunk is a new file that
  every viewport reloads and undo can point back to.
- **Entities:** a locked `Terrain` entity with one locked child per parcel holding the
  `GltfContainer`. The tool finds its chunks by their file paths.
- **Limits:** heights stay between 0 and the scene's height limit, `log2(parcels + 1) × 20` m.
  With the edge lock on, the scene's outer border stays at 0 so the terrain meets its
  neighbours; borders between the scene's own parcels are free. Ground cannot go below 0.
- Chunk files that no component points to are deleted once per editor load, except on a WS
  host, whose undo history outlives the editor.

## Consequences

- Terrain works in every client with no client or protocol change.
- The ground is a mesh: no holes, caves or overhangs, and the walkable floor stays at 0.
- Each parcel adds a few kilobytes of source and about 50 KB of model to the scene's files and
  2,560 triangles to its counts.
- The source `.bin` files deploy with the scene until deployment leaves them out.

## Follow-ups

1. Paint layers with tiled textures, and a check of the baked terrain in Unity after
   asset-bundle conversion and in Bevy.
2. The tool surface in the Bevy viewport.
3. Dropping items onto the terrain, leaving source files out of deployment, creator docs and an
   end-to-end test.
4. Third-party tools: logic in a worker and panels in an iframe, talking only through
   `ToolContext` over the authenticated message transport; installs per user from a reviewed
   store or from a file marked unverified, with the manifest's permissions shown first; the
   tools a project's data comes from recorded in `.editor/project.json`; older `apiVersion`s
   kept working within a major version.
