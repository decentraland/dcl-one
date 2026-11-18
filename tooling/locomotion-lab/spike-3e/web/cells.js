// Synchronous cell runtimes: each exposes step(inputs Float64Array[17]) -> Float64Array[4].
import { IN_COUNT, OUT_BASE } from "./layout.js";

const fetchBytes = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());

export async function asCell(base) {
  const { instance } = await WebAssembly.instantiate(await fetchBytes(`${base}/build/movement.as.wasm`), {});
  const e = instance.exports;
  const ptr = e.ioPtr();
  let io = new Float64Array(e.memory.buffer, ptr, 24);
  const out = new Float64Array(4);
  return {
    step(inp) {
      if (io.buffer !== e.memory.buffer) io = new Float64Array(e.memory.buffer, ptr, 24);
      io.set(inp);
      e.step();
      out[0] = io[OUT_BASE]; out[1] = io[OUT_BASE + 1]; out[2] = io[OUT_BASE + 2]; out[3] = io[OUT_BASE + 3];
      return out;
    },
  };
}

export async function porfCell(base) {
  const { instance } = await WebAssembly.instantiate(await fetchBytes(`${base}/build/movement.porf.wasm`), {});
  const e = instance.exports;
  const args = new Array(4 + IN_COUNT * 2).fill(0);
  for (let k = 0; k < IN_COUNT; k++) args[4 + 2 * k + 1] = 1; // Porffor type tag: number
  const out = new Float64Array(4);
  return {
    step(inp) {
      for (let k = 0; k < IN_COUNT; k++) args[4 + 2 * k] = inp[k];
      out[0] = e.step(...args)[0];
      out[1] = e.getVelY(0, 0, 0, 0)[0];
      out[2] = e.getVelZ(0, 0, 0, 0)[0];
      out[3] = e.getYaw(0, 0, 0, 0)[0];
      return out;
    },
  };
}

export async function jsCell(base) {
  const m = await import(`${base}/build/movement.plain.js`);
  const out = new Float64Array(4);
  return {
    step(i) {
      out[0] = m.step(i[0], i[1], i[2], i[3], i[4], i[5], i[6], i[7], i[8], i[9], i[10], i[11], i[12], i[13], i[14], i[15], i[16]);
      out[1] = m.getVelY(); out[2] = m.getVelZ(); out[3] = m.getYaw();
      return out;
    },
  };
}

export async function qjsCell(base) {
  const { createQuickJsCell } = await import(`${base}/build/qjs-cell.js`);
  const src = await (await fetch(`${base}/build/movement.plain.js`)).text();
  const cell = await createQuickJsCell(src);
  return { step: (inp) => cell.step(Array.from(inp)) };
}

export const SYNC_CELLS = { js: jsCell, as: asCell, porf: porfCell, qjs: qjsCell };
