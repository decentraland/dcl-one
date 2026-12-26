// The self-replica matrix: scripted movements of the player under `/net_impair` conditions, at
// the `/remote_playback` defaults, each recorded with `/self_replica`, then the table of
// self-replica-table.py.
// See README.md, "Reproducing the measurements".
//
//   node local-harness/replication/self-replica.mjs [--url http://localhost:5173/] [--out <dir>]
//     [--profiles clean,n1-nr,n2-nr,n4-nr]
//     [--scenarios startstop,stairs] (key scripts of cases.json; without it, those named after a case of the
//      self-replica layer; the ones with a start of their own only in the realm of that place)
//     [--realm sdk7testscenes.dcl.eth] [--base-domain decentraland.zone] [--position 20,40] [--start x,z]
//     [--seed 1] [--offset 1] [--fps 60] [--impair '--hosts on'] [--headed] [--no-table] [--dry-run]
//     [--pulse 127.0.0.1:7743] [--cert <sha-256 of a self-signed Pulse certificate>]
//
// One Chrome (the web driver's, a temporary profile, muted) opens the page in preview mode
// (`?preview`, which the commands need) and signs in as a guest (`?guest=1`), and
// plays every cell: profiles x scenarios. A cell
// that fails or comes back incomplete gets a new Chrome and one retry; a refused one gets none. Per cell it writes
// `<profile>__<scenario>.jsonl` (the recording) and `.meta.json` (the replies, the marks
// of the scenario on the recording's clock, errors); then `matrix.json` and, unless `--no-table`,
// `table.md` from `uv run self-replica-table.py <out>`. Exit 0 when every cell is complete.
//
// `--start` is the world position, metres east and north, where each cell's player must stand
// after the teleport to `--position`, within 1 m; a cell that starts elsewhere is refused, unless its
// scenario has a start of its own. Every
// cell's meta records where the player started (`replies.startPosition`).
//
// `--offset` draws the ghost that many metres east of where it plays, 1 without it. A scenario with a start
// of its own plays at 0 whatever the option says: its scenery is what stops and lifts the ghost too, and
// from another place the ghost meets other scenery than the player. Every cell's meta records the offset it had.
//
// `--pulse` and `--cert` name the Pulse server the page connects to (`pulseServer`,
// `pulseCertificateHash`), as the live sessions do; the recorder answers the page's launch gate for
// those two values and no other. A cell of a cases.json case is refused unless
// `/self_replica start` replies `overPulse: true`: the client's Pulse connection carries the scene
// animation, as the live clients' does, so its clips go in its Pulse inputs and not in the
// animation packet.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from '../web-driver/driver.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// /net_impair's names: the non-reordering twins (crates/avatar/src/self_replica/impair.rs) and the
// cases of cases.json, the rig's conditions among them; `custom` takes parameters
const SPEC = JSON.parse(fs.readFileSync(path.join(HERE, 'cases.json'), 'utf8'))
const CASES = SPEC.cases.map((c) => c.name)
export const PROFILES = [...CASES, 'n1-nr', 'n2-nr', 'n4-nr', 'n5-livekit-late-nr', 'n5-pulse-late-nr', 'n6-nr']
// the flags of the web client's benchmark runs, muted; no vsync or frame cap (the engine's cap is
// /session_graphics fps)
const CHROME_FLAGS = ['--disable-search-engine-choice-screen', '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble', '--password-store=basic', '--disable-hang-monitor', '--disable-background-mode',
  '--disable-sync', '--disable-default-apps', '--disable-features=CalculateNativeWinOcclusion,LocalNetworkAccessChecks',
  '--autoplay-policy=no-user-gesture-required', '--force-high-performance-gpu', '--mute-audio',
  '--disable-gpu-vsync', '--disable-frame-rate-limit']

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const now = () => performance.now()
const log = (o) => console.log(JSON.stringify(o))

// ---------------------------------------------------------------------------------------------------------
// The scenarios: the key scripts of cases.json, with the case of the same name for what each does. The
// keys are plain input relative to the camera the arrival sets, on a fixed timeline: `until` waits for an
// absolute time from the start, so nothing drifts. A tap of Control under 0.25 s toggles walking.
// ---------------------------------------------------------------------------------------------------------

/** Every step of a script, those inside `during` too. */
export const stepsOf = (steps) => steps.flatMap((s) => [s, ...stepsOf(s.during ?? [])])

