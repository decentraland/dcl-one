import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'
import { tryGaspTraversal } from '../../references/gasp-mover/traversal-attempt.ts'
import { createGaspTraversalScenePlayback } from '../../references/gasp-mover/traversal-scene-playback.ts'
import { assertGaspObstacleFixture, assertGaspTraversalOutcome } from './gasp-traversal-contract.mjs'

// Keep the real probe state machine. Only replace SDK component storage and
// the asynchronous responses Explorer would write into it.
const storage = 'data:text/javascript,' + encodeURIComponent(`
  export const rays = new Map(), replies = new Map(), transforms = new Map()
  let next = 0
  export const engine = { addEntity: () => ++next, removeEntity: id => transforms.delete(id) }
  export const Transform = { create: id => transforms.set(id, {}), getMutable: id => transforms.get(id) }
  export const Raycast = { createOrReplace: (id, value) => rays.set(id, value), deleteFrom: id => rays.delete(id) }
  export const RaycastResult = { getOrNull: id => replies.get(id) }
  export const ColliderLayer = { CL_PHYSICS: 1 }
  export const RaycastQueryType = { RQT_HIT_FIRST: 0 }
`)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === '@dcl/sdk/ecs' ? { url: storage, shortCircuit: true } : next(specifier, context)
  },
})
const { createGaspTraversalProbes } = await import('../../references/gasp-mover/traversal-probes.ts')
const { rays, replies, transforms } = await import(storage)
hooks.deregister()

const point = (x, y, z) => ({ x, y, z })
const feet = point(18, 0, 25), forward = point(0, 0, 1)
const path = 'test-hurdle', sequence = 'test-sequence'
const warp = target => ({
  modifier: 'RootMotionModifier_SkewWarp', warp_target_name: target,
  warp_point_anim_provider: 'Provider.NONE:', warp_translation: true, warp_to_feet_location: true,
  rotation_type: 'Rotation.DEFAULT:', rotation_method: 'Method.SLERP:',
})
const montage = {
  montage: path, duration: 1, rate: 1,
  slots: [{ name: 'DefaultSlot', segments: [{
    sequence, start: 0, sequence_start: 0, sequence_end: 1, rate: 1, loops: 1,
  }] }],
  notifies: [
    { start: 0, duration: .25, warp: warp('FrontLedge') },
    { start: .25, duration: .5, warp: warp('BackFloor') },
  ],
}
const clips = {
  version: 1, rate: 1, bones: ['root'], parents: [-1], blendSpaces: [],
  clips: [{ path: sequence, first: 0, count: 2, duration: 1, rootMotion: true }],
}
const bytes = values => new Uint8Array(new Float32Array(values).buffer)
const poses = bytes([0,0,0,0,0,0,1, 0,0,0,0,0,0,1])
const roots = bytes([0,0,0,0,0,0,1, 0,200,0,0,0,0,1])
const playback = createGaspTraversalScenePlayback(clips, poses,
  { [sequence]: { rootTrack: { first: 0, count: 2, rate: 1 } } }, roots, [montage])
assert.deepEqual(playback.landingOffsets, [1])

function runAttempt(stamped, surface, accept = true, previousOrigin) {
  const queue = []
  let inspected
  const result = tryGaspTraversal({
    airState: { airborne: false },
    predictStepDisplacement(dt, step) {
      assert.equal(dt, 1 / 60)
      Object.assign(step, { x: .125, z: .25, speed: 3 })
    },
    traversalQueryFrame: () => 'pre-trigger-pose',
    queueTraversal(action) {
      if (accept) queue.push(action)
      return accept
    },
  }, {
    inspect(...inputs) {
      inspected = inputs
      return { path, action: 1, time: .2, mirrored: false, surface }
    },
  }, playback, feet, forward, [2, 4, 0, 0, 0], 1 / 60, 2, stamped, previousOrigin)
  return { result, queue, inspected }
}

const ground = { front: { x: 300, y: 200, z: 12, yaw: 0 }, depth: 20, floor: 0,
  landingFloors: { 1: 0 }, landingRejections: {} }
test('a stamped jump uses its recorded world origin and queues the authored Hurdle', () => {
  const { result, queue, inspected } = runAttempt(true, ground, true, { x: 5, z: 9 })
  assert.deepEqual(inspected, [point(18.125, 0, 25.25), forward, point(5, 2, 9), 'pre-trigger-pose', 3, false])
  assert.equal(result.queued, true)
  assert.deepEqual(result.landingProbe, { offset: 1, outcome: 'support' })
  assert.deepEqual(queue[0].targets.BackFloor, { x: 420, y: 200, z: 0, yaw: 0 })
})

test('a jump without input frames still queues Hurdle from physical position', () => {
  const { result, queue, inspected } = runAttempt(false, ground)
  assert.deepEqual(inspected[2], point(16, 2, 21))
  assert.equal(result.queued, true)
  assert.equal(queue.length, 1)
})

