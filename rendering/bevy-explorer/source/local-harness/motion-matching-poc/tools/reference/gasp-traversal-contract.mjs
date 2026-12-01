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

export function assertGaspTraversalOutcome(contract, { worker, frames, inputs, queued, rejected }) {
  if (contract.input === 'stamped') assert(inputs.some(packet => packet.samples.some(row => row[4] === 1)),
    'Expected the jump in the stamped movement stream')
  if (contract.input === 'unstamped') assert.equal(inputs.length, 0,
    'Unstamped scenario unexpectedly received movementInput')

  const jump = frames.findIndex(frame => frame.in?.jump)
  assert(jump > 0 && frames[jump - 1].grounded, 'Expected a jump edge from real support')
  const start = worker.findIndex(row => row[15] === 'Traversing')
  if (contract.missingLanding) {
    assert(rejected.some(choice => choice.action === 1 && choice.surface.floor !== undefined),
      'Expected the Hurdle chooser to see its floor sample but fail playback preparation')
    assert.equal(queued.length, 0, 'Queued a traversal without support at its landing')
    assert.equal(start, -1, 'Entered Traversing without support at its landing')
    assert(worker.some(row => row[15] === 'In Air Transition' || row[15] === 'In Air Loop'),
      'Expected the ordinary jump fallback after Hurdle rejection')
    return { selected: 'Hurdle', traversal: false, fallback: 'jump' }
  }

  assert(queued.length === 1 && queued[0].action === 1, 'Expected exactly one queued Hurdle')
  assert(start >= 0, 'The queued Hurdle never entered Traversing')
  const exit = worker.findIndex((row, i) => i > start && row[15] !== 'Traversing')
  assert(exit > start, 'The Hurdle never left Traversing')
  assert(worker.slice(exit).some(row => row[15].startsWith('Locomotion')),
    'Locomotion did not resume after Traversing')
  const landing = frames.slice(jump + 1).find(frame => frame.grounded && frame.pos[2] >= contract.minimumGroundedZ &&
    frame.in?.fwd > 0 && frame.vel[2] > .2)
  assert(landing, 'Expected to land past the obstacle and move on real support')
  return { selected: 'Hurdle', traversal: true, landedAt: landing.pos, resumedLocomotion: true }
}
