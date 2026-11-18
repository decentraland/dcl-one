// A separate worker hosting the movement cell (AssemblyScript build). Modes:
//  wait: sleeps in Atomics.wait for a request, notifies the reply (synchronous call via SAB)
//  spin: busy-polls the request slot (burns a core), engine spins on the reply
//  postmessage: classic async request/reply
import { asCell } from "./cells.js";
import { IN_COUNT, OUT_BASE } from "./layout.js";

self.onmessage = async (ev) => {
  const { type, base } = ev.data;
  if (type !== "init") return;
  const cell = await asCell(base);
  const mode = ev.data.mode;
  if (mode === "postmessage") {
    self.onmessage = (m) => {
      const out = cell.step(m.data.inp);
      self.postMessage({ seq: m.data.seq, out: Float64Array.from(out) });
    };
    self.postMessage({ ready: true });
    return;
  }
  const ctrl = new Int32Array(ev.data.ctrl);
  const data = new Float64Array(ev.data.data);
  const inp = new Float64Array(IN_COUNT);
  self.postMessage({ ready: true });
  let seen = 0;
  for (;;) {
    if (mode === "spin") {
      while (Atomics.load(ctrl, 0) === seen && Atomics.load(ctrl, 3) === 0) { /* spin */ }
    } else {
      Atomics.wait(ctrl, 0, seen);
    }
    if (Atomics.load(ctrl, 3) !== 0) break;
    const seq = Atomics.load(ctrl, 0);
    if (seq === seen) continue;
    seen = seq;
    for (let k = 0; k < IN_COUNT; k++) inp[k] = data[k];
    const out = cell.step(inp);
    for (let k = 0; k < 4; k++) data[OUT_BASE + k] = out[k];
    Atomics.store(ctrl, 1, seq);
    if (mode !== "spin") Atomics.notify(ctrl, 1);
  }
  self.postMessage({ stopped: true });
};
