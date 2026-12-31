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

The scene builds with an SDK preview this repository publishes: `sdk.yml` publishes the SDK of a
pull request from this repository as `@dcl-regenesislabs/*` packages, and `package.json` aliases
`@dcl/sdk` and `@dcl/js-runtime` to one such version. The pin is a preview of the draft
[#3940](https://github.com/decentraland/dcl-one/pull/3940) "feat(sdk): export every protocol
component (do not merge)", as the bridge scene's is. The SDK in `library/js-sdk-toolchain` leaves
out the movement components the scene uses, `AvatarMovement` and `AvatarMovementInfo`
([decision](../../../../docs/adr/2026-10-26-sdk-in-dcl-one.md)).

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
move's emote rule (`src/emote.ts`), the 0.25 s blend out of standing when the animation turns
non-idle, a playing emote included (`src/start-blend.ts`), the movement sounds each tick lists, with the glider's opening
and closing timed with the clips that open and close it (`src/sounds.ts`), the glider's loops, their
volumes and where they play (`src/glider-sound.ts`), the files the scene preloads, which must hold
every audio file under `assets/` (`src/index.ts`), the locomotion effects' events, intervals and
places (`src/locomotion-vfx.ts`), and the pool of lumps they throw (`src/lumps.ts`). The lumps'
tests run the SDK's own tween system against a stand-in for the engine's half
(`test/lump-engine.ts`). `test/short-jump.test.ts` instead runs the scene's `main()` through
`engine.update` and the SDK input system, to cover Jump events that share one update.

`typecheck` checks the scene (`tsconfig.json`, which covers `src/`) and then the tests with the
modules they import (`test/tsconfig.json`), with Node.js's types in place of the scene runtime's.
The tests and `test/run.mjs` are not part of the deployed scene (`.dclignore`). The Explorer CI job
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

The scene draws the local player's jump, landing and footstep dust and the air jump's ring
(`src/locomotion-vfx.ts`) from the events of its own movement model. All of them throw lumps of dust
from one pool (`src/lumps.ts`). The counts, sizes, speeds, lives and pool size are the constants in
those two files. They play only while the engine uses this scene's `AvatarMovement`
(`AvatarMovementInfo.controlled`): while another scene's moves the avatar, the model's jumps and
steps are not the avatar's, so nothing is thrown.

- Dust where a jump leaves the ground and where the avatar lands, and a ring where an air jump
  starts, each on the tick its sound plays (`src/sounds.ts`): the sound and the effect share one
  rule. Jump puffs and landing puffs each come at most once a `DUST_INTERVAL`.
- Dust at a foot on each step of the walk, jog and run clips, the same puff on each. One tracker of
  the playing clip (`ClipTracker` in `src/sounds.ts`) finds the marks its feet land on, for the
  sounds as the clip passes them and for the dust with a lead. A tick reads the engine's report of a
  frame and the lumps it throws first show `STEP_LEAD` frames after that report, so the dust takes a
  step when the clip reaches its mark by then (`StepsAhead`), and the puff shows as the foot lands
  instead of a run's stride behind it. The lead counts the frames to come as long as the last one,
  but no longer than `LEAD_FRAME` (0.1 s), so a hitch or a low frame rate takes no step long before
  its foot lands: a puff comes up to `STEP_LEAD` × `LEAD_FRAME` before the clip reaches its mark, and
  the sound hears the step up to a frame after. It keeps the sounds' gates and each gait's least time
  between marks. A step the sound hears matches the one the dust took for that foot landing within
  half the gait's least time, even when the clip changed in between, so it puffs once; a step the
  sound hears that the dust did not take (a clip that changes under the step) puffs with its sound,
  unless the dust took a step of either foot within that half before it. A step puffs at the foot its mark names, where that foot lands; a foot down already puffs at its sole,
  under the pose the engine writes back to an entity attached to its bone (`AvatarAttach`).

A lump is an entity that draws a lit mesh, `assets/models/dust-lump.glb`, so the sun, the ambient
light, a scene's own light and the fog light it as they light the rest of the world. It casts no
shadow (`GltfNodeModifiers`) and has no collider. A lump is thrown with one `Tween` that moves and
scales it at once and a `TweenSequence` for the phases after it: it grows, holds as it starts to
shrink, and shrinks to nothing; it does not fade. Both are written once, as it is thrown. The engine
does not play a `TweenSequence` itself: the SDK's tween system in the scene starts each phase when
the engine reports the last one done, a frame later, and the tweens are shorter by the frames that
costs, so on even frames a lump shows for the life it draws (`phaseTimes`). They count on frames as
long as the median of the last few ticks', each at most `LEAD_FRAME`, so a long frame on the throw
does not change the flight; the burst still starts where the whole frame takes the avatar.
The lumps are all turned the same way and stay
in the world where they were thrown, so a burst starts where the avatar has moved to by the frame
that shows it: a step's on the ground where its foot lands, at the reach its clip has on the mark
(`Feet.landing`), a jump's, a landing's and a ring's at the feet. The ring's also moves with the
avatar's vertical speed, because the press's frame still rises or falls before the hover holds.

The pool is made as the scene starts and used again and again; a waiting lump has a scale of 0.
`POOL_SIZE` holds every lump of every effect at the shortest interval its events allow, for the
longest lived lumps, on ticks up to `POOL_TICK` (`burstsAtOnce`). On longer ticks an effect takes the
lumps the others leave, and throws fewer when none wait. The last tween of a
lump's sequence does not play, and the lump may be thrown again once the engine reports that tween
paused: neither a long frame just after a burst nor a late report of an earlier phase cuts a flight
short.

The ring and its sound play on the press of an air jump, also for one the ground cancels while the
avatar holds its height, before the launch: the press has happened, so the event stands. The next
airtime can begin with a walk off an edge, so rings can come as close as the air jump's cooldown. A
press whose own step reaches the ground is the exception: the landing cancels it at once and it
counts no jump (`src/vertical.ts`), so it plays neither the ring, the sound nor the air jump clip. Its
air jump stays unspent, so past a ledge a later press in that fall air jumps instead of opening the
glider.

`dust-lump.glb` is one mesh of 136 vertices and 268 triangles, about 3 m across, so a lump's scale is
about a third of its width. It was converted once from an FBX file by a script that is not kept: the
file's vertices, normals and triangles in its own axes and units, without its node's transform, and
one material, not metallic, with a roughness of 0 and a pale blue base colour
(0.81, 0.945, 1 in linear RGB). To change the mesh or its colour, edit the `.glb`; it is stored in
Git LFS. Where the mesh comes from and its license are in the
[decisions guide](../../docs/guidelines/decisions.md#deliberate-divergences-from-unity).

Known limitation: the lumps are entities of the scene in the world, not children of the avatar, so
where an avatar modifier area hides the avatar, the dust and the ring still play, until the scene is
told its avatar is hidden ([#5689](https://github.com/decentraland/dcl-one/issues/5689) "Movement
scene: know when the player's avatar is hidden").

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
