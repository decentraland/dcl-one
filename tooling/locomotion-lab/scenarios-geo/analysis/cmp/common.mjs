// Unity vs Bevy comparison helpers: load both clients' traces of one suite, grouped by scenario id.
import { ROOT, walk, load, OUT } from '../lib.mjs';
import fs from 'node:fs';
export const TRU = `${ROOT}/traces/geo-unity`, TRB = `${ROOT}/traces/geo-bevy`;
export function loadClient(c, suite) {
  const base = c === 'unity' ? TRU : TRB;
  const trs = walk(`${base}/${suite}`).filter((f) => !/\/_bad/.test(f)).map(load);
  for (const t of trs) if (t.header?.client === 'bevy') for (const f of t.frames) { f.extra.vel_gravity_y ??= f.vel[1]; }
  return trs;
}
export function both(suite) {
  const U = loadClient('unity', suite), B = loadClient('bevy', suite);
  const ids = [...new Set([...U, ...B].map((t) => t.id))].sort();
  return ids.map((id) => ({ id, U: U.filter((t) => t.id === id).sort((a, b) => a.rep - b.rep), B: B.filter((t) => t.id === id).sort((a, b) => a.rep - b.rep) }));
}
export const r = (x, d = 2) => (x == null || Number.isNaN(x) ? '-' : Number(x).toFixed(d));
export const join = (arr, d = 2) => (arr.length ? arr.map((x) => (typeof x === 'number' ? r(x, d) : x ?? '-')).join('/') : 'n/a');
export function save(name, text) { fs.mkdirSync(`${OUT}/cmp`, { recursive: true }); fs.writeFileSync(`${OUT}/cmp/${name}`, text); console.log(text); }
export const held = (f) => !!(f.in.fwd || f.in.right);
export const firstIdx = (fr, from, pred) => { for (let i = from; i < fr.length; i++) if (pred(fr[i], i)) return i; return -1; };
