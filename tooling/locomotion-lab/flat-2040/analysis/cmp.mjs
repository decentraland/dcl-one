const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Old vs new Unity flat references (rs22, 20,40). Read-only.
//   node flat-2040/analysis/cmp.mjs [h|jump|dj|all] [--json out.json]
// Per scenario x fps x metric: mean over repeats, old spread (max - min), new spread, d = new mean - old mean.
// flag  = |d| > max(old spread, floor)   (floor: 1 frame for times, 0.05 m, 0.1 m/s, 1 tick)
// soft  = |d| > old spread only (inside the floor)
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const LOCO = LAB
const T = (p) => path.join(LOCO, 'traces', p)
const { analyze } = await import(pathToFileURL(path.join(LOCO, 'bevy-drive/analyze.mjs')).href)
const dj = await import(pathToFileURL(path.join(LOCO, 'double-jump/real/lib.mjs')).href)
const sweep = JSON.parse(fs.readFileSync(path.join(LOCO, 'double-jump/real/phase-sweep.json'), 'utf8'))

const argv = process.argv.slice(2)
const which = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'all'
const jsonOut = argv.includes('--json') ? argv[argv.indexOf('--json') + 1] : null
const SETS = {
  h: { old: T('unity-standalone-realdt-empty/unity'), neu: T('unity-2040/h/unity') },
  jump: { old: T('unity-jump/unity'), neu: T('unity-2040/jump/unity') },
  dj: { old: T('unity-dj/unity'), neu: T('unity-2040/dj/unity') },
}
const files = (d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')).sort() : [])
const keyOf = (f) => f.replace(/__r\d+\.jsonl$/, '')
const kind = (m) => (/T$|Latency|airtime|^t/.test(m) ? 'time' : /Speed|^v|side/.test(m) ? 'speed' : /Ticks/.test(m) ? 'tick' : 'dist')
// dist floor: one frame of travel at the scenario's gait speed (as gen-expect), at least 0.05 m
const gait = (k) => (/(^|-)run-/.test(k) ? 10 : /(^|-)jog-/.test(k) ? 8 : /(^|-)walk-/.test(k) ? 1.5 : 0)
const floorOf = (m, fps, k) => ({ time: /^t(Land|Glid)/.test(m) ? Math.max(1 / fps, 0.02) : 1 / fps, speed: 0.1, tick: 1, dist: Math.max(0.05, gait(k) / fps) })[kind(m)]

// per-run metric rows: { key, fps, run: {fpsMeasured, dropped, mismatch, header}, m: {metric: value}, cls? }
function hRow(text) {
  const a = analyze(text)
  const fr = text.trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'frame')
  const p0 = fr[0].pos
  // over: furthest horizontal distance from the start minus the final one (the reversal's run-out)
  const maxD = Math.max(...fr.map((f) => Math.hypot(f.pos[0] - p0[0], f.pos[2] - p0[2])))
  return { a, m: { firstMoveT: a.firstMoveT, heldDist: a.heldDist, peakSpeed: a.peakSpeed, stopT: a.stopT,
    stopDist: a.stopDist, stopDistPos: a.stopDistPos, totalDist: a.totalDist, over: maxD - a.totalDist } }
}
const JK = ['takeoffLatency', 'airtime', 'apex', 'apexT', 'airDist', 'takeoffSpeed', 'landSpeed', 'stopT', 'stopDist']
function jRow(text) {
  const a = analyze(text)
  const m = {}
  ;(a.jumps ?? []).forEach((j, k) => { for (const key of JK) m[`j${k + 1}.${key}`] = j[key] })
  return { a, m, disc: { airSegments: a.airSegments, unpressed: a.unpressed, airbornePresses: a.airbornePresses,
    tookOff: (a.jumps ?? []).map((j) => (j.takeoffT != null ? 1 : 0)).join('') } }
}
function djRow(file) {
  const run = dj.load(file)
  const y0 = run.frames[0].y
  for (const f of run.frames) f.y -= y0 // old headers carry spawn y 0.08, new ones the requested 0
  const pr = dj.pressesOf(run)
  const ev = dj.realEvents(run)
  const cls = dj.classify(pr, ev).map((c) => c.open).join(' ')
  const air = dj.airMetrics(ev, dj.realRows(run)) ?? {}
  const K0 = pr[0]?.K ?? run.frames[0].T
  const firstLand = ev.find((e) => e.e === 'land')
  const lastLand = [...ev].reverse().find((e) => e.e === 'land')
  const go = ev.find((e) => e.e === 'glide-open')
  const gl = ev.find((e) => e.e === 'gliding')
  let side = null
  if (air.launchT) {
    const f = run.frames.find((x) => x.T >= air.launchT + 5)
    if (f) side = Math.hypot(f.vel[0], f.vel[2])
  }
  const a = analyze(fs.readFileSync(file, 'utf8'))
  const m = {
    hoverTicks: air.hoverTicks, launchY: air.launchY, apex2: air.apex2, apex2AboveLaunch: air.apex2AboveLaunch,
    apex2T: air.apex2T, side2: side, tLand1: firstLand ? (firstLand.T - K0) * dj.DT : null,
    tLandLast: lastLand ? (lastLand.T - K0) * dj.DT : null, tGlideOpen: go ? (go.T - K0) * dj.DT : null,
    tGliding: gl ? (gl.T - K0) * dj.DT : null,
  }
  return { a, m, cls, disc: { airbornePresses: a.airbornePresses, unpressed: a.unpressed } }
}

