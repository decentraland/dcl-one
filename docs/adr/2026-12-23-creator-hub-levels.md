# ADR: Levels in the Creator Hub

- Status: Accepted
- Date: 2026-12-23

## Context

Creators build a room, an enemy or a door once and want to place it many times, then change the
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

Words: a **level** is the reusable thing, a **copy** is one placement of it, a **part** is one
entity inside it, and an **override** is a value changed on one copy.

1. **A copy is ordinary entities plus a link.** `main.composite` holds every copy's entities as
   for anything else. The top entity of the copy also has `inspector::LevelInstance`: the
   level's id, its revision, the entity of each part and the overrides. Clients, asset
   bundles, scene builds and `dcl-scene-cli` need no knowledge of levels.
2. **The source is `assets/levels/<slug>/level.json`:** `format`, `id`, `name` and
   `composite`. The name never ends in `.composite`, which every scene build would load. The
   id stays when the level is renamed or its folder moves.
3. **`composite` reads like a scene.** Parts are its entities, numbered from 512, so 0, 1 and 2
   keep meaning the scene, the player and the camera. A part's number never changes. One that is
   added gets a random number, so that two scenes never give the same number to different parts, and
   a deleted part's number is not used again. A part that comes from a level inside gets a number
   made from its place there, which is the same in every scene. Both stay below 16,744,448
   (511 × 32,768): when a scene loads a level during play, the SDK has no name between players for
   a part from there on. A test on each side fails when one of them moves. Entity 0 holds only the
   order of the tree and the counter for action ids. Files are named by their path in the project
   and are not duplicated.
4. **The revision is a hash of the contents,** independent of formatting and key order. A copy
   whose revision differs from the file's is out of date. Copies are brought up to date when the
   scene opens and when the file changes while it is open. A copy keeps its entity numbers and
   network ids; new parts get new ones.
5. **A copy may change any value, but not its parts.** Adding, removing or changing a component on
   a part is a value. Adding, deleting or moving a part inside a copy is refused, with Unlink
   offered. Unlink turns the copy into ordinary entities.
6. **Overrides are stored on the link, one for each property,** script inputs by name. They are
   written in the same step as the edit, so undo takes both back. Storing them, instead of
   comparing when needed, lets a copy be updated after its level changed outside the
   editor, such as with a git pull. An override whose part or property is gone is dropped and
   reported. One of a script's input follows its script to another path when an update from My
   levels changes that: to the script with the same contents, or else in the same place in the
   level. Without a clear match it is dropped, never given to another script. A copy's own
   position, rotation and name are never overrides. A smart platform at the top of a level has
   its position in its Tween as well, so the level holds only how far it moves, and each copy
   starts from where it stands.
7. **A level inside another is stored as in a scene:** a link and its entities. Every file is
   flat. Updates run from the innermost level out. In a scene only the outermost copy records
   overrides; the links inside it are written from its level. Levels that contain each
   other are left as they are and reported.
8. **References are adjusted by one function,** `mapEntityReferences` in `@dcl/asset-packs`. It
   finds the entities named by core components, custom components, action payloads and script
   inputs, nested ones included. Duplicating, the runtime clone action, smart item updates and
   levels all use it. A reference to something outside the group is left alone when
   duplicating. A level cannot hold one: it is cleared there, and stays on the copy that had
   it as an override.
9. **The editor page saves the scene, under either viewport.** With levels on, Creator Hub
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
    undo history of its own, and the panels take whichever is on screen. An open level stands
    where the copy it was opened from stands. Under Bevy the engine shows it alone with
    `/editor_isolate` ([editor tools](2026-12-07-creator-hub-editor-tools.md)), on a plain colour,
    with a grid that the editor's own scene draws. The scene stays as it is, so nothing is loaded
    again to come back. Levels that are open and not on screen hang from a parent without
    size, which also takes their lights and colliders away. The last picture stays until the
    engine answers that it draws the level with its models, or for 5 seconds. When the engine
    refuses or doesn't answer at all, the editor goes back to what was on screen and says so.
