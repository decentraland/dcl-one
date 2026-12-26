// The recorder's reading of cases.json, without a browser: every script it can play, on the timeline the
// file gives it. Run with `node --test local-harness/replication/self-replica.test.mjs`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_SCENARIOS, PROFILES, SCENARIOS, answerLaunchGate, clockWait, nominal, parseArgs, runCell,
} from './self-replica.mjs'

const SCRIPT = fileURLToPath(new URL('./self-replica.mjs', import.meta.url))
const SPEC = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url), 'utf8'))
const lengthOf = (steps) => steps.reduce((ms, s) => ms + (s.ms ?? 0) + (s.move_to?.ms ?? 0) + lengthOf(s.during ?? []), 0)
const marksOf = (steps) => steps.flatMap((s) => [...(s.mark ? [s.mark] : []), ...marksOf(s.during ?? [])])
const MANOEUVRES = ['startstop', 'reverse', 'turn90', 'zigzag', 'turn-stop', 'cold-start']
const ENVIRONMENT = ['platform-ride', 'platform-walk', 'platform-lift', 'platform-rotate', 'stairs', 'slopes', 'bumps', 'wall']

test('--dry-run plays every script but the ones that wait for a distance', () => {
  const played = Object.keys(SPEC.scripts).filter((name) => !SCENARIOS[name].unplayed)
  assert.deepEqual(Object.keys(SPEC.scripts).filter((name) => !played.includes(name)), ['aoi-exit'])
  const run = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--profiles', 'clean', '--scenarios', played.join(',')], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const { timelines } = JSON.parse(run.stdout)
  assert.deepEqual(Object.keys(timelines), played)
  for (const name of played) {
    assert.equal(Math.round(timelines[name].seconds * 1000), lengthOf(SPEC.scripts[name]), name)
    assert.deepEqual(timelines[name].marks.map((m) => m.label), marksOf(SPEC.scripts[name]), name)
  }
  const refused = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--scenarios', 'aoi-exit'], { encoding: 'utf8' })
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /distance/)
})

test('every key a script presses comes up again, and the shuttle holds the sprint throughout', async () => {
  for (const name of Object.keys(SPEC.scripts)) {
    const down = new Set()
    for (const [, code, state] of (await nominal(name)).keys) {
      if (state === 'down') { assert(!down.has(code), `${name}: ${code} twice`); down.add(code) } else if (state === 'up') assert(down.delete(code), `${name}: ${code}`)
    }
    assert.equal(down.size, 0, name)
  }
  const { keys } = await nominal('shuttle')
  assert.deepEqual(keys.filter(([, code]) => code === 'ShiftLeft'), [[3000, 'ShiftLeft', 'down'], [35000, 'ShiftLeft', 'up']])
})

test('a moved shuttle is eight legs from where the player stood, one straight after another', async () => {
  const { keys, moves } = await nominal('shuttle-6')
  assert.equal(keys.length, 0)
  assert.deepEqual(moves.map(([t, to]) => [t, to.z]), [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [3000 + 4000 * n, n % 2 ? 0 : 24]))
})

test('a run that names no scenario plays the manoeuvres and the scenery, and every case is a profile', () => {
  assert.deepEqual(DEFAULT_SCENARIOS, [...MANOEUVRES, ...ENVIRONMENT])
  assert.deepEqual(parseArgs([]).scenarios, DEFAULT_SCENARIOS)
  for (const { name } of SPEC.cases) assert(PROFILES.includes(name), name)
  assert.equal(new Set(PROFILES).size, PROFILES.length)
})

test('a case the self replica cannot run is refused before a browser opens', () => {
  const refusal = (...argv) => { try { parseArgs(argv) } catch (e) { return e.message } }
  const refused = PROFILES.filter((p) => refusal('--profiles', p, '--scenarios', 'j4p'))
  assert.deepEqual(refused, ['aoi-exit', 'platform-ride-slow-sender', 'platform-walk-slow-sender', 'real-realm'])
  // a hold is timed by the script's hold step, so a script without one cannot aim it
  assert.match(refusal('--profiles', 'pause-1.0'), /hold step.*j4p/)
  assert.equal(refusal('--profiles', 'n4', '--scenarios', 'j4p'), undefined)
  // one stall is aimed at the first motion, so a script that stays in place cannot aim it
  for (const profile of ['n4', 'n4-nr', 'gap-2s']) {
    for (const s of ['jump-standing', 'double-jump', 'stand']) assert.match(refusal('--profiles', profile, '--scenarios', s) ?? '', /first motion/, `${profile} ${s}`)
    assert.equal(refusal('--profiles', profile, '--scenarios', 'jump-running'), undefined, profile)
  }
  assert.equal(refusal('--profiles', 'n9', '--scenarios', 'jump-standing'), undefined)
  // the page reads a Pulse server as host:port and drops any other, so the run would go elsewhere
  for (const server of ['https://127.0.0.1:7743', '127.0.0.1:7743/', 'user@127.0.0.1:7743', '127.0.0.1', '127.0.0.1:77433', '::1:7743']) {
    assert.match(refusal('--pulse', server) ?? '', /--pulse takes host:port/, server)
  }
  for (const server of ['127.0.0.1:7743', '[::1]:7743', 'pulse.example.com:443']) assert.equal(refusal('--pulse', server), undefined, server)
})

