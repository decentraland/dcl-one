// End-to-end for one creator file: JS reference (esbuild + glue) -> TS->AS conversion -> asc -> fuel injection ->
// differential check (AS vs JS on the same scenario) -> per-step cost.
//   node tools/pipeline.mjs creator/<file>.ts
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import * as esbuild from 'esbuild'
import { convert } from './to-as.mjs'
import { runScenario, compareTraces } from '../host/scenario.mjs'

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const creator = path.resolve(process.argv[2])
const name = path.basename(creator, '.ts')
const out = path.join(root, 'out', name)
fs.mkdirSync(out, { recursive: true })
const ms = (t) => `${(performance.now() - t).toFixed(0)} ms`

// 1. JS reference
let t = performance.now()
await esbuild.build({
  entryPoints: [path.join(root, 'glue/cell-glue.ts')], bundle: true, format: 'iife', target: 'es2020', minify: true,
  outfile: path.join(out, 'cell.js'), alias: { '@creator': creator, '@dcl/sdk/math': '@dcl/ecs-math', '@dcl/sdk/movement': path.join(root, 'sdk/movement.ts') },
  nodePaths: [path.join(root, 'node_modules')], logLevel: 'error',
})
const jsSrc = fs.readFileSync(path.join(out, 'cell.js'), 'utf8')
new Function(jsSrc)()
const jsCell = globalThis.__cell
const N = 3000
const ref = runScenario(jsCell, N).trace
console.log(`[js] bundle ${jsSrc.length} B in ${ms(t)}`)

// 2. TS -> AS
t = performance.now()
const { files, diags } = convert({ entry: creator, tsconfig: path.join(root, 'creator/tsconfig.json') })
const errors = diags.filter((d) => d.kind === 'error')
const rewrites = {}
for (const d of diags.filter((d) => d.kind === 'rewrite')) rewrites[d.rule] = (rewrites[d.rule] || 0) + 1
console.log(`[to-as] ${ms(t)}; rewrites ${JSON.stringify(rewrites)}; errors ${errors.length}`)
for (const e of errors) console.log(`  ${e.file}:${e.line}:${e.col} [${e.rule}] ${e.message}`)
const rel = (p) => path.relative(out, path.join(root, p)).replace(/\\/g, '/')
for (const fl of files) {
  const fn = path.basename(fl.path) === path.basename(creator) ? 'controller.ts' : path.basename(fl.path)
  fs.writeFileSync(path.join(out, fn), fl.text.replaceAll('__AS_MATH__', rel('as-sdk/math')).replaceAll('__AS_MOVEMENT__', rel('as-sdk/movement')))
}
fs.writeFileSync(path.join(out, 'glue.ts'), fs.readFileSync(path.join(root, 'glue/as-glue.ts'), 'utf8').replaceAll('__AS_MATH__', rel('as-sdk/math')).replaceAll('__AS_MOVEMENT__', rel('as-sdk/movement')))
if (errors.length) process.exit(1)

// 3. asc
t = performance.now()
try {
  execFileSync(process.execPath, [path.join(root, 'node_modules/assemblyscript/bin/asc.js'), 'glue.ts', '-O3', '--noAssert', '--runtime', 'incremental', '--use', 'abort=glue/cellAbort', '--outFile', 'cell.as.wasm'], { cwd: out, stdio: ['ignore', 'pipe', 'pipe'] })
} catch (e) {
  console.log('[asc] FAILED\n' + String(e.stderr).split('\n').filter((l) => /ERROR|│|:\s*$/.test(l)).slice(0, 60).join('\n'))
  process.exit(1)
}
const asBytes = fs.readFileSync(path.join(out, 'cell.as.wasm'))
console.log(`[asc] ${asBytes.length} B in ${ms(t)}`)
execFileSync(path.join(root, 'engine-rs/target/release/wasm-tool.exe'), ['instrument', path.join(out, 'cell.as.wasm'), path.join(out, 'cell.as.fuel.wasm'), '256', '10000000', 'block'])

// 4. differential + cost
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.round((a.length - 1) * p)]
for (const file of ['cell.as.wasm', 'cell.as.fuel.wasm']) {
  const m = new WebAssembly.Module(fs.readFileSync(path.join(out, file)))
  if (WebAssembly.Module.imports(m).length) console.log('  imports!', WebAssembly.Module.imports(m))
  const e = new WebAssembly.Instance(m, {}).exports
  const io = () => new Float64Array(e.memory.buffer, e.ioPtr(), 64)
  let cur = io()
  const fuels = []
  const drv = {
    get io() {
      if (cur.buffer !== e.memory.buffer) cur = io()
      return cur
    },
    step() {
      if (e.fuel) e.fuel.value = 1_000_000
      e.step()
      if (e.fuel) fuels.push(1_000_000 - e.fuel.value)
    },
  }
  const tr = runScenario(drv, N).trace
  const c = compareTraces(ref, tr)
  const K = 100000
  const s = performance.now()
  for (let i = 0; i < K; i++) drv.step()
  const us = ((performance.now() - s) * 1000) / K
  console.log(`[${file}] vs JS max|d| ${c.maxAbs.toExponential(2)} first bad tick ${c.firstBadTick} anim mismatches ${c.animMismatch}; hot ${us.toFixed(2)} us/step${fuels.length ? `; fuel/tick p50 ${pct(fuels, 0.5)} max ${pct(fuels, 1)}` : ''}`)
}
{
  const K = 100000
  const s = performance.now()
  for (let i = 0; i < K; i++) jsCell.step()
  console.log(`[plain JS, no isolation] hot ${(((performance.now() - s) * 1000) / K).toFixed(2)} us/step`)
}
