// air-jump metric differences sim - Unity and Unity r1 - r2, from validate JSON files
import fs from 'node:fs'
const files = process.argv.slice(2)
const K = ['launchY', 'apex2', 'apex2AboveLaunch', 'apex2T', 'hoverTicks']
for (const f of files) {
  const o = JSON.parse(fs.readFileSync(f, 'utf8'))
  const d = Object.fromEntries(K.map((k) => [k, []]))
  for (const r of Object.values(o.runs)) {
    if (!r.realAir?.launchT || !r.simAir?.launchT) continue
    for (const k of K) d[k].push(r.simAir[k] - r.realAir[k])
  }
  const st = (xs) => { const a = xs.map(Math.abs); return `mean|d| ${(a.reduce((x, y) => x + y, 0) / a.length).toFixed(3)} max|d| ${Math.max(...a).toFixed(3)} bias ${(xs.reduce((x, y) => x + y, 0) / xs.length).toFixed(3)} n ${xs.length}` }
  console.log(f); for (const k of K) console.log(`  sim-U ${k.padEnd(17)} ${st(d[k])}`)
  // repeat spread
  const by = {}
  for (const r of Object.values(o.runs)) if (r.realAir?.launchT) (by[`${r.id}__${r.fps}`] ??= {})[r.rep] = r.realAir
  const s = Object.fromEntries(K.map((k) => [k, []]))
  for (const v of Object.values(by)) if (v[1] && v[2]) for (const k of K) s[k].push(v[1][k] - v[2][k])
  for (const k of K) console.log(`  U r1-r2 ${k.padEnd(15)} ${st(s[k])}`)
}
