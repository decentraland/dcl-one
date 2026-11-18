// Node (V8) acceptance of the built kit, no browser: run by build.mjs, or `node tests/node-acceptance.mjs`.
//  * differential: AS (raw and fuel-injected) and QuickJS against the plain-JS controller, 3000 ticks
//  * engine-held state: the jump edge fires once over catch-up ticks sharing one snapshot
//  * validator: refuses the "future fuel global" module and imports
//  * limits: hang, allocation bomb, bulk memory.fill loop, memory caps, reset after a trap, refused output
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { IO, ST_, FIXED_DT, AS_FUEL, AS_INIT_FUEL, AS_MAX_PAGES, QJS_FUEL, QJS_INIT_FUEL, QJS_MAX_PAGES, FUEL_MAX, SLOTS } from "../web/layout.js";
import { ST, kitEngine, instrument, loadJsCell, AsCell, QjsCell } from "../web/cells.js";
import { snapshotAt, newSnapshot, World, newState, newIntent, fillIo, accept, jumped, deviation, defaultStep } from "../web/contract.js";

const dist = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "dist");
const rd = (f) => fs.readFileSync(path.join(dist, f));
const results = [];
const check = async (name, fn) => {
  try { results.push([name, "ok", (await fn()) ?? ""]); } catch (e) { results.push([name, "FAIL", e.message]); }
};

const source = rd("cell.js").toString();
const ref = loadJsCell(source);
const initial = ref.initialState();
const eng = await kitEngine(rd("kit-engine.wasm"));
const asRaw = new WebAssembly.Module(rd("cell.wasm"));
const asFuelMod = new WebAssembly.Module(instrument(eng, rd("cell.wasm"), { maxPages: AS_MAX_PAGES, initFuel: AS_INIT_FUEL }));
const qjsMod = new WebAssembly.Module(rd("qjs-fuel.wasm"));
const cells = {
  as: () => new AsCell(asRaw),
  "as-fuel": () => new AsCell(asFuelMod, { fuel: AS_FUEL }),
  qjs: () => new QjsCell(qjsMod, source, { fuel: QJS_FUEL, initFuel: QJS_INIT_FUEL }),
};
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];

// 1. differential: the reference drives the world; every cell gets the same IO each tick
for (const [name, make] of Object.entries(cells)) {
  await check(`differential ${name} vs plain JS, 3000 ticks`, () => {
    const cell = make();
    const io = new Float64Array(SLOTS), snap = newSnapshot(), world = new World();
    const state = newState(initial), intent = newIntent(), st = { clamped: 0 };
    let cont = 0, discrete = 0, jumps = 0;
    const fuel = [];
    for (let t = 0; t < 3000; t++) {
      snapshotAt(t * FIXED_DT, snap);
      fillIo(io, snap, world, state);
      assert.equal(cell.step(io), ST.OK, `tick ${t}: ${cell.how}`);
      fuel.push(cell.lastFuel);
      const d = deviation(io, ref);
      cont = Math.max(cont, d.cont); discrete += d.discrete;
      if (jumped(io)) jumps++;
      assert.equal(accept(io, state, intent, st), null);
      world.apply(intent);
    }
    assert.ok(cont < 1e-9 && discrete === 0, `max |d| ${cont}, discrete ${discrete}`);
    assert.ok(jumps > 5, `only ${jumps} jumps`);
    return `max |d| ${cont.toExponential(1)}, jumps ${jumps}${fuel[0] ? `, fuel/step p50 ${pct(fuel, 0.5)} max ${Math.max(...fuel)}` : ""}`;
  });
}

// 2. engine-held state: 12 catch-up ticks with the jump held -> one jump
await check("jump once over 12 catch-up ticks (all paths)", () => {
  for (const make of Object.values(cells)) {
    const cell = make(), io = new Float64Array(SLOTS), world = new World(), state = newState(initial), intent = newIntent();
    const snap = snapshotAt(0.7, newSnapshot(), { timedJumps: false, jumpNow: true });
    let n = 0;
    for (let k = 0; k < 12; k++) {
      fillIo(io, snap, world, state);
      assert.equal(cell.step(io), ST.OK);
      if (jumped(io)) n++;
      accept(io, state, intent, { clamped: 0 });
      world.apply(intent);
    }
    assert.equal(n, 1);
  }
});

