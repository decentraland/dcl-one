// Unity prop timing per open: tick of the opening frame, gliding frame, first clamped tick, closing, closed.
import fs from 'node:fs'
import path from 'node:path'
import { load } from '../../double-jump/real/lib.mjs'
const dirs = process.argv.slice(2)
for (const d of dirs) for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
  const run = load(path.join(d, f)); const F = run.frames
  if (!F.some((x) => x.glide && x.glide !== 'closed')) continue
  const ev = []
  for (let i = 1; i < F.length; i++) if (F[i].glide !== F[i - 1].glide) ev.push(`${F[i].glide}@T${F[i].T}(f${i},g${+F[i].g},jc${F[i].jc},vgy${F[i].vgy.toFixed(2)})`)
  // first frame with vgy==-1 after gliding
  const gi = F.findIndex((x) => x.glide === 'gliding')
  let clamp = '-'
  if (gi >= 0) { const c = F.findIndex((x, i) => i >= gi - 2 && Math.abs(x.vgy + 1) < 0.01); if (c >= 0) clamp = `T${F[c].T}` }
  const presses = []; for (let i = 1; i < F.length; i++) if (F[i].jump && !F[i - 1].jump) presses.push(`T${F[i].T}`)
  console.log(`${path.basename(d.replace(/[\/]unity$/, ''))}/${f.replace('.jsonl', '').padEnd(36)} presses ${presses.join(',')} | ${ev.join(' ')} clamp ${clamp}`)
}
