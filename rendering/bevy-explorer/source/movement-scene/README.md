# movement portable scene

Scene to implement standard movement for decentraland clients.

## Origin

From https://github.com/robtfm/movement-scene at `72751a896fa7a624eef14720085894f570561078`
([decision](../../../../docs/adr/2026-11-16-explorer-movement-scene-in-tree.md)).

## Build

The scene installs with pnpm, like the Explorer's other JavaScript projects
([decision](../../../../docs/adr/2026-11-13-pnpm-default-package-manager.md)):

```sh
corepack pnpm@12.21.0 install --frozen-lockfile
corepack pnpm@12.21.0 run build
```

`build` bundles `src/index.ts` into `bin/game.js` and type-checks it.

## Tests

```sh
corepack pnpm@12.21.0 run typecheck
corepack pnpm@12.21.0 test
```

`test` runs the unit tests in `test/` with Node.js's test runner, and fails when it finds no test
file or a file runs no test. `test/run.mjs` bundles each `*.test.ts` file with the scene modules it
imports, by esbuild, a development dependency pinned to the version the SDK's `sdk-commands`
builds the scene with. The SDK's runtime entry (`@dcl/sdk`) and the engine's `~system/*` modules
exist only inside the engine, so the bundle replaces them with empty modules. A test reaches the
scene's logic through its exported functions: the vertical model's state and step
(`src/vertical.ts`), the gait each key moves at under an input modifier (`src/parameters.ts`), the
reply's horizontal velocity and the move speed the animation reads (`src/horizontal.ts`), the
animator and its state machine (`src/animator.ts`, `src/character-animator.ts`), the animator's
parameters as the scene derives them from the movement model, with the jump, glide and emote rules
and the gait of a move the engine makes itself (`src/animation-parameters.ts`), that move's emote
rule (`src/emote.ts`), the movement sounds each tick lists (`src/sounds.ts`), the files the scene
preloads, which must hold every audio file under `assets/` (`src/index.ts`), the locomotion effects'
events, intervals and emitter pool (`src/locomotion-vfx.ts`), and the texels of the textures the
scene draws itself (`tools/textures.ts`), as the engine reads them. A test also checks that the
files in `assets/textures` are the tool's. CI fetches them from Git LFS for this check, so there it
fails on a Git LFS pointer; elsewhere it skips one. It fails on any other file.
`node tools/write-textures.ts` writes them again.

`typecheck` checks the scene (`tsconfig.json`, which covers `src/`) and then the tests with the
modules they import (`test/tsconfig.json`), with Node.js's types in place of the scene runtime's.
The tests, `test/run.mjs` and `tools/` are not part of the deployed scene (`.dclignore`). The Explorer CI job
*Movement scene* runs both commands when the scene's directory or that workflow changes.

## Ground handling

The engine moves the avatar by collide-and-slide alone (step 6 of the algorithm described in
`library/protocol/proto/decentraland/sdk/components/avatar_movement.proto`), so the scene keeps it
on the ground in its reply (`src/vertical.ts`, `src/horizontal.ts`):

- slope limit: on the ground, the move into a slope steeper than 46.5 degrees is cut to reach it
  no sooner than the next reply lands, where collide-and-slide would slide the avatar up it;
- ground following: on the ground, the reply adds the vertical speed that moves it along the
  walkable ground under its centre, so a move up a slope keeps its horizontal speed and a move
  down one keeps to it;
- ground snap: off ground it stood on, the avatar follows walkable ground down by up to 0.15m
  beyond the ground's slope, measured from the ground or the edge it stood on; a larger drop is an
  edge it walks off;
- step up: the avatar climbs a riser from 0.05m to 0.45m high. A move at 5.5m/s or faster climbs
  ahead of the riser and reaches the tread with the face; a slower one climbs once it touches the
  face, over 0.1s.

It reads the ground with four casts a tick: the avatar's capsule and a ray down from the feet,
the capsule along the facing (1.3m) and a ray down onto the tread past the face that cast finds.

## Locomotion effects

The scene draws the local player's jump, landing and footstep dust and the air jump's ring with the
SDK's `ParticleSystem`, and the glider's wind with tweened boxes (`src/locomotion-vfx.ts`), from the
events of its own movement model. The sizes, speeds, colours, rates and pool sizes are the
constants there.

- Dust where a jump leaves the ground and where the avatar lands, and a ring where an air jump
  starts, each on the tick its sound plays (`src/sounds.ts`): the sound and the effect share one
  rule. Jump puffs and landing puffs each come at most once a `DUST_INTERVAL`.
- Dust at a foot on each step of the walk, jog and run clips, on the tick its footstep sound plays,
  with no least time of its own: the sounds' gates and interval hold the steps apart. A running
  step's puff has a lump more and no small lumps. A step puffs at the foot its mark names, from
  emitters under an entity attached to that foot's bone (`AvatarAttach`), set down to the sole and
  turned from the foot's rotation in the pose the engine writes back to that entity.
