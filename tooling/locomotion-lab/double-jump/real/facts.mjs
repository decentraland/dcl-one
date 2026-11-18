// Rule-level facts measured directly from the Unity double-jump traces (no model).
//   node double-jump/real/facts.mjs [--only text]
import fs from 'node:fs'
import path from 'node:path'
import { LOCO, load, pressesOf, realEvents, realRows } from './lib.mjs'

const argv = process.argv.slice(2)
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const dir = path.join(LOCO, opt('dir', 'traces/unity-dj/unity'))
const only = opt('only')
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl') && (!only || f.includes(only))).sort()
const f2 = (x, d = 2) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d))

const facts = { hover: {}, launchV: {}, cooldown: [], boost: [], glideOpen: [], glideFloor: [], side: [], mash: [] }
for (const f of files) {
  const run = load(path.join(dir, f))
  const key = `${run.id}__fps${run.fps}__r${run.rep}`
  const P = pressesOf(run), ev = realEvents(run), rows = realRows(run)
  const byT = new Map(rows.map((r) => [r.T, r]))
  const heldAt = (T) => P.some((p) => T >= p.K && T <= p.R)
  const consumed = ev.filter((e) => e.e === 'jump' || e.e === 'air-jump-press')
  // hover and launch
  for (let k = 0; k < ev.length; k++) {
    if (ev[k].e !== 'air-jump-press') continue
    const L = ev.slice(k + 1).find((e) => e.e === 'air-launch')
    if (!L) continue
    const h = L.T - ev[k].T - 1
    facts.hover[h] = (facts.hover[h] ?? 0) + 1
    if (run.fps === 60) { const v = byT.get(L.T)?.vy; const key2 = f2(v); facts.launchV[key2] = (facts.launchV[key2] ?? 0) + 1 }
  }
  // cooldown: second press while the first jump rises, gap to the first jump's consumed tick, and what happened
  const j1 = ev.find((e) => e.e === 'jump')
  if (j1) for (const p of P) {
    if (p.K <= j1.T || p.K > j1.T + 25) continue
    const vyStart = byT.get(p.K - 1)?.vy
    const air = ev.find((e) => e.e === 'air-jump-press' && e.T >= p.K && e.T <= p.R + 9)
    facts.cooldown.push({ key, gap: p.K - j1.T, held: p.R - p.K + 1, vyStart, airAt: air ? air.T - j1.T : null })
  }
  // gravity factor per tick (60/144 fps: consecutive ticks), boosted (x0.5) ticks after each consumed jump
  if (run.fps !== 30) for (const c of consumed) {
    const isAir = c.e === 'air-jump-press'
    const L = isAir ? ev.find((e) => e.e === 'air-launch' && e.T > c.T) : c
    if (!L) continue
    let last = null, firstUn = null, heldEnd = null
    const land = ev.find((e) => e.e === 'land' && e.T > L.T)
    for (let T = L.T + 1; T < (land?.T ?? L.T + 60) && T <= c.T + 40; T++) {
      const a = byT.get(T - 1), b = byT.get(T)
      if (!a || !b || b.glide === 'gliding') continue
      const fac = -(b.vy - a.vy) / 0.2 / (a.vy > 0 ? 4 : 1)
      if (Math.abs(fac - 0.5) < 0.05) last = T
      else if (Math.abs(fac - 1) < 0.05 && firstUn == null && heldAt(T)) firstUn = T
      if (heldAt(T)) heldEnd = T
    }
    facts.boost.push({ key, kind: isAir ? 'air' : 'ground', c: c.T, lastBoost: last == null ? null : last - c.T, heldUntil: heldEnd == null ? null : heldEnd - c.T, firstHeldUnboosted: firstUn == null ? null : firstUn - c.T })
  }
  // glider: every press after the air jump: height at the trigger tick (y of the last frame before it), outcome
  const air = ev.find((e) => e.e === 'air-jump-press')
  if (air) for (const p of P) {
    if (p.K <= air.T) continue
    const fr = run.frames.filter((x) => x.T < p.K).pop()
    const open = ev.find((e) => e.e === 'glide-open' && e.T >= p.K && e.T <= p.R)
    const sinceAir = (p.K - air.T)
    facts.glideFloor.push({ key, yAtK: fr.y, grounded: fr.g, sinceAir, held: p.R - p.K + 1, open: open ? open.T - p.K : null })
  }
  // prop clip: opening -> gliding, closing -> closed (frames and s), clamp start
  const F = run.frames
  for (let i = 1; i < F.length; i++) {
    if (F[i].glide === 'opening' && F[i - 1].glide !== 'opening') {
      const j = F.findIndex((x, q) => q > i && x.glide !== 'opening')
      const cl = F.findIndex((x, q) => q > i && x.glide === 'gliding' && Math.abs(x.vgy + 1) < 0.005)
      facts.glideOpen.push({ key, kind: 'open', frames: j - i, s: F[j].t - F[i].t, ticks: F[j].T - F[i].T, to: F[j].glide, clampTicksAfterGliding: cl > 0 ? F[cl].T - F[j].T : null, landed: F.slice(i, j).some((x) => x.g) })
    }
    if (F[i].glide === 'closing' && F[i - 1].glide !== 'closing') {
      const j = F.findIndex((x, q) => q > i && x.glide !== 'closing')
      if (j > 0) facts.glideOpen.push({ key, kind: 'close', frames: j - i, s: F[j].t - F[i].t, ticks: F[j].T - F[i].T, to: F[j].glide, landed: F.slice(i, j + 1).some((x) => x.g) })
    }
  }
  // side speed after the launch (MoveVelocity and position), every 0.05 s for 0.3 s
  const L = ev.find((e) => e.e === 'air-launch')
  if (L && /jog|run|walk|-W-/.test(run.id)) {
    const fi = F.findIndex((x) => x.T >= L.T)
    const sp = (j) => Math.hypot(F[j].x - F[j - 1].x, F[j].z - F[j - 1].z) / F[j].dt
    const at = (s) => { const j = F.findIndex((x) => x.t >= F[fi].t + s - 1e-6); return j > 0 ? sp(j) : null }
    const dirAt = (s) => { const j = F.findIndex((x) => x.t >= F[fi].t + s - 1e-6); return j > 0 ? `${f2((F[j].x - F[j - 1].x) / F[j].dt, 1)},${f2((F[j].z - F[j - 1].z) / F[j].dt, 1)}` : '-' }
    facts.side.push({ key, pre: sp(fi - 1), at0: sp(fi), s: [0.05, 0.1, 0.2, 0.3].map(at), dir01: dirAt(0.1), keys: `${F[fi].fwd},${F[fi].right}${F[fi].sprint ? 'S' : ''}${F[fi].walk ? 'w' : ''}` })
  }
}
console.log('hover ticks (air press -> launch):', JSON.stringify(facts.hover))
console.log('launch tick vy at 60 fps:', JSON.stringify(facts.launchV))
console.log('\nCOOLDOWN: presses during the first jump (gap = trigger tick - first jump tick; vyStart = vy before the trigger tick; airAt = air press tick - first jump tick)')
for (const c of facts.cooldown) console.log(`  ${c.key.padEnd(42)} gap ${c.gap} held ${c.held}t vyStart ${f2(c.vyStart)} -> ${c.airAt == null ? 'no air jump from it' : 'air press at +' + c.airAt}`)
console.log('\nBOOST (x0.5 gravity): ticks after the consumed tick c: last boosted, key held until, first held-but-unboosted')
for (const b of facts.boost) console.log(`  ${b.key.padEnd(42)} ${b.kind.padEnd(6)} lastBoost +${b.lastBoost ?? '-'} heldUntil +${b.heldUntil ?? '-'} firstHeldUnboosted +${b.firstHeldUnboosted ?? '-'}`)
console.log('\nGLIDE FLOOR: presses after the air jump: y (above spawn) of the last frame before the trigger tick, ticks since the air press, opened (ticks after K)')
for (const g of facts.glideFloor) console.log(`  ${g.key.padEnd(42)} y ${f2(g.yAtK, 3)}${g.grounded ? ' G' : '  '} sinceAir ${g.sinceAir} held ${g.held}t -> ${g.open == null ? 'no glide' : 'open +' + g.open}`)
console.log('\nPROP CLIPS')
for (const g of facts.glideOpen) console.log(`  ${g.key.padEnd(42)} ${g.kind} ${g.frames} frames ${f2(g.s, 3)} s ${g.ticks} ticks -> ${g.to}${g.kind === 'open' ? ` clamp +${g.clampTicksAfterGliding ?? '-'}t` : ''}${g.landed ? ' (landed inside)' : ''}`)
console.log('\nSIDE SPEED after the air launch (position-based m/s): pre-launch, launch frame, +0.05 +0.1 +0.2 +0.3; direction at +0.1 (vx,vz); keys at launch')
for (const s of facts.side) console.log(`  ${s.key.padEnd(42)} pre ${f2(s.pre)} at ${f2(s.at0)} | ${s.s.map((x) => f2(x)).join(' ')} | dir ${s.dir01} keys ${s.keys}`)
