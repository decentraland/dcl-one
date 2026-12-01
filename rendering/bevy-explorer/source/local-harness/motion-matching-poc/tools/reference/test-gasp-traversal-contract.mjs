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

const ground = { front: { x: 300, y: 200, z: 12, yaw: 0 }, depth: 20, floor: 0, landingFloors: { 1: 0 } }
test('a stamped jump uses its recorded world origin and queues the authored Hurdle', () => {
  const { result, queue, inspected } = runAttempt(true, ground, true, { x: 5, z: 9 })
  assert.deepEqual(inspected, [point(18.125, 0, 25.25), forward, point(5, 2, 9), 'pre-trigger-pose', 3, false])
  assert.equal(result.queued, true)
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
  const { result, queue } = runAttempt(false, { ...ground, landingFloors: {} })
  assert.equal(result.chosen.action, 1)
  assert.equal(result.queued, false)
  assert.deepEqual(queue, [])
})

test('a selected montage is not recorded as queued while another traversal owns playback', () => {
  assert.equal(runAttempt(false, ground, false).result.queued, false)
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

test('fixture preflight fails when the served track has the spawn but lacks the barrier', () => {
  const contract = { spawn: 'gasp-vault', barrier: 'gasp-vault-barrier' }
  const entity = { metadata: { spawnPoints: [{ name: contract.spawn, position: feet }] } }
  assert.throws(() => assertGaspObstacleFixture(entity, '"other-block"', [18, 0, 25, 0], contract),
    /missing the barrier/)
  assert.doesNotThrow(() => assertGaspObstacleFixture(entity, '"gasp-vault-barrier"', [18, 0, 25, 0], contract))
})

test('the trace contract catches a plain jump that also ends beyond the barrier', () => {
  const jump = { grounded: true, in: { jump: true }, pos: [18, 0, 25] }
  const frames = [{ ...jump, in: {} }, jump, { ...jump, pos: [18, 0, 28], vel: [0, 0, 1], in: { fwd: 1 } }]
  const worker = ['Idle Loop', 'In Air Transition', 'Locomotion Transition']
    .map(state => Object.assign([], { 15: state }))
  const contract = { minimumGroundedZ: 27, input: 'unstamped' }
  assert.throws(() => assertGaspTraversalOutcome(contract, { worker, frames, inputs: [], queued: [], rejected: [] }),
    /exactly one queued Hurdle/)
  const queued = [{ action: 1 }]
  assert.throws(() => assertGaspTraversalOutcome(contract, { worker, frames, inputs: [], queued, rejected: [] }),
    /never entered Traversing/)
  worker[1][15] = 'Traversing'
  assert.doesNotThrow(() => assertGaspTraversalOutcome(contract, { worker, frames, inputs: [], queued, rejected: [] }))
})
