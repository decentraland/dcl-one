import assert from 'node:assert/strict'
import { gaspPoseBlend } from '../../references/gasp-pose.ts'

const blend = gaspPoseBlend([-1,0,1])
const outgoing = new Float32Array([
  0,0,0, 0,0,0,1,
  0,0,1, 0,0,0,1,
  0,0,2, 0,0,0,1,
])
const incoming = new Float32Array([
  0,0,0, 0,1,0,0,
  0,0,-1, 0,1,0,0,
  0,0,-2, 0,1,0,0,
])
blend.capture(outgoing)
for (const fade of [0,.25,.5,.75,1]) {
  const world = incoming.slice()
  blend.apply(world,fade)
  for (const offset of [7,14]) {
    const previous=offset-7
    const length=Math.hypot(world[offset]-world[previous],world[offset+1]-world[previous+1],
      world[offset+2]-world[previous+2])
    assert(Math.abs(length-1)<1e-6, 'A turn blend changed the length of a limb')
  }
  if (fade===0) assert.deepEqual(world,outgoing)
  if (fade===1) assert.deepEqual(world,incoming)
}
