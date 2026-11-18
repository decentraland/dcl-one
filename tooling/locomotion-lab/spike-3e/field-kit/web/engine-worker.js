// Stand-in for Bevy's engine worker: a frame loop with a 50 Hz fixed-tick accumulator (frame delta
// clamped to 250 ms, every tick that fits runs in that frame) that calls the movement cell on every
// tick through the path under test, under one contract:
//   step(input, worldObservation, previousState, dt) -> intent + nextState
// The engine keeps the accepted state, accepts intent + next state only after the output check, and on
// any failure runs its default controller for that tick and resets the cell.
// One miss criterion for every path: the tick got no accepted result (fuel, trap, refused output, no
// reply) OR the call finished after the frame's useful deadline (frame start + period - engine work).
// Pacing: "raf" = the page forwards its requestAnimationFrame ticks; "spin60"/"spin144" = self-paced.
import { ST, ST_NAME, kitEngine, instrument, loadJsCell, AsCell, QjsCell } from "./cells.js";
import { IN_END, OUT_BASE, OUT_END, SLOTS, FIXED_DT, MAX_DELTA_MS, AS_FUEL, AS_INIT_FUEL, AS_MAX_PAGES, QJS_FUEL, QJS_INIT_FUEL, QJS_MAX_PAGES, FUEL_MAX } from "./layout.js";
import { snapshotAt, newSnapshot, World, newState, newIntent, fillIo, accept, jumped, deviation, defaultStep } from "./contract.js";

const now = () => performance.now();
const yieldChan = new MessageChannel();
const yieldOnce = () => new Promise((r) => { yieldChan.port1.onmessage = r; yieldChan.port2.postMessage(0); });
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const busy = (ms) => { const end = now() + ms; let x = 0; while (now() < end) x += Math.sqrt(x + 1); return x; };
const FIXED_MS = FIXED_DT * 1000;
const asset = (name) => new URL(`./${name}`, import.meta.url);
const fetchBytes = async (name) => { const r = await fetch(asset(name)); if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`); return new Uint8Array(await r.arrayBuffer()); };
const fetchText = async (name) => { const r = await fetch(asset(name)); if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`); return r.text(); };
function timerResolutionMs() {
  let min = Infinity;
  for (let i = 0; i < 300; i++) { const a = now(); let b = a; while (b === a) b = now(); if (b - a < min) min = b - a; }
  return min;
}
// With a coarse timer (http, some browsers) one call reads as 0 or one timer step; then every frame
// with ticks also times TICK_BATCH extra calls after its deadline check.
const TICK_BATCH = 16;
function stats(arr) {
  if (!arr.length) return null;
  const s = Float64Array.from(arr).sort();
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  let sum = 0; for (const v of s) sum += v;
  return { n: s.length, mean: sum / s.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: s[s.length - 1] };
}
const round = (s, f, d = 0) => s && Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k === "n" ? v : +(v * f).toFixed(d)]));
const r2 = (v) => +v.toFixed(2);

// ---- frames forwarded by the page (raf mode) ----------------------------------------------
let frameWaiter = null, pendingFrames = 0, skippedFrames = 0;
function onFrame() { if (frameWaiter) { const w = frameWaiter; frameWaiter = null; w(); } else pendingFrames++; }
function nextFrame() {
  if (pendingFrames > 0) { skippedFrames += pendingFrames - 1; pendingFrames = 0; return Promise.resolve(); }
  return new Promise((r) => (frameWaiter = r));
}