/** Why the recorder cannot play a script; undefined when it can. */
const unplayed = (steps) => stepsOf(steps).some((s) => s.until_farther_m != null || s.until_closer_m != null)
  ? 'it lasts until the observer is at a distance, and the ghost stands beside the player' : undefined

/** Why the self replica cannot run a case as the profile of its name; undefined when it can. */
export function unrun(c) {
  if (c.real_realm) return "its network and server are a deployed realm's, and the ghost's are modelled"
  if (c.late_replies_pct) return "its late scene replies are the sender's machine's, and the recorder cannot set them"
  if (SPEC.scripts[c.script] && unplayed(SPEC.scripts[c.script])) return unplayed(SPEC.scripts[c.script])
}

/** Whether a profile blocks a hop once, at a set time: `restall` aims it at the first motion. */
const stallsOnce = (profile) => {
  const c = caseOf(profile.replace(/-nr$/, '')) ?? caseOf(profile)
  return !!c && [c.up, c.down].some((hop) => hop.stall && !hop.stall.every_ms)
}

const DIRECTIONS = ['KeyW', 'KeyA', 'KeyS', 'KeyD']
const caseOf = (name) => SPEC.cases.find((c) => c.name === name)

/** Plays a script: a step's mark, its hold, tap and keys, then its move, `during` and `ms`, and the keys
 * go up. The conditions are set again where their stall is aimed: those with a hold (`k.holds`) at the
 * start of the script, whose clock the hold is on, any others at the first motion, so a one-off stall
 * lands in motion (n4, n4-nr: 2.0-2.5 s after they are set). A step that waits for the wall clock moves the
 * rest of the script on by as long as it waited, and so does setting a stall again at the first motion, so
 * that neither shortens the step after it. A tap does: its `tap_ms` come out of the next step. */
async function play(steps, k) {
  let T = 0
  let armed = k.holds
  if (armed) await k.rearm()
  const run = async (some) => {
    for (const s of some) {
      if (s.mark) k.mark(s.mark)
      if (!armed && (s.move_to || (s.keys ?? []).some((c) => DIRECTIONS.includes(c)))) { armed = true; T = await k.restall(T) }
      if (s.until_clock) T = await k.untilClock(s.until_clock, T)
      if (s.tap) await k.tap(s.tap)
      for (const c of s.keys ?? []) await k.down(c)
      if (s.move_to) {
        T += s.move_to.ms
        await k.moveTo(s.move_to, T)
        await k.until(T)
      }
      if (s.during) await run(s.during)
      if (s.ms) { T += s.ms; await k.until(T) }
      for (const c of [...(s.keys ?? [])].reverse()) await k.up(c)
    }
  }
  await run(steps)
}

/** How long until the wall clock (unix ms) is next `at_ms` into a period of `every_ms`. */
export const clockWait = (wall, { every_ms, at_ms }) => (((at_ms - wall) % every_ms) + every_ms) % every_ms

export const SCENARIOS = Object.fromEntries(Object.entries(SPEC.scripts).map(([name, steps]) => [name, {
  what: caseOf(name)?.about ?? `the key script of ${SPEC.cases.filter((c) => c.script === name).map((c) => c.name).join(', ')}`,
  unplayed: unplayed(steps),
  // whether it has the step a case's hold blocks its hop from
  holds: stepsOf(steps).some((s) => s.hold),
  // where the player stands before the script, when it needs a place of its own
  start: caseOf(name)?.start,
  // a script that only stands or jumps in place shows no speed across the ground
  moves: stepsOf(steps).some((s) => s.move_to || (s.keys ?? []).some((c) => DIRECTIONS.includes(c))),
  script: (k) => play(steps, k),
}]))

/** The scenarios of a run that names none: the cases that have to run here and have a script of their own. */
export const DEFAULT_SCENARIOS = SPEC.cases
  .filter((c) => c.layers.includes('self-replica') && c.script === c.name).map((c) => c.name)

const inLocalRealm = (realm) => sameRealm({ realm }, SPEC.references.local.realm)

/** The scenarios of a run that names none, in `realm`: one that starts at a place of its own needs the
 * scene it is in. */
const defaultScenarios = (realm) =>
  DEFAULT_SCENARIOS.filter((s) => !SCENARIOS[s].start || inLocalRealm(realm))

