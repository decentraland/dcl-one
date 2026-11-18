const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Smoke check of the local web Explorer through the repo's web driver: boot, state, HUD, screenshots.
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const driverPath = REPO + '/rendering/bevy-explorer/source/local-harness/web-driver/driver.mjs'
const { launch } = await import(pathToFileURL(driverPath).href)
const out = LAB + '/bevy-drive'
const url = process.argv[2] ?? 'http://localhost:5173/'
const flags = [
  '--disable-search-engine-choice-screen', '--disable-session-crashed-bubble', '--hide-crash-restore-bubble',
  '--password-store=basic', '--disable-hang-monitor', '--disable-background-mode', '--disable-sync',
  '--disable-default-apps', '--disable-features=CalculateNativeWinOcclusion,LocalNetworkAccessChecks',
  '--autoplay-policy=no-user-gesture-required', '--force-high-performance-gpu',
]
const log = (o) => console.log(JSON.stringify(o))
const shot = async (driver, name) => {
  const file = path.join(out, `${name}.jpg`)
  writeFileSync(file, await driver.screenshot())
  log({ screenshot: file })
}

const driver = await launch({ url, headless: false, args: flags })
const t0 = Date.now()
try {
  try {
    await driver.ready()
    log({ ready: true, ms: Date.now() - t0 })
  } catch (e) {
    log({ ready: false, error: String(e?.message ?? e) })
    await shot(driver, 'boot-failed')
    for (const m of driver.consoleMessages().slice(-40)) log({ console: m })
    process.exitCode = 1
  }
  if (!process.exitCode) {
    await new Promise((r) => setTimeout(r, 15000))
    for (const cmd of ['/world_state', '/hud_list button', '/performance_state', '/debug_panel --dev-build']) {
      try {
        log({ cmd, output: await driver.console(cmd) })
      } catch (e) {
        log({ cmd, error: String(e?.message ?? e) })
      }
    }
    await shot(driver, 'lobby')
    const errors = driver.consoleMessages().filter((m) => /error|exception|crash/i.test(JSON.stringify(m)))
    log({ consoleErrors: errors.length, last: errors.slice(-10) })
  }
} finally {
  await driver.close()
}
