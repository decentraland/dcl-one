// Same cell.js on quickjs-emscripten 0.32 (release-sync, the build earlier spikes used) vs the quickjs-ng reactor.
// Hot loop with one recorded input (tick 400); no IO marshalling differences: io is filled once inside the VM.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { QjsV8Cell } from './qjs-v8.mjs'
const require = createRequire(new URL('../node_modules/', import.meta.url))
const { newQuickJSWASMModuleFromVariant } = require('quickjs-emscripten-core')
const variant = require('@jitl/quickjs-wasmfile-release-sync')

const root = new URL('../', import.meta.url)
const src = fs.readFileSync(new URL('out/cell.js', root), 'utf8')
const inputs = new Float64Array(fs.readFileSync(new URL('out/inputs.bin', root)).buffer.slice(0))
const tick = Array.from(inputs.subarray(400 * 48, 401 * 48))
const fill = `__cell.io.set(${JSON.stringify(tick)}); __cell.io[0] = 0;`
const K = 20000

const QuickJS = await newQuickJSWASMModuleFromVariant(variant.default || variant)
const vm = QuickJS.newContext()
vm.unwrapResult(vm.evalCode(src)).dispose()
vm.unwrapResult(vm.evalCode(fill)).dispose()
const cellH = vm.getProp(vm.global, '__cell')
const stepH = vm.getProp(cellH, 'step')
for (let i = 0; i < 2000; i++) vm.unwrapResult(vm.callFunction(stepH, vm.undefined)).dispose()
let s = performance.now()
for (let i = 0; i < K; i++) vm.unwrapResult(vm.callFunction(stepH, vm.undefined)).dispose()
console.log(`quickjs-emscripten 0.32 release-sync: ${(((performance.now() - s) * 1000) / K).toFixed(2)} us/step`)

for (const f of ['dl/quickjs-ng-v0.18.0/qjs-wasi-reactor.wasm', 'out/qjs-reactor.fuel.wasm', ...process.argv.slice(2)]) {
  const m = new WebAssembly.Module(fs.readFileSync(new URL(f, root)))
  const c = new QjsV8Cell(m, { stepFuel: 2_000_000_000, initFuel: 2_000_000_000 })
  c.load(src + '\n' + fill)
  for (let i = 0; i < 2000; i++) c.step()
  s = performance.now()
  for (let i = 0; i < K; i++) c.step()
  console.log(`${f}: ${(((performance.now() - s) * 1000) / K).toFixed(2)} us/step, fuel/step ${c.lastFuel}`)
}
