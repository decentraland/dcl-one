# Measuring animation and avatar facing

This chapter draws on the second Claude chat, `a5ba7ea3-ea20-48d5-a25f-3d2046f10f9e` **Web SLEEP and Animations**. It covers the reference recorder, clip and phase comparisons, avatar facing measurements and foot sliding. The Web SLEEP investigation is relevant where SDK reply order and actual frame intervals affect what the player sees.

## What we learned from Unity → Bevy

1. **Separated movement from playback.** The scene computes movement, chooses an animation state and publishes a request. The engine plays it. Capsule speed, clip phase and avatar facing are three independent measurements. Covering the same distance in a second says little about whether the feet or turn looked the same.
2. **Recorded what Unity Animator actually played.** An early recorder multiplied the reported weights by crossfade progress a second time. This distorted the capture. The reference standalone build writes Unity's reported weights directly and sets `extra.anim_weights = "animator"` in the header. Use those captures to compare weights. The unaffected fields in older traces are still useful.
3. **Compared at three scales.** The 18 horizontal scenarios cover straight and diagonal movement, Walk/Jog/Run, gait changes and 90° and 180° turns. Seven freestyle segments help pinpoint where a discrepancy starts. A full run of about 77 s reveals accumulated error that a restart between segments can hide. In the 27 November historical suite, each client recorded 52 valid runs at a target of 60 fps. All 102 steady-state gait blend values and all 60 cadence measurements matched initially. The `t90` threshold passed for 146 of 216 transitions. Steady gait timing matched while transitions still differed.
4. **Investigated visible differences separately.** Older Bevy builds inserted `Jog_Stop`, which Unity did not play in these captures. Unity blends Idle/Walk/Jog/Run weights on a shared normalised phase. Bevy's switch to a new dominant clip starting at phase zero visibly interrupted the stride. The stock animation branch preserved phase and shortened crossfades between moving gaits to 0.1 s. Start and stop transitions through Idle stayed at 0.2 s. In one offline replay, Jog reached full weight 0.52 s after starting before the change, 0.42 s after it, and 0.38–0.40 s in Unity. These are historical A/B figures.
5. **Measured the cost of eliminating foot sliding with playback rate alone.** The estimated planted-foot speeds from the clips were 1.39 m/s for Walk, 3.74 m/s for Jog and 6.95 m/s for Run. At a Jog capsule speed of 8 m/s, speed compensation would raise clip playback to about 2.14× its normal rate. It looked worse in the comparison. A new reversal needs coordinated foot placement, pose and capsule braking. A known slowdown bug occurs when speed is already in the Walk range while the blend still contains Jog or Run. A rate taken from the wrong gait can speed up the clip by 5–6× for several frames. Check entry and exit timing, including interrupted turns.
6. **Distinguished a hard turn from facing jitter.** We recorded actual velocity direction, camera yaw and avatar yaw. In one older Bevy freestyle run, the median avatar-versus-velocity heading error was 12°, p95 was 59°, and the single-frame peak was about 4,949°/s. These figures describe that capture. Review jumps after a delayed frame across several frames. A separate diagnostic showed that a late SDK reply followed by a resend with stale yaw could alternate between two values despite steady input. Before changing the clip or turn rate, identify which scene reply reached the engine and which yaw the next request carried.

### Related stock-locomotion changes

- PR #1254 feat(explorer): locomotion movement parity by per-frame movement model in the movement scene — merged — https://github.com/decentraland/dcl-one/pull/1254
- PR #1937 feat(explorer): jump, fall, landing, glide and emote animation states in the movement scene — merged — https://github.com/decentraland/dcl-one/pull/1937
- PR #2698 feat(explorer): a blend of animations as one transition layer in the bevy fork — open as of 8 December 2026 — https://github.com/decentraland/dcl-one/pull/2698

The last PR develops a shared transition layer and a common phase. Integration of scene weights is still separate. The historical captures and the current experiment can use different versions of the movement scene. Record the engine version, scene build and clips actually played.

## What to measure

Use a common JSONL format across both clients. The header records the version, scene, start and input settings. Each frame stores index, time, actual `dt`, input, position, velocity, `yaw_avatar`, `yaw_camera` and `extra.anim = [{clip, w, t, speed}]`. Here `t` is normalised clip phase, `w` is weight and `speed` is signed playback rate. In Bevy, sample `AnimationPlayer` after the animation step. Store the SDK scene request separately in `extra.anim_state` to identify drops and delivery delays. The Bevy recorder is at `rendering/bevy-explorer/source/crates/user_input/src/movement_trace.rs`.

