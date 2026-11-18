Staged real-client smoke for c9b868f6c "feat(explorer): fixed-step movement model, new speed and jump defaults"
(branch feat/locomotion-improvements). Bevy web only. Run stage by stage, stop at the first stage that fails.
All commands from tooling/locomotion-lab. Nothing here opens a browser except stage.mjs's own Chrome.

Stages (expect.json from the harness prediction; regenerate with "Prediction step" below):
  S0-smoke              1 run   jog stop @60: local scene loaded, engine = this commit, mismatch 0, peak 8.0, stop <= 1 frame + 0.02 s
  S1-horizontal-60      3 runs  jog stop, run reverse, walk tap @60, 1 repeat
  S2-horizontal-30-144  6 runs  same @30 and @144
  S3-jumps-60           9 runs  stand tap/hold, jog tap/hold, run hold, land with no keys (release before landing,
                                release mid-air), jog-stop jump (straight up), hop chain x3
  S3-dj-60              9 runs  double jump: air jump at 3 phases, lost third press, held third press (glide), walk
                                impulse, no-keys stop, held through landing, jump-stand-buffer (any Unity outcome);
                                outcome class is a hard check; see its README.txt (2026-11-17, scene with double jump)
  S4-geometry           proposal only (README.txt): parcel 77,-5 has a ramp, 4.7 m ledge, 1 m step platforms, moving
                                platforms; no stairs anywhere found
  S5-cpu                real-client cost: B only vs stored A/C (stages/S5-cpu/baseline.json), README.txt;
                                node stages/S5-cpu/run.mjs (= --variants B --fps 60 --repeats 2, ~3 min); offline guard in §3
Each live stage is about 1.5-3 min (Chrome boot ~1 min + ~8 s per run).

------------------------------------------------------------------------------------------------------------------
0. ONE-TIME: build the engine of this commit (the Rust changed; SKIP_ENGINE=1 would serve the 13:54 build)
------------------------------------------------------------------------------------------------------------------
  bash bevy-drive/build-wasm.sh > logs/wasm-build-c9b868f6c.log 2>&1      # engine + scene-runtime wasm, no dev server
Done for c9b868f6c on 2026-11-16: engine 13m03s (cargo 10m12s + wasm-opt), scene-runtime wasm 4m35s, 18 min in all
while other jobs loaded the CPU (earlier engine-only builds: 4-6 min). Both wasms are rebuilt because both link
crates/common and system_bridge, which this commit changed. The built wasm embeds c9b868f6c0b3 (checked); vite
served it (page 200, wasm 120,849,675 bytes). See bevy-drive/last-wasm-build.json. It skips ts-bindings (tracked output; system_api_types did not change) and npm install
(rewrites bridge-scene/package*.json). Equivalent wasm-dev invocation, if you prefer one command that also
starts the server: SKIP_INSTALL=1 bash bevy-drive/wasm-dev-noopen.sh (rebuilds ts-bindings too).
Never .agent-work/wasm-dev.sh itself: it ends in "npm run dev -- --open".

------------------------------------------------------------------------------------------------------------------
1. SERVERS (two background processes)
------------------------------------------------------------------------------------------------------------------
  SKIP_ENGINE=1 SKIP_INSTALL=1 bash bevy-drive/wasm-dev-noopen.sh > logs/dev-server-stages.log 2>&1 &   # vite :5173, no --open
  bash bevy-drive/serve-local-scene.sh start      # movement scene on :8010, prints VERIFY OK + portables param
