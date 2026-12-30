# ADR: Editor tools in the Creator Hub, starting with terrain

- Status: Accepted
- Date: 2026-12-07

## Context

Creators want to sculpt the ground of their scenes. Terrain is the first of several advanced
editing tools the Creator Hub's scene editor (`@dcl/inspector`) will gain; Blocks, which draws
and bevels blocks, is the next. Each needs pointer input in the viewport, previews while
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
   its own data. It can show a CSS cursor (`setCursor`). Both viewports set it on the element
   around the canvas, for the canvas to inherit: Babylon scenes clear the canvas's own cursor on
   every pointer move, and the Bevy engine hides it there while the camera turns.
4. **Built-in tools use a plugin-ready API.** A tool reaches the editor only through
   `ToolContext`: asynchronous, plain data, checked against a manifest (`id`, `version`,
   `apiVersion` and the files and components it may read or touch). Built-in panels are React
   components; everything else a tool does could run in a sandbox unchanged. A tool shows its
   controls in the side panel (`Panel`) or over the viewport (`Overlay`); a tool with an
   overlay keeps the side panel closed while it runs, and its overlay hides while the scene
   runs. Overlays share their parts (`components/EditorTools/shared`): the strip of tools, the
   card beside it, hints, notices, the budget gauge, the label at the pointer and the list of
   shortcuts.
5. **Both viewports host tools.** Babylon draws previews as raw meshes. Bevy runs the engine
   in an iframe, where a scene can draw only primitives and model files, so its tool surface
   splits three ways: the editor agent scene streams the ray under the pointer and draws
   overlay lines as thin boxes over the editor bus, once per engine update, and hides and
   reuses the boxes instead of removing them; the page reads button presses from the
   engine iframe's DOM, so a release the engine misses cannot leave a stroke running; and
   previews are model files (`preview: 'model'`) shown on the tool's entities through editor-only
   engine writes. A tool writes those files with `files.writeUntracked`, outside the undo
   history, and deletes them with `files.removeUntracked` once they are no longer shown. A
   viewport with no tool surface still shows the baked result, and the tool's panel says
   editing needs another viewport.
   An engine that has the editor-only live mesh command draws raw meshes too
   (`preview: 'mesh'`), described in the next item.
5a. **Live meshes in Bevy go straight to the engine console.** `/editor_mesh` (engine crate
   `scene_inspector`, `editor_mesh.rs`) creates, replaces and removes a mesh by id: positions,
   optional normals, vertex colours and texture coordinates, and parts that each have their own
   texture, roughness, colour and sides, taken from the material the bake writes for them, so the
   live mesh and the saved model look the same. The meshes belong to the editor alone: they are never pickable,
   never collide, are not entities of any scene and are never saved. The wire format lives in
   `@dcl/inspector-bevy-protocol` with a version number (`EDITOR_MESH_VERSION`) and a size
   limit for each message, which both sides check. The page sends the command over the
   engine's console, not through the editor agent, so a mesh does not pass through a scene's
   frame. The tool surface asks `editor_mesh version` when it connects and after the engine
   reboots: an engine that does not answer the version it knows leaves the surface on model
   previews, as before. Each id has one command in flight at a time; a newer mesh replaces
   one still waiting, so a slow engine skips frames instead of queueing them.
   A live mesh gives way to the saved model when the engine shows it: `/model_ready <entity>
   <src>` (`model_ready.rs`) answers once the entity's model for that file is loaded and
   processed, or fails when it cannot load or after a timeout. Until then the entity would
   still show its model from before the edit. An engine without the command gets the surface's
   usual swap time (`modelSwapMs`).
5c. **Copies of a scene model are drawn live by id.** `RendererToolSurface.setInstances` puts,
   changes or removes a set of copies under an id the tool owns: one model file of the scene and
   a transform in scene space for each copy, keyed by a number the tool chooses, so a change
   carries only the copies that moved, came or went. `instancing` says whether the viewport
   draws them; a tool that finds it false keeps its baked models, as before. The copies belong
   to the editor alone: never pickable, never colliding, never saved. Nothing in the capability
   is about terrain, so Blocks can repeat props the same way.
   In Bevy it is the editor-only console command `/editor_instances` (engine crate
   `scene_inspector`, `editor_instances.rs`): `put`, `patch`, `remove`, `clear`, `state` and
   `version`, with a binary payload of 44 bytes per copy whose layout, version number
   (`EDITOR_INSTANCES_VERSION`) and limits (4 MB, 16,384 copies a set, 256 sets) live in
   `@dcl/inspector-bevy-protocol`. The engine loads the model once with the scene model loader's
   own settings and keeps a template of it: each mesh primitive at its node's place, its mesh
   made drawable and its material converted as a scene model's is, collider and trigger nodes
   left out. Each copy is an entity under the set's root, under the scene's root, whose children
   share the template's meshes and materials, so Bevy batches the copies into instanced draws.
   The tool surface asks `editor_instances version` as it does for live meshes, keeps what it last
   sent for each id and sends the newest state as a patch after the command in flight.
   In Babylon each set clones the model's meshes once and draws every copy as a thin instance.
