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
   pointer rays, overlays, editor-only previews and hiding entities. A viewport previews either
   raw meshes or model files, and says which (`preview`). A tool works out its own hits against
   its own data.
4. **Built-in tools use a plugin-ready API.** A tool reaches the editor only through
   `ToolContext`: asynchronous, plain data, checked against a manifest (`id`, `version`,
   `apiVersion` and the files and components it may touch). Built-in panels are React
   components; everything else a tool does could run in a sandbox unchanged.
5. **Both viewports host tools.** Babylon draws previews as raw meshes. Bevy runs the engine
   in an iframe, where a scene can draw only primitives and model files, so its tool surface
   splits three ways: the editor agent scene streams the ray under the pointer and draws
   overlay lines as thin boxes over the editor bus; the page reads button presses from the
   engine iframe's DOM, so a release the engine misses cannot leave a stroke running; and
   previews are model files (`preview: 'model'`) shown on the tool's entities through editor-only
   engine writes. A tool writes those files with `files.writeUntracked`, outside the undo
   history, and deletes them with `files.removeUntracked` once they are no longer shown. A
   viewport with no tool surface still shows the baked result, and the tool's panel says
   editing needs another viewport.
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
  plus a 32 × 32 grid of paint bytes, one per 0.5 m cell, naming its layer. About 4 KB per
  parcel. Heights are rounded to 1 cm before a bake, so a chunk baked while editing equals the
  one baked after a reload.
- **Settings:** `assets/terrain/terrain.json` (edge lock, edge slope and the paint layers: up
  to four, each an id, a name and a texture). It is a file and not an editor component,
  because older hosts drop components they do not know from the composite.
- **Paint layers:** each layer is a tiled texture in `assets/terrain/chunks/textures/`, one
  tile every 4 m, so the pattern runs on across chunk borders. New terrain starts with a
  starter set of four (grass, dirt, rock, sand), written into the scene when first used.
  Textures sit under the chunk folder because models name them by a path without `..`, which
  older Bevy builds cannot resolve.
- **Output:** one model per parcel, `assets/terrain/chunks/<x>_<y>.<hash>.glb`, holding the
  visible ground (2,048 triangles, one primitive per paint layer it uses, all sharing one set
  of vertices) and an invisible collider named `terrain_collider` (512 triangles). The visible
  ground carries its shading as vertex colours from a fixed sun with hollows darkened, because
  scene lighting differs between clients and a flat-lit heightfield reads as a flat sheet. A
  vertex's shade depends on its neighbours, so an edit rebakes the parcels within one vertex of
  it. The visible ground sits 3 cm above the heights, so ground flat at 0 does not lie on a
  viewport's own floor and flicker between the two; the collider stays at the heights. The
  visible mesh does not collide; the collider takes physics and pointer collisions. The name carries a hash of the content, so a changed chunk is a new file that
  every viewport reloads and undo can point back to.
- **Entities:** a locked `Terrain` entity with one locked child per parcel holding the
  `GltfContainer`. The tool finds its chunks by their file paths.
- **Limits:** heights stay between 0 and the scene's height limit, `log2(parcels + 1) × 20` m.
  With the edge lock on, the scene's outer border stays at 0 so the terrain meets its
  neighbours; borders between the scene's own parcels are free. Ground cannot go below 0.
- Chunk files that no component points to are deleted once per editor load, except on a WS
  host, whose undo history outlives the editor.
- **Preview in Bevy:** during a stroke the tool bakes each changed parcel at most every 150 ms,
  with heights rounded as for saving, writes the chunk and shows it on that parcel's entity.
  When the stroke is saved, the entities show their saved chunks again and the tool deletes the
  preview files that neither the scene nor an undo step uses. Fill has no preview.

## Consequences

- Terrain works in every client with no client or protocol change.
- The ground is a mesh: no holes, caves or overhangs, and the walkable floor stays at 0.
- Each parcel adds a few kilobytes of source and about 65 KB of model to the scene's files and
  2,560 triangles to its counts; the layer textures are shared by every chunk.
- The baked shading is fixed: it does not follow a scene's own lighting or time of day.
- The source `.bin` files deploy with the scene until deployment leaves them out.
- In Bevy, a stroke writes up to one chunk file per changed parcel every 150 ms, and the
  preview lags the brush by the engine's model load. If the editor closes mid-stroke on a WS
  host, that stroke's preview files stay in the scene folder, because the load-time cleanup
  skips that host.

## Follow-ups

1. A check of the baked terrain in Unity after asset-bundle conversion.
2. Dropping items onto the terrain, leaving source files out of deployment, creator docs and an
   end-to-end test.
3. Third-party tools: logic in a worker and panels in an iframe, talking only through
   `ToolContext` over the authenticated message transport; installs per user from a reviewed
   store or from a file marked unverified, with the manifest's permissions shown first; the
   tools a project's data comes from recorded in `.editor/project.json`; older `apiVersion`s
   kept working within a major version.
