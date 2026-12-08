# How we measured Unity–Bevy locomotion parity

The Claude chat `90a28161-c655-4612-a084-f0d4c17ccb34` **LOCOMOTION [75f6e2]** covered the port of DCL's stock locomotion to Bevy. Its findings provide a baseline for DCL movement and a way to distinguish controller defects from measurement errors. In Motion Matching, these tests establish the baseline for speed and responsiveness. For GASP or another external controller, use a recording of that source as the parity reference.

## How the method developed

1. **Recorded a measurable Unity baseline.** Each scenario specifies timed input changes, camera orientation, warmup and release. The recorder writes the input the engine consumed and the player's state after movement on every frame. Unity calculates velocity on a fixed 50 Hz tick and updates position using frame time. Matching the display frame rate does not synchronise those clocks.
2. **Identified false regressions in Bevy.** In the historical build, the SDK7 scene could miss a frame. Until the next reply, the engine kept applying the previous velocity. Identical releases or changes of direction could therefore reach the engine on different frames. Aligning the analysis to actual input, frame intervals and scene replies accounted for some of the discrepancy. Build-specific findings and measurements are in KATA `st8k` **RESEARCH: locomotion — causes of the slippery feel, Unity model and measurement method**.
3. **Separated fast iteration from acceptance.** The offline harness replays the actual movement-scene code against recorded profiles. It must first reproduce the baseline Bevy capture before it can guide parameter changes against Unity. Then run the staged checks in the client, starting with a headless preflight and continuing in a foreground window. Under load or after losing focus, Chrome changed frame intervals and dropped keystrokes. Such captures helped diagnose the setup and were excluded from the reference set.
4. **Fixed the test location and checked build identity.** Early traces came from different worlds. Some test locations had unexpected steps and loading stalls. On Locomotion Track, verify the realm, base parcel, spawn coordinates and absence of unrelated collisions. Before each series, verify the portable's resolved hash using `/live_scenes` and the engine version using `/performance_state`. `/list_portables` could omit a startup portable supplied in the URL.
5. **Measured movement and animation separately.** For movement-only captures, animation was disabled in builds that supported the toggle. Separate animation traces recorded clip, weight, phase and playback rate. Fixed sampling helps compare algorithms. A live visual pass shows actual input delivery, collisions, crossfades and foot contacts. The stock movement port was developed separately from the Motion Matching experiment.

- PR #1254 feat(explorer): locomotion movement parity by per-frame movement model in the movement scene — merged — https://github.com/decentraland/dcl-one/pull/1254
- PR #10652 feat: locomotion recorder for frame-by-frame movement traces — open — https://github.com/decentraland/unity-explorer/pull/10652
- PR #132 feat: locomotion measurement track and geometry course at 20,40 — open — https://github.com/decentraland/sdk7-test-scenes/pull/132

## Tools and recordings

The historical capture directory is `.agent-work/locomotion` in the `dcl-one` checkout. It is at `C:/DCL/ONE/.agent-work/locomotion` on the original machine. It is ignored by Git and needs to be transferred separately or rebuilt from captures. `bevy-drive/suite.mjs` hardcodes the original absolute `ROOT`. On another machine, verify that path and the `lib.mjs` and `driver-ext.mjs` dependencies before diagnosing the movement model.

| Task | Path relative to `.agent-work/locomotion` |
| --- | --- |
| Record in Unity, check focus and capture status | `unity-recorder.md`, `mcp.sh`. The Unity PR contains the recorder in `Explorer/Assets/DCL/Character/CharacterMotion/LocomotionRecorder/`. |
| Start and verify the Bevy build | `bevy-drive/README.md`, `bevy-drive/build-wasm.sh`, `bevy-drive/wasm-dev-noopen.sh`, and `bevy-drive/serve-local-scene.sh` for the baseline movement scene. The Motion Matching portable has its own startup procedure. |
| Record Bevy with console-driven or trusted keyboard input | `bevy-drive/suite.mjs`, `bevy-drive/driver-ext.mjs`, `bevy-drive/lib.mjs`. The core driver and its instructions are also in Git at `rendering/bevy-explorer/source/local-harness/web-driver/`. |
| Replay quickly and tune parameters | `harness/extract.ts` builds profiles from recordings. `harness/run.ts` replays planar movement. `harness/jump.ts` and `harness/dj.ts` cover jumps and double jumps. |
| Compare traces and repeat-to-repeat variation | `compare/compare.py`, `compare/README.md`, `trace-format.md`. |
| Run the suite at 20,40 | Scenarios in `flat-2040/suites/`, spawn points in `flat-2040/spawns.tsv`, and Unity references in `traces/unity-2040/{h,jump,dj}/unity/`. |
| Check a sharp reversal with animation | `scenarios-anim-h/turn180-full-jog-W__fps60.json` and two repeats in `traces/unity-anim-9d292c3-unscaled/horizontal/unity/`. |
| Check the live client in stages | `bevy-drive/stage.mjs`, `stages/README.txt` and each stage's `expect.json`. Historical expectations are tied to the build that produced them. |

`compare/gen_scenarios.py` generated nested smoke, core and full suites of 14, 99 and 1,028 scenarios using a fixed seed. They cover Walk, Jog and Run, direction, start, hold and release, 45°/90°/135°/180° turns, gait changes, strafing, short taps and repeated input changes. Those counts describe the generated suite. Check the traces and report for the workload actually completed on a given build. The track has separate sets for flat movement, jumps and double jumps. Steps, slopes, walls and elevation changes have dedicated scenarios.