/** A scenario's marks and length without a browser, for `--dry-run`, as if no wait for the clock took time. */
export async function nominal(name) {
  const marks = [], keys = [], moves = [], clocks = []
  let t = 0
  const k = {
    down: async (code) => { keys.push([t, code, 'down']) }, up: async (code) => { keys.push([t, code, 'up']) },
    tap: async (code) => { keys.push([t, code, 'tap']) }, moveTo: async (to) => { moves.push([t, to]) },
    holds: false, restall: async (T) => T, rearm: async () => {},
    untilClock: async (clock, T) => { clocks.push([T, clock]); return T },
    until: async (T) => { t = Math.max(t, T) }, mark: (label) => marks.push({ label, t: t / 1000 }),
  }
  await SCENARIOS[name].script(k)
  return { seconds: t / 1000, marks, keys, moves, clocks }
}

// ---------------------------------------------------------------------------------------------------------

/** A cell's `/net_impair` arguments: its profile, then the run's `--impair` options. */
const impairArgs = (cell, o) => (o.impair ? `${cell.profile} ${o.impair}` : cell.profile)

/**
 * A Pulse server as the page reads it (`normaliseServiceUrl` of `react-web/src/lib/baseDomain.ts`,
 * an authority service): host:port behind a non-special scheme, with no path, query, fragment or
 * user; `null` for a value the page drops. The recorder also asks for the port.
 */
export function pageAuthority(value) {
  const a = value.trim()
  if (a === '' || /[/?#@]/.test(a)) return null
  try {
    const u = new URL(`dummy://${a}`)
    return u.hostname === '' || u.port === '' ? null : u.host.toLowerCase()
  } catch {
    return null
  }
}

export function parseArgs(argv) {
  const o = {
    url: 'http://localhost:5173/', out: null, profiles: ['clean', 'n1-nr', 'n2-nr', 'n4-nr'],
    scenarios: null, realm: 'sdk7testscenes.dcl.eth', baseDomain: 'decentraland.zone',
    position: [20, 40], seed: 1, offset: 1, fps: 60, drainEvery: 2, headed: false, table: true, dryRun: false,
    impair: '', pulse: null, cert: null, start: null,
  }
  const list = (v) => v.split(',').map((s) => s.trim()).filter(Boolean)
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const v = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i] }
    switch (a) {
      case '--url': o.url = v(); break
      case '--out': o.out = v(); break
      case '--profiles': o.profiles = list(v()); break
      case '--scenarios': o.scenarios = list(v()); break
      case '--realm': o.realm = v(); break
      case '--base-domain': o.baseDomain = v(); break
      case '--position': o.position = v().split(',').map(Number); break
      case '--start': o.start = v().split(',').map(Number); break
      case '--seed': o.seed = Number(v()); break
      case '--offset': o.offset = Number(v()); break
      case '--fps': o.fps = Number(v()); break
      case '--headed': o.headed = true; break
      // options every cell's /net_impair takes after its profile, e.g. `--hosts on`
      case '--impair': o.impair = v().trim(); break
      // the Pulse server the page connects to, host:port, and its self-signed certificate's SHA-256
      case '--pulse': o.pulse = v().trim(); break
      case '--cert': o.cert = v().trim(); break
      case '--no-table': o.table = false; break
      case '--dry-run': o.dryRun = true; break
      default: throw new Error(`unknown argument ${a}`)
    }
  }
  for (const p of o.profiles) if (!PROFILES.includes(p)) throw new Error(`profile ${p}: one of ${PROFILES.join(', ')}`)
  for (const c of o.profiles.map(caseOf).filter(Boolean)) if (unrun(c)) throw new Error(`profile ${c.name}: ${unrun(c)}`)
  o.scenarios ??= defaultScenarios(o.realm)
  for (const s of o.scenarios) {
    if (!SCENARIOS[s]) throw new Error(`scenario ${s}: one of ${Object.keys(SCENARIOS).join(', ')}`)
    if (SCENARIOS[s].unplayed) throw new Error(`scenario ${s}: ${SCENARIOS[s].unplayed}`)
    if (SCENARIOS[s].start && !inLocalRealm(o.realm)) {
      throw new Error(`scenario ${s}: it starts at a place of ${SPEC.references.local.realm}, not of ${o.realm}`)
    }
    const still = !SCENARIOS[s].moves && o.profiles.find(stallsOnce)
    if (still) throw new Error(`profile ${still}: its one stall is aimed at the first motion, and ${s} never leaves its place`)
    const held = o.profiles.find((p) => caseOf(p)?.hold && !SCENARIOS[s].holds)
    if (held) throw new Error(`profile ${held}: its hold needs a script with a hold step, and ${s} has none (its case plays ${caseOf(held).script})`)
  }
  if (o.position.length !== 2 || !o.position.every(Number.isInteger)) throw new Error('--position takes a parcel x,y')
  if (o.start && (o.start.length !== 2 || !o.start.every(Number.isFinite))) throw new Error('--start takes a world x,z in metres')
  if (!Number.isInteger(o.seed) || o.seed < 0) throw new Error('--seed takes a non-negative integer')
  if (!Number.isFinite(o.offset) || Math.abs(o.offset) > 100) throw new Error('--offset takes metres within 100')
  if (!Number.isFinite(o.fps) || o.fps < 10 || o.fps > 240) throw new Error('--fps takes 10 to 240')
  if (o.cert && !o.pulse) throw new Error('--cert names the certificate of the --pulse server: give --pulse too')
  // the page drops a server it cannot read, and connects to its default
  if (o.pulse && pageAuthority(o.pulse) == null) throw new Error(`--pulse takes host:port, which the page reads, not ${o.pulse}`)
  if (!o.out) {
    const d = new Date(), p2 = (n) => String(n).padStart(2, '0')
    o.out = `self-replica-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`
  }
  o.out = path.resolve(o.out)
  return o
}

