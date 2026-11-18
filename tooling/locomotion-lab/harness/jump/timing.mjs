// Landing-relative timing check: for every input change after the first press, its time relative to the landing of
// the jump in progress (latest press before it), per client. A sign flip between Bevy and Unity (or |offset| under
// 2 frames) means the scenario's Bevy-timed event lands on the other side of the landing in Unity.
// usage: node harness/jump/timing.mjs  (from tooling/locomotion-lab)
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const { analyze } = await import(pathToFileURL(path.resolve('bevy-drive/analyze.mjs')).href)
const DIRS = { unity: 'traces/unity-jump/unity', bevy: 'traces/bevy-jump-smoke' }
const read = (f) => readFileSync(f, 'utf8')
const frames = (t) => t.trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'frame')
const key = (i) => `${i.fwd},${i.right},${+i.walk},${+i.sprint},${+i.jump}`
const out = {}
for (const [client, dir] of Object.entries(DIRS)) {
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
    const text = read(path.join(dir, f))
    const a = analyze(text)
    const fr = frames(text)
    const changes = []
    for (let i = 1; i < fr.length; i++) if (key(fr[i].in) !== key(fr[i - 1].in)) {
      const p = fr[i - 1].in, c = fr[i].in
      const what = []
      if (!p.jump && c.jump) what.push('press')
      if (p.jump && !c.jump) what.push('jumpUp')
      if (p.fwd !== c.fwd || p.right !== c.right || p.walk !== c.walk || p.sprint !== c.sprint) what.push((c.fwd || c.right) ? 'keys' : 'release')
      changes.push({ t: fr[i].t, what: what.join('+') })
    }
    const res = []
    for (const ch of changes) {
      const js = a.jumps.filter((j) => j.pressT < ch.t - 0.005)
      if (!js.length) continue
      const j = js.at(-1)
      res.push({ what: ch.what, dPress: +(ch.t - j.pressT).toFixed(3), dLand: j.landT == null ? null : +(ch.t - j.landT).toFixed(3) })
    }
    ;((out[a.scenario] ??= {})[client] ??= []).push(res)
  }
}
const fmt = (x) => (x == null ? '  n/a' : (x >= 0 ? '+' : '') + x.toFixed(3))
const flags = []
for (const [sc, cl] of Object.entries(out).sort()) {
  const n = Math.max(...Object.values(cl).flat().map((r) => r.length))
  for (let k = 0; k < n; k++) {
    const b = cl.bevy?.[0]?.[k], us = (cl.unity ?? []).map((r) => r[k])
    const ev = b ?? us[0]
    if (!ev) continue
    const line = `${sc.padEnd(32)} ${ev.what.padEnd(14)} +${ev.dPress.toFixed(2)}s from press | to landing: bevy ${fmt(b?.dLand)}  unity ${us.map((u) => fmt(u?.dLand)).join(' ')}`
    const bad = b && us.some((u) => u && u.dLand != null && b.dLand != null && (Math.sign(u.dLand) !== Math.sign(b.dLand) || Math.abs(u.dLand) < 0.034))
    console.log((bad ? '!! ' : '   ') + line)
    if (bad) flags.push(line)
  }
}
console.log(`\nflagged (sign flip vs Bevy, or within 2 frames of Unity's landing): ${flags.length}`)
for (const l of flags) console.log('  ' + l)