function load(set, dir) {
  const out = new Map()
  for (const f of files(dir)) {
    const p = path.join(dir, f)
    const text = fs.readFileSync(p, 'utf8')
    const r = set === 'h' ? hRow(text) : set === 'jump' ? jRow(text) : djRow(p)
    const hdr = JSON.parse(text.slice(0, text.indexOf('\n')))
    r.file = f
    r.hdr = { pos: hdr.position, ver: hdr.client_version.match(/-([0-9a-f]{7}) /)?.[1], cam: hdr.extra?.camera_mode,
      dj: hdr.extra?.double_jump, gl: hdr.extra?.gliding, spawn: hdr.extra?.spawn, anim: hdr.animations }
    out.set(keyOf(f), [...(out.get(keyOf(f)) ?? []), r])
  }
  return out
}

const st = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x))
  if (!v.length) return null
  return { mean: v.reduce((a, b) => a + b, 0) / v.length, spread: Math.max(...v) - Math.min(...v), n: v.length }
}
const f3 = (x) => (x == null ? '-' : x.toFixed(3))

const report = {}
for (const set of which === 'all' ? Object.keys(SETS) : [which]) {
  const O = load(set, SETS[set].old), N = load(set, SETS[set].neu)
  const keys = [...N.keys()].filter((k) => O.has(k)).sort()
  const rows = [], disc = [], runs = []
  for (const k of keys) {
    const fps = +k.match(/__fps(\d+)/)[1]
    const o = O.get(k), n = N.get(k)
    for (const r of n) runs.push({ file: r.file, fps: r.a.fpsMeasured, dropped: r.a.dropped, mismatch: r.a.mismatch, hdr: r.hdr })
    const metrics = [...new Set([...o, ...n].flatMap((r) => Object.keys(r.m)))]
    for (const m of metrics) {
      const so = st(o.map((r) => r.m[m])), sn = st(n.map((r) => r.m[m]))
      if (!so || !sn) { if (so || sn) rows.push({ k, m, missing: so ? 'new' : 'old' }); continue }
      const d = sn.mean - so.mean, fl = floorOf(m, fps, k)
      rows.push({ k, m, old: so.mean, oS: so.spread, neu: sn.mean, nS: sn.spread, d,
        soft: Math.abs(d) > so.spread + 1e-9, flag: Math.abs(d) > Math.max(so.spread, fl) + 1e-9, floor: fl })
    }
    const dk = (r) => JSON.stringify({ ...(r.disc ?? {}), ...(r.cls != null ? { cls: r.cls } : {}) })
    const od = [...new Set(o.map(dk))], nd = [...new Set(n.map(dk))]
    const sw = set === 'dj' ? sweep[k.replace(/__fps60$/, '')] ?? sweep[k] : null
    const newOk = nd.every((x) => od.includes(x))
    const inSweep = sw && n.every((r) => sw.dist[r.cls] != null)
    disc.push({ k, old: od, neu: nd, same: newOk, inSweep })
  }
  report[set] = { oldN: [...O.values()].flat().length, newN: [...N.values()].flat().length, paired: keys.length,
    onlyNew: [...N.keys()].filter((k) => !O.has(k)), rows, disc, runs }

  console.log(`\n===== ${set}: old ${SETS[set].old} (${report[set].oldN} runs)  new ${SETS[set].neu} (${report[set].newN} runs), paired scenarios ${keys.length}`)
  if (report[set].onlyNew.length) console.log('new without old:', report[set].onlyNew.join(', '))
  // runs: fps / dropped / mismatch / headers
  const fpsBy = {}
  for (const r of runs) { const t = +r.file.match(/__fps(\d+)/)[1]; (fpsBy[t] ??= []).push(r.fps) }
  for (const [t, v] of Object.entries(fpsBy)) console.log(`fps target ${t}: measured ${Math.min(...v)}..${Math.max(...v)} (n ${v.length})`)
  const dr = runs.filter((r) => r.dropped), mm = runs.filter((r) => r.mismatch)
  console.log(`dropped: ${dr.length ? dr.map((r) => `${r.file}:${r.dropped}`).join(', ') : 'none'}; input mismatch: ${mm.length ? mm.map((r) => `${r.file}:${r.mismatch}`).join(', ') : 'none'}`)
  const hv = [...new Set(runs.map((r) => JSON.stringify({ ...r.hdr, pos: r.hdr.pos.replace(/scene '[^']+'/, 'scene') })))]
  console.log('new headers:', hv.join(' | '))
  const oh = [...new Set([...O.values()].flat().map((r) => JSON.stringify({ ...r.hdr, pos: r.hdr.pos.replace(/scene '[^']+'/, 'scene') })))]
  console.log('old headers:', oh.join(' | '))
  // per metric summary
  const byM = {}
  for (const r of rows.filter((r) => r.d != null)) (byM[r.m.replace(/^j\d+\./, 'j*.')] ??= []).push(r)
  console.log('metric                n   mean|d|  max|d|  meanOldSpread meanNewSpread  soft flag')
  for (const [m, rs] of Object.entries(byM)) {
    const ad = rs.map((r) => Math.abs(r.d))
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
    console.log(`${m.padEnd(20)} ${String(rs.length).padStart(3)}  ${f3(mean(ad)).padStart(7)} ${f3(Math.max(...ad)).padStart(7)}  ${f3(mean(rs.map((r) => r.oS))).padStart(12)} ${f3(mean(rs.map((r) => r.nS))).padStart(13)}  ${String(rs.filter((r) => r.soft).length).padStart(4)} ${String(rs.filter((r) => r.flag).length).padStart(4)}`)
  }
  const fl = rows.filter((r) => r.flag)
  console.log(`flagged (|d| > max(old spread, floor)): ${fl.length}`)
  for (const r of fl) console.log(`  FLAG ${r.k} ${r.m}: old ${f3(r.old)} (spread ${f3(r.oS)}) new ${f3(r.neu)} (spread ${f3(r.nS)}) d ${f3(r.d)}`)
  for (const r of rows.filter((r) => r.missing)) console.log(`  MISSING in ${r.missing}: ${r.k} ${r.m}`)
  const dd = disc.filter((x) => !x.same)
  console.log(`discrete (classes / segments / airborne presses) differ from old: ${dd.length}/${disc.length}`)
  for (const x of dd) console.log(`  DISC ${x.k}: old ${x.old.join(' / ')}  new ${x.neu.join(' / ')}${x.inSweep != null ? `  in phase sweep: ${x.inSweep}` : ''}`)
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(report, null, 1))