test('when the stream disappears at takeoff, the last stamped origin does not carry over', () => {
  const previousOrigin = { x: 5, z: 9 }
  assert.deepEqual(runAttempt(true, ground, true, previousOrigin).inspected[2], point(5, 2, 9))
  const { inspected, result } = runAttempt(false, ground, true, previousOrigin)
  assert.deepEqual(inspected[2], point(16, 2, 21))
  assert.equal(result.queued, true)
})

test('the 35 cm chooser floor cannot stand in for the authored landing target', () => {
  const { result, queue } = runAttempt(false, { ...ground, landingFloors: {}, landingRejections: { 1: 'miss' } })
  assert.equal(result.chosen.action, 1)
  assert.equal(result.queued, false)
  assert.equal(result.rejection, 'missing-landing')
  assert.deepEqual(result.landingProbe, { offset: 1, outcome: 'miss' })
  assert.deepEqual(queue, [])
})

test('a different offset cannot explain rejection for the selected montage', () => {
  const { result } = runAttempt(false, { ...ground, landingFloors: {}, landingRejections: { .8: 'miss' } })
  assert.equal(result.queued, false)
  assert.equal(result.rejection, 'unavailable')
  assert.equal(result.landingProbe, undefined)
})

test('a selected montage is not recorded as queued while another traversal owns playback', () => {
  const { result, queue } = runAttempt(false, ground, false)
  assert.equal(result.queued, false)
  assert.equal(result.rejection, 'busy')
  assert.deepEqual(result.landingProbe, { offset: 1, outcome: 'support' })
  assert.deepEqual(queue, [])
})

beforeEach(() => {
  rays.clear()
  replies.clear()
  transforms.clear()
})
function reply(id, ray, hits = []) {
  return {
    timestamp: ray.timestamp, globalOrigin: transforms.get(id).position,
    direction: ray.direction.globalDirection, hits, tickNumber: 1,
  }
}
const faceHit = { position: point(18, .34, 26), normalHit: point(0, 0, -1), length: 1 }

test('a late reply cannot resurrect a timed-out probe or authorize the next attempt', () => {
  const probes = createGaspTraversalProbes()
  const atObstacle = { feet, forward }
  const old = probes.request(atObstacle)
  const [[id, ray]] = rays
  const late = reply(id, ray, [faceHit])
  for (let tick = 0; tick < 24; tick++) assert.equal(probes.poll(), undefined)
  assert.deepEqual(probes.poll(), { kind: 'miss', id: old, reason: 'timeout', feet, samples: [] })
  replies.set(id, late)
  assert.equal(probes.poll(), undefined)

  const next = probes.request(atObstacle)
  assert.notEqual(next, old)
  assert.equal(probes.poll(), undefined)
  assert.equal(rays.size, 1, 'stale face reply must not fan out into edge queries')
  const fresh = rays.get(id)
  replies.set(id, reply(id, fresh))
  assert.equal(probes.poll()?.reason, 'no-front')
})

test('the latest timestamp alone cannot make a reply from another origin valid', () => {
  const probes = createGaspTraversalProbes()
  probes.request({ feet, forward })
  const [[id, ray]] = rays
  replies.set(id, { ...reply(id, ray, [faceHit]), globalOrigin: point(0, 0, 0) })
  assert.equal(probes.poll(), undefined)
  assert.equal(rays.size, 1)
  replies.set(id, reply(id, ray, [faceHit]))
  assert.equal(probes.poll(), undefined)
  assert.equal(rays.size, 2, 'only the matching reply starts edge queries')
})

for (const outcome of ['miss', 'below-support']) test('the chooser ray hits with an exact BackFloor ' + outcome, () => {
  const probes = createGaspTraversalProbes()
  probes.request({ feet, forward, landingOffsets: [1] })
  const [[faceId, faceRay]] = rays
  replies.set(faceId, reply(faceId, faceRay, [faceHit]))
  assert.equal(probes.poll(), undefined)
  for (const [id, ray] of rays) {
    const hit = ray.direction.globalDirection.y === -1
      ? { position: point(18, 1, 26.025), normalHit: point(0, 1, 0), length: 1.775 }
      : { position: point(18, .34, 26.2), normalHit: point(0, 0, 1), length: 6.325 }
    replies.set(id, reply(id, ray, [hit]))
  }
  assert.equal(probes.poll(), undefined)
  assert.equal(rays.size, 2)
  for (const [id, ray] of rays) {
    const z = transforms.get(id).position.z
    const height = z < 27 ? 0 : outcome === 'below-support' ? -.5 : undefined
    const hits = height === undefined ? [] :
      [{ position: point(18, height, z), normalHit: point(0, 1, 0), length: 1.025 - height }]
    replies.set(id, reply(id, ray, hits))
  }
  const result = probes.poll()
  assert.equal(result.kind, 'geometry')
  assert.equal(result.floor.position.y, 0)
  assert.equal(result.landingFloors.has(1), false)
  assert.equal(result.landingRejections.get(1), outcome)
  const sample = result.samples.find(({ landingOffset }) => landingOffset === 1)
  assert.equal(sample.origin.z, 27.2)
  assert.equal(sample.hit?.position.y, outcome === 'below-support' ? -.5 : undefined)
})

