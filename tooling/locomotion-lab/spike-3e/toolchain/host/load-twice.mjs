import fs from 'node:fs'
import { QjsV8Cell } from './qjs-v8.mjs'
const root = new URL('../', import.meta.url)
const src = fs.readFileSync(new URL('out/cell.js', root), 'utf8')
for (const f of ['out/qjs-reactor.fuel.wasm', 'dl/quickjs-ng-v0.18.0/qjs-wasi-reactor.wasm']) {
  const t0 = performance.now()
  const m = new WebAssembly.Module(fs.readFileSync(new URL(f, root)))
  const c0 = performance.now() - t0
  const r = []
  for (let i = 0; i < 5; i++) { const c = new QjsV8Cell(m, { initFuel: 2e9 }); const t = performance.now(); const x = c.load(src); r.push(`${(performance.now() - t).toFixed(1)}(eval ${x.eval.toFixed(1)})`) }
  console.log(f, 'compile', c0.toFixed(1), 'ms; loads ms:', r.join(' '))
}
