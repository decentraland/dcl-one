// per-frame dump of a Unity dj trace: node dump.mjs file [from] [to]
import fs from 'node:fs'
const [f, from = 0, to = 99] = process.argv.slice(2)
const L = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const h = L[0], fr = L.filter((x) => x.type === 'frame'), y0 = (fr.find((x) => x.grounded) ?? fr[0]).pos[1] // first grounded frame, not the header spawn y (unity-2040 writes 0)
for (const x of fr) {
  if (x.t < +from || x.t > +to) continue
  const e = x.extra
  console.log([x.i, x.t.toFixed(3), e.physics_tick, x.in.jump ? 'J' : '.', (x.in.fwd||x.in.right) ? `${x.in.fwd},${x.in.right}${x.in.sprint?'S':''}${x.in.walk?'w':''}` : '-', (x.pos[1] - y0).toFixed(3), x.vel.map((v) => v.toFixed(2)).join(','), (e.vel_gravity_y ?? 0).toFixed(2), x.grounded ? 'G' : 'a', e.jump_triggered ? 'T' : '.', e.jump_count, e.glide, e.kind].join(' '))
}
