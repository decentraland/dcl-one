// Per-scenario before/after of two harness/dj.ts --json outputs (one mode): opening-class matches, strict, err.
import fs from 'node:fs'
const [a, b, mode = 'udt'] = process.argv.slice(2)
const A = JSON.parse(fs.readFileSync(a, 'utf8')).scenarios, B = JSON.parse(fs.readFileSync(b, 'utf8')).scenarios
const f = (x) => (x == null ? '-' : x.toFixed(1))
for (const k of Object.keys(B)) {
  const x = A[k]?.modes[mode], y = B[k].modes[mode]
  if (!x || !y) continue
  if (x.match === y.match && x.strict === y.strict && x.edgeRuns === y.edgeRuns && Math.abs((x.err ?? 0) - (y.err ?? 0)) < 0.05) continue
  console.log(`${k.padEnd(34)} open ${x.match}+${x.edgeRuns} -> ${y.match}+${y.edgeRuns} / ${y.runs}  strict ${x.strict} -> ${y.strict}  err ${f(x.err)} -> ${f(y.err)}`)
}