12. **An open level is saved only when the creator says so,** since saving changes every copy.
    Play and Publish use what is saved, so both ask first when the one on screen isn't.
    Edits that are not saved are kept as a draft in `.editor/levels/<id>.json`, and the picture
    of its card in `<id>.jpg` beside it. The editor page may write files with exactly these names;
    the rest of `.editor` stays Creator Hub's.
    A change made in the scene that also changes the file of an open level, such as applying a
    copy's value to it, goes into its tab as well, as one step of that tab's undo, and the other
    edits there stay. The applied value wins over an edit of the same property. A file changed by
    another program doesn't: the tab keeps its edits and says so.
    An undo in a tab leaves the files that the undone edit added, such as a model: the saved
    level and its copies can use them by then, and that undo doesn't change those.
    An editor tool works in a tab when it says so (`EditorTool.worksInLevels`), as Blocks
    does. The others show no button there.
13. **The picture is taken by the viewport itself,** when a level is created or saved, when a
    change is applied to it, and when one without a picture is first opened, such as after a git
    pull. The level is shown alone for some frames, as in its tab but without grid, gizmo and
    selection, while the last picture of the scene covers the viewport. The viewport draws the
    colour of the card behind it: the sky's place in Babylon, and under Bevy an unlit plane of the
    editor's own scene, as the engine's plain colour is nearly black. The background is not cut
    out afterwards, which would take the dark parts of a model with it. Under Bevy the editor's own
    scene says when what it was asked for is drawn, and the picture waits for that. Without an
    answer the card keeps its icon.
14. **Renaming changes the name in the file only.** The folder, the id and the names of placed
    copies stay. A duplicate gets an id and a folder of its own. Deleting turns the copies into
    ordinary entities, in the same undo step as the file, and is refused while another level
    contains this one.
15. **A field is marked where all inspectors build theirs,** in the shared input hook, `Block` and
    `Container`. A field is changed when it would show another value without the copy's override.
    No inspector knows about levels. A component whose fields can't be told apart is marked on
    its header.
16. **The feature is experimental.** `dcl.levels` in the `experimentalTools` config parameter
    turns it on; Creator Hub passes it from a switch that is off by default. With it off, copies
    behave as ordinary entities and the Bevy scene server saves the scene.

17. **What is copied is a snapshot, so it can be pasted in any tab.** It is held like the contents
    of a level: entities that name each other keep doing so, and other references are cleared.
    It goes to the same place in the world, or in the level when both tabs are levels. What
    is more than 16 metres from the open level goes to its top instead. A pasted copy stays a
    copy, up to date with its level as it is by then. A level can't be pasted into itself,
    at any depth. Pasting in the tab that it was copied from duplicates the entities as they are now,
    beside the originals.

18. **A scene can load and unload its levels while it plays.** [Loading levels during
    play](2026-12-30-loading-levels-during-play.md) records how.

19. **My levels are the levels that all scenes of the user share.** A scene owns its levels, and
    My levels hold a version of any of them to take to other scenes. They are in the folder
    `My Levels` of the user data, which Creator Hub serves to the editor as `~my-levels`. Each has
    a folder with `level.json`, `picture.jpg`, `files.json` with the hash of each file, `files/`,
    and `levels/<id>/level.json` for each level that it contains or loads. Paths in these files start
    with `{assetPath}/`. A folder is written under another name and moved to its place when it is
    whole, so another window or a crash never leaves half of one. A deleted one goes to the
    trash of the system.
20. **A level takes the files it names, and says what it can't take.** Those are the files named by
    its components, the files a model names, and the files a script imports with a relative path.
    It isn't saved when one that a component names or a script imports is missing, or when a script
    imports a file by its path in the project, since it would break in the other scene. A missing
    file that a model names, such as a texture, or that an input or an action names, stops an update
    when the version in My levels has it for the same model, input or action, so a better version is
    never lost. A path that leaves the project is a missing file too. Without such a version
    the level is saved, and the creator is told, also on the card until it is saved with the file.
    A file that is there and can't be read always stops it. Files that code only names in a text
    stay behind, and the creator is told. A level isn't placed in a scene that lacks an npm package
    its scripts use.
