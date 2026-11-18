# Offline movement harness

Replays the real movement-scene code on frame profiles of recorded traces, validates against Bevy and scores against Unity (0 = Unity).
Findings, method and scores: Kata 6g8w "RESEARCH: locomotion — офлайн-харнесс, новая модель scratch-e и прыжок".

## Setup

```sh
cd tooling/locomotion-lab/harness && pnpm install   # tsx, esbuild, @dcl/ecs-math
```

Run everything below from `tooling/locomotion-lab` (`harness/node_modules/.bin/tsx` works as well as `pnpm dlx tsx`).

## Commands

```sh
pnpm dlx tsx harness/extract.ts      # traces -> harness/profiles/{bevy,unity,bevy-jump,unity-jump}; sources in SOURCES at the top
pnpm dlx tsx harness/run.ts          # horizontal: validation (harness/baseline-scene) + scores of the in-tree scene
pnpm dlx tsx harness/run.ts --scene harness/candidates/scratch-e --modes bevy,ideal --no-validate
pnpm dlx tsx harness/run.ts --no-validate --params harness/params/grid-best-constants.json
pnpm dlx tsx harness/run.ts --dump walk-D-tap0.1__fps60__r1         # per-frame harness vs trace
pnpm dlx tsx harness/jump.ts [--rows] [--scenes a,b] [--modes udt,bevy] [--json f]   # jump suite
```

`run.ts` options (full list in its header): `--scene <src dir>` (edit a copy, never the tree), `--validate <dir>`, `--params <json>` (`{"constants": {...}, "settings": {...}}`), `--fps 30,60,144`, `--scenario <text>`, `--modes trace|bevy|ideal|scene50|unity50`, `--input-lag 0|1` (unity50: Bevy or Unity input order), `--no-validate`, `--no-score`, `--json <file>`.
`jump.ts` options: `--scenes`, `--modes udt|bevy`, `--scenario`, `--validate <dir>` (default `jump/head-src`), `--no-validate`, `--rows`, `--json`.
`dj.ts` (double jump) belongs to the double-jump work; see its header.

## Helpers

```sh
node bevy-drive/jump-table.mjs traces/unity-jump/unity    # trace checks + per-jump lines
node harness/jump/compare.mjs                             # Unity vs Bevy per-scenario jump table
node harness/jump/timing.mjs                              # landing-relative scenario timing check
node bevy-drive/gen-jump-scenarios.mjs                    # regenerate scenarios-jump/
pnpm dlx tsx harness/jump/noise.ts                        # Unity r1 vs r2, flags, glide frames
pnpm dlx tsx harness/jump/cdump.ts <scene> <scenario> udt|bevy [from,to] [rep]   # per-frame dump
pnpm dlx tsx harness/jump/vcheck.ts harness/jump/head-src                       # validation detail
pnpm dlx tsx harness/candidates/scratch-tools/tab.ts                            # table from JSON dumps
pnpm dlx tsx harness/candidates/scratch-tools/jumptest.ts <scene dirs...>       # synthetic jumps
pnpm dlx tsx harness/candidates/scratch-tools/sanity.ts <scene dir>             # diagonal, camera yaw, impulses, strafe flip
pnpm dlx tsx harness/candidates/scratch-tools/jitter.ts <scene dir>             # acceleration dips
pnpm dlx tsx harness/candidates/scratch-tools/cpu.ts <scene dirs...>            # per-tick cost
harness/tuning/sweep.sh                                                          # constants sweep with nerr summary
```

## Layout

- `lib/scene.ts` esbuild bundle + ECS stand-in; `lib/engines.ts` drivers (bevy/ideal, scene50, unity50); `lib/metrics.ts`, `lib/jump.ts` metrics and score; `lib/profile.ts` profile format.
- `baseline-scene/` = `git show 219bc65f9:` of movement-scene/src (the scene the horizontal Bevy traces ran); `jump/head-src/` the scene the Bevy jump traces ran.
- `candidates/` scene copies (`baseline`, `X`, `Y`, `F`–`H`, `scratch-a`…`scratch-h`), `candidates/scratch-tools/` score dumps and tools; `tuning/` param files and outputs; `jump/` jump tools and outputs.
- Smoke check of a candidate: record the Bevy suite, point `extract.ts` SOURCES at the new traces, rerun validation; < 1 % and an unchanged answer share mean the predictions hold.
- Scene build check: in a copy, `pnpm install --no-lockfile --config.node-linker=hoisted && pnpm run build`.
