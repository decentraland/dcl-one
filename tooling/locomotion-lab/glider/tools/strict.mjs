// Per-scenario strict-class summary from a harness/dj.ts --json output: scenarios where some run's strict classes are
// not among the Unity repeats'. Usage: node strict.mjs <json> [mode]
import fs from 'node:fs'
const [file, mode = 'ideal'] = process.argv.slice(2)
const j = JSON.parse(fs.readFileSync(file, 'utf8'))
let ok = 0, n = 0, runs = 0, runsOk = 0
for (const [k, r] of Object.entries(j.scenarios)) {
  const m = r.modes[mode]; if (!m) continue
  n++; runs += m.runs; runsOk += m.strict
  if (m.strict === m.runs) { ok++; continue }
  const u = r.unity ? r.unity.strict.join(' / ') : r.ref.presses.map((p) => p.cls).join(' ')
  console.log(`${k.padEnd(36)} unity ${u.padEnd(34)} ${mode} ${m.strict}/${m.runs} ${Object.entries(m.classes).map(([c, v]) => `${c} x${v}`).join(' | ')}`)
}
console.log(`${mode}: strict all-runs ${ok}/${n} scenarios, runs ${runsOk}/${runs}`)
