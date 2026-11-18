// Cell runtimes behind one synchronous interface (used by the engine worker and by tests/*.mjs):
//   step(io, test = 0) -> status   inputs io[0, IN_END) in; outputs io[OUT_BASE, OUT_END) back only on OK
//   reset() -> ms                  recovery: throw the heap away and start the cell again
//   lastFuel, how, memBytes()
// Status: OK; LIMIT (fuel ran out); ERROR (trap, JS exception, memory cap); NO_REPLY (async path: no reply by the deadline).
import { IO, IN_END, OUT_BASE, OUT_END, SLOTS, MAX_SOURCE } from "./layout.js";

export const ST = { OK: 0, LIMIT: 1, ERROR: 2, NO_REPLY: 3 };
export const ST_NAME = ["ok", "fuel", "trap/error", "no reply"];
const now = () => performance.now();

// ---- engine side: validation + fuel injection (engine-rs, wasm32) -----------------------------
export async function kitEngine(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports;
}
// Validates and instruments `src`; returns the new module bytes or throws the validator's reason.
export function instrument(eng, src, { maxPages, initFuel, trusted = false }) {
  const p = eng.alloc(src.length);
  new Uint8Array(eng.memory.buffer, p, src.length).set(src);
  const n = eng.instrument(p, src.length, maxPages, initFuel, trusted ? 1 : 0);
  eng.free(p, src.length);
  const out = new Uint8Array(eng.memory.buffer, eng.out_ptr(), n < 0 ? eng.out_len() : n).slice();
  if (n < 0) throw new Error(`refused: ${new TextDecoder().decode(out)}`);
  return out;
}

// ---- plain JS cell (cell.js: creator code + our glue): engine default controller, postMessage worker
export function loadJsCell(source) {
  const scope = {};
  new Function("globalThis", source)(scope); // the bundle only assigns globalThis.__cell
  return scope.__cell;
}

// ---- AssemblyScript cell on the host's wasm engine; `fuel` = per-step budget or null (no limits) --
export class AsCell {
  constructor(module, { fuel = null } = {}) {
    this.module = module;
    this.fuel = fuel;
    this.lastFuel = 0;
    this.how = "";
    this.start();
  }
  start() {
    this.ex = new WebAssembly.Instance(this.module, {}).exports; // start function metered by the injected initial fuel
    this.ptr = this.ex.ioPtr();
    this.io = null;
  }
  view() {
    if (!this.io || this.io.buffer !== this.ex.memory.buffer) this.io = new Float64Array(this.ex.memory.buffer, this.ptr, SLOTS);
    return this.io;
  }
  step(src, test = 0, budget = this.fuel) {
    const v = this.view();
    for (let k = 0; k < IN_END; k++) v[k] = src[k];
    v[IO.TEST] = test;
    const f = this.ex.fuel;
    if (f) f.value = budget;
    try {
      this.ex.step();
    } catch (e) {
      this.lastFuel = f ? budget - f.value : 0;
      if (f && f.value < 0) { this.how = "fuel"; return ST.LIMIT; }
      this.how = `trap: ${String((e && e.message) || e).slice(0, 50)}`;
      return ST.ERROR;
    }
    this.lastFuel = f ? budget - f.value : 0;
    const w = this.view();
    for (let k = OUT_BASE; k < OUT_END; k++) src[k] = w[k];
    return ST.OK;
  }
  reset() { const t0 = now(); this.start(); return now() - t0; }
  memBytes() { return this.ex.memory.buffer.byteLength; }
}

// ---- QuickJS-ng as a plain wasm module (qjs-wasi-reactor, fuel injected at build, memory capped) --
const TAG_EXCEPTION = 6n;
const UNDEF = 3n << 32n;
// WASI preview1 stubbed: clock = 0 (deterministic), empty env/args, no output, everything else ENOSYS.
function wasiStubs(module, ref) {
  const imp = {};
  for (const { module: m, name } of WebAssembly.Module.imports(module)) {
    if (m !== "wasi_snapshot_preview1") throw new Error(`unexpected import ${m}.${name}`);
    imp[name] = (...a) => {
      const dv = () => new DataView(ref.mem.buffer);
      switch (name) {
        case "clock_time_get": dv().setBigUint64(a[2], 0n, true); return 0;
        case "environ_sizes_get": case "args_sizes_get": dv().setUint32(a[0], 0, true); dv().setUint32(a[1], 0, true); return 0;
        case "environ_get": case "args_get": return 0;
        case "proc_exit": throw new Error("proc_exit");
        case "fd_write": return 8; // EBADF
        default: return 52; // ENOSYS
      }
    };
  }
  return { wasi_snapshot_preview1: imp };
}

