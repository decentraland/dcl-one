// Rules model (unity-dj-sim.mjs) vs the recorded Unity double-jump traces.
//   node double-jump/real/validate.mjs [--sim file] [--only text] [--ev] [--json out]
// Per run: Unity per-press class (from jump_count / glide / jump_triggered), the rules model replayed on Unity's own
// ticks (press tick, held ticks, first-jump height measured), and the rules model on the scenario's times (what
// harness/dj.ts uses). Event ticks are compared one by one (same kind, same order).
import fs from 'node:fs'
import path from 'node:path'
import { LOCO, DT, load, pressesOf, realEvents, realRows, classify, airMetrics, simModule, firstJumpH, simOnTicks } from './lib.mjs'

const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const dir = path.join(LOCO, opt('dir', 'traces/unity-dj/unity'))
const suite = path.join(LOCO, opt('suite', 'double-jump/scenarios-dj'))
const { sim } = await simModule(opt('sim') && path.resolve(opt('sim')))
const only = opt('only')
const showEv = argv.includes('--ev')
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl') && (!only || f.includes(only))).sort()

const f2 = (x, d = 2) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d))
const KINDS = ['jump', 'air-jump-press', 'air-launch', 'air-jump-cancelled', 'glide-open', 'gliding', 'glide-close', 'land']

function scenarioPresses(sc) {
  const out = []; let down = null
  const q = (t) => Math.round(t * sc.fps) / sc.fps
  for (const e0 of sc.events) {
    const t = q(e0.t)
    if (e0.jump && down === null) down = t
    else if (!e0.jump && down !== null) { out.push([down, t - down]); down = null }
  }
  if (down !== null) out.push([down, sc.duration - down])
  return out
}