export const cellFile = (o, profile, scenario) => path.join(o.out, `${profile}__${scenario}.jsonl`)

/** The cells in run order: per profile every scenario. */
export function cells(o) {
  return o.profiles.flatMap((profile) => o.scenarios.map((scenario) =>
    ({ profile, scenario, out: cellFile(o, profile, scenario) })))
}

export function pageUrl(o) {
  const page = new URL(o.url)
  page.searchParams.set('guest', '1')
  // preview mode: /self_replica and /net_impair are preview-only commands
  page.searchParams.set('preview', '')
  page.searchParams.set('baseDomain', o.baseDomain)
  page.searchParams.set('realm', o.realm)
  page.searchParams.set('position', o.position.join(','))
  if (o.pulse) page.searchParams.set('pulseServer', o.pulse)
  if (o.cert) page.searchParams.set('pulseCertificateHash', o.cert)
  return page.href
}

async function waitFor(what, timeoutMs, probe, everyMs = 500) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await probe().catch(() => undefined)
    if (v) return v
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(everyMs)
  }
}

const sameRealm = (state, want) => {
  const norm = (s) => String(s).trim().toLowerCase().replace(/\/+$/, '')
  return [state.realm, state.realmName].some((r) => r && (norm(r) === norm(want) || norm(r).endsWith(`/world/${norm(want)}`)))
}

/**
 * Answers the page's launch gate for the values of `--pulse` and `--cert`, which the page accepts from
 * no link unasked. Whoever ran the recorder gave them, so it continues past the gate when every row the
 * gate shows is one of them (the server in lower case, as the page reads it), for this launch only;
 * any other row is refused. Without either option it does nothing, and a gate that shows stays up.
 */
export async function answerLaunchGate(driver, o) {
  const given = new Map([['pulseServer', o.pulse && pageAuthority(o.pulse)], ['pulseCertificateHash', o.cert]].filter(([, value]) => value))
  if (!given.size) return
  // a page that trusts the values shows no gate and starts the engine
  let end
  const started = driver.ready({ timeout: 300_000 }).then(() => { end = {} }, (error) => { end = { error } })
  const page = (command, selector) => driver.console(`${command} ${JSON.stringify(selector)}`, { timeout: 300_000, startScreen: true })
  const dialog = { name: 'This Launch Link Is Not Trusted', role: 'alertdialog' }
  for (;;) {
    // the page has no commands until its document has loaded
    const gate = await Promise.race([started, page('/hud_read', dialog).then(JSON.parse).catch(() => undefined)])
    if (end?.error) throw end.error
    if (end) return
    if (gate?.found) {
      const rows = [...gate.text.matchAll(/(\w+) = (\S+)/g)].map(([, name, value]) => [name, value])
      const others = rows.filter(([name, value]) => given.get(name) !== value)
      if (!rows.length || others.length) {
        throw new Error(`refused: the page's launch gate asks about ${others.map((row) => row.join(' = ')).join(', ') || 'no value it names'}, ` +
          'and the recorder answers it only for the values of --pulse and --cert')
      }
      for (const name of ['Advanced', 'Continue anyway']) {
        await page('/hud_wait', { name, role: 'button', state: 'actionable' })
        await page('/hud_click', { name, role: 'button' })
      }
      return
    }
    await sleep(500)
  }
}

