const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Headless probe: which movement scene runs with ?portables=<local>. Prints /live_scenes, /list_portables,
// engine log lines about startup scenes / active entity / :8010, resource entries to :8010.
//   node bevy-drive/probe-portable.mjs [url]
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const lib = await import(pathToFileURL(LAB + '/bevy-drive/lib.mjs').href)
const url = process.argv[2] ?? 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=-105,-141&portables=http%3A%2F%2Flocalhost%3A8010'
const driver = await lib.start({ url, headless: true, guestFirst: true })
const seen = []
const grab = () => {
  for (const m of driver.consoleMessages()) {
    const k = `${m.at}|${m.text}`
    if (seen.includes(k)) continue
    seen.push(k)
    if (/startup scene|active entity|8010|basiccontroller|portable|launching with|failed to load/i.test(m.text)) lib.log({ msg: m.text.slice(0, 500) })
  }
}
try {
  await lib.waitFor(async () => JSON.parse(await driver.console('/world_state')).inWorld, { timeout: 180_000, what: 'inWorld' })
  for (let i = 0; i < Number(process.env.N ?? 12); i++) {
    grab()
    lib.log({ t: i * 5, live: String(await driver.console('/live_scenes')).slice(0, 1200), portables: String(await driver.console('/list_portables')) })
    await lib.sleep(5000)
  }
  grab()
  lib.log({ movement: await driver.console('/movement_state') })
  const res = await driver.frameEval(`performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /8010|basiccontroller/.test(n)).slice(0, 30)`)
  lib.log({ resources: res })
} catch (e) {
  lib.log({ error: String(e?.stack ?? e) })
} finally {
  grab()
  await driver.close()
}
