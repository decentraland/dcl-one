// Stand-in for Bevy's engine worker (the app world runs in a dedicated worker on web, see
// REPORT.md). Runs a frame loop at a given pacing, a 50 Hz fixed-tick accumulator, and on every
// fixed tick calls the movement cell through the path under test.
import { SYNC_CELLS, asCell } from "./cells.js";
import { IN_COUNT, OUT_BASE, SLOTS, FIXED_DT, PARAMS } from "./layout.js";

const now = () => performance.now();
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = async (ms) => {
  if (ms <= 0) return;
  const r = Atomics.waitAsync(sleepCell, 0, 0, ms);
  if (r.async) await r.value;
};
// Yield one turn of the event loop (lets worker messages in) without timer clamping.
const yieldChan = new MessageChannel();
const yieldOnce = () => new Promise((r) => { yieldChan.port1.onmessage = r; yieldChan.port2.postMessage(0); });
// Wait until `target`. Timed waits (Atomics.wait / waitAsync / setTimeout with a timeout) oversleep
// by up to ~10 ms on this Windows box, which made 144 Hz pacing bimodal, so the sync paths spin;
// with `events` (the postMessage path) the loop polls the event loop instead.
async function sleepUntil(target, events) {
  if (events) { while (now() < target) await yieldOnce(); return; }
  while (now() < target) { /* spin */ }
}
const busy = (ms) => { const end = now() + ms; let x = 0; while (now() < end) x += Math.sqrt(x + 1); return x; };

function stats(arr) {
  if (!arr.length) return null;
  const s = Float64Array.from(arr).sort();
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  let sum = 0; for (const v of s) sum += v;
  return { n: s.length, mean: sum / s.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), p999: q(0.999), max: s[s.length - 1] };
}

// Deterministic input script, driven by simulation time so every path sees the same inputs.
const PHASES = [[0, 1], [0, 0], [1, 1], [0, 0], [-1, 0], [0, -1]];
function fillInput(inp, simT, state) {
  const [ax, az] = PHASES[Math.floor(simT / 0.6) % PHASES.length];
  inp[0] = ax; inp[1] = az; inp[2] = simT * 0.5;
  inp[3] = Math.floor(simT / 3) % 5 === 4 ? 0 : 1;
  inp[4] = Math.floor(simT / 1.7) % 2;
  inp[5] = FIXED_DT;
  inp[6] = state[0]; inp[7] = state[1]; inp[8] = state[2]; inp[9] = state[3];
  for (let k = 0; k < PARAMS.length; k++) inp[10 + k] = PARAMS[k];
}

// ---- paths -------------------------------------------------------------------------------
async function makePath(name, base, budgetMs) {
  if (SYNC_CELLS[name]) {
    const cell = await SYNC_CELLS[name](base);
    return { kind: "sync", step: (inp) => cell.step(inp), close() {} };
  }
  if (name === "sab-wait" || name === "sab-spin") {
    const mode = name === "sab-wait" ? "wait" : "spin";
    const ctrlBuf = new SharedArrayBuffer(64), dataBuf = new SharedArrayBuffer(SLOTS * 8);
    const ctrl = new Int32Array(ctrlBuf), data = new Float64Array(dataBuf);
    const w = new Worker(new URL("./cell-worker.js", import.meta.url), { type: "module" });
    await new Promise((res) => { w.onmessage = (m) => m.data.ready && res(); w.postMessage({ type: "init", base, mode, ctrl: ctrlBuf, data: dataBuf }); });
    let seq = 0;
    const out = new Float64Array(4);
    return {
      kind: "sab",
      // returns null on a deadline miss (caller keeps the stale velocity)
      step(inp) {
        for (let k = 0; k < IN_COUNT; k++) data[k] = inp[k];
        const s = ++seq;
        Atomics.store(ctrl, 0, s);
        if (mode === "wait") Atomics.notify(ctrl, 0);
        const deadline = now() + budgetMs;
        for (;;) {
          const cur = Atomics.load(ctrl, 1);
          if (cur === s) break;
          const rem = deadline - now();
          if (rem <= 0) return null;
          if (mode === "wait") Atomics.wait(ctrl, 1, cur, rem);
        }
        for (let k = 0; k < 4; k++) out[k] = data[OUT_BASE + k];
        return out;
      },
      close() { Atomics.store(ctrl, 3, 1); Atomics.store(ctrl, 0, ++seq); Atomics.notify(ctrl, 0); setTimeout(() => w.terminate(), 50); },
    };
  }
  if (name === "postmessage") {
    const w = new Worker(new URL("./cell-worker.js", import.meta.url), { type: "module" });
    await new Promise((res) => { w.onmessage = (m) => m.data.ready && res(); w.postMessage({ type: "init", base, mode: "postmessage" }); });
    const pending = new Map();
    const rtts = [];
    w.onmessage = (m) => {
      const p = pending.get(m.data.seq);
      if (!p) return;
      pending.delete(m.data.seq);
      const rtt = now() - p.t0;
      rtts.push(rtt);
      p.resolve(m.data.out);
    };
    let seq = 0;
    return {
      kind: "async", rtts,
      // resolves with the reply, or null if it did not arrive by `deadline` (performance.now ms)
      async step(inp, deadline) {
        const s = ++seq;
        let resolve;
        const reply = new Promise((r) => (resolve = r));
        pending.set(s, { t0: now(), resolve });
        w.postMessage({ seq: s, inp: Float64Array.from(inp) });
        let got = null;
        reply.then((r) => (got = r));
        while (got === null) {
          if (now() > deadline) return null;
          await yieldOnce();
        }
        return got;
      },
      close() { setTimeout(() => w.terminate(), 50); },
    };
  }
  throw new Error(`unknown path ${name}`);
}

