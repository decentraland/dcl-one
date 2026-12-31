# ADR: Loading levels during play

- Status: Accepted
- Date: 2026-12-30

## Context

A level is a group of entities that a creator makes once and places many times ([Levels in the
Creator Hub](2026-12-23-creator-hub-levels.md)). Placed copies are in the scene from the start. A game
also needs to swap one room for the next, or to add an enemy, while people play.

`Composite.instance` makes entities from a file, and nothing more. The caller has to remove what it
made, scripts in the file don't start, two copies share action ids, and each player gets entities that
the others can't match to their own. Entity numbers differ between players, and the network layer sends the
values of shared entities to everyone.

`@dcl/sdk` and `@dcl/asset-packs` depend on published versions of each other, so neither can import
new code of the other in one change.

## Decision

1. **The API is `levels` in `@dcl/sdk/levels`.** `levels.slot(name, { initial })` is a place with one
   level at a time, with `load(level)` and `unload()`. `levels.spawn(level, { position })` makes a copy,
   with `unload()`. Both have an `entity` that the level hangs from. Loading what is already in a slot
   does nothing. An unknown level throws, and the error names the ones there are.
2. **Players share what is loaded, not the parts.** Each copy has one small shared entity, the
   **marker**, that says which level is loaded, which load it is and which parts are destroyed. Every
   player makes the parts from the level's file. Their network names come from the marker's name, the
   level and the load, so all players use the same ones without agreeing on them. `shared: false` makes
   a copy without network names, for one player. A slot that hangs from something shares its place and a
   name for its parent that every player can resolve: a network name, the number of an entity
   that the scene's composites have, or a part of the level that the slot is in. Players who never ran
   the code that makes the slot, or who get the parent later, then hang it from the right entity. Code that
   moves the entity of such a slot moves it for that player only.
3. **The first values of a part are not sent,** as every player has them from the file. Only changes made
   afterwards travel, also to players who arrive later. A part that somebody destroyed is listed on
   the marker, so a late player doesn't make it.
4. **The marker decides.** When two players load at once, the engine's own rule for shared values picks
   one, and the other player builds that one instead. A message about a part of a copy that is gone is
   dropped, and entities that late messages make of one are removed.
5. **What a scene loads as it starts does not undo what others did.** Every player runs `main()`, also
   one who arrives an hour later. Until a player knows what a slot holds for the others, its changes
   there show only to that player. They are kept when nobody has changed the slot, and dropped
   when somebody has. Once the player has the others' value, its changes count for everyone. The same
   holds for what a level's scripts and On Spawn triggers load in its first five ticks.
6. **Changes are made at the end of a tick, and scripts start at the beginning of the next.** The first
   values of a part are then those of its level for every player. Files are read when a level is first
   needed, and a failed read is tried again after a growing wait.
7. **A copy cleans up after its scripts.** While code of a copy runs, the entities, systems, timers and
   event handlers it makes are recorded as the copy's, and are removed with it. Handlers here are those of
   the SDK's event systems (clicks, raycasts, trigger areas, tweens, sounds, videos, loading), of
   component changes, and of players who enter or leave. A script may also have a `stop()`. What it makes
   after an `await` can't be told apart from other code, and handlers of messages (`MessageBus`, room
   messages) and other observers aren't recorded, so `stop()` has to remove those.
8. **References are adjusted by `mapEntityReferences`,** the function the editor uses. Ids of actions,
   states and counters become the copy's own.
9. **The build joins the two packages.** With an `assets/levels/*/level.json` in the project, `sdk-commands`
   and `dcl-scene-cli` add the names of the levels, the schemas of their components and their
   scripts to the bundle. The contents stay in the scene's files. `@dcl/asset-packs/dist/levels` gives the
   loader what is particular to smart items. A project whose packages lack either part gets a warning
   and a build without loading. A project without levels gets the same code as before.
10. **The editor has two actions, Load Level and Unload Level,** shown with the Levels switch. The
    level hangs from the item that has the action, and an item has one level at a time. "Visible to" chooses
    between everyone and the player who triggers it.
11. **A player's own level hides the shared one at the same item, for that player only,** and writes
    nothing that others get. It stays on top if somebody then loads a shared level. Unload Level removes the
    player's own level first, and the player then sees what the shared slot holds by then. Without one of
    their own, it unloads the shared level. The hidden level is scaled to zero and goes on running, because
    this player still takes part in its shared state. An action whose level was deleted logs an error
    and changes nothing.
12. **One bad level doesn't stop the build.** A level that can't be read is left out as a whole, and a
    script that is missing is left out of its level. Both builds warn of it.

### Alternatives

| Option | Why not |
| --- | --- |
| Share every part with `syncEntity` | Each player builds the parts, so every value would be sent once for each player, and a value that names an entity would hold the sender's number |
| Let one player build the level for the others | It stops when that player leaves, and a late player waits for all the parts |
| Put the levels' contents in the bundle | Every player would download and read all of them at the start |
| Remove entities only, and leave scripts to clean up | One forgotten timer in a script would keep running after each unload |

## Consequences

- A scene has the names, schemas and scripts of all its levels in its bundle, used or not.
- An unloaded spawned copy leaves its empty marker, which the next copy by the same player reuses.
- A shared copy can only hang from an entity that every player has. For `levels.spawn` that is one with a
  network name, and any other throws.
- The hidden shared level can still be heard, and its scripts still react to keys that need no target.
- `levels.spawn` in code that every player runs makes a copy for each of them.
- Removing the `entity` of a spawned copy instead of calling `unload()` can bring it back, when
  another player's message about it is on its way.
- An On Spawn trigger that loads a level after a delay of more than five ticks counts as a later change, so a
  late player's copy of it resets that slot for everyone.
- A change that a player makes in the first moments, before it knows what the others have, can be dropped.
- Scenes with an authoritative server can't share levels: their network layer has none of the
  components that this uses.
- Loading needs releases of `@dcl/asset-packs`, `@dcl/inspector` and `@dcl/sdk` with this change, in that
  order. The SDK that `dcl-scene-cli` restores into a project without packages doesn't have it, so
  such a build warns and leaves loading out.
