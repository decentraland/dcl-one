const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// per-run press ticks (relative to frame 0's tick) and air-jump numbers: node runs.mjs <id__fpsN> ...
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const L = LAB + '/'
const dj = await import(pathToFileURL(L + 'double-jump/real/lib.mjs').href)
const { analyze } = await import(pathToFileURL(L + 'bevy-drive/analyze.mjs').href)
import fs from 'node:fs'
for (const id of process.argv.slice(2)) for (const [tag, d] of [['old', process.env.OLD], ['new', process.env.NEW]]) for (const r of [1, 2]) {
  const f = path.join(L, 'traces', d, `${id}__r${r}.jsonl`)
  if (!fs.existsSync(f)) continue
  const run = dj.load(f), T0 = run.frames[0].T, pr = dj.pressesOf(run)
  const y0 = run.frames[0].y; for (const x of run.frames) x.y -= y0
  const ev = dj.realEvents(run), air = dj.airMetrics(ev, dj.realRows(run)) ?? {}
  const a = analyze(fs.readFileSync(f, 'utf8'))
  // tick phase: fraction of a 0.02 s tick elapsed at frame 0 is unknown; use the first frame whose tick advances
  const adv = run.frames.findIndex((x, i) => i && x.T !== run.frames[i - 1].T)
  console.log(`${id} ${tag} r${r}: presses ${pr.map((p) => `K${p.K - T0}/R${p.R - T0}`).join(' ')} firstTickAdvanceFrame ${adv}` +
    ` launchY ${air.launchY?.toFixed(3) ?? '-'} apex2 ${air.apex2?.toFixed(3) ?? '-'} jumps ${(a.jumps ?? []).map((j) => `air ${j.airtime} dist ${j.airDist} vTO ${j.takeoffSpeed}`).join(' | ')}`)
}