/** A driver Chrome signed in as a guest, in the world, on `--realm`. */
async function boot(o) {
  const driver = await launch({ url: pageUrl(o), headless: !o.headed, args: CHROME_FLAGS })
  try {
    await answerLaunchGate(driver, o)
    await driver.ready({ timeout: 300_000 })
    const world = async () => JSON.parse(await driver.console('/world_state'))
    let state = await waitFor('the world', 300_000, async () => { const s = await world(); return s.inWorld && s })
    if (!sameRealm(state, o.realm)) {
      const before = state.arrivals
      await driver.console(`/changerealm ${o.realm}`, { timeout: 180_000 })
      state = await waitFor(`the arrival in ${o.realm}`, 180_000, async () => { const s = await world(); return s.arrivals > before && s.inWorld && s })
    }
    // the HUD's world is up (the chat that opens focused would take keys sent sooner)
    await driver.console('/hud_wait {"name": "Sidebar settings", "role": "button", "timeout": 60000}', { timeout: 70_000 }).catch(() => {})
    log({ boot: 'in the world', realm: state.realmName ?? state.realm })
    return driver
  } catch (e) {
    await driver.close().catch(() => {})
    throw e
  }
}

const linesOf = (text) => (text ? String(text).split('\n').filter(Boolean) : [])
const safeJson = (s) => { try { return JSON.parse(s) } catch { return s } }
const speedOf = (v) => (Array.isArray(v) ? Math.hypot(v[0], v[2] ?? 0) : 0)