// 3. validator
const hdr = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const sec = (id, b) => [id, b.length, ...b];
const body = (b) => [b.length + 1, 0, ...b];
await check("validator refuses the future fuel global and imports", () => {
  const future = new Uint8Array([...hdr, ...sec(1, [1, 0x60, 0, 0]), ...sec(3, [1, 0]), ...sec(6, [1, 0x7f, 1, 0x41, 0, 0x0b]),
    ...sec(10, [1, ...body([0x41, 0xc0, 0x84, 0x3d, 0x24, 1, 0x0b])])]);
  const imp = new Uint8Array([...hdr, ...sec(1, [1, 0x60, 0, 1, 0x7c]), ...sec(2, [1, 3, 0x65, 0x6e, 0x76, 3, 0x6e, 0x6f, 0x77, 0, 0])]);
  assert.throws(() => instrument(eng, future, { maxPages: 16, initFuel: 0 }), /input rejected/);
  assert.throws(() => instrument(eng, imp, { maxPages: 16, initFuel: 0 }), /import nothing/);
});

// 4. limits
const limitCases = { "as-fuel": cells["as-fuel"], qjs: cells.qjs };
const io0 = () => { const io = new Float64Array(SLOTS); fillIo(io, snapshotAt(0.3, newSnapshot()), new World(), newState(initial)); return io; };
for (const [name, make] of Object.entries(limitCases)) {
  const cell = make();
  await check(`${name}: hang and allocation bomb stopped by fuel, cell usable after reset`, () => {
    const out = [];
    for (const [test, label] of [[1, "hang"], [2, "alloc"]]) {
      const t0 = performance.now();
      const s = cell.step(io0(), test);
      const ms = performance.now() - t0, how = cell.how;
      assert.notEqual(s, ST.OK);
      const rec = cell.reset();
      assert.equal(cell.step(io0()), ST.OK);
      out.push(`${label}: ${how} in ${ms.toFixed(2)} ms, reset ${rec.toFixed(2)} ms`);
    }
    return out.join("; ");
  });
  await check(`${name}: memory cap stops the allocation bomb with unlimited fuel`, () => {
    const t0 = performance.now();
    const s = cell.step(io0(), 2, FUEL_MAX);
    const ms = performance.now() - t0, mib = cell.memBytes() / 2 ** 20;
    assert.equal(s, ST.ERROR, cell.how);
    assert.ok(mib <= (name === "qjs" ? QJS_MAX_PAGES : AS_MAX_PAGES) / 16);
    cell.reset();
    return `${cell.how} after ${ms.toFixed(0)} ms at ${mib.toFixed(1)} MiB`;
  });
  await check(`${name}: hidden state + trap -> reset -> next step equals the reference`, () => {
    const io = io0();
    assert.equal(cell.step(io), ST.OK);
    assert.equal(cell.step(io0(), 3), ST.ERROR);
    const noReset = io0();
    assert.equal(cell.step(noReset), ST.OK);
    assert.ok(deviation(noReset, ref).cont > 100, "the fault should be visible without a reset");
    cell.reset();
    const after = io0();
    assert.equal(cell.step(after), ST.OK);
    assert.ok(deviation(after, ref).cont < 1e-9);
  });
  await check(`${name}: non-finite output refused, state kept`, () => {
    const io = io0(), state = newState(initial), before = Float64Array.from(state);
    assert.equal(cell.step(io, 4), ST.OK);
    assert.equal(accept(io, state, newIntent(), { clamped: 0 }), "non-finite output");
    assert.deepEqual([...state], [...before]);
    defaultStep(io, ref);
    assert.equal(accept(io, state, newIntent(), { clamped: 0 }), null);
  });
}

// bulk ops pay their length: (loop (memory.fill 0 0 65536) (br 0)) must stop fast
await check("memory.fill loop stopped by length-charged fuel", () => {
  const code = [0x03, 0x40, 0x41, 0, 0x41, 0, 0x41, 0x80, 0x80, 0x04, 0xfc, 0x0b, 0x00, 0x0c, 0x00, 0x0b, 0x0b];
  const m = new Uint8Array([...hdr, ...sec(1, [1, 0x60, 0, 0]), ...sec(3, [1, 0]), ...sec(5, [1, 0, 1]),
    ...sec(7, [1, 1, 0x66, 0, 0]), ...sec(10, [1, ...body(code)])]);
  const ex = new WebAssembly.Instance(new WebAssembly.Module(instrument(eng, m, { maxPages: 16, initFuel: 0 }))).exports;
  ex.fuel.value = AS_FUEL;
  const t0 = performance.now();
  assert.throws(() => ex.f());
  const ms = performance.now() - t0;
  assert.ok(ex.fuel.value < 0 && ms < 50, `${ms} ms`);
  return `${ms.toFixed(2)} ms at ${AS_FUEL} fuel`;
});

let fail = 0;
for (const [n, s, d] of results) { if (s !== "ok") fail++; console.log(`${s === "ok" ? "  ok  " : "  FAIL"} ${n}${d ? `: ${d}` : ""}`); }
console.log(fail ? `${fail} FAILED` : `acceptance: all ${results.length} passed`);
process.exit(fail ? 1 : 0);