// ---- paths --------------------------------------------------------------------------------
let cellSource = null;
async function makePath(name) {
  cellSource ||= await fetchText("cell.js");
  const t0 = now();
  if (name === "as" || name === "as-fuel") {
    const src = await fetchBytes("cell.wasm");
    const t1 = now();
    let bytes = src, instrumentMs = null;
    if (name === "as-fuel") {
      const eng = await kitEngine(await fetchBytes("kit-engine.wasm"));
      const ti = now();
      bytes = instrument(eng, src, { maxPages: AS_MAX_PAGES, initFuel: AS_INIT_FUEL });
      instrumentMs = now() - ti;
    }
    const tc = now();
    const mod = await WebAssembly.compile(bytes);
    const compileMs = now() - tc;
    const ts = now();
    const cell = new AsCell(mod, { fuel: name === "as-fuel" ? AS_FUEL : null });
    const startup = { totalMs: r2(now() - t0), fetchMs: r2(t1 - t0), instrumentMs: instrumentMs == null ? null : r2(instrumentMs), compileMs: r2(compileMs),
      instantiateMs: r2(now() - ts), wasmBytes: bytes.length };
    return { kind: "sync", cell, startup, step: (io, test, budget) => cell.step(io, test, budget), reset: () => cell.reset(), close() {} };
  }
  if (name === "qjs") {
    const bytes = await fetchBytes("qjs-fuel.wasm");
    const t1 = now();
    const mod = await WebAssembly.compile(bytes);
    const compileMs = now() - t1;
    const cell = new QjsCell(mod, cellSource, { fuel: QJS_FUEL, initFuel: QJS_INIT_FUEL });
    const s = cell.startup;
    const startup = { totalMs: r2(now() - t0), fetchMs: r2(t1 - t0), compileMs: r2(compileMs), instantiateMs: r2(s.instantiateMs), evalMs: r2(s.evalMs),
      snapshotMs: r2(s.snapshotMs), snapshotMiB: r2(s.snapshotMiB), initFuel: cell.initFuelUsed, wasmBytes: bytes.length };
    return { kind: "sync", cell, startup, step: (io, test, budget) => cell.step(io, test, budget), reset: () => cell.reset(), close() {} };
  }
  if (name === "postmessage") {
    const w = new Worker(new URL("./pm-worker.js", import.meta.url), { type: "module" });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("cell worker did not start")), 15000);
      w.onerror = (e) => { clearTimeout(t); rej(new Error(`cell worker: ${e.message || "error"}`)); };
      w.onmessage = (m) => { if (m.data.ready) { clearTimeout(t); res(); } };
      w.postMessage({ source: cellSource });
    });
    const pending = new Map();
    w.onmessage = (m) => { const p = pending.get(m.data.seq); if (p) { pending.delete(m.data.seq); p(m.data); } };
    let seq = 0;
    return {
      kind: "async", startup: { totalMs: r2(now() - t0) },
      // status; NO_REPLY when no reply by `deadline` (performance.now ms)
      async step(io, deadline) {
        const s = ++seq;
        let got = null;
        pending.set(s, (r) => (got = r));
        w.postMessage({ seq: s, io: io.slice(0, IN_END) });
        while (got === null) {
          if (now() > deadline) { pending.delete(s); return ST.NO_REPLY; }
          await yieldOnce();
        }
        if (got.status === ST.OK) for (let k = OUT_BASE; k < OUT_END; k++) io[k] = got.out[k - OUT_BASE];
        return got.status;
      },
      close() { setTimeout(() => w.terminate(), 50); },
    };
  }
  throw new Error(`unknown path ${name}`);
}

