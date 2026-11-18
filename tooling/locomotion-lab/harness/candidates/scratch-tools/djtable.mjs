// Markdown table of harness/dj.ts --json output: scenario, rules-model classes, ideal classes, udt sweep match, air-jump
// numbers (model | ideal | udt min..max).
import * as fs from 'node:fs';
const f2 = (x) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(2));
for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log('| scenario | model (rules) | scratch-h ideal | udt sweep: opening class = model | hover s | apex2 m | apex2 above launch m | err ideal / udt |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const [k, r] of Object.entries(j.scenarios)) {
    const m = r.ref.presses.map((p) => p.cls).join(' ') + (r.ref.edge ? ' (EDGE)' : '');
    const id = r.modes.ideal, u = r.modes.udt;
    const ic = id ? id.presses.map((p) => p.cls).join(' ') : '-';
    const um = u ? `${u.match}/${u.runs}${u.edgeRuns ? ` +${u.edgeRuns} edge` : ''}` : '-';
    const ra = r.ref.air, ia = id?.air;
    const rng = (key) => { const s = u?.metrics?.[key]; return s ? `${f2(s.min)}..${f2(s.max)}` : '-'; };
    const cell = (key) => (ra ? `${f2(ra[key])} / ${f2(ia?.[key])} / ${rng(key)}` : '-');
    console.log(`| ${k} | ${m} | ${ic} | ${um} | ${cell('hover')} | ${cell('apex2')} | ${cell('apex2AboveLaunch')} | ${f2(id?.err != null ? id.err : null)} / ${u?.err != null ? u.err.toFixed(1) : '-'} |`.replace('| 0.00 / ', '| ').replace(/\| - \/ - \|$/, '| - |'));
  }
  console.log('');
}
