const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// node g4x/table.mjs <variant,...>: metrics of each g4x variant (regall outputs under tag g4x-<variant>) against the
// Unity references the tools carry. Markdown on stdout.
import fs from 'node:fs';
const R = LAB + '/';
const vs = (process.argv[2] ?? 'head,opt1,opt1b,opt2-g10,opt2-g20,opt2-g40').split(',');
const rd = (p) => fs.readFileSync(R + p, 'utf8');
const f2 = (x) => (x == null || Number.isNaN(x) ? '–' : x.toFixed(3));
const f3 = (x) => (x == null || Number.isNaN(x) ? '–' : x.toFixed(3));
const rows = [];
const row = (name, unity, vals, fmt = f2) => rows.push([name, fmt(unity), ...vals.map(fmt)]);

// single jumps: harness/jump.ts, udt mode (Unity frame times and input), first jump
const J = Object.fromEntries(vs.map((v) => [v, JSON.parse(rd(`ledge-wall/reg/g4x-${v}/jump.json`))]));
const j1 = (v, sc) => J[v].table[sc]?.[`${v}/udt`]?.jumps?.[0];
const ju = (sc) => J[vs[0]].unity[sc]?.jumps?.[0];
const JS = [
  ['tap, standing', 'jump-stand-tap0.1'], ['held 0.5 s, standing', 'jump-stand-hold0.5'],
  ['tap, jog', 'jump-jog-W-tap0.1'], ['held 0.5 s, jog', 'jump-jog-W-hold0.5'],
  ['tap, run', 'jump-run-W-tap0.1'], ['held 0.5 s, run', 'jump-run-W-hold0.5'],
];
for (const [name, sc] of JS) {
  row(`${name}: apex m`, ju(sc)?.apex, vs.map((v) => j1(v, sc)?.apex));
  row(`${name}: time to apex s`, ju(sc)?.apexT, vs.map((v) => j1(v, sc)?.apexT));
  row(`${name}: airtime s`, ju(sc)?.airtime, vs.map((v) => j1(v, sc)?.airtime));
}
row('jump suite score (62 scenarios, lower = closer)', null, vs.map((v) => J[v].scores[`${v}/udt`].score), (x) => (x == null ? '0 = Unity' : x.toFixed(1)));

// air jump: harness/dj.ts ideal mode
const D = Object.fromEntries(vs.map((v) => [v, JSON.parse(rd(`ledge-wall/reg/g4x-${v}/dj.json`))]));
const DS = [['air jump, tapped', 'dj-stand-tap-2nd0.35'], ['air jump, held', 'dj-stand-hold-2nd0.60-hold0.5']];
for (const [name, sc] of DS) {
  const u = D[vs[0]].scenarios[sc].unity.air;
  const m = (v) => D[v].scenarios[sc].modes.ideal.air ?? {}; // none: no air jump took place
  row(`${name}: rise above launch m`, u.apex2AboveLaunch, vs.map((v) => m(v).apex2AboveLaunch));
  row(`${name}: launch to apex s`, u.apex2T, vs.map((v) => m(v).apex2T));
}
const line = (txt, re) => { const m = txt.match(re); return m ? m.slice(1) : []; };
for (const [label, file] of [['air jump suite', 'dj.txt'], ['glide suite', null], ['air jump off', null]]) {
  const txt = (v) => (file ? rd(`ledge-wall/reg/g4x-${v}/${file}`) : rd(`g4x/out/${v}/${label === 'glide suite' ? 'glide' : 'djoff'}.txt`));
  const ideal = (v) => line(txt(v), /ideal: opening class = Unity in (\d+)\/(\d+).*?air-jump err ([\d.\-]+)/);
  rows.push([`${label}: outcome = Unity (scenarios)`, 'all', ...vs.map((v) => ideal(v).slice(0, 2).join('/'))]);
  if (label !== 'air jump off') rows.push([`${label}: air-jump error (100 x mean, Unity noise ~3)`, '–', ...vs.map((v) => ideal(v)[2] ?? '–')]);
}

// ledge walk-offs and hard landings: geometry replay scores against Unity traces
const lw = (v) => rd(`ledge-wall/out/score-ft2f-g4x-${v}-replay.txt`);
const walk = (txt, sc) => {
  const ls = txt.split('\n'); const i = ls.findIndex((l) => l.startsWith(sc + ' '));
  if (i < 0) return [];
  const cols = (l) => l.trim().split(/\s+/);
  const u = cols(ls[i]), b = cols(ls[i + 1]);
  const mean = (s) => s.split('/').map(Number).reduce((a, x) => a + x, 0) / 2;
  return [mean(u[5]), mean(b[4])];
};
for (const h of ['1', '3', '10']) {
  const sc = `ledge-h${h}-jog-walkoff`;
  row(`walk off a ${h} m ledge (jog): airtime s`, walk(lw(vs[0]), sc)[0], vs.map((v) => walk(lw(v), sc)[1]));
}
const counts = (v) => (lw(v).split('== counts')[1] ?? '').split('\n').slice(1, 7).map((l) => l.trim().replace(/\s+/g, ' ')).join('; ');
rows.push(['ledge/wall match counts', 'all', ...vs.map((v) => counts(v).replace(/; ?$/, ''))]);
const hl = (v) => rd(`ft2f/out/hardland-ft2f-g4x-${v}-replay.txt`);
const hlrow = (txt, sc) => {
  const l = txt.split('\n').find((x) => x.startsWith(sc + ' '));
  if (!l) return [];
  const c = l.trim().split(/\s+/);
  const mean = (s) => s.split('/').map(Number).reduce((a, x) => a + x, 0) / 2;
  return [mean(c[c.length - 2]), mean(c[c.length - 1]), c[4], c[5]];
};
for (const sc of ['hl-h10-jog-walkoff-hold', 'hl-h4.7-run-edgejump-airjump', 'hl-h4.7-jog-edgejump-airjump']) {
  row(`${sc}: landing time s`, hlrow(hl(vs[0]), sc)[0], vs.map((v) => hlrow(hl(v), sc)[1]));
  rows.push([`${sc}: stunned (2 runs)`, hlrow(hl(vs[0]), sc)[2], ...vs.map((v) => hlrow(hl(v), sc)[3])]);
}
rows.push(['hard landing: match with Unity', '13', ...vs.map((v) => hl(v).match(/^match (\S+)/m)?.[1] ?? '–')]);

console.log(`| metric | Unity | ${vs.join(' | ')} |`);
console.log(`|---|---|${vs.map(() => '---').join('|')}|`);
for (const r of rows) console.log(`| ${r.join(' | ')} |`);