Local scene URL value: portables=http%3A%2F%2Flocalhost%3A8010 (replaces basiccontroller.dcl.eth). Full URL (in each
expect.json): http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=-105,-141&portables=http%3A%2F%2Flocalhost%3A8010
How the local scene is confirmed:
  - serve-local-scene.sh verify: /about (scenesUrn is empty for sdk-commands preview, so the engine takes the
    active entity on pointer 0,0: urn ...b64-...?=&baseUrl=http://localhost:8010/content/contents/), the entity
    resolves, its bin/game.js equals the copy's fresh build (sha256 in local-scene/served.json), CORS allows *.
  - stage.mjs PREFLIGHT (live): /live_scenes must list the served hash (local-scene/served.json, b64-...) as
    "Basic Controller [b64-..., portable]", not broken, and no other "Basic Controller" (the deployed
    basiccontroller.dcl.eth shows as "Basic Controller [bafkreidalqe2..., portable]"); served.json url must equal
    expect.portable; /performance_state version must contain c9b868f6c. Saved to <out>/preflight.json (with the
    engine's "added startup scene from ...baseUrl=http://localhost:8010/..." lines as evidence). No run happens if
    either fails. Check preflight alone (headless, no runs, no last-run.json, exit 0/1):
      node bevy-drive/stage.mjs stages/S0-smoke --headless --preflight-only --out traces/stages/preflight-check
  - Why not /list_portables (fixed 2026-11-16): it hides startup portables (parent_scene None, see
    restricted_actions list_portables), so every ?portables= scene, local or deployed, reads "no portables running";
    the first S0 attempt (traces/stages/S0-smoke-2026-11-16T15-07-52) failed on that alone. The URL and the scene
    were fine: headless, the engine logged "added startup scene from ...b64-...?=&baseUrl=http://localhost:8010/
    content/contents/" and "started scene ... storage root ...8010", and /live_scenes listed it. Verified both ways
    headless: local URL -> PREFLIGHT PASS; URL without portables -> FAIL (bafk Basic Controller). A diagnostic
    headless S0 run (traces/stages/diag-headless-S0, not evidence: no vsync) stopped with stopT 0, the new scene.
    /movement_state does not tell scenes apart (same 8.0/10/1.5 settings either way).
  - Behaviour: old deployed scene stops in 0.17-0.29 s; the new one within one frame (S0 stopT check).
    Peak speed alone does not tell scenes apart (the engine now sends 8.0 to either scene).

------------------------------------------------------------------------------------------------------------------
2. STAGES (headed Chrome with vsync, as the clean reference traces; keep its window in front, do not touch it)
------------------------------------------------------------------------------------------------------------------
  node bevy-drive/stage.mjs stages/S0-smoke              || stop here
  node bevy-drive/stage.mjs stages/S1-horizontal-60      || stop here
  node bevy-drive/stage.mjs stages/S2-horizontal-30-144  || stop here
  node bevy-drive/stage.mjs stages/S3-jumps-60           || stop here
  node bevy-drive/stage.mjs stages/S3-dj-60               || stop here
Exit 0 = STAGE PASS; 1 = a FAIL; 2 = a server is down. Output: traces/stages/<stage>-<time>/ (traces, preflight.json,
report.json) and stages/<stage>/last-run.json (+ last-pass.json). Lines are "PASS|FAIL [setup|model] ...":
[setup] = wrong build / wrong scene / input mismatch / fps below 75 % of target (re-run after fixing the setup);
[model] = the movement itself is off the prediction (each line shows the harness value and Unity's).
Horizontal stages (S0-S2, since 2026-11-16, see S0-investigation.txt): each metric is a range, the release-phase
sweep's envelope +- one frame (one run is one draw of where the release falls against the answer schedule), and
replay.* lines replay the scene on that run's own frame times, input and answer schedule: replay.maxDv <= 0.05 m/s
over every frame and each metric within its tol. A replay FAIL = the engine or scene is not the modelled one.
Options: --repeats 2, --fps 60, --headless, --no-vsync, --out <dir>, --engine-sha <sha>, --preflight-only.
Dry run (no client): node bevy-drive/stage.mjs <stage> --traces <dir>   (checks existing traces; never writes there)
  Proof against the old-scene traces (expected to FAIL), 2026-11-16:
    S0 vs traces/bevy-realdt-vsync-empty-2: model 0/8 (stopT 0.198 vs <= 0.053, stop 0.86 m, peak 8.18), engine sha FAIL
    S1: model 8/28, S2: 16/56 (peaks of the tap and some distances pass), S3 vs traces/bevy-jump-smoke: 61/87,
    jump-stand-buffer MISSING (new scenario; later _pending-glider, since 2026-11-17 in S3-dj-60).
After S3-dj-60: stop the servers.
  bash bevy-drive/serve-local-scene.sh stop                         # taskkill //T //F of the preview tree + :8010
  for p in $(netstat -ano | awk '$2 ~ /:5173$/ && $4=="LISTENING"{print $5}' | sort -u); do taskkill //T //F //PID $p; done

S4 (geometry): see its README.txt; nothing to run yet. S5 (CPU, real client): node stages/S5-cpu/run.mjs runs B only
against the stored A/C reference (stages/S5-cpu/baseline.json); re-baseline only deliberately: stages/S5-cpu/README.txt.

Full suite (only before the final push): every stage with --repeats 2, then
  node bevy-drive/suite.mjs --url '<URL above>' --base any --spawn none --headed --vsync --fps 30,60,144 --repeats 2 --out traces/bevy-c9b868f6c-hz
  node bevy-drive/suite.mjs --url '<URL above>' --base any --spawn none --scenarios scenarios-jump --fps 60 --repeats 1 --out traces/bevy-c9b868f6c-jump
  node bevy-drive/analyze.mjs traces/bevy-c9b868f6c-hz ; node bevy-drive/jump-table.mjs traces/bevy-c9b868f6c-jump

------------------------------------------------------------------------------------------------------------------
3. PREDICTION STEP: does a code change need the stages (and which)?
------------------------------------------------------------------------------------------------------------------
After any change to movement-scene/src (or the harness-relevant constants), before launching a client:
(Unity references since 2026-11-17, Kata rs22 comment "Эталоны Unity на 20,40": harness/extract.ts writes profiles/unity
from traces/unity-2040/h/unity, profiles/unity-jump from traces/unity-jump + traces/unity-2040/jump pooled (4 repeats)
plus the '-on-unity' and 0.9 s hop3-tap runs of both dj sets; dj-stage.ts/dj.ts pool both dj sets via a comma list.
Re-run harness/extract.ts after changing them. Backup of the previous references and predictions: stages/_backup-pre-2040.)
  harness/node_modules/.bin/tsx harness/run.ts --modes bevy,ideal --no-validate --json stages/_pred/horizontal.json > stages/_pred/horizontal.txt
  harness/node_modules/.bin/tsx harness/candidates/scratch-tools/phase-sweep.ts --with-profiles --trace traces/stages/S0-smoke-2026-11-16T15-19-32/jog-W-hold2.0-release__fps60__r1.jsonl --json stages/_pred/horizontal-sweep.json > stages/_pred/horizontal-sweep.txt
  harness/node_modules/.bin/tsx harness/jump.ts --scenes ../../rendering/bevy-explorer/source/movement-scene/src --rows --json stages/_pred/jump.json > stages/_pred/jump.txt
  harness/node_modules/.bin/tsx harness/candidates/scratch-tools/buffer-pred.ts ../../rendering/bevy-explorer/source/movement-scene/src stages/_pred/jump-stand-buffer.json > stages/_pred/buffer.json
  harness/node_modules/.bin/tsx harness/candidates/scratch-tools/jump-sweep.ts --scenes ../../rendering/bevy-explorer/source/movement-scene/src --traces traces/stages/S3-jumps-60-2026-11-16T18-36-59 --with-profiles --json stages/_pred/jump-sweep.json > stages/_pred/jump-sweep.txt
                                             # S3 ranges and replay (press-phase sweep on a live g run's schedules)
  harness/node_modules/.bin/tsx harness/candidates/scratch-tools/dj-stage.ts sweep --scene ../../rendering/bevy-explorer/source/movement-scene/src --scenarios double-jump/scenarios-dj --ids $(node stages/gen-expect.mjs --dj-ids) --traces traces/stages/S3-jumps-60-2026-11-16T20-15-25 --unity traces/unity-dj/unity,traces/unity-2040/dj/unity --unity-spread double-jump/real/phase-sweep.json --quantize ceil --json stages/_pred/dj-sweep.json > stages/_pred/dj-sweep.txt
                                             # S3-dj-60 outcome classes and air-jump ranges (~15 s)
  harness/node_modules/.bin/tsx harness/candidates/scratch-tools/cpu-bench.ts --baseline stages/_pred/cpu-baseline.json --json stages/_pred/cpu.json
                                             # cost guard, about 15 s; exit 1 = CPU FAIL (see "Cost guard" below)
  node stages/gen-expect.mjs --diff          # exit 3 = some stage must run; prints RUN/skip per stage and the moved metrics,
                                             # then the cost guard (PASS/FAIL per scenario and metric) and S5-cpu RUN/skip
  node stages/gen-expect.mjs                 # then rewrite expect.json from the new prediction
(each harness call takes about 1 s; the jump call also re-validates the harness against the recorded Bevy jump traces.)
Cost guard (offline: harness, Node V8, the scene answers every frame; the stand-in ECS is in both numbers):
  - Two scenarios: horizontal (profiles/bevy) and jump (profiles/bevy-jump). Per scene: us/tick = wall time inside
    the tick, median of 7 rounds of >= 50k ticks, baseline and candidate interleaved in one process (the first
    estimate, 5.3 -> 5.4 us, also counted each run's bundle instantiation); casts/tick = continuous raycasts the
    scene keeps registered, counted by the harness stub (total; active = maxDistance > 0; RS_AVATAR shape casts).
  - Baseline: stages/_pred/cpu-baseline.json = harness/baseline-scene (= the src of 219bc65f9, the deployed
    basiccontroller.dcl.eth code), re-measured in every guard run; the stored numbers only flag machine drift (WARN).
    Re-anchor: cpu-bench.ts --write-baseline stages/_pred/cpu-baseline.json --baseline-src <dir>.
  - FAIL when, in either scenario, candidate us/tick > 1.5 x baseline, or active casts/tick > 1.5 x baseline.
  - gen-expect --diff asks for S5-cpu (stages/S5-cpu/README.txt) when the guard FAILs, casts/tick changed, an
    us/tick ratio rose > 0.1 since the last headed S5 run, cpu.json is older than the src, or S5 never ran headed.
  - Noise: the ratio moves about +-0.05 between runs. 2026-11-16, c9b868f6c tree vs 219bc65f9: horizontal
    x1.06-1.18, jump x1.03-1.17; 15 casts/tick (14 active, 12 shape casts) in both.
Rule, X = 10 %:
  - A stage runs fully when any of its predicted metrics differs from that stage's last real-client run
    (last-run.json) by more than 10 % of the measured value, or by more than the metric floor (0.05 m, 0.02 s,
    0.1 m/s), or when a count changes (airSegments, airbornePresses), or (S3-dj-60) when a recorded outcome class is
    no longer allowed. Horizontal metrics -> S1+S2, jump -> S3, double jump -> S3-dj-60.
  - Why 10 %: the harness reproduces the recorded Bevy traces to 0.25 % (horizontal) and 0.1 mm / 0.1 ms (jump);
    Unity's own repeat-to-repeat noise scores 3.9 (about 4 % mean); the floors are one frame of quantisation.
    A change that the model would actually feel (old -> new stop: 0.85 -> 0.25 m) is many times larger.
  - Regardless of the rule: S0 always runs for any change that reaches the client; an engine change in
    user_input / avatar movement / physics / scene dispatch runs S0-S3 (the harness does not model the engine);
    a first run of a stage (no last-run.json) runs it.
  - Never skip the full suite before the final push.

Files: bevy-drive/build-wasm.sh, bevy-drive/serve-local-scene.sh (local-scene/ = its copy, logs, served.json),
bevy-drive/stage.mjs, bevy-drive/probe-portable.mjs (headless: /live_scenes, /list_portables, engine scene log), stages/gen-expect.mjs, stages/_pred/ (predictions + jump-stand-buffer.json),
harness/candidates/scratch-tools/{buffer-pred,cpu-bench,dj-stage,dj-synth-traces}.ts. suite.mjs gained one line: args.base for importers.
Finding from the buffer prediction: with the glider enabled, a jump press 0.1-0.25 s before landing opens the glider
(landing 0.1-0.6 s later) instead of buffering; only the last ~0.04 s above the ground (< 0.2 m, GLIDE_MIN_GROUND_DISTANCE)
buffers. jump-stand-buffer therefore presses ~0.02 s before landing (t 1.04 s). Live on the height-tracking scene a
re-press ~0.09 s before touchdown glided, so the scenario moved to stages/_pending-glider (glider task). Since the
double jump (2026-11-17) a second press is an air jump, so it is in S3-dj-60 (its README.txt); buffer.json is
informational only.

RULE (user, 2026-11-16): never run the old (219bc65f9) or empty movement scene in a real client again, in any stage,
check or probe. Compare the current scene with stored values only (S5-cpu/baseline.json, recorded old-scene traces).
Offline harness comparisons are fine.