test('fixture preflight fails when the served track has the spawn but lacks the barrier', () => {
  const contract = { spawn: 'gasp-vault', barrier: 'gasp-vault-barrier' }
  const entity = { metadata: { spawnPoints: [{ name: contract.spawn, position: feet }] } }
  assert.throws(() => assertGaspObstacleFixture(entity, '"other-block"', [18, 0, 25, 0], contract),
    /missing the barrier/)
  assert.doesNotThrow(() => assertGaspObstacleFixture(entity, '"gasp-vault-barrier"', [18, 0, 25, 0], contract))
})

const run = 11
const contract = { minimumGroundedZ: 27, input: 'unstamped' }
const workerRow = (tick, state) => Object.assign([0, tick, 1], { 15: state })
const worker = [workerRow(3, 'Idle Loop'), workerRow(4, 'Traversing'), workerRow(9, 'Locomotion Transition')]
const jump = { grounded: true, in: { jump: true }, pos: [18, 0, 25] }
const walking = { grounded: true, pos: [18, 0, 28], vel: [0, 0, 1], in: { fwd: 1 } }
const frames = [{ ...jump, in: {} }, jump, {
  ...walking, extra: { locomotion: { kind: 'gasp-reference', run, tick: 9, state: 'Locomotion Transition' } },
}]
const queued = [{ run, tick: 4, action: 1, landingProbe: { offset: 1, outcome: 'support' } }]
const capture = { run, worker, frames, inputs: [], queued, rejected: [] }

test('the trace contract catches a plain jump that also ends beyond the barrier', () => {
  assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, queued: [] }), /exactly one queued Hurdle/)
  const plainJump = [worker[0], workerRow(4, 'In Air Transition'), worker[2]]
  assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, worker: plainJump }), /never entered Traversing/)
  assert.doesNotThrow(() => assertGaspTraversalOutcome(contract, capture))
})

test('walking before traversal exit or on an earlier run cannot satisfy the landing check', () => {
  const prior = frames[2].extra.locomotion
  const onlyEarly = [frames[0], jump, { ...walking, extra: { locomotion: { ...prior, tick: 8 } } }]
  assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, frames: onlyEarly }),
    /move on real support after Traversing ends/)
  for (const locomotion of [{ ...prior, tick: 3 }, { ...prior, run: run - 1 }]) {
    const earlyThenResume = [frames[0], jump, { ...walking, extra: { locomotion } }, frames[2]]
    assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, frames: earlyThenResume }),
      /land past the obstacle after Traversing starts/)
  }
})

test('a later queue or a second Traversing span cannot satisfy the same attempt', () => {
  assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, queued: [{ ...queued[0], tick: 5 }] }),
    /Traversing started before/)
  const repeated = [...worker, workerRow(13, 'Traversing'), workerRow(18, 'Locomotion Transition')]
  assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, worker: repeated }), /entered Traversing twice/)
})

test('only one jump edge may feed the contract, before traversal starts', () => {
  const repeated = [...frames, jump]
  assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, frames: repeated }), /single jump attempt/)
  const locomotion = { kind: 'gasp-reference', run, tick: 4, state: 'Traversing' }
  const early = [{ ...frames[0], extra: { locomotion } }, ...frames.slice(1)]
  assert.throws(() => assertGaspTraversalOutcome(contract, { ...capture, frames: early }), /already underway/)
})

test('the gap needs a BackFloor without landing support and an ordinary jump after the rejection', () => {
  const airborne = { grounded: false, pos: [18, .2, 25], vel: [0, 3, 0],
    extra: { locomotion: { kind: 'gasp-reference', run, tick: 4, state: 'In Air Transition' } } }
  const gap = { ...capture, worker: [worker[0], workerRow(4, 'In Air Transition')],
    frames: [frames[0], jump, airborne], queued: [] }
  const miss = { run, tick: 4, action: 1, surface: { floor: 0 }, rejection: 'missing-landing',
    landingProbe: { offset: 1, outcome: 'miss' } }
  const expected = { input: 'unstamped', missingLanding: true }
  assert.doesNotThrow(() => assertGaspTraversalOutcome(expected, { ...gap, rejected: [miss] }))
  const tooLow = { ...miss, landingProbe: { offset: 1, outcome: 'below-support' } }
  assert.doesNotThrow(() => assertGaspTraversalOutcome(expected, { ...gap, rejected: [tooLow] }))
  const busy = { ...miss, rejection: 'busy', landingProbe: { offset: 1, outcome: 'support' } }
  assert.throws(() => assertGaspTraversalOutcome(expected, { ...gap, rejected: [busy] }), /BackFloor probe/)
  assert.throws(() => assertGaspTraversalOutcome(expected, { ...gap, rejected: [{ ...miss, landingProbe: undefined }] }),
    /BackFloor probe/)
  assert.throws(() => assertGaspTraversalOutcome(expected, { ...gap, rejected: [{ ...miss, tick: 5 }] }),
    /ordinary jump fallback after Hurdle rejection/)
  assert.throws(() => assertGaspTraversalOutcome(expected, { ...gap, rejected: [miss], frames }), /never left physical support/)
})
