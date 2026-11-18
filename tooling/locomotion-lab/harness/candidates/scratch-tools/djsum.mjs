// Summary of harness/dj.ts --json outputs: per file, udt mean min..max width and mean of the air-jump metrics.
import * as fs from 'node:fs';
for (const f of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  const acc = {};
  for (const [k, r] of Object.entries(j.scenarios)) {
    const u = r.modes.udt; if (!u || !r.ref.air) continue;
    for (const [m, s] of Object.entries(u.metrics)) {
      if (!s) continue;
      const ref = r.ref.air[m];
      (acc[m] ??= { w: [], d: [] }).w.push(s.max - s.min);
      if (typeof ref === "number" && m !== "landT") acc[m].d.push(Math.abs(s.mean - ref));
    }
  }
  const T = j.totals.udt;
  console.log(`${f}: udt rises ${T.rises} max ${T.maxRise.toFixed(2)} | ${T.scOk}/${T.sc} ok + ${T.scEdge} edge, runs ${T.runsOk}+${T.runsEdge}/${T.runs}, err ${(T.err.reduce((a, b) => a + b, 0) / T.err.length).toFixed(2)}`);
  for (const [m, a] of Object.entries(acc)) console.log(`  ${m.padEnd(17)} width mean ${(a.w.reduce((x, y) => x + y, 0) / a.w.length).toFixed(3)} max ${Math.max(...a.w).toFixed(3)}${a.d.length ? ` | |mean - model| mean ${(a.d.reduce((x, y) => x + y, 0) / a.d.length).toFixed(3)} max ${Math.max(...a.d).toFixed(3)}` : ''}`);
}
