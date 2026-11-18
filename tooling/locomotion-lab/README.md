# locomotion-lab

Measurement tools from the locomotion parity work on the Explorer movement scene
(`rendering/bevy-explorer/source/movement-scene`): scenario suites, drivers that record per-frame
movement traces in the web Explorer and in the reference client, an offline harness that replays the
real movement-scene code, and scripts that compare and score traces.

This is an archive. The tools are kept as they were used, not maintained or covered by CI. Recorded
traces, outputs and built packages are not included. Tools write them under this directory
(`traces/`, `out/`, `logs/`, `sim/`, `reg/`, `pkg-*`), and `.gitignore` keeps them out of git.
`.gitattributes` keeps every file's bytes (some are CRLF, most LF).

## Requirements

- Run every command from `tooling/locomotion-lab` unless a script header says otherwise. Shell scripts
  find the repository root with `git rev-parse --show-toplevel`; JS/TS tools resolve it from
  `import.meta.url`.
- Node.js and pnpm. TypeScript tools run with `tsx` from the harness:
  `cd harness && pnpm install`, then `harness/node_modules/.bin/tsx <tool>.ts` or `pnpm dlx tsx <tool>.ts`.
- Python tools run with uv: `uv run <script>.py` (`compare/` declares its dependencies inline).
- Bash (Git Bash on Windows).
- Reference-client tools need Unity Explorer (`github.com/decentraland/unity-explorer`) with the
  locomotion recorder, running with its MCP endpoint on `127.0.0.1:8123` (`mcp.sh`). Set
  `UNITY_EXPLORER_DIR` to that checkout for the tools that read its sources or assets
  (`anim-converter/run.sh`, `freeplay/unity/check`). `freeplay/tools/fetch-ref-src.sh` fetches the
  recorder sources at a pinned revision with `gh`.
- Web Explorer tools drive a local dev build (`http://localhost:5173`) and serve the movement scene
  as a local portable (`bevy-drive/serve-local-scene.sh`, `:8010`).

## Formats and drivers

- `trace-format.md`: the per-frame movement trace (JSONL) both clients write.
- `bevy-recorder.md`, `bevy-automation.md`: recording and driving the web Explorer.
- `unity-recorder.md`: recording in the reference client.
- `test-scene.md`, `test-scene/tools/parse_unity_scene.py`: the shared test course.
- `mcp.sh`: one MCP call to the reference client (`mcp.sh <port> <method> [params-json]`).

## Tools by group

- `bevy-drive/`: web Explorer drivers: build the wasm, serve the scene, run suites and stages, long-lived session, probes, trace analysis (own `README.md`).
- `stages/`: staged regression suites S0-S5 with scenarios, `expect.json` and the CPU baseline; `gen-expect.mjs` predicts expectations (`README.txt`).
- `harness/`: offline harness that replays the real movement-scene source on recorded frame profiles; jump, double-jump and tuning checks (`README.md`). Scene snapshots are not kept; recreate one with `git archive <rev> rendering/bevy-explorer/source/movement-scene/src` (the default `harness/baseline-scene` is revision 219bc65f9).
- `scenarios`, `scenarios-fps`, `scenarios-kbd`, `scenarios-jump`: scripted key scenarios for flat ground, frame rates, keyboard and jumps.
- `scenarios-geo/`: geometry suites (ledge, slopes, stairs, wall, hard landing) with generators, spawns, run scripts and analysis.
- `scenarios-free/`: free-play segments cut into replayable cases, 3D offline replay (`sim3d/`), comparison tools (`README.md`).
- `freeplay/`: free-play recording, conversion to replayable scenarios, divergence finder, reference-client camera-track patch and replay.
- `compare/`: seeded scenario generator and the Python trace comparison report (`README.md`).
- `double-jump/`, `glider/`: double-jump and glider suites, a rules model of the reference jump, glide timing tools.
- `flat-2040/`: flat-reference suites on the open track and their analysis.
- `ledge-wall/`, `stairs-slopes/`, `live-check/`, `live-check2/`, `stun-coyote/`, `ft2f/`: geometry replays against 2D lane worlds, scoring against reference traces, regression runners.
- `01d4/`, `g4x/`, `gh111/`: scene push (impulse/force) and landing-cooldown checks with regression tables.
- `glide-facing/`, `parity-fixes/tools/`, `parity-audit/`: facing and yaw models, parity scans and diagnostics.
- `anim-converter/`, `anim-metrics/`, `anim-t7-t8/`, `animation/`: animation clip conversion and validation, animation metrics from traces, animator dumps and blend simulations.
- `night/`: blind feel sessions, latency (press to first motion), re-dispatch and replay diagnostics.
- `s3-replay-diag/`: stage S3 replay fitting and frame diffs.
- `pr/cpu/`: live CPU cost run and its summary.
- `research/`: Python movement model simulations (fixed vs real frame time).
- `spike-3e/`: sandboxed movement-cell spike: toolchain, engines (QuickJS, AssemblyScript, wasmtime), benchmarks and a phone field kit (`README.md`).
- `movement-scene/source/`: glider and avatar animation GLB processing.
- `xhe3-tools/`: text edit helpers for trace and API docs.

## Running

Each script's header comment gives its arguments. Common entry points:

```sh
cd tooling/locomotion-lab
(cd harness && pnpm install)
pnpm dlx tsx harness/run.ts --no-validate         # offline replay of the in-tree movement scene (options in the header)
node bevy-drive/stage.mjs stages/S1-horizontal-60  # a stage against its expect.json (needs the web build)
bash scenarios-geo/run-unity.sh ledge              # record a geometry suite in the reference client
node ledge-wall/score.mjs <bevy trace root> <tag>  # score Bevy traces against reference traces
(cd compare && uv run gen_scenarios.py --tier all) # regenerate the seeded comparison suites
(cd compare && uv run compare.py --help)
```

`bevy-drive/wasm-dev-noopen.sh` calls `npm install` and `npm run dev` in `react-web`; the pnpm
equivalents are `pnpm install` and `pnpm run dev`. `bevy-drive/serve-local-scene.sh` asks for `npm ci`
in a scene copy; with pnpm, use `pnpm install --frozen-lockfile` where a pnpm lockfile exists.
