const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Hard landing / stun: Unity (traces/geo-unity) vs any Bevy-format root. Metrics = scenarios-geo/analysis/cmp/hardland.mjs run().
// Verdict M: every Bevy run's stun flag is among Unity's and, when stunned, the mean zero span is within 0.05 s of Unity's.
// node live-check/hardland.mjs <bevy root rel. to locomotion> <tag>  -> live-check/out/hardland-<tag>.txt / .json
import fs from 'node:fs';
import { walk, load } from '../scenarios-geo/analysis/lib.mjs';
const ROOT = LAB;
const [broot, tag] = process.argv.slice(2);
const gaitSpeed = (id) => (/-run-/.test(id) ? 10 : /-walk-/.test(id) ? 1.5 : 8);
function run(t) {
  const fr = t.frames;
  let lastG = 0, land = -1;
  for (let i = 1; i < fr.length; i++) if (fr[i].grounded) { if (!fr[i - 1].grounded && fr[i].pos[1] < 0.3) { land = i; break; } lastG = i; }
  if (land < 0) return null;
  const top = Math.max(...fr.slice(lastG, land).map((f) => f.pos[1]));
  const L = fr[land];
  let z0 = -1; for (let i = land; i < fr.length && fr[i].t - L.t < 0.35; i++) if (fr[i].mv < 0.01) { z0 = i; break; }
  let z1 = -1; if (z0 >= 0) for (let i = z0; i < fr.length; i++) if (fr[i].mv > 0.01) { z1 = i; break; }
  const zeroLen = z0 >= 0 ? (z1 >= 0 ? fr[z1].t : fr[fr.length - 1].t) - fr[z0].t : 0;
  const stun = zeroLen > 0.3 && fr.slice(z0, z1 < 0 ? fr.length : z1).some((f) => f.in.fwd);
  const sp01 = stun ? fr.find((f) => f.t >= (z1 >= 0 ? fr[z1].t : Infinity) + 0.1)?.mv : null;
  return { drop: top - L.pos[1], land: L.t, stun, zeroLen: stun ? zeroLen : 0, sp0: stun && z1 >= 0 ? fr[z1].mv : null, sp01, target: gaitSpeed(t.id) };
}
const group = (root) => { const m = new Map(); for (const f of walk(`${ROOT}/${root}/hard-landing`).filter((f) => !/\/_bad/.test(f))) { const t = load(f); if (!m.has(t.id)) m.set(t.id, []); m.get(t.id).push(t); } for (const A of m.values()) A.sort((a, b) => a.rep - b.rep); return m; };
const U = group('traces/geo-unity'), B = group(broot);
const f2 = (x) => (x == null || Number.isNaN(x) ? '-' : (+x).toFixed(2));
const mean = (A) => A.reduce((a, b) => a + b, 0) / A.length;
let out = `Hard landing: Unity vs ${broot} (${tag}). drop m / stun y-n / zero span s / speed at motion, +0.1 s\nscenario                          v  U drop       B drop       U stun   B stun   U zero     B zero     U sp0       B sp0       U land      B land\n`;
const verdicts = {}; let m = 0;
for (const id of [...U.keys()].sort()) {
  const ur = U.get(id).map(run).filter(Boolean), br = (B.get(id) ?? []).map(run).filter(Boolean);
  if (!br.length) continue;
  const us = new Set(ur.map((x) => x.stun));
  let v = br.every((x) => us.has(x.stun)) ? 'M' : 'D';
  if (v === 'M' && br.some((x) => x.stun) && ur.some((x) => x.stun) && Math.abs(mean(br.map((x) => x.zeroLen)) - mean(ur.filter((x) => x.stun).map((x) => x.zeroLen))) > 0.05) v = 'D';
  verdicts[id] = v; if (v === 'M') m++;
  const j = (A, k) => A.map((x) => (typeof x[k] === 'boolean' ? (x[k] ? 'yes' : 'no') : f2(x[k]))).join('/');
  out += `${id.padEnd(34)}${v}  ${j(ur, 'drop').padEnd(11)}  ${j(br, 'drop').padEnd(11)}  ${j(ur, 'stun').padEnd(7)}  ${j(br, 'stun').padEnd(7)}  ${j(ur, 'zeroLen').padEnd(9)}  ${j(br, 'zeroLen').padEnd(9)}  ${j(ur, 'sp0').padEnd(10)}  ${j(br, 'sp0').padEnd(10)}  ${j(ur, 'land').padEnd(10)}  ${j(br, 'land')}\n`;
}
out += `\nmatch ${m}/${Object.keys(verdicts).length}\n`;
fs.mkdirSync(`${ROOT}/ft2f/out`, { recursive: true });
fs.writeFileSync(`${ROOT}/ft2f/out/hardland-${tag}.txt`, out);
fs.writeFileSync(`${ROOT}/ft2f/out/hardland-verdicts-${tag}.json`, JSON.stringify(verdicts, null, 1));
console.log(out);
