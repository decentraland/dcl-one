// Record per-tick inputs of the JS reference run (for native replays) - out/inputs.bin, N x 48 f64.
import fs from 'node:fs'
import { runScenario } from './scenario.mjs'
new Function(fs.readFileSync(new URL('../out/cell.js', import.meta.url), 'utf8'))()
const cell = globalThis.__cell
const N = 3000
const rec = new Float64Array(N * 48)
runScenario(cell, N, {
  onTick: (t) => {
    rec.set(cell.io.subarray(0, 48), t * 48)
    cell.step()
    return 0
  },
})
fs.writeFileSync(new URL('../out/inputs.bin', import.meta.url), Buffer.from(rec.buffer))
console.log('recorded', N, 'ticks')
