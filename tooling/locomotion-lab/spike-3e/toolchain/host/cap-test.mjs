// Memory cap: allocation bombs with an effectively unlimited fuel budget, so only the wasm memory maximum
// (instrumented: 512 pages = 32 MiB) can stop them. Also: is the cell usable again after a restore?
import fs from 'node:fs'
import { QjsV8Cell } from './qjs-v8.mjs'
const root = new URL('../', import.meta.url)
const module = new WebAssembly.Module(fs.readFileSync(new URL(process.argv[2] || 'out/qjs-reactor.fuel.wasm', root)))
for (const f of ['02-alloc-objects.js', '03-alloc-number-array.js', '05-string-doubling.js', '06-catch-oom-and-loop.js', '10-bulk-memmove-8mb.js']) {
  const c = new QjsV8Cell(module, { stepFuel: 2_000_000_000, softMemLimit: Number(process.env.SOFT || 0) || 1 << 30 })
  c.load(fs.readFileSync(new URL('bombs/' + f, root), 'utf8'))
  c.snapshot()
  const s = performance.now()
  const st = c.step()
  const ms = performance.now() - s
  const peak = c.memoryBytes
  const r = performance.now()
  c.restore()
  const rest = performance.now() - r
  console.log(
    `${f.padEnd(26)} unlimited fuel -> ${['ok', 'OUT_OF_FUEL', 'JS_EXCEPTION', 'TRAP'][st]} after ${ms.toFixed(1)} ms, fuel ${c.lastFuel}, memory peak ${(peak / 2 ** 20).toFixed(1)} MiB (max 32); restore ${rest.toFixed(1)} ms`,
  )
}
