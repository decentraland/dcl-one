import fs from 'node:fs'
import { QjsV8Cell } from './qjs-v8.mjs'
const root = new URL('../', import.meta.url)
const srcs = {
  empty: 'globalThis.__cell={io:new Float64Array(64),step(){}}',
  flat: fs.readFileSync(new URL('glue/flat-cell.js', root), 'utf8'),
}
for (const f of ['dl/quickjs-ng-v0.18.0/qjs-wasi-reactor.wasm', 'out/qjs-reactor.fuel.wasm']) {
  const m = new WebAssembly.Module(fs.readFileSync(new URL(f, root)))
  for (const [k, src] of Object.entries(srcs)) {
    const c = new QjsV8Cell(m, { stepFuel: 2e9, initFuel: 2e9 }); c.load(src)
    for (let i = 0; i < 5000; i++) c.step()
    const K = 50000, s = performance.now(); for (let i = 0; i < K; i++) c.step()
    console.log(`${f.split('/').pop()} ${k}: ${(((performance.now() - s) * 1000) / K).toFixed(2)} us/step, fuel ${c.lastFuel}`)
  }
}