/** The commands a cell sends, from a console that answers as the engine does, on a clock with no waits. */
async function commandsOf(t, profile, scenario, ...args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-replica-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  let now = 0
  t.mock.method(performance, 'now', () => now)
  // the waits end in the order of their times, each moving the clock to its own
  const waits = []
  t.mock.method(globalThis, 'setTimeout', (done, ms = 0) => {
    waits.push({ at: now + ms, done })
    setImmediate(() => {
      const next = waits.reduce((a, b) => (b.at < a.at ? b : a))
      waits.splice(waits.indexOf(next), 1)
      now = Math.max(now, next.at)
      next.done()
    })
  })
  t.mock.method(console, 'log', () => {})
  const sent = []
  const lines = ['{"type":"header"}', '{"type":"frame","ghost":{},"player":{"vel":[9,0,0]}}', '{"type":"footer"}']
  const net = SPEC.cases.find((c) => c.name === profile)
  const driver = { console: async (line) => {
    sent.push([now, line])
    if (line === '/live_scenes') return 'Movement Controller [portable]'
    if (line.startsWith('/self_replica drain')) return lines.splice(0).join('\n')
    if (line === '/movement_state') return '{"actual":[0,0,0]}'
    if (line === '/world_state') return JSON.stringify({ position: SCENARIOS[scenario].start?.at ?? [0, 0, 0] })
    if (line === '/pulse_state') return '{"sceneAnimation":true}'
    if (line.startsWith('/self_replica start')) return '{"overPulse":true}'
    if (line.startsWith('/move_player_to')) {
      // the reply comes 50 ms after the move ends; a move at once has no seconds after its place
      await new Promise((done) => setTimeout(done, (Number(line.split(' ')[4]) || 0) * 1000 + 50))
    }
    if (line.startsWith('/net_impair')) return JSON.stringify({ stall: net.down.stall ? [1, 2] : null })
    return '{}'
  } }
  const o = parseArgs(['--profiles', profile, '--scenarios', scenario, '--out', dir, ...args])
  const meta = await runCell(driver, o, { profile, scenario, out: path.join(dir, 'cell.jsonl') })
  assert.deepEqual(meta.errors, [])
  const start = sent.find(([, line]) => line.startsWith('/self_replica start'))[1]
  assert.equal(meta.offset, Number(start.match(/--offset (\S+)/)[1]))
  t.mock.restoreAll()
  return sent
}

/** What the recorder sends a page whose launch gate shows `rows`; `null`, no gate and the engine up. */
async function gateAnswers(rows, ...args) {
  const sent = []
  const driver = {
    ready: () => (rows ? new Promise(() => {}) : Promise.resolve()),
    console: async (line, { startScreen }) => {
      assert.equal(startScreen, true, 'the engine is not up behind the gate')
      const [command, selector] = [line.split(' ')[0], JSON.parse(line.slice(line.indexOf(' ')))]
      if (command !== '/hud_read') sent.push(`${command} ${selector.name}`)
      if (command === '/hud_read' && !rows) return '{"found":false}'
      const text = `This link carries parameters: ${(rows ?? []).map(([name, value]) => `${name} = ${value} Whoever runs it decides.`).join(' ')} Unless`
      return JSON.stringify({ found: true, role: 'alertdialog', text })
    }
  }
  await answerLaunchGate(driver, parseArgs(args))
  return sent
}

test('the launch gate is answered for the values of --pulse and --cert and no other', async () => {
  const flags = ['--pulse', '127.0.0.1:7743', '--cert', 'ab12']
  const [server, cert] = [['pulseServer', '127.0.0.1:7743'], ['pulseCertificateHash', 'ab12']]
  const through = ['/hud_wait Advanced', '/hud_click Advanced', '/hud_wait Continue anyway', '/hud_click Continue anyway']
  assert.deepEqual(await gateAnswers([server, cert], ...flags), through)
  assert.deepEqual(await gateAnswers([cert], ...flags), through)
  // a value the page trusts, and a run without the options
  assert.deepEqual(await gateAnswers(null, ...flags), [])
  assert.deepEqual(await gateAnswers([server]), [])
  await assert.rejects(gateAnswers([server, cert, ['baseDomain', 'example.com']], ...flags), /refused.*baseDomain = example\.com/)
  await assert.rejects(gateAnswers([['pulseServer', 'example.com:1']], ...flags), /refused.*pulseServer = example\.com:1/)
  await assert.rejects(gateAnswers([], ...flags), /refused/)
  // the page shows the server as it parsed it
  assert.deepEqual(await gateAnswers([server, cert], '--pulse', '127.0.0.1:07743', '--cert', 'ab12'), through)
  assert.deepEqual(await gateAnswers([['pulseServer', '[::1]:7743']], '--pulse', '[0:0:0:0:0:0:0:1]:7743'), through)
})

