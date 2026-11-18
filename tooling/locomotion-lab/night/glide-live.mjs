// Live glide: Unity traces vs Bevy live traces. Per scenario, per repeat: prop transitions (o opening, G gliding,
// c closing, x closed) with times, first landing after the first opening, horizontal speed mean while gliding.
// node night/glide-live.mjs <unity dir> <bevy dir>
import fs from 'node:fs'; import path from 'node:path';
const [ud, bd] = process.argv.slice(2);
const load = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.type === 'frame');
const glide = (fr) => fr.extra?.glide ?? fr.extra?.locomotion?.glide;
const code = { closed: 'x', opening: 'o', gliding: 'G', closing: 'c' };
function ev(frames) {
  const out = []; let prev = 'closed', opened = -1, land = null; const gs = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i], g = glide(f) ?? 'closed';
    if (g !== prev) { out.push(`${code[g] ?? g}${f.t.toFixed(2)}`); if (g === 'opening' && opened < 0) opened = i; prev = g; }
    if (g === 'gliding' && i > 0) gs.push(Math.hypot(f.pos[0] - frames[i - 1].pos[0], f.pos[2] - frames[i - 1].pos[2]) / f.dt);
    if (opened >= 0 && land == null && f.grounded && i > opened && !frames[i - 1].grounded) land = f.t;
  }
  const hs = gs.length ? gs.reduce((a, b) => a + b, 0) / gs.length : null;
  return { seq: out.join(' '), land, hs };
}
const ids = [...new Set(fs.readdirSync(ud).map((f) => f.replace(/__fps.*/, '')))].sort();
let sameSeq = 0, n = 0; const dl = [];
for (const id of ids) {
  const u = fs.readdirSync(ud).filter((f) => f.startsWith(id + '__')).map((f) => ev(load(path.join(ud, f))));
  const b = fs.readdirSync(bd).filter((f) => f.startsWith(id + '__')).map((f) => ev(load(path.join(bd, f))));
  const shape = (s) => s.seq.replace(/[\d.]+/g, '');
  const ok = b.every((x) => u.some((y) => shape(y) === shape(x)));
  n++; if (ok) sameSeq++;
  const ul = u.map((x) => x.land).filter((x) => x != null), bl = b.map((x) => x.land).filter((x) => x != null);
  if (ul.length && bl.length) dl.push(Math.abs(bl.reduce((a, c) => a + c) / bl.length - ul.reduce((a, c) => a + c) / ul.length));
  console.log(`${ok ? 'M' : 'D'} ${id}`);
  for (const x of u) console.log(`   U ${x.seq.padEnd(48)} land ${x.land?.toFixed(2) ?? '-'} glideHs ${x.hs?.toFixed(2) ?? '-'}`);
  for (const x of b) console.log(`   B ${x.seq.padEnd(48)} land ${x.land?.toFixed(2) ?? '-'} glideHs ${x.hs?.toFixed(2) ?? '-'}`);
}
dl.sort((a, b) => a - b);
console.log(`prop sequence same as Unity: ${sameSeq}/${n}; |mean landing diff| median ${dl[dl.length >> 1]?.toFixed(3)} max ${dl[dl.length - 1]?.toFixed(3)} s`);
