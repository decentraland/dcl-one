// Measured run-out of recorded traces: min/max x,z of pos minus the first frame's pos, over all files given.
// usage: node trace-extent.mjs <dir>...
import fs from 'node:fs'
import path from 'node:path'
let g = { minX: 0, maxX: 0, minZ: 0, maxZ: 0 }, worst = {}
for (const d of process.argv.slice(2)) for (const f of fs.readdirSync(d).filter(f => f.endsWith('.jsonl'))) {
  let p0
  for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
    if (!line.includes('"frame"')) continue
    const fr = JSON.parse(line); p0 ??= fr.pos
    const x = fr.pos[0] - p0[0], z = fr.pos[2] - p0[2]
    for (const [k, v, cmp] of [['minX', x, -1], ['maxX', x, 1], ['minZ', z, -1], ['maxZ', z, 1]])
      if (cmp * v > cmp * g[k]) { g[k] = v; worst[k] = f }
  }
}
for (const k of Object.keys(g)) console.log(k, g[k].toFixed(1), worst[k])