## Reproduce one W→S reversal

The reference `turn180-full-jog-W` begins with W at 0 s, switches to S at 1.5 s, and releases at 3.0 s. Camera yaw is 0°, both gait modifiers are off, warmup is 1 s, and capture ends at 4.5 s. In the two verified Unity traces, the actual switch occurred at 1.500135 s and 1.500415 s. Both use `dt real`, `component` input, animation enabled, and spawn (64, 0, 64). Both report `dropped = 0` and `input_mismatch_frames = 0`. Z differed by about 5.6 cm at the switch. Account for this repeat-to-repeat spread when judging absolute accuracy.

1. **Unity.** Use the existing reference traces for the same location and capture mode. To record again, use an instrumented standalone Unity Explorer build with `--debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40`. `unity-recorder.md` documents the MCP commands `run_locomotion_suite` and `get_locomotion_status`. The reference run at real frame intervals used standalone. The Editor at fixed dt is useful for model checks.
2. **Bevy movement.** Start the appropriate build and scene preview. Set `BEVY_URL` to the realm, position and portable URL described in the launch instructions. Run `/live_scenes` and `/performance_state` before recording. Run the following in Bash from `.agent-work/locomotion`.

   ```bash
   node bevy-drive/suite.mjs \
     --url "$BEVY_URL" --base 20,40 --spawn 64,0,64,0 \
     --scenarios scenarios-anim-h/turn180-full-jog-W__fps60.json \
     --fps 60 --dt real --repeats 2 --headed --vsync --control \
     --out traces/handoff-w-s/bevy
   ```

   `--control` adds a run with trusted CDP keystrokes in `control/`. `suite.mjs` primarily measures movement and attempts to turn off animation if the build supports that command. For poses, capture separately in the experiment build using [`tools/smoke.mjs`](../tools/smoke.mjs). Use `--arcade --review --dcl-pivot-ab` for DCL variants and `--references --arcade --review` for external ports. Confirm that the resulting trace contains the animation fields.
3. **Compare.** Check the header, spawn point, actual FPS, consumed input and footer. Align reversals to the frame where consumed direction changes sign. Measure how far the avatar continues in the old direction, braking and acceleration times, speed at the same time offset, avatar yaw and root motion. For animation, compare clip weights, foot phase, contact onset, planted-foot displacement across the floor, pelvis position, torso lean and the first stable step in the new direction. Save side and top views at the same scale.

After capture, `compare.py` produces the numerical movement report. The first series is the reference.

```bash
uv run compare/compare.py \
  --suite scenarios-anim-h/turn180-full-jog-W__fps60.json \
  --series unity=traces/unity-anim-9d292c3-unscaled/horizontal/unity \
  --series bevy=traces/handoff-w-s/bevy \
  --fps 60 --no-sim --out traces/handoff-w-s/report
```

Use a capture with animation for frame-by-frame visual review. During handoff preparation, we verified the format of the two Unity traces and ran `compare.py` with those traces as both series. This validated the fixture and analysis tool. To evaluate Bevy, capture it after installing the required builds and staging the local data.

## Diagnose discrepancies

- The SDK uses metres, Y up, X east and Z north. Yaw is in degrees. Zero faces +Z, positive yaw turns toward +X. Convert the coordinate basis, handedness and units for external engines. Check engine settings and the rendered pose separately.
- The JSONL header identifies the build, scenario, FPS, spawn and input method. Frame fields `t`, `dt`, `in`, `pos`, `vel`, `grounded`, `yaw_avatar` and `yaw_camera` describe the observation. Bevy adds `scene_tick` and requested velocity. Unity writes `physics_tick` where available. The `footer` reports frame count, drops and input mismatches.
- Some older Unity recordings in `traces/unity-anim-9d292c3` applied transition weights twice. Use `unity-anim-9d292c3-unscaled` for this example, or inspect `extra.anim_weights` and the capture code for the recorded build.
- The offline step and Bevy's `--dt fixed` cannot emulate wall-clock scene-worker timing and reply deadlines. Use fixed dt for numerical diagnosis. To investigate input delivery, dropped frames and visual acceptance, run with real dt, frame measurements and the browser in the foreground.
- A capture at one camera angle validates one scenario. After W→S, repeat S→W, A→D and D→A with the same camera orientation, followed by a sequence of rapid reversals. Keep both repeats and check whether input changed on a different scene tick or with the other foot planted.

## Further reading

- KATA `dbxf` **EPIC: locomotion — match the Unity Explorer movement feel**
- KATA `2eaj` **DOC: locomotion — runbook, repositories, client runs and analysis**
- KATA `dmax` **TASK: locomotion — iteration 1 scenarios and Unity–Bevy comparison**
- KATA `v6ac` **TASK: locomotion — frame-by-frame movement capture in Unity Explorer**
- KATA `vg9g` **TASK: locomotion — frame-by-frame movement capture in Bevy Web**
- KATA `6g8w` **RESEARCH: locomotion — offline harness, scratch-e model and jump**
- KATA `rs22` **TASK: locomotion — staged live-client smoke checks of the new model (S0–S5)**
