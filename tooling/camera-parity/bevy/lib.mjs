// Starting and reaching the web client for the Bevy runs, through the repository's web driver
// (rendering/bevy-explorer/source/local-harness/web-driver): Chrome over a DevTools pipe, console
// commands in the app frame.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { log, sleep, waitFor } from '../common.mjs'

/** The repository root: DCL_ONE_ROOT, else the checkout this file is in. */
export function repoRoot() {
  if (process.env.DCL_ONE_ROOT) return path.resolve(process.env.DCL_ONE_ROOT)
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: import.meta.dirname, encoding: 'utf8' })
  if (git.status !== 0) throw new Error('set DCL_ONE_ROOT to the repository root')
  return git.stdout.trim()
}

const DRIVER = path.join(repoRoot(), 'rendering/bevy-explorer/source/local-harness/web-driver/driver.mjs')
const { launch } = await import(pathToFileURL(DRIVER).href)

/** The dev server's page as a guest on the Locomotion Track. */
export const DEFAULT_URL = 'http://localhost:5173/?guest=1&baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40'

/** Chrome flags on top of the web driver's own: muted, no prompts, the window kept rendering. */
const FLAGS = [
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
  '--force-high-performance-gpu',
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-search-engine-choice-screen',
  '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble',
  '--password-store=basic',
  '--disable-hang-monitor',
  '--disable-sync',
  '--disable-default-apps',
]

/** Start Chrome on `url` and wait for the engine's console, then for the url's realm and parcel.
 *  `vsync: false` lifts the browser's frame cap, for frame rates above the display's. */
export async function start({ url = DEFAULT_URL, headless = false, vsync = true, windowSize = [1920, 1080] } = {}) {
  const args = [...FLAGS, ...(vsync ? [] : ['--disable-gpu-vsync', '--disable-frame-rate-limit'])]
  const driver = await launch({ url, headless, args, windowSize })
  const t0 = Date.now()
  try {
    await driver.ready({ timeout: 300_000 })
    await goToUrlDestination(driver, url)
  } catch (e) {
    await driver.close().catch(() => {})
    throw e
  }
  log({ ready: true, ms: Date.now() - t0 })
  return driver
}

export const con = (driver, line, timeout = 60_000) => driver.console(line, { timeout })
export const json = async (driver, line, timeout) => JSON.parse(await con(driver, line, timeout))
const worldState = (driver) => json(driver, '/world_state')

const norm = (s) => String(s).trim().toLowerCase().replace(/\/+$/, '')
/** Whether the engine's realm is `want`: a world name such as sdk7testscenes.dcl.eth, which the
 *  engine maps to <worlds server>/world/<name>, or a realm url. */
export function sameRealm(state, want) {
  const w = norm(want)
  return [state.realm, state.realmName].some((r) => r && (norm(r) === w || norm(r).endsWith(`/world/${w}`)))
}
/** The player's parcel from /world_state's position (x east, z north). */
export const parcelOf = (state) => (state.position ? [Math.floor(state.position[0] / 16), Math.floor(state.position[2] / 16)] : null)

/** A realm change or a teleport, then the arrival: each takes the player out of the world first,
 *  so wait for `arrivals` to grow, then for `inWorld`. */
async function arrive(driver, line, what, timeout) {
  const before = (await worldState(driver)).arrivals
  log({ cmd: line, out: String(await con(driver, line, timeout)).slice(0, 300) })
  return waitFor(async () => {
    const s = await worldState(driver)
    return s.arrivals > before && s.inWorld && s
  }, { timeout, what })
}

/** Put the player in the url's `realm` on its `position` parcel, or in the scene a teleport there
 *  lands in (a scene's spawn point may put the player on another of its parcels: the Locomotion
 *  Track at 20,40 lands it on 24,44). Checked again a few seconds later, in case the page's own
 *  start moves the player afterwards; up to 3 tries. */
export async function goToUrlDestination(driver, url, { timeout = 180_000 } = {}) {
  const q = new URL(url).searchParams
  const realm = q.get('realm')
  const pos = q.get('position')?.split(',').map(Number)
  const parcel = pos?.length === 2 && pos.every(Number.isInteger) ? pos : null
  if (!realm && !parcel) return
  const realmOk = (s) => !realm || sameRealm(s, realm)
  const onParcel = (s) => {
    const p = parcelOf(s)
    return !parcel || (p && p[0] === parcel[0] && p[1] === parcel[1])
  }
  // the player's scene: its name, base parcel and ticks; null while it loads
  const sceneNow = async () => {
    const c = await json(driver, '/current_scene_state')
    if (c.name && c.tick > 0 && c.world && c.relative) {
      return { name: c.name, base: [Math.round((c.world[0] - c.relative[0]) / 16), Math.round((c.world[2] - c.relative[2]) / 16)] }
    }
    if (c.unavailable?.[''] === 'There is no scene on this parcel.') return { name: null }
    return null
  }
  let target = null
  const inTarget = async () => {
    if (!target?.name) return false
    const c = await sceneNow().catch(() => null)
    return !!c && c.name === target.name && c.base[0] === target.base[0] && c.base[1] === target.base[1]
  }
  for (let attempt = 1; ; attempt++) {
    let s = await waitFor(async () => {
      const s = await worldState(driver)
      return s.inWorld && s
    }, { timeout, what: 'the world' })
    if (!realmOk(s)) {
      s = await arrive(driver, `/changerealm ${realm}`, `the arrival in ${realm}`, timeout)
      if (!realmOk(s)) throw new Error(`/changerealm ${realm} landed in ${s.realm} (${s.realmName})`)
    }
    const teleport = !onParcel(s) && !(await inTarget())
    if (teleport) s = await arrive(driver, `/teleport ${parcel[0]} ${parcel[1]}`, `the arrival at ${parcel}`, timeout)
    if (parcel) {
      const scene = await waitFor(sceneNow, { timeout, what: `the scene at ${parcel}` })
      if (teleport) target = scene
      log({ destination: { scene, parcel: parcelOf(s) } })
    }
    await sleep(3000)
    s = await worldState(driver)
    if (s.inWorld && realmOk(s) && (onParcel(s) || (await inTarget()))) return
    if (attempt >= 3) throw new Error(`not at ${realm} ${parcel} after ${attempt} tries: at ${parcelOf(s)} in ${s.realmName ?? s.realm}`)
  }
}
