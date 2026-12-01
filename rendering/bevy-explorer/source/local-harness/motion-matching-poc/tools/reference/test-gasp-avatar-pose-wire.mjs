import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {installGaspAvatarPose} from '../../references/gasp-mover/avatar-pose-wire.ts'

const require = createRequire(import.meta.url)
const {Reader} = require('protobufjs/minimal')
const {PBAvatarMovement} = require('@dcl/ecs/dist-cjs/components/generated/pb/decentraland/sdk/components/avatar_movement.gen.js')
const schema = {serialize(value,out) {out.writeBuffer(PBAvatarMovement.encode(value).finish(),false)}}
installGaspAvatarPose(schema)
installGaspAvatarPose(schema)

const value = {
  orientation: 42, velocity: {x:.25,y:-1,z:.5},
  localPose: {rotations:Array.from({length:22},(_,index)=>({bone:index+1, rotation:{x:0,y:.6,z:0,w:.8}})),
    hipsOffset:{x:-2,y:3,z:-4}},
}
const chunks = []
const output = {writeBuffer(chunk,withLength) {assert(!withLength);chunks.push(Buffer.from(chunk))}}
schema.serialize(value,output)
const combined = Buffer.concat(chunks)
assert.equal(PBAvatarMovement.decode(combined).orientation,42)
assert.deepEqual(PBAvatarMovement.decode(combined).velocity,value.velocity)
assert.equal(chunks.length,2)
const reader = Reader.create(chunks[1])
assert.equal(reader.uint32(),66)
assert.equal(reader.uint32(),reader.len-reader.pos)
for (let bone = 1; bone <= 22; bone++) {
  assert.equal(reader.uint32(),10)
  assert.equal(reader.uint32(),24)
  assert.equal(reader.uint32(),8)
  assert.equal(reader.uint32(),bone)
  assert.equal(reader.uint32(),18)
  assert.equal(reader.uint32(),20)
  for (const [index,value] of [0,.6,0,.8].entries()) {
    assert.equal(reader.uint32(),5+(index+1)*8)
    assert(Math.abs(reader.float()-value)<1e-6)
  }
}
assert.equal(reader.uint32(),18)
assert.equal(reader.uint32(),15)
for (const [index,value] of [-2,3,-4].entries()) {
  assert.equal(reader.uint32(),5+(index+1)*8)
  assert.equal(reader.float(),value)
}
assert.equal(reader.pos,reader.len)
assert.throws(()=>schema.serialize({...value,localPose:{rotations:[value.localPose.rotations[0],value.localPose.rotations[0]]}},output),
  /Invalid GASP avatar quaternion or canonical bone/)
console.log(JSON.stringify({localPoseBytes:chunks[1].length, bones:22, existingSdkDecode:true}))