- Wind while the avatar glides faster than `GLIDER_WIND_SPEED` across the ground: streaks that
  start behind a line across the glider's wing, grow back by a `Tween` over half their life and
  thin out over the rest, each turned out to its side and tilted up or down by its own random
  amount (`GLIDER_RIBBONS`). When the glider closes, each thins out quickly from where it is; a
  glide too slow for the wind starts none but lets those started live on.

The dust and the ring are flat lumps (`assets/textures/lump.png`, drawn by `tools/textures.ts`).
The SDK's colour over a particle's life is linear, so they fade and shrink only part way and keep
their shape to the end. They stay where they were thrown (world space).

Each burst effect has a fixed pool of emitters, sized so that no event is dropped on ticks up to
the longest each allows (`slotsFor`). The jump, landing and ring emitters are children of the
player's entity at its feet, so the engine plays each burst where the avatar is on that frame, not
where the scene last saw it. An emitter waits stopped, which costs the engine nothing; an event
plays its one burst. Once the particles are gone it stops, and it stays stopped for two ticks so
the engine sees the stop before the next play. An event that finds every emitter of its pool busy
is dropped.

The wind's streaks are thin boxes with an unlit material whose alpha texture,
`assets/textures/ribbon.png`, fades them out to their ends and edges. The engine loads an alpha
texture as sRGB and reads the length of its linear colour, which `tools/textures.ts` accounts for.
The streaks hang under an entity attached to the avatar's position, so they move with it; there is
a box for every streak a glide holds at once on ticks up to the longest the scene runs
(`STREAKS`). A waiting streak is hidden and has no `Tween`, so it costs the engine nothing. While a
streak tweens, the engine writes its `Transform` and `TweenState` back to the scene every frame.

The first time the engine draws an effect it compiles the effect's shaders and loads its texture,
which freezes the web page for a moment at each effect's first use. From its start the scene draws
an unseen copy of each effect under the player's entity (`warmUpEffects`: particles emitted all
along but transparent, a streak far under a pixel). While the realm loads, the player is out of
the world and the engine draws none of the scene's particles, so the scene removes the copies
`WARM_UP_TIME` of the engine's frames after its first tick with the player in the world: the first
tick on which the engine reports playing an animation that any scene, this one or another,
publishes for the player. The copies live on while the engine plays none.

Every emitter hangs under the player's entity or under an entity attached to the avatar. Where an
avatar modifier area hides the avatar, the effects still show; hiding them with it needs an engine
change.

Other players get no effects: the scene does not see when they jump, land, step or glide.

## Publication

The scene ships with the engine, like the HUD's bridge scene
([decision](../../../../docs/adr/2026-11-30-movement-scene-publication.md)): each web and desktop
build exports it as a static realm, `MovementScene`, and runs it as the default portable, so those
builds run the scene of their own commit.

- **Web.** `apps/bevy-explorer/build-web.py` runs `export-web` into the web app's
  `movement-scene/static/`. Sites serves it at `/play/movement-scene/`, the CDN package carries it
  beside the bridge scene (the npm package does not), and the web pages pass it as
  `bundledPortables`, which the engine runs when the url has no `?portables=`. A pull request's
  web preview therefore runs that pull request's scene. The HUD's dev server (`pnpm run dev` in
  `react-web`, which `just wasm` runs) runs the scene's live preview on :8101 instead, beside the
  bridge scene's on :8100, and the page passes that; there is no switch to the export.
- **Desktop.** Bevy Explorer / Desktop runs `export-native` into `assets/movement-scene`, which
  the engine reads beside the executable, as it reads the bridge scene, when `--portables` is
  absent.

Both scripts run `../scripts/scene-export.mjs`, which exports the bridge scene too: they build the
scene with `--production`, export it with its content url relative to the realm, and fail if a
file of the scene is still a Git LFS pointer, as `just native-*` then does:

```sh
git lfs pull --include "rendering/bevy-explorer/source/movement-scene/**"
corepack pnpm@12.21.0 run export-native   # assets/movement-scene, for a native run of this checkout
```

A run without that export, the headless binaries and a host that ships none load the world
`movecontroller.dcl.eth` (`DEFAULT_PORTABLES` in `crates/system_api_types/src/web_params.rs`).
That world is deployed by hand, separately from releases, once for each environment
(`decentraland.zone` here, `decentraland.org` for the other):

```sh
corepack pnpm@12.21.0 exec sdk-commands deploy --target-content https://worlds-content-server.decentraland.zone
```

To try a change without exporting, serve the scene (`corepack pnpm@12.21.0 run start`) and pass
its address with `--portables` or `?portables=`.