// ---- paced run: frames, catch-up ticks, misses, frame-budget share, hitches -----------------------
async function pacedRun(cfg) {
  const path = await makePath(cfg.path);
  const ref = loadJsCell(cellSource);
  const initial = ref.initialState();
  await sleepMs(150);
  const raf = cfg.mode === "raf";
  const hz = raf ? cfg.rafHz : cfg.mode === "spin60" ? 60 : 144;
  const period = 1000 / hz;
  const frameWorkMs = Math.min(6, Math.max(1, period * 0.35));
  const windowMs = Math.max(0.5, period - frameWorkMs); // time the frame has for simulation, cell included
  const io = new Float64Array(SLOTS), snap = newSnapshot(), world = new World();
  const state = newState(initial), intent = newIntent(), ast = { clamped: 0 };
  // warm-up on a scratch world (JIT tier-up, caches): the run measures steady-state gameplay; cold start is in the startup numbers
  {
    const w = new World(), s = newState(initial), it = newIntent();
    for (let i = 0; i < (path.kind === "sync" ? 3000 : 50); i++) {
      fillIo(io, snapshotAt(i * FIXED_DT, snap), w, s);
      const st = path.kind === "async" ? await path.step(io, now() + 50) : path.step(io);
      if (st !== ST.OK || accept(io, s, it, ast)) { defaultStep(io, ref); accept(io, s, it, ast); }
      w.apply(it);
    }
    ast.clamped = 0;
  }
  const lat = [], frameIntervals = [], batchLat = [], shares = [], catchShares = [], recoverMs = [];
  const timerResUs = Math.round(timerResolutionMs() * 1000);
  const doBatch = path.kind === "sync" && timerResUs > 20;
  const hitches = (cfg.hitches || []).map((h) => ({ ...h }));
  const timedJumps = !hitches.length;
  let misses = 0, late = 0, ticks = 0, frames = 0, overruns = 0, fallbacks = 0, catchupFrames = 0, maxTicks = 0;
  let jumps = 0, jumpViolations = 0, droppedSimMs = 0;
  const failed = {};
  const dev = { cont: 0, discrete: 0 };
  const hitchOut = [];
  let pendingHitch = null, pressNow = false;
  let simT = 0, acc = 0;
  if (raf) { pendingFrames = 0; skippedFrames = 0; await nextFrame(); }
  let t = now(), last = t, prevFrame = t;
  const tEnd = t + cfg.durationS * 1000;
  let next = t + period;
  while (now() < tEnd) {
    if (raf) await nextFrame();
    else if (path.kind === "async") { while (now() < next) await yieldOnce(); }
    else { while (now() < next) { /* spin: timed waits oversleep on Windows */ } }
    const fs = now();
    frameIntervals.push(fs - prevFrame); prevFrame = fs;
    let delta = fs - last; last = fs;
    if (delta > MAX_DELTA_MS) { droppedSimMs += delta - MAX_DELTA_MS; delta = MAX_DELTA_MS; }
    acc += delta;
    const deadline = fs + windowMs;
    snapshotAt(simT, snap, { timedJumps, jumpNow: pressNow });
    const pressedHere = pressNow;
    pressNow = false;
    let n = 0, cellMs = 0, lateHere = 0, missHere = 0, jumpsHere = 0;
    while (acc >= FIXED_MS) {
      acc -= FIXED_MS; n++; ticks++;
      fillIo(io, snap, world, state);
      const t0 = now();
      const st = path.kind === "async" ? await path.step(io, deadline) : path.step(io);
      const t1 = now();
      lat.push(t1 - t0); cellMs += t1 - t0;
      let reason = null;
      if (st === ST.OK) {
        const d = deviation(io, ref);
        const j = jumped(io);
        reason = accept(io, state, intent, ast);
        if (!reason) {
          if (d.cont > dev.cont) dev.cont = d.cont;
          dev.discrete += d.discrete;
          if (j) { jumps++; jumpsHere++; }
        }
      } else reason = ST_NAME[st];
      if (reason) {
        failed[reason] = (failed[reason] || 0) + 1;
        if ((st === ST.LIMIT || st === ST.ERROR) && path.reset) recoverMs.push(path.reset());
        defaultStep(io, ref); // the engine's default controller for this tick
        if (jumped(io)) { jumps++; jumpsHere++; }
        accept(io, state, intent, ast);
        fallbacks++;
      }
      const isLate = t1 > deadline;
      if (isLate) { late++; lateHere++; }
      if (reason || isLate) { misses++; missHere++; }
      world.apply(intent);
      simT += FIXED_DT;
    }
    if (n) {
      frames++;
      const share = cellMs / period;
      shares.push(share);
      if (n > 1) { catchupFrames++; catchShares.push(share); }
      if (n > maxTicks) maxTicks = n;
      if (jumpsHere > 1) jumpViolations++;
      if (pendingHitch) {
        hitchOut.push({ stallMs: pendingHitch.ms, ticks: n, cellMs: +cellMs.toFixed(3), sharePct: +(share * 100).toFixed(2),
          late: lateHere, misses: missHere, jumpPressed: pressedHere, jumps: jumpsHere });
        pendingHitch = null;
      }
      if (doBatch) {
        const b0 = now();
        for (let i = 0; i < TICK_BATCH; i++) path.step(io);
        batchLat.push((now() - b0) / TICK_BATCH);
      }
    }
    // scheduled stall (a GC / loading hitch) with the jump pressed during it: the next frame catches up
    if (hitches.length && simT >= hitches[0].atS) { pendingHitch = hitches.shift(); busy(pendingHitch.ms); pressNow = true; }
    busy(frameWorkMs);
    if (!raf) {
      next += period;
      const fe = now();
      if (next < fe) { overruns++; next = fe; }
    }
  }
  path.close();
  const fi = stats(frameIntervals.slice(5));
  return {
    path: cfg.path, mode: cfg.mode, hz: Math.round(hz), periodMs: r2(period), windowMs: r2(windowMs), frameWorkMs: r2(frameWorkMs),
    durationS: cfg.durationS, ticks, frames, misses, late, failed, fallbacks, droppedSimMs: +droppedSimMs.toFixed(1), overruns,
    skippedFrames: raf ? skippedFrames : undefined,
    latencyUs: round(stats(lat), 1000),
    sharePct: round(stats(shares), 100, 2),
    catchup: { frames: catchupFrames, maxTicks, sharePct: round(stats(catchShares), 100, 2) },
    jumps, jumpViolations,
    dev: { cont: +dev.cont.toExponential(2), discrete: dev.discrete },
    clamped: ast.clamped,
    recoverMs: round(stats(recoverMs), 1, 3),
    hitches: hitchOut.length ? hitchOut : undefined,
    timerResUs,
    tickBatch: doBatch ? { calls: TICK_BATCH, perCallUs: round(stats(batchLat), 1000, 2) } : undefined,
    fps: fi ? +(1000 / fi.mean).toFixed(1) : 0,
    frameP99Ms: fi ? r2(fi.p99) : null,
  };
}

