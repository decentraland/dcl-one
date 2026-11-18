// One line per jump trace: node jump-table.mjs <dir> [<dir>...]
// Checks first (input mismatches, frames without in.jump, presses that never took off, airborne presses,
// unpressed airborne stretches), then per trace and jump: takeoff latency, airtime, apex, air distance,
// speed at takeoff and landing, stop time and distance after landing.
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const { table } = await import(pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), 'analyze.mjs')).href)
const dirs = process.argv.slice(2)
const { rows } = table(dirs)
let framesWithoutJump = 0
for (const dir of dirs) {
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    const frames = readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'frame')
    if (!frames.every((x) => 'jump' in x.in)) framesWithoutJump++
  }
}
const jumpRows = rows.filter((r) => r.jumps)
const noTakeoff = jumpRows.flatMap((r) => r.jumps.filter((j) => j.takeoffT == null).map((j) => `${r.scenario}@${j.pressT}`))
const fps = rows.map((r) => r.fpsMeasured)
console.log(JSON.stringify({
  traces: rows.length, jumpTraces: jumpRows.length, mismatchTotal: rows.reduce((a, r) => a + (r.mismatch ?? 0), 0),
  tracesWithFramesMissingInJump: framesWithoutJump, pressesWithoutTakeoff: noTakeoff,
  airbornePresses: jumpRows.filter((r) => r.airbornePresses).map((r) => `${r.scenario}:${r.airbornePresses}`),
  unpressedSegments: jumpRows.filter((r) => r.unpressed).map((r) => `${r.scenario}:${r.unpressed}`),
  fpsMeasured: [Math.min(...fps), Math.max(...fps)], droppedTotal: rows.reduce((a, r) => a + r.dropped, 0),
}))
const w = Math.max(...jumpRows.map((r) => r.scenario.length))
const f2 = (x) => (x == null ? '-' : (+x).toFixed(2))
console.log(`${'scenario'.padEnd(w)} segs  per jump: latency airtime apex airDist vTakeoff vLand stopT stopDist`)
for (const r of jumpRows) {
  const js = r.jumps.map((j) => [j.takeoffLatency, j.airtime, j.apex, j.airDist, j.takeoffSpeed, j.landSpeed, j.stopT, j.stopDist].map(f2).join(' '))
  console.log(`${r.scenario.padEnd(w)} ${String(r.airSegments).padEnd(4)}  ${js.join(' | ')}`)
}