// ---- load ----------------------------------------------------------------------------------
function startLoad(n) {
  const stopBuf = new SharedArrayBuffer(4);
  const ws = [];
  for (let i = 0; i < n; i++) {
    const w = new Worker(new URL("./load-worker.js", import.meta.url));
    w.postMessage({ stop: stopBuf });
    ws.push(w);
  }
  return () => { Atomics.store(new Int32Array(stopBuf), 0, 1); setTimeout(() => ws.forEach((w) => w.terminate()), 100); };
}

// ---- paced run -----------------------------------------------------------------------------
async function pacedRun(cfg, base) {
  const path = await makePath(cfg.path, base, cfg.budgetMs);
  const stopLoad = startLoad(cfg.load || 0);
  await sleepMs(300); // let workers settle
  const raf = cfg.pacing === "raf";
  if (raf && typeof self.requestAnimationFrame !== "function") throw new Error("no requestAnimationFrame in worker");
  const period = raf ? 1000 / 144 : 1000 / cfg.pacing;
  const inp = new Float64Array(IN_COUNT);
  const state = new Float64Array(4);
  const lat = [], frameIntervals = [];
  let misses = 0, ticks = 0, overruns = 0, droppedTicks = 0;
  let over = { "0.05": 0, "0.1": 0, "0.5": 0, "1": 0 };
  let simT = 0, acc = 0;
  let t = now(), last = t, prevFrame = t;
  const tEnd = t + cfg.durationS * 1000;
  let next = t + period;
  while (now() < tEnd) {
    if (raf) await new Promise((r) => self.requestAnimationFrame(r));
    else {
      await sleepUntil(next, path.kind === "async");
    }
    const fs = now();
    frameIntervals.push(fs - prevFrame); prevFrame = fs;
    acc += (fs - last) / 1000; last = fs;
    let n = 0;
    while (acc >= FIXED_DT && n < 4) {
      acc -= FIXED_DT; n++;
      fillInput(inp, simT, state);
      simT += FIXED_DT;
      ticks++;
      let out, dt;
      if (path.kind === "async") {
        const deadline = fs + Math.max(0.5, period - cfg.frameWorkMs);
        const t0 = now();
        out = await path.step(inp, deadline);
        dt = now() - t0;
      } else {
        const t0 = now();
        out = path.step(inp);
        dt = now() - t0;
      }
      lat.push(dt);
      for (const k in over) if (dt > +k) over[k]++;
      if (out) { state[0] = out[0]; state[1] = out[1]; state[2] = out[2]; state[3] = out[3]; }
      else misses++;
    }
    if (acc >= FIXED_DT) { droppedTicks += Math.floor(acc / FIXED_DT); acc %= FIXED_DT; }
    busy(cfg.frameWorkMs);
    if (!raf) {
      next += period;
      const fe = now();
      if (next < fe) { overruns++; next = fe; }
    }
  }
  path.close(); stopLoad();
  const fi = stats(frameIntervals.slice(5));
  return {
    ...cfg, ticks, misses, droppedTicks, overruns, over,
    latencyMs: stats(lat),
    rttMs: path.rtts ? stats(path.rtts) : null,
    frameMs: fi, fps: fi ? 1000 / fi.mean : 0,
    checksum: +(Math.abs(state[0]) + Math.abs(state[1]) + Math.abs(state[2]) + state[3]).toFixed(6),
  };
}

// ---- unpaced microbench ------------------------------------------------------------------
async function microRun(cfg, base) {
  const path = await makePath(cfg.path, base, 50);
  const stopLoad = startLoad(cfg.load || 0);
  await sleepMs(300);
  const inp = new Float64Array(IN_COUNT);
  const state = new Float64Array(4);
  const per = [];
  let simT = 0;
  const one = async () => {
    fillInput(inp, simT, state); simT += FIXED_DT;
    const out = path.kind === "async" ? await path.step(inp, now() + 50) : path.step(inp);
    if (out) state.set(out);
  };
  if (path.kind === "sync") {
    // batches of 1000 calls: per-call mean in microseconds (timer resolution is ~5 us)
    for (let w = 0; w < 20; w++) for (let i = 0; i < 1000; i++) await one();
    for (let b = 0; b < cfg.batches; b++) {
      const t0 = now();
      for (let i = 0; i < 1000; i++) { fillInput(inp, simT, state); simT += FIXED_DT; const o = path.step(inp); state.set(o); }
      per.push((now() - t0)); // ms per 1000 calls == us per call
    }
  } else {
    for (let i = 0; i < 200; i++) await one();
    for (let i = 0; i < cfg.calls; i++) { const t0 = now(); await one(); per.push((now() - t0) * 1000); }
  }
  path.close(); stopLoad();
  return { ...cfg, perCallUs: stats(per) };
}

self.onmessage = async (ev) => {
  const { cfg, base } = ev.data;
  try {
    const r = cfg.micro ? await microRun(cfg, base) : await pacedRun(cfg, base);
    self.postMessage({ ok: true, result: r });
  } catch (e) {
    self.postMessage({ ok: false, error: String(e && e.stack || e), cfg });
  }
};