export class QjsCell {
  // module: the instrumented QuickJS; source: cell.js. Throws if the source is refused or init fails.
  constructor(module, source, { fuel, initFuel }) {
    if (source.length > MAX_SOURCE) throw new Error(`source ${source.length} B over the ${MAX_SOURCE} B limit`);
    this.module = module;
    this.fuel = fuel;
    this.lastFuel = 0;
    this.how = "";
    const t = [now()];
    this.instantiate();
    const ex = this.ex;
    ex.fuel.value = initFuel;
    try {
      ex._initialize();
      const rt = ex.JS_NewRuntime();
      ex.JS_SetMaxStackSize(rt, 256 << 10);
      const ctx = ex.JS_NewContext(rt);
      t.push(now());
      const [src, len] = this.cstr(source);
      const r = ex.JS_Eval(ctx, src, len, this.cstr("cell.js")[0], 0);
      if (r >> 32n === TAG_EXCEPTION) throw new Error("cell threw during evaluation");
      ex.JS_FreeValue(ctx, r);
      const get = (o, k) => ex.JS_GetPropertyStr(ctx, o, this.cstr(k)[0]);
      const cell = get(ex.JS_GetGlobalObject(ctx), "__cell");
      this.stepFn = get(cell, "step");
      this.ioPtr = ex.JS_GetArrayBuffer(ctx, ex.malloc(4), get(get(cell, "io"), "buffer"));
      if (!this.ioPtr || this.ioPtr % 8) throw new Error("cell has no IO buffer");
      this.ctx = ctx;
    } catch (e) {
      throw new Error(ex.fuel.value < 0 ? "init ran out of fuel" : `init failed: ${e.message || e}`);
    }
    this.initFuelUsed = initFuel - ex.fuel.value;
    t.push(now());
    // the whole VM lives in linear memory: a copy of it after init is the reset point
    this.snap = new Uint8Array(ex.memory.buffer).slice();
    t.push(now());
    this.startup = { instantiateMs: t[1] - t[0], evalMs: t[2] - t[1], snapshotMs: t[3] - t[2], snapshotMiB: this.snap.length / 2 ** 20 };
  }
  instantiate() {
    this.ref = {};
    this.ex = new WebAssembly.Instance(this.module, wasiStubs(this.module, this.ref)).exports;
    this.ref.mem = this.ex.memory;
    this.io = null;
  }
  cstr(s) {
    const b = new TextEncoder().encode(s);
    const p = this.ex.malloc(b.length + 1);
    const u = new Uint8Array(this.ex.memory.buffer, p, b.length + 1);
    u.set(b);
    u[b.length] = 0;
    return [p, b.length];
  }
  view() {
    if (!this.io || this.io.buffer !== this.ex.memory.buffer) this.io = new Float64Array(this.ex.memory.buffer, this.ioPtr, SLOTS);
    return this.io;
  }
  step(src, test = 0, budget = this.fuel) {
    const v = this.view();
    for (let k = 0; k < IN_END; k++) v[k] = src[k];
    v[IO.TEST] = test;
    const f = this.ex.fuel;
    f.value = budget;
    let r;
    try {
      r = this.ex.JS_Call(this.ctx, this.stepFn, UNDEF, 0, 0);
    } catch (e) {
      this.lastFuel = budget - f.value;
      if (f.value < 0) { this.how = "fuel"; return ST.LIMIT; }
      this.how = `trap: ${String((e && e.message) || e).slice(0, 50)}`;
      return ST.ERROR;
    }
    this.lastFuel = budget - f.value;
    if (r >> 32n === TAG_EXCEPTION) { this.how = "JS exception"; return ST.ERROR; }
    const w = this.view();
    for (let k = OUT_BASE; k < OUT_END; k++) src[k] = w[k];
    return ST.OK;
  }
  // a fresh instance with the post-init memory copied in
  reset() {
    const t0 = now();
    this.instantiate();
    const grow = this.snap.length / 65536 - this.ex.memory.buffer.byteLength / 65536;
    if (grow > 0) this.ex.memory.grow(grow);
    new Uint8Array(this.ex.memory.buffer).set(this.snap);
    return now() - t0;
  }
  memBytes() { return this.ex.memory.buffer.byteLength; }
}
