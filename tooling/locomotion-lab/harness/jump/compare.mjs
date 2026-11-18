// Unity vs Bevy jump table from the analyzer (bevy-drive/analyze.mjs jumpMetrics), one line per scenario x jump.
// Unity: mean of r1/r2 (spread in the checks section). Bevy: 1 repeat, landing by ground contact (y = ground, as
// Unity's flag; Bevy's own flag turns true 0-0.05 m above the ground, one frame earlier).
// usage: node harness/jump/compare.mjs   (from tooling/locomotion-lab)
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const { jumpMetrics } = await import(pathToFileURL(path.resolve('bevy-drive/analyze.mjs')).href)
const load = (f, contact) => {
  const fr = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'frame')
  const g0 = fr[0].pos[1]
  const frames = contact ? fr.map((x) => ({ ...x, grounded: x.pos[1] - g0 <= 1e-4 })) : fr
  const speed = frames.map((f, i) => (i === 0 || f.dt <= 0 ? 0 : Math.hypot(f.pos[0] - frames[i - 1].pos[0], f.pos[2] - frames[i - 1].pos[2]) / f.dt))
  return jumpMetrics(frames, speed)
}
const U = 'traces/unity-jump/unity', B = 'traces/bevy-jump-smoke'
const sc = readdirSync(B).filter((f) => f.endsWith('.jsonl')).map((f) => f.split('__')[0]).sort()
const mean = (xs) => { const v = xs.filter((x) => typeof x === 'number'); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null }
const f = (x, d = 2) => (x == null ? '  - ' : x.toFixed(d))
console.log('scenario                        #  lat ms U/B   apex m U/B   air s U/B    airDist m U/B  vLand U/B    stopD U/B   segs U/B  airbornePr U/B')
for (const s of sc) {
  const u = [1, 2].map((r) => load(`${U}/${s}__fps60__r${r}.jsonl`, false))
  const b = load(`${B}/${s}__fps60__r1.jsonl`, true)
  const n = Math.max(b.jumps.length, ...u.map((x) => x.jumps.length))
  for (let j = 0; j < n; j++) {
    const um = (k) => mean(u.map((x) => x.jumps[j]?.[k])), bm = (k) => b.jumps[j]?.[k] ?? null
    const ms = (x) => (x == null ? ' - ' : String(Math.round(x * 1000)).padStart(3))
    console.log(`${(j ? '' : s).padEnd(31)} ${j + 1}  ${ms(um('takeoffLatency'))}/${ms(bm('takeoffLatency'))}    ${f(um('apex'))}/${f(bm('apex'))}    ${f(um('airtime'))}/${f(bm('airtime'))}    ${f(um('airDist')).padStart(5)}/${f(bm('airDist')).padStart(5)}   ${f(um('landSpeed')).padStart(5)}/${f(bm('landSpeed')).padStart(5)}  ${f(um('stopDist'))}/${f(bm('stopDist'))}` +
      (j ? '' : `   ${u.map((x) => x.airSegments).join(',')}/${b.airSegments}     ${u.map((x) => x.airbornePresses).join(',')}/${b.airbornePresses}`))
  }
}