/** One cell on a driver in the world. Returns its meta (also written beside the recording). */
export async function runCell(driver, o, cell) {
  const metaPath = cell.out.replace(/\.jsonl$/, '.meta.json')
  fs.mkdirSync(path.dirname(cell.out), { recursive: true })
  fs.writeFileSync(cell.out, '')
  const { start } = SCENARIOS[cell.scenario]
  // the ghost runs on into the scene's colliders from where it is drawn, so scenery takes it where the player is
  const offset = start ? 0 : o.offset
  const meta = { cell: { profile: cell.profile, scenario: cell.scenario }, impair: o.impair, seed: o.seed, offset,
    fps: o.fps, modelGap: caseOf(cell.profile)?.model_gap, startedAt: new Date().toISOString(), marks: [], replies: {}, errors: [] }
  const con = (line, timeout = 60_000) => driver.console(line, { timeout })
  const json = async (line, timeout) => JSON.parse(await con(line, timeout))
  const still = () => waitFor('the player standing still', 30_000, async () => {
    const a = await json('/movement_state'); await sleep(500); const b = await json('/movement_state')
    return speedOf(a.actual) < 0.05 && speedOf(b.actual) < 0.05
  }).catch((e) => meta.errors.push(e.message))

  // --- before the recording: the movement scene runs, no replica left over, at the spawn point, still
  await waitFor('the movement scene (/live_scenes)', 120_000,
    async () => /Movement Controller \[[^\]]*portable\]/.test(await con('/live_scenes')))
  await con(`/session_graphics fps ${o.fps}`).catch((e) => meta.errors.push(`session_graphics: ${e.message}`))
  if ((await json('/self_replica status')).running) {
    await con('/self_replica stop')
    for (let n = 0; n < 100 && linesOf(await con('/self_replica drain --max-lines 5000')).length; n++);
    meta.errors.push('a replica was running before this cell: stopped and drained away')
  }
  meta.replies.teleportStart = await con(`/teleport ${o.position[0]} ${o.position[1]} --wait --timeout-seconds 90`, 120_000)
  if (start) {
    meta.replies.moveToStart = await con(`/move_player_to ${start.at.join(' ')} --camera-target ${start.look_at.join(' ')} --wait`)
  }
  await still()
  const world = await json('/world_state')
  if (world.keyboardClaimed === true) await con('/press_key Escape')
  // /world_state's position: x east, y up, z north
  meta.replies.startPosition = world.position ?? null
  const from = start ? [start.at[0], start.at[2]] : o.start
  if (from) {
    const [x, , z] = world.position ?? []
    const off = Math.hypot(x - from[0], z - from[1])
    if (!(off <= 1)) {
      throw new Error(`refused: the player starts at ${JSON.stringify(world.position)}, ${off.toFixed(1)} m from ` +
        `${start ? "the scenario's start" : '--start'} ${from.join(',')}`)
    }
  }

  // --- a case's cell runs only with the scene animation over Pulse, as the live clients send it
  const needsPulse = CASES.includes(cell.profile)
  if (needsPulse) {
    meta.replies.pulse = await waitFor('Pulse carrying the scene animation (/pulse_state sceneAnimation)', 60_000,
      async () => { const p = await json('/pulse_state'); return p.sceneAnimation === true && p })
      .catch((e) => { meta.errors.push(e.message); return null })
  }

  // --- the conditions and the playback settings, then the replica, served at the case's tier
  const tier = caseOf(cell.profile)?.tier ?? 'near'
  meta.replies.netImpair = await json(`/net_impair ${impairArgs(cell, o)}`)
  meta.replies.playback = await json('/remote_playback reset')
  let started
  for (let attempt = 0; ; attempt++) {
    try {
      started = await con(`/self_replica start --offset ${offset} --seed ${o.seed} --tier ${tier}`)
      break
    } catch (e) {
      if (!/no avatar yet/.test(e.message) || attempt > 60) throw e
      await sleep(1000)
    }
  }
  const tStart = now()
  meta.replies.start = safeJson(started)
  meta.overPulse = meta.replies.start?.overPulse ?? null
  if (needsPulse && meta.overPulse !== true) {
    await con('/self_replica stop').catch(() => {})
    for (let n = 0; n < 100 && linesOf(await con('/self_replica drain --max-lines 5000')).length; n++);
    throw new Error(`refused: the case ${cell.profile} runs with the scene animation over Pulse, as the live clients ` +
      `send it, and /self_replica start replied overPulse ${meta.overPulse}: give --pulse <host:port> ` +
      '(and --cert for a self-signed server) of a Pulse server that carries it')
  }

  // --- drain beside the script: the header first, the footer last
  let header = false, footer = false, ghost = false, draining = true, maxSpeed = 0
  const drainOnce = async () => {
    for (let n = 0; n < 50; n++) {
      const got = linesOf(await con('/self_replica drain --max-lines 2000', 120_000))
      if (!got.length) return
      fs.appendFileSync(cell.out, got.join('\n') + '\n')
      for (const l of got) {
        if (l.includes('"type":"header"')) header = true
        else if (l.includes('"type":"footer"')) footer = true
        else if (l.includes('"type":"frame"')) {
          if (!l.includes('"ghost":null')) ghost = true
          const f = safeJson(l)
          maxSpeed = Math.max(maxSpeed, speedOf(f?.player?.vel))
        }
      }
      if (got.length < 2000) return
    }
  }
  const loop = (async () => {
    while (draining) {
      await sleep(o.drainEvery * 1000)
      if (!draining) break
      try { await drainOnce() } catch (e) { meta.errors.push(`drain: ${e.message}`) }
    }
  })()
  const ghostDeadline = now() + 20_000
  while (!ghost && now() < ghostDeadline) await sleep(250)
  if (!ghost) meta.errors.push('no ghost frame within 20 s of the start')

  // --- the scenario
  const origin = (await json('/world_state')).position
  const held = new Set()
  const key = (code, state) => con(`/press_key ${code} --state ${state}`)
  const rearm = async () => {
    try { meta.replies.netRestall = await json(`/net_impair ${impairArgs(cell, o)}`); k.mark('stall-armed') } catch (e) { meta.errors.push(`restall: ${e.message}`) }
  }
  const t0 = now()
  const k = {
    down: async (code) => { held.add(code); await key(code, 'down') },
    up: async (code) => { held.delete(code); await key(code, 'up') },
    tap: async (code) => { await key(code, 'down'); await sleep(SPEC.tap_ms); await key(code, 'up') },
    until: async (T) => {
      const left = t0 + T - now()
      if (left > 20) await sleep(left - 15)
      while (now() < t0 + T) await sleep(1)
    },
    // the page and this process share the machine, so its clock is the scene's
    untilClock: async (clock) => {
      const T = now() - t0 + clockWait(Date.now(), clock)
      await k.until(T)
      return T
    },
    // metres east and north of where the player stood when the script began, at that height. The reply
    // comes after the move's end, so a timed move takes what is left until `T`, and no lag adds up
    moveTo: async ({ x, z, ms: planned }, T) => {
      const [x0, y0, z0] = origin
      const ms = planned && Math.max(1, Math.round(t0 + T - now()))
      await con(`/move_player_to ${x0 + x} ${y0} ${z0 + z}${ms ? ` ${ms / 1000}` : ''}`, ms + 30_000)
    },
    // the model blocks the hop at the script's hold step, counted from when the conditions are set
    holds: !!caseOf(cell.profile)?.hold,
    rearm,
    mark: (label) => meta.marks.push({ label, t: +((now() - tStart) / 1000).toFixed(3) }),
    restall: async (T) => {
      // a stall that comes from a random point of its period needs no aim
      if (!meta.replies.netImpair?.stall || meta.replies.netImpair.stallStartSpreadMs) return T
      await rearm()
      return Math.max(T, now() - t0)
    },
  }
  try {
    await SCENARIOS[cell.scenario].script(k)
    // a held burst's catch-up outlasts the script
    if (k.holds) await sleep(SPEC.after_hold_ms)
  } finally {
    for (const code of held) await key(code, 'up').catch(() => {})
    draining = false
    await loop
    meta.replies.stop = safeJson(await con('/self_replica stop').catch((e) => `stop failed: ${e.message}`))
    for (let n = 0; n < 5 && !footer; n++) { await drainOnce(); if (!footer) await sleep(300) }
  }
  const moved = !SCENARIOS[cell.scenario].moves || maxSpeed >= 1
  if (!moved) meta.errors.push(`the player never ran (top speed ${maxSpeed.toFixed(2)} m/s): the keys did not reach the world`)
  meta.playerTopSpeed = +maxSpeed.toFixed(2)
  meta.complete = header && footer && ghost && moved
  meta.endedAt = new Date().toISOString()
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 1))
  log({ cell: path.basename(cell.out), complete: meta.complete, errors: meta.errors })
  return meta
}