// ---- hot-loop call cost + startup ---------------------------------------------------------------
async function microRun(cfg) {
  const path = await makePath(cfg.path);
  const ref = loadJsCell(cellSource);
  const initial = ref.initialState();
  await sleepMs(100);
  const io = new Float64Array(SLOTS), snap = newSnapshot(), world = new World();
  const state = newState(initial), intent = newIntent(), ast = { clamped: 0 };
  const per = [], fuel = [];
  let simT = 0, fails = 0;
  const prep = () => { snapshotAt(simT, snap); fillIo(io, snap, world, state); simT += FIXED_DT; };
  const finish = (s) => {
    if (s === ST.OK && !accept(io, state, intent, ast)) world.apply(intent);
    else { fails++; defaultStep(io, ref); accept(io, state, intent, ast); world.apply(intent); }
  };
  if (path.kind === "sync") {
    const batch = 200;
    const one = () => { prep(); finish(path.step(io)); if (path.cell.lastFuel) fuel.push(path.cell.lastFuel); };
    for (let i = 0; i < 1000; i++) one();
    fuel.length = 0;
    const tEnd = now() + cfg.durationS * 1000;
    while (now() < tEnd) {
      const t0 = now();
      for (let i = 0; i < batch; i++) one();
      per.push((now() - t0) * 1000 / batch); // µs per tick (contract IO + call + output check)
    }
  } else {
    for (let i = 0; i < 100; i++) { prep(); finish(await path.step(io, now() + 50)); }
    const tEnd = now() + cfg.durationS * 1000;
    while (now() < tEnd) {
      prep();
      const t0 = now();
      const s = await path.step(io, t0 + 50);
      per.push((now() - t0) * 1000);
      finish(s);
    }
  }
  path.close();
  const s = stats(per), f = stats(fuel);
  return { path: cfg.path, kind: path.kind, calls: path.kind === "sync" ? s.n * 200 : s.n, fails, startup: path.startup,
    perCallUs: { p50: +s.p50.toFixed(3), p99: +s.p99.toFixed(3), max: +s.max.toFixed(3) },
    fuelPerStep: f ? { p50: f.p50, max: f.max, budget: cfg.path === "qjs" ? QJS_FUEL : AS_FUEL } : null };
}

