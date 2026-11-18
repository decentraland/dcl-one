const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Diagnostic only (headless, no vsync): S0's scenario into traces/stages/diag-headless-S0, no last-run.json.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const R = LAB + '/'
const imp = (f) => import(pathToFileURL(R + 'bevy-drive/' + f).href)
const lib = await imp('lib.mjs'); const { default: suite } = await imp('suite.mjs')
const ex = JSON.parse(readFileSync(R + 'stages/S0-smoke/expect.json', 'utf8'))
const driver = await lib.start({ url: ex.url, headless: true, guestFirst: true })
try {
  await lib.waitFor(async () => JSON.parse(await driver.console('/world_state')).inWorld, { timeout: 180_000, what: 'inWorld' })
  await lib.waitFor(async () => /Basic Controller \[b64-/.test(String(await driver.console('/live_scenes'))), { timeout: 90_000, what: 'local scene' })
  await suite(driver, { scenarios: R + 'stages/S0-smoke/scenarios', fps: [60], repeats: 1, dt: ex.suite.dt, out: R + 'traces/stages/diag-headless-S0', base: null, spawn: ex.suite.spawn }, lib)
  lib.log({ movement: await driver.console('/movement_state') })
} finally { await driver.close() }
