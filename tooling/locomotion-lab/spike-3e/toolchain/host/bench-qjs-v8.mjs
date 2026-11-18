// QuickJS-ng reactor + injected fuel + memory cap on V8: correctness vs the JS reference, step cost, abort tests.
// node host/bench-qjs-v8.mjs [module.wasm] [stepFuel] [cell.js]
import fs from 'node:fs'
import { QjsV8Cell } from './qjs-v8.mjs'
import { runScenario, compareTraces } from './scenario.mjs'

const root = new URL('../', import.meta.url)
const rd = (p) => fs.readFileSync(new URL(p, root))
const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y)
  return s[Math.round((s.length - 1) * p)]
}
const fmt = (a) => `p50 ${pct(a, 0.5).toFixed(2)} p99 ${pct(a, 0.99).toFixed(2)} max ${pct(a, 1).toFixed(1)}`
const variant = process.argv[2] || 'out/qjs-reactor.fuel.wasm'
const STEP_FUEL = Number(process.argv[3] || 5_000_000)
const src = rd(process.argv[4] || 'out/cell.js').toString()
const ref = new Float64Array(rd('out/trace.js.bin').buffer.slice(0))
const N = ref.length / 5
const skipBombs = process.env.NO_BOMBS === '1'

const bytes = rd(variant)
let t0 = performance.now()
const module = new WebAssembly.Module(bytes)
const compileMs = performance.now() - t0
console.log(`module ${variant}: ${bytes.length} bytes, sync compile ${compileMs.toFixed(1)} ms`)

const cell = new QjsV8Cell(module, { stepFuel: STEP_FUEL, initFuel: Number(process.env.INIT_FUEL || 200_000_000) })
t0 = performance.now()
const lt = cell.load(src)
console.log(
  `load ${(performance.now() - t0).toFixed(2)} ms (instantiate+_initialize ${lt.instantiate.toFixed(2)}, runtime+context ${lt.runtime.toFixed(2)}, eval cell ${lt.eval.toFixed(2)}); init fuel ${cell.initFuelUsed}; memory ${cell.memoryBytes >> 10} KiB`,
)
t0 = performance.now()
cell.snapshot()
const snapMs = performance.now() - t0
t0 = performance.now()
cell.restore()
const restoreMs = performance.now() - t0
console.log(`snapshot ${snapMs.toFixed(2)} ms (${cell.snap.length >> 10} KiB), restore into a fresh instance ${restoreMs.toFixed(2)} ms`)

const drv = { get io() { return cell.view() }, step: () => cell.step() }
for (let round = 0; round < 4; round++) {
  if (round > 0) cell.restore()
  const times = [], fuels = []
  const { trace } = runScenario(drv, N, {
    onTick: () => {
      const s = performance.now()
      const st = cell.step()
      times.push((performance.now() - s) * 1000)
      fuels.push(cell.lastFuel)
      if (st) throw new Error('step status ' + st + ' ' + cell.lastError)
      return 0
    },
  })
  const c = compareTraces(ref, trace)
  console.log(
    `round ${round}: step us ${fmt(times)} mean ${(times.reduce((a, b) => a + b) / N).toFixed(2)}; fuel/tick p50 ${pct(fuels, 0.5)} max ${pct(fuels, 1)}; vs JS ref max|d| ${c.maxAbs.toExponential(2)} anim mismatches ${c.animMismatch}`,
  )
}
{
  const K = 20000
  const s = performance.now()
  for (let i = 0; i < K; i++) cell.step()
  console.log(`hot loop (same input): ${(((performance.now() - s) * 1000) / K).toFixed(2)} us/step`)
}
if (!skipBombs) {
  {
    const c = new QjsV8Cell(module, { stepFuel: 200_000_000 })
    c.load(rd('bombs/01-infinite-loop.js').toString())
    const s = performance.now()
    const st = c.step()
    const ms = performance.now() - s
    console.log(`calibration: infinite loop, 200M fuel -> status ${st} in ${ms.toFixed(1)} ms = ${((ms * 1e6) / 200e6).toFixed(2)} ns/fuel`)
  }
  for (const f of fs.readdirSync(new URL('bombs/', root)).sort()) {
    const c = new QjsV8Cell(module, { stepFuel: STEP_FUEL })
    let line = `bomb ${f.padEnd(26)} `
    try {
      const s = performance.now()
      c.load(rd('bombs/' + f).toString())
      line += `load ${(performance.now() - s).toFixed(1)} ms; `
    } catch (e) {
      console.log(line + `load aborted: ${e.message || e} (fuel left ${c.fuel?.value}) memory ${c.memoryBytes >> 10} KiB`)
      continue
    }
    c.snapshot()
    const s = performance.now()
    const st = c.step()
    const ms = performance.now() - s
    let after = ''
    if (st) {
      const r = performance.now()
      c.restore()
      after = `; restore ${(performance.now() - r).toFixed(2)} ms`
    }
    console.log(
      line +
        `step -> ${['ok', 'OUT_OF_FUEL', 'JS_EXCEPTION', 'TRAP'][st]} in ${ms.toFixed(2)} ms, fuel ${c.lastFuel}, memory ${c.memoryBytes >> 20} MiB (cap 32 MiB)${st === 3 ? ' [' + c.lastError.slice(0, 70) + ']' : ''}${after}`,
    )
  }
}
