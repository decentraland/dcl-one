import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { advance, JOG_SPEED, wrapAngle } from '../../arcade/controller.ts'
import { advanceDclJogPivot, dclJogPivotTiming } from '../../arcade/dcl-pivot-brake.ts'

const outputDirectory = resolve(import.meta.dirname, '../../.local/dcl-pivot-ab/brake')
const timing = dclJogPivotTiming
const startPush = timing.brake + timing.plant
const recover = startPush + timing.push
const clipEnd = recover + .15
const keepRunning = { x: 0, z: 1, speed: JOG_SPEED }
const reverse = { x: 0, z: -1, speed: JOG_SPEED }
const right = { x: 1, z: 0, speed: JOG_SPEED }
const release = { x: 0, z: 0, speed: 0 }

function start() {
  return { speed: JOG_SPEED, directionX: 0, directionZ: 1, vx: 0, vz: JOG_SPEED, yaw: 0 }
}

function takeStep(motion, intent, dt, side = 1, mode = 'flow') {
  const actual = { x: motion.vx, z: motion.vz }
  if (mode === 'flow') advanceDclJogPivot(motion, intent, dt, side, actual)
  else advance(motion, intent, dt, side, mode, timing, actual)
}

function replay(fps, side, mode) {
  const dt = 1 / fps
  const motion = start()
  const rows = [{ t: 0, x: 0, z: 0, vx: 0, vz: JOG_SPEED, yaw: 0, phase: 'approach' }]
  let x = 0
  let z = 0
  let yaw = 0
  for (let frame = 1; frame <= fps * 0.6 + 1e-8; frame++) {
    const t = frame * dt
    const previousYaw = motion.yaw
    takeStep(motion, reverse, dt, side, mode)
    yaw += wrapAngle(motion.yaw - previousYaw)
    x += motion.vx * dt
    z += motion.vz * dt
    const phase = !motion.flow ? 'recover' : t < timing.brake - 1e-8 ? 'brake'
      : t <= startPush + 1e-8 ? 'plant' : 'push'
    rows.push({ t, x, z, vx: motion.vx, vz: motion.vz, yaw, phase })
  }
  return rows
}

function metrics(rows) {
  const firstReverse = rows.find(row => row.vz < -1e-5)
  const halfReverse = rows.find(row => row.vz <= -JOG_SPEED / 2 + 1e-5)
  const fullReverse = rows.find(row => row.vz <= -JOG_SPEED + 1e-5)
  assert(firstReverse && halfReverse && fullReverse)
  return {
    overshootMeters: Math.max(...rows.map(row => row.z)),
    firstReverseSeconds: firstReverse.t,
    halfReverseSeconds: halfReverse.t,
    fullReverseSeconds: fullReverse.t,
  }
}

function checkReversal(fps, rows, side) {
  const dt = 1 / fps
  const result = metrics(rows)
  assert(rows[1].vz < JOG_SPEED, 'Brake must respond on the input tick')
  const planted = rows.filter(row => row.t >= timing.brake - 1e-8 && row.t <= startPush + 1e-8)
  assert(planted.length >= Math.floor(timing.plant * fps))
  assert(planted.every(row => Math.abs(row.vz) < 1e-5), 'Ground speed stays at zero during the plant')
  assert(Math.abs(result.firstReverseSeconds - startPush) <= dt + 1e-8)
  assert(Math.abs(result.halfReverseSeconds - startPush - timing.push / 2) <= dt + 1e-8)
  assert(result.overshootMeters >= 0.19 && result.overshootMeters <= 0.42)
  assert(rows.every((row, i) => i === 0 || side * (row.yaw - rows[i - 1].yaw) >= -1e-8))
  assert(Math.abs(rows.at(-1).yaw - side * Math.PI) <= 1e-8)
  return result
}

