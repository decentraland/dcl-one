# Running and reproducing the Motion Matching experiments

## Which setup to use

| Task | Setup | Data |
|---|---|---|
| Compare clips, poses and trajectories | `pivot-viewer/`, port 8270 | Core DCL and GASP exports. The remaining banks expand the library to 82 options. |
| Evaluate Jog on the player's avatar | DCL Running Pivot Comparison as an SDK7 portable, port 8234 | `.local/dcl-pivot-ab/scene` and the Bevy web build. |
| Compare behavior with Unreal GASP Mover | Motion Matching References, `Epic · Game Animation Sample 5.8 Mover · Live experiment` mode | The portable with a live bank, a compatible Bevy build and the relevant track variant. |
| Reproduce one measurement | `tools/smoke.mjs`, `turn180-full-jog-W` scenario | The external LOCOMOTION driver, SDK7 portable, fixed spawn and reference trace. |

Here, `$Checkout` is a clean clone of DCL-ONE on `feat/motion-matching-comparison-and-port` containing the experiment code. Restore animations, models and native traces separately under the lab's `.local/` directory. Keep DCL, Epic and third-party demo exports separate by source.

```powershell
$Checkout = (Resolve-Path 'path/to/dcl-one').Path
$Source = Join-Path $Checkout 'rendering/bevy-explorer/source'
$Lab = Join-Path $Source 'local-harness/motion-matching-poc'
$Data = Join-Path $Lab '.local'
$Web = Join-Path $Source 'react-web'
```

These commands assume Node 24, pnpm 12.21.0 and PowerShell. The measurement driver uses Chrome. Exporting DCL clips requires Blender 5.2 and uv. Running native GASP requires UE 5.8 and the Game Animation Sample installed for that engine version.

## Browser viewer

```powershell
pnpm --dir "$Lab/pivot-viewer" install --frozen-lockfile
pnpm --dir "$Lab/pivot-viewer" run start
```