const out = { runs: {} }
const tot = { runs: 0, clsTick: 0, clsScen: 0, evExact: 0, evOff: {} }
for (const f of files) {
  const run = load(path.join(dir, f))
  const key = `${run.id}__fps${run.fps}`
  const presses = pressesOf(run)
  const rev = realEvents(run), rrows = realRows(run)
  const rcls = classify(presses, rev)
  const h0 = firstJumpH(run, presses)
  const s = simOnTicks(sim, run, presses, h0, { frames: argv.includes('--frames') })
  const scls = classify(presses, s.ev)
  // rules model on the scenario's times, gait height (harness/lib/dj.ts simDj)
  const scf = path.join(suite, `${run.id}${run.fps !== 60 || fs.existsSync(path.join(suite, `${run.id}__fps60.json`)) ? `__fps${run.fps}` : ''}.json`)
  let pcls = null
  if (fs.existsSync(scf)) {
    const sc = JSON.parse(fs.readFileSync(scf, 'utf8'))
    const ps = scenarioPresses(sc)
    const first = sc.events.filter((e) => e.t <= ps[0]?.[0] + 1e-9).pop()
    const hh = first?.sprint && (first.fwd || first.right) ? 1.5 : 1
    const r = sim(ps, hh, { T: sc.duration })
    const pp = ps.map(([p]) => { const K = Math.ceil(p / DT - 1e-9); return { t: p, K, P: K - 1, airborne: false } })
    pcls = classify(pp, r.ev.filter((e) => e.e !== 'press').map((e) => ({ ...e, T: Math.round(e.t / DT) })))
  }
  const ram = airMetrics(rev, rrows), sam = airMetrics(s.ev, s.rows)
  // event-by-event tick differences (sim - Unity)
  const diffs = []
  for (const k of KINDS) {
    const a = rev.filter((e) => e.e === k), b = s.ev.filter((e) => e.e === k)
    for (let j = 0; j < Math.max(a.length, b.length); j++) diffs.push({ k, j, real: a[j]?.T ?? null, sim: b[j]?.T ?? null, d: a[j] && b[j] ? b[j].T - a[j].T : null })
  }
  // per-tick vy: sim vs Unity on every tick a frame shows (60/144 fps)
  const sRow = new Map(s.rows.map((r) => [r.T, r]))
  let vyBad = 0, vyN = 0, vyFirst = null
  if (run.fps !== 30) for (const r of rrows) {
    const q = sRow.get(r.T); if (!q || r.T < presses[0].K) continue
    vyN++
    if (Math.abs(q.vy - r.vy) > 0.006) { vyBad++; if (!vyFirst) vyFirst = { T: r.T - presses[0].K, u: r.vy, s: q.vy } }
  }
  tot.vyBad = (tot.vyBad ?? 0) + vyBad; tot.vyN = (tot.vyN ?? 0) + vyN; if (vyBad) tot.vyRuns = (tot.vyRuns ?? 0) + 1
  const rs = rcls.map((p) => p.cls).join(' '), ss = scls.map((p) => p.cls).join(' '), ps = pcls?.map((p) => p.cls).join(' ')
  tot.runs++; if (rs === ss) tot.clsTick++; if (rs === ps) tot.clsScen++
  const off = diffs.filter((d) => d.d !== 0)
  if (!off.length) tot.evExact++
  for (const d of off) { const n = `${d.k}${d.d == null ? (d.real == null ? ' extra' : ' missing') : ` ${d.d > 0 ? '+' : ''}${d.d}`}`; tot.evOff[n] = (tot.evOff[n] ?? 0) + 1 }
  // glide prop: opening -> gliding (frames, s) and the first clamped tick
  const go = rev.find((e) => e.e === 'glide-open'), gl = rev.find((e) => e.e === 'gliding')
  let glide = null
  if (go) {
    const fo = run.frames.find((x) => x.glide === 'opening'), fg = run.frames.find((x) => x.glide === 'gliding')
    const clampF = run.frames.find((x) => x.glide === 'gliding' && Math.abs(x.vgy + 1) < 0.005)
    const fc = run.frames.find((x, i) => i > 0 && x.glide === 'closing')
    const fcl = fc && run.frames.find((x) => x.i > fc.i && x.glide === 'closed')
    glide = { openT: fo.t, openTick: go.T, openY: fo.y, glidingT: fg?.t ?? null, openS: fg ? fg.t - fo.t : null, openTicks: gl ? gl.T - go.T : null,
      clampTick: clampF?.T ?? null, clampAfterGliding: clampF && gl ? clampF.T - gl.T : null,
      closeS: fc && fcl ? fcl.t - fc.t : null, closeOnGround: fcl ? fcl.g : null }
  }
  // side speed 0.1 s after the air launch: pos difference over the frame, and MoveVelocity
  let side = null
  if (ram?.launchT) {
    const fi = run.frames.findIndex((x) => x.T >= ram.launchT)
    const t1 = run.frames[fi].t + 0.1
    const j = run.frames.findIndex((x) => x.t >= t1 - 1e-6)
    if (j > 0) {
      const a = run.frames[j - 1], b = run.frames[j]
      side = { pos: Math.hypot(b.x - a.x, b.z - a.z) / b.dt, vel: Math.hypot(b.vel[0], b.vel[2]),
        vx: (b.x - a.x) / b.dt, vz: (b.z - a.z) / b.dt, preLaunch: Math.hypot(run.frames[fi - 1].vel[0], run.frames[fi - 1].vel[2]) }
    }
  }
  const firstJump = rev.find((e) => e.e === 'jump')
  out.runs[`${key}__r${run.rep}`] = { id: run.id, fps: run.fps, rep: run.rep, h0, presses, real: rcls, simTick: scls, simScen: pcls, realAir: ram, simAir: sam, diffs, glide, side,
    firstJumpT: firstJump?.T, rev, sev: s.ev, dropped: run.foot.dropped }
  console.log(`${key.padEnd(40)} r${run.rep} h0 ${f2(h0)} | U ${rs.padEnd(26)} | tick-sim ${rs === ss ? 'same'.padEnd(26) : ss.padEnd(26)} | scen-sim ${ps === rs ? 'same' : ps}`)
  if (ram && !ram.cancelled) console.log(`    air U: press+${ram.pressT - firstJump.T}t hover ${ram.hoverTicks}t launchY ${f2(ram.launchY)} apex2 ${f2(ram.apex2)} (+${f2(ram.apex2AboveLaunch)}) apexT ${f2(ram.apex2T)} land+${ram.landT - ram.launchT}t` +
    (sam && !sam.cancelled ? ` | sim: press+${sam.pressT - firstJump.T}t hover ${sam.hoverTicks}t launchY ${f2(sam.launchY)} apex2 ${f2(sam.apex2)} (+${f2(sam.apex2AboveLaunch)}) apexT ${f2(sam.apex2T)} land+${sam.landT - sam.launchT}t` : ' | sim: none'))
  if (vyBad) console.log(`    vy ticks off ${vyBad}/${vyN}, first at K0+${vyFirst.T}: U ${f2(vyFirst.u)} sim ${f2(vyFirst.s)}`)
  if (off.length) console.log(`    events off (sim-U ticks): ${off.map((d) => `${d.k}#${d.j} ${d.d ?? (d.real == null ? 'extra@' + d.sim : 'missing@' + d.real)}`).join(', ')}`)
  if (glide) console.log(`    glide: open@${f2(glide.openT)} y ${f2(glide.openY)} -> gliding ${f2(glide.openS, 3)} s (${glide.openTicks} ticks), clamp +${glide.clampAfterGliding}t; close->closed ${f2(glide.closeS, 3)} s on ground ${glide.closeOnGround}`)
  if (side) console.log(`    side +0.1s: pos ${f2(side.pos)} vel ${f2(side.vel)} (vx ${f2(side.vx)} vz ${f2(side.vz)}) pre-launch vel ${f2(side.preLaunch)}`)
  if (showEv) { console.log('    U  ', rev.map((e) => `${e.e}@${e.T - presses[0].K}`).join(' ')); console.log('    sim', s.ev.map((e) => `${e.e}@${e.T - presses[0].K}`).join(' ')) }
}
console.log(`\nruns ${tot.runs}: class (tick replay) = Unity ${tot.clsTick}, class (scenario times) = Unity ${tot.clsScen}, every event on the same tick ${tot.evExact}`)
console.log(`per-tick vy (60/144 fps): ${tot.vyBad ?? 0}/${tot.vyN} ticks differ by > 0.006 m/s, in ${tot.vyRuns ?? 0} runs`)
console.log('event tick offsets (sim - Unity):', JSON.stringify(Object.entries(tot.evOff).sort((a, b) => b[1] - a[1])))
if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(out, null, 1))
