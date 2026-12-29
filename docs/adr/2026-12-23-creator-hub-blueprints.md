# ADR: Blueprints in the Creator Hub

- Status: Accepted
- Date: 2026-12-23

## Context

Creators build a level, an enemy or a door once and want to place it many times, then change the
original and have every placement follow. A Custom Item is a snapshot: placing one copies its
files and entities, and nothing connects the placements afterwards.

A scene is one flat file, `assets/scene/main.composite`. The build turns it into the entities every
client reads, scripts are bundled from the entities found in it, and the editor's viewport is
edited by entity number. With the Bevy viewport, the scene server saves the file with the editor
code pinned in the scene's installed SDK, which drops components it does not know. With Babylon,
the editor page saves it with its own.

A composite can name another composite through `composite::root`. The build loads every
`.composite` in the project into one engine with its original entity numbers, so two placements
collide, and the editor flattens the nested file on save.

## Decision

Words: a **blueprint** is the reusable thing, a **copy** is one placement of it, a **part** is one
entity inside it, and an **override** is a value changed on one copy.

1. **A copy is ordinary entities plus a link.** `main.composite` holds every copy's entities as
   for anything else. The top entity of the copy also has `inspector::BlueprintInstance`: the
   blueprint's id, its revision, the entity of each part and the overrides. Clients, asset
   bundles, scene builds and `dcl-scene-cli` need no knowledge of blueprints.
2. **The source is `assets/blueprints/<slug>/blueprint.json`:** `format`, `id`, `name`, `nextPart`
   and `composite`. The name never ends in `.composite`, which every scene build would load. The
   id stays when the blueprint is renamed or its folder moves.
3. **`composite` reads like a scene.** Parts are its entities, numbered from 512, so 0, 1 and 2
   keep meaning the scene, the player and the camera. A part's number never changes, and
   `nextPart` keeps a deleted part's number from being used again. Entity 0 holds only the order
   of the tree and the counter for action ids. Files are named by their path in the project and are
   not duplicated.
4. **The revision is a hash of the contents,** independent of formatting and key order. A copy
   whose revision differs from the file's is out of date. Copies are brought up to date when the
   scene opens and when the file changes while it is open. A copy keeps its entity numbers and
   network ids; new parts get new ones.
5. **A copy may change any value, but not its parts.** Adding, removing or changing a component on
   a part is a value. Adding, deleting or moving a part inside a copy is refused, with Unlink
   offered. Unlink turns the copy into ordinary entities.
6. **Overrides are stored on the link, one for each property,** script inputs by name. They are
   written in the same step as the edit, so undo takes both back. Storing them, instead of
   comparing when needed, lets a copy be updated after its blueprint changed outside the
   editor, such as with a git pull. An override whose part or property is gone is dropped and
   reported. A copy's own position, rotation and name are never overrides.
7. **A blueprint inside another is stored as in a scene:** a link and its entities. Every file is
   flat. Updates run from the innermost blueprint out. In a scene only the outermost copy records
   overrides; the links inside it are written from its blueprint. Blueprints that contain each
   other are left as they are and reported.
8. **References are adjusted by one function,** `mapEntityReferences` in `@dcl/asset-packs`. It
   finds the entities named by core components, custom components, action payloads and script
   inputs, nested ones included. Duplicating, the runtime clone action, smart item updates and
   blueprints all use it. A reference to something outside the group is left alone when
   duplicating. A blueprint cannot hold one: it is cleared there, and stays on the copy that had
   it as an override.
9. **The editor page saves the scene, under either viewport.** With blueprints on, Creator Hub
   starts the Bevy scene server without `--data-layer`, so it only builds and serves the scene,
   and no second program writes the same files. A copy's link then survives with any SDK that runs
   the Bevy viewport. Entities keep the same numbers in the page and the engine, because the page
   loads the scene file with its own numbers and takes new ones above the engine's.
10. **The logic lives in the editor,** apart from the code that writes files. One edit is one undo
    step: the files are written first and the component changes follow in one dispatch.
    `ImportAsset` says so with `edit_follows`, and the host then waits up to 10 seconds for them
    instead of 0.1. When the files can't be written, nothing changes.
11. **The original opens in a tab over the scene, drawn by the engine that runs the scene.** Its
    entities are numbered from 0x8000, and only the viewport's engine gets them: the scene, its
    files and its undo history know nothing of them. Each tab has an engine, a selection and an
    undo history of its own, and the panels take whichever is on screen. An open blueprint stands
    where the copy it was opened from stands. Under Bevy the engine shows it alone with
    `/editor_isolate` ([editor tools](2026-12-07-creator-hub-editor-tools.md)), on a plain colour,
    with a grid that the editor's own scene draws. The scene stays as it is, so nothing is loaded
    again to come back. Blueprints that are open and not on screen hang from a parent without
    size, which also takes their lights and colliders away. The last picture stays until the
    engine answers that it draws the blueprint with its models, or for 5 seconds. When the engine
    refuses or doesn't answer at all, the editor goes back to what was on screen and says so.
