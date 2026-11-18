// The async baseline (today's scene path): the plain JS cell (cell.js) in its own worker, one
// postMessage request/reply per tick. Replies { seq, status, out } with out = io[OUT_BASE, OUT_END).
import { loadJsCell, ST } from "./cells.js";
import { OUT_BASE, OUT_END } from "./layout.js";

self.onmessage = (ev) => {
  const cell = loadJsCell(ev.data.source);
  self.onmessage = (m) => {
    cell.io.set(m.data.io);
    let status = ST.OK;
    try { cell.step(); } catch { status = ST.ERROR; }
    self.postMessage({ seq: m.data.seq, status, out: cell.io.slice(OUT_BASE, OUT_END) });
  };
  self.postMessage({ ready: true });
};
