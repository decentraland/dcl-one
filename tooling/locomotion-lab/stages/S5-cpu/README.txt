S5 CPU: how to run. Results, decisions and method: Kata rs22 "TASK: locomotion — smoke-прогон новой модели в реальных
клиентах (S0–S5)", comment "S5 CPU". DO NOT RUN variants A or C (user, 2026-11-16): run B only.

Variants on one engine build, only the served portable differs: A :8011 old scene (219bc65f9), B :8010 the tree's scene
(serve-local-scene.sh), C :8012 empty portable (empty-scene/src). A and C are stored in baseline.json.
Files: run.mjs (runner), scenarios/cpu-circle-jump-20s.json (20 s octagon jog, turn every 0.6 s, jump tap every 1.5 s),
empty-scene/ (C's src), baseline.json (stored A/C reference).
Thresholds (run.mjs --tick-ratio / --p95-delta / --share-drop): tick B <= 1.5 x A; frame p95 B - A <= 0.5 ms; reply share
B >= A - 0.05. Medians over repeats. --rounds 2 when the repeat-to-repeat p95 spread exceeds 0.5 ms.
All commands from tooling/locomotion-lab.

Run B (headed, ~3 min; keep the Chrome window in front, do not touch it)
1. Servers: vite :5173 and :8010 (B):
     curl -s -o /dev/null -w "%{http_code}\n" http://localhost:5173/ ; bash bevy-drive/serve-local-scene.sh status
2. Offline guard first (15 s):
     harness/node_modules/.bin/tsx harness/candidates/scratch-tools/cpu-bench.ts --baseline stages/_pred/cpu-baseline.json --json stages/_pred/cpu.json
3. Run (vsync off; B against baseline.json):
     node stages/S5-cpu/run.mjs                        # = --variants B --fps 60 --repeats 2
     node stages/S5-cpu/run.mjs --fps 60,1000          # optional: also uncapped
   --engine-sha <sha> when the engine changed (the report WARNs that the baseline's engine differs).
   Exit 0 = S5 PASS, 1 = a FAIL, 2 = a server is down. Output: traces/stages/S5-cpu-<time>/ (report.txt, report.json,
   per run .jsonl, .cpuprofile (Chrome DevTools > Performance), raw-*.json, preflight-*.json); stages/S5-cpu/last-run.json
   (+ last-pass.json).
   Dry run without a client: node stages/S5-cpu/run.mjs --analyze <run dir> --variants B --out <scratch dir>
   Headless (--headless) proves the runner only; not evidence.

Re-baseline (deliberate only, with the user's consent: engine change or new machine; ~15 min)
     PORT=8011 SCENE_DIR=$PWD/local-scene-a SCENE_REV=219bc65f9 bash bevy-drive/serve-local-scene.sh start
     PORT=8012 SCENE_DIR=$PWD/local-scene-c SCENE_SRC=$PWD/stages/S5-cpu/empty-scene/src bash bevy-drive/serve-local-scene.sh start
     node stages/S5-cpu/run.mjs --variants A,B,C --fps 60,1000 --repeats 3 --write-baseline
   (--write-baseline stores A@* and C@* as baseline.json, headed runs only; from an existing dir:
    node stages/S5-cpu/run.mjs --analyze <dir> --out <scratch dir> --write-baseline). Then post the new table to rs22.
   Stop the extra servers after:
     PORT=8011 SCENE_DIR=$PWD/local-scene-a bash bevy-drive/serve-local-scene.sh stop
     PORT=8012 SCENE_DIR=$PWD/local-scene-c bash bevy-drive/serve-local-scene.sh stop