Open the pivot viewer. The default panes show the Blender-authored DCL clip, procedural DCL IK, GASP → DCL and native GASP. For comparison, choose one gait, turn on **Root path**, choose **Top** under **View**, and pause using **Jump to turn**. Each pane has its own playback speed. Some entries have only one source take. The viewer shows the actual direction of that take. [Pivot viewer](http://127.0.0.1:8270/)

The following files are required relative to `$Data`.

| Purpose | Exact paths |
|---|---|
| Stock pose and rig | `baseline/stock-clips/Jog.glb`, `dcl-retarget-look/DressedBaseMale.glb` |
| DCL root trajectory | `dcl-pivot-ab/brake/jog-w-to-s-60hz.json` |
| Authored clips | `dcl-pivot-ab/authored-refined/manifest.json`, `Jog_AuthoredRefined_left.glb`, `Jog_AuthoredRefined_right.glb` in the same directory |
| Procedural IK | `dcl-pivot-ab/generated/manifest.json`, `DCL_Pivot_Generated_0.glb`, `DCL_Pivot_Generated_1.glb` in the same directory |
| DCL adaptations | `dcl-pivot-ab/donor/manifest.json`, `DCL_Pivot_100STYLE_{0,1}.glb`, `DCL_Pivot_O3DE_{0,1}.glb` in the same directory |
| GASP samples | `night-gasp/export/GaspMannequin.glb`, `night-gasp/mover-rework/planar-runtime/{clips.json,clips.bin}`, `night-gasp/mover-rework/planar-timing-v5/{clip-timing.json,root-tracks.bin}` |

With the full dataset, `/library.json` returns **82 modes** with **171 unique asset URLs**. The server generates some URLs from the banks at startup. A missing file in an optional source can shorten the menu while the server keeps running. Verify the full dataset with the following check.

```powershell
$site = 'http://127.0.0.1:8270'
$modes = Invoke-RestMethod "$site/library.json"
$paths = $modes | ForEach-Object {
  $_.model
  $_.jog
  $_.clips | ForEach-Object { $_.pose }
} | Where-Object { $_ } | Sort-Object -Unique
"Motions: $($modes.Count). Asset URLs: $($paths.Count)."
foreach ($path in $paths) {
  $null = Invoke-WebRequest -Method Head -Uri "$site$path" -ErrorAction Stop
}
```

The full dataset requires these additional sources. Braces enumerate filenames or filename variants.

| Source | Additional files under `.local/` |
|---|---|
| Early DCL | `arcade-contact/src/turn-data.ts` and `arcade-contact/assets/animations/{Walk_Flow,Jog_Flow,Jog_Pivot,Run_Flow,Run_Pivot}_{0,1}.glb` |
| O3DE | `o3de-native/local-poses.f32`, `o3de-port-data/{Rin.glb,manifest.json,meta.json,o3de-skin-bind.ts}` |
| Holden, Simple, 100STYLE | `holden-upstream/resources/database.bin`, `holden-port-build/Holden.glb`, `simple-port-build/{Simple.glb,simple.db,simple-skin-bind.ts}`, `100style-prior-art-audit/{Neutral_FR,Neutral_FW,Rushed_FR}.bvh` |
| Voxell | `dcl-retarget/Voxell.glb`, walk clips from `voxell-upstream/assets/bvh/Walk/`, run clips from `voxell-upstream/assets/bvh_not_use/Run/`, and `voxell-pivot/{Left,Right} Turn 180.normalized.bvh`. The walk files are named `Waking Turn Right 180.bvh` and `Walking Turn Left 180.bvh`. The run files are named `Running Turn Left 180.bvh` and `Running Turn Right 180.bvh`. |
| ItsAshn | `night-itsashn/data/{ItsAshn.glb,itsashn.json}`, `night-itsashn/parity/turn180-full-{jog,run,walk}-W__fps60.{godot,input}.json` |
| Sousa, Orpan | `sousa-port-data/samples.{json,bin}`, `sousa-skin/{Sousa.glb,skeleton.json}`, `native-rig-agent-sousa-suite/godot/sousa-turn180-full-jog-W/native.jsonl` and `native.jsonl.rig.jsonl`, `orpan-port/meta.json`, `native-rig-agent-orpan-suite/orpan-turn180-full-{jog,run}-W/{actual-input.json,native-rig.json}` |
| Ponton, EMM | `ponton-port-data/{Joe.glb,joe-bind.ts,JLData.mmpose,JLData.mmskeleton}`, `emm-port-data/{Bryce.glb,bryce-bind.ts,EnvironmentObstaclesMMData.mmpose,EnvironmentObstaclesMMData.mmskeleton}` |
| Carousel | `carousel-data/{meta.json,ch24-bind.json,ch24.glb}`, `carousel-native/Assets/Resources/loco_database.bin.txt` |
| Kinema, MxM | `ground-parity/kinema-build/{Kinema.glb,kinema-bind.ts}`, `ground-parity/kinema-visual-oracle/{freestyle-seed-3,matrix-4-1}/{poses,unity}.jsonl`, `night-mxm/horizontal/turn180-full-{jog,run}-W__fps60.jsonl` |
| CMU, ACCAD | `mm-cmu-source/69_12.bvh`, `accad-native/{Male1_B15_WalkTurnAround,Male1_C17_RunTurnAround}.bvh` |

The clip preparation tools are in `tools/reference`. `dcl-pivot-brake-replay.mjs` generates the DCL root trajectory at 30, 60 and 120 Hz. `dcl-pivot-authored.py`, `dcl-pivot-generate.py`, `dcl-pivot-donor.py` and `dcl-pivot-gasp.py` generate their respective clip sets. These tools require more inputs than the viewer manifest lists. When replacing a model or clip version, check entry and exit phase, foot placement, turn directions and units before replacing the reference. `build-reference-lab.ps1` is the Windows build recipe for the shared references. It uses MSVC, Emscripten and installed upstream projects, and assumes local imports and absolute paths to the installed engines.

## DCL Running Pivot Comparison in Bevy

The Explorer web build and SDK7 preview run as separate processes. From `$Source`, run `BRIDGE_SCENE_PREVIEW=0 just wasm` in Bash or a compatible shell, with the prerequisites listed in the Bevy Explorer `readme.md`. This recipe builds the engine WASM, scene runtime, sandbox worker and HUD, then starts Vite. Reproducing a historical measurement requires a verified package containing `/engine/pkg/build-info.json`. The `just wasm` recipe generates `/engine/pkg/manifest.json`, so generate a separate, accurate `build-info.json` for the resulting build. `tools/smoke.mjs` reads `engineVersionSha` from that file and checks it against `/performance_state`. Record the build variant, WASM and sandbox worker hashes, and the version together.

The staged scene is at `$Data/dcl-pivot-ab/scene`. The preview needs `bin/game.js`, `scene.json`, `main.crdt`, `assets/animations/` and `.dclignore`. Rebuilding also requires the staged `src/`. `tools/reference/stage-dcl-pivot-ab.py` assembles this directory from `arcade/`, the shared root trajectory and four variant manifests. The base `.local/arcade-contact` needs `main.crdt`, `.dclignore`, `tsconfig.json`, `scene.json`, `src/turn-data.ts` and the GLBs from its `poses` table. The staging script checks the skeleton and phases, and expects one clip per direction. Install the lab's pinned dependencies using its lockfile and run the SDK CLI from that installation.

```powershell
pnpm --dir $Lab install --frozen-lockfile
$SdkCli = Join-Path $Lab 'node_modules/@dcl/sdk-commands/dist/index.js'
$PivotScene = Join-Path $Data 'dcl-pivot-ab/scene'

# Restage the scene after changing source clips or code.
$Blender = 'C:/Program Files/Blender Foundation/Blender 5.2/blender.exe'
& $Blender --background --factory-startup --python-exit-code 1 --python "$Lab/tools/reference/stage-dcl-pivot-ab.py"

# If you need to rebuild, run the same SDK CLI from the scene directory.
Push-Location $PivotScene
try { node $SdkCli build --skip-install } finally { Pop-Location }

# Start the preview in a separate console with the same variables.
Push-Location $PivotScene
try {
  node $SdkCli start --port 8234 --no-browser --no-client --skip-build --no-watch
} finally { Pop-Location }
```

Browser measurements need the HUD bridge on port 8110. To reuse an existing build at `.local/bridge`, run the same preview command on port 8110. That package's `scene.json` points to `bin/index.js`. To rebuild the bridge from source, run these commands.

```powershell
pnpm --dir "$Web/bridge-scene" install --frozen-lockfile
pnpm --dir "$Web/bridge-scene" --filter @dcl/hashing build
pnpm --dir "$Web/bridge-scene" run build
pnpm --dir "$Web/bridge-scene" start --port 8110 --no-browser --no-client --skip-build --no-watch
```

Use the Vite server started by `just wasm`. If you are using an existing build or need to restart Vite manually, stop any Vite process on port 5173 first and run the following in a separate PowerShell console.

```powershell
$env:BRIDGE_SCENE_PREVIEW = '0'
pnpm --dir $Web run dev --host localhost --port 5173 --strictPort --configLoader runner
```

Check `http://localhost:8110/about` and `http://localhost:5173/engine/pkg/build-info.json`. Open the portable as a player and press `E` to cycle through Quick, Brake, Generated IK, Blender Refined, O3DE Adapted and 100STYLE Adapted. Check that `/live_scenes` lists both the track and the `DCL Running Pivot Comparison` portable. For the stock baseline, run the published `movecontroller.dcl.eth` alone on the same track. [Open the local DCL portable](http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=24%2C44&portables=http%3A%2F%2Flocalhost%3A8234&bridgePort=8110&guest=1)


## GASP Mover in Bevy

In the known local setup, the scene is at `.local/play-gasp-hurdle/reference` and the local copy of the obstacle track is at `.local/play-gasp-hurdle/track`. Automated measurements use a separate build at `.local/gasp-contract-stamped` with `gaspLiveEnabled` and `gaspInputFrames`. Choose one verified configuration for the handoff and include the following.

- `scene.json`, `main.crdt`, `bin/game.js`, `assets/`, `data/`, `.dclignore` and the staged source. `src/reference-assets.ts` checks the flags and chunk manifest.
- A Bevy web build with compatible `AvatarMovement.local_pose` support. `references/gasp-mover/avatar-pose-wire.ts` appends the pose to the SDK wire format. The engine receives it in `crates/user_input/src/avatar_movement.rs` and applies it to the live avatar. Input-accurate runs also need the `movement_input` stream implemented in `crates/user_input/src/avatar_movement/input_frames.rs`.
- Separate hashes for `bin/game.js`, the engine WASM, the sandbox worker and the banks. The historical `build-info.json` labeled `GASP Mover local avatar pose` reports `dirtyFiles: 11`. For a reproducible measurement, rebuild from a clean branch and rerun verification, or provide a verified binary artifact with its original build metadata.

For manual testing, start the GASP scene preview on a separate port, such as 8256, and put that URL in the `portables` parameter of the same Explorer link. In **DEBUG**, select `Epic · Game Animation Sample 5.8 Mover · Live experiment`. Check for the `[mm-references] ready: Epic…Mover…` log entry and look at the player's pose. A moving mannequin confirms only mannequin playback. For obstacle tests, run the matching copy of the test track as a realm. The public Sepolia preview is suitable for orientation and the flat-ground scenario. The track and the portables have separate URLs. These steps use local portable previews.

To recreate the live bank, `tools/reference/stage-references.mjs` accepts `MM_REFERENCE_SCENE`, `MM_GASP=1`, `MM_GASP_LIVE_DIR` and `MM_GASP_INPUT_FRAMES=1` for timestamped input frames. Obstacle traversal also needs `MM_GASP_TRAVERSAL_DIR` and `MM_GASP_TRAVERSAL_PLAYBACK_DIR` with compatible exports. The live bank needs `manifest.json`, `clips.bin`, `root-tracks.bin` and the `bank-N.f32` and PCA files listed in the manifest. The Motion Matching References build also reads the shared banks for Simple, Holden, Ponton, O3DE and other modes. Use a staged package for the first run. `gasp-export.py`, `gasp-mover-pose-prepare.ps1`, `gasp-mover-pose-capture.mjs` and `pack-gasp-mover-clips.mjs` are the entry points for recreating native data with UE 5.8. `gasp-mover-live-parity.mjs` compares the exported runtime against a separate native NDJSON recording.

## One reproducible W→S test

Prepare `.agent-work/locomotion` inside DCL-ONE. Pass the checkout containing that directory to `tools/smoke.mjs`. The minimum inputs for this test are `bevy-drive/lib.mjs`, `bevy-drive/driver-ext.mjs`, `scenarios-anim-h/turn180-full-jog-W__fps60.json` and `scenarios-anim-h/turn180-full-run-W__fps60.json`. Initialization reads the Run scenario even when running Jog A/B. The local copy of `bevy-drive/lib.mjs` sets `HERE` to a path tied to the original machine. Set it to `import.meta.dirname` in the handoff copy and keep the rest of the driver intact. Transfer the runner and scenarios together. Without those files, `smoke.mjs` exits before it launches the browser.

The scenario holds W from 0 to 1.5 s, S from 1.5 to 3 s, then releases input for 1.5 s. The target is 60 FPS, the camera is at 0°, and the Locomotion Track spawn is `64,0,64`. To reproduce the earlier headless measurements, start the local track realm on port 8135 with `node "$Lab/tools/reference/offline-track.mjs" 8135`. The script retrieves a pinned scene from Worlds and disables the network room. It still needs access to Worlds. Record the track and scene entity version that were served for each benchmark.

```powershell
$env:MM_TEST_REALM = 'http://127.0.0.1:8135'

# Quick DCL IK calibration with a fixed dt.
node "$Lab/tools/smoke.mjs" $Checkout http://localhost:5173 --arcade --review --dcl-pivot-ab --pivot-input=ws --case=generated --fixed --tag=handoff-ws

# Visible run of the same test with real dt, keyboard input and frame capture.
node "$Lab/tools/smoke.mjs" $Checkout http://localhost:5173 --arcade --review --dcl-pivot-ab --pivot-input=ws --case=generated --headed --external --tag=handoff-ws
```

The script verifies the name and hash of `bin/game.js` against the preview, checks the Explorer version and confirms that the portable loaded. For each take, inspect `reverseMs`, `halfMs`, `overshootCm`, `activeFrames` and any clip-selection errors. The commands save recordings to `.local/dcl-pivot-ab/headless-handoff-ws` and `.local/dcl-pivot-ab/visible-handoff-ws`. Historical reference traces are in `.local/dcl-pivot-ab/headless-final/generated.jsonl`, `.local/dcl-pivot-ab/visible-final/generated.jsonl` and `.local/dcl-pivot-ab/brake/controller-evidence.json`. Match each result to the corresponding dt mode. The metrics show how the run performed. Inspect frames to evaluate the foot-plant phase and style.

For calibration and review, capture the input event, capsule velocity and position, avatar heading, active clip and weight, and the next step. This smoke test checks movement and the selected clip. For frame-by-frame bone comparison, run a separate pose audit and inspect the live avatar from above and from the side. A complete Jog A/B still needs a dedicated S→W scenario. The current comparison accepts `ws`, `ad`, `ad-gap` and `da-gap`.

## Verification completed during handoff preparation

- Exercised the actual `pivot-viewer/host.mjs` loading path and HTTP handler against the existing data. `/library.json` returned 82 modes. The handler returned HTTP 200 for all 171 unique model, Jog and clip URLs. Existing user servers stayed running.
- Inspected the local manifests and DCL A/B trace headers. The staged portable, separate fixed/headed Jog recordings and local GASP Mover live-bank and traversal chunks were present. Staged the DCL scene from the listed inputs in an isolated temporary directory using Blender 5.2.2. The result contained six modes and 31 GLBs.
- The handoff still needs a clean dependency install, WASM rebuild and repeat run in Explorer as acceptance checks. This audit used the existing local data and skipped installation and rebuilding.
