// Unity: physics ticks from the opening frame's tick to the gliding frame's, to the first clamped (-1 m/s) frame and to
// the first frame whose horizontal speed differs from the opening frame's (moving runs); histogram per measure.
import fs from 'node:fs'
import path from 'node:path'
import { load } from '../../double-jump/real/lib.mjs'
const H = { G: {}, clamp: {}, speed: {} }
const add = (h, k) => { h[k] = (h[k] ?? 0) + 1 }
for (const d of process.argv.slice(2)) for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
  const F = load(path.join(d, f)).frames
  for (let i = 1; i < F.length; i++) {
    if (F[i].glide !== 'opening' || F[i - 1].glide === 'opening') continue
    const o = F[i].T
    const g = F.findIndex((x, j) => j > i && x.glide !== 'opening')
    if (g < 0 || F[g].glide !== 'gliding' || F[g].g) continue
    add(H.G, F[g].T - o)
    const c = F.findIndex((x, j) => j >= g - 1 && Math.abs(x.vgy + 1) < 0.01)
    if (c >= 0 && F[c].glide === 'gliding' && F[g - 1].vgy < -1.01) add(H.clamp, F[c].T - o)
    const hs = (x) => Math.hypot(x.vel[0], x.vel[2])
    if (hs(F[i]) > 0.5) { const s = F.findIndex((x, j) => j > i && Math.abs(hs(x) - hs(F[i])) > 0.01); if (s >= 0) add(H.speed, F[s].T - o) }
  }
}
console.log(JSON.stringify(H))
