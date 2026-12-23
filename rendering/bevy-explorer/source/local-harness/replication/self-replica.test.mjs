// The recorder's reading of cases.json, without a browser: every script it can play, on the timeline the
// file gives it. Run with `node --test local-harness/replication/self-replica.test.mjs`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEFAULT_SCENARIOS, PROFILES, SCENARIOS, clockWait, nominal, parseArgs } from './self-replica.mjs'

const SCRIPT = fileURLToPath(new URL('./self-replica.mjs', import.meta.url))
const SPEC = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url), 'utf8'))
const lengthOf = (steps) => steps.reduce((ms, s) => ms + (s.ms ?? 0) + (s.move_to?.ms ?? 0) + lengthOf(s.during ?? []), 0)
const marksOf = (steps) => steps.flatMap((s) => [...(s.mark ? [s.mark] : []), ...marksOf(s.during ?? [])])
const MANOEUVRES = ['startstop', 'reverse', 'turn90', 'zigzag', 'turn-stop', 'cold-start']
const ENVIRONMENT = ['platform-ride', 'platform-walk', 'platform-lift', 'platform-rotate', 'stairs', 'slopes', 'bumps', 'wall']

test('--dry-run plays every script but the ones that wait for a distance', () => {
  const played = Object.keys(SPEC.scripts).filter((name) => !SCENARIOS[name].unplayed)
  assert.deepEqual(Object.keys(SPEC.scripts).filter((name) => !played.includes(name)), ['aoi-exit'])
  const run = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--scenarios', played.join(',')], { encoding: 'utf8' })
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
  await SCENARIOS['platform-ride'].script({ mark: () => {}, tap: none, hold: none, restall: async (T) => T + 30,
    down: async (code) => { presses.push([t, code, 'down']) }, up: async (code) => { presses.push([t, code, 'up']) },
    until: async (T) => { t = Math.max(t, T) }, untilClock: async (_, T) => { t = T + 5000; return t } })
  // the stall is set just before the first press, which then lasts its whole step
  assert.deepEqual(presses.slice(0, 2), [[8000, 'KeyW', 'down'], [8550, 'KeyW', 'up']])
  assert.deepEqual(presses[2], [8550 + 10000 + 5000, 'KeyS', 'down'])
})