async function record(o) {
  fs.mkdirSync(o.out, { recursive: true })
  const journal = { options: { ...o, url: pageUrl(o) }, started: new Date().toISOString(), cells: [] }
  const save = () => fs.writeFileSync(path.join(o.out, 'matrix.json'), JSON.stringify(journal, null, 1))
  let driver = null
  const fresh = async () => { if (driver) await driver.close().catch(() => {}); driver = null; driver = await boot(o) }
  try {
    await fresh()
    for (const c of cells(o)) {
      const t = Date.now()
      let meta = null, error = null
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          meta = await runCell(driver, o, c)
          error = meta.complete ? null : `incomplete: ${meta.errors.join('; ')}`
          if (meta.complete) break
        } catch (e) {
          error = String(e?.message ?? e)
          try { fs.writeFileSync(c.out.replace(/\.jsonl$/, `.error${attempt}.jpg`), await driver.screenshot()) } catch {}
        }
        log({ cell: `${c.profile}/${c.scenario}`, attempt, error })
        // a refusal is the server's or the options' answer, the same on a new browser
        if (error?.startsWith('refused:')) break
        if (attempt === 1) await fresh()
      }
      journal.cells.push({ ...c, seconds: (Date.now() - t) / 1000, complete: !!meta?.complete, error })
      save()
    }
  } finally {
    if (driver) await driver.close().catch(() => {})
    journal.ended = new Date().toISOString()
    save()
  }
  return journal
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  let o
  try { o = parseArgs(process.argv.slice(2)) } catch (e) { console.error(e.message); process.exit(2) }
  if (o.dryRun) {
    const timelines = {}
    for (const s of o.scenarios) timelines[s] = { what: SCENARIOS[s].what, ...(await nominal(s)) }
    log({ dryRun: true, url: pageUrl(o), out: o.out, cells: cells(o).map((c) => path.basename(c.out)), timelines })
    process.exit(0)
  }
  let journal
  try { journal = await record(o) } catch (e) { console.error(e?.stack ?? e); process.exit(1) }
  if (o.table) {
    const r = spawnSync('uv', ['run', path.join(HERE, 'self-replica-table.py'), o.out], { encoding: 'utf8' })
    process.stdout.write(r.stdout ?? '')
    if (r.status === 0) fs.writeFileSync(path.join(o.out, 'table.md'), r.stdout)
    else console.error(r.stderr)
  }
  process.exit(journal.cells.every((c) => c.complete) ? 0 : 1)
}
