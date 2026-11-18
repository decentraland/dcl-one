// AS cell under wasmi compiled to wasm32, run on V8 (the "wasmi on the web" variant of the AS path).
import fs from 'node:fs'
import { compareTraces } from './scenario.mjs'
const root = new URL('../', import.meta.url)
const rd = (p) => fs.readFileSync(new URL(p, root))
const eng = new WebAssembly.Instance(new WebAssembly.Module(rd('engine-rs/target/wasm32-unknown-unknown/release/tc_engine.wasm')), {}).exports
const cell = rd(process.argv[2] || 'out/controller/cell.as.wasm')
const p = eng.alloc(cell.length)
new Uint8Array(eng.memory.buffer, p, cell.length).set(cell)
if (eng.raw_load(p, cell.length, 16 << 20)) throw new Error(Buffer.from(new Uint8Array(eng.memory.buffer, eng.out_ptr(), eng.out_len())).toString())
const inputs = new Float64Array(rd('out/inputs.bin').buffer.slice(0))
const ref = new Float64Array(rd('out/trace.js.bin').buffer.slice(0))
const N = inputs.length / 48
for (let round = 0; round < 2; round++) {
  if (round) eng.raw_load(p, cell.length, 16 << 20)
  const trace = new Float64Array(N * 5), times = []
  for (let i = 0; i < N; i++) {
    const io = new Float64Array(eng.memory.buffer, eng.qjs_io(), 64)
    io.set(inputs.subarray(i * 48, i * 48 + 48))
    const s = performance.now()
    const st = eng.raw_step(1e7)
    times.push((performance.now() - s) * 1000)
    if (st) throw new Error('status ' + st)
    trace.set(new Float64Array(eng.memory.buffer, eng.qjs_io(), 64).subarray(48, 53), i * 5)
  }
  const c = compareTraces(ref, trace)
  const s = [...times].sort((a, b) => a - b)
  console.log(`AS cell in wasmi in V8 round ${round}: step us p50 ${s[N >> 1].toFixed(1)} p99 ${s[Math.floor(N * 0.99)].toFixed(1)} max ${s[N - 1].toFixed(0)}; vs JS max|d| ${c.maxAbs.toExponential(2)} anims ${c.animMismatch}`)
}
