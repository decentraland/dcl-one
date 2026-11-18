const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// 1sx4 runs: airborne presses, headers, release frame vs landing frame, hop3-tap press-after-landing frames
import fs from 'node:fs'
import path from 'node:path'
const L = LAB + '/traces/'
const ids = ['jump-walk-W-land-release-on-unity', 'jump-jog-W-land-release-on-unity', 'jump-run-W-land-release-on-unity',
  'jump-jog-W-holdland-release-on-unity', 'jump-jog-W-hop3-tap']
for (const d of ['unity-dj/unity', 'unity-2040/dj/unity']) for (const id of ids) for (const r of [1, 2]) {
  const f = path.join(L, d, `${id}__fps60__r${r}.jsonl`)
  const ls = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const h = ls[0], foot = ls.at(-1), F = ls.filter((x) => x.type === 'frame')
  const presses = [], releases = [], lands = []
  F.forEach((x, i) => {
    if (!i) return
    if (x.in.jump && !F[i - 1].in.jump) presses.push({ i, air: !F[i - 1].grounded })
    if (id.includes("holdland") ? (!x.in.jump && F[i - 1].in.jump) : (!x.in.fwd && F[i - 1].in.fwd)) releases.push(i)
    if (x.grounded && !F[i - 1].grounded) lands.push(i)
  })
  let extra = ''
  if (id.includes('on-unity')) extra = `release-landing frames ${releases.map((r) => r - (lands.find((l) => l >= presses[0].i) ?? NaN)).join(',')}`
  else extra = `press-after-landing frames ${presses.slice(1).map((p) => p.i - Math.max(...lands.filter((l) => l <= p.i))).join(',')}`
  console.log(`${d.split('/')[0].padEnd(10)} ${id} r${r}: dj ${h.extra.double_jump} gl ${h.extra.gliding} anim ${h.animations} ${h.position.replace(/scene '[^']+' /, '')} mismatch ${foot.extra.input_mismatch_frames} dropped ${foot.dropped} airbornePresses ${presses.filter((p) => p.air).length} ${extra}`)
}
