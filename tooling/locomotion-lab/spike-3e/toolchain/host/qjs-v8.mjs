// QuickJS-ng reactor (fuel-injected, memory-capped) on the host's own WebAssembly engine (V8 here = Chrome).
// Everything the cell does - compile, init, every step - runs under the injected fuel counter.
const TAG_EXCEPTION = 6n
const UNDEF = 3n << 32n

function wasiStubs(module, memRef) {
  const imp = {}
  for (const { module: m, name, kind } of WebAssembly.Module.imports(module)) {
    if (kind !== 'function' || m !== 'wasi_snapshot_preview1') throw new Error(`import outside the stub list: ${m}.${name}`)
    imp[name] = (...a) => {
      const dv = () => new DataView(memRef.mem.buffer)
      switch (name) {
        case 'clock_time_get': dv().setBigUint64(a[2], 0n, true); return 0
        case 'environ_sizes_get': case 'args_sizes_get': dv().setUint32(a[0], 0, true); dv().setUint32(a[1], 0, true); return 0
        case 'environ_get': case 'args_get': return 0
        case 'proc_exit': throw new Error('proc_exit')
        case 'fd_write': return 8
        default: return 52
      }
    }
  }
  return { wasi_snapshot_preview1: imp }
}

export class QjsV8Cell {
  constructor(module, { stepFuel = 5_000_000, initFuel = 200_000_000, softMemLimit = 16 << 20 } = {}) {
    this.module = module
    this.stepFuel = stepFuel
    this.initFuel = initFuel
    this.softMemLimit = softMemLimit
  }

  instantiate() {
    this.ref = {}
    this.inst = new WebAssembly.Instance(this.module, wasiStubs(this.module, this.ref))
    this.ex = this.inst.exports
    this.ref.mem = this.ex.memory
    this.fuel = this.ex.fuel || { value: 0 }
  }

  cstr(s) {
    const b = new TextEncoder().encode(s)
    const p = this.ex.malloc(b.length + 1)
    const u = new Uint8Array(this.ex.memory.buffer, p, b.length + 1)
    u.set(b)
    u[b.length] = 0
    return [p, b.length]
  }

  // Returns timings in ms. Throws on any failure (fuel, trap, exception).
  load(source) {
    const t = [performance.now()]
    this.instantiate()
    this.fuel.value = this.initFuel
    const ex = this.ex
    ex._initialize()
    t.push(performance.now())
    const rt = ex.JS_NewRuntime()
    ex.JS_SetMemoryLimit(rt, this.softMemLimit)
    ex.JS_SetMaxStackSize(rt, 256 * 1024)
    const ctx = ex.JS_NewContext(rt)
    t.push(performance.now())
    const [src, len] = this.cstr(source)
    const [fname] = this.cstr('cell.js')
    const r = ex.JS_Eval(ctx, src, len, fname, 0)
    if (r >> 32n === TAG_EXCEPTION) throw new Error('cell threw during evaluation')
    ex.JS_FreeValue(ctx, r)
    const get = (o, k) => ex.JS_GetPropertyStr(ctx, o, this.cstr(k)[0])
    const cell = get(ex.JS_GetGlobalObject(ctx), '__cell')
    this.stepFn = get(cell, 'step')
    const psize = ex.malloc(4)
    this.ioPtr = ex.JS_GetArrayBuffer(ctx, psize, get(get(cell, 'io'), 'buffer'))
    if (!this.ioPtr || this.ioPtr % 8) throw new Error('bad io buffer')
    this.ctx = ctx
    this.initFuelUsed = this.initFuel - this.fuel.value
    t.push(performance.now())
    this.view()
    return { instantiate: t[1] - t[0], runtime: t[2] - t[1], eval: t[3] - t[2] }
  }

  view() {
    if (this.buf !== this.ex.memory.buffer) {
      this.buf = this.ex.memory.buffer
      this.io = new Float64Array(this.buf, this.ioPtr, 64)
    }
    return this.io
  }

  // Linear memory after init is the whole VM state (no exported mutable globals besides fuel; the shadow
  // stack pointer is back at its initial value between calls), so a copy of it restores the cell.
  snapshot() {
    this.snap = new Uint8Array(this.ex.memory.buffer).slice()
  }

  restore() {
    this.instantiate()
    const pages = this.snap.length / 65536 - this.ex.memory.buffer.byteLength / 65536
    if (pages > 0) this.ex.memory.grow(pages)
    new Uint8Array(this.ex.memory.buffer).set(this.snap)
    this.buf = null
    this.view()
  }

  // 0 ok, 1 out of fuel, 2 JS exception, 3 other trap (incl. wasm stack overflow)
  step(budget = this.stepFuel) {
    this.fuel.value = budget
    let r
    try {
      r = this.ex.JS_Call(this.ctx, this.stepFn, UNDEF, 0, 0)
    } catch (e) {
      this.lastFuel = budget - this.fuel.value
      this.lastError = String(e)
      return this.fuel.value < 0 ? 1 : 3
    }
    this.lastFuel = budget - this.fuel.value
    if (r >> 32n === TAG_EXCEPTION) return 2
    this.view()
    return 0
  }

  get memoryBytes() {
    return this.ex.memory.buffer.byteLength
  }
}
