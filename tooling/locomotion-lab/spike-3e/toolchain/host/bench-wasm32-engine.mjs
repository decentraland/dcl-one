// The engine side compiled to wasm32 and run on V8 (what a web build would ship): instrument() speed on the
// QuickJS module, and QuickJS-in-wasmi-in-V8 step cost over the recorded inputs.
import fs from 'node:fs'
import { compareTraces } from './scenario.mjs'
const root = new URL('../', import.meta.url)
const rd = (p) => fs.readFileSync(new URL(p, root))
const eng = new WebAssembly.Instance(new WebAssembly.Module(rd('engine-rs/target/wasm32-unknown-unknown/release/tc_engine.wasm')), {}).exports
const put = (bytes) => {
  const p = eng.alloc(bytes.length)
  new Uint8Array(eng.memory.buffer, p, bytes.length).set(bytes)
  return p
}
const reactor = rd('dl/quickjs-ng-v0.18.0/qjs-wasi-reactor.wasm')
let p = put(reactor)
let t = performance.now()
const n = eng.instrument(p, reactor.length, 512, 200_000_000, 0)
console.log(`instrument (wasm32 in V8) ${reactor.length} -> ${n} bytes in ${(performance.now() - t).toFixed(1)} ms (incl. validate in+out)`)
t = performance.now()
const n2 = eng.instrument(p, reactor.length, 512, 200_000_000, 0)
console.log(`instrument again ${(performance.now() - t).toFixed(1)} ms`)

const src = Buffer.from(rd('out/cell.js'))
p = put(reactor)
const sp = put(src)
t = performance.now()
const r = eng.qjs_load(p, reactor.length, sp, src.length, 32 << 20, 5e9)
if (r !== 0) throw new Error(Buffer.from(new Uint8Array(eng.memory.buffer, eng.out_ptr(), eng.out_len())).toString())
console.log(`wasmi(wasm32) qjs load ${(performance.now() - t).toFixed(1)} ms`)
const inputs = new Float64Array(rd('out/inputs.bin').buffer.slice(0))
const ref = new Float64Array(rd('out/trace.js.bin').buffer.slice(0))
const N = inputs.length / 48
const N2 = Math.min(N, Number(process.env.TICKS || 600))
const trace = new Float64Array(N2 * 5)
const times = []
for (let i = 0; i < N2; i++) {
  const io = new Float64Array(eng.memory.buffer, eng.qjs_io(), 64)
  io.set(inputs.subarray(i * 48, i * 48 + 48))
  const s = performance.now()
  const st = eng.qjs_step(1e9)
  times.push((performance.now() - s) * 1000)
  if (st) throw new Error('status ' + st)
  const io2 = new Float64Array(eng.memory.buffer, eng.qjs_io(), 64)
  trace.set(io2.subarray(48, 53), i * 5)
}
const c = compareTraces(ref.subarray(0, N2 * 5), trace)
const s = [...times].sort((a, b) => a - b)
console.log(`QuickJS in wasmi in V8: ${N2} ticks, step us p50 ${s[N2 >> 1].toFixed(0)} p99 ${s[Math.floor(N2 * 0.99)].toFixed(0)} max ${s[N2 - 1].toFixed(0)}; vs JS max|d| ${c.maxAbs.toExponential(2)}`)