// ---- limits: hang, allocation bomb, memory cap, reset after a trap, refused output ----------------
async function limitsRun(cfg) {
  const path = await makePath(cfg.path);
  const ref = loadJsCell(cellSource);
  const initial = ref.initialState();
  const io = new Float64Array(SLOTS);
  const fresh = () => { fillIo(io, snapshotAt(0.3, newSnapshot()), new World(), newState(initial)); return io; };
  const correct = () => path.step(fresh()) === ST.OK && deviation(io, ref).cont < 1e-9;
  for (let i = 0; i < 50; i++) path.step(fresh());
  const out = { path: cfg.path, reps: cfg.reps, startup: path.startup, fuel: cfg.path === "qjs" ? QJS_FUEL : AS_FUEL,
    capMiB: (cfg.path === "qjs" ? QJS_MAX_PAGES : AS_MAX_PAGES) / 16 };
  // 1. hang (infinite loop) and allocation bomb under the normal per-step fuel
  for (const [key, test] of [["hang", 1], ["alloc", 2]]) {
    const abortMs = [], recoverMs = [], hows = new Set();
    let stopped = 0, recovered = 0;
    for (let r = 0; r < cfg.reps; r++) {
      const t0 = now();
      const s = path.step(fresh(), test);
      abortMs.push(now() - t0);
      hows.add(path.cell.how);
      if (s !== ST.OK) stopped++;
      recoverMs.push(path.reset());
      if (correct()) recovered++;
    }
    out[key] = { stopped, recovered, how: [...hows].join("; "), abortMs: round(stats(abortMs), 1, 3), recoverMs: round(stats(recoverMs), 1, 3) };
  }
  out.nsPerFuel = +(out.hang.abortMs.p50 * 1e6 / out.fuel).toFixed(3);
  // 2. memory cap: the allocation bomb with practically unlimited fuel must stop at the cap
  {
    const t0 = now();
    const s = path.step(fresh(), 2, FUEL_MAX);
    const ms = now() - t0, mib = path.cell.memBytes() / 2 ** 20;
    const how = path.cell.how;
    const rec = path.reset();
    out.memCap = { stopped: s !== ST.OK, how, ms: r2(ms), peakMiB: r2(mib), held: mib <= out.capMiB, recoverMs: r2(rec), recovered: correct() };
  }
  // 3. hidden state + trap -> reset -> the next step equals the reference from the engine's state
  {
    const s = path.step(fresh(), 3);
    const rec = path.reset();
    out.stateReset = { trapped: s !== ST.OK, recoverMs: r2(rec), pass: s !== ST.OK && correct() };
  }
  // 4. a non-finite output is refused and nothing of it is accepted
  {
    const state = newState(initial), before = Float64Array.from(state);
    const s = path.step(fresh(), 4);
    const reason = s === ST.OK ? accept(io, state, newIntent(), { clamped: 0 }) : ST_NAME[s];
    out.badOutput = { refused: !!reason, reason, stateKept: state.every((v, k) => v === before[k]) };
  }
  path.close();
  return out;
}

self.onmessage = async (ev) => {
  if (ev.data.type === "frame") { onFrame(); return; }
  const { cfg } = ev.data;
  try {
    const r = cfg.kind === "micro" ? await microRun(cfg) : cfg.kind === "limits" ? await limitsRun(cfg) : await pacedRun(cfg);
    self.postMessage({ ok: true, result: r });
  } catch (e) {
    self.postMessage({ ok: false, error: String((e && e.stack) || e).slice(0, 600), cfg });
  }
};