| Measurement | What to compare |
|---|---|
| Capsule | Distance travelled, entry speed, minimum speed, when velocity reverses and path length before and after the plant. |
| Facing | Velocity heading from `atan2(vx, vz)` in degrees in a shared basis, camera yaw, avatar yaw and wrapped angle difference. The historical analysis excluded velocity headings below 0.5 m/s. It measured time to settle below 10° of error for 0.2 s and reported p50 and p95. |
| Animation | All clip weights, dominant clip, time from the input edge to 90% of the gait blend change, cadence in cycles/s, phase resets and backward phase movement. The historical weighted gait index uses Idle 0/Walk 1/Jog 2/Run 3. It includes locomotion clips only and leaves the field empty when none are playing. |
| Pose and contact | Positions of pelvis, toes and heels, the planted foot, foot sliding speed along the floor, lean, height and exit phase. Compare both rigs in metres at the same phase. Use the three views in `pivot-viewer/spatial-review.mjs`: side, along the path and top. |

Historical gait parity tolerances were 50 ms for `t90`, ±5% for cadence and `|Δb| ≤ 0.15` at steady state. Use these as diagnostic reference values for the new reversal. Also measure contact and sliding, and have a player judge responsiveness. Check the spread across reference repeats separately.

### Tools and source traces

Paths below are relative to the `.agent-work/locomotion` capture archive. Transfer that archive separately from the source tree.

| File or directory | Purpose |
|---|---|
| `scenarios-anim-h/` and `scenarios-anim-flat/{seg10,full}/` | Keyboard and camera events for the horizontal suite and freestyle runs. Start with `turn180-full-jog-W__fps60.json`. |
| `night-anim1/runs/2026-11-27T01-33/{unity,bevy}/` | Historical pairs of 18+7+1 scenarios, two repeats, organised by scenario and repeat. The run also contains `summary.md`, `analysis.md` and `analysis.json`. |
| `traces/unity-anim-9d292c3-unscaled/` | Separate reference set with corrected Unity weights. Check `anim_weights` in the specific file before comparing. |
| `anim-metrics/anim.mjs`, `night-anim1/analyze.mjs`, `night-anim1/gate.mjs` | Metrics, pairwise comparison and quality checks. Confirm the scenes, build ID, input, actual dt and field coverage before applying tolerances. |
| `bevy-drive/session.mjs` and `driver-ext.mjs` | Chrome, trusted input and engine console. `bevy-drive/README.md` explains startup and individual checks. |
| `animator-parity/replay/animchain.ts` and `animator/replay/emotecheck.ts` | Offline replays for the animation state machine and emote behaviour. Use them to isolate transitions, then verify the result against the rendered pose. |
| `fnjv/tools/` and `hs68/` | Evidence on how phase, crossfade and playback rate affect gait. `fnjv/tools/visual.py` compares the weights as played. |
| `night-1128/pr1937-live-table.md` and `night-1128/runs/` | Separate checks of jumping, landing and turning on the stock animation branch. For jerk, inspect both the single-frame peak and the 50 ms window. |

Run these offline checks against existing recordings from the root of the capture archive.

```powershell
node --test anim-metrics/anim.test.mjs
node anim-metrics/anim.mjs --ref night-anim1/runs/2026-11-27T01-33/unity/h/unity --cmp night-anim1/runs/2026-11-27T01-33/bevy/h
node night-anim1/analyze.mjs night-anim1/runs/2026-11-27T01-33
```

With the original layout, 11/11 tests passed and the analysis reproduced 146/216, 102/102 and 60/60. `night-anim1/analyze.mjs` contains an absolute path to `anim-metrics/anim.mjs`. Update it in your local copy or resolve the module relative to the analyser. For new captures, use isolated builds and consult the historical procedure in `night-anim1/run-night.sh`. That script depends on two specific builds, the original machine and its window state. Adapt it before running from a fresh checkout.

PR #10652 feat: locomotion recorder for frame-by-frame movement traces — open — https://github.com/decentraland/unity-explorer/pull/10652

## Next steps for DCL Jog

Use the same Jog approach without Shift and with a fixed camera for W→S, S→W, A→D and D→A. Start by comparing reaction time and capsule path with stock DCL, then compare foot placement and pose with GASP and DCL IK. When editing a clip, preserve its entry phase and compatible speed profile. In an isolated A/B test, determine whether the clip was unsuitable, the transition ran too fast, or the SDK/engine played it later than requested. For each edit, record identical input, actual `dt`, trajectory and contact frames. Then test repeated reversals and do a short manual run. Treat the historical bugs, extremes and Unity thresholds as reference material when evaluating the new matcher.

- KATA `vhzs` **TASK: locomotion — #1937: preserve stride phase across Walk/Jog/Run clip switches**
- KATA `fnjv` **TASK: locomotion — #1937: running animation lags behind distance travelled on a start from rest**
- KATA `97bt` **P2: movement scene — the locomotion clip plays several times fast while slowing into a walk (raised from the keys' gait while the blend is still on jog/run)**