12. **An open blueprint is saved only when the creator says so,** since saving changes every copy.
    Play and Publish use what is saved, so both ask first when the one on screen isn't.
    Edits that are not saved are kept as a draft in `.editor/blueprints/<id>.json`, and the picture
    of its card in `<id>.jpg` beside it. The editor page may write files with exactly these names;
    the rest of `.editor` stays Creator Hub's.
    A change made in the scene that also changes the file of an open blueprint, such as applying a
    copy's value to it, goes into its tab as well, as one step of that tab's undo, and the other
    edits there stay. The applied value wins over an edit of the same property. A file changed by
    another program doesn't: the tab keeps its edits and says so.
    An undo in a tab leaves the files that the undone edit added, such as a model: the saved
    blueprint and its copies can use them by then, and that undo doesn't change those.
    An editor tool works in a tab when it says so (`EditorTool.worksInBlueprints`), as Blocks
    does. The others show no button there.
13. **The picture is taken by the viewport itself,** when a blueprint is created or saved, when a
    change is applied to it, and when one without a picture is first opened, such as after a git
    pull. The blueprint is shown alone for some frames, as in its tab but without grid, gizmo and
    selection, while the last picture of the scene covers the viewport. The viewport draws the
    colour of the card behind it: the sky's place in Babylon, and under Bevy an unlit plane of the
    editor's own scene, as the engine's plain colour is nearly black. The background is not cut
    out afterwards, which would take the dark parts of a model with it. Under Bevy the editor's own
    scene says when what it was asked for is drawn, and the picture waits for that. Without an
    answer the card keeps its icon.
14. **Renaming changes the name in the file only.** The folder, the id and the names of placed
    copies stay. A duplicate gets an id and a folder of its own. Deleting turns the copies into
    ordinary entities, in the same undo step as the file, and is refused while another blueprint
    contains this one.
15. **A field is marked where all inspectors build theirs,** in the shared input hook, `Block` and
    `Container`. A field is changed when it would show another value without the copy's override.
    No inspector knows about blueprints. A component whose fields can't be told apart is marked on
    its header.
16. **The feature is experimental.** `dcl.blueprints` in the `experimentalTools` config parameter
    turns it on; Creator Hub passes it from a switch that is off by default. With it off, copies
    behave as ordinary entities and the Bevy scene server saves the scene.

17. **What is copied is a snapshot, so it can be pasted in any tab.** It is held like the contents
    of a blueprint: entities that name each other keep doing so, and other references are cleared.
    It goes to the same place in the world, or in the blueprint when both tabs are blueprints. What
    is more than 16 metres from the open blueprint goes to its top instead. A pasted copy stays a
    copy, up to date with its blueprint as it is by then. A blueprint can't be pasted into itself,
    at any depth. Pasting in the tab that it was copied from duplicates the entities as they are now,
    beside the originals.

Custom Items keep their own format and behaviour. The blueprint format takes nothing from it.

### Alternatives

| Option | Why not |
| --- | --- |
| Let the Bevy scene server save, and ask for a newer SDK | No released SDK knows the link, and each scene would have to be updated |
| Store only the link and expand it in the build | Older SDKs and `dcl-scene-cli` would build a scene without its contents |
| Store only the link and expand it in the client | The same, and entity numbers would change between runs |
| `composite::root` | Placements collide in the build and are lost on save |
| Load an open blueprint as a scene of its own | The engine takes over a second to load one, with a black viewport, each way |
| Hide everything else piece by piece, or draw the blueprint far below the scene | Each kind of thing in view (landscape, sea, sky, fog, avatars, lamps) needs its own switch, and the engine marks what is outside the scene's parcels |
| Keep drafts among the scene's assets | They would be uploaded with the scene, and each would make the engine load it again |

## Consequences

- The scene file grows with each copy: its entities, which exist at runtime anyway, and one link
  entry for each part.
- An editor or server that does not know the link drops it from live edits, but keeps a link that
  is already in the file.
- Writing the scene file is work for the editor page instead of the server. With 1,000 entities
  that is about 50 ms more for each edit. An edit reaches the viewport no later than before, and the
  build is ready after the same time.
- Turning the switch on or off while a scene is open restarts its scene server.
- An editor without blueprints shows and saves copies as ordinary entities. A value changed there
  is recorded as an override the next time the scene opens in an editor with blueprints, unless the
  blueprint changed in between: then the update replaces it. A change made in this editor while the
  version of a copy is unknown, such as with its blueprint missing, is kept as an override of the
  whole component until that version is known. A copy whose parts were added,
  deleted or moved there is not updated until the creator chooses Repair or Unlink.
- Smart items inside a copy are not offered catalog updates in the scene, since those can add and
  remove entities. They follow the blueprint.
- A scene without blueprints is saved exactly as before.
- A scene that already uses entity numbers from 32,768 up can't open a blueprint in a tab.
- While a blueprint is on screen the scene is stopped. Running it goes back to the scene first, and
  loads it again when a blueprint was shown since the last load, so the scene's code never meets the
  parts of one.
- Loading and unloading blueprints during play is a separate decision.
