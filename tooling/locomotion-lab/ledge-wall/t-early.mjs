import fs from 'node:fs'; import path from 'node:path';
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const [dir, lo, hi, want] = process.argv.slice(2);
for (const f of walk(dir)) {
  const L = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); const h = L[0], fr = L.filter((l) => l.type === 'frame');
  const top = /dj-/.test(h.scenario) ? 4.7 : +h.scenario.match(/-h([\d.]+)-/)[1]; const Y = (q) => q.pos[1]; const vy = (i) => (i > 0 ? (fr[i].pos[1] - fr[i - 1].pos[1]) / fr[i].dt : 0);
  const k = fr.findIndex((q) => Y(q) < top - 0.1); const lt = fr.findLastIndex((q, i) => (k < 0 || i <= k) && Y(q) > top - 0.01); const p = fr.findIndex((q, i) => i > 0 && q.in.jump && !fr[i - 1].in.jump); if (p < 0 || lt < 0) continue;
  const j = fr.findIndex((q, i) => i > p && vy(i) > 1); const dt = j >= 0 ? fr[j].t - fr[p].t : null; const d = fr[p].t - fr[lt].t;
  const out = dt == null ? 'none' : dt <= 0.12 ? 'coyote' : 'air';
  if (d > +lo && d < +hi && out === want) console.log(d.toFixed(3), path.relative(dir, f).split(path.sep).join('/'), 'press frame', p, 'lastTop', lt);
}
