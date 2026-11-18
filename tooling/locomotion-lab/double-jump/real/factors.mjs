// per-tick gravity factor (dvy / (g dt)), relative to consumed ticks: node factors.mjs file
import { load, pressesOf, realEvents, realRows } from './lib.mjs'
const run = load(process.argv[2]); const P = pressesOf(run), ev = realEvents(run), rows = realRows(run)
const cons = ev.filter((e) => e.e === 'jump' || e.e === 'air-jump-press').map((e) => e.T)
const held = (T) => P.some((p) => T >= p.K && T <= p.R)
let line = []
for (let i = 1; i < rows.length; i++) {
  const a = rows[i - 1], b = rows[i]; if (b.T !== a.T + 1 || b.g) continue
  const c = cons.filter((x) => x <= b.T).pop(); if (c == null) continue
  const fac = -(b.vy - a.vy) / 0.2 / (a.vy > 0 ? 4 : 1)
  line.push(`${b.T - c}${held(b.T) ? 'H' : ''}:${Math.abs(fac) < 0.01 ? '0' : fac.toFixed(1)}`)
}
console.log(line.join(' '))
