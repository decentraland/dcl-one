const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// ft2f item 0: two harness runs of the same traces (ft2f/sim/<A>, ft2f/sim/<B>): verdict flips (stairs-slopes and
// ledge-wall score files ft2f-<A>/ft2f-<B>) and per-trace position difference (x, y), by suite and class.
// node ft2f/cmp.mjs <A> <B> [suites]  -> stdout
import fs from 'node:fs';
import path from 'node:path';
const ROOT = LAB;
const [A, B, suitesArg] = process.argv.slice(2);
const suites = (suitesArg ?? 'stairs,slopes,ledge,wall').split(',');
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.jsonl') ? [path.join(d, e.name)] : [])) : []);
const load = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'frame');
const vj = (dir, tag) => { const f = `${ROOT}/${dir}/out/verdicts-ft2f-${tag}.json`; return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}; };
const v = (x) => (typeof x === 'string' ? x : x?.v);
const q = (X, p) => { const s = [...X].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const f3 = (x) => (Number.isFinite(x) ? x.toFixed(3) : '-');

// position difference per class (suite + the scenario's lane/gait class)
const cls = (suite, id) => {
  if (suite === 'stairs') return `stairs ${/-up-/.test(id) ? 'up' : 'down'} ${/-walk/.test(id) ? 'walk' : 'jog/run'}`;
  if (suite === 'slopes') { const a = +(/-a(\d+)-/.exec(id)?.[1] ?? 0); const k = /-up-/.test(id) ? 'up' : /stand/.test(id) ? 'stand' : /-down-/.test(id) ? 'down' : /across/.test(id) ? 'across' : /jump/.test(id) ? 'jump' : 'S'; return `slopes ${k} ${a <= 46 ? '<=46' : '>=47'}`; }
  if (suite === 'ledge') return `ledge ${/stand/.test(id) ? 'place' : /release/.test(id) ? 'release' : /coyote|press|dj-/.test(id) ? 'press' : 'walkoff'}`;
  if (suite === 'wall') return `wall ${/^ctl-/.test(id) ? 'control' : 'wall'}`;
  return suite;
};
const rows = new Map();
for (const suite of suites) {
  for (const fa of walk(`${ROOT}/ft2f/sim/${A}/${suite}`).sort()) {
    const rel = path.relative(`${ROOT}/ft2f/sim/${A}`, fa).split(path.sep).join('/');
    const fb = `${ROOT}/ft2f/sim/${B}/${rel}`;
    if (!fs.existsSync(fb)) continue;
    const SA = load(fa), SB = load(fb);
    const n = Math.min(SA.length, SB.length);
    let s = 0, mx = 0;
    for (let i = 0; i < n; i++) { const d = Math.hypot(SA[i].pos[0] - SB[i].pos[0], SA[i].pos[1] - SB[i].pos[1]); s += d * d; mx = Math.max(mx, d); }
    const id = path.basename(rel).replace(/__fps.*/, '');
    const c = cls(suite, id);
    if (!rows.has(c)) rows.set(c, []);
    rows.get(c).push({ rel, rms: Math.sqrt(s / n), mx, end: Math.hypot(SA[n - 1].pos[0] - SB[n - 1].pos[0], SA[n - 1].pos[1] - SB[n - 1].pos[1]) });
  }
}
console.log(`position ${A} vs ${B} (x,y), per class: traces, rms median / max, max frame diff median / max, end diff max`);
for (const [c, R] of [...rows].sort()) {
  console.log(`  ${c.padEnd(22)} ${String(R.length).padStart(3)}  rms ${f3(q(R.map((r) => r.rms), 0.5))} / ${f3(Math.max(...R.map((r) => r.rms)))}  max ${f3(q(R.map((r) => r.mx), 0.5))} / ${f3(Math.max(...R.map((r) => r.mx)))}  end ${f3(Math.max(...R.map((r) => r.end)))}`);
}
const all = [...rows.values()].flat();
console.log(`  ${'all'.padEnd(22)} ${String(all.length).padStart(3)}  rms ${f3(q(all.map((r) => r.rms), 0.5))} / ${f3(Math.max(...all.map((r) => r.rms)))}  max ${f3(q(all.map((r) => r.mx), 0.5))} / ${f3(Math.max(...all.map((r) => r.mx)))}`);
console.log('largest 8 by max frame diff:');
for (const r of [...all].sort((a, b) => b.mx - a.mx).slice(0, 8)) console.log(`  ${r.rel.padEnd(60)} rms ${f3(r.rms)} max ${f3(r.mx)} end ${f3(r.end)}`);

console.log('verdict flips:');
for (const dir of ['stairs-slopes', 'ledge-wall']) {
  const VA = vj(dir, A), VB = vj(dir, B);
  for (const id of Object.keys(VA)) {
    if (!suites.some((s) => (s === 'stairs' && /^stairs/.test(id)) || (s === 'slopes' && /^slope/.test(id)) || (s === 'ledge' && /^(edge|ledge|dj-)/.test(id)) || (s === 'wall' && /^(wall|ctl)/.test(id)))) continue;
    if (dir === 'ledge-wall' && /^(stairs|slope)/.test(id)) continue;
    if (v(VA[id]) !== v(VB[id])) console.log(`  ${id.padEnd(40)} ${v(VA[id])} -> ${v(VB[id])}${VA[id]?.cls ? ` (${VA[id].cls})` : ''}`);
  }
}

// response: frames from the first movement input to the first frame that moves (> 1 mm horizontally), and from the
// first jump press to the first frame rising faster than 1 m/s; mean over traces, in frames and seconds
const lat = (S) => {
  const fi = S.findIndex((f) => f.in.fwd || f.in.right);
  const mv = fi < 0 ? -1 : S.findIndex((f, i) => i > fi && Math.hypot(f.pos[0] - S[i - 1].pos[0], f.pos[2] - S[i - 1].pos[2]) > 1e-3);
  const ji = S.findIndex((f, i) => f.in.jump && (i === 0 || !S[i - 1].in.jump));
  const up = ji < 0 ? -1 : S.findIndex((f, i) => i > ji && (f.pos[1] - S[i - 1].pos[1]) / f.dt > 1);
  return { move: mv >= 0 ? [mv - fi, S[mv].t - S[fi].t] : null, jump: up >= 0 ? [up - ji, S[up].t - S[ji].t] : null };
};
const acc = { [A]: { move: [], jump: [] }, [B]: { move: [], jump: [] } };
for (const suite of suites) for (const L of [A, B]) for (const f of walk(`${ROOT}/ft2f/sim/${L}/${suite}`)) {
  const l = lat(load(f));
  if (l.move) acc[L].move.push(l.move); if (l.jump) acc[L].jump.push(l.jump);
}
const mean = (X, k) => X.reduce((a, b) => a + b[k], 0) / Math.max(1, X.length);
console.log('response (mean frames / s):');
for (const L of [A, B]) console.log(`  ${L.padEnd(16)} first move ${mean(acc[L].move, 0).toFixed(2)} / ${mean(acc[L].move, 1).toFixed(3)} (n ${acc[L].move.length})   jump rise ${mean(acc[L].jump, 0).toFixed(2)} / ${mean(acc[L].jump, 1).toFixed(3)} (n ${acc[L].jump.length})`);
