// Rough run-out of each scenario on flat ground: integrates the scripted keys at Unity's gait speeds
// (walk 1.5, jog 8, run 10 m/s; instant response, diagonal normalised; air keeps the last ground velocity is ignored).
// Facing = camera_yaw (0 = +z north, clockwise). Prints id, min/max x,z offsets from the spawn in metres.
// usage: node extent.mjs <scenario.json|dir>...
import fs from 'node:fs'
import path from 'node:path'
const SPEED = { walk: 1.5, jog: 8, run: 10 }
const files = process.argv.slice(2).flatMap(p => fs.statSync(p).isDirectory()
  ? fs.readdirSync(p).filter(f => f.endsWith('.json')).map(f => path.join(p, f)) : [p])
for (const f of files) {
  const s = JSON.parse(fs.readFileSync(f, 'utf8'))
  const yaw = (s.camera_yaw ?? 0) * Math.PI / 180
  let x = 0, z = 0, minX = 0, maxX = 0, minZ = 0, maxZ = 0
  const ev = s.events
  const dt = 0.01
  for (let t = 0, k = -1; t < s.duration; t += dt) {
    while (k + 1 < ev.length && ev[k + 1].t <= t) k++
    if (k < 0) continue
    const e = ev[k]
    const len = Math.hypot(e.fwd, e.right)
    if (!len) continue
    const v = e.walk ? SPEED.walk : e.sprint ? SPEED.run : SPEED.jog
    const lf = e.fwd / len, lr = e.right / len
    // local fwd -> world (sin yaw, cos yaw); local right -> (cos yaw, -sin yaw)
    x += v * dt * (lf * Math.sin(yaw) + lr * Math.cos(yaw))
    z += v * dt * (lf * Math.cos(yaw) - lr * Math.sin(yaw))
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z)
  }
  console.log([s.id, s.fps, s.duration, minX.toFixed(1), maxX.toFixed(1), minZ.toFixed(1), maxZ.toFixed(1)].join('\t'))
}
