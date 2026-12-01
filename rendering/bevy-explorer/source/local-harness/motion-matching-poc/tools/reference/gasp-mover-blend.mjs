import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createGaspBlendStack, gaspBlendAlpha} from '../../references/gasp-mover/blend.ts'

const settings = {boneCount: 1, maxActiveBlends: 4, depthTimeMultiplier: 1, overrideBefore: 0, storeOverflow: true}
const curve = 'quadratic-in-out'
const tolerance = .00001
const identity = player => JSON.stringify([player.asset, player.mirror])

function testComposition() {
  const stack = createGaspBlendStack(settings)
  const output = new Float32Array(7)
  function push(asset) {
    stack.blendTo({asset, phase: 0, clipSeconds: 2, rate: 1, mirror: false, loop: false, seconds: .4, curve})
    stack.advance(.1)
  }
  const sample = (layer, pose) => {
    pose.set([layer.asset + layer.phase, 0, 0, 0, 0, 0, layer.asset === 1 ? -1 : 1])
  }
  push(0)
  push(1)
  push(2)
  assert(stack.compose(sample, output))
  const outgoing = .3 + (1.2 - .3) * .5
  assert(Math.abs(output[0] - (outgoing + (2.1 - outgoing) * .125)) < tolerance)
  assert(Math.abs(output[6]) === 1, 'Same rotation with opposite quaternion sign must stay normalized')
  push(3)
  push(4)
  push(5)
  assert(stack.compose(sample, output))
  assert.equal(stack.layers.length, 5)
  assert(stack.layers.at(-1).stored instanceof Float32Array, 'Overflow must retain the composed old pose')
}

async function checkTrace(path, requireAuthoredSettings) {
  const rows = (await readFile(path, 'utf8')).split(/\r?\n/).filter(Boolean).map(JSON.parse)
  const stack = createGaspBlendStack(settings)
  const dummyPose = new Float32Array(7)
  let maxError = 0, maxDepth = 0, checkedWeights = 0, transitions = 0, inferredTransitions = 0
  const durations = new Set()
  for (const row of rows) {
    const node = row.blendStackSources?.find(source => source.role === 'main')?.nodes.find(source => source.kind === 'AnimNode_BlendStack')
    if (!node?.players?.length) continue
    const expected = node.players
    const first = expected[0]
    const active = stack.layers[0]
    const restarted = active && (first.blendElapsed !== undefined ?
      first.blendElapsed + tolerance < active.elapsed :
      first.blendInWeight + tolerance < gaspBlendAlpha(active.elapsed, active.seconds, active.delay, active.curve))
    if (!active || identity(first) !== identity(active) || restarted) {
      const authoredSeconds = first.blendDuration
      let seconds = 0
      if (stack.layers.length) {
        transitions++
        if (typeof authoredSeconds === 'number') {
          seconds = authoredSeconds
        } else {
          assert(!requireAuthoredSettings, 'Trace is missing the native authored blend duration')
          assert(first.blendInWeight > 0 && first.blendInWeight < .5, 'Cannot infer a duration from this trace')
          seconds = row.dt / Math.sqrt(first.blendInWeight / 2)
          inferredTransitions++
        }
        durations.add(Math.round(seconds * 1000))
      }
      const authoredCurve = first.blendOption === 'Linear' ? 'linear' : curve
      assert(!first.blendOption || ['Linear','QuadraticInOut'].includes(first.blendOption), 'Unexpected native blend curve')
      stack.blendTo({
        asset: first.asset, phase: first.phaseSec, clipSeconds: first.durationSec,
        rate: first.rate, mirror: first.mirror, loop: first.loop, seconds, curve: authoredCurve
      })
    }
    stack.advance(row.dt)
    stack.compose((_, into) => into.set([0, 0, 0, 0, 0, 0, 1]), dummyPose)
    assert.deepEqual(stack.layers.map(identity), expected.map(identity), 'Unexpected native layer order at tick ' + row.tick)
    for (const [index, layer] of stack.layers.entries()) {
      const alpha = gaspBlendAlpha(layer.elapsed, layer.seconds, layer.delay, layer.curve)
      const error = Math.abs(alpha - expected[index].blendInWeight)
      maxError = Math.max(maxError, error)
      assert(error < tolerance, 'Native alpha mismatch at tick ' + row.tick + ' depth ' + index + ': ' + error)
      checkedWeights++
    }
    maxDepth = Math.max(maxDepth, expected.length)
  }
  assert(transitions > 0, 'No native transitions in ' + path)
  console.log(JSON.stringify({path, transitions, inferredTransitions, durationsMs: [...durations].sort((a, b) => a - b), checkedWeights, maxDepth, maxError}))
}

testComposition()
for (const path of process.argv.slice(2).filter(arg => !arg.startsWith('--'))) {
  await checkTrace(path, process.argv.includes('--require-authored-settings'))
}
