// The engine page's read of the memory its module imports (deploy/web/engine/wasm_memory.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { memoryImportPages, memoryImportScanner } from '../../deploy/web/engine/wasm_memory.js'

const leb = value => {
  const bytes = []
  do {
    const low = value % 128
    value = Math.floor(value / 128)
    bytes.push(value ? low | 0x80 : low)
  } while (value)
  return bytes
}
const name = text => [...leb(text.length), ...new TextEncoder().encode(text)]
const section = (id, body) => [id, ...leb(body.length), ...body]
const module = (...sections) => Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()])

const types = section(1, [1, 0x60, 0, 0])
const custom = section(0, [...name('note'), 1, 2, 3])
// the engine's own shape: a shared memory with a maximum, among other imports
const imports = (pages, before = []) => section(2, [
  ...leb(before.length + 2),
  ...before.flat(),
  ...name('./webgpu_build_bg.js'), ...name('memory'), 2, 3, ...leb(pages), ...leb(65536),
  ...name('./webgpu_build_bg.js'), ...name('after'), 0, 0,
])
const others = [
  [...name('a'), ...name('function'), 0, 0],
  [...name('a'), ...name('table'), 1, 0x70, 1, 1, 2],
  [...name('a'), ...name('global'), 3, 0x7f, 1],
  [...name('a'), ...name('tag'), 4, 0, 0],
]

test('the declared minimum of the imported memory is read, wherever it sits among the imports', () => {
  assert.equal(memoryImportPages(module(types, imports(1306))), 1306)
  assert.equal(memoryImportPages(module(custom, types, imports(1167, others))), 1167)
  assert.equal(memoryImportPages(module(imports(65536, others))), 65536)
})

test('every cut of a module asks for more bytes or gives the minimum', () => {
  const whole = module(custom, types, imports(1306, others), section(3, [1, 0]))
  const read = Array.from({ length: whole.length + 1 }, (_, length) => memoryImportPages(whole.subarray(0, length)))
  const first = read.findIndex(pages => pages !== undefined)
  assert.ok(first > 8 && first < whole.length, `first answer at ${first} of ${whole.length} bytes`)
  assert.deepEqual([...new Set(read.slice(first))], [1306])
})

test('a module that imports no memory, and bytes that are no module, have none', () => {
  assert.equal(memoryImportPages(module(types, section(3, [1, 0]))), null)
  assert.equal(memoryImportPages(module(types, section(2, [1, ...others[0]]), section(3, [1, 0]))), null)
  assert.equal(memoryImportPages(new TextEncoder().encode('<!doctype html><html></html>')), null)
})

test('the scanner finds the minimum across chunks and then takes no more', () => {
  const whole = module(custom, types, imports(1306, others), section(3, [1, 0]))
  const scanner = memoryImportScanner()
  for (let at = 0; at < whole.length; at += 5) {
    if (scanner.done) break
    scanner.push(whole.subarray(at, at + 5))
  }
  assert.equal(scanner.done, true)
  assert.equal(scanner.pages, 1306)
})

test('the scanner gives up at its limit instead of keeping the whole module', () => {
  const scanner = memoryImportScanner(64)
  const filler = module(section(0, [...name('big'), ...new Array(200).fill(0)]))
  scanner.push(filler.subarray(0, 40))
  assert.equal(scanner.done, false)
  scanner.push(filler.subarray(40, 100))
  assert.equal(scanner.done, true)
  assert.equal(scanner.pages, null)
})