5d. **One entity of a scene can be shown alone.** In Bevy it is the editor-only console command
   `/editor_isolate <entity> [timeout_ms]`, and `/editor_isolate off` (engine crate
   `scene_inspector`, `editor_isolate.rs`). The main camera then draws the entity and what
   hangs from it on a plain colour, in its own place, by a fixed light: no scene around it, no
   landscape, sea, sky, avatars, fog or scene post-processing, and no effect at the edge of the
   scene's parcels. The system scene (grid, handles) and the editor's own meshes stay in view,
   the pointer passes through what is not shown, and so do the system scene's raycasts while
   the scene is pinned (`/set_scene`), as the editor's always is. What is not shown counts as
   out of proximity range and is silent, a live stream apart. Texture cameras keep drawing the same things, by the
   fixed light, without the scene's lamps, and with the entity whole at the edge of the scene's
   parcels. Nothing in the scene's data changes. The view is one render layer that the entity's
   parts gain beside the layers they have, so one rule leaves everything else out. A lamp in
   view has that layer only: a lamp takes shadows from every mesh it shares a layer with, so it
   would otherwise show the shadows of what is out of view. `off` gives each part its own
   layers back. The command answers once every model under the entity has loaded or failed and
   that frame has been presented, or at the timeout, with the number of models, failed ones and
   ones still loading. `off` answers once the scene has been presented again, or at once when
   nothing is shown alone. When the scene reloads the view stays plain until the next command.
