const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// event list of one Unity trace (double-jump/real/lib.mjs): node ev.mjs <file>...
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const dj = await import(pathToFileURL(LAB + '/double-jump/real/lib.mjs').href)
for (const f of process.argv.slice(2)) {
  const run = dj.load(f), pr = dj.pressesOf(run), ev = dj.realEvents(run)
  console.log(path.basename(f), 'presses', pr.map((p) => `t${p.t.toFixed(3)} K${p.K - run.frames[0].T} R${p.R - run.frames[0].T} air${+p.airborne}`).join(' '))
  console.log('  ', ev.map((e) => `${e.e}@${e.T - run.frames[0].T}`).join(' '), '|', dj.classify(pr, ev).map((c) => c.cls).join(' '))
}