function checkIntentChanges(fps) {
  const dt = 1 / fps
  for (const interruption of [keepRunning, right, release]) {
    const motion = start()
    takeStep(motion, reverse, dt)
    const brakingSpeed = motion.speed
    takeStep(motion, interruption, dt)
    assert(!motion.flow, 'The next input can cancel a reversal on its first tick')
    if (interruption === keepRunning) assert(motion.vz > brakingSpeed)
    if (interruption === right) assert(motion.vx > 0)
    if (interruption === release) assert(motion.speed < brakingSpeed)
  }

  const interruptedPush = start()
  for (let elapsed = 0; elapsed < startPush + .10; elapsed += dt) takeStep(interruptedPush, reverse, dt)
  assert(interruptedPush.vz < -timing.minSpeed)
  const outgoingSpeed = interruptedPush.vz
  takeStep(interruptedPush, keepRunning, dt)
  assert(interruptedPush.flow?.target === 0, 'The new opposed input starts a new reversal on the same tick')
  assert(interruptedPush.vz < 0 && interruptedPush.vz > outgoingSpeed, 'Opposed input brakes before applying thrust')

  const motion = start()
  const quick = start()
  for (let i = 0; i < fps; i++) {
    takeStep(motion, right, dt)
    takeStep(quick, right, dt, 1, 'quick')
  }
  assert.deepEqual([motion.vx, motion.vz, motion.yaw], [quick.vx, quick.vz, quick.yaw], 'A 90° turn keeps the unmodified controller')

  const circle = start()
  for (let i = 1; i <= 2 * fps; i++) {
    const angle = Math.PI * i / fps
    takeStep(circle, { x: Math.sin(angle), z: Math.cos(angle), speed: JOG_SPEED }, dt)
    assert(!circle.flow, 'Continuous circle input must not trigger a reversal')
    assert(Math.hypot(circle.vx, circle.vz) > JOG_SPEED * 0.9, 'No braking hold on the circle')
  }

  const blocked = start()
  advance(blocked, reverse, dt, 1, 'flow', timing, { x: 0, z: 0 })
  assert(!blocked.flow, 'A stopped capsule has no incoming momentum to brake')
}

function checkReversalAfterRelease(fps) {
  const dt = 1 / fps
  const gap = Math.round(.07 * fps)
  const motion = start()
  for (let frame = 0; frame < gap; frame++) takeStep(motion, release, dt)
  const residual = motion.vz
  assert(residual < timing.minSpeed, 'The release must cross the ordinary reversal speed threshold')
  advanceDclJogPivot(motion, reverse, dt, 1, { x: motion.vx, z: residual }, { x: 0, z: JOG_SPEED, elapsed: gap * dt })
  assert(motion.flow, 'The reversal still starts after releasing the first direction')
  assert(motion.vz <= residual, 'The reversal does not restore momentum already lost during release')
  for (let elapsed = dt; elapsed < startPush + .10; elapsed += dt) takeStep(motion, reverse, dt)
  assert(motion.vz < -timing.minSpeed, 'The capsule accelerates in the opposite direction')
}

await mkdir(outputDirectory, { recursive: true })
const comparisons = {}
for (const fps of [30, 60, 120]) {
  const rightRows = replay(fps, 1, 'flow')
  const leftRows = replay(fps, -1, 'flow')
  const rightMetrics = checkReversal(fps, rightRows, 1)
  assert.deepEqual(rightMetrics, checkReversal(fps, leftRows, -1))
  checkIntentChanges(fps)
  checkReversalAfterRelease(fps)
  comparisons[fps] = { flow: rightMetrics, brake: metrics(replay(fps, 1, 'brake')), quick: metrics(replay(fps, 1, 'quick')) }
  await writeFile(join(outputDirectory, `jog-w-to-s-${fps}hz.json`), JSON.stringify({
    fps, speed: JOG_SPEED, timing, markers: { approachEnd: 0, brakeEnd: timing.brake, pushStart: startPush, recover, clipEnd },
    coordinates: 'Scene X/Z meters, +Z incoming, yaw radians positive toward +X; t=0 is the input edge before applying the first new step',
    samples: rightRows,
  }, null, 2) + '\n')
}
await writeFile(join(outputDirectory, 'comparisons.json'), JSON.stringify(comparisons, null, 2) + '\n')
console.log(JSON.stringify(comparisons, null, 2))
