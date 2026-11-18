import fs from 'node:fs'
import { runScenario } from './scenario.mjs'
const src = fs.readFileSync(new URL('../out/cell.js', import.meta.url), 'utf8')
new Function(src)()
const cell = globalThis.__cell
const N = 3000
const { trace, pos } = runScenario(cell, N)
fs.writeFileSync(new URL('../out/trace.js.bin', import.meta.url), Buffer.from(trace.buffer))
console.log('js ref: final pos', pos.map((x) => x.toFixed(3)).join(','), 'anims', [...new Set(Array.from({ length: N }, (_, i) => trace[i * 5 + 4]))].join(','))
let t0 = performance.now(); const R = 20; for (let k = 0; k < R; k++) runScenario(cell, N); const dt = performance.now() - t0
console.log('js step avg', ((dt * 1000) / (R * N)).toFixed(3), 'us/tick (incl. host scenario)')
