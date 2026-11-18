// Unity outcome spread from the validated rules model (unity-dj-sim.mjs with a frame schedule): every scenario at its
// fps with the 50 Hz tick phase swept over [0, 0.02) s; per-press opening classes and their share, next to the recorded
// Unity repeats.  node double-jump/real/phase-sweep.mjs [--only text] [--phases 40] [--json out]
import fs from 'node:fs'
import path from 'node:path'
import { LOCO, DT, classify, simModule, load, pressesOf, realEvents } from './lib.mjs'

const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const suite = path.join(LOCO, opt('suite', 'double-jump/scenarios-dj'))
const udir = path.join(LOCO, opt('unity', 'traces/unity-dj/unity'))
const NPH = +opt('phases', '40')
const only = opt('only')
const { sim } = await simModule()
const files = fs.readdirSync(suite).filter((f) => f.endsWith('.json') && (!only || f.includes(only))).sort()
const ufiles = fs.readdirSync(udir)

export function sweepScenario(sc, phi) {
  const fps = sc.fps, n = Math.round(sc.duration * fps)
  const c = (i) => Math.floor((i / fps + phi) / DT + 1e-9) + 1
  const frames = []
  for (let i = 0; i < n; i++) frames.push({ n: i === 0 ? c(0) : c(i) - c(i - 1), dt: 1 / fps })
  // input per frame (events quantized to frames)
  const jumpAt = new Array(n).fill(false)
  const QC = opt('quantize', 'ceil') === 'ceil'
  for (const e of sc.events) { const f0 = QC ? Math.ceil(e.t * fps - 1e-6) : Math.round(e.t * fps); for (let i = f0; i < n; i++) jumpAt[i] = e.jump }
  const presses = []
  for (let i = 0; i < n; i++) if (jumpAt[i] && (i === 0 || !jumpAt[i - 1])) {
    let j = i; while (j < n && jumpAt[j]) j++
    const P = c(i), R = j < n ? c(j) : c(n - 1) + 1000
    presses.push({ t: i / fps, P, K: P + 1, R, airborne: false })
  }
  const first = sc.events.filter((e) => e.t <= presses[0].t + 1e-9).pop()
  const h0 = first?.sprint && (first.fwd || first.right) ? 1.5 : 1
  const ps = presses.map((p) => [p.K * DT - DT / 2, (p.R - p.P) * DT])
  const { ev } = sim(ps, h0, { T: sc.duration + 1, frames })
  const evT = ev.filter((e) => e.e !== 'press').map((e) => ({ ...e, T: Math.round(e.t / DT) }))
  // airborne press: no landing since the last takeoff before the press frame's tick (ground jump on landing = buffered)
  for (const p of presses) {
    const last = evT.filter((e) => e.T <= p.P && (e.e === 'land' || e.e === 'jump' || e.e === 'air-launch')).pop()
    p.airborne = !!last && last.e !== 'land'
  }
  return classify(presses, evT)
}

const out = {}
for (const f of files) {
  const sc = JSON.parse(fs.readFileSync(path.join(suite, f), 'utf8'))
  const key = f.replace(/\.json$/, '')
  const dist = new Map()
  for (let q = 0; q < NPH; q++) {
    const cls = sweepScenario(sc, (q / NPH) * DT).map((p) => p.open).join(' ')
    dist.set(cls, (dist.get(cls) ?? 0) + 1)
  }
  const rec = ufiles.filter((u) => u.startsWith(key + '__')).sort().map((u) => {
    const run = load(path.join(udir, u)); return classify(pressesOf(run), realEvents(run)).map((p) => p.open).join(' ')
  })
  const d = Object.fromEntries([...dist].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v / NPH]))
  out[key] = { dist: d, recorded: rec }
  const inDist = rec.every((r) => dist.has(r))
  console.log(`${key.padEnd(36)} ${Object.entries(d).map(([k, v]) => `${k} ${(100 * v).toFixed(0)}%`).join(' | ').padEnd(70)} recorded ${rec.join(' / ')}${inDist ? '' : '  << recorded outside the sweep'}`)
}
if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(out, null, 1))
