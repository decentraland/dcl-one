import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { advance, heading, RUN_SPEED, WALK_SPEED } from '../../src/dynamics.ts'
import { clipPath, GroundAnimator } from '../../src/matcher.ts'
import { cameraYawAt } from './camera-circle.mjs'

const [tapes, output] = process.argv.slice(2)
assert(tapes && output, 'Pass a LOCOMOTION tape directory and coverage report path')
const files = (await readdir(tapes)).filter(name => name.endsWith('__fps60.json')).sort()
assert(files.length, 'No 60 Hz locomotion tapes found')

function replay(tape, collect) {
  const searches = [], selections = []
  const animator = new GroundAnimator()
  const motion = { vx: 0, vz: 0, ax: 0, az: 0, yaw: 0, yawRate: 0 }
  let event = 0, control = {}, feedback, previousInput = ''
  let tick = 0
  if (collect) animator.onSearch = sample => searches.push({ tick, ...sample })
  const settle = Math.round((tape.settle ?? 0) * tape.fps)
  const frames = settle + Math.round(tape.duration * tape.fps)
  for (; tick < frames; tick++) {
    const t = (tick - settle) / tape.fps
    while (event < tape.events.length && tape.events[event].t <= t + 1e-8) {
      control = { ...control, ...tape.events[event++] }
    }
    const fwd = control.fwd ?? 0, right = control.right ?? 0
    const input = fwd + ',' + right
    const keyChanged = input !== previousInput
    previousInput = input
    const yaw = cameraYawAt(tape, t) * Math.PI / 180
    const speed = (control.walk ? WALK_SPEED : RUN_SPEED) / Math.max(1, Math.hypot(fwd, right))
    const intent = { vx: speed * (Math.sin(yaw) * fwd + Math.cos(yaw) * right),
      vz: speed * (Math.cos(yaw) * fwd - Math.sin(yaw) * right) }
    const dt = 1 / tape.fps
    const choice = animator.step('matching', motion, intent, dt, feedback, keyChanged,
      heading(motion, intent) < motion.yaw ? -1 : 1, control.walk ? 'walk' : 'run')
    const src = clipPath(choice.clip)
    const cursor = (choice.seek ?? (feedback?.src === src ? feedback.playbackTime : 0)) + choice.speed * dt
    feedback = { src, playbackTime: choice.clip.loop ? cursor % choice.clip.duration : Math.min(cursor, choice.clip.duration) }
    advance(motion, intent, dt)
    selections.push([choice.clip.name, choice.seek, motion.vx, motion.vz, motion.yaw])
  }
  return { searches, selections }
}

function summary(samples) {
  const valid = samples.filter(row => row.candidates > 0)
  const percentile = (key, p) => {
    const sorted = valid.map(row => row[key]).sort((a, b) => a-b)
    return sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : null
  }
  return {
    searches: samples.length, missing: samples.length-valid.length,
    candidates: valid.reduce((sum, row) => sum+row.candidates, 0),
    poseP50: percentile('poseCost', .5), poseP95: percentile('poseCost', .95),
    trajectoryP50: percentile('trajectoryCost', .5), trajectoryP95: percentile('trajectoryCost', .95),
  }
}

const cases = []
for (const file of files) {
  const tape = JSON.parse(await readFile(join(tapes, file), 'utf8'))
  assert.equal(tape.fps, 60)
  const { searches, selections } = replay(tape, true)
  assert.deepEqual(selections, replay(tape, false).selections, tape.id + ': profiling changed playback')
  assert(searches.length, tape.id + ': no searches recorded')
  for (const row of searches) {
    assert(row.candidates ? [row.poseCost, row.trajectoryCost].every(Number.isFinite)
      : row.poseCost === null && row.trajectoryCost === null, tape.id + ': invalid coverage sample')
  }
  cases.push({ id: tape.id, ...summary(searches), samples: searches })
}
const shallowTurn = replay({ fps: 60, duration: 2, events: [
  { t: 0, fwd: 1, right: 0 }, { t: 91/60, right: 1 },
] }, true)
assert(shallowTurn.searches.some(row => row.tick === 91 && row.cause === 'intent'),
  'A 45-degree input change must search on the input tick')
const all = cases.flatMap(tape => tape.samples)
const byAction = Object.fromEntries(Object.entries(Object.groupBy(all, row => row.gait + '/' + row.kind))
  .map(([key, value]) => [key, summary(value)]))
const report = { ...summary(all), byAction, cases }
await mkdir(dirname(output), { recursive: true })
await writeFile(output, JSON.stringify(report, null, 2)+'\n')
console.log(JSON.stringify({ tapes: cases.length, ...summary(all), byAction }, null, 2))
