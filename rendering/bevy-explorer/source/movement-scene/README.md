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

Like the bridge scene, the scene builds with the SDK published from the `experimental-bevy`
branch of `decentraland/js-sdk-toolchain`, its final build (the version is in `package.json`).
The SDK in `library/js-sdk-toolchain` does not export `AvatarMovement` or
`AvatarMovementInfo`, and its `raycastSystem` has no `shape` or `includeWorld` option
([decision](../../../../docs/adr/2026-10-26-sdk-in-dcl-one.md)); the scene uses all of them.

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
(`src/vertical.ts`), the steep face the ground casts find and the slope state (`src/ground.ts`,
`src/slope.ts`), the gait each key moves at under an input modifier (`src/parameters.ts`), the
reply's horizontal velocity and the move speed the animation reads (`src/horizontal.ts`), the
animator and its state machine (`src/animator.ts`, `src/character-animator.ts`), the animator's
parameters as the scene derives them from the movement model, with the jump, glide, slope slide and
emote rules and the gait of a move the engine makes itself (`src/animation-parameters.ts`), that
move's emote rule (`src/emote.ts`), the movement sounds each tick lists, with the glider's opening
and closing timed with the clips that open and close it (`src/sounds.ts`), the glider's loops, their
volumes and where they play (`src/glider-sound.ts`), the files the scene preloads, which must hold
every audio file under `assets/` (`src/index.ts`), the locomotion effects' events, intervals and
emitter pool (`src/locomotion-vfx.ts`), and the textures the scene bakes itself
(`tools/textures.ts`, the dust's from `tools/dust-lump.fbx` through `tools/fbx.ts`). A test also
checks that the files in `assets/textures` are the tool's and no others. CI fetches the textures
and the mesh from Git LFS for these checks, so there they fail on a Git LFS pointer; elsewhere they
skip one. They fail on any other file. `node tools/write-textures.ts` writes the textures again.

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
  face, over 0.1s;
- steep face: off walkable ground, on a face steeper than 46.5 degrees, the avatar slides down
  at g along the face, less a scene's steady force up (`src/slope.ts`); faces that hold it still
  leave it stuck, which counts as ground for the jump, the fall and the pose, not for the
  horizontal move. The rules and their numbers are in the
  [decisions guide](../../docs/guidelines/decisions.md#deliberate-divergences-from-unity), under
  "The local player slides down a face too steep to stand on".

It reads the ground with four casts a tick: the avatar's capsule and a ray down from the feet,
the capsule along the facing (1.3m) and a ray down onto the tread past the face that cast finds.

## Locomotion effects

The scene draws the local player's jump, landing and footstep dust, the air jump's ring and the
glider's wind with the SDK's `ParticleSystem` (`src/locomotion-vfx.ts`), from the events of its own
movement model. The sizes, speeds, colours, rates and pool sizes are the
constants there.

- Dust where a jump leaves the ground and where the avatar lands, and a ring where an air jump
  starts, each on the tick its sound plays (`src/sounds.ts`): the sound and the effect share one
  rule. Jump puffs and landing puffs each come at most once a `DUST_INTERVAL`; their lumps live
  longer than a step's, one rising to the knee while another skims back.
- Dust at a foot on each step of the walk, jog and run clips. A tick reads the engine's report of a
  frame and its burst shows `STEP_LEAD` frames after that report, so the dust takes a step when the
  clip reaches its mark by then (`StepsAhead`), and the puff shows as the foot lands instead of a
  run's stride behind it. It counts the frames to come as long as the last one, but no longer than
  `LEAD_FRAME` (0.1 s), so a hitch or a low frame rate takes no step long before its foot lands: a
  puff comes up to `STEP_LEAD` × `LEAD_FRAME` before the clip reaches its mark, and the sound
  hears the step up to a frame after. It keeps the sounds' gates and each gait's least time between
  marks. A step the sound hears matches the one the dust took for that foot landing within half the
  gait's least time, even when the clip changed in between, so it puffs once; a step the sound
  hears that the dust did not take (a clip that changes under the step) puffs with its sound. A
  walking step's puff rises to the shin and knee and skims back; a jogging and a running step's are
  kicked back low along the ground, the run's lumps larger. A step puffs at the foot its mark names,
  from emitters under an entity attached to that foot's bone (`AvatarAttach`), set down to the sole
  and turned from the foot's rotation in the pose the engine writes back to that entity.
- Wind while the avatar glides faster than `GLIDER_WIND_SPEED` across the ground: thin streaks
  from two emitters behind the glider's wing, one each side, thrown back and turned out to their
  side (`GLIDER_WIND`). Each streak grows back from where it starts as it drifts and fades. When
  the glider closes, the emitters stop and the engine clears the streaks at once; a glide too slow
  for the wind starts none but lets those started live on.

The dust and the ring are lit lumps: each particle plays the frames of a sprite sheet over its
life, in which the lump grows, holds and melts away, so it keeps its shape to its end. The lump is
all but gone in the last two frames, so it melts at frame rates too low to draw the last one. The
ring's lumps hold whole for longer and melt quickly at the end, on sheets of their own
(`assets/textures/ring-0.png`, `ring-1.png`), so the ring stays a ring of lumps as it widens.
`tools/textures.ts` bakes the sheets from the dust's mesh,
`tools/dust-lump.fbx`: the mesh lit from above, a pale blue grey over a lilac underside, with a
pale rim and a glint, a soft edge, and its clear texels in the lump's colour so its filtered edge
has no dark fringe. Every lump is turned the same way, so a camera going round a
puff sees the mesh's other sides; a camera-facing particle shows one picture from every side, so
there are four sheets, `assets/textures/dust-0.png` to `dust-3.png`, the mesh from four sides a
quarter turn apart. A sheet's frame follows a particle's age alone, so every lump of a burst shows
one side; each emitter of a pool plays its own sheet, and the emitters take turns, so one puff
after another, the two feet, and a step's walk, jog and run puffs show different sides. Each
emitter also rolls its lumps in the screen plane by a start angle of its own (`initialRotation`):
the emitters that take turns, a pool's or a gait's on both feet, spread their angles evenly across
`ROLL_ARC` (60°) about upright, each at least a third of that from the one before and after it
(`emitterRoll`), so one puff after another is also turned another way. Each roll lies across
upright from the one two turns on, so each foot, and each sheet two emitters of a pool share,
rolls both ways. The sheets are lit from above, and a roll turns the light with the lump, so the
arc keeps the light coming from above. No lump spins (no `rotationOverTime`). The particles'
colour multiplies the sheet. They stay where they were thrown (world space).

Each burst effect has a fixed pool of emitters, sized so that no event is dropped on ticks up to
the longest each allows (`slotsFor`). The ring and its sound play on the press of an air jump, also
for one the ground cancels while the avatar holds its height, before the launch: the press has
happened, so the event stands. The next airtime can begin with a walk off an edge, so rings can
come as close as the air jump's cooldown. The model steps within a tick, so n rings span no less
than n times the cooldown less a tick, which the ring's pool covers, and it holds whole rounds of
the ring's two sides. The jump, landing and ring emitters are children of the player's entity at its
feet, so the engine plays each burst where the avatar is on that frame, not where the scene last
saw it. An emitter waits stopped, which costs the engine nothing; an event plays its one burst.
Once the particles are gone it stops, and it stays stopped for two ticks so the engine sees the
stop before the next play. An event that finds every emitter of its pool busy is dropped.

Each wind streak is a particle turned along its travel (`faceTravelDirection`), its texture,
`assets/textures/streak.png`, a thin line down the middle of its square, clear at its ends. The
wind's emitters hang under an entity attached to the avatar's position and simulate there (local
space), so the streaks move with it. They wait stopped while the avatar does not glide, and the
scene writes them only when the glide starts or ends or its speed crosses `GLIDER_WIND_SPEED`.

Every emitter hangs under the player's entity or under an entity attached to the avatar. Where an
avatar modifier area hides the avatar, the effects still show until the engine hides the player's
children and avatar attachments with the avatar
([#3484](https://github.com/decentraland/dcl-one/pull/3484)).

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
