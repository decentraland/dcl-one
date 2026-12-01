import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export function assertGaspObstacleFixture(entity, bundle, spawn, contract) {
  const marker = entity?.metadata?.spawnPoints?.find(point => point.name === contract.spawn)
  assert(marker, 'Traversal fixture is missing the named start: ' + contract.spawn)
  assert.deepEqual([marker.position.x, marker.position.y, marker.position.z], spawn.slice(0, 3),
    'Traversal fixture start differs from the tape')
  assert(bundle.includes(JSON.stringify(contract.barrier)), 'Traversal fixture is missing the barrier: ' + contract.barrier)
}

export async function preflightGaspTraversal(realm, spawn, contract) {
  assert(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(realm),
    'GASP traversal contracts require the explicit local course (MM_TEST_REALM)')
  const request = async (url, options) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000), ...options })
    assert(response.ok, 'Cannot read traversal fixture: ' + url + ' returned ' + response.status)
    return response
  }
  const about = await (await request(realm + '/about')).json()
  const content = about.content?.publicUrl || realm + '/content'
  const [entity] = await (await request(content + '/entities/active', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pointers: ['20,40'] }),
  })).json()
  const main = entity?.content.find(asset => asset.file === entity.metadata.main)
  assert(main, 'Traversal fixture does not have a scene bundle at 20,40')
  const bundle = await (await request(content + '/contents/' + main.hash)).text()
  assertGaspObstacleFixture(entity, bundle, spawn, contract)
  return { entity: entity.id, bundleSha256: createHash('sha256').update(bundle).digest('hex'),
    barrier: contract.barrier }
}

export function assertGaspTraversalOutcome(contract, { run, worker, frames, inputs, queued, rejected }) {
  if (contract.input === 'stamped') assert(inputs.some(packet => packet.samples.some(row => row[4] === 1)),
    'Expected the jump in the stamped movement stream')
  if (contract.input === 'unstamped') assert.equal(inputs.length, 0,
    'Unstamped scenario unexpectedly received movementInput')

  const isJumpEdge = (frame, i) => frame.in?.jump && !frames[i - 1]?.in?.jump
  const jump = frames.findIndex(isJumpEdge)
  assert(jump > 0 && frames[jump - 1].grounded, 'Expected a jump edge from real support')
  assert.equal(frames.findLastIndex(isJumpEdge), jump, 'Expected a single jump attempt in the physics trace')
  const afterJump = frames.slice(jump + 1)
  const movementState = frame => {
    const state = frame.extra?.locomotion
    return state?.kind === 'gasp-reference' && state.run === run ? state : undefined
  }
  const start = worker.findIndex(row => row[15] === 'Traversing')
  if (contract.missingLanding) {
    assert.equal(queued.length, 0, 'Queued a traversal without support at its landing')
    assert.equal(start, -1, 'Entered Traversing without support at its landing')
    const [decision] = rejected
    assert(rejected.length === 1 && decision.run === run && decision.action === 1 &&
      Number.isInteger(decision.tick) && decision.tick > 0 && decision.surface?.floor !== undefined &&
      decision.rejection === 'missing-landing' &&
      ['miss', 'below-support'].includes(decision.landingProbe?.outcome) &&
      Number.isFinite(decision.landingProbe.offset) && decision.landingProbe.offset > 0,
      'Expected the chooser floor to hit and the selected Hurdle BackFloor probe to find no landing support')
    const inAir = state => state === 'In Air Transition' || state === 'In Air Loop'
    assert(worker.some(row => row[1] >= decision.tick && inAir(row[15])),
      'Expected the ordinary jump fallback after Hurdle rejection')
    assert(afterJump.some(frame => {
      const state = movementState(frame)
      return state?.tick >= decision.tick && inAir(state.state) && !frame.grounded && frame.vel[1] > 0
    }), 'The ordinary jump fallback never left physical support')
    return { selected: 'Hurdle', traversal: false, fallback: 'jump', landingProbe: decision.landingProbe }
  }

  const [decision] = queued
  assert(queued.length === 1 && decision.run === run && decision.action === 1 &&
    Number.isInteger(decision.tick) && decision.tick > 0, 'Expected exactly one queued Hurdle in this run')
  assert(decision.landingProbe?.outcome === 'support', 'The queued Hurdle has no BackFloor support')
  assert(start >= 0, 'The queued Hurdle never entered Traversing')
  assert(worker[start][1] >= decision.tick, 'Traversing started before the Hurdle was queued')
  const exit = worker.findIndex((row, i) => i > start && row[15] !== 'Traversing')
  assert(exit > start, 'The Hurdle never left Traversing')
  assert(!worker.slice(exit).some(row => row[15] === 'Traversing'), 'The run entered Traversing twice')
  const resumed = worker.slice(exit).find(row => row[15].startsWith('Locomotion'))
  assert(resumed, 'Locomotion did not resume after Traversing')
  const beforeJump = movementState(frames[jump - 1])
  assert(!beforeJump || beforeJump.tick < decision.tick, 'The Hurdle was already underway before the jump input')
  const beyondObstacle = frame => frame.grounded && frame.pos[2] >= contract.minimumGroundedZ
  const landing = afterJump.find(beyondObstacle)
  assert(landing && movementState(landing)?.tick >= worker[start][1],
    'Expected to land past the obstacle after Traversing starts')
  assert(afterJump.some(frame => {
    const state = movementState(frame)
    return state?.tick >= resumed[1] && state.state.startsWith('Locomotion') &&
      beyondObstacle(frame) && frame.in?.fwd > 0 && frame.vel[2] > .2
  }), 'Expected to move on real support after Traversing ends')
  return { selected: 'Hurdle', traversal: true, landedAt: landing.pos, resumedLocomotion: true,
    landingProbe: decision.landingProbe }
}
