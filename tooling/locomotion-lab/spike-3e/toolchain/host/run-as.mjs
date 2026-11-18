// AS cell (converted creator TS): imports check, equivalence vs the JS reference, per-step cost, raw and fuel-injected.
// node host/run-as.mjs <cell.wasm> [cell.fuel.wasm]
import fs from 'node:fs'
import { runScenario, compareTraces } from './scenario.mjs'

const root = new URL('../', import.meta.url)
const ref = new Float64Array(fs.readFileSync(new URL('out/trace.js.bin', root)).buffer.slice(0))
const N = ref.length / 5
const pct = (a, p) => {
  const s = [...a].sort((x, y) => x - y)
  return s[Math.round((s.length - 1) * p)]
}

for (const file of process.argv.slice(2)) {
  const bytes = fs.readFileSync(file)
  const m = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(m)
  const t0 = performance.now()
  const inst = new WebAssembly.Instance(m, {})
  const instMs = performance.now() - t0
  const ex = inst.exports
  const fuel = ex.fuel
  const BUDGET = 1_000_000
  if (fuel) fuel.value = BUDGET
  const ptr = ex.ioPtr()
  let buf = null, io = null
  const view = () => {
    if (buf !== ex.memory.buffer) {
      buf = ex.memory.buffer
      io = new Float64Array(buf, ptr, 64)
    }
    return io
  }
  const drv = { get io() { return view() }, step: () => ex.step() }
  for (let round = 0; round < 4; round++) {
    const times = [], fuels = []
    // a fresh instance per round so every round starts from the initial state
    const inst2 = round === 0 ? inst : new WebAssembly.Instance(m, {})
    const e2 = inst2.exports
    const mem = e2.memory
    const f2 = e2.fuel
    const io2 = () => new Float64Array(mem.buffer, e2.ioPtr(), 64)
    let cur = io2()
    const d2 = { get io() { if (cur.buffer !== mem.buffer) cur = io2(); return cur }, step: () => e2.step() }
    const { trace } = runScenario(d2, N, {
      onTick: () => {
        if (f2) f2.value = BUDGET
        const s = performance.now()
        e2.step()
        times.push((performance.now() - s) * 1000)
        if (f2) fuels.push(BUDGET - f2.value)
        return 0
      },
    })
    const c = compareTraces(ref, trace)
    console.log(
      `${file.split(/[\\/]/).pop()} round ${round}: step us p50 ${pct(times, 0.5).toFixed(2)} p99 ${pct(times, 0.99).toFixed(2)} max ${pct(times, 1).toFixed(1)} mean ${(times.reduce((a, b) => a + b) / N).toFixed(3)}` +
        (fuels.length ? `; fuel/tick p50 ${pct(fuels, 0.5)} max ${pct(fuels, 1)}` : '') +
        `; vs JS ref max|d| ${c.maxAbs.toExponential(2)} anims ${c.animMismatch}; memory ${mem.buffer.byteLength >> 10} KiB`,
    )
  }
  {
    const e = new WebAssembly.Instance(m, {}).exports
    const K = 200000
    const s = performance.now()
    for (let i = 0; i < K; i++) {
      if (e.fuel) e.fuel.value = BUDGET
      e.step()
    }
    console.log(`  hot loop ${(((performance.now() - s) * 1000) / K).toFixed(3)} us/step; imports ${JSON.stringify(imports)}; size ${bytes.length} B; instantiate ${instMs.toFixed(2)} ms`)
  }
}