5b. **The terrain's maths runs in a worker.** A `TerrainEngine` (`tools/terrain/engine.ts`)
   holds its own copy of the height and paint field and answers preview, bake, triangle count,
   usage and height sample requests; it runs in a web worker (`public/terrain-worker.js`,
   bundled by the inspector's `build.js`), or in the page when workers are not available or
   the worker fails. The session sends it the parcels a brush changed before each request, as
   transferred typed arrays, so a request sees every edit made before it and a save bakes the
   field as it was when the stroke ended. Brushing stays on the page; the effective field
   (slope rules and covers) is kept up to date only around the changed parcels.
6. **One edit is one undo step.** `ToolContext.commit` writes every file in one `importAsset`
   and then applies the component edits in one dispatch, inside the host's window that merges a
   file entry with the following CRDT changes. A commit removes no model file: the one it
   replaces stays on disk, so an undo can point back at it (see the terrain section).
7. **A tool can give the editor ground to place items on** (`EditorTool.ground`): its height at
   a point and where a ray meets it, from the tool's own data, in scene coordinates. Dropping an
   item from the asset panel puts it on the nearest ground under the pointer, and the free move
   tool keeps a dragged item on the highest ground under it, in both viewports. Where no tool
   has ground, both work as before, at height 0 and at the item's own height. The arrow and
   plane handles keep the height the creator gives an item. The ground module
   (`lib/logic/ground.ts`) has no dependencies, so the Bevy page bridges can use it.
   While any tool is on, the ground of every tool counts, since the scene shows a terrain whether
   or not its tool is on. A tool with the `ground` permission can ask for the ground too
   (`ToolContext.ground`), without knowing which tool it comes from; it also tells a hole from a
   place that has no ground.
8. **A tool can hand the viewport back to the editor while it stays open** (`EditorTool.arrange`).
   The editor's gizmo buttons then work beside the tool's own, and one of them all is in use at a
   time: pressing a gizmo starts the hand-over, and picking one of the tool's ways to work ends
   it. A tool with the `selection` permission reads and sets which entities the editor has selected
   (`ToolContext.selection`), so what was picked in one stays picked in the other. A tool without
   `arrange`, such as the terrain tool, still closes when an entity is selected.

A tool can be marked experimental. The editor then shows it only when the host lists its id in
the `experimentalTools` config parameter. Creator Hub passes `dcl.terrain` when the creator
turns on "Terrain tool" in the Experimental tab of its settings, and `dcl.blocks` for "Blocks
tool". Each toggle is in every build, production releases included, and is off by default. A
change reloads the open editor. The host's list is the only gate: a page that loads the published
inspector with `experimentalTools` in its address gets the tool, as with any other config
parameter. Nothing it saves needs the tool to open, play or deploy.

The editor fixes this work needed apply with every tool off, since they are fixes of the editor
itself: the Bevy editor's Stop puts the player back on the spawn point once the scene's models
stand, a model whose file the dev server listed late loads once it is there, and the free
gizmo keeps an item's height above the ground. The terrain tool's own look, the dimmed sky on
its water, applies only to its water models (`assets/terrain/chunks/water-*.glb`).

The tools' pictures (presets, textures) are files beside the bundle
(`public/editor-tools/`), loaded when a panel shows them, not data in the bundle.

### Terrain

- **Source:** one file per parcel, `assets/terrain/src/<x>_<y>.bin`: a grid of 16-bit heights
  in 1 cm steps (edge rows shared with the neighbour and kept equal) and one paint byte per
  cell naming its layer. The header gives the grid: 0.5 m (33 × 33 heights) or 0.25 m
  (65 × 65). Changing the grid resamples every parcel as one undo step. Heights are rounded to
  1 cm before a bake, so a chunk baked while editing equals the one baked after a reload.
  Version 3 keeps flags above the layer in each cell byte (painted by hand, hole, locked, open
  hole) and
  lists optional planes after a 20-byte header: a tint colour per height sample and a grass
  density per cell. A parcel without them stays as small as before. Versions 1 and 2 still load;
  their cells with a layer other than the first count as painted by hand, so they look the same.
- **Settings:** `assets/terrain/terrain.json`: edge lock and slope, grid size, mesh detail, the
  paint layers (up to eight, each an id, a name, a texture and a soft-edge width), the scatter
  models and the water bodies. It is a file and not an editor component, because older hosts
  drop components they do not know from the composite. Older files load with defaults.
  Version 3 adds each layer's rule, colour, roughness and cover; colour variation; cliff
  texturing; hole wall depth; grass; the creator's stamps; each water body's depth colours; and
  each scatter model's weight, turn, tilt and scale ranges. Every save also writes a random
  `revision`. An undo or redo of a change to the settings alone touches no component, so the
  inspector tells open tools after every undo or redo, on either host, and the panel reloads
  the file when its revision changed.
- **Paint layers:** each layer is a tiled texture in `assets/terrain/chunks/textures/`, one
  tile every 4 m, so the pattern runs on across chunk borders. New terrain starts with grass,
  dirt, rock and sand. A layer's border wanders along a noise line up to its soft-edge width
  (0 to 2 m) instead of following the grid; the line splits the ground's own triangles, so the
  ground stays opaque and every client draws it the same way. Textures sit under the chunk
  folder because models name them by a path without `..`, which older Bevy builds cannot
  resolve.
- **Creator textures:** the panel gives a layer its own texture, picked from the scene's images
  or imported from a file; renames a layer; and adds or removes layers. A texture must be a PNG
  or JPEG with each side a power of two of at most 1,024 pixels, the creator docs' rule for
  scene textures. The tool copies the image to `<layer id>-<content hash>.<png|jpg>`, so undo
  can point back to the old one, and rebakes the parcels painted with that layer in the same
  undo step. A removed layer's cells take the first layer and later layers move down one.
- **Automatic paint:** a layer may carry a rule, a slope range and a height range. A cell not
  painted by hand takes the last layer whose rule it matches, else its stored layer, so rock
  follows cliffs as they are sculpted. The Auto swatch hands painted cells back to the rules.
- **Tint and variation:** a tint brush stores a colour per height sample; colour variation is
  low-frequency noise over the whole terrain, on for new terrain (strength 0.4, 24 m patches)
  and darker on steep ground, up to 2.2 times as strong on cliffs. Both multiply the ground's
  vertex colours, so they cost no texture. Vertices where the tint changes are kept like paint
  borders.
- **Breaking up repeats:** the ground is split into large noise patches (about 14 m), and each
  patch turns and shifts its texture coordinates by one of three fixed amounts, so a texture's
  repeat does not line up across a slope. Only the vertices on a patch edge are copied, which
  adds about 1% to a chunk file; it adds no texture or material. The edge between two patches
  is sharp and follows the mesh's triangles, because a baked opaque model cannot blend two
  textures without a see-through material; the colour variation hides most of it. New terrain
  has it on; terrain made before keeps it off until the creator turns it on.
- **Layer material:** each layer has a colour multiplier and a roughness. "Make wet copy" adds a
  layer with the same texture, darker and shinier. A layer used in a chunk is one material.
- **Cover:** a layer may lift the ground it covers by up to 0.5 m, thinning out above a slope,
  for snow or sand. The lift eases in over the layer's soft edge, and the collider, scatter,
  grass and water use the lifted ground. Snow and Sand presets add such a layer, and a layer's
  cover can be switched between none, snow and sand in one undo step. "Paint from image…"
  paints a layer where a greyscale picture is lighter than a threshold, stretched or cropped
  to the scene, in one undo step.
- **Cliff texturing:** with it on, each face takes its texture from above or from the side
  that faces it most, so cliffs do not stretch it. The ground's slope over 1.5 m each way
  decides, not the face alone, so the texture does not flip triangle by triangle on rough
  ground; a face within about 12° of vertical, such as a hole wall, always takes it from the side. New terrain has it on; terrain made before
  keeps it off until the creator turns it on. Cliff faces tile their texture every 8 m, turned
  a little against each axis, and shade it with large-scale noise, so the repeat does not show.
- **Holes:** a sculpt mode marks cells as holes, and the ground and its collider are cut along
  a smooth outline traced over those cells (marching squares): a lone hole cell is a diamond, a
  diagonal row of them a straight slanted edge, and two holes that touch only at a corner keep
  the ground between them. The cut runs at the cell's full resolution near a hole in both
  meshes; parcel seams still meet. Optional walls (0 to 4 m) hang from that outline in the
  cell's layer, in both meshes. Holes get no scatter, grass or water. The visible mesh closes
  each hole from below with a black floor cut to the same outline, at least 1 m under the rim
  and kept under the foot of the walls on a slope, with black sides from the walls down to it,
  so a hole reads as dark in every client instead of showing the engine's floor; the collider
  has neither. The hole brush has a dark floor option, on by default: with it off, the cells it
  cuts are open holes, which get neither floor nor sides, so a cave the creator places below
  shows through. Cutting over a hole again sets its floor; a cut ground cell at the outline is
  open only when every hole beside it is. Readers that predate the open flag draw the floor.
- **Masks:** sculpt, paint and scatter can be limited to a slope range taken at the stroke's
  start, and scatter to some layers. Cells painted as locked keep their heights, paint and
  copies; their border is drawn in the viewport. Masks are editor-only. Erasing scattered
  copies follows only the lock, so it removes every unlocked copy under the brush.
- **Sculpt additions:** Flatten takes a typed height; an axis lock (X or Z) keeps a stroke on
  one line through its start. Stamp (key `6`) presses a greyscale shape, built in or the
  creator's own image kept in `assets/terrain/src/stamps/`, to raise, lower or raise to a height,
  with rotation and jitter.
- **Heightmap export:** Generate writes `assets/terrain/src/heightmap.png`, a 16-bit greyscale
  PNG of every height sample over the scene, with its height range in a text chunk, and offers
  it as a download. Importing it fills that range in by itself, so the round trip is exact.
- **Overlays:** a View menu draws slope colours and contour lines and shows a readout of the
  height, slope, layer and room under the height limit at the pointer. They are editor-only
  meshes (in Bevy, an extra node of the preview model) and never reach the scene.
- **Output:** one model per parcel, `assets/terrain/chunks/<x>_<y>.<hash>.glb`, holding the
  visible ground (one primitive per paint layer it uses, all sharing one set of vertices) and
  an invisible collider named `terrain_collider`. Both are simplified on the height grid
  (right-triangulated irregular networks): the visible ground within the panel's mesh detail
  (Exact, Balanced 2 cm, Light 6 cm); near a paint border Exact keeps every vertex, while
  Balanced and Light keep the vertices of a 0.5 m and a 1 m lattice, aligned over the scene,
  so a soft border wanders along larger triangles and a hard border (no soft edge) keeps
  every vertex and its paint never spills (tint changes keep the same lattice); the collider
  within 5 cm and no finer than 1 m. The edge vertices of two neighbouring parcels are the
  union of both sides' picks, so seams stay closed. The ground uses a fully rough lit
  material with its real normals, so each client lights it as it lights the rest of the scene;
  vertex colours only darken hollows a little. The visible ground sits 3 cm above the heights,
  so ground flat at 0 does not flicker against a viewport's own floor; the collider stays at the
  heights and takes physics and pointer collisions. The name carries a hash of the content, so
  a changed chunk is a new file that every viewport reloads and undo can point back to.
- **Sculpting:** Raise, Lower, Smooth, Flatten (to a height picked where the stroke starts or by
  Alt+click) and Ramp (two clicks), with a choice of falloff. Shift inverts and Ctrl smooths
  while held; `[` `]` change the size and Shift with them the strength; number keys pick a tool;
  Esc cancels a ramp or a preview.
- **Generate:** Hills (seeded noise), a heightmap image (16-bit PNG read exactly, other images
  at 8 bits; black and white mapped to two heights; stretched or cropped; optional blur), and
  presets for new terrain. Each previews live in the viewport and is one undo step when applied.
  While a preview is open, scattered copies and water are hidden, and they come back when it is
  applied or cancelled: following each slider move would rebake every scatter model. A heightmap
  also shows the result from above, sampled from the heights that applying writes, so a crop or a
  stretch reads exactly as it lands.
  "Raise base level" lifts all the ground, and optionally the scene's items, so creators can
  dig down to 0: every parcel's physics floor is at 0 and nothing below it is walkable.
- **Water:** a click floods the hollow under the pointer up to where it would spill over the
  scene's edge or onto an unowned parcel. Where no hollow holds water, the click puts open water
  0.5 m over the ground there: it covers all the connected lower ground and stops flat at the
  scene's border, as the Island preset's sea does. It is refused where water already covers the
  point, since a second sheet would lie over or under the first. A hollow can still be filled
  higher than the water in it. Where bodies overlap, only the highest gets a model: the lower ones
  stay in the settings, the panel says that other water covers them, and they show again when the
  water over them is lowered or removed. A body fills from one saved
  point; when an edit raises the ground over that point (a layer's cover included), or the scene
  loses its parcel, the point moves to ground the body still covers, so an island doesn't remove
  the sea around it. The session keeps these moves and applies them again at every save, since
  queued work may write back settings it read earlier. Before the click, the pointer shows the
  outline that click would fill and its level; one pass from the scene's edges gives every
  point's spill level, so hovering stays cheap. Each body bakes to
  `assets/terrain/chunks/water-<id>.<hash>.glb`: flat rectangles at its level, a see-through
  material in one of three styles with a shared tiling normal map, and no collider, so avatars
  wade through it. Its origin is the body's centre, so clients sort it against other
  see-through models. Bodies are rebaked whenever the ground under them changes. A body's colour
  and see-through amount go from a shallow to a deep colour over a depth the creator sets, on a
  1 m grid along the shore and large rectangles where it is deep. The Babylon viewport dims the
  sky that the water materials reflect to a quarter, because its sky is far brighter than
  Explorer's and would wash the water out to white. The three styles differ in colour, depth colours,
  see-through amount and roughness: Lake is deep blue, Tropical clear turquoise and Swamp
  murky olive. The same model carries the moving ripple layers and their loop (see Consequences).
- **Scatter:** one model per parcel and scattered model,
  `assets/terrain/chunks/scatter/<x>_<y>-<model>.<hash>.glb`, repeating the source model's node
  tree once per copy while storing its meshes, materials and images once, so each copy costs only
  its triangles and the scene gains one entity per parcel and model. Copies stand on the ground
  as it is when baked, so they follow later sculpting. Only still models can be scattered;
  rigged or animated ones are refused. A copy keeps its model's reach inside the scene, counting
  its height when the copy leans with the slope. Opening the tool once per session removes copies
  that reach outside the scene, as one undo step, and says how many it removed.
  Models come from the scene or from the asset packs' Nature category, which the tool imports
  through the `catalog` manifest permission (`ToolContext.catalog`).
  The brush picks among the ticked models by weight; each copy stores its tilt, and the scatter
  file keeps 28 bytes per copy (version 1 files still load). Each model has a water setting:
  avoid water (the default), anywhere, only in shallow water (up to 0.8 m deep, on the bed),
  only at the shore (water up to 0.3 m deep and dry ground up to 1.5 m from it), or floating on
  the surface of any water. The brush places no copy where the setting does not fit, and the
  bake leaves out stored copies where it no longer fits, so adding, raising or removing water
  rebakes the scatter and grass of the parcels it touches. Models saved with the older avoid
  water switch read as avoid water or anywhere. The Nature category has reeds, lily pads,
  rocks and logs for these settings.
  A dab places copies the next frame. While a stroke runs, each (parcel, model) pair it changes
  is drawn as live copies (item 5c) where its bake would place them, and the pair's baked model
  is hidden, so placed copies show and erased ones go at once. On release only the changed
  pairs are baked again, in one undo step; the live copies stay until the viewport shows the
  new baked model (`whenModelShown`), so nothing pops. A held brush fills its circle over half
  a second, a fast drag lays dabs half a brush width apart, only the brush's own models count
  toward its density, and copies of other models keep a clearance of 0.3 of the two copies'
  reach, so ferns fill in under trees.
- **Grass:** a brush paints grass density on the layers grass grows on. Each parcel with grass
  bakes to `assets/terrain/chunks/grass/<x>_<y>.<hash>.glb`: crossed-quad tufts, four triangles
  each, with one alpha-masked material on `chunks/grass/grass-card.png`, no collider, and the
  ground's tint at their base. A per-parcel triangle budget (default 1,000, up to 5,000) thins
  the tufts evenly instead of dropping some areas. Grass avoids water as scatter does, on by
  default. Each layer grass grows on may have its own grass colour, carried in the tufts'
  vertex colours; the others use the scene's grass colour.
- **Entities:** a locked `Terrain` entity with locked children holding the chunks, scatter and
  water models, found by their file paths. Scatter and water models do not collide. The entity
  tree reads the root's children from the editor's `Nodes` component; when the saved component
  has no entry for the root, the editor adds one on load, holding every entity no other entry
  lists, and saves it.
- **Controls over the viewport:** a vertical toolbar of Sculpt, Paint, Scatter, Water, Biome
  and Generate, then View, settings and close. Each tool shows a card of its main controls as
  pictures (brushes, texture swatches, model thumbnails, water spheres, preset pictures) with
  size and strength; a "More settings" row under each card opens every other setting the tool
  has in place, and carries a dot while it is closed and any of them differs from what a new
  terrain starts with. The panel stops above the gauge; under the card's pictures it scrolls.
  The settings menu holds
  edge lock, mesh detail, grid size and removal. A small ring shows the terrain's triangles
  against 10,000 per parcel, and turns amber near the limit and red past it; it opens the full
  meter (ground and scatter apart, textures, materials, height). Nothing is blocked past the
  budget. A scene with no terrain shows a gallery of starting landscapes: picking one creates it.
  Errors and notices show as small notes beside the toolbar; passing ones go by themselves.
  Pointing at a brush, layer, model or preset shows a picture of what it does. Holding B over
  the viewport sizes the brush by moving the pointer, Shift+B its strength (S and D fly the
  camera); a label at the pointer shows the value, and holding `?` lists the shortcuts.
- **Biome brush:** one stroke paints a biome's texture layer, grows grass where it has grass,
  and scatters its asset-pack Nature models, each picked by the biome's weight; Shift clears
  its grass and models. Forest, Meadow, Beach, Snow and Swamp. Picking a biome the first time
  adds its layer and models to the terrain as one step; each stroke is then one undo step and
  one bake.
- **Out-of-scene check:** the Babylon editor measures a model's meshes in the entity's own
  space after computing each node's position, so parts nested under the nodes of a multi-node
  model are no longer measured at the scene's origin and reported outside the scene.
- **Placing items:** the terrain's ground is its visible surface on the parcels that have a
  chunk. In Bevy the page stands a free-moved item on that ground and tells the editor agent
  how far it lifted it (`gizmo-ground` on the editor bus), so the handle stays on the item.
- **Spawn points:** a save that writes ground lifts each spawn point the ground buries to 10 cm
  above the highest visible ground under its area, keeping a range's span, in the same undo
  step. A spawn point over a hole or off the terrain stays where it is, and none is lowered.
  The edit goes to the `SceneMetadata` version the host keeps.
- **Landing after a reload in Bevy:** a Stop or a hot reload keeps the player in the world while
  the new scene instance loads its models, so the avatar would fall through the missing
  colliders. The editor agent sends the player to the spawn point with `/teleport <parcel>`,
  which holds them out of the world until the scene and its models are there, falling back to
  `/move_player_to` on an engine without it. Once `/scene_stats` stops reporting models loading,
  it checks again and sends a player found under the spawn point back to it.
- **Deployment:** Creator Hub adds `assets/terrain/src` to the scene's `.dclignore` before
  each deploy, so the source files stay out of the deployed scene; settings and every baked
  model and texture deploy.
- **Limits:** heights stay between 0 and the scene's height limit, `log2(parcels + 1) × 20` m.
  With the edge lock on, the scene's outer border stays at 0 so the terrain meets its
  neighbours; borders between the scene's own parcels are free.
- A save never deletes the model files it replaces, because an undo step may point back at
  them. The host joins a commit's file changes and its scene changes into one undo step only
  when the scene changes arrive within 100 ms of the last file change. A deletion sent with
  the save could land in a step of its own, and one undo would then show a deleted model.
  Chunk files that no component points to are deleted when the tool opens, and only while the
  host has no undo history, on either host: an undo step may still point at one, and the host
  deletes it for good.
- **Stroke and save:** the brush interpolates between pointer samples, so a fast drag leaves
  no gaps. Previews are baked by the worker one request at a time, for the parcels changed
  since the last one. On release the session takes a snapshot of the field and queues the
  save; the worker bakes it and one `commit` writes it as one undo step. The next stroke can
  start while that save is still running, and the panel shows that it is saving. While the
  scene preview runs in Bevy, the tool's overlays and pointer capture are off. Selecting another
  entity in the scene tree closes the tool.
- **Preview in Bevy without live meshes:** during a stroke the tool bakes each changed parcel at most every 150 ms,
  with heights rounded as for saving, writes the chunk and shows it on that parcel's entity.
  When the stroke is saved, the entities show their saved chunks again and the tool deletes the
  preview files that neither the scene nor an undo step uses. Fill has no preview.

### Blocks

The Blocks tool (`dcl.blocks`) draws boxes, ramps, stairs, cylinders and arches. A creator reshapes
them by moving or extruding faces, moving edges and corners, framing a smaller face inside one
(inset), cutting a line all the way around (loop cut) and cutting edges off (bevel), and combines
blocks: cut one out of another, join them, or keep their overlap. Railings, trims, rows of copies
and mirrored copies add blocks along a line or beside one that is there.

- **Controls** are laid out as the terrain tool's. The strip has five tools: Draw, Shape, Copy,
  Paint and Combine. The card shows the ways to work in the chosen one, a line on what to do next
  and only the settings that matter there. Paint only picks faces, so painting can't move one, and
  Combine picks blocks click by click. The number keys pick a tile, `[` and `]` step the grid and
  `G` turns snapping on or off.
- **The cursor and an outline say what a click does.** The cursor tells drawing, picking, adding
  to the pick, ready to drag, dragging, raising, cutting, waiting and refused apart. Orange marks
  what is selected or about to be cut; blue marks what a click takes and the blocks picked to
  combine with it. Both colours show on snow and on dark ground, and no light changes them.
- **Standing on the ground.** A shape is drawn where the pointer meets the ground or a level block
  top, whichever is nearer, and ground hides the blocks behind it from picking. On a slope its top
  is level, its height counts from the highest ground under it, and its sides go on down past the
  lowest, so no gap shows. Ramps and stairs begin at the ground of their foot instead, so a player
  can step on. The level is a grid line, so blocks on uneven ground still line up. An open terrain
  hole leads to the scene's floor, where a cellar can be drawn; in a hole with a dark floor a shape
  stands on that floor. On parcels without terrain it stands on the scene's floor. A duplicate
  keeps its height over the ground, on the side where that leaves no gap, or sinks until none
  shows. Blocks stay where they are when the ground changes: other blocks may line up with them.
- **Source and output are one file.** A block is an entity with a `GltfContainer` on
  `assets/blocks/block-<hash>.glb`. The model holds the drawn mesh, a collider and, in its `extras`,
  the source: corners, faces, and for each face its openings, material, texture placement and
  shading. The source has a version (1). So copying the model, by a duplicate or a custom item,
  copies what is needed to edit it. The name is a hash of the block, so identical blocks share a
  file. An edit writes a new file and points only the edited entity at it.
- **Textures are files beside the models**, `assets/blocks/<name>-<hash>.<png|jpg>`, shared by
  every block that shows them, with the terrain tool's rules for images. A face keeps its
  texture's size in metres and place while it moves. The tool brings its own, in groups: brick,
  stone, metal, wood, plaster, roof and tiles, and ground. Each has the size in metres it has in
  life, and light and dark from its relief painted in, since blocks have no relief maps. They are
  CC0; `textures/README.md` lists where each comes from.
- **Moving blocks** uses the editor's own move, rotate and scale tools, with Blocks left open. The
  picked blocks stay picked on the way there and back.
- **Combining says what each block becomes.** Cut out treats the picked blocks differently, so the
  card says by colour which one stays and which are cut out of it, and can swap the two. Pointing
  at a way to combine shows its result in the viewport before anything changes.
- **Edits stay valid.** A move or extrusion that would give a face no area, turn the shape
  inside out, or make two of its parts cross or touch is refused, and the panel says why. So is
  one that takes a block out of the scene's parcels or above its height limit; a block already
  outside can still be edited. Faces that end flat against another part of the same block are
  refused too, though some of those would leave a valid volume. A face that a corner or edge move
  bends out of flat is split into flat ones.
- **Combining blocks** uses [Manifold](https://github.com/elalish/manifold) (`manifold-3d`,
  Apache-2.0, a 602 KB WebAssembly file), which always gives closed shapes and says which source
  face each result triangle came from. The tool puts those triangles back together into whole
  faces, with openings where they have holes, and gives each the material and texture placement
  of its source face, so the result is edited like any other block. The library runs in a worker
  (`blocks-worker.js`) that starts with the first combine; nothing else loads it. Its licence
  ships beside the worker (`public/LICENSE.manifold-3d`).
- **Smooth shading** is a setting of each face: an angle in degrees, up to which its corners are
  shaded round with the faces beside it. Cylinders, arches and round bevels start with it on. It
  changes the drawn mesh only.
- **Bevels** replace an edge by one flat strip, or by four that are shaded as a quarter circle.
  An edge that goes inwards is filled the same way. Dragging a face bevels all its edges at once,
  so their strips meet in the corners. The strips are plain faces, so a bevel can't be made
  narrower or taken off later except by undo. Bevels and trims land on steps of 5 cm, or of the
  grid where that is finer.
- **Railings and trims are blocks of their own**, so they are painted, repeated and deleted
  apart from what they stand on, and don't follow it when it moves or changes. A railing goes
  straight from one spot to another, up stairs and slopes too, and each post stands on what is
  under it. Instead of posts and rails it can repeat an item of the scene, picked in the viewport or
  the entity list, every so many metres. The copies are entities under one, made as one undo step,
  and show the item's model with its scale and collision, not its scripts or actions. Items that
  fill most of that distance lie end to end; narrower ones stand on both ends. A trim beside the foot or the top of a wall goes around the block; beside a door, up,
  over and down it; elsewhere around the face; or along one edge only.
- **Copies:** a repeat adds up to 50 copies along a scene axis as one undo step. They share one
  model, and each is an entity that keeps its height over the ground. A mirrored copy is a model
  of its own rather than an entity with a negative scale, so it is edited like any other block.
- **Colour tints a texture:** the face's colour multiplies it, and white leaves it as it is. The
  card offers the colours the scene's blocks have, since every new one counts as a material.
- **Collision:** the collider is the shape itself. Stairs collide as a ramp, so a player climbs
  them smoothly, until a reshape leaves no ramp that fits or a cut goes through them, when they
  collide as drawn.
- **Merge** joins blocks into one entity and one model, whose parts stay editable.
- **Limits:** a gauge shows triangles, entities, bodies, materials, textures and files against the
  scene's limits as the share of the count nearest its own, and opens a list of them all. The
  creator docs give 200 files a parcel; the content server in this repository caps a deployment at
  3,000 files.
- **Clean-up:** the files of replaced and deleted blocks stay on disk while an undo can point
  back at them. Creator Hub deletes them when it next opens the scene, before the editor has an
  undo history. The tool cannot do it: the scene host counts loading the scene as a step to
  undo. A block file stays while the scene's code, a composite, a custom item or any JSON file
  names it; a texture stays while a model that stays shows it. A draft of a blueprint with
  unsaved edits (`.editor/blueprints/*.json`) keeps its block files too, though a deploy leaves
  them out. When something can't be read,
  nothing is deleted. Files saved in the last minute wait for the next time.
- **Deployment:** Creator Hub lists the unused files in the scene's `.dclignore` for the time
  of a deploy, so a deploy in the same session does not upload them. When a file that can name
  one was saved meanwhile, it collects the files again with nothing left out.
- **In an open blueprint** ([blueprints](2026-12-23-creator-hub-blueprints.md)): blocks become
  parts of it, on the undo history of its tab. It has no parcels, so there is no gauge and no
  limit on where a block goes. The block that holds the rest of the blueprint can't be deleted.
- **Edit shape:** a tool can offer a way in from an entity's model (`EditorTool.editModel`).
  The inspector shows its button on the entity's GLTF section.
- **Files just saved:** the list of the scene's files is read again when a tool closes. Until
  then the Bevy viewport's missing-model marker counts a file the tool saved as present.

## Consequences

- Edges and corners behind a block are not shown and can't be picked, so the creator turns the
  camera: Bevy's `/editor_mesh` has no way to draw over the scene.
- Terrain works in every client with no client or protocol change.
- The ground is a heightfield with holes: no caves or overhangs, and the walkable floor stays
  at 0.
- Grass adds up to its budget's triangles per parcel, one texture and one entity per parcel
  with grass. Wet copies and other layers add a material each where they are used.
- In Bevy, the editor keeps an entity it tore down by deleting its components alive and empty,
  because the engine refuses to create an id again and an undo brings the entity back at the
  same id. A scene reload drops those empty entities.
- Bevy remembers a model path it failed to load. When the editor sets a model before Bevy's
  content map lists its new file (about 3 s of waiting), it watches the map for up to 30 s and,
  once the file is listed, removes and sets the model again, unless the entity has changed model
  since.
- Flat ground costs a handful of triangles per parcel; detailed ground up to 2,048 at 0.5 m and
  8,192 at 0.25 m on Exact. On painted and tinted ground at 0.25 m Balanced draws about a sixth
  and Light about a tenth of Exact's triangles; on Light a soft paint border is drawn, and a
  tint blended, in 1 m steps. Scattered copies add their own triangles, and their models and
  images count towards the scene's size.
- A scene deployed with another tool than Creator Hub deploys the source files unless its
  `.dclignore` names `assets/terrain/src`.
- In Bevy without live meshes, a stroke writes up to one chunk file per changed parcel every 150 ms, and the
  preview lags the brush by the engine's model load. If the editor closes mid-stroke on a WS
  host, that stroke's preview files stay in the scene folder until a load with an empty undo
  history.
- After an undo, the files the undone edit wrote stay in the scene folder for a redo, until a
  later load's cleanup.
- While Generate previews, scattered copies and water are hidden.
- Water ripples move with nothing but the water model. Bevy moves a texture with a `Tween`
  only on the entity that carries the `Material`, and a `Material` never reaches a
  `GltfContainer`'s meshes; a `MeshRenderer` of the water model would, but the scene host the
  Bevy editor runs on (the published inspector bundled in `@dcl/sdk-commands`) keeps an older
  `MeshRenderer` without the glTF mesh option and saves it empty, which every client draws as
  a box. So each water model carries two ripple layers that drift across each other, each in a
  few copies with their texture a step further on, and a looping animation that shows one copy
  of each at a time and slides it one step: each hand-over matches, and the last meets the
  first. The layers are tinted mirrors with a soft normal map, as in Decentraland's Fishing
  Islands scene: what moves is the sky they reflect. The surface under them is matte, since a
  still reflection hides the motion. Clients draw see-through meshes farthest first, and a
  slide moves the ripples, so each surface sorts 20 m below the next one: its node sits that
  much lower with its mesh raised to match (the Bevy client sorts by node), and an empty
  triangle lowers the middle of its bounds (the Unity client sorts by bounds). Another
  see-through surface centred on the same spot can still draw over the ripples. Depth colours
  are a small gradient image inside the model, since the Unity client ignores vertex colours.
  Clients play a model's first clip without an `Animator`, so no component and no SDK version
  is needed. A copy jumps back when its turn ends, so the layers' edge stays out of sight: they
  are built from 2 m blocks that reach past the shore, where the ground hides them, and are cut
  to keep clear of dry ground lower than the water. Ripples come before a hidden edge: ground
  level with the water, or a hole in the bed, can show the film slide past the shore, since
  cutting it back would leave still water there. They also never slide past the scene's
  border, where the Bevy client draws a red warning; a still, solid strip of the same material
  covers the water their edge uncovers there. Nine copies keep each slide under
  half a metre from the middle, and each copy adds its triangles, so equal neighbouring pieces
  are joined into one rectangle. The ripples move in the
  editor too: its frozen scene stops scene code, not a model's own clip. Water baked before a
  change to the ripples keeps its look until it is baked again. A load removes the ripple
  entities an earlier build put under water bodies.
- A texture already copied into a scene stays as it was when a starter texture changes; the
  creator picks the new file for the layer to use it.
- In the Bevy editor, the engine's landscape ground draws red around and under the scene. The
  terrain's ground and collider stay inside their own parcels (a test checks every chunk at
  each detail, with holes, walls and cliffs at the scene edge), so the colour comes from the
  engine.
- Engines that register `/move_player_to` only in preview mode do not offer it to the editor,
  which is why the agent lands the player with `/teleport`.

## Follow-ups

1. A creator docs page for the terrain tool in the docs.decentraland.org source.
2. Third-party tools: logic in a worker and panels in an iframe, talking only through
   `ToolContext` over the authenticated message transport; installs per user from a reviewed
   store or from a file marked unverified, with the manifest's permissions shown first; the
   tools a project's data comes from recorded in `.editor/project.json`; older `apiVersion`s
   kept working within a major version.
3. A smoother water surface: a texture-move `Tween` on a `MeshRenderer` of the water model,
   once the published inspector's `@dcl/ecs` keeps `MeshRenderer`'s glTF mesh option; it
   would replace the ripple copies and their triangles.
4. Find why the Bevy editor draws the landscape ground red around and under the scene, in the
   engine the inspector pins.
5. A larger CC0 rock texture (1024 px or more, with less contrast) to replace the calmed
   Rock 06 starter.