21. **Nothing moves between scenes by itself.** Placing a level that the scene lacks writes it to
    `assets/levels/<slug>/` with its files in `files/` there, under the same id, in one undo step
    with the copy. The tags of its parts are added to the ones that the scene offers, in the same
    step. When the scene has the level, its own version is placed. The creator updates My
    levels from a scene, or a scene from My levels, by asking for it; both refuse while the
    level, or an open one with a copy of it, has edits that are not saved. Whether both are the same is told by their contents and the
    contents of their files, not by the revision, which also depends on where the files are. Of
    the inputs of a script only the values count, since the editor reads the rest from its file.
22. **With levels on, Custom Items are My levels.** Each becomes a level once, with its
    own id, and the tab and the command of Custom Items are not shown. The items' folder is only
    read, so with levels off everything is as before. An item that can't become a level keeps a card
    that says why, with Try again and Hide. It is tried again each time the editor opens. A
    reference to an entity that the item never had is cleared, and the card says so. An animated
   model without an `Animator` gets one that stands still, as when the item is placed. What was
    placed from an item stays as it is: it holds no trace of the item that a link could be made
    from. `converted.json` in `My Levels` records what was done, with the folder of each item: a
    folder that was copied by hand has the id of the item too, and becomes a level of its own.
    When that file can't be read, nothing is converted or recorded.
23. **What can't be read only holds up itself.** The name of a level's folder ends with a hash of
    its id, so its level is known while nothing in it can be read, and no second copy is written.
    Each level that can't be used has a card that says why, with Try again and Delete, and all
    others work as before.

    | What is wrong | Placing, renaming | Saving it from a scene | The way out |
    | --- | --- | --- | --- |
    | A `level.json` or `files.json` is there and can't be read | refused | refused | Try again, or delete it |
    | A `level.json` is missing or damaged | refused | repairs it, unless a file would be lost | Save it, or delete it |
    | A newer Creator Hub made it | refused | refused | Update Creator Hub, or delete it |
    | `files.json` is missing or damaged | works: the list is made again from `files/` | works, and writes the list | none needed |
    | `converted.json` can't be read | works | works | Only converting, and deleting a level that comes from an item, wait until it can |
    | `converted.json` is missing or damaged | works | works | Items are looked at again. One that has a level isn't converted twice, but one whose level was deleted becomes a level again |

    A folder that was renamed by hand has no hash, and is known by what was last read from it. If
    that never worked, it has a card and holds up nothing.

### Alternatives

| Option | Why not |
| --- | --- |
| Let the Bevy scene server save, and ask for a newer SDK | No released SDK knows the link, and each scene would have to be updated |
| Store only the link and expand it in the build | Older SDKs and `dcl-scene-cli` would build a scene without its contents |
| Store only the link and expand it in the client | The same, and entity numbers would change between runs |
| `composite::root` | Placements collide in the build and are lost on save |
| Load an open level as a scene of its own | The engine takes over a second to load one, with a black viewport, each way |
| Hide everything else piece by piece, or draw the level far below the scene | Each kind of thing in view (landscape, sea, sky, fog, avatars, lamps) needs its own switch, and the engine marks what is outside the scene's parcels |
| Keep My levels up to date in all scenes by themselves | A change in one scene would change others that nobody is looking at, some of them published |
| Read Custom Items as they are, beside levels | Two kinds of reusable thing to explain, and every feature of levels would need a second version |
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
- An editor without levels shows and saves copies as ordinary entities. A value changed there
  is recorded as an override the next time the scene opens in an editor with levels, unless the
  level changed in between: then the update replaces it. A change made in this editor while the
  version of a copy is unknown, such as with its level missing, is kept as an override of the
  whole component until that version is known. A copy whose parts were added,
  deleted or moved there is not updated until the creator chooses Repair or Unlink.
- Smart items inside a copy are not offered catalog updates in the scene, since those can add and
  remove entities. They follow the level.
- A scene without levels is saved exactly as before.
- A scene that already uses entity numbers from 32,768 up can't open a level in a tab.
- While a level is on screen the scene is stopped. Running it goes back to the scene first, and
  loads it again when a level was shown since the last load, so the scene's code never meets the
  parts of one.
- A level taken from My levels has its own copy of its files, also when the scene has the same
  ones elsewhere. A change to the scene's own files then can't break it.
- My levels are on one computer. A level reaches another person with the scene that has it.