test('the replica is served at the tier of its case', async (t) => {
  for (const [profile, tier] of [['clean', 'near'], ['clean-mid', 'mid'], ['j30-up-far', 'far']]) {
    const start = (await commandsOf(t, profile, 'startstop')).find(([, line]) => line.startsWith('/self_replica start'))
    assert.match(start[1], new RegExp(`--tier ${tier}$`), profile)
  }
})

test('the ghost meets the scenery where the player does, and is drawn beside it on open ground', async (t) => {
  const offset = async (scenario, ...args) => {
    const [, line] = (await commandsOf(t, 'clean', scenario, ...args)).find(([, line]) => line.startsWith('/self_replica start'))
    return Number(line.match(/--offset (\S+)/)[1])
  }
  for (const name of [...ENVIRONMENT, 'ledge']) assert.equal(await offset(name), 0, name)
  assert.equal(await offset('wall', '--offset', '2'), 0)
  assert.equal(await offset('startstop'), 1)
  assert.equal(await offset('startstop', '--offset', '2'), 2)
})

test('the legs of a moved shuttle end on the clock, however late the replies come', async (t) => {
  const legs = (await commandsOf(t, 'shuttle-6', 'shuttle-6')).filter(([, line]) => line.startsWith('/move_player_to'))
  const ends = legs.map(([at, line]) => at + Number(line.split(' ')[4]) * 1000)
  assert.equal(ends.length, 8)
  ends.forEach((end, n) => assert(Math.abs(end - ends[0] - 4000 * n) <= 2, `leg ${n} ends at ${end - ends[0]}`))
})

test("a stall is aimed at the first motion and a hold at the script's start, whichever has the other's script", async (t) => {
  // when the conditions are set again, before (-) or at the first key, milliseconds
  const aimed = async (profile, scenario) => {
    const sent = await commandsOf(t, profile, scenario)
    const set = sent.filter(([, line]) => line.startsWith('/net_impair')).slice(1)
    return set.map(([at]) => Math.round((at - sent.find(([, line]) => line.startsWith('/press_key'))[0]) / 100) * 100)
  }
  assert.deepEqual(await aimed('n4', 'j4p'), [0])
  assert.deepEqual(await aimed('n4', 'startstop'), [0])
  assert.deepEqual(await aimed('pause-1.0', 'j4p'), [-2500])
  assert.deepEqual(await aimed('clean', 'j4p'), [])
})

test('the scripts of the environment start at places of the local scene, and play in no other realm', () => {
  for (const name of ENVIRONMENT) {
    assert(SCENARIOS[name].start, name)
    assert.throws(() => parseArgs(['--scenarios', name, '--realm', 'other.dcl.eth']), /starts at a place of/, name)
  }
  assert.deepEqual(parseArgs(['--realm', 'other.dcl.eth']).scenarios, MANOEUVRES)
  for (const realm of ['SDK7TestScenes.dcl.eth', 'https://worlds.example/world/sdk7testscenes.dcl.eth/']) {
    assert.deepEqual(parseArgs(['--realm', realm]).scenarios, DEFAULT_SCENARIOS, realm)
  }
})

test('a step onto a platform waits for the clock the platform runs on', async () => {
  const clock = { every_ms: 22000, at_ms: 100 }
  assert.equal(clockWait(22000 * 5 + 100, clock), 0)
  assert.equal(clockWait(22000 * 5 + 99, clock), 1)
  assert.equal(clockWait(22000 * 5 + 101, clock), 21999)
  const { clocks, keys } = await nominal('platform-ride')
  assert.deepEqual(clocks[0], [3000, clock])
  assert.deepEqual(keys[0], [3000, 'KeyW', 'down'])
  // the wait, and the time it takes to set the stall again, move what follows on by as long as they took
  const presses = []
  let t = 0
  const none = async () => {}
  await SCENARIOS['platform-ride'].script({ mark: () => {}, tap: none, holds: false, rearm: none, restall: async (T) => T + 30,
    down: async (code) => { presses.push([t, code, 'down']) }, up: async (code) => { presses.push([t, code, 'up']) },
    until: async (T) => { t = Math.max(t, T) }, untilClock: async (_, T) => { t = T + 5000; return t } })
  // the stall is set just before the first press, which then lasts its whole step
  assert.deepEqual(presses.slice(0, 2), [[8000, 'KeyW', 'down'], [8550, 'KeyW', 'up']])
  assert.deepEqual(presses[2], [8550 + 10000 + 5000, 'KeyS', 'down'])
})
