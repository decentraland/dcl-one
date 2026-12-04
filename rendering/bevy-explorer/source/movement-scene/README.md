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
animator and its state machine (`src/animator.ts`, `src/character-animator.ts`), the
animator's parameters as the scene derives them from the movement model, with the jump, glide and
emote rules (`src/animation-parameters.ts`), the locomotion effects' events, intervals and
emitter pool (`src/locomotion-vfx.ts`), and the texels of the textures the scene draws itself
(`tools/textures.ts`), as the engine reads them. Where Git LFS has fetched those textures, a test
also checks that the files in `assets/textures` are the tool's; it skips a Git LFS pointer and
fails on any other file. `node tools/write-textures.ts` writes them again.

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

The scene draws the local player's jump, landing and footstep dust, the air jump's ring and the
glider's wind with the SDK's `ParticleSystem` (`src/locomotion-vfx.ts`), from the events of its own
movement model:

- dust where a jump leaves the ground, and where the avatar lands from more than 0.5 m (the landing
  sound's event), each at most once every 0.25 s;
- a ring where an air jump starts, on its press, as its clip starts;
- dust at a foot on each step of the walk, jog and run clips, on the footstep sound's event, at
  most once every 0.37 s walking, 0.26 s jogging and 0.2 s running. On ticks of 1/30 s that vary
  by up to 33 ms either way, two steps may be heard 66 ms closer than their clip times. The jog's
  footstep times, 0.21 and 0.54 s, put its feet down 0.33 and 0.337 s apart, so every jog step
  puffs. The run plays the same times on its 0.533 s clip, so its feet come down 0.21 and 0.323 s
  apart, and the 0.2 s least time drops some of the steps 0.21 s after the last: about 14% of the
  run's steps (8 to 17% over seeded 20 s runs), until the run has footstep times of its own.
  Each foot has two emitters
  under an entity attached to its bone (`AvatarAttach`), so the dust follows the foot. The step's
  event does not name its foot, so the scene takes the foot further forward along the avatar's
  facing, in the pose the engine writes back to those entities, for the one that comes down; at a
  heel strike the foot behind, on its toes, has the lower ankle. Each burst sets its emitter down
  to the foot's sole (at most 0.1 m below the bone, and not below the player's feet) and turns it
  from the foot's rotation in that pose. A step that finds both of its foot's emitters playing is
  dropped.
- wind 2 m above the feet while the avatar glides faster than 1 m/s across the ground: one looping
  emitter on an entity attached to the avatar's position throws points of 0.05 to 0.09 m back at
  5 m/s from a 3.5 m line across the avatar, half opaque and fading out over 1.2 s. They move with
  the avatar (local space), so while it glides they hang nearly still in the air behind it. Once
  the wind stops, the emitter plays on until its last particles are gone (1.2 s),
  then stops.

A puff of dust is two lumps and three more at even odds each, half opaque across 0.12 to 0.26 m,
thrown at 2 to 3.5 m/s along a cone 50 degrees above the avatar's back: over their 0.2 s they rise
0.3 to 0.55 m and drift back at about 1.8 m/s. The ring is 20 lumps half opaque across 0.12 m thrown
out level at 2.5 m/s from a disc of 0.2 m: it is 1.15 m across three quarters into their 0.2 s, while
they are still 0.6 opaque. The SDK's
colour over a particle's life is linear, so the lumps fade only to half opaque and shrink to a fifth
of their size instead: three quarters into their life they are still 0.6 opaque.

Each burst effect has a fixed pool of emitters (dust 4, ring 3, two on each foot). The jump,
landing and ring emitters are children of the player's entity at its feet, so the engine plays each
burst where the avatar is on that frame, not where the scene last saw it. An emitter waits stopped,
which costs the engine nothing; an event plays its one burst. Once the particles are gone it stops,
and it stays stopped for two ticks so the engine sees the stop before the next play. An event that
finds every emitter of its pool busy is dropped. The particles are a white lump,
`assets/textures/lump.png` (a solid core half its size and a soft edge, still half opaque across
three quarters of it, drawn by `tools/textures.ts`), and stay where they were thrown (world space).
The wind's points are a soft dot, `assets/textures/dust.png`.

The first time the engine draws an effect it compiles the effect's shaders and loads its texture,
which froze the web page for 0.35 to 0.5 s at each effect's first use. From its start the scene
draws an unseen copy of each effect under the player's entity (`warmUpEffects`: particles emitted
all along but transparent, a ribbon far under a pixel). While the realm loads, the player is out of
the world and the engine draws none of the scene's particles, so the scene removes the copies 3 s
of the engine's frames after its first tick with the player in the world: the first tick on which
the engine reports playing an animation that any scene, this one or another, publishes for the
player. The copies live on while the engine plays none.

Every emitter hangs under the player's entity or under an entity attached to the avatar. Where an
avatar modifier area hides the avatar, the effects still show; hiding them with it needs an engine
change.

Other players get no effects: the scene does not see when they jump, land, step or glide.

Two effects have an alternative in `src/locomotion-vfx.ts`, on trial against the points:

- the air jump's ring as a texture (`RING_TEXTURE`): one particle lying flat,
  `assets/textures/ring.png`, whose ring grows from 0.36 to 1.2 m across in 0.18 s and fades out
  over 0.2 s;
- the glider's wind as ribbons (`GliderRibbons`): three thin streaks a second, three or four at
  once, boxes 0.045 m across with an unlit material whose alpha texture,
  `assets/textures/ribbon.png`, fades them from 0 at their ends and edges to 0.5 in the middle. The
  engine loads an alpha texture as sRGB and reads the length of its linear colour, so the middle's
  texels are a grey of 146, not 74. Each starts 0.5 to 1 m behind a line 2 m across the avatar at
  the glider's wing, 2.6 m above its feet, grows back to 3 to 5 m over half its life by a `Tween`
  and thins out over the rest, living 1.2 to 1.6 s. The streaks hang under an entity attached to the
  avatar, so they move with it; a waiting streak is hidden and has no `Tween`, so it costs
  the engine nothing. While a streak tweens, the engine writes its `Transform` and `TweenState` back
  to the scene every frame: up to 5 streaks at once.

While they are on trial, `src/vfx-ab.ts` switches between them: key 1 switches the ring between the
points and the texture, key 2 the wind between the points and the ribbons, and each switch logs
`vfx-ab ring=... wind=...` to the scene log. The points play until a key switches. The switch and
every line that names `vfx-ab` are removed before merge.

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
