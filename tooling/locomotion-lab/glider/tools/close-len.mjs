// Every Unity prop closing in the given trace dirs: gliding time before it (G->c), closing length (c->x), in frames
// time and physics ticks; whether the avatar was grounded at c / x; prop-open (o->G) length.
import fs from 'node:fs'
import path from 'node:path'
import { load } from '../../double-jump/real/lib.mjs'
const rows = []
for (const d of process.argv.slice(2)) for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
  const F = load(path.join(d, f)).frames
  let o = -1, G = -1, c = -1
  for (let i = 1; i < F.length; i++) {
    if (F[i].glide === F[i - 1].glide) continue
    if (F[i].glide === 'opening') o = i
    if (F[i].glide === 'gliding') G = i
    if (F[i].glide === 'closing') c = i
    if (F[i].glide === 'closed' && c >= 0) {
      rows.push({ run: f.replace('.jsonl', ''), dir: path.basename(path.dirname(d)),
        open: G >= 0 && o >= 0 && G > o ? (F[G].t - F[o].t).toFixed(3) : '-',
        glided: G >= 0 && G < c ? (F[c].t - F[G].t).toFixed(3) : '-', glidedT: G >= 0 && G < c ? F[c].T - F[G].T : '-',
        close: (F[i].t - F[c].t).toFixed(3), closeT: F[i].T - F[c].T, gc: +F[c].g, gx: +F[i].g, yc: F[c].y.toFixed(2),
        vgyc: F[c].vgy.toFixed(2), hs: Math.hypot(F[c].vel[0], F[c].vel[2]).toFixed(2), dtc: F[c].dt.toFixed(4) })
      o = G = c = -1
    }
  }
}
for (const r of rows) console.log(Object.values(r).join('\t'))
