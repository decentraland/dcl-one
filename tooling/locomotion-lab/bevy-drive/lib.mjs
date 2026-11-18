const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Shared helpers for the locomotion driving probes. Not tracked; see ../bevy-automation.md.
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

export const HERE = LAB + '/bevy-drive'
const { launch } = await import(pathToFileURL(path.join(HERE, 'driver-ext.mjs')).href)

export const log = (o) => console.log(JSON.stringify(o))
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Flags of the earlier smoke (headed) plus what keeps a background window rendering.
export const FLAGS = [
  '--disable-search-engine-choice-screen', '--disable-session-crashed-bubble', '--hide-crash-restore-bubble',
  '--password-store=basic', '--disable-hang-monitor', '--disable-background-mode', '--disable-sync',
  '--disable-default-apps', '--disable-features=CalculateNativeWinOcclusion,LocalNetworkAccessChecks',
  '--autoplay-policy=no-user-gesture-required', '--force-high-performance-gpu',
]

export async function start({ url = 'http://localhost:5173/', headless = true, args = [], windowSize, guestFirst = false, keepWorkers = false } = {}) {
  const driver = await launch({ url, headless, args: [...FLAGS, ...args], windowSize, keepWorkers })
  const t0 = Date.now()
  // a url with realm/position: the HUD starts the engine only after the start page's sign-in, so
  // the console is not there yet; press ACCEPT AND PLAY with a real click first
  if (guestFirst) await clickGuestStart(driver)
  await driver.ready({ timeout: 120_000 })
  log({ ready: true, ms: Date.now() - t0, product: driver.product, contexts: driver.contextsSeen() })
  return driver
}

export async function cmd(driver, line, { quiet = false, timeout = 60_000 } = {}) {
  try {
    const out = await driver.console(line, { timeout })
    if (!quiet) log({ cmd: line, out: String(out).slice(0, 600) })
    return out
  } catch (e) {
    log({ cmd: line, error: String(e?.message ?? e).slice(0, 600) })
    throw e
  }
}

export async function json(driver, line) {
  return JSON.parse(await cmd(driver, line, { quiet: true }))
}

export async function waitFor(fn, { timeout = 120_000, every = 500, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch {}
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(every)
  }
}

export async function shot(driver, name) {
  const file = path.join(HERE, `${name}.jpg`)
  writeFileSync(file, await driver.screenshot())
  log({ screenshot: file })
}

// --- trusted keys straight from the driver: the same CDP call /press_key's trusted path makes ---
const KEYS = {
  KeyW: { key: 'w', keyCode: 87, text: 'w' },
  KeyA: { key: 'a', keyCode: 65, text: 'a' },
  KeyS: { key: 's', keyCode: 83, text: 's' },
  KeyD: { key: 'd', keyCode: 68, text: 'd' },
  ShiftLeft: { key: 'Shift', keyCode: 16, location: 1 },
  ControlLeft: { key: 'Control', keyCode: 17, location: 1 },
  Space: { key: ' ', keyCode: 32, text: ' ' },
}
export function keyEvent(driver, code, down) {
  const k = KEYS[code]
  const params = { type: down ? (k.text ? 'keyDown' : 'rawKeyDown') : 'keyUp', key: k.key, code, windowsVirtualKeyCode: k.keyCode, location: k.location ?? 0 }
  if (down && k.text) Object.assign(params, { text: k.text, unmodifiedText: k.text })
  return driver.pageSend('Input.dispatchKeyEvent', params)
}


/** On the HUD's start page (no console yet): find ACCEPT AND PLAY in the app frame and click it
 *  with a trusted CDP mouse click at its centre (the app iframe fills the page at 0,0). */
export async function clickGuestStart(driver, { timeout = 120_000 } = {}) {
  const rect = await waitFor(() => driver.frameEval(`(() => {
    const b = [...document.querySelectorAll('button')].find((b) => /ACCEPT AND PLAY/i.test(b.textContent) && !b.disabled)
    if (!b) return null
    const r = b.getBoundingClientRect()
    return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
  })()`), { timeout, what: 'ACCEPT AND PLAY on the start page' })
  await driver.screenshot() // the frame's first composite, as the driver does before a first click
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await driver.pageSend('Input.dispatchMouseEvent', { type, x: rect.x, y: rect.y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
  }
  log({ clickedGuestStart: rect })
}
